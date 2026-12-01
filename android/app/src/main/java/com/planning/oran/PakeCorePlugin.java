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
    private static final int MAX_NOISE_BINDING_BYTES = 2048;
    private static final int MAX_NOISE_HANDSHAKE_BYTES = 1024;
    private static final int MAX_NOISE_PLAINTEXT_BYTES = 60 * 1024;
    private static final int MAX_NOISE_CIPHERTEXT_BYTES = MAX_NOISE_PLAINTEXT_BYTES + 16;
    private static final int MAX_NOISE_MESSAGE_BYTES = 4 * 1024 * 1024;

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


    private static byte[] decodeBase64Canonical(PluginCall call, String key, int maximumDecodedBytes) {
        String encoded = requiredString(call, key);
        byte[] decoded = decodeBase64(call, key, maximumDecodedBytes);
        if (!encodeBase64(decoded).equals(encoded)) {
            Arrays.fill(decoded, (byte) 0);
            throw new IllegalArgumentException(key + " is not canonical Base64");
        }
        return decoded;
    }


    private static byte[] socketAddressBytes(
        PluginCall call,
        String addressKey,
        String portKey,
        boolean allowZeroPort
    ) {
        String host = requiredString(call, addressKey);
        int port = call.getInt(portKey, -1);
        if (port < (allowZeroPort ? 0 : 1) || port > 65535) {
            throw new IllegalArgumentException(portKey + " is outside the valid TCP port range");
        }
        String socketAddress = host.indexOf(':') >= 0 && !host.startsWith("[")
            ? "[" + host + "]:" + port
            : host + ":" + port;
        return socketAddress.getBytes(StandardCharsets.UTF_8);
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
    @PluginMethod
    public void startNoiseHandshake(PluginCall call) {
        byte[] binding = null;
        try {
            long sessionKeyHandle = parseHandle(call, "sessionKeyHandle");
            String role = requiredString(call, "role");
            final int roleCode;
            if ("initiator".equals(role)) roleCode = 0;
            else if ("responder".equals(role)) roleCode = 1;
            else throw new IllegalArgumentException("role must be initiator or responder");
            binding = decodeBase64Canonical(call, "binding", MAX_NOISE_BINDING_BYTES);
            byte[] response = PakeCoreNative.nativeStartNoiseHandshake(sessionKeyHandle, roleCode, binding);
            ByteBuffer frame = requireFrame(response, HANDLE_BYTES, HANDLE_BYTES, "Noise handshake handle");
            JSObject result = new JSObject();
            result.put("noiseHandshakeHandle", readHandle(frame));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise handshake initialization failed", error);
        } finally {
            if (binding != null) Arrays.fill(binding, (byte) 0);
        }
    }

    @PluginMethod
    public void writeNoiseHandshake(PluginCall call) {
        try {
            byte[] message = PakeCoreNative.nativeWriteNoiseHandshake(parseHandle(call, "handshakeHandle"));
            if (message == null || message.length == 0 || message.length > MAX_NOISE_HANDSHAKE_BYTES) {
                throw new IllegalStateException("Native Noise returned an invalid handshake message");
            }
            JSObject result = new JSObject();
            result.put("message", encodeBase64(message));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise handshake write failed", error);
        }
    }

    @PluginMethod
    public void readNoiseHandshake(PluginCall call) {
        byte[] message = null;
        try {
            message = decodeBase64Canonical(call, "message", MAX_NOISE_HANDSHAKE_BYTES);
            byte[] response = PakeCoreNative.nativeReadNoiseHandshake(
                parseHandle(call, "handshakeHandle"), message
            );
            ByteBuffer frame = requireFrame(response, 1, 1, "Noise handshake status");
            int finished = Byte.toUnsignedInt(frame.get());
            if (finished > 1) throw new IllegalStateException("Native Noise returned an invalid handshake status");
            JSObject result = new JSObject();
            result.put("handshakeFinished", finished == 1);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise handshake read failed", error);
        } finally {
            if (message != null) Arrays.fill(message, (byte) 0);
        }
    }

    @PluginMethod
    public void finishNoiseHandshake(PluginCall call) {
        try {
            byte[] response = PakeCoreNative.nativeFinishNoiseHandshake(parseHandle(call, "handshakeHandle"));
            ByteBuffer frame = requireFrame(response, HANDLE_BYTES + CONFIRMATION_BYTES,
                HANDLE_BYTES + CONFIRMATION_BYTES, "Noise transport handle");
            String transportHandle = readHandle(frame);
            byte[] handshakeHash = new byte[CONFIRMATION_BYTES];
            frame.get(handshakeHash);
            JSObject result = new JSObject();
            result.put("noiseTransportHandle", transportHandle);
            result.put("handshakeHash", encodeBase64(handshakeHash));
            Arrays.fill(handshakeHash, (byte) 0);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise transport activation failed", error);
        }
    }

    @PluginMethod
    public void encryptNoiseFrame(PluginCall call) {
        byte[] plaintext = null;
        try {
            plaintext = decodeBase64Canonical(call, "plaintext", MAX_NOISE_PLAINTEXT_BYTES);
            byte[] ciphertext = PakeCoreNative.nativeNoiseEncrypt(
                parseHandle(call, "transportHandle"), plaintext
            );
            if (ciphertext == null || ciphertext.length <= 16 || ciphertext.length > MAX_NOISE_CIPHERTEXT_BYTES) {
                throw new IllegalStateException("Native Noise returned an invalid ciphertext frame");
            }
            JSObject result = new JSObject();
            result.put("ciphertext", encodeBase64(ciphertext));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise frame encryption failed", error);
        } finally {
            if (plaintext != null) Arrays.fill(plaintext, (byte) 0);
        }
    }

    @PluginMethod
    public void decryptNoiseFrame(PluginCall call) {
        byte[] ciphertext = null;
        try {
            ciphertext = decodeBase64Canonical(call, "ciphertext", MAX_NOISE_CIPHERTEXT_BYTES);
            byte[] plaintext = PakeCoreNative.nativeNoiseDecrypt(
                parseHandle(call, "transportHandle"), ciphertext
            );
            if (plaintext == null || plaintext.length == 0 || plaintext.length > MAX_NOISE_PLAINTEXT_BYTES) {
                throw new IllegalStateException("Native Noise returned an invalid plaintext frame");
            }
            JSObject result = new JSObject();
            result.put("plaintext", encodeBase64(plaintext));
            Arrays.fill(plaintext, (byte) 0);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise frame decryption failed", error);
        } finally {
            if (ciphertext != null) Arrays.fill(ciphertext, (byte) 0);
        }
    }

    @PluginMethod
    public void writeNoisePeerConfirmation(PluginCall call) {
        try {
            byte[] ciphertext = PakeCoreNative.nativeNoiseWritePeerConfirmation(
                parseHandle(call, "transportHandle")
            );
            if (ciphertext == null || ciphertext.length <= 16
                || ciphertext.length > MAX_NOISE_CIPHERTEXT_BYTES) {
                throw new IllegalStateException("Native Noise returned an invalid key-confirmation frame");
            }
            JSObject result = new JSObject();
            result.put("ciphertext", encodeBase64(ciphertext));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise peer confirmation write failed", error);
        }
    }

    @PluginMethod
    public void readNoisePeerConfirmation(PluginCall call) {
        byte[] ciphertext = null;
        try {
            ciphertext = decodeBase64Canonical(call, "ciphertext", MAX_NOISE_CIPHERTEXT_BYTES);
            byte[] response = PakeCoreNative.nativeNoiseReadPeerConfirmation(
                parseHandle(call, "transportHandle"), ciphertext
            );
            ByteBuffer frame = requireFrame(response, 1, 1, "Noise peer-confirmation status");
            int confirmed = Byte.toUnsignedInt(frame.get());
            if (confirmed != 1) throw new IllegalStateException("Native Noise peer confirmation was not accepted");
            JSObject result = new JSObject();
            result.put("peerConfirmed", true);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise peer confirmation read failed", error);
        } finally {
            if (ciphertext != null) Arrays.fill(ciphertext, (byte) 0);
        }
    }

    @PluginMethod
    public void startNoiseListener(PluginCall call) {
        byte[] address = null;
        try {
            address = socketAddressBytes(call, "localAddress", "port", true);
            byte[] response = PakeCoreNative.nativeBindNoiseListener(address);
            ByteBuffer frame = requireFrame(response, HANDLE_BYTES + 2, HANDLE_BYTES + 2,
                "Noise TCP listener handle");
            JSObject result = new JSObject();
            result.put("listenerHandle", readHandle(frame));
            result.put("boundPort", Short.toUnsignedInt(frame.getShort()));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise TCP listener start failed", error);
        } finally {
            if (address != null) Arrays.fill(address, (byte) 0);
        }
    }

    @PluginMethod
    public void connectNoiseConnection(PluginCall call) {
        byte[] address = null;
        try {
            address = socketAddressBytes(call, "remoteAddress", "port", false);
            long handshakeHandle = parseHandle(call, "handshakeHandle");
            int timeoutMs = call.getInt("timeoutMs", 5000);
            byte[] response = PakeCoreNative.nativeConnectNoiseConnection(
                address, handshakeHandle, timeoutMs
            );
            ByteBuffer frame = requireFrame(response, HANDLE_BYTES + CONFIRMATION_BYTES,
                HANDLE_BYTES + CONFIRMATION_BYTES, "Noise TCP connection handle");
            JSObject result = new JSObject();
            result.put("connectionHandle", readHandle(frame));
            byte[] handshakeHash = new byte[CONFIRMATION_BYTES];
            frame.get(handshakeHash);
            result.put("handshakeHash", encodeBase64(handshakeHash));
            Arrays.fill(handshakeHash, (byte) 0);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise TCP connection failed", error);
        } finally {
            if (address != null) Arrays.fill(address, (byte) 0);
        }
    }

    @PluginMethod
    public void acceptNoiseConnection(PluginCall call) {
        try {
            long listenerHandle = parseHandle(call, "listenerHandle");
            long handshakeHandle = parseHandle(call, "handshakeHandle");
            int timeoutMs = call.getInt("timeoutMs", 5000);
            byte[] response = PakeCoreNative.nativeAcceptNoiseConnection(
                listenerHandle, handshakeHandle, timeoutMs
            );
            ByteBuffer frame = requireFrame(response, HANDLE_BYTES + CONFIRMATION_BYTES,
                HANDLE_BYTES + CONFIRMATION_BYTES, "Noise TCP connection handle");
            JSObject result = new JSObject();
            result.put("connectionHandle", readHandle(frame));
            byte[] handshakeHash = new byte[CONFIRMATION_BYTES];
            frame.get(handshakeHash);
            result.put("handshakeHash", encodeBase64(handshakeHash));
            Arrays.fill(handshakeHash, (byte) 0);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise TCP accept failed", error);
        }
    }

    @PluginMethod
    public void sendNoiseMessage(PluginCall call) {
        byte[] message = null;
        try {
            long connectionHandle = parseHandle(call, "connectionHandle");
            message = decodeBase64Canonical(call, "payload", MAX_NOISE_MESSAGE_BYTES);
            byte[] response = PakeCoreNative.nativeNoiseSendMessage(connectionHandle, message);
            ByteBuffer frame = requireFrame(response, 1, 1, "Noise TCP send status");
            if (Byte.toUnsignedInt(frame.get()) != 1) {
                throw new IllegalStateException("Native Noise TCP send was not accepted");
            }
            JSObject result = new JSObject();
            result.put("sent", true);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise TCP message send failed", error);
        } finally {
            if (message != null) Arrays.fill(message, (byte) 0);
        }
    }

    @PluginMethod
    public void receiveNoiseMessage(PluginCall call) {
        byte[] message = null;
        try {
            long connectionHandle = parseHandle(call, "connectionHandle");
            message = PakeCoreNative.nativeNoiseReceiveMessage(connectionHandle);
            if (message == null || message.length == 0 || message.length > MAX_NOISE_MESSAGE_BYTES) {
                throw new IllegalStateException("Native Noise TCP returned an invalid application message");
            }
            JSObject result = new JSObject();
            result.put("payload", encodeBase64(message));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise TCP message receive failed", error);
        } finally {
            if (message != null) Arrays.fill(message, (byte) 0);
        }
    }

    @PluginMethod
    public void getNoiseChannelBinding(PluginCall call) {
        byte[] binding = null;
        try {
            long connectionHandle = parseHandle(call, "connectionHandle");
            binding = PakeCoreNative.nativeGetNoiseChannelBinding(connectionHandle);
            if (binding == null || binding.length < 163 || binding.length > MAX_NOISE_BINDING_BYTES) {
                throw new IllegalStateException("Native Noise channel binding has an invalid size");
            }
            JSObject result = new JSObject();
            result.put("binding", encodeBase64(binding));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "Noise channel binding read failed", error);
        } finally {
            if (binding != null) Arrays.fill(binding, (byte) 0);
        }
    }


}
