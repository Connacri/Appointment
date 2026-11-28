# Appointment — Project Status & Handoff

> **Canonical continuity record for every human, LLM, IDE agent and coding session.**
> Read this file at the start of every Appointment session, then verify it against the current `main` branch before acting.
> Last reviewed: 2026-11-28. Repository: `Connacri/Appointment`. Default branch: `main`.

## 1. Current verified repository snapshot

- Code/release baseline before the continuity-register changes: `5a6f0456089ddbfc946899915fdc2007d2cd95f3` — `chore(release): v1.2.30` (2026-11-27 21:35 UTC).
- Latest `main` HEAD verified during this audit: `210e22c2a5a44d39fb9699d50aaab7ef9b57e8ff` — `docs(handoff): add final session continuity entry` (2026-11-28 20:38 UTC). The documentation correction in this commit is based on that exact snapshot.
- Immediately preceding work includes native P2P booking-conflict detection, deterministic cross-runtime conflict ordering, native booking-date parsing parity, and Rust formatting.
- Latest observed release marker: `v1.2.30`.
- GitHub open issues: none returned by the repository query; issue #31 is closed but its cross-platform recovery acceptance criteria remain incomplete.
- GitHub open pull requests: none returned by the repository query. Historical PRs #27–#29 were closed without merge; do not count them as implementation evidence.
- Latest main quality checks on `210e22c`: TypeScript, regression tests, i18n parity, production build, data-contract change-set validation, P2P mutation-boundary check and required-check summary all passed.
- GitHub Pages deployment run `46187471663` for `210e22c` completed successfully.
- Production release run `46071173225` for code commit `df3cb1340c9f70af9b2db98ebc58a5902a5bbe9a` failed at **Clippy** in the native Windows job; Rust tests and formatting passed, Android packaging/signing passed, Windows build and publication were skipped. This remains a release-pipeline defect to fix before the next release.
- Repository default branch is `main`; work must remain directly on `main`, with no branches or PRs unless the owner explicitly changes this rule.

Useful links:
- Repository: https://github.com/Connacri/Appointment
- Code/release baseline: https://github.com/Connacri/Appointment/commit/5a6f0456089ddbfc946899915fdc2007d2cd95f3
- Latest continuity-register commit: https://github.com/Connacri/Appointment/commit/4efc8496970cf5f0cdb87fbad99f7f66d7c8648e
- Architecture: [ARCHITECTURE.md](ARCHITECTURE.md)
- Data contract / active P2P plan: [DATA_CONTRACT.md](DATA_CONTRACT.md)
- Agent rules: [../AGENTS.md](../AGENTS.md)

## 2. Product and architecture decisions — do not silently change

1. Product: Appointment PMS. Preserve the Appointment product naming.
2. Platforms: Web, Android and Windows native.
3. Web/Android local persistence: IndexedDB. Windows native persistence: SQLite with Rust.
4. Offline-first: each installation must remain locally usable; no silent reset, destructive merge, fake workspace, phantom establishment/building/room, or loss of existing user data.
5. P2P: coordinator-free and decentralized. No permanent or elected coordinator; no peer is globally authoritative. Replicate immutable events, never database files.
6. Supabase: independent remote replica/backup and cross-device recovery path; it must not become a LAN coordinator. LAN P2P must not depend on Supabase being online.
7. Consistency: preserve causal history, idempotency, tombstones and explicit conflicts. No generic last-write-wins for bookings, inventory or financial records.
8. A device-local success is not global confirmation. During a partition, room exclusivity, shared non-negative stock and globally sequential financial numbering cannot be guaranteed without quorum/coordinator/escrow rights. Mark affected operations provisional and reconcile explicitly.
9. Preserve the existing SQLite and IndexedDB engines. FyroDB/ObjectBox replacement is out of scope unless the owner explicitly reopens that decision.
10. Data changes require full alignment across domain rules, TypeScript/Rust models, IndexedDB/SQLite migrations, Supabase SQL/types/RLS, repositories, import/export, sync and regression tests. Read [DATA_CONTRACT.md](DATA_CONTRACT.md) in full before touching data.

## 3. Workstreams and status

Status vocabulary:
- **DONE (verified in repository history/docs):** implementation or change is evidenced. This does not mean the entire wider feature is production-ready.
- **PARTIAL:** a meaningful slice exists; remaining scope is listed.
- **OPEN:** not implemented or not verified.
- **BLOCKED / GATED:** must not be enabled or represented as operational until release criteria pass.

