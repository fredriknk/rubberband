import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { withCriticalScore } from '../scripts/critical.ts';
import { MAX_SIGNAL_PADS, octLength, segmentsCross } from '../src/engine/geometry.ts';
import { isGround, netWeights } from '../src/engine/nets.ts';
import { RUN_TICKS, Sim } from '../src/engine/sim.ts';
import type { Board, Part } from '../src/engine/types.ts';

function part(ref: string, connections: string[] | Record<string, string>): Part {
  const pads = Array.isArray(connections) ? connections.map((net, i) => [String(i + 1), net]) : Object.entries(connections);
  return { ref, id: ref, value: '', side: 'F', locked: false, body: { x0: -0.5, y0: -0.5, x1: 0.5, y1: 0.5 },
    pads: pads.map(([num, net]) => ({ num, net, x: 0, y: 0, w: 0.2, h: 0.2 })) };
}

function board(...parts: Part[]): Board {
  return { name: 'Net weights', outline: [{ x: 0, y: 0 }, { x: 24, y: 0 }, { x: 24, y: 12 }, { x: 0, y: 12 }],
    parts, starts: { human: [] } };
}

const detected = (b: Board, overrides?: string[]) => Object.fromEntries(netWeights(b, overrides));

test('matches critical name tokens without taking power, debug or button nets', () => {
  const names = ['USB_D_P', 'USB_D_N', 'USB_DP', 'USB_DM', 'D+', 'D-', '/DP', '/DM', '/DP*', 'DP', 'DM',
    '/power/SW', 'boost_SWITCH', 'Buck-LX', 'driver.PHASE', '/rf/ANT/feed', 'ANT1_RF', 'RF_FB', 'FB', '/VFB', 'RFB',
    'USB_CC1', 'USB_SBU2', 'SWCLK', 'SWDIO', '/button/SW', 'ANTENNA', 'VDD_RF', '/analog/AGND_FB', 'POWER_3V3_LX'];
  const b = board(part('J1', [...names, 'RF_unconnected', ...Array<string>(MAX_SIGNAL_PADS).fill('ANT_big')]),
    part('U1', [...names, 'ANT_big']), part('SW1', ['/button/SW']));
  assert.deepEqual(detected(b), {
    USB_D_P: 3, USB_D_N: 3, USB_DP: 3, USB_DM: 3, 'D+': 3, 'D-': 3, '/DP': 3, '/DM': 3, '/DP*': 3, DP: 3, DM: 3,
    '/power/SW': 3, boost_SWITCH: 3, 'Buck-LX': 3, 'driver.PHASE': 3, '/rf/ANT/feed': 4, ANT1_RF: 4,
    RF_FB: 4, FB: 2, '/VFB': 2, RFB: 2,
  });
});

test('recognizes USB-C data pins and follows two-pad series parts by one hop', () => {
  const b = board(
    part('J1', { A6: 'line-4', A7: 'line-5', B6: 'line-4', B7: 'line-5', A5: 'cc', A8: 'sbu' }),
    part('R32', ['line-4', 'chip-a']), part('FB1', ['line-5', 'chip-b']), part('L2', ['line-5', 'chip-c']),
    part('R33', ['chip-a', 'second-hop']), part('R34', ['line-4', 'VBUS']),
    part('R35', ['line-4', 'third-pad', 'dummy']), part('C1', ['line-5', 'coupled']),
    part('J2', { A6: 'other-a', A7: 'other-b', B6: 'other-a' }),
    part('U1', ['chip-a', 'chip-b', 'chip-c', 'second-hop', 'VBUS', 'cc', 'sbu', 'third-pad', 'coupled', 'other-b']),
  );
  assert.deepEqual(detected(b), { 'line-4': 3, 'line-5': 3, 'chip-a': 3, 'chip-b': 3, 'chip-c': 3 });
  assert.deepEqual(detected(board(part('J3', ['/DP*']), part('R32', ['/DP*', 'cpu']), part('U3', ['cpu']))),
    { '/DP*': 3, cpu: 3 });
});

test('finds the data pair of a USB connector that only counts its pins', () => {
  const usb = (...nets: string[]) => board(part('USB1', ['line-0', ...nets, 'raw', 'unconnected-a']), part('R9', ['line-0', 'AGND']),
    part('F1', ['raw', 'fused']), part('U2', [...nets, 'AGND', 'unconnected-a']));
  assert.deepEqual(detected(usb('line-4', 'line-5')), { 'line-4': 3, 'line-5': 3 });
  assert.deepEqual(detected(usb('line-4', 'line-5', 'line-6')), {}); // not clear which, so leave it
});

test('uses crystal and switch topology, excluding supplies and preferring the small side of an inductor', () => {
  const b = board(
    part('Y1', ['crystal-out', 'AGND']), part('X1', ['crystal-in', 'VSS', 'RF']),
    part('L1', ['bridge-a', 'bridge-b']), part('L2', ['unnamed-sw', 'unnamed-output']),
    part('L3', ['unnamed-phase', '+3.3V']), part('L4', ['passive-a', 'passive-b']),
    part('L5', ['unnamed-lx', 'VOUT']), part('L6', ['near-a', 'near-b']),
    part('U1', ['crystal-out', 'crystal-in', 'AGND', 'VSS', 'RF', 'bridge-a', 'unnamed-sw', 'unnamed-output',
      '+3.3V', 'unnamed-lx', 'VOUT', 'near-a', 'near-b']),
    part('Q1', ['bridge-b', 'unnamed-phase']),
    part('C1', ['unnamed-output', 'passive-a', 'near-b']), part('C2', ['unnamed-output', 'passive-b']),
  );
  assert.deepEqual(detected(b), { 'crystal-out': 3, 'crystal-in': 3, RF: 4, 'bridge-a': 3, 'bridge-b': 3,
    'unnamed-sw': 3, 'unnamed-phase': 3, 'unnamed-lx': 3, 'near-a': 3, 'near-b': 3 });
});

