//! Windows-native orchestration for the shared Rust SPAKE2+ enrollment core.
//!
//! All PIN-derived and session-key material remains inside this process. Only
//! bounded public context/messages and opaque session identifiers cross the UI
//! or future transport boundary. This module does not grant membership.

use appointment_pake_core::{
    compute_pake_transcript_hash, NoiseHandshake, NoiseRole, NoiseSessionBinding,
    NoiseTcpConnection, NoiseTcpListener, PakeContext, PakeInvite, PakeJoinerSession,
    PakeVerifierSession, SessionKey, MAX_BINDING_CONTEXT_LENGTH,
};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::{Duration, Instant};
use uuid::Uuid;

const BINDING_MAGIC: &[u8; 8] = b"APPBIND1";
const MAX_SCOPE_ID_LENGTH: usize = 256;
const MAX_PENDING_INVITES: usize = 8;
const MAX_PENDING_JOINERS: usize = 8;
const MAX_PENDING_VERIFIERS: usize = 8;
const MAX_PENDING_SESSION_KEYS: usize = 8;
const JOINER_SESSION_TTL: Duration = Duration::from_secs(300);
const VERIFIER_SESSION_TTL: Duration = Duration::from_secs(300);
const SESSION_KEY_TTL: Duration = Duration::from_secs(300);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnrollmentBinding {
    pub workspace_id: String,
    pub establishment_id: String,
    pub membership_frontier_digest: [u8; 32],
}

