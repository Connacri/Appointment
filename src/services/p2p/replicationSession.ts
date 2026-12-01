import {
  planP2pMissingRanges,
  validateP2pRepairRange,
  type P2pSequenceRange,
} from './antiEntropy';
import {
  validateP2pCursorAdvance,
  validateP2pEvent,
  type P2pEvent,
} from './protocol';

/**
 * A session is issued by a platform transport only after mutual cryptographic
 * authentication. Its fields are claims; authorizePeer must verify them against
 * the signed membership ledger before any page is exchanged.
 */
export interface AuthenticatedP2pSession {
  sessionId: string;
  peerId: string;
  localMembershipDeviceId: string;
  peerMembershipDeviceId: string;
  workspaceId: string;
  establishmentId: string;
  protocolVersion: 1;
  membershipEpoch: number;
  localPublicKeyFingerprint: string;
  publicKeyFingerprint: string;
  channelTranscriptHash: string;
}

export interface P2pPeerAuthorization {
  localDeviceId: string;
  localPublicKeyFingerprint: string;
  localAuthorization: 'active' | 'revoked';
  deviceId: string;
  workspaceId: string;
  establishmentId: string;
  membershipEpoch: number;
  publicKeyFingerprint: string;
  authorization: 'active' | 'revoked';
}

export interface P2pReplicationAck {
  workspaceId: string;
  peerId: string;
  expectedCursor: number;
  nextCursor: number;
}

export interface P2pRemotePage extends P2pReplicationAck {
  events: readonly P2pEvent[];
  hasMore: boolean;
}

export interface P2pRepairAck extends P2pSequenceRange {
  workspaceId: string;
  eventIds: readonly string[];
}

export interface P2pAuthenticatedChannelBinding {
  sessionId: string;
  peerId: string;
  localMembershipDeviceId: string;
  peerMembershipDeviceId: string;
  workspaceId: string;
  establishmentId: string;
  protocolVersion: 1;
  membershipEpoch: number;
  localPublicKeyFingerprint: string;
  peerPublicKeyFingerprint: string;
  transcriptHash: string;
}

export interface P2pReplicationTransport {
  /**
   * Must inspect the live native channel, not trust caller-supplied session
   * metadata. The result must be derived from the completed authenticated
   * handshake and bound to the peer signing identity.
   */
  verifyAuthenticatedChannel(
    session: AuthenticatedP2pSession,
  ): Promise<P2pAuthenticatedChannelBinding>;
  /** Resolve only after the remote has durably committed this exact page. */
  sendEvents(session: AuthenticatedP2pSession, page: P2pRemotePage): Promise<P2pReplicationAck>;
  /** Fetch the remote's next page after the caller's durable inbound cursor. */
  receiveEvents(
    session: AuthenticatedP2pSession,
    afterCursor: number,
    limit: number,
  ): Promise<P2pRemotePage>;
  /** Acknowledge an inbound page only after local durable commit. */
  acknowledgeEvents(session: AuthenticatedP2pSession, ack: P2pReplicationAck): Promise<void>;
  /** Read the remote's contiguous stored-event prefix for an origin node. */
  getRemoteContiguousNodeSequence(
    session: AuthenticatedP2pSession,
    originNodeId: string,
  ): Promise<number>;
  /** Fetch one exact, bounded range from the authenticated remote. */
  fetchP2pRepairRange(
    session: AuthenticatedP2pSession,
    range: P2pSequenceRange,
  ): Promise<readonly P2pEvent[]>;
  /** Resolve only after the remote has durably applied the exact repair range. */
  sendP2pRepairRange(
    session: AuthenticatedP2pSession,
    range: P2pSequenceRange,
    events: readonly P2pEvent[],
  ): Promise<P2pRepairAck>;
  /** ACK a received repair only after its local transaction has committed. */
  acknowledgeP2pRepairRange(
    session: AuthenticatedP2pSession,
    ack: P2pRepairAck,
  ): Promise<void>;
}

