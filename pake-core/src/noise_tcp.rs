//! Authenticated TCP adapter and bounded multi-frame message transport.

use crate::noise_transport::{
    NoiseHandshake, NoiseRole, NoiseSessionBinding, NoiseTransportSession,
    MAX_NOISE_PLAINTEXT_FRAME_BYTES,
};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::thread;
use std::time::{Duration, Instant};

const MESSAGE_MAGIC: &[u8; 8] = b"APPMSG01";
const MESSAGE_HEADER_BYTES: usize = 24;
const CHUNK_PAYLOAD_BYTES: usize = MAX_NOISE_PLAINTEXT_FRAME_BYTES - MESSAGE_HEADER_BYTES;
const MAX_MESSAGE_CHUNKS: usize = MAX_NOISE_MESSAGE_BYTES.div_ceil(CHUNK_PAYLOAD_BYTES);
const MAX_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(120);

/// Maximum application message accepted by the bounded chunk assembler (4 MiB).
pub const MAX_NOISE_MESSAGE_BYTES: usize = 4 * 1024 * 1024;

/// TCP listener bound to one explicit local interface address.
pub struct NoiseTcpListener {
    listener: TcpListener,
}

impl NoiseTcpListener {
    /// Bind to a specific local IP address. Unspecified/wildcard addresses are rejected.
    pub fn bind(address: SocketAddr) -> Result<Self, String> {
        if address.ip().is_unspecified() {
            return Err("Noise TCP listener must bind to an explicit local interface.".into());
        }
        let listener = TcpListener::bind(address)
            .map_err(|_| "Could not bind the Noise TCP listener.".to_string())?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "Could not configure the Noise TCP listener.".to_string())?;
        Ok(Self { listener })
    }

    /// Return the actual bound address, including the selected port when port zero was used.
    pub fn local_addr(&self) -> Result<SocketAddr, String> {
        self.listener
            .local_addr()
            .map_err(|_| "Could not read the Noise TCP listener address.".to_string())
    }

    /// Accept one TCP stream within a bounded timeout.
    pub fn accept_stream(&self, timeout: Duration) -> Result<(TcpStream, SocketAddr), String> {
        validate_timeout(timeout)?;
        let deadline = Instant::now()
            .checked_add(timeout)
            .ok_or_else(|| "Noise TCP accept timeout overflow.".to_string())?;
        loop {
            match self.listener.accept() {
                Ok((stream, peer)) => {
                    configure_stream(&stream, timeout)?;
                    return Ok((stream, peer));
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err("Noise TCP accept timed out.".into());
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                Err(_) => return Err("Noise TCP accept failed.".into()),
            }
        }
    }

    /// Accept a peer and complete the responder-side Noise handshake and mutual key confirmation.
    pub fn accept_connection(
        &self,
        handshake: NoiseHandshake,
        timeout: Duration,
    ) -> Result<(NoiseTcpConnection, [u8; 32], SocketAddr), String> {
        let (stream, peer) = self.accept_stream(timeout)?;
        let (connection, hash) = NoiseTcpConnection::accept(stream, handshake, timeout)?;
        Ok((connection, hash, peer))
    }
}

/// A connected, mutually authenticated Noise TCP channel with bounded message chunking.
pub struct NoiseTcpConnection {
    stream: TcpStream,
    transport: NoiseTransportSession,
    handshake_hash: [u8; 32],
    role: NoiseRole,
    binding: NoiseSessionBinding,
    next_outbound_message_id: u64,
    next_inbound_message_id: u64,
    poisoned: bool,
}

impl NoiseTcpConnection {
    /// Connect and complete the initiator-side Noise handshake.
    pub fn connect(
        address: SocketAddr,
        handshake: NoiseHandshake,
        timeout: Duration,
    ) -> Result<(Self, [u8; 32]), String> {
        validate_timeout(timeout)?;
        if address.ip().is_unspecified() || handshake.role() != NoiseRole::Initiator {
            return Err(
                "Noise TCP connect requires a concrete peer address and initiator handshake."
                    .into(),
            );
        }
        let stream = TcpStream::connect_timeout(&address, timeout)
            .map_err(|_| "Could not connect to the Noise TCP peer.".to_string())?;
        Self::initiate(stream, handshake, timeout)
    }

