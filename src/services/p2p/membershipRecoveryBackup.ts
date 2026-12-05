/**
 * Offline, owner-controlled recovery credential for Appointment P2P membership.
 *
 * The recovery private key is generated as an exportable P-256 key only long
 * enough to encrypt its PKCS#8 representation. The backup contains ciphertext,
 * never plaintext private-key bytes. The returned signing identity is imported
 * as non-extractable and is intended only for the current Genesis/recovery
 * operation. It is not persisted by this module.
 *
 * This module does not provision membership, evaluate authorization, or write
 * IndexedDB/SQLite. The Rust membership evaluator remains authoritative.
 */

import type { MembershipSigningIdentity } from './membershipEventBuilder';

const FORMAT = 'APPOINTMENT-P2P-RECOVERY';
const VERSION = 1;
const ALGORITHM = 'P-256 ECDSA SHA-256';
const KDF = 'PBKDF2-SHA256';
const CIPHER = 'AES-256-GCM';
const PBKDF2_ITERATIONS = 600_000;
const SALT_LENGTH = 16;
const NONCE_LENGTH = 12;
const MAX_BACKUP_LENGTH = 16 * 1024;
const MAX_SCOPE_BYTES = 256;
const MAX_SIGNING_BYTES = 32 * 1024;
const MIN_PASSPHRASE_CODE_POINTS = 16;
const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
const P256_HALF_ORDER = P256_ORDER / 2n;
const encoder = new TextEncoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export interface MembershipRecoveryScope {
  workspaceId: string;
  establishmentId: string;
}

export interface MembershipRecoveryCredential {
  /** JSON backup; persist it only through an explicit user-controlled file export. */
  backup: string;
  /** Public SEC1 point pinned in the Genesis/recovery event. */
  publicKey: Uint8Array;
  /** Ephemeral non-extractable signer for the current provisioning operation. */
  signingIdentity: MembershipSigningIdentity;
}

interface RecoveryBackupEnvelope {
  format: string;
  version: number;
  algorithm: string;
  kdf: string;
  iterations: number;
  cipher: string;
  workspaceId: string;
  establishmentId: string;
  publicKey: string;
  salt: string;
  nonce: string;
  ciphertext: string;
}

function requireCrypto(): Crypto {
  const provider = globalThis.crypto;
  if (!provider?.subtle || typeof provider.getRandomValues !== 'function') {
    throw new Error('WebCrypto is required to create or restore a membership recovery credential.');
  }
  return provider;
}

function validateScope(scope: MembershipRecoveryScope): void {
  for (const [label, value] of [
    ['workspaceId', scope.workspaceId],
    ['establishmentId', scope.establishmentId],
  ] as const) {
    if (typeof value !== 'string' || value.trim().length === 0
      || encoder.encode(value).length > MAX_SCOPE_BYTES) {
      throw new Error(`Recovery ${label} must contain 1..${MAX_SCOPE_BYTES} UTF-8 bytes.`);
    }
  }
}

function normalizePassphrase(passphrase: string): Uint8Array {
  if (typeof passphrase !== 'string') {
    throw new Error('Recovery passphrase must be a string.');
  }
  const normalized = passphrase.normalize('NFKC');
  if (Array.from(normalized).length < MIN_PASSPHRASE_CODE_POINTS) {
    throw new Error(`Recovery passphrase must contain at least ${MIN_PASSPHRASE_CODE_POINTS} characters.`);
  }
  return encoder.encode(normalized);
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function fromBase64(value: unknown, label: string, minLength: number, maxLength: number): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maxLength / 3) * 4 + 4) {
    throw new Error(`Recovery backup ${label} is missing or oversized.`);
  }
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new Error(`Recovery backup ${label} is not valid Base64.`);
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytes.length < minLength || bytes.length > maxLength || toBase64(bytes) !== value) {
    throw new Error(`Recovery backup ${label} has an invalid length or non-canonical Base64.`);
  }
  return bytes;
}

