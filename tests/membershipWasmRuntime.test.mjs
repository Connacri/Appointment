import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decodeMembershipEvaluationResponse } from '../src/services/p2p/membershipWasmCodec.ts';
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

test('evaluates the shared Rust-signed Genesis fixture and decodes the full Rust projection', () => {
  const request = readFileSync(new URL('../public/wasm/membership/membership_genesis_request.bin', import.meta.url));
  const encodedResponse = evaluate_membership(new Uint8Array(request));
  const evaluation = decodeMembershipEvaluationResponse(encodedResponse);

  assert.equal(evaluation.acceptedEventIds.length, 1);
  assert.equal(evaluation.pendingEvents.length, 0);
  assert.equal(evaluation.rejectedEvents.length, 0);
  assert.equal(evaluation.registry.length, 1);
  assert.equal(evaluation.registry[0].role, 2);
  assert.equal(evaluation.registry[0].status, 0);
  assert.equal(evaluation.registry[0].deviceId.length, 5);
  assert.equal(evaluation.recoveryPublicKey?.length, 65);
  assert.equal(evaluation.causalFrontier.length, 1);
  assert.equal(evaluation.causalFrontier[0].sequence, 1n);
  assert.equal(evaluation.frontierDigest.length, 32);
});
