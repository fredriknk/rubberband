// node scripts/shrink.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { boardArea, bounds, centreOf, isPinned, obviouslyTooSmall, overallSize, searchSizes, shrinkBoard, squeezePoint } from '../src/engine/shrink.ts';
import type { Accepted, Judgement, Reduction } from '../src/engine/shrink.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import { Sim } from '../src/engine/sim.ts';
import { scramble } from './scramble.ts';
import { CORES, Pool, routeLimit, runKicad, simSettings } from './pool.ts';
import { findRoughRouter, rank, shortlist } from './rough.ts';
import { compareRoutes, describeFaults, isFaultFree } from './ranking.ts';
import type { RouteFaults } from './ranking.ts';

interface Route extends RouteFaults { score: number; unrouted: number; violations: number; vias: number; track_mm: number; seconds: number }
interface Layout { overall: { width: number; height: number }; route: Route; placed: string; path: string; poses: Pose[]; area: number }
interface Candidate { poses: Pose[]; gap: number; seed: number; cost: number }
interface Attempt extends Reduction {
  width: number; height: number; areaPercent: number | null; retry: number;
  pass: boolean; best?: Route; problem?: string;
}

const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
  start: { type: 'string', default: 'human' }, reference: { type: 'string' }, pin: { type: 'string', multiple: true, default: [] },
  goal: { type: 'string', default: 'unrouted=0,violations=0' }, 'min-gap': { type: 'string', default: '0.2' },
  'min-size': { type: 'string' }, axis: { type: 'string', default: 'both' },
  tries: { type: 'string', default: '8' }, keep: { type: 'string', default: '2' },
  step: { type: 'string', default: '0.5' }, jobs: { type: 'string', default: String(CORES) },
  set: { type: 'string', default: '' }, widths: { type: 'boolean' },
} });
if (positionals.length !== 3) throw new Error('usage: shrink.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]');
const [json, pcb, out] = positionals.map(path => resolve(path));
const freerouting = process.env.FREEROUTING;
if (!freerouting) throw new Error('set FREEROUTING to the freerouting-cli executable');
const python = process.env.KICAD_PYTHON ?? 'C:/Program Files/KiCad/10.0/bin/python.exe';
const kicad = (name: string) => fileURLToPath(new URL(`../kicad/${name}.py`, import.meta.url));
const run = async (script: string, args: string[], cores = 1, seconds?: number) => {
  const result = await pool.run(() => runKicad(python, [kicad(script), ...args], seconds), cores);
  if (!result.ok) throw new Error([result.stdout, result.stderr].filter(Boolean).join('\n').trim());
  return result.stdout;
};

function numeric(value: string, option: string, minimum: number): number {
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n) || n < minimum) throw new Error(`invalid ${option}: ${value}`);
  return n;
}

