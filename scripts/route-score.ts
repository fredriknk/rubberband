// Place candidates, route the shortlist, and rank by the routed result.
import { existsSync, renameSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { aggregateDiagnostics, formatDiagnosis } from '../src/engine/diagnosis.ts';
import { score } from '../src/engine/geometry.ts';
import { loadBoard, wishReport } from './board.ts';
import { criticalWeights, withCriticalScore } from './critical.ts';
import { describeFaults, isFaultFree } from './ranking.ts';
import { CORES, Pool, simSettings } from './pool.ts';
import type { Placement } from './pool.ts';
import { scramble } from './scramble.ts';
import { findRoughRouter, rank as roughRank, shortlist } from './rough.ts';
import { boardInputs, constraintsFile, createRouting, preview, routingFlags, saveBest, sidecar, writeJson } from './routing.ts';
import { byFast, byFull, openRun, runDirectory, screen, winner } from './runs.ts';
import type { Job, PlacementRecord } from './runs.ts';

const { values: v, positionals: [json, pcb, directory, extra] } = parseArgs({ allowPositionals: true, options: {
  start: { type: 'string', default: 'human' }, tries: { type: 'string', default: '8' }, keep: { type: 'string', default: '3' },
  gaps: { type: 'string', default: '0,0.3,0.6' }, variant: { type: 'string', multiple: true, default: [] }, pin: { type: 'string', default: '' },
  jobs: { type: 'string', default: String(CORES) }, screen: { type: 'boolean', default: false }, most: { type: 'string' },
  compare: { type: 'string', multiple: true, default: [] }, critical: { type: 'boolean' }, weight: { type: 'string', multiple: true, default: [] },
  resume: { type: 'boolean' }, 'audit-rejects': { type: 'string', default: '0' }, ...routingFlags,
} });
if (!json || !pcb || extra || (v.resume && !directory)) {
  throw new Error('usage: route-score.ts BOARD.json BOARD.kicad_pcb [OUTDIR] [options]; --resume requires OUTDIR');
}
const number = (key: 'jobs' | 'tries' | 'keep' | 'audit-rejects' | 'most', value = v[key], min = 1) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new Error('--' + key + ' must be an integer >= ' + min);
  return n;
};
const workers = number('jobs'), tries = number('tries'), keep = number('keep'), audit = number('audit-rejects', undefined, 0);
if (audit && !v.screen) throw new Error('--audit-rejects requires --screen');
const pool = new Pool(workers), applyPool = new Pool(1);
const rough = v.screen ? findRoughRouter() : null;
const most = number('most', v.most ?? (rough ? '12' : '40'));
const input = resolve(pcb), prefixes = v.pin.split(',').filter(Boolean);
const { board, pinned: pin, compiled } = loadBoard(json, constraintsFile(input, v), prefixes);
const weights = criticalWeights(board, v.critical, v.weight);
if (v.start !== 'random' && !board.starts[v.start]) {
  const n = /^scramble(\d+)$/.exec(v.start)?.[1];
  if (!n) throw new Error('unknown start "' + v.start + '"');
  board.starts[v.start] = scramble(board, +n);
}
const startFor = (seed: number) => (v.start === 'random' ? scramble(board, seed) : board.starts[v.start])
  .map((p, i) => pin[i] ? board.starts.human[i] : p);

const variants = v.variant.length ? v.variant.map(s => {
  const [name, list = ''] = s.split(':');
  return [name, simSettings(list)] as const;
}) : v.gaps.split(',').map(g => ['gap' + g, simSettings('gap=' + g)] as const);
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
const work = variants.flatMap(([variant, settings]) => Array.from({ length: tries }, (_, i) =>
  ({ name: variant + '-seed' + (i + 1), variant, settings, seed: i + 1 })));
const names = [...baseline, ...work].map(j => j.name.toLowerCase());
if (new Set(names).size !== names.length || names.some(n => !/^[\w.-]+$/.test(n))) throw new Error('layout names must be unique and filename-safe');

const out = resolve(directory ?? runDirectory(input));
const routing = createRouting(out, input, v, { rough, record: true });
const addBoard = (label: string, file: string) => boardInputs(file).map((f, n) => [label + (n ? ':' + f.slice(f.lastIndexOf('.')) : ''), f]);
const inputFiles = { board: input, placement: resolve(json),
  ...Object.fromEntries([...sources].flatMap(([name, f]) => addBoard('baseline:' + name, f))),
  ...Object.fromEntries(routing.inputs.map((file, i) => ['routing:' + i, file])),
};
const fastMode = { fast: true, threads: 1, timeout: 300, preflight: 'reject' } as const;
const fullMode = { threads: Math.min(4, workers), timeout: 600 };
const settings = {
  start: v.start, tries, keep, most, variants, pin: prefixes, jobs: workers, screen: v.screen, auditRejects: audit,
  compare: [...sources.keys()].slice(1), weights: weights ? Object.fromEntries(weights) : null,
  fast: routing.parameters(fastMode), full: routing.parameters(fullMode),
};
const pathOptions = new Set(['reference', 'rules', 'constraints', 'cache']);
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
  tools: { ...routing.tools, routingScripts: routing.scripts }, constraints: routing.constraints });

