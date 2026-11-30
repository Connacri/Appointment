const REQUEST_MAGIC = Uint8Array.of(65, 80, 80, 77, 87, 65, 83, 49); // APPMWAS1
const RESPONSE_MAGIC = Uint8Array.of(65, 80, 80, 77, 87, 82, 79, 49); // APPMWRO1
const ABI_VERSION = 1;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_ID_BYTES = 256;
const MAX_EVENT_BYTES = 32 * 1024;
const MAX_EVENTS = 4096;
const EVENT_ID_BYTES = 32;
const PUBLIC_KEY_BYTES = 65;

export interface MembershipTrustedAnchorWire {
  workspaceId: Uint8Array;
  establishmentId: Uint8Array;
  ownerDeviceId: Uint8Array;
  ownerPublicKey: Uint8Array;
}

export interface MembershipEvaluationRequestWire {
  anchor: MembershipTrustedAnchorWire;
  /** Canonical signed MembershipEvent envelope bytes; Rust performs canonical validation. */
  canonicalEvents: readonly Uint8Array[];
}

export type MembershipPendingReasonCode = 1 | 2 | 3 | 4 | 5 | 6;
export type MembershipRejectionReasonCode = 1 | 2 | 3 | 4 | 5 | 6;
export type MembershipRoleCode = 0 | 1 | 2;
export type MembershipDeviceStatusCode = 0 | 1;

export interface MembershipFrontierEntryWire {
  deviceId: Uint8Array;
  sequence: bigint;
}

export interface MembershipPendingDependencyWire {
  eventId: Uint8Array;
  deviceId: Uint8Array;
  sequence: bigint;
}

export interface MembershipPendingEventWire {
  eventId: Uint8Array;
  reason: MembershipPendingReasonCode;
  missingDependencies: MembershipPendingDependencyWire[];
}

export interface MembershipRejectedEventWire {
  eventId: Uint8Array;
  reason: MembershipRejectionReasonCode;
  detail: number;
}

export interface MembershipDisputedEventWire {
  eventId: Uint8Array;
  targetDeviceId: Uint8Array;
  conflictingEventIds: Uint8Array[];
}

export interface MembershipActorForkWire {
  deviceId: Uint8Array;
  sequence: bigint;
  conflictingEventIds: Uint8Array[];
}

export interface MembershipAdministratorForkWire {
  conflictingEventIds: Uint8Array[];
  commonAncestorFrontier: MembershipFrontierEntryWire[];
}

export interface MembershipDeviceRecordWire {
  deviceId: Uint8Array;
  publicKey: Uint8Array;
  role: MembershipRoleCode;
  capabilities: bigint;
  status: MembershipDeviceStatusCode;
  admissionEventId: Uint8Array;
  revocationEventId?: Uint8Array;
}

export interface MembershipEvaluationWire {
  acceptedEventIds: Uint8Array[];
  pendingEvents: MembershipPendingEventWire[];
  rejectedEvents: MembershipRejectedEventWire[];
  disputedEvents: MembershipDisputedEventWire[];
  actorChainForks: MembershipActorForkWire[];
  administratorForks: MembershipAdministratorForkWire[];
  registry: MembershipDeviceRecordWire[];
  recoveryPublicKey?: Uint8Array;
  causalFrontier: MembershipFrontierEntryWire[];
  frontierDigest: Uint8Array;
}

export class MembershipWasmProtocolError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly detail?: number,
  ) {
    super(message);
    this.name = 'MembershipWasmProtocolError';
  }
}

class BinaryWriter {
  private buffer = new Uint8Array(1024);
  private offset = 0;

  get length(): number {
    return this.offset;
  }

  private reserve(length: number): number {
    const end = this.offset + length;
    if (!Number.isSafeInteger(end) || end > MAX_REQUEST_BYTES) {
      throw new MembershipWasmProtocolError('Membership WASM request exceeds 8 MiB');
    }
    if (end > this.buffer.length) {
      let capacity = this.buffer.length;
      while (capacity < end) capacity = Math.min(MAX_REQUEST_BYTES, capacity * 2);
      const next = new Uint8Array(capacity);
      next.set(this.buffer.subarray(0, this.offset));
      this.buffer = next;
    }
    const start = this.offset;
    this.offset = end;
    return start;
  }

