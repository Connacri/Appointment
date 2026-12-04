//! Durable SQLite schema for establishment-scoped membership history.
//!
//! This migration creates append-only storage primitives only. It does not
//! authorize peers or expose a business-write path; callers must evaluate the
//! complete signed history before deriving registry state.

use rusqlite::Connection;

/// Trusted genesis source recorded independently from the replicated event log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MembershipAnchorSource {
    /// Created locally with the establishment.
    LocalCreation,
    /// Restored through an independently authenticated recovery procedure.
    AuthenticatedRecovery,
}

/// Outcome classification for one inbound membership event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MembershipApplyStatus {
    /// Event was durably appended and accepted by the evaluator.
    Accepted,
    /// Event is retained but awaits missing causal history.
    Pending,
    /// Event is retained as disputed evidence.
    Disputed,
    /// Event was rejected by deterministic validation.
    Rejected,
}

/// Summary returned by a future transactional membership batch adapter.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MembershipApplyReport {
    /// Number of newly appended immutable events.
    pub appended_events: u64,
    /// Number of events accepted by the evaluator.
    pub accepted_events: u64,
    /// Number of events retained as pending.
    pub pending_events: u64,
    /// Number of events retained as disputed.
    pub disputed_events: u64,
    /// Number of rejected events retained for audit.
    pub rejected_events: u64,
}

/// Untrusted batch metadata; payloads must be decoded and evaluated before apply.
#[derive(Debug, Clone, Copy)]
pub struct MembershipInboundBatch<'a> {
    /// Workspace scope.
    pub workspace_id: &'a str,
    /// Establishment scope.
    pub establishment_id: &'a str,
    /// Authenticated sending peer identity.
    pub peer_id: &'a str,
    /// Expected durable cursor.
    pub expected_cursor: i64,
    /// Cursor after this page is durably applied.
    pub next_cursor: i64,
    /// Canonical immutable membership envelopes.
    pub events: &'a [Vec<u8>],
}

/// Rebuildable materialized device-registry row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MembershipRegistryEntry {
    /// Stable device identity.
    pub device_id: Vec<u8>,
    /// Canonical uncompressed P-256 public key.
    pub public_key: [u8; 65],
    /// Protocol role encoded as 0=Viewer, 1=Operator, 2=Administrator.
    pub role: u8,
    /// Advertised protocol capabilities.
    pub capabilities: u64,
    /// True when the identity has been permanently revoked.
    pub revoked: bool,
    /// Event that admitted this identity.
    pub admission_event_id: [u8; 32],
    /// Revocation event, if revoked.
    pub revocation_event_id: Option<[u8; 32]>,
}

/// Persisted trust anchor and the evaluator frontier it currently represents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MembershipStoredSnapshot {
    /// Workspace identity.
    pub workspace_id: String,
    /// Establishment identity.
    pub establishment_id: String,
    /// Trusted owner device identity.
    pub owner_device_id: Vec<u8>,
    /// Trusted owner public key.
    pub owner_public_key: [u8; 65],
    /// Provenance of the independently trusted anchor.
    pub anchor_source: MembershipAnchorSource,
    /// Last evaluated frontier digest.
    pub frontier_digest: [u8; 32],
}

pub(super) fn migrate_v11(connection: &Connection) -> rusqlite::Result<()> {
    let applied: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version=11)",
        [],
        |row| row.get(0),
    )?;
    if applied {
        return Ok(());
    }

    connection.execute_batch(
        "BEGIN IMMEDIATE;
         CREATE TABLE membership_anchors (
           workspace_id TEXT NOT NULL,
           establishment_id TEXT NOT NULL,
           owner_device_id BLOB NOT NULL CHECK(length(owner_device_id) BETWEEN 1 AND 256),
           owner_public_key BLOB NOT NULL CHECK(length(owner_public_key)=65),
           anchor_source TEXT NOT NULL CHECK(anchor_source IN ('local_creation','authenticated_recovery')),
           created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           PRIMARY KEY(workspace_id, establishment_id)
         );
         CREATE TABLE membership_events (
           workspace_id TEXT NOT NULL,
           establishment_id TEXT NOT NULL,
           event_id BLOB NOT NULL CHECK(length(event_id)=32),
           actor_device_id BLOB NOT NULL CHECK(length(actor_device_id) BETWEEN 1 AND 256),
           actor_sequence INTEGER NOT NULL CHECK(actor_sequence > 0),
           event_kind INTEGER NOT NULL CHECK(event_kind BETWEEN 1 AND 7),
           canonical_envelope BLOB NOT NULL CHECK(length(canonical_envelope) BETWEEN 1 AND 32768),
           evaluation_status TEXT NOT NULL CHECK(evaluation_status IN ('accepted','pending','disputed','rejected')),
           received_from_peer TEXT,
           received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           PRIMARY KEY(workspace_id, establishment_id, event_id)
         );
         CREATE INDEX idx_membership_events_actor
           ON membership_events(workspace_id, establishment_id, actor_device_id, actor_sequence);
         CREATE TABLE membership_registry (
           workspace_id TEXT NOT NULL,
           establishment_id TEXT NOT NULL,
           device_id BLOB NOT NULL CHECK(length(device_id) BETWEEN 1 AND 256),
           public_key BLOB NOT NULL CHECK(length(public_key)=65),
           role INTEGER NOT NULL CHECK(role BETWEEN 0 AND 2),
           capabilities INTEGER NOT NULL CHECK(capabilities >= 0),
           status TEXT NOT NULL CHECK(status IN ('active','revoked')),
           admission_event_id BLOB NOT NULL CHECK(length(admission_event_id)=32),
           revocation_event_id BLOB CHECK(revocation_event_id IS NULL OR length(revocation_event_id)=32),
           PRIMARY KEY(workspace_id, establishment_id, device_id),
           UNIQUE(workspace_id, establishment_id, public_key)
         );
         CREATE TABLE membership_conflicts (
           workspace_id TEXT NOT NULL,
           establishment_id TEXT NOT NULL,
           conflict_id BLOB NOT NULL CHECK(length(conflict_id)=32),
           conflict_kind TEXT NOT NULL CHECK(conflict_kind IN ('actor_fork','administrator_fork','device_state')),
           conflicting_event_ids BLOB NOT NULL,
           common_ancestor_frontier BLOB NOT NULL,
           status TEXT NOT NULL CHECK(status IN ('open','resolved')),
           resolution_event_id BLOB CHECK(resolution_event_id IS NULL OR length(resolution_event_id)=32),
           PRIMARY KEY(workspace_id, establishment_id, conflict_id)
         );
         CREATE TABLE membership_peer_cursors (
           workspace_id TEXT NOT NULL,
           establishment_id TEXT NOT NULL,
           peer_id TEXT NOT NULL,
           cursor INTEGER NOT NULL CHECK(cursor >= 0),
           updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           PRIMARY KEY(workspace_id, establishment_id, peer_id)
         );
         CREATE TABLE membership_evaluation_state (
           workspace_id TEXT NOT NULL,
           establishment_id TEXT NOT NULL,
           frontier_digest BLOB NOT NULL CHECK(length(frontier_digest)=32),
           recovery_public_key BLOB CHECK(recovery_public_key IS NULL OR length(recovery_public_key)=65),
           evaluated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           PRIMARY KEY(workspace_id, establishment_id)
         );
         INSERT OR IGNORE INTO schema_migrations(version) VALUES (11);
         COMMIT;",
    )?;
    Ok(())
}

/// Additive migration for retaining same-ID/different-envelope equivocation evidence.
pub(super) fn migrate_v12(connection: &Connection) -> rusqlite::Result<()> {
    let applied: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version=12)",
        [],
        |row| row.get(0),
    )?;
    if applied {
        return Ok(());
    }

    connection.execute_batch(
        "BEGIN IMMEDIATE;
         CREATE TABLE membership_event_equivocations (
           workspace_id TEXT NOT NULL,
           establishment_id TEXT NOT NULL,
           event_id BLOB NOT NULL CHECK(length(event_id)=32),
           observed_envelope BLOB NOT NULL CHECK(length(observed_envelope) BETWEEN 1 AND 32768),
           received_from_peer TEXT,
           received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           PRIMARY KEY(workspace_id, establishment_id, event_id, observed_envelope)
         );
         CREATE INDEX idx_membership_equivocations_event
           ON membership_event_equivocations(workspace_id, establishment_id, event_id);
         INSERT OR IGNORE INTO schema_migrations(version) VALUES (12);
         COMMIT;",
    )?;
    Ok(())
}

