import { angleError } from '../src/engine/constraint-geometry.ts';
import type { CompiledConstraints } from '../src/engine/constraints.ts';
import { boxCorners } from '../src/engine/geometry.ts';
import { connectorRails, edgeRuns, railDistance, railPose } from '../src/engine/rails.ts';
import type { SimParams } from '../src/engine/sim.ts';
import type { Board, Pose, Pt } from '../src/engine/types.ts';
import { mechanicalShortfalls } from '../src/engine/wishes.ts';
import { simSettings } from './pool.ts';
import { compareFaults, compareRoutes, faults, isFaultFree } from './ranking.ts';
import { DUPLICATE_DISTANCE, layoutDistance } from './rough.ts';
import type { RouteScore, RoutingResult } from './routing.ts';

interface Profile {
  start: string;
  gaps?: string;
  settings?: Partial<SimParams>;
  refine?: true;
  critical?: true;
  preference: 'score' | 'area' | 'vias' | 'wishes' | 'movement';
}

export const profiles = {
  balanced: { start: 'human', preference: 'score' },
  compact: { start: 'human', gaps: '0,0.1,0.2', preference: 'area' },
  'low-cost': { start: 'human', preference: 'vias' },
  signal: { start: 'human', critical: true, preference: 'score' },
  mechanical: { start: 'human', settings: { grouping: 0.5 }, preference: 'wishes' },
  preserve: { start: 'human', gaps: '0', refine: true, preference: 'movement' },
} satisfies Record<string, Profile>;

export type ProfileName = keyof typeof profiles;
type Flags = { profile: string[]; start?: string; variant: string[]; gaps?: string; critical?: boolean; 'no-critical'?: boolean; weight: string[] };

export function profilePlan(flags: Flags, count = flags.profile.length ? 3 : 1) {
  const explicit = flags.profile.length > 0;
  const names = (explicit ? flags.profile : ['balanced']).map(name => {
    if (!Object.hasOwn(profiles, name)) throw new Error(`unknown --profile "${name}" (choose ${Object.keys(profiles).join(', ')})`);
    return name as ProfileName;
  });
  if (new Set(names).size !== names.length) throw new Error('--profile names must be unique');
  if (flags.gaps !== undefined && flags.variant.length) throw new Error('--gaps and --variant cannot be combined');
  if (flags['no-critical'] && (flags.critical || flags.weight.length)) throw new Error('--no-critical conflicts with --critical or --weight');
  const custom = flags.variant.map(s => {
    const [name, list = '', extra] = s.split(':');
    if (extra !== undefined) throw new Error(`invalid --variant "${s}"`);
    return [name, simSettings(list)] as const;
  });
  if (new Set(custom.map(([name]) => name.toLowerCase())).size !== custom.length) throw new Error('--variant names must be unique');
  const weighted = (name: ProfileName) => !flags['no-critical'] && !!(flags.critical || flags.weight.length || (profiles[name] as Profile).critical);
  const variants = new Map<string, { variant: string; start: string; settings: Partial<SimParams>; refine?: true; profiles: ProfileName[] }>();
  const variantNames = new Set<string>();
  for (const name of names) {
    const { start, gaps, refine, settings: defaults }: Profile = profiles[name];
    const origin = flags.start ?? start;
    const choices = custom.length ? custom : (flags.gaps ?? gaps ?? '0,0.3,0.6').split(',')
      .map(g => ['gap' + g, simSettings('gap=' + g)] as const);
    for (const [label, overrides] of choices) {
      const settings = { ...defaults, ...overrides };
      const effective = { ...(weighted(name) ? { priority: 1 } : {}), ...settings };
      const key = JSON.stringify([origin, refine, ...Object.entries(effective).sort(([a], [b]) => a.localeCompare(b))]);
      const shared = explicit && variants.get(key);
      if (shared) {
        if (!shared.profiles.includes(name)) shared.profiles.push(name);
        continue;
      }
      let variant = label;
      if (explicit && variantNames.has(label.toLowerCase())) variant = name + '-' + label;
      if (variantNames.has(variant.toLowerCase())) throw new Error('layout names must be unique');
      variantNames.add(variant.toLowerCase());
      variants.set(explicit ? key : variant, { variant, start: origin, settings, refine, profiles: [name] });
    }
  }
  return { names, weighted, variants: [...variants.values()], count, enabled: explicit || count !== 1 };
}

