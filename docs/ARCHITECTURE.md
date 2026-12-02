# Architecture — Appointment PMS

> Reference for contributors and agents. Update this file in the same commit as any structural change.

## 1. Runtime shape

Appointment PMS currently ships a **React 19 + Vite 8 Web/PWA** and an **Android Capacitor 8 shell**. The Android target has been selected for migration to a separate **React Native + Hermes** application; that migration is not implemented yet. There is no application server: the web build is static, local data lives in IndexedDB, and remote data (when enabled) goes through Supabase.

```text
index.html
└─ src/main.tsx
   └─ src/App.tsx
      └─ SupabaseAuthGate        (anonymous/hosted auth state, fails open in offline mode)
         └─ WorkspaceProvider    (Supabase workspace + outbox context)
            └─ AppProvider       (application state: bookings, resources, locks, UI flags)
               └─ MainLayout     (shell: TopBar, Sidebar, active view, global modals)
```

### Code splitting

`src/App.tsx` keeps only the shell and landing experience eager: `TopBar`, `Sidebar`,
`OfflineBanner`, `PlanningTimeline` and `LegendBar`. Every other view and modal is loaded on
demand with `React.lazy` inside a `Suspense` boundary (`ViewFallback`). `BookingModal` is lazy
and mounts only while a new booking or an existing booking is selected; print dialogs also mount
only while requested. Adding a view means adding it to the lazy map, never to the eager imports.

### View error boundary

The working area is wrapped in `ViewErrorBoundary` (also in `src/App.tsx`). A rendering
exception thrown by a screen must never unmount the shell: the boundary keeps the header and
the navigation, states that local data is intact, and offers "Try again" and "Reload".

Stored records can come from older versions or CardLock imports and miss text or date fields.
Every comparison over `bookings`, `resourceGroups` or stock items therefore goes through
`normalizeBookingText` (`src/utils/bookingText.ts`) instead of calling `.toLowerCase()`
directly: an exception thrown during render is what turned a confirmed booking into a blank
page.

### Android React Native migration — selected target, not yet implemented

The current Android project remains Capacitor: `MainActivity` extends `BridgeActivity`, and the
PAKE/LAN plugins are Capacitor plugins. The selected target is a separate React Native
application using native Android Views and Hermes. The Web/PWA remains React DOM + Vite.
Only platform-independent TypeScript domain/application contracts and Rust protocol cores
are shared; DOM components and CSS are not Android UI.

The migration is staged under [REACT_NATIVE_MIGRATION.md](REACT_NATIVE_MIGRATION.md).
The existing `com.planning.oran` application ID and signing identity must be preserved.
The current Android IndexedDB is stored inside the Capacitor WebView; native persistence
and a lossless in-place data migration are blocking decisions before cutover. Do not
replace the production Android entry point or remove Capacitor until those gates pass.


## 2. Source layout

| Path | Responsibility |
|---|---|
| `src/App.tsx` | Shell, view routing (state-driven, no router), lazy map |
| `src/context/AppContext.tsx` | Global state: domain/role, language, bookings, resources, lock state, toast, modal flags |
| `src/components/` | Screens, modals and shared UI primitives |
| `src/db/` | IndexedDB stores (`indexedDb.ts`) and transaction helpers |
| `src/services/supabase/` | Auth gate, workspace context, typed PMS repository, generated DB types |
| `src/locks/protocol/` | proUSB wire protocol: frames, commands, transport (WebHID/WebUSB), `readerInfo` (machine code) |
| `src/locks/cards/` | Card codec (guest/master/system/floor/building), scope rules, card types |
| `src/locks/database/` | `CardLock.mdb` import, `CardInfo` synchronisation, database helpers |
| `src/locks/lockManager.ts` | Orchestration between UI, transport and codec |
| `src/i18n/translations.ts` | All UI strings, `fr` / `en` / `ar` |
| `src/types/` | Domain models (booking, channel, spa, establishment) |
| `src/utils/` | Pure helpers: booking validation, room readiness, PDF/ICS export, audio feedback |
| `public/privacy`, `public/delete-account` | Static legal pages (root + `fr/`, `en/`, `ar/`) copied into `dist/` |
| `scripts/` | Owner/CI tooling: secret bootstrap, Windows packaging, MDB and codec verification, i18n gate |

## 3. Data flow

