// Place, autoroute every candidate, and rank by the routed result.
// node scripts/route-score.ts BOARD.json BOARD.kicad_pcb OUTDIR [--start human] [--tries 8] [--keep 3] [--gaps 0,0.3,0.6]
//      [--variant NAME:gap=0.3,crossCost=4,halo=0.5 ...]
//      [--screen]   quickly route every legal layout and keep the best, instead of the shortest bands
//      [--pin USB,J] [--jobs CORES] [--compare name=OTHER.kicad_pcb ...]
// Needs FREEROUTING=path to freerouting-cli, and KICAD_PYTHON if KiCad is not in the default place.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, parse, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Sim } from '../src/engine/sim.ts';
import type { SimParams } from '../src/engine/sim.ts';
import { score } from '../src/engine/geometry.ts';
import { CORES, Pool } from './pool.ts';
import type { Placement } from './pool.ts';
import { scramble } from './scramble.ts';
import type { Board, Pose } from '../src/engine/types.ts';

interface Job { name: string; board: string; bands?: number; crossings?: number; variant?: string; fast?: Routed; result?: Routed }
type Routed =
  | { failed?: false; score: number; unrouted: number; violations: number; vias: number; track_mm: number; seconds: number }
  | { failed: true; error: string; log?: string };

const { values: v, positionals: [json, pcb, out] } = parseArgs({ allowPositionals: true, options: {
  start: { type: 'string', default: 'human' }, tries: { type: 'string', default: '8' }, keep: { type: 'string', default: '3' },
  gaps: { type: 'string', default: '0,0.3,0.6' }, variant: { type: 'string', multiple: true, default: [] }, pin: { type: 'string', default: '' }, jobs: { type: 'string', default: String(CORES) },
  screen: { type: 'boolean', default: false }, compare: { type: 'string', multiple: true, default: [] } } });
if (!json || !pcb || !out) throw new Error('usage: route-score.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]');
const workers = Number(v.jobs);
if (!Number.isSafeInteger(workers) || workers < 1) throw new Error('--jobs must be a positive integer');
const pool = new Pool(workers);
const freerouting = process.env.FREEROUTING;
if (!freerouting) throw new Error('set FREEROUTING to the freerouting-cli executable');
const python = process.env.KICAD_PYTHON ?? 'C:/Program Files/KiCad/10.0/bin/python.exe';
const kicad = (f: string) => fileURLToPath(new URL(`../kicad/${f}`, import.meta.url));
const run = (args: string[]) => new Promise<{ ok: boolean; stdout: string; stderr: string }>(done =>
  execFile(python, args, { maxBuffer: 1 << 26 }, (error, stdout, stderr) =>
    done({ ok: !error, stdout, stderr: stderr || error?.message || '' })));
// Only the optimizer at the end of a full route uses several threads, so reserve fewer cores than that.
const route = async (j: Job, fast: boolean): Promise<Routed> => {
  const threads = fast ? 1 : Math.min(4, workers);
  const r = await pool.run(() => run([kicad('route.py'), j.board, resolve(out, `${j.name}-${fast ? 'fast' : 'routed'}.kicad_pcb`), '--tool', freerouting,
    '--reference', pcb, '--json', '--threads', String(threads), ...(fast ? ['--fast', '--timeout', '300'] : [])]), fast ? 1 : 2);
  const line = r.stdout.split('\n').reverse().find(l => l.startsWith('{'));
  const result: Routed | undefined = line ? JSON.parse(line) : undefined;
  return result && (r.ok || result.failed) ? result
    : { failed: true, error: [r.stdout, r.stderr].join('\n').trim() || 'missing routing result' };
};
const rank = (result: Routed) => result.failed ? Infinity : result.score;
mkdirSync(out, { recursive: true });

const board: Board = JSON.parse(readFileSync(json, 'utf8'));
const prefixes = v.pin.split(',').filter(Boolean), pin = board.parts.map(p => p.locked || prefixes.some(x => p.ref.startsWith(x)));
if (!board.starts[v.start]) {
  // Boards exported without a scramble get a repeatable random one, so the original layout gives nothing away.
  const n = /^scramble(\d+)$/.exec(v.start)?.[1];
  if (!n) throw new Error(`unknown start "${v.start}": use ${Object.keys(board.starts).join(', ')} or scramble1, scramble2, ...`);
  board.starts[v.start] = scramble(board, +n);
}
const start = board.starts[v.start].map((p, i) => (pin[i] ? board.starts.human[i] : p));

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
      for (const [k, n] of set) if (!(k in new Sim(board, start).params) || !Number.isFinite(n)) throw new Error(`--variant ${s}: unknown setting or bad number "${k}"`);
      return [name, Object.fromEntries(set)];
    })
  : v.gaps.split(',').map(g => [`gap${g}`, { gap: Number(g) }]);
