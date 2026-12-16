import { COURTYARD_AIR, boxCorners, inside, segmentsCross } from './geometry.ts';
import type { Board, Part, Pose, Pt } from './types.ts';
import { isMountingHole, roleOverrides } from './roles.ts';

const EPS = 1e-7;
export const bounds = (points: Pt[]) => ({
  x0: Math.min(...points.map(p => p.x)), x1: Math.max(...points.map(p => p.x)),
  y0: Math.min(...points.map(p => p.y)), y1: Math.max(...points.map(p => p.y)),
});
export const centreOf = (points: Pt[]): Pt => {
  const b = bounds(points);
  return { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 };
};
export const signedArea = (ring: Pt[]): number => {
  const origin = ring[0];
  return ring.reduce((sum, a, i) => {
    const b = ring[(i + 1) % ring.length];
    return sum + (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
  }, 0) / 2;
};
export const boardArea = (board: Board): number =>
  Math.abs(signedArea(board.outline)) - (board.holes ?? []).reduce((a, h) => a + Math.abs(signedArea(h)), 0);

export const isPinned = (part: Part, prefixes: string[] = [], role?: string, moveMountingHoles = false): boolean =>
  part.locked || prefixes.some(prefix => prefix && part.ref.startsWith(prefix)) ||
  (!moveMountingHoles && (role === undefined ? isMountingHole(part) : role === 'mounting-hole'));

// Match export.py's coordinate precision at the split.
const far = (value: number, centre: number) => value > centre + 0.00005;
export const squeezePoint = <T extends Pt>(p: T, c: Pt, dx: number, dy: number): T =>
  ({ ...p, x: p.x - (far(p.x, c.x) ? dx : 0), y: p.y - (far(p.y, c.y) ? dy : 0) });

const add = <T extends Pt>(p: T, d: Pt): T => ({ ...p, x: p.x + d.x, y: p.y + d.y });
const edges = (p: Pt[]) => p.map((a, i) => [a, p[(i + 1) % p.length]] as const);
const on = (p: Pt, a: Pt, b: Pt) =>
  p.x >= Math.min(a.x, b.x) - EPS && p.x <= Math.max(a.x, b.x) + EPS &&
  p.y >= Math.min(a.y, b.y) - EPS && p.y <= Math.max(a.y, b.y) + EPS &&
  Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) <= EPS;
const meets = (a: Pt, b: Pt, c: Pt, d: Pt) =>
  segmentsCross(a, b, c, d) || on(a, c, d) || on(b, c, d) || on(c, a, b) || on(d, a, b);
const covers = (outer: Pt[], p: Pt) =>
  inside(outer, p.x, p.y) || edges(outer).some(([a, b]) => on(p, a, b));

function cutsFeature(before: Pt[], after: Pt[], poly: Pt[], moved: Pt[], allowOverhang: boolean): boolean {
  if (moved.some((p, i) => !covers(after, p) && (!allowOverhang || covers(before, poly[i])))) return true;
  const old = edges(before), original = edges(poly), boundary = edges(after);
  return edges(moved).some(([a, b], i) => boundary.some(([c, d], j) => {
    if (!allowOverhang) return meets(a, b, c, d);
    return segmentsCross(a, b, c, d) && !segmentsCross(...original[i], ...old[j]);
  }));
}

function rigidOffset(points: Pt[], c: Pt, dx: number, dy: number): Pt {
  const b = bounds(points);
  return { x: far(b.x0, c.x) ? -dx : 0, y: far(b.y0, c.y) ? -dy : 0 };
}

function validOutline(before: Pt[], after: Pt[]): boolean {
  if (after.length < 3 || signedArea(before) * signedArea(after) <= 0) return false;
  const segments = edges(after);
  return segments.every(([a, b], i) => {
    const c = before[i], d = before[(i + 1) % before.length];
    if (Math.hypot(a.x - b.x, a.y - b.y) <= EPS ||
        (b.x - a.x) * (d.x - c.x) < -EPS || (b.y - a.y) * (d.y - c.y) < -EPS) return false;
    return segments.slice(i + 2).every(([u, v], j) =>
      (i === 0 && i + j + 2 === segments.length - 1) || !meets(a, b, u, v));
  });
}

type Feature = { polygons: Pt[][]; offset: Pt; side?: Part['side']; through?: Pt[][] };

