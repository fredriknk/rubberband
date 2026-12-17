import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CongestionGrid } from '../src/engine/congestion.ts';
import { checkConstraints, compileConstraints, composeGroups } from '../src/engine/constraints.ts';
import { toWorld } from '../src/engine/geometry.ts';
import { moveGroups } from '../src/engine/move-groups.ts';
import { Sim } from '../src/engine/sim.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import { simSettings } from '../scripts/pool.ts';

const at = (x: number, y = 5): Pose => ({ x, y, rot: 0 });
const pad = (net: string, x = 0) => ({ net, x, y: 0, w: 0.5, h: 0.5, num: '1' });
function fixture(xs: number[], width = 20, height = 10): Board {
  return { name: 'groups', outline: [at(0, 0), at(width, 0), at(width, height), at(0, height)],
    starts: { human: xs.map(x => at(x, height / 2)) },
    parts: xs.map((_, i) => ({ ref: 'U' + i, id: String(i), value: '', side: 'F', locked: false,
      body: { x0: -0.5, y0: -0.5, x1: 0.5, y1: 0.5 }, pads: [] })),
    intent: { version: 1, digest: '', circuit: '', grouping: true, owners: [], rejectedOwners: [], rejectedGroups: [],
      groups: [], relations: [], checks: [], coverage: [], diagnostics: [] } };
}
const claim = (claim: string, parts: number[], anchor?: number, parent?: string) => ({
  claim, name: claim, parts, anchor, parent, priority: 'strong' as const, cohesion: 'tight' as const, rigid: false,
});

test('default and explicit zero preserve the original poses and next random draw', () => {
  const b = JSON.parse(readFileSync(new URL('../boards/esp32.json', import.meta.url), 'utf8'));
  for (const settings of [{}, simSettings('groupMoves=0')]) {
    const sim = new Sim(b, b.starts.human);
    Object.assign(sim.params, settings);
    sim.refine(b.starts.human, { seed: 23, ticks: 4 });
    sim.step(4);
    assert.equal(createHash('sha256').update(JSON.stringify(sim.poses)).digest('hex'),
      '21bb4b875dae773d7e36018f5bf4b9ed2285719bb8f7858e35a7319e8a16d110');
    assert.equal(sim['rnd'](), 0.3130077729001641);
  }
  assert.throws(() => simSettings('groupMoves=1.1'));
});

test('nested intent precedes role, repeat, sheet and sparse signal groups, with rejected groups left out', () => {
  const b = fixture(Array.from({ length: 16 }, (_, i) => i + 1));
  b.intent!.groups = [claim('parent', [0, 1], 0), claim('child', [2, 3], 2, 'parent')];
  b.intent!.rejectedGroups = [{ claim: 'no', parts: [10, 11] }];
  b.repeats = [[[6, 7], [10, 11]]];
  b.schematic = { owners: [], near: [], sheets: [[8, 9]] };
  for (const i of [12, 13]) b.parts[i].pads = [pad('data')];
  for (const i of [14, 15]) b.parts[i].pads = [pad('VCC'), pad('GND')];
  const { compiled } = compileConstraints(b);
  compiled.detected[5].pins = [{ pad: 0, target: { part: 4, pad: 0 } }];
  const groups = moveGroups(composeGroups(b, compiled), compiled.detected);
  assert.deepEqual(groups.map(g => g.parts), [[0, 1, 2, 3], [2, 3], [4, 5], [6, 7], [8, 9], [13, 12]]);
  assert.equal(groups[1].anchor, 2);
  assert.equal(groups[1].cohesion, 'tight');
});

test('only a change of shape fits the two pockets on opposite sides of a fixed obstruction', () => {
  const b = fixture([3, 7, 5], 10, 1.4);
  b.parts[2].locked = true;
  b.parts[2].body = { x0: -3.3, x1: 3.3, y0: -0.6, y1: 0.6 };
  b.repeats = [[[0, 1]]];
  const sim = new Sim(b, b.starts.human);
  sim.params.groupMoves = 1;
  sim.refine(b.starts.human, { seed: 3, ticks: 4 });
  sim.step(4);
  assert.ok(sim.legal && sim.groupMoves.flex.improving > 0);
  assert.deepEqual(sim.poses[2], b.starts.human[2]);
  assert.ok(Math.abs(sim.poses[0].x - sim.poses[1].x) > 7.5);
});

