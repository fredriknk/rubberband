// Place candidates, route the shortlist, and rank by the routed result.
// node scripts/route-score.ts BOARD.json BOARD.kicad_pcb OUTDIR [--start human] [--tries 8] [--keep 3] [--gaps 0,0.3,0.6]
//      [--variant NAME:gap=0.3,crossCost=4,halo=0.5 ...]
//      [--screen]   quickly route a shortlist of legal layouts and fully route the best
//      [--most N]   quickly route at most N layouts per strategy (12 with the rough router, 40 without)
//      [--start random]  give every try its own random start, which crowded boards need
//      [--pin USB,J] [--jobs CORES] [--compare name=OTHER.kicad_pcb ...]
// Needs FREEROUTING=path to freerouting-cli, and KICAD_PYTHON if KiCad is not in the default place.
import { aggregateDiagnostics, formatDiagnosis } from '../src/engine/diagnosis.ts';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, parse, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Sim } from '../src/engine/sim.ts';
import type { SimParams } from '../src/engine/sim.ts';
import { score } from '../src/engine/geometry.ts';
import { criticalWeights, withCriticalScore } from './critical.ts';
import type { CriticalRoute } from './critical.ts';
import { compareRoutes, describeFaults, faults, isFaultFree } from './ranking.ts';
import type { RouteFaults } from './ranking.ts';
import { CORES, Pool, routeLimit, runKicad } from './pool.ts';
import type { Placement } from './pool.ts';
import { scramble } from './scramble.ts';
import { findRoughRouter, rank as roughRank, shortlist } from './rough.ts';
import type { Board, Pose } from '../src/engine/types.ts';

interface Job { name: string; board: string; bands?: number; crossings?: number; variant?: string; roughScore?: number; fast?: Routed; result?: Routed }
type Routed = RouteFaults & (
  | (CriticalRoute & { failed?: false; score: number; unrouted: number; violations: number; vias: number; track_mm: number; seconds: number })
  | { failed: true; error: string; log?: string });

const { values: v, positionals: [json, pcb, out] } = parseArgs({ allowPositionals: true, options: {
  start: { type: 'string', default: 'human' }, tries: { type: 'string', default: '8' }, keep: { type: 'string', default: '3' },
  gaps: { type: 'string', default: '0,0.3,0.6' }, variant: { type: 'string', multiple: true, default: [] }, pin: { type: 'string', default: '' }, jobs: { type: 'string', default: String(CORES) },
  screen: { type: 'boolean', default: false }, most: { type: 'string' }, compare: { type: 'string', multiple: true, default: [] },
  critical: { type: 'boolean' }, weight: { type: 'string', multiple: true, default: [] },
  widths: { type: 'boolean' }, reference: { type: 'string' } } });
if (!json || !pcb || !out) throw new Error('usage: route-score.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]');
const bestJson = join(out, 'best.json');
if (resolve(json).toLowerCase() === resolve(bestJson).toLowerCase()) throw new Error('best.json would overwrite the input board JSON');
const workers = Number(v.jobs);
if (!Number.isSafeInteger(workers) || workers < 1) throw new Error('--jobs must be a positive integer');
const pool = new Pool(workers);
const roughRouter = v.screen ? findRoughRouter() : null;
const freerouting = process.env.FREEROUTING;
if (!freerouting) throw new Error('set FREEROUTING to the freerouting-cli executable');
const python = process.env.KICAD_PYTHON ?? 'C:/Program Files/KiCad/10.0/bin/python.exe';
const kicad = (f: string) => fileURLToPath(new URL(`../kicad/${f}`, import.meta.url));
// Only the optimizer at the end of a full route uses several threads, so reserve fewer cores than that.
const route = async (j: Job, fast: boolean): Promise<Routed> => {
  const threads = fast ? 1 : Math.min(4, workers), limit = fast ? 300 : 600;
  const r = await pool.run(() => runKicad(python, [kicad('route.py'), j.board, resolve(out, `${j.name}-${fast ? 'fast' : 'routed'}.kicad_pcb`), '--tool', freerouting,
    '--reference', v.reference ?? pcb, '--json', '--threads', String(threads), '--timeout', String(limit),
    ...(v.widths ? ['--widths'] : []), ...(fast ? ['--fast'] : [])], routeLimit(limit)), fast ? 1 : 2);
  const line = r.stdout.split('\n').reverse().find(l => l.startsWith('{'));
  const result: Routed | undefined = line ? JSON.parse(line) : undefined;
  return result && (r.ok || result.failed) ? (result.failed ? result : withCriticalScore(result, weights))
    : { failed: true, error: [r.stdout, r.stderr].join('\n').trim() || 'missing routing result' };
};
mkdirSync(out, { recursive: true });

