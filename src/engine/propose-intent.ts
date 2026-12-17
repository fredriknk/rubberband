import type { Circuit, CircuitPad, CircuitPart } from './circuit.ts';
import { INTENT_FORMAT, INTENT_VERSION } from './intent.ts';
import type { Claim, DecouplingClaim, Evidence, GroupClaim, Intent, InterfaceClaim, Question, Terminal } from './intent.ts';
import { isGround, isSupply } from './nets.ts';

export const byId = <T extends { id: string }>(a: T, b: T) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const key = (...fields: unknown[]) => JSON.stringify(fields);
const terminalKey = (t: Terminal) => key(t.partId, t.pad, t.padId ?? null, !!t.equivalent);
const ends = (a: string, b: string) => [a, b].sort();
const endpoint = (t: { partId: string; pad?: string; padId?: string }) => key(t.partId, t.pad ?? null, t.padId ?? null);
const ownership = (cap: Terminal, target: Terminal, net: string) => key('decoupling', terminalKey(cap), terminalKey(target), net);

export function subject(c: Claim): string {
  switch (c.kind) {
    case 'decoupling': return key(c.kind, c.capacitor.partId);
    case 'group': return key(c.kind, c.anchor ?? (c.role === 'repeated-sheet' ? c.evidence.find(e => e.instance)?.instance : undefined)
      ?? [...c.members].sort());
    case 'relationship': return key(c.kind, c.purpose.toLowerCase(), ends(endpoint(c.a), endpoint(c.b)));
    case 'power': return key(c.kind, c.net);
    case 'interface': return key(c.kind, c.paths.map(p => ends(p.from.partId, p.to.partId)).map(pair => key(pair)).sort(),
      c.paths.map(p => ends(p.nets[0], p.nets.at(-1)!)).map(pair => key(pair)).sort());
    case 'access': return key(c.kind, c.partId, c.purpose);
    case 'isolation': return key(c.kind, c.purpose, [...c.nets].sort());
  }
}

// A rejection applies to the exact relationship. An acceptance can supersede other relationships for its subject.
export function relationship(c: Claim): string {
  const s = subject(c);
  switch (c.kind) {
    case 'decoupling': return ownership(c.capacitor, c.target, c.net);
    case 'group': return key(c.kind, [...c.members].sort());
    case 'relationship': return key(s, c.relation, ends(endpoint(c.a), endpoint(c.b)));
    case 'power': return key(s, c.purpose);
    case 'interface': return key(s, c.type, c.paths.map(p => {
      const from = terminalKey(p.from), to = terminalKey(p.to);
      return from < to ? key(p.polarity, from, p.nets, p.through ?? [], to)
        : key(p.polarity, to, [...p.nets].reverse(), [...p.through ?? []].reverse(), from);
    }).sort());
    case 'access': return key(s, c.entry, c.direction?.x, c.direction?.y, [...c.edges ?? []].sort());
    case 'isolation': return key(s, [...c.from ?? []].sort());
  }
}

export function stableId(prefix: string, value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < value.length; i++) hash = BigInt.asUintN(64, (hash ^ BigInt(value.charCodeAt(i))) * 0x100000001b3n);
  return prefix + '-' + hash.toString(36);
}

export const proposalId = (c: Claim) => stableId(c.kind, relationship(c));
export const circuitStamp = ({ name, digest, facts, sources }: Circuit): Intent['circuit'] => ({ name, digest, facts, sources });
export const emptyIntent = (c: Circuit): Intent =>
  ({ format: INTENT_FORMAT, version: INTENT_VERSION, circuit: circuitStamp(c), claims: [] });

