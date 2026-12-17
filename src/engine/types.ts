/**
 * Shared data format. All lengths are mm, y points DOWN (KiCad convention).
 * Rotation is degrees, positive = counter-clockwise as seen on screen:
 *   X = x + px*cos(r) + py*sin(r)
 *   Y = y - px*sin(r) + py*cos(r)
 */
import type { Keepout } from './constraint-schema.ts';
import type { CompiledIntent } from './intent.ts';

export interface Pt { x: number; y: number }
export interface Pose { x: number; y: number; rot: number }
export interface Box { x0: number; y0: number; x1: number; y1: number }
export interface RuleArea {
  id: string;
  name: string;
  owner?: string;
  defaultOwner?: string;
  box?: Box;
  points?: Pt[];
  keepouts: Keepout[];
}

export interface Pad {
  /** KiCad pad UUID, only in boards exported together with a circuit file. */
  id?: string;
  num: string;
  /** Empty string when the pad is not connected. */
  net: string;
  /** Centre, in the part's own unrotated frame. */
  x: number; y: number;
  /** Axis-aligned size in the part's own unrotated frame. */
  w: number; h: number;
  /** Local copper outlines, keyed by copper layer. An empty map identifies a non-copper pad. */
  copper?: Record<string, Pt[][]>;
  /** Through-hole copper on legacy boards without explicit copper outlines. */
  through?: boolean;
}

export interface Part {
  /** KiCad footprint UUID: refs are not guaranteed unique. */
  id: string;
  ref: string;
  value: string;
  footprint?: string;
  symbol?: string;
  antennaKeepout?: Box;
  side: 'F' | 'B';
  /** Locked in KiCad. */
  locked: boolean;
  /** Space the part needs (courtyard, or pads + fab outline + margin), own frame. */
  body: Box;
  /** Through-hole pins and antenna keep-outs, own frame: they also block the opposite side of the board. */
  through?: Box[];
  /** Set for connectors that belong on the board edge. */
  connector?: {
    /** Unit vector of the opening, in the part's own frame. */
    facing: Pt;
    /** How far the front face sticks out past the board edge, mm. Negative = set back. */
    overhang: number;
    /** Distance from the part's origin to its front face along `facing`, mm. */
    front: number;
  };
  /** How far the original layout hangs this part's body over a board edge or cutout, mm. It may go as far again. */
  overhangs?: number;
  /** How far the original body sticks out of the board's overall rectangle, mm: hanging into a notch does not count. */
  beyond?: number;
  pads: Pad[];
}

/** Optional placement hints from the schematic. Part and pin indices are zero-based. */
export interface SchematicHints {
  /** A preferred chip pad for a small part's supply pad. Omit ownerPin to use the closest pad on that net. */
  owners: { part: number; pin: number; owner: number; ownerPin?: number }[];
  /** Nearby pairs on a sheet, with weights from 0 to 1. */
  near: { a: number; b: number; weight: number }[];
  /** Disjoint groups of parts sharing an innermost sheet. */
  sheets: number[][];
}

export interface Board {
  name: string;
  /** Board edge polygon (outermost), not closed explicitly. */
  outline: Pt[];
  /** Cutouts inside the board. */
  holes?: Pt[][];
  /** Copper must stay this far from the board edge and cutouts, mm. Default 0. */
  edgeClearance?: number;
  /** Copper layer count. Default 2. */
  layers?: number;
  /** Default track width, clearance and via diameter, mm. */
  rules?: { track: number; clearance: number; via: number };
  /** Explicit net weights for priority placement, in place of automatic detection. */
  weights?: Record<string, number>;
  constraints?: unknown;
  keepouts?: Keepout[];
  clearances?: Record<string, number>;
  nets?: string[];
  ruleAreas?: RuleArea[];
  parts: Part[];
  schematic?: SchematicHints;
  /** Reviewed design intent, resolved for this export. Absent unless asked for. */
  intent?: CompiledIntent;
  /** Schematic sheets used more than once. Each lists its copies as part indices, matching parts at the same place. */
  repeats?: number[][][];
  /** Named pose sets, each parallel to `parts`. Always has `human`; fixtures also have `scramble1`, `scramble2`. */
  starts: Record<string, Pose[]>;
}

/** One rubber band between two pads. Coordinates are current world positions. */
export interface Band {
  net: string;
  a: { part: number; pad: number; x: number; y: number };
  b: { part: number; pad: number; x: number; y: number };
  /** `signal` counts toward the score; `decap` is a capacitor tied to one power pin. */
  kind: 'signal' | 'decap';
}

export interface Score {
  /** Total octilinear minimum-spanning-tree length over nets with 2..12 pads, mm. */
  length: number;
  crossings: number;
  /** Pairs of same-side parts whose pad rectangles (turned with the part) overlap. */
  padOverlaps: number;
  /** Pairs of same-side parts whose (rotated) bodies overlap by more than 0.02 mm. */
  bodyOverlaps: number;
  /** Parts whose pads, or body where it may not overhang, leave the board outline. */
  outside: number;
}
