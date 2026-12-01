import { PakeCoreBridge } from './PakeCoreBridge';
import { decodeNoiseSessionBinding, type NoiseSessionBinding } from './noiseTransportCodec';
import { validateP2pRepairRange, type P2pSequenceRange } from './antiEntropy';
import {
  validateP2pCursorAdvance,
  validateP2pEvent,
  type P2pEvent,
} from './protocol';
import {
  replicateP2pSession,
  type AuthenticatedP2pSession,
  P2pAuthenticatedChannelBinding,
  P2pPeerAuthorization,
  P2pRemotePage,
  P2pRepairAck,
  P2pReplicationAck,
  P2pReplicationRepository,
  P2pReplicationTransport,
  P2pReplicationSessionReport,
} from './replicationSession';

const MAX_RPC_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_RPC = 32;
const MAX_INBOUND_RPC = 16;
const MAX_RPC_ID_LENGTH = 64;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface P2pNoiseMessageChannel {
  send(message: Uint8Array): Promise<void>;
  receive(): Promise<Uint8Array>;
  getBinding(): Promise<NoiseSessionBinding>;
  close(): Promise<void>;
}

interface WireRequest {
  version: 1;
  type: 'request';
  id: string;
  operation: string;
  payload: unknown;
}

interface WireResponse {
  version: 1;
  type: 'response';
  id: string;
  ok: boolean;
  payload?: unknown;
  errorCode?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(label + ' must be an object.');
  return value;
}

function requiredString(value: unknown, label: string, maximum = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value
    || encoder.encode(value).length > maximum) {
    throw new Error(label + ' is invalid.');
  }
  return value;
}

function requiredInteger(value: unknown, label: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(label + ' is outside its supported range.');
  }
  return value as number;
}

function toHex(value: Uint8Array): string {
  return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function encodeBase64(value: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < value.length; offset += 0x8000) {
    binary += String.fromCharCode(...value.subarray(offset, Math.min(offset + 0x8000, value.length)));
  }
  return btoa(binary);
}

function decodeBase64(value: string, maximum: number): Uint8Array {
  if (typeof value !== 'string' || value.length > Math.ceil(maximum / 3) * 4) {
    throw new Error('Native Noise payload exceeds its encoded size limit.');
  }
  const binary = atob(value);
  if (binary.length > maximum) throw new Error('Native Noise payload exceeds its decoded size limit.');
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) output[index] = binary.charCodeAt(index);
  if (encodeBase64(output) !== value) throw new Error('Native Noise payload is not canonical Base64.');
  return output;
}

function encodeWire(value: WireRequest | WireResponse): Uint8Array {
  const bytes = encoder.encode(JSON.stringify(value));
  if (bytes.length === 0 || bytes.length > MAX_RPC_BYTES) {
    throw new Error('P2P replication RPC exceeds the 4 MiB message limit.');
  }
  return bytes;
}

function decodeWire(bytes: Uint8Array): WireRequest | WireResponse {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_RPC_BYTES) {
    throw new Error('P2P replication RPC has an invalid message size.');
  }
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error('P2P replication RPC is not valid UTF-8 JSON.');
  }
  const frame = requiredRecord(value, 'P2P RPC frame');
  if (frame.version !== 1 || typeof frame.id !== 'string'
    || !/^[A-Za-z0-9_-]{1,64}$/.test(frame.id)) {
    throw new Error('P2P replication RPC version or request ID is invalid.');
  }
  if (frame.type === 'request') {
    if (typeof frame.operation !== 'string' || !/^[a-z_]{1,32}$/.test(frame.operation)
      || !Object.prototype.hasOwnProperty.call(frame, 'payload')) {
      throw new Error('P2P replication RPC request envelope is invalid.');
    }
    return frame as unknown as WireRequest;
  }
  if (frame.type === 'response' && typeof frame.ok === 'boolean'
    && (frame.ok ? Object.prototype.hasOwnProperty.call(frame, 'payload')
      : typeof frame.errorCode === 'string')) {
    return frame as unknown as WireResponse;
  }
  throw new Error('P2P replication RPC frame type is invalid.');
}

