import { angle, angleError, bounds, enters, rectangle, TOL } from './constraint-geometry.ts';
import { EDGES, glob, OPPOSITE, SIDES, validateConstraints } from './constraint-schema.ts';
import type { Edge, Keepout, Problem, RawConstraints } from './constraint-schema.ts';
import { copperPairs, copperViolation } from './clearances.ts';
import type { CopperPair } from './clearances.ts';
import { boxCorners, edgeBox, toWorld } from './geometry.ts';
import { connectorRails, edgeRuns } from './rails.ts';
import type { Rail } from './rails.ts';
import type { Board, Box, Part, Pose, Pt } from './types.ts';
import { antennaMargins, bodyEnters } from './antenna.ts';
import type { Antenna } from './antenna.ts';
import { partRoles } from './roles.ts';
import type { PartRole } from './roles.ts';
import { roleWishes } from './role-wishes.ts';
import { AccessLayout, accessDirection, accessRuns, describeAccess, hardAccess } from './access.ts';

export { wishes } from './wishes.ts';
export { composeGroups } from './locked-groups.ts';
export type { Problem } from './constraint-schema.ts';

type Pair = [number, number];
interface Area { area: Keepout; points: Pt[] }
export interface PartRules {
  fixed?: boolean; edges?: Edge[][]; angles?: number[][]; regions?: Box[]; keepouts?: Area[];
  rails?: Rail[]; searchAngles?: number[];
}
export interface WishRule {
  rule: 'groups' | 'align' | 'near' | 'apart' | 'symmetric' | 'prefer' | 'antenna';
  parts: number[];
  name?: string;
  compact?: boolean;
  distance?: number;
  angles?: number[];
  strength?: 'strong' | 'moderate' | 'weak';
  box?: Box;
}
export interface CompiledConstraints {
  parts: PartRules[];
  frame: Box;
  lockedGroups: number[][];
  opposites: Pair[];
  copper: CopperPair[];
  soft: WishRule[];
  roles: Record<number, string>;
  detected: PartRole[];
  antennas: Antenna[];
  active: boolean;
}
export interface BrokenRule { rule: string; parts: string[]; detail: string }

const array = <T>(x: T | T[]): T[] => Array.isArray(x) ? x : [x];
const labels = (board: Board, i: number[]) => i.map(j => board.parts[j].ref);
const append = <T>(list: T[] | undefined, value: T): T[] => [...list ?? [], value];
const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
const reach = ({ x, y }: Pt, b: Box) => x * (x < 0 ? b.x0 : b.x1) + y * (y < 0 ? b.y0 : b.y1);
const facing = (p: Pt) => Math.atan2(p.y, p.x) * 180 / Math.PI;
export const ordinaryAngles = [0, 45, 90, 135, 180, 225, 270, 315];

export function allowedAngles(rule: PartRules): number[] | undefined {
  if (!rule.angles) return;
  const angles = rule.angles.flat();
  const nearby = angles.flatMap((a, i) => angles.slice(i + 1).flatMap(b => {
    const d = angle(b - a + 180) - 180;
    return Math.abs(d) <= 2 * TOL ? [angle(a + d / 2)] : [];
  }));
  return [...new Set([...angles, ...nearby])].filter(a => rotationAllowed(rule, a));
}
export function rotationAllowed(rule: PartRules, rot: number): boolean {
  return !rule.angles || rule.angles.every(list => list.some(a => angleError(a, rot) <= TOL));
}

function onEdges(part: Part, at: Pose, frame: Box): Edge[] {
  const body = part.connector ? undefined : bounds(boxCorners(at, part.body));
  return EDGES.filter(edge => {
    const n = SIDES[edge], c = part.connector;
    if (c && angleError(facing(c.facing) - at.rot, facing(n)) > TOL) return false;
    const front = c ? dot(at, n) + c.front - c.overhang : reach(n, body!);
    return Math.abs(front - reach(n, frame)) <= 1 + TOL;
  });
}

