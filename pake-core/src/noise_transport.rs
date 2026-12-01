//! PAKE-authenticated Noise channel establishment and bounded record framing.
//!
//! The PAKE session key is consumed directly. PSKs and transport keys never
//! cross the native platform boundary.

use crate::SessionKey;
use snow::{HandshakeState, TransportState};
use std::io::{Read, Write};
use zeroize::Zeroizing;

const PATTERN: &str = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";
const MAGIC: &[u8; 8] = b"APPNSV02";
const RESPONDER_CONFIRMATION: &[u8] = b"Appointment-P2P-Noise-Responder-v1";
const INITIATOR_CONFIRMATION: &[u8] = b"Appointment-P2P-Noise-Initiator-v1";
const MAX_ID: usize = 256;

/// Maximum encoded session binding.
pub const MAX_NOISE_BINDING_BYTES: usize = 2_048;
/// Maximum handshake message size.
pub const MAX_NOISE_HANDSHAKE_MESSAGE_BYTES: usize = 1_024;
/// Maximum plaintext application frame.
pub const MAX_NOISE_PLAINTEXT_FRAME_BYTES: usize = 60 * 1_024;
/// Maximum ciphertext application frame, including the 16-byte tag.
pub const MAX_NOISE_CIPHERTEXT_FRAME_BYTES: usize = MAX_NOISE_PLAINTEXT_FRAME_BYTES + 16;

/// Role in the two-message Noise handshake. Joiner is initiator; inviter is responder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoiseRole {
    /// Joining device; sends the first handshake message.
    Initiator,
    /// Inviting device; receives the first handshake message.
    Responder,
}

/// Canonical prologue shared by both sides and authenticated by the Noise handshake.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NoiseSessionBinding {
    /// Deterministic session ID: lowercase hex of the PAKE transcript hash.
    pub session_id: String,
    /// P2P replication protocol version.
    pub protocol_version: u16,
    /// Initiator node ID (joining peer).
    pub initiator_node_id: String,
    /// Responder node ID (inviting peer).
    pub responder_node_id: String,
    /// Joining device ID.
    pub initiator_device_id: String,
    /// Inviting device ID.
    pub responder_device_id: String,
    /// Workspace ID.
    pub workspace_id: String,
    /// Establishment ID.
    pub establishment_id: String,
    /// Accepted membership epoch.
    pub membership_epoch: u32,
    /// Accepted membership frontier digest.
    pub membership_frontier_digest: [u8; 32],
    /// SHA-256 fingerprint of the joining device membership key.
    pub initiator_public_key_fingerprint: [u8; 32],
    /// SHA-256 fingerprint of the inviting device membership key.
    pub responder_public_key_fingerprint: [u8; 32],
    /// Hash of the mutually confirmed SPAKE2+ transcript.
    pub pake_transcript_hash: [u8; 32],
}

fn identity_bytes(value: &str) -> Result<&[u8], String> {
    let bytes = value.as_bytes();
    if value.trim().is_empty() || value.trim() != value || bytes.is_empty() || bytes.len() > MAX_ID
    {
        return Err("Noise binding contains an empty, non-canonical or oversized identity.".into());
    }
    Ok(bytes)
}

fn nonzero_digest(value: &[u8; 32]) -> bool {
    value.iter().any(|byte| *byte != 0)
}

