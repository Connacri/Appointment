# Appointment — Project Status & Handoff

> **Canonical continuity record for every human, LLM, IDE agent and coding session.**
> Read this file at the start of every Appointment session, then verify it against the current `main` branch before acting.
> Last reviewed: 2026-12-04. Repository: `Connacri/Appointment`. Default branch: `main`.
>
> **Current status register:** [docs/STATUS_2026-12-04.md](STATUS_2026-12-04.md). This is the authoritative current snapshot for HEAD `b8029a8660ada5f061f3b137f91f19cd3489c83d`. Sections below preserve earlier audit notes and must be read as historical unless reconfirmed against current source.

## 1. Current verified repository snapshot

**Current audited `main`: `79fead8d357ef983322439ffd746e3b3f834485d` (2026-12-03); latest published release: `v1.3.6` (2026-12-02).** PR #53's atomic Windows SQLite trusted-Genesis bootstrap is merged. PR #51's `snow 0.10.2` dependency hardening, PR #50's installer resilience work and PR #54's writable-temp recovery for the Windows uninstall smoke test are also merged. The current-main commit adds an explicit non-truncating SQLite filesystem preflight. CI has not yet been triggered/verified for `79fead8`; do not infer a green result from earlier runs.

This snapshot is intentionally separated from the historical engineering notes below. Historical entries retain their original dates and must not override this current-main register.

### Current platform and persistence baseline

- Web/PWA: React 19 + Vite; IndexedDB remains the local persistence engine.
- Shipping Android: Capacitor 8 / WebView; IndexedDB remains the current PMS and P2P membership store. React Native + Hermes now has an isolated bootstrap in apps/android-native/; its first GitHub Actions build/emulator smoke test is pending. Capacitor remains the production runtime.
- Windows native: Rust + SQLite; Windows CNG provides non-exportable P-256 membership signing identities.
- Android: native Capacitor plugins expose PAKE/JNI, Keystore signing and native socket operations. The React Native bootstrap is not yet wired to these adapters or PMS data.
- Supabase remains an independent cloud replica/recovery path, never a LAN coordinator.
- No ObjectBox or FyroDB replacement is authorized. Existing user data, package identity `com.planning.oran` and production signing identity must be preserved during any Android migration.


### React Native bootstrap — 2026-12-02

