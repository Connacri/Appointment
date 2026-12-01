//! Bounded TCP orchestration for the public SPAKE2+ enrollment exchange.
//!
//! This module does not grant membership. Its result is only a local opaque
//! session-key handle, which must be consumed by the PAKE-bound Noise handshake
//! and followed by the existing signed-membership registry checks.

use crate::database::PmsDatabase;
use crate::p2p_pake_wire::PakeWireMessage;
use crate::p2p_transport::P2pNoiseReplicationConnection;
use crate::pake_enrollment::{EnrollmentBinding, InviteOffer, WindowsPakeEnrollment};
use appointment_pake_core::{NoiseRole, NoiseSessionBinding, NoiseTcpConnection};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::sync::Mutex;
use std::time::Duration;

const MAX_PAKE_IO_TIMEOUT: Duration = Duration::from_secs(30);

fn configure_stream(stream: &TcpStream, timeout: Duration) -> Result<(), String> {
    if timeout.is_zero() || timeout > MAX_PAKE_IO_TIMEOUT {
        return Err("PAKE TCP timeout must be between 1 ms and 30 seconds.".into());
    }
    // Accepted sockets can inherit nonblocking mode from the listener on
    // Windows. Reset it before using read_exact/write_all with socket timeouts.
    stream
        .set_nonblocking(false)
        .map_err(|_| "Could not configure PAKE TCP blocking mode.".to_string())?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|_| "Could not configure PAKE TCP read timeout.".to_string())?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|_| "Could not configure PAKE TCP write timeout.".to_string())?;
    stream
        .set_nodelay(true)
        .map_err(|_| "Could not enable PAKE TCP_NODELAY.".to_string())?;
    Ok(())
}

struct JoinerHandleGuard<'a> {
    enrollment: &'a Mutex<WindowsPakeEnrollment>,
    session_id: String,
}

impl Drop for JoinerHandleGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut service) = self.enrollment.lock() {
            service.release_joiner(&self.session_id);
        }
    }
}

struct VerifierHandleGuard<'a> {
    enrollment: &'a Mutex<WindowsPakeEnrollment>,
    session_id: String,
}

impl Drop for VerifierHandleGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut service) = self.enrollment.lock() {
            service.release_verifier(&self.session_id);
        }
    }
}

struct SessionKeyGuard<'a> {
    enrollment: &'a Mutex<WindowsPakeEnrollment>,
    session_key_id: String,
    armed: bool,
}

impl SessionKeyGuard<'_> {
    fn keep(&mut self) {
        self.armed = false;
    }
}

impl Drop for SessionKeyGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            if let Ok(mut service) = self.enrollment.lock() {
                service.release_session_key(&self.session_key_id);
            }
        }
    }
}

fn read_message(stream: &mut TcpStream) -> Result<PakeWireMessage, String> {
    PakeWireMessage::read_from(stream)
}

fn write_message(stream: &mut TcpStream, message: &PakeWireMessage) -> Result<(), String> {
    message.write_to(stream)
}

