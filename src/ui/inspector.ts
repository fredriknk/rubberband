import type { Edge, Keepout } from '../engine/constraint-schema.ts';
import { ruleLabels, ruleObject, selectionRules } from './editor-state.ts';
import type { editRules, Layout } from './editor-state.ts';
import type { Finding, Prepared } from './placement.ts';

export function control<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const dimensions = ['x0', 'y0', 'x1', 'y1'] as const;
export const keepoutName = (area: Keepout, i: number) => area.name ?? 'Keepout ' + (i + 1);
export function keepouts(raw: unknown): { area: Keepout; index: number }[] {
  const stored = ruleObject(raw).keepouts;
  return Array.isArray(stored) ? stored.flatMap((area, index) => area && dimensions.every(k => Number.isFinite(area[k])) &&
    area.x0 < area.x1 && area.y0 < area.y1 ? [{ area: area as Keepout, index }] : []) : [];
}

function button(label: string, click: () => void) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  element.addEventListener('click', click);
  return element;
}

function row(...children: (HTMLElement | string)[]) {
  const li = document.createElement('li');
  li.append(...children);
  return li;
}

const findingText = ({ rule, refs, detail }: Finding) =>
  [ruleLabels[rule] ?? rule, refs.join(', '), detail].filter(Boolean).join(' · ');

interface InspectorActions {
  edit(edit: Parameters<typeof editRules>[1]): void;
  restore(): void;
  rotate(): void;
  fix(): void;
  pin(): void;
  unpin(i: number): void;
  focus(finding: Finding): void;
  message(text: string): void;
  highlight(area?: Keepout): void;
}

