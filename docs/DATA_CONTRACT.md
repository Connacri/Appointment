# Appointment — Data Contract

Status: normative business-data invariants and persistence contract. This document defines the data rules that every UI command, TypeScript/Rust model, IndexedDB/SQLite adapter, Supabase migration/repository, import/export path and synchronization adapter must preserve. Implementation progress and P2P delivery sequencing belong in [P2P_IMPLEMENTATION_PLAN.md](P2P_IMPLEMENTATION_PLAN.md) and [PROJECT_STATUS.md](PROJECT_STATUS.md).

## Scope and non-negotiable hierarchy

- Preserve the business hierarchy `Hotel → Establishment → Floor → Resource`. One hotel may contain multiple establishments; an establishment represents a physical building. A workspace is only a technical tenant, never a hotel or building. ResourceGroup is a functional classification, not a physical building.
- Never fabricate, silently merge or rename hotels, establishments/buildings, floors, rooms/resources or reservations during import, migration, sync or recovery.
- Preserve source identifiers, parent relationships, timestamps, unknown fields and deletion semantics. Ambiguous parentage must be quarantined/reported rather than guessed.
- Local durable success is not global confirmation. Partitioned peers must preserve provisional status and explicit conflicts for operations that cannot be globally serialized offline.
- A data change is incomplete until local and remote schemas, business rules, repositories, RLS/tenant constraints, import/export, sync and regression tests have been checked as one contract.

## IndexedDB migration safety

Every version-change migration must inspect `db.objectStoreNames` before calling
`transaction.objectStore(name)`. A store introduced by the same migration is not
available until after `createObjectStore` has run. Create all required indexes when
creating a new store, and add missing indexes only to stores that already exist.
Migration failure must abort atomically without deleting or resetting existing data.

Regression coverage: `tests/indexedDbUpgradeGuards.test.ts` checks that archive and
P2P queue index lookups are guarded and that newly created stores receive those indexes.

The v18 signed-membership migration follows the same additive rule. Its seven stores
are scoped by workspace and establishment; event actor/sequence indexes remain
non-unique to preserve fork evidence, while equivocation evidence is keyed by the
observed-envelope digest so retries are idempotent. The migration guard test also checks all seven store-creation guards, composite key
paths, and the non-auto-increment equivocation identity.

The v18 stores are consumed by `MembershipIndexedDbRepository` in
`src/services/p2p/membershipIndexedDbRepository.ts`. The repository is a persistence
boundary, not a TypeScript authorization engine:

- The trusted Genesis anchor is stored independently of the event log. It is provisioned
  only by local creation or authenticated recovery, validated through Rust, and cannot
  be silently replaced. Provisioning refuses to adopt pre-existing unanchored events or
  equivocation evidence.
- Canonical event envelopes are immutable. The event ID is the Rust-derived canonical
  event identifier. IndexedDB stores the actor device ID as lowercase hex and the actor
  sequence as a zero-padded 20-digit decimal string so the non-unique compound index is
  valid and numerically sortable. The previous actor event ID is retained as lowercase
  hex or null; these fields are indexes/projections, not a replacement for the envelope.
- Alternate canonical envelopes with the same event ID are retained in
  `membershipEventEquivocations`, keyed by the event ID and SHA-256 of the observed
  envelope. Exact envelope bytes are compared when a digest key already exists.
- Rust/WASM performs canonical event inspection and the complete historical membership
  evaluation. The inspection result is metadata only; authorization remains exclusively
  in the Rust evaluator. Local append checks local actor identity and actor-chain
  continuation; exact retries are idempotent, and locally rejected events are rolled
  back rather than persisted.
- Inbound transport callers must authenticate the peer before invoking the repository.
  Pages are limited to 500 events / 4 MiB, with a 32 KiB per-envelope bound. A stale peer
  cursor is rejected; an empty page cannot advance it.
- WASM inspection/evaluation runs outside IndexedDB transactions. The strict-durability
  readwrite transaction rechecks the membership revision, trusted anchor and peer cursor,
  then commits event rows, equivocation evidence, derived projections, evaluation state
  and cursor atomically.
