#![forbid(unsafe_code)]
#![deny(missing_docs)]

//! Shared SPAKE2+ enrollment core for Appointment.
//!
//! This crate implements the PIN-to-SPAKE2+ protocol layer and re-exports the
//! deterministic membership authorization core. PAKE success alone does not
//! authorize a device, persist membership, provide a transport, or enable PMS
//! mutations. Callers must still enforce inviter approval, signed admission
//! and durable membership before activation.

use alloc::vec::Vec;
use argon2::{Algorithm, Argon2, Block, Params, Version};
use pakery_core::crypto::{CpaceGroup, Hash, Kdf};
use pakery_core::SharedSecret;
use pakery_crypto::{HkdfSha256, P256Group, Sha256Hash, Spake2PlusP256};
use pakery_spake2plus::{compute_verifier, Prover, ProverState, Verifier, VerifierState};
use rand_core::CryptoRng;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use zeroize::{Zeroize, Zeroizing};

pub mod noise_transport;
pub mod noise_tcp;
pub use noise_tcp::{NoiseTcpConnection, NoiseTcpListener, MAX_NOISE_MESSAGE_BYTES};
pub use noise_transport::{
    NoiseHandshake, NoiseRole, NoiseSessionBinding, NoiseTransportSession, MAX_NOISE_BINDING_BYTES,
    MAX_NOISE_CIPHERTEXT_FRAME_BYTES, MAX_NOISE_HANDSHAKE_MESSAGE_BYTES,
    MAX_NOISE_PLAINTEXT_FRAME_BYTES,
};

extern crate alloc;

pub use appointment_membership_core::*;

/// Number of ASCII decimal digits in an enrollment PIN.
pub const PIN_LENGTH: usize = 10;
/// Encoded uncompressed P-256 point length in bytes.
pub const P256_POINT_LENGTH: usize = 65;
/// SPAKE2+ key-confirmation message length in bytes.
pub const CONFIRMATION_LENGTH: usize = 32;
const SALT_LENGTH: usize = 16;
const MAX_FAILED_ATTEMPTS: u8 = 5;
const INVITE_LIFETIME: Duration = Duration::from_secs(300);
const INVITE_ID_LENGTH: usize = 16;
const ARGON2_MEMORY_KIB: u32 = 64 * 1024;
const ARGON2_ITERATIONS: u32 = 3;
const ARGON2_PARALLELISM: u32 = 4;
const ARGON2_OUTPUT_LENGTH: usize = 80;
/// Maximum encoded Prover or Verifier identity length in bytes.
pub const MAX_IDENTITY_LENGTH: usize = 256;
/// Maximum application-specific transcript binding context length in bytes.
pub const MAX_BINDING_CONTEXT_LENGTH: usize = 4096;
const MAX_PROTOCOL_CONTEXT_LENGTH: usize = 8192;
const CONTEXT_WIRE_MAGIC: &[u8; 8] = b"APPEPAKE";
const CONTEXT_WIRE_VERSION: u16 = 1;
/// Maximum encoded public invite-context packet length in bytes.
pub const MAX_CONTEXT_WIRE_LENGTH: usize = 8
    + 2
    + INVITE_ID_LENGTH
    + SALT_LENGTH
    + 2
    + MAX_IDENTITY_LENGTH
    + 2
    + MAX_IDENTITY_LENGTH
    + 4
    + MAX_BINDING_CONTEXT_LENGTH;
const PROTOCOL_CONTEXT_PREFIX: &[u8] = b"appointment:p2p:enrollment:spake2plus:v1";
const KDF_PROFILE_ID: &[u8] = b"argon2id-v1:m=65536,t=3,p=4,out=80";

type SecretScalar = Zeroizing<<P256Group as CpaceGroup>::Scalar>;

/// Errors returned by the enrollment PAKE core.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PakeCoreError {
    /// The PIN is not exactly ten ASCII decimal digits.
    InvalidPin,
    /// A device identity or protocol context is outside its strict size bounds.
    InvalidContext,
    /// The operating-system CSPRNG failed.
    EntropyUnavailable,
    /// Argon2id or scalar derivation failed.
    KdfFailure,
    /// An externally supplied PAKE message has an invalid length.
    InvalidMessage,
    /// The five-attempt invite budget has been exhausted.
    InviteLocked,
    /// The invite has already been consumed or invalidated.
    InviteConsumed,
    /// The five-minute invite lifetime has elapsed.
    InviteExpired,
    /// Another PAKE attempt is currently active for this invite.
    InviteBusy,
    /// Internal synchronized invite state is unavailable.
    InternalState,
    /// SPAKE2+ rejected a point, confirmation or state transition.
    ProtocolFailure,
}

/// Public, versioned SPAKE2+ context exchanged with the joining device.
///
/// The context binds a fresh invite ID and salt, both stable device identities,
/// the KDF profile and caller-supplied canonical scope metadata. The caller
/// should include the establishment/workspace digest and membership frontier
/// in binding_context; do not put secrets or the PIN there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PakeContext {
    invite_id: [u8; INVITE_ID_LENGTH],
    salt: [u8; SALT_LENGTH],
    id_prover: Vec<u8>,
    id_verifier: Vec<u8>,
    binding_context: Vec<u8>,
}

