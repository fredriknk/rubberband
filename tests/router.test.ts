import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { growRoutingMargins, Router } from '../src/engine/router.ts';
import type { Feedback, RoutingMargin } from '../src/engine/router.ts';
import { boxCorners } from '../src/engine/geometry.ts';
import { Sim } from '../src/engine/sim.ts';
import type { Board, Pose } from '../src/engine/types.ts';

const outline = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
const start = [{ x: 3, y: 5, rot: 0 }, { x: 5.3, y: 5, rot: 0 }];
const board: Board = {
  name: 'Two parts sharing a channel', outline, starts: { human: start },
  parts: start.map((_, i) => ({
    id: String(i), ref: `U${i}`, value: '', side: 'F', locked: i === 0,
    body: { x0: -1, x1: 1, y0: -1.5, y1: 1.5 },
    pads: [-1, 1].map((y, j) => ({ num: String(j), net: String(j), x: i === 0 ? 0.7 : -0.7, y, w: 0.4, h: 0.4 })),
  })),
};
const jam: Feedback = {
  pitch: 0.4, jams: [{ x: 4.15, y: 5, layer: 0, strength: 5, missing_mm: 0.8 }],
  walled_pads: [], ground_islands: [],
};

test('only nearby facing sides grow and the sides turn with the part', () => {
  const poses: Pose[] = [...start, { x: 9, y: 9, rot: 0 }, { ...start[0], rot: 90 }];
  const spread: Board = { ...board, parts: [...board.parts, board.parts[0], board.parts[0]] };
  const margins = growRoutingMargins(spread, poses, jam);
  assert.deepEqual(margins, [[0, 0.4, 0, 0], [0.4, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0.4]]);
  const eased = growRoutingMargins(spread, poses, { ...jam, jams: [] }, margins);
  assert.ok(eased[0][1] > 0 && eased[0][1] < margins[0][1]);
});

test('a jam opens a narrow channel while keeping the real courtyards legal', () => {
  const run = (routingMargins?: readonly RoutingMargin[]) => {
    const sim = new Sim(board, start);
    sim.refine(start, { seed: 5, ticks: 25, heat: 1e-8, routingMargins });
    sim.step(25);
    assert.ok(sim.legal);
    assert.deepEqual(sim.poses[0], start[0]);
    return sim.poses;
  };
  const off = run();
  assert.deepEqual(run([[0, 0, 0, 0], [0, 0, 0, 0]]), off);
  const on = run(growRoutingMargins(board, start, jam));
  const width = (poses: Pose[]) => Math.min(...boxCorners(poses[1], board.parts[1].body).map(p => p.x)) - 4;
  assert.ok(width(on) >= width(start) + 0.29, `channel width ${width(on)}`);
});

test('a board with no extra room is still legal', () => {
  const tight: Board = { ...board, outline: [
    { x: 1.95, y: 3.45 }, { x: 6.35, y: 3.45 }, { x: 6.35, y: 6.55 }, { x: 1.95, y: 6.55 },
  ] };
  const sim = new Sim(tight, start);
  sim.refine(start, { seed: 5, ticks: 10, routingMargins: [[0, 1.6, 0, 0], [1.6, 0, 0, 0]] });
  sim.step(10);
  assert.ok(sim.legal);
});

test('routing space contributes the same cost change to a local move and a full rebuild', () => {
  const third = { x: 6.4, y: 7.4, rot: 45 };
  const poses = [...start, third];
  const layout = { ...board, parts: [...board.parts, board.parts[1]] };
  const sim = new Sim(layout, poses);
  const internal = sim as unknown as { local(nets: number[], parts: number[]): number; load(i: number, pose: Pose): void };
  sim.refine(poses, { seed: 2, routingMargins: [[0, 0.8, 0, 0], [0.5, 0, 0, 0.4], [0.4, 0, 0, 0]] });
  const all = [0, 1, 2], moved = [1, 0];
  const fullBefore = internal.local([], all), localBefore = internal.local([], moved);
  internal.load(1, { x: 5.6, y: 5.1, rot: 45 });
  internal.load(0, { x: 2.9, y: 5.2, rot: 0 });
  const fullAfter = internal.local([], all), localAfter = internal.local([], moved);
  assert.notEqual(fullAfter, fullBefore);
  assert.ok(Math.abs(fullAfter - fullBefore - (localAfter - localBefore)) < 1e-10);
});

const wasm = new URL('../router/rough_router.wasm', import.meta.url);
test('Wasm matches the native two-pad test vector and can reuse the board', { skip: !existsSync(wasm) && 'npm run build:router first' }, () => {
  const poses = [{ x: 2, y: 5, rot: 0 }, { x: 8, y: 5, rot: 0 }];
  const parts = board.parts.map(part => ({ ...part, pads: [{ num: '1', x: 0, y: 0, w: 0.5, h: 0.5, net: 'signal' }] }));
  const router = new Router(new WebAssembly.Module(readFileSync(wasm)), { ...board, parts });
  const first = router.route(poses);
  assert.deepEqual(first.estimate, router.estimate(poses));
  assert.deepEqual(first.estimate, { score: 6.000001, track_mm: 6.000001, unrouted: 0, vias: 0,
    overlaps: 0, ground_open: 0, ground_vias: 0, crowding: 0, pin_pressure: 0 });
  assert.deepEqual(first.feedback.jams, []);
  const blocked = router.route([poses[0], { ...poses[1], x: 0 }]);
  assert.equal(blocked.estimate.unrouted, 1);
  assert.equal(blocked.feedback.walled_pads[0].part, 1);
  assert.deepEqual(router.route(poses), first);
});