function writeU16(target: Uint8Array, offset: number, value: number): number {
  new DataView(target.buffer, target.byteOffset, target.byteLength).setUint16(offset, value, false);
  return offset + 2;
}

function encodeAssociatedData(
  scope: MembershipRecoveryScope,
  publicKey: Uint8Array,
  salt: Uint8Array,
): Uint8Array {
  const domain = encoder.encode('APPOINTMENT-P2P-RECOVERY-AAD');
  const workspace = encoder.encode(scope.workspaceId);
  const establishment = encoder.encode(scope.establishmentId);
  const output = new Uint8Array(
    domain.length + 2 + 2 + workspace.length + 2 + establishment.length + 2 + publicKey.length + 2 + salt.length,
  );
  let offset = 0;
  output.set(domain, offset);
  offset += domain.length;
  offset = writeU16(output, offset, VERSION);
  offset = writeU16(output, offset, workspace.length);
  output.set(workspace, offset);
  offset += workspace.length;
  offset = writeU16(output, offset, establishment.length);
  output.set(establishment, offset);
  offset += establishment.length;
  offset = writeU16(output, offset, publicKey.length);
  output.set(publicKey, offset);
  offset += publicKey.length;
  offset = writeU16(output, offset, salt.length);
  output.set(salt, offset);
  return output;
}

async function deriveEncryptionKey(
  provider: Crypto,
  passphraseBytes: Uint8Array,
  salt: Uint8Array,
): Promise<CryptoKey> {
  const passphraseBuffer = toArrayBuffer(passphraseBytes);
  let material: CryptoKey;
  try {
    material = await provider.subtle.importKey('raw', passphraseBuffer, 'PBKDF2', false, ['deriveKey']);
  } finally {
    new Uint8Array(passphraseBuffer).fill(0);
  }
  return provider.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toArrayBuffer(salt), iterations: PBKDF2_ITERATIONS },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function importNonExtractableRecoveryKey(provider: Crypto, pkcs8: Uint8Array): Promise<CryptoKey> {
  const keyBytes = toArrayBuffer(pkcs8);
  try {
    return await provider.subtle.importKey(
      'pkcs8',
      keyBytes,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
  } finally {
    new Uint8Array(keyBytes).fill(0);
  }
}

function normalizeLowSP256(signature: Uint8Array): Uint8Array {
  if (signature.length !== 64) {
    throw new Error('WebCrypto returned a non IEEE-P1363 P-256 signature.');
  }
  const normalized = new Uint8Array(signature);
  let r = 0n;
  let s = 0n;
  for (let index = 0; index < 32; index += 1) {
    r = (r << 8n) | BigInt(normalized[index]);
    s = (s << 8n) | BigInt(normalized[index + 32]);
  }
  if (r <= 0n || r >= P256_ORDER || s <= 0n || s >= P256_ORDER) {
    throw new Error('WebCrypto returned an out-of-range P-256 signature.');
  }
  if (s > P256_HALF_ORDER) s = P256_ORDER - s;
  for (let index = 63; index >= 32; index -= 1) {
    normalized[index] = Number(s & 0xffn);
    s >>= 8n;
  }
  return normalized;
}

function createSigningIdentity(
  provider: Crypto,
  privateKey: CryptoKey,
  publicKey: Uint8Array,
): MembershipSigningIdentity {
  const stablePublicKey = new Uint8Array(publicKey);
  return {
    async getPublicKey() {
      return new Uint8Array(stablePublicKey);
    },
    async sign(bytes: Uint8Array) {
      if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_SIGNING_BYTES) {
        throw new Error('Recovery signer accepts payloads of 1..32768 bytes.');
      }
      const message = new Uint8Array(bytes);
      const signature = new Uint8Array(await provider.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        privateKey,
        toArrayBuffer(message),
      ));
      return normalizeLowSP256(signature);
    },
  };
}

