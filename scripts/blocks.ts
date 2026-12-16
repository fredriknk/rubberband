// Lay out a repeated schematic sheet once, repeat it in a grid, and place everything else around the grid.
// usage: node scripts/blocks.ts BOARD.json BOARD.kicad_pcb OUTDIR [--tries N] [--most N] [--keep N] [--gap MM] [--set k=v,...]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { arrange, bandLength, blockBoard, grids, stamp, trimBlock } from '../src/engine/blocks.ts';
import type { Block, Grid } from '../src/engine/blocks.ts';
import { Sim } from '../src/engine/sim.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import { CORES, Pool, routeLimit, runKicad, simSettings } from './pool.ts';
import { findRoughRouter, rank } from './rough.ts';
import { scramble } from './scramble.ts';
import { compareRoutes } from './ranking.ts';
import type { RouteFaults } from './ranking.ts';

type Route = RouteFaults & ({ failed?: false; score: number; unrouted: number; violations: number; vias: number; track_mm: number }
  | { failed: true; score?: number; unrouted?: number; violations?: number; vias?: number; track_mm?: number });
interface Layout { name: string; poses: Pose[]; block: Block; grid: Grid; cost: number; rough?: number; fast?: Route; full?: Route }

const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
  tries: { type: 'string', default: '40' }, most: { type: 'string', default: '16' }, keep: { type: 'string', default: '3' },
  gap: { type: 'string', default: '0.5' }, widest: { type: 'string', default: '3' }, jobs: { type: 'string', default: String(CORES) },
  set: { type: 'string', default: 'gap=0.15' }, reference: { type: 'string' }, widths: { type: 'boolean' },
} });
if (positionals.length !== 3) throw new Error('usage: blocks.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]');
const [json, pcb, out] = positionals.map(path => resolve(path));
const number = (name: 'tries' | 'most' | 'keep' | 'gap' | 'widest' | 'jobs') => {
  const n = Number(v[name]);
  if (!(n > 0)) throw new Error(`--${name} must be positive`);
  return n;
};
const tries = number('tries'), most = number('most'), keep = number('keep'), gap = number('gap'), widest = number('widest');
const freerouting = process.env.FREEROUTING;
if (!freerouting) throw new Error('set FREEROUTING to the Freerouting CLI executable');
const python = process.env.KICAD_PYTHON ?? 'C:/Program Files/KiCad/10.0/bin/python.exe';
const kicad = (script: string) => fileURLToPath(new URL(`../kicad/${script}`, import.meta.url));
const pool = new Pool(number('jobs'));
const board: Board = JSON.parse(readFileSync(json, 'utf8'));
const copies = [...board.repeats ?? []].sort((a, b) => b.length * b[0].length - a.length * a[0].length)[0];
if (!copies) throw new Error('no repeated sheet on this board; export it again if the JSON is old');
const settings = simSettings(new Sim(board, board.starts.human).params, v.set);
mkdirSync(out, { recursive: true });

const human = board.starts.human, repeated = new Set(copies.flat());
const locked = board.parts.map(part => part.locked);
const pinned = board.parts.map((part, i) => part.locked || repeated.has(i));
const loose = pinned.map(p => !p);
console.log(`${copies.length} copies of ${copies[0].map(i => board.parts[i].ref).join(' ')}`);

// One copy, in cells from tall and narrow to wide and flat.
const size = (side: 'F' | 'B') => copies[0].reduce((sum, i) => {
  const { side: on, body, through } = board.parts[i];
  return sum + (on === side || through?.length ? (body.x1 - body.x0) * (body.y1 - body.y0) : 0);
}, 0);
const area = Math.max(size('F'), size('B'));
const narrow = Math.max(...copies[0].map(i => {
  const { x0, x1, y0, y1 } = board.parts[i].body;
  return Math.min(x1 - x0, y1 - y0);
}));
const cells: { w: number; h: number }[] = [];
for (let w = narrow + 0.3; w <= Math.sqrt(area * 1.6) * 1.6; w *= 1.15) {
  for (const room of [1.12, 1.25, 1.45]) cells.push({ w, h: area * room / w });
}
const found = (await Promise.all(cells.flatMap(({ w, h }) => Array.from({ length: tries }, async (_, seed) => {
  const small = blockBoard(board, copies[0], w, h);
  const placed = await pool.place({ board: small, start: scramble(small, seed + 1), seed: seed + 1, settings: { ...settings, gap: Math.max(0.15, settings.gap ?? 0) }, pinned: copies[0].map(() => false) });
  return placed.legal ? { block: trimBlock(board, copies[0], placed.poses), cost: placed.cost } : [];
})))).flat();
// Of blocks about as wide, keep the ones with the shortest bands.
const groups = new Map<number, typeof found>();
for (const f of found) {
  const key = Math.round(f.block.w / 1.5);
  groups.set(key, [...groups.get(key) ?? [], f]);
}
const chosen = [...groups.values()].flatMap(g => g.sort((a, b) => a.cost + a.block.h - b.cost - b.block.h).slice(0, 6));
const starts = chosen.flatMap(({ block }) => {
  const fitting = grids(board, human, locked, block, copies.length, gap, widest);
  const shapes = new Map<number, Grid[]>();
  for (const g of fitting) shapes.set(g.rows, [...shapes.get(g.rows) ?? [], g]);
  return [...shapes.values()].flatMap(g => [g[0], g[g.length >> 1]].filter((x, i, all) => all.indexOf(x) === i).map(grid => ({ block, grid })));
});
console.log(`${found.length} layouts of one copy, ${chosen.length} kept, ${starts.length} grids fit on the board`);
if (!starts.length) throw new Error('no grid of copies fits; make the board bigger or lower --gap');

