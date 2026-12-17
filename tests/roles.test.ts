import assert from 'node:assert/strict';
import test from 'node:test';
import { partsInMargin } from '../src/engine/antenna.ts';
import { checkConstraints, compileConstraints } from '../src/engine/constraints.ts';
import { groupingPressure, localFill } from '../src/engine/grouping.ts';
import { partRoles, resolveCapacitorPins } from '../src/engine/roles.ts';
import { Sim } from '../src/engine/sim.ts';
import type { Board, Pad, Part, Pose } from '../src/engine/types.ts';
import { place } from '../scripts/place-worker.ts';

const at = (x: number, y: number, rot = 0): Pose => ({ x, y, rot });
const pad = (net: string, x = 0, y = 0, num = '1'): Pad => ({ num, net, x, y, w: 0.3, h: 0.3 });
const chip = (ref: string, ...pins: string[]) => part(ref, '', pins.map((n, i) => pad(n, i * 0.5, 0, String(i + 1))));
function part(ref: string, value = '', pads: Pad[] = []): Part {
  return { id: ref, ref, value, pads, side: 'F', locked: false, body: { x0: -1, y0: -1, x1: 2, y1: 1 } };
}
function board(parts: Part[], human = parts.map((_, i) => at(3 + i * 3, 5))): Board {
  return { name: 'Synthetic roles', parts, starts: { human },
    outline: [at(0, 0), at(40, 0), at(40, 24), at(0, 24)] };
}

test('decoupling uses supply pads, spreads assignments, and honors schematic pins and none', () => {
  const b = board([chip('U1', 'VDD', 'VDD', 'GND', 'S'),
    part('C1', '100n', [pad('VDD'), pad('GND', 1)]), part('C2', '1u', [pad('VDD'), pad('GND', 1)]),
    part('C3', '10u', [pad('VDD'), pad('GND', 1)])], [at(10, 10), at(10, 14), at(10, 17), at(10, 20)]);
  let r = partRoles(b);
  assert.deepEqual(r.slice(1).map(q => q.pins?.[0].target.pad), [0, 1, 0]);
  assert.ok(r[1].strength! > r[3].strength!);
  b.schematic = { owners: [{ part: 1, pin: 0, owner: 0, ownerPin: 1 }], near: [], sheets: [] };
  r = partRoles(b);
  assert.equal(r[1].pins?.[0].target.pad, 1);
  const moved = b.starts.human.map((p, i) => i === 1 ? at(10, 15) : p);
  assert.deepEqual(resolveCapacitorPins(b, moved).capacitors[0],
    { part: 1, pad: 0, target: { part: 0, pad: 1 }, distance: Math.hypot(5, 0.5) });
  b.constraints = { roles: { C1: 'none' } };
  assert.equal(partRoles(b)[1].role, 'none');
  const sim = new Sim(b, b.starts.human);
  assert.ok(sim.params.grouping > 0);
  sim.params.grouping = 1;
  sim.restart();
  assert.ok(sim.bands().some(q => q.kind === 'decap' && q.a.part === 2));
  assert.ok(!sim.bands().some(q => q.kind === 'decap' && q.a.part === 1));
});

test('capacitor resolution counts eligible parts without a supply pin target', () => {
  const b = board([chip('U1', 'VDD', 'GND', 'S', 'T'),
    part('C1', '100n', [pad('VDD'), pad('GND', 1)]), part('C2', '1u', [pad('VCC'), pad('GND', 1)]),
    part('C3', '10u', [pad('SIGNAL'), pad('GND', 1)])]);
  const { capacitors, eligible, assigned, unresolved } = resolveCapacitorPins(b, b.starts.human);
  assert.deepEqual([eligible, assigned, unresolved], [2, 1, 1]);
  assert.deepEqual(capacitors[1], { part: 2, pad: 0, target: null, distance: null });
});

test('crystal and its grounded load capacitors link to the same chip oscillator pins', () => {
  const b = board([chip('U1', 'XI', 'XO', 'GND', 'VDD'), part('Y1', '32kHz', [pad('XI'), pad('XO', 1)]),
    part('C1', '12p', [pad('XI'), pad('GND', 1)]), part('C2', '12p', [pad('GND'), pad('XO', 1)])]);
  assert.deepEqual(partRoles(b).slice(1).map(r => [r.role, r.pins?.map(p => [p.pad, p.target.part, p.target.pad])]),
    [['crystal', [[0, 0, 0], [1, 0, 1]]], ['crystal-load', [[0, 0, 0]]], ['crystal-load', [[1, 0, 1]]]]);
});

