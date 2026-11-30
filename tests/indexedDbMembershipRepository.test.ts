import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IndexedDbMembershipRepository } from '../src/db/indexedDbMembershipRepository';

const STORE_NAMES = [
  'membershipAnchors',
  'membershipEvents',
  'membershipRegistry',
  'membershipConflicts',
  'membershipPeerCursors',
  'membershipEvaluationState',
  'membershipEventEquivocations',
];

async function createRepository(name: string): Promise<{
  repository: IndexedDbMembershipRepository;
  close: () => void;
}> {
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore('membershipAnchors', { keyPath: ['workspaceId', 'establishmentId'] });
    db.createObjectStore('membershipEvents', { keyPath: ['workspaceId', 'establishmentId', 'eventId'] });
    db.createObjectStore('membershipRegistry', { keyPath: ['workspaceId', 'establishmentId', 'deviceId'] });
    db.createObjectStore('membershipConflicts', { keyPath: ['workspaceId', 'establishmentId', 'conflictId'] });
    db.createObjectStore('membershipPeerCursors', { keyPath: ['workspaceId', 'establishmentId', 'peerId'] });
    db.createObjectStore('membershipEvaluationState', { keyPath: ['workspaceId', 'establishmentId'] });
    db.createObjectStore('membershipEventEquivocations', {
      keyPath: ['workspaceId', 'establishmentId', 'eventId', 'observedEnvelopeHash'],
    });
  };
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const repository = new IndexedDbMembershipRepository(async (stores, mode) => (
    mode === 'readwrite'
      ? db.transaction(stores, mode, { durability: 'strict' })
      : db.transaction(stores, mode)
  ));
  return { repository, close: () => db.close() };
}

function anchor(workspaceId = 'workspace-A', establishmentId = 'hotel-A') {
  const encoder = new TextEncoder();
  return {
    workspaceId: encoder.encode(workspaceId),
    establishmentId: encoder.encode(establishmentId),
    ownerDeviceId: encoder.encode('owner-device'),
    ownerPublicKey: new Uint8Array(65).fill(7),
  };
}

test('trusted anchor is provisioned idempotently and cannot be replaced', async () => {
  const { repository, close } = await createRepository('membership-anchor-idempotency');
  try {
    const trusted = anchor();
    await repository.provisionTrustedAnchor('workspace-A', 'hotel-A', trusted);
    await repository.provisionTrustedAnchor('workspace-A', 'hotel-A', trusted);

    await assert.rejects(
      repository.provisionTrustedAnchor('workspace-A', 'hotel-A', {
        ...trusted,
        ownerPublicKey: new Uint8Array(65).fill(8),
      }),
      (error: unknown) => error instanceof Error
        && error.message.includes('different trusted anchor'),
    );

    const tx = await Promise.resolve(
      // Verify the persisted key path is string-scoped rather than byte-array-scoped.
      (repository as unknown as { createTransaction: (names: string[], mode: 'readonly') => Promise<IDBTransaction> })
        .createTransaction(['membershipAnchors'], 'readonly'),
    );
    const record = await new Promise<unknown>((resolve, reject) => {
      const request = tx.objectStore('membershipAnchors').get(['workspace-A', 'hotel-A']);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    assert.ok(record);
    assert.equal((record as { workspaceId: string }).workspaceId, 'workspace-A');
    assert.equal((record as { establishmentId: string }).establishmentId, 'hotel-A');
  } finally {
    close();
  }
});

test('inbound membership page refuses to run without an independently provisioned anchor', async () => {
  const { repository, close } = await createRepository('membership-anchor-required');
  try {
    await assert.rejects(
      repository.applyInboundPage({
        workspaceId: 'workspace-A',
        establishmentId: 'hotel-A',
        peerId: 'peer-B',
        expectedCursor: 0,
        nextCursor: 1,
        canonicalEnvelopes: [],
      }),
      (error: unknown) => error instanceof Error
        && error.message.includes('No trusted membership anchor'),
    );
  } finally {
    close();
  }
});

test('membership repository rejects cursor regression before opening a write transaction', async () => {
  const { repository, close } = await createRepository('membership-cursor-regression');
  try {
    await assert.rejects(
      repository.applyInboundPage({
        workspaceId: 'workspace-A',
        establishmentId: 'hotel-A',
        peerId: 'peer-B',
        expectedCursor: 2,
        nextCursor: 1,
        canonicalEnvelopes: [],
      }),
      (error: unknown) => error instanceof Error
        && error.message.includes('cannot move backwards'),
    );
  } finally {
    close();
  }
});
