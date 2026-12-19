import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Circuit } from '../src/engine/circuit.ts';
import { compileIntent, intentErrors } from '../src/engine/compile-intent.ts';
import { compareIntent, evaluateIntent, missedRequired, summarizeIntent } from '../src/engine/evaluate-intent.ts';
import { intentSchema, validateIntent } from '../src/engine/intent-schema.ts';
import type { Claim, DecouplingClaim, Intent, IntentDiagnostic } from '../src/engine/intent.ts';
import { partRoles, resolveCapacitorPins } from '../src/engine/roles.ts';
import { roleLinks, roleWishes } from '../src/engine/role-wishes.ts';
import { Sim } from '../src/engine/sim.ts';
import type { Board, Pad, Part, Pose } from '../src/engine/types.ts';
import { place } from '../scripts/place-worker.ts';
import { applyReview, mergeReview } from '../scripts/intent-review.ts';
import { reviewer } from '../src/engine/review-intent.ts';
import { layoutMeasures, rankProfile } from '../scripts/profiles.ts';
import { compileConstraints } from '../src/engine/constraints.ts';
import { effectiveChecks, routedIntentReport, scoreRoutedIntent } from '../scripts/routed-intent.ts';
import type { RouteIntent } from '../scripts/routed-intent.ts';

const at = (x: number, y: number, rot = 0): Pose => ({ x, y, rot });
const pad = (num: string, net: string, x = 0): Pad => ({ num, net, x, y: 0, w: 0.3, h: 0.3 });
const part = (id: string, ref: string, pads: Pad[]): Part =>
  ({ id, ref, value: ref[0] === 'C' ? '100n' : '', pads, side: 'F', locked: false, body: { x0: -1, y0: -1, x1: 2, y1: 1 } });
const chip = (id: string, ref: string) => part(id, ref, [pad('1', 'VDD'), pad('2', 'S1', 0.5), pad('3', 'GND', 1), pad('4', 'VDD', 1.5)]);
const cap = (id: string, ref: string) => part(id, ref, [pad('1', 'VDD'), pad('2', 'GND', 1)]);

/** C1 and C2 both sit next to U1. Every reference C9 is a duplicate. */
function design(): Board {
  return { name: 'Two chips', outline: [at(0, 0), at(40, 0), at(40, 24), at(0, 24)],
    parts: [chip('u1', 'U1'), chip('u2', 'U2'), cap('c1', 'C1'), cap('c2', 'C2'), cap('c3', 'C9'), cap('c4', 'C9')],
    starts: { human: [at(8, 8), at(30, 8), at(8, 12), at(8, 15), at(26, 12), at(30, 15)] } };
}
const circuitOf = (b: Board): Circuit => ({ format: 'rubberband-circuit', version: 1, name: b.name, sources: { board: 'x' }, digest: 'd1', facts: 'f1',
  parts: b.parts.map((p, i) => ({ id: p.id, ref: p.ref, value: p.value, side: p.side, locked: false, pose: b.starts.human[i], body: p.body, path: '', match: 'missing', symbols: [],
    pads: p.pads.map(({ num, net, x, y, w, h, id }) => ({ num, net, x, y, w, h, ...(id ? { id } : {}) })) })),
  nets: [...new Set(b.parts.flatMap(p => p.pads.map(q => q.net)))].map(name => ({ name, pads: 1 })), wires: [], sheets: [], repeats: [],
  board: { outline: b.outline, holes: [], edgeClearance: 0, copperLayers: ['F.Cu', 'B.Cu'], rules: { track: 0.2, clearance: 0.2, via: 0.6 }, keepouts: [] },
  unknown: [], diagnostics: [] });
const evidence: Claim['evidence'] = [{ source: 'designer' }];
const owns = (capacitor: string, chip: string, pad = '1', more: Partial<DecouplingClaim> = {}): DecouplingClaim => ({ id: capacitor + '-' + chip, kind: 'decoupling',
  decision: 'accepted', evidence, capacitor: { partId: capacitor, pad: '1' }, target: { partId: chip, pad }, net: 'VDD', ...more });
const intent = (...claims: Claim[]): Intent => ({ format: 'rubberband-intent', version: 1, circuit: { name: 'x', digest: 'd1', facts: 'f1' }, claims });
const codes = (b: Board, ...claims: Claim[]) => intentErrors(compileIntent(b, circuitOf(b), intent(...claims))).map(d => d.code);
const ownerRefs = (b: Board) => partRoles(b).flatMap((r, i) => (r.pins ?? []).map(p => b.parts[i].id + ' ' + b.parts[p.target.part].id + '.' + b.parts[p.target.part].pads[p.target.pad].num)).sort();

