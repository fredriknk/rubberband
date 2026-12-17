import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Circuit } from '../src/engine/circuit.ts';
import type { CompiledIntent, Intent, PowerClaim } from '../src/engine/intent.ts';
import { test } from 'node:test';
import type { Board } from '../src/engine/types.ts';
import { alternatives, attemptDone, bestAttempt, budgetSpent, competitive, ordinaryBudget, recoverAttempts } from '../scripts/adaptive.ts';
import { createRouting, hash, readJson, sidecar, writeJson } from '../scripts/routing.ts';
import type { RoutingResult } from '../scripts/routing.ts';
import { metrics, openRun, screen, winner } from '../scripts/runs.ts';
import type { routedIntentReport } from '../scripts/routed-intent.ts';
import type { Job, Manifest, PlacementRecord } from '../scripts/runs.ts';

const body = { x0: -1, y0: -1, x1: 1, y1: 1 };
const pad = { num: '1', net: 'VCC', x: 0, y: 0, w: 1, h: 1 };
const poses = [{ x: 2, y: 2, rot: 0 }, { x: 6, y: 2, rot: 0 }];
const board: Board = {
  name: 'test', outline: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }],
  starts: { human: poses }, parts: [
    { id: 'C1', ref: 'C1', value: '100n', side: 'F', locked: false, body, pads: [pad, { ...pad, num: '2', net: 'GND', x: 1 }] },
    { id: 'U1', ref: 'U1', value: '', side: 'B', locked: false, body, pads: [
      { ...pad, num: '14' }, { ...pad, num: '15', x: -1 }, { ...pad, num: '16', net: 'GND' }, { ...pad, num: '17', net: 'IO' },
    ] },
  ], schematic: { owners: [{ part: 0, pin: 0, owner: 1, ownerPin: 0 }], near: [], sheets: [] },
};
const placement = (name = 'a', legal = true): PlacementRecord =>
  ({ name, variant: 'gap', seed: 1, legal, cost: 12, length: 10, crossings: 0, poses, seconds: 10 });
const success = (score: number, unrouted = 0): RoutingResult =>
  ({ score, unrouted, violations: 0, vias: 1, track_mm: score, seconds: 10, hot: [], via_positions: [], constraints: [] });
const reject = (n: number): RoutingResult =>
  ({ failed: true, rejected: true, error: 'preflight', preflight: { faults: n } });
const candidates = (...names: string[]): Job[] => names.map(name => ({ name, board: name + '.kicad_pcb' }));
const temporary = (t: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'rubberband-run-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const fakeRouter = (t: { after(fn: () => void): void }) => {
  const old = process.env.FREEROUTING;
  process.env.FREEROUTING = process.execPath;
  t.after(() => { if (old === undefined) delete process.env.FREEROUTING; else process.env.FREEROUTING = old; });
};

