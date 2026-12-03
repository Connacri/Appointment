# P2P Membership Ledger — Normative Contract

Status: normative contract; **Rust evaluator, Windows SQLite and IndexedDB membership repositories are implemented in substantial part; application-level admission, complete platform parity and production acceptance remain open**.
Scope: coordinator-free Windows/Android membership admission, revocation and role governance.
The Rust `no_std + alloc` evaluator, canonical event builder and versioned WASM ABI are implemented. Windows SQLite and IndexedDB both persist trusted anchors, immutable event history, evaluator-derived projections and membership cursors with bounded inbound apply. Both adapters now expose atomic trusted-Genesis provisioning: IndexedDB through `buildAndProvisionLocalMembershipGenesis`, Windows SQLite through `PmsDatabase::provision_trusted_membership_genesis` (merged on `main` via PR #53). Current-main CI/rollback verification remains to be recorded.
Windows CNG and Android Keystore signing providers exist. Native PAKE/Noise transport components exist, but no complete inviter/joiner workflow durably admits both endpoints and enables business replication. Production remains `SINGLE_DEVICE`.

## 1. Security and topology invariants

1. A discovered LAN peer is untrusted presence metadata. Discovery never changes topology,
   authorization or mutation capability.
2. The inviter displays a one-time ten-digit ASCII PIN. The joining installation enters it.
   Mutual SPAKE2+ confirmation, explicit inviter approval and a valid signed admission event
   are all required before the joining device is an active member.
3. Membership is scoped to both `workspace_id` and `establishment_id`. A valid event in one
   scope is invalid in every other scope.
4. Device identity is a random, non-reusable device ID bound to a P-256 public key. Reinstalling
   or rotating a device key creates a new device identity; a revoked ID is never reactivated.
5. Private signing and recovery keys are non-exportable platform secrets where supported.
   Private keys, PINs, PAKE scalars, session keys and Noise PSKs are never replicated or logged.
6. Membership state is derived from immutable signed events. Registry rows are rebuildable
   projections, not trust anchors. Supabase is not a LAN authority or coordinator.
7. No wall-clock last-write-wins rule is permitted. Missing causal dependencies remain pending;
   equivocation and incompatible concurrent governance changes remain explicit conflicts.
8. A local device action is not global membership confirmation. During partitions, a device
   cannot know about an unseen revocation. Business operations from a device whose membership
   frontier is stale must remain provisional or be withheld according to the business command
   capability contract.

## 2. Canonical event and causal rules

The existing bounded membership envelope carries protocol version, workspace and establishment,
actor device and sequence, previous actor event ID, sorted causal frontier, administrator-set
digest, target identity/key, role, capabilities, PAKE transcript hash, issue time, reason,
recovery proof and sorted administrator signatures.

The ledger evaluator must enforce:

- Event ID equals the hash of the canonical unsigned event bytes. Same ID with different bytes
  is equivocation and must never overwrite the first event.
- Each actor has one immutable sequence chain. Sequence N must reference the exact accepted
  event at N-1. Two different event IDs at the same actor sequence create an actor-chain fork;
  neither branch advances the accepted actor frontier.
- Every causal-frontier entry must resolve to the exact event at that device sequence. Unknown
  dependencies are persisted as pending; they are not guessed from a sequence number alone.
- The event's administrator-set digest is computed from the derived active administrator keys
  at exactly its causal frontier. The verifier must never use the receiver's current registry
  as a substitute for that historical set.
- The actor must be an active administrator at the event's causal frontier. The actor must also
  be one of the event's valid signers.
- Genesis requires owner authorization and recovery-key proof of possession. Device admission
  requires a PAKE transcript hash and explicit approval. Admission/role changes cannot grant
  administrator rights. Adding/removing administrators and rotating recovery authority require
  a strict majority of the active administrator set at the event's causal frontier.
- Removing an administrator excludes the target from the signing quorum. The target's own
  signature never authorizes its removal.
- P-256 signatures on the wire must be canonical low-S signatures. Inputs produced by a platform
  signer may be normalized before encoding; received non-canonical signatures are rejected.

### 2.1 Trusted genesis is an external trust anchor

A genesis event must never establish its own trust merely because it is self-signed. The evaluator
API must require a separately provisioned `TrustedGenesisAnchor` containing at least the exact
workspace ID, establishment ID, owner device ID and owner P-256 public key. The anchor is
created by the establishment-creation flow and persisted independently from the untrusted event
log. Genesis is accepted only when its scope, actor, target device ID and target public key match
that anchor, its administrator-set digest is the canonical digest of the anchored initial admin
key, its owner signature verifies, and its recovery-key proof of possession verifies.

A recovery checkpoint must itself be authenticated by the previously trusted recovery process;
a checkpoint supplied by an arbitrary peer or reconstructed solely from its claimed registry is
not a trust anchor. Missing, mismatched or corrupt anchor/checkpoint data fails closed. The
evaluator must not silently promote the first event in a received batch to trusted genesis.

This explicit input is required because signature verification against a key set extracted from
the same untrusted genesis event would prove only self-consistency, not owner authorization.

## 3. Deterministic concurrent-event policy

- Independent admissions of different device IDs may both apply when each event verifies against
  the same unchanged administrator set and their causal dependencies are complete.
- Concurrent changes to the same device are security-sensitive. Revocation wins over a
  concurrent role change or admission for that same device ID. The device ID remains revoked;
  re-admission requires a fresh device ID and key.
- Concurrent administrator-set changes (add, remove, or recovery rotation) are never ordered by
  arrival time, timestamp, node ID or lexicographic event ID. Preserve all signed branches and
  freeze further administrator-set mutations at their last common causal frontier.
- Resolution of an administrator fork requires a dedicated versioned resolution event that
  references every conflicting event, includes all of them in its causal frontier, and is signed
  by a strict majority of the administrators trusted at the common ancestor. Its selected
  resulting administrator set is canonical and fully validated. If that quorum is unavailable,
  the fork remains frozen; no peer may invent a winner.
- A device revocation is effective for events causally after the revocation. Events concurrent
  with a revocation are retained but classified as disputed/provisional until deterministic
  policy or an explicit authorized adjudication resolves them. This avoids silently discarding
  offline work while preventing a revoked device from being treated as globally current.
- A stale or incomplete membership frontier cannot authorize a new admission, administrator
  change, key rotation or production replication session.

The dedicated administrator-fork resolution event requires a membership protocol version bump;
do not add a new event kind silently to version 1 peers that correctly reject unknown kinds.

## 4. Persistence model — SQLite and IndexedDB parity

Both stores must persist the same logical records and enforce the same unique keys and limits.

| Logical store | Required fields / constraints |
|---|---|
| Membership event log | Scope, 32-byte event ID, actor ID/sequence, previous event ID, canonical encoded bytes, kind, receive metadata and evaluator status. Unique by scoped event ID; retain forks. |
| Actor chain frontier | Scope, actor ID, accepted sequence and exact event ID. Updated only after causal and signature validation. |
| Derived device registry | Scope, device ID, public key, role, capabilities, active/revoked status, admission/revocation event IDs and derived membership frontier digest. Rebuildable from event log. |
| Membership peer cursor | Scope, peer ID, last durably applied membership page cursor. Monotonic and transactionally advanced. |
| Membership conflicts | Scope, conflict ID, conflicting event IDs, common ancestor frontier, status and resolution event ID. Never delete unresolved evidence. |
| Recovery metadata | Public recovery-key identity and rotation event reference only. Private recovery material remains outside both databases. |

Inbound membership pages must be one transaction over event append, event-ID equivocation checks,
causal dependency evaluation, derived registry/frontier updates, conflict snapshots and peer cursor.
A failure rolls back all of them. A retry is idempotent. A page cannot advance a cursor while any
event it claims to have durably applied is missing or malformed.

Local membership mutation must atomically persist the signed immutable event and its derived
projection. Registry state must be reproducible by replaying the event log from a trusted genesis
or recovery checkpoint. Checkpoints may accelerate replay but never replace the signed history.

SQLite and IndexedDB schema changes must be additive and migration-safe. No destructive reset,
silent key regeneration or automatic re-bootstrap is allowed when membership data is missing or
corrupt. Corruption or missing genesis must fail closed and surface a recoverable diagnostic.

## 5. Required evaluator API and state transitions

The pure Rust evaluator should accept a trusted genesis/checkpoint plus an unordered bounded set
of canonical events and return:

- accepted events in deterministic causal order;
- pending events with exact missing dependencies;
- rejected events with stable machine-readable reason codes;
- actor-chain equivocation records;
- administrator-set forks and their common ancestor;
- derived active/revoked device registry and canonical frontier digest.

The evaluator must be pure and deterministic. Persistence adapters own transactions; platform
key providers own signing. Rust is the sole membership authorization implementation. The Web runtime
calls it through a bounded, versioned WASM ABI; TypeScript tests may verify byte encoding, ABI
transport and adapter behavior, but must not reimplement authorization or independently select
accepted membership events. The same canonical conformance fixtures must run against native Rust
and WASM, with persistence-adapter tests verifying that stored projections match evaluator output.

## 6. Acceptance gates

Do not enable multi-device business writes until all of these pass:

1. Canonical event vectors, malformed encoding, signature, quorum, scope and replay tests.
2. Out-of-order dependency arrival, missing parent, actor sequence fork and same-ID/different-bytes
   equivocation tests.
3. Concurrent admin add/remove/recovery rotation permutations produce the same frozen conflict
   state on every permutation and every platform.
4. Revocation-versus-role-change and revocation-versus-offline-business-event tests preserve
   evidence and never silently authorize stale membership.
5. SQLite and IndexedDB transaction rollback, restart, replay, rebuild-from-log and cursor tests.
6. Windows and Android use the same event bytes, key identities and evaluator vectors.
7. Physical LAN pairing proves that discovery alone does not grant access; PIN expiry, five-attempt
   lockout, cancellation, restart and revocation are exercised on actual devices.
8. Only after membership is durable and authenticated may the Noise transport, durable ACK,
   reconnect, anti-entropy and business replication be enabled.

Until these gates pass, keep production P2P and multi-device business mutations fail-closed.

## 7. Implementation status — 2026-11-29 (historical snapshot; superseded by §8)

The pure Rust evaluator is now implemented in `pake-core/src/membership_state.rs`. This section records implementation state; the normative rules above remain the protocol contract.

Implemented:

- `TrustedGenesisAnchor` is provisioned independently of the replicated log. `MembershipEvent::verify_trusted_genesis` binds Genesis to the exact workspace, establishment, owner device, owner public key, singleton initial admin digest, owner signature and recovery-key proof.
- The structural analyzer in `membership_ledger.rs` checks bounded event batches, canonical IDs, complete signed-envelope consistency, actor sequence forks and exact causal dependencies. Same event ID with a different signed envelope is an equivocation, not an alternate delivery. Collect the required signatures before replicating the immutable envelope; partial signature-set merging is not implemented.
- The evaluator filters scope before DAG analysis, reconstructs each event's own causal snapshot, and verifies the actor and signatures against the administrators active at that snapshot.
- Independent admissions to distinct device IDs are accepted deterministically.
- Concurrent administrator-set changes are frozen at their common ancestor; descendants are kept pending. A concurrent non-governance event authored by an administrator being removed is disputed rather than accepted from its stale frontier.
- Concurrent revocation takes precedence over a conflicting role mutation; both signed records remain in the log. Concurrent duplicate revocations are idempotent.
- Conflicting same-device mutations are retained as disputed evidence. The final registry is derived only from accepted events and the output includes the maximal accepted actor frontier and its digest.
- Transitive ancestry uses a compact bitset matrix rather than a per-event tree of ancestor IDs. At the current 4096-event batch bound, the ancestry matrix is approximately 2 MiB; it does not allocate millions of B-tree nodes for a linear history.

Verification on the membership evaluator code commit `5d9ba130b6168bfcffe7630402bfaf60af44176f`: PAKE Core workflow `46260927589` passed formatting, 37 Rust tests, Clippy and cargo-audit. The later application quality run `46262560005` passed production build, TypeScript, 359 regression tests, Android JNI, P2P mutation-boundary and data-contract checks; Windows Native also completed successfully.

Still open:

- At the time of this historical snapshot, no durable membership repository existed. Windows SQLite persistence was added later and is documented in §8; IndexedDB membership parity remains open.
- No Windows CNG/DPAPI or Android Keystore signing-key provider, no user-facing inviter/joiner workflow, and no authenticated Noise transport.
- No durable ACK/retry, reconnect/anti-entropy, event-range repair, or portable membership recovery/checkpoint format.
- No business-event replication or domain-specific conflict resolution for reservations, room inventory or finance. Those domains must not use LWW.
- The versioned administrator-fork resolution event is intentionally absent; adding it requires a protocol version bump.
- Cross-platform persisted conformance and physical LAN pairing/revocation tests remain mandatory.

**Safety gate unchanged:** keep `SINGLE_DEVICE`. The later Windows SQLite slice does not close the IndexedDB, platform-key, authenticated-transport or business-invariant gates.


## 9. Extracted membership core — 2026-11-30

Implemented on `main` at source snapshot `b93f810e25a189bffda7c3116d11b5ff15a15360`:

- The three production modules (`membership.rs`, `membership_ledger.rs`, `membership_state.rs`) now live under `pake-core/membership-core` in package `appointment-membership-core`.
- The package uses `#![no_std]` and `alloc`, with `blake2` and `p256` configured without default features. It contains no PAKE session runtime, OS RNG, clock, persistence, transport or platform private-key storage.
- `appointment-pake-core` depends on and re-exports the new crate, preserving the native public API. The old module copies were removed.
- The `pake-core` Cargo workspace runs tests and Clippy for both packages.
- Quality Checks run [46323357461](https://github.com/Connacri/Appointment/actions/runs/46323357461) passed all nine required jobs. In particular, workspace membership/PAKE tests, Clippy and `cargo check -p appointment-membership-core --target wasm32-unknown-unknown --locked` passed.

The versioned wrapper is now implemented in `pake-core/membership-wasm` using wasm-bindgen. It accepts bounded canonical anchor/event bytes, calls only the Rust evaluator and returns deterministic binary results with stable error codes. It does not access storage, networking, clocks, PAKE runtime secrets or private keys. A valid signed Genesis wire fixture is evaluated twice to prove deterministic output; unsupported versions and trailing bytes produce stable error responses. The wire contract is documented in [P2P_MEMBERSHIP_WASM_ABI.md](P2P_MEMBERSHIP_WASM_ABI.md).

Quality Checks run [46323993692](https://github.com/Connacri/Appointment/actions/runs/46323993692) passed workspace tests, Clippy and both no_std core and wasm-bindgen wrapper compilation for `wasm32-unknown-unknown`. PAKE Core run [46323993664](https://github.com/Connacri/Appointment/actions/runs/46323993664) passed dependency audit and committed the generated lockfile. This does not yet prove invocation from the actual browser runtime: the lazy TypeScript loader and production asset-generation path have now been added, but the strict TypeScript binary codec and thin evaluator adapter are now implemented and Node-tested; browser/WebView lazy-loader invocation remains open under [issue #34](https://github.com/Connacri/Appointment/issues/34). A deterministic Rust-signed Genesis request now passes through the generated WASM module in Node and is decoded by the TypeScript adapter. IndexedDB membership parity in [issue #33](https://github.com/Connacri/Appointment/issues/33) must follow that runtime gate. Production remains gated to `SINGLE_DEVICE`.

## 8. WASM portability gate — 2026-11-30

The current `pake-core` crate is not yet the WASM build unit. Source inspection found that the three production membership modules use `alloc` collections and cryptographic primitives, while the crate root also compiles the SPAKE2+ runtime with OS `sys_rng`, `std::sync` and `std::time`. The membership modules should be extracted into a dedicated `no_std + alloc` crate and re-exported by `pake-core` to preserve Windows/Android callers. A thin versioned WASM ABI should expose only bounded canonical event/anchor evaluation; private keys, PAKE runtime secrets, persistence and transport remain outside it. This is an architectural finding, not proof of target compilation. Track implementation and conformance in [issue #34](https://github.com/Connacri/Appointment/issues/34). IndexedDB parity remains tracked separately in [issue #33](https://github.com/Connacri/Appointment/issues/33) and must follow the WASM gate.

## 8. Current implementation delta — 2026-11-30 (main e46432c)

The previous statement that no membership persistence exists is superseded for the Windows SQLite implementation slice. Current evidence is the source commit `a51e255ad45e61612aa445e5109d331ef3b7ee27` and Quality Checks run `46320786125`.

Implemented:
- Pure Rust deterministic evaluator in `pake-core/src/membership_state.rs`, requiring an external `TrustedGenesisAnchor`.
- SQLite migrations 11/12 and repository in `windows-native/src/database_membership.rs`.
- Atomic inbound transaction includes canonical event append, same-ID/different-envelope evidence, complete-history evaluation, registry/conflict/evaluation projection and peer cursor advancement.
- Local signed-event append verifies canonical encoding, exact local actor and scope, trusted anchor and historical authorization; it persists event and projections atomically and does not advance a peer cursor.
- Repository tests cover migration idempotence/preservation, multiple actor events at one sequence, local append/replay, inbound replay, cursor mismatch, malformed-page rollback, equivocation fail-closed behavior, anchor replacement refusal, empty-page cursor skipping and SQLite reopen durability.
- Quality Checks run `46320786125` passed all 9 jobs, including Windows Native Rust format/tests/Clippy, PAKE core tests/lint/audit, Android JNI, TypeScript, regression, P2P mutation-boundary and data-contract validation. Web Deploy `46320786260` and Production Release `46320786136` also passed; release v1.2.70 was published.

Still missing:
- IndexedDB membership persistence parity: no browser/Android membership anchor, immutable membership log, equivocation evidence, registry/conflict/evaluation projection or membership peer-cursor repository exists. Tracking issue: [#33](https://github.com/Connacri/Appointment/issues/33).
- A reviewed Rust/WASM interface to reuse the exact evaluator in Web/Android. Do not create a second TypeScript authorization evaluator.
- Authenticated checkpoint/recovery; evaluator input is bounded to 4,096 events and SQLite currently reloads/re-evaluates the stored history for inbound pages.
- Windows CNG/DPAPI, Android Keystore and WebCrypto signing-key providers; end-to-end inviter/joiner orchestration and durable signed admission.
- Authenticated Noise transport, durable ACK/retry, reconnect, anti-entropy, event-range repair and business-event replication.
- Physical cross-platform pairing/revocation/recovery evidence and independent cryptographic review.

**Safety gate:** retain `SINGLE_DEVICE`; no production multi-device business mutations until IndexedDB parity, platform keys, authenticated transport, transactionality and domain invariants pass.


## 9. Governance-quorum adversarial coverage — 2026-11-29

The evaluator test suite now includes:
- RemoveAdmin followed by RotateRecovery, with three permutations of event arrival order and equality checks across accepted IDs, registry, recovery key, frontier, pending/rejected/disputed events and administrator forks.
- Invalid recovery proof: the event is rejected and the previous recovery key remains authoritative.
- Three-administrator removal: only the two remaining administrators form the quorum. The target administrator's signature is ineligible, and a single remaining administrator is insufficient.

Web persistence remains a separate gap: the Capacitor `PakeCoreBridge` exposes SPAKE2+ only, not membership evaluation. Do not implement a TypeScript shadow evaluator. A reviewed Rust/WASM bridge is required before IndexedDB may activate membership projections; until then it must fail closed.


## 10. Local SQLite append API — 2026-11-29

Added `append_local_membership_event` alongside the inbound peer-page API. The local method:
- Requires the signed envelope actor ID to equal the caller-supplied local device ID.
- Requires canonical encoding, trusted anchor and exact establishment scope.
- Atomically appends the event and rebuilds membership registry/conflict/evaluation projections.
- Does not advance any peer cursor.
- Returns idempotently for an identical envelope; same event ID with different envelope is retained as equivocation and freezes the projection.
- Rolls back locally authored events rejected by historical authorization; valid pending/disputed events are retained for deterministic reconciliation.

The implementation and tests passed Quality Checks run `46320786125` on source commit `a51e255ad45e61612aa445e5109d331ef3b7ee27`. IndexedDB parity remains blocked on exposing the same Rust evaluator to Web; no TypeScript shadow evaluator is allowed.


## 10. Implementation status — 2026-12-02

Audited against `main` at `79fead8d357ef983322439ffd746e3b3f834485d` (2026-12-03).

| Layer | Verified implementation | Remaining acceptance |
|---|---|---|
| Rust policy | Canonical event codec, trusted Genesis anchor, bounded DAG analysis, historical evaluator, deterministic conflict classification | Independent cryptographic review and adversarial/fuzz vectors |
| Windows identity | CNG non-exportable P-256 signing provider and native signed-event builder | Real establishment bootstrap and signed admission UI flow |
| Android identity | Android Keystore P-256 provider and TypeScript signer orchestration | Real establishment bootstrap and signed admission UI flow |
| Windows persistence | SQLite atomic trusted Genesis, immutable event/equivocation log, registry/conflict/evaluation projections and peer cursors | Current-main CI/rollback verification; complete establishment-creation and admission command wiring |
| Web/Android-WebView persistence | IndexedDB v18 repository, WASM Rust evaluator, accepted-only local append, atomic inbound pages and atomic Genesis provisioning | Browser/WebView runtime fault and concurrency evidence |
| PAKE | Rust SPAKE2+ core, native Windows/Android bridges, bounded invitations and transcript hash | Issue #57: target-key proof of possession, actual Windows/Android UI call sites and two-sided durable admission |
| Noise | Windows PAKE→Noise TCP orchestration and Android native Noise TCP operations | End-to-end platform wiring, physical interoperability and fault tests |
| Authorization/session fence | Signed-membership endpoint identities, active-member/key fingerprint checks, revision revalidation and live-channel binding contract | Physical authenticated channel proof and complete app session lifecycle |

### Current non-negotiable boundary

- PAKE confirmation is not membership admission.
- A Noise handshake is not permission to mutate PMS data.
- A local Genesis event is not trusted unless its external owner anchor and recovery proof are validated.
- A membership event is not committed locally unless the Rust historical evaluator accepts it.
- An inbound page is not acknowledged until its event/projection/conflict/cursor transaction commits.
- A peer with stale or revoked membership cannot be treated as globally current. Partitioned business operations remain provisional or withheld under the domain capability policy.
- No production multi-device writes until both endpoints have durably accepted the same signed membership history and all physical/security gates pass.

The next work item is issue #57: wire the existing admission primitives into the Windows/Android user flow, add target-key proof of possession bound to the exact PAKE transcript and scope, then commit and verify the same signed `admit_device` envelope durably on both endpoints. The Windows SQLite atomic Genesis bootstrap is already present on `main`. See [P2P_IMPLEMENTATION_PLAN.md](P2P_IMPLEMENTATION_PLAN.md) and [P2P_PHYSICAL_ACCEPTANCE.md](P2P_PHYSICAL_ACCEPTANCE.md).