### A. Core platform, packaging and delivery

| Work item | Status | Evidence / remaining work |
|---|---|---|
| React/Vite PMS with lazy-loaded views | DONE | See [ARCHITECTURE.md](ARCHITECTURE.md); preserve lazy loading and avoid eager-loading heavy screens. |
| Android Capacitor packaging | DONE / maintain | Existing release workflow; verify actual workflow before each release. |
| Windows native Rust/SQLite application and installer | PARTIAL | Native app and installer exist. Windows installer temp fallback and x64/Windows 11 ARM64 compatibility were merged in PR #30. Windows x86 is not supported; binaries are unsigned per PR description. |
| HackTube/video hub and Android bubble removal | DONE | PR #32 merged 2026-11-27. Legacy feature removed; PMS business data explicitly preserved. |
| GitHub Pages / release / quality pipeline | PARTIAL | Quality checks and Pages deployment passed on `210e22c`. The Clippy lint from release run `46071173225` was fixed on `main` by removing an unnecessary `mut` in `windows-native/src/p2p.rs`; the new commit's Windows release workflow must still pass end-to-end before this pipeline is DONE. |

### B. Data integrity, persistence and business commands

| Work item | Status | Evidence / remaining work |
|---|---|---|
| IndexedDB migration safety guards | DONE for documented regression | Existing tests guard object-store/index creation order and atomic abort. Continue testing migrations against real prior schemas; never reset data. |
| Workspace membership resolution and Gantt initial-load gating | DONE for documented flow | Authenticated membership query; ambiguous shared workspace selection stays unresolved; Gantt waits for local hydration and the correct workspace's initial sync, with explicit offline exception. |
| Canonical establishment ID normalization | DONE for documented rule | Regression test prevents duplicate `est-` prefix; pre-existing duplicates still require separately approved cleanup. |
| Task completion + stock consumption local atomicity | DONE for documented command | One IndexedDB transaction; repeated lines aggregate; insufficient stock/missing item aborts; duplicate completion blocked. Cloud-wide task/stock atomicity is not implied. |
| Awaited task CRUD persistence | DONE for documented commands | Create/status/subtask/delete/quick assignment/checkout turnover tasks await durable persistence. |
| Staff onboarding and lifecycle persistence | DONE for documented commands | Initial staff + tasks atomic; assignment/promotion/transfer/deletion await persistence. Dependent task reassignment remains separate. |
| Supplier and purchase-order CRUD persistence | DONE for documented commands | Local persistence awaited; dispatch status follows successful save. |
| Purchase-order receipt | DONE for documented local + cloud transaction | Local receipt command atomic; Supabase RPC commits PO + movements + stock in one PostgreSQL transaction with idempotent retry. This is not global P2P stock consensus. |
| Full PMS repository / CRUD parity | PARTIAL | Invoices, dynamic rates, Channel Manager and Spa are known gaps or non-durable/in-memory paths. Maintain the entity-by-entity CRUD matrix. |
| Booking history retention/archive | PARTIAL | Local IndexedDB archive and lazy historical reads exist; Supabase retains full history. P2P archive-aware inbound projection and Windows SQLite parity/integrity restore tests remain open. |
| Cross-platform data recovery / portable export-import | OPEN / CRITICAL | Issue #31 describes the requirement, but it was closed while its acceptance scope is not fully implemented. Do not treat closure as completion. Need versioned, checksummed, resumable, idempotent, non-destructive transfer across IndexedDB and SQLite, preserving IDs, tenant scope, relations, tombstones and audit history. |

### C. P2P replication

