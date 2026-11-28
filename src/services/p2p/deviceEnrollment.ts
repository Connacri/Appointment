/**
 * Ephemeral admission-invite primitives.
 *
 * This module generates and bounds an invite; it does NOT authenticate a PIN.
 * A reviewed PAKE adapter must prove PIN knowledge before complete() is called.
 * Never persist the returned PIN or send it in LAN discovery announcements.
 */

export const ENROLLMENT_PIN_LENGTH = 10;
export const ENROLLMENT_INVITE_TTL_MS = 5 * 60 * 1000;
export const ENROLLMENT_MAX_FAILED_ATTEMPTS = 5;

export interface EnrollmentInvite {
  inviteId: string;
  /** Display once to the already-authorized inviter; do not persist or log. */
  pin: string;
  createdAt: number;
  expiresAt: number;
}

export type EnrollmentInviteStatus = 'active' | 'consumed' | 'expired' | 'locked';

function secureRandomBytes(length: number, cryptoApi: Pick<Crypto, 'getRandomValues'>): Uint8Array {
  const bytes = new Uint8Array(length);
  cryptoApi.getRandomValues(bytes);
  return bytes;
}

/**
 * Rejection sampling avoids the modulo bias introduced by byte % 10 for
 * values 250..255. The default source is the platform CSPRNG (Web Crypto).
 */
export function generateEnrollmentPin(
  cryptoApi: Pick<Crypto, 'getRandomValues'> = globalThis.crypto,
): string {
  if (!cryptoApi?.getRandomValues) {
    throw new Error('A cryptographically secure random source is required for device enrollment.');
  }

  let pin = '';
  while (pin.length < ENROLLMENT_PIN_LENGTH) {
    const batch = secureRandomBytes(32, cryptoApi);
    for (const value of batch) {
      if (value >= 250) continue;
      pin += String(value % 10);
      if (pin.length === ENROLLMENT_PIN_LENGTH) break;
    }
  }
  return pin;
}

export function createEnrollmentInvite(
  now = Date.now(),
  cryptoApi: Pick<Crypto, 'getRandomValues'> = globalThis.crypto,
): EnrollmentInvite {
  if (!cryptoApi?.getRandomValues) {
    throw new Error('A cryptographically secure random source is required for device enrollment.');
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error('Enrollment invite timestamp must be a non-negative safe integer.');
  }
  const inviteId = Array.from(secureRandomBytes(16, cryptoApi), (value) =>
    value.toString(16).padStart(2, '0'),
  ).join('');

  return {
    inviteId,
    pin: generateEnrollmentPin(cryptoApi),
    createdAt: now,
    expiresAt: now + ENROLLMENT_INVITE_TTL_MS,
  };
}

/**
 * In-memory attempt budget for one invite. PAKE verification and inviter
 * confirmation must succeed before the caller invokes complete().
 * Restarting the inviter invalidates all outstanding invites by design.
 */
export class EnrollmentInviteGuard {
  private attemptsRemaining = ENROLLMENT_MAX_FAILED_ATTEMPTS;
  private completed = false;
  private invalidated = false;

  constructor(private readonly invite: Pick<EnrollmentInvite, 'expiresAt'>) {}

  status(now = Date.now()): EnrollmentInviteStatus {
    if (this.completed || this.invalidated) return 'consumed';
    if (now >= this.invite.expiresAt) return 'expired';
    if (this.attemptsRemaining <= 0) return 'locked';
    return 'active';
  }

  assertActive(now = Date.now()): void {
    const current = this.status(now);
    if (current !== 'active') {
      throw new Error(`Enrollment invite is ${current}.`);
    }
  }

  recordFailedAttempt(now = Date.now()): number {
    this.assertActive(now);
    this.attemptsRemaining -= 1;
    return this.attemptsRemaining;
  }

  complete(now = Date.now()): void {
    this.assertActive(now);
    this.completed = true;
  }

  invalidate(): void {
    this.invalidated = true;
  }

  get remainingAttempts(): number {
    return this.attemptsRemaining;
  }
}
