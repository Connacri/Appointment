import { decodeMembershipEvaluationResponse, encodeMembershipEvaluationRequest } from './membershipWasmCodec';
import type {
  MembershipEvaluationRequestWire,
  MembershipEvaluationWire,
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
