import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluate_membership,
  initSync,
  membership_abi_version,
} from '../public/wasm/membership/membership_wasm.js';

const wasmBytes = readFileSync(new URL('../public/wasm/membership/membership_wasm_bg.wasm', import.meta.url));
initSync({ module: new WebAssembly.Module(wasmBytes) });

test('generated wasm-bindgen module initializes in the JavaScript runtime with ABI v1', () => {
  assert.equal(membership_abi_version(), 1);
});

test('generated WASM executes the Rust evaluator and returns a stable malformed-input response', () => {
  const response = evaluate_membership(new Uint8Array());
  assert.deepEqual(Array.from(response.slice(0, 8)), [65, 80, 80, 77, 87, 82, 79, 49]);
  assert.equal(response[10], 1);
  assert.equal(new DataView(response.buffer, response.byteOffset).getUint16(11, false), 1);
});

test('generated WASM preserves the unsupported ABI error code', () => {
  const request = Uint8Array.from([65, 80, 80, 77, 87, 65, 83, 49, 0, 2]);
  const response = evaluate_membership(request);
  assert.equal(response[10], 1);
  assert.equal(new DataView(response.buffer, response.byteOffset).getUint16(11, false), 2);
});