test('placement and saved-board distance checks share target and tolerance cases', () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/intent-distance.json', import.meta.url), 'utf8'));
  for (const { kind, relation, measuredMm, targetMm, toleranceMm, status, overTolerance } of cases) {
    const b = design();
    const claim: Claim = kind === 'decoupling' ? owns('c1', 'u1', '1', { targetMm, toleranceMm, priority: 'required' }) :
      { id: 'r', kind, relation, purpose: 'test', a: { partId: 'c1', pad: '1' }, b: { partId: 'u1', pad: '1' },
        evidence, decision: 'accepted', priority: 'required', targetMm, toleranceMm };
    b.intent = compileIntent(b, circuitOf(b), intent(claim));
    const poses = b.starts.human.map((p, i) => i === 0 ? at(0, 0) : i === 2 ? at(measuredMm, 0) : p);
    const [row] = evaluateIntent(b, poses);
    assert.equal(row.measuredMm, measuredMm);
    assert.equal(row.status, status);
    assert.ok(Math.abs(row.penalty! - overTolerance ** 2) < 1e-12);
  }
});

test('routed owner and relationship checks affect verification and cache keys', () => {
  const b = design(), circuit = circuitOf(b);
  const owner = owns('c1', 'u1', '1', { targetMm: 4, priority: 'required' });
  const link: Claim = { id: 'link', kind: 'relationship', relation: 'near', purpose: 'test', a: owner.capacitor, b: owner.target,
    evidence, decision: 'accepted', priority: 'required', targetMm: 4 };
  const compiled = (...claims: Claim[]) => compileIntent(b, circuit, intent(...claims));
  const initial = b.intent = compiled(owner, link);
  const keys = (...claims: Claim[]) => effectiveChecks(compiled(...claims));
  assert.deepEqual(keys({ ...owner, note: 'reviewed', label: 'bypass' }, { ...link, label: 'placement' }), effectiveChecks(initial));
  assert.notDeepEqual(keys({ ...owner, target: { ...owner.target, pad: '4' } }, link), effectiveChecks(initial));
  assert.notDeepEqual(keys(owner, { ...link, targetMm: 3 }), effectiveChecks(initial));
  assert.equal(routedIntentReport(b, b.starts.human, {}).verified, false);
  const routed = scoreRoutedIntent<RouteIntent>({ intent: initial.checks.map(c => ({ claim: c.id, kind: c.kind, basis: 'routed',
    what: c.id, priority: 'moderate', status: 'passed' })) }, initial);
  assert.deepEqual(routed.intentRequired, { failed: 0, unverified: 0 });
  assert.equal(routedIntentReport(b, b.starts.human, routed).verified, true);
});

test('an accepted owner replaces the nearest chip, survives reordering and duplicate references', () => {
  const b = design(), claims = [owns('c2', 'u2', '4'), owns('c3', 'u1')];
  assert.ok(ownerRefs(b).includes('c2 u1.4'));
  const before = { ...b, intent: compileIntent(b, circuitOf(b), intent(...claims)) };
  assert.deepEqual(intentErrors(before.intent), []);
  assert.ok(ownerRefs(before).includes('c2 u2.4') && ownerRefs(before).includes('c3 u1.1'));
  const measured = resolveCapacitorPins(before, b.starts.human).capacitors.find(c => c.part === 3)!;
  assert.deepEqual(measured.target, { part: 1, pad: 3 });
  assert.equal(measured.distance, Math.hypot(30 + 1.5 - 8, 8 - 15));
  const order = [4, 1, 5, 0, 3, 2];
  const moved = { ...b, parts: order.map(i => ({ ...b.parts[i], pads: [...b.parts[i].pads].reverse() })), starts: { human: order.map(i => b.starts.human[i]) } };
  const after = { ...moved, intent: compileIntent(moved, circuitOf(b), intent(...claims)) };
  assert.deepEqual(ownerRefs(after).filter(s => /^c[23]/.test(s)), ['c2 u2.4', 'c3 u1.1']);
  assert.ok(new Sim(after, after.starts.human).bands().some(q => after.parts[q.a.part].id === 'c2' && after.parts[q.b.part].id === 'u2'));
});