impl PakeContext {
    /// Generate a fresh invite ID and 128-bit Argon2id salt using the OS CSPRNG.
    ///
    /// id_prover is the joining installation identity; id_verifier is the
    /// already-authorized inviter identity. Create this context only after the
    /// joining device ID is known and the inviter has approved its fingerprint.
    pub fn generate(
        id_prover: &[u8],
        id_verifier: &[u8],
        binding_context: &[u8],
    ) -> Result<Self, PakeCoreError> {
        let mut invite_id = [0u8; INVITE_ID_LENGTH];
        let mut salt = [0u8; SALT_LENGTH];
        getrandom::fill(&mut invite_id).map_err(|_| PakeCoreError::EntropyUnavailable)?;
        getrandom::fill(&mut salt).map_err(|_| PakeCoreError::EntropyUnavailable)?;
        Self::from_parts(invite_id, salt, id_prover, id_verifier, binding_context)
    }

    /// Reconstruct public context received from the inviter.
    ///
    /// The caller must authenticate the source and compare the device IDs to
    /// the locally expected identities before starting the PAKE exchange.
    pub fn from_parts(
        invite_id: [u8; INVITE_ID_LENGTH],
        salt: [u8; SALT_LENGTH],
        id_prover: &[u8],
        id_verifier: &[u8],
        binding_context: &[u8],
    ) -> Result<Self, PakeCoreError> {
        if id_prover.is_empty()
            || id_verifier.is_empty()
            || id_prover == id_verifier
            || id_prover.len() > MAX_IDENTITY_LENGTH
            || id_verifier.len() > MAX_IDENTITY_LENGTH
            || binding_context.len() > MAX_BINDING_CONTEXT_LENGTH
            || invite_id.iter().all(|byte| *byte == 0)
            || salt.iter().all(|byte| *byte == 0)
        {
            return Err(PakeCoreError::InvalidContext);
        }

        Ok(Self {
            invite_id,
            salt,
            id_prover: id_prover.to_vec(),
            id_verifier: id_verifier.to_vec(),
            binding_context: binding_context.to_vec(),
        })
    }

    /// Return the opaque 128-bit invite identifier.
    pub fn invite_id(&self) -> &[u8; INVITE_ID_LENGTH] {
        &self.invite_id
    }

    /// Return the public per-invite Argon2id salt.
    pub fn salt(&self) -> &[u8; SALT_LENGTH] {
        &self.salt
    }

    /// Return the joining device identity bound into the PAKE transcript.
    pub fn id_prover(&self) -> &[u8] {
        &self.id_prover
    }

    /// Return the inviter device identity bound into the PAKE transcript.
    pub fn id_verifier(&self) -> &[u8] {
        &self.id_verifier
    }

    /// Return caller-supplied canonical scope metadata.
    pub fn binding_context(&self) -> &[u8] {
        &self.binding_context
    }

    /// Encode the public invite context using the canonical version-1 wire format.
    ///
    /// Layout: magic (8), version (u16 BE), invite ID (16), salt (16), Prover
    /// ID length and bytes (u16 BE), Verifier ID length and bytes (u16 BE),
    /// then binding-context length and bytes (u32 BE). The PIN and all secrets
    /// are excluded. The caller must authenticate the inviter independently.
    pub fn encode(&self) -> Result<Vec<u8>, PakeCoreError> {
        let prover_len =
            u16::try_from(self.id_prover.len()).map_err(|_| PakeCoreError::InvalidContext)?;
        let verifier_len =
            u16::try_from(self.id_verifier.len()).map_err(|_| PakeCoreError::InvalidContext)?;
        let binding_len =
            u32::try_from(self.binding_context.len()).map_err(|_| PakeCoreError::InvalidContext)?;

        let mut wire = Vec::with_capacity(
            8 + 2
                + INVITE_ID_LENGTH
                + SALT_LENGTH
                + 2
                + self.id_prover.len()
                + 2
                + self.id_verifier.len()
                + 4
                + self.binding_context.len(),
        );
        wire.extend_from_slice(CONTEXT_WIRE_MAGIC);
        wire.extend_from_slice(&CONTEXT_WIRE_VERSION.to_be_bytes());
        wire.extend_from_slice(&self.invite_id);
        wire.extend_from_slice(&self.salt);
        wire.extend_from_slice(&prover_len.to_be_bytes());
        wire.extend_from_slice(&self.id_prover);
        wire.extend_from_slice(&verifier_len.to_be_bytes());
        wire.extend_from_slice(&self.id_verifier);
        wire.extend_from_slice(&binding_len.to_be_bytes());
        wire.extend_from_slice(&self.binding_context);

        if wire.len() > MAX_CONTEXT_WIRE_LENGTH {
            return Err(PakeCoreError::InvalidContext);
        }
        Ok(wire)
    }

