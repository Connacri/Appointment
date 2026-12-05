import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { waitForTransactionCompletion } from '../src/db/indexedDbTransaction';
import { MembershipWasmProtocolError } from '../src/services/p2p/membershipWasmCodec';
import type {
  MembershipEvaluationRequestWire,
  MembershipEvaluationWire,
  MembershipEventMetadataWire,
} from '../src/services/p2p/membershipWasmCodec';
import { MembershipIndexedDbRepository } from '../src/services/p2p/membershipIndexedDbRepository';
// Exercise the canonical service implementation; the db-path module is only a compatibility re-export.

const encoder = new TextEncoder();
const workspaceId = 'workspace-1';
const establishmentId = 'building-1';
const ownerDeviceId = encoder.encode('owner-device');
const ownerPublicKey = new Uint8Array(65).fill(7);
ownerPublicKey[0] = 4;
function p256PublicKey(seed: number): Uint8Array {
  const key = new Uint8Array(65).fill(seed);
  key[0] = 4;
  return key;
}

function envelope(id: number, variant = 0, sequence = 1, previousId?: number, kind = 1): Uint8Array {
  return encoder.encode(JSON.stringify({
    id, variant, sequence,
    ...(previousId === undefined ? {} : { previousId }),
    ...(kind === 1 ? {} : { kind }),
  }));
}
function parseEnvelope(bytes: Uint8Array): { id: number; variant: number; sequence?: number; previousId?: number; kind?: number } {
  return JSON.parse(new TextDecoder().decode(bytes)) as { id: number; variant: number };
}
function eventId(id: number): Uint8Array { return new Uint8Array(32).fill(id); }

