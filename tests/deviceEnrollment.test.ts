import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createEnrollmentInvite,
  EnrollmentInviteGuard,
  ENROLLMENT_INVITE_TTL_MS,
  ENROLLMENT_MAX_FAILED_ATTEMPTS,
  ENROLLMENT_PIN_LENGTH,
  generateEnrollmentPin,
} from '../src/services/p2p/deviceEnrollment';

function deterministicCrypto(values: number[]) {
  let offset = 0;
  return {
    getRandomValues<T extends ArrayBufferView>(array: T): T {
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = values[offset % values.length];
        offset += 1;
      }
      return array;
    },
  } as Pick<Crypto, 'getRandomValues'>;
}

test('PIN generation produces exactly ten decimal digits, including leading zeroes', () => {
  const pin = generateEnrollmentPin(deterministicCrypto([0]));
  assert.equal(pin, '0000000000');
  assert.match(pin, /^\d{10}$/);
});

test('PIN generation rejects the modulo-biased byte range', () => {
  const pin = generateEnrollmentPin(deterministicCrypto([255, 249]));
  assert.equal(pin, '9999999999');
});

test('invite is scoped to a five-minute in-memory window', () => {
  const invite = createEnrollmentInvite(1_000, deterministicCrypto([7]));
  assert.equal(invite.pin.length, ENROLLMENT_PIN_LENGTH);
  assert.match(invite.pin, /^\d{10}$/);
  assert.equal(invite.expiresAt, 1_000 + ENROLLMENT_INVITE_TTL_MS);
  assert.equal(invite.inviteId.length, 32);
});

test('invite guard locks after five failed PAKE proofs', () => {
  const guard = new EnrollmentInviteGuard({ expiresAt: 10_000 });
  for (let attempt = 0; attempt < ENROLLMENT_MAX_FAILED_ATTEMPTS; attempt += 1) {
    assert.equal(guard.recordFailedAttempt(1_000), ENROLLMENT_MAX_FAILED_ATTEMPTS - attempt - 1);
  }
  assert.equal(guard.status(1_000), 'locked');
  assert.throws(() => guard.assertActive(1_000), /locked/);
});

test('invite expires at the exact expiry boundary', () => {
  const guard = new EnrollmentInviteGuard({ expiresAt: 5_000 });
  assert.equal(guard.status(4_999), 'active');
  assert.equal(guard.status(5_000), 'expired');
  assert.throws(() => guard.complete(5_000), /expired/);
});

test('successful PAKE and inviter approval consume an invite exactly once', () => {
  const guard = new EnrollmentInviteGuard({ expiresAt: 5_000 });
  guard.complete(4_999);
  assert.equal(guard.status(4_999), 'consumed');
  assert.throws(() => guard.complete(4_999), /consumed/);
});

test('restart/manual cancellation invalidates an outstanding invite', () => {
  const guard = new EnrollmentInviteGuard({ expiresAt: 5_000 });
  guard.invalidate();
  assert.equal(guard.status(1_000), 'consumed');
  assert.throws(() => guard.assertActive(1_000), /consumed/);
});