function edgeCandidates(board: Board, i: number, sides: Edge[], frame: Box, rule: PartRules): Rail[] {
  const part = board.parts[i], runs = edgeRuns(board.outline);
  if (part.connector) return connectorRails(runs, part).filter(r => sides.some(s =>
    angleError(facing(r.outward), facing(SIDES[s])) <= TOL && Math.abs(dot(r.a, SIDES[s]) - reach(SIDES[s], frame)) <= 1 + TOL));
  const frameRuns = edgeRuns(rectangle(frame));
  const edge = edgeBox(part, (board.edgeClearance ?? 0) + 0.01);
  return frameRuns.filter(r => sides.some(s => dot(r.outward, SIDES[s]) > 0.999)).flatMap(run =>
    (allowedAngles(rule) ?? ordinaryAngles).flatMap(rot => {
      const zero = { x: 0, y: 0, rot };
      const body = bounds(boxCorners(zero, part.body)), fit = bounds(boxCorners(zero, edge));
      const offset = Math.min(-reach(run.outward, fit) - 0.001, -reach(run.outward, body));
      const min = reach({ x: -run.tangent.x, y: -run.tangent.y }, fit) + 0.001;
      const max = run.length - reach(run.tangent, fit) - 0.001;
      return max >= min ? [{ ...run, min, max, rot, origin: { x: run.a.x + offset * run.outward.x, y: run.a.y + offset * run.outward.y } }] : [];
    }));
}
const edgeOfRail = (r: Rail) => EDGES.find(s => angleError(facing(r.outward), facing(SIDES[s])) <= TOL);

