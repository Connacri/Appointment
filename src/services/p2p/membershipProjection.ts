import type { MembershipEvaluationWire } from './membershipWasmCodec';

export type MembershipEvaluationStatus = 'accepted' | 'pending' | 'rejected' | 'disputed';
export type MembershipConflictKind = 'disputed_event' | 'actor_chain_fork' | 'administrator_fork';

export interface MembershipEventStatusProjection {
  eventId: string;
  status: MembershipEvaluationStatus;
}

export interface MembershipRegistryProjection {
  deviceId: string;
  publicKey: Uint8Array;
  role: 0 | 1 | 2;
  capabilities: bigint;
  status: 'active' | 'revoked';
  admissionEventId: string;
  revocationEventId?: string;
}

export interface MembershipConflictProjection {
  conflictId: string;
  kind: MembershipConflictKind;
  status: 'unresolved';
  eventIds: string[];
  deviceId?: string;
  sequence?: bigint;
  targetDeviceId?: string;
  commonAncestorFrontier?: Array<{ deviceId: string; sequence: bigint }>;
}

export interface MembershipProjection {
  eventStatuses: MembershipEventStatusProjection[];
  registry: MembershipRegistryProjection[];
  conflicts: MembershipConflictProjection[];
  frontier: Array<{ deviceId: string; sequence: bigint }>;
  frontierDigest: Uint8Array;
  recoveryPublicKey?: Uint8Array;
}

function toHex(bytes: Uint8Array): string {
  let value = '';
  for (const byte of bytes) value += byte.toString(16).padStart(2, '0');
  return value;
}

/**
 * Deterministically converts Rust evaluator output into persistence projections.
 * This function contains no authorization rules: every accepted/rejected/pending
 * decision is copied from the Rust result. Unknown event IDs default to pending.
 */
export function buildMembershipProjection(
  evaluation: MembershipEvaluationWire,
  allEventIds: readonly Uint8Array[],
): MembershipProjection {
  const statusById = new Map<string, MembershipEvaluationStatus>();
  for (const id of evaluation.acceptedEventIds) statusById.set(toHex(id), 'accepted');
  for (const item of evaluation.pendingEvents) statusById.set(toHex(item.eventId), 'pending');
  for (const item of evaluation.rejectedEvents) statusById.set(toHex(item.eventId), 'rejected');
  for (const item of evaluation.disputedEvents) statusById.set(toHex(item.eventId), 'disputed');

  const eventStatuses = allEventIds
    .map((id) => {
      const eventId = toHex(id);
      return { eventId, status: statusById.get(eventId) ?? 'pending' as const };
    })
    .sort((a, b) => a.eventId.localeCompare(b.eventId));

  const registry = evaluation.registry.map((record) => ({
    deviceId: toHex(record.deviceId),
    publicKey: record.publicKey.slice(),
    role: record.role,
    capabilities: record.capabilities,
    status: record.status === 0 ? 'active' as const : 'revoked' as const,
    admissionEventId: toHex(record.admissionEventId),
    ...(record.revocationEventId
      ? { revocationEventId: toHex(record.revocationEventId) }
      : {}),
  })).sort((a, b) => a.deviceId.localeCompare(b.deviceId));

  const conflicts: MembershipConflictProjection[] = [];
  for (const item of evaluation.disputedEvents) {
    const eventId = toHex(item.eventId);
    conflicts.push({
      conflictId: `disputed:${eventId}`,
      kind: 'disputed_event',
      status: 'unresolved',
      eventIds: [eventId, ...item.conflictingEventIds.map(toHex)].sort(),
      targetDeviceId: toHex(item.targetDeviceId),
    });
  }
  for (const item of evaluation.actorChainForks) {
    const deviceId = toHex(item.deviceId);
    conflicts.push({
      conflictId: `actor:${deviceId}:${item.sequence.toString()}`,
      kind: 'actor_chain_fork',
      status: 'unresolved',
      eventIds: item.conflictingEventIds.map(toHex).sort(),
      deviceId,
      sequence: item.sequence,
    });
  }
  for (const item of evaluation.administratorForks) {
    const eventIds = item.conflictingEventIds.map(toHex).sort();
    conflicts.push({
      conflictId: `administrator:${eventIds.join(':')}`,
      kind: 'administrator_fork',
      status: 'unresolved',
      eventIds,
      commonAncestorFrontier: item.commonAncestorFrontier
        .map((entry) => ({ deviceId: toHex(entry.deviceId), sequence: entry.sequence }))
        .sort((a, b) => a.deviceId.localeCompare(b.deviceId)),
    });
  }
  conflicts.sort((a, b) => a.conflictId.localeCompare(b.conflictId));

  return {
    eventStatuses,
    registry,
    conflicts,
    frontier: evaluation.causalFrontier
      .map((entry) => ({ deviceId: toHex(entry.deviceId), sequence: entry.sequence }))
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId)),
    frontierDigest: evaluation.frontierDigest.slice(),
    ...(evaluation.recoveryPublicKey
      ? { recoveryPublicKey: evaluation.recoveryPublicKey.slice() }
      : {}),
  };
}
