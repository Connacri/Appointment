# Android Native SQLite Mapping — Initial Audit

Status: initial source audit for issue #36. This document is a gap register, not approval to migrate live data or to enable multi-device writes.

## Audited source state

- Browser IndexedDB: database `OmniBook_ObjectBox_Store`, schema v18, **27 object stores** in `src/db/indexedDb.ts`.
- Windows native persistence: `windows-native/src/database.rs`, `database_entities.rs`, `database_p2p.rs` and `database_membership.rs`; `PmsDatabase` schema version 12.
- SQLite engine already used by Windows: Rust `rusqlite 0.32` with `bundled` SQLite.
- The Windows executable crate is explicitly Windows-only (`compile_error!` on non-Windows). The database/domain/P2P modules themselves use platform-neutral Rust APIs and `rusqlite`; they are candidates for extraction into a shared storage crate.
- There is no Android React Native persistence adapter yet. The RN bootstrap does not open this database or import PMS records.

## Recommended engine direction

Prefer **one shared Rust SQLite storage core based on the existing PmsDatabase/rusqlite implementation**, extracted from the Windows-only application crate and consumed by both Windows and a narrow Android JNI adapter.

Reasons:
1. Reuses the existing transaction, Outbox, tombstone, booking-conflict, P2P and signed-membership implementation instead of reimplementing those rules in Kotlin/Room or a second React Native SQLite library.
2. Keeps SQL and domain invariants outside React components. The JS boundary should expose typed business commands and bounded page queries, not arbitrary SQL.
3. Uses SQLite's native transactions, prepared/parameterized statements, indexes, WAL-capable file storage and backup APIs through an existing tested Rust dependency.
4. Avoids diverging Android and Windows P2P membership/booking-conflict semantics.

Alternatives considered:
- AndroidX Room: maintained Android-native SQLite abstraction, but a separate Kotlin implementation would duplicate the existing Rust persistence and P2P rules.
- A React Native JSI SQLite package (for example op-sqlite): potentially low bridge overhead, but creates a second storage implementation and does not reuse Windows PmsDatabase.
- Reusing the Rust core is the preferred direction, **subject to a real Android NDK cross-build, JNI lifecycle/locking tests, backup/restore tests and query benchmarks**. Do not claim Android support until those gates pass.

## Store mapping

| IndexedDB v18 store | Existing Windows SQLite representation | Initial status / required work |
|---|---|---|
| bookings | `bookings` | Partial. JSON payload and workspace/id key are retained; resource/time/status/sector query indexes and booking atomic-command parity need verification. |
| invoices | `entity_records` with entity `invoice` | Partial. Generic JSON preserves unknown fields; invoice document-number uniqueness is not currently enforced by the generic non-unique index. |
| resources | `entity_records` with entity `resource` | Partial. Generic payload and sector index exist; typed constraints and hierarchy checks need parity tests. |
| outbox | `outbox` / `outbox_v3` | Partial. Idempotency key and due/workspace indexes exist; verify exact status, retry, ordering and atomic multi-entity semantics. |
| tombstones | `tombstones` | Partial. Workspace/entity/entity_id primary key exists; verify deletion timestamp/version and import behavior. |
| workspaceEntities | `entity_records` | Partial. Composite workspace/entity/entity_id key and paginated entity index exist; compare every IndexedDB index and payload field. |
| bookingArchiveRecords | none found | Missing. Add bounded archive table, composite key and workspace/date indexes. |
| bookingArchiveManifests | none found | Missing. Add manifest table, checksum/count validation and restore contract. |
| localBusinessEntities | none found | Missing. Existing entity_records requires a workspace FK; local-only records need a distinct scope that cannot be silently assigned to a workspace. |
| issuedCards | `entity_records` candidate | Partial. Generic payload can preserve fields; verify status/issuedAt/roomNumber indexes and card-lock lifecycle isolation. |
| resourceGroups | `entity_records` candidate | Partial. Generic payload/sector index exists; verify building/workspace parent constraints. |
| eventLogs | `entity_records` candidate | Partial. Generated timestamp/category fields and indexes exist, but retention, ordering and local-only semantics need explicit mapping. |
| p2pEvents | `p2p_events` | Strong candidate. Immutable event JSON, workspace/event identity, workspace/node/sequence uniqueness and local ordering exist; verify byte-canonical idempotency. |
| p2pClock | `p2p_clock` | Present. Workspace/node composite key and sequence. |
| p2pMeta | none found | Missing. Define key/value metadata scope and reset/recovery semantics. |
| p2pPeerCursors | `p2p_peer_cursors` | Present. Workspace/peer composite key. Verify exact last-page replay receipt parity. |
| p2pRecordFrontiers | `p2p_record_frontiers` | Present. Workspace/entity/entity_id composite key and frontier JSON. |
| p2pTransportQueue | `p2p_events.local_order` candidate | Mapping candidate only. Prove that outbound queue retention, ACK, retry and per-peer delivery semantics match the IndexedDB queue; do not assume equivalence from the column name. |
| p2pPeerAcks | `p2p_peer_acks` | Present. Workspace/peer ACK cursor and offered cursor. |
| p2pBookingConflicts | `p2p_booking_conflicts` | Present. Workspace/conflict key, source events, resource interval and status; verify split-page resolution markers and transaction parity. |
| membershipAnchors | `membership_anchors` | Present. Workspace/establishment scope and trusted owner key. |
| membershipEvents | `membership_events` | Present. Immutable envelope and actor sequence; SQLite stores event/device IDs as BLOB while IndexedDB projections use lowercase hex. Verify canonical byte parity. |
| membershipRegistry | `membership_registry` | Present. Device registry and public-key uniqueness; compare extra SQLite uniqueness with the IndexedDB contract. |
| membershipConflicts | `membership_conflicts` | Schema mismatch to resolve: SQLite conflict-kind CHECK values differ from the TypeScript membership conflict union. |
| membershipPeerCursors | `membership_peer_cursors` | Present. Workspace/establishment/peer composite key. |
| membershipEvaluationState | `membership_evaluation_state` | Present. Frontier digest and recovery public key; compare the full TypeScript record contract. |
| membershipEventEquivocations | `membership_event_equivocations` | Semantically similar but representation differs: SQLite primary key includes the full observed envelope bytes; IndexedDB key includes SHA-256 digest and verifies exact bytes on collision. Define one cross-platform canonical identity rule. |