use blake2::{Blake2s256, Digest};
use rusqlite::{params, OptionalExtension, Transaction};
use std::collections::{BTreeMap, BTreeSet};

use super::PmsDatabase;
use appointment_pake_core::{
    evaluate_membership_history, MembershipDeviceStatus, MembershipEvaluation,
    MembershipEvaluationError, MembershipEvent, MembershipEventKind, MembershipFrontierEntry,
    MembershipRole, TrustedGenesisAnchor, MAX_MEMBERSHIP_EVENT_LENGTH,
};

const MAX_MEMBERSHIP_PAGE_EVENTS: usize = 500;
const MAX_MEMBERSHIP_PAGE_BYTES: usize = 4 * 1024 * 1024;
const ZERO_DIGEST: [u8; 32] = [0; 32];

fn source_name(source: MembershipAnchorSource) -> &'static str {
    match source {
        MembershipAnchorSource::LocalCreation => "local_creation",
        MembershipAnchorSource::AuthenticatedRecovery => "authenticated_recovery",
    }
}

fn source_from_db(value: &str) -> Result<MembershipAnchorSource, String> {
    match value {
        "local_creation" => Ok(MembershipAnchorSource::LocalCreation),
        "authenticated_recovery" => Ok(MembershipAnchorSource::AuthenticatedRecovery),
        _ => Err("Unknown persisted membership-anchor provenance.".into()),
    }
}

fn check_scope(tx: &Transaction<'_>, workspace: &str, establishment: &str) -> Result<(), String> {
    if workspace.trim().is_empty()
        || establishment.trim().is_empty()
        || workspace.len() > 256
        || establishment.len() > 256
    {
        return Err("Membership scope is empty or exceeds its bound.".into());
    }
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id=?1)",
            params![workspace],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !exists {
        return Err("Membership workspace does not exist.".into());
    }
    Ok(())
}

fn frontier_bytes(frontier: &[MembershipFrontierEntry]) -> Result<Vec<u8>, String> {
    let count = u16::try_from(frontier.len()).map_err(|_| "Membership frontier too large.")?;
    let mut out = Vec::new();
    out.extend_from_slice(&count.to_be_bytes());
    for entry in frontier {
        let len = u16::try_from(entry.device_id.len()).map_err(|_| "Device ID too long.")?;
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(&entry.device_id);
        out.extend_from_slice(&entry.sequence.to_be_bytes());
    }
    Ok(out)
}

fn conflict_key(kind: &str, ids: &[[u8; 32]]) -> [u8; 32] {
    let mut h = Blake2s256::new();
    h.update(b"APPOINTMENT-MEMBERSHIP-CONFLICT-V1");
    h.update(kind.as_bytes());
    for id in ids {
        h.update(id);
    }
    h.finalize().into()
}