    /// Decode an untrusted version-1 invite context with strict size limits.
    ///
    /// Unknown versions, truncated fields, oversized lengths and trailing bytes
    /// are rejected. This encoding is public metadata, not an authentication
    /// mechanism; the caller must verify the inviter and device identities.
    pub fn decode(wire: &[u8]) -> Result<Self, PakeCoreError> {
        if wire.len() > MAX_CONTEXT_WIRE_LENGTH {
            return Err(PakeCoreError::InvalidContext);
        }
        let mut cursor = 0usize;
        if take_wire(wire, &mut cursor, CONTEXT_WIRE_MAGIC.len())? != CONTEXT_WIRE_MAGIC {
            return Err(PakeCoreError::InvalidContext);
        }
        let version = u16::from_be_bytes(
            take_wire(wire, &mut cursor, 2)?
                .try_into()
                .map_err(|_| PakeCoreError::InvalidContext)?,
        );
        if version != CONTEXT_WIRE_VERSION {
            return Err(PakeCoreError::InvalidContext);
        }

        let mut invite_id = [0u8; INVITE_ID_LENGTH];
        invite_id.copy_from_slice(take_wire(wire, &mut cursor, INVITE_ID_LENGTH)?);
        let mut salt = [0u8; SALT_LENGTH];
        salt.copy_from_slice(take_wire(wire, &mut cursor, SALT_LENGTH)?);

        let prover_len = u16::from_be_bytes(
            take_wire(wire, &mut cursor, 2)?
                .try_into()
                .map_err(|_| PakeCoreError::InvalidContext)?,
        ) as usize;
        if prover_len == 0 || prover_len > MAX_IDENTITY_LENGTH {
            return Err(PakeCoreError::InvalidContext);
        }
        let id_prover = take_wire(wire, &mut cursor, prover_len)?;

        let verifier_len = u16::from_be_bytes(
            take_wire(wire, &mut cursor, 2)?
                .try_into()
                .map_err(|_| PakeCoreError::InvalidContext)?,
        ) as usize;
        if verifier_len == 0 || verifier_len > MAX_IDENTITY_LENGTH {
            return Err(PakeCoreError::InvalidContext);
        }
        let id_verifier = take_wire(wire, &mut cursor, verifier_len)?;

        let binding_len = u32::from_be_bytes(
            take_wire(wire, &mut cursor, 4)?
                .try_into()
                .map_err(|_| PakeCoreError::InvalidContext)?,
        ) as usize;
        if binding_len > MAX_BINDING_CONTEXT_LENGTH {
            return Err(PakeCoreError::InvalidContext);
        }
        let binding_context = take_wire(wire, &mut cursor, binding_len)?;
        if cursor != wire.len() {
            return Err(PakeCoreError::InvalidContext);
        }

        Self::from_parts(invite_id, salt, id_prover, id_verifier, binding_context)
    }

    fn transcript_context(&self) -> Result<Vec<u8>, PakeCoreError> {
        let mut context = Vec::with_capacity(
            PROTOCOL_CONTEXT_PREFIX.len()
                + KDF_PROFILE_ID.len()
                + INVITE_ID_LENGTH
                + SALT_LENGTH
                + self.binding_context.len()
                + 64,
        );
        append_field(&mut context, PROTOCOL_CONTEXT_PREFIX)?;
        append_field(&mut context, b"P256-SHA256-HKDF-SHA256-HMAC-SHA256")?;
        append_field(&mut context, KDF_PROFILE_ID)?;
        append_field(&mut context, &self.invite_id)?;
        append_field(&mut context, &self.salt)?;
        append_field(&mut context, &self.binding_context)?;
        if context.len() > MAX_PROTOCOL_CONTEXT_LENGTH {
            return Err(PakeCoreError::InvalidContext);
        }
        Ok(context)
    }
}

/// Mutable inviter-side state shared by an invite handle and its in-flight PAKE session.
struct InviteState {
    w0: Option<SecretScalar>,
    verifier_point: Option<Vec<u8>>,
    context: PakeContext,
    expires_at: Instant,
    failed_attempts: u8,
    consumed: bool,
    active_attempt: Option<u64>,
    next_attempt_id: u64,
}

impl InviteState {
    fn is_expired(&self) -> bool {
        Instant::now() >= self.expires_at
    }

    fn lock_if_exhausted(&mut self) {
        if self.failed_attempts >= MAX_FAILED_ATTEMPTS {
            self.invalidate();
        }
    }

    fn invalidate(&mut self) {
        self.w0.take();
        self.verifier_point.take();
        self.active_attempt = None;
        self.consumed = true;
    }
}

/// Inviter-side SPAKE2+ verifier handle, held in memory for one invite.
///
/// It retains only w0 and L = w1*G, not the plaintext PIN or w1. The invite
/// enforces a five-minute lifetime, a five-attempt budget and one-time use.
/// Its shared state allows a verifier session to cross an asynchronous FFI
/// boundary without retaining a Rust borrow into the invite handle.
pub struct PakeInvite {
    state: Arc<Mutex<InviteState>>,
}

impl PakeInvite {
    /// Derive an augmented SPAKE2+ verifier from a ten-digit PIN.
    ///
    /// The inviter must already have approved the joining device fingerprint.
    /// The invite is memory-only, expires after five minutes and permits at
    /// most five attempts, including malformed or abandoned attempts.
    pub fn create(pin: &[u8], context: PakeContext) -> Result<Self, PakeCoreError> {
        Self::create_with_lifetime(pin, context, INVITE_LIFETIME)
    }

    fn create_with_lifetime(
        pin: &[u8],
        context: PakeContext,
        lifetime: Duration,
    ) -> Result<Self, PakeCoreError> {
        let (w0, w1) = derive_pin_scalars(pin, &context)?;
        let verifier_point = compute_verifier::<Spake2PlusP256>(&w1);
        let expires_at = Instant::now()
            .checked_add(lifetime)
            .ok_or(PakeCoreError::InvalidContext)?;
        Ok(Self {
            state: Arc::new(Mutex::new(InviteState {
                w0: Some(w0),
                verifier_point: Some(verifier_point),
                context,
                expires_at,
                failed_attempts: 0,
                consumed: false,
                active_attempt: None,
                next_attempt_id: 1,
            })),
        })
    }

    /// Return the number of remaining PAKE attempts.
    ///
    /// A poisoned state lock fails closed and reports no remaining attempts.
    pub fn remaining_attempts(&self) -> u8 {
        match self.state.lock() {
            Ok(state) if !state.consumed && !state.is_expired() => {
                MAX_FAILED_ATTEMPTS.saturating_sub(state.failed_attempts)
            }
            _ => 0,
        }
    }

