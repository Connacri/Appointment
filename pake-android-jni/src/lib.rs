#![deny(improper_ctypes_definitions)]
#![allow(non_snake_case)]

use appointment_pake_core::{
    compute_pake_transcript_hash, NoiseHandshake, NoiseRole, NoiseSessionBinding,
    NoiseTcpConnection, NoiseTcpListener, NoiseTransportSession, PakeContext, PakeCoreError,
    PakeInvite, PakeJoinerSession, PakeVerifierSession, SessionKey, CONFIRMATION_LENGTH,
    MAX_BINDING_CONTEXT_LENGTH, MAX_CONTEXT_WIRE_LENGTH, MAX_IDENTITY_LENGTH,
    MAX_NOISE_BINDING_BYTES, MAX_NOISE_CIPHERTEXT_FRAME_BYTES, MAX_NOISE_HANDSHAKE_MESSAGE_BYTES,
    MAX_NOISE_MESSAGE_BYTES, MAX_NOISE_PLAINTEXT_FRAME_BYTES, P256_POINT_LENGTH, PIN_LENGTH,
};
use getrandom::fill;
use jni::{
    errors::{Error as JniError, Result as JniResult, ThrowRuntimeExAndDefault},
    jni_str,
    objects::{JByteArray, JClass},
    strings::JNIStr,
    Env, EnvUnowned,
};
use std::{
    collections::HashMap,
    net::{Shutdown, SocketAddr, TcpStream},
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{Mutex, MutexGuard, OnceLock},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const MAX_NATIVE_HANDLES: usize = 128;
const NATIVE_HANDLE_LIFETIME: Duration = Duration::from_secs(300);

type NativeResult<T> = Result<T, BridgeError>;

#[derive(Debug)]
enum BridgeError {
    Core(PakeCoreError),
    InvalidHandle,
    WrongHandleType,
    InvalidArrayLength,
    RegistryPoisoned,
    Entropy,
    HandleCollision,
    RegistryFull,
    Noise,
}

impl From<PakeCoreError> for BridgeError {
    fn from(value: PakeCoreError) -> Self {
        Self::Core(value)
    }
}

#[allow(dead_code)]
enum NativeHandle {
    Invite {
        invite: PakeInvite,
        context_wire: Vec<u8>,
    },
    Joiner {
        session: PakeJoinerSession,
        expires_at: Instant,
        context_wire: Vec<u8>,
        share_p: Vec<u8>,
    },
    Verifier {
        session: PakeVerifierSession,
        invite_handle: i64,
        context_wire: Vec<u8>,
        share_p: Vec<u8>,
        share_v: Vec<u8>,
        confirm_v: Vec<u8>,
    },
    SessionKey {
        session_key: SessionKey,
        expires_at: Instant,
    },
    NoiseHandshake {
        handshake: Box<NoiseHandshake>,
        expires_at: Instant,
    },
    NoiseTransport {
        transport: Box<NoiseTransportSession>,
        expires_at: Instant,
    },
    NoiseListener {
        listener: Box<NoiseTcpListener>,
        expires_at: Instant,
    },
    NoiseConnection {
        connection: Box<NoiseTcpConnection>,
        expires_at: Instant,
    },
}

static HANDLES: OnceLock<Mutex<HashMap<i64, NativeHandle>>> = OnceLock::new();

fn handles() -> &'static Mutex<HashMap<i64, NativeHandle>> {
    HANDLES.get_or_init(|| Mutex::new(HashMap::new()))
}

// Socket clones remain addressable while a NoiseConnection is temporarily
// removed from HANDLES during a blocking receive/send operation.
static NOISE_INTERRUPTS: OnceLock<Mutex<HashMap<i64, TcpStream>>> = OnceLock::new();

fn noise_interrupts() -> &'static Mutex<HashMap<i64, TcpStream>> {
    NOISE_INTERRUPTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_noise_interrupts() -> NativeResult<MutexGuard<'static, HashMap<i64, TcpStream>>> {
    match noise_interrupts().lock() {
        Ok(guard) => Ok(guard),
        Err(poisoned) => {
            let mut guard = poisoned.into_inner();
            guard.clear();
            noise_interrupts().clear_poison();
            Err(BridgeError::RegistryPoisoned)
        }
    }
}

fn interrupt_noise_handle(handle: i64) -> NativeResult<bool> {
    let stream = lock_noise_interrupts()?.remove(&handle);
    if let Some(stream) = stream {
        let _ = stream.shutdown(Shutdown::Both);
        Ok(true)
    } else {
        Ok(false)
    }
}

fn insert_noise_connection_locked(
    registry: &mut HashMap<i64, NativeHandle>,
    connection: NoiseTcpConnection,
) -> NativeResult<i64> {
    let interrupt = connection
        .try_clone_stream_for_shutdown()
        .map_err(|_| BridgeError::Noise)?;
    let handle = insert_handle_locked(
        registry,
        NativeHandle::NoiseConnection {
            connection: Box::new(connection),
            expires_at: native_handle_expiry(),
        },
    )?;
    match lock_noise_interrupts() {
        Ok(mut interrupts) => {
            interrupts.insert(handle, interrupt);
            Ok(handle)
        }
        Err(error) => {
            registry.remove(&handle);
            let _ = interrupt.shutdown(Shutdown::Both);
            Err(error)
        }
    }
}