/// Run the joiner side after connecting to the inviter's selected LAN endpoint.
///
/// The invite context is checked against the locally expected identities and
/// establishment binding before PAKE work. The local session-key handle is
/// released if the final inviter acceptance is missing or inconsistent.
pub fn join_pake_invite(
    stream: &mut TcpStream,
    enrollment: &Mutex<WindowsPakeEnrollment>,
    pin: &[u8],
    expected_joining_device_id: &str,
    expected_inviter_device_id: &str,
    expected_binding: &EnrollmentBinding,
    timeout: Duration,
) -> Result<(String, [u8; 32]), String> {
    configure_stream(stream, timeout)?;
    let context_wire = match read_message(stream)? {
        PakeWireMessage::InviteContext(context) => context,
        _ => return Err("Inviter did not begin with a PAKE invite context.".into()),
    };

    let hello = enrollment
        .lock()
        .map_err(|_| "PAKE enrollment service lock is poisoned.".to_string())?
        .start_join(
            pin,
            &context_wire,
            expected_joining_device_id,
            expected_inviter_device_id,
            expected_binding,
        )?;
    let _joiner_guard = JoinerHandleGuard {
        enrollment,
        session_id: hello.session_id.clone(),
    };

    write_message(
        stream,
        &PakeWireMessage::JoinerShare(
            hello
                .share_p
                .as_slice()
                .try_into()
                .map_err(|_| "PAKE joiner share has an invalid length.")?,
        ),
    )?;

    let (share_v, confirm_v) = match read_message(stream)? {
        PakeWireMessage::VerifierProof { share_v, confirm_v } => (share_v, confirm_v),
        _ => return Err("Inviter sent an invalid PAKE verifier proof message.".into()),
    };

    let confirmation = enrollment
        .lock()
        .map_err(|_| "PAKE enrollment service lock is poisoned.".to_string())?
        .finish_join(&hello.session_id, &share_v, &confirm_v)?;

    let mut key_guard = SessionKeyGuard {
        enrollment,
        session_key_id: confirmation.session_key_id.clone(),
        armed: true,
    };

    write_message(
        stream,
        &PakeWireMessage::JoinerProof(
            confirmation
                .confirm_p
                .as_slice()
                .try_into()
                .map_err(|_| "PAKE joiner confirmation has an invalid length.")?,
        ),
    )?;

    let accepted = match read_message(stream)? {
        PakeWireMessage::Accepted(hash) if hash == confirmation.transcript_hash => hash,
        PakeWireMessage::Accepted(_) => {
            return Err("Inviter PAKE acceptance does not match the local transcript.".into());
        }
        _ => return Err("Inviter did not accept the PAKE transcript.".into()),
    };

    key_guard.keep();
    Ok((confirmation.session_key_id.clone(), accepted))
}

/// Inputs for the joining side of a PAKE + Noise invitation.
pub struct P2pNoiseJoinRequest<'a> {
    pub pake_address: SocketAddr,
    pub noise_address: SocketAddr,
    pub pin: &'a [u8],
    pub expected_joining_device_id: &'a str,
    pub expected_inviter_device_id: &'a str,
    pub expected_inviter_node_id: &'a str,
    pub expected_binding: &'a EnrollmentBinding,
    /// All fields except session_id and pake_transcript_hash must be final.
    pub noise_binding_template: &'a NoiseSessionBinding,
    pub expected_local_node_id: &'a str,
}

/// Join an invitation over the PAKE endpoint, then establish Noise on the
/// inviter's separate authenticated-transport endpoint.
///
/// The returned RPC connection is created only after the local SQLite membership
/// anchor, frontier, both active registry entries and public-key fingerprints pass.
pub fn join_pake_noise_invitation(
    request: P2pNoiseJoinRequest<'_>,
    enrollment: &Mutex<WindowsPakeEnrollment>,
    timeout: Duration,
    database: &PmsDatabase,
) -> Result<P2pNoiseReplicationConnection, String> {
    let P2pNoiseJoinRequest {
        pake_address,
        noise_address,
        pin,
        expected_joining_device_id,
        expected_inviter_device_id,
        expected_inviter_node_id,
        expected_binding,
        noise_binding_template,
        expected_local_node_id,
    } = request;

    validate_lan_endpoint(pake_address)?;
    validate_lan_endpoint(noise_address)?;
    if pake_address.ip() != noise_address.ip()
        || pake_address.port() == noise_address.port()
        || timeout.is_zero()
        || timeout > MAX_PAKE_IO_TIMEOUT
    {
        return Err(
            "PAKE and Noise endpoints must use distinct ports on the same LAN peer and a bounded timeout."
                .into(),
        );
    }

    if !noise_binding_template.session_id.is_empty()
        || noise_binding_template.pake_transcript_hash != [0; 32]
        || noise_binding_template.protocol_version != 1
        || noise_binding_template.initiator_node_id != expected_local_node_id
        || noise_binding_template.responder_node_id != expected_inviter_node_id
        || noise_binding_template.initiator_device_id != expected_joining_device_id
        || noise_binding_template.responder_device_id != expected_inviter_device_id
        || noise_binding_template.workspace_id != expected_binding.workspace_id
        || noise_binding_template.establishment_id != expected_binding.establishment_id
        || noise_binding_template.membership_frontier_digest
            != expected_binding.membership_frontier_digest
        || noise_binding_template.membership_epoch == 0
    {
        return Err(
            "Noise binding template does not match the local PAKE invitation scope.".into(),
        );
    }

    let mut stream = TcpStream::connect_timeout(&pake_address, timeout)
        .map_err(|_| "Could not connect to the selected PAKE invitation endpoint.".to_string())?;
    let (session_key_id, transcript_hash) = join_pake_invite(
        &mut stream,
        enrollment,
        pin,
        expected_joining_device_id,
        expected_inviter_device_id,
        expected_binding,
        timeout,
    )?;
    drop(stream);
    let mut key_guard = SessionKeyGuard {
        enrollment,
        session_key_id: session_key_id.clone(),
        armed: true,
    };

    let mut noise_binding = noise_binding_template.clone();
    noise_binding.pake_transcript_hash = transcript_hash;
    noise_binding.session_id = digest_hex(&transcript_hash);
    noise_binding.encode()?;

    let handshake = enrollment
        .lock()
        .map_err(|_| "PAKE enrollment service lock is poisoned.".to_string())?
        .take_noise_handshake(&session_key_id, NoiseRole::Initiator, &noise_binding)?;
    key_guard.armed = false;

    let (connection, _handshake_hash) =
        NoiseTcpConnection::connect(noise_address, handshake, timeout)?;
    if connection.role() != NoiseRole::Initiator
        || connection.binding().initiator_node_id != expected_local_node_id
        || connection.binding().responder_node_id != expected_inviter_node_id
    {
        let _ = connection.shutdown();
        return Err("Authenticated Noise identities differ from the selected invitation.".into());
    }

    P2pNoiseReplicationConnection::new(connection, database, expected_local_node_id)
}