    /// Return the monotonic time remaining before this invite expires.
    pub fn remaining_lifetime(&self) -> Duration {
        match self.state.lock() {
            Ok(state) if !state.consumed => {
                state.expires_at.saturating_duration_since(Instant::now())
            }
            _ => Duration::ZERO,
        }
    }

    /// Return whether the five-minute invite lifetime has elapsed.
    pub fn is_expired(&self) -> bool {
        self.state
            .lock()
            .map(|state| state.is_expired())
            .unwrap_or(true)
    }

    /// Explicitly invalidate the invite and wipe its verifier scalar.
    pub fn cancel(&self) -> Result<(), PakeCoreError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| PakeCoreError::InternalState)?;
        state.invalidate();
        Ok(())
    }

    /// Process the joiner's first SPAKE2+ message using the OS CSPRNG.
    pub fn start(
        &self,
        share_p: &[u8],
    ) -> Result<(Vec<u8>, Vec<u8>, PakeVerifierSession), PakeCoreError> {
        let mut rng = rand_core::UnwrapErr(getrandom::SysRng);
        self.start_with_rng(share_p, &mut rng)
    }

    /// Deterministic-RNG entry point for cross-platform protocol tests.
    ///
    /// The invite lock permits only one in-flight attempt. Every accepted start
    /// consumes one attempt, including malformed input or an abandoned session.
    /// The returned session owns an Arc handle, not a borrow into this object.
    pub fn start_with_rng(
        &self,
        share_p: &[u8],
        rng: &mut impl CryptoRng,
    ) -> Result<(Vec<u8>, Vec<u8>, PakeVerifierSession), PakeCoreError> {
        let mut invite = self
            .state
            .lock()
            .map_err(|_| PakeCoreError::InternalState)?;

        if invite.is_expired() {
            invite.invalidate();
            return Err(PakeCoreError::InviteExpired);
        }
        if invite.failed_attempts >= MAX_FAILED_ATTEMPTS {
            invite.invalidate();
            return Err(PakeCoreError::InviteLocked);
        }
        if invite.consumed {
            return Err(PakeCoreError::InviteConsumed);
        }
        if invite.active_attempt.is_some() {
            return Err(PakeCoreError::InviteBusy);
        }

        let attempt_id = invite.next_attempt_id;
        invite.next_attempt_id = invite
            .next_attempt_id
            .checked_add(1)
            .ok_or(PakeCoreError::InternalState)?;
        invite.failed_attempts += 1;
        invite.active_attempt = Some(attempt_id);

        if share_p.len() != P256_POINT_LENGTH {
            invite.active_attempt = None;
            invite.lock_if_exhausted();
            return Err(PakeCoreError::InvalidMessage);
        }

        let protocol_context = match invite.context.transcript_context() {
            Ok(context) => context,
            Err(error) => {
                invite.active_attempt = None;
                invite.lock_if_exhausted();
                return Err(error);
            }
        };
        let context_hash = match context_hash(&protocol_context) {
            Ok(hash) => hash,
            Err(error) => {
                invite.active_attempt = None;
                invite.lock_if_exhausted();
                return Err(error);
            }
        };
        let Some(w0) = invite.w0.as_ref() else {
            invite.active_attempt = None;
            invite.invalidate();
            return Err(PakeCoreError::InviteConsumed);
        };
        let Some(verifier_point) = invite.verifier_point.as_ref() else {
            invite.active_attempt = None;
            invite.invalidate();
            return Err(PakeCoreError::InviteConsumed);
        };

        let protocol_result = Verifier::<Spake2PlusP256>::start(
            share_p,
            w0,
            verifier_point,
            &protocol_context,
            &invite.context.id_prover,
            &invite.context.id_verifier,
            rng,
        );

        let (share_v, confirm_v, state) = match protocol_result {
            Ok(result) => result,
            Err(_) => {
                invite.active_attempt = None;
                invite.lock_if_exhausted();
                return Err(PakeCoreError::ProtocolFailure);
            }
        };

        let invite_handle = Arc::clone(&self.state);
        drop(invite);

        Ok((
            share_v,
            confirm_v,
            PakeVerifierSession {
                state: Some(state),
                context_hash,
                invite: invite_handle,
                attempt_id,
                completed: false,
            },
        ))
    }
}

impl Drop for PakeInvite {
    fn drop(&mut self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.invalidate();
    }
}

/// Joiner-side SPAKE2+ state after sending the first public share.
pub struct PakeJoinerSession {
    state: Option<ProverState<Spake2PlusP256>>,
    context_hash: [u8; 32],
}

impl PakeJoinerSession {
    /// Start SPAKE2+ using the OS CSPRNG.
    pub fn start(pin: &[u8], context: &PakeContext) -> Result<(Vec<u8>, Self), PakeCoreError> {
        let mut rng = rand_core::UnwrapErr(getrandom::SysRng);
        Self::start_with_rng(pin, context, &mut rng)
    }

    /// Deterministic-RNG entry point for cross-platform protocol tests.
    pub fn start_with_rng(
        pin: &[u8],
        context: &PakeContext,
        rng: &mut impl CryptoRng,
    ) -> Result<(Vec<u8>, Self), PakeCoreError> {
        let (w0, w1) = derive_pin_scalars(pin, context)?;
        let protocol_context = context.transcript_context()?;
        let context_hash = context_hash(&protocol_context)?;
        let (share_p, state) = Prover::<Spake2PlusP256>::start(
            &w0,
            &w1,
            &protocol_context,
            &context.id_prover,
            &context.id_verifier,
            rng,
        )
        .map_err(|_| PakeCoreError::ProtocolFailure)?;

        Ok((
            share_p,
            Self {
                state: Some(state),
                context_hash,
            },
        ))
    }

