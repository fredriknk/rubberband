// Place candidates, route the shortlist, and rank by the routed result.
import { existsSync, renameSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { missedRequired } from '../src/engine/evaluate-intent.ts';
import { aggregateDiagnostics, formatDiagnosis } from '../src/engine/diagnosis.ts';
import { score } from '../src/engine/geometry.ts';
import { alternatives, attemptDone, bestAttempt, budgetSpent, competitive, ordinaryBudget, recoverAttempts } from './adaptive.ts';
import type { RouteAttempt } from './adaptive.ts';
import { intentFiles, intentFlags, intentMetadata, loadBoard, reviewedIntent, routingConstraints, wishReport, writeIntentSnapshot } from './board.ts';
import { criticalWeights, withCriticalScore } from './critical.ts';
import { compareRouteRequirements, compareRoutes, describeFaults, isFaultFree } from './ranking.ts';
import { CORES, Pool, routeLimit } from './pool.ts';
import type { Placement } from './pool.ts';
import { layoutMeasures, placementPreference, profilePlan, rankProfile, selectLayouts, tradeoffTable } from './profiles.ts';
import type { LayoutRow } from './profiles.ts';
import { scramble } from './scramble.ts';
import { distinctLayouts, findRoughRouter, rank as roughRank, shortlist } from './rough.ts';
import { printRoutedIntent, routedIntentReport } from './routed-intent.ts';
import { boardInputs, constraintsFile, createRouting, intentSnapshotDigest, preview, routeBoardMatches, routingFlags, runScript, saveBest, sidecar, writeJson } from './routing.ts';
import type { RouteMode } from './routing.ts';
import { byFast, byFull, openRun, routedBoardName, runDirectory, screen, winner } from './runs.ts';
import type { Job, PlacementRecord } from './runs.ts';

const { values: v, positionals: [json, pcb, directory, extra] } = parseArgs({ allowPositionals: true, options: {
  start: { type: 'string' }, tries: { type: 'string', default: '8' }, keep: { type: 'string', default: '3' },
  gaps: { type: 'string' }, variant: { type: 'string', multiple: true, default: [] }, pin: { type: 'string', default: '' },
  profile: { type: 'string', multiple: true, default: [] }, alternatives: { type: 'string' }, 'no-critical': { type: 'boolean' },
  jobs: { type: 'string', default: String(CORES) }, screen: { type: 'boolean', default: false }, most: { type: 'string' },
  compare: { type: 'string', multiple: true, default: [] }, critical: { type: 'boolean' }, weight: { type: 'string', multiple: true, default: [] },
  resume: { type: 'boolean' }, 'audit-rejects': { type: 'string', default: '0' }, ...routingFlags,
  shortlist: { type: 'string', default: 'rough' }, 'compare-shortlists': { type: 'string' },
  ...intentFlags, adaptive: { type: 'boolean' }, 'route-minutes': { type: 'string' },
} });
if (!json || !pcb || extra || (v.resume && !directory)) {
  throw new Error('usage: route-score.ts BOARD.json BOARD.kicad_pcb [OUTDIR] [options]; --resume requires OUTDIR');
}
const number = (key: 'jobs' | 'tries' | 'keep' | 'audit-rejects' | 'most' | 'compare-shortlists' | 'alternatives', value = v[key], min = 1) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new Error('--' + key + ' must be an integer >= ' + min);
  return n;
};
const workers = number('jobs'), tries = number('tries'), keep = number('keep'), audit = number('audit-rejects', undefined, 0);
const plan = profilePlan(v, v.alternatives === undefined ? undefined : number('alternatives'));
const sample = v['compare-shortlists'] === undefined ? undefined : number('compare-shortlists', undefined, 0);
const useShortlist = v.screen || sample !== undefined;
const strategy = v.shortlist;
if (strategy !== 'rough' && strategy !== 'diverse') throw new Error('--shortlist must be diverse or rough');
if (!useShortlist && strategy !== 'rough') throw new Error('--shortlist diverse requires --screen');
if (sample !== undefined && audit) throw new Error('shortlist comparison cannot audit preflight rejects');
const routeSeconds = Number(v['route-minutes']) * 60;
if ((v.adaptive && (!(routeSeconds > 0) || !Number.isFinite(routeSeconds) || sample !== undefined)) ||
    (!v.adaptive && v['route-minutes'] !== undefined)) {
  throw new Error('--adaptive requires a positive --route-minutes and cannot compare shortlists');
}
if (audit && !v.screen) throw new Error('--audit-rejects requires --screen');
const pool = new Pool(workers), applyPool = new Pool(1);
const rough = useShortlist ? findRoughRouter() : null;
if (sample !== undefined && !rough) throw new Error('--compare-shortlists requires the rough router');
const most = number('most', v.most ?? (rough ? '12' : '40'));
const input = resolve(pcb), prefixes = v.pin.split(',').filter(Boolean);
const requested = intentFiles(v);
const intended = requested && reviewedIntent(requested, v.resume ? resolve(directory!, 'intent.json') : undefined);
const constraints = constraintsFile(input, v);
const { board, pinned: pin, compiled } = loadBoard(json, constraints, prefixes, false, undefined, intended);
if (!board.intent && plan.names.includes('intent')) throw new Error('--profile intent needs --intent and --circuit');
const intent = intended && intentMetadata(intended, board.intent!, plan.names);
const weights = criticalWeights(board, plan.names.some(plan.weighted), v.weight);
for (const start of new Set(plan.variants.map(variant => variant.start))) {
  if (start === 'random' || Object.hasOwn(board.starts, start)) continue;
  const n = /^scramble(\d+)$/.exec(start)?.[1];
  if (!n) throw new Error('unknown start "' + start + '"');
  board.starts[start] = scramble(board, +n);
}
const startFor = (start: string, seed: number) => (start === 'random' ? scramble(board, seed) : board.starts[start])
  .map((p, i) => pin[i] ? board.starts.human[i] : p);

