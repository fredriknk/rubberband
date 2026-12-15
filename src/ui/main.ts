import { boxCorners, octLength, octPath, score, toWorld } from '../engine/geometry.ts';
import { Sim } from '../engine/sim.ts';
import type { SimParams } from '../engine/sim.ts';
import type { Board, Box, Part, Pose, Pt } from '../engine/types.ts';

declare const BOARDS: Board[];

function control<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const boardSelect = control<HTMLSelectElement>('board');
const startSelect = control<HTMLSelectElement>('start');
const speedSelect = control<HTMLSelectElement>('speed');
const play = control<HTMLButtonElement>('play');
const connectors = control<HTMLInputElement>('connectors');
const rails = control<HTMLInputElement>('rails');
const view = control<HTMLCanvasElement>('view');
const plot = control<HTMLCanvasElement>('plot');
const ctx = view.getContext('2d')!;
const chart = plot.getContext('2d')!;
const edit = control('edit');
const pin = control<HTMLButtonElement>('pin');
const rotateButton = control<HTMLButtonElement>('rotate');
const partLabel = control('part');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const dark = matchMedia('(prefers-color-scheme: dark)');
const length = control('length');
const human = control('human');
const crossings = control('crossings');
const overlaps = control('overlaps');
const outside = control('outside');
const history: number[] = [];
const isConnector = (part: Part) => !!part.connector || /^(J|USB|CN)/i.test(part.ref);

let board = BOARDS.find(board => /^esp32/i.test(board.name)) ?? BOARDS[0];
let sim: Sim;
let humanLength = 0;
let order: number[] = [];
let bounds: Box;
let camera = { x: 0, y: 0, scale: 1 };
let selected = -1;
let hovered = -1;
let drag: { pointer: number; part: number; down: Pt; offset: Pt; moved: boolean } | undefined;
let touchTap: { part: number; time: number } | undefined;
let lastTouch = -Infinity;
let playing = !motion.matches && !document.hidden;
let frame = 0;
let previousFrame = 0;
let tickCredit = 0;
let drawPending = false;
let scorePending = false;
let lastScore = -Infinity;
let renderCost = 2;

function theme() {
  const style = getComputedStyle(document.documentElement);
  const color = (name: string) => style.getPropertyValue('--' + name).trim();
  const cool = color('cool'), warm = color('warm'), hot = color('hot');
  return {
    mask: color('mask'), edge: color('edge'), chip: color('chip'), back: color('back'),
    pad: color('pad'), mark: color('mark'), accent: color('accent'), quiet: color('quiet'),
    mono: color('mono'),
    bands: Array.from({ length: 21 }, (_, i) =>
      `color-mix(in srgb, ${i <= 10 ? cool : warm}, ${i <= 10 ? warm : hot} ${(i <= 10 ? i : i - 10) * 10}%)`),
  };
}
let colors = theme();

function sizeCanvas(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  const ratio = window.devicePixelRatio || 1;
  const pixelsWide = Math.round(width * ratio), pixelsHigh = Math.round(height * ratio);
  if (canvas.width !== pixelsWide) canvas.width = pixelsWide;
  if (canvas.height !== pixelsHigh) canvas.height = pixelsHigh;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  return { width, height };
}

function path(points: Pt[]) {
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
}