    /// Verify the inviter's key confirmation and return the joiner's confirmation.
    ///
    /// This consumes the session. A second call or replay requires a new PAKE
    /// execution and a new ephemeral scalar.
    pub fn finish(
        mut self,
        share_v: &[u8],
        confirm_v: &[u8],
    ) -> Result<(Vec<u8>, SessionKey), PakeCoreError> {
        if share_v.len() != P256_POINT_LENGTH || confirm_v.len() != CONFIRMATION_LENGTH {
            return Err(PakeCoreError::InvalidMessage);
        }
        let state = self.state.take().ok_or(PakeCoreError::ProtocolFailure)?;
        let output = state
            .finish(share_v, confirm_v)
            .map_err(|_| PakeCoreError::ProtocolFailure)?;
        let confirm_p = output.confirm_p.clone();
        let session_key = output.into_session_key();
        Ok((
            confirm_p,
            SessionKey {
                secret: session_key,
                context_hash: self.context_hash,
            },
        ))
    }
}

/// Inviter-side SPAKE2+ state awaiting the joiner's key confirmation.
///
/// This session is owned and can be stored behind an opaque native handle.
pub struct PakeVerifierSession {
    state: Option<VerifierState>,
    context_hash: [u8; 32],
    invite: Arc<Mutex<InviteState>>,
    attempt_id: u64,
    completed: bool,
}

impl PakeVerifierSession {
    /// Verify the joiner's confirmation and return the established shared secret.
    ///
    /// This consumes the session. A successful confirmation invalidates the
    /// invite and wipes its verifier scalar. A failed or abandoned attempt
    /// consumes one attempt from the invite's five-attempt budget.
    pub fn finish(mut self, confirm_p: &[u8]) -> Result<SessionKey, PakeCoreError> {
        let mut invite = self
            .invite
            .lock()
            .map_err(|_| PakeCoreError::InternalState)?;

        if invite.active_attempt != Some(self.attempt_id) || invite.consumed {
            self.completed = true;
            return Err(PakeCoreError::InviteConsumed);
        }
        if invite.is_expired() {
            invite.invalidate();
            self.completed = true;
            return Err(PakeCoreError::InviteExpired);
        }
        if confirm_p.len() != CONFIRMATION_LENGTH {
            invite.active_attempt = None;
            invite.lock_if_exhausted();
            self.completed = true;
            return Err(PakeCoreError::InvalidMessage);
        }

        let state = self.state.take().ok_or(PakeCoreError::InternalState)?;
        match state.finish(confirm_p) {
            Ok(output) => {
                invite.invalidate();
                self.completed = true;
                Ok(SessionKey {
                    secret: output.into_session_key(),
                    context_hash: self.context_hash,
                })
            }
            Err(_) => {
                invite.active_attempt = None;
                invite.lock_if_exhausted();
                self.completed = true;
                Err(PakeCoreError::ProtocolFailure)
            }
        }
    }
}

impl Drop for PakeVerifierSession {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        let mut invite = self
            .invite
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if invite.active_attempt == Some(self.attempt_id) {
            invite.active_attempt = None;
            invite.lock_if_exhausted();
        }
    }
}

/// Opaque PAKE shared secret. It is deliberately not exposed to JavaScript or JNI.
pub struct SessionKey {
    secret: SharedSecret,
    context_hash: [u8; 32],
}

impl SessionKey {
    /// Derive a domain-separated 32-byte PSK for the subsequent Noise transport.
    ///
    /// The returned key must remain in Rust, be passed directly to the selected
    /// Noise implementation, and be zeroized after the handshake. Never return
    /// it through JNI/Capacitor, log it, persist it or use it as a database key.
    pub fn derive_noise_psk(&self) -> Result<Zeroizing<[u8; 32]>, PakeCoreError> {
        let prk = HkdfSha256::extract(&self.context_hash, self.secret.as_bytes());
        let expanded = HkdfSha256::expand(&prk, b"appointment:p2p:noise-psk:v1", 32)
            .map_err(|_| PakeCoreError::KdfFailure)?;
        let mut psk = Zeroizing::new([0u8; 32]);
        psk.copy_from_slice(&expanded);
        Ok(psk)
    }
}

fn context_hash(context: &[u8]) -> Result<[u8; 32], PakeCoreError> {
    let digest = Sha256Hash::digest(context);
    digest.try_into().map_err(|_| PakeCoreError::KdfFailure)
}

/// Compute the canonical, non-secret hash of a successfully confirmed PAKE exchange.
///
/// Both peers call this only after their local PAKE state machine has accepted the
/// remote key confirmation. The hash binds the exact public invite context and all
/// four public SPAKE2+ messages; it is suitable for inclusion in a signed membership
/// admission event, but is not itself proof of successful PAKE or inviter approval.
///
/// Transcript layout is a sequence of u64 little-endian length-prefixed fields:
/// domain separator, canonical context wire, Prover share, Verifier share,
/// Verifier confirmation, Prover confirmation.
pub fn compute_pake_transcript_hash(
    context_wire: &[u8],
    share_p: &[u8],
    share_v: &[u8],
    confirm_v: &[u8],
    confirm_p: &[u8],
) -> Result<[u8; 32], PakeCoreError> {
    if share_p.len() != P256_POINT_LENGTH
        || share_v.len() != P256_POINT_LENGTH
        || confirm_v.len() != CONFIRMATION_LENGTH
        || confirm_p.len() != CONFIRMATION_LENGTH
    {
        return Err(PakeCoreError::InvalidMessage);
    }
    let context = PakeContext::decode(context_wire)?;
    if context.encode()?.as_slice() != context_wire {
        return Err(PakeCoreError::InvalidContext);
    }

    let mut transcript = Vec::with_capacity(
        64 + context_wire.len() + share_p.len() + share_v.len() + confirm_v.len() + confirm_p.len(),
    );
    append_field(&mut transcript, b"appointment:p2p:spake2plus:transcript:v1")?;
    append_field(&mut transcript, context_wire)?;
    append_field(&mut transcript, share_p)?;
    append_field(&mut transcript, share_v)?;
    append_field(&mut transcript, confirm_v)?;
    append_field(&mut transcript, confirm_p)?;
    context_hash(&transcript)
}

