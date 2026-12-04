import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSignedMembershipEvent,
  signAdmissionProof,
  type MembershipEventBuilderRuntime,
  type MembershipSigningIdentity,
} from '../src/services/p2p/membershipEventBuilder';
import type { MembershipEventDraftBuildWire } from '../src/services/p2p/membershipWasmCodec';
import { buildAndProvisionLocalMembershipGenesis } from '../src/services/p2p/membershipEventCommand';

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

function admissionDraft(): MembershipEventDraftBuildWire {
  return {
    ...draft(),
    kind: 2,
    actorSequence: 2n,
    previousActorEventId: new Uint8Array(32).fill(1),
    causalFrontier: [{ deviceId: ownerId, sequence: 1n }],
    targetDeviceId: Uint8Array.of(0x6a),
    targetPublicKey: new Uint8Array(65).fill(7),
    recoveryPublicKey: undefined,
    role: 1,
    pakeTranscriptHash: new Uint8Array(32).fill(8),
  };
}

function admissionRuntime(overrides: Partial<MembershipEventBuilderRuntime> = {}) {
  return runtime({
    prepare: async () => ({
      signingBytes: Uint8Array.of(1, 2, 3),
      eventId: new Uint8Array(32).fill(9),
      requiredSignatureCount: 1,
    }),
    inspect: async () => ({
      eventId: new Uint8Array(32).fill(9),
      kind: 2,
      workspaceId,
      establishmentId,
      actorDeviceId: ownerId,
      actorSequence: 2n,
      previousActorEventId: new Uint8Array(32).fill(1),
    }),
    ...overrides,
  });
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

test('signs the PAKE-bound admission challenge with the exact joining-device key', async () => {
  const draftValue = admissionDraft();
  const expectedSignature = new Uint8Array(64).fill(12);
  let signedChallenge: Uint8Array | undefined;
  const targetIdentity: MembershipSigningIdentity = {
    getPublicKey: async () => draftValue.targetPublicKey!,
    sign: async (bytes) => {
      signedChallenge = bytes;
      return expectedSignature;
    },
  };
  const { value } = admissionRuntime();
  const signature = await signAdmissionProof(draftValue, targetIdentity, value);

  assert.deepEqual(signature, expectedSignature);
  assert.ok(signedChallenge);
  const domain = new TextEncoder().encode('APPMEMB1-ADMISSION-POP');
  assert.deepEqual(signedChallenge.slice(0, domain.length), domain);
  assert.equal(new DataView(signedChallenge.buffer).getUint16(domain.length, false), 1);
  assert.deepEqual(signedChallenge.slice(domain.length + 2, domain.length + 34), new Uint8Array(32).fill(9));
  assert.deepEqual(signedChallenge.slice(domain.length + 34), draftValue.pakeTranscriptHash);
});

test('builds an AdmitDevice envelope only with the joiner proof signature', async () => {
  const draftValue = admissionDraft();
  const adminSignature = new Uint8Array(64).fill(5);
  const targetSignature = new Uint8Array(64).fill(6);
  const { value, calls } = admissionRuntime();

  const result = await buildSignedMembershipEvent({
    draft: draftValue,
    administratorSigners: [{
      deviceId: ownerId,
      identity: identity(ownerPublicKey, adminSignature),
    }],
    targetProofSignature: targetSignature,
  }, value);

  assert.deepEqual(result.canonicalEnvelope, Uint8Array.of(0xaa, 0xbb));
  assert.equal(calls.signatures?.length, 2);
  assert.deepEqual(calls.signatures?.find((item) => item.signerDeviceId === ownerId)?.signature, adminSignature);
  assert.deepEqual(calls.signatures?.find((item) => item.signerDeviceId === draftValue.targetDeviceId)?.signature, targetSignature);
});

test('rejects admission without target proof or with a mismatched target signing key', async () => {
  const draftValue = admissionDraft();
  const { value } = admissionRuntime();
  const admin = {
    deviceId: ownerId,
    identity: identity(ownerPublicKey, new Uint8Array(64).fill(5)),
  };
  await assert.rejects(buildSignedMembershipEvent({
    draft: draftValue,
    administratorSigners: [admin],
  }, value), /requires a 64-byte proof signature/);

  await assert.rejects(signAdmissionProof(
    draftValue,
    identity(new Uint8Array(65).fill(13), new Uint8Array(64).fill(6)),
    value,
  ), /does not match the admission target public key/);
});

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


test('builds and atomically provisions a local trusted Genesis through the command', async () => {
  const signerSignature = new Uint8Array(64).fill(5);
  const recoverySignature = new Uint8Array(64).fill(6);
  const { value } = runtime();
  let repositoryCall: unknown[] | undefined;

  const result = await buildAndProvisionLocalMembershipGenesis({
    repository: {
      provisionTrustedGenesis: async (...args) => {
        repositoryCall = args;
        return {
          appendedEvents: 1,
          acceptedEvents: 1,
          pendingEvents: 0,
          disputedEvents: 0,
          rejectedEvents: 0,
        };
      },
    },
    workspaceId: new TextDecoder().decode(workspaceId),
    establishmentId: new TextDecoder().decode(establishmentId),
    ownerDeviceId: ownerId,
    ownerPublicKey,
    plan: {
      draft: draft(),
      administratorSigners: [{
        deviceId: ownerId,
        identity: identity(ownerPublicKey, signerSignature),
      }],
      recoverySigner: identity(recoveryPublicKey, recoverySignature),
    },
    builderRuntime: value,
  });

  assert.equal(result.status, 'accepted');
  assert.deepEqual(result.canonicalEnvelope, Uint8Array.of(0xaa, 0xbb));
  assert.ok(repositoryCall);
  assert.equal(repositoryCall[0], 'w');
  assert.equal(repositoryCall[1], 'e');
  assert.deepEqual(repositoryCall[2], ownerId);
  assert.deepEqual(repositoryCall[3], ownerPublicKey);
  assert.deepEqual(repositoryCall[4], Uint8Array.of(0xaa, 0xbb));
});

test('refuses a non-empty or mismatched Genesis draft before repository access', async () => {
  const { value } = runtime();
  let repositoryCalled = false;
  const invalid = draft();
  invalid.causalFrontier = [{ deviceId: ownerId, sequence: 1n }];

  await assert.rejects(
    buildAndProvisionLocalMembershipGenesis({
      repository: {
        provisionTrustedGenesis: async () => {
          repositoryCalled = true;
          return {
            appendedEvents: 1,
            acceptedEvents: 1,
            pendingEvents: 0,
            disputedEvents: 0,
            rejectedEvents: 0,
          };
        },
      },
      workspaceId: new TextDecoder().decode(workspaceId),
      establishmentId: new TextDecoder().decode(establishmentId),
      ownerDeviceId: ownerId,
      ownerPublicKey,
      plan: {
        draft: invalid,
        administratorSigners: [{
          deviceId: ownerId,
          identity: identity(ownerPublicKey, new Uint8Array(64).fill(5)),
        }],
        recoverySigner: identity(recoveryPublicKey, new Uint8Array(64).fill(6)),
      },
      builderRuntime: value,
    }),
    /one owner administrator in an empty establishment scope/i,
  );
  assert.equal(repositoryCalled, false);
});
