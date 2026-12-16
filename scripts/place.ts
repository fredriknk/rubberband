// node scripts/place.ts BOARD.json OUT.json [--start scramble1] [--tries 8] [--pin J,USB]
// Runs several seeds, keeps the best legal layout and writes {poses: {uuid: pose}} for kicad/apply.py.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Sim } from '../src/engine/sim.ts';
import { aggregateDiagnostics, formatDiagnosis } from '../src/engine/diagnosis.ts';
import { score } from '../src/engine/geometry.ts';
import type { Board, Pose, Score } from '../src/engine/types.ts';

const { values: v, positionals: [input, output] } = parseArgs({ allowPositionals: true, options: {
  start: { type: 'string', default: 'human' }, tries: { type: 'string', default: '8' }, pin: { type: 'string', default: '' } } });
if (!input || !output) throw new Error('usage: place.ts BOARD.json OUT.json [--start NAME] [--tries N] [--pin PREFIX,...]');
const board: Board = JSON.parse(readFileSync(input, 'utf8'));
if (!board.starts[v.start]) throw new Error(`no start "${v.start}", choose from ${Object.keys(board.starts).join(', ')}`);
const prefixes = v.pin.split(',').filter(Boolean), pin = board.parts.map(p => p.locked || prefixes.some(x => p.ref.startsWith(x)));
const start = board.starts[v.start].map((p, i) => (pin[i] ? board.starts.human[i] : p));

const runs = [];
let best: { poses: Pose[]; s: Score; legal: boolean; cost: number } | null = null;
for (let seed = 1; seed <= +v.tries; seed++) {
  const sim = new Sim(board, start, seed); sim.pinned = pin.slice(); sim.restart(start, seed);
  while (!sim.done) sim.step(100);
  runs.push({ diagnosis: sim.legal ? undefined : sim.diagnose() });
  const s = score(board, sim.poses), cost = s.length + 1.5 * s.crossings + (sim.legal ? 0 : 1e6);
  if (!best || cost < best.cost) best = { poses: sim.poses, s, legal: sim.legal, cost };
}
writeFileSync(output, JSON.stringify({ poses: Object.fromEntries(board.parts.map((p, i) => [p.id, best!.poses[i]]).filter((_, i) => !pin[i])) }, null, 1));
console.log(`${board.name} ${v.start} pinned ${board.parts.filter((_, i) => pin[i]).map(p => p.ref).join(',') || '-'} legal ${best!.legal} ${best!.s.length.toFixed(1)} mm, ${best!.s.crossings} crossings`);
if (!best!.legal) { console.error(formatDiagnosis(board, aggregateDiagnostics(runs))); process.exitCode = 1; }