async function openDatabase(existingName?: string): Promise<IDBDatabase> {
  const name = existingName ?? ('membership-ledger-test-' + Date.now() + '-' + Math.random());
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('membershipAnchors', { keyPath: ['workspaceId', 'establishmentId'] });
      const events = db.createObjectStore('membershipEvents', {
        keyPath: ['workspaceId', 'establishmentId', 'eventId'],
      });
      events.createIndex('workspaceActorSequence',
        ['workspaceId', 'establishmentId', 'actorDeviceId', 'actorSequence'], { unique: false });
      events.createIndex('workspaceStatus',
        ['workspaceId', 'establishmentId', 'evaluationStatus'], { unique: false });
      const registry = db.createObjectStore('membershipRegistry', {
        keyPath: ['workspaceId', 'establishmentId', 'deviceId'],
      });
      registry.createIndex('workspaceDevice',
        ['workspaceId', 'establishmentId', 'deviceId'], { unique: true });
      registry.createIndex('workspaceStatus',
        ['workspaceId', 'establishmentId', 'status'], { unique: false });
      const conflicts = db.createObjectStore('membershipConflicts', {
        keyPath: ['workspaceId', 'establishmentId', 'conflictId'],
      });
      conflicts.createIndex('workspaceStatus',
        ['workspaceId', 'establishmentId', 'status'], { unique: false });
      db.createObjectStore('membershipPeerCursors', {
        keyPath: ['workspaceId', 'establishmentId', 'peerId'],
      });
      db.createObjectStore('membershipEvaluationState', {
        keyPath: ['workspaceId', 'establishmentId'],
      });
      const equivocations = db.createObjectStore('membershipEventEquivocations', {
        keyPath: ['workspaceId', 'establishmentId', 'eventId', 'observedEnvelopeHash'],
      });
      equivocations.createIndex('workspaceEvent',
        ['workspaceId', 'establishmentId', 'eventId'], { unique: false });
      db.createObjectStore('membershipAdmissionSessions', {
        keyPath: ['workspaceId', 'establishmentId', 'eventId'],
      });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function fixture(evaluationGate?: () => Promise<void>) {
  let db: IDBDatabase;
  const inspect = async (bytes: Uint8Array): Promise<MembershipEventMetadataWire> => {
    const value = parseEnvelope(bytes);
    return {
      eventId: eventId(value.id),
      kind: value.kind ?? 1,
      workspaceId: encoder.encode(workspaceId),
      establishmentId: encoder.encode(establishmentId),
      actorDeviceId: ownerDeviceId,
      actorSequence: BigInt(value.sequence ?? 1),
      ...(value.previousId === undefined ? {} : { previousActorEventId: eventId(value.previousId) }),
    };
  };
  const evaluate = async (request: MembershipEvaluationRequestWire): Promise<MembershipEvaluationWire> => {
    if (request.canonicalEvents.length === 0) {
      throw new MembershipWasmProtocolError('Missing Genesis fixture', 7, 6);
    }
    await evaluationGate?.();
    const ids = request.canonicalEvents.map((bytes) => eventId(parseEnvelope(bytes).id));
    const byVariant = (variant: number) => request.canonicalEvents
      .filter((bytes) => parseEnvelope(bytes).variant === variant)
      .map((bytes) => eventId(parseEnvelope(bytes).id));
    const rejected = byVariant(99);
    const pending = byVariant(98);
    const disputed = byVariant(97);
    const nonAccepted = [...rejected, ...pending, ...disputed];
    const accepted = ids.filter((id) => !nonAccepted.some((item) => item[0] === id[0]));
    return {
      acceptedEventIds: accepted,
      pendingEvents: pending.map((id) => ({ eventId: id, reason: 3, missingDependencies: [] })),
      rejectedEvents: rejected.map((id) => ({ eventId: id, reason: 5, detail: 0 })),
      disputedEvents: disputed.map((id) => ({
        eventId: id,
        targetDeviceId: encoder.encode('target-device'),
        conflictingEventIds: [eventId(250)],
      })),
      actorChainForks: [],
      administratorForks: [],
      registry: accepted.length ? [{
        deviceId: ownerDeviceId,
        publicKey: ownerPublicKey,
        role: 2,
        capabilities: 1n,
        status: 0,
        admissionEventId: accepted[0],
      }] : [],
      recoveryPublicKey: new Uint8Array(65).fill(8),
      causalFrontier: accepted.length ? [{ deviceId: ownerDeviceId, sequence: 1n }] : [],
      frontierDigest: new Uint8Array(32).fill(9),
    };
  };
  const createRepository = (database: IDBDatabase) => new MembershipIndexedDbRepository(
    async (names, mode) => mode === 'readwrite'
      ? database.transaction(names, mode, { durability: 'strict' })
      : database.transaction(names, mode),
    evaluate,
    inspect,
  );
  const ready = openDatabase().then((opened) => {
    db = opened;
    return {
      db,
      repository: createRepository(db),
      reopen: async () => {
        const name = db.name;
        db.close();
        const reopenedDb = await openDatabase(name);
        return { db: reopenedDb, repository: createRepository(reopenedDb) };
      },
    };
  });
  return ready;
}

async function provision(repository: MembershipIndexedDbRepository): Promise<void> {
  await repository.storeTrustedAnchor(
    workspaceId, establishmentId, ownerDeviceId, ownerPublicKey, 'local_creation',
  );
}

test('trusted Genesis, owner projection and evaluation state commit atomically', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());

  const report = await repository.provisionTrustedGenesis(
    workspaceId, establishmentId, ownerDeviceId, ownerPublicKey, envelope(41),
  );

  assert.equal(report.appendedEvents, 1);
  assert.equal(report.acceptedEvents, 1);
  assert.equal(report.pendingEvents, 0);
  assert.equal(report.disputedEvents, 0);
  assert.equal(report.rejectedEvents, 0);
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 1);

  const storedGenesis = await repository.getAcceptedEvent(
    workspaceId, establishmentId, eventId(41),
  );
  assert.ok(storedGenesis);
  assert.equal(storedGenesis.eventKind, 1);
  assert.deepEqual(storedGenesis.canonicalEnvelope, envelope(41));
  assert.equal(await repository.getAcceptedEvent(
    workspaceId, establishmentId, eventId(42),
  ), undefined);

  const snapshot = await repository.getSnapshot(workspaceId, establishmentId);
  assert.equal(snapshot.anchor.anchorSource, 'local_creation');
  assert.equal(snapshot.evaluationState.revision, 1);
  assert.deepEqual(snapshot.anchor.ownerDeviceId, ownerDeviceId);
  assert.deepEqual(snapshot.anchor.ownerPublicKey, ownerPublicKey);

  const registry = await repository.listRegistry(workspaceId, establishmentId);
  assert.equal(registry.length, 1);
  assert.equal(registry[0].deviceId, '6f776e65722d646576696365');
  assert.equal(registry[0].status, 'active');
  assert.equal(registry[0].role, 2);

  await assert.rejects(
    repository.provisionTrustedGenesis(
      workspaceId, establishmentId, ownerDeviceId, ownerPublicKey, envelope(42),
    ),
    /scope already contains trust or ledger data/i,
  );
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 1);
});