function drawView() {
  const { width, height } = sizeCanvas(view, ctx);
  const fitMargin = 24;
  const scale = Math.min(
    (width - 2 * fitMargin) / Math.max(1, bounds.x1 - bounds.x0),
    (height - 2 * fitMargin) / Math.max(1, bounds.y1 - bounds.y0),
  );
  if (scale <= 0) return;
  camera = {
    x: (width - (bounds.x1 + bounds.x0) * scale) / 2,
    y: (height - (bounds.y1 + bounds.y0) * scale) / 2,
    scale,
  };
  ctx.save();
  ctx.translate(camera.x, camera.y);
  ctx.scale(scale, scale);

  path(board.outline);
  ctx.closePath();
  ctx.fillStyle = colors.mask;
  ctx.fill();
  ctx.strokeStyle = colors.edge;
  ctx.lineWidth = 1.4 / scale;
  ctx.stroke();
  for (const hole of board.holes ?? []) {
    path(hole);
    ctx.closePath();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fill();
    ctx.globalCompositeOperation = 'source-over';
    ctx.stroke();
  }
  const rail = drag?.moved ? sim.railFor(drag.part) : undefined;
  if (rail) {
    ctx.save();
    ctx.strokeStyle = colors.accent;
    ctx.globalAlpha = 0.35;
    ctx.lineWidth = 7 / scale;
    ctx.lineCap = 'round';
    path([rail.a, rail.b]);
    ctx.stroke();
    ctx.restore();
  }

  const ghost = 0.3 + 0.64 * Math.min(1, Math.max(0, sim.progress / 0.55));
  for (const index of order) {
    const part = board.parts[index];
    const pose = sim.poses[index];
    const { x0, y0, x1, y1 } = part.body;
    const bodyWidth = x1 - x0, bodyHeight = y1 - y0;
    const angle = pose.rot * Math.PI / 180;
    ctx.save();
    ctx.translate(pose.x, pose.y);
    ctx.rotate(-angle);
    ctx.fillStyle = part.side === 'B' ? colors.back : colors.chip;
    ctx.globalAlpha = (part.side === 'B' ? 0.8 : 1) * ghost;
    ctx.fillRect(x0, y0, bodyWidth, bodyHeight);
    if (index === hovered || index === selected || sim.pinned[index]) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = index === hovered || index === selected ? colors.accent : colors.pad;
      ctx.lineWidth = (index === selected || sim.pinned[index] ? 1.8 : 1.1) / scale;
      if (sim.pinned[index]) ctx.setLineDash([3 / scale, 2 / scale]);
      ctx.strokeRect(x0, y0, bodyWidth, bodyHeight);
    }
    ctx.restore();
  }

  for (const index of order) {
    const part = board.parts[index], pose = sim.poses[index];
    ctx.save();
    ctx.translate(pose.x, pose.y);
    ctx.rotate(-pose.rot * Math.PI / 180);
    ctx.fillStyle = colors.pad;
    ctx.globalAlpha = (part.side === 'B' ? 0.8 : 1) * ghost;
    for (const pad of part.pads) ctx.fillRect(pad.x - pad.w / 2, pad.y - pad.h / 2, pad.w, pad.h);
    ctx.restore();
  }

  const bands = sim.bands();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const highlight of [false, true]) {
    for (const band of bands) {
      const active = band.a.part === hovered || band.b.part === hovered;
      if (active !== highlight) continue;
      const span = octLength(band.b.x - band.a.x, band.b.y - band.a.y);
      const colorIndex = Math.min(20, Math.round(span));
      ctx.strokeStyle = colors.bands[colorIndex];
      ctx.globalAlpha = active ? 0.98 : band.kind === 'decap' ? 0.45 : hovered >= 0 ? 0.2 : 0.9;
      ctx.lineWidth = (band.kind === 'decap' ? 1.1 : Math.max(1.3, 3 - span * 0.08) + (active ? 1.2 : 0)) / scale;
      path(octPath(band.a, band.b));
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;

  for (const index of order) {
    const part = board.parts[index], pose = sim.poses[index];
    if (part.connector) {
      const { facing: { x, y }, front } = part.connector;
      const size = 4 / scale;
      const tip = toWorld(pose, (front + size * 0.5) * x, (front + size * 0.5) * y);
      const base = front - size * 0.5;
      path([toWorld(pose, base * x + size * y, base * y - size * x), tip,
        toWorld(pose, base * x - size * y, base * y + size * x)]);
      ctx.lineWidth = 1.8 / scale;
      ctx.strokeStyle = colors.mark;
      ctx.stroke();
    }
    const { x0, y0, x1, y1 } = part.body;
    const bodyWidth = x1 - x0, bodyHeight = y1 - y0, angle = pose.rot * Math.PI / 180;
    const cosine = Math.abs(Math.cos(angle)), sine = Math.abs(Math.sin(angle));
    const center = toWorld(pose, (x0 + x1) / 2, (y0 + y1) / 2);
    const fontSize = Math.min(12, Math.min(bodyWidth, bodyHeight) * scale * 0.64);
    if (fontSize < 8) continue;
    ctx.font = `600 ${fontSize / scale}px ${colors.mono}`;
    const textWidth = ctx.measureText(part.ref).width + 4 / scale;
    const textHeight = (fontSize + 2) / scale;
    if (cosine * textWidth + sine * textHeight > bodyWidth ||
        sine * textWidth + cosine * textHeight > bodyHeight) continue;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 2.5 / scale;
    ctx.strokeStyle = part.side === 'B' ? colors.back : colors.chip;
    ctx.strokeText(part.ref, center.x, center.y);
    ctx.fillStyle = colors.mark;
    ctx.fillText(part.ref, center.x, center.y);
  }
  ctx.restore();
}

function drawHistory() {
  const { width, height } = sizeCanvas(plot, chart);
  const low = Math.min(humanLength, ...history);
  const span = Math.max(1, Math.max(humanLength, ...history) - low);
  const y = (value: number) => height - 4 - (value - low) * (height - 8) / span;
  chart.beginPath();
  chart.setLineDash([3, 3]);
  chart.strokeStyle = colors.quiet;
  chart.lineWidth = 1;
  chart.moveTo(0, y(humanLength));
  chart.lineTo(width, y(humanLength));
  chart.stroke();
  chart.setLineDash([]);
  chart.beginPath();
  chart.strokeStyle = colors.accent;
  chart.lineWidth = 1.7;
  history.forEach((value, index) => {
    const x = 2 + (width - 4) * index / Math.max(1, history.length - 1);
    if (index === 0) chart.moveTo(x, y(value));
    else chart.lineTo(x, y(value));
  });
  chart.stroke();
}

function readScore() {
  const result = score(board, sim.poses);
  length.textContent = `${result.length.toFixed(1)} mm`;
  crossings.textContent = String(result.crossings);
  overlaps.textContent = String(result.bodyOverlaps);
  outside.textContent = String(result.outside);
  history.push(result.length);
  if (history.length > 120) history.shift();
  drawHistory();
}

function requestFrame() {
  if (frame === 0 && !document.hidden) frame = requestAnimationFrame(update);
}

function invalidate(posesChanged = false) {
  drawPending = true;
  scorePending ||= posesChanged;
  requestFrame();
}

function setPlaying(value: boolean) {
  playing = value;
  play.textContent = playing ? 'Pause' : 'Play';
  previousFrame = 0;
  tickCredit = 0;
  requestFrame();
}

function update(time: number) {
  frame = 0;
  const began = performance.now();
  if (playing || drag?.moved) {
    const elapsed = previousFrame ? Math.min(50, time - previousFrame) : 0;
    previousFrame = time;
    tickCredit = Math.min(18, tickCredit + elapsed * (1500 / 9000) * Number(speedSelect.value));
    const shouldScore = time - lastScore >= 100;
    const deadline = began + Math.max(1, 10 - renderCost - (shouldScore ? 1 : 0));
    while (tickCredit >= 1 && (!sim.done || drag?.moved) && performance.now() < deadline) {
      sim.step();
      tickCredit--;
      drawPending = scorePending = true;
    }
    if (playing && sim.done && !drag?.moved) setPlaying(false);
  }
  const renderStart = performance.now();
  if (drawPending) {
    drawPending = false;
    drawView();
    renderCost = 0.8 * renderCost + 0.2 * (performance.now() - renderStart);
  }
  if (scorePending && time - lastScore >= 100) {
    scorePending = false;
    lastScore = time;
    readScore();
  }
  if (playing || drag?.moved || scorePending) requestFrame();
}

function syncSelection() {
  const part = board.parts[selected];
  edit.hidden = !part;
  control('hint').hidden = !!part;
  if (!part) return;
  partLabel.textContent = part.ref;
  pin.textContent = sim.pinned[selected] ? 'Unpin' : 'Pin';
  pin.setAttribute('aria-pressed', String(sim.pinned[selected]));
  pin.disabled = connectors.checked && isConnector(part);
  rotateButton.disabled = !!part.connector && (sim.pinned[selected] || !!sim.railFor(selected));
}

function endDrag() {
  if (!drag) return;
  const { pointer, moved } = drag;
  drag = undefined;
  if (moved) { sim.release(); setPlaying(true); } // let the others settle around it
  if (view.hasPointerCapture(pointer)) view.releasePointerCapture(pointer);
  if (!playing) previousFrame = tickCredit = 0;
}

function restart() {
  endDrag();
  const start = board.starts[startSelect.value].map((pose, index) =>
    connectors.checked && isConnector(board.parts[index]) ? board.starts.human[index] : pose);
  sim.restart(start, 1);
  syncSelection();
  const points = board.outline.concat(board.parts.flatMap((part, index) => boxCorners(start[index], part.body)));
  bounds = {
    x0: Math.min(...points.map(point => point.x)), y0: Math.min(...points.map(point => point.y)),
    x1: Math.max(...points.map(point => point.x)), y1: Math.max(...points.map(point => point.y)),
  };
  history.length = 0;
  drawHistory();
  setPlaying(playing);
  invalidate(true);
}

function loadBoard() {
  endDrag();
  const params = sim?.params;
  board = BOARDS[Number(boardSelect.value)];
  // Back side first, then big parts before small ones, so nothing hides under a module.
  const area = (i: number) => { const b = board.parts[i].body; return (b.x1 - b.x0) * (b.y1 - b.y0); };
  order = board.parts.map((_, i) => i).sort((a, b) =>
    Number(board.parts[a].side === 'F') - Number(board.parts[b].side === 'F') || area(b) - area(a));
  startSelect.replaceChildren(...Object.keys(board.starts)
    .sort((a, b) => Number(a === 'human') - Number(b === 'human'))
    .map(key => new Option(({ scramble1: 'Scramble 1', scramble2: 'Scramble 2', human: 'Human' })[key] ?? key, key)));
  startSelect.value = 'scramble1' in board.starts ? 'scramble1' : Object.keys(board.starts)[0];
  sim = new Sim(board, board.starts[startSelect.value], 1);
  if (params) Object.assign(sim.params, params);
  sim.params.rails = rails.checked;
  board.parts.forEach((part, index) => {
    if (connectors.checked && isConnector(part)) sim.pinned[index] = true;
  });
  selected = hovered = -1;
  touchTap = undefined;
  humanLength = score(board, board.starts.human).length;
  human.textContent = `${humanLength.toFixed(1)} mm`;
  restart();
}

function pointerWorld(event: MouseEvent): Pt {
  const rect = view.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left - camera.x) / camera.scale,
    y: (event.clientY - rect.top - camera.y) / camera.scale,
  };
}

