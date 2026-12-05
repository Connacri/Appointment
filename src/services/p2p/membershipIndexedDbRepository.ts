import { waitForTransactionCompletion } from '../../db/indexedDbTransaction';
import { indexedDb } from '../../db/indexedDb';
import {
  evaluateMembershipHistoryWithWasm,
  inspectCanonicalMembershipEventWithWasm,
} from './membershipWasmAdapter';
import { MembershipWasmProtocolError } from './membershipWasmCodec';
import { buildMembershipProjection } from './membershipProjection';
import type {
  MembershipEvaluationRequestWire,
  MembershipEvaluationWire,
  MembershipEventMetadataWire,
} from './membershipWasmCodec';

const MAX_EVENTS = 4096;
const MAX_PAGE_EVENTS = 500;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_EVENT_BYTES = 32 * 1024;
const ZERO_DIGEST = new Uint8Array(32);
const STORES = [
  'membershipAnchors', 'membershipEvents', 'membershipRegistry',
  'membershipConflicts', 'membershipPeerCursors', 'membershipEvaluationState',
  'membershipEventEquivocations', 'membershipAdmissionSessions',
] as const;

export type MembershipAnchorSource = 'local_creation' | 'authenticated_recovery' | 'authenticated_admission';
export type MembershipEventStatus = 'accepted' | 'pending' | 'disputed' | 'rejected';
export type MembershipConflictKind = 'disputed_event' | 'actor_chain_fork' | 'administrator_fork';

export interface MembershipAnchorRecord {
  workspaceId: string;
  establishmentId: string;
  workspaceIdBytes: Uint8Array;
  establishmentIdBytes: Uint8Array;
  ownerDeviceId: Uint8Array;
  ownerPublicKey: Uint8Array;
  anchorSource: MembershipAnchorSource;
  createdAt: string;
}

export type MembershipAdmissionSessionState =
  | 'approved' | 'proof_sent' | 'grant_received' | 'history_importing'
  | 'history_verified' | 'ack_pending' | 'completed'
  | 'cancelled' | 'expired' | 'revoked';

/** Public, non-secret recovery metadata. Never add private or ephemeral session material. */
export interface MembershipAdmissionSessionRecord {
  workspaceId: string;
  establishmentId: string;
  eventId: string;
  inviterDeviceId: string;
  joiningDeviceId: string;
  ownerDeviceId: Uint8Array;
  ownerPublicKey: Uint8Array;
  targetPublicKey: Uint8Array;
  expiresAtMs: number;
  state: MembershipAdmissionSessionState;
  stateVersion: number;
  importedEventIds: string[];
  manifestRevision: number | null;
  manifestEventIds: string[];
  manifestFrontierDigest: Uint8Array | null;
  createdAt: string;
  updatedAt: string;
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
  evaluationStatus: MembershipEventStatus;
  receivedFromPeer: string | null;
  receivedAt: string;
  /** Delivery metadata is mutable; the canonical membership envelope remains append-only. */
  admissionDeliveryStatus?: 'pending' | 'acknowledged';
  admissionTargetDeviceId?: string;
  admissionDeliveryCreatedAt?: string;
  admissionDeliveryAcknowledgedAt?: string;
}
export interface MembershipRegistryRecord {
  workspaceId: string;
  establishmentId: string;
  deviceId: string;
  publicKey: Uint8Array;
  role: number;
  capabilities: string;
  status: 'active' | 'revoked';
  admissionEventId: string;
  revocationEventId: string | null;
}
export interface MembershipConflictRecord {
  workspaceId: string;
  establishmentId: string;
  conflictId: string;
  conflictKind: MembershipConflictKind;
  conflictingEventIds: string[];
  commonAncestorFrontier: Array<{ deviceId: Uint8Array; sequence: string }>;
  status: 'open';
  resolutionEventId: null;
}
export interface MembershipEvaluationStateRecord {
  workspaceId: string;
  establishmentId: string;
  revision: number;
  frontierDigest: Uint8Array;
  recoveryPublicKey: Uint8Array | null;
  causalFrontier: Array<{ deviceId: Uint8Array; sequence: string }>;
  evaluatedAt: string;
}
export interface MembershipEventEquivocationRecord {
  workspaceId: string;
  establishmentId: string;
  eventId: string;
  observedEnvelopeHash: string;
  observedEnvelope: Uint8Array;
  receivedFromPeer: string | null;
  receivedAt: string;
}
export interface MembershipApplyReport {
  appendedEvents: number;
  acceptedEvents: number;
  pendingEvents: number;
  disputedEvents: number;
  rejectedEvents: number;
}
export interface MembershipInboundBatch {
  workspaceId: string;
  establishmentId: string;
  peerId: string;
  expectedCursor: number;
  nextCursor: number;
  canonicalEnvelopes: readonly Uint8Array[];
}
export interface MembershipStoredSnapshot {
  anchor: MembershipAnchorRecord;
  evaluationState: MembershipEvaluationStateRecord;
}

export interface MembershipPeerAuthorizationSnapshot {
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

type TransactionFactory = (names: string[], mode: 'readonly' | 'readwrite') => Promise<IDBTransaction>;
type Evaluator = (request: MembershipEvaluationRequestWire) => Promise<MembershipEvaluationWire>;
type Inspector = (envelope: Uint8Array) => Promise<MembershipEventMetadataWire>;

interface Snapshot {
  anchor: MembershipAnchorRecord;
  state: MembershipEvaluationStateRecord;
  events: MembershipEventRecord[];
  equivocations: MembershipEventEquivocationRecord[];
  peerCursor: number;
}
interface Plan {
  eventRows: MembershipEventRecord[];
  newEquivocations: MembershipEventEquivocationRecord[];
  registry: MembershipRegistryRecord[];
  conflicts: MembershipConflictRecord[];
  state: MembershipEvaluationStateRecord;
  clearConflicts: boolean;
  missingGenesis: boolean;
  report: MembershipApplyReport;
}
class ConcurrentWriteError extends Error {}
class CursorMismatchError extends Error {}
class AnchorChangedError extends Error {}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB membership request failed.'));
  });
}
async function awaitTransaction<T>(completion: Promise<void>, work: Promise<T>): Promise<T> {
  try {
    const value = await work;
    await completion;
    return value;
  } catch (error) {
    await completion.catch(() => undefined);
    throw error;
  }
}
function utf8(value: string): Uint8Array { return new TextEncoder().encode(value); }
function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function fromHex(value: string): Uint8Array {
  if (value.length % 2 || !/^[0-9a-f]*$/.test(value)) throw new Error('Invalid stored membership event ID.');
  return Uint8Array.from(value.match(/.{2}/g) ?? [], (part) => Number.parseInt(part, 16));
}
function sequenceIndexKey(sequence: bigint): string {
  const value = sequence.toString();
  if (value.length > 20) throw new Error('Membership actor sequence exceeds the u64 bound.');
  return value.padStart(20, '0');
}
function sameAnchorRecord(a: MembershipAnchorRecord, b: MembershipAnchorRecord): boolean {
  return equalBytes(a.workspaceIdBytes, b.workspaceIdBytes)
    && equalBytes(a.establishmentIdBytes, b.establishmentIdBytes)
    && equalBytes(a.ownerDeviceId, b.ownerDeviceId)
    && equalBytes(a.ownerPublicKey, b.ownerPublicKey);
}
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
function range(workspaceId: string, establishmentId: string): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId, establishmentId, ''], [workspaceId, establishmentId, '\uffff']);
}
function validateScope(workspaceId: string, establishmentId: string): void {
  const w = utf8(workspaceId), e = utf8(establishmentId);
  if (!w.length || w.length > 256 || !e.length || e.length > 256) {
    throw new Error('Membership workspace and establishment IDs must contain 1–256 UTF-8 bytes.');
  }
}
function missingGenesis(error: unknown): boolean {
  return error instanceof MembershipWasmProtocolError && error.code === 7 && error.detail === 6;
}
function reportZero(): MembershipApplyReport {
  return { appendedEvents: 0, acceptedEvents: 0, pendingEvents: 0, disputedEvents: 0, rejectedEvents: 0 };
}
async function sha256(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto SHA-256 unavailable; refusing equivocation write.');
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return toHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', copy.buffer)));
}

/**
 * Durable IndexedDB membership ledger. Rust owns canonical decoding and all
 * historical authorization decisions; this class owns persistence/projections.
 */
export class MembershipIndexedDbRepository {
  constructor(
    private readonly createTransaction: TransactionFactory,
    private readonly evaluate: Evaluator = evaluateMembershipHistoryWithWasm,
    private readonly inspect: Inspector = inspectCanonicalMembershipEventWithWasm,
  ) {}

