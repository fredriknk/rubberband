import { prepareBoard } from '../engine/board.ts';
import { glob } from '../engine/constraint-schema.ts';
import { boxCorners, quadOverlap, toWorld } from '../engine/geometry.ts';
import { netWeights } from '../engine/nets.ts';
import type { Board, Box, Pose, Pt } from '../engine/types.ts';
import { drawBoard, drawOrder, fitBounds, hit, pointerWorld, rectangle, theme } from './board-view.ts';
import type { Camera } from './board-view.ts';
import { comparison, writeMetrics } from './compare.ts';
import { commit, editRules, historyFor, poseExport, redo, undo } from './editor-state.ts';
import type { History, Layout } from './editor-state.ts';
import { control, inspector, keepouts } from './inspector.ts';
import { bandSource, congestion, inspect, makeSimulation, parseBoard } from './placement.ts';
import type { Finding, Prepared } from './placement.ts';

declare const BOARDS: Board[];

type Simulation = ReturnType<typeof makeSimulation>;
type Mode = 'select' | 'box' | 'keepout';
interface Gesture {
  pointer: number;
  mode: Mode;
  from: Pt;
  to: Pt;
  part: number;
  extend: boolean;
  moved: boolean;
  steps: number;
  failed?: boolean;
  simulation?: Simulation;
}

const view = control<HTMLCanvasElement>('view');
const boardSelect = control<HTMLSelectElement>('board');
const scope = control<HTMLSelectElement>('scope');
const optimize = control<HTMLButtonElement>('optimize');
const heat = control<HTMLInputElement>('heat');
const critical = control<HTMLInputElement>('critical');
const status = control('status');
const dark = matchMedia('(prefers-color-scheme: dark)');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const undoButton = control<HTMLButtonElement>('undo');
const redoButton = control<HTMLButtonElement>('redo');
const boxButton = control<HTMLButtonElement>('box-select');
const keepoutButton = control<HTMLButtonElement>('draw-keepout');
const boardFile = control<HTMLInputElement>('board-file');
const rulesFile = control<HTMLInputElement>('rules-file');

interface Editor {
  source: Board;
  history: History;
  prepared: Prepared;
  bands: ReturnType<typeof bandSource>;
  weights: Map<string, number>;
  order: number[];
  frame: Box;
  camera: Camera;
  selection: Set<number>;
  hovered: number;
  mode: Mode;
  colors: ReturnType<typeof theme>;
  violations: Set<number>;
  heatmap?: ReturnType<typeof congestion>;
  activeKeepout?: ReturnType<typeof keepouts>[number]['area'];
  gesture?: Gesture;
  run?: Simulation;
}

const state = {
  camera: { x: 0, y: 0, scale: 1 },
  selection: new Set<number>(),
  hovered: -1,
  violations: new Set<number>(),
  mode: 'select',
  colors: theme(),
} as Editor;

let frame = 0, checkTimer = 0;
let openRequest = 0;
let touchTap: { time: number; part: number } | undefined;
let lastTouch = -Infinity;
const current = () => state.history.current;
const poses = () => state.gesture?.simulation?.poses() ?? (state.run && !motion.matches ? state.run.poses() : current().poses);
const inspectorView = inspector({
  edit(rule) {
    if (state.run) return;
    const layout = current(), rules = editRules(layout.rules, rule);
    if (rules === layout.rules) return message('Load a corrected constraints file to edit this rule.');
    change({ ...layout, rules });
  },
  rotate, fix, restore, pin, message,
  unpin(i) {
    if (!state.run) change({ ...current(), pins: current().pins.filter(pin => pin !== i) });
  },
  focus(finding) {
    const parts = finding.parts ?? matchingRefs(finding.refs);
    if (parts.length) {
      select(new Set(parts));
      view.focus({ preventScroll: true });
      view.scrollIntoView({ block: 'nearest' });
    }
  },
  highlight(area) { state.activeKeepout = area; requestDraw(); },
});
const compare = comparison(requestDraw);

function message(text = '') {
  status.textContent = text;
  status.hidden = !text;
}

function matchingRefs(refs: string[]) {
  const patterns = refs.map(glob);
  return state.source.parts.flatMap((part, i) => patterns.some(pattern => pattern.test(part.ref)) ? [i] : []);
}

function select(selection: Set<number>) {
  state.selection = selection;
  if (!selection.size) scope.value = 'board';
  syncControls();
  inspectorView.renderSelection(state.prepared, current(), selection);
  requestDraw();
}