## Confirmed SQLite schema observations

- `PmsDatabase` is at schema version 12; IndexedDB v18 is a separate version sequence. Never compare the numbers as if they were one schema.
- `entity_records` is workspace-scoped and stores the complete JSON payload, with generated columns for sector, status, document number, issued time, room number, event timestamp and category. It is a useful generic projection but does not by itself satisfy every store's uniqueness or local-only rules.
- Current entity indexes include page, sector, status, document number, room, event time and category. The document-number index is not unique.
- Current booking index inventory in the audited Rust module is materially narrower than the IndexedDB booking index set.
- SQLite membership migrations are v11/v12. The v12 equivocation table stores the full alternate envelope in its primary key; this is not byte-for-byte the same key strategy as the IndexedDB digest-keyed store.
- The existing Rust migration path backs up non-empty databases before upgrading and refuses a downgrade when the stored schema is newer. Android still needs device-level backup/restore and interrupted-upgrade tests.

## Hard gates before implementation/cutover

1. Extract `database.rs`, `database_entities.rs`, `database_p2p.rs`, `database_membership.rs`, `domain.rs` and `p2p.rs` into a platform-neutral Rust storage crate without changing Windows behavior.
2. Add Android target builds for the shared Rust crate and a separate JNI bridge. Run all SQLite operations on a dedicated background executor/thread; never block the React Native UI thread or expose a shared `rusqlite::Connection` to JS.
3. Complete the 27-store mapping, including missing archive, local-only and P2P metadata semantics, unique indexes and membership enum/key differences.
4. Keep every critical command atomic across business projection, Outbox, tombstone, P2P event/frontier/conflict and cursor state as required by `docs/DATA_CONTRACT.md`.
5. Preserve lazy pagination and indexed filters. No startup full-table hydration.
6. Add shared contract tests plus Android instrumentation tests for migrations, process death, backup/restore, transaction rollback, idempotency, workspace/establishment isolation and query plans.
7. Keep production Android on Capacitor until issue #35 proves lossless IndexedDB export/import and the RN build passes physical-device acceptance with the production app ID/signing identity.

## Explicit non-claims

This audit does not prove full Windows parity, Android JNI compatibility, Android SQLite performance, complete store equivalence, successful data migration or production P2P authorization. Production P2P remains `SINGLE_DEVICE` until its independent membership, transport and domain gates pass.
