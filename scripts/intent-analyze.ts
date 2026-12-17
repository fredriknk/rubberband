import type { Circuit, CircuitPart } from '../src/engine/circuit.ts';
import { compileIntent } from '../src/engine/compile-intent.ts';
import type { Claim, Evidence, Intent, IntentDiagnostic } from '../src/engine/intent.ts';
import { checkSchema, claimSchemas, validateIntent } from '../src/engine/intent-schema.ts';
import { byId, emptyIntent, indexCircuit, isChip, padTerminal, proposalId, proposeIntent, refreshLabel, relationship, stableId, subject } from '../src/engine/propose-intent.ts';
import type { Board } from '../src/engine/types.ts';
import type { IntentRequest, Provider, Replay } from './intent-providers.ts';
import { promptVersion, requestClaims } from './intent-providers.ts';
import { canonicalDigest } from './routing.ts';

export const printable = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, ' ');

export function checkedIntent(raw: unknown): Intent {
  const diagnostics: IntentDiagnostic[] = [];
  if (!validateIntent(raw, diagnostics)) throw new Error(diagnostics.map(d => printable(d.path + ' ' + d.message)).join('\n'));
  return raw;
}

export function circuitBoard(circuit: Circuit): Board {
  const { name, parts, board } = circuit;
  return { name, parts, outline: board.outline, holes: board.holes, rules: board.rules,
    layers: board.copperLayers.length, starts: { human: parts.map(p => p.pose) } };
}

export function checkClaims(circuit: Circuit, claims: Claim[], board = circuitBoard(circuit)) {
  return compileIntent(board, circuit, { ...emptyIntent(circuit), claims }).diagnostics;
}

type Aliases = Record<'part' | 'net' | 'pad' | 'sheet' | 'wire', Map<string, string>>;
const alias = (kind: keyof Aliases, id: string) => stableId(kind[0], id);
type Neighbourhood = IntentRequest & { allow: Aliases; anchor: string };
const shorten = (s: string) => s.slice(0, 160);
const MAX_PARTS = 24, MAX_NETS = 48, MAX_PADS = 256, MAX_EXTERNALS = 48;

