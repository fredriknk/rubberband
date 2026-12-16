import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findRoughRouter, rank, shortlist } from '../scripts/rough.ts';
import type { Board } from '../src/engine/types.ts';

test('rough ranking uses the configured executable and preserves input indices across ties', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rubberband-test-'));
  const preload = join(dir, 'router.cjs');
  writeFileSync(preload, `
    const assert = require('node:assert/strict');
    const request = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    assert.equal(request.board.name, 'test');
    assert.equal(request.threads, 3);
    assert.deepEqual(request.settings, {});
    process.stdout.write(JSON.stringify(request.layouts.map(([pose]) => ({ score: pose.x }))));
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
  const board: Board = { name: 'test', outline: [], parts: [], starts: { human: [] } };
  const layouts = [20, 10, 10, 30].map(x => [{ x, y: 0, rot: 0 }]);
  assert.deepEqual(await rank(board, layouts, 3), [
    { index: 1, score: 10 }, { index: 2, score: 10 }, { index: 0, score: 20 }, { index: 3, score: 30 },
  ]);

  writeFileSync(preload, 'process.stdout.write(JSON.stringify([{ score: null }]));');
  assert.equal(await rank(board, layouts.slice(0, 1), 3), null);
  assert.equal(warn.mock.callCount(), 1);
});

test('the shortlist fills its limit with rough picks and distinct placement-cost picks', () => {
  const layouts = Array.from({ length: 16 }, (_, i) => `layout ${i}`);
  const estimates = [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 1, 2, 3].map((index, score) => ({ index, score }));
  const picks = shortlist(layouts, estimates, 12);
  assert.deepEqual(picks.map(p => p.layout), [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2].map(i => layouts[i]));
  assert.deepEqual(picks.map(p => p.roughScore), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 13, 14]);
  assert.deepEqual(shortlist(layouts, estimates, 20).map(p => p.layout), estimates.map(e => layouts[e.index]));
});
