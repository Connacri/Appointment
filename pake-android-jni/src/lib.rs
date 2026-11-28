#![allow(non_snake_case)]

use appointment_pake_core::{
    PakeContext, PakeCoreError, PakeInvite, PakeJoinerSession, PakeVerifierSession, SessionKey,
};
use getrandom::fill;
use jni::{
    errors::{Error as JniError, ThrowRuntimeExAndDefault},
    jni_mangle,
    objects::{JByteArray, JClass},
    Env, EnvUnowned,
};
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard, OnceLock},
    time::Duration,
};
use zeroize::Zeroizing;

type NativeResult<T> = Result<T, BridgeError>;

#[derive(Debug)]
enum BridgeError {
    Core(PakeCoreError),
    InvalidHandle,
    WrongHandleType,
    RegistryPoisoned,
    Entropy,
    HandleCollision,
}

impl From<PakeCoreError> for BridgeError {
    fn from(value: PakeCoreError) -> Self {
        Self::Core(value)
    }
}

enum NativeHandle {
    Invite(PakeInvite),
    Joiner(PakeJoinerSession),
    Verifier {
        session: PakeVerifierSession,
        invite_handle: i64,
    },
    SessionKey(SessionKey),
}

static HANDLES: OnceLock<Mutex<HashMap<i64, NativeHandle>>> = OnceLock::new();

fn handles() -> &'static Mutex<HashMap<i64, NativeHandle>> {
    HANDLES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_handles() -> NativeResult<MutexGuard<'static, HashMap<i64, NativeHandle>>> {
    handles().lock().map_err(|_| BridgeError::RegistryPoisoned)
}

fn insert_handle_locked(
    registry: &mut HashMap<i64, NativeHandle>,
    value: NativeHandle,
) -> NativeResult<i64> {
    for _ in 0..8 {
        let mut bytes = [0u8; 8];
        fill(&mut bytes).map_err(|_| BridgeError::Entropy)?;
        let handle = i64::from_be_bytes(bytes);
        if handle != 0 && !registry.contains_key(&handle) {
            registry.insert(handle, value);
            return Ok(handle);
        }
    }
    Err(BridgeError::HandleCollision)
}

fn insert_handle(value: NativeHandle) -> NativeResult<i64> {
    let mut registry = lock_handles()?;
    insert_handle_locked(&mut registry, value)
}

fn append_handle(output: &mut Vec<u8>, handle: i64) {
    output.extend_from_slice(&handle.to_be_bytes());
}

fn bridge_error(env: &mut Env<'_>, error: BridgeError) -> JniError {
    let class = match &error {
        BridgeError::Core(
            PakeCoreError::InvalidPin
            | PakeCoreError::InvalidContext
            | PakeCoreError::InvalidMessage,
        )
        | BridgeError::InvalidHandle
        | BridgeError::WrongHandleType => "java/lang/IllegalArgumentException",
        _ => "java/lang/IllegalStateException",
    };
    match env.throw((class, format!("{error:?}"))) {
        Err(error) => error,
        Ok(()) => JniError::JavaException,
    }
}

fn map_core_error(env: &mut Env<'_>, error: PakeCoreError) -> JniError {
    bridge_error(env, BridgeError::Core(error))
}

fn map_bridge_error(env: &mut Env<'_>, error: BridgeError) -> JniError {
    bridge_error(env, error)
}