class P2pNoiseRpc {
  private requestCounter = 0;
  private expectedIncomingCounter = 1;
  private started = false;
  private closed = false;
  private mode: 'client' | 'server' | null = null;
  private inFlight = false;

  constructor(private readonly channel: P2pNoiseMessageChannel) {}

  public startClient(): void {
    if (this.started || this.closed) throw new Error('P2P Noise RPC channel cannot be started twice.');
    this.started = true;
    this.mode = 'client';
  }

  public startServer(handler: (operation: string, payload: unknown) => Promise<unknown>): void {
    if (this.started || this.closed) throw new Error('P2P Noise RPC channel cannot be started twice.');
    this.started = true;
    this.mode = 'server';
    void this.readLoop(handler);
  }

  /** One request at a time; the PAKE joiner is the sole RPC initiator. */
  public async request<T>(operation: string, payload: unknown): Promise<T> {
    if (!this.started || this.closed || this.mode !== 'client') {
      throw new Error('Only the authenticated Noise initiator may issue replication RPC requests.');
    }
    if (this.inFlight) throw new Error('P2P Noise RPC is sequential; a request is already in flight.');
    this.requestCounter += 1;
    if (this.requestCounter > 4096) throw new Error('P2P Noise RPC per-session request limit reached.');
    this.inFlight = true;
    const id = 'r' + this.requestCounter.toString(36);
    try {
      await this.channel.send(encodeWire({
        version: 1, type: 'request', id, operation, payload,
      }));
      const response = decodeWire(await this.channel.receive());
      if (response.type !== 'response' || response.id !== id) {
        throw new Error('P2P Noise RPC response does not match the outstanding request.');
      }
      if (!response.ok) throw new Error('Remote P2P request rejected: ' + response.errorCode);
      return response.payload as T;
    } catch (error) {
      this.fail();
      throw error instanceof Error ? error : new Error('P2P Noise RPC failed.');
    } finally {
      this.inFlight = false;
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    await this.closeChannel();
  }

  private closePromise: Promise<void> | null = null;

  private fail(): void {
    this.closed = true;
    void this.closeChannel().catch(() => undefined);
  }

  private closeChannel(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.channel.close();
    return this.closePromise;
  }

  private async readLoop(handler: (operation: string, payload: unknown) => Promise<unknown>): Promise<void> {
    try {
      while (!this.closed) {
        const request = decodeWire(await this.channel.receive());
        if (request.type !== 'request') {
          throw new Error('P2P Noise RPC responder received an unsolicited response.');
        }
        const expectedId = 'r' + this.expectedIncomingCounter.toString(36);
        if (request.id !== expectedId || this.expectedIncomingCounter > 4096) {
          throw new Error('P2P Noise RPC request order or replay check failed.');
        }
        this.expectedIncomingCounter += 1;
        let response: WireResponse;
        try {
          const payload = await handler(request.operation, request.payload);
          response = { version: 1, type: 'response', id: request.id, ok: true, payload };
        } catch {
          response = {
            version: 1, type: 'response', id: request.id, ok: false, errorCode: 'request_rejected',
          };
        }
        await this.channel.send(encodeWire(response));
      }
    } catch {
      this.fail();
    }
  }
}
function channelBinding(
  session: AuthenticatedP2pSession,
  binding: NoiseSessionBinding,
): P2pAuthenticatedChannelBinding {
  const localIsInitiator = binding.initiatorDeviceId === session.localMembershipDeviceId;
  const localIsResponder = binding.responderDeviceId === session.localMembershipDeviceId;
  if (localIsInitiator === localIsResponder) {
    throw new Error('Live Noise channel does not contain the local membership device exactly once.');
  }
  const localNodeId = localIsInitiator ? binding.initiatorNodeId : binding.responderNodeId;
  const peerNodeId = localIsInitiator ? binding.responderNodeId : binding.initiatorNodeId;
  const peerDeviceId = localIsInitiator ? binding.responderDeviceId : binding.initiatorDeviceId;
  const localFingerprint = toHex(
    localIsInitiator ? binding.initiatorPublicKeyFingerprint : binding.responderPublicKeyFingerprint,
  );
  const peerFingerprint = toHex(
    localIsInitiator ? binding.responderPublicKeyFingerprint : binding.initiatorPublicKeyFingerprint,
  );
  const transcriptHash = toHex(binding.pakeTranscriptHash);
  if (binding.sessionId !== session.sessionId
    || peerNodeId !== session.peerId
    || peerDeviceId !== session.peerMembershipDeviceId
    || binding.workspaceId !== session.workspaceId
    || binding.establishmentId !== session.establishmentId
    || binding.protocolVersion !== session.protocolVersion
    || binding.membershipEpoch !== session.membershipEpoch
    || localFingerprint !== session.localPublicKeyFingerprint
    || peerFingerprint !== session.publicKeyFingerprint
    || transcriptHash !== session.channelTranscriptHash
    || !localNodeId.trim()) {
    throw new Error('Live Noise channel binding differs from the supplied membership session.');
  }
  return {
    sessionId: binding.sessionId,
    peerId: peerNodeId,
    localMembershipDeviceId: session.localMembershipDeviceId,
    peerMembershipDeviceId: peerDeviceId,
    workspaceId: binding.workspaceId,
    establishmentId: binding.establishmentId,
    protocolVersion: binding.protocolVersion,
    membershipEpoch: binding.membershipEpoch,
    localPublicKeyFingerprint: localFingerprint,
    peerPublicKeyFingerprint: peerFingerprint,
    transcriptHash,
  };
}

function assertAuthorization(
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
    throw new Error('P2P peer is not active in the authoritative membership ledger.');
  }
}

