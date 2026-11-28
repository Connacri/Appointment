# Appointment — Project Status & Handoff

> **Canonical continuity record for every human, LLM, IDE agent and coding session.**
> Read this file at the start of every Appointment session, then verify it against the current `main` branch before acting.
> Last reviewed: 2026-11-28. Repository: `Connacri/Appointment`. Default branch: `main`.

## 1. Current verified repository snapshot

- Current reviewed `main` head before this continuity refresh: `893713a675ffdda439fb500e016b2655435cd9cd`.
- Rust PAKE core verification run `46193411814` passed formatting, RFC 9383/core tests, Clippy and locked dependency audit. Windows x64 build/test `46193615177` and Android NDK cross-build `46193741324` passed for arm64-v8a, armeabi-v7a and x86_64.
- Commit `5d930ec35681ac640c817d37814f77f8807aa192` refactored the Rust inviter/verifier lifecycle into synchronized, owned `Arc<Mutex<...>>` handles so a verifier session no longer borrows from the invite object. It adds single-in-flight-attempt protection, cancellation invalidation and `Send + 'static` compile-time tests. This is FFI-friendly ownership, **not an exported C ABI or JNI adapter**.
- The first PAKE Core workflow for that refactor (`46194013965`) failed only at `cargo fmt --check`. Commit `f712f1f9853153a6f2a4d14896c935337c41ea14` applies Rust formatting. The rerun `46194075718` is in progress at handoff; Windows, Android and Web workflows for this head are queued/pending. Do not claim the refactor is validated until these runs complete.
- Commit `1c378316ab53ca94d5a541330fd0d238753ffc61` restored `docs/P2P_IMPLEMENTATION_PLAN.md`, previously corrupted with Rust source instead of a roadmap. Commit `a4af1dba6692336f7e938b797780f19f70d08889` refreshed this register and documented the current blockers.
- Commit `893713a675ffdda439fb500e016b2655435cd9cd` documents the owned-session refactor and exact future FFI safety requirements in `docs/P2P_PAKE_CORE.md`. The Rust core is built for Windows/Android but remains unintegrated into both application hosts. There is still no exported C ABI/JNI wrapper, platform lifecycle binding, signed device identity, signed admission grant, replicated membership registry, Noise transport or end-to-end revocation.
- `src/services/p2p/deviceEnrollment.ts` remains an in-memory TypeScript PIN generator/guard; it is not cryptographic authentication and is not connected to Rust PAKE.
- IndexedDB `getDeviceRegistry/putDeviceRegistry` provide a local registry contract and epoch CAS, not a replicated, signed membership registry. Windows SQLite has event/cursor/frontier and booking-conflict tables, but no device-membership table was found.
- Architectural blocker: `evaluateMutationAvailability` blocks every business mutation in `MULTI_DEVICE` when `coordinationAuthority === 'none'`; AppContext always supplies `none`. This is fail-closed but contradicts the coordinator-free offline-first target. Do not flip the global flag: split safe local durable writes from domain operations that must remain provisional or require escrow/reconciliation.
- Documentation ownership defect remains: `docs/DATA_CONTRACT.md` starts with “Appointment P2P implementation plan” and contains the long implementation plan/history. Do not overwrite/rename blindly; split normative contract from implementation history with reference updates and preserve all existing contract details.
- Latest published release verified from the prior register: `v1.2.41` (run `46191350451`). No newer release was verified.
- All work remains directly on `main`; no branches or PRs.

Useful links:
- Repository: https://github.com/Connacri/Appointment
- Current continuity commit (previous snapshot): https://github.com/Connacri/Appointment/commit/a4af1dba6692336f7e938b797780f19f70d08889
- PAKE core verification: https://github.com/Connacri/Appointment/actions/runs/46193411814
- Windows PAKE build: https://github.com/Connacri/Appointment/actions/runs/46193615177
- Android PAKE cross-compile: https://github.com/Connacri/Appointment/actions/runs/46193741324
- Latest PAKE refactor verification: https://github.com/Connacri/Appointment/actions/runs/46194075718
- Architecture: [ARCHITECTURE.md](ARCHITECTURE.md)
- Data contract (content currently requires ownership cleanup): [DATA_CONTRACT.md](DATA_CONTRACT.md)
- P2P implementation roadmap: [P2P_IMPLEMENTATION_PLAN.md](P2P_IMPLEMENTATION_PLAN.md)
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

