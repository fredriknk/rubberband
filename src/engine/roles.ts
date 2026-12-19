import { glob } from './constraint-schema.ts';
import { netPads, toWorld } from './geometry.ts';
import type { PadRef } from './geometry.ts';
import type { Priority } from './intent.ts';
import { isGround, isSupply } from './nets.ts';
import type { Board, Part, Pose } from './types.ts';

export interface PartRole {
  role: string;
  reason: string;
  pins?: { pad: number; target: PadRef }[];
  group?: number;
  strength?: number;
  /** The reviewed claim that decided the pins. */
  claim?: string;
}

/**
 * A net's shortest connection already pulls with weight 1, and a link counts 0.6 of its strength. Below about 1.7 the
 * nearest pad on the rail can outvote the reviewed one.
 */
export const REVIEWED_PULL: Record<Priority, number> = { required: 3, strong: 3, moderate: 2, weak: 1 };

/** Cost per mm past a required target distance. Stronger than this starts to crowd out the other required parts. */
export const OVERSHOOT = 6;

const cap = (p: Part) => /^C\d/i.test(p.ref) && p.pads.length === 2;
const chip = (p: Part) => /^U\d/i.test(p.ref) && p.pads.length >= 4;
const metadata = (p: Part) => [p.value, p.footprint, p.symbol].filter(Boolean).join(' ');
const mounting = /mounting[ _-]?hole/i;
export const isMountingHole = (p: Part) => mounting.test([p.footprint, p.symbol].join(' ')) ||
  !!p.through?.length && mounting.test(p.value) ||
  /^(?:H|MH)\d/i.test(p.ref) && (!!p.through?.length || p.pads.length <= 1 && p.pads.every(q => !q.net));
const isAntennaModule = (p: Part) => !!p.antennaKeepout && /^U\d/i.test(p.ref) ||
  /(?:ESP[\w-]*[-_]WROOM[-_](?:02|32E?)(?![\w-])|antenna[ _-]+module)/i.test(metadata(p));
const ground = (board: Board, net: string) => isGround(net) || /^GNDREF$/i.test(net) ||
  (board.constraints as { groundNets?: string[] } | undefined)?.groundNets?.some(pattern => glob(pattern).test(net));

function capacitance(value: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([pnuµμm])\s*(\d*)\s*(?:f\b|$|\s)/i.exec(value);
  if (m) return Number(m[1] + (m[3] ? '.' + m[3] : '')) * ({ p: 1, n: 1e3, u: 1e6, 'µ': 1e6, 'μ': 1e6, m: 1e9 }[m[2].toLowerCase()] ?? 1);
  return Infinity;
}

type CapacitorPin = PadRef & { target: PadRef | null };

export function partRoles(board: Board, overrides = roleOverrides(board)): PartRole[] {
  return detectRoles(board, overrides);
}

