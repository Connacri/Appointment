# Appointment P2P Membership — normative contract

Status: **normative protocol contract; Rust membership evaluation, SQLite/IndexedDB repositories, platform signing providers and native PAKE/Noise transport components exist; complete app-level admission, cross-platform physical acceptance and independent security review remain pending**.

This document defines the trust boundary between LAN discovery, PAKE pairing and permission to replicate business events. It does not claim that membership is implemented merely because the PAKE exchange succeeds.

## 1. Non-negotiable properties

- No permanent, elected or temporary network coordinator. Any peer may relay membership events; no peer stores the authoritative database.
- Business records remain multi-writer and causally replicated. An administrator key authorizes membership changes only; it does not grant global authority over bookings, inventory or financial records.
- Membership is an append-only signed event set. A materialized device registry is a cache derived from that event set, not the source of truth.
- Discovery is untrusted presence metadata. A discovered peer cannot become writable or trigger `MULTI_DEVICE` merely by announcing itself.
- PAKE proves knowledge of a one-time PIN and binds the two endpoints. It does not itself grant workspace membership.
- Admission is not acknowledged until the signed membership event and derived registry are durably committed on the inviter. The joining peer must durably commit and verify the same grant before it can mutate shared data.

## 2. Establishment-scoped trust set

Each establishment has its own membership scope:

`(workspace_id, establishment_id, membership_protocol_version)`.

The trust set contains active administrator device public keys. It is a set of cryptographic capabilities, not a designated network leader.

Genesis creates one initial administrator key on the owner-authorized first device and pins its public key in the genesis event. Additional administrators may be admitted later. Each administrator uses a distinct, non-exportable platform key; private signing keys are never replicated.

The inviter is a temporary enrollment sponsor. It may be any active administrator, and it disappears from the protocol after the admission event is replicated. It is not a coordinator or a server.

### Signature policy v1

- Admit or revoke an **operator**: one signature from any administrator active in the event's causal context.
- Promote an operator to **administrator**: majority of administrators in the event's referenced admin-set digest.
- Revoke an **administrator**: majority of active administrators excluding the target administrator.
- Rotate the recovery public key: majority of active administrators plus proof of possession of the new recovery key.
- A device cannot authorize its own admission, role elevation or revocation.
- If the referenced admin-set digest or causal history is missing, the event remains pending; do not guess the quorum.

The first establishment has one administrator, so its first operator admission requires one signature. This is a bootstrap fact, not a permanent single-admin architecture.

## 3. Device keys and recovery

Use P-256 ECDSA/SHA-256 for the interoperable v1 device-signing profile:

- public key: uncompressed SEC1 point, exactly 65 bytes;
- signature: fixed-width IEEE-P1363 `r || s`, exactly 64 bytes;
- event and public-key fingerprints: 32-byte cryptographic digests;
- canonical signing bytes: versioned binary encoding, never ordinary JSON serialization.

Platform private-key providers:

- Windows: the native Rust application now uses the Microsoft Software Key Storage Provider (CNG) to persist a non-exportable P-256 signing key per workspace/establishment scope. It explicitly disables private-key export and exposes only the 65-byte uncompressed SEC1 public point or a 64-byte low-S IEEE-P1363 signature. This is user-profile software KSP storage, not a claim of TPM hardware backing.
- Android: Android Keystore P-256 signing key. The Capacitor `MembershipKey` plugin now creates one non-exportable P-256 signing identity per workspace/establishment scope and returns only the uncompressed SEC1 public key or a fixed-width low-S IEEE-P1363 signature. Keystore hardware backing is device-dependent and is not asserted by this implementation.
- Web: non-extractable WebCrypto P-256 key persisted as a structured-clone CryptoKey in IndexedDB, subject to browser capability checks (not implemented yet).

