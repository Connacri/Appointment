import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeMembershipEvaluationResponse,
  decodeMembershipEventMetadataResponse,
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


function u64(value: bigint): number[] {
  const bytes = new Array<number>(8);
  for (let index = 7; index >= 0; index -= 1) {
    bytes[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return bytes;
}

function bytes16(value: number[]): number[] {
  return [...u16(value.length), ...value];
}

function completeSuccessResponse(): Uint8Array {
  const id1 = new Array(32).fill(1);
  const id2 = new Array(32).fill(2);
  const id3 = new Array(32).fill(3);
  const device = [0x64];
  const publicKey = new Array(65).fill(8);
  return Uint8Array.from([
    ...responseMagic, ...u16(1), 0,
    ...u32(1), ...id1, // accepted
    ...u32(1), ...id2, 1, ...u16(1), ...id3, ...bytes16(device), ...u64(7n), // pending
    ...u32(1), ...id3, 4, 12, // rejected
    ...u32(1), ...id1, ...bytes16([0x74]), ...u16(1), ...id2, // disputed
    ...u32(1), ...bytes16(device), ...u64(9n), ...u16(1), ...id3, // actor fork
    ...u32(1), ...u16(1), ...id1, ...u16(1), ...bytes16(device), ...u64(5n), // admin fork + ancestor
    ...u32(1), ...bytes16(device), ...publicKey, 2, ...u64(0x1234n), 1, ...id2, 1, ...id3, // registry
    1, ...publicKey, // recovery key
    ...u16(1), ...bytes16(device), ...u64(10n), // causal frontier
    ...new Array(32).fill(4), // frontier digest
  ]);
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

test('decodes every nested v1 membership projection in the documented wire order', () => {
  const response = decodeMembershipEvaluationResponse(completeSuccessResponse());
  assert.equal(response.acceptedEventIds.length, 1);
  assert.deepEqual(response.acceptedEventIds[0], new Uint8Array(32).fill(1));
  assert.equal(response.pendingEvents[0].reason, 1);
  assert.equal(response.pendingEvents[0].missingDependencies[0].sequence, 7n);
  assert.deepEqual(response.pendingEvents[0].missingDependencies[0].deviceId, Uint8Array.of(0x64));
  assert.equal(response.rejectedEvents[0].reason, 4);
  assert.equal(response.rejectedEvents[0].detail, 12);
  assert.deepEqual(response.disputedEvents[0].targetDeviceId, Uint8Array.of(0x74));
  assert.equal(response.actorChainForks[0].sequence, 9n);
  assert.equal(response.administratorForks[0].commonAncestorFrontier[0].sequence, 5n);
  assert.equal(response.registry[0].role, 2);
  assert.equal(response.registry[0].capabilities, 0x1234n);
  assert.equal(response.registry[0].status, 1);
  assert.deepEqual(response.registry[0].revocationEventId, new Uint8Array(32).fill(3));
  assert.deepEqual(response.recoveryPublicKey, new Uint8Array(65).fill(8));
  assert.equal(response.causalFrontier[0].sequence, 10n);
  assert.deepEqual(response.frontierDigest, new Uint8Array(32).fill(4));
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

test('decodes Rust-inspected canonical event metadata without treating it as authorization', () => {
  const response = Uint8Array.from([
    ...responseMagic,
    ...u16(1),
    0,
    ...new Array(32).fill(0x11),
    2, // AdmitDevice
    ...bytes16([0x77]), // workspace
    ...bytes16([0x65]), // establishment
    ...bytes16([0x64]), // actor device
    ...u64(42n),
    1,
    ...new Array(32).fill(0x22), // previous actor event
  ]);
  const metadata = decodeMembershipEventMetadataResponse(response);
  assert.deepEqual(metadata.eventId, new Uint8Array(32).fill(0x11));
  assert.equal(metadata.kind, 2);
  assert.deepEqual(metadata.workspaceId, Uint8Array.of(0x77));
  assert.deepEqual(metadata.establishmentId, Uint8Array.of(0x65));
  assert.deepEqual(metadata.actorDeviceId, Uint8Array.of(0x64));
  assert.equal(metadata.actorSequence, 42n);
  assert.deepEqual(metadata.previousActorEventId, new Uint8Array(32).fill(0x22));
});

test('metadata decoder fails closed on invalid event kinds, presence flags and ABI errors', () => {
  const invalidKind = Uint8Array.from([
    ...responseMagic, ...u16(1), 0,
    ...new Array(32).fill(1), 0,
    ...bytes16([1]), ...bytes16([2]), ...bytes16([3]),
    ...u64(1n), 0,
  ]);
  assert.throws(
    () => decodeMembershipEventMetadataResponse(invalidKind),
    /Unknown membership event kind/,
  );

  const invalidFlag = Uint8Array.from([
    ...responseMagic, ...u16(1), 0,
    ...new Array(32).fill(1), 1,
    ...bytes16([1]), ...bytes16([2]), ...bytes16([3]),
    ...u64(1n), 2,
  ]);
  assert.throws(
    () => decodeMembershipEventMetadataResponse(invalidFlag),
    /Invalid previous-event presence flag/,
  );

  const error = Uint8Array.from([
    ...responseMagic, ...u16(1), 1, ...u16(5), ...u16(15),
  ]);
  assert.throws(
    () => decodeMembershipEventMetadataResponse(error),
    (value: unknown) => value instanceof MembershipWasmProtocolError && value.code === 5,
  );
});
