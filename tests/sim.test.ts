import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CongestionGrid } from '../src/engine/congestion.ts';
import { COURTYARD_AIR, boxCorners, quadOverlap, score } from '../src/engine/geometry.ts';
import { RUN_TICKS, Sim } from '../src/engine/sim.ts';
import type { Board, Pose } from '../src/engine/types.ts';

const esp32: Board = JSON.parse(readFileSync(new URL('../boards/esp32.json', import.meta.url), 'utf8'), (key, value) =>
  ['through', 'connector', 'layers'].includes(key) ? undefined : value);

for (const start of ['scramble1', 'scramble2']) for (const gap of [0, 0.3]) {
  test(`ESP32 legalizes ${start} at gap ${gap}`, () => {
    const failed: number[] = [];
    for (let seed = 1; seed <= 5; seed++) {
      const sim = new Sim(esp32, esp32.starts[start], seed);
      sim.params.gap = gap;
      sim.step(RUN_TICKS);
      assert.ok(sim.done);
      if (start === 'scramble1' && gap === 0 && seed === 1) {
        const hash = createHash('sha256').update(JSON.stringify(sim.poses)).digest('hex');
        assert.equal(hash, 'b87f94e90ea4b489010b442da2a81e40006ed4a70af73f5740a5f8824dae004e');
      }
      if (!sim.legal) failed.push(seed);
      sim.poses.forEach((p, i) => {
        assert.equal(p.rot % 45, 0);
        if (sim.pinned[i]) return;
        for (const v of [p.x, p.y]) assert.ok(Math.abs(v * 10 - Math.round(v * 10)) < 1e-8);
      });
    }
    assert.ok(failed.length <= (gap === 0 ? 0 : 1), `illegal seeds: ${failed.join(', ')}`);
  });
}

test('a seeded run and a drag preserve the pinned pose', () => {
  const outline = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
  const poses = [{ x: 2.03, y: 2.07, rot: 90 }, { x: 3.2, y: 3.4, rot: 25 }];
  const parts = poses.map((_, i) => ({
    id: String(i), ref: 'R' + i, value: '', side: 'F' as const, locked: i === 0,
    body: { x0: -1, y0: -0.5, x1: 1, y1: 0.5 },
    pads: [{ num: '1', x: 0, y: 0, w: 0.5, h: 0.5, net: 'signal' }],
  }));
  const board: Board = { name: 'Drag test', outline, parts, starts: { human: poses } };
  const a = new Sim(board, poses, 23), b = new Sim(board, poses, 23);
  a.step(RUN_TICKS); b.step(RUN_TICKS);
  assert.deepEqual(a.poses, b.poses);
  assert.deepEqual(a.poses[0], poses[0]);
  const before = a.poses[1];
  a.grab(1, 8, 8);
  a.step(10);
  assert.equal(a.done, false);
  assert.ok(Math.hypot(a.poses[1].x - 8, a.poses[1].y - 8) < Math.hypot(before.x - 8, before.y - 8));
  assert.deepEqual(a.poses[0], poses[0]);
  a.release();
  a.step(RUN_TICKS);
  assert.ok(a.done && a.legal);
  assert.deepEqual(a.poses[0], poses[0]);
});

test('opposite-side pins block bodies and other through pins', () => {
  const body = { x0: -0.4, y0: -0.4, x1: 0.4, y1: 0.4 };
  const pins = { x0: 2.5, y0: -0.8, x1: 3.5, y1: 0.8 };
  const outline = [{ x: 0, y: 0 }, { x: 12, y: 0 }, { x: 12, y: 8 }, { x: 0, y: 8 }];
  for (const frontPins of [false, true]) {
    const start = [{ x: 3, y: 4, rot: 0 }, { x: frontPins ? 9 : 6, y: 4, rot: frontPins ? 180 : 0 }];
    const parts: Board['parts'] = [
      { id: 'back', ref: 'J1', value: '', side: 'B', locked: true, body, through: [pins], pads: [] },
      { id: 'front', ref: 'R1', value: '', side: 'F', locked: false, body, through: frontPins ? [pins] : undefined, pads: [] },
    ];
    const board: Board = { name: 'Through-hole pins', outline, parts, starts: { human: start } };
    const sim = new Sim(board, start);
    sim.params.shake = 0;
    const backPins = boxCorners(start[0], pins);
    const overlap = () => quadOverlap(backPins, boxCorners(sim.poses[1], frontPins ? pins : body)).depth;
    assert.ok(overlap() > 0.1);
    sim.step(899);
    assert.ok(overlap() <= 0.001);
    sim.step(RUN_TICKS - 899);
    assert.ok(sim.legal);
    assert.ok(overlap() <= 0.001);
    assert.deepEqual(sim.poses[0], start[0]);
  }
});

const fixture: Board = {
  name: 'Refine and halo',
  outline: [{ x: 0, y: 0 }, { x: 12, y: 0 }, { x: 12, y: 10 }, { x: 0, y: 10 }],
  holes: [[{ x: 5, y: 3 }, { x: 6, y: 3 }, { x: 6, y: 4 }, { x: 5, y: 4 }]],
  starts: { human: [{ x: 3, y: 5, rot: 0 }, { x: 9, y: 5, rot: 0 }] },
  parts: [true, false].map((locked, i) => ({
    id: String(i), ref: 'U' + i, value: '', side: 'F', locked,
    body: { x0: -1, y0: -1, x1: 1, y1: 1 },
    pads: [
      { num: '1', x: 0, y: 0, w: 0.5, h: 0.3, net: 'signal' },
      ...Array.from({ length: locked ? 16 : 0 }, (_, j) => ({
        num: String(j + 2), x: (j % 4 - 1.5) * 0.4, y: (Math.floor(j / 4) - 1.5) * 0.4,
        w: 0.15, h: 0.15, net: 'GND',
      })),
    ],
  })),
};