const variants = plan.variants.map(({ variant, settings }) => [variant, settings] as const);
const human = score(board, board.starts.human);
const baseline: Job[] = [{ name: 'human', board: basename(input), bands: human.length, crossings: human.crossings }];
const sources = new Map([['human', input]]);
for (const item of v.compare) {
  const i = item.indexOf('='), name = item.slice(0, i);
  if (i < 1 || i === item.length - 1 || !/^[\w.-]+$/.test(name)) throw new Error('--compare requires NAME=BOARD.kicad_pcb');
  const file = resolve(item.slice(i + 1));
  baseline.push({ name, board: basename(file) });
  sources.set(name, file);
}
const work = plan.variants.flatMap(variant => Array.from({ length: tries }, (_, i) =>
  ({ ...variant, name: variant.variant + '-seed' + (i + 1), seed: i + 1 })));
const names = [...baseline, ...work].map(j => j.name.toLowerCase());
if (new Set(names).size !== names.length || names.some(n => !/^[\w.-]+$/.test(n))) throw new Error('layout names must be unique and filename-safe');

const out = resolve(directory ?? runDirectory(input));
const compiledFile = resolve(out, 'intent.compiled.json');
if (intended && v.resume && !routeBoardMatches(compiledFile, intentSnapshotDigest(board.intent!))) {
  throw new Error('cannot resume: compiled intent changed or its snapshot was edited');
}
const limits = routingConstraints(out, board, constraints, [json, ...sources.values(), ...intended ? [intended.intent, intended.circuit] : []]);
const routing = createRouting(out, input, { ...v, constraints: limits }, { rough, record: true,
  ...(intended && { intent: { file: compiledFile, compiled: board.intent! } }), run: async (...args) => {
  const result = await runScript(...args);
  return args[0] === 'route.py' && !result.ok && 'hung' in result && result.hung
    ? { ...result, stderr: result.stderr + '\nTimeout (KiCad process)' } : result;
} });
const addBoard = (label: string, file: string) => boardInputs(file).map((f, n) => [label + (n ? ':' + f.slice(f.lastIndexOf('.')) : ''), f]);
const inputFiles = { board: input, placement: resolve(json), ...(intended ? { intent: resolve(intended.intent), circuit: resolve(intended.circuit) } : {}),
  ...Object.fromEntries([...sources].flatMap(([name, f]) => addBoard('baseline:' + name, f))),
  ...Object.fromEntries(routing.inputs.map((file, i) => ['routing:' + i, file])),
};
const fastMode = { fast: true, threads: 1, timeout: 300, preflight: 'reject' } as const;
const fullMode = { threads: Math.min(4, workers), timeout: 600 };
const settings = {
  start: v.start ?? 'human', tries, keep, most, variants, pin: prefixes, jobs: workers, screen: v.screen, auditRejects: audit,
  compare: [...sources.keys()].slice(1), weights: weights ? Object.fromEntries(weights) : null,
  ...(plan.enabled ? { profiles: plan.names, alternatives: plan.count, profileVariants: plan.variants,
    weightedProfiles: plan.names.filter(plan.weighted) } : {}),
  ...(useShortlist ? { shortlist: strategy, compareShortlists: sample } : {}),
  ...(v.adaptive ? { routeSeconds } : {}),
  ...(intent && { intent }),
  fast: routing.parameters(fastMode), full: routing.parameters(fullMode),
};
const pathOptions = new Set(['reference', 'rules', 'constraints', 'cache', 'intent', 'circuit']);
const args: string[] = [];
let pathNext = '';
for (const arg of process.argv.slice(2)) {
  if (pathNext) { args.push(pathNext === 'compare' ? arg.replace(/=.*/, '=' + basename(arg.slice(arg.indexOf('=') + 1))) : basename(arg)); pathNext = ''; continue; }
  const [option] = arg.split('='), key = option.slice(2);
  if (option.startsWith('--') && (pathOptions.has(key) || key === 'compare')) {
    if (arg === option) { args.push(option); pathNext = key; }
    else {
      const value = arg.slice(option.length + 1), i = key === 'compare' ? value.indexOf('=') + 1 : 0;
      args.push(option + '=' + value.slice(0, i) + basename(value.slice(i)));
    }
  } else args.push(arg.startsWith('--') ? arg : basename(arg));
}
const run = openRun(out, { command: 'node scripts/route-score.ts', args, board, inputFiles, settings, resume: v.resume,
  tools: { ...routing.tools, routingScripts: routing.scripts }, constraints: routing.constraints, intent });