fn validate_lan_endpoint(address: SocketAddr) -> Result<(), String> {
    let IpAddr::V4(ip) = address.ip() else {
        return Err("P2P transport currently requires an IPv4 LAN endpoint.".into());
    };
    let octets = ip.octets();
    let shared_address_space = octets[0] == 100 && (64..=127).contains(&octets[1]);
    if ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_loopback()
        || !(ip.is_private() || ip.is_link_local() || shared_address_space)
        || address.port() == 0
    {
        return Err("P2P transport endpoint is not a valid IPv4 LAN address and port.".into());
    }
    Ok(())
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

/// Run the inviter side for one already-created, single-use invite.
///
/// The caller must have checked the remote TCP source IP against the selected
/// LAN discovery candidate before invoking this function. A dropped or timed-out
/// peer releases the active verifier session, allowing the bounded invite retry
/// policy to proceed without holding the invitation busy.
pub fn serve_pake_invite(
    stream: &mut TcpStream,
    enrollment: &Mutex<WindowsPakeEnrollment>,
    offer: &InviteOffer,
    timeout: Duration,
) -> Result<(String, [u8; 32]), String> {
    configure_stream(stream, timeout)?;
    write_message(
        stream,
        &PakeWireMessage::InviteContext(offer.context_wire.clone()),
    )?;

    let share_p = match read_message(stream)? {
        PakeWireMessage::JoinerShare(share) => share,
        _ => return Err("Joiner did not send a valid SPAKE2+ public share.".into()),
    };

    let verifier = enrollment
        .lock()
        .map_err(|_| "PAKE enrollment service lock is poisoned.".to_string())?
        .start_verifier(&offer.invite_id, &share_p)?;
    let _verifier_guard = VerifierHandleGuard {
        enrollment,
        session_id: verifier.session_id.clone(),
    };

    write_message(
        stream,
        &PakeWireMessage::VerifierProof {
            share_v: verifier
                .share_v
                .as_slice()
                .try_into()
                .map_err(|_| "PAKE verifier share has an invalid length.")?,
            confirm_v: verifier
                .confirm_v
                .as_slice()
                .try_into()
                .map_err(|_| "PAKE verifier confirmation has an invalid length.")?,
        },
    )?;

    let confirm_p = match read_message(stream)? {
        PakeWireMessage::JoinerProof(confirm) => confirm,
        _ => return Err("Joiner sent an invalid SPAKE2+ confirmation message.".into()),
    };

    let accepted = enrollment
        .lock()
        .map_err(|_| "PAKE enrollment service lock is poisoned.".to_string())?
        .finish_verifier(&verifier.session_id, &confirm_p)?;

    let mut key_guard = SessionKeyGuard {
        enrollment,
        session_key_id: accepted.session_key_id.clone(),
        armed: true,
    };

    write_message(stream, &PakeWireMessage::Accepted(accepted.transcript_hash))?;

    key_guard.keep();
    Ok((accepted.session_key_id.clone(), accepted.transcript_hash))
}

#[cfg(test)]
mod tests {
    use super::*;
    use appointment_pake_core::NoiseTcpListener;
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::Arc;
    use std::thread;

    fn binding() -> EnrollmentBinding {
        EnrollmentBinding {
            workspace_id: "workspace-pake-test".into(),
            establishment_id: "hotel-pake-test".into(),
            membership_frontier_digest: [0x5A; 32],
        }
    }

    fn connected_pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let client = thread::spawn(move || TcpStream::connect(address).unwrap());
        let (server, _) = listener.accept().unwrap();
        (client.join().unwrap(), server)
    }

    #[test]
    fn tcp_pake_exchange_confirms_identical_transcript_and_returns_one_time_handles() {
        let pin = b"0042718395";
        let inviter_id = "pake-inviter-node";
        let joiner_id = "pake-joiner-node";
        let inviter = Arc::new(Mutex::new(WindowsPakeEnrollment::new()));
        let joiner = Mutex::new(WindowsPakeEnrollment::new());
        let offer = inviter
            .lock()
            .unwrap()
            .create_invite(pin, joiner_id, inviter_id, &binding())
            .unwrap();
        let (mut client, mut server) = connected_pair();

        let server_inviter = Arc::clone(&inviter);
        let server_offer = offer.clone();
        let server_thread = thread::spawn(move || {
            serve_pake_invite(
                &mut server,
                &server_inviter,
                &server_offer,
                Duration::from_secs(10),
            )
        });
        let joiner_result = join_pake_invite(
            &mut client,
            &joiner,
            pin,
            joiner_id,
            inviter_id,
            &binding(),
            Duration::from_secs(10),
        )
        .unwrap();
        let inviter_result = server_thread.join().unwrap().unwrap();

        assert_eq!(joiner_result.1, inviter_result.1);
        let joiner_key = joiner
            .lock()
            .unwrap()
            .take_session_key(&joiner_result.0)
            .unwrap();
        let inviter_key = inviter
            .lock()
            .unwrap()
            .take_session_key(&inviter_result.0)
            .unwrap();
        assert_eq!(
            joiner_key.derive_noise_psk().unwrap().as_ref(),
            inviter_key.derive_noise_psk().unwrap().as_ref()
        );
        assert!(joiner
            .lock()
            .unwrap()
            .take_session_key(&joiner_result.0)
            .is_none());
        assert!(inviter
            .lock()
            .unwrap()
            .take_session_key(&inviter_result.0)
            .is_none());
    }

    fn noise_binding_template() -> NoiseSessionBinding {
        NoiseSessionBinding {
            session_id: String::new(),
            protocol_version: 1,
            initiator_node_id: "joiner-node".into(),
            responder_node_id: "inviter-node".into(),
            initiator_device_id: "pake-joiner-device".into(),
            responder_device_id: "pake-inviter-device".into(),
            workspace_id: binding().workspace_id,
            establishment_id: binding().establishment_id,
            membership_epoch: 1,
            membership_frontier_digest: [0x5A; 32],
            initiator_public_key_fingerprint: [0x11; 32],
            responder_public_key_fingerprint: [0x22; 32],
            pake_transcript_hash: [0; 32],
        }
    }

    #[test]
    fn separate_pake_and_noise_tcp_endpoints_complete_one_authenticated_session() {
        let pin = b"0042718395";
        let inviter_device_id = "pake-inviter-device";
        let joiner_device_id = "pake-joiner-device";
        let inviter = Arc::new(Mutex::new(WindowsPakeEnrollment::new()));
        let joiner = Mutex::new(WindowsPakeEnrollment::new());
        let offer = inviter
            .lock()
            .unwrap()
            .create_invite(
                pin,
                joiner_device_id,
                inviter_device_id,
                &binding(),
            )
            .unwrap();

        let pake_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let pake_address = pake_listener.local_addr().unwrap();
        let noise_listener =
            NoiseTcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
        let noise_address = noise_listener.local_addr().unwrap();
        let timeout = Duration::from_secs(10);

        let server_inviter = Arc::clone(&inviter);
        let server_offer = offer.clone();
        let server_thread = thread::spawn(move || -> Result<_, String> {
            let (mut pake_stream, _) = pake_listener
                .accept()
                .map_err(|_| "PAKE test accept failed.".to_string())?;
            let (session_key_id, transcript_hash) =
                serve_pake_invite(&mut pake_stream, &server_inviter, &server_offer, timeout)?;
            drop(pake_stream);

            let mut noise_binding = noise_binding_template();
            noise_binding.pake_transcript_hash = transcript_hash;
            noise_binding.session_id = digest_hex(&transcript_hash);
            let handshake = server_inviter
                .lock()
                .map_err(|_| "PAKE test service lock poisoned.".to_string())?
                .take_noise_handshake(
                    &session_key_id,
                    NoiseRole::Responder,
                    &noise_binding,
                )?;
            let (mut connection, handshake_hash, _) =
                noise_listener.accept_connection(handshake, timeout)?;
            let received = connection.receive_message()?;
            connection.send_message(b"noise-ack")?;
            Ok((transcript_hash, handshake_hash, received))
        });

        let mut pake_stream = TcpStream::connect(pake_address).unwrap();
        let (session_key_id, transcript_hash) = join_pake_invite(
            &mut pake_stream,
            &joiner,
            pin,
            joiner_device_id,
            inviter_device_id,
            &binding(),
            timeout,
        )
        .unwrap();
        drop(pake_stream);

        let mut noise_binding = noise_binding_template();
        noise_binding.pake_transcript_hash = transcript_hash;
        noise_binding.session_id = digest_hex(&transcript_hash);
        let handshake = joiner
            .lock()
            .unwrap()
            .take_noise_handshake(&session_key_id, NoiseRole::Initiator, &noise_binding)
            .unwrap();
        let (mut connection, client_handshake_hash) =
            NoiseTcpConnection::connect(noise_address, handshake, timeout).unwrap();
        connection.send_message(b"pake-confirmed").unwrap();
        assert_eq!(connection.receive_message().unwrap(), b"noise-ack");

        let (server_transcript, server_handshake_hash, received) =
            server_thread.join().unwrap().unwrap();
        assert_eq!(server_transcript, transcript_hash);
        assert_eq!(server_handshake_hash, client_handshake_hash);
        assert_eq!(received, b"pake-confirmed");
    }

    #[test]
    fn failed_confirmation_does_not_leave_the_invite_busy() {
        let pin = b"0042718395";
        let inviter_id = "pake-inviter-node";
        let joiner_id = "pake-joiner-node";
        let inviter = Arc::new(Mutex::new(WindowsPakeEnrollment::new()));
        let joiner = Mutex::new(WindowsPakeEnrollment::new());
        let offer = inviter
            .lock()
            .unwrap()
            .create_invite(pin, joiner_id, inviter_id, &binding())
            .unwrap();
        let (mut client, mut server) = connected_pair();

        let server_inviter = Arc::clone(&inviter);
        let server_offer = offer.clone();
        let server_thread = thread::spawn(move || {
            serve_pake_invite(
                &mut server,
                &server_inviter,
                &server_offer,
                Duration::from_secs(1),
            )
        });
        let wrong_pin = b"0042718396";
        assert!(join_pake_invite(
            &mut client,
            &joiner,
            wrong_pin,
            joiner_id,
            inviter_id,
            &binding(),
            Duration::from_secs(1),
        )
        .is_err());
        assert!(server_thread.join().unwrap().is_err());

        // The abandoned verifier session must release the invite's single-flight
        // slot so a subsequent legitimate attempt can proceed.
        let mut retry_joiner = WindowsPakeEnrollment::new();
        let retry_hello = retry_joiner
            .start_join(pin, &offer.context_wire, joiner_id, inviter_id, &binding())
            .unwrap();
        let retry_verifier = inviter
            .lock()
            .unwrap()
            .start_verifier(&offer.invite_id, &retry_hello.share_p)
            .unwrap();
        assert!(inviter
            .lock()
            .unwrap()
            .release_verifier(&retry_verifier.session_id));
    }
}