function setMode(mode: Mode) {
  state.mode = mode;
  boxButton.setAttribute('aria-pressed', String(mode === 'box'));
  keepoutButton.setAttribute('aria-pressed', String(mode === 'keepout'));
  updateCursor();
  if (mode === 'box') message('Drag a box around parts.');
  else if (mode === 'keepout') message('Drag a keepout rectangle on the board.');
}

function updateCursor() {
  view.style.cursor = state.gesture?.simulation ? 'grabbing' :
    state.mode !== 'select' ? 'crosshair' : state.hovered >= 0 ? 'grab' : '';
}

function syncControls() {
  const running = !!state.run;
  undoButton.disabled = running || !state.history.past.length;
  redoButton.disabled = running || !state.history.future.length;
  scope.options[1].disabled = !state.selection.size;
  scope.disabled = running;
  optimize.disabled = !running && !!state.prepared.problems.length;
  optimize.textContent = running ? 'Stop' : 'Optimize';
  for (const button of [boxButton, keepoutButton, control<HTMLButtonElement>('compare')]) button.disabled = running;
}

function scheduleChecks() {
  clearTimeout(checkTimer);
  checkTimer = window.setTimeout(() => {
    if (state.gesture || state.run) return;
    const layout = current();
    const result = inspect(state.prepared, layout.poses);
    writeMetrics(control('metrics'), result);
    state.violations = new Set([
      ...result.findings.flatMap(f => f.parts ?? matchingRefs(f.refs)),
      ...result.problems.flatMap(f => matchingRefs(f.refs)),
    ]);
    inspectorView.renderChecks(result.problems, result.findings);
    state.heatmap = undefined;
    if (heat.checked) {
      try { state.heatmap = congestion(state.prepared.board, layout.poses, state.bands(layout.poses)); }
      catch (error) { message(errorText(error)); }
    }
    requestDraw();
  }, 70);
}

function syncLayout() {
  const layout = current();
  state.frame = fitBounds(state.prepared.board, layout.poses);
  state.heatmap = undefined;
  state.violations = new Set();
  syncControls();
  inspectorView.renderSelection(state.prepared, layout, state.selection);
  inspectorView.renderKeepouts(layout);
  compare.update(layout, state.prepared);
  scheduleChecks();
  requestDraw();
}

function prepare(source: Board, rules: unknown) {
  return prepareBoard(source, rules, rules !== source.constraints);
}

function applyHistory(history: History) {
  if (history.current === current()) {
    scheduleChecks();
    requestDraw();
    return;
  }
  const prepared = history.current.rules === current().rules ? state.prepared : prepare(state.source, history.current.rules);
  state.history = history;
  state.prepared = prepared;
  syncLayout();
}

function change(layout: Layout) {
  message();
  applyHistory(commit(state.history, layout));
}

function openBoard(source: Board) {
  const rules = source.constraints === undefined ? {} : source.constraints;
  const prepared = prepare(source, rules);
  const layout = { poses: source.starts.human, rules, pins: [] };
  cancelGesture();
  state.run = undefined;
  state.source = source;
  state.prepared = prepared;
  state.history = historyFor(layout);
  state.bands = bandSource(source);
  state.weights = netWeights(source);
  state.order = drawOrder(source);
  state.selection = new Set();
  state.hovered = -1;
  state.violations = new Set();
  touchTap = undefined;
  scope.value = 'board';
  setMode('select');
  inspectorView.selectKeepout();
  inspectorView.renderChecks([], []);
  compare.reset(source, layout, prepared);
  message();
  syncLayout();
}

function requestDraw() {
  if (!frame) frame = requestAnimationFrame(draw);
}

