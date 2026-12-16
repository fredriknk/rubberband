import { prepareBoard } from '../engine/board.ts';
import type { Board } from '../engine/types.ts';
import { drawBoard, drawOrder, fitBounds } from './board-view.ts';
import type { theme } from './board-view.ts';
import type { Layout } from './editor-state.ts';
import { control, keepouts } from './inspector.ts';
import { bandSource, inspect } from './placement.ts';
import type { Prepared } from './placement.ts';

export function writeMetrics(element: HTMLElement, result: ReturnType<typeof inspect>) {
  element.replaceChildren(...[
    ['Bands', result.length.toFixed(1) + ' mm'],
    ['Crossings', String(result.crossings)],
    ['Violations', String(result.findings.length)],
    ...(result.problems.length ? [['Rule problems', String(result.problems.length)]] : []),
  ].map(([label, value]) => {
    const span = document.createElement('span'), bold = document.createElement('b');
    bold.textContent = value;
    span.append(label, bold);
    return span;
  }));
}

interface Entry {
  name: string;
  layout: Layout;
  prepared: Prepared;
  result?: ReturnType<typeof inspect>;
}

export function comparison(onDraw: () => void) {
  const panel = control('comparison'), toggle = control<HTMLButtonElement>('compare');
  const picks = ['left', 'right'].map(side => control<HTMLSelectElement>('compare-' + side));
  const canvases = ['left', 'right'].map(side => control<HTMLCanvasElement>(side + '-view'));
  const nameInput = control<HTMLInputElement>('snapshot-name');
  let entries: Entry[] = [];
  let next = 1;
  let current: Entry;
  let open = false;

  function options() {
    picks.forEach((pick, i) => {
      const value = pick.value || String(i);
      pick.replaceChildren(...[entries[0].name, 'Current', ...entries.slice(1).map(e => e.name)]
        .map((name, index) => new Option(name, String(index))));
      pick.value = value;
    });
  }

  function show(value: boolean) {
    open = value;
    panel.hidden = !open;
    control('workspace').hidden = open;
    toggle.setAttribute('aria-pressed', String(open));
    toggle.textContent = open ? 'Edit layout' : 'Compare';
    onDraw();
  }

  picks.forEach(pick => pick.addEventListener('change', onDraw));
  toggle.addEventListener('click', () => show(!open));
  control('snapshot').addEventListener('click', () => {
    const name = nameInput.value.trim() || 'Snapshot ' + next;
    next++;
    entries.push({ ...current, name });
    options();
    picks[1].value = String(entries.length);
    nameInput.value = '';
    onDraw();
  });
  const resize = new ResizeObserver(() => { if (open) onDraw(); });
  canvases.forEach(canvas => resize.observe(canvas));

  return {
    reset(board: Board, layout: Layout, prepared: Prepared) {
      const original = { poses: board.starts.human, rules: layout.rules, pins: [] };
      entries = [{ name: 'Original', layout: original, prepared: prepareBoard(board, board.constraints, false) }];
      current = { name: 'Current', layout, prepared };
      next = 1;
      picks.forEach(pick => { pick.replaceChildren(); });
      options();
      show(false);
    },
    update(layout: Layout, prepared: Prepared) {
      current = { name: 'Current', layout, prepared };
    },
    draw(colors: ReturnType<typeof theme>) {
      if (!open) return false;
      const selected = picks.map(pick => {
        const index = Number(pick.value);
        return index === 1 ? current : entries[index > 1 ? index - 1 : 0];
      });
      const { board } = current.prepared;
      const frame = fitBounds(board, ...selected.map(entry => entry.layout.poses));
      const order = drawOrder(board), bands = bandSource(board);
      selected.forEach(({ layout, prepared }, i) => {
        const entry = selected[i];
        entry.result ??= inspect(prepared, layout.poses);
        const ids = new Set(entry.result.findings.flatMap(f => f.refs));
        const violations = new Set(board.parts.flatMap((part, i) => ids.has(part.ref) ? [i] : []));
        drawBoard(canvases[i], { prepared, poses: layout.poses, bands: bands(layout.poses), frame, order, colors,
          keepouts: keepouts(layout.rules).map(({ area }) => area), violations });
        writeMetrics(control(i ? 'right-metrics' : 'left-metrics'), entry.result);
      });
      return true;
    },
  };
}
