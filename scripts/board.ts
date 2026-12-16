import { readFileSync } from 'node:fs';
import { wishes } from '../src/engine/constraints.ts';
import type { CompiledConstraints } from '../src/engine/constraints.ts';
import { formatProblems, prepareBoard } from '../src/engine/board.ts';
import type { Board, Pose } from '../src/engine/types.ts';

export { formatProblems };

export const wishReport = (board: Board, compiled: CompiledConstraints, poses: Pose[]) => wishes(board, { ...compiled, soft: compiled.soft.filter(w => !w.strength) }, poses)
  .filter(w => w.rule !== 'antenna' || !w.ok).map(w =>
  `${w.rule} ${w.name ?? w.parts.join(', ')}  ${w.measured.toFixed(2)} measured, ${w.wanted.toFixed(2)} wanted  ${w.ok ? 'met' : 'unmet'}`);

export function loadBoard(json: Board | string, constraintsFile?: string, pinPrefixes: string[] = [],
  moveMountingHoles = false, mechanicalPins?: boolean[]) {
  const source: Board = typeof json === 'string'
    ? JSON.parse((json.trimStart().startsWith('{') ? json : readFileSync(json, 'utf8')).trimStart()) : json;
  const constraints: unknown = constraintsFile ? JSON.parse(readFileSync(constraintsFile, 'utf8').trimStart()) : source.constraints;
  const { board, pinned, compiled, problems } = prepareBoard(source, constraints, !!constraintsFile, pinPrefixes, moveMountingHoles, mechanicalPins);
  if (problems.length) throw new Error(formatProblems(problems));
  return { board, pinned, compiled };
}