- If Genesis is not yet present, inbound events remain pending. If equivocation evidence
  exists, the active registry is cleared fail-closed, disputed event IDs remain identified,
  and the frontier is reset. Registry/conflict/evaluation state is rebuildable from the
  immutable log and is never an independent authorization source.
- The repository history is bounded to 4,096 events. Checkpoint/recovery and bounded
  compaction are separate future work; production topology remains `SINGLE_DEVICE`
  until transport, key custody, convergence and domain invariants pass.

## Accepted consistency policy

**Offline with protection of critical operations and strict business rules.**

Each device may persist locally validated operations while disconnected. Critical operations
must carry a provisional state until the relevant peers have reconciled. A vector clock
detects causality; it does not detect business conflicts across different record IDs.

### Domain rules

| Domain | Local offline behavior | Reconciliation rule |
|---|---|---|
| Reservations | Check dates, resource, status and locally known overlaps. Mark as provisional when peer state is not current. | Check all active bookings for overlapping intervals on the same resource, even when booking IDs differ. Preserve both events and open a domain conflict. |
| Inventory | Check known local quantity; append a unique immutable stock movement. | Recompute from the movement ledger. Negative or conflicting balances require explicit reconciliation. |
| Invoices | Create drafts with globally unique IDs. | Finalize legally sequential numbers only from a preallocated range or after the required online/peer authorization. |
| Payments | Record immutable idempotent payment intents/receipts. | Distinguish locally recorded from externally settled. |
| Tasks | Create/update offline with stable IDs and versioned events. | Merge non-conflicting fields; retain concurrent incompatible changes for resolution. |
| Resources / buildings | Validate parent/workspace/establishment relationships locally. | Reject cross-workspace references; reconcile concurrent structural changes explicitly. |
| Establishment configuration | Versioned offline edits. | Explicit conflict policy for singleton configuration records. |
| CardLock device audit | Device-local unless a separate shared revocation contract is approved. | Do not replicate credentials or hardware secrets. |

A partitioned coordinator-free system cannot guarantee global room exclusivity, non-negative
shared stock or globally serializable financial numbering. If a workflow requires that
guarantee, it must remain provisional offline or consume preallocated escrow rights. No
local success indicator may imply global confirmation.

## Booking update scheduling guard

Creating a booking already checks resource/time overlap. Updates that change resource,
sector, dates or check-in/check-out times now run the same guard while excluding the
booking being edited. Reactivating a cancelled booking is also revalidated. The hotel
turnover buffer is symmetric: a 10-minute gap is required regardless of which booking
comes first. Cancelled bookings do not occupy a slot. Invalid proposed intervals fail
closed; malformed legacy intervals are ignored so they cannot block every future edit.
This remains a device-local check: concurrent offline bookings created on separate peers
still require a P2P cross-record conflict workflow before global confirmation.


### Durable booking command boundary

Booking creation, editing, status transitions, QR check-in and payment confirmation await the IndexedDB transaction before changing React state or displaying success. Workspace-backed writes atomically persist the booking projection, cloud Outbox intent and P2P event. Create, schedule edits and reactivation re-read the bookings store and validate resource/time overlap inside the same read-write transaction, preventing same-device stale-state double booking across tabs. Before workspace authentication, a local-only booking is still durably stored and validated but is not yet queued for cloud or P2P replication. A failed transaction leaves the previous UI projection unchanged. Cross-device concurrent reservations still require a P2P cross-record conflict workflow and must not be silently resolved by last-write-wins.

## Operational booking retention and historical archive (2026-11-27)

The operational booking projection retains:
- Every booking whose end date is on/after the rolling six-calendar-month cutoff.
- Every non-terminal booking, even when its end date is older than the cutoff.
- Future and in-house bookings regardless of age.

Only `checked_out` and `cancelled` bookings with `endDate < cutoff` are eligible for local archive. A booking with a pending or failed Outbox mutation, or an unacknowledged P2P transport-queue event, is skipped. Archive movement is performed in bounded IndexedDB transactions that write the archive record and manifest before deleting the operational row. Archive records are stored in the separate `bookingArchiveRecords` object store, partitioned by calendar semester, and are queried by exact workspace/date range. The app does not hydrate archive payloads during normal startup.