const boardFile = (j: Job) => sources.get(j.name) ?? run.path(j.board);
const targetFor = (j: Job, fast: boolean) => run.path(j.name + (fast ? '-fast' : '-routed') + '.kicad_pcb');
const placementByName = new Map(run.placements.map(p => [p.name, p]));
const prepared = new Set([...run.screened, ...run.results].filter(j => !sources.has(j.name)).map(j => j.name));
const saveScreen = (j: Job) => {
  if (!run.screened.includes(j)) run.screened.push(j);
  run.screened.sort(byFast);
  run.save('screened');
};
async function judge(j: Job, fast: boolean, preflight?: 'reject' | 'report') {
  const mode = fast ? { ...fastMode, preflight } : fullMode;
  const p = routing.parameters(mode);
  const cores = Math.min(workers, Math.max(1, Math.ceil(p.threads / 2) * (p.fanout === 'both' ? 2 : 1)));
  return pool.run(async () => {
    const placed = boardFile(j), target = targetFor(j, fast);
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
    for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru', '.drc.json']) run.protect(sidecar(target, ext));
    const start = performance.now();
    const result = await routing.route(placed, target, { ...mode, placed: !!j.variant });
    const used = result.cached ? 0 : (performance.now() - start) / 1000 * cores;
    if (fast) j.fastCpuSeconds = (j.fastCpuSeconds ?? 0) + used;
    else j.fullCpuSeconds = used;
    return result.failed ? result : withCriticalScore(result, weights);
  }, cores);
}

try {
  const pending = work.filter(j => !placementByName.has(j.name));
  const diagnostics = new Map<string, Placement[]>();
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(workers, pending.length) }, async () => {
    while (cursor < pending.length) {
      const { name, variant, settings, seed } = pending[cursor++];
      const t = performance.now();
      const f = await pool.place({ board, start: startFor(seed), seed, settings: weights ? { priority: 1, ...settings } : settings, pinned: pin });
      const placement = { name, variant, seed, legal: f.legal, cost: f.cost, crossings: f.crossings, length: f.length, poses: f.poses,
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
  let remainingAudit = audit, audited = 0, falseRejections = 0;
  if (v.screen) run.stage('screening');
  for (const [variant] of variants) {
    const found = run.placements.filter(p => p.variant === variant && p.legal).sort((a, b) => a.cost - b.cost || a.seed - b.seed);
    console.log(variant + ': ' + found.length + ' of ' + tries + ' layouts are legal');
    if (!found.length && diagnostics.has(variant)) console.error(formatDiagnosis(board, aggregateDiagnostics(diagnostics.get(variant)!)));
    if (!v.screen) { full.push(...found.slice(0, keep).map(job)); continue; }
    const threads = Math.min(workers, found.length);
    if (rough && threads && found.some(f => f.roughRank === undefined)) {
      const measured = await roughRank(board, found.map(f => f.poses), threads, rough);
      for (const f of found) { f.roughRank = null; f.roughScore = null; }
      measured?.forEach(({ index, score }, i) => Object.assign(found[index], { roughRank: i + 1, roughScore: score }));
      run.save('placements');
    }
    const ranking = found.map((f, index) => ({ index, score: f.roughScore, rank: f.roughRank }));
    const estimates = ranking.every(e => typeof e.score === 'number') && ranking.length
      ? ranking.map(({ index, score, rank }) => ({ index, score: score!, rank: rank! })).sort((a, b) => a.rank - b.rank)
      : null;
    const layouts = found.map(job);
    estimates?.forEach(({ index, score }, i) => Object.assign(layouts[index], { roughRank: i + 1, roughScore: score }));
    const first = estimates ? shortlist(layouts, estimates, most).map(x => x.layout) : layouts.slice(0, most);
    const firstSet = new Set(first);
    const tail = estimates ? estimates.map(e => layouts[e.index]) : layouts;
    const screened = await screen([...first, ...tail.filter(j => !firstSet.has(j))], most, remainingAudit,
      (j, preflight) => judge(j, true, preflight), saveScreen,
      n => console.log(variant + ': all candidates rejected by preflight; routing the ' + n + ' with the fewest faults'));
    remainingAudit -= screened.audited;
    audited += screened.audited;
    falseRejections += screened.falseRejections;
    full.push(...screened.routed.filter(j => !j.fast?.failed).slice(0, keep));
  }
  if (audit) console.log('Audited ' + audited + ' preflight rejects; ' + falseRejections + ' fault-free');
  run.stage('full');
  const completed = new Set(run.results.map(j => j.name));
  await Promise.all(full.filter(j => !completed.has(j.name)).map(async j => {
    j.result = await judge(j, false);
    j.finishedSeconds = run.elapsed();
    run.results.push(j);
    run.results.sort(byFull);
    run.save('results');
  }));
  for (const j of run.results) {
    const r = j.result!;
    console.log(j.name.padEnd(22) + (r.failed ? ' failed: ' + r.error :
      ' score ' + r.score + ', ' + describeFaults(r) + ', ' + r.vias + ' vias' + (r.cached ? ' (cache)' : '')));
  }

  const best = winner(run.results);
  if (best) {
    for (const file of ['board.kicad_pcb', 'board.kicad_pro', 'board.kicad_dru', 'drc.json', 'poses.json', 'result.json', 'preview.svg']) {
      run.protect(run.path('best/' + file));
    }
    const dest = saveBest(out, targetFor(best, false), run.path(best.name + '.json'));
    writeJson(run.path('best/result.json'), { name: best.name, complete: isFaultFree(best.result!), ...best.result });
    if (!existsSync(run.path('best/preview.svg'))) await preview(run.path('best/preview.svg'), ['Human', input], ['Best', dest]);
    run.setPreview();
    console.log((isFaultFree(best.result!) ? 'best: ' : 'best incomplete: ') + dest);
    const poses = placementByName.get(best.name)?.poses;
    if (poses) for (const line of wishReport(board, compiled, poses)) console.log(line);
  }
  console.log('Report: ' + run.path('report.html'));
  if (run.results.every(j => j.result!.failed)) throw new Error('all full routes failed');
  run.finish('completed');
  if (falseRejections) process.exitCode = 1;
} catch (error) {
  run.finish('failed', error);
  throw error;
}
