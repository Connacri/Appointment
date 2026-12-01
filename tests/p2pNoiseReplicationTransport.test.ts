import assert from 'node:assert/strict';
import test from 'node:test';
import { createP2pEvent, type P2pEvent } from '../src/services/p2p/protocol';
import {
  P2pNoiseReplicationTransport,
  type P2pNoiseMessageChannel,
} from '../src/services/p2p/noiseReplicationTransport';
import type { NoiseSessionBinding } from '../src/services/p2p/noiseTransportCodec';
import { replicateP2pSession } from '../src/services/p2p/replicationSession';
import type {
  AuthenticatedP2pSession,
  P2pPeerAuthorization,
  P2pReplicationRepository,
} from '../src/services/p2p/replicationSession';

const transcript = new Uint8Array(32).fill(11);
const hex = (bytes: Uint8Array) => Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
const binding: NoiseSessionBinding = {
  sessionId: hex(transcript),
  protocolVersion: 1,
  initiatorNodeId: 'node-a',
  responderNodeId: 'node-b',
  initiatorDeviceId: 'device-a',
  responderDeviceId: 'device-b',
  workspaceId: 'workspace-a',
  establishmentId: 'hotel-a',
  membershipEpoch: 7,
  membershipFrontierDigest: new Uint8Array(32).fill(3),
  initiatorPublicKeyFingerprint: new Uint8Array(32).fill(4),
  responderPublicKeyFingerprint: new Uint8Array(32).fill(5),
  pakeTranscriptHash: transcript,
};

function makeSession(local: 'a' | 'b'): AuthenticatedP2pSession {
  const a = local === 'a';
  return {
    sessionId: binding.sessionId,
    peerId: a ? 'node-b' : 'node-a',
    localMembershipDeviceId: a ? 'device-a' : 'device-b',
    peerMembershipDeviceId: a ? 'device-b' : 'device-a',
    workspaceId: binding.workspaceId,
    establishmentId: binding.establishmentId,
    protocolVersion: 1,
    membershipEpoch: binding.membershipEpoch,
    localPublicKeyFingerprint: hex(a ? binding.initiatorPublicKeyFingerprint : binding.responderPublicKeyFingerprint),
    publicKeyFingerprint: hex(a ? binding.responderPublicKeyFingerprint : binding.initiatorPublicKeyFingerprint),
    channelTranscriptHash: binding.sessionId,
  };
}

function makeAuthorization(session: AuthenticatedP2pSession): P2pPeerAuthorization {
  return {
    localDeviceId: session.localMembershipDeviceId,
    localPublicKeyFingerprint: session.localPublicKeyFingerprint,
    localAuthorization: 'active',
    deviceId: session.peerMembershipDeviceId,
    workspaceId: session.workspaceId,
    establishmentId: session.establishmentId,
    membershipEpoch: session.membershipEpoch,
    publicKeyFingerprint: session.publicKeyFingerprint,
    authorization: 'active',
  };
}

