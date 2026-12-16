import { angleError, polygonDistance } from './constraint-geometry.ts';
import type { CompiledConstraints, WishRule } from './constraints.ts';
import { boxCorners, toWorld } from './geometry.ts';
import type { Board, Pose } from './types.ts';

export interface WishResult { rule: WishRule['rule']; parts: string[]; name?: string; measured: number; wanted: number; ok: boolean }
const smoothCost = (x: number) => x > 0 ? x * x / (x + 0.4) : 0;

function measure(board: Board, rule: WishRule, pose: (i: number) => Pose) {
  const p = rule.parts.map(pose);
  const c = rule.parts.map((i, j) => {
    const b = board.parts[i].body;
    return toWorld(p[j], (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
  });
  const n = c.length;
  const center = { x: c.reduce((s, q) => s + q.x, 0) / n, y: c.reduce((s, q) => s + q.y, 0) / n };
  let measured = 0, wanted = 0, error = 0, weight = 0.4;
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
      measured = Math.max(...deviations, ...spin);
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
  return { measured, wanted, ok, cost: weight * error };
}

export function wishes(board: Board, compiled: CompiledConstraints, poses: Pose[]): WishResult[] {
  return compiled.soft.map(rule => {
    const { measured, wanted, ok } = measure(board, rule, i => poses[i]);
    return { rule: rule.rule, name: rule.name, parts: rule.parts.map(i => board.parts[i].ref), measured, wanted, ok };
  });
}

export function wishCost(board: Board, compiled: CompiledConstraints, poses: Pose[]): number {
  return compiled.soft.reduce((sum, rule) => sum + measure(board, rule, i => poses[i]).cost, 0);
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

  local(parts: number[]): number {
    let sum = 0;
    for (const rule of new Set(parts.flatMap(i => this.byPart[i] ?? []))) sum += measure(this.board, rule, this.at).cost;
    return sum;
  }

  addForces(fx: Float64Array, fy: Float64Array, torque: Float64Array): void {
    const h = 0.02;
    this.byPart.forEach((rules, i) => {
      for (const r of rules) {
        const cost = (axis: 'x' | 'y' | 'rot', d: number) => measure(this.board, r, j => {
          const p = this.at(j);
          return this.map[j] === i ? { ...p, [axis]: p[axis] + d } : p;
        }).cost;
        const force = (axis: 'x' | 'y' | 'rot') => (cost(axis, -h) - cost(axis, h)) / (2 * h);
        fx[i] += force('x'); fy[i] += force('y'); torque[i] += force('rot') * 180 / Math.PI;
      }
    });
  }
}