#[jni_mangle("com.planning.oran.PakeCoreNative")]
pub fn nativeCreateInvite<'caller>(
    mut unowned_env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    pin_array: JByteArray<'caller>,
    id_prover_array: JByteArray<'caller>,
    id_verifier_array: JByteArray<'caller>,
    binding_context_array: JByteArray<'caller>,
) -> JByteArray<'caller> {
    let outcome = unowned_env.with_env(|env| {
        let pin = Zeroizing::new(env.convert_byte_array(&pin_array)?);
        let id_prover = env.convert_byte_array(&id_prover_array)?;
        let id_verifier = env.convert_byte_array(&id_verifier_array)?;
        let binding_context = env.convert_byte_array(&binding_context_array)?;

        let context = PakeContext::generate(&id_prover, &id_verifier, &binding_context)
            .map_err(|error| map_core_error(env, error))?;
        let context_wire = context
            .encode()
            .map_err(|error| map_core_error(env, error))?;
        let invite =
            PakeInvite::create(&pin, context).map_err(|error| map_core_error(env, error))?;
        let handle =
            insert_handle(NativeHandle::Invite(invite)).map_err(|error| map_bridge_error(env, error))?;

        let mut output = Vec::with_capacity(8 + context_wire.len());
        append_handle(&mut output, handle);
        output.extend_from_slice(&context_wire);
        env.byte_array_from_slice(&output)
    });
    outcome.resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("com.planning.oran.PakeCoreNative")]
pub fn nativeStartJoin<'caller>(
    mut unowned_env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    pin_array: JByteArray<'caller>,
    context_wire_array: JByteArray<'caller>,
) -> JByteArray<'caller> {
    let outcome = unowned_env.with_env(|env| {
        let pin = Zeroizing::new(env.convert_byte_array(&pin_array)?);
        let context_wire = env.convert_byte_array(&context_wire_array)?;
        let context =
            PakeContext::decode(&context_wire).map_err(|error| map_core_error(env, error))?;
        let (share_p, joiner) =
            PakeJoinerSession::start(&pin, &context).map_err(|error| map_core_error(env, error))?;
        let handle = insert_handle(NativeHandle::Joiner(joiner))
            .map_err(|error| map_bridge_error(env, error))?;

        let mut output = Vec::with_capacity(8 + share_p.len());
        append_handle(&mut output, handle);
        output.extend_from_slice(&share_p);
        env.byte_array_from_slice(&output)
    });
    outcome.resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("com.planning.oran.PakeCoreNative")]
pub fn nativeStartVerifier<'caller>(
    mut unowned_env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    invite_handle: i64,
    share_p_array: JByteArray<'caller>,
) -> JByteArray<'caller> {
    let outcome = unowned_env.with_env(|env| {
        let share_p = env.convert_byte_array(&share_p_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;

        let (share_v, confirm_v, session) = {
            let invite = match registry.get(&invite_handle) {
                Some(NativeHandle::Invite(invite)) => invite,
                Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
                None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
            };
            invite
                .start(&share_p)
                .map_err(|error| map_core_error(env, error))?
        };

        let session_handle = insert_handle_locked(
            &mut registry,
            NativeHandle::Verifier {
                session,
                invite_handle,
            },
        )
        .map_err(|error| map_bridge_error(env, error))?;

        let mut output = Vec::with_capacity(8 + share_v.len() + confirm_v.len());
        append_handle(&mut output, session_handle);
        output.extend_from_slice(&share_v);
        output.extend_from_slice(&confirm_v);
        env.byte_array_from_slice(&output)
    });
    outcome.resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("com.planning.oran.PakeCoreNative")]
pub fn nativeFinishJoin<'caller>(
    mut unowned_env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    joiner_handle: i64,
    share_v_array: JByteArray<'caller>,
    confirm_v_array: JByteArray<'caller>,
) -> JByteArray<'caller> {
    let outcome = unowned_env.with_env(|env| {
        let share_v = env.convert_byte_array(&share_v_array)?;
        let confirm_v = env.convert_byte_array(&confirm_v_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;

        let joiner = match registry.remove(&joiner_handle) {
            Some(NativeHandle::Joiner(joiner)) => joiner,
            Some(other) => {
                registry.insert(joiner_handle, other);
                return Err(map_bridge_error(env, BridgeError::WrongHandleType));
            }
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };

        let (confirm_p, session_key) = joiner
            .finish(&share_v, &confirm_v)
            .map_err(|error| map_core_error(env, error))?;
        let key_handle = insert_handle_locked(
            &mut registry,
            NativeHandle::SessionKey(session_key),
        )
        .map_err(|error| map_bridge_error(env, error))?;

        let mut output = Vec::with_capacity(8 + confirm_p.len());
        append_handle(&mut output, key_handle);
        output.extend_from_slice(&confirm_p);
        env.byte_array_from_slice(&output)
    });
    outcome.resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("com.planning.oran.PakeCoreNative")]
