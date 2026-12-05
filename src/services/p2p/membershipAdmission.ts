import { PakeCoreBridge } from './PakeCoreBridge';
import {
  buildAndAppendLocalMembershipEvent,
} from './membershipEventCommand';
import {
  encodeAdmissionProofChallenge,
  signAdmissionProof,
  signAdmissionResumeProof,
  verifyAdmissionResumeProof,
} from './membershipEventBuilder';
import type {
  MembershipEventBuildPlan,
  MembershipEventBuilderRuntime,
  MembershipSigningIdentity,
} from './membershipEventBuilder';
import {
  inspectCanonicalMembershipEventWithWasm,
  prepareMembershipEventWithWasm,
} from './membershipWasmAdapter';
import type {
  MembershipEventDraftBuildWire,
  MembershipEventMetadataWire,
} from './membershipWasmCodec';
import type {
  MembershipIndexedDbRepository,
  MembershipRegistryRecord,
} from './membershipIndexedDbRepository';

const PROTOCOL_VERSION = 2;
const MAX_WIRE_BYTES = 64 * 1024;
const MAX_OFFER_TTL_MS = 5 * 60 * 1000;
const MAX_EVENT_BYTES = 32 * 1024;
const U64_MAX = 0xffffffffffffffffn;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface MembershipAdmissionChannel {
  send(message: MembershipAdmissionMessage): Promise<void>;
  receive(): Promise<MembershipAdmissionMessage>;
}

export type MembershipAdmissionMessage =
  | { version: 2; type: 'offer'; offer: string }
  | { version: 2; type: 'proof'; eventId: string; signature: string }
  | { version: 2; type: 'resume_proof'; eventId: string; signature: string }
  | { version: 2; type: 'decline'; reason: 'user_cancelled' | 'offer_expired' }
  | { version: 2; type: 'grant'; eventId: string; envelope: string }
  | { version: 2; type: 'history_manifest'; revision: number; eventCount: number; frontierDigest: string }
  | { version: 2; type: 'history_page'; pageIndex: number; events: Array<{ eventId: string; envelope: string }> }
  | { version: 2; type: 'ack'; eventId: string; revision: number; frontierDigest: string };

export interface MembershipAdmissionOffer {
  eventId: Uint8Array;
  proofChallenge: Uint8Array;
  expiresAtMs: number;
  anchor: { ownerDeviceId: Uint8Array; ownerPublicKey: Uint8Array };
  draft: MembershipEventDraftBuildWire;
}

type AdmissionRepository = Pick<
  MembershipIndexedDbRepository,
  | 'getSnapshot'
  | 'storeTrustedAnchor'
  | 'beginAdmissionSession'
  | 'getAdmissionSession'
  | 'transitionAdmissionSession'
  | 'appendLocalEvent'
  | 'applyInboundBatch'
  | 'getPeerCursor'
  | 'listRegistry'
  | 'getMembershipHistoryManifest'
  | 'getMembershipHistoryPage'
  | 'markAdmissionDeliveryAcknowledged'
>;

export interface MembershipAdmissionApproval {
  workspaceId: string;
  establishmentId: string;
  inviterDeviceId: Uint8Array;
  joiningDeviceId: Uint8Array;
  role: 0 | 1 | 2;
  capabilities: bigint;
  targetPublicKey: Uint8Array;
  trustedGenesisOwnerDeviceId: Uint8Array;
  trustedGenesisOwnerPublicKey: Uint8Array;
  expiresAtMs: number;
}

export class AdmissionGrantDeliveryPendingError extends Error {
  constructor(
    readonly eventId: Uint8Array,
    readonly canonicalEnvelope: Uint8Array,
    cause: unknown,
  ) {
    super('Admission was committed locally, but grant delivery/acknowledgement is pending.');
    this.name = 'AdmissionGrantDeliveryPendingError';
    this.cause = cause;
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function fromBase64(
  value: string,
  label: string,
  maxBytes = MAX_WIRE_BYTES,
  allowEmpty = false,
): Uint8Array {
  if ((!value && !allowEmpty) || value.length > Math.ceil(maxBytes / 3) * 4 + 4) {
    throw new Error(`Admission ${label} exceeds its size limit.`);
  }
  let binary: string;
  try { binary = atob(value); } catch { throw new Error(`Admission ${label} is invalid Base64.`); }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytes.length > maxBytes || toBase64(bytes) !== value) {
    throw new Error(`Admission ${label} is oversized or non-canonical Base64.`);
  }
  return bytes;
}

function decimal(value: bigint, label: string, minimum = 0n): string {
  if (value < minimum || value > U64_MAX) throw new Error(`Admission ${label} is outside u64 bounds.`);
  return value.toString(10);
}

function parseDecimal(value: unknown, label: string, minimum = 0n): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) {
    throw new Error(`Admission ${label} is not a canonical decimal integer.`);
  }
  const parsed = BigInt(value);
  if (parsed < minimum || parsed > U64_MAX) throw new Error(`Admission ${label} is outside u64 bounds.`);
  return parsed;
}

function validateDraft(
  draft: MembershipEventDraftBuildWire,
  expected: {
    workspaceId: Uint8Array;
    establishmentId: Uint8Array;
    inviterDeviceId: Uint8Array;
    joiningDeviceId: Uint8Array;
    transcriptHash: Uint8Array;
  },
): void {
  if (draft.kind !== 2
    || !equalBytes(draft.workspaceId, expected.workspaceId)
    || !equalBytes(draft.establishmentId, expected.establishmentId)
    || !equalBytes(draft.actorDeviceId, expected.inviterDeviceId)
    || !equalBytes(draft.targetDeviceId, expected.joiningDeviceId)
    || !draft.targetPublicKey || draft.targetPublicKey.length !== 65
    || !draft.pakeTranscriptHash || draft.pakeTranscriptHash.length !== 32
    || !equalBytes(draft.pakeTranscriptHash, expected.transcriptHash)
    || draft.recoveryPublicKey !== undefined
    || draft.role === undefined
    || draft.capabilities < 1n
    || (draft.capabilities & ~7n) !== 0n
    || draft.causalFrontier.length > 64
    || draft.administratorKeys.length < 1
    || draft.administratorKeys.length > 16
    || draft.reason.length > 512
    || draft.previousActorEventId?.length !== 32
    || draft.actorSequence < 2n
    || draft.issuedAtMs < 0n
    || draft.issuedAtMs > U64_MAX) {
    throw new Error('Admission draft does not match the confirmed PAKE identities, scope or supported event contract.');
  }
  if ((draft.capabilities & 1n) === 0n) {
    throw new Error('Admission target must include protocol-v1 P2P event capability.');
  }
  const adminIds = new Set<string>();
  for (const administrator of draft.administratorKeys) {
    if (!administrator.deviceId.length || administrator.deviceId.length > 256
      || administrator.publicKey.length !== 65) {
      throw new Error('Admission administrator snapshot contains an invalid identity or P-256 key.');
    }
    const id = toHex(administrator.deviceId);
    if (adminIds.has(id)) throw new Error('Admission administrator snapshot contains duplicate device IDs.');
    adminIds.add(id);
  }
  if (!adminIds.has(toHex(draft.actorDeviceId)) || adminIds.has(toHex(draft.targetDeviceId))) {
    throw new Error('Admission actor must be an administrator and target must be a new device.');
  }
  const frontierIds = new Set<string>();
  for (const entry of draft.causalFrontier) {
    const id = toHex(entry.deviceId);
    if (!entry.deviceId.length || entry.deviceId.length > 256
      || entry.sequence < 1n || entry.sequence > U64_MAX || frontierIds.has(id)) {
      throw new Error('Admission causal frontier contains an invalid or duplicate entry.');
    }
    frontierIds.add(id);
  }
}

interface EncodedDraft {
  kind: 2;
  workspaceId: string;
  establishmentId: string;
  actorDeviceId: string;
  actorSequence: string;
  previousActorEventId: string;
  causalFrontier: Array<{ deviceId: string; sequence: string }>;
  administratorKeys: Array<{ deviceId: string; publicKey: string }>;
  targetDeviceId: string;
  targetPublicKey: string;
  role: 0 | 1 | 2;
  capabilities: string;
  pakeTranscriptHash: string;
  issuedAtMs: string;
  reason: string;
}

function encodeDraft(draft: MembershipEventDraftBuildWire): EncodedDraft {
  if (draft.kind !== 2 || !draft.targetPublicKey || !draft.role
    && draft.role !== 0 || !draft.pakeTranscriptHash || !draft.previousActorEventId) {
    throw new Error('Cannot encode an incomplete AdmitDevice draft.');
  }
  return {
    kind: 2,
    workspaceId: toBase64(draft.workspaceId),
    establishmentId: toBase64(draft.establishmentId),
    actorDeviceId: toBase64(draft.actorDeviceId),
    actorSequence: decimal(draft.actorSequence, 'actor sequence', 2n),
    previousActorEventId: toBase64(draft.previousActorEventId),
    causalFrontier: draft.causalFrontier.map((entry) => ({
      deviceId: toBase64(entry.deviceId),
      sequence: decimal(entry.sequence, 'frontier sequence', 1n),
    })),
    administratorKeys: draft.administratorKeys.map((item) => ({
      deviceId: toBase64(item.deviceId),
      publicKey: toBase64(item.publicKey),
    })),
    targetDeviceId: toBase64(draft.targetDeviceId),
    targetPublicKey: toBase64(draft.targetPublicKey),
    role: draft.role,
    capabilities: decimal(draft.capabilities, 'capabilities'),
    pakeTranscriptHash: toBase64(draft.pakeTranscriptHash),
    issuedAtMs: decimal(draft.issuedAtMs, 'issued-at timestamp'),
    reason: toBase64(draft.reason),
  };
}