| Work item | Status | Evidence / remaining work |
|---|---|---|
| Transport-neutral event schema, node identity, vector clocks, event log and causal frontiers | PARTIAL / foundation exists | See [ARCHITECTURE.md](ARCHITECTURE.md). Verify current implementation before extending. |
| Atomic local mutation + event/outbox persistence | PARTIAL | Implemented for documented IndexedDB and native canonical APIs; not every business mutation path is wired. |
| Windows and Android LAN presence discovery | DONE as discovery only | UDP multicast presence exists. Discovery is not pairing, authentication, transport or synchronization. |
| Cross-booking overlap detector | DONE as pure detector on Web/IndexedDB and Rust/native | Latest commits include native detector, fixtures, deterministic conflict ordering/ID and date parsing parity. This is detection logic, not durable native conflict lifecycle. |
| IndexedDB booking-conflict persistence and resolution events | PARTIAL | Documented inbound IndexedDB transaction persists conflict snapshots and resolution events. User-facing resolution UI and full lifecycle verification remain open. |
| SQLite durable booking-conflict registry and native resolution parity | OPEN | Audit of `windows-native/src/database.rs`: `p2p_record_frontiers` persists causal conflicts for the same `(workspace, entity, entity_id)`, but the cross-booking overlap detector is not called by `apply_received_p2p_batch`; no SQLite booking-conflict snapshot table/migration or native resolution path was found. The pure Rust detector in `windows-native/src/p2p.rs` is not durable conflict lifecycle. |
| Authenticated pairing, workspace authorization, origin signatures, revocation/key rotation | OPEN / GATED | Required before accepting business events from peers. |
| Live Windows ↔ Android secure event transport | OPEN / GATED | Bounded framing, authenticated encrypted channel, paginated exchange, durable ACK after commit, retries, reconnect and backpressure remain required. |
| Anti-entropy, missing-range repair, checkpoints and safe compaction | OPEN / GATED | Tombstone/event compaction must remain disabled until trusted peer membership and checkpoint safety exist. |
| Browser Web P2P participation | OPEN | Browser cannot open arbitrary UDP/TCP sockets. Need a browser-compatible WebRTC/WebSocket route or local companion; companion must not be a server/coordinator. |
| Multi-device convergence and crash/restart/partition tests | OPEN / GATED | Real Windows/Android LAN tests, duplicate/reordered delivery, packet loss, process kill, reboot, disk full, restore and workspace isolation required. |
| Production P2P enablement | BLOCKED / GATED | Do not display P2P as operational or enable business replication until every release gate in DATA_CONTRACT.md passes. |

### D. Supabase and security

| Work item | Status | Evidence / remaining work |
|---|---|---|
| Supabase Outbox/repositories for selected entities | PARTIAL | Tasks, stock, suppliers, purchase orders, staff and establishment profile documented. Invoices and dynamic rates remain excluded pending safe contracts. |
| Purchase-order receipt RPC | DONE for documented flow | Atomic PostgreSQL receipt and idempotent retry; see DATA_CONTRACT.md. |
| Public table privilege hardening | DONE for recorded audit | 2026-11-27 migration removed broad grants from anon/authenticated and preserved expected authenticated SELECT; live SQL verification documented for 21 tables. |
| Complete cloud CRUD, deletion and cross-platform recovery | OPEN / PARTIAL | Verify each entity and operation. Supabase is a replica/recovery path, not the P2P coordinator. |

### E. CardLock / proUSB hardware

| Work item | Status | Evidence / remaining work |
|---|---|---|
| CardLock MDB import and hotel hierarchy | PARTIAL / verify current code | Preserve the actual hierarchy Hotel → Establishment/building → Floor → Resource/room. Import all source tables and source values; never fabricate buildings, floors or rooms. |
| USB encoder on Windows browsers and Android | OPEN / PARTIAL | Historical request requires Windows Chrome/Edge/Firefox and Android via native helper. Verify current implementation and device tests; browser WebHID/WebUSB support is not uniform. |
| Card/lock audit and security | PARTIAL | Do not replicate credentials or hardware secrets. Keep device audit local unless a separate shared revocation contract is approved. |

## 4. Immediate priority queue

Work in dependency order. Do not jump to a new feature while a higher-priority integrity gate is unresolved.

