// node scripts/shrink.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { join, parse, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { boardArea, bounds, centreOf, connectorSpacing, edgeMoves, obviouslyTooSmall, overallSize, searchSizes, shrinkBoard, sizeGrid, squeezePoint } from '../src/engine/shrink.ts';
import type { Accepted, Judgement, Reduction, SearchOptions } from '../src/engine/shrink.ts';
import { EDGES } from '../src/engine/constraint-schema.ts';
import type { Edge, RawConstraints } from '../src/engine/constraint-schema.ts';
import { checkConstraints } from '../src/engine/constraints.ts';
import { aggregateDiagnostics } from '../src/engine/diagnosis.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import { intentFiles, intentFlags, loadBoard, reviewedIntent, routingConstraints, writeIntentSnapshot } from './board.ts';
import { scramble } from './scramble.ts';
import { CORES, Pool, simSettings } from './pool.ts';
import { distinctLayouts, findRoughRouter, rank, shortlist } from './rough.ts';
import { compareRoutes, describeFaults, isFaultFree } from './ranking.ts';
import { passedChecks, printRoutedIntent, routedIntentReport } from './routed-intent.ts';
import { boardInputs, checkRoutedIntent, constraintsFile, createRouting, protectInput, routingFlags, runScript, safeError, saveBest, sidecar, writeJson } from './routing.ts';
import type { RouteScore } from './routing.ts';
import { screen } from './runs.ts';
import type { Job } from './runs.ts';

type Route = RouteScore;
interface Layout {
  overall: { width: number; height: number }; route: Route; placed: string; path: string; poses: Pose[]; area: number;
  source: string; constraints: string; routing: ReturnType<typeof createRouting>; board: Board;
}
interface Candidate { poses: Pose[]; gap: number; seed: number; cost: number }
interface Attempt extends Reduction {
  width: number; height: number; areaPercent: number | null; retry: number;
  pass: boolean; best?: Route; problem?: string; sample?: number;
}

const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
  start: { type: 'string', default: 'human' }, pin: { type: 'string', multiple: true, default: [] },
  goal: { type: 'string', default: 'unrouted=0,violations=0' }, 'min-gap': { type: 'string', default: '0.2' },
  'min-size': { type: 'string' }, axis: { type: 'string', default: 'both' },
  edges: { type: 'string', default: 'right,bottom' }, 'min-connector-gap': { type: 'string', default: '0' },
  'move-mounting-holes': { type: 'boolean' }, repeat: { type: 'string', default: '0' },
  tries: { type: 'string', default: '8' }, keep: { type: 'string', default: '2' },
  step: { type: 'string', default: '0.5' }, jobs: { type: 'string', default: String(CORES) },
  set: { type: 'string', default: '' }, ...routingFlags, ...intentFlags,
} });
if (positionals.length !== 3) throw new Error('usage: shrink.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]');
const [json, pcb, out] = positionals.map(path => resolve(path));
function numeric(value: string, option: string, minimum: number): number {
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n) || n < minimum) throw new Error(`invalid ${option}: ${value}`);
  return n;
}

const step = numeric(v.step, '--step', 0.000001);
const tries = numeric(v.tries, '--tries', 1), keep = numeric(v.keep, '--keep', 1);
const jobs = numeric(v.jobs, '--jobs', 1);
const repeat = numeric(v.repeat, '--repeat', 0);
if (![tries, keep, jobs, repeat].every(Number.isSafeInteger) || repeat === 1)
  throw new Error('--tries, --keep and --jobs must be integers, and --repeat must be zero or an integer of at least two');
const pool = new Pool(jobs);
const roughRouter = findRoughRouter();
const placementTries = roughRouter ? 3 * tries : tries;
const axis = v.axis;
if (axis !== 'both' && axis !== 'x' && axis !== 'y' && axis !== 'fixed-aspect')
  throw new Error('--axis must be both, x, y or fixed-aspect');
