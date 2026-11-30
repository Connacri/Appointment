//! Bounded, versioned WebAssembly ABI for the shared membership evaluator.
//!
//! Request format (all integers big-endian):
//! - 8 bytes `APPMWAS1`, u16 ABI version (1)
//! - workspace ID, establishment ID and owner device ID as u16 length + bytes
//! - 65-byte uncompressed owner P-256 public key
//! - u16 event count, followed by each canonical signed event as u32 length + bytes
//!
//! Response format:
//! - 8 bytes `APPMWRO1`, u16 ABI version (1), u8 status (0 success, 1 error)
//! - success: deterministic evaluation fields in the documented binary order
//! - error: u16 stable error code and u16 detail code
//!
//! The ABI accepts no private keys, PINs, PAKE secrets, database handles, clocks or
//! transport state. Input and output sizes are bounded before returning to JavaScript.

use appointment_membership_core::{
    evaluate_membership_history, AdministratorMembershipFork, DisputedMembershipEvent,
    EvaluatedRejectedMembershipEvent, ForkedMembershipDependency, MembershipDeviceRecord,
    MembershipDeviceStatus, MembershipError, MembershipEvaluation, MembershipEvaluationError,
    MembershipEvent, MembershipFrontierEntry, MembershipLedgerError, MembershipPendingReason,
    MembershipRejectionReason, PendingMembershipEvent, TrustedGenesisAnchor,
    MAX_MEMBERSHIP_EVENT_LENGTH, MAX_MEMBERSHIP_ID_LENGTH, MAX_MEMBERSHIP_LEDGER_EVENTS,
};
use wasm_bindgen::prelude::*;

const REQUEST_MAGIC: &[u8; 8] = b"APPMWAS1";
const RESPONSE_MAGIC: &[u8; 8] = b"APPMWRO1";
const ABI_VERSION: u16 = 1;
const MAX_REQUEST_BYTES: usize = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const PUBLIC_KEY_LENGTH: usize = 65;
const EVENT_ID_LENGTH: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AbiError {
    InvalidInput,
    UnsupportedVersion,
    InputTooLarge,
    InvalidAnchor,
    InvalidEvent(MembershipError),
    NonCanonicalEvent,
    Evaluation(MembershipEvaluationError),
    OutputTooLarge,
}

struct Reader<'a> {
    input: &'a [u8],
    cursor: usize,
}

impl<'a> Reader<'a> {
    fn new(input: &'a [u8]) -> Self {
        Self { input, cursor: 0 }
    }

    fn take(&mut self, length: usize) -> Result<&'a [u8], AbiError> {
        let end = self
            .cursor
            .checked_add(length)
            .ok_or(AbiError::InvalidInput)?;
        let value = self
            .input
            .get(self.cursor..end)
            .ok_or(AbiError::InvalidInput)?;
        self.cursor = end;
        Ok(value)
    }

    fn u16(&mut self) -> Result<u16, AbiError> {
        let bytes: [u8; 2] = self
            .take(2)?
            .try_into()
            .map_err(|_| AbiError::InvalidInput)?;
        Ok(u16::from_be_bytes(bytes))
    }

    fn u32(&mut self) -> Result<u32, AbiError> {
        let bytes: [u8; 4] = self
            .take(4)?
            .try_into()
            .map_err(|_| AbiError::InvalidInput)?;
        Ok(u32::from_be_bytes(bytes))
    }

    fn bytes16(&mut self, maximum: usize) -> Result<&'a [u8], AbiError> {
        let length = self.u16()? as usize;
        if length == 0 || length > maximum {
            return Err(AbiError::InvalidInput);
        }
        self.take(length)
    }

    fn finished(&self) -> bool {
        self.cursor == self.input.len()
    }
}

struct Writer {
    bytes: Vec<u8>,
}

impl Writer {
    fn new(status: u8) -> Result<Self, AbiError> {
        let mut writer = Self { bytes: Vec::new() };
        writer.put(RESPONSE_MAGIC)?;
        writer.u16(ABI_VERSION)?;
        writer.u8(status)?;
        Ok(writer)
    }

