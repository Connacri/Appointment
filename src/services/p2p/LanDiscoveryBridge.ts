import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export interface DiscoveredLanPeer {
  peerId: string;
  peerName: string;
  address: string;
  protocolVersion: 1;
  /** Present only while the peer is advertising an active authenticated transport. */
  pakePort?: number;
  noisePort?: number;
}

export interface LanDiscoveryStartResult {
  nodeId: string;
  protocolVersion: 1;
  /** Discovery announces presence only; it does not imply an authenticated connection. */
  discoveryOnly: true;
  pakePort?: number;
  noisePort?: number;
}

export interface LanDiscoveryError {
  message: string;
}

interface LanDiscoveryPlugin {
  startDiscovery(options?: {
    nodeId?: string;
    pakePort?: number;
    noisePort?: number;
  }): Promise<LanDiscoveryStartResult>;
  getNodeIdentity(): Promise<{ nodeId: string }>;
  resetNodeIdentity(): Promise<{ nodeId: string }>;
  stopDiscovery(): Promise<void>;
  requestAndroid16CompatibilityPermission(): Promise<LanDiscoveryStartResult>;
  addListener(
    eventName: 'peerFound',
    listener: (peer: DiscoveredLanPeer) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'peerExpired',
    listener: (event: { peerId: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'discoveryError',
    listener: (error: LanDiscoveryError) => void,
  ): Promise<PluginListenerHandle>;
}

export const LanDiscovery = registerPlugin<LanDiscoveryPlugin>('LanDiscovery');

export function supportsNativeLanDiscovery(): boolean {
  return Capacitor.getPlatform() === 'android' && Capacitor.isNativePlatform();
}

/**
 * The Android bridge owns a stable installation UUID in app-private noBackupFilesDir storage.
 * Discovery shares protocolVersion, peerId and a sanitized device display name over IPv4
 * multicast; workspace data, user identity, credentials and business records are never sent.
 */
export async function getNativeLanNodeIdentity(): Promise<string> {
  if (!supportsNativeLanDiscovery()) {
    throw new Error('Native LAN identity is available only in the Android APK.');
  }
  return (await LanDiscovery.getNodeIdentity()).nodeId;
}

export async function resetNativeLanNodeIdentity(): Promise<string> {
  if (!supportsNativeLanDiscovery()) {
    throw new Error('Native LAN identity reset is available only in the Android APK.');
  }
  return (await LanDiscovery.resetNodeIdentity()).nodeId;
}

export async function stopNativeLanDiscovery(): Promise<void> {
  if (!supportsNativeLanDiscovery()) {
    throw new Error('Native LAN discovery is available only in the Android APK.');
  }
  await LanDiscovery.stopDiscovery();
}

export async function startNativeLanDiscovery(
  nodeId?: string,
  endpoints?: { pakePort: number; noisePort: number },
): Promise<LanDiscoveryStartResult> {
  if (!supportsNativeLanDiscovery()) {
    throw new Error('Native LAN discovery is available only in the Android APK.');
  }
  if (endpoints && (
    !Number.isSafeInteger(endpoints.pakePort)
    || !Number.isSafeInteger(endpoints.noisePort)
    || endpoints.pakePort < 1
    || endpoints.pakePort > 65535
    || endpoints.noisePort < 1
    || endpoints.noisePort > 65535
    || endpoints.pakePort === endpoints.noisePort
  )) {
    throw new Error('P2P discovery requires two distinct, valid TCP listener ports.');
  }
  if (!nodeId && !endpoints) return LanDiscovery.startDiscovery();
  return LanDiscovery.startDiscovery({
    ...(nodeId ? { nodeId } : {}),
    ...(endpoints ? { pakePort: endpoints.pakePort, noisePort: endpoints.noisePort } : {}),
  });
}
