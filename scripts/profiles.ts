import { angleError, bounds } from '../src/engine/constraint-geometry.ts';
import type { CompiledConstraints } from '../src/engine/constraints.ts';
import { boxCorners, toWorld } from '../src/engine/geometry.ts';
import { compareIntent, evaluateIntent, summarizeIntent } from '../src/engine/evaluate-intent.ts';
import type { IntentSummary } from '../src/engine/evaluate-intent.ts';
import { connectorRails, edgeRuns, railDistance, railPose } from '../src/engine/rails.ts';
import type { SimParams } from '../src/engine/sim.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import { mechanicalShortfalls } from '../src/engine/wishes.ts';
import { simSettings } from './pool.ts';
import type { PlaceJob } from './pool.ts';
import { compareFaults, compareRouteRequirements, compareRoutes, faults, isFaultFree } from './ranking.ts';
import { compareOptionalIntent } from './routed-intent.ts';
import { DUPLICATE_DISTANCE, layoutDistance } from './rough.ts';
import type { RouteScore, RoutingResult } from './routing.ts';

interface Profile {
  start: string;
  gaps?: string;
  refine?: PlaceJob['refine'];
  critical?: true;
  preference: 'score' | 'area' | 'vias' | 'wishes' | 'movement' | 'intent';
}