fn derive_pin_scalars(
    pin: &[u8],
    context: &PakeContext,
) -> Result<(SecretScalar, SecretScalar), PakeCoreError> {
    if pin.len() != PIN_LENGTH || !pin.iter().all(u8::is_ascii_digit) {
        return Err(PakeCoreError::InvalidPin);
    }

    let mut kdf_input = Zeroizing::new(Vec::with_capacity(
        pin.len() + context.id_prover.len() + context.id_verifier.len() + 24,
    ));
    append_field(&mut kdf_input, pin)?;
    append_field(&mut kdf_input, &context.id_prover)?;
    append_field(&mut kdf_input, &context.id_verifier)?;

    let params = Params::new(
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
        Some(ARGON2_OUTPUT_LENGTH),
    )
    .map_err(|_| PakeCoreError::KdfFailure)?;
    let block_count = params.block_count();
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);

    // Allocate and wipe Argon2's memory matrix ourselves. The upstream
    // pakery::Argon2idKsf intentionally uses a fixed OPAQUE salt and is not
    // suitable for this per-invite SPAKE2+ profile.
    let mut blocks: Zeroizing<Vec<Block>> = Zeroizing::new(Vec::new());
    blocks
        .try_reserve_exact(block_count)
        .map_err(|_| PakeCoreError::KdfFailure)?;
    blocks.resize(block_count, Block::new());

    let mut output = Zeroizing::new(alloc::vec![0u8; ARGON2_OUTPUT_LENGTH]);
    argon2
        .hash_password_into_with_memory(
            &kdf_input,
            &context.salt,
            output.as_mut_slice(),
            blocks.as_mut_slice(),
        )
        .map_err(|_| PakeCoreError::KdfFailure)?;

    // RFC 9383 section 3.2 requires 80 bytes for P-256: two 320-bit integers.
    // pakery's P256Group reducer accepts exactly 64 bytes, so preserve each
    // 40-byte integer by left-padding it with 24 zero bytes.
    let mut w0_wide = Zeroizing::new([0u8; 64]);
    let mut w1_wide = Zeroizing::new([0u8; 64]);
    w0_wide[24..].copy_from_slice(&output[..40]);
    w1_wide[24..].copy_from_slice(&output[40..]);

    let w0 = <P256Group as CpaceGroup>::scalar_from_wide_bytes(&w0_wide[..])
        .map_err(|_| PakeCoreError::KdfFailure)?;
    let w1 = <P256Group as CpaceGroup>::scalar_from_wide_bytes(&w1_wide[..])
        .map_err(|_| PakeCoreError::KdfFailure)?;

    w0_wide.zeroize();
    w1_wide.zeroize();
    Ok((Zeroizing::new(w0), Zeroizing::new(w1)))
}

fn take_wire<'a>(
    wire: &'a [u8],
    cursor: &mut usize,
    length: usize,
) -> Result<&'a [u8], PakeCoreError> {
    let end = (*cursor)
        .checked_add(length)
        .ok_or(PakeCoreError::InvalidContext)?;
    let value = wire
        .get(*cursor..end)
        .ok_or(PakeCoreError::InvalidContext)?;
    *cursor = end;
    Ok(value)
}