test('route-score replays the reviewed snapshot, routes effective widths, and rechecks independent intent', t => {
  const dir = temporary(t), source = join(dir, 'input.kicad_pcb'), placement = join(dir, 'board.json');
  const circuitFile = join(dir, 'circuit.json'), reviewed = join(dir, 'reviewed.json'), callsFile = join(dir, 'calls');
  const circuit: Circuit = { format: 'rubberband-circuit', version: 1, name: board.name, sources: {}, digest: 'circuit-digest', facts: 'facts-digest',
    parts: board.parts.map((p, i) => ({ ...p, pose: poses[i], path: '', match: 'missing', symbols: [] })),
    nets: ['VCC', 'GND', 'IO'].map(name => ({ name, pads: 2 })), wires: [], sheets: [], repeats: [], unknown: [], diagnostics: [],
    board: { outline: board.outline, holes: [], edgeClearance: 0, copperLayers: ['F.Cu', 'B.Cu'],
      rules: { track: 0.2, clearance: 0.2, via: 0.6 }, keepouts: [] } };
  const power: PowerClaim = { id: 'required-width', kind: 'power', decision: 'accepted', evidence: [{ source: 'designer' }],
    priority: 'required', net: 'VCC', purpose: 'supply', width: { minimumMm: 0.25 } };
  const intent: Intent = { format: 'rubberband-intent', version: 1, circuit: { name: board.name, digest: circuit.digest },
    generator: { provider: 'replay', model: 'provider/model', prompt: 'prompt-v1' }, claims: [power] };
  writeFileSync(source, 'human');
  writeFileSync(callsFile, '');
  writeJson(placement, board);
  writeJson(circuitFile, circuit);
  writeJson(reviewed, intent);

  const mock = join(dir, 'mock.mjs'), preload = join(dir, 'preload.mjs');
  writeFileSync(preload, `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === './pool.ts' && context.parentURL.endsWith('/scripts/routing.ts'))
        return { url: ${JSON.stringify(pathToFileURL(mock).href)}, shortCircuit: true };
      return next(specifier, context);
    } });
  `);
  writeFileSync(mock, `
    import { createHash } from 'node:crypto';
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    import { basename } from 'node:path';
    export { routeLimit } from ${JSON.stringify(new URL('../scripts/pool.ts', import.meta.url).href)};
    const json = f => JSON.parse(readFileSync(f, 'utf8'));
    const hash = f => createHash('sha256').update(readFileSync(f)).digest('hex');
    function check(file, measuredMm, args) {
      if (basename(file) !== 'intent.compiled.json') throw new Error('expected the run snapshot');
      const flag = args.indexOf('--constraints');
      const permitted = flag >= 0 && json(args[flag + 1]).keepouts?.some(k => k.except?.includes('C1'));
      return json(file).checks.map(c => ({
        claim: c.id, kind: c.kind, priority: c.priority, basis: 'routed', what: c.net,
        targetMm: c.width?.minimumMm ?? c.targetMm, measuredMm,
        status: c.kind === 'access' && permitted ? 'passed' :
          c.kind !== 'power' ? 'unknown' : measuredMm >= c.width.minimumMm ? 'passed' : 'failed',
        reason: 'Measured fake copper', details: [{ layer: 'F.Cu', net: c.net }]
      }));
    }
    function widthPlan(file) {
      return Object.fromEntries(json(file).checks.filter(c => c.kind === 'power' && c.width).map(c => {
        const w = (c.width.preferredMm ?? c.width.minimumMm) * 1000000;
        return [c.net, [200000, 200000, w, w]];
      }));
    }
    export async function runKicad(_python, [_option, script, ...args]) {
      const job = basename(script);
      let stdout = '';
      if (job === 'apply.py') writeFileSync(args[2],
        (basename(args[2]).includes('seed1') || readFileSync(args[0], 'utf8') === 'resized' ? '0.2' : '0.4') + '\\n' + readFileSync(args[1], 'utf8'));
      else if (job === 'resize.py') {
        writeFileSync(args[1], 'resized');
        writeFileSync(args[1].replace('.kicad_pcb', '.rubberband.json'), readFileSync(args[args.indexOf('--constraints') + 1]));
      }
      else if (job === 'render.py') writeFileSync(args[0], '<svg/>');
      else if (job === 'route.py') {
        const contents = readFileSync(args[0], 'utf8');
        const measured = Number(contents.split('\\n')[0]) || 0.4;
        const score = measured === 0.2 ? 10 : 20;
        const flag = args.indexOf('--intent');
        const widths = flag < 0 ? {} : widthPlan(args[flag + 1]);
        if (args.includes('--intent-width-plan')) return { ok: true, stdout: JSON.stringify(widths), stderr: '' };
        appendFileSync(${JSON.stringify(callsFile)}, job + '\\n');
        writeFileSync(args[1], String(measured));
        stdout = JSON.stringify({ score, hard: 0, violations: 0, unrouted: 0, vias: 0, track_mm: score, hot: [], via_positions: [],
          ...(flag < 0 ? {} : { intent: check(args[flag + 1], measured, args),
            intentSha256: hash(args[flag + 1]), checkedBoardSha256: hash(args[1]) }),
          ...(Object.keys(widths).length ? { widthRouting: { selected: 'reviewed', reason: 'Fake width route',
            nets: Object.fromEntries(Object.entries(widths).map(([net, [, ordinary, router, widen]]) =>
              [net, { ordinaryMm: ordinary / 1e6, routerMm: router / 1e6, widenMm: widen / 1e6 }])) } } : {}) });
      } else if (job === 'intent_check.py') {
        appendFileSync(${JSON.stringify(callsFile)}, job + '\\n');
        stdout = JSON.stringify({ board: hash(args[0]), intentSha256: hash(args[1]),
          rows: check(args[1], Number(readFileSync(args[0], 'utf8')) || 0.4, args) });
      } else throw new Error('Unexpected script ' + script);
      return { ok: true, stdout, stderr: '' };
    }
  `);
  const invoke = (name: string, options = ['--intent', reviewed, '--circuit', circuitFile]) =>
    spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('../scripts/route-score.ts', import.meta.url)),
      placement, source, join(dir, name), '--jobs', '1', '--tries', '2', '--keep', '2', '--gaps', '0', '--cache', join(dir, 'cache'), ...options],
    { encoding: 'utf8', env: { ...process.env, FREEROUTING: join(dir, 'fake-router') }, timeout: 25_000 });
  const calls = () => readFileSync(callsFile, 'utf8').trim().split('\n');
  const result = (name: string) => winner(readJson<Job[]>(join(dir, name, 'results.json')))!;
  const report = (name: string) => readJson<{ best: string; verified: boolean; layouts: ({ name: string } & ReturnType<typeof routedIntentReport>)[] }>(
    join(dir, name, 'intent-report.json'));
  const initial = invoke('initial');
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(result('initial').name, 'gap0-seed2');
  assert.equal(report('initial').verified, true);
  assert.match(initial.stdout, /Intent verified \(1\/1/);
  assert.match(readFileSync(join(dir, 'initial', 'report.html'), 'utf8'), /required-width.*VCC.*Routed|Routed measurement.*required-width.*VCC/);
  assert.deepEqual(calls(), Array(3).fill('route.py'));
  const snapshot = readFileSync(join(dir, 'initial', 'intent.compiled.json'), 'utf8');
  const manifest = readJson<Manifest>(join(dir, 'initial', 'manifest.json'));
  assert.deepEqual(manifest.intent?.generator, intent.generator);
  assert.equal(manifest.intent?.facts, circuit.facts);
  assert.equal(manifest.intent?.placementAttempts?.length, 2);
  assert.deepEqual(manifest.intent?.powerWidths, [{ claim: 'required-width', net: 'VCC', minimumMm: 0.25 }]);
  assert.equal(manifest.intent?.widthRouting?.find(row => row.name === result('initial').name)?.width.nets.VCC.routerMm, 0.25);
  assert.match(readFileSync(join(dir, 'initial', 'report.html'), 'utf8'), /VCC requested 0.25 mm/);

  const replay = invoke('replay');
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(report('replay'), report('initial'));
  assert.equal(readFileSync(join(dir, 'replay', 'intent.compiled.json'), 'utf8'), snapshot);
  const resumed = invoke('initial', ['--intent', reviewed, '--circuit', circuitFile, '--resume']);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(result('initial').name, result('replay').name);
  assert.equal(readFileSync(join(dir, 'initial', 'intent.compiled.json'), 'utf8'), snapshot);
  assert.deepEqual(calls(), Array(3).fill('route.py'));

  power.note = 'A review note';
  power.label = 'A display label';
  writeJson(reviewed, intent);
  const editedResume = invoke('initial', ['--intent', reviewed, '--circuit', circuitFile, '--resume']);
  assert.notEqual(editedResume.status, 0);
  assert.match(editedResume.stderr, /cannot resume.*intent changed/);
  const noted = invoke('noted');
  assert.equal(noted.status, 0, noted.stderr);
  assert.deepEqual(report('noted'), report('replay'));
  assert.deepEqual(calls(), Array(3).fill('route.py'));

  power.width!.minimumMm = 0.45;
  writeJson(reviewed, intent);
  const wider = invoke('wider');
  assert.equal(wider.status, 0, wider.stderr);
  assert.deepEqual(calls(), Array(6).fill('route.py'));
  assert.equal(report('wider').verified, false);
  assert.equal(report('wider').layouts[0].rows[0].routed?.targetMm, 0.45);

  power.width!.preferredMm = 0.45;
  power.width!.minimumMm = 0.3;
  writeJson(reviewed, intent);
  const sameRouterWidth = invoke('same-router-width');
  assert.equal(sameRouterWidth.status, 0, sameRouterWidth.stderr);
  assert.deepEqual(calls(), [...Array(6).fill('route.py'), ...Array(3).fill('intent_check.py')]);
  assert.equal(report('same-router-width').layouts[0].rows[0].routed?.targetMm, 0.3);

  delete power.width!.preferredMm;
  power.width!.minimumMm = 0.25;
  intent.claims.push({ id: 'placement-only', kind: 'relationship', purpose: 'feedback', relation: 'near', targetMm: 12,
    a: { partId: 'C1' }, b: { partId: 'U1' }, decision: 'accepted', priority: 'required', evidence: power.evidence });
  writeJson(reviewed, intent);
  const unchecked = invoke('unchecked');
  assert.equal(unchecked.status, 0, unchecked.stderr);
  const selected = report('unchecked').layouts.find(l => l.name === result('unchecked').name)!;
  assert.equal(selected.verified, false);
  assert.equal(selected.rows[1].placement?.status, 'passed');
  assert.equal(selected.rows[1].status, 'unknown');
  assert.deepEqual(selected.rows[1].objects, ['C1', 'U1']);

  const plain = invoke('plain', []);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(result('plain').name, 'gap0-seed1');
  assert.ok(!Object.keys(result('plain').result!).some(key => key.startsWith('intent')));
  assert.ok(!existsSync(join(dir, 'plain', 'intent-report.json')));
  assert.doesNotMatch(plain.stdout, /Intent/);

  intent.claims = [intent.claims[1]];
  writeJson(reviewed, intent);
  const routesBefore = calls().filter(c => c === 'route.py').length;
  const unrelated = invoke('unrelated');
  assert.equal(unrelated.status, 0, unrelated.stderr);
  assert.equal(calls().filter(c => c === 'route.py').length, routesBefore);
  assert.equal(result('unrelated').name, result('plain').name);
  assert.equal(readFileSync(join(dir, 'unrelated', 'best', 'board.kicad_pcb'), 'utf8'),
    readFileSync(join(dir, 'plain', 'best', 'board.kicad_pcb'), 'utf8'));

  writeFileSync(sidecar(source, '.kicad_pro'), '{}');
  intent.claims = [power];
  writeJson(reviewed, intent);
  const shrink = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, fileURLToPath(new URL('../scripts/shrink.ts', import.meta.url)),
    placement, source, join(dir, 'shrink'), '--intent', reviewed, '--circuit', circuitFile,
    '--axis', 'x', '--edges', 'right', '--min-size', '9x10', '--step', '1', '--tries', '1', '--keep', '1', '--jobs', '1'],
  { encoding: 'utf8', env: { ...process.env, FREEROUTING: join(dir, 'fake-router') }, timeout: 25_000 });
  assert.equal(shrink.status, 0, shrink.stderr);
  const sizes = readJson<{ best: { width: number }; attempts: { width: number; pass: boolean; problem?: string }[] }>(join(dir, 'shrink', 'shrink.json'));
  assert.equal(sizes.best.width, 10);
  const reduced = sizes.attempts.filter(a => a.width < 10);
  assert.ok(reduced.length);
  assert.ok(reduced.every(a => !a.pass && a.problem?.includes('required-width (VCC) failed')));

  rmSync(sidecar(source, '.kicad_pro'));
  const winningBoard = join(dir, 'initial', 'gap0-seed2-routed.kicad_pcb');
  writeFileSync(winningBoard, '0.1');
  writeJson(reviewed, { ...intent, claims: [{ ...power, note: undefined, label: undefined }] });
  const repaired = invoke('initial', ['--intent', reviewed, '--circuit', circuitFile, '--resume']);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(readFileSync(join(dir, 'initial', 'best', 'board.kicad_pcb'), 'utf8'), '0.4');
  assert.equal(report('initial').verified, true);

  const embedded = { keepouts: [{ x0: 1, y0: 1, x1: 3, y1: 3, except: ['C1'] }] };
  writeJson(placement, { ...board, constraints: embedded });
  const tool: Intent['claims'][number] = { id: 'access', kind: 'access', partId: 'C1', entry: 'top',
    purpose: 'tool', priority: 'required', decision: 'accepted', evidence: power.evidence,
    dimensionSource: 'Test tool', envelope: [{ x: -1, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 1 }, { x: -1, y: 1 }] };
  writeJson(reviewed, { ...intent, claims: [tool] });
  const access = invoke('embedded');
  assert.equal(access.status, 0, access.stderr);
  assert.deepEqual(readJson(join(dir, 'embedded', 'constraints.json')), embedded);
  assert.equal(report('embedded').verified, true);
  writeJson(reviewed, { ...intent, claims: [{ ...tool, toleranceMm: 0.1 }] });
  const rechecked = invoke('embedded-recheck');
  assert.equal(rechecked.status, 0, rechecked.stderr);
  assert.equal(calls().at(-1), 'intent_check.py');
  assert.equal(report('embedded-recheck').verified, true);
});