    fn put(&mut self, value: &[u8]) -> Result<(), AbiError> {
        let length = self
            .bytes
            .len()
            .checked_add(value.len())
            .ok_or(AbiError::OutputTooLarge)?;
        if length > MAX_RESPONSE_BYTES {
            return Err(AbiError::OutputTooLarge);
        }
        self.bytes.extend_from_slice(value);
        Ok(())
    }

    fn u8(&mut self, value: u8) -> Result<(), AbiError> {
        self.put(&[value])
    }

    fn u16(&mut self, value: u16) -> Result<(), AbiError> {
        self.put(&value.to_be_bytes())
    }

    fn u32(&mut self, value: u32) -> Result<(), AbiError> {
        self.put(&value.to_be_bytes())
    }

    fn u64(&mut self, value: u64) -> Result<(), AbiError> {
        self.put(&value.to_be_bytes())
    }

    fn count32(&mut self, value: usize) -> Result<(), AbiError> {
        self.u32(u32::try_from(value).map_err(|_| AbiError::OutputTooLarge)?)
    }

    fn bytes16(&mut self, value: &[u8]) -> Result<(), AbiError> {
        self.u16(u16::try_from(value.len()).map_err(|_| AbiError::OutputTooLarge)?)?;
        self.put(value)
    }

    fn ids16(&mut self, values: &[[u8; EVENT_ID_LENGTH]]) -> Result<(), AbiError> {
        self.u16(u16::try_from(values.len()).map_err(|_| AbiError::OutputTooLarge)?)?;
        for value in values {
            self.put(value)?;
        }
        Ok(())
    }

    fn frontier(&mut self, values: &[MembershipFrontierEntry]) -> Result<(), AbiError> {
        self.u16(u16::try_from(values.len()).map_err(|_| AbiError::OutputTooLarge)?)?;
        for value in values {
            self.bytes16(&value.device_id)?;
            self.u64(value.sequence)?;
        }
        Ok(())
    }
}

fn membership_error_code(error: MembershipError) -> u8 {
    match error {
        MembershipError::InvalidLength => 1,
        MembershipError::InvalidField => 2,
        MembershipError::InvalidEventShape => 3,
        MembershipError::UnsupportedEventKind => 4,
        MembershipError::InvalidRole => 5,
        MembershipError::InvalidFrontier => 6,
        MembershipError::EventIdMismatch => 7,
        MembershipError::AdminSetMismatch => 8,
        MembershipError::InvalidSignatureSet => 9,
        MembershipError::UnknownSigner => 10,
        MembershipError::InvalidKeyOrSignature => 11,
        MembershipError::InvalidSignature => 12,
        MembershipError::InsufficientSignatures => 13,
        MembershipError::RecoveryProofRequired => 14,
        MembershipError::InvalidEncoding => 15,
        MembershipError::TrustedGenesisMismatch => 16,
    }
}

fn evaluation_error_detail(error: MembershipEvaluationError) -> u16 {
    match error {
        MembershipEvaluationError::Structural(MembershipLedgerError::TooManyEvents) => 1,
        MembershipEvaluationError::Structural(MembershipLedgerError::InvalidEvent(error)) => {
            (2 << 8) | membership_error_code(error) as u16
        }
        MembershipEvaluationError::Structural(MembershipLedgerError::EventIdEquivocation) => 3,
        MembershipEvaluationError::Structural(MembershipLedgerError::TooManyDependencies) => 4,
        MembershipEvaluationError::InvalidCausalGraph => 5,
        MembershipEvaluationError::MissingGenesis => 6,
        MembershipEvaluationError::MultipleGenesis => 7,
    }
}

fn error_response(error: AbiError) -> Vec<u8> {
    let (code, detail) = match error {
        AbiError::InvalidInput => (1, 0),
        AbiError::UnsupportedVersion => (2, 0),
        AbiError::InputTooLarge => (3, 0),
        AbiError::InvalidAnchor => (4, 0),
        AbiError::InvalidEvent(error) => (5, membership_error_code(error) as u16),
        AbiError::NonCanonicalEvent => (6, 0),
        AbiError::Evaluation(error) => (7, evaluation_error_detail(error)),
        AbiError::OutputTooLarge => (8, 0),
    };
    let mut writer = Writer::new(1).expect("fixed response header is bounded");
    writer.u16(code).expect("fixed error code is bounded");
    writer.u16(detail).expect("fixed error detail is bounded");
    writer.bytes
}