type Pin = { part: CircuitPart; pad: CircuitPad };
export const isChip = (p: CircuitPart) => /^(?:U|IC)\d/i.test(p.ref) || p.symbols.some(s => /^(?:MCU_|Device:U$|Regulator_Switching:)/i.test(s.library));
const kind = (p: CircuitPart, ref: RegExp, library: RegExp) => ref.test(p.ref) || p.symbols.some(s => library.test(s.library));
const capacitor = (p: CircuitPart) => p.pads.length === 2 && kind(p, /^C\d/i, /:C(?:_|$)/i);
const crystal = (p: CircuitPart) => kind(p, /^Y\d/i, /:Crystal(?:_|$)/i) || /^X\d/i.test(p.ref) && /xtal|crystal|resonator/i.test(p.value);
const resistor = (p: CircuitPart) => p.pads.length === 2 && kind(p, /^R\d/i, /:R(?:_|$)/i);
const inductor = (p: CircuitPart) => p.pads.length === 2 && kind(p, /^L\d/i, /:L(?:_|$)/i);
const diode = (p: CircuitPart) => p.pads.length === 2 && kind(p, /^D\d/i, /:D(?:_|$)/i);
const connector = (p: CircuitPart) => !!p.connector || /^(?:J|P|CN|USB)\d/i.test(p.ref) || p.symbols.some(s => /^Connector/i.test(s.library));
const switching = (s = '') => /(?:^|[^\w]|_)(?:SW|SWITCH|LX|PHASE)(?=$|[^\w]|_)/i.test(s);
const namedPin = (p: CircuitPad) => p.type === 'power_in' || p.type === 'power_out';
const connected = (s: string) => !!s && !s.startsWith('unconnected-');
const pinsOn = (part: CircuitPart) => [...part.pads].sort((a, b) => key(a.num, a.id, a.net).localeCompare(key(b.num, b.id, b.net)));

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

export function terminalLabel(parts: ReadonlyMap<string, CircuitPart>, t: { partId: string; pad?: string; padId?: string }): string {
  const part = parts.get(t.partId);
  const ref = part?.ref ?? t.partId;
  return ref + (t.pad === undefined ? '' : '.' + t.pad) + (t.padId ? '@' + t.padId : '');
}

export function refreshLabel(c: Claim, parts: ReadonlyMap<string, CircuitPart>): Claim {
  const part = (partId: string) => terminalLabel(parts, { partId });
  const pin = (t: Parameters<typeof terminalLabel>[1]) => terminalLabel(parts, t);
  const label = c.kind === 'decoupling' ? pin(c.capacitor) + ' → ' + pin(c.target)
    : c.kind === 'relationship' ? pin(c.a) + ' ' + c.relation + ' ' + pin(c.b) + ' (' + c.purpose + ')'
    : c.kind === 'group' ? c.name + ' (' + c.members.map(part).join(', ') + ')'
    : c.kind === 'interface' ? c.name + ' (' + c.paths.map(p => pin(p.from) + ' → ' + pin(p.to)).join(', ') + ')'
    : c.kind === 'access' ? part(c.partId) + ' ' + c.entry + ' entry'
    : c.kind === 'power' ? c.net + ' ' + c.purpose : c.nets.join(', ') + ' isolation';
  return { ...c, label };
}

function pinEvidence({ part, pad }: Pin): Evidence {
  const instance = symbolFor(part, pad)?.sheet ?? part.sheet;
  return { source: pad.wire || instance ? 'schematic' : 'board', partId: part.id, net: pad.net,
    ...(instance ? { instance } : {}), ...(pad.wire ? { wire: pad.wire } : {}), ...(pad.type ? { reason: 'Pin type ' + pad.type } : {}) };
}

function symbolFor(p: CircuitPart, pad: CircuitPad) {
  return p.symbols.find(s => s.unit === pad.unit) ?? (p.symbols.length === 1 ? p.symbols[0] : undefined);
}

function schematicDistance(a: Pin, b: Pin): number {
  const x = symbolFor(a.part, a.pad), y = symbolFor(b.part, b.pad);
  return x && x.sheet === y?.sheet ? Math.hypot(x.at.x - y.at.x, x.at.y - y.at.y) : Infinity;
}

type Graph = ReturnType<typeof indexCircuit>;
const pins = (g: Graph, net: string) => g.byNet.get(net) ?? [];
const ground = (g: Graph, p: CircuitPad) => g.rail.get(p.net) === 'ground';
const sharedWire = (g: Graph, a: CircuitPad, b: CircuitPad) => !!a.wire && a.wire === b.wire && g.byWire.get(a.wire)?.nets.length === 1;
const sameSheet = (a: Pin, b: Pin) => {
  const sheet = symbolFor(a.part, a.pad)?.sheet ?? a.part.sheet;
  return !!sheet && sheet === (symbolFor(b.part, b.pad)?.sheet ?? b.part.sheet);
};