  bytes(value: Uint8Array): void {
    this.buffer.set(value, this.reserve(value.length));
  }

  u8(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new MembershipWasmProtocolError('Invalid u8 value');
    }
    this.buffer[this.reserve(1)] = value;
  }

  u16(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new MembershipWasmProtocolError('Invalid u16 value');
    }
    new DataView(this.buffer.buffer).setUint16(this.reserve(2), value, false);
  }

  u32(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new MembershipWasmProtocolError('Invalid u32 value');
    }
    new DataView(this.buffer.buffer).setUint32(this.reserve(4), value, false);
  }

  u64(value: bigint): void {
    if (value < 0n || value > 0xffffffffffffffffn) {
      throw new MembershipWasmProtocolError('Invalid u64 value');
    }
    new DataView(this.buffer.buffer).setBigUint64(this.reserve(8), value, false);
  }

  bytes16(value: Uint8Array, label: string): void {
    if (value.length === 0 || value.length > MAX_ID_BYTES) {
      throw new MembershipWasmProtocolError(`${label} must contain 1–256 bytes`);
    }
    this.u16(value.length);
    this.bytes(value);
  }

  finish(): Uint8Array {
    return this.buffer.slice(0, this.offset);
  }
}

class BinaryReader {
  private offset = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    if (bytes.length > MAX_RESPONSE_BYTES) {
      throw new MembershipWasmProtocolError('Membership WASM response exceeds 16 MiB');
    }
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private require(length: number): number {
    const end = this.offset + length;
    if (!Number.isSafeInteger(end) || end > this.bytes.length) {
      throw new MembershipWasmProtocolError('Truncated membership WASM response');
    }
    const start = this.offset;
    this.offset = end;
    return start;
  }

  bytesFixed(length: number): Uint8Array {
    const start = this.require(length);
    return this.bytes.slice(start, start + length);
  }

  u8(): number {
    return this.view.getUint8(this.require(1));
  }

  u16(): number {
    return this.view.getUint16(this.require(2), false);
  }

  u32(): number {
    return this.view.getUint32(this.require(4), false);
  }

  u64(): bigint {
    return this.view.getBigUint64(this.require(8), false);
  }

  bytes16(label: string): Uint8Array {
    const length = this.u16();
    if (length === 0 || length > MAX_ID_BYTES) {
      throw new MembershipWasmProtocolError(`Invalid ${label} length in membership WASM response`);
    }
    return this.bytesFixed(length);
  }

  count32(label: string): number {
    const count = this.u32();
    if (count > MAX_EVENTS) {
      throw new MembershipWasmProtocolError(`Excessive ${label} count in membership WASM response`);
    }
    return count;
  }

  ids16(label: string): Uint8Array[] {
    const count = this.u16();
    if (count > MAX_EVENTS) {
      throw new MembershipWasmProtocolError(`Excessive ${label} count in membership WASM response`);
    }
    return Array.from({ length: count }, () => this.bytesFixed(EVENT_ID_BYTES));
  }

  frontier(): MembershipFrontierEntryWire[] {
    const count = this.u16();
    if (count > MAX_EVENTS) {
      throw new MembershipWasmProtocolError('Excessive frontier count in membership WASM response');
    }
    return Array.from({ length: count }, () => ({
      deviceId: this.bytes16('frontier device ID'),
      sequence: this.u64(),
    }));
  }

  expectMagic(magic: Uint8Array): void {
    const actual = this.bytesFixed(magic.length);
    if (actual.some((byte, index) => byte !== magic[index])) {
      throw new MembershipWasmProtocolError('Invalid membership WASM response magic');
    }
  }

  finish(): void {
    if (this.offset !== this.bytes.length) {
      throw new MembershipWasmProtocolError('Trailing bytes in membership WASM response');
    }
  }
}

