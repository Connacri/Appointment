# React Native Android Migration — Appointment PMS

**Status: isolated React Native/Hermes bootstrap implemented; first CI build and emulator smoke test pending. Production migration and data cutover have not started.**  
**Decision date:** 2026-11-30  
**Bootstrap update:** 2026-12-02  
**Target:** replace the Android Capacitor/WebView UI with a real React Native application. Keep the Web/PWA application as React DOM + Vite.

## 1. Decision and non-goals

The Android application will use React Native with Hermes and native Android Views. The existing React DOM application remains the Web/PWA product. React DOM components, CSS and browser-only APIs are not reused as Android UI.

The migration is additive and staged. The current Capacitor application remains buildable until the React Native application reaches feature parity, passes data migration and device acceptance, and is ready for a controlled release. Do not delete the current `android/` project or Capacitor dependencies during the initial phases.

Preserve:
- Android application ID `com.planning.oran` and the existing production signing identity.
- Existing user data, hotel/establishment hierarchy, resource IDs, workspace scope, Outbox, P2P event history, tombstones and booking archives.
- Offline-first behavior and the rule that local success is not global confirmation.
- French, English and Arabic, including Arabic RTL.
- Existing Rust PAKE and membership policy implementations; do not create a TypeScript authorization engine.

Out of scope:
- Replacing Web React/Vite.
- Replacing IndexedDB or SQLite globally with a new database product.
- Enabling production multi-device P2P during the UI migration.
- Changing the Android application ID, signing key or business schema as a shortcut.

## 2. Verified baseline