type Add = <T extends Claim>(claim: Omit<T, 'id' | 'decision'>) => T;
type Ask = (id: string, q: Omit<Question, 'id' | 'decision'>) => void;

function owners(g: Graph, add: Add, ask: Ask, byPart: ReadonlyMap<string, CircuitPart>, rejected: ReadonlySet<string>) {
  for (const part of g.parts.filter(capacitor)) {
    const pad = part.pads.find(p => g.rail.get(p.net) === 'supply');
    if (!pad || !part.pads.some(p => ground(g, p))) continue;
    const cap = { part, pad }, terminal = padTerminal(part, pad);
    const ranked = pins(g, pad.net).filter(t => isChip(t.part) && (!t.pad.type || ['power_in', 'passive', 'unspecified'].includes(t.pad.type))).map(t => ({
      ...t, target: padTerminal(t.part, t.pad),
      rank: t.pad.type === 'power_in' && sharedWire(g, pad, t.pad) ? 2 : sameSheet(cap, t) ? 1 : 0,
      distance: schematicDistance(cap, t),
    })).filter(t => !terminal || !t.target || !rejected.has(ownership(terminal, t.target, pad.net)))
      .sort((a, b) => b.rank - a.rank || a.distance - b.distance);
    const best = ranked.find(t => t.target);
    const equal = best ? ranked.filter(t => t.rank > best.rank ||
      t.rank === best.rank && (t.distance === best.distance || Math.abs(t.distance - best.distance) < 0.01)) : ranked;
    const reason = best?.rank === 2 ? 'Shared schematic wire with a power input' : best?.rank === 1
      ? Number.isFinite(best.distance) ? 'Same sheet and schematic symbol distance' : 'Same schematic sheet' : 'Same supply net';
    let confidence = 0.55;
    if (best?.rank === 1) confidence = Number.isFinite(best.distance) ? 0.75 : 0.63;
    if (best?.rank === 2) confidence = ranked.filter(t => t.rank === 2).length === 1 ? 0.96 : 0.82;
    if (equal.length > 1) confidence = 0.35;
    const claim = terminal && best?.target ? add<DecouplingClaim>({
      kind: 'decoupling', capacitor: terminal, target: best.target, net: pad.net, confidence,
      evidence: [pinEvidence(cap), pinEvidence(best), { source: 'heuristic', net: pad.net, reason }],
    }) : undefined;
    if (!claim || equal.length > 1) ask(stableId('owner', part.id), {
      text: 'Which supply pin does ' + part.ref + '.' + pad.num + ' serve on ' + pad.net + '?',
      affects: claim ? [claim.id] : [pad.net],
      suggestion: equal.length ? 'Review these candidates. ' + equal.map(t => (t.target ? terminalLabel(byPart, t.target) : t.part.ref + '.' + t.pad.num + ' (needs pad UUID)')
        + (g.parts.some(p => p !== t.part && p.ref === t.part.ref) ? ' [' + t.part.id + ']' : '')).join(', ') : 'Check the schematic and the chip supply pins.',
      consequence: 'The capacitor has no confirmed placement target until a supply pin is reviewed.',
    });
  }
}