test('membership history export is bounded, deterministic and invalidated by a ledger revision change', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());

  await repository.provisionTrustedGenesis(
    workspaceId, establishmentId, ownerDeviceId, ownerPublicKey, envelope(51),
  );
  await repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(52, 0, 2, 51),
  );

  const manifest = await repository.getMembershipHistoryManifest(workspaceId, establishmentId);
  assert.equal(manifest.revision, 2);
  assert.deepEqual(manifest.eventIds, [
    Array.from(eventId(51), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    Array.from(eventId(52), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  ].sort());

  const firstPage = await repository.getMembershipHistoryPage(
    workspaceId, establishmentId, manifest, 0, 1,
  );
  assert.equal(firstPage.length, 1);
  assert.deepEqual(firstPage[0].canonicalEnvelope, envelope(51));
  const secondPage = await repository.getMembershipHistoryPage(
    workspaceId, establishmentId, manifest, 1, 1,
  );
  assert.equal(secondPage.length, 1);
  assert.deepEqual(secondPage[0].canonicalEnvelope, envelope(52, 0, 2, 51));

  await repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(53, 0, 3, 52),
  );
  await assert.rejects(
    repository.getMembershipHistoryPage(workspaceId, establishmentId, manifest, 0, 1),
    /changed during export/i,
  );
});

test('local AdmitDevice commit creates a durable pending delivery and ACK is persisted idempotently', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  const joiningDeviceId = encoder.encode('joining-device');

  await repository.provisionTrustedGenesis(
    workspaceId, establishmentId, ownerDeviceId, ownerPublicKey, envelope(61),
  );
  await repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(62, 0, 2, 61, 2), joiningDeviceId,
  );

  const pending = await repository.listPendingAdmissionDeliveries(workspaceId, establishmentId);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].eventId, Array.from(eventId(62), (byte) => byte.toString(16).padStart(2, '0')).join(''));
  assert.equal(pending[0].admissionDeliveryStatus, 'pending');
  assert.equal(
    pending[0].admissionTargetDeviceId,
    Array.from(joiningDeviceId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
  );

  await repository.markAdmissionDeliveryAcknowledged(
    workspaceId, establishmentId, eventId(62), ownerDeviceId, joiningDeviceId,
  );
  await repository.markAdmissionDeliveryAcknowledged(
    workspaceId, establishmentId, eventId(62), ownerDeviceId, joiningDeviceId,
  );
  assert.equal((await repository.listPendingAdmissionDeliveries(workspaceId, establishmentId)).length, 0);
  const stored = await repository.getAcceptedEvent(workspaceId, establishmentId, eventId(62));
  assert.equal(stored?.admissionDeliveryStatus, 'acknowledged');
  assert.ok(stored?.admissionDeliveryAcknowledgedAt);

  await assert.rejects(
    repository.markAdmissionDeliveryAcknowledged(
      workspaceId, establishmentId, eventId(62), encoder.encode('another-device'), joiningDeviceId,
    ),
    /does not match an accepted local AdmitDevice delivery record/i,
  );
  await assert.rejects(
    repository.markAdmissionDeliveryAcknowledged(
      workspaceId, establishmentId, eventId(62), ownerDeviceId, encoder.encode('wrong-target'),
    ),
    /does not match an accepted local AdmitDevice delivery record/i,
  );

});

