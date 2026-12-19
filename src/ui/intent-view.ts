import { accessPoints, resolveAccess } from '../engine/access.ts';
import { compileIntent, intentErrors } from '../engine/compile-intent.ts';
import { evaluateIntent } from '../engine/evaluate-intent.ts';
import type { IntentMeasure } from '../engine/evaluate-intent.ts';
import { toWorld } from '../engine/geometry.ts';
import type { PadRef } from '../engine/geometry.ts';
import type { Claim, Terminal } from '../engine/intent.ts';
import { emptyIntent, padTerminal, terminalLabel } from '../engine/propose-intent.ts';
import type { Board, Pose, Pt } from '../engine/types.ts';
import type { IntentReview } from './intent-state.ts';

type End = { part: number; pad?: number };
export interface IntentOverlay {
  parts: Set<number>;
  paths: Pt[][];
  pads: Pt[];
  areas: { id: string; points: Pt[] }[];
  choices: Pt[];
}

const world = (board: Board, poses: Pose[], { part, pad }: End) => {
  const p = pad === undefined ? undefined : board.parts[part].pads[pad];
  return p ? toWorld(poses[part], p.x, p.y) : poses[part];
};

export function intentView(board: Board, { circuit, intent }: IntentReview) {
  const indices = new Map(board.parts.map((p, i) => [p.id, i]));
  const parts = new Map(circuit.parts.map(p => [p.id, p]));
  const refs = new Map<string, number>();
  for (const p of circuit.parts) refs.set(p.ref, (refs.get(p.ref) ?? 0) + 1);
  const all = new Map(intent.claims.map(c => [c.id, c]));
  const nets = new Map<string, PadRef[]>();
  board.parts.forEach((p, part) => p.pads.forEach((d, pad) => {
    if (d.net) {
      const refs = nets.get(d.net) ?? [];
      refs.push({ part, pad });
      nets.set(d.net, refs);
    }
  }));
  const endpoints = (t: { partId: string; pad?: string; padId?: string }): End[] => {
    const part = indices.get(t.partId);
    if (part === undefined) return [];
    if (t.pad === undefined) return [{ part }];
    const pads = board.parts[part].pads;
    const same = pads.flatMap((d, i) => d.num === t.pad ? [i] : []);
    const pin = t.padId && parts.get(t.partId)?.pads.find(d => d.id === t.padId && d.num === t.pad);
    const matches = t.padId ? same.filter(i => pads[i].id ? pads[i].id === t.padId :
      pin && pads[i].x === pin.x && pads[i].y === pin.y && pads[i].net === pin.net) : same;
    return matches.map(pad => ({ part, pad }));
  };
  function ownerChoices(c: Claim) {
    if (c.kind !== 'decoupling') return [];
    return circuit.parts.flatMap(p => {
      if (p.id === c.capacitor.partId) return [];
      return p.pads.flatMap(d => {
        const terminal = d.net === c.net ? padTerminal(p, d) : undefined;
        const pad = terminal && endpoints(terminal)[0];
        return terminal && pad?.pad !== undefined ? [{ ref: { part: pad.part, pad: pad.pad },
          terminal, label: [terminalLabel(parts, terminal), refs.get(p.ref)! > 1 ? p.id : undefined,
            d.name, d.type === 'power_in' ? 'power input' : undefined].filter(Boolean).join(' · ') }] : [];
      });
    }).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  }

  function highlight(ids: string[]) {
    const memberIndices = new Set<number>(), paths: End[][] = [], pads: End[] = [];
    const owners: { from: End; targets: End[] }[] = [];
    const areas: ReturnType<typeof resolveAccess>[] = [];
    const include = (ends: End[]) => ends.forEach(end => memberIndices.add(end.part));
    const addPath = (ends: End[]) => { include(ends); paths.push(ends); pads.push(...ends.filter(end => end.pad !== undefined)); };
    for (const id of ids) {
      const claim = all.get(id);
      if (!claim) { include(nets.get(id) ?? []); continue; }
      if (claim.kind === 'decoupling') {
        const from = endpoints(claim.capacitor)[0], targets = endpoints(claim.target);
        include([...(from ? [from] : []), ...targets]);
        if (from && targets.length) owners.push({ from, targets });
      } else if (claim.kind === 'group') include(claim.members.flatMap(partId => endpoints({ partId })));
      else if (claim.kind === 'relationship') addPath([...endpoints(claim.a).slice(0, 1), ...endpoints(claim.b).slice(0, 1)]);
      else if (claim.kind === 'interface') {
        for (const path of claim.paths) {
          const through = (path.through ?? []).flatMap((partId, i) => [path.nets[i], path.nets[i + 1]].flatMap(net =>
            (nets.get(net) ?? []).filter(ref => ref.part === indices.get(partId)).slice(0, 1)));
          addPath([...endpoints(path.from).slice(0, 1), ...through, ...endpoints(path.to).slice(0, 1)]);
        }
      } else if (claim.kind === 'access') {
        const part = indices.get(claim.partId);
        if (part === undefined) continue;
        memberIndices.add(part);
        areas.push(resolveAccess(claim, board.parts[part], part, claim.priority ?? 'moderate'));
      } else if (claim.kind === 'power') {
        include(nets.get(claim.net) ?? []);
        if (claim.source) pads.push(...endpoints(claim.source));
        for (const load of claim.loads ?? []) pads.push(...endpoints(load.terminal));
      } else for (const net of [...claim.nets, ...claim.from ?? []]) include(nets.get(net) ?? []);
    }
    return (poses: Pose[], choices: ReturnType<typeof ownerChoices>): IntentOverlay => {
      const at = (end: End) => world(board, poses, end);
      const links = owners.map(({ from, targets }) => {
        const start = at(from);
        const distance = (p: Pt) => Math.hypot(start.x - p.x, start.y - p.y);
        return [start, targets.map(at).reduce((a, b) => distance(b) < distance(a) ? b : a)];
      });
      return { parts: memberIndices, paths: [...paths.map(p => p.map(at)), ...links], pads: [...pads.map(at), ...links.flat()],
        areas: areas.flatMap(area => area.polygon ? [{ id: area.claim,
          points: accessPoints(area, board.parts[area.part].side, poses[area.part]) }] : []),
        choices: choices.map(c => at(c.ref)) };
    };
  }

  function measurement(c: Claim) {
    const ancestors: Claim[] = [], seen = new Set([c.id]);
    for (let g: Claim | undefined = c; g?.kind === 'group' && g.parent && !seen.has(g.parent); g = all.get(g.parent)) {
      seen.add(g.parent);
      const parent = all.get(g.parent);
      if (parent?.kind === 'group') ancestors.push({ ...parent, decision: 'accepted' });
    }
    const compiled = compileIntent(board, circuit, { ...emptyIntent(circuit), claims: [...ancestors.reverse(), { ...c, decision: 'accepted' }] });
    const errors = intentErrors(compiled).filter(d => d.claim === c.id);
    const issue = errors.map(d => d.message).join(' ') || compiled.coverage.find(v => v.claim === c.id)?.reason;
    const preview = { ...board, intent: compiled };
    return (poses: Pose[]) => {
      if (errors.length) return issue ?? '';
      const measure = evaluateIntent(preview, poses).find(m => m.claim === c.id);
      return measure ? (c.decision === 'accepted' ? '' : 'Preview · ') + describe(measure) : issue ?? '';
    };
  }

  return { ownerChoices, highlight, measurement, parts };
}

export function describe({ kind, what, measuredMm, targetMm, status, reason = '' }: IntentMeasure) {
  if (kind === 'access') return status === 'passed' ? 'The access space is clear.' : reason;
  if (measuredMm === undefined) return reason;
  return what + ': ' + measuredMm.toFixed(2) + ' mm. ' + (targetMm === undefined || status !== 'passed' && status !== 'failed' ? reason :
    (status === 'passed' ? 'Meets' : 'Misses') + ' the ' + targetMm + ' mm target.');
}

export function ownerAt(board: Board, poses: Pose[], choices: { terminal: Terminal; ref: PadRef }[], point: Pt, slop: number) {
  let best: Terminal | undefined, distance = Infinity;
  for (const { terminal, ref } of choices) {
    const center = world(board, poses, ref), pad = board.parts[ref.part].pads[ref.pad];
    const delta = toWorld({ x: 0, y: 0, rot: -poses[ref.part].rot }, point.x - center.x, point.y - center.y);
    const d = Math.hypot(delta.x, delta.y);
    if (Math.abs(delta.x) <= pad.w / 2 + slop && Math.abs(delta.y) <= pad.h / 2 + slop && d < distance) {
      best = terminal;
      distance = d;
    }
  }
  return best;
}
