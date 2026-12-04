//! Canonical signed, establishment-scoped device membership events.
//!
//! This module verifies membership signatures. Platform-specific code owns
//! private-key generation/storage and signing; private keys never enter this crate.

use alloc::vec::Vec;
use blake2::{Blake2s256, Digest};
use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};

/// Membership event protocol version.
pub const MEMBERSHIP_PROTOCOL_VERSION: u16 = 1;
/// Uncompressed P-256 public-key length.
pub const MEMBERSHIP_PUBLIC_KEY_LENGTH: usize = 65;
/// Fixed-width P-256 ECDSA signature length (IEEE-P1363 r || s).
pub const MEMBERSHIP_SIGNATURE_LENGTH: usize = 64;
/// Maximum identifier length in bytes.
pub const MAX_MEMBERSHIP_ID_LENGTH: usize = 256;
/// Maximum causal-frontier entries per event.
pub const MAX_MEMBERSHIP_FRONTIER_ENTRIES: usize = 64;
/// Maximum signatures carried by one event.
pub const MAX_MEMBERSHIP_SIGNATURES: usize = 16;
/// Maximum UTF-8 reason length in bytes.
pub const MAX_MEMBERSHIP_REASON_LENGTH: usize = 512;
/// Maximum encoded membership-event length.
pub const MAX_MEMBERSHIP_EVENT_LENGTH: usize = 32 * 1024;
/// Device can receive and apply protocol-v1 P2P events.
pub const MEMBERSHIP_CAPABILITY_P2P_EVENTS: u64 = 1 << 0;
/// Device understands immutable booking-conflict resolution events.
pub const MEMBERSHIP_CAPABILITY_BOOKING_CONFLICTS: u64 = 1 << 1;
/// Device understands atomic purchase-order and stock events.
pub const MEMBERSHIP_CAPABILITY_STOCK_EVENTS: u64 = 1 << 2;
/// Capability bits recognized by membership protocol v1.
pub const MEMBERSHIP_SUPPORTED_CAPABILITIES: u64 = MEMBERSHIP_CAPABILITY_P2P_EVENTS
    | MEMBERSHIP_CAPABILITY_BOOKING_CONFLICTS
    | MEMBERSHIP_CAPABILITY_STOCK_EVENTS;

const MEMBERSHIP_MAGIC: &[u8; 8] = b"APPMEMB1";

/// Membership operation encoded in a version-1 event.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum MembershipEventKind {
    /// Establishment genesis, signed by the initial administrator key.
    Genesis = 1,
    /// Admit a new operator or administrator after PAKE.
    AdmitDevice = 2,
    /// Revoke an existing device.
    RevokeDevice = 3,
    /// Change an existing device role.
    ChangeRole = 4,
    /// Promote an existing device into the administrator set.
    AddAdmin = 5,
    /// Remove an administrator from the administrator set.
    RemoveAdmin = 6,
    /// Rotate the establishment recovery public key.
    RotateRecovery = 7,
}

impl TryFrom<u8> for MembershipEventKind {
    type Error = MembershipError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::Genesis),
            2 => Ok(Self::AdmitDevice),
            3 => Ok(Self::RevokeDevice),
            4 => Ok(Self::ChangeRole),
            5 => Ok(Self::AddAdmin),
            6 => Ok(Self::RemoveAdmin),
            7 => Ok(Self::RotateRecovery),
            _ => Err(MembershipError::UnsupportedEventKind),
        }
    }
}

/// Role assigned to a registered device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum MembershipRole {
    /// Read-only member.
    Viewer = 0,
    /// Operational member; cannot change administrator membership.
    Operator = 1,
    /// May issue membership events subject to the signature policy.
    Administrator = 2,
}

impl TryFrom<u8> for MembershipRole {
    type Error = MembershipError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::Viewer),
            1 => Ok(Self::Operator),
            2 => Ok(Self::Administrator),
            _ => Err(MembershipError::InvalidRole),
        }
    }
}

/// One actor's latest observed membership-event sequence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MembershipFrontierEntry {
    /// Stable device identifier.
    pub device_id: Vec<u8>,
    /// Highest contiguous actor-local event sequence observed.
    pub sequence: u64,
}

/// One administrator signature attached to a membership event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MembershipSignature {
    /// Device identifier of the signing administrator.
    pub signer_device_id: Vec<u8>,
    /// Fixed-width P-256 ECDSA signature over MembershipEvent::signing_bytes.
    pub signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH],
}

/// Trusted administrator public key at the event's causal frontier.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrustedMembershipKey {
    /// Stable device identifier of the administrator.
    pub device_id: Vec<u8>,
    /// Uncompressed SEC1 P-256 public key.
    pub public_key: [u8; MEMBERSHIP_PUBLIC_KEY_LENGTH],
}

/// Independently provisioned trust root for one establishment's genesis event.
///
/// This value must be created and persisted by the establishment-creation flow,
/// outside the replicated membership log. Never construct it from a peer's
/// untrusted Genesis event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrustedGenesisAnchor {
    workspace_id: Vec<u8>,
    establishment_id: Vec<u8>,
    owner_device_id: Vec<u8>,
    owner_public_key: [u8; MEMBERSHIP_PUBLIC_KEY_LENGTH],
}

impl TrustedGenesisAnchor {
    /// Create an anchor from locally trusted establishment-creation data.
    pub fn new(
        workspace_id: Vec<u8>,
        establishment_id: Vec<u8>,
        owner_device_id: Vec<u8>,
        owner_public_key: [u8; MEMBERSHIP_PUBLIC_KEY_LENGTH],
    ) -> Result<Self, MembershipError> {
        validate_identifier(&workspace_id)?;
        validate_identifier(&establishment_id)?;
        validate_identifier(&owner_device_id)?;
        VerifyingKey::from_sec1_bytes(&owner_public_key)
            .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
        Ok(Self {
            workspace_id,
            establishment_id,
            owner_device_id,
            owner_public_key,
        })
    }

    /// Workspace identity pinned when the establishment was created.
    pub fn workspace_id(&self) -> &[u8] {
        &self.workspace_id
    }

    /// Establishment identity pinned when the establishment was created.
    pub fn establishment_id(&self) -> &[u8] {
        &self.establishment_id
    }

    /// Owner device identity pinned when the establishment was created.
    pub fn owner_device_id(&self) -> &[u8] {
        &self.owner_device_id
    }

    /// Owner P-256 public key pinned when the establishment was created.
    pub fn owner_public_key(&self) -> &[u8; MEMBERSHIP_PUBLIC_KEY_LENGTH] {
        &self.owner_public_key
    }
}

/// Fields required to construct an unsigned membership event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MembershipEventDraft {
    /// Operation being authorized.
    pub kind: MembershipEventKind,
    /// Workspace identity.
    pub workspace_id: Vec<u8>,
    /// Establishment identity.
    pub establishment_id: Vec<u8>,
    /// Device creating the event.
    pub actor_device_id: Vec<u8>,
    /// Monotonic sequence for this actor.
    pub actor_sequence: u64,
    /// Previous event emitted by this actor, absent only for its first event.
    pub previous_actor_event_id: Option<[u8; 32]>,
    /// Sorted causal frontier observed by the actor.
    pub causal_frontier: Vec<MembershipFrontierEntry>,
    /// Digest of the active administrator set at this frontier.
    pub admin_set_digest: [u8; 32],
    /// Device affected by the event.
    pub target_device_id: Vec<u8>,
    /// Target public key for genesis/admission/admin-add events.
    pub target_public_key: Option<[u8; MEMBERSHIP_PUBLIC_KEY_LENGTH]>,
    /// Separate recovery public key pinned by genesis or recovery rotation.
    pub recovery_public_key: Option<[u8; MEMBERSHIP_PUBLIC_KEY_LENGTH]>,
    /// Target role for genesis/admission/role-change events.
    pub role: Option<MembershipRole>,
    /// Capabilities advertised by the target device.
    pub capabilities: u64,
    /// Hash of the mutually confirmed PAKE transcript for admission events.
    pub pake_transcript_hash: Option<[u8; 32]>,
    /// Unix timestamp in milliseconds.
    pub issued_at_ms: u64,
    /// Bounded human-readable reason; required for revocation/removal.
    pub reason: Vec<u8>,
}

/// Canonical immutable membership event with one or more administrator signatures.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MembershipEvent {
    draft: MembershipEventDraft,
    event_id: [u8; 32],
    recovery_proof_signature: Option<[u8; MEMBERSHIP_SIGNATURE_LENGTH]>,
    signatures: Vec<MembershipSignature>,
}

