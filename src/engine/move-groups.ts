import { netPads } from './geometry.ts';
import type { GroupComposition } from './locked-groups.ts';
import { isGround, isSupply } from './nets.ts';
import type { PartRole } from './roles.ts';

export interface MoveGroup {
  parts: number[];
  anchor?: number;
  /** Original footprint index when a locked body contains the anchor. */
  member?: number;
  cohesion: 'tight' | 'normal' | 'loose';
}

export function moveGroups({ source, map, board, members }: GroupComposition, roles: PartRole[]): MoveGroup[] {
  const groups: MoveGroup[] = [], assigned = new Set<number>(), seen = new Set<string>();
  const project = (parts: number[]) => [...new Set(parts.map(i => map[i]))];
  const rejected = source.intent?.rejectedGroups.map(g => new Set(project(g.parts))) ?? [];
  function add(parts: number[], anchor?: number, cohesion: MoveGroup['cohesion'] = 'normal', explicit = false, member?: number) {
    if (parts.length < 2 || !explicit && rejected.some(r => parts.every(i => r.has(i)))) return;
    const key = parts.slice().sort((a, b) => a - b).join(',');
    if (seen.has(key)) return;
    seen.add(key);
    groups.push({ parts, anchor, cohesion, member });
    for (const i of parts) assigned.add(i);
  }

  const claims = source.intent?.grouping ? source.intent.groups : [];
  const family = (id: string): number[] => claims.filter(g => g.parent === id).flatMap(g => [...g.parts, ...family(g.claim)]);
  for (const g of claims) {
    const parts = project([...g.parts, ...family(g.claim)]);
    const anchor = g.anchor === undefined ? undefined : map[g.anchor];
    add(parts, anchor, g.cohesion, true, anchor !== undefined && members[anchor].length > 1 ? g.anchor : undefined);
    for (const i of parts) assigned.add(i);
  }

  const owners = new Map<number, Set<number>>();
  roles.forEach(({ group, pins }, i) => {
    const targets = new Set(pins?.map(p => map[p.target.part]));
    if (group !== undefined) targets.add(map[group]);
    if (targets.size !== 1 || assigned.has(map[i])) return;
    const [anchor] = targets;
    if (assigned.has(anchor)) return;
    if (!owners.has(anchor)) owners.set(anchor, new Set([anchor]));
    owners.get(anchor)!.add(map[i]);
  });
  for (const [anchor, members] of owners) add([...members], anchor);
  for (const copies of source.repeats ?? []) for (const copy of copies) add(project(copy));
  for (const sheet of source.schematic?.sheets ?? []) add(project(sheet), undefined, 'loose');

  // A sheet neighbour can break a tie, but cannot create a cluster without a signal.
  const links = board.parts.map(() => new Map<number, number>());
  for (const [net, pads] of netPads(board.parts)) {
    if (pads.length > 4 || isGround(net) || isSupply(net) || net.startsWith('unconnected-')) continue;
    const parts = [...new Set(pads.map(p => p.part))];
    for (const i of parts) for (const j of parts) if (i !== j && !assigned.has(i) && !assigned.has(j))
      links[i].set(j, (links[i].get(j) ?? 0) + 1 / (parts.length - 1));
  }
  for (const { a, b, weight } of board.schematic?.near ?? []) {
    if (links[a]?.has(b)) {
      links[a].set(b, links[a].get(b)! + weight);
      links[b].set(a, links[b].get(a)! + weight);
    }
  }
  const stars = new Map<number, number[]>();
  links.forEach((edges, i) => {
    const [first, second] = [...edges].sort((a, b) => b[1] - a[1]);
    if (!first || first[1] < 1 || second && second[1] >= first[1]) return;
    const [j] = first;
    if (!stars.has(j)) stars.set(j, [j]);
    stars.get(j)!.push(i);
  });
  for (const [anchor, parts] of [...stars].sort((a, b) => b[1].length - a[1].length))
    if (!assigned.has(anchor)) add(parts.filter(i => !assigned.has(i)), anchor, 'loose');
  return groups;
}

export function moveCounts() {
  const count = () => ({ proposed: 0, accepted: 0, improving: 0 });
  return { translate: count(), rotate: count(), swap: count(), flex: count() };
}

export type MoveKind = keyof ReturnType<typeof moveCounts>;