fn store_conflict(
    tx: &Transaction<'_>,
    workspace: &str,
    establishment: &str,
    kind: &str,
    ids: &[[u8; 32]],
    frontier: &[MembershipFrontierEntry],
) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut ids = ids.to_vec();
    ids.sort_unstable();
    ids.dedup();
    let mut encoded_ids = Vec::with_capacity(2 + ids.len() * 32);
    encoded_ids.extend_from_slice(&(ids.len() as u16).to_be_bytes());
    for id in &ids {
        encoded_ids.extend_from_slice(id);
    }
    let key = conflict_key(kind, &ids);
    tx.execute(
        "INSERT INTO membership_conflicts(
           workspace_id,establishment_id,conflict_id,conflict_kind,
           conflicting_event_ids,common_ancestor_frontier,status
         ) VALUES (?1,?2,?3,?4,?5,?6,'open')
         ON CONFLICT(workspace_id,establishment_id,conflict_id) DO UPDATE SET
           conflicting_event_ids=excluded.conflicting_event_ids,
           common_ancestor_frontier=excluded.common_ancestor_frontier,status='open'",
        params![
            workspace,
            establishment,
            key.as_slice(),
            kind,
            encoded_ids,
            frontier_bytes(frontier)?
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn fail_closed(
    tx: &Transaction<'_>,
    workspace: &str,
    establishment: &str,
    ids: &BTreeSet<[u8; 32]>,
) -> Result<(), String> {
    tx.execute(
        "UPDATE membership_events SET evaluation_status='pending'
         WHERE workspace_id=?1 AND establishment_id=?2",
        params![workspace, establishment],
    )
    .map_err(|e| e.to_string())?;
    for id in ids {
        tx.execute(
            "UPDATE membership_events SET evaluation_status='disputed'
             WHERE workspace_id=?1 AND establishment_id=?2 AND event_id=?3",
            params![workspace, establishment, id.as_slice()],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.execute(
        "DELETE FROM membership_registry WHERE workspace_id=?1 AND establishment_id=?2",
        params![workspace, establishment],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO membership_evaluation_state(
           workspace_id,establishment_id,frontier_digest,recovery_public_key
         ) VALUES (?1,?2,?3,NULL)
         ON CONFLICT(workspace_id,establishment_id) DO UPDATE SET
           frontier_digest=excluded.frontier_digest,recovery_public_key=NULL,
           evaluated_at=CURRENT_TIMESTAMP",
        params![workspace, establishment, ZERO_DIGEST.as_slice()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn persist_projection(
    tx: &Transaction<'_>,
    workspace: &str,
    establishment: &str,
    events: &[MembershipEvent],
    result: &MembershipEvaluation,
) -> Result<MembershipApplyReport, String> {
    let accepted: BTreeSet<_> = result.accepted_event_ids.iter().copied().collect();
    let pending: BTreeSet<_> = result.pending_events.iter().map(|x| x.event_id).collect();
    let disputed: BTreeSet<_> = result.disputed_events.iter().map(|x| x.event_id).collect();
    let rejected: BTreeSet<_> = result.rejected_events.iter().map(|x| x.event_id).collect();

    tx.execute(
        "DELETE FROM membership_registry WHERE workspace_id=?1 AND establishment_id=?2",
        params![workspace, establishment],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM membership_conflicts WHERE workspace_id=?1 AND establishment_id=?2",
        params![workspace, establishment],
    )
    .map_err(|e| e.to_string())?;

    for event in events {
        let id = *event.event_id();
        let status = if accepted.contains(&id) {
            "accepted"
        } else if pending.contains(&id) {
            "pending"
        } else if disputed.contains(&id) {
            "disputed"
        } else if rejected.contains(&id) {
            "rejected"
        } else {
            return Err("Evaluator omitted an event classification.".into());
        };
        tx.execute(
            "UPDATE membership_events SET evaluation_status=?4
             WHERE workspace_id=?1 AND establishment_id=?2 AND event_id=?3",
            params![workspace, establishment, id.as_slice(), status],
        )
        .map_err(|e| e.to_string())?;
    }

    for device in &result.registry {
        let status = match device.status {
            MembershipDeviceStatus::Active => "active",
            MembershipDeviceStatus::Revoked => "revoked",
        };
        tx.execute(
            "INSERT INTO membership_registry(
               workspace_id,establishment_id,device_id,public_key,role,capabilities,status,
               admission_event_id,revocation_event_id
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                workspace,
                establishment,
                device.device_id,
                device.public_key.as_slice(),
                device.role as u8,
                i64::try_from(device.capabilities)
                    .map_err(|_| "Capability value exceeds SQLite range.")?,
                status,
                device.admission_event_id.as_slice(),
                device.revocation_event_id.map(|id| id.to_vec())
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    for fork in &result.actor_chain_forks {
        store_conflict(
            tx,
            workspace,
            establishment,
            "actor_fork",
            &fork.conflicting_event_ids,
            &[],
        )?;
    }
    for fork in &result.administrator_forks {
        store_conflict(
            tx,
            workspace,
            establishment,
            "administrator_fork",
            &fork.conflicting_event_ids,
            &fork.common_ancestor_frontier,
        )?;
    }
    for conflict in &result.disputed_events {
        store_conflict(
            tx,
            workspace,
            establishment,
            "device_state",
            &conflict.conflicting_event_ids,
            &[],
        )?;
    }
    tx.execute(
        "INSERT INTO membership_evaluation_state(
           workspace_id,establishment_id,frontier_digest,recovery_public_key
         ) VALUES (?1,?2,?3,?4)
         ON CONFLICT(workspace_id,establishment_id) DO UPDATE SET
           frontier_digest=excluded.frontier_digest,
           recovery_public_key=excluded.recovery_public_key,evaluated_at=CURRENT_TIMESTAMP",
        params![
            workspace,
            establishment,
            result.frontier_digest.as_slice(),
            result.recovery_public_key.map(|key| key.to_vec())
        ],
    )
    .map_err(|e| e.to_string())?;

    Ok(MembershipApplyReport {
        appended_events: 0,
        accepted_events: accepted.len() as u64,
        pending_events: pending.len() as u64,
        disputed_events: disputed.len() as u64,
        rejected_events: rejected.len() as u64,
    })
}

impl PmsDatabase {
    /// Store a trust anchor provisioned locally or by authenticated recovery.
    /// An existing anchor cannot be replaced by an ordinary peer or silent retry.
    pub fn store_membership_anchor(
        &mut self,
        workspace: &str,
        establishment: &str,
        anchor: &TrustedGenesisAnchor,
        source: MembershipAnchorSource,
    ) -> Result<(), String> {
        if anchor.workspace_id() != workspace.as_bytes()
            || anchor.establishment_id() != establishment.as_bytes()
        {
            return Err("Trusted membership anchor scope mismatch.".into());
        }
        let tx = self.connection.transaction().map_err(|e| e.to_string())?;
        check_scope(&tx, workspace, establishment)?;
        let old: Option<(Vec<u8>, Vec<u8>, String)> = tx
            .query_row(
                "SELECT owner_device_id,owner_public_key,anchor_source FROM membership_anchors
             WHERE workspace_id=?1 AND establishment_id=?2",
                params![workspace, establishment],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((device, key, old_source)) = old {
            if device != anchor.owner_device_id() || key.as_slice() != anchor.owner_public_key() {
                return Err("Trusted genesis anchor already exists; explicit authenticated recovery required.".into());
            }
            let _ = source_from_db(&old_source)?;
        } else {
            tx.execute(
                "INSERT INTO membership_anchors(
                   workspace_id,establishment_id,owner_device_id,owner_public_key,anchor_source
                 ) VALUES (?1,?2,?3,?4,?5)",
                params![
                    workspace,
                    establishment,
                    anchor.owner_device_id(),
                    anchor.owner_public_key().as_slice(),
                    source_name(source)
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    /// Atomically create the external trust anchor and the first accepted owner Genesis event.
    ///
    /// This is the only ordinary local-creation bootstrap path. It refuses any pre-existing
    /// membership data and commits anchor, immutable event, derived registry and evaluator
    /// frontier in one SQLite transaction. Recovery must use a separate authenticated flow.
    pub fn provision_trusted_membership_genesis(
        &mut self,
        workspace: &str,
        establishment: &str,
        owner_device_id: &[u8],
        owner_public_key: &[u8; 65],
        canonical_envelope: &[u8],
    ) -> Result<MembershipApplyReport, String> {
        if owner_device_id.is_empty()
            || owner_device_id.len() > 256
            || canonical_envelope.is_empty()
            || canonical_envelope.len() > MAX_MEMBERSHIP_EVENT_LENGTH
        {
            return Err("Invalid owner identity or Genesis envelope size.".into());
        }

        let event = MembershipEvent::decode(canonical_envelope)
            .map_err(|error| format!("Invalid Genesis membership envelope: {error:?}"))?;
        if event
            .encode()
            .map_err(|error| format!("{error:?}"))?
            .as_slice()
            != canonical_envelope
        {
            return Err("Genesis membership envelope is not canonical.".into());
        }
        let draft = event.draft();
        if draft.kind != MembershipEventKind::Genesis
            || draft.workspace_id != workspace.as_bytes()
            || draft.establishment_id != establishment.as_bytes()
            || draft.actor_device_id != owner_device_id
            || draft.actor_sequence != 1
            || draft.previous_actor_event_id.is_some()
            || !draft.causal_frontier.is_empty()
            || draft.target_device_id != owner_device_id
            || draft.target_public_key.as_ref() != Some(owner_public_key)
            || draft.role != Some(MembershipRole::Administrator)
            || draft.recovery_public_key.is_none()
        {
            return Err(
                "Genesis must define the first owner administrator for this exact scope.".into(),
            );
        }

        let anchor = TrustedGenesisAnchor::new(
            workspace.as_bytes().to_vec(),
            establishment.as_bytes().to_vec(),
            owner_device_id.to_vec(),
            *owner_public_key,
        )
        .map_err(|error| format!("Invalid trusted Genesis anchor: {error:?}"))?;
        let evaluation = evaluate_membership_history(std::slice::from_ref(&event), &anchor)
            .map_err(|error| format!("Genesis historical evaluation failed: {error:?}"))?;
        if evaluation.accepted_event_ids.len() != 1
            || evaluation.accepted_event_ids.first() != Some(event.event_id())
            || !evaluation.pending_events.is_empty()
            || !evaluation.disputed_events.is_empty()
            || !evaluation.rejected_events.is_empty()
            || evaluation.registry.len() != 1
            || evaluation.registry[0].device_id != owner_device_id
            || evaluation.registry[0].public_key != *owner_public_key
            || evaluation.registry[0].status != MembershipDeviceStatus::Active
        {
            return Err("Rust evaluator did not accept exactly one active owner Genesis.".into());
        }

        let tx = self
            .connection
            .transaction()
            .map_err(|error| error.to_string())?;
        check_scope(&tx, workspace, establishment)?;

        let existing: i64 = tx.query_row(
            "SELECT
               (SELECT COUNT(*) FROM membership_anchors WHERE workspace_id=?1 AND establishment_id=?2)
             + (SELECT COUNT(*) FROM membership_events WHERE workspace_id=?1 AND establishment_id=?2)
             + (SELECT COUNT(*) FROM membership_event_equivocations WHERE workspace_id=?1 AND establishment_id=?2)
             + (SELECT COUNT(*) FROM membership_registry WHERE workspace_id=?1 AND establishment_id=?2)
             + (SELECT COUNT(*) FROM membership_conflicts WHERE workspace_id=?1 AND establishment_id=?2)
             + (SELECT COUNT(*) FROM membership_evaluation_state WHERE workspace_id=?1 AND establishment_id=?2)
             + (SELECT COUNT(*) FROM membership_peer_cursors WHERE workspace_id=?1 AND establishment_id=?2)",
            params![workspace, establishment],
            |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        if existing != 0 {
            return Err("Membership scope is already initialized or contains orphaned data; authenticated recovery is required.".into());
        }

        tx.execute(
            "INSERT INTO membership_anchors(
               workspace_id,establishment_id,owner_device_id,owner_public_key,anchor_source
             ) VALUES (?1,?2,?3,?4,'local_creation')",
            params![
                workspace,
                establishment,
                owner_device_id,
                owner_public_key.as_slice()
            ],
        )
        .map_err(|error| error.to_string())?;

        let sequence = i64::try_from(draft.actor_sequence)
            .map_err(|_| "Genesis actor sequence exceeds SQLite range.")?;
        tx.execute(
            "INSERT INTO membership_events(
               workspace_id,establishment_id,event_id,actor_device_id,actor_sequence,
               event_kind,canonical_envelope,evaluation_status
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,'pending')",
            params![
                workspace,
                establishment,
                event.event_id().as_slice(),
                owner_device_id,
                sequence,
                draft.kind as u8,
                canonical_envelope
            ],
        )
        .map_err(|error| error.to_string())?;

        let mut report = persist_projection(
            &tx,
            workspace,
            establishment,
            std::slice::from_ref(&event),
            &evaluation,
        )?;
        if report.accepted_events != 1
            || report.pending_events != 0
            || report.disputed_events != 0
            || report.rejected_events != 0
        {
            return Err("Genesis projection did not produce exactly one accepted event.".into());
        }
        report.appended_events = 1;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(report)
    }

    /// Atomically append and evaluate one authenticated peer page, then advance its cursor.
    /// The caller must authenticate the transport peer before invoking this repository API.
    pub fn apply_membership_inbound_batch(
        &mut self,
        batch: MembershipInboundBatch<'_>,
    ) -> Result<MembershipApplyReport, String> {
        let MembershipInboundBatch {
            workspace_id,
            establishment_id,
            peer_id,
            expected_cursor,
            next_cursor,
            events: wires,
        } = batch;
        if peer_id.trim().is_empty()
            || peer_id.len() > 256
            || expected_cursor < 0
            || next_cursor < expected_cursor
            || (wires.is_empty() && next_cursor != expected_cursor)
            || (!wires.is_empty() && next_cursor == expected_cursor)
            || wires.len() > MAX_MEMBERSHIP_PAGE_EVENTS
        {
            return Err("Invalid membership page metadata.".into());
        }
        let bytes = wires
            .iter()
            .try_fold(0usize, |sum, wire| {
                if wire.is_empty() || wire.len() > MAX_MEMBERSHIP_EVENT_LENGTH {
                    None
                } else {
                    sum.checked_add(wire.len())
                }
            })
            .ok_or_else(|| "Invalid or oversized membership envelope.".to_string())?;
        if bytes > MAX_MEMBERSHIP_PAGE_BYTES {
            return Err("Membership page exceeds 4 MiB.".into());
        }

        let tx = self.connection.transaction().map_err(|e| e.to_string())?;
        check_scope(&tx, workspace_id, establishment_id)?;
        let anchor_row: Option<(Vec<u8>, Vec<u8>)> = tx
            .query_row(
                "SELECT owner_device_id,owner_public_key FROM membership_anchors
             WHERE workspace_id=?1 AND establishment_id=?2",
                params![workspace_id, establishment_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let (owner_id, owner_key) = anchor_row
            .ok_or_else(|| "No independently provisioned membership anchor.".to_string())?;
        let owner_key: [u8; 65] = owner_key
            .try_into()
            .map_err(|_| "Persisted membership anchor key is corrupt.".to_string())?;
        let anchor = TrustedGenesisAnchor::new(
            workspace_id.as_bytes().to_vec(),
            establishment_id.as_bytes().to_vec(),
            owner_id,
            owner_key,
        )
        .map_err(|e| format!("Persisted membership anchor is invalid: {e:?}"))?;

        let cursor: Option<i64> = tx
            .query_row(
                "SELECT cursor FROM membership_peer_cursors
             WHERE workspace_id=?1 AND establishment_id=?2 AND peer_id=?3",
                params![workspace_id, establishment_id, peer_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let cursor = cursor.unwrap_or(0);
        if cursor != expected_cursor {
            return Err(format!(
                "Peer cursor mismatch: expected {expected_cursor}, stored {cursor}."
            ));
        }

        let mut events = Vec::<MembershipEvent>::new();
        let mut envelopes = BTreeMap::<[u8; 32], Vec<u8>>::new();
        {
            let mut q = tx
                .prepare(
                    "SELECT event_id,canonical_envelope FROM membership_events
                 WHERE workspace_id=?1 AND establishment_id=?2",
                )
                .map_err(|e| e.to_string())?;
            let rows = q
                .query_map(params![workspace_id, establishment_id], |r| {
                    Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (raw_id, wire) = row.map_err(|e| e.to_string())?;
                let id: [u8; 32] = raw_id
                    .try_into()
                    .map_err(|_| "Persisted membership event ID is corrupt.".to_string())?;
                let event = MembershipEvent::decode(&wire)
                    .map_err(|e| format!("Persisted membership envelope is corrupt: {e:?}"))?;
                if event.event_id() != &id
                    || event.draft().workspace_id != anchor.workspace_id()
                    || event.draft().establishment_id != anchor.establishment_id()
                {
                    return Err("Persisted membership event scope or ID mismatch.".into());
                }
                envelopes.insert(id, wire);
                events.push(event);
            }
        }

        let mut appended = 0u64;
        let mut equivocations = BTreeSet::<[u8; 32]>::new();
        for wire in wires {
            let event = MembershipEvent::decode(wire)
                .map_err(|e| format!("Invalid membership envelope: {e:?}"))?;
            if event.encode().map_err(|e| format!("{e:?}"))?.as_slice() != wire.as_slice() {
                return Err("Membership envelope is not canonical.".into());
            }
            let draft = event.draft();
            if draft.workspace_id != anchor.workspace_id()
                || draft.establishment_id != anchor.establishment_id()
            {
                return Err("Membership event scope mismatch.".into());
            }
            let id = *event.event_id();
            let envelope = event
                .canonical_envelope_bytes()
                .map_err(|e| format!("{e:?}"))?;
            if let Some(previous) = envelopes.get(&id) {
                if previous != &envelope {
                    tx.execute(
                        "INSERT OR IGNORE INTO membership_event_equivocations(
                           workspace_id,establishment_id,event_id,observed_envelope,received_from_peer
                         ) VALUES (?1,?2,?3,?4,?5)",
                        params![workspace_id, establishment_id, id.as_slice(), envelope, peer_id],
                    ).map_err(|e| e.to_string())?;
                    equivocations.insert(id);
                }
                continue;
            }
            let sequence = i64::try_from(draft.actor_sequence)
                .map_err(|_| "Membership actor sequence exceeds SQLite range.".to_string())?;
            tx.execute(
                "INSERT INTO membership_events(
                   workspace_id,establishment_id,event_id,actor_device_id,actor_sequence,
                   event_kind,canonical_envelope,evaluation_status,received_from_peer
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,'pending',?8)",
                params![
                    workspace_id,
                    establishment_id,
                    id.as_slice(),
                    draft.actor_device_id,
                    sequence,
                    draft.kind as u8,
                    envelope,
                    peer_id
                ],
            )
            .map_err(|e| e.to_string())?;
            envelopes.insert(
                id,
                event
                    .canonical_envelope_bytes()
                    .map_err(|e| format!("{e:?}"))?,
            );
            events.push(event);
            appended += 1;
        }

        let mut q = tx
            .prepare(
                "SELECT DISTINCT event_id FROM membership_event_equivocations
             WHERE workspace_id=?1 AND establishment_id=?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = q
            .query_map(params![workspace_id, establishment_id], |r| {
                r.get::<_, Vec<u8>>(0)
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let id: [u8; 32] = row
                .map_err(|e| e.to_string())?
                .try_into()
                .map_err(|_| "Persisted equivocation ID is corrupt.".to_string())?;
            equivocations.insert(id);
        }
        drop(q);

        if !equivocations.is_empty() {
            fail_closed(&tx, workspace_id, establishment_id, &equivocations)?;
            tx.execute(
                "INSERT INTO membership_peer_cursors(workspace_id,establishment_id,peer_id,cursor)
                 VALUES (?1,?2,?3,?4)
                 ON CONFLICT(workspace_id,establishment_id,peer_id) DO UPDATE SET
                   cursor=excluded.cursor,updated_at=CURRENT_TIMESTAMP",
                params![workspace_id, establishment_id, peer_id, next_cursor],
            )
            .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(MembershipApplyReport {
                appended_events: appended,
                accepted_events: 0,
                pending_events: 0,
                disputed_events: equivocations.len() as u64,
                rejected_events: 0,
            });
        }

        let evaluated = match evaluate_membership_history(&events, &anchor) {
            Ok(result) => Some(result),
            Err(MembershipEvaluationError::MissingGenesis) => None,
            Err(error) => return Err(format!("Membership evaluation failed closed: {error:?}")),
        };
        let mut report = if let Some(result) = evaluated.as_ref() {
            persist_projection(&tx, workspace_id, establishment_id, &events, result)?
        } else {
            tx.execute(
                "UPDATE membership_events SET evaluation_status='pending'
                 WHERE workspace_id=?1 AND establishment_id=?2",
                params![workspace_id, establishment_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "DELETE FROM membership_registry WHERE workspace_id=?1 AND establishment_id=?2",
                params![workspace_id, establishment_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO membership_evaluation_state(
                   workspace_id,establishment_id,frontier_digest,recovery_public_key
                 ) VALUES (?1,?2,?3,NULL)
                 ON CONFLICT(workspace_id,establishment_id) DO UPDATE SET
                   frontier_digest=excluded.frontier_digest,recovery_public_key=NULL,
                   evaluated_at=CURRENT_TIMESTAMP",
                params![workspace_id, establishment_id, ZERO_DIGEST.as_slice()],
            )
            .map_err(|e| e.to_string())?;
            MembershipApplyReport {
                appended_events: 0,
                accepted_events: 0,
                pending_events: events.len() as u64,
                disputed_events: 0,
                rejected_events: 0,
            }
        };
        report.appended_events = appended;
        tx.execute(
            "INSERT INTO membership_peer_cursors(workspace_id,establishment_id,peer_id,cursor)
             VALUES (?1,?2,?3,?4)
             ON CONFLICT(workspace_id,establishment_id,peer_id) DO UPDATE SET
               cursor=excluded.cursor,updated_at=CURRENT_TIMESTAMP",
            params![workspace_id, establishment_id, peer_id, next_cursor],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(report)
    }

    /// Append one locally signed membership event without advancing a peer cursor.
    ///
    /// The platform signer must keep private keys outside this repository and pass
    /// only a canonical signed envelope. Local events must be accepted by the
    /// historical evaluator or the transaction is rolled back. Exact replays are
    /// idempotent only for already accepted events. A same-ID/different-envelope
    /// delivery preserves equivocation evidence and freezes membership.
    pub fn append_local_membership_event(
        &mut self,
        workspace: &str,
        establishment: &str,
        local_device_id: &[u8],
        wire: &[u8],
    ) -> Result<MembershipApplyReport, String> {
        if local_device_id.is_empty()
            || local_device_id.len() > 256
            || wire.is_empty()
            || wire.len() > MAX_MEMBERSHIP_EVENT_LENGTH
        {
            return Err("Invalid local membership event identity or envelope size.".into());
        }

        let event = MembershipEvent::decode(wire)
            .map_err(|error| format!("Invalid local membership envelope: {error:?}"))?;
        if event
            .encode()
            .map_err(|error| format!("{error:?}"))?
            .as_slice()
            != wire
        {
            return Err("Local membership envelope is not canonical.".into());
        }
        let draft = event.draft();
        if draft.actor_device_id != local_device_id {
            return Err("Local membership event actor does not match this device.".into());
        }
        if draft.workspace_id != workspace.as_bytes()
            || draft.establishment_id != establishment.as_bytes()
        {
            return Err("Local membership event scope mismatch.".into());
        }

        let tx = self
            .connection
            .transaction()
            .map_err(|error| error.to_string())?;
        check_scope(&tx, workspace, establishment)?;
        let anchor_row: Option<(Vec<u8>, Vec<u8>)> = tx
            .query_row(
                "SELECT owner_device_id,owner_public_key FROM membership_anchors
                 WHERE workspace_id=?1 AND establishment_id=?2",
                params![workspace, establishment],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let (owner_id, owner_key) = anchor_row
            .ok_or_else(|| "No independently provisioned membership anchor.".to_string())?;
        let owner_key: [u8; 65] = owner_key
            .try_into()
            .map_err(|_| "Persisted membership anchor key is corrupt.".to_string())?;
        let anchor = TrustedGenesisAnchor::new(
            workspace.as_bytes().to_vec(),
            establishment.as_bytes().to_vec(),
            owner_id,
            owner_key,
        )
        .map_err(|error| format!("Persisted membership anchor is invalid: {error:?}"))?;

        let mut events = Vec::<MembershipEvent>::new();
        let mut envelopes = BTreeMap::<[u8; 32], (Vec<u8>, String)>::new();
        {
            let mut query = tx
                .prepare(
                    "SELECT event_id,canonical_envelope,evaluation_status FROM membership_events
                     WHERE workspace_id=?1 AND establishment_id=?2",
                )
                .map_err(|error| error.to_string())?;
            let rows = query
                .query_map(params![workspace, establishment], |row| {
                    Ok((
                        row.get::<_, Vec<u8>>(0)?,
                        row.get::<_, Vec<u8>>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|error| error.to_string())?;
            for row in rows {
                let (raw_id, existing_wire, stored_status) =
                    row.map_err(|error| error.to_string())?;
                if !matches!(
                    stored_status.as_str(),
                    "accepted" | "pending" | "disputed" | "rejected"
                ) {
                    return Err("Persisted membership event status is corrupt.".into());
                }
                let id: [u8; 32] = raw_id
                    .try_into()
                    .map_err(|_| "Persisted membership event ID is corrupt.".to_string())?;
                let existing = MembershipEvent::decode(&existing_wire).map_err(|error| {
                    format!("Persisted membership envelope is corrupt: {error:?}")
                })?;
                if existing.event_id() != &id
                    || existing.draft().workspace_id != anchor.workspace_id()
                    || existing.draft().establishment_id != anchor.establishment_id()
                {
                    return Err("Persisted membership event scope or ID mismatch.".into());
                }
                envelopes.insert(id, (existing_wire, stored_status));
                events.push(existing);
            }
        }

        let id = *event.event_id();
        let envelope = event
            .canonical_envelope_bytes()
            .map_err(|error| format!("{error:?}"))?;
        if let Some((previous, stored_status)) = envelopes.get(&id) {
            if previous == &envelope {
                if stored_status != "accepted" {
                    return Err(format!(
                        "Existing local membership event is not accepted by historical authorization; stored status is {stored_status}."
                    ));
                }
                return Ok(MembershipApplyReport::default());
            }
            tx.execute(
                "INSERT OR IGNORE INTO membership_event_equivocations(
                    workspace_id,establishment_id,event_id,observed_envelope,received_from_peer
                 ) VALUES (?1,?2,?3,?4,NULL)",
                params![workspace, establishment, id.as_slice(), envelope],
            )
            .map_err(|error| error.to_string())?;
            let mut equivocations = BTreeSet::new();
            equivocations.insert(id);
            fail_closed(&tx, workspace, establishment, &equivocations)?;
            tx.commit().map_err(|error| error.to_string())?;
            return Ok(MembershipApplyReport {
                disputed_events: 1,
                ..MembershipApplyReport::default()
            });
        }

        let sequence = i64::try_from(draft.actor_sequence)
            .map_err(|_| "Membership actor sequence exceeds SQLite range.".to_string())?;
        tx.execute(
            "INSERT INTO membership_events(
                workspace_id,establishment_id,event_id,actor_device_id,actor_sequence,
                event_kind,canonical_envelope,evaluation_status,received_from_peer
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,'pending',NULL)",
            params![
                workspace,
                establishment,
                id.as_slice(),
                draft.actor_device_id,
                sequence,
                draft.kind as u8,
                envelope
            ],
        )
        .map_err(|error| error.to_string())?;
        events.push(event);

        let evaluated = evaluate_membership_history(&events, &anchor)
            .map_err(|error| format!("Local membership evaluation failed closed: {error:?}"))?;
        if let Some(rejected) = evaluated
            .rejected_events
            .iter()
            .find(|item| item.event_id == id)
        {
            return Err(format!(
                "Local membership event rejected by historical authorization: {:?}.",
                rejected.reason
            ));
        }
        if !evaluated.accepted_event_ids.contains(&id) {
            let status = if evaluated
                .pending_events
                .iter()
                .any(|item| item.event_id == id)
            {
                "pending"
            } else if evaluated
                .disputed_events
                .iter()
                .any(|item| item.event_id == id)
            {
                "disputed"
            } else {
                "not accepted"
            };
            return Err(format!(
                "Local membership event must be accepted by historical authorization; received {status}."
            ));
        }
        let mut report = persist_projection(&tx, workspace, establishment, &events, &evaluated)?;
        report.appended_events = 1;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(report)
    }

    /// Read the trusted anchor and current evaluator frontier digest.
    pub fn get_membership_snapshot(
        &self,
        workspace: &str,
        establishment: &str,
    ) -> Result<Option<MembershipStoredSnapshot>, String> {
        let row: Option<(Vec<u8>, Vec<u8>, String)> = self
            .connection
            .query_row(
                "SELECT owner_device_id,owner_public_key,anchor_source FROM membership_anchors
             WHERE workspace_id=?1 AND establishment_id=?2",
                params![workspace, establishment],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((owner_device_id, key, source)) = row else {
            return Ok(None);
        };
        let owner_public_key: [u8; 65] = key
            .try_into()
            .map_err(|_| "Persisted owner key is corrupt.".to_string())?;
        let digest: Vec<u8> = self
            .connection
            .query_row(
                "SELECT frontier_digest FROM membership_evaluation_state
             WHERE workspace_id=?1 AND establishment_id=?2",
                params![workspace, establishment],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or_else(|| ZERO_DIGEST.to_vec());
        Ok(Some(MembershipStoredSnapshot {
            workspace_id: workspace.to_string(),
            establishment_id: establishment.to_string(),
            owner_device_id,
            owner_public_key,
            anchor_source: source_from_db(&source)?,
            frontier_digest: digest
                .try_into()
                .map_err(|_| "Persisted frontier digest is corrupt.".to_string())?,
        }))
    }

    /// Read the rebuildable device registry in deterministic device-ID order.
    pub fn list_membership_registry(
        &self,
        workspace: &str,
        establishment: &str,
    ) -> Result<Vec<MembershipRegistryEntry>, String> {
        let mut q = self.connection.prepare(
            "SELECT device_id,public_key,role,capabilities,status,admission_event_id,revocation_event_id
             FROM membership_registry WHERE workspace_id=?1 AND establishment_id=?2 ORDER BY device_id",
        ).map_err(|e| e.to_string())?;
        let rows = q
            .query_map(params![workspace, establishment], |r| {
                Ok((
                    r.get::<_, Vec<u8>>(0)?,
                    r.get::<_, Vec<u8>>(1)?,
                    r.get::<_, u8>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Vec<u8>>(5)?,
                    r.get::<_, Option<Vec<u8>>>(6)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let (device_id, key, role, caps, status, admission, revocation) =
                row.map_err(|e| e.to_string())?;
            if role > 2 || !matches!(status.as_str(), "active" | "revoked") {
                return Err("Persisted registry contains invalid role/status.".into());
            }
            out.push(MembershipRegistryEntry {
                device_id,
                public_key: key
                    .try_into()
                    .map_err(|_| "Persisted device key is corrupt.".to_string())?,
                role,
                capabilities: u64::try_from(caps)
                    .map_err(|_| "Persisted capabilities are negative.".to_string())?,
                revoked: status == "revoked",
                admission_event_id: admission
                    .try_into()
                    .map_err(|_| "Persisted admission ID is corrupt.".to_string())?,
                revocation_event_id: revocation
                    .map(|x| {
                        x.try_into()
                            .map_err(|_| "Persisted revocation ID is corrupt.".to_string())
                    })
                    .transpose()?,
            });
        }
        Ok(out)
    }

    /// Return a peer's durable page cursor, or zero before its first page.
    pub fn get_membership_peer_cursor(
        &self,
        workspace: &str,
        establishment: &str,
        peer: &str,
    ) -> Result<i64, String> {
        self.connection
            .query_row(
                "SELECT cursor FROM membership_peer_cursors
             WHERE workspace_id=?1 AND establishment_id=?2 AND peer_id=?3",
                params![workspace, establishment, peer],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
            .map(|v| v.unwrap_or(0))
    }

    /// Count canonical immutable membership events retained for this establishment.
    pub fn count_membership_events(
        &self,
        workspace: &str,
        establishment: &str,
    ) -> Result<u64, String> {
        let n: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM membership_events WHERE workspace_id=?1 AND establishment_id=?2",
            params![workspace, establishment], |r| r.get(0),
        ).map_err(|e| e.to_string())?;
        u64::try_from(n).map_err(|_| "Negative membership event count.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_is_idempotent_and_preserves_existing_workspace_data() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY);
                 INSERT INTO schema_migrations(version) VALUES (10);
                 CREATE TABLE workspaces(id TEXT PRIMARY KEY, name TEXT NOT NULL);
                 INSERT INTO workspaces(id,name) VALUES ('w1','existing');",
            )
            .unwrap();

        migrate_v11(&connection).unwrap();
        migrate_v11(&connection).unwrap();

        let name: String = connection
            .query_row("SELECT name FROM workspaces WHERE id='w1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(name, "existing");

        let version: i64 = connection
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(version, 11);

        let tables: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'membership_%'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(tables, 6);
    }
    #[test]
    fn migration_preserves_multiple_events_at_the_same_actor_sequence() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY);
                 INSERT INTO schema_migrations(version) VALUES (10);",
            )
            .unwrap();

        migrate_v11(&connection).unwrap();

        for event_id in [[0x11u8; 32], [0x22u8; 32]] {
            connection
                .execute(
                    "INSERT INTO membership_events(
                       workspace_id,establishment_id,event_id,actor_device_id,
                       actor_sequence,event_kind,canonical_envelope,evaluation_status
                     ) VALUES ('workspace','hotel',?1,'device-a',7,2,X'01','pending')",
                    rusqlite::params![event_id.as_slice()],
                )
                .unwrap();
        }

        let fork_evidence: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM membership_events
                 WHERE workspace_id='workspace' AND establishment_id='hotel'
                   AND actor_device_id='device-a' AND actor_sequence=7",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(fork_evidence, 2);
    }

    #[test]
    fn equivocation_migration_retains_distinct_envelopes_idempotently() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY);
                 INSERT INTO schema_migrations(version) VALUES (11);",
            )
            .unwrap();

        migrate_v12(&connection).unwrap();
        migrate_v12(&connection).unwrap();

        connection
            .execute(
                "INSERT INTO membership_event_equivocations(
                   workspace_id,establishment_id,event_id,observed_envelope
                 ) VALUES ('workspace','hotel',?1,X'0102')",
                rusqlite::params![[0x33u8; 32].as_slice()],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO membership_event_equivocations(
                   workspace_id,establishment_id,event_id,observed_envelope
                 ) VALUES ('workspace','hotel',?1,X'0304')",
                rusqlite::params![[0x33u8; 32].as_slice()],
            )
            .unwrap();

        let count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM membership_event_equivocations
                 WHERE workspace_id='workspace' AND establishment_id='hotel'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 2);
    }
}

#[cfg(test)]
mod repository_tests {
    use super::*;
    use appointment_pake_core::{
        membership_admin_set_digest, MembershipEventDraft, MembershipRole, TrustedMembershipKey,
        MEMBERSHIP_SUPPORTED_CAPABILITIES,
    };
    use p256::ecdsa::{signature::Signer, SigningKey};

    fn key(seed: u8) -> SigningKey {
        SigningKey::from_slice(&[seed; 32]).unwrap()
    }

    fn public_key(key: &SigningKey) -> [u8; 65] {
        key.verifying_key()
            .to_sec1_point(false)
            .as_bytes()
            .try_into()
            .unwrap()
    }

    fn genesis() -> (TrustedGenesisAnchor, Vec<u8>, SigningKey) {
        let owner = key(31);
        let recovery = key(32);
        let owner_public = public_key(&owner);
        let recovery_public = public_key(&recovery);
        let trusted = [TrustedMembershipKey {
            device_id: b"owner-device".to_vec(),
            public_key: owner_public,
        }];
        let draft = MembershipEventDraft {
            kind: appointment_pake_core::MembershipEventKind::Genesis,
            workspace_id: b"workspace-1".to_vec(),
            establishment_id: b"hotel-1".to_vec(),
            actor_device_id: b"owner-device".to_vec(),
            actor_sequence: 1,
            previous_actor_event_id: None,
            causal_frontier: Vec::new(),
            admin_set_digest: membership_admin_set_digest(&trusted).unwrap(),
            target_device_id: b"owner-device".to_vec(),
            target_public_key: Some(owner_public),
            recovery_public_key: Some(recovery_public),
            role: Some(MembershipRole::Administrator),
            capabilities: MEMBERSHIP_SUPPORTED_CAPABILITIES,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_000,
            reason: Vec::new(),
        };
        let event = MembershipEvent::from_draft(draft).unwrap();
        let signature: p256::ecdsa::Signature = owner.sign(&event.signing_bytes().unwrap());
        let event = event
            .with_signature(b"owner-device".to_vec(), signature.to_bytes().into())
            .unwrap();
        let proof: p256::ecdsa::Signature = recovery.sign(&event.recovery_proof_bytes());
        let event = event.with_recovery_proof(proof.to_bytes().into()).unwrap();
        let wire = event.encode().unwrap();
        let anchor = TrustedGenesisAnchor::new(
            b"workspace-1".to_vec(),
            b"hotel-1".to_vec(),
            b"owner-device".to_vec(),
            owner_public,
        )
        .unwrap();
        (anchor, wire, owner)
    }

    fn database() -> PmsDatabase {
        let db = PmsDatabase::in_memory().unwrap();
        db.ensure_workspace("workspace-1", "owner-user", "Test Hotel")
            .unwrap();
        db
    }

    fn pending_admission(owner: &SigningKey, genesis_wire: &[u8]) -> Vec<u8> {
        let genesis_event = MembershipEvent::decode(genesis_wire).unwrap();
        let owner_public = public_key(owner);
        let target_signer = key(33);
        let target_public = public_key(&target_signer);
        let administrators = [TrustedMembershipKey {
            device_id: b"owner-device".to_vec(),
            public_key: owner_public,
        }];
        let draft = MembershipEventDraft {
            kind: appointment_pake_core::MembershipEventKind::AdmitDevice,
            workspace_id: b"workspace-1".to_vec(),
            establishment_id: b"hotel-1".to_vec(),
            actor_device_id: b"owner-device".to_vec(),
            actor_sequence: 2,
            previous_actor_event_id: Some(*genesis_event.event_id()),
            causal_frontier: vec![
                MembershipFrontierEntry {
                    device_id: b"missing-device".to_vec(),
                    sequence: 1,
                },
                MembershipFrontierEntry {
                    device_id: b"owner-device".to_vec(),
                    sequence: 1,
                },
            ],
            admin_set_digest: membership_admin_set_digest(&administrators).unwrap(),
            target_device_id: b"joining-device".to_vec(),
            target_public_key: Some(target_public),
            recovery_public_key: None,
            role: Some(MembershipRole::Operator),
            capabilities: MEMBERSHIP_SUPPORTED_CAPABILITIES,
            pake_transcript_hash: Some([0x55; 32]),
            issued_at_ms: 1_795_000_000_001,
            reason: b"pending dependency fixture".to_vec(),
        };
        let event = MembershipEvent::from_draft(draft).unwrap();
        let target_proof: p256::ecdsa::Signature =
            target_signer.sign(&event.admission_proof_bytes().unwrap());
        let event = event
            .with_signature(b"joining-device".to_vec(), target_proof.to_bytes().into())
            .unwrap();
        let signature: p256::ecdsa::Signature = owner.sign(&event.signing_bytes().unwrap());
        event
            .with_signature(b"owner-device".to_vec(), signature.to_bytes().into())
            .unwrap()
            .encode()
            .unwrap()
    }
    #[test]
    fn local_membership_genesis_append_is_atomic_and_idempotent() {
        let mut db = database();
        let (anchor, wire, _) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();

        let first = db
            .append_local_membership_event("workspace-1", "hotel-1", b"owner-device", &wire)
            .unwrap();
        assert_eq!(first.appended_events, 1);
        assert_eq!(first.accepted_events, 1);
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            1
        );
        assert_eq!(
            db.list_membership_registry("workspace-1", "hotel-1")
                .unwrap()
                .len(),
            1
        );

        let replay = db
            .append_local_membership_event("workspace-1", "hotel-1", b"owner-device", &wire)
            .unwrap();
        assert_eq!(replay, MembershipApplyReport::default());
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            1
        );
    }

    #[test]
    fn trusted_genesis_bootstrap_commits_anchor_event_and_projection_atomically() {
        let mut db = database();
        let (anchor, wire, _) = genesis();

        let report = db
            .provision_trusted_membership_genesis(
                "workspace-1",
                "hotel-1",
                anchor.owner_device_id(),
                anchor.owner_public_key(),
                &wire,
            )
            .unwrap();

        assert_eq!(report.appended_events, 1);
        assert_eq!(report.accepted_events, 1);
        assert_eq!(report.pending_events, 0);
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            1
        );
        assert_eq!(
            db.list_membership_registry("workspace-1", "hotel-1")
                .unwrap()
                .len(),
            1
        );
        let snapshot = db
            .get_membership_snapshot("workspace-1", "hotel-1")
            .unwrap()
            .unwrap();
        assert_eq!(snapshot.owner_device_id, anchor.owner_device_id());
        assert_eq!(snapshot.owner_public_key, *anchor.owner_public_key());
        assert_ne!(snapshot.frontier_digest, ZERO_DIGEST);

        assert!(db
            .provision_trusted_membership_genesis(
                "workspace-1",
                "hotel-1",
                anchor.owner_device_id(),
                anchor.owner_public_key(),
                &wire,
            )
            .is_err());
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            1
        );
    }

    #[test]
    fn invalid_genesis_does_not_leave_a_partial_trust_anchor() {
        let mut db = database();
        let (anchor, mut wire, _) = genesis();
        wire[0] ^= 0xff;

        assert!(db
            .provision_trusted_membership_genesis(
                "workspace-1",
                "hotel-1",
                anchor.owner_device_id(),
                anchor.owner_public_key(),
                &wire,
            )
            .is_err());
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            0
        );
        assert!(db
            .get_membership_snapshot("workspace-1", "hotel-1")
            .unwrap()
            .is_none());
    }

    #[test]
    fn local_membership_append_rolls_back_pending_event_instead_of_retaining_it() {
        let mut db = database();
        let (anchor, genesis_wire, owner) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();
        db.append_local_membership_event("workspace-1", "hotel-1", b"owner-device", &genesis_wire)
            .unwrap();

        let pending_wire = pending_admission(&owner, &genesis_wire);
        let error = db
            .append_local_membership_event("workspace-1", "hotel-1", b"owner-device", &pending_wire)
            .unwrap_err();
        assert!(error.contains("must be accepted by historical authorization"));
        assert!(error.contains("received pending"));
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            1
        );
        assert_eq!(
            db.list_membership_registry("workspace-1", "hotel-1")
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn idempotent_local_replay_rejects_an_existing_pending_event() {
        let mut db = database();
        let (anchor, genesis_wire, owner) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();
        db.append_local_membership_event("workspace-1", "hotel-1", b"owner-device", &genesis_wire)
            .unwrap();

        let pending_wire = pending_admission(&owner, &genesis_wire);
        let inbound = db
            .apply_membership_inbound_batch(MembershipInboundBatch {
                workspace_id: "workspace-1",
                establishment_id: "hotel-1",
                peer_id: "peer-pending",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&pending_wire),
            })
            .unwrap();
        assert_eq!(inbound.pending_events, 1);

        let error = db
            .append_local_membership_event("workspace-1", "hotel-1", b"owner-device", &pending_wire)
            .unwrap_err();
        assert!(error.contains("stored status is pending"));
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            2
        );
        assert_eq!(
            db.get_membership_peer_cursor("workspace-1", "hotel-1", "peer-pending")
                .unwrap(),
            1
        );
    }

    #[test]
    fn local_membership_append_rejects_another_device_actor_without_writing() {
        let mut db = database();
        let (anchor, wire, _) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();

        assert!(db
            .append_local_membership_event("workspace-1", "hotel-1", b"unexpected-device", &wire,)
            .is_err());
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            0
        );
        assert!(db
            .list_membership_registry("workspace-1", "hotel-1")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn inbound_genesis_is_atomic_durable_and_replay_idempotent() {
        let mut db = database();
        let (anchor, wire, _) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();

        let first = db
            .apply_membership_inbound_batch(MembershipInboundBatch {
                workspace_id: "workspace-1",
                establishment_id: "hotel-1",
                peer_id: "peer-a",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&wire),
            })
            .unwrap();
        assert_eq!(first.appended_events, 1);
        assert_eq!(first.accepted_events, 1);
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            1
        );
        assert_eq!(
            db.list_membership_registry("workspace-1", "hotel-1")
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            db.get_membership_peer_cursor("workspace-1", "hotel-1", "peer-a")
                .unwrap(),
            1
        );

        let replay = db
            .apply_membership_inbound_batch(MembershipInboundBatch {
                workspace_id: "workspace-1",
                establishment_id: "hotel-1",
                peer_id: "peer-a",
                expected_cursor: 1,
                next_cursor: 2,
                events: &[wire],
            })
            .unwrap();
        assert_eq!(replay.appended_events, 0);
        assert_eq!(replay.accepted_events, 1);
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            1
        );
        assert_eq!(
            db.get_membership_peer_cursor("workspace-1", "hotel-1", "peer-a")
                .unwrap(),
            2
        );
    }

    #[test]
    fn cursor_mismatch_rolls_back_entire_inbound_page() {
        let mut db = database();
        let (anchor, wire, _) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();
        let result = db.apply_membership_inbound_batch(MembershipInboundBatch {
            workspace_id: "workspace-1",
            establishment_id: "hotel-1",
            peer_id: "peer-a",
            expected_cursor: 9,
            next_cursor: 10,
            events: &[wire],
        });
        assert!(result.is_err());
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            0
        );
        assert_eq!(
            db.get_membership_peer_cursor("workspace-1", "hotel-1", "peer-a")
                .unwrap(),
            0
        );
    }

    #[test]
    fn same_event_id_with_different_signed_envelope_clears_registry_and_freezes_frontier() {
        let mut db = database();
        let (anchor, wire, _) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();
        db.apply_membership_inbound_batch(MembershipInboundBatch {
            workspace_id: "workspace-1",
            establishment_id: "hotel-1",
            peer_id: "peer-a",
            expected_cursor: 0,
            next_cursor: 1,
            events: std::slice::from_ref(&wire),
        })
        .unwrap();
        assert_eq!(
            db.list_membership_registry("workspace-1", "hotel-1")
                .unwrap()
                .len(),
            1
        );

        let original = MembershipEvent::decode(&wire).unwrap();
        let intruder = key(33);
        let forged_signature: p256::ecdsa::Signature =
            intruder.sign(&original.signing_bytes().unwrap());
        let equivocation = original
            .with_signature(
                b"untrusted-device".to_vec(),
                forged_signature.to_bytes().into(),
            )
            .unwrap()
            .encode()
            .unwrap();

        let report = db
            .apply_membership_inbound_batch(MembershipInboundBatch {
                workspace_id: "workspace-1",
                establishment_id: "hotel-1",
                peer_id: "peer-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: &[equivocation],
            })
            .unwrap();
        assert_eq!(report.disputed_events, 1);
        assert!(db
            .list_membership_registry("workspace-1", "hotel-1")
            .unwrap()
            .is_empty());
        let snapshot = db
            .get_membership_snapshot("workspace-1", "hotel-1")
            .unwrap()
            .unwrap();
        assert_eq!(snapshot.frontier_digest, ZERO_DIGEST);
        assert_eq!(
            db.get_membership_peer_cursor("workspace-1", "hotel-1", "peer-b")
                .unwrap(),
            1
        );
    }

    #[test]
    fn anchor_cannot_be_silently_replaced() {
        let mut db = database();
        let (anchor, _, _) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();
        let other = key(44);
        let replacement = TrustedGenesisAnchor::new(
            b"workspace-1".to_vec(),
            b"hotel-1".to_vec(),
            b"other-owner".to_vec(),
            public_key(&other),
        )
        .unwrap();
        assert!(db
            .store_membership_anchor(
                "workspace-1",
                "hotel-1",
                &replacement,
                MembershipAnchorSource::AuthenticatedRecovery,
            )
            .is_err());
        let snapshot = db
            .get_membership_snapshot("workspace-1", "hotel-1")
            .unwrap()
            .unwrap();
        assert_eq!(snapshot.owner_device_id, b"owner-device");
        assert_eq!(
            snapshot.anchor_source,
            MembershipAnchorSource::LocalCreation
        );
    }

    #[test]
    fn malformed_later_event_rolls_back_prior_append_and_cursor() {
        let mut db = database();
        let (anchor, wire, _) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();
        let page = vec![wire, vec![0x00]];
        assert!(db
            .apply_membership_inbound_batch(MembershipInboundBatch {
                workspace_id: "workspace-1",
                establishment_id: "hotel-1",
                peer_id: "peer-a",
                expected_cursor: 0,
                next_cursor: 1,
                events: &page,
            })
            .is_err());
        assert_eq!(
            db.count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            0
        );
        assert_eq!(
            db.get_membership_peer_cursor("workspace-1", "hotel-1", "peer-a")
                .unwrap(),
            0
        );
        assert!(db
            .list_membership_registry("workspace-1", "hotel-1")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn empty_membership_page_cannot_skip_remote_events() {
        let mut db = database();
        let (anchor, _, _) = genesis();
        db.store_membership_anchor(
            "workspace-1",
            "hotel-1",
            &anchor,
            MembershipAnchorSource::LocalCreation,
        )
        .unwrap();
        assert!(db
            .apply_membership_inbound_batch(MembershipInboundBatch {
                workspace_id: "workspace-1",
                establishment_id: "hotel-1",
                peer_id: "peer-a",
                expected_cursor: 0,
                next_cursor: 5,
                events: &[],
            })
            .is_err());
        assert_eq!(
            db.get_membership_peer_cursor("workspace-1", "hotel-1", "peer-a")
                .unwrap(),
            0
        );
    }

    #[test]
    fn membership_log_registry_and_peer_cursor_survive_sqlite_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("membership-reopen.sqlite3");
        let (anchor, wire, _) = genesis();
        {
            let mut db = PmsDatabase::open(&path).unwrap();
            db.ensure_workspace("workspace-1", "owner-user", "Test Hotel")
                .unwrap();
            db.store_membership_anchor(
                "workspace-1",
                "hotel-1",
                &anchor,
                MembershipAnchorSource::LocalCreation,
            )
            .unwrap();
            let report = db
                .apply_membership_inbound_batch(MembershipInboundBatch {
                    workspace_id: "workspace-1",
                    establishment_id: "hotel-1",
                    peer_id: "peer-a",
                    expected_cursor: 0,
                    next_cursor: 1,
                    events: std::slice::from_ref(&wire),
                })
                .unwrap();
            assert_eq!(report.accepted_events, 1);
        }
        let reopened = PmsDatabase::open(&path).unwrap();
        assert_eq!(
            reopened
                .count_membership_events("workspace-1", "hotel-1")
                .unwrap(),
            1
        );
        assert_eq!(
            reopened
                .list_membership_registry("workspace-1", "hotel-1")
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            reopened
                .get_membership_peer_cursor("workspace-1", "hotel-1", "peer-a")
                .unwrap(),
            1
        );
        let snapshot = reopened
            .get_membership_snapshot("workspace-1", "hotel-1")
            .unwrap()
            .unwrap();
        assert_ne!(snapshot.frontier_digest, ZERO_DIGEST);
    }
}