function decodeDraft(value: unknown): MembershipEventDraftBuildWire {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Admission draft payload must be an object.');
  }
  const item = value as Record<string, unknown>;
  const expectedKeys = [
    'kind', 'workspaceId', 'establishmentId', 'actorDeviceId', 'actorSequence',
    'previousActorEventId', 'causalFrontier', 'administratorKeys', 'targetDeviceId',
    'targetPublicKey', 'role', 'capabilities', 'pakeTranscriptHash', 'issuedAtMs', 'reason',
  ];
  if (Object.keys(item).sort().join(',') !== expectedKeys.slice().sort().join(',')
    || item.kind !== 2 || (item.role !== 0 && item.role !== 1 && item.role !== 2)
    || !Array.isArray(item.causalFrontier) || !Array.isArray(item.administratorKeys)) {
    throw new Error('Admission draft has unknown, missing or invalid fields.');
  }
  const draft: MembershipEventDraftBuildWire = {
    kind: 2,
    workspaceId: fromBase64(String(item.workspaceId), 'workspace ID', 256),
    establishmentId: fromBase64(String(item.establishmentId), 'establishment ID', 256),
    actorDeviceId: fromBase64(String(item.actorDeviceId), 'actor device ID', 256),
    actorSequence: parseDecimal(item.actorSequence, 'actor sequence', 2n),
    previousActorEventId: fromBase64(String(item.previousActorEventId), 'previous event ID', 32),
    causalFrontier: item.causalFrontier.map((entry: unknown) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid admission frontier entry.');
      const row = entry as Record<string, unknown>;
      if (Object.keys(row).sort().join(',') !== 'deviceId,sequence') throw new Error('Invalid admission frontier fields.');
      return {
        deviceId: fromBase64(String(row.deviceId), 'frontier device ID', 256),
        sequence: parseDecimal(row.sequence, 'frontier sequence', 1n),
      };
    }),
    administratorKeys: item.administratorKeys.map((entry: unknown) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid admission administrator entry.');
      const row = entry as Record<string, unknown>;
      if (Object.keys(row).sort().join(',') !== 'deviceId,publicKey') throw new Error('Invalid admission administrator fields.');
      return {
        deviceId: fromBase64(String(row.deviceId), 'administrator device ID', 256),
        publicKey: fromBase64(String(row.publicKey), 'administrator public key', 65),
      };
    }),
    targetDeviceId: fromBase64(String(item.targetDeviceId), 'target device ID', 256),
    targetPublicKey: fromBase64(String(item.targetPublicKey), 'target public key', 65),
    role: item.role,
    capabilities: parseDecimal(item.capabilities, 'capabilities'),
    pakeTranscriptHash: fromBase64(String(item.pakeTranscriptHash), 'PAKE transcript hash', 32),
    issuedAtMs: parseDecimal(item.issuedAtMs, 'issued-at timestamp'),
    reason: fromBase64(String(item.reason), 'event reason', 512, true),
  };
  if (draft.previousActorEventId?.length !== 32 || draft.targetPublicKey?.length !== 65
    || draft.pakeTranscriptHash?.length !== 32) {
    throw new Error('Admission draft contains an invalid fixed-width field.');
  }
  return draft;
}

export function encodeMembershipAdmissionOffer(offer: MembershipAdmissionOffer): Uint8Array {
  const body = {
    protocolVersion: PROTOCOL_VERSION,
    expiresAtMs: offer.expiresAtMs,
    eventId: toBase64(offer.eventId),
    proofChallenge: toBase64(offer.proofChallenge),
    anchor: {
      ownerDeviceId: toBase64(offer.anchor.ownerDeviceId),
      ownerPublicKey: toBase64(offer.anchor.ownerPublicKey),
    },
    draft: encodeDraft(offer.draft),
  };
  const bytes = encoder.encode(JSON.stringify(body));
  if (bytes.length > MAX_WIRE_BYTES) throw new Error('Membership admission offer exceeds 64 KiB.');
  return bytes;
}

export function decodeMembershipAdmissionOffer(bytes: Uint8Array): MembershipAdmissionOffer {
  if (!bytes.length || bytes.length > MAX_WIRE_BYTES) throw new Error('Membership admission offer has invalid size.');
  let value: unknown;
  try { value = JSON.parse(decoder.decode(bytes)); } catch { throw new Error('Membership admission offer is not valid UTF-8 JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Membership admission offer must be an object.');
  const body = value as Record<string, unknown>;
  if (Object.keys(body).sort().join(',') !== 'anchor,draft,eventId,expiresAtMs,proofChallenge,protocolVersion'
    || body.protocolVersion !== PROTOCOL_VERSION
    || !Number.isSafeInteger(body.expiresAtMs) || (body.expiresAtMs as number) <= 0) {
    throw new Error('Membership admission offer has unsupported or malformed fields.');
  }
  const draft = decodeDraft(body.draft);
  if (!body.anchor || typeof body.anchor !== 'object' || Array.isArray(body.anchor)) {
    throw new Error('Admission offer is missing its trusted Genesis anchor.');
  }
  const anchorValue = body.anchor as Record<string, unknown>;
  if (Object.keys(anchorValue).sort().join(',') !== 'ownerDeviceId,ownerPublicKey') {
    throw new Error('Admission offer trusted Genesis anchor has unknown or missing fields.');
  }
  const anchor = {
    ownerDeviceId: fromBase64(String(anchorValue.ownerDeviceId), 'Genesis owner device ID', 256),
    ownerPublicKey: fromBase64(String(anchorValue.ownerPublicKey), 'Genesis owner public key', 65),
  };
  if (!anchor.ownerDeviceId.length || anchor.ownerPublicKey.length !== 65) {
    throw new Error('Admission offer trusted Genesis anchor is invalid.');
  }
  const eventId = fromBase64(String(body.eventId), 'event ID', 32);
  const proofChallenge = fromBase64(String(body.proofChallenge), 'proof challenge', 128);
  if (eventId.length !== 32 || proofChallenge.length !== 88) {
    throw new Error('Membership admission offer has an invalid event ID or proof challenge.');
  }
  const offer = { eventId, proofChallenge, expiresAtMs: body.expiresAtMs as number, anchor, draft };
  if (!equalBytes(encoder.encode(JSON.stringify({
    protocolVersion: PROTOCOL_VERSION,
    expiresAtMs: offer.expiresAtMs,
    eventId: toBase64(offer.eventId),
    proofChallenge: toBase64(offer.proofChallenge),
    anchor: {
      ownerDeviceId: toBase64(offer.anchor.ownerDeviceId),
      ownerPublicKey: toBase64(offer.anchor.ownerPublicKey),
    },
    draft: encodeDraft(offer.draft),
  })), bytes)) {
    throw new Error('Membership admission offer is not canonically encoded.');
  }
  return offer;
}

function encodeMessage(message: MembershipAdmissionMessage): string {
  const bytes = encoder.encode(JSON.stringify(message));
  if (bytes.length > MAX_WIRE_BYTES) throw new Error('Membership admission message exceeds 64 KiB.');
  return toBase64(bytes);
}

function decodeMessage(value: string): MembershipAdmissionMessage {
  const bytes = fromBase64(value, 'message', MAX_WIRE_BYTES);
  let parsed: unknown;
  try { parsed = JSON.parse(decoder.decode(bytes)); } catch { throw new Error('Membership admission message is invalid UTF-8 JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Membership admission message must be an object.');
  const message = parsed as Record<string, unknown>;
  if (message.version !== PROTOCOL_VERSION || typeof message.type !== 'string') {
    throw new Error('Unsupported membership admission message version or type.');
  }
  const canonical = JSON.stringify(parsed);
  if (canonical !== decoder.decode(bytes)) throw new Error('Membership admission message is not canonically encoded.');
  if (message.type === 'offer' && typeof message.offer === 'string'
    && Object.keys(message).sort().join(',') === 'offer,type,version') {
    return message as MembershipAdmissionMessage;
  }
  if (message.type === 'proof' && typeof message.eventId === 'string'
    && typeof message.signature === 'string'
    && Object.keys(message).sort().join(',') === 'eventId,signature,type,version') {
    fromBase64(message.eventId, 'proof event ID', 32);
    if (fromBase64(message.signature, 'target proof signature', 64).length !== 64) throw new Error('Invalid target proof signature length.');
    return message as MembershipAdmissionMessage;
  }
  if (message.type === 'resume_proof' && typeof message.eventId === 'string'
    && typeof message.signature === 'string'
    && Object.keys(message).sort().join(',') === 'eventId,signature,type,version') {
    if (fromBase64(message.eventId, 'resume proof event ID', 32).length !== 32
      || fromBase64(message.signature, 'resume proof signature', 64).length !== 64) {
      throw new Error('Invalid admission resume proof fields.');
    }
    return message as MembershipAdmissionMessage;
  }
  if (message.type === 'decline'
    && (message.reason === 'user_cancelled' || message.reason === 'offer_expired')
    && Object.keys(message).sort().join(',') === 'reason,type,version') {
    return message as MembershipAdmissionMessage;
  }
  if (message.type === 'grant' && typeof message.eventId === 'string' && typeof message.envelope === 'string'
    && Object.keys(message).sort().join(',') === 'envelope,eventId,type,version') {
    fromBase64(message.eventId, 'grant event ID', 32);
    fromBase64(message.envelope, 'canonical event envelope', MAX_EVENT_BYTES);
    return message as MembershipAdmissionMessage;
  }
  if (message.type === 'history_manifest'
    && Number.isSafeInteger(message.revision) && (message.revision as number) > 0
    && Number.isSafeInteger(message.eventCount) && (message.eventCount as number) > 0
    && (message.eventCount as number) <= 4096
    && typeof message.frontierDigest === 'string'
    && Object.keys(message).sort().join(',') === 'eventCount,frontierDigest,revision,type,version') {
    if (fromBase64(message.frontierDigest, 'history frontier digest', 32).length !== 32) {
      throw new Error('Membership history manifest frontier digest must be 32 bytes.');
    }
    return message as MembershipAdmissionMessage;
  }
  if (message.type === 'history_page'
    && Number.isSafeInteger(message.pageIndex) && (message.pageIndex as number) >= 0
    && Array.isArray(message.events) && message.events.length > 0 && message.events.length <= 64
    && Object.keys(message).sort().join(',') === 'events,pageIndex,type,version') {
    const seen = new Set<string>();
    for (const entry of message.events) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('Membership history page contains an invalid event entry.');
      }
      const row = entry as Record<string, unknown>;
      if (Object.keys(row).sort().join(',') !== 'envelope,eventId'
        || typeof row.eventId !== 'string' || typeof row.envelope !== 'string') {
        throw new Error('Membership history page event has unknown or missing fields.');
      }
      if (fromBase64(row.eventId, 'history event ID', 32).length !== 32
        || fromBase64(row.envelope, 'history canonical envelope', MAX_EVENT_BYTES).length === 0
        || seen.has(row.eventId)) {
        throw new Error('Membership history page contains an invalid or duplicate event.');
      }
      seen.add(row.eventId);
    }
    return message as MembershipAdmissionMessage;
  }
  if (message.type === 'ack' && typeof message.eventId === 'string'
    && Number.isSafeInteger(message.revision) && (message.revision as number) > 0
    && typeof message.frontierDigest === 'string'
    && Object.keys(message).sort().join(',') === 'eventId,frontierDigest,revision,type,version') {
    fromBase64(message.eventId, 'ack event ID', 32);
    if (fromBase64(message.frontierDigest, 'ack frontier digest', 32).length !== 32) {
      throw new Error('Admission ACK frontier digest must be exactly 32 bytes.');
    }
    return message as MembershipAdmissionMessage;
  }
  throw new Error('Unknown or malformed membership admission message.');
}

