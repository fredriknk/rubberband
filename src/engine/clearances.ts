import { bounds, polygonDistance, rectangle, TOL } from './constraint-geometry.ts';
import { toWorld } from './geometry.ts';
import type { Board, Pad, Part, Pose, Pt } from './types.ts';

export interface CopperPair {
  a: number; b: number; pads: [Pad, Pad]; distance: number; drc: number; rule: 'isolation' | 'clearances';
  shapes: ShapePair[]; reach: number; bodyGap: number;
}
interface Shape { points: Pt[]; inset: number; radius: number }
type ShapePair = [Shape, Shape];
export interface Isolation { nets: string[]; from: string[]; distance: number }

function shapes(part: Part, pad: Pad) {
  const layers: Record<string, Pt[][]> = pad.copper ?? {};
  if (pad.copper === undefined) {
    const poly = rectangle({ x0: pad.x - pad.w / 2, x1: pad.x + pad.w / 2, y0: pad.y - pad.h / 2, y1: pad.y + pad.h / 2 });
    layers[part.side] = [poly];
    if (pad.through ?? part.through?.some(b => pad.x >= b.x0 && pad.x <= b.x1 && pad.y >= b.y0 && pad.y <= b.y1))
      layers[part.side === 'F' ? 'B' : 'F'] = [poly];
  }
  return Object.fromEntries(Object.entries(layers).map(([layer, polys]) => [layer, polys.map(points => {
    const { x0, y0, x1, y1 } = bounds(points), body = part.body;
    return { points, inset: Math.min(x0 - body.x0, y0 - body.y0, body.x1 - x1, body.y1 - y1),
      radius: Math.max(...points.map(p => Math.hypot(p.x, p.y))) };
  })]));
}

export function copperPairs(board: Board, rules: Isolation[]): CopperPair[] {
  if (!rules.length && !Object.keys(board.clearances ?? {}).length) return [];
  const byNet = new Map<string, { part: number; pad: Pad; layers: Record<string, Shape[]> }[]>();
  board.parts.forEach((part, i) => part.pads.forEach(pad => {
    const layers = shapes(part, pad);
    if (!Object.keys(layers).length) return;
    if (!byNet.has(pad.net)) byNet.set(pad.net, []);
    byNet.get(pad.net)!.push({ part: i, pad, layers });
  }));
  const limits = new Map<string, Map<string, number>>();
  const add = (a: string, b: string, distance: number) => {
    if (a === b || !byNet.has(a) || !byNet.has(b)) return;
    const [first, second] = a < b ? [a, b] : [b, a];
    if (!limits.has(first)) limits.set(first, new Map());
    const row = limits.get(first)!;
    row.set(second, Math.max(distance, row.get(second) ?? 0));
  };
  for (const r of rules) for (const a of r.nets) for (const b of r.from) add(a, b, r.distance);
  for (const [a, clearance] of Object.entries(board.clearances ?? {})) if (clearance > 0)
    for (const b of byNet.keys()) add(a, b, 0);
  const out: CopperPair[] = [];
  for (const [a, row] of limits) for (const [b, isolation] of row) {
    const clearance = Math.max(board.clearances?.[a] ?? 0, board.clearances?.[b] ?? 0);
    // KiCad's isolation checker allows 0.01 mm, but DRC needs the net class clearance.
    const distance = Math.max(clearance, isolation - TOL);
    if (distance <= 0) continue;
    for (const p of byNet.get(a)!) for (const q of byNet.get(b)!) {
      if (p.part === q.part) continue;
      const pairs: ShapePair[] = [];
      for (const layer of Object.keys(p.layers)) for (const u of p.layers[layer])
        for (const v of q.layers[layer] ?? []) pairs.push([u, v]);
      if (!pairs.length) continue;
      // The exported polygons approximate copper from the inside by up to 0.001 mm per pad.
      const drc = Math.max(distance, clearance && p.pad.copper && q.pad.copper ? clearance + 0.003 : 0);
      out.push({ a: p.part, b: q.part, pads: [p.pad, q.pad], distance, drc,
        rule: isolation - TOL >= clearance ? 'isolation' : 'clearances', shapes: pairs,
        reach: Math.max(...pairs.map(([u, v]) => u.radius + v.radius + drc)),
        bodyGap: Math.max(...pairs.map(([u, v]) => u.inset >= 0 && v.inset >= 0 ? drc - u.inset - v.inset : Infinity)),
      });
    }
  }
  return out;
}

export function copperViolation(pair: CopperPair, a: Pose, b: Pose, guaranteedGap = -Infinity, drc = false): number | undefined {
  const limit = drc ? pair.drc : pair.distance;
  const d = Math.hypot(a.x - b.x, a.y - b.y);
  for (const [u, v] of pair.shapes) {
    if (d >= u.radius + v.radius + limit ||
      u.inset >= 0 && v.inset >= 0 && u.inset + v.inset + guaranteedGap >= limit) continue;
    const p = u.points.map(q => toWorld(a, q.x, q.y)), q = v.points.map(q => toWorld(b, q.x, q.y));
    const x = bounds(p), y = bounds(q);
    if (Math.max(x.x0 - y.x1, y.x0 - x.x1, x.y0 - y.y1, y.y0 - x.y1) >= limit) continue;
    const gap = polygonDistance(p, q, drc ? limit - 1e-9 : 0);
    if (gap + 1e-9 < limit) return gap;
  }
}
