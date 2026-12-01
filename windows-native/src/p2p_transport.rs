//! Windows-native responder/client for the shared APPNSV02 Noise replication RPC.
//!
//! The Noise joiner is the sole RPC initiator. The inviter serves one bounded
//! request at a time, matching the Android bridge's sequential TCP handle API.
//! Every request revalidates the signed-membership projection before touching
//! the P2P repository; inbound mutations are fenced again inside SQLite.

use crate::database::{
    AuthenticatedP2pInboundBatch, MembershipRegistryEntry, P2pInboundBatch, P2pRepairRange,
    PmsDatabase,
};
use crate::p2p::P2pEvent;
use appointment_pake_core::{NoiseRole, NoiseSessionBinding, NoiseTcpConnection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::net::TcpStream;
use std::sync::Mutex;

const MAX_RPC_BYTES: usize = 4 * 1024 * 1024;
const MAX_RPC_EVENTS: usize = 500;
const MAX_REPAIR_EVENTS: u64 = 500;
const MAX_RPC_REQUESTS: u64 = 4096;

#[derive(Clone)]
struct AuthenticatedPeer {
    local_node_id: String,
    peer_node_id: String,
    workspace_id: String,
    establishment_id: String,
    local_device_id: Vec<u8>,
    peer_device_id: Vec<u8>,
    local_public_key: [u8; 65],
    peer_public_key: [u8; 65],
    membership_frontier_digest: [u8; 32],
}

pub struct P2pNoiseReplicationConnection {
    connection: NoiseTcpConnection,
    peer: AuthenticatedPeer,
    next_request_id: u64,
    next_incoming_id: u64,
}

fn required_string(payload: &Value, key: &str, maximum: usize) -> Result<String, String> {
    let value = payload
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Missing or invalid P2P RPC field: {key}"))?;
    if value.trim().is_empty() || value.trim() != value || value.len() > maximum {
        return Err(format!("Invalid P2P RPC field: {key}"));
    }
    Ok(value.to_string())
}

fn required_u64(payload: &Value, key: &str, minimum: u64, maximum: u64) -> Result<u64, String> {
    let value = payload
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("Missing or invalid P2P RPC field: {key}"))?;
    if value < minimum || value > maximum {
        return Err(format!("P2P RPC field is outside its bound: {key}"));
    }
    Ok(value)
}

fn fingerprint(public_key: &[u8; 65]) -> [u8; 32] {
    Sha256::digest(public_key).into()
}

fn find_active_member<'a>(
    registry: &'a [MembershipRegistryEntry],
    device_id: &[u8],
) -> Result<&'a MembershipRegistryEntry, String> {
    let entry = registry
        .iter()
        .find(|entry| entry.device_id.as_slice() == device_id)
        .ok_or_else(|| {
            "Noise endpoint is absent from the trusted membership registry.".to_string()
        })?;
    if entry.revoked {
        return Err("Noise endpoint is revoked in the trusted membership registry.".into());
    }
    Ok(entry)
}

fn local_identity_from_binding(
    binding: &NoiseSessionBinding,
    role: NoiseRole,
) -> (&str, &str, &str, &str, &[u8; 32], &[u8; 32]) {
    match role {
        NoiseRole::Initiator => (
            &binding.initiator_node_id,
            &binding.responder_node_id,
            &binding.initiator_device_id,
            &binding.responder_device_id,
            &binding.initiator_public_key_fingerprint,
            &binding.responder_public_key_fingerprint,
        ),
        NoiseRole::Responder => (
            &binding.responder_node_id,
            &binding.initiator_node_id,
            &binding.responder_device_id,
            &binding.initiator_device_id,
            &binding.responder_public_key_fingerprint,
            &binding.initiator_public_key_fingerprint,
        ),
    }
}