export interface P2pReplicationRepository {
  getP2pOutboundPage(
    workspaceId: string,
    peerId: string,
    limit: number,
  ): Promise<{
    workspaceId: string;
    peerId: string;
    expectedCursor: number;
    nextCursor: number;
    events: P2pEvent[];
    hasMore: boolean;
  }>;
  acknowledgeP2pOutboundPage(
    workspaceId: string,
    peerId: string,
    expectedCursor: number,
    nextCursor: number,
  ): Promise<void>;
  getP2pPeerCursor(workspaceId: string, peerId: string): Promise<number>;
  applyReceivedP2pBatch(batch: {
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
  }): Promise<{
    appendedEvents: number;
    appliedRecords: number;
    conflicts: number;
    blockedByPendingLocal: number;
  }>;
  isP2pInboundBatchAlreadyApplied(batch: {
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
  }): Promise<boolean>;
  getP2pLocalNodeId(): Promise<string>;
  getP2pContiguousNodeSequence(workspaceId: string, nodeId: string): Promise<number>;
  getP2pEventsByNodeRange(
    workspaceId: string,
    nodeId: string,
    fromSequence: number,
    toSequence: number,
  ): Promise<P2pEvent[]>;
  applyReceivedP2pRepairRange(batch: {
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
  }): Promise<{
    appendedEvents: number;
    appliedRecords: number;
    conflicts: number;
    blockedByPendingLocal: number;
  }>;
}

export interface P2pReplicationSessionOptions {
  session: AuthenticatedP2pSession;
  repository: P2pReplicationRepository;
  transport: P2pReplicationTransport;
  /** Must validate the current authoritative signed membership state. */
  authorizePeer: (session: AuthenticatedP2pSession) => Promise<P2pPeerAuthorization>;
  pageSize?: number;
  maxPagesPerDirection?: number;
}

export interface P2pReplicationSessionReport {
  peerId: string;
  workspaceId: string;
  outboundPages: number;
  outboundEvents: number;
  inboundPages: number;
  inboundEvents: number;
  duplicateInboundPagesAcknowledged: number;
  conflicts: number;
  blockedByPendingLocal: number;
  outboundHasMore: boolean;
  inboundHasMore: boolean;
  antiEntropyRangesReceived: number;
  antiEntropyEventsReceived: number;
  antiEntropyRangesSent: number;
  antiEntropyEventsSent: number;
  antiEntropyHasMore: boolean;
}

function validateSession(session: AuthenticatedP2pSession): void {
  if (!session.sessionId.trim() || session.sessionId.length > 256
    || !session.peerId.trim() || session.peerId.length > 256
    || !session.localMembershipDeviceId.trim() || session.localMembershipDeviceId.length > 256
    || !session.peerMembershipDeviceId.trim() || session.peerMembershipDeviceId.length > 256
    || session.localMembershipDeviceId === session.peerMembershipDeviceId
    || !session.workspaceId.trim() || session.workspaceId.length > 256
    || !session.establishmentId.trim() || session.establishmentId.length > 256
    || session.protocolVersion !== 1
    || !Number.isSafeInteger(session.membershipEpoch) || session.membershipEpoch < 1
    || !/^[0-9a-f]{64}$/.test(session.localPublicKeyFingerprint)
    || !/^[0-9a-f]{64}$/.test(session.publicKeyFingerprint)
    || !/^[0-9a-f]{64}$/.test(session.channelTranscriptHash)) {
    throw new Error('P2P authenticated session metadata is invalid or unsupported.');
  }
}

function assertChannelBinding(
  session: AuthenticatedP2pSession,
  binding: P2pAuthenticatedChannelBinding,
): void {
  if (binding.sessionId !== session.sessionId
    || binding.peerId !== session.peerId
    || binding.localMembershipDeviceId !== session.localMembershipDeviceId
    || binding.peerMembershipDeviceId !== session.peerMembershipDeviceId
    || binding.workspaceId !== session.workspaceId
    || binding.establishmentId !== session.establishmentId
    || binding.protocolVersion !== session.protocolVersion
    || binding.membershipEpoch !== session.membershipEpoch
    || binding.localPublicKeyFingerprint !== session.localPublicKeyFingerprint
    || binding.peerPublicKeyFingerprint !== session.publicKeyFingerprint
    || binding.transcriptHash !== session.channelTranscriptHash) {
    throw new Error('P2P live channel binding does not match the authenticated session and membership identity.');
  }
}

