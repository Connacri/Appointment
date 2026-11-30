/**
 * Canonical, cross-platform PAKE enrollment context codecs.
 *
 * APPBIND1 binds the exact workspace, establishment and accepted membership
 * frontier. APPEPAKE is the versioned public invite packet emitted by Rust.
 * These values are public transcript metadata; never put a PIN or secret here.
 */
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const BINDING_MAGIC = utf8Encoder.encode('APPBIND1');
const PAKE_CONTEXT_MAGIC = utf8Encoder.encode('APPEPAKE');
const MAX_IDENTITY_BYTES = 256;
const MAX_BINDING_BYTES = 4096;
const MAX_PAKE_CONTEXT_BYTES = 4658;

export interface EnrollmentBinding {
  workspaceId: string;
  establishmentId: string;
  membershipFrontierDigest: Uint8Array;
}

export interface DecodedPakeContext {
  inviteId: Uint8Array;
  salt: Uint8Array;
  joiningDeviceId: string;
  inviterDeviceId: string;
  bindingContext: Uint8Array;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

function readU16(bytes: Uint8Array, offset: number): number {
  if (offset + 2 > bytes.length) throw new Error('Truncated PAKE context u16 field.');
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readU32(bytes: Uint8Array, offset: number): number {
  if (offset + 4 > bytes.length) throw new Error('Truncated PAKE context u32 field.');
  return bytes[offset] * 0x1000000
    + (bytes[offset + 1] << 16)
    + (bytes[offset + 2] << 8)
    + bytes[offset + 3];
}

function decodeIdentity(bytes: Uint8Array, label: string): string {
  if (bytes.length === 0 || bytes.length > MAX_IDENTITY_BYTES) {
    throw new Error(`${label} must contain 1–256 UTF-8 bytes.`);
  }
  try {
    const value = utf8Decoder.decode(bytes);
    if (!value.trim()) throw new Error('blank');
    return value;
  } catch {
    throw new Error(`${label} is not a valid non-empty UTF-8 identity.`);
  }
}

/** Encode the same APPBIND1 layout used by Windows EnrollmentBinding::encode. */
export function encodeEnrollmentBinding(binding: EnrollmentBinding): Uint8Array {
  const workspace = utf8Encoder.encode(binding.workspaceId);
  const establishment = utf8Encoder.encode(binding.establishmentId);
  if (!binding.workspaceId.trim() || workspace.length === 0 || workspace.length > MAX_IDENTITY_BYTES
    || !binding.establishmentId.trim() || establishment.length === 0
    || establishment.length > MAX_IDENTITY_BYTES) {
    throw new Error('Enrollment binding requires bounded workspace and establishment IDs.');
  }
  if (binding.membershipFrontierDigest.length !== 32) {
    throw new Error('Enrollment binding requires a 32-byte accepted membership frontier digest.');
  }
  const output = new Uint8Array(
    BINDING_MAGIC.length + 2 + workspace.length + 2 + establishment.length + 32,
  );
  let cursor = 0;
  output.set(BINDING_MAGIC, cursor); cursor += BINDING_MAGIC.length;
  output[cursor++] = workspace.length >>> 8;
  output[cursor++] = workspace.length;
  output.set(workspace, cursor); cursor += workspace.length;
  output[cursor++] = establishment.length >>> 8;
  output[cursor++] = establishment.length;
  output.set(establishment, cursor); cursor += establishment.length;
  output.set(binding.membershipFrontierDigest, cursor);
  return output;
}

/** Decode and validate an APPBIND1 payload without accepting trailing bytes. */
export function decodeEnrollmentBinding(bytes: Uint8Array): EnrollmentBinding {
  if (bytes.length < 8 + 2 + 1 + 2 + 1 + 32
    || !equalBytes(bytes.subarray(0, 8), BINDING_MAGIC)) {
    throw new Error('Invalid APPBIND1 enrollment binding.');
  }
  let cursor = 8;
  const workspaceLength = readU16(bytes, cursor); cursor += 2;
  if (workspaceLength === 0 || workspaceLength > MAX_IDENTITY_BYTES
    || cursor + workspaceLength > bytes.length) throw new Error('Invalid APPBIND1 workspace length.');
  const workspaceId = decodeIdentity(bytes.subarray(cursor, cursor + workspaceLength), 'Workspace ID');
  cursor += workspaceLength;
  const establishmentLength = readU16(bytes, cursor); cursor += 2;
  if (establishmentLength === 0 || establishmentLength > MAX_IDENTITY_BYTES
    || cursor + establishmentLength + 32 !== bytes.length) {
    throw new Error('Invalid APPBIND1 establishment length or trailing data.');
  }
  const establishmentId = decodeIdentity(
    bytes.subarray(cursor, cursor + establishmentLength), 'Establishment ID',
  );
  cursor += establishmentLength;
  const membershipFrontierDigest = bytes.slice(cursor, cursor + 32);
  const result = { workspaceId, establishmentId, membershipFrontierDigest };
  if (!equalBytes(encodeEnrollmentBinding(result), bytes)) {
    throw new Error('Non-canonical APPBIND1 enrollment binding.');
  }
  return result;
}

/** Strictly decode the Rust APPEPAKE v1 public invite context. */
export function decodePakeContextWire(bytes: Uint8Array): DecodedPakeContext {
  if (bytes.length < 8 + 2 + 16 + 16 + 2 + 1 + 2 + 1 + 4
    || bytes.length > MAX_PAKE_CONTEXT_BYTES
    || !equalBytes(bytes.subarray(0, 8), PAKE_CONTEXT_MAGIC)) {
    throw new Error('Invalid APPEPAKE context header or size.');
  }
  let cursor = 8;
  const version = readU16(bytes, cursor); cursor += 2;
  if (version !== 1) throw new Error('Unsupported APPEPAKE context version.');
  const inviteId = bytes.slice(cursor, cursor + 16); cursor += 16;
  const salt = bytes.slice(cursor, cursor + 16); cursor += 16;
  if (inviteId.every((value) => value === 0) || salt.every((value) => value === 0)) {
    throw new Error('APPEPAKE invite ID and salt must be non-zero.');
  }
  const joiningLength = readU16(bytes, cursor); cursor += 2;
  if (joiningLength === 0 || joiningLength > MAX_IDENTITY_BYTES
    || cursor + joiningLength > bytes.length) throw new Error('Invalid APPEPAKE joining-device ID length.');
  const joiningDeviceId = decodeIdentity(bytes.subarray(cursor, cursor + joiningLength), 'Joining device ID');
  cursor += joiningLength;
  const inviterLength = readU16(bytes, cursor); cursor += 2;
  if (inviterLength === 0 || inviterLength > MAX_IDENTITY_BYTES
    || cursor + inviterLength + 4 > bytes.length) throw new Error('Invalid APPEPAKE inviter ID length.');
  const inviterDeviceId = decodeIdentity(bytes.subarray(cursor, cursor + inviterLength), 'Inviter device ID');
  cursor += inviterLength;
  if (joiningDeviceId === inviterDeviceId) {
    throw new Error('PAKE joining and inviting device identities must be distinct.');
  }
  const bindingLength = readU32(bytes, cursor); cursor += 4;
  if (bindingLength > MAX_BINDING_BYTES || cursor + bindingLength !== bytes.length) {
    throw new Error('Invalid APPEPAKE binding-context length or trailing data.');
  }
  const bindingContext = bytes.slice(cursor);
  return { inviteId, salt, joiningDeviceId, inviterDeviceId, bindingContext };
}

/** Reject an invite before PAKE if its device IDs or establishment frontier differ. */
export function assertPakeContextMatches(
  contextWire: Uint8Array,
  expected: {
    joiningDeviceId: string;
    inviterDeviceId: string;
    binding: EnrollmentBinding;
  },
): DecodedPakeContext {
  const context = decodePakeContextWire(contextWire);
  const expectedJoining = utf8Encoder.encode(expected.joiningDeviceId);
  const expectedInviter = utf8Encoder.encode(expected.inviterDeviceId);
  const expectedBinding = encodeEnrollmentBinding(expected.binding);
  if (!equalBytes(utf8Encoder.encode(context.joiningDeviceId), expectedJoining)
    || !equalBytes(utf8Encoder.encode(context.inviterDeviceId), expectedInviter)
    || !equalBytes(context.bindingContext, expectedBinding)) {
    throw new Error('PAKE invite is bound to a different device, workspace, establishment or membership frontier.');
  }
  return context;
}
