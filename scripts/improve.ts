import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { RUN_TICKS, Sim } from '../src/engine/sim.ts';
import { criticalWeights, withCriticalScore } from './critical.ts';
import { compareRoutes, isFaultFree } from './ranking.ts';
import { CORES, simSettings } from './pool.ts';
import type { SimParams } from '../src/engine/sim.ts';
import type { Board, Pose, Pt } from '../src/engine/types.ts';

import { createRouting, routingFlags, saveBest } from './routing.ts';
import type { RouteScore, RoutingResult as Routing } from './routing.ts';
export type { RouteScore } from './routing.ts';

export interface Candidate {
  id: string;
  poses: Pose[];
  variant?: string;
  parent?: string;
  seed?: number;
}
interface Ranked { candidate: Candidate; full: RouteScore }
interface Trial { candidate: Candidate; fast?: Routing; rejection?: Routing; full?: Routing }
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
type Judge = (candidate: Candidate, mode: 'fast' | 'full', fallback?: boolean) => Promise<Routing>;

const poseKey = (poses: Pose[]) => JSON.stringify(poses.map(({ x, y, rot }) =>
  [Math.round(x * 1e6), Math.round(y * 1e6), Math.round(((rot % 360 + 360) % 360) * 1e6) % 360_000_000]));

async function parallel<T>(items: T[], jobs: number, processItem: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) await processItem(items[next++]);
  }));
}

export async function improve(
  start: Candidate, options: SearchOptions, propose: Propose, judge: Judge, report: (round: Round) => void = () => {},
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
    const trials: Trial[] = [];
    for (const parent of shake ? beam.slice(0, 1) : beam) {
      for (let child = 0; child < options.children && !expired(); child++) {
        const candidate = propose(parent, ++seed, child, shake);
        if (!candidate) continue;
        const key = poseKey(candidate.poses);
        if (seen.has(key)) continue;
        seen.add(key);
        trials.push({ candidate });
      }
    }
    await parallel(trials, options.jobs, async trial => {
      if (!expired()) trial.fast = await judge(trial.candidate, 'fast');
    });
    if (trials.length && trials.every(t => t.fast?.rejected) && !expired()) {
      const count = (trial: Trial) => (trial.fast?.preflight?.faults ?? Infinity) + (trial.fast?.preflight?.constraints?.length ?? 0);
      const fallback = [...trials].sort((a, b) => count(a) - count(b)).slice(0, Math.max(2, options.beam));
      console.log('All candidates rejected by preflight; routing the ' + fallback.length + ' with the fewest faults');
      await parallel(fallback, options.jobs, async trial => {
        if (!expired()) {
          trial.rejection = trial.fast;
          trial.fast = await judge(trial.candidate, 'fast', true);
        }
      });
    }
    const shortlist = trials.flatMap(trial => trial.fast && !trial.fast.failed ? [{ trial, fast: trial.fast }] : [])
      .sort((a, b) => compareRoutes(a.fast, b.fast))
      .slice(0, Math.max(2, options.beam)).map(({ trial }) => trial);
    await parallel(shortlist, options.jobs, async trial => {
      if (!expired()) trial.full = await judge(trial.candidate, 'full');
    });
    const entrants = shortlist.flatMap(({ candidate, full }) => full && !full.failed ? [{ candidate, full }] : []);
    const previous = beam[0].full;
    beam = [...beam, ...entrants].sort((a, b) => compareRoutes(a.full, b.full)).slice(0, options.beam);
    record(number, shake, trials);
    if (compareRoutes(beam[0].full, previous) < 0) stalled = 0;
    else if (shake) break;
    else stalled++;
    shake = stalled >= 2;
  }
  return { best: beam[0], history };
}

const distance = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

function placementProposer(board: Board, pinned: boolean[], params: Partial<SimParams>): Propose {
  return ({ candidate: parent, full }, seed, child, shake) => {
    const faulted = !isFaultFree(full);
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
    from: { type: 'string' }, start: { type: 'string' }, ...routingFlags,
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
  const settings = { ...(weights ? { priority: 1 } : {}), ...simSettings(new Sim(board, poses).params, values.set) };
  const routing = createRouting(out, reference, values);
  mkdirSync(out, { recursive: true });
  const file = (id: string, name: string) => join(out, id + name);
  const judge: Judge = async (candidate, mode, fallback = false) => {
    const fast = mode === 'fast', placed = file(candidate.id, '-placed.kicad_pcb');
    if ((fast && !fallback) || candidate.id === 'start') {
      try { await routing.apply(reference, file(candidate.id, '.json'), placed, board, candidate.poses, pinned); }
      catch (error) { return { failed: true, error: String(error) }; }
    }
    const route = { fast, placed: true, threads: fast ? 1 : 4, timeout: fast ? 300 : 600,
      preflight: fast && !fallback ? 'reject' as const : 'report' as const };
    const timeout = Math.max(1, Math.min(routing.parameters(route).timeout, Math.floor((deadline - Date.now()) / 1000) - 5));
    const result = await routing.route(placed, file(candidate.id, '-' + mode + '.kicad_pcb'), route, timeout);
    return result.failed ? result : withCriticalScore(result, weights);
  };
  const history: Round[] = [];
  let saved: string | undefined;
  const results = await improve({ id: 'start', poses }, options, placementProposer(board, pinned, settings), judge, round => {
    const { full, candidate } = round.best;
    if (saved !== candidate.id) {
      saveBest(out, file(candidate.id, '-full.kicad_pcb'), file(candidate.id, '.json'), [json, reference, ...routing.inputs]);
      saved = candidate.id;
    }
    history.push(round);
    writeFileSync(file('history', '.json'), JSON.stringify(history, null, 2));
    const label = round.number === 0 ? 'start' : `round ${round.number}${round.shake ? ' (shake)' : ''}`;
    const critical = weights ? `  critical ${full.critical!.toFixed(1)} mm  ranked ${full.critical_score!.toFixed(1)}` : '';
    console.log(`${label}  ${isFaultFree(full) ? 'best' : 'best incomplete'} ${candidate.id}  score ${full.score.toFixed(1)}${critical}  hard ${full.hard ?? 0}  unrouted ${full.unrouted}  violations ${full.violations}  vias ${full.vias}  track ${full.track_mm.toFixed(1)} mm`);
  });
  if (weights) writeFileSync(file('results', '.json'), JSON.stringify(results, null, 2));
}

if (import.meta.main) await main();
