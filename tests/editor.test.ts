import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { prepareBoard } from '../src/engine/board.ts';
import { checkConstraints } from '../src/engine/constraints.ts';
import type { Board } from '../src/engine/types.ts';
import { commit, editRules, historyFor, poseExport, redo, selectionRules, undo } from '../src/ui/editor-state.ts';
import { inspect, makeSimulation } from '../src/ui/placement.ts';

const board: Board = {
  name: 'Fixture',
  outline: [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 30 }, { x: 0, y: 30 }],
  parts: ['U1', 'R1', 'R2', 'C1'].map(ref => ({
    ref, id: 'id-' + ref, value: ref, side: 'F', locked: false,
    body: { x0: -0.75, y0: -0.75, x1: 0.75, y1: 0.75 },
    pads: [{ x: 0, y: 0, w: 1, h: 1, num: '1', net: '/signal' }],
  })),
  starts: { human: [{ x: 6, y: 6, rot: 0 }, { x: 14, y: 10, rot: 0 }, { x: 19, y: 10, rot: 0 }, { x: 8, y: 18, rot: 0 }] },
};

test('rule edits and undo preserve rules the inspector does not edit', () => {
  const rules = { preserveZones: false, near: [{ a: 'U1', b: ['R*'], distance: 4 }], future: { keep: 'verbatim' } };
  const initial = { poses: board.starts.human, rules, pins: [] };
  const first = historyFor(initial);
  const nextRules = editRules(rules, { kind: 'orientation', refs: ['R1'], value: [45, 135] });
  const edited = commit(first, { ...initial, rules: nextRules });
  assert.deepEqual(nextRules, { ...rules, orientation: { R1: [45, 135] } });
  assert.deepEqual(selectionRules(nextRules, ['R1'], []).map(rule => rule.key), ['near', 'orientation']);
  assert.equal(undo(edited).current, initial);
  assert.equal(redo(undo(edited)).current, edited.current);
  const removed = editRules(nextRules, { kind: 'remove', key: 'near', entry: 0 });
  assert.deepEqual(removed, { ...nextRules as object, near: [] });
  assert.equal(commit(undo(edited), { ...initial, pins: [1] }).future.length, 0);
});

test('selection optimization preserves unselected poses and only moves complete locked groups', () => {
  const rules = { lockedGroups: [['R1', 'R2']] };
  const layout = { poses: board.starts.human, rules, pins: [] };
  const prepared = prepareBoard(board, rules, true);
  const partial = makeSimulation(prepared, layout, new Set([1]));
  assert.ok(partial.frozen.every(Boolean));
  assert.deepEqual(partial.poses(), layout.poses);
  const run = makeSimulation(prepared, layout, new Set([1, 2]));
  while (!run.sim.done) run.sim.step(100);
  const result = run.poses();
  assert.deepEqual(result[0], layout.poses[0]);
  assert.deepEqual(result[3], layout.poses[3]);
  assert.notDeepEqual(result[1], layout.poses[1]);
  assert.deepEqual(checkConstraints(board, prepared.compiled, result), []);
});

test('a dragged pose can be pinned and exported by footprint UUID', () => {
  const poses = board.starts.human.map((p, i) => i === 1 ? { ...p, x: p.x + 2 } : p);
  const rules = { fixed: ['U1'] };
  const run = makeSimulation(prepareBoard(board, rules, true), { poses, rules, pins: [1] });
  while (!run.sim.done) run.sim.step(100);
  assert.deepEqual(run.poses()[1], poses[1]);
  assert.deepEqual(poseExport(board, run.poses()).poses['id-R1'], poses[1]);
});

test('a module keepout wider than its body also blocks parts on the same side', () => {
  const source: Board = JSON.parse(readFileSync(new URL('../boards/espaper.json', import.meta.url), 'utf8'));
  const prepared = prepareBoard(source, {}, false);
  const run = makeSimulation(prepared, { poses: source.starts.human, rules: {}, pins: [] });
  while (!run.sim.done) run.sim.step(100);
  assert.ok(run.sim.legal);
  assert.deepEqual(inspect(prepared, run.poses()).findings, []);
});
