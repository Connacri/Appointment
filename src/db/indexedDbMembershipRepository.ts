/**
 * Compatibility entry point for callers that historically imported the
 * membership repository from the database adapter directory.
 *
 * The implementation lives in services/p2p so it can share the Rust/WASM
 * membership boundary without duplicating persistence or authorization logic.
 */
export {
  MembershipIndexedDbRepository,
  MembershipIndexedDbRepository as IndexedDbMembershipRepository,
  membershipIndexedDbRepository,
} from '../services/p2p/membershipIndexedDbRepository';

export type {
  MembershipAnchorSource,
  MembershipAnchorRecord,
  MembershipEventStatus,
  MembershipEventRecord,
  MembershipRegistryRecord,
  MembershipConflictKind,
  MembershipConflictRecord,
  MembershipEvaluationStateRecord,
  MembershipEventEquivocationRecord,
  MembershipApplyReport,
  MembershipInboundBatch,
  MembershipStoredSnapshot,
} from '../services/p2p/membershipIndexedDbRepository';
