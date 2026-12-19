import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join } from 'node:path';
import { resolveCapacitorPins } from '../src/engine/roles.ts';
import { boardArea } from '../src/engine/shrink.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import { compareRoutes, faults, isFaultFree } from './ranking.ts';
import { atomicWrite, digest, hash, protectInput, readJson, routeBoardMatches, safeError, writeJson } from './routing.ts';
import type { RoutingResult } from './routing.ts';
import type { Placement } from './pool.ts';
import { verificationLine, widthRoutingLine } from './routed-intent.ts';
import type { routedIntentReport } from './routed-intent.ts';
import type { intentMetadata } from './board.ts';
import type { Criterion } from './rough.ts';
import type { RouteAttempt } from './adaptive.ts';
import { bestAttempt } from './adaptive.ts';
import { tradeoffTable } from './profiles.ts';
import type { LayoutRow } from './profiles.ts';

export interface PlacementRecord {
  name: string;
  variant: string;
  seed: number;
  legal: boolean;
  cost: number;
  length: number;
  crossings: number;
  poses: Pose[];
  /** Recorded with --intent: which grouping forces ran, and fallbacks without them. */
  grouping?: Placement['grouping'];
  seconds: number;
  roughScore?: number | null;
  roughRank?: number | null;
  roughOverlaps?: number;
}
export interface Job {
  name: string;
  board: string;
  seed?: number;
  variant?: string;
  bands?: number;
  crossings?: number;
  roughScore?: number;
  roughRank?: number;
  shortlist?: Criterion;
  compared?: { rough?: Criterion; diverse?: Criterion; discarded?: true };
  fast?: RoutingResult;
  rejection?: RoutingResult;
  override?: 'fallback' | 'audit';
  audited?: boolean;
  result?: RoutingResult;
  finishedSeconds?: number;
  fastCpuSeconds?: number;
  fullCpuSeconds?: number;
  attempts?: RouteAttempt[];
}

export const routedBoardName = (job: Job, fast: boolean) => job.name + (fast ? '-fast' : '-routed') + '.kicad_pcb';

type Stage = 'placement' | 'screening' | 'full';
type Status = 'running' | 'completed' | 'interrupted' | 'failed';
type Input = { file: string; sha256: string };
export interface Manifest {
  status: Status;
  stage: Stage;
  command: string;
  arguments: string[];
  board: string;
  inputs: Record<string, Input>;
  tools: unknown;
  git: { commit: string | null; dirty: boolean | null };
  start: string;
  end: string | null;
  elapsedSeconds: number;
  hostCores: number;
  settingsHash: string;
  intent?: ReturnType<typeof intentMetadata> & { placementAttempts?: { name: string; grouping: NonNullable<Placement['grouping']> }[];
    widthRouting?: { name: string; width: NonNullable<IntentLayout['widthRouting']> }[] };
  error?: string;
}