1. **Local first** — `src/db/indexedDb.ts` owns the object stores. `AppContext` hydrates from IndexedDB on mount and persists snapshots transactionally after mutations.
2. **Remote sync** — `WorkspaceContext` resolves the automatic personal workspace; `AppContext` + `src/services/supabase/supabaseSync.ts` push the Outbox in causal order, pull paginated remote state through `pmsRepository`, and merge it without overwriting pending local edits or tombstones. The backfill planner seeds a new personal workspace from the real local establishment/inventory. Status is evidence-based: a present client or network indicator does **not** mean data is synchronised; see `docs/DATA_CONTRACT.md`.
3. **Hardware** — `lockManager` builds frames (`protocol/commands`), writes them through `WebHidTransport`, drains stale input reports, then re-reads the card to verify the write. `MockLockTransport` exists for tests only; the product has no simulator. Encoder identity comes from `readerInfo`.
4. **Legacy import** — `locks/database/mdbImport.ts` parses `CardLock.mdb` read-only; `cardInfoSync.ts` generates the synchronisation script for the live (VirtualStore) database.

## 4. UI system

- Design tokens, interaction primitives, motion and material styles live in `src/index.css`
  (`--pms-*`, `--ease-*`, `pms-card`, `pms-modal`, `pms-toast`, `pms-view-loading` …).
- Screens inherit the canvas background from the shell (`pms-canvas`); they must not
  redeclare `bg-slate-50 dark:bg-slate-950` on their root wrapper.
- Layout is mobile-first with Material window-size breakpoints (~600 / 840 / 1200 px),
  edge-to-edge safe areas, and RTL support driven by `document.documentElement.dir`.

## 5. Build & release

| Concern | Where |
|---|---|
| Quality gates (typecheck, unit tests, i18n parity, build) | `.github/workflows/quality-checks.yml` |
| Signed Android APK/AAB, Rust/Win32 native Windows EXE + Inno installer, GitHub Release | `.github/workflows/release-and-deploy.yml` |
| Static web build and GitHub Pages deployment | `.github/workflows/deploy-web.yml` |
| Branding source assets and generation | `assets/icon.png`, `assets/branding/icon-source.png`, `npm run assets:generate` |
| Details, secrets names and troubleshooting | `docs/RELEASE.md` |

Production artifacts are built **only** in GitHub Actions. Local release builds are forbidden
(see `AGENTS.md`).


## 6. Distributed LAN mode (P2P, protocol v1 foundation)

Appointment's distributed mode is peer-to-peer: each installation owns its local
IndexedDB (Web/Android) or SQLite (native Windows) database. No peer is authoritative
and there is no permanent or elected coordinator. Replication exchanges immutable
events; it never shares database files.

- The transport-neutral event contract is implemented in
  `src/services/p2p/protocol.ts` and `windows-native/src/p2p.rs`. Events have a
  stable node/sequence identity, workspace and entity scope, operation, payload and
  causal vector clock. Exact replays are idempotent; event-ID equivocation is rejected.
- Native SQLite schema v12 persists the append-only workspace event log, merged vector
  clock, peer cursors and per-record causal frontiers. The canonical local booking
  upsert/delete and entity-upsert APIs commit the business projection, tombstone where
  applicable, Supabase Outbox, P2P event, vector-clock advancement and local frontier
  in one SQLite transaction. Fault-injection tests verify rollback when event append
  fails. The explicitly named Outbox-only compatibility APIs are not safe entry points
  for new replicated business mutations.
- IndexedDB schema v18 persists the shared node identity, P2P event log, vector clocks,
  peer cursors and record frontiers. Local Outbox-backed mutations commit the business
  projection, Outbox intent, event and causal frontier in one IndexedDB transaction.
  Inbound pages append events, merge clocks, apply resolved projections, retain
  concurrent conflicts and advance the peer cursor in one transaction. A verified
  Outbox ACK re-evaluates blocked frontiers transactionally.
### Establishment-scoped membership ledger (partial implementation)

The signed membership ledger is separate from the workspace-scoped business P2P event log above. The shared Rust crate in `pake-core` implements canonical signed membership envelopes, an externally provisioned `TrustedGenesisAnchor`, bounded causal-DAG analysis and deterministic historical administrator-state evaluation.

Windows Native has a partial SQLite repository in `windows-native/src/database_membership.rs`: migrations 11/12 persist anchors, immutable canonical envelopes, same-ID/different-envelope equivocation evidence, rebuildable registry/conflict/evaluation projections and per-peer membership cursors. Local signed append and inbound-page application are transactional and covered by the current Windows Native CI tests.