export function createNoiseMembershipAdmissionChannel(connectionHandle: string): MembershipAdmissionChannel {
  if (!connectionHandle.trim()) throw new Error('Authenticated Noise connection handle is required.');
  return {
    async send(message) {
      const result = await PakeCoreBridge.sendNoiseMessage({
        connectionHandle,
        payload: encodeMessage(message),
      });
      if (!result.sent) throw new Error('Native Noise transport did not send the admission message.');
    },
    async receive() {
      const result = await PakeCoreBridge.receiveNoiseMessage({ connectionHandle });
      return decodeMessage(result.payload);
    },
  };
}

async function createOffer(
  draft: MembershipEventDraftBuildWire,
  transcriptHash: Uint8Array,
  expiresAtMs: number,
  now: number,
  anchor: { ownerDeviceId: Uint8Array; ownerPublicKey: Uint8Array },
  runtime?: MembershipEventBuilderRuntime,
): Promise<MembershipAdmissionOffer> {
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= now
    || expiresAtMs - now > MAX_OFFER_TTL_MS) {
    throw new Error('Admission offer expiry must be within the next five minutes.');
  }
  validateDraft(draft, {
    workspaceId: draft.workspaceId,
    establishmentId: draft.establishmentId,
    inviterDeviceId: draft.actorDeviceId,
    joiningDeviceId: draft.targetDeviceId,
    transcriptHash,
  });
  const prepared = runtime
    ? await runtime.prepare(draft)
    : await prepareMembershipEventWithWasm(draft);
  return {
    eventId: prepared.eventId,
    proofChallenge: encodeAdmissionProofChallenge(prepared.eventId, transcriptHash),
    expiresAtMs,
    anchor: {
      ownerDeviceId: new Uint8Array(anchor.ownerDeviceId),
      ownerPublicKey: new Uint8Array(anchor.ownerPublicKey),
    },
    draft,
  };
}

function assertMetadataMatchesOffer(
  metadata: MembershipEventMetadataWire,
  offer: MembershipAdmissionOffer,
): void {
  if (!equalBytes(metadata.eventId, offer.eventId)
    || metadata.kind !== 2
    || !equalBytes(metadata.workspaceId, offer.draft.workspaceId)
    || !equalBytes(metadata.establishmentId, offer.draft.establishmentId)
    || !equalBytes(metadata.actorDeviceId, offer.draft.actorDeviceId)
    || metadata.actorSequence !== offer.draft.actorSequence
    || !equalBytes(metadata.previousActorEventId ?? new Uint8Array(0), offer.draft.previousActorEventId ?? new Uint8Array(0))) {
    throw new Error('Admission grant event does not match the approved PAKE-bound offer.');
  }
}

export interface RunMembershipAdmissionInviterInput {
  channel: MembershipAdmissionChannel;
  repository: AdmissionRepository;
  workspaceId: string;
  establishmentId: string;
  localDeviceId: Uint8Array;
  joiningDeviceId: Uint8Array;
  transcriptHash: Uint8Array;
  draft: MembershipEventDraftBuildWire;
  administratorSigners: MembershipEventBuildPlan['administratorSigners'];
  approve: (request: MembershipAdmissionApproval) => Promise<boolean>;
  expiresAtMs?: number;
  now?: () => number;
  builderRuntime?: MembershipEventBuilderRuntime;
}