test('interrupted run restores placement and route records and rejects changed configuration', async t => {
  const dir = temporary(t), source = join(dir, 'input.kicad_pcb'), out = join(dir, 'run');
  writeFileSync(source, 'input');
  mkdirSync(out);
  const fast = join(out, 'a-fast.kicad_pcb');
  writeFileSync(fast, 'fast copper');
  const config = { command: 'fake-route', args: ['input.kicad_pcb'], board, inputFiles: { board: source }, tools: { kicad: 'fake' }, settings: { tries: 2 } };
  const module = new URL('../scripts/runs.ts', import.meta.url).href;
  const script = 'import { openRun } from ' + JSON.stringify(module) + '; const run = openRun(' + JSON.stringify(out) + ',' + JSON.stringify(config) +
    '); run.placements.push(' + JSON.stringify(placement()) + '); run.save("placements"); run.stage("screening");' +
    'run.screened.push(' + JSON.stringify({ ...candidates('a')[0], fast: { ...success(15), boardSha256: hash(fast) } }) +
    '); run.save("screened"); process.emit("SIGINT");';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 130, child.stderr);
  assert.equal(readJson<Manifest>(join(out, 'manifest.json')).status, 'interrupted');
  const run = openRun(out, { ...config, resume: true });
  assert.equal(run.manifest.stage, 'screening');
  assert.deepEqual(run.placements, [placement()]);
  const screened = await screen([...run.screened, ...candidates('b')], 2, 0, async j => {
    assert.equal(j.name, 'b');
    return success(4);
  }, j => {
    run.screened.push(j);
    run.save('screened');
  });
  assert.deepEqual(screened.routed.map(j => j.name), ['b', 'a']);
  run.finish('completed');
  assert.throws(() => openRun(out, { ...config, resume: true, settings: { tries: 3 } }), /settings changed/);
  assert.throws(() => openRun(out, { ...config, resume: true, tools: { kicad: 'new' } }), /tool versions/);
  writeFileSync(source, 'different');
  assert.throws(() => openRun(out, { ...config, resume: true }), /inputs changed/);
});

