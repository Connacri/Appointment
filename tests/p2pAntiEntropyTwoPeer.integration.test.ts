import assert from 'node:assert/strict';
import test from 'node:test';
import { createP2pEvent, type P2pEvent } from '../src/services/p2p/protocol';
import { validateP2pRepairRange, type P2pSequenceRange } from '../src/services/p2p/antiEntropy';
import {
  replicateP2pSession,
  type AuthenticatedP2pSession,
  type P2pPeerAuthorization,
  type P2pRepairAck,
  type P2pReplicationRepository,
  type P2pReplicationTransport,
  type P2pRemotePage,
} from '../src/services/p2p/replicationSession';

const workspaceId = 'workspace-two-peer';
const establishmentId = 'hotel-two-peer';

function makeEvent(nodeId: string, sequence: number): P2pEvent {
  return createP2pEvent({
    nodeId,
    workspaceId,
    entity: 'booking',
    entityId: nodeId + '-booking-' + sequence,
    operation: 'upsert',
    payload: { id: nodeId + '-booking-' + sequence, status: 'confirmed' },
    createdAt: '2026-12-01T08:00:00.000Z',
    observedClock: sequence === 1 ? {} : { [nodeId]: sequence - 1 },
  });
}

class MemoryPeerRepository implements P2pReplicationRepository {
  readonly events = new Map<string, P2pEvent>();
  readonly inboundCursors = new Map<string, number>();
  readonly outboundCursors = new Map<string, number>();

  constructor(readonly nodeId: string) {}

  seed(...events: P2pEvent[]): void {
    for (const event of events) this.events.set(event.eventId, event);
  }

  async getP2pOutboundPage(workspaceIdValue: string, peerId: string) {
    const cursor = this.outboundCursors.get(peerId) ?? 0;
    return {
      workspaceId: workspaceIdValue,
      peerId,
      expectedCursor: cursor,
      nextCursor: cursor,
      events: [],
      hasMore: false,
    };
  }

  async acknowledgeP2pOutboundPage(
    _workspaceId: string,
    peerId: string,
    expectedCursor: number,
    nextCursor: number,
  ): Promise<void> {
    if ((this.outboundCursors.get(peerId) ?? 0) !== expectedCursor || nextCursor < expectedCursor) {
      throw new Error('Unexpected outbound cursor in memory peer.');
    }
    this.outboundCursors.set(peerId, nextCursor);
  }

  async getP2pPeerCursor(_workspaceId: string, peerId: string): Promise<number> {
    return this.inboundCursors.get(peerId) ?? 0;
  }

  async applyReceivedP2pBatch(batch: {
    workspaceId: string;
    establishmentId: string;
    peerId: string;
    localMembershipDeviceId: string;
    peerMembershipDeviceId: string;
    membershipEpoch: number;
    localPublicKeyFingerprint: string;
    peerPublicKeyFingerprint: string;
    expectedCursor: number;
    nextCursor: number;
    events: P2pEvent[];
  }) {
    if ((this.inboundCursors.get(batch.peerId) ?? 0) !== batch.expectedCursor) {
      throw new Error('Inbound cursor changed during normal page apply.');
    }
    for (const event of batch.events) this.events.set(event.eventId, event);
    this.inboundCursors.set(batch.peerId, batch.nextCursor);
    return {
      appendedEvents: batch.events.length,
      appliedRecords: batch.events.length,
      conflicts: 0,
      blockedByPendingLocal: 0,
    };
  }

  async isP2pInboundBatchAlreadyApplied(batch: {
    workspaceId: string;
    establishmentId: string;
    peerId: string;
    localMembershipDeviceId: string;
    peerMembershipDeviceId: string;
    membershipEpoch: number;
    localPublicKeyFingerprint: string;
    peerPublicKeyFingerprint: string;
    expectedCursor: number;
    nextCursor: number;
    events: readonly P2pEvent[];
  }): Promise<boolean> {
    return (this.inboundCursors.get(batch.peerId) ?? 0) === batch.nextCursor
      && batch.events.every((event) => this.events.get(event.eventId)?.eventId === event.eventId);
  }

  async getP2pLocalNodeId(): Promise<string> {
    return this.nodeId;
  }

  async getP2pContiguousNodeSequence(_workspaceId: string, nodeId: string): Promise<number> {
    const sequences = [...this.events.values()]
      .filter((event) => event.workspaceId === workspaceId && event.nodeId === nodeId)
      .map((event) => event.sequence)
      .sort((a, b) => a - b);
    let expected = 1;
    for (const sequence of sequences) {
      if (sequence < expected) continue;
      if (sequence !== expected) break;
      expected += 1;
    }
    return expected - 1;
  }

