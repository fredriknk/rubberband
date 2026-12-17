import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateDiagnostics, formatDiagnosis } from '../src/engine/diagnosis.ts';
import { railDistance, railPose } from '../src/engine/rails.ts';
import { RUN_TICKS, Sim } from '../src/engine/sim.ts';
import type { Board } from '../src/engine/types.ts';

function tiles(n: number): Board {
  const outline = [{ x: 0, y: 0 }, { x: 12.2, y: 0 }, { x: 12.2, y: 8.2 }, { x: 0, y: 8.2 }];
  const parts = Array.from({ length: n }, (_, i) => ({
    id: String(i), ref: 'U' + i, locked: false, value: '', side: 'F' as const,
    body: { x0: -2, y0: -2, x1: 2, y1: 2 }, pads: [],
  }));
  return { name: 'Tiles', outline, parts, starts: { human: parts.map(() => ({ x: 6, y: 4, rot: 0 })) } };
}

test('repack a jammed three-by-two array deterministically', () => {
  const board = tiles(6);
  const run = () => {
    const sim = new Sim(board, board.starts.human, 1);
    sim.step(RUN_TICKS);
    assert.ok(sim.legal);
    return sim.poses;
  };
  assert.deepEqual(run(), run());
});

test('last resort preserves pinned poses and connector rails', () => {
  const board = tiles(8), start = board.starts.human;
  board.parts[6].side = board.parts[7].side = 'B';
  board.parts[6].locked = true;
  board.parts[6].body = { x0: -0.5, x1: 0.5, y0: -0.5, y1: 0.5 };
  board.parts[7].connector = { front: 2, overhang: 0, facing: { x: 1, y: 0 } };
  const sim = new Sim(board, start);
  sim.refine(start, { seed: 4, ticks: 0 });
  assert.ok(sim.legal);
  assert.deepEqual(sim.poses[6], start[6]);
  const rail = sim.railFor(7)!, p = sim.poses[7];
  assert.deepEqual(p, railPose(rail, railDistance(rail, p)));
});

test('diagnosis proves excess area but treats a blocked search conservatively', () => {
  const board = tiles(7), start = board.starts.human;
  const full = new Sim(board, start);
  full.refine(start, { seed: 1, ticks: 0 });
  assert.ok(!full.legal);
  assert.match(full.diagnose().proof!, /area/);

  board.parts[6].locked = true;
  board.parts[6].side = 'B';
  board.parts[6].through = [board.parts[6].body];
  const sim = new Sim(board, start);
  sim.refine(start, { seed: 1, ticks: 0 });
  assert.ok(!sim.legal);
  const diagnosis = sim.diagnose();
  assert.equal(diagnosis.proof, undefined);
  assert.ok(diagnosis.unresolved.some(c => c.blockers.some(b => b.part === 6 && b.pinned && b.through)));
  const report = formatDiagnosis(board, aggregateDiagnostics([{ diagnosis }, { diagnosis }]));
  assert.match(report, /search exhausted/);
  assert.match(report, /Unlock U6/);
  assert.match(report, /through box/);
  assert.match(report, /0 \/ 2/);
});