test('halo adds clearance for pads on a large ground net', () => {
  function run(halo: number) {
    const sim = new Sim(fixture, fixture.starts.human);
    sim.params.halo = halo;
    sim.params.shake = 0;
    sim.step(RUN_TICKS);
    assert.ok(sim.done && sim.legal);
    return sim.poses;
  }
  const grow = (i: number, pose: Pose, margin: number) => {
    const b = fixture.parts[i].body;
    return boxCorners(pose, { x0: b.x0 - margin, y0: b.y0 - margin, x1: b.x1 + margin, y1: b.y1 + margin });
  };
  const clearance = (poses: Pose[]) => quadOverlap(grow(0, poses[0], 0.8), grow(1, poses[1], 0.05)).depth;
  assert.ok(clearance(run(0)) > 0.4);
  assert.ok(clearance(run(0.8)) <= 0.001);
});

test('incremental congestion agrees with rebuilding after accepted and rejected moves', () => {
  let poses = fixture.starts.human;
  const grid = new CongestionGrid(fixture, 1);
  const stage = (g: CongestionGrid, next: Pose[], parts: number[]) => {
    for (const i of parts) g.setPart(i, next[i]);
    g.setNet(0, [{ a: next[0], b: next[1] }, { a: next[1], b: { x: 2.2, y: 3.5 } }]);
  };
  stage(grid, poses, [0, 1]);
  grid.finish(true);
  for (let i = 0; i < 150; i++) {
    const parts = i % 2 ? [0, 1] : [1];
    const next = poses.map((p, j) => parts.includes(j)
      ? { x: 2 + ((i * 17 + j * 31) % 73) / 10, y: 2 + ((i * 23 + j * 11) % 61) / 10, rot: i * 45 % 360 } : p);
    stage(grid, next, parts);
    const accept = i % 3 !== 0;
    grid.finish(accept);
    if (accept) poses = next;
    const rebuilt = new CongestionGrid(fixture, 1);
    stage(rebuilt, poses, [0, 1]);
    rebuilt.finish(true);
    assert.ok(Math.abs(grid.total - rebuilt.total) < 1e-10, `move ${i}`);
  }
  const hole = new CongestionGrid(fixture, 2);
  hole.setNet(0, [{ a: { x: 5, y: 3.5 }, b: { x: 6, y: 3.5 } }]);
  hole.finish(true);
  assert.ok(Math.abs(hole.total - 0.16) < 1e-12);
});

test('refine animates deterministically and preserves legality, pinned poses, and cold cost', () => {
  const start = fixture.starts.human;
  const cost = (poses: Pose[]) => {
    const s = score(fixture, poses);
    const grid = new CongestionGrid(fixture, 1);
    poses.forEach((pose, i) => grid.setPart(i, pose));
    grid.setNet(0, [{ a: poses[0], b: poses[1] }]);
    grid.finish(true);
    return s.length + 1.5 * s.crossings + grid.total;
  };
  const run = () => {
    const sim = new Sim(fixture, start);
    sim.params.detent = 0;
    sim.params.congestion = 1;
    sim.params.layers = 1;
    sim.refine(start, { seed: 7, ticks: 30, heat: 1e-8, hot: [{ x: 10.5, y: 5 }], hotRadius: 0.6 });
    sim.step(1);
    assert.ok(!sim.done && sim.progress > 0.6);
    assert.notDeepEqual(sim.poses[1], start[1]);
    sim.step(29);
    assert.ok(sim.done && sim.legal);
    assert.deepEqual(sim.poses[0], start[0]);
    assert.ok(cost(sim.poses) <= cost(start) + 1e-10);
    return sim.poses;
  };
  assert.deepEqual(run(), run());
});

test('part bodies stay on the board unless the part may overhang', () => {
  const pads = [{ num: '1', net: 'a', x: 0, y: 0, w: 1, h: 1 }];
  // A module whose far end reaches well past its pins, pulled toward the top edge.
  const module = { id: 'm', ref: 'U1', value: '', side: 'F' as const, locked: false, body: { x0: -2, y0: -6, x1: 2, y1: 1 }, pads };
  const anchor = { ...module, id: 'a', ref: 'J1', side: 'B' as const, locked: true, body: { x0: -0.75, y0: -0.75, x1: 0.75, y1: 0.75 } };
  const start = [{ x: 10, y: 12, rot: 0 }, { x: 10, y: 1, rot: 0 }];
  const top = (overhangs: number, beyond = 0) => {
    const board: Board = {
      name: 'overhang', outline: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }],
      parts: [{ ...module, overhangs, beyond }, anchor], starts: { human: start },
    };
    const sim = new Sim(board, start);
    sim.step(RUN_TICKS);
    assert.ok(sim.legal);
    assert.equal(score(board, sim.poses).outside, 0);
    const body = boxCorners(sim.poses[0], module.body);
    return Math.min(...body.flatMap(p => [p.x, p.y, 20 - p.x, 20 - p.y]));
  };
  assert.ok(top(0) >= -COURTYARD_AIR - 1e-9);
  const allowed = top(2, 2);
  assert.ok(allowed < -1 && allowed >= -2 - COURTYARD_AIR - 0.03);
  // Hanging into a notch in the original is no licence to stick out of the whole board.
  assert.ok(top(2) >= -COURTYARD_AIR - 0.03);
});
