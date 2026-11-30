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
    evaluate_membership_history, membership_admin_set_digest, required_membership_signatures,
    AdministratorMembershipFork, DisputedMembershipEvent, EvaluatedRejectedMembershipEvent,
    ForkedMembershipDependency, MembershipDeviceRecord, MembershipDeviceStatus, MembershipError,
    MembershipEvaluation, MembershipEvaluationError, MembershipEvent, MembershipEventDraft,
    MembershipEventKind, MembershipFrontierEntry, MembershipLedgerError, MembershipPendingReason,
    MembershipRejectionReason, MembershipRole, PendingMembershipEvent, TrustedGenesisAnchor,
    TrustedMembershipKey, MAX_MEMBERSHIP_EVENT_LENGTH, MAX_MEMBERSHIP_FRONTIER_ENTRIES,
    MAX_MEMBERSHIP_ID_LENGTH, MAX_MEMBERSHIP_LEDGER_EVENTS, MAX_MEMBERSHIP_REASON_LENGTH,
    MAX_MEMBERSHIP_SIGNATURES, MEMBERSHIP_PUBLIC_KEY_LENGTH, MEMBERSHIP_SIGNATURE_LENGTH,
};
use wasm_bindgen::prelude::*;

const REQUEST_MAGIC: &[u8; 8] = b"APPMWAS1";
const RESPONSE_MAGIC: &[u8; 8] = b"APPMWRO1";
const EVENT_BUILD_REQUEST_MAGIC: &[u8; 8] = b"APPMEVT1";
const EVENT_BUILD_RESPONSE_MAGIC: &[u8; 8] = b"APPMEVR1";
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

    fn u8(&mut self) -> Result<u8, AbiError> {
        Ok(self.take(1)?[0])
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

    fn u64(&mut self) -> Result<u64, AbiError> {
        let bytes: [u8; 8] = self
            .take(8)?
            .try_into()
            .map_err(|_| AbiError::InvalidInput)?;
        Ok(u64::from_be_bytes(bytes))
    }

    fn bytes16(&mut self, maximum: usize) -> Result<&'a [u8], AbiError> {
        let length = self.u16()? as usize;
        if length == 0 || length > maximum {
            return Err(AbiError::InvalidInput);
        }
        self.take(length)
    }

    fn bytes16_allow_empty(&mut self, maximum: usize) -> Result<&'a [u8], AbiError> {
        let length = self.u16()? as usize;
        if length > maximum {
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

    fn new_event(status: u8) -> Result<Self, AbiError> {
        let mut writer = Self { bytes: Vec::new() };
        writer.put(EVENT_BUILD_RESPONSE_MAGIC)?;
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
    match event.encode() {
        Ok(bytes) if bytes.as_slice() == input => {}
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
    }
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

/// Parse the Rust-owned event-builder request and construct its validated draft.
///
/// Request format: `APPMEVT1`, u16 version, u8 mode (1 prepare / 2 finalize),
/// canonical draft fields, then the complete active administrator key set.
/// Finalize mode additionally carries an optional recovery proof and sorted
/// signer-ID/signature pairs. The administrator-set digest is computed in Rust.
fn parse_event_build_request(
    input: &[u8],
    expected_mode: u8,
) -> Result<(MembershipEvent, Vec<TrustedMembershipKey>), AbiError> {
    if input.len() > MAX_REQUEST_BYTES {
        return Err(AbiError::InputTooLarge);
    }
    let mut reader = Reader::new(input);
    if reader.take(EVENT_BUILD_REQUEST_MAGIC.len())? != EVENT_BUILD_REQUEST_MAGIC {
        return Err(AbiError::InvalidInput);
    }
    if reader.u16()? != ABI_VERSION {
        return Err(AbiError::UnsupportedVersion);
    }
    if reader.u8()? != expected_mode {
        return Err(AbiError::InvalidInput);
    }

    let kind = MembershipEventKind::try_from(reader.u8()?).map_err(AbiError::InvalidEvent)?;
    let workspace_id = reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec();
    let establishment_id = reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec();
    let actor_device_id = reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec();
    let actor_sequence = reader.u64()?;
    let previous_actor_event_id = match reader.u8()? {
        0 => None,
        1 => {
            let mut value = [0u8; EVENT_ID_LENGTH];
            value.copy_from_slice(reader.take(EVENT_ID_LENGTH)?);
            Some(value)
        }
        _ => return Err(AbiError::InvalidInput),
    };

    let frontier_count = reader.u16()? as usize;
    if frontier_count > MAX_MEMBERSHIP_FRONTIER_ENTRIES {
        return Err(AbiError::InvalidInput);
    }
    let mut causal_frontier = Vec::with_capacity(frontier_count);
    for _ in 0..frontier_count {
        causal_frontier.push(MembershipFrontierEntry {
            device_id: reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec(),
            sequence: reader.u64()?,
        });
    }

    let target_device_id = reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec();
    let target_public_key = match reader.u8()? {
        0 => None,
        1 => {
            let mut value = [0u8; MEMBERSHIP_PUBLIC_KEY_LENGTH];
            value.copy_from_slice(reader.take(MEMBERSHIP_PUBLIC_KEY_LENGTH)?);
            Some(value)
        }
        _ => return Err(AbiError::InvalidInput),
    };
    let recovery_public_key = match reader.u8()? {
        0 => None,
        1 => {
            let mut value = [0u8; MEMBERSHIP_PUBLIC_KEY_LENGTH];
            value.copy_from_slice(reader.take(MEMBERSHIP_PUBLIC_KEY_LENGTH)?);
            Some(value)
        }
        _ => return Err(AbiError::InvalidInput),
    };
    let role = match reader.u8()? {
        0 => None,
        value @ 1..=3 => Some(MembershipRole::try_from(value - 1).map_err(AbiError::InvalidEvent)?),
        _ => return Err(AbiError::InvalidInput),
    };
    let capabilities = reader.u64()?;
    let pake_transcript_hash = match reader.u8()? {
        0 => None,
        1 => {
            let mut value = [0u8; EVENT_ID_LENGTH];
            value.copy_from_slice(reader.take(EVENT_ID_LENGTH)?);
            Some(value)
        }
        _ => return Err(AbiError::InvalidInput),
    };
    let issued_at_ms = reader.u64()?;
    let reason = reader
        .bytes16_allow_empty(MAX_MEMBERSHIP_REASON_LENGTH)?
        .to_vec();

    let admin_count = reader.u16()? as usize;
    if admin_count == 0 || admin_count > MAX_MEMBERSHIP_SIGNATURES {
        return Err(AbiError::InvalidInput);
    }
    let mut admin_keys = Vec::with_capacity(admin_count);
    for _ in 0..admin_count {
        let device_id = reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec();
        let mut public_key = [0u8; MEMBERSHIP_PUBLIC_KEY_LENGTH];
        public_key.copy_from_slice(reader.take(MEMBERSHIP_PUBLIC_KEY_LENGTH)?);
        admin_keys.push(TrustedMembershipKey {
            device_id,
            public_key,
        });
    }
    if !admin_keys
        .iter()
        .any(|key| key.device_id == actor_device_id)
    {
        return Err(AbiError::InvalidEvent(MembershipError::UnknownSigner));
    }
    let admin_set_digest =
        membership_admin_set_digest(&admin_keys).map_err(AbiError::InvalidEvent)?;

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
    let mut event = MembershipEvent::from_draft(draft).map_err(AbiError::InvalidEvent)?;

    if expected_mode == 2 {
        let recovery_proof = match reader.u8()? {
            0 => None,
            1 => {
                let mut value = [0u8; MEMBERSHIP_SIGNATURE_LENGTH];
                value.copy_from_slice(reader.take(MEMBERSHIP_SIGNATURE_LENGTH)?);
                Some(value)
            }
            _ => return Err(AbiError::InvalidInput),
        };
        if let Some(signature) = recovery_proof {
            event = event
                .with_recovery_proof(signature)
                .map_err(AbiError::InvalidEvent)?;
        }

        let signature_count = reader.u16()? as usize;
        if signature_count == 0 || signature_count > MAX_MEMBERSHIP_SIGNATURES {
            return Err(AbiError::InvalidInput);
        }
        for _ in 0..signature_count {
            let signer_device_id = reader.bytes16(MAX_MEMBERSHIP_ID_LENGTH)?.to_vec();
            let mut signature = [0u8; MEMBERSHIP_SIGNATURE_LENGTH];
            signature.copy_from_slice(reader.take(MEMBERSHIP_SIGNATURE_LENGTH)?);
            event = event
                .with_signature(signer_device_id, signature)
                .map_err(AbiError::InvalidEvent)?;
        }
    }
    if !reader.finished() {
        return Err(AbiError::InvalidInput);
    }
    Ok((event, admin_keys))
}

fn event_build_error_response(error: AbiError) -> Vec<u8> {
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
    let mut writer = Writer::new_event(1).expect("fixed event error response is bounded");
    writer.u16(code).expect("fixed event error code is bounded");
    writer
        .u16(detail)
        .expect("fixed event error detail is bounded");
    writer.bytes
}

/// Prepare exact canonical signing bytes from a typed draft.
///
/// The Rust core computes the administrator-set digest and validates all event
/// shape/field constraints. It returns the exact bytes for platform key providers
/// to sign, the stable event ID, the required administrator-signature count and
/// a recovery proof challenge for Genesis/recovery rotation. No key material is
/// accepted by or returned from this ABI.
#[wasm_bindgen]
pub fn prepare_membership_event(input: &[u8]) -> Vec<u8> {
    let (event, admin_keys) = match parse_event_build_request(input, 1) {
        Ok(value) => value,
        Err(error) => return event_build_error_response(error),
    };
    let admin_count = if event.draft().kind == MembershipEventKind::RemoveAdmin {
        match admin_keys.len().checked_sub(1) {
            Some(value) => value,
            None => {
                return event_build_error_response(AbiError::InvalidEvent(
                    MembershipError::InsufficientSignatures,
                ))
            }
        }
    } else {
        admin_keys.len()
    };
    let required = match required_membership_signatures(event.draft().kind, admin_count) {
        Ok(value) => value,
        Err(error) => return event_build_error_response(AbiError::InvalidEvent(error)),
    };
    let signing_bytes = match event.signing_bytes() {
        Ok(value) => value,
        Err(error) => return event_build_error_response(AbiError::InvalidEvent(error)),
    };
    let recovery_challenge = if matches!(
        event.draft().kind,
        MembershipEventKind::Genesis | MembershipEventKind::RotateRecovery
    ) {
        event.recovery_proof_bytes()
    } else {
        Vec::new()
    };
    let mut writer = match Writer::new_event(0) {
        Ok(value) => value,
        Err(error) => return event_build_error_response(error),
    };
    if writer.u32(signing_bytes.len() as u32).is_err()
        || writer.put(&signing_bytes).is_err()
        || writer.put(event.event_id()).is_err()
        || writer.u8(required as u8).is_err()
        || writer.u16(recovery_challenge.len() as u16).is_err()
        || writer.put(&recovery_challenge).is_err()
    {
        return event_build_error_response(AbiError::OutputTooLarge);
    }
    writer.bytes
}

/// Attach platform-produced signatures, verify them against the supplied active
/// administrator key set, and encode the canonical immutable event envelope.
/// This is not a trust grant: the historical evaluator must still accept the
/// complete event history before the repository commits the event.
#[wasm_bindgen]
pub fn finalize_membership_event(input: &[u8]) -> Vec<u8> {
    let (event, admin_keys) = match parse_event_build_request(input, 2) {
        Ok(value) => value,
        Err(error) => return event_build_error_response(error),
    };
    if let Err(error) = event.verify_signatures(&admin_keys) {
        return event_build_error_response(AbiError::InvalidEvent(error));
    }
    let envelope = match event.encode() {
        Ok(value) => value,
        Err(error) => return event_build_error_response(AbiError::InvalidEvent(error)),
    };
    let mut writer = match Writer::new_event(0) {
        Ok(value) => value,
        Err(error) => return event_build_error_response(error),
    };
    if writer.u32(envelope.len() as u32).is_err() || writer.put(&envelope).is_err() {
        return event_build_error_response(AbiError::OutputTooLarge);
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

    fn encode_event_builder_request(
        mode: u8,
        draft: &MembershipEventDraft,
        administrators: &[TrustedMembershipKey],
        recovery_proof: Option<[u8; 64]>,
        signatures: &[(Vec<u8>, [u8; 64])],
    ) -> Vec<u8> {
        let mut request = Vec::new();
        request.extend_from_slice(EVENT_BUILD_REQUEST_MAGIC);
        request.extend_from_slice(&ABI_VERSION.to_be_bytes());
        request.push(mode);
        request.push(draft.kind as u8);
        for value in [
            &draft.workspace_id,
            &draft.establishment_id,
            &draft.actor_device_id,
        ] {
            request.extend_from_slice(&(value.len() as u16).to_be_bytes());
            request.extend_from_slice(value);
        }
        request.extend_from_slice(&draft.actor_sequence.to_be_bytes());
        match draft.previous_actor_event_id {
            Some(value) => {
                request.push(1);
                request.extend_from_slice(&value);
            }
            None => request.push(0),
        }
        request.extend_from_slice(&(draft.causal_frontier.len() as u16).to_be_bytes());
        for entry in &draft.causal_frontier {
            request.extend_from_slice(&(entry.device_id.len() as u16).to_be_bytes());
            request.extend_from_slice(&entry.device_id);
            request.extend_from_slice(&entry.sequence.to_be_bytes());
        }
        request.extend_from_slice(&(draft.target_device_id.len() as u16).to_be_bytes());
        request.extend_from_slice(&draft.target_device_id);
        for value in [
            draft.target_public_key.as_ref(),
            draft.recovery_public_key.as_ref(),
        ] {
            match value {
                Some(bytes) => {
                    request.push(1);
                    request.extend_from_slice(bytes);
                }
                None => request.push(0),
            }
        }
        request.push(draft.role.map_or(0, |role| role as u8 + 1));
        request.extend_from_slice(&draft.capabilities.to_be_bytes());
        match draft.pake_transcript_hash {
            Some(value) => {
                request.push(1);
                request.extend_from_slice(&value);
            }
            None => request.push(0),
        }
        request.extend_from_slice(&draft.issued_at_ms.to_be_bytes());
        request.extend_from_slice(&(draft.reason.len() as u16).to_be_bytes());
        request.extend_from_slice(&draft.reason);
        request.extend_from_slice(&(administrators.len() as u16).to_be_bytes());
        for admin in administrators {
            request.extend_from_slice(&(admin.device_id.len() as u16).to_be_bytes());
            request.extend_from_slice(&admin.device_id);
            request.extend_from_slice(&admin.public_key);
        }
        if mode == 2 {
            match recovery_proof {
                Some(signature) => {
                    request.push(1);
                    request.extend_from_slice(&signature);
                }
                None => request.push(0),
            }
            request.extend_from_slice(&(signatures.len() as u16).to_be_bytes());
            for (signer, signature) in signatures {
                request.extend_from_slice(&(signer.len() as u16).to_be_bytes());
                request.extend_from_slice(signer);
                request.extend_from_slice(signature);
            }
        }
        request
    }

    fn genesis_builder_fixture() -> (
        MembershipEventDraft,
        Vec<TrustedMembershipKey>,
        SigningKey,
        SigningKey,
        Vec<u8>,
    ) {
        let owner = signing_key(31);
        let recovery = signing_key(32);
        let owner_public_key = public_key(&owner);
        let recovery_public_key = public_key(&recovery);
        let owner_device_id = b"owner-builder".to_vec();
        let administrators = vec![TrustedMembershipKey {
            device_id: owner_device_id.clone(),
            public_key: owner_public_key,
        }];
        let admin_set_digest = membership_admin_set_digest(&administrators).unwrap();
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::Genesis,
            workspace_id: b"workspace-builder".to_vec(),
            establishment_id: b"building-builder".to_vec(),
            actor_device_id: owner_device_id.clone(),
            actor_sequence: 1,
            previous_actor_event_id: None,
            causal_frontier: Vec::new(),
            admin_set_digest,
            target_device_id: owner_device_id,
            target_public_key: Some(owner_public_key),
            recovery_public_key: Some(recovery_public_key),
            role: Some(MembershipRole::Administrator),
            capabilities: MEMBERSHIP_CAPABILITY_P2P_EVENTS,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_123,
            reason: b"created by event builder".to_vec(),
        };
        (
            draft,
            administrators,
            owner,
            recovery,
            b"owner-builder".to_vec(),
        )
    }

    #[test]
    fn rust_event_builder_prepares_signs_finalizes_and_verifies_genesis() {
        let (draft, administrators, owner, recovery, owner_device_id) = genesis_builder_fixture();
        let prepare_request = encode_event_builder_request(1, &draft, &administrators, None, &[]);
        let prepared = prepare_membership_event(&prepare_request);
        assert_eq!(&prepared[..8], EVENT_BUILD_RESPONSE_MAGIC);
        assert_eq!(prepared[10], 0);
        let signing_length = u32::from_be_bytes(prepared[11..15].try_into().unwrap()) as usize;
        let signing_start = 15;
        let signing_end = signing_start + signing_length;
        let signing_bytes = &prepared[signing_start..signing_end];
        let event_id = &prepared[signing_end..signing_end + EVENT_ID_LENGTH];
        let required = prepared[signing_end + EVENT_ID_LENGTH];
        assert_eq!(required, 1);
        let proof_length_offset = signing_end + EVENT_ID_LENGTH + 1;
        let proof_length = u16::from_be_bytes([
            prepared[proof_length_offset],
            prepared[proof_length_offset + 1],
        ]) as usize;
        assert_eq!(
            proof_length,
            b"APPMEMB1-RECOVERY-PROOF".len() + EVENT_ID_LENGTH
        );
        let proof_start = proof_length_offset + 2;
        let proof = &prepared[proof_start..proof_start + proof_length];
        assert_eq!(proof.len(), proof_length);

        let owner_signature = signature_bytes(owner.sign(signing_bytes));
        let recovery_signature = signature_bytes(recovery.sign(proof));
        let finalize_request = encode_event_builder_request(
            2,
            &draft,
            &administrators,
            Some(recovery_signature),
            &[(owner_device_id, owner_signature)],
        );
        let finalized = finalize_membership_event(&finalize_request);
        assert_eq!(&finalized[..8], EVENT_BUILD_RESPONSE_MAGIC);
        assert_eq!(finalized[10], 0);
        let envelope_length = u32::from_be_bytes(finalized[11..15].try_into().unwrap()) as usize;
        let envelope = &finalized[15..15 + envelope_length];
        assert_eq!(15 + envelope_length, finalized.len());

        let event = MembershipEvent::decode(envelope).unwrap();
        assert_eq!(event.event_id().as_slice(), event_id);
        let anchor = TrustedGenesisAnchor::new(
            draft.workspace_id.clone(),
            draft.establishment_id.clone(),
            draft.actor_device_id.clone(),
            draft.target_public_key.unwrap(),
        )
        .unwrap();
        assert_eq!(event.verify_trusted_genesis(&anchor).unwrap(), 1);
    }

    #[test]
    fn rust_event_builder_rejects_invalid_platform_signatures_and_actor_scope() {
        let (draft, administrators, owner, recovery, owner_device_id) = genesis_builder_fixture();
        let prepare_request = encode_event_builder_request(1, &draft, &administrators, None, &[]);
        let prepared = prepare_membership_event(&prepare_request);
        let signing_length = u32::from_be_bytes(prepared[11..15].try_into().unwrap()) as usize;
        let signing_bytes = &prepared[15..15 + signing_length];
        let proof_offset = 15 + signing_length + EVENT_ID_LENGTH + 1;
        let proof_length =
            u16::from_be_bytes([prepared[proof_offset], prepared[proof_offset + 1]]) as usize;
        let proof = &prepared[proof_offset + 2..proof_offset + 2 + proof_length];
        let invalid_owner_signature = [0u8; 64];
        let recovery_signature = signature_bytes(recovery.sign(proof));
        let finalize_request = encode_event_builder_request(
            2,
            &draft,
            &administrators,
            Some(recovery_signature),
            &[(owner_device_id, invalid_owner_signature)],
        );
        let rejected = finalize_membership_event(&finalize_request);
        assert_eq!(rejected[10], 1);
        assert_eq!(u16::from_be_bytes([rejected[11], rejected[12]]), 5);

        let mut wrong_actor = draft;
        wrong_actor.actor_device_id = b"not-an-admin".to_vec();
        let wrong_actor_request =
            encode_event_builder_request(1, &wrong_actor, &administrators, None, &[]);
        let rejected = prepare_membership_event(&wrong_actor_request);
        assert_eq!(rejected[10], 1);
        assert_eq!(u16::from_be_bytes([rejected[11], rejected[12]]), 5);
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
