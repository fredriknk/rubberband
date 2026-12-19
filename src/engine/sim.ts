import { moveCounts, moveGroups, type MoveGroup, type MoveKind } from './move-groups.ts';
import type { Band, Board, Box, Pose, Pt } from './types.ts';
import { MAX_SIGNAL_PADS, OCT, boxCorners, edgeBox, inside, mst, netPads, octLength, quadInside, quadOverlap, segmentsCross, withinFrame } from './geometry.ts';
import type { PadRef } from './geometry.ts';
import { CongestionGrid } from './congestion.ts';
import { angle, angleError, bounds } from './constraint-geometry.ts';
import { checkConstraints, compileConstraints, composeGroups } from './constraints.ts';
import type { CompiledConstraints } from './constraints.ts';
import { ConstraintFit } from './constraint-fit.ts';
import type { GroupComposition } from './locked-groups.ts';
import { WishEnergy } from './wishes.ts';
import { diagnosis, type Conflict, type Diagnosis } from './diagnosis.ts';
import { localFill, SchematicGrouping } from './grouping.ts';
import { roleLinks } from './role-wishes.ts';
import { OVERSHOOT } from './roles.ts';
import { isGround, netWeights } from './nets.ts';
import { repack } from './legalize.ts';
import { accessRailPart, connectorRails, edgeRuns, nearestRail, railDistance, railPadInside, railPose } from './rails.ts';
import type { Rail } from './rails.ts';
import type { RoutingMargin } from './router.ts';
import { AccessLayout, accessCost, accessDirection, accessRuns, hardAccess } from './access.ts';
import { memberPose } from './locked-groups.ts';

export interface SimParams {
  /** Band pull multiplier, 0..3, default 1. */
  tension: number;
  /** Strength of critical-net weighting, 0..1, default 0. */
  priority: number;
  /** Strength of role and schematic hints, 0..1. */
  grouping: number;
  /** Fraction of settle proposals spent on coordinated moves, 0..1. */
  groupMoves: number;
  /** Allow automatic mounting-hole placement. Explicit locks still apply. */
  moveMountingHoles?: boolean;
  /** Strength of the 45-degree rotation notches, 0..3, default 1. */
  detent: number;
  /** Extra gap kept between parts, mm, default 0. Slightly below 0 lets courtyards overlap, as tight hand layouts do. */
  gap: number;
  /** Random shaking multiplier, 0..3, default 1. */
  shake: number;
  /** Millimetres of band length one crossing is worth. */
  crossCost: number;
  /** Extra per-part clearance at 16 or more connected pads, mm. */
  halo: number;
  /** Weight of the routing congestion penalty. */
  congestion: number;
  /** Number of routing layers, default 2. */
  layers?: number;
  /** Constrain eligible unpinned connectors to the board edge. */
  rails: boolean;
}

export interface RefineOptions {
  seed: number;
  ticks?: number;
  heat?: number;
  hot?: Pt[];
  hotRadius?: number;
  /** Millimetres of band length that must be saved per millimetre a part moves. Turning counts by how far it swings the corners. */
  stay?: number;
  routingMargins?: readonly RoutingMargin[];
}

/** Ticks for a full run, split into a physics phase and a settle phase. */
export const RUN_TICKS = 1500;
const PHYSICS = 0.6;            // share of the run spent on free physics
const SOLID = 0.5;              // progress at which parts are full size
const GRID = 0.1;               // mm, final placement grid
const MOVES_PER_TICK = 300;     // local moves tried per settle tick
const DECAP_WEIGHT = 0.6;
const JAM_COST = 40;            // mm of band length worth giving up per mm of overlap removed
const ROUTING_SPACE_COST = 18;   // mm of band length worth giving up per mm of routing space
const D2R = Math.PI / 180;

/** Centre-based copy of a part; everything inside the engine rotates about the body centre. */
interface Body {
  cx: number; cy: number; rot: number;
  bx: number; by: number; hw: number; hh: number; area: number; gyr: number;
  side: 'F' | 'B';
  px: Float64Array; py: Float64Array;     // pads relative to the centre
  ex: number; ey: number; fx: number; fy: number; // what must stay on the board, relative to the centre
  through?: { boxes: Box[]; radius: number };
  antenna?: { boxes: Box[]; radius: number };
}
type Position = Pick<Body, 'cx' | 'cy' | 'rot'>;
type Spot = Position & { cost: number; quad: Pt[]; pins?: Pt[][] };
interface Link { net: string; a: PadRef; b: PadRef; kind: 'signal' | 'decap'; strength?: number; reviewed?: boolean; limit?: number }
interface Seg { net: string; a: Pt; b: Pt }

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const smooth = (v: number) => { const t = clamp(v, 0, 1); return t * t * (3 - 2 * t); };
const antennaBox = (pose: Pose, box: Box) => pose.rot || pose.x || pose.y ? bounds(boxCorners(pose, box)) : box;

export const DEFAULT_PARAMS: Readonly<SimParams> = { tension: 1, priority: 0, grouping: 0, groupMoves: 0, moveMountingHoles: false,
  detent: 1, gap: 0, shake: 1, crossCost: 1.5, halo: 0, congestion: 0, layers: 2, rails: true };

export class Sim {
  readonly board: Board;
  /** Live poses, parallel to board.parts. Read-only for callers. */
  poses: Pose[];
  params: SimParams = { ...DEFAULT_PARAMS };
  /** Connector indices with no sufficiently long straight edge. */
  readonly unrailed: number[] = [];
  /** Parts that may not move. Callers may toggle entries at any time. */
  pinned: boolean[];
  /** 0 = ghosts (parts pass through each other) .. 1 = solid and settled. */
  progress = 0;
  /** True once the layout is snapped, legal where possible, and at rest. */
  done = false;
  /** Settled without overlaps or parts outside the board. */
  legal = false;

  groupMoves = moveCounts();
  private readonly buildGroups: () => MoveGroup[];
  private groups?: MoveGroup[];
  private readonly frame: Box;
  private b: Body[];
  private rails?: (Rail[] | undefined)[];
  private railAngles?: number[];
  private nets: { net: string; pads: PadRef[] }[] = [];
  private partNets: number[][];
  private haloFactors: number[];
  private links: Link[] = [];
  private decaps: Link[] = [];
  private tick = 0;
  private settling = false;
  private jammed = false;
  private held = -1; private hx = 0; private hy = 0;
  private rnd: () => number;
  private diag: number;
  private segs: Seg[][] = [];
  private netLen: number[] = [];
  private weights?: Record<string, number>;
  private settlePriority = 0;
  private settleGrouping = 0;
  private schematicGrouping?: SchematicGrouping;
  private trialGrouping?: SchematicGrouping;
  private readonly hard?: ConstraintFit;
  private readonly access?: AccessLayout;
  private readonly accessPose?: (i: number) => Pose;
  private readonly accessMap?: GroupComposition;
  private readonly wishes?: WishEnergy;
  private readonly mounting: boolean[];
  private mountedPins?: { pinned: boolean[]; automatic: Set<number> };
  private readonly roleLinks: Link[];
  private readonly rolesOff: Set<number>;
  private readonly roleWishes: boolean;
  private readonly softWishes: number;
  private readonly antennaRails: Set<number>;
  private fill: number[] = [];
  private owners = new Map<string, NonNullable<Board['schematic']>['owners'][number]>();
  private rejectedOwners = new Set<string>();
  private congestionGrid: CongestionGrid | null = null;
  private congestionWeight = 0;
  private refineRun: Required<Omit<RefineOptions, 'routingMargins'>> | null = null;
  private anchors?: { cx: number; cy: number; rot: number }[];
  private routingMargins?: readonly RoutingMargin[];
  private routingRadii: number[] = [];
  private shown: { cx: number; cy: number; rot: number }[] = [];
  private best: { cost: number; at: { cx: number; cy: number; rot: number }[] } | null = null;