| Automatic topology + 10-digit PIN enrollment | PARTIAL — Rust PAKE core prototype / GATED | The TypeScript PIN invite guard and a separate Rust SPAKE2+ P-256 core now exist. The Rust core derives per-invite Argon2id scalars, verifies both PAKE confirmations, bounds messages and derives a domain-separated Noise PSK. It is not connected to discovery, AppContext, UI, native device identity or durable membership. The five-attempt/expiry guard is not yet wired to the Rust invite lifecycle. |
| Work item | Status | Evidence / remaining work |
|---|---|---|
| Transport-neutral event schema, node identity, vector clocks, event log and causal frontiers | PARTIAL / foundation exists | See [ARCHITECTURE.md](ARCHITECTURE.md). Verify current implementation before extending. |
| Atomic local mutation + event/outbox persistence | PARTIAL | Implemented for documented IndexedDB and native canonical APIs; not every business mutation path is wired. |
| Windows and Android LAN presence discovery | DONE as discovery only | UDP multicast presence exists. Discovery is not pairing, authentication, transport or synchronization. |
| Cross-booking overlap detector | DONE as pure detector on Web/IndexedDB and Rust/native | Latest commits include native detector, fixtures, deterministic conflict ordering/ID and date parsing parity. This is detection logic, not durable native conflict lifecycle. |
| IndexedDB booking-conflict persistence and resolution events | PARTIAL | Documented inbound IndexedDB transaction persists conflict snapshots and resolution events. User-facing resolution UI and full lifecycle verification remain open. |
| SQLite durable booking-conflict registry | PARTIAL / CI-VERIFIED | Schema v10 `p2p_booking_conflicts` persists detector snapshots and supersession in the same inbound transaction as events/projections/cursor. Restart, supersession and rollback tests passed in release workflow `46189949698`. Native immutable resolution-event handling and cancellation parity remain OPEN. |
| Authenticated pairing, PIN PAKE, workspace authorization, origin signatures, revocation/key rotation | PAKE CORE / WINDOWS+ANDROID BUILD VERIFIED / APP INTEGRATION OPEN / GATED | Rust SPAKE2+ RFC 9383 P-256 core passes RFC vector/tests, formatting, Clippy and locked audit in run `46193411814`; Windows x64 build/test passes `46193615177`; Android arm64-v8a, armeabi-v7a and x86_64 cross-build passes `46193741324`. These are build-level proofs only. No JNI/FFI adapter, Windows host integration, signed device identity/admission grant, replicated durable membership, Noise transport or revocation exists. See [P2P_PAKE_CORE.md](P2P_PAKE_CORE.md). |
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

1. **P0 — Verify SQLite conflict-registry CI.** Run Rust fmt, Clippy, unit tests, TypeScript regression tests, data-contract gate and the full GitHub workflow for the schema-v10 implementation. Fix any failure before extending the lifecycle.
2. **P0 — Native resolution parity.** Implement the same immutable `booking_conflict` decision event contract as IndexedDB, including source-event validation, cancellation projections, Outbox/event atomicity, idempotent replay and cross-peer ordering.
3. **P0 — Revalidate current main/CI.** The v1.2.31 release is complete; always fetch HEAD and workflow evidence before further changes.
3. **P0 — Cross-platform recovery/export-import.** Treat issue #31's acceptance criteria as still open until each is demonstrated. Never clear or overwrite source data before identity, checksum, pending mutations and restore validation succeed.
4. **P1 — Close mutation/repository gaps.** Maintain a CRUD matrix; prioritize invoices, dynamic rates, Channel Manager and Spa persistence, then ensure every command is awaited and transactionally evented.
5. **P1 — PAKE core and secure P2P transport.** Prototype the selected SPAKE2+ candidate in one Rust core shared by Windows and Android; audit its exact dependency graph, add the Android NDK/JNI build, prove RFC and cross-platform vectors, then implement device identity, signed admission, authenticated transport, durable ACK/retry and revocation. Production remains blocked pending external review and membership governance.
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
