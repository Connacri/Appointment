import { waitForTransactionCompletion } from './indexedDbTransaction';
import {
  evaluateMembershipHistoryWithWasm,
  inspectCanonicalMembershipEventWithWasm,
} from '../services/p2p/membershipWasmAdapter';
import type {
  MembershipTrustedAnchorWire,
  MembershipEvaluationWire,
  MembershipEventMetadataWire,
} from '../services/p2p/membershipWasmCodec';
import {
  buildMembershipProjection,
  type MembershipProjection,
} from '../services/p2p/membershipProjection';

const STORES = [
  'membershipAnchors',
  'membershipEvents',
  'membershipRegistry',
  'membershipConflicts',
  'membershipPeerCursors',
  'membershipEvaluationState',
  'membershipEventEquivocations',
] as const;
const MAX_EVENTS = 4096;
const MAX_EVENT_BYTES = 32 * 1024;
const MAX_COMMIT_RETRIES = 4;

export interface MembershipAnchorRecord {
  workspaceId: string;
  establishmentId: string;
  workspaceIdBytes: Uint8Array;
  establishmentIdBytes: Uint8Array;
  ownerDeviceId: Uint8Array;
  ownerPublicKey: Uint8Array;
  provisionedAt: string;
}

export interface MembershipEventRecord {
  workspaceId: string;
  establishmentId: string;
  eventId: string;
  actorDeviceId: string;
  actorSequence: string;
  previousActorEventId: string | null;
  eventKind: number;
  canonicalEnvelope: Uint8Array;
  evaluationStatus: 'accepted' | 'pending' | 'rejected' | 'disputed';
  receivedAt: string;
}

export interface MembershipPeerCursorRecord {
  workspaceId: string;
  establishmentId: string;
  peerId: string;
  cursor: number;
  updatedAt: string;
}

export interface MembershipApplyPage {
  workspaceId: string;
  establishmentId: string;
  peerId: string;
  expectedCursor: number;
  nextCursor: number;
  canonicalEnvelopes: readonly Uint8Array[];
}

export interface MembershipCommitReport {
  insertedEvents: number;
  duplicateEvents: number;
  equivocations: number;
  revision: number;
  cursor?: number;
  projection: MembershipProjection;
}

export class MembershipRepositoryError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'MembershipRepositoryError';
  }
}

interface Snapshot {
  anchor: MembershipAnchorRecord;
  events: MembershipEventRecord[];
  revision: number;
  cursor: number;
}

interface PreparedEvent {
  metadata: MembershipEventMetadataWire;
  eventId: string;
  actorDeviceId: string;
  canonicalEnvelope: Uint8Array;
  observedHash?: string;
}

function toHex(bytes: Uint8Array): string {
  let result = '';
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0');
  return result;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function textBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function actorSequenceKey(value: bigint): string {
  return value.toString(10).padStart(20, '0');
}

function validateScope(workspaceId: string, establishmentId: string): void {
  if (!workspaceId.trim() || !establishmentId.trim()) {
    throw new MembershipRepositoryError('Workspace and establishment scope are required.', 'invalid_scope');
  }
}

function validateCursor(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MembershipRepositoryError(`${label} must be a non-negative safe integer.`, 'invalid_cursor');
  }
}

function copyAnchor(anchor: MembershipTrustedAnchorWire): MembershipTrustedAnchorWire {
  return {
    workspaceId: anchor.workspaceId.slice(),
    establishmentId: anchor.establishmentId.slice(),
    ownerDeviceId: anchor.ownerDeviceId.slice(),
    ownerPublicKey: anchor.ownerPublicKey.slice(),
  };
}

function sameAnchor(a: MembershipAnchorRecord, b: MembershipTrustedAnchorWire): boolean {
  return equalBytes(a.workspaceIdBytes, b.workspaceId)
    && equalBytes(a.establishmentIdBytes, b.establishmentId)
    && equalBytes(a.ownerDeviceId, b.ownerDeviceId)
    && equalBytes(a.ownerPublicKey, b.ownerPublicKey);
}

