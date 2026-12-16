import type { Board, Box, Part, Pose, Pt, Score } from './types.ts';

export const OCT = Math.SQRT2 - 1;
export const MAX_SIGNAL_PADS = 12;
const D2R = Math.PI / 180;

/** Length of the shortest trace that only runs at multiples of 45 degrees. */
export function octLength(dx: number, dy: number): number {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  return ax > ay ? ax + OCT * ay : ay + OCT * ax;
}

export function toWorld(p: Pose, lx: number, ly: number): Pt {
  const c = Math.cos(p.rot * D2R), s = Math.sin(p.rot * D2R);
  return { x: p.x + lx * c + ly * s, y: p.y - lx * s + ly * c };
}

export function boxCorners(p: Pose, b: Box): Pt[] {
  return [toWorld(p, b.x0, b.y0), toWorld(p, b.x1, b.y0), toWorld(p, b.x1, b.y1), toWorld(p, b.x0, b.y1)];
}

/** The 45-degree path drawn for a band: diagonal first, then straight. */
export function octPath(a: Pt, b: Pt): Pt[] {
  const dx = b.x - a.x, dy = b.y - a.y, m = Math.min(Math.abs(dx), Math.abs(dy));
  const mid = { x: a.x + Math.sign(dx) * m, y: a.y + Math.sign(dy) * m };
  return [a, mid, b];
}

/** Separating-axis overlap depth of two convex quads, <= 0 when apart. Also gives the axis pointing from A to B. */
export function quadOverlap(A: Pt[], B: Pt[]): { depth: number; nx: number; ny: number } {
  let depth = Infinity, nx = 0, ny = 0;
  for (const Q of [A, B]) for (let i = 0; i < 2; i++) {
    const ex = Q[i + 1].x - Q[i].x, ey = Q[i + 1].y - Q[i].y, L = Math.hypot(ex, ey) || 1;
    const ax = -ey / L, ay = ex / L;
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const p of A) { const v = p.x * ax + p.y * ay; if (v < a0) a0 = v; if (v > a1) a1 = v; }
    for (const p of B) { const v = p.x * ax + p.y * ay; if (v < b0) b0 = v; if (v > b1) b1 = v; }
    const pos = a1 - b0, neg = b1 - a0; // push B along +axis, or along -axis
    const d = Math.min(pos, neg);
    if (d < depth) { depth = d; const s = pos <= neg ? 1 : -1; nx = ax * s; ny = ay * s; }
    if (depth <= 0) return { depth, nx, ny };
  }
  return { depth, nx, ny };
}

export function inside(poly: Pt[], x: number, y: number): boolean {
  let r = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) r = !r;
  }
  return r;
}

/** True when the whole quad is on the board: corners inside and no board edge cutting through it. */
export function quadInside(poly: Pt[], q: Pt[], holes: Pt[][] = []): boolean {
  if (!q.every(c => inside(poly, c.x, c.y)) || edgeCuts(poly, q)) return false;
  return holes.every(h => !q.some(c => inside(h, c.x, c.y)) && !inside(q, h[0].x, h[0].y) && !edgeCuts(h, q));
}
function edgeCuts(poly: Pt[], q: Pt[]): boolean {
  const x0 = Math.min(q[0].x, q[1].x, q[2].x, q[3].x), x1 = Math.max(q[0].x, q[1].x, q[2].x, q[3].x);
  const y0 = Math.min(q[0].y, q[1].y, q[2].y, q[3].y), y1 = Math.max(q[0].y, q[1].y, q[2].y, q[3].y);
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], b = poly[i];
    if ((a.x < x0 && b.x < x0) || (a.x > x1 && b.x > x1) || (a.y < y0 && b.y < y0) || (a.y > y1 && b.y > y1)) continue;
    for (let k = 0; k < 4; k++) if (segmentsCross(a, b, q[k], q[(k + 1) % 4])) return true;
  }
  return false;
}

export interface PadRef { part: number; pad: number }
export function netPads(parts: Part[]): Map<string, PadRef[]> {
  const m = new Map<string, PadRef[]>();
  parts.forEach((p, part) => p.pads.forEach((q, pad) => {
    if (!q.net) return;
    const l = m.get(q.net); if (l) l.push({ part, pad }); else m.set(q.net, [{ part, pad }]);
  }));
  return m;
}