fn parse_and_evaluate(input: &[u8]) -> Result<MembershipEvaluation, AbiError> {
    if input.len() > MAX_REQUEST_BYTES {
        return Err(AbiError::InputTooLarge);
    }

    let mut reader = Reader::new(input);
    if reader.take(REQUEST_MAGIC.len())? != REQUEST_MAGIC {
        return Err(AbiError::InvalidInput);
    }
    if reader.u16()? != ABI_VERSION {
        return Err(AbiError::UnsupportedVersion);
    }

    let workspace_id = reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec();
    let establishment_id = reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec();
    let owner_device_id = reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec();
    let mut owner_public_key = [0u8; PUBLIC_KEY_LENGTH];
    owner_public_key.copy_from_slice(reader.take(PUBLIC_KEY_LENGTH)?);

    let event_count = reader.u16()? as usize;
    if event_count > MAX_MEMBERSHIP_LEDGER_EVENTS {
        return Err(AbiError::InvalidInput);
    }

    let mut events = Vec::with_capacity(event_count);
    for _ in 0..event_count {
        let event_length = reader.u32()? as usize;
        if event_length == 0 || event_length > MAX_MEMBERSHIP_EVENT_LENGTH {
            return Err(AbiError::InvalidInput);
        }
        let event_bytes = reader.take(event_length)?;
        let event = MembershipEvent::decode(event_bytes).map_err(AbiError::InvalidEvent)?;
        let canonical = event
            .canonical_envelope_bytes()
            .map_err(AbiError::InvalidEvent)?;
        if canonical.as_slice() != event_bytes {
            return Err(AbiError::NonCanonicalEvent);
        }
        events.push(event);
    }

    if !reader.finished() {
        return Err(AbiError::InvalidInput);
    }

    let anchor = TrustedGenesisAnchor::new(
        workspace_id,
        establishment_id,
        owner_device_id,
        owner_public_key,
    )
    .map_err(|_| AbiError::InvalidAnchor)?;

    evaluate_membership_history(&events, &anchor).map_err(AbiError::Evaluation)
}

fn pending_reason_code(reason: MembershipPendingReason) -> u8 {
    match reason {
        MembershipPendingReason::MissingDependency => 1,
        MembershipPendingReason::ActorChainFork => 2,
        MembershipPendingReason::InvalidDependency => 3,
        MembershipPendingReason::GenesisNotInFrontier => 4,
        MembershipPendingReason::AdministratorGovernanceFrozen => 5,
        MembershipPendingReason::DeviceStateConflict => 6,
    }
}

fn rejection_reason_codes(reason: MembershipRejectionReason) -> (u8, u8) {
    match reason {
        MembershipRejectionReason::ScopeMismatch => (1, 0),
        MembershipRejectionReason::UntrustedGenesis => (2, 0),
        MembershipRejectionReason::ActorNotAdministrator => (3, 0),
        MembershipRejectionReason::SignatureFailure(error) => (4, membership_error_code(error)),
        MembershipRejectionReason::InvalidTransition => (5, 0),
        MembershipRejectionReason::InvalidCausalHistory => (6, 0),
    }
}

fn write_pending(writer: &mut Writer, event: &PendingMembershipEvent) -> Result<(), AbiError> {
    writer.put(&event.event_id)?;
    writer.u8(pending_reason_code(event.reason))?;
    writer.u16(
        u16::try_from(event.missing_dependencies.len()).map_err(|_| AbiError::OutputTooLarge)?,
    )?;
    for (event_id, dependency) in &event.missing_dependencies {
        writer.put(event_id)?;
        writer.bytes16(&dependency.device_id)?;
        writer.u64(dependency.sequence)?;
    }
    Ok(())
}

fn write_rejected(
    writer: &mut Writer,
    event: &EvaluatedRejectedMembershipEvent,
) -> Result<(), AbiError> {
    let (reason, detail) = rejection_reason_codes(event.reason);
    writer.put(&event.event_id)?;
    writer.u8(reason)?;
    writer.u8(detail)
}

fn write_disputed(writer: &mut Writer, event: &DisputedMembershipEvent) -> Result<(), AbiError> {
    writer.put(&event.event_id)?;
    writer.bytes16(&event.target_device_id)?;
    writer.ids16(&event.conflicting_event_ids)
}