export function compileConstraints(board: Board, raw: unknown = board.constraints): { compiled: CompiledConstraints; problems: Problem[] } {
  const problems: Problem[] = [], frame = bounds(board.outline), parts: PartRules[] = board.parts.map(() => ({}));
  const compiled: CompiledConstraints = { parts, frame, lockedGroups: [], opposites: [], copper: [], soft: [], roles: {},
    detected: [], antennas: [], active: false };
  if (raw !== undefined && !validateConstraints(raw, problems)) return { compiled, problems };
  const data = (raw ?? {}) as RawConstraints;
  const names = [...new Set([...board.nets ?? [], ...board.parts.flatMap(p => p.pads.map(q => q.net)).filter(Boolean)])];
  const problem = (rule: string, indices: number[], detail: string) => problems.push({ rule, refs: labels(board, indices), detail });
  const resolve = (rule: string, patterns: string[], net = false, unknown = true) => [...new Set(patterns.flatMap(pattern => {
    const re = glob(pattern), hits = (net ? names : board.parts.map(p => p.ref)).flatMap((s, i) => re.test(s) ? [i] : []);
    if (!hits.length && unknown) problems.push({ rule, refs: net ? [] : [pattern], detail: 'No ' + (net ? 'net' : 'part') + ' matches ' + JSON.stringify(pattern) + '.' });
    return hits;
  }))];
  const refs = (rule: string, patterns: string | string[]) => resolve(rule, array(patterns));
  for (const i of refs('fixed', data.fixed ?? [])) parts[i].fixed = true;
  for (const [p, v] of Object.entries(data.edges ?? {})) for (const i of refs('edges', p)) parts[i].edges = append(parts[i].edges, array(v));
  for (const [p, v] of Object.entries(data.orientation ?? {})) for (const i of refs('orientation', p)) parts[i].angles = append(parts[i].angles, v.map(angle));
  for (const [p, v] of Object.entries(data.regions ?? {})) for (const i of refs('regions', p)) parts[i].regions = append(parts[i].regions, v);
  for (const [name, owner] of Object.entries(data.keepoutOwners ?? {})) {
    if (board.ruleAreas && !board.ruleAreas.some(z => z.id === name || z.name === name))
      problem('keepoutOwners', [], 'There is no exported rule area named ' + JSON.stringify(name) + '.');
    if (owner !== null) {
      const found = refs('keepoutOwners', owner);
      if (found.length > 1) problem('keepoutOwners', found, 'Keepout ' + JSON.stringify(name) + ' must have only one owner.');
    }
  }
  for (const [areas, exported] of [[data.keepouts ?? [], false], [board.keepouts ?? [], true]] as const) for (const area of areas) {
    const except = resolve('keepouts', area.except ?? [], false, !exported);
    const points = area.points ?? rectangle(area), entry = { area: { ...area, ...bounds(points) }, points };
    for (let i = 0; i < parts.length; i++) if (!except.includes(i) && (!area.side || area.side === 'both' || area.side === board.parts[i].side))
      parts[i].keepouts = append(parts[i].keepouts, entry);
  }
  const pair = (rule: string, a: string, b: string): Pair[] => refs(rule, a).flatMap(i => refs(rule, b).map(j => [i, j]));
  compiled.opposites = (data.oppositeEdges ?? []).flatMap(([a, b]) => pair('oppositeEdges', a, b));
  const members = new Set<number>();
  for (const group of data.lockedGroups ?? []) {
    const found = refs('lockedGroups', group);
    for (const i of found) {
      if (members.has(i)) problem('lockedGroups', [i], 'Part belongs to more than one locked group.');
      members.add(i);
    }
    if (found.length > 1) compiled.lockedGroups.push(found);
  }
  const isolation = (data.isolation ?? []).map(entry => ({
    distance: entry.distance, nets: resolve('isolation', entry.nets, true).map(i => names[i]),
    from: entry.from ? resolve('isolation', entry.from, true).map(i => names[i]) : names,
  }));
  resolve('groundNets', data.groundNets ?? [], true);
  compiled.copper = copperPairs(board, isolation);
  const soft = compiled.soft;
  for (const g of data.groups ?? []) soft.push({ rule: 'groups', parts: refs('groups', g.parts), name: g.name, compact: g.compact });
  for (const a of data.align ?? []) soft.push({ rule: 'align', parts: refs('align', a) });
  for (const rule of ['near', 'apart'] as const) for (const { a, b, distance } of data[rule] ?? [])
    for (const i of refs(rule, a)) for (const j of refs(rule, b)) if (i !== j) soft.push({ rule, parts: [i, j], distance });
  for (const { pairs, around } of data.symmetric ?? []) for (const i of refs('symmetric', around))
    for (const [a, b] of pairs) for (const p of pair('symmetric', a, b)) soft.push({ rule: 'symmetric', parts: [...p, i] });
  for (const [p, angles] of Object.entries(data.prefer ?? {})) for (const i of refs('prefer', p)) soft.push({ rule: 'prefer', parts: [i], angles });
  for (const [p, role] of Object.entries(data.roles ?? {})) for (const i of refs('roles', p)) compiled.roles[i] = role;
  compiled.detected = partRoles({ ...board, constraints: data }, compiled.roles);
  compiled.antennas = antennaMargins(board, compiled.detected, data.antennaMargin ?? 5);
  soft.push(...roleWishes(board, compiled.detected));
  for (const a of compiled.antennas) for (const { box, hard } of a.strips) if (!hard) {
    board.parts.forEach((_, i) => {
      if (i !== a.part) soft.push({ rule: 'antenna', parts: [a.part, i], box });
    });
  }

  const anchored = board.parts.map((p, i) => p.locked || !!parts[i].fixed);
  for (const group of compiled.lockedGroups) if (group.some(i => anchored[i])) for (const i of group) anchored[i] = true;
  if (board.intent?.access?.some(r => hardAccess(r) && r.polygon && !r.unresolved)) {
    const access = new AccessLayout({ ...board, constraints: data });
    for (const { rule, edge, blockers } of access.findings(i => board.starts.human[i], undefined, i => anchored[i], true)) {
      if (edge || blockers.length) problem('access', [rule.part, ...blockers.flatMap(b => b.part === undefined ? [] : [b.part])],
        'Fixed placement conflicts with required access claim ' + rule.claim + '. ' +
        [edge && 'The opening does not reach an allowed edge.', blockers.length && 'Blocked by ' + describeAccess(blockers) + '.'].filter(Boolean).join(' '));
    }
    const runs = edgeRuns(board.outline);
    for (const rule of board.intent.access) {
      if (!hardAccess(rule) || rule.entry !== 'side' || rule.reach !== 'external' || rule.unresolved) continue;
      const p = parts[rule.part], direction = accessDirection(rule, board.parts[rule.part].side);
      if (rule.edges && p.edges?.some(sides => !sides.some(side => rule.edges!.includes(side))))
        problem('access', [rule.part], 'Required access claim ' + rule.claim + ' conflicts with the explicit edges rule.');
      const angles = allowedAngles(p), edges = accessRuns(runs, rule);
      if (!edges.length || (angles && direction && !angles.some(rot => edges.some(e =>
        dot(toWorld({ x: 0, y: 0, rot }, direction.x, direction.y), e.outward) > 1e-8))))
        problem('access', [rule.part], 'No outer edge can meet the opening direction of required access claim ' + rule.claim +
          (angles ? ' at the allowed rotations.' : '.'));
    }
  }
  const possible = parts.map((rule, i) => {
    const part = board.parts[i], hasEdge = rule.edges || compiled.opposites.some(p => p.includes(i));
    const sides = EDGES.filter(s => !rule.edges || (part.connector ? rule.edges.every(set => set.includes(s)) : rule.edges.some(set => set.includes(s))));
    const rotations = allowedAngles(rule);
    if (rotations && !rotations.length) problem('orientation', [i], 'The rotation rules have no angle in common.');
    if (hasEdge) {
      const candidates = edgeCandidates(board, i, sides, frame, rule);
      rule.rails = candidates.filter(r => rotationAllowed(rule, r.rot));
      if (!anchored[i] && !rule.rails.length) problem(candidates.length ? 'orientation' : rule.edges ? 'edges' : 'oppositeEdges', [i],
        candidates.length ? 'No allowed rotation faces an allowed edge.' : 'There is no placement rail on an allowed edge.');
    }
    const antenna = compiled.antennas.find(a => a.part === i);
    if (antenna && !anchored[i]) {
      const candidates = antenna.rails.filter(r => rotationAllowed(rule, r.rot) && (!hasEdge || sides.includes(edgeOfRail(r)!)));
      if (candidates.length) rule.rails = candidates;
    }
    if (rule.regions) {
      const available = anchored[i] ? [board.starts.human[i].rot] : rule.rails?.map(r => r.rot) ?? rotations;
      const fitting = regionAngles(part, rule.regions, available);
      if (!fitting.length) problem('regions', [i], 'The body cannot fit inside its region at an allowed rotation.');
      else if (!available && !regionAngles(part, rule.regions, ordinaryAngles).length) rule.searchAngles = fitting;
    }
    if (anchored[i]) return hasEdge ? onEdges(part, board.starts.human[i], frame) : [];
    return rule.rails?.length ? [...new Set(rule.rails.map(edgeOfRail).filter(s => s !== undefined))] : [];
  });
  for (const [a, b] of compiled.opposites) if (a === b || !possible[a].some(s => possible[b].includes(OPPOSITE[s])))
    problem('oppositeEdges', [a, b], 'The parts have no opposing allowed edges.');
  for (const side of EDGES) for (const layer of ['F', 'B']) {
    const indices = board.parts.flatMap((p, i) => p.connector && parts[i].rails && p.side === layer &&
      possible[i].length === 1 && possible[i][0] === side ? [i] : []);
    if (indices.length < 2) continue;
    const tangent = { x: Math.abs(SIDES[side].y), y: Math.abs(SIDES[side].x) };
    const width = indices.reduce((sum, i) => {
      const p = board.parts[i], rot = facing(p.connector!.facing) - facing(SIDES[side]);
      const b = bounds(boxCorners({ x: 0, y: 0, rot }, p.body));
      return sum + (b.x1 - b.x0) * tangent.x + (b.y1 - b.y0) * tangent.y;
    }, 0);
    const length = (frame.x1 - frame.x0) * tangent.x + (frame.y1 - frame.y0) * tangent.y;
    if (width > length + TOL) problem('edges', indices, 'The connectors together are longer than the ' + side + ' edge.');
  }
  const fixedFailures = checkConstraints(board, compiled, board.starts.human, anchored);
  for (const group of compiled.lockedGroups) {
    if (group.some(i => anchored[i])) continue;
    const base = board.starts.human[group[0]].rot;
    const offset = (i: number) => board.starts.human[i].rot - base;
    const rotations = group.flatMap(i => (allowedAngles(parts[i]) ?? []).map(a => a - offset(i)));
    if (rotations.length && !rotations.some(a => group.every(i => rotationAllowed(parts[i], a + offset(i)))))
      problem('lockedGroups', group, 'The allowed rotations conflict with the original relative rotations.');
    const internal = compiled.copper.filter(p => group.includes(p.a) && group.includes(p.b));
    if (internal.some(p => copperViolation(p, board.starts.human[p.a], board.starts.human[p.b]) !== undefined))
      problem('lockedGroups', group, 'Copper inside the group violates clearance at every pose.');
  }
  for (const f of fixedFailures) {
    problems.push({ rule: f.rule, refs: f.parts, detail: 'Fixed placement conflicts with this rule. ' + f.detail });
    const group = compiled.lockedGroups.find(g => g.some(i => f.parts.includes(board.parts[i].ref)) && g.some(i => anchored[i]));
    if (group) problem('lockedGroups', group, 'The group cannot keep its original arrangement with its fixed members.');
  }
  compiled.active = parts.some(p => Object.keys(p).length) ||
    !!(compiled.copper.length || soft.some(w => !w.strength) || compiled.lockedGroups.length || compiled.antennas.length);
  return { compiled, problems };
}

