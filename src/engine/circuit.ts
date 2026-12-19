/**
 * `circuit.json`: facts read from the board and the schematic, never guesses. Written by kicad/circuit.py.
 * Lengths are mm in KiCad's frame. Geometry inside a part is in its own unrotated frame, as in types.ts.
 */
import type { Keepout } from './constraint-schema.ts';
import type { Box, Part, Pose, Pt } from './types.ts';

export const CIRCUIT_FORMAT = 'rubberband-circuit';
export const CIRCUIT_VERSION = 1;

export interface CircuitPad {
  /** KiCad pad UUID. Absent when the file has none, so the one KiCad makes up is not stable. */
  id?: string;
  num: string;
  /** Exact board net. Empty when not connected. */
  net: string;
  x: number; y: number; w: number; h: number;
  /** Pin name and electrical type from the matched symbol, for example `VDD` and `power_in`. */
  name?: string;
  type?: string;
  /** Schematic unit that draws the pin. */
  unit?: number;
  /** The wire group the pin is drawn on, as `CircuitWire.id`. */
  wire?: string;
}

export interface CircuitSymbol {
  /** Full instance path, /root/sheet/symbol. */
  path: string;
  ref: string;
  unit: number;
  library: string;
  /** Path of the sheet it is drawn on. */
  sheet: string;
  at: Pt;
}

export interface CircuitPart {
  /** KiCad footprint UUID: the identity. `ref` is for display only. */
  id: string;
  ref: string;
  value: string;
  footprint?: string;
  side: 'F' | 'B';
  locked: boolean;
  pose: Pose;
  body: Box;
  /** The footprint's own schematic path, empty when it has none. */
  path: string;
  /** How the symbols were found. `ambiguous` and `missing` leave `symbols` empty: nothing is guessed. */
  match: 'path' | 'reference' | 'ambiguous' | 'missing';
  symbols: CircuitSymbol[];
  /** Innermost sheet of the symbol that carries the footprint's path. */
  sheet?: string;
  /** Schematic fields worth showing, such as MPN, Manufacturer, Datasheet and Description. */
  fields?: Record<string, string>;
  connector?: Part['connector'];
  pads: CircuitPad[];
}

export interface CircuitWire {
  /** Stable for one version of the schematic files. */
  id: string;
  sheet: string;
  pins: { part: string; pad: string }[];
  /** Labels and sheet pins that touch this wire. */
  labels: { kind: 'local' | 'global' | 'hierarchical' | 'sheet-pin' | 'power'; text: string }[];
  /** The board nets of its pins. More than one means the schematic and the board disagree. */
  nets: string[];
}

export interface CircuitNet {
  name: string;
  /** Number of pads on populated parts. Zero for nets that exist only by name. */
  pads: number;
  netclass?: string;
  /** Effective net class values. */
  track?: number; clearance?: number; via?: number; pairWidth?: number; pairGap?: number;
}

export interface CircuitSheet { path: string; name: string; file: string; parent?: string }

export interface CircuitLayer {
  name: string;
  kind: 'copper' | 'dielectric' | 'mask' | 'other';
  thickness?: number;
  epsilonR?: number;
  lossTangent?: number;
  material?: string;
}

export interface CircuitDiagnostic {
  severity: 'error' | 'warning' | 'info';
  code: 'symbol-missing' | 'symbol-ambiguous' | 'pin-missing' | 'net-mismatch' | 'duplicate-reference' | 'pad-id-missing' | 'not-on-board' | 'unreadable';
  message: string;
  /** Footprint UUIDs. */
  parts?: string[];
  nets?: string[];
  symbols?: string[];
}

export interface Circuit {
  format: typeof CIRCUIT_FORMAT;
  version: typeof CIRCUIT_VERSION;
  name: string;
  /** SHA-256 of every file the facts came from, keyed by role: board, project, rules, constraints, schematic:NAME.kicad_sch. */
  sources: Record<string, string>;
  /** SHA-256 over the sorted `sources`. Intent files name this to say what they were reviewed against. */
  digest: string;
  /**
   * SHA-256 over what a review depends on: parts, symbols, pins, nets, net classes, repeated sheets, rules and
   * stackup. Moving parts or redrawing wires leaves it unchanged, so a review survives them.
   */
  facts: string;
  parts: CircuitPart[];
  nets: CircuitNet[];
  wires: CircuitWire[];
  sheets: CircuitSheet[];
  /** Sheets used more than once, each as its copies' sheet paths. */
  repeats: string[][];
  board: {
    outline: Pt[];
    holes: Pt[][];
    edgeClearance: number;
    /** Copper layer names, top first. */
    copperLayers: string[];
    /** The stackup saved in the board, outermost first. Absent when the board has none. */
    stackup?: CircuitLayer[];
    rules: { track: number; clearance: number; via: number };
    keepouts: Keepout[];
  };
  /** What could not be read, such as `stackup` or `stackup.epsilonR`. Absent facts stay unknown. */
  unknown: string[];
  diagnostics: CircuitDiagnostic[];
}
