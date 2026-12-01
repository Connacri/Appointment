/** Canonical APPNSV01 binding shared with the Rust Noise transport core. */
export interface NoiseSessionBinding {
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
const MAGIC = new TextEncoder().encode('APPNSV01');
const encoder = new TextEncoder();
const MAX_IDENTITY_BYTES = 256;
function encodeIdentity(value: string, label: string): Uint8Array {
  const bytes = encoder.encode(value);
  if (!value.trim() || bytes.length === 0 || bytes.length > MAX_IDENTITY_BYTES) {
    throw new Error(label + ' must contain 1–256 UTF-8 bytes.');
  }
  return bytes;
}
function validateDigest(value: Uint8Array, label: string): void {
  if (value.length !== 32 || value.every((byte) => byte === 0)) {
    throw new Error(label + ' must contain a non-zero 32-byte digest.');
  }
}
/** Encode the role-ordered prologue; joiner is always initiator, inviter responder. */
export function encodeNoiseSessionBinding(binding: NoiseSessionBinding): Uint8Array {
  const ids = [
    encodeIdentity(binding.initiatorDeviceId, 'Initiator device ID'),
    encodeIdentity(binding.responderDeviceId, 'Responder device ID'),
    encodeIdentity(binding.workspaceId, 'Workspace ID'),
    encodeIdentity(binding.establishmentId, 'Establishment ID'),
  ];
  if (binding.initiatorDeviceId === binding.responderDeviceId) {
    throw new Error('Noise binding requires two distinct device identities.');
  }
  if (!Number.isSafeInteger(binding.membershipEpoch)
    || binding.membershipEpoch < 1 || binding.membershipEpoch > 0xffff_ffff) {
    throw new Error('Noise membership epoch must be a positive uint32.');
  }
  validateDigest(binding.membershipFrontierDigest, 'Membership frontier');
  validateDigest(binding.initiatorPublicKeyFingerprint, 'Initiator public-key fingerprint');
  validateDigest(binding.responderPublicKeyFingerprint, 'Responder public-key fingerprint');
  validateDigest(binding.pakeTranscriptHash, 'PAKE transcript hash');
  if (binding.initiatorPublicKeyFingerprint.every(
    (value, index) => value === binding.responderPublicKeyFingerprint[index],
  )) throw new Error('Noise binding requires distinct device signing-key fingerprints.');
  const size = 8 + 4 + ids.reduce((total, value) => total + 2 + value.length, 0) + 128;
  if (size > 1200) throw new Error('Noise binding exceeds its configured size limit.');
  const output = new Uint8Array(size);
  const view = new DataView(output.buffer);
  let offset = 0;
  output.set(MAGIC, offset); offset += MAGIC.length;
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
    output.set(digest, offset); offset += 32;
  }
  return output;
}