const layouts = (await Promise.all(starts.map(async ({ block, grid }, n): Promise<Layout | []> => {
  let poses = scramble(board, n + 1).map((p, i) => locked[i] ? human[i] : p);
  let order = arrange(board, poses, copies, block, grid, loose);
  for (let round = 0; round < 2; round++) {
    if (round) order = arrange(board, poses, copies, block, grid, loose.map(() => false), order);
    poses = stamp(poses, copies, block, grid, order);
    const placed = await pool.place({ board, start: poses, seed: n + 1 + round, settings, pinned });
    if (!placed.legal) return [];
    poses = placed.poses;
  }
  return { name: `grid${n + 1}`, poses, block, grid, cost: bandLength(board, poses) };
}))).flat();
console.log(`${layouts.length} complete layouts are legal`);
const binary = findRoughRouter();
const estimates = binary ? await rank(board, layouts.map(l => l.poses), pool.cores, binary) : null;
for (const { index, score } of estimates ?? []) layouts[index].rough = score;
layouts.sort((a, b) => (a.rough ?? a.cost) - (b.rough ?? b.cost));

const run = (args: string[], seconds?: number) => runKicad(python, ['-B', ...args], seconds);
async function route(layout: Layout, mode: 'fast' | 'full'): Promise<Route> {
  const placed = join(out, `${layout.name}-placed.kicad_pcb`);
  if (mode === 'fast') {
    const file = join(out, `${layout.name}.json`);
    writeFileSync(file, JSON.stringify({ poses: Object.fromEntries(board.parts.flatMap((p, i) => locked[i] ? [] : [[p.id, layout.poses[i]]])) }));
    const applied = await run([kicad('apply.py'), pcb, file, placed, '--clear-routing']);
    if (!applied.ok) throw new Error(applied.stdout + applied.stderr);
  }
  const seconds = mode === 'fast' ? 600 : 1500;
  const result = await run([kicad('route.py'), placed, join(out, `${layout.name}-${mode}.kicad_pcb`), '--tool', freerouting!, '--reference', resolve(v.reference ?? pcb),
    '--json', '--timeout', String(seconds), ...(mode === 'fast' ? ['--fast', '--threads', '1'] : ['--fanout', 'both', ...(v.widths ? ['--widths'] : [])])], routeLimit(seconds));
  const line = result.stdout.split('\n').reverse().find(l => l.startsWith('{'));
  return line ? JSON.parse(line) : { failed: true, score: Infinity, unrouted: 0, violations: 0, vias: 0, track_mm: 0 };
}
const show = (l: Layout, r: Route) => console.log(`${l.name.padEnd(9)} block ${l.block.w.toFixed(1)}x${l.block.h.toFixed(1)}  grid ${l.grid.cols}x${l.grid.rows} pitch ${l.grid.dx.toFixed(1)}x${l.grid.dy.toFixed(1)}  ` +
  (r.failed ? 'routing failed' : `score ${r.score.toFixed(0)}  hard ${r.hard ?? 0}  open ${r.unrouted}  violations ${r.violations}  vias ${r.vias}  track ${r.track_mm.toFixed(0)} mm`));
const picked = layouts.slice(0, most);
await Promise.all(picked.map(l => pool.run(async () => { l.fast = await route(l, 'fast'); show(l, l.fast); })));
const best = picked.filter(l => !l.fast!.failed).sort((a, b) => compareRoutes(a.fast!, b.fast!)).slice(0, keep);
console.log('full routes');
await Promise.all(best.map(l => pool.run(async () => { l.full = await route(l, 'full'); show(l, l.full); }, 2)));
writeFileSync(join(out, 'results.json'), JSON.stringify(picked, null, 2));
process.exit();
