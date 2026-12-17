import type { Box, Pt } from './types.ts';

export const SIDES = { left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 } };
export type Edge = keyof typeof SIDES;
export const EDGES = Object.keys(SIDES) as Edge[];
export const OPPOSITE: Record<Edge, Edge> = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' };
export interface Keepout extends Box { name?: string; side?: 'F' | 'B' | 'both'; except?: string[]; points?: Pt[] }
type Pair = [string, string];
interface Relation { a: string; b: string | string[]; distance: number }
export interface RawConstraints {
  fixed?: string[];
  edges?: Record<string, Edge | Edge[]>;
  oppositeEdges?: Pair[];
  orientation?: Record<string, number[]>;
  regions?: Record<string, Box>;
  keepouts?: Keepout[];
  keepoutOwners?: Record<string, string | null>;
  isolation?: { nets: string[]; from?: string[]; distance: number; name?: string }[];
  lockedGroups?: string[][];
  groups?: { parts: string[]; name?: string; compact?: boolean }[];
  align?: string[][];
  near?: Relation[];
  apart?: Relation[];
  symmetric?: { pairs: Pair[]; around: string }[];
  prefer?: Record<string, number[]>;
  roles?: Record<string, string>;
  antennaMargin?: number;
  preserveZones?: boolean;
  groundNets?: string[];
}

export interface Problem { rule: string; refs: string[]; detail: string }
type Validate = (x: unknown, path: string, fail: (path: string, message: string) => void) => void;
const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const test = (ok: (x: unknown) => boolean, msg: string): Validate =>
  (x, path, fail) => { if (!ok(x)) fail(path, msg); };
const string = test(x => typeof x === 'string' && !!x.trim(), 'Expected a nonempty string.');
const number = test(Number.isFinite, 'Expected a finite number.');
const distance = test(x => typeof x === 'number' && Number.isFinite(x) && x >= 0, 'Expected a nonnegative distance.');
const bool = test(x => typeof x === 'boolean', 'Expected a boolean.');
const oneOf = (...choices: string[]) => test(x => choices.includes(x as string), 'Expected ' + choices.join(', ') + '.');
const either = (one: Validate, many: Validate): Validate => (x, k, f) => (Array.isArray(x) ? many : one)(x, k, f);
const list = (item: Validate, min = 0, max = Infinity): Validate => (x, k, f) => {
  if (!Array.isArray(x) || x.length < min || x.length > max) {
    f(k, min === max ? 'Expected exactly ' + min + ' entries.' : 'Expected an array with at least ' + min + ' entries.');
    return;
  }
  x.forEach((v, i) => item(v, k + '[' + i + ']', f));
};
const mapping = (item: Validate): Validate => (x, k, f) => {
  if (!isObject(x)) { f(k, 'Expected an object.'); return; }
  for (const [name, v] of Object.entries(x)) { string(name, k, f); item(v, k + '.' + name, f); }
};
const record = (required: Record<string, Validate>, optional: Record<string, Validate> = {}): Validate => (x, k, f) => {
  if (!isObject(x)) { f(k, 'Expected an object.'); return; }
  const path = (name: string) => k ? k + '.' + name : name;
  for (const name of Object.keys(required)) if (!Object.hasOwn(x, name)) f(path(name), 'Required key is missing.');
  for (const [name, v] of Object.entries(x)) {
    const fn = Object.hasOwn(required, name) ? required[name] : Object.hasOwn(optional, name) ? optional[name] : undefined;
    if (fn) fn(v, path(name), f); else f(path(name), 'Unknown key.');
  }
};
const box = (extra = {}): Validate => (x, k, f) => {
  record({ x0: number, x1: number, y0: number, y1: number }, extra)(x, k, f);
  if (isObject(x)) for (const axis of ['x', 'y']) {
    const a = x[axis + '0'], b = x[axis + '1'];
    if (typeof a === 'number' && typeof b === 'number' && b <= a) f(k, axis + '1 must exceed ' + axis + '0.');
  }
};
const refs = list(string, 1), pair = list(string, 2, 2), angles = list(number, 1), side = oneOf(...EDGES);
const relation = record({ a: string, b: either(string, refs), distance });
const schema = record({}, {
  fixed: list(string), edges: mapping(either(side, list(side, 1))), oppositeEdges: list(pair), orientation: mapping(angles),
  regions: mapping(box()), keepouts: list(box({ name: string, side: oneOf('F', 'B', 'both'), except: list(string),
    points: list(record({ x: number, y: number }), 3) })),
  keepoutOwners: mapping((x, k, f) => { if (x !== null) string(x, k, f); }),
  isolation: list(record({ nets: refs, distance }, { name: string, from: refs })),
  lockedGroups: list(list(string, 2)), groups: list(record({ parts: refs }, { name: string, compact: bool })),
  align: list(list(string, 2)), near: list(relation), apart: list(relation),
  symmetric: list(record({ pairs: list(pair, 1), around: string })), prefer: mapping(angles),
  roles: mapping(string), antennaMargin: distance, preserveZones: bool, groundNets: list(string),
});

export function validateConstraints(raw: unknown, problems: Problem[]): raw is RawConstraints {
  schema(raw, '', (path, detail) => {
    const rule = path.split(/[.\[]/)[0] || 'constraints';
    const mapping = ['edges', 'orientation', 'regions', 'prefer', 'roles'];
    const ref = mapping.includes(rule) ? path.slice(rule.length + 1).split(/[.\[]/)[0] : '';
    problems.push({ rule, refs: ref ? [ref] : [], detail: path ? path + '. ' + detail : detail });
  });
  return !problems.length;
}

export function glob(pattern: string): RegExp {
  return new RegExp('^' + pattern.split('*').map(s => s.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')).join('.*') + '$', 'i');
}
