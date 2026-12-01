//! Strict binary framing for the bounded SPAKE2+ enrollment exchange.
//!
//! Frames carry public protocol messages only. Local opaque session handles,
//! PINs, verifier state, PAKE secrets and Noise PSKs must never cross this wire.

use appointment_pake_core::{CONFIRMATION_LENGTH, MAX_CONTEXT_WIRE_LENGTH, P256_POINT_LENGTH};

const MAGIC: &[u8; 8] = b"APPPAKE1";
const VERSION: u16 = 1;
const HEADER_LENGTH: usize = 15;
/// Hard cap for one complete PAKE enrollment frame.
pub const MAX_PAKE_FRAME_BYTES: usize = HEADER_LENGTH + MAX_CONTEXT_WIRE_LENGTH;

/// Public SPAKE2+ messages exchanged by the TCP enrollment state machine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PakeWireMessage {
    /// Inviter's canonical public PAKE context; contains no PIN or key material.
    InviteContext(Vec<u8>),
    /// Joiner's uncompressed P-256 SPAKE2+ share.
    JoinerShare([u8; P256_POINT_LENGTH]),
    /// Inviter's P-256 share followed by verifier key confirmation.
    VerifierProof {
        share_v: [u8; P256_POINT_LENGTH],
        confirm_v: [u8; CONFIRMATION_LENGTH],
    },
    /// Joiner's SPAKE2+ key confirmation.
    JoinerProof([u8; CONFIRMATION_LENGTH]),
    /// Sent only after the inviter has accepted JoinerProof.
    Accepted([u8; 32]),
}

impl PakeWireMessage {
    fn kind(&self) -> u8 {
        match self {
            Self::InviteContext(_) => 1,
            Self::JoinerShare(_) => 2,
            Self::VerifierProof { .. } => 3,
            Self::JoinerProof(_) => 4,
            Self::Accepted(_) => 5,
        }
    }

    fn payload(&self) -> Vec<u8> {
        match self {
            Self::InviteContext(context) => context.clone(),
            Self::JoinerShare(share) => share.to_vec(),
            Self::VerifierProof { share_v, confirm_v } => {
                let mut payload = Vec::with_capacity(P256_POINT_LENGTH + CONFIRMATION_LENGTH);
                payload.extend_from_slice(share_v);
                payload.extend_from_slice(confirm_v);
                payload
            }
            Self::JoinerProof(confirm) => confirm.to_vec(),
            Self::Accepted(transcript_hash) => transcript_hash.to_vec(),
        }
    }

    /// Encode one canonical frame with an exact type-specific payload length.
    pub fn encode(&self) -> Result<Vec<u8>, String> {
        let payload = self.payload();
        validate_payload(self.kind(), &payload)?;
        let payload_length = u32::try_from(payload.len())
            .map_err(|_| "PAKE frame payload length overflow.".to_string())?;
        let mut frame = Vec::with_capacity(HEADER_LENGTH + payload.len());
        frame.extend_from_slice(MAGIC);
        frame.extend_from_slice(&VERSION.to_be_bytes());
        frame.push(self.kind());
        frame.extend_from_slice(&payload_length.to_be_bytes());
        frame.extend_from_slice(&payload);
        if frame.len() > MAX_PAKE_FRAME_BYTES {
            return Err("PAKE frame exceeds the configured maximum.".into());
        }
        Ok(frame)
    }

    /// Write one complete frame to a stream. The caller must configure a bounded
    /// socket read/write timeout before invoking the corresponding read operation.
    pub fn write_to<W: std::io::Write>(&self, writer: &mut W) -> Result<(), String> {
        let frame = self.encode()?;
        writer
            .write_all(&frame)
            .map_err(|_| "Could not write the complete PAKE enrollment frame.".to_string())
    }