/// Errors returned by membership event construction, encoding and verification.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipError {
    /// An identifier, reason, frontier or event exceeds its strict bound.
    InvalidLength,
    /// Required identity, sequence, timestamp or digest is missing/zero.
    InvalidField,
    /// The event fields do not match the selected event kind.
    InvalidEventShape,
    /// The event kind is not supported by this protocol version.
    UnsupportedEventKind,
    /// The device role is not supported.
    InvalidRole,
    /// The causal frontier is unsorted, duplicated or inconsistent.
    InvalidFrontier,
    /// The event ID does not match its canonical unsigned payload.
    EventIdMismatch,
    /// The supplied administrator set does not match the event digest.
    AdminSetMismatch,
    /// The signature list is unsorted or contains duplicate signers.
    InvalidSignatureSet,
    /// A signer is not in the supplied active administrator key set.
    UnknownSigner,
    /// A public key or signature cannot be decoded.
    InvalidKeyOrSignature,
    /// A signature does not authenticate the canonical event.
    InvalidSignature,
    /// The event does not contain the required number of valid signatures.
    InsufficientSignatures,
    /// Genesis/recovery rotation lacks proof of possession of its recovery key.
    RecoveryProofRequired,
    /// The encoded event is truncated, malformed or has trailing bytes.
    InvalidEncoding,
    /// The genesis event does not match the independently trusted owner anchor.
    TrustedGenesisMismatch,
}

/// Compute the required signature count for the v1 policy.
///
/// The caller supplies the administrator count at the event's causal frontier.
/// Admission/revocation/role events require one administrator; genesis requires
/// one; adding/removing an administrator or rotating recovery requires a strict
/// majority. For removal of an administrator, pass the count excluding the target.
pub fn required_membership_signatures(
    kind: MembershipEventKind,
    active_admin_count: usize,
) -> Result<usize, MembershipError> {
    if active_admin_count == 0 {
        return Err(MembershipError::InsufficientSignatures);
    }
    if active_admin_count > MAX_MEMBERSHIP_SIGNATURES {
        return Err(MembershipError::InvalidLength);
    }
    Ok(match kind {
        MembershipEventKind::Genesis => 1,
        MembershipEventKind::AddAdmin
        | MembershipEventKind::RemoveAdmin
        | MembershipEventKind::RotateRecovery => active_admin_count / 2 + 1,
        MembershipEventKind::AdmitDevice
        | MembershipEventKind::RevokeDevice
        | MembershipEventKind::ChangeRole => 1,
    })
}

/// Compute the canonical digest of an active administrator key set.
pub fn membership_admin_set_digest(
    keys: &[TrustedMembershipKey],
) -> Result<[u8; 32], MembershipError> {
    if keys.is_empty() || keys.len() > MAX_MEMBERSHIP_SIGNATURES {
        return Err(MembershipError::InvalidLength);
    }
    let mut sorted = keys.to_vec();
    sorted.sort_by(|left, right| left.device_id.cmp(&right.device_id));
    for (index, left) in sorted.iter().enumerate() {
        for right in sorted.iter().skip(index + 1) {
            if left.device_id == right.device_id || left.public_key == right.public_key {
                return Err(MembershipError::InvalidSignatureSet);
            }
        }
    }
    let mut bytes = Vec::new();
    append_bytes(&mut bytes, MEMBERSHIP_MAGIC)?;
    append_u16(&mut bytes, MEMBERSHIP_PROTOCOL_VERSION);
    append_u16(&mut bytes, sorted.len() as u16);
    for key in sorted {
        validate_identifier(&key.device_id)?;
        VerifyingKey::from_sec1_bytes(&key.public_key)
            .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
        append_bytes_u16(&mut bytes, &key.device_id)?;
        append_bytes(&mut bytes, &key.public_key)?;
    }
    Ok(hash32(&bytes))
}

impl MembershipEvent {
    /// Verify that this event is the genesis authorized by an independently
    /// provisioned establishment owner anchor.
    ///
    /// The anchor must come from local establishment creation or an already
    /// authenticated recovery process, never from this replicated event log.
    /// This verifies scope, owner identity/key, the singleton initial admin set,
    /// the owner's event signature and recovery-key proof of possession.
    pub fn verify_trusted_genesis(
        &self,
        anchor: &TrustedGenesisAnchor,
    ) -> Result<usize, MembershipError> {
        let draft = &self.draft;
        if draft.kind != MembershipEventKind::Genesis
            || draft.workspace_id != anchor.workspace_id
            || draft.establishment_id != anchor.establishment_id
            || draft.actor_device_id != anchor.owner_device_id
            || draft.target_device_id != anchor.owner_device_id
            || draft.target_public_key.as_ref() != Some(&anchor.owner_public_key)
        {
            return Err(MembershipError::TrustedGenesisMismatch);
        }

        let trusted_owner = [TrustedMembershipKey {
            device_id: anchor.owner_device_id.clone(),
            public_key: anchor.owner_public_key,
        }];
        if membership_admin_set_digest(&trusted_owner)? != draft.admin_set_digest {
            return Err(MembershipError::TrustedGenesisMismatch);
        }
        self.verify_signatures(&trusted_owner)
    }

    /// Construct a canonical unsigned event and compute its stable event ID.
    pub fn from_draft(draft: MembershipEventDraft) -> Result<Self, MembershipError> {
        validate_draft(&draft)?;
        let unsigned = encode_unsigned(&draft)?;
        let event_id = hash32(&unsigned);
        Ok(Self {
            draft,
            event_id,
            recovery_proof_signature: None,
            signatures: Vec::new(),
        })
    }

    /// Return the stable 32-byte event ID.
    pub fn event_id(&self) -> &[u8; 32] {
        &self.event_id
    }

    /// Return the unsigned canonical bytes that platform key providers must sign.
    pub fn signing_bytes(&self) -> Result<Vec<u8>, MembershipError> {
        validate_draft(&self.draft)?;
        let bytes = encode_unsigned(&self.draft)?;
        if hash32(&bytes) != self.event_id {
            return Err(MembershipError::EventIdMismatch);
        }
        Ok(bytes)
    }

    /// Return the event draft fields.
    pub fn draft(&self) -> &MembershipEventDraft {
        &self.draft
    }

    /// Return attached signatures in canonical signer-ID order.
    pub fn signatures(&self) -> &[MembershipSignature] {
        &self.signatures
    }

    /// Return the domain-separated challenge signed by the recovery private key.
    pub fn recovery_proof_bytes(&self) -> Vec<u8> {
        let mut bytes = b"APPMEMB1-RECOVERY-PROOF".to_vec();
        bytes.extend_from_slice(&self.event_id);
        bytes
    }

    /// Return the PAKE-bound target-key proof challenge for an admission event.
    ///
    /// The event ID commits to both device IDs, workspace, establishment,
    /// administrator frontier/digest, target public key, role and capabilities.
    /// The exact mutually confirmed PAKE transcript hash is appended explicitly,
    /// preventing a proof from one enrollment session from being replayed into
    /// another admission event.
    pub fn admission_proof_bytes(&self) -> Result<Vec<u8>, MembershipError> {
        if self.draft.kind != MembershipEventKind::AdmitDevice {
            return Err(MembershipError::InvalidEventShape);
        }
        let transcript_hash = self
            .draft
            .pake_transcript_hash
            .ok_or(MembershipError::InvalidEventShape)?;
        let mut bytes = b"APPMEMB1-ADMISSION-POP".to_vec();
        append_u16(&mut bytes, MEMBERSHIP_PROTOCOL_VERSION);
        append_bytes(&mut bytes, &self.event_id)?;
        append_bytes(&mut bytes, &transcript_hash)?;
        Ok(bytes)
    }

    fn has_admission_target_proof(&self) -> bool {
        self.draft.kind != MembershipEventKind::AdmitDevice
            || self
                .signatures
                .iter()
                .any(|signature| signature.signer_device_id == self.draft.target_device_id)
    }

