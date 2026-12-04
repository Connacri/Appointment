import { MembershipKeyBridge } from './MembershipKeyBridge';
import {
  finalizeMembershipEventWithWasm,
  inspectCanonicalMembershipEventWithWasm,
  prepareMembershipEventWithWasm,
} from './membershipWasmAdapter';
import type {
  MembershipEventBuildSignatureWire,
  MembershipEventDraftBuildWire,
  MembershipEventMetadataWire,
  MembershipPreparedEventWire,
} from './membershipWasmCodec';

export interface MembershipKeyScope {
  workspaceId: string;
  establishmentId: string;
  /** Native key-container identity; use a separate value for the recovery key. */
  keyId: string;
}

export interface MembershipSigningIdentity {
  getPublicKey(): Promise<Uint8Array>;
  sign(bytes: Uint8Array): Promise<Uint8Array>;
}

export interface MembershipAdministratorSigner {
  deviceId: Uint8Array;
  identity: MembershipSigningIdentity;
}

export interface MembershipEventBuildPlan {
  draft: MembershipEventDraftBuildWire;
  administratorSigners: readonly MembershipAdministratorSigner[];
  /** Required for AdmitDevice: signature returned by the joining device's target key. */
  targetProofSignature?: Uint8Array;
  /** Required for Genesis and recovery-key rotation. Must be a distinct key. */
  recoverySigner?: MembershipSigningIdentity;
}

export interface MembershipEventBuildResult {
  eventId: Uint8Array;
  canonicalEnvelope: Uint8Array;
  requiredSignatureCount: number;
}

export interface MembershipEventBuilderRuntime {
  prepare(draft: MembershipEventDraftBuildWire): Promise<MembershipPreparedEventWire>;
  finalize(
    draft: MembershipEventDraftBuildWire,
    signatures: readonly MembershipEventBuildSignatureWire[],
    recoveryProofSignature?: Uint8Array,
  ): Promise<Uint8Array>;
  inspect(envelope: Uint8Array): Promise<MembershipEventMetadataWire>;
}

const defaultRuntime: MembershipEventBuilderRuntime = {
  prepare: prepareMembershipEventWithWasm,
  finalize: finalizeMembershipEventWithWasm,
  inspect: inspectCanonicalMembershipEventWithWasm,
};

const ADMISSION_PROOF_DOMAIN = new TextEncoder().encode('APPMEMB1-ADMISSION-POP');
const ADMISSION_RESUME_PROOF_DOMAIN = new TextEncoder().encode('APPMEMB1-ADMISSION-RESUME-POP');
const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
const P256_HALF_ORDER = P256_ORDER / 2n;

export function encodeAdmissionResumeProofChallenge(
  eventId: Uint8Array,
  transcriptHash: Uint8Array,
): Uint8Array {
  if (eventId.length !== 32 || transcriptHash.length !== 32) {
    throw new Error('Admission resume proof requires a 32-byte event ID and PAKE transcript hash.');
  }
  const challenge = new Uint8Array(ADMISSION_RESUME_PROOF_DOMAIN.length + 2 + 32 + 32);
  challenge.set(ADMISSION_RESUME_PROOF_DOMAIN, 0);
  const view = new DataView(challenge.buffer);
  view.setUint16(ADMISSION_RESUME_PROOF_DOMAIN.length, 1, false);
  challenge.set(eventId, ADMISSION_RESUME_PROOF_DOMAIN.length + 2);
  challenge.set(transcriptHash, ADMISSION_RESUME_PROOF_DOMAIN.length + 2 + 32);
  return challenge;
}

function isCanonicalLowSP256Signature(signature: Uint8Array): boolean {
  if (signature.length !== 64) return false;
  let s = 0n;
  for (let index = 32; index < 64; index += 1) s = (s << 8n) | BigInt(signature[index]);
  return s > 0n && s <= P256_HALF_ORDER;
}

