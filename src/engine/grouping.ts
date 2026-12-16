import type { SchematicHints } from './types.ts';

const NEAR_PULL = 0.08;
const SHEET_PULL = 0.035;
const SOFT_GAP = 0.4;
const D2R = Math.PI / 180;

interface Body { cx: number; cy: number; rot: number; hw: number; hh: number; area: number }
interface Near { a: number; b: number; weight: number }
interface Sheet { parts: number[]; radius: number; x: number; y: number }

function span(b: Body, x: number, y: number): number {
  const c = Math.cos(b.rot * D2R), s = Math.sin(b.rot * D2R);
  return b.hw * Math.abs(x * c - y * s) + b.hh * Math.abs(x * s + y * c);
}

function cost(gap: number): number {
  return gap > 0 ? gap * gap / (gap + SOFT_GAP) : 0;
}

function pull(gap: number): number {
  return gap > 0 ? 1 - (SOFT_GAP / (gap + SOFT_GAP)) ** 2 : 0;
}

export class SchematicGrouping {
  private readonly bodies: Body[];
  private readonly neighbours: Near[][];
  private readonly membership: (Sheet | undefined)[];
  private readonly sheets: Sheet[];
  private readonly near: Near[];

  constructor(hints: SchematicHints, bodies: Body[]) {
    this.bodies = bodies;
    this.near = hints.near.filter(({ a, b, weight }) => bodies[a] && bodies[b] && a !== b && weight > 0 && weight <= 1);
    this.neighbours = bodies.map(() => []);
    for (const pair of this.near) {
      this.neighbours[pair.a].push(pair);
      this.neighbours[pair.b].push(pair);
    }
    this.membership = bodies.map(() => undefined);
    this.sheets = [];
    for (const indices of hints.sheets) {
      const parts = [...new Set(indices)].filter(i => bodies[i] && !this.membership[i]);
      if (parts.length < 2) continue;
      const area = parts.reduce((sum, i) => sum + bodies[i].area, 0);
      const sheet = { parts, radius: 1.35 * Math.sqrt(area / Math.PI), x: 0, y: 0 };
      this.sheets.push(sheet);
      for (const i of parts) this.membership[i] = sheet;
    }
  }

  recenter(): void {
    for (const sheet of this.sheets) {
      let x = 0, y = 0;
      for (const i of sheet.parts) {
        x += this.bodies[i].cx;
        y += this.bodies[i].cy;
      }
      sheet.x = x / sheet.parts.length;
      sheet.y = y / sheet.parts.length;
    }
  }

  addForces(fx: Float64Array, fy: Float64Array, strength: number): void {
    this.recenter();
    for (const { a, b, weight } of this.near) {
      const A = this.bodies[a], B = this.bodies[b];
      const dx = B.cx - A.cx, dy = B.cy - A.cy, d = Math.hypot(dx, dy);
      if (d <= 2) continue;
      const x = dx / d, y = dy / d;
      const w = NEAR_PULL * weight * strength * pull(d - span(A, x, y) - span(B, x, y) - 2);
      fx[a] += w * x; fy[a] += w * y;
      fx[b] -= w * x; fy[b] -= w * y;
    }
    for (const sheet of this.sheets) for (const i of sheet.parts) {
      const b = this.bodies[i], dx = sheet.x - b.cx, dy = sheet.y - b.cy, d = Math.hypot(dx, dy);
      if (d <= sheet.radius) continue;
      const w = SHEET_PULL * strength * pull(d - sheet.radius) / d;
      fx[i] += w * dx; fy[i] += w * dy;
    }
  }

  /** Keep sheet centres fixed within a sweep so a move only touches its own bands. */
  local(parts: number[]): number {
    let total = 0;
    for (const i of parts) {
      const a = this.bodies[i], sheet = this.membership[i];
      if (sheet) total += SHEET_PULL * cost(Math.hypot(a.cx - sheet.x, a.cy - sheet.y) - sheet.radius);
      for (const pair of this.neighbours[i]) {
        if (pair.b === i && parts.includes(pair.a)) continue;
        const b = this.bodies[pair.a === i ? pair.b : pair.a];
        const dx = b.cx - a.cx, dy = b.cy - a.cy, d = Math.hypot(dx, dy);
        if (d <= 2) continue;
        const x = dx / d, y = dy / d;
        total += NEAR_PULL * pair.weight * cost(d - span(a, x, y) - span(b, x, y) - 2);
      }
    }
    return total;
  }
}