test('authenticated admission is an explicit trusted-anchor provenance', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());

  await repository.storeTrustedAnchor(
    workspaceId, establishmentId, ownerDeviceId, ownerPublicKey, 'authenticated_admission',
  );
  const snapshot = await repository.getSnapshot(workspaceId, establishmentId);
  assert.equal(snapshot.anchor.anchorSource, 'authenticated_admission');
  assert.equal(snapshot.evaluationState.revision, 0);
});

test('rejected Genesis leaves no trusted anchor or partial membership state', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());

  await assert.rejects(
    repository.provisionTrustedGenesis(
      workspaceId, establishmentId, ownerDeviceId, ownerPublicKey, envelope(43, 99),
    ),
    /did not accept an isolated owner Genesis projection/i,
  );

  assert.equal(await repository.countEvents(workspaceId, establishmentId), 0);
  await assert.rejects(
    repository.getSnapshot(workspaceId, establishmentId),
    /trusted membership snapshot is incomplete/i,
  );
  assert.deepEqual(await repository.listRegistry(workspaceId, establishmentId), []);
});

test('trusted anchor mutation during WASM evaluation aborts the ledger commit', async (t) => {
  let signalEvaluationStarted!: () => void;
  let releaseEvaluation!: () => void;
  const evaluationStarted = new Promise<void>((resolve) => { signalEvaluationStarted = resolve; });
  const evaluationBlocked = new Promise<void>((resolve) => { releaseEvaluation = resolve; });
  const { db, repository } = await fixture(async () => {
    signalEvaluationStarted();
    await evaluationBlocked;
  });
  t.after(() => db.close());
  await provision(repository);

  const append = repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(88),
  );
  await evaluationStarted;

  const mutation = db.transaction('membershipAnchors', 'readwrite');
  const completed = waitForTransactionCompletion(mutation, 'mutateTrustedAnchorInTest');
  const store = mutation.objectStore('membershipAnchors');
  const read = store.get([workspaceId, establishmentId]);
  read.onsuccess = () => {
    const current = read.result as { ownerPublicKey: Uint8Array };
    store.put({ ...current, ownerPublicKey: p256PublicKey(12) });
  };
  read.onerror = () => mutation.abort();
  await completed;
  releaseEvaluation();

  await assert.rejects(append, /trusted membership anchor changed/i);
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 0);
});

test('local append is durable, idempotent and projections rebuild from the immutable log', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  await provision(repository);

  const first = await repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(1),
  );
  assert.equal(first.appendedEvents, 1);
  assert.equal(first.acceptedEvents, 1);
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 1);
  assert.equal((await repository.listRegistry(workspaceId, establishmentId)).length, 1);

  const replay = await repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(1),
  );
  assert.deepEqual(replay, {
    appendedEvents: 0, acceptedEvents: 0, pendingEvents: 0, disputedEvents: 0, rejectedEvents: 0,
  });

  const clear = db.transaction('membershipRegistry', 'readwrite');
  const cleared = waitForTransactionCompletion(clear, 'testClearMembershipProjection');
  clear.objectStore('membershipRegistry').clear();
  await cleared;
  assert.equal((await repository.listRegistry(workspaceId, establishmentId)).length, 0);

  const rebuilt = await repository.rebuildProjection(workspaceId, establishmentId);
  assert.equal(rebuilt.acceptedEvents, 1);
  assert.equal((await repository.listRegistry(workspaceId, establishmentId)).length, 1);
});

