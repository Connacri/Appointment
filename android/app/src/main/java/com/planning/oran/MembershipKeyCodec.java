package com.planning.oran;

import java.math.BigInteger;
import java.security.MessageDigest;
import java.security.spec.ECPoint;
import java.util.Arrays;

/** Strict wire-format helpers for the Android Keystore P-256 membership identity. */
final class MembershipKeyCodec {
    private static final BigInteger P256_ORDER = new BigInteger(
        "FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551", 16
    );
    private static final BigInteger P256_HALF_ORDER = P256_ORDER.shiftRight(1);

    private MembershipKeyCodec() {}

    static String aliasForScope(
        String workspaceId,
        String establishmentId,
        String deviceId
    ) throws Exception {
        byte[] workspace = workspaceId.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        byte[] establishment = establishmentId.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        byte[] device = deviceId.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        if (workspace.length == 0 || workspace.length > 256
            || establishment.length == 0 || establishment.length > 256
            || device.length == 0 || device.length > 256) {
            throw new IllegalArgumentException(
                "Membership workspace, establishment and device IDs must contain 1..256 UTF-8 bytes"
            );
        }

        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        digest.update((byte) (workspace.length >>> 8));
        digest.update((byte) workspace.length);
        digest.update(workspace);
        digest.update((byte) (establishment.length >>> 8));
        digest.update((byte) establishment.length);
        digest.update(establishment);
        digest.update((byte) (device.length >>> 8));
        digest.update((byte) device.length);
        digest.update(device);
        byte[] scopeDigest = digest.digest();
        StringBuilder alias = new StringBuilder("appointment.membership.v1.");
        for (byte value : scopeDigest) {
            alias.append(String.format(java.util.Locale.ROOT, "%02x", value & 0xff));
        }
        Arrays.fill(workspace, (byte) 0);
        Arrays.fill(establishment, (byte) 0);
        Arrays.fill(device, (byte) 0);
        Arrays.fill(scopeDigest, (byte) 0);
        return alias.toString();
    }

    static byte[] toUncompressedPoint(ECPoint point, int fieldSizeBits) {
        if (point == null || point.equals(ECPoint.POINT_INFINITY) || fieldSizeBits != 256) {
            throw new IllegalArgumentException("Membership signing key must be a finite P-256 point");
        }
        byte[] x = fixedCoordinate(point.getAffineX());
        byte[] y = fixedCoordinate(point.getAffineY());
        byte[] result = new byte[65];
        result[0] = 0x04;
        System.arraycopy(x, 0, result, 1, 32);
        System.arraycopy(y, 0, result, 33, 32);
        Arrays.fill(x, (byte) 0);
        Arrays.fill(y, (byte) 0);
        return result;
    }

    private static byte[] fixedCoordinate(BigInteger coordinate) {
        if (coordinate == null || coordinate.signum() < 0 || coordinate.bitLength() > 256) {
            throw new IllegalArgumentException("Invalid P-256 public-key coordinate");
        }
        byte[] encoded = coordinate.toByteArray();
        int offset = encoded.length == 33 && encoded[0] == 0 ? 1 : 0;
        int length = encoded.length - offset;
        if (length > 32) {
            Arrays.fill(encoded, (byte) 0);
            throw new IllegalArgumentException("P-256 coordinate exceeds 32 bytes");
        }
        byte[] result = new byte[32];
        System.arraycopy(encoded, offset, result, 32 - length, length);
        Arrays.fill(encoded, (byte) 0);
        return result;
    }

    /** Convert strict ASN.1 DER ECDSA to low-S IEEE-P1363 r || s. */
    static byte[] derToP1363LowS(byte[] der) {
        if (der == null || der.length < 8 || der.length > 80 || (der[0] & 0xff) != 0x30) {
            throw new IllegalArgumentException("Invalid ECDSA DER sequence");
        }
        int sequenceLength = der[1] & 0xff;
        if ((sequenceLength & 0x80) != 0 || sequenceLength != der.length - 2) {
            throw new IllegalArgumentException("Non-canonical ECDSA DER sequence length");
        }
        int cursor = 2;
        ParsedInteger r = readInteger(der, cursor);
        cursor = r.nextOffset;
        ParsedInteger s = readInteger(der, cursor);
        cursor = s.nextOffset;
        if (cursor != der.length) {
            throw new IllegalArgumentException("Trailing bytes in ECDSA DER signature");
        }

        BigInteger rValue = new BigInteger(1, r.value);
        BigInteger sValue = new BigInteger(1, s.value);
        if (rValue.signum() <= 0 || rValue.compareTo(P256_ORDER) >= 0
            || sValue.signum() <= 0 || sValue.compareTo(P256_ORDER) >= 0) {
            throw new IllegalArgumentException("ECDSA scalar is outside the P-256 range");
        }
        if (sValue.compareTo(P256_HALF_ORDER) > 0) {
            sValue = P256_ORDER.subtract(sValue);
        }

        byte[] result = new byte[64];
        byte[] fixedR = fixedScalar(rValue);
        byte[] fixedS = fixedScalar(sValue);
        System.arraycopy(fixedR, 0, result, 0, 32);
        System.arraycopy(fixedS, 0, result, 32, 32);
        Arrays.fill(fixedR, (byte) 0);
        Arrays.fill(fixedS, (byte) 0);
        Arrays.fill(r.value, (byte) 0);
        Arrays.fill(s.value, (byte) 0);
        return result;
    }

    private static ParsedInteger readInteger(byte[] der, int offset) {
        if (offset + 2 > der.length || (der[offset] & 0xff) != 0x02) {
            throw new IllegalArgumentException("Missing ECDSA INTEGER");
        }
        int length = der[offset + 1] & 0xff;
        int start = offset + 2;
        int end = start + length;
        if (length == 0 || length > 33 || end > der.length) {
            throw new IllegalArgumentException("Invalid ECDSA INTEGER length");
        }
        if ((der[start] & 0x80) != 0) {
            throw new IllegalArgumentException("Negative ECDSA INTEGER");
        }
        if (length > 1 && der[start] == 0 && (der[start + 1] & 0x80) == 0) {
            throw new IllegalArgumentException("Non-minimal ECDSA INTEGER");
        }
        int valueStart = length == 33 ? start + 1 : start;
        if (length == 33 && der[start] != 0) {
            throw new IllegalArgumentException("ECDSA INTEGER exceeds P-256 width");
        }
        byte[] value = Arrays.copyOfRange(der, valueStart, end);
        if (value.length > 32) {
            Arrays.fill(value, (byte) 0);
            throw new IllegalArgumentException("ECDSA scalar exceeds P-256 width");
        }
        return new ParsedInteger(value, end);
    }

    private static byte[] fixedScalar(BigInteger scalar) {
        byte[] encoded = scalar.toByteArray();
        int offset = encoded.length == 33 && encoded[0] == 0 ? 1 : 0;
        int length = encoded.length - offset;
        if (length > 32) {
            Arrays.fill(encoded, (byte) 0);
            throw new IllegalArgumentException("ECDSA scalar exceeds P-256 width");
        }
        byte[] result = new byte[32];
        System.arraycopy(encoded, offset, result, 32 - length, length);
        Arrays.fill(encoded, (byte) 0);
        return result;
    }

    private static final class ParsedInteger {
        final byte[] value;
        final int nextOffset;

        ParsedInteger(byte[] value, int nextOffset) {
            this.value = value;
            this.nextOffset = nextOffset;
        }
    }
}
