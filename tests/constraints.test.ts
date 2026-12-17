import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadBoard } from '../scripts/board.ts';
import { place } from '../scripts/place-worker.ts';
import { checkConstraints, compileConstraints, composeGroups, wishes } from '../src/engine/constraints.ts';
import { Sim, RUN_TICKS } from '../src/engine/sim.ts';
import type { Board, Part, Pose } from '../src/engine/types.ts';

function board(poses: Pose[], size = 30): Board {
  const parts: Part[] = poses.map((_, i) => ({ id: String(i), ref: 'U' + i, side: 'F', value: '', locked: false,
    body: { x0: -0.5, y0: -0.5, x1: 0.5, y1: 0.5 }, pads: [] }));
  return { name: 'Synthetic', outline: [{ x: 0, y: 0 }, { x: size, y: 0 }, { x: size, y: size }, { x: 0, y: size }],
    parts, starts: { human: poses } };
}
const at = (x: number, y: number, rot = 0): Pose => ({ x, y, rot });
const compile = (b: Board) => {
  const { compiled, problems } = compileConstraints(b);
  assert.deepEqual(problems, []);
  return compiled;
};
const done = (sim: Sim) => { while (!sim.done) sim.step(100); };

test('every unary geometry rule is measured and survives placement and refinement', () => {
  const b = board([at(6, 6), at(8, 8), at(22, 8), at(12, 12), at(20, 22), at(13, 12)]);
  b.parts[1].connector = { facing: { x: -1, y: 0 }, front: 0.5, overhang: -0.1 };
  b.parts[5].side = 'B';
  b.keepouts = [{ name: 'triangle', x0: 10, y0: 10, x1: 15, y1: 15, side: 'F',
    points: [{ x: 10, y: 10 }, { x: 15, y: 10 }, { x: 12, y: 15 }] }];
  b.constraints = { fixed: ['u0'], edges: { u1: 'left', u2: 'right' }, oppositeEdges: [['u1', 'u2']],
    orientation: { U3: [37] }, regions: { U4: { x0: 17, y0: 16, x1: 19, y1: 18 } },
    keepouts: [{ name: 'rib', x0: 5, y0: 5, x1: 7, y1: 7, except: ['u0'] }] };
  const c = compile(b), start = b.starts.human;
  const broken = checkConstraints(b, c, start.map((p, i) => i === 0 ? at(p.x + 1, p.y) : p));
  assert.deepEqual(new Set(broken.map(r => r.rule)), new Set(['fixed', 'edges', 'oppositeEdges', 'orientation', 'regions', 'keepouts']));
  assert.ok(checkConstraints(b, c, start.map((p, i) => i === 3 ? at(12, 12, 37) : p)).some(r => r.rule === 'keepouts'));
  const sim = new Sim(b, start); sim.params.rails = false;
  sim.step(RUN_TICKS);
  assert.ok(sim.legal);
  assert.deepEqual(checkConstraints(b, c, sim.poses), []);
  assert.deepEqual(sim.poses[0], start[0]);
  assert.equal(sim.poses[3].rot, 37);
  sim.refine(sim.poses, { seed: 11, ticks: 30 }); done(sim);
  assert.ok(sim.legal);
  assert.deepEqual(checkConstraints(b, c, sim.poses), []);
});

test('keepouts respect concave contours, board sides, exceptions and boundary tolerance', () => {
  const b = board([at(6, 6), at(6, 6), at(6, 6), at(9, 9)]);
  b.parts[1].side = 'B';
  b.keepouts = [{ side: 'F', except: ['U2'], x0: 5, y0: 5, x1: 10, y1: 10,
    points: [{ x: 5, y: 5 }, { x: 10, y: 5 }, { x: 10, y: 7 }, { x: 7, y: 7 }, { x: 7, y: 10 }, { x: 5, y: 10 }] }];
  const c = compile(b);
  assert.deepEqual(checkConstraints(b, c, b.starts.human).map(r => r.parts), [['U0']]);
  assert.deepEqual(checkConstraints(b, c, [at(4.509, 7), ...b.starts.human.slice(1)]), []);
});

