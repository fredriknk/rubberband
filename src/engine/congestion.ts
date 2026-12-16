import { boxCorners, inside, octLength } from './geometry.ts';
import type { Board, Pose, Pt } from './types.ts';

interface Segment { a: Pt; b: Pt }
interface Cell {
  supply: number | null;
  demand: number;
  pads: number;
  oldDemand: number;
  oldPads: number;
  touched: boolean;
}
interface Area { cell: Cell; area: number }

// Clip a rotated pad to a cell so copper spanning cell edges is counted by area.
function clip(poly: Pt[], axis: keyof Pt, edge: number, sign: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], b = poly[i];
    const da = (a[axis] - edge) * sign, db = (b[axis] - edge) * sign;
    if ((da >= 0) !== (db >= 0)) {
      const t = da / (da - db);
      out.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
    }
    if (db >= 0) out.push(b);
  }
  return out;
}

function areaInCell(quad: Pt[], x: number, y: number): number {
  const poly = clip(clip(clip(clip(quad, 'x', x, 1), 'x', x + 1, -1), 'y', y, 1), 'y', y + 1, -1);
  let twice = 0;
  for (let i = 1; i + 1 < poly.length; i++) {
    const a = poly[0], b = poly[i], c = poly[i + 1];
    twice += (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  }
  return Math.abs(twice) / 2;
}

/** Routing demand and pad occupancy on 1 mm² cells. Stage changed parts and nets, then commit or roll back. */
export class CongestionGrid {
  readonly layers: number;
  total = 0;
  private board: Board;
  private x0: number;
  private y0: number;
  private width: number;
  private height: number;
  private cells: Cell[];
  private outside = new Map<string, Cell>();
  private pads: Area[][] = [];
  private bands: Area[][] = [];
  private touched: Cell[] = [];
  private pendingPads: [number, Area[]][] = [];
  private pendingBands: [number, Area[]][] = [];

  constructor(board: Board, layers: number) {
    this.board = board;
    this.layers = layers;
    const xs = board.outline.map(p => p.x), ys = board.outline.map(p => p.y);
    this.x0 = Math.floor(Math.min(...xs)); this.y0 = Math.floor(Math.min(...ys));
    this.width = Math.ceil(Math.max(...xs)) - this.x0;
    this.height = Math.ceil(Math.max(...ys)) - this.y0;
    this.cells = Array.from({ length: this.width * this.height }, (_, i) => {
      const x = this.x0 + i % this.width + 0.5, y = this.y0 + Math.floor(i / this.width) + 0.5;
      const copper = inside(board.outline, x, y) && !board.holes?.some(hole => inside(hole, x, y));
      return this.makeCell(copper ? layers * 0.5 : null);
    });
  }

  setPart(index: number, pose: Pose): void {
    const areas: Area[] = [];
    for (const pad of this.board.parts[index].pads) {
      if (pad.w <= 0 || pad.h <= 0) continue;
      const quad = boxCorners(pose, {
        x0: pad.x - pad.w / 2, y0: pad.y - pad.h / 2,
        x1: pad.x + pad.w / 2, y1: pad.y + pad.h / 2,
      });
      const x0 = Math.floor(Math.min(...quad.map(p => p.x))), x1 = Math.ceil(Math.max(...quad.map(p => p.x)));
      const y0 = Math.floor(Math.min(...quad.map(p => p.y))), y1 = Math.ceil(Math.max(...quad.map(p => p.y)));
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const area = x1 - x0 === 1 && y1 - y0 === 1 ? pad.w * pad.h : areaInCell(quad, x, y);
        if (area > 0) areas.push({ cell: this.cell(x, y), area });
      }
    }
    this.replace(this.pads[index], areas, 'pads');
    this.pendingPads.push([index, areas]);
  }

  setNet(index: number, bands: readonly Segment[]): void {
    const areas: Area[] = [];
    for (const { a, b } of bands) {
      const trackArea = octLength(b.x - a.x, b.y - a.y) * 0.4;
      if (!trackArea) continue;
      // The diagonal-first path is monotone, so its endpoints bound it.
      const x0 = Math.floor(Math.min(a.x, b.x)), x1 = Math.max(x0 + 1, Math.ceil(Math.max(a.x, b.x)));
      const y0 = Math.floor(Math.min(a.y, b.y)), y1 = Math.max(y0 + 1, Math.ceil(Math.max(a.y, b.y)));
      const area = trackArea / ((x1 - x0) * (y1 - y0));
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) areas.push({ cell: this.cell(x, y), area });
    }
    this.replace(this.bands[index], areas, 'demand');
    this.pendingBands.push([index, areas]);
  }

  delta(): number {
    let delta = 0;
    for (const c of this.touched) {
      const before = Math.max(0, c.oldDemand - (c.supply === null ? 0 : c.supply - c.oldPads));
      const after = Math.max(0, c.demand - (c.supply === null ? 0 : c.supply - c.pads));
      delta += (after - before) * (after + before);
    }
    return delta;
  }

  finish(accept: boolean, delta = this.delta()): void {
    if (accept) {
      for (const [index, areas] of this.pendingPads) this.pads[index] = areas;
      for (const [index, areas] of this.pendingBands) this.bands[index] = areas;
      this.total += delta;
    }
    for (const c of this.touched) {
      if (!accept) { c.demand = c.oldDemand; c.pads = c.oldPads; }
      c.touched = false;
    }
    this.touched.length = this.pendingPads.length = this.pendingBands.length = 0;
  }

  heatmap(): { x: number; y: number; usage: number }[] {
    return this.cells.flatMap(({ supply, pads, demand }, i) => supply && pads + demand > 0
      ? [{ x: this.x0 + i % this.width, y: this.y0 + Math.floor(i / this.width), usage: (pads + demand) / supply }]
      : []);
  }

  private replace(old: Area[] | undefined, next: Area[], field: 'pads' | 'demand') {
    if (old) for (const { cell, area } of old) this.add(cell, field, -area);
    for (const { cell, area } of next) this.add(cell, field, area);
  }

  private add(cell: Cell, field: 'pads' | 'demand', amount: number) {
    if (!cell.touched) {
      cell.touched = true;
      cell.oldDemand = cell.demand; cell.oldPads = cell.pads;
      this.touched.push(cell);
    }
    cell[field] += amount;
  }

  private makeCell(supply: number | null): Cell {
    return { supply, demand: 0, pads: 0, oldDemand: 0, oldPads: 0, touched: false };
  }

  private cell(x: number, y: number): Cell {
    const dx = x - this.x0, dy = y - this.y0;
    if (dx >= 0 && dx < this.width && dy >= 0 && dy < this.height) return this.cells[dy * this.width + dx];
    const key = x + ',' + y;
    let cell = this.outside.get(key);
    if (!cell) { cell = this.makeCell(null); this.outside.set(key, cell); }
    return cell;
  }
}
