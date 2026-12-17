import assert from 'node:assert/strict';
import { test } from 'node:test';
import { improve } from '../scripts/improve.ts';
import type { Candidate, RouteScore } from '../scripts/improve.ts';
import { chooseStrategy, clearedFault, faultHistory, repairProposer } from '../scripts/repair.ts';
import type { Attempt, Strategy } from '../scripts/repair.ts';
import type { RouteFault } from '../scripts/routing.ts';
import { compileConstraints } from '../src/engine/constraints.ts';
import { toWorld } from '../src/engine/geometry.ts';
import type { Board } from '../src/engine/types.ts';

const candidate = (id: string, x: number): Candidate => ({ id, poses: [{ x, y: 0, rot: 0 }] });
const result = (score: number): RouteScore =>
  ({ score, unrouted: 0, violations: 0, vias: 0, track_mm: score, hot: [], via_positions: [] });
const options = { rounds: 10, children: 3, beam: 2, jobs: 2 };

async function runSearch() {
  const start = candidate('start', 0);
  return improve(start, options, (parent, seed, child, shake) => {
    if (shake) return candidate('shake', seed);
    if (parent.candidate.id === 'start' && child === 2) return candidate('duplicate', 0);
    return candidate(`child-${seed}`, seed);
  }, async (entry, mode) => {
    if (entry.id === 'duplicate') assert.fail('duplicate placement reached the router');
    if (mode === 'fast') return result(100 - entry.poses[0].x);
    if (entry.id === 'start') return result(100);
    if (entry.id === 'child-1') return result(35);
    if (entry.id === 'child-2') return result(150);
    return entry.id === 'shake' ? { failed: true, error: 'timeout' } : result(70);
  });
}

test('screens distinct layouts, retains the best full score, and stops after a shake', async () => {
  const { best, history } = await runSearch();
  assert.equal(best.candidate.id, 'child-1');
  assert.deepEqual(history.map(r => r.best.full.score), [100, 35, 35, 35, 35]);
  assert.deepEqual(history[2].beam.map(r => r.full.score), [35, 70]);
  const final = history.at(-1)!;
  assert.equal(final.shake, true);
  assert.equal(final.trials.length, 3);
  assert.ok(final.trials.some(trial => trial.full?.failed));
  assert.deepEqual(await runSearch(), { best, history });
});

test('resumes refinement if the shake improves the full score', async () => {
  const { best, history } = await improve(candidate('start', 0), { ...options, rounds: 4 },
    (_, seed, __, shake) => candidate(shake ? 'shake' : `child-${seed}`, seed),
    async (entry, mode) => result(mode === 'fast' ? 10 : entry.id === 'shake' ? 30 : 50));
  assert.deepEqual(history.map(r => [r.shake, r.best.full.score]),
    [[false, 50], [false, 50], [false, 50], [true, 30], [false, 30]]);
  assert.equal(best.candidate.id, 'shake');
});

test('uses the critical score to screen and keep an improvement over the starting layout', async () => {
  const fullyRouted: string[] = [];
  const { best } = await improve(candidate('start', 0), { ...options, rounds: 1 },
    (_, seed) => candidate(`child-${seed}`, seed),
    async (entry, mode) => {
      if (mode === 'full') fullyRouted.push(entry.id);
      if (entry.id === 'start') return { ...result(50), critical_score: 70 };
      if (entry.id === 'child-1') return { ...result(10), critical_score: 100 };
      if (entry.id === 'child-2') return { ...result(60), critical_score: 65 };
      return { ...result(50), critical_score: 80 };
    });
  assert.deepEqual(fullyRouted, ['start', 'child-2', 'child-3']);
  assert.equal(best.candidate.id, 'child-2');
});

test('keeps a clean layout over lower-scoring faulty layouts during screening and full routing', async () => {
  const fullyRouted: string[] = [];
  const { best } = await improve(candidate('start', 0), { ...options, rounds: 1 },
    (_, seed) => candidate(`child-${seed}`, seed),
    async (entry, mode) => {
      if (mode === 'full') fullyRouted.push(entry.id);
      if (entry.id === 'start') return result(100);
      if (entry.id === 'child-1') return { ...result(10), violations: 1 };
      if (entry.id === 'child-2') return result(120);
      return mode === 'fast' ? result(30) : { ...result(40), unrouted: 1 };
    });
  assert.deepEqual(fullyRouted, ['start', 'child-3', 'child-2']);
  assert.equal(best.candidate.id, 'start');
});

test('clearing a fault resets the stall count even when the score increases', async () => {
  const { best, history } = await improve(candidate('start', 0), { ...options, rounds: 3, children: 1, beam: 1 },
    (_, seed) => candidate(`child-${seed}`, seed),
    async entry => entry.id === 'child-2' ? result(100) : { ...result(50), unrouted: 1 });
  assert.equal(best.candidate.id, 'child-2');
  assert.deepEqual(history.map(round => round.shake), [false, false, false, false]);
});

