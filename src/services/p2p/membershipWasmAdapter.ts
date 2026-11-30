import {
  decodeFinalizedMembershipEventResponse,
  decodeMembershipEvaluationResponse,
  decodeMembershipEventMetadataResponse,
  decodePreparedMembershipEventResponse,
  encodeMembershipEvaluationRequest,
  encodeMembershipEventBuildRequest,
} from './membershipWasmCodec';
import type {
  MembershipEvaluationRequestWire,
  MembershipEvaluationWire,
  MembershipEventMetadataWire,
  MembershipEventDraftBuildWire,
  MembershipEventBuildSignatureWire,
  MembershipPreparedEventWire,
} from './membershipWasmCodec';
import { loadMembershipWasm } from './membershipWasm';

/**
 * Runs the shared Rust historical membership evaluator.
 *
 * This adapter only serializes the versioned wire contract and validates the
 * returned structure. It contains no membership authorization or merge policy.
 */
export async function evaluateMembershipHistoryWithWasm(
  request: MembershipEvaluationRequestWire,
): Promise<MembershipEvaluationWire> {
  const encodedRequest = encodeMembershipEvaluationRequest(request);
  const wasm = await loadMembershipWasm();
  const encodedResponse = wasm.evaluate_membership(encodedRequest);
  return decodeMembershipEvaluationResponse(encodedResponse);
}

/**
 * Extracts immutable event identity and actor-chain metadata using the Rust
 * canonical decoder. This does not authorize the event or its signer.
 */
export async function inspectCanonicalMembershipEventWithWasm(
  canonicalEnvelope: Uint8Array,
): Promise<MembershipEventMetadataWire> {
  if (canonicalEnvelope.length === 0 || canonicalEnvelope.length > 32 * 1024) {
    throw new Error('Canonical membership event must contain 1–32768 bytes');
  }
  const wasm = await loadMembershipWasm();
  return decodeMembershipEventMetadataResponse(
    wasm.inspect_membership_event(canonicalEnvelope),
  );
}

/**
 * Prepare canonical event signing bytes using Rust. The administrator-set
 * digest and required signature count are derived in the Rust core, never TS.
 */
export async function prepareMembershipEventWithWasm(
  draft: MembershipEventDraftBuildWire,
): Promise<MembershipPreparedEventWire> {
  const request = encodeMembershipEventBuildRequest(draft, 'prepare');
  const wasm = await loadMembershipWasm();
  return decodePreparedMembershipEventResponse(wasm.prepare_membership_event(request));
}

/**
 * Attach signatures in Rust, verify them against the supplied active admin set,
 * and return the canonical immutable event envelope.
 */
export async function finalizeMembershipEventWithWasm(
  draft: MembershipEventDraftBuildWire,
  signatures: readonly MembershipEventBuildSignatureWire[],
  recoveryProofSignature?: Uint8Array,
): Promise<Uint8Array> {
  const request = encodeMembershipEventBuildRequest(
    draft,
    'finalize',
    signatures,
    recoveryProofSignature,
  );
  const wasm = await loadMembershipWasm();
  return decodeFinalizedMembershipEventResponse(wasm.finalize_membership_event(request));
}
