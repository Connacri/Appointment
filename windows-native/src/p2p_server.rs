//! Lifecycle owner for an authenticated Windows P2P responder connection.
//!
//! The worker starts only after PAKE and Noise mutual key confirmation. It owns
//! the authenticated RPC adapter, but shares SQLite through a mutex and never
//! holds that lock while waiting for network input.

use crate::database::PmsDatabase;
use crate::p2p_pake_session::serve_pake_invite;
use crate::p2p_transport::P2pNoiseReplicationConnection;
use crate::pake_enrollment::{EnrollmentBinding, InviteOffer, WindowsPakeEnrollment};
use appointment_pake_core::{
    NoiseHandshake, NoiseRole, NoiseSessionBinding, NoiseTcpConnection, NoiseTcpListener,
    PakeContext,
};
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn validate_discovered_peer_endpoint(
    expected_peer_ip: IpAddr,
    expected_peer_node_id: &str,
) -> Result<(), String> {
    let IpAddr::V4(ip) = expected_peer_ip else {
        return Err("Discovered P2P peers must use IPv4 LAN addresses.".into());
    };
    let octets = ip.octets();
    let shared_address_space = octets[0] == 100 && (64..=127).contains(&octets[1]);
    if ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_loopback()
        || !(ip.is_private() || ip.is_link_local() || shared_address_space)
        || expected_peer_node_id.trim().is_empty()
        || expected_peer_node_id.trim() != expected_peer_node_id
        || expected_peer_node_id.len() > 256
    {
        return Err("Invalid discovered P2P peer endpoint or identity.".into());
    }
    Ok(())
}

/// Accept one Noise responder connection from the IP address observed by LAN discovery.
///
/// Discovery packets are unauthenticated and their peer IDs are untrusted. The source
/// IP is checked before performing the PAKE-bound Noise handshake; after mutual
/// authentication, the initiator node ID inside the authenticated channel binding
/// must match the selected discovered peer. The binding's membership keys and scope
/// are subsequently checked by P2pNoiseReplicationConnection::new.
pub fn accept_noise_responder_for_discovered_peer(
    listener: &NoiseTcpListener,
    handshake: NoiseHandshake,
    expected_peer_ip: IpAddr,
    expected_peer_node_id: &str,
    timeout: Duration,
) -> Result<(NoiseTcpConnection, std::net::SocketAddr), String> {
    validate_discovered_peer_endpoint(expected_peer_ip, expected_peer_node_id)?;

    let deadline = Instant::now()
        .checked_add(timeout)
        .ok_or_else(|| "P2P Noise accept timeout overflow.".to_string())?;
    let mut rejected_sources = 0usize;
    let (stream, remote_addr) = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("P2P Noise accept timed out.".into());
        }
        match listener.accept_stream(remaining) {
            Ok((stream, remote_addr)) if remote_addr.ip() == expected_peer_ip => {
                break (stream, remote_addr);
            }
            Ok((stream, _)) => {
                let _ = stream.shutdown(Shutdown::Both);
                rejected_sources += 1;
                if rejected_sources >= 8 {
                    return Err(
                        "Too many Noise connections from unselected LAN sources.".into(),
                    );
                }
            }
            Err(error) => return Err(error),
        }
    };

    let (connection, _handshake_hash) = NoiseTcpConnection::accept(stream, handshake, timeout)?;
    if connection.role() != NoiseRole::Responder
        || connection.binding().initiator_node_id != expected_peer_node_id
    {
        let _ = connection.shutdown();
        return Err(
            "Authenticated Noise peer identity does not match the selected discovered peer.".into(),
        );
    }

    Ok((connection, remote_addr))
}

/// Explicit-interface TCP listener pair. The ports are suitable for optional LAN discovery advertisement.
pub struct P2pTcpListenerPair {
    pub pake_listener: TcpListener,
    pub noise_listener: NoiseTcpListener,
    pub pake_port: u16,
    pub noise_port: u16,
}

/// Bind PAKE and Noise to the same concrete IPv4 LAN interface using independent ephemeral ports.
pub fn bind_p2p_tcp_listener_pair(
    local_ip: IpAddr,
    local_node_id: &str,
) -> Result<P2pTcpListenerPair, String> {
    validate_discovered_peer_endpoint(local_ip, local_node_id)?;
    let pake_listener = TcpListener::bind(SocketAddr::new(local_ip, 0)).map_err(|_| {
        "Could not bind the PAKE TCP listener to the selected LAN interface.".to_string()
    })?;
    let noise_listener = NoiseTcpListener::bind(SocketAddr::new(local_ip, 0))?;
    let pake_port = pake_listener
        .local_addr()
        .map_err(|_| "Could not inspect the PAKE TCP listener.".to_string())?
        .port();
    let noise_address = noise_listener.local_addr()?;
    if noise_address.ip() != local_ip || noise_address.port() == pake_port {
        return Err("PAKE and Noise listeners are not bound to distinct ports on the selected LAN interface.".into());
    }
    Ok(P2pTcpListenerPair {
        pake_listener,
        noise_listener,
        pake_port,
        noise_port: noise_address.port(),
    })
}