function regionAngles(part: Part, regions: Box[], rotations?: number[]): number[] {
  const w = Math.min(...regions.map(b => b.x1)) - Math.max(...regions.map(b => b.x0)) + 2 * TOL;
  const h = Math.min(...regions.map(b => b.y1)) - Math.max(...regions.map(b => b.y0)) + 2 * TOL;
  const pw = part.body.x1 - part.body.x0, ph = part.body.y1 - part.body.y0;
  const roots = (x: number, y: number, size: number) => {
    const ratio = size / Math.hypot(x, y);
    if (ratio < 0 || ratio > 1) return [];
    const middle = Math.atan2(y, x), offset = Math.acos(ratio);
    return [middle - offset, middle + offset].filter(a => a >= 0 && a <= Math.PI / 2).map(a => a * 180 / Math.PI);
  };
  const ends = rotations ?? [0, 90, ...roots(pw, ph, w), ...roots(ph, pw, h)].sort((a, b) => a - b);
  const midpoints = rotations ? [] : ends.slice(1).map((a, i) => (a + ends[i]) / 2);
  return (rotations ?? [...new Set([...ends, ...midpoints].flatMap(a => [a, 180 - a, 180 + a, angle(-a)]))]).filter(rot => {
    const b = bounds(boxCorners({ x: 0, y: 0, rot }, part.body));
    return b.x1 - b.x0 <= w + 1e-9 && b.y1 - b.y0 <= h + 1e-9;
  });
}