function hit(point: Pt): number {
  for (let position = order.length - 1; position >= 0; position--) {
    const index = order[position];
    const pose = sim.poses[index];
    const local: Pose = { x: 0, y: 0, rot: -pose.rot };
    const { x, y } = toWorld(local, point.x - pose.x, point.y - pose.y);
    const box = board.parts[index].body;
    const slop = 2 / camera.scale;
    if (x >= box.x0 - slop && x <= box.x1 + slop && y >= box.y0 - slop && y <= box.y1 + slop) return index;
  }
  return -1;
}

function select(index: number) {
  selected = index;
  syncSelection();
  invalidate();
}

function rotate(index: number) {
  if (index < 0) return;
  sim.rotate(index, 1);
  setPlaying(true);
  invalidate(true);
}

function togglePin() {
  if (selected < 0 || pin.disabled) return;
  sim.pinned[selected] = !sim.pinned[selected];
  syncSelection();
  invalidate();
}

view.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0 || drag) return;
  const point = pointerWorld(event);
  select(hit(point));
  if (event.pointerType === 'touch') lastTouch = event.timeStamp;
  if (selected < 0) return;
  const pose = sim.poses[selected];
  drag = {
    pointer: event.pointerId, part: selected, down: point,
    offset: { x: pose.x - point.x, y: pose.y - point.y }, moved: false,
  };
  view.setPointerCapture(event.pointerId);
});
view.addEventListener('pointermove', event => {
  if (!event.isPrimary) return;
  const point = pointerWorld(event);
  if (drag?.pointer === event.pointerId) {
    if (!sim.pinned[drag.part] &&
        (drag.moved || Math.hypot(point.x - drag.down.x, point.y - drag.down.y) * camera.scale >= 3)) {
      drag.moved = true;
      sim.grab(drag.part, point.x + drag.offset.x, point.y + drag.offset.y);
      invalidate(true);
    }
    return;
  }
  const next = event.pointerType === 'touch' ? -1 : hit(point);
  if (next === hovered) return;
  hovered = next;
  view.style.cursor = hovered >= 0 ? 'grab' : '';
  invalidate();
});
view.addEventListener('pointerup', event => {
  if (drag?.pointer !== event.pointerId) return;
  const { part, moved } = drag;
  endDrag();
  if (event.pointerType === 'touch') {
    lastTouch = event.timeStamp;
    if (!moved && touchTap?.part === part && lastTouch - touchTap.time < 350) {
      rotate(part);
      touchTap = undefined;
    } else {
      touchTap = moved ? undefined : { part, time: lastTouch };
    }
  }
  invalidate(moved);
});
for (const eventName of ['pointercancel', 'lostpointercapture']) {
  view.addEventListener(eventName, event => {
    if (drag?.pointer !== (event as PointerEvent).pointerId) return;
    endDrag();
    invalidate(true);
  });
}
view.addEventListener('pointerleave', () => {
  hovered = -1;
  invalidate();
});
view.addEventListener('dblclick', event => {
  if (event.timeStamp - lastTouch < 500) return;
  const index = hit(pointerWorld(event));
  select(index);
  rotate(index);
});
view.addEventListener('keydown', event => {
  switch (event.key.toLowerCase()) {
    case 'r': rotate(selected); break;
    case 'p': togglePin(); break;
    case 'arrowright':
    case 'arrowdown': select((selected + 1) % board.parts.length); break;
    case 'arrowleft':
    case 'arrowup': select((Math.max(0, selected) + board.parts.length - 1) % board.parts.length); break;
    default: return;
  }
  event.preventDefault();
});