test('a sheet can open a routing channel without changing its footprints', () => {
  const b = fixture([9.4, 10.6]);
  b.schematic = { sheets: [[0, 1]], near: [], owners: [] };
  for (const p of b.parts) p.pads = [pad('signal')];
  const original = structuredClone(b.parts);
  const sim = new Sim(b, b.starts.human);
  sim.params.groupMoves = 1;
  sim.refine(b.starts.human, { seed: 5, ticks: 8, routingMargins: [[1, 1, 1, 1], [1, 1, 1, 1]] });
  sim.step(8);
  assert.ok(sim.legal && sim.groupMoves.flex.improving > 0);
  assert.ok(Math.hypot(sim.poses[0].x - sim.poses[1].x, sim.poses[0].y - sim.poses[1].y) >= 2.95);
  assert.deepEqual(b.parts, original);
});

test('a pinned anchor, allowed edge, locked offsets and reviewed pad survive coordinated moves', () => {
  const b = fixture([10, 6, 8, 0.5, 13]);
  b.parts[0].pads = [pad('VCC', -0.2), pad('VCC', 0.2)];
  b.parts[2].pads = [pad('VCC')];
  b.parts[3].connector = { facing: { x: -1, y: 0 }, front: 0.5, overhang: 0 };
  b.constraints = { fixed: ['U0'], lockedGroups: [['U1', 'U2']], edges: { U3: 'left' }, orientation: { U4: [0, 180] } };
  b.intent!.groups = [claim('all', [0, 1, 2, 3, 4], 0)];
  b.intent!.owners = [{ claim: 'pin', part: 2, pad: 0, targets: [{ part: 0, pad: 1 }], priority: 'strong' }];
  const { compiled, problems } = compileConstraints(b);
  assert.deepEqual(problems, []);
  const g = composeGroups(b, compiled), start = g.collapse(b.starts.human);
  assert.deepEqual(moveGroups(g, compiled.detected)[0].parts, [0, 1, 2, 3]);
  const sim = new Sim(g.board, start, 1, compiled, g);
  sim.params.groupMoves = 1;
  sim.refine(start, { seed: 3, ticks: 6 });
  sim.step(6);
  const poses = g.expand(sim.poses);
  assert.ok(sim.legal && sim.groupMoves.translate.accepted);
  assert.deepEqual(checkConstraints(b, compiled, poses), []);
  assert.deepEqual(poses[0], b.starts.human[0]);
  assert.deepEqual(toWorld(poses[1], 2, 0), { x: poses[2].x, y: poses[2].y });
  assert.equal(poses[3].x, 0.5);
  assert.ok(sim.bands().some(l => l.kind === 'decap' && l.a.part === 1 && l.b.part === 0 && l.b.pad === 1));
});

test('a turn uses the named member of a locked body as its pivot and turns every free part', () => {
  const b = fixture([5, 7, 9]);
  b.constraints = { lockedGroups: [['U0', 'U1']], orientation: { U2: [0, 90] } };
  b.intent!.groups = [claim('turn', [1, 2], 1)];
  const { compiled } = compileConstraints(b);
  const g = composeGroups(b, compiled), start = g.collapse(b.starts.human);
  const sim = new Sim(g.board, start, 1, compiled, g);
  sim.params.grouping = 0;
  sim.refine(start, { seed: 1 });
  sim['rnd'] = () => 0.5;
  sim['proposeGroup'](moveGroups(g, compiled.detected), 1, Infinity, null, []);
  sim['publish']();
  const poses = g.expand(sim.poses);
  assert.equal(sim.groupMoves.rotate.accepted, 1);
  assert.deepEqual(poses.map(p => p.rot), [90, 90, 90]);
  assert.deepEqual(poses.map(p => [Math.round(p.x), Math.round(p.y)]), [[7, 7], [7, 5], [7, 3]]);
});