export function partViolation(board: Board, compiled: CompiledConstraints, i: number, pose: Pose, all?: BrokenRule[]): BrokenRule | undefined {
  const rule = compiled.parts[i], part = board.parts[i], human = board.starts.human[i];
  const fail = (rule: string, detail: string) => {
    const bad = { rule, parts: [part.ref], detail };
    if (all) { all.push(bad); return; }
    return bad;
  };
  const fixed = rule.fixed && (Math.hypot(pose.x - human.x, pose.y - human.y) > TOL || angleError(pose.rot, human.rot) > TOL)
    ? fail('fixed', 'Position or rotation changed.') : undefined;
  if (fixed) return fixed;
  for (const set of rule.angles ?? []) if (!set.some(a => angleError(a, pose.rot) <= TOL)) {
    const bad = fail('orientation', 'Rotation is outside the allowed angles.');
    if (bad) return bad;
  }
  if (rule.edges) {
    const sides = onEdges(part, pose, compiled.frame);
    for (const allowed of rule.edges) if (!allowed.some(s => sides.includes(s))) {
      const bad = fail('edges', 'Must sit on ' + allowed.join(' or ') + '.');
      if (bad) return bad;
    }
  }
  if (rule.regions) {
    const b = bounds(boxCorners(pose, part.body));
    for (const r of rule.regions) if (b.x0 < r.x0 - TOL || b.y0 < r.y0 - TOL || b.x1 > r.x1 + TOL || b.y1 > r.y1 + TOL) {
      const bad = fail('regions', 'Body extends outside its region.');
      if (bad) return bad;
    }
  }
  if (rule.keepouts) {
    const { x0, y0, x1, y1 } = part.body;
    if (x1 - x0 > 2 * TOL && y1 - y0 > 2 * TOL) {
      const quad = boxCorners(pose, { x0: x0 + TOL, y0: y0 + TOL, x1: x1 - TOL, y1: y1 - TOL }), b = bounds(quad);
      for (const { area, points } of rule.keepouts) if (
        b.x0 < area.x1 && b.y0 < area.y1 && b.x1 > area.x0 && b.y1 > area.y0 && enters(points, quad)) {
        const bad = fail('keepouts', 'Body enters ' + JSON.stringify(area.name ?? 'keepout') + '.');
        if (bad) return bad;
      }
    }
  }
}

