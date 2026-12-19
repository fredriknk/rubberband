import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wishes } from '../src/engine/constraints.ts';
import type { CompiledConstraints } from '../src/engine/constraints.ts';
import { formatProblems, prepareBoard } from '../src/engine/board.ts';
import { compileIntent, formatIntentDiagnostic, INTENT_COMPILER_VERSION, intentErrors } from '../src/engine/compile-intent.ts';
import { evaluateIntent, formatMeasure } from '../src/engine/evaluate-intent.ts';
import type { Circuit } from '../src/engine/circuit.ts';
import { checkedCircuit } from '../src/engine/circuit-schema.ts';
import { validateIntent } from '../src/engine/intent-schema.ts';
import { INTENT_VERSION } from '../src/engine/intent.ts';
import type { CompiledIntent, IntentDiagnostic, Intent } from '../src/engine/intent.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import { canonicalDigest, protectInput, writeJson } from './routing.ts';
import { reviewedPowerWidths } from './routed-intent.ts';

export { formatProblems };

export const wishReport = (board: Board, compiled: CompiledConstraints, poses: Pose[]) => wishes(board, { ...compiled, soft: compiled.soft.filter(w => !w.strength) }, poses)
  .filter(w => w.rule !== 'antenna' || !w.ok).map(w =>
  `${w.rule} ${w.name ?? w.parts.join(', ')}  ${w.measured.toFixed(2)} measured, ${w.wanted.toFixed(2)} wanted  ${w.ok ? 'met' : 'unmet'}`);

export const intentFlags = { intent: { type: 'string' }, circuit: { type: 'string' }, 'intent-grouping': { type: 'boolean' } } as const;
export function intentFiles(v: { intent?: string; circuit?: string; 'intent-grouping'?: boolean }): IntentFiles | undefined {
  if (!v.intent !== !v.circuit) throw new Error('--intent and --circuit go together');
  if (!v.intent && v['intent-grouping']) throw new Error('--intent-grouping needs --intent');
  return v.intent && v.circuit ? { intent: v.intent, circuit: v.circuit, grouping: v['intent-grouping'] } : undefined;
}

/** Each claim on a layout, next to the original board. */
export function intentReport(board: Board, poses: Pose[]) {
  const before = new Map(evaluateIntent(board, board.starts.human).map(r => [r.claim, r]));
  return evaluateIntent(board, poses).map(r => r.claim + '  placement  ' + formatMeasure(r, before.get(r.claim)));
}

export interface IntentFiles { intent: string; circuit: string; grouping?: boolean; reviewed?: { raw: unknown; circuit: Circuit } }
export const readText = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8').trimStart());

export function reviewedIntent(files: IntentFiles, snapshot?: string): IntentFiles {
  if (snapshot && !existsSync(snapshot)) throw new Error('cannot resume: reviewed intent snapshot is missing');
  const original = readText(files.intent), raw = snapshot ? readText(snapshot) : original;
  if (snapshot && canonicalDigest(raw) !== canonicalDigest(original)) throw new Error('cannot resume: reviewed intent changed or its snapshot was edited');
  return { ...files, reviewed: { raw, circuit: readCircuit(files.circuit) } };
}

export function intentMetadata(files: IntentFiles, compiled: CompiledIntent, profiles: string[]) {
  const { raw, circuit } = files.reviewed!;
  const generator = (raw as Intent).generator;
  const powerWidths = reviewedPowerWidths(compiled);
  const identifier = (value?: string) => value === undefined || /^(?:[\\/]|[\w+.-]+:\/\/|[a-z]:[\\/])|\s[\\/]|\s[a-z]:[\\/]/i.test(value)
    ? undefined : value;
  return { digest: canonicalDigest(raw), circuit: circuit.digest, facts: circuit.facts,
    schemaVersion: INTENT_VERSION, compilerVersion: INTENT_COMPILER_VERSION,
    ...(generator && { generator: { provider: identifier(generator.provider), model: identifier(generator.model), prompt: identifier(generator.prompt) } }),
    grouping: compiled.grouping, profiles,
    ...(powerWidths.length > 0 && { powerWidths }),
    unsupportedChecks: compiled.coverage.filter(c => c.check === 'unsupported' || !compiled.checks.some(check => check.id === c.claim))
      .map(c => ({ claim: c.claim, kind: c.kind, priority: c.priority })) };
}

export function writeIntentSnapshot(out: string, files: IntentFiles, compiled: CompiledIntent, inputs: string[] = []) {
  const file = join(out, 'intent.compiled.json'), reviewed = join(out, 'intent.json');
  for (const target of [file, reviewed]) protectInput(target, [files.intent, files.circuit, ...inputs]);
  writeJson(reviewed, files.reviewed!.raw);
  writeJson(file, compiled);
  return { file, compiled };
}

export function routingConstraints(out: string, board: Board, file: string | undefined, inputs: string[]) {
  if (file || board.constraints === undefined) return file;
  const snapshot = join(out, 'embedded-' + canonicalDigest(board.constraints) + '.rubberband.json');
  protectInput(snapshot, inputs);
  mkdirSync(out, { recursive: true });
  writeJson(snapshot, board.constraints);
  return snapshot;
}

export function readCircuit(file: string): Circuit {
  try { return checkedCircuit(readText(file)); }
  catch (error) { throw new Error(file + ' · ' + (error as Error).message); }
}

/** Compile without throwing, so a check can show every problem. The board must already carry its final constraints. */
export function readIntent(board: Board, files: IntentFiles): { compiled?: CompiledIntent; diagnostics: IntentDiagnostic[] } {
  const raw = files.reviewed ? files.reviewed.raw : readText(files.intent), diagnostics: IntentDiagnostic[] = [];
  if (!validateIntent(raw, diagnostics)) return { diagnostics };
  const { claims, questions, circuit } = raw;
  const compiled = compileIntent(board, files.reviewed?.circuit ?? readCircuit(files.circuit), raw,
    { grouping: files.grouping, digest: canonicalDigest({ claims, questions, circuit }) });
  return { compiled, diagnostics: compiled.diagnostics };
}

export function loadBoard(json: Board | string, constraintsFile?: string, pinPrefixes: string[] = [],
  moveMountingHoles = false, mechanicalPins?: boolean[], files?: IntentFiles) {
  let source: Board = typeof json === 'string'
    ? JSON.parse((json.trimStart().startsWith('{') ? json : readFileSync(json, 'utf8')).trimStart()) : json;
  const constraints: unknown = constraintsFile ? JSON.parse(readFileSync(constraintsFile, 'utf8').trimStart()) : source.constraints;
  if (files) {
    const { compiled: intent } = readIntent({ ...source, constraints }, files), errors = intent && intentErrors(intent);
    if (!errors || errors.length) throw new Error('The intent file has errors. Run scripts/intent.ts check.\n' +
      (errors ?? []).map(formatIntentDiagnostic).join('\n'));
    source = { ...source, intent };
  }
  const { board, pinned, compiled, problems } = prepareBoard(source, constraints, !!constraintsFile, pinPrefixes, moveMountingHoles, mechanicalPins);
  if (problems.length) throw new Error(formatProblems(problems));
  return { board, pinned, compiled };
}