const boardFile = (j: Job) => sources.get(j.name) ?? run.path(j.board);
const targetFor = (j: Job, fast: boolean) => run.path(routedBoardName(j, fast));
const placementByName = new Map(run.placements.map(p => [p.name, p]));
const measure = plan.enabled ? layoutMeasures(board, compiled) : undefined;
const measured = new Map<string, ReturnType<NonNullable<typeof measure>>>();
const measures = (f: PlacementRecord) => {
  if (!measured.has(f.name)) measured.set(f.name, measure!(f.poses));
  return measured.get(f.name)!;
};
const prepared = new Set([...run.screened, ...run.results].filter(j => !sources.has(j.name)).map(j => j.name));
const saveScreen = (j: Job) => {
  if (!run.screened.includes(j)) run.screened.push(j);
  run.screened.sort(byFast);
  run.save('screened');
};
const routeCores = (p: RouteAttempt['settings']) => Math.min(workers, Math.max(1, Math.ceil(p.threads / 2) * (p.fanout === 'both' ? 2 : 1)));
async function prepare(j: Job) {
  const placed = boardFile(j);
  if (j.variant && (!existsSync(placed) || (!v.resume && !prepared.has(j.name)))) {
    const poseFile = run.path(j.name + '.json');
    run.protect(poseFile);
    run.protect(placed);
    const temporary = sidecar(placed, '.pending.kicad_pcb');
    run.protect(temporary);
    await applyPool.run(() => routing.apply(input, poseFile, temporary, board, placementByName.get(j.name)!.poses, pin));
    renameSync(temporary, placed);
    prepared.add(j.name);
  }
  return placed;
}
async function judge(j: Job, fast: boolean, preflight?: 'reject' | 'report', attempt?: { mode: RouteMode; board: string }) {
  const mode = attempt?.mode ?? (fast ? { ...fastMode, preflight } : fullMode);
  const cores = routeCores(routing.parameters(mode));
  return pool.run(async () => {
    const placed = attempt ? boardFile(j) : await prepare(j);
    const target = attempt ? run.path(attempt.board) : targetFor(j, fast);
    for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru', '.drc.json']) run.protect(sidecar(target, ext));
    const start = performance.now();
    const result = await routing.route(placed, target, { ...mode, placed: !!j.variant });
    const used = result.cached ? 0 : (performance.now() - start) / 1000 * cores;
    if (fast) j.fastCpuSeconds = (j.fastCpuSeconds ?? 0) + used;
    else j.fullCpuSeconds = (j.fullCpuSeconds ?? 0) + used;
    return result.failed ? result : withCriticalScore(result, weights);
  }, cores);
}

