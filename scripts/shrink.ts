// node scripts/shrink.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { score } from '../src/engine/geometry.ts';
import { boardArea, bounds, centreOf, isPinned, obviouslyTooSmall, overallSize, searchSizes, shrinkBoard, squeezePoint } from '../src/engine/shrink.ts';
import type { Accepted, Judgement, Reduction } from '../src/engine/shrink.ts';
import { Sim } from '../src/engine/sim.ts';
import type { Board, Pose } from '../src/engine/types.ts';

interface Route { score: number; unrouted: number; violations: number; vias: number; track_mm: number; seconds: number }
interface Layout { overall: { width: number; height: number }; route: Route; path: string; poses: Pose[]; area: number }
interface Candidate { poses: Pose[]; gap: number; seed: number; cost: number }
interface Attempt extends Reduction {
  width: number; height: number; areaPercent: number | null; retry: number;
  pass: boolean; best?: Route; problem?: string;
}

const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
  start: { type: 'string', default: 'human' }, pin: { type: 'string', multiple: true, default: [] },
  goal: { type: 'string', default: 'unrouted=0,violations=0' }, 'min-gap': { type: 'string', default: '0.2' },
  'min-size': { type: 'string' }, axis: { type: 'string', default: 'both' },
  tries: { type: 'string', default: '8' }, keep: { type: 'string', default: '2' },
  step: { type: 'string', default: '0.5' },
} });
if (positionals.length !== 3) throw new Error('usage: shrink.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]');
const [json, pcb, out] = positionals.map(path => resolve(path));
const freerouting = process.env.FREEROUTING;
if (!freerouting) throw new Error('set FREEROUTING to the freerouting-cli executable');
const python = process.env.KICAD_PYTHON ?? 'C:/Program Files/KiCad/10.0/bin/python.exe';
const kicad = (name: string) => fileURLToPath(new URL(`../kicad/${name}.py`, import.meta.url));
const exec = promisify(execFile);
const run = async (script: string, ...args: string[]) => {
  try {
    return (await exec(python, [kicad(script), ...args], { maxBuffer: 1 << 24 })).stdout;
  } catch (error) {
    const process = error as Error & { stdout?: string; stderr?: string };
    throw new Error([process.stdout, process.stderr || process.message].filter(Boolean).join('\n').trim());
  }
};

function numeric(value: string, option: string, minimum: number): number {
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n) || n < minimum) throw new Error(`invalid ${option}: ${value}`);
  return n;
}