1. **P0 — Verify native Windows release pipeline after Clippy fix.** The exact lint was `unused_mut` at `windows-native/src/p2p.rs:650` (`let mut malformed`); the binding is never mutated. The fix removes `mut`. Verify the new run through Windows artifact packaging; only then close this release blocker.
2. **P0 — Native conflict durability.** The audit is complete: Rust has a pure cross-booking detector and generic per-record causal frontiers, but no durable business-level booking-conflict registry or native resolution path. Implement a SQLite migration/table, invoke detection inside the same inbound transaction after relevant booking events are appended, persist deterministic snapshots/supersession, and add native resolution parity only after matching the IndexedDB contract. Test rollback, restart persistence, deterministic replay and idempotency.
3. **P0 — Keep current main/CI revalidated.** `210e22c` passed required quality checks and Pages deployment; re-fetch HEAD and Actions before the next code change.
3. **P0 — Cross-platform recovery/export-import.** Treat issue #31's acceptance criteria as still open until each is demonstrated. Never clear or overwrite source data before identity, checksum, pending mutations and restore validation succeed.
4. **P1 — Close mutation/repository gaps.** Maintain a CRUD matrix; prioritize invoices, dynamic rates, Channel Manager and Spa persistence, then ensure every command is awaited and transactionally evented.
5. **P1 — Secure P2P transport.** Pairing/trust, authorization, origin authenticity, bounded event transport, durable ACK/retry and revocation.
6. **P1 — Anti-entropy and Web participation.** Missing-range repair, checkpoints, crash recovery, browser transport/companion without coordinator role.
7. **P1 — End-to-end production verification.** Real multi-device tests, partition/reconnect, duplicate/reordered events, restart/restore, workspace isolation and critical business invariants.
8. **P2 — CardLock/USB parity and remaining UX.** Continue only after checking current implementation and preserve existing hardware/data contracts.

## 5. Mandatory session protocol for every AI / LLM

At the start of every new conversation or agent session:

1. Identify repository as `Connacri/Appointment`; do not mix with the owner's other projects.
2. Read this file, `AGENTS.md`, `docs/ARCHITECTURE.md` and (for any data/sync work) all of `docs/DATA_CONTRACT.md`.
3. Fetch current `main` HEAD and compare it with the recorded SHA. The recorded snapshot is historical, never an assumption about today's HEAD.
4. Inspect recent commits, changed files, relevant tests, open/closed issues, PRs and actual Actions results. A closed issue/PR or release tag alone does not prove all acceptance criteria passed.
5. Reconcile every workstream status: DONE only with implementation evidence and relevant passing tests/CI; PARTIAL when any sub-scope remains; OPEN when not implemented; BLOCKED when a release gate is unmet.
6. Before coding, state the exact workstream, current evidence, acceptance criteria, scope and risks. Do not redo completed work without a regression or missing proof.
7. Work directly on `main`; no branches or PRs unless the owner explicitly authorizes an exception. Never force-push or rewrite history.
8. After each coherent change, run relevant tests and inspect actual results; update this file in the same change with status, evidence (commit/test/CI links), remaining scope and next action.
9. Keep a short handoff entry with date, commit SHA, changed files, checks/results, CI status and exact next step. Never write “done” without proof.
10. If evidence is unavailable, mark status **UNVERIFIED**; do not guess and do not silently promote it to DONE.

## 6. Handoff log

### 2026-11-28 — continuity baseline reconstructed
- Revalidated repository metadata: default branch `main`; code/release baseline `5a6f0456089ddbfc946899915fdc2007d2cd95f3` (`v1.2.30`).
- Continuity files were added on `main`; latest audited head before this documentation correction: `210e22c2a5a44d39fb9699d50aaab7ef9b57e8ff`.
- Recent code includes native booking-conflict detector logic, deterministic cross-runtime conflict ordering/ID, native booking-date parsing parity and Rust formatting.
- PR #32 (HackTube/bubble removal) and PR #30 (Windows installer fallback/ARM64 compatibility) are merged. PRs #27–#29 were closed without merge and are not evidence of merged work.
- Issue #31 is closed, but its cross-platform recovery scope remains incomplete according to its acceptance criteria and the architecture/data-contract docs.
- On `210e22c`, TypeScript, regression tests, i18n parity, production build, data-contract validation, P2P mutation-boundary and required-check summary passed. Pages deployment run `46187471663` succeeded.
- Production release run `46071173225` failed at native Windows Clippy because `malformed` at `windows-native/src/p2p.rs:650` was unnecessarily declared `mut`. The correction is included in the current follow-up commit; rerun evidence is pending. Rust tests/formatting and Android packaging passed in the original run; Windows build and release publication were skipped.
- Native conflict audit: `p2p_record_frontiers` stores per-record causal frontiers only. `apply_received_p2p_batch` does not invoke `detect_p2p_booking_conflicts`; no SQLite business-conflict registry/migration or native resolution path was found. The pure detector is not durable lifecycle support.
- Next actions: verify the Clippy fix in the Windows release workflow; implement durable SQLite booking-conflict lifecycle and native resolution parity; keep cross-platform recovery issue #31 open in the engineering register until acceptance is demonstrated.

---

**Rule:** This file is a living engineering register, not a marketing roadmap. Update it from repository evidence at every session boundary and after every completed or materially changed workstream.