    /// Read exactly one frame without allocating from an untrusted length until
    /// the fixed header, version and global payload bound have been validated.
    pub fn read_from<R: std::io::Read>(reader: &mut R) -> Result<Self, String> {
        let mut header = [0u8; HEADER_LENGTH];
        reader
            .read_exact(&mut header)
            .map_err(|_| "Could not read the complete PAKE enrollment header.".to_string())?;
        if header.get(..8) != Some(MAGIC.as_slice()) {
            return Err("PAKE frame magic is invalid.".into());
        }
        let version = u16::from_be_bytes([header[8], header[9]]);
        if version != VERSION {
            return Err("Unsupported PAKE wire protocol version.".into());
        }
        let payload_length =
            u32::from_be_bytes([header[11], header[12], header[13], header[14]]) as usize;
        let kind = header[10];
        let valid_length = match kind {
            1 => payload_length > 0 && payload_length <= MAX_CONTEXT_WIRE_LENGTH,
            2 => payload_length == P256_POINT_LENGTH,
            3 => payload_length == P256_POINT_LENGTH + CONFIRMATION_LENGTH,
            4 => payload_length == CONFIRMATION_LENGTH,
            5 => payload_length == 32,
            _ => false,
        };
        if !valid_length {
            return Err("PAKE frame type or payload length is invalid.".into());
        }
        let total_length = HEADER_LENGTH
            .checked_add(payload_length)
            .ok_or_else(|| "PAKE frame length overflow.".to_string())?;
        if total_length > MAX_PAKE_FRAME_BYTES {
            return Err("PAKE frame exceeds the configured maximum.".into());
        }
        let mut frame = Vec::with_capacity(total_length);
        frame.extend_from_slice(&header);
        frame.resize(total_length, 0);
        reader
            .read_exact(&mut frame[HEADER_LENGTH..])
            .map_err(|_| "PAKE frame payload is truncated.".to_string())?;
        Self::decode(&frame)
    }

    /// Decode one untrusted frame. Rejects unknown versions, invalid type lengths,
    /// truncated payloads, oversized payloads and trailing bytes.
    pub fn decode(frame: &[u8]) -> Result<Self, String> {
        if frame.len() < HEADER_LENGTH || frame.len() > MAX_PAKE_FRAME_BYTES {
            return Err("PAKE frame size is outside the permitted range.".into());
        }
        if frame.get(..8) != Some(MAGIC.as_slice()) {
            return Err("PAKE frame magic is invalid.".into());
        }
        let version = u16::from_be_bytes(
            frame[8..10]
                .try_into()
                .map_err(|_| "PAKE frame version is truncated.")?,
        );
        if version != VERSION {
            return Err("Unsupported PAKE wire protocol version.".into());
        }
        let kind = frame[10];
        let payload_length = u32::from_be_bytes(
            frame[11..15]
                .try_into()
                .map_err(|_| "PAKE frame length is truncated.")?,
        ) as usize;
        if payload_length > MAX_CONTEXT_WIRE_LENGTH
            || HEADER_LENGTH.checked_add(payload_length) != Some(frame.len())
        {
            return Err("PAKE frame length does not match its bounded payload.".into());
        }
        let payload = &frame[HEADER_LENGTH..];
        validate_payload(kind, payload)?;
        match kind {
            1 => Ok(Self::InviteContext(payload.to_vec())),
            2 => Ok(Self::JoinerShare(
                payload
                    .try_into()
                    .map_err(|_| "Invalid joiner share length.")?,
            )),
            3 => {
                let share_v = payload[..P256_POINT_LENGTH]
                    .try_into()
                    .map_err(|_| "Invalid verifier share length.")?;
                let confirm_v = payload[P256_POINT_LENGTH..]
                    .try_into()
                    .map_err(|_| "Invalid verifier confirmation length.")?;
                Ok(Self::VerifierProof { share_v, confirm_v })
            }
            4 => Ok(Self::JoinerProof(
                payload
                    .try_into()
                    .map_err(|_| "Invalid joiner confirmation length.")?,
            )),
            5 => Ok(Self::Accepted(
                payload
                    .try_into()
                    .map_err(|_| "Invalid acceptance transcript length.")?,
            )),
            _ => Err("Unknown PAKE wire message type.".into()),
        }
    }
}