The Web/PWA uses the shared Rust/WASM evaluator ABI and lazy browser loader/build path. Android currently remains Capacitor; the selected React Native target must call the Rust evaluator through a bounded JNI bridge rather than WebView/WASM. The Web/PWA IndexedDB schema v18 now has additive, establishment-scoped stores for trusted anchors, canonical membership envelopes, equivocation evidence, registry/conflict/evaluation projections and peer cursors (PR #40). The transactional IndexedDB repository API, WASM-backed projection rebuild, inbound cursor atomicity and browser runtime tests are not implemented yet. The existing IndexedDB P2P event log and `deviceTopology` registry are not signed membership. Do not create a TypeScript shadow authorization evaluator. Keep `SINGLE_DEVICE` production-gated until IndexedDB parity, platform signing-key providers, PAKE admission orchestration and authenticated transport are complete. See [P2P_MEMBERSHIP_LEDGER.md](P2P_MEMBERSHIP_LEDGER.md) and [issue #33](https://github.com/Connacri/Appointment/issues/33).

- Native inbound batches use one SQLite transaction for event append, causal-frontier
  calculation, projection application, **per-record causal-frontier** persistence,
  cross-booking conflict reconciliation and peer-cursor advancement. SQLite schema v10
  adds the workspace-scoped `p2p_booking_conflicts` registry. The inbound adapter scopes
  booking-event history reads to affected resources, persists deterministic overlap
  snapshots, and marks pending snapshots superseded when either source booking frontier
  is causally replaced. A bounded workspace-scoped read API exposes these snapshots.
  Conflict persistence failure rolls back received events, projections and cursor.
  Native conflict-resolution events/cancellation parity and UI remain outstanding.
  Pending local Outbox writes block remote overwrite. Remote application uses a separate
  path and must not generate a new local event.
- Causally superseded events leave the materialized frontier. Concurrent events remain
  explicit conflicts; no generic last-write-wins rule is allowed for bookings,
  inventory or financial records. Tombstones are retained; safe compaction requires
  peer-wide checkpoints and is not yet enabled.
- LAN discovery is implemented on Windows Rust
  (`windows-native/src/p2p_discovery.rs`) and Android
  (`android/app/src/main/java/com/planning/oran/LanDiscoveryPlugin.java`). Both use
  IPv4 multicast 239.255.42.99:45871, protocol version 1 and the bounded JSON
  announcement {protocolVersion, peerId}. Discovery shares only a persisted
  installation UUID, not workspace IDs, user identities, credentials or business data.
  It provides presence only: a discovered address is untrusted and is not a connection.

### New-installation enrollment by one-time PIN

When an already authenticated and authorized installation discovers a new compatible
Appointment installation, the existing installation is the pairing inviter. It displays
a cryptographically random, decimal 10-digit one-time PIN. The new installation displays
a PIN-entry screen; the user enters the value shown by the inviter. The PIN is never
broadcast in UDP presence announcements, written to logs, persisted in plaintext, or used
directly as a transport encryption key.

Pairing protocol requirements:
- The invite is scoped to the exact establishment/workspace, inviter device public-key
  fingerprint, protocol version and current registry membership version.
- PIN validity is short-lived (default 5 minutes), single-use, and bound to one pending
  enrollment attempt. Expiry, cancellation, success or attempt exhaustion invalidates it.
- Enforce a strict online attempt budget (maximum 5 failed attempts per invite), cooldown
  and fresh PIN generation. Do not reveal whether a PIN is close/correct or whether a
  workspace exists. Never accept PINs from unauthenticated LAN announcements.
- Use a reviewed PAKE protocol (e.g. SPAKE2+ or OPAQUE, with a vetted implementation) to
  prove knowledge of the low-entropy PIN without sending it to the peer. Do not invent a
  custom challenge-response or use a plain PIN hash as proof. The 10-digit PIN has only
  about 33 bits of entropy, so expiry and online throttling are mandatory.
- The joining installation generates its own non-exportable device key pair where the
  platform permits. Both sides authenticate the PAKE transcript, exchange public-key
  fingerprints and prove possession of their device keys. The inviter shows the joining
  device identity and requires explicit local confirmation before issuing admission.
- The inviter signs a scoped, expiring enrollment grant / immutable membership event.
  The joining device verifies the inviter's authority, establishment scope, registry
  version and grant signature before persisting membership. The PIN alone is never a
  durable credential and cannot be replayed to rejoin after revocation.
- Persist the new membership event and device registry atomically before reporting
  success. Only after durable commit may the inviter acknowledge admission and both
  peers start authenticated encrypted P2P transport. Business-event ACKs likewise follow
  durable receiver commit.
- Clear PIN material from memory as soon as the attempt ends; redact it from telemetry,
  crash reports and diagnostics. Rate-limit by invite and peer identity, not only IP address.

The inviter is a temporary enrollment sponsor, not a permanent network coordinator or
database server. After admission, peers exchange signed membership events and replicate
directly. Because LAN P2P has no central consensus service, simultaneous membership
changes, competing administrator grants and partitioned registry histories need a
deterministic governance/merge protocol; a 10-digit PIN does not solve registry consensus.
Membership event format, trusted Genesis anchor, deterministic historical evaluator and conflict policy are now specified and implemented in shared Rust. Production membership is still gated on complete inviter/joiner admission, two-sided durable activation, platform parity and physical/security acceptance. Browser-only installations require the approved native companion or
browser-compatible transport; the companion must not become a coordinator.

- Browser-only deployments cannot open arbitrary UDP sockets. They require a native
  companion or a separate browser-compatible signaling/transport path; a companion
  must never become a database server or coordinator.
- **Production gate remains closed.** Native business workflows are not yet fully wired
  to every canonical atomic API. Discovery itself remains presence-only. Native SPAKE2+
  pairing, PAKE-bound Noise TCP, APPNSV02 Windows/Android RPC adapters, durable page and
  repair ACKs, membership-fenced transactions and an in-memory two-peer anti-entropy test
  now exist. The Windows GUI accept flow, Android pairing UX, signed admission workflow,
  persistent pairwise credentials/reconnect, physical cross-platform acceptance, bounded
  tombstone retention, user-facing domain conflict resolution, crash/power-loss testing
  and restore drills remain release gates. No UI may report P2P synchronization as
  operational until these gates pass.
- With no coordinator or quorum, independent peers can accept conflicting operations
  while partitioned. Appointment cannot guarantee globally exclusive room allocation
  or globally serializable financial postings during a LAN partition; such conflicts
  must be detected after reconnection and resolved explicitly.


## 6.1 Offline operation and critical business invariants

The selected Appointment policy is offline-first with protection of critical operations.
Each device may continue working locally, but local validation is not a global lock and
does not prove that an isolated peer has not accepted a conflicting operation.

- **Reservations:** validate local room availability before writing. A reservation created
  while peers are unreachable is provisional, not globally confirmed. On inbound replication,
  check overlap against every other active booking for the same resource, not only the same
  booking ID. Preserve all conflicting events and surface a domain conflict for explicit
  resolution; never silently discard either reservation.
- **Inventory:** model stock changes as immutable, uniquely identified movements and derive
  balances from the ledger. Local deductions must check the known local balance. A merged
  negative balance or concurrent consumption is a stock conflict requiring reconciliation.
  Do not use last-write-wins on a mutable quantity field.
- **Invoices:** use globally unique document IDs. An invoice that requires a legally
  sequential number must remain a draft until a unique number/range is available, or use a
  preallocated per-device numbering range approved by the business. A device-local counter
  is not a globally unique legal sequence.
- **Payments:** record immutable, idempotent payment intents/receipts with explicit
  settlement state. A locally recorded payment is not proof of external settlement.
- **Master data and non-exclusive edits:** allow offline edits with versioned events;
  concurrent edits remain explicit conflicts when no deterministic field-level merge is
  defined.

A fully decentralized partitioned system cannot guarantee globally exclusive room
allocation, non-negative shared stock or globally serializable financial numbering without
a quorum, a coordinator, or preallocated escrow rights. Appointment will not pretend
otherwise. The UI must distinguish local validation, provisional state, durable peer
receipt and globally reconciled state.

The event protocol, native persistence and Android discovery are covered by automated
unit/build gates. These gates do not prove authenticated transport or production
convergence. Do not enable business replication until every release gate above is
implemented and verified.

### Enrollment implementation audit — 2026-11-28

The current discovery implementation is presence-only:
- Windows native uses `windows-native/src/p2p_discovery.rs` and the Win32 message loop.
- Android uses `LanDiscoveryPlugin.java` through `LanDiscoveryBridge.ts`.
- Both advertise a stable installation UUID and sanitized device name over IPv4 multicast. Neither sends workspace scope, credentials, public keys or a PIN.
- `LanDiscoveryStatus.tsx` displays detected peers only. It does not notify AppContext, create an enrollment request, or authorize mutations.
- `deviceTopology.ts` has no `MULTI_DEVICE_PENDING` runtime state and the current registry schema contains no signed enrollment-event chain.
- The Windows native and Android projects currently have no shared PAKE implementation or device-key enrollment protocol. The Rust native dependency list and the Java plugin must not be extended with a home-grown cryptographic handshake.
- The browser build cannot use the current multicast discovery plugin. Browser participation remains a separate transport project.

Implementation order is therefore gated: (1) select and verify one interoperable PAKE/key-agreement implementation usable by Windows and Android, including test vectors and dependency/licence review; (2) add persistent device signing keys and a signed establishment-scoped membership event format; (3) implement the PIN invite state machine and bounded authenticated pairing channel; (4) connect discovery to AppContext and the compact enrollment UI; (5) commit membership atomically before enabling any shared mutation or P2P replication. Until then, peer discovery must remain informational and the existing mutation gate must fail closed.

### PIN invite primitive prototype — 2026-11-28

A first non-authenticating invite primitive now exists in `src/services/p2p/deviceEnrollment.ts`:
- Generates a ten-decimal-digit code from Web Crypto using rejection sampling (no modulo bias).
- Gives each invite a random 128-bit identifier and a five-minute expiry.
- Tracks a maximum of five failed PAKE proofs and one successful consumption in memory only.
- Outstanding invites are intentionally invalidated on process restart; no PIN or invite state is persisted or broadcast through UDP.
- Unit coverage is in `tests/deviceEnrollment.test.ts`.

**Security boundary:** this is only PIN generation and invite lifecycle bookkeeping. It does not verify a submitted PIN, implement OPAQUE/SPAKE2+, authenticate the inviter, persist a device identity, create a signed membership event, or enable transport/mutations. The caller must only consume an invite after a vetted PAKE proof and explicit inviter approval. Do not present the invite primitive as production pairing.

The initial OPAQUE-only assessment has been superseded by the comparative review in [`P2P_PAKE_CORE.md`](P2P_PAKE_CORE.md). A separate Rust `pake-core/` crate now implements a SPAKE2+ RFC 9383 / P-256 prototype using pakery 0.6.2, a per-invite Argon2id salt, RFC 9383's 80-byte P-256 derivation, strict 65-byte share / 32-byte confirmation bounds, mutual key confirmation and a domain-separated HKDF-SHA-256 Noise-PSK derivation. The full RFC Appendix C.1 vector and local positive/negative tests passed in PAKE Core CI run `46192765685`; a later hardening run including malformed message length tests and dependency audit is pending. The crate is not yet linked to `windows-native` or Android JNI. The implementation has not received an independent security audit and is not production-approved. Upstream `opaque-ke 4.0.1` is not adopted: its published audit covers much older releases, and its dependency graph requires review against RUSTSEC-2026-0387. The `opaque-ke 5.0.0` candidate is pre-release.


### PAKE core assessment — 2026-11-28

The dedicated [PAKE core design and implementation record](P2P_PAKE_CORE.md) documents the Rust prototype. Source-level API review confirms pakery 0.6.2's Prover/Verifier APIs and 1.88 MSRV. The app-specific Argon2id adapter uses a fresh 128-bit salt and RFC 9383's 80-byte output, split into 40-byte integers and left-padded to the P-256 reducer's 64-byte input. The pakery built-in Argon2id KSF is deliberately not used because it fixes the salt for OPAQUE interoperability. The core has exact-length checks and derives a domain-separated Noise PSK, but has no JNI, Windows host integration, durable identity/admission, transport or membership authorization. Do not use the crate's non-RFC Ristretto255 suite for interoperability.

OPAQUE remains an alternative, but upstream `opaque-ke 4.0.1` is not accepted without a fresh dependency audit; its historical NCC Group audit does not cover that release, and RUSTSEC-2026-0387 requires review of the `crypto-bigint` dependency chain. The 5.0.0 upstream line is pre-release. The PAKE crate has its own committed lockfile and dedicated CI, but Windows release and Android Gradle builds do not yet consume it. Android has no NDK/Cargo integration or JNI bridge. No signed admission event, durable membership registry or authenticated transport has been implemented. Production P2P remains gated.
