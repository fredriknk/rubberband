import type { Board, Pose } from '../src/engine/types.ts';

/** Random position and quarter turn for every part, inside the board's bounding box. Same seed, same result. */
export function scramble(board: Board, seed: number): Pose[] {
  let s = (seed * 0x9e3779b1) >>> 0;
  const rnd = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const xs = board.outline.map(p => p.x), ys = board.outline.map(p => p.y), x = Math.min(...xs), y = Math.min(...ys);
  const w = Math.max(...xs) - x, h = Math.max(...ys) - y;
  return board.parts.map(() => ({ x: x + rnd() * w, y: y + rnd() * h, rot: 90 * Math.floor(rnd() * 4) }));
}
