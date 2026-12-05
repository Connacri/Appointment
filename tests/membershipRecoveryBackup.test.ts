import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createOfflineMembershipRecoveryCredential,
  restoreOfflineMembershipRecoveryCredential,
} from '../src/services/p2p/membershipRecoveryBackup';

const scope = { workspaceId: 'workspace-recovery-test', establishmentId: 'establishment-recovery-test' };
const passphrase = 'correct horse battery staple - recovery';

function parseBackup(value: string): Record<string, unknown> {
  return JSON.parse(value) as Record<string, unknown>;
}

function lowS(signature: Uint8Array): boolean {
  const halfOrder = BigInt('0x7fffffff800000007fffffffffffffffde67b50753b80cf25dce5d617e3192a8');
  let s = 0n;
  for (let index = 32; index < 64; index += 1) s = (s << 8n) | BigInt(signature[index]);
  return signature.length === 64 && s > 0n && s <= halfOrder;
}

test('creates an encrypted, scope-bound offline recovery backup and restores its signer', async () => {
  const created = await createOfflineMembershipRecoveryCredential(scope, passphrase);
  assert.equal(created.publicKey.length, 65);
  assert.equal(created.publicKey[0], 4);
  assert.ok(created.backup.length < 16 * 1024);
  assert.equal(created.backup.includes('PRIVATE KEY'), false);
  assert.equal(created.backup.includes('pkcs8'), false);

  const restored = await restoreOfflineMembershipRecoveryCredential(created.backup, passphrase, scope);
  assert.deepEqual(restored.publicKey, created.publicKey);

  const challenge = new TextEncoder().encode('Appointment P2P recovery proof test');
  const signature = await restored.signingIdentity.sign(challenge);
  assert.ok(lowS(signature));

  const publicKey = await globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(restored.publicKey).buffer,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  assert.equal(await globalThis.crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, publicKey, signature, challenge,
  ), true);
});

test('rejects a wrong passphrase and never returns a partially restored signer', async () => {
  const created = await createOfflineMembershipRecoveryCredential(scope, passphrase);
  await assert.rejects(
    restoreOfflineMembershipRecoveryCredential(created.backup, 'a completely different recovery passphrase', scope),
    /authentication failed/i,
  );
});

test('rejects a backup from another workspace or establishment', async () => {
  const created = await createOfflineMembershipRecoveryCredential(scope, passphrase);
  await assert.rejects(
    restoreOfflineMembershipRecoveryCredential(
      created.backup,
      passphrase,
      { workspaceId: 'another-workspace', establishmentId: scope.establishmentId },
    ),
    /different workspace or establishment/i,
  );
});

test('rejects ciphertext tampering and unknown envelope fields', async () => {
  const created = await createOfflineMembershipRecoveryCredential(scope, passphrase);
  const tampered = parseBackup(created.backup);
  const ciphertext = Buffer.from(String(tampered.ciphertext), 'base64');
  ciphertext[0] ^= 0x01;
  tampered.ciphertext = ciphertext.toString('base64');
  await assert.rejects(
    restoreOfflineMembershipRecoveryCredential(JSON.stringify(tampered), passphrase, scope),
    /authentication failed/i,
  );

  const extended = { ...parseBackup(created.backup), privateKey: 'must-not-be-accepted' };
  await assert.rejects(
    restoreOfflineMembershipRecoveryCredential(JSON.stringify(extended), passphrase, scope),
    /unknown fields/i,
  );
});

test('rejects weak passphrases and malformed backups before cryptographic work', async () => {
  await assert.rejects(
    createOfflineMembershipRecoveryCredential(scope, 'short'),
    /at least 16 characters/i,
  );
  await assert.rejects(
    restoreOfflineMembershipRecoveryCredential('{broken', passphrase, scope),
    /valid JSON/i,
  );
});
