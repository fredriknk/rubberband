// Shares the processor between placements (worker threads) and routers (child processes).
import { execFile } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { DEFAULT_PARAMS } from '../src/engine/sim.ts';
import type { RefineOptions, Sim, SimParams } from '../src/engine/sim.ts';
import type { Diagnosis } from '../src/engine/diagnosis.ts';
import type { Board, Pose } from '../src/engine/types.ts';
import type { CompiledConstraints } from '../src/engine/constraints.ts';

export interface PlaceJob { board: Board; start: Pose[]; seed: number; settings: Partial<SimParams>; pinned: boolean[]; compiled?: CompiledConstraints; refine?: Omit<RefineOptions, 'seed' | 'routingMargins'> }
export interface Placement {
  groupMoves?: Sim['groupMoves'];
  /** What the grouping strength acted on, and every attempt in order. The last one counts; strength 0 after a higher one is a fallback. */
  grouping?: { forces: Sim['groupingForces']; attempts: { strength: number; antennaMargins: boolean; legal: boolean }[] };
  diagnosis?: Diagnosis; poses: Pose[]; legal: boolean; length: number; crossings: number; cost: number }

export function simSettings(list: string): Partial<SimParams> {
  return Object.fromEntries(list.split(',').filter(Boolean).map(setting => {
    const [key, raw, extra] = setting.split('=');
    const value = raw === 'true' ? true : raw === 'false' ? false : Number(raw);
    if (!Object.hasOwn(DEFAULT_PARAMS, key) || !raw?.trim() || extra !== undefined ||
        typeof value !== typeof DEFAULT_PARAMS[key as keyof SimParams] ||
        typeof value === 'number' && (!Number.isFinite(value) || key === 'groupMoves' && (value < 0 || value > 1))) {
      throw new Error(`invalid simulation setting "${setting}"`);
    }
    return [key, value];
  }));
}

/** Leave a little of the machine for everything else. */
export const CORES = Math.max(1, availableParallelism() - 2);

/**
 * Run a KiCad script. With many at once KiCad now and then hangs, so a script that is far over
 * its time is stopped and tried once more.
 */
export async function runKicad(python: string, args: string[], seconds = 60, attempts = 2): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  for (let attempt = 1; ; attempt++) {
    const result = await new Promise<{ ok: boolean; hung: boolean; stdout: string; stderr: string }>(done =>
      execFile(python, args, { maxBuffer: 1 << 26, timeout: seconds * 1000, killSignal: 'SIGKILL' }, (error, stdout, stderr) =>
        // route.py also stops itself when one step hangs, which is much sooner.
        done({ ok: !error, hung: !!error?.killed || /^Timeout \(/m.test(stderr), stdout, stderr: stderr || error?.message || '' })));
    if (!result.hung || attempt === attempts) return result;
  }
}
/** Longest a route script may take: the router's own limit plus KiCad's checks. */
export const routeLimit = (routerSeconds: number) => routerSeconds + 180;

export class Pool {
  private free: number;
  private readonly waiting: { cores: number; go: () => void }[] = [];
  private readonly idle: Worker[] = [];
  readonly cores: number;

  constructor(cores = CORES) {
    this.cores = this.free = cores;
  }

  /** Run work once enough cores are free. Jobs start in the order they were asked for. */
  async run<T>(work: () => Promise<T>, cores = 1): Promise<T> {
    cores = Math.min(cores, this.cores);
    await new Promise<void>(go => { this.waiting.push({ cores, go }); this.next(); });
    try {
      return await work();
    } finally {
      this.free += cores;
      this.next();
    }
  }

  place(job: PlaceJob): Promise<Placement> {
    return this.run(async () => {
      const worker = this.idle.pop() ?? new Worker(new URL('./place-worker.ts', import.meta.url));
      worker.ref();
      const result = await new Promise<Placement>((resolve, reject) => {
        worker.removeAllListeners();
        worker.once('message', resolve).once('error', reject);
        worker.postMessage(job);
      });
      worker.unref(); // an idle worker must not keep the program alive
      this.idle.push(worker);
      return result;
    });
  }

  private next(): void {
    while (this.waiting.length && this.waiting[0].cores <= this.free) {
      const { cores, go } = this.waiting.shift()!;
      this.free -= cores;
      go();
    }
  }
}