    /// Attach proof of possession of the recovery private key.
    pub fn with_recovery_proof(
        mut self,
        signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH],
    ) -> Result<Self, MembershipError> {
        if !matches!(
            self.draft.kind,
            MembershipEventKind::Genesis | MembershipEventKind::RotateRecovery
        ) || self.draft.recovery_public_key.is_none()
            || self.recovery_proof_signature.is_some()
        {
            return Err(MembershipError::InvalidEventShape);
        }
        let parsed = Signature::from_slice(&signature)
            .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
        self.recovery_proof_signature = Some(parsed.normalize_s().to_bytes().into());
        Ok(self)
    }

    /// Attach one fixed-width signature and retain canonical signer ordering.
    pub fn with_signature(
        mut self,
        signer_device_id: Vec<u8>,
        signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH],
    ) -> Result<Self, MembershipError> {
        validate_identifier(&signer_device_id)?;
        if self
            .signatures
            .iter()
            .any(|item| item.signer_device_id == signer_device_id)
        {
            return Err(MembershipError::InvalidSignatureSet);
        }
        let parsed = Signature::from_slice(&signature)
            .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
        self.signatures.push(MembershipSignature {
            signer_device_id,
            signature: parsed.normalize_s().to_bytes().into(),
        });
        self.signatures
            .sort_by(|left, right| left.signer_device_id.cmp(&right.signer_device_id));
        if self.signatures.len() > MAX_MEMBERSHIP_SIGNATURES {
            return Err(MembershipError::InvalidLength);
        }
        Ok(self)
    }

    /// Verify attached signatures against the complete active administrator set
    /// at the event's causal frontier and derive the event-kind quorum from
    /// that set. For administrator removal, the target is excluded from the quorum
    /// count while trusted_keys retains the full pre-removal administrator set.
    pub fn verify_signatures(
        &self,
        trusted_keys: &[TrustedMembershipKey],
    ) -> Result<usize, MembershipError> {
        if trusted_keys.is_empty() {
            return Err(MembershipError::InsufficientSignatures);
        }
        let active_admin_count = if self.draft.kind == MembershipEventKind::RemoveAdmin {
            trusted_keys
                .len()
                .checked_sub(1)
                .ok_or(MembershipError::InsufficientSignatures)?
        } else {
            trusted_keys.len()
        };
        if matches!(
            self.draft.kind,
            MembershipEventKind::Genesis | MembershipEventKind::RotateRecovery
        ) {
            let recovery_public_key = self
                .draft
                .recovery_public_key
                .as_ref()
                .ok_or(MembershipError::RecoveryProofRequired)?;
            if self.draft.kind == MembershipEventKind::RotateRecovery
                && trusted_keys
                    .iter()
                    .any(|key| key.public_key == *recovery_public_key)
            {
                return Err(MembershipError::InvalidEventShape);
            }
            let recovery_proof = self
                .recovery_proof_signature
                .as_ref()
                .ok_or(MembershipError::RecoveryProofRequired)?;
            let recovery_key = VerifyingKey::from_sec1_bytes(recovery_public_key)
                .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
            let recovery_signature = Signature::from_slice(recovery_proof)
                .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
            if recovery_signature.clone().normalize_s() != recovery_signature {
                return Err(MembershipError::InvalidSignature);
            }
            recovery_key
                .verify(&self.recovery_proof_bytes(), &recovery_signature)
                .map_err(|_| MembershipError::RecoveryProofRequired)?;
        }
        let required_signatures =
            required_membership_signatures(self.draft.kind, active_admin_count)?;
        if membership_admin_set_digest(trusted_keys)? != self.draft.admin_set_digest {
            return Err(MembershipError::AdminSetMismatch);
        }
        if matches!(
            self.draft.kind,
            MembershipEventKind::AdmitDevice | MembershipEventKind::AddAdmin
        ) && self
            .draft
            .target_public_key
            .as_ref()
            .is_some_and(|target_key| trusted_keys.iter().any(|key| key.public_key == *target_key))
        {
            return Err(MembershipError::InvalidEventShape);
        }
        let target_admin_key = trusted_keys
            .iter()
            .find(|key| key.device_id == self.draft.target_device_id);
        let target_is_admin = target_admin_key.is_some();
        if self.draft.kind == MembershipEventKind::Genesis
            && target_admin_key.map(|key| key.public_key) != self.draft.target_public_key
        {
            return Err(MembershipError::InvalidEventShape);
        }
        match self.draft.kind {
            MembershipEventKind::AdmitDevice
            | MembershipEventKind::RevokeDevice
            | MembershipEventKind::ChangeRole
            | MembershipEventKind::AddAdmin
                if target_is_admin =>
            {
                return Err(MembershipError::InvalidEventShape);
            }
            MembershipEventKind::RemoveAdmin if !target_is_admin => {
                return Err(MembershipError::InvalidEventShape);
            }
            _ => {}
        }
        let eligible_keys = trusted_keys
            .iter()
            .filter(|key| {
                self.draft.kind != MembershipEventKind::RemoveAdmin
                    || key.device_id != self.draft.target_device_id
            })
            .collect::<Vec<_>>();
        if required_signatures > eligible_keys.len() {
            return Err(MembershipError::InsufficientSignatures);
        }
        let bytes = self.signing_bytes()?;
        validate_signature_order(&self.signatures)?;
        if !self
            .signatures
            .iter()
            .any(|signature| signature.signer_device_id == self.draft.actor_device_id)
        {
            return Err(MembershipError::InvalidSignatureSet);
        }
        let mut verified = 0usize;
        let mut target_proof_verified = false;
        for signature in &self.signatures {
            let parsed = Signature::from_slice(&signature.signature)
                .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
            if parsed.clone().normalize_s() != parsed {
                return Err(MembershipError::InvalidSignature);
            }

            if self.draft.kind == MembershipEventKind::AdmitDevice
                && signature.signer_device_id == self.draft.target_device_id
            {
                if target_proof_verified {
                    return Err(MembershipError::InvalidSignatureSet);
                }
                let target_public_key = self
                    .draft
                    .target_public_key
                    .as_ref()
                    .ok_or(MembershipError::InvalidEventShape)?;
                let target_key = VerifyingKey::from_sec1_bytes(target_public_key)
                    .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
                target_key
                    .verify(&self.admission_proof_bytes()?, &parsed)
                    .map_err(|_| MembershipError::InvalidSignature)?;
                target_proof_verified = true;
                continue;
            }

            let trusted = eligible_keys
                .iter()
                .find(|key| key.device_id == signature.signer_device_id)
                .ok_or(MembershipError::UnknownSigner)?;
            let key = VerifyingKey::from_sec1_bytes(&trusted.public_key)
                .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
            key.verify(&bytes, &parsed)
                .map_err(|_| MembershipError::InvalidSignature)?;
            verified += 1;
        }
        if self.draft.kind == MembershipEventKind::AdmitDevice && !target_proof_verified {
            return Err(MembershipError::InvalidSignatureSet);
        }
        if verified < required_signatures {
            return Err(MembershipError::InsufficientSignatures);
        }
        Ok(verified)
    }

    /// Encode the canonical unsigned event, stable event ID and sorted signatures.
    pub fn encode(&self) -> Result<Vec<u8>, MembershipError> {
        let mut bytes = self.signing_bytes()?;
        validate_signature_order(&self.signatures)?;
        if self.signatures.is_empty()
            || !self
                .signatures
                .iter()
                .any(|signature| signature.signer_device_id == self.draft.actor_device_id)
            || !self.has_admission_target_proof()
        {
            return Err(MembershipError::InvalidSignatureSet);
        }
        if matches!(
            self.draft.kind,
            MembershipEventKind::Genesis | MembershipEventKind::RotateRecovery
        ) != self.recovery_proof_signature.is_some()
        {
            return Err(MembershipError::RecoveryProofRequired);
        }
        append_bytes(&mut bytes, &self.event_id)?;
        match self.recovery_proof_signature.as_ref() {
            Some(signature) => {
                bytes.push(1);
                append_bytes(&mut bytes, signature)?;
            }
            None => bytes.push(0),
        }
        append_u16(&mut bytes, self.signatures.len() as u16);
        for signature in &self.signatures {
            append_bytes_u16(&mut bytes, &signature.signer_device_id)?;
            append_bytes(&mut bytes, &signature.signature)?;
        }
        if bytes.len() > MAX_MEMBERSHIP_EVENT_LENGTH {
            return Err(MembershipError::InvalidLength);
        }
        Ok(bytes)
    }

    /// Return the canonical complete event envelope, including recovery proof
    /// and the exact sorted administrator-signature set.
    ///
    /// Unlike encode(), this structural identity method permits an empty signature
    /// set so the DAG analyzer can inspect unsigned test fixtures. Replicated events
    /// must still pass encode() and historical signature verification. Two envelopes
    /// with the same unsigned event ID but different proof/signature bytes are not
    /// interchangeable and are treated as equivocation by the ledger.
    pub fn canonical_envelope_bytes(&self) -> Result<Vec<u8>, MembershipError> {
        let mut bytes = self.signing_bytes()?;
        validate_signature_order(&self.signatures)?;
        append_bytes(&mut bytes, &self.event_id)?;
        match self.recovery_proof_signature.as_ref() {
            Some(signature) => {
                bytes.push(1);
                append_bytes(&mut bytes, signature)?;
            }
            None => bytes.push(0),
        }
        append_u16(&mut bytes, self.signatures.len() as u16);
        for signature in &self.signatures {
            append_bytes_u16(&mut bytes, &signature.signer_device_id)?;
            append_bytes(&mut bytes, &signature.signature)?;
        }
        if bytes.len() > MAX_MEMBERSHIP_EVENT_LENGTH {
            return Err(MembershipError::InvalidLength);
        }
        Ok(bytes)
    }

    /// Decode and fully validate an untrusted canonical membership event.
    pub fn decode(wire: &[u8]) -> Result<Self, MembershipError> {
        if wire.len() > MAX_MEMBERSHIP_EVENT_LENGTH {
            return Err(MembershipError::InvalidLength);
        }
        let mut cursor = 0usize;
        if take(wire, &mut cursor, MEMBERSHIP_MAGIC.len())? != MEMBERSHIP_MAGIC {
            return Err(MembershipError::InvalidEncoding);
        }
        let version = read_u16(wire, &mut cursor)?;
        if version != MEMBERSHIP_PROTOCOL_VERSION {
            return Err(MembershipError::InvalidEncoding);
        }
        let kind = MembershipEventKind::try_from(take(wire, &mut cursor, 1)?[0])?;
        let workspace_id = read_bytes_u16(wire, &mut cursor, MAX_MEMBERSHIP_ID_LENGTH)?;
        let establishment_id = read_bytes_u16(wire, &mut cursor, MAX_MEMBERSHIP_ID_LENGTH)?;
        let actor_device_id = read_bytes_u16(wire, &mut cursor, MAX_MEMBERSHIP_ID_LENGTH)?;
        let actor_sequence = read_u64(wire, &mut cursor)?;
        let previous_actor_event_id = read_optional_32(wire, &mut cursor)?;
        let frontier_count = read_u16(wire, &mut cursor)? as usize;
        if frontier_count > MAX_MEMBERSHIP_FRONTIER_ENTRIES {
            return Err(MembershipError::InvalidLength);
        }
        let mut causal_frontier = Vec::with_capacity(frontier_count);
        for _ in 0..frontier_count {
            causal_frontier.push(MembershipFrontierEntry {
                device_id: read_bytes_u16(wire, &mut cursor, MAX_MEMBERSHIP_ID_LENGTH)?,
                sequence: read_u64(wire, &mut cursor)?,
            });
        }
        let mut admin_set_digest = [0u8; 32];
        admin_set_digest.copy_from_slice(take(wire, &mut cursor, 32)?);
        let target_device_id = read_bytes_u16(wire, &mut cursor, MAX_MEMBERSHIP_ID_LENGTH)?;
        let target_public_key =
            read_optional_fixed::<MEMBERSHIP_PUBLIC_KEY_LENGTH>(wire, &mut cursor)?;
        let recovery_public_key =
            read_optional_fixed::<MEMBERSHIP_PUBLIC_KEY_LENGTH>(wire, &mut cursor)?;
        let role = match take(wire, &mut cursor, 1)?[0] {
            0 => None,
            value => Some(MembershipRole::try_from(value - 1)?),
        };
        let capabilities = read_u64(wire, &mut cursor)?;
        let pake_transcript_hash = read_optional_32(wire, &mut cursor)?;
        let issued_at_ms = read_u64(wire, &mut cursor)?;
        let reason = read_bytes_u16_allow_empty(wire, &mut cursor, MAX_MEMBERSHIP_REASON_LENGTH)?;
        let draft = MembershipEventDraft {
            kind,
            workspace_id,
            establishment_id,
            actor_device_id,
            actor_sequence,
            previous_actor_event_id,
            causal_frontier,
            admin_set_digest,
            target_device_id,
            target_public_key,
            recovery_public_key,
            role,
            capabilities,
            pake_transcript_hash,
            issued_at_ms,
            reason,
        };
        let event = Self::from_draft(draft)?;
        let mut event_id = [0u8; 32];
        event_id.copy_from_slice(take(wire, &mut cursor, 32)?);
        if event.event_id != event_id {
            return Err(MembershipError::EventIdMismatch);
        }
        let recovery_proof_signature = match take(wire, &mut cursor, 1)?[0] {
            0 => None,
            1 => {
                let mut signature = [0u8; MEMBERSHIP_SIGNATURE_LENGTH];
                signature.copy_from_slice(take(wire, &mut cursor, MEMBERSHIP_SIGNATURE_LENGTH)?);
                Some(signature)
            }
            _ => return Err(MembershipError::InvalidEncoding),
        };
        if recovery_proof_signature.is_some()
            && !matches!(
                kind,
                MembershipEventKind::Genesis | MembershipEventKind::RotateRecovery
            )
        {
            return Err(MembershipError::InvalidEncoding);
        }
        let signature_count = read_u16(wire, &mut cursor)? as usize;
        if signature_count > MAX_MEMBERSHIP_SIGNATURES {
            return Err(MembershipError::InvalidLength);
        }
        let mut signatures = Vec::with_capacity(signature_count);
        for _ in 0..signature_count {
            let signer_device_id = read_bytes_u16(wire, &mut cursor, MAX_MEMBERSHIP_ID_LENGTH)?;
            let mut signature = [0u8; MEMBERSHIP_SIGNATURE_LENGTH];
            signature.copy_from_slice(take(wire, &mut cursor, MEMBERSHIP_SIGNATURE_LENGTH)?);
            signatures.push(MembershipSignature {
                signer_device_id,
                signature,
            });
        }
        if cursor != wire.len() {
            return Err(MembershipError::InvalidEncoding);
        }
        validate_signature_order(&signatures)?;
        if signatures.is_empty()
            || !signatures
                .iter()
                .any(|signature| signature.signer_device_id == event.draft.actor_device_id)
        {
            return Err(MembershipError::InvalidSignatureSet);
        }
        if matches!(
            kind,
            MembershipEventKind::Genesis | MembershipEventKind::RotateRecovery
        ) != recovery_proof_signature.is_some()
        {
            return Err(MembershipError::RecoveryProofRequired);
        }
        Ok(Self {
            draft: event.draft,
            event_id,
            recovery_proof_signature,
            signatures,
        })
    }
}

