import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { toWorld } from '../src/engine/geometry.ts';
import type { Board } from '../src/engine/types.ts';
import { loadBoard } from '../scripts/board.ts';
import { place } from '../scripts/place-worker.ts';
import { layoutMeasures, profilePlan, profiles, rankProfile, selectLayouts, tradeoffTable } from '../scripts/profiles.ts';
import type { ProfileName } from '../scripts/profiles.ts';
import { compareRoutes } from '../scripts/ranking.ts';
import type { RouteScore } from '../scripts/routing.ts';
import { openRun } from '../scripts/runs.ts';

const fixturePath = fileURLToPath(new URL('../boards/esp32.json', import.meta.url));
const fixture: Board = JSON.parse(readFileSync(fixturePath, 'utf8'));
const { board, compiled } = loadBoard(fixture);
const flags = { profile: [], variant: [], weight: [] };
const route = (extra: Partial<RouteScore> = {}): RouteScore => ({
  score: 115, track_mm: 100, vias: 3, hard: 0, violations: 0, unrouted: 0, hot: [], via_positions: [], ...extra,
});
const movement = (mm: number) => board.starts.human.map((p, i) => i === 0 ? { ...p, x: p.x + mm } : p);
const row = (name: string, mm: number, result = route(), area = 100) => ({
  name, poses: movement(mm), result, measures: {
    area, meanMove: mm / board.parts.length, maxMove: mm, meanDisplacement: mm / board.parts.length, maxDisplacement: mm,
  },
});

test('implicit balanced keeps the original search defaults and rank order', () => {
  const plan = profilePlan(flags);
  assert.equal(plan.enabled, false);
  assert.equal(plan.count, 1);
  assert.deepEqual(plan.names, ['balanced']);
  assert.deepEqual(plan.variants.map(({ variant, start, settings, refine }) => [variant, start, settings, refine]), [
    ['gap0', 'human', { gap: 0 }, undefined], ['gap0.3', 'human', { gap: 0.3 }, undefined],
    ['gap0.6', 'human', { gap: 0.6 }, undefined],
  ]);
  const rows = [row('a', 1, route({ score: 110, critical_score: 130 })), row('b', 2, route({ critical_score: 120 })),
    row('c', 3, route({ unrouted: 1, score: 1 }))];
  for (const critical of [false, true]) {
    const input = critical ? rows : rows.map(r => ({ ...r, result: { ...r.result, critical_score: undefined } }));
    assert.deepEqual(rankProfile('balanced', input, profilePlan({ ...flags, critical }).weighted('balanced')),
      [...input].sort((a, b) => compareRoutes(a.result, b.result)));
  }
});

test('faults outrank every preference', () => {
  const rows = [row('clean', 5, route(), 500), row('open', 4, route({ unrouted: 1, score: 4 }), 400),
    row('violation', 3, route({ violations: 1, score: 3 }), 300), row('hard', 2, route({ hard: 1, score: 2 }), 200),
    { ...row('failed', 1, route(), 100), result: { failed: true as const, error: 'test' } }];
  for (const profile of Object.keys(profiles) as ProfileName[]) {
    assert.deepEqual(rankProfile(profile, [...rows].reverse(), true).map(r => r.name), rows.map(r => r.name));
  }
});

test('routed required checks break fault ties in every profile and optional checks affect only intent rank', () => {
  const failed = row('required miss', 1, route({ score: 10, track_mm: 10, vias: 0, intentRequired: { unverified: 1, failed: 1 } }), 10);
  const passed = row('required pass', 5, route({ intentRequired: { unverified: 0, failed: 0 } }));
  const open = row('open', 0, { ...passed.result, unrouted: 1 });
  for (const name of Object.keys(profiles) as ProfileName[]) {
    assert.deepEqual(rankProfile(name, [open, failed, passed], true).map(r => r.name), ['required pass', 'required miss', 'open']);
  }
  const wishes = [row('short', 0, route({ score: 10, intent: [
    { claim: 'width', kind: 'power', priority: 'moderate', basis: 'routed', what: 'VCC', status: 'failed' },
  ] })), row('wide', 0, route({ score: 20, intent: [
    { claim: 'width', kind: 'power', priority: 'moderate', basis: 'routed', what: 'VCC', status: 'passed' },
  ] }))];
  assert.equal(rankProfile('intent', wishes, false)[0].name, 'wide');
  assert.equal(rankProfile('balanced', wishes, false)[0].name, 'short');
});

