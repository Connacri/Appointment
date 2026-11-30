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
}