  constructor(board: Board, start: Pose[], seed = 1, compiled?: CompiledConstraints, composition?: GroupComposition, strictAntenna = false) {
    this.board = board;
    if (!compiled) {
      const result = compileConstraints(board);
      if (result.problems.length) throw new Error(result.problems.map(p => p.rule + ' ' + p.refs.join(', ') + '. ' + p.detail).join('\n'));
      compiled = result.compiled;
    }
    const projection = composition ?? composeGroups(board, compiled);
    const rejected = projection.source.intent?.rejectedOwners;
    if (rejected?.length) {
      const padOffsets: number[] = [];
      for (const members of projection.members) {
        let offset = 0;
        for (const i of members) { padOffsets[i] = offset; offset += projection.source.parts[i].pads.length; }
      }
      const pin = (part: number, pad: number) => projection.map[part] + ':' + (padOffsets[part] + pad);
      for (const { part, pad, targets } of rejected) for (const target of targets)
        this.rejectedOwners.add(pin(part, pad) + ':' + pin(target.part, target.pad));
    }
    this.buildGroups = () => moveGroups(projection, compiled.detected);
    this.frame = bounds(board.outline);
    this.mounting = projection.members.map(g => g.some(i => compiled.detected[i]?.role === 'mounting-hole'));
    this.roleLinks = roleLinks(projection.source, compiled.detected, composition);
    this.rolesOff = new Set(projection.members.flatMap((g, i) => g.every(j => compiled.detected[j]?.role === 'none') ? [i] : []));
    this.softWishes = compiled.soft.filter(r => r.strength).length;
    this.roleWishes = this.softWishes > 0;
    const access = projection.source.intent?.access;
    if (access?.some(r => r.polygon && !r.unresolved)) {
      this.access = new AccessLayout(projection.source);
      this.accessMap = projection;
      this.accessPose = i => {
        const j = projection.map[i], at = this.toPose(this.b[j], this.b[j]);
        return projection.members[j].length === 1 ? at : memberPose(at, projection.offsets[i]);
      };
    }
    if (this.roleLinks.length || this.roleWishes || board.intent?.grouping) this.params.grouping = 0.55;
    this.antennaRails = new Set(compiled.antennas.filter(a => compiled.parts[a.part].rails?.some(r => a.rails.includes(r)))
      .map(a => projection.map[a.part]));
    if (compiled.active) {
      if (!composition && compiled.lockedGroups.length) throw new Error('Use composeGroups before placing a board with locked groups.');
      this.hard = new ConstraintFit(projection, compiled, i => this.toPose(this.b[i], this.b[i]));
    }
    if (compiled.soft.length) this.wishes = new WishEnergy(projection.source, compiled, projection.map,
      i => this.hard?.pose(i) ?? this.toPose(this.b[i], this.b[i]));
    if (board.parts.some(p => p.connector) || this.hard?.rails.some(r => r?.length) || this.access?.hasRequired) {
      const runs = edgeRuns(board.outline);
      this.rails = board.parts.map((part, i) => {
        const restricted = this.hard?.rails[i];
        if (restricted) return restricted.length ? restricted : undefined;
        const claims = access?.filter(r => projection.map[r.part] === i);
        const external = claims?.find(r => r.entry === 'side' && r.reach === 'external' && hardAccess(r) &&
          !r.unresolved && r.direction && r.front !== undefined);
        if (this.rolesOff.has(i) && !external) return;
        const own = claims?.filter(r => projection.members[i][0] === r.part);
        if (!external && own?.length && own.every(r => r.entry === 'top' || r.reach === 'internal')) return;
        const owner = external ? projection.source.parts[external.part] : part;
        const railPart = external ? accessRailPart(owner, accessDirection(external, owner.side)!, external.front!,
          board.edgeClearance ?? 0, external.offsetMm) : part;
        if (!railPart.connector) return;
        const angles = this.hard?.rotations[i];
        let rails = connectorRails(external ? accessRuns(runs, external) : runs, railPart);
        if (external && projection.members[i].length > 1) {
          const member = projection.offsets[external.part];
          rails = rails.map(r => {
            const rot = angle(r.rot - member.rot), offset = memberPose({ x: 0, y: 0, rot }, member);
            return { ...r, rot, origin: { x: r.origin.x - offset.x, y: r.origin.y - offset.y } };
          });
        }
        if (angles) rails = rails.filter(r => angles.some(a => angleError(a, r.rot) <= 0.01));
        if (rails.length) return rails;
        this.unrailed.push(i);
      });
    }
    this.pinned = board.parts.map((p, i) => p.locked || !!this.hard?.fixed[i]);
    // Drill holes lie inside the body. A keepout that reaches past it also blocks parts on the same side.
    const antennaBoxes: Box[][] = board.parts.map(({ body, through = [] }) => through.filter(b =>
      Math.max(body.x0 - b.x0, b.x1 - body.x1, body.y0 - b.y0, b.y1 - body.y1) > 0.02));
    for (const a of compiled.antennas) {
      const j = projection.map[a.part], offset = projection.offsets[a.part];
      antennaBoxes[j].push(...a.strips.filter(s => strictAntenna || s.hard).map(s => antennaBox(offset, s.box)));
    }
    this.b = board.parts.map((p, i) => {
      const bx = (p.body.x0 + p.body.x1) / 2, by = (p.body.y0 + p.body.y1) / 2;
      const hw = (p.body.x1 - p.body.x0) / 2, hh = (p.body.y1 - p.body.y0) / 2;
      const q = p.pads;
      const localBoxes = (source: Box[] = []) => {
        if (!source.length) return;
        const boxes = source.map(({ x0, y0, x1, y1 }) => ({ x0: x0 - bx, x1: x1 - bx, y0: y0 - by, y1: y1 - by }));
        const radius = Math.max(...boxes.map(b => Math.hypot(Math.max(Math.abs(b.x0), Math.abs(b.x1)), Math.max(Math.abs(b.y0), Math.abs(b.y1)))));
        return { boxes, radius };
      };
      const keep = edgeBox(p, (board.edgeClearance ?? 0) + 0.01);
      return {
        cx: 0, cy: 0, rot: 0, bx, by, hw, hh, area: 4 * hw * hh, gyr: Math.max(0.3, (hw * hw + hh * hh) / 2), side: p.side,
        px: Float64Array.from(q, d => d.x - bx), py: Float64Array.from(q, d => d.y - by),
        ex: keep.x0 - bx, ey: keep.y0 - by, fx: keep.x1 - bx, fy: keep.y1 - by,
        through: localBoxes(p.through), antenna: localBoxes(antennaBoxes[i]),
      };
    });
    if (board.schematic) {
      if (board.schematic.near.length || board.schematic.sheets.length) {
        this.schematicGrouping = new SchematicGrouping(board.schematic, this.b);
      }
      for (const hint of board.schematic.owners) {
        const key = hint.part + ':' + hint.pin;
        if (hint.ownerPin === undefined || !this.rejectedOwners.has(key + ':' + hint.owner + ':' + hint.ownerPin))
          this.owners.set(key, hint);
      }
    }
    const xs = board.outline.map(p => p.x), ys = board.outline.map(p => p.y);
    this.diag = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    this.partNets = board.parts.map(() => []);
    this.haloFactors = board.parts.map(() => 0);
    for (const [net, pads] of netPads(board.parts)) {
      if (pads.length < 2) continue;
      for (const { part } of pads) this.haloFactors[part]++;
      if (pads.length > MAX_SIGNAL_PADS) continue;
      for (const p of new Set(pads.map(r => r.part))) this.partNets[p].push(this.nets.length);
      this.nets.push({ net, pads });
    }
    this.haloFactors = this.haloFactors.map(count => Math.min(1, count / 16));
    this.rnd = Math.random;
    this.poses = [];
    this.restart(start, seed);
  }

  /** What the grouping strength acts on. All zero means it has no effect. */
  get groupingForces() {
    return { links: this.roleLinks.length, wishes: this.softWishes, near: this.board.schematic?.near.length ?? 0, sheets: this.board.schematic?.sheets.length ?? 0 };
  }

  /** Restart ghost-to-solid from the current poses. */
  restart(start?: Pose[], seed = 1): void {
    if (start) this.poses = start.map(p => ({ ...p }));
    this.groupMoves = moveCounts();
    this.pinMountingHoles();
    this.hard?.fixed.forEach((fixed, i) => {
      if (fixed) { this.pinned[i] = true; this.poses[i] = { ...this.board.starts.human[i] }; }
    });
    let s = (seed * 0x9e3779b1) >>> 0;
    this.rnd = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    this.poses.forEach((p, i) => this.load(i, p));
    if (this.rails) this.railAngles = this.poses.map(p => p.rot);
    this.tick = 0; this.progress = 0; this.done = false; this.settling = false; this.legal = false; this.best = null;
    this.refineRun = null; this.congestionGrid = null; this.congestionWeight = 0;
    this.routingMargins = undefined;
    this.relink();
  }

  private pinMountingHoles(): void {
    const automatic = this.pinned === this.mountedPins?.pinned ? this.mountedPins.automatic : new Set<number>();
    for (const [i, hole] of this.mounting.entries()) {
      if (!hole) continue;
      if (this.params.moveMountingHoles) {
        if (automatic.has(i) && !this.board.parts[i].locked && !this.hard?.fixed[i]) this.pinned[i] = false;
      } else {
        if (!this.pinned[i]) automatic.add(i);
        this.pinned[i] = true;
        this.poses[i] = { ...this.board.starts.human[i] };
      }
    }
    this.mountedPins = this.params.moveMountingHoles ? undefined : { pinned: this.pinned, automatic };
  }

  /** Anneal from a legal grid placement without running the physics phase. */
  refine(start: Pose[], { seed, ticks = 300, heat = 0.3, hot = [], hotRadius = 4, stay = 0, routingMargins }: RefineOptions): void {
    this.held = -1;
    this.restart(start, seed);
    this.refineRun = { seed, ticks, heat, hot: hot.map(p => ({ ...p })), hotRadius, stay };
    this.anchors = this.bodyPositions();
    if (stay) {
      // Existing overlaps and connector positions are the designer's choice, unless they break a hard rule.
      const held = this.b.map((_, i) => this.hardFits(i) && (!!this.board.parts[i].connector || !this.fits(i)));
      this.pinned = this.pinned.map((pin, i) => pin || held[i]);
    }
    if (routingMargins?.some(margin => margin.some(value => value > 0))) {
      const margins: RoutingMargin[] = routingMargins.map(margin => [...margin]);
      this.routingMargins = margins;
      this.routingRadii = this.b.map(({ hw, hh }, i) => {
        const [left, right, top, bottom] = margins[i] ?? [0, 0, 0, 0];
        return Math.hypot(hw + Math.max(left, right), hh + Math.max(top, bottom));
      });
    }
    this.progress = PHYSICS;
    if (this.rails?.some((_, i) => this.availableRails(i))) {
      this.snapRails();
      if (!this.b.every((_, i) => this.fits(i))) this.legalize();
    } else if ((this.hard || this.access?.hasRequired) && !this.b.every((_, i) => this.pinned[i] || this.fits(i))) {
      this.legalize();
    }
    this.prepareSettle();
    if (ticks <= 0) { this.progress = 1; this.finish(); }
  }

  step(n = 1): void {
    for (let k = 0; k < n; k++) {
      if (this.done && this.held < 0) return;
      if (this.held >= 0) { this.physics(0.8); this.publish(true); continue; }
      this.tick++;
      if (this.refineRun) {
        const p = Math.min(1, this.tick / this.refineRun.ticks);
        this.progress = PHYSICS + (1 - PHYSICS) * p;
        this.settle(p);
        this.publishEased();
        if (p >= 1) this.finish();
        continue;
      }
      this.progress = Math.min(1, this.tick / RUN_TICKS);
      if (this.progress < PHYSICS) { this.physics(this.progress / PHYSICS); this.publish(true); }
      else {
        if (!this.settling) this.beginSettle();
        this.settle((this.progress - PHYSICS) / (1 - PHYSICS));
        this.publishEased();
        if (this.progress >= 1) this.finish();
      }
    }
  }