const edges = [...new Set(v.edges.split(',').map(s => s.trim()))] as Edge[];
if (edges.some(e => !EDGES.includes(e))) throw new Error('--edges must list left, right, top or bottom');
const horizontal = edges.includes('left') || edges.includes('right'), vertical = edges.includes('top') || edges.includes('bottom');
if (axis === 'fixed-aspect' && (!horizontal || !vertical) || axis === 'x' && !horizontal || axis === 'y' && !vertical)
  throw new Error('--edges must allow movement along the requested axis');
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
  if (key === 'unrouted' && limit !== 0) throw new Error('shrink requires --goal unrouted=0');
  goals[key === 'track' ? 'track_mm' : key] = limit;
}
const limits = Object.entries(goals) as [keyof typeof goals, number][];
const meetsGoals = (r: Route, required: string[]) => r.hard === 0 && r.unrouted === 0 && limits.every(([key, max]) => r[key] <= max)
  && required.every(id => passedChecks(r).includes(id));
const settings = simSettings(v.set);
const moveMountingHoles = v['move-mounting-holes'] || settings.moveMountingHoles || false;
const minGap = numeric(settings.gap === undefined ? v['min-gap'] : String(settings.gap), '--min-gap', 0);
const minConnectorGap = numeric(v['min-connector-gap'], '--min-connector-gap', 0);
const prefixes = v.pin.flatMap(p => p.split(',')).map(p => p.trim()).filter(Boolean);
const requested = intentFiles(v), intended = requested && reviewedIntent(requested);
const limitsFile = constraintsFile(pcb, v);
const { board: original, pinned, compiled } = loadBoard(json, limitsFile, prefixes, moveMountingHoles, undefined, intended);
for (const group of compiled.lockedGroups) if (group.some(i => pinned[i])) for (const i of group) pinned[i] = true;
if (v.start !== 'random' && !Object.hasOwn(original.starts, v.start)) throw new Error(`unknown start: ${v.start}`);
const routedLimits = routingConstraints(out, original, limitsFile, [json, pcb, ...intended ? [intended.intent, intended.circuit] : []]);
const originalRouting = createRouting(out, pcb, { ...v, constraints: routedLimits }, { zones: 'rebuild', rough: roughRouter });
const project = parse(pcb);
if (!existsSync(join(project.dir, project.name + '.kicad_pro'))) throw new Error('input board needs its .kicad_pro');
for (const file of ['board.kicad_pcb', 'board.kicad_pro', 'board.kicad_dru', 'drc.json']) {
  const target = statSync(join(out, 'best', file), { throwIfNoEntry: false });
  if (target && [...boardInputs(pcb), ...originalRouting.inputs].some(input => {
    const source = statSync(input);
    return source.dev === target.dev && source.ino === target.ino;
  })) throw new Error('best/' + file + ' would overwrite an input');
}
const b = bounds(original.outline), width = b.x1 - b.x0, height = b.y1 - b.y0;
if (v['min-size'] && (minWidth > width + 1e-7 || minHeight > height + 1e-7)) throw new Error('--min-size exceeds the current board size');
const originalArea = boardArea(original);
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(out, 'attempts-'));
const originalIntent = intended && writeIntentSnapshot(out, intended, original.intent!, [json, pcb, ...originalRouting.inputs]);
const baseline = originalIntent?.compiled.checks.some(c => c.priority === 'required')
  ? await checkRoutedIntent(pcb, originalIntent, originalRouting.constraints) : undefined;
if (baseline?.intentError) throw new Error('cannot check intent on the original board: ' + baseline.intentError);
const originalPasses = passedChecks(baseline);
const retain = (route?: Route) => [...new Set([...originalPasses, ...passedChecks(route)])];
const originalConstraints = join(work, 'source.rubberband.json');
const raw = original.constraints as RawConstraints | undefined;
const fixedRefs = original.parts.flatMap((p, i) => pinned[i] ? [p.ref] : []);
writeJson(originalConstraints, { ...raw, fixed: [...new Set([...raw?.fixed ?? [], ...fixedRefs])] });
const attempts: Attempt[] = [];
let folders = 0;
const startTime = performance.now();