  /** Atomically pin the first-contact Genesis anchor and create its recovery record. */
  public async beginAdmissionSession(input: {
    workspaceId: string; establishmentId: string; eventId: Uint8Array;
    inviterDeviceId: Uint8Array; joiningDeviceId: Uint8Array;
    ownerDeviceId: Uint8Array; ownerPublicKey: Uint8Array; targetPublicKey: Uint8Array;
    expiresAtMs: number; nowMs?: number;
  }): Promise<MembershipAdmissionSessionRecord> {
    const { workspaceId, establishmentId, eventId, inviterDeviceId, joiningDeviceId,
      ownerDeviceId, ownerPublicKey, targetPublicKey, expiresAtMs } = input;
    validateScope(workspaceId, establishmentId);
    const nowMs = input.nowMs ?? Date.now();
    if (eventId.length !== 32 || !inviterDeviceId.length || inviterDeviceId.length > 256
      || !joiningDeviceId.length || joiningDeviceId.length > 256
      || !ownerDeviceId.length || ownerDeviceId.length > 256
      || equalBytes(inviterDeviceId, joiningDeviceId) || equalBytes(ownerDeviceId, joiningDeviceId)
      || ownerPublicKey.length !== 65 || ownerPublicKey[0] !== 4
      || targetPublicKey.length !== 65 || targetPublicKey[0] !== 4
      || !Number.isSafeInteger(nowMs) || nowMs < 0
      || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs
      || expiresAtMs - nowMs > 5 * 60 * 1000) {
      throw new Error('Invalid durable membership admission session metadata.');
    }
    try {
      await this.evaluate({ anchor: {
        workspaceId: utf8(workspaceId), establishmentId: utf8(establishmentId),
        ownerDeviceId: new Uint8Array(ownerDeviceId), ownerPublicKey: new Uint8Array(ownerPublicKey),
      }, canonicalEvents: [] });
      throw new Error('Empty membership history unexpectedly evaluated without Genesis.');
    } catch (error) {
      if (!missingGenesis(error)) throw error;
    }
    const eventIdHex = toHex(eventId);
    const inviterHex = toHex(inviterDeviceId);
    const joiningHex = toHex(joiningDeviceId);
    const key: IDBValidKey = [workspaceId, establishmentId, eventIdHex];
    const tx = await this.createTransaction([
      'membershipAnchors', 'membershipEvaluationState', 'membershipEvents',
      'membershipEventEquivocations', 'membershipAdmissionSessions',
    ], 'readwrite');
    const completion = waitForTransactionCompletion(tx, 'beginMembershipAdmissionSession');
    const anchorStore = tx.objectStore('membershipAnchors');
    const stateStore = tx.objectStore('membershipEvaluationState');
    const sessionStore = tx.objectStore('membershipAdmissionSessions');
    const anchorRequest = anchorStore.get([workspaceId, establishmentId]);
    const stateRequest = stateStore.get([workspaceId, establishmentId]);
    const sessionRequest = sessionStore.get(key);
    const eventsCountRequest = tx.objectStore('membershipEvents').count(range(workspaceId, establishmentId));
    const equivocationsCountRequest = tx.objectStore('membershipEventEquivocations').index('workspaceEvent')
      .count(IDBKeyRange.bound([workspaceId, establishmentId, ''], [workspaceId, establishmentId, '\\uffff']));
    let ready = 0;
    let existingAnchor: MembershipAnchorRecord | undefined;
    let existingState: MembershipEvaluationStateRecord | undefined;
    let existingSession: MembershipAdmissionSessionRecord | undefined;
    let eventCount = 0;
    let equivocationCount = 0;
    let result: MembershipAdmissionSessionRecord | undefined;
    let validationError: Error | undefined;
    const abortWith = (error: Error) => { validationError = error; try { tx.abort(); } catch {} };
    const apply = () => {
      if (ready !== 5 || validationError) return;
      if (existingSession) {
        const exact = existingSession.eventId === eventIdHex
          && existingSession.inviterDeviceId === inviterHex
          && existingSession.joiningDeviceId === joiningHex
          && existingSession.expiresAtMs === expiresAtMs
          && equalBytes(existingSession.ownerDeviceId, ownerDeviceId)
          && equalBytes(existingSession.ownerPublicKey, ownerPublicKey)
          && equalBytes(existingSession.targetPublicKey, targetPublicKey);
        if (!exact || !existingAnchor || !existingState
          || existingAnchor.anchorSource !== 'authenticated_admission'
          || !equalBytes(existingAnchor.ownerDeviceId, ownerDeviceId)
          || !equalBytes(existingAnchor.ownerPublicKey, ownerPublicKey)) {
          abortWith(new Error('Admission session retry does not match its immutable event, identity or trusted anchor.'));
          return;
        }
        result = existingSession;
        return;
      }
      if (existingAnchor || existingState) {
        abortWith(new Error('Trusted anchor/evaluation state already exists without this exact admission session; refusing implicit adoption.'));
        return;
      }
      if (eventCount > 0 || equivocationCount > 0) {
        abortWith(new Error('Unanchored membership events exist; refusing admission bootstrap.'));
        return;
      }
      const timestamp = new Date(nowMs).toISOString();
      const session: MembershipAdmissionSessionRecord = {
        workspaceId, establishmentId, eventId: eventIdHex,
        inviterDeviceId: inviterHex, joiningDeviceId: joiningHex,
        ownerDeviceId: new Uint8Array(ownerDeviceId), ownerPublicKey: new Uint8Array(ownerPublicKey),
        targetPublicKey: new Uint8Array(targetPublicKey), expiresAtMs,
        state: 'approved', stateVersion: 1, importedEventIds: [],
        manifestRevision: null, manifestEventIds: [], manifestFrontierDigest: null,
        createdAt: timestamp, updatedAt: timestamp,
      };
      anchorStore.add({
        workspaceId, establishmentId, workspaceIdBytes: utf8(workspaceId),
        establishmentIdBytes: utf8(establishmentId), ownerDeviceId: new Uint8Array(ownerDeviceId),
        ownerPublicKey: new Uint8Array(ownerPublicKey), anchorSource: 'authenticated_admission',
        createdAt: timestamp,
      } satisfies MembershipAnchorRecord);
      stateStore.add({
        workspaceId, establishmentId, revision: 0, frontierDigest: ZERO_DIGEST.slice(),
        recoveryPublicKey: null, causalFrontier: [], evaluatedAt: timestamp,
      } satisfies MembershipEvaluationStateRecord);
      sessionStore.add(session);
      result = session;
    };
    anchorRequest.onsuccess = () => { existingAnchor = anchorRequest.result as MembershipAnchorRecord | undefined; ready += 1; apply(); };
    stateRequest.onsuccess = () => { existingState = stateRequest.result as MembershipEvaluationStateRecord | undefined; ready += 1; apply(); };
    sessionRequest.onsuccess = () => { existingSession = sessionRequest.result as MembershipAdmissionSessionRecord | undefined; ready += 1; apply(); };
    eventsCountRequest.onsuccess = () => { eventCount = eventsCountRequest.result; ready += 1; apply(); };
    equivocationsCountRequest.onsuccess = () => { equivocationCount = equivocationsCountRequest.result; ready += 1; apply(); };
    anchorRequest.onerror = () => abortWith(anchorRequest.error ?? new Error('Admission anchor read failed.'));
    stateRequest.onerror = () => abortWith(stateRequest.error ?? new Error('Admission evaluation-state read failed.'));
    sessionRequest.onerror = () => abortWith(sessionRequest.error ?? new Error('Admission session read failed.'));
    eventsCountRequest.onerror = () => abortWith(eventsCountRequest.error ?? new Error('Admission event count failed.'));
    equivocationsCountRequest.onerror = () => abortWith(equivocationsCountRequest.error ?? new Error('Admission equivocation count failed.'));
    try { await completion; } catch (error) { if (validationError) throw validationError; throw error; }
    if (!result) throw new Error('Admission session transaction completed without a durable session record.');
    return result;
  }

