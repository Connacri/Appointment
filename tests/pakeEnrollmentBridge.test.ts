import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertPakeTranscriptHashMatches,
  createBoundPakeInvite,
  finishBoundPakeJoin,
  finishBoundPakeVerifier,
  startBoundPakeJoin,
  shouldInvalidatePakeInvite,
} from '../src/services/p2p/pakeEnrollmentBridge';
import { encodeEnrollmentBinding } from '../src/services/p2p/pakeEnrollmentCodec';

const encoder = new TextEncoder();
const binding = {
  workspaceId: 'workspace-1',
  establishmentId: 'hotel-1',
  membershipFrontierDigest: new Uint8Array(32).fill(7),
};

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function contextWire(prover: string, verifier: string, bindingContext: Uint8Array): Uint8Array {
  const proverBytes = encoder.encode(prover);
  const verifierBytes = encoder.encode(verifier);
  const wire = new Uint8Array(
    8 + 2 + 16 + 16 + 2 + proverBytes.length + 2 + verifierBytes.length + 4 + bindingContext.length,
  );
  let cursor = 0;
  wire.set(encoder.encode('APPEPAKE'), cursor); cursor += 8;
  wire[cursor++] = 0; wire[cursor++] = 1;
  wire.set(new Uint8Array(16).fill(1), cursor); cursor += 16;
  wire.set(new Uint8Array(16).fill(2), cursor); cursor += 16;
  wire[cursor++] = proverBytes.length >>> 8; wire[cursor++] = proverBytes.length;
  wire.set(proverBytes, cursor); cursor += proverBytes.length;
  wire[cursor++] = verifierBytes.length >>> 8; wire[cursor++] = verifierBytes.length;
  wire.set(verifierBytes, cursor); cursor += verifierBytes.length;
  const length = bindingContext.length;
  wire[cursor++] = length >>> 24; wire[cursor++] = length >>> 16;
  wire[cursor++] = length >>> 8; wire[cursor++] = length;
  wire.set(bindingContext, cursor);
  return wire;
}

function fakeRuntime() {
  let startJoinCalls = 0;
  const transcriptHash = new Uint8Array(32).fill(9);
  const runtime = {
    createInvite: async (options: {
      pin: string; proverDeviceId: string; verifierDeviceId: string; bindingContext: string;
    }) => {
      const binary = atob(options.bindingContext);
      const bytes = Uint8Array.from(binary, (value) => value.charCodeAt(0));
      return {
        inviteHandle: 'invite-handle',
        contextWire: base64(contextWire(options.proverDeviceId, options.verifierDeviceId, bytes)),
      };
    },
    startJoin: async (options: {
      pin: string; contextWire: string; joiningDeviceId: string;
      inviterDeviceId: string; bindingContext: string;
    }) => {
      startJoinCalls += 1;
      assert.equal(options.joiningDeviceId, 'joiner-1');
      assert.equal(options.inviterDeviceId, 'inviter-1');
      assert.equal(options.bindingContext, base64(encodeEnrollmentBinding(binding)));
      return { joinerHandle: 'joiner-handle', shareP: base64(new Uint8Array(65).fill(3)) };
    },
    startVerifier: async () => ({
      verifierHandle: 'verifier-handle',
      shareV: base64(new Uint8Array(65).fill(4)),
      confirmV: base64(new Uint8Array(32).fill(5)),
    }),
    finishJoin: async () => ({
      sessionKeyHandle: 'joiner-key',
      confirmP: base64(new Uint8Array(32).fill(6)),
      transcriptHash: base64(transcriptHash),
    }),
    finishVerifier: async () => ({
      sessionKeyHandle: 'inviter-key',
      transcriptHash: base64(transcriptHash),
    }),
    cancelInvite: async () => {},
    releaseHandle: async () => {},
  };
  return { runtime, transcriptHash, getStartJoinCalls: () => startJoinCalls };
}

test('bound invite and join validate the same APPBIND1 scope before PAKE starts', async () => {
  const fake = fakeRuntime();
  const invite = await createBoundPakeInvite({
    pin: '0123456789',
    joiningDeviceId: 'joiner-1',
    inviterDeviceId: 'inviter-1',
    binding,
  }, fake.runtime);
  const join = await startBoundPakeJoin({
    pin: '0123456789',
    contextWireBase64: invite.contextWireBase64,
    joiningDeviceId: 'joiner-1',
    inviterDeviceId: 'inviter-1',
    binding,
  }, fake.runtime);
  assert.equal(invite.inviteHandle, 'invite-handle');
  assert.equal(join.joinerHandle, 'joiner-handle');
  assert.equal(fake.getStartJoinCalls(), 1);
});

