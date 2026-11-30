# Appointment P2P Membership WASM ABI v1

Status: implemented in `pake-core/membership-wasm`; Rust unit tests, Clippy and the
`wasm32-unknown-unknown` target are part of the required CI checks. This document is
the wire contract for the TypeScript adapter. It does not enable production P2P.

## Runtime boundary

The package exports five JavaScript functions through wasm-bindgen:

- `membership_abi_version(): number` — returns `1`.
- `evaluate_membership(input: Uint8Array): Uint8Array` — evaluates one bounded
  membership history and returns a versioned binary response.
- `inspect_membership_event(input: Uint8Array): Uint8Array` — decodes one canonical
  event envelope and returns immutable identity/actor-chain metadata for persistence
  indexes. It does not verify historical administrator authorization.
- `prepare_membership_event(input: Uint8Array): Uint8Array` — validates a bounded event
  draft and returns Rust-derived canonical signing bytes, event identity, admin-set
  digest, quorum requirements and any recovery challenge. It does not authorize or persist.
- `finalize_membership_event(input: Uint8Array): Uint8Array` — verifies the supplied
  administrator/recovery signatures against the draft's active signer set and returns
  the canonical signed envelope. It does not replace historical evaluation or repository commit.

The wrapper calls `appointment-membership-core` directly. It does not contain a
TypeScript or JavaScript authorization policy. It has no database, network, clock,
platform private key, PAKE PIN, PAKE scalar, session key or transport access.

Only public trust-anchor fields and canonical signed membership events cross the
boundary. Private signing keys remain in their platform providers.

## Browser build and lazy loading

The production build runs `scripts/build-membership-wasm.mjs`, which compiles
`appointment-membership-wasm` for `wasm32-unknown-unknown` and generates the
`wasm-bindgen --target web` assets under `public/wasm/membership`. The generated
assets are build outputs and are not committed. CI provisions Rust stable, the
WASM target and the pinned `wasm-bindgen-cli 0.2.130` through
`.github/actions/build-membership-wasm`.

`src/services/p2p/membershipWasm.ts` exposes `loadMembershipWasm()`. It dynamically
imports the generated module only when called, shares one initialization promise,
checks ABI version 1 and clears a failed promise so transient load errors can be
retried. The request/response codec is implemented in
`src/services/p2p/membershipWasmCodec.ts`, and
`evaluateMembershipHistoryWithWasm()` in `membershipWasmAdapter.ts` joins the codec
to the lazy loader. The adapter has no TypeScript authorization policy. The IndexedDB membership repository
uses the WASM evaluator and canonical inspector as its default runtime dependencies.
The repository's app-level Genesis bootstrap and inviter/joiner enrollment flow are not
yet wired into production. Actual browser/WebView lazy-loader execution and shared
cross-target conformance remain open.

## Integer and length encoding

- All integers are unsigned, big-endian.
- Every variable-length identifier is encoded as `u16 byte_length + bytes`.
- Identifiers must be 1–256 bytes.
- The owner public key is exactly 65 bytes, uncompressed SEC1 P-256.
- Every event is encoded as `u32 byte_length + canonical event bytes`.
- Each event is at most 32 KiB.
- Event count is at most 4096.
- Entire request is at most 8 MiB.
- Entire response is at most 16 MiB.
- No trailing request bytes are permitted.

The event bytes must decode through `MembershipEvent::decode` and round-trip
byte-for-byte through `canonical_envelope_bytes()`. Non-canonical or malformed
envelopes are rejected before evaluation.

## Request format

| Field | Encoding |
|---|---|
| Magic | 8 bytes: ASCII `APPMWAS1` |
| ABI version | `u16`, value 1 |
| Workspace ID | `u16 length + bytes` |
| Establishment ID | `u16 length + bytes` |
| Owner device ID | `u16 length + bytes` |
| Owner public key | 65 bytes |
| Event count | `u16`, maximum 4096 |
| Events | Repeated `u32 length + canonical signed event bytes` |

The anchor is constructed from the request's independent trust-anchor fields using
`TrustedGenesisAnchor::new`. It is never inferred from a peer-provided Genesis event.

## Response header

| Field | Encoding |
|---|---|
| Magic | 8 bytes: ASCII `APPMWRO1` |
| ABI version | `u16`, value 1 |
| Status | `u8`: 0 = success, 1 = error |

### Successful response body

The fields below appear in this exact order:

1. Accepted event IDs: `u32 count`, then `count × 32 bytes`.
2. Pending events: `u32 count`; each entry is event ID (32), reason (`u8`),
   missing-dependency count (`u16`), then each dependency as required event ID
   (32), device ID (`u16 length + bytes`), actor sequence (`u64`).
3. Rejected events: `u32 count`; each entry is event ID (32), reason (`u8`),
   detail (`u8`).
4. Disputed events: `u32 count`; each entry is event ID (32), target device ID
   (`u16 length + bytes`), conflicting-ID count (`u16`), then 32-byte IDs.
5. Actor-chain forks: `u32 count`; each entry is device ID
   (`u16 length + bytes`), actor sequence (`u64`), conflicting-ID count
   (`u16`), then 32-byte IDs.
6. Administrator forks: `u32 count`; each entry is conflicting-ID count
   (`u16`), then 32-byte IDs, followed by common-ancestor frontier.
7. Registry: `u32 count`; each entry is device ID (`u16 length + bytes`),
   public key (65), role (`u8`), capabilities (`u64`), status (`u8`),
   admission event ID (32), revocation-present flag (`u8`), and revocation
   event ID (32) when the flag is 1.
