import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import type { Circuit, CircuitPart } from '../src/engine/circuit.ts';
import type { Claim, Intent } from '../src/engine/intent.ts';
import { byId } from '../src/engine/propose-intent.ts';
import { parentFirst, reviewer } from '../src/engine/review-intent.ts';
import { printable } from './intent-analyze.ts';
import { canonicalDigest } from './routing.ts';

export { applyReview, mergeReview, recheckReview } from '../src/engine/review-intent.ts';
export type { ReviewOptions } from '../src/engine/review-intent.ts';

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
      } else if (action === 'd' || action === 'defer') review.deferQuestion(q);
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