export function runDirectory(board: string) {
  const prefix = new Date().toISOString().slice(0, 10) + '-' + basename(board, '.kicad_pcb').replace(/[^\w.-]/g, '_');
  for (let n = 1; ; n++) {
    const out = join('runs', prefix + '-' + String(n).padStart(3, '0'));
    try { mkdirSync('runs', { recursive: true }); mkdirSync(out); return out; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), n = sorted.length;
  return n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null;
};
const rate = (n: number, total: number) => total ? n / total : null;
const extent = ({ x0, x1, y0, y1 }: Board['parts'][number]['body']) => (x1 - x0) * (y1 - y0);

export const byFast = (a: Job, b: Job) => compareRoutes((a.fast ?? a.rejection)!, (b.fast ?? b.rejection)!) || a.name.localeCompare(b.name);
export const byFull = (a: Job, b: Job) => compareRoutes(a.result!, b.result!) || a.name.localeCompare(b.name);
export const winner = (jobs: Job[]) => jobs.filter(j => j.variant !== undefined && j.result && !j.result.failed).sort(byFull)[0];

export function metrics(board: Board, placements: PlacementRecord[], screened: Job[], results: Job[], hasConstraints = true,
  bestLayout: Job | null = winner(results) ?? null) {
  const routed = results.filter(j => j.result);
  const generated = routed.filter(j => j.variant !== undefined);
  const scored = generated.flatMap(j => j.result && !j.result.failed ? [j.result] : []);
  const references = routed.filter(j => j.variant === undefined).map(j => {
    const r = j.result!, { hard, violations, unrouted } = faults(r);
    return j.name + (r.failed ? ' (failed: ' + r.error + ')' :
      ` (score ${r.score}, ${hard} hard, ${violations} violations, ${unrouted} open, ${isFaultFree(r) ? 'fault-free' : 'faults present'})`);
  });
  const attempts = [
    ...screened.filter(j => j.variant !== undefined).map(j => j.fast),
    ...results.filter(j => j.variant !== undefined).flatMap(j => j.attempts?.length
      ? j.attempts.filter(a => !a.interrupted).map(a => a.result) : [j.result]),
  ];
  const failed = attempts.filter(r => r?.failed && !r.rejected && !r.budgetExpired);
  const best = bestLayout, bestRoute = best?.result;
  const clean = generated.filter(j => isFaultFree(j.result!));
  const cleanTimes = clean.flatMap(j => j.attempts?.length
    ? j.attempts.flatMap(a => !a.interrupted && a.result && isFaultFree(a.result) && a.finishedSeconds !== undefined ? [a.finishedSeconds] : [])
    : j.finishedSeconds === undefined ? [] : [j.finishedSeconds]);
  const quickWinner = screened.filter(j => j.fast && !j.fast.failed && j.override !== 'audit').sort(byFast)[0];
  const comparisonWinner = (mode: 'rough' | 'diverse') =>
    routed.filter(j => j.compared?.[mode] && !j.result?.failed).sort(byFull)[0]?.compared?.[mode] ?? null;
  const human = routed.find(j => j.name === 'human')?.result;
  const bestPoses = placements.find(p => p.name === best?.name)?.poses;
  const capacitors = bestPoses && resolveCapacitorPins(board, bestPoses);
  const pairs = capacitors?.capacitors.filter(p => p.distance !== null).sort((a, b) => a.distance - b.distance) ?? [];
  const worst = pairs.at(-1);
  const padName = ({ part, pad }: { part: number; pad: number }) => board.parts[part].ref + '.' + board.parts[part].pads[pad].num;
  const rejected = screened.filter(j => j.rejection);
  const audited = rejected.filter(j => j.audited && j.fast);
  const quickMedian = median(screened.flatMap(j => j.fast?.seconds !== undefined ? [j.fast.seconds] : []));
  const cpuSeconds = placements.reduce((sum, p) => sum + p.seconds, 0) +
    screened.reduce((sum, j) => sum + (j.fastCpuSeconds ?? 0), 0) + routed.reduce((sum, j) => sum + (j.fullCpuSeconds ?? 0), 0);
  const area = boardArea(board);
  const utilization = (side: 'F' | 'B') => area > 0 ? board.parts.reduce((sum, part) =>
    sum + (part.side === side ? extent(part.body) : (part.through ?? []).reduce((total, box) => total + extent(box), 0)), 0) / area : null;
  return {
    legalPlacementRate: rate(placements.filter(p => p.legal).length, placements.length),
    faultFreeFullRoutingRate: rate(clean.length, generated.length),
    timeToFirstFaultFreeSeconds: cleanTimes.length ? Math.min(...cleanTimes) : null,
    bestScore: bestRoute && !bestRoute.failed ? bestRoute.score : null,
    medianScore: median(scored.map(r => r.score)),
    referenceRoutes: references.join('; ') || null,
    failedRouteAttempts: failed.length,
    timedOutRouteAttempts: failed.filter(r => r?.failed && (r.exit === 'timeout' || /^timeout\b|\btimed out\b/im.test(r.error))).length,
    criticalNetLengthMm: bestRoute && !bestRoute.failed ? bestRoute.critical ?? null : null,
    criticalNetVias: bestRoute && !bestRoute.failed && bestRoute.critical !== undefined
      ? Object.entries(bestRoute.net_vias ?? {}).reduce((total, [net, n]) => total + (board.weights && Object.hasOwn(board.weights, net) ? n : 0), 0) : null,
    criticalScore: bestRoute && !bestRoute.failed ? bestRoute.critical_score ?? null : null,
    capacitorPadDistanceMm: pairs.length ? pairs.reduce((sum, p) => sum + p.distance, 0) / pairs.length : null,
    capacitorPadDistanceMedianMm: median(pairs.map(p => p.distance)),
    capacitorPadDistanceP95Mm: pairs[Math.ceil(pairs.length * 0.95) - 1]?.distance ?? null,
    capacitorPadDistanceMaxMm: worst?.distance ?? null,
    eligibleCapacitors: capacitors?.eligible ?? null,
    assignedCapacitors: capacitors?.assigned ?? null,
    unresolvedCapacitors: capacitors?.unresolved ?? null,
    worstCapacitorPair: worst ? padName(worst) + ' to ' + padName(worst.target) : null,
    constraintViolations: hasConstraints && bestRoute && !bestRoute.failed ? bestRoute.constraints?.length ?? null : null,
    roughRankOfQuickWinner: quickWinner?.roughRank ?? null,
    roughRankOfFullWinner: best?.roughRank ?? null,
    shortlistOfQuickWinner: quickWinner?.shortlist ?? null,
    shortlistOfFullWinner: best?.shortlist ?? null,
    roughComparisonWinnerCriterion: comparisonWinner('rough'),
    diverseComparisonWinnerCriterion: comparisonWinner('diverse'),
    utilizationFront: utilization('F'),
    utilizationBack: utilization('B'),
    improvementPerCpuMinute: cpuSeconds > 0 && human && bestRoute && isFaultFree(human) && isFaultFree(bestRoute) &&
      !human.failed && !bestRoute.failed ? (human.score - bestRoute.score) / (cpuSeconds / 60) : null,
    rejectedCount: screened.length ? rejected.length : null,
    estimatedRoutingSecondsSaved: screened.length ? (quickMedian === null ? null : rejected.length * quickMedian) : null,
    auditedRejects: audited.length || null,
    falseRejections: audited.length ? audited.filter(j => isFaultFree(j.fast!)).length : null,
    cacheHits: screened.length || routed.length ? [...screened.map(j => j.fast),
      ...routed.flatMap(j => j.attempts ? j.attempts.map(a => a.result) : [j.result])].filter(r => r?.cached).length : null,
    allocatedCpuMinutes: cpuSeconds > 0 ? cpuSeconds / 60 : null,
  };
}

const escape = (value: unknown) => String(value ?? '—').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

interface LayoutReport { rows: LayoutRow[]; notes: string[] }

type IntentLayout = { name: string } & ReturnType<typeof routedIntentReport>;
function intentSection(layouts: IntentLayout[], best?: string) {
  const details = (r: { status: string; measuredMm?: number; targetMm?: number } | null) => r &&
    [r.status, r.measuredMm === undefined ? '' : r.measuredMm.toFixed(2) + ' mm', r.targetMm === undefined ? '' : 'target ' + r.targetMm + ' mm'].filter(Boolean).join(' · ');
  const anchor = (name: string, claim: string) => name + ':' + claim;
  const chosen = layouts.find(l => l.name === best);
  return '<section><h2>Design intent</h2><p>' + escape(chosen ? verificationLine(chosen) : 'Intent unverified (no selected route)') + '</p>' +
    layouts.map(l => '<details' + (l === chosen ? ' open' : '') + '><summary>' + escape(l.name + ' · ' + verificationLine(l)) +
      '</summary>' + (l.widthRouting ? '<p>' + escape(widthRoutingLine(l.widthRouting)) + '</p>' : '') +
      '<table><thead><tr>' + ['Claim', 'Affected parts or nets', 'Priority', 'Placement estimate', 'Routed measurement', 'Final status', 'Reason']
        .map(s => '<th>' + s + '</th>').join('') + '</tr></thead><tbody>' +
      l.rows.map(r => '<tr id="' + escape(anchor(l.name, r.claim)) + '"><td><a href="#' + encodeURIComponent(anchor(l.name, r.claim)) + '">' + escape(r.claim) +
        '</a></td>' + [r.objects.join(', ') || r.what, r.priority, details(r.placement), details(r.routed), r.status]
          .map(value => '<td>' + escape(value) + '</td>').join('') +
        '<td>' + escape(r.reason) + (r.routed?.details?.length ? '<details><summary>Measurement details</summary><pre>' +
          escape(JSON.stringify(r.routed.details, null, 2)) + '</pre></details>' : '') + '</td></tr>').join('') + '</tbody></table></details>').join('') +
    '</section>';
}

function reportHtml(manifest: Manifest, data: ReturnType<typeof metrics>, screened: Job[], results: Job[], svg?: string, layouts?: LayoutReport, intent?: string) {
  const rows = [...results.flatMap(j => [
      [j, 'Full', j.result] as const,
      ...(j.attempts ?? []).map(a => [j, a.strategy, a.result, a] as const),
    ]),
    ...screened.flatMap(j => [
      ...(j.rejection ? [[j, 'Preflight', j.rejection] as const] : []),
      ...(j.fast ? [[j, j.override ?? 'Quick', j.fast] as const] : []),
    ])];
  const body = rows.map(([j, stage, r, attempt]) => {
    const reason = r?.failed ? r.error + (r.exit === undefined ? '' : ' (exit ' + r.exit + ')') + (r.preflight ? ' (' + r.preflight.faults + ' placement faults, ' + (r.preflight.constraints?.length ?? 0) + ' constraint violations)' : '') : r?.cached ? 'Cache hit' : '';
    const selection = j.compared ? Object.entries(j.compared).map(([mode, criterion]) => criterion === true ? mode : mode + ' / ' + criterion).join(', ') : j.shortlist;
    const settings = attempt && [attempt.settings.fanout, attempt.settings.passes + ' passes',
      attempt.seconds === undefined ? 'running' : attempt.seconds.toFixed(1) + ' s'].join(', ');
    return '<tr>' + [j.name, stage, selection, r?.failed ? null : r?.score, r?.hard, r?.unrouted, r?.violations, [reason, settings].filter(Boolean).join(' · ')]
      .map(value => '<td>' + escape(value) + '</td>').join('') + '</tr>';
  }).join('');
  const tradeoffs = layouts && tradeoffTable(layouts.rows);
  const layoutSection = layouts && '<section><h2>Selected layouts</h2>' + layouts.notes.map(note => '<p>' + escape(note) + '</p>').join('') +
    (tradeoffs?.headers.length ? '<table><thead><tr>' + tradeoffs.headers.map(header => '<th>' + escape(header) + '</th>').join('') +
      '</tr></thead><tbody>' + tradeoffs.cells.map(([label, ...cells], i) => '<tr><td><a href="' + escape(layouts.rows[i].file) + '">' +
        escape(label) + '</a></td>' + cells.map(cell => '<td>' + escape(cell) + '</td>').join('') + '</tr>').join('') + '</tbody></table>' : '') + '</section>';
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Rubberband run</title>' +
    '<style>:root{color-scheme:light dark}body{font:15px system-ui;max-width:76rem;margin:2rem auto;padding:0 1rem}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(12rem,1fr));gap:1rem}dd{margin:0;font-weight:600}figure{margin:1rem 0}img{width:100%;max-height:40rem;object-fit:contain}table{border-collapse:collapse;width:100%;text-align:left}th,td{padding:.45rem;border-bottom:1px solid GrayText}button{font:inherit;cursor:pointer}section{overflow:auto}</style>' +
    '<h1>' + escape(manifest.board) + '</h1><p>' + escape(manifest.status) + ' · ' + escape(manifest.stage) + '</p>' +
    (manifest.error ? '<p>' + escape(manifest.error) + '</p>' : '') +
    '<dl>' + Object.entries(data).map(([key, value]) => '<div><dt>' + escape(key.replace(/[A-Z]/g, m => ' ' + m.toLowerCase())) +
      '</dt><dd>' + escape(typeof value !== 'number' ? value : /(?:Rate|utilization)/i.test(key) ? (value * 100).toFixed(1) + '%' : Number(value.toFixed(3))) + '</dd></div>').join('') + '</dl>' +
    (svg ? '<figure><img alt="Human and best PCB layouts" src="data:image/svg+xml;base64,' + svg + '"></figure>' : '') +
    (layoutSection ?? '') + (intent ?? '') +
    '<section><table><thead><tr>' + ['Layout', 'Stage', 'Shortlist', 'Score', 'Hard', 'Open', 'Violations', 'Details'].map(s => '<th><button type="button">' + s + '</button></th>').join('') +
    '</tr></thead><tbody>' + body + '</tbody></table></section>' +
    '<script>document.querySelectorAll("th button").forEach((b,i)=>b.onclick=()=>{const t=' +
    (layouts || intent ? 'b.closest("table").querySelector("tbody")' : 'document.querySelector("tbody")') +
    ',d=b.dataset.dir==="1"?-1:1;document.querySelectorAll("th").forEach(h=>h.removeAttribute("aria-sort"));b.dataset.dir=d;b.parentNode.setAttribute("aria-sort",d===1?"ascending":"descending");[...t.rows].sort((a,c)=>{const x=a.cells[i].textContent,y=c.cells[i].textContent;return d*(x!==""&&y!==""&&Number.isFinite(+x)&&Number.isFinite(+y)?x-y:x.localeCompare(y,undefined,{numeric:true}))}).forEach(r=>t.append(r))})</script></html>';
}

export function openRun(out: string, config: {
  command: string; args: string[]; board: Board; inputFiles: Record<string, string>;
  tools: unknown; settings: unknown; resume?: boolean; constraints?: string; intent?: ReturnType<typeof intentMetadata>;
}) {
  const path = (file: string) => join(out, file);
  const has = (file: string) => existsSync(path(file));
  const load = <T>(file: string, fallback: T): T => has(file) ? readJson<T>(path(file)) : fallback;
  const inputs = Object.fromEntries(Object.entries(config.inputFiles).map(([key, file]) => [key, { file: basename(file), sha256: hash(file) }]));
  const settingsHash = digest(config.settings);
  const existing = load<Manifest | null>('manifest.json', null);
  const previousEnd = existing?.end;
  const previousStatus = existing?.status;
  if (config.resume) {
    if (!existing) throw new Error('--resume requires an existing run manifest');
    const hashes = (files: Record<string, Input>) => digest(Object.entries(files).map(([key, { sha256 }]) => [key, sha256]));
    if (hashes(existing.inputs) !== hashes(inputs)) throw new Error('cannot resume: run inputs changed');
    if (existing.settingsHash !== settingsHash) throw new Error('cannot resume: run settings changed');
    if (digest(existing.tools) !== digest(config.tools)) throw new Error('cannot resume: tool versions or routing scripts changed');
  } else if (existing) throw new Error('run already exists; use --resume or a new output folder');

  const git = (...args: string[]) => {
    try { return execFileSync('git', args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { return null; }
  };
  const dirty = git('status', '--porcelain'), now = new Date().toISOString();
  const manifest: Manifest = existing ?? {
    status: 'running', stage: 'placement', command: config.command, arguments: config.args, board: inputs.board.file, inputs, tools: config.tools,
    git: { commit: git('rev-parse', 'HEAD'), dirty: dirty === null ? null : !!dirty },
    start: now, end: null, elapsedSeconds: 0, hostCores: availableParallelism(), settingsHash, ...(config.intent && { intent: config.intent }),
  };
  const placements = load<PlacementRecord[]>('placements.json', []);
  const screened = load<Job[]>('screened.json', []);
  const saved = load<Job[]>('results.json', []);
  const changed = (r: RoutingResult | undefined, file: string) =>
    r && !r.failed && !r.rejected && !routeBoardMatches(path(file), r.boardSha256);
  if (config.resume) {
    const missing: RoutingResult = { failed: true, error: 'The saved routed board is missing or has changed.' };
    for (const j of screened) if (changed(j.fast, routedBoardName(j, true))) delete j.fast;
    for (const j of saved) if (j.attempts) {
      let discarded = false;
      for (const a of j.attempts) if (changed(a.result, a.board)) {
        a.result = missing;
        a.interrupted = true;
        discarded = true;
      }
      const best = bestAttempt(j);
      j.result = best?.result ?? (discarded ? missing : j.result?.failed ? j.result : undefined);
      j.finishedSeconds = best?.finishedSeconds;
    }
  }
  const results = config.resume ? saved.filter(j => j.attempts || !changed(j.result, routedBoardName(j, false))) : saved;
  const started = performance.now(), previous = manifest.elapsedSeconds;
  let svg = has('best/preview.svg') ? readFileSync(path('best/preview.svg')).toString('base64') : undefined;
  let intent: IntentLayout[] | undefined, layouts: LayoutReport | undefined, bestLayout: Job | null | undefined;
  const elapsed = () => previous + (performance.now() - started) / 1000;
  const save = (file: 'placements' | 'screened' | 'results') => {
    const rows = { placements, screened, results }[file];
    writeJson(path(file + '.json'), rows);
  };
  const checkpoint = () => {
    manifest.elapsedSeconds = elapsed();
    if (manifest.intent) {
      manifest.intent.placementAttempts = placements.flatMap(({ name, grouping }) => grouping ? [{ name, grouping }] : []);
      const widths = results.flatMap(({ name, result }) => result?.widthRouting ? [{ name, width: result.widthRouting }] : []);
      if (widths.length) manifest.intent.widthRouting = widths;
    }
    writeJson(path('manifest.json'), manifest);
    const data = metrics(config.board, placements, screened, results, !!config.constraints, bestLayout);
    writeJson(path('metrics.json'), data);
    atomicWrite(path('report.html'), reportHtml(manifest, data, screened, results, svg, layouts,
      intent && intentSection(intent, (bestLayout === undefined ? winner(results) : bestLayout)?.name) || undefined));
  };
  const finish = (status: Status, error?: unknown) => {
    manifest.status = status;
    manifest.end = new Date().toISOString();
    manifest.error = error === undefined ? undefined : safeError(error instanceof Error ? error.message : String(error));
    checkpoint();
  };
  const interrupt = () => { finish('interrupted'); process.exit(130); };
  const protect = (file: string) => protectInput(file, Object.values(config.inputFiles));
  mkdirSync(out, { recursive: true });
  for (const file of ['manifest.json', 'settings.json', 'constraints.json', 'placements.json', 'screened.json', 'results.json', 'metrics.json', 'report.html']) protect(path(file));
  manifest.status = 'running';
  manifest.end = null;
  delete manifest.error;
  for (const file of ['placements', 'screened', 'results'] as const) save(file);
  writeJson(path('settings.json'), config.settings);
  if (config.constraints) writeJson(path('constraints.json'), readJson(config.constraints));
  checkpoint();
  process.once('SIGINT', interrupt).once('SIGTERM', interrupt);
  return {
    manifest, placements, screened, results, elapsed, path, protect, previousEnd, previousStatus,
    save(file: 'placements' | 'screened' | 'results') { save(file); checkpoint(); },
    stage(stage: Stage) {
      const stages: Stage[] = ['placement', 'screening', 'full'];
      if (stages.indexOf(stage) > stages.indexOf(manifest.stage)) { manifest.stage = stage; checkpoint(); }
    },
    setPreview() { svg = has('best/preview.svg') ? readFileSync(path('best/preview.svg')).toString('base64') : undefined; },
    setLayouts(report: LayoutReport, best: Job | null) {
      protect(path('alternatives.json'));
      writeJson(path('alternatives.json'), report);
      layouts = report;
      bestLayout = best;
    },
    setIntent(rows: IntentLayout[]) {
      protect(path('intent-report.json'));
      const best = (bestLayout === undefined ? winner(results) : bestLayout)?.name ?? null;
      writeJson(path('intent-report.json'), { best, verified: rows.find(l => l.name === best)?.verified ?? false, layouts: rows });
      intent = rows;
    },
    finish(status: 'completed' | 'failed', error?: unknown) {
      process.removeListener('SIGINT', interrupt).removeListener('SIGTERM', interrupt);
      finish(status, error);
    },
  };
}

export async function screen<T extends Job>(
  ranked: T[], most: number, audit: number, judge: (job: T, preflight: 'reject' | 'report') => Promise<RoutingResult>,
  save: (job: T) => void, fallback: (count: number) => void = () => {},
  batchSize = most, stop = () => false,
) {
  let index = 0, routed = 0;
  while (routed < most && index < ranked.length && !stop()) {
    const batch = ranked.slice(index, index + Math.min(batchSize, most - routed));
    index += batch.length;
    await Promise.all(batch.map(async j => {
      if (j.fast || j.rejection) return;
      const result = await judge(j, 'reject');
      if (result.rejected) j.rejection = result;
      else j.fast = result;
      save(j);
    }));
    routed += batch.filter(j => !j.rejection).length;
  }
  const rejected = ranked.filter(j => j.rejection).sort((a, b) => {
    const count = (j: Job) => (j.rejection?.preflight?.faults ?? Infinity) + (j.rejection?.preflight?.constraints?.length ?? 0);
    return count(a) - count(b);
  });
  const retry = async (j: T, mode: 'fallback' | 'audit') => {
    if (j.fast) return;
    j.override = mode;
    j.fast = await judge(j, 'report');
    save(j);
  };
  const fallbackJobs = routed === 0 ? rejected.slice(0, most) : [];
  const audited = rejected.slice(0, audit);
  for (const j of audited) {
    if (!j.audited) {
      j.audited = true;
      save(j);
    }
  }
  if (fallbackJobs.length) {
    fallback(fallbackJobs.length);
    await Promise.all(fallbackJobs.map(j => retry(j, 'fallback')));
  }
  await Promise.all(audited.filter(j => !fallbackJobs.includes(j)).map(j => retry(j, 'audit')));
  return {
    routed: ranked.filter(j => j.fast && j.override !== 'audit').sort(byFast),
    audited: audited.length,
    falseRejections: audited.filter(j => j.fast && isFaultFree(j.fast)).length,
  };
}