function draw() {
  frame = 0;
  const { run, gesture } = state;
  if (run) {
    const until = performance.now() + 9;
    do { run.sim.step(); } while (!run.sim.done && performance.now() < until);
    if (run.sim.done) finishRun();
  } else if (gesture?.simulation) {
    const until = performance.now() + 5;
    let steps = 0;
    do { gesture.simulation.sim.step(); gesture.steps++; steps++; }
    while (steps < 3 && gesture.steps < 15 && performance.now() < until);
  }
  if (!compare.draw(state.colors)) {
    const layout = current(), shown = poses();
    const working = !!(state.run || state.gesture?.simulation);
    state.camera = drawBoard(view, {
      prepared: state.prepared, poses: shown, bands: state.bands(shown), frame: state.frame,
      order: state.order, colors: state.colors, selected: state.selection, hovered: state.hovered,
      pins: new Set([...layout.pins, ...state.prepared.pinned.flatMap((pin, i) => pin ? [i] : [])]),
      violations: working ? undefined : state.violations, heat: working ? undefined : state.heatmap,
      critical: critical.checked ? state.weights : undefined,
      keepouts: keepouts(layout.rules).map(({ area }) => area),
      activeKeepout: state.activeKeepout,
      overlay: gesture?.moved && gesture.mode !== 'select'
        ? { box: rectangle(gesture.from, gesture.to), keepout: gesture.mode === 'keepout' } : undefined,
    });
  }
  if (state.run || gesture?.simulation && gesture.steps < 15) requestDraw();
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function simulation(movable?: Set<number>) {
  try { return makeSimulation(state.prepared, current(), movable); }
  catch (error) { message(errorText(error)); }
}

function finishRun() {
  if (!state.run) return;
  const poses = state.run.poses();
  const finished = state.run.sim.done;
  state.run = undefined;
  change({ ...current(), poses });
  syncControls();
  message(finished ? 'Optimization complete.' : 'Optimization stopped.');
}

optimize.addEventListener('click', () => {
  if (state.run) return finishRun();
  if (state.gesture) return;
  const selection = scope.value === 'selection' ? state.selection : undefined;
  const run = simulation(selection);
  if (!run) return;
  if (run.frozen.every(Boolean)) return message(selection
    ? 'No movable parts. Select all members of a locked group to move it.' : 'All parts are fixed or pinned.');
  state.run = run;
  syncControls();
  message(selection ? 'Optimizing selection…' : 'Optimizing board…');
  requestDraw();
});

function groupMembers(indices: Set<number>) {
  const members = new Set(indices);
  for (const group of state.prepared.compiled.lockedGroups) {
    if (group.some(i => members.has(i))) group.forEach(i => members.add(i));
  }
  return members;
}

function dragSimulation(part: number) {
  const moving = groupMembers(new Set([part]));
  const layout = current();
  const anchors = [...moving].map(i => layout.poses[i]);
  layout.poses.forEach((p, i) => {
    if (anchors.some(a => Math.hypot(a.x - p.x, a.y - p.y) < 5)) moving.add(i);
  });
  const next = simulation(moving);
  if (next) Object.assign(next.sim.params, { tension: 0.08, shake: 0, detent: 0, grouping: 0 });
  return next;
}

function original(layout: Layout, indices: Set<number>) {
  const members = groupMembers(indices);
  return {
    ...layout,
    poses: layout.poses.map((pose, i) => members.has(i) ? state.source.starts.human[i] : pose),
    pins: layout.pins.filter(i => !members.has(i)),
  };
}

function restore() {
  if (!state.run) change(original(current(), state.selection));
}

function fix() {
  if (state.run) return;
  const parts = new Set([...state.selection].filter(i => !state.prepared.pinned[i]));
  if (!parts.size) return;
  const refs = [...new Set([...parts].map(i => state.source.parts[i].ref))];
  const rules = editRules(current().rules, { kind: 'fixed', refs });
  if (rules === current().rules) return message('Load a corrected constraints file to edit this rule.');
  change(original({ ...current(), rules }, new Set(matchingRefs(refs))));
}

function pin() {
  if (state.run || !state.selection.size) return;
  const layout = current(), pins = new Set(layout.pins);
  const add = [...state.selection].some(i => !state.prepared.pinned[i] && !pins.has(i));
  for (const i of state.selection) {
    if (add && !state.prepared.pinned[i]) pins.add(i);
    else pins.delete(i);
  }
  change({ ...layout, pins: [...pins] });
}

function rotate() {
  if (state.run || state.gesture || !state.selection.size) return;
  const next = simulation(groupMembers(state.selection));
  if (!next) return;
  for (const i of new Set([...state.selection].map(i => next.group.map[i]))) {
    if (!next.frozen[i]) next.sim.rotate(i, 1);
  }
  change({ ...current(), poses: next.poses() });
}

function cancelGesture() {
  const gesture = state.gesture;
  state.gesture = undefined;
  if (gesture && view.hasPointerCapture(gesture.pointer)) view.releasePointerCapture(gesture.pointer);
  updateCursor();
}

function point(event: MouseEvent) { return pointerWorld(view, state.camera, event); }
function partAt(at: Pt) { return hit(state.source, current().poses, state.order, at, 3 / state.camera.scale); }

view.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0 || state.gesture || state.run) return;
  const at = point(event), part = partAt(at);
  if (event.pointerType === 'touch') lastTouch = event.timeStamp;
  const extend = event.shiftKey;
  const mode = state.mode === 'select' && part < 0 ? 'box' : state.mode;
  if (mode === 'select') {
    const selection = new Set(state.selection);
    if (extend) {
      if (selection.has(part)) selection.delete(part);
      else selection.add(part);
    } else if (!selection.has(part) || selection.size > 1) {
      selection.clear(); selection.add(part);
    }
    select(selection);
  }
  state.gesture = { pointer: event.pointerId, mode, from: at, to: at, part, extend, moved: false, steps: 0 };
  view.setPointerCapture(event.pointerId);
  view.focus({ preventScroll: true });
});

