import { boxCorners, inside, segmentsCross } from './geometry.ts';
import type { Box, Pt } from './types.ts';

export const TOL = 0.01;
export const angle = (r: number) => (r % 360 + 360) % 360;
export const angleError = (a: number, b: number) => Math.abs(angle(a - b + 180) - 180);
export const bounds = (p: Pt[]): Box => ({
  x0: Math.min(...p.map(q => q.x)), y0: Math.min(...p.map(q => q.y)),
  x1: Math.max(...p.map(q => q.x)), y1: Math.max(...p.map(q => q.y)),
});
export const rectangle = (b: Box) => boxCorners({ x: 0, y: 0, rot: 0 }, b);
export const cross = (a: Pt, b: Pt, p: Pt) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);

// Clip a possibly concave keepout to the inset body. Boundary contact has zero area.
export function clipPolygon(poly: Pt[], quad: Pt[]): Pt[] {
  for (let i = 0; i < quad.length && poly.length; i++) {
    const a = quad[i], b = quad[(i + 1) % quad.length];
    poly = clipHalfplane(poly, p => cross(a, b, p));
  }
  return poly;
}

export function clipHalfplane(poly: Pt[], distance: (p: Pt) => number): Pt[] {
  if (!poly.length) return poly;
  const clipped: Pt[] = [];
  let last = poly.at(-1)!, d = distance(last);
  for (const p of poly) {
    const e = distance(p);
    if ((d < 0) !== (e < 0)) {
      const t = d / (d - e);
      clipped.push({ x: last.x + t * (p.x - last.x), y: last.y + t * (p.y - last.y) });
    }
    if (e >= 0) clipped.push(p);
    last = p; d = e;
  }
  return clipped;
}

export const signedArea = (poly: Pt[]) => poly.reduce((sum, p, i) => sum + cross(poly[0], p, poly[(i + 1) % poly.length]), 0) / 2;
export const enters = (poly: Pt[], quad: Pt[]) => Math.abs(signedArea(clipPolygon(poly, quad))) * 2 > 1e-9;

function pointSegment(p: Pt, a: Pt, b: Pt): number {
  const x = b.x - a.x, y = b.y - a.y, d = x * x + y * y;
  const t = d ? Math.max(0, Math.min(1, ((p.x - a.x) * x + (p.y - a.y) * y) / d)) : 0;
  return (p.x - a.x - t * x) ** 2 + (p.y - a.y - t * y) ** 2;
}

export function polygonDistance(a: Pt[], b: Pt[], stop = 0): number {
  if (inside(a, b[0].x, b[0].y) || inside(b, a[0].x, a[0].y)) return 0;
  let best = Infinity;
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) {
    const p = a[i], q = a[(i + 1) % a.length], u = b[j], v = b[(j + 1) % b.length];
    if (segmentsCross(p, q, u, v)) return 0;
    best = Math.min(best, pointSegment(p, u, v), pointSegment(u, p, q));
    if (best < stop * stop) return Math.sqrt(best);
  }
  return Math.sqrt(best);
}