export function inspector(actions: InspectorActions) {
  const selectionTools = control('selection-tools'), summary = control('selection-summary');
  const ruleKind = control<HTMLSelectElement>('rule-kind');
  const ruleForm = control<HTMLFormElement>('rule-form');
  const keepoutForm = control<HTMLFormElement>('keepout-form');
  const name = control<HTMLInputElement>('keepout-name'), side = control<HTMLSelectElement>('keepout-side');
  const coordinateInputs = dimensions.map(key => control<HTMLInputElement>(key));
  const pin = control<HTMLButtonElement>('pin');
  const restore = control<HTMLButtonElement>('restore');
  const fix = control<HTMLButtonElement>('fix');
  const rotate = control<HTMLButtonElement>('rotate');
  const more = control<HTMLButtonElement>('more-findings');
  let refs: string[] = [];
  let editing: { area: Keepout; index?: number } | undefined;
  let all = false;
  let violations: Finding[] = [];

  function showRuleFields() {
    const kind = ruleKind.value;
    control('edge-options').hidden = kind !== 'edges';
    control('rotation-options').hidden = kind !== 'orientation';
    control('group-note').hidden = kind !== 'lockedGroups';
    ruleForm.querySelector('button')!.textContent = kind === 'edges' || kind === 'orientation' ? 'Set rule' : 'Add rule';
  }
  ruleKind.addEventListener('change', showRuleFields);

  ruleForm.addEventListener('submit', event => {
    event.preventDefault();
    const kind = ruleKind.value;
    if (kind === 'edges') {
      const value = new FormData(ruleForm).getAll('edge') as Edge[];
      if (!value.length) return actions.message('Choose at least one edge.');
      actions.edit({ kind, refs, value });
    } else if (kind === 'orientation') {
      const angles = control<HTMLInputElement>('angles').value.split(',').map(a => a.trim());
      const value = angles.map(Number);
      if (angles.some(a => !a) || !value.every(Number.isFinite)) return actions.message('Enter one or more rotations in degrees.');
      actions.edit({ kind, refs, value: [...new Set(value)] });
    } else if (kind === 'groups' || kind === 'lockedGroups' || kind === 'align') {
      if (refs.length < 2) return actions.message('Select at least two distinct references.');
      actions.edit({ kind, refs });
    }
  });

  function selectKeepout(area?: Keepout, index?: number) {
    editing = area && { area, index };
    keepoutForm.hidden = !editing;
    actions.highlight(index === undefined ? undefined : area);
    if (!area) return;
    name.value = area.name ?? '';
    side.value = area.side ?? 'both';
    control('keepout-bounds').hidden = !!area.points;
    coordinateInputs.forEach((input, i) => {
      input.value = String(area[dimensions[i]]);
      input.disabled = !!area.points;
    });
    control('delete-keepout').hidden = index === undefined;
  }

  function renderKeepouts(layout: Layout) {
    const areas = keepouts(layout.rules);
    const current = areas.find(({ index }) => index === editing?.index);
    if (editing?.index !== undefined) selectKeepout(current?.area, current?.index);
    control('keepout-list').replaceChildren(...areas.map(({ area, index }) => {
      const label = keepoutName(area, index) + ' · ' + (area.side === 'F' ? 'Front' : area.side === 'B' ? 'Back' : 'Both');
      return button(label, () => {
        selectKeepout(area, index);
        name.focus();
      });
    }));
  }

  keepoutForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!editing) return;
    const { area, index } = editing;
    const value = { ...area, name: name.value.trim() || undefined, side: side.value as Keepout['side'] };
    if (!area.points) dimensions.forEach((key, i) => { value[key] = coordinateInputs[i].valueAsNumber; });
    if (value.x0 >= value.x1 || value.y0 >= value.y1) return actions.message('Keepout maximums must exceed minimums.');
    actions.edit({ kind: 'keepout', value, index });
    if (index === undefined) selectKeepout();
  });

  control('add-keepout').addEventListener('click', () => {
    selectKeepout({ x0: 0, y0: 0, x1: 1, y1: 1, side: 'both' });
    name.focus();
  });
  control('delete-keepout').addEventListener('click', () => {
    const entry = editing?.index;
    selectKeepout();
    if (entry !== undefined) actions.edit({ kind: 'remove', key: 'keepouts', entry });
    control('add-keepout').focus();
  });

  rotate.addEventListener('click', actions.rotate);
  pin.addEventListener('click', actions.pin);
  fix.addEventListener('click', actions.fix);
  restore.addEventListener('click', actions.restore);

  function renderSelection(prepared: Prepared, layout: Layout, selection: Set<number>) {
    const selected = [...selection];
    refs = [...new Set(selected.map(i => prepared.board.parts[i].ref))];
    selectionTools.hidden = !selected.length;
    summary.textContent = selected.length ? refs.join(', ') : 'Select parts on the board';
    const allPinned = selected.every(i => layout.pins.includes(i) || prepared.pinned[i]);
    const unpin = allPinned && selected.some(i => layout.pins.includes(i));
    pin.textContent = unpin ? 'Unpin' : 'Pin here';
    pin.disabled = allPinned && !unpin;
    pin.setAttribute('aria-pressed', String(unpin));
    fix.disabled = !selected.some(i => !prepared.pinned[i]);
    rotate.disabled = prepared.problems.length > 0 || allPinned;
    restore.disabled = !selected.length;
    const nets = selected.flatMap(i => prepared.board.parts[i].pads.map(p => p.net).filter(Boolean));
    const inherited = selected.flatMap(i => {
      const part = prepared.board.parts[i];
      return part.locked ? [row(part.ref + ' · Locked in KiCad')] :
        prepared.compiled.detected[i]?.role === 'mounting-hole' ? [row(part.ref + ' · Mounting hole')] : [];
    });
    const pins = selected.filter(i => layout.pins.includes(i)).map(i => {
      const remove = button('Remove', () => actions.unpin(i));
      remove.className = 'remove';
      return row(prepared.board.parts[i].ref + ' · Session pin', remove);
    });
    control('active-rules').replaceChildren(...inherited, ...pins, ...selectionRules(layout.rules, refs, nets).map(entry => {
      const remove = button('Remove', () => actions.edit({ kind: 'remove', key: entry.key, entry: entry.entry }));
      remove.className = 'remove';
      remove.setAttribute('aria-label', 'Remove ' + entry.text);
      return row(entry.text, remove);
    }));
  }

  function renderFindings() {
    control('findings').replaceChildren(...violations.slice(0, all ? undefined : 7).map(finding =>
      row(button(findingText(finding), () => actions.focus(finding)))));
    control('findings-heading').textContent = 'Violations (' + violations.length + ')';
    more.hidden = violations.length <= 7;
    more.textContent = all ? 'Show fewer violations' : 'Show all violations';
  }

  more.addEventListener('click', () => { all = !all; renderFindings(); });
  return {
    renderSelection, renderKeepouts, selectKeepout,
    renderChecks(problems: Finding[], found: Finding[]) {
      control('problems').replaceChildren(...problems.map(finding =>
        row(button(findingText(finding), () => actions.focus(finding)))));
      violations = found;
      renderFindings();
    },
  };
}