impl P2pNoiseReplicationConnection {
    /// Bind the live Noise channel to the expected local node and current SQLite membership.
    pub fn new(
        connection: NoiseTcpConnection,
        database: &PmsDatabase,
        expected_local_node_id: &str,
    ) -> Result<Self, String> {
        let binding = connection.binding().clone();
        let role = connection.role();
        let (local_node, peer_node, local_device, peer_device, local_fingerprint, peer_fingerprint) =
            local_identity_from_binding(&binding, role);
        if expected_local_node_id.trim().is_empty()
            || expected_local_node_id != local_node
            || local_node == peer_node
            || local_device == peer_device
            || binding.protocol_version != 1
            || binding.membership_epoch == 0
        {
            return Err("Noise channel identities do not match the local P2P installation.".into());
        }
        let snapshot = database
            .get_membership_snapshot(&binding.workspace_id, &binding.establishment_id)?
            .ok_or_else(|| "P2P trusted membership anchor is missing.".to_string())?;
        if snapshot.frontier_digest != binding.membership_frontier_digest {
            return Err("Noise channel membership frontier is stale.".into());
        }
        let registry =
            database.list_membership_registry(&binding.workspace_id, &binding.establishment_id)?;
        let local_device_id = local_device.as_bytes().to_vec();
        let peer_device_id = peer_device.as_bytes().to_vec();
        let local_member = find_active_member(&registry, &local_device_id)?;
        let peer_member = find_active_member(&registry, &peer_device_id)?;
        if fingerprint(&local_member.public_key) != *local_fingerprint
            || fingerprint(&peer_member.public_key) != *peer_fingerprint
        {
            return Err("Noise channel public-key fingerprints differ from the trusted membership registry.".into());
        }
        let peer = AuthenticatedPeer {
            local_node_id: local_node.to_string(),
            peer_node_id: peer_node.to_string(),
            workspace_id: binding.workspace_id.clone(),
            establishment_id: binding.establishment_id.clone(),
            local_device_id,
            peer_device_id,
            local_public_key: local_member.public_key,
            peer_public_key: peer_member.public_key,
            membership_frontier_digest: binding.membership_frontier_digest,
        };
        Ok(Self {
            connection,
            peer,
            next_request_id: 1,
            next_incoming_id: 1,
        })
    }

    pub fn role(&self) -> NoiseRole {
        self.connection.role()
    }

    pub fn peer_node_id(&self) -> &str {
        &self.peer.peer_node_id
    }

    pub fn workspace_id(&self) -> &str {
        &self.peer.workspace_id
    }