async function adaptive(finalists: Job[]) {
  if (run.previousStatus === 'completed') return;
  recoverAttempts(run.results, run.previousEnd ? Date.parse(run.previousEnd) : undefined);
  const existing = new Map(run.results.map(j => [j.name, j]));
  const jobs = finalists.map(j => existing.get(j.name) ?? j);
  const mode = fullMode;
  const ordinary = routing.parameters(mode);
  const starts: [string, RouteMode][] = ordinary.fanout === 'both'
    ? [['ordinary fanout on', { ...mode, fanoutOverride: 'on' }], ['ordinary fanout off', { ...mode, fanoutOverride: 'off' }]]
    : [['ordinary', mode]];
  const waves = starts.map(([strategy, mode]) => {
    const settings = routing.parameters(mode);
    return { strategy, mode, jobs: jobs.filter(j => !attemptDone(j, strategy)),
      parallel: Math.floor(workers / routeCores(settings)), limit: routeLimit(settings.timeout) };
  });
  const spent = budgetSpent(jobs);
  const min = waves.reduce((total, wave) => total + ordinaryBudget(wave.jobs.length, wave.parallel, wave.limit), 0);
  if (routeSeconds - spent < min) throw new Error('remaining budget cannot cover ordinary routes at this --timeout and --jobs; requires ' + Math.ceil(min) + ' seconds');
  for (const j of new Set(waves.flatMap(wave => wave.jobs))) await prepare(j);
  const wide = await routing.hasWideNets();
  const deadline = performance.now() + (routeSeconds - spent) * 1000;
  const left = () => (deadline - performance.now()) / 1000;
  const persist = () => { run.results.sort((a, b) => Number(!a.result) - Number(!b.result) || (a.result && b.result ? byFull(a, b) : 0)); run.save('results'); };
  const batch = async (group: Job[], strategy: string, mode: RouteMode) => {
    const settings = routing.parameters(mode), limitSeconds = routeLimit(settings.timeout);
    if (left() < ordinaryBudget(1, 1, limitSeconds)) return false;
    const attempts = group.map(j => {
      const attempt: RouteAttempt = { strategy, settings, startedAt: Date.now(), limitSeconds,
        board: j.name + '-attempt-' + ((j.attempts?.length ?? 0) + 1) + '.kicad_pcb' };
      (j.attempts ??= []).push(attempt);
      if (!existing.has(j.name)) {
        existing.set(j.name, j);
        run.results.push(j);
      }
      return attempt;
    });
    persist();
    const finished = await Promise.all(group.map(async (j, i) => {
      const attempt = attempts[i];
      attempt.result = await judge(j, false, undefined, { mode: { ...mode, deadline }, board: attempt.board });
      const skipped = attempt.result.failed && attempt.result.budgetExpired;
      if (skipped) attempt.interrupted = true;
      attempt.seconds = (Date.now() - attempt.startedAt) / 1000;
      attempt.finishedSeconds = run.elapsed();
      const best = bestAttempt(j);
      j.result = best?.result;
      j.finishedSeconds = best?.finishedSeconds;
      persist();
      return !skipped;
    }));
    return finished.every(Boolean);
  };
  for (const wave of waves) for (let i = 0; i < wave.jobs.length; i += wave.parallel) {
    if (!await batch(wave.jobs.slice(i, i + wave.parallel), wave.strategy, wave.mode)) throw new Error('budget exhausted before ordinary routing finished');
  }
  for (const [strategy, alternative] of alternatives(mode, ordinary, wide)) {
    const eligible = () => competitive(jobs).filter(j => !attemptDone(j, strategy));
    let next: Job | undefined;
    while ((next = eligible()[0])) {
      const best = bestAttempt(next, false)?.settings;
      const fanout = best?.fanout === 'on' || best?.fanout === 'off' ? best.fanout : undefined;
      const settings = { ...alternative, fanoutOverride: alternative.fanoutOverride ?? fanout,
        passes: alternative.passes ?? best?.passes };
      if (!await batch([next], strategy, settings)) return;
    }
  }
}