test('resuming adaptive routing charges parallel attempts once and retries interrupted work', t => {
  const dir = temporary(t), source = join(dir, 'source.kicad_pcb'), out = join(dir, 'run');
  writeFileSync(source, 'board');
  const config = { command: 'adaptive-route', args: [], board, inputFiles: { board: source },
    tools: {}, settings: { routeSeconds: 600 } };
  const parameters = { fast: false, preflight: 'report' as const, widths: false, zones: null,
    ground: [], fanout: 'on', threads: 2, timeout: 20, passes: 20, giveUp: null };
  const attempt = { strategy: 'ordinary', settings: parameters, board: 'attempt.kicad_pcb',
    startedAt: 1000, limitSeconds: 200 };
  const run = openRun(out, config);
  writeFileSync(run.path(attempt.board), 'adaptive copper');
  const scored = { ...success(20), boardSha256: hash(run.path(attempt.board)) };
  run.results.push({ name: 'a', variant: 'test', board: 'a.kicad_pcb', result: scored,
    attempts: [{ ...attempt, seconds: 8, result: scored }, { ...attempt, startedAt: 12000, strategy: 'fanout off' }] },
  { name: 'b', variant: 'test', board: 'b.kicad_pcb', attempts: [{ ...attempt, startedAt: 1100 }] });
  run.save('results');
  run.finish('failed');
  const resumed = openRun(out, { ...config, resume: true });
  recoverAttempts(resumed.results, 21000);
  const [a, b] = resumed.results;
  assert.equal(budgetSpent(resumed.results), 20);
  assert.equal(attemptDone(a, 'ordinary'), true);
  assert.equal(attemptDone(a, 'fanout off'), false);
  assert.equal(attemptDone(b, 'ordinary'), false);
  assert.deepEqual(bestAttempt(a)?.result, scored);
  assert.equal(bestAttempt(b), undefined);
  assert.equal(ordinaryBudget(3, 2, 200), 402);
  assert.equal(ordinaryBudget(0, 2, 200), 0);
  const timeout = { failed: true as const, error: 'router failed', exit: 'timeout' };
  a.attempts!.push({ ...attempt, result: timeout }, { ...attempt, result: success(30), finishedSeconds: 5 });
  a.finishedSeconds = 8;
  const failed = { name: 'c', board: '', variant: 'test', result: timeout, attempts: [{ ...attempt, result: timeout }] };
  const data = metrics(board, [], [], [a, b, failed, { ...failed, variant: undefined }]);
  assert.equal(data.faultFreeFullRoutingRate, 0.5);
  assert.equal(data.timeToFirstFaultFreeSeconds, 5);
  assert.equal(data.failedRouteAttempts, 2);
  assert.equal(data.timedOutRouteAttempts, 2);
  resumed.finish('completed');
  writeFileSync(run.path(attempt.board), 'swapped copper');
  const changed = openRun(out, { ...config, resume: true });
  assert.equal(attemptDone(changed.results[0], 'ordinary'), false);
  assert.equal(bestAttempt(changed.results[0]), undefined);
  assert.ok(changed.results[0].result?.failed);
  changed.finish('completed');
  const again = openRun(out, { ...config, resume: true });
  assert.ok(again.results[0].result?.failed);
  again.finish('completed');
});