const step = numeric(v.step, '--step', Number.EPSILON);
const tries = numeric(v.tries, '--tries', 1), keep = numeric(v.keep, '--keep', 1);
const jobs = numeric(v.jobs, '--jobs', 1);
if (![tries, keep, jobs].every(Number.isSafeInteger)) throw new Error('--tries, --keep and --jobs must be integers');
const pool = new Pool(jobs);
const roughRouter = findRoughRouter();
const placementTries = roughRouter ? 3 * tries : tries;
const axis = v.axis;
if (axis !== 'both' && axis !== 'x' && axis !== 'y') throw new Error('--axis must be both, x or y');
const dimensions = v['min-size']?.split(/[x×]/i);
if (dimensions && dimensions.length !== 2) throw new Error('--min-size must be WxH');
const [minWidth, minHeight] = dimensions?.map(d => numeric(d, '--min-size', Number.EPSILON)) ?? [step, step];
const goals: Partial<Record<'unrouted' | 'violations' | 'vias' | 'track_mm', number>> = { unrouted: 0, violations: 0 };
for (const item of v.goal.split(',')) {
  const [key, value, extra] = item.split('=');
  if (extra !== undefined || value === undefined ||
      (key !== 'unrouted' && key !== 'violations' && key !== 'vias' && key !== 'track')) {
    throw new Error(`invalid goal: ${item}`);
  }
  const limit = numeric(value, '--goal', 0);
  if (key !== 'track' && !Number.isSafeInteger(limit)) throw new Error(`invalid count: ${item}`);
  goals[key === 'track' ? 'track_mm' : key] = limit;
}
const limits = Object.entries(goals) as [keyof typeof goals, number][];
const meetsGoals = (r: Route) => !r.hard && limits.every(([key, max]) => r[key] <= max);
const original: Board = JSON.parse(readFileSync(json, 'utf8'));
const settings = simSettings(new Sim(original, original.starts.human).params, v.set);
const minGap = numeric(settings.gap === undefined ? v['min-gap'] : String(settings.gap), '--min-gap', 0);
if (v.start !== 'random' && !Object.hasOwn(original.starts, v.start)) throw new Error(`unknown start: ${v.start}`);
const reference = resolve(v.reference ?? pcb); // faults this board already has are excused
const project = parse(pcb);
if (!existsSync(join(project.dir, project.name + '.kicad_pro'))) throw new Error('input board needs its .kicad_pro');
for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru']) {
  const source = statSync(join(project.dir, project.name + ext), { throwIfNoEntry: false });
  const target = statSync(join(out, 'best' + ext), { throwIfNoEntry: false });
  if (source && target && source.dev === target.dev && source.ino === target.ino)
    throw new Error(`best${ext} would overwrite an input`);
}
const prefixes = v.pin.flatMap(p => p.split(',')).map(p => p.trim()).filter(Boolean);
const pinned = original.parts.map(p => isPinned(p, prefixes));
const b = bounds(original.outline), width = b.x1 - b.x0, height = b.y1 - b.y0;
if (v['min-size'] && (minWidth > width + 1e-7 || minHeight > height + 1e-7)) throw new Error('--min-size exceeds the current board size');
const originalArea = boardArea(original);
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(out, 'attempts-'));
const attempts: Attempt[] = [];
let folders = 0;
const startTime = performance.now();

function report(attempt: Attempt): void {
  attempts.push(attempt);
  const { width, height, areaPercent, pass, problem, best } = attempt;
  const result = best ? `score ${best.score}, open ${best.unrouted}, violations ${best.violations}, vias ${best.vias}, track ${best.track_mm} mm` : problem;
  console.log(`${width.toFixed(2)} × ${height.toFixed(2)} mm, ${areaPercent?.toFixed(1) ?? '—'}% area, ${pass ? 'PASS' : 'FAIL'}${attempt.retry ? ' (retry)' : ''} — ${result}`);
}

