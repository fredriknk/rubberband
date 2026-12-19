import { prepareBoard } from '../engine/board.ts';
import type { Circuit } from '../engine/circuit.ts';
import { compileIntent, formatIntentDiagnostic, intentErrors } from '../engine/compile-intent.ts';
import type { Claim, Intent, Terminal } from '../engine/intent.ts';
import { byId, circuitStamp, emptyIntent } from '../engine/propose-intent.ts';
import { changedSources, matchesFacts, mergeReview, reviewer } from '../engine/review-intent.ts';
import type { Board, Pad } from '../engine/types.ts';

export interface IntentReview {
  circuit: Circuit;
  intent: Intent;
  grouping: boolean;
}

const position = ({ x, y }: { x: number; y: number }) => [x, y];
const padFacts = (p: Pad) => JSON.stringify([p.num, p.net, p.x, p.y, p.w, p.h]);
const boxFacts = ({ x0, y0, x1, y1 }: Board['parts'][number]['body']) => [x0, y0, x1, y1];
const connectorFacts = (c: Board['parts'][number]['connector']) => c && [...position(c.facing), c.front, c.overhang];

function checkBoard(board: Board, circuit: Circuit) {
  const mismatch = (detail: string): never => {
    throw new Error(detail + ' Export the board and circuit files together.');
  };
  const parts = new Map(circuit.parts.map(p => [p.id, p]));
  if (parts.size !== circuit.parts.length) mismatch('The circuit contains duplicate footprint UUIDs.');
  for (const p of board.parts) {
    const q = parts.get(p.id) ?? mismatch(p.ref + ' is on the board but has no matching footprint UUID in the circuit.');
    parts.delete(p.id);
    if (p.ref !== q.ref || p.value !== q.value || p.side !== q.side || !!p.locked !== q.locked || p.footprint !== q.footprint ||
        JSON.stringify([boxFacts(p.body), connectorFacts(p.connector)]) !== JSON.stringify([boxFacts(q.body), connectorFacts(q.connector)]))
      mismatch(p.ref + ' has different footprint facts in the board and circuit files.');
    const pads = new Map<string, Pad[]>();
    for (const pad of q.pads) {
      const key = padFacts(pad), bucket = pads.get(key) ?? [];
      bucket.push(pad);
      pads.set(key, bucket);
    }
    for (const pad of [...p.pads].sort((a, b) => Number(!!b.id) - Number(!!a.id))) {
      const bucket = pads.get(padFacts(pad)) ?? [];
      let i = pad.id ? bucket.findIndex(d => d.id === pad.id) : 0;
      if (i < 0) i = bucket.findIndex(d => !d.id);
      if (!bucket[i]) mismatch(p.ref + (pad.num ? '.' + pad.num : '') + ' has a different pad identity, net or geometry in the board and circuit files.');
      bucket.splice(i, 1);
    }
    if (p.pads.length !== q.pads.length) mismatch(p.ref + ' has a different number of pads in the board and circuit files.');
  }
  if (parts.size) mismatch(parts.values().next().value!.ref + ' is in the circuit but missing from the board.');
  const ring = (points: Board['outline']) => points.map(position);
  if (JSON.stringify([ring(board.outline), (board.holes ?? []).map(ring)]) !==
      JSON.stringify([ring(circuit.board.outline), circuit.board.holes.map(ring)]))
    mismatch('The board outline or cutouts differ from the circuit.');
  if ((board.layers ?? 2) !== circuit.board.copperLayers.length ||
      (board.edgeClearance ?? 0) !== circuit.board.edgeClearance ||
      board.rules && (['track', 'clearance', 'via'] as const).some(k => board.rules![k] !== circuit.board.rules[k]))
    mismatch('The board layers or routing rules differ from the circuit.');
}

export const hasDecisions = (intent: Intent) => intent.claims.some(c => c.decision !== 'proposed') ||
  !!intent.questions?.some(q => q.decision !== 'open');

export function decisionSnapshot(intent?: Intent) {
  if (!intent || !hasDecisions(intent)) return '';
  return JSON.stringify([intent.circuit.digest, intent.claims.filter(c => c.decision !== 'proposed').sort(byId),
    intent.questions?.filter(q => q.decision !== 'open').sort(byId) ?? []]);
}

export function importReview(board: Board, circuit: Circuit, input: Intent, previous?: IntentReview) {
  checkBoard(board, circuit);
  let intent: Intent, notice = '';
  const reviewed = hasDecisions(input), saved = reviewed ? input : previous?.intent;
  if (!reviewed) intent = mergeReview(input, circuit, saved);
  else if (!matchesFacts(input, circuit)) intent = mergeReview(emptyIntent(circuit), circuit, input);
  else intent = { ...input, circuit: circuitStamp(circuit) };
  if (saved && !matchesFacts(saved, circuit))
    notice = 'Circuit facts changed. Earlier decisions were rechecked. Review the deferred items and analyze again for current suggestions.' +
      changedSources(saved, circuit);
  else if (saved && saved.circuit.digest !== circuit.digest)
    notice = 'The circuit files changed and the reviewed facts still match.' + changedSources(saved, circuit);
  return { review: { circuit, intent, grouping: previous?.grouping ?? false }, notice };
}

export function prepareLayout(board: Board, rules: unknown, review?: IntentReview) {
  let source = board;
  if (review) {
    const intent = compileIntent({ ...board, constraints: rules }, review.circuit, review.intent, { grouping: review.grouping });
    const errors = intentErrors(intent);
    if (errors.length) throw new Error(errors.map(formatIntentDiagnostic).join('\n'));
    source = { ...board, constraints: rules, intent };
  }
  return prepareBoard(source, rules, rules !== board.constraints);
}

export function changeReview(review: IntentReview, change: (actions: ReturnType<typeof reviewer>, intent: Intent) => void): IntentReview {
  const intent = structuredClone(review.intent);
  change(reviewer(intent, review.circuit), intent);
  return JSON.stringify(intent) === JSON.stringify(review.intent) ? review : { ...review, intent };
}

export function setOwner(review: IntentReview, claim: Claim, target: Terminal) {
  if (claim.kind !== 'decoupling') throw new Error('Choose a decoupling claim.');
  let id = claim.id;
  const next = changeReview(review, actions => { id = actions.assignOwner(claim.capacitor, target, claim.net, claim.id); });
  return { review: next, id };
}