test('inbound event append and peer cursor commit atomically; duplicate delivery is idempotent', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  await provision(repository);

  const first = await repository.applyInboundBatch({
    workspaceId, establishmentId, peerId: 'peer-a',
    expectedCursor: 0, nextCursor: 1, canonicalEnvelopes: [envelope(2)],
  });
  assert.equal(first.appendedEvents, 1);
  assert.equal(first.acceptedEvents, 1);
  assert.equal(await repository.getPeerCursor(workspaceId, establishmentId, 'peer-a'), 1);

  const replay = await repository.applyInboundBatch({
    workspaceId, establishmentId, peerId: 'peer-a',
    expectedCursor: 1, nextCursor: 2, canonicalEnvelopes: [envelope(2)],
  });
  assert.equal(replay.appendedEvents, 0);
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 1);
  assert.equal(await repository.getPeerCursor(workspaceId, establishmentId, 'peer-a'), 2);
});

test('same event ID with another canonical envelope retains equivocation and clears registry', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  await provision(repository);
  await repository.applyInboundBatch({
    workspaceId, establishmentId, peerId: 'peer-a',
    expectedCursor: 0, nextCursor: 1, canonicalEnvelopes: [envelope(3, 0)],
  });

  const result = await repository.applyInboundBatch({
    workspaceId, establishmentId, peerId: 'peer-b',
    expectedCursor: 0, nextCursor: 1, canonicalEnvelopes: [envelope(3, 1)],
  });
  assert.equal(result.disputedEvents, 1);
  assert.equal((await repository.listRegistry(workspaceId, establishmentId)).length, 0);
  assert.deepEqual(
    Array.from((await repository.getSnapshot(workspaceId, establishmentId)).evaluationState.frontierDigest),
    new Array(32).fill(0),
  );
  assert.equal(await repository.getPeerCursor(workspaceId, establishmentId, 'peer-b'), 1);

  const tx = db.transaction('membershipEventEquivocations', 'readonly');
  const completion = waitForTransactionCompletion(tx, 'countEquivocationEvidence');
  const evidence = await requestResultForTest(
    tx.objectStore('membershipEventEquivocations').getAll(),
  );
  await completion;
  assert.equal(evidence.length, 1);
});

test('malformed inbound page and stale cursor cannot append events or advance cursors', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  await provision(repository);

  await assert.rejects(repository.applyInboundBatch({
    workspaceId, establishmentId, peerId: 'peer-c',
    expectedCursor: 0, nextCursor: 1, canonicalEnvelopes: [envelope(4), new Uint8Array([0xff])],
  }));
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 0);
  assert.equal(await repository.getPeerCursor(workspaceId, establishmentId, 'peer-c'), 0);

  await assert.rejects(repository.applyInboundBatch({
    workspaceId, establishmentId, peerId: 'peer-c',
    expectedCursor: 9, nextCursor: 10, canonicalEnvelopes: [envelope(4)],
  }), /cursor mismatch/i);
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 0);
  assert.equal(await repository.getPeerCursor(workspaceId, establishmentId, 'peer-c'), 0);
});

test('local events not accepted by Rust roll back, including pending and disputed outcomes', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  await provision(repository);

  await assert.rejects(repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(5, 99),
  ), /must be accepted by Rust historical authorization; received rejected/i);
  await assert.rejects(repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(6, 98),
  ), /must be accepted by Rust historical authorization; received pending/i);
  await assert.rejects(repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(7, 97),
  ), /must be accepted by Rust historical authorization; received disputed/i);

  assert.equal(await repository.countEvents(workspaceId, establishmentId), 0);
  assert.equal((await repository.listRegistry(workspaceId, establishmentId)).length, 0);
  assert.deepEqual(await repository.getPeerCursor(workspaceId, establishmentId, 'unused-peer'), 0);
});

function requestResultForTest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}