  bands(): Band[] {
    const end = (r: PadRef) => {
      const b = this.b[r.part], p = this.poses[r.part], c = Math.cos(p.rot * D2R), s = Math.sin(p.rot * D2R);
      const lx = b.px[r.pad] + b.bx, ly = b.py[r.pad] + b.by;
      return { part: r.part, pad: r.pad, x: p.x + lx * c + ly * s, y: p.y - lx * s + ly * c };
    };
    return [...this.links, ...this.decaps].map(l => ({ net: l.net, a: end(l.a), b: end(l.b), kind: l.kind }));
  }

  /** Drag: the held part is pulled to (x, y), which is its origin; others react. Wakes a finished sim. */
  grab(part: number, x: number, y: number): void {
    if (this.hard?.fixed[part] || this.pinned[part] && this.board.parts[part].connector) return;
    if (this.held !== part) {
      this.held = part; this.done = false; this.settling = false;
      this.poses.forEach((p, i) => {
        if (!this.availableRails(i)) this.load(i, p);
        if (this.railAngles) this.railAngles[i] = p.rot;
      });
    }
    const b = this.b[part], c = Math.cos(b.rot * D2R), s = Math.sin(b.rot * D2R);
    if (this.availableRails(part)) { this.hx = x; this.hy = y; }
    else { this.hx = x + b.bx * c + b.by * s; this.hy = y - b.bx * s + b.by * c; }
  }
  release(): void {
    if (this.held < 0) return;
    this.held = -1; this.wake();
  }
  /** Rotate a part by 45-degree steps. */
  rotate(part: number, steps: number): void {
    if (this.hard?.fixed[part] || this.hard?.rails[part]) return;
    if (this.board.parts[part].connector && (this.pinned[part] || this.availableRails(part))) return;
    this.poses.forEach((p, i) => { if (!this.availableRails(i)) this.load(i, p); });
    const allowed = this.hard?.rotations[part];
    if (allowed?.length) {
      const index = allowed.findIndex(a => angleError(a, this.b[part].rot) <= 0.01) + steps;
      this.b[part].rot = allowed[(index % allowed.length + allowed.length) % allowed.length];
    } else this.b[part].rot = Math.round(this.b[part].rot / 45 + steps) * 45;
    this.publish(true); this.wake();
  }

  /** Resume solid, near the end of the physics phase, so a nudge does not reshuffle the whole board. */
  private wake() {
    this.tick = Math.round(RUN_TICKS * PHYSICS * 0.85);
    this.done = false; this.settling = false; this.best = null; this.refineRun = null; this.congestionGrid = null; this.congestionWeight = 0;
    this.routingMargins = undefined;
    this.relink();
  }

  // --- state -----------------------------------------------------------------------------------
  private load(i: number, p: Pose) {
    const b = this.b[i], c = Math.cos(p.rot * D2R), s = Math.sin(p.rot * D2R);
    b.rot = p.rot; b.cx = p.x + b.bx * c + b.by * s; b.cy = p.y - b.bx * s + b.by * c;
  }
  private toPose(b: Body, at: { cx: number; cy: number; rot: number }): Pose {
    const c = Math.cos(at.rot * D2R), s = Math.sin(at.rot * D2R);
    return { x: at.cx - b.bx * c - b.by * s, y: at.cy + b.bx * s - b.by * c, rot: at.rot };
  }
  private publish(animateRails = false) {
    this.b.forEach((b, i) => {
      if (this.pinned[i]) return;
      const pose = this.toPose(b, b);
      if (this.railAngles && this.availableRails(i)) {
        const angle = this.railAngles[i];
        const turn = ((pose.rot - angle + 540) % 360 + 360) % 360 - 180;
        if (animateRails && Math.abs(turn) > 0.01) pose.rot = angle + turn * 0.18;
        this.railAngles[i] = pose.rot;
      }
      this.poses[i] = pose;
    });
  }
  private publishEased() {
    this.b.forEach((b, i) => {
      if (this.pinned[i]) return;
      if (this.availableRails(i)) { this.poses[i] = this.toPose(b, b); return; }
      const v = this.shown[i]; v.cx += (b.cx - v.cx) * 0.12; v.cy += (b.cy - v.cy) * 0.12;
      v.rot += (((b.rot - v.rot + 540) % 360 + 360) % 360 - 180) * 0.12;
      this.poses[i] = this.toPose(b, v);
    });
  }
  private pad(r: PadRef): Pt {
    const b = this.b[r.part], c = Math.cos(b.rot * D2R), s = Math.sin(b.rot * D2R), x = b.px[r.pad], y = b.py[r.pad];
    return { x: b.cx + x * c + y * s, y: b.cy - x * s + y * c };
  }
  private quad(b: Body, scale = 1, grow = 0): Pt[] {
    const w = b.hw * scale + grow, h = b.hh * scale + grow;
    return boxCorners({ x: b.cx, y: b.cy, rot: b.rot }, { x0: -w, y0: -h, x1: w, y1: h });
  }
  private margin(i: number): number {
    return this.params.gap / 2 + this.params.halo * this.haloFactors[i];
  }
  /** Rectangle that must stay on the board, see edgeBox. */
  private edgeQuad(b: Body): Pt[] {
    return boxCorners({ x: b.cx, y: b.cy, rot: b.rot }, { x0: b.ex, y0: b.ey, x1: b.fx, y1: b.fy });
  }
  private pinQuads(b: Body, scale: number, grow: number, areas = b.through): Pt[][] | undefined {
    if (!areas) return;
    const pose = { x: b.cx, y: b.cy, rot: b.rot };
    return areas.boxes.map(({ x0, x1, y0, y1 }) => boxCorners(pose, {
      x0: x0 * scale - grow, x1: x1 * scale + grow,
      y0: y0 * scale - grow, y1: y1 * scale + grow,
    }));
  }

  private antennaOverlap(a: Body, b: Body, q: Pt[], r: Pt[], scale = 1) {
    return this.oppositeOverlap(q, r, a.antenna && this.pinQuads(a, scale, 0, a.antenna),
      b.antenna && this.pinQuads(b, scale, 0, b.antenna));
  }

  private oppositeOverlap(a: Pt[], b: Pt[], aPins?: Pt[][], bPins?: Pt[][]) {
    let best = { depth: 0, nx: 0, ny: 0, a, b };
    const consider = (u: Pt[], v: Pt[]) => {
      const overlap = quadOverlap(u, v);
      if (overlap.depth > best.depth) best = { ...overlap, a: u, b: v };
    };
    for (const pin of aPins ?? []) {
      consider(pin, b);
      for (const other of bPins ?? []) consider(pin, other);
    }
    for (const pin of bPins ?? []) consider(a, pin);
    return best;
  }

  private pairRadius(a: Body, b: Body, ga: number, gb: number): number {
    const r = (body: Body, grow: number) => Math.max(
      Math.hypot(body.hw + grow, body.hh + grow),
      (body.through?.radius ?? 0) + Math.SQRT2 * grow,
      body.antenna?.radius ?? 0,
    );
    return r(a, ga) + r(b, gb);
  }

  private availableRails(i: number): Rail[] | undefined {
    return this.rails && (this.params.rails || this.hard?.rails[i]) && !this.pinned[i] ? this.rails[i] : undefined;
  }

  /** The active edge of a constrained part, also used to highlight it during dragging. */
  railFor(i: number): Rail | undefined {
    const rails = this.availableRails(i);
    if (!rails) return;
    const b = this.b[i], p = this.toPose(b, b);
    for (const rail of rails) {
      if (rail.rot !== b.rot) continue;
      const spot = railPose(rail, railDistance(rail, p));
      if (Math.hypot(spot.x - p.x, spot.y - p.y) < 1e-7) return rail;
    }
    return nearestRail(rails, p)?.rail;
  }

  private snapRails() {
    this.rails?.forEach((_, i) => {
      const rail = this.railFor(i);
      if (rail) this.load(i, railPose(rail, railDistance(rail, this.toPose(this.b[i], this.b[i])), GRID));
    });
  }

  private padsFit(i: number): boolean {
    const b = this.b[i];
    let rail = this.railFor(i);
    // Pinned parts retain their pose, including connectors already installed on an edge.
    const pinnedRails = this.pinned[i] && this.params.rails ? this.rails?.[i] : undefined;
    if (pinnedRails) {
      const pose = this.toPose(b, b), nearest = nearestRail(pinnedRails, pose);
      if (nearest && nearest.distance < 1e-7 && Math.abs(Math.sin((nearest.pose.rot - pose.rot) * D2R / 2)) < 1e-8) {
        rail = nearest.rail;
      }
    }
    const standard = quadInside(this.board.outline, this.edgeQuad(b), this.board.holes) &&
      withinFrame(this.board.outline, this.board.parts[i], this.toPose(b, b));
    if (!standard && rail && this.antennaRails.has(i)) {
      const part = this.board.parts[i], at = this.toPose(b, b), e = (this.board.edgeClearance ?? 0) + 0.01;
      return part.pads.every(p => quadInside(this.board.outline, boxCorners(at, {
        x0: p.x - p.w / 2 - e, x1: p.x + p.w / 2 + e, y0: p.y - p.h / 2 - e, y1: p.y + p.h / 2 + e,
      }), this.board.holes));
    }
    if (standard || !rail || !this.board.parts[i].connector) return standard;
    const part = this.board.parts[i], pose = this.toPose(b, b);
    const e = (this.board.edgeClearance ?? 0) + 0.01, overhang = part.connector!.overhang;
    return part.pads.every(pad => railPadInside(this.board, rail, boxCorners(pose, {
      x0: pad.x - pad.w / 2 - e, x1: pad.x + pad.w / 2 + e,
      y0: pad.y - pad.h / 2 - e, y1: pad.y + pad.h / 2 + e,
    }), overhang > 0 ? overhang + e * Math.SQRT2 : 0));
  }

  // --- bands ----------------------------------------------------------------------------------
  private weight(net: string): number {
    const { priority } = this.params;
    if (!priority) return 1;
    this.weights ??= this.board.weights ?? Object.fromEntries(netWeights(this.board));
    const weight = Object.hasOwn(this.weights, net) ? this.weights[net] : 1;
    return weight >= 0.1 && weight <= 20 ? 1 + (weight - 1) * priority : 1;
  }

