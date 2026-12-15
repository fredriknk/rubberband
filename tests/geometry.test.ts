import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { boxCorners, inside, octLength, quadOverlap, score, segmentsCross, toWorld } from '../src/engine/geometry.ts';
import type { Board } from '../src/engine/types.ts';

const near = (actual: number, expected: number, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);

test('octLength uses diagonal and straight lengths', () => {
  near(octLength(-4, 0), 4);
  near(octLength(3, -3), 3 * Math.SQRT2);
  near(octLength(-2, 5), 3 + 2 * Math.SQRT2);
});

test('toWorld rotates counterclockwise in a y-down frame', () => {
  const point = toWorld({ x: 10, y: 20, rot: 90 }, 3, 2);
  near(point.x, 12);
  near(point.y, 17);
});

const square = { x0: -1, y0: -1, x1: 1, y1: 1 };
const corners = (x: number, y = 0, rot = 0) => boxCorners({ x, y, rot }, square);

test('quadOverlap measures axis-aligned overlap and separation', () => {
  const { depth, nx, ny } = quadOverlap(corners(0), corners(1.5));
  near(depth, 0.5);
  near(nx, 1);
  near(ny, 0);
  assert.ok(quadOverlap(corners(0), corners(3)).depth < 0);
});

test('quadOverlap gives the depth and direction on a 45-degree axis', () => {
  const result = quadOverlap(corners(0, 0, 45), corners(1, -1, 45));
  near(result.depth, 2 - Math.SQRT2);
  near(result.nx, Math.SQRT1_2);
  near(result.ny, -Math.SQRT1_2);
});

test('quadOverlap measures the full push-out for containment', () => {
  const inner = boxCorners({ x: 0.4, y: 0, rot: 0 }, { x0: -0.2, y0: -0.2, x1: 0.2, y1: 0.2 });
  const { depth, nx, ny } = quadOverlap(corners(0), inner);
  near(depth, 0.8);
  near(nx, 1);
  near(ny, 0);
});

test('segmentsCross excludes endpoint contact and collinear overlap', () => {
  const a = { x: 0, y: 0 }, b = { x: 2, y: 2 };
  assert.ok(segmentsCross(a, b, { x: 0, y: 2 }, { x: 2, y: 0 }));
  assert.ok(!segmentsCross(a, b, b, { x: 3, y: 0 }));
  assert.ok(!segmentsCross(a, b, { x: 1, y: 1 }, { x: 3, y: 3 }));
});

test('inside respects a concave outline', () => {
  const outline = [
    { x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 1 },
    { x: 1, y: 1 }, { x: 1, y: 4 }, { x: 0, y: 4 },
  ];
  assert.ok(inside(outline, 0.5, 3));
  assert.ok(inside(outline, 3, 0.5));
  assert.ok(!inside(outline, 3, 3));
  assert.ok(!inside(outline, -1, 0.5));
});

for (const [name, length, crossings, bodyOverlaps] of [
  ['esp32', 85.292, 3, 0], ['aipin', 289.367, 25, 4], ['espaper', 374.136, 43, 2],
] as const) {
  test(`score for the ${name} human placement`, () => {
    const board: Board = JSON.parse(readFileSync(new URL(`../boards/${name}.json`, import.meta.url), 'utf8'));
    const { length: actual, ...counts } = score(board, board.starts.human);
    near(actual, length, 0.001);
    assert.deepEqual(counts, { crossings, bodyOverlaps, padOverlaps: 0, outside: 0 });
  });
}

test('quadInside rejects cutouts and notches that miss every corner', async () => {
  const { quadInside } = await import('../src/engine/geometry.ts');
  const sq = (x0: number, y0: number, x1: number, y1: number) => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
  const board = sq(0, 0, 10, 10), part = sq(2, 2, 8, 8);
  assert.equal(quadInside(board, part), true);
  assert.equal(quadInside(board, part, [sq(4, 4, 5, 5)]), false);
  assert.equal(quadInside(board, part, [sq(1, 4, 9, 5)]), false);
  assert.equal(quadInside(board, sq(4.2, 4.2, 4.8, 4.8), [sq(4, 4, 5, 5)]), false);
  assert.equal(quadInside([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 5, y: 6 }, { x: 6, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }], part), false);
});
