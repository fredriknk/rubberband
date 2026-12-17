import type { Circuit } from './circuit.ts';
import { compileIntent } from './compile-intent.ts';
import { glob } from './constraint-schema.ts';
import type { Claim, DecouplingClaim, Intent, IntentDiagnostic, Question, Terminal } from './intent.ts';
import { validateIntent } from './intent-schema.ts';
import { byId, circuitStamp, emptyIntent, padTerminal, proposalId, refreshLabel, relationship, stableId, subject } from './propose-intent.ts';
import type { Board } from './types.ts';

export function checkedIntent(raw: unknown): Intent {
  const diagnostics: IntentDiagnostic[] = [];
  if (!validateIntent(raw, diagnostics)) throw new Error(diagnostics.map(d => d.path + ' ' + d.message).join('\n'));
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

const decided = (c: Claim) => c.decision !== 'proposed';

export function recheckReview(previous: Intent, circuit: Circuit): Intent {
  const claims = previous.claims.filter(decided).map(c => ({ ...c }));
  if (!matchesFacts(previous, circuit)) {
    const board = circuitBoard(circuit);
    const defer = (c: Claim, why: string) => {
      c.note = [c.note, 'Circuit revision deferred this decision. ' + why].filter(Boolean).join(' ');
      c.decision = 'deferred';
    };
    // A group can lose its parent during the first pass, so check dependent groups again.
    for (;;) {
      const invalid = checkClaims(circuit, claims, board).filter(d => d.claim && (d.severity === 'error' ||
        d.severity === 'info' && claims.some(c => c.id === d.claim && c.decision === 'rejected')));
      if (!invalid.length) break;
      let changed = false;
      for (const d of invalid) {
        const c = claims.find(c => c.id === d.claim && c.decision !== 'deferred');
        if (c) { defer(c, d.message); changed = true; }
      }
      if (!changed) break;
    }
    for (const c of claims.filter(c => c.decision === 'deferred' && !c.note?.includes('Circuit revision deferred'))) {
      // Deferred suggestions remain deferred, but their references can still have gone stale.
      const context = claims.filter(q => q !== c && q.decision === 'accepted' && q.kind === 'group');
      const failures = checkClaims(circuit, [...context, { ...c, decision: 'accepted' }], board)
        .filter(d => d.severity === 'error' && d.claim === c.id);
      if (failures.length) defer(c, failures.map(d => d.message).join(' '));
    }
  }
  return { ...previous, circuit: circuitStamp(circuit), claims };
}

export const matchesFacts = (intent: Intent, circuit: Circuit) =>
  intent.circuit.facts ? intent.circuit.facts === circuit.facts : intent.circuit.digest === circuit.digest;

export function changedSources(intent: Intent, circuit: Circuit) {
  const previous = intent.circuit.sources ?? {};
  const changed = [...new Set([...Object.keys(previous), ...Object.keys(circuit.sources)])]
    .filter(key => previous[key] !== circuit.sources[key]).sort();
  return intent.circuit.sources && changed.length ? ' Changed files: ' + changed.join(', ') + '.' : '';
}

export function mergeReview(proposal: Intent, circuit: Circuit, previous?: Intent, proposalsOnly = false): Intent {
  if (!matchesFacts(proposal, circuit))
    throw new Error('The proposals are stale. Analyze the current circuit before reviewing.' + changedSources(proposal, circuit));
  const saved = previous ? recheckReview(previous, circuit) : undefined;
  const memory = saved?.claims ?? [], claims: Claim[] = proposalsOnly ? [] : [...memory];
  const byClaim = new Map(memory.map(c => [c.id, c]));
  const pairs = new Map(memory.map(c => [relationship(c), c]));
  const selected = new Map(memory.filter(c => c.kind === 'decoupling' && c.decision === 'accepted').map(c => [subject(c), c]));
  const remap = new Map<string, string>();
  const used = new Set(memory.map(c => c.id));
  for (const original of proposal.claims) {
    if (decided(original)) {
      if (!proposalsOnly) {
        const i = claims.findIndex(c => c.id === original.id);
        if (i === -1) claims.push(original);
        else claims[i] = original;
        used.add(original.id);
      }
      continue;
    }
    const old = byClaim.get(original.id) ?? pairs.get(relationship(original)) ?? selected.get(subject(original));
    if (old) { remap.set(original.id, old.id); continue; }
    let id = original.id;
    while (used.has(id)) id = stableId(original.kind, id + relationship(original));
    claims.push({ ...original, id, decision: 'proposed' });
    used.add(id);
    if (id !== original.id) remap.set(original.id, id);
  }
  for (const c of claims) if (c.kind === 'group' && c.parent && c.decision === 'proposed') c.parent = remap.get(c.parent) ?? c.parent;
  const byPart = new Map(circuit.parts.map(p => [p.id, p]));
  const oldQuestions = new Map(saved?.questions?.filter(q => q.decision !== 'open').map(q => [q.id, q]));
  const questions: Question[] = [];
  const visible = new Set(claims.map(c => c.id));
  for (const q of proposal.questions ?? []) {
    const old = oldQuestions.get(q.id);
    oldQuestions.delete(q.id);
    const affects = [...new Set(q.affects.map(a => remap.get(a) ?? a))];
    if (old && proposalsOnly) continue;
    if (!old && q.id.startsWith('conflict-') && affects.filter(a => visible.has(a)).length < 2) continue;
    if (!old && q.id.startsWith('owner-') && q.affects.length && memory.some(c => c.decision === 'accepted' && affects.includes(c.id))) continue;
    questions.push({ ...q, affects, decision: old?.decision ?? 'open', ...(old?.answer ? { answer: old.answer } : {}) });
  }
  if (!proposalsOnly) questions.push(...oldQuestions.values());
  return { ...(proposalsOnly ? proposal : saved ?? proposal), circuit: circuitStamp(circuit),
    claims: claims.map(c => refreshLabel(c, byPart)).sort(byId), questions: questions.sort(byId) };
}

type Change = { decision: 'accepted' | 'rejected' | 'deferred'; pattern: string } | { owner: string } | { answer: string };
export interface ReviewOptions { changes: Change[]; acceptAll?: boolean; minConfidence?: number }

const split = (s: string, action: string) => {
  const at = s.indexOf('=');
  if (at < 1 || !s.slice(at + 1).trim()) throw new Error(action + ' needs a nonempty selector and value separated by "=".');
  return [s.slice(0, at), s.slice(at + 1).trim()];
};

function ownerTerminals(input: string, circuit: Circuit) {
  const [from, to] = split(input, '--owner');
  const partByRef = (s: string) => {
    const uuid = circuit.parts.find(p => p.id === s);
    if (uuid) return uuid;
    const refs = circuit.parts.filter(p => p.ref.toUpperCase() === s.toUpperCase());
    if (refs.length > 1) throw new Error(s + ' is ambiguous. Use one of these footprint UUIDs. ' + refs.map(p => p.id).join(', ') + '.');
    return refs[0];
  };
  const lookup = (s: string, needPad: boolean) => {
    const whole = !needPad && partByRef(s);
    if (whole) return { part: whole, pad: undefined, padId: undefined };
    const match = /^(.*)\.([^@]+)(?:@([^@]+))?$/.exec(s), part = match && partByRef(match[1]);
    if (!match || !part) throw new Error('Unknown terminal ' + s + '. Use REF.PAD or FOOTPRINT_UUID.PAD and append @PAD_UUID for repeated pad numbers.');
    return { part, pad: match[2], padId: match[3] };
  };
  const specific = (entry: ReturnType<typeof lookup>, net?: string) => {
    let choices = entry.part.pads.filter(p => entry.pad === undefined ? p.net === net : p.num === entry.pad);
    if (entry.padId) choices = choices.filter(p => p.id === entry.padId);
    if (choices.length !== 1)
      throw new Error(choices.length > 1 ? entry.part.ref + ' matches several pads. Specify .PAD and use .PAD@PAD_UUID when the number repeats.'
        : entry.part.ref + ' has no matching pad' + (net ? ' on ' + net : '') + '.');
    const pad = choices[0], terminal = padTerminal(entry.part, pad);
    if (!terminal) throw new Error(entry.part.ref + '.' + pad.num + ' needs a pad UUID. Re-export the circuit with stable pad UUIDs.');
    return { terminal, net: pad.net };
  };
  const target = specific(lookup(to, true)), cap = specific(lookup(from, false), target.net);
  return { capacitor: cap.terminal, target: target.terminal, net: target.net };
}

export function reviewer(intent: Intent, circuit: Circuit) {
  const board = circuitBoard(circuit), parts = new Map(circuit.parts.map(p => [p.id, p]));
  const answer = (q: Question, text: string) => {
    if (!text.trim()) throw new Error('Enter an answer or defer the question.');
    q.answer = text.trim();
    q.decision = 'answered';
  };
  const deferQuestion = (q: Question) => { q.decision = 'deferred'; delete q.answer; };
  const save = (claim: Claim, decision: Claim['decision'], reason: string) => {
    const c = refreshLabel({ ...claim, decision, evidence: [...claim.evidence, { source: 'designer', reason }] }, parts);
    const removed = new Set(intent.claims.filter(p => p.id === c.id ||
      (decision === 'accepted' && c.kind === 'decoupling' && p.decision === 'proposed') &&
      subject(p) === subject(c)).map(p => p.id));
    const claims = [...intent.claims.filter(p => !removed.has(p.id)), c];
    checkedIntent({ ...intent, claims });
    if (decision === 'accepted') {
      const conflicts = new Set(intent.questions?.filter(q => q.id.startsWith('conflict-') &&
        (q.affects.includes(c.id) || q.affects.some(id => removed.has(id)))).flatMap(q => q.affects));
      const conflict = claims.find(p => p !== c && p.decision === 'accepted' && conflicts.has(p.id));
      if (conflict) throw new Error('Conflicts with accepted claim ' + conflict.id + '. Defer or reject that claim first.');
    }
    const errors = checkClaims(circuit, claims, board).filter(d => d.severity === 'error' || d.claim === c.id &&
      (decision === 'accepted' && d.code === 'unchecked' || decision === 'rejected' && d.severity === 'info'));
    if (errors.length) throw new Error(errors.map(d => [d.claim, d.message].filter(Boolean).join(' ')).join('\n'));
    intent.claims = claims;
    for (const q of intent.questions ?? []) {
      q.affects = [...new Set(q.affects.map(id => removed.has(id) ? c.id : id))];
      if (decision === 'accepted' && q.decision === 'open' && q.id.startsWith('owner-') && q.affects.includes(c.id)) answer(q, c.label ?? c.id);
    }
  };
  const setDecision = (claim: Claim, decision: Claim['decision']) => {
    const current = intent.claims.find(c => c.id === claim.id);
    if (current && current.decision !== decision) save(current, decision, 'Decision recorded in review.');
  };
  const assignOwner = (capacitor: Terminal, target: Terminal, net: string, claimId?: string) => {
    const c: DecouplingClaim = { id: '', kind: 'decoupling', decision: 'accepted', capacitor, target, net, evidence: [] };
    c.id = proposalId(c);
    const samePad = (a: Terminal, b: Terminal) => a.partId === b.partId && a.pad === b.pad &&
      (!a.padId || !b.padId || a.padId === b.padId) && !!a.equivalent === !!b.equivalent;
    const previous = claimId === undefined && intent.claims.find((p): p is DecouplingClaim =>
      p.kind === 'decoupling' && p.decision === 'accepted' && samePad(p.capacitor, capacitor));
    const current = previous || intent.claims.find((p): p is DecouplingClaim => p.kind === 'decoupling' &&
      (claimId === undefined ? p.id === c.id && p.decision === 'proposed' : p.id === claimId && p.decision !== 'rejected'));
    if (current) {
      if (current.decision === 'accepted' && samePad(current.target, target) && current.net === net) return current.id;
      save({ ...current, capacitor, target, net }, 'accepted', 'Supply pin assigned by the designer.');
      return current.id;
    }
    while (intent.claims.some(p => p.id === c.id)) c.id = stableId(c.kind, c.id);
    save(c, 'accepted', 'Supply pin assigned by the designer.');
    return c.id;
  };
  const owner = (value: string) => {
    const { capacitor, target, net } = ownerTerminals(value, circuit);
    assignOwner(capacitor, target, net);
  };
  const edit = (original: Claim, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Enter a complete claim as JSON.');
    const c = checkedIntent({ ...intent, claims: [{ ...raw, id: original.id, decision: 'proposed' }] }).claims[0];
    save(c, 'accepted', 'Claim edited by the designer.');
  };
  return { decide: setDecision, owner, assignOwner, answer, deferQuestion, edit };
}

export function applyReview(intent: Intent, circuit: Circuit, options: ReviewOptions, warn: (s: string) => void) {
  const review = reviewer(intent, circuit);
  for (const change of options.changes) {
    if ('owner' in change) review.owner(change.owner);
    else if ('answer' in change) {
      const [pattern, text] = split(change.answer, '--answer');
      const matches = intent.questions?.filter(q => glob(pattern).test(q.id)) ?? [];
      if (!matches.length) throw new Error('No question ID matches ' + pattern + '.');
      for (const q of matches) review.answer(q, text);
    } else {
      const matches = intent.claims.filter(c => glob(change.pattern).test(c.id));
      if (!matches.length) throw new Error('No claim ID matches ' + change.pattern + '.');
      for (const c of parentFirst(matches)) review.decide(c, change.decision);
    }
  }
  if (options.acceptAll) {
    const candidates = intent.claims.filter(c => c.decision === 'proposed' &&
      (c.confidence ?? 0) >= (options.minConfidence ?? (c.kind === 'decoupling' ? 0.5 : 0)));
    const conflicts = new Set(intent.questions?.filter(q => q.id.startsWith('conflict-') &&
      q.affects.filter(id => intent.claims.some(c => c.id === id && (c.decision === 'proposed' || c.decision === 'accepted'))).length > 1)
      .flatMap(q => q.affects));
    for (const c of parentFirst(candidates)) {
      if (conflicts.has(c.id)) { warn(c.id + ' has conflicting alternatives. Choose a claim explicitly.'); continue; }
      try { review.decide(c, 'accepted'); }
      catch (error) { warn(c.id + ' ' + (error as Error).message); }
    }
  }
  return intent;
}

export function parentFirst(claims: Claim[]) {
  const byId = new Map(claims.map(c => [c.id, c])), seen = new Set<string>(), sorted: Claim[] = [];
  const visit = (c: Claim) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    const parent = c.kind === 'group' && c.parent ? byId.get(c.parent) : undefined;
    if (parent) visit(parent);
    sorted.push(c);
  };
  for (const claim of claims) visit(claim);
  return sorted;
}
