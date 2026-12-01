//! Lifecycle owner for an authenticated Windows P2P responder connection.
//!
//! The worker starts only after PAKE and Noise mutual key confirmation. It owns
//! the authenticated RPC adapter, but shares SQLite through a mutex and never
//! holds that lock while waiting for network input.

use crate::database::PmsDatabase;
use crate::p2p_transport::P2pNoiseReplicationConnection;
use appointment_pake_core::{NoiseHandshake, NoiseRole, NoiseTcpConnection, NoiseTcpListener};
use std::net::{IpAddr, Shutdown, TcpStream};
use std::time::Duration;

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

    let (stream, remote_addr) = listener.accept_stream(timeout)?;
    if remote_addr.ip() != expected_peer_ip {
        let _ = stream.shutdown(Shutdown::Both);
        return Err(
            "Incoming P2P connection does not match the selected discovered peer IP.".into(),
        );
    }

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

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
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
