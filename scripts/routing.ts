import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Board, Pose, Pt } from '../src/engine/types.ts';
import type { CompiledIntent } from '../src/engine/intent.ts';
import type { CriticalRoute } from './critical.ts';
import { effectiveChecks, reviewedPowerWidths, scoreRoutedIntent } from './routed-intent.ts';
import type { RouteIntent, RoutedMeasure } from './routed-intent.ts';
import type { RouteFaults } from './ranking.ts';
import { routeLimit, runKicad } from './pool.ts';

export const kicad = (file: string) => fileURLToPath(new URL('../kicad/' + file, import.meta.url));
export const sidecar = (board: string, ext: string) => board.replace(/\.[^.\\/]+$/, '') + ext;
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export const hash = (file: string) => sha256(readFileSync(file));
export const digest = (data: unknown) => sha256(JSON.stringify(data));

/** Ignores the order of keys, so reformatting a file changes nothing. */
export const canonicalDigest = (data: unknown) => digest(sorted(data));
const sorted = (x: unknown): unknown => Array.isArray(x) ? x.map(sorted) : x && typeof x === 'object'
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, sorted(v)])) : x;

export function atomicWrite(file: string, data: string) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}
const jsonText = (data: unknown) => JSON.stringify(data, null, 2) + '\n';
export const writeJson = (file: string, data: unknown) => atomicWrite(file, jsonText(data));
export const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8'));
export const intentSnapshotDigest = (compiled: CompiledIntent) => sha256(jsonText(compiled));

export interface RouteFault {
  kind: string;
  nets: string[];
  parts: string[];
  pins: string[];
  endpoints: (Pt & { part?: string; pad?: string; pad_at?: Pt; ref?: string; kind: string; net: string })[];
  blockers: { kind: string; parts: string[]; net: string; layers: string[]; ref: string }[];
}

export interface RouteScore extends CriticalRoute, RouteFaults, RouteIntent {
  failed?: false;
  boardSha256?: string;
  score: number;
  unrouted: number;
  violations: number;
  vias: number;
  track_mm: number;
  seconds?: number;
  hot: (Pt & { kind: string; refs: string[] })[];
  fault_details?: RouteFault[];
  via_positions: Pt[];
  constraints?: unknown[];
}
export type RoutingResult = (RouteScore | (RouteFaults & {
  failed: true; error: string; exit?: number | string; seconds?: number; log?: string; budgetExpired?: true;
})) & RouteIntent & {
  preflight?: { faults: number; constraints?: unknown[] };
  cached?: boolean;
};

export const routingFlags = {
  reference: { type: 'string' }, rules: { type: 'string' }, constraints: { type: 'string' }, widths: { type: 'boolean' },
  zones: { type: 'string' }, 'ground-net': { type: 'string', multiple: true }, fanout: { type: 'string' },
  threads: { type: 'string' }, timeout: { type: 'string' }, 'fast-timeout': { type: 'string' },
  passes: { type: 'string' }, cache: { type: 'string' },
} as const;
type Flags = { [K in keyof typeof routingFlags]?: K extends 'widths' ? boolean : K extends 'ground-net' ? string[] : string };

export const python = () => process.env.KICAD_PYTHON ?? 'C:/Program Files/KiCad/10.0/bin/python.exe';
export const runScript = (file: string, args: string[], seconds?: number, attempts?: number) =>
  runKicad(python(), ['-B', kicad(file), ...args], seconds, attempts);
export const safeError = (message: string) => message
  .replace(/(?:[a-z]:[\\/]|\\\\)[^\r\n"'<>|]+|(?<![\w/])\/(?:[^/\s"'<>]+\/)+[^\s"'<>]*/gi, '[path]').slice(-2400);

function routeJson<T>(stdout: string): T | undefined {
  try { return JSON.parse(stdout.split(/\r?\n/).reverse().find(l => l.startsWith('{'))!); }
  catch { return undefined; }
}

type IntentSnapshot = { file: string; compiled: CompiledIntent };
const changedIntent = 'The compiled intent changed during routing.';
const changedBoard = 'The routed board changed after it was checked.';

