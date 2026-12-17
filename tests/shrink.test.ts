import assert from 'node:assert/strict';
import test from 'node:test';
import { boardArea, connectorSpacing, searchSizes, shrinkBoard } from '../src/engine/shrink.ts';
import { loadBoard } from '../scripts/board.ts';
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

test('left and top reductions keep the opposite edges and board areas lose the same strip', () => {
  const b = board();
  const area = { x0: 5, y0: 5, x1: 15, y1: 15, points: rectangle(5, 5, 10, 10) };
  b.parts = [part('H1'), part('H2')];
  b.starts.human = [{ x: 4, y: 4, rot: 0 }, { x: 16, y: 16, rot: 0 }];
  b.keepouts = [area];
  b.ruleAreas = [{ id: 'board', name: 'board', points: area.points, keepouts: [area] }];
  const box = { x0: 5, y0: 5, x1: 15, y1: 15 };
  b.constraints = { regions: { H1: box }, keepouts: [box] };
  const next = shrinkBoard(b, 4, 8, [], false, { edges: ['left', 'top'] });
  assert.deepEqual(next?.outline, rectangle(4, 8, 16, 12));
  assert.deepEqual(next?.starts.human, [{ x: 8, y: 12, rot: 0 }, { x: 16, y: 16, rot: 0 }]);
  const transformed = { x0: 9, y0: 13, x1: 15, y1: 15 };
  assert.deepEqual(next?.keepouts, [{ ...transformed, points: rectangle(9, 13, 6, 2), except: undefined }]);
  assert.deepEqual(next?.ruleAreas?.[0].points, rectangle(9, 13, 6, 2));
  assert.deepEqual((next?.constraints as { regions: unknown }).regions, { H1: transformed });
  assert.deepEqual((next?.constraints as { keepouts: unknown }).keepouts, [transformed]);
});

test('constraint pins are exact and locked groups retain their relative pose across the split', () => {
  const b = board();
  b.parts = [part('R1'), part('R10'), part('H1'), part('MH1')].map(p => ({ ...p, value: 'Part' }));
  b.starts.human = [{ x: 14, y: 4, rot: 0 }, { x: 8, y: 4, rot: 45 }, { x: 16, y: 14, rot: 0 }, { x: 5, y: 14, rot: 0 }];
  b.starts.other = b.starts.human.map(p => ({ ...p, x: p.x + 1 }));
  b.constraints = { fixed: ['R1'], lockedGroups: [['R1', 'R10']], roles: { H1: 'none' } };
  const { pinned } = loadBoard(b);
  assert.deepEqual(pinned, [true, false, false, true]);
  assert.deepEqual(loadBoard(b, undefined, [], true).pinned, [true, false, false, false]);
  const next = shrinkBoard(b, 4, 0)!;
  assert.deepEqual(next.starts.other.map(p => p.x), [14, 8, 13, 5]);
  assert.equal(shrinkBoard(b, 4, 0, [], true)?.starts.other[3].x, 6);
});

test('a resized region that no longer fits is reported with its rule and reference', () => {
  const b = board();
  b.parts = [part('R1')];
  b.starts.human = [{ x: 10, y: 5, rot: 0 }];
  const region = { x0: 7, y0: 4, x1: 13, y1: 6 };
  b.constraints = { orientation: { R1: [0] }, regions: { R1: region } };
  assert.doesNotThrow(() => loadBoard(b));
  assert.throws(() => loadBoard(shrinkBoard(b, 5, 0)!), /regions.*R1.*cannot fit/);
  assert.deepEqual((shrinkBoard(b, 7, 12)!.constraints as { regions: unknown }).regions, { R1: region });
});

test('connector spacing measures body clearance on their shared edge', () => {
  const b = board();
  b.parts = ['J1', 'J2'].map(ref => ({ ...part(ref), connector: { facing: { x: 0, y: -1 }, front: 1, overhang: 0 } }));
  const poses = [{ x: 4, y: 1, rot: 0 }, { x: 7, y: 1, rot: 0 }];
  assert.match(connectorSpacing(b, poses, 1.5)!, /J1 and J2.*1.00 mm/);
  assert.equal(connectorSpacing(b, poses, 1), undefined);
  assert.equal(connectorSpacing(b, [poses[0], { x: 7, y: 19, rot: 180 }], 1.5), undefined);
});

test('fixed aspect uses the same fraction on both axes and cannot exceed an enclosure minimum', async () => {
  const sizes: { dx: number; dy: number }[] = [];
  const result = await searchSizes({ width: 20, height: 13, minWidth: 3, minHeight: 10,
    axis: 'fixed-aspect', step: 1, edges: ['left', 'top'] }, async size => {
    sizes.push(size);
    return { result: 'good' };
  });
  assert.deepEqual(result?.reduction, { dx: 4, dy: 2.6 });
  assert.ok(sizes.every(({ dx, dy }) => Math.abs(dx / 20 - dy / 13) < 1e-7 && 13 - dy >= 10));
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
