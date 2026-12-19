import { boxCorners, edgeBox, inside, quadInside, segmentsCross } from './geometry.ts';
import type { Board, Box, Part, Pose, Pt } from './types.ts';

export interface EdgeRun {
  a: Pt;
  b: Pt;
  tangent: Pt;
  outward: Pt;
  length: number;
}

export interface Rail extends EdgeRun {
  origin: Pt;
  min: number;
  max: number;
  rot: number;
}

const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
const along = (p: Pt, origin: Pt, direction: Pt) =>
  (p.x - origin.x) * direction.x + (p.y - origin.y) * direction.y;

/** Use the outer outline only. Collinear subdivisions, including at the closing point, form one run. */
export function edgeRuns(outline: Pt[]): EdgeRun[] {
  const edges: { a: Pt; b: Pt; tangent: Pt; length: number }[] = [];
  let area = 0;
  outline.forEach((a, i) => {
    const b = outline[(i + 1) % outline.length];
    area += a.x * b.y - a.y * b.x;
    const x = b.x - a.x, y = b.y - a.y, length = Math.hypot(x, y);
    if (length > 1e-8) edges.push({ a, b, tangent: { x: x / length, y: y / length }, length });
  });
  const sameDirection = (a: Pt, b: Pt) => dot(a, b) > 0 && Math.abs(a.x * b.y - a.y * b.x) < 1e-8;
  const start = edges.findIndex((edge, i) => !sameDirection(edges[(i + edges.length - 1) % edges.length].tangent, edge.tangent));
  if (start < 0 || !area) return [];
  const runs: EdgeRun[] = [];
  const sign = Math.sign(area);
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[(start + i) % edges.length], last = runs.at(-1);
    if (last && sameDirection(last.tangent, edge.tangent)) {
      last.b = edge.b;
      last.length += edge.length;
    } else {
      const { x, y } = edge.tangent;
      runs.push({ ...edge, outward: { x: sign * y, y: -sign * x } });
    }
  }
  return runs;
}

export function connectorRails(runs: EdgeRun[], part: Part, clearance = 1): Rail[] {
  if (!part.connector) return [];
  const { facing, overhang, front } = part.connector;
  const pads = part.pads.length ? {
    x0: Math.min(...part.pads.map(p => p.x - p.w / 2)), y0: Math.min(...part.pads.map(p => p.y - p.h / 2)),
    x1: Math.max(...part.pads.map(p => p.x + p.w / 2)), y1: Math.max(...part.pads.map(p => p.y + p.h / 2)),
  } : part.body;
  // On an edge too short for the normal corner clearance, the housing may reach into the rounded corners, its pads may not.
  const fits: [Box, number][] = [[part.body, clearance], [part.body, 0], [pads, 0]];
  const offset = overhang - front;
  const rails: Rail[] = [];
  for (const run of runs) {
    const { a, outward, tangent, length } = run;
    const angle = Math.atan2(facing.y, facing.x) - Math.atan2(outward.y, outward.x);
    const c = Math.cos(angle), s = Math.sin(angle);
    const localTangent = { x: tangent.x * c - tangent.y * s, y: tangent.x * s + tangent.y * c };
    const span = fits.map(([{ x0, y0, x1, y1 }, gap]) => ({
      min: gap - dot(localTangent, { x: localTangent.x < 0 ? x1 : x0, y: localTangent.y < 0 ? y1 : y0 }),
      max: length - gap - dot(localTangent, { x: localTangent.x < 0 ? x0 : x1, y: localTangent.y < 0 ? y0 : y1 }),
    })).find(s => s.max + 1e-8 >= s.min);
    if (!span) continue; // includes the short chords of rounded corners
    const { min, max } = span;
    const origin = { x: a.x + offset * outward.x, y: a.y + offset * outward.y };
    rails.push({ ...run, origin, min, max: Math.max(min, max), rot: (angle * 180 / Math.PI + 720) % 360 });
  }
  return rails;
}

export function accessRailPart(part: Part, facing: Pt, front: number, edgeClearance: number, offset?: number): Part {
  const fit = edgeBox(part, edgeClearance + 0.011);
  const safe = front - Math.max(...boxCorners({ x: 0, y: 0, rot: 0 }, fit).map(p => dot(p, facing)));
  return { ...part, connector: { facing, front, overhang: offset ?? Math.min(0, safe) } };
}

export function railDistance(rail: Rail, origin: Pt): number {
  return along(origin, rail.origin, rail.tangent);
}

export function railPose(rail: Rail, distance: number, step = 0): Pose {
  const { min, max, origin, tangent, rot } = rail;
  const d = step
    ? min + Math.min(Math.round((distance - min) / step), Math.floor((max - min + 1e-8) / step)) * step
    : Math.min(distance, max);
  const t = Math.max(min, Math.min(max, d));
  return { x: origin.x + t * tangent.x, y: origin.y + t * tangent.y, rot };
}

export function nearestRail(rails: Rail[], target: Pt, step = 0) {
  let best: { rail: Rail; pose: Pose; distance: number } | undefined;
  for (const rail of rails) {
    const pose = railPose(rail, railDistance(rail, target), step);
    const distance = Math.hypot(pose.x - target.x, pose.y - target.y);
    if (!best || distance < best.distance - 1e-8) best = { rail, pose, distance };
  }
  return best;
}

/** An overhanging pad can cross its own edge only, within that edge's opening. */
export function railPadInside(board: Board, rail: Rail, q: Pt[], allowance: number): boolean {
  if (quadInside(board.outline, q, board.holes)) return true;
  if (allowance <= 0) return false;
  const { a, tangent, outward, length } = rail;
  if (!q.every(p => {
    const u = along(p, a, tangent), v = along(p, a, outward);
    return inside(board.outline, p.x, p.y) ||
      (u >= 0 && u <= length && v >= -1e-8 && v <= allowance + 1e-8);
  })) return false;
  const crosses = (a: Pt, b: Pt) => q.some((p, i) => segmentsCross(a, b, p, q[(i + 1) % q.length]));
  const onRail = (p: Pt) => Math.abs(along(p, a, outward)) < 1e-8 &&
    along(p, a, tangent) >= -1e-8 && along(p, a, tangent) <= length + 1e-8;
  const cuts = (poly: Pt[], outer = false) => poly.some((p, i) => {
    const next = poly[(i + 1) % poly.length];
    return !(outer && onRail(p) && onRail(next)) && crosses(p, next);
  });
  return !cuts(board.outline, true) && (board.holes ?? []).every(hole =>
    !cuts(hole) && !inside(q, hole[0].x, hole[0].y) && !q.some(p => inside(hole, p.x, p.y)));
}