  async getP2pEventsByNodeRange(
    _workspaceId: string,
    nodeId: string,
    fromSequence: number,
    toSequence: number,
  ): Promise<P2pEvent[]> {
    const events = [...this.events.values()]
      .filter((event) => event.nodeId === nodeId
        && event.sequence >= fromSequence && event.sequence <= toSequence)
      .sort((a, b) => a.sequence - b.sequence);
    const range = { nodeId, fromSequence, toSequence };
    validateP2pRepairRange(range, workspaceId, events);
    return events;
  }

  async applyReceivedP2pRepairRange(batch: {
    workspaceId: string;
    establishmentId: string;
    peerId: string;
    localMembershipDeviceId: string;
    peerMembershipDeviceId: string;
    membershipEpoch: number;
    localPublicKeyFingerprint: string;
    peerPublicKeyFingerprint: string;
    range: P2pSequenceRange;
    events: P2pEvent[];
  }) {
    validateP2pRepairRange(batch.range, batch.workspaceId, batch.events);
    if (batch.range.nodeId !== batch.peerId) throw new Error('Repair origin does not match peer.');
    const cursorBefore = this.inboundCursors.get(batch.peerId) ?? 0;
    for (const event of batch.events) {
      const existing = this.events.get(event.eventId);
      if (existing && JSON.stringify(existing) !== JSON.stringify(event)) {
        throw new Error('Event ID equivocation during repair.');
      }
      this.events.set(event.eventId, event);
    }
    if ((this.inboundCursors.get(batch.peerId) ?? 0) !== cursorBefore) {
      throw new Error('Repair must not advance the normal inbound cursor.');
    }
    return {
      appendedEvents: batch.events.length,
      appliedRecords: batch.events.length,
      conflicts: 0,
      blockedByPendingLocal: 0,
    };
  }
}

function session(
  localNodeId: string,
  peerNodeId: string,
  localDeviceId: string,
  peerDeviceId: string,
  localFingerprint: string,
  peerFingerprint: string,
): AuthenticatedP2pSession {
  return {
    sessionId: 'authenticated-' + localNodeId + '-' + peerNodeId,
    peerId: peerNodeId,
    localMembershipDeviceId: localDeviceId,
    peerMembershipDeviceId: peerDeviceId,
    workspaceId,
    establishmentId,
    protocolVersion: 1,
    membershipEpoch: 1,
    localPublicKeyFingerprint: localFingerprint,
    publicKeyFingerprint: peerFingerprint,
    channelTranscriptHash: 'c'.repeat(64),
  };
}

function authorization(current: AuthenticatedP2pSession): P2pPeerAuthorization {
  return {
    localDeviceId: current.localMembershipDeviceId,
    localPublicKeyFingerprint: current.localPublicKeyFingerprint,
    localAuthorization: 'active',
    deviceId: current.peerMembershipDeviceId,
    workspaceId: current.workspaceId,
    establishmentId: current.establishmentId,
    membershipEpoch: current.membershipEpoch,
    publicKeyFingerprint: current.publicKeyFingerprint,
    authorization: 'active',
  };
}

function connectedTransport(
  local: MemoryPeerRepository,
  remote: MemoryPeerRepository,
  current: AuthenticatedP2pSession,
): P2pReplicationTransport {
  const remoteSession = {
    localMembershipDeviceId: current.peerMembershipDeviceId,
    peerMembershipDeviceId: current.localMembershipDeviceId,
    localPublicKeyFingerprint: current.publicKeyFingerprint,
    publicKeyFingerprint: current.localPublicKeyFingerprint,
  };

  return {
    verifyAuthenticatedChannel: async (active) => ({
      sessionId: active.sessionId,
      peerId: active.peerId,
      localMembershipDeviceId: active.localMembershipDeviceId,
      peerMembershipDeviceId: active.peerMembershipDeviceId,
      workspaceId: active.workspaceId,
      establishmentId: active.establishmentId,
      protocolVersion: active.protocolVersion,
      membershipEpoch: active.membershipEpoch,
      localPublicKeyFingerprint: active.localPublicKeyFingerprint,
      peerPublicKeyFingerprint: active.publicKeyFingerprint,
      transcriptHash: active.channelTranscriptHash,
    }),
    sendEvents: async (_active, page) => {
      await remote.applyReceivedP2pBatch({
        workspaceId,
        establishmentId,
        peerId: local.nodeId,
        localMembershipDeviceId: remoteSession.localMembershipDeviceId,
        peerMembershipDeviceId: remoteSession.peerMembershipDeviceId,
        membershipEpoch: current.membershipEpoch,
        localPublicKeyFingerprint: remoteSession.localPublicKeyFingerprint,
        peerPublicKeyFingerprint: remoteSession.publicKeyFingerprint,
        expectedCursor: page.expectedCursor,
        nextCursor: page.nextCursor,
        events: [...page.events],
      });
      return {
        workspaceId,
        peerId: current.peerId,
        expectedCursor: page.expectedCursor,
        nextCursor: page.nextCursor,
      };
    },
    receiveEvents: async (_active, afterCursor, limit): Promise<P2pRemotePage> => {
      const page = await remote.getP2pOutboundPage(workspaceId, local.nodeId, limit);
      return {
        ...page,
        peerId: current.peerId,
        expectedCursor: afterCursor,
        nextCursor: afterCursor,
        events: [],
        hasMore: false,
      };
    },
    acknowledgeEvents: async (_active, ack) => {
      await remote.acknowledgeP2pOutboundPage(
        workspaceId,
        local.nodeId,
        ack.expectedCursor,
        ack.nextCursor,
      );
    },
    getRemoteContiguousNodeSequence: async (_active, originNodeId) =>
      remote.getP2pContiguousNodeSequence(workspaceId, originNodeId),
    fetchP2pRepairRange: async (_active, range) =>
      remote.getP2pEventsByNodeRange(
        workspaceId,
        range.nodeId,
        range.fromSequence,
        range.toSequence,
      ),
    sendP2pRepairRange: async (_active, range, events): Promise<P2pRepairAck> => {
      await remote.applyReceivedP2pRepairRange({
        workspaceId,
        establishmentId,
        peerId: local.nodeId,
        localMembershipDeviceId: remoteSession.localMembershipDeviceId,
        peerMembershipDeviceId: remoteSession.peerMembershipDeviceId,
        membershipEpoch: current.membershipEpoch,
        localPublicKeyFingerprint: remoteSession.localPublicKeyFingerprint,
        peerPublicKeyFingerprint: remoteSession.publicKeyFingerprint,
        range,
        events: [...events],
      });
      return {
        workspaceId,
        ...range,
        eventIds: events.map((event) => event.eventId),
      };
    },
    acknowledgeP2pRepairRange: async () => undefined,
  };
}