function assertPeerAuthorization(
  session: AuthenticatedP2pSession,
  authorization: P2pPeerAuthorization,
): void {
  if (authorization.authorization !== 'active'
    || authorization.localAuthorization !== 'active'
    || authorization.localDeviceId !== session.localMembershipDeviceId
    || authorization.localPublicKeyFingerprint !== session.localPublicKeyFingerprint
    || authorization.deviceId !== session.peerMembershipDeviceId
    || authorization.workspaceId !== session.workspaceId
    || authorization.establishmentId !== session.establishmentId
    || authorization.membershipEpoch !== session.membershipEpoch
    || authorization.publicKeyFingerprint !== session.publicKeyFingerprint) {
    throw new Error('P2P peer is not authorized by the current establishment membership ledger.');
  }
}

function assertPageScope(
  page: P2pRemotePage,
  session: AuthenticatedP2pSession,
): void {
  if (page.workspaceId !== session.workspaceId || page.peerId !== session.peerId
    || !Number.isSafeInteger(page.expectedCursor) || page.expectedCursor < 0
    || !Number.isSafeInteger(page.nextCursor) || page.nextCursor < page.expectedCursor
    || !Array.isArray(page.events) || page.events.length > 500
    || typeof page.hasMore !== 'boolean'
    || !validateP2pCursorAdvance(page.expectedCursor, page.nextCursor, page.events.length)) {
    throw new Error('P2P transport returned an invalid page scope, cursor or size.');
  }
  for (const event of page.events) {
    validateP2pEvent(event);
    if (event.workspaceId !== session.workspaceId || event.nodeId !== session.peerId) {
      throw new Error('P2P inbound page contains an event outside the authenticated peer/workspace scope.');
    }
  }
}

function assertAckMatchesPage(
  ack: P2pReplicationAck,
  page: P2pRemotePage,
  session: AuthenticatedP2pSession,
): void {
  if (ack.workspaceId !== session.workspaceId || ack.peerId !== session.peerId
    || ack.expectedCursor !== page.expectedCursor || ack.nextCursor !== page.nextCursor) {
    throw new Error('P2P acknowledgement does not match the exact authenticated page offered.');
  }
}

function validateLimits(pageSize: number, maxPages: number): void {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500
    || !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 16) {
    throw new Error('P2P replication page limits are outside their safe bounds.');
  }
}

/**
 * Exchange bounded pages over an already authenticated platform channel.
 *
 * The receiver's cursor/event transaction commits before ACK. A lost ACK is
 * recovered by verifying the exact previously committed page and re-ACKing it.
 * This function does not create a cryptographic channel; the platform transport
 * and both live-channel verification and signed-membership authorization are mandatory trust boundaries.
 */