fn reinsert_noise_connection_locked(
    registry: &mut HashMap<i64, NativeHandle>,
    handle: i64,
    connection: NoiseTcpConnection,
) -> NativeResult<()> {
    let interrupts = lock_noise_interrupts()?;
    if !interrupts.contains_key(&handle) {
        return Err(BridgeError::InvalidHandle);
    }
    registry.insert(
        handle,
        NativeHandle::NoiseConnection {
            connection: Box::new(connection),
            expires_at: native_handle_expiry(),
        },
    );
    Ok(())
}

fn lock_handles() -> NativeResult<MutexGuard<'static, HashMap<i64, NativeHandle>>> {
    match handles().lock() {
        Ok(guard) => Ok(guard),
        Err(poisoned) => {
            let mut guard = poisoned.into_inner();
            guard.clear();
            handles().clear_poison();
            Err(BridgeError::RegistryPoisoned)
        }
    }
}

fn native_handle_expiry() -> Instant {
    Instant::now()
        .checked_add(NATIVE_HANDLE_LIFETIME)
        .unwrap_or_else(Instant::now)
}

fn prune_expired_handles_locked(registry: &mut HashMap<i64, NativeHandle>) {
    let now = Instant::now();
    let expired = registry
        .iter()
        .filter_map(|(handle, value)| match value {
            NativeHandle::Joiner { expires_at, .. }
            | NativeHandle::SessionKey { expires_at, .. }
            | NativeHandle::NoiseHandshake { expires_at, .. }
            | NativeHandle::NoiseTransport { expires_at, .. }
            | NativeHandle::NoiseListener { expires_at, .. }
            | NativeHandle::NoiseConnection { expires_at, .. }
                if *expires_at <= now =>
            {
                Some(*handle)
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    for handle in expired {
        registry.remove(&handle);
        let _ = interrupt_noise_handle(handle);
    }
    prune_expired_invites_locked(registry);
}

fn ensure_registry_capacity(current_len: usize) -> NativeResult<()> {
    if current_len >= MAX_NATIVE_HANDLES {
        return Err(BridgeError::RegistryFull);
    }
    Ok(())
}

fn prune_expired_invites_locked(registry: &mut HashMap<i64, NativeHandle>) {
    let expired = registry
        .iter()
        .filter_map(|(handle, value)| match value {
            NativeHandle::Invite { invite, .. } if invite.is_expired() => Some(*handle),
            _ => None,
        })
        .collect::<Vec<_>>();
    for handle in expired {
        invalidate_invite_locked(registry, handle);
    }
}

fn insert_handle_locked(
    registry: &mut HashMap<i64, NativeHandle>,
    value: NativeHandle,
) -> NativeResult<i64> {
    prune_expired_handles_locked(registry);
    ensure_registry_capacity(registry.len())?;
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

fn ensure_handle_slot() -> NativeResult<()> {
    let mut registry = lock_handles()?;
    prune_expired_handles_locked(&mut registry);
    ensure_registry_capacity(registry.len())
}

fn insert_handle(value: NativeHandle) -> NativeResult<i64> {
    let mut registry = lock_handles()?;
    insert_handle_locked(&mut registry, value)
}

/// Remove an invitation and all verifier sessions derived from it. A verifier
/// handle must never outlive cancellation, expiry or exhaustion of its invite.
fn invalidate_invite_locked(registry: &mut HashMap<i64, NativeHandle>, invite_handle: i64) {
    registry.remove(&invite_handle);
    registry.retain(|_, handle| {
        !matches!(
            handle,
            NativeHandle::Verifier {
                invite_handle: linked_invite,
                ..
            } if *linked_invite == invite_handle
        )
    });
}

fn append_handle(output: &mut Vec<u8>, handle: i64) {
    output.extend_from_slice(&handle.to_be_bytes());
}

fn throw(env: &mut Env<'_>, class: &'static JNIStr, message: &'static JNIStr) -> JniError {
    match env.throw((class, message)) {
        Err(error) => error,
        Ok(()) => JniError::JavaException,
    }
}

fn bridge_error(env: &mut Env<'_>, error: BridgeError) -> JniError {
    match error {
        BridgeError::Core(PakeCoreError::InvalidPin) => throw(
            env,
            jni_str!("java/lang/IllegalArgumentException"),
            jni_str!("Invalid PIN: expected ten ASCII digits"),
        ),
        BridgeError::Core(PakeCoreError::InvalidContext | PakeCoreError::InvalidMessage)
        | BridgeError::InvalidArrayLength => throw(
            env,
            jni_str!("java/lang/IllegalArgumentException"),
            jni_str!("Invalid or oversized PAKE input"),
        ),
        BridgeError::InvalidHandle | BridgeError::WrongHandleType => throw(
            env,
            jni_str!("java/lang/IllegalArgumentException"),
            jni_str!("Invalid native PAKE handle"),
        ),
        BridgeError::RegistryFull => throw(
            env,
            jni_str!("java/lang/IllegalStateException"),
            jni_str!("Native PAKE handle capacity reached"),
        ),
        BridgeError::Core(
            PakeCoreError::InviteLocked
            | PakeCoreError::InviteConsumed
            | PakeCoreError::InviteExpired
            | PakeCoreError::InviteBusy,
        ) => throw(
            env,
            jni_str!("java/lang/IllegalStateException"),
            jni_str!("PAKE invite is expired, locked, consumed or busy"),
        ),
        _ => throw(
            env,
            jni_str!("java/lang/IllegalStateException"),
            jni_str!("Native PAKE operation failed"),
        ),
    }
}

fn map_core_error(env: &mut Env<'_>, error: PakeCoreError) -> JniError {
    bridge_error(env, BridgeError::Core(error))
}

fn map_bridge_error(env: &mut Env<'_>, error: BridgeError) -> JniError {
    bridge_error(env, error)
}

fn validate_expected_join_context(
    context_wire: &[u8],
    expected_joining_device_id: &[u8],
    expected_inviter_device_id: &[u8],
    expected_binding_context: &[u8],
) -> Result<PakeContext, PakeCoreError> {
    let context = PakeContext::decode(context_wire)?;
    if context.id_prover() != expected_joining_device_id
        || context.id_verifier() != expected_inviter_device_id
        || context.binding_context() != expected_binding_context
    {
        return Err(PakeCoreError::InvalidContext);
    }
    Ok(context)
}

fn require_array_len(
    env: &mut Env<'_>,
    array: &JByteArray<'_>,
    minimum: usize,
    maximum: usize,
) -> JniResult<()> {
    let length = array.len(env)?;
    if !(minimum..=maximum).contains(&length) {
        return Err(bridge_error(env, BridgeError::InvalidArrayLength));
    }
    Ok(())
}

fn catch_native_panic<T>(operation: impl FnOnce() -> T) -> Result<T, ()> {
    catch_unwind(AssertUnwindSafe(operation)).map_err(|_| ())
}

fn with_env_catching<'local, T: Default + 'local>(
    mut unowned_env: EnvUnowned<'local>,
    operation: impl FnOnce(&mut Env<'local>) -> JniResult<T>,
) -> T {
    unowned_env
        .with_env(|env| match catch_native_panic(|| operation(env)) {
            Ok(result) => result,
            Err(()) => Err(throw(
                env,
                jni_str!("java/lang/IllegalStateException"),
                jni_str!("Native PAKE operation failed safely"),
            )),
        })
        .resolve::<ThrowRuntimeExAndDefault>()
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeCreateInvite<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    pin_array: JByteArray<'local>,
    id_prover_array: JByteArray<'local>,
    id_verifier_array: JByteArray<'local>,
    binding_context_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &pin_array, PIN_LENGTH, PIN_LENGTH)?;
        require_array_len(env, &id_prover_array, 1, MAX_IDENTITY_LENGTH)?;
        require_array_len(env, &id_verifier_array, 1, MAX_IDENTITY_LENGTH)?;
        require_array_len(env, &binding_context_array, 0, MAX_BINDING_CONTEXT_LENGTH)?;
        ensure_handle_slot().map_err(|error| map_bridge_error(env, error))?;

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
        let handle = insert_handle(NativeHandle::Invite {
            invite,
            context_wire: context_wire.clone(),
        })
        .map_err(|error| map_bridge_error(env, error))?;

        let mut output = Vec::with_capacity(8 + context_wire.len());
        append_handle(&mut output, handle);
        output.extend_from_slice(&context_wire);
        env.byte_array_from_slice(&output)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeStartJoin<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    pin_array: JByteArray<'local>,
    context_wire_array: JByteArray<'local>,
    id_prover_array: JByteArray<'local>,
    id_verifier_array: JByteArray<'local>,
    binding_context_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &pin_array, PIN_LENGTH, PIN_LENGTH)?;
        require_array_len(env, &context_wire_array, 1, MAX_CONTEXT_WIRE_LENGTH)?;
        require_array_len(env, &id_prover_array, 1, MAX_IDENTITY_LENGTH)?;
        require_array_len(env, &id_verifier_array, 1, MAX_IDENTITY_LENGTH)?;
        require_array_len(env, &binding_context_array, 1, MAX_BINDING_CONTEXT_LENGTH)?;
        ensure_handle_slot().map_err(|error| map_bridge_error(env, error))?;

        let context_wire = env.convert_byte_array(&context_wire_array)?;
        let id_prover = env.convert_byte_array(&id_prover_array)?;
        let id_verifier = env.convert_byte_array(&id_verifier_array)?;
        let binding_context = env.convert_byte_array(&binding_context_array)?;
        let context = validate_expected_join_context(
            &context_wire,
            &id_prover,
            &id_verifier,
            &binding_context,
        )
        .map_err(|error| map_core_error(env, error))?;
        let pin = Zeroizing::new(env.convert_byte_array(&pin_array)?);
        let (share_p, joiner) =
            PakeJoinerSession::start(&pin, &context).map_err(|error| map_core_error(env, error))?;
        let handle = insert_handle(NativeHandle::Joiner {
            session: joiner,
            expires_at: native_handle_expiry(),
            context_wire,
            share_p: share_p.clone(),
        })
        .map_err(|error| map_bridge_error(env, error))?;

        let mut output = Vec::with_capacity(8 + share_p.len());
        append_handle(&mut output, handle);
        output.extend_from_slice(&share_p);
        env.byte_array_from_slice(&output)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeStartVerifier<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    invite_handle: i64,
    share_p_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &share_p_array, P256_POINT_LENGTH, P256_POINT_LENGTH)?;
        let share_p = env.convert_byte_array(&share_p_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        ensure_registry_capacity(registry.len()).map_err(|error| map_bridge_error(env, error))?;

        let context_wire = match registry.get(&invite_handle) {
            Some(NativeHandle::Invite { context_wire, .. }) => context_wire.clone(),
            Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        let start_result = {
            let invite = match registry.get(&invite_handle) {
                Some(NativeHandle::Invite { invite, .. }) => invite,
                Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
                None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
            };
            invite.start(&share_p)
        };

        let (share_v, confirm_v, session) = match start_result {
            Ok(result) => result,
            Err(error) => {
                let remaining = match registry.get(&invite_handle) {
                    Some(NativeHandle::Invite { invite, .. }) => invite.remaining_attempts(),
                    _ => 0,
                };
                if remaining == 0 {
                    invalidate_invite_locked(&mut registry, invite_handle);
                }
                return Err(map_core_error(env, error));
            }
        };

        let session_handle = insert_handle_locked(
            &mut registry,
            NativeHandle::Verifier {
                session,
                invite_handle,
                context_wire,
                share_p: share_p.clone(),
                share_v: share_v.clone(),
                confirm_v: confirm_v.clone(),
            },
        )
        .map_err(|error| map_bridge_error(env, error))?;

        let mut output = Vec::with_capacity(8 + share_v.len() + confirm_v.len());
        append_handle(&mut output, session_handle);
        output.extend_from_slice(&share_v);
        output.extend_from_slice(&confirm_v);
        env.byte_array_from_slice(&output)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeFinishJoin<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    joiner_handle: i64,
    share_v_array: JByteArray<'local>,
    confirm_v_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &share_v_array, P256_POINT_LENGTH, P256_POINT_LENGTH)?;
        require_array_len(
            env,
            &confirm_v_array,
            CONFIRMATION_LENGTH,
            CONFIRMATION_LENGTH,
        )?;
        let share_v = env.convert_byte_array(&share_v_array)?;
        let confirm_v = env.convert_byte_array(&confirm_v_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);

        let (joiner, context_wire, share_p) = match registry.remove(&joiner_handle) {
            Some(NativeHandle::Joiner {
                session,
                context_wire,
                share_p,
                ..
            }) => (session, context_wire, share_p),
            Some(other) => {
                registry.insert(joiner_handle, other);
                return Err(map_bridge_error(env, BridgeError::WrongHandleType));
            }
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };

        let (confirm_p, session_key) = joiner
            .finish(&share_v, &confirm_v)
            .map_err(|error| map_core_error(env, error))?;
        let transcript_hash =
            compute_pake_transcript_hash(&context_wire, &share_p, &share_v, &confirm_v, &confirm_p)
                .map_err(|error| map_core_error(env, error))?;
        let key_handle = insert_handle_locked(
            &mut registry,
            NativeHandle::SessionKey {
                session_key,
                expires_at: native_handle_expiry(),
            },
        )
        .map_err(|error| map_bridge_error(env, error))?;

        let mut output = Vec::with_capacity(8 + confirm_p.len() + transcript_hash.len());
        append_handle(&mut output, key_handle);
        output.extend_from_slice(&confirm_p);
        output.extend_from_slice(&transcript_hash);
        env.byte_array_from_slice(&output)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeFinishVerifier<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    verifier_handle: i64,
    confirm_p_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(
            env,
            &confirm_p_array,
            CONFIRMATION_LENGTH,
            CONFIRMATION_LENGTH,
        )?;
        let confirm_p = env.convert_byte_array(&confirm_p_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);

        let (session, invite_handle, context_wire, share_p, share_v, confirm_v) =
            match registry.remove(&verifier_handle) {
                Some(NativeHandle::Verifier {
                    session,
                    invite_handle,
                    context_wire,
                    share_p,
                    share_v,
                    confirm_v,
                }) => (
                    session,
                    invite_handle,
                    context_wire,
                    share_p,
                    share_v,
                    confirm_v,
                ),
                Some(other) => {
                    registry.insert(verifier_handle, other);
                    return Err(map_bridge_error(env, BridgeError::WrongHandleType));
                }
                None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
            };

        match session.finish(&confirm_p) {
            Ok(session_key) => {
                let transcript_hash = match compute_pake_transcript_hash(
                    &context_wire,
                    &share_p,
                    &share_v,
                    &confirm_v,
                    &confirm_p,
                ) {
                    Ok(hash) => hash,
                    Err(error) => {
                        invalidate_invite_locked(&mut registry, invite_handle);
                        return Err(map_core_error(env, error));
                    }
                };
                invalidate_invite_locked(&mut registry, invite_handle);
                let key_handle = insert_handle_locked(
                    &mut registry,
                    NativeHandle::SessionKey {
                        session_key,
                        expires_at: native_handle_expiry(),
                    },
                )
                .map_err(|error| map_bridge_error(env, error))?;
                let mut output = Vec::with_capacity(8 + transcript_hash.len());
                append_handle(&mut output, key_handle);
                output.extend_from_slice(&transcript_hash);
                env.byte_array_from_slice(&output)
            }
            Err(error) => {
                let remaining = match registry.get(&invite_handle) {
                    Some(NativeHandle::Invite { invite, .. }) => invite.remaining_attempts(),
                    _ => 0,
                };
                if remaining == 0 {
                    invalidate_invite_locked(&mut registry, invite_handle);
                }
                Err(map_core_error(env, error))
            }
        }
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeGetInviteStatus<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    invite_handle: i64,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let invite = match registry.get(&invite_handle) {
            Some(NativeHandle::Invite { invite, .. }) => invite,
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
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeCancelInvite<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    invite_handle: i64,
) {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let invite = match registry.remove(&invite_handle) {
            Some(NativeHandle::Invite { invite, .. }) => invite,
            Some(other) => {
                registry.insert(invite_handle, other);
                return Err(map_bridge_error(env, BridgeError::WrongHandleType));
            }
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        invalidate_invite_locked(&mut registry, invite_handle);
        invite
            .cancel()
            .map_err(|error| map_core_error(env, error))?;
        drop(invite);
        Ok(())
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeReleaseHandle<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: i64,
) {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let removed = registry.remove(&handle);
        let interrupted = interrupt_noise_handle(handle)
            .map_err(|error| map_bridge_error(env, error))?;
        let Some(removed) = removed else {
            if interrupted {
                return Ok(());
            }
            return Err(map_bridge_error(env, BridgeError::InvalidHandle));
        };
        if let NativeHandle::Invite { invite, .. } = removed {
            invalidate_invite_locked(&mut registry, handle);
            invite
                .cancel()
                .map_err(|error| map_core_error(env, error))?;
        }
        Ok(())
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeStartNoiseHandshake<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_key_handle: i64,
    role: i32,
    binding_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &binding_array, 148, MAX_NOISE_BINDING_BYTES)?;
        let binding_bytes = env.convert_byte_array(&binding_array)?;
        let binding = NoiseSessionBinding::decode(&binding_bytes)
            .map_err(|_| map_bridge_error(env, BridgeError::Noise))?;
        let role = match role {
            0 => NoiseRole::Initiator,
            1 => NoiseRole::Responder,
            _ => return Err(map_bridge_error(env, BridgeError::InvalidArrayLength)),
        };
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let session_key = match registry.remove(&session_key_handle) {
            Some(NativeHandle::SessionKey { session_key, .. }) => session_key,
            Some(other) => {
                registry.insert(session_key_handle, other);
                return Err(map_bridge_error(env, BridgeError::WrongHandleType));
            }
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        let handshake = NoiseHandshake::new(session_key, role, &binding)
            .map_err(|_| map_bridge_error(env, BridgeError::Noise))?;
        let handle = insert_handle_locked(
            &mut registry,
            NativeHandle::NoiseHandshake {
                handshake: Box::new(handshake),
                expires_at: native_handle_expiry(),
            },
        )
        .map_err(|error| map_bridge_error(env, error))?;
        let mut output = Vec::with_capacity(8);
        append_handle(&mut output, handle);
        env.byte_array_from_slice(&output)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeWriteNoiseHandshake<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handshake_handle: i64,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let message = match registry.get_mut(&handshake_handle) {
            Some(NativeHandle::NoiseHandshake {
                handshake,
                expires_at,
            }) => {
                *expires_at = native_handle_expiry();
                handshake
                    .write_handshake_message()
                    .map_err(|_| map_bridge_error(env, BridgeError::Noise))?
            }
            Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        env.byte_array_from_slice(&message)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeReadNoiseHandshake<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handshake_handle: i64,
    message_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &message_array, 1, MAX_NOISE_HANDSHAKE_MESSAGE_BYTES)?;
        let message = env.convert_byte_array(&message_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let finished = match registry.get_mut(&handshake_handle) {
            Some(NativeHandle::NoiseHandshake {
                handshake,
                expires_at,
            }) => {
                *expires_at = native_handle_expiry();
                handshake
                    .read_handshake_message(&message)
                    .map_err(|_| map_bridge_error(env, BridgeError::Noise))?
            }
            Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        env.byte_array_from_slice(&[u8::from(finished)])
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeFinishNoiseHandshake<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handshake_handle: i64,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let handshake = match registry.remove(&handshake_handle) {
            Some(NativeHandle::NoiseHandshake { handshake, .. }) => handshake,
            Some(other) => {
                registry.insert(handshake_handle, other);
                return Err(map_bridge_error(env, BridgeError::WrongHandleType));
            }
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        let (transport, handshake_hash) = (*handshake)
            .into_transport()
            .map_err(|_| map_bridge_error(env, BridgeError::Noise))?;
        let transport_handle = insert_handle_locked(
            &mut registry,
            NativeHandle::NoiseTransport {
                transport: Box::new(transport),
                expires_at: native_handle_expiry(),
            },
        )
        .map_err(|error| map_bridge_error(env, error))?;
        let mut output = Vec::with_capacity(40);
        append_handle(&mut output, transport_handle);
        output.extend_from_slice(&handshake_hash);
        env.byte_array_from_slice(&output)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeNoiseEncrypt<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    transport_handle: i64,
    plaintext_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &plaintext_array, 1, MAX_NOISE_PLAINTEXT_FRAME_BYTES)?;
        let plaintext = env.convert_byte_array(&plaintext_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let ciphertext = match registry.get_mut(&transport_handle) {
            Some(NativeHandle::NoiseTransport {
                transport,
                expires_at,
            }) => {
                *expires_at = native_handle_expiry();
                transport
                    .encrypt(&plaintext)
                    .map_err(|_| map_bridge_error(env, BridgeError::Noise))?
            }
            Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        env.byte_array_from_slice(&ciphertext)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeNoiseDecrypt<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    transport_handle: i64,
    ciphertext_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &ciphertext_array, 17, MAX_NOISE_CIPHERTEXT_FRAME_BYTES)?;
        let ciphertext = env.convert_byte_array(&ciphertext_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let plaintext = match registry.get_mut(&transport_handle) {
            Some(NativeHandle::NoiseTransport {
                transport,
                expires_at,
            }) => {
                *expires_at = native_handle_expiry();
                transport
                    .decrypt(&ciphertext)
                    .map_err(|_| map_bridge_error(env, BridgeError::Noise))?
            }
            Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        env.byte_array_from_slice(&plaintext)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeNoiseWritePeerConfirmation<
    'local,
>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    transport_handle: i64,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let ciphertext = match registry.get_mut(&transport_handle) {
            Some(NativeHandle::NoiseTransport {
                transport,
                expires_at,
            }) => {
                *expires_at = native_handle_expiry();
                transport
                    .write_peer_confirmation()
                    .map_err(|_| map_bridge_error(env, BridgeError::Noise))?
            }
            Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        env.byte_array_from_slice(&ciphertext)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeNoiseReadPeerConfirmation<
    'local,
>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    transport_handle: i64,
    ciphertext_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &ciphertext_array, 17, MAX_NOISE_CIPHERTEXT_FRAME_BYTES)?;
        let ciphertext = env.convert_byte_array(&ciphertext_array)?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let confirmed = match registry.get_mut(&transport_handle) {
            Some(NativeHandle::NoiseTransport {
                transport,
                expires_at,
            }) => {
                *expires_at = native_handle_expiry();
                transport
                    .read_peer_confirmation(&ciphertext)
                    .map_err(|_| map_bridge_error(env, BridgeError::Noise))?
            }
            Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        env.byte_array_from_slice(&[u8::from(confirmed)])
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeBindNoiseListener<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    address_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &address_array, 1, 128)?;
        let address_bytes = env.convert_byte_array(&address_array)?;
        let address_text = std::str::from_utf8(&address_bytes)
            .map_err(|_| map_bridge_error(env, BridgeError::InvalidArrayLength))?;
        let address = address_text
            .parse::<SocketAddr>()
            .map_err(|_| map_bridge_error(env, BridgeError::InvalidArrayLength))?;
        let listener = NoiseTcpListener::bind(address)
            .map_err(|_| map_bridge_error(env, BridgeError::Noise))?;
        let port = listener
            .local_addr()
            .map_err(|_| map_bridge_error(env, BridgeError::Noise))?
            .port();
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        let handle = insert_handle_locked(
            &mut registry,
            NativeHandle::NoiseListener {
                listener: Box::new(listener),
                expires_at: native_handle_expiry(),
            },
        )
        .map_err(|error| map_bridge_error(env, error))?;
        let mut output = Vec::with_capacity(10);
        append_handle(&mut output, handle);
        output.extend_from_slice(&port.to_be_bytes());
        env.byte_array_from_slice(&output)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeConnectNoiseConnection<
    'local,
>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    address_array: JByteArray<'local>,
    handshake_handle: i64,
    timeout_ms: i32,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &address_array, 1, 128)?;
        if !(1..=30_000).contains(&timeout_ms) {
            return Err(map_bridge_error(env, BridgeError::InvalidArrayLength));
        }
        let address_bytes = env.convert_byte_array(&address_array)?;
        let address_text = std::str::from_utf8(&address_bytes)
            .map_err(|_| map_bridge_error(env, BridgeError::InvalidArrayLength))?;
        let address = address_text
            .parse::<SocketAddr>()
            .map_err(|_| map_bridge_error(env, BridgeError::InvalidArrayLength))?;
        let handshake = {
            let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
            prune_expired_handles_locked(&mut registry);
            match registry.remove(&handshake_handle) {
                Some(NativeHandle::NoiseHandshake { handshake, .. }) => handshake,
                Some(other) => {
                    registry.insert(handshake_handle, other);
                    return Err(map_bridge_error(env, BridgeError::WrongHandleType));
                }
                None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
            }
        };
        let (connection, handshake_hash) = NoiseTcpConnection::connect(
            address,
            *handshake,
            Duration::from_millis(timeout_ms as u64),
        )
        .map_err(|_| map_bridge_error(env, BridgeError::Noise))?;
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        let connection_handle = insert_noise_connection_locked(&mut registry, connection)
            .map_err(|error| map_bridge_error(env, error))?;
        let mut output = Vec::with_capacity(40);
        append_handle(&mut output, connection_handle);
        output.extend_from_slice(&handshake_hash);
        env.byte_array_from_slice(&output)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeAcceptNoiseConnection<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    listener_handle: i64,
    handshake_handle: i64,
    timeout_ms: i32,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        if !(1..=30_000).contains(&timeout_ms) || listener_handle == handshake_handle {
            return Err(map_bridge_error(env, BridgeError::InvalidArrayLength));
        }
        let (listener, handshake) = {
            let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
            prune_expired_handles_locked(&mut registry);
            let listener = match registry.remove(&listener_handle) {
                Some(NativeHandle::NoiseListener { listener, .. }) => listener,
                Some(other) => {
                    registry.insert(listener_handle, other);
                    return Err(map_bridge_error(env, BridgeError::WrongHandleType));
                }
                None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
            };
            let handshake = match registry.remove(&handshake_handle) {
                Some(NativeHandle::NoiseHandshake { handshake, .. }) => handshake,
                Some(other) => {
                    registry.insert(
                        listener_handle,
                        NativeHandle::NoiseListener {
                            listener,
                            expires_at: native_handle_expiry(),
                        },
                    );
                    registry.insert(handshake_handle, other);
                    return Err(map_bridge_error(env, BridgeError::WrongHandleType));
                }
                None => {
                    registry.insert(
                        listener_handle,
                        NativeHandle::NoiseListener {
                            listener,
                            expires_at: native_handle_expiry(),
                        },
                    );
                    return Err(map_bridge_error(env, BridgeError::InvalidHandle));
                }
            };
            (listener, handshake)
        };
        let timeout = Duration::from_millis(timeout_ms as u64);
        let accepted = listener.accept_stream(timeout);
        let (stream, _peer_address) = match accepted {
            Ok(value) => value,
            Err(_) => {
                let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
                registry.insert(
                    listener_handle,
                    NativeHandle::NoiseListener {
                        listener,
                        expires_at: native_handle_expiry(),
                    },
                );
                registry.insert(
                    handshake_handle,
                    NativeHandle::NoiseHandshake {
                        handshake,
                        expires_at: native_handle_expiry(),
                    },
                );
                return Err(map_bridge_error(env, BridgeError::Noise));
            }
        };
        let connection_result = NoiseTcpConnection::accept(stream, *handshake, timeout);
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        registry.insert(
            listener_handle,
            NativeHandle::NoiseListener {
                listener,
                expires_at: native_handle_expiry(),
            },
        );
        let (connection, handshake_hash) =
            connection_result.map_err(|_| map_bridge_error(env, BridgeError::Noise))?;
        let connection_handle = insert_noise_connection_locked(&mut registry, connection)
            .map_err(|error| map_bridge_error(env, error))?;
        let mut output = Vec::with_capacity(40);
        append_handle(&mut output, connection_handle);
        output.extend_from_slice(&handshake_hash);
        env.byte_array_from_slice(&output)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeGetNoiseChannelBinding<
    'local,
>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    connection_handle: i64,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        prune_expired_handles_locked(&mut registry);
        let binding = match registry.get(&connection_handle) {
            Some(NativeHandle::NoiseConnection { connection, .. }) => connection
                .binding()
                .encode()
                .map_err(|_| map_bridge_error(env, BridgeError::Noise))?,
            Some(_) => return Err(map_bridge_error(env, BridgeError::WrongHandleType)),
            None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
        };
        env.byte_array_from_slice(&binding)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeNoiseSendMessage<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    connection_handle: i64,
    message_array: JByteArray<'local>,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        require_array_len(env, &message_array, 1, MAX_NOISE_MESSAGE_BYTES)?;
        let message = Zeroizing::new(env.convert_byte_array(&message_array)?);
        let connection = {
            let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
            prune_expired_handles_locked(&mut registry);
            match registry.remove(&connection_handle) {
                Some(NativeHandle::NoiseConnection { connection, .. }) => connection,
                Some(other) => {
                    registry.insert(connection_handle, other);
                    return Err(map_bridge_error(env, BridgeError::WrongHandleType));
                }
                None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
            }
        };
        let mut connection = connection;
        if connection.send_message(&message).is_err() {
            let _ = interrupt_noise_handle(connection_handle);
            return Err(map_bridge_error(env, BridgeError::Noise));
        }
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        reinsert_noise_connection_locked(&mut registry, connection_handle, *connection)
            .map_err(|error| map_bridge_error(env, error))?;
        env.byte_array_from_slice(&[1])
    })
}

#[no_mangle]
pub extern "system" fn Java_com_planning_oran_PakeCoreNative_nativeNoiseReceiveMessage<'local>(
    unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    connection_handle: i64,
) -> JByteArray<'local> {
    with_env_catching(unowned_env, |env| -> JniResult<_> {
        let connection = {
            let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
            prune_expired_handles_locked(&mut registry);
            match registry.remove(&connection_handle) {
                Some(NativeHandle::NoiseConnection { connection, .. }) => connection,
                Some(other) => {
                    registry.insert(connection_handle, other);
                    return Err(map_bridge_error(env, BridgeError::WrongHandleType));
                }
                None => return Err(map_bridge_error(env, BridgeError::InvalidHandle)),
            }
        };
        let mut connection = connection;
        let message = match connection.receive_message() {
            Ok(message) => Zeroizing::new(message),
            Err(_) => {
                let _ = interrupt_noise_handle(connection_handle);
                return Err(map_bridge_error(env, BridgeError::Noise));
            }
        };
        let mut registry = lock_handles().map_err(|error| map_bridge_error(env, error))?;
        reinsert_noise_connection_locked(&mut registry, connection_handle, *connection)
            .map_err(|error| map_bridge_error(env, error))?;
        env.byte_array_from_slice(&message)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noise_interrupt_handle_unblocks_a_blocking_socket_read() {
        use std::{io::Read, net::TcpListener, thread};

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut server, _) = listener.accept().unwrap();
        let interrupt = client.try_clone().unwrap();
        let handle = i64::MAX;
        lock_noise_interrupts().unwrap().insert(handle, interrupt);

        let reader = thread::spawn(move || {
            let mut byte = [0u8; 1];
            server.read_exact(&mut byte)
        });
        assert!(interrupt_noise_handle(handle).unwrap());
        assert!(reader.join().unwrap().is_err());
        assert!(!interrupt_noise_handle(handle).unwrap());
    }

    #[test]
    fn native_join_context_validation_binds_both_device_ids_and_frontier() {
        let binding = b"APPBIND1-workspace-establishment-frontier";
        let context =
            PakeContext::generate(b"joining-device", b"inviting-device", binding).unwrap();
        let wire = context.encode().unwrap();

        assert!(validate_expected_join_context(
            &wire,
            b"joining-device",
            b"inviting-device",
            binding,
        )
        .is_ok());
        assert_eq!(
            validate_expected_join_context(
                &wire,
                b"other-joining-device",
                b"inviting-device",
                binding,
            )
            .err(),
            Some(PakeCoreError::InvalidContext)
        );
        assert_eq!(
            validate_expected_join_context(&wire, b"joining-device", b"other-inviter", binding,)
                .err(),
            Some(PakeCoreError::InvalidContext)
        );
        assert_eq!(
            validate_expected_join_context(
                &wire,
                b"joining-device",
                b"inviting-device",
                b"other-frontier",
            )
            .err(),
            Some(PakeCoreError::InvalidContext)
        );
        assert_eq!(
            PakeContext::generate(b"same-device", b"same-device", binding).err(),
            Some(PakeCoreError::InvalidContext)
        );
    }

    #[test]
    fn expired_joiner_handles_are_pruned() {
        let pin = b"0123456789";
        let context =
            PakeContext::generate(b"joining-device", b"inviting-device", b"workspace-1").unwrap();
        let context_wire = context.encode().unwrap();
        let (share_p, session) = PakeJoinerSession::start(pin, &context).unwrap();
        let mut registry = HashMap::new();
        registry.insert(
            11,
            NativeHandle::Joiner {
                session,
                expires_at: Instant::now() - Duration::from_secs(1),
                context_wire,
                share_p,
            },
        );

        prune_expired_handles_locked(&mut registry);

        assert!(registry.is_empty());
    }

    #[test]
    fn registry_capacity_is_bounded() {
        assert!(ensure_registry_capacity(MAX_NATIVE_HANDLES - 1).is_ok());
        assert!(matches!(
            ensure_registry_capacity(MAX_NATIVE_HANDLES),
            Err(BridgeError::RegistryFull)
        ));
    }

    #[test]
    fn panics_are_converted_to_errors_before_crossing_the_jni_boundary() {
        assert_eq!(catch_native_panic(|| 42), Ok(42));
        assert!(catch_native_panic(|| panic!("simulated native panic")).is_err());
    }

    #[test]
    fn handle_wire_encoding_preserves_signed_jlong_bits() {
        let handle = i64::from_be_bytes([0x80, 1, 2, 3, 4, 5, 6, 7]);
        let mut output = Vec::new();
        append_handle(&mut output, handle);
        assert_eq!(output, [0x80, 1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(i64::from_be_bytes(output.try_into().unwrap()), handle);
    }

    #[test]
    fn invalidating_invite_removes_its_in_flight_verifier_session() {
        let pin = b"0123456789";
        let context =
            PakeContext::generate(b"joining-device", b"inviting-device", b"workspace-1").unwrap();
        let context_wire = context.encode().unwrap();
        let joiner_context = PakeContext::decode(&context_wire).unwrap();
        let invite = PakeInvite::create(pin, context).unwrap();
        let (share_p, _joiner) = PakeJoinerSession::start(pin, &joiner_context).unwrap();
        let (share_v, confirm_v, verifier) = invite.start(&share_p).unwrap();

        let mut registry = HashMap::new();
        registry.insert(
            11,
            NativeHandle::Invite {
                invite,
                context_wire: context_wire.clone(),
            },
        );
        registry.insert(
            12,
            NativeHandle::Verifier {
                session: verifier,
                invite_handle: 11,
                context_wire,
                share_p,
                share_v,
                confirm_v,
            },
        );

        invalidate_invite_locked(&mut registry, 11);

        assert!(
            registry.is_empty(),
            "invite and dependent verifier must be invalidated together"
        );
    }

    #[test]
    fn invite_and_session_handle_variants_are_sendable() {
        fn assert_send<T: Send>() {}
        assert_send::<NativeHandle>();
    }

    #[test]
    fn noise_handle_variants_remain_sendable_for_the_native_registry() {
        fn assert_send<T: Send>() {}
        assert_send::<NativeHandle>();
    }
}