function assertRange(value: unknown, label: string): P2pSequenceRange {
  const range = requiredRecord(value, label);
  return {
    nodeId: requiredString(range.nodeId, label + ' node ID', 128),
    fromSequence: requiredInteger(range.fromSequence, label + ' start sequence', 1),
    toSequence: requiredInteger(range.toSequence, label + ' end sequence', 1),
  };
}

function assertEventArray(value: unknown, label: string): P2pEvent[] {
  if (!Array.isArray(value) || value.length > 500) throw new Error(label + ' is not a bounded event array.');
  const events = value as P2pEvent[];
  for (const event of events) validateP2pEvent(event);
  return events;
}

function assertPage(value: unknown): P2pRemotePage {
  const page = requiredRecord(value, 'P2P remote page');
  const workspaceId = requiredString(page.workspaceId, 'P2P page workspace ID');
  const peerId = requiredString(page.peerId, 'P2P page peer ID');
  const expectedCursor = requiredInteger(page.expectedCursor, 'P2P page expected cursor');
  const nextCursor = requiredInteger(page.nextCursor, 'P2P page next cursor');
  const events = assertEventArray(page.events, 'P2P page events');
  if (typeof page.hasMore !== 'boolean'
    || !validateP2pCursorAdvance(expectedCursor, nextCursor, events.length)) {
    throw new Error('P2P remote page cursor or hasMore field is invalid.');
  }
  return { workspaceId, peerId, expectedCursor, nextCursor, events, hasMore: page.hasMore };
}

function assertAck(value: unknown): P2pReplicationAck {
  const ack = requiredRecord(value, 'P2P replication ACK');
  return {
    workspaceId: requiredString(ack.workspaceId, 'P2P ACK workspace ID'),
    peerId: requiredString(ack.peerId, 'P2P ACK peer ID'),
    expectedCursor: requiredInteger(ack.expectedCursor, 'P2P ACK expected cursor'),
    nextCursor: requiredInteger(ack.nextCursor, 'P2P ACK next cursor'),
  };
}