/** Prim MST in the octilinear metric; returns index pairs. */
export function mst(pts: Pt[]): [number, number][] {
  const n = pts.length, best = new Float64Array(n).fill(Infinity), from = new Int32Array(n), done = new Uint8Array(n);
  const out: [number, number][] = [];
  let cur = 0; done[0] = 1;
  for (let k = 1; k < n; k++) {
    let next = -1;
    for (let i = 0; i < n; i++) if (!done[i]) {
      const d = octLength(pts[i].x - pts[cur].x, pts[i].y - pts[cur].y);
      if (d < best[i]) { best[i] = d; from[i] = cur; }
      if (next < 0 || best[i] < best[next]) next = i;
    }
    done[next] = 1; out.push([from[next], next]); cur = next;
  }
  return out;
}

const orient = (a: Pt, b: Pt, c: Pt) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
export const segmentsCross = (a: Pt, b: Pt, c: Pt, d: Pt) =>
  orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0;

/** Courtyards include about this much air around the part itself, mm. */
export const COURTYARD_AIR = 0.25;

/**
 * What must stay on the board: the pads plus the copper clearance, and the part's body. Without the
 * body, a module could save space by hanging over the edge. Connectors follow their own edge rule.
 */
export function edgeBox(part: Part, clearance = 0): Box {
  const r = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const q of part.pads) {
    r.x0 = Math.min(r.x0, q.x - q.w / 2); r.x1 = Math.max(r.x1, q.x + q.w / 2);
    r.y0 = Math.min(r.y0, q.y - q.h / 2); r.y1 = Math.max(r.y1, q.y + q.h / 2);
  }
  if (!part.pads.length) return { x0: part.body.x0 - clearance, y0: part.body.y0 - clearance, x1: part.body.x1 + clearance, y1: part.body.y1 + clearance };
  r.x0 -= clearance; r.y0 -= clearance; r.x1 += clearance; r.y1 += clearance;
  if (part.connector) return r;
  const free = COURTYARD_AIR + (part.overhangs ?? 0);
  return {
    x0: Math.min(r.x0, part.body.x0 + free), x1: Math.max(r.x1, part.body.x1 - free),
    y0: Math.min(r.y0, part.body.y0 + free), y1: Math.max(r.y1, part.body.y1 - free),
  };
}

/** Whether a part that may hang over an edge still stays within the board's overall rectangle, as it did originally. */
export function withinFrame(outline: Pt[], part: Part, pose: Pose): boolean {
  if (part.connector || !part.overhangs) return true;
  const free = COURTYARD_AIR + (part.beyond ?? 0) + 0.02; // 0.02 for rounding
  const xs = outline.map(p => p.x), ys = outline.map(p => p.y);
  const x0 = Math.min(...xs) - free, x1 = Math.max(...xs) + free, y0 = Math.min(...ys) - free, y1 = Math.max(...ys) + free;
  return boxCorners(pose, part.body).every(c => c.x >= x0 && c.x <= x1 && c.y >= y0 && c.y <= y1);
}

/** Rectangle around all pads, turned with the part. */
export function padQuad(part: Part, pose: Pose): Pt[] {
  return part.pads.length ? boxCorners(pose, edgeBox({ ...part, overhangs: Infinity })) : [];
}

export function score(board: Board, poses: Pose[]): Score {
  const segs: { net: string; a: Pt; b: Pt }[] = [];
  let length = 0;
  for (const [net, refs] of netPads(board.parts)) {
    if (refs.length < 2 || refs.length > MAX_SIGNAL_PADS) continue;
    const pts = refs.map(r => { const q = board.parts[r.part].pads[r.pad]; return toWorld(poses[r.part], q.x, q.y); });
    for (const [i, j] of mst(pts)) { length += octLength(pts[i].x - pts[j].x, pts[i].y - pts[j].y); segs.push({ net, a: pts[i], b: pts[j] }); }
  }
  let crossings = 0;
  for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++)
    if (segs[i].net !== segs[j].net && segmentsCross(segs[i].a, segs[i].b, segs[j].a, segs[j].b)) crossings++;
  const pb = board.parts.map((p, i) => padQuad(p, poses[i])), bodies = board.parts.map((p, i) => boxCorners(poses[i], p.body));
  let padOverlaps = 0, bodyOverlaps = 0, outside = 0;
  for (let i = 0; i < pb.length; i++) {
    const a = pb[i];
    if (a.length && !(quadInside(board.outline, boxCorners(poses[i], edgeBox(board.parts[i])), board.holes) &&
      withinFrame(board.outline, board.parts[i], poses[i]))) outside++;
    for (let j = i + 1; j < pb.length; j++) {
      if (board.parts[i].side !== board.parts[j].side) continue;
      const b = pb[j];
      if (a.length && b.length && quadOverlap(a, b).depth > 0.01) padOverlaps++;
      if (quadOverlap(bodies[i], bodies[j]).depth > 0.02) bodyOverlaps++;
    }
  }
  return { length, crossings, padOverlaps, bodyOverlaps, outside };
}
