# Appointment — P2P implementation plan

Status: active engineering plan. This document tracks implementation and release gates; it is not a protocol implementation or a substitute for the data contract.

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
7. Booking overlap/conflict detection and durable conflict registries have implementation slices in IndexedDB and native SQLite. Cross-platform live replication and complete resolution parity remain open.

## Critical gaps — do not mark production-ready

- The Rust PAKE core is not yet integrated into the Windows executable or Android APK.
- No complete signed device identity, signed membership grant, persistent membership governance, key rotation or revocation protocol is integrated end-to-end.
- No selected and implemented authenticated encrypted peer transport exists. A derived candidate Noise PSK is not an operational Noise channel.
- Discovery remains presence-only.
- No complete live Windows↔Android replication session, durable ACK protocol, anti-entropy, event-range recovery or multi-hop relay is verified.
- The TypeScript topology contract currently models an authority input. The runtime must be redesigned/verified so neither Supabase nor any peer is a mandatory coordinator, while authorization and registry-epoch safety remain fail-closed.
- The local mutation boundary must atomically commit business projection, immutable event, outbox/tombstone and relevant conflict state. A successful UI response must follow durable commit.
- Cross-platform physical-device tests, crash/restart tests, partition tests, adversarial protocol tests and independent cryptographic review are outstanding.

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

- Integrate the Rust PAKE core through a narrow opaque-handle API on Windows and Android.
- Keep PIN, KDF intermediates, verifier secrets and session keys inside Rust-owned zeroizing memory.
- Benchmark Argon2id on the slowest supported Android hardware.
- Implement platform key storage (Windows DPAPI; Android Keystore where available).
- Define canonical device identity, workspace/establishment scope binding, signed grants, role authorization, membership epochs, revocation and key rotation.
- Persist membership state transactionally and make enrollment recovery idempotent.
- Add rate limiting that survives process restart where appropriate without persisting the PIN.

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

Implement Phase 1 as a vertical slice: define the signed admission-grant and persistent membership-registry contract, add schema/migration and transaction tests, then integrate the Rust PAKE core into one native platform before porting the same ABI to the second platform. Do not begin business-data replication before this slice is proven.

## Evidence and status discipline

Every status change must cite a commit, test name/result, CI run or reproducible device-test record. A source file or passing unit test alone does not prove end-to-end behavior. Update this plan only after inspecting the current `main` state; never infer completion from historical notes.
