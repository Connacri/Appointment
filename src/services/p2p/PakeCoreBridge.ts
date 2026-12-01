import { registerPlugin } from '@capacitor/core';

export interface PakeCorePlugin {
  createInvite(options: {
    pin: string;
    proverDeviceId: string;
    verifierDeviceId: string;
    /** Base64-encoded APPBIND1 scope + current membership-frontier digest. */
    bindingContext: string;
  }): Promise<{ inviteHandle: string; contextWire: string }>;

  startJoin(options: {
    pin: string;
    contextWire: string;
    joiningDeviceId: string;
    inviterDeviceId: string;
    /** Base64-encoded APPBIND1 scope + current membership-frontier digest. */
    bindingContext: string;
  }): Promise<{ joinerHandle: string; shareP: string }>;

  startVerifier(options: {
    inviteHandle: string;
    shareP: string;
  }): Promise<{ verifierHandle: string; shareV: string; confirmV: string }>;

  finishJoin(options: {
    joinerHandle: string;
    shareV: string;
    confirmV: string;
  }): Promise<{ sessionKeyHandle: string; confirmP: string; transcriptHash: string }>;

  finishVerifier(options: {
    verifierHandle: string;
    confirmP: string;
  }): Promise<{ sessionKeyHandle: string; transcriptHash: string }>;

  getInviteStatus(options: {
    inviteHandle: string;
  }): Promise<{ remainingAttempts: number; remainingMs: number }>;

  cancelInvite(options: { inviteHandle: string }): Promise<void>;
  releaseHandle(options: { handle: string }): Promise<void>;
  startNoiseHandshake(options: {
    sessionKeyHandle: string;
    role: 'initiator' | 'responder';
    /** Base64-encoded canonical APPNSV01 membership and PAKE transcript binding. */
    binding: string;
  }): Promise<{ noiseHandshakeHandle: string }>;

  writeNoiseHandshake(options: {
    handshakeHandle: string;
  }): Promise<{ message: string }>;

  readNoiseHandshake(options: {
    handshakeHandle: string;
    message: string;
  }): Promise<{ handshakeFinished: boolean }>;

  finishNoiseHandshake(options: {
    handshakeHandle: string;
  }): Promise<{ noiseTransportHandle: string; handshakeHash: string }>;

  encryptNoiseFrame(options: {
    transportHandle: string;
    plaintext: string;
  }): Promise<{ ciphertext: string }>;

  decryptNoiseFrame(options: {
    transportHandle: string;
    ciphertext: string;
  }): Promise<{ plaintext: string }>;

  writeNoisePeerConfirmation(options: {
    transportHandle: string;
  }): Promise<{ ciphertext: string }>;

  readNoisePeerConfirmation(options: {
    transportHandle: string;
    ciphertext: string;
  }): Promise<{ peerConfirmed: boolean }>;

}

/**
 * Thin Android bridge. PAKE state and session keys remain in the native Rust
 * process; only public protocol messages and opaque handles cross this API.
 * This bridge does not authorize membership or enable PMS mutations.
 */
export const PakeCoreBridge = registerPlugin<PakeCorePlugin>('PakeCore');
