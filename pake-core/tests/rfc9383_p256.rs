use pakery_core::crypto::CpaceGroup;
use pakery_crypto::{P256Group, Spake2PlusP256};
use pakery_spake2plus::{Prover, Verifier};

const RFC_CONTEXT: &[u8] = b"SPAKE2+-P256-SHA256-HKDF-SHA256-HMAC-SHA256 Test Vectors";
const RFC_ID_PROVER: &[u8] = b"client";
const RFC_ID_VERIFIER: &[u8] = b"server";

const RFC_W0: &str = "bb8e1bbcf3c48f62c08db243652ae55d3e5586053fca77102994f23ad95491b3";
const RFC_W1: &str = "7e945f34d78785b8a3ef44d0df5a1a97d6b3b460409a345ca7830387a74b1dba";
const RFC_L: &str = "04eb7c9db3d9a9eb1f8adab81b5794c1f13ae3e225efbe91ea487425854c7fc00f00bfedcbd09b2400142d40a14f2064ef31dfaa903b91d1faea7093d835966efd";
const RFC_X: &str = "d1232c8e8693d02368976c174e2088851b8365d0d79a9eee709c6a05a2fad539";
const RFC_Y: &str = "717a72348a182085109c8d3917d6c43d59b224dc6a7fc4f0483232fa6516d8b3";

const RFC_SHARE_P: &str = "04ef3bd051bf78a2234ec0df197f7828060fe9856503579bb1733009042c15c0c1de127727f418b5966afadfdd95a6e4591d171056b333dab97a79c7193e341727";
const RFC_SHARE_V: &str = "04c0f65da0d11927bdf5d560c69e1d7d939a05b0e88291887d679fcadea75810fb5cc1ca7494db39e82ff2f50665255d76173e09986ab46742c798a9a68437b048";
const RFC_CONFIRM_V: &str = "9747bcc4f8fe9f63defee53ac9b07876d907d55047e6ff2def2e7529089d3e68";
const RFC_CONFIRM_P: &str = "926cc713504b9b4d76c9162ded04b5493e89109f6d89462cd33adc46fda27527";
const RFC_K_SHARED: &str = "0c5f8ccd1413423a54f6c1fb26ff01534a87f893779c6e68666d772bfd91f3e7";

fn hex_bytes(value: &str) -> Vec<u8> {
    hex::decode(value).expect("RFC vector hex must be valid")
}

fn scalar(value: &str) -> <P256Group as CpaceGroup>::Scalar {
    let bytes = hex_bytes(value);
    assert_eq!(bytes.len(), 32);
    let mut wide = [0u8; 64];
    wide[32..].copy_from_slice(&bytes);
    <P256Group as CpaceGroup>::scalar_from_wide_bytes(&wide).unwrap()
}

#[test]
fn rfc9383_appendix_c1_full_p256_protocol_vector() {
    let w0 = scalar(RFC_W0);
    let w1 = scalar(RFC_W1);
    let x = scalar(RFC_X);
    let y = scalar(RFC_Y);
    let l_bytes = hex_bytes(RFC_L);

    let (share_p, prover_state) = Prover::<Spake2PlusP256>::start_with_scalar(
        &w0,
        &w1,
        &x,
        RFC_CONTEXT,
        RFC_ID_PROVER,
        RFC_ID_VERIFIER,
    )
    .unwrap();
    assert_eq!(hex::encode(&share_p), RFC_SHARE_P);

    let (share_v, confirm_v, verifier_state) = Verifier::<Spake2PlusP256>::start_with_scalar(
        &share_p,
        &w0,
        &l_bytes,
        &y,
        RFC_CONTEXT,
        RFC_ID_PROVER,
        RFC_ID_VERIFIER,
    )
    .unwrap();
    assert_eq!(hex::encode(&share_v), RFC_SHARE_V);
    assert_eq!(hex::encode(&confirm_v), RFC_CONFIRM_V);

    let prover_output = prover_state.finish(&share_v, &confirm_v).unwrap();
    assert_eq!(hex::encode(&prover_output.confirm_p), RFC_CONFIRM_P);
    assert_eq!(
        hex::encode(prover_output.session_key.as_bytes()),
        RFC_K_SHARED
    );

    let verifier_output = verifier_state.finish(&prover_output.confirm_p).unwrap();
    assert_eq!(
        hex::encode(verifier_output.session_key.as_bytes()),
        RFC_K_SHARED
    );
}
