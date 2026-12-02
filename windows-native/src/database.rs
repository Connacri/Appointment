use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::domain::Booking;
use crate::p2p::{
    detect_p2p_booking_conflicts, is_booking_conflict_superseded, maximal_events, record_state,
    BookingConflictResolution, BookingConflictSnapshot, P2pEvent, P2pOperation, P2pRecordState,
};

/// Validated operator input for one atomic local booking-conflict resolution.
#[derive(Debug, Clone, Copy)]
pub struct BookingConflictResolutionCommand<'a> {
    pub workspace_id: &'a str,
    pub conflict_id: &'a str,
    pub decision: &'a str,
    pub chosen_booking_id: Option<&'a str>,
    pub node_id: &'a str,
    pub actor_id: &'a str,
    pub reason: &'a str,
    pub resolved_at: &'a str,
}

#[path = "database_entities.rs"]
mod database_entities;
#[path = "database_membership.rs"]
mod database_membership;
#[path = "database_p2p.rs"]
mod database_p2p;
pub use database_entities::{LocalEntityDelete, LocalEntityMutation};
pub use database_membership::{
    MembershipAnchorSource, MembershipApplyReport, MembershipApplyStatus, MembershipInboundBatch,
    MembershipRegistryEntry, MembershipStoredSnapshot,
};
pub use database_p2p::{NewP2pEvent, P2pEventLogEntry, P2pOutboundPage};
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboxEntry {
    pub id: String,
    pub idempotency_key: String,
    pub workspace_id: String,
    pub entity: String,
    pub entity_id: String,
    pub operation: String,
    pub version: i64,
    pub payload: Option<String>,
    pub status: String,
    pub attempts: i64,
    pub created_at: String,
    pub next_attempt_at: String,
    pub last_error: Option<String>,
    pub base_server_version: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct OutboxStats {
    pub pending: u64,
    pub failed: u64,
    pub conflict: u64,
    pub synced: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncCursor {
    pub updated_at: String,
    pub entity_id: String,
    pub server_version: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteBookingApply {
    Applied,
    SkippedPending,
    SkippedTombstone,
    Stale,
}

#[derive(Debug, Clone, Copy)]
pub struct P2pInboundBatch<'a> {
    pub workspace_id: &'a str,
    pub peer_id: &'a str,
    pub expected_cursor: i64,
    pub next_cursor: i64,
    pub events: &'a [P2pEvent],
}

/// Inbound page authorization pinned to the locally evaluated signed-membership projection.
/// All values are rechecked inside the same SQLite transaction as event append and cursor advance.
#[derive(Debug, Clone, Copy)]
pub struct AuthenticatedP2pInboundBatch<'a> {
    pub batch: P2pInboundBatch<'a>,
    pub establishment_id: &'a str,
    pub local_device_id: &'a [u8],
    pub peer_device_id: &'a [u8],
    pub local_public_key: &'a [u8; 65],
    pub peer_public_key: &'a [u8; 65],
    pub membership_frontier_digest: &'a [u8; 32],
}

/// Exact origin-sequence interval for an authenticated anti-entropy repair.
#[derive(Debug, Clone, Copy)]
pub struct P2pRepairRange<'a> {
    pub node_id: &'a str,
    pub from_sequence: u64,
    pub to_sequence: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct P2pApplyReport {
    pub appended_events: u64,
    pub applied_records: u64,
    pub conflicts: u64,
    pub blocked_by_pending_local: u64,
}

pub struct PmsDatabase {
    connection: Connection,
}

fn user_table_row_counts(
    connection: &Connection,
) -> rusqlite::Result<std::collections::BTreeMap<String, i64>> {
    let mut statement = connection.prepare(
        "SELECT name FROM sqlite_master
         WHERE type='table' AND name NOT LIKE 'sqlite_%'
         ORDER BY name",
    )?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(statement);

    let mut counts = std::collections::BTreeMap::new();
    for name in names {
        // Table names originate from sqlite_master, but still quote identifiers safely.
        let quoted = format!("\"{}\"", name.replace('"', "\"\""));
        let sql = format!("SELECT COUNT(*) FROM {quoted}");
        let count = connection.query_row(&sql, [], |row| row.get::<_, i64>(0))?;
        counts.insert(name, count);
    }
    Ok(counts)
}

fn backup_before_migration_if_needed(
    connection: &Connection,
    database_path: &std::path::Path,
) -> rusqlite::Result<Option<std::path::PathBuf>> {
    let source_row_counts = user_table_row_counts(connection)?;
    if source_row_counts.is_empty() {
        return Ok(None);
    }
    let table_count = source_row_counts.len() as i64;

    let has_migrations: bool = connection.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM sqlite_master
           WHERE type='table' AND name='schema_migrations'
         )",
        [],
        |row| row.get(0),
    )?;
    let current_version = if has_migrations {
        connection.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get::<_, i64>(0),
        )?
    } else {
        0
    };

    if current_version > CURRENT_SCHEMA_VERSION {
        return Err(rusqlite::Error::InvalidParameterName(format!(
            "database schema version {current_version} is newer than this application supports ({CURRENT_SCHEMA_VERSION}); refusing downgrade"
        )));
    }
    if current_version == CURRENT_SCHEMA_VERSION {
        return Ok(None);
    }

    let file_name = database_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            rusqlite::Error::InvalidParameterName(
                "database path has no valid file name for pre-migration backup".into(),
            )
        })?;
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| rusqlite::Error::InvalidParameterName(error.to_string()))?
        .as_nanos();
    let backup_path =
        database_path.with_file_name(format!("{file_name}.pre-migration-{timestamp}.sqlite3"));
    let backup_path_text = backup_path.to_str().ok_or_else(|| {
        rusqlite::Error::InvalidParameterName("pre-migration backup path is not valid UTF-8".into())
    })?;

    // VACUUM INTO uses SQLite's online snapshot semantics and includes committed
    // WAL content. It does not mutate the source database.
    connection.execute("VACUUM INTO ?1", params![backup_path_text])?;

    let backup = Connection::open(&backup_path)?;
    let integrity: String = backup.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(rusqlite::Error::InvalidParameterName(format!(
            "pre-migration backup integrity check failed: {integrity}; source database was not migrated"
        )));
    }

    let backup_tables: i64 = backup.query_row(
        "SELECT COUNT(*) FROM sqlite_master
         WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        [],
        |row| row.get(0),
    )?;
    if backup_tables != table_count {
        return Err(rusqlite::Error::InvalidParameterName(
            "pre-migration backup table count mismatch; source database was not migrated".into(),
        ));
    }

    let backup_row_counts = user_table_row_counts(&backup)?;
    if backup_row_counts != source_row_counts {
        return Err(rusqlite::Error::InvalidParameterName(
            format!(
                "pre-migration backup row-count mismatch; source database was not migrated (source: {source_row_counts:?}, backup: {backup_row_counts:?})"
            ),
        ));
    }
    Ok(Some(backup_path))
}

const CURRENT_SCHEMA_VERSION: i64 = 12;
const MAX_P2P_EVENT_BYTES: usize = 1024 * 1024;
const MAX_P2P_BATCH_BYTES: usize = 4 * 1024 * 1024;