function occupiedArea(points: Pt[]): number {
  if (points.length < 3) return 0;
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  const halfHull = (ordered: Pt[]) => {
    const hull: Pt[] = [];
    for (const p of ordered) {
      while (hull.length >= 2) {
        const a = hull.at(-2)!, b = hull.at(-1)!;
        if ((b.x - a.x) * (p.y - a.y) > (b.y - a.y) * (p.x - a.x)) break;
        hull.pop();
      }
      hull.push(p);
    }
    return hull.slice(0, -1);
  };
  const hull = [...halfHull(points), ...halfHull(points.reverse())];
  // A minimum-area enclosing rectangle has a side parallel to a hull edge.
  return Math.min(...hull.map((a, i) => {
    const b = hull[(i + 1) % hull.length], dx = b.x - a.x, dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;
    if (!lengthSquared) return 0;
    const u = hull.map(p => dx * (p.x - a.x) + dy * (p.y - a.y));
    const v = hull.map(p => dx * (p.y - a.y) - dy * (p.x - a.x));
    return (Math.max(...u) - Math.min(...u)) * (Math.max(...v) - Math.min(...v)) / lengthSquared;
  }));
}

export interface LayoutMeasures {
  area: number;
  unmet?: number;
  shortfall?: number;
  meanMove: number;
  maxMove: number;
}

export function layoutMeasures(board: Board, compiled: CompiledConstraints) {
  const rules = compiled.soft.filter(w => w.rule === 'align' || w.rule === 'symmetric');
  const edges = edgeRuns(board.outline);
  const connectors = board.parts.flatMap((part, i) => {
    if (!part.connector || compiled.detected[i]?.role === 'none' || compiled.parts[i].edges || compiled.opposites.some(pair => pair.includes(i))) return [];
    const rails = connectorRails(edges, part).filter(r => (compiled.parts[i].angles ?? []).every(set => set.some(a => angleError(a, r.rot) <= 0.01)));
    return rails.length ? [{ i, rails, body: part.body }] : [];
  });
  return (poses: Pose[]): LayoutMeasures => {
    const corners = board.parts.map((part, i) => boxCorners(poses[i], part.body));
    const movement = poses.map((p, i) => Math.hypot(p.x - board.starts.human[i].x, p.y - board.starts.human[i].y));
    const shortfalls = mechanicalShortfalls(board, rules, poses);
    for (const { i, rails, body } of connectors) {
      const p = poses[i];
      const distance = Math.min(...rails.map(rail => {
        const placed = boxCorners(railPose(rail, railDistance(rail, p)), body);
        return Math.max(...placed.map((q, j) => Math.hypot(q.x - corners[i][j].x, q.y - corners[i][j].y)));
      }));
      if (distance > 0.15) shortfalls.push(distance);
    }
    return { area: occupiedArea(corners.flat()), meanMove: movement.reduce((a, b) => a + b, 0) / Math.max(1, movement.length),
      maxMove: Math.max(0, ...movement), ...(rules.length || connectors.length ? {
        unmet: shortfalls.length, shortfall: shortfalls.reduce((a, b) => a + b, 0),
      } : {}) };
  };
}

interface Layout { name: string; poses: Pose[]; measures: LayoutMeasures; result: RoutingResult }
const byArea = (a: LayoutMeasures, b: LayoutMeasures) => a.area - b.area;
const byWishes = (a: LayoutMeasures, b: LayoutMeasures) => (a.unmet ?? 0) - (b.unmet ?? 0) || (a.shortfall ?? 0) - (b.shortfall ?? 0);
const byMovement = (a: LayoutMeasures, b: LayoutMeasures) => a.meanMove - b.meanMove || a.maxMove - b.maxMove;
export const placementPreference = (name: ProfileName) => ({ area: byArea, wishes: byWishes, movement: byMovement,
  score: undefined, vias: undefined })[profiles[name].preference];