  /** Enumerate this device's establishment-scoped admission checkpoints after restart. */
  public async listAdmissionSessions(
    workspaceId: string,
    establishmentId: string,
    joiningDeviceId: Uint8Array,
    limit = 16,
  ): Promise<MembershipAdmissionSessionRecord[]> {
    validateScope(workspaceId, establishmentId);
    if (!joiningDeviceId.length || joiningDeviceId.length > 256
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
      throw new Error('Invalid membership admission session enumeration request.');
    }
    const tx = await this.createTransaction(['membershipAdmissionSessions'], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'listMembershipAdmissionSessions');
    const rows = await awaitTransaction(completion, requestResult(
      tx.objectStore('membershipAdmissionSessions').getAll(range(workspaceId, establishmentId)),
    )) as MembershipAdmissionSessionRecord[];
    return rows
      .filter((row) => row.joiningDeviceId === toHex(joiningDeviceId))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, limit);
  }

  public async getAdmissionSession(
    workspaceId: string, establishmentId: string, eventId: Uint8Array,
  ): Promise<MembershipAdmissionSessionRecord | undefined> {
    validateScope(workspaceId, establishmentId);
    if (eventId.length !== 32) throw new Error('Admission session lookup requires a 32-byte event ID.');
    const tx = await this.createTransaction(['membershipAdmissionSessions'], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'getMembershipAdmissionSession');
    return await awaitTransaction(completion, requestResult(
      tx.objectStore('membershipAdmissionSessions').get([workspaceId, establishmentId, toHex(eventId)]),
    )) as MembershipAdmissionSessionRecord | undefined;
  }

  /** Compare-and-swap state transition with idempotent page-ID accumulation. */
  public async transitionAdmissionSession(input: {
    workspaceId: string; establishmentId: string; eventId: Uint8Array;
    expectedState: MembershipAdmissionSessionState; nextState: MembershipAdmissionSessionState;
    importedEventIds?: readonly string[];
    manifest?: { revision: number; eventIds: readonly string[]; frontierDigest: Uint8Array };
    nowMs?: number;
  }): Promise<MembershipAdmissionSessionRecord> {
    validateScope(input.workspaceId, input.establishmentId);
    if (input.eventId.length !== 32) throw new Error('Admission session transition requires a 32-byte event ID.');
    const validIds = (ids: readonly string[]) => ids.every((id) => /^[0-9a-f]{64}$/.test(id));
    if (input.importedEventIds && (!validIds(input.importedEventIds) || input.importedEventIds.length > MAX_EVENTS)) {
      throw new Error('Admission session imported event IDs are malformed or exceed bounds.');
    }
    if (input.manifest && (!Number.isSafeInteger(input.manifest.revision) || input.manifest.revision < 1
      || input.manifest.frontierDigest.length !== 32 || input.manifest.eventIds.length < 1
      || input.manifest.eventIds.length > MAX_EVENTS || !validIds(input.manifest.eventIds)
      || !input.manifest.eventIds.includes(toHex(input.eventId)))) {
      throw new Error('Admission session history manifest metadata is invalid.');
    }
    const terminal = new Set<MembershipAdmissionSessionState>(['completed', 'cancelled', 'expired', 'revoked']);
    const transitions: Record<MembershipAdmissionSessionState, readonly MembershipAdmissionSessionState[]> = {
      approved: ['proof_sent', 'cancelled', 'expired', 'revoked'],
      proof_sent: ['grant_received', 'cancelled', 'expired', 'revoked'],
      grant_received: ['history_importing', 'history_verified', 'cancelled', 'expired', 'revoked'],
      history_importing: ['history_importing', 'history_verified', 'cancelled', 'expired', 'revoked'],
      history_verified: ['ack_pending', 'cancelled', 'expired', 'revoked'],
      ack_pending: ['completed', 'cancelled', 'expired', 'revoked'],
      completed: [], cancelled: [], expired: [], revoked: [],
    };
    const tx = await this.createTransaction(['membershipAdmissionSessions'], 'readwrite');
    const completion = waitForTransactionCompletion(tx, 'transitionMembershipAdmissionSession');
    const store = tx.objectStore('membershipAdmissionSessions');
    const request = store.get([input.workspaceId, input.establishmentId, toHex(input.eventId)]);
    let result: MembershipAdmissionSessionRecord | undefined;
    let validationError: Error | undefined;
    request.onsuccess = () => {
      const current = request.result as MembershipAdmissionSessionRecord | undefined;
      if (!current) {
        validationError = new Error('Durable membership admission session does not exist.');
        try { tx.abort(); } catch {}
        return;
      }
      const nowMs = input.nowMs ?? Date.now();
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
        validationError = new Error('Admission session transition timestamp is invalid.');
        try { tx.abort(); } catch {}
        return;
      }
      if (!terminal.has(current.state) && nowMs >= current.expiresAtMs
        && input.nextState !== 'expired' && input.nextState !== 'revoked'
        && input.nextState !== 'cancelled') {
        validationError = new Error('Membership admission session has expired.');
        try { tx.abort(); } catch {}
        return;
      }
      if (current.state === input.nextState) {
        if (terminal.has(current.state)) {
          if ((input.importedEventIds?.length ?? 0) > 0 || input.manifest) {
            validationError = new Error('Terminal membership admission sessions are immutable.');
            try { tx.abort(); } catch {}
            return;
          }
          result = current;
          return;
        }
        const merged = [...new Set([...(current.importedEventIds ?? []), ...(input.importedEventIds ?? [])])].sort();
        if (merged.length > MAX_EVENTS) {
          validationError = new Error('Admission imported event set exceeds bounds.');
          try { tx.abort(); } catch {}
          return;
        }
        if (input.manifest && (current.state === 'history_verified' || current.state === 'ack_pending')) {
          const expectedIds = [...input.manifest.eventIds].sort();
          const manifestMatchesImported = expectedIds.length === merged.length
            && expectedIds.every((id, index) => id === merged[index]);
          const sameRevision = current.manifestRevision === input.manifest.revision;
          if (!manifestMatchesImported || current.manifestRevision === null
            || input.manifest.revision < current.manifestRevision
            || (sameRevision && (!current.manifestFrontierDigest
              || !equalBytes(current.manifestFrontierDigest, input.manifest.frontierDigest)
              || expectedIds.length !== current.manifestEventIds.length
              || expectedIds.some((id, index) => id !== current.manifestEventIds[index])))) {
            validationError = new Error('Admission manifest is stale or does not match the fully imported event set.');
            try { tx.abort(); } catch {}
            return;
          }
          if (!sameRevision) {
            current.manifestRevision = input.manifest.revision;
            current.manifestEventIds = expectedIds;
            current.manifestFrontierDigest = new Uint8Array(input.manifest.frontierDigest);
            current.stateVersion += 1;
            current.updatedAt = new Date(nowMs).toISOString();
            store.put(current);
          }
        }
        if (merged.length !== (current.importedEventIds ?? []).length
          || merged.some((id, index) => id !== current.importedEventIds[index])) {
          current.importedEventIds = merged;
          current.stateVersion += 1;
          current.updatedAt = new Date(nowMs).toISOString();
          store.put(current);
        }
        result = current;
        return;
      }
      if (terminal.has(current.state) || current.state !== input.expectedState
        || !transitions[current.state].includes(input.nextState)) {
        validationError = new Error('Invalid or stale membership admission state transition.');
        try { tx.abort(); } catch {}
        return;
      }
      const merged = [...new Set([...(current.importedEventIds ?? []), ...(input.importedEventIds ?? [])])].sort();
      if (merged.length > MAX_EVENTS) {
        validationError = new Error('Admission imported event set exceeds bounds.');
        try { tx.abort(); } catch {}
        return;
      }
      if (input.nextState === 'history_verified') {
        if (!input.manifest || !input.manifest.eventIds.includes(toHex(input.eventId))
          || merged.length !== input.manifest.eventIds.length) {
          validationError = new Error('Admission history cannot be verified before its full manifest is imported.');
          try { tx.abort(); } catch {}
          return;
        }
        const expectedIds = [...input.manifest.eventIds].sort();
        if (new Set(expectedIds).size !== expectedIds.length
          || merged.some((id, index) => id !== expectedIds[index])) {
          validationError = new Error('Admission imported event set does not match the exact history manifest.');
          try { tx.abort(); } catch {}
          return;
        }
        current.manifestRevision = input.manifest.revision;
        current.manifestEventIds = expectedIds;
        current.manifestFrontierDigest = new Uint8Array(input.manifest.frontierDigest);
      }
      current.importedEventIds = merged;
      current.state = input.nextState;
      current.stateVersion += 1;
      current.updatedAt = new Date(nowMs).toISOString();
      store.put(current);
      result = current;
    };
    request.onerror = () => {
      validationError = request.error ?? new Error('Admission session state read failed.');
      try { tx.abort(); } catch {}
    };
    try { await completion; } catch (error) { if (validationError) throw validationError; throw error; }
    if (!result) throw new Error('Admission state transition completed without a durable record.');
    return result;
  }

  /** Provision the external trust root. Existing anchors cannot be silently replaced. */
  public async storeTrustedAnchor(
    workspaceId: string,
    establishmentId: string,
    ownerDeviceId: Uint8Array,
    ownerPublicKey: Uint8Array,
    source: MembershipAnchorSource,
  ): Promise<void> {
    validateScope(workspaceId, establishmentId);
    if (!ownerDeviceId.length || ownerDeviceId.length > 256 || ownerPublicKey.length !== 65) {
      throw new Error('Invalid trusted membership owner identity or P-256 public key.');
    }
    if (source !== 'local_creation' && source !== 'authenticated_recovery' && source !== 'authenticated_admission') {
      throw new Error('Unknown trusted membership anchor provenance.');
    }
    const anchorWire = {
      workspaceId: utf8(workspaceId), establishmentId: utf8(establishmentId),
      ownerDeviceId: new Uint8Array(ownerDeviceId), ownerPublicKey: new Uint8Array(ownerPublicKey),
    };
    try {
      await this.evaluate({ anchor: anchorWire, canonicalEvents: [] });
      throw new Error('Empty membership history unexpectedly evaluated without Genesis.');
    } catch (error) {
      if (!missingGenesis(error)) throw error;
    }

    const tx = await this.createTransaction([
      'membershipAnchors', 'membershipEvaluationState', 'membershipEvents',
      'membershipEventEquivocations',
    ], 'readwrite');
    const completion = waitForTransactionCompletion(tx, 'storeTrustedMembershipAnchor');
    const anchorStore = tx.objectStore('membershipAnchors');
    const stateStore = tx.objectStore('membershipEvaluationState');
    const key: IDBValidKey = [workspaceId, establishmentId];
    const anchorRequest = anchorStore.get(key);
    const stateRequest = stateStore.get(key);
    const eventsCountRequest = tx.objectStore('membershipEvents').count(range(workspaceId, establishmentId));
    const equivocationsCountRequest = tx.objectStore('membershipEventEquivocations').index('workspaceEvent')
      .count(IDBKeyRange.bound([workspaceId, establishmentId, ''], [workspaceId, establishmentId, '\uffff']));
    let ready = 0;
    let existingAnchor: MembershipAnchorRecord | undefined;
    let existingState: MembershipEvaluationStateRecord | undefined;
    let existingEventCount = 0;
    let existingEquivocationCount = 0;
    let validationError: Error | undefined;
    const abortWith = (error: Error) => { validationError = error; try { tx.abort(); } catch {} };
    const apply = () => {
      if (ready !== 4 || validationError) return;
      if (existingAnchor) {
        if (!equalBytes(existingAnchor.workspaceIdBytes, utf8(workspaceId))
          || !equalBytes(existingAnchor.establishmentIdBytes, utf8(establishmentId))
          || !equalBytes(existingAnchor.ownerDeviceId, ownerDeviceId)
          || !equalBytes(existingAnchor.ownerPublicKey, ownerPublicKey)) {
          abortWith(new Error('Trusted Genesis anchor already exists; authenticated recovery is required.'));
          return;
        }
        if (!existingState) abortWith(new Error('Trusted anchor exists without evaluation state; refusing implicit repair.'));
        return;
      }
      if (existingState) {
        abortWith(new Error('Orphan membership evaluation state exists without a trusted anchor.'));
        return;
      }
      if ((existingEventCount ?? 0) > 0 || (existingEquivocationCount ?? 0) > 0) {
        abortWith(new Error('Unanchored membership event/equivocation data exists; refusing to adopt it.'));
        return;
      }
      const now = new Date().toISOString();
      anchorStore.add({
        workspaceId, establishmentId, workspaceIdBytes: utf8(workspaceId),
        establishmentIdBytes: utf8(establishmentId), ownerDeviceId: new Uint8Array(ownerDeviceId),
        ownerPublicKey: new Uint8Array(ownerPublicKey), anchorSource: source, createdAt: now,
      } satisfies MembershipAnchorRecord);
      stateStore.add({
        workspaceId, establishmentId, revision: 0, frontierDigest: ZERO_DIGEST.slice(),
        recoveryPublicKey: null, causalFrontier: [], evaluatedAt: now,
      } satisfies MembershipEvaluationStateRecord);
    };
    anchorRequest.onsuccess = () => { existingAnchor = anchorRequest.result as MembershipAnchorRecord | undefined; ready += 1; apply(); };
    stateRequest.onsuccess = () => { existingState = stateRequest.result as MembershipEvaluationStateRecord | undefined; ready += 1; apply(); };
    eventsCountRequest.onsuccess = () => { existingEventCount = eventsCountRequest.result; ready += 1; apply(); };
    equivocationsCountRequest.onsuccess = () => { existingEquivocationCount = equivocationsCountRequest.result; ready += 1; apply(); };
    eventsCountRequest.onerror = () => abortWith(eventsCountRequest.error ?? new Error('Membership event count failed.'));
    equivocationsCountRequest.onerror = () => abortWith(equivocationsCountRequest.error ?? new Error('Membership equivocation count failed.'));
    anchorRequest.onerror = () => abortWith(anchorRequest.error ?? new Error('Anchor read failed.'));
    stateRequest.onerror = () => abortWith(stateRequest.error ?? new Error('Evaluation-state read failed.'));
    try { await completion; } catch (error) { if (validationError) throw validationError; throw error; }
  }

  /**
   * Atomically provision the establishment trust anchor and its first signed Genesis event.
   * No partially initialized trust root is left behind if evaluation or persistence fails.
   */
  public async provisionTrustedGenesis(
    workspaceId: string,
    establishmentId: string,
    ownerDeviceId: Uint8Array,
    ownerPublicKey: Uint8Array,
    canonicalEnvelope: Uint8Array,
  ): Promise<MembershipApplyReport> {
    validateScope(workspaceId, establishmentId);
    if (!ownerDeviceId.length || ownerDeviceId.length > 256 || ownerPublicKey.length !== 65) {
      throw new Error('Invalid trusted Genesis owner identity or P-256 public key.');
    }

    const metadata = await this.inspectEnvelope(workspaceId, establishmentId, canonicalEnvelope);
    if (metadata.kind !== 1
      || !equalBytes(metadata.actorDeviceId, ownerDeviceId)
      || metadata.actorSequence !== 1n
      || metadata.previousActorEventId !== undefined) {
      throw new Error('Trusted Genesis must be the owner device first event with sequence 1 and no predecessor.');
    }

    const createdAt = new Date().toISOString();
    const anchor: MembershipAnchorRecord = {
      workspaceId,
      establishmentId,
      workspaceIdBytes: utf8(workspaceId),
      establishmentIdBytes: utf8(establishmentId),
      ownerDeviceId: new Uint8Array(ownerDeviceId),
      ownerPublicKey: new Uint8Array(ownerPublicKey),
      anchorSource: 'local_creation',
      createdAt,
    };
    const initialState: MembershipEvaluationStateRecord = {
      workspaceId,
      establishmentId,
      revision: 0,
      frontierDigest: ZERO_DIGEST.slice(),
      recoveryPublicKey: null,
      causalFrontier: [],
      evaluatedAt: createdAt,
    };
    const genesisRow = this.eventRecord(
      workspaceId, establishmentId, metadata, canonicalEnvelope, null,
    );
    const snapshot: Snapshot = {
      anchor,
      state: initialState,
      events: [],
      equivocations: [],
      peerCursor: 0,
    };
    const plan = await this.makePlan(snapshot, [genesisRow], []);
    const acceptedGenesis = plan.eventRows.find((row) => row.eventId === genesisRow.eventId);
    const owner = plan.registry.find((row) => row.deviceId === toHex(ownerDeviceId));
    if (plan.missingGenesis
      || acceptedGenesis?.evaluationStatus !== 'accepted'
      || plan.report.acceptedEvents !== 1
      || plan.report.pendingEvents !== 0
      || plan.report.disputedEvents !== 0
      || plan.report.rejectedEvents !== 0
      || plan.registry.length !== 1
      || !owner
      || owner.status !== 'active'
      || owner.role !== 2
      || !equalBytes(owner.publicKey, ownerPublicKey)
      || plan.conflicts.length !== 0
      || plan.state.revision !== 1) {
      throw new Error('Rust historical evaluator did not accept an isolated owner Genesis projection.');
    }
    plan.report.appendedEvents = 1;

    const tx = await this.createTransaction([...STORES], 'readwrite');
    const completion = waitForTransactionCompletion(tx, 'provisionTrustedMembershipGenesis');
    const anchorStore = tx.objectStore('membershipAnchors');
    const stateStore = tx.objectStore('membershipEvaluationState');
    const eventStore = tx.objectStore('membershipEvents');
    const registryStore = tx.objectStore('membershipRegistry');
    const conflictStore = tx.objectStore('membershipConflicts');
    const key: IDBValidKey = [workspaceId, establishmentId];
    const requests = [
      anchorStore.get(key),
      stateStore.get(key),
      eventStore.count(range(workspaceId, establishmentId)),
      tx.objectStore('membershipEventEquivocations').index('workspaceEvent').count(
        IDBKeyRange.bound([workspaceId, establishmentId, ''], [workspaceId, establishmentId, '\uffff']),
      ),
      registryStore.count(range(workspaceId, establishmentId)),
      conflictStore.count(range(workspaceId, establishmentId)),
      tx.objectStore('membershipPeerCursors').count(
        IDBKeyRange.bound([workspaceId, establishmentId, ''], [workspaceId, establishmentId, '\uffff']),
      ),
    ] as const;
    let ready = 0;
    const values: unknown[] = new Array(requests.length);
    let validationError: Error | undefined;
    const abortWith = (error: Error) => {
      if (validationError) return;
      validationError = error;
      try { tx.abort(); } catch {}
    };
    const apply = () => {
      if (ready !== requests.length || validationError) return;
      const [existingAnchor, existingState, eventCount, equivocationCount,
        registryCount, conflictCount, cursorCount] = values as unknown as [
        MembershipAnchorRecord | undefined,
        MembershipEvaluationStateRecord | undefined,
        number, number, number, number, number,
      ];
      if (existingAnchor || existingState || eventCount !== 0 || equivocationCount !== 0
        || registryCount !== 0 || conflictCount !== 0 || cursorCount !== 0) {
        abortWith(new Error('Membership scope already contains trust or ledger data; authenticated recovery is required.'));
        return;
      }

      try {
        anchorStore.add(anchor);
        stateStore.add(plan.state);
        for (const row of plan.eventRows) eventStore.add(row);
        for (const row of plan.registry) registryStore.add(row);
        for (const row of plan.conflicts) conflictStore.add(row);
      } catch (error) {
        abortWith(error instanceof Error ? error : new Error('Genesis transaction write failed.'));
      }
    };
    requests.forEach((request, index) => {
      request.onsuccess = () => {
        values[index] = request.result;
        ready += 1;
        apply();
      };
      request.onerror = () => abortWith(request.error ?? new Error('Genesis precondition read failed.'));
    });
    try {
      await completion;
      return plan.report;
    } catch (error) {
      if (validationError) throw validationError;
      throw error;
    }
  }

  /** Append a local signed event. A rejected local event is rolled back, never retained. */
  public async appendLocalEvent(
    workspaceId: string,
    establishmentId: string,
    localDeviceId: Uint8Array,
    canonicalEnvelope: Uint8Array,
    admissionTargetDeviceId?: Uint8Array,
  ): Promise<MembershipApplyReport> {
    validateScope(workspaceId, establishmentId);
    if (!localDeviceId.length || localDeviceId.length > 256) throw new Error('Invalid local device identity.');
    const metadata = await this.inspectEnvelope(workspaceId, establishmentId, canonicalEnvelope);
    if (!equalBytes(metadata.actorDeviceId, localDeviceId)) {
      throw new Error('Local membership event actor does not match this device.');
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await this.readSnapshot(workspaceId, establishmentId);
      await this.validateStoredRows(snapshot);
      const id = toHex(metadata.eventId);
      const existing = snapshot.events.find((row) => row.eventId === id);
      if (existing && equalBytes(existing.canonicalEnvelope, canonicalEnvelope)) {
        if (existing.evaluationStatus !== 'accepted') {
          throw new Error(
            'Existing local membership event is not accepted by Rust historical authorization; '
            + `stored status is ${existing.evaluationStatus}.`,
          );
        }
        return reportZero();
      }
      if (!existing) this.assertNextLocalActorEvent(snapshot.events, localDeviceId, metadata);

      const newEvents: MembershipEventRecord[] = [];
      const newEquivocations: MembershipEventEquivocationRecord[] = [];
      if (existing) {
        const evidence = await this.createEquivocation(
          workspaceId, establishmentId, id, canonicalEnvelope, null,
          snapshot.equivocations,
        );
        if (evidence) newEquivocations.push(evidence);
      } else {
        if (metadata.kind === 2) {
          if (!admissionTargetDeviceId || !admissionTargetDeviceId.length || admissionTargetDeviceId.length > 256) {
            throw new Error('Local AdmitDevice append requires its exact target device identity for durable delivery tracking.');
          }
        } else if (admissionTargetDeviceId) {
          throw new Error('Only AdmitDevice events may create admission delivery records.');
        }
        const row = this.eventRecord(workspaceId, establishmentId, metadata, canonicalEnvelope, null);
        if (metadata.kind === 2) {
          row.admissionDeliveryStatus = 'pending';
          row.admissionTargetDeviceId = toHex(admissionTargetDeviceId!);
          row.admissionDeliveryCreatedAt = new Date().toISOString();
        }
        newEvents.push(row);
      }
      const allEvents = [...snapshot.events, ...newEvents];
      if (allEvents.length > MAX_EVENTS) throw new Error('Membership history exceeds the 4096-event evaluator bound.');
      const plan = await this.makePlan(snapshot, allEvents, newEquivocations);
      if (plan.missingGenesis) throw new Error('Local membership append requires a complete trusted Genesis history.');
      if (existing) plan.report = { ...reportZero(), disputedEvents: 1 };
      else {
        const localStatus = plan.eventRows.find((row) => row.eventId === id)?.evaluationStatus;
        if (localStatus !== 'accepted') {
          throw new Error(
            'Local membership event must be accepted by Rust historical authorization; '
            + `received ${localStatus ?? 'missing'}.`,
          );
        }
        plan.report.appendedEvents = 1;
      }
      try { await this.commitPlan(snapshot, plan); return plan.report; }
      catch (error) { if (error instanceof ConcurrentWriteError && attempt < 2) continue; throw error; }
    }
    throw new Error('Membership local append could not commit after concurrent updates.');
  }

  /** Apply an authenticated transport page and advance its peer cursor in the same transaction. */
  public async applyInboundBatch(batch: MembershipInboundBatch): Promise<MembershipApplyReport> {
    const { workspaceId, establishmentId, peerId, expectedCursor, nextCursor, canonicalEnvelopes } = batch;
    validateScope(workspaceId, establishmentId);
    if (!peerId.trim() || utf8(peerId).length > 256
      || !Number.isSafeInteger(expectedCursor) || !Number.isSafeInteger(nextCursor)
      || expectedCursor < 0 || nextCursor < expectedCursor
      || (canonicalEnvelopes.length === 0 ? nextCursor !== expectedCursor : nextCursor === expectedCursor)
      || canonicalEnvelopes.length > MAX_PAGE_EVENTS) {
      throw new Error('Invalid membership inbound-page metadata.');
    }
    let pageBytes = 0;
    const inspected: Array<{ metadata: MembershipEventMetadataWire; envelope: Uint8Array }> = [];
    for (const envelope of canonicalEnvelopes) {
      if (!envelope.length || envelope.length > MAX_EVENT_BYTES) throw new Error('Invalid membership envelope size.');
      pageBytes += envelope.length;
      if (pageBytes > MAX_PAGE_BYTES) throw new Error('Membership page exceeds 4 MiB.');
      inspected.push({
        metadata: await this.inspectEnvelope(workspaceId, establishmentId, envelope),
        envelope: new Uint8Array(envelope),
      });
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await this.readSnapshot(workspaceId, establishmentId, peerId);
      if (snapshot.peerCursor !== expectedCursor) {
        throw new CursorMismatchError('Membership peer cursor mismatch: expected '
          + expectedCursor + ', stored ' + snapshot.peerCursor + '.');
      }
      if (!inspected.length) return reportZero();
      await this.validateStoredRows(snapshot);
      const eventMap = new Map(snapshot.events.map((row) => [row.eventId, row]));
      const newEvents = new Map<string, MembershipEventRecord>();
      const newEquivocations: MembershipEventEquivocationRecord[] = [];
      for (const item of inspected) {
        const id = toHex(item.metadata.eventId);
        const existing = eventMap.get(id) ?? newEvents.get(id);
        if (existing) {
          if (!equalBytes(existing.canonicalEnvelope, item.envelope)) {
            const evidence = await this.createEquivocation(
              workspaceId, establishmentId, id, item.envelope, peerId,
              [...snapshot.equivocations, ...newEquivocations],
            );
            if (evidence) newEquivocations.push(evidence);
          }
          continue;
        }
        newEvents.set(id, this.eventRecord(workspaceId, establishmentId, item.metadata, item.envelope, peerId));
      }
      const allEvents = [...snapshot.events, ...newEvents.values()];
      if (allEvents.length > MAX_EVENTS) throw new Error('Membership history exceeds the 4096-event evaluator bound.');
      const plan = await this.makePlan(snapshot, allEvents, newEquivocations);
      plan.report.appendedEvents = newEvents.size;
      try {
        await this.commitPlan(snapshot, plan, { peerId, expectedCursor, nextCursor });
        return plan.report;
      } catch (error) { if (error instanceof ConcurrentWriteError && attempt < 2) continue; throw error; }
    }
    throw new Error('Membership inbound page could not commit after concurrent updates.');
  }

  /** Rebuild projections from the append-only log; never trusts a cached registry as authority. */
  public async rebuildProjection(workspaceId: string, establishmentId: string): Promise<MembershipApplyReport> {
    validateScope(workspaceId, establishmentId);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await this.readSnapshot(workspaceId, establishmentId);
      await this.validateStoredRows(snapshot);
      const plan = await this.makePlan(snapshot, snapshot.events, []);
      try { await this.commitPlan(snapshot, plan); return plan.report; }
      catch (error) { if (error instanceof ConcurrentWriteError && attempt < 2) continue; throw error; }
    }
    throw new Error('Membership projection rebuild could not commit after concurrent updates.');
  }

  public async getSnapshot(workspaceId: string, establishmentId: string): Promise<MembershipStoredSnapshot> {
    validateScope(workspaceId, establishmentId);
    const tx = await this.createTransaction(['membershipAnchors', 'membershipEvaluationState'], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'getMembershipSnapshot');
    const anchorRequest = tx.objectStore('membershipAnchors').get([workspaceId, establishmentId]);
    const stateRequest = tx.objectStore('membershipEvaluationState').get([workspaceId, establishmentId]);
    const [anchor, state] = await awaitTransaction(completion,
      Promise.all([requestResult(anchorRequest), requestResult(stateRequest)]),
    );
    if (!anchor || !state) throw new Error('Trusted membership snapshot is incomplete.');
    return { anchor: anchor as MembershipAnchorRecord, evaluationState: state as MembershipEvaluationStateRecord };
  }

  /**
   * Freeze a bounded, deterministic export view of the accepted membership ledger.
   * The revision and frontier digest are checked again on every page read.
   */
  public async getMembershipHistoryManifest(
    workspaceId: string,
    establishmentId: string,
  ): Promise<{
    revision: number;
    frontierDigest: Uint8Array;
    eventIds: string[];
  }> {
    validateScope(workspaceId, establishmentId);
    const snapshot = await this.readSnapshot(workspaceId, establishmentId);
    if (snapshot.state.revision < 1 || snapshot.events.length < 1) {
      throw new Error('Membership history export requires an evaluated Genesis history.');
    }
    if (snapshot.equivocations.length > 0
      || snapshot.events.some((row) => row.evaluationStatus !== 'accepted')) {
      throw new Error('Membership history export refuses pending, disputed, rejected or equivocated events.');
    }
    await this.validateStoredRows(snapshot);
    const eventIds = snapshot.events.map((row) => row.eventId).sort();
    if (eventIds.length > MAX_EVENTS || new Set(eventIds).size !== eventIds.length) {
      throw new Error('Membership history manifest exceeds bounds or contains duplicate event IDs.');
    }
    return {
      revision: snapshot.state.revision,
      frontierDigest: new Uint8Array(snapshot.state.frontierDigest),
      eventIds,
    };
  }

  /**
   * Read one page from a previously frozen manifest. Event IDs are content-derived,
   * sorted, and revalidated against the same evaluator revision before export.
   */
  public async getMembershipHistoryPage(
    workspaceId: string,
    establishmentId: string,
    manifest: { revision: number; eventIds: readonly string[] },
    offset: number,
    limit = 16,
  ): Promise<MembershipEventRecord[]> {
    validateScope(workspaceId, establishmentId);
    if (!Number.isSafeInteger(manifest.revision) || manifest.revision < 1
      || !Array.isArray(manifest.eventIds) || manifest.eventIds.length < 1
      || manifest.eventIds.length > MAX_EVENTS
      || !Number.isSafeInteger(offset) || offset < 0 || offset > manifest.eventIds.length
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) {
      throw new Error('Invalid bounded membership history page request.');
    }
    for (let index = 0; index < manifest.eventIds.length; index += 1) {
      const id = manifest.eventIds[index];
      if (!/^[0-9a-f]{64}$/.test(id)
        || (index > 0 && manifest.eventIds[index - 1] >= id)) {
        throw new Error('Membership history manifest event IDs are not canonical, unique and sorted.');
      }
    }
    const snapshot = await this.readSnapshot(workspaceId, establishmentId);
    if (snapshot.state.revision !== manifest.revision) {
      throw new Error('Membership history changed during export; restart from a fresh manifest.');
    }
    if (snapshot.equivocations.length > 0
      || snapshot.events.some((row) => row.evaluationStatus !== 'accepted')
      || snapshot.events.length !== manifest.eventIds.length) {
      throw new Error('Membership history no longer matches the accepted export manifest.');
    }
    const actualIds = snapshot.events.map((row) => row.eventId).sort();
    if (actualIds.some((id, index) => id !== manifest.eventIds[index])) {
      throw new Error('Membership history manifest omits or substitutes canonical event IDs.');
    }
    const rowsById = new Map(snapshot.events.map((row) => [row.eventId, row]));
    const page: MembershipEventRecord[] = [];
    for (const id of manifest.eventIds.slice(offset, offset + limit)) {
      const row = rowsById.get(id);
      if (!row || row.evaluationStatus !== 'accepted') {
        throw new Error('Membership history page references a missing or non-accepted event.');
      }
      page.push({
        ...row,
        canonicalEnvelope: new Uint8Array(row.canonicalEnvelope),
      });
    }
    await this.validateStoredRows({
      ...snapshot,
      events: page,
    });
    return page;
  }

  /** Read one accepted canonical event by its content-derived ID for idempotent delivery recovery. */
  public async getAcceptedEvent(
    workspaceId: string,
    establishmentId: string,
    eventId: Uint8Array,
  ): Promise<MembershipEventRecord | undefined> {
    validateScope(workspaceId, establishmentId);
    if (eventId.length !== 32) throw new Error('Membership event lookup requires a 32-byte event ID.');
    const tx = await this.createTransaction(['membershipEvents'], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'getAcceptedMembershipEvent');
    const row = await awaitTransaction(completion, requestResult(
      tx.objectStore('membershipEvents').get([workspaceId, establishmentId, toHex(eventId)]),
    )) as MembershipEventRecord | undefined;
    if (!row) return undefined;
    if (row.workspaceId !== workspaceId || row.establishmentId !== establishmentId
      || row.eventId !== toHex(eventId) || row.evaluationStatus !== 'accepted') {
      throw new Error('Membership event lookup found a mismatched or non-accepted ledger row.');
    }
    const metadata = await this.inspectEnvelope(workspaceId, establishmentId, row.canonicalEnvelope);
    if (toHex(metadata.eventId) !== row.eventId || metadata.kind !== row.eventKind
      || toHex(metadata.actorDeviceId) !== row.actorDeviceId
      || sequenceIndexKey(metadata.actorSequence) !== row.actorSequence
      || (metadata.previousActorEventId ? toHex(metadata.previousActorEventId) : null) !== row.previousActorEventId) {
      throw new Error('Stored membership event metadata does not match its canonical envelope.');
    }
    return { ...row, canonicalEnvelope: new Uint8Array(row.canonicalEnvelope) };
  }

  /** Enumerate accepted local admissions that have not received a durable peer ACK. */
  public async listPendingAdmissionDeliveries(
    workspaceId: string,
    establishmentId: string,
  ): Promise<MembershipEventRecord[]> {
    validateScope(workspaceId, establishmentId);
    const tx = await this.createTransaction(['membershipEvents'], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'listPendingMembershipAdmissionDeliveries');
    const rows = await awaitTransaction(completion, requestResult(
      tx.objectStore('membershipEvents').getAll(range(workspaceId, establishmentId)),
    )) as MembershipEventRecord[];
    const pending = rows.filter((row) => row.eventKind === 2
      && row.evaluationStatus === 'accepted'
      && row.admissionDeliveryStatus !== 'acknowledged');
    const verified: MembershipEventRecord[] = [];
    for (const row of pending) {
      if (row.workspaceId !== workspaceId || row.establishmentId !== establishmentId
        || !/^[0-9a-f]{2,512}$/.test(row.admissionTargetDeviceId ?? '')
        || (row.admissionTargetDeviceId!.length % 2) !== 0) {
        throw new Error('Pending admission delivery row is missing a valid target device identity.');
      }
      const metadata = await this.inspectEnvelope(workspaceId, establishmentId, row.canonicalEnvelope);
      if (metadata.kind !== 2 || toHex(metadata.eventId) !== row.eventId
        || toHex(metadata.actorDeviceId) !== row.actorDeviceId) {
        throw new Error('Pending admission delivery metadata does not match its canonical event.');
      }
      verified.push({ ...row, canonicalEnvelope: new Uint8Array(row.canonicalEnvelope) });
    }
    return verified;
  }

  /** Persist the exact peer ACK only after the complete admission history was accepted. */
  public async markAdmissionDeliveryAcknowledged(
    workspaceId: string,
    establishmentId: string,
    eventId: Uint8Array,
    localDeviceId: Uint8Array,
    joiningDeviceId: Uint8Array,
  ): Promise<void> {
    validateScope(workspaceId, establishmentId);
    if (eventId.length !== 32 || !localDeviceId.length || localDeviceId.length > 256
      || !joiningDeviceId.length || joiningDeviceId.length > 256) {
      throw new Error('Invalid admission delivery acknowledgement identity.');
    }
    const tx = await this.createTransaction(['membershipEvents'], 'readwrite');
    const completion = waitForTransactionCompletion(tx, 'acknowledgeMembershipAdmissionDelivery');
    const store = tx.objectStore('membershipEvents');
    const request = store.get([workspaceId, establishmentId, toHex(eventId)]);
    let validationError: Error | undefined;
    const abortWith = (error: Error) => {
      if (validationError) return;
      validationError = error;
      try { tx.abort(); } catch {}
    };
    request.onsuccess = () => {
      const row = request.result as MembershipEventRecord | undefined;
      if (!row || row.workspaceId !== workspaceId || row.establishmentId !== establishmentId
        || row.eventId !== toHex(eventId) || row.eventKind !== 2
        || row.actorDeviceId !== toHex(localDeviceId)
        || row.admissionTargetDeviceId !== toHex(joiningDeviceId)
        || row.evaluationStatus !== 'accepted'
        || !/^[0-9a-f]{2,512}$/.test(row.admissionTargetDeviceId ?? '')
        || (row.admissionTargetDeviceId!.length % 2) !== 0) {
        abortWith(new Error('Admission ACK does not match an accepted local AdmitDevice delivery record.'));
        return;
      }
      if (row.admissionDeliveryStatus === 'acknowledged') return;
      store.put({
        ...row,
        admissionDeliveryStatus: 'acknowledged',
        admissionDeliveryAcknowledgedAt: new Date().toISOString(),
      } satisfies MembershipEventRecord);
    };
    request.onerror = () => abortWith(request.error ?? new Error('Admission ACK record lookup failed.'));
    try {
      await completion;
    } catch (error) {
      if (validationError) throw validationError;
      throw error;
    }
  }

  public async listRegistry(workspaceId: string, establishmentId: string, limit = 256): Promise<MembershipRegistryRecord[]> {
    validateScope(workspaceId, establishmentId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS) throw new Error('Invalid registry page limit.');
    const tx = await this.createTransaction(['membershipRegistry'], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'listMembershipRegistry');
    const rows = await awaitTransaction(completion, requestResult(
      tx.objectStore('membershipRegistry').getAll(range(workspaceId, establishmentId), limit),
    )) as MembershipRegistryRecord[];
    return rows;
  }

  /**
   * Resolve both endpoints against one Rust-evaluated membership revision.
   * The peer fingerprint is derived from the persisted membership public key,
   * never accepted as an unverified transport/session claim.
   */
  public async getPeerAuthorization(
    workspaceId: string,
    establishmentId: string,
    localDeviceId: string,
    peerDeviceId: string,
  ): Promise<MembershipPeerAuthorizationSnapshot> {
    validateScope(workspaceId, establishmentId);
    if (!localDeviceId.trim() || utf8(localDeviceId).length > 256
      || !peerDeviceId.trim() || utf8(peerDeviceId).length > 256
      || localDeviceId === peerDeviceId) {
      throw new Error('Invalid local or remote membership device identity.');
    }
    const tx = await this.createTransaction(
      ['membershipEvaluationState', 'membershipRegistry'],
      'readonly',
    );
    const completion = waitForTransactionCompletion(tx, 'authorizeMembershipPeer');
    const stateRequest = tx.objectStore('membershipEvaluationState').get([workspaceId, establishmentId]);
    const localRequest = tx.objectStore('membershipRegistry').get([workspaceId, establishmentId, localDeviceId]);
    const peerRequest = tx.objectStore('membershipRegistry').get([workspaceId, establishmentId, peerDeviceId]);
    const [state, local, peer] = await awaitTransaction(completion, Promise.all([
      requestResult(stateRequest),
      requestResult(localRequest),
      requestResult(peerRequest),
    ])) as [
      MembershipEvaluationStateRecord | undefined,
      MembershipRegistryRecord | undefined,
      MembershipRegistryRecord | undefined,
    ];
    if (!state || !local || !peer
      || local.workspaceId !== workspaceId || local.establishmentId !== establishmentId
      || peer.workspaceId !== workspaceId || peer.establishmentId !== establishmentId
      || local.deviceId !== localDeviceId || peer.deviceId !== peerDeviceId
      || local.status !== 'active' || peer.status !== 'active'
      || !Number.isSafeInteger(state.revision) || state.revision < 1
      || local.publicKey.length !== 65 || peer.publicKey.length !== 65) {
      throw new Error('Local or remote device is not active in the trusted membership ledger.');
    }
    return {
      localDeviceId,
      localPublicKeyFingerprint: await sha256(local.publicKey),
      localAuthorization: local.status,
      deviceId: peer.deviceId,
      workspaceId,
      establishmentId,
      membershipEpoch: state.revision,
      publicKeyFingerprint: await sha256(peer.publicKey),
      authorization: peer.status,
    };
  }

  public async getPeerCursor(workspaceId: string, establishmentId: string, peerId: string): Promise<number> {
    validateScope(workspaceId, establishmentId);
    if (!peerId.trim() || utf8(peerId).length > 256) throw new Error('Invalid membership peer ID.');
    const tx = await this.createTransaction(['membershipPeerCursors'], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'getMembershipPeerCursor');
    const row = await awaitTransaction(completion, requestResult(
      tx.objectStore('membershipPeerCursors').get([workspaceId, establishmentId, peerId]),
    )) as { cursor?: number } | undefined;
    return row?.cursor ?? 0;
  }

  public async countEvents(workspaceId: string, establishmentId: string): Promise<number> {
    validateScope(workspaceId, establishmentId);
    const tx = await this.createTransaction(['membershipEvents'], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'countMembershipEvents');
    const count = await awaitTransaction(completion,
      requestResult(tx.objectStore('membershipEvents').count(range(workspaceId, establishmentId))),
    );
    return count;
  }

  private async readSnapshot(workspaceId: string, establishmentId: string, peerId?: string): Promise<Snapshot> {
    const tx = await this.createTransaction([
      'membershipAnchors', 'membershipEvents', 'membershipEvaluationState',
      'membershipEventEquivocations', 'membershipPeerCursors',
    ], 'readonly');
    const completion = waitForTransactionCompletion(tx, 'readMembershipSnapshot');
    const anchorRequest = tx.objectStore('membershipAnchors').get([workspaceId, establishmentId]);
    const stateRequest = tx.objectStore('membershipEvaluationState').get([workspaceId, establishmentId]);
    const eventsRequest = tx.objectStore('membershipEvents').getAll(range(workspaceId, establishmentId));
    const equivocationsRequest = tx.objectStore('membershipEventEquivocations')
      .index('workspaceEvent').getAll(IDBKeyRange.bound(
        [workspaceId, establishmentId, ''], [workspaceId, establishmentId, '\uffff'],
      ));
    const cursorRequest = peerId
      ? tx.objectStore('membershipPeerCursors').get([workspaceId, establishmentId, peerId])
      : undefined;
    const [anchor, state, events, equivocations, cursor] = await awaitTransaction(completion,
      Promise.all([
        requestResult(anchorRequest), requestResult(stateRequest), requestResult(eventsRequest),
        requestResult(equivocationsRequest), cursorRequest ? requestResult(cursorRequest) : Promise.resolve(undefined),
      ]),
    );
    if (!anchor || !state) throw new Error('Trusted membership anchor or evaluation state is missing.');
    if (!equalBytes((anchor as MembershipAnchorRecord).workspaceIdBytes, utf8(workspaceId))
      || !equalBytes((anchor as MembershipAnchorRecord).establishmentIdBytes, utf8(establishmentId))
      || (anchor as MembershipAnchorRecord).ownerPublicKey.length !== 65) {
      throw new Error('Persisted trusted membership anchor scope or key is corrupt.');
    }
    if (!Number.isSafeInteger((state as MembershipEvaluationStateRecord).revision)
      || (state as MembershipEvaluationStateRecord).revision < 0) {
      throw new Error('Persisted membership revision is corrupt.');
    }
    const peerCursor = (cursor as { cursor?: number } | undefined)?.cursor ?? 0;
    if (!Number.isSafeInteger(peerCursor) || peerCursor < 0) throw new Error('Persisted membership cursor is corrupt.');
    if ((events as MembershipEventRecord[]).length > MAX_EVENTS
      || (equivocations as MembershipEventEquivocationRecord[]).length > MAX_EVENTS) {
      throw new Error('Persisted membership ledger exceeds its bounded storage limits.');
    }
    return {
      anchor: anchor as MembershipAnchorRecord,
      state: state as MembershipEvaluationStateRecord,
      events: events as MembershipEventRecord[],
      equivocations: equivocations as MembershipEventEquivocationRecord[],
      peerCursor,
    };
  }

  private assertNextLocalActorEvent(
    rows: readonly MembershipEventRecord[],
    localDeviceId: Uint8Array,
    metadata: MembershipEventMetadataWire,
  ): void {
    const actorId = toHex(localDeviceId);
    const actorRows = rows.filter((row) => row.actorDeviceId === actorId)
      .sort((a, b) => a.actorSequence.localeCompare(b.actorSequence));
    for (let index = 1; index < actorRows.length; index += 1) {
      if (actorRows[index - 1].actorSequence === actorRows[index].actorSequence) {
        throw new Error('Local actor history already contains an actor-sequence fork.');
      }
    }
    const last = actorRows.at(-1);
    const expectedSequence = (last ? BigInt(last.actorSequence) : 0n) + 1n;
    const actualPrevious = metadata.previousActorEventId ? toHex(metadata.previousActorEventId) : null;
    if (metadata.actorSequence !== expectedSequence || actualPrevious !== (last?.eventId ?? null)) {
      throw new Error('Local membership event does not extend the durable actor sequence and previous-event chain.');
    }
  }

  private async inspectEnvelope(workspaceId: string, establishmentId: string, envelope: Uint8Array) {
    if (!envelope.length || envelope.length > MAX_EVENT_BYTES) throw new Error('Membership envelope must contain 1–32768 bytes.');
    const metadata = await this.inspect(envelope);
    if (!equalBytes(metadata.workspaceId, utf8(workspaceId))
      || !equalBytes(metadata.establishmentId, utf8(establishmentId))) {
      throw new Error('Membership event scope mismatch.');
    }
    return metadata;
  }

  private eventRecord(
    workspaceId: string, establishmentId: string, metadata: MembershipEventMetadataWire,
    envelope: Uint8Array, peerId: string | null,
  ): MembershipEventRecord {
    return {
      workspaceId, establishmentId, eventId: toHex(metadata.eventId),
      actorDeviceId: toHex(metadata.actorDeviceId),
      actorSequence: sequenceIndexKey(metadata.actorSequence),
      previousActorEventId: metadata.previousActorEventId ? toHex(metadata.previousActorEventId) : null,
      eventKind: metadata.kind,
      canonicalEnvelope: new Uint8Array(envelope), evaluationStatus: 'pending',
      receivedFromPeer: peerId, receivedAt: new Date().toISOString(),
    };
  }

  private async validateStoredRows(snapshot: Snapshot): Promise<void> {
    for (const row of snapshot.events) {
      const metadata = await this.inspectEnvelope(
        snapshot.anchor.workspaceId, snapshot.anchor.establishmentId, row.canonicalEnvelope,
      );
      if (row.eventId !== toHex(metadata.eventId) || row.eventKind !== metadata.kind
        || row.actorSequence !== sequenceIndexKey(metadata.actorSequence)
        || row.actorDeviceId !== toHex(metadata.actorDeviceId)
        || row.previousActorEventId !== (metadata.previousActorEventId ? toHex(metadata.previousActorEventId) : null)) {
        throw new Error('Persisted membership index metadata does not match its canonical envelope.');
      }
    }
    for (const row of snapshot.equivocations) {
      if (row.observedEnvelopeHash !== await sha256(row.observedEnvelope)) {
        throw new Error('Persisted membership equivocation digest does not match its envelope.');
      }
    }
  }

  private async createEquivocation(
    workspaceId: string, establishmentId: string, eventId: string, envelope: Uint8Array,
    peerId: string | null, existingRows: readonly MembershipEventEquivocationRecord[],
  ): Promise<MembershipEventEquivocationRecord | undefined> {
    const observedEnvelopeHash = await sha256(envelope);
    const existing = existingRows.find((row) => row.eventId === eventId
      && row.observedEnvelopeHash === observedEnvelopeHash);
    if (existing) {
      if (!equalBytes(existing.observedEnvelope, envelope)) throw new Error('SHA-256 collision in membership equivocation evidence.');
      return undefined;
    }
    return {
      workspaceId, establishmentId, eventId, observedEnvelopeHash,
      observedEnvelope: new Uint8Array(envelope), receivedFromPeer: peerId,
      receivedAt: new Date().toISOString(),
    };
  }

  private async makePlan(
    snapshot: Snapshot, allEvents: MembershipEventRecord[],
    newEquivocations: MembershipEventEquivocationRecord[],
  ): Promise<Plan> {
    const disputedIds = new Set([...snapshot.equivocations, ...newEquivocations].map((row) => row.eventId));
    const revision = snapshot.state.revision + 1;
    const evaluatedAt = new Date().toISOString();
    if (disputedIds.size) {
      const eventRows = allEvents.map((row) => ({
        ...row, evaluationStatus: disputedIds.has(row.eventId) ? 'disputed' as const : 'pending' as const,
      }));
      return {
        eventRows, newEquivocations, registry: [], conflicts: [], clearConflicts: false, missingGenesis: false,
        state: { workspaceId: snapshot.anchor.workspaceId, establishmentId: snapshot.anchor.establishmentId,
          revision, frontierDigest: ZERO_DIGEST.slice(), recoveryPublicKey: null, causalFrontier: [], evaluatedAt },
        report: { ...reportZero(), pendingEvents: eventRows.filter((row) => row.evaluationStatus === 'pending').length,
          disputedEvents: disputedIds.size },
      };
    }

    let evaluation: MembershipEvaluationWire;
    try {
      evaluation = await this.evaluate({
        anchor: {
          workspaceId: snapshot.anchor.workspaceIdBytes,
          establishmentId: snapshot.anchor.establishmentIdBytes,
          ownerDeviceId: snapshot.anchor.ownerDeviceId,
          ownerPublicKey: snapshot.anchor.ownerPublicKey,
        },
        canonicalEvents: allEvents.map((row) => row.canonicalEnvelope),
      });
    } catch (error) {
      if (!missingGenesis(error)) throw error;
      const eventRows = allEvents.map((row) => ({ ...row, evaluationStatus: 'pending' as const }));
      return {
        eventRows, newEquivocations, registry: [], conflicts: [], clearConflicts: false, missingGenesis: true,
        state: { workspaceId: snapshot.anchor.workspaceId, establishmentId: snapshot.anchor.establishmentId,
          revision, frontierDigest: ZERO_DIGEST, recoveryPublicKey: null, causalFrontier: [], evaluatedAt },
        report: { ...reportZero(), pendingEvents: eventRows.length },
      };
    }

    const projection = buildMembershipProjection(evaluation, allEvents.map((row) => fromHex(row.eventId)));
    const statuses = new Map(projection.eventStatuses.map((row) => [row.eventId, row.status]));
    const eventRows = allEvents.map((row) => ({
      ...row, evaluationStatus: statuses.get(row.eventId) ?? 'pending',
    }));
    const registry: MembershipRegistryRecord[] = projection.registry.map((row) => ({
      workspaceId: snapshot.anchor.workspaceId, establishmentId: snapshot.anchor.establishmentId,
      deviceId: row.deviceId, publicKey: row.publicKey, role: row.role,
      capabilities: row.capabilities.toString(), status: row.status,
      admissionEventId: row.admissionEventId, revocationEventId: row.revocationEventId ?? null,
    }));
    const conflicts: MembershipConflictRecord[] = projection.conflicts.map((row) => ({
      workspaceId: snapshot.anchor.workspaceId, establishmentId: snapshot.anchor.establishmentId,
      conflictId: row.conflictId, conflictKind: row.kind, conflictingEventIds: row.eventIds,
      commonAncestorFrontier: (row.commonAncestorFrontier ?? []).map((entry) => ({
        deviceId: fromHex(entry.deviceId), sequence: entry.sequence.toString(),
      })),
      status: 'open', resolutionEventId: null,
    }));
    const statusesCount = (status: MembershipEventStatus) => eventRows.filter((row) => row.evaluationStatus === status).length;
    return {
      eventRows, newEquivocations, registry, conflicts, clearConflicts: true, missingGenesis: false,
      state: {
        workspaceId: snapshot.anchor.workspaceId, establishmentId: snapshot.anchor.establishmentId,
        revision, frontierDigest: new Uint8Array(projection.frontierDigest),
        recoveryPublicKey: projection.recoveryPublicKey ? new Uint8Array(projection.recoveryPublicKey) : null,
        causalFrontier: projection.frontier.map((entry) => ({
          deviceId: fromHex(entry.deviceId), sequence: entry.sequence.toString(),
        })),
        evaluatedAt,
      },
      report: {
        appendedEvents: 0, acceptedEvents: statusesCount('accepted'), pendingEvents: statusesCount('pending'),
        disputedEvents: statusesCount('disputed'), rejectedEvents: statusesCount('rejected'),
      },
    };
  }

  private async commitPlan(
    snapshot: Snapshot, plan: Plan,
    cursorUpdate?: { peerId: string; expectedCursor: number; nextCursor: number },
  ): Promise<void> {
    const tx = await this.createTransaction([...STORES], 'readwrite');
    const completion = waitForTransactionCompletion(tx, 'commitMembershipLedgerPage');
    const stateStore = tx.objectStore('membershipEvaluationState');
    const stateRequest = stateStore.get([snapshot.anchor.workspaceId, snapshot.anchor.establishmentId]);
    const anchorRequest = tx.objectStore('membershipAnchors').get([
      snapshot.anchor.workspaceId, snapshot.anchor.establishmentId,
    ]);
    const cursorRequest = cursorUpdate ? tx.objectStore('membershipPeerCursors').get([
      snapshot.anchor.workspaceId, snapshot.anchor.establishmentId, cursorUpdate.peerId,
    ]) : undefined;
    let ready = 0;
    let currentState: MembershipEvaluationStateRecord | undefined;
    let currentAnchor: MembershipAnchorRecord | undefined;
    let currentCursor = 0;
    let validationError: Error | undefined;
    const abortWith = (error: Error) => {
      if (validationError) return;
      validationError = error;
      try { tx.abort(); } catch {}
    };
    const apply = () => {
      if (ready !== (cursorRequest ? 3 : 2) || validationError) return;
      if (!currentState) { abortWith(new Error('Membership evaluation state disappeared during commit.')); return; }
      if (currentState.revision !== snapshot.state.revision) {
        abortWith(new ConcurrentWriteError('Membership ledger changed during evaluation.'));
        return;
      }
      if (!currentAnchor || !sameAnchorRecord(currentAnchor, snapshot.anchor)) {
        abortWith(new AnchorChangedError('Trusted membership anchor changed during evaluation.'));
        return;
      }
      if (cursorUpdate && currentCursor !== cursorUpdate.expectedCursor) {
        abortWith(new CursorMismatchError('Membership peer cursor changed during page evaluation.'));
        return;
      }
      const workspaceId = snapshot.anchor.workspaceId;
      const establishmentId = snapshot.anchor.establishmentId;
      let clearsRemaining = plan.clearConflicts ? 2 : 1;
      const finishClear = () => {
        clearsRemaining -= 1;
        if (clearsRemaining !== 0) return;
        for (const row of plan.eventRows) tx.objectStore('membershipEvents').put(row);
        for (const row of plan.newEquivocations) tx.objectStore('membershipEventEquivocations').put(row);
        for (const row of plan.registry) tx.objectStore('membershipRegistry').put(row);
        if (plan.clearConflicts) for (const row of plan.conflicts) tx.objectStore('membershipConflicts').put(row);
        stateStore.put(plan.state);
        if (cursorUpdate) tx.objectStore('membershipPeerCursors').put({
          workspaceId, establishmentId, peerId: cursorUpdate.peerId,
          cursor: cursorUpdate.nextCursor, updatedAt: new Date().toISOString(),
        });
      };
      const clear = (name: 'membershipRegistry' | 'membershipConflicts') => {
        const request = tx.objectStore(name).openCursor(range(workspaceId, establishmentId));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { finishClear(); return; }
          cursor.delete();
          cursor.continue();
        };
        request.onerror = () => abortWith(request.error ?? new Error('Membership projection clear failed.'));
      };
      clear('membershipRegistry');
      if (plan.clearConflicts) clear('membershipConflicts');
    };
    stateRequest.onsuccess = () => {
      currentState = stateRequest.result as MembershipEvaluationStateRecord | undefined;
      ready += 1;
      apply();
    };
    anchorRequest.onsuccess = () => {
      currentAnchor = anchorRequest.result as MembershipAnchorRecord | undefined;
      ready += 1;
      apply();
    };
    anchorRequest.onerror = () => abortWith(anchorRequest.error ?? new Error('Membership anchor read failed.'));
    stateRequest.onerror = () => abortWith(stateRequest.error ?? new Error('Membership revision read failed.'));
    if (cursorRequest) {
      cursorRequest.onsuccess = () => {
        currentCursor = (cursorRequest.result as { cursor?: number } | undefined)?.cursor ?? 0;
        ready += 1;
        apply();
      };
      cursorRequest.onerror = () => abortWith(cursorRequest.error ?? new Error('Membership cursor read failed.'));
    }
    try { await completion; } catch (error) { if (validationError) throw validationError; throw error; }
  }
}

/** Shared browser instance. All membership writes use strict IndexedDB transactions. */
export const membershipIndexedDbRepository = new MembershipIndexedDbRepository(
  (names, mode) => indexedDb.createMembershipTransaction(names, mode),
);
