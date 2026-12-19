// Runs several seeds, keeps the best legal layout and writes poses for kicad/apply.py.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { aggregateDiagnostics, formatDiagnosis } from '../src/engine/diagnosis.ts';
import { intentFiles, intentFlags, intentReport, loadBoard, wishReport } from './board.ts';
import { place } from './place-worker.ts';
import type { Placement } from './pool.ts';

function main() {
  const { values: v, positionals: [input, output] } = parseArgs({ allowPositionals: true, options: {
    start: { type: 'string', default: 'human' }, tries: { type: 'string', default: '8' },
    pin: { type: 'string', default: '' }, constraints: { type: 'string' }, ...intentFlags,
  } });
  if (!input || !output) throw new Error('usage: place.ts BOARD.json OUT.json [--start NAME] [--tries N] [--pin PREFIX,...] [--constraints FILE] [--intent FILE --circuit FILE [--intent-grouping]]');
  const { board, pinned, compiled } = loadBoard(input, v.constraints, v.pin.split(',').filter(Boolean), false, undefined, intentFiles(v));
  if (!board.starts[v.start]) throw new Error(`no start "${v.start}", choose from ${Object.keys(board.starts).join(', ')}`);
  const tries = Number(v.tries);
  if (!Number.isSafeInteger(tries) || tries < 1) throw new Error('Expected a positive integer for --tries.');
  const start = board.starts[v.start].map((p, i) => pinned[i] ? board.starts.human[i] : p);
  const runs: Placement[] = [];
  let best: Placement | undefined;
  for (let seed = 1; seed <= tries; seed++) {
    const run = place({ board, start, seed, settings: {}, pinned }, compiled);
    runs.push(run);
    if (run.legal && run.cost < (best?.cost ?? Infinity)) best = run;
  }
  if (!best) throw new Error(formatDiagnosis(board, aggregateDiagnostics(runs)));
  writeFileSync(output, JSON.stringify({ poses: Object.fromEntries(board.parts.map((p, i) => [p.id, best!.poses[i]]).filter((_, i) => !pinned[i])) }, null, 1));
  console.log(`${board.name} ${v.start} pinned ${board.parts.filter((_, i) => pinned[i]).map(p => p.ref).join(',') || '-'} legal true ${best.length.toFixed(1)} mm, ${best.crossings} crossings`);
  for (const line of [...wishReport(board, compiled, best.poses), ...intentReport(board, best.poses)]) console.log(line);
}

try { main(); }
catch (error) { console.error((error as Error).message); process.exitCode = 1; }