export async function runMembershipAdmissionInviter(
  input: RunMembershipAdmissionInviterInput,
): Promise<{ status: 'accepted' | 'cancelled'; eventId?: Uint8Array; canonicalEnvelope?: Uint8Array }> {
  const now = input.now ?? Date.now;
  const currentTime = now();
  if (!input.workspaceId.trim() || !input.establishmentId.trim()
    || input.transcriptHash.length !== 32
    || !equalBytes(input.draft.workspaceId, encoder.encode(input.workspaceId))
    || !equalBytes(input.draft.establishmentId, encoder.encode(input.establishmentId))
    || !equalBytes(input.draft.pakeTranscriptHash ?? new Uint8Array(0), input.transcriptHash)
    || !equalBytes(input.draft.actorDeviceId, input.localDeviceId)
    || !equalBytes(input.draft.targetDeviceId, input.joiningDeviceId)) {
    throw new Error('Inviter admission input does not match the local device, target or PAKE session.');
  }
  const snapshot = await input.repository.getSnapshot(input.workspaceId, input.establishmentId);
  if (snapshot.anchor.workspaceId !== input.workspaceId
    || snapshot.anchor.establishmentId !== input.establishmentId) {
    throw new Error('Inviter has no matching trusted membership anchor.');
  }
  const offer = await createOffer(
    input.draft,
    input.transcriptHash,
    input.expiresAtMs ?? currentTime + 60_000,
    currentTime,
    {
      ownerDeviceId: snapshot.anchor.ownerDeviceId,
      ownerPublicKey: snapshot.anchor.ownerPublicKey,
    },
    input.builderRuntime,
  );
  const offerBytes = encodeMembershipAdmissionOffer(offer);
  await input.channel.send({ version: 2, type: 'offer', offer: toBase64(offerBytes) });

  const proof = await input.channel.receive();
  if (proof.type === 'decline') return { status: 'cancelled' };
  if (proof.type !== 'proof' || !equalBytes(fromBase64(proof.eventId, 'proof event ID', 32), offer.eventId)) {
    throw new Error('Inviter expected a proof for the exact current admission event.');
  }
  if (now() >= offer.expiresAtMs) {
    await input.channel.send({ version: 2, type: 'decline', reason: 'offer_expired' });
    return { status: 'cancelled' };
  }

  const approved = await input.approve({
    workspaceId: input.workspaceId,
    establishmentId: input.establishmentId,
    inviterDeviceId: input.localDeviceId,
    joiningDeviceId: input.joiningDeviceId,
    role: input.draft.role!,
    capabilities: input.draft.capabilities,
    targetPublicKey: input.draft.targetPublicKey!,
    trustedGenesisOwnerDeviceId: offer.anchor.ownerDeviceId,
    trustedGenesisOwnerPublicKey: offer.anchor.ownerPublicKey,
    expiresAtMs: offer.expiresAtMs,
  });
  if (!approved) {
    await input.channel.send({ version: 2, type: 'decline', reason: 'user_cancelled' });
    return { status: 'cancelled' };
  }

  const result = await buildAndAppendLocalMembershipEvent({
    repository: input.repository,
    workspaceId: input.workspaceId,
    establishmentId: input.establishmentId,
    localDeviceId: input.localDeviceId,
    plan: {
      draft: input.draft,
      administratorSigners: input.administratorSigners,
      targetProofSignature: fromBase64(proof.signature, 'target proof signature', 64),
    },
    builderRuntime: input.builderRuntime,
  });

  try {
    await input.channel.send({
      version: 2,
      type: 'grant',
      eventId: toBase64(result.eventId),
      envelope: toBase64(result.canonicalEnvelope),
    });
    const manifest = await input.repository.getMembershipHistoryManifest(
      input.workspaceId, input.establishmentId,
    );
    await input.channel.send({
      version: 2,
      type: 'history_manifest',
      revision: manifest.revision,
      eventCount: manifest.eventIds.length,
      frontierDigest: toBase64(manifest.frontierDigest),
    });
    let offset = 0;
    let pageIndex = 0;
    while (offset < manifest.eventIds.length) {
      let limit = Math.min(32, manifest.eventIds.length - offset);
      let pageMessage: MembershipAdmissionMessage | undefined;
      while (!pageMessage) {
        const rows = await input.repository.getMembershipHistoryPage(
          input.workspaceId, input.establishmentId, manifest, offset, limit,
        );
        const candidate: MembershipAdmissionMessage = {
          version: 2,
          type: 'history_page',
          pageIndex,
          events: rows.map((row) => ({
            eventId: toBase64(Uint8Array.from(row.eventId.match(/.{2}/g) ?? [], (part) => Number.parseInt(part, 16))),
            envelope: toBase64(row.canonicalEnvelope),
          })),
        };
        try {
          encodeMessage(candidate);
          pageMessage = candidate;
        } catch (error) {
          if (limit === 1) throw error;
          limit = Math.max(1, Math.floor(limit / 2));
        }
      }
      const sentCount = pageMessage.type === 'history_page' ? pageMessage.events.length : 0;
      await input.channel.send(pageMessage);
      offset += sentCount;
      pageIndex += 1;
    }
    const ack = await input.channel.receive();
    if (ack.type !== 'ack' || !equalBytes(fromBase64(ack.eventId, 'ack event ID', 32), result.eventId)
      || ack.revision !== manifest.revision
      || !equalBytes(fromBase64(ack.frontierDigest, 'ack frontier digest', 32), manifest.frontierDigest)) {
      throw new Error('Joiner did not acknowledge the exact committed admission event and history frontier.');
    }
    await input.repository.markAdmissionDeliveryAcknowledged(
      input.workspaceId, input.establishmentId, result.eventId, input.localDeviceId, input.joiningDeviceId,
    );
  } catch (error) {
    throw new AdmissionGrantDeliveryPendingError(result.eventId, result.canonicalEnvelope, error);
  }
  return {
    status: 'accepted',
    eventId: result.eventId,
    canonicalEnvelope: result.canonicalEnvelope,
  };
}

export interface RunMembershipAdmissionJoinerInput {
  channel: MembershipAdmissionChannel;
  repository: AdmissionRepository;
  workspaceId: string;
  establishmentId: string;
  localDeviceId: Uint8Array;
  inviterDeviceId: Uint8Array;
  transcriptHash: Uint8Array;
  identity: MembershipSigningIdentity;
  approve: (request: MembershipAdmissionApproval) => Promise<boolean>;
  now?: () => number;
  builderRuntime?: MembershipEventBuilderRuntime;
}