function assertRepairAck(value: unknown): P2pRepairAck {
  const ack = requiredRecord(value, 'P2P repair ACK');
  if (!Array.isArray(ack.eventIds) || ack.eventIds.length > 500) {
    throw new Error('P2P repair ACK event IDs are invalid.');
  }
  return {
    workspaceId: requiredString(ack.workspaceId, 'P2P repair ACK workspace ID'),
    nodeId: requiredString(ack.nodeId, 'P2P repair ACK node ID', 128),
    fromSequence: requiredInteger(ack.fromSequence, 'P2P repair ACK start sequence', 1),
    toSequence: requiredInteger(ack.toSequence, 'P2P repair ACK end sequence', 1),
    eventIds: ack.eventIds.map((id) => requiredString(id, 'P2P repair ACK event ID')),
  };
}

export interface P2pNoiseReplicationTransportOptions {
  session: AuthenticatedP2pSession;
  repository: P2pReplicationRepository;
  authorizePeer: (session: AuthenticatedP2pSession) => Promise<P2pPeerAuthorization>;
  channel: P2pNoiseMessageChannel;
}

/**
 * Full-duplex request/response replication RPC over an already established Noise TCP channel.
 * The same endpoint serves requests while the local replication session issues its own requests.
 */
export class P2pNoiseReplicationTransport implements P2pReplicationTransport {
  private readonly rpc: P2pNoiseRpc;
  private started = false;

  constructor(private readonly options: P2pNoiseReplicationTransportOptions) {
    this.rpc = new P2pNoiseRpc(options.channel);
  }

  public async start(): Promise<'initiator' | 'responder'> {
    if (this.started) throw new Error('P2P Noise replication transport already started.');
    await this.verifyAuthenticatedChannel(this.options.session);
    const initialAuthorization = await this.options.authorizePeer(this.options.session);
    assertAuthorization(this.options.session, initialAuthorization);
    const binding = await this.options.channel.getBinding();
    const isInitiator = binding.initiatorDeviceId === this.options.session.localMembershipDeviceId;
    const isResponder = binding.responderDeviceId === this.options.session.localMembershipDeviceId;
    if (isInitiator === isResponder) {
      throw new Error('Noise local role cannot be derived from the authenticated membership binding.');
    }
    this.started = true;
    if (isInitiator) this.rpc.startClient();
    else this.rpc.startServer((operation, payload) => this.handleRequest(operation, payload));
    return isInitiator ? 'initiator' : 'responder';
  }

  public async close(): Promise<void> {
    await this.rpc.close();
  }

  public async verifyAuthenticatedChannel(
    session: AuthenticatedP2pSession,
  ): Promise<P2pAuthenticatedChannelBinding> {
    if (session !== this.options.session
      && (session.sessionId !== this.options.session.sessionId
        || session.peerId !== this.options.session.peerId
        || session.workspaceId !== this.options.session.workspaceId
        || session.localMembershipDeviceId !== this.options.session.localMembershipDeviceId
        || session.peerMembershipDeviceId !== this.options.session.peerMembershipDeviceId)) {
      throw new Error('P2P Noise transport cannot verify a different session.');
    }
    const liveBinding = await this.options.channel.getBinding();
    const verified = channelBinding(session, liveBinding);
    const localNodeId = liveBinding.initiatorDeviceId === session.localMembershipDeviceId
      ? liveBinding.initiatorNodeId : liveBinding.responderNodeId;
    const repositoryNodeId = await this.options.repository.getP2pLocalNodeId();
    if (repositoryNodeId !== localNodeId) {
      throw new Error('Local P2P database node identity differs from the authenticated Noise channel.');
    }
    return verified;
  }

  public async sendEvents(
    session: AuthenticatedP2pSession,
    page: P2pRemotePage,
  ): Promise<P2pReplicationAck> {
    const ack = assertAck(await this.rpc.request('apply_page', page));
    if (ack.workspaceId !== session.workspaceId || ack.peerId !== session.peerId
      || ack.expectedCursor !== page.expectedCursor || ack.nextCursor !== page.nextCursor) {
      throw new Error('Remote P2P page ACK does not match the exact offered page.');
    }
    return ack;
  }

