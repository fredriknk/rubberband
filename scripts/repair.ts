import { moveGroups } from '../src/engine/move-groups.ts';
import { allowedAngles, ordinaryAngles, composeGroups } from '../src/engine/constraints.ts';
import type { CompiledConstraints } from '../src/engine/constraints.ts';
import { toWorld } from '../src/engine/geometry.ts';
import type { SimParams } from '../src/engine/sim.ts';
import type { Board, Pose, Pt } from '../src/engine/types.ts';
import { place } from './place-worker.ts';
import type { RouteFault, RouteScore } from './routing.ts';

export type Strategy = 'clear corridor' | 'face pins' | 'bring closer' | 'move group' | 'flex group' | 'spread parts' | 'polish';
export interface Attempt {
  seed: number;
  parent: string;
  strategy: Strategy;
  fault?: RouteFault;
  outcome: 'no legal layout' | 'duplicate' | 'unverified' | 'cleared' | 'still present' | 'improved' | 'unchanged';
  evidence?: 'fast' | 'full';
}

export const faultKey = (f: RouteFault) => JSON.stringify([f.kind, f.nets, f.parts, f.pins]);
const distance = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Pt, b: Pt) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const delta = (a: Pt, b: Pt, mm: number) => {
  const scale = mm / Math.max(distance(a, b), 0.01);
  return { x: (b.x - a.x) * scale, y: (b.y - a.y) * scale };
};
const shift = (p: Pose, d: Pt): Pose => ({ ...p, x: p.x + d.x, y: p.y + d.y });
const cell = (p: Pt) => [Math.floor(p.x / 3), Math.floor(p.y / 3)].join(',');
const bump = (map: Map<string, number>, keys: Iterable<string>) => {
  for (const key of new Set(keys)) map.set(key, (map.get(key) ?? 0) + 1);
};

export function faultHistory() {
  const parts = new Map<string, number>(), nets = new Map<string, number>(), places = new Map<string, number>();
  const blockers = new Map<string, number>();
  return {
    observe(route: RouteScore) {
      for (const f of route.fault_details ?? []) {
        bump(parts, f.parts);
        bump(nets, f.nets);
        bump(places, f.endpoints.map(cell));
        bump(blockers, f.blockers.flatMap(b => b.parts));
      }
    },
    priority(f: RouteFault) {
      const peak = (counts: Map<string, number>, keys: string[]) => Math.max(0, ...keys.map(k => counts.get(k) ?? 0));
      return 1 + Math.log1p(peak(parts, f.parts) + peak(nets, f.nets) + peak(places, f.endpoints.map(cell)));
    },
    obstruction(part: string) { return blockers.get(part) ?? 0; },
    summary() { return { parts: Object.fromEntries(parts), nets: Object.fromEntries(nets),
      places: Object.fromEntries(places), blockers: Object.fromEntries(blockers) }; },
  };
}

export function strategyTable(attempts: Attempt[]) {
  const totals = new Map<Strategy, { strategy: Strategy; proposed: number; measured: number; worked: number }>();
  for (const { strategy, outcome } of attempts) {
    const row = totals.get(strategy) ?? { strategy, proposed: 0, measured: 0, worked: 0 };
    row.proposed++;
    if (['cleared', 'improved', 'still present', 'unchanged'].includes(outcome)) row.measured++;
    if (outcome === 'cleared' || outcome === 'improved') row.worked++;
    totals.set(strategy, row);
  }
  return [...totals.values()];
}

export function chooseStrategy(available: Strategy[], attempts: Attempt[]): Strategy {
  const totals = new Map(strategyTable(attempts).map(row => [row.strategy, row]));
  const score = (s: Strategy) => {
    const row = totals.get(s);
    if (!row) return Infinity;
    return (row.worked + 1) / (row.measured + 2) + Math.sqrt(Math.log1p(attempts.length) / row.proposed);
  };
  return available.reduce((best, s) => score(s) > score(best) ? s : best);
}

export function clearedFault(fault: RouteFault, before: RouteScore, after: RouteScore): boolean | undefined {
  if (!before.fault_details || !after.fault_details) return;
  const key = faultKey(fault);
  const count = (route: RouteScore, match: (f: RouteFault) => boolean) => route.fault_details!.filter(match).length;
  const exact = (f: RouteFault) => faultKey(f) === key;
  if (!count(before, exact)) return;
  // Missing-link endpoints can change when KiCad picks another pair in a disconnected net.
  const related = (f: RouteFault) => f.kind === fault.kind && f.nets.join('\0') === fault.nets.join('\0');
  return count(after, exact) < count(before, exact) &&
    (fault.kind !== 'unrouted' || count(after, related) < count(before, related));
}