  private relink() {
    this.links = [];
    for (const n of this.nets) {
      const pts = n.pads.map(r => this.pad(r));
      for (const [i, j] of mst(pts)) this.links.push({ net: n.net, a: n.pads[i], b: n.pads[j], kind: 'signal' });
    }
    this.relinkPower();
  }
  /** Big nets do not pull, but a capacitor (or a part with no signal at all) is tied to one nearby power pin. */
  private relinkPower() {
    this.decaps = [];
    const parts = this.board.parts, load = new Map<string, number>();
    const grouping = this.owners.size ? this.groupingStrength() : 0;
    const roleStrength = this.groupingStrength();
    const rolePins = new Set<string>();
    for (const link of this.roleLinks) {
      // A designer's decision does not fade when grouping is relaxed.
      const strength = link.reviewed ? 1 : roleStrength;
      if (!strength) continue;
      rolePins.add(link.a.part + ':' + link.a.pad);
      this.decaps.push({ ...link, strength: strength * link.strength! });
    }
    const preference = this.diag * grouping / Math.max(0.000001, 1 - grouping);
    const big = [...netPads(parts)].filter(([net, p]) => p.length > MAX_SIGNAL_PADS && !isGround(net));
    for (const [net, pads] of big) {
      const pins = pads.filter(r => parts[r.part].pads.length >= 4 && !this.rolesOff.has(r.part));
      if (!pins.length) continue;
      for (const r of pads) {
        const p = parts[r.part];
        if (this.rolesOff.has(r.part) || rolePins.has(r.part + ':' + r.pad) ||
            p.pads.length >= 4 || !(/^C\d/.test(p.ref) || this.partNets[r.part].length === 0)) continue;
        const at = this.pad(r); let best: PadRef | undefined, bd = Infinity;
        const key = r.part + ':' + r.pad;
        const hint = preference ? this.owners.get(key) : undefined;
        for (const q of pins) {
          if (this.rejectedOwners.size && this.rejectedOwners.has(key + ':' + q.part + ':' + q.pad)) continue;
          best ??= q;
          const w = this.pad(q);
          let d = octLength(w.x - at.x, w.y - at.y) + 4 * (load.get(q.part + ':' + q.pad) ?? 0);
          if (hint && hint.owner === q.part && (hint.ownerPin === undefined || hint.ownerPin === q.pad)) d -= preference;
          if (d < bd) { bd = d; best = q; }
        }
        if (!best) continue;
        const ownerKey = best.part + ':' + best.pad; load.set(ownerKey, (load.get(ownerKey) ?? 0) + 1);
        this.decaps.push({ net, a: r, b: best, kind: 'decap' });
      }
    }
    if (!grouping) return;
    // Smaller supply nets already pull as signals, but to whatever pad is closest. The drawing knows which chip is meant.
    const tied = new Set(big.map(([net]) => net));
    for (const { part, pin, owner, ownerPin } of this.owners.values()) {
      const net = parts[part]?.pads[pin]?.net;
      if (!net || tied.has(net) || !parts[owner] || this.rolesOff.has(part) || this.rolesOff.has(owner) ||
          rolePins.has(part + ':' + pin)) continue;
      const at = this.pad({ part, pad: pin });
      let best = -1, bd = Infinity;
      parts[owner].pads.forEach((p, pad) => {
        if (p.net !== net || (ownerPin !== undefined && ownerPin !== pad) ||
            this.rejectedOwners.size && this.rejectedOwners.has(part + ':' + pin + ':' + owner + ':' + pad)) return;
        const w = this.pad({ part: owner, pad }), d = octLength(w.x - at.x, w.y - at.y);
        if (d < bd) { bd = d; best = pad; }
      });
      if (best >= 0) this.decaps.push({ net, a: { part, pad: pin }, b: { part: owner, pad: best }, kind: 'decap', strength: grouping });
    }
  }

  private groupingStrength(): number {
    return clamp(this.params.grouping, 0, 1) || 0;
  }

  // --- phase 1: rubber bands ------------------------------------------------------------------
  private physics(p: number) {
    const B = this.b, n = B.length, held = this.held >= 0;
    if (this.tick % 4 === 0 || held) this.relink();
    const fx = new Float64Array(n), fy = new Float64Array(n), tq = new Float64Array(n), cnt = new Float64Array(n);
    const rails = this.params.rails || this.hard ? this.rails : undefined;
    const targets = rails?.map((_, i) => this.availableRails(i) ? { x: 0, y: 0, weight: 0 } : undefined);
    for (const set of [this.links, this.decaps]) for (const l of set) {
      if (l.a.part === l.b.part) continue;
      const a = this.pad(l.a), b = this.pad(l.b), dx = b.x - a.x, dy = b.y - a.y, ax = Math.abs(dx), ay = Math.abs(dy);
      // Constant tension along the steepest descent of the 45-degree length, softened close to contact and to the axes.
      const base = l.kind === 'decap' ? DECAP_WEIGHT * (l.strength ?? 1) : 1;
      const weight = base * this.weight(l.net);
      const soft = Math.min(1, (ax + ay) / 0.6), w = weight * soft;
      const major = (v: number) => Math.tanh(v / 0.2), minor = (v: number) => OCT * Math.tanh(v / 0.2);
      const gx = w * (ax > ay ? major(dx) : minor(dx)), gy = w * (ax > ay ? minor(dy) : major(dy));
      const A = B[l.a.part], C = B[l.b.part];
      fx[l.a.part] += gx; fy[l.a.part] += gy; tq[l.a.part] += gx * (a.y - A.cy) - gy * (a.x - A.cx); cnt[l.a.part] += base * soft;
      fx[l.b.part] -= gx; fy[l.b.part] -= gy; tq[l.b.part] += -gx * (b.y - C.cy) + gy * (b.x - C.cx); cnt[l.b.part] += base * soft;
      if (targets) {
        const u = targets[l.a.part], v = targets[l.b.part];
        if (u) { u.x += weight * b.x; u.y += weight * b.y; u.weight += weight; }
        if (v) { v.x += weight * a.x; v.y += weight * a.y; v.weight += weight; }
      }
    }
    const grouping = this.groupingStrength();
    if (grouping && (this.schematicGrouping || this.roleWishes) && (this.tick % 16 === 0 || !this.fill.length)) {
      this.fill = localFill(B);
      this.schematicGrouping?.recenter(this.fill);
    }
    if (grouping) this.schematicGrouping?.addForces(fx, fy, grouping);
    this.wishes?.addForces(fx, fy, tq, grouping, this.fill);
    const pull = this.params.tension * this.diag * 0.004 * (1 - 0.7 * p), shake = this.params.shake * this.diag * 0.004 * (1 - smooth(p / 0.8));
    for (let i = 0; i < n; i++) {
      if (this.pinned[i]) continue;
      const b = B[i];
      const spans = this.hard ? this.availableRails(i) : rails?.[i];
      if (spans) {
        const current = this.toPose(b, b);
        if (i === this.held) {
          this.load(i, nearestRail(spans, { x: this.hx, y: this.hy })!.pose);
        } else {
          let rail = this.railFor(i)!;
          const target = targets![i];
          let position = railDistance(rail, current);
          if (target?.weight && pull > 0) {
            const point = { x: target.x / target.weight, y: target.y / target.weight };
            const here = nearestRail([rail], point)!, next = nearestRail(spans, point)!;
            if (next.distance + 0.6 + 3 * p * p < here.distance) {
              rail = next.rail;
              position = railDistance(rail, point);
            }
          }
          const { x, y } = rail.tangent;
          const slide = (x * fx[i] + y * fy[i]) * pull / Math.max(1, Math.sqrt(cnt[i]) * 1.2);
          this.load(i, railPose(rail, position + slide + (this.rnd() - 0.5) * shake));
        }
        continue;
      }
      if (i === this.held) {
        const dx = this.hx - b.cx, dy = this.hy - b.cy, d = Math.hypot(dx, dy), m = Math.min(1, 1.2 / (d || 1));
        b.cx += dx * m; b.cy += dy * m; continue;
      }
      const k = 1 / Math.max(1, Math.sqrt(cnt[i]) * 1.2);
      b.cx += fx[i] * pull * k + (this.rnd() - 0.5) * shake;
      b.cy += fy[i] * pull * k + (this.rnd() - 0.5) * shake;
      // Band torque against notches every 45 degrees, deeper at every 90.
      const notch = this.params.detent * (0.4 + 5 * p * p);
      const a = b.rot * D2R;
      const spin = (tq[i] * pull * k) / b.gyr / D2R - notch * (0.5 * Math.sin(8 * a) + 0.6 * Math.sin(4 * a)) + (this.rnd() - 0.5) * shake * 20;
      b.rot += clamp(spin, -6, 6);
    }
    // Ghost to solid: bodies grow from nothing to full size, and push harder as they do.
    const scale = held ? 1 : smooth((p - 0.08) / (SOLID / PHYSICS)), stiff = held ? 0.6 : 0.15 + 0.55 * p;
    for (let it = 0; it < (p > 0.5 ? 4 : 2); it++) { if (scale > 0.02) this.separate(scale, stiff); this.wall(0.3 + 0.6 * p); }
  }

