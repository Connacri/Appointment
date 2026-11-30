import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectP2pBookingConflicts,
  isBookingConflictSuperseded,
  reconstructP2pBookingConflictFromDecision,
} from '../src/services/p2p/bookingConflictDetection';
import type { P2pEvent } from '../src/services/p2p/protocol';

function bookingEvent(nodeId: string, bookingId: string, payload: Record<string, unknown>, sequence = 1): P2pEvent {
  return {
    protocolVersion: 1,
    eventId: `${nodeId}:${sequence}`,
    nodeId,
    sequence,
    workspaceId: 'hotel-1',
    entity: 'booking',
    entityId: bookingId,
    operation: 'upsert',
    payload: { id: bookingId, resourceId: 'room-101', sector: 'hotel', status: 'confirmed', ...payload },
    clock: { [nodeId]: sequence },
    createdAt: '2026-11-26T10:00:00.000Z',
  };
}

const stay = (id: string, startDate: string, endDate: string, extra: Record<string, unknown> = {}) =>
  bookingEvent(`node-${id}`, id, { startDate, endDate, ...extra });

test('detects same-room overlap even when offline devices generated different booking IDs', () => {
  const conflicts = detectP2pBookingConflicts([
    stay('A', '2026-12-01', '2026-12-04'),
    stay('B', '2026-12-03', '2026-12-05'),
  ], '2026-11-26T12:00:00.000Z');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].firstBookingId, 'A');
  assert.equal(conflicts[0].secondBookingId, 'B');
  assert.equal(conflicts[0].status, 'pending');
  assert.equal(conflicts[0].id, 'booking-overlap:hotel-1:node-A%3A1:node-B%3A1');
});

test('does not report different rooms, cancelled stays, or non-overlapping stays', () => {
  const conflicts = detectP2pBookingConflicts([
    stay('A', '2026-12-01', '2026-12-02'),
    stay('B', '2026-12-02', '2026-12-03'),
    stay('C', '2026-12-01', '2026-12-03', { resourceId: 'room-102' }),
    stay('D', '2026-12-01', '2026-12-03', { status: 'cancelled' }),
  ]);
  assert.equal(conflicts.length, 0);
});

test('applies the ten-minute hotel turnover symmetrically', () => {
  const before = bookingEvent('node-A', 'A', {
    startDate: '2026-12-01', endDate: '2026-12-02', checkOutTime: '12:00',
  });
  const afterWithin = bookingEvent('node-B', 'B', {
    startDate: '2026-12-02', endDate: '2026-12-03', checkInTime: '12:05',
  });
  const afterOutside = bookingEvent('node-C', 'C', {
    startDate: '2026-12-02', endDate: '2026-12-03', checkInTime: '12:10',
  });
  const turnoverConflicts = detectP2pBookingConflicts([before, afterWithin]);
  assert.equal(turnoverConflicts.length, 1);
  assert.equal(turnoverConflicts[0].startAt, '2026-12-02T12:00:00.000Z');
  assert.equal(turnoverConflicts[0].endAt, '2026-12-02T12:05:00.000Z');
  assert.ok(Date.parse(turnoverConflicts[0].endAt) >= Date.parse(turnoverConflicts[0].startAt));
  assert.equal(detectP2pBookingConflicts([before, afterOutside]).length, 0);
});

test('uses only the causal frontier of each booking and ignores stale versions', () => {
  const stale = stay('A', '2026-12-01', '2026-12-05');
  const newer: P2pEvent = {
    ...stale,
    eventId: 'node-A:2',
    sequence: 2,
    clock: { 'node-A': 2, 'node-B': 1 },
    payload: { ...(stale.payload as object), startDate: '2026-12-01', endDate: '2026-12-02' },
    createdAt: '2026-11-26T10:01:00.000Z',
  };
  const other = stay('B', '2026-12-03', '2026-12-04');
  assert.equal(detectP2pBookingConflicts([stale, newer, other]).length, 0);
});

test('produces stable conflict identifiers independent of event arrival order', () => {
  const a = stay('A', '2026-12-01', '2026-12-04');
  const b = stay('B', '2026-12-03', '2026-12-05');
  const detectedAt = '2026-11-26T12:00:00.000Z';
  assert.deepEqual(
    detectP2pBookingConflicts([a, b], detectedAt),
    detectP2pBookingConflicts([b, a], detectedAt),
  );
});

test('does not compare bookings across workspace boundaries', () => {
  const a = stay('A', '2026-12-01', '2026-12-04');
  const b = { ...stay('B', '2026-12-03', '2026-12-05'), workspaceId: 'another-hotel' };
  assert.equal(detectP2pBookingConflicts([a, b]).length, 0);
});