test('adaptive alternatives keep fault-first winners and leave clearly beaten candidates behind', () => {
  const settings = { fast: false, preflight: 'report' as const, widths: false, zones: null, ground: [], fanout: 'off',
    threads: 2, timeout: 20, passes: 8, giveUp: null };
  const modes = alternatives({ threads: 2, timeout: 20 }, settings, true);
  assert.deepEqual(modes.map(([name]) => name), ['fanout on', 'different passes', 'reference widths', 'thin then widen']);
  assert.equal(modes[0][1].fanoutOverride, 'on');
  assert.equal(modes[1][1].passes, 4);
  assert.equal(modes[3][1].widths, true);
  const outcomes = [success(30, 1), success(100), success(110), success(130), success(20, 4)];
  const jobs = outcomes.map((result, i) => ({ name: String(i), variant: 'test', board: '', result }));
  assert.deepEqual(competitive(jobs).map(j => j.name), ['1', '2', '0']);
  const failed = jobs.map(j => ({ ...j, result: { failed: true as const, error: 'timeout' } }));
  assert.deepEqual(competitive(failed).map(j => j.name), ['0', '1', '2']);
});

test('screening backfills rejects, keeps shortlist order and audits rejects', async () => {
  const ranked = candidates('a', 'b', 'c', 'd'), calls: string[] = [];
  const result = await screen(ranked, 2, 1, async (j, mode) => {
    calls.push(j.name + ':' + mode);
    return j.name === 'a' ? (mode === 'reject' ? reject(1) : success(1, 1)) : success(10);
  }, () => {});
  assert.deepEqual(calls, ['a:reject', 'b:reject', 'c:reject', 'a:report']);
  assert.deepEqual(result.routed.map(j => j.name), ['b', 'c']);
  assert.equal(result.audited, 1);
  assert.equal(result.falseRejections, 0);
});