test('rejected owners stay away, overrides stay in force, and proposals do nothing', () => {
  const b = design(), compiled = (...claims: Claim[]) => ({ ...b, intent: compileIntent(b, circuitOf(b), intent(...claims)) });
  const none = ['1', '4'].flatMap(p => ['u1'].map(u => owns('c1', u, p, { id: u + p, decision: 'rejected' })));
  assert.ok(ownerRefs(compiled(...none)).some(s => s.startsWith('c1 u2')));
  assert.deepEqual(ownerRefs(compiled(owns('c2', 'u2', '4', { decision: 'proposed' }), owns('c1', 'u2', '1', { decision: 'deferred' }))), ownerRefs(b));
  b.constraints = { roles: { C2: 'none' } };
  const off = compiled(owns('c2', 'u2'));
  assert.ok(!ownerRefs(off).some(s => s.startsWith('c2')));
  assert.equal(off.intent.diagnostics[0].code, 'overridden');
});

test('simulator fallbacks and schematic hints skip rejected capacitor pins', () => {
  const b = design();
  b.schematic = { owners: [{ part: 2, pin: 0, owner: 0, ownerPin: 0 }], near: [], sheets: [] };
  const rejected = ['u1', 'u2'].flatMap(u => ['1', '4'].map(p => owns('c1', u, p, { id: u + p, decision: 'rejected' })));
  for (const large of [false, true]) {
    if (large) for (let i = 0; i < 30; i++) {
      b.parts.push(part('tp' + i, 'TP' + i, [pad('1', 'VDD')]));
      b.starts.human.push(at(20, 20));
    }
    const bands = (claims: Claim[]) => {
      const compiled = compileIntent(b, circuitOf(b), intent(...claims), { grouping: true });
      assert.deepEqual(intentErrors(compiled), []);
      return new Sim({ ...b, intent: compiled }, b.starts.human).bands().filter(r => r.kind === 'decap' && r.a.part === 2);
    };
    assert.ok(bands([]).some(r => r.b.part === 0 && r.b.pad === 0));
    assert.ok(bands(rejected.slice(0, 1)).every(r => r.b.part !== 0 || r.b.pad !== 0));
    assert.deepEqual(bands(rejected), []);
  }
});

test('claims that no longer fit the circuit are errors', () => {
  const b = design(), circuit = circuitOf(b);
  assert.deepEqual(codes(b, owns('c1', 'u2', '3')), ['net-mismatch']);
  assert.deepEqual(codes(b, owns('c1', 'u2', '9')), ['pad-missing']);
  assert.deepEqual(codes(b, owns('zz', 'u2')), ['part-missing']);
  assert.deepEqual(codes(b, owns('c1', 'u2'), owns('c1', 'u1')), ['conflict']);
  assert.deepEqual(codes(b, owns('c1', 'u2'), owns('c1', 'u2', '1', { id: 'no', decision: 'rejected' })), ['conflict']);
  assert.deepEqual(codes(b, owns('c1', 'u2', '1', { targetMm: 900 })), ['impossible']);
  assert.deepEqual(codes(b, owns('c1', 'u2', '1', { priority: 'required', evidence: [{ source: 'model' }] })), ['needs-designer']);
  const reviewed = intent(owns('c1', 'u2'));
  assert.equal(intentErrors(compileIntent(b, { ...circuit, digest: 'd2' }, reviewed)).length, 0);
  assert.equal(intentErrors(compileIntent(b, { ...circuit, digest: 'd2', facts: 'f2' }, reviewed))[0].code, 'stale');
  const other = design();
  other.parts[1].pads[0].net = 'VBAT';
  assert.deepEqual(intentErrors(compileIntent(other, circuit, reviewed)).map(d => d.code), ['board-mismatch']);
});

test('repeated pad numbers need a pad UUID or an explicit choice', () => {
  const b = design();
  b.parts[1].pads[3].num = '1';
  assert.deepEqual(codes(b, owns('c2', 'u2')), ['pad-ambiguous']);
  const any = compileIntent(b, circuitOf(b), intent(owns('c2', 'u2', '1', { target: { partId: 'u2', pad: '1', equivalent: true } })));
  assert.deepEqual(any.owners[0].targets.map(t => t.pad), [0, 3]);
  b.parts[1].pads[3].id = 'p4';
  const one = compileIntent(b, circuitOf(b), intent(owns('c2', 'u2', '1', { target: { partId: 'u2', pad: '1', padId: 'p4' } })));
  assert.deepEqual(one.owners[0].targets.map(t => t.pad), [3]);
});

