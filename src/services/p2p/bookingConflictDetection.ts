import type { P2pEvent } from './protocol';
import { maximalP2pEvents } from './protocol';

export interface BookingConflictSnapshot {
  id: string;
  workspaceId: string;
  resourceId: string;
  firstBookingId: string;
  secondBookingId: string;
  firstEventId: string;
  secondEventId: string;
  startAt: string;
  endAt: string;
  detectedAt: string;
  status: 'pending' | 'resolved' | 'rejected' | 'superseded';
  supersededAt?: string;
  supersededByEventIds?: string[];
  reason: 'overlapping_reservations';
  resolution?: {
    decision: 'keep_booking' | 'reject_both';
    chosenBookingId: string | null;
    actorNodeId: string;
    reason: string;
    resolvedAt: string;
    eventId: string;
  };
}

interface BookingPayload {
  id: string;
  resourceId: string;
  sector: string;
  startDate: string;
  endDate: string;
  checkInTime?: string;
  checkOutTime?: string;
  status: string;
}

function asBooking(event: P2pEvent): BookingPayload | null {
  if (event.entity !== 'booking' || event.operation !== 'upsert' || !event.payload) return null;
  const value = event.payload as Record<string, unknown>;
  if (
    typeof value.id !== 'string' || value.id !== event.entityId
    || typeof value.resourceId !== 'string' || !value.resourceId
    || typeof value.sector !== 'string'
    || typeof value.startDate !== 'string' || typeof value.endDate !== 'string'
    || typeof value.status !== 'string'
  ) return null;
  return value as unknown as BookingPayload;
}

/** Convert a local hotel wall-clock date/time to a timezone-independent minute key. */
function wallClockMinute(date: string, time: string): number | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const timeMatch = /^(?:([01]\d|2[0-3])):([0-5]\d)$/.exec(time);
  if (!dateMatch || !timeMatch) return null;
  const [, y, m, d] = dateMatch;
  const year = Number(y), month = Number(m), day = Number(d);
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  parsed.setUTCHours(0, 0, 0, 0);
  const stamp = parsed.getTime();
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return null;
  return Math.floor(stamp / 60_000) + Number(timeMatch[1]) * 60 + Number(timeMatch[2]);
}

function interval(booking: BookingPayload): { start: number; end: number } | null {
  if (booking.status === 'cancelled') return null;
  const start = wallClockMinute(booking.startDate, booking.checkInTime || '14:00');
  const end = wallClockMinute(booking.endDate, booking.checkOutTime || '12:00');
  if (start === null || end === null || end <= start) return null;
  return { start, end };
}

function stableConflictId(workspaceId: string, a: string, b: string): string {
  const pair = [a, b].sort();
  return `booking-overlap:${encodeURIComponent(workspaceId)}:${encodeURIComponent(pair[0])}:${encodeURIComponent(pair[1])}`;
}

/**
 * Detects overlapping reservations across different business IDs.
 * It evaluates the causal frontier of each booking, then compares active stays
 * on the same resource. Hotel turnover is symmetric and equals ten minutes,
 * matching the existing local booking guard without depending on device timezone.
 */
export function detectP2pBookingConflicts(
  events: readonly P2pEvent[],
  detectedAt = new Date().toISOString(),
): BookingConflictSnapshot[] {
  const byBooking = new Map<string, P2pEvent[]>();
  for (const event of events) {
    if (event.entity !== 'booking') continue;
    const key = `${event.workspaceId}\\u0000${event.entityId}`;
    const bucket = byBooking.get(key) ?? [];
    bucket.push(event);
    byBooking.set(key, bucket);
  }

  const bookings: Array<{ event: P2pEvent; booking: BookingPayload; range: { start: number; end: number } }> = [];
  for (const versions of byBooking.values()) {
    for (const event of maximalP2pEvents(versions)) {
      const booking = asBooking(event);
      if (!booking) continue;
      const range = interval(booking);
      if (range) bookings.push({ event, booking, range });
    }
  }

  const conflicts: BookingConflictSnapshot[] = [];
  for (let i = 0; i < bookings.length; i += 1) {
    const a = bookings[i];
    for (let j = i + 1; j < bookings.length; j += 1) {
      const b = bookings[j];
      if (a.event.workspaceId !== b.event.workspaceId
        || a.booking.id === b.booking.id
        || a.booking.resourceId !== b.booking.resourceId) continue;
      const turnover = a.booking.sector === 'hotel' || b.booking.sector === 'hotel' ? 10 : 0;
      if (a.range.start < b.range.end + turnover && a.range.end + turnover > b.range.start) {
        const first = a.booking.id <= b.booking.id ? a : b;
        const second = first === a ? b : a;
        conflicts.push({
          id: stableConflictId(a.event.workspaceId, a.event.eventId, b.event.eventId),
          workspaceId: a.event.workspaceId,
          resourceId: a.booking.resourceId,
          firstBookingId: first.booking.id,
          secondBookingId: second.booking.id,
          firstEventId: first.event.eventId,
          secondEventId: second.event.eventId,
          startAt: new Date(Math.max(a.range.start, b.range.start) * 60_000).toISOString(),
          endAt: new Date(Math.min(a.range.end, b.range.end) * 60_000).toISOString(),
          detectedAt,
          status: 'pending',
          reason: 'overlapping_reservations',
        });
      }
    }
  }
  return conflicts.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}


