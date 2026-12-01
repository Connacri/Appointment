import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodePakeWireMessage,
  decodePakeWireMessageBase64,
  encodePakeWireMessage,
  encodePakeWireMessageBase64,
  type PakeWireMessage,
} from '../src/services/p2p/pakeTcpWireCodec';

function messages(): PakeWireMessage[] {
  return [
    { type: 'inviteContext', contextWire: new Uint8Array(128).fill(0x42) },
    { type: 'joinerShare', shareP: new Uint8Array(65).fill(0x11) },
    {
      type: 'verifierProof',
      shareV: new Uint8Array(65).fill(0x22),
      confirmV: new Uint8Array(32).fill(0x33),
    },
    { type: 'joinerProof', confirmP: new Uint8Array(32).fill(0x44) },
    { type: 'accepted', transcriptHash: new Uint8Array(32).fill(0x55) },
  ];
}

test('APPPAKE1 frames round-trip every public PAKE message canonically', () => {
  for (const message of messages()) {
    assert.deepEqual(decodePakeWireMessage(encodePakeWireMessage(message)), message);
    assert.deepEqual(
      decodePakeWireMessageBase64(encodePakeWireMessageBase64(message)),
      message,
    );
  }
});

test('APPPAKE1 decoder rejects invalid magic, version, payload lengths and trailing bytes', () => {
  const valid = encodePakeWireMessage({
    type: 'joinerProof',
    confirmP: new Uint8Array(32).fill(7),
  });

  const badMagic = valid.slice();
  badMagic[0] ^= 1;
  assert.throws(() => decodePakeWireMessage(badMagic));

  const badVersion = valid.slice();
  badVersion[9] = 2;
  assert.throws(() => decodePakeWireMessage(badVersion));

  const badLength = valid.slice();
  badLength[14] = 31;
  assert.throws(() => decodePakeWireMessage(badLength));

  assert.throws(() => decodePakeWireMessage(new Uint8Array([...valid, 0])));
  assert.throws(() => decodePakeWireMessageBase64(encodePakeWireMessageBase64({
    type: 'accepted',
    transcriptHash: new Uint8Array(31),
  })));
});