    /// Complete the initiator-side Noise handshake on an existing TCP stream.
    ///
    /// This allows an authenticated PAKE exchange and the subsequent Noise
    /// handshake to share one TCP connection without opening a second port.
    pub fn initiate(
        stream: TcpStream,
        handshake: NoiseHandshake,
        timeout: Duration,
    ) -> Result<(Self, [u8; 32]), String> {
        validate_timeout(timeout)?;
        if handshake.role() != NoiseRole::Initiator {
            return Err("Noise TCP initiation requires an initiator handshake.".into());
        }
        configure_stream(&stream, timeout)?;
        Self::complete_handshake(stream, handshake)
    }

    /// Complete the responder-side Noise handshake on an accepted TCP stream.
    pub fn accept(
        stream: TcpStream,
        handshake: NoiseHandshake,
        timeout: Duration,
    ) -> Result<(Self, [u8; 32]), String> {
        validate_timeout(timeout)?;
        if handshake.role() != NoiseRole::Responder {
            return Err("Noise TCP accept requires a responder handshake.".into());
        }
        configure_stream(&stream, timeout)?;
        Self::complete_handshake(stream, handshake)
    }

    fn complete_handshake(
        mut stream: TcpStream,
        mut handshake: NoiseHandshake,
    ) -> Result<(Self, [u8; 32]), String> {
        let role = handshake.role();
        let binding = handshake.binding().clone();
        match role {
            NoiseRole::Initiator => {
                handshake.write_handshake_frame(&mut stream)?;
                if !handshake.read_handshake_frame(&mut stream)? {
                    return Err("Noise initiator did not complete the responder handshake.".into());
                }
            }
            NoiseRole::Responder => {
                if handshake.read_handshake_frame(&mut stream)? {
                    return Err(
                        "Noise responder received an out-of-order handshake completion.".into(),
                    );
                }
                handshake.write_handshake_frame(&mut stream)?;
                if !handshake.is_finished() {
                    return Err("Noise responder did not complete the handshake.".into());
                }
            }
        }
        let (mut transport, handshake_hash) = handshake.into_transport()?;
        match role {
            NoiseRole::Initiator => transport.write_peer_confirmation_frame(&mut stream)?,
            NoiseRole::Responder => {
                if !transport.read_peer_confirmation_frame(&mut stream)? {
                    return Err("Noise initiator key confirmation was not accepted.".into());
                }
            }
        }
        configure_session_stream(&stream)?;
        let connection = Self {
            stream,
            transport,
            handshake_hash,
            role,
            binding,
            next_outbound_message_id: 1,
            next_inbound_message_id: 1,
            poisoned: false,
        };
        Ok((connection, handshake_hash))
    }

    /// Shared Noise handshake hash for channel-binding diagnostics.
    pub fn handshake_hash(&self) -> &[u8; 32] {
        &self.handshake_hash
    }

    /// Return the role-ordered session binding authenticated by the live channel.
    pub fn binding(&self) -> &NoiseSessionBinding {
        &self.binding
    }

    /// Return the local Noise role.
    pub fn role(&self) -> NoiseRole {
        self.role
    }

    /// Clone the underlying socket solely for out-of-band shutdown.
    ///
    /// JNI keeps this clone in a separate interrupt registry so releasing a
    /// handle can unblock a receive call while the connection itself is
    /// temporarily removed from the ordinary handle map.
    pub fn try_clone_stream_for_shutdown(&self) -> Result<TcpStream, String> {
        self.stream
            .try_clone()
            .map_err(|_| "Could not clone the Noise TCP shutdown handle.".to_string())
    }

    /// Return the connected peer address.
    pub fn peer_addr(&self) -> Result<SocketAddr, String> {
        self.stream
            .peer_addr()
            .map_err(|_| "Could not read the Noise TCP peer address.".to_string())
    }