function stages(g: Graph, add: Add, ask: Ask) {
  for (const part of g.parts.filter(crystal)) {
    const nets = [...new Set(pinsOn(part).map(p => p.net).filter(n => connected(n) && !g.rail.has(n)))];
    if (nets.length !== 2) continue;
    const possible = g.parts.filter(p => isChip(p) && nets.every(n => p.pads.some(q => q.net === n)));
    if (possible.length !== 1) {
      if (possible.length) ask(stableId('oscillator', part.id), { text: 'Which chip uses ' + part.ref + '?', affects: nets,
        suggestion: possible.map(p => p.ref + ' [' + p.id + ']').join(', '), consequence: 'The oscillator has no confirmed placement relationships.' });
      continue;
    }
    for (const net of nets) {
      const targets = pins(g, net).filter(p => p.part === possible[0]);
      const target = targets.length === 1 && padTerminal(targets[0].part, targets[0].pad);
      for (const end of pins(g, net).filter(p => p.part === part || capacitor(p.part) && p.part.pads.some(q => ground(g, q)))) {
        const from = padTerminal(end.part, end.pad);
        if (!from) continue;
        add<Extract<Claim, { kind: 'relationship' }>>({ kind: 'relationship', purpose: end.part === part ? 'crystal' : 'crystal-load', relation: 'near',
          a: from, b: target || { partId: possible[0].id }, confidence: target ? 0.88 : 0.62,
          evidence: [pinEvidence(end), pinEvidence(targets[0])] });
      }
    }
  }
  for (const part of g.parts.filter(inductor)) {
    for (const sw of pinsOn(part).filter(p => g.rail.get(p.net) === 'switching')) {
      const output = part.pads.find(p => p !== sw)!;
      if (!connected(output.net) || output.net === sw.net) continue;
      const regulators = pins(g, sw.net).filter(p => isChip(p.part));
      if (new Set(regulators.map(p => p.part)).size !== 1) continue;
      const owner = regulators[0].part, ends = [regulators[0], { part, pad: sw }, { part, pad: output }];
      const members = new Set([part.id, owner.id]);
      const addPin = (pin: Pin) => { if (!members.has(pin.part.id)) ends.push(pin); members.add(pin.part.id); };
      for (const pin of pins(g, sw.net)) if (diode(pin.part) && pin.part.pads.some(p => p.net !== sw.net && ['supply', 'ground'].includes(g.rail.get(p.net) ?? ''))) addPin(pin);
      const feeds = [{ part, pad: output }, ...pinsOn(owner).filter(p => /^(?:VIN|VBUS|VBAT|VSYS|INPUT)/i.test(p.name ?? p.net)).map(pad => ({ part: owner, pad }))];
      for (const feed of feeds) for (const pin of pins(g, feed.pad.net)) {
        if (!capacitor(pin.part) || !pin.part.pads.some(q => ground(g, q))) continue;
        if (sharedWire(g, feed.pad, pin.pad) || sameSheet(feed, pin) && pins(g, feed.pad.net).every(p => !isChip(p.part) || p.part === owner)) addPin(pin);
      }
      add<GroupClaim>({ kind: 'group', name: 'Switching stage at ' + owner.ref, role: 'regulator', anchor: owner.id, members: [...members].sort(),
        cohesion: 'normal', deformation: 'flexible', confidence: 0.82, evidence: ends.map(pinEvidence) });
    }
  }
}

function pairName(name: string): { base: string; polarity: '+' | '-' } | undefined {
  const usb = /(?:^|[_.-])(?:USB(?:[_.-]*\d+)?[_.-]*)?D[_.-]*([PNM+-])$/i.exec(name);
  if (usb) return { base: (name.slice(0, usb.index) + name.slice(usb.index).replace(/D[_.-]*[PNM+-]$/i, 'D')).toUpperCase(),
    polarity: /[P+]/i.test(usb[1]) ? '+' : '-' };
  const diff = /^(.+?)(?:[_\-.]([PN])|([+-]))$/i.exec(name);
  if (diff) return { base: diff[1].toUpperCase(), polarity: /[P+]/i.test(diff[2] ?? diff[3]) ? '+' : '-' };
}

