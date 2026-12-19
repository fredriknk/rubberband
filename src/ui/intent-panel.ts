import { formatIntentDiagnostic } from '../engine/compile-intent.ts';
import type { Claim, ClaimKind, Priority, Question, Terminal } from '../engine/intent.ts';
import { applyReview } from '../engine/review-intent.ts';
import type { Board, Pose, Pt } from '../engine/types.ts';
import { control } from './inspector.ts';
import { changeReview, setOwner } from './intent-state.ts';
import type { IntentReview } from './intent-state.ts';
import { intentView, ownerAt } from './intent-view.ts';

const kindLabels: Record<ClaimKind | 'question', string> = {
  decoupling: 'Decoupling', group: 'Groups', relationship: 'Relationships', power: 'Power',
  interface: 'Interfaces', access: 'Access', isolation: 'Isolation', question: 'Questions',
};
const statuses = ['proposed', 'accepted', 'rejected', 'deferred', 'open', 'answered'] as const;
const title = (s: string) => s[0].toUpperCase() + s.slice(1);
const confidence = (c: Claim) => c.confidence === undefined ? 'Unknown confidence' : Math.round(100 * c.confidence) + '% confidence';
type Item = { kind: ClaimKind | 'question'; label: string; record: Claim | Question };
const key = (i: Item) => i.kind + ':' + i.record.id;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function button(label: string, action?: (event: MouseEvent) => void) {
  const b = element('button', label);
  b.type = action ? 'button' : 'submit';
  b.dataset.focus = label;
  if (action) b.addEventListener('click', action);
  return b;
}

function label(text: string, input: HTMLElement) {
  const node = element('label', text);
  node.append(input);
  return node;
}