pub fn nativeFinishVerifier<'caller>(
    mut unowned_env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    verifier_handle: i64,
    confirm_p_array: JByteArray<'caller>,
) -> i64 {
    let outcome = unowned_env.with_env(|env| {
        let confirm_p = env.convert_byte_array(&confirm_p_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;

        let (session, invite_handle) = match registry.remove(&verifier_handle) {
            Some(NativeHandle::Verifier {
                session,
                invite_handle,
            }) => (session, invite_handle),
            Some(other) => {
                registry.insert(verifier_handle, other);
                return Err(map_bridge_error(env, BridgeError::WrongHandleType));
            }
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };

        match session.finish(&confirm_p) {
            Ok(session_key) => {
                registry.remove(&invite_handle);
                insert_handle_locked(&mut registry, NativeHandle::SessionKey(session_key))
                    .map_err(|error| map_bridge_error(env, error))
            }
            Err(error) => {
                let remaining = match registry.get(&invite_handle) {
                    Some(NativeHandle::Invite(invite)) => invite.remaining_attempts(),
                    _ => 0,
                };
                if remaining == 0 {
                    registry.remove(&invite_handle);
                }
                Err(map_core_error(env, error))
            }
        }
    });
    outcome.resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("com.planning.oran.PakeCoreNative")]
pub fn nativeGetInviteStatus<'caller>(
    mut unowned_env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    invite_handle: i64,
) -> JByteArray<'caller> {
    let outcome = unowned_env.with_env(|env| {
        let registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        let invite = match registry.get(&invite_handle) {
            Some(NativeHandle::Invite(invite)) => invite,
            Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        let remaining_attempts = invite.remaining_attempts();
        let remaining_ms = invite
            .remaining_lifetime()
            .as_millis()
            .min(u64::MAX as u128) as u64;
        let mut output = Vec::with_capacity(9);
        output.push(remaining_attempts);
        output.extend_from_slice(&remaining_ms.to_be_bytes());
        env.byte_array_from_slice(&output)
    });
    outcome.resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("com.planning.oran.PakeCoreNative")]
pub fn nativeCancelInvite<'caller>(
    mut unowned_env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    invite_handle: i64,
) {
    let outcome = unowned_env.with_env(|env| {
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        let invite = match registry.remove(&invite_handle) {
            Some(NativeHandle::Invite(invite)) => invite,
            Some(other) => {
                registry.insert(invite_handle, other);
                return Err(map_bridge_error(env, BridgeError::WrongHandleType));
            }
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        invite
            .cancel()
            .map_err(|error| map_core_error(env, error))?;
        drop(invite);
        Ok(())
    });
    outcome.resolve::<ThrowRuntimeExAndDefault>()
}

#[jni_mangle("com.planning.oran.PakeCoreNative")]
pub fn nativeReleaseHandle<'caller>(
    mut unowned_env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    handle: i64,
) {
    let outcome = unowned_env.with_env(|env| {
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        registry.remove(&handle).ok_or_else(|| {
            map_bridge_error(env, BridgeError::InvalidHandle)
        })?;
        Ok(())
    });
    outcome.resolve::<ThrowRuntimeExAndDefault>()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handle_wire_encoding_preserves_signed_jlong_bits() {
        let handle = i64::from_be_bytes([0x80, 1, 2, 3, 4, 5, 6, 7]);
        let mut output = Vec::new();
        append_handle(&mut output, handle);
        assert_eq!(output, [0x80, 1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(i64::from_be_bytes(output.try_into().unwrap()), handle);
    }

    #[test]
    fn invite_and_session_handle_variants_are_sendable() {
        fn assert_send<T: Send>() {}
        assert_send::<NativeHandle>();
    }
}