  public async receiveEvents(
    session: AuthenticatedP2pSession,
    afterCursor: number,
    limit: number,
  ): Promise<P2pRemotePage> {
    return assertPage(await this.rpc.request('get_page', {
      workspaceId: session.workspaceId,
      peerId: session.peerId,
      afterCursor,
      limit,
    }));
  }

  public async acknowledgeEvents(
    session: AuthenticatedP2pSession,
    ack: P2pReplicationAck,
  ): Promise<void> {
    const response = requiredRecord(await this.rpc.request('ack_page', ack), 'P2P ACK response');
    if (response.accepted !== true) throw new Error('Remote P2P page ACK was not committed.');
    if (ack.workspaceId !== session.workspaceId || ack.peerId !== session.peerId) {
      throw new Error('P2P page ACK scope differs from the authenticated session.');
    }
  }

  public async getRemoteContiguousNodeSequence(
    session: AuthenticatedP2pSession,
    originNodeId: string,
  ): Promise<number> {
    const response = requiredRecord(await this.rpc.request('get_frontier', {
      workspaceId: session.workspaceId, nodeId: originNodeId,
    }), 'P2P frontier response');
    return requiredInteger(response.sequence, 'Remote contiguous sequence');
  }

  public async fetchP2pRepairRange(
    session: AuthenticatedP2pSession,
    range: P2pSequenceRange,
  ): Promise<readonly P2pEvent[]> {
    const response = requiredRecord(await this.rpc.request('get_range', {
      workspaceId: session.workspaceId, ...range,
    }), 'P2P repair-range response');
    const events = assertEventArray(response.events, 'P2P repair-range events');
    validateP2pRepairRange(range, session.workspaceId, events);
    return events;
  }

  public async sendP2pRepairRange(
    session: AuthenticatedP2pSession,
    range: P2pSequenceRange,
    events: readonly P2pEvent[],
  ): Promise<P2pRepairAck> {
    validateP2pRepairRange(range, session.workspaceId, events);
    return assertRepairAck(await this.rpc.request('apply_repair', {
      workspaceId: session.workspaceId, ...range, events,
    }));
  }

  public async acknowledgeP2pRepairRange(
    session: AuthenticatedP2pSession,
    ack: P2pRepairAck,
  ): Promise<void> {
    const response = requiredRecord(await this.rpc.request('ack_repair', ack), 'P2P repair ACK response');
    if (response.accepted !== true || ack.workspaceId !== session.workspaceId) {
      throw new Error('Remote P2P repair ACK was not accepted for this workspace.');
    }
  }

  private async assertCurrentAuthorization(): Promise<string> {
    await this.verifyAuthenticatedChannel(this.options.session);
    const authorization = await this.options.authorizePeer(this.options.session);
    assertAuthorization(this.options.session, authorization);
    const binding = await this.options.channel.getBinding();
    const localNodeId = binding.initiatorDeviceId === this.options.session.localMembershipDeviceId
      ? binding.initiatorNodeId : binding.responderNodeId;
    const repositoryNodeId = await this.options.repository.getP2pLocalNodeId();
    if (!localNodeId.trim() || localNodeId.length > 128
      || localNodeId === this.options.session.peerId || repositoryNodeId !== localNodeId) {
      throw new Error('Local P2P database node identity differs from the authenticated Noise channel.');
    }
    return localNodeId;
  }