function anchorWire(anchor: MembershipAnchorRecord): MembershipTrustedAnchorWire {
  return {
    workspaceId: anchor.workspaceIdBytes.slice(),
    establishmentId: anchor.establishmentIdBytes.slice(),
    ownerDeviceId: anchor.ownerDeviceId.slice(),
    ownerPublicKey: anchor.ownerPublicKey.slice(),
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new MembershipRepositoryError('WebCrypto SHA-256 is unavailable; refusing to persist an unverified envelope.', 'crypto_unavailable');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return toHex(new Uint8Array(digest));
}

/**
 * Durable IndexedDB repository for the Rust-authoritative membership ledger.
 * The transaction factory must enforce strict durability for readwrite mode.
 */
export class IndexedDbMembershipRepository {
  constructor(
    private readonly createTransaction: (
      stores: string[],
      mode: 'readonly' | 'readwrite',
    ) => Promise<IDBTransaction>,
  ) {}

  /**
   * Provisioning is an explicit local trust operation. Replicated envelopes
   * never call this method and cannot replace an established trusted anchor.
   */
  async provisionTrustedAnchor(
    workspaceId: string,
    establishmentId: string,
    anchor: MembershipTrustedAnchorWire,
  ): Promise<void> {
    validateScope(workspaceId, establishmentId);
    if (!equalBytes(anchor.workspaceId, textBytes(workspaceId))
      || !equalBytes(anchor.establishmentId, textBytes(establishmentId))) {
      throw new MembershipRepositoryError('Trusted anchor scope does not match its storage key.', 'anchor_scope_mismatch');
    }
    if (anchor.ownerPublicKey.length !== 65 || anchor.ownerDeviceId.length === 0) {
      throw new MembershipRepositoryError('Trusted anchor owner identity is malformed.', 'invalid_anchor');
    }

    const tx = await this.createTransaction(['membershipAnchors', 'membershipEvaluationState'], 'readwrite');
    const completion = waitForTransactionCompletion(tx, 'provisionTrustedMembershipAnchor');
    const anchorStore = tx.objectStore('membershipAnchors');
    const request = anchorStore.get([workspaceId, establishmentId]);
    let conflict: Error | undefined;
    request.onsuccess = () => {
      const current = request.result as MembershipAnchorRecord | undefined;
      if (current) {
        if (!sameAnchor(current, anchor)) {
          conflict = new MembershipRepositoryError(
            'A different trusted anchor is already provisioned. Anchor replacement requires an explicit recovery procedure.',
            'trusted_anchor_immutable',
          );
          tx.abort();
        }
        return;
      }
      const storedAnchor: MembershipAnchorRecord = {
        workspaceId,
        establishmentId,
        workspaceIdBytes: anchor.workspaceId.slice(),
        establishmentIdBytes: anchor.establishmentId.slice(),
        ownerDeviceId: anchor.ownerDeviceId.slice(),
        ownerPublicKey: anchor.ownerPublicKey.slice(),
        provisionedAt: new Date().toISOString(),
      };
      anchorStore.add(storedAnchor);
      tx.objectStore('membershipEvaluationState').add({
        workspaceId,
        establishmentId,
        revision: 0,
        frontierDigest: null,
        updatedAt: new Date().toISOString(),
      });
    };
    request.onerror = () => tx.abort();
    try {
      await completion;
    } catch (error) {
      throw conflict ?? error;
    }
  }

  async applyInboundPage(page: MembershipApplyPage): Promise<MembershipCommitReport> {
    validateScope(page.workspaceId, page.establishmentId);
    if (!page.peerId.trim()) {
      throw new MembershipRepositoryError('Peer identity is required.', 'invalid_peer');
    }
    validateCursor(page.expectedCursor, 'Expected cursor');
    validateCursor(page.nextCursor, 'Next cursor');
    if (page.nextCursor < page.expectedCursor) {
      throw new MembershipRepositoryError('Peer cursor cannot move backwards.', 'cursor_regression');
    }
    if (page.canonicalEnvelopes.length > MAX_EVENTS) {
      throw new MembershipRepositoryError('Inbound membership page exceeds 4096 events.', 'page_too_large');
    }
    return this.commitEnvelopes({
      workspaceId: page.workspaceId,
      establishmentId: page.establishmentId,
      envelopes: page.canonicalEnvelopes,
      peer: { peerId: page.peerId, expectedCursor: page.expectedCursor, nextCursor: page.nextCursor },
    });
  }

  /**
   * Persist an already-signed local event. Signing keys remain outside this
   * repository; Rust validates canonical bytes and the expected local actor.
   */
  async appendLocalEvent(input: {
    workspaceId: string;
    establishmentId: string;
    localDeviceId: string;
    expectedActorSequence: bigint;
    canonicalEnvelope: Uint8Array;
  }): Promise<MembershipCommitReport> {
    validateScope(input.workspaceId, input.establishmentId);
    if (!input.localDeviceId.trim() || input.expectedActorSequence < 1n) {
      throw new MembershipRepositoryError('Local actor identity and positive sequence are required.', 'invalid_local_actor');
    }
    const report = await this.commitEnvelopes({
      workspaceId: input.workspaceId,
      establishmentId: input.establishmentId,
      envelopes: [input.canonicalEnvelope],
      localActor: {
        deviceId: input.localDeviceId,
        expectedSequence: input.expectedActorSequence,
      },
    });
    return report;
  }

  private async readSnapshot(
    workspaceId: string,
    establishmentId: string,
    peerId?: string,
  ): Promise<Snapshot> {
    const tx = await this.createTransaction([...STORES], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'readMembershipSnapshot');
    const range = IDBKeyRange.bound(
      [workspaceId, establishmentId, ''],
      [workspaceId, establishmentId, '\uffff'],
    );
    const anchorRequest = tx.objectStore('membershipAnchors').get([workspaceId, establishmentId]);
    const eventsRequest = tx.objectStore('membershipEvents').getAll(range);
    const stateRequest = tx.objectStore('membershipEvaluationState').get([workspaceId, establishmentId]);
    const cursorRequest = peerId
      ? tx.objectStore('membershipPeerCursors').get([workspaceId, establishmentId, peerId])
      : undefined;

    const [anchor, events, state, cursor] = await Promise.all([
      requestResult<MembershipAnchorRecord | undefined>(anchorRequest),
      requestResult<MembershipEventRecord[]>(eventsRequest),
      requestResult<{ revision?: number } | undefined>(stateRequest),
      cursorRequest
        ? requestResult<MembershipPeerCursorRecord | undefined>(cursorRequest)
        : Promise.resolve(undefined),
    ]);
    await completion;
    if (!anchor) {
      throw new MembershipRepositoryError('No trusted membership anchor is provisioned for this establishment.', 'anchor_missing');
    }
    return {
      anchor,
      events,
      revision: state?.revision ?? 0,
      cursor: cursor?.cursor ?? 0,
    };
  }

  private async commitEnvelopes(input: {
    workspaceId: string;
    establishmentId: string;
    envelopes: readonly Uint8Array[];
    peer?: { peerId: string; expectedCursor: number; nextCursor: number };
    localActor?: { deviceId: string; expectedSequence: bigint };
  }): Promise<MembershipCommitReport> {
    for (let attempt = 0; attempt < MAX_COMMIT_RETRIES; attempt += 1) {
      const snapshot = await this.readSnapshot(
        input.workspaceId,
        input.establishmentId,
        input.peer?.peerId,
      );
      if (input.peer && snapshot.cursor !== input.peer.expectedCursor) {
        throw new MembershipRepositoryError('Peer cursor changed; the inbound page must be fetched again.', 'cursor_mismatch');
      }
      if (snapshot.events.length + input.envelopes.length > MAX_EVENTS) {
        throw new MembershipRepositoryError('Membership history exceeds the evaluator limit of 4096 events.', 'history_limit');
      }

      const prepared: PreparedEvent[] = [];
      for (const envelope of input.envelopes) {
        if (!(envelope instanceof Uint8Array) || envelope.length === 0 || envelope.length > MAX_EVENT_BYTES) {
          throw new MembershipRepositoryError('Each canonical envelope must contain 1–32768 bytes.', 'invalid_envelope');
        }
        const metadata = await inspectCanonicalMembershipEventWithWasm(envelope);
        if (!equalBytes(metadata.workspaceId, textBytes(input.workspaceId))
          || !equalBytes(metadata.establishmentId, textBytes(input.establishmentId))) {
          throw new MembershipRepositoryError('Canonical event belongs to a different workspace or establishment.', 'event_scope_mismatch');
        }
        prepared.push({
          metadata,
          eventId: toHex(metadata.eventId),
          actorDeviceId: toHex(metadata.actorDeviceId),
          canonicalEnvelope: envelope.slice(),
        });
      }

      if (input.localActor) {
        const local = prepared[0];
        if (!local || local.actorDeviceId !== input.localActor.deviceId
          || local.metadata.actorSequence !== input.localActor.expectedSequence) {
          throw new MembershipRepositoryError('Signed local event actor or sequence does not match the expected local identity.', 'local_actor_mismatch');
        }
        const actorEvents = snapshot.events
          .filter((event) => event.actorDeviceId === input.localActor!.deviceId)
          .sort((a, b) => a.actorSequence.localeCompare(b.actorSequence));
        const last = actorEvents.at(-1);
        const lastSequence = last ? BigInt(last.actorSequence) : 0n;
        if (actorEvents.length > 1 && actorEvents.at(-2)?.actorSequence === last?.actorSequence) {
          throw new MembershipRepositoryError('Local actor history already contains a sequence fork.', 'local_actor_fork');
        }
        if (input.localActor.expectedSequence !== lastSequence + 1n) {
          throw new MembershipRepositoryError('Local event sequence is not the next durable actor sequence.', 'local_sequence_mismatch');
        }
        const expectedPrevious = last?.eventId;
        const actualPrevious = local.metadata.previousActorEventId
          ? toHex(local.metadata.previousActorEventId)
          : undefined;
        if (expectedPrevious && actualPrevious !== expectedPrevious) {
          throw new MembershipRepositoryError('Local event does not extend the persisted actor chain.', 'local_chain_mismatch');
        }
        if (!expectedPrevious && actualPrevious) {
          throw new MembershipRepositoryError('First local event unexpectedly references a previous actor event.', 'local_chain_mismatch');
        }
      }

      const existingById = new Map(snapshot.events.map((event) => [event.eventId, event]));
      const uniqueNew = new Map<string, PreparedEvent>();
      const equivocations: Array<{
        eventId: string;
        actorDeviceId: string;
        observedEnvelope: Uint8Array;
        observedEnvelopeHash: string;
      }> = [];
      let duplicateEvents = 0;

      for (const item of prepared) {
        const existing = existingById.get(item.eventId) ?? uniqueNew.get(item.eventId);
        if (!existing) {
          uniqueNew.set(item.eventId, item);
          continue;
        }
        const existingBytes = 'canonicalEnvelope' in existing
          ? existing.canonicalEnvelope
          : existing.canonicalEnvelope;
        if (equalBytes(existingBytes, item.canonicalEnvelope)) {
          duplicateEvents += 1;
          continue;
        }
        const observedEnvelopeHash = await sha256Hex(item.canonicalEnvelope);
        item.observedHash = observedEnvelopeHash;
        equivocations.push({
          eventId: item.eventId,
          actorDeviceId: item.actorDeviceId,
          observedEnvelope: item.canonicalEnvelope,
          observedEnvelopeHash,
        });
      }

      const newEvents = [...uniqueNew.values()];
      const allEventRows: MembershipEventRecord[] = [
        ...snapshot.events,
        ...newEvents.map((item) => ({
          workspaceId: input.workspaceId,
          establishmentId: input.establishmentId,
          eventId: item.eventId,
          actorDeviceId: item.actorDeviceId,
          actorSequence: actorSequenceKey(item.metadata.actorSequence),
          previousActorEventId: item.metadata.previousActorEventId
            ? toHex(item.metadata.previousActorEventId)
            : null,
          eventKind: item.metadata.kind,
          canonicalEnvelope: item.canonicalEnvelope.slice(),
          evaluationStatus: 'pending' as const,
          receivedAt: new Date().toISOString(),
        })),
      ];
      const evaluation: MembershipEvaluationWire = await evaluateMembershipHistoryWithWasm({
        anchor: anchorWire(snapshot.anchor),
        canonicalEvents: allEventRows.map((event) => event.canonicalEnvelope),
      });
      const projection = buildMembershipProjection(
        evaluation,
        allEventRows.map((event) => hexToBytes(event.eventId)),
      );
      const equivocatedIds = new Set(equivocations.map((item) => item.eventId));
      const frozenDevices = new Set(equivocations.map((item) => item.actorDeviceId));
      for (const status of projection.eventStatuses) {
        if (equivocatedIds.has(status.eventId)) status.status = 'disputed';
      }
      for (const device of projection.registry) {
        if (frozenDevices.has(device.deviceId)) {
          // Local integrity overlay: Rust remains the authorization authority,
          // while this replica fails closed until the equivocation is resolved.
          (device as MembershipProjection['registry'][number] & { frozen?: boolean }).frozen = true;
        }
      }
      for (const item of equivocations) {
        projection.conflicts.push({
          conflictId: `equivocation:${item.eventId}:${item.observedEnvelopeHash}`,
          kind: 'actor_chain_fork',
          status: 'unresolved',
          eventIds: [item.eventId],
          deviceId: item.actorDeviceId,
        });
      }
      projection.conflicts.sort((a, b) => a.conflictId.localeCompare(b.conflictId));

      const statusById = new Map(projection.eventStatuses.map((item) => [item.eventId, item.status]));
      const eventRows = allEventRows.map((event) => ({
        ...event,
        evaluationStatus: statusById.get(event.eventId) ?? 'pending',
      }));
      const nextRevision = snapshot.revision + 1;
      const committed = await this.persistSnapshot({
        input,
        snapshot,
        eventRows,
        newEvents,
        equivocations,
        projection,
        nextRevision,
      });
      if (!committed) continue;
      return {
        insertedEvents: newEvents.length,
        duplicateEvents,
        equivocations: equivocations.length,
        revision: nextRevision,
        ...(input.peer ? { cursor: input.peer.nextCursor } : {}),
        projection,
      };
    }
    throw new MembershipRepositoryError(
      'Membership history changed repeatedly during evaluation; retry the operation.',
      'concurrent_write_exhausted',
    );
  }

  private async persistSnapshot(args: {
    input: {
      workspaceId: string;
      establishmentId: string;
      peer?: { peerId: string; expectedCursor: number; nextCursor: number };
    };
    snapshot: Snapshot;
    eventRows: MembershipEventRecord[];
    newEvents: PreparedEvent[];
    equivocations: Array<{
      eventId: string;
      actorDeviceId: string;
      observedEnvelope: Uint8Array;
      observedEnvelopeHash: string;
    }>;
    projection: MembershipProjection;
    nextRevision: number;
  }): Promise<boolean> {
    const stores = [...STORES];
    const tx = await this.createTransaction(stores, 'readwrite');
    const completion = waitForTransactionCompletion(tx, 'commitMembershipSnapshot');
    const { workspaceId, establishmentId } = args.input;
    const anchorRequest = tx.objectStore('membershipAnchors').get([workspaceId, establishmentId]);
    const stateRequest = tx.objectStore('membershipEvaluationState').get([workspaceId, establishmentId]);
    const cursorRequest = args.input.peer
      ? tx.objectStore('membershipPeerCursors').get([workspaceId, establishmentId, args.input.peer.peerId])
      : undefined;
    let ready = 0;
    let stale = false;
    let cursorConflict = false;
    let anchorConflict = false;

    const finishChecks = () => {
      ready += 1;
      const expected = args.input.peer ? 3 : 2;
      if (ready !== expected) return;
      const currentState = stateRequest.result as { revision?: number } | undefined;
      const currentAnchor = anchorRequest.result as MembershipAnchorRecord | undefined;
      if ((currentState?.revision ?? 0) !== args.snapshot.revision) stale = true;
      if (!currentAnchor || !sameAnchor(currentAnchor, anchorWire(args.snapshot.anchor))) anchorConflict = true;
      if (args.input.peer) {
        const currentCursor = cursorRequest?.result as MembershipPeerCursorRecord | undefined;
        if ((currentCursor?.cursor ?? 0) !== args.input.peer.expectedCursor) cursorConflict = true;
      }
      if (stale || anchorConflict || cursorConflict) {
        tx.abort();
        return;
      }
      const registryStore = tx.objectStore('membershipRegistry');
      const conflictsStore = tx.objectStore('membershipConflicts');
      const registryRange = IDBKeyRange.bound(
        [workspaceId, establishmentId, ''],
        [workspaceId, establishmentId, '\uffff'],
      );
      const conflictRange = IDBKeyRange.bound(
        [workspaceId, establishmentId, ''],
        [workspaceId, establishmentId, '\uffff'],
      );
      const registryKeys = registryStore.getAllKeys(registryRange);
      const conflictKeys = conflictsStore.getAllKeys(conflictRange);
      let cleanupReady = 0;
      const cleanupAndWrite = () => {
        cleanupReady += 1;
        if (cleanupReady !== 2) return;
        for (const key of registryKeys.result) registryStore.delete(key);
        for (const key of conflictKeys.result) conflictsStore.delete(key);
        const eventStore = tx.objectStore('membershipEvents');
        for (const row of args.eventRows) eventStore.put(row);
        for (const row of args.projection.registry) {
          registryStore.put({
            workspaceId,
            establishmentId,
            ...row,
            status: (row as typeof row & { frozen?: boolean }).frozen ? 'frozen' : row.status,
            updatedAt: new Date().toISOString(),
          });
        }
        for (const row of args.projection.conflicts) {
          conflictsStore.put({
            workspaceId,
            establishmentId,
            ...row,
            updatedAt: new Date().toISOString(),
          });
        }
        const stateStore = tx.objectStore('membershipEvaluationState');
        stateStore.put({
          workspaceId,
          establishmentId,
          revision: args.nextRevision,
          frontierDigest: args.projection.frontierDigest.slice(),
          frontier: args.projection.frontier,
          updatedAt: new Date().toISOString(),
        });
        for (const item of args.equivocations) {
          tx.objectStore('membershipEventEquivocations').put({
            workspaceId,
            establishmentId,
            eventId: item.eventId,
            observedEnvelopeHash: item.observedEnvelopeHash,
            actorDeviceId: item.actorDeviceId,
            observedEnvelope: item.observedEnvelope.slice(),
            detectedAt: new Date().toISOString(),
          });
        }
        if (args.input.peer) {
          tx.objectStore('membershipPeerCursors').put({
            workspaceId,
            establishmentId,
            peerId: args.input.peer.peerId,
            cursor: args.input.peer.nextCursor,
            updatedAt: new Date().toISOString(),
          } satisfies MembershipPeerCursorRecord);
        }
      };
      registryKeys.onsuccess = cleanupAndWrite;
      conflictKeys.onsuccess = cleanupAndWrite;
      registryKeys.onerror = () => tx.abort();
      conflictKeys.onerror = () => tx.abort();
    };
    anchorRequest.onsuccess = finishChecks;
    stateRequest.onsuccess = finishChecks;
    if (cursorRequest) cursorRequest.onsuccess = finishChecks;
    anchorRequest.onerror = () => tx.abort();
    stateRequest.onerror = () => tx.abort();
    if (cursorRequest) cursorRequest.onerror = () => tx.abort();

    try {
      await completion;
      return true;
    } catch (error) {
      if (cursorConflict) {
        throw new MembershipRepositoryError('Peer cursor changed while committing the page.', 'cursor_mismatch');
      }
      if (anchorConflict) {
        throw new MembershipRepositoryError('Trusted anchor changed during membership evaluation.', 'anchor_changed');
      }
      if (stale) return false;
      throw error;
    }
  }
}

function requestResult<T>(request: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB membership read failed.'));
  });
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) {
    throw new MembershipRepositoryError('Invalid persisted event identifier.', 'invalid_event_id');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
