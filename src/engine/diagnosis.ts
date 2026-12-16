import type { Board } from './types.ts';

export interface Conflict {
  part: number;
  blockers: { part: number; pinned: boolean; through: boolean }[];
  edge: boolean;
  rail: boolean;
}

export interface Diagnosis {
  unresolved: Conflict[];
  proof?: string;
  suggestions: string[];
  restrictions: string[];
}

export function diagnosis(board: Board, unresolved: Conflict[], proof?: string): Diagnosis {
  const restrictions = new Set<string>(), suggestions = new Set<string>();
  for (const { part, blockers, edge, rail } of unresolved) {
    if (edge) restrictions.add('Board edge or cutout');
    if (rail) {
      restrictions.add('Connector rail');
      suggestions.add(`Allow ${board.parts[part].ref} on another edge`);
    }
    for (const blocker of blockers) {
      restrictions.add(blocker.through ? 'Keep-out or through box' : 'Other component');
      if (blocker.pinned) {
        restrictions.add('Pinned component');
        suggestions.add(`Unlock ${board.parts[blocker.part].ref}`);
      }
    }
  }
  suggestions.add('Increase available placement area');
  return { unresolved, proof, restrictions: [...restrictions], suggestions: [...suggestions] };
}

// Each entry represents one run. Legal placements omit their diagnosis.
export function aggregateDiagnostics(runs: readonly { diagnosis?: Diagnosis }[]) {
  const failures = runs.flatMap(r => r.diagnosis ? [r.diagnosis] : []);
  const conflicts = new Map<number, Conflict>();
  for (const d of failures) for (const c of d.unresolved) {
    const prev = conflicts.get(c.part);
    conflicts.set(c.part, prev ? { part: c.part, rail: prev.rail || c.rail, edge: prev.edge || c.edge,
      blockers: [...new Map([...prev.blockers, ...c.blockers].map(b => [b.part, b])).values()] } : c);
  }
  return {
    tries: runs.length, legal: runs.length - failures.length, unresolved: [...conflicts.values()],
    proof: failures.length === runs.length ? failures.find(d => d.proof)?.proof : undefined,
    restrictions: [...new Set(failures.flatMap(d => d.restrictions))],
    suggestions: [...new Set(failures.flatMap(d => d.suggestions))],
  };
}

export function formatDiagnosis(board: Board, d: ReturnType<typeof aggregateDiagnostics>): string {
  const refs = new Set(d.unresolved.flatMap(c => [c.part, ...c.blockers.map(b => b.part)]));
  return [
    d.proof ? 'Placement proven infeasible — ' + d.proof : 'Placement search exhausted',
    'Unresolved components     ' + d.unresolved.length,
    'Conflicting components    ' + [...refs].map(i => board.parts[i].ref).join(', '),
    'Restricted by             ' + d.restrictions.join(', '),
    `Legal placements found    ${d.legal} / ${d.tries}`,
    'Options for designer review', ...d.suggestions.map(s => '  ' + s),
  ].join('\n');
}
