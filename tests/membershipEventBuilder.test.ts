import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSignedMembershipEvent,
  type MembershipEventBuilderRuntime,
  type MembershipSigningIdentity,
} from '../src/services/p2p/membershipEventBuilder';
import type { MembershipEventDraftBuildWire } from '../src/services/p2p/membershipWasmCodec';

const ownerId = Uint8Array.of(0x6f);
const workspaceId = Uint8Array.of(0x77);
const establishmentId = Uint8Array.of(0x65);
const ownerPublicKey = new Uint8Array(65).fill(3);
const recoveryPublicKey = new Uint8Array(65).fill(4);

function draft(): MembershipEventDraftBuildWire {
  return {
    kind: 1,
    workspaceId,
    establishmentId,
    actorDeviceId: ownerId,
    actorSequence: 1n,
    causalFrontier: [],
    administratorKeys: [{ deviceId: ownerId, publicKey: ownerPublicKey }],
    targetDeviceId: ownerId,
    targetPublicKey: ownerPublicKey,
    recoveryPublicKey,
    role: 2,
    capabilities: 1n,
    issuedAtMs: 1_795_000_000_000n,
    reason: new TextEncoder().encode('created'),
  };
}

function identity(publicKey: Uint8Array, signature: Uint8Array): MembershipSigningIdentity {
  return {
    getPublicKey: async () => publicKey,
    sign: async () => signature,
  };
}

function runtime(overrides: Partial<MembershipEventBuilderRuntime> = {}) {
  const calls: {
    signatures?: readonly { signerDeviceId: Uint8Array; signature: Uint8Array }[];
    recoveryProofSignature?: Uint8Array;
  } = {};
  const value: MembershipEventBuilderRuntime = {
    prepare: async () => ({
      signingBytes: Uint8Array.of(1, 2, 3),
      eventId: new Uint8Array(32).fill(9),
      requiredSignatureCount: 1,
      recoveryProofBytes: Uint8Array.of(8, 7, 6),
    }),
    finalize: async (_draft, signatures, recoveryProofSignature) => {
      calls.signatures = signatures;
      calls.recoveryProofSignature = recoveryProofSignature;
      return Uint8Array.of(0xaa, 0xbb);
    },
    inspect: async () => ({
      eventId: new Uint8Array(32).fill(9),
      kind: 1,
      workspaceId,
      establishmentId,
      actorDeviceId: ownerId,
      actorSequence: 1n,
    }),
    ...overrides,
  };
  return { value, calls };
}

test('builds a Genesis envelope with matching admin and separate recovery identities', async () => {
  const signerSignature = new Uint8Array(64).fill(5);
  const recoverySignature = new Uint8Array(64).fill(6);
  const { value, calls } = runtime();

  const result = await buildSignedMembershipEvent({
    draft: draft(),
    administratorSigners: [{
      deviceId: ownerId,
      identity: identity(ownerPublicKey, signerSignature),
    }],
    recoverySigner: identity(recoveryPublicKey, recoverySignature),
  }, value);

  assert.deepEqual(result.canonicalEnvelope, Uint8Array.of(0xaa, 0xbb));
  assert.deepEqual(result.eventId, new Uint8Array(32).fill(9));
  assert.equal(result.requiredSignatureCount, 1);
  assert.equal(calls.signatures?.length, 1);
  assert.deepEqual(calls.signatures?.[0].signerDeviceId, ownerId);
  assert.deepEqual(calls.signatures?.[0].signature, signerSignature);
  assert.deepEqual(calls.recoveryProofSignature, recoverySignature);
});

test('rejects an event without its actor signature or with a mismatched admin key', async () => {
  const { value } = runtime();
  await assert.rejects(buildSignedMembershipEvent({
    draft: draft(),
    administratorSigners: [],
    recoverySigner: identity(recoveryPublicKey, new Uint8Array(64).fill(6)),
  }, value), /requires 1 administrator signatures/);

  await assert.rejects(buildSignedMembershipEvent({
    draft: draft(),
    administratorSigners: [{
      deviceId: ownerId,
      identity: identity(new Uint8Array(65).fill(12), new Uint8Array(64).fill(5)),
    }],
    recoverySigner: identity(recoveryPublicKey, new Uint8Array(64).fill(6)),
  }, value), /does not match the trusted membership snapshot/);
});

test('rejects missing or mismatched recovery-key proof signer', async () => {
  const { value } = runtime();
  const admin = {
    deviceId: ownerId,
    identity: identity(ownerPublicKey, new Uint8Array(64).fill(5)),
  };
  await assert.rejects(buildSignedMembershipEvent({
    draft: draft(),
    administratorSigners: [admin],
  }, value), /requires a separate recovery-key signer/);

  await assert.rejects(buildSignedMembershipEvent({
    draft: draft(),
    administratorSigners: [admin],
    recoverySigner: identity(new Uint8Array(65).fill(11), new Uint8Array(64).fill(6)),
  }, value), /does not match the recovery public key/);
});

test('fails closed when Rust omits a required recovery challenge or changes the event kind', async () => {
  const { value: missingRecoveryChallenge } = runtime({
    prepare: async () => ({
      signingBytes: Uint8Array.of(1, 2, 3),
      eventId: new Uint8Array(32).fill(9),
      requiredSignatureCount: 1,
    }),
  });
  await assert.rejects(buildSignedMembershipEvent({
    draft: draft(),
    administratorSigners: [{
      deviceId: ownerId,
      identity: identity(ownerPublicKey, new Uint8Array(64).fill(5)),
    }],
    recoverySigner: identity(recoveryPublicKey, new Uint8Array(64).fill(6)),
  }, missingRecoveryChallenge), /invalid recovery-proof requirement/);

  const { value: wrongKind } = runtime({
    inspect: async () => ({
      eventId: new Uint8Array(32).fill(9),
      kind: 2,
      workspaceId,
      establishmentId,
      actorDeviceId: ownerId,
      actorSequence: 1n,
    }),
  });
  await assert.rejects(buildSignedMembershipEvent({
    draft: draft(),
    administratorSigners: [{
      deviceId: ownerId,
      identity: identity(ownerPublicKey, new Uint8Array(64).fill(5)),
    }],
    recoverySigner: identity(recoveryPublicKey, new Uint8Array(64).fill(6)),
  }, wrongKind), /does not match its prepared event identity or scope/);
});

test('rejects finalized envelopes whose inspected scope differs from the prepared draft', async () => {
  const { value } = runtime({
    inspect: async () => ({
      eventId: new Uint8Array(32).fill(9),
      kind: 1,
      workspaceId,
      establishmentId: Uint8Array.of(0x78),
      actorDeviceId: ownerId,
      actorSequence: 1n,
    }),
  });
  await assert.rejects(buildSignedMembershipEvent({
    draft: draft(),
    administratorSigners: [{
      deviceId: ownerId,
      identity: identity(ownerPublicKey, new Uint8Array(64).fill(5)),
    }],
    recoverySigner: identity(recoveryPublicKey, new Uint8Array(64).fill(6)),
  }, value), /does not match its prepared event identity or scope/);
});
