import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { RUN_TICKS, Sim } from '../src/engine/sim.ts';
import { criticalWeights, routedRank, withCriticalScore } from './critical.ts';
import type { CriticalRoute } from './critical.ts';
import { CORES, routeLimit, runKicad } from './pool.ts';
import { findRoughRouter, rank } from './rough.ts';
import type { SimParams } from '../src/engine/sim.ts';
import type { Board, Pose, Pt } from '../src/engine/types.ts';

interface HotSpot extends Pt { kind: string; refs: string[] }
export interface RouteScore extends CriticalRoute {
  failed?: false;
  score: number;
  unrouted: number;
  violations: number;
  vias: number;
  track_mm: number;
  hot: HotSpot[];
  via_positions: Pt[];
}
type Routing = RouteScore | { failed: true; error: string; exit?: string | number; log?: string };
export interface Candidate {
  id: string;
  poses: Pose[];
  variant?: string;
  parent?: string;
  seed?: number;
}
interface Ranked { candidate: Candidate; full: RouteScore }
interface Trial { candidate: Candidate; fast?: Routing; full?: Routing }
interface Round {
  number: number;
  shake: boolean;
  best: Ranked;
  beam: Ranked[];
  trials: Trial[];
}
interface SearchOptions {
  rounds: number;
  children: number;
  beam: number;
  jobs: number;
  expired?: () => boolean;
}
type Propose = (parent: Ranked, seed: number, child: number, shake: boolean) => Candidate | undefined;
/** Estimate layouts without routing them. Null when no estimate is available. */
type Estimate = (layouts: Pose[][]) => Promise<{ index: number; score: number }[] | null>;
type Judge = (candidate: Candidate, mode: 'fast' | 'full') => Promise<Routing>;

const poseKey = (poses: Pose[]) => JSON.stringify(poses.map(({ x, y, rot }) =>
  [Math.round(x * 1e6), Math.round(y * 1e6), Math.round(((rot % 360 + 360) % 360) * 1e6) % 360_000_000]));

/** Nudges tried per child when a rough estimate can pick the most promising one. */
const NUDGES = 3;

async function parallel<T>(items: T[], jobs: number, processItem: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) await processItem(items[next++]);
  }));
}

export async function improve(
  start: Candidate, options: SearchOptions, propose: Propose, judge: Judge, report: (round: Round) => void = () => {},
  estimate?: Estimate,
) {
  const full = await judge(start, 'full');
  if (full.failed) throw new Error(`starting layout failed: ${full.error}${full.log ? ` (${full.log})` : ''}`);
  let beam: Ranked[] = [{ candidate: start, full }];
  const history: Round[] = [];
  const record = (number: number, shake: boolean, trials: Trial[]) => {
    const round = { number, shake, best: beam[0], beam, trials };
    history.push(round);
    report(round);
  };
  const seen = new Set([poseKey(start.poses)]);
  const expired = options.expired ?? (() => false);
  let seed = 0;
  let stalled = 0;
  let shake = false;
  record(0, false, [{ candidate: start, full }]);
  for (let number = 1; (number <= options.rounds || shake) && !expired(); number++) {
    const slots: Candidate[][] = [];
    for (const parent of shake ? beam.slice(0, 1) : beam) {
      for (let child = 0; child < options.children && !expired(); child++) {
        const nudges: Candidate[] = [];
        for (let i = 0; i < (estimate ? NUDGES : 1); i++) {
          const candidate = propose(parent, ++seed, child, shake);
          if (!candidate) continue;
          const key = poseKey(candidate.poses);
          if (seen.has(key)) continue;
          seen.add(key);
          nudges.push(candidate);
        }
        if (nudges.length) slots.push(nudges);
      }
    }
    const nudges = slots.flat();
    const estimates = estimate && nudges.length > slots.length ? await estimate(nudges.map(n => n.poses)) : null;
    const scores = new Map(estimates?.map(({ index, score }) => [nudges[index], score]));
    const trials: Trial[] = slots.map(slot => ({
      candidate: slot.reduce((best, n) => scores.get(n)! < scores.get(best)! ? n : best),
    }));
    await parallel(trials, options.jobs, async trial => {
      if (!expired()) trial.fast = await judge(trial.candidate, 'fast');
    });
    const shortlist = trials.flatMap(trial => trial.fast && !trial.fast.failed ? [{ trial, fast: trial.fast }] : [])
      .sort((a, b) => routedRank(a.fast) - routedRank(b.fast))
      .slice(0, Math.max(2, options.beam)).map(({ trial }) => trial);
    await parallel(shortlist, options.jobs, async trial => {
      if (!expired()) trial.full = await judge(trial.candidate, 'full');
    });
    const entrants = shortlist.flatMap(({ candidate, full }) => full && !full.failed ? [{ candidate, full }] : []);
    const previous = routedRank(beam[0].full);
    beam = [...beam, ...entrants].sort((a, b) => routedRank(a.full) - routedRank(b.full)).slice(0, options.beam);
    record(number, shake, trials);
    if (routedRank(beam[0].full) < previous) stalled = 0;
    else if (shake) break;
    else stalled++;
    shake = stalled >= 2;
  }
  return { best: beam[0], history };
}