8. Recovery public key: presence flag (`u8`), then 65 bytes when present.
9. Accepted causal frontier: `u16 count`; each entry is device ID
   (`u16 length + bytes`) and sequence (`u64`).
10. Frontier digest: 32 bytes.

A frontier is already sorted by device ID in the Rust evaluator output.
Registry and conflict projections are derived data; the immutable event log remains
the source of truth in persistence adapters.

### Canonical event metadata inspection

`inspect_membership_event` accepts exactly one complete canonical signed event
envelope as input (maximum 32 KiB). It decodes the envelope in Rust and requires
`encode()` to succeed (including the actor signature and required recovery proof) and
requires the resulting canonical signed envelope to match the input byte-for-byte. The successful
body uses the same response header and magic (`APPMWRO1`, ABI 1, status 0), followed by:

1. Event ID: 32 bytes.
2. Event kind: `u8` (1 Genesis, 2 AdmitDevice, 3 RevokeDevice, 4 ChangeRole,
   5 AddAdmin, 6 RemoveAdmin, 7 RotateRecovery).
3. Workspace ID: `u16 length + bytes`.
4. Establishment ID: `u16 length + bytes`.
5. Actor device ID: `u16 length + bytes`.
6. Actor sequence: `u64`.
7. Previous-actor-event presence: `u8` (0 absent, 1 present), followed by
   the 32-byte previous event ID when present.

Errors use the standard error response body above. This metadata is untrusted
indexing input until the complete event history is accepted by
`evaluate_membership`. It must never be used to authorize a device or grant a
capability by itself.

### Stable pending reason codes

| Code | Meaning |
|---:|---|
| 1 | Missing dependency |
| 2 | Actor-chain fork |
| 3 | Invalid dependency |
| 4 | Genesis not in frontier |
| 5 | Administrator governance frozen |
| 6 | Device state conflict |

### Stable rejection reason codes

| Code | Meaning |
|---:|---|
| 1 | Scope mismatch |
| 2 | Untrusted Genesis |
| 3 | Actor is not an administrator at the event's causal frontier |
| 4 | Signature failure; detail contains the MembershipError code |
| 5 | Invalid membership transition |
| 6 | Invalid causal history |

Role values are the protocol values: 0 Viewer, 1 Operator, 2 Administrator.
Registry status values: 0 Active, 1 Revoked. Presence flags are 0 absent, 1 present.

### Error response body

When status is 1, the body is exactly `u16 error_code + u16 detail_code`.

| Error code | Meaning | Detail |
|---:|---|---|
| 1 | Invalid request or truncated/trailing data | 0 |
| 2 | Unsupported ABI version | 0 |
| 3 | Request exceeds 8 MiB | 0 |
| 4 | Invalid trusted anchor | 0 |
| 5 | Invalid membership event | MembershipError code |
| 6 | Event envelope is not byte-for-byte canonical | 0 |
| 7 | Membership evaluation failed | Evaluation detail below |
| 8 | Encoded response exceeds 16 MiB | 0 |

MembershipError detail codes are stable in source order, explicitly mapped:
1 InvalidLength, 2 InvalidField, 3 InvalidEventShape, 4 UnsupportedEventKind,
5 InvalidRole, 6 InvalidFrontier, 7 EventIdMismatch, 8 AdminSetMismatch,
9 InvalidSignatureSet, 10 UnknownSigner, 11 InvalidKeyOrSignature,
12 InvalidSignature, 13 InsufficientSignatures, 14 RecoveryProofRequired,
15 InvalidEncoding, 16 TrustedGenesisMismatch.

Evaluation detail codes:
1 TooManyEvents, 2xx for Structural(InvalidEvent) where the low byte is the
MembershipError code, 3 EventIdEquivocation, 4 TooManyDependencies,
5 InvalidCausalGraph, 6 MissingGenesis, 7 MultipleGenesis.

## Required adapter behavior

- Validate ABI version before using any response fields.
- Treat any malformed, truncated, oversized or unknown response as a hard failure.
- Do not independently reinterpret authorization outcomes.
- Persist the exact canonical event bytes, anchor and evaluator output atomically in
  the IndexedDB repository; the WASM call itself is pure and does not persist.
- Keep pending, rejected, disputed and equivocation evidence. Never discard an event
  merely because it is not currently accepted.
- Re-evaluate from the immutable event log when the anchor or complete event history
  changes; do not trust a stale projection as a trust anchor.
- Keep production topology at `SINGLE_DEVICE` until the membership persistence,
  platform identity, authenticated transport and end-to-end acceptance gates pass.

## Verification

The conformance fixture in `pake-core/membership-wasm/src/lib.rs` creates a valid
signed Genesis event, evaluates it through the wire ABI, checks deterministic output,
and checks stable error responses for unsupported versions and trailing bytes.
The Rust workspace CI runs native tests/Clippy and compiles
`appointment-membership-wasm` for `wasm32-unknown-unknown`.

The lazy TypeScript loader and production asset-generation path are implemented. The strict TypeScript binary codec and thin adapter are implemented. A deterministic Rust-signed Genesis request is generated during the build, evaluated by the generated WASM module in Node, and decoded by the TypeScript codec; all four runtime smoke/conformance tests pass. Actual browser/WebView loader invocation remains open; IndexedDB membership persistence is not implemented.