test('profile variants share work and explicit flags override defaults', () => {
  const shared = profilePlan({ ...flags, profile: ['balanced', 'low-cost', 'compact'] });
  assert.equal(shared.count, 3);
  assert.equal(shared.variants.length, 5);
  assert.deepEqual(shared.variants[0].profiles, ['balanced', 'low-cost', 'compact']);
  assert.equal(profilePlan({ ...flags, profile: ['preserve'] }).variants[0].refine?.stay, 1);
  assert.deepEqual(profilePlan({ ...flags, profile: ['compact', 'mechanical'], start: 'random', variant: ['own:gap=0.7,grouping=0'] }).variants,
    [{ variant: 'own', start: 'random', settings: { gap: 0.7, grouping: 0 }, refine: undefined, profiles: ['compact', 'mechanical'] }]);
  assert.deepEqual(profilePlan({ ...flags, profile: ['compact'], gaps: '0.8' }).variants.map(v => v.settings), [{ gap: 0.8 }]);
  const signal = profilePlan({ ...flags, profile: ['balanced', 'signal'], 'no-critical': true });
  assert.equal(signal.weighted('signal'), false);
  assert.equal(signal.variants.length, 3);
  assert.equal(profilePlan({ ...flags, profile: ['signal'] }).weighted('signal'), true);
  assert.throws(() => profilePlan({ ...flags, profile: ['small'] }), /unknown --profile/);
  assert.throws(() => profilePlan({ ...flags, profile: ['balanced', 'balanced'] }), /unique/);
  assert.throws(() => profilePlan({ ...flags, gaps: '0', variant: ['manual'] }), /cannot be combined/);
  assert.throws(() => profilePlan({ ...flags, weight: ['USB*=2'], 'no-critical': true }), /conflicts/);
});

test('low-cost tolerates some extra track, and preserve requires a lower score at equal fault rank', () => {
  const rows = [row('long', 0.5, route({ track_mm: 130, vias: 0, score: 130 })),
    row('short', 4), row('fewer-vias', 2, route({ track_mm: 109, vias: 2, score: 119 }))];
  assert.deepEqual(rankProfile('low-cost', rows, false).map(r => r.name), ['fewer-vias', 'short', 'long']);
  const preserve = profilePlan({ ...flags, profile: ['preserve'] });
  const choices = selectLayouts(board, rows, preserve, route({ score: 120 }));
  assert.equal(choices.layouts[0].row.name, 'fewer-vias');
  assert.deepEqual(selectLayouts(board, rows, preserve, route({ score: 100 })).unavailable, ['preserve']);
  assert.deepEqual(selectLayouts(board, rows, preserve).layouts, []);
});

test('preserve accepts better fault rank regardless of routing score', () => {
  const preserve = profilePlan({ ...flags, profile: ['preserve'] });
  const repaired = row('repaired', 3, route({ score: 150 }));
  const open = row('open', 1, route({ score: 90, unrouted: 1 }));
  const original = route({ score: 100, unrouted: 1 });
  assert.equal(selectLayouts(board, [open, repaired], preserve, original).layouts[0].row, repaired);
  assert.deepEqual(selectLayouts(board, [open], preserve, route({ score: 100 })).unavailable, ['preserve']);
});

test('preserve final selection counts the body center and corner travel from rotation', () => {
  const body = { x0: -1, y0: -1, x1: 3, y1: 1 };
  const offset = { ...board, parts: [{ ...board.parts[0], body }, ...board.parts.slice(1)] };
  const measure = layoutMeasures(offset, compiled);
  const rows = [row('translated', 1), row('rotated', 0)];
  rows[1].poses = rows[1].poses.map((p, i) => i === 0 ? { ...p, rot: p.rot + 270 } : p);
  for (const r of rows) r.measures = { ...r.measures, ...measure(r.poses) };
  assert.equal(rows[1].measures.maxMove, 0);
  assert.ok(Math.abs(rows[1].measures.maxDisplacement - (Math.SQRT2 + Math.PI / 2 * Math.sqrt(5))) < 1e-9);
  const preserve = profilePlan({ ...flags, profile: ['preserve'] });
  assert.equal(rankProfile('preserve', rows, false)[0].name, 'rotated');
  assert.equal(selectLayouts(offset, rows, preserve, route({ score: 120 })).layouts[0].row.name, 'translated');
});

