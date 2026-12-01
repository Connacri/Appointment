import { PakeCoreBridge } from './PakeCoreBridge';
import { startNativeLanDiscovery, stopNativeLanDiscovery } from './LanDiscoveryBridge';
import {
  encodeNoiseSessionBinding,
  type NoiseSessionBinding,
} from './noiseTransportCodec';
import {
  assertPakeTranscriptHashMatches,
  finishBoundPakeJoin,
  finishBoundPakeVerifier,
  startBoundPakeJoin,
  startBoundPakeVerifier,
  shouldInvalidatePakeInvite,
  type BoundPakeInvite,
  type ConfirmedPakeSession,
} from './pakeEnrollmentBridge';
import {
  decodePakeWireMessage,
  encodePakeWireMessage,
  type PakeWireMessage,
} from './pakeTcpWireCodec';
import { assertPakeContextMatches, type EnrollmentBinding } from './pakeEnrollmentCodec';

const MAX_TIMEOUT_MS = 30_000;

function validateTimeout(timeoutMs: number): void {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error('PAKE TCP timeout must be between 1 and 30000 ms.');
  }
}

function decodeBase64(value: string): Uint8Array {
  if (!value || value.length > 7000) throw new Error('PAKE public frame is too large.');
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  let canonical = '';
  for (const byte of bytes) canonical += String.fromCharCode(byte);
  if (btoa(canonical) !== value) throw new Error('PAKE public frame is not canonical Base64.');
  return bytes;
}

