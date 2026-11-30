import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAndAppendLocalMembershipEvent,
  MembershipLocalEventConflictError,
} from '../src/services/p2p/membershipEventCommand';
import type {
  MembershipEventBuildPlan,
  MembershipEventBuilderRuntime,
  MembershipSigningIdentity,
} from '../src/services/p2p/membershipEventBuilder';
import type { MembershipApplyReport } from '../src/services/p2p/membershipIndexedDbRepository';

const workspaceId = 'workspace-command';
const establishmentId = 'building-command';
const localDeviceId = new TextEncoder().encode('owner');
const ownerPublicKey = new Uint8Array(65).fill(3);
const recoveryPublicKey = new Uint8Array(65).fill(4);
const canonicalEnvelope = Uint8Array.of(0xaa, 0xbb);

function plan(): MembershipEventBuildPlan {
  return {
    draft: {
      kind: 1,
      workspaceId: new TextEncoder().encode(workspaceId),
      establishmentId: new TextEncoder().encode(establishmentId),
      actorDeviceId: localDeviceId,
      actorSequence: 1n,
      causalFrontier: [],
      administratorKeys: [{ deviceId: localDeviceId, publicKey: ownerPublicKey }],
      targetDeviceId: localDeviceId,
      targetPublicKey: ownerPublicKey,
      recoveryPublicKey,
      role: 2,
      capabilities: 1n,
      issuedAtMs: 1_795_000_000_000n,
      reason: new TextEncoder().encode('genesis'),
    },
    administratorSigners: [{
      deviceId: localDeviceId,
      identity: identity(ownerPublicKey, new Uint8Array(64).fill(5)),
    }],
    recoverySigner: identity(recoveryPublicKey, new Uint8Array(64).fill(6)),
  };
}

function identity(publicKey: Uint8Array, signature: Uint8Array): MembershipSigningIdentity {
  return { getPublicKey: async () => publicKey, sign: async () => signature };
}

function runtime(): MembershipEventBuilderRuntime {
  return {
    prepare: async () => ({
      signingBytes: Uint8Array.of(1, 2, 3),
      eventId: new Uint8Array(32).fill(9),
      requiredSignatureCount: 1,
      recoveryProofBytes: Uint8Array.of(8, 7, 6),
    }),
    finalize: async () => canonicalEnvelope,
    inspect: async () => ({
      eventId: new Uint8Array(32).fill(9),
      kind: 1,
      workspaceId: new TextEncoder().encode(workspaceId),
      establishmentId: new TextEncoder().encode(establishmentId),
      actorDeviceId: localDeviceId,
      actorSequence: 1n,
    }),
  };
}

function report(overrides: Partial<MembershipApplyReport> = {}): MembershipApplyReport {
  return {
    appendedEvents: 1,
    acceptedEvents: 1,
    pendingEvents: 0,
    disputedEvents: 0,
    rejectedEvents: 0,
    ...overrides,
  };
}

test('builds, authorizes and durably appends the signed envelope through the repository', async () => {
  let appended: Uint8Array | undefined;
  const result = await buildAndAppendLocalMembershipEvent({
    repository: {
      appendLocalEvent: async (workspace, establishment, actor, envelope) => {
        assert.equal(workspace, workspaceId);
        assert.equal(establishment, establishmentId);
        assert.deepEqual(actor, localDeviceId);
        appended = envelope;
        return report();
      },
    },
    workspaceId,
    establishmentId,
    localDeviceId,
    plan: plan(),
    builderRuntime: runtime(),
  });

  assert.deepEqual(appended, canonicalEnvelope);
  assert.equal(result.status, 'accepted');
  assert.deepEqual(result.canonicalEnvelope, canonicalEnvelope);
  assert.equal(result.report.appendedEvents, 1);
});

test('treats a previously accepted exact event as an idempotent success', async () => {
  const result = await buildAndAppendLocalMembershipEvent({
    repository: {
      appendLocalEvent: async () => report({
        appendedEvents: 0,
        acceptedEvents: 0,
      }),
    },
    workspaceId,
    establishmentId,
    localDeviceId,
    plan: plan(),
    builderRuntime: runtime(),
  });
  assert.equal(result.status, 'already_accepted');
});

test('surfaces a retained equivocation instead of reporting append success', async () => {
  await assert.rejects(buildAndAppendLocalMembershipEvent({
    repository: {
      appendLocalEvent: async () => report({
        appendedEvents: 0,
        disputedEvents: 1,
        acceptedEvents: 0,
      }),
    },
    workspaceId,
    establishmentId,
    localDeviceId,
    plan: plan(),
    builderRuntime: runtime(),
  }), (error: unknown) => error instanceof MembershipLocalEventConflictError
    && error.report.disputedEvents === 1);
});

test('rejects draft scope mismatch before signing or repository access', async () => {
  let prepared = false;
  await assert.rejects(buildAndAppendLocalMembershipEvent({
    repository: {
      appendLocalEvent: async () => {
        throw new Error('repository must not be called');
      },
    },
    workspaceId: 'different-workspace',
    establishmentId,
    localDeviceId,
    plan: plan(),
    builderRuntime: {
      ...runtime(),
      prepare: async () => {
        prepared = true;
        return runtime().prepare(plan().draft);
      },
    },
  }), /scope\/actor does not match/);
  assert.equal(prepared, false);
});

test('propagates repository authorization rejection without converting it to success', async () => {
  await assert.rejects(buildAndAppendLocalMembershipEvent({
    repository: {
      appendLocalEvent: async () => {
        throw new Error('Local membership event must be accepted by Rust historical authorization.');
      },
    },
    workspaceId,
    establishmentId,
    localDeviceId,
    plan: plan(),
    builderRuntime: runtime(),
  }), /must be accepted by Rust historical authorization/);
});
