# Appointment PMS — P2P Physical Device Acceptance

Status: **NOT RUN — no physical-device interoperability result is claimed.**
Merge waiver (project owner instruction, 2026-12-01): PR #44 may be merged as non-production replication infrastructure without physical-device validation. This waiver applies to code integration only; it does not waive any production-release or `MULTI_DEVICE` activation gate.
Release policy: production remains `SINGLE_DEVICE`. All physical hardware tests in this document remain mandatory before enabling multi-device operation or advertising P2P as production-ready.

This document is the execution record for the final Windows/Android P2P acceptance. CI, unit tests, emulators, mocked transports, source inspection and APK compilation are necessary but do not satisfy physical acceptance.

## 1. Required hardware matrix

Run every row on the actual supported devices and installed builds. A successful Windows↔Android run in one direction does not cover the reverse invitation role.

| ID | Inviter | Joiner | Required |
|---|---|---|---|
| HW-01 | Windows 11 x64 PC A | Windows 11 x64 PC B | Yes |
| HW-02 | Windows 11 x64 PC | Android phone/tablet | Yes |
| HW-03 | Android phone/tablet | Windows 11 x64 PC | Yes |
| HW-04 | Android device A | Android device B | Yes |

At least two distinct physical devices are required for each platform pair. Record exact model, OS/build, CPU architecture, app version, package/signing identity and repository commit. Android must cover every ABI shipped in the release; Windows must use the actual packaged native companion, not a developer-only test binary.

## 2. Pairing and trust acceptance

| ID | Scenario | Expected result |
|---|---|---|
| PA-01 | Discover a peer on the same LAN | Presence only; no membership or mutation permission is granted |
| PA-02 | Pair with valid one-time PIN and explicit inviter approval | Both endpoints complete PAKE confirmation; same transcript hash; signed admission durably committed on both before activation |
| PA-03 | Wrong PIN | No session activation; bounded failure counter; no secret or PIN in logs |
| PA-04 | Exhaust PIN attempts | Invite invalidated; retry requires a new invite and PIN |
| PA-05 | Expired/cancelled invite | All dependent PAKE handles invalidated; replay rejected |
| PA-06 | Modify workspace or establishment in invite context | Join rejected before PAKE completion |
| PA-07 | Modify inviter/joiner device ID, target public key, target-key proof, PAKE transcript hash or membership frontier | Admission rejected; no membership row created |
| PA-08 | Replay old PAKE messages, admission grant or consumed handles | Rejected; no duplicate activation |
| PA-09 | Revoke inviter or joiner during enrollment | Admission fails closed; no new active member |
| PA-10 | Reinstall or rotate a device identity | New identity required; revoked identity is never reactivated |

## 3. Authenticated transport and replication

| ID | Scenario | Expected result |
|---|---|---|
| TR-01 | Establish authenticated encrypted channel after durable admission | Channel peer key is cryptographically bound to the signed membership public key |
| TR-02 | Substitute peer key or relay a handshake to another identity | Handshake/channel binding fails |
| TR-03 | Send malformed, oversized, wrong-version or out-of-scope frame | Frame rejected within configured bounds; process remains healthy |
| TR-04 | Replicate bidirectionally in bounded pages | No cursor advances before durable receiver commit and exact ACK |
| TR-05 | Drop ACK after receiver commit, then reconnect | Exact committed page is recognized and re-ACKed without duplicate apply |
| TR-06 | Drop connection before receiver commit | Sender retries; receiver applies exactly once |
| TR-07 | Revoke a peer while a session is open | Next page is denied; no further business mutation is accepted from that peer |
| TR-08 | Restart either endpoint during transfer | Durable cursor and event history recover; no silent cursor skip or data loss |
| TR-09 | Deliver duplicate, reordered and overlapping pages | Idempotent apply; causal gaps remain pending; no false ACK |
| TR-10 | Generate event history beyond one page and beyond configured bounds | Bounded memory and work; subsequent pages continue without starvation |

## 4. Network and fault-injection matrix

Run each relevant test with the real LAN hardware and operating systems:

- Stable Wi-Fi/Ethernet on one subnet.
- Wi-Fi to Ethernet mixed path.
- Multicast blocked, client/AP isolation enabled, and firewall rules denying the transport port.
- DHCP address change and network interface switch while paired.
- Link loss during PAKE, immediately after admission, during frame transfer, after durable commit and before ACK.
- Process termination and OS restart on both sender and receiver at each durable boundary.
- Duplicate packets, delayed packets, reordered packets, truncated frames and invalid lengths.
- Clock skew and device sleep/resume.
- High event volume with concurrent local PMS activity.
- Partition followed by reconnect and full missing-range repair.

A network failure must be visible as unavailable/retryable/provisional. It must never be represented as a successful global synchronization.

## 5. PMS business invariants

Validate the real UI and durable databases on both devices:

- Two devices attempt overlapping reservations for the same room/time interval while disconnected.
- Concurrent edits and cancellation of the same reservation.
- Resource/room removal or deactivation while a reservation is pending.
- Stock decrement and transfer against the same available quantity while disconnected.
- Invoice/payment sequence and duplicate command replay.
- A revoked or stale-membership device attempts each critical mutation.
- A local pending operation is reconciled after reconnect.