function report(attempt: Attempt): void {
  attempts.push(attempt);
  const { width, height, areaPercent, pass, problem, best } = attempt;
  const score = best && `score ${best.score}, open ${best.unrouted}, hard ${best.hard}, violations ${best.violations}, vias ${best.vias}, track ${best.track_mm} mm`;
  const label = attempt.sample === undefined ? attempt.retry ? ' (retry)' : '' : ` (repeat ${attempt.sample})`;
  console.log(`${width.toFixed(2)} × ${height.toFixed(2)} mm, ${areaPercent?.toFixed(1) ?? '—'}% area, ${pass ? 'PASS' : 'FAIL'}${label} — ${[score, problem].filter(Boolean).join('. ')}`);
}

async function judge(reduction: Reduction, retry: number, warm: Accepted<Layout> | null, sample?: number, before = warm?.result.route): Promise<Judgement<Layout>> {
  const { dx, dy } = reduction;
  let rejected = '';
  let board = shrinkBoard(original, dx, dy, prefixes, moveMountingHoles,
    { edges, pinned, groups: compiled.lockedGroups, reject: reason => { rejected = reason; } });
  const area = board ? boardArea(board) : null;
  const attempt: Attempt = { dx, dy, width: width - dx, height: height - dy,
    areaPercent: area === null ? null : 100 * area / originalArea, retry, pass: false, sample };
  const fail = (problem: string, canRetry = true) => {
    report({ ...attempt, problem }); return { result: null, retry: canRetry };
  };
  if (!board || area === null) return fail(rejected, false);
  let rules;
  try {
    const prepared = loadBoard(board, undefined, prefixes, moveMountingHoles, pinned, intended);
    board = prepared.board;
    rules = prepared.compiled;
  }
  catch (error) { return fail((error as Error).message, false); }
  if (obviouslyTooSmall(board, minGap)) return fail('parts and gaps exceed available area', false);

  const dir = join(work, String(++folders));
  mkdirSync(dir);
  const fresh = (seed: number) => (sample !== undefined || v.start === 'random' ? scramble(board, seed) : board.starts[v.start])
    .map((p, i) => pinned[i] ? board.starts.human[i] : p);
  const wx = dx - (warm?.reduction.dx ?? 0), wy = dy - (warm?.reduction.dy ?? 0);
  const prevMoves = warm && wx >= 0 && wy >= 0 ? edgeMoves(warm.reduction.dx, warm.reduction.dy, edges) : null;
  const nextMoves = edgeMoves(dx, dy, edges);
  const c = centreOf(original.outline);
  const squeeze = warm && prevMoves ? warm.result.poses.map((p, i) => pinned[i] ? board.starts.human[i] :
    squeezePoint(p, { x: c.x + (prevMoves.left - prevMoves.right) / 2, y: c.y + (prevMoves.top - prevMoves.bottom) / 2 }, {
      left: nextMoves.left - prevMoves.left, right: nextMoves.right - prevMoves.right,
      top: nextMoves.top - prevMoves.top, bottom: nextMoves.bottom - prevMoves.bottom,
    })) : null;

  const attemptGap = async (gap: number) => Promise.all(
    Array.from({ length: placementTries + (squeeze ? 1 : 0) }, (_, k) => {
      const i = squeeze ? k - 1 : k;
      const seed = (sample ?? 0) * 1_000_000 + retry * (placementTries + 1) + i + 2;
      const start = i === -1 ? squeeze! : fresh(seed);
      return pool.place({ board, start, seed, settings: { ...settings, gap, moveMountingHoles }, pinned, compiled: rules })
        .then(p => ({ ...p, gap, seed }));
    }));
  // Most sizes the search tries are simply too small. If the tightest spacing never fits, neither wider ones nor a retry will.
  const tight = await attemptGap(minGap);
  if (!tight.some(p => p.legal)) {
    const diagnosis = aggregateDiagnostics(tight);
    const conflicts = diagnosis.unresolved.flatMap(p => [p.part, ...p.blockers.map(b => b.part)]);
    const refs = [...new Set(conflicts)].map(i => board.parts[i].ref).slice(0, 12);
    const hard = checkConstraints(board, rules, tight[0].poses).slice(0, 3)
      .map(r => `${r.parts.join(', ')} ${r.detail}`);
    return fail([diagnosis.proof ?? 'No legal placement found', refs.length && `Conflicting parts are ${refs.join(', ')}`,
      diagnosis.restrictions.length && `Limited by ${diagnosis.restrictions.join(', ').toLowerCase()}`, ...hard.map(h => h.replace(/\.$/, ''))].filter(Boolean).join('. '), false);
  }
  const placed = [...tight, ...(await Promise.all([minGap + 0.1, minGap + 0.25].map(attemptGap))).flat()].filter(p => p.legal);
  const spacing = placed.map(p => connectorSpacing(board, p.poses, minConnectorGap));
  const candidates: Candidate[] = placed.filter((_, i) => !spacing[i]);
  if (!candidates.length) return fail(spacing[0]!, true);
  candidates.sort((a, b) => a.cost - b.cost || a.gap - b.gap || a.seed - b.seed);
  const distinct = [...new Map(candidates.map(c => [JSON.stringify(c.poses), c])).values()];
  const threads = Math.min(jobs, distinct.length);
  const estimates = roughRouter ? await pool.run(() => rank(board, distinct.map(c => c.poses), threads, roughRouter), threads) : null;
  const ranked = distinctLayouts(board, distinct, estimates);
  const selected = shortlist(board, distinct, estimates, ranked, estimates ? SAMPLE : ranked.length, 'rough').map(c => c.layout);
  const picked = new Set(selected);
  const ordered = [...selected, ...ranked.map(i => distinct[i]).filter(c => !picked.has(c))];

  let source = pcb;
  let constraints = originalConstraints;
  if (dx || dy) {
    source = join(dir, 'resized.kicad_pcb');
    constraints = sidecar(source, '.rubberband.json');
    const resized = await pool.run(() => runScript('resize.py', [pcb, source, '--dx', String(dx), '--dy', String(dy),
      '--edges', edges.join(','), '--constraints', originalConstraints,
      ...(moveMountingHoles ? ['--move-mounting-holes'] : [])]));
    if (!resized.ok) return fail(safeError(resized.stderr || resized.stdout), false);
  }
  const intent = intended && writeIntentSnapshot(dir, intended, board.intent!);
  const routing = createRouting(out, pcb, { ...v, constraints }, { zones: 'rebuild', rough: roughRouter, placementReference: source, intent });
  const required = retain(before);
  const failed: string[] = [];
  const rows: (Job & { candidate: Candidate; path: string })[] = ordered.map((candidate, index) => {
    const name = 'candidate-' + (index + 1);
    return { name, board: join(dir, name + '.kicad_pcb'), path: join(dir, name + '-fast.kicad_pcb'), candidate };
  });
  const applied = new Set<string>();
  let passed = false;
  const quick = await screen(rows, selected.length, 0, (j, preflight) => pool.run(async () => {
    if (!applied.has(j.name)) {
      try { await routing.apply(source, join(dir, j.name + '.json'), j.board, board, j.candidate.poses, pinned); }
      catch (error) { return { failed: true, error: String(error) }; }
      applied.add(j.name);
    }
    const route = await routing.route(j.board, j.path, { fast: true, placed: true, preflight, threads: 1, timeout: 300 });
    if (!route.failed && meetsGoals(route, required)) passed = true;
    return route;
  }), j => { if (j.fast?.failed) failed.push(j.fast.error); },
  n => console.log('All candidates rejected by preflight; routing the ' + n + ' with the fewest faults'), jobs, () => passed);
  const screened = quick.routed.flatMap(j => !j.fast || j.fast.failed ? [] : [{
    overall: overallSize(board, j.candidate.poses), route: j.fast, placed: j.board, path: j.path,
    poses: j.candidate.poses, area, source, constraints, routing, board: board!,
  }]);
  let accepted: Layout | null = screened.find(s => meetsGoals(s.route, required)) ?? null;
  if (!accepted && !screened.every(hopeless)) {
    const finals = await Promise.all(screened.filter(s => !hopeless(s)).slice(0, keep).map(s => finish(s).catch(error => { failed.push(String(error)); return s; })));
    screened.push(...finals);
    screened.sort((a, b) => compareRoutes(a.route, b.route));
    accepted = finals.filter(s => meetsGoals(s.route, required)).sort((a, b) => compareRoutes(a.route, b.route))[0] ?? null;
  }
  const closest = accepted ?? screened[0];
  const preflight = rows.find(j => j.rejection)?.rejection?.preflight;
  report({ ...attempt, pass: !!accepted, best: closest?.route,
    problem: accepted ? undefined : closest ? routeProblem(closest, required) :
      [failed[0] ?? 'No routing result', ...constraintProblems(preflight?.constraints).slice(0, 3)].join('. ') });
  return { result: accepted, retry: !!closest && !hopeless(closest) };
}

