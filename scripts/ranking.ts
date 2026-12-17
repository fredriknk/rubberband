import { compareRequiredIntent } from './routed-intent.ts';
import type { RouteIntent } from './routed-intent.ts';

export interface RouteFaults {
  failed?: boolean;
  rejected?: true;
  hard?: number;
  violations?: number;
  unrouted?: number;
}

interface RankableRoute extends RouteFaults, RouteIntent {
  critical_score?: number;
  score?: number;
}

const routeFailed = (r: RouteFaults) => !!(r.failed || r.rejected);

export const faults = ({ hard = 0, violations = 0, unrouted = 0 }: RouteFaults) =>
  ({ hard, violations, unrouted });

export function isFaultFree(r: RouteFaults): boolean {
  const { hard, violations, unrouted } = faults(r);
  return !routeFailed(r) && hard === 0 && violations === 0 && unrouted === 0;
}

export function compareFaults(a: RouteFaults, b: RouteFaults): number {
  const x = faults(a), y = faults(b);
  return Number(routeFailed(a)) - Number(routeFailed(b))
    || x.hard - y.hard
    || x.violations - y.violations
    || x.unrouted - y.unrouted;
}

export function compareRoutes(a: RankableRoute, b: RankableRoute): number {
  const aScore = a.score ?? Infinity, bScore = b.score ?? Infinity;
  return compareRouteRequirements(a, b)
    || (a.critical_score ?? aScore) - (b.critical_score ?? bScore)
    || aScore - bScore
    || 0;
}

export const compareRouteRequirements = (a: RouteFaults & RouteIntent, b: RouteFaults & RouteIntent) =>
  compareFaults(a, b) || compareRequiredIntent(a, b);

export function describeFaults(r: RouteFaults): string {
  const { hard, violations, unrouted } = faults(r);
  return `${hard} hard fault${hard === 1 ? '' : 's'}, ${violations} violation${violations === 1 ? '' : 's'}, ${unrouted} missing connection${unrouted === 1 ? '' : 's'}`;
}