function moveGesture(gesture: Gesture, at: Pt) {
  if (at.x === gesture.to.x && at.y === gesture.to.y) return;
  gesture.to = at;
  gesture.moved ||= Math.hypot(at.x - gesture.from.x, at.y - gesture.from.y) * state.camera.scale >= 4;
  if (gesture.mode === 'select' && gesture.moved && !gesture.extend && !gesture.failed) {
    if (state.prepared.pinned[gesture.part] || current().pins.includes(gesture.part)) return;
    const next = gesture.simulation ?? dragSimulation(gesture.part);
    if (!next || next.frozen[next.group.map[gesture.part]]) { gesture.failed = true; return; }
    const i = next.group.map[gesture.part], start = current().poses[next.group.members[i][0]];
    gesture.simulation = next;
    gesture.steps = 0;
    next.sim.grab(i, start.x + at.x - gesture.from.x, start.y + at.y - gesture.from.y);
    updateCursor();
  }
  requestDraw();
}

view.addEventListener('pointermove', event => {
  if (!event.isPrimary) return;
  const at = point(event), gesture = state.gesture;
  if (gesture?.pointer === event.pointerId) return moveGesture(gesture, at);
  if (state.run) return;
  const hovered = event.pointerType === 'touch' || state.mode !== 'select' ? -1 : partAt(at);
  if (hovered !== state.hovered) { state.hovered = hovered; updateCursor(); requestDraw(); }
});

view.addEventListener('pointerup', event => {
  const gesture = state.gesture;
  if (!gesture || event.pointerId !== gesture.pointer) return;
  moveGesture(gesture, point(event));
  cancelGesture();
  const { simulation, moved, mode, from, to, extend, part } = gesture;
  if (simulation) {
    if (!gesture.steps) simulation.sim.step();
    simulation.sim.release();
    change({ ...current(), poses: simulation.poses() });
  } else if (mode === 'keepout' && moved) {
    const box = rectangle(from, to);
    if (Math.min(box.x1 - box.x0, box.y1 - box.y0) * state.camera.scale >= 4) {
      const rounded = (n: number) => Number(n.toFixed(3));
      const value = { x0: rounded(box.x0), y0: rounded(box.y0), x1: rounded(box.x1), y1: rounded(box.y1), side: 'both' } as const;
      const rules = editRules(current().rules, { kind: 'keepout', value });
      if (rules !== current().rules) {
        change({ ...current(), rules });
        const entry = keepouts(rules).at(-1)!;
        inspectorView.selectKeepout(entry.area, entry.index);
      } else message('Load a corrected constraints file before drawing a keepout.');
      setMode('select');
    }
  } else if (mode === 'box') {
    const selected = extend ? new Set(state.selection) : new Set<number>();
    if (moved) {
      const area = boxCorners({ x: 0, y: 0, rot: 0 }, rectangle(from, to));
      state.source.parts.forEach((p, i) => {
        if (quadOverlap(area, boxCorners(current().poses[i], p.body)).depth > 0.001) selected.add(i);
      });
    }
    select(selected);
    setMode('select');
    message();
  } else if (mode === 'select' && !moved && event.pointerType === 'touch') {
    if (touchTap?.part === part && event.timeStamp - touchTap.time < 350) { rotate(); touchTap = undefined; }
    else touchTap = { part, time: event.timeStamp };
  }
  scheduleChecks();
  requestDraw();
});

for (const name of ['pointercancel', 'lostpointercapture']) {
  view.addEventListener(name, event => {
    if (state.gesture?.pointer !== (event as PointerEvent).pointerId) return;
    cancelGesture();
    scheduleChecks();
    requestDraw();
  });
}
view.addEventListener('pointerleave', () => { state.hovered = -1; updateCursor(); requestDraw(); });
view.addEventListener('dblclick', event => {
  if (event.timeStamp - lastTouch < 450 || state.mode !== 'select' || state.run) return;
  const part = partAt(point(event));
  if (part >= 0) { select(new Set([part])); rotate(); }
});