test('alternatives give each profile a turn and exclude near duplicates and worse faults', () => {
  const rows = [row('lead', 0, route({ score: 100 }), 100), row('near', 0.001, route({ score: 101 }), 101),
    row('balanced', 4, route({ score: 103 }), 200), row('compact', 8, route({ score: 105 }), 102),
    row('faulty', 12, route({ score: 1, violations: 1 }), 1)];
  const plan = profilePlan({ ...flags, profile: ['balanced', 'compact'] }, 4);
  assert.deepEqual(selectLayouts(board, rows, plan).layouts.map(({ profile, row }) => [profile, row.name]),
    [['balanced', 'lead'], ['compact', 'compact'], ['balanced', 'balanced']]);
  assert.equal(selectLayouts(board, rows, { ...plan, count: 1 }).layouts.length, 1);
  assert.equal(selectLayouts(board, rows.map(r => ({ ...r, result: { ...r.result, violations: 1 } })), plan).layouts.length, 1);
});

test('occupied area follows a quarter turn and the table omits absent metrics', () => {
  const measure = layoutMeasures(board, compiled), original = measure(board.starts.human);
  const frame = { x: 0, y: 0, rot: 90 };
  const turned = measure(board.starts.human.map(p => ({ ...toWorld(frame, p.x, p.y), rot: p.rot + frame.rot })));
  assert.ok(Math.abs(turned.area - original.area) < 1e-8);
  assert.equal(original.meanMove, 0);
  assert.equal(original.maxMove, 0);
  const { headers } = tradeoffTable([{ label: 'balanced', file: 'best/board.kicad_pcb', ...original, unmet: undefined, track: 100, vias: 3 }]);
  assert.ok(!headers.includes('Critical (mm)'));
  assert.ok(!headers.includes('Unmet wishes'));
  assert.ok(headers.includes('Mean translation (mm)'));
  assert.ok(headers.includes('Mean displacement (mm)'));
});

test('profile results appear in the run report and profile changes prevent resume', t => {
  const out = mkdtempSync(join(tmpdir(), 'rubberband-profile-test-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const config = { command: 'route-score', args: [], board, inputFiles: { board: fixturePath }, tools: {} };
  const legacy = openRun(join(out, 'legacy'), { ...config, settings: {} });
  legacy.finish('completed');
  assert.doesNotMatch(readFileSync(legacy.path('report.html'), 'utf8'), /Selected layouts/);

  const settings = { profiles: ['compact', 'balanced'], alternatives: 3 };
  const run = openRun(join(out, 'profiles'), { ...config, settings });
  const best = { name: 'gap0-seed1', variant: 'gap0', board: 'best/board.kicad_pcb', result: route() };
  run.setLayouts({ rows: [{ ...row('test', 2).measures, label: 'compact / ' + best.name, file: best.board, track: 100, vias: 3 }],
    notes: ['1 of 3 distinct layouts found.'] }, best);
  run.finish('completed');
  const html = readFileSync(run.path('report.html'), 'utf8');
  assert.match(html, /href="best\/board\.kicad_pcb">compact \/ gap0-seed1/);
  assert.match(html, /1 of 3 distinct layouts found/);
  assert.match(html, /best score<\/dt><dd>115/);
  assert.doesNotMatch(html, /Critical \(mm\)/);
  assert.throws(() => openRun(join(out, 'profiles'), { ...config, resume: true, settings: { ...settings, profiles: ['balanced', 'compact'] } }), /settings changed/);
});

test('preserve keeps connectors in place and moves the rest only a little', () => {
  const { pinned } = loadBoard(fixture), human = board.starts.human;
  const { settings, refine } = profilePlan({ ...flags, profile: ['preserve'] }).variants[0];
  const placed = place({ board, start: human, seed: 1, settings, pinned, refine }, compiled);
  assert.ok(placed.legal);
  const moves = placed.poses.map((p, i) => Math.hypot(p.x - human[i].x, p.y - human[i].y));
  assert.ok(moves.some(mm => mm > 0.05));
  assert.ok(moves.reduce((a, b) => a + b) / moves.length < 1);
  board.parts.forEach((p, i) => { if (p.connector) assert.ok(moves[i] < 1e-6); });
});
