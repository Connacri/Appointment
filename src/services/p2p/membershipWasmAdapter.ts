import {
  decodeMembershipEvaluationResponse,
  decodeMembershipEventMetadataResponse,
  encodeMembershipEvaluationRequest,
} from './membershipWasmCodec';
import type {
  MembershipEvaluationRequestWire,
  MembershipEvaluationWire,
  MembershipEventMetadataWire,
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
