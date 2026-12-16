import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { Board, Pose } from '../src/engine/types.ts';

interface Estimate { index: number; score: number }
let warned = false;
function warn(message: string): null {
  if (!warned) console.warn(message);
  warned = true;
  return null;
}

export function findRoughRouter(): string | null {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const binary = process.env.RUBBERBAND_ROUTER
    ? resolve(process.env.RUBBERBAND_ROUTER)
    : fileURLToPath(new URL(`../router/target/release/rough-router${suffix}`, import.meta.url));
  try {
    accessSync(binary, constants.X_OK);
    if (statSync(binary).isFile()) return binary;
  } catch { /* The executable is optional. */ }
  return warn('Rough router unavailable. Build with cargo build --release --manifest-path router/Cargo.toml or set RUBBERBAND_ROUTER. Using placement cost.');
}

export async function rank(board: Board, layouts: Pose[][], threads: number, binary = findRoughRouter()): Promise<Estimate[] | null> {
  if (!binary) return null;
  if (!layouts.length) return [];
  const input = JSON.stringify({ board, layouts, settings: {}, threads });
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(binary, { maxBuffer: 1 << 24, windowsHide: true }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
      child.stdin!.on('error', reject);
      child.stdin!.end(input);
    });
    const estimates: { score: number }[] = JSON.parse(output);
    if (!Array.isArray(estimates) || estimates.length !== layouts.length || !estimates.every(e => Number.isFinite(e?.score))) {
      throw new Error('invalid estimates');
    }
    return estimates.map(({ score }, index) => ({ index, score })).sort((a, b) => a.score - b.score || a.index - b.index);
  } catch {
    return warn('Rough router failed to return estimates. Using placement cost.');
  }
}

/** Keep some of the cheapest placements among the layouts sent to the real router. */
export function shortlist<T>(layouts: T[], estimates: Estimate[], limit: number): { layout: T; roughScore: number }[] {
  const count = Math.min(layouts.length, Math.max(0, Math.trunc(limit) || 0));
  const reserve = count < layouts.length ? Math.round(count / 6) : 0;
  const selected = estimates.slice(0, count - reserve);
  const picked = new Set(selected.map(e => e.index));
  selected.push(...estimates.filter(e => !picked.has(e.index)).sort((a, b) => a.index - b.index).slice(0, reserve));
  return selected.map(({ index, score }) => ({ layout: layouts[index], roughScore: score }));
}
