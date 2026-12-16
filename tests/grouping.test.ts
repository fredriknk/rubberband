import assert from 'node:assert/strict';
import test from 'node:test';
import { score } from '../src/engine/geometry.ts';
import { RUN_TICKS, Sim } from '../src/engine/sim.ts';
import type { Board, SchematicHints } from '../src/engine/types.ts';

function boardWith(schematic: SchematicHints): Board {
  const human = [{ x: 5, y: 10, rot: 0 }, { x: 16, y: 10, rot: 0 }, { x: 21, y: 10, rot: 0 }];
  return {
    name: 'Schematic hints',
    outline: [{ x: 0, y: 0 }, { x: 26, y: 0 }, { x: 26, y: 20 }, { x: 0, y: 20 }],
    starts: { human },
    parts: human.map((_, i) => ({
      id: String(i), ref: 'R' + i, value: '', locked: i !== 1, side: i === 1 ? 'B' : 'F',
      body: { x0: -1, y0: -1, x1: 1, y1: 1 },
      pads: [],
    })),
    schematic,
  };
}

test('zero grouping preserves the seeded run and the placement score', () => {
  const board = boardWith({ owners: [], near: [{ a: 0, b: 1, weight: 1 }], sheets: [[1, 2]] });
  const plain = { ...board, schematic: undefined };
  const run = (b: Board) => {
    const sim = new Sim(b, b.starts.human, 7);
    sim.step(RUN_TICKS);
    return sim.poses;
  };
  assert.deepEqual(run(board), run(plain));
  assert.deepEqual(score(board, board.starts.human), score(plain, plain.starts.human));
});

for (const [kind, hints] of [
  ['near pair', { near: [{ a: 0, b: 1, weight: 1 }], sheets: [] }],
  ['sheet', { near: [], sheets: [[0, 1]] }],
] as const) {
  test(`a ${kind} pulls in physics and refine, with slack at short distances`, () => {
    const board = boardWith({ owners: [], near: [...hints.near], sheets: hints.sheets.map(group => [...group]) });
    const start = board.starts.human;
    const sim = new Sim(board, start);
    sim.params.grouping = 1;
    sim.params.shake = 0;
    sim.step(100);
    assert.ok(sim.poses[1].x < start[1].x - 0.2);
    assert.deepEqual(sim.poses[0], start[0]);
    assert.equal(sim.bands().length, 0);
    sim.refine(start, { seed: 7, ticks: 60, heat: 0.15 });
    sim.step(60);
    assert.ok(sim.done && sim.legal);
    const gap = Math.hypot(sim.poses[1].x - start[0].x, sim.poses[1].y - start[0].y);
    assert.ok(gap < 5, `centres are ${gap} mm apart`);
    assert.deepEqual(sim.poses[0], start[0]);
    const close = [start[0], { x: 7, y: 10, rot: 0 }, start[2]];
    sim.restart(close);
    sim.step(100);
    assert.deepEqual(sim.poses, close);
  });
}

test('a schematic owner replaces the large-net capacitor band with a specified pad on the same net', () => {
  const board = boardWith({ owners: [{ part: 1, pin: 0, owner: 0, ownerPin: 1 }], near: [], sheets: [] });
  const pad = (num: number, net: string) => ({ num: String(num), net, x: num * 0.1, y: 0, w: 0.1, h: 0.1 });
  const chip = [pad(1, 'VCC'), pad(2, 'VCC'), pad(3, 'GND'), pad(4, '')];
  board.parts[0].pads = chip;
  board.parts[1].ref = 'C1';
  board.parts[1].pads = [pad(1, 'VCC'), pad(2, 'GND')];
  board.parts[2].pads = [...chip, ...Array.from({ length: 9 }, (_, i) => pad(i, 'VCC'))];
  const start = board.starts.human, sim = new Sim(board, start);
  const decaps = () => sim.bands().filter(band => band.kind === 'decap');
  assert.equal(decaps().length, 1);
  assert.equal(decaps()[0].b.part, 2);
  sim.params.grouping = 1;
  sim.refine(start, { seed: 1, ticks: 0 });
  assert.equal(decaps().length, 1);
  assert.deepEqual([decaps()[0].b.part, decaps()[0].b.pad], [0, 1]);
  board.schematic!.owners[0].ownerPin = 2; // GND cannot replace a VCC endpoint.
  sim.restart(start);
  assert.equal(decaps()[0].b.part, 2);
});

test('a schematic owner adds a band on a supply net small enough to pull as a signal', () => {
  const board = boardWith({ owners: [{ part: 1, pin: 0, owner: 0 }], near: [], sheets: [] });
  const pad = (num: number, net: string) => ({ num: String(num), net, x: num * 0.1, y: 0, w: 0.1, h: 0.1 });
  for (const i of [0, 2]) board.parts[i].pads = [pad(1, 'VCC'), pad(2, 'GND')];
  board.parts[1].pads = [pad(1, 'VCC'), pad(2, '')];
  const sim = new Sim(board, board.starts.human);
  const decaps = () => sim.bands().filter(band => band.kind === 'decap');
  assert.equal(decaps().length, 0);
  sim.params.grouping = 1;
  sim.restart(board.starts.human);
  assert.deepEqual(decaps().map(({ net, a, b }) => [net, a.part, b.part]), [['VCC', 1, 0]]);
  sim.params.shake = 0;
  sim.step(200);
  assert.ok(sim.poses[1].x < 12, `still at ${sim.poses[1].x} mm, between its owner and the closer part`);
});
