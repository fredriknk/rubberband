import { polygonDistance } from './constraint-geometry.ts';
import { boxCorners, toWorld } from './geometry.ts';
import type { PadRef } from './geometry.ts';
import type { ClaimKind, Priority } from './intent.ts';
import type { Board, Pose } from './types.ts';
import { AccessLayout, accessCost, describeAccess, type AccessBlocker } from './access.ts';

/** What an unchecked or unmet claim means for the result is up to the reader: `unknown` and `unsupported` are never a pass. */
export type IntentStatus = 'passed' | 'failed' | 'unknown' | 'unsupported';
export interface IntentMeasure {
  claim: string;
  kind: ClaimKind;
  /** For example C7.1 to U2.14. */
  what: string;
  priority: Priority;
  /** An estimate from poses alone, or a measurement of the routed board. */
  basis: 'placement' | 'routed';
  measuredMm?: number;
  targetMm?: number;
  status: IntentStatus;
  reason?: string;
  blockers?: AccessBlocker[];
  /** How far past the target, in tolerances, squared and weighted by priority. Absent when nothing was measured. */
  penalty?: number;
}
export interface IntentSummary {
  /** Claims with a target the designer gave that are past it, mandatory ones first. */
  requiredMissed: number;
  missed: number;
  worst: number;
  mean: number;
  /** Claims that could not be measured. They never count as met. */
  unmeasured: number;
  /** Required claims without a pass. Any of these keeps the result unverified. */
  unverified: number;
}

/** Used only to compare layouts when the designer gave no target. They never make a claim pass or fail. */
const DEFAULT_TARGET = { decoupling: 3, near: 2 }, DEFAULT_TOLERANCE = 1.5;
const WEIGHT: Record<Priority, number> = { required: 1, strong: 1, moderate: 0.5, weak: 0.25 };

