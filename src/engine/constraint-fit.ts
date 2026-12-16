import { angle, angleError, bounds } from './constraint-geometry.ts';
import { allowedAngles, oppositeViolation, partViolation, rotationAllowed } from './constraints.ts';
import type { CompiledConstraints } from './constraints.ts';
import { copperViolation } from './clearances.ts';
import type { CopperPair } from './clearances.ts';
import { boxCorners, toWorld } from './geometry.ts';
import { memberPose } from './locked-groups.ts';
import type { GroupComposition } from './locked-groups.ts';
import type { Rail } from './rails.ts';
import type { Box, Pose } from './types.ts';

interface CopperNeighbor { a: number; b: number; pairs: CopperPair[]; reach: number; bodyGap: number }

export class ConstraintFit {
  readonly composition: GroupComposition;
  readonly rules: CompiledConstraints;
  readonly fixed: boolean[];
  readonly rails: (Rail[] | undefined)[];
  readonly rotations: (number[] | undefined)[];
  readonly preferred: (number[] | undefined)[];
  readonly mates: number[][];
  private readonly at: (i: number) => Pose;
  private readonly local: number[][];
  private readonly opposite: CompiledConstraints['opposites'][];
  private readonly copper: CopperNeighbor[][];
  private readonly regions: { member: number; box: Box }[][];

  constructor(composition: GroupComposition, rules: CompiledConstraints, at: (i: number) => Pose) {
    const { members, map, offsets } = composition;
    this.composition = composition; this.rules = rules; this.at = at;
    this.fixed = members.map(g => g.some(i => rules.parts[i].fixed) || g.length > 1 && g.some(i => composition.source.parts[i].locked));
    this.local = members.map(g => g.filter(i => {
      const p = rules.parts[i];
      return p.fixed || p.edges || p.angles || p.regions || p.keepouts;
    }));
    this.regions = members.map(g => g.flatMap(i => (rules.parts[i].regions ?? []).map(box => ({ member: i, box }))));
    this.rotations = members.map(g => {
      const candidates = g.flatMap(i => (allowedAngles(rules.parts[i]) ?? rules.parts[i].searchAngles ?? []).map(r => angle(r - offsets[i].rot)));
      if (!g.some(i => rules.parts[i].angles || rules.parts[i].searchAngles?.length)) return;
      return [...new Set(candidates)].filter(r => g.every(i => rotationAllowed(rules.parts[i], r + offsets[i].rot)));
    });
    this.preferred = members.map(g => {
      const candidates = rules.soft.filter(r => r.rule === 'prefer' && g.includes(r.parts[0]))
        .flatMap(r => r.angles!.map(a => angle(a - offsets[r.parts[0]].rot)));
      return candidates.length ? [...new Set(candidates)] : undefined;
    });
    this.rails = members.map((g, i) => {
      const owner = g.find(j => rules.parts[j].rails);
      if (owner === undefined) return;
      return rules.parts[owner].rails!.flatMap(r => {
        const rot = angle(r.rot - offsets[owner].rot);
        if (this.rotations[i] && !this.rotations[i]!.some(a => angleError(a, rot) <= 0.01)) return [];
        const off = toWorld({ x: 0, y: 0, rot }, offsets[owner].x, offsets[owner].y);
        const origin = { x: r.origin.x - off.x, y: r.origin.y - off.y };
        let { min, max } = r;
        const region = this.regionAt(i, rot);
        if (region) for (const axis of ['x', 'y'] as const) {
          const lo = region[axis === 'x' ? 'x0' : 'y0'], hi = region[axis === 'x' ? 'x1' : 'y1'];
          const d = r.tangent[axis], x = origin[axis];
          if (Math.abs(d) < 1e-8) {
            if (x < lo || x > hi) return [];
          } else {
            const a = (lo - x) / d, b = (hi - x) / d;
            min = Math.max(min, Math.min(a, b)); max = Math.min(max, Math.max(a, b));
          }
        }
        return min <= max ? [{ ...r, origin, min, max, rot }] : [];
      });
    });
    this.opposite = members.map(() => []);
    this.mates = members.map(() => []);
    for (const p of rules.opposites) {
      const a = map[p[0]], b = map[p[1]];
      this.opposite[a].push(p);
      if (b !== a) { this.opposite[b].push(p); this.mates[a].push(b); this.mates[b].push(a); }
    }
    this.copper = members.map(() => []);
    const between = new Map<string, CopperNeighbor>();
    for (const p of rules.copper) {
      const a = Math.min(p.a, p.b), b = Math.max(p.a, p.b), key = a + ':' + b;
      let entry = between.get(key);
      if (!entry) {
        entry = { a, b, pairs: [], reach: 0, bodyGap: -Infinity };
        between.set(key, entry);
        this.copper[map[a]].push(entry);
        if (map[a] !== map[b]) this.copper[map[b]].push(entry);
      }
      entry.pairs.push(p);
      entry.reach = Math.max(entry.reach, p.reach);
      entry.bodyGap = Math.max(entry.bodyGap, p.bodyGap);
    }
  }

  pose(i: number, at?: Pose): Pose {
    const { map, members, offsets } = this.composition, j = map[i];
    const p = at ?? this.at(j);
    return members[j].length > 1 ? memberPose(p, offsets[i]) : p;
  }

  regionAt(i: number, rot: number): Box | undefined {
    const areas = this.regions[i];
    if (!areas.length) return;
    const origin = { x: 0, y: 0, rot };
    const out = { x0: -Infinity, x1: Infinity, y0: -Infinity, y1: Infinity };
    for (const { member, box } of areas) {
      const b = bounds(boxCorners(this.pose(member, origin), this.composition.source.parts[member].body));
      out.x0 = Math.max(out.x0, box.x0 - b.x0 - 0.009);
      out.y0 = Math.max(out.y0, box.y0 - b.y0 - 0.009);
      out.x1 = Math.min(out.x1, box.x1 - b.x1 + 0.009);
      out.y1 = Math.min(out.y1, box.y1 - b.y1 + 0.009);
    }
    return out;
  }

  fits(i: number, placed?: boolean[], gap?: (j: number) => number): boolean {
    const { map, source } = this.composition;
    if (!this.local[i].length && !this.opposite[i].length && !this.copper[i].length) return true;
    const at = this.at(i);
    const pose = (j: number) => this.pose(j, map[j] === i ? at : undefined);
    const included = (j: number) => !placed || map[j] === i || placed[map[j]];
    for (const j of this.local[i]) if (partViolation(source, this.rules, j, pose(j))) return false;
    for (const p of this.opposite[i]) if (included(p[0]) && included(p[1]) &&
      oppositeViolation(source, this.rules, p, pose(p[0]), pose(p[1]))) return false;
    for (const { a, b, pairs, reach, bodyGap } of this.copper[i]) if (included(a) && included(b)) {
      const clearance = gap?.(map[a] === i ? map[b] : map[a]) ?? -Infinity;
      if (clearance >= bodyGap) continue;
      const u = pose(a), v = pose(b);
      if (Math.abs(u.x - v.x) >= reach || Math.abs(u.y - v.y) >= reach) continue;
      for (const p of pairs) if (clearance < p.bodyGap &&
        copperViolation(p, p.a === a ? u : v, p.a === a ? v : u, clearance, true) !== undefined) return false;
    }
    return true;
  }
}
