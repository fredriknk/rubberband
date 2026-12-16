// Runs one placement at a time for pool.ts.
import { parentPort } from 'node:worker_threads';
import { score } from '../src/engine/geometry.ts';
import { Sim } from '../src/engine/sim.ts';
import type { Placement, PlaceJob } from './pool.ts';

export function place({ board, start, seed, settings, pinned }: PlaceJob): Placement {
  const sim = new Sim(board, start, seed);
  Object.assign(sim.params, { layers: board.layers ?? 2 }, settings);
  sim.pinned = pinned.slice();
  sim.restart(start, seed);
  while (!sim.done) sim.step(100);
  const { length, crossings } = score(board, sim.poses);
  return { ...(sim.legal ? {} : { diagnosis: sim.diagnose() }), poses: sim.poses, legal: sim.legal, length, crossings, cost: length + 1.5 * crossings };
}

parentPort?.on('message', (job: PlaceJob) => parentPort!.postMessage(place(job)));
