import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { growRoutingMargins, Router } from '../src/engine/router.ts';
import type { Estimate, RoutingMargin } from '../src/engine/router.ts';
import { Sim } from '../src/engine/sim.ts';
import type { SimParams } from '../src/engine/sim.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import { CORES, Pool } from './pool.ts';
import { scramble } from './scramble.ts';
import { compareRoutes, describeFaults, isFaultFree } from './ranking.ts';
import { createRouting, routingFlags, saveBest } from './routing.ts';
import type { RoutingResult } from './routing.ts';
import { screen } from './runs.ts';
import type { Job } from './runs.ts';

interface Candidate { seed: number; round: number; poses: Pose[]; rough: Estimate }
interface Search { board: Board; pinned: boolean[]; settings: Partial<SimParams>; seeds: number[]; rounds: number; keep: number }
interface SearchResult { candidates: Candidate[]; legal: number; baseMs: number; springMs: number }
const wasmPath = new URL('../router/rough_router.wasm', import.meta.url);
const rank = (a: Candidate, b: Candidate) => a.rough.score - b.rough.score || a.seed - b.seed || a.round - b.round;
const poseKey = (poses: Pose[]) => JSON.stringify(poses.map(({ x, y, rot }) =>
  [Math.round(x * 1e4), Math.round(y * 1e4), Math.round(((rot % 360 + 360) % 360) * 1e4) % 3_600_000]));

function shortlist(candidates: Candidate[], keep: number): Candidate[] {
  const seen = new Set<string>(), out: Candidate[] = [];
  for (const candidate of candidates.sort(rank)) {
    const key = poseKey(candidate.poses);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
    if (out.length === keep) break;
  }
  return out;
}