fn write_actor_fork(
    writer: &mut Writer,
    fork: &ForkedMembershipDependency,
) -> Result<(), AbiError> {
    writer.bytes16(&fork.device_id)?;
    writer.u64(fork.sequence)?;
    writer.ids16(&fork.conflicting_event_ids)
}

fn write_admin_fork(
    writer: &mut Writer,
    fork: &AdministratorMembershipFork,
) -> Result<(), AbiError> {
    writer.ids16(&fork.conflicting_event_ids)?;
    writer.frontier(&fork.common_ancestor_frontier)
}

fn write_registry_record(
    writer: &mut Writer,
    record: &MembershipDeviceRecord,
) -> Result<(), AbiError> {
    writer.bytes16(&record.device_id)?;
    writer.put(&record.public_key)?;
    writer.u8(record.role as u8)?;
    writer.u64(record.capabilities)?;
    writer.u8(match record.status {
        MembershipDeviceStatus::Active => 0,
        MembershipDeviceStatus::Revoked => 1,
    })?;
    writer.put(&record.admission_event_id)?;
    match record.revocation_event_id {
        Some(event_id) => {
            writer.u8(1)?;
            writer.put(&event_id)?;
        }
        None => writer.u8(0)?,
    }
    Ok(())
}

fn encode_success(evaluation: &MembershipEvaluation) -> Result<Vec<u8>, AbiError> {
    let mut writer = Writer::new(0)?;
    writer.count32(evaluation.accepted_event_ids.len())?;
    for event_id in &evaluation.accepted_event_ids {
        writer.put(event_id)?;
    }

    writer.count32(evaluation.pending_events.len())?;
    for event in &evaluation.pending_events {
        write_pending(&mut writer, event)?;
    }

    writer.count32(evaluation.rejected_events.len())?;
    for event in &evaluation.rejected_events {
        write_rejected(&mut writer, event)?;
    }

    writer.count32(evaluation.disputed_events.len())?;
    for event in &evaluation.disputed_events {
        write_disputed(&mut writer, event)?;
    }

    writer.count32(evaluation.actor_chain_forks.len())?;
    for fork in &evaluation.actor_chain_forks {
        write_actor_fork(&mut writer, fork)?;
    }

    writer.count32(evaluation.administrator_forks.len())?;
    for fork in &evaluation.administrator_forks {
        write_admin_fork(&mut writer, fork)?;
    }

    writer.count32(evaluation.registry.len())?;
    for record in &evaluation.registry {
        write_registry_record(&mut writer, record)?;
    }

    match evaluation.recovery_public_key {
        Some(public_key) => {
            writer.u8(1)?;
            writer.put(&public_key)?;
        }
        None => writer.u8(0)?,
    }
    writer.frontier(&evaluation.causal_frontier)?;
    writer.put(&evaluation.frontier_digest)?;
    Ok(writer.bytes)
}

/// Inspect canonical event identity and causal metadata without making authorization decisions.
///
/// Input is one complete canonical signed MembershipEvent envelope. The Rust core
/// decodes it, validates its event ID and canonical envelope encoding, then returns
/// the immutable fields required for persistence indexes. Signature authorization
/// remains the responsibility of evaluate_membership.
#[wasm_bindgen]
pub fn inspect_membership_event(input: &[u8]) -> Vec<u8> {
    let event = match MembershipEvent::decode(input) {
        Ok(event) => event,
        Err(error) => {
            let mut response = Writer::new(1).expect("fixed response header is bounded");
            response.u16(5).expect("fixed error code is bounded");
            response
                .u16(membership_error_code(error) as u16)
                .expect("fixed error detail is bounded");
            return response.bytes;
        }
    };
    let canonical = match event.encode() {
        Ok(bytes) if bytes.as_slice() == input => bytes,
        Ok(_) => {
            let mut response = Writer::new(1).expect("fixed response header is bounded");
            response.u16(6).expect("fixed error code is bounded");
            response.u16(0).expect("fixed error detail is bounded");
            return response.bytes;
        }
        Err(error) => {
            let mut response = Writer::new(1).expect("fixed response header is bounded");
            response.u16(5).expect("fixed error code is bounded");
            response
                .u16(membership_error_code(error) as u16)
                .expect("fixed error detail is bounded");
            return response.bytes;
        }
    };
    let _ = canonical;
    let draft = event.draft();
    let mut writer = Writer::new(0).expect("fixed response header is bounded");
    writer
        .put(&event.event_id()[..])
        .expect("event ID is bounded");
    writer.u8(draft.kind as u8).expect("event kind is bounded");
    writer
        .bytes16(&draft.workspace_id)
        .expect("validated workspace ID is bounded");
    writer
        .bytes16(&draft.establishment_id)
        .expect("validated establishment ID is bounded");
    writer
        .bytes16(&draft.actor_device_id)
        .expect("validated actor ID is bounded");
    writer
        .u64(draft.actor_sequence)
        .expect("actor sequence is bounded");
    match draft.previous_actor_event_id {
        Some(previous) => {
            writer.u8(1).expect("presence flag is bounded");
            writer.put(&previous).expect("previous event ID is bounded");
        }
        None => writer.u8(0).expect("presence flag is bounded"),
    }
    writer.bytes
}