const MAX_TRACKED_P2P_SOURCES: usize = 128;
const MAX_P2P_ATTEMPTS_PER_SOURCE: usize = 10;
const P2P_SOURCE_RATE_WINDOW: Duration = Duration::from_secs(10 * 60);

/// Process-local source-IP rate limiter for PAKE admission attempts.
/// The PAKE invitation itself independently enforces its five-attempt budget.
#[derive(Default)]
pub struct P2pSourceRateLimiter {
    attempts: HashMap<IpAddr, VecDeque<Instant>>,
}

impl P2pSourceRateLimiter {
    pub fn record_attempt(&mut self, source: IpAddr, now: Instant) -> Result<(), String> {
        self.attempts.retain(|_, attempts| {
            while attempts.front().is_some_and(|attempt| {
                now.saturating_duration_since(*attempt) >= P2P_SOURCE_RATE_WINDOW
            }) {
                attempts.pop_front();
            }
            !attempts.is_empty()
        });

        if !self.attempts.contains_key(&source) && self.attempts.len() >= MAX_TRACKED_P2P_SOURCES {
            return Err(
                "P2P source admission capacity is full; retry after the rate window.".into(),
            );
        }

        let attempts = self.attempts.entry(source).or_default();
        if attempts.len() >= MAX_P2P_ATTEMPTS_PER_SOURCE {
            return Err("P2P source exceeded the PAKE admission rate limit.".into());
        }
        attempts.push_back(now);
        Ok(())
    }
}

/// Parameters binding one invitation to the selected, untrusted discovery candidate.
pub struct P2pInviteAcceptRequest<'a> {
    pub offer: &'a InviteOffer,
    pub enrollment_binding: &'a EnrollmentBinding,
    /// All fields except session_id and pake_transcript_hash must be final.
    /// Those two fields are derived from the mutually confirmed PAKE transcript.
    pub noise_binding_template: &'a NoiseSessionBinding,
    pub expected_peer_ip: IpAddr,
    pub expected_peer_node_id: &'a str,
    pub expected_joining_device_id: &'a str,
    pub expected_local_node_id: &'a str,
    pub expected_local_device_id: &'a str,
}