IndexedDB schema v15 adds:
- `endDate` and compound `statusEndDate` indexes on operational bookings.
- `bookingArchiveRecords` with workspace/end-date and workspace/booking indexes.
- `bookingArchiveManifests` with workspace/archive-time index.

**Current alignment status — partial implementation, not a completed retention pipeline:**
- Local IndexedDB archival, manifest tracking, operational-window hydration and lazy local date-window reads are implemented.
- Supabase still retains the complete booking history. The normal sync pull now requests only rows with end_date on/after the six-month cutoff or a non-terminal status; historical windows remain available through the paginated, overlap-safe listBookingsWindow query using the composite booking calendar index. This change does not delete or move remote rows and does not yet create private Storage archive objects.
- The 365-day analytics view now loads the required historical window lazily from the local archive and supplements it from Supabase; it does not hydrate older rows during normal app startup. If the remote history is unavailable and a device lacks the corresponding local archive, the comparison is explicitly partial/unavailable.
- The authenticated P2P inbound projection still needs an archive-aware projection path so old terminal events cannot repopulate the operational store.
- Windows SQLite parity and archive integrity/restore tests remain open.

The six-month rule is a performance boundary, not a legal-retention rule. Invoices, payments, audit events, card/lock security records and required accounting evidence must retain their own retention policy and must not be deleted merely because a stay is archived. Supabase remains the remote durable replica until a separately verified archive export, checksum, restore test and retention policy exist.

## Workspace membership resolution and initial Gantt load (2026-11-27)

Workspace resolution is based on the authenticated Supabase session and the RLS-filtered
`workspace_members` inner join returned by `listWorkspaces()`. Membership is never
created or inferred by the client when selecting a shared workspace.

Selection order:
- Reuse a previously selected shared workspace only when it is still returned by the
  authenticated membership query.
- If exactly one shared workspace is accessible, select it before creating or selecting
  the user's own personal workspace. This prevents a staff account from silently opening
  a new empty personal workspace instead of its hotel workspace.
- If multiple shared workspaces are accessible and no valid shared selection is cached,
  do not guess a tenant. Workspace selection remains unresolved and the Gantt stays gated.
- If no shared workspace is accessible, use or create the authenticated user's personal
  workspace as before.
- Offline reuse remains limited to the deterministic personal workspace. A shared
  membership cannot be assumed current while disconnected because it may have been revoked.

The Gantt initial-load contract is now explicit:
- Local IndexedDB hydration and workspace resolution must both finish first.
- In an online authenticated workspace, the first sync must complete with phase
  `synced` for that exact workspace before the Gantt mounts.
- `pending`, `error`, `no_workspace`, stale workspace IDs and unresolved workspace
  selection keep the Gantt hidden and expose a retry action.
- Offline and unconfigured/local-only operation remains available after local hydration;
  this is an explicit offline-first exception, not a claim that a remote sync succeeded.
- A successful sync for a previous workspace cannot unlock the Gantt for a different
  workspace.

This selection logic does not grant access to another user's workspace. An administrator
must establish membership through a separately secured invitation/membership workflow.
The current production workspace has one owner membership; additional staff accounts
will not see its data until they are explicitly added.

The browser IndexedDB and Windows Native SQLite stores remain separate physical stores.
The current native Windows companion syncs bookings only; full PMS domain parity is still
open. Do not claim cross-platform database identity or complete Windows replication.

## Canonical establishment identifiers

`stableEstablishmentId` canonicalizes the `est-` prefix. A profile that already
persists an identifier such as `est-hotel-oasis` must resolve to that same identifier;
it must never generate `est-est-hotel-oasis`. This is required for idempotent
backfill and to prevent a second empty establishment from being created when a
profile id is reused as the source slug. Regression coverage exists in
`tests/backfillPlanner.test.ts`. Existing duplicate rows are not automatically
deleted or deactivated by this normalization; they require a separate, verified
data-cleanup decision.