/** Encode the exact v1 request format. Authorization remains exclusively in Rust. */
export function encodeMembershipEvaluationRequest(
  request: MembershipEvaluationRequestWire,
): Uint8Array {
  const { anchor, canonicalEvents } = request;
  if (anchor.ownerPublicKey.length !== PUBLIC_KEY_BYTES) {
    throw new MembershipWasmProtocolError('Owner public key must be 65-byte uncompressed SEC1 P-256');
  }
  if (canonicalEvents.length > MAX_EVENTS) {
    throw new MembershipWasmProtocolError('Membership event count exceeds 4096');
  }

  const writer = new BinaryWriter();
  writer.bytes(REQUEST_MAGIC);
  writer.u16(ABI_VERSION);
  writer.bytes16(anchor.workspaceId, 'Workspace ID');
  writer.bytes16(anchor.establishmentId, 'Establishment ID');
  writer.bytes16(anchor.ownerDeviceId, 'Owner device ID');
  writer.bytes(anchor.ownerPublicKey);
  writer.u16(canonicalEvents.length);

  for (const event of canonicalEvents) {
    if (event.length === 0 || event.length > MAX_EVENT_BYTES) {
      throw new MembershipWasmProtocolError('Canonical membership event must contain 1–32768 bytes');
    }
    writer.u32(event.length);
    writer.bytes(event);
  }

  return writer.finish();
}

function enumCode<T extends number>(value: number, allowed: readonly T[], label: string): T {
  if (!allowed.includes(value as T)) {
    throw new MembershipWasmProtocolError(`Unknown ${label} code ${value}`);
  }
  return value as T;
}

/** Decode and strictly validate the complete v1 Rust response. */
export function decodeMembershipEvaluationResponse(bytes: Uint8Array): MembershipEvaluationWire {
  const reader = new BinaryReader(bytes);
  reader.expectMagic(RESPONSE_MAGIC);

  const version = reader.u16();
  if (version !== ABI_VERSION) {
    throw new MembershipWasmProtocolError(`Unsupported membership WASM response ABI ${version}`);
  }

  const status = reader.u8();
  if (status === 1) {
    const code = reader.u16();
    const detail = reader.u16();
    reader.finish();
    throw new MembershipWasmProtocolError(
      `Membership evaluator rejected request (code ${code}, detail ${detail})`,
      code,
      detail,
    );
  }
  if (status !== 0) {
    throw new MembershipWasmProtocolError(`Unknown membership WASM response status ${status}`);
  }

  const acceptedEventIds = Array.from(
    { length: reader.count32('accepted event') },
    () => reader.bytesFixed(EVENT_ID_BYTES),
  );

  const pendingEvents = Array.from({ length: reader.count32('pending event') }, () => {
    const eventId = reader.bytesFixed(EVENT_ID_BYTES);
    const reason = enumCode(reader.u8(), [1, 2, 3, 4, 5, 6] as const, 'pending reason');
    const dependencyCount = reader.u16();
    if (dependencyCount > MAX_EVENTS) {
      throw new MembershipWasmProtocolError('Excessive missing-dependency count');
    }
    const missingDependencies = Array.from({ length: dependencyCount }, () => ({
      eventId: reader.bytesFixed(EVENT_ID_BYTES),
      deviceId: reader.bytes16('dependency device ID'),
      sequence: reader.u64(),
    }));
    return { eventId, reason, missingDependencies };
  });

  const rejectedEvents = Array.from({ length: reader.count32('rejected event') }, () => ({
    eventId: reader.bytesFixed(EVENT_ID_BYTES),
    reason: enumCode(reader.u8(), [1, 2, 3, 4, 5, 6] as const, 'rejection reason'),
    detail: reader.u8(),
  }));

  const disputedEvents = Array.from({ length: reader.count32('disputed event') }, () => ({
    eventId: reader.bytesFixed(EVENT_ID_BYTES),
    targetDeviceId: reader.bytes16('disputed target device ID'),
    conflictingEventIds: reader.ids16('disputed conflict'),
  }));

  const actorChainForks = Array.from({ length: reader.count32('actor fork') }, () => ({
    deviceId: reader.bytes16('actor-fork device ID'),
    sequence: reader.u64(),
    conflictingEventIds: reader.ids16('actor-fork conflict'),
  }));

  const administratorForks = Array.from({ length: reader.count32('administrator fork') }, () => ({
    conflictingEventIds: reader.ids16('administrator-fork conflict'),
    commonAncestorFrontier: reader.frontier(),
  }));

  const registry = Array.from({ length: reader.count32('registry record') }, () => {
    const deviceId = reader.bytes16('registry device ID');
    const publicKey = reader.bytesFixed(PUBLIC_KEY_BYTES);
    const role = enumCode(reader.u8(), [0, 1, 2] as const, 'membership role');
    const capabilities = reader.u64();
    const status = enumCode(reader.u8(), [0, 1] as const, 'device status');
    const admissionEventId = reader.bytesFixed(EVENT_ID_BYTES);
    const hasRevocation = reader.u8();
    if (hasRevocation !== 0 && hasRevocation !== 1) {
      throw new MembershipWasmProtocolError('Invalid revocation presence flag');
    }
    const revocationEventId = hasRevocation === 1
      ? reader.bytesFixed(EVENT_ID_BYTES)
      : undefined;
    return {
      deviceId,
      publicKey,
      role,
      capabilities,
      status,
      admissionEventId,
      ...(revocationEventId ? { revocationEventId } : {}),
    };
  });

  const hasRecoveryKey = reader.u8();
  if (hasRecoveryKey !== 0 && hasRecoveryKey !== 1) {
    throw new MembershipWasmProtocolError('Invalid recovery-key presence flag');
  }
  const recoveryPublicKey = hasRecoveryKey === 1
    ? reader.bytesFixed(PUBLIC_KEY_BYTES)
    : undefined;

  const causalFrontier = reader.frontier();
  const frontierDigest = reader.bytesFixed(EVENT_ID_BYTES);
  reader.finish();

  return {
    acceptedEventIds,
    pendingEvents,
    rejectedEvents,
    disputedEvents,
    actorChainForks,
    administratorForks,
    registry,
    ...(recoveryPublicKey ? { recoveryPublicKey } : {}),
    causalFrontier,
    frontierDigest,
  };
}