async function judge(reduction: Reduction, retry: number, warm: Accepted<Layout> | null): Promise<Judgement<Layout>> {
  const { dx, dy } = reduction;
  const board = shrinkBoard(original, dx, dy, prefixes);
  const area = board ? boardArea(board) : null;
  const attempt: Attempt = { dx, dy, width: width - dx, height: height - dy,
    areaPercent: area === null ? null : 100 * area / originalArea, retry, pass: false };
  const fail = (problem: string, canRetry = true) => {
    report({ ...attempt, problem }); return { result: null, retry: canRetry };
  };
  if (!board || area === null) return fail('outline or fixed features collide', false);
  if (obviouslyTooSmall(board, minGap)) return fail('parts and gaps exceed available area', false);

  const dir = join(work, String(++folders));
  mkdirSync(dir);
  const fresh = (seed: number) => (v.start === 'random' ? scramble(board, seed) : board.starts[v.start])
    .map((p, i) => pinned[i] ? board.starts.human[i] : p);
  const wx = dx - (warm?.reduction.dx ?? 0), wy = dy - (warm?.reduction.dy ?? 0);
  const parent = warm && wx >= 0 && wy >= 0 ? shrinkBoard(original, warm.reduction.dx, warm.reduction.dy, prefixes) : null;
  const squeeze = parent && warm ? warm.result.poses.map((p, i) => pinned[i] ? board.starts.human[i] :
    squeezePoint(p, centreOf(parent.outline), wx, wy)) : null;

  const attemptGap = async (gap: number): Promise<Candidate[]> => (await Promise.all(
    Array.from({ length: placementTries + (squeeze ? 1 : 0) }, (_, k) => {
      const i = squeeze ? k - 1 : k, seed = retry * (placementTries + 1) + i + 2, start = i === -1 ? squeeze! : fresh(seed);
      return pool.place({ board, start, seed, settings: { ...settings, gap }, pinned }).then(p => ({ ...p, gap, seed }));
    }))).filter(p => p.legal);
  // Most sizes the search tries are simply too small. If the tightest spacing never fits, neither wider ones nor a retry will.
  const candidates = await attemptGap(minGap);
  if (!candidates.length) return fail('no legal placement', false);
  candidates.push(...(await Promise.all([minGap + 0.1, minGap + 0.25].map(attemptGap))).flat());
  candidates.sort((a, b) => a.cost - b.cost || a.gap - b.gap || a.seed - b.seed);
  const distinct = [...new Map(candidates.map(c => [JSON.stringify(c.poses), c])).values()];
  const threads = Math.min(jobs, distinct.length);
  const estimates = roughRouter ? await pool.run(() => rank(board, distinct.map(c => c.poses), threads, roughRouter), threads) : null;
  const selected = estimates ? shortlist(distinct, estimates, SAMPLE).map(c => c.layout) : distinct;

  let source = pcb;
  if (dx || dy) {
    source = join(dir, 'resized.kicad_pcb');
    await run('resize', [pcb, source, '--dx', String(dx), '--dy', String(dy),
      ...prefixes.flatMap(p => ['--pin', p])]);
  }
  // One real route meeting the goals settles the size. A sample of hopeless real routes can stop it early.
  const failed: string[] = [], screened: Layout[] = [];
  let settled: ((layout: Layout | null) => void) | undefined, done = false;
  const decided = new Promise<Layout | null>(resolve => { settled = layout => { done = true; resolve(layout); }; });
  const quick = Promise.all(selected.map(async (candidate, index) => {
    const base = join(dir, `candidate-${index + 1}`), placed = `${base}.kicad_pcb`, path = `${base}-fast.kicad_pcb`;
    writeFileSync(`${base}.json`, JSON.stringify({ poses: Object.fromEntries(board.parts.flatMap((p, i) => pinned[i] ? [] : [[p.id, candidate.poses[i]]])) }));
    const route = await pool.run(async () => {
      if (done) return null;
      const applied = await runKicad(python, [kicad('apply'), source, `${base}.json`, placed, '--clear-routing']);
      if (!applied.ok) throw new Error(applied.stderr);
      return done ? null : routeBoard(placed, path, true);
    }).catch(error => { failed.push(String(error)); return null; });
    if (!route || done) return;
    const layout = { overall: overallSize(board, candidate.poses), route, placed, path, poses: candidate.poses, area };
    screened.push(layout);
    if (meetsGoals(route)) settled!(layout);
    else if (screened.length >= SAMPLE && screened.every(hopeless)) settled!(null);
  })).then(() => settled!(null));
  let accepted = await decided;
  screened.sort((a, b) => compareRoutes(a.route, b.route));
  if (!accepted && !screened.every(hopeless)) {
    await quick;
    // Close: the full router may find the last few.
    const finals = await Promise.all(screened.filter(s => !hopeless(s)).slice(0, keep).map(s => finish(s).catch(error => { failed.push(String(error)); return s; })));
    screened.push(...finals);
    screened.sort((a, b) => compareRoutes(a.route, b.route));
    accepted = finals.filter(s => meetsGoals(s.route)).sort((a, b) => compareRoutes(a.route, b.route))[0] ?? null;
  }
  const closest = accepted ?? screened[0];
  report({ ...attempt, pass: !!accepted, best: closest?.route, problem: failed.join('\n') });
  return { result: accepted, retry: !!closest && !hopeless(closest) };
}

/** Too many missing connections for the full router or another handful of layouts to make up. */
const SAMPLE = 12, NEAR = 3;
const hopeless = (s: Layout) => s.route.unrouted > (goals.unrouted ?? 0) + NEAR;

