use appointment_membership_core::{
    membership_admin_set_digest, MembershipEvent, MembershipEventDraft, MembershipEventKind,
    MembershipRole, TrustedMembershipKey, MEMBERSHIP_CAPABILITY_P2P_EVENTS,
};
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use std::{env, fs};

const REQUEST_MAGIC: &[u8; 8] = b"APPMWAS1";
const ABI_VERSION: u16 = 1;
const PUBLIC_KEY_LENGTH: usize = 65;

fn signing_key(seed: u8) -> SigningKey {
    SigningKey::from_slice(&[seed; 32]).expect("fixed P-256 test key is valid")
}

fn public_key(key: &SigningKey) -> [u8; PUBLIC_KEY_LENGTH] {
    let encoded = key.verifying_key().to_sec1_point(false);
    let mut output = [0u8; PUBLIC_KEY_LENGTH];
    output.copy_from_slice(encoded.as_bytes());
    output
}

fn signature_bytes(signature: Signature) -> [u8; 64] {
    let encoded = signature.to_bytes();
    let mut output = [0u8; 64];
    output.copy_from_slice(&encoded);
    output
}

fn main() {
    let output_path = env::var("MEMBERSHIP_WASM_FIXTURE_PATH")
        .expect("MEMBERSHIP_WASM_FIXTURE_PATH must point to the temporary fixture file");

    let owner = signing_key(11);
    let recovery = signing_key(12);
    let owner_public_key = public_key(&owner);
    let recovery_public_key = public_key(&recovery);
    let workspace_id = b"workspace".to_vec();
    let establishment_id = b"building-a".to_vec();
    let owner_device_id = b"owner".to_vec();

    let administrators = [TrustedMembershipKey {
        device_id: owner_device_id.clone(),
        public_key: owner_public_key,
    }];

    let draft = MembershipEventDraft {
        kind: MembershipEventKind::Genesis,
        workspace_id: workspace_id.clone(),
        establishment_id: establishment_id.clone(),
        actor_device_id: owner_device_id.clone(),
        actor_sequence: 1,
        previous_actor_event_id: None,
        causal_frontier: Vec::new(),
        admin_set_digest: membership_admin_set_digest(&administrators)
            .expect("administrator digest is valid"),
        target_device_id: owner_device_id.clone(),
        target_public_key: Some(owner_public_key),
        recovery_public_key: Some(recovery_public_key),
        role: Some(MembershipRole::Administrator),
        capabilities: MEMBERSHIP_CAPABILITY_P2P_EVENTS,
        pake_transcript_hash: None,
        issued_at_ms: 1_795_000_000_000,
        reason: b"establishment created".to_vec(),
    };

    let unsigned_event =
        MembershipEvent::from_draft(draft).expect("Genesis event draft is valid");
    let recovery_signature =
        signature_bytes(recovery.sign(&unsigned_event.recovery_proof_bytes()));
    let event = unsigned_event
        .with_recovery_proof(recovery_signature)
        .expect("recovery proof is valid");
    let owner_signature =
        signature_bytes(owner.sign(&event.signing_bytes().expect("signing bytes")));
    let event = event
        .with_signature(owner_device_id.clone(), owner_signature)
        .expect("owner signature is valid");
    let event_bytes = event.encode().expect("event encoding is canonical");

    let mut request = Vec::new();
    request.extend_from_slice(REQUEST_MAGIC);
    request.extend_from_slice(&ABI_VERSION.to_be_bytes());
    for value in [&workspace_id, &establishment_id, &owner_device_id] {
        request.extend_from_slice(&(value.len() as u16).to_be_bytes());
        request.extend_from_slice(value);
    }
    request.extend_from_slice(&owner_public_key);
    request.extend_from_slice(&1u16.to_be_bytes());
    request.extend_from_slice(&(event_bytes.len() as u32).to_be_bytes());
    request.extend_from_slice(&event_bytes);

    fs::write(output_path, request).expect("write shared membership Genesis fixture");
}