export async function checkRoutedIntent(board: string, intent: IntentSnapshot, constraints?: string, run = runScript, seconds?: number): Promise<RouteIntent> {
  const boardSha256 = hash(board);
  const result = await run('intent_check.py', [board, intent.file, ...(constraints ? ['--constraints', constraints] : [])], seconds);
  const data = result.ok && routeJson<{ board: string; intentSha256: string; rows: RoutedMeasure[] }>(result.stdout);
  if (!data || !Array.isArray(data.rows))
    return { intentError: safeError(result.stderr || 'The routed checker returned no measurements.') };
  if (data.intentSha256 !== intentSnapshotDigest(intent.compiled)) return { intentError: changedIntent };
  if (data.board !== boardSha256 || !routeBoardMatches(board, boardSha256)) return { intentError: changedBoard };
  return { intent: data.rows };
}

export function boardInputs(file: string) {
  return [file, sidecar(file, '.kicad_pro'), sidecar(file, '.kicad_dru')].filter(f => existsSync(f));
}

function toolVersions(tool: string, rough?: string | null) {
  const cli = join(dirname(python()), process.platform === 'win32' ? 'kicad-cli.exe' : 'kicad-cli');
  const version = (binary: string, args: string[]) => {
    const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return (result.stdout ?? '') + (result.stderr ?? '');
  };
  const ki = version(cli, ['version']), fr = version(tool, ['--version', '--profile.allow_telemetry=false',
    '--profile.allow_contact=false', '--usage_and_diagnostic_data.disable_analytics=true', '--logging.file.enabled=false']);
  return {
    node: process.version,
    kicad: ki.match(/\d+\.\d+(?:\.\d+)?(?:[-.\w]+)?/)?.[0] ?? null,
    freerouting: fr.match(/Freerouting(?: CLI)?\s+v?([\w.-]+)/i)?.[1] ?? fr.trim().match(/^v?(\d+\.\d+(?:\.\d+)?)/)?.[1] ?? null,
    freeroutingSha256: existsSync(tool) ? hash(tool) : null,
    roughSha256: rough ? hash(rough) : null,
  };
}

export function protectInput(file: string, inputs: string[]) {
  const target = statSync(file, { throwIfNoEntry: false });
  if (target && inputs.some(input => {
    const source = statSync(input, { throwIfNoEntry: false });
    return source?.dev === target.dev && source.ino === target.ino;
  })) throw new Error('output would overwrite an input');
}

export function routeBoardMatches(file: string, sha256?: string) {
  try { return !!sha256 && hash(file) === sha256; }
  catch { return false; }
}

function atomicCopy(source: string, target: string, sha256?: string) {
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    copyFileSync(source, tmp);
    if (sha256 && hash(tmp) !== sha256) throw new Error(changedBoard);
    renameSync(tmp, target);
  } finally { rmSync(tmp, { force: true }); }
}

function copyArtifacts(from: string, to: string, drc = sidecar(to, '.drc.json'), sha256?: string) {
  for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru', '.drc.json']) {
    const source = sidecar(from, ext), target = ext === '.drc.json' ? drc : sidecar(to, ext);
    const board = ext === '.kicad_pcb' && sha256;
    if (!board && !existsSync(source)) { rmSync(target, { force: true }); continue; }
    atomicCopy(source, target, board || undefined);
  }
}

export function saveBest(out: string, routed: string, poses?: string, inputs: string[] = [], directory = 'best', sha256?: string) {
  const best = join(out, directory);
  mkdirSync(best, { recursive: true });
  for (const file of ['board.kicad_pcb', 'board.kicad_pro', 'board.kicad_dru', 'drc.json', 'poses.json']) protectInput(join(best, file), inputs);
  copyArtifacts(routed, join(best, 'board.kicad_pcb'), join(best, 'drc.json'), sha256);
  if (poses) writeJson(join(best, 'poses.json'), readJson(poses));
  return join(best, 'board.kicad_pcb');
}

export async function preview(out: string, ...boards: [string, string][]) {
  const tmp = out + '.' + randomUUID() + '.svg';
  try {
    const result = await runScript('render.py', [tmp, ...boards.map(([label, file]) => label + '=' + file)]);
    if (result.ok) renameSync(tmp, out);
    return result.ok;
  } finally { rmSync(tmp, { force: true }); }
}

export interface RouteMode {
  fast?: boolean;
  placed?: boolean;
  preflight?: 'report' | 'reject';
  timeout: number;
  threads: number;
  fanout?: string;
  fanoutOverride?: 'on' | 'off';
  passes?: number;
  widths?: boolean;
  widthMode?: 'reference' | 'thin';
  deadline?: number;
  giveUp?: number;
}
const positive = (value: string | undefined, name: string) => {
  if (value === undefined) return;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('--' + name + ' must be a positive integer');
  return n;
};