test('empty inbound page validates the stored cursor and never skips remote events', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  await provision(repository);

  await assert.rejects(repository.applyInboundBatch({
    workspaceId, establishmentId, peerId: 'peer-empty',
    expectedCursor: 4, nextCursor: 4, canonicalEnvelopes: [],
  }), /cursor mismatch/i);
  assert.equal(await repository.getPeerCursor(workspaceId, establishmentId, 'peer-empty'), 0);

  const accepted = await repository.applyInboundBatch({
    workspaceId, establishmentId, peerId: 'peer-empty',
    expectedCursor: 0, nextCursor: 0, canonicalEnvelopes: [],
  });
  assert.deepEqual(accepted, {
    appendedEvents: 0, acceptedEvents: 0, pendingEvents: 0, disputedEvents: 0, rejectedEvents: 0,
  });
});


test('idempotent local append does not report success for an already stored rejected event', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  await provision(repository);

  const rejectedEnvelope = envelope(19, 99);
  const inbound = await repository.applyInboundBatch({
    workspaceId, establishmentId, peerId: 'peer-rejected',
    expectedCursor: 0, nextCursor: 1, canonicalEnvelopes: [rejectedEnvelope],
  });
  assert.equal(inbound.rejectedEvents, 1);
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 1);

  await assert.rejects(repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, rejectedEnvelope,
  ), /existing local membership event is not accepted/i);
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 1);
});

test('local append enforces the next actor sequence and previous-event link', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  await provision(repository);

  assert.equal((await repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(10, 0, 1),
  )).appendedEvents, 1);

  await assert.rejects(repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(11, 0, 1),
  ), /actor sequence and previous-event chain/i);

  assert.equal((await repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(11, 0, 2, 10),
  )).appendedEvents, 1);

  await assert.rejects(repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(12, 0, 3, 99),
  ), /actor sequence and previous-event chain/i);
  assert.equal(await repository.countEvents(workspaceId, establishmentId), 2);
});

test('trusted anchor provisioning refuses to adopt orphan membership events', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());

  const tx = db.transaction('membershipEvents', 'readwrite');
  const completed = waitForTransactionCompletion(tx, 'seedUnanchoredMembershipEvent');
  tx.objectStore('membershipEvents').put({
    workspaceId,
    establishmentId,
    eventId: Array.from(eventId(13), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    actorDeviceId: Array.from(ownerDeviceId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    actorSequence: '00000000000000000001',
    previousActorEventId: null,
    eventKind: 1,
    canonicalEnvelope: envelope(13),
    evaluationStatus: 'pending',
    receivedFromPeer: 'untrusted-peer',
    receivedAt: new Date().toISOString(),
  });
  await completed;

  await assert.rejects(provision(repository), /unanchored membership event\/equivocation data/i);
  await assert.rejects(repository.getSnapshot(workspaceId, establishmentId), /snapshot is incomplete/i);
});

test('membership log and projection survive database close/reopen', async (t) => {
  const { db, repository, reopen } = await fixture();
  t.after(() => db.close());
  await provision(repository);
  await repository.appendLocalEvent(
    workspaceId, establishmentId, ownerDeviceId, envelope(14),
  );

  const reopened = await reopen();
  t.after(() => reopened.db.close());
  assert.equal(await reopened.repository.countEvents(workspaceId, establishmentId), 1);
  assert.equal((await reopened.repository.listRegistry(workspaceId, establishmentId)).length, 1);
  const rebuilt = await reopened.repository.rebuildProjection(workspaceId, establishmentId);
  assert.equal(rebuilt.acceptedEvents, 1);
  assert.equal((await reopened.repository.listRegistry(workspaceId, establishmentId)).length, 1);
});