function validateEnvelope(value: unknown): RecoveryBackupEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Recovery backup must be a JSON object.');
  }
  const record = value as Record<string, unknown>;
  const expectedKeys = [
    'format', 'version', 'algorithm', 'kdf', 'iterations', 'cipher',
    'workspaceId', 'establishmentId', 'publicKey', 'salt', 'nonce', 'ciphertext',
  ];
  const actualKeys = Object.keys(record).sort();
  if (actualKeys.length !== expectedKeys.length
    || actualKeys.some((key, index) => key !== [...expectedKeys].sort()[index])) {
    throw new Error('Recovery backup contains missing or unknown fields.');
  }
  if (record.format !== FORMAT || record.version !== VERSION
    || record.algorithm !== ALGORITHM || record.kdf !== KDF
    || record.iterations !== PBKDF2_ITERATIONS || record.cipher !== CIPHER
    || typeof record.workspaceId !== 'string' || typeof record.establishmentId !== 'string') {
    throw new Error('Recovery backup format, algorithm or KDF parameters are unsupported.');
  }
  validateScope({ workspaceId: record.workspaceId, establishmentId: record.establishmentId });
  return record as unknown as RecoveryBackupEnvelope;
}

async function verifyKeyPair(
  provider: Crypto,
  privateKey: CryptoKey,
  publicKey: Uint8Array,
  scope: MembershipRecoveryScope,
): Promise<void> {
  const importedPublicKey = await provider.subtle.importKey(
    'raw',
    toArrayBuffer(publicKey),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const challenge = encodeAssociatedData(scope, publicKey, new Uint8Array(SALT_LENGTH));
  const signature = normalizeLowSP256(new Uint8Array(await provider.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, privateKey, toArrayBuffer(challenge),
  )));
  const valid = await provider.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, importedPublicKey, toArrayBuffer(signature), toArrayBuffer(challenge),
  );
  if (!valid) throw new Error('Recovery private key does not match the pinned public key.');
}

/**
 * Generate a distinct P-256 recovery key and an encrypted offline backup.
 * The backup must be explicitly exported by the caller and verified by the
 * owner before the Genesis transaction is committed.
 */
export async function createOfflineMembershipRecoveryCredential(
  scope: MembershipRecoveryScope,
  passphrase: string,
): Promise<MembershipRecoveryCredential> {
  validateScope(scope);
  const provider = requireCrypto();
  const passphraseBytes = normalizePassphrase(passphrase);
  let pkcs8: Uint8Array | undefined;
  try {
    const keyPair = await provider.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    ) as CryptoKeyPair;
    const publicKey = new Uint8Array(await provider.subtle.exportKey('raw', keyPair.publicKey));
    if (publicKey.length !== 65 || publicKey[0] !== 4) {
      throw new Error('WebCrypto did not return an uncompressed P-256 public key.');
    }
    pkcs8 = new Uint8Array(await provider.subtle.exportKey('pkcs8', keyPair.privateKey));
    if (pkcs8.length === 0 || pkcs8.length > 4096) {
      throw new Error('WebCrypto returned an invalid recovery PKCS#8 key.');
    }

    const salt = new Uint8Array(SALT_LENGTH);
    const nonce = new Uint8Array(NONCE_LENGTH);
    provider.getRandomValues(salt);
    provider.getRandomValues(nonce);
    const encryptionKey = await deriveEncryptionKey(provider, passphraseBytes, salt);
    const additionalData = encodeAssociatedData(scope, publicKey, salt);
    const pkcs8ForEncryption = toArrayBuffer(pkcs8);
    let ciphertext: Uint8Array;
    try {
      ciphertext = new Uint8Array(await provider.subtle.encrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(additionalData), tagLength: 128 },
        encryptionKey,
        pkcs8ForEncryption,
      ));
    } finally {
      new Uint8Array(pkcs8ForEncryption).fill(0);
    }
    const backup: RecoveryBackupEnvelope = {
      format: FORMAT,
      version: VERSION,
      algorithm: ALGORITHM,
      kdf: KDF,
      iterations: PBKDF2_ITERATIONS,
      cipher: CIPHER,
      workspaceId: scope.workspaceId,
      establishmentId: scope.establishmentId,
      publicKey: toBase64(publicKey),
      salt: toBase64(salt),
      nonce: toBase64(nonce),
      ciphertext: toBase64(ciphertext),
    };
    const backupText = JSON.stringify(backup);
    if (backupText.length > MAX_BACKUP_LENGTH) {
      throw new Error('Encrypted recovery backup exceeds its size limit.');
    }

    const importedPrivateKey = await importNonExtractableRecoveryKey(provider, pkcs8);
    await verifyKeyPair(provider, importedPrivateKey, publicKey, scope);
    return {
      backup: backupText,
      publicKey: new Uint8Array(publicKey),
      signingIdentity: createSigningIdentity(provider, importedPrivateKey, publicKey),
    };
  } finally {
    passphraseBytes.fill(0);
    pkcs8?.fill(0);
  }
}

