import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeMembershipAdmissionOffer,
  encodeMembershipAdmissionOffer,
  retryMembershipAdmissionGrant,
  retryPendingMembershipAdmissionGrants,
  retryPendingMembershipAdmissionResumes,
  runMembershipAdmissionInviter,
  runMembershipAdmissionJoiner,
  runMembershipAdmissionResumeInviter,
  resumeMembershipAdmissionJoiner,
  type MembershipAdmissionChannel,
  type RunMembershipAdmissionInviterInput,
  type RunMembershipAdmissionJoinerInput,
  type RunMembershipAdmissionResumeJoinerInput,
} from '../src/services/p2p/membershipAdmission';
import {
  encodeAdmissionProofChallenge,
  encodeAdmissionResumeProofChallenge,
  signAdmissionResumeProof,
  verifyAdmissionResumeProof,
} from '../src/services/p2p/membershipEventBuilder';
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
    anchor: {
      workspaceId, establishmentId,
      ownerDeviceId: ownerId,
      ownerPublicKey: ownerKey,
    },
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
    anchor: { ownerDeviceId: ownerId, ownerPublicKey: ownerKey },
    draft: value,
  };
  const encoded = encodeMembershipAdmissionOffer(offer);
  const decoded = decodeMembershipAdmissionOffer(encoded);
  assert.deepEqual(decoded.eventId, eventId);
  assert.deepEqual(decoded.anchor.ownerDeviceId, ownerId);
  assert.deepEqual(decoded.anchor.ownerPublicKey, ownerKey);
  assert.deepEqual(decoded.draft.targetPublicKey, joiningKey);
  assert.equal(decoded.draft.actorSequence, 2n);
  const emptyReason = draft();
  emptyReason.reason = new Uint8Array(0);
  const emptyReasonRoundTrip = decodeMembershipAdmissionOffer(encodeMembershipAdmissionOffer({
    ...offer,
    draft: emptyReason,
  }));
  assert.equal(emptyReasonRoundTrip.draft.reason.length, 0);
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
    getMembershipHistoryManifest: async () => ({
      revision: 2,
      frontierDigest: new Uint8Array(32).fill(9),
      eventIds: [Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join('')],
    }),
    getMembershipHistoryPage: async () => [{
      workspaceId, establishmentId,
      eventId: Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      actorDeviceId: Array.from(ownerId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      actorSequence: '00000000000000000002',
      previousActorEventId: null,
      eventKind: 2,
      canonicalEnvelope: envelope,
      evaluationStatus: 'accepted' as const,
      receivedFromPeer: null,
      receivedAt: new Date(10_000).toISOString(),
    }],
    appendLocalEvent: async (_workspace: string, _establishment: string, _actor: Uint8Array, value: Uint8Array) => {
      timeline.push('commit');
      persistedEnvelope = value;
      return { appendedEvents: 1, acceptedEvents: 1, pendingEvents: 0, disputedEvents: 0, rejectedEvents: 0 };
    },
    markAdmissionDeliveryAcknowledged: async () => { timeline.push('delivery-ack'); },
  } as unknown as RunMembershipAdmissionInviterInput['repository'];
  let joinerCursor = 0;
  let admissionState = 'approved';
  const joinerRepository = {
    getSnapshot: async () => snapshot(),
    beginAdmissionSession: async () => {
      timeline.push('anchor-pin');
      return { state: 'approved', stateVersion: 1 };
    },
    getAdmissionSession: async () => ({ state: admissionState }),
    transitionAdmissionSession: async (transition: { nextState: string }) => {
      admissionState = transition.nextState;
      timeline.push('session-' + transition.nextState);
      return { state: admissionState };
    },
    getMembershipHistoryManifest: async () => ({
      revision: 2,
      frontierDigest: new Uint8Array(32).fill(9),
      eventIds: [Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join('')],
    }),
    getPeerCursor: async () => joinerCursor,
    applyInboundBatch: async (batch: { canonicalEnvelopes: readonly Uint8Array[]; nextCursor: number }) => {
      timeline.push('joiner-persist');
      assert.deepEqual(batch.canonicalEnvelopes[0], envelope);
      joinerCursor = batch.nextCursor;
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
  assert.ok(timeline.indexOf('anchor-pin') < timeline.indexOf('joiner-persist'));
  assert.ok(timeline.indexOf('joiner-persist') < timeline.indexOf('ack-send'));
});