/** Too many missing connections for the full router or another handful of layouts to make up. */
const SAMPLE = 12, NEAR = 3;
const hopeless = (s: Layout) => s.route.unrouted > (goals.unrouted ?? 0) + NEAR;

function constraintProblems(findings: unknown[] = []): string[] {
  return findings.flatMap(item => {
    const finding = item as { soft?: boolean; rule?: string; parts?: string[]; detail?: string };
    return finding.soft ? [] : [[finding.rule, finding.parts?.join(', '), finding.detail].filter(Boolean).join(' ')];
  });
}

function routeProblem({ route, board, poses }: Layout, required: string[]): string {
  const faults = constraintProblems(route.constraints);
  const hot = [...new Set((route.hot ?? []).map(p =>
    `${p.kind.replaceAll('_', ' ')} near ${p.refs.length ? p.refs.join(', ') : `(${p.x.toFixed(2)}, ${p.y.toFixed(2)}) mm`}`))];
  const missed = limits.filter(([key, max]) => route[key] > max).map(([key, max]) => `${key} exceeds ${max}`);
  const regressed = required.length ? routedIntentReport(board, poses, route).rows
    .filter(r => required.includes(r.claim) && r.status !== 'passed')
    .map(r => r.claim + ' (' + (r.objects.join(', ') || r.what) + ') ' + r.status + '. ' + r.reason) : [];
  return [describeFaults(route), ...faults.slice(0, 3), ...hot.slice(0, 3), ...missed, ...regressed].join('. ');
}