const board: Board = JSON.parse(readFileSync(json, 'utf8'));
const weights = criticalWeights(board, v.critical, v.weight);
const prefixes = v.pin.split(',').filter(Boolean), pin = board.parts.map(p => p.locked || prefixes.some(x => p.ref.startsWith(x)));
if (v.start !== 'random' && !board.starts[v.start]) {
  // Boards exported without a scramble get a repeatable random one, so the original layout gives nothing away.
  const n = /^scramble(\d+)$/.exec(v.start)?.[1];
  if (!n) throw new Error(`unknown start "${v.start}": use ${Object.keys(board.starts).join(', ')} random, or scramble1, scramble2, ...`);
  board.starts[v.start] = scramble(board, +n);
}
const startFor = (seed: number) => (v.start === 'random' ? scramble(board, seed) : board.starts[v.start])
  .map((p, i) => (pin[i] ? board.starts.human[i] : p));

const human = score(board, board.starts.human);
const jobs: Job[] = [{ name: 'human', board: resolve(pcb), bands: human.length, crossings: human.crossings }];
for (const comparison of v.compare) {
  const divider = comparison.indexOf('=');
  const name = comparison.slice(0, divider);
  if (divider < 1 || divider === comparison.length - 1 || !/^[\w.-]+$/.test(name)) {
    throw new Error('--compare requires NAME=BOARD.kicad_pcb with a filename-safe name');
  }
  jobs.push({ name, board: resolve(comparison.slice(divider + 1)) });
}
// Each variant is a named set of engine settings, so strategies can be compared by how they route.
const variants: [string, Partial<SimParams>][] = v.variant.length
  ? v.variant.map(s => {
      const [name, list = ''] = s.split(':'), set = list.split(',').filter(Boolean).map(x => [x.split('=')[0], Number(x.split('=')[1])] as const);
      for (const [k, n] of set) if (!(k in new Sim(board, board.starts.human).params) || !Number.isFinite(n)) throw new Error(`--variant ${s}: unknown setting or bad number "${k}"`);
      return [name, Object.fromEntries(set)];
    })
  : v.gaps.split(',').map(g => [`gap${g}`, { gap: Number(g) }]);
const screened: Job[] = [];
const entries = await Promise.all(variants.map(async ([variant, settings]) => {
  const placed = async (seed: number, f: Placement): Promise<Job> => {
    const name = `${variant}-seed${seed}`, poses = join(out, `${name}.json`), file = resolve(out, `${name}-placed.kicad_pcb`);
    writeFileSync(poses, JSON.stringify({ poses: Object.fromEntries(board.parts.map((p, i) => [p.id, f.poses[i]] as const).filter((_, i) => !pin[i])) }));
    const r = await pool.run(() => runKicad(python, [kicad('apply.py'), pcb, poses, file, '--clear-routing']));
    if (!r.ok) throw new Error(`apply failed for ${name}:\n${r.stdout}\n${r.stderr}`);
    return { name, board: file, bands: f.length, crossings: f.crossings, variant };
  };
  const tries = await Promise.all(Array.from({ length: +v.tries }, async (_, i) => {
    return { seed: i + 1, placement: await pool.place({ board, start: startFor(i + 1), seed: i + 1,
      settings: weights ? { priority: 1, ...settings } : settings, pinned: pin }) };
  }));
  const found = tries.filter(t => t.placement.legal).sort((a, b) => a.placement.cost - b.placement.cost || a.seed - b.seed);
  console.log(found.length ? `${variant}: ${found.length} of ${tries.length} layouts are legal` : `${variant}: no legal layout`);
  if (!found.length) console.error(formatDiagnosis(board, aggregateDiagnostics(tries.map(t => t.placement))));
  if (!v.screen) return Promise.all(found.slice(0, +v.keep).map(f => placed(f.seed, f.placement)));
  const threads = Math.min(workers, found.length);
  const estimates = roughRouter && threads ? await pool.run(() => roughRank(board, found.map(f => f.placement.poses), threads, roughRouter), threads) : null;
  const most = Number(v.most ?? (estimates ? 12 : 40));
  const selected = estimates ? shortlist(found, estimates, most) : found.slice(0, most).map(layout => ({ layout, roughScore: undefined }));
  if (estimates) console.log(`${variant}: quick routing ${selected.length} of ${found.length} legal layouts (rough ranking with placement-cost picks, --most ${most})`);
  const quick = await Promise.all(selected.map(async ({ layout: f, roughScore }) => {
    const job = await placed(f.seed, f.placement);
    job.roughScore = roughScore;
    job.fast = await route(job, true);
    return job;
  }));
  screened.push(...quick);
  return quick.sort((a, b) => compareRoutes(a.fast!, b.fast!)).slice(0, +v.keep);
}));
jobs.push(...entries.flat());
if (v.screen) writeFileSync(join(out, 'screened.json'), JSON.stringify(screened.sort((a, b) => compareRoutes(a.fast!, b.fast!)), null, 1));

