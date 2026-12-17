import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import type { Circuit, CircuitPart } from '../src/engine/circuit.ts';
import { glob } from '../src/engine/constraint-schema.ts';
import type { Claim, DecouplingClaim, Intent, Question } from '../src/engine/intent.ts';
import { byId, circuitStamp, padTerminal, proposalId, refreshLabel, relationship, stableId, subject } from '../src/engine/propose-intent.ts';
import { checkClaims, checkedIntent, circuitBoard, printable } from './intent-analyze.ts';
import { canonicalDigest } from './routing.ts';

const decided = (c: Claim) => c.decision !== 'proposed';

export function recheckReview(previous: Intent, circuit: Circuit): Intent {
  const claims = previous.claims.filter(decided).map(c => ({ ...c }));
  if (previous.circuit.facts !== circuit.facts) {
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

export function mergeReview(proposal: Intent, circuit: Circuit, previous?: Intent, proposalsOnly = false): Intent {
  if (proposal.circuit.facts ? proposal.circuit.facts !== circuit.facts : proposal.circuit.digest !== circuit.digest)
    throw new Error('The proposals are stale. Analyze the current circuit before reviewing.');
  const saved = previous ? recheckReview(previous, circuit) : undefined;
  const memory = saved?.claims ?? [], claims: Claim[] = proposalsOnly ? [] : [...memory];
  const pairs = new Map(memory.map(c => [relationship(c), c]));
  const selected = new Map(memory.filter(c => c.decision === 'accepted').map(c => [subject(c), c]));
  const remap = new Map<string, string>();
  const used = new Set(memory.map(c => c.id));
  for (const original of proposal.claims) {
    const old = pairs.get(relationship(original)) ?? selected.get(subject(original));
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

function ownerClaim(input: string, circuit: Circuit): DecouplingClaim {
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
  const claim: DecouplingClaim = { id: '', kind: 'decoupling', decision: 'accepted',
    capacitor: cap.terminal, target: target.terminal, net: target.net, evidence: [] };
  claim.id = proposalId(claim);
  return claim;
}

export function reviewer(intent: Intent, circuit: Circuit) {
  const board = circuitBoard(circuit), parts = new Map(circuit.parts.map(p => [p.id, p]));
  const answer = (q: Question, text: string) => { q.answer = text; q.decision = 'answered'; };
  const save = (claim: Claim, decision: Claim['decision'], reason: string, original?: Claim, replaceOwner = false) => {
    const c = refreshLabel({ ...claim, decision, evidence: [...claim.evidence, { source: 'designer', reason }] }, parts);
    const removed = new Set(intent.claims.filter(p => p.id === original?.id || relationship(p) === relationship(c) ||
      (replaceOwner && p.decision === 'accepted' || decision === 'accepted' && c.kind === 'decoupling' && p.decision === 'proposed') &&
      subject(p) === subject(c)).map(p => p.id));
    const claims = [...intent.claims.filter(p => !removed.has(p.id)), c];
    checkedIntent({ ...intent, claims });
    if (decision === 'accepted' || decision === 'rejected') {
      if (decision === 'accepted') {
        const conflicts = new Set(intent.questions?.filter(q => q.id.startsWith('conflict-') &&
          (q.affects.includes(c.id) || q.affects.some(id => removed.has(id)))).flatMap(q => q.affects));
        const conflict = claims.find(p => p !== c && p.decision === 'accepted' && conflicts.has(p.id));
        if (conflict) throw new Error('Conflicts with accepted claim ' + conflict.id + '. Defer or reject that claim first.');
      }
      const diagnostics = checkClaims(circuit, claims, board);
      const errors = diagnostics.filter(d => d.severity === 'error' || d.claim === c.id &&
        (d.code === 'unchecked' || decision === 'rejected' && d.severity === 'info'));
      if (errors.length) throw new Error(errors.map(d => d.message).join(' '));
    }
    intent.claims = claims;
    for (const q of intent.questions ?? []) {
      q.affects = [...new Set(q.affects.map(id => removed.has(id) ? c.id : id))];
      if (decision === 'accepted' && q.decision === 'open' && q.id.startsWith('owner-') && q.affects.includes(c.id)) answer(q, c.label ?? c.id);
    }
  };
  const setDecision = (claim: Claim, decision: Claim['decision']) => {
    if (claim.decision === decision) return;
    save(claim, decision, 'Decision recorded in terminal review.', claim);
  };
  const owner = (value: string) => {
    const c = ownerClaim(value, circuit);
    const current = intent.claims.find(p => relationship(p) === relationship(c));
    if (current?.decision === 'accepted') return;
    save(current ?? c, 'accepted', 'Supply pin assigned by the designer.', current, true);
  };
  const edit = (original: Claim, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Enter a complete claim as JSON.');
    const c = checkedIntent({ ...intent, claims: [{ ...raw, id: original.id, decision: 'proposed' }] }).claims[0];
    save(c, 'accepted', 'Claim edited by the designer.', original);
  };
  return { decide: setDecision, owner, answer, edit };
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

function parentFirst(claims: Claim[]) {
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

function reviewSection(c: Claim, parts: Map<string, CircuitPart>) {
  const id = c.kind === 'decoupling' ? c.target.partId : c.kind === 'group' ? c.anchor : undefined;
  return id ? (parts.get(id)?.ref ?? id) + ' [' + id + ']' : c.kind;
}

export async function interactiveReview(intent: Intent, circuit: Circuit) {
  const review = reviewer(intent, circuit), parts = new Map(circuit.parts.map(p => [p.id, p]));
  const rl = createInterface({ input: stdin, output: stdout, terminal: !!stdout.isTTY });
  const lines = rl[Symbol.asyncIterator]();
  const print = (s: string) => console.log(printable(s));
  const ask = async (s: string) => {
    stdout.write(s);
    const reply = await lines.next();
    return reply.done ? undefined : reply.value.trim();
  };
  try {
    let section = '';
    const claims = intent.claims.filter(c => c.decision === 'proposed' || c.decision === 'deferred');
    for (const c of parentFirst(claims.sort((a, b) => reviewSection(a, parts).localeCompare(reviewSection(b, parts)) || byId(a, b)))) {
      const heading = reviewSection(c, parts);
      if (heading !== section) { console.log(); print(heading); section = heading; }
      print(c.id + '  ' + c.label + '  ' + (c.confidence === undefined ? 'confidence unknown' : Math.round(c.confidence * 100) + '% confidence'));
      for (const e of c.evidence) print('  ' + [e.source, e.partId && (parts.get(e.partId)?.ref ?? e.partId), e.instance, e.wire, e.net, e.reason].filter(Boolean).join(' · '));
      if (c.note) print('  ' + c.note);
      for (;;) {
        const action = await ask('[a]ccept [e]dit [r]eject [d]efer [s]kip > ');
        if (action === undefined) return;
        if (['s', '', 'skip'].includes(action)) break;
        try {
          if (action === 'e' || action === 'edit') {
            print(JSON.stringify(c));
            const line = await ask('Edited claim as JSON > ');
            if (line === undefined) return;
            review.edit(c, JSON.parse(line));
          } else if (['a', 'accept', 'r', 'reject', 'd', 'defer'].includes(action)) {
            review.decide(c, action[0] === 'a' ? 'accepted' : action[0] === 'r' ? 'rejected' : 'deferred');
          } else continue;
          break;
        } catch (error) { print((error as Error).message); }
      }
    }
    for (const q of intent.questions ?? []) {
      if (q.decision === 'answered') continue;
      console.log();
      print(q.id + '  ' + q.text);
      if (q.suggestion) print('  ' + q.suggestion);
      print('  ' + q.consequence);
      const action = await ask('[a]nswer [d]efer [s]kip > ');
      if (action === undefined) return;
      if (action === 'a' || action === 'answer') {
        const text = await ask('Answer > ');
        if (text === undefined) return;
        if (text) review.answer(q, text);
      } else if (action === 'd' || action === 'defer') q.decision = 'deferred';
    }
  } finally { rl.close(); }
}

export function reviewDiff(previous: Intent | undefined, current: Intent) {
  const rows = (d?: Intent) => [...d?.claims ?? [], ...d?.questions ?? []];
  const old = new Map(rows(previous).map(r => [r.id, r])), next = new Set(rows(current).map(r => r.id));
  const diff: string[] = [];
  for (const r of rows(current)) {
    const p = old.get(r.id);
    if (!p) diff.push('+ ' + r.id + ' ' + r.decision);
    else if (canonicalDigest(r) !== canonicalDigest(p)) diff.push('~ ' + r.id + ' ' + p.decision + ' → ' + r.decision);
  }
  for (const [id, r] of old) if (!next.has(id)) diff.push('- ' + id + ' ' + r.decision);
  return [...diff.slice(0, 12), ...(diff.length > 12 ? ['… ' + (diff.length - 12) + ' more changes.'] : []),
    ...(!diff.length ? ['No decision changes.'] : [])].map(printable);
}