The establishment genesis event also pins a separate recovery public key. The recovery private key is generated once and exported only as an explicit owner-controlled offline backup. It is not stored in IndexedDB, SQLite, Supabase or the replicated event log. Recovery can rotate the admin set if all admin devices are lost. If both all admin keys and the recovery credential are lost, new admission is intentionally impossible; local business data remains intact.

### Recovery backup format v1 (implemented primitive; application workflow pending)

- Generate a separate P-256 ECDSA key pair. Never reuse the administrator/device signing key.
- Export the recovery private key as PKCS#8 only in transient memory, then encrypt it before producing the backup.
- Derive the AES-256 key with PBKDF2-HMAC-SHA-256, 600,000 iterations and a random 16-byte salt. Encrypt with AES-256-GCM, a random 12-byte nonce and a 128-bit authentication tag.
- Authenticate the exact workspace ID, establishment ID, recovery public key, format version and salt as additional authenticated data. A backup cannot be moved to another establishment or have its public key substituted.
- Require a passphrase of at least 16 Unicode code points. Normalize it with NFKC before derivation. The passphrase and decrypted PKCS#8 bytes are cleared from their mutable byte buffers after use on a best-effort basis.
- Restore imports the private key as non-extractable and verifies proof of possession against the public key embedded in the backup. The restored signer exists only in memory; this module does not persist recovery private material.
- The owner must export the encrypted backup to an offline medium, verify that the file can be restored, and retain the passphrase separately. Do not commit Genesis until the backup has been exported and verified.
- This primitive currently uses WebCrypto. It does not yet provide the owner-facing download/restore UI or the native Windows CNG import path. Those integrations remain gated; no platform parity is implied.


## 4. Membership event envelope

Membership is an append-only event DAG. There is no global sequence number assigned by a coordinator.

Every event contains:

- protocol magic and version;
- workspace and establishment scope;
- event type: `genesis`, `admit_device`, `revoke_device`, `change_role`, `add_admin`, `remove_admin`, or `rotate_recovery`;
- stable event ID derived from the canonical unsigned payload;
- actor device ID and actor-local monotonic counter;
- previous event ID for that actor;
- sorted causal frontier (device ID + actor counter);
- referenced admin-set digest and required signature policy;
- target device ID, target public key and role where applicable;
- PAKE transcript hash for a PAKE-backed admission;
- issued-at time, bounded reason and protocol capability set;
- one or more signer device IDs and fixed-width signatures.

Canonical encoding is length-prefixed, bounded before allocation, rejects unknown versions, duplicate frontier entries, duplicate signers, non-canonical ordering and trailing bytes. Signatures cover the complete canonical unsigned event, including scope, causal frontier, target key, admin-set digest and PAKE transcript hash.

The event ID excludes signatures so independent peers can merge additional valid signatures for the same event without changing its identity. The signer list is sorted by signer device ID.

## 5. Deterministic merge and partition policy

Each actor's counter is monotonic and local to that actor. The causal frontier defines happens-before relationships. Events from different administrators may be concurrent and are retained; do not collapse them with wall-clock last-write-wins.

For a given target device:

1. A causally later event supersedes the earlier event it references.
2. A concurrent revocation dominates a concurrent admission (deny by default).
3. Concurrent role changes resolve to the most restrictive role.
4. Concurrent admin-set changes without a valid quorum remain pending and freeze further admin-set mutation for that scope until the missing history/signatures arrive.
5. Duplicate event IDs are idempotent. Same event ID with different canonical payload is equivocation and quarantines the sender.
6. A signature from a device that is not an administrator in the event's causal context is invalid, even if that device was an administrator in a later local snapshot.

No peer may silently discard an unknown or causally incomplete membership event. Preserve it as pending evidence and request the missing frontier.

## 6. PAKE-to-membership admission sequence