test('applies literal, case-insensitive override globs in order and honors supplied weights', () => {
  const names = ['usb_dp', 'plain[0]', 'plain0', 'GND', 'd+', 'plain=signal'];
  const b = board(part('J1', [...names, 'single']), part('U1', names));
  const overrides = ['*=0.1', 'USB*=1', 'plain[0]=20', 'D+=1', 'Plain=signal=5'];
  assert.deepEqual(detected(b, overrides), { 'plain[0]': 20, plain0: 0.1, GND: 0.1, 'plain=signal': 5, single: 0.1 });
  b.weights = { 'plain[0]': 9, GND: 0.5, 'd+': 1 };
  assert.deepEqual(detected(b), { 'plain[0]': 9, GND: 0.5 });
  assert.deepEqual(detected(b, ['gnd=1', 'usb_dp=5']), { 'plain[0]': 9, usb_dp: 5 });
  b.weights = {};
  assert.deepEqual(detected(b), {});
  for (const bad of ['=3', 'a', 'a=', 'a=NaN', 'a=0', 'a=21']) assert.throws(() => detected(b, [bad]), /invalid --weight/);
});

test('priority zero keeps the original seeded placement bit-identical', () => {
  const b: Board = JSON.parse(readFileSync(new URL('../boards/esp32.json', import.meta.url), 'utf8'));
  b.weights = { line: 20, 'line-1': 0.1 };
  const sim = new Sim(b, b.starts.human, 23);
  assert.equal(sim.params.priority, 0);
  for (const [ticks, hash] of [
    [1, 'b5f0c6e16b79fe86b2067557a6b8218704a64f755d84807cdd163585e785a205'],
    [99, '9d82e0305e78f55add9d4cd04d67997a8721c2357176de91a1b62146cf87a7f2'],
    [800, 'ea8061d01f985466b47c86044a4c9905fdadee822484bad9a26260841df54369'],
    [600, 'e6ebdb3ea5a9c06b915d4f915220746ce8aba123ac26131d3e5417c8e68322ed'],
  ] as const) {
    sim.step(ticks);
    assert.equal(createHash('sha256').update(JSON.stringify(sim.poses)).digest('hex'), hash);
  }
});

test('critical pull shortens the weighted net over several seeds and cold refinement preserves weighted cost', () => {
  const b = board(part('J1', ['ANT']), part('J2', ['ordinary']), part('U1', ['ANT', 'ordinary']));
  b.parts.slice(0, 2).forEach(p => p.locked = true);
  const start = [{ x: 3, y: 6, rot: 0 }, { x: 21, y: 6, rot: 0 }, { x: 15, y: 6, rot: 0 }];
  const criticalLength = (sim: Sim) => {
    const band = sim.bands().find(band => band.net === 'ANT')!;
    return octLength(band.a.x - band.b.x, band.a.y - band.b.y);
  };
  const total = (priority: number) => [1, 2, 3].reduce((mm, seed) => {
    const sim = new Sim(b, start, seed);
    sim.params.priority = priority;
    sim.step(RUN_TICKS);
    assert.ok(sim.legal);
    return mm + criticalLength(sim);
  }, 0);
  assert.ok(total(1) < total(0));

  b.parts.push(part('J3', ['cross']), part('J4', ['cross']));
  b.parts.slice(3).forEach(p => p.locked = true);
  start.push({ x: 9, y: 2, rot: 0 }, { x: 9, y: 10, rot: 0 });
  const sim = new Sim(b, start);
  sim.params.priority = 1;
  sim.params.detent = 0;
  const cost = () => {
    const bands = sim.bands();
    const weight = (net: string) => net === 'ANT' ? 4 : 1;
    return bands.reduce((sum, { net, a, b }, i) =>
      sum + octLength(a.x - b.x, a.y - b.y) * weight(net) + bands.slice(i + 1).reduce((crossings, t) =>
        crossings + (segmentsCross(a, b, t.a, t.b) ? 1.5 * Math.sqrt(weight(net) * weight(t.net)) : 0), 0), 0);
  };
  const original = cost();
  sim.refine(start, { seed: 7, ticks: 20, heat: 1e-8 });
  sim.step(20);
  assert.ok(sim.legal);
  assert.ok(cost() < original);
});

test('adds weighted track and via cost to the plain routed score', () => {
  const route = { score: 100, nets: { ANT: 10, FB: 8, ordinary: 20 }, net_vias: { ANT: 2, FB: 1 } };
  const weighted = withCriticalScore(route, new Map([['ANT', 4], ['FB', 0.5], ['missing', 3]]));
  assert.deepEqual(weighted, { ...route, critical: 18, critical_score: 153.5 });
  assert.deepEqual(withCriticalScore(route), { score: 100 });
});

test('ground names match the KiCad side', () => {
  for (const net of ['GND', 'AGND', 'GNDA', 'GND1', '/power/GNDREF', 'VSSA', 'Earth', 'GROUND', 'model-power-GND']) assert.ok(isGround(net), net);
  for (const net of ['GNDSWITCH_EN', 'PGND_SENSE', '/GND/LED', 'd_gnd-anode', 'VDD', '']) assert.ok(!isGround(net), net);
});
