import { spawnSync } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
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

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: options.stdio ?? 'inherit',
    env: options.env ? { ...process.env, ...options.env } : process.env,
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
});

if (version.error || version.status !== 0 || !version.stdout.includes('0.2.130')) {
  throw new Error(
    'wasm-bindgen CLI 0.2.130 is required. Install it with: cargo install wasm-bindgen-cli --locked --version 0.2.130',
  );
}

// Resolve the workspace lockfile before the locked membership-WASM build.
// appointment-pake-core is another workspace member and may add transport dependencies.
run('cargo', [
  'metadata',
  '--manifest-path',
  'pake-core/Cargo.toml',
  '--format-version',
  '1',
], { stdio: 'ignore' });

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

const fixturePath = path.join(outputDir, 'membership_genesis_request.bin');
run('cargo', [
  'run',
  '--manifest-path',
  'pake-core/Cargo.toml',
  '--package',
  'appointment-membership-wasm',
  '--example',
  'membership_genesis_fixture',
  '--locked',
], { env: { MEMBERSHIP_WASM_FIXTURE_PATH: fixturePath } });

run('wasm-bindgen', [
  '--target',
  'web',
  '--out-dir',
  path.relative(root, outputDir),
  '--out-name',
  'membership_wasm',
  path.relative(root, wasmFile),
]);

for (const asset of ['membership_wasm.js', 'membership_wasm_bg.wasm']) {
  const assetPath = path.join(outputDir, asset);
  const assetInfo = await stat(assetPath).catch(() => undefined);
  if (!assetInfo?.isFile() || assetInfo.size === 0) {
    throw new Error(`wasm-bindgen did not generate a valid ${asset} asset`);
  }
}

run('node', ['--import', 'tsx', '--test', 'tests/membershipWasmRuntime.test.mjs']);
await rm(fixturePath, { force: true });

console.log(`Membership WASM generated in ${path.relative(root, outputDir)}`);