fn append_field(target: &mut Vec<u8>, value: &[u8]) -> Result<(), PakeCoreError> {
    let length = u64::try_from(value.len()).map_err(|_| PakeCoreError::InvalidContext)?;
    target.extend_from_slice(&length.to_le_bytes());
    target.extend_from_slice(value);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand_chacha::ChaCha20Rng;
    use rand_core::SeedableRng;

    const PIN: &[u8] = b"0042718395";

    fn context() -> PakeContext {
        PakeContext::from_parts(
            [0x11; INVITE_ID_LENGTH],
            [0x22; SALT_LENGTH],
            b"joining-device-uuid",
            b"inviter-device-uuid",
            b"workspace-digest-v1|establishment-digest-v1|membership-frontier-0",
        )
        .unwrap()
    }

    fn deterministic_rng(seed: u8) -> ChaCha20Rng {
        ChaCha20Rng::from_seed([seed; 32])
    }

    #[test]
    fn pin_requires_exactly_ten_ascii_digits() {
        let ctx = context();
        assert_eq!(
            PakeInvite::create(b"123456789", ctx.clone()).err(),
            Some(PakeCoreError::InvalidPin)
        );
        assert_eq!(
            PakeInvite::create(b"12345678901", ctx.clone()).err(),
            Some(PakeCoreError::InvalidPin)
        );
        assert_eq!(
            PakeInvite::create(b"12345A7890", ctx).err(),
            Some(PakeCoreError::InvalidPin)
        );
    }

    #[test]
    fn context_wire_round_trips_canonical_public_fields() {
        let original = context();
        let wire = original.encode().unwrap();
        let decoded = PakeContext::decode(&wire).unwrap();
        assert_eq!(decoded, original);
    }

    #[test]
    fn context_wire_rejects_unknown_version_truncation_and_trailing_bytes() {
        let original = context();
        let wire = original.encode().unwrap();

        let mut unknown_version = wire.clone();
        unknown_version[8..10].copy_from_slice(&2u16.to_be_bytes());
        assert_eq!(
            PakeContext::decode(&unknown_version).err(),
            Some(PakeCoreError::InvalidContext)
        );
        assert_eq!(
            PakeContext::decode(&wire[..wire.len() - 1]).err(),
            Some(PakeCoreError::InvalidContext)
        );

        let mut trailing = wire;
        trailing.push(0);
        assert_eq!(
            PakeContext::decode(&trailing).err(),
            Some(PakeCoreError::InvalidContext)
        );
    }

    #[test]
    fn context_wire_rejects_oversized_identity_length_before_allocation() {
        let mut wire = context().encode().unwrap();
        wire[42..44].copy_from_slice(&((MAX_IDENTITY_LENGTH + 1) as u16).to_be_bytes());
        assert_eq!(
            PakeContext::decode(&wire).err(),
            Some(PakeCoreError::InvalidContext)
        );
    }

    #[test]
    fn context_rejects_empty_or_oversized_identity_and_zero_salt() {
        assert_eq!(
            PakeContext::from_parts([1; 16], [0; 16], b"joiner", b"inviter", b"scope").err(),
            Some(PakeCoreError::InvalidContext)
        );
        assert_eq!(
            PakeContext::from_parts([1; 16], [2; 16], b"", b"inviter", b"scope").err(),
            Some(PakeCoreError::InvalidContext)
        );
        assert_eq!(
            PakeContext::from_parts(
                [1; 16],
                [2; 16],
                &[0x41; MAX_IDENTITY_LENGTH + 1],
                b"inviter",
                b"scope"
            )
            .err(),
            Some(PakeCoreError::InvalidContext)
        );
        assert_eq!(
            PakeContext::from_parts([1; 16], [2; 16], b"same-device", b"same-device", b"scope")
                .err(),
            Some(PakeCoreError::InvalidContext)
        );
    }

    #[test]
    fn honest_enrollment_derives_identical_session_secrets() {
        let ctx = context();
        let invite = PakeInvite::create(PIN, ctx.clone()).unwrap();
        let mut joiner_rng = deterministic_rng(1);
        let mut inviter_rng = deterministic_rng(2);

        let (share_p, joiner) =
            PakeJoinerSession::start_with_rng(PIN, &ctx, &mut joiner_rng).unwrap();
        let (share_v, confirm_v, verifier) =
            invite.start_with_rng(&share_p, &mut inviter_rng).unwrap();
        let (confirm_p, joiner_key) = joiner.finish(&share_v, &confirm_v).unwrap();
        let inviter_key = verifier.finish(&confirm_p).unwrap();
        let context_wire = ctx.encode().unwrap();
        let joiner_transcript =
            compute_pake_transcript_hash(&context_wire, &share_p, &share_v, &confirm_v, &confirm_p)
                .unwrap();
        let inviter_transcript =
            compute_pake_transcript_hash(&context_wire, &share_p, &share_v, &confirm_v, &confirm_p)
                .unwrap();
        assert_eq!(joiner_transcript, inviter_transcript);
        let mut altered_confirm = confirm_p.clone();
        altered_confirm[0] ^= 1;
        assert_ne!(
            joiner_transcript,
            compute_pake_transcript_hash(
                &context_wire,
                &share_p,
                &share_v,
                &confirm_v,
                &altered_confirm,
            )
            .unwrap()
        );

        let joiner_psk = joiner_key.derive_noise_psk().unwrap();
        let inviter_psk = inviter_key.derive_noise_psk().unwrap();
        assert_eq!(&*joiner_psk, &*inviter_psk);
        assert_eq!(joiner_psk.len(), 32);
        assert_eq!(invite.remaining_attempts(), 0);
        assert_eq!(
            invite.start(&share_p).err(),
            Some(PakeCoreError::InviteConsumed)
        );
    }

    #[test]
    fn pake_transcript_hash_rejects_invalid_public_message_lengths() {
        let context_wire = context().encode().unwrap();
        assert_eq!(
            compute_pake_transcript_hash(&context_wire, &[1; 64], &[2; 65], &[3; 32], &[4; 32],)
                .err(),
            Some(PakeCoreError::InvalidMessage)
        );
        assert_eq!(
            compute_pake_transcript_hash(b"not-a-context", &[1; 65], &[2; 65], &[3; 32], &[4; 32],)
                .err(),
            Some(PakeCoreError::InvalidContext)
        );
    }

    #[test]
    fn wrong_pin_fails_key_confirmation() {
        let ctx = context();
        let invite = PakeInvite::create(PIN, ctx.clone()).unwrap();
        let mut joiner_rng = deterministic_rng(3);
        let mut inviter_rng = deterministic_rng(4);

        let (share_p, joiner) =
            PakeJoinerSession::start_with_rng(b"0042718396", &ctx, &mut joiner_rng).unwrap();
        let (share_v, confirm_v, _verifier) =
            invite.start_with_rng(&share_p, &mut inviter_rng).unwrap();

        assert_eq!(
            joiner.finish(&share_v, &confirm_v).err(),
            Some(PakeCoreError::ProtocolFailure)
        );
    }

    #[test]
    fn context_mismatch_fails_key_confirmation() {
        let inviter_context = context();
        let joiner_context = PakeContext::from_parts(
            *inviter_context.invite_id(),
            *inviter_context.salt(),
            inviter_context.id_prover(),
            inviter_context.id_verifier(),
            b"different-establishment-digest",
        )
        .unwrap();
        let invite = PakeInvite::create(PIN, inviter_context).unwrap();
        let mut joiner_rng = deterministic_rng(5);
        let mut inviter_rng = deterministic_rng(6);

        let (share_p, joiner) =
            PakeJoinerSession::start_with_rng(PIN, &joiner_context, &mut joiner_rng).unwrap();
        let (share_v, confirm_v, _verifier) =
            invite.start_with_rng(&share_p, &mut inviter_rng).unwrap();

        assert_eq!(
            joiner.finish(&share_v, &confirm_v).err(),
            Some(PakeCoreError::ProtocolFailure)
        );
    }

    #[test]
    fn malformed_pake_message_lengths_are_rejected_before_crypto_parsing() {
        let ctx = context();
        let invite = PakeInvite::create(PIN, ctx.clone()).unwrap();
        assert_eq!(
            invite.start(&[0u8; P256_POINT_LENGTH - 1]).err(),
            Some(PakeCoreError::InvalidMessage)
        );

        let mut joiner_rng = deterministic_rng(8);
        let mut inviter_rng = deterministic_rng(9);
        let (share_p, joiner) =
            PakeJoinerSession::start_with_rng(PIN, &ctx, &mut joiner_rng).unwrap();
        let (share_v, confirm_v, verifier) =
            invite.start_with_rng(&share_p, &mut inviter_rng).unwrap();

        assert_eq!(
            joiner
                .finish(&share_v, &confirm_v[..CONFIRMATION_LENGTH - 1])
                .err(),
            Some(PakeCoreError::InvalidMessage)
        );
        assert_eq!(
            verifier.finish(&[0u8; CONFIRMATION_LENGTH - 1]).err(),
            Some(PakeCoreError::InvalidMessage)
        );
    }

    #[test]
    fn five_failed_attempts_lock_and_invalidate_the_invite() {
        let ctx = context();
        let invite = PakeInvite::create(PIN, ctx.clone()).unwrap();
        let mut joiner_rng = deterministic_rng(31);
        let (share_p, _joiner) =
            PakeJoinerSession::start_with_rng(PIN, &ctx, &mut joiner_rng).unwrap();

        for attempt in 0..MAX_FAILED_ATTEMPTS {
            let mut verifier_rng = deterministic_rng(40 + attempt);
            let (_, _, verifier) = invite.start_with_rng(&share_p, &mut verifier_rng).unwrap();
            assert_eq!(
                verifier.finish(&[0u8; CONFIRMATION_LENGTH]).err(),
                Some(PakeCoreError::ProtocolFailure)
            );
        }

        assert_eq!(invite.remaining_attempts(), 0);
        let mut retry_rng = deterministic_rng(50);
        assert_eq!(
            invite.start_with_rng(&share_p, &mut retry_rng).err(),
            Some(PakeCoreError::InviteLocked)
        );
    }

    #[test]
    fn invite_expiry_is_enforced_before_processing_a_message() {
        let invite =
            PakeInvite::create_with_lifetime(PIN, context(), Duration::from_secs(0)).unwrap();
        assert!(invite.is_expired());
        assert_eq!(
            invite.start(&[0u8; P256_POINT_LENGTH]).err(),
            Some(PakeCoreError::InviteExpired)
        );
    }

    #[test]
    fn dropping_an_unfinished_attempt_consumes_attempt_budget() {
        let ctx = context();
        let invite = PakeInvite::create(PIN, ctx.clone()).unwrap();
        let mut joiner_rng = deterministic_rng(51);
        let mut verifier_rng = deterministic_rng(52);
        let (share_p, _joiner) =
            PakeJoinerSession::start_with_rng(PIN, &ctx, &mut joiner_rng).unwrap();
        let (_, _, verifier) = invite.start_with_rng(&share_p, &mut verifier_rng).unwrap();
        assert_eq!(
            invite.start(&share_p).err(),
            Some(PakeCoreError::InviteBusy)
        );
        drop(verifier);
        assert_eq!(invite.remaining_attempts(), MAX_FAILED_ATTEMPTS - 1);
    }

    #[test]
    fn cancelling_invite_invalidates_an_in_flight_verifier_session() {
        let ctx = context();
        let invite = PakeInvite::create(PIN, ctx.clone()).unwrap();
        let mut joiner_rng = deterministic_rng(61);
        let mut verifier_rng = deterministic_rng(62);
        let (share_p, _joiner) =
            PakeJoinerSession::start_with_rng(PIN, &ctx, &mut joiner_rng).unwrap();
        let (_share_v, _confirm_v, verifier) =
            invite.start_with_rng(&share_p, &mut verifier_rng).unwrap();

        invite.cancel().unwrap();
        assert_eq!(
            verifier.finish(&[0u8; CONFIRMATION_LENGTH]).err(),
            Some(PakeCoreError::InviteConsumed)
        );
        assert_eq!(invite.remaining_attempts(), 0);
    }

    #[test]
    fn invite_and_verifier_sessions_are_sendable_for_native_handle_storage() {
        fn assert_send_static<T: Send + 'static>() {}
        assert_send_static::<PakeInvite>();
        assert_send_static::<PakeJoinerSession>();
        assert_send_static::<PakeVerifierSession>();
        assert_send_static::<SessionKey>();
    }

    #[test]
    fn generated_contexts_have_fresh_invite_ids_and_salts() {
        let first = PakeContext::generate(b"joiner", b"inviter", b"scope").unwrap();
        let second = PakeContext::generate(b"joiner", b"inviter", b"scope").unwrap();
        assert_ne!(first.invite_id(), second.invite_id());
        assert_ne!(first.salt(), second.salt());
    }
}