  private separate(scale: number, stiff: number) {
    const B = this.b, grow = B.map((_, i) => this.margin(i) * scale);
    const q = B.map((b, i) => this.quad(b, scale, grow[i]));
    const rails = this.params.rails ? this.rails?.map((_, i) => this.railFor(i)) : undefined;
    for (let i = 0; i < B.length; i++) for (let j = i + 1; j < B.length; j++) {
      const a = B[i], b = B[j];
      const opposite = a.side !== b.side;
      if (opposite && !a.through && !b.through && !a.antenna && !b.antenna) continue;
      const r = opposite || a.antenna || b.antenna ? this.pairRadius(a, b, grow[i], grow[j]) :
        Math.hypot(a.hw + grow[i], a.hh + grow[i]) + Math.hypot(b.hw + grow[j], b.hh + grow[j]);
      if (Math.abs(a.cx - b.cx) > r || Math.abs(a.cy - b.cy) > r) continue;
      let pins = opposite ? this.oppositeOverlap(q[i], q[j], this.pinQuads(a, scale, grow[i]), this.pinQuads(b, scale, grow[j])) : undefined;
      let o = pins ?? quadOverlap(q[i], q[j]);
      if (a.antenna || b.antenna) {
        const margin = this.antennaOverlap(a, b, q[i], q[j], scale);
        if (margin.depth > o.depth) o = pins = margin;
      }
      if (o.depth <= 0) continue;
      let wi = this.pinned[i] || i === this.held ? 0 : 1 / a.area, wj = this.pinned[j] || j === this.held ? 0 : 1 / b.area;
      const railA = rails?.[i], railB = rails?.[j];
      const alignment = (rail?: Rail) => rail ? o.nx * rail.tangent.x + o.ny * rail.tangent.y : 1;
      let ai = alignment(railA), aj = alignment(railB);
      let t = wi * ai * ai + wj * aj * aj;
      // A shallow overlap across a rail must still slide apart when neither body can move across it.
      const tangent = (wi && railA ? railA : wj ? railB : undefined)?.tangent;
      if (t < 1e-8 && tangent) {
        const dot = (p: Pt) => p.x * tangent.x + p.y * tangent.y;
        const u = (pins?.a ?? q[i]).map(dot), v = (pins?.b ?? q[j]).map(dot);
        const pos = Math.max(...u) - Math.min(...v), neg = Math.max(...v) - Math.min(...u);
        const sign = pos < neg ? 1 : -1;
        o = { depth: Math.min(pos, neg), nx: sign * tangent.x, ny: sign * tangent.y };
        ai = alignment(railA); aj = alignment(railB);
        t = wi * ai * ai + wj * aj * aj;
      }
      if (t < 1e-8) continue;
      wi /= t; wj /= t;
      const d = o.depth * stiff;
      const move = (index: number, k: number, rail: Rail | undefined, align: number) => {
        if (!k) return;
        const c = B[index], ox = c.cx, oy = c.cy;
        let dx = o.nx * d * k, dy = o.ny * d * k;
        if (rail) {
          const origin = this.toPose(c, c);
          this.load(index, railPose(rail, railDistance(rail, origin) + d * k * align));
          dx = c.cx - ox; dy = c.cy - oy;
        } else { c.cx += dx; c.cy += dy; }
        for (const v of q[index]) { v.x += dx; v.y += dy; }
      };
      move(i, -wi, railA, ai); move(j, wj, railB, aj);
    }
  }

  private wall(stiff: number) {
    this.edge(stiff, this.board.outline, true);
    for (const h of this.board.holes ?? []) this.edge(stiff, h, false);
  }
  /** Push pad corners back to the allowed side of a board edge or cutout. */
  private edge(stiff: number, o: Pt[], keepIn: boolean) {
    this.b.forEach((b, i) => {
      if (this.pinned[i] || this.availableRails(i)) return;
      let mx = 0, my = 0, worst = 0;
      for (const c of this.edgeQuad(b)) {
        if (inside(o, c.x, c.y) === keepIn) continue;
        let bd = Infinity, bx = 0, by = 0;
        for (let k = 0, j = o.length - 1; k < o.length; j = k++) {
          const ex = o[k].x - o[j].x, ey = o[k].y - o[j].y, t = clamp(((c.x - o[j].x) * ex + (c.y - o[j].y) * ey) / (ex * ex + ey * ey || 1), 0, 1);
          const dx = o[j].x + ex * t - c.x, dy = o[j].y + ey * t - c.y, d = Math.hypot(dx, dy);
          if (d < bd) { bd = d; bx = dx; by = dy; }
        }
        if (bd > worst) { worst = bd; mx = bx; my = by; }
      }
      if (worst) { const k = stiff * (1 + 0.05 / worst); b.cx += mx * k; b.cy += my * k; }
    });
  }

  // --- phase 2: settle on the grid while the bands keep pulling ---------------------------------
  private beginSettle() {
    const shown = this.bodyPositions();
    this.b.forEach((b, i) => {
      if (this.pinned[i] || this.availableRails(i)) return;
      const angles = this.hard?.rotations[i];
      b.rot = angles?.reduce((best, a) => angleError(a, b.rot) < angleError(best, b.rot) ? a : best, angles[0])
        ?? angle(Math.round(b.rot / 45) * 45);
      this.snap(b);
    });
    this.snapRails();
    this.legalize();
    this.prepareSettle(shown);
  }
  private bodyPositions() {
    return this.b.map(({ cx, cy, rot }) => ({ cx, cy, rot }));
  }
  private prepareSettle(shown = this.bodyPositions()) {
    this.settling = true;
    this.shown = shown;
    this.relinkPower();
    this.settleGrouping = this.groupingStrength();
    this.nets.forEach((_, i) => this.measure(i));
  }
  private snap(b: Body) {
    const p = this.toPose(b, b), x = Math.round(p.x / GRID) * GRID, y = Math.round(p.y / GRID) * GRID;
    b.cx += x - p.x; b.cy += y - p.y;
  }
  diagnose(): Diagnosis {
    const unresolved: Conflict[] = [];
    let proof: string | undefined;
    const area = { F: 0, B: 0 };
    this.b.forEach((b, i) => {
      if (this.pinned[i] && (!(this.hard || this.access?.hasRequired) || this.hardFits(i))) return;
      const c = { part: i, edge: false, rail: !!this.availableRails(i), blockers: [] };
      // Count only the portion required inside the board, inset for overlap tolerance.
      if (!c.rail && this.margin(i) >= 0) {
        const w = Math.min(b.hw, b.fx) - Math.max(-b.hw, b.ex);
        const h = Math.min(b.hh, b.fy) - Math.max(-b.hh, b.ey);
        area[b.side] += Math.max(0, w - 0.002) * Math.max(0, h - 0.002);
      }
      if (this.fits(i, undefined, c)) return;
      unresolved.push(c);
      // A required rectangle cannot have a longer diagonal than the entire board's bounding box.
      if (!c.rail && Math.hypot(b.fx - b.ex, b.fy - b.ey) > this.diag + 1e-6)
        proof = this.board.parts[i].ref + ' exceeds the board diagonal';
    });
    const xs = this.board.outline.map(p => p.x), ys = this.board.outline.map(p => p.y);
    const frame = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
    for (const side of ['F', 'B'] as const) if (area[side] > frame + 1e-6)
      proof ??= 'Required area on ' + side + ' exceeds the board bounding box';
    const result = diagnosis(this.board, unresolved, proof);
    if (this.hard) {
      const { composition, rules } = this.hard;
      const poses = composition.expand(this.b.map(b => this.toPose(b, b)));
      const broken = checkConstraints(composition.source, rules, poses);
      result.restrictions.push(...new Set(broken.map(r => r.rule)));
    }
    if (this.access?.hasRequired && this.access.findings(this.accessPose!, undefined, undefined, true)
      .some(f => f.edge || f.blockers.length)) result.restrictions.push('access');
    return result;
  }

  private fits(i: number, others?: boolean[], conflict?: Conflict): boolean {
    const b = this.b[i], g = this.margin(i), q = this.quad(b, 1, g);
    if (!this.padsFit(i)) {
      if (!conflict) return false;
      conflict.edge = true;
    }
    for (let j = 0; j < this.b.length; j++) {
      if (j === i || (others && !others[j])) continue;
      if (this.overlapDepth(i, j, q, g) > 0.001) {
        if (!conflict) return false;
        conflict.blockers.push({ part: j, pinned: this.pinned[j], through: b.side !== this.b[j].side });
      }
    }
    if (!this.hardFits(i, others)) {
      if (!conflict) return false;
      conflict.edge = true;
    }
    return !conflict || (!conflict.edge && !conflict.blockers.length);
  }
  private hardFits(i: number, others?: boolean[]): boolean {
    if (this.access?.hasRequired && this.accessFindings([i], true, others).some(f => f.edge || f.blockers.length)) return false;
    return !this.hard || this.hard.fits(i, others, j => {
      if (i === j || this.b[i].side !== this.b[j].side || this.hard!.composition.board !== this.hard!.composition.source ||
        this.pinned[i] && this.pinned[j]) return -Infinity;
      const a = this.margin(i), b = this.margin(j);
      return a >= 0 && b >= 0 ? a + b - 0.001 : -Infinity;
    });
  }
  private accessFindings(parts: number[], required = false, others?: boolean[]) {
    const { members, map } = this.accessMap!, moved = new Set(parts.flatMap(i => members[i]));
    return this.access!.findings(this.accessPose!, moved, others && (i => moved.has(i) || others[map[i]]), required);
  }
  private overlapDepth(i: number, j: number, q: Pt[], g: number): number {
    const b = this.b[i], o = this.b[j], opposite = o.side !== b.side;
    if (opposite && !b.through && !o.through && !b.antenna && !o.antenna) return 0;
    const h = this.margin(j), r = opposite || b.antenna || o.antenna ? this.pairRadius(b, o, g, h) :
      Math.hypot(b.hw + g, b.hh + g) + Math.hypot(o.hw + h, o.hh + h);
    if (Math.abs(o.cx - b.cx) > r || Math.abs(o.cy - b.cy) > r) return 0;
    const other = this.quad(o, 1, h);
    const depth = opposite ? this.oppositeOverlap(q, other, this.pinQuads(b, 1, g), this.pinQuads(o, 1, h)).depth :
      quadOverlap(q, other).depth;
    return b.antenna || o.antenna ? Math.max(depth, this.antennaOverlap(b, o, this.quad(b), this.quad(o)).depth) : depth;
  }
  /** How badly the given parts overlap others or leave the board; 0 when all fit. */
  private trouble(parts: number[]): number {
    let v = 0;
    for (const i of parts) {
      const b = this.b[i], g = this.margin(i), q = this.quad(b, 1, g);
      if (!this.padsFit(i)) v += 5;
      if (!this.hardFits(i)) v += 5;
      for (let j = 0; j < this.b.length; j++) {
        if (j === i || (j < i && parts.includes(j))) continue;
        const d = this.overlapDepth(i, j, q, g);
        if (d > 0.001) v += 0.2 + d;
      }
    }
    return v;
  }
  /** Big parts first: each takes the nearest free grid spot to where the physics left it. */
  private legalize() {
    const placed = this.pinned.slice(), order = this.b.map((_, i) => i).filter(i => !this.pinned[i]).sort((a, b) =>
      Number(!!this.availableRails(b)) - Number(!!this.availableRails(a)) || this.b[b].area - this.b[a].area);
    for (const i of order) {
      const b = this.b[i], ox = b.cx, oy = b.cy, or = b.rot;
      const spans = this.availableRails(i);
      let ok = this.fits(i, placed);
      if (!ok && spans) {
        const spot = this.legalRailSpots(i, placed, spans, true)[0];
        if (spot) { Object.assign(b, { cx: spot.cx, cy: spot.cy, rot: spot.rot }); ok = true; }
      }
      for (let r = 0.2; !spans && !ok && r < this.diag; r += r < 3 ? 0.2 : 0.5) {
        const n = Math.max(8, Math.ceil((6.28 * r) / 0.4));
        for (let k = 0; !ok && k < n; k++) for (const rot of this.hard?.rotations[i] ?? [or, (or + 90) % 360]) {
          b.rot = rot; b.cx = ox + r * Math.cos((6.2832 * k) / n); b.cy = oy + r * Math.sin((6.2832 * k) / n); this.snap(b);
          if ((ok = this.fits(i, placed))) break;
        }
      }
      if (!ok) {
        Object.assign(b, { cx: ox, cy: oy, rot: or });
        const hasOppositePins = b.through || this.b.some(o => o.side !== b.side && o.through);
        for (const j of spans || hasOppositePins ? order : order.slice(0, 3)) {
          const o = this.b[j];
          if (!placed[j] || (o.side !== b.side && !o.through && !b.through && !this.hard?.mates[i].includes(j))) continue;
          if ((ok = this.legalizePair(j, i, placed))) break;
        }
        if (!ok && !spans) {
          const at = this.legalSpots(i, placed)[0];
          if (at) Object.assign(b, { cx: at.cx, cy: at.cy, rot: at.rot });
        }
      }
      placed[i] = true;
    }
    this.repair(240);
  }