export async function runMembershipAdmissionJoiner(
  input: RunMembershipAdmissionJoinerInput,
): Promise<{ status: 'accepted' | 'cancelled'; eventId?: Uint8Array }> {
  const now = input.now ?? Date.now;
  if (input.transcriptHash.length !== 32) throw new Error('Joiner requires a 32-byte confirmed PAKE transcript hash.');

  const message = await input.channel.receive();
  if (message.type !== 'offer') throw new Error('Joiner expected an admission offer.');
  const offer = decodeMembershipAdmissionOffer(fromBase64(message.offer, 'admission offer'));
  if (offer.expiresAtMs <= now() || offer.expiresAtMs - now() > MAX_OFFER_TTL_MS) {
    await input.channel.send({ version: 2, type: 'decline', reason: 'offer_expired' });
    return { status: 'cancelled' };
  }
  validateDraft(offer.draft, {
    workspaceId: encoder.encode(input.workspaceId),
    establishmentId: encoder.encode(input.establishmentId),
    inviterDeviceId: input.inviterDeviceId,
    joiningDeviceId: input.localDeviceId,
    transcriptHash: input.transcriptHash,
  });
  const localPublicKey = await input.identity.getPublicKey();
  if (!equalBytes(localPublicKey, offer.draft.targetPublicKey!)) {
    throw new Error('Admission offer target public key does not match this device Keystore identity.');
  }
  const prepared = input.builderRuntime
    ? await input.builderRuntime.prepare(offer.draft)
    : await prepareMembershipEventWithWasm(offer.draft);
  if (!equalBytes(prepared.eventId, offer.eventId)
    || !equalBytes(encodeAdmissionProofChallenge(prepared.eventId, input.transcriptHash), offer.proofChallenge)) {
    throw new Error('Admission offer event digest or PAKE-bound proof challenge is inconsistent.');
  }

  const approved = await input.approve({
    workspaceId: input.workspaceId,
    establishmentId: input.establishmentId,
    inviterDeviceId: input.inviterDeviceId,
    joiningDeviceId: input.localDeviceId,
    role: offer.draft.role!,
    capabilities: offer.draft.capabilities,
    targetPublicKey: localPublicKey,
    trustedGenesisOwnerDeviceId: offer.anchor.ownerDeviceId,
    trustedGenesisOwnerPublicKey: offer.anchor.ownerPublicKey,
    expiresAtMs: offer.expiresAtMs,
  });
  if (!approved) {
    await input.channel.send({ version: 2, type: 'decline', reason: 'user_cancelled' });
    return { status: 'cancelled' };
  }
  if (now() >= offer.expiresAtMs) {
    await input.channel.send({ version: 2, type: 'decline', reason: 'offer_expired' });
    return { status: 'cancelled' };
  }
  const session = await input.repository.beginAdmissionSession({
    workspaceId: input.workspaceId,
    establishmentId: input.establishmentId,
    eventId: offer.eventId,
    inviterDeviceId: input.inviterDeviceId,
    joiningDeviceId: input.localDeviceId,
    ownerDeviceId: offer.anchor.ownerDeviceId,
    ownerPublicKey: offer.anchor.ownerPublicKey,
    targetPublicKey: localPublicKey,
    expiresAtMs: offer.expiresAtMs,
    nowMs: now(),
  });
  if (session.state !== 'approved') {
    throw new Error('This admission already has durable progress; a fresh-offer restart is forbidden. Resume it through a new authenticated session.');
  }
  const pinnedSnapshot = await input.repository.getSnapshot(input.workspaceId, input.establishmentId);
  if (!equalBytes(pinnedSnapshot.anchor.ownerDeviceId, offer.anchor.ownerDeviceId)
    || !equalBytes(pinnedSnapshot.anchor.ownerPublicKey, offer.anchor.ownerPublicKey)) {
    throw new Error('Persisted trusted Genesis anchor does not match the explicitly approved inviter anchor.');
  }

  if (now() >= offer.expiresAtMs) {
    await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: offer.eventId, expectedState: 'approved', nextState: 'expired', nowMs: now(),
    });
    await input.channel.send({ version: 2, type: 'decline', reason: 'offer_expired' });
    return { status: 'cancelled' };
  }
  const signature = await signAdmissionProof(offer.draft, input.identity, input.builderRuntime);
  // Persist the recovery boundary before sending proof. A crash after this write
  // resumes with a fresh PAKE-bound proof rather than replaying the old signature.
  await input.repository.transitionAdmissionSession({
    workspaceId: input.workspaceId, establishmentId: input.establishmentId,
    eventId: offer.eventId, expectedState: 'approved', nextState: 'proof_sent', nowMs: now(),
  });
  await input.channel.send({
    version: 2,
    type: 'proof',
    eventId: toBase64(offer.eventId),
    signature: toBase64(signature),
  });

  const grant = await input.channel.receive();
  if (grant.type === 'decline') {
    await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: offer.eventId, expectedState: 'proof_sent', nextState: 'cancelled', nowMs: now(),
    });
    return { status: 'cancelled' };
  }
  if (grant.type !== 'grant'
    || !equalBytes(fromBase64(grant.eventId, 'grant event ID', 32), offer.eventId)) {
    throw new Error('Joiner expected the inviter grant for the exact approved admission event.');
  }
  const envelope = fromBase64(grant.envelope, 'canonical event envelope', MAX_EVENT_BYTES);
  const inspect = input.builderRuntime?.inspect ?? inspectCanonicalMembershipEventWithWasm;
  const metadata = await inspect(envelope);
  assertMetadataMatchesOffer(metadata, offer);

  const admissionPeerId = 'admission:' + toHex(offer.eventId) + ':' + toHex(input.inviterDeviceId);
  let peerCursor = await input.repository.getPeerCursor(
    input.workspaceId,
    input.establishmentId,
    admissionPeerId,
  );
  if (!Number.isSafeInteger(peerCursor) || peerCursor < 0 || peerCursor >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Joiner membership peer cursor is outside safe integer bounds.');
  }
  const initialReport = await input.repository.applyInboundBatch({
    workspaceId: input.workspaceId,
    establishmentId: input.establishmentId,
    peerId: admissionPeerId,
    expectedCursor: peerCursor,
    nextCursor: peerCursor + 1,
    canonicalEnvelopes: [envelope],
  });
  if (initialReport.disputedEvents || initialReport.rejectedEvents) {
    throw new Error('Admission grant conflicts with the trusted membership history.');
  }
  await input.repository.transitionAdmissionSession({
    workspaceId: input.workspaceId, establishmentId: input.establishmentId,
    eventId: offer.eventId, expectedState: 'proof_sent', nextState: 'grant_received',
    importedEventIds: [toHex(offer.eventId)], nowMs: now(),
  });
  await input.repository.transitionAdmissionSession({
    workspaceId: input.workspaceId, establishmentId: input.establishmentId,
    eventId: offer.eventId, expectedState: 'grant_received', nextState: 'history_importing', nowMs: now(),
  });

  const manifestMessage = await input.channel.receive();
  if (manifestMessage.type !== 'history_manifest') {
    throw new Error('Joiner expected the inviter membership history manifest.');
  }
  const expectedDigest = fromBase64(manifestMessage.frontierDigest, 'history frontier digest', 32);
  if (manifestMessage.eventCount < 1 || manifestMessage.eventCount > 4096
    || manifestMessage.revision < 1 || expectedDigest.length !== 32) {
    throw new Error('Inviter membership history manifest is outside protocol bounds.');
  }
  const receivedIds = new Set<string>();
  let receivedCount = 0;
  let expectedPageIndex = 0;
  while (receivedCount < manifestMessage.eventCount) {
    const pageMessage = await input.channel.receive();
    if (pageMessage.type !== 'history_page' || pageMessage.pageIndex !== expectedPageIndex
      || receivedCount + pageMessage.events.length > manifestMessage.eventCount) {
      throw new Error('Membership history page sequence or event count is invalid.');
    }
    const pageEnvelopes: Uint8Array[] = [];
    for (const entry of pageMessage.events) {
      const pageEventId = fromBase64(entry.eventId, 'history event ID', 32);
      const pageEnvelope = fromBase64(entry.envelope, 'history canonical envelope', MAX_EVENT_BYTES);
      const pageMetadata = await inspect(pageEnvelope);
      const id = toHex(pageEventId);
      if (pageEventId.length !== 32 || receivedIds.has(id)
        || !equalBytes(pageMetadata.eventId, pageEventId)
        || !equalBytes(pageMetadata.workspaceId, encoder.encode(input.workspaceId))
        || !equalBytes(pageMetadata.establishmentId, encoder.encode(input.establishmentId))) {
        throw new Error('Membership history page contains a duplicate or mismatched canonical event.');
      }
      receivedIds.add(id);
      pageEnvelopes.push(pageEnvelope);
    }
    peerCursor = await input.repository.getPeerCursor(
      input.workspaceId, input.establishmentId, admissionPeerId,
    );
    if (peerCursor >= Number.MAX_SAFE_INTEGER) throw new Error('Joiner membership peer cursor exhausted.');
    const report = await input.repository.applyInboundBatch({
      workspaceId: input.workspaceId,
      establishmentId: input.establishmentId,
      peerId: admissionPeerId,
      expectedCursor: peerCursor,
      nextCursor: peerCursor + 1,
      canonicalEnvelopes: pageEnvelopes,
    });
    if (report.disputedEvents || report.rejectedEvents) {
      throw new Error('Transferred membership history contains disputed or rejected events.');
    }
    await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: offer.eventId, expectedState: 'history_importing', nextState: 'history_importing',
      importedEventIds: pageMessage.events.map((entry) => toHex(fromBase64(entry.eventId, 'history event ID', 32))),
      nowMs: now(),
    });
    receivedCount += pageEnvelopes.length;
    expectedPageIndex += 1;
  }
  if (!receivedIds.has(toHex(offer.eventId))) {
    throw new Error('Transferred membership history does not contain the committed admission event.');
  }
  const localManifest = await input.repository.getMembershipHistoryManifest(
    input.workspaceId, input.establishmentId,
  );
  const receivedEventIds = [...receivedIds].sort();
  if (localManifest.revision !== manifestMessage.revision
    || localManifest.eventIds.length !== manifestMessage.eventCount
    || localManifest.eventIds.some((id, index) => id !== receivedEventIds[index])
    || !equalBytes(localManifest.frontierDigest, expectedDigest)) {
    throw new Error('Imported membership history does not match the inviter event set and final frontier digest.');
  }
  const registry = await input.repository.listRegistry(input.workspaceId, input.establishmentId);
  const admitted = registry.find((row: MembershipRegistryRecord) => row.deviceId === toHex(input.localDeviceId));
  if (!admitted || admitted.status !== 'active'
    || admitted.admissionEventId !== toHex(offer.eventId)
    || !equalBytes(admitted.publicKey, localPublicKey)) {
    throw new Error('Durable membership projection does not contain this device as the admitted active identity.');
  }
  await input.repository.transitionAdmissionSession({
    workspaceId: input.workspaceId, establishmentId: input.establishmentId,
    eventId: offer.eventId, expectedState: 'history_importing', nextState: 'history_verified',
    manifest: {
      revision: manifestMessage.revision,
      eventIds: receivedEventIds,
      frontierDigest: expectedDigest,
    },
    nowMs: now(),
  });
  await input.repository.transitionAdmissionSession({
    workspaceId: input.workspaceId, establishmentId: input.establishmentId,
    eventId: offer.eventId, expectedState: 'history_verified', nextState: 'ack_pending', nowMs: now(),
  });
  await input.channel.send({
    version: 2, type: 'ack', eventId: toBase64(offer.eventId),
    revision: manifestMessage.revision, frontierDigest: toBase64(expectedDigest),
  });
  await input.repository.transitionAdmissionSession({
    workspaceId: input.workspaceId, establishmentId: input.establishmentId,
    eventId: offer.eventId, expectedState: 'ack_pending', nextState: 'completed', nowMs: now(),
  });
  return { status: 'accepted', eventId: offer.eventId };
}


export interface RunMembershipAdmissionResumeJoinerInput {
  /** Must already be authenticated and bound to inviterDeviceId by PAKE/Noise. */
  channel: MembershipAdmissionChannel;
  repository: Pick<MembershipIndexedDbRepository,
    | 'getAdmissionSession'
    | 'transitionAdmissionSession'
    | 'getPeerCursor'
    | 'applyInboundBatch'
    | 'getMembershipHistoryManifest'
    | 'listRegistry'
  >;
  workspaceId: string;
  establishmentId: string;
  eventId: Uint8Array;
  localDeviceId: Uint8Array;
  inviterDeviceId: Uint8Array;
  transcriptHash: Uint8Array;
  identity: MembershipSigningIdentity;
  now?: () => number;
  builderRuntime?: MembershipEventBuilderRuntime;
}

/**
 * Resume a persisted joiner admission over a NEW authenticated PAKE/Noise
 * session. The proof is freshly signed over this session's transcript; no old
 * proof, PAKE scalar, Noise secret or session key is read from storage.
 */