test('join rejects a different frontier before invoking the native PAKE runtime', async () => {
  const fake = fakeRuntime();
  const invite = await createBoundPakeInvite({
    pin: '0123456789',
    joiningDeviceId: 'joiner-1',
    inviterDeviceId: 'inviter-1',
    binding,
  }, fake.runtime);
  await assert.rejects(startBoundPakeJoin({
    pin: '0123456789',
    contextWireBase64: invite.contextWireBase64,
    joiningDeviceId: 'joiner-1',
    inviterDeviceId: 'inviter-1',
    binding: { ...binding, membershipFrontierDigest: new Uint8Array(32).fill(8) },
  }, fake.runtime), /different device/i);
  assert.equal(fake.getStartJoinCalls(), 0);
});

test('joiner and inviter receive the same 32-byte transcript hash for signed admission', async () => {
  const fake = fakeRuntime();
  const joiner = await finishBoundPakeJoin({
    joinerHandle: 'joiner-handle',
    shareVBase64: base64(new Uint8Array(65).fill(4)),
    confirmVBase64: base64(new Uint8Array(32).fill(5)),
  }, fake.runtime);
  const inviter = await finishBoundPakeVerifier({
    verifierHandle: 'verifier-handle',
    confirmPBase64: base64(new Uint8Array(32).fill(6)),
  }, fake.runtime);
  assert.deepEqual(joiner.transcriptHash, fake.transcriptHash);
  assert.deepEqual(inviter.transcriptHash, fake.transcriptHash);
  assert.equal(joiner.sessionKeyHandle, 'joiner-key');
  assert.equal(inviter.sessionKeyHandle, 'inviter-key');
  assert.equal(joiner.confirmPBase64, base64(new Uint8Array(32).fill(6)));
  assertPakeTranscriptHashMatches(joiner.transcriptHash, inviter.transcriptHash);
  assert.throws(
    () => assertPakeTranscriptHashMatches(joiner.transcriptHash, new Uint8Array(32).fill(10)),
    /different PAKE transcript/i,
  );
});

test('malformed native transcript output releases the opaque session handle', async () => {
  const fake = fakeRuntime();
  let releasedHandle = '';
  const runtime = {
    ...fake.runtime,
    finishJoin: async () => ({
      sessionKeyHandle: 'malformed-key-handle',
      confirmP: base64(new Uint8Array(32).fill(6)),
      transcriptHash: base64(new Uint8Array(31).fill(9)),
    }),
    releaseHandle: async ({ handle }: { handle: string }) => {
      releasedHandle = handle;
    },
  };
  await assert.rejects(finishBoundPakeJoin({
    joinerHandle: 'joiner-handle',
    shareVBase64: base64(new Uint8Array(65).fill(4)),
    confirmVBase64: base64(new Uint8Array(32).fill(5)),
  }, runtime), /32 bytes/i);
  assert.equal(releasedHandle, 'malformed-key-handle');
});

test('PAKE transcript hash comparison rejects invalid hash widths', () => {
  assert.throws(
    () => assertPakeTranscriptHashMatches(new Uint8Array(31), new Uint8Array(32)),
    /exactly 32 bytes/i,
  );
  assert.equal(encodeEnrollmentBinding(binding).length, 8 + 2 + 11 + 2 + 7 + 32);
});

test('failed TCP admission preserves an invite while native retries remain', () => {
  assert.equal(shouldInvalidatePakeInvite({ remainingAttempts: 4, remainingMs: 299_000 }), false);
  assert.equal(shouldInvalidatePakeInvite({ remainingAttempts: 1, remainingMs: 1 }), false);
  assert.equal(shouldInvalidatePakeInvite({ remainingAttempts: 0, remainingMs: 10_000 }), true);
  assert.equal(shouldInvalidatePakeInvite({ remainingAttempts: 4, remainingMs: 0 }), true);
  assert.equal(shouldInvalidatePakeInvite(null), true);
  assert.equal(shouldInvalidatePakeInvite({ remainingAttempts: 6, remainingMs: 10_000 }), true);
});