test('two authenticated peers converge both origin prefixes through bounded anti-entropy repair', async () => {
  const nodeA = 'node-a';
  const nodeB = 'node-b';
  const deviceA = 'device-a';
  const deviceB = 'device-b';
  const fingerprintA = 'a'.repeat(64);
  const fingerprintB = 'b'.repeat(64);

  const a = new MemoryPeerRepository(nodeA);
  const b = new MemoryPeerRepository(nodeB);

  const a1 = makeEvent(nodeA, 1);
  const a2 = makeEvent(nodeA, 2);
  const b1 = makeEvent(nodeB, 1);
  const b2 = makeEvent(nodeB, 2);
  const b3 = makeEvent(nodeB, 3);

  // Simulate previously acknowledged transport pages whose event rows were
  // subsequently lost from one replica. The normal page cursors already sit
  // beyond those pages, so only anti-entropy can restore the missing envelopes.
  a.seed(a1, a2, b1);
  b.seed(a1, b1, b2, b3);
  a.inboundCursors.set(nodeB, 3);
  b.inboundCursors.set(nodeA, 2);
  a.outboundCursors.set(nodeB, 2);
  b.outboundCursors.set(nodeA, 3);

  const sessionA = session(nodeA, nodeB, deviceA, deviceB, fingerprintA, fingerprintB);
  const reportA = await replicateP2pSession({
    session: sessionA,
    repository: a,
    transport: connectedTransport(a, b, sessionA),
    authorizePeer: async (current) => authorization(current),
  });

  assert.equal(reportA.antiEntropyRangesReceived, 1);
  assert.equal(reportA.antiEntropyEventsReceived, 2);
  assert.equal(reportA.antiEntropyRangesSent, 1);
  assert.equal(reportA.antiEntropyEventsSent, 1);

  const allA = [...a.events.values()].map((event) => event.eventId).sort();
  const allB = [...b.events.values()].map((event) => event.eventId).sort();
  assert.deepEqual(allA, allB);
  assert.deepEqual(allA, ['node-a:1', 'node-a:2', 'node-b:1', 'node-b:2', 'node-b:3']);
  assert.equal(await a.getP2pPeerCursor(workspaceId, nodeB), 3);
  assert.equal(await b.getP2pPeerCursor(workspaceId, nodeA), 2);

  // A second session is idempotent: equal contiguous prefixes produce no repair.
  const sessionB = session(nodeB, nodeA, deviceB, deviceA, fingerprintB, fingerprintA);
  const reportB = await replicateP2pSession({
    session: sessionB,
    repository: b,
    transport: connectedTransport(b, a, sessionB),
    authorizePeer: async (current) => authorization(current),
  });
  assert.equal(reportB.antiEntropyRangesReceived, 0);
  assert.equal(reportB.antiEntropyRangesSent, 0);
  assert.deepEqual(
    [...a.events.values()].map((event) => event.eventId).sort(),
    [...b.events.values()].map((event) => event.eventId).sort(),
  );
});