/** Sign a new-session, domain-separated proof; never reuse the original AdmitDevice proof. */
export async function signAdmissionResumeProof(
  eventId: Uint8Array,
  transcriptHash: Uint8Array,
  targetIdentity: MembershipSigningIdentity,
): Promise<Uint8Array> {
  const publicKey = await targetIdentity.getPublicKey();
  if (publicKey.length !== 65 || publicKey[0] !== 4) {
    throw new Error('Admission resume signer must expose an uncompressed P-256 public key.');
  }
  const signature = await targetIdentity.sign(encodeAdmissionResumeProofChallenge(eventId, transcriptHash));
  if (!isCanonicalLowSP256Signature(signature)) {
    throw new Error('Admission resume signer must return a 64-byte low-S IEEE-P1363 signature.');
  }
  return signature;
}

/** Verify the fresh resume proof against the public key in the accepted membership registry. */
export async function verifyAdmissionResumeProof(
  publicKey: Uint8Array,
  eventId: Uint8Array,
  transcriptHash: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (publicKey.length !== 65 || publicKey[0] !== 4 || transcriptHash.length !== 32
    || !isCanonicalLowSP256Signature(signature)) return false;
  try {
    const publicKeyCopy = new Uint8Array(publicKey.length);
    publicKeyCopy.set(publicKey);
    const signatureCopy = new Uint8Array(signature.length);
    signatureCopy.set(signature);
    const challenge = encodeAdmissionResumeProofChallenge(eventId, transcriptHash);
    const challengeCopy = new Uint8Array(challenge.length);
    challengeCopy.set(challenge);
    const key = await globalThis.crypto.subtle.importKey(
      'raw', publicKeyCopy.buffer, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
    );
    return await globalThis.crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      signatureCopy.buffer,
      challengeCopy.buffer,
    );
  } catch {
    return false;
  }
}

export function encodeAdmissionProofChallenge(
  eventId: Uint8Array,
  transcriptHash: Uint8Array,
): Uint8Array {
  if (eventId.length !== 32 || transcriptHash.length !== 32) {
    throw new Error('Admission proof requires a 32-byte event ID and PAKE transcript hash.');
  }
  const challenge = new Uint8Array(ADMISSION_PROOF_DOMAIN.length + 2 + 32 + 32);
  challenge.set(ADMISSION_PROOF_DOMAIN, 0);
  const view = new DataView(challenge.buffer);
  view.setUint16(ADMISSION_PROOF_DOMAIN.length, 1, false);
  challenge.set(eventId, ADMISSION_PROOF_DOMAIN.length + 2);
  challenge.set(transcriptHash, ADMISSION_PROOF_DOMAIN.length + 2 + 32);
  return challenge;
}

/**
 * Sign the exact Rust event-derived admission challenge with the joining
 * device's non-exportable P-256 key. The resulting signature is sent to the
 * inviter and supplied as targetProofSignature when the canonical event is built.
 */
