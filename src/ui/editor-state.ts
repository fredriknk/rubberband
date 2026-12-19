import { glob } from '../engine/constraint-schema.ts';
import type { Edge, Keepout } from '../engine/constraint-schema.ts';
import type { Board, Pose } from '../engine/types.ts';
import type { IntentReview } from './intent-state.ts';

export interface Layout {
  poses: Pose[];
  rules: unknown;
  pins: number[];
  review?: IntentReview;
}

export interface History {
  past: Layout[];
  current: Layout;
  future: Layout[];
}

export const historyFor = (current: Layout): History => ({ past: [], current, future: [] });

export function commit(history: History, current: Layout): History {
  if (current === history.current || current.review === history.current.review &&
      JSON.stringify([current.poses, current.rules, current.pins]) ===
      JSON.stringify([history.current.poses, history.current.rules, history.current.pins])) return history;
  return { past: [...history.past.slice(-79), history.current], current, future: [] };
}

export function undo({ past, current, future }: History): History {
  return past.length ? { past: past.slice(0, -1), current: past[past.length - 1], future: [current, ...future] }
    : { past, current, future };
}

export function redo({ past, current, future }: History): History {
  return future.length ? { past: [...past, current], current: future[0], future: future.slice(1) }
    : { past, current, future };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const ruleObject = (value: unknown) => record(value) ?? {};

type Edit =
  | { kind: 'fixed'; refs: string[] }
  | { kind: 'edges'; refs: string[]; value: Edge[] }
  | { kind: 'orientation'; refs: string[]; value: number[] }
  | { kind: 'groups' | 'lockedGroups' | 'align'; refs: string[] }
  | { kind: 'keepout'; value: Keepout; index?: number }
  | { kind: 'remove'; key: string; entry?: string | number };

export function editRules(raw: unknown, edit: Edit): unknown {
  if (!record(raw)) return raw;
  const next = { ...ruleObject(raw) };
  if (edit.kind === 'remove') {
    const { key, entry } = edit;
    if (typeof entry === 'number') next[key] = list(next[key]).filter((_, i) => i !== entry);
    else if (typeof entry === 'string') {
      const mapping = { ...ruleObject(next[key]) };
      delete mapping[entry];
      next[key] = mapping;
    } else delete next[key];
  } else if (edit.kind === 'keepout') {
    if (next.keepouts !== undefined && !Array.isArray(next.keepouts)) return raw;
    const areas = list(next.keepouts);
    next.keepouts = edit.index === undefined ? [...areas, edit.value] :
      areas.map((area, i) => i === edit.index ? edit.value : area);
  } else if (edit.kind === 'edges' || edit.kind === 'orientation') {
    if (next[edit.kind] !== undefined && !record(next[edit.kind])) return raw;
    next[edit.kind] = { ...ruleObject(next[edit.kind]), ...Object.fromEntries(edit.refs.map(ref => [ref, edit.value])) };
  } else {
    if (next[edit.kind] !== undefined && !Array.isArray(next[edit.kind])) return raw;
    const entries = list(next[edit.kind]);
    if (edit.kind === 'fixed') next.fixed = [...new Set([...entries, ...edit.refs])];
    else next[edit.kind] = [...entries, edit.kind === 'groups' ? { parts: edit.refs } : edit.refs];
  }
  return next;
}

export const ruleLabels: Record<string, string> = {
  fixed: 'Fixed', edges: 'Edge', orientation: 'Allowed rotations', regions: 'Region', roles: 'Role',
  prefer: 'Preferred rotations', keepoutOwners: 'Keepout owner', groups: 'Group',
  lockedGroups: 'Locked group', align: 'Align', oppositeEdges: 'Opposite edges',
  near: 'Near', apart: 'Apart', symmetric: 'Symmetric', isolation: 'Isolation', keepouts: 'Keepout',
  antenna: 'Antenna',
};

function strings(value: unknown): string[] {
  return typeof value === 'string' ? [value] : list(value).flatMap(strings);
}

export function selectionRules(raw: unknown, refs: string[], nets: string[]) {
  return Object.entries(ruleObject(raw)).flatMap(([key, value]) => {
    if (!Object.hasOwn(ruleLabels, key) || key === 'keepouts') return [];
    const mapping = record(value);
    const entries: [string | number, unknown][] = mapping
      ? Object.entries(mapping) : list(value).map((item, i) => [i, item]);
    return entries.flatMap(([entry, item]) => {
      const fields = ruleObject(item);
      const patterns = typeof entry === 'string' ? key === 'keepoutOwners' ? strings(item) : [entry] :
        strings(fields.parts ?? fields.nets ?? item).concat(strings([fields.a, fields.b, fields.pairs, fields.around, fields.from]));
      if (!patterns.some(pattern => (key === 'isolation' ? nets : refs).some(ref => glob(pattern).test(ref)))) return [];
      const detail = typeof entry === 'string' && key !== 'keepoutOwners' ? ' · ' +
        (Array.isArray(item) ? item.join(', ') : typeof item === 'object' ? JSON.stringify(item) : item) : '';
      const name = typeof fields.name === 'string' ? ' · ' + fields.name : '';
      return [{ key, entry, text: ruleLabels[key] + name + ' · ' + patterns.join(', ') + detail }];
    });
  });
}

export function poseExport(board: Board, poses: Pose[]) {
  return { poses: Object.fromEntries(board.parts.flatMap((part, i) => part.locked ? [] : [[part.id, poses[i]]])) };
}