fn digest_hex(value: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(64);
    for byte in value {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

impl NoiseSessionBinding {
    /// Encode the strict APPNSV02 prologue.
    pub fn encode(&self) -> Result<Vec<u8>, String> {
        let ids = [
            identity_bytes(&self.session_id)?,
            identity_bytes(&self.initiator_node_id)?,
            identity_bytes(&self.responder_node_id)?,
            identity_bytes(&self.initiator_device_id)?,
            identity_bytes(&self.responder_device_id)?,
            identity_bytes(&self.workspace_id)?,
            identity_bytes(&self.establishment_id)?,
        ];
        if self.protocol_version != 1
            || self.session_id != digest_hex(&self.pake_transcript_hash)
            || self.initiator_node_id == self.responder_node_id
            || self.initiator_device_id == self.responder_device_id
            || self.membership_epoch == 0
            || !nonzero_digest(&self.membership_frontier_digest)
            || !nonzero_digest(&self.initiator_public_key_fingerprint)
            || !nonzero_digest(&self.responder_public_key_fingerprint)
            || !nonzero_digest(&self.pake_transcript_hash)
            || self.initiator_public_key_fingerprint == self.responder_public_key_fingerprint
        {
            return Err(
                "Noise binding has invalid session, node, device, epoch, key or transcript identity."
                    .into(),
            );
        }
        let length = 8 + 2 + 4 + ids.iter().map(|id| 2 + id.len()).sum::<usize>() + 128;
        if length > MAX_NOISE_BINDING_BYTES {
            return Err("Noise binding exceeds its configured size limit.".into());
        }
        let mut out = Vec::with_capacity(length);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&self.protocol_version.to_be_bytes());
        out.extend_from_slice(&self.membership_epoch.to_be_bytes());
        for id in ids {
            out.extend_from_slice(&(id.len() as u16).to_be_bytes());
            out.extend_from_slice(id);
        }
        out.extend_from_slice(&self.membership_frontier_digest);
        out.extend_from_slice(&self.initiator_public_key_fingerprint);
        out.extend_from_slice(&self.responder_public_key_fingerprint);
        out.extend_from_slice(&self.pake_transcript_hash);
        Ok(out)
    }

    /// Decode APPNSV02 and reject non-canonical encodings and trailing bytes.
    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < 163
            || bytes.len() > MAX_NOISE_BINDING_BYTES
            || bytes.get(..8) != Some(MAGIC.as_slice())
        {
            return Err("Invalid APPNSV02 binding header or size.".into());
        }
        let mut offset = 8usize;
        let protocol_version = u16::from_be_bytes(
            bytes
                .get(offset..offset + 2)
                .ok_or_else(|| "Truncated Noise protocol version.".to_string())?
                .try_into()
                .unwrap(),
        );
        offset += 2;
        let epoch = u32::from_be_bytes(
            bytes
                .get(offset..offset + 4)
                .ok_or_else(|| "Truncated Noise membership epoch.".to_string())?
                .try_into()
                .unwrap(),
        );
        offset += 4;
        fn read_id(bytes: &[u8], offset: &mut usize) -> Result<String, String> {
            let size = u16::from_be_bytes(
                bytes
                    .get(*offset..*offset + 2)
                    .ok_or_else(|| "Truncated Noise identity length.".to_string())?
                    .try_into()
                    .unwrap(),
            ) as usize;
            *offset += 2;
            if size == 0 || size > MAX_ID {
                return Err("Invalid Noise identity length.".into());
            }
            let end = (*offset)
                .checked_add(size)
                .ok_or_else(|| "Noise identity length overflow.".to_string())?;
            let raw = bytes
                .get(*offset..end)
                .ok_or_else(|| "Truncated Noise identity.".to_string())?;
            *offset = end;
            let value = std::str::from_utf8(raw)
                .map_err(|_| "Noise identity is not UTF-8.".to_string())?
                .to_string();
            identity_bytes(&value)?;
            Ok(value)
        }
        let session_id = read_id(bytes, &mut offset)?;
        let initiator_node_id = read_id(bytes, &mut offset)?;
        let responder_node_id = read_id(bytes, &mut offset)?;
        let initiator_device_id = read_id(bytes, &mut offset)?;
        let responder_device_id = read_id(bytes, &mut offset)?;
        let workspace_id = read_id(bytes, &mut offset)?;
        let establishment_id = read_id(bytes, &mut offset)?;
        if offset.checked_add(128) != Some(bytes.len()) {
            return Err("Noise binding contains truncated digests or trailing bytes.".into());
        }
        let mut digest = || -> [u8; 32] {
            let value = bytes[offset..offset + 32].try_into().unwrap();
            offset += 32;
            value
        };
        let result = Self {
            session_id,
            protocol_version,
            initiator_node_id,
            responder_node_id,
            initiator_device_id,
            responder_device_id,
            workspace_id,
            establishment_id,
            membership_epoch: epoch,
            membership_frontier_digest: digest(),
            initiator_public_key_fingerprint: digest(),
            responder_public_key_fingerprint: digest(),
            pake_transcript_hash: digest(),
        };
        if result.encode()?.as_slice() != bytes {
            return Err("Noise binding is not canonical.".into());
        }
        Ok(result)
    }
}