function collide(a: Pt[], b: Pt[], offset: Pt): boolean {
  const ae = edges(a), be = edges(b);
  if (inside(a, b[0].x, b[0].y) || inside(b, a[0].x, a[0].y)) return true;
  // Under translation, the first contact is a vertex meeting an edge. Check
  // the full motion so a small feature cannot jump past another one.
  const reverse = { x: -offset.x, y: -offset.y };
  return ae.some(([p, q]) => be.some(([u, v]) => meets(p, q, u, v))) ||
    a.some(p => be.some(([u, v]) => meets(p, add(p, offset), u, v))) ||
    b.some(p => ae.some(([u, v]) => meets(p, add(p, reverse), u, v)));
}

/** Squeeze one board, keeping all fixed features rigid and using the same split for every start. */
export function shrinkBoard(board: Board, dx: number, dy: number, prefixes: string[] = [], moveMountingHoles = false): Board | null {
  if (![dx, dy].every(n => Number.isFinite(n) && n >= 0) || board.outline.length < 3) return null;
  if (!dx && !dy) return board;
  const centre = centreOf(board.outline);
  const outline = board.outline.map(p => squeezePoint(p, centre, dx, dy));
  if (!validOutline(board.outline, outline)) return null;

  const features: Feature[] = (board.holes ?? []).map(h => ({
    polygons: [h], offset: rigidOffset(h, centre, dx, dy),
  }));
  const holes = features.map(f => f.polygons[0].map(p => add(p, f.offset)));
  const roles = roleOverrides(board);
  const fixed = board.parts.map((part, i) => {
    if (!isPinned(part, prefixes, roles[i], moveMountingHoles)) return;
    const pose = board.starts.human[i], body = boxCorners(pose, part.body);
    const through = (part.through ?? []).map(box => boxCorners(pose, box));
    const pads = part.pads.map(p => boxCorners(pose, {
      x0: p.x - p.w / 2, x1: p.x + p.w / 2, y0: p.y - p.h / 2, y1: p.y + p.h / 2,
    }));
    const polygons = [body, ...through, ...pads];
    const offset = rigidOffset(polygons.flat(), centre, dx, dy);
    features.push({ polygons, offset, side: part.side, through });
    return add(pose, offset);
  });

  for (let i = 0; i < features.length; i++) {
    const a = features[i];
    for (const poly of a.polygons) {
      const moved = poly.map(p => add(p, a.offset));
      // Connector courtyards may already overhang an edge.
      if (cutsFeature(board.outline, outline, poly, moved, a.side !== undefined)) return null;
    }
    for (const b of features.slice(i + 1)) {
      const relative = { x: a.offset.x - b.offset.x, y: a.offset.y - b.offset.y };
      if (!relative.x && !relative.y) continue;
      if (a.polygons.some(p => b.polygons.some(q =>
        (a.side === undefined || b.side === undefined || a.side === b.side ||
          a.through?.includes(p) || b.through?.includes(q)) &&
        collide(p, q, relative)))) return null;
    }
  }
  const starts = Object.fromEntries(Object.entries(board.starts).map(([name, poses]) =>
    [name, poses.map((p, i) => fixed[i] ?? squeezePoint(p, centre, dx, dy))]));
  return { ...board, outline, holes, starts };
}

/**
 * Bound packing by the area each part must occupy on the board: its whole body, or only
 * the part within the pads when it may overhang. Courtyard air may always overhang.
 */
export function obviouslyTooSmall(board: Board, gap: number): boolean {
  const b = bounds(board.outline);
  const padding = Math.SQRT2 * gap + 2 * Math.SQRT2 * COURTYARD_AIR;
  const available = (b.x1 - b.x0 + padding) * (b.y1 - b.y0 + padding);
  return (['F', 'B'] as const).some(side => board.parts.reduce((sum, p) => {
    if (p.side !== side || p.connector) return sum;
    const pads = p.pads.length && p.overhangs ? bounds(p.pads.flatMap(q => [
      { x: q.x - q.w / 2, y: q.y - q.h / 2 }, { x: q.x + q.w / 2, y: q.y + q.h / 2 },
    ])) : p.body;
    const w = Math.min(p.body.x1, pads.x1) - Math.max(p.body.x0, pads.x0);
    const h = Math.min(p.body.y1, pads.y1) - Math.max(p.body.y0, pads.y0);
    return w > 0 && h > 0 ? sum + (w + gap) * (h + gap) : sum;
  }, 0) > available + EPS);
}

/** Width and height of the board including every part body that sticks out over its edge. */
export function overallSize(board: Board, poses: Pose[]): { width: number; height: number } {
  const b = bounds([...board.outline, ...board.parts.flatMap((p, i) => {
    const air = Math.min(COURTYARD_AIR, (p.body.x1 - p.body.x0) / 2, (p.body.y1 - p.body.y0) / 2);
    return boxCorners(poses[i], { x0: p.body.x0 + air, y0: p.body.y0 + air, x1: p.body.x1 - air, y1: p.body.y1 - air });
  })]);
  return { width: b.x1 - b.x0, height: b.y1 - b.y0 };
}