  private async handleRequest(operation: string, payloadValue: unknown): Promise<unknown> {
    const localNodeId = await this.assertCurrentAuthorization();
    const payload = requiredRecord(payloadValue, 'P2P RPC payload');
    const workspaceId = requiredString(payload.workspaceId, 'P2P RPC workspace ID');
    if (workspaceId !== this.options.session.workspaceId) {
      throw new Error('P2P RPC workspace does not match the authenticated session.');
    }
    const session = this.options.session;
    const repository = this.options.repository;
    const peerId = session.peerId;

    switch (operation) {
      case 'get_page': {
        if (requiredString(payload.peerId, 'P2P page destination') !== localNodeId) {
          throw new Error('P2P page destination is not the authenticated local node.');
        }
        requiredInteger(payload.afterCursor, 'P2P requested cursor');
        const limit = requiredInteger(payload.limit, 'P2P page limit', 1, 500);
        const page = await repository.getP2pOutboundPage(workspaceId, peerId, limit);
        if (page.workspaceId !== workspaceId || page.peerId !== peerId
          || !validateP2pCursorAdvance(page.expectedCursor, page.nextCursor, page.events.length)) {
          throw new Error('Local P2P repository returned an invalid outbound page.');
        }
        for (const event of page.events) {
          validateP2pEvent(event);
          if (event.workspaceId !== workspaceId || event.nodeId !== localNodeId) {
            throw new Error('Local outbound page contains an event outside the local node scope.');
          }
        }
        // Wire peerId denotes the event source; the local cursor store keys it by destination.
        return { ...page, peerId: localNodeId };
      }
      case 'apply_page': {
        if (requiredString(payload.peerId, 'P2P page destination') !== localNodeId) {
          throw new Error('P2P inbound page destination is not the authenticated local node.');
        }
        const expectedCursor = requiredInteger(payload.expectedCursor, 'P2P expected cursor');
        const nextCursor = requiredInteger(payload.nextCursor, 'P2P next cursor');
        const events = assertEventArray(payload.events, 'P2P inbound events');
        if (!validateP2pCursorAdvance(expectedCursor, nextCursor, events.length)
          || events.some((event) => event.workspaceId !== workspaceId || event.nodeId !== peerId)) {
          throw new Error('P2P inbound page has an invalid cursor or event origin.');
        }
        await repository.applyReceivedP2pBatch({
          workspaceId,
          establishmentId: session.establishmentId,
          peerId,
          localMembershipDeviceId: session.localMembershipDeviceId,
          peerMembershipDeviceId: session.peerMembershipDeviceId,
          membershipEpoch: session.membershipEpoch,
          localPublicKeyFingerprint: session.localPublicKeyFingerprint,
          peerPublicKeyFingerprint: session.publicKeyFingerprint,
          expectedCursor,
          nextCursor,
          events,
        });
        return {
          workspaceId, peerId: localNodeId, expectedCursor, nextCursor,
        } satisfies P2pReplicationAck;
      }
      case 'ack_page': {
        if (requiredString(payload.peerId, 'P2P ACK destination') !== localNodeId) {
          throw new Error('P2P ACK destination is not the authenticated local node.');
        }
        const expectedCursor = requiredInteger(payload.expectedCursor, 'P2P ACK expected cursor');
        const nextCursor = requiredInteger(payload.nextCursor, 'P2P ACK next cursor');
        await repository.acknowledgeP2pOutboundPage(workspaceId, peerId, expectedCursor, nextCursor);
        return { accepted: true };
      }
      case 'get_frontier': {
        const nodeId = requiredString(payload.nodeId, 'P2P frontier node ID', 128);
        if (nodeId !== localNodeId && nodeId !== peerId) {
          throw new Error('P2P frontier query is outside the authenticated two-node scope.');
        }
        return { sequence: await repository.getP2pContiguousNodeSequence(workspaceId, nodeId) };
      }
      case 'get_range': {
        const range = assertRange(payload, 'P2P repair range');
        if (range.nodeId !== localNodeId) {
          throw new Error('P2P repair range may only fetch events authored by this authenticated node.');
        }
        const events = await repository.getP2pEventsByNodeRange(
          workspaceId, range.nodeId, range.fromSequence, range.toSequence,
        );
        validateP2pRepairRange(range, workspaceId, events);
        return { events };
      }
      case 'apply_repair': {
        const range = assertRange(payload, 'P2P incoming repair range');
        if (range.nodeId !== peerId) {
          throw new Error('P2P repair range origin is not the authenticated remote node.');
        }
        const events = assertEventArray(payload.events, 'P2P incoming repair events');
        validateP2pRepairRange(range, workspaceId, events);
        await repository.applyReceivedP2pRepairRange({
          workspaceId,
          establishmentId: session.establishmentId,
          peerId,
          localMembershipDeviceId: session.localMembershipDeviceId,
          peerMembershipDeviceId: session.peerMembershipDeviceId,
          membershipEpoch: session.membershipEpoch,
          localPublicKeyFingerprint: session.localPublicKeyFingerprint,
          peerPublicKeyFingerprint: session.publicKeyFingerprint,
          range,
          events,
        });
        return {
          workspaceId, ...range, eventIds: events.map((event) => event.eventId),
        } satisfies P2pRepairAck;
      }
      case 'ack_repair': {
        const ack = assertRepairAck(payload);
        if (ack.workspaceId !== workspaceId || ack.nodeId !== localNodeId) {
          throw new Error('P2P repair ACK is outside the authenticated local origin.');
        }
        const events = await repository.getP2pEventsByNodeRange(
          workspaceId, ack.nodeId, ack.fromSequence, ack.toSequence,
        );
        validateP2pRepairRange(ack, workspaceId, events);
        if (events.length !== ack.eventIds.length
          || events.some((event, index) => event.eventId !== ack.eventIds[index])) {
          throw new Error('P2P repair ACK does not match the exact committed event range.');
        }
        return { accepted: true };
      }
      default:
        throw new Error('Unsupported P2P replication RPC operation.');
    }
  }
}