export async function replicateP2pSession(
  options: P2pReplicationSessionOptions,
): Promise<P2pReplicationSessionReport> {
  const { session, repository, transport } = options;
  const { authorizePeer } = options;
  if (typeof authorizePeer !== 'function') {
    throw new Error('P2P replication requires an authoritative signed-membership authorizer.');
  }
  const pageSize = options.pageSize ?? 100;
  const maxPages = options.maxPagesPerDirection ?? 4;
  validateSession(session);
  validateLimits(pageSize, maxPages);

  const assertCurrentAuthorization = async (): Promise<void> => {
    const binding = await transport.verifyAuthenticatedChannel(session);
    assertChannelBinding(session, binding);
    const authorization = await authorizePeer(session);
    assertPeerAuthorization(session, authorization);
  };
  await assertCurrentAuthorization();

  const report: P2pReplicationSessionReport = {
    peerId: session.peerId,
    workspaceId: session.workspaceId,
    outboundPages: 0,
    outboundEvents: 0,
    inboundPages: 0,
    inboundEvents: 0,
    duplicateInboundPagesAcknowledged: 0,
    conflicts: 0,
    blockedByPendingLocal: 0,
    outboundHasMore: false,
    inboundHasMore: false,
    antiEntropyRangesReceived: 0,
    antiEntropyEventsReceived: 0,
    antiEntropyRangesSent: 0,
    antiEntropyEventsSent: 0,
    antiEntropyHasMore: false,
  };

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    await assertCurrentAuthorization();
    const page = await repository.getP2pOutboundPage(session.workspaceId, session.peerId, pageSize);
    if (page.workspaceId !== session.workspaceId || page.peerId !== session.peerId
      || !validateP2pCursorAdvance(page.expectedCursor, page.nextCursor, page.events.length)) {
      throw new Error('Local P2P repository returned an invalid outbound page.');
    }
    if (page.events.length === 0) {
      if (page.nextCursor !== page.expectedCursor) {
        throw new Error('P2P outbound cursor advanced without an event page.');
      }
      report.outboundHasMore = false;
      break;
    }

    const offered: P2pRemotePage = { ...page };
    const ack = await transport.sendEvents(session, offered);
    // Re-check the live channel and signed membership after the remote I/O.
    // If revocation occurred in flight, leave the outbound page unacknowledged locally.
    await assertCurrentAuthorization();
    assertAckMatchesPage(ack, offered, session);
    await repository.acknowledgeP2pOutboundPage(
      session.workspaceId,
      session.peerId,
      page.expectedCursor,
      page.nextCursor,
    );
    report.outboundPages += 1;
    report.outboundEvents += page.events.length;
    report.outboundHasMore = page.hasMore;
    if (!page.hasMore) break;
  }

  let inboundCursor = await repository.getP2pPeerCursor(session.workspaceId, session.peerId);
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    await assertCurrentAuthorization();
    const page = await transport.receiveEvents(session, inboundCursor, pageSize);
    // The channel may have closed or membership may have advanced while the
    // remote page was in flight. Revalidate before any local mutation or ACK.
    await assertCurrentAuthorization();
    assertPageScope(page, session);

    if (page.expectedCursor === inboundCursor) {
      if (page.events.length === 0) {
        if (page.nextCursor !== inboundCursor || page.hasMore) {
          throw new Error('P2P transport reported progress without a committed event page.');
        }
        report.inboundHasMore = false;
        break;
      }
      const applyReport = await repository.applyReceivedP2pBatch({
        workspaceId: session.workspaceId,
        establishmentId: session.establishmentId,
        peerId: session.peerId,
        localMembershipDeviceId: session.localMembershipDeviceId,
        peerMembershipDeviceId: session.peerMembershipDeviceId,
        membershipEpoch: session.membershipEpoch,
        localPublicKeyFingerprint: session.localPublicKeyFingerprint,
        peerPublicKeyFingerprint: session.publicKeyFingerprint,
        expectedCursor: page.expectedCursor,
        nextCursor: page.nextCursor,
        events: [...page.events],
      });
      // Durable commit has completed. Revalidate once more before ACK so a
      // revoked/closed session cannot continue the exchange.
      await assertCurrentAuthorization();
      await transport.acknowledgeEvents(session, {
        workspaceId: session.workspaceId,
        peerId: session.peerId,
        expectedCursor: page.expectedCursor,
        nextCursor: page.nextCursor,
      });
      report.inboundPages += 1;
      report.inboundEvents += page.events.length;
      report.conflicts += applyReport.conflicts;
      report.blockedByPendingLocal += applyReport.blockedByPendingLocal;
      inboundCursor = page.nextCursor;
    } else if (page.expectedCursor < inboundCursor && page.nextCursor === inboundCursor
      && page.events.length > 0) {
      // The prior ACK may have been lost after the local transaction committed.
      const alreadyApplied = await repository.isP2pInboundBatchAlreadyApplied({
        workspaceId: session.workspaceId,
        establishmentId: session.establishmentId,
        peerId: session.peerId,
        localMembershipDeviceId: session.localMembershipDeviceId,
        peerMembershipDeviceId: session.peerMembershipDeviceId,
        membershipEpoch: session.membershipEpoch,
        localPublicKeyFingerprint: session.localPublicKeyFingerprint,
        peerPublicKeyFingerprint: session.publicKeyFingerprint,
        expectedCursor: page.expectedCursor,
        nextCursor: page.nextCursor,
        events: page.events,
      });
      if (!alreadyApplied) {
        throw new Error('P2P replay does not match the exact inbound page already committed locally.');
      }
      await assertCurrentAuthorization();
      await transport.acknowledgeEvents(session, {
        workspaceId: session.workspaceId,
        peerId: session.peerId,
        expectedCursor: page.expectedCursor,
        nextCursor: page.nextCursor,
      });
      report.duplicateInboundPagesAcknowledged += 1;
    } else {
      throw new Error('P2P inbound cursor is stale, ahead, or outside the durable replay window.');
    }

    report.inboundHasMore = page.hasMore;
    if (!page.hasMore) break;
  }

  // Reconcile the stored-event prefixes in both directions. Repair traffic is
  // independent of the normal page cursor: missing historical sequences must
  // never advance or overwrite the transport page/replay receipt.
  await assertCurrentAuthorization();
  const localNodeId = await repository.getP2pLocalNodeId();
  if (!localNodeId.trim() || localNodeId.length > 128 || localNodeId === session.peerId) {
    throw new Error('P2P anti-entropy requires a distinct, bounded local node identity.');
  }

  const localPeerFrontier = await repository.getP2pContiguousNodeSequence(
    session.workspaceId,
    session.peerId,
  );
  await assertCurrentAuthorization();
  const remotePeerFrontier = await transport.getRemoteContiguousNodeSequence(
    session,
    session.peerId,
  );
  if (!Number.isSafeInteger(remotePeerFrontier) || remotePeerFrontier < 0) {
    throw new Error('Remote P2P anti-entropy frontier is invalid.');
  }
  await assertCurrentAuthorization();

  const receivePlan = planP2pMissingRanges(
    session.peerId,
    localPeerFrontier,
    remotePeerFrontier,
  );
  report.antiEntropyHasMore ||= receivePlan.truncated;
  for (const range of receivePlan.missingRanges) {
    await assertCurrentAuthorization();
    const events = await transport.fetchP2pRepairRange(session, range);
    await assertCurrentAuthorization();
    validateP2pRepairRange(range, session.workspaceId, events);
    const applyReport = await repository.applyReceivedP2pRepairRange({
      workspaceId: session.workspaceId,
      establishmentId: session.establishmentId,
      peerId: session.peerId,
      localMembershipDeviceId: session.localMembershipDeviceId,
      peerMembershipDeviceId: session.peerMembershipDeviceId,
      membershipEpoch: session.membershipEpoch,
      localPublicKeyFingerprint: session.localPublicKeyFingerprint,
      peerPublicKeyFingerprint: session.publicKeyFingerprint,
      range,
      events: [...events],
    });
    await assertCurrentAuthorization();
    const ack: P2pRepairAck = {
      workspaceId: session.workspaceId,
      ...range,
      eventIds: events.map((event) => event.eventId),
    };
    await transport.acknowledgeP2pRepairRange(session, ack);
    await assertCurrentAuthorization();
    report.antiEntropyRangesReceived += 1;
    report.antiEntropyEventsReceived += events.length;
    report.conflicts += applyReport.conflicts;
    report.blockedByPendingLocal += applyReport.blockedByPendingLocal;
  }

  // Repair the remote's copy of locally-authored events. The remote ACK is
  // returned only after its platform repository has durably applied the range.
  const localFrontier = await repository.getP2pContiguousNodeSequence(
    session.workspaceId,
    localNodeId,
  );
  await assertCurrentAuthorization();
  const remoteLocalFrontier = await transport.getRemoteContiguousNodeSequence(
    session,
    localNodeId,
  );
  if (!Number.isSafeInteger(remoteLocalFrontier) || remoteLocalFrontier < 0) {
    throw new Error('Remote P2P anti-entropy frontier is invalid.');
  }
  await assertCurrentAuthorization();

  const sendPlan = planP2pMissingRanges(
    localNodeId,
    remoteLocalFrontier,
    localFrontier,
  );
  report.antiEntropyHasMore ||= sendPlan.truncated;
  for (const range of sendPlan.missingRanges) {
    await assertCurrentAuthorization();
    const events = await repository.getP2pEventsByNodeRange(
      session.workspaceId,
      range.nodeId,
      range.fromSequence,
      range.toSequence,
    );
    validateP2pRepairRange(range, session.workspaceId, events);
    await assertCurrentAuthorization();
    const ack = await transport.sendP2pRepairRange(session, range, events);
    await assertCurrentAuthorization();
    const expectedIds = events.map((event) => event.eventId);
    if (ack.workspaceId !== session.workspaceId
      || ack.nodeId !== range.nodeId
      || ack.fromSequence !== range.fromSequence
      || ack.toSequence !== range.toSequence
      || !Array.isArray(ack.eventIds)
      || ack.eventIds.length !== expectedIds.length
      || ack.eventIds.some((eventId, index) => eventId !== expectedIds[index])) {
      throw new Error('Remote P2P repair acknowledgement does not match the exact offered range.');
    }
    report.antiEntropyRangesSent += 1;
    report.antiEntropyEventsSent += events.length;
  }

  return report;
}