test('contradictions name the rules and parts before placement', () => {
  const b = board([at(6, 6), at(8, 8), at(22, 8), at(12, 12), at(20, 22)], 30);
  b.parts[0].locked = true;
  b.parts[1].connector = b.parts[2].connector = { facing: { x: -1, y: 0 }, front: 0.5, overhang: 0 };
  b.parts[1].body = b.parts[2].body = { x0: -0.5, y0: -9, x1: 0.5, y1: 9 };
  const cases: [unknown, string][] = [
    [{ edges: { U0: 'left' } }, 'edges'],
    [{ orientation: { U0: [90] } }, 'orientation'],
    [{ regions: { U0: { x0: 19, x1: 21, y0: 20, y1: 22 } } }, 'regions'],
    [{ regions: { U4: { x0: 19.8, x1: 20.2, y0: 21.8, y1: 22.2 } } }, 'regions'],
    [{ keepouts: [{ x0: 5, x1: 7, y0: 5, y1: 7 }] }, 'keepouts'],
    [{ edges: { 'U*': 'left' }, oppositeEdges: [['U1', 'U2']] }, 'oppositeEdges'],
    [{ edges: { U1: 'left', U2: 'left' } }, 'edges'],
    [{ edges: { U1: 'left' }, orientation: { U1: [90] } }, 'orientation'],
    [{ lockedGroups: [['U1', 'U2'], ['U2', 'U3']] }, 'lockedGroups'],
    [{ lockedGroups: [['U0', 'U1']], edges: { U1: 'left' }, fixed: ['U1'] }, 'lockedGroups'],
    [{ fixed: ['NOREF'] }, 'fixed'],
    [{ isolation: [{ nets: ['NO_NET'], distance: 0.2 }] }, 'isolation'],
    [{ orient: {} }, 'orient'],
    [{ align: [['U1']] }, 'align'],
    [{ edges: { U1: 'west' } }, 'edges'],
  ];
  for (const [rules, key] of cases) assert.ok(compileConstraints(b, rules).problems.some(p => p.rule === key), key);
  const angled = { ...b, outline: [{ x: 0, y: 0 }, { x: 30, y: 10 }, { x: 20, y: 30 }] };
  assert.ok(compileConstraints(angled, { edges: { U1: 'left' } }).problems.some(p => p.rule === 'edges' && p.refs.includes('U1')));
});

test('opposite parts can move together to swap sides during refine', () => {
  const b = board([at(0.501, 15), at(29.499, 15), at(27, 15), at(3, 15)]);
  b.parts[2].locked = b.parts[3].locked = true;
  b.parts.forEach((p, i) => p.pads = [{ num: '1', x: 0, y: 0, w: 0.2, h: 0.2, net: 'N' + i % 2 }]);
  b.constraints = { oppositeEdges: [['U0', 'U1']], edges: { 'U0': ['left', 'right'], 'U1': ['left', 'right'] } };
  const c = compile(b), sim = new Sim(b, b.starts.human);
  sim.refine(b.starts.human, { seed: 7, ticks: 50, heat: 0 });
  done(sim);
  assert.ok(sim.legal);
  assert.deepEqual(checkConstraints(b, c, sim.poses), []);
  assert.ok(sim.poses[0].x > 29 && sim.poses[1].x < 1);
});

test('repacking a jam obeys orientations, keepouts and regions', () => {
  const b = board(Array.from({ length: 6 }, () => at(3, 3)), 6.2);
  b.parts.forEach(p => { p.body = { x0: -1, y0: -1, x1: 1, y1: 1 }; });
  b.constraints = { orientation: { 'U*': [90] }, regions: { 'U*': { x0: 0, y0: 0, x1: 6.2, y1: 4.2 } },
    keepouts: [{ x0: 0, y0: 4.2, x1: 6.2, y1: 6.2 }] };
  const c = compile(b), sim = new Sim(b, b.starts.human);
  sim.refine(b.starts.human, { seed: 1, ticks: 0 });
  assert.ok(sim.legal);
  assert.deepEqual(checkConstraints(b, c, sim.poses), []);
});

test('locked groups expand exactly, retain other-side bodies and follow anchors', () => {
  const b = board([at(6, 6, 15), at(8, 8, 50), at(14, 14)]);
  b.parts[0].side = 'B';
  b.parts[1].pads = [{ num: '1', net: 'N', x: 0, y: 0, w: 0.2, h: 0.2 }];
  b.constraints = { lockedGroups: [['U0', 'U1']], fixed: ['U1'], orientation: { U1: [50] } };
  const c = compile(b), group = composeGroups(b, c);
  assert.equal(group.board.parts.length, 2);
  assert.equal(group.board.parts[0].pads.length, 1);
  assert.equal(group.board.parts[0].through!.length, 1);
  const expand = group.expand([at(20, 20, 90), at(14, 14)]);
  assert.deepEqual(checkConstraints(b, c, expand).map(r => r.rule), ['fixed', 'orientation']);
  expand[1].x++;
  assert.ok(checkConstraints(b, c, expand).some(r => r.rule === 'lockedGroups'));
  const start = [at(20, 20), at(21, 21), at(14, 14)];
  const options = { board: b, start, seed: 1, settings: {}, pinned: [false, false, false] };
  const result = place(options);
  assert.ok(result.legal);
  assert.deepEqual(checkConstraints(b, c, result.poses), []);
  assert.deepEqual(result.poses.slice(0, 2).map(p => [p.x.toFixed(5), p.y.toFixed(5), p.rot]), [['6.00000', '6.00000', 15], ['8.00000', '8.00000', 50]]);
  assert.deepEqual(place(options).poses, result.poses);
  b.constraints = { lockedGroups: [['U0', 'U1']], regions: { U1: { x0: 18, y0: 18, x1: 23, y1: 23 } } };
  const moved = place(options);
  assert.ok(moved.legal);
  assert.deepEqual(checkConstraints(b, compile(b), moved.poses), []);
  assert.ok(moved.poses[1].x > 18);
  const here = moved.poses.map((p, i) => i === 2 ? at(6, 6) : p);
  const nudged = place({ ...options, start: here, pinned: [false, true, false], refine: { ticks: 60 } });
  for (const i of [0, 1]) assert.ok(Math.hypot(nudged.poses[i].x - here[i].x, nudged.poses[i].y - here[i].y) < 1e-6);
});