/** Adapt the native Android Rust Noise TCP connection without exposing keys to JavaScript. */
export function createPakeCoreNoiseMessageChannel(connectionHandle: string): P2pNoiseMessageChannel {
  if (!connectionHandle.trim()) throw new Error('Native Noise connection handle is required.');
  return {
    async send(message) {
      if (message.length === 0 || message.length > MAX_RPC_BYTES) {
        throw new Error('P2P Noise application message exceeds its configured limit.');
      }
      const result = await PakeCoreBridge.sendNoiseMessage({
        connectionHandle, payload: encodeBase64(message),
      });
      if (result.sent !== true) throw new Error('Native Noise transport did not send the RPC message.');
    },
    async receive() {
      const result = await PakeCoreBridge.receiveNoiseMessage({ connectionHandle });
      return decodeBase64(result.payload, MAX_RPC_BYTES);
    },
    async getBinding() {
      const result = await PakeCoreBridge.getNoiseChannelBinding({ connectionHandle });
      return decodeNoiseSessionBinding(decodeBase64(result.binding, 2048));
    },
    async close() {
      await PakeCoreBridge.releaseHandle({ handle: connectionHandle });
    },
  };
}


export interface RunP2pNoiseReplicationSessionOptions
  extends Omit<P2pNoiseReplicationTransportOptions, 'channel'> {
  connectionHandle: string;
  pageSize?: number;
  maxPagesPerDirection?: number;
}

export interface P2pNoiseReplicationSessionController {
  role: 'initiator' | 'responder';
  report: P2pReplicationSessionReport | null;
  close: () => Promise<void>;
}

/**
 * Bind a completed native PAKE/Noise connection to the existing bounded
 * replication-session engine. The initiator runs one sync pass; the responder
 * remains in its request dispatcher until the caller closes the controller.
 */
export async function runP2pNoiseReplicationSession(
  options: RunP2pNoiseReplicationSessionOptions,
): Promise<P2pNoiseReplicationSessionController> {
  const transport = new P2pNoiseReplicationTransport({
    session: options.session,
    repository: options.repository,
    authorizePeer: options.authorizePeer,
    channel: createPakeCoreNoiseMessageChannel(options.connectionHandle),
  });
  let role: 'initiator' | 'responder';
  try {
    role = await transport.start();
  } catch (error) {
    await transport.close().catch(() => undefined);
    throw error;
  }
  if (role === 'responder') {
    return { role, report: null, close: () => transport.close() };
  }
  try {
    const report = await replicateP2pSession({
      session: options.session,
      repository: options.repository,
      transport,
      authorizePeer: options.authorizePeer,
      pageSize: options.pageSize,
      maxPagesPerDirection: options.maxPagesPerDirection,
    });
    return { role, report, close: () => transport.close() };
  } catch (error) {
    await transport.close().catch(() => undefined);
    throw error;
  }
}