Expected outcomes must follow the normative `DATA_CONTRACT.md` and command capability policy. A partition cannot provide global exclusivity without coordination or preallocated rights: an operation without such rights must remain explicitly provisional or be withheld. Never silently convert a provisional reservation or stock movement into a globally confirmed operation.

## 6. Persistence, recovery and parity

For every platform pair:

- Compare event IDs, canonical event bytes, membership frontier, peer cursors and materialized business projections after convergence.
- Close and reopen the Windows SQLite database; force-stop and relaunch Android WebView/IndexedDB.
- Verify no lost events, duplicate business records, skipped cursor ranges or changed hotel/establishment identity.
- Verify that a missing/corrupt trust anchor fails closed and does not silently regenerate identity or initialize a new membership history.
- Verify old/revoked device identities cannot resume after app restart.
- Verify local data remains intact when transport, PAKE, membership evaluation or migration fails.

## 7. Evidence required for each test

Record, without secrets:

- Test ID and pass/fail/block status.
- UTC start/end time and operator.
- Device model, OS/build, architecture and network path.
- App version, package identity, signing identity fingerprint and exact Git commit SHA.
- Sanitized logs from both endpoints, relevant event IDs/frontiers/cursors and database consistency checks.
- Screen recording or reproducible capture for UI-visible outcomes.
- Fault injection method and recovery result.

Never capture or retain PINs, PAKE scalars, verifier material, session keys, Noise PSKs, private signing keys, access tokens or raw credentials in test artifacts.

## 8. Final release gate

