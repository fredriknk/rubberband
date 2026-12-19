import { bounds, clipHalfplane, clipPolygon, cross, enters, rectangle, signedArea, TOL } from './constraint-geometry.ts';
import { glob, SIDES, type RawConstraints } from './constraint-schema.ts';
import { boxCorners, quadInside, segmentsCross, toWorld } from './geometry.ts';
import type { AccessClaim, CompiledAccess, Priority } from './intent.ts';
import { edgeRuns, type EdgeRun } from './rails.ts';
import type { Board, Box, Part, Pose, Pt } from './types.ts';

const EPS = 1e-8;
const origin = { x: 0, y: 0, rot: 0 };
const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
const minus = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const area = (p: Pt[]) => Math.abs(signedArea(p));
const ccw = (p: Pt[]) => signedArea(p) >= 0 ? p : p.slice().reverse();
const intersects = (a: Box, b: Box) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
const onSegment = (a: Pt, b: Pt, p: Pt) => Math.abs(cross(a, b, p)) < EPS && dot(minus(p, a), minus(p, b)) <= EPS;

export function accessPolygon(points: Pt[]): Pt[] | undefined {
  const p = points.filter((q, i) => Math.hypot(q.x - points.at(i - 1)!.x, q.y - points.at(i - 1)!.y) > EPS);
  if (p.length < 3 || area(p) < EPS) return;
  for (const [i, a] of p.entries()) {
    const b = p[(i + 1) % p.length];
    for (let j = i + 2; j < p.length; j++) {
      if (i === 0 && j === p.length - 1) continue;
      const c = p[j], d = p[(j + 1) % p.length];
      if (segmentsCross(a, b, c, d) || onSegment(a, b, c) || onSegment(a, b, d) ||
          onSegment(c, d, a) || onSegment(c, d, b)) return;
    }
  }
  return ccw(p);
}

export function resolveAccess(c: AccessClaim, part: Part, i: number, priority: Priority): CompiledAccess {
  const reach = c.reach ?? (c.edges || c.offsetMm !== undefined ? 'external' : undefined);
  const connector = part.connector;
  const v = c.direction ?? (c.entry === 'side' ? connector?.facing : undefined);
  const direction = v && { x: v.x / Math.hypot(v.x, v.y), y: v.y / Math.hypot(v.x, v.y) };
  const opening = direction && connector && dot(direction, connector.facing) > 1 - EPS ? connector.front : undefined;
  let polygon = c.envelope && accessPolygon(c.envelope);
  let defaulted: string | undefined;
  const missing: string[] = [];
  if (!polygon && c.entry === 'side') {
    if (!direction) missing.push('direction');
    if (opening === undefined) missing.push('opening plane (give envelope)');
    if (c.depthMm === undefined) missing.push('depthMm');
    if (c.widthMm === undefined) missing.push('widthMm');
    if (direction && opening !== undefined && c.depthMm !== undefined && c.widthMm !== undefined) {
      const { x, y } = direction;
      const b = part.body, center = (x * (b.y0 + b.y1) - y * (b.x0 + b.x1)) / 2;
      const at = (u: number, t: number) => ({ x: u * x - t * y, y: u * y + t * x });
      const lo = center - c.widthMm / 2, hi = center + c.widthMm / 2, end = opening + c.depthMm;
      polygon = [at(opening, lo), at(end, lo), at(end, hi), at(opening, hi)];
      defaulted = 'Default: the envelope is centered on the footprint body box. Give an explicit envelope to verify a required claim.';
    }
  } else if (!polygon) missing.push('envelope');
  if (polygon && c.entry === 'side' && reach === 'external' && !direction) missing.push('direction');
  const front = direction && (opening ?? (polygon && Math.min(...polygon.map(p => dot(p, direction)))));
  return { claim: c.id, part: i, side: part.side, priority, entry: c.entry, reach, direction, polygon, front, edges: c.edges,
    offsetMm: c.offsetMm, toleranceMm: c.toleranceMm ?? TOL, dimensionSource: c.dimensionSource, defaulted,
    unresolved: missing.length ? 'Missing access input: ' + missing.join(', ') + '.' : undefined,
    unsupported: c.entry === 'top' && reach === 'external' ? 'External top access needs the enclosure opening and height.' :
      c.heightMm === undefined ? undefined : 'Height-dependent access needs part and enclosure heights.' };
}