function encodeBase64(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function sendMessage(connectionHandle: string, message: PakeWireMessage): Promise<void> {
  const frame = encodePakeWireMessage(message);
  await PakeCoreBridge.sendPakeFrame({
    connectionHandle,
    frame: encodeBase64(frame),
  });
}

async function receiveMessage(connectionHandle: string, timeoutMs: number): Promise<PakeWireMessage> {
  const result = await PakeCoreBridge.receivePakeFrame({ connectionHandle, timeoutMs });
  return decodePakeWireMessage(decodeBase64(result.frame));
}

export interface P2pLanTransportListeners {
  pakeListenerHandle: string;
  noiseListenerHandle: string;
  pakePort: number;
  noisePort: number;
}

/** Start both native listeners before advertising their ports over multicast discovery. */
export async function startP2pLanTransport(
  localAddress: string,
  nodeId: string,
): Promise<P2pLanTransportListeners> {
  let pakeListenerHandle: string | undefined;
  let noiseListenerHandle: string | undefined;
  let discoveryStarted = false;
  try {
    const pake = await startPakeTcpListener(localAddress, 0);
    pakeListenerHandle = pake.listenerHandle;
    const noise = await PakeCoreBridge.startNoiseListener({ localAddress, port: 0 });
    noiseListenerHandle = noise.listenerHandle;
    if (pake.boundPort === noise.boundPort) {
      throw new Error('PAKE and Noise listeners unexpectedly received the same TCP port.');
    }
    await startNativeLanDiscovery(nodeId, {
      pakePort: pake.boundPort,
      noisePort: noise.boundPort,
    });
    discoveryStarted = true;
    return {
      pakeListenerHandle,
      noiseListenerHandle,
      pakePort: pake.boundPort,
      noisePort: noise.boundPort,
    };
  } catch (error) {
    if (discoveryStarted) await stopNativeLanDiscovery().catch(() => undefined);
    if (pakeListenerHandle) {
      await closePakeTcpListener(pakeListenerHandle).catch(() => undefined);
    }
    if (noiseListenerHandle) {
      await PakeCoreBridge.releaseHandle({ handle: noiseListenerHandle }).catch(() => undefined);
    }
    throw error;
  }
}

export async function stopP2pLanTransport(
  listeners: P2pLanTransportListeners,
): Promise<void> {
  await stopNativeLanDiscovery().catch(() => undefined);
  await Promise.all([
    closePakeTcpListener(listeners.pakeListenerHandle),
    PakeCoreBridge.releaseHandle({ handle: listeners.noiseListenerHandle }),
  ]);
}

export type PakeNoiseBindingTemplate = Omit<
  NoiseSessionBinding,
  'sessionId' | 'pakeTranscriptHash'
>;

export function createPakeBoundNoiseBinding(
  template: PakeNoiseBindingTemplate,
  session: ConfirmedPakeSession,
): NoiseSessionBinding {
  if (session.transcriptHash.length !== 32) {
    throw new Error('Confirmed PAKE transcript hash must contain exactly 32 bytes.');
  }
  const sessionId = Array.from(
    session.transcriptHash,
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  const binding: NoiseSessionBinding = {
    ...template,
    sessionId,
    pakeTranscriptHash: session.transcriptHash.slice(),
  };
  encodeNoiseSessionBinding(binding);
  return binding;
}

export type PakeNoiseConnectionEndpoint =
  | { role: 'initiator'; remoteAddress: string; noisePort: number }
  | { role: 'responder'; noiseListenerHandle: string };

/** Consume the opaque PAKE session key into the native Noise TCP handshake. */
export async function establishPakeBoundNoiseConnection(
  sessionKeyHandle: string,
  binding: NoiseSessionBinding,
  endpoint: PakeNoiseConnectionEndpoint,
  timeoutMs = 5000,
): Promise<{ connectionHandle: string; handshakeHash: string }> {
  validateTimeout(timeoutMs);
  if (!sessionKeyHandle.trim()) throw new Error('Opaque PAKE session-key handle is required.');
  if (endpoint.role === 'initiator') {
    if (!endpoint.remoteAddress.trim() || !Number.isSafeInteger(endpoint.noisePort)
      || endpoint.noisePort < 1 || endpoint.noisePort > 65535) {
      throw new Error('Noise initiator requires the discovered peer IPv4 address and valid port.');
    }
  } else if (!endpoint.noiseListenerHandle.trim()) {
    throw new Error('Noise responder requires an active native listener handle.');
  }
  const bindingBase64 = encodeBase64(encodeNoiseSessionBinding(binding));
  let handshakeHandle: string | undefined;
  try {
    const handshake = await PakeCoreBridge.startNoiseHandshake({
      sessionKeyHandle,
      role: endpoint.role,
      binding: bindingBase64,
    });
    handshakeHandle = handshake.noiseHandshakeHandle;
    const connection = endpoint.role === 'initiator'
      ? await PakeCoreBridge.connectNoiseConnection({
        remoteAddress: endpoint.remoteAddress,
        port: endpoint.noisePort,
        handshakeHandle,
        timeoutMs,
      })
      : await PakeCoreBridge.acceptNoiseConnection({
        listenerHandle: endpoint.noiseListenerHandle,
        handshakeHandle,
        timeoutMs,
      });
    handshakeHandle = undefined;
    return connection;
  } catch (error) {
    if (handshakeHandle) {
      await PakeCoreBridge.releaseHandle({ handle: handshakeHandle }).catch(() => undefined);
    } else {
      await PakeCoreBridge.releaseHandle({ handle: sessionKeyHandle }).catch(() => undefined);
    }
    throw error;
  }
}

export interface PakeTcpInviteOptions {
  invite: BoundPakeInvite;
  joiningDeviceId: string;
  inviterDeviceId: string;
  binding: EnrollmentBinding;
  expectedRemoteAddress: string;
  timeoutMs?: number;
}

export interface PakeTcpJoinOptions {
  pin: string;
  joiningDeviceId: string;
  inviterDeviceId: string;
  binding: EnrollmentBinding;
  remoteAddress: string;
  port: number;
  timeoutMs?: number;
}

export interface PakeTcpSessionResult extends ConfirmedPakeSession {
  remoteAddress: string;
}

/** Bind the PAKE transport to one explicit IPv4 LAN interface. */
export async function startPakeTcpListener(
  localAddress: string,
  port = 0,
): Promise<{ listenerHandle: string; boundPort: number }> {
  if (!localAddress.trim() || !Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error('PAKE TCP listener requires an explicit LAN IPv4 address and valid port.');
  }
  return PakeCoreBridge.startPakeListener({ localAddress, port });
}

export async function closePakeTcpListener(listenerHandle: string): Promise<void> {
  await PakeCoreBridge.closePakeListener({ listenerHandle });
}

/** Inviter-side PAKE transport. Membership admission remains a separate signed operation. */
export async function acceptPakeTcpInvitation(
  listenerHandle: string,
  options: PakeTcpInviteOptions,
): Promise<PakeTcpSessionResult> {
  const timeoutMs = options.timeoutMs ?? 5000;
  validateTimeout(timeoutMs);
  let connectionHandle: string | undefined;
  let verifierHandle: string | undefined;
  let sessionKeyHandle: string | undefined;
  let inviteConsumed = false;
  try {
    assertPakeContextMatches(decodeBase64(options.invite.contextWireBase64), {
      joiningDeviceId: options.joiningDeviceId,
      inviterDeviceId: options.inviterDeviceId,
      binding: options.binding,
    });
    const accepted = await PakeCoreBridge.acceptPakeConnection({
      listenerHandle,
      expectedRemoteAddress: options.expectedRemoteAddress,
      timeoutMs,
    });
    connectionHandle = accepted.connectionHandle;

    const contextWire = decodeBase64(options.invite.contextWireBase64);
    await sendMessage(connectionHandle, { type: 'inviteContext', contextWire });

    const joinerShare = await receiveMessage(connectionHandle, timeoutMs);
    if (joinerShare.type !== 'joinerShare') {
      throw new Error('PAKE inviter expected a joiner share frame.');
    }

    const verifier = await startBoundPakeVerifier({
      inviteHandle: options.invite.inviteHandle,
      sharePBase64: encodeBase64(joinerShare.shareP),
    });
    verifierHandle = verifier.verifierHandle;
    await sendMessage(connectionHandle, {
      type: 'verifierProof',
      shareV: decodeBase64(verifier.shareVBase64),
      confirmV: decodeBase64(verifier.confirmVBase64),
    });

    const joinerProof = await receiveMessage(connectionHandle, timeoutMs);
    if (joinerProof.type !== 'joinerProof') {
      throw new Error('PAKE inviter expected a joiner confirmation frame.');
    }

    const confirmed = await finishBoundPakeVerifier({
      verifierHandle,
      confirmPBase64: encodeBase64(joinerProof.confirmP),
    });
    verifierHandle = undefined;
    inviteConsumed = true;
    sessionKeyHandle = confirmed.sessionKeyHandle;

    await sendMessage(connectionHandle, {
      type: 'accepted',
      transcriptHash: confirmed.transcriptHash,
    });

    const result = {
      ...confirmed,
      remoteAddress: accepted.remoteAddress,
    };
    sessionKeyHandle = undefined;
    return result;
  } catch (error) {
    if (verifierHandle) {
      await PakeCoreBridge.releaseHandle({ handle: verifierHandle }).catch(() => undefined);
    }
    if (sessionKeyHandle) {
      await PakeCoreBridge.releaseHandle({ handle: sessionKeyHandle }).catch(() => undefined);
    }
    if (!inviteConsumed) {
      let invalidateInvite = true;
      try {
        const status = await PakeCoreBridge.getInviteStatus({
          inviteHandle: options.invite.inviteHandle,
        });
        invalidateInvite = shouldInvalidatePakeInvite(status);
      } catch {
        // If native invite state cannot be inspected, fail closed.
      }
      if (invalidateInvite) {
        await PakeCoreBridge.cancelInvite({
          inviteHandle: options.invite.inviteHandle,
        }).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    if (connectionHandle) {
      await PakeCoreBridge.closePakeConnection({ connectionHandle }).catch(() => undefined);
    }
  }
}

/** Joiner-side PAKE transport. The transcript hash is checked against the inviter's final frame. */
export async function joinPakeTcpInvitation(
  options: PakeTcpJoinOptions,
): Promise<PakeTcpSessionResult> {
  const timeoutMs = options.timeoutMs ?? 5000;
  validateTimeout(timeoutMs);
  let connectionHandle: string | undefined;
  let joinerHandle: string | undefined;
  let sessionKeyHandle: string | undefined;
  try {
    const connected = await PakeCoreBridge.connectPakeConnection({
      remoteAddress: options.remoteAddress,
      port: options.port,
      timeoutMs,
    });
    connectionHandle = connected.connectionHandle;

    const inviteContext = await receiveMessage(connectionHandle, timeoutMs);
    if (inviteContext.type !== 'inviteContext') {
      throw new Error('PAKE joiner expected an invitation context frame.');
    }

    const join = await startBoundPakeJoin({
      pin: options.pin,
      contextWireBase64: encodeBase64(inviteContext.contextWire),
      joiningDeviceId: options.joiningDeviceId,
      inviterDeviceId: options.inviterDeviceId,
      binding: options.binding,
    });
    joinerHandle = join.joinerHandle;
    await sendMessage(connectionHandle, {
      type: 'joinerShare',
      shareP: decodeBase64(join.sharePBase64),
    });

    const verifierProof = await receiveMessage(connectionHandle, timeoutMs);
    if (verifierProof.type !== 'verifierProof') {
      throw new Error('PAKE joiner expected a verifier proof frame.');
    }

    const confirmed = await finishBoundPakeJoin({
      joinerHandle,
      shareVBase64: encodeBase64(verifierProof.shareV),
      confirmVBase64: encodeBase64(verifierProof.confirmV),
    });
    joinerHandle = undefined;
    sessionKeyHandle = confirmed.sessionKeyHandle;
    if (!confirmed.confirmPBase64) throw new Error('PAKE joiner did not produce a confirmation proof.');

    await sendMessage(connectionHandle, {
      type: 'joinerProof',
      confirmP: decodeBase64(confirmed.confirmPBase64),
    });

    const accepted = await receiveMessage(connectionHandle, timeoutMs);
    if (accepted.type !== 'accepted') {
      throw new Error('PAKE joiner expected the inviter acceptance frame.');
    }
    assertPakeTranscriptHashMatches(confirmed.transcriptHash, accepted.transcriptHash);

    sessionKeyHandle = undefined;
    return {
      ...confirmed,
      remoteAddress: options.remoteAddress,
    };
  } catch (error) {
    if (joinerHandle) {
      await PakeCoreBridge.releaseHandle({ handle: joinerHandle }).catch(() => undefined);
    }
    if (sessionKeyHandle) {
      await PakeCoreBridge.releaseHandle({ handle: sessionKeyHandle }).catch(() => undefined);
    }
    throw error;
  } finally {
    if (connectionHandle) {
      await PakeCoreBridge.closePakeConnection({ connectionHandle }).catch(() => undefined);
    }
  }
}