export interface Reduction { dx: number; dy: number }
export interface SearchOptions {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  step: number;
  axis: 'both' | 'x' | 'y';
  /** Sizes to judge at the same time, default 1. */
  probes?: number;
}
export interface Accepted<T> { reduction: Reduction; result: T }
export interface Judgement<T> { result: T | null; retry?: boolean }

/** Search the diagonal by increasing area reduction, then probe both axes independently. */
export async function searchSizes<T>(options: SearchOptions, judge: (
  size: Reduction, retry: number, warm: Accepted<T> | null,
) => Promise<Judgement<T>>, remainingArea?: (entry: Accepted<T>) => number): Promise<Accepted<T> | null> {
  const { width, height, minWidth, minHeight, step, axis } = options;
  const nx = axis === 'y' ? 0 : Math.max(0, Math.floor((width - minWidth + EPS) / step));
  const ny = axis === 'x' ? 0 : Math.max(0, Math.floor((height - minHeight + EPS) / step));
  const probes = Math.max(1, options.probes ?? 1);
  const seen = new Map<string, Promise<Accepted<T> | null>>();
  const ask = (x: number, y: number, warm: Accepted<T> | null) => {
    const key = `${x},${y}`;
    const known = seen.get(key);
    if (known) return known;
    const judged = (async () => {
      const reduction = { dx: x * step, dy: y * step };
      let attempt = await judge(reduction, 0, warm);
      if (attempt.result === null && attempt.retry !== false) attempt = await judge(reduction, 1, warm);
      return attempt.result === null ? null : { reduction, result: attempt.result };
    })();
    seen.set(key, judged);
    return judged;
  };
  const original = await ask(0, 0, null);
  if (!original) return null;

  // Long dimension sets the diagonal grid. Each step reduces its dimension
  // by step and shrinks the other by about the same fraction of its width.
  const diagonal = (i: number): [number, number] =>
    [Math.min(nx, Math.round(i * width / Math.max(width, height))),
      Math.min(ny, Math.round(i * height / Math.max(width, height)))];
  const maxDiagonal = Math.max(Math.ceil(nx * Math.max(width, height) / width),
    Math.ceil(ny * Math.max(width, height) / height));
  /** Largest accepted index and its result. Every round judges several sizes between the best pass and the nearest failure. */
  const line = async (limit: number, from: Accepted<T>, point: (i: number) => [number, number]) => {
    let low = 0, high = limit + 1, found = from;
    let reach = Math.min(limit, Math.max(2, Math.ceil(limit * 0.12)));
    while (high - low > 1) {
      // Until something fails, look ahead from small steps to large; then split the remaining gap evenly.
      const tries = new Set<number>();
      for (let k = 0; k < probes; k++) {
        if (high > limit) { tries.add(Math.min(limit, reach)); reach *= 2; }
        else tries.add(low + Math.round((high - low) * (k + 1) / (probes + 1)));
      }
      const indexes = [...tries].filter(n => n > low && n < high);
      if (!indexes.length) indexes.push((low + high) >> 1);
      const warm = found;
      const results = await Promise.all(indexes.map(async n => ({ n, accepted: await ask(...point(n), warm) })));
      // A failure below a pass was bad luck: a smaller board did work.
      const pass = results.filter(r => r.accepted).at(-1);
      if (pass) { low = pass.n; found = pass.accepted!; }
      high = Math.min(high, ...results.filter(r => !r.accepted && r.n > low).map(r => r.n));
    }
    return { index: low, found };
  };
  const { index, found: anchor } = await line(maxDiagonal, original, diagonal);
  const [x, y] = diagonal(index);
  // Explore both ways around the diagonal endpoint. Each probe grows only
  // one reduction, and the final choice uses the actual remaining area.
  const [xFirst, yFirst] = await Promise.all([(async () => {
    const wide = await line(nx - x, anchor, i => [x + i, y]);
    return (await line(ny - y, wide.found, i => [x + wide.index, y + i])).found;
  })(), (async () => {
    const tall = await line(ny - y, anchor, i => [x, y + i]);
    return (await line(nx - x, tall.found, i => [x + i, y + tall.index])).found;
  })()]);
  const area = remainingArea ?? ((entry: Accepted<T>) =>
    (width - entry.reduction.dx) * (height - entry.reduction.dy));
  return area(xFirst) <= area(yFirst) ? xFirst : yFirst;
}
