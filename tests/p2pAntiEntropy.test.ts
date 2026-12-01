import assert from 'node:assert/strict';
import test from 'node:test';
import { createP2pEvent } from '../src/services/p2p/protocol';
import {
  MAX_P2P_ANTI_ENTROPY_RANGES_PER_PASS,
  planP2pMissingRanges,
  validateP2pRepairRange,
} from '../src/services/p2p/antiEntropy';

function event(nodeId: string, sequence: number) {
  return createP2pEvent({
    nodeId,
    workspaceId: 'workspace-a',
    entity: 'booking',
    entityId: `booking-${sequence}`,
    operation: 'upsert',
    payload: { id: `booking-${sequence}` },
    createdAt: '2026-12-01T08:00:00.000Z',
    observedClock: sequence === 1 ? {} : { [nodeId]: sequence - 1 },
  });
}

test('plans no repair when local contiguous event history covers the remote prefix', () => {
  const plan = planP2pMissingRanges('peer-a', 20, 20);
  assert.deepEqual(plan.missingRanges, []);
  assert.equal(plan.truncated, false);
});

test('plans exact bounded ranges when the remote has later contiguous events', () => {
  const plan = planP2pMissingRanges('peer-a', 3, 1_203);
  assert.deepEqual(plan.missingRanges, [
    { nodeId: 'peer-a', fromSequence: 4, toSequence: 503 },
    { nodeId: 'peer-a', fromSequence: 504, toSequence: 1_003 },
    { nodeId: 'peer-a', fromSequence: 1_004, toSequence: 1_203 },
  ]);
  assert.equal(plan.truncated, false);
});

test('caps each repair pass and reports remaining work without overflow', () => {
  const plan = planP2pMissingRanges('peer-a', 0, Number.MAX_SAFE_INTEGER);
  assert.equal(plan.missingRanges.length, MAX_P2P_ANTI_ENTROPY_RANGES_PER_PASS);
  assert.equal(plan.missingRanges[0].fromSequence, 1);
  assert.equal(plan.missingRanges.at(-1)?.toSequence, 8_000);
  assert.equal(plan.truncated, true);
});

test('rejects vector-clock-like invalid frontiers and malformed ranges', () => {
  assert.throws(() => planP2pMissingRanges('peer-a', -1, 3), /Invalid P2P anti-entropy/);
  assert.throws(() => planP2pMissingRanges('peer-a', 1.5, 3), /Invalid P2P anti-entropy/);
  assert.throws(() => planP2pMissingRanges('', 0, 3), /Invalid P2P anti-entropy/);
  assert.throws(() => validateP2pRepairRange(
    { nodeId: 'peer-a', fromSequence: 2, toSequence: 3 },
    'workspace-a',
    [event('peer-a', 2)],
  ), /does not match/);
});

test('accepts only exact contiguous event sequences in the requested scope', () => {
  const range = { nodeId: 'peer-a', fromSequence: 2, toSequence: 3 };
  validateP2pRepairRange(range, 'workspace-a', [event('peer-a', 2), event('peer-a', 3)]);
  assert.throws(() => validateP2pRepairRange(
    range, 'workspace-a', [event('peer-a', 2), event('peer-a', 4)],
  ), /sequence gap/);
  assert.throws(() => validateP2pRepairRange(
    range, 'workspace-b', [event('peer-a', 2), event('peer-a', 3)],
  ), /sequence gap/);
  assert.throws(() => validateP2pRepairRange(
    range, 'workspace-a', [event('other-peer', 2), event('other-peer', 3)],
  ), /sequence gap/);
});