All of the following are mandatory before production multi-device activation (they are not prerequisites for merging PR #44 as non-production scaffolding under the explicit waiver above):

1. All hardware rows HW-01 through HW-04 pass.
2. All pairing, transport, fault, business-invariant and recovery tests pass; no unresolved blocker is waived by CI.
3. Windows SQLite and Android IndexedDB produce equivalent accepted membership state and business projections for the same event history.
4. Anti-entropy and missing-range repair are implemented and physically verified.
5. An independent cryptographic/security review has no unresolved critical or high findings.
6. CI is green on the exact candidate commit and the exact candidate release artifacts are the artifacts physically tested.
7. The release owner explicitly approves the evidence package.

Until production gates pass: keep production `SINGLE_DEVICE`; do not advertise multi-device replication as available. PR #44 may be merged under the merge-only waiver above without changing this release gate.

## 9. CI build evidence (not physical acceptance)

The following builds are reproducible CI artifacts only. They do not satisfy any hardware, interoperability, security or business-invariant test above.

### Earlier candidate

- Workflow: [Android Native (Capacitor), run 428](https://github.com/Connacri/Appointment/actions/runs/46533255903)
- Quality workflow: [Quality Checks, run 2004](https://github.com/Connacri/Appointment/actions/runs/46533256018)
- Candidate commit: `6a1ffe274db74960813faa4031beff942581853f`
- Artifact: `appointment-android-debug.zip` (contains `app-debug.apk`)
- ZIP SHA-256: `f156496ff337f662a782d4a5c23be0ce5b42538cf3d168487902cc4689ea5a67`
- APK SHA-256: `9e6b10b55af438311bc7c4fc5b658f45ae29f7088d237ae91e90a9b16ed70090`
- Artifact ID: `15431789855`; expiry 2026-12-14T23:08:02Z.

### Latest authenticated-session fence candidate

- Candidate commit: `4512a25e361bfabf7ec3c2aeb6b6498f03e49e88`
- [Quality Checks, run 2010](https://github.com/Connacri/Appointment/actions/runs/46534392200): all required jobs passed, including regression tests, TypeScript, production build, Android JNI, Rust PAKE, Windows SQLite/P2P tests and Clippy.
- [Android Native (Capacitor), run 434](https://github.com/Connacri/Appointment/actions/runs/46534392262): debug APK compilation and Android unit tests passed.
- Artifact: `appointment-android-debug.zip`, ID `15434170353`, expiry 2026-12-14T23:14:28Z.
- ZIP SHA-256: `2f507b96f4b0cb96318bc6e4667577dfe21a4b4dd94e202642de6994386499e2`
- APK SHA-256: `e4e04d6b3aa65b5d871c7658255055a21c2dd203f0c6068bfd16e40b6f40ec7a`

This build verifies compilation and automated tests for that historical candidate. It is a debug artifact, not a signed release candidate. It has not been installed or exercised on physical Android hardware and must not be used as evidence for HW-01..HW-04. Later source commits add Android native Noise socket transport and Windows PAKE → Noise TCP orchestration; those code paths still require physical Windows↔Android validation and are not evidence that the hardware matrix passed.

## 10. Execution log

No physical acceptance runs have been supplied or completed as of this document's creation.

| Test group | Status | Evidence |
|---|---|---|
| HW-01..HW-04 | NOT RUN | — |
| PA-01..PA-10 | NOT RUN | — |
| TR-01..TR-10 | NOT RUN | — |
| Network/fault matrix | NOT RUN | — |
| PMS business invariants | NOT RUN | — |
| Persistence/recovery/parity | NOT RUN | — |
| Independent security review | NOT RUN | — |


### 2026-12-01 — PAKE TCP and endpoint-discovery candidate

- Candidate source commit: `e77c9587206b35b1f545002a7ee8c4bd12b0de77`.
- [Quality Checks, run 46669045310](https://github.com/Connacri/Appointment/actions/runs/46669045310): all required jobs passed, including Windows native Rust format/tests/Clippy, TypeScript typecheck, regression tests, Android JNI bridge tests/lint/audit, PAKE core tests/lint/audit and production build.
- [Windows Native, run 46669045319](https://github.com/Connacri/Appointment/actions/runs/46669045319): Rust format, native tests, Clippy, Release executable, installer syntax validation and installer build passed.
- [Web Deploy, run 46669045578](https://github.com/Connacri/Appointment/actions/runs/46669045578): in progress when this evidence entry was written.
- This evidence verifies automated compilation and tests only. No physical Windows↔Android LAN session was executed. HW-01..HW-04, PA-01..PA-10 and TR-01..TR-10 remain NOT RUN. Production remains `SINGLE_DEVICE`.


### 2026-12-01 — Windows PAKE → Noise two-endpoint transport candidate

- Candidate source commit: `cb7015451ff2f1e469d61cd563915794610bc984`.
- [Windows Native, run 46676833687](https://github.com/Connacri/Appointment/actions/runs/46676833687): Rust format, Windows native tests, Clippy, release executable and installer build passed.
- [Quality Checks, run 46676834321](https://github.com/Connacri/Appointment/actions/runs/46676834321): all required jobs passed, including Windows native format/tests/Clippy, PAKE core tests/lint/audit, Android JNI tests/lint/audit, TypeScript typecheck, regression tests and production build.
- Automated Windows test coverage includes a loopback PAKE exchange on one TCP endpoint followed by Noise mutual key confirmation and encrypted request/response on a second endpoint, plus source-IP limiter window/capacity tests.
- The transport functions are not yet connected to the Windows Win32 pairing UI or Android UI approval flow. PAKE does not create signed membership admission. The successful tests above are CI/local-loopback evidence only.
- No physical Windows↔Android session was executed. HW-01..HW-04, PA-01..PA-10 and TR-01..TR-10 remain NOT RUN. Production remains `SINGLE_DEVICE`.


### 2026-12-02 — current-main implementation reconciliation

Audited main baseline: `79fead8d357ef983322439ffd746e3b3f834485d` (2026-12-03; latest published release `v1.3.6`, 2026-12-02). PR #54 changes the Windows uninstall smoke-test environment only. The latest main commit's CI status has not yet been verified.

Current source includes additional implementation components that should be exercised by this matrix:

- Windows native PAKE TCP listener pairing and a separate Noise TCP endpoint bound to the selected LAN interface.
- Windows PAKE→Noise loopback integration coverage: [Quality Checks 46676834321](https://github.com/Connacri/Appointment/actions/runs/46676834321) and [Windows Native 46676833687](https://github.com/Connacri/Appointment/actions/runs/46676833687).
- Android Capacitor native JNI operations for Noise TCP listener, connect, accept, encrypted send and receive, plus bounded PAKE listener/socket handles.
- Cross-platform APPNSV02 replication RPC adapters expose page fetch/apply/ACK, frontier exchange, exact repair-range fetch/apply and repair ACK. Android binds the native Noise handle to `runP2pNoiseReplicationSession`; Windows exposes the matching SQLite-fenced native connection adapter.
- An in-memory two-peer test runs the real replication engine over paired RPC transports and proves bidirectional anti-entropy repair while normal inbound cursors remain unchanged. This is simulation/CI evidence, not physical LAN acceptance.
- Windows per-source-IP admission throttling and bounded rejection of unselected Noise connection sources.
- IndexedDB and Windows SQLite atomic trusted-Genesis provisioning, plus the shared Rust historical membership evaluator.
- PR #51 dependency hardening merged `snow 0.10.2`; this is a security dependency update, not transport interoperability evidence.

These changes increase the available test surface but do not change the execution status below. Windows loopback tests do not prove Windows↔Android LAN interoperability. The Android native socket bridge does not prove that the Android application UI completes PAKE, signed admission and durable activation. No sanitized physical-device evidence has been supplied.

Windows SQLite atomic trusted-anchor + signed-Genesis provisioning is now merged on `main` via PR #53. Issue #57 tracks the missing user-facing PAKE-bound signed-admission flow and target-key proof of possession. Neither this Genesis work nor the existing PAKE/Noise loopback tests change any physical test result or satisfy the physical interoperability gates.

**Execution status remains unchanged:** HW-01..HW-04, PA-01..PA-10, TR-01..TR-10, network/fault tests, PMS business invariants, persistence/recovery and independent security review remain NOT RUN until actual device evidence is recorded. Production remains `SINGLE_DEVICE`.