const step = numeric(v.step, '--step', Number.EPSILON), minGap = numeric(v['min-gap'], '--min-gap', 0);
const tries = numeric(v.tries, '--tries', 1), keep = numeric(v.keep, '--keep', 1);
if (![tries, keep].every(Number.isSafeInteger)) throw new Error('--tries and --keep must be integers');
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
const meetsGoals = (r: Route) => limits.every(([key, max]) => r[key] <= max);
const original: Board = JSON.parse(readFileSync(json, 'utf8'));
if (!Object.hasOwn(original.starts, v.start)) throw new Error(`unknown start: ${v.start}`);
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

  const dir = join(work, String(attempts.length + 1));
  mkdirSync(dir);
  const fresh = board.starts[v.start].map((p, i) => pinned[i] ? board.starts.human[i] : p);
  const wx = dx - (warm?.reduction.dx ?? 0), wy = dy - (warm?.reduction.dy ?? 0);
  const parent = warm && wx >= 0 && wy >= 0 ? shrinkBoard(original, warm.reduction.dx, warm.reduction.dy, prefixes) : null;
  const squeeze = parent && warm ? warm.result.poses.map((p, i) => pinned[i] ? board.starts.human[i] :
    squeezePoint(p, centreOf(parent.outline), wx, wy)) : null;

  const candidates: Candidate[] = [];
  for (const gap of [minGap, minGap + 0.1, minGap + 0.25]) {
    for (let i = squeeze ? -1 : 0; i < tries; i++) {
      const start = i === -1 ? squeeze! : fresh;
      const seed = retry * (tries + 1) + i + 2;
      const sim = new Sim(board, start, seed);
      Object.assign(sim.params, { gap, layers: board.layers ?? 2 });
      sim.pinned = pinned.slice();
      sim.restart(start, seed);
      while (!sim.done) sim.step(100);
      if (!sim.legal) continue;
      const result = score(board, sim.poses);
      candidates.push({ poses: sim.poses, gap, seed, cost: result.length + 1.5 * result.crossings });
    }
  }
  if (!candidates.length) return fail('no legal placement');
  candidates.sort((a, b) => a.cost - b.cost || a.gap - b.gap || a.seed - b.seed);

  let source = pcb;
  if (dx || dy) {
    source = join(dir, 'resized.kicad_pcb');
    await run('resize', pcb, source, '--dx', String(dx), '--dy', String(dy),
      ...prefixes.flatMap(p => ['--pin', p]));
  }
  let best: Layout | null = null, accepted: Layout | null = null;
  const failed: string[] = [], routedPoses = new Set<string>();
  for (const [index, candidate] of candidates.entries()) {
    const poses = { poses: Object.fromEntries(board.parts.flatMap((p, i) => pinned[i] ? [] : [[p.id, candidate.poses[i]]])) };
    const payload = JSON.stringify(poses);
    if (routedPoses.has(payload)) continue;
    if (routedPoses.size === keep) break;
    routedPoses.add(payload);
    const posePath = join(dir, `candidate-${index + 1}.json`);
    const placed = join(dir, `candidate-${index + 1}.kicad_pcb`);
    const path = join(dir, `candidate-${index + 1}-routed.kicad_pcb`);
    writeFileSync(posePath, payload);
    await run('apply', source, posePath, placed, '--clear-routing');
    try {
      const output = await run('route', placed, path, '--tool', freerouting!, '--reference', pcb, '--threads', '1', '--json');
      const line = output.split(/\r?\n/).reverse().find(l => l.startsWith('{'));
      if (!line) throw new Error('router returned no score');
      const route: Route = JSON.parse(line);
      if (![route.score, route.unrouted, route.violations, route.vias, route.track_mm].every(Number.isFinite))
        throw new Error('router returned an invalid score');
      const layout = { overall: overallSize(board, candidate.poses), route, path, poses: candidate.poses, area };
      if (!best || route.score < best.route.score) best = layout;
      if (meetsGoals(route) && (!accepted || route.score < accepted.route.score)) accepted = layout;
    } catch (error) {
      failed.push(String(error));
    }
  }
  report({ ...attempt, pass: !!accepted, best: (accepted ?? best)?.route, problem: failed.join('\n') });
  return { result: accepted };
}

const best = await searchSizes({ width, height, minWidth, minHeight, axis, step }, judge, entry => entry.result.area);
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
    overall: best.result.overall, area: best.result.area, areaSavedPercent: 100 * (1 - best.result.area / originalArea), route: best.result.route },
}, null, 2) + '\n');
if (best) {
  const routed = parse(best.result.path);
  for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru']) {
    const src = join(routed.dir, routed.name + ext);
    if (ext !== '.kicad_dru' || existsSync(src)) copyFileSync(src, join(out, 'best' + ext));
  }
  console.log(`\nBest ${(width - best.reduction.dx).toFixed(2)} × ${(height - best.reduction.dy).toFixed(2)} mm, ${(100 * (1 - best.result.area / originalArea)).toFixed(1)}% area saved, ${seconds.toFixed(1)} s`);
  const before = overallSize(original, original.starts.human), after = best.result.overall;
  console.log(`With overhanging parts ${after.width.toFixed(2)} × ${after.height.toFixed(2)} mm, was ${before.width.toFixed(2)} × ${before.height.toFixed(2)} mm`);
} else {
  console.error(`\nThe current size did not meet every goal with a new placement (${seconds.toFixed(1)} s).`);
  process.exitCode = 1;
}
