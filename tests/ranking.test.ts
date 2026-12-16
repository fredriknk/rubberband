import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withCriticalScore } from '../scripts/critical.ts';
import { compareRoutes, faults, isFaultFree } from '../scripts/ranking.ts';

for (const [batch, faulty, clean] of [
  [16, { score: 2703.0, unrouted: 1, violations: 0 }, { score: 2990.2, unrouted: 0, violations: 0 }],
  [32, { score: 2469.3, unrouted: 0, violations: 1 }, { score: 2636.7, unrouted: 0, violations: 0 }],
] as const) {
  for (const weighted of [false, true]) {
    test(`batch ${batch}: the clean route wins ${weighted ? 'with' : 'without'} critical weighting`, () => {
      const weights = weighted ? new Map([['critical', 3]]) : undefined;
      const a = withCriticalScore({ ...faulty, nets: { critical: 5 } }, weights);
      const b = withCriticalScore({ ...clean, nets: { critical: 10 } }, weights);
      if (weighted) {
        assert.equal('critical_score' in a && a.critical_score, faulty.score + 10);
        assert.equal('critical_score' in b && b.critical_score, clean.score + 20);
      }
      assert.deepEqual([a, b].sort(compareRoutes), [b, a]);
      assert.equal(isFaultFree(a), false);
      assert.equal(isFaultFree(b), true);
    });
  }
}

test('hard faults outrank violations, which outrank missing connections', () => {
  const open = { score: 1000, unrouted: 4, critical_score: 2000 };
  const violation = { score: 200, violations: 1, critical_score: 300 };
  const hard = { score: 1, hard: 1, critical_score: 1 };
  assert.deepEqual([hard, violation, open].sort(compareRoutes), [open, violation, hard]);
  assert.equal(isFaultFree(hard), false);
  assert.deepEqual(faults({}), { hard: 0, violations: 0, unrouted: 0 });
});

test('failed and rejected routes rank behind any routed layout', () => {
  const routed = { score: 10000, hard: 10, violations: 10, unrouted: 10 };
  const failed = { failed: true };
  const rejected = { failed: true, rejected: true, hard: 1 } as const;
  assert.deepEqual([rejected, failed, routed].sort(compareRoutes), [routed, failed, rejected]);
  assert.equal(compareRoutes(failed, failed), 0);
  assert.equal(isFaultFree(failed), false);
  assert.equal(isFaultFree({ rejected: true }), false);
});

test('uses critical score and then base score to break ties on faults', () => {
  const a = { score: 30, critical_score: 40 };
  const b = { score: 20, critical_score: 50 };
  const c = { score: 10, critical_score: 50 };
  assert.deepEqual([b, c, a].sort(compareRoutes), [a, c, b]);
  assert.ok(compareRoutes({ score: 10 }, { score: 20 }) < 0);
});
