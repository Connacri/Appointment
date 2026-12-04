import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const dbSource = readFileSync(new URL('../src/db/indexedDb.ts', import.meta.url), 'utf8');

const REQUIRED_MIGRATION_STORES = [
  'bookings',
  'invoices',
  'resources',
  'outbox',
  'tombstones',
  'workspaceEntities',
  'bookingArchiveRecords',
  'bookingArchiveManifests',
  'localBusinessEntities',
  'issuedCards',
  'resourceGroups',
  'eventLogs',
  'p2pEvents',
  'p2pClock',
  'p2pMeta',
  'p2pPeerCursors',
  'p2pRecordFrontiers',
  'p2pTransportQueue',
  'p2pPeerAcks',
  'p2pBookingConflicts',
  'membershipAnchors',
  'membershipEvents',
  'membershipRegistry',
  'membershipConflicts',
  'membershipPeerCursors',
  'membershipEvaluationState',
  'membershipEventEquivocations',
  'membershipAdmissionSessions',
] as const;

test('Android migration inventory includes every current IndexedDB store', () => {
  assert.match(dbSource, /private dbName = 'OmniBook_ObjectBox_Store';/);
  assert.match(dbSource, /private dbVersion = 19;/);

  const createdStores = new Set(
    [...dbSource.matchAll(/createObjectStore\(['"]([^'"]+)['"]/g)].map((match) => match[1]),
  );

  for (const storeName of REQUIRED_MIGRATION_STORES) {
    assert.ok(createdStores.has(storeName), `migration inventory is missing IndexedDB store: ${storeName}`);
  }

  assert.equal(REQUIRED_MIGRATION_STORES.length, 28);
});

test('membership ledger stores are included in the Android migration inventory', () => {
  for (const storeName of [
    'membershipAnchors',
    'membershipEvents',
    'membershipRegistry',
    'membershipConflicts',
    'membershipPeerCursors',
    'membershipEvaluationState',
    'membershipEventEquivocations',
    'membershipAdmissionSessions',
  ]) {
    assert.ok(REQUIRED_MIGRATION_STORES.includes(storeName as (typeof REQUIRED_MIGRATION_STORES)[number]));
  }
});
