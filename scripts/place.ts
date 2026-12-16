// Runs several seeds, keeps the best legal layout and writes poses for kicad/apply.py.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { aggregateDiagnostics, formatDiagnosis } from '../src/engine/diagnosis.ts';
import { wishes } from '../src/engine/constraints.ts';
import { wishCost } from '../src/engine/wishes.ts';
import { loadBoard } from './board.ts';
import { place } from './place-worker.ts';
import type { Placement } from './pool.ts';

function main() {
  const { values: v, positionals: [input, output] } = parseArgs({ allowPositionals: true, options: {
    start: { type: 'string', default: 'human' }, tries: { type: 'string', default: '8' },
    pin: { type: 'string', default: '' }, constraints: { type: 'string' },
  } });
  if (!input || !output) throw new Error('usage: place.ts BOARD.json OUT.json [--start NAME] [--tries N] [--pin PREFIX,...] [--constraints FILE]');
  const { board, pinned, compiled } = loadBoard(input, v.constraints, v.pin.split(',').filter(Boolean));
  if (!board.starts[v.start]) throw new Error(`no start "${v.start}", choose from ${Object.keys(board.starts).join(', ')}`);
  const tries = Number(v.tries);
  if (!Number.isSafeInteger(tries) || tries < 1) throw new Error('Expected a positive integer for --tries.');
  const start = board.starts[v.start].map((p, i) => pinned[i] ? board.starts.human[i] : p);
  const runs: Placement[] = [];
  let best: Placement | undefined, bestCost = Infinity;
  for (let seed = 1; seed <= tries; seed++) {
    const run = place({ board, start, seed, settings: {}, pinned }, compiled);
    runs.push(run);
    if (!run.legal) continue;
    const cost = run.cost + wishCost(board, compiled, run.poses);
    if (cost < bestCost) { best = run; bestCost = cost; }
  }
  if (!best) throw new Error(formatDiagnosis(board, aggregateDiagnostics(runs)));
  writeFileSync(output, JSON.stringify({ poses: Object.fromEntries(board.parts.map((p, i) => [p.id, best!.poses[i]]).filter((_, i) => !pinned[i])) }, null, 1));
  console.log(`${board.name} ${v.start} pinned ${board.parts.filter((_, i) => pinned[i]).map(p => p.ref).join(',') || '-'} legal true ${best.length.toFixed(1)} mm, ${best.crossings} crossings`);
  for (const w of wishes(board, compiled, best.poses))
    console.log(`${w.rule} ${w.name ?? w.parts.join(', ')}  ${w.measured.toFixed(2)} measured, ${w.wanted.toFixed(2)} wanted  ${w.ok ? 'met' : 'unmet'}`);
}

try { main(); }
catch (error) { console.error((error as Error).message); process.exitCode = 1; }