export async function signAdmissionProof(
  draft: MembershipEventDraftBuildWire,
  targetIdentity: MembershipSigningIdentity,
  runtime: MembershipEventBuilderRuntime = defaultRuntime,
): Promise<Uint8Array> {
  if (draft.kind !== 2 || !draft.targetPublicKey || !draft.pakeTranscriptHash) {
    throw new Error('Admission proof signing requires an AdmitDevice draft with target key and PAKE transcript.');
  }
  if (draft.targetPublicKey.length !== 65 || draft.pakeTranscriptHash.length !== 32) {
    throw new Error('Admission target key or PAKE transcript has an invalid length.');
  }
  const publicKey = await targetIdentity.getPublicKey();
  if (publicKey.length !== 65 || !equalBytes(publicKey, draft.targetPublicKey)) {
    throw new Error('Joining device signing key does not match the admission target public key.');
  }
  const prepared = await runtime.prepare(draft);
  const challenge = encodeAdmissionProofChallenge(prepared.eventId, draft.pakeTranscriptHash);
  const signature = await targetIdentity.sign(challenge);
  if (signature.length !== 64) {
    throw new Error('Admission target signer must return a 64-byte IEEE-P1363 signature.');
  }
  return signature;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function fromBase64(value: string, expectedLength: number, label: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new Error(`Android Keystore returned invalid base64 for ${label}.`);
  }
  if (binary.length !== expectedLength) {
    throw new Error(`Android Keystore returned ${binary.length} bytes for ${label}; expected ${expectedLength}.`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Android implementation backed by Android Keystore. Provisioning is explicit;
 * getPublicKey/sign never create or replace a missing key.
 */
export class AndroidKeystoreMembershipIdentity implements MembershipSigningIdentity {
  constructor(private readonly scope: MembershipKeyScope) {
    if (!scope.workspaceId.trim() || !scope.establishmentId.trim() || !scope.keyId.trim()) {
      throw new Error('Android membership key scope requires workspace, establishment and key ID.');
    }
  }

  async provision(): Promise<Uint8Array> {
    const result = await MembershipKeyBridge.createSigningKey({
      workspaceId: this.scope.workspaceId,
      establishmentId: this.scope.establishmentId,
      deviceId: this.scope.keyId,
    });
    if (result.algorithm !== 'P-256 ECDSA SHA-256' || result.keyVersion !== 1) {
      throw new Error('Android Keystore returned an unsupported membership-key format.');
    }
    return fromBase64(result.publicKeyBase64, 65, 'public key');
  }

  async getPublicKey(): Promise<Uint8Array> {
    const result = await MembershipKeyBridge.getSigningPublicKey({
      workspaceId: this.scope.workspaceId,
      establishmentId: this.scope.establishmentId,
      deviceId: this.scope.keyId,
    });
    if (result.algorithm !== 'P-256 ECDSA SHA-256' || result.keyVersion !== 1) {
      throw new Error('Android Keystore returned an unsupported membership-key format.');
    }
    return fromBase64(result.publicKeyBase64, 65, 'public key');
  }

  async sign(bytes: Uint8Array): Promise<Uint8Array> {
    if (bytes.length === 0 || bytes.length > 32 * 1024) {
      throw new Error('Membership signer accepts payloads of 1–32768 bytes.');
    }
    const result = await MembershipKeyBridge.signMembershipBytes({
      workspaceId: this.scope.workspaceId,
      establishmentId: this.scope.establishmentId,
      deviceId: this.scope.keyId,
      signingBytesBase64: toBase64(bytes),
    });
    if (result.signatureFormat !== 'IEEE-P1363-low-S') {
      throw new Error('Android Keystore returned a non-canonical membership signature format.');
    }
    return fromBase64(result.signatureBase64, 64, 'signature');
  }
}

/**
 * Build a signed canonical event. Rust derives the admin-set digest, creates the
 * signing bytes, verifies the completed signatures and serializes the envelope.
 * This function does not authorize or persist the event; the repository must
 * still evaluate the complete history and durably append only an accepted event.
 */
export async function buildSignedMembershipEvent(
  plan: MembershipEventBuildPlan,
  runtime: MembershipEventBuilderRuntime = defaultRuntime,
): Promise<MembershipEventBuildResult> {
  const { draft, administratorSigners } = plan;
  const prepared = await runtime.prepare(draft);
  const requiresRecoveryProof = draft.kind === 1 || draft.kind === 7;
  if (requiresRecoveryProof !== Boolean(prepared.recoveryProofBytes)) {
    throw new Error('Rust event builder returned an invalid recovery-proof requirement for this event kind.');
  }
  const requiresTargetProof = draft.kind === 2;
  if (administratorSigners.length + (requiresTargetProof ? 1 : 0) > 16) {
    throw new Error('Membership event cannot carry more than 16 total signatures.');
  }
  if (requiresTargetProof) {
    if (!plan.targetProofSignature || plan.targetProofSignature.length !== 64) {
      throw new Error('AdmitDevice requires a 64-byte proof signature from the joining device.');
    }
  } else if (plan.targetProofSignature !== undefined) {
    throw new Error('A target-key proof signature is only valid for AdmitDevice.');
  }

  if (administratorSigners.length < prepared.requiredSignatureCount) {
    throw new Error(
      `Membership event requires ${prepared.requiredSignatureCount} administrator signatures; `
      + `only ${administratorSigners.length} signer(s) were supplied.`,
    );
  }

  const signerIds = new Set<string>();
  const actorSigner = administratorSigners.find((signer) => equalBytes(signer.deviceId, draft.actorDeviceId));
  if (!actorSigner) {
    throw new Error('The event actor must provide one of the required administrator signatures.');
  }

  const signatures = await Promise.all(administratorSigners.map(async (signer) => {
    const id = Array.from(signer.deviceId, (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (signerIds.has(id)) throw new Error('Duplicate administrator signer device ID.');
    signerIds.add(id);

    const trusted = draft.administratorKeys.find((item) => equalBytes(item.deviceId, signer.deviceId));
    if (!trusted) throw new Error('A supplied signer is not in the active administrator key set.');
    const publicKey = await signer.identity.getPublicKey();
    if (publicKey.length !== 65 || !equalBytes(publicKey, trusted.publicKey)) {
      throw new Error('Administrator signing key does not match the trusted membership snapshot.');
    }
    const signature = await signer.identity.sign(prepared.signingBytes);
    if (signature.length !== 64) {
      throw new Error('Administrator signer must return a 64-byte IEEE-P1363 signature.');
    }
    return { signerDeviceId: signer.deviceId, signature };
  }));

  if (requiresTargetProof && plan.targetProofSignature) {
    const targetId = Array.from(draft.targetDeviceId, (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (signerIds.has(targetId)) {
      throw new Error('The joining device cannot also appear as an administrator signer in its own admission.');
    }
    signatures.push({
      signerDeviceId: draft.targetDeviceId,
      signature: plan.targetProofSignature,
    });
  }

  let recoveryProofSignature: Uint8Array | undefined;
  if (prepared.recoveryProofBytes) {
    if (!plan.recoverySigner || !draft.recoveryPublicKey) {
      throw new Error('Genesis/recovery rotation requires a separate recovery-key signer.');
    }
    const recoveryPublicKey = await plan.recoverySigner.getPublicKey();
    if (recoveryPublicKey.length !== 65 || !equalBytes(recoveryPublicKey, draft.recoveryPublicKey)) {
      throw new Error('Recovery signing key does not match the recovery public key in the event draft.');
    }
    recoveryProofSignature = await plan.recoverySigner.sign(prepared.recoveryProofBytes);
    if (recoveryProofSignature.length !== 64) {
      throw new Error('Recovery signer must return a 64-byte IEEE-P1363 signature.');
    }
  } else if (plan.recoverySigner) {
    throw new Error('A recovery signer was supplied for an event that does not require recovery proof.');
  }

  const canonicalEnvelope = await runtime.finalize(draft, signatures, recoveryProofSignature);
  const metadata = await runtime.inspect(canonicalEnvelope);
  if (
    !equalBytes(metadata.eventId, prepared.eventId)
    || !equalBytes(metadata.workspaceId, draft.workspaceId)
    || !equalBytes(metadata.establishmentId, draft.establishmentId)
    || !equalBytes(metadata.actorDeviceId, draft.actorDeviceId)
    || metadata.actorSequence !== draft.actorSequence
    || metadata.kind !== draft.kind
    || !equalBytes(
      metadata.previousActorEventId ?? new Uint8Array(0),
      draft.previousActorEventId ?? new Uint8Array(0),
    )
  ) {
    throw new Error('Finalized membership envelope does not match its prepared event identity or scope.');
  }

  return {
    eventId: prepared.eventId,
    canonicalEnvelope,
    requiredSignatureCount: prepared.requiredSignatureCount,
  };
}
