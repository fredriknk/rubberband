import { boxCorners, edgeBox } from './geometry.ts';
import type { Board, Box, Pose, Pt } from './types.ts';

interface Search {
  board: Board;
  pinned: boolean[];
  grid: number;
  margin(i: number): number;
  rails(i: number): Pose[] | undefined;
  rotations?: (number[] | undefined)[];
  region?(i: number, rot: number): Box | undefined;
  read(i: number): Pose;
  put(i: number, p: Pose): void;
  fits(i: number, placed?: boolean[]): boolean;
  trouble(parts: number[]): number;
  rnd(): number;
}

function bounds(points: Pt[]): Box {
  const x = points.map(p => p.x), y = points.map(p => p.y);
  return { x0: Math.min(...x), x1: Math.max(...x), y0: Math.min(...y), y1: Math.max(...y) };
}

function rect(p: Pose, box: Box, g = 0): Box {
  return bounds(boxCorners(p, { x0: box.x0 - g, x1: box.x1 + g, y0: box.y0 - g, y1: box.y1 + g }));
}

// Try contacts with the board and already packed rectangles, rounding out to the grid.
function axis(lo: number, hi: number, a: number, b: number, intervals: number[][], grid: number, reverse: boolean) {
  const up = (v: number) => Math.ceil(v / grid - 1e-7), down = (v: number) => Math.floor(v / grid + 1e-7);
  const l = up(lo), h = down(hi), points = new Set([l, l + 1, l + 3, h, h - 1, h - 3, l + 6, h - 6, l + 10, h - 10, Math.round((l + h) / 2)]);
  for (const [left, right] of intervals) {
    points.add(down(left - b));
    points.add(up(right - a));
  }
  return [...points].filter(v => v >= l && v <= h).sort((x, y) => reverse ? y - x : x - y).map(v => v * grid);
}

export function repack(s: Search, rounds: number) {
  const { board, pinned, grid, rnd } = s, frame = bounds(board.outline);
  const all = board.parts.map((_, i) => i), free = all.filter(i => !pinned[i]);
  let best = s.trouble(free), saved = all.map(s.read);
  if (!best) return;
  const spans = all.map(i => pinned[i] ? undefined : s.rails(i));
  const priority = board.parts.map((p, i) => {
    const b = p.body, area = (b.x1 - b.x0) * (b.y1 - b.y0);
    return { area: area * (p.through ? 4 : 1), rail: spans[i] };
  });
  const edge = board.parts.map(p => edgeBox(p, (board.edgeClearance ?? 0) + 0.01));
  let budget = rounds * 1600;
  for (let round = 0; round < rounds && best && budget > 0; round++) {
    const bad = free.filter(i => !s.fits(i)), focus = saved[bad[Math.floor(rnd() * bad.length)]];
    // Alternate local eviction with full restarts to escape a bad rail or through-hole placement.
    const distance = saved.map(p => Math.hypot(p.x - focus.x, p.y - focus.y) * (1 + rnd()));
    const group = round % 3 === 0 ? free.slice().sort((a, b) => distance[a] - distance[b]).slice(0, 8 + round % 9) : free.slice();
    const placed = all.map(i => !group.includes(i));
    const weights = priority.map(p => p.area * (0.65 + rnd()));
    group.sort((a, b) => (priority[a].rail?.length ?? Infinity) - (priority[b].rail?.length ?? Infinity) || weights[b] - weights[a]);
    const right = rnd() < 0.5, bottom = rnd() < 0.5, vertical = rnd() < 0.5;

    for (const i of group) {
      const part = board.parts[i], rail = priority[i].rail;
      const attempt = (p: Pose) => {
        budget--;
        s.put(i, p);
        return s.fits(i, placed);
      };
      let ok = false;
      if (rail) {
        const start = Math.floor(rnd() * rail.length);
        for (let k = 0; k < rail.length && budget > 0; k++) if (attempt(rail[(start + k) % rail.length])) { ok = true; break; }
      } else {
        const obstacles: Box[] = [];
        for (const j of all) if (placed[j]) {
          const o = board.parts[j], p = s.read(j);
          if (p.rot % 90) continue;
          for (const b of o.side === part.side ? [o.body] : o.through ?? []) obstacles.push(rect(p, b, s.margin(j)));
        }
        const first = Math.floor(rnd() * 4);
        const turns = s.rotations?.[i] ?? Array.from({ length: 4 }, (_, k) => (first + k) % 4 * 90);
        turns: for (const rot of turns) {
          if (budget <= 0) break;
          const origin = { x: 0, y: 0, rot }, region = s.region?.(i, rot);
          const e = rect(origin, edge[i]), b = rect(origin, part.body, s.margin(i));
          const xs = axis(Math.max(frame.x0 - e.x0, region?.x0 ?? -Infinity), Math.min(frame.x1 - e.x1, region?.x1 ?? Infinity), b.x0, b.x1, obstacles.map(o => [o.x0, o.x1]), grid, right);
          const ys = axis(Math.max(frame.y0 - e.y0, region?.y0 ?? -Infinity), Math.min(frame.y1 - e.y1, region?.y1 ?? Infinity), b.y0, b.y1, obstacles.map(o => [o.y0, o.y1]), grid, bottom);
          for (const u of vertical ? xs : ys) for (const v of vertical ? ys : xs) {
            const x = vertical ? u : v, y = vertical ? v : u;
            if (obstacles.some(o => x + b.x1 > o.x0 + 0.001 && x + b.x0 < o.x1 - 0.001 &&
              y + b.y1 > o.y0 + 0.001 && y + b.y0 < o.y1 - 0.001)) continue;
            if (attempt({ x, y, rot })) { ok = true; break turns; }
            if (budget <= 0) break turns;
          }
        }
      }
      if (!ok) { s.put(i, saved[i]); break; }
      placed[i] = true;
    }
    const cost = s.trouble(free);
    if (cost < best) { best = cost; saved = all.map(s.read); }
    else for (const i of group) s.put(i, saved[i]);
  }
}