    /// Issue one RPC request. Only the PAKE joiner / Noise initiator may call this.
    pub fn request(
        &mut self,
        database: &PmsDatabase,
        operation: &str,
        payload: Value,
    ) -> Result<Value, String> {
        self.validate_current_membership(database)?;
        if self.connection.role() != NoiseRole::Initiator {
            return Err(
                "Only the authenticated Noise initiator may issue P2P replication requests.".into(),
            );
        }
        if self.next_request_id > MAX_RPC_REQUESTS {
            return Err("P2P RPC per-session request limit reached.".into());
        }
        let id = format!("r{:x}", self.next_request_id);
        self.next_request_id += 1;
        let request = json!({
            "version": 1,
            "type": "request",
            "id": id,
            "operation": operation,
            "payload": payload,
        });
        let encoded = serde_json::to_vec(&request).map_err(|error| error.to_string())?;
        if encoded.is_empty() || encoded.len() > MAX_RPC_BYTES {
            return Err("P2P RPC request exceeds the 4 MiB message limit.".into());
        }
        self.connection.send_message(&encoded)?;
        let response_bytes = self.connection.receive_message()?;
        let response: Value = serde_json::from_slice(&response_bytes)
            .map_err(|_| "P2P RPC response is not valid JSON.".to_string())?;
        if response.get("version").and_then(Value::as_u64) != Some(1)
            || response.get("type").and_then(Value::as_str) != Some("response")
            || response.get("id").and_then(Value::as_str) != Some(id.as_str())
        {
            return Err("P2P RPC response version, type or request ID mismatch.".into());
        }
        if response.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err("Remote P2P replication request was rejected.".into());
        }
        response
            .get("payload")
            .cloned()
            .ok_or_else(|| "P2P RPC success response omitted its payload.".into())
    }

    /// Receive and handle exactly one RPC request. Only the Noise responder may call this.
    /// Call it from a dedicated worker thread; TCP receive is blocking and bounded by the
    /// Noise session idle timeout.
    pub fn serve_one(&mut self, database: &mut PmsDatabase) -> Result<(), String> {
        if self.connection.role() != NoiseRole::Responder {
            return Err(
                "Only the authenticated Noise responder may serve P2P RPC requests.".into(),
            );
        }
        let request_bytes = self.connection.receive_message()?;
        let request: Value = serde_json::from_slice(&request_bytes)
            .map_err(|_| "P2P RPC request is not valid JSON.".to_string())?;
        let id = required_string(&request, "id", 64)?;
        let expected_id = format!("r{:x}", self.next_incoming_id);
        if request.get("version").and_then(Value::as_u64) != Some(1)
            || request.get("type").and_then(Value::as_str) != Some("request")
            || id != expected_id
            || self.next_incoming_id > MAX_RPC_REQUESTS
        {
            return Err("P2P RPC request version, role or monotonic ID check failed.".into());
        }
        self.next_incoming_id += 1;
        let operation = request
            .get("operation")
            .and_then(Value::as_str)
            .ok_or_else(|| "P2P RPC operation is missing.".to_string())?;
        let payload = request.get("payload").cloned().unwrap_or(Value::Null);
        let response = match self.handle_request(database, operation, &payload) {
            Ok(payload) => json!({
                "version": 1, "type": "response", "id": id, "ok": true, "payload": payload,
            }),
            Err(_) => json!({
                "version": 1, "type": "response", "id": id, "ok": false,
                "errorCode": "request_rejected",
            }),
        };
        let encoded = serde_json::to_vec(&response).map_err(|error| error.to_string())?;
        if encoded.is_empty() || encoded.len() > MAX_RPC_BYTES {
            return Err("P2P RPC response exceeds the 4 MiB message limit.".into());
        }
        self.connection.send_message(&encoded)
    }

    /// Clone the socket for an out-of-band shutdown signal without exposing Noise keys.
    pub fn try_clone_stream_for_shutdown(&self) -> Result<TcpStream, String> {
        self.connection.try_clone_stream_for_shutdown()
    }

    /// Serve one request while acquiring the database lock only after network receive.
    ///
    /// This prevents an idle peer from holding the PMS SQLite mutex while waiting
    /// for its next request, so local business operations remain available.
    pub fn serve_one_shared(&mut self, database: &Mutex<PmsDatabase>) -> Result<(), String> {
        if self.connection.role() != NoiseRole::Responder {
            return Err(
                "Only the authenticated Noise responder may serve P2P RPC requests.".into(),
            );
        }
        let request_bytes = self.connection.receive_message()?;
        let request: Value = serde_json::from_slice(&request_bytes)
            .map_err(|_| "P2P RPC request is not valid JSON.".to_string())?;
        let id = required_string(&request, "id", 64)?;
        let expected_id = format!("r{:x}", self.next_incoming_id);
        if request.get("version").and_then(Value::as_u64) != Some(1)
            || request.get("type").and_then(Value::as_str) != Some("request")
            || id != expected_id
            || self.next_incoming_id > MAX_RPC_REQUESTS
        {
            return Err("P2P RPC request version, role or monotonic ID check failed.".into());
        }
        self.next_incoming_id += 1;
        let operation = request
            .get("operation")
            .and_then(Value::as_str)
            .ok_or_else(|| "P2P RPC operation is missing.".to_string())?;
        let payload = request.get("payload").cloned().unwrap_or(Value::Null);
        let response_result = {
            let mut database = database
                .lock()
                .map_err(|_| "P2P SQLite database lock is poisoned.".to_string())?;
            self.handle_request(&mut database, operation, &payload)
        };
        let response = match response_result {
            Ok(payload) => json!({
                "version": 1, "type": "response", "id": id, "ok": true, "payload": payload,
            }),
            Err(_) => json!({
                "version": 1, "type": "response", "id": id, "ok": false,
                "errorCode": "request_rejected",
            }),
        };
        let encoded = serde_json::to_vec(&response).map_err(|error| error.to_string())?;
        if encoded.is_empty() || encoded.len() > MAX_RPC_BYTES {
            return Err("P2P RPC response exceeds the 4 MiB message limit.".into());
        }
        self.connection.send_message(&encoded)
    }

    pub fn shutdown(self) -> Result<(), String> {
        self.connection.shutdown()
    }

    fn validate_current_membership(&self, database: &PmsDatabase) -> Result<(), String> {
        let snapshot = database
            .get_membership_snapshot(&self.peer.workspace_id, &self.peer.establishment_id)?
            .ok_or_else(|| "P2P trusted membership anchor was removed.".to_string())?;
        if snapshot.frontier_digest != self.peer.membership_frontier_digest {
            return Err("P2P membership frontier changed during the Noise session.".into());
        }
        let registry = database
            .list_membership_registry(&self.peer.workspace_id, &self.peer.establishment_id)?;
        let local = find_active_member(&registry, &self.peer.local_device_id)?;
        let remote = find_active_member(&registry, &self.peer.peer_device_id)?;
        if local.public_key != self.peer.local_public_key
            || remote.public_key != self.peer.peer_public_key
        {
            return Err("P2P membership signing key changed during the Noise session.".into());
        }
        Ok(())
    }

    fn handle_request(
        &self,
        database: &mut PmsDatabase,
        operation: &str,
        payload: &Value,
    ) -> Result<Value, String> {
        self.validate_current_membership(database)?;
        let workspace_id = required_string(payload, "workspaceId", 256)?;
        if workspace_id != self.peer.workspace_id {
            return Err("P2P RPC workspace differs from the authenticated session.".into());
        }
        match operation {
            "get_page" => {
                if required_string(payload, "peerId", 128)? != self.peer.local_node_id {
                    return Err("P2P page destination is not the local authenticated node.".into());
                }
                let _after_cursor = required_u64(payload, "afterCursor", 0, i64::MAX as u64)?;
                let limit = required_u64(payload, "limit", 1, 500)? as u32;
                let page = database.get_p2p_outbound_page(
                    &workspace_id,
                    &self.peer.peer_node_id,
                    &self.peer.local_node_id,
                    limit,
                )?;
                if page.events.iter().any(|event| {
                    event.workspace_id != workspace_id || event.node_id != self.peer.local_node_id
                }) {
                    return Err("Local P2P outbound page contains an invalid origin.".into());
                }
                Ok(json!({
                    "workspaceId": workspace_id,
                    "peerId": self.peer.local_node_id,
                    "expectedCursor": page.expected_cursor,
                    "nextCursor": page.next_cursor,
                    "events": page.events,
                    "hasMore": page.has_more,
                }))
            }
            "apply_page" => {
                if required_string(payload, "peerId", 128)? != self.peer.local_node_id {
                    return Err("P2P inbound page destination is not the local node.".into());
                }
                let expected = required_u64(payload, "expectedCursor", 0, i64::MAX as u64)? as i64;
                let next = required_u64(payload, "nextCursor", 0, i64::MAX as u64)? as i64;
                let events: Vec<P2pEvent> = serde_json::from_value(
                    payload
                        .get("events")
                        .cloned()
                        .ok_or("P2P page events are missing")?,
                )
                .map_err(|_| "P2P page event envelope is invalid.".to_string())?;
                validate_page_events(
                    &workspace_id,
                    &self.peer.peer_node_id,
                    expected,
                    next,
                    &events,
                )?;
                database.apply_authenticated_p2p_batch(AuthenticatedP2pInboundBatch {
                    batch: P2pInboundBatch {
                        workspace_id: &workspace_id,
                        peer_id: &self.peer.peer_node_id,
                        expected_cursor: expected,
                        next_cursor: next,
                        events: &events,
                    },
                    establishment_id: &self.peer.establishment_id,
                    local_device_id: &self.peer.local_device_id,
                    peer_device_id: &self.peer.peer_device_id,
                    local_public_key: &self.peer.local_public_key,
                    peer_public_key: &self.peer.peer_public_key,
                    membership_frontier_digest: &self.peer.membership_frontier_digest,
                })?;
                Ok(json!({
                    "workspaceId": workspace_id,
                    "peerId": self.peer.local_node_id,
                    "expectedCursor": expected,
                    "nextCursor": next,
                }))
            }
            "ack_page" => {
                if required_string(payload, "peerId", 128)? != self.peer.local_node_id {
                    return Err("P2P page ACK destination is not the local node.".into());
                }
                let expected = required_u64(payload, "expectedCursor", 0, i64::MAX as u64)? as i64;
                let next = required_u64(payload, "nextCursor", 0, i64::MAX as u64)? as i64;
                database.acknowledge_p2p_outbound_page(
                    &workspace_id,
                    &self.peer.peer_node_id,
                    expected,
                    next,
                )?;
                Ok(json!({ "accepted": true }))
            }
            "get_frontier" => {
                let node_id = required_string(payload, "nodeId", 128)?;
                if node_id != self.peer.local_node_id && node_id != self.peer.peer_node_id {
                    return Err(
                        "P2P frontier query is outside the authenticated peer scope.".into(),
                    );
                }
                let sequence =
                    database.get_p2p_contiguous_node_sequence(&workspace_id, &node_id)?;
                Ok(json!({ "sequence": sequence }))
            }
            "get_range" => {
                let node_id = required_string(payload, "nodeId", 128)?;
                if node_id != self.peer.local_node_id {
                    return Err("P2P repair read may only return locally authored events.".into());
                }
                let from = required_u64(payload, "fromSequence", 1, u64::MAX)?;
                let to = required_u64(payload, "toSequence", from, u64::MAX)?;
                let events =
                    database.get_p2p_events_by_node_range(&workspace_id, &node_id, from, to)?;
                validate_repair_events(&workspace_id, &node_id, from, to, &events)?;
                Ok(json!({ "events": events }))
            }
            "apply_repair" => {
                let node_id = required_string(payload, "nodeId", 128)?;
                if node_id != self.peer.peer_node_id {
                    return Err("P2P repair origin is not the authenticated remote node.".into());
                }
                let from = required_u64(payload, "fromSequence", 1, u64::MAX)?;
                let to = required_u64(payload, "toSequence", from, u64::MAX)?;
                let events: Vec<P2pEvent> = serde_json::from_value(
                    payload
                        .get("events")
                        .cloned()
                        .ok_or("P2P repair events are missing")?,
                )
                .map_err(|_| "P2P repair event envelope is invalid.".to_string())?;
                validate_repair_events(&workspace_id, &node_id, from, to, &events)?;
                let cursor =
                    database.get_p2p_peer_cursor(&workspace_id, &self.peer.peer_node_id)?;
                database.apply_authenticated_p2p_repair_range(
                    AuthenticatedP2pInboundBatch {
                        batch: P2pInboundBatch {
                            workspace_id: &workspace_id,
                            peer_id: &self.peer.peer_node_id,
                            expected_cursor: cursor,
                            next_cursor: cursor,
                            events: &events,
                        },
                        establishment_id: &self.peer.establishment_id,
                        local_device_id: &self.peer.local_device_id,
                        peer_device_id: &self.peer.peer_device_id,
                        local_public_key: &self.peer.local_public_key,
                        peer_public_key: &self.peer.peer_public_key,
                        membership_frontier_digest: &self.peer.membership_frontier_digest,
                    },
                    P2pRepairRange {
                        node_id: &node_id,
                        from_sequence: from,
                        to_sequence: to,
                    },
                )?;
                let event_ids = events
                    .iter()
                    .map(|event| event.event_id.clone())
                    .collect::<Vec<_>>();
                Ok(json!({
                    "workspaceId": workspace_id, "nodeId": node_id,
                    "fromSequence": from, "toSequence": to, "eventIds": event_ids,
                }))
            }
            "ack_repair" => {
                let node_id = required_string(payload, "nodeId", 128)?;
                if node_id != self.peer.local_node_id {
                    return Err("P2P repair ACK is outside the local origin scope.".into());
                }
                let from = required_u64(payload, "fromSequence", 1, u64::MAX)?;
                let to = required_u64(payload, "toSequence", from, u64::MAX)?;
                let event_ids: Vec<String> = serde_json::from_value(
                    payload
                        .get("eventIds")
                        .cloned()
                        .ok_or("P2P repair ACK IDs are missing")?,
                )
                .map_err(|_| "P2P repair ACK IDs are invalid.".to_string())?;
                let events =
                    database.get_p2p_events_by_node_range(&workspace_id, &node_id, from, to)?;
                validate_repair_events(&workspace_id, &node_id, from, to, &events)?;
                if event_ids.len() != events.len()
                    || events
                        .iter()
                        .zip(event_ids.iter())
                        .any(|(event, id)| &event.event_id != id)
                {
                    return Err("P2P repair ACK does not match the exact committed range.".into());
                }
                Ok(json!({ "accepted": true }))
            }
            _ => Err("Unsupported P2P replication RPC operation.".into()),
        }
    }
}