impl PmsDatabase {
    pub fn open(path: impl AsRef<std::path::Path>) -> rusqlite::Result<Self> {
        let path = path.as_ref();
        // Preserve rusqlite's original error variant and SQLite result code.
        // The Windows startup boundary adds the database path without replacing
        // the underlying SQLite error with an unrelated rusqlite variant.
        let connection = Connection::open(path)?;
        connection.pragma_update(None, "foreign_keys", "ON")?;

        // WAL requires SQLite to create <db>-wal and <db>-shm next to the database.
        // Verify the mode actually obtained instead of assuming the pragma succeeded.
        let journal_mode: String = connection
            .pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0))
            .map_err(|error| {
                rusqlite::Error::InvalidParameterName(format!(
                    "cannot enable WAL journal mode for {}: {error}. SQLite must be able to create the -wal and -shm files in the same directory; check antivirus, Controlled Folder Access and folder ACLs",
                    path.display()
                ))
            })?;
        if !journal_mode.eq_ignore_ascii_case("wal") {
            return Err(rusqlite::Error::InvalidParameterName(format!(
                "SQLite journal_mode is '{journal_mode}' instead of 'wal' for {}; the -wal/-shm files could not be used",
                path.display()
            )));
        }
        connection.pragma_update(None, "synchronous", "FULL")?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        backup_before_migration_if_needed(&connection, path)?;
        Self::from_connection(connection)
    }

    pub fn in_memory() -> rusqlite::Result<Self> {
        Self::from_connection(Connection::open_in_memory()?)
    }

    fn from_connection(connection: Connection) -> rusqlite::Result<Self> {
        connection.pragma_update(None, "foreign_keys", "ON")?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        let db = Self { connection };
        db.migrate()?;
        Ok(db)
    }

    fn migrate(&self) -> rusqlite::Result<()> {
        self.connection.execute_batch(
            "BEGIN IMMEDIATE;
             CREATE TABLE IF NOT EXISTS schema_migrations (
               version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
             );
             CREATE TABLE IF NOT EXISTS workspaces (
               id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL,
               created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
             );
             CREATE TABLE IF NOT EXISTS bookings (
               workspace_id TEXT NOT NULL, id TEXT NOT NULL, resource_id TEXT NOT NULL,
               payload TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
               updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
               PRIMARY KEY(workspace_id, id),
               FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
             );
             CREATE INDEX IF NOT EXISTS idx_bookings_workspace_start
               ON bookings(workspace_id, json_extract(payload, '$.start_date'));
             CREATE TABLE IF NOT EXISTS outbox (
               id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
               workspace_id TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT NOT NULL,
               operation TEXT NOT NULL CHECK(operation IN ('upsert','delete')),
               version INTEGER NOT NULL, payload TEXT, status TEXT NOT NULL DEFAULT 'pending'
                 CHECK(status IN ('pending','synced','failed')),
               attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
               next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, last_error TEXT,
               FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
             );
             CREATE INDEX IF NOT EXISTS idx_outbox_due
               ON outbox(status, next_attempt_at, created_at);
             CREATE INDEX IF NOT EXISTS idx_outbox_workspace
               ON outbox(workspace_id, created_at);
             CREATE TABLE IF NOT EXISTS tombstones (
               workspace_id TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT NOT NULL,
               version INTEGER NOT NULL, deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
               PRIMARY KEY(workspace_id, entity, entity_id),
               FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
             );
             INSERT OR IGNORE INTO schema_migrations(version) VALUES (1);
             COMMIT;"
        )?;

        // Version 2 indexes canonical camelCase payloads while retaining
        // compatibility with rows written by the original snake_case slice.
        let has_v2: bool = self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 2)",
            [],
            |row| row.get(0),
        )?;
        if !has_v2 {
            self.connection.execute_batch(
                "BEGIN IMMEDIATE;
                 DROP INDEX IF EXISTS idx_bookings_workspace_start;
                 CREATE INDEX idx_bookings_workspace_start
                   ON bookings(workspace_id,
                     COALESCE(json_extract(payload, '$.startDate'),
                              json_extract(payload, '$.start_date')));
                 INSERT OR IGNORE INTO schema_migrations(version) VALUES (2);
                 COMMIT;",
            )?;
        }
        let has_v3: bool = self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 3)",
            [],
            |row| row.get(0),
        )?;
        if !has_v3 {
            self.connection.execute_batch(
                "BEGIN IMMEDIATE;
                 ALTER TABLE bookings ADD COLUMN server_version INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE tombstones ADD COLUMN server_version INTEGER NOT NULL DEFAULT 0;
                 CREATE TABLE outbox_v3 (
                   id TEXT PRIMARY KEY,
                   idempotency_key TEXT NOT NULL UNIQUE,
                   workspace_id TEXT NOT NULL,
                   entity TEXT NOT NULL,
                   entity_id TEXT NOT NULL,
                   operation TEXT NOT NULL CHECK(operation IN ('upsert','delete')),
                   version INTEGER NOT NULL,
                   base_server_version INTEGER NOT NULL DEFAULT 0,
                   payload TEXT,
                   status TEXT NOT NULL DEFAULT 'pending'
                     CHECK(status IN ('pending','synced','failed','conflict')),
                   attempts INTEGER NOT NULL DEFAULT 0,
                   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                   next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                   last_error TEXT,
                   FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
                 );
                 INSERT INTO outbox_v3 (
                   id,idempotency_key,workspace_id,entity,entity_id,operation,version,
                   base_server_version,payload,status,attempts,created_at,next_attempt_at,last_error
                 )
                 SELECT
                   id,idempotency_key,workspace_id,entity,entity_id,operation,version,
                   0,payload,status,attempts,created_at,next_attempt_at,last_error
                 FROM outbox;
                 DROP TABLE outbox;
                 ALTER TABLE outbox_v3 RENAME TO outbox;
                 CREATE INDEX idx_outbox_due
                   ON outbox(status, next_attempt_at, created_at);
                 CREATE INDEX idx_outbox_workspace
                   ON outbox(workspace_id, created_at);
                 INSERT OR IGNORE INTO schema_migrations(version) VALUES (3);
                 COMMIT;",
            )?;
        }
        let has_v4: bool = self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = 4)",
            [],
            |row| row.get(0),
        )?;
        if !has_v4 {
            self.connection.execute_batch(
                "BEGIN IMMEDIATE;
                 CREATE TABLE sync_cursors (
                   workspace_id TEXT NOT NULL,
                   entity TEXT NOT NULL,
                   updated_at TEXT NOT NULL,
                   entity_id TEXT NOT NULL,
                   server_version INTEGER NOT NULL,
                   PRIMARY KEY(workspace_id, entity),
                   FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
                 );
                 INSERT OR IGNORE INTO schema_migrations(version) VALUES (4);
                 COMMIT;",
            )?;
        }
        database_entities::migrate(&self.connection)?;
        database_p2p::migrate(&self.connection)?;
        database_p2p::migrate_v7(&self.connection)?;
        database_p2p::migrate_v8(&self.connection)?;
        database_p2p::migrate_v9(&self.connection)?;
        database_p2p::migrate_v10(&self.connection)?;
        database_membership::migrate_v11(&self.connection)?;
        database_membership::migrate_v12(&self.connection)?;
        Ok(())
    }

    pub fn ensure_workspace(
        &self,
        workspace_id: &str,
        owner_user_id: &str,
        name: &str,
    ) -> rusqlite::Result<()> {
        self.connection.execute(
            "INSERT INTO workspaces(id, owner_user_id, name) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO NOTHING",
            params![workspace_id, owner_user_id, name],
        )?;
        let stored: (String, String) = self.connection.query_row(
            "SELECT owner_user_id, name FROM workspaces WHERE id=?1",
            params![workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if stored.0 != owner_user_id || stored.1 != name {
            return Err(rusqlite::Error::InvalidParameterName(
                "workspace ID already exists with different owner or metadata; refusing silent reuse".into(),
            ));
        }
        Ok(())
    }

    pub fn workspace_is_owned_by(
        &self,
        workspace_id: &str,
        owner_user_id: &str,
    ) -> rusqlite::Result<bool> {
        let owner: Option<String> = self
            .connection
            .query_row(
                "SELECT owner_user_id FROM workspaces WHERE id=?1",
                params![workspace_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(owner.as_deref() == Some(owner_user_id))
    }

    pub fn upsert_booking_outbox_only(
        &mut self,
        workspace_id: &str,
        booking: &Booking,
        idempotency_key: &str,
    ) -> Result<(), String> {
        let mut normalized_booking = booking.clone();
        normalized_booking.normalize_occupants();
        normalized_booking.validate()?;
        if idempotency_key.trim().is_empty() {
            return Err("idempotency_key is required".into());
        }
        let payload = serde_json::to_string(&normalized_booking).map_err(|e| e.to_string())?;
        let tx = self.connection.transaction().map_err(|e| e.to_string())?;
        ensure_workspace_exists(&tx, workspace_id)?;
        if check_idempotency(
            &tx,
            idempotency_key,
            workspace_id,
            "booking",
            &normalized_booking.id,
            "upsert",
            Some(&payload),
        )? {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(());
        }
        let version: i64 = tx.query_row(
            "SELECT COALESCE(MAX(version), 0) + 1 FROM (
               SELECT version FROM bookings WHERE workspace_id=?1 AND id=?2
               UNION ALL
               SELECT version FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2
             )",
            params![workspace_id, normalized_booking.id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
        let base_server_version: i64 = tx.query_row(
            "SELECT COALESCE(MAX(server_version), 0) FROM (
               SELECT server_version FROM bookings WHERE workspace_id=?1 AND id=?2
               UNION ALL
               SELECT server_version FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2
             )",
            params![workspace_id, normalized_booking.id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO bookings(workspace_id,id,resource_id,payload,version,updated_at)
             VALUES (?1,?2,?3,?4,?5,CURRENT_TIMESTAMP)
             ON CONFLICT(workspace_id,id) DO UPDATE SET resource_id=excluded.resource_id,
             payload=excluded.payload, version=excluded.version, updated_at=CURRENT_TIMESTAMP",
            params![
                workspace_id,
                normalized_booking.id,
                normalized_booking.resource_id,
                payload,
                version
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
            params![workspace_id, normalized_booking.id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO outbox(id,idempotency_key,workspace_id,entity,entity_id,operation,version,base_server_version,payload)
             VALUES (?1,?2,?3,'booking',?4,'upsert',?5,?6,?7)",
            params![
                Uuid::new_v4().to_string(),
                idempotency_key,
                workspace_id,
                normalized_booking.id,
                version,
                base_server_version,
                payload
            ],
        ).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn delete_booking_outbox_only(
        &mut self,
        workspace_id: &str,
        booking_id: &str,
        idempotency_key: &str,
    ) -> Result<bool, String> {
        if idempotency_key.trim().is_empty() {
            return Err("idempotency_key is required".into());
        }
        let tx = self.connection.transaction().map_err(|e| e.to_string())?;
        if check_idempotency(
            &tx,
            idempotency_key,
            workspace_id,
            "booking",
            booking_id,
            "delete",
            None,
        )? {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(true);
        }
        let existing: Option<(i64, i64)> = tx
            .query_row(
                "SELECT version + 1, server_version FROM bookings WHERE workspace_id=?1 AND id=?2",
                params![workspace_id, booking_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((version, base_server_version)) = existing else {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(false);
        };
        tx.execute(
            "DELETE FROM bookings WHERE workspace_id=?1 AND id=?2",
            params![workspace_id, booking_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO tombstones(workspace_id,entity,entity_id,version,server_version) VALUES (?1,'booking',?2,?3,?4)
             ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET version=excluded.version, server_version=excluded.server_version, deleted_at=CURRENT_TIMESTAMP",
            params![workspace_id, booking_id, version, base_server_version],
        ).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO outbox(id,idempotency_key,workspace_id,entity,entity_id,operation,version,base_server_version,payload)
             VALUES (?1,?2,?3,'booking',?4,'delete',?5,?6,NULL)",
            params![
                Uuid::new_v4().to_string(),
                idempotency_key,
                workspace_id,
                booking_id,
                version,
                base_server_version
            ],
        ).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Persist a local booking mutation, Supabase Outbox row and P2P event atomically.
    /// Production P2P callers must use this method instead of the Outbox-only API.
    pub fn upsert_booking(
        &mut self,
        workspace_id: &str,
        booking: &Booking,
        idempotency_key: &str,
        node_id: &str,
        created_at: &str,
    ) -> Result<(), String> {
        let mut normalized_booking = booking.clone();
        normalized_booking.normalize_occupants();
        normalized_booking.validate()?;
        if idempotency_key.trim().is_empty()
            || node_id.trim().is_empty()
            || created_at.trim().is_empty()
        {
            return Err("idempotency_key, node_id and created_at are required".into());
        }
        let payload = serde_json::to_string(&normalized_booking).map_err(|e| e.to_string())?;
        let event_payload = serde_json::from_str(&payload).map_err(|e| e.to_string())?;
        let tx = self.connection.transaction().map_err(|e| e.to_string())?;
        ensure_workspace_exists(&tx, workspace_id)?;
        if check_idempotency(
            &tx,
            idempotency_key,
            workspace_id,
            "booking",
            &normalized_booking.id,
            "upsert",
            Some(&payload),
        )? {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(());
        }
        let version: i64 = tx.query_row(
            "SELECT COALESCE(MAX(version), 0) + 1 FROM (
               SELECT version FROM bookings WHERE workspace_id=?1 AND id=?2
               UNION ALL
               SELECT version FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2
             )",
            params![workspace_id, normalized_booking.id], |row| row.get(0)
        ).map_err(|e| e.to_string())?;
        let base_server_version: i64 = tx.query_row(
            "SELECT COALESCE(MAX(server_version), 0) FROM (
               SELECT server_version FROM bookings WHERE workspace_id=?1 AND id=?2
               UNION ALL
               SELECT server_version FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2
             )",
            params![workspace_id, normalized_booking.id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO bookings(workspace_id,id,resource_id,payload,version,updated_at)
             VALUES (?1,?2,?3,?4,?5,CURRENT_TIMESTAMP)
             ON CONFLICT(workspace_id,id) DO UPDATE SET resource_id=excluded.resource_id,
             payload=excluded.payload, version=excluded.version, updated_at=CURRENT_TIMESTAMP",
            params![
                workspace_id,
                normalized_booking.id,
                normalized_booking.resource_id,
                payload,
                version
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
            params![workspace_id, normalized_booking.id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO outbox(id,idempotency_key,workspace_id,entity,entity_id,operation,version,base_server_version,payload)
             VALUES (?1,?2,?3,'booking',?4,'upsert',?5,?6,?7)",
            params![Uuid::new_v4().to_string(), idempotency_key, workspace_id, normalized_booking.id, version, base_server_version, payload],
        ).map_err(|e| e.to_string())?;
        database_p2p::create_local_event_in_transaction(
            &tx,
            NewP2pEvent {
                workspace_id,
                node_id,
                entity: "booking",
                entity_id: &normalized_booking.id,
                operation: crate::p2p::P2pOperation::Upsert,
                payload: Some(event_payload),
                created_at,
            },
        )?;
        tx.commit().map_err(|e| e.to_string())
    }

    /// Persist a booking tombstone, Supabase Outbox row and P2P delete event atomically.
    pub fn delete_booking(
        &mut self,
        workspace_id: &str,
        booking_id: &str,
        idempotency_key: &str,
        node_id: &str,
        created_at: &str,
    ) -> Result<bool, String> {
        if idempotency_key.trim().is_empty()
            || node_id.trim().is_empty()
            || created_at.trim().is_empty()
        {
            return Err("idempotency_key, node_id and created_at are required".into());
        }
        let tx = self.connection.transaction().map_err(|e| e.to_string())?;
        if check_idempotency(
            &tx,
            idempotency_key,
            workspace_id,
            "booking",
            booking_id,
            "delete",
            None,
        )? {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(true);
        }
        let existing: Option<(i64, i64)> = tx
            .query_row(
                "SELECT version + 1, server_version FROM bookings WHERE workspace_id=?1 AND id=?2",
                params![workspace_id, booking_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((version, base_server_version)) = existing else {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(false);
        };
        tx.execute(
            "DELETE FROM bookings WHERE workspace_id=?1 AND id=?2",
            params![workspace_id, booking_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO tombstones(workspace_id,entity,entity_id,version,server_version) VALUES (?1,'booking',?2,?3,?4)
             ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET version=excluded.version, server_version=excluded.server_version, deleted_at=CURRENT_TIMESTAMP",
            params![workspace_id, booking_id, version, base_server_version],
        ).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO outbox(id,idempotency_key,workspace_id,entity,entity_id,operation,version,base_server_version,payload)
             VALUES (?1,?2,?3,'booking',?4,'delete',?5,?6,NULL)",
            params![Uuid::new_v4().to_string(), idempotency_key, workspace_id, booking_id, version, base_server_version],
        ).map_err(|e| e.to_string())?;
        database_p2p::create_local_event_in_transaction(
            &tx,
            NewP2pEvent {
                workspace_id,
                node_id,
                entity: "booking",
                entity_id: booking_id,
                operation: crate::p2p::P2pOperation::Delete,
                payload: None,
                created_at,
            },
        )?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Test-only legacy entry point. Production code must use the membership-fenced API.
    #[cfg(test)]
    pub fn apply_received_p2p_batch(
        &mut self,
        batch: P2pInboundBatch<'_>,
    ) -> Result<P2pApplyReport, String> {
        self.apply_received_p2p_batch_inner(batch, None, None)
    }

    /// Receive an authenticated transport page atomically. Both endpoint identities,
    /// their current active signing keys, and the evaluated membership frontier are
    /// checked in the same SQLite transaction as event append and cursor advancement.
    pub fn apply_authenticated_p2p_batch(
        &mut self,
        authenticated: AuthenticatedP2pInboundBatch<'_>,
    ) -> Result<P2pApplyReport, String> {
        let batch = authenticated.batch;
        if authenticated.establishment_id.trim().is_empty()
            || authenticated.establishment_id.len() > 256
            || authenticated.local_device_id.is_empty()
            || authenticated.local_device_id.len() > 256
            || authenticated.peer_device_id.is_empty()
            || authenticated.peer_device_id.len() > 256
            || authenticated.local_device_id == authenticated.peer_device_id
        {
            return Err("invalid authenticated P2P membership identity".into());
        }
        self.apply_received_p2p_batch_inner(batch, Some(authenticated), None)
    }

    /// Apply an authenticated anti-entropy range through the same strict SQLite
    /// transaction as an ordinary inbound page, without changing the page cursor.
    pub fn apply_authenticated_p2p_repair_range(
        &mut self,
        authenticated: AuthenticatedP2pInboundBatch<'_>,
        range: P2pRepairRange<'_>,
    ) -> Result<P2pApplyReport, String> {
        let batch = authenticated.batch;
        if authenticated.establishment_id.trim().is_empty()
            || authenticated.establishment_id.len() > 256
            || authenticated.local_device_id.is_empty()
            || authenticated.local_device_id.len() > 256
            || authenticated.peer_device_id.is_empty()
            || authenticated.peer_device_id.len() > 256
            || authenticated.local_device_id == authenticated.peer_device_id
        {
            return Err("invalid authenticated P2P membership identity".into());
        }
        let range_len = range
            .to_sequence
            .checked_sub(range.from_sequence)
            .and_then(|distance| distance.checked_add(1));
        if range.node_id.trim().is_empty()
            || range.node_id.len() > 128
            || range.node_id != batch.peer_id
            || range.from_sequence == 0
            || range_len != Some(batch.events.len() as u64)
            || batch.events.is_empty()
            || batch.events.len() > 500
            || batch.expected_cursor < 0
            || batch.expected_cursor != batch.next_cursor
        {
            return Err("invalid authenticated P2P repair range or cursor isolation".into());
        }
        self.apply_received_p2p_batch_inner(batch, Some(authenticated), Some(range))
    }

    fn apply_received_p2p_batch_inner(
        &mut self,
        batch: P2pInboundBatch<'_>,
        authenticated: Option<AuthenticatedP2pInboundBatch<'_>>,
        repair_range: Option<P2pRepairRange<'_>>,
    ) -> Result<P2pApplyReport, String> {
        if batch.workspace_id.trim().is_empty()
            || batch.peer_id.trim().is_empty()
            || batch.expected_cursor < 0
            || batch.events.len() > 500
            || (repair_range.is_some() && authenticated.is_none())
            || (repair_range.is_some() && batch.next_cursor != batch.expected_cursor)
            || (repair_range.is_none() && batch.next_cursor < batch.expected_cursor)
            // Never advance a durable peer cursor for an empty ordinary page: doing so can
            // permanently skip events if a transport returns an incomplete page.
            || (repair_range.is_none()
                && batch.events.is_empty()
                && batch.next_cursor != batch.expected_cursor)
            || (repair_range.is_none()
                && !batch.events.is_empty()
                && batch.next_cursor == batch.expected_cursor)
        {
            return Err("invalid P2P inbound batch identity, cursor range or page size".into());
        }
        let mut batch_bytes = 0usize;
        for (index, event) in batch.events.iter().enumerate() {
            if event.workspace_id != batch.workspace_id {
                return Err("P2P inbound batch contains an event from another workspace".into());
            }
            if event.node_id != batch.peer_id {
                return Err(
                    "P2P peer may only submit events authored by its authenticated node identity"
                        .into(),
                );
            }
            if let Some(range) = repair_range {
                let expected_sequence = range.from_sequence.checked_add(index as u64);
                if event.node_id != range.node_id || expected_sequence != Some(event.sequence) {
                    return Err(
                        "P2P repair range contains an out-of-order or out-of-scope event".into(),
                    );
                }
            }
            event.validate().map_err(str::to_string)?;
            let event_bytes = serde_json::to_vec(event).map_err(|e| e.to_string())?.len();
            if event_bytes > MAX_P2P_EVENT_BYTES {
                return Err("P2P inbound event exceeds the 1 MiB size limit".into());
            }
            batch_bytes += event_bytes;
            if batch_bytes > MAX_P2P_BATCH_BYTES {
                return Err("P2P inbound batch exceeds the 4 MiB serialized-byte limit".into());
            }
        }

        let tx = self.connection.transaction().map_err(|e| e.to_string())?;
        ensure_workspace_exists(&tx, batch.workspace_id)?;
        if let Some(auth) = authenticated {
            let has_trusted_anchor: bool = tx
                .query_row(
                    "SELECT EXISTS(
                       SELECT 1 FROM membership_anchors
                       WHERE workspace_id=?1 AND establishment_id=?2
                     )",
                    params![batch.workspace_id, auth.establishment_id],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            if !has_trusted_anchor {
                return Err(
                    "P2P membership trust anchor is missing; refusing inbound apply".into(),
                );
            }
            let stored_frontier: Option<Vec<u8>> = tx
                .query_row(
                    "SELECT frontier_digest FROM membership_evaluation_state
                     WHERE workspace_id=?1 AND establishment_id=?2",
                    params![batch.workspace_id, auth.establishment_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            if stored_frontier.as_deref() != Some(auth.membership_frontier_digest.as_slice()) {
                return Err("P2P membership frontier changed; refusing inbound apply".into());
            }

            let endpoint_is_active =
                |device_id: &[u8], public_key: &[u8; 65]| -> Result<bool, String> {
                    let stored: Option<(Vec<u8>, String)> = tx
                        .query_row(
                            "SELECT public_key,status FROM membership_registry
                             WHERE workspace_id=?1 AND establishment_id=?2 AND device_id=?3",
                            params![batch.workspace_id, auth.establishment_id, device_id],
                            |row| Ok((row.get(0)?, row.get(1)?)),
                        )
                        .optional()
                        .map_err(|error| error.to_string())?;
                    Ok(matches!(stored, Some((key, status))
                        if status == "active" && key.as_slice() == public_key.as_slice()))
                };
            if !endpoint_is_active(auth.local_device_id, auth.local_public_key)?
                || !endpoint_is_active(auth.peer_device_id, auth.peer_public_key)?
            {
                return Err(
                    "P2P endpoint is not an active member with the pinned signing key".into(),
                );
            }
        } else if !cfg!(test) {
            return Err("unauthenticated P2P inbound apply is disabled".into());
        }

        let persisted_cursor: Option<i64> = tx
            .query_row(
                "SELECT cursor FROM p2p_peer_cursors WHERE workspace_id=?1 AND peer_id=?2",
                params![batch.workspace_id, batch.peer_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let persisted_cursor = persisted_cursor.unwrap_or(0);
        if persisted_cursor != batch.expected_cursor {
            return Err(format!(
                "P2P cursor mismatch: expected {}, persisted {}",
                batch.expected_cursor, persisted_cursor
            ));
        }

        let mut report = P2pApplyReport::default();
        let mut affected = std::collections::BTreeSet::<(String, String)>::new();
        let mut affected_booking_ids = std::collections::BTreeSet::<String>::new();
        let mut affected_resource_ids = std::collections::BTreeSet::<String>::new();
        for event in batch.events {
            if database_p2p::append_received_event_in_transaction(&tx, event)? {
                report.appended_events += 1;
            }
            affected.insert((event.entity.clone(), event.entity_id.clone()));
            if event.entity == "booking" {
                affected_booking_ids.insert(event.entity_id.clone());
                if let Some(resource_id) = event
                    .payload
                    .as_ref()
                    .and_then(|payload| payload.get("resourceId"))
                    .and_then(serde_json::Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                {
                    affected_resource_ids.insert(resource_id.to_string());
                }
                let previous_resource: Option<String> = tx
                    .query_row(
                        "SELECT resource_id FROM bookings WHERE workspace_id=?1 AND id=?2",
                        params![batch.workspace_id, event.entity_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|error| error.to_string())?;
                if let Some(resource_id) = previous_resource {
                    affected_resource_ids.insert(resource_id);
                }
            }
        }

        for (entity, entity_id) in affected {
            let mut statement = tx
                .prepare(
                    "SELECT event_json FROM p2p_events
                     WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3
                     ORDER BY local_order",
                )
                .map_err(|e| e.to_string())?;
            let rows = statement
                .query_map(params![batch.workspace_id, entity, entity_id], |row| {
                    row.get::<_, String>(0)
                })
                .map_err(|e| e.to_string())?;
            let mut record_events = Vec::new();
            for row in rows {
                let raw = row.map_err(|e| e.to_string())?;
                record_events.push(serde_json::from_str::<P2pEvent>(&raw).map_err(|e| {
                    format!("stored P2P event is invalid; refusing projection update: {e}")
                })?);
            }
            drop(statement);

            let frontier = match record_state(&record_events) {
                P2pRecordState::Missing => continue,
                P2pRecordState::Conflict(frontier) => {
                    let json = serde_json::to_string(&frontier).map_err(|e| e.to_string())?;
                    tx.execute(
                        "INSERT INTO p2p_record_frontiers(
                           workspace_id,entity,entity_id,status,frontier_json,applied_event_id
                         ) VALUES (?1,?2,?3,'conflict',?4,NULL)
                         ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET
                           status='conflict', frontier_json=excluded.frontier_json,
                           applied_event_id=NULL, updated_at=CURRENT_TIMESTAMP",
                        params![batch.workspace_id, entity, entity_id, json],
                    )
                    .map_err(|e| e.to_string())?;
                    report.conflicts += 1;
                    continue;
                }
                P2pRecordState::Resolved(event) => event,
            };

            let pending_local: bool = tx
                .query_row(
                    "SELECT EXISTS(
                       SELECT 1 FROM outbox
                       WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3
                         AND status IN ('pending','failed','conflict')
                     )",
                    params![batch.workspace_id, entity, entity_id],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if pending_local {
                let json = serde_json::to_string(std::slice::from_ref(&frontier))
                    .map_err(|e| e.to_string())?;
                tx.execute(
                    "INSERT INTO p2p_record_frontiers(
                       workspace_id,entity,entity_id,status,frontier_json,applied_event_id
                     ) VALUES (?1,?2,?3,'blocked_pending_local',?4,NULL)
                     ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET
                       status='blocked_pending_local', frontier_json=excluded.frontier_json,
                       applied_event_id=NULL, updated_at=CURRENT_TIMESTAMP",
                    params![batch.workspace_id, entity, entity_id, json],
                )
                .map_err(|e| e.to_string())?;
                report.blocked_by_pending_local += 1;
                continue;
            }

            let already_applied: Option<String> = tx
                .query_row(
                    "SELECT applied_event_id FROM p2p_record_frontiers
                     WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3 AND status='resolved'",
                    params![batch.workspace_id, entity, entity_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if already_applied.as_deref() != Some(frontier.event_id.as_str())
                && apply_p2p_event_projection(&tx, &frontier)?
            {
                report.applied_records += 1;
            }
            let json = serde_json::to_string(std::slice::from_ref(&frontier))
                .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO p2p_record_frontiers(
                   workspace_id,entity,entity_id,status,frontier_json,applied_event_id
                 ) VALUES (?1,?2,?3,'resolved',?4,?5)
                 ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET
                   status='resolved', frontier_json=excluded.frontier_json,
                   applied_event_id=excluded.applied_event_id, updated_at=CURRENT_TIMESTAMP",
                params![
                    batch.workspace_id,
                    entity,
                    entity_id,
                    json,
                    frontier.event_id
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        reconcile_booking_conflicts_in_transaction(
            &tx,
            batch.workspace_id,
            &affected_booking_ids,
            &affected_resource_ids,
        )?;
        apply_booking_conflict_resolutions_in_transaction(&tx, batch.workspace_id)?;

        if repair_range.is_none() {
            tx.execute(
                "INSERT INTO p2p_peer_cursors(workspace_id,peer_id,cursor)
                 VALUES (?1,?2,?3)
                 ON CONFLICT(workspace_id,peer_id) DO UPDATE SET
                   cursor=excluded.cursor, updated_at=CURRENT_TIMESTAMP",
                params![batch.workspace_id, batch.peer_id, batch.next_cursor],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(report)
    }

    /// List durable cross-booking conflicts for one workspace, newest first.
    pub fn list_p2p_booking_conflicts(
        &self,
        workspace_id: &str,
        status: Option<&str>,
        limit: u32,
    ) -> Result<Vec<BookingConflictSnapshot>, String> {
        if workspace_id.trim().is_empty() {
            return Err("P2P booking conflict workspace is required.".into());
        }
        if status.is_some_and(|value| {
            !matches!(value, "pending" | "resolved" | "rejected" | "superseded")
        }) {
            return Err("Unsupported P2P booking conflict status.".into());
        }
        let limit = limit.clamp(1, 1_000);
        let mut statement = self
            .connection
            .prepare(
                "SELECT snapshot_json FROM p2p_booking_conflicts
             WHERE workspace_id=?1 AND (?2 IS NULL OR status=?2)
             ORDER BY detected_at DESC, conflict_id ASC LIMIT ?3",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![workspace_id, status, limit], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|error| error.to_string())?;
        let mut conflicts = Vec::new();
        for row in rows {
            let json = row.map_err(|error| error.to_string())?;
            conflicts.push(serde_json::from_str(&json).map_err(|error| {
                format!("Stored P2P booking conflict snapshot is invalid: {error}")
            })?);
        }
        Ok(conflicts)
    }

    /// Resolve a durable booking conflict locally. Every cancellation projection,
    /// Outbox row, immutable P2P event, decision event and conflict snapshot update
    /// is committed by one SQLite transaction.
    pub fn resolve_p2p_booking_conflict(
        &mut self,
        command: BookingConflictResolutionCommand<'_>,
    ) -> Result<BookingConflictSnapshot, String> {
        let BookingConflictResolutionCommand {
            workspace_id,
            conflict_id,
            decision,
            chosen_booking_id,
            node_id,
            actor_id,
            reason,
            resolved_at,
        } = command;
        if workspace_id.trim().is_empty()
            || conflict_id.trim().is_empty()
            || node_id.trim().is_empty()
            || actor_id.trim().is_empty()
            || reason.trim().is_empty()
            || reason.chars().count() > 1000
            || resolved_at.trim().is_empty()
        {
            return Err(
                "Workspace, conflict, node, actor, reason and timestamp are required.".into(),
            );
        }
        if !matches!(decision, "keep_booking" | "reject_both") {
            return Err("Unsupported booking conflict decision.".into());
        }
        if decision == "keep_booking" && chosen_booking_id.is_none_or(|id| id.trim().is_empty()) {
            return Err("keep_booking requires a selected booking.".into());
        }
        if decision == "reject_both" && chosen_booking_id.is_some() {
            return Err("reject_both cannot select a booking.".into());
        }

        let tx = self
            .connection
            .transaction()
            .map_err(|error| error.to_string())?;
        ensure_workspace_exists(&tx, workspace_id)?;
        let stored: Option<(String, String)> = tx
            .query_row(
                "SELECT status,snapshot_json FROM p2p_booking_conflicts
                 WHERE workspace_id=?1 AND conflict_id=?2",
                params![workspace_id, conflict_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let Some((stored_status, snapshot_json)) = stored else {
            return Err("Booking conflict was not found in this workspace.".into());
        };
        if stored_status != "pending" {
            return Err("Booking conflict has already been resolved or superseded.".into());
        }
        let conflict: BookingConflictSnapshot =
            serde_json::from_str(&snapshot_json).map_err(|error| error.to_string())?;
        if conflict.workspace_id != workspace_id
            || conflict.id != conflict_id
            || conflict.status != "pending"
        {
            return Err("Stored booking conflict snapshot does not match its registry key.".into());
        }
        if decision == "keep_booking"
            && chosen_booking_id != Some(conflict.first_booking_id.as_str())
            && chosen_booking_id != Some(conflict.second_booking_id.as_str())
        {
            return Err("Selected booking is not part of this conflict.".into());
        }

        let source_pairs = [
            (&conflict.first_event_id, &conflict.first_booking_id),
            (&conflict.second_event_id, &conflict.second_booking_id),
        ];
        for (source_id, booking_id) in source_pairs {
            let raw: Option<String> = tx
                .query_row(
                    "SELECT event_json FROM p2p_events WHERE workspace_id=?1 AND event_id=?2",
                    params![workspace_id, source_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some(raw) = raw else {
                return Err("Both immutable source booking events must be present.".into());
            };
            let source: P2pEvent = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
            if source.workspace_id != workspace_id
                || source.event_id != *source_id
                || source.entity != "booking"
                || source.entity_id != *booking_id
                || source.operation != P2pOperation::Upsert
            {
                return Err("Conflict source event does not match its booking identity.".into());
            }
            let frontier: Option<(String, String)> = tx
                .query_row(
                    "SELECT status,frontier_json FROM p2p_record_frontiers
                     WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
                    params![workspace_id, booking_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some((status, frontier_json)) = frontier else {
                return Err("Source booking frontier is unavailable.".into());
            };
            let frontier_events: Vec<P2pEvent> =
                serde_json::from_str(&frontier_json).map_err(|error| error.to_string())?;
            if status != "resolved"
                || !frontier_events
                    .iter()
                    .any(|event| event.event_id == *source_id)
            {
                return Err("Source booking is no longer the resolved booking frontier.".into());
            }
        }

        let bookings_to_cancel = if decision == "reject_both" {
            vec![
                conflict.first_booking_id.clone(),
                conflict.second_booking_id.clone(),
            ]
        } else {
            vec![
                if chosen_booking_id == Some(conflict.first_booking_id.as_str()) {
                    conflict.second_booking_id.clone()
                } else {
                    conflict.first_booking_id.clone()
                },
            ]
        };
        let mut cancellation_event_ids = Vec::with_capacity(bookings_to_cancel.len());

        for booking_id in &bookings_to_cancel {
            let frontier: Option<(String, String)> = tx
                .query_row(
                    "SELECT status,frontier_json FROM p2p_record_frontiers
                     WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
                    params![workspace_id, booking_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some((frontier_status, frontier_json)) = frontier else {
                return Err(format!("Booking {booking_id} has no durable P2P frontier."));
            };
            if frontier_status != "resolved" {
                return Err(format!(
                    "Booking {booking_id} has an unresolved P2P frontier."
                ));
            }
            let frontier_events: Vec<P2pEvent> =
                serde_json::from_str(&frontier_json).map_err(|error| error.to_string())?;

            let current: Option<(i64, i64, String)> = tx
                .query_row(
                    "SELECT version,server_version,payload FROM bookings
                     WHERE workspace_id=?1 AND id=?2",
                    params![workspace_id, booking_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some((current_version, server_version, payload_json)) = current else {
                return Err(format!(
                    "Booking {booking_id} is unavailable in this workspace; resolution was not applied."
                ));
            };
            let mut payload: serde_json::Value =
                serde_json::from_str(&payload_json).map_err(|error| error.to_string())?;
            if payload.get("id").and_then(serde_json::Value::as_str) != Some(booking_id) {
                return Err(format!(
                    "Booking {booking_id} has an inconsistent stored payload."
                ));
            }
            let current_status = payload
                .get("status")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| format!("Booking {booking_id} has no valid status."))?;

            if current_status == "cancelled" {
                let existing = frontier_events.iter().find(|event| {
                    event.entity == "booking"
                        && event.entity_id == *booking_id
                        && event.operation == P2pOperation::Upsert
                        && event
                            .payload
                            .as_ref()
                            .and_then(|value| value.get("status"))
                            .and_then(serde_json::Value::as_str)
                            == Some("cancelled")
                        && event
                            .payload
                            .as_ref()
                            .and_then(|value| value.get("p2pConflictResolutionId"))
                            .and_then(serde_json::Value::as_str)
                            == Some(conflict_id)
                });
                let Some(existing) = existing else {
                    return Err(format!(
                        "Booking {booking_id} is cancelled without a durable cancellation event."
                    ));
                };
                cancellation_event_ids.push(existing.event_id.clone());
                continue;
            }

            let version = current_version
                .checked_add(1)
                .ok_or_else(|| format!("Booking {booking_id} version overflow."))?;
            payload["status"] = serde_json::Value::String("cancelled".into());
            payload["syncVersion"] = serde_json::json!(version);
            let mut event_payload = payload.clone();
            event_payload["p2pConflictResolutionId"] = serde_json::json!(conflict_id);
            let cancelled_payload =
                serde_json::to_string(&payload).map_err(|error| error.to_string())?;
            tx.execute(
                "UPDATE bookings SET payload=?3,version=?4,updated_at=CURRENT_TIMESTAMP
                 WHERE workspace_id=?1 AND id=?2",
                params![workspace_id, booking_id, cancelled_payload, version],
            )
            .map_err(|error| format!("Could not persist booking cancellation: {error}"))?;
            tx.execute(
                "INSERT INTO outbox(
                   id,idempotency_key,workspace_id,entity,entity_id,operation,version,
                   base_server_version,payload
                 ) VALUES (?1,?2,?3,'booking',?4,'upsert',?5,?6,?7)",
                params![
                    Uuid::new_v4().to_string(),
                    format!("p2p-conflict-resolution:{conflict_id}:{booking_id}"),
                    workspace_id,
                    booking_id,
                    version,
                    server_version,
                    cancelled_payload
                ],
            )
            .map_err(|error| format!("Could not persist booking cancellation Outbox: {error}"))?;
            let cancellation = database_p2p::create_local_event_in_transaction(
                &tx,
                NewP2pEvent {
                    workspace_id,
                    node_id,
                    entity: "booking",
                    entity_id: booking_id,
                    operation: P2pOperation::Upsert,
                    payload: Some(event_payload),
                    created_at: resolved_at,
                },
            )?;
            cancellation_event_ids.push(cancellation.event_id);
        }

        let decision_payload = serde_json::json!({
            "id": conflict.id,
            "conflictId": conflict.id,
            "decision": decision,
            "chosenBookingId": chosen_booking_id,
            "actorNodeId": node_id,
            "actorId": actor_id,
            "reason": reason.trim(),
            "resolvedAt": resolved_at,
            "sourceEventIds": [conflict.first_event_id, conflict.second_event_id],
            "cancellationEventIds": cancellation_event_ids,
            "cancelledBookingIds": bookings_to_cancel
        });
        database_p2p::create_local_event_in_transaction(
            &tx,
            NewP2pEvent {
                workspace_id,
                node_id,
                entity: "booking_conflict",
                entity_id: conflict_id,
                operation: P2pOperation::Upsert,
                payload: Some(decision_payload),
                created_at: resolved_at,
            },
        )?;
        apply_booking_conflict_resolutions_in_transaction(&tx, workspace_id)?;

        let resolved_json: String = tx
            .query_row(
                "SELECT snapshot_json FROM p2p_booking_conflicts
                 WHERE workspace_id=?1 AND conflict_id=?2 AND status=?3",
                params![
                    workspace_id,
                    conflict_id,
                    if decision == "keep_booking" {
                        "resolved"
                    } else {
                        "rejected"
                    }
                ],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .ok_or_else(|| {
                "Booking conflict resolution did not reach a terminal state.".to_string()
            })?;
        let resolved: BookingConflictSnapshot =
            serde_json::from_str(&resolved_json).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(resolved)
    }

    pub fn get_booking(
        &self,
        workspace_id: &str,
        booking_id: &str,
    ) -> rusqlite::Result<Option<Booking>> {
        let payload: Option<String> = self
            .connection
            .query_row(
                "SELECT payload FROM bookings WHERE workspace_id=?1 AND id=?2",
                params![workspace_id, booking_id],
                |row| row.get(0),
            )
            .optional()?;
        payload
            .map(|value| {
                serde_json::from_str(&value).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })
            })
            .transpose()
    }

    pub fn list_bookings(
        &self,
        workspace_id: &str,
        offset: u32,
        limit: u32,
    ) -> rusqlite::Result<Vec<Booking>> {
        let mut statement = self.connection.prepare(
            "SELECT payload FROM bookings WHERE workspace_id=?1 ORDER BY COALESCE(json_extract(payload, '$.startDate'), json_extract(payload, '$.start_date')), id LIMIT ?2 OFFSET ?3"
        )?;
        let rows = statement.query_map(params![workspace_id, limit.min(500), offset], |row| {
            let payload: String = row.get(0)?;
            serde_json::from_str(&payload).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })
        })?;
        rows.collect()
    }

    pub fn mark_outbox_synced(
        &self,
        workspace_id: &str,
        outbox_id: &str,
    ) -> rusqlite::Result<bool> {
        let changed = self.connection.execute(
            "UPDATE outbox SET status='synced', last_error=NULL WHERE workspace_id=?1 AND id=?2 AND status IN ('pending','failed')",
            params![workspace_id, outbox_id],
        )?;
        Ok(changed == 1)
    }

    pub fn mark_outbox_failed(
        &self,
        workspace_id: &str,
        outbox_id: &str,
        error: &str,
    ) -> rusqlite::Result<bool> {
        let safe_error: String = error.chars().take(1024).collect();
        let changed = self.connection.execute(
            "UPDATE outbox SET status='failed', attempts=attempts+1, last_error=?3,
             next_attempt_at=datetime('now', '+' || MIN(21600, (30 * (1 << MIN(attempts, 10)))) || ' seconds')
             WHERE workspace_id=?1 AND id=?2 AND status IN ('pending','failed')",
            params![workspace_id, outbox_id, safe_error],
        )?;
        Ok(changed == 1)
    }

    pub fn mark_outbox_conflict(
        &self,
        workspace_id: &str,
        outbox_id: &str,
        reason: &str,
    ) -> rusqlite::Result<bool> {
        let changed = self.connection.execute(
            "UPDATE outbox SET status='conflict', last_error=?3
             WHERE workspace_id=?1 AND id=?2 AND status IN ('pending','failed')",
            params![
                workspace_id,
                outbox_id,
                reason.chars().take(1024).collect::<String>()
            ],
        )?;
        Ok(changed == 1)
    }

    /// Commits a local acknowledgement only after the caller has validated a server response.
    /// Newer queued mutations for the same entity are rebased onto this server version.
    pub fn acknowledge_outbox(
        &self,
        workspace_id: &str,
        outbox_id: &str,
        server_version: i64,
    ) -> rusqlite::Result<bool> {
        if server_version < 0 {
            return Err(rusqlite::Error::InvalidParameterName(
                "server_version cannot be negative".into(),
            ));
        }
        let tx = self.connection.unchecked_transaction()?;
        let entry: Option<(String, String, i64)> = tx
            .query_row(
                "SELECT entity,entity_id,version FROM outbox
                 WHERE workspace_id=?1 AND id=?2 AND status IN ('pending','failed')",
                params![workspace_id, outbox_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((entity, entity_id, local_version)) = entry else {
            tx.rollback()?;
            return Ok(false);
        };
        let changed = tx.execute(
            "UPDATE outbox SET status='synced', last_error=NULL
             WHERE workspace_id=?1 AND id=?2 AND status IN ('pending','failed')",
            params![workspace_id, outbox_id],
        )?;
        if changed != 1 {
            tx.rollback()?;
            return Ok(false);
        }
        if entity == "booking" {
            tx.execute(
                "UPDATE bookings SET server_version=?3
                 WHERE workspace_id=?1 AND id=?2",
                params![workspace_id, entity_id, server_version],
            )?;
            tx.execute(
                "UPDATE tombstones SET server_version=?3
                 WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
                params![workspace_id, entity_id, server_version],
            )?;
            tx.execute(
                "UPDATE outbox SET base_server_version=?4
                 WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2
                   AND version>?3 AND status IN ('pending','failed')",
                params![workspace_id, entity_id, local_version, server_version],
            )?;
        }
        reconcile_p2p_frontier_in_transaction(&tx, workspace_id, &entity, &entity_id)
            .map_err(rusqlite::Error::InvalidParameterName)?;
        tx.commit()?;
        Ok(true)
    }

    pub fn retry_outbox(&self, workspace_id: &str, outbox_id: &str) -> rusqlite::Result<bool> {
        let changed = self.connection.execute(
            "UPDATE outbox SET status='pending', next_attempt_at=CURRENT_TIMESTAMP, last_error=NULL
             WHERE workspace_id=?1 AND id=?2 AND status='failed'",
            params![workspace_id, outbox_id],
        )?;
        Ok(changed == 1)
    }

    pub fn pending_outbox(
        &self,
        workspace_id: &str,
        limit: u32,
    ) -> rusqlite::Result<Vec<OutboxEntry>> {
        let mut statement = self.connection.prepare(
            "SELECT id,idempotency_key,workspace_id,entity,entity_id,operation,version,payload,status,attempts,created_at,next_attempt_at,last_error,base_server_version
             FROM outbox
             WHERE workspace_id=?1
               AND status IN ('pending','failed')
               AND next_attempt_at<=CURRENT_TIMESTAMP
             ORDER BY rowid
             LIMIT ?2"
        )?;
        let rows = statement.query_map(params![workspace_id, limit.min(500)], |row| {
            Ok(OutboxEntry {
                id: row.get(0)?,
                idempotency_key: row.get(1)?,
                workspace_id: row.get(2)?,
                entity: row.get(3)?,
                entity_id: row.get(4)?,
                operation: row.get(5)?,
                version: row.get(6)?,
                payload: row.get(7)?,
                status: row.get(8)?,
                attempts: row.get(9)?,
                created_at: row.get(10)?,
                next_attempt_at: row.get(11)?,
                last_error: row.get(12)?,
                base_server_version: row.get(13)?,
            })
        })?;
        rows.collect()
    }

    pub fn outbox_stats(&self, workspace_id: &str) -> rusqlite::Result<OutboxStats> {
        let (pending, failed, conflict, synced): (u64, u64, u64, u64) = self.connection.query_row(
            "SELECT
                COALESCE(SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN status='conflict' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN status='synced' THEN 1 ELSE 0 END), 0)
             FROM outbox WHERE workspace_id=?1",
            params![workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
        Ok(OutboxStats {
            pending,
            failed,
            conflict,
            synced,
        })
    }

    pub fn sync_cursor(
        &self,
        workspace_id: &str,
        entity: &str,
    ) -> rusqlite::Result<Option<SyncCursor>> {
        self.connection
            .query_row(
                "SELECT updated_at,entity_id,server_version FROM sync_cursors
                 WHERE workspace_id=?1 AND entity=?2",
                params![workspace_id, entity],
                |row| {
                    Ok(SyncCursor {
                        updated_at: row.get(0)?,
                        entity_id: row.get(1)?,
                        server_version: row.get(2)?,
                    })
                },
            )
            .optional()
    }

    /// Cursor updates are monotonic. A replayed or out-of-order page cannot move
    /// the incremental pull position backwards.
    pub fn store_sync_cursor(
        &self,
        workspace_id: &str,
        entity: &str,
        updated_at: &str,
        entity_id: &str,
        server_version: i64,
    ) -> rusqlite::Result<()> {
        self.connection.execute(
            "INSERT INTO sync_cursors(workspace_id,entity,updated_at,entity_id,server_version)
             VALUES (?1,?2,?3,?4,?5)
             ON CONFLICT(workspace_id,entity) DO UPDATE SET
               updated_at=excluded.updated_at,
               entity_id=excluded.entity_id,
               server_version=excluded.server_version
             WHERE excluded.updated_at > sync_cursors.updated_at
                OR (excluded.updated_at = sync_cursors.updated_at
                    AND excluded.entity_id > sync_cursors.entity_id)
                OR (excluded.updated_at = sync_cursors.updated_at
                    AND excluded.entity_id = sync_cursors.entity_id
                    AND excluded.server_version > sync_cursors.server_version)",
            params![workspace_id, entity, updated_at, entity_id, server_version],
        )?;
        Ok(())
    }

    /// Merge one authenticated remote row without overwriting local Outbox work
    /// or resurrecting a local tombstone. The caller validates the remote tenant
    /// identity before invoking this method.
    pub fn apply_remote_booking(
        &self,
        workspace_id: &str,
        booking: &Booking,
        server_version: i64,
        deleted_at: Option<&str>,
    ) -> Result<RemoteBookingApply, String> {
        if server_version <= 0 {
            return Err("Remote booking server_version must be positive.".into());
        }
        if booking.id.trim().is_empty() {
            return Err("Remote booking ID is required.".into());
        }
        let payload = if deleted_at.is_none() {
            Some(serde_json::to_string(booking).map_err(|error| error.to_string())?)
        } else {
            None
        };
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        ensure_workspace_exists(&tx, workspace_id)?;

        let has_local_outbox: bool = tx
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM outbox
                   WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2
                     AND status IN ('pending','failed','conflict')
                 )",
                params![workspace_id, booking.id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if has_local_outbox {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(RemoteBookingApply::SkippedPending);
        }

        let local_booking: Option<(i64, i64)> = tx
            .query_row(
                "SELECT version,server_version FROM bookings WHERE workspace_id=?1 AND id=?2",
                params![workspace_id, booking.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let local_tombstone: Option<(i64, i64)> = tx
            .query_row(
                "SELECT version,server_version FROM tombstones
                 WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
                params![workspace_id, booking.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        if deleted_at.is_none() && local_tombstone.is_some() {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(RemoteBookingApply::SkippedTombstone);
        }

        let current_server_version = local_booking
            .map(|(_, version)| version)
            .unwrap_or(0)
            .max(local_tombstone.map(|(_, version)| version).unwrap_or(0));
        if server_version <= current_server_version {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(RemoteBookingApply::Stale);
        }

        if let Some(deleted_at) = deleted_at {
            let local_version = local_booking
                .map(|(version, _)| version)
                .unwrap_or(0)
                .max(local_tombstone.map(|(version, _)| version).unwrap_or(0))
                + 1;
            tx.execute(
                "DELETE FROM bookings WHERE workspace_id=?1 AND id=?2",
                params![workspace_id, booking.id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO tombstones(workspace_id,entity,entity_id,version,server_version,deleted_at)
                 VALUES (?1,'booking',?2,?3,?4,?5)
                 ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET
                   version=excluded.version,
                   server_version=excluded.server_version,
                   deleted_at=excluded.deleted_at",
                params![workspace_id, booking.id, local_version, server_version, deleted_at],
            )
            .map_err(|e| e.to_string())?;
        } else {
            let payload = payload
                .as_deref()
                .expect("live remote row payload was serialized");
            let local_version = local_booking
                .map(|(version, _)| version)
                .unwrap_or(1)
                .max(1);
            tx.execute(
                "INSERT INTO bookings(workspace_id,id,resource_id,payload,version,updated_at,server_version)
                 VALUES (?1,?2,?3,?4,?5,CURRENT_TIMESTAMP,?6)
                 ON CONFLICT(workspace_id,id) DO UPDATE SET
                   resource_id=excluded.resource_id,
                   payload=excluded.payload,
                   version=MAX(bookings.version,excluded.version),
                   updated_at=CURRENT_TIMESTAMP,
                   server_version=excluded.server_version",
                params![
                    workspace_id,
                    booking.id,
                    booking.resource_id,
                    payload,
                    local_version,
                    server_version
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        tx.commit().map_err(|e| e.to_string())?;
        Ok(RemoteBookingApply::Applied)
    }
}

fn load_booking_events_for_conflict(
    tx: &Transaction<'_>,
    workspace_id: &str,
    booking_id: &str,
) -> Result<Vec<P2pEvent>, String> {
    let mut statement = tx
        .prepare(
            "SELECT event_json FROM p2p_events
         WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2
         ORDER BY local_order",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(params![workspace_id, booking_id], |row| {
            row.get::<_, String>(0)
        })
        .map_err(|error| error.to_string())?;
    let mut events = Vec::new();
    for row in rows {
        let json = row.map_err(|error| error.to_string())?;
        events.push(serde_json::from_str(&json).map_err(|error| {
            format!(
                "Stored P2P booking event is invalid; refusing conflict reconciliation: {error}"
            )
        })?);
    }
    Ok(events)
}

/// Detect and persist business-level booking overlaps inside the inbound batch transaction.
/// This registry is intentionally separate from per-record causal frontiers.
fn reconcile_booking_conflicts_in_transaction(
    tx: &Transaction<'_>,
    workspace_id: &str,
    affected_booking_ids: &std::collections::BTreeSet<String>,
    affected_resource_ids: &std::collections::BTreeSet<String>,
) -> Result<(), String> {
    if affected_booking_ids.is_empty() && affected_resource_ids.is_empty() {
        return Ok(());
    }

    let mut resource_ids = affected_resource_ids.clone();
    for booking_id in affected_booking_ids {
        let current_resource: Option<String> = tx
            .query_row(
                "SELECT resource_id FROM bookings WHERE workspace_id=?1 AND id=?2",
                params![workspace_id, booking_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        if let Some(resource_id) = current_resource {
            resource_ids.insert(resource_id);
        }
    }

    let mut booking_ids = affected_booking_ids.clone();
    for resource_id in &resource_ids {
        let mut statement = tx
            .prepare("SELECT id FROM bookings WHERE workspace_id=?1 AND resource_id=?2 ORDER BY id")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![workspace_id, resource_id], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|error| error.to_string())?;
        for row in rows {
            booking_ids.insert(row.map_err(|error| error.to_string())?);
        }
    }

    let mut current_events = Vec::new();
    for booking_id in &booking_ids {
        current_events.extend(load_booking_events_for_conflict(
            tx,
            workspace_id,
            booking_id,
        )?);
    }
    if current_events.is_empty() {
        return Ok(());
    }

    let detected_at: String = tx
        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })
        .map_err(|error| error.to_string())?;
    let detected = detect_p2p_booking_conflicts(&current_events, &detected_at);
    for conflict in detected {
        let snapshot_json = serde_json::to_string(&conflict).map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT INTO p2p_booking_conflicts(
               workspace_id,conflict_id,resource_id,first_booking_id,second_booking_id,
               first_event_id,second_event_id,start_at,end_at,detected_at,status,snapshot_json
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
             ON CONFLICT(workspace_id,conflict_id) DO NOTHING",
            params![
                conflict.workspace_id,
                conflict.id,
                conflict.resource_id,
                conflict.first_booking_id,
                conflict.second_booking_id,
                conflict.first_event_id,
                conflict.second_event_id,
                conflict.start_at,
                conflict.end_at,
                conflict.detected_at,
                conflict.status,
                snapshot_json
            ],
        )
        .map_err(|error| format!("Could not persist P2P booking conflict: {error}"))?;
    }

    let mut statement = tx
        .prepare(
            "SELECT snapshot_json FROM p2p_booking_conflicts
         WHERE workspace_id=?1 AND status='pending'",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(params![workspace_id], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    let mut pending = Vec::new();
    for row in rows {
        let json = row.map_err(|error| error.to_string())?;
        let conflict: BookingConflictSnapshot = serde_json::from_str(&json)
            .map_err(|error| format!("Stored P2P booking conflict is invalid: {error}"))?;
        if resource_ids.contains(&conflict.resource_id)
            || booking_ids.contains(&conflict.first_booking_id)
            || booking_ids.contains(&conflict.second_booking_id)
        {
            pending.push(conflict);
        }
    }
    drop(statement);

    let superseded_at: String = tx
        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })
        .map_err(|error| error.to_string())?;
    for mut conflict in pending {
        // Cancellation events that belong to an explicit resolution supersede
        // the source booking frontiers. Do not supersede the conflict snapshot
        // before its immutable decision event has passed prerequisite checks.
        let has_resolution_event: bool = tx
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM p2p_events
                   WHERE workspace_id=?1 AND entity='booking_conflict' AND entity_id=?2
                 )",
                params![workspace_id, conflict.id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if has_resolution_event {
            continue;
        }
        let mut pair_events =
            load_booking_events_for_conflict(tx, workspace_id, &conflict.first_booking_id)?;
        pair_events.extend(load_booking_events_for_conflict(
            tx,
            workspace_id,
            &conflict.second_booking_id,
        )?);
        let has_resolution_marker = pair_events.iter().any(|event| {
            event.operation == P2pOperation::Upsert
                && event
                    .payload
                    .as_ref()
                    .and_then(|value| value.get("status"))
                    .and_then(serde_json::Value::as_str)
                    == Some("cancelled")
                && event
                    .payload
                    .as_ref()
                    .and_then(|value| value.get("p2pConflictResolutionId"))
                    .and_then(serde_json::Value::as_str)
                    == Some(conflict.id.as_str())
        });
        if has_resolution_marker || !is_booking_conflict_superseded(&conflict, &pair_events) {
            continue;
        }
        // Causal frontiers are per booking record. A later event for the
        // second booking may causally include the first booking's event in its
        // workspace clock; it must not erase that independent booking frontier.
        let first_events = pair_events
            .iter()
            .filter(|event| event.entity_id == conflict.first_booking_id)
            .cloned()
            .collect::<Vec<_>>();
        let second_events = pair_events
            .iter()
            .filter(|event| event.entity_id == conflict.second_booking_id)
            .cloned()
            .collect::<Vec<_>>();
        let mut replacement_ids = maximal_events(&first_events)
            .into_iter()
            .chain(maximal_events(&second_events))
            .map(|event| event.event_id)
            .collect::<Vec<_>>();
        replacement_ids.sort();
        conflict.status = "superseded".into();
        conflict.superseded_at = Some(superseded_at.clone());
        conflict.superseded_by_event_ids = Some(replacement_ids);
        let snapshot_json = serde_json::to_string(&conflict).map_err(|error| error.to_string())?;
        tx.execute(
            "UPDATE p2p_booking_conflicts
             SET status='superseded', snapshot_json=?3, updated_at=CURRENT_TIMESTAMP
             WHERE workspace_id=?1 AND conflict_id=?2 AND status='pending'",
            params![workspace_id, conflict.id, snapshot_json],
        )
        .map_err(|error| format!("Could not supersede P2P booking conflict: {error}"))?;
    }
    Ok(())
}

fn event_clock_includes(event: &P2pEvent, referenced_event_id: &str) -> bool {
    let Some((node_id, sequence)) = referenced_event_id.rsplit_once(':') else {
        return false;
    };
    let Ok(sequence) = sequence.parse::<u64>() else {
        return false;
    };
    sequence > 0 && event.clock.get(node_id).copied().unwrap_or(0) >= sequence
}

/// Reconstruct a missing snapshot from the two immutable source events named
/// by a decision. This covers peers that receive source bookings, cancellations
/// and the decision in one transport page, where the final booking frontier no
/// longer exhibits the original overlap.
fn materialize_conflicts_for_received_decisions(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), String> {
    let mut statement = tx
        .prepare(
            "SELECT DISTINCT event.entity_id
             FROM p2p_events AS event
             WHERE event.workspace_id=?1
               AND event.entity='booking_conflict'
               AND NOT EXISTS (
                 SELECT 1 FROM p2p_booking_conflicts AS conflict
                 WHERE conflict.workspace_id=event.workspace_id
                   AND conflict.conflict_id=event.entity_id
               )
             ORDER BY event.entity_id
             LIMIT 1000",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(params![workspace_id], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    let mut conflict_ids = Vec::new();
    for row in rows {
        conflict_ids.push(row.map_err(|error| error.to_string())?);
    }
    drop(statement);

    for conflict_id in conflict_ids {
        let mut statement = tx
            .prepare(
                "SELECT event_json FROM p2p_events
                 WHERE workspace_id=?1 AND entity='booking_conflict' AND entity_id=?2
                 ORDER BY local_order",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![workspace_id, conflict_id], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|error| error.to_string())?;
        let mut decision_events = Vec::new();
        for row in rows {
            let json = row.map_err(|error| error.to_string())?;
            decision_events.push(
                serde_json::from_str::<P2pEvent>(&json)
                    .map_err(|error| format!("Stored P2P decision event is invalid: {error}"))?,
            );
        }
        drop(statement);

        let P2pRecordState::Resolved(decision) = record_state(&decision_events) else {
            continue;
        };
        if decision.operation != P2pOperation::Upsert {
            continue;
        }
        let Some(source_ids) = decision
            .payload
            .as_ref()
            .and_then(|value| value.get("sourceEventIds"))
            .and_then(serde_json::Value::as_array)
            .and_then(|values| {
                values
                    .iter()
                    .map(|value| value.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
            })
        else {
            continue;
        };
        if source_ids.len() != 2
            || source_ids
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
                != 2
        {
            continue;
        }

        let mut source_events = Vec::with_capacity(2);
        let mut valid_sources = true;
        for source_id in source_ids {
            let raw: Option<String> = tx
                .query_row(
                    "SELECT event_json FROM p2p_events
                     WHERE workspace_id=?1 AND event_id=?2",
                    params![workspace_id, source_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some(raw) = raw else {
                valid_sources = false;
                break;
            };
            let source: P2pEvent = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
            if source.workspace_id != workspace_id
                || source.entity != "booking"
                || source.operation != P2pOperation::Upsert
            {
                valid_sources = false;
                break;
            }
            source_events.push(source);
        }
        if !valid_sources {
            continue;
        }

        let detected = detect_p2p_booking_conflicts(&source_events, &decision.created_at);
        let Some(conflict) = detected.into_iter().find(|item| item.id == conflict_id) else {
            continue;
        };
        let snapshot_json = serde_json::to_string(&conflict).map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT OR IGNORE INTO p2p_booking_conflicts(
               workspace_id,conflict_id,resource_id,first_booking_id,second_booking_id,
               first_event_id,second_event_id,start_at,end_at,detected_at,status,snapshot_json
             ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![
                conflict.workspace_id,
                conflict.id,
                conflict.resource_id,
                conflict.first_booking_id,
                conflict.second_booking_id,
                conflict.first_event_id,
                conflict.second_event_id,
                conflict.start_at,
                conflict.end_at,
                conflict.detected_at,
                conflict.status,
                snapshot_json
            ],
        )
        .map_err(|error| format!("Could not reconstruct P2P booking conflict: {error}"))?;
    }
    Ok(())
}

fn apply_booking_conflict_resolutions_in_transaction(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), String> {
    materialize_conflicts_for_received_decisions(tx, workspace_id)?;

    let mut statement = tx
        .prepare(
            "SELECT snapshot_json FROM p2p_booking_conflicts
             WHERE workspace_id=?1 AND status='pending'
               AND EXISTS (
                 SELECT 1 FROM p2p_events
                 WHERE p2p_events.workspace_id=p2p_booking_conflicts.workspace_id
                   AND p2p_events.entity='booking_conflict'
                   AND p2p_events.entity_id=p2p_booking_conflicts.conflict_id
               )
             ORDER BY conflict_id",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(params![workspace_id], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    let mut conflicts = Vec::new();
    for row in rows {
        let json = row.map_err(|error| error.to_string())?;
        conflicts.push(
            serde_json::from_str::<BookingConflictSnapshot>(&json)
                .map_err(|error| format!("Stored P2P booking conflict is invalid: {error}"))?,
        );
    }
    drop(statement);

    for conflict in conflicts {
        let mut event_statement = tx
            .prepare(
                "SELECT event_json FROM p2p_events
                 WHERE workspace_id=?1 AND entity='booking_conflict' AND entity_id=?2
                 ORDER BY local_order",
            )
            .map_err(|error| error.to_string())?;
        let event_rows = event_statement
            .query_map(params![workspace_id, conflict.id], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|error| error.to_string())?;
        let mut resolution_events = Vec::new();
        for row in event_rows {
            let json = row.map_err(|error| error.to_string())?;
            resolution_events.push(
                serde_json::from_str::<P2pEvent>(&json)
                    .map_err(|error| format!("Stored P2P resolution event is invalid: {error}"))?,
            );
        }
        drop(event_statement);

        let P2pRecordState::Resolved(event) = record_state(&resolution_events) else {
            continue;
        };
        if event.operation != P2pOperation::Upsert {
            continue;
        }
        let Some(payload) = event
            .payload
            .as_ref()
            .and_then(serde_json::Value::as_object)
        else {
            continue;
        };

        let string_field = |name: &str| payload.get(name).and_then(serde_json::Value::as_str);
        let Some(reason) = string_field("reason") else {
            continue;
        };
        let Some(resolved_at) = string_field("resolvedAt") else {
            continue;
        };
        let Some(actor_node_id) = string_field("actorNodeId") else {
            continue;
        };
        let Some(decision) = string_field("decision") else {
            continue;
        };
        let chosen_booking_id = payload
            .get("chosenBookingId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);

        let expected_source_ids = [
            conflict.first_event_id.as_str(),
            conflict.second_event_id.as_str(),
        ]
        .into_iter()
        .collect::<std::collections::BTreeSet<_>>();
        let Some(source_ids) = payload
            .get("sourceEventIds")
            .and_then(serde_json::Value::as_array)
            .and_then(|values| {
                values
                    .iter()
                    .map(|value| value.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
            })
        else {
            continue;
        };
        let supplied_source_ids = source_ids
            .iter()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>();

        let expected_cancelled_ids = match decision {
            "keep_booking" => {
                let Some(chosen) = chosen_booking_id.as_deref() else {
                    continue;
                };
                if chosen != conflict.first_booking_id && chosen != conflict.second_booking_id {
                    continue;
                }
                [
                    conflict.first_booking_id.as_str(),
                    conflict.second_booking_id.as_str(),
                ]
                .into_iter()
                .filter(|id| *id != chosen)
                .collect::<std::collections::BTreeSet<_>>()
            }
            "reject_both" if payload.get("chosenBookingId") == Some(&serde_json::Value::Null) => [
                conflict.first_booking_id.as_str(),
                conflict.second_booking_id.as_str(),
            ]
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>(),
            _ => continue,
        };

        let Some(cancelled_ids) = payload
            .get("cancelledBookingIds")
            .and_then(serde_json::Value::as_array)
            .and_then(|values| {
                values
                    .iter()
                    .map(|value| value.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
            })
        else {
            continue;
        };
        let Some(cancellation_event_ids) = payload
            .get("cancellationEventIds")
            .and_then(serde_json::Value::as_array)
            .and_then(|values| {
                values
                    .iter()
                    .map(|value| value.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
            })
        else {
            continue;
        };

        let cancelled_set = cancelled_ids
            .iter()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>();
        let cancellation_set = cancellation_event_ids
            .iter()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>();
        if event.workspace_id != workspace_id
            || event.entity_id != conflict.id
            || actor_node_id != event.node_id
            || reason.trim().is_empty()
            || reason.len() > 1000
            || resolved_at.trim().is_empty()
            || string_field("id") != Some(conflict.id.as_str())
            || string_field("conflictId") != Some(conflict.id.as_str())
            || source_ids.len() != 2
            || supplied_source_ids != expected_source_ids
            || cancelled_ids.len() != expected_cancelled_ids.len()
            || cancelled_set.len() != cancelled_ids.len()
            || cancelled_set != expected_cancelled_ids
            || cancellation_event_ids.len() != expected_cancelled_ids.len()
            || cancellation_set.len() != cancellation_event_ids.len()
            || !source_ids.iter().all(|id| event_clock_includes(&event, id))
            || !cancellation_event_ids
                .iter()
                .all(|id| event_clock_includes(&event, id))
        {
            continue;
        }

        let source_pairs = [
            (&conflict.first_event_id, &conflict.first_booking_id),
            (&conflict.second_event_id, &conflict.second_booking_id),
        ];
        let mut source_valid = true;
        for (source_id, booking_id) in source_pairs {
            let raw: Option<String> = tx
                .query_row(
                    "SELECT event_json FROM p2p_events WHERE workspace_id=?1 AND event_id=?2",
                    params![workspace_id, source_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some(raw) = raw else {
                source_valid = false;
                break;
            };
            let source: P2pEvent = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
            if source.entity != "booking"
                || source.entity_id != *booking_id
                || source.operation != P2pOperation::Upsert
            {
                source_valid = false;
                break;
            }
        }
        if !source_valid {
            continue;
        }

        let mut prerequisites_ready = true;
        for (booking_id, cancellation_id) in cancelled_ids.iter().zip(cancellation_event_ids.iter())
        {
            let raw: Option<String> = tx
                .query_row(
                    "SELECT event_json FROM p2p_events WHERE workspace_id=?1 AND event_id=?2",
                    params![workspace_id, cancellation_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some(raw) = raw else {
                prerequisites_ready = false;
                break;
            };
            let cancellation: P2pEvent =
                serde_json::from_str(&raw).map_err(|error| error.to_string())?;
            if cancellation.workspace_id != workspace_id
                || cancellation.entity != "booking"
                || cancellation.entity_id != *booking_id
                || cancellation.operation != P2pOperation::Upsert
                || cancellation
                    .payload
                    .as_ref()
                    .and_then(|value| value.get("status"))
                    .and_then(serde_json::Value::as_str)
                    != Some("cancelled")
                || cancellation
                    .payload
                    .as_ref()
                    .and_then(|value| value.get("p2pConflictResolutionId"))
                    .and_then(serde_json::Value::as_str)
                    != Some(conflict.id.as_str())
            {
                prerequisites_ready = false;
                break;
            }

            let frontier: Option<(String, String)> = tx
                .query_row(
                    "SELECT status,frontier_json FROM p2p_record_frontiers
                     WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
                    params![workspace_id, booking_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some((status, frontier_json)) = frontier else {
                prerequisites_ready = false;
                break;
            };
            if status != "resolved" {
                prerequisites_ready = false;
                break;
            }
            let frontier_events: Vec<P2pEvent> =
                serde_json::from_str(&frontier_json).map_err(|error| error.to_string())?;
            if !frontier_events
                .iter()
                .any(|item| item.event_id == *cancellation_id)
            {
                prerequisites_ready = false;
                break;
            }

            let projected_payload: Option<String> = tx
                .query_row(
                    "SELECT payload FROM bookings WHERE workspace_id=?1 AND id=?2",
                    params![workspace_id, booking_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some(projected_payload) = projected_payload else {
                prerequisites_ready = false;
                break;
            };
            let projected: serde_json::Value =
                serde_json::from_str(&projected_payload).map_err(|error| error.to_string())?;
            if projected.get("status").and_then(serde_json::Value::as_str) != Some("cancelled") {
                prerequisites_ready = false;
                break;
            }
        }
        if !prerequisites_ready {
            continue;
        }

        let mut snapshot = conflict.clone();
        snapshot.status = if decision == "keep_booking" {
            "resolved"
        } else {
            "rejected"
        }
        .into();
        snapshot.resolution = Some(BookingConflictResolution {
            decision: decision.into(),
            chosen_booking_id,
            actor_node_id: event.node_id.clone(),
            reason: reason.into(),
            resolved_at: resolved_at.into(),
            event_id: event.event_id.clone(),
        });
        let snapshot_json = serde_json::to_string(&snapshot).map_err(|error| error.to_string())?;
        tx.execute(
            "UPDATE p2p_booking_conflicts
             SET status=?3,snapshot_json=?4,updated_at=CURRENT_TIMESTAMP
             WHERE workspace_id=?1 AND conflict_id=?2 AND status='pending'",
            params![workspace_id, conflict.id, snapshot.status, snapshot_json],
        )
        .map_err(|error| format!("Could not apply P2P booking conflict resolution: {error}"))?;
    }
    Ok(())
}

fn check_idempotency(
    tx: &Transaction<'_>,
    key: &str,
    workspace_id: &str,
    entity: &str,
    entity_id: &str,
    operation: &str,
    payload: Option<&str>,
) -> Result<bool, String> {
    let existing: Option<(String, String, String, String, Option<String>)> = tx.query_row(
        "SELECT workspace_id,entity,entity_id,operation,payload FROM outbox WHERE idempotency_key=?1",
        params![key],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    ).optional().map_err(|e| e.to_string())?;
    match existing {
        None => Ok(false),
        Some((ws, kind, id, op, body))
            if ws == workspace_id
                && kind == entity
                && id == entity_id
                && op == operation
                && body.as_deref() == payload =>
        {
            Ok(true)
        }
        Some(_) => Err("idempotency_key has already been used for a different mutation".into()),
    }
}

fn ensure_workspace_exists(tx: &Transaction<'_>, workspace_id: &str) -> Result<(), String> {
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id=?1)",
            params![workspace_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !exists {
        return Err(format!("workspace '{workspace_id}' does not exist"));
    }
    Ok(())
}

fn reconcile_p2p_frontier_in_transaction(
    tx: &Transaction<'_>,
    workspace_id: &str,
    entity: &str,
    entity_id: &str,
) -> Result<(), String> {
    let mut statement = tx
        .prepare(
            "SELECT event_json FROM p2p_events
             WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3
             ORDER BY local_order",
        )
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map(params![workspace_id, entity, entity_id], |row| {
            row.get::<_, String>(0)
        })
        .map_err(|e| e.to_string())?;
    let mut events = Vec::new();
    for row in rows {
        events.push(
            serde_json::from_str::<P2pEvent>(&row.map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?,
        );
    }
    drop(statement);

    match record_state(&events) {
        P2pRecordState::Missing => Ok(()),
        P2pRecordState::Conflict(frontier) => {
            let json = serde_json::to_string(&frontier).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO p2p_record_frontiers(
                   workspace_id,entity,entity_id,status,frontier_json,applied_event_id
                 ) VALUES (?1,?2,?3,'conflict',?4,NULL)
                 ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET
                   status='conflict', frontier_json=excluded.frontier_json,
                   applied_event_id=NULL, updated_at=CURRENT_TIMESTAMP",
                params![workspace_id, entity, entity_id, json],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        }
        P2pRecordState::Resolved(event) => {
            let pending: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM outbox
                     WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3
                       AND status IN ('pending','failed','conflict'))",
                    params![workspace_id, entity, entity_id],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if pending {
                return Ok(());
            }
            apply_p2p_event_projection(tx, &event)?;
            let json =
                serde_json::to_string(std::slice::from_ref(&event)).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO p2p_record_frontiers(
                   workspace_id,entity,entity_id,status,frontier_json,applied_event_id
                 ) VALUES (?1,?2,?3,'resolved',?4,?5)
                 ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET
                   status='resolved', frontier_json=excluded.frontier_json,
                   applied_event_id=excluded.applied_event_id, updated_at=CURRENT_TIMESTAMP",
                params![workspace_id, entity, entity_id, json, event.event_id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        }
    }
}

fn apply_p2p_event_projection(tx: &Transaction<'_>, event: &P2pEvent) -> Result<bool, String> {
    let workspace_id = event.workspace_id.as_str();
    let entity = event.entity.as_str();
    let entity_id = event.entity_id.as_str();

    if entity == "booking" {
        match event.operation {
            P2pOperation::Upsert => {
                let value = event
                    .payload
                    .as_ref()
                    .ok_or("booking upsert has no payload")?;
                let mut booking: Booking =
                    serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
                // Conflict-resolution markers belong to the immutable P2P event,
                // not to the business booking projection or its Supabase payload.
                booking.extra_fields.remove("p2pConflictResolutionId");
                if booking.id != entity_id {
                    return Err("P2P booking payload ID does not match event entity ID".into());
                }
                booking.normalize_occupants();
                booking.validate()?;
                let payload = serde_json::to_string(&booking).map_err(|e| e.to_string())?;
                let current: Option<String> = tx
                    .query_row(
                        "SELECT payload FROM bookings WHERE workspace_id=?1 AND id=?2",
                        params![workspace_id, entity_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                if current.as_deref() == Some(payload.as_str()) {
                    tx.execute(
                        "DELETE FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
                        params![workspace_id, entity_id],
                    )
                    .map_err(|e| e.to_string())?;
                    return Ok(false);
                }
                let version: i64 = tx
                    .query_row(
                        "SELECT COALESCE(MAX(version),0)+1 FROM (
                           SELECT version FROM bookings WHERE workspace_id=?1 AND id=?2
                           UNION ALL
                           SELECT version FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2
                         )",
                        params![workspace_id, entity_id],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                let server_version: i64 = tx
                    .query_row(
                        "SELECT COALESCE(
                           (SELECT server_version FROM bookings WHERE workspace_id=?1 AND id=?2),
                           (SELECT server_version FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2),
                           0
                         )",
                        params![workspace_id, entity_id],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                tx.execute(
                    "INSERT INTO bookings(workspace_id,id,resource_id,payload,version,updated_at,server_version)
                     VALUES (?1,?2,?3,?4,?5,?6,?7)
                     ON CONFLICT(workspace_id,id) DO UPDATE SET
                       resource_id=excluded.resource_id, payload=excluded.payload,
                       version=excluded.version, updated_at=excluded.updated_at",
                    params![workspace_id, entity_id, booking.resource_id, payload, version, event.created_at, server_version],
                )
                .map_err(|e| e.to_string())?;
                tx.execute(
                    "DELETE FROM tombstones WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
                    params![workspace_id, entity_id],
                )
                .map_err(|e| e.to_string())?;
                Ok(true)
            }
            P2pOperation::Delete => {
                let current: Option<(i64, i64)> = tx
                    .query_row(
                        "SELECT version, server_version FROM bookings WHERE workspace_id=?1 AND id=?2",
                        params![workspace_id, entity_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                let tombstone: Option<(i64, i64)> = tx
                    .query_row(
                        "SELECT version, server_version FROM tombstones
                         WHERE workspace_id=?1 AND entity='booking' AND entity_id=?2",
                        params![workspace_id, entity_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                if current.is_none() && tombstone.is_some() {
                    return Ok(false);
                }
                let version = current
                    .map(|row| row.0)
                    .unwrap_or(0)
                    .max(tombstone.map(|row| row.0).unwrap_or(0))
                    + 1;
                let server_version = current
                    .map(|row| row.1)
                    .or_else(|| tombstone.map(|row| row.1))
                    .unwrap_or(0);
                tx.execute(
                    "DELETE FROM bookings WHERE workspace_id=?1 AND id=?2",
                    params![workspace_id, entity_id],
                )
                .map_err(|e| e.to_string())?;
                tx.execute(
                    "INSERT INTO tombstones(workspace_id,entity,entity_id,version,server_version)
                     VALUES (?1,'booking',?2,?3,?4)
                     ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET
                       version=excluded.version, server_version=excluded.server_version,
                       deleted_at=CURRENT_TIMESTAMP",
                    params![workspace_id, entity_id, version, server_version],
                )
                .map_err(|e| e.to_string())?;
                Ok(true)
            }
        }
    } else {
        match event.operation {
            P2pOperation::Upsert => {
                let value = event
                    .payload
                    .as_ref()
                    .ok_or("entity upsert has no payload")?;
                if !value.is_object() {
                    return Err("P2P entity payload must be a JSON object".into());
                }
                let payload = serde_json::to_string(value).map_err(|e| e.to_string())?;
                let current: Option<String> = tx
                    .query_row(
                        "SELECT payload FROM entity_records WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3",
                        params![workspace_id, entity, entity_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                if current.as_deref() == Some(payload.as_str()) {
                    tx.execute(
                        "DELETE FROM tombstones WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3",
                        params![workspace_id, entity, entity_id],
                    )
                    .map_err(|e| e.to_string())?;
                    return Ok(false);
                }
                let version: i64 = tx
                    .query_row(
                        "SELECT COALESCE(MAX(version),0)+1 FROM (
                           SELECT version FROM entity_records WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3
                           UNION ALL
                           SELECT version FROM tombstones WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3
                         )",
                        params![workspace_id, entity, entity_id],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                tx.execute(
                    "INSERT INTO entity_records(workspace_id,entity,entity_id,payload,version,updated_at)
                     VALUES (?1,?2,?3,?4,?5,?6)
                     ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET
                       payload=excluded.payload, version=excluded.version, updated_at=excluded.updated_at",
                    params![workspace_id, entity, entity_id, payload, version, event.created_at],
                )
                .map_err(|e| e.to_string())?;
                tx.execute(
                    "DELETE FROM tombstones WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3",
                    params![workspace_id, entity, entity_id],
                )
                .map_err(|e| e.to_string())?;
                Ok(true)
            }
            P2pOperation::Delete => {
                let existing_version: Option<i64> = tx
                    .query_row(
                        "SELECT version FROM entity_records WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3",
                        params![workspace_id, entity, entity_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                let tombstone_version: Option<i64> = tx
                    .query_row(
                        "SELECT version FROM tombstones WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3",
                        params![workspace_id, entity, entity_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                if existing_version.is_none() && tombstone_version.is_some() {
                    return Ok(false);
                }
                let version = existing_version
                    .unwrap_or(0)
                    .max(tombstone_version.unwrap_or(0))
                    + 1;
                tx.execute(
                    "DELETE FROM entity_records WHERE workspace_id=?1 AND entity=?2 AND entity_id=?3",
                    params![workspace_id, entity, entity_id],
                )
                .map_err(|e| e.to_string())?;
                tx.execute(
                    "INSERT INTO tombstones(workspace_id,entity,entity_id,version,server_version)
                     VALUES (?1,?2,?3,?4,0)
                     ON CONFLICT(workspace_id,entity,entity_id) DO UPDATE SET
                       version=excluded.version, deleted_at=CURRENT_TIMESTAMP",
                    params![workspace_id, entity, entity_id, version],
                )
                .map_err(|e| e.to_string())?;
                Ok(true)
            }
        }
    }
}

#[cfg(test)]
mod migration_safety_tests {
    use super::*;

    #[test]
    fn pre_migration_backup_contains_committed_wal_data_and_passes_integrity_check() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("legacy.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection
            .pragma_update(None, "journal_mode", "WAL")
            .unwrap();
        connection
            .execute_batch(
                "CREATE TABLE legacy_records(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
                 INSERT INTO legacy_records(id,payload) VALUES ('r-1','preserve-me');",
            )
            .unwrap();

        connection
            .execute(
                "INSERT INTO legacy_records(id,payload) VALUES ('r-2','also-preserve-me')",
                [],
            )
            .unwrap();

        let backup_path = backup_before_migration_if_needed(&connection, &path)
            .unwrap()
            .expect("legacy database must be backed up before migration");
        let backup = Connection::open(&backup_path).unwrap();
        let payloads: Vec<String> = {
            let mut statement = backup
                .prepare("SELECT payload FROM legacy_records ORDER BY id")
                .unwrap();
            statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        let integrity: String = backup
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .unwrap();

        assert_eq!(payloads, vec!["preserve-me", "also-preserve-me"]);
        assert_eq!(
            user_table_row_counts(&connection).unwrap(),
            user_table_row_counts(&backup).unwrap()
        );
        assert_eq!(integrity, "ok");
        drop(backup);

        // Restore drill: copy the verified snapshot to a fresh database path,
        // reopen it, and prove that all rows remain readable.
        let restored_path = directory.path().join("restored.sqlite3");
        std::fs::copy(&backup_path, &restored_path).unwrap();
        let restored = Connection::open(restored_path).unwrap();
        let restored_payloads: Vec<String> = {
            let mut statement = restored
                .prepare("SELECT payload FROM legacy_records ORDER BY id")
                .unwrap();
            statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(restored_payloads, vec!["preserve-me", "also-preserve-me"]);
        assert_eq!(
            restored
                .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
    }

    #[test]
    fn newer_database_schema_is_never_downgraded_or_modified() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("future.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY);
                 INSERT INTO schema_migrations(version) VALUES (999);
                 CREATE TABLE protected_records(id TEXT PRIMARY KEY);
                 INSERT INTO protected_records(id) VALUES ('keep');",
            )
            .unwrap();

        assert!(backup_before_migration_if_needed(&connection, &path).is_err());
        let row_count: i64 = connection
            .query_row("SELECT COUNT(*) FROM protected_records", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(row_count, 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{Booking, BookingStatus};

    fn booking(id: &str) -> Booking {
        Booking {
            id: id.into(),
            resource_id: "room-101".into(),
            resource_name: "101".into(),
            sector: "hotel".into(),
            guest_name: "Guest".into(),
            guest_email: "g@example.test".into(),
            guest_phone: "".into(),
            start_date: "2026-11-21".into(),
            end_date: "2026-11-23".into(),
            status: BookingStatus::Confirmed,
            total_price: Some(10_000.0),
            payment_currency: Some("DZD".into()),
            payment_status: "pending".into(),
            ..Booking::default()
        }
    }

    fn database() -> PmsDatabase {
        let db = PmsDatabase::in_memory().unwrap();
        db.ensure_workspace("w-1", "user-1", "Workspace 1").unwrap();
        db.ensure_workspace("w-2", "user-2", "Workspace 2").unwrap();
        db
    }

    fn remote_event(
        node_id: &str,
        sequence: u64,
        clock: &[(&str, u64)],
        entity: &str,
        entity_id: &str,
        operation: crate::p2p::P2pOperation,
        payload: Option<serde_json::Value>,
    ) -> P2pEvent {
        P2pEvent {
            protocol_version: 1,
            event_id: format!("{node_id}:{sequence}"),
            node_id: node_id.into(),
            sequence,
            workspace_id: "w-1".into(),
            entity: entity.into(),
            entity_id: entity_id.into(),
            operation,
            payload,
            clock: clock
                .iter()
                .map(|(node, seq)| ((*node).into(), *seq))
                .collect(),
            created_at: "2026-11-23T09:00:00Z".into(),
        }
    }

    fn overlapping_booking(id: &str) -> Booking {
        let mut value = booking(id);
        value.start_date = "2026-11-21".into();
        value.end_date = "2026-11-24".into();
        value
    }

    fn seed_authenticated_membership(
        db: &PmsDatabase,
        local_key: &[u8; 65],
        peer_key: &[u8; 65],
        frontier: &[u8; 32],
    ) {
        db.connection
            .execute(
                "INSERT INTO membership_anchors(
                   workspace_id,establishment_id,owner_device_id,owner_public_key,anchor_source
                 ) VALUES ('w-1','hotel',?1,?2,'local_creation')",
                params![b"local-device".as_slice(), local_key.as_slice()],
            )
            .unwrap();
        db.connection
            .execute(
                "INSERT INTO membership_registry(
                   workspace_id,establishment_id,device_id,public_key,role,capabilities,status,
                   admission_event_id,revocation_event_id
                 ) VALUES
                   ('w-1','hotel',?1,?2,0,0,'active',?3,NULL),
                   ('w-1','hotel',?4,?5,0,0,'active',?6,NULL)",
                params![
                    b"local-device".as_slice(),
                    local_key.as_slice(),
                    [1u8; 32].as_slice(),
                    b"node-b".as_slice(),
                    peer_key.as_slice(),
                    [2u8; 32].as_slice()
                ],
            )
            .unwrap();
        db.connection
            .execute(
                "INSERT INTO membership_evaluation_state(
                   workspace_id,establishment_id,frontier_digest,recovery_public_key
                 ) VALUES ('w-1','hotel',?1,NULL)",
                params![frontier.as_slice()],
            )
            .unwrap();
    }

    #[test]
    fn authenticated_inbound_page_requires_both_active_membership_keys_and_frontier() {
        let mut db = database();
        let local_key = [3u8; 65];
        let peer_key = [4u8; 65];
        let frontier = [5u8; 32];
        seed_authenticated_membership(&db, &local_key, &peer_key, &frontier);
        let event = remote_event(
            "node-b",
            1,
            &[("node-b", 1)],
            "booking",
            "secure-booking",
            P2pOperation::Upsert,
            Some(serde_json::to_value(booking("secure-booking")).unwrap()),
        );
        let result = db
            .apply_authenticated_p2p_batch(AuthenticatedP2pInboundBatch {
                batch: P2pInboundBatch {
                    workspace_id: "w-1",
                    peer_id: "node-b",
                    expected_cursor: 0,
                    next_cursor: 1,
                    events: std::slice::from_ref(&event),
                },
                establishment_id: "hotel",
                local_device_id: b"local-device",
                peer_device_id: b"node-b",
                local_public_key: &local_key,
                peer_public_key: &peer_key,
                membership_frontier_digest: &frontier,
            })
            .unwrap();
        assert_eq!(result.appended_events, 1);
        let cursor: i64 = db
            .connection
            .query_row(
                "SELECT cursor FROM p2p_peer_cursors WHERE workspace_id='w-1' AND peer_id='node-b'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cursor, 1);
    }

    #[test]
    fn authenticated_repair_range_applies_events_without_moving_page_cursor() {
        let mut db = database();
        let local_key = [21u8; 65];
        let peer_key = [22u8; 65];
        let frontier = [23u8; 32];
        seed_authenticated_membership(&db, &local_key, &peer_key, &frontier);
        db.connection
            .execute(
                "INSERT INTO p2p_peer_cursors(workspace_id,peer_id,cursor)
                 VALUES ('w-1','node-b',7)",
                [],
            )
            .unwrap();

        let first = remote_event(
            "node-b",
            1,
            &[("node-b", 1)],
            "booking",
            "repair-booking-a",
            P2pOperation::Upsert,
            Some(serde_json::to_value(booking("repair-booking-a")).unwrap()),
        );
        let second = remote_event(
            "node-b",
            2,
            &[("node-b", 2)],
            "booking",
            "repair-booking-b",
            P2pOperation::Upsert,
            Some(serde_json::to_value(booking("repair-booking-b")).unwrap()),
        );
        let events = [first, second];
        let authenticated = AuthenticatedP2pInboundBatch {
            batch: P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 7,
                next_cursor: 7,
                events: &events,
            },
            establishment_id: "hotel",
            local_device_id: b"local-device",
            peer_device_id: b"node-b",
            local_public_key: &local_key,
            peer_public_key: &peer_key,
            membership_frontier_digest: &frontier,
        };
        let range = P2pRepairRange {
            node_id: "node-b",
            from_sequence: 1,
            to_sequence: 2,
        };

        let report = db
            .apply_authenticated_p2p_repair_range(authenticated, range)
            .unwrap();
        assert_eq!(report.appended_events, 2);
        assert_eq!(report.applied_records, 2);
        assert!(db.get_booking("w-1", "repair-booking-a").unwrap().is_some());
        assert!(db.get_booking("w-1", "repair-booking-b").unwrap().is_some());
        let cursor: i64 = db
            .connection
            .query_row(
                "SELECT cursor FROM p2p_peer_cursors
                 WHERE workspace_id='w-1' AND peer_id='node-b'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cursor, 7);

        let replay = db
            .apply_authenticated_p2p_repair_range(authenticated, range)
            .unwrap();
        assert_eq!(replay.appended_events, 0);
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 2);
        let cursor_after_replay: i64 = db
            .connection
            .query_row(
                "SELECT cursor FROM p2p_peer_cursors
                 WHERE workspace_id='w-1' AND peer_id='node-b'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cursor_after_replay, 7);
    }

    #[test]
    fn authenticated_repair_range_rejects_sequence_gaps_before_writing() {
        let mut db = database();
        let local_key = [24u8; 65];
        let peer_key = [25u8; 65];
        let frontier = [26u8; 32];
        seed_authenticated_membership(&db, &local_key, &peer_key, &frontier);
        let first = remote_event(
            "node-b",
            1,
            &[("node-b", 1)],
            "booking",
            "repair-gap-a",
            P2pOperation::Upsert,
            Some(serde_json::to_value(booking("repair-gap-a")).unwrap()),
        );
        let second = remote_event(
            "node-b",
            3,
            &[("node-b", 3)],
            "booking",
            "repair-gap-b",
            P2pOperation::Upsert,
            Some(serde_json::to_value(booking("repair-gap-b")).unwrap()),
        );
        let events = [first, second];
        let result = db.apply_authenticated_p2p_repair_range(
            AuthenticatedP2pInboundBatch {
                batch: P2pInboundBatch {
                    workspace_id: "w-1",
                    peer_id: "node-b",
                    expected_cursor: 0,
                    next_cursor: 0,
                    events: &events,
                },
                establishment_id: "hotel",
                local_device_id: b"local-device",
                peer_device_id: b"node-b",
                local_public_key: &local_key,
                peer_public_key: &peer_key,
                membership_frontier_digest: &frontier,
            },
            P2pRepairRange {
                node_id: "node-b",
                from_sequence: 1,
                to_sequence: 2,
            },
        );
        assert!(result.is_err());
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 0);
        assert!(db.get_booking("w-1", "repair-gap-a").unwrap().is_none());
    }

    #[test]
    fn authenticated_repair_range_rejects_revoked_peer_atomically() {
        let mut db = database();
        let local_key = [27u8; 65];
        let peer_key = [28u8; 65];
        let frontier = [29u8; 32];
        seed_authenticated_membership(&db, &local_key, &peer_key, &frontier);
        db.connection
            .execute(
                "UPDATE membership_registry SET status='revoked'
                 WHERE workspace_id='w-1' AND establishment_id='hotel' AND device_id=?1",
                params![b"node-b".as_slice()],
            )
            .unwrap();
        let event = remote_event(
            "node-b",
            1,
            &[("node-b", 1)],
            "booking",
            "repair-revoked",
            P2pOperation::Upsert,
            Some(serde_json::to_value(booking("repair-revoked")).unwrap()),
        );
        let result = db.apply_authenticated_p2p_repair_range(
            AuthenticatedP2pInboundBatch {
                batch: P2pInboundBatch {
                    workspace_id: "w-1",
                    peer_id: "node-b",
                    expected_cursor: 0,
                    next_cursor: 0,
                    events: std::slice::from_ref(&event),
                },
                establishment_id: "hotel",
                local_device_id: b"local-device",
                peer_device_id: b"node-b",
                local_public_key: &local_key,
                peer_public_key: &peer_key,
                membership_frontier_digest: &frontier,
            },
            P2pRepairRange {
                node_id: "node-b",
                from_sequence: 1,
                to_sequence: 1,
            },
        );
        assert!(result.unwrap_err().contains("active member"));
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 0);
    }

    #[test]
    fn authenticated_inbound_page_rejects_revoked_peer_and_changed_frontier_atomically() {
        let mut db = database();
        let local_key = [6u8; 65];
        let peer_key = [7u8; 65];
        let frontier = [8u8; 32];
        seed_authenticated_membership(&db, &local_key, &peer_key, &frontier);
        db.connection
            .execute(
                "UPDATE membership_registry SET status='revoked'
                 WHERE workspace_id='w-1' AND establishment_id='hotel' AND device_id=?1",
                params![b"node-b".as_slice()],
            )
            .unwrap();
        let event = remote_event(
            "node-b",
            1,
            &[("node-b", 1)],
            "booking",
            "revoked-booking",
            P2pOperation::Upsert,
            Some(serde_json::to_value(booking("revoked-booking")).unwrap()),
        );
        let result = db.apply_authenticated_p2p_batch(AuthenticatedP2pInboundBatch {
            batch: P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&event),
            },
            establishment_id: "hotel",
            local_device_id: b"local-device",
            peer_device_id: b"node-b",
            local_public_key: &local_key,
            peer_public_key: &peer_key,
            membership_frontier_digest: &frontier,
        });
        assert!(result.unwrap_err().contains("active member"));
        let event_count: i64 = db
            .connection
            .query_row(
                "SELECT COUNT(*) FROM p2p_events WHERE workspace_id='w-1' AND event_id='node-b:1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(event_count, 0);
        let cursor_exists: bool = db.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM p2p_peer_cursors WHERE workspace_id='w-1' AND peer_id='node-b')",
            [], |row| row.get(0),
        ).unwrap();
        assert!(!cursor_exists);
    }

    #[test]
    fn authenticated_inbound_page_rejects_key_or_frontier_substitution_atomically() {
        let local_key = [9u8; 65];
        let peer_key = [10u8; 65];
        let frontier = [11u8; 32];
        let wrong_local_key = [12u8; 65];
        let wrong_peer_key = [13u8; 65];
        let wrong_frontier = [14u8; 32];

        for (local_pin, peer_pin, frontier_pin) in [
            (&wrong_local_key, &peer_key, &frontier),
            (&local_key, &wrong_peer_key, &frontier),
            (&local_key, &peer_key, &wrong_frontier),
        ] {
            let mut db = database();
            seed_authenticated_membership(&db, &local_key, &peer_key, &frontier);
            let event = remote_event(
                "node-b",
                1,
                &[("node-b", 1)],
                "booking",
                "substituted-booking",
                P2pOperation::Upsert,
                Some(serde_json::to_value(booking("substituted-booking")).unwrap()),
            );
            let result = db.apply_authenticated_p2p_batch(AuthenticatedP2pInboundBatch {
                batch: P2pInboundBatch {
                    workspace_id: "w-1",
                    peer_id: "node-b",
                    expected_cursor: 0,
                    next_cursor: 1,
                    events: std::slice::from_ref(&event),
                },
                establishment_id: "hotel",
                local_device_id: b"local-device",
                peer_device_id: b"node-b",
                local_public_key: local_pin,
                peer_public_key: peer_pin,
                membership_frontier_digest: frontier_pin,
            });
            assert!(result.is_err());

            let event_count: i64 = db
                .connection
                .query_row(
                    "SELECT COUNT(*) FROM p2p_events
                     WHERE workspace_id='w-1' AND event_id='node-b:1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(event_count, 0);
            let cursor_exists: bool = db
                .connection
                .query_row(
                    "SELECT EXISTS(
                       SELECT 1 FROM p2p_peer_cursors
                       WHERE workspace_id='w-1' AND peer_id='node-b'
                     )",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(!cursor_exists);
        }
    }

    #[test]
    fn inbound_cross_booking_overlap_is_durable_across_database_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("appointment-conflicts.sqlite3");
        {
            let mut db = PmsDatabase::open(&path).unwrap();
            db.ensure_workspace("w-1", "user-1", "Workspace 1").unwrap();
            let first = overlapping_booking("booking-overlap-a");
            let second = overlapping_booking("booking-overlap-b");
            let events = [
                remote_event(
                    "node-b",
                    1,
                    &[("node-b", 1)],
                    "booking",
                    &first.id,
                    P2pOperation::Upsert,
                    Some(serde_json::to_value(&first).unwrap()),
                ),
                remote_event(
                    "node-b",
                    2,
                    &[("node-b", 2)],
                    "booking",
                    &second.id,
                    P2pOperation::Upsert,
                    Some(serde_json::to_value(&second).unwrap()),
                ),
            ];
            db.apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 2,
                events: &events,
            })
            .unwrap();

            let conflicts = db
                .list_p2p_booking_conflicts("w-1", Some("pending"), 20)
                .unwrap();
            assert_eq!(conflicts.len(), 1);
            assert_eq!(conflicts[0].first_booking_id, "booking-overlap-a");
            assert_eq!(conflicts[0].second_booking_id, "booking-overlap-b");
            assert_eq!(conflicts[0].status, "pending");
        }

        let reopened = PmsDatabase::open(&path).unwrap();
        let conflicts = reopened
            .list_p2p_booking_conflicts("w-1", Some("pending"), 20)
            .unwrap();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].id, "booking-overlap:w-1:node-b%3A1:node-b%3A2");
    }

    #[test]
    fn newer_booking_frontier_supersedes_pending_overlap_snapshot() {
        let mut db = database();
        let first = overlapping_booking("booking-supersede-a");
        let second = overlapping_booking("booking-supersede-b");
        let initial = [
            remote_event(
                "node-b",
                1,
                &[("node-b", 1)],
                "booking",
                &first.id,
                P2pOperation::Upsert,
                Some(serde_json::to_value(&first).unwrap()),
            ),
            remote_event(
                "node-b",
                2,
                &[("node-b", 2)],
                "booking",
                &second.id,
                P2pOperation::Upsert,
                Some(serde_json::to_value(&second).unwrap()),
            ),
        ];
        db.apply_received_p2p_batch(P2pInboundBatch {
            workspace_id: "w-1",
            peer_id: "node-b",
            expected_cursor: 0,
            next_cursor: 2,
            events: &initial,
        })
        .unwrap();
        assert_eq!(
            db.list_p2p_booking_conflicts("w-1", Some("pending"), 20)
                .unwrap()
                .len(),
            1
        );

        let mut moved = second;
        moved.start_date = "2026-11-26".into();
        moved.end_date = "2026-11-28".into();
        let successor = remote_event(
            "node-b",
            3,
            &[("node-b", 3)],
            "booking",
            &moved.id,
            P2pOperation::Upsert,
            Some(serde_json::to_value(&moved).unwrap()),
        );
        db.apply_received_p2p_batch(P2pInboundBatch {
            workspace_id: "w-1",
            peer_id: "node-b",
            expected_cursor: 2,
            next_cursor: 3,
            events: std::slice::from_ref(&successor),
        })
        .unwrap();

        let conflicts = db
            .list_p2p_booking_conflicts("w-1", Some("superseded"), 20)
            .unwrap();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].status, "superseded");
        assert!(conflicts[0].superseded_at.is_some());
        assert_eq!(
            conflicts[0].superseded_by_event_ids.as_ref().unwrap(),
            &vec!["node-b:1".to_string(), "node-b:3".to_string()]
        );
        assert!(db
            .list_p2p_booking_conflicts("w-1", Some("pending"), 20)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn booking_conflict_registry_failure_rolls_back_events_projections_and_peer_cursor() {
        let mut db = database();
        db.connection
            .execute_batch(
                "CREATE TRIGGER reject_booking_conflict
             BEFORE INSERT ON p2p_booking_conflicts
             BEGIN SELECT RAISE(ABORT, 'forced registry failure'); END;",
            )
            .unwrap();
        let first = overlapping_booking("booking-rollback-a");
        let second = overlapping_booking("booking-rollback-b");
        let events = [
            remote_event(
                "node-b",
                1,
                &[("node-b", 1)],
                "booking",
                &first.id,
                P2pOperation::Upsert,
                Some(serde_json::to_value(&first).unwrap()),
            ),
            remote_event(
                "node-b",
                2,
                &[("node-b", 2)],
                "booking",
                &second.id,
                P2pOperation::Upsert,
                Some(serde_json::to_value(&second).unwrap()),
            ),
        ];
        assert!(db
            .apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 2,
                events: &events,
            })
            .is_err());

        assert_eq!(db.p2p_event_count("w-1").unwrap(), 0);
        assert!(db
            .get_booking("w-1", "booking-rollback-a")
            .unwrap()
            .is_none());
        assert!(db
            .get_booking("w-1", "booking-rollback-b")
            .unwrap()
            .is_none());
        let cursor: Option<i64> = db
            .connection
            .query_row(
                "SELECT cursor FROM p2p_peer_cursors WHERE workspace_id='w-1' AND peer_id='node-b'",
                [],
                |row| row.get(0),
            )
            .optional()
            .unwrap();
        assert_eq!(cursor, None);
    }

    #[test]
    fn inbound_booking_event_and_peer_cursor_commit_atomically() {
        let mut db = database();
        let remote = booking("b-inbound");
        let event = remote_event(
            "node-b",
            1,
            &[("node-b", 1)],
            "booking",
            "b-inbound",
            P2pOperation::Upsert,
            Some(serde_json::to_value(remote.clone()).unwrap()),
        );
        let report = db
            .apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&event),
            })
            .unwrap();

        assert_eq!(report.appended_events, 1);
        assert_eq!(report.applied_records, 1);
        let persisted = db.get_booking("w-1", "b-inbound").unwrap().unwrap();
        assert_eq!(persisted.id, remote.id);
        assert_eq!(persisted.guest_name, remote.guest_name);
        assert!(persisted.adults.unwrap_or_default() >= 1);
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 1);
        let cursor: i64 = db
            .connection
            .query_row(
                "SELECT cursor FROM p2p_peer_cursors WHERE workspace_id='w-1' AND peer_id='node-b'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cursor, 1);

        // The same page cannot be committed twice with a stale expected cursor.
        assert!(db
            .apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&event),
            })
            .is_err());
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 1);
    }

    #[test]
    fn concurrent_p2p_updates_are_preserved_as_conflict_without_projection_overwrite() {
        let mut db = database();
        let mut local = booking("b-conflict");
        local.guest_name = "Local version".into();
        db.upsert_booking(
            "w-1",
            &local,
            "idem-conflict-local",
            "node-a",
            "2026-11-23T08:59:00Z",
        )
        .unwrap();

        let mut remote = booking("b-conflict");
        remote.guest_name = "Remote version".into();
        let event = remote_event(
            "node-b",
            1,
            &[("node-b", 1)],
            "booking",
            "b-conflict",
            P2pOperation::Upsert,
            Some(serde_json::to_value(remote).unwrap()),
        );
        let report = db
            .apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&event),
            })
            .unwrap();

        assert_eq!(report.conflicts, 1);
        assert_eq!(report.applied_records, 0);
        assert_eq!(
            db.get_booking("w-1", "b-conflict")
                .unwrap()
                .unwrap()
                .guest_name,
            "Local version"
        );
        let status: String = db
            .connection
            .query_row(
                "SELECT status FROM p2p_record_frontiers WHERE workspace_id='w-1' AND entity='booking' AND entity_id='b-conflict'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "conflict");

        let mut attempted_local = booking("b-conflict");
        attempted_local.guest_name = "Unreviewed local overwrite".into();
        assert!(db
            .upsert_booking(
                "w-1",
                &attempted_local,
                "idem-conflict-overwrite",
                "node-a",
                "2026-11-23T09:01:00Z",
            )
            .is_err());
        assert_eq!(
            db.get_booking("w-1", "b-conflict")
                .unwrap()
                .unwrap()
                .guest_name,
            "Local version"
        );
    }

    #[test]
    fn inbound_causal_successor_does_not_overwrite_pending_local_outbox() {
        let mut db = database();
        let mut local = booking("b-pending-inbound");
        local.guest_name = "Local pending".into();
        db.upsert_booking(
            "w-1",
            &local,
            "idem-pending-inbound",
            "node-a",
            "2026-11-23T08:59:00Z",
        )
        .unwrap();

        let mut remote = booking("b-pending-inbound");
        remote.guest_name = "Remote successor".into();
        let event = remote_event(
            "node-b",
            1,
            &[("node-a", 1), ("node-b", 1)],
            "booking",
            "b-pending-inbound",
            P2pOperation::Upsert,
            Some(serde_json::to_value(remote).unwrap()),
        );
        let report = db
            .apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&event),
            })
            .unwrap();

        assert_eq!(report.blocked_by_pending_local, 1);
        assert_eq!(
            db.get_booking("w-1", "b-pending-inbound")
                .unwrap()
                .unwrap()
                .guest_name,
            "Local pending"
        );
        let status: String = db
            .connection
            .query_row(
                "SELECT status FROM p2p_record_frontiers WHERE workspace_id='w-1' AND entity='booking' AND entity_id='b-pending-inbound'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "blocked_pending_local");
    }

    #[test]
    fn verified_outbox_ack_reconciles_previously_blocked_inbound_frontier() {
        let mut db = database();
        let mut local = booking("b-reconcile");
        local.guest_name = "Local pending".into();
        db.upsert_booking(
            "w-1",
            &local,
            "idem-reconcile-local",
            "node-a",
            "2026-11-23T08:59:00Z",
        )
        .unwrap();
        let mut remote = booking("b-reconcile");
        remote.guest_name = "Remote successor".into();
        let event = remote_event(
            "node-b",
            1,
            &[("node-a", 1), ("node-b", 1)],
            "booking",
            "b-reconcile",
            P2pOperation::Upsert,
            Some(serde_json::to_value(remote).unwrap()),
        );
        let report = db
            .apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&event),
            })
            .unwrap();
        assert_eq!(report.blocked_by_pending_local, 1);
        let local_outbox = db.pending_outbox("w-1", 10).unwrap().remove(0);
        assert!(db.acknowledge_outbox("w-1", &local_outbox.id, 17).unwrap());

        assert_eq!(
            db.get_booking("w-1", "b-reconcile")
                .unwrap()
                .unwrap()
                .guest_name,
            "Remote successor"
        );
        let status: String = db
            .connection
            .query_row(
                "SELECT status FROM p2p_record_frontiers
                 WHERE workspace_id='w-1' AND entity='booking' AND entity_id='b-reconcile'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "resolved");
    }

    #[test]
    fn inbound_projection_failure_rolls_back_event_and_peer_cursor() {
        let mut db = database();
        db.connection
            .execute_batch(
                "CREATE TRIGGER fail_inbound_booking
                 BEFORE INSERT ON bookings
                 BEGIN SELECT RAISE(ABORT, 'injected projection failure'); END;",
            )
            .unwrap();
        let event = remote_event(
            "node-b",
            1,
            &[("node-b", 1)],
            "booking",
            "b-rollback-inbound",
            P2pOperation::Upsert,
            Some(serde_json::to_value(booking("b-rollback-inbound")).unwrap()),
        );
        assert!(db
            .apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&event),
            })
            .is_err());
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 0);
        let cursor_exists: bool = db.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM p2p_peer_cursors WHERE workspace_id='w-1' AND peer_id='node-b')",
            [],
            |row| row.get(0),
        ).unwrap();
        assert!(!cursor_exists);
        assert!(db
            .get_booking("w-1", "b-rollback-inbound")
            .unwrap()
            .is_none());
    }

    #[test]
    fn inbound_generic_entity_upsert_preserves_unknown_json_fields() {
        let mut db = database();
        let payload = serde_json::json!({
            "id": "resource-inbound",
            "sector": "hotel",
            "futureField": {"must": "survive"}
        });
        let event = remote_event(
            "node-b",
            1,
            &[("node-b", 1)],
            "resource",
            "resource-inbound",
            P2pOperation::Upsert,
            Some(payload),
        );
        let report = db
            .apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&event),
            })
            .unwrap();
        assert_eq!(report.applied_records, 1);
        let stored = db
            .get_entity_record("w-1", "resource", "resource-inbound")
            .unwrap()
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&stored.payload).unwrap();
        assert_eq!(parsed["futureField"]["must"], "survive");
    }

    #[test]
    fn booking_and_outbox_commit_atomically() {
        let mut db = database();
        db.upsert_booking_outbox_only("w-1", &booking("b-1"), "idem-1")
            .unwrap();
        assert!(db.get_booking("w-1", "b-1").unwrap().is_some());
        assert_eq!(db.pending_outbox("w-1", 10).unwrap().len(), 1);
    }

    #[test]
    fn local_booking_mutation_outbox_and_p2p_event_commit_together() {
        let mut db = database();
        db.upsert_booking(
            "w-1",
            &booking("b-p2p"),
            "idem-p2p-create",
            "node-a",
            "2026-11-23T08:30:00Z",
        )
        .unwrap();

        assert!(db.get_booking("w-1", "b-p2p").unwrap().is_some());
        assert_eq!(db.pending_outbox("w-1", 10).unwrap().len(), 1);
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 1);
        let events = db.list_p2p_events_after("w-1", 0, 10).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event.entity, "booking");
        assert_eq!(events[0].event.entity_id, "b-p2p");
        assert_eq!(events[0].event.operation, crate::p2p::P2pOperation::Upsert);

        // Exact retry must not append a second business mutation or P2P event.
        db.upsert_booking(
            "w-1",
            &booking("b-p2p"),
            "idem-p2p-create",
            "node-a",
            "2026-11-23T08:30:00Z",
        )
        .unwrap();
        assert_eq!(db.pending_outbox("w-1", 10).unwrap().len(), 1);
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 1);

        assert!(db
            .delete_booking(
                "w-1",
                "b-p2p",
                "idem-p2p-delete",
                "node-a",
                "2026-11-23T08:31:00Z",
            )
            .unwrap());
        assert!(db.get_booking("w-1", "b-p2p").unwrap().is_none());
        assert_eq!(db.pending_outbox("w-1", 10).unwrap().len(), 2);
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 2);
        let deletion = db.list_p2p_events_after("w-1", 1, 10).unwrap();
        assert_eq!(deletion.len(), 1);
        assert_eq!(
            deletion[0].event.operation,
            crate::p2p::P2pOperation::Delete
        );
    }

    #[test]
    fn p2p_append_failure_rolls_back_booking_and_outbox_mutation() {
        let mut db = database();
        db.connection
            .execute_batch(
                "CREATE TRIGGER fail_p2p_event
                 BEFORE INSERT ON p2p_events
                 BEGIN SELECT RAISE(ABORT, 'injected P2P append failure'); END;",
            )
            .unwrap();

        let result = db.upsert_booking(
            "w-1",
            &booking("b-rollback"),
            "idem-rollback",
            "node-a",
            "2026-11-23T08:32:00Z",
        );
        assert!(result.is_err());
        assert!(db.get_booking("w-1", "b-rollback").unwrap().is_none());
        assert!(db.pending_outbox("w-1", 10).unwrap().is_empty());
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 0);
    }

    #[test]
    fn migration_v9_to_v10_preserves_existing_booking_and_outbox_data() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("appointment-v9-migration.sqlite3");
        {
            let mut db = PmsDatabase::open(&path).unwrap();
            db.ensure_workspace("w-v9", "owner-v9", "Workspace v9")
                .unwrap();
            let existing = booking("b-preserved-v9");
            db.upsert_booking_outbox_only("w-v9", &existing, "idem-preserved-v9")
                .unwrap();

            // Recreate the exact v9 migration marker/state before reopening. This
            // exercises the additive v10 migration against real persisted records.
            db.connection
                .execute_batch(
                    "DROP TABLE p2p_booking_conflicts;
                 DELETE FROM schema_migrations WHERE version=10;",
                )
                .unwrap();
        }

        let reopened = PmsDatabase::open(&path).unwrap();
        assert!(reopened
            .get_booking("w-v9", "b-preserved-v9")
            .unwrap()
            .is_some());
        assert_eq!(reopened.pending_outbox("w-v9", 10).unwrap().len(), 1);
        let schema_version: i64 = reopened
            .connection
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(schema_version, 12);
        let registry_exists: bool = reopened
            .connection
            .query_row(
                "SELECT EXISTS(
               SELECT 1 FROM sqlite_master
               WHERE type='table' AND name='p2p_booking_conflicts'
             )",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(registry_exists);
    }

    #[test]
    fn disk_database_reopens_with_workspace_outbox_and_generic_entities() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("appointment.sqlite3");
        {
            let mut local = PmsDatabase::open(&path).unwrap();
            local
                .ensure_workspace("w-disk", "u-disk", "Disk workspace")
                .unwrap();
            local
                .upsert_booking_outbox_only("w-disk", &booking("b-disk"), "idem-disk")
                .unwrap();
            local
                .upsert_entity_record_unreplicated(
                    "w-disk",
                    "resources",
                    "r-disk",
                    r#"{"id":"r-disk","status":"active"}"#,
                    1,
                    "2026-11-22T12:00:00Z",
                )
                .unwrap();
        }

        let reopened = PmsDatabase::open(&path).unwrap();
        assert!(reopened.get_booking("w-disk", "b-disk").unwrap().is_some());
        assert_eq!(reopened.pending_outbox("w-disk", 10).unwrap().len(), 1);
        assert_eq!(
            reopened
                .get_entity_record("w-disk", "resources", "r-disk")
                .unwrap()
                .unwrap()
                .payload,
            r#"{"id":"r-disk","status":"active"}"#
        );
        let schema_version: i64 = reopened
            .connection
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(schema_version, 12);
    }

    #[test]
    fn sqlite_and_outbox_store_the_normalized_occupant_contract() {
        let mut db = database();
        let mut item = booking("b-family");
        item.guest_phone.clear();
        item.adults = Some(2);
        item.adult_guests = Some(vec![
            crate::domain::BookingOccupant {
                full_name: "Primary Guest".into(),
                phone: "+213 550 11 22 33".into(),
                document_type: "cni".into(),
                document_number: "12345678".into(),
                ..crate::domain::BookingOccupant::default()
            },
            crate::domain::BookingOccupant {
                full_name: "Second Guest".into(),
                document_type: "passport".into(),
                document_number: "P887766".into(),
                ..crate::domain::BookingOccupant::default()
            },
        ]);

        db.upsert_booking_outbox_only("w-1", &item, "idem-family")
            .unwrap();
        let restored = db.get_booking("w-1", "b-family").unwrap().unwrap();
        assert_eq!(restored.adults, Some(2));
        assert_eq!(restored.occupants_list.as_ref().unwrap().len(), 2);
        assert_eq!(restored.guest_name, "Guest"); // Existing non-empty primary scalar remains authoritative.
        assert_eq!(restored.guest_phone, "+213 550 11 22 33");

        let outbox = db.pending_outbox("w-1", 10).unwrap();
        let payload: serde_json::Value =
            serde_json::from_str(outbox[0].payload.as_deref().unwrap()).unwrap();
        assert_eq!(payload["adults"], 2);
        assert_eq!(payload["occupantsList"].as_array().unwrap().len(), 2);
        assert_eq!(payload["occupantsList"][1]["documentNumber"], "P887766");
    }

    #[test]
    fn workspace_queries_never_leak_rows() {
        let mut db = database();
        db.upsert_booking_outbox_only("w-1", &booking("b-1"), "idem-1")
            .unwrap();
        assert!(db.get_booking("w-2", "b-1").unwrap().is_none());
        assert!(db.list_bookings("w-2", 0, 20).unwrap().is_empty());
        assert!(db.pending_outbox("w-2", 20).unwrap().is_empty());
    }

    #[test]
    fn delete_writes_tombstone_and_outbox_atomically() {
        let mut db = database();
        db.upsert_booking_outbox_only("w-1", &booking("b-1"), "idem-1")
            .unwrap();
        assert!(db
            .delete_booking_outbox_only("w-1", "b-1", "idem-2")
            .unwrap());
        assert!(db.get_booking("w-1", "b-1").unwrap().is_none());
        assert_eq!(db.pending_outbox("w-1", 10).unwrap().len(), 2);
        let count: i64 = db
            .connection
            .query_row(
                "SELECT COUNT(*) FROM tombstones WHERE workspace_id='w-1' AND entity_id='b-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn idempotent_retry_does_not_duplicate_outbox() {
        let mut db = database();
        let item = booking("b-1");
        db.upsert_booking_outbox_only("w-1", &item, "same-key")
            .unwrap();
        db.upsert_booking_outbox_only("w-1", &item, "same-key")
            .unwrap();
        assert_eq!(db.pending_outbox("w-1", 10).unwrap().len(), 1);
        assert!(db
            .upsert_booking_outbox_only("w-1", &booking("b-2"), "same-key")
            .is_err());
    }

    #[test]
    fn outbox_retry_state_is_workspace_scoped_and_late_ack_is_accepted() {
        let mut db = database();
        db.upsert_booking_outbox_only("w-1", &booking("b-1"), "idem-1")
            .unwrap();
        let entry = db.pending_outbox("w-1", 1).unwrap().remove(0);
        assert!(!db.mark_outbox_synced("w-2", &entry.id).unwrap());
        assert!(db
            .mark_outbox_failed("w-1", &entry.id, "network timeout")
            .unwrap());
        assert_eq!(db.pending_outbox("w-1", 10).unwrap().len(), 0);
        assert!(db.mark_outbox_synced("w-1", &entry.id).unwrap());
    }

    #[test]
    fn failed_outbox_entries_become_due_again_after_backoff() {
        let mut db = database();
        db.upsert_booking_outbox_only("w-1", &booking("b-retry"), "idem-retry")
            .unwrap();
        let entry = db.pending_outbox("w-1", 1).unwrap().remove(0);
        assert!(db
            .mark_outbox_failed("w-1", &entry.id, "temporary network failure")
            .unwrap());
        assert!(db.pending_outbox("w-1", 10).unwrap().is_empty());

        db.connection
            .execute(
                "UPDATE outbox SET next_attempt_at=datetime('now', '-1 second') WHERE id=?1",
                params![entry.id],
            )
            .unwrap();

        let due = db.pending_outbox("w-1", 10).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].id, entry.id);
        assert_eq!(due[0].status, "failed");
        assert_eq!(
            due[0].last_error.as_deref(),
            Some("temporary network failure")
        );
    }

    #[test]
    fn outbox_order_preserves_mutation_order_even_with_same_second_timestamps() {
        let mut db = database();
        db.upsert_booking_outbox_only("w-1", &booking("b-ordered"), "idem-upsert")
            .unwrap();
        db.delete_booking_outbox_only("w-1", "b-ordered", "idem-delete")
            .unwrap();

        let entries = db.pending_outbox("w-1", 10).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].operation, "upsert");
        assert_eq!(entries[1].operation, "delete");
    }

    #[test]
    fn outbox_stats_are_isolated_by_workspace_and_status() {
        let mut db = database();
        db.upsert_booking_outbox_only("w-1", &booking("b-pending"), "idem-pending")
            .unwrap();
        db.upsert_booking_outbox_only("w-2", &booking("b-synced"), "idem-synced")
            .unwrap();

        let pending_w2 = db.pending_outbox("w-2", 1).unwrap().remove(0);
        db.mark_outbox_synced("w-2", &pending_w2.id).unwrap();

        assert_eq!(
            db.outbox_stats("w-1").unwrap(),
            OutboxStats {
                pending: 1,
                failed: 0,
                conflict: 0,
                synced: 0
            }
        );
        assert_eq!(
            db.outbox_stats("w-2").unwrap(),
            OutboxStats {
                pending: 0,
                failed: 0,
                conflict: 0,
                synced: 1
            }
        );
    }

    #[test]
    fn server_ack_rebases_later_offline_mutations() {
        let mut db = database();
        let mut first = booking("b-ack");
        db.upsert_booking_outbox_only("w-1", &first, "idem-first")
            .unwrap();
        first.guest_name = "Updated Guest".into();
        db.upsert_booking_outbox_only("w-1", &first, "idem-second")
            .unwrap();

        let entries = db.pending_outbox("w-1", 10).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].base_server_version, 0);
        assert_eq!(entries[1].base_server_version, 0);

        assert!(db.acknowledge_outbox("w-1", &entries[0].id, 7).unwrap());
        let later = db.pending_outbox("w-1", 10).unwrap();
        assert_eq!(later.len(), 1);
        assert_eq!(later[0].id, entries[1].id);
        assert_eq!(later[0].base_server_version, 7);

        let local_server_version: i64 = db
            .connection
            .query_row(
                "SELECT server_version FROM bookings WHERE workspace_id='w-1' AND id='b-ack'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(local_server_version, 7);
    }

    #[test]
    fn local_reject_both_resolution_cancels_both_bookings_atomically() {
        let mut db = database();
        let first = overlapping_booking("booking-local-reject-a");
        let second = overlapping_booking("booking-local-reject-b");
        let source_events = [
            remote_event(
                "node-b",
                1,
                &[("node-b", 1)],
                "booking",
                &first.id,
                P2pOperation::Upsert,
                Some(serde_json::to_value(&first).unwrap()),
            ),
            remote_event(
                "node-b",
                2,
                &[("node-b", 2)],
                "booking",
                &second.id,
                P2pOperation::Upsert,
                Some(serde_json::to_value(&second).unwrap()),
            ),
        ];
        db.apply_received_p2p_batch(P2pInboundBatch {
            workspace_id: "w-1",
            peer_id: "node-b",
            expected_cursor: 0,
            next_cursor: 2,
            events: &source_events,
        })
        .unwrap();
        let conflict = db
            .list_p2p_booking_conflicts("w-1", Some("pending"), 10)
            .unwrap()
            .remove(0);

        db.connection
            .execute_batch(
                "CREATE TRIGGER fail_local_conflict_resolution
             BEFORE UPDATE OF status ON p2p_booking_conflicts
             WHEN NEW.status='rejected'
             BEGIN SELECT RAISE(ABORT, 'injected local resolution failure'); END;",
            )
            .unwrap();
        let failed = db.resolve_p2p_booking_conflict(BookingConflictResolutionCommand {
            workspace_id: "w-1",
            conflict_id: &conflict.id,
            decision: "reject_both",
            chosen_booking_id: None,
            node_id: "node-c",
            actor_id: "user-1",
            reason: "Both overlapping bookings must be rejected",
            resolved_at: "2026-11-28T22:20:00Z",
        });
        assert!(failed.is_err());
        assert_eq!(
            db.get_booking("w-1", &first.id).unwrap().unwrap().status,
            BookingStatus::Confirmed
        );
        assert_eq!(
            db.get_booking("w-1", &second.id).unwrap().unwrap().status,
            BookingStatus::Confirmed
        );
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 2);
        let outbox_count: i64 = db
            .connection
            .query_row(
                "SELECT COUNT(*) FROM outbox WHERE workspace_id='w-1' AND entity='booking'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(outbox_count, 0);
        db.connection
            .execute_batch("DROP TRIGGER fail_local_conflict_resolution;")
            .unwrap();

        let resolved = db
            .resolve_p2p_booking_conflict(BookingConflictResolutionCommand {
                workspace_id: "w-1",
                conflict_id: &conflict.id,
                decision: "reject_both",
                chosen_booking_id: None,
                node_id: "node-c",
                actor_id: "user-1",
                reason: "Both overlapping bookings must be rejected",
                resolved_at: "2026-11-28T22:20:01Z",
            })
            .unwrap();
        assert_eq!(resolved.status, "rejected");
        let resolution = resolved.resolution.as_ref().unwrap();
        assert_eq!(resolution.decision, "reject_both");
        assert_eq!(resolution.chosen_booking_id, None);
        assert_eq!(resolution.actor_node_id, "node-c");
        assert_eq!(
            db.get_booking("w-1", &first.id).unwrap().unwrap().status,
            BookingStatus::Cancelled
        );
        assert_eq!(
            db.get_booking("w-1", &second.id).unwrap().unwrap().status,
            BookingStatus::Cancelled
        );

        let local_events = db
            .list_p2p_events_after("w-1", 0, 20)
            .unwrap()
            .into_iter()
            .filter(|entry| entry.event.node_id == "node-c")
            .collect::<Vec<_>>();
        assert_eq!(local_events.len(), 3);
        assert_eq!(local_events[0].event.entity_id, first.id);
        assert_eq!(
            local_events[0]
                .event
                .payload
                .as_ref()
                .and_then(|payload| payload.get("p2pConflictResolutionId"))
                .and_then(serde_json::Value::as_str),
            Some(conflict.id.as_str())
        );
        assert_eq!(local_events[1].event.entity_id, second.id);
        assert_eq!(
            local_events[1]
                .event
                .payload
                .as_ref()
                .and_then(|payload| payload.get("p2pConflictResolutionId"))
                .and_then(serde_json::Value::as_str),
            Some(conflict.id.as_str())
        );
        assert_eq!(local_events[2].event.entity, "booking_conflict");
        assert!(
            local_events[2]
                .event
                .clock
                .get("node-c")
                .copied()
                .unwrap_or(0)
                >= 3
        );
        assert_eq!(db.pending_outbox("w-1", 10).unwrap().len(), 2);
        assert!(!db
            .get_booking("w-1", &first.id)
            .unwrap()
            .unwrap()
            .extra_fields
            .contains_key("p2pConflictResolutionId"));
        let mut outbox_statement = db
            .connection
            .prepare("SELECT payload FROM outbox WHERE workspace_id='w-1' AND entity='booking'")
            .unwrap();
        let outbox_rows = outbox_statement
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap();
        for row in outbox_rows {
            let payload: serde_json::Value = serde_json::from_str(&row.unwrap()).unwrap();
            assert!(payload.get("p2pConflictResolutionId").is_none());
        }
    }

    #[test]
    fn inbound_conflict_resolution_waits_for_decision_when_cancellation_page_arrives_first() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory
            .path()
            .join("appointment-conflict-resolution.sqlite3");
        let (conflict_id, first_id, second_id, decision, cancellation) = {
            let mut db = PmsDatabase::open(&path).unwrap();
            db.ensure_workspace("w-1", "user-1", "Workspace 1").unwrap();
            let first = overlapping_booking("booking-resolution-a");
            let second = overlapping_booking("booking-resolution-b");
            let source_events = [
                remote_event(
                    "node-b",
                    1,
                    &[("node-b", 1)],
                    "booking",
                    &first.id,
                    P2pOperation::Upsert,
                    Some(serde_json::to_value(&first).unwrap()),
                ),
                remote_event(
                    "node-b",
                    2,
                    &[("node-b", 2)],
                    "booking",
                    &second.id,
                    P2pOperation::Upsert,
                    Some(serde_json::to_value(&second).unwrap()),
                ),
            ];
            db.apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 2,
                events: &source_events,
            })
            .unwrap();
            let conflict = db
                .list_p2p_booking_conflicts("w-1", Some("pending"), 10)
                .unwrap()
                .remove(0);

            let mut cancellation_payload = serde_json::to_value(&second).unwrap();
            cancellation_payload["status"] = serde_json::json!("cancelled");
            cancellation_payload["p2pConflictResolutionId"] = serde_json::json!(conflict.id);
            let cancellation = remote_event(
                "node-c",
                1,
                &[("node-b", 2), ("node-c", 1)],
                "booking",
                &second.id,
                P2pOperation::Upsert,
                Some(cancellation_payload),
            );
            let decision = remote_event(
                "node-c",
                2,
                &[("node-b", 2), ("node-c", 2)],
                "booking_conflict",
                &conflict.id,
                P2pOperation::Upsert,
                Some(serde_json::json!({
                    "id": conflict.id,
                    "conflictId": conflict.id,
                    "decision": "keep_booking",
                    "chosenBookingId": first.id,
                    "actorNodeId": "node-c",
                    "reason": "Validated by the operator",
                    "resolvedAt": "2026-11-28T22:00:00Z",
                    "sourceEventIds": [conflict.first_event_id, conflict.second_event_id],
                    "cancelledBookingIds": [second.id],
                    "cancellationEventIds": ["node-c:1"]
                })),
            );
            (conflict.id, first.id, second.id, decision, cancellation)
        };

        // The transport may split the local event log between cancellation and
        // decision. The marker must prevent the first page from superseding the
        // conflict while the immutable decision event is still in flight.
        {
            let mut db = PmsDatabase::open(&path).unwrap();
            db.apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-c",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&cancellation),
            })
            .unwrap();
            let pending = db
                .list_p2p_booking_conflicts("w-1", Some("pending"), 10)
                .unwrap();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].id, conflict_id);
            let cancelled_booking = db.get_booking("w-1", &second_id).unwrap().unwrap();
            assert_eq!(cancelled_booking.status, BookingStatus::Cancelled);
            assert!(!cancelled_booking
                .extra_fields
                .contains_key("p2pConflictResolutionId"));

            db.connection
                .execute_batch(
                    "CREATE TRIGGER fail_conflict_resolution
                 BEFORE UPDATE OF status ON p2p_booking_conflicts
                 WHEN NEW.status IN ('resolved','rejected')
                 BEGIN SELECT RAISE(ABORT, 'injected resolution persistence failure'); END;",
                )
                .unwrap();
            let failed = db.apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-c",
                expected_cursor: 1,
                next_cursor: 2,
                events: std::slice::from_ref(&decision),
            });
            assert!(failed.is_err());
            let cursor: i64 = db.connection.query_row(
                "SELECT cursor FROM p2p_peer_cursors WHERE workspace_id='w-1' AND peer_id='node-c'",
                [], |row| row.get(0)
            ).unwrap();
            assert_eq!(cursor, 1);
            assert_eq!(db.p2p_event_count("w-1").unwrap(), 3);
            assert_eq!(
                db.get_booking("w-1", &second_id).unwrap().unwrap().status,
                BookingStatus::Cancelled
            );
            assert_eq!(
                db.list_p2p_booking_conflicts("w-1", Some("pending"), 10)
                    .unwrap()
                    .len(),
                1
            );
            db.connection
                .execute_batch("DROP TRIGGER fail_conflict_resolution;")
                .unwrap();

            // Retry the decision page: the already committed cancellation,
            // decision snapshot and cursor converge without replaying mutations.
            db.apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-c",
                expected_cursor: 1,
                next_cursor: 2,
                events: std::slice::from_ref(&decision),
            })
            .unwrap();
            let resolved = db
                .list_p2p_booking_conflicts("w-1", Some("resolved"), 10)
                .unwrap();
            assert_eq!(resolved.len(), 1);
            assert_eq!(resolved[0].id, conflict_id);
            let resolution = resolved[0].resolution.as_ref().unwrap();
            assert_eq!(resolution.decision, "keep_booking");
            assert_eq!(
                resolution.chosen_booking_id.as_deref(),
                Some(first_id.as_str())
            );
            assert_eq!(resolution.event_id, decision.event_id);
            assert_eq!(
                db.get_booking("w-1", &second_id).unwrap().unwrap().status,
                BookingStatus::Cancelled
            );

            let replay = [cancellation.clone(), decision.clone()];
            let report = db
                .apply_received_p2p_batch(P2pInboundBatch {
                    workspace_id: "w-1",
                    peer_id: "node-c",
                    expected_cursor: 2,
                    next_cursor: 3,
                    events: &replay,
                })
                .unwrap();
            assert_eq!(report.appended_events, 0);
            assert_eq!(
                db.list_p2p_booking_conflicts("w-1", Some("resolved"), 10)
                    .unwrap()
                    .len(),
                1
            );
        }

        let reopened = PmsDatabase::open(&path).unwrap();
        let resolved = reopened
            .list_p2p_booking_conflicts("w-1", Some("resolved"), 10)
            .unwrap();
        assert_eq!(resolved.len(), 1);
        assert_eq!(
            resolved[0].resolution.as_ref().unwrap().event_id,
            decision.event_id
        );
    }

    #[test]
    fn conflicts_are_terminal_until_explicit_resolution() {
        let mut db = database();
        db.upsert_booking_outbox_only("w-1", &booking("b-conflict"), "idem-conflict")
            .unwrap();
        let entry = db.pending_outbox("w-1", 1).unwrap().remove(0);
        assert!(db
            .mark_outbox_conflict("w-1", &entry.id, "server version changed")
            .unwrap());
        assert!(db.pending_outbox("w-1", 10).unwrap().is_empty());
        assert_eq!(
            db.outbox_stats("w-1").unwrap(),
            OutboxStats {
                pending: 0,
                failed: 0,
                conflict: 1,
                synced: 0,
            }
        );
    }

    #[test]
    fn migration_v2_preserves_pending_outbox_and_bookings() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "PRAGMA foreign_keys=ON;
                 CREATE TABLE schema_migrations (
                   version INTEGER PRIMARY KEY,
                   applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                 );
                 INSERT INTO schema_migrations(version) VALUES (1),(2);
                 CREATE TABLE workspaces (
                   id TEXT PRIMARY KEY,
                   owner_user_id TEXT NOT NULL,
                   name TEXT NOT NULL,
                   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                 );
                 INSERT INTO workspaces(id,owner_user_id,name)
                   VALUES ('w-migrate','u-migrate','Migration test');
                 CREATE TABLE bookings (
                   workspace_id TEXT NOT NULL,
                   id TEXT NOT NULL,
                   resource_id TEXT NOT NULL,
                   payload TEXT NOT NULL,
                   version INTEGER NOT NULL DEFAULT 1,
                   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                   PRIMARY KEY(workspace_id,id),
                   FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
                 );
                 INSERT INTO bookings(workspace_id,id,resource_id,payload,version)
                   VALUES ('w-migrate','b-migrate','r-migrate','{}',4);
                 CREATE TABLE outbox (
                   id TEXT PRIMARY KEY,
                   idempotency_key TEXT NOT NULL UNIQUE,
                   workspace_id TEXT NOT NULL,
                   entity TEXT NOT NULL,
                   entity_id TEXT NOT NULL,
                   operation TEXT NOT NULL CHECK(operation IN ('upsert','delete')),
                   version INTEGER NOT NULL,
                   payload TEXT,
                   status TEXT NOT NULL DEFAULT 'pending'
                     CHECK(status IN ('pending','synced','failed')),
                   attempts INTEGER NOT NULL DEFAULT 0,
                   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                   next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                   last_error TEXT,
                   FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
                 );
                 INSERT INTO outbox(
                   id,idempotency_key,workspace_id,entity,entity_id,operation,version,
                   payload,status,attempts,last_error
                 ) VALUES (
                   'o-migrate','idem-migrate','w-migrate','booking','b-migrate','upsert',4,
                   'legacy-payload','failed',2,'temporary'
                 );
                 CREATE TABLE tombstones (
                   workspace_id TEXT NOT NULL,
                   entity TEXT NOT NULL,
                   entity_id TEXT NOT NULL,
                   version INTEGER NOT NULL,
                   deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                   PRIMARY KEY(workspace_id,entity,entity_id),
                   FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
                 );
                 INSERT INTO tombstones(workspace_id,entity,entity_id,version)
                   VALUES ('w-migrate','booking','b-deleted',8);",
            )
            .unwrap();

        let db = PmsDatabase::from_connection(connection).unwrap();
        let outbox = db.pending_outbox("w-migrate", 10).unwrap();
        assert_eq!(outbox.len(), 1);
        assert_eq!(outbox[0].id, "o-migrate");
        assert_eq!(outbox[0].status, "failed");
        assert_eq!(outbox[0].attempts, 2);
        assert_eq!(outbox[0].base_server_version, 0);
        let booking_server_version: i64 = db
            .connection
            .query_row(
                "SELECT server_version FROM bookings WHERE workspace_id='w-migrate' AND id='b-migrate'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let tombstone_server_version: i64 = db
            .connection
            .query_row(
                "SELECT server_version FROM tombstones WHERE workspace_id='w-migrate' AND entity_id='b-deleted'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(booking_server_version, 0);
        assert_eq!(tombstone_server_version, 0);
    }

    #[test]
    fn local_schema_v12_tracks_p2p_and_membership_storage() {
        let db = database();
        let outbox_sql: String = db
            .connection
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='outbox'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let version: i64 = db
            .connection
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .unwrap();
        let entity_records_exists: bool = db
            .connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='entity_records')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let entity_page_index_exists: bool = db
            .connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_entity_records_page')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let p2p_events_exists: bool = db
            .connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='p2p_events')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let p2p_clock_exists: bool = db
            .connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='p2p_clock')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let peer_cursors_exists: bool = db
            .connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='p2p_peer_cursors')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let record_frontiers_exists: bool = db
            .connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='p2p_record_frontiers')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let peer_acks_exists: bool = db
            .connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='p2p_peer_acks')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let node_order_index_exists: bool = db
            .connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_p2p_events_workspace_node_order')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let booking_conflicts_exists: bool = db
            .connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='p2p_booking_conflicts')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(version, 12);
        assert!(outbox_sql.contains("'conflict'"));
        assert!(
            entity_records_exists,
            "v5 must create the generic PMS entity store"
        );
        assert!(
            entity_page_index_exists,
            "v5 must create the workspace-scoped keyset index"
        );
        assert!(
            p2p_events_exists,
            "v6 must create the durable P2P event log"
        );
        assert!(
            p2p_clock_exists,
            "v6 must create the persisted vector clock"
        );
        assert!(
            peer_cursors_exists,
            "v7 must persist peer transport cursors"
        );
        assert!(
            record_frontiers_exists,
            "v7 must persist resolved and conflicting event frontiers"
        );
        assert!(
            peer_acks_exists,
            "v8 must persist per-peer outbound acknowledgement cursors"
        );
        assert!(
            node_order_index_exists,
            "v9 must index locally authored events for bounded outbound paging"
        );
        assert!(
            booking_conflicts_exists,
            "v10 must create the durable cross-booking conflict registry"
        );
    }

    #[test]
    fn delete_outbox_carries_the_last_acknowledged_server_version() {
        let mut db = database();
        db.upsert_booking_outbox_only("w-1", &booking("b-server-version"), "idem-create")
            .unwrap();
        let created = db.pending_outbox("w-1", 1).unwrap().remove(0);
        assert_eq!(created.base_server_version, 0);
        assert!(db.acknowledge_outbox("w-1", &created.id, 12).unwrap());

        assert!(db
            .delete_booking_outbox_only("w-1", "b-server-version", "idem-delete")
            .unwrap());
        let deleted = db.pending_outbox("w-1", 1).unwrap().remove(0);
        assert_eq!(deleted.operation, "delete");
        assert_eq!(deleted.base_server_version, 12);

        assert!(db.acknowledge_outbox("w-1", &deleted.id, 13).unwrap());
        let server_version: i64 = db
            .connection
            .query_row(
                "SELECT server_version FROM tombstones
                 WHERE workspace_id='w-1' AND entity='booking' AND entity_id='b-server-version'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(server_version, 13);
    }

    #[test]
    fn local_workspace_owner_must_match_authenticated_account() {
        let db = database();
        db.ensure_workspace("w-owner", "u-owner", "Personal")
            .unwrap();
        assert!(db.workspace_is_owned_by("w-owner", "u-owner").unwrap());
        assert!(!db.workspace_is_owned_by("w-owner", "u-other").unwrap());
        assert!(!db.workspace_is_owned_by("w-missing", "u-owner").unwrap());
    }

    #[test]
    fn inbound_page_rejects_events_not_authored_by_the_authenticated_peer() {
        let mut db = database();
        let forged = remote_event(
            "node-c",
            1,
            &[("node-c", 1)],
            "booking",
            "b-forged-origin",
            P2pOperation::Upsert,
            Some(serde_json::to_value(booking("b-forged-origin")).unwrap()),
        );
        assert!(db
            .apply_received_p2p_batch(P2pInboundBatch {
                workspace_id: "w-1",
                peer_id: "node-b",
                expected_cursor: 0,
                next_cursor: 1,
                events: std::slice::from_ref(&forged),
            })
            .is_err());
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 0);
        let cursor: Option<i64> = db
            .connection
            .query_row(
                "SELECT cursor FROM p2p_peer_cursors WHERE workspace_id='w-1' AND peer_id='node-b'",
                [],
                |row| row.get(0),
            )
            .optional()
            .unwrap();
        assert_eq!(cursor, None);
    }

    #[test]
    fn empty_inbound_page_cannot_advance_peer_cursor_and_skip_events() {
        let mut db = database();
        let result = db.apply_received_p2p_batch(P2pInboundBatch {
            workspace_id: "w-1",
            peer_id: "peer-a",
            expected_cursor: 0,
            next_cursor: 1,
            events: &[],
        });
        assert!(result.is_err());
        let cursor: Option<i64> = db
            .connection
            .query_row(
                "SELECT cursor FROM p2p_peer_cursors WHERE workspace_id='w-1' AND peer_id='peer-a'",
                [],
                |row| row.get(0),
            )
            .optional()
            .unwrap();
        assert_eq!(cursor, None);
        assert_eq!(db.p2p_event_count("w-1").unwrap(), 0);
    }

    #[test]
    fn remote_booking_merge_applies_newer_rows_and_ignores_stale_versions() {
        let db = database();
        let mut remote = booking("b-remote");
        remote.guest_name = "Remote Guest".into();
        assert_eq!(
            db.apply_remote_booking("w-1", &remote, 8, None).unwrap(),
            RemoteBookingApply::Applied
        );
        let restored = db.get_booking("w-1", "b-remote").unwrap().unwrap();
        assert_eq!(restored.guest_name, "Remote Guest");
        let version: i64 = db
            .connection
            .query_row(
                "SELECT server_version FROM bookings WHERE workspace_id='w-1' AND id='b-remote'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(version, 8);

        remote.guest_name = "Stale Guest".into();
        assert_eq!(
            db.apply_remote_booking("w-1", &remote, 7, None).unwrap(),
            RemoteBookingApply::Stale
        );
        assert_eq!(
            db.get_booking("w-1", "b-remote")
                .unwrap()
                .unwrap()
                .guest_name,
            "Remote Guest"
        );
    }

    #[test]
    fn remote_pull_never_overwrites_pending_local_outbox_mutations() {
        let mut db = database();
        let mut local = booking("b-pending-remote");
        local.guest_name = "Local Pending".into();
        db.upsert_booking_outbox_only("w-1", &local, "idem-local-pending")
            .unwrap();

        let mut remote = booking("b-pending-remote");
        remote.guest_name = "Remote Newer".into();
        assert_eq!(
            db.apply_remote_booking("w-1", &remote, 42, None).unwrap(),
            RemoteBookingApply::SkippedPending
        );
        assert_eq!(
            db.get_booking("w-1", "b-pending-remote")
                .unwrap()
                .unwrap()
                .guest_name,
            "Local Pending"
        );
    }

    #[test]
    fn remote_pull_applies_soft_deletes_and_never_resurrects_local_tombstones() {
        let db = database();
        let remote = booking("b-remote-delete");
        assert_eq!(
            db.apply_remote_booking("w-1", &remote, 4, None).unwrap(),
            RemoteBookingApply::Applied
        );
        assert_eq!(
            db.apply_remote_booking("w-1", &remote, 5, Some("2026-11-22T12:00:00+00:00"))
                .unwrap(),
            RemoteBookingApply::Applied
        );
        assert!(db.get_booking("w-1", "b-remote-delete").unwrap().is_none());

        let resurrected = booking("b-remote-delete");
        assert_eq!(
            db.apply_remote_booking("w-1", &resurrected, 6, None)
                .unwrap(),
            RemoteBookingApply::SkippedTombstone
        );
        assert!(db.get_booking("w-1", "b-remote-delete").unwrap().is_none());
        let server_version: i64 = db
            .connection
            .query_row(
                "SELECT server_version FROM tombstones
                 WHERE workspace_id='w-1' AND entity='booking' AND entity_id='b-remote-delete'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(server_version, 5);
    }

    #[test]
    fn sync_cursor_is_monotonic_for_timestamp_and_id_ties() {
        let db = database();
        db.store_sync_cursor("w-1", "bookings", "2026-11-22T12:00:00+00:00", "a1", 5)
            .unwrap();
        db.store_sync_cursor("w-1", "bookings", "2026-11-22T12:00:00+00:00", "a1", 7)
            .unwrap();
        db.store_sync_cursor("w-1", "bookings", "2026-11-22T12:00:00+00:00", "a3", 1)
            .unwrap();
        db.store_sync_cursor("w-1", "bookings", "2026-11-22T11:59:59+00:00", "zz", 99)
            .unwrap();
        let cursor = db.sync_cursor("w-1", "bookings").unwrap().unwrap();
        assert_eq!(cursor.updated_at, "2026-11-22T12:00:00+00:00");
        assert_eq!(cursor.entity_id, "a3");
        assert_eq!(cursor.server_version, 1);
        assert!(db.sync_cursor("w-2", "bookings").unwrap().is_none());
    }

    #[test]
    fn remote_delete_is_not_allowed_to_override_pending_local_update() {
        let mut db = database();
        let local = booking("b-delete-pending");
        db.upsert_booking_outbox_only("w-1", &local, "idem-pending-delete")
            .unwrap();
        assert_eq!(
            db.apply_remote_booking("w-1", &local, 99, Some("2026-11-22T13:00:00+00:00"))
                .unwrap(),
            RemoteBookingApply::SkippedPending
        );
        assert!(db.get_booking("w-1", "b-delete-pending").unwrap().is_some());
    }

    #[test]
    fn recreation_keeps_version_monotonic_after_tombstone() {
        let mut db = database();
        let item = booking("b-1");
        db.upsert_booking_outbox_only("w-1", &item, "idem-1")
            .unwrap();
        db.delete_booking_outbox_only("w-1", "b-1", "idem-2")
            .unwrap();
        db.upsert_booking_outbox_only("w-1", &item, "idem-3")
            .unwrap();
        let version: i64 = db
            .connection
            .query_row(
                "SELECT version FROM bookings WHERE workspace_id='w-1' AND id='b-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(version, 3);
    }
}
