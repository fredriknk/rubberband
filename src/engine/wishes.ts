import { angleError, polygonDistance } from './constraint-geometry.ts';
import type { CompiledConstraints, WishRule } from './constraints.ts';
import { boxCorners, quadOverlap, toWorld } from './geometry.ts';
import { groupingPressure } from './grouping.ts';
import type { Board, Pose } from './types.ts';

export interface WishResult { rule: WishRule['rule']; parts: string[]; name?: string; measured: number; wanted: number; ok: boolean }
const smoothCost = (x: number) => x > 0 ? x * x / (x + 0.4) : 0;

function measure(board: Board, rule: WishRule, pose: (i: number) => Pose, report = false) {
  const p = rule.parts.map(pose);
  if (rule.rule === 'antenna' || rule.rule === 'apart' && rule.strength) {
    const a = rule.box ?? board.parts[rule.parts[0]].body, b = board.parts[rule.parts[1]].body;
    const radius = (q: typeof a) => Math.hypot(Math.max(Math.abs(q.x0), Math.abs(q.x1)), Math.max(Math.abs(q.y0), Math.abs(q.y1)));
    const wanted = rule.distance ?? 0;
    const distance = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
    if (!report && distance >= radius(a) + radius(b) + wanted) return { measured: rule.box ? 0 : distance, wanted, ok: true, cost: 0 };
    const A = boxCorners(p[0], a), B = boxCorners(p[1], b);
    const measured = rule.box ? Math.max(0, quadOverlap(A, B).depth) : polygonDistance(A, B);
    const error = rule.box ? measured : wanted - measured;
    return { measured, wanted, ok: error <= 0.01, cost: (rule.box ? 16 : 0.25) * smoothCost(error) };
  }
  const c = rule.parts.map((i, j) => {
    const b = board.parts[i].body;
    return toWorld(p[j], (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
  });
  const n = c.length;
  const center = { x: c.reduce((s, q) => s + q.x, 0) / n, y: c.reduce((s, q) => s + q.y, 0) / n };
  let measured = 0, wanted = 0, error = 0, weight = 0.4, alignmentMm: number | undefined;
  switch (rule.rule) {
    case 'groups': {
      const area = rule.parts.reduce((s, i) => {
        const b = board.parts[i].body;
        return s + (b.x1 - b.x0) * (b.y1 - b.y0);
      }, 0);
      wanted = (rule.compact ? 0.95 : 1.35) * Math.sqrt(area / Math.PI);
      const distances = c.map(q => Math.hypot(q.x - center.x, q.y - center.y));
      measured = Math.max(...distances, 0);
      error = distances.reduce((s, d) => s + smoothCost(d - wanted), 0);
      weight = rule.compact ? 0.7 : 0.3;
      break;
    }
    case 'align': {
      if (n < 2) break;
      const middle = (n - 1) / 2, variance = n * (n * n - 1) / 12;
      const dx = c.reduce((s, q, j) => s + (j - middle) * (q.x - center.x), 0) / variance;
      const dy = c.reduce((s, q, j) => s + (j - middle) * (q.y - center.y), 0) / variance;
      const deviations = c.map((q, j) => Math.hypot(q.x - center.x - (j - middle) * dx, q.y - center.y - (j - middle) * dy));
      const spin = p.map(q => angleError(q.rot, p[0].rot) / 45);
      alignmentMm = Math.max(...deviations);
      measured = Math.max(alignmentMm, ...spin);
      error = deviations.reduce((s, d, j) => s + smoothCost(d) + smoothCost(spin[j]), 0);
      break;
    }
    case 'near':
    case 'apart': {
      const [a, b] = rule.parts;
      measured = polygonDistance(boxCorners(p[0], board.parts[a].body), boxCorners(p[1], board.parts[b].body));
      wanted = rule.distance!;
      error = smoothCost(rule.rule === 'near' ? measured - wanted : wanted - measured);
      break;
    }
    case 'symmetric':
      measured = Math.hypot((c[0].x + c[1].x) / 2 - c[2].x, (c[0].y + c[1].y) / 2 - c[2].y);
      error = smoothCost(measured);
      break;
    case 'prefer':
      measured = Math.min(...rule.angles!.map(a => angleError(a, p[0].rot)));
      error = smoothCost(measured / 45);
      break;
  }
  const ok = rule.rule === 'apart' ? measured >= wanted - 0.01 : measured <= wanted + (rule.rule === 'align' ? 0.15 : 0.01);
  return { measured, wanted, ok, cost: weight * error, alignmentMm };
}

/** Angular alignment errors affect the unmet count. Shortfalls are distances in mm. */
export function mechanicalShortfalls(board: Board, rules: WishRule[], poses: Pose[]): number[] {
  return rules.flatMap(rule => {
    const { ok, measured, alignmentMm } = measure(board, rule, i => poses[i], true);
    return ok ? [] : [alignmentMm ?? measured];
  });
}

export function wishes(board: Board, compiled: CompiledConstraints, poses: Pose[]): WishResult[] {
  return compiled.soft.map(rule => {
    const { measured, wanted, ok } = measure(board, rule, i => poses[i], true);
    return { rule: rule.rule, name: rule.name, parts: rule.parts.map(i => board.parts[i].ref), measured, wanted, ok };
  });
}

/** Pulls found from component roles are left out, so costs compare across grouping settings. */
export function wishCost(board: Board, compiled: CompiledConstraints, poses: Pose[]): number {
  return compiled.soft.reduce((sum, rule) => rule.strength ? sum : sum + measure(board, rule, i => poses[i]).cost, 0);
}

export class WishEnergy {
  private readonly board: Board;
  private readonly at: (i: number) => Pose;
  private readonly byPart: WishRule[][];
  private readonly map: number[];

  constructor(board: Board, compiled: CompiledConstraints, map: number[], at: (i: number) => Pose) {
    this.board = board; this.map = map; this.at = at;
    this.byPart = [];
    for (const r of compiled.soft) for (const i of new Set(r.parts.map(j => map[j]))) (this.byPart[i] ??= []).push(r);
  }

  private weight(rule: WishRule, grouping: number, fill: number[]): number {
    if (!rule.strength) return 1;
    return grouping * groupingPressure(rule.strength, Math.max(...rule.parts.map(i => fill[this.map[i]] ?? 0)));
  }

  local(parts: number[], grouping = 0, fill: number[] = []): number {
    let sum = 0;
    for (const rule of new Set(parts.flatMap(i => this.byPart[i] ?? []))) {
      const w = this.weight(rule, grouping, fill);
      if (w) sum += w * measure(this.board, rule, this.at).cost;
    }
    return sum;
  }

  addForces(fx: Float64Array, fy: Float64Array, torque: Float64Array, grouping = 0, fill: number[] = []): void {
    const h = 0.02;
    this.byPart.forEach((rules, i) => {
      for (const r of rules) {
        const w = this.weight(r, grouping, fill);
        if (!w || (r.rule === 'antenna' || r.rule === 'apart' && r.strength) && !measure(this.board, r, this.at).cost) continue;
        const cost = (axis: 'x' | 'y' | 'rot', d: number) => measure(this.board, r, j => {
          const p = this.at(j);
          return this.map[j] === i ? { ...p, [axis]: p[axis] + d } : p;
        }).cost;
        const force = (axis: 'x' | 'y' | 'rot') => w * (cost(axis, -h) - cost(axis, h)) / (2 * h);
        fx[i] += force('x'); fy[i] += force('y'); torque[i] += force('rot') * 180 / Math.PI;
      }
    });
  }
}