/**
 * Rebuild a missing conflict snapshot from the immutable source events named by
 * a resolution event. This is needed when a peer receives source bookings,
 * cancellation events and the decision in pages that do not preserve arrival
 * order; the final booking frontier alone may no longer show the original overlap.
 */
export function reconstructP2pBookingConflictFromDecision(
  sourceEvents: readonly P2pEvent[],
  decisionEvent: P2pEvent,
): BookingConflictSnapshot | null {
  if (
    decisionEvent.entity !== 'booking_conflict'
    || decisionEvent.operation !== 'upsert'
    || !decisionEvent.payload
  ) return null;
  const payload = decisionEvent.payload as Record<string, unknown>;
  const sourceIds = Array.isArray(payload.sourceEventIds)
    ? payload.sourceEventIds.filter((value): value is string => typeof value === 'string')
    : [];
  if (sourceIds.length !== 2 || new Set(sourceIds).size !== 2) return null;
  const sources = sourceIds.map((sourceId) =>
    sourceEvents.find((event) => event.eventId === sourceId));
  if (sources.some((event) => !event)) return null;
  const exactSources = sources as P2pEvent[];
  if (exactSources.some((event) =>
    event.workspaceId !== decisionEvent.workspaceId
    || event.entity !== 'booking'
    || event.operation !== 'upsert'
  )) return null;
  return detectP2pBookingConflicts(exactSources, decisionEvent.createdAt)
    .find((conflict) => conflict.id === decisionEvent.entityId) ?? null;
}

/**
 * A pending overlap is superseded only when a causally newer booking frontier
 * replaces at least one of its immutable source events. The caller must pass
 * current per-booking frontiers, not the complete historical event log.
 */
export function isBookingConflictSuperseded(
  conflict: BookingConflictSnapshot,
  currentBookingFrontiers: readonly P2pEvent[],
): boolean {
  // A cancellation tagged with this conflict is part of an in-flight immutable
  // resolution. It may arrive on a transport page before the decision event.
  // Keep the conflict pending until that decision is causally complete.
  const hasResolutionCancellation = currentBookingFrontiers.some((event) => {
    if (
      event.workspaceId !== conflict.workspaceId
      || event.entity !== 'booking'
      || event.operation !== 'upsert'
      || (event.entityId !== conflict.firstBookingId && event.entityId !== conflict.secondBookingId)
    ) return false;
    const payload = event.payload as Record<string, unknown> | undefined;
    return payload?.status === 'cancelled'
      && payload.p2pConflictResolutionId === conflict.id;
  });
  if (hasResolutionCancellation) return false;

  const firstFrontier = maximalP2pEvents(currentBookingFrontiers.filter((event) =>
    event.workspaceId === conflict.workspaceId
    && event.entity === 'booking'
    && event.entityId === conflict.firstBookingId
  ));
  const secondFrontier = maximalP2pEvents(currentBookingFrontiers.filter((event) =>
    event.workspaceId === conflict.workspaceId
    && event.entity === 'booking'
    && event.entityId === conflict.secondBookingId
  ));
  const firstReplaced = firstFrontier.length > 0
    && !firstFrontier.some((event) => event.eventId === conflict.firstEventId);
  const secondReplaced = secondFrontier.length > 0
    && !secondFrontier.some((event) => event.eventId === conflict.secondEventId);
  return firstReplaced || secondReplaced;
}