function interfaces(g: Graph, add: Add) {
  type Path = InterfaceClaim['paths'][number];
  const pathFrom = (net: string) => {
    type Trace = { nets: string[]; through: string[] };
    const queue: Trace[] = [{ nets: [net], through: [] }];
    const result = new Map<string, { t: Terminal; trace: Trace; pin: Pin }[]>();
    const seen = new Set<string>();
    for (let trace = queue.shift(); trace && seen.size < 32; trace = queue.shift()) {
      const last = trace.nets.at(-1)!;
      if (seen.has(last)) continue;
      seen.add(last);
      for (const pin of pins(g, last)) {
        if (resistor(pin.part) && trace.through.length < 4) {
          const next = pin.part.pads.find(p => p.net !== last)?.net;
          if (next && connected(next) && !g.rail.has(next) && !seen.has(next))
            queue.push({ nets: [...trace.nets, next], through: [...trace.through, pin.part.id] });
        } else if (isChip(pin.part) || connector(pin.part)) {
          const t = padTerminal(pin.part, pin.pad);
          if (t) result.set(pin.part.id, [...result.get(pin.part.id) ?? [], { t, trace, pin }]);
        }
      }
    }
    return result;
  };
  const pairs = new Map<string, { '+': Set<string>; '-': Set<string> }>();
  const nominate = (base: string, polarity: '+' | '-', n: string) => {
    const pair = pairs.get(base) ?? { '+': new Set<string>(), '-': new Set<string>() };
    pair[polarity].add(n);
    pairs.set(base, pair);
  };
  for (const net of [...g.byNet.keys()].sort()) {
    if (g.rail.has(net)) continue;
    const split = net.lastIndexOf('/') + 1, name = pairName(net.slice(split));
    if (name) nominate(net.slice(0, split) + name.base, name.polarity, net);
  }
  for (const part of g.parts.filter(connector)) {
    const usbC = ['A6', 'B6', 'A7', 'B7'].every(n => part.pads.some(p => p.num.toUpperCase() === n));
    if (!usbC && !/usb/i.test([part.ref, part.footprint, part.value, ...part.symbols.map(s => s.library)].join(' '))) continue;
    for (const pad of pinsOn(part)) {
      const p = pairName(pad.name ?? '')?.polarity ?? (usbC ? /^[AB]6$/i.test(pad.num) ? '+' : /^[AB]7$/i.test(pad.num) ? '-' : undefined : undefined);
      if (p && connected(pad.net) && !g.rail.has(pad.net)) nominate('USB ' + part.id, p, pad.net);
    }
  }
  for (const [base, signs] of pairs) {
    if (signs['+'].size !== 1 || signs['-'].size !== 1) continue;
    const [plus, minus] = (['+', '-'] as const).map(p => pathFrom([...signs[p]][0]));
    const common = g.parts.filter(p => plus.has(p.id) && minus.has(p.id));
    if (common.length !== 2) continue;
    const [a, b] = common.sort((x, y) => Number(connector(y)) - Number(connector(x)));
    const evidence: Evidence[] = [], paths: Path[] = [];
    let confidence = 0.84;
    for (const [sign, trace] of [['+', plus], ['-', minus]] as const) {
      const [from, to] = [trace.get(a.id)!, trace.get(b.id)!];
      const x = from[0], y = to[0];
      if (from.length > 1 || to.length > 1) confidence = 0.65;
      let join = x.trace.nets.length - 1;
      while (!y.trace.nets.includes(x.trace.nets[join])) join--;
      const other = y.trace.nets.indexOf(x.trace.nets[join]);
      const nets = [...x.trace.nets.slice(join).reverse(), ...y.trace.nets.slice(other + 1)];
      const through = [...x.trace.through.slice(join).reverse(), ...y.trace.through.slice(other)];
      paths.push({ name: sign, polarity: sign, from: x.t, to: y.t, nets, through });
      evidence.push(pinEvidence(x.pin), pinEvidence(y.pin), ...nets.map(net => ({ source: 'board' as const, net })));
    }
    if (new Set(paths.flatMap(p => p.nets)).size !== paths.reduce((n, p) => n + p.nets.length, 0)) continue;
    add<InterfaceClaim>({ kind: 'interface', type: 'differential', name: base.startsWith('USB ') ? 'USB at ' + a.ref : base, paths, confidence, evidence });
  }
}