export async function resumeMembershipAdmissionJoiner(
  input: RunMembershipAdmissionResumeJoinerInput,
): Promise<{ status: 'accepted' | 'cancelled'; eventId?: Uint8Array }> {
  const now = input.now ?? Date.now;
  if (input.eventId.length !== 32 || input.transcriptHash.length !== 32
    || !input.localDeviceId.length || !input.inviterDeviceId.length) {
    throw new Error('Admission resume requires exact device/event identities and a 32-byte PAKE transcript.');
  }
  let session = await input.repository.getAdmissionSession(
    input.workspaceId, input.establishmentId, input.eventId,
  );
  if (!session) throw new Error('No durable admission session exists for this exact establishment and event.');
  const eventIdHex = toHex(input.eventId);
  if (session.eventId !== eventIdHex
    || session.inviterDeviceId !== toHex(input.inviterDeviceId)
    || session.joiningDeviceId !== toHex(input.localDeviceId)) {
    throw new Error('Admission resume identities do not match the persisted session.');
  }
  if (session.state === 'cancelled' || session.state === 'expired' || session.state === 'revoked') {
    throw new Error('Admission session is terminal and cannot be resumed.');
  }
  if (session.state !== 'completed' && now() >= session.expiresAtMs) {
    await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: input.eventId, expectedState: session.state, nextState: 'expired', nowMs: now(),
    });
    throw new Error('Admission session expired; a new explicit approval is required.');
  }
  const localPublicKey = await input.identity.getPublicKey();
  if (!equalBytes(localPublicKey, session.targetPublicKey)) {
    throw new Error('Local Keystore identity does not match the persisted admission target key.');
  }
  const localRegistry = await input.repository.listRegistry(
    input.workspaceId, input.establishmentId, 4096,
  );
  const localMembership = localRegistry.find((row) => row.deviceId === toHex(input.localDeviceId));
  if (localMembership && (localMembership.status !== 'active'
    || localMembership.admissionEventId !== eventIdHex
    || !equalBytes(localMembership.publicKey, localPublicKey))) {
    if (session.state !== 'completed') {
      await input.repository.transitionAdmissionSession({
        workspaceId: input.workspaceId, establishmentId: input.establishmentId,
        eventId: input.eventId, expectedState: session.state, nextState: 'revoked', nowMs: now(),
      });
    }
    throw new Error('Local membership registry no longer authorizes this exact admission event.');
  }
  const signature = await signAdmissionResumeProof(input.eventId, input.transcriptHash, input.identity);
  if (session.state === 'approved') {
    session = await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: input.eventId, expectedState: 'approved', nextState: 'proof_sent', nowMs: now(),
    });
  }
  await input.channel.send({
    version: 2, type: 'resume_proof',
    eventId: toBase64(input.eventId), signature: toBase64(signature),
  });

  const grant = await input.channel.receive();
  if (grant.type === 'decline') {
    await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: input.eventId, expectedState: session.state, nextState: 'cancelled', nowMs: now(),
    });
    return { status: 'cancelled' };
  }
  if (grant.type !== 'grant'
    || !equalBytes(fromBase64(grant.eventId, 'resume grant event ID', 32), input.eventId)) {
    throw new Error('Admission resume expected the exact previously accepted grant.');
  }
  const envelope = fromBase64(grant.envelope, 'resume grant envelope', MAX_EVENT_BYTES);
  const inspect = input.builderRuntime?.inspect ?? inspectCanonicalMembershipEventWithWasm;
  const metadata = await inspect(envelope);
  if (!equalBytes(metadata.eventId, input.eventId)
    || metadata.kind !== 2
    || !equalBytes(metadata.workspaceId, encoder.encode(input.workspaceId))
    || !equalBytes(metadata.establishmentId, encoder.encode(input.establishmentId))
    || !equalBytes(metadata.actorDeviceId, input.inviterDeviceId)) {
    throw new Error('Resumed grant is not the exact AdmitDevice event for this authenticated inviter and scope.');
  }
  const admissionPeerId = 'admission:' + eventIdHex + ':' + toHex(input.inviterDeviceId);
  let cursor = await input.repository.getPeerCursor(
    input.workspaceId, input.establishmentId, admissionPeerId,
  );
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Admission resume cursor is outside safe integer bounds.');
  }
  const grantReport = await input.repository.applyInboundBatch({
    workspaceId: input.workspaceId, establishmentId: input.establishmentId,
    peerId: admissionPeerId, expectedCursor: cursor, nextCursor: cursor + 1,
    canonicalEnvelopes: [envelope],
  });
  if (grantReport.disputedEvents || grantReport.rejectedEvents) {
    throw new Error('Resumed admission grant conflicts with the trusted membership history.');
  }
  if (session.state === 'proof_sent') {
    session = await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: input.eventId, expectedState: 'proof_sent', nextState: 'grant_received',
      importedEventIds: [eventIdHex], nowMs: now(),
    });
  }
  if (session.state === 'grant_received') {
    session = await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: input.eventId, expectedState: 'grant_received', nextState: 'history_importing', nowMs: now(),
    });
  }

  const manifestMessage = await input.channel.receive();
  if (manifestMessage.type !== 'history_manifest') {
    throw new Error('Admission resume expected the inviter history manifest.');
  }
  const expectedDigest = fromBase64(manifestMessage.frontierDigest, 'resume frontier digest', 32);
  if (manifestMessage.eventCount < 1 || manifestMessage.eventCount > 4096
    || manifestMessage.revision < 1 || expectedDigest.length !== 32) {
    throw new Error('Resumed membership history manifest is outside protocol bounds.');
  }
  const receivedIds = new Set<string>();
  let receivedCount = 0;
  let expectedPageIndex = 0;
  while (receivedCount < manifestMessage.eventCount) {
    const pageMessage = await input.channel.receive();
    if (pageMessage.type !== 'history_page' || pageMessage.pageIndex !== expectedPageIndex
      || pageMessage.events.length < 1
      || receivedCount + pageMessage.events.length > manifestMessage.eventCount) {
      throw new Error('Resumed history page sequence or event count is invalid.');
    }
    const pageEnvelopes: Uint8Array[] = [];
    const pageIds: string[] = [];
    for (const entry of pageMessage.events) {
      const pageEventId = fromBase64(entry.eventId, 'resume history event ID', 32);
      const pageEnvelope = fromBase64(entry.envelope, 'resume history envelope', MAX_EVENT_BYTES);
      const pageMetadata = await inspect(pageEnvelope);
      const id = toHex(pageEventId);
      if (receivedIds.has(id) || !equalBytes(pageMetadata.eventId, pageEventId)
        || !equalBytes(pageMetadata.workspaceId, encoder.encode(input.workspaceId))
        || !equalBytes(pageMetadata.establishmentId, encoder.encode(input.establishmentId))) {
        throw new Error('Resumed history contains duplicate or mismatched canonical events.');
      }
      receivedIds.add(id);
      pageIds.push(id);
      pageEnvelopes.push(pageEnvelope);
    }
    cursor = await input.repository.getPeerCursor(
      input.workspaceId, input.establishmentId, admissionPeerId,
    );
    if (cursor >= Number.MAX_SAFE_INTEGER) throw new Error('Admission resume cursor exhausted.');
    const report = await input.repository.applyInboundBatch({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      peerId: admissionPeerId, expectedCursor: cursor, nextCursor: cursor + 1,
      canonicalEnvelopes: pageEnvelopes,
    });
    if (report.disputedEvents || report.rejectedEvents) {
      throw new Error('Resumed membership history contains disputed or rejected events.');
    }
    if (session.state === 'history_importing'
      || session.state === 'history_verified' || session.state === 'ack_pending') {
      session = await input.repository.transitionAdmissionSession({
        workspaceId: input.workspaceId, establishmentId: input.establishmentId,
        eventId: input.eventId, expectedState: session.state, nextState: session.state,
        importedEventIds: pageIds, nowMs: now(),
      });
    }
    receivedCount += pageEnvelopes.length;
    expectedPageIndex += 1;
  }
  if (!receivedIds.has(eventIdHex)) {
    throw new Error('Resumed membership history omits the exact admission event.');
  }
  const localManifest = await input.repository.getMembershipHistoryManifest(
    input.workspaceId, input.establishmentId,
  );
  const receivedEventIds = [...receivedIds].sort();
  if (localManifest.eventIds.length !== manifestMessage.eventCount
    || localManifest.eventIds.some((id, index) => id !== receivedEventIds[index])
    || !equalBytes(localManifest.frontierDigest, expectedDigest)) {
    throw new Error('Resumed membership history does not match the complete event set and frontier digest.');
  }
  const registry = await input.repository.listRegistry(input.workspaceId, input.establishmentId, 4096);
  const admitted = registry.find((row) => row.deviceId === toHex(input.localDeviceId));
  if (!admitted || admitted.status !== 'active' || admitted.admissionEventId !== eventIdHex
    || !equalBytes(admitted.publicKey, localPublicKey)) {
    throw new Error('Resumed local registry does not authorize this exact active device admission.');
  }
  const resumedManifest = {
    revision: manifestMessage.revision, eventIds: receivedEventIds, frontierDigest: expectedDigest,
  };
  if (session.state === 'completed') {
    // The local append-only ledger has just verified the current manifest.
    // Keep the terminal checkpoint immutable, but safely replay the ACK.
  } else if (session.state === 'history_importing') {
    session = await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: input.eventId, expectedState: 'history_importing', nextState: 'history_verified',
      manifest: resumedManifest, nowMs: now(),
    });
  } else if (session.state === 'history_verified' || session.state === 'ack_pending') {
    session = await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: input.eventId, expectedState: session.state, nextState: session.state,
      manifest: resumedManifest, nowMs: now(),
    });
  }
  if (session.state === 'history_verified') {
    session = await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: input.eventId, expectedState: 'history_verified', nextState: 'ack_pending', nowMs: now(),
    });
  }
  if (session.state !== 'ack_pending' && session.state !== 'completed') {
    throw new Error('Admission resume reached an invalid durable checkpoint before ACK.');
  }
  // ACK replay is intentional: the joiner may have committed completion just
  // before the transport failed to deliver the prior ACK to the inviter.
  await input.channel.send({
    version: 2, type: 'ack', eventId: toBase64(input.eventId),
    revision: manifestMessage.revision, frontierDigest: toBase64(expectedDigest),
  });
  if (session.state === 'ack_pending') {
    await input.repository.transitionAdmissionSession({
      workspaceId: input.workspaceId, establishmentId: input.establishmentId,
      eventId: input.eventId, expectedState: 'ack_pending', nextState: 'completed', nowMs: now(),
    });
  }
  return { status: 'accepted', eventId: input.eventId };
}