test('explores each available repair and favors the measured successes', () => {
  const available: Strategy[] = ['clear corridor', 'face pins'];
  const trials: Attempt[] = [];
  for (let seed = 1; seed <= 24; seed++) {
    const strategy = chooseStrategy(available, trials);
    trials.push({ seed, strategy, parent: 'start', outcome: strategy === 'face pins' ? 'cleared' : 'still present' });
  }
  assert.deepEqual(trials.slice(0, 2).map(t => t.strategy), available);
  assert.ok(trials.filter(t => t.strategy === 'face pins').length >= 16);
  assert.equal(chooseStrategy(['move group', ...available], trials), 'move group');
});

test('counts recurring faults and requires fewer missing links on the targeted net', () => {
  const fault: RouteFault = { kind: 'unrouted', nets: ['supply'], parts: ['chip'], pins: ['pad'],
    endpoints: [{ x: 2, y: 3, kind: 'Pad', net: 'supply' }], blockers: [] };
  const seen = faultHistory();
  const before = { ...result(90), fault_details: [fault] };
  seen.observe(before);
  seen.observe(before);
  assert.deepEqual(seen.summary(), { nets: { supply: 2 }, parts: { chip: 2 }, places: { '0,1': 2 }, blockers: {} });
  const replacement = { ...fault, pins: ['another pad'] };
  assert.equal(clearedFault(fault, before, { ...before, fault_details: [replacement] }), false);
  assert.equal(clearedFault(fault, before, { ...before, fault_details: [] }), true);
  assert.equal(clearedFault(fault, result(80), before), undefined);
});

test('keeps the best ranked layout and skips near duplicates in the beam', async () => {
  const { history } = await improve(candidate('start', 0), { ...options, rounds: 1,
    distance: (a, b) => Math.abs(a[0].x - b[0].x) / 100 },
  (_, seed) => candidate(`child-${seed}`, [4, 4.2, 8][seed - 1]),
  async entry => result(({ start: 100, 'child-1': 10, 'child-2': 11, 'child-3': 12 })[entry.id]!));
  assert.deepEqual(history[1].beam.map(r => r.candidate.id), ['child-1', 'child-3']);
  assert.equal(history[1].trials.find(t => t.candidate.id === 'child-2')?.full, undefined);
});

test('rigid and flexible group repairs use the same parent and hold distant parts still', async () => {
  const poses = [{ x: 4, y: 7, rot: 0 }, { x: 7, y: 7, rot: 0 }, { x: 23, y: 7, rot: 0 }];
  const board: Board = { name: 'repair fixture', starts: { human: poses },
    outline: [{ x: 0, y: 0 }, { x: 28, y: 0 }, { x: 28, y: 14 }, { x: 0, y: 14 }],
    parts: ['U1', 'L1', 'U2'].map(ref => ({ ref, id: ref, value: '', side: 'F', locked: false,
      body: { x0: -1, y0: -1, x1: 1, y1: 1 }, pads: [] })),
  };
  const { compiled } = compileConstraints(board);
  compiled.detected[1] = { role: 'power-stage', group: 0, reason: 'fixture' };
  const fault: RouteFault = { kind: 'clearance', parts: ['U1'], nets: [], pins: [],
    blockers: [], endpoints: [{ ...poses[0], part: 'U1', kind: 'Pad', net: '' }] };
  const attempts: Attempt[] = [];
  const propose = repairProposer(board, compiled, [false, false, false], {}, faultHistory(), attempts, false);
  const before = { ...result(300), violations: 1, fault_details: [fault] };
  const { history } = await improve({ id: 'start', poses }, { ...options, rounds: 1, children: 2 },
    (parent, seed) => propose(parent.candidate, parent.full, seed, false),
    async candidate => candidate.variant === 'flex group' ? { ...result(200), fault_details: [] } : before);
  const [child, flex] = history[1].trials.map(t => t.candidate);
  assert.deepEqual(attempts.map(a => [a.parent, a.strategy, a.outcome]), [
    ['start', 'move group', 'still present'], ['start', 'flex group', 'cleared'],
  ]);
  assert.deepEqual(flex.poses[2], poses[2]);
  assert.equal(child?.variant, 'move group');
  const [chip, inductor, distant] = child!.poses;
  assert.deepEqual(distant, poses[2]);
  assert.notDeepEqual(chip, poses[0]);
  const expected = toWorld(chip, 3, 0);
  assert.ok(Math.hypot(inductor.x - expected.x, inductor.y - expected.y) < 1e-6);
  assert.equal(chip.rot, inductor.rot);
});
