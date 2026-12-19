import type { Circuit, CircuitPad, CircuitPart } from './circuit.ts';
import type { PadRef } from './geometry.ts';
import { roleOverrides } from './roles.ts';
import type { Claim, ClaimKind, CompiledIntent, Coverage, Intent, IntentDiagnostic, Priority, Terminal } from './intent.ts';
import { INTENT_VERSION } from './intent.ts';
import { isGround } from './nets.ts';
import type { Board } from './types.ts';
import { accessPolygon, resolveAccess } from './access.ts';

export const INTENT_COMPILER_VERSION = 2;

export interface CompileOptions {
  /** SHA-256 of the reviewed claims. The engine has no hash of its own. */
  digest?: string;
  grouping?: boolean;
}

/** What the tools can do today. Change a row only together with the code and the test that back it. */
const capabilities: Record<ClaimKind, Pick<Coverage, 'placement' | 'routing' | 'check' | 'reason'>> = {
  decoupling: { placement: 'guided', routing: 'not-applicable', check: 'supported' },
  group: { placement: 'guided', routing: 'not-applicable', check: 'unsupported', reason: 'Group spread is reported, not judged.' },
  relationship: { placement: 'guided', routing: 'not-applicable', check: 'supported' },
  power: { placement: 'unsupported', routing: 'guided', check: 'supported', reason: 'Reviewed track widths guide Freerouting and widening, then are measured on the saved board.' },
  interface: { placement: 'unsupported', routing: 'unsupported', check: 'supported', reason: 'The routed board is checked for path length, matching and approved track geometry.' },
  access: { placement: 'guided', routing: 'not-applicable', check: 'supported' },
  isolation: { placement: 'unsupported', routing: 'unsupported', check: 'supported', reason: 'Copper separation is measured on the routed board with saved fills.' },
};

class Invalid extends Error {
  readonly code: string;
  readonly path: string;
  constructor(code: string, path: string, message: string) { super(message); this.code = code; this.path = path; }
}

/**
 * Resolve reviewed claims against one board export. Every accepted claim is checked again here, so nothing is
 * reassigned silently: a claim that no longer fits becomes an error and has no effect. `intent` must have passed
 * validateIntent.
 */
