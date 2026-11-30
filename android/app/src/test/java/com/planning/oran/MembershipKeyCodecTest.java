package com.planning.oran;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;

import java.math.BigInteger;
import java.security.spec.ECPoint;
import java.util.Arrays;

import org.junit.Test;

public final class MembershipKeyCodecTest {
    private static final BigInteger P256_ORDER = new BigInteger(
        "FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551", 16
    );

    @Test
    public void scopeAliasIsStableAndBoundToWorkspaceEstablishmentAndDevice() throws Exception {
        String first = MembershipKeyCodec.aliasForScope("workspace-A", "hotel-A", "device-A");
        assertEquals(first, MembershipKeyCodec.aliasForScope("workspace-A", "hotel-A", "device-A"));
        assertNotEquals(first, MembershipKeyCodec.aliasForScope("workspace-A", "hotel-B", "device-A"));
        assertNotEquals(first, MembershipKeyCodec.aliasForScope("workspace-B", "hotel-A", "device-A"));
        assertNotEquals(first, MembershipKeyCodec.aliasForScope("workspace-A", "hotel-A", "device-B"));
        assertNotEquals(MembershipKeyCodec.aliasForScope("ab", "c", "d"),
            MembershipKeyCodec.aliasForScope("a", "bc", "d"));
        assertEquals(26 + 64, first.length());
        assertFalse(first.contains("workspace-A"));
        assertNotEquals(first, MembershipKeyCodec.aliasForScope("workspace-A", "hotel-A", "device-B"));
    }

    @Test
    public void publicPointUsesUncompressedSec1Encoding() {
        byte[] point = MembershipKeyCodec.toUncompressedPoint(
            new ECPoint(BigInteger.ONE, BigInteger.valueOf(2)), 256
        );
        assertEquals(65, point.length);
        assertEquals(0x04, point[0] & 0xff);
        assertEquals(1, point[32] & 0xff);
        assertEquals(2, point[64] & 0xff);
    }

    @Test
    public void derSignatureBecomesFixedWidthLowS() {
        byte[] der = derSignature(BigInteger.ONE, P256_ORDER.subtract(BigInteger.ONE));
        byte[] raw = MembershipKeyCodec.derToP1363LowS(der);
        assertEquals(64, raw.length);
        byte[] expected = new byte[64];
        expected[31] = 1;
        expected[63] = 1;
        assertArrayEquals(expected, raw);
    }

    @Test
    public void rejectsNonCanonicalDerAndTrailingBytes() {
        byte[] valid = derSignature(BigInteger.ONE, BigInteger.ONE);
        byte[] trailing = Arrays.copyOf(valid, valid.length + 1);
        trailing[trailing.length - 1] = 0;
        assertThrows(IllegalArgumentException.class,
            () -> MembershipKeyCodec.derToP1363LowS(trailing));

        byte[] nonMinimalR = new byte[] {
            0x30, 0x07, 0x02, 0x02, 0x00, 0x01, 0x02, 0x01, 0x01
        };
        assertThrows(IllegalArgumentException.class,
            () -> MembershipKeyCodec.derToP1363LowS(nonMinimalR));
    }

    @Test
    public void rejectsOutOfRangeScalarsAndNonP256Points() {
        byte[] zeroScalar = derSignature(BigInteger.ZERO, BigInteger.ONE);
        assertThrows(IllegalArgumentException.class,
            () -> MembershipKeyCodec.derToP1363LowS(zeroScalar));
        assertThrows(IllegalArgumentException.class,
            () -> MembershipKeyCodec.toUncompressedPoint(
                new ECPoint(BigInteger.ONE, BigInteger.TWO), 384
            ));
    }

    private static byte[] derSignature(BigInteger r, BigInteger s) {
        byte[] rBytes = r.toByteArray();
        byte[] sBytes = s.toByteArray();
        byte[] result = new byte[6 + rBytes.length + sBytes.length];
        int contentLength = 4 + rBytes.length + sBytes.length;
        int cursor = 0;
        result[cursor++] = 0x30;
        result[cursor++] = (byte) contentLength;
        result[cursor++] = 0x02;
        result[cursor++] = (byte) rBytes.length;
        System.arraycopy(rBytes, 0, result, cursor, rBytes.length);
        cursor += rBytes.length;
        result[cursor++] = 0x02;
        result[cursor++] = (byte) sBytes.length;
        System.arraycopy(sBytes, 0, result, cursor, sBytes.length);
        return result;
    }
}