/// Bounded in-progress Noise handshake. The PSK is never exposed by this type.
pub struct NoiseHandshake {
    state: HandshakeState,
    role: NoiseRole,
    binding: NoiseSessionBinding,
}

impl NoiseHandshake {
    /// Consume a confirmed PAKE session key and initialize the Noise role.
    pub fn new(
        key: SessionKey,
        role: NoiseRole,
        binding: &NoiseSessionBinding,
    ) -> Result<Self, String> {
        let prologue = binding.encode()?;
        let psk = key
            .derive_noise_psk()
            .map_err(|_| "Could not derive the PAKE-bound Noise PSK.".to_string())?;
        let params = PATTERN
            .parse()
            .map_err(|_| "Noise protocol parameters are invalid.".to_string())?;
        let builder = snow::Builder::new(params)
            .psk(0, &psk)
            .map_err(|_| "Could not configure the Noise PSK.".to_string())?
            .prologue(&prologue)
            .map_err(|_| "Could not bind the Noise prologue.".to_string())?;
        let state = match role {
            NoiseRole::Initiator => builder.build_initiator(),
            NoiseRole::Responder => builder.build_responder(),
        }
        .map_err(|_| "Could not initialize the Noise handshake.".to_string())?;
        Ok(Self {
            state,
            role,
            binding: binding.clone(),
        })
    }

    /// Return the role bound to this handshake.
    pub(crate) fn role(&self) -> NoiseRole {
        self.role
    }

    /// Return the role-ordered binding authenticated by this handshake.
    pub(crate) fn binding(&self) -> &NoiseSessionBinding {
        &self.binding
    }

    /// True only after all handshake messages have been authenticated.
    pub fn is_finished(&self) -> bool {
        self.state.is_handshake_finished()
    }

    /// Generate the next handshake message when the local role is the sender.
    pub fn write_handshake_message(&mut self) -> Result<Vec<u8>, String> {
        if !self.state.is_my_turn() || self.is_finished() {
            return Err("Noise handshake is not ready to send.".into());
        }
        let payload = match self.role {
            NoiseRole::Initiator => &[][..],
            NoiseRole::Responder => RESPONDER_CONFIRMATION,
        };
        let mut out = vec![0u8; MAX_NOISE_HANDSHAKE_MESSAGE_BYTES];
        let count = self
            .state
            .write_message(payload, &mut out)
            .map_err(|_| "Noise handshake write failed.".to_string())?;
        if count == 0 || count > MAX_NOISE_HANDSHAKE_MESSAGE_BYTES {
            return Err("Noise handshake message exceeds its size limit.".into());
        }
        out.truncate(count);
        Ok(out)
    }

    /// Authenticate the next handshake message when the local role is the receiver.
    pub fn read_handshake_message(&mut self, message: &[u8]) -> Result<bool, String> {
        if self.state.is_my_turn()
            || self.is_finished()
            || message.is_empty()
            || message.len() > MAX_NOISE_HANDSHAKE_MESSAGE_BYTES
        {
            return Err("Noise handshake message is out of order or oversized.".into());
        }
        let mut payload = Zeroizing::new(vec![0u8; MAX_NOISE_HANDSHAKE_MESSAGE_BYTES]);
        let count = self
            .state
            .read_message(message, &mut payload)
            .map_err(|_| "Noise handshake authentication failed.".to_string())?;
        let expected_payload = match self.role {
            NoiseRole::Initiator => RESPONDER_CONFIRMATION,
            NoiseRole::Responder => &[][..],
        };
        if &payload[..count] != expected_payload {
            return Err("Noise handshake key confirmation payload is invalid.".into());
        }
        Ok(self.is_finished())
    }

