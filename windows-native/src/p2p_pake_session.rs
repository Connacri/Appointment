//! Bounded TCP orchestration for the public SPAKE2+ enrollment exchange.
//!
//! This module does not grant membership. Its result is only a local opaque
//! session-key handle, which must be consumed by the PAKE-bound Noise handshake
//! and followed by the existing signed-membership registry checks.

use crate::p2p_pake_wire::PakeWireMessage;
use crate::pake_enrollment::{
    EnrollmentBinding, InviteOffer, WindowsPakeEnrollment,
};
use std::io;
use std::net::TcpStream;
use std::sync::Mutex;
use std::time::Duration;

const MAX_PAKE_IO_TIMEOUT: Duration = Duration::from_secs(30);

fn configure_stream(stream: &TcpStream, timeout: Duration) -> Result<(), String> {
    if timeout.is_zero() || timeout > MAX_PAKE_IO_TIMEOUT {
        return Err("PAKE TCP timeout must be between 1 ms and 30 seconds.".into());
    }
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

    if let Err(error) = write_message(
        stream,
        &PakeWireMessage::JoinerShare(
            hello.share_p.as_slice().try_into()
                .map_err(|_| "PAKE joiner share has an invalid length.")?,
        ),
    ) {
        if let Ok(mut service) = enrollment.lock() {
            service.release_joiner(&hello.session_id);
        }
        return Err(error);
    }

    let (share_v, confirm_v) = match read_message(stream)? {
        PakeWireMessage::VerifierProof { share_v, confirm_v } => (share_v, confirm_v),
        _ => {
            if let Ok(mut service) = enrollment.lock() {
                service.release_joiner(&hello.session_id);
            }
            return Err("Inviter sent an invalid PAKE verifier proof message.".into());
        }
    };

    let confirmation = match enrollment
        .lock()
        .map_err(|_| "PAKE enrollment service lock is poisoned.".to_string())?
        .finish_join(&hello.session_id, &share_v, &confirm_v)
    {
        Ok(value) => value,
        Err(error) => {
            if let Ok(mut service) = enrollment.lock() {
                service.release_joiner(&hello.session_id);
            }
            return Err(error);
        }
    };

    let send_result = write_message(
        stream,
        &PakeWireMessage::JoinerProof(
            confirmation.confirm_p.as_slice().try_into()
                .map_err(|_| "PAKE joiner confirmation has an invalid length.")?,
        ),
    );
    if let Err(error) = send_result {
        if let Ok(mut service) = enrollment.lock() {
            service.release_session_key(&confirmation.session_key_id);
        }
        return Err(error);
    }

    let accepted = match read_message(stream) {
        Ok(PakeWireMessage::Accepted(hash)) if hash == confirmation.transcript_hash => hash,
        Ok(_) => {
            if let Ok(mut service) = enrollment.lock() {
                service.release_session_key(&confirmation.session_key_id);
            }
            return Err("Inviter PAKE acceptance does not match the local transcript.".into());
        }
        Err(error) => {
            if let Ok(mut service) = enrollment.lock() {
                service.release_session_key(&confirmation.session_key_id);
            }
            return Err(error);
        }
    };

    Ok((confirmation.session_key_id, accepted))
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

    if let Err(error) = write_message(
        stream,
        &PakeWireMessage::VerifierProof {
            share_v: verifier.share_v.as_slice().try_into()
                .map_err(|_| "PAKE verifier share has an invalid length.")?,
            confirm_v: verifier.confirm_v.as_slice().try_into()
                .map_err(|_| "PAKE verifier confirmation has an invalid length.")?,
        },
    ) {
        if let Ok(mut service) = enrollment.lock() {
            service.release_verifier(&verifier.session_id);
        }
        return Err(error);
    }

    let confirm_p = match read_message(stream) {
        Ok(PakeWireMessage::JoinerProof(confirm)) => confirm,
        Ok(_) => {
            if let Ok(mut service) = enrollment.lock() {
                service.release_verifier(&verifier.session_id);
            }
            return Err("Joiner sent an invalid SPAKE2+ confirmation message.".into());
        }
        Err(error) => {
            if let Ok(mut service) = enrollment.lock() {
                service.release_verifier(&verifier.session_id);
            }
            return Err(error);
        }
    };

    let accepted = enrollment
        .lock()
        .map_err(|_| "PAKE enrollment service lock is poisoned.".to_string())?
        .finish_verifier(&verifier.session_id, &confirm_p)?;

    if let Err(error) = write_message(
        stream,
        &PakeWireMessage::Accepted(accepted.transcript_hash),
    ) {
        if let Ok(mut service) = enrollment.lock() {
            service.release_session_key(&accepted.session_key_id);
        }
        return Err(error);
    }

    Ok((accepted.session_key_id, accepted.transcript_hash))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};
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
        let inviter = Mutex::new(WindowsPakeEnrollment::new());
        let joiner = Mutex::new(WindowsPakeEnrollment::new());
        let offer = inviter.lock().unwrap()
            .create_invite(pin, joiner_id, inviter_id, &binding()).unwrap();
        let (mut client, mut server) = connected_pair();

        let server_inviter = &inviter;
        let server_offer = offer.clone();
        let server_thread = thread::spawn(move || {
            serve_pake_invite(
                &mut server,
                server_inviter,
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
        ).unwrap();
        let inviter_result = server_thread.join().unwrap().unwrap();

        assert_eq!(joiner_result.1, inviter_result.1);
        let joiner_key = joiner.lock().unwrap()
            .take_session_key(&joiner_result.0).unwrap();
        let inviter_key = inviter.lock().unwrap()
            .take_session_key(&inviter_result.0).unwrap();
        assert_eq!(
            joiner_key.derive_noise_psk().unwrap().as_ref(),
            inviter_key.derive_noise_psk().unwrap().as_ref()
        );
        assert!(joiner.lock().unwrap().take_session_key(&joiner_result.0).is_none());
        assert!(inviter.lock().unwrap().take_session_key(&inviter_result.0).is_none());
    }

    #[test]
    fn failed_confirmation_does_not_leave_the_invite_busy() {
        let pin = b"0042718395";
        let inviter_id = "pake-inviter-node";
        let joiner_id = "pake-joiner-node";
        let inviter = Mutex::new(WindowsPakeEnrollment::new());
        let joiner = Mutex::new(WindowsPakeEnrollment::new());
        let offer = inviter.lock().unwrap()
            .create_invite(pin, joiner_id, inviter_id, &binding()).unwrap();
        let (mut client, mut server) = connected_pair();

        let server_inviter = &inviter;
        let server_offer = offer.clone();
        let server_thread = thread::spawn(move || {
            serve_pake_invite(
                &mut server,
                server_inviter,
                &server_offer,
                Duration::from_secs(10),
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
            Duration::from_secs(10),
        ).is_err());
        assert!(server_thread.join().unwrap().is_err());
        assert!(inviter.lock().unwrap().start_verifier(&offer.invite_id, &[0; 65]).is_err());
    }
}
