import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { prepareBoard } from '../src/engine/board.ts';
import { CIRCUIT_FORMAT, CIRCUIT_VERSION } from '../src/engine/circuit.ts';
import type { Circuit } from '../src/engine/circuit.ts';
import { checkedCircuit } from '../src/engine/circuit-schema.ts';
import { checkConstraints } from '../src/engine/constraints.ts';
import type { DecouplingClaim, Intent, PowerClaim } from '../src/engine/intent.ts';
import { emptyIntent } from '../src/engine/propose-intent.ts';
import { checkedIntent, mergeReview, reviewer } from '../src/engine/review-intent.ts';
import type { Board } from '../src/engine/types.ts';
import { commit, editRules, historyFor, poseExport, redo, selectionRules, undo } from '../src/ui/editor-state.ts';
import { changeReview, decisionSnapshot, importReview, prepareLayout, setOwner } from '../src/ui/intent-state.ts';
import { intentView, ownerAt } from '../src/ui/intent-view.ts';
import { inspect, makeSimulation } from '../src/ui/placement.ts';
import { applyReview } from '../scripts/intent-review.ts';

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

function intentFixture() {
  const source = structuredClone(board);
  const [first, second, , cap] = source.parts;
  second.ref = 'U2';
  second.id = 'id-U2';
  for (const p of [first, second, cap]) p.pads[0].net = '/VDD';
  second.pads = ['left', 'right'].map((id, i) => ({ ...second.pads[0], id, x: i - 0.5 }));
  source.rules = { track: 0.2, clearance: 0.2, via: 0.6 };
  const circuit: Circuit = {
    name: source.name, format: CIRCUIT_FORMAT, version: CIRCUIT_VERSION,
    digest: 'digest', facts: 'facts', sources: { board: 'board-hash' },
    parts: source.parts.map((p, i) => ({ ...p, path: '', match: 'missing', symbols: [], pose: source.starts.human[i], locked: false })),
    nets: [{ name: '/VDD', pads: 4 }, { name: '/signal', pads: 1 }], wires: [], sheets: [], repeats: [], diagnostics: [], unknown: [],
    board: { outline: source.outline, holes: [], copperLayers: ['F.Cu', 'B.Cu'], edgeClearance: 0, rules: source.rules, keepouts: [] },
  };
  const owner: DecouplingClaim = { id: 'owner-a', kind: 'decoupling', decision: 'proposed', confidence: 0.4,
    capacitor: { partId: cap.id, pad: '1' }, target: { partId: first.id, pad: '1' }, net: '/VDD', evidence: [{ source: 'schematic' }] };
  const proposals: Intent = { ...emptyIntent(circuit), claims: [owner,
    { id: 'near', kind: 'relationship', decision: 'proposed', purpose: 'filter', relation: 'near',
      a: { partId: first.id }, b: { partId: 'id-R2' }, evidence: [{ source: 'board' }] }], questions: [
    { id: 'clearance', text: 'What is the clearance?', affects: ['near'], consequence: 'Clearance remains unknown.', decision: 'open' },
    { id: 'stackup', text: 'What is the stackup?', affects: [], consequence: 'Impedance remains unknown.', decision: 'open' },
  ] };
  return { source, circuit, proposals, owner };
}

test('editor decisions and terminal review produce the same intent above and below the bulk threshold', () => {
  const { source, circuit, proposals, owner } = intentFixture();
  const loaded = importReview(source, checkedCircuit(circuit), checkedIntent(proposals)).review;
  const terminal = mergeReview(proposals, circuit);
  const changes = { changes: [], acceptAll: true };
  applyReview(terminal, circuit, changes, assert.fail);
  const bulk = changeReview(loaded, (_, intent) => applyReview(intent, circuit, changes, assert.fail));
  assert.deepEqual(bulk.intent, terminal);
  assert.equal(bulk.intent.claims.find(c => c.id === owner.id)?.decision, 'proposed');
  assert.deepEqual(prepareLayout(source, {}, loaded).board.intent?.owners, []);
  assert.deepEqual(prepareLayout(source, {}, loaded).compiled, prepareLayout(source, {}).compiled);

  const target = { partId: 'id-U2', pad: '1', padId: 'right' };
  const edited = changeReview(bulk, (r, intent) => {
    const current = intent.claims.find(c => c.id === owner.id)!;
    r.edit(current, { ...current, priority: 'strong', targetMm: 2 });
  });
  const assigned = setOwner(edited, owner, target).review;
  assert.equal(assigned.intent.claims.find(c => c.kind === 'decoupling')?.id, owner.id);
  const reviewed = changeReview(assigned, (r, intent) => {
    r.decide(intent.claims.find(c => c.id === 'near')!, 'rejected');
    r.answer(intent.questions![0], ' 0.2 mm ');
    r.deferQuestion(intent.questions![1]);
  });
  const terminalOwner = terminal.claims.find(c => c.id === owner.id)!;
  reviewer(terminal, circuit).edit(terminalOwner, { ...terminalOwner, priority: 'strong', targetMm: 2 });
  applyReview(terminal, circuit, { changes: [{ owner: 'C1=U2.1@right' }, { decision: 'rejected', pattern: 'near' },
    { answer: 'clearance=0.2 mm' }] }, assert.fail);
  reviewer(terminal, circuit).deferQuestion(terminal.questions![1]);
  assert.deepEqual(JSON.parse(JSON.stringify(reviewed.intent)), terminal);
  const compiled = prepareLayout(source, {}, reviewed).board.intent!;
  assert.deepEqual(compiled.owners.map(o => [o.targets, o.priority, o.targetMm]), [[[{ part: 1, pad: 1 }], 'strong', 2]]);

  const history = historyFor({ poses: source.starts.human, rules: {}, pins: [], review: loaded });
  const saved = commit(history, { ...history.current, review: reviewed });
  assert.equal(undo(saved).current.review, loaded);
  assert.equal(redo(undo(saved)).current.review, reviewed);
  assert.notEqual(decisionSnapshot(loaded.intent), decisionSnapshot(reviewed.intent));
  assert.equal(decisionSnapshot(redo(undo(saved)).current.review?.intent), decisionSnapshot(terminal));

  const view = intentView(source, reviewed), selected = reviewed.intent.claims.find(c => c.kind === 'decoupling')!;
  const choices = view.ownerChoices(selected);
  const targetPoint = { x: 14.5, y: 10 };
  assert.deepEqual(ownerAt(source, source.starts.human, choices, targetPoint, 0), target);
  const shown = view.highlight([selected.id])(source.starts.human, choices);
  assert.deepEqual(shown.paths[0][1], targetPoint);
  assert.match(view.measurement(selected)(source.starts.human), /10\.31 mm\. Misses the 2 mm target/);
  assert.match(view.measurement(selected)(source.starts.human.map((p, i) => i === 3 ? { ...targetPoint, rot: 0 } : p)), /0\.00 mm\. Meets/);
});

