import assert from 'node:assert/strict';
import test from 'node:test';
import { accessPoints } from '../src/engine/access.ts';
import type { Circuit } from '../src/engine/circuit.ts';
import { compileIntent } from '../src/engine/compile-intent.ts';
import { compileConstraints, composeGroups } from '../src/engine/constraints.ts';
import { evaluateIntent, summarizeIntent } from '../src/engine/evaluate-intent.ts';
import { effectiveChecks } from '../scripts/routed-intent.ts';
import type { AccessClaim, CompiledIntent } from '../src/engine/intent.ts';
import { Sim } from '../src/engine/sim.ts';
import type { Board, Part } from '../src/engine/types.ts';

const at = (x: number, y: number, rot = 0) => ({ x, y, rot });
const box = (x0: number, y0: number, x1: number, y1: number) => ({ x0, y0, x1, y1 });
const rect = (x0: number, y0: number, x1: number, y1: number) =>
  [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
const left = { x: -1, y: 0 };
const connector = { facing: left, front: 2, overhang: 0 };
const body = (ref: string, size: Part['body'], c?: Part['connector']): Part =>
  ({ id: ref, ref, value: ref, side: 'F', locked: false, body: size, pads: [], connector: c });
const claim = (partId: string, more: Partial<AccessClaim> = {}): AccessClaim => ({
  id: partId, partId, kind: 'access', decision: 'accepted', priority: 'required', evidence: [{ source: 'designer' }],
  dimensionSource: 'Mechanical fixture', entry: 'side', purpose: 'insertion', ...more,
});
const socket = claim('Card1', { reach: 'external', edges: ['left', 'top'], envelope: rect(-8, -2, -2, 2) });
const tool = claim('J3', { id: 'screwdriver', purpose: 'tool', entry: 'top', envelope: rect(-1, -1, 1, 1) });
const top = claim('Card2', { entry: 'top', envelope: rect(-2, -2, 2, 2) });
const wire = claim('J3', { purpose: 'cable', reach: 'internal', envelope: rect(-5, -1, -2, 1) });
const usb = claim('USB1', { purpose: 'cable', reach: 'external', priority: 'strong', depthMm: 3, widthMm: 3 });

function fixture(claims: AccessClaim[] = [socket, top, wire, tool, usb]): Board {
  const parts = [
    body('Card1', box(-2, -2, 2, 2), connector),
    body('R1', box(-0.5, -0.5, 0.5, 0.5)),
    body('Card2', box(-2, -2, 2, 2), connector),
    body('J3', box(-2, -1, 2, 1)),
    body('USB1', box(-2, -2, 2, 2), connector),
  ];
  const human = [at(5, 10), at(1.5, 10), at(12, 10), at(16, 5), at(3, 16)];
  const board: Board = { name: 'Mechanical access', outline: rect(0, 0, 20, 20), parts, starts: { human } };
  const circuit = { parts, nets: [], digest: 'same' } as unknown as Circuit;
  board.intent = compileIntent(board, circuit, {
    format: 'rubberband-intent', version: 1, circuit: { name: board.name, digest: circuit.digest }, claims,
  });
  assert.deepEqual(board.intent.diagnostics.filter(d => d.severity === 'error'), []);
  return board;
}

test('card insertion fails with the blocker named and turns with the socket', () => {
  const b = fixture(), poses = b.starts.human.slice();
  const rows = () => evaluateIntent(b, poses);
  assert.deepEqual(rows().map(r => r.status), ['failed', 'passed', 'passed', 'passed', 'passed']);
  assert.deepEqual(rows()[0].blockers, [{ ref: 'R1', overlapMm: 0.499 }]);
  poses[1] = at(8, 9);
  assert.equal(rows()[0].status, 'passed');
  poses[0] = at(8, 5, 270);
  poses[1] = at(8, 1.5);
  const points = accessPoints(b.intent!.access![0], 'F', poses[0]).map(p => [Math.round(p.x), Math.round(p.y)]);
  assert.deepEqual(points, [[10, -3], [10, 3], [6, 3], [6, -3]]);
  assert.equal(rows()[0].status, 'failed');
  assert.match(rows()[0].reason!, /R1/);
  poses[0].rot = 90;
  assert.match(rows()[0].reason!, /does not reach/);
  assert.deepEqual(rows()[0].blockers, []);
});

test('back-side envelopes reflect once and opposite bodies block only through the board', () => {
  const envelope = rect(-8, 0, -2, 2), b = fixture([{ ...socket, envelope }]), poses = b.starts.human;
  b.parts[0].side = 'B'; // the board changed side after the claim was compiled on F
  poses[1] = at(1.5, 9);
  assert.equal(evaluateIntent(b, poses)[0].status, 'passed');
  b.parts[1].side = 'B';
  assert.equal(evaluateIntent(b, poses)[0].status, 'failed');
  b.parts[1].side = 'F';
  b.parts[1].through = [b.parts[1].body];
  assert.equal(evaluateIntent(b, poses)[0].status, 'failed');
  poses[1].y = 11;
  assert.equal(evaluateIntent(b, poses)[0].status, 'passed');
});

test('changes to the outline, cutouts and explicit enclosure keepouts are checked on each layout', () => {
  const b = fixture([socket]), poses = b.starts.human;
  assert.equal(evaluateIntent(b, poses)[0].status, 'failed');
  const shrink = { ...b, outline: rect(2.1, 0, 20, 20) }; // blocker is beyond the new edge
  assert.equal(evaluateIntent(shrink, poses)[0].status, 'passed');
  const cutout = { ...b, holes: [rect(0.9, 9, 2.1, 11)] };
  assert.equal(evaluateIntent(cutout, poses)[0].status, 'passed');
  const enclosure = { ...shrink, constraints: { keepouts: [{ ...box(-1, 9, 0, 11), name: 'Enclosure rib' }] } };
  assert.deepEqual(evaluateIntent(enclosure, poses)[0].blockers, [{ ref: 'Enclosure rib' }]);
  assert.match(evaluateIntent({ ...b, outline: rect(-4, 0, 20, 20) }, poses)[0].reason!, /does not reach/);
});

test('missing dimensions, body-box defaults and height checks stay visible', () => {
  const missing = { ...socket, id: 'missing', partId: 'R1', envelope: undefined };
  const b = fixture([missing, { ...usb, priority: 'required' }, { ...tool, heightMm: 4 }]);
  const rows = evaluateIntent(b, b.starts.human);
  assert.deepEqual(rows.map(r => r.status), ['unknown', 'unsupported', 'unsupported']);
  assert.match(rows[0].reason!, /direction.*depthMm.*widthMm/);
  assert.match(rows[1].reason!, /Default.*body box/);
  assert.match(rows[2].reason!, /height/i);
  assert.equal(summarizeIntent(rows).unverified, 3);
  assert.deepEqual(b.intent!.coverage.map(c => c.check), ['unsupported', 'unsupported', 'unsupported']);
  assert.deepEqual(b.intent!.coverage.map(c => c.placement), ['unsupported', 'guided', 'guided']);
});

test('required access guides placement while a reviewed top-entry connector stays inland', () => {
  const b = fixture([socket, top]);
  b.parts[0].locked = true;
  const sim = new Sim(b, b.starts.human);
  sim.refine(b.starts.human, { seed: 7, ticks: 0 });
  assert.equal(sim.legal, true);
  assert.equal(sim.railFor(2), undefined);
  assert.deepEqual(sim.poses[2], b.starts.human[2]);
  assert.deepEqual(evaluateIntent(b, sim.poses).map(r => r.status), ['passed', 'passed']);

  const parts = [1, 3], save = parts.map(i => sim['bodyPositions']()[i]);
  sim['load'](1, at(1.5, 10));
  sim['load'](3, at(17, 8, 180));
  sim['tryMove'](parts, save, Infinity, null, [], 'swap');
  assert.deepEqual(parts.map(i => sim['bodyPositions']()[i]), save);

  b.parts[1].locked = true;
  assert.match(compileConstraints(b).problems[0].detail, /Card1.*R1/);
});

test('an explicit opening offset guides a locked group even when the socket is a non-anchor member', () => {
  const b = fixture([{ ...socket, direction: left, edges: ['left'], offsetMm: -1 }]);
  b.parts[0].connector = undefined;
  b.starts.human[1] = at(8, 10);
  b.constraints = { lockedGroups: [['R1', 'Card1']], orientation: { Card1: [180] } };
  assert.match(compileConstraints(b).problems[0].detail, /allowed rotations/);
  b.constraints = { lockedGroups: [['R1', 'Card1']] };
  const { compiled } = compileConstraints(b), g = composeGroups(b, compiled), start = g.collapse(b.starts.human);
  assert.equal(g.members[g.map[0]][0], 1);
  const sim = new Sim(g.board, start, 2, compiled, g);
  sim.refine(start, { seed: 2, ticks: 0 });
  const poses = g.expand(sim.poses);
  assert.equal(sim.legal, true);
  assert.equal(evaluateIntent(b, poses)[0].status, 'passed');
  assert.equal(poses[0].x, 3);
  assert.equal(poses[1].x - poses[0].x, 3);
});

test('the incremental access delta matches full evaluation through swaps, turns and rollback in a rigid group', () => {
  const b = fixture([{ ...socket, reach: 'internal', edges: undefined, priority: 'strong' }, { ...wire, priority: 'moderate' }]);
  b.parts.push(body('U1', box(-0.5, -0.5, 0.5, 0.5)));
  b.starts.human.push(at(1.5, 14));
  b.constraints = { lockedGroups: [['R1', 'U1']] };
  const { compiled } = compileConstraints(b), g = composeGroups(b, compiled), start = g.collapse(b.starts.human);
  const sim = new Sim(g.board, start, 9, compiled, g);
  sim.params.rails = false;
  sim.params.detent = 0;
  sim['rnd'] = () => 0.99;
  const full = () => evaluateIntent(b, g.expand(sim['b'].map(p => sim['toPose'](p, p))))
    .reduce((sum, r) => sum + (r.penalty ?? 0), 0);
  let changedCost = 0, accepted = 0, rejected = 0;
  for (let n = 0; n < 120; n++) {
    const positions = sim['bodyPositions'](), before = full();
    const moved = n % 3 === 0 ? [0, 1] : n % 3 === 1 ? [0] : [1];
    if (moved.includes(0)) sim['load'](0, at(5 + n % 2, 10, n % 4 < 2 ? 0 : 180));
    if (moved.includes(1)) sim['load'](1, at(1.5 + n % 2, n % 5 < 3 ? 10 : 12.8, n % 3 * 90));
    const delta = sim['tryMove'](moved, moved.map(i => positions[i]), n % 4 ? Infinity : 0, null, [], 'rotate');
    assert.ok(Math.abs(full() - before - delta) < 1e-8);
    if (delta) changedCost++;
    if (JSON.stringify(sim['bodyPositions']()) === JSON.stringify(positions)) rejected++;
    else accepted++;
  }
  assert.ok(changedCost > 10 && accepted > 10 && rejected > 10, JSON.stringify({ changedCost, accepted, rejected }));
});

test('a routed access check is repeated when its geometry changes, not its wording', () => {
  const key = (change: object) => {
    const claim = { id: 'card', kind: 'access', partId: 'u', entry: 'side', purpose: 'insertion', decision: 'accepted', evidence: [],
      depthMm: 4, widthMm: 11, ...change };
    return JSON.stringify(effectiveChecks({ checks: [claim], access: [{ claim: 'card', side: 'F' }] } as unknown as CompiledIntent));
  };
  assert.equal(key({ note: 'Seen', label: 'Card', confidence: 0.4 }), key({}));
  assert.notEqual(key({ depthMm: 6 }), key({}));
  assert.notEqual(key({ priority: 'required' }), key({}));
});