- Commit: [9d04a25](https://github.com/Connacri/Appointment/commit/9d04a25f35cee809832fbb6580fb04192a9ae887). Added isolated apps/android-native/ using React Native 0.88.1, React 19.3.0, react-native-safe-area-context 5.11.1, Hermes and the New Architecture. The root Web/PWA dependencies and existing android/ Capacitor project were not changed.
- Pinned native toolchain follows the 0.88.1 community template: Node 22.13+, JDK 21 in CI, Gradle 9.4.1, compile SDK 36 / Build Tools 36.0.0, target SDK 36, min SDK 24, NDK 27.1.12297006 and Kotlin 2.2.0. The existing Capacitor build remains on its own AGP 8.13 / Gradle 8.14.3 toolchain.
- Metro watches the shared root src/ tree and searches the RN app's node_modules before the root dependencies, avoiding a second React runtime. No PMS feature modules are imported yet.
- The bootstrap screen exposes a deterministic accessibility marker and Hermes runtime status. The debug variant uses com.planning.oran.rnbootstrap so it can be smoke-tested without replacing an installed production Capacitor package; the release application ID is configured as com.planning.oran. No production signing configuration or keystore was added.
- CI iterations: the first run rejected unavailable API 37, so the RN target was corrected to API 36; Node was raised to the RN 0.88 minimum 22.13 and the Jest-only type dependency was removed, after which TypeScript passed. The first Gradle compile generated the Metro bundle but failed in safe-area-context 5.5.2 (`UIImplementation` API); the dependency is now pinned to 5.11.1. Replacement run [46872122681](https://github.com/Connacri/Appointment/actions/runs/46872122681) is pending/in progress. No APK/emulator pass or physical-device validation is claimed.
- Restored the canonical UI/UX skill path from the complete existing .claude/skills/ source in commit [b8462d9](https://github.com/Connacri/Appointment/commit/b8462d943c04fb3ed284576cb9bddf88e25dd3d6); the missing-path blocker is resolved.
- This is a startup/CI slice only. No IndexedDB export/import, native SQLite PMS repository, PAKE/membership bridge, LAN adapter, USB Host, camera, PMS screen parity or production cutover is implemented. Keep the legacy Capacitor path intact.


### Native SQLite mapping audit — 2026-12-02

- Added [docs/ANDROID_SQLITE_MAPPING.md](ANDROID_SQLITE_MAPPING.md) for the first evidence-based mapping of all 27 IndexedDB v18 stores against the existing Windows Rust SQLite implementation.
- Existing Windows storage is PmsDatabase schema v12 using rusqlite 0.32 with bundled SQLite. Its executable crate is Windows-only, but database/domain/P2P modules are platform-neutral candidates for extraction into a shared Rust storage core and Android JNI adapter. This is the preferred direction; no extraction or Android JNI database code has been implemented yet.
- Confirmed gaps include archive records/manifests, local-only business entities and P2P metadata; narrower booking indexes; non-unique invoice document-number index; membership conflict enum mismatch; and different equivocation key representation. The mapping doc marks generic entity-record mappings as candidates, not proven parity.
- No SQLite database is opened by the RN bootstrap. No PMS data is migrated or switched to native storage. #35 remains the lossless IndexedDB export/import gate; #36 remains open.

### Current P2P implementation — verified source state

| Component | Current state | Boundary / remaining work |
|---|---|---|
| LAN discovery | Implemented on Windows and Android | Presence only; discovery never grants trust |
| SPAKE2+ / P-256 PAKE | Rust core and Windows/Android native bridges implemented | PAKE context binds device IDs, workspace, establishment and membership frontier; it does not yet bind the target P-256 key or prove its possession |
| Invitation controls | Ten-digit, five-minute, single-use invite; five-attempt budget | UI orchestration and restart-safe policy integration remain |
| Windows TCP/Noise | Native PAKE TCP + separate Noise TCP endpoint orchestration exists | Loopback CI is not physical LAN interoperability; Win32 approval flow is incomplete |
| Android Noise TCP | Native JNI socket bind/connect/accept/send/receive operations exist | Not yet wired into a complete Android inviter/joiner and membership workflow |
| Transport hardening | Source-IP attempt limiter, bounded Windows accept filtering, Android PAKE listener/connection caps | Same-source DoS and physical network fault behaviour still require validation |
| Signed membership core | Rust canonical event codec, trusted Genesis evaluator, historical DAG evaluator and no_std/WASM ABI implemented | Independent cryptographic review and platform conformance evidence remain |
| Platform signing | Windows CNG and Android Keystore P-256 signing providers implemented | WebCrypto policy and physical-device instrumentation remain |
| IndexedDB membership | v18 stores, evaluator-backed repository, atomic inbound pages and local accepted-only append implemented | Browser/WebView crash/fault and cross-adapter parity evidence remain |
| Trusted Genesis | Atomic anchor + signed Genesis provisioning command implemented for IndexedDB | Atomic `PmsDatabase::provision_trusted_membership_genesis` is merged on `main` via PR #53; verify rollback/duplicate/scope/owner-key tests and rerun Windows CI on current `main` |
| Replication session | Android `runP2pNoiseReplicationSession`, Windows `P2pNoiseReplicationConnection`, shared APPNSV02 sequential RPC, membership-fenced page transactions, durable page/repair ACK operations and in-memory two-peer convergence test implemented | Windows GUI accept worker and Android pairing UX are not wired; secure pairwise credentials, reconnect/teardown and physical acceptance remain |
| Anti-entropy | Contiguous-prefix planner, bounded range reads, `get_range` / `apply_repair` / exact `ack_repair` RPC and in-memory bidirectional repair test implemented | Physical repair across real devices, crash/restart, reconnect and fault injection remain |
| Business replication | Event schema, event log, conflict and inbound projection foundations exist | End-to-end Windows↔Android business convergence is not verified |
| Production topology | `SINGLE_DEVICE` | `MULTI_DEVICE` must remain fail-closed |

Relevant source evidence:
- Windows PAKE → Noise TCP candidate and automated checks: [Quality Checks 46676834321](https://github.com/Connacri/Appointment/actions/runs/46676834321), [Windows Native 46676833687](https://github.com/Connacri/Appointment/actions/runs/46676833687).
- Cross-platform RPC/session simulation: [Quality Checks 46643360200](https://github.com/Connacri/Appointment/actions/runs/46643360200), [Windows Native 46643360219](https://github.com/Connacri/Appointment/actions/runs/46643360219).
- Windows/Android PAKE TCP and endpoint candidate: [Quality Checks 46669045310](https://github.com/Connacri/Appointment/actions/runs/46669045310), [Windows Native 46669045319](https://github.com/Connacri/Appointment/actions/runs/46669045319).
- These are automated/loopback build and test results, not physical device acceptance.
- [P2P physical acceptance matrix](P2P_PHYSICAL_ACCEPTANCE.md) remains NOT RUN for HW-01..HW-04 and the associated pairing, transport, fault, business and recovery scenarios.

### Immediate execution queue

1. **P0 — signed admission workflow (#57):** connect discovery selection → invitation → PAKE mutual confirmation → target-key proof of possession → explicit inviter approval → signed `admit_device` event → durable commit on inviter and joiner. Bind exact PAKE transcript, target key, workspace, establishment, role, capabilities and membership frontier.
2. **P0 — application wiring:** repository code-search on 2026-12-03 found no application call sites for `createBoundPakeInvite` or `buildAndAppendLocalMembershipEvent`; their current references are implementation and tests only. Wire the primitives into actual Windows and Android inviter/joiner screens. The native Windows PAKE server alone is not a complete admission flow.
3. **P0 — platform-neutral admission contract:** use a versioned, domain-separated challenge signature from the joining device's non-exportable P-256 key. A PAKE success must never activate membership by itself.
3. **P0 — application integration:** wire the Windows Win32 and Android Capacitor flows to the native transport and membership repositories, with inviter approval and two-sided durable admission before Noise/business replication.
4. **P1 — production session lifecycle:** wire the existing Noise/RPC adapters into Windows GUI accept and Android pairing UX; add secure pairwise credential persistence or a deliberately documented fresh-PAKE reconnect policy, lifecycle cancellation, reconnect and physical fault tests. Keep independent peer cursors and cloud cursors.
5. **P1 — business convergence:** complete atomic mutation/event boundaries and domain validation for bookings, stock, invoices/payments and the remaining PMS entities.
6. **P1 — interoperability and recovery:** shared vectors, browser/WebView harness, native crash/restart/fault tests, physical Windows↔Windows, Windows↔Android and Android↔Android.
7. **P1 — Android migration:** #37 has an isolated RN/Hermes bootstrap; TypeScript passes. The first native compile found a safe-area dependency mismatch, now pinned to 5.11.1; replacement CI run 46872122681 is pending. #36 now has a first 27-store SQLite mapping audit; next is shared Rust storage-core extraction and Android JNI. #35 remains the lossless IndexedDB export/import gate; no data access or production cutover before #35/#36 pass.
8. **P2 — independent security review and release evidence:** no unresolved critical/high finding; no production multi-device activation before all physical acceptance gates pass.

### Product and architecture decisions

- Product name: Appointment PMS.
- Offline-first; local persistence remains authoritative for local operations.
- Coordinator-free P2P; no permanent/elected coordinator and no whole-database-file replication.
- Supabase is independent from LAN P2P.
- Preserve IndexedDB and SQLite. No ObjectBox/FyroDB.
- No generic last-write-wins for bookings, inventory or financial records.
- During partitions, operations requiring global exclusivity or shared quantity guarantees remain provisional or are withheld unless explicit escrow/quorum rights exist.
- Success UI follows durable local commit. A local commit is not global confirmation.
- Keep production topology `SINGLE_DEVICE` until the complete security, protocol, business and physical-device gates pass.

### 1.3 P2P membership implementation update — 2026-11-30

- Implemented the browser/Android-WebView IndexedDB repository in `src/services/p2p/membershipIndexedDbRepository.ts`, using the shared Rust/WASM evaluator and the v18 establishment-scoped stores.
- Trusted Genesis provisioning is an explicit local/recovery operation. It validates the anchor through Rust, refuses adoption of unanchored events/equivocation evidence, and refuses silent anchor replacement.
- Local signed append verifies the canonical envelope, local actor identity, next actor sequence and previous-event link. It now commits only when Rust returns `accepted`; `pending`, `disputed`, `rejected` or missing status rolls back. Exact retries are idempotent only when the stored event is already accepted; retries of non-accepted stored events are rejected. Same-ID/different-envelope equivocation evidence is preserved.
- Inbound pages are bounded to 500 events / 4 MiB. Event log, evaluator projections, equivocation evidence and peer cursor are committed in one strict-durability transaction. Rejected/pending/disputed remote events remain auditable; equivocation clears the active registry fail-closed.
- WASM inspection and historical evaluation execute outside IndexedDB transactions. Commit uses optimistic revision and cursor checks. A new guard also re-reads and compares the trusted anchor in the write transaction, preventing a stale evaluation from committing against a changed trust root.
- Tests in `tests/membershipIndexedDbRepository.test.ts` cover local append/replay/rebuild, inbound cursor atomicity, equivocation, malformed pages, rejected/pending/disputed local outcomes, rejected idempotent replay, empty-page cursor behavior, trusted-anchor mutation races, local actor-sequence/previous-event enforcement, refusal to adopt orphan events and close/reopen durability. `tests/membershipWasmCodec.test.ts` and `tests/membershipEventBuilder.test.ts` cover the new builder wire format and signer orchestration; Rust tests cover Genesis prepare/sign/finalize/verification and invalid signatures. On head `14dd0b6a759d554059790272b0554706feec5fff`, Quality Checks `46394274302`, Android Native `46394274293` and Windows Native `46394274288` all passed.
- Windows CNG and Android Keystore signing-key primitives, the Rust event builder and Android signer orchestration now exist. Windows WebView2 signer integration, WebCrypto key storage, trusted Genesis application bootstrap and PAKE admission wiring remain open. This closes the repository-method, local-append safety and first event-construction slices, not issue #33 as a whole. Browser runtime/fault testing, Windows/Android repository parity, shared signature vectors, authenticated transport, durable ACK/retry/anti-entropy and business-event convergence remain release gates. Keep `SINGLE_DEVICE`.

### 1.1 Current next work queue

1. **P0 — Android legacy data migration proof:** [#35](https://github.com/Connacri/Appointment/issues/35). Verify the actual WebView origin on physical devices; prove a bounded, consistent export of all 20 IndexedDB stores; design the skipped-preparatory-release fallback; validate idempotent import, checksums, rollback and restore.
2. **P0 — Native persistence contract:** [#36](https://github.com/Connacri/Appointment/issues/36). Select a maintained SQLite integration, map all 20 stores/indexes/transactions and align the implementation with [DATA_CONTRACT.md](DATA_CONTRACT.md). No production migration until #35 and #36 pass.
3. **P1 — Isolated React Native target:** [#37](https://github.com/Connacri/Appointment/issues/37). Create `apps/android-native/`, pin toolchain and add a debug CI build while retaining the Capacitor release path. May progress in parallel, but no production data writes or cutover.
4. **P1 — Native platform modules:** [#38](https://github.com/Connacri/Appointment/issues/38). React Native bridges for PAKE, LAN discovery, Android Keystore and membership JNI; USB Host only after encoder descriptor/protocol verification; native camera, files, print/share and lifecycle ports.
5. **P2 — PMS UI parity:** [#39](https://github.com/Connacri/Appointment/issues/39). Port screens incrementally after the canonical UI skill is restored and domain/storage ports are stable. Preserve lazy route loading, virtualized lists, FR/EN/AR, RTL and durable-before-success semantics.
6. **Independent P2P gate:** keep [#33](https://github.com/Connacri/Appointment/issues/33) open for browser/WebView fault evidence, native repository parity, signer/event-builder integration and physical-device interoperability. Keep [#34](https://github.com/Connacri/Appointment/issues/34) open for real browser/WebView execution of the no_std/WASM evaluator. No production multi-device activation.
7. **CardLock hardware/data validation:** verify actual MDB building/room counts, FloorCard/BuildingCard, Emergency behavior, new-hotel recommissioning and rejection of old cards on physical locks. Do not claim Special Card PIN is enforced by lock firmware.

### 1.2 React Native migration issue map

- [#35 — lossless IndexedDB export and in-place upgrade](https://github.com/Connacri/Appointment/issues/35)
- [#36 — native SQLite persistence contract](https://github.com/Connacri/Appointment/issues/36)
- [#37 — isolated React Native app and CI](https://github.com/Connacri/Appointment/issues/37)
- [#38 — PAKE, LAN, Keystore, USB and camera native modules](https://github.com/Connacri/Appointment/issues/38)
- [#39 — PMS screens and feature/data parity](https://github.com/Connacri/Appointment/issues/39)

## 2. Product and architecture decisions — do not silently change

1. Product: Appointment PMS. Preserve the Appointment product naming.
2. Platforms: Web, Android and Windows native. Android target is React Native; current shipping Android runtime remains Capacitor until cutover gates pass.
3. Web local persistence: IndexedDB. Windows native persistence: SQLite with Rust. Android native persistence: SQLite is the candidate but remains unapproved pending issue #36; current Android remains on WebView IndexedDB.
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
| GitHub Pages / release / quality pipeline | DONE for v1.2.31 | Release workflow `46187882672` completed successfully: quality gates, signed Android APK/AAB, native Windows x64 build/package and GitHub Release publication. Continue revalidating each subsequent release. |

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

| Device-registry policy validation | PARTIAL / local-only | `MULTI_DEVICE` now requires at least two active registered devices; topology transition checks the actor's registered role and rejects unknown devices. This is not signed membership or durable cross-device authorization. Tests added in `tests/deviceTopology.test.ts`. |
| Automatic topology + 10-digit PIN enrollment | PARTIAL — Rust PAKE + signed-event builders / GATED | The Rust SPAKE2+ P-256 core, Rust/WASM event builder, Android Keystore signer orchestration and Windows CNG native event builder now exist. The builders bind canonical event fields, administrator-set digest and recovery proof; admission drafts can carry the PAKE transcript hash. They are not yet connected to discovery, AppContext, UI approval, PAKE inviter/joiner lifecycle or durable admission activation. The five-attempt/expiry guard is not yet wired to the full enrollment workflow. |
| Work item | Status | Evidence / remaining work |
|---|---|---|
| Transport-neutral event schema, node identity, vector clocks, event log and causal frontiers | PARTIAL / foundation exists | See [ARCHITECTURE.md](ARCHITECTURE.md). Verify current implementation before extending. |
| Atomic local mutation + event/outbox persistence | PARTIAL | Implemented for documented IndexedDB and native canonical APIs; not every business mutation path is wired. |
| Windows and Android LAN presence discovery | DONE as discovery only | UDP multicast presence exists. Discovery is not pairing, authentication, transport or synchronization. |
| Cross-booking overlap detector | DONE as pure detector on Web/IndexedDB and Rust/native | Latest commits include native detector, fixtures, deterministic conflict ordering/ID and date parsing parity. This is detection logic, not durable native conflict lifecycle. |
| IndexedDB booking-conflict persistence and resolution events | PARTIAL | Documented inbound IndexedDB transaction persists conflict snapshots and resolution events. User-facing resolution UI and full lifecycle verification remain open. |
| SQLite durable booking-conflict lifecycle | IMPLEMENTED / QUALITY-CI VERIFIED | Native schema v10 registry, transactional local `keep_booking`/`reject_both`, immutable decision events, cancellation projections, Outbox, inbound prerequisite validation, split-page handling, pending-until-decision behavior, replay and restart are present in `windows-native/src/database.rs`. Quality Checks run `46242949400` passed the Windows native Rust format/tests/Clippy job and regression suite. Physical Windows↔Android convergence and user-facing conflict-resolution UI remain OPEN. |
| Authenticated pairing and signed membership | RUST EVALUATOR + WINDOWS SQLITE + INDEXEDDB REPOSITORIES PARTIAL / APP FLOW OPEN / GATED | External TrustedGenesisAnchor, canonical signed-envelope verification, bounded structural DAG analysis and pure Rust historical evaluator are implemented. Windows SQLite stores the trusted anchor, immutable events, equivocation evidence, derived registry/conflicts/frontier and peer cursors. PR #40 adds the v18 IndexedDB membership repository with the same event/equivocation/projection/cursor model and optimistic revalidation before atomic commit. Local append requires Rust status `accepted`; pending/disputed/rejected events and idempotent replay of unaccepted events fail closed. Windows CNG native event construction and Android Keystore TypeScript signer orchestration now exist, but neither is wired into the complete PAKE invite/join workflow or establishment bootstrap. Authenticated Noise transport, durable ACK/retry/anti-entropy and business-event replication remain open. Keep SINGLE_DEVICE. See [P2P_MEMBERSHIP_LEDGER.md](P2P_MEMBERSHIP_LEDGER.md). |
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
| CardLock MDB import and hotel hierarchy | CODE + REGRESSION TESTS / REAL MDB VALIDATION OPEN | Importer and regression suite cover all source buildings and rooms. Validate against the actual hotel MDB, compare per-building room counts, preserve the exact hierarchy and never fabricate missing rooms. See `PROUSB_MDB_RECOVERY.md`. |
| USB encoder on Windows browsers and Android | OPEN / PARTIAL | Historical request requires Windows Chrome/Edge/Firefox and Android via native helper. Verify current implementation and device tests; browser WebHID/WebUSB support is not uniform. |
| Card/lock audit and security | PARTIAL | Do not replicate credentials or hardware secrets. Keep device audit local unless a separate shared revocation contract is approved. |

## 4. Immediate priority queue

Work in dependency order. Do not enable business replication while any integrity or trust gate is unresolved.

1. **P0 — verify atomic Windows Genesis on current main.** `PmsDatabase::provision_trusted_membership_genesis` is merged via PR #53. Verify the current-main Windows Native CI, rollback on malformed/wrong-scope/wrong-owner input, duplicate bootstrap rejection and close/reopen durability. The current main SHA `79fead8d357ef983322439ffd746e3b3f834485d` has no recorded workflow result.
2. **P0 — signed PAKE-bound admission (#57).** Implement a platform-neutral admission state machine. The current PAKE context binds device IDs and establishment scope/frontier, but not the target P-256 public key. The membership event contains the target key and PAKE transcript hash, but the joiner's proof of possession is not currently exchanged or verified. Add a fresh challenge signature bound to both device IDs, workspace, establishment, protocol version, target key fingerprint, role/capabilities and exact transcript hash. The inviter must durably commit the signed `admit_device` event before sending the grant; the joiner must independently verify and durably commit the same event before activation. Code-search also found no app-level callers for `createBoundPakeInvite` or `buildAndAppendLocalMembershipEvent`; UI/native integration is therefore part of this same P0.
3. **P0 — application integration.** Wire explicit peer selection/approval and the shared admission state machine into Windows Win32 and Android native UI. PAKE or Noise success alone must never activate membership or permit business writes.
4. **P1 — production session lifecycle.** Connect the existing APPNSV02 RPC/session adapters to the application lifecycle. Define fresh-PAKE reconnect or secure pairwise credential persistence, then test cancellation, expiry, revocation, teardown, retries, backpressure and restart.
5. **P1 — physical interoperability and recovery.** Execute HW-01..HW-04 and PA-01..PA-10/TR-01..TR-10 on installed Windows/Android release candidates. CI, loopback and simulation are not physical acceptance.
6. **P1 — critical business convergence.** Enforce atomic event/projection/Outbox/cursor boundaries and domain rules for overlapping room/time reservations, payments, stock, supplier receipts and every remaining PMS entity. Partition-sensitive operations remain provisional or withheld without escrow/quorum rights.
7. **P1 — Android migration and recovery.** Finish the isolated React Native target, native SQLite parity and lossless 27-store IndexedDB export/import before any production cutover. Keep Capacitor and existing data intact until restore is proven.
8. **P1 — remaining CRUD and platform parity.** Complete invoices, dynamic rates, Channel Manager, Spa, browser/WebView runtime tests, shared signature vectors and native adapters.
9. **P2 — CardLock/USB and independent security review.** Validate real MDB/card/lock behavior on hardware; complete independent cryptographic review and release evidence before enabling `MULTI_DEVICE`.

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

### 2026-11-28 — release v1.2.31 and native conflict-registry slice
- Revalidated `main` at `551e1c639dde61badd69470c02d211c185d251b5` before native changes.
- Release workflow `46187882672` completed with success. It published signed Android APK/AAB and native Windows x64 distribution/installer artifacts in GitHub Release `v1.2.31`. The prior Clippy blocker is closed.
- Commit `c2ae60ade9c478ec1926aeb65f9406b6044520bc` adds SQLite schema v10 and transactional native booking-conflict detection/persistence/supersession plus a bounded list API.
- Commit `e68e84a4013e0dce3dabebc4614161f77ed37521` adds tests for durable reopen, supersession and full inbound rollback on registry failure.
- Commit `f3f4d94a86de7096ae8cd67ffb66d3a4b3202d5c` fixes supersession metadata to compute causal frontiers independently per booking; a workspace vector-clock successor on one booking must not erase the other booking's frontier.
- Documentation now distinguishes the durable native registry from native resolution, which remains open. CI for the schema-v10 slice is pending at handoff time.
- Next: validate current CI; then implement native resolution parity from the IndexedDB contract. Keep P2P production gated pending pairing, authenticated transport, anti-entropy, UI and multi-device recovery tests.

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


### 2026-11-28 — PIN enrollment implementation audit
- Revalidated `main`; release workflow `46190094324` completed successfully, including regression tests, production build, TypeScript, data contract, P2P mutation boundary, signed Android APK/AAB, native Windows EXE and GitHub Release publication (`v1.2.39`).
- Current discovery is presence-only: Windows Rust multicast + Win32 event loop and Android Capacitor multicast plugin. Both announce an installation UUID and sanitized device name; neither proves workspace membership or device identity.
- `LanDiscoveryStatus.tsx` only displays peers. It does not call AppContext, trigger `MULTI_DEVICE_PENDING`, create PIN invitations or initiate pairing. The current topology contract has no pending runtime state or signed membership event chain.
- No interoperable PAKE implementation or persistent device signing-key enrollment is present in the current Rust/Android dependency stacks. Do not add a custom handshake or display a PIN as if it were a secure admission mechanism.
- Commit `e3033f5c3a3f2593f761b8d0b7816f07a95980cc` records this audit and the required implementation order in `docs/ARCHITECTURE.md`.
- Next: select and verify a vetted PAKE/key-agreement implementation interoperable between Windows and Android; then add persistent device signing keys and signed establishment-scoped membership events before connecting PIN invites to discovery/AppContext. Keep all shared business mutations and P2P replication fail-closed until durable admission is proven.


### 2026-11-28 — first PIN invite primitive
- Added `src/services/p2p/deviceEnrollment.ts`: Web Crypto CSPRNG, unbiased 10-digit PIN generation, 128-bit invite ID, five-minute TTL, five-attempt in-memory guard and single-use completion.
- Added `tests/deviceEnrollment.test.ts` and included it in the explicit `npm test` command. Test coverage includes leading-zero PINs, rejection sampling, expiry boundary, attempt exhaustion, single-use and invalidation.
- This is deliberately not PAKE or authenticated pairing. No PIN verification, identity exchange, durable membership, UI flow or transport is wired. Mutation gates remain unchanged and fail closed for multi-device.
- Release workflow `46191332900` published `v1.2.40`; workflow `46191350451` subsequently completed successfully and published `v1.2.41`. Web deployment `46191362977` and all quality checks passed for the preceding code head.
- The initial OPAQUE-only preference was revised after a broader protocol/dependency review. `opaque-ke 4.0.1` is not adopted: the 2021 NCC Group audit does not cover that release, and the dependency graph must be checked against RUSTSEC-2026-0387. Upstream 5.0.0 is pre-release.
- Implemented as an isolated Rust crate: `pake-core/` uses pakery 0.6.2 P-256 SPAKE2+, per-invite Argon2id (m=64 MiB,t=3,p=4,80-byte output), 128-bit random invite IDs/salts, mutual confirmation, 65-byte point/32-byte confirmation bounds and HKDF-SHA-256 Noise-PSK derivation. It is a prototype only; no independent audit.
- Source-level API review and CI compilation completed for pakery 0.6.2. MSRV is Rust 1.88. The exact `pake-core/Cargo.lock` is committed; it pins `crypto-bigint 0.7.11`. The built-in pakery Argon2id KSF is not used because it fixes the salt for OPAQUE interoperability.
- The PAKE assessment was based on `main` at `c8bd106` (`chore(release): v1.2.41`). The PAKE design and dependency profile are now recorded in `docs/P2P_PAKE_CORE.md`; no protocol code or dependency has been added.
- Current platform blockers: Windows native does not link `pake-core`; Android Gradle has no NDK/Cargo/JNI integration. The dedicated PAKE workflow runs Rust 1.100.1; Windows release MSRV pinning and Android ABI builds remain open. Next: audit and harden the locked core, add Android NDK/JNI, link Windows, then integrate the PIN UI/discovery state machine. Production remains blocked pending signed durable membership, Noise transport, deterministic membership governance and independent cryptographic review. No production P2P writes before signed durable membership, authenticated transport, membership governance and external cryptographic review are proven.

---

**Rule:** This file is a living engineering register, not a marketing roadmap. Update it from repository evidence at every session boundary and after every completed or materially changed workstream.


### 2026-11-28 — PAKE cross-platform build and P2P roadmap repair
- Re-read current `main`, inspected PAKE source, Windows native P2P persistence, IndexedDB device-registry methods, AppContext mutation gating, tests and Actions runs.
- Verified successful Rust PAKE core workflow `46193411814`: formatting, RFC 9383/core tests, Clippy and `cargo audit` passed.
- Verified Windows x64 PAKE test/build workflow `46193615177` and Android NDK cross-build workflow `46193741324` for arm64-v8a, armeabi-v7a and x86_64. These do not prove JNI/FFI or application integration.
- Commit `1c378316ab53ca94d5a541330fd0d238753ffc61` restores `docs/P2P_IMPLEMENTATION_PLAN.md` as a real implementation roadmap; the file had contained a Rust P2P event implementation instead.
- Newly confirmed blockers: local IndexedDB registry is not a signed/replicated membership registry; no native SQLite membership table was found; AppContext forces `coordinationAuthority: 'none'`, causing all MULTI_DEVICE business mutations to be blocked. This must be redesigned per operation/domain, not bypassed with a global writable flag.
- Documentation ownership defect: `docs/DATA_CONTRACT.md` contains the implementation plan/history rather than a clean normative data contract. Preserve its content and perform a deliberate split with reference updates; no destructive cleanup performed.
- Current commit has a Web Deploy queued (`46193973414`); result not yet verified at handoff.
- Next action: define a canonical, signed, establishment-scoped membership event/grant contract and persist it in both IndexedDB and SQLite with epoch/CAS, revocation and recovery tests. Then add a narrow opaque PAKE FFI/JNI boundary. Do not enable MULTI_DEVICE writes or live replication until per-domain offline safety and membership convergence are proven.


### 2026-11-28 — FFI-safe PAKE session ownership refactor observed
- Revalidated the newer `main` commits after the previous status refresh; did not overwrite or race the concurrent PAKE source change.
- Commit `5d930ec35681ac640c817d37814f77f8807aa192` changes inviter/verifier sessions to owned synchronized handles, blocks concurrent attempts, supports cancellation invalidation and asserts `Send + 'static` for native handle storage.
- Its first core CI run `46194013965` failed at formatting. Commit `f712f1f9853153a6f2a4d14896c935337c41ea14` applies formatting. Core rerun `46194075718` and Windows/Android follow-up runs were pending at handoff.
- Important distinction: owned Rust handles are a prerequisite for a safe FFI boundary, but no `extern "C"` API, JNI wrapper or app integration is present yet.
- Next action: wait for and inspect core/Windows/Android CI for the FFI-safe handle refactor. If green, define the narrow opaque C ABI and lifecycle contract; do not expose PAKE secrets or raw internal state. Continue with signed durable membership and SQLite/IndexedDB parity before any P2P data transport.


### 2026-11-28 — PAKE FFI boundary documented
- Commit `893713a675ffdda439fb500e016b2655435cd9cd` records the new owned-session handle model and distinguishes FFI-ready ownership from a real exported ABI.
- The documentation explicitly requires null/length validation, panic containment, allocation/free ownership, stale/double-free protection and race-safe cancellation before exposing a C/JNI boundary.
- PAKE core/Windows/Android verification runs for the refactor remain in progress; inspect final conclusions before accepting the refactor.


### 2026-11-28 — registry policy hardening, PAKE context codec and contract split
- Fixed the administrator transition builder so it derives authorization from the registered actor device, not a caller-supplied `actorRole`; unknown and non-admin devices are rejected.
- Tightened registry validation: `MULTI_DEVICE` requires at least two active devices. Added regression coverage for duplicate IDs, one-active-device multi mode, operator denial and unknown-device denial.
- Added a bounded canonical version-1 public PAKE context wire codec in Rust. It includes magic/version, invite ID, salt, bounded prover/verifier identities and binding context; PIN and secret material are excluded. Decode rejects unknown version, truncation, oversized identity/context lengths and trailing bytes.
- PAKE Core run `46194379147` passed on formatted commit `244ced`. Windows run `46194331649` passed for the codec commit `a8eb6`; Windows/Android runs on the formatted commit were still pending/in progress. No native host ABI/JNI or actual pairing has been implemented.
- Split the former mixed 696-line `docs/DATA_CONTRACT.md`: normative migration/business invariants remain in DATA_CONTRACT; P2P architecture, topology policy and implementation history were preserved in P2P_IMPLEMENTATION_PLAN. No implementation notes were discarded.
- Added push triggers to `.github/workflows/quality-checks.yml` for main source, test, Rust, native, database, docs and CI changes. This makes quality validation independent from production release. Run `46194492242` was running; data-contract and P2P-boundary checks passed, while typecheck/tests/build were pending.
- Intermediate release run `46194306042` failed because it tested commit `07aec` before the matching test update had landed; production packaging/tagging steps were skipped. The corrected test is on main at `d6035ff`; current quality workflow is the validation source.
- Next exact action: inspect completion of quality run `46194492242` and PAKE Windows/Android runs; then implement native immutable booking-conflict resolution parity. Keep P2P production gated.


### 2026-11-28 — PAKE platform verification and main quality gates green
- Rechecked formatted PAKE codec commit `244ced27a4da0f3857e3a7a50d1d3e3d20f95bbe`: core CI `46194379147`, Windows x64 `46194379125` and Android NDK `46194379133` all completed successfully. Android artifacts cover arm64-v8a, armeabi-v7a and x86_64. These prove the shared Rust crate builds/tests, not JNI or application pairing.
- Updated `docs/P2P_PAKE_CORE.md` in commit `80d2c0b577135cb55f23a59cc886cf192dbc77f2` with the exact bounded version-1 public invite-context wire format and its security boundary.
- Quality Checks run `46194492242` passed all six required jobs on main; follow-up run `46194559309` also passed after the status update.
- Web Deploy `46194559321` for the latest status commit was still running at handoff; do not mark deployed until the run completes.
- Next exact action remains native booking-conflict resolution parity: port IndexedDB's immutable decision-event validation, cancellation frontier prerequisites, idempotent replay and pending-until-prerequisites behavior into Windows SQLite. Preserve one SQLite transaction across the inbound events, conflict snapshot update and peer cursor.


### 2026-11-28 — continuation audit: native conflict decisions, IndexedDB page ordering and Android PAKE bridge

- Revalidated recent commit history through `bdfbeb1d0dcf7e26bbddc3c07bbad814e4778007` (22:34:33Z). The status table above predates this work and must be read together with this correction.
- Native SQLite booking-conflict resolution code is now present. Commit `23b6839883` adds transactional native conflict resolution; `98b0e76cd4` adds the durable local decision command. The method validates the pending conflict and both source booking events/frontiers, writes cancellation projections + Outbox rows + immutable cancellation events + immutable `booking_conflict` decision + conflict terminal snapshot in one SQLite transaction.
- Native inbound application invokes conflict reconstruction and resolution application before advancing the peer cursor. A received decision remains pending until its cancellation events are present in resolved booking frontiers and the decision vector clock includes source and cancellation events. The native code also reconstructs a missing conflict snapshot from immutable source events when a batch contains source bookings, cancellations and decision together. This closes the earlier “native resolution absent” statement at source-code level; do not mark end-to-end P2P complete.
- IndexedDB split-page resolution ordering has received a focused correction series: `e2334b4` reconstructs missing conflict snapshots; `9cb1746` / `2776ce3` account for current-page decisions; `c2daa74`, `94af422`, `2d0547b` keep resolution markers out of business projections and Outbox payloads; `c83f619` indexes booking events for marker inspection; `bdfbeb1` closes the conflict-scan transaction callback. These are source commits, not proof that the complete cross-device matrix has passed.
- Android PAKE has a bounded Rust JNI bridge exposed by Capacitor plugin `PakeCore`; the JavaScript layer includes APPPAKE1 framing and inviter/joiner TCP orchestration. Android native also has PAKE/Noise listener lifecycle helpers that advertise the two bound ports through LAN discovery. These are protocol and transport slices, not a completed pairing UI or physical interoperability result.
- Windows native now links `appointment-pake-core` directly and implements the same bounded PAKE exchange followed by a separate Noise TCP connection. The Windows inviter validates the selected discovery IP, PAKE device/scope binding, transcript-derived Noise binding and authenticated node identity. The joiner validates endpoint pairing and the resulting membership projection. A bounded source-IP limiter is applied in addition to the PAKE invite's five-attempt budget. No Windows C ABI wrapper exists; the current Windows target is a standalone native Win32 executable.
- Windows automated tests include a local two-endpoint PAKE → Noise session test. Quality Checks run 46676834321 and Windows Native run 46676833687 passed on candidate commit `cb7015451ff2f1e469d61cd563915794610bc984`. This is CI evidence only; it does not prove physical Windows↔Android interoperability, UI workflow completion or signed admission.
- The topology interpretation remains security-gated: discovery of an untrusted peer must trigger explicit invitation and approval, not immediately activate `MULTI_DEVICE`. PAKE establishes a shared secret and binds the identities; it does not itself grant membership. Only a durably accepted signed membership admission may enable replication.
- Updated next action: connect the existing Windows CNG event builder and Android key/signing adapter to trusted Genesis bootstrap and durable membership admission; wire the PAKE/Noise session APIs into explicit inviter approval and the actual Windows/Android UI state machine. Revalidate the current membership frontier and revocation immediately before activation. Durable ACK/retry, anti-entropy, physical device tests and independent cryptographic review remain release gates. Production remains `SINGLE_DEVICE`.


### 2026-11-28 — Android PAKE invitation cancellation hardening

- Found a lifecycle defect in `pake-android-jni/src/lib.rs`: removing/cancelling an inviter handle did not invalidate a previously created `NativeHandle::Verifier` that retained the inviter handle ID. The verifier session could otherwise remain callable after invite cancellation.
- Commit `3e9a8377901984359fca379a037fc2cadd77e807` adds `invalidate_invite_locked`, which removes the invite and all linked in-flight verifier handles. It is applied on explicit cancellation, release of an invite handle, successful completion, and attempt exhaustion.
- Commit `8f6c6ca1d6693ef7e47beeda3ab8e0633093151c` adds a regression test that creates a real SPAKE2+ verifier session and asserts invite invalidation removes both handles.
- CI/build result for these commits has not yet been independently confirmed. Do not label the fix verified until the PAKE/Android workflow passes.
- Next action: inspect the actual Actions run; then add a regression proving a released verifier cannot be finished and continue the Windows opaque C ABI + durable signed membership work. Do not expose session keys to Java/JavaScript.


### 2026-11-28 — Windows PAKE integration boundary corrected

- Architecture review confirms `windows-native` is itself a Rust executable (`windows-native/src/main.rs` and Rust Win32 event loop), not a C/C++ host requiring an FFI shim.
- Do **not** add an unnecessary Windows C ABI. The correct boundary is a direct Rust path dependency on `appointment-pake-core`, with a small safe Rust orchestration module and Win32 UI/event-loop integration. Android still requires JNI because its host is Java/Capacitor.
- `windows-native/Cargo.lock` is separate and currently does not include `appointment-pake-core`; any dependency change must regenerate and commit that lockfile, then pass locked Windows tests/build and the same PAKE protocol vectors used by Android.
- This supersedes the earlier suggestion in this register to build a Windows opaque C ABI. The immediate next action is direct Rust crate integration, not C ABI design.


### 2026-11-28 — Windows/Android PAKE integration and first-device bootstrap verified

- **Windows PAKE is now linked directly as Rust.** `windows-native/Cargo.toml` uses the local `appointment-pake-core` path dependency; `windows-native/src/pake_enrollment.rs` implements the bounded enrollment state machine. No Windows C ABI is required because the host and PAKE core are both Rust.
- The Windows enrollment binding canonically binds workspace, establishment and membership epoch. The local service enforces 10-digit PINs, mutual SPAKE2+ confirmation, five-minute invite/session lifetimes, bounded pending invite/joiner/verifier/session-key maps and single-use key handles. The derived Noise PSK stays in the Rust process.
- Windows Native run `46200730752` passed formatting, all 114 native tests, strict Clippy, release executable build, Inno Setup installer build, browser-independence check and distribution upload. Quality Checks run `46200730730` passed every required job, including TypeScript, regression tests, data contract, Rust core audit, Android JNI lint/tests and Windows native tests/Clippy.
- **Android JNI lifecycle is hardened.** The native registry is capped at 128 handles; inviter cancellation/expiry invalidates dependent verifier handles; joiner/session-key handles expire after five minutes; capacity is checked before expensive PAKE derivation; every JNI entry point catches Rust unwinding panics and translates them to Java exceptions. The Java Capacitor bridge caps encoded/decoded inputs before allocation, validates exact PAKE message lengths and rejects malformed/oversized opaque handles.
- Android PAKE cross-build run `46200667358` passed the JNI tests, dependency audit and ABI artifact verification for `arm64-v8a`, `armeabi-v7a` and `x86_64`.
- **First local device bootstrap is now owner-gated and atomic.** AppContext initializes the first `SINGLE_DEVICE` registry only for an authenticated workspace owner (cached personal-workspace identity is accepted offline; a shared workspace requires an online owner check). IndexedDB uses CAS plus a durable initialization sentinel; if a previously initialized registry disappears, automatic re-enrollment is refused. The initial local registry is not a signed/replicated membership authority.
- **Still not production P2P:** discovery remains presence-only; no TypeScript orchestration connects discovery → inviter approval → PAKE → signed membership grant; no signed establishment-scoped membership event chain, secure persistent device signing-key provider, authenticated Noise transport, durable ACK/retry or anti-entropy is active. MULTI_DEVICE business mutations remain fail-closed.
- Workspace identity still depends on the existing authenticated/cached workspace resolution. A fully anonymous first-install workspace with later cloud claiming/migration is not implemented.
- Next: define the signed membership authority/grant/revocation format and recovery model; implement durable membership event storage and platform signing-key providers; then wire the Windows/Android/web enrollment UX and authenticated transport. Only after that run physical Windows↔Android, Android↔Android and partition/restart/replay tests. Independent cryptographic review remains a release gate.


## 2026-11-29 — continuation audit: release lockfile and membership cryptographic boundary

- Current main head at this review: `28899728ccd691da1aec1fd80141b7c76982fe02`.
- Commit `da025237b081c8453554c4c05aaeef03345279c1` updates `windows-native/Cargo.lock` with the P-256 ECDSA dependency graph required by the shared membership verifier. The exact missing entries were recovered from the successful Windows Native workflow's `cargo metadata` lockfile diff. This corrects the v1.2.52 release failure where `cargo test --locked` refused to update the stale native lockfile.
- Quality Checks run `46242581098` passed on the lockfile commit. The dedicated Windows Native run `46242581084` was cancelled after the next main push, not failed. Production Release run `46242581093` was still running at the time of this note; do not infer artifact publication from the green quality workflow.
- Commit `b1b7225ae7a25871ac5438178f97ea2a4788b931` introduced high-S signature rejection, but its first CI run exposed two issues: the ECDSA API returns a normalized signature rather than an optional value, and platform signing may produce high-S values. Commit `28899728ccd691da1aec1fd80141b7c76982fe02` now canonicalizes signatures when attaching them to an event and rejects non-canonical high-S signatures received from the wire; regression coverage mutates both administrator and recovery signatures after encoding. PAKE Core run `46242949248` passed formatting, unit/RFC 9383 tests, Clippy and dependency audit. Windows PAKE run `46242949389`, Android ABI run `46242949206`, Windows Native run `46242949220`, Quality Checks run `46242949400` and release run `46242949281` were still running or queued at handoff; verify their final results before marking the cross-platform change fully CI-verified.
- The shared Rust `pake-core/src/membership.rs` now implements bounded canonical membership event encoding/decoding, event-shape validation, P-256 signature verification, administrator-set digest checks, quorum counts and recovery-key proof-of-possession. This is a cryptographic event-envelope layer, not a membership ledger/state machine.
- Confirmed missing integration: there is no membership-event or membership-registry table in Windows SQLite; `windows-native/src/database_p2p.rs` currently persists business P2P events, clocks, peer cursors, record frontiers, peer ACKs and booking conflicts only. No durable membership cursor exists. The IndexedDB device registry remains a local policy cache without a signed membership event chain.
- The Android JNI bridge and Windows `pake_enrollment.rs` expose the PAKE session lifecycle only. Neither exposes platform signing-key operations or the membership event verifier/ledger. Windows enrollment explicitly does not grant membership.
- Critical next implementation step: build a deterministic membership DAG/state evaluator that resolves each event against the administrator set at its causal frontier, retains missing-frontier events as pending, applies the specified concurrent revocation/role/admin-set rules, and rejects equivocation. Do not accept caller-supplied trusted-key sets as an authoritative registry. Add Rust tests for out-of-order delivery, missing frontiers, concurrent admission/revocation, admin quorum changes, replay and partition merge.
- After the pure state evaluator passes, integrate non-exportable platform signing-key providers and durable event-log + derived-registry + membership-cursor transactions in SQLite and IndexedDB. Then connect PAKE transcript hashes to signed admission events and only afterward implement authenticated transport, ACK/retry and anti-entropy. Keep `MULTI_DEVICE` writes and production P2P fail-closed.


### 2026-11-29 — continuation audit: native conflict lifecycle and current CI

- Current reviewed main head: `8ae7b249ab8210db3972bd6ce72ea9cb3a8bf565`.
- Native SQLite conflict lifecycle is present, not merely a snapshot registry: `resolve_p2p_booking_conflict` validates both immutable source booking events and current causal frontiers; creates cancellation projections, Outbox rows and immutable booking events; writes the immutable `booking_conflict` decision; and applies the terminal snapshot inside one SQLite transaction.
- Inbound native batches append events, update projections/frontiers, reconcile affected resource overlaps, materialize decisions whose source conflict snapshot was absent, apply only when source events and cancellation events are present, causal clocks include prerequisites and cancellation events are the resolved booking frontiers, then advance the peer cursor in the same transaction.
- Native regression coverage includes forced conflict-registry rollback, local reject-both rollback and success, cancellation-before-decision split pages, forced decision persistence rollback, retry, duplicate replay and database reopen. Quality Checks run `46242949400` passed all nine jobs, including regression tests and Windows native Rust format/tests/Clippy. This is CI evidence, not physical cross-platform convergence.
- PAKE Core run `46242949248` and Windows PAKE run `46242949389` passed. Dedicated Windows Native run `46242949220` and Android ABI run `46242949206` both completed successfully. Production Release run `46242949281` passed all required quality gates and completed version increment/tag successfully, creating release commit `f281a1249bc630e921c03c8c02e269941cbbc05d` (`v1.2.54`). Windows EXE and signed Android APK/AAB packaging jobs were still in progress at the latest inspection; do not claim artifact publication until both complete.
- Membership envelope audit confirms that `pake-core/src/membership.rs` is a cryptographic event-envelope verifier, not a membership state machine. It verifies canonical P-256 signatures, admin-set digest, signer quorum and recovery proof, but does not reconstruct the trusted admin set at the event's causal frontier or persist membership events, registry snapshots or cursors.
- Membership ledger design contract: `docs/P2P_MEMBERSHIP_LEDGER.md` now specifies causal validation, admin quorum at historical frontiers, fail-closed concurrent admin changes, revocation semantics, logical SQLite/IndexedDB stores and acceptance gates. It is a specification, not an implementation.
- Next action: implement the pure deterministic membership ledger/state evaluator, including the versioned administrator-fork resolution event, then durable SQLite/IndexedDB membership stores and rebuild/rollback tests. Preserve coordinator-free operation; never select a winner by wall clock or arrival order. Keep business P2P activation gated.


### 2026-11-29 — Windows SetupLdr Error 5 mitigation

- User-reported failure: Inno SetupLdr could not create `%LOCALAPPDATA%\\Temp\\is-*.tmp` and returned Windows Error 5 (Access denied) before the wizard started.
- Root cause boundary: the failure occurs in SetupLdr's temporary extraction stage, before Appointment's installer script can run. Inno Setup uses the process temporary-directory environment when creating its private `IS-*.tmp` directory; the installer cannot repair an unwritable parent TEMP directory from its own [Code] section.
- Updated `windows-native/installer/Install-With-Temp-Fallback.ps1` to probe multiple per-user candidate directories with an actual write/delete test, select a unique writable directory, set process-scoped `TMP` and `TEMP` before launching Setup, retain a log on failure, and clean the private directory after success.
- Added `Install-Appointment.cmd` so the user can launch the fallback without changing PowerShell execution policy manually. Updated the Windows release ZIP staging and README instructions to include it. Updated `docs/RELEASE.md`.
- Windows native CI now parses the PowerShell helper and checks that the CMD launcher is packaged. Commits: `1cdf9f1`, `cbd077d`, `86b98a4`, `ef19a5a`, `6311f46`, `10b6837`.
- Verification status at handoff: source and workflow edits are committed to `main`; the workflow run was not yet visible. No claim of Windows runner validation or user-machine installation success until CI and a real Windows installation test pass.
- Immediate user workaround: download and extract the complete `Appointment-PMS-Windows-Native-v*.zip`, then double-click `Install-Appointment.cmd`. Do not launch the standalone Setup EXE directly on a machine whose default TEMP path is denied. If all per-user temp locations are blocked, use `Install-Portable.ps1` or repair the Windows profile TEMP ACL / endpoint-security policy. User data under `%LOCALAPPDATA%\\Connacri\\Appointment` must remain untouched.


### 2026-11-29 — installer handoff hardening

- The Windows-native ZIP now treats `Install-Appointment.cmd` as the recommended installation entry point. The standalone Inno Setup EXE remains available for machines where the normal Windows TEMP directory is writable; this distinction is important because SetupLdr cannot run its own repair code before creating `IS-*.tmp`.
- Release ZIP README and `docs/RELEASE.md` now say to extract the ZIP and launch the CMD helper first; direct Setup EXE launch is no longer presented as the universal path.
- Latest commits: `046d528` (release ZIP instructions) and `4ad3bf7` (release documentation).
- The quality run for `62678e47` completed successfully. The Windows Native workflow for `10b68379` remained queued behind an earlier in-progress Windows runner at the last inspection; no Windows helper parser/build result is claimed yet. Production Release for `046d528` was pending. Follow-up CI for `4ad3bf72` was queued/in progress.
- The helper itself has not been executed on the user's affected Windows installation. Keep the issue open until a clean Windows account with an intentionally inaccessible default TEMP path completes the install, then verify app launch and that pre-existing database files under `%LOCALAPPDATA%\\Connacri\\Appointment` are unchanged.


### 2026-11-29 — CI recheck after v1.2.55

- Latest observed release commit on main: `bee1b029c6545294764e426c2a6cea662d1d9b3a` (`v1.2.55`).
- Quality Checks for commit `ef1cba3f` completed successfully (run `46243776330`): P2P mutation boundary, data contract, TypeScript, regression/i18n, production build, Android JNI tests/lint/audit, Windows native Rust format/tests/Clippy, PAKE core tests/lint/audit all passed.
- Web Deploy for `ef1cba3f` passed its quality gate and built/uploaded the Pages artifact; the deploy step was still in progress at last inspection.
- Windows Native (Rust) run `46243582675` for `10b68379` advanced from queue to the Windows runner and was still installing stable Rust; no result yet for PowerShell parser validation, Inno Setup packaging or EXE build.
- Production Release run `46243744191` for `046d528e` was pending. This is not evidence that v1.2.55 contains a newly built Windows installer; the latest release tag/asset must be checked after the release workflow completes.
- Membership implementation remains intentionally gated. The current Rust membership file is still the signed envelope codec/verifier only; the deterministic evaluator and durable stores specified in `docs/P2P_MEMBERSHIP_LEDGER.md` have not been implemented. No production multi-device writes are enabled.
- The next safe engineering slice is the pure evaluator with deterministic DAG/actor-chain validation and explicit pending/fork outcomes, followed by signature verification against reconstructed historical administrator sets. Do not add persistence before the evaluator's semantics and conformance fixtures are stable.


### 2026-11-29 — release v1.2.55 and membership DAG analyzer slice

- Production release run `46243555412` completed successfully. GitHub Release `v1.2.55` is published with signed Android APK/AAB, native Windows x64 EXE, Inno Setup installer, Windows Native ZIP and SHA256 manifest. The Windows build, native tests, Clippy, browser/runtime independence check, Inno Setup packaging and artifact publication all passed. This validates the release pipeline and artifact creation, not the user's specific TEMP ACL scenario.
- Added `pake-core/src/membership_ledger.rs` and exported it from the shared Rust crate. It is deliberately a **structural DAG analyzer only**, not an authorization evaluator: it bounds batches to 4096 events, collapses identical duplicate delivery, reports actor-sequence forks without selecting a branch, reports exact missing device/sequence dependencies, rejects mismatched previous-actor links, keeps descendants of forks pending, and emits deterministic topological order for structurally ready events.
- Added regression tests for unordered delivery/permutation determinism, missing exact dependencies, actor sequence forks, fork descendants remaining pending, and idempotent duplicate delivery.
- Commits: `7e5f77b` (analyzer), `18c6cec` (fork descendant pending fix), `ca74cf0` (crate export), `c50a327` (fork regression and panic-free lookup). The latest commit is `c50a32738569523fdb2a482a0431f23c363601a3`.
- CI runs for the latest commit `c50a3273` were created but remained pending/queued at last inspection: PAKE Core `46244174158`, Quality Checks `46244174177`, PAKE Windows `46244174218`, PAKE Android `46244174181`, and Production Release `46244174169`. Windows Native `46244174334` had just started. Do not claim compile/test success for the new analyzer until these complete.
- Critical boundary: the analyzer does not verify P-256 signatures, reconstruct historical administrator sets, enforce event-kind governance/quorums, derive device roles/revocations, or persist SQLite/IndexedDB records. It cannot authorize a device or enable business replication. Those remain the next implementation stages under `docs/P2P_MEMBERSHIP_LEDGER.md`.


### 2026-11-29 — continuation audit and CI correction (current head a4f6779)

- Re-read current `main`, `docs/P2P_IMPLEMENTATION_PLAN.md`, `docs/P2P_MEMBERSHIP_LEDGER.md`, the Rust membership envelope and the structural ledger analyzer. The normative plan remains the source of acceptance gates; no historical "done" note overrides current source or CI.
- The structural analyzer's unsigned canonical bytes are now obtained through `MembershipEvent::signing_bytes()`, which also verifies that the event ID matches the canonical payload hash. This is the correct identity check; signatures are intentionally verified later against the reconstructed historical admin set.
- CI on commit `34b324c1`: Windows Native (Rust) passed (run `46244415937`); PAKE Windows passed (run `46244415961`). PAKE Core, Quality Checks, Web Deploy and Production Release failed/blocked because Clippy rejected a cloned one-element slice in a regression test. Web deploy and release were correctly stopped by the required PAKE gate; no release was produced from that failed head.
- Fixed the Clippy issue with `core::slice::from_ref(&event)`, commit `a4f6779e3432b426fb9fea3e8aa90e07b2c51091`. Fresh CI runs for this exact head: PAKE Core `46244595193`, Quality Checks `46244595132`, Windows Native `46244595216`, PAKE Windows `46244595177`, PAKE Android `46244595186`, Web Deploy `46244595129`, Production Release `46244595243`. They were queued/pending at the time this note was written; do not mark green until completed.
- Current implementation boundary: `membership_ledger.rs` performs bounded structural DAG analysis only (canonical ID integrity, duplicate collapse, actor-sequence forks, missing dependencies, previous-actor checks, pending descendants and deterministic ready order). It does **not** reconstruct admin state, verify signatures/quorum at historical frontiers, apply membership event semantics, persist membership, or authorize peers.
- Remaining workstreams are still open: (1) deterministic membership state evaluator including genesis, admission, role changes, revocation, recovery rotation and versioned administrator-fork resolution; (2) SQLite and IndexedDB durable membership log/registry/conflict/cursor transactions and replay; (3) non-exportable Windows CNG and Android Keystore signing providers with shared vectors; (4) inviter/joiner UI orchestration using the ten-digit PIN and Rust-owned PAKE secrets; (5) authenticated encrypted peer transport, durable ACK/retry, event range recovery and anti-entropy; (6) complete atomic business mutation/outbox/inbound projection parity; (7) independent Supabase synchronization; (8) Windows↔Windows, Windows↔Android and Android↔Android physical fault/convergence matrix.
- Windows SetupLdr Error 5 remains open despite the ZIP/CMD TEMP fallback source change: CI can parse/package it, but only a real affected Windows account test with default TEMP denied can validate it. Preserve all existing data under `%LOCALAPPDATA%\\Connacri\\Appointment`; never "fix" installation by deleting user data or silently reinitializing databases.
- Operational safety unchanged: default is `SINGLE_DEVICE`; peer discovery is untrusted presence only; ten-digit PIN + SPAKE2+ + explicit inviter approval + durable signed admission are required before multi-device eligibility. Business replication and multi-device writes remain disabled until membership, persistence, transport, transactionality and convergence acceptance tests pass.
- Next execution order: close CI on `a4f6779`; then extend the pure Rust evaluator with historical admin-frontier reconstruction and event-kind transitions using normative contract fixtures. Do not implement durable writes or enable replication before those semantics are deterministic and tested. Continue directly on `main`.


### 2026-11-29 — continuation audit after v1.2.57

- Re-verified the actual `main` branch head: `fc459ab4b9377c89f7e37db6d5b9f1cb9bc0ecff` (`chore(release): v1.2.57`). The earlier snapshot at `8ae7b249` in this document was stale and must not be treated as current.
- Latest completed Quality Checks run `46244681820` on `d1df12d4`: all nine jobs passed, including Rust PAKE core tests/lint/audit, Windows native format/tests/Clippy, Android JNI tests/lint/audit, P2P mutation boundary, data-contract validation, TypeScript, regression tests and production build.
- Latest completed Web Deploy run `46244681799` on `d1df12d4`: success.
- PAKE Core, PAKE Windows, PAKE Android cross-compile, Windows Native, Quality Checks and Web Deploy runs on `a4f6779e` all completed successfully (runs `46244595193`, `46244595177`, `46244595186`, `46244595216`, `46244595132`, `46244595129` respectively).
- Production Release run `46244595243` passed all required quality gates, incremented/tagged the release and built the unsigned Windows native artifact. The Android APK/AAB signing job was still in progress at the last poll; do not claim publication of the complete release until that job and the release workflow finish.
- The current membership implementation remains exactly split between (a) a canonical P-256 signed event envelope/verifier in `membership.rs` and (b) a bounded structural DAG analyzer in `membership_ledger.rs`. The latter does not reconstruct the administrator set at each causal frontier, apply event semantics, authorize a peer or persist membership. Structural readiness is not authorization.
- Normative policy is in `docs/P2P_MEMBERSHIP_LEDGER.md`: concurrent admin-set changes freeze at their last common causal frontier; same-device concurrent revocation takes precedence over role/admission changes; events concurrent with revocation remain disputed/provisional; a future administrator-fork resolution requires a protocol-version bump. These semantics must be implemented and permutation-tested before persistence or activation.
- Next engineering slice: design and implement the pure deterministic membership state evaluator with trusted genesis, exact causal-frontier snapshots, historical administrator-key reconstruction, signature/quorum verification and typed accepted/pending/rejected/disputed/frozen outcomes. Add adversarial permutation tests for concurrent governance changes and revocation races. Do not add SQLite/IndexedDB writes in this slice.
- The Windows SetupLdr Error 5 / denied default TEMP issue remains open. The ZIP/CMD fallback is a mitigation; only a real installation on the affected Windows account with existing data preserved can close it.
- Safety gate unchanged: default `SINGLE_DEVICE`; discovery is untrusted presence; no production multi-device business writes or P2P activation until membership evaluation, durable persistence, authenticated transport, atomicity and convergence are proven.


### 2026-11-29 — autonomous continuation: documentation CI and v1.2.57 release closed

- Documentation reconciliation commit `38238b08a6b190ac0246ee5aacbb250e0ce781c3` is the current branch head at the time of this entry.
- Quality Checks run `46244979132` on `38238b08`: all jobs completed successfully — data-contract validation, PAKE core tests/lint/audit, P2P mutation boundary, Android JNI tests/lint/audit, production build, Windows native Rust format/tests/Clippy, TypeScript typecheck, regression tests and required-check summary.
- Web Deploy run `46244979145` on `38238b08`: all required quality gates and production website deployment completed successfully.
- Production Release run `46244595243` on `a4f6779e`: all required quality gates, version/tag increment, unsigned Windows native EXE build, signed Android APK/AAB build and GitHub Release publication completed successfully.
- This closes CI/release verification for the observed commits only. It does not validate a real installation on the user's Windows account with denied TEMP ACL, and it does not close any Membership/P2P production gate.
- Protocol review confirmed that `docs/P2P_MEMBERSHIP_LEDGER.md` is the detailed evaluator contract. It requires exact causal-frontier administrator snapshots, no arrival-time winner for concurrent admin changes, same-device revocation precedence, preservation of concurrent-with-revocation evidence as disputed/provisional, and a protocol-version bump for explicit administrator-fork resolution.
- Important implementation hazard: the existing event envelope's `AdmitDevice` event shape allows only Viewer/Operator, while `AddAdmin` is a distinct majority-governed event. The evaluator must preserve that distinction; it must not interpret an admission role field as an admin promotion.
- Next code slice remains pure Rust evaluator design/implementation with conformance fixtures. It must not call the structural analyzer's deterministic topological tie-break into an authorization order for concurrent events. Independent events must be evaluated against their own causal snapshots; concurrent admin transitions must freeze at the common ancestor. Persistence and platform key-provider integration remain later stages.


### 2026-11-29 — membership evaluator trust-anchor prerequisite

- Latest documentation commit: `d8db39c4d2a53e64180b5867f6af592e870c1185`.
- Tightened `docs/P2P_MEMBERSHIP_LEDGER.md`: the pure evaluator must receive an external `TrustedGenesisAnchor` binding workspace, establishment, owner device ID and owner P-256 public key. It must not promote a self-signed genesis event received from an untrusted peer into a trust root.
- Rationale from source review: `MembershipEvent::verify_signatures` verifies signatures against a caller-supplied administrator key set, but the event envelope alone cannot establish that the initial key belongs to the establishment owner. If the evaluator derives its initial trusted key set solely from the genesis event, it proves self-consistency rather than owner authorization.
- The new anchor requirement is a prerequisite to implementing the evaluator API and its replay/checkpoint model. Missing, mismatched or corrupt anchor data must fail closed.
- Quality Checks run `46257030977` and Web Deploy run `46257031112` were queued for this documentation commit at handoff; no result is claimed until they complete.
- No membership evaluator, durable membership persistence, authenticated transport or production multi-device mutation was enabled by this documentation-only change. The `SINGLE_DEVICE` safety gate remains unchanged.

### 2026-11-29 — trusted genesis verification primitive

- Implemented `TrustedGenesisAnchor` in `pake-core/src/membership.rs`. It is created from locally trusted workspace, establishment, owner-device and owner P-256 public-key data; it is explicitly not derived from the replicated event log.
- Added `MembershipEvent::verify_trusted_genesis`: it requires Genesis kind, exact scope and owner identity/key match, exact singleton initial administrator-set digest, the owner's event signature and recovery-key proof of possession. Scope/key mismatches fail with a stable `TrustedGenesisMismatch` error.
- Added regression coverage for a valid anchored genesis, wrong workspace and a forged owner key.
- Implementation commit: `e477f37e79e74b88d5b91b187c96df30faf7254d`.
- GitHub Actions run `46257266166` was still in progress at handoff. Do not claim Rust test/Clippy success until the Rust PAKE core and full quality checks finish.
- Scope boundary: this is a trust-anchor verification primitive, **not** the membership state evaluator. Historical admin-frontier reconstruction, DAG/concurrency semantics, event transitions, durable membership stores and authenticated transport remain unimplemented. No P2P business writes are enabled; retain `SINGLE_DEVICE`.

- CI correction: run `46257266166` found a Rust formatting-only failure in the new regression test; the test and Clippy stages were skipped, so no compilation/test result was obtained from that run. Applied the exact `cargo fmt` correction in commit `60f0fc6182ee14fffed500af8b0986889a881e50`; fresh CI must validate this corrected head before the primitive is considered verified.


### 2026-11-29 — continuation audit, membership persistence and release lockfile repair

- Main was verified at `82ceb8490f42581af833b18c19ce1897169bfc22` (`chore(release): v1.2.66`). This is the version-bump commit generated by Production Release run `46307803046`; it is not proof that the release artifacts were published.
- On the parent source commit `98347edbb693eafef899b91c027adc8879714d09`, Quality Checks `46307802955`, Web Deploy `46307802977` and Windows Native `46307803102` all passed.
- Production Release `46307803046` passed its required quality gate and version/tag increment. Its Windows artifact job `141488518714` failed at `cargo test --locked` before tests ran: the committed native Cargo.lock was stale relative to Cargo.toml. The Android signing job was still running at last inspection; no complete release publication is claimed.
- Exact lockfile drift was captured from the successful Windows Native job's `cargo metadata --format-version 1` resolution. The missing graph includes native `blake2 0.10.6`, the direct dev dependency `p256`, and the required version-disambiguated transitive packages. The Windows Native workflow already resolves this graph temporarily before locked test/build steps; the Release workflow did not. The lockfile correction in this batch is generated from that observed CI resolution and keeps `--locked` enabled.

#### Current P2P membership state

- Rust signed membership envelope, independent `TrustedGenesisAnchor`, structural DAG analyzer and deterministic historical state evaluator exist.
- Windows SQLite migrations 11/12 and the inbound membership-page repository exist. One transaction appends canonical envelopes, retains equivocation evidence, evaluates history, rebuilds registry/conflict projections and advances the peer cursor. Page bounds: 500 events / 4 MiB.
- SQLite tests cover migration preservation/idempotence, cursor mismatch rollback, malformed-page rollback, equivocation fail-closed behavior, anchor replacement refusal, empty-page cursor skipping and persistence after reopen.
- This remains a Windows inbound persistence slice, not full membership activation. There is no local signed-event append API, no IndexedDB membership repository, and no authenticated transport connected to the repository.

#### Remaining tasks — priority order

1. Expand evaluator permutation/adversarial tests: governance changes, recovery rotation, revocation/role races, stale actors, incomplete signature sets, replay and malformed causal histories.
2. Define authenticated checkpoint/recovery and bounded replay. Evaluator input is capped at 4,096 events; SQLite currently reloads and re-evaluates the full history on every inbound page.
3. Complete local SQLite membership writes and implement IndexedDB event/registry/conflict/cursor parity, with atomic rollback, restart and rebuild-from-log tests.
4. Implement non-exportable Windows CNG/DPAPI and Android Keystore signing providers with shared signature vectors.
5. Wire PIN invitation, SPAKE2+, explicit inviter approval, transcript-bound signed admission and durable commits on both endpoints.
6. Implement reviewed authenticated Noise transport, bounded framing, durable ACK/retry, reconnect, missing-range repair and anti-entropy. Discovery remains presence-only.
7. Implement atomic business replication and domain invariants for reservations, room inventory and finance. Never use LWW for critical records; local provisional reservations are not global confirmations.
8. Keep Supabase synchronization independent from peer cursors and LAN transport.
9. Complete Windows↔Windows, Windows↔Android and Android↔Android physical fault/convergence tests, recovery drills and independent security review.
10. Close Windows SetupLdr Error 5 only after testing the affected Windows account with default TEMP denied and verifying existing data remains unchanged.

Safety remains unchanged: `SINGLE_DEVICE` by default; no production multi-device business writes until all membership, persistence, key, transport, transactionality and domain-invariant gates pass. SQLite and IndexedDB remain the selected engines; ObjectBox and FyroDB remain out of scope.


### 2026-11-29 — evaluator governance-quorum hardening

- Added passing adversarial coverage for a sequential administrator removal followed by recovery-key rotation, replayed under three event-arrival permutations.
- Added rejection coverage for a recovery rotation whose possession proof is signed by the previous recovery key instead of the proposed new key.
- Added three-administrator removal-quorum coverage: a valid quorum from the two remaining administrators is accepted; a signature from the administrator being removed cannot count; one remaining-admin signature is insufficient.
- Quality Checks on the previous test batch passed after restoring the previous push SHA to CI reachability. The PAKE Core test workflow and Windows PAKE build also passed. The current release build for v1.2.68 is still in progress at this note.
- The Web PAKE bridge currently exposes only SPAKE2+ operations; it does not expose the Rust membership evaluator. IndexedDB membership parity must call the shared Rust evaluator (for example through a reviewed WASM bridge) rather than create a second TypeScript authorization implementation.


### 2026-11-29 — local SQLite membership append API added

- Added `PmsDatabase::append_local_membership_event`: accepts only canonical signed envelopes from the specified local device, checks the independent anchor/scope, appends immutably, re-evaluates the bounded history, persists registry/conflict/evaluation projections atomically, and does not advance a peer cursor.
- Exact duplicate local delivery is idempotent. Same event ID with a different envelope is recorded as equivocation and freezes the membership projection. A locally authored event rejected by historical authorization is rolled back; valid pending/disputed events remain visible for reconciliation.
- Added tests for local genesis append/replay idempotence and rejection of an envelope authored by another device. CI validation is pending.


### 2026-11-30 — membership persistence audit and documentation reconciliation

- Re-audited the current release/code baseline `e46432ceb9abae81d9185c7d3875d4e83844d6a0` and source commit `a51e255ad45e61612aa445e5109d331ef3b7ee27`.
- Confirmed the Rust evaluator and Windows SQLite membership repository are implemented as a partial slice. The latest source Quality Checks run `46320786125` passed all 9 jobs; Web Deploy `46320786260` and Production Release `46320786136` passed.
- Confirmed IndexedDB membership persistence and a shared Rust/WASM evaluator bridge are absent. Created [issue #33](https://github.com/Connacri/Appointment/issues/33) with store schema, atomicity, replay/rollback, cross-scope and parity acceptance criteria.
- Reconciled the current membership status in this file, [P2P_MEMBERSHIP_LEDGER.md](P2P_MEMBERSHIP_LEDGER.md), [P2P_IMPLEMENTATION_PLAN.md](P2P_IMPLEMENTATION_PLAN.md) and [ARCHITECTURE.md](ARCHITECTURE.md). Historical handoff entries below remain historical; use the current snapshot and implementation delta above.
- Documentation commits: `68d20c0`, `f713810`, `224b7c4`, `3d866c3`. Quality Checks and Web Deploy for the latest documentation-only commit were queued at the last inspection; do not claim those documentation runs passed until checked.
- Implemented on branch `feature/p2p-indexeddb-membership-v18`: additive IndexedDB v18 membership stores and a Rust/WASM canonical signed-event metadata export (`inspect_membership_event`) with strict TypeScript decoding. Metadata extraction validates signed-envelope shape and exact canonical bytes; it does not authorize membership. Rust and TypeScript tests were added but have not yet been confirmed by CI.
- Still not implemented: IndexedDB membership anchor/event/equivocation repository methods, optimistic revision-checked projection commits, inbound cursor atomicity, and browser runtime persistence tests. The v18 schema is not sufficient to close issue #33.
- Exact next implementation step: implement the IndexedDB repository against the Rust/WASM evaluator, using optimistic revision checks so no asynchronous WASM call occurs inside a live IndexedDB transaction. Do not implement a duplicate TypeScript authorization evaluator or enable `MULTI_DEVICE`.



### 2026-11-30 — React Native Android migration decision

- Verified the default branch at `814a49e5e0248b11d6ffd0d176aa5dd865f6c56d` (release version bump to package version `1.2.76`).
- Confirmed the current Android target is still Capacitor 8: `BridgeActivity`, Capacitor Gradle dependency, and Capacitor PAKE/LAN plugins. The repository has no React Native app or dependency yet.
- The owner selected React Native. Added [REACT_NATIVE_MIGRATION.md](REACT_NATIVE_MIGRATION.md) and updated [ARCHITECTURE.md](ARCHITECTURE.md) with the target split: Web React DOM remains independent; Android will use React Native/Hermes/native Views; Rust cores and platform-neutral TypeScript contracts may be shared.
- Identified the cutover blocker: Android's existing PMS data is in Capacitor WebView IndexedDB (`OmniBook_ObjectBox_Store`, schema v17). The Android native persistence adapter and an automatic, lossless, resumable in-place migration are not yet designed or implemented. Do not replace the current Android runtime until this is proven.
- Existing Android application ID `com.planning.oran` and production signing identity remain unchanged. No app code, data schema, native runtime, package dependencies or release workflow has been changed in this documentation-only step.
- Immediate next action: inventory browser/Capacitor dependencies and verify WebView IndexedDB origin/storage on a physical Android installation; then decide native storage and prove migration. The UI port is gated until the repository's required UI skill is available.
- Verification: source inspection only; no build or test was run for this documentation update.

### 2026-11-30 — React Native browser API inventory

- Completed an initial repository search for React DOM, Capacitor, IndexedDB, WebHID, camera, DOM print/download, file reading, clipboard, haptics, viewport and lifecycle APIs.
- Confirmed that the Android port is not just a screen rewrite: persistence, camera, USB, PAKE, LAN discovery, file export, printing and lifecycle integrations all have platform boundaries to replace.
- The first inventory is recorded in [REACT_NATIVE_MIGRATION.md](REACT_NATIVE_MIGRATION.md). It is intentionally marked non-exhaustive; imported helpers and the full screen dependency graph still need tracing.
- Found an alternate full UI skill copy at `.claude/skills/ui-ux-design-master/SKILL.md`; the exact canonical path required by `AGENTS.md` remains absent. Do not bypass the repository's mandatory skill-path requirement.
- No application source or runtime dependencies were changed. This was documentation/source-search only; CI verification is pending for the latest documentation commit.

### 2026-11-30 — Android IndexedDB schema inventory

- Inspected the complete `src/db/indexedDb.ts` at the current baseline: 4,260 lines, database `OmniBook_ObjectBox_Store`, schema version 17, 20 object stores and compound/indexed query contracts.
- Recorded all 20 stores in [REACT_NATIVE_MIGRATION.md](REACT_NATIVE_MIGRATION.md). A migration must preserve Outbox, tombstones, P2P event history, clocks, peer cursors, frontiers, transport queue, ACKs, booking conflicts and archives—not only bookings/resources/invoices.
- The current IndexedDB schema does not yet contain the signed membership-ledger persistence stores; this remains a separate P2P workstream and must not be conflated with migration of the existing business event log.
- The source inventory is complete for literal `createObjectStore` declarations in the adapter. Runtime device storage location, origin and a lossless export/import are still unverified. No data migration or database code has been changed.


### 2026-11-30 — Android Keystore membership signer

- Added native Capacitor `MembershipKeyPlugin` with a workspace/establishment/device-scoped Android Keystore P-256 signing key. Explicit creation and read-only public-key lookup are separate operations; signing never creates a replacement key. It returns a 65-byte uncompressed SEC1 public key and 64-byte low-S IEEE-P1363 signatures only; private key bytes never cross the native boundary.
- Added strict DER-to-P1363 conversion, curve/scope validation, bounded signing input, deterministic alias derivation and unit tests. Android Native CI now runs `testDebugUnitTest` before APK compilation.
- The plugin is a provider primitive, not an admission workflow. It is not yet connected to the membership repository or PAKE admission sequence. Android hardware backing is not guaranteed by the API and is not claimed.
- Still missing: Windows CNG/DPAPI and WebCrypto providers, shared cross-platform signature vectors, Android Keystore device instrumentation, recovery/lost-key flow, signed admission orchestration and independent cryptographic review. Keep `SINGLE_DEVICE`.


### 2026-11-30 — Windows CNG membership signer

- Added a native Rust CNG provider using the Microsoft Software Key Storage Provider. P-256 key containers are scoped to the workspace/establishment/device, and private-key export is explicitly disabled before key finalization.
- The provider exports only the SEC1 public point and produces bounded SHA-256 ECDSA signatures normalized to low-S IEEE-P1363. Provisioning is explicit; signing opens an existing key only and cannot silently regenerate a missing identity. Windows CI tests reopen the persistent key and verify signatures through the Rust P-256 verifier.
- This is software KSP storage protected by the Windows user profile; TPM hardware backing is not asserted. Key loss/profile reset requires authenticated recovery and must not silently create a replacement identity.
- Windows and Android native key providers are now present as primitives. WebCrypto, cross-platform signature vectors, Android on-device instrumentation, signed Genesis/admission integration, recovery orchestration and independent review remain open. Keep `SINGLE_DEVICE`.


### 2026-11-30 — Native membership key provider CI verified

- Quality Checks run [46384743926](https://github.com/Connacri/Appointment/actions/runs/46384743926) passed all required jobs.
- Windows Native run [46384743931](https://github.com/Connacri/Appointment/actions/runs/46384743931) passed Rust format, 128+ native tests (including CNG membership signer), Clippy, release executable and installer build.
- Android Native run [46384743920](https://github.com/Connacri/Appointment/actions/runs/46384743920) passed Android unit tests and debug APK compilation/upload.
- No physical Android Keystore test, cross-platform live signature vector, signed Genesis/admission flow, recovery drill or transport test has been completed. Keep `SINGLE_DEVICE`.


## 1.4 Revalidation against current main — 2026-11-30 14:02 UTC

This addendum supersedes any earlier snapshot in this file where the recorded branch, release, PR state or membership-schema location differs.

- Current `main` release automation commit: `c309ec9b2f3ea76c40af6f33b445aed1af6846ac` (`chore(release): v1.2.77`). Its parent is merge commit `c20731ca26f003700e51ec0f5ada909b6db76579`, which merged PR #40.
- PR [#40](https://github.com/Connacri/Appointment/pull/40) is **merged and closed**, not open. The transactional IndexedDB membership repository and additive schema v18 are therefore on `main`; do not describe them as an unmerged branch-only implementation.
- Web Deploy for merge commit `c20731c` completed successfully: [workflow run 46433977028](https://github.com/Connacri/Appointment/actions/runs/46433977028). This proves the Web Deploy workflow only; it is not evidence of physical-device P2P interoperability or all native CI gates.
- Published package version is `1.2.77`. The earlier v1.2.76 release statement is historical.
- Issues #33 and #34 remain open. Their scope now concerns remaining runtime/fault/conformance evidence and browser/WebView WASM execution, not the already merged membership repository or the already extracted no_std/WASM core.
- Production topology remains `SINGLE_DEVICE`. There is still no verified end-to-end inviter/joiner PAKE admission, authenticated encrypted peer transport, durable replication ACK/retry, anti-entropy/range repair, or cross-platform business-event convergence. No multi-device production enablement is permitted.
- Android production remains Capacitor 8/WebView. React Native migration issues #35–#39 remain open; no production cutover is authorized. Keep existing IndexedDB data intact until a tested export/import and native SQLite contract are proven.
- CardLock/proUSB hardware acceptance remains separate: encoder read-back is not physical-lock acceptance. Building/Floor scope, Emergency persistent-unlock behavior and hotel recommissioning require physical validation.

### Revalidated next engineering sequence

1. Complete P2P runtime conformance for the merged membership repository: real browser/WebView WASM harness, crash/reopen/concurrency/fault injection, cross-scope tests and parity against Windows SQLite using shared canonical fixtures.
2. Wire trusted Genesis bootstrap and platform signing builders into actual Windows and Android application flows; complete PAKE admission with transcript and target-key binding, durable admission on both peers, expiry/lockout/restart behavior and revocation.
3. Implement reviewed authenticated encrypted transport with explicit protocol negotiation, bounded framing, mutual peer identity, replay protection, cancellation/backpressure and session teardown. Discovery remains presence-only.
4. Implement the native Windows P2P session adapter over a cryptographically authenticated transport. Connect SQLite frontier/range reads and transactional repair apply to exact range fetch/send/ACK; preserve the same signed-membership and cursor-isolation rules on Android.
5. Prove Windows↔Windows, Windows↔Android, Android↔Android and multi-peer convergence under partitions, reordering, duplication, process death and restart. Keep production `SINGLE_DEVICE` until every gate passes.
6. Progress Android migration #35–#39 independently without replacing the shipping runtime or touching production data before migration acceptance.

Status changes require a source diff, named test result and CI/device evidence. A passing compile or closed PR is not an end-to-end acceptance result.


### 2026-12-01 — anti-entropy session integration

- Connected bounded contiguous-prefix reconciliation to `replicateP2pSession` in both directions. The session now requests remote-origin missing ranges, sends locally-authored missing ranges, validates exact event order/scope, and requires durable exact-range ACKs.
- Added an IndexedDB repair apply entry point that reuses the strict inbound transaction, membership revision/key/device fences, event merge, projections and booking conflict logic while preserving the ordinary peer page cursor and replay receipt.
- Added regression coverage for inbound repair commit-before-ACK, outbound exact ACK, malformed repair rejection and revocation during range transfer. Added anti-entropy planner/storage tests to the standard `npm test` command. Added a two-peer in-memory session integration scenario that repairs both directions and verifies idempotent second-session convergence.
- This transport-independent integration does not implement a production network adapter. Windows SQLite now has bounded frontier/range reads and an authenticated transactional repair-apply entry point; native session orchestration and transport remain open. The current contiguous-prefix planner does not detect arbitrary sparse holes after an equal common prefix. Tombstone retention, physical fault injection and Windows↔Android conformance remain open.
- Keep `SINGLE_DEVICE` as the only production-enabled topology. Do not enable multi-device on the basis of mocked transport tests or CI.


### 2026-12-01 — Windows native transactional anti-entropy repair apply

- Added `PmsDatabase::apply_authenticated_p2p_repair_range` in `windows-native/src/database.rs`. It validates the exact origin node and contiguous sequence interval, applies the range through the existing SQLite inbound transaction, and reuses the signed-membership anchor, active-device, pinned-key and frontier checks.
- The repair path reuses immutable event/equivocation checks, vector-clock merge, materialized projections and booking-conflict reconciliation. It checks the existing normal peer cursor inside the transaction but does not advance or overwrite it. The method returns only after SQLite commit; a future transport adapter must ACK only after this return succeeds.
- Added tests for cursor preservation and idempotent replay, sequence-gap rejection before writes, and atomic rejection after peer revocation.
- Windows Native run [46605414679](https://github.com/Connacri/Appointment/actions/runs/46605414679) passed, including all 144 native tests and Clippy. Quality Checks run [46605414737](https://github.com/Connacri/Appointment/actions/runs/46605414737) passed all required jobs. Web Deploy run [46605414884](https://github.com/Connacri/Appointment/actions/runs/46605414884) passed.
- This is a native storage transaction, not a Windows replication session or transport. No production TLS/Noise adapter, native session orchestrator, physical Windows↔Android test or arbitrary sparse-hole inventory has been delivered. Keep production `SINGLE_DEVICE`.


### 2026-12-01 — PAKE-bound Noise channel engine

- Added a shared Rust Noise channel engine in pake-core, pinned to Snow 0.10.0 and Noise_NNpsk0_25519_ChaChaPoly_SHA256. The Noise PSK is derived from the mutually confirmed SPAKE2+ session key and never crosses a native boundary.
- Canonical APPNSV02 prologue binds initiator/responder node IDs and membership device IDs, workspace, establishment, membership epoch/frontier, both membership signing-key fingerprints and the PAKE transcript hash. Initiator/responder ordering is fixed: joining device initiates; inviter responds.
- Added bounded two-message handshake with encrypted responder confirmation and a first initiator transport confirmation. Application frames are blocked until mutual key confirmation; tamper/replay and bounded-frame tests cover the channel.
- Windows PAKE can consume its one-use session-key handle into the shared Noise handshake. Android JNI exposes opaque Noise handles and bounded handshake/encrypt/decrypt methods; JavaScript receives no PSK or transport key.
- TypeScript APPNSV02 encoder and codec tests added. The release preparation workflow resolves and commits all three Rust lockfiles before tagging a release.
- The shared Noise TCP engine, Android opaque-handle bridge, TypeScript replication RPC adapter, Windows native RPC/database adapter and bounded replication-session engine now exist. Application-level pairing/listener orchestration, LAN endpoint advertisement, secure persistent pairwise credentials and physical device proof remain open. Snow has no independent formal audit; review of transport-state key zeroization is outstanding. Keep production SINGLE_DEVICE.


- Historical security audit note (superseded 2026-12-02): the temporary RUSTSEC-2026-0620 ignore was removed after PR #51 upgraded Snow to 0.10.2 and both committed lockfiles resolved `curve25519-dalek 5.1.0`, the RustSec-patched version. `.cargo/audit.toml` now has no ignored advisories.


### 2026-12-01 — APPNSV02 binding readback and Windows TCP integration

- Noise session binding upgraded to APPNSV02 with deterministic PAKE-transcript session ID, P2P protocol version, initiator/responder node IDs and membership device IDs, workspace/establishment scope, epoch/frontier, signing-key fingerprints and PAKE transcript hash.
- Rust and TypeScript codecs enforce canonical UTF-8 identities, exact digest sizes, protocol version, unique node/device identities and no trailing bytes. Encoded binding is capped at 2 KiB.
- `NoiseHandshake` and `NoiseTcpConnection` retain the authenticated binding and local role. Android JNI now returns binding bytes from the live connection handle for strict session/channel comparison.
- Windows PAKE enrollment connects and accepts through the shared Noise TCP adapter; regression coverage includes localhost authentication and multi-frame transfer.
- Outstanding: wire the adapters into Windows/Android pairing and sync UX, advertise the actual TCP endpoint through LAN discovery, persist pairwise credentials securely, and run physical Android↔Windows tests plus fault/restart/revocation recovery. Reconnect currently requires a fresh PAKE exchange because session keys are single-use. Keep production `SINGLE_DEVICE`.


### 2026-12-01 — cross-platform Noise replication RPC and session convergence

- Added `src/services/p2p/noiseReplicationTransport.ts`: bounded sequential RPC for page fetch/apply/ACK, contiguous frontiers, exact repair-range fetch/apply and repair ACK. The PAKE joiner is the sole requester; the inviter serves requests. The native handle API is deliberately serialized because it exposes one mutable TCP stream operation at a time.
- Added `runP2pNoiseReplicationSession` to bind a completed Android Noise connection to the existing `replicateP2pSession` engine. The responder remains in its request dispatcher; the initiator runs the bounded session pass.
- Added `windows-native/src/p2p_transport.rs` with the same APPNSV02 wire operations, role checks, live membership-frontier/key checks and SQLite transaction dispatch. Added a durable peer-cursor read for repair apply and exact event-ID ACK verification.
- Added an in-memory two-peer end-to-end test using the real replication-session engine over the new RPC adapter. It seeds asymmetric already-acknowledged missing rows, repairs both directions and proves both peers converge without changing ordinary inbound cursors.
- Quality Checks [46643360200](https://github.com/Connacri/Appointment/actions/runs/46643360200) passed all required jobs. Windows Native [46643360219](https://github.com/Connacri/Appointment/actions/runs/46643360219) passed formatting, 147 tests, Clippy, native executable and installer packaging. Web Deploy [46643360002](https://github.com/Connacri/Appointment/actions/runs/46643360002) passed.
- Published release: [Appointment PMS v1.2.89](https://github.com/Connacri/Appointment/releases/tag/v1.2.89).
- This remains an in-memory two-peer test, not physical Windows↔Android acceptance. Windows GUI listener/accept lifecycle, LAN endpoint advertisement, Android/Windows pairing UX, secure persistent pairwise credentials, idle-timeout/reconnect behavior and real device fault injection remain open. Production remains `SINGLE_DEVICE`.


### 2026-12-01 — atomic local Genesis provisioning (CI evidence pending)

- Added `MembershipIndexedDbRepository.provisionTrustedGenesis`. It evaluates the canonical signed Genesis through the shared Rust/WASM evaluator before opening the write transaction, then atomically writes the local trusted anchor, Genesis event, accepted owner projection and evaluation revision. It refuses a non-owner/incorrect-sequence Genesis, any non-accepted projection, and any scope that already contains anchor, event, registry, conflict, equivocation or membership-cursor data.
- Added `buildAndProvisionLocalMembershipGenesis` as the application command boundary. It requires an empty causal frontier, sequence 1, one owner administrator, owner-target key equality, a distinct recovery public key and an accepted durable repository result. It does not create or export private key material.
- Added regression cases for successful Genesis provisioning, rejection without partial anchor/event state, duplicate initialization and command-level draft validation. These tests are included in the existing `npm test` entries.
- Source commits: [atomic repository implementation](https://github.com/Connacri/Appointment/commit/dd0ae7bf5b5b11fa99a2f8935e3eed56b826418d), [repository regression tests](https://github.com/Connacri/Appointment/commit/b5e82362b5ed075226a926975d02350dd4816261), [Genesis command](https://github.com/Connacri/Appointment/commit/fd2d6cf03722d7ff76a876e7d263af1f45e94031), final source head [`aa3a54d`](https://github.com/Connacri/Appointment/commit/aa3a54d8754e07e0d0cc5816a4f438f8b817220b).
- CI/test status is **not verified in this handoff**: the GitHub commit-status endpoint returned no statuses for the source head, and no local test runner was available in this session. Do not report the new tests as passed.
- Scope remains partial: this adds the browser/Capacitor IndexedDB bootstrap command only. Windows SQLite atomic Genesis provisioning, Windows CNG command wiring, two-sided PAKE-bound admission, UI approval, and physical cross-platform acceptance remain open. Production stays `SINGLE_DEVICE`.

**Next exact action:** implement the equivalent atomic Genesis transaction in Windows SQLite using the same Rust evaluator and canonical event fixtures; then connect both platform admission commands to the explicit inviter-approval state machine. Do not start business replication before both sides durably accept the same transcript-bound admission event.

### 2026-12-02 — Android migration inventory correction and regression guard
- Revalidated issue [#35](https://github.com/Connacri/Appointment/issues/35) against `src/db/indexedDb.ts` and the current migration architecture.
- Corrected the stale migration baseline: current IndexedDB is `OmniBook_ObjectBox_Store` schema v18, not v17. The 20 previously listed stores remain, and v18 adds seven establishment-scoped membership stores; the migration inventory is **27 stores**.
- Added `tests/indexedDbMigrationInventory.test.ts` to assert the database identity, schema version and presence of all 27 required stores. Added it to the standard `npm test` command.
- Updated `docs/REACT_NATIVE_MIGRATION.md` and issue #35 so the migration acceptance scope explicitly includes membership anchors, immutable membership events, registry/conflict projections, peer cursors, evaluation state and equivocation evidence.
- GitHub commits: `f89ca63272646499464722f578ea58568bf7ae5f` (inventory test), `c40b23ef3add2fd212e4e33c72b789a95c0a2160` (test command), `ff99f5ff714eb6b093de1874d7893ea6d2478cc2` (migration documentation).
- **Verification pending:** GitHub Actions must run against the latest commit. The source-level inventory guard does not prove archive export/import correctness.
- **Still blocked on physical-device evidence:** capture the real production Capacitor WebView origin and IndexedDB storage location on an installed production-signed APK. No GitHub source inspection or emulator-only test can substitute for this.
- No production data, IndexedDB schema, Android entry point, application ID or signing identity was changed. No export/import implementation or native storage cutover is claimed complete.
- Next exact action: build a read-only device diagnostic/export proof for the actual Capacitor WebView origin, then implement bounded archive serialization and app-private durable transfer only after its snapshot-consistency and structured-clone fidelity design is tested.

### 2026-12-02 — correction: Android React Native migration is the parent workstream
- The previous #35 handoff over-focused on IndexedDB export and incorrectly presented it as the immediate primary workstream. #35 is only the lossless data-migration gate within the broader Android React Native migration.
- The canonical target remains a real React Native + Hermes Android app in isolated `apps/android-native/`, while Web/PWA stays React DOM + Vite. Capacitor is temporary compatibility/runtime during staged transition, not the target Android architecture.
- Current repository evidence: `docs/REACT_NATIVE_MIGRATION.md` explicitly says architecture selected but implementation not started; `package.json` has no React Native runtime/CLI; Android `MainActivity` still extends Capacitor `BridgeActivity`.
- Correct execution order: (1) #37 RN/Hermes isolated bootstrap and independent CI target; (2) #36 native persistence contract and adapter design, in parallel with bootstrap; (3) #35 lossless IndexedDB-to-native-store migration; (4) #38 native PAKE/LAN/Keystore/USB/camera/platform adapters; (5) #39 screen-by-screen PMS parity. P2P production topology remains `SINGLE_DEVICE` until its independent gates pass.
- #37 has a repository blocker: mandatory `.agents/skills/ui-ux-design-master/SKILL.md` is absent. Do not invent a replacement or start UI implementation without the canonical skill. Non-UI toolchain/bootstrap work can proceed after pinning compatible RN/Hermes/AGP/Gradle/Kotlin/JDK/Node versions against actual CI.
- The earlier #35 commits only corrected the 27-store migration inventory and added a source-level guard. They did **not** implement RN, export/import, SQLite or a production migration. No RN build or device acceptance is claimed.
- Next exact action: start #37's non-UI bootstrap/toolchain compatibility audit and create the isolated RN app/CI target without changing the existing Capacitor app; simultaneously complete the #36 repository-operation and atomicity mapping from `docs/DATA_CONTRACT.md`.