## Local atomic task completion and stock consumption (2026-11-27)

The task completion command is a single durable local mutation:

- The task status transition, affected stock-item projections and immutable stock-movement records are passed to one IndexedDB strict transaction.
- Local-only installations use one atomic `localBusinessEntities` transaction; workspace installations commit workspace projections, Outbox records, tombstones and P2P events together.
- Repeated consumed-item lines are aggregated by stock item. Missing items, invalid quantities and insufficient stock abort the complete command.
- A transaction precondition rejects a second completion if the persisted task is already `done`, preventing duplicate stock deductions from concurrent/repeated completion attempts.
- React state changes only after the transaction commits. The new command does not add direct localStorage business writes.

Boundary: Supabase still dispatches task and stock-movement entities separately. Server-side atomic completion, end-to-end P2P transport and awaited/fail-closed behavior for the remaining generic task CRUD commands are not covered by this local transaction.


Regression guard: `tests/indexedDbMutationAtomicity.test.ts` verifies that the task-completion command stays on the atomic IndexedDB path and does not reintroduce direct localStorage writes for stock projections or movements.


## Awaited task CRUD command boundary (2026-11-27)

Task creation, status updates, subtask toggles, deletion, staff quick-task assignment and checkout turnover-task generation now await durable IndexedDB persistence before updating the React task projection or reporting success. Checkout turnover tasks are inserted as one bounded batch transaction rather than independent fire-and-forget writes. The UI marks task notifications read and closes task-entry flows only after the command returns success.

Task completion with stock consumption retains the atomic combined task/stock command documented above. The staff-creation flow's optional initial-task fan-out and other non-task business entities remain separate work.


## Staff onboarding transaction (2026-11-27)

Staff creation and its optional initial tasks now share one local IndexedDB transaction. Workspace mode emits the staff and task Outbox/P2P records in the same transaction; local-only mode writes both projections atomically. UI success is displayed only after durable commit. This does not yet make later staff assignment, promotion, transfer or deletion commands awaited.


## Awaited staff lifecycle commands (2026-11-27)

Assignment, promotion/transfer and deletion now report success only after their IndexedDB persistence/tombstone command completes. Failed commands leave the UI open and do not change the staff projection. These operations remain separate from any dependent task reassignment.


## Staff lifecycle persistence regression guard (2026-11-27)

The staff lifecycle command boundary is now covered by `tests/indexedDbMutationAtomicity.test.ts`. Creation with optional initial tasks uses one multi-entity IndexedDB transaction; assignment and promotion/transfer await the same staff projection/Outbox/P2P persistence path; deletion awaits the tombstone-aware delete path. React projections and success feedback are changed only after the durable command resolves.


## Awaited supplier and purchase-order CRUD (2026-11-27)

Supplier create/update/delete and purchase-order create/update/delete now await the local IndexedDB Outbox/tombstone command before updating React projections. The stock UI routes these commands through a single pending/error boundary, preserves supplier form values after failed saves, and waits for order persistence before treating it as dispatched. Purchase-order receipt remains a separate atomic stock/PO command; this change does not convert the server-side multi-line receipt into one Supabase RPC.


## Purchase-order dispatch persistence ordering (2026-11-27)

The stock UI now awaits draft/confirmed purchase-order persistence before marking a dispatch as sent through WhatsApp, email, SMS or copy. A failed local save prevents the sent-status update; the shared stock mutation error surface reports the failure.


## Atomic cloud purchase-order receipt (2026-11-27)

A receipt is one durable local command. Its purchase-order Outbox payload carries the immutable
receipt movement set; individual movement envelopes are still appended to the local P2P event
log, but are not dispatched as independent Supabase mutations.
The `receiptMovements` payload is captured in the same IndexedDB transaction as the
purchase-order state and P2P events. The Supabase receipt RPC is the only cloud writer for
that batch; movement rows must never be replayed through `apply_stock_movement` individually. The cloud dispatcher calls
`apply_purchase_order_receipt`, which locks the purchase order and affected stock rows,
validates received quantities against the order lines and commits the stock movement ledger,
stock quantity projections and `purchase_orders.status/received_at` in one PostgreSQL
transaction. A retry after a lost ACK verifies the exact committed movement set and returns
success without applying quantities twice. Later edits to the same order are held behind a
failed receipt Outbox record. Local/offline receipt remains durable locally and is not
represented as cloud-confirmed until this RPC commits.

