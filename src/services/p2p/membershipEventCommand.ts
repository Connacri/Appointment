import { buildSignedMembershipEvent } from './membershipEventBuilder';
import type {
  MembershipEventBuildPlan,
  MembershipEventBuilderRuntime,
} from './membershipEventBuilder';
import type {
  MembershipApplyReport,
  MembershipIndexedDbRepository,
} from './membershipIndexedDbRepository';

export interface MembershipLocalEventCommand {
  repository: Pick<MembershipIndexedDbRepository, 'appendLocalEvent'>;
  workspaceId: string;
  establishmentId: string;
  localDeviceId: Uint8Array;
  plan: MembershipEventBuildPlan;
  builderRuntime?: MembershipEventBuilderRuntime;
}

export interface MembershipLocalEventCommandResult {
  status: 'accepted' | 'already_accepted';
  eventId: Uint8Array;
  canonicalEnvelope: Uint8Array;
  report: MembershipApplyReport;
}

/** Evidence is committed by the repository before this conflict is surfaced. */
export class MembershipLocalEventConflictError extends Error {
  constructor(public readonly report: MembershipApplyReport) {
    super('Local membership event collided with an existing event ID; equivocation evidence was retained.');
    this.name = 'MembershipLocalEventConflictError';
  }
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Application command joining Rust event construction to the durable IndexedDB
 * membership ledger. It checks the local scope before signing, then delegates
 * authorization and atomic persistence to appendLocalEvent.
 */
export async function buildAndAppendLocalMembershipEvent(
  command: MembershipLocalEventCommand,
): Promise<MembershipLocalEventCommandResult> {
  const { workspaceId, establishmentId, localDeviceId, plan, repository } = command;
  const encoder = new TextEncoder();
  if (
    !equalBytes(encoder.encode(workspaceId), plan.draft.workspaceId)
    || !equalBytes(encoder.encode(establishmentId), plan.draft.establishmentId)
    || !equalBytes(localDeviceId, plan.draft.actorDeviceId)
  ) {
    throw new Error('Membership event draft scope/actor does not match the local repository command.');
  }

  const built = await buildSignedMembershipEvent(plan, command.builderRuntime);
  const report = await repository.appendLocalEvent(
    workspaceId,
    establishmentId,
    localDeviceId,
    built.canonicalEnvelope,
    plan.draft.kind === 2 ? plan.draft.targetDeviceId : undefined,
  );

  if (report.disputedEvents > 0) {
    throw new MembershipLocalEventConflictError(report);
  }
  if (report.pendingEvents > 0 || report.rejectedEvents > 0 || report.appendedEvents > 1) {
    throw new Error('Membership repository returned a non-accepted result for a locally built event.');
  }

  return {
    status: report.appendedEvents === 1 ? 'accepted' : 'already_accepted',
    eventId: built.eventId,
    canonicalEnvelope: built.canonicalEnvelope,
    report,
  };
}

export interface MembershipLocalGenesisCommand {
  repository: Pick<MembershipIndexedDbRepository, 'provisionTrustedGenesis'>;
  workspaceId: string;
  establishmentId: string;
  ownerDeviceId: Uint8Array;
  ownerPublicKey: Uint8Array;
  plan: MembershipEventBuildPlan;
  builderRuntime?: MembershipEventBuilderRuntime;
}

/**
 * Build and atomically provision the first trusted Genesis event.
 * This is deliberately separate from ordinary local membership appends.
 */
export async function buildAndProvisionLocalMembershipGenesis(
  command: MembershipLocalGenesisCommand,
): Promise<MembershipLocalEventCommandResult> {
  const { workspaceId, establishmentId, ownerDeviceId, ownerPublicKey, plan, repository } = command;
  const draft = plan.draft;
  const genesisAdministrator = draft.administratorKeys.length === 1
    ? draft.administratorKeys[0] : undefined;
  const encoder = new TextEncoder();
  if (draft.kind !== 1
    || draft.actorSequence !== 1n
    || draft.previousActorEventId !== undefined
    || draft.causalFrontier.length !== 0
    || !equalBytes(encoder.encode(workspaceId), draft.workspaceId)
    || !equalBytes(encoder.encode(establishmentId), draft.establishmentId)
    || !equalBytes(ownerDeviceId, draft.actorDeviceId)
    || !equalBytes(ownerDeviceId, draft.targetDeviceId)
    || !draft.targetPublicKey
    || !equalBytes(ownerPublicKey, draft.targetPublicKey)
    || !draft.recoveryPublicKey
    || draft.role !== 2
    || !genesisAdministrator
    || !equalBytes(genesisAdministrator.deviceId, ownerDeviceId)
    || !equalBytes(genesisAdministrator.publicKey, ownerPublicKey)) {
    throw new Error('Local Genesis draft must define one owner administrator in an empty establishment scope.');
  }

  const built = await buildSignedMembershipEvent(plan, command.builderRuntime);
  const report = await repository.provisionTrustedGenesis(
    workspaceId,
    establishmentId,
    ownerDeviceId,
    ownerPublicKey,
    built.canonicalEnvelope,
  );
  if (report.appendedEvents !== 1 || report.acceptedEvents !== 1
    || report.pendingEvents !== 0 || report.disputedEvents !== 0 || report.rejectedEvents !== 0) {
    throw new Error('Trusted Genesis repository did not commit exactly one accepted owner event.');
  }
  return {
    status: 'accepted',
    eventId: built.eventId,
    canonicalEnvelope: built.canonicalEnvelope,
    report,
  };
}
