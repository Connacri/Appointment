import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createLazyMembershipWasmLoader,
  type MembershipWasmExports,
} from '../src/services/p2p/membershipWasm';

const wasmExports: MembershipWasmExports = {
  membership_abi_version: () => 1,
  evaluate_membership: () => new Uint8Array(),
  inspect_membership_event: () => new Uint8Array(),
  prepare_membership_event: () => new Uint8Array(),
  finalize_membership_event: () => new Uint8Array(),
};

test('concurrent callers share one WASM initialization and the resolved instance', async () => {
  let initializeCalls = 0;
  let resolveInitialization!: (value: MembershipWasmExports) => void;
  const initialization = new Promise<MembershipWasmExports>((resolve) => {
    resolveInitialization = resolve;
  });
  const load = createLazyMembershipWasmLoader(() => {
    initializeCalls += 1;
    return initialization;
  });

  const first = load();
  const second = load();
  const third = load();

  assert.strictEqual(first, second);
  assert.strictEqual(second, third);
  assert.equal(initializeCalls, 0, 'initializer is deferred to the promise microtask');

  await Promise.resolve();
  assert.equal(initializeCalls, 1);

  resolveInitialization(wasmExports);
  assert.strictEqual(await first, wasmExports);
  assert.strictEqual(await load(), wasmExports);
  assert.equal(initializeCalls, 1);
});

test('a rejected initialization is evicted and a later call can retry', async () => {
  const transientFailure = new Error('temporary WASM asset failure');
  let initializeCalls = 0;
  const load = createLazyMembershipWasmLoader(() => {
    initializeCalls += 1;
    if (initializeCalls === 1) return Promise.reject(transientFailure);
    return Promise.resolve(wasmExports);
  });

  const firstAttempt = load();
  const concurrentAttempt = load();
  assert.strictEqual(firstAttempt, concurrentAttempt);
  await assert.rejects(firstAttempt, (error: unknown) => error === transientFailure);
  assert.equal(initializeCalls, 1);

  assert.strictEqual(await load(), wasmExports);
  assert.equal(initializeCalls, 2);
  assert.strictEqual(await load(), wasmExports);
  assert.equal(initializeCalls, 2);
});

test('a synchronous initializer exception is also evicted for retry', async () => {
  let initializeCalls = 0;
  const load = createLazyMembershipWasmLoader(() => {
    initializeCalls += 1;
    if (initializeCalls === 1) throw new Error('synchronous setup failure');
    return Promise.resolve(wasmExports);
  });

  await assert.rejects(load(), /synchronous setup failure/);
  assert.strictEqual(await load(), wasmExports);
  assert.equal(initializeCalls, 2);
});