const screened: Job[] = [];
const entries = await Promise.all(variants.map(async ([variant, settings]) => {
  const placed = async (seed: number, f: Placement): Promise<Job> => {
    const name = `${variant}-seed${seed}`, poses = join(out, `${name}.json`), file = resolve(out, `${name}-placed.kicad_pcb`);
    writeFileSync(poses, JSON.stringify({ poses: Object.fromEntries(board.parts.map((p, i) => [p.id, f.poses[i]] as const).filter((_, i) => !pin[i])) }));
    const r = await pool.run(() => run([kicad('apply.py'), pcb, poses, file, '--clear-routing']));
    if (!r.ok) throw new Error(`apply failed for ${name}:\n${r.stdout}\n${r.stderr}`);
    return { name, board: file, bands: f.length, crossings: f.crossings, variant };
  };
  const tries = await Promise.all(Array.from({ length: +v.tries }, async (_, i) => {
    const placement = await pool.place({ board, start, seed: i + 1, settings, pinned: pin });
    if (!placement.legal) return [];
    if (!v.screen) return [{ seed: i + 1, placement }];
    // Band length hardly predicts how a dense board routes, so let a quick routing pass pick the finalists.
    const job = await placed(i + 1, placement);
    job.fast = await route(job, true);
    screened.push(job);
    return [{ seed: i + 1, placement, job }];
  }));
  const found = tries.flat();
  if (!found.length) console.log(`${variant}: no legal layout, board too full`);
  const value = (f: { placement: Placement; job?: Job }) => f.job ? rank(f.job.fast!) : f.placement.cost;
  found.sort((a, b) => value(a) - value(b) || a.seed - b.seed);
  return Promise.all(found.slice(0, +v.keep).map(f => 'job' in f && f.job ? f.job : placed(f.seed, f.placement)));
}));
jobs.push(...entries.flat());
if (v.screen) writeFileSync(join(out, 'screened.json'), JSON.stringify(screened.sort((a, b) => rank(a.fast!) - rank(b.fast!)), null, 1));

if (new Set(jobs.map(j => j.name.toLowerCase())).size !== jobs.length) {
  throw new Error('layout names must be unique');
}
await Promise.all(jobs.map(async j => { j.result = await route(j, false); }));
jobs.sort((a, b) => rank(a.result!) - rank(b.result!));
console.log(`\n${board.name}, start ${v.start}\n${'layout'.padEnd(16)}  score  open  viol  vias  track  | bands  cross`);
for (const j of jobs) {
  const r = j.result!;
  if (r.failed) {
    console.log(`${j.name.padEnd(16)}  router failed: ${r.error}${r.log ? ` (${r.log})` : ''}`);
    continue;
  }
  console.log(`${j.name.padEnd(16)} ${r.score.toFixed(1).padStart(6)} ${String(r.unrouted).padStart(5)} ${String(r.violations).padStart(5)} ${String(r.vias).padStart(5)} ${r.track_mm.toFixed(1).padStart(6)}  | ${(j.bands?.toFixed(0) ?? '-').padStart(5)} ${String(j.crossings ?? '-').padStart(6)}`);
}
writeFileSync(join(out, 'results.json'), JSON.stringify(jobs, null, 1));
console.log(`\n${'strategy'.padEnd(16)}   best  median  clean`);
for (const [variant] of variants) {
  const s = jobs.filter(j => j.variant === variant).map(j => j.result!), n = s.map(x => x.failed ? Infinity : x.score).sort((a, b) => a - b);
  if (n.length) console.log(`${variant.padEnd(16)} ${n[0].toFixed(0).padStart(6)} ${n[n.length >> 1].toFixed(0).padStart(7)}  ${s.filter(x => !x.failed && !x.unrouted && !x.violations).length}/${n.length}`);
}
const best = jobs.find(j => j.variant !== undefined && !j.result!.failed);
if (best) {
  const routed = parse(resolve(out, `${best.name}-routed.kicad_pcb`));
  for (const extension of ['.kicad_pcb', '.kicad_pro', '.kicad_dru']) {
    const file = join(routed.dir, routed.name + extension);
    if (existsSync(file)) copyFileSync(file, join(out, 'best' + extension));
  }
  console.log(`best: ${best.name} -> ${join(out, 'best.kicad_pcb')}`);
}
if (jobs.every(j => j.result!.failed)) process.exitCode = 1;