try {
  if (intended && !v.resume) writeIntentSnapshot(out, intended, board.intent!, Object.values(inputFiles));
  const pending = work.filter(j => !placementByName.has(j.name));
  const diagnostics = new Map<string, Placement[]>();
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(workers, pending.length) }, async () => {
    while (cursor < pending.length) {
      const { name, variant, settings, seed, start, refine, profiles } = pending[cursor++];
      const t = performance.now();
      const f = await pool.place({ board, start: startFor(start, seed), seed,
        settings: plan.weighted(profiles[0]) ? { priority: 1, ...settings } : settings, pinned: pin,
        refine });
      const placement: PlacementRecord = { name, variant, ...(board.intent ? { grouping: f.grouping } : {}), seed, legal: f.legal, cost: f.cost, crossings: f.crossings, length: f.length, poses: f.poses,
        seconds: (performance.now() - t) / 1000 };
      run.placements.push(placement);
      placementByName.set(name, placement);
      if (!f.legal) {
        if (!diagnostics.has(variant)) diagnostics.set(variant, []);
        diagnostics.get(variant)!.push(f);
      }
      run.save('placements');
    }
  }));

  const existingScreen = new Map(run.screened.map(j => [j.name, j]));
  const job = (f: PlacementRecord): Job => existingScreen.get(f.name) ?? {
    name: f.name, board: f.name + '-placed.kicad_pcb', seed: f.seed, variant: f.variant, bands: f.length, crossings: f.crossings,
  };
  const full = [...baseline];
  const seenPoses = new Set<string>();
  const poseKey = (f: PlacementRecord) => JSON.stringify(f.poses.map(({ x, y, rot }) => [x, y, (rot % 360 + 360) % 360]));
  const remember = (jobs: Job[]) => {
    if (plan.enabled) for (const j of jobs) seenPoses.add(poseKey(placementByName.get(j.name)!));
  };
  const interleave = <T,>(orders: T[][]) => [...new Set(orders[0].flatMap((_, i) => orders.map(order => order[i])))];
  let remainingAudit = audit, audited = 0, falseRejections = 0;
  if (useShortlist) run.stage('screening');
  // Routing moves no parts, so a layout that misses a required distance can never be verified.
  const missed = new Map(run.placements.map(p => [p.name, missedRequired(board, p.poses)]));
  for (const { variant, profiles } of plan.variants) {
    let found = run.placements.filter(p => p.variant === variant && p.legal)
      .sort((a, b) => missed.get(a.name)! - missed.get(b.name)! || a.cost - b.cost || a.seed - b.seed);
    console.log(variant + ': ' + found.length + ' of ' + tries + ' layouts are legal');
    if (!found.length && diagnostics.has(variant)) console.error(formatDiagnosis(board, aggregateDiagnostics(diagnostics.get(variant)!)));
    if (plan.enabled) {
      const withinVariant = new Set(seenPoses);
      found = found.filter(f => {
        const key = poseKey(f);
        if (withinVariant.has(key)) return false;
        withinVariant.add(key);
        return true;
      });
    }
    if (!useShortlist) {
      const ranked = plan.enabled ? interleave(profiles.map(name => {
        const prefer = placementPreference(name), short = (f: PlacementRecord) => missed.get(f.name)!;
        return prefer ? [...found].sort((a, b) => short(a) - short(b) || prefer(measures(a), measures(b))) : found;
      })) : found;
      const chosen = ranked.slice(0, keep).map(job);
      full.push(...chosen);
      remember(chosen);
      continue;
    }
    const threads = Math.min(workers, found.length);
    if (rough && threads && found.some(f => f.roughRank === undefined)) {
      const measured = await roughRank(board, found.map(f => f.poses), threads, rough);
      for (const f of found) { f.roughRank = null; f.roughScore = null; }
      measured?.forEach(({ index, score, overlaps }, i) => Object.assign(found[index], { roughRank: i + 1, roughScore: score, roughOverlaps: overlaps }));
      run.save('placements');
    }
    const ranking = found.map((f, index) => ({ index, score: f.roughScore, rank: f.roughRank, overlaps: f.roughOverlaps }));
    const estimates = ranking.every(e => typeof e.score === 'number') && ranking.length
      ? ranking.map(({ index, score, rank, overlaps }) => ({ index, score: score!, rank: rank!, overlaps }))
        .sort((a, b) => missed.get(found[a.index].name)! - missed.get(found[b.index].name)! || a.rank - b.rank)
      : null;
    const layouts = found.map(job);
    estimates?.forEach(({ index, score }, i) => Object.assign(layouts[index], { roughRank: i + 1, roughScore: score }));
    const ranked = distinctLayouts(board, found, estimates);
    const picks = (mode: typeof strategy) => shortlist(board, found, estimates, ranked, most, mode, weights);
    if (sample !== undefined) {
      if (found.length && !estimates) throw new Error('shortlist comparison needs rough estimates');
      const union = new Set<number>();
      for (const mode of ['rough', 'diverse'] as const) {
        for (const { index, criterion } of picks(mode)) {
          union.add(index);
          (layouts[index].compared ??= {})[mode] = criterion;
        }
      }
      const discarded = ranked.filter(i => !union.has(i)), count = Math.min(sample, discarded.length);
      for (let j = 0; j < count; j++) {
        const i = discarded[Math.floor(j * discarded.length / count)];
        union.add(i);
        layouts[i].compared = { discarded: true };
      }
      const chosen = [...union].map(i => layouts[i]);
      full.push(...chosen);
      remember(chosen);
      continue;
    }
    const first = picks(strategy).map(({ index, criterion }) => Object.assign(layouts[index], { shortlist: criterion }));
    const firstSet = new Set<Job>(first);
    const tail = ranked.map(i => layouts[i]).filter(j => !firstSet.has(j));
    const screened = await screen([...first, ...tail.map(j => Object.assign(j, { shortlist: estimates ? 'rough score' as const : 'placement cost' as const }))], most, remainingAudit,
      (j, preflight) => judge(j, true, preflight), saveScreen,
      n => console.log(variant + ': all candidates rejected by preflight; routing the ' + n + ' with the fewest faults'));
    remainingAudit -= screened.audited;
    audited += screened.audited;
    falseRejections += screened.falseRejections;
    let routed = screened.routed.filter(j => !j.fast?.failed);
    if (plan.enabled) {
      const rows = routed.flatMap(j => j.fast && !j.fast.failed ? [{ j, name: j.name, result: j.fast,
        poses: placementByName.get(j.name)!.poses, measures: measures(placementByName.get(j.name)!) }] : []);
      routed = interleave(profiles.map(name => rankProfile(name, rows, plan.weighted(name))))
        .sort((a, b) => compareRouteRequirements(a.result, b.result)).map(({ j }) => j);
    }
    const chosen = routed.slice(0, keep);
    full.push(...chosen);
    remember(layouts.filter(j => j.fast || j.rejection));
  }
  if (audit) console.log('Audited ' + audited + ' preflight rejects; ' + falseRejections + ' fault-free');
  run.stage('full');
  const completed = new Set(run.results.map(j => j.name));
  if (v.adaptive) await adaptive(full);
  else await Promise.all(full.filter(j => !completed.has(j.name)).map(async j => {
    j.result = await judge(j, false);
    j.finishedSeconds = run.elapsed();
    run.results.push(j);
    run.results.sort(byFull);
    run.save('results');
  }));
  if (sample !== undefined) {
    const compared = (rows: Job[]) => {
      const groups = ['rough', 'diverse', 'discarded'] as const;
      const selected = groups.map(group => rows.filter(j => j.compared?.[group]).sort(byFull));
      const [a, b] = selected.map(jobs => jobs[0]?.result);
      const order = a && b && (!a.failed || !b.failed) ? compareRoutes(a, b) : null;
      return { better: order === null ? null : order < 0 ? 'rough' : order > 0 ? 'diverse' : 'tie',
        ...Object.fromEntries(groups.map((group, i) => [group, { attempted: selected[i].length,
          successful: selected[i].filter(j => !j.result?.failed).length,
          winner: selected[i][0]?.name ?? null, criterion: selected[i][0]?.compared?.[group] ?? null,
          result: selected[i][0]?.result ?? null }])) };
    };
    const summary = { ...compared(run.results), variants: Object.fromEntries(variants.map(([variant]) =>
      [variant, compared(run.results.filter(j => j.variant === variant))])) };
    run.protect(run.path('shortlist-comparison.json'));
    writeJson(run.path('shortlist-comparison.json'), summary);
    console.log('Shortlist comparison: ' + (summary.better ?? 'no comparable full routes'));
  }
  for (const j of run.results) {
    const r = j.result!;
    console.log(j.name.padEnd(22) + (r.failed ? ' failed: ' + r.error :
      ' score ' + r.score + ', ' + describeFaults(r) + ', ' + r.vias + ' vias' + (r.cached ? ' (cache)' : '')));
  }

  const selectedRoutes = new Map<string, Job['result']>();
  async function exportLayout(j: Job, folder: string, routed: string, profile?: string) {
    for (const file of ['board.kicad_pcb', 'board.kicad_pro', 'board.kicad_dru', 'drc.json', 'poses.json', 'result.json', 'preview.svg']) {
      run.protect(run.path(folder + '/' + file));
    }
    if (!j.result || j.result.failed || !j.result.boardSha256) throw new Error('The selected route has no saved board digest.');
    const dest = saveBest(out, routed, run.path(j.name + '.json'), [], folder, j.result.boardSha256);
    writeJson(run.path(folder + '/result.json'), { name: j.name, ...(profile ? { profile } : {}), complete: isFaultFree(j.result!), ...j.result });
    selectedRoutes.set(j.name, j.result);
    if (folder === 'best') {
      if (j.attempts || !existsSync(run.path('best/preview.svg'))) await preview(run.path('best/preview.svg'), ['Human', input], ['Best', dest]);
      run.setPreview();
      console.log((isFaultFree(j.result!) ? 'best: ' : 'best incomplete: ') + dest);
      const { poses } = placementByName.get(j.name)!;
      for (const line of wishReport(board, compiled, poses)) console.log(line);
      if (intended) printRoutedIntent(routedIntentReport(board, poses, j.result));
    }
  }

  if (plan.enabled) {
    const human = run.results.find(j => j.name === 'human')!;
    const original = (human.attempts?.filter(a => !a.interrupted).map(a => a.result) ?? [human.result])
      .flatMap(r => r && !r.failed && !r.rejected ? [r] : [])
      .sort((a, b) => compareRouteRequirements(a, b) || a.score - b.score)[0];
    const candidates = run.results.flatMap(j => {
      if (!j.variant) return [];
      const f = placementByName.get(j.name)!;
      const attempts = j.attempts?.filter(a => !a.interrupted).map(a => ({ result: a.result, board: run.path(a.board) })) ??
        [{ result: j.result, board: targetFor(j, false) }];
      return attempts.flatMap(({ result, board }) => result && !result.failed && !result.rejected ?
        [{ j, name: j.name, result, board, poses: f.poses, measures: measures(f) }] : []);
    });
    const selection = selectLayouts(board, candidates, plan, original);
    const rows: LayoutRow[] = [];
    let primary: Job | null = null;
    for (const [i, { profile, row }] of selection.layouts.entries()) {
      const folder = i ? 'alternative-' + (i + 1) : 'best';
      const j = { ...row.j, result: row.result };
      if (i === 0) primary = j;
      await exportLayout(j, folder, row.board, profile);
      rows.push({ label: profile + ' / ' + row.name, file: folder + '/board.kicad_pcb', ...row.measures,
        track: row.result.track_mm, vias: row.result.vias, critical: weights?.size ? row.result.critical : undefined });
    }
    const notes = rows.length < plan.count ? [`${rows.length} of ${plan.count} distinct layouts found.`] : [];
    if (selection.unavailable.includes('preserve')) notes.push(original ? 'Preserve found no eligible improvement.' : 'Preserve needs a successful route of the original placement.');
    const table = tradeoffTable(rows);
    if (rows.length) {
      const lines = [table.headers, ...table.cells].map(line => line.map(String));
      const widths = table.headers.map((_, i) => Math.max(...lines.map(line => line[i].length)));
      for (const line of lines) console.log(line.map((value, i) => value.padEnd(widths[i])).join('  ').trimEnd());
    }
    for (const note of notes) console.log(note);
    run.setLayouts({ rows, notes }, primary);
  } else {
    const best = winner(run.results);
    if (best) {
      const attempt = bestAttempt(best);
      await exportLayout(best, 'best', attempt ? run.path(attempt.board) : targetFor(best, false));
    }
  }
  if (intended) {
    run.setIntent(run.results.map(j => ({ name: j.name, ...routedIntentReport(board,
      j.name === 'human' ? board.starts.human : placementByName.get(j.name)?.poses, selectedRoutes.get(j.name) ?? j.result) })));
    if (!selectedRoutes.size) console.log('Intent unverified (no selected route)');
  }
  console.log('Report: ' + run.path('report.html'));
  if (run.results.every(j => j.result!.failed)) throw new Error('all full routes failed');
  run.finish('completed');
  if (falseRejections) process.exitCode = 1;
} catch (error) {
  run.finish('failed', error);
  throw error;
}