test('a known mismatching pad UUID cannot resolve by number or geometry', () => {
  const b = design();
  b.parts[1].pads[0].id = 'circuit-pad';
  const circuit = circuitOf(b);
  const review = intent(owns('c2', 'u2', '1', { target: { partId: 'u2', pad: '1', padId: 'circuit-pad' } }));
  b.parts[1].pads[0].id = 'other-pad';
  const [error] = intentErrors(compileIntent(b, circuit, review));
  assert.equal(error.code, 'board-mismatch');
  assert.match(error.message, /pad UUID/);
  delete b.parts[1].pads[0].id;
  assert.deepEqual(intentErrors(compileIntent(b, circuit, review)), []);
});

test('groups form a tree with one group per part at each level, and replace heuristic groups', () => {
  const b = design();
  const group = (id: string, members: string[], more = {}): Claim => ({ id, kind: 'group', name: id, decision: 'accepted', evidence, members, ...more });
  assert.deepEqual(codes(b, group('a', ['u1', 'c1', 'c2']), group('b', ['u1', 'c1'], { parent: 'a' })), []);
  assert.deepEqual(codes(b, group('a', ['u1', 'c1']), group('b', ['u2', 'c1'])), ['overlap']);
  assert.ok(codes(b, group('a', ['u1', 'c1'], { parent: 'b' }), group('b', ['u2', 'c2'], { parent: 'a' })).every(c => c === 'cyclic-parent'));
  const review = intent(group('a', ['u1', 'c1'], { cohesion: 'tight' }), owns('c2', 'u2'));
  const withGrouping = (grouping: boolean) => ({ ...b, intent: compileIntent(b, circuitOf(b), review, { grouping }) });
  const on = withGrouping(true), off = withGrouping(false);
  assert.deepEqual(roleWishes(on, [{ role: 'power-stage', reason: '', group: 0 }, { role: 'other', reason: '' }, { role: 'power-stage', reason: '', group: 0 }]).map(w => w.name), ['a']);
  assert.deepEqual(roleWishes(off, partRoles(off)).filter(w => w.name === 'a'), []);
  assert.ok(roleLinks(off, partRoles(off)).some(l => l.reviewed && l.a.part === 3 && l.b.part === 1));
});

test('review decisions use claim IDs even for claims about the same relationship', () => {
  const b = design(), circuit = circuitOf(b);
  const rail: Claim = { id: 'rail', kind: 'power', decision: 'accepted', evidence, priority: 'required',
    net: 'VDD', purpose: 'supply', width: { minimumMm: 1 }, source: { partId: 'u1', pad: '1' } };
  const branch: Claim = { ...rail, id: 'branch', width: { minimumMm: 0.2 }, source: { partId: 'u2', pad: '1' } };
  const keepAway: Claim = { id: 'isolate', kind: 'isolation', decision: 'accepted', evidence,
    nets: ['VDD'], from: ['GND'], purpose: 'noise', distanceMm: 1 };
  const alternative: Claim = { ...keepAway, id: 'more-room', decision: 'deferred', distanceMm: 2 };
  const review = intent(rail, branch, keepAway, alternative);
  const actions = reviewer(review, circuit);
  actions.decide(branch, 'deferred');
  actions.edit(keepAway, { ...keepAway, distanceMm: 1.5 });
  assert.deepEqual(Object.fromEntries(review.claims.map(c => [c.id, c.decision])),
    { rail: 'accepted', branch: 'deferred', isolate: 'accepted', 'more-room': 'deferred' });
  for (const fresh of [
    { ...branch, id: 'new-width', source: rail.source, decision: 'proposed' as const },
    { ...branch, id: 'new-terminal', width: rail.width, decision: 'proposed' as const },
  ]) assert.ok(mergeReview(intent(fresh), circuit, intent(rail)).claims.some(c => c.id === fresh.id));
  assert.deepEqual(mergeReview(intent(branch), circuit, intent(rail)).claims.map(c => [c.id, c.decision]),
    [['branch', 'accepted'], ['rail', 'accepted']]);
});

test('editing a capacitor owner carries its ID forward and keeps rejected assignments', () => {
  const b = design(), circuit = circuitOf(b);
  const owner = owns('c1', 'u1');
  const rejected = owns('c1', 'u2', '1', { decision: 'rejected' });
  const review = intent(owner, rejected);
  reviewer(review, circuit).edit(owner, { ...owner, target: { partId: 'u2', pad: '4' } });
  const proposals = intent({ ...owner, id: 'old-pin', decision: 'proposed' }, { ...rejected, id: 'rejected-pin', decision: 'proposed' });
  const retained = mergeReview(proposals, circuit, review).claims;
  assert.deepEqual(retained.map(c => [c.id, c.decision]), [[owner.id, 'accepted'], [rejected.id, 'rejected']]);
  assert.equal(retained[0].kind === 'decoupling' && retained[0].target.pad, '4');
});

