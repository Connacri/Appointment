import assert from 'node:assert/strict';
import test from 'node:test';
import { createP2pEvent, type P2pEvent } from '../src/services/p2p/protocol';
import {
  replicateP2pSession,
  type AuthenticatedP2pSession,
  type P2pPeerAuthorization,
  type P2pReplicationRepository,
  type P2pReplicationTransport,
  type P2pRemotePage,
} from '../src/services/p2p/replicationSession';

const session: AuthenticatedP2pSession = {
  sessionId: 'tls-session-1',
  peerId: 'peer-a',
  localMembershipDeviceId: 'device-local',
  peerMembershipDeviceId: 'device-peer',
  workspaceId: 'workspace-a',
  establishmentId: 'hotel-a',
  protocolVersion: 1,
  membershipEpoch: 4,
  localPublicKeyFingerprint: 'c'.repeat(64),
  publicKeyFingerprint: 'a'.repeat(64),
  channelTranscriptHash: 'b'.repeat(64),
};

const authorization: P2pPeerAuthorization = {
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

function event(sequence = 1): P2pEvent {
  return createP2pEvent({
    nodeId: session.peerId,
    workspaceId: session.workspaceId,
    entity: 'booking',
    entityId: `booking-${sequence}`,
    operation: 'upsert',
    payload: { id: `booking-${sequence}`, guestName: 'Guest' },
    createdAt: '2026-11-30T10:00:00.000Z',
    observedClock: sequence === 1 ? {} : { [session.peerId]: sequence - 1 },
  });
}

function emptyPage(afterCursor: number): P2pRemotePage {
  return {
    workspaceId: session.workspaceId,
    peerId: session.peerId,
    expectedCursor: afterCursor,
    nextCursor: afterCursor,
    events: [],
    hasMore: false,
  };
}

function repository(overrides: Partial<P2pReplicationRepository> = {}): P2pReplicationRepository {
  return {
    getP2pOutboundPage: async (workspaceId, peerId) => ({
      workspaceId, peerId, expectedCursor: 0, nextCursor: 0, events: [], hasMore: false,
    }),
    acknowledgeP2pOutboundPage: async () => undefined,
    getP2pPeerCursor: async () => 0,
    applyReceivedP2pBatch: async () => ({
      appendedEvents: 0, appliedRecords: 0, conflicts: 0, blockedByPendingLocal: 0,
    }),
    isP2pInboundBatchAlreadyApplied: async () => false,
    getP2pLocalNodeId: async () => 'local-node',
    getP2pContiguousNodeSequence: async () => 0,
    getP2pEventsByNodeRange: async () => [],
    applyReceivedP2pRepairRange: async () => ({
      appendedEvents: 0, appliedRecords: 0, conflicts: 0, blockedByPendingLocal: 0,
    }),
    ...overrides,
  };
}

function transport(overrides: Partial<P2pReplicationTransport> = {}): P2pReplicationTransport {
  return {
    verifyAuthenticatedChannel: async (currentSession) => ({
      sessionId: currentSession.sessionId,
      peerId: currentSession.peerId,
      localMembershipDeviceId: currentSession.localMembershipDeviceId,
      peerMembershipDeviceId: currentSession.peerMembershipDeviceId,
      workspaceId: currentSession.workspaceId,
      establishmentId: currentSession.establishmentId,
      protocolVersion: currentSession.protocolVersion,
      membershipEpoch: currentSession.membershipEpoch,
      localPublicKeyFingerprint: currentSession.localPublicKeyFingerprint,
      peerPublicKeyFingerprint: currentSession.publicKeyFingerprint,
      transcriptHash: 'b'.repeat(64),
    }),
    sendEvents: async (currentSession, page) => ({
      workspaceId: currentSession.workspaceId,
      peerId: currentSession.peerId,
      expectedCursor: page.expectedCursor,
      nextCursor: page.nextCursor,
    }),
    receiveEvents: async (_session, afterCursor) => emptyPage(afterCursor),
    acknowledgeEvents: async () => undefined,
    getRemoteContiguousNodeSequence: async () => 0,
    fetchP2pRepairRange: async () => [],
    sendP2pRepairRange: async (currentSession, range, events) => ({
      workspaceId: currentSession.workspaceId,
      ...range,
      eventIds: events.map((item) => item.eventId),
    }),
    acknowledgeP2pRepairRange: async () => undefined,
    ...overrides,
  };
}

const authorizePeer = async (): Promise<P2pPeerAuthorization> => authorization;


test('rejects a channel whose cryptographic binding differs from the session before touching storage', async () => {
  let storageTouched = false;
  const repo = repository({
    getP2pOutboundPage: async () => {
      storageTouched = true;
      return { workspaceId: session.workspaceId, peerId: session.peerId,
        expectedCursor: 0, nextCursor: 0, events: [], hasMore: false };
    },
  });
  const wire = transport({
    verifyAuthenticatedChannel: async (currentSession) => ({
      sessionId: currentSession.sessionId,
      peerId: currentSession.peerId,
      localMembershipDeviceId: currentSession.localMembershipDeviceId,
      peerMembershipDeviceId: currentSession.peerMembershipDeviceId,
      workspaceId: currentSession.workspaceId,
      establishmentId: currentSession.establishmentId,
      protocolVersion: currentSession.protocolVersion,
      membershipEpoch: currentSession.membershipEpoch,
      localPublicKeyFingerprint: currentSession.localPublicKeyFingerprint,
      peerPublicKeyFingerprint: 'f'.repeat(64),
      transcriptHash: 'b'.repeat(64),
    }),
  });
  await assert.rejects(replicateP2pSession({
    session, repository: repo, transport: wire, authorizePeer,
  }), /live channel binding/);
  assert.equal(storageTouched, false);
});

test('rejects a live channel with a different TLS transcript than the issued session', async () => {
  const wire = transport({
    verifyAuthenticatedChannel: async (currentSession) => ({
      sessionId: currentSession.sessionId,
      peerId: currentSession.peerId,
      localMembershipDeviceId: currentSession.localMembershipDeviceId,
      peerMembershipDeviceId: currentSession.peerMembershipDeviceId,
      workspaceId: currentSession.workspaceId,
      establishmentId: currentSession.establishmentId,
      protocolVersion: currentSession.protocolVersion,
      membershipEpoch: currentSession.membershipEpoch,
      localPublicKeyFingerprint: currentSession.localPublicKeyFingerprint,
      peerPublicKeyFingerprint: currentSession.publicKeyFingerprint,
      transcriptHash: 'd'.repeat(64),
    }),
  });
  await assert.rejects(replicateP2pSession({
    session, repository: repository(), transport: wire, authorizePeer,
  }), /live channel binding/);
});

test('revalidates the live cryptographic channel before every replication page', async () => {
  let bindingChecks = 0;
  const wire = transport({
    verifyAuthenticatedChannel: async (currentSession) => {
      bindingChecks += 1;
      return {
        sessionId: currentSession.sessionId,
        peerId: currentSession.peerId,
        localMembershipDeviceId: currentSession.localMembershipDeviceId,
        peerMembershipDeviceId: currentSession.peerMembershipDeviceId,
        workspaceId: currentSession.workspaceId,
        establishmentId: currentSession.establishmentId,
        protocolVersion: currentSession.protocolVersion,
        membershipEpoch: currentSession.membershipEpoch,
        localPublicKeyFingerprint: currentSession.localPublicKeyFingerprint,
        peerPublicKeyFingerprint: currentSession.publicKeyFingerprint,
        transcriptHash: 'b'.repeat(64),
      };
    },
  });
  await replicateP2pSession({
    session, repository: repository(), transport: wire, authorizePeer,
  });
  assert.equal(bindingChecks, 9);
});

test('rejects a revoked or mismatched peer before touching replication storage', async () => {
  let storageTouched = false;
  const repo = repository({
    getP2pOutboundPage: async () => {
      storageTouched = true;
      throw new Error('should not read the queue');
    },
  });
  await assert.rejects(replicateP2pSession({
    session,
    repository: repo,
    transport: transport(),
    authorizePeer: async () => ({ ...authorization, authorization: 'revoked' }),
  }), /not authorized/);
  assert.equal(storageTouched, false);
});

test('requires membership authorization to match the authenticated channel identity and epoch', async () => {
  await assert.rejects(replicateP2pSession({
    session,
    repository: repository(),
    transport: transport(),
    authorizePeer: async () => ({ ...authorization, membershipEpoch: 3 }),
  }), /not authorized/);
});

test('requires the live local signing key to match the local signed-membership key', async () => {
  await assert.rejects(replicateP2pSession({
    session,
    repository: repository(),
    transport: transport(),
    authorizePeer: async () => ({
      ...authorization,
      localPublicKeyFingerprint: 'd'.repeat(64),
    }),
  }), /not authorized/);
  await assert.rejects(replicateP2pSession({
    session,
    repository: repository(),
    transport: transport({
      verifyAuthenticatedChannel: async (currentSession) => ({
        sessionId: currentSession.sessionId,
        peerId: currentSession.peerId,
        localMembershipDeviceId: currentSession.localMembershipDeviceId,
        peerMembershipDeviceId: currentSession.peerMembershipDeviceId,
        workspaceId: currentSession.workspaceId,
        establishmentId: currentSession.establishmentId,
        protocolVersion: currentSession.protocolVersion,
        membershipEpoch: currentSession.membershipEpoch,
        localPublicKeyFingerprint: 'd'.repeat(64),
        peerPublicKeyFingerprint: currentSession.publicKeyFingerprint,
        transcriptHash: 'b'.repeat(64),
      }),
    }),
    authorizePeer,
  }), /live channel binding/);
});

test('requires explicit local and peer membership identities to match the signed ledger', async () => {
  await assert.rejects(replicateP2pSession({
    session,
    repository: repository(),
    transport: transport(),
    authorizePeer: async () => ({ ...authorization, localDeviceId: 'another-local-device' }),
  }), /not authorized/);
  await assert.rejects(replicateP2pSession({
    session,
    repository: repository(),
    transport: transport(),
    authorizePeer: async () => ({ ...authorization, deviceId: 'another-peer-device' }),
  }), /not authorized/);
});

test('does not persist an outbound ACK unless it exactly matches the offered page', async () => {
  let ackPersisted = false;
  const repo = repository({
    getP2pOutboundPage: async () => ({
      workspaceId: session.workspaceId,
      peerId: session.peerId,
      expectedCursor: 0,
      nextCursor: 7,
      events: [event()],
      hasMore: false,
    }),
    acknowledgeP2pOutboundPage: async () => { ackPersisted = true; },
  });
  await assert.rejects(replicateP2pSession({
    session,
    repository: repo,
    transport: transport({
      sendEvents: async () => ({
        workspaceId: session.workspaceId,
        peerId: session.peerId,
        expectedCursor: 0,
        nextCursor: 8,
      }),
    }),
    authorizePeer,
  }), /does not match/);
  assert.equal(ackPersisted, false);
});

test('commits an inbound page before acknowledging it to the peer', async () => {
  const order: string[] = [];
  const inbound = event();
  const repo = repository({
    applyReceivedP2pBatch: async (batch) => {
      assert.equal(batch.localMembershipDeviceId, session.localMembershipDeviceId);
      assert.equal(batch.peerMembershipDeviceId, session.peerMembershipDeviceId);
      assert.equal(batch.expectedCursor, 0);
      assert.equal(batch.nextCursor, 1);
      assert.deepEqual(batch.events, [inbound]);
      order.push('durable-commit');
      return { appendedEvents: 1, appliedRecords: 1, conflicts: 1, blockedByPendingLocal: 0 };
    },
  });
  const wire = transport({
    receiveEvents: async (_session, afterCursor) => afterCursor === 0
      ? {
        workspaceId: session.workspaceId,
        peerId: session.peerId,
        expectedCursor: 0,
        nextCursor: 1,
        events: [inbound],
        hasMore: false,
      }
      : emptyPage(afterCursor),
    acknowledgeEvents: async () => { order.push('ack'); },
  });

  const report = await replicateP2pSession({
    session, repository: repo, transport: wire, authorizePeer,
  });
  assert.deepEqual(order, ['durable-commit', 'ack']);
  assert.equal(report.inboundEvents, 1);
  assert.equal(report.conflicts, 1);
});

test('re-ACKs an exact previously committed page after the prior ACK was lost', async () => {
  const replay = event();
  let applied = false;
  let ackCount = 0;
  const repo = repository({
    getP2pPeerCursor: async () => 1,
    isP2pInboundBatchAlreadyApplied: async (batch) => {
      assert.equal(batch.localPublicKeyFingerprint, session.localPublicKeyFingerprint);
      assert.equal(batch.peerPublicKeyFingerprint, session.publicKeyFingerprint);
      assert.equal(batch.expectedCursor, 0);
      assert.equal(batch.nextCursor, 1);
      assert.deepEqual(batch.events, [replay]);
      return true;
    },
    applyReceivedP2pBatch: async () => {
      applied = true;
      throw new Error('already committed page must not be applied twice');
    },
  });
  const wire = transport({
    receiveEvents: async () => ({
      workspaceId: session.workspaceId,
      peerId: session.peerId,
      expectedCursor: 0,
      nextCursor: 1,
      events: [replay],
      hasMore: false,
    }),
    acknowledgeEvents: async () => { ackCount += 1; },
  });

  const report = await replicateP2pSession({
    session, repository: repo, transport: wire, authorizePeer,
  });
  assert.equal(applied, false);
  assert.equal(ackCount, 1);
  assert.equal(report.duplicateInboundPagesAcknowledged, 1);
  assert.equal(report.inboundEvents, 0);
});

test('refuses to ACK a stale replay whose exact event bytes are not committed', async () => {
  let ackCount = 0;
  const repo = repository({
    getP2pPeerCursor: async () => 1,
    isP2pInboundBatchAlreadyApplied: async () => false,
  });
  const wire = transport({
    receiveEvents: async () => ({
      workspaceId: session.workspaceId,
      peerId: session.peerId,
      expectedCursor: 0,
      nextCursor: 1,
      events: [event()],
      hasMore: false,
    }),
    acknowledgeEvents: async () => { ackCount += 1; },
  });
  await assert.rejects(replicateP2pSession({
    session, repository: repo, transport: wire, authorizePeer,
  }), /does not match the exact inbound page/);
  assert.equal(ackCount, 0);
});

test('does not ACK if the inbound durable transaction fails', async () => {
  let ackCount = 0;
  const repo = repository({
    applyReceivedP2pBatch: async () => { throw new Error('disk full'); },
  });
  const wire = transport({
    receiveEvents: async () => ({
      workspaceId: session.workspaceId,
      peerId: session.peerId,
      expectedCursor: 0,
      nextCursor: 1,
      events: [event()],
      hasMore: false,
    }),
    acknowledgeEvents: async () => { ackCount += 1; },
  });
  await assert.rejects(replicateP2pSession({
    session, repository: repo, transport: wire, authorizePeer,
  }), /disk full/);
  assert.equal(ackCount, 0);
});

test('rejects pages that claim another workspace or peer identity', async () => {
  const wire = transport({
    receiveEvents: async () => ({
      workspaceId: 'other-workspace',
      peerId: session.peerId,
      expectedCursor: 0,
      nextCursor: 1,
      events: [event()],
      hasMore: false,
    }),
  });
  await assert.rejects(replicateP2pSession({
    session, repository: repository(), transport: wire, authorizePeer,
  }), /invalid page scope/);
});


test('revalidates membership before every outbound and inbound page', async () => {
  let authorizationCalls = 0;
  let inboundRequested = false;
  const repo = repository({
    getP2pOutboundPage: async () => ({
      workspaceId: session.workspaceId,
      peerId: session.peerId,
      expectedCursor: 0,
      nextCursor: 1,
      events: [event()],
      hasMore: false,
    }),
  });
  const wire = transport({
    receiveEvents: async (_session, afterCursor) => {
      inboundRequested = true;
      return emptyPage(afterCursor);
    },
  });
  await replicateP2pSession({
    session,
    repository: repo,
    transport: wire,
    authorizePeer: async () => {
      authorizationCalls += 1;
      return authorization;
    },
  });
  assert.equal(authorizationCalls, 10);
  assert.equal(inboundRequested, true);
});


test('does not persist an outbound ACK when membership is revoked while send is in flight', async () => {
  let authorizationCalls = 0;
  let ackPersisted = false;
  const repo = repository({
    getP2pOutboundPage: async () => ({
      workspaceId: session.workspaceId, peerId: session.peerId,
      expectedCursor: 0, nextCursor: 1, events: [event()], hasMore: false,
    }),
    acknowledgeP2pOutboundPage: async () => { ackPersisted = true; },
  });
  await assert.rejects(replicateP2pSession({
    session,
    repository: repo,
    transport: transport(),
    authorizePeer: async () => {
      authorizationCalls += 1;
      return authorizationCalls === 3
        ? { ...authorization, authorization: 'revoked' }
        : authorization;
    },
  }), /not authorized/);
  assert.equal(ackPersisted, false);
});

test('does not apply or ACK an inbound page when membership is revoked during receive', async () => {
  let authorizationCalls = 0;
  let applied = false;
  let ackCount = 0;
  const repo = repository({
    applyReceivedP2pBatch: async () => {
      applied = true;
      return { appendedEvents: 1, appliedRecords: 1, conflicts: 0, blockedByPendingLocal: 0 };
    },
  });
  const wire = transport({
    receiveEvents: async () => ({
      workspaceId: session.workspaceId, peerId: session.peerId,
      expectedCursor: 0, nextCursor: 1, events: [event()], hasMore: false,
    }),
    acknowledgeEvents: async () => { ackCount += 1; },
  });
  await assert.rejects(replicateP2pSession({
    session,
    repository: repo,
    transport: wire,
    authorizePeer: async () => {
      authorizationCalls += 1;
      return authorizationCalls === 4
        ? { ...authorization, authorization: 'revoked' }
        : authorization;
    },
  }), /not authorized/);
  assert.equal(applied, false);
  assert.equal(ackCount, 0);
});

test('stops before receiving a page when membership is revoked mid-session', async () => {
  let authorizationCalls = 0;
  let inboundRequested = false;
  const repo = repository();
  const wire = transport({
    receiveEvents: async (_session, afterCursor) => {
      inboundRequested = true;
      return emptyPage(afterCursor);
    },
  });
  await assert.rejects(replicateP2pSession({
    session,
    repository: repo,
    transport: wire,
    authorizePeer: async () => {
      authorizationCalls += 1;
      return authorizationCalls >= 3
        ? { ...authorization, authorization: 'revoked' }
        : authorization;
    },
  }), /not authorized/);
  assert.equal(authorizationCalls, 3);
  assert.equal(inboundRequested, false);
});

test('repairs missing remote-origin ranges after local durable apply and before repair ACK', async () => {
  const order: string[] = [];
  const repaired = [event(3), event(4)];
  let receivedBatch: Record<string, unknown> | undefined;
  const repo = repository({
    getP2pContiguousNodeSequence: async (_workspaceId, nodeId) => nodeId === session.peerId ? 2 : 0,
    applyReceivedP2pRepairRange: async (batch) => {
      receivedBatch = batch as unknown as Record<string, unknown>;
      order.push('repair-commit');
      return { appendedEvents: 2, appliedRecords: 2, conflicts: 0, blockedByPendingLocal: 0 };
    },
  });
  const wire = transport({
    getRemoteContiguousNodeSequence: async (_session, nodeId) => nodeId === session.peerId ? 4 : 0,
    fetchP2pRepairRange: async (_session, range) => {
      assert.deepEqual(range, { nodeId: session.peerId, fromSequence: 3, toSequence: 4 });
      return repaired;
    },
    acknowledgeP2pRepairRange: async (_session, ack) => {
      assert.deepEqual(ack.eventIds, repaired.map((item) => item.eventId));
      order.push('repair-ack');
    },
  });

  const report = await replicateP2pSession({
    session, repository: repo, transport: wire, authorizePeer,
  });
  assert.deepEqual(order, ['repair-commit', 'repair-ack']);
  assert.equal(receivedBatch?.peerMembershipDeviceId, session.peerMembershipDeviceId);
  assert.deepEqual(receivedBatch?.range, { nodeId: session.peerId, fromSequence: 3, toSequence: 4 });
  assert.equal(report.antiEntropyRangesReceived, 1);
  assert.equal(report.antiEntropyEventsReceived, 2);
});

test('sends exact locally-authored missing ranges and requires a matching durable remote ACK', async () => {
  const sent: P2pEvent[][] = [];
  const localEvents = [2, 3].map((sequence) => createP2pEvent({
    nodeId: 'local-node',
    workspaceId: session.workspaceId,
    entity: 'booking',
    entityId: 'local-booking-' + sequence,
    operation: 'upsert',
    payload: { id: 'local-booking-' + sequence },
    createdAt: '2026-11-30T10:00:00.000Z',
    observedClock: sequence === 2 ? { 'local-node': 1 } : { 'local-node': 2 },
  }));
  const repo = repository({
    getP2pContiguousNodeSequence: async (_workspaceId, nodeId) => nodeId === 'local-node' ? 3 : 0,
    getP2pEventsByNodeRange: async (_workspaceId, nodeId, from, to) => {
      assert.equal(nodeId, 'local-node');
      assert.equal(from, 2);
      assert.equal(to, 3);
      return localEvents;
    },
  });
  const wire = transport({
    getRemoteContiguousNodeSequence: async (_session, nodeId) => nodeId === 'local-node' ? 1 : 0,
    sendP2pRepairRange: async (currentSession, range, events) => {
      sent.push([...events]);
      return {
        workspaceId: currentSession.workspaceId,
        ...range,
        eventIds: events.map((item) => item.eventId),
      };
    },
  });

  const report = await replicateP2pSession({
    session, repository: repo, transport: wire, authorizePeer,
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].map((item) => item.sequence), [2, 3]);
  assert.equal(report.antiEntropyRangesSent, 1);
  assert.equal(report.antiEntropyEventsSent, 2);
});

test('rejects an invalid remote repair range before applying or acknowledging it', async () => {
  let applied = false;
  let acked = false;
  const repo = repository({
    getP2pContiguousNodeSequence: async (_workspaceId, nodeId) => nodeId === session.peerId ? 1 : 0,
    applyReceivedP2pRepairRange: async () => {
      applied = true;
      return { appendedEvents: 1, appliedRecords: 1, conflicts: 0, blockedByPendingLocal: 0 };
    },
  });
  const wire = transport({
    getRemoteContiguousNodeSequence: async (_session, nodeId) => nodeId === session.peerId ? 2 : 0,
    fetchP2pRepairRange: async () => [event(3)],
    acknowledgeP2pRepairRange: async () => { acked = true; },
  });
  await assert.rejects(replicateP2pSession({
    session, repository: repo, transport: wire, authorizePeer,
  }), /does not match its bounded requested range/);
  assert.equal(applied, false);
  assert.equal(acked, false);
});

test('does not apply a fetched repair range if membership is revoked during range transfer', async () => {
  let authorizationCalls = 0;
  let applied = false;
  const repo = repository({
    getP2pContiguousNodeSequence: async (_workspaceId, nodeId) => nodeId === session.peerId ? 1 : 0,
    applyReceivedP2pRepairRange: async () => {
      applied = true;
      return { appendedEvents: 1, appliedRecords: 1, conflicts: 0, blockedByPendingLocal: 0 };
    },
  });
  const wire = transport({
    getRemoteContiguousNodeSequence: async (_session, nodeId) => nodeId === session.peerId ? 2 : 0,
    fetchP2pRepairRange: async () => [event(2)],
  });
  await assert.rejects(replicateP2pSession({
    session,
    repository: repo,
    transport: wire,
    authorizePeer: async () => {
      authorizationCalls += 1;
      return authorizationCalls >= 9
        ? { ...authorization, authorization: 'revoked' }
        : authorization;
    },
  }), /not authorized/);
  assert.equal(applied, false);
});

test('passes the authenticated membership epoch and key fingerprint into the atomic inbound commit', async () => {
  const inbound = event();
  let received: Record<string, unknown> | undefined;
  const repo = repository({
    applyReceivedP2pBatch: async (batch) => {
      received = batch as unknown as Record<string, unknown>;
      return { appendedEvents: 1, appliedRecords: 1, conflicts: 0, blockedByPendingLocal: 0 };
    },
  });
  const wire = transport({
    receiveEvents: async (_session, afterCursor) => afterCursor === 0
      ? {
        workspaceId: session.workspaceId,
        peerId: session.peerId,
        expectedCursor: 0,
        nextCursor: 1,
        events: [inbound],
        hasMore: false,
      }
      : emptyPage(afterCursor),
  });
  await replicateP2pSession({
    session, repository: repo, transport: wire, authorizePeer,
  });
  assert.equal(received?.establishmentId, session.establishmentId);
  assert.equal(received?.localMembershipDeviceId, session.localMembershipDeviceId);
  assert.equal(received?.peerMembershipDeviceId, session.peerMembershipDeviceId);
  assert.equal(received?.membershipEpoch, session.membershipEpoch);
  assert.equal(received?.localPublicKeyFingerprint, session.localPublicKeyFingerprint);
  assert.equal(received?.peerPublicKeyFingerprint, session.publicKeyFingerprint);
});
