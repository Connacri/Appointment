import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeMembershipAdmissionOffer,
  encodeMembershipAdmissionOffer,
  runMembershipAdmissionInviter,
  runMembershipAdmissionJoiner,
  type MembershipAdmissionChannel,
  type RunMembershipAdmissionInviterInput,
  type RunMembershipAdmissionJoinerInput,
} from '../src/services/p2p/membershipAdmission';
import type {
  MembershipEventBuilderRuntime,
  MembershipSigningIdentity,
} from '../src/services/p2p/membershipEventBuilder';
import type { MembershipEventDraftBuildWire } from '../src/services/p2p/membershipWasmCodec';

const encoder = new TextEncoder();
const workspaceId = 'workspace-admission';
const establishmentId = 'building-admission';
const ownerId = encoder.encode('owner-device');
const joiningId = encoder.encode('joining-device');
const ownerKey = new Uint8Array(65).fill(3);
const joiningKey = new Uint8Array(65).fill(4);
const transcriptHash = new Uint8Array(32).fill(5);
const eventId = new Uint8Array(32).fill(6);
const envelope = Uint8Array.of(0xaa, 0xbb, 0xcc);

function draft(): MembershipEventDraftBuildWire {
  return {
    kind: 2,
    workspaceId: encoder.encode(workspaceId),
    establishmentId: encoder.encode(establishmentId),
    actorDeviceId: ownerId,
    actorSequence: 2n,
    previousActorEventId: new Uint8Array(32).fill(7),
    causalFrontier: [{ deviceId: ownerId, sequence: 1n }],
    administratorKeys: [{ deviceId: ownerId, publicKey: ownerKey }],
    targetDeviceId: joiningId,
    targetPublicKey: joiningKey,
    role: 1,
    capabilities: 1n,
    pakeTranscriptHash: transcriptHash,
    issuedAtMs: 10_000n,
    reason: encoder.encode('approved local device'),
  };
}

function runtime(): MembershipEventBuilderRuntime {
  return {
    prepare: async () => ({
      signingBytes: Uint8Array.of(1, 2, 3),
      eventId,
      requiredSignatureCount: 1,
    }),
    finalize: async (_draft, signatures) => {
      assert.equal(signatures.length, 2);
      assert.deepEqual(signatures[1].signerDeviceId, joiningId);
      assert.equal(signatures[1].signature.length, 64);
      return envelope;
    },
    inspect: async () => ({
      eventId,
      kind: 2,
      workspaceId: encoder.encode(workspaceId),
      establishmentId: encoder.encode(establishmentId),
      actorDeviceId: ownerId,
      actorSequence: 2n,
      previousActorEventId: new Uint8Array(32).fill(7),
    }),
  };
}

function identity(): MembershipSigningIdentity {
  return {
    getPublicKey: async () => joiningKey,
    sign: async () => new Uint8Array(64).fill(8),
  };
}

function channelPair(): [MembershipAdmissionChannel, MembershipAdmissionChannel] {
  const queues: Array<unknown[]> = [[], []];
  const waiters: Array<Array<(message: never) => void>> = [[], []];
  const create = (side: 0 | 1): MembershipAdmissionChannel => ({
    async send(message) {
      const peer = side === 0 ? 1 : 0;
      const waiter = waiters[peer].shift();
      if (waiter) waiter(message as never);
      else queues[peer].push(message);
    },
    async receive() {
      const queued = queues[side].shift();
      if (queued) return queued as never;
      return new Promise((resolve) => waiters[side].push(resolve as (message: never) => void));
    },
  });
  return [create(0), create(1)];
}

function snapshot() {
  return {
    anchor: { workspaceId, establishmentId },
    evaluationState: {
      workspaceId, establishmentId, revision: 1, frontierDigest: new Uint8Array(32),
      recoveryPublicKey: null, causalFrontier: [], evaluatedAt: new Date(10_000).toISOString(),
    },
  };
}

test('admission offer codec round-trips the exact draft and rejects non-canonical bytes', () => {
  const value = draft();
  const offer = {
    eventId,
    proofChallenge: new Uint8Array(88).fill(9),
    expiresAtMs: 20_000,
    draft: value,
  };
  const encoded = encodeMembershipAdmissionOffer(offer);
  const decoded = decodeMembershipAdmissionOffer(encoded);
  assert.deepEqual(decoded.eventId, eventId);
  assert.deepEqual(decoded.draft.targetPublicKey, joiningKey);
  assert.equal(decoded.draft.actorSequence, 2n);
  const altered = new Uint8Array(encoded);
  altered[altered.length - 1] ^= 1;
  assert.throws(() => decodeMembershipAdmissionOffer(altered));
});

