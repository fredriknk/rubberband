// Prepare and check design intent. See docs/guide.md.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { formatIntentDiagnostic } from '../src/engine/compile-intent.ts';
import type { Coverage } from '../src/engine/intent.ts';
import type { Board } from '../src/engine/types.ts';
import { readIntent, readText } from './board.ts';
import { protectInput, writeJson } from './routing.ts';

const usage = `usage: intent.ts check BOARD.json CIRCUIT.json INTENT.json [--constraints FILE] [--out COMPILED.json]`;

function check(args: string[]) {
  const { values: v, positionals: [json, circuit, intent, extra] } = parseArgs({ args, allowPositionals: true, options: {
    constraints: { type: 'string' }, out: { type: 'string' }, grouping: { type: 'boolean' },
  } });
  if (!intent || extra) throw new Error(usage);
  const board = readText(json) as Board;
  if (v.constraints) board.constraints = readText(v.constraints);
  const { compiled, diagnostics } = readIntent(board, { circuit, intent, grouping: v.grouping });
  for (const d of diagnostics) console.log(formatIntentDiagnostic(d));
  if (compiled) {
    const columns: (keyof Coverage)[] = ['claim', 'kind', 'priority', 'placement', 'routing', 'check'];
    const rows = [columns as string[], ...compiled.coverage.map(c => columns.map(k => c[k] ?? ''))];
    const widths = columns.map((_, i) => Math.max(...rows.map(r => r[i].length)));
    if (rows.length > 1) for (const row of rows) console.log(row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd());
    if (v.out) {
      protectInput(resolve(v.out), [json, circuit, intent, ...v.constraints ? [v.constraints] : []].map(f => resolve(f)));
      writeJson(v.out, compiled);
    }
  }
  const errors = diagnostics.filter(d => d.severity === 'error').length;
  console.log(errors ? errors + (errors === 1 ? ' error' : ' errors') : 'No errors. ' + (compiled?.coverage.length ?? 0) + ' accepted claims.');
  if (errors) process.exitCode = 1;
}

const [command, ...args] = process.argv.slice(2);
if (command === 'check') check(args);
else throw new Error(usage);
