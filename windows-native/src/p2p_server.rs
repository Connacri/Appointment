//! Lifecycle owner for an authenticated Windows P2P responder connection.
//!
//! The worker starts only after PAKE and Noise mutual key confirmation. It owns
//! the authenticated RPC adapter, but shares SQLite through a mutex and never
//! holds that lock while waiting for network input.

use crate::database::PmsDatabase;
use crate::p2p_transport::P2pNoiseReplicationConnection;
use appointment_pake_core::{NoiseRole, NoiseTcpConnection};
use std::net::{Shutdown, TcpStream};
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
            P2pNoiseReplicationConnection::new(
                connection,
                &database_guard,
                expected_local_node_id,
            )?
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
