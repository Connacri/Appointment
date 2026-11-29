import { spawnSync } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const outputDir = path.join(root, 'public', 'wasm', 'membership');
const wasmFile = path.join(
  root,
  'pake-core',
  'target',
  'wasm32-unknown-unknown',
  'release',
  'appointment_membership_wasm.wasm',
);

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status ?? 'unknown'}`);
  }
}

const version = spawnSync('wasm-bindgen', ['--version'], {
  cwd: root,
  encoding: 'utf8',
  shell: process.platform === 'win32',
});

if (version.error || version.status !== 0 || !version.stdout.includes('0.2.130')) {
  throw new Error(
    'wasm-bindgen CLI 0.2.130 is required. Install it with: cargo install wasm-bindgen-cli --locked --version 0.2.130',
  );
}

run('cargo', [
  'build',
  '--manifest-path',
  'pake-core/Cargo.toml',
  '--package',
  'appointment-membership-wasm',
  '--target',
  'wasm32-unknown-unknown',
  '--release',
  '--locked',
]);

await rm(outputDir, { recursive: true, force: true });
await mkdir(outputDir, { recursive: true });

run('wasm-bindgen', [
  '--target',
  'web',
  '--out-dir',
  path.relative(root, outputDir),
  '--out-name',
  'membership_wasm',
  path.relative(root, wasmFile),
]);

console.log(`Membership WASM generated in ${path.relative(root, outputDir)}`);