  private repair(rounds: number) {
    if (this.b.every((_, i) => this.pinned[i] || this.fits(i))) return;
    repack({
      board: this.board, pinned: this.pinned, grid: GRID, rnd: this.rnd,
      read: i => this.toPose(this.b[i], this.b[i]), put: (i, p) => this.load(i, p),
      margin: i => this.margin(i), fits: (i, placed) => this.fits(i, placed), trouble: parts => this.trouble(parts),
      rotations: this.hard?.rotations, region: this.hard && ((i, rot) => this.hard!.regionAt(i, rot)),
      rails: i => {
        const spans = this.availableRails(i);
        return spans && this.legalRailSpots(i, this.pinned, spans).map(p => this.toPose(this.b[i], p));
      },
    }, rounds);
  }

  private legalRailSpots(i: number, placed: boolean[], rails: Rail[], first = false): Spot[] {
    const b = this.b[i], at = { cx: b.cx, cy: b.cy, rot: b.rot }, candidates: (Position & { cost: number })[] = [];
    for (const rail of rails) {
      const steps = Math.floor((rail.max - rail.min + 1e-8) / GRID);
      for (let n = 0; n <= steps; n++) {
        this.load(i, railPose(rail, rail.min + n * GRID));
        candidates.push({ cx: b.cx, cy: b.cy, rot: b.rot, cost: Math.hypot(b.cx - at.cx, b.cy - at.cy) });
      }
    }
    const g = this.margin(i), out: Spot[] = [];
    for (const { cx, cy, rot, cost } of candidates.sort((a, b) => a.cost - b.cost)) {
      Object.assign(b, { cx, cy, rot });
      if (!this.fits(i, placed)) continue;
      out.push({ cx, cy, rot, cost, quad: this.quad(b, 1, g), pins: this.pinQuads(b, 1, g) });
      if (first) break;
    }
    Object.assign(b, at);
    return out;
  }

  /** Sample the available span at each rotation, including the nearest and edge-aligned grid points. */
  private legalSpots(i: number, placed: boolean[]): Spot[] {
    const spans = this.availableRails(i);
    if (spans) return this.legalRailSpots(i, placed, spans);
    const outline = this.board.outline, xs = outline.map(p => p.x), ys = outline.map(p => p.y);
    const b = this.b[i], at = { cx: b.cx, cy: b.cy, rot: b.rot };
    const g = this.margin(i), radius = Math.hypot(b.hw, b.hh);
    const out: Spot[] = [];
    const axis = (lo: number, hi: number, origin: number) => {
      const midpoint = (lo + hi) / 2, interval = hi - lo;
      lo = Math.ceil(lo / GRID); hi = Math.floor(hi / GRID);
      if (lo > hi) return this.hard && interval >= 0 ? [midpoint] : [];
      const near = clamp(Math.round(origin / GRID), lo, hi);
      const steps = clamp(Math.ceil((hi - lo) / 10), 1, 40);
      const interior = Array.from({ length: steps - 1 }, (_, n) => Math.round(lo + (hi - lo) * (n + 1) / steps));
      return [...new Set([near, lo, Math.min(lo + 1, hi), Math.max(hi - 1, lo), hi, ...interior])].map(n => n * GRID);
    };
    const rotations = this.hard?.rotations[i] ?? Array.from({ length: 8 }, (_, k) => (at.rot + k * 45) % 360);
    for (const rot of rotations) {
      const turn = angle(rot - at.rot);
      b.rot = rot; b.cx = 0; b.cy = 0;
      const offsets = this.edgeQuad(b), p = this.toPose(b, b);
      const dx = offsets.map(v => v.x - p.x), dy = offsets.map(v => v.y - p.y);
      const r = this.hard?.regionAt(i, rot);
      const x = axis(Math.max(Math.min(...xs) - Math.min(...dx), r?.x0 ?? -Infinity), Math.min(Math.max(...xs) - Math.max(...dx), r?.x1 ?? Infinity), at.cx + p.x);
      const y = axis(Math.max(Math.min(...ys) - Math.min(...dy), r?.y0 ?? -Infinity), Math.min(Math.max(...ys) - Math.max(...dy), r?.y1 ?? Infinity), at.cy + p.y);
      const spin = Math.min(turn, 360 - turn) / 90 * radius;
      for (const px of x) for (const py of y) {
        b.cx = px - p.x; b.cy = py - p.y;
        if (!this.fits(i, placed)) continue;
        const cost = Math.hypot(b.cx - at.cx, b.cy - at.cy) + spin;
        out.push({ cx: b.cx, cy: b.cy, rot: b.rot, quad: this.quad(b, 1, g), cost, pins: this.pinQuads(b, 1, g) });
      }
    }
    Object.assign(b, at);
    return out.sort((a, b) => a.cost - b.cost);
  }

  /** Reopen one earlier placement and choose the least disruptive pair of spots. */
  private legalizePair(i: number, j: number, placed: boolean[]): boolean {
    const fixed = placed.slice();
    fixed[i] = false;
    if (this.hard) fixed[j] = false;
    const a = this.legalSpots(i, fixed);
    if (!a.length) return false;
    const b = this.legalSpots(j, fixed);
    if (!b.length) return false;
    const opposite = this.b[i].side !== this.b[j].side;
    const radius = this.pairRadius(this.b[i], this.b[j], this.margin(i), this.margin(j));
    let cost = Infinity, bestA, bestB;
    const save = this.hard ? [i, j].map(k => ({ cx: this.b[k].cx, cy: this.b[k].cy, rot: this.b[k].rot })) : undefined;
    for (const u of a) {
      if (u.cost + b[0].cost >= cost) break;
      for (const v of b) {
        if (u.cost + v.cost >= cost) break;
        if (Math.abs(u.cx - v.cx) <= radius && Math.abs(u.cy - v.cy) <= radius) {
          const overlap = opposite ? this.oppositeOverlap(u.quad, v.quad, u.pins, v.pins) : quadOverlap(u.quad, v.quad);
          if (overlap.depth > 0.001) continue;
        }
        if (this.hard) {
          Object.assign(this.b[i], { cx: u.cx, cy: u.cy, rot: u.rot });
          Object.assign(this.b[j], { cx: v.cx, cy: v.cy, rot: v.rot });
          fixed[i] = fixed[j] = true;
          if (!this.fits(i, fixed) || !this.fits(j, fixed)) continue;
        }
        cost = u.cost + v.cost; bestA = u; bestB = v;
        break;
      }
    }
    if (!bestA || !bestB) {
      if (save) [i, j].forEach((k, n) => Object.assign(this.b[k], save[n]));
      return false;
    }
    const { cx, cy, rot } = bestA;
    Object.assign(this.b[i], { cx, cy, rot });
    Object.assign(this.b[j], { cx: bestB.cx, cy: bestB.cy, rot: bestB.rot });
    return true;
  }

  private measure(i: number) {
    const n = this.nets[i], pts = n.pads.map(r => this.pad(r)), seg: Seg[] = []; let len = 0;
    for (const [a, b] of mst(pts)) { len += octLength(pts[a].x - pts[b].x, pts[a].y - pts[b].y); seg.push({ net: n.net, a: pts[a], b: pts[b] }); }
    this.segs[i] = seg; this.netLen[i] = len;
  }

