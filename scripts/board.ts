import { readFileSync } from 'node:fs';
import { compileConstraints, wishes } from '../src/engine/constraints.ts';
import type { CompiledConstraints, Problem } from '../src/engine/constraints.ts';
import { glob, validateConstraints } from '../src/engine/constraint-schema.ts';
import type { RawConstraints } from '../src/engine/constraint-schema.ts';
import { bounds } from '../src/engine/constraint-geometry.ts';
import { toWorld } from '../src/engine/geometry.ts';
import type { Board, Pose } from '../src/engine/types.ts';

export function formatProblems(problems: Problem[]): string {
  return problems.map(p => [p.rule, p.refs.join(', '), p.detail].filter(Boolean).join('  ')).join('\n');
}

export const wishReport = (board: Board, compiled: CompiledConstraints, poses: Pose[]) => wishes(board, { ...compiled, soft: compiled.soft.filter(w => !w.strength) }, poses)
  .filter(w => w.rule !== 'antenna' || !w.ok).map(w =>
  `${w.rule} ${w.name ?? w.parts.join(', ')}  ${w.measured.toFixed(2)} measured, ${w.wanted.toFixed(2)} wanted  ${w.ok ? 'met' : 'unmet'}`);

function reassignKeepouts(board: Board, raw: RawConstraints): Board {
  if (!board.ruleAreas?.length) return board;
  const owners = raw.keepoutOwners ?? {};
  const ruleAreas = board.ruleAreas.map(z => {
    const key = [z.id, z.name].find(k => Object.hasOwn(owners, k));
    const pattern = key === undefined ? undefined : owners[key];
    const match = typeof pattern === 'string' ? glob(pattern) : undefined;
    const owner = pattern === undefined ? z.defaultOwner :
      match ? board.parts.find(p => match.test(p.ref))?.id : undefined;
    if (owner === z.owner) return z;
    const i = board.parts.findIndex(p => p.id === owner);
    const p = board.starts.human[i], frame = p && { x: 0, y: 0, rot: -p.rot };
    const box = z.points?.length && frame ? bounds(z.points.map(q => toWorld(frame, q.x - p.x, q.y - p.y))) : undefined;
    return { ...z, owner, box };
  });
  if (ruleAreas.every((z, i) => z === board.ruleAreas![i])) return board;
  const areaKeys = new Set(board.ruleAreas.flatMap(z => z.keepouts.map(k => JSON.stringify(k))));
  const keepouts = (board.keepouts ?? []).filter(k => !areaKeys.has(JSON.stringify(k)))
    .concat(ruleAreas.flatMap(z => z.owner ? [] : z.keepouts));
  const parts = board.parts.map(p => {
    const through = [...p.through ?? []];
    for (const z of board.ruleAreas!) if (z.owner === p.id && z.box) {
      for (let i = through.length - 1; i >= 0; i--) {
        const b = through[i];
        if (b.x0 === z.box.x0 && b.x1 === z.box.x1 && b.y0 === z.box.y0 && b.y1 === z.box.y1) {
          through.splice(i, 1); break;
        }
      }
    }
    for (const z of ruleAreas) if (z.owner === p.id && z.box) through.push(z.box);
    return { ...p, through: through.length ? through : undefined };
  });
  return { ...board, parts, ruleAreas, keepouts };
}

export function loadBoard(json: Board | string, constraintsFile?: string, pinPrefixes: string[] = [],
  moveMountingHoles = false, mechanicalPins?: boolean[]) {
  const source: Board = typeof json === 'string'
    ? JSON.parse((json.trimStart().startsWith('{') ? json : readFileSync(json, 'utf8')).trimStart()) : json;
  const constraints: unknown = constraintsFile ? JSON.parse(readFileSync(constraintsFile, 'utf8').trimStart()) : source.constraints;
  let board = source;
  if (constraintsFile) {
    const errors: Problem[] = [];
    if (!validateConstraints(constraints, errors)) throw new Error(formatProblems(errors));
    if (!source.ruleAreas && JSON.stringify(constraints.keepoutOwners ?? {}) !==
      JSON.stringify((source.constraints as RawConstraints | undefined)?.keepoutOwners ?? {}))
      throw new Error('keepoutOwners requires rule areas from a fresh KiCad export.');
    board = reassignKeepouts({ ...source, constraints }, constraints);
  }
  const pins = board.parts.map((p, i) => p.locked || !!mechanicalPins?.[i] || pinPrefixes.some(prefix => p.ref.startsWith(prefix)));
  const forValidation = pins.some((pin, i) => pin !== board.parts[i].locked)
    ? { ...board, parts: board.parts.map((p, i) => ({ ...p, locked: pins[i] })) } : board;
  const { compiled, problems } = compileConstraints(forValidation, constraints);
  if (problems.length) throw new Error(formatProblems(problems));
  const pinned = pins.map((pin, i) => pin || !!compiled.parts[i].fixed ||
    !moveMountingHoles && compiled.detected[i]?.role === 'mounting-hole');
  return { board, pinned, compiled };
}
