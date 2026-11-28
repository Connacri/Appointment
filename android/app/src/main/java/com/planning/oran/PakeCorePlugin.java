package com.planning.oran;

import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

@CapacitorPlugin(name = "PakeCore")
public final class PakeCorePlugin extends Plugin {
    private static final int PIN_LENGTH = 10;
    private static final int HANDLE_BYTES = 8;
    private static final int P256_POINT_BYTES = 65;
    private static final int CONFIRMATION_BYTES = 32;

    private static String requiredString(PluginCall call, String key) {
        String value = call.getString(key);
        if (value == null || value.trim().isEmpty()) {
            throw new IllegalArgumentException(key + " is required");
        }
        return value;
    }

    private static byte[] decodeBase64(PluginCall call, String key) {
        return Base64.decode(requiredString(call, key), Base64.NO_WRAP);
    }

    private static byte[] pinBytes(PluginCall call) {
        String pin = requiredString(call, "pin");
        if (pin.length() != PIN_LENGTH) {
            throw new IllegalArgumentException("PIN must contain exactly ten digits");
        }
        for (int index = 0; index < pin.length(); index++) {
            char digit = pin.charAt(index);
            if (digit < '0' || digit > '9') {
                throw new IllegalArgumentException("PIN must contain ASCII digits only");
            }
        }
        return pin.getBytes(StandardCharsets.US_ASCII);
    }

    private static String encodeBase64(byte[] value) {
        return Base64.encodeToString(value, Base64.NO_WRAP);
    }

    private static ByteBuffer requireFrame(byte[] value, int minimumLength, String label) {
        if (value == null || value.length < minimumLength) {
            throw new IllegalStateException("Native PAKE returned a truncated " + label + " frame");
        }
        return ByteBuffer.wrap(value).order(ByteOrder.BIG_ENDIAN);
    }

    private static String readHandle(ByteBuffer frame) {
        return Long.toUnsignedString(frame.getLong(), 16);
    }

    private static long parseHandle(PluginCall call, String key) {
        return Long.parseUnsignedLong(requiredString(call, key), 16);
    }

    private static void reject(PluginCall call, String operation, Exception error) {
        String detail = error.getMessage();
        call.reject(operation + (detail == null ? "" : ": " + detail));
    }

    @PluginMethod
    public void createInvite(PluginCall call) {
        byte[] pin = null;
        try {
            pin = pinBytes(call);
            byte[] idProver = requiredString(call, "proverDeviceId")
                .getBytes(StandardCharsets.UTF_8);
            byte[] idVerifier = requiredString(call, "verifierDeviceId")
                .getBytes(StandardCharsets.UTF_8);
            byte[] bindingContext = decodeBase64(call, "bindingContext");

            byte[] response = PakeCoreNative.nativeCreateInvite(
                pin, idProver, idVerifier, bindingContext
            );
            ByteBuffer frame = requireFrame(response, HANDLE_BYTES + 52, "invite");
            String inviteHandle = readHandle(frame);
            byte[] contextWire = new byte[frame.remaining()];
            frame.get(contextWire);

            JSObject result = new JSObject();
            result.put("inviteHandle", inviteHandle);
            result.put("contextWire", encodeBase64(contextWire));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE invite creation failed", error);
        } finally {
            if (pin != null) {
                Arrays.fill(pin, (byte) 0);
            }
        }
    }

    @PluginMethod
    public void startJoin(PluginCall call) {
        byte[] pin = null;
        try {
            pin = pinBytes(call);
            byte[] contextWire = decodeBase64(call, "contextWire");
            byte[] response = PakeCoreNative.nativeStartJoin(pin, contextWire);
            ByteBuffer frame = requireFrame(response, HANDLE_BYTES + P256_POINT_BYTES, "join hello");
            String joinerHandle = readHandle(frame);
            byte[] shareP = new byte[frame.remaining()];
            frame.get(shareP);

            JSObject result = new JSObject();
            result.put("joinerHandle", joinerHandle);
            result.put("shareP", encodeBase64(shareP));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE join initialization failed", error);
        } finally {
            if (pin != null) {
                Arrays.fill(pin, (byte) 0);
            }
        }
    }

