import { PakeCoreBridge } from './PakeCoreBridge';
import {
  assertPakeContextMatches,
  encodeEnrollmentBinding,
} from './pakeEnrollmentCodec';
import type { EnrollmentBinding } from './pakeEnrollmentCodec';
import type { PakeCorePlugin } from './PakeCoreBridge';

type PakeRuntime = Pick<
  PakeCorePlugin,
  'createInvite' | 'startJoin' | 'startVerifier' | 'finishJoin' | 'finishVerifier'
  | 'cancelInvite' | 'releaseHandle'
>;

const defaultRuntime: PakeRuntime = PakeCoreBridge;
const encoder = new TextEncoder();

export interface BoundPakeInvite {
  inviteHandle: string;
  contextWireBase64: string;
}

export interface BoundPakeJoin {
  joinerHandle: string;
  sharePBase64: string;
}

export interface BoundPakeVerifier {
  verifierHandle: string;
  shareVBase64: string;
  confirmVBase64: string;
}

export interface ConfirmedPakeSession {
  sessionKeyHandle: string;
  transcriptHash: Uint8Array;
  /** Joiner-only response; the inviter receives no confirmP value. */
  confirmPBase64?: string;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function decodeBase64(value: string, label: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new Error(`Native PAKE returned invalid base64 for ${label}.`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  if (encodeBase64(bytes) !== value) throw new Error(`Native PAKE returned non-canonical base64 for ${label}.`);
  return bytes;
}

function validateDeviceIds(joiningDeviceId: string, inviterDeviceId: string): void {
  const joining = encoder.encode(joiningDeviceId);
  const inviter = encoder.encode(inviterDeviceId);
  if (!joiningDeviceId.trim() || !inviterDeviceId.trim()
    || joining.length === 0 || joining.length > 256
    || inviter.length === 0 || inviter.length > 256
    || joiningDeviceId === inviterDeviceId) {
    throw new Error('PAKE enrollment requires two distinct bounded device identities.');
  }
}

/**
 * Create an Android invite with the same APPBIND1 scope used by Windows.
 * The returned context is public metadata and may be sent over untrusted discovery.
 */
export async function createBoundPakeInvite(
  input: {
    pin: string;
    joiningDeviceId: string;
    inviterDeviceId: string;
    binding: EnrollmentBinding;
  },
  runtime: PakeRuntime = defaultRuntime,
): Promise<BoundPakeInvite> {
  validateDeviceIds(input.joiningDeviceId, input.inviterDeviceId);
  const bindingContext = encodeBase64(encodeEnrollmentBinding(input.binding));
  const result = await runtime.createInvite({
    pin: input.pin,
    proverDeviceId: input.joiningDeviceId,
    verifierDeviceId: input.inviterDeviceId,
    bindingContext,
  });
  try {
    const contextWire = decodeBase64(result.contextWire, 'invite context');
    assertPakeContextMatches(contextWire, {
      joiningDeviceId: input.joiningDeviceId,
      inviterDeviceId: input.inviterDeviceId,
      binding: input.binding,
    });
  } catch (error) {
    try {
      await runtime.cancelInvite({ inviteHandle: result.inviteHandle });
    } catch {
      // Preserve the validation error; native invite state also has a bounded TTL.
    }
    throw error;
  }
  return { inviteHandle: result.inviteHandle, contextWireBase64: result.contextWire };
}

/**
 * Validate the invite's identity and membership frontier before sending the PIN
 * to the native PAKE runtime. Raw startJoin must not be used for untrusted packets.
 */
export async function startBoundPakeJoin(
  input: {
    pin: string;
    contextWireBase64: string;
    joiningDeviceId: string;
    inviterDeviceId: string;
    binding: EnrollmentBinding;
  },
  runtime: PakeRuntime = defaultRuntime,
): Promise<BoundPakeJoin> {
  validateDeviceIds(input.joiningDeviceId, input.inviterDeviceId);
  const contextWire = decodeBase64(input.contextWireBase64, 'invite context');
  assertPakeContextMatches(contextWire, {
    joiningDeviceId: input.joiningDeviceId,
    inviterDeviceId: input.inviterDeviceId,
    binding: input.binding,
  });
  const result = await runtime.startJoin({
    pin: input.pin,
    contextWire: input.contextWireBase64,
    joiningDeviceId: input.joiningDeviceId,
    inviterDeviceId: input.inviterDeviceId,
    bindingContext: encodeBase64(encodeEnrollmentBinding(input.binding)),
  });
  return { joinerHandle: result.joinerHandle, sharePBase64: result.shareP };
}

export async function startBoundPakeVerifier(
  input: { inviteHandle: string; sharePBase64: string },
  runtime: PakeRuntime = defaultRuntime,
): Promise<BoundPakeVerifier> {
  const result = await runtime.startVerifier({
    inviteHandle: input.inviteHandle,
    shareP: input.sharePBase64,
  });
  return {
    verifierHandle: result.verifierHandle,
    shareVBase64: result.shareV,
    confirmVBase64: result.confirmV,
  };
}

export async function finishBoundPakeJoin(
  input: { joinerHandle: string; shareVBase64: string; confirmVBase64: string },
  runtime: PakeRuntime = defaultRuntime,
): Promise<ConfirmedPakeSession> {
  const result = await runtime.finishJoin({
    joinerHandle: input.joinerHandle,
    shareV: input.shareVBase64,
    confirmV: input.confirmVBase64,
  });
  try {
    const transcriptHash = decodeBase64(result.transcriptHash, 'transcript hash');
    if (transcriptHash.length !== 32) throw new Error('Native PAKE transcript hash must contain 32 bytes.');
    return {
      sessionKeyHandle: result.sessionKeyHandle,
      confirmPBase64: result.confirmP,
      transcriptHash,
    };
  } catch (error) {
    try {
      await runtime.releaseHandle({ handle: result.sessionKeyHandle });
    } catch {
      // Preserve the malformed-result error; the native handle has a bounded TTL.
    }
    throw error;
  }
}

export async function finishBoundPakeVerifier(
  input: { verifierHandle: string; confirmPBase64: string },
  runtime: PakeRuntime = defaultRuntime,
): Promise<ConfirmedPakeSession> {
  const result = await runtime.finishVerifier({
    verifierHandle: input.verifierHandle,
    confirmP: input.confirmPBase64,
  });
  try {
    const transcriptHash = decodeBase64(result.transcriptHash, 'transcript hash');
    if (transcriptHash.length !== 32) throw new Error('Native PAKE transcript hash must contain 32 bytes.');
    return {
      sessionKeyHandle: result.sessionKeyHandle,
      transcriptHash,
    };
  } catch (error) {
    try {
      await runtime.releaseHandle({ handle: result.sessionKeyHandle });
    } catch {
      // Preserve the malformed-result error; the native handle has a bounded TTL.
    }
    throw error;
  }
}

/**
 * A failed transport attempt must not cancel an invitation while its native
 * five-attempt budget and five-minute lifetime still permit a retry.
 * Malformed or unavailable status fails closed and invalidates the invite.
 */
export function shouldInvalidatePakeInvite(
  status: { remainingAttempts: number; remainingMs: number } | null,
): boolean {
  return status === null
    || !Number.isSafeInteger(status.remainingAttempts)
    || status.remainingAttempts < 0
    || status.remainingAttempts > 5
    || !Number.isSafeInteger(status.remainingMs)
    || status.remainingMs <= 0
    || status.remainingMs > 5 * 60 * 1000;
}

/** Compare the locally confirmed PAKE transcript with the signed admission event. */
export function assertPakeTranscriptHashMatches(
  locallyConfirmedHash: Uint8Array,
  admissionTranscriptHash: Uint8Array,
): void {
  if (locallyConfirmedHash.length !== 32 || admissionTranscriptHash.length !== 32) {
    throw new Error('PAKE transcript hashes must both contain exactly 32 bytes.');
  }
  let difference = 0;
  for (let index = 0; index < 32; index += 1) {
    difference |= locallyConfirmedHash[index] ^ admissionTranscriptHash[index];
  }
  if (difference !== 0) {
    throw new Error('Signed admission event is bound to a different PAKE transcript.');
  }
}
