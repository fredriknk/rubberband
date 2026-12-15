// node scripts/bench.ts [board ...] [--seeds N]
import { readFileSync } from 'node:fs';
import { RUN_TICKS, Sim } from '../src/engine/sim.ts';
import { score } from '../src/engine/geometry.ts';
import type { Board } from '../src/engine/types.ts';

const args = process.argv.slice(2), at = args.indexOf('--seeds'), seeds = at < 0 ? 5 : +args.splice(at, 2)[1];
const f = (s: ReturnType<typeof score>) => `${s.length.toFixed(0).padStart(5)} mm  x${String(s.crossings).padEnd(4)} pads ${s.padOverlaps} bodies ${s.bodyOverlaps} outside ${s.outside}`;
for (const name of args.length ? args : ['esp32', 'aipin', 'espaper']) {
  const board: Board = JSON.parse(readFileSync(new URL(`../boards/${name}.json`, import.meta.url), 'utf8'));
  console.log(`\n${board.name}\n  human       ${f(score(board, board.starts.human))}`);
  for (const start of ['scramble1', 'scramble2']) {
    console.log(`  ${start}   ${f(score(board, board.starts[start]))}`);
    const ends: ReturnType<typeof score>[] = []; let mid = 0, ms = 0;
    for (let seed = 1; seed <= seeds; seed++) {
      const sim = new Sim(board, board.starts[start], seed), t = performance.now();
      sim.step(Math.floor(RUN_TICKS * 0.6) - 1); mid += score(board, sim.poses).length / seeds;
      while (!sim.done) sim.step(50);
      ms += (performance.now() - t) / seeds; ends.push(score(board, sim.poses));
    }
    ends.sort((a, b) => a.length - b.length);
    console.log(`    physics   ${mid.toFixed(0).padStart(5)} mm  (mean, before settling)`);
    console.log(`    best      ${f(ends[0])}\n    median    ${f(ends[ends.length >> 1])}\n    worst     ${f(ends[ends.length - 1])}   ${ms.toFixed(0)} ms/run`);
  }
}
