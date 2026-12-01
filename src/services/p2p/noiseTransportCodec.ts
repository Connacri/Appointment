/** Canonical APPNSV02 binding shared with the Rust Noise transport core. */
export interface NoiseSessionBinding {
  /** Lowercase hex of pakeTranscriptHash; deterministic across both peers. */
  sessionId: string;
  protocolVersion: 1;
  initiatorNodeId: string;
  responderNodeId: string;
  initiatorDeviceId: string;
  responderDeviceId: string;
  workspaceId: string;
  establishmentId: string;
  membershipEpoch: number;
  membershipFrontierDigest: Uint8Array;
  initiatorPublicKeyFingerprint: Uint8Array;
  responderPublicKeyFingerprint: Uint8Array;
  pakeTranscriptHash: Uint8Array;
}

export const MAX_NOISE_BINDING_BYTES = 2048;
const MAGIC = new TextEncoder().encode('APPNSV02');
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const MAX_IDENTITY_BYTES = 256;
const DIGEST_BYTES = 32;

function encodeIdentity(value: string, label: string): Uint8Array {
  const bytes = encoder.encode(value);
  if (!value || !value.trim() || value.trim() !== value
    || bytes.length === 0 || bytes.length > MAX_IDENTITY_BYTES) {
    throw new Error(label + ' must contain 1–256 canonical UTF-8 bytes.');
  }
  return bytes;
}

function validateDigest(value: Uint8Array, label: string): void {
  if (value.length !== DIGEST_BYTES || value.every((byte) => byte === 0)) {
    throw new Error(label + ' must contain a non-zero 32-byte digest.');
  }
}

function toHex(value: Uint8Array): string {
  return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function validateBinding(binding: NoiseSessionBinding): Uint8Array[] {
  if (binding.protocolVersion !== 1) {
    throw new Error('Unsupported P2P replication protocol version.');
  }
  if (!Number.isSafeInteger(binding.membershipEpoch)
    || binding.membershipEpoch < 1 || binding.membershipEpoch > 0xffff_ffff) {
    throw new Error('Noise membership epoch must be a positive uint32.');
  }
  const ids = [
    encodeIdentity(binding.sessionId, 'Session ID'),
    encodeIdentity(binding.initiatorNodeId, 'Initiator node ID'),
    encodeIdentity(binding.responderNodeId, 'Responder node ID'),
    encodeIdentity(binding.initiatorDeviceId, 'Initiator device ID'),
    encodeIdentity(binding.responderDeviceId, 'Responder device ID'),
    encodeIdentity(binding.workspaceId, 'Workspace ID'),
    encodeIdentity(binding.establishmentId, 'Establishment ID'),
  ];
  if (binding.initiatorNodeId === binding.responderNodeId
    || binding.initiatorDeviceId === binding.responderDeviceId) {
    throw new Error('Noise binding requires distinct node and device identities.');
  }
  validateDigest(binding.membershipFrontierDigest, 'Membership frontier');
  validateDigest(binding.initiatorPublicKeyFingerprint, 'Initiator public-key fingerprint');
  validateDigest(binding.responderPublicKeyFingerprint, 'Responder public-key fingerprint');
  validateDigest(binding.pakeTranscriptHash, 'PAKE transcript hash');
  if (binding.sessionId !== toHex(binding.pakeTranscriptHash)) {
    throw new Error('Noise session ID must be the lowercase PAKE transcript hash.');
  }
  if (binding.initiatorPublicKeyFingerprint.every(
    (value, index) => value === binding.responderPublicKeyFingerprint[index],
  )) {
    throw new Error('Noise binding requires distinct device signing-key fingerprints.');
  }
  return ids;
}

export function encodeNoiseSessionBinding(binding: NoiseSessionBinding): Uint8Array {
  const ids = validateBinding(binding);
  const size = 8 + 2 + 4 + ids.reduce((total, value) => total + 2 + value.length, 0) + 128;
  if (size > MAX_NOISE_BINDING_BYTES) {
    throw new Error('Noise binding exceeds its configured size limit.');
  }
  const output = new Uint8Array(size);
  const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
  let offset = 0;
  output.set(MAGIC, offset); offset += MAGIC.length;
  view.setUint16(offset, binding.protocolVersion, false); offset += 2;
  view.setUint32(offset, binding.membershipEpoch, false); offset += 4;
  for (const id of ids) {
    view.setUint16(offset, id.length, false); offset += 2;
    output.set(id, offset); offset += id.length;
  }
  for (const digest of [
    binding.membershipFrontierDigest,
    binding.initiatorPublicKeyFingerprint,
    binding.responderPublicKeyFingerprint,
    binding.pakeTranscriptHash,
  ]) {
    output.set(digest, offset); offset += DIGEST_BYTES;
  }
  return output;
}

export function decodeNoiseSessionBinding(bytes: Uint8Array): NoiseSessionBinding {
  if (bytes.length < 163 || bytes.length > MAX_NOISE_BINDING_BYTES
    || MAGIC.some((value, index) => bytes[index] !== value)) {
    throw new Error('Invalid APPNSV02 binding header or size.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  const protocolVersion = view.getUint16(offset, false); offset += 2;
  const membershipEpoch = view.getUint32(offset, false); offset += 4;
  const readIdentity = (label: string): string => {
    if (offset + 2 > bytes.length) throw new Error('Truncated Noise identity length.');
    const length = view.getUint16(offset, false); offset += 2;
    if (length < 1 || length > MAX_IDENTITY_BYTES || offset + length > bytes.length) {
      throw new Error('Invalid or truncated Noise identity.');
    }
    const raw = bytes.subarray(offset, offset + length);
    offset += length;
    const value = decoder.decode(raw);
    const canonical = encodeIdentity(value, label);
    if (canonical.length !== raw.length || canonical.some((byte, index) => byte !== raw[index])) {
      throw new Error('Noise identity is not canonical UTF-8.');
    }
    return value;
  };
  const readDigest = (label: string): Uint8Array => {
    if (offset + DIGEST_BYTES > bytes.length) throw new Error('Truncated Noise digest.');
    const value = bytes.slice(offset, offset + DIGEST_BYTES);
    offset += DIGEST_BYTES;
    validateDigest(value, label);
    return value;
  };
  const binding: NoiseSessionBinding = {
    sessionId: readIdentity('Session ID'),
    protocolVersion: protocolVersion as 1,
    membershipEpoch,
    initiatorNodeId: readIdentity('Initiator node ID'),
    responderNodeId: readIdentity('Responder node ID'),
    initiatorDeviceId: readIdentity('Initiator device ID'),
    responderDeviceId: readIdentity('Responder device ID'),
    workspaceId: readIdentity('Workspace ID'),
    establishmentId: readIdentity('Establishment ID'),
    membershipFrontierDigest: readDigest('Membership frontier'),
    initiatorPublicKeyFingerprint: readDigest('Initiator public-key fingerprint'),
    responderPublicKeyFingerprint: readDigest('Responder public-key fingerprint'),
    pakeTranscriptHash: readDigest('PAKE transcript hash'),
  };
  if (offset !== bytes.length) throw new Error('Noise binding contains trailing bytes.');
  const canonical = encodeNoiseSessionBinding(binding);
  if (canonical.length !== bytes.length
    || canonical.some((byte, index) => byte !== bytes[index])) {
    throw new Error('Noise binding is not canonical.');
  }
  return binding;
}
