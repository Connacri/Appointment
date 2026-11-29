import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeMembershipEvaluationResponse,
  encodeMembershipEvaluationRequest,
  MembershipWasmProtocolError,
} from '../src/services/p2p/membershipWasmCodec';

const requestMagic = [65, 80, 80, 77, 87, 65, 83, 49];
const responseMagic = [65, 80, 80, 77, 87, 82, 79, 49];

function u16(value: number): number[] {
  return [value >>> 8, value & 0xff];
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function minimalSuccessResponse(): Uint8Array {
  return Uint8Array.from([
    ...responseMagic,
    ...u16(1),
    0,
    ...u32(0), // accepted
    ...u32(0), // pending
    ...u32(0), // rejected
    ...u32(0), // disputed
    ...u32(0), // actor forks
    ...u32(0), // administrator forks
    ...u32(0), // registry
    0, // no recovery key
    ...u16(0), // causal frontier
    ...new Array(32).fill(7), // frontier digest
  ]);
}

test('encodes the bounded v1 request with canonical event bytes unchanged', () => {
  const event = Uint8Array.of(0xaa, 0xbb, 0xcc);
  const request = encodeMembershipEvaluationRequest({
    anchor: {
      workspaceId: Uint8Array.of(0x77),
      establishmentId: Uint8Array.of(0x65),
      ownerDeviceId: Uint8Array.of(0x6f),
      ownerPublicKey: new Uint8Array(65).fill(9),
    },
    canonicalEvents: [event],
  });

  const expected = Uint8Array.from([
    ...requestMagic,
    ...u16(1),
    ...u16(1), 0x77,
    ...u16(1), 0x65,
    ...u16(1), 0x6f,
    ...new Array(65).fill(9),
    ...u16(1),
    ...u32(3),
    0xaa, 0xbb, 0xcc,
  ]);
  assert.deepEqual(request, expected);
});

test('rejects invalid anchor keys and oversized membership events before WASM', () => {
  const anchor = {
    workspaceId: Uint8Array.of(1),
    establishmentId: Uint8Array.of(2),
    ownerDeviceId: Uint8Array.of(3),
    ownerPublicKey: new Uint8Array(64),
  };
  assert.throws(
    () => encodeMembershipEvaluationRequest({ anchor, canonicalEvents: [] }),
    /65-byte uncompressed SEC1/,
  );

  assert.throws(
    () => encodeMembershipEvaluationRequest({
      anchor: { ...anchor, ownerPublicKey: new Uint8Array(65) },
      canonicalEvents: [new Uint8Array(32 * 1024 + 1)],
    }),
    /1–32768 bytes/,
  );
});

test('decodes a complete empty success response and copies the frontier digest', () => {
  const response = decodeMembershipEvaluationResponse(minimalSuccessResponse());
  assert.deepEqual(response.acceptedEventIds, []);
  assert.deepEqual(response.pendingEvents, []);
  assert.deepEqual(response.rejectedEvents, []);
  assert.deepEqual(response.disputedEvents, []);
  assert.deepEqual(response.actorChainForks, []);
  assert.deepEqual(response.administratorForks, []);
  assert.deepEqual(response.registry, []);
  assert.deepEqual(response.causalFrontier, []);
  assert.deepEqual(response.frontierDigest, new Uint8Array(32).fill(7));
});

test('fails closed on ABI errors, truncation, trailing bytes and unknown status', () => {
  const abiError = Uint8Array.from([
    ...responseMagic,
    ...u16(1),
    1,
    ...u16(2),
    ...u16(0),
  ]);
  assert.throws(
    () => decodeMembershipEvaluationResponse(abiError),
    (error: unknown) => error instanceof MembershipWasmProtocolError && error.code === 2,
  );

  assert.throws(
    () => decodeMembershipEvaluationResponse(minimalSuccessResponse().slice(0, -1)),
    /Truncated/,
  );

  const trailing = new Uint8Array([...minimalSuccessResponse(), 0]);
  assert.throws(() => decodeMembershipEvaluationResponse(trailing), /Trailing bytes/);

  const unknownStatus = minimalSuccessResponse();
  unknownStatus[10] = 9;
  assert.throws(() => decodeMembershipEvaluationResponse(unknownStatus), /Unknown.*status/);
});