/**
 * Inviter-side resume. The caller must supply a channel already authenticated
 * to the exact joiningDeviceId with a fresh PAKE/Noise transcript.
 */
export async function runMembershipAdmissionResumeInviter(input: {
  channel: MembershipAdmissionChannel;
  repository: Pick<MembershipIndexedDbRepository,
    | 'getAcceptedEvent'
    | 'listRegistry'
    | 'getMembershipHistoryManifest'
    | 'getMembershipHistoryPage'
    | 'markAdmissionDeliveryAcknowledged'
    | 'listRegistry'
  >;
  workspaceId: string;
  establishmentId: string;
  localDeviceId: Uint8Array;
  joiningDeviceId: Uint8Array;
  eventId: Uint8Array;
  transcriptHash: Uint8Array;
  now?: () => number;
}): Promise<{ status: 'accepted'; eventId: Uint8Array }> {
  const now = input.now ?? Date.now;
  if (input.eventId.length !== 32 || input.transcriptHash.length !== 32
    || !input.localDeviceId.length || !input.joiningDeviceId.length) {
    throw new Error('Inviter resume requires exact identities, event ID and a 32-byte PAKE transcript.');
  }
  const eventIdHex = toHex(input.eventId);
  const joiningDeviceHex = toHex(input.joiningDeviceId);
  const assertTargetStillActive = async (): Promise<MembershipRegistryRecord> => {
    const registry = await input.repository.listRegistry(input.workspaceId, input.establishmentId, 4096);
    const target = registry.find((row) => row.deviceId === joiningDeviceHex);
    if (!target || target.status !== 'active' || target.admissionEventId !== eventIdHex) {
      throw new Error('Refusing admission resume: target is not active under this exact admission event.');
    }
    return target;
  };
  const accepted = await input.repository.getAcceptedEvent(
    input.workspaceId, input.establishmentId, input.eventId,
  );
  if (!accepted || accepted.evaluationStatus !== 'accepted' || accepted.eventKind !== 2
    || accepted.actorDeviceId !== toHex(input.localDeviceId)
    || accepted.admissionTargetDeviceId !== joiningDeviceHex) {
    throw new Error('Admission resume event is not the exact accepted local AdmitDevice delivery.');
  }
  const proof = await input.channel.receive();
  if (proof.type !== 'resume_proof'
    || !equalBytes(fromBase64(proof.eventId, 'resume proof event ID', 32), input.eventId)) {
    throw new Error('Inviter expected a fresh resume proof for the exact admission event.');
  }
  const target = await assertTargetStillActive();
  if (!await verifyAdmissionResumeProof(target.publicKey, input.eventId, input.transcriptHash,
    fromBase64(proof.signature, 'resume proof signature', 64))) {
    throw new Error('Admission resume proof-of-possession is invalid for this PAKE/Noise session.');
  }
  await assertTargetStillActive();
  await input.channel.send({
    version: 2, type: 'grant', eventId: toBase64(input.eventId),
    envelope: toBase64(accepted.canonicalEnvelope),
  });
  await assertTargetStillActive();
  const manifest = await input.repository.getMembershipHistoryManifest(input.workspaceId, input.establishmentId);
  await input.channel.send({
    version: 2, type: 'history_manifest', revision: manifest.revision,
    eventCount: manifest.eventIds.length, frontierDigest: toBase64(manifest.frontierDigest),
  });
  let offset = 0;
  let pageIndex = 0;
  while (offset < manifest.eventIds.length) {
    await assertTargetStillActive();
    let limit = Math.min(32, manifest.eventIds.length - offset);
    let candidate: MembershipAdmissionMessage | undefined;
    while (!candidate) {
      const rows = await input.repository.getMembershipHistoryPage(
        input.workspaceId, input.establishmentId, manifest, offset, limit,
      );
      const message: MembershipAdmissionMessage = {
        version: 2, type: 'history_page', pageIndex,
        events: rows.map((row) => ({
          eventId: toBase64(fromHex(row.eventId, 'history event ID')),
          envelope: toBase64(row.canonicalEnvelope),
        })),
      };
      try { encodeMessage(message); candidate = message; }
      catch (error) {
        if (limit === 1) throw error;
        limit = Math.max(1, Math.floor(limit / 2));
      }
    }
    const count = candidate.type === 'history_page' ? candidate.events.length : 0;
    await assertTargetStillActive();
    await input.channel.send(candidate);
    offset += count;
    pageIndex += 1;
  }
  const ack = await input.channel.receive();
  if (ack.type !== 'ack' || !equalBytes(fromBase64(ack.eventId, 'resume ACK event ID', 32), input.eventId)
    || ack.revision !== manifest.revision
    || !equalBytes(fromBase64(ack.frontierDigest, 'resume ACK frontier digest', 32), manifest.frontierDigest)) {
    throw new Error('Inviter expected an ACK for the exact resumed event and history frontier.');
  }
  await assertTargetStillActive();
  await input.repository.markAdmissionDeliveryAcknowledged(
    input.workspaceId, input.establishmentId, input.eventId,
    input.localDeviceId, input.joiningDeviceId,
  );
  return { status: 'accepted', eventId: input.eventId };
}


/**
 * Outbox-driven inviter resume. The connector must complete a fresh PAKE/Noise
 * exchange, bind the channel to the requested device, and return that session's
 * transcript hash; the old admission proof is never accepted here.
 */
export async function retryPendingMembershipAdmissionResumes(input: {
  repository: Pick<MembershipIndexedDbRepository,
    | 'listPendingAdmissionDeliveries'
    | 'listRegistry'
    | 'getAcceptedEvent'
    | 'getMembershipHistoryManifest'
    | 'getMembershipHistoryPage'
    | 'markAdmissionDeliveryAcknowledged'
  >;
  workspaceId: string;
  establishmentId: string;
  localDeviceId: Uint8Array;
  connectAuthenticatedPeer: (request: {
    joiningDeviceId: Uint8Array;
    eventId: Uint8Array;
  }) => Promise<{ channel: MembershipAdmissionChannel; transcriptHash: Uint8Array }>;
  limit?: number;
  now?: () => number;
}): Promise<{
  attempted: number;
  acknowledgedEventIds: string[];
  pending: Array<{ eventId: string; joiningDeviceId: string; error: string }>;
}> {
  const limit = input.limit ?? 32;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128
    || !input.localDeviceId.length || input.localDeviceId.length > 256) {
    throw new Error('Admission resume retry requires a valid limit and local device identity.');
  }
  const deliveries = await input.repository.listPendingAdmissionDeliveries(
    input.workspaceId, input.establishmentId,
  );
  const acknowledgedEventIds: string[] = [];
  const pending: Array<{ eventId: string; joiningDeviceId: string; error: string }> = [];
  const batch = deliveries.slice(0, limit);
  for (const delivery of batch) {
    const eventId = fromHex(delivery.eventId, 'pending resume event ID');
    const joiningDeviceId = fromHex(delivery.admissionTargetDeviceId ?? '', 'pending resume target device ID');
    try {
      await assertAdmissionTargetStillActive({
        repository: input.repository, workspaceId: input.workspaceId,
        establishmentId: input.establishmentId, joiningDeviceId, eventId,
      });
      const authenticated = await input.connectAuthenticatedPeer({ joiningDeviceId, eventId });
      if (authenticated.transcriptHash.length !== 32) {
        throw new Error('Authenticated resume connector did not return a 32-byte PAKE transcript hash.');
      }
      await runMembershipAdmissionResumeInviter({
        channel: authenticated.channel,
        repository: input.repository,
        workspaceId: input.workspaceId,
        establishmentId: input.establishmentId,
        localDeviceId: input.localDeviceId,
        joiningDeviceId,
        eventId,
        transcriptHash: authenticated.transcriptHash,
        now: input.now,
      });
      acknowledgedEventIds.push(delivery.eventId);
    } catch (error) {
      pending.push({
        eventId: delivery.eventId,
        joiningDeviceId: delivery.admissionTargetDeviceId ?? '',
        error: error instanceof Error ? error.message : 'Unknown admission resume failure.',
      });
    }
  }
  return { attempted: batch.length, acknowledgedEventIds, pending };
}