export function neighbourhoods(circuit: Circuit, proposal: Intent): Neighbourhood[] {
  const g = indexCircuit(circuit), requests: Neighbourhood[] = [];
  const roots = g.parts.filter(isChip), covered = new Set<string>();
  const wiresById = new Map(circuit.wires.map(w => [w.id, w]));
  const summaries = proposal.claims.filter(c => c.kind === 'interface').flatMap(c => c.paths.map(p =>
    ({ name: c.name, polarity: p.polarity, nets: p.nets })));
  const rails = [...g.rail].sort(([a], [b]) => a.localeCompare(b));
  const build = (root: CircuitPart) => {
    const allow: Aliases = { part: new Map(), net: new Map(), pad: new Map(), sheet: new Map(), wire: new Map() };
    const add = (kind: keyof Aliases, value: string) => {
      const id = alias(kind, value);
      allow[kind].set(id, value);
      return id;
    };
    const parts = new Map([[root.id, root]]);
    const netsOf = (p: CircuitPart) => [...new Set(p.pads.map(q => q.net).filter(n => g.byNet.has(n)))].sort();
    const rootWires = new Set(root.pads.filter(p => p.wire && wiresById.get(p.wire)?.nets.length === 1).map(p => p.wire));
    for (const pin of netsOf(root).flatMap(n => g.byNet.get(n) ?? [])) {
      if (parts.size >= MAX_PARTS) break;
      if (pin.pad.wire && rootWires.has(pin.pad.wire)) parts.set(pin.part.id, pin.part);
    }
    for (const part of parts.values()) {
      if (parts.size >= MAX_PARTS) break;
      if (part !== root && isChip(part)) continue;
      for (const net of netsOf(part).filter(n => !g.rail.has(n))) {
        for (const pin of g.byNet.get(net) ?? []) {
          if (parts.size >= MAX_PARTS) break;
          if (!parts.has(pin.part.id) && (!isChip(pin.part) || part === root)) parts.set(pin.part.id, pin.part);
        }
      }
    }
    const localNets = [...new Set([...parts.values()].flatMap(netsOf))];
    const selectNets = [...localNets.filter(n => !g.rail.has(n)), ...localNets.filter(n => g.rail.has(n))].slice(0, MAX_NETS);
    const nets = selectNets.map(n => ({ id: add('net', n), name: shorten(n), terminals: g.byNet.get(n)!.length, purpose: g.rail.get(n) }));
    const summary = {
      power: rails.slice(0, 24)
        .map(([n, purpose]) => ({ net: add('net', n), name: shorten(n), purpose })),
      interfaces: summaries.slice(0, 16).map(p => ({ name: shorten(p.name), polarity: p.polarity,
        nets: p.nets.slice(0, 8).map(n => ({ id: add('net', n), name: shorten(n) })) })),
      copperLayers: circuit.board.copperLayers,
    };
    const included = new Set(selectNets), wires = new Map<string, { id: string; sheet: string; labels: { kind: string; text: string }[] }>();
    let budget = MAX_PADS;
    const dataParts = [...parts.values()].map(part => {
      const fields = Object.entries(part.fields ?? {}).sort(([a], [b]) => a.localeCompare(b)).slice(0, 4)
        .map(([name, value]) => ({ name: shorten(name), value: shorten(value) }));
      const pads = [...part.pads].sort((a, b) => (a.num + (a.id ?? '')).localeCompare(b.num + (b.id ?? '')))
        .filter(p => included.has(p.net) && p.num).slice(0, Math.min(budget, part === root ? 96 : 16)).map(pad => {
          const t = padTerminal(part, pad), w = pad.wire && wiresById.get(pad.wire);
          const wire = w ? add('wire', w.id) : undefined;
          if (w && wire && !wires.has(wire)) wires.set(wire, { id: wire, sheet: add('sheet', w.sheet),
            labels: w.labels.slice(0, 4).map(l => ({ kind: l.kind, text: shorten(l.text) })) });
          return { pad: pad.num, ...(t?.padId ? { padId: add('pad', t.padId) } : {}), net: add('net', pad.net),
            name: pad.name && shorten(pad.name), type: pad.type, wire };
        });
      budget -= pads.length;
      const sheet = part.sheet ? add('sheet', part.sheet) : undefined;
      const symbols = [...part.symbols].sort((a, b) => a.path.localeCompare(b.path)).slice(0, 4)
        .map(s => ({ library: shorten(s.library), unit: s.unit, sheet: add('sheet', s.sheet), at: s.at }));
      covered.add(part.id);
      return { id: add('part', part.id), ref: shorten(part.ref), value: shorten(part.value), footprint: part.footprint && shorten(part.footprint),
        sheet, symbols, fields, pads };
    });
    const external = selectNets.flatMap(net => (g.byNet.get(net) ?? []).filter(p => !parts.has(p.part.id))).slice(0, MAX_EXTERNALS)
      .flatMap(({ part, pad }) => {
        const t = padTerminal(part, pad);
        return t ? [{ partId: add('part', part.id), ref: shorten(part.ref), pad: pad.num,
          ...(t.padId ? { padId: add('pad', t.padId) } : {}), net: add('net', pad.net), name: pad.name && shorten(pad.name), type: pad.type }] : [];
      });
    const data = { anchor: add('part', root.id), parts: dataParts, nets, external, wires: [...wires.values()], summary };
    const texts = dataParts.reduce((n, p) => n + 2 + Number(!!p.footprint) + p.fields.length * 2 + p.symbols.length + p.pads.filter(q => q.name).length, 0)
      + nets.length + external.length + external.filter(p => p.name).length + data.wires.reduce((n, w) => n + w.labels.length, 0)
      + summary.power.length + summary.interfaces.reduce((n, p) => n + 1 + p.nets.length, 0) + summary.copperLayers.length;
    requests.push({ key: 'neighbourhood-' + data.anchor, data, allow, anchor: root.ref,
      counts: { parts: allow.part.size, nets: allow.net.size, texts } });
  };
  for (const root of roots) build(root);
  for (const part of g.parts) if (!covered.has(part.id)) build(part);
  return requests;
}

const idFields: Record<string, keyof Aliases> = {
  partId: 'part', members: 'part', anchor: 'part', through: 'part',
  padId: 'pad', net: 'net', nets: 'net', referenceNet: 'net', instance: 'sheet', wire: 'wire',
};

function translate(raw: Claim, allow: Aliases): Claim {
  const visit = (value: unknown, path: string, field: string): unknown => {
    if (Array.isArray(value)) return value.map((v, i) => visit(v, path + '[' + i + ']', field));
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, path ? path + '.' + k : k, k)]));
    const kind = raw.kind === 'isolation' && field === 'from' ? 'net' : Object.hasOwn(idFields, field) ? idFields[field] : undefined;
    if (kind && typeof value === 'string') {
      const found = allow[kind].get(value);
      if (!found) throw new Error(path + ' references unknown ' + kind + ' ID ' + JSON.stringify(value) + '.');
      return found;
    }
    return value;
  };
  return visit(raw, '', '') as Claim;
}