// Explicit envelopes can be concave. Use convex pieces to clip their intersection against concave board rings.
function convexPieces(polygon: Pt[]): Pt[][] {
  const p = ccw(polygon).filter((b, i, points) => Math.abs(cross(points.at(i - 1)!, b, points[(i + 1) % points.length])) > EPS);
  const out: Pt[][] = [];
  while (p.some((b, i) => cross(p.at(i - 1)!, b, p[(i + 1) % p.length]) < -EPS)) {
    const i = p.findIndex((b, i) => {
      const a = p.at(i - 1)!, c = p[(i + 1) % p.length];
      return cross(a, b, c) > EPS && p.every(q => q === a || q === b || q === c ||
        Math.min(cross(a, b, q), cross(b, c, q), cross(c, a, q)) < -EPS);
    });
    if (i < 0) break;
    out.push([p.at(i - 1)!, p[i], p[(i + 1) % p.length]]);
    p.splice(i, 1);
  }
  return [...out, p];
}

function framePoint(p: Pt, flip: boolean): Pt {
  return flip ? { x: p.x, y: -p.y } : p;
}

export function accessPoints(rule: CompiledAccess, side: Part['side'], at: Pose): Pt[] {
  return ccw((rule.polygon ?? []).map(p => {
    const q = framePoint(p, rule.side !== side);
    return toWorld(at, q.x, q.y);
  }));
}

export function accessRuns(runs: EdgeRun[], rule: CompiledAccess): EdgeRun[] {
  return rule.edges ? runs.filter(r => rule.edges!.some(e => dot(r.outward, SIDES[e]) > 1 - EPS)) : runs;
}

export const accessDirection = (rule: CompiledAccess, side: Part['side']) =>
  rule.direction && framePoint(rule.direction, rule.side !== side);

function reachesEdge(rule: CompiledAccess, runs: EdgeRun[], side: Part['side'], at: Pose, points: Pt[]) {
  const { front } = rule, v = accessDirection(rule, side);
  if (!v || front === undefined) return false;
  const facing = toWorld({ ...origin, rot: at.rot }, v.x, v.y);
  return runs.some(run => {
    const normal = dot(facing, run.outward);
    if (normal <= EPS) return false;
    const tolerance = rule.toleranceMm;
    if (rule.offsetMm !== undefined &&
        Math.abs(dot(minus(at, run.a), run.outward) + front * normal - rule.offsetMm) > tolerance) return false;
    const distance = (p: Pt) => dot(minus(p, run.a), run.outward);
    // Project along the opening direction. The finite edge sweeps a strip on its outer side.
    const tangent = dot(facing, run.tangent);
    const projected = (p: Pt) => dot(minus(p, run.a), run.tangent) * normal - distance(p) * tangent;
    const outside = clipHalfplane(points, p => distance(p) + TOL);
    return area(clipHalfplane(clipHalfplane(outside, projected), p => run.length * normal - projected(p))) > EPS;
  });
}

export interface AccessBlocker { ref: string; part?: number; overlapMm?: number }
export const describeAccess = (blockers: AccessBlocker[]) => blockers.map(b => b.ref +
  (b.overlapMm === undefined ? '' : ' (' + b.overlapMm.toFixed(2) + ' mm)')).join(', ');

const weights: Record<Priority, number> = { required: 1, strong: 1, moderate: 0.5, weak: 0.25 };
export const accessCost = (priority: Priority, edge: boolean, blockers: AccessBlocker[]) =>
  weights[priority] * ((edge ? 4 : 0) + blockers.reduce((sum, b) => sum + 1 + 4 * (b.overlapMm ?? 0), 0));

