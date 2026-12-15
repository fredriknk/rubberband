// Shares the processor between placements (worker threads) and routers (child processes).
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import type { SimParams } from '../src/engine/sim.ts';
import type { Board, Pose } from '../src/engine/types.ts';

export interface PlaceJob { board: Board; start: Pose[]; seed: number; settings: Partial<SimParams>; pinned: boolean[] }
export interface Placement { poses: Pose[]; legal: boolean; length: number; crossings: number; cost: number }

/** Leave a little of the machine for everything else. */
export const CORES = Math.max(1, availableParallelism() - 2);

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