The RPC is an online workspace operation and relies on the existing authenticated RLS policies
for purchase-order and stock-item mutation. It does not create global stock consensus between
disconnected devices; offline local state remains provisional until reconciliation.
The source migration filename is `20261127183249_apply_purchase_order_receipt_atomically.sql`,
matching the migration version recorded by the production Supabase project.


## P2P booking-conflict resolution invariants (2026-11-28)

A booking overlap is a durable conflict record derived from two immutable booking
source events. Resolving it is a separate immutable P2P command; a booking
cancellation by itself is not proof that the conflict was resolved.

The following invariants apply to both IndexedDB and native SQLite:

1. A resolution decision is a `booking_conflict` upsert event. Its payload must
   identify the conflict, both exact source event IDs, the actor node, a non-empty
   reason, the decision (`keep_booking` or `reject_both`), the selected booking
   when applicable, the cancellation event IDs and the corresponding cancelled
   booking IDs.
2. Every cancellation event created for the decision carries
   `p2pConflictResolutionId` in the immutable P2P event payload. This marker is
   transport metadata only. It must be removed before writing the business
   booking projection or the Supabase Outbox payload.
3. A receiver must keep the conflict `pending` when it sees a cancellation
   carrying the matching marker, even if the decision event has not arrived yet.
   Transport pages may split the cancellation events from the decision event.
   The receiver must not infer a terminal conflict state from those cancellations.
4. The decision is applied only after both source events are present and match the
   conflict, the actor node matches the decision event author, the decision and
   cancellation lists are structurally valid, the decision vector clock includes
   every source and cancellation event, each cancellation is the resolved
   frontier for its booking, and the materialized booking projection is cancelled.
5. If the current booking frontiers no longer expose the original overlap, a
   receiver may reconstruct the missing conflict snapshot only from the two
   immutable source events named by the decision. The reconstructed conflict ID
   must match the decision event's entity ID.
6. Local resolution is one SQLite/IndexedDB transaction over cancellation
   projections, Outbox records, cancellation events, decision event and terminal
   conflict snapshot. Inbound application is one transaction over received
   events, projections, conflict snapshot and peer cursor. A failed write must
   roll back the transaction and must not advance the cursor.

A missing, malformed, concurrent or causally incomplete decision remains pending;
it is never promoted to `resolved` or `rejected` by inference. An unrelated
cancellation may supersede a conflict only when it has no matching resolution
marker and no corresponding decision event.

The marker is not an authorization credential. Matching `actorNodeId` to the
event author is an integrity check, not cryptographic authentication. Signed,
establishment-scoped membership, administrator authorization, revocation and
protocol capability/version negotiation remain separate prerequisites. Mixed
client versions that do not understand the resolution marker are not safe peers
for production multi-device replication.

Current implementation alignment: TypeScript IndexedDB and Rust SQLite contain
the local/inbound resolution paths and split-page marker handling. The latest
source changes still require a clean quality run and native Windows build/test
after this invariant update. Do not enable production P2P replication based on
this contract alone.

## Signed P2P membership IndexedDB schema v18 (2026-11-30)

The browser database upgrade from v17 to v18 adds seven establishment-scoped stores for the signed membership ledger: trusted anchors, immutable canonical event envelopes, rebuildable device registry, conflicts, per-peer membership cursors, evaluator state and equivocation evidence. Creation is additive and preserves the existing database name and prior stores. Trusted anchors remain separate from replicated events; registry and evaluator state are projections, not trust anchors.

Membership event identity is scoped by workspace, establishment and event ID. The actor/sequence index is intentionally non-unique so competing actor-chain branches remain retainable evidence. Equivocation evidence uses a deterministic key containing the workspace, establishment, event ID and SHA-256 digest of the observed alternate envelope; the repository must compare exact envelope bytes when a digest key already exists. Repeated delivery must not create duplicate evidence rows.

