import { bounds } from '../engine/constraint-geometry.ts';
import type { Keepout } from '../engine/constraint-schema.ts';
import { boxCorners, octLength, octPath, toWorld } from '../engine/geometry.ts';
import type { Band, Board, Box, Pose, Pt } from '../engine/types.ts';
import type { Prepared } from './placement.ts';
import { AccessLayout, accessPoints } from '../engine/access.ts';
import type { IntentOverlay } from './intent-view.ts';

export function theme() {
  const style = getComputedStyle(document.documentElement);
  const color = (name: string) => style.getPropertyValue('--' + name).trim();
  const cool = color('cool'), warm = color('warm'), hot = color('hot');
  return {
    mask: color('mask'), edge: color('edge'), chip: color('chip'), back: color('back'),
    pad: color('pad'), mark: color('mark'), accent: color('accent'), quiet: color('quiet'),
    hot, warm, mono: color('mono'),
    bands: Array.from({ length: 21 }, (_, i) =>
      'color-mix(in srgb, ' + (i <= 10 ? cool : warm) + ', ' + (i <= 10 ? warm : hot) +
      ' ' + (i <= 10 ? i : i - 10) * 10 + '%)'),
  };
}

export function fitBounds(board: Board, ...layouts: Pose[][]) {
  return bounds(board.outline.concat(layouts.flatMap(poses =>
    board.parts.flatMap((part, i) => boxCorners(poses[i], part.body)).concat(
      board.intent?.access?.flatMap(rule => accessPoints(rule, board.parts[rule.part].side, poses[rule.part])) ?? []))));
}

export function drawOrder(board: Board) {
  const areas = board.parts.map(({ body: { x0, x1, y0, y1 } }) => (x1 - x0) * (y1 - y0));
  return board.parts.map((_, i) => i).sort((a, b) =>
    Number(board.parts[a].side === 'F') - Number(board.parts[b].side === 'F') || areas[b] - areas[a]);
}

export const rectangle = (a: Pt, b: Pt): Box => ({
  x0: Math.min(a.x, b.x), x1: Math.max(a.x, b.x), y0: Math.min(a.y, b.y), y1: Math.max(a.y, b.y),
});

export interface Camera { x: number; y: number; scale: number }

export function pointerWorld(canvas: HTMLCanvasElement, camera: Camera, event: MouseEvent) {
  const rect = canvas.getBoundingClientRect();
  return { x: (event.clientX - rect.left - camera.x) / camera.scale, y: (event.clientY - rect.top - camera.y) / camera.scale };
}

export function hit(board: Board, poses: Pose[], order: number[], point: Pt, slop: number) {
  for (let position = order.length - 1; position >= 0; position--) {
    const i = order[position], pose = poses[i], box = board.parts[i].body;
    const { x, y } = toWorld({ x: 0, y: 0, rot: -pose.rot }, point.x - pose.x, point.y - pose.y);
    if (x >= box.x0 - slop && x <= box.x1 + slop && y >= box.y0 - slop && y <= box.y1 + slop) return i;
  }
  return -1;
}

interface View {
  prepared: Prepared;
  poses: Pose[];
  bands: Band[];
  frame: Box;
  order: number[];
  colors: ReturnType<typeof theme>;
  keepouts?: Keepout[];
  selected?: Set<number>;
  violations?: Set<number>;
  pins?: Set<number>;
  critical?: Map<string, number>;
  heat?: { x: number; y: number; usage: number }[];
  overlay?: { box: Box; keepout: boolean };
  activeKeepout?: Keepout;
  hovered?: number;
  intent?: IntentOverlay;
}