impl EnrollmentBinding {
    pub fn encode(&self) -> Result<Vec<u8>, String> {
        if self.workspace_id.trim().is_empty()
            || self.establishment_id.trim().is_empty()
            || self.workspace_id.len() > MAX_SCOPE_ID_LENGTH
            || self.establishment_id.len() > MAX_SCOPE_ID_LENGTH
        {
            return Err("Invalid workspace, establishment or membership frontier digest.".into());
        }
        let workspace = self.workspace_id.as_bytes();
        let establishment = self.establishment_id.as_bytes();
        let mut output = Vec::with_capacity(8 + 2 + workspace.len() + 2 + establishment.len() + 32);
        output.extend_from_slice(BINDING_MAGIC);
        output.extend_from_slice(&(workspace.len() as u16).to_be_bytes());
        output.extend_from_slice(workspace);
        output.extend_from_slice(&(establishment.len() as u16).to_be_bytes());
        output.extend_from_slice(establishment);
        output.extend_from_slice(&self.membership_frontier_digest);
        if output.len() > MAX_BINDING_CONTEXT_LENGTH {
            return Err("Enrollment binding exceeds the PAKE context limit.".into());
        }
        Ok(output)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InviteOffer {
    pub invite_id: String,
    /// Public wire context. It contains no PIN or secret material.
    pub context_wire: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JoinerHello {
    pub session_id: String,
    pub share_p: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifierHello {
    pub session_id: String,
    pub share_v: Vec<u8>,
    pub confirm_v: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JoinerConfirmation {
    pub session_key_id: String,
    pub confirm_p: Vec<u8>,
    pub transcript_hash: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifierConfirmation {
    pub session_key_id: String,
    pub transcript_hash: [u8; 32],
}

struct InviteEntry {
    invite: PakeInvite,
    context_wire: Vec<u8>,
}

struct JoinerEntry {
    session: PakeJoinerSession,
    context_wire: Vec<u8>,
    share_p: Vec<u8>,
}

struct VerifierEntry {
    invite_id: String,
    session: PakeVerifierSession,
    context_wire: Vec<u8>,
    share_p: Vec<u8>,
    share_v: Vec<u8>,
    confirm_v: Vec<u8>,
}

struct Timed<T> {
    value: T,
    expires_at: Instant,
}

impl<T> Timed<T> {
    fn new(value: T, ttl: Duration) -> Self {
        Self {
            value,
            expires_at: Instant::now() + ttl,
        }
    }

    fn is_expired(&self, now: Instant) -> bool {
        self.expires_at <= now
    }
}

fn ensure_capacity(current: usize, maximum: usize, kind: &str) -> Result<(), String> {
    if current >= maximum {
        Err(format!(
            "Too many pending {kind}; release an existing handle or wait for expiry."
        ))
    } else {
        Ok(())
    }
}

/// Process-local PAKE state. Recreating this service invalidates all pending
/// invitations and sessions; no pending PIN or verifier state is persisted.
#[derive(Default)]
pub struct WindowsPakeEnrollment {
    invites: HashMap<String, InviteEntry>,
    joiners: HashMap<String, Timed<JoinerEntry>>,
    verifiers: HashMap<String, Timed<VerifierEntry>>,
    session_keys: HashMap<String, Timed<SessionKey>>,
}

impl WindowsPakeEnrollment {
    fn prune_expired_handles(&mut self) {
        let now = Instant::now();
        let expired_invites = self
            .invites
            .iter()
            .filter(|(_, entry)| entry.invite.is_expired())
            .map(|(invite_id, _)| invite_id.clone())
            .collect::<Vec<_>>();
        for invite_id in expired_invites {
            self.verifiers
                .retain(|_, verifier| verifier.value.invite_id != invite_id);
            if let Some(entry) = self.invites.remove(&invite_id) {
                let _ = entry.invite.cancel();
            }
        }

        let expired_verifier_invites = self
            .verifiers
            .values()
            .filter(|verifier| verifier.is_expired(now))
            .map(|verifier| verifier.value.invite_id.clone())
            .collect::<Vec<_>>();
        for invite_id in expired_verifier_invites {
            self.verifiers
                .retain(|_, verifier| verifier.value.invite_id != invite_id);
            if let Some(entry) = self.invites.remove(&invite_id) {
                let _ = entry.invite.cancel();
            }
        }

        self.joiners.retain(|_, session| !session.is_expired(now));
        self.verifiers.retain(|_, verifier| {
            !verifier.is_expired(now) && self.invites.contains_key(&verifier.value.invite_id)
        });
        self.session_keys
            .retain(|_, session_key| !session_key.is_expired(now));
    }

    /// Allows the host to reap abandoned PAKE state during its normal service
    /// maintenance cycle. Every public operation also performs this cleanup.
    pub fn reap_expired_handles(&mut self) {
        self.prune_expired_handles();
    }
}

impl WindowsPakeEnrollment {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn create_invite(
        &mut self,
        pin: &[u8],
        joining_device_id: &str,
        inviter_device_id: &str,
        binding: &EnrollmentBinding,
    ) -> Result<InviteOffer, String> {
        self.prune_expired_handles();
        ensure_capacity(self.invites.len(), MAX_PENDING_INVITES, "invites")?;
        if joining_device_id.trim().is_empty()
            || inviter_device_id.trim().is_empty()
            || joining_device_id == inviter_device_id
        {
            return Err("Joining and inviting devices must be distinct valid identities.".into());
        }
        let binding_wire = binding.encode()?;
        let context = PakeContext::generate(
            joining_device_id.as_bytes(),
            inviter_device_id.as_bytes(),
            &binding_wire,
        )
        .map_err(|error| format!("PAKE context generation failed: {error:?}"))?;
        let context_wire = context
            .encode()
            .map_err(|error| format!("PAKE context encoding failed: {error:?}"))?;
        let invite = PakeInvite::create(pin, context)
            .map_err(|error| format!("PAKE invite creation failed: {error:?}"))?;
        let invite_id = Uuid::new_v4().to_string();
        self.invites.insert(
            invite_id.clone(),
            InviteEntry {
                invite,
                context_wire: context_wire.clone(),
            },
        );
        Ok(InviteOffer {
            invite_id,
            context_wire,
        })
    }

    pub fn start_join(
        &mut self,
        pin: &[u8],
        context_wire: &[u8],
        expected_joining_device_id: &str,
        expected_inviter_device_id: &str,
        expected_binding: &EnrollmentBinding,
    ) -> Result<JoinerHello, String> {
        self.prune_expired_handles();
        ensure_capacity(self.joiners.len(), MAX_PENDING_JOINERS, "joiner sessions")?;
        let context = PakeContext::decode(context_wire)
            .map_err(|error| format!("Invalid PAKE invite context: {error:?}"))?;
        if context.id_prover() != expected_joining_device_id.as_bytes()
            || context.id_verifier() != expected_inviter_device_id.as_bytes()
            || context.binding_context() != expected_binding.encode()?.as_slice()
        {
            return Err(
                "PAKE invite is bound to a different device or establishment scope.".into(),
            );
        }
        let (share_p, session) = PakeJoinerSession::start(pin, &context)
            .map_err(|error| format!("PAKE join initialization failed: {error:?}"))?;
        let session_id = Uuid::new_v4().to_string();
        self.joiners.insert(
            session_id.clone(),
            Timed::new(
                JoinerEntry {
                    session,
                    context_wire: context_wire.to_vec(),
                    share_p: share_p.clone(),
                },
                JOINER_SESSION_TTL,
            ),
        );
        Ok(JoinerHello {
            session_id,
            share_p,
        })
    }

    pub fn start_verifier(
        &mut self,
        invite_id: &str,
        share_p: &[u8],
    ) -> Result<VerifierHello, String> {
        self.prune_expired_handles();
        ensure_capacity(
            self.verifiers.len(),
            MAX_PENDING_VERIFIERS,
            "verifier sessions",
        )?;
        let invite_entry = self
            .invites
            .get(invite_id)
            .ok_or_else(|| "PAKE invite is unknown or no longer active.".to_string())?;
        let verifier_ttl = invite_entry
            .invite
            .remaining_lifetime()
            .min(VERIFIER_SESSION_TTL);
        if verifier_ttl.is_zero() {
            return Err("PAKE invite is expired.".into());
        }
        let (share_v, confirm_v, session) = invite_entry
            .invite
            .start(share_p)
            .map_err(|error| format!("PAKE verifier initialization failed: {error:?}"))?;
        let session_id = Uuid::new_v4().to_string();
        self.verifiers.insert(
            session_id.clone(),
            Timed::new(
                VerifierEntry {
                    invite_id: invite_id.to_string(),
                    session,
                    context_wire: invite_entry.context_wire.clone(),
                    share_p: share_p.to_vec(),
                    share_v: share_v.clone(),
                    confirm_v: confirm_v.clone(),
                },
                verifier_ttl,
            ),
        );
        Ok(VerifierHello {
            session_id,
            share_v,
            confirm_v,
        })
    }

    pub fn finish_join(
        &mut self,
        session_id: &str,
        share_v: &[u8],
        confirm_v: &[u8],
    ) -> Result<JoinerConfirmation, String> {
        self.prune_expired_handles();
        ensure_capacity(
            self.session_keys.len(),
            MAX_PENDING_SESSION_KEYS,
            "session keys",
        )?;
        let entry = self
            .joiners
            .remove(session_id)
            .ok_or_else(|| "PAKE join session is unknown or already consumed.".to_string())?;
        let (confirm_p, session_key) = entry
            .value
            .session
            .finish(share_v, confirm_v)
            .map_err(|error| format!("PAKE join confirmation failed: {error:?}"))?;
        let transcript_hash = compute_pake_transcript_hash(
            &entry.value.context_wire,
            &entry.value.share_p,
            share_v,
            confirm_v,
            &confirm_p,
        )
        .map_err(|error| format!("PAKE transcript hashing failed: {error:?}"))?;
        let session_key_id = Uuid::new_v4().to_string();
        self.session_keys.insert(
            session_key_id.clone(),
            Timed::new(session_key, SESSION_KEY_TTL),
        );
        Ok(JoinerConfirmation {
            session_key_id,
            confirm_p,
            transcript_hash,
        })
    }

    pub fn finish_verifier(
        &mut self,
        session_id: &str,
        confirm_p: &[u8],
    ) -> Result<VerifierConfirmation, String> {
        self.prune_expired_handles();
        ensure_capacity(
            self.session_keys.len(),
            MAX_PENDING_SESSION_KEYS,
            "session keys",
        )?;
        let entry = self
            .verifiers
            .remove(session_id)
            .ok_or_else(|| "PAKE verifier session is unknown or already consumed.".to_string())?;
        let invite_id = entry.value.invite_id.clone();
        match entry.value.session.finish(confirm_p) {
            Ok(session_key) => {
                let transcript_hash = compute_pake_transcript_hash(
                    &entry.value.context_wire,
                    &entry.value.share_p,
                    &entry.value.share_v,
                    &entry.value.confirm_v,
                    confirm_p,
                )
                .map_err(|error| format!("PAKE transcript hashing failed: {error:?}"))?;
                self.invites.remove(&invite_id);
                // A successful proof consumes the one-time invite. Invalidate
                // every verifier session derived from that invite.
                self.verifiers
                    .retain(|_, verifier| verifier.value.invite_id != invite_id);
                let session_key_id = Uuid::new_v4().to_string();
                self.session_keys.insert(
                    session_key_id.clone(),
                    Timed::new(session_key, SESSION_KEY_TTL),
                );
                Ok(VerifierConfirmation {
                    session_key_id,
                    transcript_hash,
                })
            }
            Err(error) => {
                let exhausted = self
                    .invites
                    .get(&invite_id)
                    .is_none_or(|invite| invite.invite.remaining_attempts() == 0);
                if exhausted {
                    if let Some(invite) = self.invites.remove(&invite_id) {
                        let _ = invite.invite.cancel();
                    }
                    self.verifiers
                        .retain(|_, verifier| verifier.value.invite_id != invite_id);
                }
                Err(format!("PAKE inviter confirmation failed: {error:?}"))
            }
        }
    }

    /// Explicit cancellation invalidates the invite and every verifier session
    /// created from it. Existing joiner sessions are independent but cannot be
    /// accepted because the inviter will reject their public messages.
    pub fn cancel_invite(&mut self, invite_id: &str) -> Result<(), String> {
        self.prune_expired_handles();
        let entry = self
            .invites
            .remove(invite_id)
            .ok_or_else(|| "PAKE invite is unknown or already consumed.".to_string())?;
        self.verifiers
            .retain(|_, verifier| verifier.value.invite_id != invite_id);
        entry
            .invite
            .cancel()
            .map_err(|error| format!("PAKE cancellation failed: {error:?}"))
    }

    pub fn release_joiner(&mut self, session_id: &str) -> bool {
        self.prune_expired_handles();
        self.joiners.remove(session_id).is_some()
    }

    pub fn release_verifier(&mut self, session_id: &str) -> bool {
        self.prune_expired_handles();
        self.verifiers.remove(session_id).is_some()
    }

    /// Release an established but not yet consumed local session-key handle.
    /// This is used when the remote peer disconnects before both sides confirm
    /// the PAKE transcript. It never exposes or serializes key material.
    pub fn release_session_key(&mut self, session_key_id: &str) -> bool {
        self.prune_expired_handles();
        self.session_keys.remove(session_key_id).is_some()
    }

    /// Transfer an established secret directly to a Rust Noise transport.
    /// Never serialize, log, persist or expose this value through UI/FFI.
    pub fn take_session_key(&mut self, session_key_id: &str) -> Option<SessionKey> {
        self.prune_expired_handles();
        self.session_keys
            .remove(session_key_id)
            .map(|entry| entry.value)
    }

    /// Consume a PAKE session-key handle directly into the shared Noise handshake.
    /// The PSK is derived and retained only inside the Rust transport state.
    /// Consume a confirmed PAKE session key and establish an authenticated TCP initiator channel.
    pub fn connect_noise_tcp(
        &mut self,
        session_key_id: &str,
        binding: &NoiseSessionBinding,
        address: SocketAddr,
        timeout: Duration,
    ) -> Result<(NoiseTcpConnection, [u8; 32]), String> {
        let handshake = self.take_noise_handshake(session_key_id, NoiseRole::Initiator, binding)?;
        NoiseTcpConnection::connect(address, handshake, timeout)
    }

    /// Consume a confirmed PAKE session key and accept an authenticated TCP responder channel.
    pub fn accept_noise_tcp(
        &mut self,
        listener: &NoiseTcpListener,
        session_key_id: &str,
        binding: &NoiseSessionBinding,
        timeout: Duration,
    ) -> Result<(NoiseTcpConnection, [u8; 32], SocketAddr), String> {
        let handshake = self.take_noise_handshake(session_key_id, NoiseRole::Responder, binding)?;
        listener.accept_connection(handshake, timeout)
    }

    pub fn take_noise_handshake(
        &mut self,
        session_key_id: &str,
        role: NoiseRole,
        binding: &NoiseSessionBinding,
    ) -> Result<NoiseHandshake, String> {
        self.prune_expired_handles();
        let entry = self.session_keys.remove(session_key_id).ok_or_else(|| {
            "PAKE session-key handle is unknown, expired or already consumed.".to_string()
        })?;
        NoiseHandshake::new(entry.value, role, binding)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn binding() -> EnrollmentBinding {
        EnrollmentBinding {
            workspace_id: "workspace-1".into(),
            establishment_id: "hotel-1".into(),
            membership_frontier_digest: [7; 32],
        }
    }

    #[test]
    fn windows_to_windows_protocol_derives_identical_noise_psk() {
        let pin = b"0123456789";
        let inviter_id = "device-inviter";
        let joiner_id = "device-joiner";
        let mut inviter = WindowsPakeEnrollment::new();
        let mut joiner = WindowsPakeEnrollment::new();

        let offer = inviter
            .create_invite(pin, joiner_id, inviter_id, &binding())
            .unwrap();
        let join_hello = joiner
            .start_join(pin, &offer.context_wire, joiner_id, inviter_id, &binding())
            .unwrap();
        let verifier_hello = inviter
            .start_verifier(&offer.invite_id, &join_hello.share_p)
            .unwrap();
        let join_confirmation = joiner
            .finish_join(
                &join_hello.session_id,
                &verifier_hello.share_v,
                &verifier_hello.confirm_v,
            )
            .unwrap();
        let inviter_confirmation = inviter
            .finish_verifier(&verifier_hello.session_id, &join_confirmation.confirm_p)
            .unwrap();
        assert_eq!(
            join_confirmation.transcript_hash,
            inviter_confirmation.transcript_hash
        );

        let joiner_key = joiner
            .take_session_key(&join_confirmation.session_key_id)
            .unwrap();
        let inviter_key = inviter
            .take_session_key(&inviter_confirmation.session_key_id)
            .unwrap();
        let joiner_psk = joiner_key.derive_noise_psk().unwrap();
        let inviter_psk = inviter_key.derive_noise_psk().unwrap();
        assert_eq!(&*joiner_psk, &*inviter_psk);
        assert!(joiner
            .take_session_key(&join_confirmation.session_key_id)
            .is_none());
        assert!(inviter
            .take_session_key(&inviter_confirmation.session_key_id)
            .is_none());
    }

    #[test]
    fn successful_verification_consumes_invite_and_rejects_replay() {
        let pin = b"0123456789";
        let mut inviter = WindowsPakeEnrollment::new();
        let mut joiner = WindowsPakeEnrollment::new();
        let offer = inviter
            .create_invite(pin, "joiner", "inviter", &binding())
            .unwrap();
        let joiner_hello = joiner
            .start_join(pin, &offer.context_wire, "joiner", "inviter", &binding())
            .unwrap();
        let first = inviter
            .start_verifier(&offer.invite_id, &joiner_hello.share_p)
            .unwrap();

        // The shared PAKE core permits only one in-flight verifier per invite.
        assert!(inviter
            .start_verifier(&offer.invite_id, &joiner_hello.share_p)
            .is_err());

        let confirmation = joiner
            .finish_join(&joiner_hello.session_id, &first.share_v, &first.confirm_v)
            .unwrap();
        let inviter_confirmation = inviter
            .finish_verifier(&first.session_id, &confirmation.confirm_p)
            .unwrap();
        assert_eq!(
            confirmation.transcript_hash,
            inviter_confirmation.transcript_hash
        );

        assert!(!inviter.release_verifier(&first.session_id));
        assert!(inviter
            .start_verifier(&offer.invite_id, &joiner_hello.share_p)
            .is_err());
    }

    #[test]
    fn enrollment_binding_uses_the_shared_frontier_digest_wire_format() {
        let encoded = binding().encode().unwrap();
        let mut expected = b"APPBIND1".to_vec();
        expected.extend_from_slice(&11u16.to_be_bytes());
        expected.extend_from_slice(b"workspace-1");
        expected.extend_from_slice(&7u16.to_be_bytes());
        expected.extend_from_slice(b"hotel-1");
        expected.extend_from_slice(&[7; 32]);
        assert_eq!(encoded, expected);
    }

    #[test]
    fn joining_device_rejects_wrong_establishment_or_frontier_before_crypto() {
        let mut inviter = WindowsPakeEnrollment::new();
        let offer = inviter
            .create_invite(b"0123456789", "joiner", "inviter", &binding())
            .unwrap();
        let mut joiner = WindowsPakeEnrollment::new();
        let mut wrong_scope = binding();
        wrong_scope.establishment_id = "another-hotel".into();
        assert!(joiner
            .start_join(
                b"0123456789",
                &offer.context_wire,
                "joiner",
                "inviter",
                &wrong_scope
            )
            .is_err());
        wrong_scope.establishment_id = "hotel-1".into();
        wrong_scope.membership_frontier_digest[0] ^= 1;
        assert!(joiner
            .start_join(
                b"0123456789",
                &offer.context_wire,
                "joiner",
                "inviter",
                &wrong_scope
            )
            .is_err());
    }

    #[test]
    fn enrollment_handle_capacity_limits_are_enforced_before_allocation() {
        for (limit, kind) in [
            (MAX_PENDING_INVITES, "invites"),
            (MAX_PENDING_JOINERS, "joiner sessions"),
            (MAX_PENDING_VERIFIERS, "verifier sessions"),
            (MAX_PENDING_SESSION_KEYS, "session keys"),
        ] {
            assert!(ensure_capacity(limit - 1, limit, kind).is_ok());
            assert!(ensure_capacity(limit, limit, kind).is_err());
        }
    }

    #[test]
    fn windows_pake_session_key_establishes_authenticated_tcp_channel() {
        let pin = b"0123456789";
        let mut inviter = WindowsPakeEnrollment::new();
        let mut joiner = WindowsPakeEnrollment::new();
        let offer = inviter
            .create_invite(pin, "joiner", "inviter", &binding())
            .unwrap();
        let join_hello = joiner
            .start_join(pin, &offer.context_wire, "joiner", "inviter", &binding())
            .unwrap();
        let verifier_hello = inviter
            .start_verifier(&offer.invite_id, &join_hello.share_p)
            .unwrap();
        let join_confirmation = joiner
            .finish_join(
                &join_hello.session_id,
                &verifier_hello.share_v,
                &verifier_hello.confirm_v,
            )
            .unwrap();
        let inviter_confirmation = inviter
            .finish_verifier(&verifier_hello.session_id, &join_confirmation.confirm_p)
            .unwrap();
        assert_eq!(
            join_confirmation.transcript_hash,
            inviter_confirmation.transcript_hash
        );

        let noise_binding = NoiseSessionBinding {
            session_id: hex_digest(&join_confirmation.transcript_hash),
            protocol_version: 1,
            initiator_node_id: "node-joiner".into(),
            responder_node_id: "node-inviter".into(),
            initiator_device_id: "joiner".into(),
            responder_device_id: "inviter".into(),
            workspace_id: "workspace-1".into(),
            establishment_id: "hotel-1".into(),
            membership_epoch: 1,
            membership_frontier_digest: [7; 32],
            initiator_public_key_fingerprint: [8; 32],
            responder_public_key_fingerprint: [9; 32],
            pake_transcript_hash: join_confirmation.transcript_hash,
        };
        let listener = NoiseTcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
        let address = listener.local_addr().unwrap();
        let server_binding = noise_binding.clone();
        let server_key_id = inviter_confirmation.session_key_id.clone();
        let timeout = Duration::from_secs(5);
        let server = std::thread::spawn(move || {
            let (mut connection, handshake_hash, peer) = inviter
                .accept_noise_tcp(&listener, &server_key_id, &server_binding, timeout)
                .unwrap();
            let message = connection.receive_message().unwrap();
            connection
                .send_message(b"windows-native-noise-ack")
                .unwrap();
            (message, handshake_hash, peer)
        });

        let (mut client, client_hash) = joiner
            .connect_noise_tcp(
                &join_confirmation.session_key_id,
                &noise_binding,
                address,
                timeout,
            )
            .unwrap();
        let payload = vec![0x6b; 128 * 1024 + 19];
        client.send_message(&payload).unwrap();
        assert_eq!(
            client.receive_message().unwrap(),
            b"windows-native-noise-ack"
        );
        let (received, server_hash, peer) = server.join().unwrap();
        assert_eq!(received, payload);
        assert_eq!(client_hash, server_hash);
        assert_eq!(peer, client.local_addr().unwrap());
        assert!(joiner
            .take_noise_handshake(
                &join_confirmation.session_key_id,
                NoiseRole::Initiator,
                &noise_binding,
            )
            .is_err());
    }

    fn hex_digest(value: &[u8; 32]) -> String {
        value.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    #[test]
    fn expired_joiner_and_session_key_handles_are_reaped() {
        let mut inviter = WindowsPakeEnrollment::new();
        let offer = inviter
            .create_invite(b"0123456789", "joiner", "inviter", &binding())
            .unwrap();
        let mut joiner = WindowsPakeEnrollment::new();
        let hello = joiner
            .start_join(
                b"0123456789",
                &offer.context_wire,
                "joiner",
                "inviter",
                &binding(),
            )
            .unwrap();
        joiner
            .joiners
            .get_mut(&hello.session_id)
            .unwrap()
            .expires_at = Instant::now() - Duration::from_secs(1);
        joiner.reap_expired_handles();
        assert!(!joiner.release_joiner(&hello.session_id));

        let hello = joiner
            .start_join(
                b"0123456789",
                &offer.context_wire,
                "joiner",
                "inviter",
                &binding(),
            )
            .unwrap();
        let verifier = inviter
            .start_verifier(&offer.invite_id, &hello.share_p)
            .unwrap();
        let confirmation = joiner
            .finish_join(&hello.session_id, &verifier.share_v, &verifier.confirm_v)
            .unwrap();
        joiner
            .session_keys
            .get_mut(&confirmation.session_key_id)
            .unwrap()
            .expires_at = Instant::now() - Duration::from_secs(1);
        joiner.reap_expired_handles();
        assert!(joiner
            .take_session_key(&confirmation.session_key_id)
            .is_none());
    }

    #[test]
    fn expired_verifier_handle_cancels_its_invite() {
        let mut inviter = WindowsPakeEnrollment::new();
        let offer = inviter
            .create_invite(b"0123456789", "joiner", "inviter", &binding())
            .unwrap();
        let mut joiner = WindowsPakeEnrollment::new();
        let hello = joiner
            .start_join(
                b"0123456789",
                &offer.context_wire,
                "joiner",
                "inviter",
                &binding(),
            )
            .unwrap();
        let verifier = inviter
            .start_verifier(&offer.invite_id, &hello.share_p)
            .unwrap();
        inviter
            .verifiers
            .get_mut(&verifier.session_id)
            .unwrap()
            .expires_at = Instant::now() - Duration::from_secs(1);

        inviter.reap_expired_handles();

        assert!(!inviter.release_verifier(&verifier.session_id));
        assert!(inviter
            .start_verifier(&offer.invite_id, &hello.share_p)
            .is_err());
    }

    #[test]
    fn cancellation_invalidates_verifier_session_and_invite() {
        let mut inviter = WindowsPakeEnrollment::new();
        let mut joiner = WindowsPakeEnrollment::new();
        let offer = inviter
            .create_invite(b"0123456789", "joiner", "inviter", &binding())
            .unwrap();
        let hello = joiner
            .start_join(
                b"0123456789",
                &offer.context_wire,
                "joiner",
                "inviter",
                &binding(),
            )
            .unwrap();
        let verifier = inviter
            .start_verifier(&offer.invite_id, &hello.share_p)
            .unwrap();
        inviter.cancel_invite(&offer.invite_id).unwrap();
        assert!(!inviter.release_verifier(&verifier.session_id));
        assert!(inviter
            .start_verifier(&offer.invite_id, &hello.share_p)
            .is_err());
    }
}
