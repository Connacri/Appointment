package com.planning.oran;

import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.DataInputStream;
import java.io.IOException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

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
    private static final int PAKE_FRAME_HEADER_BYTES = 15;
    private static final int MAX_PAKE_FRAME_BYTES = PAKE_FRAME_HEADER_BYTES + MAX_CONTEXT_WIRE_BYTES;
    private static final int MAX_PAKE_LISTENERS = 4;
    private static final int MAX_PAKE_CONNECTIONS = 16;
    private static final byte[] PAKE_FRAME_MAGIC = new byte[] {
        'A', 'P', 'P', 'P', 'A', 'K', 'E', '1'
    };

    private final ConcurrentHashMap<String, ServerSocket> pakeListeners = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Socket> pakeConnections = new ConcurrentHashMap<>();

    private void registerPakeListener(String handle, ServerSocket listener) {
        synchronized (pakeListeners) {
            if (pakeListeners.size() >= MAX_PAKE_LISTENERS) {
                throw new IllegalStateException("PAKE listener capacity is full");
            }
            if (pakeListeners.putIfAbsent(handle, listener) != null) {
                throw new IllegalStateException("PAKE listener handle collision");
            }
        }
    }

    private void registerPakeConnection(String handle, Socket socket) {
        synchronized (pakeConnections) {
            if (pakeConnections.size() >= MAX_PAKE_CONNECTIONS) {
                throw new IllegalStateException("PAKE connection capacity is full");
            }
            if (pakeConnections.putIfAbsent(handle, socket) != null) {
                throw new IllegalStateException("PAKE connection handle collision");
            }
        }
    }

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

    private static boolean isLanIpv4Address(InetAddress address) {
        if (!(address instanceof Inet4Address)
            || address.isAnyLocalAddress()
            || address.isLoopbackAddress()
            || address.isMulticastAddress()) {
            return false;
        }
        if (address.isSiteLocalAddress() || address.isLinkLocalAddress()) return true;
        byte[] octets = address.getAddress();
        int second = Byte.toUnsignedInt(octets[1]);
        return octets[0] == 100 && second >= 64 && second <= 127;
    }

    private static InetAddress resolveLanIpv4(String host, String label) throws Exception {
        if (host == null || host.trim().isEmpty() || !host.equals(host.trim())) {
            throw new IllegalArgumentException(label + " must be a canonical LAN IPv4 address");
        }
        InetAddress address = InetAddress.getByName(host);
        if (!isLanIpv4Address(address)) {
            throw new IllegalArgumentException(label + " is not a permitted IPv4 LAN address");
        }
        return address;
    }

    private static int timeoutMs(PluginCall call) {
        int value = call.getInt("timeoutMs", 5000);
        if (value < 1 || value > 30000) {
            throw new IllegalArgumentException("timeoutMs must be between 1 and 30000");
        }
        return value;
    }

    private static int validatePakeFrameHeader(byte[] header) throws IOException {
        if (header == null || header.length != PAKE_FRAME_HEADER_BYTES) {
            throw new IOException("PAKE TCP frame header has an invalid size");
        }
        for (int index = 0; index < PAKE_FRAME_MAGIC.length; index++) {
            if (header[index] != PAKE_FRAME_MAGIC[index]) {
                throw new IOException("PAKE TCP frame magic is invalid");
            }
        }
        int version = (Byte.toUnsignedInt(header[8]) << 8) | Byte.toUnsignedInt(header[9]);
        if (version != 1) throw new IOException("Unsupported PAKE TCP frame version");

        int kind = Byte.toUnsignedInt(header[10]);
        long length = ((long) Byte.toUnsignedInt(header[11]) << 24)
            | ((long) Byte.toUnsignedInt(header[12]) << 16)
            | ((long) Byte.toUnsignedInt(header[13]) << 8)
            | (long) Byte.toUnsignedInt(header[14]);
        boolean validLength;
        switch (kind) {
            case 1: validLength = length >= 1 && length <= MAX_CONTEXT_WIRE_BYTES; break;
            case 2: validLength = length == P256_POINT_BYTES; break;
            case 3: validLength = length == P256_POINT_BYTES + CONFIRMATION_BYTES; break;
            case 4: validLength = length == CONFIRMATION_BYTES; break;
            case 5: validLength = length == 32; break;
            default: validLength = false;
        }
        if (!validLength || length > MAX_CONTEXT_WIRE_BYTES) {
            throw new IOException("PAKE TCP frame type or payload length is invalid");
        }
        return (int) length;
    }

    private static void validatePakeFrame(byte[] frame) throws IOException {
        if (frame == null || frame.length < PAKE_FRAME_HEADER_BYTES
            || frame.length > MAX_PAKE_FRAME_BYTES) {
            throw new IOException("PAKE TCP frame size is outside the permitted range");
        }
        int payloadLength = validatePakeFrameHeader(Arrays.copyOf(frame, PAKE_FRAME_HEADER_BYTES));
        if (PAKE_FRAME_HEADER_BYTES + payloadLength != frame.length) {
            throw new IOException("PAKE TCP frame length does not match its payload");
        }
    }

    private static byte[] readPakeFrame(Socket socket) throws IOException {
        DataInputStream input = new DataInputStream(socket.getInputStream());
        byte[] header = new byte[PAKE_FRAME_HEADER_BYTES];
        input.readFully(header);
        int payloadLength = validatePakeFrameHeader(header);
        byte[] frame = Arrays.copyOf(header, PAKE_FRAME_HEADER_BYTES + payloadLength);
        input.readFully(frame, PAKE_FRAME_HEADER_BYTES, payloadLength);
        validatePakeFrame(frame);
        return frame;
    }

    private static void closeSocketQuietly(Socket socket) {
        if (socket != null) {
            try { socket.close(); } catch (IOException ignored) { }
        }
    }

    private static void closeServerSocketQuietly(ServerSocket socket) {
        if (socket != null) {
            try { socket.close(); } catch (IOException ignored) { }
        }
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
    public void startPakeListener(PluginCall call) {
        ServerSocket listener = null;
        try {
            String localAddress = requiredString(call, "localAddress");
            int port = call.getInt("port", -1);
            if (port < 0 || port > 65535) {
                throw new IllegalArgumentException("port is outside the valid TCP port range");
            }
            InetAddress bindAddress = resolveLanIpv4(localAddress, "localAddress");
            listener = new ServerSocket();
            listener.setReuseAddress(false);
            listener.bind(new InetSocketAddress(bindAddress, port), 16);

            String handle = UUID.randomUUID().toString();
            registerPakeListener(handle, listener);
            JSObject result = new JSObject();
            result.put("listenerHandle", handle);
            result.put("boundPort", listener.getLocalPort());
            call.resolve(result);
            listener = null;
        } catch (Exception error) {
            reject(call, "PAKE TCP listener start failed", error);
        } finally {
            closeServerSocketQuietly(listener);
        }
    }

    @PluginMethod
    public void acceptPakeConnection(PluginCall call) {
        Socket accepted = null;
        try {
            String listenerHandle = requiredString(call, "listenerHandle");
            InetAddress expectedRemote = resolveLanIpv4(
                requiredString(call, "expectedRemoteAddress"),
                "expectedRemoteAddress"
            );
            int timeout = timeoutMs(call);
            ServerSocket listener = pakeListeners.get(listenerHandle);
            if (listener == null || listener.isClosed()) {
                throw new IllegalStateException("PAKE TCP listener handle is unknown or closed");
            }

            long deadline = System.nanoTime() + timeout * 1_000_000L;
            int rejectedSources = 0;
            synchronized (listener) {
                while (accepted == null) {
                    long remainingNanos = deadline - System.nanoTime();
                    if (remainingNanos <= 0) throw new java.net.SocketTimeoutException("PAKE TCP accept timed out");
                    int remainingMs = (int) Math.max(1L, Math.min(30000L,
                        (remainingNanos + 999_999L) / 1_000_000L));
                    listener.setSoTimeout(remainingMs);
                    Socket candidate = listener.accept();
                    if (!expectedRemote.equals(candidate.getInetAddress())) {
                        closeSocketQuietly(candidate);
                        rejectedSources++;
                        if (rejectedSources >= 8) {
                            throw new SecurityException("Too many PAKE connections from unselected LAN sources");
                        }
                        continue;
                    }
                    accepted = candidate;
                }
                listener.setSoTimeout(0);
            }

            accepted.setTcpNoDelay(true);
            accepted.setSoTimeout(timeout);
            String connectionHandle = UUID.randomUUID().toString();
            registerPakeConnection(connectionHandle, accepted);
            JSObject result = new JSObject();
            result.put("connectionHandle", connectionHandle);
            result.put("remoteAddress", accepted.getInetAddress().getHostAddress());
            result.put("remotePort", accepted.getPort());
            call.resolve(result);
            accepted = null;
        } catch (Exception error) {
            reject(call, "PAKE TCP accept failed", error);
        } finally {
            closeSocketQuietly(accepted);
        }
    }

    @PluginMethod
    public void connectPakeConnection(PluginCall call) {
        Socket socket = null;
        try {
            InetAddress remoteAddress = resolveLanIpv4(
                requiredString(call, "remoteAddress"),
                "remoteAddress"
            );
            int port = call.getInt("port", -1);
            if (port < 1 || port > 65535) {
                throw new IllegalArgumentException("port is outside the valid TCP port range");
            }
            int timeout = timeoutMs(call);
            socket = new Socket();
            socket.connect(new InetSocketAddress(remoteAddress, port), timeout);
            socket.setTcpNoDelay(true);
            socket.setSoTimeout(timeout);
            String connectionHandle = UUID.randomUUID().toString();
            registerPakeConnection(connectionHandle, socket);
            JSObject result = new JSObject();
            result.put("connectionHandle", connectionHandle);
            call.resolve(result);
            socket = null;
        } catch (Exception error) {
            reject(call, "PAKE TCP connect failed", error);
        } finally {
            closeSocketQuietly(socket);
        }
    }

    @PluginMethod
    public void sendPakeFrame(PluginCall call) {
        byte[] frame = null;
        try {
            String connectionHandle = requiredString(call, "connectionHandle");
            frame = decodeBase64Canonical(call, "frame", MAX_PAKE_FRAME_BYTES);
            validatePakeFrame(frame);
            Socket socket = pakeConnections.get(connectionHandle);
            if (socket == null || socket.isClosed()) {
                throw new IllegalStateException("PAKE TCP connection handle is unknown or closed");
            }
            socket.getOutputStream().write(frame);
            socket.getOutputStream().flush();
            JSObject result = new JSObject();
            result.put("sent", true);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE TCP frame send failed", error);
        } finally {
            if (frame != null) Arrays.fill(frame, (byte) 0);
        }
    }

    @PluginMethod
    public void receivePakeFrame(PluginCall call) {
        byte[] frame = null;
        try {
            String connectionHandle = requiredString(call, "connectionHandle");
            int timeout = timeoutMs(call);
            Socket socket = pakeConnections.get(connectionHandle);
            if (socket == null || socket.isClosed()) {
                throw new IllegalStateException("PAKE TCP connection handle is unknown or closed");
            }
            socket.setSoTimeout(timeout);
            frame = readPakeFrame(socket);
            JSObject result = new JSObject();
            result.put("frame", encodeBase64(frame));
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE TCP frame receive failed", error);
        } finally {
            if (frame != null) Arrays.fill(frame, (byte) 0);
        }
    }

    @PluginMethod
    public void closePakeConnection(PluginCall call) {
        try {
            String handle = requiredString(call, "connectionHandle");
            Socket socket = pakeConnections.remove(handle);
            closeSocketQuietly(socket);
            JSObject result = new JSObject();
            result.put("closed", socket != null);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE TCP connection close failed", error);
        }
    }

    @PluginMethod
    public void closePakeListener(PluginCall call) {
        try {
            String handle = requiredString(call, "listenerHandle");
            ServerSocket listener = pakeListeners.remove(handle);
            closeServerSocketQuietly(listener);
            JSObject result = new JSObject();
            result.put("closed", listener != null);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "PAKE TCP listener close failed", error);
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


    @Override
    protected void handleOnDestroy() {
        for (Socket socket : pakeConnections.values()) closeSocketQuietly(socket);
        for (ServerSocket listener : pakeListeners.values()) closeServerSocketQuietly(listener);
        pakeConnections.clear();
        pakeListeners.clear();
        super.handleOnDestroy();
    }
}