function detectRoles(board: Board, overrides: Record<number, string>, capacitors?: CapacitorPin[]): PartRole[] {
  const { parts } = board, net = netPads(parts), human = board.starts.human;
  const roles: PartRole[] = parts.map((p, i) => {
    if (overrides[i]) return { role: overrides[i], reason: 'constraints override' };
    const info = metadata(p);
    const result = (role: string, reason: string) => ({ role, reason });
    if (isMountingHole(p)) return result('mounting-hole', 'mechanical footprint');
    if (isAntennaModule(p)) return result('antenna-module', 'integrated antenna family');
    if (/^(?:AE|ANT)\d/i.test(p.ref) || /(?:^|[ :])antenna[: _-]/i.test(info)) return result('antenna', 'antenna reference or footprint');
    if (/^USB\d/i.test(p.ref) || /^(?:J|P|CN|X)\d/i.test(p.ref) && /USB/i.test(info) ||
      ['A6', 'A7', 'B6', 'B7'].every(n => p.pads.some(q => q.num === n))) return result('usb-connector', 'USB connector metadata or pinout');
    if (/^TP\d/i.test(p.ref) || /test[ _-]?point/i.test(info)) return result('test-point', 'test point reference or footprint');
    if (/^LED\d/i.test(p.ref) || /^D\d/i.test(p.ref) && /(?:^|[: _-])LED(?:$|[: _-]|\d)/i.test(info)) return result('led', 'LED reference or footprint');
    if (/^SW\d/i.test(p.ref) && /push|tact|button|SW_Push/i.test(info)) return result('button', 'push switch metadata');
    if (/^Y\d/i.test(p.ref) || /crystal|xtal|resonator/i.test(info) && /^[XY]\d/i.test(p.ref)) return result('crystal', 'crystal reference or footprint');
    return result('other', 'no confident match');
  });
  const set = (i: number, role: string, reason: string, group?: number) => {
    if (!overrides[i] || overrides[i] === role) roles[i] = { role, reason: overrides[i] ? 'constraints override' : reason, group };
  };
  const on = (name: string) => net.get(name) ?? [];
  const world = ({ part, pad }: PadRef) => toWorld(human[part], parts[part].pads[pad].x, parts[part].pads[pad].y);
  const choose = (part: number, pad: number, candidates: PadRef[], load?: Map<string, number>) => {
    const at = world({ part, pad });
    return candidates.reduce<{ pin: PadRef; cost: number } | undefined>((best, pin) => {
      const w = world(pin), cost = Math.hypot(w.x - at.x, w.y - at.y) + 4 * (load?.get(pin.part + ':' + pin.pad) ?? 0);
      return !best || cost < best.cost ? { pin, cost } : best;
    }, undefined)?.pin;
  };

  for (const [i, p] of parts.entries()) {
    if (roles[i].role !== 'crystal') continue;
    const signals = p.pads.flatMap((q, pad) => q.net && !q.net.startsWith('unconnected-') && !ground(board, q.net) && !isSupply(q.net) ? [pad] : []);
    if (signals.length !== 2) continue;
    const owners = on(p.pads[signals[0]].net).filter(q => chip(parts[q.part]) && overrides[q.part] !== 'none');
    const common = new Set(on(p.pads[signals[1]].net).map(q => q.part));
    const owner = choose(i, signals[0], owners.filter(q => common.has(q.part)))?.part;
    if (owner === undefined) continue;
    for (const pad of signals) {
      const name = p.pads[pad].net, target = choose(i, pad, on(name).filter(q => q.part === owner))!;
      (roles[i].pins ??= []).push({ pad, target });
      for (const q of on(name)) if (cap(parts[q.part]) && parts[q.part].pads.some(d => ground(board, d.net))) {
        set(q.part, 'crystal-load', 'capacitor on oscillator net');
        if (roles[q.part].role === 'crystal-load') roles[q.part].pins = [{ pad: q.pad, target }];
      }
    }
  }

  for (const [i, p] of parts.entries()) {
    if (!/^L\d/i.test(p.ref) || p.pads.length !== 2 || overrides[i] === 'none') continue;
    for (const [sw, output] of [p.pads, [...p.pads].reverse()]) {
      if (!/(?:^|[-/_(])(?:SW|SWITCH|LX|PHASE)(?=$|[-/_)])/i.test(sw.net) || !output.net) continue;
      const regulators = on(sw.net).filter(q => chip(parts[q.part]) && overrides[q.part] !== 'none');
      if (new Set(regulators.map(q => q.part)).size !== 1) continue;
      const owner = regulators[0].part;
      set(owner, 'power-stage', 'regulator on switching node', owner);
      set(i, 'power-stage', 'inductor on switching node', owner);
      const inputs = parts[owner].pads.map(q => q.net).filter(n => /(?:VIN|VBUS|VBAT|VSYS|INPUT)/i.test(n));
      const stage = new Set([owner, i]);
      const nearby = (q: PadRef, name: string) => {
        const closest = choose(q.part, q.pad, on(name).filter(r => stage.has(r.part)));
        if (!closest) return false;
        const a = world(q), b = world(closest);
        return Math.hypot(a.x - b.x, a.y - b.y) <= 8;
      };
      const diodeOutputs = [];
      for (const q of on(sw.net)) {
        const p = parts[q.part];
        if (!/^D\d/i.test(p.ref) || p.pads.length !== 2 || !nearby(q, sw.net)) continue;
        const other = p.pads[1 - q.pad].net;
        if (!ground(board, other) && !isSupply(other)) continue;
        set(q.part, 'power-stage', 'diode on switching node', owner);
        if (roles[q.part].group === owner) {
          stage.add(q.part);
          if (!ground(board, other)) diodeOutputs.push(other);
        }
      }
      for (const name of new Set([output.net, ...inputs, ...diodeOutputs])) {
        for (const q of on(name)) {
          const member = parts[q.part];
          if (roles[q.part].role !== 'other' && overrides[q.part] !== 'power-stage') continue;
          if (cap(member) && member.pads.some(d => ground(board, d.net)) && nearby(q, name))
            set(q.part, 'power-stage', 'nearby capacitor on stage net', owner);
        }
      }
      break;
    }
  }

  const load = new Map<string, number>();
  const hints = new Map(board.schematic?.owners.map(h => [h.part + ':' + h.pin, h]));
  const rejected = new Set(board.intent?.rejectedOwners.flatMap(r => r.targets.map(t => [r.part, r.pad, t.part, t.pad].join(':'))));
  for (const { claim, part, pad, targets, priority } of board.intent?.owners ?? []) {
    const target = choose(part, pad, targets)!, key = target.part + ':' + target.pad;
    load.set(key, (load.get(key) ?? 0) + 1);
    capacitors?.push({ part, pad, target });
    roles[part] = { role: 'decoupling', reason: 'reviewed intent', group: roles[part].group, claim,
      pins: [...(roles[part].claim ? roles[part].pins! : []), { pad, target }], strength: REVIEWED_PULL[priority] };
  }
  const caps = parts.map((_, i) => i).filter(i => !roles[i].claim && cap(parts[i]) && ['other', 'decoupling'].includes(roles[i].role))
    .sort((a, b) => capacitance(parts[a].value) - capacitance(parts[b].value));
  for (const i of caps) {
    const p = parts[i], g = p.pads.findIndex(q => ground(board, q.net));
    if (g < 0) continue;
    const pad = 1 - g, name = p.pads[pad].net, hint = hints.get(i + ':' + pad);
    if (!name || ground(board, name) || (!hint && !isSupply(name) && overrides[i] !== 'decoupling')) continue;
    const pins = on(name).filter(q => chip(parts[q.part]) && overrides[q.part] !== 'none' && !rejected.has([i, pad, q.part, q.pad].join(':')));
    const preferred = hint ? pins.filter(q => q.part === hint.owner && (hint.ownerPin === undefined || q.pad === hint.ownerPin)) : [];
    const target = choose(i, pad, preferred.length ? preferred : pins, load);
    capacitors?.push({ part: i, pad, target: target ?? null });
    if (!target) continue;
    const key = target.part + ':' + target.pad, count = load.get(key) ?? 0;
    load.set(key, count + 1);
    roles[i] = { role: 'decoupling', reason: overrides[i] ? 'constraints override' : preferred.length ? 'schematic supply pin' : 'same-net chip supply pin',
      pins: [{ pad, target }], strength: count ? 0.65 : 1.4 };
  }
  return roles;
}

export function roleOverrides(board: Board): Record<number, string> {
  const overrides: Record<number, string> = {};
  const raw = (board.constraints as { roles?: Record<string, string> } | undefined)?.roles;
  for (const [pattern, role] of Object.entries(raw ?? {})) {
    const match = glob(pattern);
    board.parts.forEach((p, i) => { if (match.test(p.ref)) overrides[i] = role; });
  }
  return overrides;
}

export function resolveCapacitorPins(board: Board, poses: Pose[]) {
  const pins: CapacitorPin[] = [];
  detectRoles(board, roleOverrides(board), pins);
  const world = ({ part, pad }: PadRef) => {
    const p = board.parts[part].pads[pad];
    return toWorld(poses[part], p.x, p.y);
  };
  let assigned = 0;
  const capacitors = pins.map(pin => {
    if (!pin.target) return { ...pin, target: null, distance: null };
    const p = world(pin), q = world(pin.target);
    assigned++;
    return { ...pin, target: pin.target, distance: Math.hypot(p.x - q.x, p.y - q.y) };
  });
  return { capacitors, eligible: pins.length, assigned, unresolved: pins.length - assigned };
}