    /// Return the local socket address.
    pub fn local_addr(&self) -> Result<SocketAddr, String> {
        self.stream
            .local_addr()
            .map_err(|_| "Could not read the Noise TCP local address.".to_string())
    }

    /// Send one application message, splitting it into authenticated records of at most 60 KiB.
    pub fn send_message(&mut self, message: &[u8]) -> Result<(), String> {
        if self.poisoned {
            return Err("Noise TCP connection is no longer usable.".into());
        }
        if message.is_empty() || message.len() > MAX_NOISE_MESSAGE_BYTES {
            return Err("Noise application message is empty or exceeds 4 MiB.".into());
        }
        let next_id = self
            .next_outbound_message_id
            .checked_add(1)
            .ok_or_else(|| "Noise TCP outbound message counter exhausted.".to_string())?;
        let chunk_count = message.len().div_ceil(CHUNK_PAYLOAD_BYTES);
        if chunk_count == 0 || chunk_count > MAX_MESSAGE_CHUNKS {
            return Err("Noise application message requires too many chunks.".into());
        }
        for index in 0..chunk_count {
            let start = index * CHUNK_PAYLOAD_BYTES;
            let end = (start + CHUNK_PAYLOAD_BYTES).min(message.len());
            let mut frame = Vec::with_capacity(MESSAGE_HEADER_BYTES + end - start);
            frame.extend_from_slice(MESSAGE_MAGIC);
            frame.extend_from_slice(&self.next_outbound_message_id.to_be_bytes());
            frame.extend_from_slice(&(index as u16).to_be_bytes());
            frame.extend_from_slice(&(chunk_count as u16).to_be_bytes());
            frame.extend_from_slice(&(message.len() as u32).to_be_bytes());
            frame.extend_from_slice(&message[start..end]);
            if let Err(error) = self.transport.send_frame(&mut self.stream, &frame) {
                self.poisoned = true;
                return Err(error);
            }
        }
        self.next_outbound_message_id = next_id;
        Ok(())
    }

    /// Receive and reassemble one bounded application message in strict chunk order.
    pub fn receive_message(&mut self) -> Result<Vec<u8>, String> {
        if self.poisoned {
            return Err("Noise TCP connection is no longer usable.".into());
        }
        let result = self.receive_message_inner();
        if result.is_err() {
            self.poisoned = true;
        }
        result
    }

    fn receive_message_inner(&mut self) -> Result<Vec<u8>, String> {
        let first_frame = self.transport.receive_frame(&mut self.stream)?;
        let first = parse_chunk(&first_frame)?;
        if first.message_id != self.next_inbound_message_id || first.index != 0 {
            return Err("Noise TCP message ID or first chunk is out of order.".into());
        }
        let next_id = self
            .next_inbound_message_id
            .checked_add(1)
            .ok_or_else(|| "Noise TCP inbound message counter exhausted.".to_string())?;
        let mut output = Vec::with_capacity(first.total_length);
        output.extend_from_slice(first.payload);
        for index in 1..first.chunk_count {
            let frame = self.transport.receive_frame(&mut self.stream)?;
            let chunk = parse_chunk(&frame)?;
            if chunk.message_id != first.message_id
                || chunk.index != index
                || chunk.chunk_count != first.chunk_count
                || chunk.total_length != first.total_length
            {
                return Err(
                    "Noise TCP message chunks are reordered or belong to another message.".into(),
                );
            }
            output.extend_from_slice(chunk.payload);
        }
        if output.len() != first.total_length {
            return Err("Noise TCP message reassembly length mismatch.".into());
        }
        self.next_inbound_message_id = next_id;
        Ok(output)
    }

    /// Shut down both directions and consume the connection.
    pub fn shutdown(self) -> Result<(), String> {
        self.stream
            .shutdown(std::net::Shutdown::Both)
            .map_err(|_| "Noise TCP shutdown failed.".to_string())
    }
}

struct MessageChunk<'a> {
    message_id: u64,
    index: u16,
    chunk_count: u16,
    total_length: usize,
    payload: &'a [u8],
}

