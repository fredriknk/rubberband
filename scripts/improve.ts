import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { intentFiles, intentFlags, loadBoard, reviewedIntent, routingConstraints, wishReport, writeIntentSnapshot } from './board.ts';
import { criticalWeights, withCriticalScore } from './critical.ts';
import { compareRoutes, isFaultFree } from './ranking.ts';
import { CORES, simSettings } from './pool.ts';
import type { Pose } from '../src/engine/types.ts';
import { clearedFault, faultHistory, repairProposer, strategyTable } from './repair.ts';
import type { Attempt } from './repair.ts';
import { DUPLICATE_DISTANCE, layoutDistance } from './rough.ts';
import { printRoutedIntent, routedIntentReport } from './routed-intent.ts';

import { constraintsFile, createRouting, protectInput, routingFlags, saveBest, writeJson } from './routing.ts';
import type { RouteScore, RoutingResult as Routing } from './routing.ts';
export type { RouteScore } from './routing.ts';

export interface Candidate {
  id: string;
  poses: Pose[];
  variant?: string;
  parent?: string;
  seed?: number;
  attempt?: Attempt;
}
interface Ranked { candidate: Candidate; full: RouteScore; fast?: RouteScore }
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
  distance?: (a: Pose[], b: Pose[]) => number;
  observe?: (route: RouteScore) => void;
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
  options.observe?.(full);
  let beam: Ranked[] = [{ candidate: start, full }];
  const history: Round[] = [];
  const record = (number: number, shake: boolean, trials: Trial[]) => {
    const round = { number, shake, best: beam[0], beam, trials };
    history.push(round);
    report(round);
  };
  const distinct = <T extends { candidate: Candidate }>(ranked: T[], limit: number) => {
    const keep: T[] = [];
    for (const entry of ranked) {
      if (keep.length >= limit) break;
      if (!options.distance || keep.every(k => options.distance!(k.candidate.poses, entry.candidate.poses) > DUPLICATE_DISTANCE))
        keep.push(entry);
    }
    return keep;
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
        if (seen.has(key)) {
          if (candidate.attempt) candidate.attempt.outcome = 'duplicate';
          continue;
        }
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
    const screened = trials.flatMap(trial => trial.fast && !trial.fast.failed ? [{ trial, candidate: trial.candidate, fast: trial.fast }] : [])
      .sort((a, b) => compareRoutes(a.fast, b.fast));
    const shortlist = distinct(screened, Math.max(2, options.beam));
    await parallel(shortlist, options.jobs, async ({ trial }) => {
      if (!expired()) trial.full = await judge(trial.candidate, 'full');
    });
    for (const { candidate, fast, full } of trials) {
      const previous = beam.find(p => p.candidate.id === candidate.parent);
      const attempt = candidate.attempt;
      const routed = full && !full.failed ? full : fast && !fast.failed ? fast : undefined;
      if (routed) options.observe?.(routed);
      if (!attempt || !previous || !routed) continue;
      const evidence = routed === full ? 'full' : 'fast';
      const before = previous[evidence];
      if (!before) continue;
      if (attempt.fault) {
        const cleared = clearedFault(attempt.fault, before, routed);
        if (cleared === undefined) continue;
        attempt.outcome = cleared ? 'cleared' : 'still present';
      } else {
        attempt.outcome = compareRoutes(routed, before) < 0 ? 'improved' : 'unchanged';
      }
      attempt.evidence = evidence;
    }
    const entrants = shortlist.flatMap(({ candidate, fast, trial: { full } }) =>
      full && !full.failed ? [{ candidate, full, fast }] : []);
    const previous = beam[0].full;
    beam = distinct([...beam, ...entrants].sort((a, b) => compareRoutes(a.full, b.full)), options.beam);
    record(number, shake, trials);
    if (compareRoutes(beam[0].full, previous) < 0) stalled = 0;
    else if (shake) break;
    else stalled++;
    shake = stalled >= 2;
  }
  return { best: beam[0], history };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    from: { type: 'string' }, start: { type: 'string' }, ...routingFlags, ...intentFlags,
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
  const requested = intentFiles(values), intended = requested && reviewedIntent(requested);
  const constraints = constraintsFile(pcb, values);
  const { board, pinned, compiled } = loadBoard(json, constraints, values.pin.split(',').filter(Boolean), false, undefined, intended);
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
  const poses = start.map((pose, i) => pinned[i] ? board.starts.human[i] : pose);
  const settings = { ...(weights ? { priority: 1 } : {}), ...simSettings(values.set) };
  mkdirSync(out, { recursive: true });
  const intent = intended && writeIntentSnapshot(out, intended, board.intent!, [json, reference, ...values.from ? [values.from] : []]);
  const limits = routingConstraints(out, board, constraints, [json, reference,
    ...intended ? [intended.intent, intended.circuit] : [], ...values.from ? [values.from] : []]);
  const routing = createRouting(out, reference, { ...values, constraints: limits }, { intent });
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
  const attempts: Attempt[] = [];
  const failures = faultHistory();
  const propose = repairProposer(board, compiled, pinned, settings, failures, attempts, values.zones === 'follow');
  let saved: string | undefined;
  const results = await improve({ id: 'start', poses },
    { ...options, distance: layoutDistance(board), observe: failures.observe },
    ({ candidate, full }, seed, _child, shake) => propose(candidate, full, seed, shake), judge, round => {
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
  for (const line of wishReport(board, compiled, results.best.candidate.poses)) console.log(line);
  if (intended) {
    const best = results.best;
    const report = routedIntentReport(board, best.candidate.poses, best.full);
    const target = file('intent-report', '.json');
    protectInput(target, [intended.intent, intended.circuit, json, ...routing.inputs]);
    writeJson(target, report);
    printRoutedIntent(report);
  }
  const strategies = strategyTable(attempts);
  if (strategies.length) console.table(strategies);
  writeFileSync(file('results', '.json'), JSON.stringify({ ...results, attempts, strategies, faults: failures.summary() }, null, 2));
}

if (import.meta.main) await main();