export function evaluateIntent(board: Board, poses: Pose[]): IntentMeasure[] {
  const { intent, parts } = board;
  if (!intent) return [];
  const access = new Map(intent.access?.length ?
    new AccessLayout(board).findings(i => poses[i]).map(f => [f.rule.claim, f]) : []);
  const accessRules = new Map(intent.access?.map(r => [r.claim, r]));
  const world = ({ part, pad }: PadRef) => toWorld(poses[part], parts[part].pads[pad].x, parts[part].pads[pad].y);
  const name = ({ part, pad }: { part: number; pad?: number }) => parts[part].ref + (pad === undefined ? '' : '.' + parts[part].pads[pad].num);
  const distance = (a: PadRef, b: PadRef) => { const p = world(a), q = world(b); return Math.hypot(p.x - q.x, p.y - q.y); };
  const judge = (base: Pick<IntentMeasure, 'claim' | 'kind' | 'what' | 'priority'>, measuredMm: number, targetMm: number | undefined,
    fallback: number, toleranceMm = DEFAULT_TOLERANCE, sign = 1): IntentMeasure => {
    const over = Math.max(0, sign * (measuredMm - (targetMm ?? fallback)) / toleranceMm);
    return { ...base, basis: 'placement', measuredMm, penalty: WEIGHT[base.priority] * over ** 2,
      ...(targetMm === undefined ? { status: 'unknown', reason: 'No target distance given.' } :
        { targetMm, status: sign * measuredMm <= sign * targetMm + 0.01 ? 'passed' : 'failed' }) };
  };
  return [
    ...intent.owners.map(o => {
      const from = { part: o.part, pad: o.pad };
      const target = o.targets.reduce((a, b) => distance(from, b) < distance(from, a) ? b : a);
      return judge({ claim: o.claim, kind: 'decoupling', what: name(from) + ' to ' + name(target), priority: o.priority },
        distance(from, target), o.targetMm, DEFAULT_TARGET.decoupling, o.toleranceMm);
    }),
    ...intent.relations.map(r => {
      const pads = r.a.pad !== undefined && r.b.pad !== undefined;
      const gap = pads ? distance(r.a as PadRef, r.b as PadRef) :
        polygonDistance(boxCorners(poses[r.a.part], parts[r.a.part].body), boxCorners(poses[r.b.part], parts[r.b.part].body));
      return judge({ claim: r.claim, kind: 'relationship', what: name(r.a) + (r.relation === 'near' ? ' near ' : ' away from ') + name(r.b), priority: r.priority },
        gap, r.targetMm, DEFAULT_TARGET.near, r.toleranceMm, r.relation === 'near' ? 1 : -1);
    }),
    ...intent.groups.map((g): IntentMeasure => {
      const centers = g.parts.map(i => { const b = parts[i].body; return toWorld(poses[i], (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2); });
      const mean = (k: 'x' | 'y') => centers.reduce((s, c) => s + c[k], 0) / centers.length, x = mean('x'), y = mean('y');
      return { claim: g.claim, kind: 'group', what: g.name + ' spread', priority: g.priority, basis: 'placement',
        measuredMm: Math.max(...centers.map(c => Math.hypot(c.x - x, c.y - y))), status: 'unsupported', reason: 'Group spread is reported, not judged.' };
    }),
    ...intent.checks.flatMap((c): IntentMeasure[] => {
      if (c.kind === 'decoupling' || c.kind === 'relationship') return [];
      if (c.kind === 'access') {
        const what = (parts.find(p => p.id === c.partId)?.ref ?? c.partId) + ' ' + c.purpose;
        const base = { claim: c.id, kind: c.kind, priority: c.priority ?? 'moderate', basis: 'placement' as const, what };
        const f = access.get(c.id), r = accessRules.get(c.id);
        if (!f) return [{ ...base, status: r?.unresolved ? 'unknown' : 'unsupported',
          reason: r?.unresolved ?? 'Compile the claim again to check the access region.' }];
        const { rule, edge, blockers } = f;
        const obstacles = blockers.map(({ ref, overlapMm }) => ({ ref, ...(overlapMm === undefined ? {} : { overlapMm }) }))
          .sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : (a.overlapMm ?? 0) - (b.overlapMm ?? 0));
        const reason = [edge && 'The envelope does not reach an allowed outer edge in its opening direction or at its specified offset.',
          obstacles.length && 'Blocked by ' + describeAccess(obstacles) + '.', rule.defaulted, rule.unsupported].filter(Boolean).join(' ');
        return [{ ...base, blockers: obstacles, measuredMm: Math.max(0, ...blockers.map(b => b.overlapMm ?? 0)), targetMm: 0,
          penalty: accessCost(base.priority, edge, blockers), status: rule.defaulted && base.priority === 'required' ? 'unsupported' :
            edge || blockers.length ? 'failed' : rule.unsupported ? 'unsupported' : 'passed',
          reason: reason || undefined }];
      }
      return [{ claim: c.id, kind: c.kind, priority: c.priority ?? 'moderate', basis: 'placement', status: 'unsupported',
        what: c.kind === 'power' ? c.net : c.kind === 'interface' ? c.name : c.nets.join(', '),
        reason: intent.coverage.find(v => v.claim === c.id)?.reason }];
    }),
  ];
}

export function summarizeIntent(rows: IntentMeasure[]): IntentSummary {
  const judged = rows.filter(r => r.penalty !== undefined), missed = rows.filter(r => r.status === 'failed');
  return {
    requiredMissed: missed.filter(r => r.priority === 'required').length, missed: missed.length,
    worst: Math.sqrt(Math.max(0, ...judged.map(r => r.penalty!))), mean: judged.reduce((s, r) => s + r.penalty!, 0) / Math.max(1, judged.length),
    unmeasured: rows.filter(r => r.measuredMm === undefined).length,
    unverified: rows.filter(r => r.priority === 'required' && r.status !== 'passed').length,
  };
}

/** Misses first, then the worst deviation in half-tolerance steps, so small differences are left to the route score. */
export const compareIntent = (a: IntentSummary, b: IntentSummary) => a.requiredMissed - b.requiredMissed || a.missed - b.missed ||
  Math.round(2 * a.worst) - Math.round(2 * b.worst) || Math.round(2 * a.mean) - Math.round(2 * b.mean);

export const formatMeasure = (r: IntentMeasure, before?: IntentMeasure) => [r.status, r.what,
  r.measuredMm === undefined ? '' : (before?.measuredMm === undefined ? '' : before.measuredMm.toFixed(2) + ' mm before, ') + r.measuredMm.toFixed(2) + ' mm',
  r.targetMm === undefined ? '' : 'target ' + r.targetMm + ' mm', r.reason ?? ''].filter(Boolean).join('  ');

/** Required claims this placement already fails. */
export const missedRequired = (board: Board, poses: Pose[]) =>
  evaluateIntent(board, poses).filter(r => r.priority === 'required' && r.status === 'failed').length;