test('joiner admission session and trusted Genesis anchor are created atomically and survive reopen', async (t) => {
  const { db, repository, reopen } = await fixture();
  t.after(() => db.close());
  const event = eventId(201);
  const inviter = encoder.encode('inviter-device');
  const joining = encoder.encode('joining-device');
  const targetKey = p256PublicKey(11);
  const expiresAtMs = Date.now() + 60_000;

  const created = await repository.beginAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    inviterDeviceId: inviter, joiningDeviceId: joining,
    ownerDeviceId, ownerPublicKey, targetPublicKey: targetKey,
    expiresAtMs,
  });
  assert.equal(created.state, 'approved');
  assert.equal(created.stateVersion, 1);
  assert.equal(created.eventId, Array.from(event, (byte) => byte.toString(16).padStart(2, '0')).join(''));
  assert.deepEqual(created.ownerPublicKey, ownerPublicKey);
  assert.deepEqual(created.targetPublicKey, targetKey);
  assert.deepEqual(created.importedEventIds, []);
  const pendingSessions = await repository.listAdmissionSessions(workspaceId, establishmentId, joining);
  assert.equal(pendingSessions.length, 1);
  assert.equal(pendingSessions[0].eventId, created.eventId);
  assert.deepEqual(await repository.listAdmissionSessions(
    workspaceId, establishmentId, encoder.encode('another-device'),
  ), []);

  const snapshot = await repository.getSnapshot(workspaceId, establishmentId);
  assert.equal(snapshot.anchor.anchorSource, 'authenticated_admission');
  assert.deepEqual(snapshot.anchor.ownerDeviceId, ownerDeviceId);
  assert.equal(snapshot.evaluationState.revision, 0);

  const reopened = await reopen();
  t.after(() => reopened.db.close());
  const restored = await reopened.repository.getAdmissionSession(workspaceId, establishmentId, event);
  assert.equal(restored?.state, 'approved');
  assert.equal(restored?.inviterDeviceId, Array.from(inviter, (byte) => byte.toString(16).padStart(2, '0')).join(''));
});

test('admission session retries are immutable and refuse to adopt an unrelated existing anchor', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  const input = {
    workspaceId, establishmentId, eventId: eventId(202),
    inviterDeviceId: encoder.encode('inviter-device'),
    joiningDeviceId: encoder.encode('joining-device'),
    ownerDeviceId, ownerPublicKey, targetPublicKey: new Uint8Array(65).fill(12),
    expiresAtMs: Date.now() + 60_000,
  };
  const first = await repository.beginAdmissionSession(input);
  const replay = await repository.beginAdmissionSession(input);
  assert.equal(replay.stateVersion, first.stateVersion);
  await assert.rejects(repository.beginAdmissionSession({
    ...input, targetPublicKey: p256PublicKey(13),
  }), /does not match its immutable event/i);
});

test('admission session state transitions are compare-and-swap, durable and idempotent', async (t) => {
  const { db, repository, reopen } = await fixture();
  t.after(() => db.close());
  const event = eventId(203);
  await repository.beginAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    inviterDeviceId: encoder.encode('inviter-device'),
    joiningDeviceId: encoder.encode('joining-device'),
    ownerDeviceId, ownerPublicKey, targetPublicKey: p256PublicKey(14),
    expiresAtMs: Date.now() + 60_000,
  });

  const proofSent = await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'approved', nextState: 'proof_sent',
  });
  assert.equal(proofSent.stateVersion, 2);
  const proofReplay = await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'approved', nextState: 'proof_sent',
  });
  assert.equal(proofReplay.stateVersion, 2);

  await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'proof_sent', nextState: 'grant_received',
  });
  await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'grant_received', nextState: 'history_importing',
  });
  const importedId = Array.from(eventId(204), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const page = await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'history_importing', nextState: 'history_importing',
    importedEventIds: [importedId],
  });
  assert.deepEqual(page.importedEventIds, [importedId]);
  const duplicatePage = await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'history_importing', nextState: 'history_importing',
    importedEventIds: [importedId],
  });
  assert.equal(duplicatePage.stateVersion, page.stateVersion);

  const manifestIds = [toHexForTest(event), importedId].sort();
  const verified = await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'history_importing', nextState: 'history_verified',
    importedEventIds: [toHexForTest(event)],
    manifest: { revision: 2, eventIds: manifestIds, frontierDigest: new Uint8Array(32).fill(9) },
  });
  assert.equal(verified.state, 'history_verified');
  assert.deepEqual(verified.manifestEventIds, manifestIds);

  await assert.rejects(repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'history_importing', nextState: 'history_verified',
    manifest: { revision: 2, eventIds: [toHexForTest(event)], frontierDigest: new Uint8Array(32).fill(9) },
  }), /manifest is stale or does not match/i);

  const reopened = await reopen();
  t.after(() => reopened.db.close());
  const durable = await reopened.repository.getAdmissionSession(workspaceId, establishmentId, event);
  assert.equal(durable?.state, 'history_verified');
  assert.deepEqual(durable?.importedEventIds, manifestIds);

  await reopened.repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'history_verified', nextState: 'ack_pending',
  });
  const laterEventId = toHexForTest(eventId(207));
  const refreshed = await reopened.repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'ack_pending', nextState: 'ack_pending',
    importedEventIds: [laterEventId],
    manifest: {
      revision: 3,
      eventIds: [...manifestIds, laterEventId],
      frontierDigest: new Uint8Array(32).fill(10),
    },
  });
  assert.equal(refreshed.manifestRevision, 3);
  assert.deepEqual(refreshed.manifestEventIds, [...manifestIds, laterEventId].sort());
  await reopened.repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'ack_pending', nextState: 'completed',
  });
  await assert.rejects(reopened.repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'ack_pending', nextState: 'history_importing',
  }), /invalid or stale/i);
});

