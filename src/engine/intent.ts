/**
 * The reviewed description of what a design is for. `intent.proposed.json` and `myboard.intent.json` share this
 * format. Units are in the field names: Mm, Deg, A, V, Ohm, Ps. Missing data stays missing.
 */
import type { PadRef } from './geometry.ts';
import type { Edge } from './constraint-schema.ts';
import type { Pt } from './types.ts';

export const INTENT_FORMAT = 'rubberband-intent';
export const INTENT_VERSION = 1;

/** One pad. Give `padId` when the number repeats on the part, or `equivalent` when any of those pads will do. */
export interface Terminal { partId: string; pad: string; padId?: string; equivalent?: true }

export type Decision = 'proposed' | 'accepted' | 'rejected' | 'deferred';
/** `required` needs a designer's decision and a working check. The others are wishes. */
export type Priority = 'required' | 'strong' | 'moderate' | 'weak';

export interface Evidence {
  source: 'schematic' | 'board' | 'heuristic' | 'model' | 'datasheet' | 'designer';
  /** Sheet or symbol path, wire ID, and so on, as found in circuit.json. */
  instance?: string;
  wire?: string;
  net?: string;
  partId?: string;
  document?: string;
  page?: number;
  reason?: string;
}

interface ClaimBase {
  id: string;
  decision: Decision;
  /** Engineering priority. Default moderate. */
  priority?: Priority;
  /** The analyzer's own confidence, 0 to 1. Never affects priority. */
  confidence?: number;
  evidence: Evidence[];
  /** Display names, refreshed by the tools and ignored by the compiler. */
  label?: string;
  note?: string;
}

export interface DecouplingClaim extends ClaimBase {
  kind: 'decoupling';
  capacitor: Terminal;
  target: Terminal;
  net: string;
  targetMm?: number;
  toleranceMm?: number;
}
export interface GroupClaim extends ClaimBase {
  kind: 'group';
  name: string;
  /** For example regulator, oscillator, usb, sensor or channel. */
  role?: string;
  /** Footprint UUIDs. A part has one primary group at each level. */
  members: string[];
  anchor?: string;
  /** Claim ID of the enclosing group. */
  parent?: string;
  cohesion?: 'tight' | 'normal' | 'loose';
  deformation?: 'rigid' | 'flexible';
  externals?: Terminal[];
}
export interface RelationshipClaim extends ClaimBase {
  kind: 'relationship';
  /** For example protection, feedback, termination or crystal. */
  purpose: string;
  relation: 'near' | 'apart';
  a: { partId: string; pad?: string; padId?: string };
  b: { partId: string; pad?: string; padId?: string };
  targetMm?: number;
  toleranceMm?: number;
}
export interface PowerClaim extends ClaimBase {
  kind: 'power';
  net: string;
  purpose: 'supply' | 'ground' | 'switching';
  domain?: string;
  voltageV?: number;
  source?: Terminal;
  loads?: { terminal: Terminal; currentA?: number }[];
  currentA?: number;
  width?: {
    preferredMm?: number;
    minimumMm?: number;
    /** Narrower track allowed within a radius of a part's centre, for example at a fine-pitch escape. */
    exceptions?: { partId: string; radiusMm: number; minimumMm: number; reason: string }[];
  };
}
export interface InterfaceClaim extends ClaimBase {
  kind: 'interface';
  name: string;
  type: 'differential' | 'bus' | 'single';
  /** One path per line, from driver or connector to receiver. `nets` lists the distinct nets in order, either side of each part in `through`. */
  paths: { name: string; polarity?: '+' | '-'; from: Terminal; to: Terminal; nets: string[]; through?: string[] }[];
  impedance?: { mode: 'single' | 'differential'; targetOhm: number; toleranceOhm: number; referenceNet?: string };
  /** Approved geometry per copper layer, from the fabricator or a reviewed calculation. */
  geometry?: { layer: string; widthMm: number; gapMm?: number; toleranceMm?: number; source: string }[];
  layers?: string[];
  maxSkewMm?: number;
  maxUncoupledMm?: number;
  maxLengthMm?: number;
}
export interface AccessClaim extends ClaimBase {
  kind: 'access';
  partId: string;
  entry: 'side' | 'top';
  purpose: 'insertion' | 'cable' | 'tool' | 'actuator';
  reach?: 'external' | 'internal';
  /** Unit vector of the opening and the space to keep free, in the footprint's own frame. */
  direction?: Pt;
  envelope?: Pt[];
  depthMm?: number;
  widthMm?: number;
  heightMm?: number;
  edges?: Edge[];
  /** How far the front face sits past the board edge. Negative is set back. */
  offsetMm?: number;
  toleranceMm?: number;
  dimensionSource?: string;
}
export interface CompiledAccess {
  claim: string;
  part: number;
  side: 'F' | 'B';
  priority: Priority;
  entry: AccessClaim['entry'];
  reach?: AccessClaim['reach'];
  direction?: Pt;
  polygon?: Pt[];
  front?: number;
  edges?: Edge[];
  offsetMm?: number;
  toleranceMm: number;
  dimensionSource?: string;
  defaulted?: string;
  unresolved?: string;
  unsupported?: string;
}