test('differential paths need both polarities and connected parts', () => {
  const b = design();
  b.parts.push(part('r1', 'R1', [pad('1', 'S1'), pad('2', 'S2', 1)]), part('j1', 'J1', [pad('1', 'S2'), pad('2', 'GND', 1)]));
  b.starts.human.push(at(15, 8), at(20, 8));
  const path = { name: 'D+', polarity: '+' as const, from: { partId: 'u1', pad: '2' }, to: { partId: 'j1', pad: '1' }, nets: ['S1', 'S2'], through: ['r1'] };
  const pair = (...paths: object[]) => ({ id: 'usb', kind: 'interface', name: 'USB', type: 'differential', decision: 'accepted', evidence, paths }) as Claim;
  const minus = { name: 'D-', polarity: '-' as const, from: { partId: 'u1', pad: '3' }, to: { partId: 'u2', pad: '3' }, nets: ['GND'] };
  assert.deepEqual(codes(b, pair(path, minus)), []);
  assert.deepEqual(codes(b, pair(path)), ['polarity']);
  assert.deepEqual(codes(b, pair({ ...path, through: ['c1'] }, minus)), ['path']);
  assert.deepEqual(codes(b, pair({ ...path, to: { partId: 'j1', pad: '2' } }, minus)), ['net-mismatch']);
  const claim = pair(path, minus);
  assert.equal(claim.kind, 'interface');
  const withReference = (referenceNet: string) => effectiveChecks(compileIntent(b, circuitOf(b), intent({
    ...claim, impedance: { mode: 'differential', targetOhm: 90, toleranceOhm: 9, referenceNet },
  })));
  assert.notDeepEqual(withReference('GND'), withReference('S1'));
});

test('the schema rejects unknown versions, keys and numbers, and names the claim', () => {
  const check = (raw: unknown) => { const d: IntentDiagnostic[] = []; assert.equal(validateIntent(raw, d), !d.length); return d; };
  assert.deepEqual(check(intent(owns('c1', 'u2'))), []);
  assert.equal(check({ ...intent(), version: 2 })[0].code, 'version');
  const bad = check(intent({ ...owns('c1', 'u2'), targetMm: Infinity, extra: 1 } as Claim));
  assert.deepEqual(bad.map(d => [d.claim, d.path]), [['c1-u2', 'claims[0].targetMm'], ['c1-u2', 'claims[0].extra']]);
  assert.equal(check({ ...intent(), claims: [{ id: 'x', kind: 'magic' }] })[0].path, 'claims[0].kind');
  const published = JSON.parse(readFileSync('docs/intent.schema.json', 'utf8'));
  assert.deepEqual(published, { $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'Rubberband design intent', ...JSON.parse(JSON.stringify(intentSchema)) });
});

test('sheet forces only act when asked for, and a placement says so', () => {
  const b = design();
  b.parts = b.parts.map(p => ({ ...p, ref: 'R' + p.id, pads: [pad('1', 'N' + p.id)] }));
  b.schematic = { owners: [], near: [], sheets: [[0, 1, 2], [3, 4, 5]] };
  const run = (grouping: boolean) => place({ board: { ...b, intent: compileIntent(b, circuitOf(b), intent(), { grouping }) }, start: b.starts.human, seed: 3, settings: {}, pinned: b.parts.map(() => false) });
  const [off, on] = [run(false), run(true)];
  assert.equal(off.grouping?.attempts.at(-1)?.strength, 0);
  assert.equal(on.grouping?.forces.sheets, 2);
  assert.ok(on.grouping!.attempts[0].strength > 0);
  const spread = (poses: Pose[]) => [[0, 1, 2], [3, 4, 5]].reduce((sum, g) => sum + g.reduce((s, i) => s + Math.hypot(poses[i].x - poses[g[0]].x, poses[i].y - poses[g[0]].y), 0), 0);
  assert.ok(spread(on.poses) < spread(off.poses) - 1, spread(on.poses) + ' against ' + spread(off.poses));
  assert.deepEqual(place({ board: b, start: b.starts.human, seed: 3, settings: {}, pinned: b.parts.map(() => false) }).poses, off.poses);
});

