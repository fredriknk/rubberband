// Runs one placement at a time for pool.ts.
import { parentPort } from 'node:worker_threads';
import { score } from '../src/engine/geometry.ts';
import { Sim } from '../src/engine/sim.ts';
import { compileConstraints, composeGroups } from '../src/engine/constraints.ts';
import { wishCost } from '../src/engine/wishes.ts';
import { formatProblems } from './board.ts';
import type { Placement, PlaceJob } from './pool.ts';

/** Places from scratch, or with `refine` anneals the start. Cost includes the soft constraints. */
export function place({ board, start, seed, settings, pinned, refine, compiled: rules }: PlaceJob, compiled = rules): Placement {
  if (!compiled) {
    // Parts pinned somewhere else (stamped copies, for example) are not at the pose the compiler checks.
    const home = (i: number) => (['x', 'y', 'rot'] as const).every(k => start[i][k] === board.starts.human[i][k]);
    const source = { ...board, parts: board.parts.map((p, i) => ({ ...p, locked: p.locked || pinned[i] && home(i) })) };
    const result = compileConstraints(source);
    if (result.problems.length) throw new Error(formatProblems(result.problems));
    compiled = result.compiled;
  }
  const group = compiled.lockedGroups.length ? composeGroups(board, compiled) : undefined;
  if (group) {
    const holes = board.parts.map((_, i) => !pinned[i] && !settings.moveMountingHoles && compiled.detected[i].role === 'mounting-hole');
    start = start.map((p, i) => holes[i] ? board.starts.human[i] : p);
    pinned = pinned.map((pin, i) => pin || holes[i]);
    start = group.collapse(start, pinned);
    pinned = group.pin(pinned);
  }
  const { grouping: requestedGrouping, ...params } = settings;
  const attempts: NonNullable<Placement['grouping']>['attempts'] = [];
  const run = (strict: boolean, grouping = requestedGrouping) => {
    const sim = new Sim(group?.board ?? board, start, seed, compiled, group, strict);
    Object.assign(sim.params, { layers: board.layers ?? 2 }, params);
    if (grouping !== undefined) sim.params.grouping = grouping;
    sim.pinned = pinned.slice();
    if (refine) sim.refine(start, { ...refine, seed });
    else sim.restart(start, seed);
    while (!sim.done) sim.step(100);
    attempts.push({ strength: sim.params.grouping, antennaMargins: strict, legal: sim.legal });
    return sim;
  };
  const strict = compiled.antennas.some(a => a.strips.some(s => !s.hard));
  let sim = run(strict);
  const canRelax = requestedGrouping === undefined && sim.params.grouping > 0;
  if (canRelax && !sim.legal) sim = run(strict, 0);
  if (strict && !sim.legal) {
    sim = run(false);
    if (canRelax && !sim.legal) sim = run(false, 0);
  }
  const poses = group?.expand(sim.poses) ?? sim.poses;
  const { length, crossings } = score(board, poses);
  const diagnosis = sim.legal ? undefined : sim.diagnose();
  if (group && diagnosis) {
    const original = (i: number) => group.members[i][0];
    diagnosis.unresolved = diagnosis.unresolved.map(c => ({ ...c, part: original(c.part),
      blockers: c.blockers.map(b => ({ ...b, part: original(b.part) })) }));
  }
  return { ...(diagnosis ? { diagnosis } : {}), groupMoves: sim.groupMoves, grouping: { forces: sim.groupingForces, attempts },
    poses, legal: sim.legal, length, crossings, cost: length + 1.5 * crossings + wishCost(board, compiled, poses) };
}

parentPort?.on('message', (job: PlaceJob) => parentPort!.postMessage(place(job)));