// KiCad regenerates UUIDs for footprint properties when saving a placed board.
function placedHash(board: string, dependencies: string[]) {
  const pcb = readFileSync(board, 'utf8');
  const external = dependencies.map(f => readFileSync(f, 'utf8'));
  const counts = new Map<string, number>();
  for (const id of pcb.matchAll(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi)) {
    counts.set(id[0], (counts.get(id[0]) ?? 0) + 1);
  }
  const normalized = pcb.replace(/^\t\t\(property [^\n]*(?:\n\t{3,}[^\n]*)*/gm, property =>
    property.replace(/(\n\t\t\t\(uuid ")([a-f0-9-]{36})("\))/gi, (field, prefix, id, suffix) =>
      counts.get(id) === 1 && !external.some(text => text.includes(id)) ? prefix + 'property' + suffix : field));
  return createHash('sha256').update(normalized).digest('hex');
}

function cacheKey(inputs: { role: string; sha256: string }[], parameters: unknown, tools: unknown, scripts: unknown) {
  return digest({ inputs, parameters, tools, scripts });
}

/** The constraints file given, or the one beside the reference board. */
export function constraintsFile(source: string, flags: Pick<Flags, 'reference' | 'constraints'>): string | undefined {
  if (flags.constraints) return resolve(flags.constraints);
  const beside = sidecar(resolve(flags.reference ?? source), '.rubberband.json');
  return existsSync(beside) ? beside : undefined;
}

export function createRouting(out: string, source: string, flags: Flags, defaults: {
  zones?: string; rough?: string | null; record?: boolean; run?: typeof runScript; placementReference?: string;
  intent?: IntentSnapshot;
} = {}) {
  const tool = process.env.FREEROUTING;
  if (!tool) throw new Error('set FREEROUTING to the freerouting-cli executable');
  const reference = resolve(flags.reference ?? source);
  const project = sidecar(reference, '.kicad_pro');
  const rules = flags.rules ? resolve(flags.rules) : existsSync(project) ? project : undefined;
  const constraints = constraintsFile(source, flags);
  const zones = flags.zones ?? defaults.zones;
  if (zones && !['preserve', 'follow', 'rebuild', 'standardized'].includes(zones))
    throw new Error('--zones must be preserve, follow, rebuild or standardized');
  if (flags.fanout && !['on', 'off', 'both'].includes(flags.fanout)) throw new Error('--fanout must be on, off or both');
  const passes = positive(flags.passes, 'passes'), threads = positive(flags.threads, 'threads');
  const timeout = positive(flags.timeout, 'timeout'), fastTimeout = positive(flags['fast-timeout'], 'fast-timeout');
  const placementReference = defaults.placementReference;
  const inputs = [...boardInputs(reference), ...(placementReference ? boardInputs(placementReference) : []),
    ...(rules ? [rules, ...[sidecar(rules, '.kicad_dru')].filter(existsSync)] : []), ...(constraints ? [constraints] : [])];
  const hashes = [...new Set(inputs)].map(file => ({ role: file === reference ? 'reference' : file === constraints ? 'constraints' : 'rule', file, sha256: hash(file) }));
  const tools = defaults.record || flags.cache ? toolVersions(tool, defaults.rough) : undefined;
  const scripts = defaults.record || flags.cache ? Object.fromEntries(readdirSync(dirname(kicad('route.py'))).filter(f => f.endsWith('.py')).sort().map(f => [f, hash(kicad(f))])) : undefined;
  const referenceCache = join(resolve(out), '.reference-cache', digest({ hashes: hashes.map(h => h.sha256), tools, scripts }));
  const cache = flags.cache && resolve(flags.cache);
  const intent = defaults.intent;
  const hasPowerWidths = !!intent && reviewedPowerWidths(intent.compiled).length > 0;
  const run = defaults.run ?? runScript;
  const checked = intent && canonicalDigest({ version: intent.compiled.version, checks: effectiveChecks(intent.compiled) });
  const parameters = (mode: RouteMode) => ({
    fast: !!mode.fast, preflight: mode.preflight ?? 'report', widths: mode.widths ?? !!flags.widths, zones: zones ?? null,
    ground: flags['ground-net'] ?? [], fanout: mode.fanoutOverride ?? flags.fanout ?? mode.fanout ?? (mode.fast ? 'off' : 'on'),
    threads: threads ?? mode.threads, timeout: (mode.fast ? fastTimeout : timeout) ?? mode.timeout,
    passes: mode.passes ?? passes ?? (mode.fast ? 6 : 20), giveUp: mode.giveUp ?? null,
    ...(mode.widthMode ? { widthMode: mode.widthMode } : {}),
  });

  async function hasWideNets() {
    const result = await (defaults.run ?? runScript)('route.py', [source, '--reference', reference, '--width-plan',
      ...(rules ? ['--rules', rules] : [])]);
    if (!result.ok) throw new Error(safeError(result.stderr || 'could not read reference widths'));
    return readWidthPlan(result.stdout).length > 0;
  }

  async function apply(source: string, file: string, placed: string, board: Board, poses: Pose[], pinned: boolean[]) {
    const local = sidecar(source, '.rubberband.json');
    const limits = constraints ?? (existsSync(local) ? local : undefined);
    const inputs = [...boardInputs(source), ...(limits ? [limits] : [])];
    protectInput(file, inputs);
    protectInput(placed, inputs);
    const updates = { poses: Object.fromEntries(board.parts.flatMap(({ id }, i) => pinned[i] ? [] : [[id, poses[i]]])) };
    writeJson(file, updates);
    const entry = cache ? join(cache, 'placed', cacheKey(inputs.map(f => ({
      role: f === source ? 'source' : f.slice(f.lastIndexOf('.')), sha256: hash(f),
    })), updates, tools, scripts) + '.kicad_pcb') : undefined;
    if (entry && existsSync(entry)) { atomicCopy(entry, placed); return; }
    const result = await (defaults.run ?? runScript)('apply.py', [source, file, placed, '--clear-routing',
      ...(limits ? ['--constraints', limits] : [])]);
    if (!result.ok || !existsSync(placed)) throw new Error(safeError(result.stderr || result.stdout || 'could not apply poses'));
    if (entry) {
      mkdirSync(dirname(entry), { recursive: true });
      atomicCopy(placed, entry);
    }
  }

  async function route(board: string, target: string, mode: RouteMode, deadlineTimeout?: number): Promise<RoutingResult> {
    const p = parameters(mode);
    p.timeout = Math.min(p.timeout, deadlineTimeout ?? Infinity);
    const supplied = boardInputs(board);
    for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru', '.drc.json']) protectInput(sidecar(target, ext), [...supplied, ...inputs, ...intent ? [intent.file] : []]);
    const keyInputs = cache ? [...supplied.map(f => ({ role: f === board ? 'placed' : f.slice(f.lastIndexOf('.')),
      sha256: f === board && mode.placed ? placedHash(f, [...supplied.slice(1), ...inputs]) : hash(f) })),
      ...hashes.map(({ role, sha256 }) => ({ role, sha256 }))] : [];
    let widthPlan: Record<string, number[]> | undefined;
    if (cache && intent && hasPowerWidths) {
      const planned = await run('route.py', [board, '--reference', reference, '--intent', intent.file, '--intent-width-plan',
        ...(rules ? ['--rules', rules] : []), ...(p.widthMode ? ['--width-mode', p.widthMode] : [])]);
      widthPlan = planned.ok ? routeJson(planned.stdout) : undefined;
      if (!widthPlan) return { failed: true, error: safeError(planned.stderr || 'could not plan reviewed power widths') };
    }
    const keyParameters = {
      ...p, sameReference: resolve(board) === reference, ...(placementReference && { placementReference: true }),
      ...(widthPlan && Object.keys(widthPlan).length && { powerWidths: widthPlan }),
    };
    // With both fanouts, the checks can change which board Python selects.
    const raw = cache && (!intent || p.fanout !== 'both') ? join(cache, cacheKey(keyInputs, keyParameters, tools, scripts)) : undefined;
    const entry = cache && intent ? join(cache, cacheKey(keyInputs, {
      ...keyParameters, intent: checked, ...(p.fanout === 'both' && { required: intent.compiled.checks.filter(c => c.priority === 'required').map(c => c.id) }),
    }, tools, scripts)) : raw;
    const score = (r: RoutingResult) => intent ? scoreRoutedIntent(r, intent.compiled) : r;
    const readCached = (entry: string | undefined) => {
      if (!entry) return;
      try {
        const result = readJson<RouteScore>(join(entry, 'result.json'));
        if (result.boardSha256) return result;
      } catch { return; }
    };
    const restore = (entry: string | undefined) => {
      if (!entry) return;
      const result = readCached(entry);
      if (!result) return;
      try {
        copyArtifacts(join(entry, 'board.kicad_pcb'), target, undefined, result.boardSha256);
        return result;
      } catch { return; }
    };
    const store = (entry: string | undefined, result: RouteScore) => {
      if (!cache || !entry) return;
      const board = join(entry, 'board.kicad_pcb');
      if (routeBoardMatches(board, readCached(entry)?.boardSha256)) return;
      mkdirSync(cache, { recursive: true });
      const tmp = mkdtempSync(join(cache, '.writing-'));
      try {
        copyArtifacts(target, join(tmp, 'board.kicad_pcb'), undefined, result.boardSha256);
        writeJson(join(tmp, 'result.json'), result);
        if (existsSync(entry) && !routeBoardMatches(board, readCached(entry)?.boardSha256))
          rmSync(entry, { recursive: true, force: true });
        try { renameSync(tmp, entry); } catch (error) { if (!existsSync(entry)) throw error; }
      } finally { rmSync(tmp, { recursive: true, force: true }); }
    };
    const cached = restore(entry);
    if (cached) return score({ ...cached, cached: true });
    const args = [board, target, '--tool', tool!, '--reference', reference, '--json', '--reference-cache', referenceCache,
      ...(placementReference ? ['--placement-reference', placementReference] : []),
      '--threads', String(p.threads), '--timeout', String(p.timeout), '--fanout', p.fanout, '--passes', String(p.passes), '--preflight', p.preflight,
      ...(p.zones ? ['--zones', p.zones] : []), ...p.ground.flatMap(net => ['--ground-net', net]),
      ...(rules ? ['--rules', rules] : []), ...(constraints ? ['--constraints', constraints] : []),
      ...(p.widths ? ['--widths'] : []), ...(p.widthMode ? ['--width-mode', p.widthMode] : []),
      ...(p.fast ? ['--fast'] : []), ...(p.giveUp ? ['--give-up', String(p.giveUp)] : []),
      ...(intent ? ['--intent', intent.file] : [])];
    const limit = routeLimit(p.timeout);
    if (mode.deadline !== undefined && performance.now() + limit * 1000 > mode.deadline) {
      return { failed: true, budgetExpired: true, error: 'routing budget expired before launch' };
    }
    const saved = intent ? restore(raw) : undefined;
    if (intent && saved) {
      const result = { ...saved, ...await checkRoutedIntent(target, intent, constraints, run, limit) };
      if (!routeBoardMatches(target, result.boardSha256)) return { failed: true, error: changedBoard };
      if (result.intent) store(entry, result);
      return score(result);
    }
    if (mode.deadline !== undefined) args.push('--finish-by', String(Date.now() / 1000 + limit - 1));
    const process = await run('route.py', args, limit, mode.deadline === undefined ? undefined : 1);
    const result = routeJson<RoutingResult & { intentSha256?: string; checkedBoardSha256?: string }>(process.stdout);
    if (result?.failed) {
      const { log, work, ...clean } = result as typeof result & { work?: string };
      return { ...clean, error: safeError(result.error ?? 'router failed') };
    }
    if (!process.ok || !result || ![result.score, result.unrouted, result.violations, result.vias, result.track_mm].every(Number.isFinite) || !existsSync(target)) {
      return { failed: true, error: safeError(process.stderr || process.stdout || 'missing routing result') };
    }
    const { intentSha256, checkedBoardSha256, ...measured } = result;
    const routed = { ...measured, boardSha256: hash(target) };
    if (intent && intentSha256 !== intentSnapshotDigest(intent.compiled)) {
      const { intent: _rows, ...unchecked } = routed;
      return score({ ...unchecked, intentError: unchecked.intentError ?? changedIntent });
    }
    if (routed.intent && checkedBoardSha256 !== routed.boardSha256) return { failed: true, error: changedBoard };
    if (!routed.rejected) {
      if (intent) {
        const { intent: rows, intentError, ...routing } = routed;
        store(raw, routing);
        if (Array.isArray(rows)) store(entry, routed);
      } else store(entry, routed);
    }
    return score(routed);
  }
  return { apply, route, hasWideNets, inputs: hashes.map(h => h.file), tools, scripts, constraints, parameters };
}

const readWidthPlan = (stdout: string): string[] => JSON.parse(stdout.trim().split(/\r?\n/).at(-1)!);
