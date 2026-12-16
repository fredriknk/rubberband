import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { distinctLayouts, findRoughRouter, layoutDistance, rank, shortlist } from '../scripts/rough.ts';
import type { Board, Part } from '../src/engine/types.ts';

const pad = { num: '1', net: 'USB_DP', x: 0, y: 0, w: 1, h: 1 };
const part = (id: string): Part => ({ id, ref: id, value: '', side: 'F', locked: false,
  body: { x0: -1, x1: 1, y0: -1, y1: 1 }, pads: [pad] });
const board: Board = { name: 'test', outline: [{ x: 0, y: 0 }, { x: 40, y: 30 }],
  parts: [part('J1'), part('U1')], starts: { human: [] } };
const layout = (x: number, rot = 0, other = 0) => ({ poses: [{ x, y: 0, rot }, { x: other, y: 0, rot: 0 }] });

test('rough ranking uses the configured executable and preserves input indices across ties', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rubberband-test-'));
  const preload = join(dir, 'router.cjs');
  writeFileSync(preload, `
    const assert = require('node:assert/strict');
    const request = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    assert.equal(request.board.name, 'test');
    assert.equal(request.threads, 3);
    assert.deepEqual(request.settings, {});
    process.stdout.write(JSON.stringify(request.layouts.map(([pose]) => ({
      score: pose.x, ...(pose.x === 20 ? { overlaps: 4 } : {}),
    }))));
  `);
  const previousOptions = process.env.NODE_OPTIONS, previousRouter = process.env.RUBBERBAND_ROUTER;
  t.after(() => {
    if (previousOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousOptions;
    if (previousRouter === undefined) delete process.env.RUBBERBAND_ROUTER;
    else process.env.RUBBERBAND_ROUTER = previousRouter;
    unlinkSync(preload);
    rmdirSync(dir);
  });
  process.env.NODE_OPTIONS = `--require "${preload.replaceAll('\\', '/')}"`;
  const warn = t.mock.method(console, 'warn', () => {});
  process.env.RUBBERBAND_ROUTER = join(dir, 'missing');
  assert.equal(findRoughRouter(), null);
  assert.match(warn.mock.calls[0].arguments[0], /cargo build --release/);

  process.env.RUBBERBAND_ROUTER = process.execPath;
  assert.equal(findRoughRouter(), process.execPath);
  const layouts = [20, 10, 10, 30].map(x => [{ x, y: 0, rot: 0 }]);
  assert.deepEqual(await rank(board, layouts, 3), [
    { index: 1, score: 10 }, { index: 2, score: 10 }, { index: 0, score: 20, overlaps: 4 }, { index: 3, score: 30 },
  ]);

  writeFileSync(preload, 'process.stdout.write(JSON.stringify([{ score: null }]));');
  assert.equal(await rank(board, layouts.slice(0, 1), 3), null);
  assert.equal(warn.mock.callCount(), 1);
});

test('the shortlist fills its limit with rough picks and distinct placement-cost picks', () => {
  const layouts = Array.from({ length: 16 }, (_, i) => layout(i));
  const estimates = [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 1, 2, 3].map((index, score) => ({ index, score }));
  const ranked = distinctLayouts(board, layouts, estimates);
  const picks = shortlist(board, layouts, estimates, ranked, 12, 'rough');
  assert.deepEqual(picks.map(p => p.index), [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2]);
  assert.deepEqual(shortlist(board, layouts, estimates, ranked, 20, 'rough').map(p => p.index), ranked);
});

test('deduplication keeps the best-ranked representative and wraps rotations', () => {
  const layouts = [layout(5, 359), layout(5.4, 0), layout(5, 45), layout(5, 0, 0.51)];
  const ranking = [1, 0, 2, 3].map((index, score) => ({ index, score }));
  assert.deepEqual(distinctLayouts(board, layouts, ranking), [1, 2, 3]);
  assert.equal(layoutDistance(board)(layout(2, 355).poses, layout(2, -5).poses), 0);
  assert.deepEqual(distinctLayouts(board, layouts, null), [0, 2, 3]);
});

test('diverse selection fills quotas with unique candidates and backfills missing estimates', () => {
  const layouts = Array.from({ length: 24 }, (_, i) => layout(i, 0, i === 13 ? 13 : -5));
  const estimates = Array.from({ length: 24 }, (_, score) => ({ index: 23 - score, score, overlaps: Math.abs(14 - score) }));
  const ranked = distinctLayouts(board, layouts, estimates);
  const picks = shortlist(board, layouts, estimates, ranked, 12, 'diverse');
  assert.deepEqual(picks.map(p => p.criterion), [
    ...Array(5).fill('rough score'), 'placement cost', 'placement cost', 'congestion', 'congestion',
    'critical nets', 'geometry', 'geometry',
  ]);
  assert.deepEqual(picks.slice(5, 10).map(p => p.index), [0, 1, 9, 10, 13]);
  assert.equal(picks[10].index, 15);
  assert.equal(new Set(picks.map(p => p.index)).size, 12);
  const old = estimates.map(({ index, score }) => ({ index, score }));
  const fallback = shortlist(board, layouts, old, ranked, 6, 'diverse', new Map());
  assert.equal(fallback.length, 6);
  assert.ok(fallback.every(p => p.criterion !== 'congestion' && p.criterion !== 'critical nets'));
  assert.deepEqual(shortlist(board, layouts, old, ranked, 0, 'diverse'), []);
});