const distance = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

function placementProposer(board: Board, pinned: boolean[], params: Partial<SimParams>): Propose {
  return ({ candidate: parent, full }, seed, child, shake) => {
    const faulted = full.unrouted + full.violations > 0;
    const points = faulted ? full.hot : full.via_positions;
    const local = [...new Map(points.map(p => [`${p.x},${p.y}`, p])).values()];
    // Every shaken child loosens the parts around another crowded spot.
    const crowded = shake ? local.map(point => ({ point, count: points.filter(p => distance(p, point) <= 4).length }))
      .sort((a, b) => b.count - a.count) : [];
    const worst = crowded[Math.floor(child * crowded.length / 11) % (crowded.length || 1)]?.point;
    const strategy = child % 4;
    const variants = faulted ? ['local', 'wider', 'space', 'congestion'] : ['shorter', 'fewer-vias', 'space', 'congestion'];
    const variant = shake ? 'shake' : variants[strategy];
    const settings = { layers: board.layers ?? 2, ...params };
    if (variant === 'space') settings.halo = (params.halo ?? 0) + 0.25;
    if (variant === 'congestion') settings.congestion = (params.congestion ?? 0) + 0.8;
    if (variant === 'shorter') settings.crossCost = (params.crossCost ?? 1.5) * 0.5;
    if (variant === 'fewer-vias') settings.crossCost = (params.crossCost ?? 1.5) + 1.5;
    let start = parent.poses;
    let fixed = pinned;
    if (shake) {
      const focus = worst ?? start.find((_, i) => !pinned[i] && !board.parts[i].connector);
      if (!focus) return;
      const neighbors = start.map((pose, i) => ({ i, d: distance(pose, focus) }))
        .filter(({ i }) => !pinned[i] && !board.parts[i].connector)
        .sort((a, b) => a.d - b.d).slice(0, 6);
      const selected = new Map(neighbors.map(({ i }, rank) => [i, rank]));
      fixed = pinned.map((pin, i) => pin || !selected.has(i));
      start = start.map((pose, i) => {
        const rank = selected.get(i);
        if (rank === undefined) return pose;
        const angle = 2 * Math.PI * (rank / selected.size + (seed * 0.618) % 1);
        return { x: focus.x + 6 * Math.cos(angle), y: focus.y + 6 * Math.sin(angle), rot: pose.rot + 90 };
      });
      const settle = new Sim(board, start, seed);
      Object.assign(settle.params, settings);
      settle.pinned = fixed;
      settle.restart(start, seed);
      settle.step(RUN_TICKS);
      if (!settle.legal) return;
      start = settle.poses;
    }
    const sim = new Sim(board, start, seed);
    Object.assign(sim.params, settings);
    sim.pinned = fixed;
    const hot = !faulted ? local : variant === 'local' && local.length ? [local[(seed - 1) % local.length]] : local;
    const heat = shake ? 0.85 : [0.12, 0.32, 0.48, 0.6][strategy];
    const hotRadius = shake ? 7 : [2.5, 5, 3.5, 4.5][strategy];
    sim.refine(start, { seed, ticks: 180, heat, hot: shake && worst ? [worst] : hot, hotRadius });
    while (!sim.done) sim.step(100);
    if (sim.legal) return { id: `child-${seed}`, poses: sim.poses, variant, parent: parent.id, seed };
  };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    from: { type: 'string' }, start: { type: 'string' },
    rounds: { type: 'string', default: '6' }, children: { type: 'string', default: '10' },
    beam: { type: 'string', default: '2' }, jobs: { type: 'string', default: String(CORES) },
    pin: { type: 'string', default: '' }, set: { type: 'string', default: '' },
    critical: { type: 'boolean' }, weight: { type: 'string', multiple: true, default: [] },
  } });
  const [json, pcb, directory] = positionals;
  if (positionals.length !== 3 || (values.from !== undefined && values.start !== undefined)) {
    throw new Error('usage: improve.ts BOARD.json BOARD.kicad_pcb OUTDIR [--from POSES.json | --start NAME] [options]');
  }
  const positive = (name: 'rounds' | 'children' | 'beam' | 'jobs') => {
    const n = Number(values[name]);
    if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
    return n;
  };
  const timeLimit = process.env.RUBBERBAND_IMPROVE_MINUTES;
  const deadline = timeLimit === undefined ? Infinity : Date.now() + Number(timeLimit) * 60_000;
  if (!(deadline > Date.now())) throw new Error('RUBBERBAND_IMPROVE_MINUTES must be positive');
  const options = {
    rounds: positive('rounds'), children: positive('children'), beam: positive('beam'), jobs: positive('jobs'),
    expired: () => Date.now() >= deadline,
  };
  const freerouting = process.env.FREEROUTING;
  if (!freerouting) throw new Error('set FREEROUTING to the Freerouting CLI executable');
  const python = process.env.KICAD_PYTHON ?? 'C:/Program Files/KiCad/10.0/bin/python.exe';
  const board: Board = JSON.parse(readFileSync(json, 'utf8'));
  const weights = criticalWeights(board, values.critical, values.weight);
  const reference = resolve(pcb), out = resolve(directory);
  if (dirname(reference).toLowerCase() === out.toLowerCase() &&
      /^(best|start-(placed|full)|child-\d+-(placed|fast|full))$/i.test(basename(reference, extname(reference)))) {
    throw new Error('routing outputs would overwrite the input board');
  }
  const startName = values.start ?? 'human';
  const startFile = values.from !== undefined ? JSON.parse(readFileSync(values.from, 'utf8')) : undefined;
  const start = values.from !== undefined ? board.parts.map((part, i) => startFile?.poses?.[part.id] ?? board.starts.human[i])
    : board.starts[startName];
  if (!start) throw new Error(`unknown start "${startName}"`);
  if (values.from !== undefined && (!startFile?.poses || typeof startFile.poses !== 'object' || Array.isArray(startFile.poses))) {
    throw new Error('--from requires a JSON object with poses keyed by footprint UUID');
  }
  if (start.length !== board.parts.length || start.some(p => !p || ![p.x, p.y, p.rot].every(Number.isFinite))) {
    throw new Error('starting poses must include finite x, y and rot for every footprint');
  }
  const prefixes = values.pin.split(',').filter(Boolean);
  const pinned = board.parts.map(part => part.locked || prefixes.some(prefix => part.ref.startsWith(prefix)));
  const poses = start.map((pose, i) => pinned[i] ? board.starts.human[i] : pose);
  const defaults = new Sim(board, poses).params;
  const settings: [string, number | boolean][] = weights ? [['priority', 1]] : [];
  for (const setting of values.set.split(',').filter(Boolean)) {
    const [key, value, extra] = setting.split('=');
    const type = typeof defaults[key as keyof SimParams];
    const parsed = value === 'true' ? true : value === 'false' ? false : Number(value);
    if (!Object.hasOwn(defaults, key) || !value?.trim() || extra !== undefined ||
        typeof parsed !== type || (typeof parsed === 'number' && !Number.isFinite(parsed))) {
      throw new Error(`invalid simulation setting "${setting}"`);
    }
    settings.push([key, parsed]);
  }
  const kicad = (script: string) => fileURLToPath(new URL(`../kicad/${script}`, import.meta.url));
  const run = (args: string[], seconds?: number) => runKicad(python, ['-B', ...args], seconds);
  mkdirSync(out, { recursive: true });
  const file = (id: string, name: string) => join(out, `${id}${name}`);
  const writePoses = (path: string, values: Pose[]) => writeFileSync(path, JSON.stringify({
    poses: Object.fromEntries(board.parts.flatMap((part, i) => pinned[i] ? [] : [[part.id, values[i]]])),
  }));
  const judge: Judge = async (candidate, mode) => {
    const poseFile = file(candidate.id, '.json');
    const placed = file(candidate.id, '-placed.kicad_pcb');
    if (mode === 'fast' || candidate.id === 'start') {
      writePoses(poseFile, candidate.poses);
      const applied = await run([kicad('apply.py'), reference, poseFile, placed, '--clear-routing']);
      if (!applied.ok) return { failed: true, error: [applied.stdout, applied.stderr].join('\n').trim() };
    }
    const timeout = Math.max(1, Math.min(mode === 'fast' ? 300 : 600, Math.floor((deadline - Date.now()) / 1000) - 5));
    const result = await run([kicad('route.py'), placed, file(candidate.id, `-${mode}.kicad_pcb`),
      '--tool', freerouting, '--reference', reference, '--timeout', String(timeout), '--json', '--threads', mode === 'fast' ? '1' : '4',
      ...(mode === 'fast' ? ['--fast'] : [])], routeLimit(timeout));
    const line = result.stdout.split('\n').reverse().find(l => l.startsWith('{'));
    if (line) {
      const routing: Routing = JSON.parse(line);
      if (result.ok || routing.failed) return routing.failed ? routing : withCriticalScore(routing, weights);
    }
    return { failed: true, error: [result.stdout, result.stderr].join('\n').trim() || 'missing routing result' };
  };
  const rough = findRoughRouter();
  const history: Round[] = [];
  let saved: string | undefined;
  const results = await improve({ id: 'start', poses }, options, placementProposer(board, pinned, Object.fromEntries(settings)), judge, round => {
    const { full, candidate } = round.best;
    if (saved !== candidate.id) {
      copyFileSync(file(candidate.id, '.json'), file('best', '.json'));
      for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru']) {
        const source = file(candidate.id, `-full${ext}`);
        if (existsSync(source)) copyFileSync(source, file('best', ext));
        else if (ext === '.kicad_pro') writeFileSync(file('best', ext), '{}\n');
      }
      saved = candidate.id;
    }
    history.push(round);
    writeFileSync(file('history', '.json'), JSON.stringify(history, null, 2));
    const label = round.number === 0 ? 'start' : `round ${round.number}${round.shake ? ' (shake)' : ''}`;
    const critical = weights ? `  critical ${full.critical!.toFixed(1)} mm  ranked ${routedRank(full).toFixed(1)}` : '';
    console.log(`${label}  score ${full.score.toFixed(1)}${critical}  unrouted ${full.unrouted}  violations ${full.violations}  vias ${full.vias}  track ${full.track_mm.toFixed(1)} mm`);
  }, rough ? layouts => rank(board, layouts, options.jobs, rough) : undefined);
  if (weights) writeFileSync(file('results', '.json'), JSON.stringify(results, null, 2));
}

if (import.meta.main) await main();