if (new Set(jobs.map(j => j.name.toLowerCase())).size !== jobs.length) {
  throw new Error('layout names must be unique');
}
await Promise.all(jobs.map(async j => { j.result = await route(j, false); }));
jobs.sort((a, b) => compareRoutes(a.result!, b.result!));
console.log(`\n${board.name}, start ${v.start}\n${'layout'.padEnd(16)}  score${weights ? '  critical  ranked' : ''}  hard  open  viol  vias  track  | bands  cross`);
for (const j of jobs) {
  const r = j.result!;
  if (r.failed) {
    console.log(`${j.name.padEnd(16)}  router failed: ${r.error}${r.log ? ` (${r.log})` : ''}`);
    continue;
  }
  const critical = weights ? ` ${r.critical!.toFixed(1).padStart(9)} ${r.critical_score!.toFixed(1).padStart(7)}` : '';
  console.log(`${j.name.padEnd(16)} ${r.score.toFixed(1).padStart(6)}${critical} ${String(r.hard ?? 0).padStart(5)} ${String(r.unrouted).padStart(5)} ${String(r.violations).padStart(5)} ${String(r.vias).padStart(5)} ${r.track_mm.toFixed(1).padStart(6)}  | ${(j.bands?.toFixed(0) ?? '-').padStart(5)} ${String(j.crossings ?? '-').padStart(6)}`);
}
writeFileSync(join(out, 'results.json'), JSON.stringify(jobs, null, 1));
console.log(`\n${'strategy'.padEnd(16)}   best  median  clean`);
const summaryScore = (r: Routed) => r.failed ? 'failed' : (r.critical_score ?? r.score).toFixed(0);
for (const [variant] of variants) {
  const s = jobs.filter(j => j.variant === variant).map(j => j.result!);
  if (s.length) console.log(`${variant.padEnd(16)} ${summaryScore(s[0]).padStart(6)} ${summaryScore(s[s.length >> 1]).padStart(7)}  ${s.filter(isFaultFree).length}/${s.length}`);
}
const best = jobs.find(j => j.variant !== undefined && !j.result!.failed);
if (best?.result && !best.result.failed) {
  const routed = parse(resolve(out, `${best.name}-routed.kicad_pcb`));
  for (const extension of ['.kicad_pcb', '.kicad_pro', '.kicad_dru']) {
    const file = join(routed.dir, routed.name + extension);
    if (existsSync(file)) copyFileSync(file, join(out, 'best' + extension));
  }
  const complete = isFaultFree(best.result);
  writeFileSync(bestJson, JSON.stringify({ name: best.name, complete, ...faults(best.result), score: best.result.score }, null, 2) + '\n');
  console.log(`${complete ? 'best' : 'best incomplete'}: ${best.name}${complete ? '' : `, ${describeFaults(best.result)}`} -> ${join(out, 'best.kicad_pcb')}`);
}
if (jobs.every(j => j.result!.failed)) process.exitCode = 1;
