package com.planning.oran;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;

@CapacitorPlugin(name = "MembershipKey")
public final class MembershipKeyPlugin extends Plugin {
    private static final Object KEYSTORE_LOCK = new Object();
    private static final int MAX_SIGNING_BYTES = 32 * 1024;

    private static String requiredScope(PluginCall call, String name) {
        String value = call.getString(name);
        if (value == null || value.trim().isEmpty()
            || value.getBytes(StandardCharsets.UTF_8).length > 256) {
            throw new IllegalArgumentException(name + " must contain 1..256 UTF-8 bytes");
        }
        return value;
    }

    private static KeyStore loadKeyStore() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        return keyStore;
    }

    private static ECPublicKey publicKey(KeyStore keyStore, String alias) throws Exception {
        java.security.cert.Certificate certificate = keyStore.getCertificate(alias);
        if (certificate == null || !(certificate.getPublicKey() instanceof ECPublicKey)) {
            throw new IllegalStateException("Android Keystore membership certificate is missing or invalid");
        }
        ECPublicKey publicKey = (ECPublicKey) certificate.getPublicKey();
        if (publicKey.getParams() == null
            || publicKey.getParams().getCurve().getField().getFieldSize() != 256
            || publicKey.getParams().getCofactor() != 1
            || !publicKey.getParams().getOrder().equals(new java.math.BigInteger(
                "FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551", 16
            ))) {
            throw new IllegalStateException("Stored membership key is not P-256");
        }
        return publicKey;
    }

    private static JSObject publicKeyResult(KeyStore keyStore, String alias) throws Exception {
        ECPublicKey publicKey = publicKey(keyStore, alias);
        byte[] point = MembershipKeyCodec.toUncompressedPoint(
            publicKey.getW(), publicKey.getParams().getCurve().getField().getFieldSize()
        );
        JSObject result = new JSObject();
        result.put("algorithm", "P-256 ECDSA SHA-256");
        result.put("publicKeyBase64", Base64.encodeToString(point, Base64.NO_WRAP));
        result.put("keyVersion", 1);
        Arrays.fill(point, (byte) 0);
        return result;
    }

    /** Explicit first-time key creation. Existing keys are never silently replaced. */
    @PluginMethod
    public void createSigningKey(PluginCall call) {
        synchronized (KEYSTORE_LOCK) {
            try {
                String workspaceId = requiredScope(call, "workspaceId");
                String establishmentId = requiredScope(call, "establishmentId");
                String deviceId = requiredScope(call, "deviceId");
                String alias = MembershipKeyCodec.aliasForScope(workspaceId, establishmentId, deviceId);
                KeyStore keyStore = loadKeyStore();
                if (keyStore.containsAlias(alias)) {
                    throw new IllegalStateException(
                        "Membership signing key already exists; refusing replacement"
                    );
                }

                KeyPairGenerator generator = KeyPairGenerator.getInstance(
                    KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore"
                );
                KeyGenParameterSpec specification = new KeyGenParameterSpec.Builder(
                    alias, KeyProperties.PURPOSE_SIGN
                )
                    .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .setUserAuthenticationRequired(false)
                    .build();
                generator.initialize(specification);
                generator.generateKeyPair();
                keyStore = loadKeyStore();
                call.resolve(publicKeyResult(keyStore, alias));
            } catch (Exception error) {
                call.reject("Membership signing-key creation failed: " + safeMessage(error));
            }
        }
    }

    /** Read an existing key only; this method never creates a replacement identity. */
    @PluginMethod
    public void getSigningPublicKey(PluginCall call) {
        synchronized (KEYSTORE_LOCK) {
            try {
                String workspaceId = requiredScope(call, "workspaceId");
                String establishmentId = requiredScope(call, "establishmentId");
                String deviceId = requiredScope(call, "deviceId");
                String alias = MembershipKeyCodec.aliasForScope(workspaceId, establishmentId, deviceId);
                KeyStore keyStore = loadKeyStore();
                if (!keyStore.containsAlias(alias)) {
                    throw new IllegalStateException("Membership signing key is not provisioned");
                }
                call.resolve(publicKeyResult(keyStore, alias));
            } catch (Exception error) {
                call.reject("Membership public-key lookup failed: " + safeMessage(error));
            }
        }
    }

    @PluginMethod
    public void signMembershipBytes(PluginCall call) {
        byte[] message = null;
        byte[] derSignature = null;
        byte[] signature = null;
        synchronized (KEYSTORE_LOCK) {
            try {
                String workspaceId = requiredScope(call, "workspaceId");
                String establishmentId = requiredScope(call, "establishmentId");
                String encoded = call.getString("signingBytesBase64");
                if (encoded == null || encoded.isEmpty()
                    || encoded.length() > ((MAX_SIGNING_BYTES + 2) / 3) * 4) {
                    throw new IllegalArgumentException("signingBytesBase64 is missing or exceeds the event limit");
                }
                message = Base64.decode(encoded, Base64.NO_WRAP);
                if (message.length == 0 || message.length > MAX_SIGNING_BYTES) {
                    throw new IllegalArgumentException("Signing payload must contain 1..32768 bytes");
                }

                String deviceId = requiredScope(call, "deviceId");
                String alias = MembershipKeyCodec.aliasForScope(workspaceId, establishmentId, deviceId);
                KeyStore keyStore = loadKeyStore();
                if (!keyStore.containsAlias(alias)) {
                    throw new IllegalStateException("Membership signing key has not been provisioned");
                }
                Key key = keyStore.getKey(alias, null);
                if (key == null) {
                    throw new IllegalStateException("Android Keystore did not return the membership private key");
                }

                Signature signer = Signature.getInstance("SHA256withECDSA");
                signer.initSign((java.security.PrivateKey) key);
                signer.update(message);
                derSignature = signer.sign();
                signature = MembershipKeyCodec.derToP1363LowS(derSignature);

                JSObject result = new JSObject();
                result.put("signatureBase64", Base64.encodeToString(signature, Base64.NO_WRAP));
                result.put("signatureFormat", "IEEE-P1363-low-S");
                call.resolve(result);
            } catch (Exception error) {
                call.reject("Membership signing failed: " + safeMessage(error));
            } finally {
                if (message != null) Arrays.fill(message, (byte) 0);
                if (derSignature != null) Arrays.fill(derSignature, (byte) 0);
                if (signature != null) Arrays.fill(signature, (byte) 0);
            }
        }
    }

    private static String safeMessage(Exception error) {
        String message = error.getMessage();
        return message == null ? error.getClass().getSimpleName() : message;
    }
}