test('screening falls back to the candidates with the fewest preflight faults', async () => {
  const ranked = candidates('3', '1', '2'), call: string[] = [];
  const result = await screen(ranked, 2, 1, async (j, mode) => {
    if (mode === 'reject') return reject(Number(j.name));
    call.push(j.name);
    return success(Number(j.name), 1);
  }, () => {}, n => assert.equal(n, 2));
  assert.deepEqual(call, ['1', '2']);
  assert.deepEqual(result.routed.map(j => j.name), ['1', '2']);
  assert.equal(result.audited, 1);
});

test('metrics use completed measurements and the chosen owner pin', () => {
  const [a, b] = candidates('a', 'b');
  Object.assign(a, { variant: 'gap', fast: success(4), result: success(8), finishedSeconds: 12, roughRank: 3 });
  Object.assign(b, { variant: 'gap', fast: success(5, 1), rejection: reject(1), result: success(10, 1), audited: true });
  const data = metrics(board, [placement(), placement('b', false)], [a, b], [a, b]);
  assert.equal(data.legalPlacementRate, 0.5);
  assert.equal(data.faultFreeFullRoutingRate, 0.5);
  assert.equal(data.timeToFirstFaultFreeSeconds, 12);
  assert.equal(data.bestScore, 8);
  assert.equal(data.medianScore, 9);
  // C1.1 is assigned to U1.14 (4 mm). The other VCC pin U1.15 is closer (3 mm).
  assert.equal(data.capacitorPadDistanceMm, 4);
  assert.equal(data.capacitorPadDistanceMedianMm, 4);
  assert.equal(data.capacitorPadDistanceP95Mm, 4);
  assert.equal(data.capacitorPadDistanceMaxMm, 4);
  assert.equal(data.worstCapacitorPair, 'C1.1 to U1.14');
  assert.deepEqual([data.eligibleCapacitors, data.assignedCapacitors, data.unresolvedCapacitors], [1, 1, 0]);
  assert.equal(data.roughRankOfFullWinner, 3);
  assert.equal(data.roughRankOfQuickWinner, 3);
  assert.equal(data.utilizationFront, 0.04);
  assert.equal(data.utilizationBack, 0.04);
  assert.equal(data.rejectedCount, 1);
  assert.equal(data.falseRejections, 0);
  assert.equal(data.estimatedRoutingSecondsSaved, 10);
  assert.equal(metrics(board, [], [], []).medianScore, null);
});