    /// Complete the handshake and return the shared channel-binding hash.
    pub fn into_transport(self) -> Result<(NoiseTransportSession, [u8; 32]), String> {
        if !self.state.is_handshake_finished() {
            return Err("Cannot activate an incomplete Noise handshake.".into());
        }
        let hash = self.state.get_handshake_hash();
        if hash.len() != 32 {
            return Err("Noise handshake hash has an unexpected length.".into());
        }
        let mut binding_hash = [0u8; 32];
        binding_hash.copy_from_slice(hash);
        let state = self
            .state
            .into_transport_mode()
            .map_err(|_| "Could not activate the Noise transport.".to_string())?;
        Ok((
            NoiseTransportSession {
                state,
                role: self.role,
                peer_confirmed: self.role == NoiseRole::Initiator,
                local_confirmed: self.role == NoiseRole::Responder,
            },
            binding_hash,
        ))
    }

    /// Send one bounded, length-prefixed handshake message over a reliable stream.
    pub fn write_handshake_frame<W: Write>(&mut self, stream: &mut W) -> Result<(), String> {
        write_frame(
            stream,
            &self.write_handshake_message()?,
            MAX_NOISE_HANDSHAKE_MESSAGE_BYTES,
        )
    }

    /// Receive one bounded, length-prefixed handshake message over a reliable stream.
    pub fn read_handshake_frame<R: Read>(&mut self, stream: &mut R) -> Result<bool, String> {
        self.read_handshake_message(&read_frame(stream, MAX_NOISE_HANDSHAKE_MESSAGE_BYTES)?)
    }
}

/// Established Noise channel. Records are ordered, authenticated and replay-protected.
pub struct NoiseTransportSession {
    state: TransportState,
    role: NoiseRole,
    peer_confirmed: bool,
    local_confirmed: bool,
}

impl NoiseTransportSession {
    /// Create the initiator's first encrypted transport record, proving possession of the PAKE PSK.
    /// The caller must send this ciphertext before sending any application frame.
    pub fn write_peer_confirmation(&mut self) -> Result<Vec<u8>, String> {
        if self.role != NoiseRole::Initiator || self.local_confirmed {
            return Err("Noise initiator confirmation is out of order or already sent.".into());
        }
        let ciphertext = self.encrypt_unchecked(INITIATOR_CONFIRMATION)?;
        self.local_confirmed = true;
        Ok(ciphertext)
    }

    /// Verify the initiator's first encrypted record before accepting application traffic.
    pub fn read_peer_confirmation(&mut self, ciphertext: &[u8]) -> Result<bool, String> {
        if self.role != NoiseRole::Responder || self.peer_confirmed {
            return Err("Noise peer confirmation is out of order or already received.".into());
        }
        let payload = self.decrypt_unchecked(ciphertext)?;
        if payload != INITIATOR_CONFIRMATION {
            return Err("Noise initiator key confirmation is invalid.".into());
        }
        self.peer_confirmed = true;
        Ok(true)
    }

    /// Whether both parties have completed explicit PSK key confirmation.
    pub fn is_mutually_confirmed(&self) -> bool {
        self.local_confirmed && self.peer_confirmed
    }