async function routeBoard(placed: string, path: string, fast: boolean): Promise<Route> {
  const threads = fast ? 1 : Math.min(4, jobs), limit = fast ? 300 : 600;
  const result = await runKicad(python, [kicad('route'), placed, path, '--tool', freerouting!, '--reference', reference, '--threads', String(threads), '--json',
    '--timeout', String(limit), ...(v.widths ? ['--widths'] : []),
    ...(fast ? ['--fast'] : goals.unrouted === 0 ? ['--give-up', '6'] : [])], routeLimit(limit));
  const line = result.stdout.split(/\r?\n/).reverse().find(l => l.startsWith('{'));
  if (!result.ok || !line) throw new Error(result.stderr.trim() || 'router returned no score');
  const route: Route = JSON.parse(line);
  if (![route.score, route.unrouted, route.violations, route.vias, route.track_mm].every(Number.isFinite))
    throw new Error('router returned an invalid score');
  return route;
}

/** Route a layout in full, including the optimizer. Only that uses several threads, so reserve fewer cores than that. */
async function finish(layout: Layout): Promise<Layout> {
  const path = layout.path.replace(/-fast\.kicad_pcb$/, '-routed.kicad_pcb');
  return { ...layout, path, route: await pool.run(() => routeBoard(layout.placed, path, false), 2) };
}

const best = await searchSizes({ width, height, minWidth, minHeight, axis, step, probes: Math.max(1, Math.floor(jobs / 5)) }, judge, entry => entry.result.area);
if (best && best.result.path.endsWith('-fast.kicad_pcb')) {
  // The search only asked whether it can be routed; tidy up the winner.
  const full = await finish(best.result).catch(() => null);
  if (full && meetsGoals(full.route) && compareRoutes(full.route, best.result.route) < 0) best.result = full;
}
const seconds = (performance.now() - startTime) / 1000;
console.log('\nSize (mm)           Area      Result       Score  Open  Viol  Vias  Track');
for (const a of attempts) {
  const size = `${a.width.toFixed(2)} × ${a.height.toFixed(2)}`.padEnd(19);
  const area = (a.areaPercent?.toFixed(1) ?? '—').padStart(6);
  const label = (a.pass ? 'pass' : 'fail') + (a.retry ? ' (retry)' : '');
  console.log(`${size} ${area}%  ${label.padEnd(12)} ${[a.best?.score, a.best?.unrouted, a.best?.violations, a.best?.vias, a.best?.track_mm].map(n => String(n ?? '—').padStart(5)).join(' ')}`);
}
writeFileSync(join(out, 'shrink.json'), JSON.stringify({
  original: { width, height, area: originalArea }, goals, seconds, attempts,
  best: best && { ...best.reduction, width: width - best.reduction.dx, height: height - best.reduction.dy,
    complete: isFaultFree(best.result.route), overall: best.result.overall, area: best.result.area,
    areaSavedPercent: 100 * (1 - best.result.area / originalArea), route: best.result.route },
}, null, 2) + '\n');
if (best) {
  const routed = parse(best.result.path);
  for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru']) {
    const src = join(routed.dir, routed.name + ext);
    if (ext !== '.kicad_dru' || existsSync(src)) copyFileSync(src, join(out, 'best' + ext));
  }
  const label = isFaultFree(best.result.route) ? 'Best' : `Best incomplete (${describeFaults(best.result.route)})`;
  console.log(`\n${label} ${(width - best.reduction.dx).toFixed(2)} × ${(height - best.reduction.dy).toFixed(2)} mm, ${(100 * (1 - best.result.area / originalArea)).toFixed(1)}% area saved, ${seconds.toFixed(1)} s`);
  const before = overallSize(original, original.starts.human), after = best.result.overall;
  console.log(`With overhanging parts ${after.width.toFixed(2)} × ${after.height.toFixed(2)} mm, was ${before.width.toFixed(2)} × ${before.height.toFixed(2)} mm`);
} else {
  console.error(`\nThe current size did not meet every goal with a new placement (${seconds.toFixed(1)} s).`);
  process.exitCode = 1;
}
