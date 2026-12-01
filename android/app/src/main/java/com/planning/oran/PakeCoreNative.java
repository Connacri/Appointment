package com.planning.oran;

final class PakeCoreNative {
    static {
        System.loadLibrary("appointment_pake_android_jni");
    }

    private PakeCoreNative() {}

    static native byte[] nativeCreateInvite(
        byte[] pin,
        byte[] idProver,
        byte[] idVerifier,
        byte[] bindingContext
    );

    static native byte[] nativeStartJoin(
        byte[] pin,
        byte[] contextWire,
        byte[] idProver,
        byte[] idVerifier,
        byte[] bindingContext
    );

    static native byte[] nativeStartVerifier(long inviteHandle, byte[] shareP);

    static native byte[] nativeFinishJoin(
        long joinerHandle,
        byte[] shareV,
        byte[] confirmV
    );

    static native byte[] nativeFinishVerifier(long verifierHandle, byte[] confirmP);

    static native byte[] nativeGetInviteStatus(long inviteHandle);

    static native void nativeCancelInvite(long inviteHandle);

    static native void nativeReleaseHandle(long handle);
    static native byte[] nativeStartNoiseHandshake(
        long sessionKeyHandle,
        int role,
        byte[] binding
    );

    static native byte[] nativeWriteNoiseHandshake(long handshakeHandle);

    static native byte[] nativeReadNoiseHandshake(long handshakeHandle, byte[] message);

    static native byte[] nativeFinishNoiseHandshake(long handshakeHandle);

    static native byte[] nativeNoiseEncrypt(long transportHandle, byte[] plaintext);

    static native byte[] nativeNoiseDecrypt(long transportHandle, byte[] ciphertext);

    static native byte[] nativeNoiseWritePeerConfirmation(long transportHandle);

    static native byte[] nativeNoiseReadPeerConfirmation(long transportHandle, byte[] ciphertext);

    static native byte[] nativeBindNoiseListener(byte[] socketAddress);

    static native byte[] nativeConnectNoiseConnection(
        byte[] socketAddress,
        long handshakeHandle,
        int timeoutMs
    );

    static native byte[] nativeAcceptNoiseConnection(
        long listenerHandle,
        long handshakeHandle,
        int timeoutMs
    );

    static native byte[] nativeNoiseSendMessage(long connectionHandle, byte[] message);

    static native byte[] nativeNoiseReceiveMessage(long connectionHandle);

    static native byte[] nativeGetNoiseChannelBinding(long connectionHandle);

}