fn validate_draft(draft: &MembershipEventDraft) -> Result<(), MembershipError> {
    validate_identifier(&draft.workspace_id)?;
    validate_identifier(&draft.establishment_id)?;
    validate_identifier(&draft.actor_device_id)?;
    validate_identifier(&draft.target_device_id)?;
    if draft.actor_sequence == 0
        || draft.issued_at_ms == 0
        || draft.admin_set_digest.iter().all(|byte| *byte == 0)
        || draft.reason.len() > MAX_MEMBERSHIP_REASON_LENGTH
        || draft.causal_frontier.len() > MAX_MEMBERSHIP_FRONTIER_ENTRIES
        || draft.capabilities & !MEMBERSHIP_SUPPORTED_CAPABILITIES != 0
        || (draft.actor_sequence == 1 && draft.previous_actor_event_id.is_some())
        || (draft.actor_sequence > 1 && draft.previous_actor_event_id.is_none())
    {
        return Err(MembershipError::InvalidField);
    }
    let mut previous: Option<&[u8]> = None;
    let mut actor_frontier_sequence = None;
    for entry in &draft.causal_frontier {
        validate_identifier(&entry.device_id)?;
        if entry.sequence == 0
            || previous.is_some_and(|value| value >= entry.device_id.as_slice())
            || (entry.device_id == draft.actor_device_id && entry.sequence >= draft.actor_sequence)
        {
            return Err(MembershipError::InvalidFrontier);
        }
        if entry.device_id == draft.actor_device_id {
            actor_frontier_sequence = Some(entry.sequence);
        }
        previous = Some(&entry.device_id);
    }
    if draft.actor_sequence > 1 && actor_frontier_sequence != Some(draft.actor_sequence - 1) {
        return Err(MembershipError::InvalidFrontier);
    }
    if let Some(public_key) = draft.target_public_key.as_ref() {
        VerifyingKey::from_sec1_bytes(public_key)
            .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
    }
    if let Some(public_key) = draft.recovery_public_key.as_ref() {
        VerifyingKey::from_sec1_bytes(public_key)
            .map_err(|_| MembershipError::InvalidKeyOrSignature)?;
    }
    let requires_recovery_key = matches!(
        draft.kind,
        MembershipEventKind::Genesis | MembershipEventKind::RotateRecovery
    );
    if requires_recovery_key != draft.recovery_public_key.is_some() {
        return Err(MembershipError::InvalidField);
    }
    if draft.kind == MembershipEventKind::Genesis
        && draft.target_public_key == draft.recovery_public_key
    {
        return Err(MembershipError::InvalidEventShape);
    }
    let target_is_device = matches!(
        draft.kind,
        MembershipEventKind::Genesis
            | MembershipEventKind::AdmitDevice
            | MembershipEventKind::AddAdmin
    );
    if (target_is_device && (draft.target_public_key.is_none() || draft.capabilities == 0))
        || (!target_is_device && draft.capabilities != 0)
    {
        return Err(MembershipError::InvalidField);
    }
    let target_is_actor = draft.target_device_id == draft.actor_device_id;
    match draft.kind {
        MembershipEventKind::Genesis => {
            if !target_is_actor
                || draft.actor_sequence != 1
                || draft.previous_actor_event_id.is_some()
                || !draft.causal_frontier.is_empty()
                || draft.target_public_key.is_none()
                || draft.role != Some(MembershipRole::Administrator)
                || draft.pake_transcript_hash.is_some()
            {
                return Err(MembershipError::InvalidEventShape);
            }
        }
        MembershipEventKind::AdmitDevice => {
            if target_is_actor
                || draft.target_public_key.is_none()
                || draft.pake_transcript_hash.is_none()
                || !matches!(
                    draft.role,
                    Some(MembershipRole::Viewer | MembershipRole::Operator)
                )
            {
                return Err(MembershipError::InvalidEventShape);
            }
        }
        MembershipEventKind::AddAdmin => {
            if target_is_actor
                || draft.target_public_key.is_none()
                || draft.pake_transcript_hash.is_some()
                || draft.role != Some(MembershipRole::Administrator)
            {
                return Err(MembershipError::InvalidEventShape);
            }
        }
        MembershipEventKind::RevokeDevice => {
            if target_is_actor
                || draft.target_public_key.is_some()
                || draft.role.is_some()
                || draft.pake_transcript_hash.is_some()
                || draft.reason.is_empty()
            {
                return Err(MembershipError::InvalidEventShape);
            }
        }
        MembershipEventKind::RemoveAdmin => {
            if target_is_actor
                || draft.target_public_key.is_some()
                || draft.role != Some(MembershipRole::Operator)
                || draft.pake_transcript_hash.is_some()
                || draft.reason.is_empty()
            {
                return Err(MembershipError::InvalidEventShape);
            }
        }
        MembershipEventKind::ChangeRole => {
            if target_is_actor
                || draft.target_public_key.is_some()
                || !matches!(
                    draft.role,
                    Some(MembershipRole::Viewer | MembershipRole::Operator)
                )
                || draft.pake_transcript_hash.is_some()
            {
                return Err(MembershipError::InvalidEventShape);
            }
        }
        MembershipEventKind::RotateRecovery => {
            if target_is_actor
                || draft.target_public_key.is_some()
                || draft.role.is_some()
                || draft.pake_transcript_hash.is_some()
                || draft.reason.is_empty()
            {
                return Err(MembershipError::InvalidEventShape);
            }
        }
    }
    Ok(())
}

