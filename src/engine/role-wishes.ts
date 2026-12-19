import type { GroupComposition } from './locked-groups.ts';
import type { WishRule } from './constraints.ts';
import type { PadRef } from './geometry.ts';
import type { Board } from './types.ts';
import { REVIEWED_PULL } from './roles.ts';
import type { PartRole } from './roles.ts';
import type { CompiledIntent, Priority } from './intent.ts';

const limit = (c?: { priority: Priority; targetMm?: number }) =>
  c?.priority === 'required' ? { limit: c.targetMm } : {};

export function roleLinks(source: Board, roles: PartRole[], composition?: GroupComposition) {
  const offsets = source.parts.map(() => 0);
  for (const members of composition?.members ?? []) {
    let offset = 0;
    for (const i of members) { offsets[i] = offset; offset += source.parts[i].pads.length; }
  }
  const mapped = (part: number, pad: number): PadRef => ({ part: composition?.map[part] ?? part, pad: pad + offsets[part] });
  return roles.flatMap((r, i) => (r.pins ?? []).flatMap(({ pad, target }) => {
    const a = mapped(i, pad), b = mapped(target.part, target.pad);
    return a.part === b.part ? [] : [{ net: source.parts[i].pads[pad].net, a, b, kind: 'decap' as const, strength: r.strength ?? 1.8, reviewed: !!r.claim, ...limit(source.intent?.owners.find(o => o.part === i && o.pad === pad)) }];
  })).concat((source.intent?.relations ?? []).flatMap(r => {
    // Two pads on one net pull like any other band. Everything else becomes a wish between bodies.
    if (!padLink(source, r)) return [];
    const a = mapped(r.a.part, r.a.pad!), b = mapped(r.b.part, r.b.pad!);
    return a.part === b.part ? [] : [{ net: source.parts[r.a.part].pads[r.a.pad!].net, a, b, kind: 'decap' as const, strength: REVIEWED_PULL[r.priority], reviewed: true, ...limit(r) }];
  }));
}

const wishStrength = (p: Priority) => p === 'required' ? 'strong' : p;
const padLink = (board: Board, { relation, a, b }: CompiledIntent['relations'][number]) => relation === 'near' &&
  a.pad !== undefined && b.pad !== undefined && board.parts[a.part].pads[a.pad].net === board.parts[b.part].pads[b.pad].net;

export function roleWishes(board: Board, roles: PartRole[]): WishRule[] {
  const wishes: WishRule[] = [], { intent } = board;
  const reviewed = intent?.grouping ? intent.groups : [];
  const grouped = new Set(reviewed.flatMap(g => g.parts)), groups = new Map<number, number[]>(), rows = new Map<string, number[]>();
  roles.forEach(({ role, group }, i) => {
    if (group !== undefined) groups.set(group, [...groups.get(group) ?? [], i]);
    if (role !== 'led' && role !== 'button') return;
    const p = board.parts[i], key = [role, p.side, p.footprint ?? p.value].join(':');
    rows.set(key, [...rows.get(key) ?? [], i]);
  });
  for (const found of groups.values()) {
    const parts = found.filter(i => !grouped.has(i));
    if (parts.length > 1 && !intent?.rejectedGroups.some(g => parts.every(i => g.parts.includes(i))))
      wishes.push({ rule: 'groups', parts, compact: true, strength: 'strong' });
  }
  for (const g of reviewed) wishes.push({ rule: 'groups', name: g.name, parts: g.parts, compact: g.cohesion === 'tight',
    strength: g.cohesion === 'loose' ? 'weak' : wishStrength(g.priority) });
  for (const r of intent?.relations ?? []) if (!padLink(board, r))
    wishes.push({ rule: r.relation, parts: [r.a.part, r.b.part], distance: r.targetMm ?? 1, strength: wishStrength(r.priority) });
  for (const indices of rows.values()) {
    if (indices.length < 2) continue;
    const poses = board.starts.human;
    const byNumber = (i: number) => /^(.*?)(\d+)$/.exec(board.parts[i].ref);
    const parts = indices.slice().sort((i, j) => Number(byNumber(i)?.[2]) - Number(byNumber(j)?.[2]));
    const first = byNumber(parts[0]);
    const series = !!board.parts[parts[0]].footprint && first && parts.every((i, j) => {
      const n = byNumber(i);
      return n?.[1] === first[1] && Number(n[2]) === Number(first[2]) + j;
    });
    const [a, b] = [poses[parts[0]], poses[parts.at(-1)!]];
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
    const aligned = d >= 1 && parts.every(i => Math.abs((poses[i].x - a.x) * dy - (poses[i].y - a.y) * dx) <= 0.3 * d &&
      Math.abs(Math.sin((poses[i].rot - a.rot) * Math.PI / 360)) < 0.1);
    if (series || aligned) wishes.push({ rule: 'align', parts: series ? parts : parts.sort((i, j) =>
      (poses[i].x - poses[j].x) * dx + (poses[i].y - poses[j].y) * dy), strength: 'moderate' });
  }
  roles.forEach(({ role }, i) => {
    if (role !== 'test-point') return;
    board.parts.forEach((p, j) => {
      if (j !== i && p.side === board.parts[i].side &&
          /connector|relay|electrolytic|terminal|transformer|usb|switch|pinheader|inductor|wroom/i.test(
            [p.footprint, p.value, p.symbol].join(' '))) {
        wishes.push({ rule: 'apart', parts: [i, j], distance: 0.8, strength: 'weak' });
      }
    });
  });
  return wishes;
}
