import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const dbSource = readFileSync(new URL('../src/db/indexedDb.ts', import.meta.url), 'utf8');

test('upgrade checks an object store exists before opening it for index changes', () => {
  assert.match(
    dbSource,
    /db\.objectStoreNames\.contains\('bookingArchiveRecords'\)[\s\S]*?objectStore\('bookingArchiveRecords'\)/,
  );
  assert.match(
    dbSource,
    /db\.objectStoreNames\.contains\('p2pTransportQueue'\)[\s\S]*?objectStore\('p2pTransportQueue'\)/,
  );
});

test('new archive and P2P queue stores are created with every index required by readers', () => {
  assert.match(
    dbSource,
    /createObjectStore\('bookingArchiveRecords'[\s\S]*?createIndex\('workspaceStartDate', \['workspaceId', 'startDate'\]/,
  );
  assert.match(
    dbSource,
    /createObjectStore\('p2pTransportQueue'[\s\S]*?createIndex\('workspaceEntity', \['workspaceId', 'event\.entity', 'event\.entityId'\]/,
  );
});


test('v19 creates the complete establishment-scoped membership ledger additively', () => {
  assert.match(dbSource, /private dbVersion = 19;/);
  for (const store of [
    'membershipAnchors',
    'membershipEvents',
    'membershipRegistry',
    'membershipConflicts',
    'membershipPeerCursors',
    'membershipEvaluationState',
    'membershipEventEquivocations',
    'membershipAdmissionSessions',
  ]) {
    assert.ok(
      dbSource.includes(`if (!db.objectStoreNames.contains('${store}'))`),
      `missing additive creation guard for ${store}`,
    );
  }
  for (const keyPath of [
    "keyPath: ['workspaceId', 'establishmentId']",
    "keyPath: ['workspaceId', 'establishmentId', 'eventId']",
    "keyPath: ['workspaceId', 'establishmentId', 'deviceId']",
    "keyPath: ['workspaceId', 'establishmentId', 'conflictId']",
    "keyPath: ['workspaceId', 'establishmentId', 'peerId']",
    "keyPath: ['workspaceId', 'establishmentId', 'eventId', 'observedEnvelopeHash']",
    "keyPath: ['workspaceId', 'establishmentId', 'eventId']",
  ]) {
    assert.ok(dbSource.includes(keyPath), `missing membership key path: ${keyPath}`);
  }
  assert.match(
    dbSource,
    /workspaceActorSequence'[\s\S]*?\{ unique: false \}/,
  );
  assert.match(dbSource, /workspaceEvent/);
  assert.match(dbSource, /Deterministic identity makes retries idempotent/);
  assert.doesNotMatch(
    dbSource,
    /createObjectStore\('membershipEventEquivocations',\s*\{[^}]*autoIncrement\s*:\s*true/,
  );
  assert.match(dbSource, /Private keys and PAKE material/);
  assert.match(dbSource, /public recovery metadata only/);
});