export function proposeIntent(circuit: Circuit, decisions: readonly Claim[] = []): Intent {
  const proposal = emptyIntent(circuit), questions: Question[] = [];
  const g = indexCircuit(circuit), byPart = new Map(g.parts.map(p => [p.id, p]));
  const generated = new Map<string, Claim>();
  const add: Add = <T extends Claim>(raw: Omit<T, 'id' | 'decision'>) => {
    const c = { ...raw, id: '', decision: 'proposed' } as T;
    c.id = proposalId(c);
    const existing = generated.get(c.id);
    if (existing) return existing as T;
    const claim = refreshLabel(c, byPart) as T;
    generated.set(c.id, claim);
    proposal.claims.push(claim);
    return claim;
  };
  const ask: Ask = (id, q) => { questions.push({ ...q, id, decision: 'open' }); };
  const rejectedOwners = new Set(decisions.filter(c => c.kind === 'decoupling' && c.decision === 'rejected').map(relationship));
  owners(g, add, ask, byPart, rejectedOwners);
  stages(g, add, ask);
  interfaces(g, add);
  const names = new Map(circuit.sheets.map(s => [s.path, s.name]));
  const sheetName = (path: string) => {
    const name = names.get(path) ?? 'Repeated sheet';
    return circuit.repeats.flat().filter(p => (names.get(p) ?? 'Repeated sheet') === name).length > 1 ? name + ' ' + path.slice(-4) : name;
  };
  for (const sheet of [...new Set(circuit.repeats.flat())].sort()) {
    const members = g.parts.filter(p => p.sheet === sheet || !p.sheet && p.symbols.some(s => s.sheet === sheet)).map(p => p.id);
    if (members.length > 1) add<GroupClaim>({ kind: 'group', name: sheetName(sheet),
      role: 'repeated-sheet', members, cohesion: 'loose', deformation: 'flexible', confidence: 0.65,
      evidence: [{ source: 'schematic', instance: sheet, reason: 'Members drawn in the same repeated sheet instance' }] });
  }
  const rails = [...g.rail].sort(([a], [b]) => a.localeCompare(b));
  for (const [net, purpose] of rails) {
    const on = pins(g, net), outputs = on.filter(p => p.pad.type === 'power_out');
    const source = outputs.length === 1 ? padTerminal(outputs[0].part, outputs[0].pad) : undefined;
    const loads = on.filter(p => p.pad.type === 'power_in').flatMap(p => {
      const terminal = padTerminal(p.part, p.pad);
      return terminal ? [{ terminal }] : [];
    });
    add<Extract<Claim, { kind: 'power' }>>({ kind: 'power', net, purpose, ...(source ? { source } : {}), ...(loads.length ? { loads } : {}),
      confidence: isGround(net) || isSupply(net) ? 0.92 : 0.78,
      evidence: [{ source: 'board', net }, ...on.filter(p => namedPin(p.pad) || switching(p.pad.name)).slice(0, 8).map(pinEvidence)] });
  }
  const supplies = rails.filter(([net, purpose]) => purpose === 'supply' && pins(g, net).length > 0).map(([net]) => net);
  if (supplies.length) ask('load-current', { text: 'What peak currents must the supply trunks and branches carry?', affects: supplies,
    suggestion: 'Supply the operating load and transient current per branch.', consequence: 'Track widths and voltage drop cannot be verified against actual loads.' });
  if (circuit.unknown.some(field => /stackup/i.test(field))) ask('stackup', { text: 'What stackup will the fabricator use?',
    affects: proposal.claims.filter(c => c.kind === 'interface').map(c => c.id), suggestion: 'Provide the copper layers, dielectric thickness and permittivity.',
    consequence: 'Impedance and return paths cannot be verified from the available layer data.' });
  const access: string[] = [];
  for (const part of g.parts) if (part.connector) {
    const { x, y } = part.connector.facing, length = Math.hypot(x, y);
    if (!Number.isFinite(length) || Math.abs(length - 1) > 0.01) continue;
    access.push(add<Extract<Claim, { kind: 'access' }>>({ kind: 'access', partId: part.id, entry: 'side', direction: { x, y },
      purpose: /sd.?card|sim.?card|micro.?sd/i.test([part.footprint, part.value].join(' ')) ? 'insertion' : 'cable',
      confidence: 0.84, evidence: [{ source: 'board', partId: part.id, reason: 'Footprint-local connector opening vector' }] }).id);
  }
  if (g.parts.some(connector)) ask('enclosure-openings', { text: 'Which connectors need enclosure openings, and how much access space is available?', affects: access,
    suggestion: 'Provide opening positions, mating connector or card dimensions, and insertion clearance.',
    consequence: 'Connector fit and insertion clearance remain unchecked.' });
  return { ...proposal, questions };
}