    @PluginMethod
    public void startVerifier(PluginCall call) {
        try {
            long inviteHandle = parseHandle(call, "inviteHandle");
            byte[] shareP = decodeBase64(call, "shareP");
            byte[] response = PakeCoreNative.nativeStartVerifier(inviteHandle, shareP);
            ByteBuffer frame = requireFrame(
                response,
                HANDLE_BYTES + P256_POINT_BYTES + CONFIRMATION_BYTES,
                "verifier hello"
            );
            String verifierHandle = readHandle(frame);
            byte[] shareV = new byte[P256_POINT_BYTES];
            byte[] confirmV = new byte[CONFIRMATION_BYTES];
            frame.get(shareV);
            frame.get(confirmV);

            JSObject result = new JSObject();
            result.put("verifierHandle", verifierHandle);
            result.put("shareV", encodeBase64(shareV));
            result.put("confirmV", encodeBase64(confirmV));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE verifier initialization failed", error);
        }
    }

    @PluginMethod
    public void finishJoin(PluginCall call) {
        try {
            long joinerHandle = parseHandle(call, "joinerHandle");
            byte[] shareV = decodeBase64(call, "shareV");
            byte[] confirmV = decodeBase64(call, "confirmV");
            byte[] response = PakeCoreNative.nativeFinishJoin(joinerHandle, shareV, confirmV);
            ByteBuffer frame = requireFrame(
                response,
                HANDLE_BYTES + CONFIRMATION_BYTES,
                "join confirmation"
            );
            String sessionKeyHandle = readHandle(frame);
            byte[] confirmP = new byte[CONFIRMATION_BYTES];
            frame.get(confirmP);

            JSObject result = new JSObject();
            result.put("sessionKeyHandle", sessionKeyHandle);
            result.put("confirmP", encodeBase64(confirmP));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE join confirmation failed", error);
        }
    }

    @PluginMethod
    public void finishVerifier(PluginCall call) {
        try {
            long verifierHandle = parseHandle(call, "verifierHandle");
            byte[] confirmP = decodeBase64(call, "confirmP");
            long sessionKeyHandle =
                PakeCoreNative.nativeFinishVerifier(verifierHandle, confirmP);

            JSObject result = new JSObject();
            result.put("sessionKeyHandle", Long.toUnsignedString(sessionKeyHandle, 16));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE verifier confirmation failed", error);
        }
    }

    @PluginMethod
    public void getInviteStatus(PluginCall call) {
        try {
            long inviteHandle = parseHandle(call, "inviteHandle");
            byte[] response = PakeCoreNative.nativeGetInviteStatus(inviteHandle);
            if (response == null || response.length != 9) {
                throw new IllegalStateException("Native PAKE returned an invalid invite status");
            }
            ByteBuffer status = ByteBuffer.wrap(response).order(ByteOrder.BIG_ENDIAN);
            JSObject result = new JSObject();
            result.put("remainingAttempts", Byte.toUnsignedInt(status.get()));
            result.put("remainingMs", status.getLong());
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE invite status unavailable", error);
        }
    }

    @PluginMethod
    public void cancelInvite(PluginCall call) {
        try {
            PakeCoreNative.nativeCancelInvite(parseHandle(call, "inviteHandle"));
            call.resolve();
        } catch (Exception error) {
            reject(call, "PAKE invite cancellation failed", error);
        }
    }

    @PluginMethod
    public void releaseHandle(PluginCall call) {
        try {
            PakeCoreNative.nativeReleaseHandle(parseHandle(call, "handle"));
            call.resolve();
        } catch (Exception error) {
            reject(call, "PAKE handle release failed", error);
        }
    }
}