function functionalGroups(board: Board, compiled: CompiledConstraints, fixed: boolean[]) {
  const projection = composeGroups(board, compiled);
  return moveGroups(projection, compiled.detected)
    .map(g => g.parts.filter(i => !projection.members[i].some(j => fixed[j])))
    .filter(parts => parts.length > 1)
    .map(parts => parts.flatMap(i => projection.members[i]));
}

export function repairProposer(board: Board, compiled: CompiledConstraints, pinned: boolean[], params: Partial<SimParams>,
  history: ReturnType<typeof faultHistory>, attempts: Attempt[], followPours: boolean) {
  const byId = new Map(board.parts.map((p, i) => [p.id, i]));
  const locked = new Map(compiled.lockedGroups.flatMap(g => g.map(i => [i, g] as const)));
  const fixed = pinned.map((pin, i) => pin || !!board.parts[i].connector || !!locked.get(i)?.some(j => pinned[j] || board.parts[j].connector));
  const groups = functionalGroups(board, compiled, fixed);
  const indices = (ids: string[]) => ids.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  const obstacleParts = (fault: RouteFault) => indices(fault.blockers
    .filter(o => o.kind !== 'pour' || followPours).flatMap(o => o.parts));
  const faultRank = (f: RouteFault) => f.kind.startsWith('constraint ') ? 0 : f.kind === 'unrouted' ? 2 : 1;
  return (parent: { id: string; poses: Pose[] }, full: RouteScore, seed: number, shake: boolean) => {
    const poses = parent.poses;
    const faults = full.fault_details ?? [];
    const fromHot = full.hot.map(({ x, y, kind, refs }): RouteFault => ({
      kind, nets: [], pins: [], blockers: [], parts: board.parts.filter(p => refs.includes(p.ref)).map(p => p.id),
      endpoints: [{ x, y, kind, net: '' }],
    }));
    const targets = faults.length ? faults : fromHot;
    const uses = new Map<string, number>();
    for (const { fault, parent: id } of attempts) if (fault && id === parent.id) bump(uses, [faultKey(fault)]);
    const priority = (f: RouteFault) => history.priority(f) / (1 + (uses.get(faultKey(f)) ?? 0));
    const radius = shake ? 9 : 5;
    const fault = targets.filter(f => f.endpoints.length && (
      [...indices(f.parts), ...obstacleParts(f)].some(i => !fixed[i]) || poses.some((p, i) =>
        !fixed[i] && f.endpoints.some(at => distance(p, at) < radius)))).sort((a, b) =>
      faultRank(a) - faultRank(b) || priority(b) - priority(a))[0];
    if (!fault && targets.length) return;
    const focusPoints = full.via_positions.length ? full.via_positions : poses.filter((_, i) => !fixed[i]);
    const a = fault?.endpoints[0] ?? focusPoints[seed % focusPoints.length];
    if (!a) return;
    const b = fault?.endpoints[1] ?? a;
    const center = midpoint(a, b);
    const ends = indices(fault?.parts ?? []);
    const near = poses.map((p, i) => ({ i, d: Math.min(distance(p, a), distance(p, b), distance(p, center)) }))
      .filter(({ i, d }) => !fixed[i] && d < radius)
      .sort((x, y) => x.d - y.d || x.i - y.i).slice(0, 6).map(({ i }) => i);
    const movableEnds = ends.filter(i => !fixed[i]);
    const obstacles = [...new Set(fault ? obstacleParts(fault) : [])]
      .filter(i => !fixed[i] && !ends.includes(i))
      .sort((i, j) => history.obstruction(board.parts[j].id) - history.obstruction(board.parts[i].id));
    const group = groups.find(g => g.some(i => movableEnds.includes(i) || obstacles.includes(i)) &&
      g.every(i => distance(poses[i], poses[g[0]]) <= 10));
    const oriented = fault?.endpoints.flatMap((e, k) => {
      const i = e.part ? byId.get(e.part) : undefined;
      if (i === undefined || fixed[i] || locked.has(i) || !e.pad_at) return [];
      const pose = poses[i], pin = e.pad_at;
      const local = toWorld({ x: 0, y: 0, rot: -pose.rot }, pin.x - pose.x, pin.y - pose.y);
      const other = fault.endpoints[k ? 0 : 1];
      return distance(local, { x: 0, y: 0 }) >= 0.2 && other ? [{ i, local, at: other.pad_at ?? other }] : [];
    }) ?? [];
    const available: Strategy[] = [];
    if (distance(a, b) && obstacles.length) available.push('clear corridor');
    if (distance(a, b) && oriented.length) available.push('face pins');
    if (distance(a, b) > 2 && movableEnds.length) available.push('bring closer');
    if (group) {
      if (group.every(i => !locked.has(i) && board.parts[i].side === board.parts[group[0]].side)) available.push('move group');
      available.push('flex group');
    }
    if (near.length || movableEnds.length) available.push(fault ? 'spread parts' : 'polish');
    if (!available.length) return;
    const strategy = chooseStrategy(available, attempts);
    const attempt: Attempt = { seed, parent: parent.id, strategy, fault, outcome: 'no legal layout' };
    attempts.push(attempt);
    const start = poses.slice(), selected = new Set<number>();
    let repairBoard = board, rules = compiled;
    const select = (i: number) => { for (const j of locked.get(i) ?? [i]) selected.add(j); };
    const move = (i: number, d: Pt) => {
      select(i);
      for (const j of locked.get(i) ?? [i]) start[j] = shift(poses[j], d);
    };
    const step = (shake ? 2 : 0.8) + seed % 3 * 0.65;
    if (strategy === 'clear corridor') {
      const length = distance(a, b), normal = { x: (a.y - b.y) / length, y: (b.x - a.x) / length };
      for (const [k, i] of obstacles.slice(0, shake ? 4 : 2).entries()) {
        if (selected.has(i)) continue;
        const side = (poses[i].x - a.x) * normal.x + (poses[i].y - a.y) * normal.y;
        const offset = step * (Math.sign(side) || (seed + k) % 2 * 2 - 1);
        move(i, { x: normal.x * offset, y: normal.y * offset });
      }
    } else if (strategy === 'face pins') {
      for (const { i, local, at } of oriented) {
        select(i);
        const legal = allowedAngles(compiled.parts[i]) ?? ordinaryAngles;
        const facing = (rot: number) => distance(toWorld({ ...poses[i], rot }, local.x, local.y), at);
        const turns = [...legal].sort((x, y) => facing(x) - facing(y));
        start[i] = { ...poses[i], rot: turns[seed % Math.min(2, turns.length)] };
      }
    } else if (strategy === 'bring closer') {
      const i = movableEnds[seed % movableEnds.length];
      const at = fault?.endpoints.find(e => e.part === board.parts[i].id);
      const target = at === a ? b : a;
      move(i, delta(at ?? poses[i], target, Math.min(step, distance(a, b) / 3)));
    } else if ((strategy === 'move group' || strategy === 'flex group') && group) {
      const anchor = poses[group[0]];
      const target = group.some(i => obstacles.includes(i)) ? anchor : distance(a, anchor) > distance(b, anchor) ? a : b;
      const angle = seed * 2.39996;
      const d = target === anchor || distance(target, anchor) < 1
        ? { x: step * Math.cos(angle), y: step * Math.sin(angle) } : delta(anchor, target, step);
      if (strategy === 'flex group') {
        for (const i of near) select(i);
      } else {
        const members = new Set(group);
        repairBoard = { ...board, starts: { ...board.starts, human: board.starts.human.map((p, i) => members.has(i) ? poses[i] : p) } };
        rules = { ...compiled, lockedGroups: [...compiled.lockedGroups, group] };
      }
      for (const i of group) move(i, d);
    } else {
      const focus = movableEnds[0] === undefined ? center : poses[movableEnds[0]];
      for (const [k, i] of [...new Set([...near, ...movableEnds])].entries()) {
        if (selected.has(i)) continue;
        const p = poses[i], angle = seed * 2.39996 + k;
        move(i, strategy === 'polish' || distance(focus, p) < 0.05
          ? { x: step * Math.cos(angle), y: step * Math.sin(angle) } : delta(focus, p, step));
      }
    }
    const settings = { layers: board.layers ?? 2, ...params };
    if (strategy === 'flex group') settings.groupMoves ??= 0.04;
    const placed = place({ board: repairBoard, start, seed, settings,
      pinned: fixed.map((pin, i) => pin || !selected.has(i)),
      refine: { ticks: 180, heat: shake ? 0.65 : 0.25, hot: [a, b], hotRadius: shake ? 9 : 6 } }, rules);
    if (!placed.legal) return;
    attempt.outcome = 'unverified';
    return { id: `child-${seed}`, poses: placed.poses, variant: strategy, parent: parent.id, seed, attempt };
  };
}