fn validate_page_events(
    workspace_id: &str,
    peer_node_id: &str,
    expected_cursor: i64,
    next_cursor: i64,
    events: &[P2pEvent],
) -> Result<(), String> {
    if expected_cursor < 0
        || next_cursor < expected_cursor
        || events.len() > MAX_RPC_EVENTS
        || (events.is_empty() && next_cursor != expected_cursor)
        || (!events.is_empty() && next_cursor == expected_cursor)
    {
        return Err("P2P page cursor or size is invalid.".into());
    }
    let mut bytes = 0usize;
    for event in events {
        event.validate().map_err(str::to_string)?;
        if event.workspace_id != workspace_id || event.node_id != peer_node_id {
            return Err("P2P page contains an event outside the authenticated scope.".into());
        }
        bytes = bytes
            .checked_add(
                serde_json::to_vec(event)
                    .map_err(|error| error.to_string())?
                    .len(),
            )
            .ok_or_else(|| "P2P page size overflow.".to_string())?;
        if bytes > MAX_RPC_BYTES {
            return Err("P2P page exceeds the 4 MiB byte limit.".into());
        }
    }
    Ok(())
}

fn validate_repair_events(
    workspace_id: &str,
    node_id: &str,
    from: u64,
    to: u64,
    events: &[P2pEvent],
) -> Result<(), String> {
    let count = to
        .checked_sub(from)
        .and_then(|n| n.checked_add(1))
        .ok_or_else(|| "P2P repair range is invalid.".to_string())?;
    if from == 0 || count > MAX_REPAIR_EVENTS || events.len() as u64 != count {
        return Err("P2P repair range count or bounds are invalid.".into());
    }
    let mut bytes = 0usize;
    for (index, event) in events.iter().enumerate() {
        event.validate().map_err(str::to_string)?;
        if event.workspace_id != workspace_id
            || event.node_id != node_id
            || event.sequence != from + index as u64
        {
            return Err("P2P repair events contain a scope mismatch or sequence gap.".into());
        }
        bytes = bytes
            .checked_add(
                serde_json::to_vec(event)
                    .map_err(|error| error.to_string())?
                    .len(),
            )
            .ok_or_else(|| "P2P repair byte count overflow.".to_string())?;
        if bytes > MAX_RPC_BYTES {
            return Err("P2P repair range exceeds the 4 MiB byte limit.".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_page_validation_rejects_cursor_skips_and_foreign_origins() {
        assert!(validate_page_events("w", "node-a", 0, 0, &[]).is_ok());
        assert!(validate_page_events("w", "node-a", 0, 2, &[]).is_err());
        assert!(
            validate_page_events("w", "node-a", 0, 0, &[sample_event("node-a", "w", 1)]).is_err()
        );
        assert!(
            validate_page_events("w", "node-a", 0, 1, &[sample_event("node-b", "w", 1)]).is_err()
        );
        assert!(
            validate_page_events("w", "node-a", 0, 1, &[sample_event("node-a", "other", 1)])
                .is_err()
        );
    }

    #[test]
    fn rpc_repair_validation_requires_exact_contiguous_origin_range() {
        let valid = vec![
            sample_event("node-a", "w", 2),
            sample_event("node-a", "w", 3),
        ];
        assert!(validate_repair_events("w", "node-a", 2, 3, &valid).is_ok());
        assert!(validate_repair_events("w", "node-a", 2, 4, &valid).is_err());
        assert!(validate_repair_events("w", "node-b", 2, 3, &valid).is_err());
        assert!(validate_repair_events("w", "node-a", 1, 2, &valid).is_err());
    }

    fn sample_event(node_id: &str, workspace_id: &str, sequence: u64) -> P2pEvent {
        use crate::p2p::P2pOperation;
        use std::collections::BTreeMap;
        let mut clock = BTreeMap::new();
        clock.insert(node_id.to_string(), sequence);
        P2pEvent {
            protocol_version: 1,
            event_id: format!("{node_id}:{sequence}"),
            node_id: node_id.to_string(),
            sequence,
            workspace_id: workspace_id.to_string(),
            entity: "booking".into(),
            entity_id: format!("booking-{sequence}"),
            operation: P2pOperation::Upsert,
            payload: Some(json!({"id": format!("booking-{sequence}")})),
            clock,
            created_at: "2026-12-01T10:00:00.000Z".into(),
        }
    }
}