1. LAN discovery reports a candidate peer only; it grants no trust.
2. An active administrator explicitly selects the peer and approves the displayed device identity.
3. The inviter creates a five-minute, single-use, ten-digit PIN invitation bound to the exact workspace, establishment, inviter ID, joiner ID, protocol version and current membership frontier.
4. Both endpoints complete SPAKE2+ with mutual confirmation. The PIN is never transmitted or persisted.
5. Both endpoints exchange device public keys and prove possession. The PAKE transcript hash is included in the admission event.
6. The inviter creates and signs an `admit_device` event according to the active admin policy.
7. The inviter atomically persists the immutable event and derived membership snapshot. Only then may it send the signed grant.
8. The joiner verifies scope, signer authority, quorum, transcript binding, target public key, causal frontier and event ID; it atomically persists the event and registry.
9. Only after both durable commits may the endpoints establish the authenticated Noise transport and exchange business events.
10. A business-event ACK is sent only after the receiver commits the event, projection, conflict state and cursor atomically.

A failed PAKE, rejected approval, expired PIN, revoked inviter or failed durable write must leave the joining device unauthorized.

## 7. Revocation and stale peers

Revocation is a signed immutable event. A revoked device's later signatures and business events are rejected once the revocation is in the receiver's causal membership history. During a partition, a peer that has not yet received a revocation may continue making local provisional changes; it cannot claim global authorization. After reconnection, the membership DAG is reconciled before business events from that peer are accepted.

A stale peer must not be allowed to re-enroll using an old PIN, old grant, old admin-set digest or old epoch. Protocol capability negotiation is mandatory; unknown membership versions fail closed.

## 8. Durable storage and platform parity

- IndexedDB is the current persistence adapter for Web and the shipping Capacitor/WebView Android runtime. Windows native uses SQLite. Both must persist identical canonical membership event bytes, signer set, causal frontier and derived registry.
- The selected Android direction is React Native with native persistence, but the SQLite integration/contract is still gated by migration issues #35 and #36. Do not describe IndexedDB as the long-term React Native Android store or cut over before lossless migration proof.
- A local membership append commits its event and derived projection atomically. An inbound membership page commits the event/equivocation evidence, evaluation projections and peer cursor atomically.
- The registry projection is rebuildable from the immutable event log.
- Membership events are replicated before business events for a newly admitted peer.
- Supabase may store/backup the same immutable events, but is never a LAN coordinator and is not required for an already-authenticated LAN membership exchange.
- A local `SINGLE_DEVICE` bootstrap registry is not a signed membership grant. It remains local and owner-gated until the genesis event and device key are durably created.

## 9. Required verification before enabling MULTI_DEVICE writes

- P-256 signature test vectors shared by Rust, Android Keystore, Windows CNG and WebCrypto.
- Canonical encoding/decoding fuzz tests, length limits and malformed-frame rejection.
- Signature tamper, wrong signer, stale admin, duplicate signer and wrong-scope rejection.
- Concurrent operator admission, concurrent revocation, admin promotion/removal quorum and partition merge tests.
- Revocation during a partition, stale-peer reconnect and old-grant replay tests.
- Crash/power-loss injection at every transaction boundary in IndexedDB and SQLite.
- PAKE transcript substitution, inviter cancellation, PIN expiry, attempt exhaustion and replay tests.
- Windows↔Android, Android↔Android and browser/native-companion physical tests.
- Independent cryptographic review and a documented recovery drill.

Until all required gates pass, `MULTI_DEVICE` business mutations and production P2P replication remain fail-closed.


### Android provider implementation boundary

The current Windows and Android implementations are native platform providers, not TypeScript key stores. Android is a native Capacitor plugin; Windows is a direct Rust CNG module:

- Windows CNG key container names are derived from SHA-256 over length-prefixed workspace, establishment and device IDs. Android aliases are derived from SHA-256 over length-prefixed workspace, establishment and device IDs. Raw identifiers are not embedded in names.
- Keys use `secp256r1` / P-256 and SHA-256. Android uses `PURPOSE_SIGN`; Windows CNG uses `ECDSA_P256` with private-key export explicitly disabled. Private keys remain in their platform provider and are never returned to JavaScript or the Windows UI.
- Public keys are exported as the 65-byte uncompressed SEC1 point required by membership v1.
- Android's DER ECDSA result and Windows CNG's fixed-width result are normalized to low-S 64-byte IEEE-P1363 before leaving the native provider.
- Key creation is an explicit provisioning operation; public-key lookup and signing never create replacement keys. If a key is missing after restore/profile loss, signing fails closed and the authenticated recovery procedure is required.
- The bridge accepts bounded canonical signing bytes (maximum 32 KiB). It does not accept or expose private-key bytes, PAKE PINs or session keys.
- Android Keystore material is installation/device-bound; app uninstall, device reset or Keystore invalidation can make the key unavailable. Windows CNG material is scoped to the Windows user profile and may be unavailable after profile loss/reset. Restoration must use the separate authenticated recovery procedure, never silent key regeneration under an existing membership identity.

This is a provider primitive only. The admission UI/orchestration, recovery-key lifecycle, WebCrypto provider, shared platform signature vectors, Android on-device instrumentation, physical mixed-platform tests and independent security review remain release gates.


Windows CNG provider specifics:

- The Windows native Rust module uses the Microsoft Software Key Storage Provider and deterministic scope-derived key container names.
- It creates P-256 ECDSA keys, sets the export policy to no private-key export before finalization, exports only `BCRYPT_ECCPUBLIC_BLOB`, and converts that to the protocol's 65-byte SEC1 point.
- It hashes bounded canonical signing bytes with SHA-256, signs through `NCryptSignHash`, validates the 64-byte signature length and canonicalizes low-S using the shared P-256 signature implementation.
- Windows tests create/reopen scoped CNG keys and verify signatures with the Rust P-256 verifier. These tests require the Windows CI runner and do not replace TPM/hardware attestation or independent review.


## 10. Implementation status against current main — 2026-11-30

Implemented components now present on `main` include the shared Rust `no_std + alloc` membership evaluator, bounded/versioned WASM ABI and lazy loader, canonical signed-event builder, Android Keystore and Windows CNG signing providers, and the IndexedDB v18 membership repository. PR #40 merged at `c20731ca26f003700e51ec0f5ada909b6db76579`.

These components do not yet constitute the complete protocol sequence above. The following remain open: production Genesis bootstrap wiring; inviter/joiner PAKE orchestration and transcript/target-key binding; two-sided durable admission state machine; WebCrypto identity policy; authenticated encrypted peer transport; durable ACK/retry and anti-entropy; business-event replication; cross-platform physical-device and fault testing; independent cryptographic review.

Platform persistence distinction: Web and the current shipping Capacitor Android app use IndexedDB; Windows native uses SQLite. React Native Android is the intended target, but its native SQLite persistence contract and lossless migration are not yet approved or implemented. Issues #35 and #36 gate that work. Keep production topology `SINGLE_DEVICE` until all independent P2P acceptance criteria pass.


## 11. Implementation status — 2026-12-03

The following is an implementation register, not a relaxation of the normative protocol above.

- **Implemented foundations:** Rust canonical membership event codec and historical evaluator; external trusted Genesis anchor; bounded membership DAG; P-256 signature/quorum/recovery proof checks; Windows CNG and Android Keystore signing providers; IndexedDB v18 membership repository; Windows SQLite membership repository; bounded/versioned WASM evaluator ABI.
- **Genesis:** IndexedDB and Windows SQLite both have atomic trusted-anchor + signed Genesis provisioning commands. Windows uses `PmsDatabase::provision_trusted_membership_genesis`, merged on `main` via PR #53. Re-run Windows Native tests on the current main SHA and verify rollback, duplicate-bootstrap rejection, scope/key binding and database reopen.
- **PAKE:** Rust SPAKE2+ and native Windows/Android bridges exist. Windows has a PAKE→Noise TCP path and Android exposes native Noise TCP operations. These are transport components, not a complete user-facing enrollment flow.
- **Still missing:** UI-driven peer selection and explicit approval; a single admission state machine shared by Windows and Android; a target-key proof-of-possession challenge signed by the joining device and verified against the exact target key; durable inviter-side `admit_device` commit before grant delivery; independent joiner verification and durable commit of the same canonical envelope; restart/cancel/expiry/revocation recovery; complete native session wiring; physical Windows/Android interoperability; independent security review.
- **Production restriction:** keep `SINGLE_DEVICE`. Do not activate multi-device business mutations based on successful PAKE, Noise handshake, CI or LAN discovery alone.

