# P2P Integrity and Secure Transport — implementation contract

## Booking conflict detection

A booking conflict is a business-level invariant violation, not an event-ID collision. Two offline installations can create different booking IDs for the same resource and overlapping stay. The detector therefore groups the immutable event log by booking entity ID, retains each booking's causally maximal event(s), and compares active booking intervals across distinct IDs.

The detector uses the persisted business fields `resourceId`, `sector`, `startDate`, `endDate`, `checkInTime`, `checkOutTime`, and `status`. Cancelled bookings do not occupy a slot. Missing hotel times default to 14:00 check-in and 12:00 check-out. The existing symmetric ten-minute hotel turnover is applied if either booking is a hotel booking.

Date/time comparison is performed as a timezone-independent wall-clock minute calculation. This avoids a device's OS timezone changing the outcome of a replicated conflict calculation. It does not reinterpret the property's local wall clock as a UTC instant for display.

## Conflict lifecycle (required persistence/UI integration)

The deterministic conflict key is derived from workspace ID and the sorted pair of immutable event IDs. The conflict snapshot retains both booking IDs, both event IDs, resource ID, overlap interval, detection timestamp and pending status. A conflict remains pending until a separately replicated resolution event is committed, or until a causally newer booking frontier replaces a source event and removes the overlap. In the latter case the durable snapshot is marked `superseded`; source events remain immutable and retained.

Resolution must name the selected booking, the actor/device, a reason, and the exact source conflict ID. The resolution event must causally include both conflicting source events. The IndexedDB implementation now records `keep_booking` and `reject_both` decisions as immutable `booking_conflict` events; it writes the corresponding cancellation booking events first, then emits the decision event with source and cancellation event references. A receiving peer leaves the conflict pending until those cancellation events are present in the current booking frontiers and causally included by the decision event. Never delete either source event or silently mutate its payload.

## Pair identity and transport security requirements

LAN discovery remains unauthenticated candidate discovery only. A peer announcement must never be treated as authorization.

Each installation needs a persistent signing identity. Pairing must be user-approved and bind the peer public key, peer ID, workspace ID, protocol version, and trust state. Every subsequent connection must prove possession of the paired private key and establish an authenticated encrypted session. Revocation must persist a deny state and invalidate all future sessions for that peer. Resetting the installation UUID must not silently inherit old trust.

Use a reviewed platform cryptographic implementation. Do not implement cryptographic primitives in TypeScript or hand-roll key exchange. The transport must provide mutual authentication, forward secrecy, integrity, replay protection, bounded frame sizes, and explicit protocol negotiation. TLS 1.3 with pinned peer identity is the preferred transport profile where supported.

## Durable delivery contract

A sender persists the offered page and cursor before transmission. A receiver validates the authenticated peer, workspace scope, event envelope, batch count and byte limit; then commits the complete inbound batch and its cursor in one strict durable transaction. Only after that transaction completes may the receiver return an ACK. The sender accepts an ACK only for the exact offered cursor. Retries are at-least-once; event IDs and content hashes make replay idempotent. A crash before ACK causes safe retransmission.

## Convergence acceptance criteria

- Same booking overlap is detected for distinct booking IDs after both events arrive.
- Event arrival order and duplicate delivery do not change the conflict set.
- A causally newer booking update removes a stale overlap only when it actually changes the interval or status.
- A pending conflict survives process restart.
- A resolution is replicated as an immutable event and converges on all trusted peers.
- Revoked peers cannot establish a new authenticated session.
- Windows and Android pass the same protocol fixtures.


## PAKE-bound Noise transport core — implementation status

The shared Rust PAKE core now implements a bounded cryptographic channel engine using the standard protocol name Noise_NNpsk0_25519_ChaChaPoly_SHA256 with Snow 0.10.0. It consumes the single-use SPAKE2+ session-key object and derives the domain-separated PSK inside Rust. The PSK is never returned through JNI, TypeScript, Java or the Windows UI.

The canonical APPNSV01 Noise prologue binds, in fixed initiator/responder order, both device IDs, workspace, establishment, membership epoch, accepted membership-frontier digest, both membership signing-key fingerprints and the confirmed PAKE transcript hash. The joining device is always the Noise initiator; the inviter is always the responder. A prologue mismatch or wrong PAKE-derived PSK causes handshake authentication to fail.

The responder authenticates the PAKE PSK in its encrypted second handshake message. The initiator then sends a first encrypted transport confirmation; the responder verifies it before either side can exchange application records. The Android JNI bridge exposes opaque handshake/transport handles, bounded handshake messages and explicit peer-confirmation/encrypt/decrypt operations. Application plaintext is returned only after native authenticated decryption and mutual confirmation. The Windows PAKE service can consume a single-use session-key handle directly into the same shared Noise handshake. Application frames are limited to 60 KiB plaintext and use a four-byte big-endian length prefix on reliable streams.

This is the cryptographic channel engine, not a complete network transport. The TCP listener/client lifecycle, LAN peer address binding, Android socket plugin, Windows accept/connect worker, membership-authorizer hookup, replication-session adapter, ACK protocol and physical cross-platform validation are still open. The selected Snow implementation has not received an independent formal audit; its transport-state key zeroization behavior also requires explicit security review. Do not enable production multi-device mode until these issues are closed.


### RustSec RUSTSEC-2026-0620 scoped exception

