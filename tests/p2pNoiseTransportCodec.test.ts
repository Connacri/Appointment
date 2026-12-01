import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeNoiseSessionBinding } from '../src/services/p2p/noiseTransportCodec';
const binding = {
  initiatorDeviceId: 'android-joiner',
  responderDeviceId: 'windows-inviter',
  workspaceId: 'workspace-1',
  establishmentId: 'hotel-1',
  membershipEpoch: 7,
  membershipFrontierDigest: new Uint8Array(32).fill(3),
  initiatorPublicKeyFingerprint: new Uint8Array(32).fill(4),
  responderPublicKeyFingerprint: new Uint8Array(32).fill(5),
  pakeTranscriptHash: new Uint8Array(32).fill(6),
};
test('Noise binding matches APPNSV01 canonical binary layout', () => {
  const encoded = encodeNoiseSessionBinding(binding);
  assert.equal(new TextDecoder().decode(encoded.subarray(0, 8)), 'APPNSV01');
  assert.equal(new DataView(encoded.buffer).getUint32(8, false), 7);
  assert.equal(encoded.length, 152 + 'android-joiner'.length + 'windows-inviter'.length
    + 'workspace-1'.length + 'hotel-1'.length);
  assert.deepEqual([...encoded.slice(-32)], [...binding.pakeTranscriptHash]);
});
test('Noise binding rejects invalid epoch, repeated device identity and zero digest', () => {
  assert.throws(() => encodeNoiseSessionBinding({ ...binding, membershipEpoch: 0 }));
  assert.throws(() => encodeNoiseSessionBinding({ ...binding, responderDeviceId: binding.initiatorDeviceId }));
  assert.throws(() => encodeNoiseSessionBinding({ ...binding, pakeTranscriptHash: new Uint8Array(32) }));
});
