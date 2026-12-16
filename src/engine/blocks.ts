import { MAX_SIGNAL_PADS, boxCorners, mst, netPads, octLength, quadInside, quadOverlap, toWorld } from './geometry.ts';
import type { Board, Pose } from './types.ts';

/** Layout of one copy of a repeated sheet, with its bodies' outer corner at 0,0. */
export interface Block { poses: Pose[]; w: number; h: number }
export interface Grid { x: number; y: number; dx: number; dy: number; cols: number; rows: number }

/** A small board holding one copy, to be placed by the ordinary engine. */
export function blockBoard(board: Board, copy: number[], w: number, h: number): Board {
  const parts = copy.map(i => ({ ...board.parts[i], connector: undefined, overhangs: undefined, beyond: undefined }));
  return {
    name: board.name, parts, edgeClearance: 0, layers: board.layers, rules: board.rules, clearances: board.clearances,
    outline: [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }],
    starts: { human: parts.map(() => ({ x: w / 2, y: h / 2, rot: 0 })) },
  };
}

export function trimBlock(board: Board, copy: number[], poses: Pose[]): Block {
  const corners = poses.flatMap((pose, k) => boxCorners(pose, board.parts[copy[k]].body));
  const x = Math.min(...corners.map(p => p.x)), y = Math.min(...corners.map(p => p.y));
  return {
    poses: poses.map(p => ({ x: p.x - x, y: p.y - y, rot: p.rot })),
    w: Math.max(...corners.map(p => p.x)) - x, h: Math.max(...corners.map(p => p.y)) - y,
  };
}

/** Put copy `order[k]` in cell `k` of the grid, row by row. */
export function stamp(poses: Pose[], copies: number[][], block: Block, grid: Grid, order: number[]): Pose[] {
  const out = [...poses];
  order.forEach((copy, cell) => {
    const x = grid.x + (cell % grid.cols) * grid.dx, y = grid.y + Math.floor(cell / grid.cols) * grid.dy;
    copies[copy].forEach((part, k) => {
      const p = block.poses[k];
      out[part] = { x: Math.round((x + p.x) * 100) / 100, y: Math.round((y + p.y) * 100) / 100, rot: p.rot };
    });
  });
  return out;
}

/** Grids of `count` blocks that fit on the board clear of fixed parts, the most spread out first. */
export function grids(board: Board, poses: Pose[], fixed: boolean[], block: Block, count: number, gap: number, widest: number): Grid[] {
  const xs = board.outline.map(p => p.x), ys = board.outline.map(p => p.y);
  const left = Math.min(...xs), top = Math.min(...ys), width = Math.max(...xs) - left, height = Math.max(...ys) - top;
  const keep = (board.edgeClearance ?? 0) + 0.25;
  const blocked = board.parts.flatMap((part, i) => fixed[i] ? [part.body, ...(part.through ?? [])].map(b => boxCorners(poses[i], b)) : []);
  const found: Grid[] = [];
  for (let rows = 1; rows <= count; rows++) {
    const cols = Math.ceil(count / rows);
    if (cols * rows - count >= cols) continue;
    for (let air = widest; air >= gap - 1e-9; air -= 0.25) {
      const dx = block.w + air, dy = block.h + air;
      const w = cols * dx - air, h = rows * dy - air;
      if (w > width - 2 * keep || h > height - 2 * keep) continue;
      const spots: Grid[] = [];
      for (let x = left + keep; x <= left + width - keep - w + 1e-9; x += 0.5) {
        for (let y = top + keep; y <= top + height - keep - h + 1e-9; y += 0.5) {
          const grid = { x, y, dx, dy, cols, rows };
          let free = true;
          for (let cell = 0; free && cell < count; cell++) {
            const bx = x + (cell % cols) * dx, by = y + Math.floor(cell / cols) * dy;
            const quad = boxCorners({ x: bx, y: by, rot: 0 }, { x0: 0, y0: 0, x1: block.w, y1: block.h });
            free = quadInside(board.outline, quad, board.holes) && !blocked.some(b => quadOverlap(quad, b).depth > 0.01);
          }
          if (free) spots.push(grid);
        }
      }
      if (!spots.length) continue;
      // The middle of the free room leaves space for tracks on every side.
      const cx = spots.reduce((s, g) => s + g.x, 0) / spots.length, cy = spots.reduce((s, g) => s + g.y, 0) / spots.length;
      found.push(spots.reduce((a, b) => Math.hypot(a.x - cx, a.y - cy) <= Math.hypot(b.x - cx, b.y - cy) ? a : b));
    }
  }
  return found;
}

/** Length of all rubber bands between the given parts, without the nets too big to pull. */
export function bandLength(board: Board, poses: Pose[], skip?: boolean[]): number {
  let total = 0;
  for (const pads of netPads(board.parts).values()) {
    const refs = skip ? pads.filter(r => !skip[r.part]) : pads;
    if (refs.length < 2 || pads.length > MAX_SIGNAL_PADS) continue;
    const at = refs.map(({ part, pad }) => toWorld(poses[part], board.parts[part].pads[pad].x, board.parts[part].pads[pad].y));
    for (const [i, j] of mst(at)) total += octLength(at[i].x - at[j].x, at[i].y - at[j].y);
  }
  return total;
}

/** Swap copies between cells as long as that shortens the bands. Parts marked loose do not count. */
export function arrange(board: Board, poses: Pose[], copies: number[][], block: Block, grid: Grid, loose: boolean[], start?: number[]): number[] {
  const order = start ? [...start] : copies.map((_, i) => i);
  const cost = () => bandLength(board, stamp(poses, copies, block, grid, order), loose);
  let best = cost();
  for (let improved = true; improved;) {
    improved = false;
    for (let a = 0; a < order.length; a++) for (let b = a + 1; b < order.length; b++) {
      [order[a], order[b]] = [order[b], order[a]];
      const next = cost();
      if (next < best - 1e-6) { best = next; improved = true; }
      else [order[a], order[b]] = [order[b], order[a]];
    }
  }
  return order;
}