test('clean references do not count as generated routing successes', t => {
  const dir = temporary(t), source = join(dir, 'source.kicad_pcb');
  writeFileSync(source, 'board');
  const run = openRun(join(dir, 'run'), { command: 'route-score', args: [], board, inputFiles: { board: source },
    tools: {}, settings: {} });
  run.results.push({ name: 'human', board: source, result: success(1), finishedSeconds: 2 },
    { name: 'comparison', board: source, result: success(2), finishedSeconds: 3 },
    { name: 'gap-seed1', board: source, variant: 'gap', result: success(10, 1), finishedSeconds: 4 });
  run.finish('completed');
  const data = readJson<ReturnType<typeof metrics>>(run.path('metrics.json'));
  assert.equal(data.faultFreeFullRoutingRate, 0);
  assert.equal(data.timeToFirstFaultFreeSeconds, null);
  assert.equal(data.medianScore, 10);
  assert.match(data.referenceRoutes!, /human .*fault-free.*comparison .*fault-free/);
  assert.match(readFileSync(run.path('report.html'), 'utf8'), /reference routes<\/dt><dd>human \(score 1, 0 hard/);
});

test('routing cache restores artifacts, includes tool inputs and options, and skips failures', async t => {
  fakeRouter(t);
  const out = temporary(t), cache = join(out, 'cache'), reference = join(out, 'reference.kicad_pcb');
  const placed = join(out, 'placed.kicad_pcb'), constraints = join(out, 'constraints.json');
  writeFileSync(reference, 'original');
  writeFileSync(placed, 'placement');
  writeFileSync(constraints, '{}');
  writeFileSync(sidecar(reference, '.kicad_pro'), '{}');
  let calls = 0, fails = false;
  const router = async (script: string, args: string[], _timeout?: number, attempts?: number) => {
    if (script === 'apply.py') {
      calls++;
      writeFileSync(args[2], 'placed by fake KiCad');
      return { ok: true, stdout: '', stderr: '' };
    }
    assert.equal(script, 'route.py');
    assert.ok(args.includes('--reference-cache'));
    if (args.includes('--finish-by')) assert.equal(attempts, 1);
    calls++;
    if (fails) return { ok: false, stdout: JSON.stringify({ failed: true, exit: 'timeout', error: 'timeout' }), stderr: '' };
    for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru', '.drc.json']) writeFileSync(sidecar(args[1], ext), ext);
    return { ok: true, stdout: JSON.stringify({ ...success(17), ...(args.includes('--intent') &&
      { intent: [], intentSha256: hash(args[args.indexOf('--intent') + 1]), checkedBoardSha256: hash(args[1]) }) }), stderr: '' };
  };
  const flags = { cache, constraints, zones: 'rebuild', 'ground-net': ['GND', '0V'] };
  const routing = createRouting(out, reference, flags, { run: router });
  const mode = { threads: 1, timeout: 20, fast: true };
  const file = (n: number) => join(out, 'routed-' + n + '.kicad_pcb');
  await routing.route(placed, file(1), { ...mode, deadline: performance.now() + 210_000 });
  assert.equal((await routing.route(placed, file(2), mode)).cached, true);
  const deadline = performance.now() + 1000;
  const skipped = await routing.route(placed, file(15), { ...mode, deadline, fanoutOverride: 'on' });
  assert.ok(skipped.failed && skipped.budgetExpired);
  assert.ok(!existsSync(file(15)));
  assert.equal((await routing.route(placed, file(16), { ...mode, deadline })).cached, true);
  assert.equal(calls, 1);
  for (const ext of ['.kicad_pcb', '.kicad_pro', '.kicad_dru', '.drc.json']) assert.ok(existsSync(sidecar(file(2), ext)));
  await routing.route(placed, file(3), { ...mode, timeout: 21 });
  writeFileSync(placed, 'other placement');
  await routing.route(placed, file(4), mode);
  writeFileSync(constraints, '{"changed":true}');
  await createRouting(out, reference, flags, { run: router }).route(placed, file(5), mode);
  writeFileSync(sidecar(reference, '.kicad_dru'), '(version 1)');
  await createRouting(out, reference, flags, { run: router }).route(placed, file(6), mode);
  assert.equal(calls, 5);
  fails = true;
  const rejected = createRouting(out, reference, { ...flags, zones: 'preserve' }, { run: router });
  await rejected.route(placed, file(7), mode);
  await rejected.route(placed, file(8), mode);
  assert.equal(calls, 7);
  fails = false;
  const different = { ...mode, threads: 2 };
  await Promise.all([rejected.route(placed, file(9), different), rejected.route(placed, file(10), different)]);
  assert.equal((await rejected.route(placed, file(11), different)).cached, true);
  assert.equal(calls, 9);
  const pins = [false, true];
  await rejected.apply(reference, join(out, 'poses.json'), file(12), board, poses, pins);
  await rejected.apply(reference, join(out, 'poses.json'), file(13), board, poses, pins);
  assert.equal(calls, 10);
  await rejected.apply(reference, join(out, 'poses.json'), file(14), board, poses, [true, false]);
  assert.equal(calls, 11);

  const check: CompiledIntent['checks'][number] = { id: 'owner', kind: 'decoupling', decision: 'accepted', evidence: [{ source: 'designer' }],
    capacitor: { partId: 'C1', pad: '1' }, target: { partId: 'U1', pad: '14' }, net: 'VCC', targetMm: 3 };
  const compiled: CompiledIntent = { version: 1, digest: '', circuit: '', grouping: false, coverage: [], checks: [check],
    diagnostics: [], owners: [], rejectedOwners: [], groups: [], rejectedGroups: [], relations: [] };
  const intentFile = join(out, 'intent.compiled.json');
  const both = (n: number) => {
    writeJson(intentFile, compiled);
    return createRouting(out, reference, { ...flags, fanout: 'both' }, { run: router, intent: { compiled, file: intentFile } })
      .route(placed, file(n), mode);
  };
  await both(17);
  check.note = 'reviewed';
  assert.equal((await both(18)).cached, true);
  check.targetMm = 4;
  assert.equal((await both(19)).cached, undefined);
  check.priority = 'required';
  assert.equal((await both(20)).cached, undefined);
  assert.equal((await both(21)).cached, true);
  assert.equal(calls, 14);
});

test('routing rejects changed and legacy cache artifacts and repairs the entry', async t => {
  fakeRouter(t);
  const dir = temporary(t), cache = join(dir, 'cache'), source = join(dir, 'input.kicad_pcb');
  const target = join(dir, 'target.kicad_pcb');
  writeFileSync(source, 'input');
  const options = { threads: 1, timeout: 20 };
  const routing = createRouting(dir, source, { cache }, { run: async (_, args) => {
    writeFileSync(args[1], 'fresh copper');
    return { ok: true, stdout: JSON.stringify(success(10)), stderr: '' };
  } });
  await routing.route(source, target, options);
  const entry = join(cache, readdirSync(cache)[0]), result = join(entry, 'result.json');
  writeFileSync(join(entry, 'board.kicad_pcb'), 'swapped copper');
  assert.equal((await routing.route(source, target, options)).cached, undefined);
  assert.equal(readFileSync(target, 'utf8'), 'fresh copper');
  assert.equal((await routing.route(source, target, options)).cached, true);
  writeJson(result, success(10));
  assert.equal((await routing.route(source, target, options)).cached, undefined);
  assert.equal((await routing.route(source, target, options)).cached, true);
});

test('measurements made with a changed intent snapshot cannot pass or populate the cache', async t => {
  fakeRouter(t);
  const dir = temporary(t), source = join(dir, 'input.kicad_pcb'), target = join(dir, 'target.kicad_pcb');
  const file = join(dir, 'intent.compiled.json');
  const check = { id: 'isolation', kind: 'isolation', decision: 'accepted', evidence: [], priority: 'required',
    nets: ['VCC'], purpose: 'noise', distanceMm: 1 } as const;
  const compiled: CompiledIntent = { version: 1, digest: 'reviewed', circuit: '', grouping: false,
    checks: [{ ...check, nets: [...check.nets], evidence: [] }],
    coverage: [{ claim: check.id, kind: check.kind, priority: check.priority, check: 'supported',
      placement: 'unsupported', routing: 'not-applicable' }],
    diagnostics: [], owners: [], rejectedOwners: [], groups: [], rejectedGroups: [], relations: [] };
  const passed = { claim: check.id, kind: check.kind, what: 'VCC', basis: 'routed', priority: 'required', status: 'passed' };
  writeFileSync(source, 'input');
  writeJson(file, compiled);
  let changed = true;
  const routing = createRouting(dir, source, { cache: join(dir, 'cache') }, { intent: { file, compiled }, run: async (script, args) => {
    if (changed) writeJson(file, { ...compiled, checks: [{ ...check, distanceMm: 0.1 }] });
    if (script === 'intent_check.py') return { ok: true, stderr: '',
      stdout: JSON.stringify({ board: hash(args[0]), intentSha256: hash(file), rows: [passed] }) };
    writeFileSync(args[1], 'copper');
    return { ok: true, stderr: '', stdout: JSON.stringify({ ...success(10), intentSha256: hash(file),
      checkedBoardSha256: hash(args[1]), intent: [passed] }) };
  } });
  const route = () => routing.route(source, target, { threads: 1, timeout: 20 });
  const fresh = await route();
  assert.equal(fresh.intent, undefined);
  assert.deepEqual(fresh.intentRequired, { failed: 0, unverified: 1 });
  const plain = createRouting(dir, source, { cache: join(dir, 'cache') }, { run: async (_, args) => {
    writeFileSync(args[1], 'copper');
    return { ok: true, stdout: JSON.stringify(success(10)), stderr: '' };
  } });
  await plain.route(source, target, { threads: 1, timeout: 20 });
  for (const pass of [false, true]) {
    writeJson(file, compiled);
    changed = !pass;
    const reused = await route();
    assert.equal(reused.cached, undefined);
    assert.equal(reused.intentRequired?.unverified, pass ? 0 : 1);
  }
  assert.equal((await route()).cached, true);
});