This change is a schema foundation only. Transactional repository methods, trusted-anchor loading, Rust/WASM-backed evaluation and projection rebuild, atomic inbound event/equivocation/cursor application, local signed append, restart/replay tests and browser runtime tests are not implemented by schema creation. No membership or business authorization may be inferred from these stores until those paths are implemented and verified. Private signing/recovery keys, PINs, PAKE scalars and session secrets must never be persisted in IndexedDB.

Production topology remains SINGLE_DEVICE. Do not enable multi-device business writes until the membership acceptance gates in [P2P_MEMBERSHIP_LEDGER.md](P2P_MEMBERSHIP_LEDGER.md) pass on every supported platform.


### P2P inbound replay receipt and ACK recovery

The IndexedDB inbound cursor row stores the exact most recently committed page receipt:
- the previous and resulting peer cursor;
- the ordered event-ID list for that page;
- the durable peer cursor itself.

The receipt is written in the same strict transaction as the inbound immutable events, materialized records, booking conflict state and cursor. A receiver may re-ACK a retransmitted page after a lost ACK only when the cursor range and ordered event-ID list match the last committed receipt and every stored event is byte-semantically identical under the P2P canonical JSON comparison. A subset, reordered page, altered payload, stale cursor or uncommitted event is not acknowledged. Duplicate event IDs inside one inbound page are rejected before the transaction begins.

This receipt is a bounded last-page recovery marker, not a general event-history index. The sender must stop advancing its next page until it receives the prior exact ACK; this keeps the last receipt sufficient for lost-ACK recovery. Windows SQLite parity and transport-level conformance tests remain required before cross-platform production enablement.

Inbound P2P page application is additionally fenced by the establishment's persisted
`DeviceRegistry` in the same strict IndexedDB transaction. The receiver requires:
- the registry and initialization marker to exist and match the exact workspace/building;
- `MULTI_DEVICE` mode and the exact membership epoch negotiated by the authenticated session;
- both the local device and remote peer to be active in that registry;
- the remote peer's stored signing-key fingerprint to match the authenticated session.

A registry change racing an inbound page therefore aborts the event/projection/cursor commit. A peer revoked or moved to a newer registry epoch cannot continue writing through a previously established session. The transport session is revalidated before each bounded page as an additional early rejection; the transactional registry check is the final inbound write fence.


### P2P anti-entropy contiguous event availability

Vector-clock knowledge and locally stored event availability are different facts. A received event may carry a causal clock component for a predecessor whose immutable event envelope has not yet arrived. Therefore, a vector-clock maximum MUST NOT be used as proof that the corresponding event sequence is available for replay or repair.

For a given workspace and origin node, the anti-entropy availability frontier is the highest contiguous sequence beginning at 1 for which every immutable event envelope is actually present in the local `p2p_events` / `p2pEvents` store. A hole terminates the contiguous prefix even if later sequence numbers or a larger vector-clock component are present.

Repair reads MUST:
1. Be scoped to one exact workspace and origin node.
2. Request a positive, ordered sequence interval of at most 500 events.
3. Return every sequence in the requested interval exactly once and in ascending order; a missing sequence, duplicate, wrong origin or wrong workspace is an error.
4. Enforce the 4 MiB batch ceiling and the per-event validation/size ceiling before returning the page.
5. Bound contiguous-prefix scans to 100,000 rows per call. Exceeding this limit fails closed rather than reporting an unverified complete frontier.

The shared planner limits one pass to 16 ranges of at most 500 events each. A truncated plan reports that more repair work remains; it is not a complete-sync signal.

Current implementation alignment: IndexedDB and Windows SQLite expose matching contiguous-prefix and exact-range read primitives. The TypeScript session orchestrator uses them for bounded contiguous-prefix repair in both directions. Both persistence layers now expose transactional repair apply: IndexedDB reuses its strict inbound transaction, while Windows SQLite exposes `PmsDatabase::apply_authenticated_p2p_repair_range`, which reuses the authenticated membership checks and preserves the ordinary peer cursor. Native Windows session orchestration, production authenticated transport and repair-specific network ACK remain open. These storage/session components do not authorize multi-device production operation. Production remains `SINGLE_DEVICE`.