test('editor grouping switches reviewed group wishes while keeping electrical links', () => {
  const { source, circuit, proposals, owner } = intentFixture();
  const intent: Intent = { ...proposals, claims: [{ ...owner, decision: 'accepted' },
    { id: 'group', kind: 'group', name: 'Supply cluster', decision: 'accepted', evidence: owner.evidence,
      members: [owner.capacitor.partId, owner.target.partId] }] };
  const review = importReview(source, circuit, intent).review;
  const sim = (grouping: boolean) => makeSimulation(prepareLayout(source, {}, { ...review, grouping }),
    { poses: source.starts.human, rules: {}, pins: [] }).sim;
  assert.equal(sim(true).groupingForces.wishes, sim(false).groupingForces.wishes + 1);
  assert.ok(sim(false).bands().some(b => b.kind === 'decap'));
});

test('editing an editor power claim leaves another reviewed width on the same net', () => {
  const { source, circuit } = intentFixture();
  const rail: PowerClaim = { id: 'rail', kind: 'power', decision: 'accepted', evidence: [{ source: 'designer' }],
    net: '/VDD', purpose: 'supply', priority: 'required', width: { minimumMm: 1 } };
  const branch: PowerClaim = { ...rail, id: 'branch', priority: 'moderate', width: { minimumMm: 0.2 } };
  const review = importReview(source, circuit, { ...emptyIntent(circuit), claims: [rail, branch] }).review;
  const next = changeReview(review, r => r.edit(branch, { ...branch, width: { minimumMm: 0.3 } }));
  const checks = prepareLayout(source, {}, next).board.intent!.checks;
  assert.deepEqual(checks.filter(c => c.kind === 'power').map(c => [c.id, c.width?.minimumMm]), [['rail', 1], ['branch', 0.3]]);
});

test('editor attributes board mismatches and rechecks previous decisions against changed facts', () => {
  const { source, circuit, proposals, owner } = intentFixture();
  const loaded = importReview(source, circuit, proposals).review;
  const reviewed = changeReview(loaded, (r, intent) => {
    r.decide(intent.claims.find(c => c.id === owner.id)!, 'accepted');
    r.decide(intent.claims.find(c => c.id === 'near')!, 'rejected');
  });
  const revised = structuredClone(circuit);
  revised.digest = 'next-digest';
  revised.facts = 'next-facts';
  revised.sources.board = 'next-board';
  revised.parts[0].pads[0].net = '/signal';
  assert.throws(() => checkedCircuit({ ...revised, parts: [{ ...revised.parts[0], pads: false }] }), /Circuit.parts\[0\].pads/);
  assert.throws(() => importReview(source, revised, proposals), /U1\.1 has a different pad identity, net or geometry/);
  const updated = { ...source, parts: revised.parts };
  assert.throws(() => importReview(updated, revised, proposals), /proposals are stale.*Changed files: board/);
  const fresh = emptyIntent(revised);
  const carried = importReview(updated, revised, fresh, reviewed);
  const earlier = importReview(updated, revised, reviewed.intent);
  assert.match(carried.notice, /Circuit facts changed.*Changed files: board/);
  assert.deepEqual(carried.review.intent, mergeReview(fresh, revised, reviewed.intent));
  assert.deepEqual(earlier.review.intent, carried.review.intent);
  assert.equal(carried.review.intent.claims.find(c => c.id === 'near')?.decision, 'rejected');
  assert.match(carried.review.intent.claims.find(c => c.id === owner.id)?.note ?? '', /U1\.1 is on "\/signal"/);
  assert.deepEqual(prepareLayout(updated, {}, carried.review).board.intent?.owners, []);
});
