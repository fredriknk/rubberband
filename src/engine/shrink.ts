import { COURTYARD_AIR, boxCorners, inside, segmentsCross } from './geometry.ts';
import type { Board, Box, Part, Pose, Pt } from './types.ts';
import type { Edge, Keepout, RawConstraints } from './constraint-schema.ts';
import { glob } from './constraint-schema.ts';
import { isMountingHole, roleOverrides } from './roles.ts';
import { angleError, enters, rectangle } from './constraint-geometry.ts';
import { connectorRails, edgeRuns, railDistance } from './rails.ts';

const EPS = 1e-7;
export const bounds = (points: Pt[]) => ({
  x0: Math.min(...points.map(p => p.x)), x1: Math.max(...points.map(p => p.x)),
  y0: Math.min(...points.map(p => p.y)), y1: Math.max(...points.map(p => p.y)),
});
export const centreOf = (points: Pt[]): Pt => {
  const b = bounds(points);
  return { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 };
};
const signedArea = (ring: Pt[]): number => {
  const origin = ring[0];
  return ring.reduce((sum, a, i) => {
    const b = ring[(i + 1) % ring.length];
    return sum + (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
  }, 0) / 2;
};
export const boardArea = (board: Board): number =>
  Math.abs(signedArea(board.outline)) - (board.holes ?? []).reduce((a, h) => a + Math.abs(signedArea(h)), 0);

const isPinned = (part: Part, prefixes: string[] = [], role?: string, moveMountingHoles = false): boolean =>
  part.locked || prefixes.some(prefix => prefix && part.ref.startsWith(prefix)) ||
  (!moveMountingHoles && (role === undefined ? isMountingHole(part) : role === 'mounting-hole'));

// Match export.py's coordinate precision at the split.
const far = (value: number, centre: number) => value > centre + 0.00005;
const DEFAULT_EDGES: Edge[] = ['right', 'bottom'];
const IU = 1_000_000;
const rounded = (mm: number) => Math.round(mm * IU) / IU;
export function edgeMoves(dx: number, dy: number, edges = DEFAULT_EDGES) {
  const split = (d: number, near: Edge, far: Edge) => {
    const a = edges.includes(near), b = edges.includes(far);
    const first = a ? b ? Math.floor(Math.round(d * IU) / 2) / IU : d : 0;
    return [first, b ? rounded(d - first) : 0] as const;
  };
  const [left, right] = split(rounded(dx), 'left', 'right');
  const [top, bottom] = split(rounded(dy), 'top', 'bottom');
  return { left, right, top, bottom };
}
type EdgeMoves = ReturnType<typeof edgeMoves>;

export const squeezePoint = <T extends Pt>(p: T, c: Pt, m: EdgeMoves): T =>
  ({ ...p, x: p.x + (far(p.x, c.x) ? -m.right : m.left), y: p.y + (far(p.y, c.y) ? -m.bottom : m.top) });

// Board-level areas lose the same strips as the outline.
function resizeAreas(board: Board, centre: Pt, transition: EdgeMoves, moves: Map<string, Pt>): Partial<Board> {
  // An area across the middle and narrower than the strip stays whole, like a cutout there.
  const follow = (r: Box) => {
    const stays = (lo: number, hi: number, c: number, strip: number) => !far(lo, c) && far(hi, c) && hi - lo <= strip + EPS;
    const x = stays(r.x0, r.x1, centre.x, transition.left + transition.right);
    const y = stays(r.y0, r.y1, centre.y, transition.top + transition.bottom);
    return (p: Pt) => {
      const q = squeezePoint({ x: p.x, y: p.y }, centre, transition);
      return { x: x ? p.x : q.x, y: y ? p.y : q.y };
    };
  };
  const box = <T extends Box>(r: T, transform = follow(r)): T => {
    const a = transform({ x: r.x0, y: r.y0 }), b = transform({ x: r.x1, y: r.y1 });
    return { ...r, x0: a.x, y0: a.y, x1: b.x, y1: b.y };
  };
  const keepout = (r: Keepout, transform = follow(r)) =>
    ({ ...box(r, transform), ...(r.points && { points: r.points.map(transform) }) });
  const raw = board.constraints as RawConstraints | undefined;
  const constraints = raw && { ...raw,
    ...(raw.regions && { regions: Object.fromEntries(Object.entries(raw.regions).map(([ref, r]) => [ref, box(r)])) }),
    ...(raw.keepouts && { keepouts: raw.keepouts.map(r => keepout(r)) }),
  };
  const referenceBodies = board.parts.map((p, i) => {
    const at = board.starts.human[i], offset = moves.get(p.id);
    return boxCorners(offset ? add(at, offset) : at, p.body);
  });
  const boardAreas = new Map<string, Keepout>();
  const ruleAreas = board.ruleAreas?.map(z => {
    const move = z.owner ? moves.get(z.owner) : undefined;
    if (z.owner && !move) return z;
    const shift = move && ((p: Pt) => add(p, move));
    const keepouts = z.keepouts.map(r => {
      const next = keepout(r, shift);
      if (z.owner) return next;
      const poly = next.points ?? rectangle(next);
      const except = board.parts.flatMap((p, i) =>
        (!next.side || next.side === 'both' || next.side === p.side) && enters(poly, referenceBodies[i]) ? [p.ref] : []);
      const area = { ...next, except: except.length ? except : undefined };
      boardAreas.set(JSON.stringify(r), area);
      return area;
    });
    return { ...z, points: z.points?.map(shift ?? follow(bounds(z.points))), keepouts };
  });
  return { constraints,
    keepouts: board.keepouts?.map(r => boardAreas.get(JSON.stringify(r)) ??
      (r.name === 'copper text' || r.name === 'copper graphic' ? r : keepout(r))),
    ruleAreas,
  };
}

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

function rigidOffset(points: Pt[], c: Pt, m: EdgeMoves): Pt {
  const b = bounds(points);
  return {
    x: m.right && far(b.x0, c.x) ? -m.right : m.left && !far(b.x1, c.x) ? m.left : 0,
    y: m.bottom && far(b.y0, c.y) ? -m.bottom : m.top && !far(b.y1, c.y) ? m.top : 0,
  };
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

type Feature = { label: string; polygons: Pt[][]; offset: Pt; side?: Part['side']; through?: Pt[][] };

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
export function shrinkBoard(board: Board, dx: number, dy: number, prefixes: string[] = [], moveMountingHoles = false,
  options: { edges?: Edge[]; pinned?: boolean[]; groups?: number[][]; reject?: (reason: string) => void } = {}): Board | null {
  const fail = (reason: string) => { options.reject?.(reason); return null; };
  if (![dx, dy].every(n => Number.isFinite(n) && n >= 0) || board.outline.length < 3) return fail('Invalid board size');
  if (!dx && !dy) return board;
  const centre = centreOf(board.outline);
  const transition = edgeMoves(dx, dy, options.edges);
  if (rounded(transition.left + transition.right) !== rounded(dx) ||
      rounded(transition.top + transition.bottom) !== rounded(dy)) return fail('No movable edge on a requested axis');
  const outline = board.outline.map(p => squeezePoint(p, centre, transition));
  if (!validOutline(board.outline, outline)) return fail('The Edge.Cuts outline would fold or cross itself');

  const features: Feature[] = (board.holes ?? []).map((h, i) => ({
    label: 'Cutout ' + (i + 1), polygons: [h], offset: rigidOffset(h, centre, transition),
  }));
  const holes = features.map(f => f.polygons[0].map(p => add(p, f.offset)));
  const roles = roleOverrides(board);
  const raw = board.constraints as RawConstraints | undefined;
  const matches = (part: Part, patterns: string[]) => patterns.some(pattern => glob(pattern).test(part.ref));
  const pinned = options.pinned ?? board.parts.map((part, i) =>
    isPinned(part, prefixes, roles[i], moveMountingHoles) || matches(part, raw?.fixed ?? []));
  const groups = options.groups ?? (raw?.lockedGroups ?? []).map(patterns =>
    board.parts.flatMap((p, i) => matches(p, patterns) ? [i] : []));
  const geometry = board.parts.map((part, i) => {
    const pose = board.starts.human[i], body = boxCorners(pose, part.body);
    const through = (part.through ?? []).map(box => boxCorners(pose, box));
    const pads = part.pads.map(p => boxCorners(pose, {
      x0: p.x - p.w / 2, x1: p.x + p.w / 2, y0: p.y - p.h / 2, y1: p.y + p.h / 2,
    }));
    const polygons = [body, ...through, ...pads];
    return { label: part.ref, polygons, side: part.side, through };
  });
  const grouped = new Set(groups.flat()), moves = new Map<string, Pt>();
  const stationary = new Set<number>();
  for (const group of [...groups.filter(g => g.length), ...board.parts.flatMap((_, i) =>
    pinned[i] && !grouped.has(i) ? [[i]] : [])]) {
    const offset = rigidOffset(group.flatMap(i => geometry[i].polygons.flat()), centre, transition);
    const held = group.some(i => pinned[i]);
    for (const i of group) {
      moves.set(board.parts[i].id, offset);
      if (held) {
        stationary.add(i);
        features.push({ ...geometry[i], offset });
      }
    }
  }

  for (let i = 0; i < features.length; i++) {
    const a = features[i];
    for (const poly of a.polygons) {
      const moved = poly.map(p => add(p, a.offset));
      // Connector courtyards may already overhang an edge.
      if (cutsFeature(board.outline, outline, poly, moved, a.side !== undefined))
        return fail(a.label + ' would cross the resized outline');
    }
    for (const b of features.slice(i + 1)) {
      const relative = { x: a.offset.x - b.offset.x, y: a.offset.y - b.offset.y };
      if (!relative.x && !relative.y) continue;
      if (a.polygons.some(p => b.polygons.some(q =>
        (a.side === undefined || b.side === undefined || a.side === b.side ||
          a.through?.includes(p) || b.through?.includes(q)) &&
        collide(p, q, relative)))) return fail(a.label + ' would collide with ' + b.label);
    }
  }
  const starts = Object.fromEntries(Object.entries(board.starts).map(([name, poses]) =>
    [name, poses.map((p, i) => {
      const offset = moves.get(board.parts[i].id);
      return offset ? add(stationary.has(i) ? board.starts.human[i] : p, offset) :
        squeezePoint(p, centre, transition);
    })]));
  return { ...board, ...resizeAreas(board, centre, transition, moves), outline, holes, starts };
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

export function connectorSpacing(board: Board, poses: Pose[], minimum: number): string | undefined {
  if (!minimum) return;
  for (const run of edgeRuns(board.outline)) {
    const spans = board.parts.flatMap((part, i) => {
      if (!part.connector) return [];
      const at = poses[i];
      const [rail] = connectorRails([run], part);
      if (!rail || angleError(at.rot, rail.rot) > 0.1) return [];
      const along = railDistance(rail, at);
      const across = (at.x - rail.origin.x) * run.outward.x + (at.y - rail.origin.y) * run.outward.y;
      if (Math.abs(across) > 1 || along < 0 || along > run.length) return [];
      const extent = boxCorners(at, part.body).map(p => railDistance(rail, p));
      return [{ part, lo: Math.min(...extent), hi: Math.max(...extent) }];
    }).sort((a, b) => a.lo - b.lo);
    for (const side of ['F', 'B']) {
      const sameSide = spans.filter(s => s.part.side === side);
      for (let i = 1; i < sameSide.length; i++) {
        const a = sameSide[i - 1], b = sameSide[i];
        const gap = b.lo - a.hi;
        if (gap < minimum - EPS)
          return `${a.part.ref} and ${b.part.ref} have ${gap.toFixed(2)} mm between bodies on the same edge. Need ${minimum} mm`;
      }
    }
  }
}

export interface Reduction { dx: number; dy: number }
export interface SearchOptions {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  step: number;
  axis: 'both' | 'x' | 'y' | 'fixed-aspect';
  edges?: Edge[];
  /** Sizes to judge at the same time, default 1. */
  probes?: number;
}
export interface Accepted<T> { reduction: Reduction; result: T }
export interface Judgement<T> { result: T | null; retry?: boolean }

export function sizeGrid({ width, height, minWidth, minHeight, step, axis, edges = DEFAULT_EDGES }: SearchOptions) {
  const max = (length: number, minimum: number, increment: number) =>
    Math.max(0, Math.floor((length - minimum + EPS) / increment));
  const horizontal = axis !== 'y' && edges.some(e => e === 'left' || e === 'right');
  const vertical = axis !== 'x' && edges.some(e => e === 'top' || e === 'bottom');
  const longest = Math.max(width, height);
  const sx = axis === 'fixed-aspect' ? step * width / longest : step;
  const sy = axis === 'fixed-aspect' ? step * height / longest : step;
  const nx = horizontal ? max(width, minWidth, sx) : 0;
  const ny = vertical ? max(height, minHeight, sy) : 0;
  return { nx, ny, sx, sy };
}

/** Search the diagonal by increasing area reduction, then probe both axes independently. */
export async function searchSizes<T>(options: SearchOptions, judge: (
  size: Reduction, retry: number, warm: Accepted<T> | null,
) => Promise<Judgement<T>>, remainingArea?: (entry: Accepted<T>) => number,
  warmKey?: (entry: Accepted<T> | null) => string): Promise<Accepted<T> | null> {
  const { width, height, axis } = options;
  const { nx, ny, sx, sy } = sizeGrid(options);
  const probes = Math.max(1, options.probes ?? 1);
  const seen = new Map<string, Promise<Accepted<T> | null>>();
  const ask = (x: number, y: number, warm: Accepted<T> | null) => {
    const key = `${x},${y}${warmKey ? ':' + warmKey(warm) : ''}`;
    const known = seen.get(key);
    if (known) return known;
    const judged = (async () => {
      const reduction = { dx: rounded(x * sx), dy: rounded(y * sy) };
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
  if (axis === 'fixed-aspect') return (await line(Math.min(nx, ny), original, i => [i, i])).found;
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
