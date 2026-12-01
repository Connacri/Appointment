import { validateP2pEvent, type P2pEvent } from './protocol';

export const MAX_P2P_ANTI_ENTROPY_RANGE = 500;
export const MAX_P2P_ANTI_ENTROPY_RANGES_PER_PASS = 16;
export const MAX_P2P_ANTI_ENTROPY_SCAN = 100_000;

export interface P2pSequenceRange {
  nodeId: string;
  fromSequence: number;
  toSequence: number;
}

export interface P2pAntiEntropyPlan {
  localContiguousSequence: number;
  remoteContiguousSequence: number;
  missingRanges: readonly P2pSequenceRange[];
  truncated: boolean;
}

/**
 * Plan bounded repair for one authenticated origin.
 *
 * Inputs are contiguous *stored-event* prefixes, not vector-clock maxima.
 * A vector clock can include causal knowledge learned from an event whose
 * predecessor has not arrived, so it is not a safe availability watermark.
 */
export function planP2pMissingRanges(
  nodeId: string,
  localContiguousSequence: number,
  remoteContiguousSequence: number,
): P2pAntiEntropyPlan {
  if (!nodeId.trim() || nodeId.length > 128
    || !Number.isSafeInteger(localContiguousSequence) || localContiguousSequence < 0
    || !Number.isSafeInteger(remoteContiguousSequence) || remoteContiguousSequence < 0) {
    throw new Error('Invalid P2P anti-entropy node or contiguous sequence frontier.');
  }

  const missingRanges: P2pSequenceRange[] = [];
  let next = localContiguousSequence + 1;
  const maximum = Math.max(localContiguousSequence, remoteContiguousSequence);
  while (next <= remoteContiguousSequence
    && missingRanges.length < MAX_P2P_ANTI_ENTROPY_RANGES_PER_PASS) {
    const toSequence = Math.min(
      remoteContiguousSequence,
      next + MAX_P2P_ANTI_ENTROPY_RANGE - 1,
    );
    missingRanges.push({ nodeId, fromSequence: next, toSequence });
    next = toSequence + 1;
  }

  return {
    localContiguousSequence,
    remoteContiguousSequence,
    missingRanges,
    truncated: next <= maximum,
  };
}

/** Validate that a repair response fills exactly the requested contiguous range. */
export function validateP2pRepairRange(
  range: P2pSequenceRange,
  workspaceId: string,
  events: readonly P2pEvent[],
): void {
  if (!workspaceId.trim() || !range.nodeId.trim()
    || !Number.isSafeInteger(range.fromSequence) || range.fromSequence < 1
    || !Number.isSafeInteger(range.toSequence) || range.toSequence < range.fromSequence
    || range.toSequence - range.fromSequence + 1 > MAX_P2P_ANTI_ENTROPY_RANGE
    || events.length !== range.toSequence - range.fromSequence + 1) {
    throw new Error('P2P anti-entropy response does not match its bounded requested range.');
  }

  let totalBytes = 0;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    validateP2pEvent(event);
    if (event.workspaceId !== workspaceId || event.nodeId !== range.nodeId
      || event.sequence !== range.fromSequence + index) {
      throw new Error('P2P anti-entropy response contains a scope mismatch, duplicate or sequence gap.');
    }
    totalBytes += new TextEncoder().encode(JSON.stringify(event)).byteLength;
    if (totalBytes > 4 * 1024 * 1024) {
      throw new Error('P2P anti-entropy response exceeds the 4 MiB batch limit.');
    }
  }
}
