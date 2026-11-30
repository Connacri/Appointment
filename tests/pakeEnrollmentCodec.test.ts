import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertPakeContextMatches,
  decodeEnrollmentBinding,
  decodePakeContextWire,
  encodeEnrollmentBinding,
} from '../src/services/p2p/pakeEnrollmentCodec';

const encoder = new TextEncoder();
const binding = {
  workspaceId: 'workspace-1',
  establishmentId: 'hotel-1',
  membershipFrontierDigest: new Uint8Array(32).fill(7),
};

function pakeContextWire(
  joiningDeviceId = 'joiner-1',
  inviterDeviceId = 'inviter-1',
  bindingContext = encodeEnrollmentBinding(binding),
): Uint8Array {
  const joiner = encoder.encode(joiningDeviceId);
  const inviter = encoder.encode(inviterDeviceId);
  const output = new Uint8Array(
    8 + 2 + 16 + 16 + 2 + joiner.length + 2 + inviter.length + 4 + bindingContext.length,
  );
  let cursor = 0;
  output.set(encoder.encode('APPEPAKE'), cursor); cursor += 8;
  output[cursor++] = 0; output[cursor++] = 1;
  output.set(new Uint8Array(16).fill(1), cursor); cursor += 16;
  output.set(new Uint8Array(16).fill(2), cursor); cursor += 16;
  output[cursor++] = joiner.length >>> 8; output[cursor++] = joiner.length;
  output.set(joiner, cursor); cursor += joiner.length;
  output[cursor++] = inviter.length >>> 8; output[cursor++] = inviter.length;
  output.set(inviter, cursor); cursor += inviter.length;
  const length = bindingContext.length;
  output[cursor++] = length >>> 24; output[cursor++] = length >>> 16;
  output[cursor++] = length >>> 8; output[cursor++] = length;
  output.set(bindingContext, cursor);
  return output;
}

test('APPBIND1 matches the Windows workspace/establishment/frontier wire vector', () => {
  const encoded = encodeEnrollmentBinding(binding);
  const expected = new Uint8Array([
    ...encoder.encode('APPBIND1'),
    0, 11, ...encoder.encode('workspace-1'),
    0, 7, ...encoder.encode('hotel-1'),
    ...new Uint8Array(32).fill(7),
  ]);
  assert.deepEqual(encoded, expected);
  assert.deepEqual(decodeEnrollmentBinding(encoded), binding);
});

test('APPBIND1 rejects invalid digest length and non-canonical trailing data', () => {
  assert.throws(() => encodeEnrollmentBinding({
    ...binding, membershipFrontierDigest: new Uint8Array(31),
  }), /32-byte/i);
  const encoded = encodeEnrollmentBinding(binding);
  assert.throws(() => decodeEnrollmentBinding(Uint8Array.from([...encoded, 0])), /trailing/i);
});

test('APPEPAKE v1 decoder exposes IDs and exact canonical binding', () => {
  const wire = pakeContextWire();
  const decoded = decodePakeContextWire(wire);
  assert.equal(decoded.joiningDeviceId, 'joiner-1');
  assert.equal(decoded.inviterDeviceId, 'inviter-1');
  assert.deepEqual(decodeEnrollmentBinding(decoded.bindingContext), binding);
  assert.equal(assertPakeContextMatches(wire, {
    joiningDeviceId: 'joiner-1', inviterDeviceId: 'inviter-1', binding,
  }).inviterDeviceId, 'inviter-1');
});

test('APPEPAKE rejects wrong scope, identity, version, zero salt and trailing bytes', () => {
  const wire = pakeContextWire();
  assert.throws(() => assertPakeContextMatches(wire, {
    joiningDeviceId: 'other-joiner', inviterDeviceId: 'inviter-1', binding,
  }), /different device/i);
  const wrongFrontier = { ...binding, membershipFrontierDigest: new Uint8Array(32).fill(8) };
  assert.throws(() => assertPakeContextMatches(wire, {
    joiningDeviceId: 'joiner-1', inviterDeviceId: 'inviter-1', binding: wrongFrontier,
  }), /different device/i);

  const sameDevice = pakeContextWire('same-device', 'same-device');
  assert.throws(() => decodePakeContextWire(sameDevice), /distinct/i);
  const wrongVersion = wire.slice(); wrongVersion[9] = 2;
  assert.throws(() => decodePakeContextWire(wrongVersion), /version/i);
  const zeroSalt = wire.slice(); zeroSalt.fill(0, 26, 42);
  assert.throws(() => decodePakeContextWire(zeroSalt), /salt/i);
  assert.throws(() => decodePakeContextWire(Uint8Array.from([...wire, 0])), /trailing/i);
});