  private routingSpace(parts: number[], margins: readonly RoutingMargin[]): number {
    const moved = new Set(parts);
    const quad = (i: number) => {
      const { cx, cy, rot, hw, hh } = this.b[i];
      const [left, right, top, bottom] = margins[i] ?? [0, 0, 0, 0];
      return boxCorners({ x: cx, y: cy, rot }, { x0: -hw - left, x1: hw + right, y0: -hh - top, y1: hh + bottom });
    };
    let cost = 0;
    for (const i of parts) {
      const a = this.b[i];
      let corners: Pt[] | undefined;
      for (const [j, b] of this.b.entries()) {
        if (i === j || (j < i && moved.has(j)) || a.side !== b.side) continue;
        if (!margins[i]?.some(Boolean) && !margins[j]?.some(Boolean)) continue;
        const reach = this.routingRadii[i] + this.routingRadii[j];
        if ((a.cx - b.cx) ** 2 + (a.cy - b.cy) ** 2 >= reach ** 2) continue;
        const { depth } = quadOverlap(corners ??= quad(i), quad(j));
        // Smooth near contact, with a steady push when the requested space is far from available.
        cost += depth * depth / (depth + 0.15);
      }
    }
    return ROUTING_SPACE_COST * cost;
  }
  /** Cost of everything attached to the given nets and parts. */
  private local(nets: number[], parts: number[], recenter = false): number {
    let c = 0;
    const mine = new Set(nets);
    for (const i of nets) {
      const weight = this.weight(this.nets[i].net);
      c += weight * this.netLen[i];
      for (const s of this.segs[i]) {
        const x0 = Math.min(s.a.x, s.b.x), x1 = Math.max(s.a.x, s.b.x), y0 = Math.min(s.a.y, s.b.y), y1 = Math.max(s.a.y, s.b.y);
        for (let j = 0; j < this.segs.length; j++) {
          if (j === i || (mine.has(j) && j < i)) continue;
          for (const t of this.segs[j]) {
            if ((t.a.x < x0 && t.b.x < x0) || (t.a.x > x1 && t.b.x > x1) || (t.a.y < y0 && t.b.y < y0) || (t.a.y > y1 && t.b.y > y1)) continue;
            if (segmentsCross(s.a, s.b, t.a, t.b)) {
              c += this.params.priority
                ? this.params.crossCost * Math.sqrt(Math.max(0, weight) * Math.max(0, this.weight(t.net)))
                : this.params.crossCost;
            }
          }
        }
      }
    }
    for (const l of this.decaps) if (parts.includes(l.a.part) || parts.includes(l.b.part)) {
      const a = this.pad(l.a), b = this.pad(l.b); c += (DECAP_WEIGHT * (l.strength ?? 1) * this.weight(l.net)) * octLength(a.x - b.x, a.y - b.y);
      if (l.limit !== undefined) c += OVERSHOOT * Math.max(0, Math.hypot(a.x - b.x, a.y - b.y) - l.limit);
    }
    for (const i of parts) if (this.b[i].rot % 90 && !this.availableRails(i)) c += 0.3 * this.params.detent; // 45s are fine, 90s are nicer
    if (this.settleGrouping && this.schematicGrouping) {
      // Price stationary sheet members too, without changing the current sweep's centres on rejection.
      if (recenter) {
        const trial = this.trialGrouping ??= new SchematicGrouping(this.board.schematic!, this.b);
        trial.recenter(this.fill);
        c += this.settleGrouping * trial.local(this.b.map((_, i) => i));
      } else c += this.settleGrouping * this.schematicGrouping.local(parts);
    }
    if (this.routingMargins) c += this.routingSpace(parts, this.routingMargins);
    const stay = this.refineRun?.stay;
    if (stay) for (const i of parts) {
      const b = this.b[i], home = this.anchors![i];
      c += stay * (Math.hypot(b.cx - home.cx, b.cy - home.cy) + angleError(b.rot, home.rot) * D2R * Math.hypot(b.hw, b.hh));
    }
    if (this.wishes) c += this.wishes.local(parts, this.settleGrouping, this.fill);
    if (this.access) for (const { rule, edge, blockers } of this.accessFindings(parts))
      if (!hardAccess(rule)) c += accessCost(rule.priority, edge, blockers);
    return c;
  }

  private updateCongestion(): CongestionGrid | null {
    const { congestion, layers = 2 } = this.params;
    if (congestion !== this.congestionWeight || (this.congestionGrid && this.congestionGrid.layers !== layers)) {
      this.best = null;
      this.congestionWeight = congestion;
    }
    if (!congestion) this.congestionGrid = null;
    else if (this.congestionGrid?.layers !== layers) {
      const grid = new CongestionGrid(this.board, layers);
      this.b.forEach((b, i) => grid.setPart(i, this.toPose(b, b)));
      this.segs.forEach((segments, i) => grid.setNet(i, segments));
      grid.finish(true);
      this.congestionGrid = grid;
    }
    return this.congestionGrid;
  }

  private rememberBest(grid: CongestionGrid | null) {
    const cost = this.local(this.nets.map((_, k) => k), this.b.map((_, k) => k))
      + (grid ? this.params.congestion * grid.total : 0);
    if (!this.best || cost < this.best.cost) this.best = { cost, at: this.bodyPositions() };
  }

  private nearHotSpot(i: number, { hot, hotRadius }: Required<Omit<RefineOptions, 'routingMargins'>>): boolean {
    const b = this.b[i], c = Math.cos(b.rot * D2R), s = Math.sin(b.rot * D2R);
    return hot.some(point => {
      const dx = point.x - b.cx, dy = point.y - b.cy;
      const x = Math.max(0, Math.abs(dx * c - dy * s) - b.hw);
      const y = Math.max(0, Math.abs(dx * s + dy * c) - b.hh);
      return x * x + y * y <= hotRadius * hotRadius;
    });
  }

  private proposeGroup(groups: MoveGroup[], reach: number, temp: number, grid: CongestionGrid | null, hot: number[]) {
    const pick = () => groups[Math.floor(this.rnd() * groups.length)];
    const group = pick(), r = this.rnd();
    const kind: MoveKind = r < 0.45 ? 'translate' : r < 0.65 ? 'rotate' : r < 0.75 && groups.length > 1 ? 'swap' : 'flex';
    this.groupMoves[kind].proposed++;
    const other = kind === 'swap' ? pick() : undefined;
    if (other && other.parts.some(i => group.parts.includes(i))) return;
    const parts = group.parts.filter(i => !this.pinned[i]);
    const split = parts.length;
    if (other) parts.push(...other.parts.filter(i => !this.pinned[i]));
    if (!split || other && split === parts.length) return;

    const pivot = ({ anchor, member, parts }: MoveGroup) => {
      if (member !== undefined && this.hard) {
        const { x, y } = this.hard.pose(member);
        return { cx: x, cy: y };
      }
      if (anchor !== undefined) return this.b[anchor];
      let cx = 0, cy = 0;
      for (const i of parts) { cx += this.b[i].cx; cy += this.b[i].cy; }
      return { cx: cx / parts.length, cy: cy / parts.length };
    };
    const { cx, cy } = pivot(group);
    let dx = 0, dy = 0, turn = 0, stretch = 0, shear = 0;
    if (other) {
      const target = pivot(other);
      dx = target.cx - cx; dy = target.cy - cy;
    } else if (kind === 'translate') {
      const d = Math.max(GRID, reach * this.rnd() ** 2), a = this.rnd() * Math.PI * 2;
      dx = d * Math.cos(a); dy = d * Math.sin(a);
    } else if (kind === 'rotate') {
      const k = parts.find(i => this.hard?.rotations[i]?.length);
      const angles = k === undefined ? [90, 180, 270, 45, -45] :
        this.hard!.rotations[k]!.map(a => angle(a - this.b[k].rot)).filter(a => a > 0.01);
      if (!angles.length) return;
      turn = angles[Math.floor(this.rnd() * angles.length)];
    } else {
      const scale = group.cohesion === 'tight' ? 0.12 : group.cohesion === 'loose' ? 0.4 : 0.25;
      // Also try diagonal axes so a straight row can tilt without turning the parts.
      const amount = (2 * this.rnd() - 1) * scale;
      if (this.rnd() < 0.7) stretch = amount;
      else shear = amount;
    }
    const c = Math.cos(turn * D2R), s = Math.sin(turn * D2R);
    const save = parts.map(k => ({ cx: this.b[k].cx, cy: this.b[k].cy, rot: this.b[k].rot }));
    const restore = () => parts.forEach((k, q) => Object.assign(this.b[k], save[q]));
    let changed = false;
    for (const [n, i] of parts.entries()) {
      const b = this.b[i], x = b.cx - cx, y = b.cy - cy, sign = n < split ? 1 : -1;
      b.cx += sign * dx + x * (c - 1 + stretch) + y * (s + shear);
      b.cy += sign * dy + y * (c - 1 - stretch) + x * (shear - s);
      if (turn) b.rot = angle(b.rot + turn);
      const allowed = this.hard?.rotations[i];
      if (turn && allowed && !allowed.some(a => angleError(a, b.rot) < 0.01)) return restore();
      const rails = this.availableRails(i);
      if (rails) {
        const target = nearestRail(rails.filter(r => angleError(r.rot, b.rot) < 0.01), this.toPose(b, b), GRID);
        if (!target) return restore();
        this.load(i, target.pose);
      } else this.snap(b);
      changed ||= b.cx !== save[n].cx || b.cy !== save[n].cy || b.rot !== save[n].rot;
    }
    // Reject against the frame only. Other parts may occupy gaps in the group.
    const frame = this.frame;
    if (!changed || parts.some(i => !this.availableRails(i) && this.edgeQuad(this.b[i]).some(p =>
      p.x < frame.x0 - 0.01 || p.x > frame.x1 + 0.01 || p.y < frame.y0 - 0.01 || p.y > frame.y1 + 0.01))) return restore();
    this.tryMove(parts, save, temp, grid, hot, kind);
  }

