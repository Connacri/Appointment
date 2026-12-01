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
    /** Base64-encoded canonical APPNSV02 membership and PAKE transcript binding. */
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

  startPakeListener(options: {
    localAddress: string;
    /** Zero asks the OS to choose an ephemeral port. */
    port: number;
  }): Promise<{ listenerHandle: string; boundPort: number }>;

  acceptPakeConnection(options: {
    listenerHandle: string;
    expectedRemoteAddress: string;
    timeoutMs?: number;
  }): Promise<{ connectionHandle: string; remoteAddress: string; remotePort: number }>;

  connectPakeConnection(options: {
    remoteAddress: string;
    port: number;
    timeoutMs?: number;
  }): Promise<{ connectionHandle: string }>;

  sendPakeFrame(options: {
    connectionHandle: string;
    /** Base64 APPPAKE1 frame; native code validates its version, type and exact length. */
    frame: string;
  }): Promise<{ sent: boolean }>;

  receivePakeFrame(options: {
    connectionHandle: string;
    timeoutMs?: number;
  }): Promise<{ frame: string }>;

  closePakeConnection(options: { connectionHandle: string }): Promise<{ closed: boolean }>;
  closePakeListener(options: { listenerHandle: string }): Promise<{ closed: boolean }>;

  startNoiseListener(options: {
    localAddress: string;
    /** Zero asks the OS to choose an ephemeral port. */
    port: number;
  }): Promise<{ listenerHandle: string; boundPort: number }>;

  connectNoiseConnection(options: {
    remoteAddress: string;
    port: number;
    handshakeHandle: string;
    timeoutMs?: number;
  }): Promise<{ connectionHandle: string; handshakeHash: string }>;

  acceptNoiseConnection(options: {
    listenerHandle: string;
    handshakeHandle: string;
    timeoutMs?: number;
  }): Promise<{ connectionHandle: string; handshakeHash: string }>;

  sendNoiseMessage(options: {
    connectionHandle: string;
    /** Base64 application message; native transport chunks up to 4 MiB. */
    payload: string;
  }): Promise<{ sent: boolean }>;

  receiveNoiseMessage(options: {
    connectionHandle: string;
  }): Promise<{ payload: string }>;

  getNoiseChannelBinding(options: {
    connectionHandle: string;
  }): Promise<{ binding: string }>;

}

/**
 * Thin Android bridge. PAKE state and session keys remain in the native Rust
 * process; JavaScript receives opaque handles, handshake messages, ciphertext
 * and application payloads only after authenticated Noise decryption. PSKs and
 * transport keys never cross this API. Membership authorization and PMS
 * mutation guards remain separate requirements.
 */
export const PakeCoreBridge = registerPlugin<PakeCorePlugin>('PakeCore');