export class AccessLayout {
  private readonly board: Board;
  private readonly rings: { p: Pt[]; box: Box; sign: number }[];
  private readonly entries;
  private readonly keepouts;
  readonly hasRequired: boolean;

  constructor(board: Board) {
    this.board = board;
    const runs = edgeRuns(board.outline);
    this.rings = [board.outline, ...board.holes ?? []].map((p, i) => ({ p, box: bounds(p), sign: i ? -1 : 1 }));
    this.entries = (board.intent?.access ?? []).filter(r => r.polygon && !r.unresolved)
      .map(rule => ({ rule, runs: accessRuns(runs, rule), pieces: convexPieces(rule.polygon!) }));
    this.keepouts = ((board.constraints as RawConstraints | undefined)?.keepouts ?? []).map(k =>
      ({ ...k, points: k.points ?? rectangle(k), skip: k.except?.map(glob) ?? [] }));
    this.hasRequired = this.entries.some(e => hardAccess(e.rule));
  }

  private depth(pieces: Pt[][], region: Box, box: Box, at: Pose, tolerance: number): number {
    if (!intersects(region, bounds(boxCorners(at, box)))) return 0;
    const overlap = (inset: number) => {
      const quad = boxCorners(at, { x0: box.x0 + inset, x1: box.x1 - inset, y0: box.y0 + inset, y1: box.y1 - inset });
      return pieces.some(piece => {
        const intersection = clipPolygon(piece, quad);
        if (area(intersection) <= EPS) return false;
        if (quadInside(this.board.outline, quad, this.board.holes)) return true;
        const b = bounds(intersection);
        return this.rings.reduce((sum, ring) => sum + (intersects(b, ring.box) ?
          ring.sign * area(clipPolygon(ring.p, intersection)) : 0), 0) > EPS;
      });
    };
    let lo = tolerance, hi = Math.min(box.x1 - box.x0, box.y1 - box.y0) / 2;
    if (hi <= lo || !overlap(lo)) return 0;
    while (hi - lo > 0.001) {
      const mid = (hi + lo) / 2;
      if (overlap(mid)) lo = mid; else hi = mid;
    }
    return Math.max(0.001, Math.round(lo * 1000) / 1000);
  }

  findings(at: (i: number) => Pose, moved?: ReadonlySet<number>, include?: (i: number) => boolean, required = false) {
    const { parts } = this.board;
    return this.entries.flatMap(({ rule, runs, pieces }) => {
      const i = rule.part, owner = parts[i], movingOwner = !moved || moved.has(i);
      if ((required && !hardAccess(rule)) || (include && !include(i))) return [];
      const pose = at(i), points = accessPoints(rule, owner.side, pose), region = bounds(points);
      const world = pieces.length === 1 ? [points] : pieces.map(polygon => accessPoints({ ...rule, polygon }, owner.side, pose));
      const edge = movingOwner && rule.entry === 'side' && rule.reach === 'external' && !reachesEdge(rule, runs, owner.side, pose, points);
      const blockers: AccessBlocker[] = [];
      const check = (j: number) => {
        if (j === i || (include && !include(j))) return;
        const other = parts[j], boxes = owner.side === other.side ? [other.body] : other.through ?? [];
        if (!boxes.length) return;
        const position = at(j);
        let overlapMm = 0;
        for (const box of boxes) overlapMm = Math.max(overlapMm, this.depth(world, region, box, position, rule.toleranceMm));
        if (overlapMm) blockers.push({ ref: other.ref, part: j, overlapMm });
      };
      if (movingOwner) {
        parts.forEach((_, j) => check(j));
        for (const k of this.keepouts) if ((!k.side || k.side === 'both' || k.side === owner.side) &&
          intersects(region, k) && !k.skip.some(re => re.test(owner.ref)) && world.some(piece => enters(k.points, piece)))
          blockers.push({ ref: k.name ?? 'keepout' });
      } else if (moved) for (const j of moved) check(j);
      return [{ rule, points, edge, blockers }];
    });
  }
}

export const hardAccess = (r: CompiledAccess) => r.priority === 'required' && !r.defaulted;
