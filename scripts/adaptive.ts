import { compareRoutes, faults } from './ranking.ts';
import type { createRouting, RouteMode, RoutingResult } from './routing.ts';
import type { Job } from './runs.ts';

export interface RouteAttempt {
  strategy: string;
  settings: ReturnType<ReturnType<typeof createRouting>['parameters']>;
  board: string;
  startedAt: number;
  limitSeconds: number;
  seconds?: number;
  result?: RoutingResult;
  interrupted?: true;
  finishedSeconds?: number;
}

export function budgetSpent(jobs: Job[]) {
  const windows = jobs.flatMap(j => (j.attempts ?? []).map(a =>
    [a.startedAt, a.startedAt + (a.seconds ?? a.limitSeconds) * 1000] as const)).sort(([a], [b]) => a - b);
  let end = 0, used = 0;
  for (const [start, stop] of windows) {
    used += Math.max(0, stop - Math.max(start, end));
    end = Math.max(end, stop);
  }
  return used / 1000;
}

export function recoverAttempts(jobs: Job[], stoppedAt = Date.now()) {
  for (const job of jobs) for (const attempt of job.attempts ?? []) {
    if (attempt.result) continue;
    attempt.seconds = Math.min(attempt.limitSeconds, Math.max(0, (stoppedAt - attempt.startedAt) / 1000));
    attempt.interrupted = true;
    attempt.result = { failed: true, error: 'interrupted before the route was recorded' };
  }
}

export const attemptDone = (job: Job, strategy: string) =>
  job.attempts?.some(a => a.strategy === strategy && a.result && !a.interrupted);

export function ordinaryBudget(count: number, parallel: number, attemptSeconds: number) {
  return Math.ceil(count / parallel) * (attemptSeconds + 1);
}

export function bestAttempt(job: Job, includeWidths = true) {
  return job.attempts?.filter(a => a.result && !a.interrupted && (includeWidths || !a.settings.widthMode))
    .sort((a, b) => compareRoutes(a.result!, b.result!))[0];
}

export function competitive(jobs: Job[]) {
  const judged = jobs.filter(j => j.variant && j.result);
  const routed = judged.filter(j => !j.result!.failed)
    .sort((a, b) => compareRoutes(a.result!, b.result!) || a.name.localeCompare(b.name));
  const lead = routed[0]?.result;
  if (!lead || lead.failed) return judged.slice(0, 3);
  const best = faults(lead);
  return routed.filter(j => {
    const result = j.result!, f = faults(result);
    if (result.failed) return false;
    if (f.hard > best.hard || f.violations > best.violations + 1 || f.unrouted > best.unrouted + 1) return false;
    if (f.violations !== best.violations || f.unrouted !== best.unrouted) return true;
    return (result.critical_score ?? result.score!) <= (lead.critical_score ?? lead.score) * 1.15;
  }).slice(0, 3);
}

export function alternatives(mode: RouteMode, settings: RouteAttempt['settings'], wide: boolean): [string, RouteMode][] {
  const { fanout, passes } = settings;
  const extra: [string, RouteMode][] = [];
  const other = fanout === 'on' ? 'off' : 'on';
  if (fanout !== 'both') extra.push(['fanout ' + other, { ...mode, fanoutOverride: other }]);
  extra.push(['different passes', { ...mode, passes: passes > 1 ? Math.ceil(passes / 2) : 2 }]);
  if (wide) extra.push(['reference widths', { ...mode, widthMode: 'reference', widths: false }],
    ['thin then widen', { ...mode, widthMode: 'thin', widths: true }]);
  return extra;
}
