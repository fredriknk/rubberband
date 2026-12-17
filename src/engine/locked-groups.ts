import { angle, bounds } from './constraint-geometry.ts';
import type { CompiledConstraints } from './constraints.ts';
import { boxCorners, toWorld } from './geometry.ts';
import type { Board, Part, Pose } from './types.ts';

export interface GroupComposition {
  board: Board;
  source: Board;
  members: number[][];
  map: number[];
  offsets: Pose[];
  /** With `pinned`, a group keeps its pinned member where it is. */
  collapse(poses: Pose[], pinned?: boolean[]): Pose[];
  expand(poses: Pose[]): Pose[];
  pin(pinned: boolean[]): boolean[];
}

export function memberPose(p: Pose, offset: Pose): Pose {
  return { ...toWorld(p, offset.x, offset.y), rot: angle(p.rot + offset.rot) };
}

export function composeGroups(board: Board, compiled: CompiledConstraints): GroupComposition {
  const map: number[] = [], members: number[][] = [];
  const offsets = board.parts.map(() => ({ x: 0, y: 0, rot: 0 }));
  const groups = new Map<number, number[]>();
  for (const group of compiled.lockedGroups) {
    const anchor = group.find(i => board.parts[i].connector) ?? group[0];
    const ordered = [anchor, ...group.filter(i => i !== anchor)];
    for (const i of group) groups.set(i, ordered);
  }
  board.parts.forEach((_, i) => {
    if (map[i] !== undefined) return;
    const group = groups.get(i) ?? [i];
    const idx = members.length;
    for (const j of group) map[j] = idx;
    members.push(group);
  });
  const collapse = (poses: Pose[], pinned?: boolean[]) => members.map(group => {
    const held = pinned && group.length > 1 ? group.find(i => pinned[i]) : undefined;
    if (held === undefined) return poses[group[0]];
    const rot = angle(poses[held].rot - offsets[held].rot);
    const by = toWorld({ x: 0, y: 0, rot }, offsets[held].x, offsets[held].y);
    return { x: poses[held].x - by.x, y: poses[held].y - by.y, rot };
  });
  const expand = (poses: Pose[]) => map.map((j, i) => members[j].length > 1 ? memberPose(poses[j], offsets[i]) : poses[j]);
  const pin = (pinned: boolean[]) => members.map(group => group.some(i => pinned[i] || board.parts[i].locked || compiled.parts[i].fixed));
  if (!groups.size) return { board, source: board, members, map, offsets, collapse, expand, pin };

  const padOffsets: number[] = [];
  const parts = members.map((group): Part => {
    const i = group[0], part = board.parts[i], anchor = board.starts.human[i];
    if (group.length === 1) { padOffsets[i] = 0; return part; }
    const pads: Part['pads'] = [], boxes = [], through = [];
    for (const j of group) {
      const member = board.parts[j], p = board.starts.human[j];
      const local = toWorld({ x: 0, y: 0, rot: -anchor.rot }, p.x - anchor.x, p.y - anchor.y);
      const at = offsets[j] = { ...local, rot: angle(p.rot - anchor.rot) };
      const body = boxCorners(at, member.body);
      boxes.push(...body);
      if (member.side !== part.side) through.push(bounds(body));
      if (member.through) through.push(...member.through.map(b => bounds(boxCorners(at, b))));
      padOffsets[j] = pads.length;
      for (const pad of member.pads) {
        const xy = toWorld(at, pad.x, pad.y);
        const b = bounds(boxCorners({ x: 0, y: 0, rot: at.rot }, { x0: -pad.w / 2, y0: -pad.h / 2, x1: pad.w / 2, y1: pad.h / 2 }));
        pads.push({ ...pad, ...xy, w: b.x1 - b.x0, h: b.y1 - b.y0 });
      }
    }
    return { ...part, ref: group.map(j => board.parts[j].ref).join('+'), body: bounds(boxes), pads,
      through: through.length ? through : undefined, locked: group.some(j => board.parts[j].locked) };
  });

  const schematic = board.schematic && {
    owners: board.schematic.owners.flatMap(h => map[h.part] === map[h.owner] ||
      compiled.detected[h.part]?.role === 'none' || compiled.detected[h.owner]?.role === 'none' ? [] : [{
      ...h, part: map[h.part], pin: h.pin + padOffsets[h.part], owner: map[h.owner],
      ownerPin: h.ownerPin === undefined ? undefined : h.ownerPin + padOffsets[h.owner],
    }]),
    near: board.schematic.near.flatMap(h => map[h.a] === map[h.b] ? [] : [{ ...h, a: map[h.a], b: map[h.b] }]),
    sheets: board.schematic.sheets.map(s => [...new Set(s.map(i => map[i]))]),
  };
  return { source: board, members, map, offsets, collapse, expand, pin,
    board: { ...board, parts, schematic, repeats: undefined, constraints: undefined, keepouts: undefined, clearances: undefined,
      starts: Object.fromEntries(Object.entries(board.starts).map(([k, v]) => [k, collapse(v)])) },
  };
}