fn encode_unsigned(draft: &MembershipEventDraft) -> Result<Vec<u8>, MembershipError> {
    validate_draft(draft)?;
    let mut bytes = Vec::new();
    append_bytes(&mut bytes, MEMBERSHIP_MAGIC)?;
    append_u16(&mut bytes, MEMBERSHIP_PROTOCOL_VERSION);
    bytes.push(draft.kind as u8);
    append_bytes_u16(&mut bytes, &draft.workspace_id)?;
    append_bytes_u16(&mut bytes, &draft.establishment_id)?;
    append_bytes_u16(&mut bytes, &draft.actor_device_id)?;
    append_u64(&mut bytes, draft.actor_sequence);
    append_optional_32(&mut bytes, draft.previous_actor_event_id);
    append_u16(&mut bytes, draft.causal_frontier.len() as u16);
    for entry in &draft.causal_frontier {
        append_bytes_u16(&mut bytes, &entry.device_id)?;
        append_u64(&mut bytes, entry.sequence);
    }
    append_bytes(&mut bytes, &draft.admin_set_digest)?;
    append_bytes_u16(&mut bytes, &draft.target_device_id)?;
    append_optional_fixed(&mut bytes, draft.target_public_key.as_ref());
    append_optional_fixed(&mut bytes, draft.recovery_public_key.as_ref());
    bytes.push(draft.role.map_or(0, |role| role as u8 + 1));
    append_u64(&mut bytes, draft.capabilities);
    append_optional_32(&mut bytes, draft.pake_transcript_hash);
    append_u64(&mut bytes, draft.issued_at_ms);
    append_bytes_u16(&mut bytes, &draft.reason)?;
    if bytes.len() > MAX_MEMBERSHIP_EVENT_LENGTH {
        return Err(MembershipError::InvalidLength);
    }
    Ok(bytes)
}

fn validate_signature_order(signatures: &[MembershipSignature]) -> Result<(), MembershipError> {
    if signatures.len() > MAX_MEMBERSHIP_SIGNATURES {
        return Err(MembershipError::InvalidLength);
    }
    for signature in signatures {
        validate_identifier(&signature.signer_device_id)?;
    }
    if signatures
        .windows(2)
        .any(|pair| pair[0].signer_device_id >= pair[1].signer_device_id)
    {
        return Err(MembershipError::InvalidSignatureSet);
    }
    Ok(())
}

fn validate_identifier(value: &[u8]) -> Result<(), MembershipError> {
    if value.is_empty() || value.len() > MAX_MEMBERSHIP_ID_LENGTH {
        return Err(MembershipError::InvalidLength);
    }
    Ok(())
}

fn hash32(bytes: &[u8]) -> [u8; 32] {
    let digest = Blake2s256::digest(bytes);
    let mut output = [0u8; 32];
    output.copy_from_slice(&digest);
    output
}

fn append_bytes(output: &mut Vec<u8>, value: &[u8]) -> Result<(), MembershipError> {
    output.extend_from_slice(value);
    if output.len() > MAX_MEMBERSHIP_EVENT_LENGTH {
        return Err(MembershipError::InvalidLength);
    }
    Ok(())
}

fn append_u16(output: &mut Vec<u8>, value: u16) {
    output.extend_from_slice(&value.to_be_bytes());
}

fn append_u64(output: &mut Vec<u8>, value: u64) {
    output.extend_from_slice(&value.to_be_bytes());
}

fn append_bytes_u16(output: &mut Vec<u8>, value: &[u8]) -> Result<(), MembershipError> {
    let length = u16::try_from(value.len()).map_err(|_| MembershipError::InvalidLength)?;
    append_u16(output, length);
    append_bytes(output, value)
}

fn append_optional_32(output: &mut Vec<u8>, value: Option<[u8; 32]>) {
    match value {
        Some(bytes) => {
            output.push(1);
            output.extend_from_slice(&bytes);
        }
        None => output.push(0),
    }
}

fn append_optional_fixed<const N: usize>(output: &mut Vec<u8>, value: Option<&[u8; N]>) {
    match value {
        Some(bytes) => {
            output.push(1);
            output.extend_from_slice(bytes);
        }
        None => output.push(0),
    }
}

fn take<'a>(
    wire: &'a [u8],
    cursor: &mut usize,
    length: usize,
) -> Result<&'a [u8], MembershipError> {
    let end = cursor
        .checked_add(length)
        .ok_or(MembershipError::InvalidEncoding)?;
    let value = wire
        .get(*cursor..end)
        .ok_or(MembershipError::InvalidEncoding)?;
    *cursor = end;
    Ok(value)
}

fn read_u16(wire: &[u8], cursor: &mut usize) -> Result<u16, MembershipError> {
    Ok(u16::from_be_bytes(
        take(wire, cursor, 2)?
            .try_into()
            .map_err(|_| MembershipError::InvalidEncoding)?,
    ))
}

fn read_u64(wire: &[u8], cursor: &mut usize) -> Result<u64, MembershipError> {
    Ok(u64::from_be_bytes(
        take(wire, cursor, 8)?
            .try_into()
            .map_err(|_| MembershipError::InvalidEncoding)?,
    ))
}

fn read_bytes_u16_allow_empty(
    wire: &[u8],
    cursor: &mut usize,
    maximum: usize,
) -> Result<Vec<u8>, MembershipError> {
    let length = read_u16(wire, cursor)? as usize;
    if length > maximum {
        return Err(MembershipError::InvalidLength);
    }
    Ok(take(wire, cursor, length)?.to_vec())
}