export function drawBoard(canvas: HTMLCanvasElement, view: View): Camera {
  const { prepared: { board, compiled }, poses, colors, frame, order, bands } = view;
  const ctx = canvas.getContext('2d')!;
  const width = canvas.clientWidth, height = canvas.clientHeight;
  const ratio = devicePixelRatio || 1;
  const pixelsWide = Math.round(width * ratio), pixelsHigh = Math.round(height * ratio);
  if (canvas.width !== pixelsWide) canvas.width = pixelsWide;
  if (canvas.height !== pixelsHigh) canvas.height = pixelsHigh;
  const margin = width < 450 ? 15 : 25;
  const scale = Math.max(0.01, Math.min((width - 2 * margin) / Math.max(1, frame.x1 - frame.x0),
    (height - 2 * margin) / Math.max(1, frame.y1 - frame.y0)));
  const camera = { x: (width - (frame.x0 + frame.x1) * scale) / 2, y: (height - (frame.y0 + frame.y1) * scale) / 2, scale };
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.translate(camera.x, camera.y);
  ctx.scale(scale, scale);

  function trace(points: Pt[]) {
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  }
  function line(points: Pt[]) {
    ctx.beginPath();
    trace(points);
  }
  function area(points: Pt[], color: string, alpha: number, dashed = true) {
    line(points);
    ctx.closePath();
    ctx.fillStyle = ctx.strokeStyle = color;
    ctx.globalAlpha = alpha;
    ctx.fill();
    ctx.globalAlpha = 0.9;
    ctx.lineWidth = 1.35 / scale;
    if (dashed) ctx.setLineDash([4 / scale, 3 / scale]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  line(board.outline);
  ctx.closePath();
  for (const hole of board.holes ?? []) {
    trace(hole);
    ctx.closePath();
  }
  ctx.fillStyle = colors.mask;
  ctx.fill('evenodd');
  ctx.strokeStyle = colors.edge;
  ctx.lineWidth = 1.45 / scale;
  ctx.stroke();
  if (view.heat?.length) {
    ctx.save();
    ctx.clip('evenodd');
    for (const { x, y, usage } of view.heat) {
      ctx.fillStyle = usage >= 1 ? colors.hot : colors.warm;
      ctx.globalAlpha = Math.min(0.77, 0.63 * usage);
      ctx.fillRect(x, y, 1, 1);
    }
    ctx.restore();
  }
  const origin = { x: 0, y: 0, rot: 0 };
  for (const keepout of [...board.keepouts ?? [], ...view.keepouts ?? []]) {
    area(keepout.points ?? boxCorners(origin, keepout), keepout === view.activeKeepout ? colors.accent : colors.warm, 0.15);
  }
  for (const { part, strips } of compiled.antennas) {
    for (const strip of strips) area(boxCorners(poses[part], strip.box), colors.warm, strip.hard ? 0.16 : 0.08, !strip.hard);
  }
  const accessBlockers = new Set<number>(), drawnAccess = new Set<string>();
  if (board.intent?.access?.length) {
    for (const { rule, points, edge, blockers } of new AccessLayout(board).findings(i => poses[i])) {
      const active = view.intent?.areas.some(a => a.id === rule.claim);
      area(points, edge || blockers.length ? colors.hot : colors.accent, active ? 0.28 : 0.16, !active);
      drawnAccess.add(rule.claim);
      for (const b of blockers) if (b.part !== undefined) accessBlockers.add(b.part);
    }
  }
  for (const { id, points } of view.intent?.areas ?? []) if (!drawnAccess.has(id) && points.length) area(points, colors.accent, 0.23);

  for (const i of order) {
    const part = board.parts[i], pose = poses[i];
    const { x0, y0, x1, y1 } = part.body;
    const bodyWidth = x1 - x0, bodyHeight = y1 - y0;
    ctx.save();
    ctx.translate(pose.x, pose.y);
    ctx.rotate(-pose.rot * Math.PI / 180);
    ctx.fillStyle = part.side === 'B' ? colors.back : colors.chip;
    ctx.globalAlpha = part.side === 'B' ? 0.72 : 0.9;
    ctx.fillRect(x0, y0, bodyWidth, bodyHeight);
    ctx.fillStyle = colors.pad;
    for (const pad of part.pads) ctx.fillRect(pad.x - pad.w / 2, pad.y - pad.h / 2, pad.w, pad.h);
    ctx.restore();
  }

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const band of bands) {
    const priority = (view.critical?.get(band.net) ?? 1) > 1;
    const active = band.a.part === view.hovered || band.b.part === view.hovered ||
      view.selected?.has(band.a.part) || view.selected?.has(band.b.part);
    const span = octLength(band.b.x - band.a.x, band.b.y - band.a.y);
    ctx.strokeStyle = priority ? colors.accent : colors.bands[Math.min(20, Math.round(span))];
    ctx.globalAlpha = active || priority ? 0.98 : view.critical?.size || view.selected?.size ? 0.30 : 0.72;
    ctx.lineWidth = ((active || priority ? 0.9 : 0) + Math.max(1, 2.15 - span * 0.07)) / scale;
    line(octPath(band.a, band.b));
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  if (view.intent) {
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 2.25 / scale;
    ctx.setLineDash([5 / scale, 3 / scale]);
    for (const path of view.intent.paths) if (path.length > 1) { line(path); ctx.stroke(); }
    ctx.setLineDash([]);
    for (const [points, radius, color] of [[view.intent.pads, 6, colors.accent], [view.intent.choices, 4, colors.warm]] as const) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.8 / scale;
      for (const p of points) { ctx.beginPath(); ctx.arc(p.x, p.y, radius / scale, 0, 2 * Math.PI); ctx.stroke(); }
    }
  }

  for (const i of order) {
    const part = board.parts[i], pose = poses[i];
    const selected = view.selected?.has(i), violated = view.violations?.has(i) || accessBlockers.has(i), pinned = view.pins?.has(i);
    const related = view.intent?.parts.has(i);
    if (selected || violated || pinned || related || i === view.hovered) {
      const points = boxCorners(pose, part.body);
      line(points);
      ctx.closePath();
      ctx.strokeStyle = violated ? colors.hot : selected || related || i === view.hovered ? colors.accent : colors.pad;
      ctx.lineWidth = (selected || violated || related ? 2.2 : 1.25) / scale;
      if (pinned && !violated && !selected && !related) ctx.setLineDash([3 / scale, 2 / scale]);
      ctx.stroke();
      ctx.setLineDash([]);
      if ((selected || related) && violated) {
        ctx.strokeStyle = colors.accent;
        ctx.setLineDash([3 / scale, 4 / scale]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    if (part.connector) {
      const { facing: { x, y }, front } = part.connector;
      const size = 3.5 / scale, base = front - size / 2;
      line([toWorld(pose, base * x + size * y, base * y - size * x),
        toWorld(pose, (front + size / 2) * x, (front + size / 2) * y),
        toWorld(pose, base * x - size * y, base * y + size * x)]);
      ctx.lineWidth = 1.5 / scale;
      ctx.strokeStyle = colors.mark;
      ctx.stroke();
    }
    const { x0, y0, x1, y1 } = part.body;
    const w = x1 - x0, h = y1 - y0;
    const size = Math.min(12, Math.min(w, h) * scale * 0.64);
    if (size < 8) continue;
    const c = Math.abs(Math.cos(pose.rot * Math.PI / 180)), s = Math.abs(Math.sin(pose.rot * Math.PI / 180));
    ctx.font = '600 ' + size / scale + 'px ' + colors.mono;
    const textWidth = ctx.measureText(part.ref).width + 4 / scale;
    const textHeight = (size + 2) / scale;
    if (c * textWidth + s * textHeight > w || s * textWidth + c * textHeight > h) continue;
    const at = toWorld(pose, (x0 + x1) / 2, (y0 + y1) / 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 2.5 / scale;
    ctx.strokeStyle = colors.chip;
    ctx.strokeText(part.ref, at.x, at.y);
    ctx.fillStyle = colors.mark;
    ctx.fillText(part.ref, at.x, at.y);
  }

  if (view.overlay) area(boxCorners(origin, view.overlay.box), view.overlay.keepout ? colors.warm : colors.accent, 0.15);
  return camera;
}
