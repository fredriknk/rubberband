// Runs one placement at a time for pool.ts.
import { parentPort } from 'node:worker_threads';
import { score } from '../src/engine/geometry.ts';
import { Sim } from '../src/engine/sim.ts';
import { compileConstraints, composeGroups } from '../src/engine/constraints.ts';
import type { CompiledConstraints } from '../src/engine/constraints.ts';
import { formatProblems } from './board.ts';
import type { Placement, PlaceJob } from './pool.ts';

export function place({ board, start, seed, settings, pinned }: PlaceJob, compiled?: CompiledConstraints): Placement {
  if (!compiled) {
    const source = pinned.some((pin, i) => pin && !board.parts[i].locked)
      ? { ...board, parts: board.parts.map((p, i) => ({ ...p, locked: p.locked || pinned[i] })) } : board;
    const result = compileConstraints(source);
    if (result.problems.length) throw new Error(formatProblems(result.problems));
    compiled = result.compiled;
  }
  const group = compiled?.lockedGroups.length ? composeGroups(board, compiled) : undefined;
  if (group) {
    const pins = group.pin(pinned.map((pin, i) =>
      pin || !settings.moveMountingHoles && compiled!.detected[i]?.role === 'mounting-hole'));
    start = group.collapse(start).map((p, i) => pins[i] ? group.board.starts.human[i] : p);
    pinned = pins;
  }
  const { grouping: requestedGrouping, ...params } = settings;
  const run = (strict: boolean, grouping = requestedGrouping) => {
    const sim = new Sim(group?.board ?? board, start, seed, compiled, group, strict);
    Object.assign(sim.params, { layers: board.layers ?? 2 }, params);
    if (grouping !== undefined) sim.params.grouping = grouping;
    sim.pinned = pinned.slice();
    sim.restart(start, seed);
    while (!sim.done) sim.step(100);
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
  return { ...(diagnosis ? { diagnosis } : {}), poses, legal: sim.legal, length, crossings, cost: length + 1.5 * crossings };
}

parentPort?.on('message', (job: PlaceJob) => parentPort!.postMessage(place(job)));