fn read_bytes_u16(
    wire: &[u8],
    cursor: &mut usize,
    maximum: usize,
) -> Result<Vec<u8>, MembershipError> {
    let length = read_u16(wire, cursor)? as usize;
    if length == 0 || length > maximum {
        return Err(MembershipError::InvalidLength);
    }
    Ok(take(wire, cursor, length)?.to_vec())
}

fn read_optional_32(wire: &[u8], cursor: &mut usize) -> Result<Option<[u8; 32]>, MembershipError> {
    match take(wire, cursor, 1)?[0] {
        0 => Ok(None),
        1 => {
            let mut value = [0u8; 32];
            value.copy_from_slice(take(wire, cursor, 32)?);
            Ok(Some(value))
        }
        _ => Err(MembershipError::InvalidEncoding),
    }
}

fn read_optional_fixed<const N: usize>(
    wire: &[u8],
    cursor: &mut usize,
) -> Result<Option<[u8; N]>, MembershipError> {
    match take(wire, cursor, 1)?[0] {
        0 => Ok(None),
        1 => {
            let mut value = [0u8; N];
            value.copy_from_slice(take(wire, cursor, N)?);
            Ok(Some(value))
        }
        _ => Err(MembershipError::InvalidEncoding),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;
    use p256::ecdsa::{signature::Signer, SigningKey};

    fn signing_key(seed: u8) -> SigningKey {
        SigningKey::from_slice(&[seed; 32]).unwrap()
    }

    fn high_s_signature(signature: &Signature) -> Signature {
        // P-256 group order, big-endian. Replacing s with n-s creates the
        // mathematically equivalent but non-canonical high-S ECDSA form.
        const ORDER: [u8; 32] = [
            0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xbc, 0xe6, 0xfa, 0xad, 0xa7, 0x17, 0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2,
            0xfc, 0x63, 0x25, 0x51,
        ];
        let canonical = signature.clone().normalize_s();
        let mut bytes: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = canonical.to_bytes().into();
        let mut borrow = 0i16;
        for index in (0..32).rev() {
            let difference = ORDER[index] as i16 - bytes[32 + index] as i16 - borrow;
            if difference < 0 {
                bytes[32 + index] = (difference + 256) as u8;
                borrow = 1;
            } else {
                bytes[32 + index] = difference as u8;
                borrow = 0;
            }
        }
        assert_eq!(borrow, 0);
        Signature::from_slice(&bytes).unwrap()
    }

    fn public_key(key: &SigningKey) -> [u8; MEMBERSHIP_PUBLIC_KEY_LENGTH] {
        key.verifying_key()
            .to_sec1_point(false)
            .as_bytes()
            .try_into()
            .unwrap()
    }

    fn genesis_draft(
        public_key: [u8; MEMBERSHIP_PUBLIC_KEY_LENGTH],
        recovery_public_key: [u8; MEMBERSHIP_PUBLIC_KEY_LENGTH],
    ) -> MembershipEventDraft {
        let trusted = [TrustedMembershipKey {
            device_id: b"device-root".to_vec(),
            public_key,
        }];
        MembershipEventDraft {
            kind: MembershipEventKind::Genesis,
            workspace_id: b"workspace-1".to_vec(),
            establishment_id: b"establishment-1".to_vec(),
            actor_device_id: b"device-root".to_vec(),
            actor_sequence: 1,
            previous_actor_event_id: None,
            causal_frontier: Vec::new(),
            admin_set_digest: membership_admin_set_digest(&trusted).unwrap(),
            target_device_id: b"device-root".to_vec(),
            target_public_key: Some(public_key),
            recovery_public_key: Some(recovery_public_key),
            role: Some(MembershipRole::Administrator),
            capabilities: MEMBERSHIP_SUPPORTED_CAPABILITIES,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_000,
            reason: Vec::new(),
        }
    }

    #[test]
    fn admission_requires_target_key_proof_bound_to_the_exact_event_and_pake_transcript() {
        let administrator = signing_key(51);
        let target = signing_key(52);
        let recovery = signing_key(53);
        let admin_public = public_key(&administrator);
        let target_public = public_key(&target);
        let trusted = [TrustedMembershipKey {
            device_id: b"device-root".to_vec(),
            public_key: admin_public,
        }];

        let mut draft = genesis_draft(admin_public, public_key(&recovery));
        draft.kind = MembershipEventKind::AdmitDevice;
        draft.actor_sequence = 2;
        draft.previous_actor_event_id = Some([9; 32]);
        draft.causal_frontier = vec![MembershipFrontierEntry {
            device_id: b"device-root".to_vec(),
            sequence: 1,
        }];
        draft.target_device_id = b"device-new".to_vec();
        draft.target_public_key = Some(target_public);
        draft.recovery_public_key = None;
        draft.role = Some(MembershipRole::Operator);
        draft.pake_transcript_hash = Some([17; 32]);

        let unsigned = MembershipEvent::from_draft(draft.clone()).unwrap();
        let target_signature: Signature = target.sign(&unsigned.admission_proof_bytes().unwrap());
        let target_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] =
            target_signature.to_bytes().into();
        let event = unsigned
            .with_signature(b"device-new".to_vec(), target_signature)
            .unwrap();
        let admin_signature: Signature = administrator.sign(&event.signing_bytes().unwrap());
        let admin_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = admin_signature.to_bytes().into();
        let event = event
            .with_signature(b"device-root".to_vec(), admin_signature)
            .unwrap();

        assert_eq!(event.verify_signatures(&trusted).unwrap(), 1);
        let encoded = event.encode().unwrap();
        let decoded = MembershipEvent::decode(&encoded).unwrap();
        assert_eq!(decoded, event);
        assert_eq!(decoded.verify_signatures(&trusted).unwrap(), 1);
    }

    #[test]
    fn admission_rejects_wrong_target_key_and_replayed_pake_transcript_proofs() {
        let administrator = signing_key(61);
        let target = signing_key(62);
        let wrong_target = signing_key(63);
        let recovery = signing_key(64);
        let admin_public = public_key(&administrator);
        let target_public = public_key(&target);
        let trusted = [TrustedMembershipKey {
            device_id: b"device-root".to_vec(),
            public_key: admin_public,
        }];

        let mut draft = genesis_draft(admin_public, public_key(&recovery));
        draft.kind = MembershipEventKind::AdmitDevice;
        draft.actor_sequence = 2;
        draft.previous_actor_event_id = Some([10; 32]);
        draft.causal_frontier = vec![MembershipFrontierEntry {
            device_id: b"device-root".to_vec(),
            sequence: 1,
        }];
        draft.target_device_id = b"device-new".to_vec();
        draft.target_public_key = Some(target_public);
        draft.recovery_public_key = None;
        draft.role = Some(MembershipRole::Operator);
        draft.pake_transcript_hash = Some([21; 32]);

        let event = MembershipEvent::from_draft(draft.clone()).unwrap();
        let wrong_key_signature: Signature =
            wrong_target.sign(&event.admission_proof_bytes().unwrap());
        let wrong_key_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] =
            wrong_key_signature.to_bytes().into();
        let event = event
            .with_signature(b"device-new".to_vec(), wrong_key_signature)
            .unwrap();
        let admin_signature: Signature = administrator.sign(&event.signing_bytes().unwrap());
        let admin_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = admin_signature.to_bytes().into();
        let event = event
            .with_signature(b"device-root".to_vec(), admin_signature)
            .unwrap();
        assert_eq!(
            event.verify_signatures(&trusted),
            Err(MembershipError::InvalidSignature)
        );

        let original = MembershipEvent::from_draft(draft).unwrap();
        let replayed_proof: Signature = target.sign(&original.admission_proof_bytes().unwrap());
        let replayed_proof: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = replayed_proof.to_bytes().into();

        let mut changed_draft = original.draft().clone();
        changed_draft.pake_transcript_hash = Some([22; 32]);
        let changed = MembershipEvent::from_draft(changed_draft).unwrap();
        let changed = changed
            .with_signature(b"device-new".to_vec(), replayed_proof)
            .unwrap();
        let admin_signature: Signature = administrator.sign(&changed.signing_bytes().unwrap());
        let admin_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = admin_signature.to_bytes().into();
        let changed = changed
            .with_signature(b"device-root".to_vec(), admin_signature)
            .unwrap();
        assert_eq!(
            changed.verify_signatures(&trusted),
            Err(MembershipError::InvalidSignature)
        );
    }

    #[test]
    fn admission_proof_rejects_mutated_scope_identity_role_capabilities_and_frontier() {
        let administrator = signing_key(81);
        let target = signing_key(82);
        let recovery = signing_key(83);
        let admin_public = public_key(&administrator);
        let target_public = public_key(&target);
        let trusted = [TrustedMembershipKey {
            device_id: b"device-root".to_vec(),
            public_key: admin_public,
        }];

        let mut base = genesis_draft(admin_public, public_key(&recovery));
        base.kind = MembershipEventKind::AdmitDevice;
        base.actor_sequence = 2;
        base.previous_actor_event_id = Some([31; 32]);
        base.causal_frontier = vec![MembershipFrontierEntry {
            device_id: b"device-root".to_vec(),
            sequence: 1,
        }];
        base.target_device_id = b"device-new".to_vec();
        base.target_public_key = Some(target_public);
        base.recovery_public_key = None;
        base.role = Some(MembershipRole::Operator);
        base.pake_transcript_hash = Some([32; 32]);

        let original = MembershipEvent::from_draft(base.clone()).unwrap();
        let proof: Signature = target.sign(&original.admission_proof_bytes().unwrap());
        let proof: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = proof.to_bytes().into();

        fn assert_rejects_mutation(
            mut draft: MembershipEventDraft,
            proof: [u8; MEMBERSHIP_SIGNATURE_LENGTH],
            administrator: &SigningKey,
            trusted: &[TrustedMembershipKey],
            mutate: impl FnOnce(&mut MembershipEventDraft),
        ) {
            mutate(&mut draft);
            let event = MembershipEvent::from_draft(draft.clone()).unwrap();
            let event = event
                .with_signature(draft.target_device_id.clone(), proof)
                .unwrap();
            let admin_signature: Signature = administrator.sign(&event.signing_bytes().unwrap());
            let admin_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] =
                admin_signature.to_bytes().into();
            let event = event
                .with_signature(draft.actor_device_id.clone(), admin_signature)
                .unwrap();
            assert_eq!(
                event.verify_signatures(trusted),
                Err(MembershipError::InvalidSignature)
            );
        }

        assert_rejects_mutation(base.clone(), proof, &administrator, &trusted, |draft| {
            draft.workspace_id = b"workspace-other".to_vec();
        });
        assert_rejects_mutation(base.clone(), proof, &administrator, &trusted, |draft| {
            draft.establishment_id = b"establishment-other".to_vec();
        });
        assert_rejects_mutation(base.clone(), proof, &administrator, &trusted, |draft| {
            draft.target_device_id = b"device-replaced".to_vec();
        });
        assert_rejects_mutation(base.clone(), proof, &administrator, &trusted, |draft| {
            draft.role = Some(MembershipRole::Viewer);
        });
        assert_rejects_mutation(base.clone(), proof, &administrator, &trusted, |draft| {
            draft.capabilities ^= MEMBERSHIP_CAPABILITY_BOOKING_CONFLICTS;
        });
        assert_rejects_mutation(base, proof, &administrator, &trusted, |draft| {
            draft.previous_actor_event_id = Some([99; 32]);
        });
    }

    #[test]
    fn genesis_event_round_trips_and_verifies_p256_signature() {
        let key = signing_key(7);
        let recovery_key = signing_key(8);
        let admin_public_key = public_key(&key);
        let recovery_public_key = public_key(&recovery_key);
        let event =
            MembershipEvent::from_draft(genesis_draft(admin_public_key, recovery_public_key))
                .unwrap();
        let signature: Signature = key.sign(&event.signing_bytes().unwrap());
        let raw_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = signature.to_bytes().into();
        let event = event
            .with_signature(b"device-root".to_vec(), raw_signature)
            .unwrap();
        let recovery_proof: Signature = recovery_key.sign(&event.recovery_proof_bytes());
        let recovery_proof: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = recovery_proof.to_bytes().into();
        let event = event.with_recovery_proof(recovery_proof).unwrap();
        let trusted = [TrustedMembershipKey {
            device_id: b"device-root".to_vec(),
            public_key: admin_public_key,
        }];

        assert_eq!(event.verify_signatures(&trusted).unwrap(), 1);
        let encoded = event.encode().unwrap();
        assert_eq!(MembershipEvent::decode(&encoded).unwrap(), event);
    }

    #[test]
    fn genesis_requires_independent_owner_anchor_and_exact_scope() {
        let owner = signing_key(71);
        let recovery = signing_key(72);
        let owner_public = public_key(&owner);
        let recovery_public = public_key(&recovery);
        let anchor = TrustedGenesisAnchor::new(
            b"workspace-1".to_vec(),
            b"establishment-1".to_vec(),
            b"device-root".to_vec(),
            owner_public,
        )
        .unwrap();

        let event =
            MembershipEvent::from_draft(genesis_draft(owner_public, recovery_public)).unwrap();
        let owner_signature: Signature = owner.sign(&event.signing_bytes().unwrap());
        let event = event
            .with_signature(b"device-root".to_vec(), owner_signature.to_bytes().into())
            .unwrap();
        let recovery_signature: Signature = recovery.sign(&event.recovery_proof_bytes());
        let event = event
            .with_recovery_proof(recovery_signature.to_bytes().into())
            .unwrap();

        assert_eq!(event.verify_trusted_genesis(&anchor), Ok(1));

        let wrong_scope = TrustedGenesisAnchor::new(
            b"other-workspace".to_vec(),
            b"establishment-1".to_vec(),
            b"device-root".to_vec(),
            owner_public,
        )
        .unwrap();
        assert_eq!(
            event.verify_trusted_genesis(&wrong_scope),
            Err(MembershipError::TrustedGenesisMismatch)
        );

        let attacker = signing_key(73);
        let forged_anchor = TrustedGenesisAnchor::new(
            b"workspace-1".to_vec(),
            b"establishment-1".to_vec(),
            b"device-root".to_vec(),
            public_key(&attacker),
        )
        .unwrap();
        assert_eq!(
            event.verify_trusted_genesis(&forged_anchor),
            Err(MembershipError::TrustedGenesisMismatch)
        );
    }

    #[test]
    fn membership_verification_rejects_high_s_ecdsa_malleability() {
        let key = signing_key(41);
        let recovery_key = signing_key(42);
        let admin_public_key = public_key(&key);
        let recovery_public_key = public_key(&recovery_key);
        let event =
            MembershipEvent::from_draft(genesis_draft(admin_public_key, recovery_public_key))
                .unwrap();
        let signature: Signature = key.sign(&event.signing_bytes().unwrap());
        let recovery_proof: Signature = recovery_key.sign(&event.recovery_proof_bytes());
        let canonical_signer = signature.clone().normalize_s();
        let canonical_recovery = recovery_proof.clone().normalize_s();
        let event = event
            .with_signature(b"device-root".to_vec(), signature.to_bytes().into())
            .unwrap()
            .with_recovery_proof(recovery_proof.to_bytes().into())
            .unwrap();
        let trusted = [TrustedMembershipKey {
            device_id: b"device-root".to_vec(),
            public_key: admin_public_key,
        }];
        assert_eq!(event.verify_signatures(&trusted).unwrap(), 1);

        let mut high_signer_wire = event.encode().unwrap();
        let signer_bytes = canonical_signer.to_bytes();
        let signer_offset = high_signer_wire
            .windows(MEMBERSHIP_SIGNATURE_LENGTH)
            .rposition(|window| window == signer_bytes.as_slice())
            .unwrap();
        let high_signer = high_s_signature(&canonical_signer).to_bytes();
        high_signer_wire[signer_offset..signer_offset + MEMBERSHIP_SIGNATURE_LENGTH]
            .copy_from_slice(&high_signer);
        let high_signer_event = MembershipEvent::decode(&high_signer_wire).unwrap();
        assert_eq!(
            high_signer_event.verify_signatures(&trusted),
            Err(MembershipError::InvalidSignature)
        );

        let mut high_recovery_wire = event.encode().unwrap();
        let recovery_bytes = canonical_recovery.to_bytes();
        let recovery_offset = high_recovery_wire
            .windows(MEMBERSHIP_SIGNATURE_LENGTH)
            .rposition(|window| window == recovery_bytes.as_slice())
            .unwrap();
        let high_recovery = high_s_signature(&canonical_recovery).to_bytes();
        high_recovery_wire[recovery_offset..recovery_offset + MEMBERSHIP_SIGNATURE_LENGTH]
            .copy_from_slice(&high_recovery);
        let high_recovery_event = MembershipEvent::decode(&high_recovery_wire).unwrap();
        assert_eq!(
            high_recovery_event.verify_signatures(&trusted),
            Err(MembershipError::InvalidSignature)
        );
    }

    #[test]
    fn event_rejects_tampering_unknown_signers_and_insufficient_quorum() {
        let key = signing_key(9);
        let recovery_key = signing_key(10);
        let admin_public_key = public_key(&key);
        let recovery_public_key = public_key(&recovery_key);
        let event =
            MembershipEvent::from_draft(genesis_draft(admin_public_key, recovery_public_key))
                .unwrap();
        let signature: Signature = key.sign(&event.signing_bytes().unwrap());
        let raw_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = signature.to_bytes().into();
        let event = event
            .with_signature(b"device-root".to_vec(), raw_signature)
            .unwrap();
        let recovery_proof: Signature = recovery_key.sign(&event.recovery_proof_bytes());
        let recovery_proof: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = recovery_proof.to_bytes().into();
        let event = event.with_recovery_proof(recovery_proof).unwrap();
        let trusted = [TrustedMembershipKey {
            device_id: b"device-root".to_vec(),
            public_key: admin_public_key,
        }];

        assert_eq!(event.verify_signatures(&trusted).unwrap(), 1);
        let wrong_admin_set = [TrustedMembershipKey {
            device_id: b"other-device".to_vec(),
            public_key: admin_public_key,
        }];
        assert_eq!(
            event.verify_signatures(&wrong_admin_set),
            Err(MembershipError::AdminSetMismatch)
        );
        assert_eq!(
            event.verify_signatures(&[]),
            Err(MembershipError::InsufficientSignatures)
        );
        let mut tampered = event.encode().unwrap();
        tampered[12] ^= 1;
        assert!(MembershipEvent::decode(&tampered).is_err());
    }

    #[test]
    fn membership_frontier_and_signature_order_are_canonical() {
        let key_a = signing_key(11);
        let key_b = signing_key(13);
        let mut draft = genesis_draft(public_key(&key_a), public_key(&key_b));
        draft.kind = MembershipEventKind::AdmitDevice;
        draft.recovery_public_key = None;
        draft.actor_sequence = 2;
        draft.previous_actor_event_id = Some([3; 32]);
        draft.causal_frontier = vec![
            MembershipFrontierEntry {
                device_id: b"device-z".to_vec(),
                sequence: 1,
            },
            MembershipFrontierEntry {
                device_id: b"device-root".to_vec(),
                sequence: 1,
            },
            MembershipFrontierEntry {
                device_id: b"device-a".to_vec(),
                sequence: 1,
            },
        ];
        draft.target_device_id = b"device-new".to_vec();
        draft.target_public_key = Some(public_key(&key_b));
        draft.role = Some(MembershipRole::Operator);
        draft.capabilities = MEMBERSHIP_SUPPORTED_CAPABILITIES;
        draft.pake_transcript_hash = Some([5; 32]);
        assert_eq!(
            MembershipEvent::from_draft(draft).err(),
            Some(MembershipError::InvalidFrontier)
        );
    }

    #[test]
    fn recovery_rotation_requires_admin_quorum_and_recovery_key_possession() {
        let admin_key = signing_key(31);
        let recovery_key = signing_key(32);
        let trusted = [TrustedMembershipKey {
            device_id: b"device-root".to_vec(),
            public_key: public_key(&admin_key),
        }];
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::RotateRecovery,
            workspace_id: b"workspace-1".to_vec(),
            establishment_id: b"establishment-1".to_vec(),
            actor_device_id: b"device-root".to_vec(),
            actor_sequence: 2,
            previous_actor_event_id: Some([6; 32]),
            causal_frontier: vec![MembershipFrontierEntry {
                device_id: b"device-root".to_vec(),
                sequence: 1,
            }],
            admin_set_digest: membership_admin_set_digest(&trusted).unwrap(),
            target_device_id: b"recovery-key".to_vec(),
            target_public_key: None,
            recovery_public_key: Some(public_key(&recovery_key)),
            role: None,
            capabilities: 0,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_002,
            reason: b"scheduled recovery-key rotation".to_vec(),
        };
        let event = MembershipEvent::from_draft(draft).unwrap();
        let admin_signature: Signature = admin_key.sign(&event.signing_bytes().unwrap());
        let admin_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = admin_signature.to_bytes().into();
        let event = event
            .with_signature(b"device-root".to_vec(), admin_signature)
            .unwrap();
        assert_eq!(
            event.verify_signatures(&trusted),
            Err(MembershipError::RecoveryProofRequired)
        );
        let recovery_signature: Signature = recovery_key.sign(&event.recovery_proof_bytes());
        let recovery_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] =
            recovery_signature.to_bytes().into();
        let event = event.with_recovery_proof(recovery_signature).unwrap();
        assert_eq!(event.verify_signatures(&trusted).unwrap(), 1);
        assert_eq!(
            MembershipEvent::decode(&event.encode().unwrap()).unwrap(),
            event
        );
    }

    #[test]
    fn administrator_removal_quorum_excludes_the_target_administrator() {
        let actor_key = signing_key(21);
        let target_key = signing_key(23);
        let trusted = [
            TrustedMembershipKey {
                device_id: b"admin-a".to_vec(),
                public_key: public_key(&actor_key),
            },
            TrustedMembershipKey {
                device_id: b"admin-b".to_vec(),
                public_key: public_key(&target_key),
            },
        ];
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::RemoveAdmin,
            workspace_id: b"workspace-1".to_vec(),
            establishment_id: b"establishment-1".to_vec(),
            actor_device_id: b"admin-a".to_vec(),
            actor_sequence: 2,
            previous_actor_event_id: Some([8; 32]),
            causal_frontier: vec![MembershipFrontierEntry {
                device_id: b"admin-a".to_vec(),
                sequence: 1,
            }],
            admin_set_digest: membership_admin_set_digest(&trusted).unwrap(),
            target_device_id: b"admin-b".to_vec(),
            target_public_key: None,
            recovery_public_key: None,
            role: Some(MembershipRole::Operator),
            capabilities: 0,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_001,
            reason: b"administrator rotation".to_vec(),
        };
        let event = MembershipEvent::from_draft(draft).unwrap();
        let target_signature: Signature = target_key.sign(&event.signing_bytes().unwrap());
        let target_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] =
            target_signature.to_bytes().into();
        let actor_signature: Signature = actor_key.sign(&event.signing_bytes().unwrap());
        let actor_signature: [u8; MEMBERSHIP_SIGNATURE_LENGTH] = actor_signature.to_bytes().into();
        let target_signed = event
            .clone()
            .with_signature(b"admin-b".to_vec(), target_signature)
            .unwrap()
            .with_signature(b"admin-a".to_vec(), actor_signature)
            .unwrap();
        assert_eq!(
            target_signed.verify_signatures(&trusted),
            Err(MembershipError::UnknownSigner)
        );

        let actor_signed = event
            .with_signature(b"admin-a".to_vec(), actor_signature)
            .unwrap();
        assert_eq!(actor_signed.verify_signatures(&trusted).unwrap(), 1);
    }

    #[test]
    fn operator_admission_and_role_change_cannot_elevate_to_admin() {
        let key = signing_key(17);
        let recovery_key = signing_key(18);
        let mut draft = genesis_draft(public_key(&key), public_key(&recovery_key));
        draft.kind = MembershipEventKind::AdmitDevice;
        draft.recovery_public_key = None;
        draft.actor_sequence = 2;
        draft.previous_actor_event_id = Some([2; 32]);
        draft.causal_frontier = vec![MembershipFrontierEntry {
            device_id: b"device-root".to_vec(),
            sequence: 1,
        }];
        draft.target_device_id = b"device-new".to_vec();
        draft.target_public_key = Some(public_key(&key));
        draft.role = Some(MembershipRole::Administrator);
        draft.capabilities = MEMBERSHIP_SUPPORTED_CAPABILITIES;
        draft.pake_transcript_hash = Some([4; 32]);
        assert_eq!(
            MembershipEvent::from_draft(draft).err(),
            Some(MembershipError::InvalidEventShape)
        );
    }

    #[test]
    fn administrator_quorum_is_majority_for_admin_set_changes() {
        assert_eq!(
            required_membership_signatures(MembershipEventKind::AdmitDevice, 5).unwrap(),
            1
        );
        assert_eq!(
            required_membership_signatures(MembershipEventKind::AddAdmin, 5).unwrap(),
            3
        );
        assert_eq!(
            required_membership_signatures(MembershipEventKind::RemoveAdmin, 1).unwrap(),
            1
        );
    }
}
