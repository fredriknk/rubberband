import { bodyEnters } from '../engine/antenna.ts';
import { prepareBoard } from '../engine/board.ts';
import { angleError, bounds } from '../engine/constraint-geometry.ts';
import { checkConstraints } from '../engine/constraints.ts';
import { CongestionGrid } from '../engine/congestion.ts';
import { boxCorners, edgeBox, MAX_SIGNAL_PADS, mst, netPads, padQuad, quadInside, quadOverlap, score, toWorld, withinFrame } from '../engine/geometry.ts';
import { composeGroups } from '../engine/locked-groups.ts';
import { Sim } from '../engine/sim.ts';
import type { Band, Board, Pose, Pt } from '../engine/types.ts';
import type { Layout } from './editor-state.ts';

export type Prepared = ReturnType<typeof prepareBoard>;

export function parseBoard(value: unknown): Board {
  const board = value as Board;
  const point = (p: Pt) => p && Number.isFinite(p.x) && Number.isFinite(p.y);
  const polygon = (p: Pt[]) => Array.isArray(p) && p.length >= 3 && p.every(point);
  if (!board || typeof board.name !== 'string' || !polygon(board.outline) ||
      (board.holes !== undefined && (!Array.isArray(board.holes) || !board.holes.every(polygon))) ||
      !Array.isArray(board.parts) || !board.parts.length || !Array.isArray(board.starts?.human) ||
      board.starts.human.length !== board.parts.length ||
      !board.starts.human.every(p => point(p) && Number.isFinite(p.rot)) ||
      !board.parts.every(p => p && typeof p.id === 'string' && typeof p.ref === 'string' &&
        typeof p.value === 'string' && (p.side === 'F' || p.side === 'B') &&
        p.body && [p.body.x0, p.body.y0, p.body.x1, p.body.y1].every(Number.isFinite) &&
        Array.isArray(p.pads) && p.pads.every(d => point(d) && typeof d.net === 'string' &&
          typeof d.num === 'string' && Number.isFinite(d.w) && Number.isFinite(d.h))) ||
      new Set(board.parts.map(p => p.id)).size !== board.parts.length) {
    throw new Error('Choose a board JSON exported by kicad/export.py.');
  }
  return board;
}

export const samePose = (a: Pose, b: Pose) =>
  Math.hypot(a.x - b.x, a.y - b.y) <= 0.001 && angleError(a.rot, b.rot) <= 0.001;

export function makeSimulation(prepared: Prepared, layout: Layout, movable?: Set<number>) {
  if (prepared.problems.length) throw new Error('Resolve the constraint problems before moving parts.');
  const { board, compiled, pinned } = prepared;
  const group = composeGroups(board, compiled);
  const localPins = new Set(layout.pins);
  const held = pinned.map((pin, i) => pin || localPins.has(i) || !!movable && !movable.has(i));
  const collapsed = group.collapse(layout.poses, held);
  const frozen = group.pin(held);
  const composedStart = group.expand(collapsed);
  const broken = group.members.find((members, j) => frozen[j] && members.some(i =>
    !samePose(layout.poses[i], composedStart[i])));
  if (broken) throw new Error('Restore the original arrangement of ' + broken.map(i => board.parts[i].ref).join(', ') +
    ' before moving parts.');
  const movedFixed = pinned.findIndex((pin, i) => pin && !samePose(board.starts.human[i], layout.poses[i]));
  if (movedFixed >= 0) throw new Error('Restore the original pose of ' + board.parts[movedFixed].ref + ' before moving parts.');
  const sim = new Sim(group.board, collapsed, 1, compiled, group);
  Object.assign(sim.params, { layers: board.layers ?? 2, moveMountingHoles: true });
  sim.pinned = frozen;
  sim.restart(collapsed);
  return {
    sim, group, frozen,
    poses() {
      return group.expand(sim.poses).map((pose, i) => frozen[group.map[i]] ? layout.poses[i] : pose);
    },
  };
}