export interface MembershipEventMetadataWire {
  eventId: Uint8Array;
  kind: number;
  workspaceId: Uint8Array;
  establishmentId: Uint8Array;
  actorDeviceId: Uint8Array;
  actorSequence: bigint;
  previousActorEventId?: Uint8Array;
}

/**
 * Decode the Rust-owned canonical event metadata response. This is an indexing
 * aid only; callers must still submit the complete event history to the Rust
 * historical evaluator before granting membership or capabilities.
 */
export function decodeMembershipEventMetadataResponse(bytes: Uint8Array): MembershipEventMetadataWire {
  const reader = new BinaryReader(bytes);
  reader.expectMagic(RESPONSE_MAGIC);
  const version = reader.u16();
  if (version !== ABI_VERSION) {
    throw new MembershipWasmProtocolError(`Unsupported membership WASM response ABI ${version}`);
  }
  const status = reader.u8();
  if (status === 1) {
    const code = reader.u16();
    const detail = reader.u16();
    reader.finish();
    throw new MembershipWasmProtocolError(
      `Membership event inspection rejected input (code ${code}, detail ${detail})`,
      code,
      detail,
    );
  }
  if (status !== 0) {
    throw new MembershipWasmProtocolError(`Unknown membership WASM response status ${status}`);
  }
  const eventId = reader.bytesFixed(EVENT_ID_BYTES);
  const kind = reader.u8();
  if (!Number.isInteger(kind) || kind < 1 || kind > 7) {
    throw new MembershipWasmProtocolError(`Unknown membership event kind ${kind}`);
  }
  const workspaceId = reader.bytes16('workspace ID');
  const establishmentId = reader.bytes16('establishment ID');
  const actorDeviceId = reader.bytes16('actor device ID');
  const actorSequence = reader.u64();
  const hasPrevious = reader.u8();
  if (hasPrevious !== 0 && hasPrevious !== 1) {
    throw new MembershipWasmProtocolError('Invalid previous-event presence flag');
  }
  const previousActorEventId = hasPrevious === 1
    ? reader.bytesFixed(EVENT_ID_BYTES)
    : undefined;
  reader.finish();
  return {
    eventId,
    kind,
    workspaceId,
    establishmentId,
    actorDeviceId,
    actorSequence,
    ...(previousActorEventId ? { previousActorEventId } : {}),
  };
}