/// Return the version of the membership WASM ABI.
#[wasm_bindgen]
pub fn membership_abi_version() -> u32 {
    ABI_VERSION as u32
}

/// Evaluate a bounded canonical membership request.
///
/// The request and response formats are versioned and documented at the top of
/// this module. Errors are returned as stable response codes, not JavaScript
/// exceptions. The only authorization decisions come from the Rust core.
#[wasm_bindgen]
pub fn evaluate_membership(input: &[u8]) -> Vec<u8> {
    match parse_and_evaluate(input) {
        Ok(evaluation) => encode_success(&evaluation).unwrap_or_else(error_response),
        Err(error) => error_response(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use appointment_membership_core::{
        membership_admin_set_digest, MembershipEventDraft, MembershipEventKind, MembershipRole,
        TrustedMembershipKey, MEMBERSHIP_CAPABILITY_P2P_EVENTS,
    };
    use p256::ecdsa::{signature::Signer, Signature, SigningKey};

    fn signing_key(seed: u8) -> SigningKey {
        SigningKey::from_slice(&[seed; 32]).unwrap()
    }

    fn public_key(key: &SigningKey) -> [u8; PUBLIC_KEY_LENGTH] {
        let bytes = key.verifying_key().to_sec1_point(false);
        let mut output = [0u8; PUBLIC_KEY_LENGTH];
        output.copy_from_slice(bytes.as_bytes());
        output
    }

    fn signature_bytes(signature: Signature) -> [u8; 64] {
        let bytes = signature.to_bytes();
        let mut output = [0u8; 64];
        output.copy_from_slice(&bytes);
        output
    }

    fn genesis_request() -> Vec<u8> {
        let owner = signing_key(11);
        let recovery = signing_key(12);
        let owner_public_key = public_key(&owner);
        let recovery_public_key = public_key(&recovery);
        let owner_device_id = b"owner".to_vec();
        let workspace_id = b"workspace".to_vec();
        let establishment_id = b"building-a".to_vec();
        let admins = [TrustedMembershipKey {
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
            admin_set_digest: membership_admin_set_digest(&admins).unwrap(),
            target_device_id: owner_device_id.clone(),
            target_public_key: Some(owner_public_key),
            recovery_public_key: Some(recovery_public_key),
            role: Some(MembershipRole::Administrator),
            capabilities: MEMBERSHIP_CAPABILITY_P2P_EVENTS,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_000,
            reason: b"establishment created".to_vec(),
        };
        let unsigned_event = MembershipEvent::from_draft(draft).unwrap();
        let recovery_signature =
            signature_bytes(recovery.sign(&unsigned_event.recovery_proof_bytes()));
        let event = unsigned_event
            .with_recovery_proof(recovery_signature)
            .unwrap();
        let owner_signature = signature_bytes(owner.sign(&event.signing_bytes().unwrap()));
        let event = event
            .with_signature(owner_device_id.clone(), owner_signature)
            .unwrap();
        let event_bytes = event.encode().unwrap();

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
        request
    }

    #[test]
    fn evaluates_a_canonical_genesis_request_deterministically() {
        let request = genesis_request();
        let first = evaluate_membership(&request);
        let second = evaluate_membership(&request);
        assert_eq!(first, second);
        assert_eq!(&first[..8], RESPONSE_MAGIC);
        assert_eq!(u16::from_be_bytes([first[8], first[9]]), ABI_VERSION);
        assert_eq!(first[10], 0);
        assert_eq!(u32::from_be_bytes(first[11..15].try_into().unwrap()), 1);
    }

    #[test]
    fn inspects_only_canonical_membership_event_metadata() {
        let request = genesis_request();
        let mut cursor = 10usize;
        for _ in 0..3 {
            let length = u16::from_be_bytes([request[cursor], request[cursor + 1]]) as usize;
            cursor += 2 + length;
        }
        cursor += PUBLIC_KEY_LENGTH + 2;
        let event_length =
            u32::from_be_bytes(request[cursor..cursor + 4].try_into().unwrap()) as usize;
        let event_bytes = &request[cursor + 4..cursor + 4 + event_length];
        let event = MembershipEvent::decode(event_bytes).unwrap();
        let response = inspect_membership_event(event_bytes);

        assert_eq!(&response[..8], RESPONSE_MAGIC);
        assert_eq!(u16::from_be_bytes([response[8], response[9]]), ABI_VERSION);
        assert_eq!(response[10], 0);
        assert_eq!(&response[11..43], event.event_id());
        assert_eq!(response[43], event.draft().kind as u8);

        let mut offset = 44usize;
        for expected in [
            event.draft().workspace_id.as_slice(),
            event.draft().establishment_id.as_slice(),
            event.draft().actor_device_id.as_slice(),
        ] {
            let length = u16::from_be_bytes([response[offset], response[offset + 1]]) as usize;
            offset += 2;
            assert_eq!(&response[offset..offset + length], expected);
            offset += length;
        }
        assert_eq!(
            u64::from_be_bytes(response[offset..offset + 8].try_into().unwrap()),
            event.draft().actor_sequence,
        );
        offset += 8;
        assert_eq!(response[offset], 0);
        assert_eq!(offset + 1, response.len());
    }

    #[test]
    fn rejects_unsigned_structurally_canonical_event_metadata() {
        let request = genesis_request();
        let mut cursor = 10usize;
        for _ in 0..3 {
            let length = u16::from_be_bytes([request[cursor], request[cursor + 1]]) as usize;
            cursor += 2 + length;
        }
        cursor += PUBLIC_KEY_LENGTH + 2;
        let event_length =
            u32::from_be_bytes(request[cursor..cursor + 4].try_into().unwrap()) as usize;
        let event_bytes = &request[cursor + 4..cursor + 4 + event_length];
        let signed = MembershipEvent::decode(event_bytes).unwrap();
        let unsigned = MembershipEvent::from_draft(signed.draft().clone()).unwrap();
        let unsigned_wire = unsigned.canonical_envelope_bytes().unwrap();

        let response = inspect_membership_event(&unsigned_wire);
        assert_eq!(response[10], 1);
        assert_eq!(u16::from_be_bytes([response[11], response[12]]), 5);
        assert_eq!(
            u16::from_be_bytes([response[13], response[14]]),
            membership_error_code(MembershipError::InvalidSignatureSet) as u16,
        );
    }

    #[test]
    fn rejects_non_event_bytes_during_metadata_inspection() {
        let response = inspect_membership_event(&[0, 1, 2]);
        assert_eq!(&response[..8], RESPONSE_MAGIC);
        assert_eq!(response[10], 1);
        assert_eq!(u16::from_be_bytes([response[11], response[12]]), 5);
    }

    #[test]
    fn rejects_unsupported_versions_and_trailing_bytes() {
        let mut request = genesis_request();
        request[8..10].copy_from_slice(&2u16.to_be_bytes());
        let response = evaluate_membership(&request);
        assert_eq!(response[10], 1);
        assert_eq!(u16::from_be_bytes([response[11], response[12]]), 2);

        let mut request = genesis_request();
        request.push(0);
        let response = evaluate_membership(&request);
        assert_eq!(response[10], 1);
        assert_eq!(u16::from_be_bytes([response[11], response[12]]), 1);
    }
}