test('inviter commits admission before grant; joiner persists the exact envelope before ACK', async () => {
  const [inviterChannel, joinerChannel] = channelPair();
  const timeline: string[] = [];
  let persistedEnvelope: Uint8Array | undefined;
  const inviterRepository = {
    getSnapshot: async () => snapshot(),
    appendLocalEvent: async (_workspace: string, _establishment: string, _actor: Uint8Array, value: Uint8Array) => {
      timeline.push('commit');
      persistedEnvelope = value;
      return { appendedEvents: 1, acceptedEvents: 1, pendingEvents: 0, disputedEvents: 0, rejectedEvents: 0 };
    },
  } as unknown as RunMembershipAdmissionInviterInput['repository'];
  const joinerRepository = {
    getSnapshot: async () => snapshot(),
    getPeerCursor: async () => 0,
    applyInboundBatch: async (batch: { canonicalEnvelopes: readonly Uint8Array[] }) => {
      timeline.push('joiner-persist');
      assert.deepEqual(batch.canonicalEnvelopes[0], envelope);
      return { appendedEvents: 1, acceptedEvents: 1, pendingEvents: 0, disputedEvents: 0, rejectedEvents: 0 };
    },
    listRegistry: async () => [{
      workspaceId,
      establishmentId,
      deviceId: '6a6f696e696e672d646576696365',
      publicKey: joiningKey,
      role: 1,
      capabilities: '1',
      status: 'active',
      admissionEventId: Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      revocationEventId: null,
    }],
  } as unknown as RunMembershipAdmissionJoinerInput['repository'];

  const inviter = runMembershipAdmissionInviter({
    channel: {
      ...inviterChannel,
      async send(message) {
        if (message.type === 'grant') timeline.push('grant-send');
        await inviterChannel.send(message);
      },
    },
    repository: inviterRepository,
    workspaceId,
    establishmentId,
    localDeviceId: ownerId,
    joiningDeviceId: joiningId,
    transcriptHash,
    draft: draft(),
    administratorSigners: [{
      deviceId: ownerId,
      identity: {
        getPublicKey: async () => ownerKey,
        sign: async () => new Uint8Array(64).fill(2),
      },
    }],
    approve: async () => true,
    expiresAtMs: 20_000,
    now: () => 10_000,
    builderRuntime: runtime(),
  });

  const joiner = runMembershipAdmissionJoiner({
    channel: {
      ...joinerChannel,
      async send(message) {
        if (message.type === 'ack') timeline.push('ack-send');
        await joinerChannel.send(message);
      },
    },
    repository: joinerRepository,
    workspaceId,
    establishmentId,
    localDeviceId: joiningId,
    inviterDeviceId: ownerId,
    transcriptHash,
    identity: identity(),
    approve: async () => true,
    now: () => 10_000,
    builderRuntime: runtime(),
  });

  const [inviterResult, joinerResult] = await Promise.all([inviter, joiner]);
  assert.equal(inviterResult.status, 'accepted');
  assert.equal(joinerResult.status, 'accepted');
  assert.deepEqual(persistedEnvelope, envelope);
  assert.ok(timeline.indexOf('commit') < timeline.indexOf('grant-send'));
  assert.ok(timeline.indexOf('joiner-persist') < timeline.indexOf('ack-send'));
});

test('inviter never sends a grant when durable membership append fails', async () => {
  const [inviterChannel, joinerChannel] = channelPair();
  const inviterRepository = {
    getSnapshot: async () => snapshot(),
    appendLocalEvent: async () => { throw new Error('durable append failed'); },
  } as unknown as RunMembershipAdmissionInviterInput['repository'];
  const joinerRepository = {
    getSnapshot: async () => snapshot(),
  } as unknown as RunMembershipAdmissionJoinerInput['repository'];
  let grantSent = false;

  const inviter = runMembershipAdmissionInviter({
    channel: {
      ...inviterChannel,
      async send(message) {
        if (message.type === 'grant') grantSent = true;
        await inviterChannel.send(message);
      },
    },
    repository: inviterRepository,
    workspaceId,
    establishmentId,
    localDeviceId: ownerId,
    joiningDeviceId: joiningId,
    transcriptHash,
    draft: draft(),
    administratorSigners: [{
      deviceId: ownerId,
      identity: { getPublicKey: async () => ownerKey, sign: async () => new Uint8Array(64).fill(2) },
    }],
    approve: async () => true,
    expiresAtMs: 20_000,
    now: () => 10_000,
    builderRuntime: runtime(),
  });
  const joiner = runMembershipAdmissionJoiner({
    channel: joinerChannel,
    repository: joinerRepository,
    workspaceId,
    establishmentId,
    localDeviceId: joiningId,
    inviterDeviceId: ownerId,
    transcriptHash,
    identity: identity(),
    approve: async () => true,
    now: () => 10_000,
    builderRuntime: runtime(),
  });
  const joinerOutcome = joiner.then(() => undefined, () => undefined);
  await assert.rejects(inviter, /durable append failed/);
  await joinerOutcome;
  assert.equal(grantSent, false);
});