fn parse_chunk(frame: &[u8]) -> Result<MessageChunk<'_>, String> {
    if frame.len() <= MESSAGE_HEADER_BYTES || frame.get(..8) != Some(MESSAGE_MAGIC.as_slice()) {
        return Err("Noise TCP application chunk header is invalid.".into());
    }
    let message_id = u64::from_be_bytes(frame[8..16].try_into().unwrap());
    let index = u16::from_be_bytes(frame[16..18].try_into().unwrap());
    let chunk_count = u16::from_be_bytes(frame[18..20].try_into().unwrap());
    let total_length = u32::from_be_bytes(frame[20..24].try_into().unwrap()) as usize;
    if message_id == 0 || total_length == 0 || total_length > MAX_NOISE_MESSAGE_BYTES {
        return Err("Noise TCP application message length or ID is invalid.".into());
    }
    let expected_count = total_length.div_ceil(CHUNK_PAYLOAD_BYTES);
    if chunk_count as usize != expected_count
        || chunk_count as usize > MAX_MESSAGE_CHUNKS
        || index >= chunk_count
    {
        return Err("Noise TCP chunk count or index is invalid.".into());
    }
    let chunk_start = index as usize * CHUNK_PAYLOAD_BYTES;
    let expected_payload = (total_length - chunk_start).min(CHUNK_PAYLOAD_BYTES);
    let payload = &frame[MESSAGE_HEADER_BYTES..];
    if payload.len() != expected_payload {
        return Err("Noise TCP chunk payload length is invalid.".into());
    }
    Ok(MessageChunk {
        message_id,
        index,
        chunk_count,
        total_length,
        payload,
    })
}

fn validate_timeout(timeout: Duration) -> Result<(), String> {
    if timeout.is_zero() || timeout > MAX_CONNECT_TIMEOUT {
        return Err("Noise TCP timeout must be between 1 ms and 30 seconds.".into());
    }
    Ok(())
}

fn configure_stream(stream: &TcpStream, timeout: Duration) -> Result<(), String> {
    // Windows may inherit the listener's nonblocking mode on accepted sockets.
    // Reset it explicitly before relying on read/write timeouts and read_exact/write_all.
    stream
        .set_nonblocking(false)
        .and_then(|_| stream.set_nodelay(true))
        .and_then(|_| stream.set_read_timeout(Some(timeout)))
        .and_then(|_| stream.set_write_timeout(Some(timeout)))
        .map_err(|_| "Could not configure the Noise TCP stream.".to_string())
}