    /// Encrypt one bounded plaintext record after mutual key confirmation.
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        if !self.is_mutually_confirmed() {
            return Err("Noise mutual key confirmation is incomplete.".into());
        }
        self.encrypt_unchecked(plaintext)
    }

    fn encrypt_unchecked(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        if plaintext.is_empty() || plaintext.len() > MAX_NOISE_PLAINTEXT_FRAME_BYTES {
            return Err("Noise plaintext frame is empty or oversized.".into());
        }
        let mut out = vec![0u8; plaintext.len() + 16];
        let count = self
            .state
            .write_message(plaintext, &mut out)
            .map_err(|_| "Noise frame encryption failed.".to_string())?;
        if count == 0 || count > MAX_NOISE_CIPHERTEXT_FRAME_BYTES {
            return Err("Noise ciphertext frame exceeds its size limit.".into());
        }
        out.truncate(count);
        Ok(out)
    }

    /// Authenticate and decrypt one bounded ciphertext record after mutual key confirmation.
    pub fn decrypt(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        if !self.is_mutually_confirmed() {
            return Err("Noise mutual key confirmation is incomplete.".into());
        }
        self.decrypt_unchecked(ciphertext)
    }

    fn decrypt_unchecked(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        if ciphertext.len() <= 16 || ciphertext.len() > MAX_NOISE_CIPHERTEXT_FRAME_BYTES {
            return Err("Noise ciphertext frame is outside its size limit.".into());
        }
        let mut plaintext = Zeroizing::new(vec![0u8; MAX_NOISE_PLAINTEXT_FRAME_BYTES]);
        let count = self
            .state
            .read_message(ciphertext, &mut plaintext)
            .map_err(|_| "Noise frame authentication failed.".to_string())?;
        if count == 0 || count > MAX_NOISE_PLAINTEXT_FRAME_BYTES {
            return Err("Noise plaintext frame is outside its size limit.".into());
        }
        Ok(plaintext[..count].to_vec())
    }

    /// Send the initiator key-confirmation record over a reliable stream.
    pub fn write_peer_confirmation_frame<W: Write>(
        &mut self,
        stream: &mut W,
    ) -> Result<(), String> {
        write_frame(
            stream,
            &self.write_peer_confirmation()?,
            MAX_NOISE_CIPHERTEXT_FRAME_BYTES,
        )
    }

    /// Receive and verify the initiator key-confirmation record over a reliable stream.
    pub fn read_peer_confirmation_frame<R: Read>(
        &mut self,
        stream: &mut R,
    ) -> Result<bool, String> {
        self.read_peer_confirmation(&read_frame(stream, MAX_NOISE_CIPHERTEXT_FRAME_BYTES)?)
    }

    /// Encrypt and write one length-prefixed frame to a reliable stream.
    pub fn send_frame<W: Write>(&mut self, stream: &mut W, plaintext: &[u8]) -> Result<(), String> {
        write_frame(
            stream,
            &self.encrypt(plaintext)?,
            MAX_NOISE_CIPHERTEXT_FRAME_BYTES,
        )
    }

    /// Read, bound, authenticate and decrypt one length-prefixed frame.
    pub fn receive_frame<R: Read>(&mut self, stream: &mut R) -> Result<Vec<u8>, String> {
        self.decrypt(&read_frame(stream, MAX_NOISE_CIPHERTEXT_FRAME_BYTES)?)
    }
}

fn write_frame<W: Write>(stream: &mut W, message: &[u8], maximum: usize) -> Result<(), String> {
    if message.is_empty() || message.len() > maximum {
        return Err("P2P frame length is outside its configured bound.".into());
    }
    stream
        .write_all(&(message.len() as u32).to_be_bytes())
        .and_then(|_| stream.write_all(message))
        .map_err(|_| "P2P stream write failed.".to_string())
}