export function bandSource(board: Board) {
  const nets = [...netPads(board.parts)].filter(([, refs]) => refs.length > 1 && refs.length <= MAX_SIGNAL_PADS);
  return (poses: Pose[]): Band[] => nets.flatMap(([net, refs]) => {
    const ends = refs.map(r => {
      const pad = board.parts[r.part].pads[r.pad];
      return { ...r, ...toWorld(poses[r.part], pad.x, pad.y) };
    });
    return mst(ends).map(([a, b]) => ({ net, a: ends[a], b: ends[b], kind: 'signal' }));
  });
}

export interface Finding {
  rule: string;
  refs: string[];
  detail: string;
  parts?: number[];
}

export function inspect(prepared: Prepared, poses: Pose[]) {
  const { board, compiled, problems } = prepared;
  const { parts, outline, holes } = board;
  const reported = new Set(problems.map(p => p.rule + ' ' + p.refs.join()));
  const findings: Finding[] = checkConstraints(board, compiled, poses).flatMap(({ rule, parts, detail }) =>
    reported.has(rule + ' ' + parts.join()) ? [] : [{ rule, refs: parts, detail }]);
  const add = (rule: string, indices: number[], detail: string) =>
    findings.push({ rule, refs: indices.map(i => parts[i].ref), detail, parts: indices });
  const bodies = parts.map((p, i) => boxCorners(poses[i], p.body));
  const pads = parts.map((p, i) => padQuad(p, poses[i]));
  const through = parts.map((p, i) => (p.through ?? []).map(box => boxCorners(poses[i], box)));
  const overlaps = (a: Pt[], b: Pt[], tolerance: number) => quadOverlap(a, b).depth > tolerance;
  parts.forEach((p, i) => {
    if (!quadInside(outline, boxCorners(poses[i], edgeBox(p, board.edgeClearance)), holes) || !withinFrame(outline, p, poses[i]))
      add('Outside board', [i], 'Body or pads cross the outline or a cutout.');
    for (let j = i + 1; j < parts.length; j++) {
      if (p.side === parts[j].side && (overlaps(bodies[i], bodies[j], 0.02) ||
          pads[i].length && pads[j].length && overlaps(pads[i], pads[j], 0.01))) {
        add('Overlap', [i, j], 'Courtyards or pads overlap.');
      } else if (through[i].some(q => overlaps(q, bodies[j], 0.02) || through[j].some(r => overlaps(q, r, 0.02))) ||
          through[j].some(q => overlaps(q, bodies[i], 0.02))) {
        add('Overlap', [i, j], 'A through-hole or footprint keepout intersects another footprint.');
      }
    }
  });
  for (const { part, strips } of compiled.antennas) {
    parts.forEach((p, i) => {
      if (i !== part && !strips.some(s => s.hard && bodyEnters(s.box, poses[part], p, poses[i])) &&
          strips.some(s => !s.hard && bodyEnters(s.box, poses[part], p, poses[i]))) {
        add('Antenna', [part, i], 'Body enters an advisory antenna margin.');
      }
    });
  }
  return { ...score(board, poses), findings, problems };
}

export function congestion(board: Board, poses: Pose[], bands: Band[]) {
  const frame = bounds(board.outline);
  if ((frame.x1 - frame.x0 + 2) * (frame.y1 - frame.y0 + 2) > 250_000) {
    throw new Error('Board is too large for the 1 mm congestion grid.');
  }
  const grid = new CongestionGrid(board, board.layers ?? 2);
  poses.forEach((p, i) => grid.setPart(i, p));
  const byNet = new Map<string, Band[]>();
  for (const band of bands) {
    const existing = byNet.get(band.net);
    if (existing) existing.push(band);
    else byNet.set(band.net, [band]);
  }
  [...byNet.values()].forEach((segments, i) => grid.setNet(i, segments));
  grid.finish(true);
  return grid.heatmap();
}
