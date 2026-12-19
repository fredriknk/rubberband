// Lay out a repeated schematic sheet once, repeat it in a grid, and place everything else around the grid.
// usage: node scripts/blocks.ts BOARD.json BOARD.kicad_pcb OUTDIR [--tries N] [--most N] [--keep N] [--gap MM] [--set k=v,...]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { arrange, bandLength, blockBoard, grids, stamp, trimBlock } from '../src/engine/blocks.ts';
import type { Block, Grid } from '../src/engine/blocks.ts';
import type { Pose } from '../src/engine/types.ts';
import { intentFiles, intentFlags, loadBoard, reviewedIntent, routingConstraints, writeIntentSnapshot } from './board.ts';
import { CORES, Pool, simSettings } from './pool.ts';
import { findRoughRouter, rank } from './rough.ts';
import { scramble } from './scramble.ts';
import { compareRoutes } from './ranking.ts';
import { printRoutedIntent, routedIntentReport } from './routed-intent.ts';
import { constraintsFile, createRouting, protectInput, routingFlags, saveBest, writeJson } from './routing.ts';
import type { RoutingResult as Route } from './routing.ts';
import { screen } from './runs.ts';
import type { Job } from './runs.ts';
interface Layout { name: string; poses: Pose[]; block: Block; grid: Grid; cost: number; rough?: number; full?: Route }

const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
  tries: { type: 'string', default: '40' }, most: { type: 'string', default: '16' }, keep: { type: 'string', default: '3' },
  gap: { type: 'string', default: '0.5' }, widest: { type: 'string', default: '3' }, jobs: { type: 'string', default: String(CORES) },
  set: { type: 'string', default: 'gap=0.15' }, ...routingFlags, ...intentFlags,
} });
if (positionals.length !== 3) throw new Error('usage: blocks.ts BOARD.json BOARD.kicad_pcb OUTDIR [options]');
const [json, pcb, out] = positionals.map(path => resolve(path));
const number = (name: 'tries' | 'most' | 'keep' | 'gap' | 'widest' | 'jobs') => {
  const n = Number(v[name]);
  if (!Number.isFinite(n) || n <= 0 || (name !== 'gap' && !Number.isSafeInteger(n))) throw new Error(`--${name} must be positive`);
  return n;
};
const tries = number('tries'), most = number('most'), keep = number('keep'), gap = number('gap'), widest = number('widest');
const pool = new Pool(number('jobs'));
const requested = intentFiles(v), intended = requested && reviewedIntent(requested);
const constraints = constraintsFile(pcb, v);
const { board, pinned: locked, compiled } = loadBoard(json, constraints, [], false, undefined, intended);
const copies = [...board.repeats ?? []].sort((a, b) => b.length * b[0].length - a.length * a[0].length)[0];
if (!copies) throw new Error('no repeated sheet on this board; export it again if the JSON is old');
const settings = simSettings(v.set);
const human = board.starts.human, repeated = new Set(copies.flat());
if (compiled.lockedGroups.some(group => group.some(i => repeated.has(i)))) throw new Error('a locked group shares parts with the repeated sheet; place this board with route-score.ts');
if (intended) {
  const { owners, rejectedOwners, groups, rejectedGroups, relations } = board.intent!;
  const unsupported = [
    ...[...owners, ...rejectedOwners].filter(o => repeated.has(o.part) || o.targets.some(t => repeated.has(t.part))),
    ...[...groups, ...rejectedGroups].filter(g => g.parts.some(i => repeated.has(i))),
    ...relations.filter(r => repeated.has(r.a.part) || repeated.has(r.b.part)),
  ];
  if (unsupported.length) throw new Error('blocks.ts cannot apply reviewed placement claims to stamped parts (' +
    unsupported.map(c => c.claim).join(', ') + '); use route-score.ts');
}
mkdirSync(out, { recursive: true });
const intent = intended && writeIntentSnapshot(out, intended, board.intent!, [json, pcb]);
const limits = routingConstraints(out, board, constraints, [json, pcb, ...intended ? [intended.intent, intended.circuit] : []]);
const routing = createRouting(out, pcb, { ...v, constraints: limits }, { intent });
const pinned = locked.map((pin, i) => pin || repeated.has(i));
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

const boards = new Set<string>();
async function route(layout: Layout, mode: 'fast' | 'full', preflight?: 'reject' | 'report'): Promise<Route> {
  const base = join(out, layout.name), placed = base + '-placed.kicad_pcb';
  if (!boards.has(placed)) {
    await routing.apply(pcb, base + '.json', placed, board, layout.poses, locked);
    boards.add(placed);
  }
  const fast = mode === 'fast';
  return routing.route(placed, base + '-' + mode + '.kicad_pcb',
    { fast, placed: true, preflight, threads: fast ? 1 : 4, timeout: fast ? 600 : 1500, fanout: fast ? 'off' : 'both' });
}
const show = (l: Layout, r: Route) => console.log(`${l.name.padEnd(9)} block ${l.block.w.toFixed(1)}x${l.block.h.toFixed(1)}  grid ${l.grid.cols}x${l.grid.rows} pitch ${l.grid.dx.toFixed(1)}x${l.grid.dy.toFixed(1)}  ` +
  (r.failed ? 'routing failed' : `score ${r.score.toFixed(0)}  hard ${r.hard ?? 0}  open ${r.unrouted}  violations ${r.violations}  vias ${r.vias}  track ${r.track_mm.toFixed(0)} mm`));
const entries: (Job & { layout: Layout })[] = layouts.map(layout => ({ name: layout.name, board: layout.name + '-placed.kicad_pcb', layout }));
const screened = await screen(entries, most, 0, (row, preflight) => pool.run(async () => {
  const r = await route(row.layout, 'fast', preflight);
  show(row.layout, r);
  return r;
}), () => {},
n => console.log('All candidates rejected by preflight; routing the ' + n + ' with the fewest faults'));
const best = screened.routed.filter(l => !l.fast?.failed).slice(0, keep);
console.log('full routes');
const finalists = await Promise.all(best.map(row => pool.run(async () => {
  const { layout } = row;
  layout.full = await route(layout, 'full');
  show(layout, layout.full);
  return layout;
}, 2)));
const winner = finalists.filter(l => !l.full?.failed).sort((a, b) => compareRoutes(a.full!, b.full!))[0];
if (winner) saveBest(out, join(out, winner.name + '-full.kicad_pcb'), join(out, winner.name + '.json'), [pcb, ...routing.inputs]);
if (intended) {
  const report = routedIntentReport(board, winner?.poses, winner?.full);
  const target = join(out, 'intent-report.json');
  protectInput(target, [intended.intent, intended.circuit, json, ...routing.inputs]);
  writeJson(target, report);
  printRoutedIntent(report);
}
writeFileSync(join(out, 'results.json'), JSON.stringify(entries.filter(row => row.fast || row.rejection).map(row => {
  const { layout, ...screened } = row;
  return { ...layout, ...screened };
}), null, 2));
