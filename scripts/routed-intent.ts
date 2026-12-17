import { evaluateIntent, formatMeasure } from '../src/engine/evaluate-intent.ts';
import type { IntentMeasure } from '../src/engine/evaluate-intent.ts';
import type { CompiledIntent } from '../src/engine/intent.ts';
import type { Board, Pose } from '../src/engine/types.ts';

export type RoutedMeasure = IntentMeasure & { basis: 'routed'; details?: unknown[] };
export interface WidthRouting {
  nets: Record<string, { routerMm: number; ordinaryMm: number; widenMm: number }>;
  selected: 'reviewed' | 'ordinary';
  reason: string;
  attempts?: Record<string, { unrouted: number; hard: number; violations: number } | null>;
  widening?: string;
}
export interface RouteIntent {
  intent?: RoutedMeasure[];
  intentRequired?: { unverified: number; failed: number };
  intentError?: string;
  widthRouting?: WidthRouting;
}

export const reviewedPowerWidths = (intent: CompiledIntent) => intent.checks.flatMap(c =>
  c.kind === 'power' && (c.width?.minimumMm !== undefined || c.width?.preferredMm !== undefined)
    ? [{ net: c.net, claim: c.id, minimumMm: c.width.minimumMm, preferredMm: c.width.preferredMm }] : []);

export const requiredChecks = (intent: CompiledIntent) => intent.coverage.filter(c => c.priority === 'required').map(c => c.claim);
export const passedChecks = (route?: RouteIntent) => (route?.intent ?? [])
  .filter(c => c.basis === 'routed' && c.priority === 'required' && c.status === 'passed').map(c => c.claim);

export function compareRequiredIntent(a: RouteIntent, b: RouteIntent) {
  if (!a.intentRequired || !b.intentRequired) return 0;
  return a.intentRequired.unverified - b.intentRequired.unverified || a.intentRequired.failed - b.intentRequired.failed;
}

export function compareOptionalIntent(a: RouteIntent, b: RouteIntent) {
  const failed = (r: RouteIntent) => r.intent?.filter(c => c.priority !== 'required' && c.status === 'failed').length ?? 0;
  const passed = (r: RouteIntent) => r.intent?.filter(c => c.priority !== 'required' && c.status === 'passed').length ?? 0;
  return failed(a) - failed(b) || passed(b) - passed(a);
}

// Only fields read by intent_check.py. Names and priority can be applied to cached rows.
export function effectiveChecks({ checks, access }: CompiledIntent) {
  return checks.map(c => {
    const base = { id: c.id, kind: c.kind };
    switch (c.kind) {
      case 'decoupling': {
        const { capacitor, target, net, groundPads, targetMm, toleranceMm } = c;
        return { ...base, capacitor, target, net, groundPads, targetMm, toleranceMm };
      }
      case 'relationship': {
        const { a, b, relation, targetMm, toleranceMm } = c;
        return { ...base, a, b, relation, targetMm, toleranceMm };
      }
      case 'power': {
        const { net, purpose, domain, source, loads, currentA, width } = c;
        return { ...base, net, purpose, domain, source, loads: loads?.map(l => ({ terminal: l.terminal, current: l.currentA !== undefined })),
          current: currentA !== undefined, width: width && { ...width, exceptions: width.exceptions?.map(({ reason, ...e }) => e) } };
      }
      case 'interface': {
        const { type, paths, layers, geometry, impedance, maxLengthMm, maxSkewMm, maxUncoupledMm } = c;
        return { ...base, type, paths: paths.map(({ name, ...p }) => p), layers, geometry: geometry?.map(({ source, ...g }) => g),
          impedance: impedance?.mode, referenceNet: impedance?.referenceNet, maxLengthMm, maxSkewMm, maxUncoupledMm };
      }
      case 'access': {
        const { label, note, confidence, evidence, dimensionSource, ...claim } = c;
        return { ...claim, side: access?.find(a => a.claim === c.id)?.side };
      }
      case 'isolation': return { ...base, nets: c.nets, from: c.from, distanceMm: c.distanceMm };
    }
  });
}

export function scoreRoutedIntent<T extends RouteIntent>(result: T, compiled: CompiledIntent): T {
  const claims = new Map(compiled.checks.map(c => [c.id, c]));
  const measurements = new Map(result.intent?.filter(row => row.basis === 'routed' && claims.has(row.claim)).map(row => [row.claim, row]));
  const intent = result.intent && [...measurements.values()].map(row => {
    const c = claims.get(row.claim)!;
    const priority = c.priority ?? 'moderate';
    if (c.kind !== 'interface') return { ...row, priority };
    let path = 0;
    const details = row.details?.map(d => d && typeof d === 'object' && 'type' in d && d.type === 'path'
      ? { ...d, name: c.paths[path++]?.name } : d);
    return { ...row, what: c.name, priority, details };
  });
  const required = new Set(requiredChecks(compiled));
  return { ...result, ...(intent && { intent }), intentRequired: {
    unverified: required.size - (intent?.filter(r => required.has(r.claim) && r.status === 'passed').length ?? 0),
    failed: intent?.filter(r => required.has(r.claim) && r.status === 'failed').length ?? 0,
  } };
}