function fromHex(value: string, label: string): Uint8Array {
  if (!value || value.length % 2 !== 0 || !/^[0-9a-f]+$/.test(value)) {
    throw new Error(`Admission ${label} is not canonical lowercase hexadecimal.`);
  }
  return Uint8Array.from(value.match(/.{2}/g) ?? [], (part) => Number.parseInt(part, 16));
}

async function assertAdmissionTargetStillActive(input: {
  repository: Pick<MembershipIndexedDbRepository, 'listRegistry'>;
  workspaceId: string;
  establishmentId: string;
  joiningDeviceId: Uint8Array;
  eventId: Uint8Array;
}): Promise<void> {
  const targetId = toHex(input.joiningDeviceId);
  const admissionEventId = toHex(input.eventId);
  const registry = await input.repository.listRegistry(input.workspaceId, input.establishmentId, 4096);
  const target = registry.find((row) => row.deviceId === targetId);
  if (!target || target.status !== 'active' || target.admissionEventId !== admissionEventId) {
    throw new Error('Refusing admission grant delivery: target device is not active under this exact admission event.');
  }
}

/**
 * Discover durable unacknowledged AdmitDevice rows and retry them when the target
 * peer is reachable. connectAuthenticatedPeer MUST finish PAKE/Noise and bind
 * the resulting channel to the supplied target identity before returning.
 */
export async function retryPendingMembershipAdmissionGrants(input: {
  repository: Pick<MembershipIndexedDbRepository,
    | 'listPendingAdmissionDeliveries'
    | 'appendLocalEvent'
    | 'getAcceptedEvent'
    | 'getMembershipHistoryManifest'
    | 'getMembershipHistoryPage'
    | 'markAdmissionDeliveryAcknowledged'
    | 'listRegistry'
  >;
  workspaceId: string;
  establishmentId: string;
  localDeviceId: Uint8Array;
  connectAuthenticatedPeer: (request: {
    joiningDeviceId: Uint8Array;
    eventId: Uint8Array;
  }) => Promise<MembershipAdmissionChannel>;
  limit?: number;
  builderRuntime?: MembershipEventBuilderRuntime;
}): Promise<{
  attempted: number;
  acknowledgedEventIds: string[];
  pending: Array<{ eventId: string; joiningDeviceId: string; error: string }>;
}> {
  const limit = input.limit ?? 32;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
    throw new Error('Admission delivery retry limit must be between 1 and 128.');
  }
  if (!input.localDeviceId.length || input.localDeviceId.length > 256) {
    throw new Error('Admission delivery retry requires the local device identity.');
  }
  const deliveries = await input.repository.listPendingAdmissionDeliveries(
    input.workspaceId, input.establishmentId,
  );
  const acknowledgedEventIds: string[] = [];
  const pending: Array<{ eventId: string; joiningDeviceId: string; error: string }> = [];
  const batch = deliveries.slice(0, limit);
  for (const delivery of batch) {
    const eventId = fromHex(delivery.eventId, 'pending event ID');
    const joiningDeviceId = fromHex(delivery.admissionTargetDeviceId ?? '', 'pending target device ID');
    try {
      await assertAdmissionTargetStillActive({
        repository: input.repository, workspaceId: input.workspaceId,
        establishmentId: input.establishmentId, joiningDeviceId, eventId,
      });
      const channel = await input.connectAuthenticatedPeer({ joiningDeviceId, eventId });
      await retryMembershipAdmissionGrant({
        channel,
        repository: input.repository,
        workspaceId: input.workspaceId,
        establishmentId: input.establishmentId,
        localDeviceId: input.localDeviceId,
        joiningDeviceId,
        eventId,
        builderRuntime: input.builderRuntime,
      });
      acknowledgedEventIds.push(delivery.eventId);
    } catch (error) {
      pending.push({
        eventId: delivery.eventId,
        joiningDeviceId: delivery.admissionTargetDeviceId ?? '',
        error: error instanceof Error ? error.message : 'Unknown admission delivery failure.',
      });
    }
  }
  return {
    attempted: batch.length,
    acknowledgedEventIds,
    pending,
  };
}

/** Retry from the accepted ledger row when the caller retained its event ID; outbox discovery is separate. */
export async function retryMembershipAdmissionGrant(input: {
  channel: MembershipAdmissionChannel;
  repository: Pick<MembershipIndexedDbRepository,
    | 'appendLocalEvent'
    | 'getAcceptedEvent'
    | 'getMembershipHistoryManifest'
    | 'getMembershipHistoryPage'
    | 'markAdmissionDeliveryAcknowledged'
    | 'listRegistry'
  >;
  workspaceId: string;
  establishmentId: string;
  localDeviceId: Uint8Array;
  joiningDeviceId: Uint8Array;
  eventId: Uint8Array;
  builderRuntime?: MembershipEventBuilderRuntime;
}): Promise<void> {
  if (input.eventId.length !== 32) {
    throw new Error('Retry grant requires a 32-byte event ID.');
  }
  const stored = await input.repository.getAcceptedEvent(
    input.workspaceId,
    input.establishmentId,
    input.eventId,
  );
  if (!stored || stored.eventKind !== 2 || stored.actorDeviceId !== toHex(input.localDeviceId)
    || stored.admissionTargetDeviceId !== toHex(input.joiningDeviceId)) {
    throw new Error('Retry grant requires the exact accepted local AdmitDevice event in the durable ledger.');
  }
  await assertAdmissionTargetStillActive({
    repository: input.repository, workspaceId: input.workspaceId,
    establishmentId: input.establishmentId, joiningDeviceId: input.joiningDeviceId,
    eventId: input.eventId,
  });
  const canonicalEnvelope = stored.canonicalEnvelope;
  const inspect = input.builderRuntime?.inspect ?? inspectCanonicalMembershipEventWithWasm;
  const metadata = await inspect(canonicalEnvelope);
  if (metadata.kind !== 2 || !equalBytes(metadata.eventId, input.eventId)
    || !equalBytes(metadata.workspaceId, encoder.encode(input.workspaceId))
    || !equalBytes(metadata.establishmentId, encoder.encode(input.establishmentId))
    || !equalBytes(metadata.actorDeviceId, input.localDeviceId)) {
    throw new Error('Stored retry grant is not the exact local admission event.');
  }
  await input.repository.appendLocalEvent(
    input.workspaceId,
    input.establishmentId,
    input.localDeviceId,
    canonicalEnvelope,
  );
  try {
    await input.channel.send({
      version: 2,
      type: 'grant',
      eventId: toBase64(input.eventId),
      envelope: toBase64(canonicalEnvelope),
    });
    const manifest = await input.repository.getMembershipHistoryManifest(
      input.workspaceId, input.establishmentId,
    );
    await input.channel.send({
      version: 2,
      type: 'history_manifest',
      revision: manifest.revision,
      eventCount: manifest.eventIds.length,
      frontierDigest: toBase64(manifest.frontierDigest),
    });
    let offset = 0;
    let pageIndex = 0;
    while (offset < manifest.eventIds.length) {
      let limit = Math.min(32, manifest.eventIds.length - offset);
      let pageMessage: MembershipAdmissionMessage | undefined;
      while (!pageMessage) {
        const rows = await input.repository.getMembershipHistoryPage(
          input.workspaceId, input.establishmentId, manifest, offset, limit,
        );
        const candidate: MembershipAdmissionMessage = {
          version: 2,
          type: 'history_page',
          pageIndex,
          events: rows.map((row) => ({
            eventId: toBase64(Uint8Array.from(row.eventId.match(/.{2}/g) ?? [], (part) => Number.parseInt(part, 16))),
            envelope: toBase64(row.canonicalEnvelope),
          })),
        };
        try {
          encodeMessage(candidate);
          pageMessage = candidate;
        } catch (error) {
          if (limit === 1) throw error;
          limit = Math.max(1, Math.floor(limit / 2));
        }
      }
      const sentCount = pageMessage.type === 'history_page' ? pageMessage.events.length : 0;
      await input.channel.send(pageMessage);
      offset += sentCount;
      pageIndex += 1;
    }
    const ack = await input.channel.receive();
    if (ack.type !== 'ack' || !equalBytes(fromBase64(ack.eventId, 'ack event ID', 32), input.eventId)
      || ack.revision !== manifest.revision
      || !equalBytes(fromBase64(ack.frontierDigest, 'ack frontier digest', 32), manifest.frontierDigest)) {
      throw new Error('Joiner did not acknowledge the retried admission event and history frontier.');
    }
    await input.repository.markAdmissionDeliveryAcknowledged(
      input.workspaceId, input.establishmentId, input.eventId, input.localDeviceId, input.joiningDeviceId,
    );
  } catch (error) {
    throw new AdmissionGrantDeliveryPendingError(input.eventId, canonicalEnvelope, error);
  }
}
