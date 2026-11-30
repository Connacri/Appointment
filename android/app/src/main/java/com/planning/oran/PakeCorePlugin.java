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
    private static final int MAX_IDENTITY_BYTES = 256;
    private static final int MAX_BINDING_CONTEXT_BYTES = 4096;
    private static final int MAX_CONTEXT_WIRE_BYTES = 4658;

    private static String requiredString(PluginCall call, String key) {
        String value = call.getString(key);
        if (value == null || value.trim().isEmpty()) {
            throw new IllegalArgumentException(key + " is required");
        }
        return value;
    }

    private static byte[] decodeBase64(PluginCall call, String key, int maximumDecodedBytes) {
        String encoded = requiredString(call, key);
        int maximumEncodedCharacters = ((maximumDecodedBytes + 2) / 3) * 4;
        if (encoded.length() > maximumEncodedCharacters) {
            throw new IllegalArgumentException(key + " exceeds the maximum encoded size");
        }
        byte[] decoded = Base64.decode(encoded, Base64.NO_WRAP);
        if (decoded.length > maximumDecodedBytes) {
            Arrays.fill(decoded, (byte) 0);
            throw new IllegalArgumentException(key + " exceeds the maximum decoded size");
        }
        return decoded;
    }

    private static byte[] decodeBase64Exact(PluginCall call, String key, int expectedBytes) {
        byte[] decoded = decodeBase64(call, key, expectedBytes);
        if (decoded.length != expectedBytes) {
            Arrays.fill(decoded, (byte) 0);
            throw new IllegalArgumentException(key + " has an invalid decoded length");
        }
        return decoded;
    }

    private static byte[] identityBytes(PluginCall call, String key) {
        String value = requiredString(call, key);
        if (value.length() > MAX_IDENTITY_BYTES) {
            throw new IllegalArgumentException(key + " exceeds the maximum identity length");
        }
        byte[] encoded = value.getBytes(StandardCharsets.UTF_8);
        if (encoded.length > MAX_IDENTITY_BYTES) {
            Arrays.fill(encoded, (byte) 0);
            throw new IllegalArgumentException(key + " exceeds the maximum UTF-8 identity length");
        }
        return encoded;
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

    private static ByteBuffer requireFrame(
        byte[] value,
        int minimumLength,
        int maximumLength,
        String label
    ) {
        if (value == null || value.length < minimumLength || value.length > maximumLength) {
            throw new IllegalStateException("Native PAKE returned an invalid " + label + " frame");
        }
        return ByteBuffer.wrap(value).order(ByteOrder.BIG_ENDIAN);
    }

    private static String readHandle(ByteBuffer frame) {
        return Long.toUnsignedString(frame.getLong(), 16);
    }

    private static long parseHandle(PluginCall call, String key) {
        String value = requiredString(call, key);
        if (value.length() > 16) {
            throw new IllegalArgumentException(key + " exceeds the native handle width");
        }
        for (int index = 0; index < value.length(); index++) {
            char digit = value.charAt(index);
            boolean hexadecimal = (digit >= '0' && digit <= '9')
                || (digit >= 'a' && digit <= 'f')
                || (digit >= 'A' && digit <= 'F');
            if (!hexadecimal) {
                throw new IllegalArgumentException(key + " must be an unsigned hexadecimal handle");
            }
        }
        return Long.parseUnsignedLong(value, 16);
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
            byte[] idProver = identityBytes(call, "proverDeviceId");
            byte[] idVerifier = identityBytes(call, "verifierDeviceId");
            byte[] bindingContext = decodeBase64(
                call, "bindingContext", MAX_BINDING_CONTEXT_BYTES
            );

            byte[] response = PakeCoreNative.nativeCreateInvite(
                pin, idProver, idVerifier, bindingContext
            );
            ByteBuffer frame = requireFrame(
                response,
                HANDLE_BYTES + 52,
                HANDLE_BYTES + MAX_CONTEXT_WIRE_BYTES,
                "invite"
            );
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
            byte[] contextWire = decodeBase64(
                call, "contextWire", MAX_CONTEXT_WIRE_BYTES
            );
            byte[] idProver = identityBytes(call, "joiningDeviceId");
            byte[] idVerifier = identityBytes(call, "inviterDeviceId");
            byte[] bindingContext = decodeBase64(
                call, "bindingContext", MAX_BINDING_CONTEXT_BYTES
            );
            pin = pinBytes(call);
            byte[] response = PakeCoreNative.nativeStartJoin(
                pin, contextWire, idProver, idVerifier, bindingContext
            );
            ByteBuffer frame = requireFrame(
                response,
                HANDLE_BYTES + P256_POINT_BYTES,
                HANDLE_BYTES + P256_POINT_BYTES,
                "join hello"
            );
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
            byte[] shareP = decodeBase64Exact(call, "shareP", P256_POINT_BYTES);
            byte[] response = PakeCoreNative.nativeStartVerifier(inviteHandle, shareP);
            ByteBuffer frame = requireFrame(
                response,
                HANDLE_BYTES + P256_POINT_BYTES + CONFIRMATION_BYTES,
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
            byte[] shareV = decodeBase64Exact(call, "shareV", P256_POINT_BYTES);
            byte[] confirmV = decodeBase64Exact(call, "confirmV", CONFIRMATION_BYTES);
            byte[] response = PakeCoreNative.nativeFinishJoin(joinerHandle, shareV, confirmV);
            ByteBuffer frame = requireFrame(
                response,
                HANDLE_BYTES + CONFIRMATION_BYTES + CONFIRMATION_BYTES,
                HANDLE_BYTES + CONFIRMATION_BYTES + CONFIRMATION_BYTES,
                "join confirmation"
            );
            String sessionKeyHandle = readHandle(frame);
            byte[] confirmP = new byte[CONFIRMATION_BYTES];
            byte[] transcriptHash = new byte[CONFIRMATION_BYTES];
            frame.get(confirmP);
            frame.get(transcriptHash);

            JSObject result = new JSObject();
            result.put("sessionKeyHandle", sessionKeyHandle);
            result.put("confirmP", encodeBase64(confirmP));
            result.put("transcriptHash", encodeBase64(transcriptHash));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE join confirmation failed", error);
        }
    }

    @PluginMethod
    public void finishVerifier(PluginCall call) {
        try {
            long verifierHandle = parseHandle(call, "verifierHandle");
            byte[] confirmP = decodeBase64Exact(call, "confirmP", CONFIRMATION_BYTES);
            byte[] response = PakeCoreNative.nativeFinishVerifier(verifierHandle, confirmP);
            ByteBuffer frame = requireFrame(
                response, HANDLE_BYTES + CONFIRMATION_BYTES, HANDLE_BYTES + CONFIRMATION_BYTES,
                "verifier confirmation"
            );
            String sessionKeyHandle = readHandle(frame);
            byte[] transcriptHash = new byte[CONFIRMATION_BYTES];
            frame.get(transcriptHash);

            JSObject result = new JSObject();
            result.put("sessionKeyHandle", sessionKeyHandle);
            result.put("transcriptHash", encodeBase64(transcriptHash));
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
