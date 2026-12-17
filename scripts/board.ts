import { readFileSync } from 'node:fs';
import { wishes } from '../src/engine/constraints.ts';
import type { CompiledConstraints } from '../src/engine/constraints.ts';
import { formatProblems, prepareBoard } from '../src/engine/board.ts';
import { compileIntent, formatIntentDiagnostic, intentErrors } from '../src/engine/compile-intent.ts';
import { evaluateIntent, formatMeasure } from '../src/engine/evaluate-intent.ts';
import type { Circuit } from '../src/engine/circuit.ts';
import { CIRCUIT_FORMAT, CIRCUIT_VERSION } from '../src/engine/circuit.ts';
import { validateIntent } from '../src/engine/intent-schema.ts';
import type { CompiledIntent, IntentDiagnostic } from '../src/engine/intent.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import { canonicalDigest } from './routing.ts';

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
  return evaluateIntent(board, poses).map(r => formatMeasure(r, before.get(r.claim)));
}

export interface IntentFiles { intent: string; circuit: string; grouping?: boolean }
export const readText = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8').trimStart());

export function readCircuit(file: string): Circuit {
  const circuit = readText(file) as Circuit;
  if (circuit?.format !== CIRCUIT_FORMAT || circuit.version !== CIRCUIT_VERSION) throw new Error(file + ' is not a version ' + CIRCUIT_VERSION + ' circuit file');
  return circuit;
}

/** Compile without throwing, so a check can show every problem. The board must already carry its final constraints. */
export function readIntent(board: Board, files: IntentFiles): { compiled?: CompiledIntent; diagnostics: IntentDiagnostic[] } {
  const raw = readText(files.intent), diagnostics: IntentDiagnostic[] = [];
  if (!validateIntent(raw, diagnostics)) return { diagnostics };
  const { claims, questions, circuit } = raw;
  const compiled = compileIntent(board, readCircuit(files.circuit), raw, { grouping: files.grouping, digest: canonicalDigest({ claims, questions, circuit }) });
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
