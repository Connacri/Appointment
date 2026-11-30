import assert from 'node:assert/strict';
import test from 'node:test';
import type { MembershipEvaluationWire } from '../src/services/p2p/membershipWasmCodec';
import { buildMembershipProjection } from '../src/services/p2p/membershipProjection';

const id = (value: number): Uint8Array => new Uint8Array(32).fill(value);
const key = (value: number): Uint8Array => new Uint8Array(65).fill(value);

const evaluation: MembershipEvaluationWire = {
  acceptedEventIds: [id(1)],
  pendingEvents: [{ eventId: id(2), reason: 1, missingDependencies: [] }],
  rejectedEvents: [{ eventId: id(3), reason: 5, detail: 0 }],
  disputedEvents: [{
    eventId: id(4),
    targetDeviceId: Uint8Array.of(0x74),
    conflictingEventIds: [id(5)],
  }],
  actorChainForks: [{
    deviceId: Uint8Array.of(0x64),
    sequence: 7n,
    conflictingEventIds: [id(6), id(7)],
  }],
  administratorForks: [{
    conflictingEventIds: [id(8), id(9)],
    commonAncestorFrontier: [{ deviceId: Uint8Array.of(0x61), sequence: 4n }],
  }],
  registry: [{
    deviceId: Uint8Array.of(0x6f),
    publicKey: key(3),
    role: 2,
    capabilities: 0x1234n,
    status: 1,
    admissionEventId: id(1),
    revocationEventId: id(10),
  }],
  recoveryPublicKey: key(4),
  causalFrontier: [{ deviceId: Uint8Array.of(0x6f), sequence: 11n }],
  frontierDigest: id(11),
};

test('maps Rust membership evaluation to deterministic, scope-neutral projections', () => {
  const projection = buildMembershipProjection(evaluation, [id(3), id(1), id(2), id(4), id(12)]);
  assert.deepEqual(
    projection.eventStatuses.map((item) => item.status),
    ['accepted', 'pending', 'rejected', 'disputed', 'pending'],
  );
  assert.deepEqual(
    projection.eventStatuses.map((item) => item.eventId),
    [1, 2, 3, 4, 12].map((value) => value.toString(16).padStart(2, '0').repeat(32)),
  );
  assert.equal(projection.registry[0].status, 'revoked');
  assert.equal(projection.registry[0].role, 2);
  assert.equal(projection.registry[0].capabilities, 0x1234n);
  assert.equal(projection.conflicts.length, 3);
  assert.deepEqual(
    projection.conflicts.map((item) => item.kind),
    ['actor_chain_fork', 'administrator_fork', 'disputed_event'],
  );
  assert.deepEqual(projection.frontier, [{ deviceId: '6f', sequence: 11n }]);
  assert.deepEqual(projection.frontierDigest, id(11));
});

test('projection output is stable across input event permutations and copies mutable bytes', () => {
  const first = buildMembershipProjection(evaluation, [id(1), id(2), id(3)]);
  const second = buildMembershipProjection(evaluation, [id(3), id(2), id(1)]);
  assert.deepEqual(first.eventStatuses, second.eventStatuses);
  assert.deepEqual(first.conflicts, second.conflicts);
  assert.deepEqual(first.registry, second.registry);

  evaluation.frontierDigest[0] = 0xff;
  assert.equal(first.frontierDigest[0], 11);
});