The current source audit baseline is `79fead8d357ef983322439ffd746e3b3f834485d` (2026-12-03). A code-search audit found no application call sites for `createBoundPakeInvite` or `buildAndAppendLocalMembershipEvent`; their current references are definitions and unit tests only. The Windows native server calls `serve_pake_invite`, but this is not an end-to-end admission UX. Issue #57 tracks the complete flow. Keep `SINGLE_DEVICE` until it and the physical acceptance gates are closed.


## 12. Durable admission recovery implementation — 2026-12-05

The implementation below is now present on main; it is a protocol foundation and does not yet authorize production multi-device mode.

- **IndexedDB v19:** adds `membershipAdmissionSessions`, keyed by workspace, establishment and exact `AdmitDevice` event ID. The record contains only public recovery metadata, bounded imported event IDs, manifest revision/frontier digest, expiry and state/version timestamps. Private keys, PAKE scalars, Noise secrets, transcript secrets and session keys are not persisted.
- **Atomic first contact:** `beginAdmissionSession()` commits the trusted Genesis anchor, initial evaluation state and `approved` recovery record in one strict IndexedDB transaction. Existing anchors cannot be replaced or implicitly adopted; unanchored ledger data, mismatched identities and invalid P-256 public keys fail closed.
- **Durable state machine:** compare-and-swap transitions cover approval, proof delivery, grant receipt, history import, history verification, ACK pending, completion, cancellation, expiry and revocation. Event-ID accumulation is idempotent; expiry prevents further non-terminal progress. `listAdmissionSessions()` makes pending state discoverable after restart.
- **Fresh-session resume:** `resumeMembershipAdmissionJoiner()` and `runMembershipAdmissionResumeInviter()` use a distinct P-256 low-S proof domain bound to the exact admission event ID and the new PAKE transcript hash. The original signed `AdmitDevice` event and its original proof are never rewritten or reused.
- **Transfer recovery:** grant and history replay use an admission-event-specific peer cursor. The append-only event-ID checks make duplicate grant/page replay safe. The joiner verifies the complete event set, manifest revision, frontier digest and exact active local registry entry before ACK.
- **ACK integrity:** ACK carries the exact manifest revision and frontier digest; the inviter rejects an ACK for another event or history frontier. `ack_pending` and `completed` allow safe ACK replay after transport interruption.
- **Revocation checks:** inviter retry refuses to reconnect to a target that is not active under the exact admission event. Resume inviter rechecks the target before grant/history disclosure and before each page. Joiner resume terminalizes the local session when its registry already reflects revocation.
- **Retry service:** `retryPendingMembershipAdmissionResumes()` discovers pending inviter deliveries, checks the target before reconnecting, and requires the connector to return the fresh session transcript hash.

The revoked-target retry patch formerly tracked by PR #58 was ported directly to main; that stale PR was closed after the equivalent code and tests were present on main.

**Still release-blocking:** wire these APIs into the actual application discovery/PAKE/Noise lifecycle and explicit user approval UI; complete crash/power-loss fault injection at every boundary; validate Windows CNG ↔ Android Keystore signatures and physical Windows↔Android admission; complete revocation terminalization across offline partitions; independent cryptographic review. No application call sites currently invoke the admission/resume APIs.

Keep production topology `SINGLE_DEVICE`. `MULTI_DEVICE` remains disabled until application integration and all physical/security acceptance gates pass.