export interface IsolationClaim extends ClaimBase {
  kind: 'isolation';
  nets: string[];
  /** Everything else when absent. */
  from?: string[];
  distanceMm: number;
  purpose: 'safety' | 'noise';
}
export type Claim = DecouplingClaim | GroupClaim | RelationshipClaim | PowerClaim | InterfaceClaim | AccessClaim | IsolationClaim;
export type ClaimKind = Claim['kind'];

export interface Question {
  id: string;
  text: string;
  /** Claim IDs or nets the answer would affect. */
  affects: string[];
  suggestion?: string;
  /** What happens if it stays open. */
  consequence: string;
  decision: 'open' | 'answered' | 'deferred';
  answer?: string;
}

export interface Intent {
  format: typeof INTENT_FORMAT;
  version: typeof INTENT_VERSION;
  /** The circuit this was reviewed against. `facts` decides whether the review still holds, `sources` says which file changed. */
  circuit: { name: string; digest: string; facts?: string; sources?: Record<string, string> };
  generator?: { provider: string; model?: string; thinking?: string; prompt?: string };
  claims: Claim[];
  questions?: Question[];
}

export interface IntentDiagnostic {
  severity: 'error' | 'warning' | 'info';
  code: string;
  claim?: string;
  /** Where in the file, for example claims[3].target.pad. */
  path?: string;
  message: string;
}

/** What the current tools can do with one accepted claim. */
export interface Coverage {
  claim: string;
  kind: ClaimKind;
  priority: Priority;
  placement: 'guided' | 'unsupported';
  routing: 'guided' | 'unsupported' | 'not-applicable';
  check: 'supported' | 'unsupported';
  reason?: string;
}

/**
 * Intent resolved to the part and pad indices of one board export. It rides along as `Board.intent`, so every
 * worker and tool that gets the board gets the same decisions. Never store or edit it: compile it again.
 */
export interface CompiledIntent {
  version: typeof INTENT_VERSION;
  /** SHA-256 of the canonical reviewed claims, and the circuit it was checked against. */
  digest: string;
  circuit: string;
  /** Let accepted groups and links turn on the grouping forces. */
  grouping: boolean;
  /** Accepted capacitor assignments. `targets` has more than one pad only for equivalent pads, nearest one counts. */
  owners: { claim: string; part: number; pad: number; targets: PadRef[]; priority: Priority; targetMm?: number; toleranceMm?: number }[];
  /** Assignments the designer rejected. Heuristics must not bring them back. */
  rejectedOwners: { claim: string; part: number; pad: number; targets: PadRef[] }[];
  /** Groups the designer rejected, so heuristics do not pull the same parts together. */
  rejectedGroups: { claim: string; parts: number[] }[];
  groups: { claim: string; name: string; parts: number[]; anchor?: number; parent?: string; cohesion: 'tight' | 'normal' | 'loose'; rigid: boolean; priority: Priority }[];
  relations: { claim: string; relation: 'near' | 'apart'; a: { part: number; pad?: number }; b: { part: number; pad?: number }; priority: Priority; targetMm?: number; toleranceMm?: number }[];
  /** Accepted claims with the information needed to measure the saved board. */
  checks: ((DecouplingClaim & { groundPads?: Terminal[] }) | RelationshipClaim | PowerClaim | InterfaceClaim | AccessClaim | IsolationClaim)[];
  access?: CompiledAccess[];
  coverage: Coverage[];
  diagnostics: IntentDiagnostic[];
}
