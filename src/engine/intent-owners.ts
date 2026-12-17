import type { CircuitPart } from './circuit.ts';
import { capacitor, connected, connector, ground, inductor, isChip, kind, padTerminal, pins, resistor,
  sameSheet, schematicDistance, sharedWire, switching } from './intent-circuit.ts';
import type { Graph, Pin } from './intent-circuit.ts';
import type { Terminal } from './intent.ts';
import { isSupply } from './nets.ts';

const input = /^(?:V?IN(?:PUT)?|VI)\d*$/i;
const output = /^(?:V?OUT(?:PUT)?|VO|VREG)\d*$/i;
const regulator = (part: CircuitPart) => part.symbols.some(s => /^Regulator_/i.test(s.library)) ||
  part.pads.some(p => p.type === 'power_in' && input.test(p.name ?? '')) &&
  part.pads.some(p => p.type === 'power_out' && output.test(p.name ?? ''));

function powerRole({ part, pad }: Pin) {
  const name = pad.name ?? '';
  if (regulator(part)) {
    const passive = !pad.type || pad.type === 'passive' || pad.type === 'unspecified';
    if (input.test(name) && (passive || pad.type === 'power_in' || pad.type === 'input')) return 'regulator input';
    if (output.test(name) && (passive || pad.type === 'power_out' || pad.type === 'output')) return 'regulator output';
  }
  if (pad.type === 'power_out' && /^V(?:CAP|CORE)\d*$/i.test(name)) return 'internal regulator output';
  if (pad.type === 'power_in') return 'power input';
  if (pad.type === 'input' && /^(?:[AD]?VREF)[+]?$/i.test(name)) return 'voltage reference input';
}

function smallResistor(part: CircuitPart) {
  if (!resistor(part)) return false;
  const value = part.value.trim();
  const embedded = /^(\d*)r(\d+)$/i.exec(value);
  const plain = /^(\d+(?:[.,]\d+)?)\s*(?:r|ohms?|Ω)?$/i.exec(value);
  const ohms = embedded ? Number(embedded[1] + '.' + embedded[2]) : Number(plain?.[1].replace(',', '.'));
  return ohms <= 100;
}

const series = (part: CircuitPart) => part.pads.length === 2 &&
  (kind(part, /^FB\d/i, /:Ferrite(?:Bead)?(?:_|$)/i) || inductor(part) || smallResistor(part));

function seriesEnds(g: Graph, start: Pin) {
  const next = ({ part, pad }: Pin) => {
    if (!series(part)) return;
    const other = part.pads.find(p => p !== pad);
    if (other && connected(other.net) && other.net !== pad.net && !ground(g, other)) return { part, pad: other };
  };
  const first = next(start);
  if (!first) return;
  const queue = [{ far: first, evidence: [first], local: true }];
  const seen = new Set<string>();
  let fallback;
  for (const { far, evidence, local } of queue) {
    const key = JSON.stringify([far.pad.net, far.pad.wire, local]);
    if (far.pad.net === start.pad.net || seen.has(key)) continue;
    seen.add(key);
    const on = pins(g, far.pad.net), sw = g.rail.get(far.pad.net) === 'switching';
    const ends = on.filter(p => sw ? regulator(p.part) && switching(p.pad.name) :
      isChip(p.part) && !!powerRole(p) || connector(p.part) && isSupply(p.pad.name ?? ''));
    const end = ends.find(p => sharedWire(g, far.pad, p.pad));
    if (local && end) return { evidence: [...evidence, end], local: true };
    if (!fallback && !sw && ends.length) fallback = { evidence: [...evidence, ends[0]], local: false };
    if (sw) continue;
    for (const pin of on) {
      const other = next(pin);
      if (other)
        queue.push({ far: other, evidence: [...evidence, pin, other], local: local && sharedWire(g, far.pad, pin.pad) });
    }
  }
  return fallback;
}

type Candidate = Pin & { target?: Terminal; rank: number; distance: number; reason: string; via: Pin[] };
const sameDistance = (a: number, b: number) => a === b || Math.abs(a - b) < 0.01;
const byEvidence = (a: Candidate, b: Candidate) => b.rank - a.rank || a.distance - b.distance;
const slot = (p: Pin) => JSON.stringify([p.part.id, p.pad.num]);