/// Bound idle reads/writes after the handshake separately from connect/handshake timeouts.
fn configure_session_stream(stream: &TcpStream) -> Result<(), String> {
    stream
        .set_read_timeout(Some(SESSION_IDLE_TIMEOUT))
        .and_then(|_| stream.set_write_timeout(Some(SESSION_IDLE_TIMEOUT)))
        .map_err(|_| "Could not configure the Noise TCP session idle timeout.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        compute_pake_transcript_hash, NoiseSessionBinding, PakeContext, PakeInvite,
        PakeJoinerSession,
    };
    use std::net::{IpAddr, Ipv4Addr, TcpListener, TcpStream};
    use std::thread;

    fn confirmed_keys() -> (crate::SessionKey, crate::SessionKey, [u8; 32]) {
        let pin = b"0123456789";
        let context = PakeContext::generate(
            b"tcp-joiner",
            b"tcp-inviter",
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

    fn digest_hex(value: &[u8; 32]) -> String {
        value.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn binding(transcript: [u8; 32]) -> NoiseSessionBinding {
        NoiseSessionBinding {
            session_id: digest_hex(&transcript),
            protocol_version: 1,
            initiator_node_id: "node-tcp-joiner".into(),
            responder_node_id: "node-tcp-inviter".into(),
            initiator_device_id: "tcp-joiner".into(),
            responder_device_id: "tcp-inviter".into(),
            workspace_id: "workspace-tcp".into(),
            establishment_id: "hotel-tcp".into(),
            membership_epoch: 3,
            membership_frontier_digest: [31; 32],
            initiator_public_key_fingerprint: [32; 32],
            responder_public_key_fingerprint: [33; 32],
            pake_transcript_hash: transcript,
        }
    }

    #[test]
    fn localhost_tcp_handshake_and_chunked_message_round_trip() {
        let listener =
            NoiseTcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let (joiner_key, inviter_key, transcript) = confirmed_keys();
        let binding = binding(transcript);
        let initiator = NoiseHandshake::new(joiner_key, NoiseRole::Initiator, &binding).unwrap();
        let responder = NoiseHandshake::new(inviter_key, NoiseRole::Responder, &binding).unwrap();
        let timeout = Duration::from_secs(5);

        let server = thread::spawn(move || {
            let (mut connection, hash, peer) =
                listener.accept_connection(responder, timeout).unwrap();
            let message = connection.receive_message().unwrap();
            connection.send_message(b"exact-ack-from-server").unwrap();
            (message, hash, peer)
        });

        let (mut client, client_hash) =
            NoiseTcpConnection::connect(address, initiator, timeout).unwrap();
        let payload = vec![0x5a; 256 * 1024 + 17];
        client.send_message(&payload).unwrap();
        assert_eq!(client.receive_message().unwrap(), b"exact-ack-from-server");
        let (received, server_hash, peer) = server.join().unwrap();
        assert_eq!(client_hash, server_hash);
        assert_eq!(received, payload);
        assert_eq!(peer, client.local_addr().unwrap());
    }

    #[test]
    fn existing_tcp_stream_can_transition_from_application_protocol_to_noise() {
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let (joiner_key, inviter_key, transcript) = confirmed_keys();
        let binding = binding(transcript);
        let initiator = NoiseHandshake::new(joiner_key, NoiseRole::Initiator, &binding).unwrap();
        let responder = NoiseHandshake::new(inviter_key, NoiseRole::Responder, &binding).unwrap();
        let timeout = Duration::from_secs(5);

        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let (mut connection, hash) =
                NoiseTcpConnection::accept(stream, responder, timeout).unwrap();
            let message = connection.receive_message().unwrap();
            connection.send_message(b"same-stream-ack").unwrap();
            (message, hash)
        });

        let stream = TcpStream::connect(address).unwrap();
        let (mut client, client_hash) =
            NoiseTcpConnection::initiate(stream, initiator, timeout).unwrap();
        client.send_message(b"pake-then-noise").unwrap();
        assert_eq!(client.receive_message().unwrap(), b"same-stream-ack");
        let (received, server_hash) = server.join().unwrap();
        assert_eq!(received, b"pake-then-noise");
        assert_eq!(client_hash, server_hash);
    }

    #[test]
    fn tcp_listener_rejects_wildcard_and_message_size_is_bounded() {
        assert!(
            NoiseTcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0,)).is_err()
        );
        assert!(validate_timeout(Duration::ZERO).is_err());
        assert!(validate_timeout(Duration::from_secs(31)).is_err());
    }

    #[test]
    fn tcp_chunk_parser_rejects_out_of_order_or_oversized_headers() {
        let mut frame = Vec::new();
        frame.extend_from_slice(MESSAGE_MAGIC);
        frame.extend_from_slice(&1u64.to_be_bytes());
        frame.extend_from_slice(&1u16.to_be_bytes());
        frame.extend_from_slice(&1u16.to_be_bytes());
        frame.extend_from_slice(&1u32.to_be_bytes());
        frame.push(1);
        assert!(parse_chunk(&frame).is_err());

        let mut oversized = Vec::new();
        oversized.extend_from_slice(MESSAGE_MAGIC);
        oversized.extend_from_slice(&1u64.to_be_bytes());
        oversized.extend_from_slice(&0u16.to_be_bytes());
        oversized.extend_from_slice(&1u16.to_be_bytes());
        oversized.extend_from_slice(&((MAX_NOISE_MESSAGE_BYTES + 1) as u32).to_be_bytes());
        oversized.push(1);
        assert!(parse_chunk(&oversized).is_err());
    }
}
