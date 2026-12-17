import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, runScript } from './routing.ts';

interface BenchmarkBoard {
  name: string;
  repo: string;
  commit: string;
  pcb: string;
  sch: string;
  files: Record<string, string>;
}

const manifest = fileURLToPath(new URL('../boards/open-source.json', import.meta.url));
const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

function safePath(path: string) {
  return path.split('/').every(segment =>
    /^[a-z0-9_][a-z0-9_. -]*$/i.test(segment) && !/[. ]$/.test(segment) && !reserved.test(segment));
}

function validate(boards: BenchmarkBoard[]) {
  const names = new Set<string>();
  for (const { name, repo, commit, pcb, sch, files } of boards) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || reserved.test(name) || names.has(name) ||
        !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) || repo.endsWith('/.') || repo.endsWith('/..') ||
        !/^[a-f0-9]{40}$/.test(commit)) throw new Error(`Invalid board identity: ${name}`);
    names.add(name);
    if (!Object.hasOwn(files, pcb) || !pcb.endsWith('.kicad_pcb') ||
        !Object.hasOwn(files, sch) || !sch.endsWith('.kicad_sch')) {
      throw new Error(`${name}: PCB and root schematic must be listed in files`);
    }
    const paths = new Set<string>();
    const stem = pcb.slice(0, -'.kicad_pcb'.length);
    for (const [path, checksum] of Object.entries(files)) {
      const key = path.toLowerCase();
      if (!safePath(path) || paths.has(key) || !/^[a-f0-9]{64}$/.test(checksum) ||
          !(path === pcb || path.endsWith('.kicad_sch') ||
            path === stem + '.kicad_pro' || path === stem + '.kicad_dru')) {
        throw new Error(`${name}: invalid file entry ${path}`);
      }
      paths.add(key);
    }
  }
}

async function download(board: BenchmarkBoard, root: string) {
  const final = join(root, board.name);
  const stage = await mkdtemp(join(root, `.${board.name}-`));
  try {
    for (const [path, expected] of Object.entries(board.files)) {
      const encoded = path.split('/').map(encodeURIComponent).join('/');
      const url = `https://raw.githubusercontent.com/${board.repo}/${board.commit}/${encoded}`;
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`${board.name}: HTTP ${response.status} for ${path}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== expected) {
        throw new Error(`${board.name}: SHA-256 mismatch for ${path}`);
      }
      const file = join(stage, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes, { flag: 'wx' });
    }
    const result = await runScript('export.py', [
      board.name, join(stage, 'board.json'), join(stage, board.pcb),
      '--schematic', join(stage, board.sch), '--circuit', join(stage, 'circuit.json'),
    ]);
    if (!result.ok) throw new Error(`${board.name}: export failed\n${result.stderr || result.stdout}`);
    if (result.stderr) process.stderr.write(result.stderr);
    await rename(stage, final);
    process.stdout.write(result.stdout);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function main() {
  const [, , target, ...extra] = process.argv;
  if (!target || extra.length) throw new Error('Usage: node scripts/fetch-boards.ts TARGET_FOLDER');
  const boards = readJson<BenchmarkBoard[]>(manifest);
  validate(boards);
  await mkdir(target, { recursive: true });
  const root = await realpath(target);
  for (const { name } of boards) {
    const destination = join(root, name);
    const exists = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (exists) throw new Error(`Destination already exists: ${destination}`);
  }
  for (const board of boards) await download(board, root);
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
