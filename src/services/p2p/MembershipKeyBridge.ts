import { registerPlugin } from '@capacitor/core';

export interface MembershipKeyPlugin {
  createSigningKey(options: {
    workspaceId: string;
    establishmentId: string;
    deviceId: string;
    deviceId: string;
  }): Promise<{
    algorithm: 'P-256 ECDSA SHA-256';
    publicKeyBase64: string;
    keyVersion: 1;
  }>;

  getSigningPublicKey(options: {
    workspaceId: string;
    establishmentId: string;
    deviceId: string;
  }): Promise<{
    algorithm: 'P-256 ECDSA SHA-256';
    publicKeyBase64: string;
    keyVersion: 1;
  }>;

  signMembershipBytes(options: {
    workspaceId: string;
    establishmentId: string;
    deviceId: string;
    deviceId: string;
    /** Base64 of the canonical MembershipEvent::signing_bytes payload. */
    signingBytesBase64: string;
  }): Promise<{
    signatureBase64: string;
    signatureFormat: 'IEEE-P1363-low-S';
  }>;
}

/**
 * Android Keystore-backed P-256 membership identity.
 * Private keys remain non-exportable in Android Keystore; only public key
 * material and fixed-width signatures cross the Capacitor bridge.
 */
export const MembershipKeyBridge =
  registerPlugin<MembershipKeyPlugin>('MembershipKey');