### P2P anti-entropy repair application and cursor isolation (2026-12-01)

An anti-entropy repair range is not an ordinary transport page. It fills an exact missing origin-sequence interval and MUST NOT advance the normal per-peer page cursor or replace its last-page replay receipt.

The IndexedDB repair-apply path follows these invariants:

1. The range must contain exactly every sequence from `fromSequence` through `toSequence`, for the authenticated peer node and exact workspace. It is limited to 500 events and 4 MiB.
2. The receiver reads the current normal peer cursor, then checks that the same cursor is still present inside the strict write transaction. A concurrent normal page commit aborts the repair; the caller retries in a later session.
3. Repair events, vector-clock merge, immutable event-ID/equivocation checks, materialized projections, record frontiers and booking-conflict processing use the same strict transaction and membership/device/key/epoch fences as an ordinary inbound page.
4. Re-delivery is idempotent only when the immutable event identity and contents match. A conflicting reuse of an event ID aborts the transaction.
5. The repair transaction does not write `p2pPeerCursors`; in particular, it does not change `cursor` or overwrite `lastPage`. The normal page replay receipt therefore remains valid after an independent range repair.
6. A receiver may ACK an inbound repair only after the strict transaction commits. A sender may treat an outbound repair as complete only after the remote returns an ACK matching the exact workspace, origin, sequence interval and ordered event IDs.

Current implementation alignment: the TypeScript IndexedDB repository and Windows SQLite repository now expose transactional repair-apply entry points. The TypeScript bounded replication-session orchestrator performs contiguous-prefix repair in both directions. The Windows SQLite method reuses its strict authenticated inbound transaction, validates the exact origin-sequence range, preserves the normal peer cursor and returns only after commit. A native Windows session adapter is not yet wired to the frontier/range and repair-apply methods. Transport methods remain injected interfaces; this change does not implement authenticated TLS/Noise networking, arbitrary sparse-hole inventory, tombstone compaction or physical-device recovery testing. Production topology remains `SINGLE_DEVICE`.


### Native authenticated transport binding (APPNSV02)

The Noise channel binding now includes the deterministic PAKE-transcript session ID, P2P protocol version, both node IDs, both membership device IDs, workspace and establishment scope, membership epoch/frontier, both membership-key fingerprints and the PAKE transcript hash. Android reads this binding from the live native TCP connection handle; it must be compared with the authenticated session and current membership before any replication request is accepted. This transport binding does not itself grant membership or authorize business mutations.

## Gantt establishment reference gate (2026-12-02)

The Gantt view is mounted only after local core-data hydration and workspace resolution satisfy the initial-load contract above, and the active establishment profile is valid:

- The profile ID is non-empty and is not the draft sentinel `establishment-draft`.
- The profile name is non-empty after trimming.
- An explicit establishment selection must match the profile ID; the `all` selector does not override the profile identity.
- In an authenticated online workspace, the profile ID must resolve to a named establishment row returned by the active workspace's verified Supabase establishment query. A profile label or cached ID alone is not proof of a remote establishment.
- Offline, unconfigured and local-only operation retain the offline-first exception to remote synchronization. They still require a non-draft profile ID and non-empty profile name; this is a local profile prerequisite, not proof of a remotely registered establishment.

The Gantt viewport's virtualized visible-day window is recalculated when its actual scroll container changes size. A `ResizeObserver` detects container changes caused by viewport resizing or parent/sidebar layout; `window.resize` is retained as a fallback for embedded runtimes without ResizeObserver. This change does not claim physical-device acceptance on every platform.

Current implementation alignment: the React Gantt applies the establishment-reference gate and observes its scroll container; regression tests cover the valid/invalid profile cases and resize-observer wiring. TypeScript typecheck, regression tests and production build passed in the first CI attempt. Windows Rust formatting and the data-contract change-set check failed and are being corrected; platform acceptance remains unverified until a clean CI run and device testing.
