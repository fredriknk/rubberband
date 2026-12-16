import assert from 'node:assert/strict';
import test from 'node:test';
import { boxCorners, quadOverlap, toWorld } from '../src/engine/geometry.ts';
import { connectorRails, edgeRuns, railDistance, railPose } from '../src/engine/rails.ts';
import { RUN_TICKS, Sim } from '../src/engine/sim.ts';
import type { Board, Part, Pose, Pt } from '../src/engine/types.ts';

const outline = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 12 }, { x: 0, y: 12 }];
const connector: Part = {
  id: 'j', ref: 'J1', value: '', side: 'F', locked: false,
  body: { x0: -1.5, x1: 1.5, y0: -1.2, y1: 2 },
  connector: { facing: { x: 0, y: -1 }, front: 1.2, overhang: 0.7 },
  pads: [{ num: '1', net: 'signal', x: 0, y: 0.6, w: 0.6, h: 0.5 }],
};

function fixture(parts: Part[], start: Pose[], edge = outline): Board {
  return { name: 'Rails', outline: edge, edgeClearance: 0.25, parts, starts: { human: start } };
}

test('rail poses face out on all rectangle edges and on 30-degree edges', () => {
  const angle = Math.PI / 6;
  const transform = ({ x, y }: Pt) => ({ x: x * Math.cos(angle) - y * Math.sin(angle), y: x * Math.sin(angle) + y * Math.cos(angle) });
  for (const expectation of [
    { edges: outline, normals: [{ x: 0, y: -1 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }] },
    { edges: outline.map(transform), normals: [transform({ x: 0, y: -1 })] },
  ]) {
    for (const normal of expectation.normals) {
      const rails = connectorRails(edgeRuns(expectation.edges), connector);
      const rail = rails.find(r => Math.hypot(r.outward.x - normal.x, r.outward.y - normal.y) < 1e-8)!;
      const initial = railPose(rail, rail.min + 1);
      const board = fixture([connector], [initial], expectation.edges), sim = new Sim(board, [initial]);
      sim.refine([initial], { seed: 1, ticks: 0 });
      assert.ok(sim.legal);
      const pose = sim.poses[0], opening = toWorld({ ...pose, x: 0, y: 0 }, 0, -1);
      assert.ok(opening.x * normal.x + opening.y * normal.y > Math.cos(0.01 * Math.PI / 180));
      const front = toWorld(pose, 0, -1.2);
      assert.ok(Math.abs((front.x - rail.a.x) * normal.x + (front.y - rail.a.y) * normal.y - 0.7) < 1e-9);
    }
  }
});

test('rails merge straight subdivisions and leave a millimetre beyond rounded corners', () => {
  const rounded = [
    { x: 9, y: 0 }, { x: 18, y: 0 }, { x: 19, y: 0.3 }, { x: 19.7, y: 1 }, { x: 20, y: 2 },
    { x: 20, y: 10 }, { x: 19.7, y: 11 }, { x: 19, y: 11.7 }, { x: 18, y: 12 },
    { x: 2, y: 12 }, { x: 1, y: 11.7 }, { x: 0.3, y: 11 }, { x: 0, y: 10 }, { x: 0, y: 2 },
    { x: 0.3, y: 1 }, { x: 1, y: 0.3 }, { x: 2, y: 0 },
  ];
  const rails = connectorRails(edgeRuns(rounded), connector).filter(rail => rail.length > 5);
  assert.equal(rails.length, 4);
  const top = rails.find(rail => rail.a.y === 0 && rail.b.y === 0)!;
  assert.equal(top.length, 16);
  assert.equal(railPose(top, -1).x, 4.5);
  assert.equal(railPose(top, 1e3).x, 15.5);
});

test('on a short edge the housing may reach into the corners, but the pads may not', () => {
  const square = (w: number) => [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: 40 }, { x: 0, y: 40 }];
  const part = { ...connector, body: { ...connector.body, x0: -5, x1: 5 }, pads: [{ num: '1', net: 'n', x: 0, y: 0, w: 8, h: 1 }] };
  const short = (w: number) => connectorRails(edgeRuns(square(w)), part).filter(rail => rail.length === w).length;
  assert.equal(short(9), 2);
  assert.equal(short(7.5), 0);
});

test('connectors that want the same opening are legalized side by side', () => {
  const start = [{ x: 10, y: 0.5, rot: 0 }, { x: 10, y: 0.5, rot: 0 }];
  const board = fixture([connector, { ...connector, id: 'j2', ref: 'J2' }], start);
  const sim = new Sim(board, start);
  sim.refine(start, { seed: 4, ticks: 0 });
  assert.ok(sim.legal);
  assert.ok(sim.poses.every(p => Math.abs(p.y - 0.5) < 1e-9 && p.rot === 0));
  assert.ok(quadOverlap(boxCorners(sim.poses[0], connector.body), boxCorners(sim.poses[1], connector.body)).depth <= 0.001);
});