/// Accept one PAKE invitation, then authenticate a second TCP connection with Noise.
///
/// The listener pair must be bound to one explicit LAN interface. Discovery is not trusted:
/// source IP, PAKE context, Noise identity and the durable signed-membership projection
/// are independently checked. No replication worker is started unless all checks pass.
pub fn accept_one_authenticated_invitation(
    listener: &TcpListener,
    noise_listener: &NoiseTcpListener,
    request: P2pInviteAcceptRequest<'_>,
    enrollment: &Mutex<WindowsPakeEnrollment>,
    source_rate_limiter: &Mutex<P2pSourceRateLimiter>,
    database: Arc<Mutex<PmsDatabase>>,
    timeout: Duration,
) -> Result<(P2pNoiseResponderWorker, std::net::SocketAddr), String> {
    if timeout.is_zero() || timeout > Duration::from_secs(30) {
        return Err("P2P invitation timeout must be between 1 ms and 30 seconds.".into());
    }

    let local_addr = listener
        .local_addr()
        .map_err(|_| "Could not inspect the P2P invitation listener.".to_string())?;
    let noise_local_addr = noise_listener
        .local_addr()
        .map_err(|_| "Could not inspect the P2P Noise listener.".to_string())?;
    validate_discovered_peer_endpoint(local_addr.ip(), request.expected_local_node_id)?;
    validate_discovered_peer_endpoint(request.expected_peer_ip, request.expected_peer_node_id)?;
    if noise_local_addr.ip() != local_addr.ip() || noise_local_addr.port() == local_addr.port() {
        return Err(
            "PAKE and Noise listeners must use distinct ports on the same explicit LAN interface."
                .into(),
        );
    }

    let context = PakeContext::decode(&request.offer.context_wire)
        .map_err(|_| "Stored PAKE invitation context is invalid.".to_string())?;
    let expected_binding = request.enrollment_binding.encode()?;
    if context.id_prover() != request.expected_joining_device_id.as_bytes()
        || context.id_verifier() != request.expected_local_device_id.as_bytes()
        || context.binding_context() != expected_binding.as_slice()
    {
        return Err(
            "PAKE invitation context does not match the selected device and establishment.".into(),
        );
    }

    let template = request.noise_binding_template;
    if !template.session_id.is_empty()
        || template.pake_transcript_hash != [0; 32]
        || template.protocol_version != 1
        || template.initiator_node_id != request.expected_peer_node_id
        || template.responder_node_id != request.expected_local_node_id
        || template.initiator_device_id != request.expected_joining_device_id
        || template.responder_device_id != request.expected_local_device_id
        || template.workspace_id != request.enrollment_binding.workspace_id
        || template.establishment_id != request.enrollment_binding.establishment_id
        || template.membership_frontier_digest
            != request.enrollment_binding.membership_frontier_digest
        || template.membership_epoch == 0
    {
        return Err("Noise binding template does not match the PAKE invitation scope.".into());
    }

    listener
        .set_nonblocking(true)
        .map_err(|_| "Could not configure the P2P invitation listener.".to_string())?;
    let deadline = Instant::now()
        .checked_add(timeout)
        .ok_or_else(|| "P2P invitation timeout overflow.".to_string())?;
    let mut rejected_sources = 0usize;
    let (mut stream, remote_addr) = loop {
        match listener.accept() {
            Ok((stream, remote_addr)) if remote_addr.ip() == request.expected_peer_ip => {
                break (stream, remote_addr);
            }
            Ok((stream, _)) => {
                let _ = stream.shutdown(Shutdown::Both);
                rejected_sources += 1;
                if rejected_sources >= 8 {
                    return Err("Too many incoming connections from unselected LAN sources.".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err("P2P invitation accept timed out.".into());
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => return Err("P2P invitation accept failed.".into()),
        }
    };

    source_rate_limiter
        .lock()
        .map_err(|_| "P2P source rate limiter lock is poisoned.".to_string())?
        .record_attempt(remote_addr.ip(), Instant::now())?;

    let (session_key_id, transcript_hash) =
        serve_pake_invite(&mut stream, enrollment, request.offer, timeout)?;
    let mut session_key_guard = PendingPakeSessionKey {
        enrollment,
        session_key_id: session_key_id.clone(),
        armed: true,
    };

    let mut noise_binding = template.clone();
    noise_binding.pake_transcript_hash = transcript_hash;
    noise_binding.session_id = digest_hex(&transcript_hash);
    noise_binding.encode()?;

    let handshake = enrollment
        .lock()
        .map_err(|_| "PAKE enrollment service lock is poisoned.".to_string())?
        .take_noise_handshake(&session_key_id, NoiseRole::Responder, &noise_binding)?;
    // The key handle has been consumed into the Noise handshake. Its guard is
    // now disarmed; on every earlier error it releases the still-pending key.
    session_key_guard.armed = false;

    // PAKE and Noise use separate TCP endpoints to match the Android native
    // listener/client lifecycle. The one-time PAKE session key is consumed only
    // after the selected source IP and the final Noise binding have been checked.
    drop(stream);
    let (connection, noise_remote_addr) = accept_noise_responder_for_discovered_peer(
        noise_listener,
        handshake,
        request.expected_peer_ip,
        request.expected_peer_node_id,
        timeout,
    )?;
    if noise_remote_addr.ip() != remote_addr.ip()
        || connection.binding().responder_node_id != request.expected_local_node_id
    {
        let _ = connection.shutdown();
        return Err("PAKE and Noise connections do not belong to the same selected peer.".into());
    }

    // This constructor rechecks the durable membership anchor, frontier, active
    // registry entries and both public-key fingerprints before a worker can start.
    let worker =
        P2pNoiseResponderWorker::start(connection, database, request.expected_local_node_id)?;
    Ok((worker, noise_remote_addr))
}

struct PendingPakeSessionKey<'a> {
    enrollment: &'a Mutex<WindowsPakeEnrollment>,
    session_key_id: String,
    armed: bool,
}

impl Drop for PendingPakeSessionKey<'_> {
    fn drop(&mut self) {
        if self.armed {
            if let Ok(mut service) = self.enrollment.lock() {
                service.release_session_key(&self.session_key_id);
            }
        }
    }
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

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};

pub struct P2pNoiseResponderWorker {
    stop: Arc<AtomicBool>,
    shutdown_stream: TcpStream,
    worker: Option<JoinHandle<Result<(), String>>>,
}

impl P2pNoiseResponderWorker {
    /// Start serving an already authenticated responder channel.
    ///
    /// PAKE invite exchange, durable membership admission and Noise handshake
    /// are intentionally performed by the caller before this function.
    pub fn start(
        connection: NoiseTcpConnection,
        database: Arc<Mutex<PmsDatabase>>,
        expected_local_node_id: &str,
    ) -> Result<Self, String> {
        if connection.role() != NoiseRole::Responder {
            return Err("P2P responder worker requires a Noise responder channel.".into());
        }
        let shutdown_stream = connection.try_clone_stream_for_shutdown()?;
        let replication = {
            let database_guard = database
                .lock()
                .map_err(|_| "P2P SQLite database lock is poisoned.".to_string())?;
            P2pNoiseReplicationConnection::new(connection, &database_guard, expected_local_node_id)?
        };

        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop);
        let worker = thread::Builder::new()
            .name("appointment-p2p-noise-responder".into())
            .spawn(move || {
                let mut replication = replication;
                loop {
                    if worker_stop.load(Ordering::Acquire) {
                        return Ok(());
                    }
                    match replication.serve_one_shared(&database) {
                        Ok(()) => {}
                        Err(_) if worker_stop.load(Ordering::Acquire) => return Ok(()),
                        Err(error) => return Err(error),
                    }
                }
            })
            .map_err(|error| format!("Cannot start P2P responder worker: {error}"))?;

        Ok(Self {
            stop,
            shutdown_stream,
            worker: Some(worker),
        })
    }

    /// Stop network receive immediately and join the worker.
    pub fn shutdown(mut self) -> Result<(), String> {
        self.stop.store(true, Ordering::Release);
        let _ = self.shutdown_stream.shutdown(Shutdown::Both);
        match self.worker.take() {
            Some(worker) => worker
                .join()
                .map_err(|_| "P2P responder worker panicked.".to_string())?,
            None => Ok(()),
        }
    }
}