function createQueue() {
  const values: Uint8Array[] = [];
  const waiters: Array<{ resolve: (value: Uint8Array) => void; reject: (error: Error) => void }> = [];
  let closed = false;
  return {
    push(value: Uint8Array) {
      if (closed) throw new Error('queue closed');
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(value.slice());
      else values.push(value.slice());
    },
    receive(): Promise<Uint8Array> {
      if (values.length) return Promise.resolve(values.shift()!);
      if (closed) return Promise.reject(new Error('queue closed'));
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    close() {
      closed = true;
      for (const waiter of waiters.splice(0)) waiter.reject(new Error('queue closed'));
    },
  };
}

function createChannelPair(): [P2pNoiseMessageChannel, P2pNoiseMessageChannel] {
  const aIncoming = createQueue();
  const bIncoming = createQueue();
  return [
    {
      send: async (message) => bIncoming.push(message),
      receive: () => aIncoming.receive(),
      getBinding: async () => binding,
      close: async () => { aIncoming.close(); bIncoming.close(); },
    },
    {
      send: async (message) => aIncoming.push(message),
      receive: () => bIncoming.receive(),
      getBinding: async () => binding,
      close: async () => { aIncoming.close(); bIncoming.close(); },
    },
  ];
}

function makeEvent(nodeId: string, sequence: number): P2pEvent {
  return createP2pEvent({
    nodeId,
    workspaceId: binding.workspaceId,
    entity: 'booking',
    entityId: `booking-${nodeId}-${sequence}`,
    operation: 'upsert',
    payload: { id: `booking-${nodeId}-${sequence}`, guestName: 'Guest' },
    createdAt: '2026-12-01T10:00:00.000Z',
    observedClock: sequence === 1 ? {} : { [nodeId]: sequence - 1 },
  });
}

function makeRepository(
  localNodeId: string,
  initialEvents: P2pEvent[],
  initialCursors: { outbound?: Record<string, number>; inbound?: Record<string, number> } = {},
): P2pReplicationRepository & { snapshotEvents: () => P2pEvent[] } {
  const events = [...initialEvents];
  const outboundCursor = new Map<string, number>(Object.entries(initialCursors.outbound ?? {}));
  const offeredCursor = new Map<string, number>();
  const inboundCursor = new Map<string, number>(Object.entries(initialCursors.inbound ?? {}));
  const key = (peerId: string) => peerId;

  const repository: P2pReplicationRepository & { snapshotEvents: () => P2pEvent[] } = {
    snapshotEvents: () => [...events],
    getP2pOutboundPage: async (workspaceId, peerId, limit) => {
      const expectedCursor = outboundCursor.get(key(peerId)) ?? 0;
      const authored = events.filter((event) => event.nodeId === localNodeId
        && event.workspaceId === workspaceId && event.sequence > expectedCursor)
        .sort((a, b) => a.sequence - b.sequence);
      const pageEvents = authored.slice(0, limit);
      const nextCursor = pageEvents.length ? pageEvents[pageEvents.length - 1].sequence : expectedCursor;
      offeredCursor.set(key(peerId), nextCursor);
      return {
        workspaceId, peerId, expectedCursor, nextCursor, events: pageEvents,
        hasMore: authored.length > pageEvents.length,
      };
    },
    acknowledgeP2pOutboundPage: async (_workspaceId, peerId, expectedCursor, nextCursor) => {
      if ((outboundCursor.get(key(peerId)) ?? 0) !== expectedCursor
        || offeredCursor.get(key(peerId)) !== nextCursor) throw new Error('invalid page ack');
      outboundCursor.set(key(peerId), nextCursor);
    },
    getP2pPeerCursor: async (_workspaceId, peerId) => inboundCursor.get(key(peerId)) ?? 0,
    applyReceivedP2pBatch: async (batch) => {
      if ((inboundCursor.get(key(batch.peerId)) ?? 0) !== batch.expectedCursor) {
        throw new Error('inbound cursor mismatch');
      }
      for (const event of batch.events) {
        if (!events.some((existing) => existing.eventId === event.eventId)) events.push(event);
      }
      inboundCursor.set(key(batch.peerId), batch.nextCursor);
      return { appendedEvents: batch.events.length, appliedRecords: batch.events.length, conflicts: 0, blockedByPendingLocal: 0 };
    },
    isP2pInboundBatchAlreadyApplied: async (batch) => batch.events.every((event) =>
      events.some((existing) => existing.eventId === event.eventId)),
    getP2pLocalNodeId: async () => localNodeId,
    getP2pContiguousNodeSequence: async (_workspaceId, nodeId) => {
      const sequences = new Set(events.filter((event) => event.nodeId === nodeId).map((event) => event.sequence));
      let sequence = 0;
      while (sequences.has(sequence + 1)) sequence += 1;
      return sequence;
    },
    getP2pEventsByNodeRange: async (workspaceId, nodeId, fromSequence, toSequence) =>
      events.filter((event) => event.workspaceId === workspaceId && event.nodeId === nodeId
        && event.sequence >= fromSequence && event.sequence <= toSequence)
        .sort((a, b) => a.sequence - b.sequence),
    applyReceivedP2pRepairRange: async (batch) => {
      for (const event of batch.events) {
        if (!events.some((existing) => existing.eventId === event.eventId)) events.push(event);
      }
      return { appendedEvents: batch.events.length, appliedRecords: batch.events.length, conflicts: 0, blockedByPendingLocal: 0 };
    },
  };
  return repository;
}

test('Noise replication RPC connects bounded pages, exact ACKs and anti-entropy over one authenticated channel', async () => {
  const sessionA = makeSession('a');
  const sessionB = makeSession('b');
  const eventA = makeEvent('node-a', 1);
  const eventB = makeEvent('node-b', 1);
  const repoA = makeRepository('node-a', [eventA]);
  const repoB = makeRepository('node-b', [eventB]);
  const [channelA, channelB] = createChannelPair();
  const transportA = new P2pNoiseReplicationTransport({
    session: sessionA, repository: repoA, authorizePeer: async () => makeAuthorization(sessionA), channel: channelA,
  });
  const transportB = new P2pNoiseReplicationTransport({
    session: sessionB, repository: repoB, authorizePeer: async () => makeAuthorization(sessionB), channel: channelB,
  });

  assert.equal(await transportA.start(), 'initiator');
  assert.equal(await transportB.start(), 'responder');
  try {
    const liveBinding = await transportA.verifyAuthenticatedChannel(sessionA);
    assert.equal(liveBinding.peerId, 'node-b');
    assert.equal(liveBinding.localMembershipDeviceId, 'device-a');

    const sentAck = await transportA.sendEvents(sessionA, {
      workspaceId: sessionA.workspaceId,
      peerId: sessionA.peerId,
      expectedCursor: 0,
      nextCursor: 1,
      events: [eventA],
      hasMore: false,
    });
    assert.deepEqual(sentAck, {
      workspaceId: sessionA.workspaceId, peerId: 'node-b', expectedCursor: 0, nextCursor: 1,
    });

    const received = await transportA.receiveEvents(sessionA, 0, 10);
    assert.equal(received.peerId, 'node-b');
    assert.deepEqual(received.events.map((event) => event.eventId), ['node-b:1']);
    await transportA.acknowledgeEvents(sessionA, {
      workspaceId: sessionA.workspaceId, peerId: 'node-b', expectedCursor: 0, nextCursor: 1,
    });

    assert.equal(await repoB.getP2pContiguousNodeSequence(sessionB.workspaceId, 'node-a'), 1);
    assert.equal(await transportA.getRemoteContiguousNodeSequence(sessionA, 'node-b'), 1);
    const fetched = await transportA.fetchP2pRepairRange(sessionA, {
      nodeId: 'node-b', fromSequence: 1, toSequence: 1,
    });
    assert.deepEqual(fetched.map((event) => event.eventId), ['node-b:1']);

    const repairAck = await transportA.sendP2pRepairRange(sessionA, {
      nodeId: 'node-a', fromSequence: 1, toSequence: 1,
    }, [eventA]);
    assert.deepEqual(repairAck.eventIds, ['node-a:1']);
    await transportA.acknowledgeP2pRepairRange(sessionA, {
      workspaceId: sessionA.workspaceId,
      nodeId: 'node-b',
      fromSequence: 1,
      toSequence: 1,
      eventIds: ['node-b:1'],
    });

    assert.equal(await transportB.getRemoteContiguousNodeSequence(sessionB, 'node-a').catch(() => -1), -1);
  } finally {
    await transportA.close();
  }
});

test('Noise RPC plus the replication-session engine repairs already-acknowledged missing event rows', async () => {
  const sessionA = makeSession('a');
  const sessionB = makeSession('b');
  const eventA = makeEvent('node-a', 1);
  const eventB = makeEvent('node-b', 1);
  // Both normal page cursors already claim receipt, while the event rows are
  // deliberately absent on the other peer. Anti-entropy must repair without
  // rewinding or advancing those ordinary cursors.
  const repoA = makeRepository('node-a', [eventA], {
    outbound: { 'node-b': 1 }, inbound: { 'node-b': 1 },
  });
  const repoB = makeRepository('node-b', [eventB], {
    outbound: { 'node-a': 1 }, inbound: { 'node-a': 1 },
  });
  const [channelA, channelB] = createChannelPair();
  const transportA = new P2pNoiseReplicationTransport({
    session: sessionA, repository: repoA, authorizePeer: async () => makeAuthorization(sessionA), channel: channelA,
  });
  const transportB = new P2pNoiseReplicationTransport({
    session: sessionB, repository: repoB, authorizePeer: async () => makeAuthorization(sessionB), channel: channelB,
  });
  assert.equal(await transportA.start(), 'initiator');
  assert.equal(await transportB.start(), 'responder');
  try {
    const report = await replicateP2pSession({
      session: sessionA,
      repository: repoA,
      transport: transportA,
      authorizePeer: async () => makeAuthorization(sessionA),
      pageSize: 10,
      maxPagesPerDirection: 4,
    });
    assert.equal(report.antiEntropyRangesReceived, 1);
    assert.equal(report.antiEntropyEventsReceived, 1);
    assert.equal(report.antiEntropyRangesSent, 1);
    assert.equal(report.antiEntropyEventsSent, 1);
    assert.equal(report.antiEntropyHasMore, false);
    assert.deepEqual(repoA.snapshotEvents().map((event) => event.eventId).sort(), ['node-a:1', 'node-b:1']);
    assert.deepEqual(repoB.snapshotEvents().map((event) => event.eventId).sort(), ['node-a:1', 'node-b:1']);
    assert.equal(await repoA.getP2pPeerCursor(sessionA.workspaceId, 'node-b'), 1);
    assert.equal(await repoB.getP2pPeerCursor(sessionB.workspaceId, 'node-a'), 1);
  } finally {
    await transportA.close();
  }
});

test('Noise replication RPC rejects local database node identity that differs from the authenticated channel', async () => {
  const sessionA = makeSession('a');
  const sessionB = makeSession('b');
  const [channelA, channelB] = createChannelPair();
  const transportA = new P2pNoiseReplicationTransport({
    session: sessionA, repository: makeRepository('wrong-node', []),
    authorizePeer: async () => makeAuthorization(sessionA), channel: channelA,
  });
  const transportB = new P2pNoiseReplicationTransport({
    session: sessionB, repository: makeRepository('node-b', []),
    authorizePeer: async () => makeAuthorization(sessionB), channel: channelB,
  });
  await assert.rejects(
    transportA.start(),
    /database node identity differs/,
  );
  await transportA.close();
});

test('Noise replication responder cannot initiate a competing RPC stream', async () => {
  const sessionA = makeSession('a');
  const sessionB = makeSession('b');
  const [channelA, channelB] = createChannelPair();
  const transportA = new P2pNoiseReplicationTransport({
    session: sessionA, repository: makeRepository('node-a', []),
    authorizePeer: async () => makeAuthorization(sessionA), channel: channelA,
  });
  const transportB = new P2pNoiseReplicationTransport({
    session: sessionB, repository: makeRepository('node-b', []),
    authorizePeer: async () => makeAuthorization(sessionB), channel: channelB,
  });
  assert.equal(await transportA.start(), 'initiator');
  assert.equal(await transportB.start(), 'responder');
  await assert.rejects(
    transportB.getRemoteContiguousNodeSequence(sessionB, 'node-a'),
    /Only the authenticated Noise initiator/,
  );
  await transportA.close();
});
