import type { Circuit, CircuitPad, CircuitPart } from './circuit.ts';
import type { Evidence, Terminal } from './intent.ts';
import { isGround, isSupply } from './nets.ts';

export const byId = <T extends { id: string }>(a: T, b: T) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const key = (...fields: unknown[]) => JSON.stringify(fields);

export type Pin = { part: CircuitPart; pad: CircuitPad };
export const isChip = (p: CircuitPart) => /^(?:U|IC)\d/i.test(p.ref) || p.symbols.some(s => /^(?:MCU_|Device:U$|Regulator_)/i.test(s.library));
export const kind = (p: CircuitPart, ref: RegExp, library: RegExp) => ref.test(p.ref) || p.symbols.some(s => library.test(s.library));
export const capacitor = (p: CircuitPart) => p.pads.length === 2 && kind(p, /^C\d/i, /:C(?:_|$)/i);
export const crystal = (p: CircuitPart) => kind(p, /^Y\d/i, /:Crystal(?:_|$)/i) || /^X\d/i.test(p.ref) && /xtal|crystal|resonator/i.test(p.value);
export const resistor = (p: CircuitPart) => p.pads.length === 2 && kind(p, /^R\d/i, /:R(?:_|$)/i);
export const inductor = (p: CircuitPart) => p.pads.length === 2 && kind(p, /^L\d/i, /:L(?:_|$)/i);
export const diode = (p: CircuitPart) => p.pads.length === 2 && kind(p, /^D\d/i, /:D(?:_|$)/i);
export const connector = (p: CircuitPart) => !!p.connector || /^(?:J|P|CN|USB)\d/i.test(p.ref) || p.symbols.some(s => /^Connector/i.test(s.library));
export const switching = (s = '') => /(?:^|[^\w]|_)(?:SW|SWITCH|LX|PHASE)(?=$|[^\w]|_)/i.test(s);
export const namedPin = (p: CircuitPad) => p.type === 'power_in' || p.type === 'power_out';
export const connected = (s: string) => !!s && !s.startsWith('unconnected-');
export const pinsOn = (part: CircuitPart) => [...part.pads].sort((a, b) => key(a.num, a.id, a.net).localeCompare(key(b.num, b.id, b.net)));

export function indexCircuit(c: Circuit) {
  const parts = [...c.parts].sort(byId), byNet = new Map<string, Pin[]>(), byWire = new Map(c.wires.map(w => [w.id, w]));
  for (const part of parts) for (const pad of pinsOn(part)) if (connected(pad.net)) {
    const on = byNet.get(pad.net);
    if (on) on.push({ part, pad });
    else byNet.set(pad.net, [{ part, pad }]);
  }
  const rail = new Map<string, 'supply' | 'ground' | 'switching'>();
  for (const net of c.nets) {
    const pins = byNet.get(net.name) ?? [];
    const power = pins.filter(p => namedPin(p.pad));
    if (isGround(net.name) || power.length && power.every(p => isGround(p.pad.name ?? ''))) rail.set(net.name, 'ground');
    else if (switching(net.name) && pins.some(p => inductor(p.part)) || pins.some(p => isChip(p.part) && switching(p.pad.name)))
      rail.set(net.name, 'switching');
    else if (isSupply(net.name) || power.length || pins.some(p => p.pad.wire && byWire.get(p.pad.wire)?.labels.some(l => l.kind === 'power')))
      rail.set(net.name, 'supply');
  }
  return { parts, byNet, byWire, rail };
}

export function padTerminal(part: CircuitPart, pad: CircuitPad): Terminal | undefined {
  const repeated = part.pads.some(q => q !== pad && q.num === pad.num);
  if (!pad.num || repeated && !pad.id) return;
  return { partId: part.id, pad: pad.num, ...(repeated && pad.id ? { padId: pad.id } : {}) };
}

export function pinEvidence({ part, pad }: Pin): Evidence {
  const instance = symbolFor(part, pad)?.sheet ?? part.sheet;
  return { source: pad.wire || instance ? 'schematic' : 'board', partId: part.id, net: pad.net,
    ...(instance ? { instance } : {}), ...(pad.wire ? { wire: pad.wire } : {}), ...(pad.type ? { reason: 'Pin type ' + pad.type } : {}) };
}

function symbolFor(p: CircuitPart, pad: CircuitPad) {
  return p.symbols.find(s => s.unit === pad.unit) ?? (p.symbols.length === 1 ? p.symbols[0] : undefined);
}

export function schematicDistance(a: Pin, b: Pin): number {
  const x = symbolFor(a.part, a.pad), y = symbolFor(b.part, b.pad);
  return x && x.sheet === y?.sheet ? Math.hypot(x.at.x - y.at.x, x.at.y - y.at.y) : Infinity;
}

export type Graph = ReturnType<typeof indexCircuit>;
export const pins = (g: Graph, net: string) => g.byNet.get(net) ?? [];
export const ground = (g: Graph, p: CircuitPad) => g.rail.get(p.net) === 'ground';
export const sharedWire = (g: Graph, a: CircuitPad, b: CircuitPad) => !!a.wire && a.wire === b.wire && g.byWire.get(a.wire)?.nets.length === 1;
export const sameSheet = (a: Pin, b: Pin) => {
  const sheet = symbolFor(a.part, a.pad)?.sheet ?? a.part.sheet;
  return !!sheet && sheet === (symbolFor(b.part, b.pad)?.sheet ?? b.part.sheet);
};
