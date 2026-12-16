import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const folder = fileURLToPath(new URL('../router/', import.meta.url));
const target = resolve(process.env.CARGO_TARGET_DIR ?? resolve(folder, 'target'));
const installed = resolve(homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
const cargo = process.env.CARGO ?? (existsSync(installed) ? installed : 'cargo');
const platform = 'wasm32-unknown-unknown';
const result = spawnSync(cargo, ['rustc', '--locked', '--release', '--lib', '--crate-type', 'cdylib',
  '--target', platform, '--target-dir', target, '--', '-C', 'strip=debuginfo'], { cwd: folder, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
copyFileSync(resolve(target, platform, 'release', 'rough_router.wasm'), resolve(folder, 'rough_router.wasm'));
