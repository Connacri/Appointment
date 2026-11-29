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
                   AND actor_device_id=X'6465766963652d61' AND actor_sequence=7",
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