export function oppositeViolation(board: Board, compiled: CompiledConstraints, [a, b]: Pair, p: Pose, q: Pose): boolean {
  return a === b || !onEdges(board.parts[a], p, compiled.frame).some(s => onEdges(board.parts[b], q, compiled.frame).includes(OPPOSITE[s]));
}

export function checkConstraints(board: Board, compiled: CompiledConstraints, poses: Pose[], include?: boolean[]): BrokenRule[] {
  const failures: BrokenRule[] = [];
  const fail = (rule: string, i: number[], detail: string) => failures.push({ rule, parts: labels(board, i), detail });
  poses.forEach((p, i) => {
    if (include && !include[i]) return;
    partViolation(board, compiled, i, p, failures);
  });
  for (const p of compiled.opposites) {
    const [a, b] = p;
    if ((!include || include[a] && include[b]) && oppositeViolation(board, compiled, p, poses[a], poses[b]))
      fail('oppositeEdges', p, 'Must sit on opposite sides.');
  }
  for (const indices of compiled.lockedGroups) {
    for (let k = 0; k < indices.length; k++) for (const j of indices.slice(k + 1)) {
      const i = indices[k], p = poses[i], q = poses[j], a = board.starts.human[i], b = board.starts.human[j];
      if (include && !(include[i] && include[j])) continue;
      const expected = toWorld({ ...p, rot: p.rot - a.rot }, b.x - a.x, b.y - a.y);
      if (Math.hypot(q.x - expected.x, q.y - expected.y) > TOL || angleError(q.rot - p.rot, b.rot - a.rot) > TOL)
        fail('lockedGroups', [i, j], 'Relative position or rotation changed.');
    }
  }
  for (const p of compiled.copper) {
    if (include && !(include[p.a] && include[p.b])) continue;
    const gap = copperViolation(p, poses[p.a], poses[p.b]);
    if (gap !== undefined) fail(p.rule, [p.a, p.b], p.pads.map(d => d.num + ' (' + d.net + ')').join(' to ') +
      ' has ' + gap.toFixed(3) + ' mm of clearance, needs ' + p.distance.toFixed(3) + ' mm.');
  }
  for (const a of compiled.antennas) if (!include || include[a.part]) {
    board.parts.forEach((p, i) => {
      if (i !== a.part && (!include || include[i]) && a.strips.some(s => s.hard && bodyEnters(s.box, poses[a.part], p, poses[i])))
        fail('antenna', [a.part, i], 'Body enters the antenna margin.');
    });
  }
  return failures;
}