impl Drop for P2pNoiseResponderWorker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = self.shutdown_stream.shutdown(Shutdown::Both);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn source_rate_limiter_enforces_window_and_releases_expired_sources() {
        let source = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50));
        let start = Instant::now();
        let mut limiter = P2pSourceRateLimiter::default();

        for attempt in 0..MAX_P2P_ATTEMPTS_PER_SOURCE {
            assert!(limiter
                .record_attempt(source, start + Duration::from_secs(attempt as u64))
                .is_ok());
        }
        assert!(limiter
            .record_attempt(source, start + Duration::from_secs(20))
            .is_err());
        assert!(limiter
            .record_attempt(source, start + P2P_SOURCE_RATE_WINDOW)
            .is_ok());

        let mut bounded = P2pSourceRateLimiter::default();
        for index in 0..MAX_TRACKED_P2P_SOURCES {
            let address = IpAddr::V4(Ipv4Addr::new(
                10,
                ((index / 250) + 1) as u8,
                ((index / 250) + 1) as u8,
                (index % 250 + 1) as u8,
            ));
            assert!(bounded.record_attempt(address, start).is_ok());
        }
        let overflow_source = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 90));
        assert!(bounded.record_attempt(overflow_source, start).is_err());
        assert!(bounded
            .record_attempt(overflow_source, start + P2P_SOURCE_RATE_WINDOW)
            .is_ok());
    }

    #[test]
    fn discovered_peer_endpoint_matches_lan_discovery_address_policy() {
        for address in [
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)),
            IpAddr::V4(Ipv4Addr::new(10, 0, 0, 20)),
            IpAddr::V4(Ipv4Addr::new(172, 16, 0, 20)),
            IpAddr::V4(Ipv4Addr::new(169, 254, 1, 20)),
            IpAddr::V4(Ipv4Addr::new(100, 96, 1, 20)),
        ] {
            assert!(validate_discovered_peer_endpoint(address, "peer-node").is_ok());
        }

        for address in [
            IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            IpAddr::V4(Ipv4Addr::BROADCAST),
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V4(Ipv4Addr::new(224, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ] {
            assert!(validate_discovered_peer_endpoint(address, "peer-node").is_err());
        }
    }

    #[test]
    fn discovered_peer_endpoint_rejects_noncanonical_identity() {
        let address = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20));
        for identity in ["", " ", " peer", "peer ", &"x".repeat(257)] {
            assert!(validate_discovered_peer_endpoint(address, identity).is_err());
        }
    }
}