function modelClaims(reply: unknown[], request: Neighbourhood, circuit: Circuit, board: Board, warn: (s: string) => void) {
  const models = new Map<string, Claim>();
  for (const [i, raw] of reply.entries()) {
    const at = 'claims[' + i + ']';
    const fail = (msg: string) => warn(request.anchor + ' ' + at + ' ' + msg);
    const errors: string[] = [];
    checkSchema({ anyOf: claimSchemas }, raw, (path, msg) => errors.push(path + ' ' + msg), at);
    if (errors.length) { for (const msg of errors) fail(msg); continue; }
    const input = raw as Claim;
    if (models.has(input.id)) { fail(input.id + ' duplicates a claim ID.'); continue; }
    if (input.decision !== 'proposed' || input.priority === 'required' || input.evidence.some(e => !['model', 'board', 'schematic', 'heuristic'].includes(e.source))) {
      fail(input.id + ' must be proposed, with model or circuit evidence and no required priority.');
      continue;
    }
    if (!input.evidence.some(e => e.net || e.partId || e.instance || e.wire || e.reason)) {
      fail(input.id + ' needs evidence identifying a circuit fact or explaining the inference.');
      continue;
    }
    try { models.set(input.id, translate(input, request.allow)); }
    catch (error) { fail(input.id + ' ' + (error as Error).message); }
  }
  const accepted = new Map<string, Claim>(), processed = new Set<string>();
  const validate = (id: string, chain = new Set<string>()): Claim | undefined => {
    if (processed.has(id)) return accepted.get(id);
    const claim = models.get(id);
    if (!claim || chain.has(id)) return;
    if (claim.kind === 'group' && claim.parent) {
      const parent = validate(claim.parent, new Set([...chain, id]));
      if (parent?.kind === 'group') claim.parent = parent.id;
      else {
        warn(request.anchor + ' ' + id + ' requires a valid parent group.');
        processed.add(id);
        return;
      }
    }
    processed.add(id);
    claim.id = proposalId(claim);
    claim.confidence ??= 0.5;
    claim.evidence = [...claim.evidence, { source: 'model', reason: request.key }];
    const group = (p: Claim): Claim[] => {
      const parent = p.kind === 'group' && p.parent ? [...accepted.values()].find(q => q.id === p.parent) : undefined;
      return parent ? [...group(parent), p] : [p];
    };
    const failures = checkClaims(circuit, group(claim).map(c => ({ ...c, decision: 'accepted' })), board).filter(d => d.severity === 'error');
    if (failures.length) for (const d of failures) warn(request.anchor + ' ' + id + ' ' + (d.path ?? '') + ' ' + d.message);
    else accepted.set(id, claim);
    return accepted.get(id);
  };
  for (const id of models.keys()) validate(id);
  return [...accepted.values()];
}

function settings(claim: Claim) {
  const { id, label, confidence, evidence, note, decision, ...data } = claim;
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => v !== undefined &&
    !['kind', 'name', 'members', 'paths', 'a', 'b'].includes(k)));
}

const within = (a: string[], b: string[]) => a.length < b.length && a.every(id => b.includes(id));

