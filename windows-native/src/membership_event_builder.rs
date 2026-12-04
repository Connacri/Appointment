//! Native Windows construction of signed membership events.
//!
//! The event codec, administrator-set digest, signature policy and recovery
//! proof remain owned by the shared Rust membership core. CNG only provisions
//! and uses non-exportable platform keys.

use appointment_pake_core::{
    membership_admin_set_digest, MembershipEvent, MembershipEventDraft, MembershipEventKind,
    MembershipSignature, TrustedMembershipKey,
};

use crate::membership_keys::{get_membership_public_key, sign_membership_bytes};

/// Sign the PAKE-bound target-key proof for an admission draft with the joining
/// device's non-exportable Windows CNG key. The administrator set is hashed here
/// exactly as it is in build_local_membership_event, so both peers derive the
/// same event ID and challenge before the inviter signs the admission event.
pub fn sign_local_admission_proof(
    draft: &mut MembershipEventDraft,
    administrator_keys: &[TrustedMembershipKey],
    joining_device_key_id: &str,
) -> Result<[u8; 64], String> {
    if draft.kind != MembershipEventKind::AdmitDevice
        || joining_device_key_id.is_empty()
        || draft.target_device_id.as_slice() != joining_device_key_id.as_bytes()
        || draft.pake_transcript_hash.is_none()
    {
        return Err("Admission proof requires the exact target device, AdmitDevice kind and PAKE transcript.".into());
    }

    let workspace_id = std::str::from_utf8(&draft.workspace_id)
        .map_err(|_| "Membership workspace ID must be UTF-8 for the Windows CNG key scope.")?
        .to_owned();
    let establishment_id = std::str::from_utf8(&draft.establishment_id)
        .map_err(|_| "Membership establishment ID must be UTF-8 for the Windows CNG key scope.")?
        .to_owned();
    let expected_target_key = draft.target_public_key.ok_or_else(|| {
        "Admission draft is missing the joining device's P-256 public key.".to_string()
    })?;
    let actual_target_key =
        get_membership_public_key(&workspace_id, &establishment_id, joining_device_key_id)?;
    if actual_target_key != expected_target_key {
        return Err(
            "Joining device CNG key does not match the admission target public key.".into(),
        );
    }

    draft.admin_set_digest =
        membership_admin_set_digest(administrator_keys).map_err(|error| format!("{error:?}"))?;
    let event = MembershipEvent::from_draft(draft.clone()).map_err(|error| format!("{error:?}"))?;
    let challenge = event
        .admission_proof_bytes()
        .map_err(|error| format!("{error:?}"))?;
    sign_membership_bytes(
        &workspace_id,
        &establishment_id,
        joining_device_key_id,
        &challenge,
    )
}