test('admission bootstrap refuses unanchored membership ledger data', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  const tx = db.transaction('membershipEvents', 'readwrite');
  const completed = waitForTransactionCompletion(tx, 'seedUnanchoredAdmissionEvent');
  tx.objectStore('membershipEvents').put({
    workspaceId, establishmentId,
    eventId: Array.from(eventId(205), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    actorDeviceId: Array.from(ownerDeviceId, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    actorSequence: '00000000000000000001', previousActorEventId: null,
    eventKind: 1, canonicalEnvelope: envelope(205), evaluationStatus: 'pending',
    receivedFromPeer: 'untrusted-peer', receivedAt: new Date().toISOString(),
  });
  await completed;
  await assert.rejects(repository.beginAdmissionSession({
    workspaceId, establishmentId, eventId: eventId(206),
    inviterDeviceId: encoder.encode('inviter-device'),
    joiningDeviceId: encoder.encode('joining-device'),
    ownerDeviceId, ownerPublicKey, targetPublicKey: p256PublicKey(15),
    expiresAtMs: Date.now() + 60_000,
  }), /unanchored membership events exist/i);
  await assert.rejects(repository.getSnapshot(workspaceId, establishmentId), /snapshot is incomplete/i);
});

function toHexForTest(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}


test('expired admission sessions cannot advance same-state checkpoints and are terminalized explicitly', async (t) => {
  const { db, repository } = await fixture();
  t.after(() => db.close());
  const event = eventId(208);
  await repository.beginAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    inviterDeviceId: encoder.encode('inviter-device'),
    joiningDeviceId: encoder.encode('joining-device'),
    ownerDeviceId, ownerPublicKey, targetPublicKey: p256PublicKey(16),
    expiresAtMs: 20_000, nowMs: 10_000,
  });
  await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'approved', nextState: 'proof_sent', nowMs: 11_000,
  });
  await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'proof_sent', nextState: 'grant_received', nowMs: 12_000,
  });
  await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'grant_received', nextState: 'history_importing', nowMs: 13_000,
  });
  await assert.rejects(repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'history_importing', nextState: 'history_importing',
    importedEventIds: [toHexForTest(eventId(209))], nowMs: 21_000,
  }), /session has expired/i);
  const expired = await repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'history_importing', nextState: 'expired', nowMs: 21_000,
  });
  assert.equal(expired.state, 'expired');
  await assert.rejects(repository.transitionAdmissionSession({
    workspaceId, establishmentId, eventId: event,
    expectedState: 'expired', nextState: 'history_importing', nowMs: 22_000,
  }), /invalid or stale/i);
});