test('inviter never sends a grant when durable membership append fails', async () => {
  let grantSent = false;
  const inviterRepository = {
    getSnapshot: async () => snapshot(),
    appendLocalEvent: async () => { throw new Error('durable append failed'); },
  } as unknown as RunMembershipAdmissionInviterInput['repository'];
  const channel: MembershipAdmissionChannel = {
    async send(message) {
      if (message.type === 'grant') grantSent = true;
    },
    async receive() {
      return {
        version: 2,
        type: 'proof',
        eventId: Buffer.from(eventId).toString('base64'),
        signature: Buffer.from(new Uint8Array(64).fill(8)).toString('base64'),
      };
    },
  };
  await assert.rejects(runMembershipAdmissionInviter({
    channel,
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
  }), /durable append failed/);
  assert.equal(grantSent, false);
});

test('pending admission delivery discovery retries only through a target-bound authenticated channel', async () => {
  const eventIdHex = Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const joiningIdHex = Array.from(joiningId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  let acknowledged = false;
  const stored = {
    workspaceId,
    establishmentId,
    eventId: eventIdHex,
    actorDeviceId: Array.from(ownerId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    actorSequence: '00000000000000000002',
    previousActorEventId: null,
    eventKind: 2,
    canonicalEnvelope: envelope,
    evaluationStatus: 'accepted' as const,
    admissionDeliveryStatus: 'pending' as const,
    admissionTargetDeviceId: joiningIdHex,
    admissionDeliveryCreatedAt: new Date(10_000).toISOString(),
    receivedFromPeer: null,
    receivedAt: new Date(10_000).toISOString(),
  };
  const repository = {
    listPendingAdmissionDeliveries: async () => [stored],
    listRegistry: async () => [{
      workspaceId, establishmentId, deviceId: joiningIdHex, publicKey: joiningKey,
      role: 1, capabilities: '1', status: 'active' as const,
      admissionEventId: eventIdHex, revocationEventId: null,
    }],
    getAcceptedEvent: async () => stored,
    appendLocalEvent: async () => ({
      appendedEvents: 0, acceptedEvents: 0, pendingEvents: 0, disputedEvents: 0, rejectedEvents: 0,
    }),
    getMembershipHistoryManifest: async () => ({
      revision: 2,
      frontierDigest: new Uint8Array(32).fill(9),
      eventIds: [eventIdHex],
    }),
    getMembershipHistoryPage: async () => [{
      ...stored,
      canonicalEnvelope: envelope,
    }],
    markAdmissionDeliveryAcknowledged: async (
      _workspace: string,
      _establishment: string,
      requestedEventId: Uint8Array,
      actor: Uint8Array,
      target: Uint8Array,
    ) => {
      assert.deepEqual(requestedEventId, eventId);
      assert.deepEqual(actor, ownerId);
      assert.deepEqual(target, joiningId);
      acknowledged = true;
    },
  } as unknown as Parameters<typeof retryPendingMembershipAdmissionGrants>[0]['repository'];

  const result = await retryPendingMembershipAdmissionGrants({
    repository,
    workspaceId,
    establishmentId,
    localDeviceId: ownerId,
    connectAuthenticatedPeer: async ({ joiningDeviceId, eventId: requestedEventId }) => {
      assert.deepEqual(joiningDeviceId, joiningId);
      assert.deepEqual(requestedEventId, eventId);
      return {
        async send(message) {
          assert.ok(message.type === 'grant' || message.type === 'history_manifest' || message.type === 'history_page');
        },
        async receive() {
          return {
            version: 2, type: 'ack', eventId: Buffer.from(eventId).toString('base64'),
            revision: 2, frontierDigest: Buffer.from(new Uint8Array(32).fill(9)).toString('base64'),
          };
        },
      };
    },
    builderRuntime: runtime(),
  });

  assert.equal(result.attempted, 1);
  assert.deepEqual(result.acknowledgedEventIds, [eventIdHex]);
  assert.deepEqual(result.pending, []);
  assert.equal(acknowledged, true);
});



test('pending admission retry does not reconnect to a revoked target', async () => {
  const eventIdHex = Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const joiningIdHex = Array.from(joiningId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  let connected = false;
  const repository = {
    listPendingAdmissionDeliveries: async () => [{
      workspaceId, establishmentId, eventId: eventIdHex,
      actorDeviceId: Array.from(ownerId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      actorSequence: '00000000000000000002', previousActorEventId: null,
      eventKind: 2, canonicalEnvelope: envelope, evaluationStatus: 'accepted' as const,
      admissionDeliveryStatus: 'pending' as const, admissionTargetDeviceId: joiningIdHex,
      admissionDeliveryCreatedAt: new Date(10_000).toISOString(),
      receivedFromPeer: null, receivedAt: new Date(10_000).toISOString(),
    }],
    listRegistry: async () => [{
      workspaceId, establishmentId, deviceId: joiningIdHex, publicKey: joiningKey,
      role: 1, capabilities: '1', status: 'revoked' as const,
      admissionEventId: eventIdHex, revocationEventId: 'revocation-event',
    }],
  } as unknown as Parameters<typeof retryPendingMembershipAdmissionGrants>[0]['repository'];
  const result = await retryPendingMembershipAdmissionGrants({
    repository, workspaceId, establishmentId, localDeviceId: ownerId,
    connectAuthenticatedPeer: async () => {
      connected = true;
      throw new Error('revoked device must not be connected');
    },
  });
  assert.equal(result.attempted, 1);
  assert.equal(result.acknowledgedEventIds.length, 0);
  assert.equal(result.pending.length, 1);
  assert.match(result.pending[0].error, /target device is not active/);
  assert.equal(connected, false);
});

test('retry refuses to disclose membership history to a revoked admission target', async () => {
  const eventIdHex = Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const joiningIdHex = Array.from(joiningId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  let sent = false;
  const repository = {
    getAcceptedEvent: async () => ({
      workspaceId, establishmentId, eventId: eventIdHex,
      actorDeviceId: Array.from(ownerId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      actorSequence: '00000000000000000002', previousActorEventId: null,
      eventKind: 2, canonicalEnvelope: envelope, evaluationStatus: 'accepted' as const,
      admissionDeliveryStatus: 'pending' as const, admissionTargetDeviceId: joiningIdHex,
      admissionDeliveryCreatedAt: new Date(10_000).toISOString(),
      receivedFromPeer: null, receivedAt: new Date(10_000).toISOString(),
    }),
    listRegistry: async () => [{
      workspaceId, establishmentId, deviceId: joiningIdHex, publicKey: joiningKey,
      role: 1, capabilities: '1', status: 'revoked' as const,
      admissionEventId: eventIdHex, revocationEventId: 'revocation-event',
    }],
  } as unknown as Parameters<typeof retryMembershipAdmissionGrant>[0]['repository'];
  await assert.rejects(retryMembershipAdmissionGrant({
    channel: {
      async send() { sent = true; },
      async receive() { throw new Error('receive must not be called'); },
    },
    repository, workspaceId, establishmentId,
    localDeviceId: ownerId, joiningDeviceId: joiningId, eventId,
    builderRuntime: runtime(),
  }), /target device is not active/);
  assert.equal(sent, false);
});

test('retry re-reads the exact accepted admission envelope from the durable ledger', async () => {
  let appended = false;
  let sentEnvelope: Uint8Array | undefined;
  let sentEventId: string | undefined;
  const repository = {
    listRegistry: async () => [{
      workspaceId, establishmentId,
      deviceId: Array.from(joiningId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      publicKey: joiningKey, role: 1, capabilities: '1',
      status: 'active' as const,
      admissionEventId: Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      revocationEventId: null,
    }],
    getAcceptedEvent: async (_workspace: string, _establishment: string, requestedId: Uint8Array) => {
      assert.deepEqual(requestedId, eventId);
      return {
        workspaceId,
        establishmentId,
        eventId: Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
        actorDeviceId: Array.from(ownerId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
        actorSequence: '00000000000000000002',
        previousActorEventId: null,
        eventKind: 2,
        canonicalEnvelope: envelope,
        evaluationStatus: 'accepted' as const,
        admissionDeliveryStatus: 'pending' as const,
        admissionTargetDeviceId: Array.from(joiningId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
        admissionDeliveryCreatedAt: new Date(10_000).toISOString(),
        receivedFromPeer: null,
        receivedAt: new Date(10_000).toISOString(),
      };
    },
    getMembershipHistoryManifest: async () => ({
      revision: 2,
      frontierDigest: new Uint8Array(32).fill(9),
      eventIds: [Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join('')],
    }),
    getMembershipHistoryPage: async () => [{
      workspaceId, establishmentId,
      eventId: Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      actorDeviceId: Array.from(ownerId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      actorSequence: '00000000000000000002',
      previousActorEventId: null,
      eventKind: 2,
      canonicalEnvelope: envelope,
      evaluationStatus: 'accepted' as const,
      receivedFromPeer: null,
      receivedAt: new Date(10_000).toISOString(),
    }],
    appendLocalEvent: async (_workspace: string, _establishment: string, _actor: Uint8Array, value: Uint8Array) => {
      appended = true;
      assert.deepEqual(value, envelope);
      return { appendedEvents: 0, acceptedEvents: 0, pendingEvents: 0, disputedEvents: 0, rejectedEvents: 0 };
    },
    markAdmissionDeliveryAcknowledged: async () => { appended = true; },
  } as unknown as Parameters<typeof retryMembershipAdmissionGrant>[0]['repository'];
  await retryMembershipAdmissionGrant({
    channel: {
      async send(message) {
        if (message.type === 'grant') {
          sentEnvelope = Buffer.from(message.envelope, 'base64');
          sentEventId = message.eventId;
        } else {
          assert.ok(message.type === 'history_manifest' || message.type === 'history_page');
        }
      },
      async receive() {
        return {
          version: 2,
          type: 'ack',
          eventId: Buffer.from(eventId).toString('base64'),
          revision: 2,
          frontierDigest: Buffer.from(new Uint8Array(32).fill(9)).toString('base64'),
        };
      },
    },
    repository,
    workspaceId,
    establishmentId,
    localDeviceId: ownerId,
    joiningDeviceId: joiningId,
    eventId,
    builderRuntime: runtime(),
  });
  assert.equal(appended, true);
  assert.deepEqual(new Uint8Array(sentEnvelope ?? []), envelope);
  assert.equal(sentEventId, Buffer.from(eventId).toString('base64'));
});


test('admission resume proof is domain-separated, transcript-bound and cryptographically verified', async () => {
  const keyPair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
  );
  const publicKey = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', keyPair.publicKey));
  const order = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
  const halfOrder = order / 2n;
  const signingIdentity: MembershipSigningIdentity = {
    getPublicKey: async () => publicKey,
    sign: async (bytes) => {
      const raw = new Uint8Array(await globalThis.crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, new Uint8Array(bytes).buffer,
      ));
      let s = 0n;
      for (let i = 32; i < 64; i += 1) s = (s << 8n) | BigInt(raw[i]);
      if (s > halfOrder) {
        s = order - s;
        for (let i = 63; i >= 32; i -= 1) {
          raw[i] = Number(s & 0xffn);
          s >>= 8n;
        }
      }
      return raw;
    },
  };
  const resumeChallenge = encodeAdmissionResumeProofChallenge(eventId, transcriptHash);
  const initialChallenge = encodeAdmissionProofChallenge(eventId, transcriptHash);
  assert.notDeepEqual(resumeChallenge, initialChallenge);
  const signature = await signAdmissionResumeProof(eventId, transcriptHash, signingIdentity);
  assert.equal(await verifyAdmissionResumeProof(publicKey, eventId, transcriptHash, signature), true);
  assert.equal(await verifyAdmissionResumeProof(publicKey, eventId, new Uint8Array(32).fill(99), signature), false);
  assert.equal(await verifyAdmissionResumeProof(publicKey, new Uint8Array(32).fill(98), transcriptHash, signature), false);
  const altered = new Uint8Array(signature);
  altered[0] ^= 1;
  assert.equal(await verifyAdmissionResumeProof(publicKey, eventId, transcriptHash, altered), false);
});


test('joiner resumes an interrupted admission with a fresh proof and inviter rechecks active membership before history replay', async () => {
  const [inviterChannel, joinerChannel] = channelPair();
  const keyPair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
  );
  const publicKey = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', keyPair.publicKey));
  const order = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
  const halfOrder = order / 2n;
  const resumeIdentity: MembershipSigningIdentity = {
    getPublicKey: async () => publicKey,
    sign: async (bytes) => {
      const raw = new Uint8Array(await globalThis.crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, new Uint8Array(bytes).buffer,
      ));
      let s = 0n;
      for (let i = 32; i < 64; i += 1) s = (s << 8n) | BigInt(raw[i]);
      if (s > halfOrder) {
        s = order - s;
        for (let i = 63; i >= 32; i -= 1) {
          raw[i] = Number(s & 0xffn);
          s >>= 8n;
        }
      }
      return raw;
    },
  };
  const eventHex = Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const ownerHex = Array.from(ownerId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const joiningHex = Array.from(joiningId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const digest = new Uint8Array(32).fill(9);
  let cursor = 0;
  let acknowledged = false;
  const session = {
    workspaceId, establishmentId, eventId: eventHex,
    inviterDeviceId: ownerHex, joiningDeviceId: joiningHex,
    ownerDeviceId: ownerId, ownerPublicKey: ownerKey, targetPublicKey: publicKey,
    expiresAtMs: 20_000, state: 'proof_sent' as const, stateVersion: 2,
    importedEventIds: [] as string[], manifestRevision: null as number | null, manifestEventIds: [] as string[],
    manifestFrontierDigest: null as Uint8Array | null, createdAt: new Date(1).toISOString(),
    updatedAt: new Date(2).toISOString(),
  };
  let state = session.state as string;
  const joinerRepository = {
    getAdmissionSession: async () => ({ ...session, state, importedEventIds: [...session.importedEventIds] }),
    transitionAdmissionSession: async (input: {
      expectedState: string; nextState: string; importedEventIds?: readonly string[];
      manifest?: { revision: number; eventIds: readonly string[]; frontierDigest: Uint8Array };
    }) => {
      assert.ok(state === input.expectedState || state === input.nextState);
      state = input.nextState;
      const imported = [...new Set([...session.importedEventIds, ...(input.importedEventIds ?? [])])].sort();
      session.importedEventIds.splice(0, session.importedEventIds.length, ...imported);
      if (input.manifest) {
        session.manifestRevision = input.manifest.revision;
        session.manifestEventIds = [...input.manifest.eventIds].sort();
        session.manifestFrontierDigest = new Uint8Array(input.manifest.frontierDigest);
      }
      return { ...session, state, importedEventIds: [...session.importedEventIds] };
    },
    getPeerCursor: async () => cursor,
    applyInboundBatch: async (batch: { nextCursor: number }) => {
      cursor = batch.nextCursor;
      return { appendedEvents: 0, acceptedEvents: 0, pendingEvents: 0, disputedEvents: 0, rejectedEvents: 0 };
    },
    getMembershipHistoryManifest: async () => ({
      revision: 1, frontierDigest: digest, eventIds: [eventHex],
    }),
    listRegistry: async () => [{
      workspaceId, establishmentId, deviceId: joiningHex, publicKey,
      role: 1, capabilities: '1', status: 'active' as const,
      admissionEventId: eventHex, revocationEventId: null,
    }],
  } as unknown as RunMembershipAdmissionResumeJoinerInput['repository'];
  const accepted = {
    workspaceId, establishmentId, eventId: eventHex, actorDeviceId: ownerHex,
    actorSequence: '00000000000000000002', previousActorEventId: null, eventKind: 2,
    canonicalEnvelope: envelope, evaluationStatus: 'accepted' as const,
    receivedFromPeer: null, receivedAt: new Date(10_000).toISOString(),
    admissionDeliveryStatus: 'pending' as const, admissionTargetDeviceId: joiningHex,
    admissionDeliveryCreatedAt: new Date(10_000).toISOString(),
  };
  const inviterRepository = {
    listPendingAdmissionDeliveries: async () => [accepted],
    getAcceptedEvent: async () => accepted,
    listRegistry: async () => [{
      workspaceId, establishmentId, deviceId: joiningHex, publicKey,
      role: 1, capabilities: '1', status: 'active' as const,
      admissionEventId: eventHex, revocationEventId: null,
    }],
    getMembershipHistoryManifest: async () => ({
      revision: 1, frontierDigest: digest, eventIds: [eventHex],
    }),
    getMembershipHistoryPage: async () => [accepted],
    markAdmissionDeliveryAcknowledged: async (
      _workspace: string, _establishment: string, requestedEvent: Uint8Array,
      actor: Uint8Array, target: Uint8Array,
    ) => {
      assert.deepEqual(requestedEvent, eventId);
      assert.deepEqual(actor, ownerId);
      assert.deepEqual(target, joiningId);
      acknowledged = true;
    },
  } as unknown as Parameters<typeof retryPendingMembershipAdmissionResumes>[0]['repository'];

  const [inviterResult, joinerResult] = await Promise.all([
    retryPendingMembershipAdmissionResumes({
      repository: inviterRepository,
      workspaceId, establishmentId, localDeviceId: ownerId,
      connectAuthenticatedPeer: async ({ joiningDeviceId, eventId: requestedEventId }) => {
        assert.deepEqual(joiningDeviceId, joiningId);
        assert.deepEqual(requestedEventId, eventId);
        return { channel: inviterChannel, transcriptHash: new Uint8Array(32).fill(55) };
      },
      now: () => 10_000,
    }),
    resumeMembershipAdmissionJoiner({
      channel: joinerChannel, repository: joinerRepository,
      workspaceId, establishmentId, eventId,
      localDeviceId: joiningId, inviterDeviceId: ownerId,
      transcriptHash: new Uint8Array(32).fill(55),
      identity: resumeIdentity, now: () => 10_000, builderRuntime: runtime(),
    }),
  ]);
  assert.equal(inviterResult.attempted, 1);
  assert.deepEqual(inviterResult.acknowledgedEventIds, [eventHex]);
  assert.deepEqual(inviterResult.pending, []);
  assert.equal(joinerResult.status, 'accepted');
  assert.equal(state, 'completed');
  assert.equal(acknowledged, true);
  assert.equal(cursor, 2);
});


test('resume retry and inviter both block a revoked target before grant or history disclosure', async () => {
  const eventIdHex = Array.from(eventId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const ownerHex = Array.from(ownerId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const joiningHex = Array.from(joiningId, (byte) => byte.toString(16).padStart(2, '0')).join('');
  let connected = false;
  let sent = 0;
  const accepted = {
    workspaceId, establishmentId, eventId: eventIdHex, actorDeviceId: ownerHex,
    actorSequence: '00000000000000000002', previousActorEventId: null, eventKind: 2,
    canonicalEnvelope: envelope, evaluationStatus: 'accepted' as const,
    receivedFromPeer: null, receivedAt: new Date(10_000).toISOString(),
    admissionDeliveryStatus: 'pending' as const, admissionTargetDeviceId: joiningHex,
    admissionDeliveryCreatedAt: new Date(10_000).toISOString(),
  };
  const repository = {
    listPendingAdmissionDeliveries: async () => [accepted],
    getAcceptedEvent: async () => accepted,
    listRegistry: async () => [{
      workspaceId, establishmentId, deviceId: joiningHex, publicKey: joiningKey,
      role: 1, capabilities: '1', status: 'revoked' as const,
      admissionEventId: eventIdHex, revocationEventId: 'revocation-event',
    }],
    getMembershipHistoryManifest: async () => {
      throw new Error('revoked target must not receive a history manifest');
    },
    getMembershipHistoryPage: async () => {
      throw new Error('revoked target must not receive history pages');
    },
    markAdmissionDeliveryAcknowledged: async () => {
      throw new Error('revoked target must not be acknowledged');
    },
  } as unknown as Parameters<typeof retryPendingMembershipAdmissionResumes>[0]['repository'];
  const retry = await retryPendingMembershipAdmissionResumes({
    repository, workspaceId, establishmentId, localDeviceId: ownerId,
    connectAuthenticatedPeer: async () => {
      connected = true;
      return { channel: { send: async () => { sent += 1; }, receive: async () => {
        throw new Error('revoked target must not receive a grant');
      } }, transcriptHash: new Uint8Array(32).fill(1) };
    },
  });
  assert.equal(retry.attempted, 1);
  assert.equal(retry.acknowledgedEventIds.length, 0);
  assert.equal(retry.pending.length, 1);
  assert.equal(connected, false);

  await assert.rejects(runMembershipAdmissionResumeInviter({
    channel: {
      async send() { sent += 1; },
      async receive() {
        return {
          version: 2, type: 'resume_proof',
          eventId: Buffer.from(eventId).toString('base64'),
          signature: Buffer.from(new Uint8Array(64)).toString('base64'),
        };
      },
    },
    repository: repository as unknown as Parameters<typeof runMembershipAdmissionResumeInviter>[0]['repository'],
    workspaceId, establishmentId, localDeviceId: ownerId,
    joiningDeviceId: joiningId, eventId,
    transcriptHash: new Uint8Array(32).fill(1),
  }), /target is not active under this exact admission event/i);
  assert.equal(sent, 0);
});