function search({ board, pinned, settings, seeds, rounds, keep }: Search, module: WebAssembly.Module): SearchResult {
  const router = new Router(module, board);
  const sim = new Sim(board, board.starts.human);
  Object.assign(sim.params, { layers: board.layers ?? 2 }, settings);
  sim.pinned = pinned;
  let placements: Candidate[] = [];
  let legal = 0, baseMs = 0, springMs = 0;
  for (const seed of seeds) {
    const startTime = performance.now();
    const start = scramble(board, seed).map((pose, i) => pinned[i] ? board.starts.human[i] : pose);
    sim.restart(start, seed);
    while (!sim.done) sim.step(100);
    let routed = sim.legal && rounds ? router.route(sim.poses) : undefined;
    const initial = routed?.estimate ?? (sim.legal ? router.estimate(sim.poses) : undefined);
    baseMs += performance.now() - startTime;
    if (!initial) continue;
    legal++;
    placements.push({ seed, round: 0, poses: sim.poses, rough: initial });

    const springStart = performance.now();
    let margins: RoutingMargin[] = [];
    for (let round = 1; routed; round++) {
      const { feedback } = routed;
      margins = growRoutingMargins(board, sim.poses, feedback, margins);
      if (!margins.some(row => row.some(Boolean))) break;
      const hot = [...feedback.jams.sort((a, b) => b.strength - a.strength).slice(0, 12),
        ...feedback.walled_pads.slice(0, 8), ...feedback.ground_islands.slice(0, 4).map(pads => pads[0])];
      sim.refine(sim.poses, { seed: seed * 31 + round, ticks: 30, heat: 0.24, hot, hotRadius: 2, routingMargins: margins });
      while (!sim.done) sim.step(100);
      if (!sim.legal) break;
      routed = round < rounds ? router.route(sim.poses) : undefined;
      placements.push({ seed, round, poses: sim.poses, rough: routed?.estimate ?? router.estimate(sim.poses) });
    }
    placements = shortlist(placements, keep);
    springMs += performance.now() - springStart;
  }
  return { candidates: shortlist(placements, keep), legal, baseMs, springMs };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    tries: { type: 'string', default: '8' }, rounds: { type: 'string', default: '4' }, keep: { type: 'string', default: '3' },
    pin: { type: 'string', default: '' }, jobs: { type: 'string', default: String(Math.min(8, CORES)) },
    set: { type: 'string', multiple: true, default: [] }, fast: { type: 'boolean' }, ...routingFlags,
  } });
  if (positionals.length !== 3) throw new Error('usage: spring.ts BOARD.json BOARD.kicad_pcb OUTDIR [--tries N --rounds N --keep K --pin PREFIXES --jobs N --set key=value --fast]');
  const number = (key: 'tries' | 'rounds' | 'keep' | 'jobs', min = 1) => {
    const n = Number(values[key]);
    if (!values[key].trim() || !Number.isSafeInteger(n) || n < min) throw new Error(`--${key} must be an integer >= ${min}`);
    return n;
  };
  const tries = number('tries'), rounds = number('rounds', 0), keep = number('keep'), jobs = Math.min(number('jobs'), 8);
  const [boardFile, pcb, directory] = positionals;
  const source = resolve(boardFile), reference = resolve(pcb), out = resolve(directory);
  if (dirname(source).toLowerCase() === out.toLowerCase() && /^(best|results|seed-\d+-round-\d+)\.json$/i.test(basename(source))) {
    throw new Error('placement outputs would overwrite the input board JSON');
  }
  if (dirname(reference).toLowerCase() === out.toLowerCase() && /^(best|seed-\d+-round-\d+-(placed|routed))\.kicad_pcb$/i.test(basename(reference))) {
    throw new Error('routing outputs would overwrite the input board');
  }
  if (!existsSync(wasmPath)) throw new Error('run npm run build:router first');
  const routing = createRouting(out, reference, values);
  const board: Board = JSON.parse(readFileSync(source, 'utf8'));
  const prefixes = values.pin.split(',').filter(Boolean);
  const pinned = board.parts.map(({ locked, ref }) => locked || prefixes.some(prefix => ref.startsWith(prefix)));
  const defaults = new Sim(board, board.starts.human).params;
  const settings = Object.fromEntries(values.set.flatMap(s => s.split(',')).map(setting => {
    const [key, raw, extra] = setting.split('=');
    const value = raw === 'true' ? true : raw === 'false' ? false : Number(raw);
    if (!Object.hasOwn(defaults, key) || !raw?.trim() || extra !== undefined ||
        typeof value !== typeof defaults[key as keyof SimParams] || (typeof value === 'number' && !Number.isFinite(value))) {
      throw new Error(`invalid simulation setting "${setting}"`);
    }
    return [key, value];
  }));

  const pool = new Pool(jobs), shards = Array.from({ length: Math.min(jobs, tries) }, () => [] as number[]);
  for (let i = 0; i < tries; i++) shards[i % shards.length].push(i + 1);
  const started = performance.now();
  const results = await Promise.all(shards.map(seeds => pool.run(() => new Promise<SearchResult>((done, fail) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { board, pinned, settings, seeds, rounds, keep } satisfies Search });
    worker.once('message', done).once('error', fail).once('exit', code => fail(new Error(`spring worker exited before returning work (${code})`)));
  }))));
  const stats = { tries, rounds, keep, jobs, elapsedMs: performance.now() - started,
    legal: results.reduce((sum, row) => sum + row.legal, 0), baseMs: results.reduce((sum, row) => sum + row.baseMs, 0),
    springMs: results.reduce((sum, row) => sum + row.springMs, 0) };
  const finalists = shortlist(results.flatMap(row => row.candidates), keep);
  console.log(`${stats.legal}/${tries} legal starts, ${finalists.length} finalists, ${(stats.elapsedMs / 1000).toFixed(1)} s search`);
  mkdirSync(out, { recursive: true });

  const candidates = new Map(finalists.map(candidate => ['seed-' + candidate.seed + '-round-' + candidate.round, candidate]));
  const entries: Job[] = Array.from(candidates.keys(), name => ({ name, board: name + '-placed.kicad_pcb' }));
  const boards = new Set<string>();
  const mode = { fast: values.fast, placed: true, threads: values.fast ? 1 : Math.min(4, jobs), timeout: values.fast ? 300 : 600 };
  const judge = (j: Job, preflight: 'reject' | 'report') => pool.run(async (): Promise<RoutingResult> => {
    const file = join(out, j.name), placed = join(out, j.board), { poses, rough } = candidates.get(j.name)!;
    if (!boards.has(placed)) {
      try { await routing.apply(reference, file + '.json', placed, board, poses, pinned); }
      catch (error) { return { failed: true, error: String(error) }; }
      boards.add(placed);
    }
    const real = await routing.route(placed, file + '-routed.kicad_pcb', { ...mode, preflight });
    console.log(j.name + ' rough ' + rough.score.toFixed(1) + (real.failed ? ' failed: ' + real.error :
      ' real ' + real.score.toFixed(1) + ' (' + real.unrouted + ' open, ' + real.violations + ' violations)'));
    return real;
  }, routing.parameters(mode).threads);
  if (values.fast) await screen(entries, keep, 0, judge, () => {},
    n => console.log('All candidates rejected by preflight; routing the ' + n + ' with the fewest faults'));
  else await Promise.all(entries.map(async j => { j.result = await judge(j, 'report'); }));
  const judged = entries.map(j => {
    const { seed, round, rough } = candidates.get(j.name)!;
    return { name: j.name, seed, round, rough, real: (j.result ?? j.fast ?? j.rejection)!, rejection: j.rejection };
  });
  judged.sort((a, b) => compareRoutes(a.real, b.real));
  const best = judged.find(row => !row.real.failed);
  const complete = !!best && isFaultFree(best.real);
  writeFileSync(join(out, 'results.json'), JSON.stringify({ ...stats, fast: !!values.fast, best: best?.name ?? null, complete, finalists: judged }, null, 2));
  if (!best) { process.exitCode = 1; return; }
  const dest = saveBest(out, join(out, best.name + '-routed.kicad_pcb'), join(out, best.name + '.json'), [source, reference, ...routing.inputs]);
  console.log(`${complete ? 'best' : 'best incomplete'}: ${best.name}${complete ? '' : `, ${describeFaults(best.real)}`} -> ${dest}`);
}

if (!isMainThread && parentPort && workerData) {
  parentPort.postMessage(search(workerData, new WebAssembly.Module(readFileSync(wasmPath))));
} else if (import.meta.main) await main();