test('the intent profile prefers the reviewed assignment at equal faults, and a hard fault still loses', () => {
  const b = design(), near = { id: 'r', kind: 'relationship', purpose: 'protection', relation: 'near', a: { partId: 'c1' }, b: { partId: 'c4' }, decision: 'accepted', evidence } as Claim;
  const power = { id: 'p', kind: 'power', net: 'VDD', purpose: 'supply', decision: 'accepted', priority: 'required', evidence, width: { minimumMm: 0.4 } } as Claim;
  const own = { ...b, intent: compileIntent(b, circuitOf(b), intent(owns('c2', 'u2', '4', { targetMm: 5, priority: 'strong' }), near, power)) };
  assert.equal(own.intent.coverage.find(c => c.claim === power.id)?.routing, 'guided');
  const human = b.starts.human, better = human.map((p, i) => i === 3 ? at(30, 11) : p);
  const [before] = evaluateIntent(own, human), rows = evaluateIntent(own, better);
  assert.deepEqual([before.what, before.status, rows[0].status], ['C2.1 to U2.4', 'failed', 'passed']);
  assert.equal(rows[0].measuredMm, Math.hypot(1.5, 3));
  assert.deepEqual(rows.slice(1).map(r => [r.status, r.measuredMm === undefined]), [['unknown', false], ['unsupported', true]]);
  assert.deepEqual([summarizeIntent(rows).unverified, summarizeIntent(rows).unmeasured], [1, 1]);
  assert.ok(compareIntent(summarizeIntent(rows), summarizeIntent(evaluateIntent(own, human))) < 0);
  const measures = layoutMeasures(own, compileConstraints(own).compiled);
  const route = (score: number, hard = 0) => ({ score, hard, violations: 0, unrouted: 0, track_mm: score, vias: 0, hot: [], via_positions: [] });
  const layouts = [{ name: 'a', poses: human, measures: measures(human), result: route(99) }, { name: 'b', poses: better, measures: measures(better), result: route(100) }];
  assert.deepEqual(rankProfile('intent', layouts, false).map(r => r.name), ['b', 'a']);
  assert.deepEqual(rankProfile('balanced', layouts, false).map(r => r.name), ['a', 'b']);
  layouts[1].result = route(90, 1);
  assert.deepEqual(rankProfile('intent', layouts, false).map(r => r.name), ['a', 'b']);
});

test('a group inside another needs no parent, and accepting an owner settles the rest', () => {
  const b = design(), circuit = circuitOf(b);
  const group = (id: string, members: string[]): Claim => ({ id, kind: 'group', name: id, decision: 'accepted', evidence, members });
  assert.deepEqual(codes(b, group('channel', ['u1', 'c1', 'c2']), group('stage', ['u1', 'c1'])), []);
  const review: Intent = { ...intent(owns('c2', 'u1', '1', { decision: 'proposed' })), questions: [
    { id: 'owner-c2', text: 'Which pin?', affects: ['c2-u1'], consequence: 'None.', decision: 'open' }] };
  applyReview(review, circuit, { changes: [{ owner: 'C2=U2.4' }] }, message => assert.fail(message));
  assert.deepEqual(review.claims.map(c => c.kind === 'decoupling' && [c.decision, c.target.partId, c.target.pad]), [['accepted', 'u2', '4']]);
  assert.equal(review.questions![0].decision, 'answered');
});

test('only a required distance is priced again once it is missed', () => {
  const b = design(), limits = (more: Partial<DecouplingClaim>) => {
    const board = { ...b, intent: compileIntent(b, circuitOf(b), intent(owns('c2', 'u2', '4', more))) };
    return roleLinks(board, partRoles(board)).filter(l => l.reviewed).map(l => l.limit);
  };
  assert.deepEqual(limits({ priority: 'required', targetMm: 3 }), [3]);
  assert.deepEqual(limits({ priority: 'required' }), [undefined]);
  assert.deepEqual(limits({ priority: 'strong', targetMm: 3 }), [undefined]);
});

test('only failed required distances count as missed', () => {
  const b = design(), count = (more: Partial<DecouplingClaim>) =>
    missedRequired({ ...b, intent: compileIntent(b, circuitOf(b), intent(owns('c1', 'u1', '1', more))) }, b.starts.human);
  assert.equal(count({ priority: 'required', targetMm: 3 }), 1);
  assert.equal(count({ priority: 'required', targetMm: 5 }), 0);
  assert.equal(count({ priority: 'strong', targetMm: 3 }), 0);
  assert.equal(missedRequired(b, b.starts.human), 0);
});