  private tryMove(parts: number[], save: Position[], temp: number, grid: CongestionGrid | null, hot: number[], kind?: MoveKind) {
    const refine = this.refineRun;
    let relief = 0;
    if (this.jammed) {
      // Something still overlaps: allow any move that does not make the jam worse.
      const at = parts.map(k => ({ cx: this.b[k].cx, cy: this.b[k].cy, rot: this.b[k].rot })), after = this.trouble(parts);
      const accessAfter = this.access?.hasRequired ? this.accessFindings(parts, true) : undefined;
      parts.forEach((k, q) => Object.assign(this.b[k], save[q]));
      relief = this.trouble(parts) - after;
      if (relief < 0) return 0;
      if (accessAfter?.some(f => f.edge || f.blockers.length)) {
        const previous = new Map(this.accessFindings(parts, true).map(f => [f.rule.claim, f]));
        if (accessAfter.some(({ rule, edge, blockers }) => {
          const before = previous.get(rule.claim)!;
          return edge && !before.edge || blockers.some(b =>
            !before.blockers.some(a => a.part === b.part && a.ref === b.ref));
        })) return 0;
      }
      parts.forEach((k, q) => Object.assign(this.b[k], at[q]));
    } else if (!parts.every(k => this.fits(k))) { parts.forEach((k, q) => Object.assign(this.b[k], save[q])); return 0; }
    const nets = parts.length === 1 ? this.partNets[parts[0]] : parts.length === 2
      ? [...new Set([...this.partNets[parts[0]], ...this.partNets[parts[1]]])] : [...new Set(parts.flatMap(i => this.partNets[i]))];
    const now = parts.map(k => ({ cx: this.b[k].cx, cy: this.b[k].cy, rot: this.b[k].rot }));
    parts.forEach((k, q) => Object.assign(this.b[k], save[q]));
    const before = this.local(nets, parts, !!kind), oldSeg = nets.map(k => this.segs[k]), oldLen = nets.map(k => this.netLen[k]);
    parts.forEach((k, q) => Object.assign(this.b[k], now[q]));
    nets.forEach(k => this.measure(k));
    let delta = this.local(nets, parts, !!kind) - before - JAM_COST * relief;
    let congestionDelta = 0;
    if (grid) {
      for (const k of parts) grid.setPart(k, this.toPose(this.b[k], this.b[k]));
      for (const k of nets) grid.setNet(k, this.segs[k]);
      congestionDelta = grid.delta();
      delta += this.params.congestion * congestionDelta;
    }
    const accept = delta <= 0 || this.rnd() < Math.exp(-delta / temp);
    if (grid) grid.finish(accept, congestionDelta);
    if (accept) {
      if (refine?.hot.length) for (const k of parts) {
        const at = hot.indexOf(k), near = this.nearHotSpot(k, refine);
        if (near && at < 0) hot.push(k);
        if (!near && at >= 0) hot.splice(at, 1);
      }
      if (kind) {
        if (this.settleGrouping) this.schematicGrouping?.recenter();
        this.groupMoves[kind].accepted++;
        if (delta < 0) this.groupMoves[kind].improving++;
      }
      return delta;
    }
    parts.forEach((k, q) => Object.assign(this.b[k], save[q]));
    nets.forEach((k, q) => { this.segs[k] = oldSeg[q]; this.netLen[k] = oldLen[q]; });
    return 0;
  }

  private settle(p: number) {
    const free = this.b.map((_, i) => i).filter(i => !this.pinned[i]);
    if (!free.length) return;
    const grouping = this.groupingStrength();
    if (grouping !== this.settleGrouping) {
      this.settleGrouping = grouping;
      this.relinkPower();
      this.best = null;
    }
    if (grouping && (this.schematicGrouping || this.roleWishes)) {
      if (this.tick % 16 === 0 || !this.fill.length) this.fill = localFill(this.b);
      this.schematicGrouping?.recenter(this.fill);
    }
    if (this.settlePriority !== this.params.priority) {
      this.settlePriority = this.params.priority;
      this.best = null;
    }
    const grid = this.updateCongestion(), refine = this.refineRun, heat = refine?.heat ?? 1;
    const temp = (this.params.shake * this.diag * 0.04 * Math.pow(1 - p, 2) + 1e-6) * heat;
    const reach = this.diag * (0.25 * (1 - p) ** 2 + 0.01) * heat;
    this.jammed = !this.b.every((_, i) => this.fits(i));
    if (refine && !this.best && !this.jammed) this.rememberBest(grid);
    const hot = refine?.hot.length ? free.filter(i => this.nearHotSpot(i, refine)) : [];
    const groups = this.params.groupMoves > 0 ? (this.groups ??= this.buildGroups()).filter(g => g.parts.some(i => !this.pinned[i])) : undefined;
    for (let m = 0; m < MOVES_PER_TICK; m++) {
      if (groups?.length && this.rnd() < this.params.groupMoves) {
        this.proposeGroup(groups, reach, temp, grid, hot);
        continue;
      }
      const pool = hot.length && this.rnd() < 0.7 ? hot : free;
      const i = pool[(this.rnd() * pool.length) | 0], b = this.b[i], kind = this.rnd();
      const spans = this.availableRails(i);
      const parts = [i]; let j = -1;
      if (kind > 0.85) {
        const mates = this.hard?.mates[i].filter(k => !this.pinned[k]);
        const partners = mates?.length && this.rnd() < 0.75 ? mates : free;
        j = partners[(this.rnd() * partners.length) | 0];
        if (j === i || !!spans !== !!this.availableRails(j) || (!spans && this.b[j].side !== b.side)) continue;
        parts.push(j);
      }
      const save = parts.map(k => ({ cx: this.b[k].cx, cy: this.b[k].cy, rot: this.b[k].rot }));
      if (spans) {
        const rail = this.railFor(i)!, current = this.toPose(b, b);
        if (j >= 0) {
          const theirs = this.railFor(j)!;
          const paired = this.hard?.mates[i].includes(j);
          const same = (a: Rail, b: Rail) => a.a === b.a || !!this.hard &&
            (paired || a.a.x === b.a.x && a.a.y === b.a.y) &&
            Math.abs(a.outward.x - b.outward.x) < 1e-5 && Math.abs(a.outward.y - b.outward.y) < 1e-5;
          const to = spans.find(span => same(span, theirs));
          const from = this.availableRails(j)!.find(span => same(span, rail));
          if (!to || !from) continue;
          this.load(i, railPose(to, railDistance(to, this.toPose(this.b[j], this.b[j])), GRID));
          this.load(j, railPose(from, railDistance(from, current), GRID));
        } else if (kind < 0.35 && spans.length > 1) {
          const target = spans[(this.rnd() * spans.length) | 0];
          const d = kind < 0.18 ? railDistance(target, current) : target.min + this.rnd() * (target.max - target.min);
          this.load(i, railPose(target, d, GRID));
        } else {
          const slide = Math.max(GRID, reach * this.rnd() ** 2) * (this.rnd() < 0.5 ? -1 : 1);
          this.load(i, railPose(rail, railDistance(rail, current) + slide, GRID));
        }
      } else if (j >= 0) { const o = this.b[j]; [b.cx, o.cx] = [o.cx, b.cx]; [b.cy, o.cy] = [o.cy, b.cy]; if (this.rnd() < 0.5) [b.rot, o.rot] = [o.rot, b.rot]; this.snap(b); this.snap(o); }
      else if (kind < 0.2) {
        const angles = this.hard?.rotations[i] ?? this.hard?.preferred[i];
        b.rot = angles?.length ? angles[(this.rnd() * angles.length) | 0] : (b.rot + 45 * (1 + ((this.rnd() * 7) | 0))) % 360;
        this.snap(b);
      }
      else if (kind < 0.4 && this.partNets[i].length) {
        // Let one band snap: hop next to the pad at its other end.
        const n = this.nets[this.partNets[i][(this.rnd() * this.partNets[i].length) | 0]];
        const mine = n.pads.filter(r => r.part === i), far = n.pads.filter(r => r.part !== i);
        if (!far.length) continue;
        const a = this.pad(mine[(this.rnd() * mine.length) | 0]), t = this.pad(far[(this.rnd() * far.length) | 0]);
        const ang = this.rnd() * 6.2832, r = 0.6 + this.rnd() * 3;
        if (this.rnd() < 0.5) b.rot = (b.rot + 90 * ((this.rnd() * 4) | 0)) % 360;
        b.cx += t.x - a.x + r * Math.cos(ang); b.cy += t.y - a.y + r * Math.sin(ang); this.snap(b);
      } else {
        const r = Math.max(GRID, reach * this.rnd() ** 2), ang = (this.rnd() < 0.6 ? Math.round(this.rnd() * 8) * 45 : this.rnd() * 360) * D2R;
        b.cx += r * Math.cos(ang); b.cy += r * Math.sin(ang); this.snap(b);
      }
      this.tryMove(parts, save, temp, grid, hot);
    }
    if (this.tick % 10 === 0) {
      this.links = [];
      for (const n of this.nets) for (const [a, c] of mst(n.pads.map(r => this.pad(r)))) this.links.push({ net: n.net, a: n.pads[a], b: n.pads[c], kind: 'signal' });
    }
    if (!this.jammed && ((this.tick % 10 === 0 && (p > 0.5 || refine)) || (refine && p >= 1))) {
      if (grouping) this.schematicGrouping?.recenter();
      this.rememberBest(grid);
    }
  }
  private finish() {
    if (this.best) this.b.forEach((b, i) => { if (!this.pinned[i]) Object.assign(b, this.best!.at[i]); });
    this.repair(400);
    this.publish();
    this.poses = this.poses.map((p, i) => this.pinned[i] || this.availableRails(i) ? p :
      { x: +p.x.toFixed(4), y: +p.y.toFixed(4), rot: ((p.rot % 360) + 360) % 360 });
    this.relink();
    // Where the user pinned a part is their choice; a round hole in a rounded corner must not fail every layout.
    this.legal = this.b.every((_, i) => this.pinned[i] || this.fits(i));
    if (this.legal && this.access?.hasRequired) {
      const poses = this.accessMap!.expand(this.poses);
      this.legal = !this.access.findings(i => poses[i], undefined, undefined, true).some(f => f.edge || f.blockers.length);
    }
    if (this.legal && this.hard) {
      const { composition, rules } = this.hard;
      this.legal = !checkConstraints(composition.source, rules, composition.expand(this.poses)).length;
    }
    this.congestionGrid = null;
    this.done = true;
  }
}