/// Build and sign one canonical membership event with the local Windows CNG identity.
///
/// `local_device_key_id` must map to `draft.actor_device_id` and to a key already
/// provisioned in CNG. Genesis/recovery rotation additionally require a separately
/// provisioned recovery key identified by `recovery_key_id`. Extra administrator
/// signatures may be supplied from independently verified peer approvals.
pub fn build_local_membership_event(
    mut draft: MembershipEventDraft,
    administrator_keys: &[TrustedMembershipKey],
    local_device_key_id: &str,
    recovery_key_id: Option<&str>,
    additional_signatures: &[MembershipSignature],
) -> Result<Vec<u8>, String> {
    if local_device_key_id.is_empty()
        || draft.actor_device_id.as_slice() != local_device_key_id.as_bytes()
    {
        return Err("Local CNG key identity must match the membership event actor.".into());
    }

    let workspace_id = std::str::from_utf8(&draft.workspace_id)
        .map_err(|_| "Membership workspace ID must be UTF-8 for the Windows CNG key scope.")?
        .to_owned();
    let establishment_id = std::str::from_utf8(&draft.establishment_id)
        .map_err(|_| "Membership establishment ID must be UTF-8 for the Windows CNG key scope.")?
        .to_owned();

    let local_admin = administrator_keys
        .iter()
        .find(|key| key.device_id == draft.actor_device_id)
        .ok_or_else(|| {
            "Local event actor is not in the active administrator key set.".to_string()
        })?;
    let local_public_key =
        get_membership_public_key(&workspace_id, &establishment_id, local_device_key_id)?;
    if local_public_key != local_admin.public_key {
        return Err(
            "Local CNG public key does not match the trusted administrator snapshot.".into(),
        );
    }

    draft.admin_set_digest =
        membership_admin_set_digest(administrator_keys).map_err(|error| format!("{error:?}"))?;
    let requires_recovery_key = matches!(
        draft.kind,
        MembershipEventKind::Genesis | MembershipEventKind::RotateRecovery
    );
    if requires_recovery_key != recovery_key_id.is_some() {
        return Err(
            "Recovery key identity must be supplied exactly for Genesis/recovery rotation.".into(),
        );
    }

    let recovery_public_key = draft.recovery_public_key;
    let event = MembershipEvent::from_draft(draft).map_err(|error| format!("{error:?}"))?;
    let signing_bytes = event
        .signing_bytes()
        .map_err(|error| format!("{error:?}"))?;
    let local_signature = sign_membership_bytes(
        &workspace_id,
        &establishment_id,
        local_device_key_id,
        &signing_bytes,
    )?;
    let mut event = event
        .with_signature(local_admin.device_id.clone(), local_signature)
        .map_err(|error| format!("{error:?}"))?;

    for signature in additional_signatures {
        event = event
            .with_signature(signature.signer_device_id.clone(), signature.signature)
            .map_err(|error| format!("{error:?}"))?;
    }

    if let Some(recovery_key_id) = recovery_key_id {
        let expected_recovery_key = recovery_public_key.ok_or_else(|| {
            "Genesis/recovery rotation draft is missing its recovery public key.".to_string()
        })?;
        let actual_recovery_key =
            get_membership_public_key(&workspace_id, &establishment_id, recovery_key_id)?;
        if actual_recovery_key != expected_recovery_key {
            return Err("Recovery CNG public key does not match the event draft.".into());
        }
        let challenge = event.recovery_proof_bytes();
        let recovery_signature = sign_membership_bytes(
            &workspace_id,
            &establishment_id,
            recovery_key_id,
            &challenge,
        )?;
        event = event
            .with_recovery_proof(recovery_signature)
            .map_err(|error| format!("{error:?}"))?;
    }

    event
        .verify_signatures(administrator_keys)
        .map_err(|error| format!("{error:?}"))?;
    event.encode().map_err(|error| format!("{error:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::membership_keys::provision_membership_key;
    use appointment_pake_core::{
        MembershipRole, TrustedGenesisAnchor, MEMBERSHIP_CAPABILITY_P2P_EVENTS,
        MEMBERSHIP_PUBLIC_KEY_LENGTH,
    };

    #[test]
    fn cng_builds_and_verifies_a_canonical_genesis_with_separate_recovery_key() {
        let establishment_id = format!("membership-event-builder-{}", uuid::Uuid::new_v4());
        let owner_key = provision_membership_key("workspace", &establishment_id, "owner").unwrap();
        let recovery_key =
            provision_membership_key("workspace", &establishment_id, "recovery:owner").unwrap();
        let administrator_keys = vec![TrustedMembershipKey {
            device_id: b"owner".to_vec(),
            public_key: owner_key,
        }];
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::Genesis,
            workspace_id: b"workspace".to_vec(),
            establishment_id: establishment_id.as_bytes().to_vec(),
            actor_device_id: b"owner".to_vec(),
            actor_sequence: 1,
            previous_actor_event_id: None,
            causal_frontier: Vec::new(),
            admin_set_digest: [0u8; 32],
            target_device_id: b"owner".to_vec(),
            target_public_key: Some(owner_key),
            recovery_public_key: Some(recovery_key),
            role: Some(MembershipRole::Administrator),
            capabilities: MEMBERSHIP_CAPABILITY_P2P_EVENTS,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_000,
            reason: b"created by Windows CNG event builder".to_vec(),
        };

        let envelope = build_local_membership_event(
            draft,
            &administrator_keys,
            "owner",
            Some("recovery:owner"),
            &[],
        )
        .unwrap();
        let event = MembershipEvent::decode(&envelope).unwrap();
        let anchor = TrustedGenesisAnchor::new(
            b"workspace".to_vec(),
            establishment_id.as_bytes().to_vec(),
            b"owner".to_vec(),
            owner_key,
        )
        .unwrap();
        assert_eq!(event.verify_trusted_genesis(&anchor).unwrap(), 1);
        assert_eq!(event.encode().unwrap(), envelope);
    }

    #[test]
    fn cng_builder_rejects_missing_recovery_identity_and_actor_scope_mismatch() {
        let establishment_id = format!("membership-event-builder-invalid-{}", uuid::Uuid::new_v4());
        let owner_key = provision_membership_key("workspace", &establishment_id, "owner").unwrap();
        let recovery_key =
            provision_membership_key("workspace", &establishment_id, "recovery:owner").unwrap();
        let administrator_keys = vec![TrustedMembershipKey {
            device_id: b"owner".to_vec(),
            public_key: owner_key,
        }];
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::Genesis,
            workspace_id: b"workspace".to_vec(),
            establishment_id: establishment_id.as_bytes().to_vec(),
            actor_device_id: b"owner".to_vec(),
            actor_sequence: 1,
            previous_actor_event_id: None,
            causal_frontier: Vec::new(),
            admin_set_digest: [0u8; 32],
            target_device_id: b"owner".to_vec(),
            target_public_key: Some(owner_key),
            recovery_public_key: Some(recovery_key),
            role: Some(MembershipRole::Administrator),
            capabilities: MEMBERSHIP_CAPABILITY_P2P_EVENTS,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_001,
            reason: b"invalid fixture".to_vec(),
        };
        assert!(build_local_membership_event(
            draft.clone(),
            &administrator_keys,
            "owner",
            None,
            &[],
        )
        .is_err());
        assert!(build_local_membership_event(
            draft,
            &administrator_keys,
            "another-device",
            Some("recovery:owner"),
            &[],
        )
        .is_err());
    }

    #[test]
    fn cng_builder_rejects_mismatched_recovery_public_key() {
        let establishment_id =
            format!("membership-event-builder-recovery-{}", uuid::Uuid::new_v4());
        let owner_key = provision_membership_key("workspace", &establishment_id, "owner").unwrap();
        let recovery_key =
            provision_membership_key("workspace", &establishment_id, "recovery:owner").unwrap();
        let wrong_recovery_key =
            provision_membership_key("workspace", &establishment_id, "wrong-recovery:owner")
                .unwrap();
        let administrator_keys = vec![TrustedMembershipKey {
            device_id: b"owner".to_vec(),
            public_key: owner_key,
        }];
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::Genesis,
            workspace_id: b"workspace".to_vec(),
            establishment_id: establishment_id.as_bytes().to_vec(),
            actor_device_id: b"owner".to_vec(),
            actor_sequence: 1,
            previous_actor_event_id: None,
            causal_frontier: Vec::new(),
            admin_set_digest: [0u8; 32],
            target_device_id: b"owner".to_vec(),
            target_public_key: Some(owner_key),
            recovery_public_key: Some(wrong_recovery_key),
            role: Some(MembershipRole::Administrator),
            capabilities: MEMBERSHIP_CAPABILITY_P2P_EVENTS,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_002,
            reason: b"wrong recovery key".to_vec(),
        };
        assert!(build_local_membership_event(
            draft,
            &administrator_keys,
            "owner",
            Some("recovery:owner"),
            &[],
        )
        .is_err());
        assert_ne!(recovery_key, wrong_recovery_key);
    }

    #[test]
    fn cng_signs_target_admission_proof_accepted_by_shared_membership_core() {
        let establishment_id = format!("membership-admission-proof-{}", uuid::Uuid::new_v4());
        let owner_key = provision_membership_key("workspace", &establishment_id, "owner").unwrap();
        let joiner_key =
            provision_membership_key("workspace", &establishment_id, "joiner").unwrap();
        let administrator_keys = vec![TrustedMembershipKey {
            device_id: b"owner".to_vec(),
            public_key: owner_key,
        }];
        let mut draft = MembershipEventDraft {
            kind: MembershipEventKind::AdmitDevice,
            workspace_id: b"workspace".to_vec(),
            establishment_id: establishment_id.as_bytes().to_vec(),
            actor_device_id: b"owner".to_vec(),
            actor_sequence: 2,
            previous_actor_event_id: Some([41; 32]),
            causal_frontier: vec![appointment_pake_core::MembershipFrontierEntry {
                device_id: b"owner".to_vec(),
                sequence: 1,
            }],
            admin_set_digest: [0; 32],
            target_device_id: b"joiner".to_vec(),
            target_public_key: Some(joiner_key),
            recovery_public_key: None,
            role: Some(MembershipRole::Operator),
            capabilities: MEMBERSHIP_CAPABILITY_P2P_EVENTS,
            pake_transcript_hash: Some([42; 32]),
            issued_at_ms: 1_795_000_000_003,
            reason: b"joined by PAKE".to_vec(),
        };

        let target_proof =
            sign_local_admission_proof(&mut draft, &administrator_keys, "joiner").unwrap();
        let envelope = build_local_membership_event(
            draft,
            &administrator_keys,
            "owner",
            None,
            &[MembershipSignature {
                signer_device_id: b"joiner".to_vec(),
                signature: target_proof,
            }],
        )
        .unwrap();
        let event = MembershipEvent::decode(&envelope).unwrap();
        assert_eq!(event.verify_signatures(&administrator_keys).unwrap(), 1);
        assert_eq!(event.encode().unwrap(), envelope);
    }

    #[test]
    fn cng_admission_proof_rejects_wrong_target_identity_or_event_kind() {
        let establishment_id = format!("membership-admission-invalid-{}", uuid::Uuid::new_v4());
        let joiner_key =
            provision_membership_key("workspace", &establishment_id, "joiner").unwrap();
        let administrator_keys = vec![TrustedMembershipKey {
            device_id: b"admin".to_vec(),
            public_key: provision_membership_key("workspace", &establishment_id, "admin").unwrap(),
        }];
        let mut draft = MembershipEventDraft {
            kind: MembershipEventKind::AdmitDevice,
            workspace_id: b"workspace".to_vec(),
            establishment_id: establishment_id.as_bytes().to_vec(),
            actor_device_id: b"admin".to_vec(),
            actor_sequence: 2,
            previous_actor_event_id: Some([51; 32]),
            causal_frontier: vec![appointment_pake_core::MembershipFrontierEntry {
                device_id: b"admin".to_vec(),
                sequence: 1,
            }],
            admin_set_digest: [0; 32],
            target_device_id: b"joiner".to_vec(),
            target_public_key: Some(joiner_key),
            recovery_public_key: None,
            role: Some(MembershipRole::Operator),
            capabilities: MEMBERSHIP_CAPABILITY_P2P_EVENTS,
            pake_transcript_hash: Some([52; 32]),
            issued_at_ms: 1_795_000_000_004,
            reason: b"invalid target".to_vec(),
        };
        assert!(
            sign_local_admission_proof(&mut draft, &administrator_keys, "other-device").is_err()
        );
        draft.kind = MembershipEventKind::RevokeDevice;
        assert!(sign_local_admission_proof(&mut draft, &administrator_keys, "joiner").is_err());
    }

    #[test]
    fn public_key_length_remains_the_shared_p256_contract() {
        assert_eq!(MEMBERSHIP_PUBLIC_KEY_LENGTH, 65);
    }
}