test('a swap exchanges two group centres without exchanging their shapes', () => {
  const b = fixture([2, 4, 11, 15]);
  b.repeats = [[[0, 1], [2, 3]]];
  const sim = new Sim(b, b.starts.human);
  sim.refine(b.starts.human, { seed: 1 });
  const draws = [0, 0.7, 0.9];
  sim['rnd'] = () => draws.shift()!;
  sim['proposeGroup'](sim['buildGroups'](), 1, Infinity, null, []);
  sim['publish']();
  assert.equal(sim.groupMoves.swap.accepted, 1);
  assert.deepEqual(sim.poses.map(p => p.x), [12, 14, 1, 5]);
});

test('incremental group costs and rollback agree with rebuilding every net, sheet and congestion cell', () => {
  const b = fixture([3, 5, 10, 12, 16, 18]);
  b.schematic = { owners: [], sheets: [[0, 1, 2, 3]], near: [{ a: 1, b: 4, weight: 1 }] };
  b.intent!.groups = [claim('one', [0, 1]), claim('two', [2, 3])];
  b.intent!.owners = [{ claim: 'supply', part: 0, pad: 0, targets: [{ part: 4, pad: 0 }], priority: 'strong' }];
  for (const [i, p] of b.parts.entries()) p.pads = [pad(['VCC', 'B', 'A'][i % 3], 0.1), pad('C', -0.1)];
  b.parts[4].pads[0].net = 'VCC';
  b.parts[3].pads[0].net = 'B';
  const sim = new Sim(b, b.starts.human);
  Object.assign(sim.params, { groupMoves: 0.7, grouping: 0.6, congestion: 2, priority: 0.5, layers: 1 });
  const hot = [{ x: 4, y: 5 }];
  sim.refine(b.starts.human, { seed: 42, ticks: 3, heat: 0.5, stay: 0.1, hot, hotRadius: 3 });
  const parts = b.parts.map((_, i) => i), nets = sim['nets'].map((_, i) => i);
  const rebuild = () => {
    const grid = new CongestionGrid(b, 1);
    parts.forEach(i => grid.setPart(i, sim['toPose'](sim['b'][i], sim['b'][i])));
    for (const i of nets) {
      const segs = sim['segs'][i], len = sim['netLen'][i];
      sim['measure'](i);
      assert.deepEqual(sim['segs'][i], segs);
      assert.equal(sim['netLen'][i], len);
      grid.setNet(i, segs);
    }
    grid.finish(true);
    assert.ok(Math.abs(grid.total - sim['congestionGrid']!.total) < 1e-8);
    return sim['local'](nets, parts, true) + sim.params.congestion * grid.total;
  };
  const propose = sim['proposeGroup'].bind(sim), attempt = sim['tryMove'].bind(sim);
  let delta = 0, accepted = 0, rejected = 0;
  sim['tryMove'] = (...args) => {
    const kind = args[5];
    if (!kind) return attempt(...args);
    const count = sim.groupMoves[kind].accepted;
    delta = attempt(...args);
    if (sim.groupMoves[kind].accepted === count) rejected++;
    else accepted++;
    return delta;
  };
  sim['proposeGroup'] = (...args) => {
    const before = rebuild(), positions = sim['bodyPositions'](), oldHot = args[4].slice(), count = accepted;
    const sweep = sim['schematicGrouping']!.local(parts);
    delta = 0;
    propose(...args);
    assert.ok(Math.abs(rebuild() - before - delta) < 1e-8);
    if (count === accepted) {
      assert.deepEqual(sim['bodyPositions'](), positions);
      assert.deepEqual(args[4], oldHot);
      assert.equal(sim['schematicGrouping']!.local(parts), sweep);
    }
    assert.deepEqual([...args[4]].sort(), parts.filter(i => sim['nearHotSpot'](i, sim['refineRun']!)));
  };
  sim.step(3);
  assert.ok(accepted && rejected);
  for (const counts of Object.values(sim.groupMoves)) assert.ok(counts.proposed > 0 && counts.accepted >= counts.improving);
});