async function finish(layout: Layout): Promise<Layout> {
  const path = layout.path.replace(/-fast\.kicad_pcb$/, '-routed.kicad_pcb');
  const threads = Math.min(4, jobs);
  const result = await pool.run(() => layout.routing.route(layout.placed, path, { placed: true, threads,
    timeout: 600, giveUp: 6 }), threads);
  if (result.failed) throw new Error(result.error);
  return { ...layout, path, route: result };
}

const search: SearchOptions = { width, height, minWidth, minHeight, axis, edges, step, probes: Math.max(1, Math.floor(jobs / 5)) };
const best = await searchSizes(search, judge, entry => entry.result.area,
  intended ? warm => JSON.stringify(retain(warm?.result.route).sort()) : undefined);
if (best && best.result.path.endsWith('-fast.kicad_pcb')) {
  // The search only asked whether it can be routed; tidy up the winner.
  const full = await finish(best.result).catch(() => null);
  if (full && meetsGoals(full.route, retain(best.result.route)) && compareRoutes(full.route, best.result.route) < 0) best.result = full;
}
const searchAttempts = attempts.slice();
const smaller = (a: Reduction, b: Reduction) => a.dx >= b.dx && a.dy >= b.dy && (a.dx > b.dx || a.dy > b.dy);
const limit = best ? searchAttempts.filter(a => !a.pass && smaller(a, best.reduction))
  .sort((a, b) => a.dx + a.dy - b.dx - b.dy || b.retry - a.retry)[0] : searchAttempts.at(-1);
const limiting = limit
  ? { width: limit.width, height: limit.height, problem: limit.problem }
  : { problem: 'Reached the smallest size allowed by the minimum dimensions and movable edges on this step grid' };
console.log(`\nSize limit${limit ? ` at ${limit.width.toFixed(2)} × ${limit.height.toFixed(2)} mm` : ''}. ${limiting.problem}`);

