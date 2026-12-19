// Prepare and check design intent. See docs/guide.md.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { formatIntentDiagnostic } from '../src/engine/compile-intent.ts';
import type { Coverage } from '../src/engine/intent.ts';
import type { Board } from '../src/engine/types.ts';
import { readCircuit, readIntent, readText } from './board.ts';
import { analyzeIntent, checkedIntent, printable } from './intent-analyze.ts';
import { localProvider, noneProvider, readReplay, replayProvider, THINKING } from './intent-providers.ts';
import { applyReview, interactiveReview, mergeReview, recheckReview, reviewDiff } from './intent-review.ts';
import type { ReviewOptions } from './intent-review.ts';
import { protectInput, writeJson } from './routing.ts';

const usage = `usage: intent.ts check BOARD.json CIRCUIT.json INTENT.json [--constraints FILE] [--out COMPILED.json]
       intent.ts analyze CIRCUIT.json --out PROPOSED.json [--provider none|replay|local] [--reviewed INTENT.json]
                         [--replay FILE] [--url URL] [--model NAME] [--allow-upload] [--record FILE]
                         [--thinking none|low|medium|high|xhigh] [--timeout SECONDS] [--time-limit SECONDS]
                         [--max-tokens N] [--jobs N]
       intent.ts review PROPOSED.json --circuit CIRCUIT.json --out INTENT.json [--accept ID] [--reject ID]
                        [--defer ID] [--accept-all [--min-confidence X]] [--owner C7=U2.14] [--answer ID=TEXT]`;

const warn = (s: string) => console.warn('warning  ' + printable(s));
const samePath = (a: string, b: string) => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
const protect = (file: string, inputs: string[]) => {
  if (inputs.some(p => samePath(p, file))) throw new Error('Output would overwrite an input.');
  protectInput(resolve(file), inputs.map(p => resolve(p)));
};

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

async function analyze(args: string[]) {
  const { values: v, positionals: [file, extra] } = parseArgs({ args, allowPositionals: true, options: {
    out: { type: 'string' }, provider: { type: 'string', default: 'none' }, reviewed: { type: 'string' },
    replay: { type: 'string' }, url: { type: 'string' }, model: { type: 'string' }, 'allow-upload': { type: 'boolean' }, record: { type: 'string' },
    thinking: { type: 'string' }, timeout: { type: 'string' }, 'time-limit': { type: 'string' }, 'max-tokens': { type: 'string' },
    jobs: { type: 'string' },
  } });
  if (!file || extra || !v.out || !['none', 'replay', 'local'].includes(v.provider))
    throw new Error(usage);
  if ((v.provider === 'replay') !== !!v.replay) throw new Error('Replay requires --provider replay and --replay FILE.');
  const model = ['url', 'model', 'allow-upload', 'thinking', 'timeout', 'time-limit', 'max-tokens', 'jobs'] as const;
  if (v.provider !== 'local' && model.some(k => v[k] !== undefined)) throw new Error('Model options require --provider local.');
  const whole = (name: string, text: string | undefined, fallback: number) => {
    const n = text === undefined ? fallback : Number(text);
    if (!Number.isInteger(n) || n < 1) throw new Error('--' + name + ' needs a whole number above zero.');
    return n;
  };
  if (v.thinking !== undefined && !(THINKING as readonly string[]).includes(v.thinking))
    throw new Error('--thinking needs one of ' + THINKING.join(', ') + '.');
  const timeout = whole('timeout', v.timeout, 600), timeLimit = whole('time-limit', v['time-limit'], 3600);
  const maxTokens = v['max-tokens'] === undefined ? undefined : whole('max-tokens', v['max-tokens'], 1), jobs = whole('jobs', v.jobs, 4);
  const inputs = [file, ...v.reviewed ? [v.reviewed] : [], ...v.replay ? [v.replay] : []];
  protect(v.out, inputs);
  if (v.record) protect(v.record, [...inputs, v.out]);
  const circuit = readCircuit(file), reviewed = v.reviewed ? recheckReview(checkedIntent(readText(v.reviewed)), circuit) : undefined;
  const provider = v.provider === 'local' ? localProvider({ url: v.url, model: v.model, allowUpload: v['allow-upload'],
      thinking: v.thinking as typeof THINKING[number] | undefined, timeoutMs: timeout * 1000, maxTokens })
    : v.replay ? replayProvider(readReplay(v.replay)) : noneProvider;
  const { proposal, record } = await analyzeIntent(circuit, provider, warn, console.log, reviewed?.claims, { timeLimitMs: timeLimit * 1000, jobs });
  const result = reviewed ? mergeReview(proposal, circuit, reviewed, true) : proposal;
  writeJson(v.out, checkedIntent(result));
  if (v.record) writeJson(v.record, record);
  console.log(result.claims.length + ' proposals, ' + (result.questions?.length ?? 0) + ' questions.');
}

async function review(args: string[]) {
  const { values: v, positionals: [file, extra], tokens } = parseArgs({ args, allowPositionals: true, tokens: true, options: {
    out: { type: 'string' }, circuit: { type: 'string' },
    accept: { type: 'string', multiple: true }, reject: { type: 'string', multiple: true }, defer: { type: 'string', multiple: true },
    'accept-all': { type: 'boolean' }, 'min-confidence': { type: 'string' },
    owner: { type: 'string', multiple: true }, answer: { type: 'string', multiple: true },
  } });
  if (!file || extra || !v.out || !v.circuit) throw new Error(usage);
  const decisions = { accept: 'accepted', reject: 'rejected', defer: 'deferred' } as const;
  const options: ReviewOptions = { changes: [], acceptAll: v['accept-all'] };
  if (v['min-confidence'] !== undefined) {
    const confidence = Number(v['min-confidence']);
    if (!v['accept-all'] || !v['min-confidence'].trim() || !(confidence >= 0 && confidence <= 1))
      throw new Error('--min-confidence needs --accept-all and a number from 0 to 1.');
    options.minConfidence = confidence;
  }
  for (const t of tokens) if (t.kind === 'option' && t.value !== undefined) {
    if (t.name === 'owner') options.changes.push({ owner: t.value });
    if (t.name === 'answer') options.changes.push({ answer: t.value });
    if (t.name === 'accept' || t.name === 'reject' || t.name === 'defer')
      options.changes.push({ decision: decisions[t.name], pattern: t.value });
  }
  protect(v.out, [file, v.circuit]);
  const raw = existsSync(v.out) ? readFileSync(v.out, 'utf8') : undefined;
  const previous = raw === undefined ? undefined : checkedIntent(JSON.parse(raw.trimStart()));
  const circuit = readCircuit(v.circuit), result = mergeReview(checkedIntent(readText(file)), circuit, previous);
  if (options.changes.length || options.acceptAll) applyReview(result, circuit, options, warn);
  else await interactiveReview(result, circuit);
  checkedIntent(result);
  if ((existsSync(v.out) ? readFileSync(v.out, 'utf8') : undefined) !== raw)
    throw new Error('The reviewed file changed during this session. Run review again to keep the latest decisions.');
  writeJson(v.out, result);
  for (const line of reviewDiff(previous, result)) console.log(line);
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === 'check') check(args);
  else if (command === 'analyze') await analyze(args);
  else if (command === 'review') await review(args);
  else throw new Error(usage);
} catch (error) {
  const message = (error as Error).message;
  console.error(message === usage ? usage : printable(message));
  process.exitCode = 1;
}
