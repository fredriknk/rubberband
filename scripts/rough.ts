import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { mst, netPads, octLength, toWorld } from '../src/engine/geometry.ts';
import { netWeights } from '../src/engine/nets.ts';
import type { Board, Pose } from '../src/engine/types.ts';

export interface Estimate { index: number; score: number; overlaps?: number }
export type Criterion = 'rough score' | 'placement cost' | 'congestion' | 'critical nets' | 'geometry';
export type Shortlist = 'rough' | 'diverse';
let warned = false;
function warn(message: string): null {
  if (!warned) console.warn(message);
  warned = true;
  return null;
}

export function findRoughRouter(): string | null {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const binary = process.env.RUBBERBAND_ROUTER
    ? resolve(process.env.RUBBERBAND_ROUTER)
    : fileURLToPath(new URL(`../router/target/release/rough-router${suffix}`, import.meta.url));
  try {
    accessSync(binary, constants.X_OK);
    if (statSync(binary).isFile()) return binary;
  } catch { /* The executable is optional. */ }
  return warn('Rough router unavailable. Build with cargo build --release --manifest-path router/Cargo.toml or set RUBBERBAND_ROUTER. Using placement cost.');
}

export async function rank(board: Board, layouts: Pose[][], threads: number, binary = findRoughRouter()): Promise<Estimate[] | null> {
  if (!binary) return null;
  if (!layouts.length) return [];
  const input = JSON.stringify({ board, layouts, settings: {}, threads });
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(binary, { maxBuffer: 1 << 24, windowsHide: true }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
      child.stdin!.on('error', reject);
      child.stdin!.end(input);
    });
    const estimates: Omit<Estimate, 'index'>[] = JSON.parse(output);
    if (!Array.isArray(estimates) || estimates.length !== layouts.length || !estimates.every(e => Number.isFinite(e?.score))) {
      throw new Error('invalid estimates');
    }
    return estimates.map(({ score, overlaps }, index) => ({ index, score,
      ...(Number.isFinite(overlaps) ? { overlaps } : {}),
    })).sort((a, b) => a.score - b.score || a.index - b.index);
  } catch {
    return warn('Rough router failed to return estimates. Using placement cost.');
  }
}

export const DUPLICATE_DISTANCE = 0.01;

export function layoutDistance(board: Board) {
  const xs = board.outline.map(p => p.x), ys = board.outline.map(p => p.y);
  const diagonal = Math.max(1, Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)));
  // Both pose sets use the same footprint IDs and the same fixed side for each footprint.
  return (a: Pose[], b: Pose[]) => a.reduce((distance, p, i) => {
    const q = b[i], turn = Math.abs(p.rot - q.rot) % 360;
    return Math.max(distance, Math.hypot(p.x - q.x, p.y - q.y) / diagonal, Math.min(turn, 360 - turn) / 900);
  }, 0);
}

export function distinctLayouts<T extends { poses: Pose[] }>(board: Board, layouts: T[], estimates: Estimate[] | null) {
  const distance = layoutDistance(board);
  const kept: number[] = [];
  for (const index of estimates?.map(e => e.index) ?? layouts.map((_, i) => i)) {
    if (kept.every(other => distance(layouts[index].poses, layouts[other].poses) > DUPLICATE_DISTANCE)) kept.push(index);
  }
  return kept;
}

const shares: [Criterion, number][] = [
  ['rough score', 5], ['placement cost', 2], ['congestion', 2], ['critical nets', 1], ['geometry', 2],
];

function quotas(limit: number) {
  const slots = shares.map(([, share]) => limit * share / 12);
  const whole = slots.map(Math.floor);
  const order = slots.map((_, i) => i).sort((a, b) => (slots[b] - whole[b]) - (slots[a] - whole[a]) || a - b);
  for (const i of order.slice(0, limit - whole.reduce((a, b) => a + b, 0))) whole[i]++;
  return whole;
}

export function shortlist<T extends { poses: Pose[] }>(board: Board, layouts: T[], estimates: Estimate[] | null,
  ranked: number[], limit: number, mode: Shortlist, weights?: Map<string, number>) {
  const count = Math.min(ranked.length, limit);
  const picks = new Map<number, Criterion>();
  const take = (indices: number[], n: number, criterion: Criterion) => {
    for (const i of indices.filter(i => !picks.has(i)).slice(0, n)) picks.set(i, criterion);
  };
  const byCost = [...ranked].sort((a, b) => a - b);
  if (!estimates) take(byCost, count, 'placement cost');
  else if (mode === 'rough') {
    const reserve = count < ranked.length ? Math.round(count / 6) : 0;
    take(ranked, count - reserve, 'rough score');
    take(byCost, reserve, 'placement cost');
  } else {
    const [rough, cost, congestion, critical, different] = quotas(count);
    take(ranked, rough, 'rough score');
    take(byCost, cost, 'placement cost');
    const overlaps = new Map(estimates.map(e => [e.index, e.overlaps]));
    take(ranked.filter(i => overlaps.get(i) !== undefined).sort((a, b) => overlaps.get(a)! - overlaps.get(b)!), congestion, 'congestion');
    const criticalWeights = weights ?? netWeights(board);
    const nets = [...netPads(board.parts)].flatMap(([net, pads]) => {
      const weight = criticalWeights.get(net);
      return weight && pads.length > 1 ? [{ weight, pads: pads.map(({ part, pad }) => ({ part, ...board.parts[part].pads[pad] })) }] : [];
    });
    if (critical && nets.length) {
      const geometry = ranked.map(i => ({ i, length: nets.reduce((sum, { weight, pads }) => {
        const points = pads.map(p => toWorld(layouts[i].poses[p.part], p.x, p.y));
        return sum + weight * mst(points).reduce((length, [a, b]) =>
          length + octLength(points[a].x - points[b].x, points[a].y - points[b].y), 0);
      }, 0) }));
      take(geometry.sort((a, b) => a.length - b.length).map(p => p.i), critical, 'critical nets');
    }
    const distance = layoutDistance(board);
    for (let n = 0; n < different; n++) {
      const farthest = ranked.filter(i => !picks.has(i)).map(i => ({ i, distance: Math.min(...[...picks.keys()]
        .map(j => distance(layouts[i].poses, layouts[j].poses))) })).sort((a, b) => b.distance - a.distance)[0];
      if (farthest) picks.set(farthest.i, 'geometry');
    }
    take(ranked, count - picks.size, 'rough score');
  }
  return [...picks].map(([index, criterion]) => ({ index, layout: layouts[index], criterion }));
}