export const profiles = {
  balanced: { start: 'human', preference: 'score' },
  compact: { start: 'human', gaps: '0,0.1,0.2', preference: 'area' },
  'low-cost': { start: 'human', preference: 'vias' },
  signal: { start: 'human', critical: true, preference: 'score' },
  mechanical: { start: 'human', preference: 'wishes' },
  preserve: { start: 'human', gaps: '0,-0.2', refine: { stay: 1 }, preference: 'movement' },
  intent: { start: 'human', preference: 'intent' },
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
  const variants = new Map<string, { variant: string; start: string; settings: Partial<SimParams>; refine?: PlaceJob['refine']; profiles: ProfileName[] }>();
  const variantNames = new Set<string>();
  for (const name of names) {
    const { start, gaps, refine }: Profile = profiles[name];
    const origin = flags.start ?? start;
    const choices = custom.length ? custom : (flags.gaps ?? gaps ?? '0,0.3,0.6').split(',')
      .map(g => ['gap' + g, simSettings('gap=' + g)] as const);
    for (const [label, settings] of choices) {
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

export interface LayoutMeasures {
  area: number;
  unmet?: number;
  shortfall?: number;
  meanMove: number;
  maxMove: number;
  meanDisplacement: number;
  maxDisplacement: number;
  intent?: IntentSummary;
}

export function layoutMeasures(board: Board, compiled: CompiledConstraints) {
  const rules = compiled.soft.filter(w => w.rule === 'align' || w.rule === 'symmetric');
  const edges = edgeRuns(board.outline);
  const bodies = board.parts.map(({ body: { x0, y0, x1, y1 } }, i) => {
    const x = (x0 + x1) / 2, y = (y0 + y1) / 2, home = board.starts.human[i];
    return { x, y, home, center: toWorld(home, x, y), radius: Math.hypot((x1 - x0) / 2, (y1 - y0) / 2) };
  });
  const connectors = board.parts.flatMap((part, i) => {
    if (!part.connector || compiled.detected[i]?.role === 'none' || compiled.parts[i].edges || compiled.opposites.some(pair => pair.includes(i))) return [];
    const rails = connectorRails(edges, part).filter(r => (compiled.parts[i].angles ?? []).every(set => set.some(a => angleError(a, r.rot) <= 0.01)));
    return rails.length ? [{ i, rails, body: part.body }] : [];
  });
  return (poses: Pose[]): LayoutMeasures => {
    const corners = board.parts.map((part, i) => boxCorners(poses[i], part.body));
    const movement = poses.map((p, i) => Math.hypot(p.x - board.starts.human[i].x, p.y - board.starts.human[i].y));
    const displacement = poses.map((p, i) => {
      const { x, y, home, center, radius } = bodies[i], at = toWorld(p, x, y);
      // Match the stay cost in sim.ts: body center travel plus the arc swept by a corner.
      return Math.hypot(at.x - center.x, at.y - center.y) + angleError(p.rot, home.rot) * (Math.PI / 180) * radius;
    });
    const shortfalls = mechanicalShortfalls(board, rules, poses);
    for (const { i, rails, body } of connectors) {
      const p = poses[i];
      const distance = Math.min(...rails.map(rail => {
        const placed = boxCorners(railPose(rail, railDistance(rail, p)), body);
        return Math.max(...placed.map((q, j) => Math.hypot(q.x - corners[i][j].x, q.y - corners[i][j].y)));
      }));
      if (distance > 0.15) shortfalls.push(distance);
    }
    const box = bounds(corners.flat());
    const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
    return { area: (box.x1 - box.x0) * (box.y1 - box.y0), meanMove: mean(movement), maxMove: Math.max(0, ...movement),
      meanDisplacement: mean(displacement), maxDisplacement: Math.max(0, ...displacement),
      ...(board.intent ? { intent: summarizeIntent(evaluateIntent(board, poses)) } : {}), ...(rules.length || connectors.length ? {
        unmet: shortfalls.length, shortfall: shortfalls.reduce((a, b) => a + b, 0),
      } : {}) };
  };
}

interface Layout { name: string; poses: Pose[]; measures: LayoutMeasures; result: RoutingResult }
const byArea = (a: LayoutMeasures, b: LayoutMeasures) => a.area - b.area;
const byWishes = (a: LayoutMeasures, b: LayoutMeasures) => (a.unmet ?? 0) - (b.unmet ?? 0) || (a.shortfall ?? 0) - (b.shortfall ?? 0);
const byIntent = (a: LayoutMeasures, b: LayoutMeasures) => a.intent && b.intent ? compareIntent(a.intent, b.intent) : 0;
const byMovement = (a: LayoutMeasures, b: LayoutMeasures) => a.meanMove - b.meanMove || a.maxMove - b.maxMove;
const byDisplacement = (a: LayoutMeasures, b: LayoutMeasures) =>
  a.meanDisplacement - b.meanDisplacement || a.maxDisplacement - b.maxDisplacement;
export const placementPreference = (name: ProfileName) => ({ area: byArea, wishes: byWishes, movement: byMovement, intent: byIntent,
  score: undefined, vias: undefined })[profiles[name].preference];

export function rankProfile<T extends Layout>(name: ProfileName, rows: T[], weighted: boolean, order = placementPreference(name)) {
  const preference = profiles[name].preference;
  const faultKey = (r: RouteScore) => JSON.stringify([!!r.rejected, faults(r), r.intentRequired]);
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
  return [...rows].sort((a, b) => {
    const x = a.result, y = b.result;
    return compareRouteRequirements(x, y) || (x.failed || y.failed ? 0 :
      (preference === 'intent' ? compareOptionalIntent(x, y) : 0)
      || (order?.(a.measures, b.measures) ?? 0)
      || (preference === 'vias' ? byVias(x, y) : 0)
      || (weighted ? compareRoutes(x, y) : x.score - y.score)) || a.name.localeCompare(b.name);
  });
}

export function selectLayouts<T extends Layout & { result: RouteScore }>(board: Board, rows: T[], plan: ReturnType<typeof profilePlan>, original?: RouteScore) {
  const unavailable: ProfileName[] = [];
  const ranked = plan.names.flatMap(profile => {
    const ordered = rankProfile(profile, rows, plan.weighted(profile), profile === 'preserve' ? byDisplacement : undefined);
    const eligible = profile === 'preserve' ? ordered.filter(r => original &&
      (compareRouteRequirements(r.result, original) || r.result.score - original.score) < 0 &&
      compareFaults(r.result, ordered[0].result) === 0) : ordered;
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
    ['Placement intent missed', r => r.intent?.missed], ['Worst placement intent deviation', r => r.intent?.worst.toFixed(2)],
    ['Mean translation (mm)', r => r.meanMove.toFixed(2)], ['Max translation (mm)', r => r.maxMove.toFixed(2)],
    ['Mean displacement (mm)', r => r.meanDisplacement.toFixed(2)], ['Max displacement (mm)', r => r.maxDisplacement.toFixed(2)],
  ];
  const shown = columns.filter(([, value]) => rows.some(r => value(r) !== undefined));
  return { headers: shown.map(([header]) => header), cells: rows.map(r => shown.map(([, value]) => value(r) ?? '')) };
}