view.addEventListener('keydown', event => {
  if (state.run || state.gesture || event.ctrlKey || event.metaKey) return;
  const sequence = state.order;
  const last = [...state.selection].at(-1);
  const index = last === undefined ? -1 : sequence.indexOf(last);
  switch (event.key.toLowerCase()) {
    case 'r': rotate(); break;
    case 'p': pin(); break;
    case 'escape': select(new Set()); setMode('select'); message(); break;
    case 'arrowup':
    case 'arrowleft':
    case 'arrowdown':
    case 'arrowright': {
      const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
      const i = index === -1 ? (step === 1 ? 0 : sequence.length - 1) : (index + step + sequence.length) % sequence.length;
      const selected = event.shiftKey ? new Set(state.selection) : new Set<number>();
      selected.delete(sequence[i]); selected.add(sequence[i]);
      select(selected);
      break;
    }
    default: return;
  }
  event.preventDefault();
});

function navigateHistory(direction: typeof undo) {
  if (state.run || state.gesture) return;
  message();
  applyHistory(direction(state.history));
}

undoButton.addEventListener('click', () => navigateHistory(undo));
redoButton.addEventListener('click', () => navigateHistory(redo));
document.addEventListener('keydown', event => {
  if ((!event.ctrlKey && !event.metaKey) || event.altKey ||
      (event.target as HTMLElement).matches('input, textarea, select, [contenteditable]')) return;
  const key = event.key.toLowerCase();
  if (key === 'z' || key === 'y') {
    event.preventDefault();
    navigateHistory(key === 'y' || event.shiftKey ? redo : undo);
  }
});

boxButton.addEventListener('click', () => setMode(state.mode === 'box' ? 'select' : 'box'));
keepoutButton.addEventListener('click', () => setMode(state.mode === 'keepout' ? 'select' : 'keepout'));
heat.addEventListener('change', () => { state.heatmap = undefined; scheduleChecks(); requestDraw(); });
critical.addEventListener('change', requestDraw);
dark.addEventListener('change', () => { state.colors = theme(); requestDraw(); });
motion.addEventListener('change', requestDraw);
new ResizeObserver(requestDraw).observe(view);

function download(name: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  control<HTMLDetailsElement>('files').open = false;
}
const fileStem = () => state.source.name.trim().replace(/[^a-z0-9_.-]+/gi, '-') || 'board';

async function readFile(file: File | undefined, kind?: 'board' | 'rules') {
  if (!file) return;
  const request = ++openRequest;
  try {
    const data: unknown = JSON.parse((await file.text()).trimStart());
    if (request !== openRequest) return;
    if (kind === 'board' || kind !== 'rules' && data && typeof data === 'object' && 'parts' in data) {
      const board = parseBoard(data);
      openBoard(board);
      boardSelect.querySelector('[value=local]')?.remove();
      boardSelect.add(new Option(board.name, 'local'));
      boardSelect.value = 'local';
    } else {
      if (state.run) finishRun();
      cancelGesture();
      change({ ...current(), rules: data });
      inspectorView.selectKeepout();
      message('Loaded ' + file.name);
    }
  } catch (error) {
    if (request === openRequest) message(file.name + ' · ' + errorText(error));
  }
}

control('open-board').addEventListener('click', () => boardFile.click());
control('open-rules').addEventListener('click', () => {
  rulesFile.click();
  control<HTMLDetailsElement>('files').open = false;
});
boardFile.addEventListener('change', () => { void readFile(boardFile.files?.[0], 'board'); boardFile.value = ''; });
rulesFile.addEventListener('change', () => { void readFile(rulesFile.files?.[0], 'rules'); rulesFile.value = ''; });
control('save-rules').addEventListener('click', () => download(fileStem() + '.rubberband.json', current().rules));
control('save-poses').addEventListener('click', () => download(fileStem() + '-poses.json', poseExport(state.source, current().poses)));
window.addEventListener('dragover', event => {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
});
window.addEventListener('drop', event => {
  const file = event.dataTransfer?.files[0];
  if (file) { event.preventDefault(); void readFile(file); }
});

boardSelect.replaceChildren(...BOARDS.map((board, i) => new Option(board.name, String(i))));
boardSelect.addEventListener('change', () => {
  openRequest++;
  const source = BOARDS[Number(boardSelect.value)];
  if (source) openBoard(source);
});
const initial = BOARDS.findIndex(board => board.parts.length === Math.max(...BOARDS.map(b => b.parts.length)));
boardSelect.value = String(initial);
openBoard(BOARDS[initial]);
