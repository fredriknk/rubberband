import assert from 'node:assert/strict';
import test from 'node:test';
import { boardArea, searchSizes, shrinkBoard } from '../src/engine/shrink.ts';
import type { Board, Part, Pt } from '../src/engine/types.ts';

const ring = (...points: [number, number][]): Pt[] => points.map(([x, y]) => ({ x, y }));
const rectangle = (x: number, y: number, w: number, h: number) =>
  ring([x, y], [x + w, y], [x + w, y + h], [x, y + h]);
const part = (ref: string, locked = false): Part => ({
  ref, id: ref, value: 'MountingHole', side: 'F', locked, pads: [],
  body: { x0: -1, y0: -1, x1: 1, y1: 1 },
  through: [{ x0: -0.5, y0: -0.5, x1: 0.5, y1: 0.5 }],
});
const board = (outline = rectangle(0, 0, 20, 20)): Board =>
  ({ name: 'test', outline, parts: [], starts: { human: [] } });

test('the band removal preserves corners, translates cutouts and mounting holes, and squeezes free starts', () => {
  const b = board(ring([2, 0], [18, 0], [19, 1], [20, 2], [20, 18], [19, 19],
    [18, 20], [2, 20], [1, 19], [0, 18], [0, 2], [1, 1]));
  b.holes = [rectangle(13, 3, 2, 2)];
  b.parts = [part('H1'), { ...part('R1'), through: undefined }, part('J1')];
  b.starts.human = [{ x: 17, y: 17, rot: 45 }, { x: 14, y: 10, rot: 0 }, { x: 4, y: 17, rot: 90 }];
  b.starts.scramble = [{ x: 4, y: 4, rot: 0 }, { x: 4, y: 14, rot: 90 }, { x: 5, y: 5, rot: 0 }];
  const reduced = shrinkBoard(b, 3, 4, ['J'])!;
  assert.deepEqual(reduced.outline.slice(1, 4), ring([15, 0], [16, 1], [17, 2]));
  assert.deepEqual(reduced.outline.slice(4, 7), ring([17, 14], [16, 15], [15, 16]));
  assert.deepEqual(reduced.holes, [rectangle(10, 3, 2, 2)]);
  assert.deepEqual(reduced.starts.human, [{ x: 14, y: 13, rot: 45 }, { x: 11, y: 10, rot: 0 }, { x: 4, y: 13, rot: 90 }]);
  assert.deepEqual(reduced.starts.scramble, [{ x: 14, y: 13, rot: 45 }, { x: 4, y: 10, rot: 90 }, { x: 4, y: 13, rot: 90 }]);
});

test('spanning features stay on that axis and cannot be hit or jumped over', () => {
  const b = board();
  b.holes = [rectangle(9, 4, 2, 2)];
  b.parts = [part('J1', true)];
  b.starts.human = [{ x: 15, y: 5, rot: 0 }];
  assert.deepEqual(shrinkBoard(b, 2, 0)?.holes, b.holes);
  assert.equal(shrinkBoard(b, 3, 0), null);
  assert.equal(shrinkBoard(b, 8, 0), null);
  b.holes = [];
  b.starts.human[0].x = 10.5;
  assert.equal(shrinkBoard(b, 6, 0)?.starts.human[0].x, 10.5);
  assert.equal(shrinkBoard(b, 9, 0), null);
  assert.equal(shrinkBoard(b, 20, 0), null);
});

test('a concave L-shaped outline keeps its notch and rejects a folded edge', () => {
  const b = board(ring([0, 0], [30, 0], [30, 9], [18, 9], [18, 24], [0, 24]));
  const reduced = shrinkBoard(b, 4, 3)!;
  assert.deepEqual(reduced.outline, ring([0, 0], [26, 0], [26, 9], [14, 9], [14, 21], [0, 21]));
  assert.equal(boardArea(reduced), 402);
  assert.equal(shrinkBoard(b, 19, 0), null);
});

test('search finds the smallest feasible grid size and retries an unlucky judgement', async () => {
  let unlucky = 0;
  const best = await searchSizes({ width: 20, height: 16, minWidth: 8, minHeight: 8, step: 0.5, axis: 'both' },
    async ({ dx, dy }, retry, warm) => {
      if (!dx && !dy) assert.equal(warm, null);
      if (dx === 5.5 && dy === 4.5 && retry === 0) {
        unlucky++;
        return { result: null };
      }
      return { result: dx <= 6 && dy <= 4.5 ? 'good' : null, retry: false };
    });
  assert.deepEqual(best, { reduction: { dx: 6, dy: 4.5 }, result: 'good' });
  assert.equal(unlucky, 1);
});

test('search tries the original size twice and stops if neither placement is accepted', async () => {
  const retries: number[] = [];
  const best = await searchSizes({ width: 20, height: 16, minWidth: 8, minHeight: 8, step: 1, axis: 'x' },
    async (reduction, retry) => {
      assert.deepEqual(reduction, { dx: 0, dy: 0 });
      retries.push(retry);
      return { result: null };
    });
  assert.equal(best, null);
  assert.deepEqual(retries, [0, 1]);
});

test('search judges several sizes at once and finds the same smallest size', async () => {
  for (const probes of [1, 2, 4, 9]) {
    let running = 0, most = 0;
    const best = await searchSizes({ width: 20, height: 16, minWidth: 8, minHeight: 8, step: 0.5, axis: 'both', probes },
      async ({ dx, dy }) => {
        most = Math.max(most, ++running);
        await new Promise(done => setImmediate(done));
        running--;
        return { result: dx <= 6 && dy <= 4.5 ? 'good' : null, retry: false };
      });
    assert.deepEqual(best?.reduction, { dx: 6, dy: 4.5 });
    assert.ok(probes === 1 || most >= Math.min(probes, 3));
  }
});