for (const [key, label, max] of [
  ['tension', 'Tension', 3], ['detent', '45° snap', 3], ['gap', 'Gap', 2], ['shake', 'Shake', 3],
] as const satisfies ReadonlyArray<readonly [keyof SimParams, string, number]>) {
  const field = document.createElement('label');
  const input = document.createElement('input');
  const output = document.createElement('output');
  input.type = 'range';
  input.min = '0';
  input.max = String(max);
  input.step = '0.05';
  input.id = key;
  output.htmlFor.value = key;
  input.value = String(key === 'gap' ? 0 : 1);
  const write = () => { output.value = `${input.valueAsNumber.toFixed(2)}${key === 'gap' ? ' mm' : ''}`; };
  input.addEventListener('input', () => {
    sim.params[key] = input.valueAsNumber;
    write();
  });
  write();
  field.append(label, output, input);
  control('params').append(field);
}

boardSelect.replaceChildren(...BOARDS.map((board, index) => new Option(board.name, String(index))));
boardSelect.value = String(BOARDS.indexOf(board));
boardSelect.addEventListener('change', loadBoard);
startSelect.addEventListener('change', restart);
control('restart').addEventListener('click', restart);
rotateButton.addEventListener('click', () => rotate(selected));
pin.addEventListener('click', togglePin);
play.addEventListener('click', () => {
  if (sim.done) restart();
  setPlaying(!playing);
});
connectors.addEventListener('change', () => {
  board.parts.forEach((part, index) => {
    if (isConnector(part)) sim.pinned[index] = part.locked || connectors.checked;
  });
  restart();
});
rails.addEventListener('change', () => {
  sim.params.rails = rails.checked;
  restart();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    endDrag();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    setPlaying(false);
  } else {
    invalidate(true);
  }
});
dark.addEventListener('change', () => {
  colors = theme();
  drawHistory();
  invalidate();
});
motion.addEventListener('change', () => {
  if (motion.matches) setPlaying(false);
});
loadBoard();
const resize = new ResizeObserver(() => {
  drawHistory();
  invalidate();
});
resize.observe(view);
resize.observe(plot);