export function intentPanel(actions: { apply(review: IntentReview): void; draw(): void; pick(): void }) {
  const panel = control('intent-review'), list = control('intent-items'), detail = control('intent-detail');
  const kind = control<HTMLSelectElement>('intent-kind'), status = control<HTMLSelectElement>('intent-status');
  const bulk = control<HTMLFormElement>('intent-bulk'), threshold = control<HTMLInputElement>('intent-confidence');
  const group = control<HTMLInputElement>('intent-grouping'), error = control('intent-message');
  let review: IntentReview | undefined, lastBoard: Board | undefined, boardView: ReturnType<typeof intentView> | undefined;
  let items: Item[] = [], selected = '', hovered: Item | undefined;
  let choices: ReturnType<ReturnType<typeof intentView>['ownerChoices']> = [], picking = false;
  let overlay: ReturnType<ReturnType<typeof intentView>['highlight']> | undefined;
  let measure: ReturnType<ReturnType<typeof intentView>['measurement']> | undefined, readout: HTMLElement | undefined;

  function notice(text = '', failed = false) {
    error.textContent = text;
    error.classList.toggle('intent-error', failed);
  }

  function edit(change: Parameters<typeof changeReview>[1], feedback = '') {
    try {
      actions.apply(changeReview(review!, change));
      notice(feedback);
    } catch (error) { notice((error as Error).message, true); }
  }

  function stopPicking() {
    if (!picking) return false;
    picking = false;
    const pick = control('intent-pick');
    pick?.setAttribute('aria-pressed', 'false');
    if (document.activeElement === control('view')) pick?.focus();
    notice();
    actions.draw();
    return true;
  }

  function assign(claim: Claim, target: Terminal) {
    const before = selected;
    try {
      const next = setOwner(review!, claim, target);
      selected = 'decoupling:' + next.id;
      actions.apply(next.review);
      stopPicking();
      (detail.querySelector<HTMLButtonElement>('#intent-pick') ?? detail.querySelector<HTMLElement>('h3') ?? kind).focus();
      notice('Supply pin assigned.');
    } catch (error) {
      selected = before;
      notice((error as Error).message, true);
    }
  }

  function highlight() {
    const active = (!picking && hovered) || items.find(i => key(i) === selected);
    const ids = active ? ('kind' in active.record ? [active.record.id] : active.record.affects) : [];
    overlay = ids.length ? boardView?.highlight(ids) : undefined;
    actions.draw();
  }

  function renderQuestion(q: Question) {
    if (q.suggestion) detail.append(element('p', q.suggestion));
    detail.append(element('p', q.consequence));
    const form = element('form'), answer = element('input');
    answer.value = q.answer ?? '';
    answer.required = true;
    answer.dataset.focus = 'answer';
    const commit = button('Save answer');
    const defer = button('Defer question', () => edit((r, intent) => r.deferQuestion(intent.questions!.find(row => row.id === q.id)!),
      'Question deferred.'));
    const buttons = element('div');
    buttons.className = 'tools';
    buttons.append(commit, defer);
    form.append(label('Answer', answer), buttons);
    form.addEventListener('submit', event => {
      event.preventDefault();
      edit((r, intent) => r.answer(intent.questions!.find(row => row.id === q.id)!, answer.value), 'Answer saved.');
    });
    detail.append(form);
  }

  function renderClaim(c: Claim) {
    detail.append(element('p', title(c.decision) + ' · ' + confidence(c)));
    const explanations = c.evidence.filter(e => e.reason);
    const reason = c.note ?? explanations.filter(e => e.source !== 'designer').at(-1)?.reason ?? explanations.at(-1)?.reason;
    if (reason) detail.append(element('p', reason));
    readout = element('p');
    readout.className = 'intent-measure';
    detail.append(readout);
    measure = boardView?.measurement(c);
    const evidence = element('details'), sources = element('ul');
    // Sheet and wire IDs stay in the file. They say nothing to a reader.
    const lines = new Set(c.evidence.map(e => [title(e.source), e.partId && (boardView?.parts.get(e.partId)?.ref ?? 'missing part'),
      e.net, e.document, e.page && 'p. ' + e.page, e.reason].filter(Boolean).join(' · ')));
    evidence.append(element('summary', 'Evidence (' + lines.size + ')'), sources);
    for (const line of lines) sources.append(element('li', line));
    detail.append(evidence);
    const decisions = element('div');
    decisions.className = 'tools';
    for (const [action, decision] of [['Accept', 'accepted'], ['Reject', 'rejected'], ['Defer', 'deferred']] as const) {
      const b = button(action, () => edit((r, intent) => r.decide(intent.claims.find(row => row.id === c.id)!, decision),
        title(decision) + ' ' + (c.label ?? c.id) + '.'));
      b.disabled = c.decision === decision;
      decisions.append(b);
    }
    detail.append(decisions);

    if (c.kind === 'decoupling') {
      choices = boardView?.ownerChoices(c) ?? [];
      const form = element('form'), supply = element('select');
      supply.dataset.focus = 'supply';
      supply.append(new Option('Choose a compatible pin', '', true, true));
      choices.forEach((p, i) => supply.append(new Option(p.label, String(i), false,
        p.terminal.partId === c.target.partId && p.terminal.pad === c.target.pad && p.terminal.padId === c.target.padId)));
      const assignButton = button('Assign and accept');
      assignButton.disabled = !supply.value;
      supply.addEventListener('change', () => { assignButton.disabled = !supply.value; });
      const pick = button('Pick on board', () => {
        if (stopPicking()) return;
        picking = true;
        pick.setAttribute('aria-pressed', 'true');
        highlight();
        notice('Click a marked pad on ' + c.net + '. Escape cancels.');
        actions.pick();
      });
      pick.id = 'intent-pick';
      pick.disabled = !choices.length;
      pick.setAttribute('aria-pressed', String(picking));
      const buttons = element('div');
      buttons.className = 'tools';
      buttons.append(assignButton, pick);
      form.append(label('Supply pin · ' + c.net, supply), buttons);
      form.addEventListener('submit', event => {
        event.preventDefault();
        const choice = supply.value && choices[Number(supply.value)];
        if (choice) assign(c, choice.terminal);
      });
      detail.append(form);
    }

    const settings = element('details'), form = element('form'), priority = element('select');
    priority.append(new Option('Moderate (default)', ''), ...(['weak', 'moderate', 'strong', 'required'] as const).map(p => new Option(title(p), p)));
    priority.value = c.priority ?? '';
    const changes: ((claim: Claim) => void)[] = [claim => {
      if (priority.value) claim.priority = priority.value as Priority;
      else delete claim.priority;
    }];
    form.append(label('Priority', priority));
    const numeric = <K extends keyof C, C extends Claim>(name: string, original: C, field: K, min?: number, required = false) => {
      const input = element('input');
      input.type = 'number';
      input.step = 'any';
      if (min !== undefined) input.min = String(min);
      input.required = required;
      input.value = String(original[field] ?? '');
      form.append(label(name, input));
      changes.push(claim => {
        const changed = claim as C;
        if (input.value === '') delete changed[field];
        else Object.assign(changed, { [field]: input.valueAsNumber });
      });
    };
    if (c.kind === 'decoupling' || c.kind === 'relationship') numeric('Target distance (mm)', c, 'targetMm', 0, c.kind === 'relationship' && c.relation === 'apart');
    if (c.kind === 'interface') {
      numeric('Maximum path length (mm)', c, 'maxLengthMm', 0);
      numeric('Maximum skew (mm)', c, 'maxSkewMm', 0);
    }
    if (c.kind === 'isolation') numeric('Minimum separation (mm)', c, 'distanceMm', 0, true);
    if (c.kind === 'access') {
      numeric('Access depth (mm)', c, 'depthMm', 0);
      numeric('Access width (mm)', c, 'widthMm', 0);
      if (c.entry === 'side' && c.reach !== 'internal') numeric('Edge offset (mm)', c, 'offsetMm');
    }
    if (c.kind === 'power') numeric('Current (A)', c, 'currentA', 0);
    form.append(button('Save and accept'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      edit((r, intent) => {
        const original = intent.claims.find(row => row.id === c.id)!;
        const changed = { ...original };
        for (const change of changes) change(changed);
        r.edit(original, changed);
      }, 'Edited claim accepted.');
    });
    settings.append(element('summary', 'Edit claim'), form);
    detail.append(settings);
  }

  function renderDetail() {
    const item = items.find(i => key(i) === selected);
    detail.replaceChildren();
    choices = [];
    measure = undefined;
    readout = undefined;
    detail.hidden = !item;
    if (!item) return;
    const heading = element('h3', item.label);
    heading.tabIndex = -1;
    detail.append(heading);
    if ('kind' in item.record) renderClaim(item.record);
    else renderQuestion(item.record);
  }

  function renderList() {
    const visible = items.filter(i => (!kind.value || i.kind === kind.value) && (!status.value || i.record.decision === status.value));
    if (!visible.some(i => key(i) === selected)) selected = '';
    const top = list.scrollTop;
    list.replaceChildren();
    for (const [k, name] of Object.entries(kindLabels)) {
      const group = visible.filter(i => i.kind === k);
      if (!group.length) continue;
      const section = element('div');
      section.append(element('h3', name + ' (' + group.length + ')'));
      for (const decision of statuses) {
        const rows = group.filter(i => i.record.decision === decision);
        if (!rows.length) continue;
        const ul = element('ul');
        ul.className = 'items';
        section.append(element('h4', title(decision) + ' (' + rows.length + ')'), ul);
        for (const i of rows) {
          selected ||= key(i);
          const li = element('li'), row = button(i.label, event => {
            stopPicking();
            selected = key(i);
            list.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
            row.setAttribute('aria-pressed', 'true');
            renderDetail();
            highlight();
            if (event.detail === 0) detail.querySelector('h3')?.focus();
          });
          row.setAttribute('aria-pressed', String(key(i) === selected));
          row.setAttribute('aria-controls', 'intent-detail');
          row.dataset.focus = key(i);
          const hover = (active: boolean) => { hovered = active ? i : undefined; highlight(); };
          row.addEventListener('pointerenter', () => hover(true));
          row.addEventListener('pointerleave', () => hover(false));
          row.addEventListener('focus', () => hover(true));
          row.addEventListener('blur', () => hover(false));
          li.append(row);
          ul.append(li);
        }
      }
      list.append(section);
    }
    if (!visible.length) list.append(element('p', 'No items match these filters.'));
    list.scrollTop = top;
    renderDetail();
    highlight();
  }

  function filters() {
    const kindValue = kind.value, statusValue = status.value;
    kind.replaceChildren(new Option('All kinds (' + items.length + ')', ''), ...Object.entries(kindLabels)
      .map(([k, label]) => new Option(label + ' (' + items.filter(i => i.kind === k).length + ')', k)));
    status.replaceChildren(new Option('All statuses', ''), ...statuses
      .map(s => new Option(title(s) + ' (' + items.filter(i => i.record.decision === s).length + ')', s)));
    kind.value = kindValue;
    status.value = statusValue;
  }

  for (const filter of [kind, status]) filter.addEventListener('change', () => {
    stopPicking();
    hovered = undefined;
    renderList();
  });
  group.addEventListener('change', () => {
    try { actions.apply({ ...review!, grouping: group.checked }); }
    catch (error) { group.checked = review!.grouping; notice((error as Error).message, true); }
  });
  bulk.addEventListener('submit', event => {
    event.preventDefault();
    const warnings: string[] = [];
    try {
      const next = changeReview(review!, (_, intent) => applyReview(intent, review!.circuit, {
        changes: [], acceptAll: true, minConfidence: threshold.value ? threshold.valueAsNumber / 100 : undefined,
      }, warning => warnings.push(warning)));
      const count = next.intent.claims.filter(c => c.decision === 'accepted').length -
        review!.intent.claims.filter(c => c.decision === 'accepted').length;
      actions.apply(next);
      notice(['Accepted ' + count + ' proposals.', ...warnings].join('\n'));
    } catch (error) { notice((error as Error).message, true); }
  });

  return {
    reset() {
      selected = '';
      kind.value = '';
      status.value = '';
      notice();
    },
    sync(next: IntentReview | undefined, board: Board, dirty: boolean) {
      control('intent-dirty').textContent = dirty ? 'Unsaved decisions' : '';
      if (review === next && (!next || lastBoard === board)) return;
      lastBoard = board;
      const active = document.activeElement as HTMLElement | null;
      const focus = panel.contains(active) ? active?.dataset.focus : undefined;
      const settingsOpen = [...detail.querySelectorAll('details')].map(d => d.open);
      const oldSelection = selected;
      review = next;
      panel.hidden = !next;
      hovered = undefined;
      picking = false;
      boardView = next && intentView(board, next);
      items = [
        ...next?.intent.claims.map(c => ({ kind: c.kind, record: c, label: c.label ?? c.id })) ?? [],
        ...next?.intent.questions?.map(q => ({ kind: 'question' as const, record: q, label: q.text })) ?? [],
      ];
      const diagnostics = (board.intent?.diagnostics ?? []).filter(d => d.code !== 'question');
      control('intent-diagnostics').replaceChildren(...diagnostics.map(d => element('li', formatIntentDiagnostic(d))));
      group.checked = next?.grouping ?? false;
      filters();
      renderList();
      if (oldSelection === selected) detail.querySelectorAll('details').forEach((d, i) => { d.open = !!settingsOpen[i]; });
      if (focus && next) {
        const target = [...panel.querySelectorAll<HTMLElement>('[data-focus]')].find(el => el.dataset.focus === focus && !el.matches(':disabled'));
        (target ?? detail.querySelector('h3') ?? kind).focus({ preventScroll: true });
      }
    },
    updateReadout(poses: Pose[]) {
      if (!measure || !readout) return;
      const text = measure(poses);
      if (text !== readout.textContent) readout.textContent = text;
      readout.hidden = !text;
    },
    overlay(poses: Pose[]) { return overlay?.(poses, picking ? choices : []); },
    get picking() { return picking; },
    stopPicking,
    pickAt(board: Board, poses: Pose[], point: Pt, slop: number) {
      const item = items.find(i => key(i) === selected);
      const target = ownerAt(board, poses, choices, point, slop);
      if (target && item && 'kind' in item.record) assign(item.record, target);
      else notice('Choose a marked pad or press Escape to cancel.', true);
    },
  };
}
