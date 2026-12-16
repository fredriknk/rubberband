import assert from 'node:assert/strict';
import test from 'node:test';
import { arrange, bandLength, blockBoard, grids, stamp, trimBlock } from '../src/engine/blocks.ts';
import type { Board, Part } from '../src/engine/types.ts';

// Four copies of a chip with a resistor below it. Each chip talks to one pin of a fixed connector on top.
const pad = (net: string, x: number) => ({ num: '1', net, x, y: 0, w: 0.3, h: 0.3 });
const part = (ref: string, size: number, nets: string[], locked = false): Part => ({
  id: ref, ref, value: '', side: 'F', locked, body: { x0: -size, y0: -size, x1: size, y1: size }, pads: nets.map((n, i) => pad(n, i * 0.5)),
});
const copies = [[0, 1], [2, 3], [4, 5], [6, 7]];
const wanted = [2, 0, 3, 1]; // copy wanted[k] belongs under pin k
const parts = copies.flatMap((_, i) => [part(`U${i}`, 2, [`in${i}`, `out${i}`]), part(`R${i}`, 1, [`out${i}`])]);
parts.push({ ...part('J1', 1, [], true), body: { x0: -15, y0: -1, x1: 15, y1: 1 }, pads: wanted.map((copy, k) => pad(`in${copy}`, -12 + 8 * k)) });
const board: Board = {
  name: 'Repeats', parts, repeats: [copies],
  outline: [{ x: 0, y: 0 }, { x: 34, y: 0 }, { x: 34, y: 20 }, { x: 0, y: 20 }],
  starts: { human: parts.map((_, i) => i === 8 ? { x: 17, y: 2, rot: 0 } : { x: 17, y: 10, rot: 0 }) },
};
const fixed = parts.map(p => p.locked);

test('a copy becomes a small board of its own and is measured by its bodies', () => {
  const small = blockBoard(board, copies[1], 5, 9);
  assert.deepEqual(small.parts.map(p => p.ref), ['U1', 'R1']);
  const block = trimBlock(board, copies[1], [{ x: 12, y: 13, rot: 0 }, { x: 12, y: 16.5, rot: 90 }]);
  assert.deepEqual([block.w, block.h].map(v => Math.round(v * 1e6) / 1e6), [4, 6.5]);
  assert.deepEqual(block.poses[0], { x: 2, y: 2, rot: 0 });
});

test('copies repeat exactly in a grid clear of fixed parts, each under its own pin', () => {
  const block = trimBlock(board, copies[0], [{ x: 2, y: 2, rot: 0 }, { x: 2, y: 5.5, rot: 0 }]);
  const found = grids(board, board.starts.human, fixed, block, 4, 0.5, 4);
  assert.ok(found.some(g => g.cols === 4) && found.some(g => g.cols === 2));
  const grid = found.find(g => g.cols === 4)!;
  assert.ok(grid.y >= 3, 'the grid runs into the connector');
  const loose = parts.map(() => false);
  const order = arrange(board, board.starts.human, copies, block, grid, loose);
  assert.deepEqual(order, wanted);
  const poses = stamp(board.starts.human, copies, block, grid, order);
  for (const [chip, resistor] of copies) {
    assert.ok(Math.abs(poses[resistor].x - poses[chip].x) < 0.011 && Math.abs(poses[resistor].y - poses[chip].y - 3.5) < 0.011);
  }
  assert.deepEqual(poses[8], board.starts.human[8]);
  assert.ok(bandLength(board, poses) < bandLength(board, stamp(board.starts.human, copies, block, grid, [0, 1, 2, 3])));
});

test('no grid is offered when the copies cannot fit', () => {
  const block = { poses: [], w: 12, h: 12 };
  assert.deepEqual(grids(board, board.starts.human, fixed, block, 4, 0.5, 2), []);
});