fn read_frame<R: Read>(stream: &mut R, maximum: usize) -> Result<Vec<u8>, String> {
    let mut prefix = [0u8; 4];
    stream
        .read_exact(&mut prefix)
        .map_err(|_| "P2P stream closed or truncated before frame length.".to_string())?;
    let length = u32::from_be_bytes(prefix) as usize;
    if length == 0 || length > maximum {
        return Err("P2P stream frame length exceeds its configured bound.".into());
    }
    let mut message = vec![0u8; length];
    stream
        .read_exact(&mut message)
        .map_err(|_| "P2P stream closed or truncated inside a frame.".to_string())?;
    Ok(message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{compute_pake_transcript_hash, PakeContext, PakeInvite, PakeJoinerSession};
    use std::io::Cursor;

    fn confirmed_keys() -> (SessionKey, SessionKey, [u8; 32]) {
        let pin = b"0123456789";
        let context = PakeContext::generate(
            b"joiner",
            b"inviter",
            b"APPBIND1-workspace-establishment-frontier",
        )
        .unwrap();
        let wire = context.encode().unwrap();
        let (share_p, joiner) = PakeJoinerSession::start(pin, &context).unwrap();
        let invite = PakeInvite::create(pin, context).unwrap();
        let (share_v, confirm_v, verifier) = invite.start(&share_p).unwrap();
        let (confirm_p, joiner_key) = joiner.finish(&share_v, &confirm_v).unwrap();
        let inviter_key = verifier.finish(&confirm_p).unwrap();
        let transcript =
            compute_pake_transcript_hash(&wire, &share_p, &share_v, &confirm_v, &confirm_p)
                .unwrap();
        (joiner_key, inviter_key, transcript)
    }

    fn binding(transcript: [u8; 32]) -> NoiseSessionBinding {
        NoiseSessionBinding {
            session_id: digest_hex(&transcript),
            protocol_version: 1,
            initiator_node_id: "node-joiner".into(),
            responder_node_id: "node-inviter".into(),
            initiator_device_id: "joiner".into(),
            responder_device_id: "inviter".into(),
            workspace_id: "workspace-1".into(),
            establishment_id: "hotel-1".into(),
            membership_epoch: 7,
            membership_frontier_digest: [3; 32],
            initiator_public_key_fingerprint: [4; 32],
            responder_public_key_fingerprint: [5; 32],
            pake_transcript_hash: transcript,
        }
    }

    fn established_pair() -> (NoiseTransportSession, NoiseTransportSession) {
        let (joiner_key, inviter_key, transcript) = confirmed_keys();
        let binding = binding(transcript);
        let mut initiator =
            NoiseHandshake::new(joiner_key, NoiseRole::Initiator, &binding).unwrap();
        let mut responder =
            NoiseHandshake::new(inviter_key, NoiseRole::Responder, &binding).unwrap();
        let first = initiator.write_handshake_message().unwrap();
        assert!(!responder.read_handshake_message(&first).unwrap());
        let second = responder.write_handshake_message().unwrap();
        assert!(initiator.read_handshake_message(&second).unwrap());
        let (mut initiator_transport, initiator_hash) = initiator.into_transport().unwrap();
        let (mut responder_transport, responder_hash) = responder.into_transport().unwrap();
        assert_eq!(initiator_hash, responder_hash);
        let confirmation = initiator_transport.write_peer_confirmation().unwrap();
        assert!(responder_transport
            .read_peer_confirmation(&confirmation)
            .unwrap());
        assert!(initiator_transport.is_mutually_confirmed());
        assert!(responder_transport.is_mutually_confirmed());
        (initiator_transport, responder_transport)
    }

    #[test]
    fn binding_codec_round_trips_and_rejects_trailing_bytes() {
        let value = binding([8; 32]);
        let encoded = value.encode().unwrap();
        assert_eq!(NoiseSessionBinding::decode(&encoded).unwrap(), value);
        let mut trailing = encoded;
        trailing.push(0);
        assert!(NoiseSessionBinding::decode(&trailing).is_err());
    }

    #[test]
    fn confirmed_pake_peers_complete_noise_and_exchange_bidirectional_records() {
        let (mut initiator, mut responder) = established_pair();
        let ciphertext = initiator.encrypt(b"replication page").unwrap();
        assert_eq!(responder.decrypt(&ciphertext).unwrap(), b"replication page");
        let ack = responder.encrypt(b"durable exact ACK").unwrap();
        assert_eq!(initiator.decrypt(&ack).unwrap(), b"durable exact ACK");
    }

    #[test]
    fn application_frames_are_blocked_until_both_peers_confirm_the_pake_psk() {
        let (joiner_key, inviter_key, transcript) = confirmed_keys();
        let binding = binding(transcript);
        let mut initiator =
            NoiseHandshake::new(joiner_key, NoiseRole::Initiator, &binding).unwrap();
        let mut responder =
            NoiseHandshake::new(inviter_key, NoiseRole::Responder, &binding).unwrap();
        let first = initiator.write_handshake_message().unwrap();
        responder.read_handshake_message(&first).unwrap();
        let second = responder.write_handshake_message().unwrap();
        initiator.read_handshake_message(&second).unwrap();
        let (mut initiator, _) = initiator.into_transport().unwrap();
        let (mut responder, _) = responder.into_transport().unwrap();
        assert!(initiator.encrypt(b"premature").is_err());
        assert!(responder.encrypt(b"premature").is_err());
        let confirmation = initiator.write_peer_confirmation().unwrap();
        assert!(responder.read_peer_confirmation(&confirmation).unwrap());
        assert!(initiator.is_mutually_confirmed());
        assert!(responder.is_mutually_confirmed());
        let page = initiator.encrypt(b"authorized page").unwrap();
        assert_eq!(responder.decrypt(&page).unwrap(), b"authorized page");
    }

    #[test]
    fn stream_framing_is_bounded_and_round_trips() {
        let (mut initiator, mut responder) = established_pair();
        let mut stream = Cursor::new(Vec::new());
        initiator.send_frame(&mut stream, b"bounded page").unwrap();
        stream.set_position(0);
        assert_eq!(
            responder.receive_frame(&mut stream).unwrap(),
            b"bounded page"
        );
        let mut oversized = Cursor::new(u32::MAX.to_be_bytes().to_vec());
        assert!(responder.receive_frame(&mut oversized).is_err());
    }

    #[test]
    fn authentication_failure_does_not_advance_nonce_and_replay_is_rejected() {
        let (mut initiator, mut responder) = established_pair();
        let ciphertext = initiator.encrypt(b"authentic").unwrap();
        let mut tampered = ciphertext.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x40;
        assert!(responder.decrypt(&tampered).is_err());
        assert_eq!(responder.decrypt(&ciphertext).unwrap(), b"authentic");
        assert!(responder.decrypt(&ciphertext).is_err());
    }

    #[test]
    fn different_pake_psks_fail_during_encrypted_responder_confirmation() {
        let (joining_key, _, _) = confirmed_keys();
        let (_, inviting_key, _) = confirmed_keys();
        let shared_binding = binding([12; 32]);
        let mut initiator =
            NoiseHandshake::new(joining_key, NoiseRole::Initiator, &shared_binding).unwrap();
        let mut responder =
            NoiseHandshake::new(inviting_key, NoiseRole::Responder, &shared_binding).unwrap();
        let first = initiator.write_handshake_message().unwrap();
        assert!(responder.read_handshake_message(&first).is_err());
    }

    #[test]
    fn mismatched_noise_prologue_fails_on_first_authenticated_message() {
        let (joiner_key, inviter_key, transcript) = confirmed_keys();
        let expected = binding(transcript);
        let mut other = expected.clone();
        other.workspace_id = "different-workspace".into();
        let mut initiator =
            NoiseHandshake::new(joiner_key, NoiseRole::Initiator, &expected).unwrap();
        let mut responder = NoiseHandshake::new(inviter_key, NoiseRole::Responder, &other).unwrap();
        let first = initiator.write_handshake_message().unwrap();
        assert!(responder.read_handshake_message(&first).is_err());
    }
}