const measurements = [];
if (best && repeat) {
  const { nx, ny, sx, sy } = sizeGrid(search);
  const x = Math.round(best.reduction.dx / sx), y = Math.round(best.reduction.dy / sy);
  const neighbors = axis === 'fixed-aspect' ? [[1, 1]] : [[1, 0], [0, 1]].filter(([u]) => u ? nx > 0 : ny > 0);
  const sizes = [best.reduction];
  for (const direction of [-1, 1]) {
    const candidate = neighbors.map(([u, w]) => [x + direction * u, y + direction * w])
      .find(([a, b]) => a >= 0 && a <= nx && b >= 0 && b <= ny);
    if (candidate) sizes.push({ dx: Math.round(candidate[0] * sx * 1e6) / 1e6, dy: Math.round(candidate[1] * sy * 1e6) / 1e6 });
  }
  for (const size of sizes) {
    const first = attempts.length;
    for (let i = 1; i <= repeat; i++) await judge(size, 0, null, i, smaller(size, best.reduction) ? best.result.route : undefined);
    const trials = attempts.slice(first);
    const passed = trials.flatMap(a => a.pass && a.best ? [a.best] : []);
    const spread = (key: 'score' | 'vias' | 'track_mm') => passed.length
      ? [Math.min(...passed.map(r => r[key])), Math.max(...passed.map(r => r[key]))] : null;
    const measure = { ...size, width: width - size.dx, height: height - size.dy,
      passed: passed.length, trials: trials.length, score: spread('score'), vias: spread('vias'), track_mm: spread('track_mm') };
    measurements.push(measure);
    console.log(`Repeat ${measure.width.toFixed(2)} × ${measure.height.toFixed(2)} mm. ${measure.passed} of ${measure.trials} passed` +
      (measure.track_mm ? `, track ${measure.track_mm.join('–')} mm, vias ${measure.vias!.join('–')}` : ''));
  }
}
const seconds = (performance.now() - startTime) / 1000;
console.log('\nSize (mm)           Area      Result       Score  Open  Viol  Vias  Track');
for (const a of searchAttempts) {
  const size = `${a.width.toFixed(2)} × ${a.height.toFixed(2)}`.padEnd(19);
  const area = (a.areaPercent?.toFixed(1) ?? '—').padStart(6);
  const label = (a.pass ? 'pass' : 'fail') + (a.retry ? ' (retry)' : '');
  console.log(`${size} ${area}%  ${label.padEnd(12)} ${[a.best?.score, a.best?.unrouted, a.best?.violations, a.best?.vias, a.best?.track_mm].map(n => String(n ?? '—').padStart(5)).join(' ')}`);
}
writeFileSync(join(out, 'shrink.json'), JSON.stringify({
  original: { width, height, area: originalArea }, goals, axis, edges, step, minWidth, minHeight,
  minConnectorGap, moveMountingHoles, seconds, limiting, attempts, measurements,
  best: best && { ...best.reduction, width: width - best.reduction.dx, height: height - best.reduction.dy,
    complete: isFaultFree(best.result.route), overall: best.result.overall, area: best.result.area,
    reference: relative(out, best.result.source), constraints: relative(out, best.result.constraints),
    areaSavedPercent: 100 * (1 - best.result.area / originalArea), route: best.result.route },
}, null, 2) + '\n');
if (intended) {
  const report = routedIntentReport(best?.result.board ?? original, best?.result.poses, best?.result.route);
  const target = join(out, 'intent-report.json');
  protectInput(target, [intended.intent, intended.circuit, json, ...originalRouting.inputs]);
  writeJson(target, report);
  printRoutedIntent(report);
}
if (best) {
  saveBest(out, best.result.path);
  const label = isFaultFree(best.result.route) ? 'Best' : `Best incomplete (${describeFaults(best.result.route)})`;
  console.log(`\n${label} ${(width - best.reduction.dx).toFixed(2)} × ${(height - best.reduction.dy).toFixed(2)} mm, ${(100 * (1 - best.result.area / originalArea)).toFixed(1)}% area saved, ${seconds.toFixed(1)} s`);
  const before = overallSize(original, original.starts.human), after = best.result.overall;
  console.log(`With overhanging parts ${after.width.toFixed(2)} × ${after.height.toFixed(2)} mm, was ${before.width.toFixed(2)} × ${before.height.toFixed(2)} mm`);
} else {
  console.error(`\nThe current size did not meet every goal with a new placement (${seconds.toFixed(1)} s).`);
  process.exitCode = 1;
}
