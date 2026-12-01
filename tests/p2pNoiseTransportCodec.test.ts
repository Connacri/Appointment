import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeNoiseSessionBinding,
  encodeNoiseSessionBinding,
  MAX_NOISE_BINDING_BYTES,
} from '../src/services/p2p/noiseTransportCodec';

const transcript = new Uint8Array(32).fill(6);
const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const binding = {
  sessionId: toHex(transcript),
  protocolVersion: 1 as const,
  initiatorNodeId: 'node-android',
  responderNodeId: 'node-windows',
  initiatorDeviceId: 'android-joiner',
  responderDeviceId: 'windows-inviter',
  workspaceId: 'workspace-1',
  establishmentId: 'hotel-1',
  membershipEpoch: 7,
  membershipFrontierDigest: new Uint8Array(32).fill(3),
  initiatorPublicKeyFingerprint: new Uint8Array(32).fill(4),
  responderPublicKeyFingerprint: new Uint8Array(32).fill(5),
  pakeTranscriptHash: transcript,
};

test('Noise binding matches APPNSV02 canonical binary layout and round-trips', () => {
  const encoded = encodeNoiseSessionBinding(binding);
  assert.equal(new TextDecoder().decode(encoded.subarray(0, 8)), 'APPNSV02');
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  assert.equal(view.getUint16(8, false), 1);
  assert.equal(view.getUint32(10, false), 7);
  assert.deepEqual(decodeNoiseSessionBinding(encoded), binding);
  const idBytes = [
    binding.sessionId, binding.initiatorNodeId, binding.responderNodeId,
    binding.initiatorDeviceId, binding.responderDeviceId, binding.workspaceId,
    binding.establishmentId,
  ].reduce((sum, id) => sum + 2 + new TextEncoder().encode(id).length, 0);
  assert.equal(encoded.length, 8 + 2 + 4 + idBytes + 128);
  assert.ok(encoded.length <= MAX_NOISE_BINDING_BYTES);
});

test('Noise binding rejects mismatched session, protocol, node/device identity and zero digest', () => {
  assert.throws(() => encodeNoiseSessionBinding({ ...binding, sessionId: 'not-the-transcript' }));
  assert.throws(() => encodeNoiseSessionBinding({ ...binding, protocolVersion: 2 as 1 }));
  assert.throws(() => encodeNoiseSessionBinding({ ...binding, responderNodeId: binding.initiatorNodeId }));
  assert.throws(() => encodeNoiseSessionBinding({ ...binding, responderDeviceId: binding.initiatorDeviceId }));
  assert.throws(() => encodeNoiseSessionBinding({ ...binding, membershipEpoch: 0 }));
  assert.throws(() => encodeNoiseSessionBinding({ ...binding, pakeTranscriptHash: new Uint8Array(32) }));
});

test('Noise binding decoder rejects trailing bytes and malformed versions', () => {
  const encoded = encodeNoiseSessionBinding(binding);
  const trailing = new Uint8Array(encoded.length + 1);
  trailing.set(encoded);
  assert.throws(() => decodeNoiseSessionBinding(trailing));
  const badVersion = encoded.slice();
  new DataView(badVersion.buffer).setUint16(8, 2, false);
  assert.throws(() => decodeNoiseSessionBinding(badVersion));
});