At repository commit [814a49e5e0248b11d6ffd0d176aa5dd865f6c56d](https://github.com/Connacri/Appointment/commit/814a49e5e0248b11d6ffd0d176aa5dd865f6c56d):
- Root `src/main.tsx` mounts the application with `react-dom/client` and `createRoot`.
- `package.json` contains React/React DOM, Vite and Capacitor 8; it contains no React Native runtime or CLI.
- `android/app/src/main/java/com/planning/oran/MainActivity.java` extends `BridgeActivity`.
- `android/app/build.gradle` depends on `:capacitor-android` and applies `capacitor.build.gradle`.
- `PakeCorePlugin.java` and `LanDiscoveryPlugin.java` are Capacitor plugins registered by `MainActivity`.
- Rust PAKE is already compiled for Android through `pake-android-jni`; this is a reusable native core, not a React Native bridge.
- The local PMS store is currently browser IndexedDB. `src/db/indexedDb.ts` opens database `OmniBook_ObjectBox_Store`, schema version 18, and contains the existing persistence, migration, Outbox, P2P and signed-membership transaction logic.
- The current proUSB transport contract is browser-oriented. The Android USB Host implementation and real-device protocol verification are separate native tasks.

These facts describe the current build, not the target architecture.

## 2.1 React Native bootstrap implementation — 2026-12-02

Commit [9d04a25](https://github.com/Connacri/Appointment/commit/9d04a25f35cee809832fbb6580fb04192a9ae887) adds the isolated apps/android-native/ target. It is intentionally independent of the existing root package and android/ Capacitor project.

Pinned baseline:
- React Native 0.88.1 / React 19.3.0 / react-native-safe-area-context 5.11.1, Hermes enabled and New Architecture enabled.
- Node 22.13.0+; GitHub Actions uses JDK 21.
- Gradle wrapper 9.4.1; compile SDK 36; Build Tools 36.0.0; target SDK 36; min SDK 24; NDK 27.1.12297006; Kotlin 2.2.0.
- Metro watches the shared root src/ folder and resolves dependencies from the native app before root node_modules, so shared modules can be adopted without resolving a second React runtime.
- The debug variant uses com.planning.oran.rnbootstrap for side-by-side emulator smoke tests. The release variant is configured with com.planning.oran, but no production signing configuration or secrets are present.
- Existing Android permissions, singleTask launch mode and FileProvider authority/path contract are carried into the isolated manifest. The existing Capacitor manifest and Gradle files are untouched.

CI iterations first corrected unavailable API 37 to API 36, then raised Node to 22.13.0 and fixed the Jest ambient type configuration; TypeScript now passes. The first Gradle compile generated the Metro bundle but failed in react-native-safe-area-context 5.5.2 on the removed UIImplementation API. The app now pins 5.11.1. Replacement workflow [46872122681](https://github.com/Connacri/Appointment/actions/runs/46872122681) is pending/in progress. The emulator startup/Hermes assertions have not passed yet. A successful CI run will prove only the bootstrap emulator path, not physical-device acceptance or production signing compatibility.

The canonical UI skill path required by AGENTS.md was restored from the full .claude/skills/ui-ux-design-master/SKILL.md source in commit [b8462d9](https://github.com/Connacri/Appointment/commit/b8462d943c04fb3ed284576cb9bddf88e25dd3d6).

**Not implemented:** PMS screens, native SQLite persistence, IndexedDB export/import, Rust membership/PAKE RN modules, LAN discovery RN module, USB Host, camera, file/print adapters, offline domain command integration or production cutover. Continue with #35/#36 as hard data gates; #38/#39 remain dependent workstreams.

## 2.2 Native SQLite mapping audit — 2026-12-02

The first 27-store mapping against the existing Windows SQLite implementation is recorded in [docs/ANDROID_SQLITE_MAPPING.md](ANDROID_SQLITE_MAPPING.md). Windows currently uses PmsDatabase schema v12 with rusqlite 0.32/bundled SQLite. The executable crate is Windows-only; its database/domain/P2P modules are platform-neutral candidates for extraction into a shared Rust storage core consumed by Windows and an Android JNI adapter. This is the preferred design direction, not an implemented change.

The audit records missing archive tables, local-only storage and P2P metadata, narrower booking indexes, invoice document-number uniqueness, and membership conflict/equivocation representation differences. Generic entity_records mappings remain candidates until all keys, indexes, transactions and unknown payload fields are verified. No PMS data is yet accessed by the RN bootstrap.

### Initial browser / Capacitor API inventory

This is a source-search inventory, not yet a file-by-file exhaustive audit:

- React DOM entry point: `src/main.tsx` uses `react-dom/client` and `createRoot`.
- IndexedDB and network lifecycle: `src/db/indexedDb.ts` directly uses `window.indexedDB`, `window.addEventListener` and `navigator.onLine`; `src/context/AppContext.tsx` also uses `localStorage`, `document.documentElement`, window events and document visibility.
- Capacitor coupling is concentrated in `src/services/p2p/PakeCoreBridge.ts` and `src/services/p2p/LanDiscoveryBridge.ts` in the initial search. Both must be replaced by platform ports; no Capacitor API should leak into shared domain/application packages.
- proUSB currently calls WebHID (`navigator.hid`) through `src/locks/lockManager.ts` and `src/components/ProUsbLockSystemView.tsx`. A React Native Android implementation needs USB Host I/O; the real encoder descriptors must decide the correct interface and transfer API.
- QR scanning uses `navigator.mediaDevices.getUserMedia` and `requestAnimationFrame` in `src/components/QrScannerModal.tsx`; this requires a native camera adapter and lifecycle handling.
- DOM-only behavior also appears in print flows (`window.print`), downloads (`Blob` / `URL.createObjectURL` / anchor clicks), file selection/reading (`FileReader`), canvas-based branding, clipboard access, vibration, keyboard handlers, viewport measurement and scroll restoration.
- The browser membership WASM loader references `document.baseURI`; React Native must call the same Rust membership core through JNI and must not load the browser WASM artifact.
- The IndexedDB implementation is a substantial persistence adapter (4,260 source lines at the audited baseline), not a thin key/value wrapper. Its transaction boundaries and query semantics must be represented explicitly in the native storage contract.

At the current schema v18 baseline, the adapter creates **27 object stores**. The
original 20 operational, archive, Outbox and P2P stores are:
`bookings`, `invoices`, `resources`, `outbox`, `tombstones`,
`workspaceEntities`, `bookingArchiveRecords`, `bookingArchiveManifests`,
`localBusinessEntities`, `issuedCards`, `resourceGroups`, `eventLogs`,
`p2pEvents`, `p2pClock`, `p2pMeta`, `p2pPeerCursors`,
`p2pRecordFrontiers`, `p2pTransportQueue`, `p2pPeerAcks` and
`p2pBookingConflicts`.

Schema v18 adds seven establishment-scoped signed-membership stores:
`membershipAnchors`, `membershipEvents`, `membershipRegistry`,
`membershipConflicts`, `membershipPeerCursors`, `membershipEvaluationState`
and `membershipEventEquivocations`. A migration that copies only visible PMS
entities, or only the former 20 stores, would lose durable sync/P2P/membership state.
The adapter defines compound keys/indexes and transaction-level atomicity; export
must preserve every store, each store's key path and indexes, and unknown structured
cloned values. The inventory is guarded by
`tests/indexedDbMigrationInventory.test.ts`; this source-level guard does not replace
runtime export/import or physical-device acceptance.

Before implementation, extend this inventory by tracing every imported helper from the Android screen graph, native permissions, background/resume behavior, file exports/imports, notifications and all data-store methods. Search results alone do not establish that an API is unused.

## 3. Target platform architecture

```text
Web / PWA
  React 19 + React DOM + Vite
  Browser UI, CSS, Web APIs
  IndexedDB adapter
  Rust membership evaluator via WASM
            |
            +---- shared TypeScript domain / application contracts ----+
                                                                       |
Android                                                              |
  React Native + Hermes + native Android Views                       |
  Android platform adapters                                          |
  SQLite/other durable store: DECISION PENDING -----------------------+
  Rust PAKE + membership core through JNI
  Android Keystore, LAN discovery, USB Host, camera/QR
                                                                       |
Windows                                                              |
  Native Rust + SQLite                                               |
  Native device identity and P2P adapters                            |
  Shared business and event contracts -------------------------------+
```

Only platform-independent TypeScript domain rules, DTOs, validation, use cases and interfaces may be shared. Do not attempt to share React DOM components with React Native. Do not introduce a second implementation of signed membership authorization.

Suggested project boundary: `apps/android-native/` for the React Native application. This avoids colliding with the existing root `android/` Capacitor project while both builds coexist. A workspace/Metro configuration must resolve shared packages without duplicating React or React Native runtimes.

## 4. Blocking design gate: existing Android data migration

A direct replacement of the WebView UI is not a safe data migration. Existing Android installations persist business data in WebView IndexedDB. A React Native runtime cannot access that database through `window.indexedDB`.

Before changing the production Android entry point, decide and prove:
1. Which durable native storage adapter React Native will use. SQLite is a candidate, not an approved decision yet.
2. How the existing installed Capacitor app's IndexedDB is exported on the same device and imported into the new store.
3. How the import preserves every store, key, index meaning, schema version, workspace/establishment scope, Outbox status, retry metadata, P2P event/cursor/frontier, tombstone, archive manifest and unknown forward-compatible fields.
4. How the importer validates record counts, relationships, checksums and referential integrity, and how it resumes or retries idempotently after process death or low storage.
5. How the original data remains recoverable until the new store has passed verification and a backup/restore drill.

The migration must be automatic or explicitly guided during the first upgrade; it must not depend on users having manually exported data before installing the new APK. A hidden/temporary WebView migration harness is one possible mechanism, but it is **not selected** and must not become the product UI. First verify the actual Capacitor WebView origin, asset loading and IndexedDB location on a device.

Do not reset the database, silently create a new hotel/workspace, or remove the legacy WebView data after a partial import. Read and update `docs/DATA_CONTRACT.md` as part of the eventual storage implementation; schema parity and migration tests are mandatory.

### Recommended rollout: two-stage, backward-compatible upgrade

A single direct update from the current Capacitor APK to a React Native APK is not yet proven safe. Prefer a two-stage rollout unless a physical-device experiment proves an equally safe alternative:

**Stage A — migration-capable Capacitor release**
- Add a narrowly scoped native export bridge to a preparatory Capacitor release.
- Export a transactionally consistent IndexedDB snapshot in bounded chunks to an app-private archive. The archive has a versioned manifest, per-store record counts and checksums.
- Keep the existing application UI, IndexedDB database and production write path unchanged. Export must be read-only with respect to business records.
- On next launch, verify the archive and retain it until the React Native import is confirmed and a restore drill passes.

**Stage B — React Native release**
- Keep the same Android application ID and production signing identity.
- Import the verified archive into the selected native SQLite schema, using idempotent checkpoints and bounded transactions.
- Verify every store, key, scope, relationship, count and checksum before enabling business commands.
- Keep the archive and old data recoverable throughout the rollback window.

**Skipped-stage compatibility**
- Some users may update directly from an older Capacitor release and never run Stage A. The React Native APK therefore needs a separately tested migration-only fallback that can read the old WebView origin/data. A hidden temporary WebView harness is one candidate, not an approved design. It must be tested on physical devices against the actual Capacitor origin and Android WebView storage behavior. It must not be used as the production UI or long-term data store.
- If skipped-stage migration cannot be proven, block the cutover for those installations and provide a recoverable migration path; never silently start with an empty database.

This is a proposed rollout strategy, not an implemented migration or an approved final storage design.

## 5. Native capability ports

Replace Capacitor-specific TypeScript imports with platform-neutral contracts and platform-specific implementations.

| Capability | Current Android implementation | React Native target |
|---|---|---|
| PAKE | Rust JNI behind Capacitor `PakeCorePlugin` | Kotlin RN Native Module/TurboModule wrapping the same JNI API; keep secrets and session keys native |
| LAN discovery | Kotlin `LanDiscoveryPlugin` behind Capacitor | RN native module preserving the current bounded discovery protocol, lifecycle and permission behavior |
| Device identity | Android app-private storage in current plugin | Android Keystore for signing keys; separate installation identity and migration policy |
| proUSB | WebHID-oriented application transport; no verified RN USB adapter | Kotlin USB Host adapter using `UsbManager`; choose HID/bulk/other I/O only after inspecting real descriptors and protocol captures |
| QR/camera | Browser/WebView APIs | Native camera permission and scanning adapter |
| Secure secrets | Platform-specific / incomplete | Android Keystore; never expose private keys or PAKE session keys to JavaScript |

The PAKE JNI wrapper currently provides PAKE operations only. It does not authorize membership or enable business mutations. The membership evaluator must be integrated through the reviewed Rust core and a bounded JNI API; do not treat PAKE success as admission.

For proUSB, preserve the existing TypeScript codec, command framing and `LockTransport` business contract where possible. Native code should perform device I/O only. Confirm VID/PID, interfaces, endpoint types, report IDs, transfer sizes, permissions, timeouts and read-after-write verification against the actual encoder before choosing a library or protocol mode.

## 6. UI and performance migration

Port screens incrementally; do not translate the entire DOM tree in one pass.

- Keep the current Web shell and screen routing untouched while the Android target is developed.
- Extract pure domain rules and application use cases before moving screen logic.
- Use native React Native primitives and platform navigation. Do not carry over DOM elements, CSS selectors, Tailwind DOM classes or browser layout assumptions.
- Preserve route/screen-level lazy loading. Use virtualized lists (`FlatList` initially; evaluate alternatives only with measured evidence) for bookings, rooms, staff, tasks and logs. Avoid mapping large collections into eagerly mounted component trees.
- Preserve loading, empty, error, offline, pending and provisional states.
- Preserve FR/EN/AR translation key parity and test Arabic RTL on real Android devices.
- Translate existing semantic design tokens into a small shared token contract; do not create a second unrelated design system.
- Do not port WebHID, DOM print, `window`, `document`, CSS or browser storage calls into shared modules.

The canonical UI skill path required by `AGENTS.md` (`.agents/skills/ui-ux-design-master/SKILL.md`) was not present at the audited path. An alternate full copy exists at `.claude/skills/ui-ux-design-master/SKILL.md`, but `AGENTS.md` explicitly names the `.agents/` path; resolve that repository-contract mismatch before UI implementation.

## 6.1 GitHub execution backlog

The remaining work is tracked as separate acceptance-driven issues:

- **P0 / blocking data migration:** [#35 — prove lossless IndexedDB export and in-place upgrade](https://github.com/Connacri/Appointment/issues/35).
- **P0 / blocking persistence decision:** [#36 — select and implement native SQLite persistence contract](https://github.com/Connacri/Appointment/issues/36).
- **P1 / isolated runtime:** [#37 — bootstrap React Native app and CI target](https://github.com/Connacri/Appointment/issues/37).
- **P1 / platform capabilities:** [#38 — port PAKE, LAN, Keystore, USB and camera adapters](https://github.com/Connacri/Appointment/issues/38).
- **P2 / feature parity:** [#39 — port PMS screens and validate functional/data parity](https://github.com/Connacri/Appointment/issues/39).

Issue dependencies: #35 and #36 must be completed before production data cutover. #37 can progress independently as an isolated debug target, but must not become the production entry point. #38 depends on stable native module contracts; USB hardware implementation also depends on physical encoder protocol verification. #39 is gated by the mandatory UI skill path and shared domain/storage contracts.

## 7. Delivery phases and gates

### Phase 0 — architecture and compatibility audit
- [x] Confirm React DOM + Capacitor baseline and native plugin boundaries.
- [x] Select React Native as the Android target.
- [x] Record the data-migration blocker and preserve the current production target.
- [ ] Complete the exhaustive browser/Capacitor API inventory; initial source-search findings are recorded in section 2.
- [ ] Inspect the actual Android WebView IndexedDB origin/storage on a physical device (issue #35).
- [ ] Decide the native persistence adapter and prove a lossless migration plan (issue #36).

### Phase 1 — isolated React Native application
- [ ] Create `apps/android-native/` using a pinned, currently supported React Native toolchain (issue #37).
- [ ] Preserve `com.planning.oran`, package signing identity, versioning and Android permission semantics.
- [ ] Add a CI debug build independent from the existing Capacitor build.
- [ ] Add a minimal native startup/health screen; do not wire production data mutations yet.

### Phase 2 — shared core and storage
- [ ] Extract platform-neutral models, validators and application use cases incrementally.
- [ ] Define repository/platform ports and implement the Android durable adapter.
- [ ] Implement versioned, checksummed, resumable, idempotent IndexedDB-to-native migration.
- [ ] Test upgrades from real prior schema fixtures, interruption, retry, disk-full and restore.
- [ ] Prove the same business invariants on Web, Android and Windows.

### Phase 3 — native capabilities
- [ ] Port LAN discovery to a React Native native module (issue #38).
- [ ] Port the existing PAKE JNI API to a React Native native module (issue #38).
- [ ] Add Android Keystore signing identity and the Rust membership evaluator JNI boundary.
- [ ] Implement USB Host I/O after hardware descriptor/protocol verification (issue #38).
- [ ] Test permission denial, detach/reattach, backgrounding and process death.

### Phase 4 — UI parity
- [ ] Port shell, authentication/workspace selection and offline startup (issue #39).
- [ ] Port planning, bookings and room/resource workflows.
- [ ] Port remaining modules screen by screen with virtualized lists and lazy loading (issue #39).
- [ ] Validate accessibility, touch targets, keyboard behavior, FR/EN/AR and RTL.
- [ ] Verify every critical command still awaits durable local commit before reporting success.

### Phase 5 — cutover and retirement
- [ ] Run the old Capacitor and new React Native builds in parallel until acceptance gates pass.
- [ ] Test in-place upgrade from the latest production APK using the real production signing identity in CI.
- [ ] Verify no data loss, duplicate records, changed hotel identity or reset P2P history.
- [ ] Verify offline operation and restore before/after migration.
- [ ] Verify PAKE, discovery and USB on physical devices.
- [ ] Switch the release workflow to React Native only after explicit acceptance.
- [ ] Remove Capacitor Android dependencies/project only after the rollback and data-retention window is closed.

## 8. Release acceptance criteria

The migration is complete only when all of the following are evidenced:
- Existing Play Store installations upgrade in place with the same package ID and signing identity.
- Every existing user's local data is migrated and verified; no manual pre-export is required.
- Offline launch and all critical local business commands work without a network.
- Booking availability checks, inventory movement rules, invoice/payment states and P2P mutation guards remain fail-closed and unchanged.
- LAN discovery remains presence-only until authenticated membership and transport are complete.
- PAKE secrets and signing private keys never leave native secure boundaries.
- USB read/write/read-back passes on supported physical encoder hardware.
- All screens, languages and RTL pass functional acceptance.
- Android CI, shared tests, Web CI and Windows native CI pass; production signing and release artifacts are verified by GitHub Actions.
- Production multi-device P2P remains `SINGLE_DEVICE` until its independent release gates pass.

## 9. Immediate next action

Start with issue #35: obtain a representative physical Android installation and prove the actual WebView origin plus a read-only, bounded export of all 20 IndexedDB stores. In parallel, issue #36 must produce a reviewed native SQLite schema/repository mapping against `docs/DATA_CONTRACT.md`. Do not begin production cutover until both proofs pass. Issue #37 may create an isolated debug-only React Native target in parallel, but it must not replace Capacitor or touch production data.