Snow 0.10.0 currently resolves curve25519-dalek 4.1.3 for its X25519 Diffie-Hellman provider. The RustSec advisory is specifically about the AVX-512 Edwards/Ristretto scalar-multiplication backend and explicitly states that x-only multiplication used by X25519 is unaffected. Snow's Dh25519 implementation calls MontgomeryPoint::mul_base_clamped and MontgomeryPoint::mul_clamped, not the affected Edwards/Ristretto operations. All project builds use stable Rust and do not set AVX-512 cfgs or target-cpu=native. The advisory is therefore ignored in .cargo/audit.toml with this rationale. Revisit and remove the exception when Snow upgrades its Curve25519 dependency or the transport provider changes.


## 2026-12-01 — authenticated channel binding v2 and native readback

- The Noise prologue is now canonical `APPNSV02`. It binds a deterministic session ID (lowercase hex of the PAKE transcript hash), P2P protocol version, initiator/responder node IDs, initiator/responder membership device IDs, workspace, establishment, membership epoch, membership-frontier digest, both membership-key fingerprints and the PAKE transcript hash.
- Both Rust and TypeScript codecs reject non-canonical identities, unsupported protocol versions, duplicate node/device identities, zero digests, mismatched session IDs, truncated input and trailing bytes. Maximum encoded binding size is 2 KiB.
- `NoiseHandshake` retains the exact binding used as the Noise prologue. `NoiseTcpConnection` retains that binding and the local Noise role. Android JNI exposes readback from the live connection handle; JavaScript does not reconstruct it from caller-supplied metadata.
- Windows PAKE enrollment now consumes the confirmed session key directly into the shared TCP Noise adapter. Its regression test performs a localhost TCP handshake, mutual key confirmation and a multi-frame application-message round trip.
- This still does not implement durable pairwise credential storage. The PAKE session key is single-use; reconnecting after a TCP disconnect requires a fresh PAKE exchange until platform secure-storage wrapping is implemented. Production topology remains `SINGLE_DEVICE`.


## 2026-12-01 — cross-platform Noise replication RPC and session integration

- Added a bounded JSON RPC layer over the existing native Noise TCP application-message API. It covers outbound/inbound pages, durable page ACKs, contiguous frontiers, exact repair-range reads/applies and repair ACK verification.
- The PAKE joiner (Noise initiator) is the sole RPC client; the inviter (Noise responder) serves requests. Requests are strictly sequential with monotonic per-channel IDs. This is intentional: the current native connection handle exposes one mutable TCP stream operation at a time and does not yet provide split concurrent read/write halves. Do not run two replication initiators on one connection.
- Every inbound RPC re-reads the live APPNSV02 binding, checks the local database node ID against the bound node identity, and re-evaluates signed membership before accessing the repository. Event scope, page cursors, repair ranges and exact event-ID ACKs are checked before responding.
- The Android adapter uses opaque native connection handles; Noise keys remain in Rust. The Windows adapter uses the same APPNSV02 JSON wire contract and the existing SQLite membership-fenced transactions. Both enforce the initiator-only request role and sequential message IDs.
- `runP2pNoiseReplicationSession` connects the Android transport to the existing replication-session engine. The new in-memory two-peer test executes normal page exchange plus anti-entropy repair after simulating already-acknowledged missing event rows; both peers converge while ordinary peer cursors remain unchanged.
- CI passed Quality Checks, all 147 Windows native tests, Clippy, Windows executable/installer packaging and Web Deploy. These tests still do not prove physical Android↔Windows interoperability. Release v1.2.89 was published.
- Remaining: Windows GUI listener/accept worker and Android pairing UX, LAN endpoint advertisement, secure persistent pairwise credentials, connection teardown/reconnect and physical fault-injection. Production topology remains `SINGLE_DEVICE`.


- The established Noise TCP stream now uses a bounded 120-second idle timeout after the handshake; connect/accept/handshake timeouts remain independently bounded to 30 seconds. This avoids inheriting the short connection-establishment timeout as the application-session idle timeout. A timed-out stream is discarded and must be re-established with a fresh PAKE exchange.


## 2026-12-01 — Windows native Noise replication RPC adapter

- Added `windows-native/src/p2p_transport.rs` with the same sequential APPNSV02 RPC operations as the Android TypeScript adapter: page fetch/apply/ACK, contiguous frontier, exact repair-range fetch/apply and exact repair ACK.
- The adapter binds its local node ID, device IDs, workspace and establishment to the live Noise channel. It derives both P-256 public keys from the trusted SQLite membership registry, verifies their SHA-256 fingerprints against the Noise prologue, and checks the accepted membership frontier. Membership is re-read before every request and server operation; SQLite rechecks it inside inbound event transactions.
- The Noise initiator is the only RPC requester; the responder serves one request per `serve_one` call. The caller must run responder servicing on a dedicated worker thread. The new database peer-cursor read supports repair transactions without changing the normal cursor.
- This adds the native protocol adapter API, not GUI listener/accept orchestration or production pairing UX. It has not yet been validated by a physical Windows↔Android transfer. Keep production `SINGLE_DEVICE`.


## PAKE TCP and endpoint discovery

The Android native bridge transports APPPAKE1 public PAKE messages over a bounded TCP socket. The frame header is validated before payload allocation: 8-byte magic, uint16 version, one-byte message type and uint32 payload length. Only the five defined PAKE message kinds and their exact lengths are accepted. The invitation context is bounded to 4,658 bytes. PAKE and Noise use distinct TCP ports bound to the same explicit IPv4 LAN interface; discovery may advertise those ports only as an optional complete pair.

The TCP source address, the invitation context/device IDs, the PAKE transcript hash, the APPNSV02 Noise binding and the durable signed-membership registry are separate checks. A successful PAKE exchange does not add a device to membership and does not authorize replication. The native replication adapter must still verify the current membership anchor, frontier, active entries and signing-key fingerprints before starting a worker.