export function routedIntentReport(board: Board, poses: Pose[] | undefined, route?: RouteIntent & { failed?: boolean; rejected?: true }) {
  const intent = board.intent!;
  const estimates = new Map((poses ? evaluateIntent(board, poses) : []).map(r => [r.claim, r]));
  const measurements = new Map(route?.intent?.filter(r => r.basis === 'routed').map(r => [r.claim, r]));
  const refs = new Map(board.parts.map(p => [p.id, p.ref]));
  const ref = (id: string) => refs.get(id) ?? id;
  const terminal = ({ partId, pad }: { partId: string; pad: string }) => ref(partId) + '.' + pad;
  const rows = intent.coverage.map(c => {
    const placement = estimates.get(c.claim), routed = measurements.get(c.claim);
    const claim = intent.checks.find(check => check.id === c.claim);
    const related = [
      ...intent.groups.filter(g => g.claim === c.claim).flatMap(g => g.parts),
      ...intent.owners.filter(o => o.claim === c.claim).flatMap(o => [o.part, ...o.targets.map(t => t.part)]),
      ...intent.relations.filter(r => r.claim === c.claim).flatMap(r => [r.a.part, r.b.part]),
    ].map(i => board.parts[i].ref);
    const nets = claim?.kind === 'interface' ? claim.paths.flatMap(p => p.nets) : claim?.kind === 'isolation' ? [...claim.nets, ...claim.from ?? []] :
      claim?.kind === 'power' || claim?.kind === 'decoupling' ? [claim.net] : [];
    if (claim?.kind === 'decoupling') related.push(terminal(claim.capacitor), terminal(claim.target));
    if (claim?.kind === 'relationship') related.push(...[claim.a, claim.b].map(t => t.pad === undefined ? ref(t.partId) : terminal({ ...t, pad: t.pad })));
    if (claim?.kind === 'access') related.push(ref(claim.partId));
    if (claim?.kind === 'power') related.push(...[
      ...claim.source ? [claim.source] : [], ...claim.loads?.map(l => l.terminal) ?? [],
    ].map(terminal), ...claim.width?.exceptions?.map(e => ref(e.partId)) ?? []);
    if (claim?.kind === 'interface') related.push(...claim.paths.flatMap(p => [
      terminal(p.from), ...p.through?.map(ref) ?? [], terminal(p.to),
    ]));
    const objects = [...new Set([...related, ...nets])];
    const supported = !!claim && c.check === 'supported';
    return { claim: c.claim, priority: c.priority, what: routed?.what ?? placement?.what ?? c.kind, objects,
      placement: placement ?? null, routed: routed ?? null,
      status: routed?.status ?? (supported ? 'unknown' : 'unsupported'),
      reason: routed?.reason ?? (supported ? route?.intentError ?? 'The routed check did not run.' :
        c.check === 'unsupported' ? c.reason ?? 'No routed check is available.' : 'Only a placement estimate is available.') };
  });
  const required = rows.filter(r => r.priority === 'required');
  return { rows, ...(route?.widthRouting && { widthRouting: route.widthRouting }),
    verified: !!route && !route.failed && !route.rejected && !route.intentError && required.every(r => r.status === 'passed'),
    required: required.length, passed: required.filter(r => r.status === 'passed').length };
}

export const verificationLine = (report: ReturnType<typeof routedIntentReport>) =>
  'Intent ' + (report.verified ? 'verified' : 'unverified') + ' (' + report.passed + '/' + report.required + ' required claims passed on the routed board)';

export function widthRoutingLine(width: WidthRouting) {
  const nets = Object.entries(width.nets).map(([net, w]) => {
    const chosen = width.selected === 'ordinary' ? w.ordinaryMm : w.routerMm;
    return `${net} requested ${w.routerMm} mm, selected router rule ${chosen} mm, widening target ${w.widenMm} mm`;
  });
  return [...nets, width.reason, width.widening].filter(Boolean).join(' · ');
}

export function printRoutedIntent(report: ReturnType<typeof routedIntentReport>) {
  console.log(verificationLine(report));
  if (report.widthRouting) console.log(widthRoutingLine(report.widthRouting));
  for (const row of report.rows) console.log([row.claim, row.what, row.objects.join(', '),
    'placement ' + (row.placement ? formatMeasure(row.placement) : 'unavailable'),
    'routed ' + (row.routed ? formatMeasure(row.routed) : row.status + '  ' + row.reason)].filter(Boolean).join('  |  '));
}