export function compileIntent(board: Board, circuit: Circuit, intent: Intent, { digest = '', grouping = false }: CompileOptions = {}): CompiledIntent {
  const diagnostics: IntentDiagnostic[] = [];
  const result: CompiledIntent = { version: INTENT_VERSION, digest, circuit: circuit.digest, grouping,
    owners: [], rejectedOwners: [], rejectedGroups: [], groups: [], relations: [], checks: [], coverage: [], diagnostics };
  const report = (severity: IntentDiagnostic['severity'], code: string, message: string, claim?: string, path?: string) =>
    diagnostics.push({ severity, code, ...(claim ? { claim } : {}), ...(path ? { path } : {}), message });

  if (intent.circuit.digest !== circuit.digest) {
    const changed = intent.circuit.sources ? [...new Set([...Object.keys(circuit.sources), ...Object.keys(intent.circuit.sources)])]
      .filter(key => circuit.sources[key] !== intent.circuit.sources![key]).sort() : [];
    const files = changed.length ? ' Changed: ' + changed.join(', ') + '.' : '';
    if (intent.circuit.facts === circuit.facts) report('info', 'files-changed', 'The files changed, but nothing a review depends on.' + files);
    else report('error', 'stale', 'The circuit changed since this review. Review it again against the new circuit file.' + files);
  }

  const parts = new Map(circuit.parts.map(p => [p.id, p])), index = new Map(board.parts.map((p, i) => [p.id, i]));
  if (parts.size !== circuit.parts.length || index.size !== board.parts.length) report('error', 'duplicate-id', 'Two footprints share a UUID.');
  const nets = new Set(circuit.nets.map(n => n.name));
  const overrides = roleOverrides(board);
  const label = (id: string) => parts.get(id)?.ref ?? id;
  const size = Math.hypot(...(['x', 'y'] as const).map(k => Math.max(...board.outline.map(p => p[k])) - Math.min(...board.outline.map(p => p[k]))));

  const findPart = (id: string, path: string): { part: CircuitPart; i: number } => {
    const part = parts.get(id), i = index.get(id);
    if (!part) throw new Invalid('part-missing', path, 'No part has the UUID ' + id + '.');
    if (i === undefined) throw new Invalid('board-mismatch', path, part.ref + ' is in the circuit file but not in the board file. Export both together.');
    return { part, i };
  };
  const boardPad = (part: CircuitPart, i: number, pad: CircuitPad, path: string): number => {
    const same = board.parts[i].pads.flatMap((q, k) => q.num === pad.num ? [k] : []), pads = board.parts[i].pads;
    const identified = !!pad.id && pads.some(p => p.id);
    const found = same.filter(k => identified ? pads[k].id === pad.id : Math.hypot(pads[k].x - pad.x, pads[k].y - pad.y) < 0.01);
    const k = found.length === 1 ? found[0] : !identified && same.length === 1 ? same[0] : undefined;
    if (k === undefined || pads[k].net !== pad.net) throw new Invalid('board-mismatch', path,
      part.ref + '.' + pad.num + (identified && k === undefined ? ' has a different pad UUID' : ' differs') +
      ' between the board and circuit files. Export both together.');
    return k;
  };
  const terminal = (t: Terminal, path: string) => {
    const { part, i } = findPart(t.partId, path + '.partId');
    let pads = part.pads.filter(p => p.num === t.pad);
    if (!pads.length) throw new Invalid('pad-missing', path + '.pad', part.ref + ' has no pad ' + t.pad + '.');
    if (t.padId) {
      pads = pads.filter(p => p.id === t.padId);
      if (!pads.length) throw new Invalid('pad-missing', path + '.padId', part.ref + '.' + t.pad + ' has no pad with that UUID.');
    }
    if (new Set(pads.map(p => p.net)).size > 1 || pads.length > 1 && !t.equivalent) throw new Invalid('pad-ambiguous', path,
      part.ref + ' has ' + pads.length + ' pads numbered ' + t.pad + '. Name one with padId' + (new Set(pads.map(p => p.net)).size > 1 ? '.' : ', or set equivalent.'));
    return { part, i, net: pads[0].net, pads: pads.map(p => boardPad(part, i, p, path)) };
  };
  const knownNet = (net: string, path: string) => { if (!nets.has(net)) throw new Invalid('net-missing', path, 'There is no net ' + JSON.stringify(net) + '.'); };
  const onNet = (t: ReturnType<typeof terminal>, pad: string, net: string, path: string) => {
    if (t.net !== net) throw new Invalid('net-mismatch', path, t.part.ref + '.' + pad + ' is on ' + (t.net ? JSON.stringify(t.net) : 'no net') + ', not ' + JSON.stringify(net) + '.');
  };
  const sensible = (mm: number | undefined, path: string) => {
    if (mm !== undefined && mm > size) throw new Invalid('impossible', path, mm + ' mm is more than the board measures corner to corner.');
  };

  const ids = new Set<string>(), groupClaims = new Map(intent.claims.flatMap(c => c.kind === 'group' ? [[c.id, c]] : []));
  const ownerOf = new Map<string, string>(), groupsOf = new Map<number, string[]>();
  const ancestors = (id: string) => {
    const seen: string[] = [];
    for (let next: string | undefined = id; next !== undefined; next = groupClaims.get(next)?.parent) {
      if (seen.includes(next)) throw new Invalid('cyclic-parent', 'parent', 'Group parents form a loop: ' + [...seen, next].join(', ') + '.');
      seen.push(next);
    }
    return seen;
  };

  const compile = (claim: Claim, priority: Priority): boolean => {
    const rejected = claim.decision === 'rejected';
    if (claim.kind === 'decoupling') {
      const cap = terminal(claim.capacitor, 'capacitor'), target = terminal(claim.target, 'target');
      onNet(cap, claim.capacitor.pad, claim.net, 'capacitor');
      onNet(target, claim.target.pad, claim.net, 'target');
      if (cap.i === target.i) throw new Invalid('same-part', 'target', 'The capacitor and its target are the same part.');
      const entry = { claim: claim.id, part: cap.i, pad: cap.pads[0], targets: target.pads.map((pad): PadRef => ({ part: target.i, pad })) };
      if (rejected) { result.rejectedOwners.push(entry); return true; }
      sensible(claim.targetMm, 'targetMm');
      const key = cap.i + ':' + cap.pads[0], other = ownerOf.get(key);
      if (other) throw new Invalid('conflict', 'capacitor', cap.part.ref + ' is already assigned by ' + other + '.');
      ownerOf.set(key, claim.id);
      const override = overrides[cap.i] ?? (overrides[target.i] === 'none' ? 'none' : undefined);
      if (override && override !== 'decoupling') {
        report('warning', 'overridden', 'The constraints file gives ' + (overrides[cap.i] ? cap : target).part.ref + ' the role ' + JSON.stringify(override) + ', which stays in force.', claim.id);
        return false;
      }
      result.owners.push({ ...entry, priority, targetMm: claim.targetMm, toleranceMm: claim.toleranceMm });
      const capPad = board.parts[cap.i].pads[entry.pad];
      const capacitor = cap.pads.length === 1 ? claim.capacitor : { partId: cap.part.id, pad: capPad.num, padId: capPad.id };
      const groundPads = cap.part.pads.filter(p => p.net && (isGround(p.net) || isGround(p.name ?? '')))
        .map((p): Terminal => ({ partId: cap.part.id, pad: p.num, padId: p.id, equivalent: true }));
      result.checks.push({ ...claim, capacitor, groundPads });
    } else if (claim.kind === 'group') {
      const members = claim.members.map((id, k) => findPart(id, 'members[' + k + ']').i);
      if (new Set(members).size !== members.length) throw new Invalid('duplicate-member', 'members', 'A part is listed twice.');
      if (rejected) { result.rejectedGroups.push({ claim: claim.id, parts: members }); return true; }
      const anchor = claim.anchor === undefined ? undefined : findPart(claim.anchor, 'anchor').i;
      if (anchor !== undefined && !members.includes(anchor)) throw new Invalid('anchor', 'anchor', label(claim.anchor!) + ' is not a member of the group.');
      const above = ancestors(claim.id);
      if (claim.parent && groupClaims.get(claim.parent)?.decision !== 'accepted') throw new Invalid('parent', 'parent', 'The parent ' + JSON.stringify(claim.parent) + ' is not an accepted group.');
      claim.externals?.forEach((t, k) => terminal(t, 'externals[' + k + ']'));
      // A group entirely inside another is one level down, whether or not it names its parent.
      const within = (a: string[], b: string[]) => a.length < b.length && a.every(id => b.includes(id));
      const nested = (other: string) => above.includes(other) || ancestors(other).includes(claim.id) ||
        within(claim.members, groupClaims.get(other)!.members) || within(groupClaims.get(other)!.members, claim.members);
      for (const i of members) for (const other of groupsOf.get(i) ?? []) if (!nested(other))
        throw new Invalid('overlap', 'members', board.parts[i].ref + ' is also in ' + other + '. A part has one group at each level.');
      for (const i of members) groupsOf.set(i, [...groupsOf.get(i) ?? [], claim.id]);
      if (claim.deformation === 'rigid') report('warning', 'rigid', 'Rigid groups are kept close, but not rigid. Use lockedGroups in the constraints file to enforce it.', claim.id);
      result.groups.push({ claim: claim.id, name: claim.name, parts: members, anchor, parent: claim.parent, cohesion: claim.cohesion ?? 'normal', rigid: claim.deformation === 'rigid', priority });
    } else if (claim.kind === 'relationship') {
      const [a, b] = (['a', 'b'] as const).map(k => {
        const { partId, pad, padId } = claim[k];
        if (padId && !pad) throw new Invalid('pad-missing', k + '.padId', 'Give the pad number together with padId.');
        if (pad === undefined) return { part: findPart(partId, k + '.partId').i };
        const t = terminal({ partId, pad, padId }, k);
        return { part: t.i, pad: t.pads[0] };
      });
      if (a.part === b.part) throw new Invalid('same-part', 'b', 'Both ends are the same part.');
      if (claim.relation === 'apart' && claim.targetMm === undefined) throw new Invalid('target-missing', 'targetMm', 'Say how far apart the parts belong.');
      sensible(claim.targetMm, 'targetMm');
      if (!rejected) {
        result.relations.push({ claim: claim.id, relation: claim.relation, a, b, priority, targetMm: claim.targetMm, toleranceMm: claim.toleranceMm });
        result.checks.push(claim);
      }
    } else {
      if (claim.kind === 'power') {
        knownNet(claim.net, 'net');
        for (const [t, path] of [...claim.source ? [[claim.source, 'source'] as const] : [], ...(claim.loads ?? []).map((l, k) => [l.terminal, 'loads[' + k + '].terminal'] as const)])
          onNet(terminal(t, path), t.pad, claim.net, path);
        const { preferredMm = Infinity, minimumMm = 0, exceptions = [] } = claim.width ?? {};
        if (minimumMm > preferredMm) throw new Invalid('impossible', 'width', 'The minimum width is more than the preferred width.');
        exceptions.forEach((e, k) => {
          findPart(e.partId, 'width.exceptions[' + k + '].partId');
          if (e.minimumMm >= minimumMm) throw new Invalid('impossible', 'width.exceptions[' + k + ']', 'An exception must allow less than the minimum width.');
        });
      } else if (claim.kind === 'interface') {
        const signs = claim.paths.map(p => p.polarity);
        if (claim.type === 'differential' ? claim.paths.length !== 2 || !signs.includes('+') || !signs.includes('-') : signs.some(Boolean))
          throw new Invalid('polarity', 'paths', claim.type === 'differential' ? 'A differential pair needs one + path and one - path.' : 'Only differential paths have a polarity.');
        claim.paths.forEach((p, k) => {
          const path = 'paths[' + k + ']', through = p.through ?? [];
          p.nets.forEach((net, n) => knownNet(net, path + '.nets[' + n + ']'));
          onNet(terminal(p.from, path + '.from'), p.from.pad, p.nets[0], path + '.from');
          onNet(terminal(p.to, path + '.to'), p.to.pad, p.nets.at(-1)!, path + '.to');
          if (through.length !== p.nets.length - 1) throw new Invalid('path', path + '.through', 'A path over ' + p.nets.length + ' nets passes ' + (p.nets.length - 1) + ' parts.');
          through.forEach((id, n) => {
            const { part } = findPart(id, path + '.through[' + n + ']');
            for (const net of [p.nets[n], p.nets[n + 1]]) if (!part.pads.some(q => q.net === net))
              throw new Invalid('path', path + '.through[' + n + ']', part.ref + ' has no pad on ' + JSON.stringify(net) + '.');
          });
        });
        const used = claim.paths.flatMap(p => p.nets);
        if (new Set(used).size !== used.length) throw new Invalid('path', 'paths', 'A net is used twice.');
        for (const [layer, path] of [...(claim.layers ?? []).map((l, k) => [l, 'layers[' + k + ']']), ...(claim.geometry ?? []).map((g, k) => [g.layer, 'geometry[' + k + '].layer'])])
          if (!circuit.board.copperLayers.includes(layer)) throw new Invalid('layer-missing', path, 'The board has no copper layer ' + layer + '.');
        if (claim.impedance?.referenceNet) knownNet(claim.impedance.referenceNet, 'impedance.referenceNet');
        if (claim.impedance && !claim.geometry?.length) report('warning', 'impedance-unresolved', 'Without approved track geometry the impedance stays unknown.', claim.id, 'geometry');
      } else if (claim.kind === 'access') {
        const { i } = findPart(claim.partId, 'partId');
        if (claim.reach === 'internal' && (claim.edges || claim.offsetMm !== undefined))
          throw new Invalid('conflict', 'reach', 'An internal opening cannot also require an outer edge or offset.');
        if (claim.direction && Math.abs(Math.hypot(claim.direction.x, claim.direction.y) - 1) > 0.01) throw new Invalid('direction', 'direction', 'Expected a unit vector.');
        if (claim.envelope && !accessPolygon(claim.envelope))
          throw new Invalid('impossible', 'envelope', 'The access envelope must be a simple polygon with nonzero area.');
        if (!rejected) {
          const access = resolveAccess(claim, board.parts[i], i, priority);
          (result.access ??= []).push(access);
          if (access.unresolved) report('warning', 'access-unresolved', access.unresolved, claim.id);
          if (access.polygon && !claim.dimensionSource)
            report('warning', 'dimension-source', 'Say where the access dimensions come from.', claim.id, 'dimensionSource');
        }
      } else {
        for (const key of ['nets', 'from'] as const) claim[key]?.forEach((net, k) => knownNet(net, key + '[' + k + ']'));
        sensible(claim.distanceMm, 'distanceMm');
      }
      if (!rejected) result.checks.push(claim);
    }
    return true;
  };

  intent.claims.forEach((claim, n) => {
    const at = 'claims[' + n + ']', priority = claim.priority ?? 'moderate';
    if (ids.has(claim.id)) { report('error', 'duplicate-claim', 'Two claims share this ID.', claim.id, at + '.id'); return; }
    ids.add(claim.id);
    if (claim.decision !== 'accepted' && claim.decision !== 'rejected') return;
    try {
      const rejected = claim.decision === 'rejected';
      if (!rejected && priority === 'required' && !claim.evidence.some(e => e.source === 'designer'))
        throw new Invalid('needs-designer', 'priority', 'Only a designer can make a claim required. Add designer evidence.');
      const active = compile(claim, priority);
      if (rejected) return;
      const coverage: Coverage = { claim: claim.id, kind: claim.kind, priority, ...capabilities[claim.kind], ...(active ? {} : { placement: 'unsupported', reason: 'Overridden by the constraints file.' }) };
      if (claim.kind === 'power' && claim.width?.minimumMm === undefined && claim.width?.preferredMm === undefined) {
        coverage.routing = 'unsupported';
        coverage.reason = 'The routed board is checked for track width and ground connectivity.';
      }
      if (claim.kind === 'access') {
        const access = result.access!.at(-1)!;
        if (access.unresolved) coverage.placement = 'unsupported';
        if (access.unresolved || access.unsupported || (access.defaulted && priority === 'required')) {
          coverage.check = 'unsupported';
        }
        coverage.reason = access.unresolved ?? ([access.defaulted, access.unsupported].filter(Boolean).join(' ') || undefined);
      }
      result.coverage.push(coverage);
      if (priority === 'required' && coverage.check === 'unsupported') report('warning', 'unchecked', 'This is required, but no tool can check it yet. Results stay unverified. ' + (coverage.reason ?? ''), claim.id);
    } catch (error) {
      if (!(error instanceof Invalid)) throw error;
      // A rejection of something that no longer exists asks for nothing.
      report(claim.decision === 'rejected' ? 'info' : 'error', error.code, error.message, claim.id, at + '.' + error.path);
    }
  });
  for (const { claim, part, pad, targets } of result.owners) for (const r of result.rejectedOwners)
    if (r.part === part && r.pad === pad && targets.some(t => r.targets.some(q => q.part === t.part && q.pad === t.pad)))
      report('error', 'conflict', 'The same assignment is rejected by ' + r.claim + '.', claim);
  for (const q of intent.questions ?? []) if (q.decision !== 'answered')
    report('info', 'question', q.text + ' ' + q.consequence, undefined, 'questions.' + q.id);
  return result;
}

export const intentErrors = (compiled: CompiledIntent) => compiled.diagnostics.filter(d => d.severity === 'error');
export const formatIntentDiagnostic = ({ severity, claim, path, message }: IntentDiagnostic) =>
  severity + '  ' + [claim, path].filter(Boolean).join('  ') + (claim || path ? '  ' : '') + message;
