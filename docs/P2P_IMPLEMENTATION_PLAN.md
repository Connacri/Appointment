# Appointment — P2P implementation plan

Status: active engineering plan. This document tracks implementation and release gates; it is not a protocol implementation or a substitute for the data contract.


## Verified implementation delta — 2026-12-03 — current-main membership bootstrap and transport audit

Audited against `main` at `79fead8d357ef983322439ffd746e3b3f834485d` (2026-12-03). The latest published release is `v1.3.6` (2026-12-02); this main commit is newer than the release. It makes the Windows SQLite preflight's non-truncating behavior explicit. No CI result is currently recorded for this exact main SHA.

The source has advanced beyond the older "discovery only", "no Noise transport" and "Windows Genesis candidate" notes below. Older entries are historical snapshots and must not be used as current status.

### Verified on current main

- Dependency security: PR #51 merged `snow 0.10.2` and refreshed the Android JNI lockfile. This is dependency/CI hardening, not proof of physical transport acceptance.
- Windows PAKE → Noise TCP: the native Windows path binds separate PAKE and Noise listeners to the selected LAN interface, validates the selected peer context and source IP, performs SPAKE2+ mutual confirmation, then uses the transcript-bound Noise handshake on the second TCP connection. A bounded source-IP admission limiter and bounded rejection of unselected Noise sources are present. The current PAKE context binds the two device IDs, workspace, establishment and membership frontier; it does not bind the target P-256 public key or carry a target-key proof-of-possession challenge.
- Android native transport: the Capacitor `PakeCore` JNI bridge exposes native Noise TCP listener, connect, accept, send and receive operations. Native PAKE listener and socket handles are capped. JavaScript receives opaque handles and application payloads, never the PAKE shared secret or Noise PSK.
- Automated transport evidence: Windows loopback tests exercise PAKE on one TCP endpoint and Noise mutual key confirmation plus encrypted request/response on a second endpoint. Quality Checks [46676834321](https://github.com/Connacri/Appointment/actions/runs/46676834321) and Windows Native [46676833687](https://github.com/Connacri/Appointment/actions/runs/46676833687) passed on the recorded candidate. This is loopback/CI evidence only.
- Membership: Rust remains the only historical authorization evaluator. Windows CNG and Android Keystore event-signing providers exist. IndexedDB v18 has an evaluator-backed repository and the atomic `buildAndProvisionLocalMembershipGenesis` command, which commits the trusted anchor, Genesis event and derived projections in one strict transaction. Windows SQLite has the merged atomic `PmsDatabase::provision_trusted_membership_genesis` command. The admission envelope can carry a target public key and PAKE transcript hash, but the joiner's proof of possession of that target key is not currently exchanged or verified.
- **Application admission wiring (issue #57):** code-search on 2026-12-03 found no app-level call sites for `createBoundPakeInvite` or `buildAndAppendLocalMembershipEvent`; current references are their definitions and unit tests. Windows `serve_pake_invite` is called from the native server, but there is no completed Windows/Android user-facing admission path. Treat this as unimplemented, not as a working enrollment feature.
- Windows SQLite now has `PmsDatabase::provision_trusted_membership_genesis` on `main` (merged via PR #53). Source inspection confirms it validates the canonical owner Genesis against the external anchor and commits the anchor, immutable event, accepted registry projection and evaluator frontier in one SQLite transaction. The current-main CI/rollback regression status must still be verified on SHA `79fead8`; source presence alone is not a test result.
- The replication layer is further along than storage primitives: Android has `P2pNoiseReplicationTransport` and `runP2pNoiseReplicationSession`; Windows has `P2pNoiseReplicationConnection` with the same APPNSV02 sequential RPC contract. Both expose `get_page`, `apply_page`, `ack_page`, `get_frontier`, `get_range`, `apply_repair` and `ack_repair`. Live channel/membership are revalidated per request, inbound writes use membership-fenced transactions, and ACKs verify exact page/range event IDs. An in-memory two-peer test exercises the real replication engine and bidirectional anti-entropy repair without changing normal page cursors. This is protocol/session simulation, not physical device acceptance.
- No complete application workflow currently connects peer discovery, inviter UI approval, PAKE, signed admission, two-sided durable activation and the native transport on both platforms. The transport primitives must not be mistaken for production P2P.
- Physical acceptance remains NOT RUN. Windows↔Windows, Windows↔Android, Android↔Windows and Android↔Android must be tested on actual installed release candidates. Production remains `SINGLE_DEVICE`.

### Current next implementation order

1. Verify the merged Windows SQLite atomic Genesis command on current `main`: rollback, duplicate bootstrap rejection, scope checks, owner-key binding and close/reopen; rerun Windows Native CI on the exact current SHA.
2. Create one platform-neutral admission application contract. In addition to inviter/joiner device IDs, workspace, establishment, membership frontier, protocol version, target P-256 public key and exact PAKE transcript hash, require a fresh challenge signature from the joining key. The challenge must be domain-separated and bind every field; verify it before the inviter signs `admit_device`.
3. Wire Windows CNG and Android Keystore builders into the real establishment-creation and admission flows. Genesis must be created only by the owner-authorized establishment creation command; do not auto-adopt an existing event log.
4. Implement inviter approval and joiner acceptance as explicit state machines. The inviter atomically commits the signed `admit_device` event before sending the grant. The joiner independently verifies and durably commits the exact grant before either side enables shared business mutations.
5. Connect both platform UIs to the already-existing native PAKE/Noise TCP operations. No PIN, PAKE scalar, shared secret, PSK or private key may enter persistence, logs or UI state.
6. Wire the existing Windows/Android Noise RPC adapters and session engine into the actual GUI/native lifecycle. Preserve the existing sequential RPC contract, exact durable page/repair ACK checks and normal-cursor isolation. Add secure pairwise credential persistence or a documented fresh-PAKE reconnect policy, cancellation, teardown and physical fault tests.
7. Run shared Rust/Windows/Android signature and wire vectors, browser/WebView WASM runtime tests, fault-injection tests, then the physical hardware matrix. Keep `SINGLE_DEVICE` until every release gate passes.


## Verified implementation delta — 2026-11-30

Verified on source implementation `86cedf8793acea5fb65ba91f93c64f04c70edc98`; Quality Checks run [46323993692](https://github.com/Connacri/Appointment/actions/runs/46323993692) passed all 9 required jobs.

- The Rust membership envelope, external trusted Genesis anchor, bounded structural analyzer and deterministic historical membership evaluator now live in `pake-core/membership-core`, a `no_std + alloc` crate. `appointment-pake-core` re-exports the API for native callers.
- Windows SQLite membership persistence exists as a partial repository: anchor storage, canonical event log, equivocation evidence, rebuildable registry/conflict/evaluation projections, peer cursors, atomic inbound pages and local signed-event append.
- Quality Checks run [46323357461](https://github.com/Connacri/Appointment/actions/runs/46323357461) passed all 9 jobs, including workspace membership/PAKE tests, Clippy, `wasm32-unknown-unknown` compilation of the no_std membership core, Windows Native tests/Clippy and the TypeScript/build gates. The latest published release remains v1.2.70; no new release is implied by this source change.
- IndexedDB membership repository implementation now exists on PR #40. It provisions an external trusted anchor, appends locally signed canonical events, applies bounded inbound pages, retains equivocation evidence, rebuilds Rust-derived projections and advances peer cursors atomically. The existing business P2P event log and legacy topology registry remain separate and are not substitutes for signed membership storage. Issue #33 remains open for browser runtime/fault evidence and parity with Windows/Android.
- The Web/Android-WebView runtime reuses the Rust evaluator through the versioned WASM ABI; a separate TypeScript membership authorization engine is prohibited. The ABI export, lazy TypeScript loader/adapter, strict response decoder and repository invocation are implemented. CI verifies compilation and tests; physical browser/WebView runtime fault testing remains open.
- WASM separation is implemented: `appointment-membership-core` is a `no_std + alloc` crate re-exported by `pake-core`; the separate `membership-wasm` crate exposes only the bounded/versioned membership evaluator and canonical inspector. The SPAKE2+ runtime, OS entropy, clocks and persistence are excluded from this WASM target. The current Quality Checks run [46392054767](https://github.com/Connacri/Appointment/actions/runs/46392054767) passed both the no_std core and membership-WASM target checks. The lazy browser loader and Node Genesis fixture are implemented; a real browser/WebView runtime harness remains open under [issue #34](https://github.com/Connacri/Appointment/issues/34).

- Local membership append hardening on PR #40 head `901054bb2164fef76147bad29d5a3b35a50535ca`: local append now commits only when the Rust historical evaluator returns `accepted`. Pending, disputed, rejected and missing statuses abort before commit; idempotent replay succeeds only for an already accepted stored event. Regression tests cover all four outcomes. Quality Checks [46392054767](https://github.com/Connacri/Appointment/actions/runs/46392054767), Windows Native [46392054852](https://github.com/Connacri/Appointment/actions/runs/46392054852) and Android Native [46392054667](https://github.com/Connacri/Appointment/actions/runs/46392054667) all passed.
- Signed event construction slice on PR #40 head `14dd0b6a759d554059790272b0554706feec5fff`: the Rust/WASM builder computes the administrator-set digest, validates the draft, returns canonical signing bytes/event ID/required quorum and recovery challenge, then verifies attached administrator/recovery signatures before encoding. TypeScript has a strict versioned codec, thin adapter, signer orchestration and an Android Keystore identity adapter with explicit provisioning/read/sign separation. The builder is not an authorization grant or persistence API; repositories must still evaluate the complete history and commit only `accepted` events. Quality Checks [46394274302](https://github.com/Connacri/Appointment/actions/runs/46394274302), Windows Native [46394274288](https://github.com/Connacri/Appointment/actions/runs/46394274288) and Android Native [46394274293](https://github.com/Connacri/Appointment/actions/runs/46394274293) all passed.
- On PR #40 head `49fb7dc5fbda75df5243c7734a2a1f3a389cd1b2`, Windows CNG signing is connected to `windows-native/src/membership_event_builder.rs`; the Windows builder creates canonical signed Genesis/events and validates the separate recovery-key proof. Android Keystore is connected to the TypeScript `buildSignedMembershipEvent` signer orchestration. Quality Checks [46396120209](https://github.com/Connacri/Appointment/actions/runs/46396120209), Windows Native [46396119943](https://github.com/Connacri/Appointment/actions/runs/46396119943) and Android Native [46396119897](https://github.com/Connacri/Appointment/actions/runs/46396119897) all passed on that exact head. These are verified component-level paths only; real establishment bootstrap and PAKE admission remain open.
- Keep `SINGLE_DEVICE` as the only production-enabled mode. Windows CNG is now connected to the native Rust signed-event builder; Android Keystore is connected to the TypeScript signer orchestration. These are event-construction components, not an end-to-end enrollment workflow. Establishment bootstrap, PAKE-bound admission, authenticated transport, durable ACK/retry/anti-entropy and business-event replication remain open.


## Verified implementation delta — 2026-11-30 — signed membership replication fence

On PR #44 head `9334ef2c51c8853bcef28485b2f36a23aefea440` (CI pending at the time of this note):

- Replication sessions now carry separate local and remote signed-membership device IDs. They are not inferred from the LAN/P2P node IDs.
- The default session authorizer reads the local and remote device rows plus the membership evaluation revision from the IndexedDB membership repository in one readonly transaction. Both devices must be active. The remote public-key fingerprint is derived from the persisted membership public key; it is not trusted from the session claim.
- Inbound business-page apply now includes `membershipEvaluationState` and `membershipRegistry` in the same strict IndexedDB transaction as event append, projections, conflicts and peer cursor. It requires the exact signed-membership revision and both endpoint records to remain active before writes proceed.
- Before opening that write transaction, the receiver verifies the supplied remote key fingerprint against the signed membership projection. The write transaction then rechecks the monotonic membership revision and active records, so a concurrent revocation/key change cannot pass the transaction fence.
- Lost-ACK replay verification now rechecks the same signed-membership revision, both active endpoint records and the public-key fingerprint before acknowledging an exact previously committed page.
- The legacy local topology registry remains a supplementary fail-closed fence. It is not treated as the cryptographic trust root.

This closes the prior gap where the inbound transaction checked only the local `DeviceRegistry` while `membershipEpoch` was not tied to the signed membership evaluator. It does **not** implement a Noise/TLS transport, PAKE admission workflow, platform session-to-membership identity binding, anti-entropy, or physical-device acceptance. The transport must still prove that its authenticated peer key is the key whose fingerprint is passed to this repository boundary. Keep production `SINGLE_DEVICE`; do not infer multi-device readiness from this repository-level fence. CI and review are pending for this head.

## Verified implementation delta — 2026-12-01 — live-session and membership fence

On PR #44 candidate `4512a25e361bfabf7ec3c2aeb6b6498f03e49e88`:

- The transport contract now requires a live-channel binding verifier. The binding must match session ID, P2P peer ID, local and remote signed-membership device IDs, workspace, establishment, protocol version, membership epoch and the remote membership-key fingerprint. A transcript hash is required as channel evidence.
- The replication orchestrator no longer falls back to the IndexedDB membership authorizer. A caller must supply the authoritative signed-membership authorization implementation; missing authorization fails closed.
- The orchestrator revalidates both the live channel and signed membership before each page, after outbound send, after inbound receive, after durable inbound commit and before acknowledging a replayed page. Revocation or channel loss during network I/O therefore prevents the subsequent local ACK or inbound mutation.
- Regression tests cover mismatched channel identity before storage access, verification at each I/O boundary, revocation during outbound send and revocation during inbound receive.
- Quality Checks run [46534392200](https://github.com/Connacri/Appointment/actions/runs/46534392200) passed all required jobs on this exact commit: TypeScript, regression, production build, Android JNI, Rust PAKE, Windows SQLite/P2P tests and Clippy, data-contract validation and P2P mutation-boundary checks. Android Native run [46534392262](https://github.com/Connacri/Appointment/actions/runs/46534392262) also passed Android unit tests and debug APK compilation.

This is a fail-closed orchestration contract and CI-verified regression coverage, **not** a deployed authenticated transport. `verifyAuthenticatedChannel` remains an adapter boundary: no production TLS 1.3/Noise socket implementation currently supplies a cryptographically verified binding, and no complete PAKE-to-membership-admission workflow is wired across Windows and Android. Anti-entropy/missing-range repair and physical hardware acceptance also remain open. Keep production `SINGLE_DEVICE`; PR #44 is merged as non-production replication infrastructure, not as a completed authenticated transport.

## Verified implementation delta — 2026-12-01 — anti-entropy storage primitives

On branch `feat/p2p-noise-transport-core`:

- Added a bounded anti-entropy planner that computes missing origin-sequence ranges in chunks of at most 500 events and at most 16 ranges per pass. It reports remaining work rather than attempting an unbounded catch-up.
- The planner deliberately consumes a **contiguous stored-event prefix**, not the vector-clock maximum. A received event can carry causal knowledge of a predecessor that is not yet stored; treating the vector-clock component as an availability watermark would hide that gap.
- IndexedDB now exposes a contiguous-prefix scan over the `workspaceNodeSequence` index and an exact range reader. Both enforce workspace/origin scope, sequence continuity, a 100,000-row scan ceiling, a 500-event range ceiling and the 4 MiB batch ceiling.
- Windows SQLite now exposes the equivalent contiguous-prefix and exact-range reads over `p2p_events`, with the same scan, range and byte limits. Regression tests include a deliberately deleted middle event while the vector clock still reports the later sequence.
- TypeScript planner tests cover empty repair, multi-range chunking, bounded/truncated catch-up, invalid frontiers, wrong scope and sequence gaps. Cross-adapter source-contract tests assert the IndexedDB/SQLite range boundaries.

**Scope limitation:** this is the storage and planning foundation only. It does not yet exchange anti-entropy summaries over a live authenticated channel, apply repaired ranges transactionally, or reconcile ACK/cursor state for repair pages. It must not be described as completed anti-entropy or production replication. The production transport adapter, end-to-end PAKE admission and physical acceptance remain open; production stays `SINGLE_DEVICE`.

## Product and architecture decisions

- Default installation mode is `SINGLE_DEVICE`. The device operates locally without requiring a peer or cloud coordinator.
- When another installation is discovered, the existing authorized device may initiate an explicit enrollment invitation. Discovery alone never changes membership or mutation permissions.
- Enrollment uses a one-time, ten-digit ASCII PIN with a short expiry and bounded failed attempts. The joining device must prove PIN knowledge through SPAKE2+ and receive an explicit signed admission grant before becoming an active member.
- After durable membership admission, the deployment may transition to `MULTI_DEVICE`. No permanent or temporary coordinator is required for normal LAN replication.
- Windows native and Android native are the first-class P2P participants. Browser-only builds cannot use raw UDP multicast; browser participation requires a separately designed authenticated browser transport.
- SQLite remains the Windows native database. IndexedDB remains the browser/Android web-runtime database where applicable. Supabase is an independent remote replica/sync target, never the LAN coordinator.
- No database-engine replacement is authorized by this plan.

## Verified implementation baseline

The following are repository implementations, not production-readiness claims:

1. A transport-neutral TypeScript P2P event envelope with per-node sequence numbers and vector clocks.
2. Event validation, deterministic set-union merge, duplicate-ID/equivocation rejection and causal-frontier conflict detection.
3. A Rust PAKE core crate implementing the P-256 SPAKE2+ flow and RFC 9383 Appendix C.1 test-vector coverage.
4. A ten-digit invitation generator and in-memory expiry/attempt guard in TypeScript. This is not yet wired to the Rust PAKE core.
5. A device-topology contract with explicit `SINGLE_DEVICE` / `MULTI_DEVICE` modes and fail-closed mutation availability.
6. Native IPv4 multicast presence discovery on Windows and Android. It announces presence only; it does not authenticate, pair, transport or replicate data.
7. Booking overlap/conflict detection and durable conflict registries have implementation slices in IndexedDB and native SQLite. Native transactional resolution and split-page causal reconstruction now exist; physical cross-platform convergence remains unverified.
8. The shared Rust `pake-core` implements canonical signed membership-event encoding/decoding, P-256 signature verification, admin-set digest checks, quorum/recovery proofs, an external trusted Genesis anchor, a bounded structural DAG analyzer and a pure deterministic historical membership evaluator. It is still not a production membership service.
9. Windows links the shared PAKE core and has a partial durable SQLite membership repository. PR #40 adds the IndexedDB membership repository (trusted anchor, inbound pages, local signed append, event/equivocation log, projections and cursors), Rust/WASM evaluator ABI, lazy browser loader and strict TypeScript codec/adapter. Windows CNG is integrated into a native signed-event builder; Android Keystore is integrated through the TypeScript signer orchestration. Local append now requires an accepted Rust evaluation. Browser/WebView runtime conformance, native repository parity, real establishment bootstrap, PAKE-bound admission and user-facing enrollment orchestration remain incomplete.

## Mandatory physical acceptance gate

The execution matrix is maintained in [P2P_PHYSICAL_ACCEPTANCE.md](P2P_PHYSICAL_ACCEPTANCE.md). It is deliberately marked NOT RUN until evidence is collected from actual Windows and Android hardware. Required platform combinations are Windows↔Windows, Windows inviter↔Android joiner, Android inviter↔Windows joiner and Android↔Android. The matrix includes PIN/admission negatives, authenticated-channel key binding, page/ACK replay, revocation during open sessions, network partitions, crash/restart, anti-entropy, and PMS reservation/stock invariants.

Do not count CI, emulators, a successful APK build or simulated transports as physical acceptance. The exact release candidate commit and signing identity must be tested. Every test requires sanitized evidence from both endpoints. No waiver is permitted for unresolved critical/high security findings. Until the full matrix and independent review pass, keep production `SINGLE_DEVICE`. PR #44 is already merged under a merge-only physical-test waiver; this does not waive production acceptance.

## Critical gaps — do not mark production-ready

- **End-to-end enrollment is incomplete.** Native PAKE primitives and a Windows PAKE→Noise TCP path exist, but the complete application workflow from discovery selection and explicit inviter approval through signed `admit_device`, joiner verification and two-sided durable activation is not wired end to end.
- **Windows/Android platform parity is incomplete.** Android exposes native Noise TCP operations but the full app-level state machine is not wired. Windows SQLite atomic Genesis bootstrap is merged on `main`; exact-current-SHA CI verification and complete two-sided admission remain open.
- **Transport is not production-accepted.** Windows loopback PAKE→Noise tests are automated evidence, not physical LAN interoperability. The Android socket bridge has no complete physical cross-platform acceptance record. Source-IP filtering is not peer authentication; Noise and signed membership remain mandatory.
- **Production session lifecycle is incomplete.** The Windows and Android APPNSV02 RPC adapters, durable page/repair ACK checks and in-memory anti-entropy convergence test exist. The Windows GUI accept worker and Android pairing UX are not wired; persistent pairwise credentials, reconnect/teardown, live app-level pairing/admission and physical fault recovery remain open.
- **Business-event convergence is not verified.** Every critical command must atomically commit business projection, immutable event, sequence, Outbox/tombstone and conflict metadata. Inbound apply must atomically commit event, projection/conflict and durable cursor/receipt. Booking, stock and financial rules must run on both local and inbound paths.
- **Cross-platform membership/runtime parity remains gated.** Browser/WebView WASM runtime/fault testing, WebCrypto non-extractable key policy, shared Rust/Android/Windows signature vectors, native persistence parity, recovery/checkpointing and revocation/key-rotation workflows remain open.
- **Physical acceptance and independent review are outstanding.** HW-01..HW-04, PIN/admission negatives, network partitions, crash/restart, replay, anti-entropy, business invariants and independent cryptographic review remain release gates.
- Production `MULTI_DEVICE` must remain fail-closed. Do not advertise P2P multi-device as available until all gates pass.

## Required state machine

```text
Install
  -> initialize local database and stable local device identity
  -> SINGLE_DEVICE local operation
  -> discover untrusted peer presence
  -> authorized inviter explicitly creates short-lived invitation
  -> joining device enters ten-digit PIN
  -> SPAKE2+ mutual key confirmation
  -> inviter approves requested role and scope
  -> signed admission grant is durably committed
  -> membership epoch advances
  -> MULTI_DEVICE replication becomes eligible
```

Any failure before durable admission leaves the joining installation untrusted and unable to mutate shared data. Restart, expiry, cancellation, lockout, revocation or scope mismatch invalidates the relevant enrollment session. A successful PAKE exchange alone does not grant membership.

## Delivery phases and acceptance criteria

### Phase 0 — repository contract and audit

- Re-read current `main` and inspect the CRUD/data-contract matrix before every implementation slice.
- Keep the data-contract and P2P mutation-boundary CI checks green.
- Correct documentation ownership: implementation plans, data contracts and source code must not be stored under misleading filenames.
- Maintain a durable project register with status, evidence, risks and next action.

Acceptance: every supported entity has a documented local mutation, event, inbound projection, cloud path, migration and test contract.

### Phase 1 — enrollment and device trust

- Keep the existing Windows direct-Rust and Android JNI/Capacitor PAKE bridges bounded; complete the user-facing inviter/joiner orchestration without exposing PIN-derived secrets or session keys to JavaScript.
- Keep PIN, KDF intermediates, verifier secrets and session keys inside Rust-owned zeroizing memory.
- Benchmark Argon2id on the slowest supported Android hardware.
- Windows CNG and Android Keystore P-256 non-exportable signing primitives are implemented with explicit provisioning/read/sign separation. The Android identity adapter and Rust/TypeScript event builder exist, and Windows has a native Rust CNG event builder with Genesis/recovery tests. Remaining: WebCrypto provider policy, wiring the Windows builder into the Win32/SQLite flow and the Android builder into Capacitor/IndexedDB, shared Rust/Android/Windows signature vectors and physical-device instrumentation.
- Preserve the implemented pure Rust membership evaluator as the single authorization policy. Extraction into `appointment-membership-core` (`no_std + alloc`), native API re-exports, bounded/versioned wasm-bindgen ABI, native wire-conformance fixture and WASM target compilation are complete and CI-verified. The lazy TypeScript loader, strict request/response codec, thin evaluator adapter and production WASM generation pipeline are implemented. Next execute the lazy loader through an actual browser/WebView harness; the shared signed Genesis fixture now passes through the generated WASM module in Node. Do not compile the PAKE runtime into this WASM target and do not create a TypeScript shadow evaluator. Track in [issue #34](https://github.com/Connacri/Appointment/issues/34).
- The IndexedDB membership repository and atomic anchor/event/equivocation, projection, conflict and peer-cursor transaction are implemented on PR #40. Remaining issue #33 acceptance evidence: browser/WebView runtime and fault testing, crash/concurrency tests, and parity against the Windows SQLite repository.
- Bind the PAKE transcript hash and target device public key to the signed admission event; inviter and joiner must durably commit the same verified grant before activation.
- Add restart-safe attempt/rate limiting without persisting the PIN.

Acceptance: Windows↔Android pairing succeeds with the same protocol vectors; wrong PIN, replay, expired invite, duplicate admission, revoked device, altered scope, stale epoch and interrupted admission are rejected safely.

### Phase 2 — SQLite/IndexedDB atomic mutation boundary

For each local command, commit all required records in one database transaction:
- business projection;
- immutable origin event and sequence allocation;
- outbox/tombstone;
- conflict metadata and any dependent projection changes.

For inbound replication, commit:
- validated event and deduplication key;
- projection or durable conflict;
- peer cursor / durable receipt;
- derived indexes and invariant results.

Never ACK before the transaction commits. Retrying the same event must be idempotent. A crash must leave either the full transaction or none of it.

Acceptance: fault-injection tests at every write boundary, duplicate delivery, lost ACK, process kill, database reopen and migration rollback show no partial commit or data loss.

### Phase 3 — authenticated peer transport and replication

- Select a reviewed Noise protocol/ciphersuite and bind peer identity, protocol version, membership epoch and workspace scope into the handshake.
- Add bounded framing, timeouts, backpressure, connection limits and cancellation.
- Exchange event pages and durable cursors; request missing sequence ranges.
- Implement anti-entropy summaries/checkpoints, reconnect recovery and controlled relay.
- Detect node equivocation and reject event-ID reuse with different content.
- Preserve concurrent causal maxima; do not silently apply last-write-wins to critical business records.

Acceptance: convergence is deterministic under duplicate, reordered, delayed and missing messages; network partitions and restart recover without event loss or unbounded echo.

### Phase 4 — domain invariants and conflict resolution

- Enforce booking overlap across distinct booking IDs and resources.
- Keep conflict records separate from per-record causal conflicts.
- Reconcile stock from immutable movement ledgers.
- Keep invoice numbering and other globally exclusive operations provisional offline unless preallocated escrow rights are available.
- Require explicit, auditable resolution events for incompatible critical changes.
- Maintain equivalent behavior in TypeScript and Rust adapters.

Acceptance: domain invariants run for both local commands and inbound events, with parity tests and durable resolution history.

### Phase 5 — independent Supabase synchronization

- Keep cloud push/pull independent from LAN peer sessions.
- Use idempotency keys, origin/provenance and loop prevention.
- Persist separate cloud and peer cursors/ACKs.
- Ensure cloud outage does not block LAN replication and LAN outage does not block local persistence.
- Never report cloud confirmation before the cloud transaction commits.

Acceptance: cloud outage, LAN outage, simultaneous recovery and lost cloud ACK do not duplicate or lose committed business operations.

### Phase 6 — release validation

Required topology matrix:
- Windows ↔ Windows;
- Windows ↔ Android;
- Android ↔ Android;
- three or more peers with relay;
- Supabase online/offline independently.

Required fault matrix:
- Wi-Fi isolation and VLAN changes;
- packet loss, duplication, reordering and delay;
- abrupt process termination during send/receive/commit;
- device restart and database reopen;
- stale membership epoch and revocation during partition;
- clock skew and timezone changes;
- corrupted, oversized and malicious protocol frames;
- backup/restore and schema migration.

Release gate: all automated checks pass, physical-device evidence is recorded, security review is complete, and no unresolved data-loss or authorization bypass exists. Until then, production P2P stays disabled.

## Current next action

The current `main` baseline has the Windows PAKE→Noise TCP path, Android native Noise socket operations, Windows CNG and Android Keystore signing providers, Rust historical membership evaluation, IndexedDB v18 membership storage, atomic Genesis provisioning on both IndexedDB and Windows SQLite, and the APPNSV02 replication/anti-entropy primitives.

The immediate implementation work is the platform-neutral PAKE-bound signed-admission command and its two-sided durable state machine. It must bind the exact PAKE transcript hash, joining device public key and proof of possession, inviter/joiner device IDs, workspace, establishment, protocol version and membership frontier. The inviter must persist the signed `admit_device` event before sending the grant; the joiner must independently verify and persist that exact grant before activation. Do not start business replication before both endpoints have durably accepted the same signed membership event. Then wire the native Noise channels into the Windows/Android application lifecycle, durable ACK/retry and anti-entropy repair.

The transport and membership source changes are not physical acceptance. Keep production `SINGLE_DEVICE` until the full matrix in [P2P_PHYSICAL_ACCEPTANCE.md](P2P_PHYSICAL_ACCEPTANCE.md), independent security review and release evidence are complete.

## Evidence and status discipline

Every status change must cite a commit, test name/result, CI run or reproducible device-test record. A source file or passing unit test alone does not prove end-to-end behavior. Update this plan only after inspecting the current `main` state; never infer completion from historical notes.

---


## Verified implementation delta — 2026-12-01 (PAKE → Noise TCP admission)

- Windows now exposes an explicit-interface listener-pair binder for PAKE and Noise, with independent ephemeral TCP ports on the same IPv4 LAN interface.
- The inviter path validates the selected discovery IP, PAKE context (joining/inviting device IDs, workspace, establishment and membership frontier), and role-ordered Noise binding. It completes PAKE confirmation, derives the transcript-bound Noise handshake, accepts a second TCP connection from the same selected IP, verifies the authenticated node identity, then constructs the replication worker.
- The joiner path validates both LAN endpoints and their shared IP / distinct ports, completes PAKE, consumes the one-time session key into the Noise initiator handshake, and constructs the replication adapter only after the SQLite membership anchor, frontier, active registry entries and key fingerprints validate.
- Added process-local source-IP throttling (10 admission attempts per 10-minute window, bounded to 128 tracked sources) in addition to the PAKE invitation's independent five-attempt budget and existing handle TTL/capacity bounds.
- Added a loopback integration test that runs the real PAKE exchange over one TCP endpoint and the Noise mutual key-confirmation / encrypted message exchange over a second TCP endpoint. This is an automated local integration test, not physical LAN interoperability evidence.
- Quality Checks, Windows Native, Web Deploy and Production Release passed on the pre-release source candidate e70709b8e6e4601cf0881c672513f53bcb29a994; release automation then created version commit d078d24d92230d287d76aab4cfef926666904380 (v1.2.99). The source change in this section is present on current main; subsequent changes require fresh CI.
- Not yet wired to the Windows UI/discovery approval workflow or Android native UI. No signed membership admission event is created by PAKE itself. Physical Windows↔Android acceptance remains NOT RUN and production remains SINGLE_DEVICE.



## 2026-12-01 — admission hardening and source filtering

Implemented directly on `main`:

- Windows PAKE admission now has a process-local per-source-IP budget of 10 attempts per 10-minute window, with a hard cap of 128 tracked source addresses. Expired entries are purged before capacity checks; a full limiter fails closed. The invite's independent five-attempt PAKE budget and bounded handle lifetime remain in force.
- The Windows Noise acceptor no longer aborts the selected invitation on the first connection from an unrelated LAN address. It rejects and closes up to seven unselected-source connections, keeps one absolute accept deadline, and only starts the Noise handshake after accepting the expected discovery source IP.
- Android `PakeCorePlugin` now caps concurrent PAKE listener handles at 4 and PAKE socket handles at 16. Registration is synchronized so concurrent plugin calls cannot exceed either limit. Existing `handleOnDestroy` cleanup closes all tracked PAKE sockets and listeners.
- These controls bound native socket/handle growth and reduce off-path LAN connection interference. They do not authenticate discovery packets, prevent an attacker sharing the selected source IP from causing denial of service, or replace PAKE/Noise/membership verification.
- Quality Checks, Windows Native, Web Deploy and Production Release are being rerun on the current source after these changes. The previous candidate `968edb06aefb2d749ed29b3c7dae14ac878bb850` passed Quality Checks and Web Deploy and was released as v1.3.0 before the Android handle caps and Noise source-filter correction.
- Physical Windows↔Android acceptance remains NOT RUN. The listener/accept APIs are not yet wired into a complete Win32 pairing/approval UI, and no PAKE operation itself creates signed membership admission. Keep production `SINGLE_DEVICE`.

## Architecture and implementation history recovered from the former mixed data-contract document

The following sections preserve the previous P2P architecture, implementation evidence and deployment-topology policy. They are separated from the normative data contract so that future data changes do not require navigating P2P project history.

## Objective

Deliver decentralized, offline-first replication between Appointment Windows and Android
installations, with Web participation where browser security permits it. Keep the existing
SQLite (Windows) and IndexedDB (Web/Android) storage engines. Supabase remains an
independent remote replica/backup and must never act as a LAN coordinator.

No database-engine replacement is planned. ObjectBox and FyroDB are out of scope.

## Target architecture

1. **Discovery:** retain UDP multicast presence discovery on Windows and Android. Discovery
   is untrusted metadata, not identity or authorization.
2. **Pairing and trust:** explicit device pairing, workspace membership approval, device
   revocation, key rotation and a durable trust store. Never infer workspace access from
   a multicast announcement.
3. **Secure transport:** authenticated encrypted peer channels (mTLS or equivalent) with
   bounded framing, protocol negotiation, timeouts, backpressure and reconnect. Sign
   immutable events at origin so relayed events remain attributable to their author.
4. **Replication session:** exchange workspace-scoped event pages; persist received events,
   projections/conflict records and peer cursors atomically; send a durable-receipt ACK only
   after commit. ACK means durable receipt, not business conflict resolution.
5. **Anti-entropy:** compare vector-clock summaries/checkpoints, request missing ranges,
   recover interrupted sessions and relay events to other authorized peers. Avoid unbounded
   event echo and define compaction only after every retained replica has crossed a checkpoint.
6. **Domain invariant engine:** run cross-record rules in the same transaction as inbound
   projection. Store domain conflicts separately from per-record causal frontiers.
7. **Persistence adapters:** retain SQLite and IndexedDB but enforce the same event schema,
   entity registry, limits, invariants and conformance tests.
8. **Supabase adapter:** independent push/pull with idempotent ACKs, origin/provenance and
   loop prevention. Cloud outage must not stop LAN replication.
9. **Web participation:** browsers cannot open arbitrary UDP/TCP sockets. Use a
   browser-compatible WebRTC/WebSocket path or a local companion transport. A companion
   must not become a database server or coordinator.

## Delivery sequence

### Phase 0 — contract and audit
- Revalidate current `main` before each change.
- Maintain the CRUD matrix across UI command, repository, transaction, event, inbound
  projection, Supabase path, migration and tests.
- Keep the data-contract gate and P2P mutation-boundary CI gate green.
- Establish a versioned entity registry and a cross-platform protocol conformance suite.

### Phase 1 — complete local mutation boundaries

Progress (2026-11-26): the P2P registry (13 entities) is separate from the 11-entity
Supabase Outbox. AppContext now queues tasks, stock items/movements, suppliers, purchase
orders, staff and establishment profiles into generic IndexedDB workspace projections,
Outbox and P2P events. Startup restores those projections. Supabase schema/repositories,
soft-delete tombstones and sync dispatch are present for those entities. Stock movement
and stock balance updates are atomic on PostgreSQL via apply_stock_movement.

This is not complete: UI enqueue calls remain fire-and-forget, local P2P identity still
requires an active Supabase workspace, remote delete propagation and multi-device tests
remain incomplete. Invoice and dynamic rates remain excluded from cloud Outbox.

Remaining work:
- Migrate tasks, stock items, stock movements, suppliers, purchase orders, invoices,
  dynamic rates, staff and establishment profile away from direct localStorage business
  persistence.
- Preserve every existing ID, timestamp, owner/workspace scope and unknown field.
- Use idempotent, resumable migration with backup/checksum verification; never clear legacy
  data before the new copy is verified.
- Route every Create/Update/Delete through typed repositories. Reads must hydrate from the
  same canonical stores.
- Ensure each local transaction commits projection + version + Outbox + tombstone + P2P
  event, or commits none of them.

### Phase 2 — critical domain invariants
- Add reservation overlap detection across different booking IDs and resources.
- Add immutable stock movement ledger and derived balance reconciliation.
- Define invoice draft/final numbering and payment settlement states.
- Add a durable domain-conflict registry and user-facing resolution workflow.
- Test each invariant on local commands and inbound P2P application.

### Phase 2 progress — cross-device booking overlap detection (2026-11-26)

The pure P2P detector groups immutable booking events by booking ID, retains each
booking's causal frontier, and compares different IDs sharing a resource. It applies the
cancelled-status rule, hotel time defaults and symmetric ten-minute turnover. Wall-clock
comparison is independent of the host operating-system timezone.

IndexedDB schema v13 adds the durable `p2pBookingConflicts` registry; schema v14 adds a
`workspaceResource` index so inbound scans are scoped to affected rooms. Newly detected
snapshots are committed with inbound event/projection/frontier changes and the peer cursor
in one strict transaction. The paginated read API and regression tests cover different
booking IDs, distinct rooms, cancellation, turnover, stale causal versions and stable IDs.

The Windows Rust detector has matching booking fields, causal-frontier selection, date
rules, hotel defaults, turnover, stable identifiers and supersession logic. Native SQLite
now has an additive schema-v10 `p2p_booking_conflicts` registry. During inbound booking
batches, the adapter scopes event-history reads to affected resources, detects overlaps,
persists snapshots, marks obsolete pending snapshots superseded and advances the peer
cursor in the same SQLite transaction. A workspace-scoped, bounded read API exposes the
snapshots. Native tests cover durable persistence across reopen, supersession and rollback
of events, projections and peer cursor when conflict persistence fails.

Still outstanding: native conflict-resolution parity (including immutable
`booking_conflict` resolution events and booking cancellation effects), user-facing
resolution UI, authenticated pairing/revocation, live Windows↔Android transport,
anti-entropy and physical multi-device restart tests. This implementation slice is not a
P2P production-gate pass and must not be described as production-ready.

Additional progress: explicit decisions are now recorded as immutable `booking_conflict`
P2P events. A `keep_booking` decision cancels the losing booking; `reject_both` cancels
both. Each cancellation is committed to the local booking projection, workspace projection,
cloud Outbox and P2P event log in the same strict IndexedDB transaction. The resolution
event references both source event IDs and every cancellation event ID. Receiving peers
accept the resolution only after the cancellation events are present in the current booking
frontiers and the resolution vector clock causally includes those events. Pending conflicts
are rechecked after subsequent inbound batches, so out-of-order resolution delivery remains
pending until its prerequisites arrive. A pending snapshot is marked `superseded` (without deleting source events) when a causally newer booking frontier replaces either source event and the overlap no longer exists; an active overlap remains pending.

Not yet implemented: a user-facing conflict-resolution UI, Windows SQLite conflict registry
and resolution parity, authenticated pairing/revocation, live Windows↔Android transport,
anti-entropy, and physical multi-device restart tests. This slice is not a release gate pass
and must not be described as production-ready.

### Phase 3 — Windows ↔ Android secure transport
- Implement explicit pairing, authentication, event origin signatures and workspace
  authorization.
- Implement bounded paginated event exchange, durable ACK, reconnect and backpressure.
- Keep discovery and transport state separate in the UI.
- Never report synchronization from discovery presence alone.

### Phase 4 — anti-entropy and Web
- Add missing-range repair, checkpoints, event retention and crash recovery.
- Add browser-compatible peer connectivity or a local companion path.
- Verify Android/Windows/Web protocol conformance.

### Phase 5 — independent Supabase replication
- Progress: additive tables, RLS, generated types, Realtime, repositories and push/pull/delete
  dispatch are implemented for tasks, stock items/movements, suppliers, purchase orders,
  staff and establishment profiles. Invoice and dynamic-rate sync are deliberately blocked
  pending transaction-safe/conflict-aware contracts.
- Complete schema/RLS/repository/push/pull/delete coverage for approved shared entities.
- Preserve P2P origin metadata and prevent cloud-to-peer-to-cloud echo loops.
- Test cloud offline/online transitions independently of LAN sessions.

### Phase 6 — production verification
- Multi-device Windows/Android tests on a real LAN.
- Partition, packet loss, duplicate/reordered delivery, process kill, reboot and disk-full tests.
- Concurrent same-room booking, same-stock consumption, invoice-number and payment tests.
- Workspace isolation, unauthorized peer, revoked peer, forged event and replay tests.
- Backup/restore and tombstone/checkpoint drills.
- Demonstrate deterministic convergence and explicit conflict preservation before enabling
  business replication by default.

## Release gates

P2P production remains disabled until all are true:

- Every shared CRUD operation is repository-backed and transactionally evented.
- Every supported entity has an inbound projection and tested parent/child integrity.
- Windows and Android authenticate peers and authorize workspaces.
- Event origin authenticity, replay protection and bounded payload validation are verified.
- Peer cursor ACKs are durable and crash-safe.
- Anti-entropy repairs missing events without loops or data loss.
- Critical domain conflicts are persisted and resolvable.
- Supabase is independent of LAN replication.
- Multi-device integration tests demonstrate convergence under partitions and recovery.
- UI distinguishes local, provisional, durably received, conflicted and reconciled states.

Never claim P2P operational based only on discovery, unit tests, a successful build or a
successful event append.


### Phase 3 progress — durable outbound pages (2026-11-26)

IndexedDB schema v11 introduced a durable outbound queue and per-peer ACK cursors.
Schema v12 restricts that queue to events authored by the local node and removes any
third-party events left by the earlier relay prototype. Inbound events are committed to
the event log, projection/conflict state and inbound peer cursor, but are not queued for
outbound delivery. Until immutable origin signatures are implemented, a peer may submit
only events whose nodeId matches its authenticated peer ID. Multi-hop relay is disabled;
each device sends its own events directly to its peers. Queue compaction remains disabled
until trusted peer membership and revocation are implemented. This is a persistence/
protocol layer, not a live network transport.


### Windows SQLite outbound relay and ACK contract

Windows SQLite implements the same per-peer outbound cursor contract as IndexedDB.
The append-only `p2p_events.local_order` log is the relay queue; a schema-v8
`p2p_peer_acks` table stores the current durable cursor and exact offered cursor.
Outbound pages are bounded to 1–500 events. ACKs are accepted only for the exact page
previously offered and only when the cursor identifies an event in the same workspace.
Inbound peer cursors remain separate from outbound ACK cursors. Received events remain
in the append-only event log for local reconciliation but are excluded from outbound pages
until end-to-end event-origin signatures are available.

The Windows SQLite schema-v8 outbound relay implementation uses the same exact-offer ACK rule as IndexedDB; its native regression test covers pagination, stale ACK rejection, and workspace isolation.


P2P inbound and outbound pages are also byte-bounded: a maximum of 500 events and 4 MiB of serialized envelopes per batch/page, with a 1 MiB per-event ceiling. The page reader stops before the next event would exceed the byte budget and leaves that event for the next cursor page. This bounds memory, transaction duration and network framing independently of event count.

The Windows SQLite regression suite additionally verifies that a page containing large event payloads stops before exceeding the 4 MiB serialized-byte budget, while preserving the next event for a subsequent page.

The Windows schema migration regression now asserts schema version 8 and verifies that `p2p_peer_acks` is present alongside the v7 inbound cursor and record-frontier tables.

IndexedDB schema v12 removes non-local events from any queue created by the earlier relay prototype. The SQLite outbound page API also requires the local node ID and skips events authored by other nodes. Multi-hop relay remains disabled until immutable event-origin signatures and verification are in place.

The SQLite page scanner uses a bounded indexed query and skips non-origin events without serializing them into the outbound frame; the cursor advances across skipped rows and stops at the next local-origin event when a page limit is reached.

Windows inbound SQLite pages now enforce the same origin and framing rules as IndexedDB: every event nodeId must equal the authenticated peer ID, each event is at most 1 MiB, and the full page is at most 4 MiB. The batch is rejected before opening the persistence transaction if any of these checks fail.

Regression coverage includes a forged-origin batch: a sender identified as node-b cannot append a node-c event or advance node-b's inbound cursor.

The SQLite inbound-origin regression verifies that a node-b transport session cannot submit a node-c event and that the failed batch leaves both the event log and node-b inbound cursor unchanged.

Windows SQLite schema v9 adds a covering workspace/node/local-order index. Outbound pages query only rows whose persisted node_id matches the local installation identity, so foreign-origin events are excluded by the database query rather than scanned and skipped. This avoids empty cursor-advance pages and keeps per-peer resume cursors aligned with the last locally authored event actually sent.

The outbound paging regression also includes a foreign-origin event in the same workspace and verifies that a node-a page contains only node-a events.

The general SQLite event-log inspection API remains workspace-wide and includes all origins; only the peer-specific outbound page API filters by the local node identity. The workspace event history must not be narrowed by transport-specific sender filtering.

Regression coverage retains a workspace-wide event-log reader while restricting the outbound page query to the authenticated local origin.

## Deployment topology and mutation availability policy

The default topology is automatic and starts in `SINGLE_DEVICE`. The first authenticated
owner setup registers the current installation as the only active local device; it must not
require the operator to choose a topology manually.

When LAN discovery reports another Appointment installation, the runtime immediately enters
`MULTI_DEVICE_PENDING` and starts authenticated peer identification/pairing. This is a
runtime safety state, not yet a trusted registry transition: a UDP announcement alone must
never add a device to the registry or grant it mutation rights. Shared business mutations
pause while the candidate is verified and pairing is resolved, preventing two installations
from continuing as independent single-device authorities.

After successful mutual authentication, establishment/workspace verification and explicit
pairing approval, the versioned registry advances to `MULTI_DEVICE` and P2P replication is
enabled for the authorized peers. The joining user enters a cryptographically random,
one-time 10-digit PIN displayed by the already authenticated inviter. The PIN is scoped to
the pending invite, expires after 5 minutes by default, is invalidated after success/cancel/
expiry or 5 failed attempts, and is never broadcast or stored in plaintext. Pairing must use
a reviewed PAKE (SPAKE2+ / OPAQUE) plus device-key proof; the PIN is not a transport key or
long-term credential. The inviter must confirm the displayed joining-device fingerprint
before signing an enrollment grant. Registry membership is persisted atomically before
success is shown and before P2P replication starts. If the candidate is rejected or proven
unrelated, the runtime may return to `LOCAL_SINGLE_DEVICE` only after the rejection is
durably recorded and the current installation's single-device registry is revalidated.

Peer disappearance, heartbeat timeout, Wi-Fi isolation or a failed LAN scan must never
automatically downgrade a paired `MULTI_DEVICE` registry to `SINGLE_DEVICE`. Returning to
single-device mode requires the authenticated administrator revocation/transition defined
below.

### Deployment modes

- `SINGLE_DEVICE`: exactly one device is authorized to mutate shared establishment data.
  That registered device may continue local mutations while both Supabase and P2P are
  unavailable. Mutations remain in the local durable event log/outbox and are synchronized
  when a remote path returns. No second device may be silently treated as a single-device
  installation merely because it is the only visible peer.
- `MULTI_DEVICE`: more than one device has completed authenticated pairing and is
  authorized for the establishment. P2P replication runs directly between trusted peers;
  Supabase remains an independent replica/backup, never a LAN coordinator. Local writes
  while disconnected are permitted only under the accepted offline-first consistency policy:
  ordinary changes are durable and explicitly provisional until peer reconciliation;
  critical operations requiring global exclusivity/serial numbering remain blocked or use
  preallocated escrow rights. No UI may imply global confirmation before reconciliation.

### Runtime states

- `MULTI_DEVICE_PENDING`: a second compatible Appointment installation has been detected,
  but mutual authentication, establishment/workspace proof and pairing approval are not
  complete. Shared business mutations are paused; reads and navigation remain available.
- `ONLINE`: a required coordination authority is reachable and has validated the current
  device membership/configuration epoch.
- `LOCAL_SINGLE_DEVICE`: the establishment defaults to one registered local installation,
  no unresolved compatible peer candidate exists, and local integrity checks pass. Local
  mutations are allowed without Supabase or P2P.
- `RECONNECTING`: connectivity has returned, but membership/configuration refresh,
  anti-entropy, pending-event validation and conflict checks are not complete. Shared
  mutations remain disabled.
- `READ_ONLY`: device trust/configuration or local integrity cannot be verified. All
  shared-data mutations are rejected at both UI and repository/domain-command boundaries.
  Reads of the last local snapshot remain available. A paired multi-device installation
  that is merely offline is not automatically downgraded; its safe offline operations follow
  the provisional rules above.

Browser/network online status and LAN discovery are hints only. A successful peer
announcement is not an authenticated session; an authenticated session is not by itself a
consensus/coordination grant. A health check must prove that the selected authority can
accept and durably validate the relevant operation.

### Device registry and controlled topology change

The establishment device registry is versioned and contains at minimum:
- establishment/workspace scope;
- deployment mode (`SINGLE_DEVICE` or `MULTI_DEVICE`);
- monotonically increasing registry/configuration epoch;
- device ID, public-key fingerprint, authorization state and role for each registered
  device;
- the active single-device ID when in `SINGLE_DEVICE`;
- update timestamp and the administrator/audit event responsible for each change.

Changing `MULTI_DEVICE` to `SINGLE_DEVICE` is an authenticated, explicit administrator
operation. The administrator selects the one device to retain and revokes all other
registered devices. The transition is committed as a new registry epoch and an immutable,
auditable event. The retained device must refresh and verify that epoch before entering
`LOCAL_SINGLE_DEVICE`.

A device that is partitioned at the moment of revocation cannot be notified instantly.
Therefore revocation is authoritative at the new registry epoch and must be checked before
a device can reconnect, pair, submit events, or regain mutation authority. A stale offline
device may still create local-only data on its own storage, but those events must never be
accepted as authorized shared mutations after its revocation is observed. Do not claim
instantaneous remote erasure or instantaneous revocation across a network partition.

Changing from `SINGLE_DEVICE` to `MULTI_DEVICE` is triggered automatically by discovery of
another compatible installation, but becomes effective only after explicit authenticated
pairing/authorization and a committed registry epoch. A revoked device must not regain trust
by restoring an old database backup, reusing an installation ID, or replaying old credentials.
Key rotation and re-pairing are required.

### Enforcement requirements

- Compute the effective runtime state centrally and expose it as a typed capability to UI
  and domain commands.
- In `READ_ONLY` and `RECONNECTING`, disable and visually gray every mutation surface,
  including forms, context menus, keyboard shortcuts, administrative actions and bulk
  operations. Keep navigation and local reads available.
- Enforce the same policy below the UI: every shared-data write command/repository must
  reject mutations unless the current state and registry epoch authorize them. UI disabling
  alone is not a security or consistency boundary.
- Recheck authorization inside the same durable transaction that appends the business
  projection, P2P event and cloud outbox entry. Fail closed if the registry epoch or local
  trust record is missing, stale, revoked or inconsistent.
- On reconnect, stay in `RECONNECTING` until the registry epoch is refreshed, trusted peers
  are authenticated, missing events are repaired, inbound events are validated, and
  business conflicts are reconciled. Only then restore mutation capabilities.
- Never downgrade a paired `MULTI_DEVICE` registry to `SINGLE_DEVICE` from peer absence,
  network-interface count, Wi-Fi isolation or timeout.
- Discovery of a compatible second installation must raise `MULTI_DEVICE_PENDING` and
  initiate pairing; discovery alone must not authorize the peer or enable replication.
- The authenticated inviter must display a fresh 10-digit one-time PIN; the joining
  installation must require that PIN. Expiry, single-use semantics, five-attempt limit,
  PAKE proof, inviter confirmation of the joining key fingerprint and signed enrollment
  grant are mandatory.
- PINs must not appear in LAN announcements, logs, telemetry, persisted plaintext or
  diagnostics; PIN-only knowledge must not survive as a reusable device credential.
- No pairing success or P2P sync indicator may appear before the signed membership event
  and registry update are durably committed on the required peers.
- Keep CardLock credentials and hardware secrets outside the replicated device registry.

### Required verification

- A genuine single-device installation can create and edit locally while both network paths
  are unavailable, then sync idempotently after reconnect.
- A paired multi-device installation does not silently become single-device when peers
  disappear; safe offline writes remain provisional and critical globally-exclusive actions
  remain blocked.
- A detected second installation enters `MULTI_DEVICE_PENDING`, pauses shared mutations,
  and cannot join until mutual authentication and pairing approval succeed.
- A paired multi-device installation does not become single-device after peer discovery
  timeout, Wi-Fi client isolation, VLAN separation, firewall filtering or a crashed peer.
- A revoked device cannot pair or submit accepted shared events after it observes the newer
  registry epoch; stale events from an older epoch are rejected by the authority.
- A retained device cannot leave `RECONNECTING` before membership refresh, anti-entropy
  and conflict validation complete.
- UI and repository/domain-command tests prove that every mutation class is blocked in
  `READ_ONLY` and `RECONNECTING`, not merely the reservation confirmation button.

This policy defines topology and availability; it does not by itself implement a distributed
consensus protocol, secure transport, cryptographic device identity, or global room locks.
Those remain separate release-gated engineering work.


### Device topology policy core — initial implementation

The transport-independent policy engine is implemented in `src/services/p2p/deviceTopology.ts`.
It validates a versioned establishment device registry, computes the fail-closed mutation
state, and builds an explicit administrator-only `MULTI_DEVICE` to `SINGLE_DEVICE`
transition with an incremented registry epoch and revocation of every non-retained active
device. Regression tests cover single-device offline operation, multi-device isolation,
missing authenticated coordination, reconnect gating and administrator authorization.

The IndexedDB adapter now stores the registry in the durable `p2pMeta` store and exposes
scope-checked reads plus compare-and-swap epoch writes. This is local persistence only; it is
not yet a shared authority. The policy core is not wired into AppContext/UI or every mutation
repository. Windows SQLite parity, signed administrator transitions, Supabase-authoritative
registry persistence, authenticated P2P transport and end-to-end revocation enforcement
remain required before this policy can be enabled for existing establishments. Until those
are implemented, do not claim global read-only enforcement or production device revocation.


### AppContext policy integration — guarded booking commands

The AppContext now loads the local device registry for the active workspace and establishment,
exposes the computed mutation availability, and displays a read-only warning when the device
is not registered or coordination is unavailable. The durable booking mutation path checks
the policy before writing; this covers booking create/update/status/payment/check-in, while
room reassignment and booking deletion have explicit guards for their direct atomic paths.

A first-time `SINGLE_DEVICE` registry is initialized automatically after Supabase Auth
identifies the caller and a fresh workspace membership query confirms that the caller owns
the active workspace. No topology choice is required from the operator. This initial setup
is establishment-scoped and local to this installation. Discovery of a second compatible
installation must then enter `MULTI_DEVICE_PENDING`; it must not silently grant trust.

Important limits: this is not yet a global read-only gate for tasks, stock, suppliers, purchase
orders, staff, housekeeping, invoices, settings or every keyboard/context-menu action.
The local registry is not yet authoritative across devices. `MULTI_DEVICE` therefore remains
read-only because no shared registry authority or authenticated P2P coordination transport is
available. Do not treat this slice as production multi-device authorization.


### AppContext registry hydration ordering

The registry refresh callback is allowed to evaluate the deployment policy for either topology only after core
IndexedDB data hydration has completed. Before hydration, the runtime must remain
`RECONNECTING` with `canMutate=false` and reason `data_not_ready`; it must not briefly
expose a writable state while workspace or establishment scope is still being restored.
The hydration state is declared before the callback that consumes it, preserving React hook
order and preventing a TypeScript use-before-declaration error.

Regression coverage explicitly asserts the reconnecting state, disabled mutation capability
and `data_not_ready` reason for both MULTI_DEVICE and SINGLE_DEVICE while core data is not hydrated.


### Public database privilege hardening — 2026-11-27

A live PostgreSQL grant audit found that the default public-schema ACLs had granted
`TRUNCATE`, `REFERENCES`, `TRIGGER` and `MAINTAIN` to `authenticated` across
all 21 public tables. These privileges are not constrained by row-level security.
The `anon` role also had table privileges on the technical `keepalive_pings` and
`pms_mdb_imports` tables.

Migration `20261127001723_harden_public_table_privileges` now:
- revokes all public-table privileges from `anon`;
- removes table-wide RLS-bypass/schema-management privileges from `authenticated`;
- removes client privileges from the two technical default-deny tables;
- hardens default privileges for future `postgres`-created public tables and sequences;
- extends the existing postgres-owned DDL event trigger to enable RLS and remove
  dangerous grants from future public tables/sequences created by platform-managed roles;
- leaves `service_role` grants and business rows unchanged.

This migration changes privileges and an internal DDL trigger function only. It does not
change table/column/function API shapes, so generated `database.types.ts` remains byte-for-byte
identical to the current live schema output.

Post-deployment SQL verification on 2026-11-27 confirmed 21 public tables, zero tables
with any `anon` table privileges, zero tables with dangerous `authenticated` table
privileges, and no loss of authenticated SELECT on the 19 application tables. A
transactional public-table/identity-sequence DDL probe passed and was rolled back.


### Central device-policy enforcement — business command boundaries

The AppContext now exposes `assertBusinessMutationAllowed` and enforces it before
generic business upserts/deletes, atomic stock transactions, housekeeping status changes,
purchase-order receipts, dynamic-rate edits, invoice creation, customer-profile changes,
onboarding completion, role configuration and destructive local-data purge. Physical
proUSB card issuance/revocation, lock-setting changes, CardLock imports, audit-log reads
that persist records, and destructive lock-cache actions also check the same runtime gate. The legacy raw booking/resource state setters are wrapped
with the same guard so components cannot bypass the policy through those two setters.

The only bootstrap exception is the first establishment setup while onboarding is incomplete
and no device registry exists. That exception does not authorize operational reservations,
stock, tasks, staffing, invoices, role configuration or purge operations.

This is a domain-boundary guard, not yet proof of a fully greyed-out UI. Additional
standalone paths now use the same gate: proUSB card issuance/revocation/lock settings,
CardLock import and destructive cache actions; OTA Channel Manager transitions; Spa
appointments, cabin and therapist state; Supabase runtime configuration; and local event-log
deletion. High-risk controls in those views are disabled when write authority is absent.
Customer profile writes and onboarding completion are also guarded. The principal mutation
controls are also disabled in BookingModal/MyBookings, Billing, Stock and purchase orders,
Room Replenishment, Staff HR, Tasks, Housekeeping, Role Management, Dynamic Pricing and
Lost Property. This is targeted UI coverage, not a claim that every interactive surface is
already disabled.

Important limits remain:
- Invoice creation is blocked in read-only mode, but invoice records are still stored by the
  billing view in localStorage and are not yet backed by a durable transactional repository
  and outbox.
- Channel Manager and Spa currently hold their operational state in component memory. The
  topology guard prevents local UI mutation while read-only, but it does not make those
  modules durable or prove that a real OTA/Spa integration exists.
- Not every form, context menu, keyboard shortcut, bulk action and administrative control
  across every view has yet been audited and visually disabled. UI coverage is incremental;
  the repository/domain command guard remains the enforcement boundary.
- The device registry is still local-only and is not a shared authority. MULTI_DEVICE remains
  read-only until an authenticated shared coordination authority is implemented.

Do not claim complete global read-only enforcement or production multi-device authorization
until the remaining UI surfaces, durable repositories and shared authority have passed their
respective regression and integration tests.


## 2026-11-28 continuation audit — verified deltas

The earlier baseline and phase plan above remain historical context. The following corrections apply to the current repository state:

- **Native conflict lifecycle:** Windows SQLite now contains a transactional local `resolve_p2p_booking_conflict` command and inbound decision application. The local transaction validates both source events/frontiers, applies cancellation projections, writes Outbox and immutable P2P cancellation/decision events, and updates the durable conflict snapshot atomically. Inbound application validates source references, cancellation markers, causal inclusion and resolved cancellation frontiers; unresolved prerequisites leave the conflict pending.
- **Split-page delivery:** IndexedDB and native logic now address the case where the original conflict snapshot is not present when a peer receives source booking events, cancellation events and the decision across one or multiple pages. IndexedDB recent fixes also isolate resolution markers from booking business payloads and Outbox data. Regression source has been added, but physical cross-platform convergence and CI on the latest commits still need verification.
- **Android PAKE bridge:** `pake-android-jni` now exports the shared Rust PAKE core through JNI; `PakeCorePlugin.java` exposes a Capacitor plugin registered by `MainActivity`; Gradle invokes `cargo ndk` with pinned NDK 27.2.12479018 for arm64-v8a and armeabi-v7a. This is native bridge integration only. No user-facing invitation/join flow, discovery orchestration, signed membership admission or production pairing has been demonstrated.
- **Windows PAKE remains open:** the Windows native crate does not yet link `pake-core` and has no audited opaque C ABI. Keep Windows↔Android pairing blocked until both platforms use the same PAKE state machine and test vectors.
- **Topology rule clarification:** a discovered peer is untrusted metadata. Its presence should prompt the already-authorized installation to offer an explicit invite; it must not by itself switch mutation policy to `MULTI_DEVICE`. The ten-digit PIN is displayed only by the inviter and entered on the joining installation. The transition is eligible only after mutual PAKE confirmation, explicit inviter approval and durable signed membership admission.
- **Revised immediate work:** first define the signed establishment-scoped membership/admission event and durable registry contract (epoch/CAS, revocation, recovery and concurrent-admin governance); in parallel prepare the Windows opaque C ABI. Then connect Android UI orchestration and Windows PAKE integration. No business replication before signed membership and authenticated transport are operational.


## 2026-11-28 — PAKE bridge lifecycle hardening

The Android JNI bridge had a handle-lifecycle gap: an inviter could cancel or release an invitation while a verifier handle created from that invitation remained in the native registry. The bridge now invalidates the invitation and all linked in-flight verifier handles together on cancellation, invite-handle release, successful completion and attempt exhaustion. A regression test constructs an actual SPAKE2+ verifier session and asserts that invalidating its invitation removes both handles (commits `3e9a837`, `8f6c6ca`). CI is pending verification; do not treat source/test presence as a green build.

Next: verify the Android PAKE workflow, then complete the equivalent Windows opaque C ABI and durable signed membership contract before UI orchestration or transport.


### Windows integration boundary — correction

The Windows native application is a Rust executable with a Rust Win32 event loop. A Windows C ABI would add an unnecessary FFI boundary. Link `appointment-pake-core` directly as a path dependency from `windows-native`, wrap it in a safe Rust enrollment/session module, and expose only the minimal commands/events needed by the Win32 UI. Regenerate the separate `windows-native/Cargo.lock` and verify with locked Windows builds/tests and the same protocol vectors as Android. JNI remains necessary only at the Android Java/Capacitor boundary.


## 2026-11-28 — platform PAKE integration and topology bootstrap verification

- Windows now links `appointment-pake-core` directly as a Rust path dependency and exposes a bounded `WindowsPakeEnrollment` service. Do not add a Windows C ABI: the host is Rust. The service binds workspace, establishment and membership epoch, enforces the five-minute invite/session lifecycle and bounded pending-handle counts, and keeps the derived Noise PSK in native memory.
- Android has a JNI/Capacitor bridge with a 128-handle cap, five-minute joiner/session-key expiry, dependent verifier invalidation, panic containment and bounded byte/Base64 inputs. The PIN remains an immutable JS string until garbage collection; never log or persist it.
- Verification: Windows Native run `46200730752` passed formatting, 114 tests, strict Clippy, Release EXE, Inno Setup installer and browser-independence checks. Quality Checks run `46200730730` passed all required gates. Android ABI run `46200667358` passed arm64-v8a, armeabi-v7a and x86_64.
- First-device `SINGLE_DEVICE` bootstrap is automatic only after workspace identity resolution and owner authorization. IndexedDB CAS and an initialization sentinel prevent concurrent initialization and silent recreation after registry loss. Cached personal workspace ownership can be checked offline; shared workspace bootstrap requires an online owner check.
- These are platform protocol primitives, not an end-to-end pairing feature. Discovery is still presence-only; there is no signed membership grant/revocation chain, durable shared authority, TypeScript inviter/joiner orchestration, Noise transport, durable ACK/retry or anti-entropy. Multi-device writes remain read-only.
- Immediate next work: define the signed establishment-scoped membership contract (authority key, admission grant, revocation, epoch/frontier, recovery and deterministic governance); persist it in IndexedDB and SQLite; implement secure platform signing-key providers; then wire UI/discovery and authenticated transport. Do not enable business replication before those gates and physical cross-platform tests pass.
- Scope limitation: first workspace identity still comes from the existing authenticated/cached workspace flow. Anonymous offline workspace creation and later cloud claiming/migration remain separate work.


## 2026-11-29 — normative membership ledger contract

The deterministic membership evaluator and persistence contract is now specified in
[ P2P_MEMBERSHIP_LEDGER.md ](P2P_MEMBERSHIP_LEDGER.md). It defines scope binding, actor-chain
and causal-frontier validation, historical administrator-set verification, fail-closed handling
of concurrent administrator changes, revocation semantics, SQLite/IndexedDB logical stores,
transaction boundaries and cross-platform acceptance gates.

This is a design contract only. The membership event DAG evaluator, versioned administrator-fork
resolution event, durable event logs/derived registries/peer cursors and secure platform signing
providers remain unimplemented. Do not treat the specification or the existing P-256 envelope
verifier as production membership authorization.


## 2026-11-29 — structural membership analyzer implementation slice

The first pure Rust structural analyzer is now implemented in `pake-core/src/membership_ledger.rs` and exported by `pake-core/src/lib.rs`. It accepts a bounded unordered event batch, verifies canonical unsigned event-ID integrity through `signing_bytes()`, collapses identical deliveries, reports actor-sequence forks without selecting a winner, reports missing exact causal dependencies, rejects malformed previous-actor structure, keeps fork descendants pending and returns deterministic topological order.

Regression tests cover input permutation, missing dependencies, actor-chain forks, fork descendants and duplicate delivery. This closes only the structural-DAG subtask. It does not close the membership evaluator or authorization phase: no historical administrator-set reconstruction, event-kind transition semantics, signature/quorum validation at each causal frontier, revocation/recovery state, administrator-fork resolution event, or durable registry/log exists yet.

CI correction: Clippy found a cloned one-element slice in a test; it was replaced with `core::slice::from_ref` in commit `a4f6779e`. The exact-head PAKE Core run `46244595193` and Quality Checks run `46244595132` must finish green before this slice is considered verified. Windows Native, Windows PAKE, Android ABI, Web Deploy and Production Release are also tracked on that head. Do not claim artifact publication until the release run succeeds.

Immediate next implementation slice after CI: create pure, replayable membership-state types and fixtures for Genesis/AdmitDevice/ChangeRole/RevokeDevice/RotateRecovery/AddAdmin/RemoveAdmin. Reconstruct the active administrator set at each event's exact causal frontier, call the existing `MembershipEvent::verify_signatures` only with that reconstructed set, and classify pending, accepted, disputed, rejected and frozen outcomes explicitly. Do not implement the versioned administrator-fork resolution kind without a protocol version bump. Keep persistence and business writes gated until replay semantics pass adversarial permutation/fork/revocation tests.

## 2026-11-29 — pure Rust membership evaluator completed as a code slice

The previous note that the evaluator was unimplemented is superseded. The following code now exists:

- External `TrustedGenesisAnchor` and anchored Genesis verification.
- Canonical signed-envelope equivocation detection plus the structural causal-DAG analyzer.
- Pure Rust historical membership evaluator with per-event frontier reconstruction, historical admin signature/quorum checks, active/revoked registry derivation and frontier digest.
- Deterministic independent admissions; common-ancestor governance-fork freeze; concurrent revocation precedence; concurrent event from a removed administrator is disputed; fork-dependent descendants remain pending.
- Compact bitset ancestry representation bounded to 4096 events.

PAKE Core passed 37 tests, formatting, Clippy and cargo-audit on `5d9ba130b6168bfcffe7630402bfaf60af44176f` (workflow `46260927589`). The subsequent Quality Checks run `46262560005` passed the 359-test regression suite, typecheck, production build, Android JNI, Windows Native, mutation-boundary and data-contract checks.

### Next implementation sequence

1. Complete adversarial evaluator coverage: all permutations of AddAdmin/RemoveAdmin/RotateRecovery, actor removal races, stale/revoked actors, incomplete signature envelopes, missing dependencies, restart and replay.
2. Implement the durable membership repository in SQLite and IndexedDB. One inbound page must atomically append events, record equivocations, evaluate dependencies, update the derived registry/conflict snapshot and advance the peer cursor. Rollback and replay must be tested.
3. Add platform signing-key providers (Windows CNG/DPAPI and Android Keystore) and inviter/joiner orchestration with explicit approval.
4. Implement authenticated Noise transport, durable ACK/retry, reconnect and anti-entropy only after membership persistence is proven.
5. Implement domain-specific replication for reservations, room inventory and finance. Reject or hold conflicts; never apply LWW to critical business records.
6. Run physical LAN pairing, revocation and cross-platform recovery tests.

The release gate remains unchanged: keep `SINGLE_DEVICE`; do not enable production multi-device business writes until every persistence, identity, transport and domain-invariant gate passes. The versioned administrator-fork resolution event remains deferred until a protocol version bump.


## 2026-11-30 — IndexedDB v18 schema and Rust/WASM event metadata extraction

Implemented on `feature/p2p-indexeddb-membership-v18`:
- Additive v18 schema for trusted anchors, immutable membership events, registry, conflicts, peer cursors, evaluation state and deterministic equivocation evidence.
- Rust/WASM `inspect_membership_event` export. It decodes one bounded event envelope, requires `MembershipEvent::encode()` to succeed (therefore requiring signed-envelope shape and recovery proof where required), and checks byte-for-byte canonical encoding before returning event ID, kind, workspace/establishment scope, actor, sequence and previous actor event ID.
- Strict TypeScript response decoder and lazy WASM adapter. The metadata API is explicitly not an authorization API; full historical authorization remains in `evaluate_membership`.
- Rust and TypeScript unit tests cover canonical signed metadata, unsigned-envelope rejection, malformed responses, invalid event kinds and presence flags.
- Added `membershipProjection.ts`, a pure deterministic mapper for Rust-produced event statuses, registry rows, conflict records, causal frontier and recovery key. Unknown event IDs default to pending; the mapper contains no authorization logic. Unit tests cover stable ordering and copied byte buffers.

This was the schema/ABI milestone. The repository operations and tests were implemented in the later
section “2026-11-30 — IndexedDB membership repository and anchor-race hardening” below.
The latest head `890f0e4e112a67302d570a27003c8fef2f78e9a5` passed Quality Checks
`46381155341`, Android Native `46381155350`, Windows Native `46381155331` and
Neon Preview Branches `46381155398`.

Still open: physical browser/WebView fault and storage-quota testing, platform key providers,
Windows/Android repository parity, PAKE orchestration, authenticated transport, ACK/retry,
anti-entropy and business-event convergence. Keep `SINGLE_DEVICE`.


## 2026-11-29 — verified membership persistence delta and next engineering sequence

This entry supersedes older implementation-status statements only where current source now contains the described code.

Implemented:
- Pure Rust historical membership evaluator in `pake-core/src/membership_state.rs`, using the external trusted genesis anchor, event-specific causal snapshots and historical administrator signature/quorum verification.
- Structural event DAG analyzer in `pake-core/src/membership_ledger.rs`.
- Windows SQLite membership migrations 11/12 and atomic inbound page persistence in `windows-native/src/database_membership.rs`: canonical event append, equivocation evidence, evaluation, registry/conflict projection and peer cursor commit.
- Inbound page bounds: 500 events / 4 MiB. Evaluator total-history bound: 4,096 events.
- Exact-head Quality Checks `46307802955`, Web Deploy `46307802977` and Windows Native `46307803102` passed on source commit `98347edb`.

Release pipeline correction:
- Production Release `46307803046` incremented/tagged `v1.2.66`, but its Windows build failed before Rust tests because `windows-native/Cargo.lock` did not contain the full dependency graph that `cargo metadata` resolves in the regular Windows Native workflow.
- The corrected lockfile in this batch is based on the exact successful Windows Native CI resolution, not an inferred hand-written dependency list. Keep `cargo test --locked`, Clippy `--locked` and build `--locked`; do not weaken reproducibility by removing the flag.
- The v1.2.66 Android signing job was still running at the time of this note. The complete release is not considered published.

Still open:
- Local signed membership event append/commit API and IndexedDB membership store parity.
- Authenticated checkpoint/recovery and replay/compaction before the 4,096-event limit or full-history replay becomes a production constraint.
- Expanded evaluator adversarial/permutation tests.
- Windows CNG/DPAPI and Android Keystore key providers.
- Fully wired inviter/joiner PAKE orchestration and transcript-bound admission.
- Authenticated Noise transport, durable ACK/retry, reconnect, event-range repair and anti-entropy.
- Atomic booking, inventory and financial event/projection/conflict parity; no LWW for critical records.
- Independent Supabase sync and physical cross-platform fault/convergence validation.

Next execution order: (1) define and CI-validate the minimal reviewed Rust/WASM evaluator boundary; (2) implement IndexedDB membership parity under issue #33; (3) add local SQLite invalid-signature/equivocation rollback and recovery/checkpoint tests; (4) implement platform signing-key providers and complete inviter/joiner orchestration; (5) authenticated transport, ACK/retry and anti-entropy. Keep `SINGLE_DEVICE` until every release gate passes.


## 2026-11-29 — governance quorum tests and Web evaluator dependency

New evaluator tests cover:
- Three permutations of a valid RemoveAdmin → RotateRecovery causal chain, preserving accepted events, registry, recovery key and frontier.
- Rejection of recovery rotation when the possession proof is not signed by the proposed new recovery key.
- Three-admin removal quorum: the target administrator is excluded from eligible signers and quorum calculation; the remaining administrators must satisfy the strict majority.

Next implementation dependency discovered during IndexedDB audit:
- `src/services/p2p/PakeCoreBridge.ts` exposes PAKE invitation/session operations only. It does not expose membership envelope validation or historical state evaluation.
- `pake-core` currently has no WebAssembly membership bridge or wasm-bindgen integration.
- Do not duplicate the Rust membership authorization rules in TypeScript. Before IndexedDB can safely derive active registry/conflict projections, expose the same Rust evaluator to Web through a reviewed WASM boundary, or keep Web membership in fail-closed/pending mode until that boundary exists.
- IndexedDB migration must be additive to current schema v17, use strict-durability transactions, and keep anchor, append-only envelopes, evaluation projection and peer cursor atomic. No localStorage fallback for membership/P2P writes.

The `v1.2.68` release pipeline is separate from this next source batch; do not treat it as published until Windows and Android artifacts are uploaded and the release job succeeds.


## 2026-11-29 — local SQLite membership mutation path

Added the first local append command to the Windows SQLite repository. It accepts a platform-signed canonical envelope, requires the actor to match the local device ID, verifies the independent anchor and scope, and atomically commits the immutable event with evaluator-derived projections. It deliberately does not update peer cursors.

The local path preserves idempotence and equivocation fail-closed behavior. Invalid local authorization is rolled back; valid pending/disputed events remain retained. The API does not generate or export private keys; platform key providers remain a separate gate.

Remaining:
- Local append behavior passed Quality Checks run `46320786125`; still add local equivocation and invalid-signature rollback tests.
- Implement the same append-only log and anchor semantics in IndexedDB only after the shared Rust evaluator has a reviewed WebAssembly bridge.
- Keep the 4,096-event bound until authenticated checkpoint/recovery and bounded replay are designed.


## 2026-11-30 — IndexedDB membership repository and anchor-race hardening

Implemented on `feature/p2p-indexeddb-membership-v18`:
- Reused the existing `MembershipIndexedDbRepository` and its injected evaluator/inspector boundary; no duplicate TypeScript authorization engine was added.
- The repository already performs explicit trusted-anchor provisioning, Rust-backed canonical inspection/evaluation, local signed append, bounded inbound page apply, equivocation retention, deterministic projection rebuild and atomic peer cursor advancement.
- Hardened `commitPlan`: in the same strict readwrite transaction as the revision and peer-cursor checks, it now re-reads the trusted anchor and compares owner device/public-key bytes against the snapshot used by WASM evaluation. A changed or missing anchor aborts the entire commit.
- Added a deterministic race test that blocks evaluation, mutates the trusted anchor before commit, then verifies the event is not persisted.
- Repository tests cover replay idempotence, projection rebuild, cursor atomicity, equivocation fail-closed behavior, malformed pages, rejected local events, empty-page cursor handling, local actor sequence/previous-event linkage, unanchored-event refusal and database close/reopen durability.
- CI on head `890f0e4e112a67302d570a27003c8fef2f78e9a5` passed Quality Checks `46381155341`, Android Native `46381155350`, Windows Native `46381155331` and Neon Preview `46381155398`. Keep `SINGLE_DEVICE`; this repository slice does not implement PAKE orchestration, authenticated transport, ACK/retry/anti-entropy or business-event convergence.


## 2026-11-30 — Android Keystore membership signing provider

Implemented on `feature/p2p-indexeddb-membership-v18`:
- Added the native Capacitor `MembershipKey` plugin and TypeScript bridge. A scoped key alias is derived from SHA-256 of length-prefixed workspace/establishment/device identifiers.
- The plugin provisions one P-256 `secp256r1` signing key per workspace/establishment/device scope in Android Keystore, validates the stored key parameters, and returns only the uncompressed 65-byte SEC1 public key.
- Signing accepts only bounded canonical event bytes (1..32 KiB). Android DER ECDSA output is strictly parsed, range-checked, converted to 64-byte IEEE-P1363 and normalized to low-S to match the Rust membership envelope format.
- Private-key bytes are never exported to JavaScript. The bridge separates explicit key creation from read-only public-key lookup; signing never regenerates a missing key. Android Keystore hardware backing is device-dependent and is not claimed.
- Added unit tests for scope-separated aliases, SEC1 encoding, DER canonicality, scalar range and low-S conversion. Android CI now runs `testDebugUnitTest` before compiling the debug APK.

Still open:
- WebCrypto non-extractable provider and Windows WebView2 native signer bridge.
- Shared Rust/Android/Windows/Web signature test vectors and on-device Android Keystore instrumentation tests.
- App-level signed Genesis/admission and recovery orchestration. A lost/unavailable Keystore key must not be silently regenerated for an existing membership identity.
- Platform key lifecycle review, backup/recovery drill and independent cryptographic review.

The Android provider is integrated into `buildSignedMembershipEvent` through the TypeScript signer adapter, but no real establishment bootstrap or PAKE admission workflow invokes it yet. Keep `SINGLE_DEVICE`; no multi-device business writes are enabled.


## 2026-11-30 — Windows CNG membership signing provider

Implemented on `feature/p2p-indexeddb-membership-v18`:
- Added `windows-native/src/membership_keys.rs`, using the Microsoft Software Key Storage Provider through the native CNG `NCrypt` API.
- Key container names are derived from SHA-256 over length-prefixed workspace/establishment/device IDs. The provider creates/reopens P-256 ECDSA keys and explicitly sets private-key export policy to none before finalization.
- Public-key export is limited to the CNG ECC public blob and converted to the 65-byte uncompressed SEC1 membership format. Canonical signing bytes are bounded to 32 KiB, SHA-256 hashed, signed via CNG, and normalized to low-S 64-byte IEEE-P1363.
- Added Windows tests for key persistence/scope separation, signature verification using the Rust P-256 verifier, and invalid input rejection. No private key bytes are exported.

Remaining:
- WebCrypto non-extractable provider and cross-platform signature fixtures shared across Windows, Android, Rust and Web.
- Android on-device Keystore instrumentation tests; Windows hardware-backed key selection/attestation remains a separate optional hardening decision.
- The Windows CNG provider is now wired into `windows-native/src/membership_event_builder.rs`; it constructs and verifies canonical signed events, including Genesis with a separate recovery key. The Android Keystore provider is wired into the TypeScript `buildSignedMembershipEvent` orchestration. Remaining: invoke these builders from the real establishment bootstrap and PAKE inviter/joiner admission/recovery flow. Expose the Windows CNG signer through the WebView2 bridge only if that UI path requires it; do not treat component-level event construction as completed enrollment.
- Independent security review and physical cross-platform pairing/recovery tests.

Keep `SINGLE_DEVICE`; no production multi-device business writes are enabled.


### CI verification for the native key-provider batch — 2026-11-30

- Quality Checks [46384743926](https://github.com/Connacri/Appointment/actions/runs/46384743926): passed all required jobs, including TypeScript typecheck, regression tests, production build, Rust/PAKE checks, Windows native format/tests/Clippy, Android JNI checks, data-contract validation and P2P mutation-boundary checks.
- Windows Native [46384743931](https://github.com/Connacri/Appointment/actions/runs/46384743931): passed Rust formatting, native tests (including CNG key provision/reopen/signature verification), Clippy, release executable build, installer build and browser-independence check.
- Android Native [46384743920](https://github.com/Connacri/Appointment/actions/runs/46384743920): passed Android JVM unit tests for key alias/wire-format handling and compiled/uploaded the debug APK.
- These are build/test validations only. They do not establish physical device interoperability, secure recovery, complete signed admission or production P2P readiness.


## Current-main reconciliation — 2026-11-30 14:02 UTC

The earlier implementation notes above are historical snapshots. Revalidation against current `main` establishes:

- Current release automation commit: `c309ec9b2f3ea76c40af6f33b445aed1af6846ac`, package version `1.2.77`.
- PR [#40](https://github.com/Connacri/Appointment/pull/40) was merged into `main` by `c20731ca26f003700e51ec0f5ada909b6db76579`. The additive IndexedDB v18 membership stores, Rust/WASM evaluator integration, strict membership repository and builder slices are now mainline code, not an open PR.
- Web Deploy for `c20731c` passed in [run 46433977028](https://github.com/Connacri/Appointment/actions/runs/46433977028). This is not proof of P2P runtime or hardware acceptance. No latest full native/quality result is asserted in this reconciliation.
- Issues [#33](https://github.com/Connacri/Appointment/issues/33) and [#34](https://github.com/Connacri/Appointment/issues/34) remain open for remaining acceptance evidence. In particular: actual browser/WebView execution and fault injection, Windows SQLite ↔ IndexedDB semantic parity, shared cross-platform signature fixtures, and real device interoperability.
- The mainline code still has no complete authenticated peer transport or end-to-end P2P replication path. LAN discovery is presence-only. PAKE invite primitives are not the complete inviter/joiner admission workflow. Durable ACK/retry, anti-entropy, range repair, and business-event convergence remain unimplemented or unverified.
- Keep `SINGLE_DEVICE` as the only production-enabled topology. Do not infer readiness from membership repository merge, CI compilation, or Web deployment.
- Android remains Capacitor 8/WebView. React Native issues #35–#39 remain open and the legacy data migration/native SQLite gates must pass before production cutover.

### Execution order from this baseline

1. Run the generated membership WASM module in a real browser and Android WebView harness; test lazy loading, malformed/oversized input, worker/runtime failure and deterministic output against native Rust fixtures.
2. Build a cross-platform conformance suite for canonical event bytes, signatures, Genesis anchors, actor sequence/previous-event links, equivocation, missing dependencies, epoch changes, revocation and scope isolation. Run it against Rust core, Windows SQLite and Web IndexedDB.
3. Wire trusted Genesis provisioning and platform event builders into real app bootstrap and persistence flows. Implement PAKE inviter/joiner orchestration with secrets retained in native Rust memory, binding transcript hash + target public key + workspace/establishment + protocol version into the signed admission grant. Both sides must durably accept the same grant before activation.
4. Select and integrate a reviewed authenticated transport profile. Require mutual identity proof, forward secrecy, integrity, replay protection, protocol negotiation, workspace/establishment scope binding, bounded framing, timeout, cancellation, backpressure and revocation checks. Do not hand-roll cryptographic primitives.
5. Add durable page/outbox/cursor exchange: persist offered cursor before send; receiver commits event batch + projections/conflicts + durable cursor in one transaction; ACK only after commit and only for exact offered cursor; retry safely after lost ACK. Add missing-range repair and anti-entropy.
6. Connect business mutations to immutable events atomically. Enforce domain invariants on local and inbound paths; preserve concurrent maxima and explicit conflict resolution; keep exclusivity-sensitive offline operations provisional unless rights are preallocated.
7. Validate the topology/fault matrix on physical Windows and Android devices. Do not enable multi-device until all release gates and independent security review pass.

A task is DONE only with code evidence, regression tests, successful relevant CI and (where platform/network behavior is involved) reproducible physical-device evidence. Unavailable physical hardware is a release blocker, not a reason to weaken acceptance criteria.


## 2026-11-30 — bounded replication session orchestration

Implemented on `feat/p2p-replication-session-engine`:

- Added `src/services/p2p/replicationSession.ts`, a transport-independent, bounded bidirectional replication engine for an already authenticated peer session.
- The engine checks the live session claims against an injected membership authorization result: peer/device ID, workspace, establishment, membership epoch, active/revoked status and signing-key fingerprint must match exactly.
- Outbound pages are offered through the existing durable IndexedDB queue. The local outbound cursor advances only after the transport returns an ACK for the exact workspace, peer and offered cursor.
- Inbound pages are scope-checked and passed to the existing atomic IndexedDB apply path. The same strict transaction now rechecks the workspace/building device registry, exact membership epoch, local-device active state, remote-peer active state and pinned peer-key fingerprint before committing any event, projection, conflict state or inbound cursor.
- Membership is revalidated before every bounded page as an early rejection; the transaction-level registry check closes the race between session validation and inbound persistence.
- The transport ACK is emitted only after the event log, projections, conflict state and inbound cursor transaction completes.
- Added bounded page count/size limits so a long backlog cannot monopolize the application thread.
- Added durable inbound cursor inspection and exact-page replay verification. If the receiver committed a page but its ACK was lost, it can verify the exact immutable events at the already committed cursor and re-ACK without applying the page twice.
- Added unit tests for revoked/stale membership, identity and epoch mismatch, exact outbound ACK, commit-before-ACK ordering, lost-ACK replay, replay tampering and storage failure.

Validation boundary:

- This is replication orchestration, not a cryptographic transport. The injected transport must be implemented by a platform adapter that performs mutually authenticated TLS 1.3 (or an independently reviewed equivalent), pins the membership key, binds the handshake to the session metadata and enforces frame/time limits. The `authorizePeer` callback must verify the authenticated channel binding against the current signed membership ledger; trusting caller-supplied booleans or LAN discovery is prohibited.
- Windows SQLite already has corresponding durable outbound page/ACK and atomic inbound-batch primitives, but this TypeScript engine currently targets the IndexedDB runtime (Android Capacitor/WebView). A native Windows session adapter and cross-platform conformance run remain required.
- The code does not yet wire the PAKE enrollment flow to the signed admission event and authenticated channel. It does not activate `MULTI_DEVICE` or change the production topology.
- `SINGLE_DEVICE` remains the only production-enabled mode until the platform transport, admission workflow, native adapter, business conflict policies and physical Windows↔Android acceptance gates pass.


## 2026-11-30 — release-gate audit before multi-device activation

This is an evidence-based gate review, not a readiness declaration. The result is **BLOCKED**; production remains `SINGLE_DEVICE`.

| Gate | Result | Evidence / missing proof |
|---|---|---|
| Mutual cryptographic transport authentication | NOT IMPLEMENTED | The replication engine accepts an injected transport and caller-supplied `authorizePeer`. No production transport adapter or Noise/TLS handshake is wired. LAN discovery is presence-only. |
| PAKE admission bound to durable membership | PARTIAL / NOT ACCEPTANCE-READY | Native PAKE and transcript-binding primitives exist. The app does not yet execute a complete inviter/joiner flow that verifies both confirmations, signs the admission event with the transcript hash and durably commits the same grant on both endpoints. |
| Revocation and identity fence | PARTIAL / NOT TRUST-ROOT VERIFIED | The IndexedDB inbound transaction now rechecks the local `DeviceRegistry`, epoch, active local/remote IDs and peer fingerprint. That registry is a local topology record, separate from the Rust-evaluated signed `membershipRegistry`; the replication engine is not yet wired to an authenticated channel adapter or an atomic check against the authoritative signed membership projection. This fence is defense-in-depth, not proof of cryptographic authorization. |
| Durable ACK, idempotence and bounded pages | PARTIAL / CODE PATH ONLY | IndexedDB has bounded pages, exact ACK matching, commit-before-ACK orchestration and exact last-page replay receipts. The network transport is not implemented, Windows has no session adapter, and physical crash/reconnect behavior is not proven. |
| Anti-entropy and missing-range repair | NOT IMPLEMENTED | No complete peer range reconciliation, checkpoint exchange, gap repair or tombstone-retention policy has been acceptance-tested. |
| Business convergence and critical invariants | PARTIAL | Vector-clock event handling and booking conflict detection exist. There is no complete cross-platform conformance proof for all business entities, authorization-sensitive mutations, cancellation/resolution, room inventory or finance. Global exclusivity cannot be promised during a partition without preallocated rights or coordination. |
| Offline multi-device behavior | NOT READY | Multi-device mutation availability fails closed without authenticated coordination. No signed/preallocated offline rights model exists for globally exclusive reservations or stock allocation. |
| Windows ↔ Android parity | PARTIAL | Windows SQLite and IndexedDB have durable primitives, but only the IndexedDB runtime has the new session orchestrator. No shared conformance suite has been run across both implementations. |
| Runtime, fault-injection and physical acceptance | NOT VALIDATED | Unit/mocked tests and CI do not substitute for real browser/WebView runtime tests, crash/restart, packet loss/reordering, revocation races, database corruption recovery, or physical Windows↔Android sessions. |
| Production activation | BLOCKED | The UI explicitly presents multi-device as unavailable; no deployment-mode transition is exposed. Keep `SINGLE_DEVICE`. |

### Immediate engineering work

1. PR #44 may be merged as non-production replication infrastructure under the project owner's explicit 2026-12-01 waiver of physical-device validation for merge only. This does not authorize production P2P activation; keep `SINGLE_DEVICE` until every production gate below passes.
2. Replace the unsigned local topology record as the security authority with a channel-bound identity verified against the Rust-evaluated signed membership ledger. Make revocation/epoch validation atomic with inbound business commits.
3. Implement and independently review the platform transport and full PAKE-to-signed-admission workflow before connecting a real network adapter.
4. Implement Windows session orchestration and shared IndexedDB/SQLite conformance and fault-injection tests.
5. Add anti-entropy/range repair and explicit offline rights for exclusive business operations.
6. Complete physical Windows ↔ Android acceptance and independent security review.

No CI result, mock transport test, LAN discovery result or successful Web deployment may be described as proof of production multi-device readiness.


## 2026-12-01 — anti-entropy connected to bounded replication sessions

Merged into `main` in PR #49 (merge commit `214a4e522d2f10884e03fe9827f7bc6671dd6d17`):

- `replicateP2pSession` now compares the remote peer's contiguous stored-event prefix in both directions: remote-origin events missing locally, and locally-authored events missing remotely.
- Each pass is bounded to 16 ranges per direction, with at most 500 events per range and the existing 4 MiB range-byte limit. Remaining work is surfaced in the session report; a later session can continue.
- Every remote frontier read, range fetch, range send and repair ACK is surrounded by live-channel and signed-membership revalidation. A fetched range is validated for exact workspace, origin and contiguous sequence before storage is touched.
- IndexedDB repair application reuses the existing strict inbound transaction and its membership epoch, active-device, signing-key fingerprint and legacy fail-closed topology checks. It reuses the same event merge, vector-clock, record projection and booking-conflict processing.
- Repair commits compare-and-check the existing peer page cursor but do not advance it or overwrite the ordinary last-page replay receipt. This prevents anti-entropy from skipping or corrupting the normal transport cursor. A concurrent page commit causes the repair transaction to abort and be retried in a later session.
- Outbound repair is considered complete only when the remote adapter returns an exact ACK containing the workspace, origin, range and ordered event IDs after its durable apply. Inbound repair is ACKed only after the local IndexedDB transaction commits.
- The anti-entropy planner and storage regression suites are now included in `npm test`. A two-peer in-memory integration test now runs both session directions against asymmetric, previously acknowledged event loss and verifies identical final event sets without moving either normal inbound cursor.

Important limits:

- This section now has platform adapters: Android TypeScript RPC over the native Noise handle and a Windows native Rust RPC/database adapter. The adapters use the same sequential APPNSV02 request/response operations. GUI pairing/listener orchestration and physical cross-platform validation remain separate gates.
- Windows SQLite has bounded contiguous-frontier/exact-range reads and authenticated transactional repair apply. The Windows RPC adapter now dispatches those operations over the shared Noise TCP channel; GUI accept/serve orchestration remains open.
- The current planner compares contiguous prefixes. It repairs tail divergence from the first missing sequence; it does not discover arbitrary sparse holes beyond an equal common prefix. A later inventory/checkpoint protocol is needed for full sparse-gap discovery.
- Tombstone retention/compaction, physical crash/reconnect tests and Windows↔Android conformance remain open.
- Keep production topology `SINGLE_DEVICE`. Mock transport tests and CI do not authorize production multi-device activation.


## 2026-12-01 — Windows SQLite transactional anti-entropy repair apply

Implemented directly on `main` in commit `f33f1f17cb1316183a00b7ff9a067f97a7303e4a`:

- Added public `P2pRepairRange` and `PmsDatabase::apply_authenticated_p2p_repair_range`.
- The API accepts only a non-empty, bounded range for the authenticated peer node, with an exact count and ascending contiguous sequence. It rejects range gaps, wrong origin, invalid membership identity and any attempt to change the ordinary page cursor.
- It delegates to the existing inbound SQLite transaction. Signed-membership anchor, active local/peer device rows, pinned public keys and the evaluated membership frontier are checked in the same transaction as event append, vector-clock updates, projections and booking-conflict reconciliation.
- The existing peer page cursor is read and compared inside the transaction but is not updated by a repair. The method returns only after commit, defining the point after which a future native transport may ACK.
- Three tests cover idempotent replay/cursor preservation, malformed sequence rejection and revoked-peer rejection. Windows Native run [46605414679](https://github.com/Connacri/Appointment/actions/runs/46605414679) passed all 144 tests, formatting, Clippy and native release packaging. Quality Checks run [46605414737](https://github.com/Connacri/Appointment/actions/runs/46605414737) passed all required jobs.

Remaining: no native Windows session orchestrator connects these SQLite methods to an authenticated transport; no production TLS 1.3/Noise socket adapter; no physical cross-platform session; no sparse-gap inventory/checkpoint protocol; no tombstone compaction. The in-memory TypeScript session test is not a substitute for device-to-device acceptance. Keep production `SINGLE_DEVICE`.


## 2026-12-01 — shared PAKE-bound Noise channel engine

Implemented directly on main:

- Added the shared Rust Noise engine to pake-core, pinned to Snow 0.10.0 and the standard Noise_NNpsk0_25519_ChaChaPoly_SHA256 suite.
- The engine consumes the PAKE session-key object, derives the domain-separated Noise PSK in Rust and uses the strict APPNSV01 prologue to bind both device IDs, workspace, establishment, membership epoch/frontier, both P-256 signing-key fingerprints and the confirmed PAKE transcript.
- Added a two-message handshake with encrypted responder key confirmation, an initiator transport confirmation, a matching channel-binding hash and a hard gate blocking application frames until both sides confirm. Added ordered authenticated record encryption/decryption, replay/tamper tests and bounded four-byte length-prefixed stream framing.
- Windows PAKE now has a single-use helper to move the confirmed session-key handle directly into the shared Noise handshake.
- Android JNI now owns Noise handshake and transport handles and exposes only bounded public handshake messages, ciphertext and authenticated application plaintext. No PSK or transport key is returned.
- Added a TypeScript APPNSV01 encoder and Rust/TypeScript codec coverage.

Remaining: TCP listener/client adapters, binding discovered peer addresses to signed membership, Windows/Android socket lifecycle, native membership authorization before each page, replication-session/ACK adapter, fault-injected reconnect tests, Android/Windows physical interoperability and independent cryptographic review. Snow is not independently formally audited, and production remains SINGLE_DEVICE.


## 2026-12-01 — APPNSV02 live channel binding and Windows TCP adapter

- APPNSV02 now binds session ID, P2P protocol version, both node IDs, both membership device IDs, workspace/establishment scope, membership epoch/frontier, signing-key fingerprints and PAKE transcript hash into the Noise prologue.
- The TypeScript codec has strict encode/decode and canonical round-trip tests. Android JNI exposes the binding retained by the live Noise TCP connection so `verifyAuthenticatedChannel` can validate actual channel state rather than trusting a session object supplied by the caller.
- Windows PAKE enrollment exposes initiator-connect and responder-accept helpers over the same bounded Noise TCP implementation. A Windows regression test verifies a real localhost TCP handshake and chunked message exchange.
- Remaining: wire the authenticated session into Windows/Android pairing UX and the Windows listener/accept worker, advertise the real TCP endpoint through LAN discovery, persist pairwise credentials with Android Keystore/Windows DPAPI, and run physical Windows↔Android acceptance. Production stays `SINGLE_DEVICE`.


## 2026-12-01 — cross-platform Noise RPC and full session-engine simulation

- Android now has `P2pNoiseReplicationTransport` plus `runP2pNoiseReplicationSession`, which binds the opaque native Noise handle to the existing bounded replication-session engine.
- Windows native now has `P2pNoiseReplicationConnection`, a matching APPNSV02 sequential RPC client/responder API. It checks the live Noise role and binding, resolves local/peer P-256 keys from the SQLite membership registry, checks the accepted membership frontier on every request, and delegates inbound page/repair writes to the existing membership-fenced SQLite transactions.
- The RPC operations are common across both implementations: `get_page`, `apply_page`, `ack_page`, `get_frontier`, `get_range`, `apply_repair`, `ack_repair`. The joiner/initiator issues requests; the inviter/responder calls `serve_one` on a dedicated worker.
- A new end-to-end in-memory test runs the actual `replicateP2pSession` engine over paired RPC transports with deliberately missing, previously acknowledged event rows. It verifies bidirectional anti-entropy convergence and unchanged normal peer cursors.
- CI on commit `cfdc51174c4200af6f65938bc6d238b59e517708`: Quality Checks green; Windows Native green with 147 tests, formatting, Clippy, executable and installer build; Web Deploy green. Published release `v1.2.89`.

Still open: GUI/worker lifecycle, LAN TCP endpoint advertisement, actual pairing/session creation from the UI, persistent pairwise credential wrapping, physical Windows↔Android interoperability, sparse-gap inventory beyond contiguous prefixes, tombstone compaction and fault-injected disconnect/restart/revocation tests. Production remains `SINGLE_DEVICE`.


## 2026-12-01 — PAKE TCP orchestration and endpoint advertisement

Implemented directly on `main`:

- Android's native `PakeCorePlugin` now provides bounded TCP listener, accept, connect, framed send/receive and explicit close operations. It binds only to a concrete IPv4 LAN interface, validates the selected remote source address, applies bounded accept/read timeouts and validates APPPAKE1 frame magic, version, type and exact payload length before allocating or returning a frame.
- Added the shared TypeScript APPPAKE1 codec with round-trip and malformed-frame tests. Added inviter and joiner PAKE-over-TCP orchestration using the existing native PAKE handles; the PIN, verifier state and session key remain in Rust/native memory. The inviter validates the invite context against device IDs and membership scope before accepting a connection. Both sides compare the confirmed transcript hash.
- Added Android transport lifecycle helpers that bind PAKE and Noise listeners before discovery advertises their actual, distinct ports. The resulting PAKE session key is consumed by the native Noise handshake; no PSK or transport key crosses into TypeScript.
- LAN discovery v1 now accepts an optional complete pair of `pakePort` and `noisePort`. Partial, zero or duplicate ports are rejected. Older presence-only peers remain compatible. Windows exposes a listener-pair binder on one explicit LAN interface and displays advertised endpoint ports without treating them as trusted.
- Windows native now exposes inviter and joiner orchestration over separate PAKE and Noise TCP endpoints. The responder starts its replication worker only after Noise binding and the existing SQLite signed-membership checks succeed.

Security and integration constraints:

- PAKE success is not membership admission. Both devices must already have the appropriate durable signed membership entries, active registry state, matching membership frontier and registered signing-key fingerprints before the replication adapter will start.
- Discovery remains unauthenticated metadata. Source IP, PAKE context, PAKE transcript, Noise identity and signed membership are checked independently.
- The Windows listener-pair API is not yet wired into the Win32 pairing UI, and the Android listener helper is a native service API rather than a completed pairing screen. The exact ports must be advertised only while the listeners are active.
- Automated CI and localhost tests do not prove physical Windows↔Android interoperability. No physical acceptance run is recorded here. Keep production topology `SINGLE_DEVICE`.



## 2026-12-01 — atomic IndexedDB Genesis bootstrap slice

Source committed on `main` through `aa3a54d8754e07e0d0cc5816a4f438f8b817220b`:

- The IndexedDB membership repository now exposes `provisionTrustedGenesis`, which evaluates the canonical event with Rust before persistence and commits the trusted anchor, accepted Genesis event, owner registry projection and evaluation state in one strict transaction.
- The command boundary `buildAndProvisionLocalMembershipGenesis` validates the initial owner-only event shape and delegates signing to the existing Rust/WASM event builder plus platform signing identity. It does not duplicate canonical encoding or authorize the event independently.
- Regression tests cover accepted provisioning, rejection without partial state, repeated initialization and invalid draft rejection.

CI evidence is pending and must be checked before marking this slice verified. The Windows SQLite equivalent is not implemented by this change. Next: port the atomic Genesis transaction to Windows SQLite with shared canonical fixtures, then implement the two-sided signed admission transaction bound to the confirmed PAKE transcript. Production remains `SINGLE_DEVICE`.