fn validate_payload(kind: u8, payload: &[u8]) -> Result<(), String> {
    let valid = match kind {
        1 => !payload.is_empty() && payload.len() <= MAX_CONTEXT_WIRE_LENGTH,
        2 => payload.len() == P256_POINT_LENGTH,
        3 => payload.len() == P256_POINT_LENGTH + CONFIRMATION_LENGTH,
        4 => payload.len() == CONFIRMATION_LENGTH,
        5 => payload.len() == 32,
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err("PAKE wire message type or payload length is invalid.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn messages() -> Vec<PakeWireMessage> {
        vec![
            PakeWireMessage::InviteContext(vec![0x42; 128]),
            PakeWireMessage::JoinerShare([0x11; P256_POINT_LENGTH]),
            PakeWireMessage::VerifierProof {
                share_v: [0x22; P256_POINT_LENGTH],
                confirm_v: [0x33; CONFIRMATION_LENGTH],
            },
            PakeWireMessage::JoinerProof([0x44; CONFIRMATION_LENGTH]),
            PakeWireMessage::Accepted([0x55; 32]),
        ]
    }

    #[test]
    fn every_message_round_trips_canonically() {
        for message in messages() {
            let encoded = message.encode().unwrap();
            assert_eq!(PakeWireMessage::decode(&encoded).unwrap(), message);
        }
    }

    #[test]
    fn rejects_bad_magic_version_and_trailing_bytes() {
        let encoded = PakeWireMessage::JoinerProof([7; CONFIRMATION_LENGTH])
            .encode()
            .unwrap();

        let mut bad_magic = encoded.clone();
        bad_magic[0] ^= 1;
        assert!(PakeWireMessage::decode(&bad_magic).is_err());

        let mut bad_version = encoded.clone();
        bad_version[9] = 2;
        assert!(PakeWireMessage::decode(&bad_version).is_err());

        let mut trailing = encoded;
        trailing.push(0);
        assert!(PakeWireMessage::decode(&trailing).is_err());
    }

    #[test]
    fn rejects_oversized_and_type_mismatched_lengths_before_copying() {
        let mut oversized = PakeWireMessage::JoinerProof([7; CONFIRMATION_LENGTH])
            .encode()
            .unwrap();
        oversized[11..15].copy_from_slice(&u32::MAX.to_be_bytes());
        assert!(PakeWireMessage::decode(&oversized).is_err());

        let mut wrong_type_length = PakeWireMessage::JoinerProof([7; CONFIRMATION_LENGTH])
            .encode()
            .unwrap();
        wrong_type_length[10] = 2;
        assert!(PakeWireMessage::decode(&wrong_type_length).is_err());
    }

    #[test]
    fn stream_framing_reads_one_message_and_leaves_following_frame_untouched() {
        let first = PakeWireMessage::JoinerProof([0x31; CONFIRMATION_LENGTH]);
        let second = PakeWireMessage::Accepted([0x42; 32]);
        let mut stream = Vec::new();
        first.write_to(&mut stream).unwrap();
        second.write_to(&mut stream).unwrap();
        let mut cursor = std::io::Cursor::new(stream);
        assert_eq!(PakeWireMessage::read_from(&mut cursor).unwrap(), first);
        assert_eq!(PakeWireMessage::read_from(&mut cursor).unwrap(), second);
        assert_eq!(cursor.position() as usize, cursor.get_ref().len());
    }

    #[test]
    fn stream_reader_rejects_untrusted_oversized_length_before_payload_read() {
        let mut header = [0u8; HEADER_LENGTH];
        header[..8].copy_from_slice(MAGIC);
        header[8..10].copy_from_slice(&VERSION.to_be_bytes());
        header[10] = 1;
        header[11..15].copy_from_slice(&u32::MAX.to_be_bytes());
        let mut cursor = std::io::Cursor::new(header);
        assert!(PakeWireMessage::read_from(&mut cursor).is_err());
        assert_eq!(cursor.position() as usize, HEADER_LENGTH);
    }

    #[test]
    fn rejects_empty_invite_context() {
        assert!(PakeWireMessage::InviteContext(Vec::new()).encode().is_err());
    }

    #[test]
    fn maximum_invite_context_is_bounded() {
        let message = PakeWireMessage::InviteContext(vec![0xA5; MAX_CONTEXT_WIRE_LENGTH]);
        assert!(message.encode().is_ok());
        assert!(message.encode().unwrap().len() <= MAX_PAKE_FRAME_BYTES);
    }
}
