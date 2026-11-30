/**
 * Lazy browser loader for the Rust membership evaluator.
 *
 * The generated wasm-bindgen files live under public/wasm and are intentionally
 * not imported into the main application bundle. Call this only when a P2P
 * membership operation actually needs evaluation.
 */
export const MEMBERSHIP_WASM_ABI_VERSION = 1;

export interface MembershipWasmExports {
  membership_abi_version(): number;
  evaluate_membership(input: Uint8Array): Uint8Array;
  inspect_membership_event(input: Uint8Array): Uint8Array;
  prepare_membership_event(input: Uint8Array): Uint8Array;
  finalize_membership_event(input: Uint8Array): Uint8Array;
}

interface GeneratedMembershipWasmModule extends MembershipWasmExports {
  default(): Promise<unknown>;
}

/**
 * Creates a single-flight lazy initializer.
 *
 * Concurrent callers share the same initialization promise. A rejected attempt
 * is evicted so a transient asset/runtime failure can be retried. Keeping this
 * lifecycle policy separate from browser globals makes it deterministic to test.
 */
export function createLazyMembershipWasmLoader(
  initialize: () => Promise<MembershipWasmExports>,
): () => Promise<MembershipWasmExports> {
  let membershipWasmPromise: Promise<MembershipWasmExports> | undefined;

  return function load(): Promise<MembershipWasmExports> {
    if (!membershipWasmPromise) {
      membershipWasmPromise = Promise.resolve()
        .then(initialize)
        .catch((error: unknown) => {
          membershipWasmPromise = undefined;
          throw error;
        });
    }

    return membershipWasmPromise;
  };
}

async function initializeMembershipWasm(): Promise<MembershipWasmExports> {
  const moduleUrl = new URL(
    `${import.meta.env.BASE_URL}wasm/membership/membership_wasm.js`,
    document.baseURI,
  ).href;

  // The module is generated during the production build and copied from public/.
  // A variable URL prevents Vite from eagerly bundling it into the application.
  const generated = (await import(/* @vite-ignore */ moduleUrl)) as GeneratedMembershipWasmModule;
  await generated.default();

  const actualVersion = generated.membership_abi_version();
  if (actualVersion !== MEMBERSHIP_WASM_ABI_VERSION) {
    throw new Error(
      `Unsupported membership WASM ABI: expected ${MEMBERSHIP_WASM_ABI_VERSION}, received ${actualVersion}`,
    );
  }

  return generated;
}

/**
 * Loads and initializes the evaluator once. A failed load clears the cached
 * promise so a later call can retry after a transient asset/network failure.
 */
export const loadMembershipWasm = createLazyMembershipWasmLoader(initializeMembershipWasm);