test('constraints file override reassigns a rule area and validates pin prefixes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rubberband-rules-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const rules = join(dir, 'rules.json');
  const b = board([at(6, 6), at(8, 8)]);
  const area = { x0: 12, x1: 13, y0: 12, y1: 13 };
  b.keepouts = [area];
  b.ruleAreas = [{ id: 'A', name: 'area', points: [at(12, 12), at(13, 12), at(13, 13), at(12, 13)], keepouts: [area] }];
  writeFileSync(rules, JSON.stringify({ keepoutOwners: { A: 'u1' } }));
  const { board: reassigned, pinned } = loadBoard(b, rules, ['U0']);
  assert.deepEqual(reassigned.keepouts, []);
  assert.deepEqual(reassigned.parts[1].through, [{ x0: 4, y0: 4, x1: 5, y1: 5 }]);
  assert.deepEqual(pinned, [true, false]);
  writeFileSync(rules, JSON.stringify({ keepoutOwners: { A: null }, edges: { U0: 'left' } }));
  assert.throws(() => loadBoard(b, rules, ['U0']), /edges  U0.*Fixed placement/);
});

test('pad clearance combines net classes, isolation globs, copper layers and pinned pads', () => {
  const b = board([at(5, 5), at(6.56, 5), at(5, 5)], 20);
  b.parts[0].locked = true;
  b.parts[2].side = 'B';
  b.parts.forEach((p, i) => p.pads = [{ num: '1', x: 0, y: 0, w: 1, h: 1, net: ['HV/SW', 'N', 'IGNORED'][i] }]);
  b.clearances = { 'HV/SW': 0.6 };
  b.constraints = { isolation: [{ nets: ['hv/*'], from: ['n'], distance: 0.8 }] };
  let c = compile(b);
  assert.deepEqual(checkConstraints(b, c, b.starts.human).map(r => r.rule), ['isolation']);
  assert.deepEqual(checkConstraints(b, c, [at(5, 5), at(6.791, 5), at(5, 5)]), []);
  b.parts[0].pads[0].through = true;
  c = compile(b);
  assert.deepEqual(new Set(checkConstraints(b, c, b.starts.human).map(r => r.rule)), new Set(['isolation', 'clearances']));
  const sim = new Sim(b, b.starts.human);
  sim.refine(b.starts.human, { seed: 3, ticks: 20 }); done(sim);
  assert.ok(sim.legal);
  assert.deepEqual(sim.poses[0], b.starts.human[0]);
  assert.deepEqual(checkConstraints(b, c, sim.poses), []);
});

const softCases: [string, unknown, Pose[]][] = [
  ['groups', { groups: [{ parts: ['U0', 'U1'], compact: true }] }, [at(4, 4), at(24, 24)]],
  ['align', { align: [['U0', 'U1', 'U2']] }, [at(4, 4), at(14, 19, 90), at(24, 4)]],
  ['near', { near: [{ a: 'U0', b: 'U1', distance: 2 }] }, [at(4, 4), at(24, 24)]],
  ['apart', { apart: [{ a: 'U0', b: 'U1', distance: 6 }] }, [at(4, 4), at(6, 4)]],
  ['symmetric', { symmetric: [{ pairs: [['U0', 'U1']], around: 'U2' }] }, [at(4, 4), at(9, 4), at(15, 15)]],
  ['prefer', { prefer: { U0: [137] } }, [at(4, 4)]],
];
for (const [name, raw, initial] of softCases) test(name + ' improves its measure in refine', () => {
  const b = board(initial);
  b.constraints = raw;
  const c = compile(b), sim = new Sim(b, initial);
  const before = wishes(b, c, initial)[0];
  sim.refine(initial, { seed: 1, ticks: 60, heat: 0.8 }); done(sim);
  const after = wishes(b, c, sim.poses)[0];
  assert.ok(sim.legal);
  const error = (wish: typeof before) => Math.max(0, (name === 'apart' ? -1 : 1) * (wish.measured - wish.wanted));
  assert.ok(error(after) < error(before), JSON.stringify({ before, after }));
  sim.restart(initial, 1); done(sim);
  const full = wishes(b, c, sim.poses)[0];
  assert.ok(sim.legal);
  assert.ok(error(full) < error(before), JSON.stringify({ before, full }));
});