export function suggestOwners(g: Graph, allowed: (cap: Terminal, owner: Terminal, net: string) => boolean) {
  const byNet = new Map<string, Candidate[]>();
  const proposals = g.parts.filter(capacitor).flatMap(part => {
    const pad = part.pads.find(p => connected(p.net) && !ground(g, p) && g.rail.get(p.net) !== 'switching');
    if (!pad || !part.pads.some(p => ground(g, p))) return [];
    const supply = g.rail.get(pad.net) === 'supply';
    const cap = { part, pad }, terminal = padTerminal(part, pad);
    if (!byNet.has(pad.net)) byNet.set(pad.net, pins(g, pad.net).flatMap((pin): Candidate[] => {
      const role = isChip(pin.part) || regulator(pin.part) ? powerRole(pin) : undefined;
      // The first series pad is the one the capacitor can actually be routed to.
      const path = seriesEnds(g, pin);
      const loose = supply && isChip(pin.part) &&
        (!pin.pad.type || ['passive', 'unspecified'].includes(pin.pad.type));
      if (!role && !path && !loose) return [];
      return [{ ...pin, rank: role ? 4 : path?.local ? 3 : 0, target: padTerminal(pin.part, pin.pad),
        reason: role ? 'Shared schematic wire with a ' + role : path ? 'Supply path through ' + pin.part.ref : '',
        via: path?.evidence ?? [], distance: Infinity }];
    }));
    const to = byNet.get(pad.net)!;
    if (!to.length && !supply) return [];
    const accepts = (target: Terminal) => !terminal || allowed(terminal, target, pad.net);
    const used = new Set<string>(), ranked: Candidate[] = [];
    for (const candidate of to) {
      const { part, pad: pin } = candidate;
      if (used.has(slot(candidate))) continue;
      const matches = part.pads.filter(p => p.num === pin.num);
      const equivalent: Terminal = { partId: part.id, pad: pin.num, equivalent: true };
      const repeated = !!pin.num && matches.length > 1 && matches.every(p => p.net === pin.net);
      if (repeated && !accepts(equivalent)) continue;
      const canGroup = repeated && matches.every(p => {
        const t = padTerminal(part, p);
        return !t || accepts(t);
      });
      const target = canGroup ? equivalent : candidate.target;
      if (target && !accepts(target)) continue;
      if (canGroup) used.add(slot(candidate));
      const distance = schematicDistance(cap, candidate);
      const local = sharedWire(g, pad, pin);
      const rank = local && candidate.rank ? candidate.rank : sameSheet(cap, candidate) ? 1 : 0;
      const reason = rank >= 3 || candidate.via.length ? candidate.reason :
        Number.isFinite(distance) ? 'Same sheet and schematic symbol distance' : rank ? 'Same schematic sheet' : 'Same supply net';
      ranked.push({ ...candidate, target, rank, reason, distance });
    }
    ranked.sort(byEvidence);
    return [{ cap, terminal, ranked, first: ranked.find(p => p.target) }];
  });
  const assigned = new Map<string, number>();
  const load = (p: Candidate) => assigned.get(slot(p)) ?? 0;
  return proposals.sort((a, b) => (b.first?.rank ?? -1) - (a.first?.rank ?? -1) ||
    Number(b.ranked.length === 1) - Number(a.ranked.length === 1)).map(({ cap, terminal, ranked, first }) => {
    const candidates = first ? ranked.filter(p => p.rank > first.rank || p.rank === first.rank &&
      (first.rank >= 3 || sameDistance(first.distance, p.distance))) : ranked;
    const ties = candidates.filter(p => p.target && p.rank === first?.rank && sameDistance(p.distance, first.distance));
    const best = ties.reduce<Candidate | undefined>((a, b) => !a || load(b) < load(a) ? b : a, first);
    if (best && terminal) assigned.set(slot(best), load(best) + 1);
    const confidence = !best || candidates.length > 1 ? 0.35 : best.rank === 4 ? 0.96 : best.rank === 3 ? 0.88 : 0.44;
    return { cap, terminal, best, candidates, confidence };
  });
}