test('ignores malformed legacy booking intervals without blocking valid records', () => {
  const malformed = stay('A', '2026-02-30', '2026-03-04');
  const valid = stay('B', '2026-03-01', '2026-03-04');
  assert.equal(detectP2pBookingConflicts([malformed, valid]).length, 0);
});


test('marks an overlap superseded only when a newer booking frontier replaces a source event', () => {
  const originalA = stay('A', '2026-12-01', '2026-12-05');
  const originalB = stay('B', '2026-12-03', '2026-12-04');
  const [conflict] = detectP2pBookingConflicts([originalA, originalB]);
  assert.ok(conflict);
  assert.equal(isBookingConflictSuperseded(conflict, [originalA, originalB]), false);

  const newerA: P2pEvent = {
    ...originalA,
    eventId: 'node-A:2',
    sequence: 2,
    clock: { 'node-A': 2, 'node-B': 1 },
    payload: { ...(originalA.payload as object), endDate: '2026-12-02' },
    createdAt: '2026-11-26T10:01:00.000Z',
  };
  assert.equal(detectP2pBookingConflicts([newerA, originalB]).length, 0);
  assert.equal(isBookingConflictSuperseded(conflict, [originalA, newerA, originalB]), true);
});

test('keeps a conflict pending when its marked cancellation arrives before the decision event', () => {
  const originalA = stay('A', '2026-12-01', '2026-12-05');
  const originalB = stay('B', '2026-12-03', '2026-12-04');
  const [conflict] = detectP2pBookingConflicts([originalA, originalB]);
  assert.ok(conflict);

  const cancellation: P2pEvent = {
    ...originalB,
    eventId: 'node-B:2',
    sequence: 2,
    clock: { 'node-A': 1, 'node-B': 2 },
    payload: {
      ...(originalB.payload as object),
      status: 'cancelled',
      p2pConflictResolutionId: conflict.id,
    },
    createdAt: '2026-11-26T10:02:00.000Z',
  };
  assert.equal(isBookingConflictSuperseded(conflict, [originalA, cancellation]), false);

  const unrelatedCancellation: P2pEvent = {
    ...cancellation,
    payload: { ...(cancellation.payload as object), p2pConflictResolutionId: 'another-conflict' },
  };
  assert.equal(isBookingConflictSuperseded(conflict, [originalA, unrelatedCancellation]), true);
});

test('reconstructs a missing conflict from immutable source events named by a decision', () => {
  const originalA = stay('A', '2026-12-01', '2026-12-05');
  const originalB = stay('B', '2026-12-03', '2026-12-04');
  const [conflict] = detectP2pBookingConflicts([originalA, originalB]);
  assert.ok(conflict);

  const decision: P2pEvent = {
    ...bookingEvent('node-C', conflict.id, {}, 2),
    entity: 'booking_conflict',
    payload: {
      id: conflict.id,
      conflictId: conflict.id,
      sourceEventIds: [conflict.firstEventId, conflict.secondEventId],
    },
    clock: { 'node-A': 1, 'node-B': 1, 'node-C': 2 },
  };
  const reconstructed = reconstructP2pBookingConflictFromDecision(
    [originalA, originalB],
    decision,
  );
  assert.ok(reconstructed);
  assert.equal(reconstructed.detectedAt, decision.createdAt);
  assert.deepEqual(
    { ...reconstructed, detectedAt: conflict.detectedAt },
    conflict,
  );
  assert.equal(reconstructP2pBookingConflictFromDecision([originalA], decision), null);
});

test('does not supersede a conflict when one booking frontier is unavailable', () => {
  const a = stay('A', '2026-12-01', '2026-12-05');
  const b = stay('B', '2026-12-03', '2026-12-04');
  const [conflict] = detectP2pBookingConflicts([a, b]);
  assert.ok(conflict);
  assert.equal(isBookingConflictSuperseded(conflict, [a]), false);
});


test('partitions large conflict scans by workspace and resource', () => {
  const events = Array.from({ length: 1200 }, (_, index) =>
    bookingEvent(`node-resource-${index}`, `booking-resource-${index}`, {
      resourceId: `room-${index}`,
      startDate: '2030-01-01',
      endDate: '2030-01-03',
    }),
  );

  assert.equal(detectP2pBookingConflicts(events).length, 0);
});

test('prunes expired intervals during a large same-room scan', () => {
  const firstDay = Date.UTC(2030, 0, 1);
  const events = Array.from({ length: 1200 }, (_, index) => {
    const startDate = new Date(firstDay + index * 86_400_000).toISOString().slice(0, 10);
    const endDate = new Date(firstDay + (index + 1) * 86_400_000).toISOString().slice(0, 10);
    return bookingEvent(`node-sequential-${index}`, `booking-sequential-${index}`, {
      startDate,
      endDate,
    });
  });

  assert.equal(detectP2pBookingConflicts(events).length, 0);
});