test('schematic pull preserves a rail constraint through physics and refine', () => {
  const start = [{ x: 12, y: 0.5, rot: 0 }, { x: 5, y: 3, rot: 0 }];
  const anchor = { ...connector, connector: undefined, id: 'anchor', locked: true, side: 'B' as const, pads: [] };
  const board = fixture([{ ...connector, pads: [] }, anchor], start);
  board.schematic = { owners: [], near: [{ a: 0, b: 1, weight: 1 }], sheets: [] };
  const sim = new Sim(board, start);
  sim.params.grouping = 1;
  sim.params.shake = 0;
  sim.step(100);
  assert.ok(sim.poses[0].x < start[0].x - 0.3);
  assert.ok(Math.abs(sim.poses[0].y - start[0].y) < 1e-9);
  sim.refine(start, { seed: 9, ticks: 60 });
  sim.step(60);
  assert.ok(sim.legal && sim.railFor(0));
  assert.ok(sim.poses[0].x < start[0].x - 1);
  assert.deepEqual(sim.poses[1], start[1]);
});

test('joint legalization reopens a connector placement when the only usable rail is jammed', () => {
  const edge = [{ x: 0, y: 0 }, { x: 12, y: 0 }, { x: 12, y: 5 }, { x: 0, y: 5 }];
  const wide = { ...connector, body: { ...connector.body, x0: -2.5, x1: 2.5 } };
  const obstacle = {
    ...connector, id: 'obstacle', locked: true, connector: undefined, pads: [],
    body: { x0: -5.5, x1: 5.5, y0: -0.5, y1: 0.5 },
  };
  const start = [{ x: 6, y: 0.5, rot: 0 }, { x: 6, y: 0.5, rot: 0 }, { x: 6, y: 4, rot: 0 }];
  const sim = new Sim(fixture([wide, { ...wide, id: 'j2' }, obstacle], start, edge), start);
  sim.refine(start, { seed: 5, ticks: 0 });
  assert.ok(sim.legal);
  const [a, b] = sim.poses.slice(0, 2).sort((a, b) => a.x - b.x);
  assert.ok(Math.abs(a.x - 3.5) < 1e-9);
  assert.ok(Math.abs(b.x - 8.5) < 1e-9);
  assert.ok([a, b].every(p => Math.abs(p.y - 0.5) < 1e-9));
});

test('pinned connectors retain their pose, and disabled or unavailable rails leave ordinary parts', () => {
  const start = [{ x: 8.03, y: 4.07, rot: 17 }];
  const board = fixture([{ ...connector, locked: true }], start);
  const pinned = new Sim(board, start);
  pinned.grab(0, 1, 1);
  pinned.rotate(0, 1);
  pinned.step(RUN_TICKS);
  assert.deepEqual(pinned.poses, start);
  const ordinary = new Sim(fixture([connector], start), start);
  ordinary.params.rails = false;
  ordinary.params.shake = 0;
  ordinary.step(RUN_TICKS);
  const withoutMetadata = new Sim(fixture([{ ...connector, connector: undefined, overhangs: 99, beyond: 99 }], start), start);
  withoutMetadata.params.shake = 0;
  withoutMetadata.step(RUN_TICKS);
  assert.ok(ordinary.legal);
  assert.equal(ordinary.railFor(0), undefined);
  assert.deepEqual(ordinary.poses, withoutMetadata.poses);
  const wide = { ...connector, body: { ...connector.body, x0: -15, x1: 15 }, pads: connector.pads.map(p => ({ ...p, w: 30 })) };
  const unrailed = new Sim(fixture([wide], start), start);
  assert.deepEqual(unrailed.unrailed, [0]);
  assert.equal(unrailed.railFor(0), undefined);
});

test('band pull switches edges during physics and dragging projects onto a nearby edge', () => {
  const start = [{ x: 9, y: 0.5, rot: 0 }, { x: 10, y: 10.7, rot: 0 }];
  const anchor = { ...connector, connector: undefined, id: 'a', locked: true, side: 'B' as const };
  const sim = new Sim(fixture([connector, anchor], start), start);
  sim.params.shake = 0;
  sim.step();
  assert.equal(sim.railFor(0)?.outward.y, 1);
  assert.ok(sim.poses[0].rot !== 180);
  sim.step(500);
  assert.ok(Math.abs(sim.poses[0].y - 11.5) < 1e-9);
  assert.equal(sim.poses[0].rot, 180);
  sim.grab(0, 19, 6);
  sim.step(10);
  const rail = sim.railFor(0)!;
  assert.equal(rail.outward.x, 1);
  assert.ok(Math.abs(sim.poses[0].x - 19.5) < 1e-9);
  assert.equal(railDistance(rail, sim.poses[0]), 6);
});

test('the overhang allowance belongs to the opening edge, never a cutout', () => {
  const pad = { ...connector.pads[0], y: -0.65 };
  const part = { ...connector, pads: [pad] };
  const start = [{ x: 10, y: 0.5, rot: 0 }];
  const board = fixture([part], start);
  const sim = new Sim(board, start);
  sim.refine(start, { seed: 1, ticks: 0 });
  assert.ok(sim.legal);
  assert.deepEqual(sim.poses, start);
  const hole = [{ x: 9, y: 0.15 }, { x: 11, y: 0.15 }, { x: 11, y: 0.35 }, { x: 9, y: 0.35 }];
  const cutout = new Sim({ ...board, holes: [hole] }, start);
  cutout.refine(start, { seed: 1, ticks: 0 });
  assert.ok(cutout.legal);
  assert.notDeepEqual(cutout.poses, start);
});
