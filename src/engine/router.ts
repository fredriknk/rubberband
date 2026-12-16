import type { Board, Pose, Pt } from './types.ts';

export interface Estimate {
  score: number; unrouted: number; overlaps: number; vias: number; track_mm: number;
  ground_open: number; ground_vias: number; crowding: number; pin_pressure: number;
}

export interface Jam extends Pt { layer: number; strength: number; missing_mm: number }
export interface PadSite extends Pt { layer: number; part: number; pad: number }
export interface Feedback {
  pitch: number;
  jams: Jam[];
  walled_pads: PadSite[];
  ground_islands: PadSite[][];
}
export interface Routing { estimate: Estimate; feedback: Feedback }

/** Extra space on the local left, right, top and bottom edges, in mm. */
export type RoutingMargin = [left: number, right: number, top: number, bottom: number];

const emptyMargin = (): RoutingMargin => [0, 0, 0, 0];

/** Ask the faces nearest a blockage for a little more room. A row of jammed cells must not count as a wider jam. */
export function growRoutingMargins(board: Board, poses: Pose[], feedback: Feedback, previous: readonly RoutingMargin[] = []): RoutingMargin[] {
  const { pitch } = feedback;
  const sites = [
    ...feedback.jams.map(jam => ({ ...jam, missing: jam.missing_mm * Math.min(1, 0.4 + 0.2 * jam.strength) })),
    ...feedback.walled_pads.map(pad => ({ ...pad, missing: pitch })),
    ...feedback.ground_islands.flat().map(pad => ({ ...pad, missing: pitch * 0.6 })),
  ];
  const reach = Math.min(1.4, 3 * pitch), back = Math.max(0, Math.min(8, board.layers ?? 2) - 1);
  return board.parts.map(({ body, side, through }, i) => {
    const target = emptyMargin(), pose = poses[i], r = pose.rot * Math.PI / 180;
    const c = Math.cos(r), s = Math.sin(r);
    for (const site of sites) {
      if (site.layer !== (side === 'F' ? 0 : back) && !through?.length) continue;
      const dx = site.x - pose.x, dy = site.y - pose.y;
      const x = dx * c - dy * s, y = dx * s + dy * c;
      if (x < body.x0 - reach || x > body.x1 + reach || y < body.y0 - reach || y > body.y1 + reach) continue;
      const gap = [body.x0 - x, x - body.x1, body.y0 - y, y - body.y1];
      // At a corner choose the face with the larger outward projection.
      let face = 0;
      for (let j = 1; j < 4; j++) if (gap[j] > gap[face]) face = j;
      if (gap[face] < -pitch) continue;
      target[face] = Math.max(target[face], Math.max(0, gap[face]) + Math.min(site.missing / 2, pitch));
    }
    return target.map((want, face) => {
      const old = previous[i]?.[face] ?? 0;
      if (want) return Math.max(old, Math.min(1.6, want, old + Math.min(0.4, pitch)));
      return old < 0.01 ? 0 : old * 0.8;
    }) as RoutingMargin;
  });
}

export interface RouterSettings {
  rounds: number; via_cost: number; missing: number; overlap: number; press: number;
  growth: number; pitch: number; heuristic: number; ground: boolean; rounded: boolean;
  phase: number; stitch: boolean; via_weight: number; ground_missing: number;
  crowding_weight: number; pin_pressure_weight: number;
}

interface Abi {
  memory: WebAssembly.Memory;
  input_ptr(len: number): number;
  init(): number;
  poses_ptr(): number;
  run(feedback: number): number;
  output_ptr(): number;
  output_len(): number;
}

/** Compile the module once per process or worker. Each board gets its own instance and scratch space. */
export class Router {
  private readonly abi: Abi;
  private readonly parts: number;
  private readonly decoder = new TextDecoder();

  constructor(module: WebAssembly.Module, board: Board, settings?: Partial<RouterSettings>) {
    this.parts = board.parts.length;
    this.abi = new WebAssembly.Instance(module).exports as unknown as Abi;
    // Poses are supplied separately. Keep private names, UUIDs and unrelated placement data out of Wasm memory.
    const { outline, holes, edgeClearance, layers, rules } = board;
    const parts = board.parts.map(({ side, through, pads }) => ({ side, through, pads }));
    const input = new TextEncoder().encode(JSON.stringify({ board: { outline, holes, edgeClearance, layers, rules, parts }, settings }));
    const ptr = this.abi.input_ptr(input.length);
    new Uint8Array(this.abi.memory.buffer, ptr, input.length).set(input);
    if (this.abi.init()) throw new Error(`Cannot initialize router: ${this.output()}`);
  }

  route(poses: Pose[]): Routing {
    return this.run(poses, true);
  }

  estimate(poses: Pose[]): Estimate {
    return this.run(poses, false);
  }

  private run(poses: Pose[], feedback: true): Routing;
  private run(poses: Pose[], feedback: false): Estimate;
  private run(poses: Pose[], feedback: boolean): Routing | Estimate {
    if (poses.length !== this.parts) throw new Error(`Expected ${this.parts} poses, got ${poses.length}`);
    const ptr = this.abi.poses_ptr();
    const input = new Float32Array(this.abi.memory.buffer, ptr, poses.length * 3);
    for (const [i, { x, y, rot }] of poses.entries()) {
      input[3 * i] = x; input[3 * i + 1] = y; input[3 * i + 2] = rot;
    }
    if (this.abi.run(Number(feedback))) throw new Error(`Cannot route layout: ${this.output()}`);
    return JSON.parse(this.output());
  }

  private output(): string {
    return this.decoder.decode(new Uint8Array(this.abi.memory.buffer, this.abi.output_ptr(), this.abi.output_len()));
  }
}
