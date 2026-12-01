import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const indexedDb = readFileSync(new URL('../src/db/indexedDb.ts', import.meta.url), 'utf8');
const nativeDb = readFileSync(new URL('../windows-native/src/database_p2p.rs', import.meta.url), 'utf8');

function body(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(from, -1, `Missing method: ${start}`);
  assert.notEqual(to, -1, `Missing method boundary: ${end}`);
  return source.slice(from, to);
}

test('IndexedDB anti-entropy derives a contiguous prefix from stored events, not p2pClock', () => {
  const method = body(
    indexedDb,
    'public async getP2pContiguousNodeSequence(',
    'public async getP2pEventsByNodeRange(',
  );
  assert.match(method, /transaction\(\['p2pEvents'\], 'readonly'\)/);
  assert.match(method, /index\('workspaceNodeSequence'\)/);
  assert.match(method, /validateP2pEvent\(event\)/);
  assert.match(method, /event\.sequence !== expected/);
  assert.match(method, /scanned > 100_000/);
  assert.doesNotMatch(method, /p2pClock/);
});

test('IndexedDB repair reads require exact ordered sequences and enforce count and byte bounds', () => {
  const method = body(
    indexedDb,
    'public async getP2pEventsByNodeRange(',
    'public async isP2pInboundBatchAlreadyApplied(',
  );
  assert.match(method, /toSequence - fromSequence \+ 1 > 500/);
  assert.match(method, /event\.sequence !== fromSequence \+ events\.length/);
  assert.match(method, /totalBytes > MAX_P2P_BATCH_BYTES/);
  assert.match(method, /events\.length !== expectedCount/);
  assert.match(method, /validateP2pEvent\(event\)/);
});

test('SQLite anti-entropy uses the same stored-event contiguous-prefix semantics', () => {
  const method = body(
    nativeDb,
    'pub fn get_p2p_contiguous_node_sequence(',
    'pub fn get_p2p_events_by_node_range(',
  );
  assert.match(method, /FROM p2p_events/);
  assert.match(method, /ORDER BY sequence ASC/);
  assert.match(method, /event\.validate\(\)/);
  assert.match(method, /sequence != expected/);
  assert.match(method, /100_000/);
  assert.doesNotMatch(method, /p2p_clock/);
});

test('SQLite repair reads reject missing, out-of-scope, unordered and oversized ranges', () => {
  const method = body(
    nativeDb,
    'pub fn get_p2p_events_by_node_range(',
    'pub fn get_p2p_outbound_page(',
  );
  assert.match(method, /to_sequence - from_sequence \+ 1 > u64::from\(MAX_P2P_PAGE_SIZE\)/);
  assert.match(method, /event\.workspace_id != workspace_id/);
  assert.match(method, /event\.sequence != from_sequence \+ events\.len\(\) as u64/);
  assert.match(method, /total_bytes > MAX_P2P_BATCH_BYTES/);
  assert.match(method, /events\.len\(\) != expected_count/);
});

test('IndexedDB repair application preserves the normal page cursor and uses the shared atomic apply path', () => {
  const wrapper = body(
    indexedDb,
    'public async applyReceivedP2pRepairRange(',
    'public async applyReceivedP2pBatch(',
  );
  assert.match(wrapper, /getP2pPeerCursor\(batch\.workspaceId, batch\.peerId\)/);
  assert.match(wrapper, /expectedCursor,\s*nextCursor: expectedCursor/);
  assert.match(wrapper, /repairRange: batch\.range/);

  const apply = indexedDb.slice(
    indexedDb.indexOf('public async applyReceivedP2pBatch('),
    indexedDb.indexOf('public async resolveP2pBookingConflict('),
  );
  assert.match(apply, /validateP2pRepairRange\(batch\.repairRange, batch\.workspaceId, batch\.events\)/);
  assert.match(apply, /batch\.repairRange\.nodeId === batch\.peerId/);
  assert.match(apply, /if \(!batch\.repairRange\)\s*\{\s*tx\.objectStore\('p2pPeerCursors'\)\.put/);
  assert.match(apply, /membershipRegistry/);
  assert.match(apply, /createStrictTransaction/);
});