test('the switching topology groups a regulator, inductor, diode and its local input and output capacitors', () => {
  const b = board([chip('U1', 'VIN', 'Net-(U1-SW)', 'GND', 'FB'), part('L1', '4.7u', [pad('Net-(U1-SW)'), pad('VOUT', 1)]),
    part('D1', 'Schottky', [pad('Net-(U1-SW)'), pad('GND', 1)]), part('C1', '10u', [pad('VIN'), pad('GND', 1)]),
    part('C2', '10u', [pad('VOUT'), pad('GND', 1)])], [at(5, 4), at(7, 4), at(6, 7), at(3, 7), at(9, 7)]);
  assert.deepEqual(partRoles(b).map(r => r.role), Array(5).fill('power-stage'));
  assert.deepEqual(compileConstraints(b).compiled.soft[0].parts, [0, 1, 2, 3, 4]);
  b.parts[1].pads[1].net = 'VIN';
  b.parts[2].pads[1].net = 'VOUT';
  assert.deepEqual(partRoles(b).map(r => r.role), Array(5).fill('power-stage'));
});

test('USB, LEDs, buttons, mounting holes, test points and antennas use mechanical metadata', () => {
  const led = (n: number) => ({ ...part('D' + n, 'green'), footprint: 'LED_SMD:LED_0603' });
  const button = (n: number) => ({ ...part('SW' + n, 'input'), footprint: 'Button_Switch_SMD:SW_Push' });
  const b = board([part('J1', 'USB-C'), part('AE1'), part('MH1', 'MountingHole'),
    led(1), led(2), button(1), button(2), part('TP1'), part('R1')]);
  const { detected, soft } = compileConstraints(b).compiled;
  assert.deepEqual(detected.map(q => q.role),
    ['usb-connector', 'antenna', 'mounting-hole', 'led', 'led', 'button', 'button', 'test-point', 'other']);
  assert.deepEqual(soft.filter(r => r.rule === 'align').map(r => r.parts), [[3, 4], [5, 6]]);
  assert.ok(soft.some(r => r.rule === 'apart' && r.parts.includes(7)));
  const start = b.starts.human.map(p => ({ ...p, y: 15 }));
  const run = (moveMountingHoles = false) => place({ board: b, start, seed: 6, settings: { moveMountingHoles, shake: 0 },
    pinned: b.parts.map(() => false) });
  assert.deepEqual(run().poses[2], b.starts.human[2]);
  assert.notDeepEqual(run(true).poses[2], b.starts.human[2]);
  b.constraints = { roles: { MH1: 'none' } };
  assert.notDeepEqual(run().poses[2], b.starts.human[2]);
});

test('the antenna edge and both-side strip follow the module, with reference exceptions per strip', () => {
  const module = { ...part('U1', 'ESP32-C3-WROOM-02', [pad('VDD', 0, -2), pad('GND', 0, -1)]),
    body: { x0: -2, x1: 2, y0: -4, y1: 4 }, antennaKeepout: { x0: -2, x1: 2, y0: 1, y1: 4 } };
  const b = board([module, part('R1'), { ...part('R2'), side: 'B' }], [at(10, 20), at(8, 10), at(15, 10)]);
  const c = compileConstraints(b).compiled, [a] = c.antennas;
  assert.equal(c.detected[0].role, 'antenna-module');
  assert.ok(a.rails.length);
  const invaded = [at(10, 20), at(6, 22), at(15, 22)];
  assert.deepEqual(checkConstraints(b, c, invaded).map(f => f.parts[1]), ['R1', 'R2']);
  const sim = new Sim(b, invaded, 2);
  sim.params.shake = 0;
  sim.step(1500);
  assert.ok(sim.legal);
  assert.ok(b.parts.slice(1).every((p, i) => !partsInMargin(a.box, a.keepout, sim.poses[0], p, sim.poses[i + 1])));
  b.starts.human[1] = invaded[1];
  assert.deepEqual(compileConstraints(b).compiled.antennas[0].strips.map(s => s.hard), [false, true]);
  b.constraints = { antennaMargin: 0 };
  assert.equal(compileConstraints(b).compiled.antennas[0].strips.length, 0);
  b.constraints = { roles: { U1: 'none' } };
  assert.deepEqual(compileConstraints(b).compiled.antennas, []);
});

test('crowding reduces schematic and row pressure while electrical role pulls keep their strength', () => {
  const body = { cx: 4, cy: 4, rot: 0, hw: 1, hh: 1, area: 4, side: 'F' };
  const [open] = localFill([body]), [crowded] = localFill([body, { ...body, cx: 6, area: 25 }]);
  assert.ok(crowded > open);
  assert.ok(groupingPressure('weak', crowded) < groupingPressure('weak', open));
  assert.ok(groupingPressure('moderate', crowded) < groupingPressure('moderate', open));
  assert.equal(groupingPressure('strong', crowded), groupingPressure('strong', open));
  const b = board([part('R1'), part('R2')]);
  const placeWith = (grouping: number) => place({ board: b, start: b.starts.human, seed: 5, settings: { grouping }, pinned: [false, false] });
  const [off, on] = [placeWith(0), placeWith(1)];
  assert.deepEqual(on.grouping?.forces, { links: 0, wishes: 0, near: 0, sheets: 0 });
  assert.deepEqual({ ...off, grouping: undefined }, { ...on, grouping: undefined });
});