/**
 * Restore a recovery signer in memory from an owner-held backup. It validates
 * the exact establishment scope and proves that decrypted private material
 * corresponds to the public key pinned by Genesis.
 */
export async function restoreOfflineMembershipRecoveryCredential(
  backupText: string,
  passphrase: string,
  expectedScope: MembershipRecoveryScope,
): Promise<MembershipRecoveryCredential> {
  validateScope(expectedScope);
  if (typeof backupText !== 'string' || backupText.length === 0 || backupText.length > MAX_BACKUP_LENGTH) {
    throw new Error('Recovery backup is empty or exceeds its size limit.');
  }
  const provider = requireCrypto();
  const passphraseBytes = normalizePassphrase(passphrase);
  let plaintext: Uint8Array | undefined;
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(backupText);
    } catch {
      throw new Error('Recovery backup is not valid JSON.');
    }
    const envelope = validateEnvelope(parsed);
    if (envelope.workspaceId !== expectedScope.workspaceId
      || envelope.establishmentId !== expectedScope.establishmentId) {
      throw new Error('Recovery backup belongs to a different workspace or establishment.');
    }
    const publicKey = fromBase64(envelope.publicKey, 'public key', 65, 65);
    if (publicKey[0] !== 4) throw new Error('Recovery public key is not an uncompressed P-256 point.');
    const salt = fromBase64(envelope.salt, 'salt', SALT_LENGTH, SALT_LENGTH);
    const nonce = fromBase64(envelope.nonce, 'nonce', NONCE_LENGTH, NONCE_LENGTH);
    const ciphertext = fromBase64(envelope.ciphertext, 'ciphertext', 32, 8192);
    const encryptionKey = await deriveEncryptionKey(provider, passphraseBytes, salt);
    const additionalData = encodeAssociatedData(expectedScope, publicKey, salt);
    try {
      plaintext = new Uint8Array(await provider.subtle.decrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(additionalData), tagLength: 128 },
        encryptionKey,
        toArrayBuffer(ciphertext),
      ));
    } catch {
      throw new Error('Recovery backup authentication failed; check the passphrase and backup integrity.');
    }
    if (plaintext.length === 0 || plaintext.length > 4096) {
      throw new Error('Decrypted recovery key has an invalid size.');
    }
    const privateKey = await importNonExtractableRecoveryKey(provider, plaintext);
    await verifyKeyPair(provider, privateKey, publicKey, expectedScope);
    return {
      backup: backupText,
      publicKey: new Uint8Array(publicKey),
      signingIdentity: createSigningIdentity(provider, privateKey, publicKey),
    };
  } finally {
    passphraseBytes.fill(0);
    plaintext?.fill(0);
  }
}
