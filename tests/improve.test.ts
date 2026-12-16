import assert from 'node:assert/strict';
import { test } from 'node:test';
import { improve } from '../scripts/improve.ts';
import type { Candidate, RouteScore } from '../scripts/improve.ts';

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

test('with a rough estimate, routes only the most promising of several nudges per child', async () => {
  const estimated: number[] = [], routed: string[] = [];
  const search = (estimate: (layouts: Candidate['poses'][]) => Promise<{ index: number; score: number }[] | null>) =>
    improve(candidate('start', 0), { ...options, rounds: 1, children: 2 },
      (_, seed) => candidate(`child-${seed}`, seed),
      async (entry, mode) => {
        if (mode === 'fast') routed.push(entry.id);
        return result(50);
      }, undefined, estimate);
  await search(async layouts => {
    estimated.push(layouts.length);
    return layouts.map((_, index) => ({ index, score: [3, 1, 2, 5, 6, 4][index] })).sort((a, b) => a.score - b.score);
  });
  assert.deepEqual(estimated, [6]);
  assert.deepEqual(routed, ['child-2', 'child-6']);
  routed.length = 0;
  await search(async () => null);
  assert.deepEqual(routed, ['child-1', 'child-4']);
});