export function rankProfile<T extends Layout>(name: ProfileName, rows: T[], weighted: boolean) {
  const preference = profiles[name].preference;
  const faultKey = (r: RouteScore) => JSON.stringify([!!r.rejected, faults(r)]);
  const shortest = new Map<string, number>();
  if (preference === 'vias') for (const { result } of rows) {
    if (result.failed) continue;
    const key = faultKey(result);
    shortest.set(key, Math.min(shortest.get(key) ?? Infinity, result.track_mm));
  }
  const tooLong = (r: RouteScore) => r.track_mm > 1.1 * shortest.get(faultKey(r))!;
  const byVias = (a: RouteScore, b: RouteScore) => {
    const x = tooLong(a), y = tooLong(b);
    return Number(x) - Number(y) || (x ? 0 : a.vias - b.vias);
  };
  const order = placementPreference(name);
  return [...rows].sort((a, b) => {
    const x = a.result, y = b.result;
    return compareFaults(x, y) || (x.failed || y.failed ? 0 :
      (order?.(a.measures, b.measures) ?? 0)
      || (preference === 'vias' ? byVias(x, y) : 0)
      || (weighted ? compareRoutes(x, y) : x.score - y.score)) || a.name.localeCompare(b.name);
  });
}

export function selectLayouts<T extends Layout & { result: RouteScore }>(board: Board, rows: T[], plan: ReturnType<typeof profilePlan>, original?: RouteScore) {
  const unavailable: ProfileName[] = [];
  const ranked = plan.names.flatMap(profile => {
    const ordered = rankProfile(profile, rows, plan.weighted(profile));
    const eligible = profile === 'preserve' ? ordered.filter(r => original && r.result.score < original.score &&
      compareFaults(r.result, original) <= 0 && compareFaults(r.result, ordered[0].result) === 0) : ordered;
    if (!eligible.length) unavailable.push(profile);
    return eligible.length ? [{ profile, rows: eligible }] : [];
  });
  const lead = ranked[0]?.rows[0];
  if (!lead) return { layouts: [], unavailable };
  const limit = isFaultFree(lead.result) ? plan.count : 1, distance = layoutDistance(board);
  const layouts: { profile: ProfileName; row: T }[] = [];
  const queues = ranked.map(({ profile, rows }) => ({ profile, rows: rows.filter(r => compareFaults(r.result, lead.result) === 0).values() }));
  while (layouts.length < limit) {
    const before = layouts.length;
    for (const { profile, rows } of queues) {
      for (const row of rows) {
        if (layouts.some(other => distance(row.poses, other.row.poses) <= DUPLICATE_DISTANCE)) continue;
        layouts.push({ profile, row });
        break;
      }
      if (layouts.length === limit) break;
    }
    if (layouts.length === before) break;
  }
  return { layouts, unavailable };
}

export interface LayoutRow extends LayoutMeasures {
  label: string;
  file: string;
  track: number;
  vias: number;
  critical?: number;
}

export function tradeoffTable(rows: LayoutRow[]) {
  const columns: [string, (row: LayoutRow) => string | number | undefined][] = [
    ['Profile / layout', r => r.label], ['Track (mm)', r => r.track.toFixed(2)], ['Vias', r => r.vias],
    ['Critical (mm)', r => r.critical?.toFixed(2)], ['Area (mm²)', r => r.area.toFixed(2)], ['Unmet wishes', r => r.unmet],
    ['Mean move (mm)', r => r.meanMove.toFixed(2)], ['Max move (mm)', r => r.maxMove.toFixed(2)],
  ];
  const shown = columns.filter(([, value]) => rows.some(r => value(r) !== undefined));
  return { headers: shown.map(([header]) => header), cells: rows.map(r => shown.map(([, value]) => value(r) ?? '')) };
}
