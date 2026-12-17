import { basename, join, resolve } from 'node:path';
import { digest, readJson } from './routing.ts';
import type { Job, Manifest, PlacementRecord, metrics } from './runs.ts';

const directories = process.argv.slice(2);
if (directories.length < 2) throw new Error('usage: compare-runs.ts RUN_A RUN_B [RUN_C ...]');
type Metrics = ReturnType<typeof metrics>;
interface Settings {
  tries: number;
  keep: number;
  most: number;
  variants: unknown[];
  jobs: number;
  screen: boolean;
  auditRejects: number;
  routeSeconds?: number;
  compareShortlists?: number;
  fast: { threads: number; timeout: number; passes: number; fanout: string };
  full: { threads: number; timeout: number; passes: number; fanout: string };
}
const runs = directories.map(directory => {
  const load = <T>(file: string) => readJson<T>(join(directory, file + '.json'));
  return {
    name: basename(resolve(directory)), manifest: load<Manifest>('manifest'), metrics: load<Metrics>('metrics'),
    placements: load<PlacementRecord[]>('placements'), results: load<Job[]>('results'), settings: load<Settings>('settings'),
  };
});
const labels = runs.map((run, i) => '#' + (i + 1) + ' ' + run.name);
const format = (key: string, value: Metrics[keyof Metrics] | undefined) => value == null ? '—' : typeof value !== 'number' ? value :
  /rate|utilization/i.test(key) ? (100 * value).toFixed(1) + '%' : Number(value.toFixed(3));

const table: Record<string, Record<string, string | number>> = {};
for (const key of Object.keys(runs[0].metrics) as (keyof Metrics)[]) {
  table[key] = Object.fromEntries(runs.map((run, i) => [labels[i], format(key, run.metrics[key])]));
}
console.table(table);
const modeBudget = ({ threads, timeout, passes, fanout }: Settings['fast']) => ({ threads, timeout, passes, fanout });
const budget = (run: typeof runs[number]) => {
  const { tries, keep, most, variants, jobs, screen, auditRejects, routeSeconds, compareShortlists, fast, full } = run.settings;
  return digest({ tries, keep, most, variants: variants.length, jobs, screen, auditRejects, fast: modeBudget(fast),
    full: modeBudget(full), hostCores: run.manifest.hostCores, routeSeconds, compareShortlists });
};
if (new Set(runs.map(budget)).size > 1) console.warn('Warning: configured compute budgets differ.');
if (new Set(runs.map(r => r.manifest.git.commit)).size > 1) console.warn('Warning: Git commits differ.');
if (runs.some(r => r.manifest.git.dirty)) console.warn('Warning: at least one checkout had uncommitted changes.');
if (runs.some(r => r.manifest.status !== 'completed')) console.warn('Warning: at least one run is unfinished.');

const pairs = [];
for (let i = 0; i < runs.length; i++) {
  for (let j = i + 1; j < runs.length; j++) {
    const a = runs[i], b = runs[j];
    if (a.manifest.inputs.board.sha256 !== b.manifest.inputs.board.sha256) continue;
    const scores = (run: typeof a) => new Map(run.results.flatMap(row =>
      row.result && !row.result.failed ? [[row.name, row.result.score]] : []));
    const left = scores(a), right = scores(b);
    const used = new Set<string>();
    for (const p of a.placements) {
      const matches = b.placements.filter(q => q.seed === p.seed);
      const q = matches.find(q => q.variant === p.variant) ?? (
        matches.length === 1 && a.placements.filter(q => q.seed === p.seed).length === 1 ? matches[0] : undefined);
      if (!q || used.has(q.name)) continue;
      used.add(q.name);
      pairs.push({ board: a.manifest.board, seed: p.seed, a: labels[i], b: labels[j], variantA: p.variant,
        variantB: q.variant, legalA: p.legal, legalB: q.legal, fullA: left.get(p.name) ?? '—', fullB: right.get(q.name) ?? '—' });
    }
  }
}
if (pairs.length) console.table(pairs);