function reconcile(proposal: Intent, model: Claim[], circuit: Circuit, warn: (s: string) => void) {
  const parts = new Map(circuit.parts.map(p => [p.id, p])), board = circuitBoard(circuit);
  const claims: Claim[] = [], bySubject = new Map<string, Claim[]>(), byMember = new Map<string, Claim[]>();
  const byRelationship = new Map<string, Claim[]>();
  const used = new Set<string>();
  const appendNote = (c: Claim, note: string) => { c.note = [c.note, note].filter(Boolean).join(' '); };
  const evidence = (entries: Evidence[]) => [...new Map(entries.map(e => [canonicalDigest(e), e])).values()];
  const IDs = new Map<string, string>();
  const deterministic = proposal.claims.filter(c => {
    const failures = checkClaims(circuit, [{ ...c, decision: 'accepted' }], board).filter(d => d.severity === 'error');
    for (const d of failures) warn(c.id + ' ' + d.message);
    return !failures.length;
  });
  const ordered = [...deterministic, ...model];
  for (const raw of ordered) {
    const c = refreshLabel({ ...raw }, parts);
    if (c.kind === 'group' && c.parent) c.parent = IDs.get(c.parent) ?? c.parent;
    const same = bySubject.get(subject(c)) ?? [];
    const exact = byRelationship.get(relationship(c)) ?? [];
    const duplicate = exact.find(p => canonicalDigest(settings(p)) === canonicalDigest(settings(c)));
    if (duplicate) {
      duplicate.evidence = evidence([...duplicate.evidence, ...c.evidence]);
      IDs.set(c.id, duplicate.id);
      continue;
    }
    const oldId = c.id;
    if (used.has(c.id)) c.id = stableId(c.kind, c.id + canonicalDigest(settings(c)));
    IDs.set(oldId, c.id);
    used.add(c.id);
    const ancestors = (p: Claim) => {
      const ids = new Set<string>();
      for (let node = p; node.kind === 'group' && node.parent && !ids.has(node.parent);) {
        const parentId: string = node.parent;
        ids.add(parentId);
        const parent = claims.find(q => q.id === parentId);
        if (!parent) break;
        node = parent;
      }
      return ids;
    };
    const overlap = c.kind === 'group' ? c.members.flatMap(m => byMember.get(m) ?? []) : [];
    const conflicts = [...new Set([...same, ...exact, ...overlap])].filter(p => !ancestors(c).has(p.id) && !ancestors(p).has(c.id) &&
      !(c.kind === 'group' && p.kind === 'group' && (within(c.members, p.members) || within(p.members, c.members))));
    for (const p of conflicts) {
      const why = 'Conflicting alternatives for review. ' + p.label + ' [' + p.id + '] and ' + c.label + ' [' + c.id + '].';
      appendNote(p, why);
      appendNote(c, why);
      warn(why);
      (proposal.questions ??= []).push({ id: stableId('conflict', [p.id, c.id].sort().join('/')), text: 'Which fits the design, ' + p.label + ' or ' + c.label + '?',
        affects: [p.id, c.id], suggestion: why, decision: 'open', consequence: 'Leave the conflicting choices proposed until the intended relationship is confirmed.' });
    }
    claims.push(c);
    bySubject.set(subject(c), [...same, c]);
    byRelationship.set(relationship(c), [...exact, c]);
    if (c.kind === 'group') for (const m of c.members) byMember.set(m, [...byMember.get(m) ?? [], c]);
  }
  return { ...proposal, claims: claims.sort(byId), questions: proposal.questions?.sort(byId) };
}

export async function analyzeIntent(circuit: Circuit, provider: Provider, warn: (s: string) => void, upload: (s: string) => void,
  decisions: readonly Claim[] = []) {
  const proposal = proposeIntent(circuit, decisions), models: Claim[] = [], record: Replay = { responses: {},
    ...(provider.name === 'none' ? { fallback: { claims: [] } } : {}) };
  if (provider.name !== 'none') {
    const board = circuitBoard(circuit), requests = neighbourhoods(circuit, proposal);
    if (provider.host) {
      const total = (kind: keyof IntentRequest['counts']) => requests.reduce((n, r) => n + r.counts[kind], 0);
      upload('Sending up to ' + total('parts') + ' part, ' + total('nets') + ' net and ' + total('texts')
        + ' text entries per pass across ' + requests.length + ' requests to ' + provider.host + ' (one retry per request).');
    }
    const deadline = AbortSignal.timeout(120_000);
    for (let i = 0; i < requests.length; i += 4) {
      const batch = requests.slice(i, i + 4);
      const results = await Promise.all(batch.map(r => requestClaims(provider, r, deadline)));
      for (const [j, r] of batch.entries()) {
        const { claims, recorded, problem } = results[j];
        if (recorded !== undefined) record.responses[r.key] = recorded;
        if (claims) models.push(...modelClaims(claims, r, circuit, board, warn));
        else {
          warn(r.anchor + ' (' + r.key + ') unresolved. ' + problem);
          (proposal.questions ??= []).push({ id: stableId('model', r.key), text: 'Does the circuit around ' + r.anchor + ' need further review?',
            affects: [], decision: 'open', consequence: 'Only suggestions from circuit facts are available for this neighbourhood.' });
        }
      }
    }
  }
  proposal.generator = { provider: provider.name, ...(provider.model ? { model: provider.model } : {}),
    ...(provider.name === 'none' ? {} : { prompt: promptVersion }) };
  return { proposal: reconcile(proposal, models, circuit, warn), record };
}
