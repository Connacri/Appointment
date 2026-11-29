//! Pure deterministic membership-state evaluation over an unordered event batch.
//!
//! The evaluator is intentionally independent of persistence and platform key storage.
//! It requires an externally provisioned genesis anchor and fails closed whenever a
//! causal snapshot is incomplete or governance state is ambiguous.

use alloc::collections::{BTreeMap, BTreeSet};
use alloc::vec::Vec;
use blake2::{Blake2s256, Digest};

use crate::{
    analyze_membership_history, MembershipError, MembershipEvent, MembershipEventKind,
    MembershipFrontierEntry, MembershipLedgerError, MembershipRole, TrustedGenesisAnchor,
    TrustedMembershipKey,
};

/// Stable machine-readable reason why a membership event remains pending.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipPendingReason {
    /// One or more exact actor/sequence dependencies have not arrived.
    MissingDependency,
    /// The event depends on an actor sequence with multiple competing event IDs.
    ActorChainFork,
    /// A dependency was rejected, disputed or frozen.
    InvalidDependency,
    /// The event's causal history does not include the trusted genesis.
    GenesisNotInFrontier,
    /// The causal snapshot contains concurrent administrator-set changes.
    AdministratorGovernanceFrozen,
    /// The causal snapshot contains incompatible concurrent changes to one device.
    DeviceStateConflict,
}

/// Stable machine-readable reason why a membership event was rejected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipRejectionReason {
    /// The event scope differs from the trusted establishment anchor.
    ScopeMismatch,
    /// The Genesis event does not match the independent owner anchor.
    UntrustedGenesis,
    /// The actor is not an active administrator at the event's own frontier.
    ActorNotAdministrator,
    /// Event signatures or quorum do not verify against the historical admin set.
    SignatureFailure(MembershipError),
    /// The requested membership transition is not valid for the target's state.
    InvalidTransition,
    /// The event does not have a complete trusted causal history.
    InvalidCausalHistory,
}

/// One pending event and its exact unresolved dependencies.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingMembershipEvent {
    /// Event ID.
    pub event_id: [u8; 32],
    /// Stable pending reason.
    pub reason: MembershipPendingReason,
    /// Exact missing device/sequence dependencies, if any.
    pub missing_dependencies: Vec<([u8; 32], crate::MissingMembershipDependency)>,
}

/// One rejected event with a stable reason code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EvaluatedRejectedMembershipEvent {
    /// Event ID.
    pub event_id: [u8; 32],
    /// Stable rejection reason.
    pub reason: MembershipRejectionReason,
}

/// One event retained as disputed evidence rather than applied to the registry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DisputedMembershipEvent {
    /// Event ID that is not applied.
    pub event_id: [u8; 32],
    /// Device whose state is disputed.
    pub target_device_id: Vec<u8>,
    /// Conflicting immutable event IDs, sorted.
    pub conflicting_event_ids: Vec<[u8; 32]>,
}

/// Concurrent administrator-set changes and their last common causal frontier.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdministratorMembershipFork {
    /// Conflicting governance event IDs, sorted.
    pub conflicting_event_ids: Vec<[u8; 32]>,
    /// Maximal common causal frontier, sorted by device ID.
    pub common_ancestor_frontier: Vec<MembershipFrontierEntry>,
}

/// Derived status of a device in the membership registry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipDeviceStatus {
    /// Device is admitted and not revoked.
    Active,
    /// Device was revoked; this ID can never be reactivated.
    Revoked,
}

/// Rebuildable device-registry projection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MembershipDeviceRecord {
    /// Stable non-reusable device ID.
    pub device_id: Vec<u8>,
    /// Bound P-256 public key.
    pub public_key: [u8; 65],
    /// Current derived role.
    pub role: MembershipRole,
    /// Advertised protocol capabilities.
    pub capabilities: u64,
    /// Active or permanently revoked.
    pub status: MembershipDeviceStatus,
    /// Event that admitted or created this device.
    pub admission_event_id: [u8; 32],
    /// Revocation event, when revoked.
    pub revocation_event_id: Option<[u8; 32]>,
}

/// Complete deterministic result for one bounded membership history.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MembershipEvaluation {
    /// Accepted immutable events in deterministic causal order.
    pub accepted_event_ids: Vec<[u8; 32]>,
    /// Events waiting for missing or unresolved causal dependencies.
    pub pending_events: Vec<PendingMembershipEvent>,
    /// Events rejected by scope, trust, authorization or transition validation.
    pub rejected_events: Vec<EvaluatedRejectedMembershipEvent>,
    /// Events preserved as disputed evidence.
    pub disputed_events: Vec<DisputedMembershipEvent>,
    /// Actor-chain equivocations; no fork branch is selected.
    pub actor_chain_forks: Vec<crate::ForkedMembershipDependency>,
    /// Concurrent administrator-set forks and their common ancestor.
    pub administrator_forks: Vec<AdministratorMembershipFork>,
    /// Rebuildable registry derived only from accepted events.
    pub registry: Vec<MembershipDeviceRecord>,
    /// Current recovery public key, if Genesis and recovery rotation are valid.
    pub recovery_public_key: Option<[u8; 65]>,
    /// Digest of accepted event IDs in canonical causal order.
    pub frontier_digest: [u8; 32],
}

/// Errors that prevent evaluation from producing a trustworthy starting point.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipEvaluationError {
    /// Structural analysis could not safely index the supplied batch.
    Structural(MembershipLedgerError),
    /// No Genesis event is present; the anchor cannot be bootstrapped from peers.
    MissingGenesis,
    /// More than one Genesis event is present for the anchored scope.
    MultipleGenesis,
}

/// Evaluate an unordered membership history against an independent Genesis anchor.
///
/// The evaluator never treats the structural analyzer's event-ID tie-break as an
/// authorization order. Every event is verified against a state reconstructed only
/// from the events in its own causal past. Concurrent admissions to distinct device
/// IDs can coexist. Concurrent administrator-set changes freeze their branches;
/// same-device revocation takes precedence over a concurrent role/admission change.
pub fn evaluate_membership_history(
    events: &[MembershipEvent],
    anchor: &TrustedGenesisAnchor,
) -> Result<MembershipEvaluation, MembershipEvaluationError> {
    let analysis =
        analyze_membership_history(events).map_err(MembershipEvaluationError::Structural)?;
    let mut event_by_id = BTreeMap::<[u8; 32], &MembershipEvent>::new();
    let mut actor_sequences = BTreeMap::<(Vec<u8>, u64), Vec<[u8; 32]>>::new();
    for event in events {
        let id = *event.event_id();
        event_by_id.entry(id).or_insert(event);
        actor_sequences
            .entry((event.draft().actor_device_id.clone(), event.draft().actor_sequence))
            .or_default()
            .push(id);
    }
    for ids in actor_sequences.values_mut() {
        ids.sort_unstable();
        ids.dedup();
    }

    let genesis_ids = events
        .iter()
        .filter(|event| event.draft().kind == MembershipEventKind::Genesis)
        .map(|event| *event.event_id())
        .collect::<BTreeSet<_>>();
    if genesis_ids.is_empty() {
        return Err(MembershipEvaluationError::MissingGenesis);
    }
    if genesis_ids.len() != 1 {
        return Err(MembershipEvaluationError::MultipleGenesis);
    }
    let genesis_id = *genesis_ids.iter().next().expect("one genesis checked");

    let ready = analysis
        .structurally_ready_event_ids
        .iter()
        .copied()
        .collect::<BTreeSet<_>>();
    let structural_rejected = analysis
        .rejected_events
        .iter()
        .map(|entry| (entry.event_id, entry.reason))
        .collect::<BTreeMap<_, _>>();

    // Build each event's transitive causal past. Structural readiness guarantees
    // every direct dependency is present and has a unique actor sequence.
    let mut ancestors = BTreeMap::<[u8; 32], BTreeSet<[u8; 32]>>::new();
    for id in &analysis.structurally_ready_event_ids {
        let event = event_by_id[id];
        let mut past = BTreeSet::new();
        let mut direct = Vec::new();
        for frontier in &event.draft().causal_frontier {
            let key = (frontier.device_id.clone(), frontier.sequence);
            if let Some(ids) = actor_sequences.get(&key) {
                if ids.len() == 1 {
                    direct.push(ids[0]);
                }
            }
        }
        if let Some(previous) = event.draft().previous_actor_event_id {
            direct.push(previous);
        }
        for dependency in direct {
            past.insert(dependency);
            if let Some(parent_past) = ancestors.get(&dependency) {
                past.extend(parent_past.iter().copied());
            }
        }
        ancestors.insert(*id, past);
    }

    let mut status = BTreeMap::<[u8; 32], EventState>::new();
    let mut pending_events = Vec::new();
    let mut rejected_events = Vec::new();
    let mut accepted_order = Vec::new();

    for (id, _reason) in &structural_rejected {
        status.insert(*id, EventState::Rejected);
        rejected_events.push(EvaluatedRejectedMembershipEvent {
            event_id: *id,
            reason: MembershipRejectionReason::InvalidCausalHistory,
        });
    }
    for id in &analysis.pending_event_ids {
        status.insert(*id, EventState::Pending);
        let missing = analysis
            .missing_dependencies
            .iter()
            .filter(|(event_id, _)| event_id == id)
            .cloned()
            .collect::<Vec<_>>();
        let reason = if !missing.is_empty() {
            MembershipPendingReason::MissingDependency
        } else if analysis
            .actor_chain_forks
            .iter()
            .any(|fork| fork.conflicting_event_ids.contains(id))
        {
            MembershipPendingReason::ActorChainFork
        } else {
            MembershipPendingReason::InvalidDependency
        };
        pending_events.push(PendingMembershipEvent {
            event_id: *id,
            reason,
            missing_dependencies: missing,
        });
    }

    for id in &analysis.structurally_ready_event_ids {
        let event = event_by_id[id];
        let draft = event.draft();

        if draft.workspace_id != anchor.workspace_id()
            || draft.establishment_id != anchor.establishment_id()
        {
            status.insert(*id, EventState::Rejected);
            rejected_events.push(EvaluatedRejectedMembershipEvent {
                event_id: *id,
                reason: MembershipRejectionReason::ScopeMismatch,
            });
            continue;
        }

        if *id == genesis_id {
            match event.verify_trusted_genesis(anchor) {
                Ok(_) => {
                    status.insert(*id, EventState::Accepted);
                    accepted_order.push(*id);
                }
                Err(_) => {
                    status.insert(*id, EventState::Rejected);
                    rejected_events.push(EvaluatedRejectedMembershipEvent {
                        event_id: *id,
                        reason: MembershipRejectionReason::UntrustedGenesis,
                    });
                }
            }
            continue;
        }

        let Some(past) = ancestors.get(id) else {
            status.insert(*id, EventState::Pending);
            pending_events.push(pending(*id, MembershipPendingReason::InvalidDependency));
            continue;
        };
        if !past.contains(&genesis_id) {
            status.insert(*id, EventState::Rejected);
            rejected_events.push(EvaluatedRejectedMembershipEvent {
                event_id: *id,
                reason: MembershipRejectionReason::InvalidCausalHistory,
            });
            continue;
        }
        if past.iter().any(|dependency| {
            !matches!(status.get(dependency), Some(EventState::Accepted))
        }) {
            status.insert(*id, EventState::Pending);
            pending_events.push(pending(*id, MembershipPendingReason::InvalidDependency));
            continue;
        }

        let snapshot_ids = accepted_order
            .iter()
            .filter(|dependency| past.contains(*dependency))
            .copied()
            .collect::<Vec<_>>();
        let snapshot = match derive_state(
            &snapshot_ids,
            &event_by_id,
            &ancestors,
            anchor,
        ) {
            Ok(snapshot) => snapshot,
            Err(StateDerivationError::AdministratorFork) => {
                status.insert(*id, EventState::Pending);
                pending_events.push(pending(
                    *id,
                    MembershipPendingReason::AdministratorGovernanceFrozen,
                ));
                continue;
            }
            Err(StateDerivationError::DeviceConflict) => {
                status.insert(*id, EventState::Pending);
                pending_events.push(pending(
                    *id,
                    MembershipPendingReason::DeviceStateConflict,
                ));
                continue;
            }
            Err(StateDerivationError::InvalidTransition) => {
                status.insert(*id, EventState::Pending);
                pending_events.push(pending(*id, MembershipPendingReason::InvalidDependency));
                continue;
            }
        };

        let Some(actor) = snapshot.devices.get(&draft.actor_device_id) else {
            status.insert(*id, EventState::Rejected);
            rejected_events.push(EvaluatedRejectedMembershipEvent {
                event_id: *id,
                reason: MembershipRejectionReason::ActorNotAdministrator,
            });
            continue;
        };
        if actor.status != MembershipDeviceStatus::Active
            || actor.role != MembershipRole::Administrator
        {
            status.insert(*id, EventState::Rejected);
            rejected_events.push(EvaluatedRejectedMembershipEvent {
                event_id: *id,
                reason: MembershipRejectionReason::ActorNotAdministrator,
            });
            continue;
        }

        let admin_keys = snapshot.admin_keys();
        if let Err(error) = event.verify_signatures(&admin_keys) {
            status.insert(*id, EventState::Rejected);
            rejected_events.push(EvaluatedRejectedMembershipEvent {
                event_id: *id,
                reason: MembershipRejectionReason::SignatureFailure(error),
            });
            continue;
        }

        let mut next = snapshot;
        if apply_event(&mut next, event).is_err() {
            status.insert(*id, EventState::Rejected);
            rejected_events.push(EvaluatedRejectedMembershipEvent {
                event_id: *id,
                reason: MembershipRejectionReason::InvalidTransition,
            });
            continue;
        }
        status.insert(*id, EventState::Accepted);
        accepted_order.push(*id);
    }

    // Governance branches are valid independently at their own frontiers, but
    // cannot both become the globally selected administrator set.
    let governance_ids = accepted_order
        .iter()
        .filter(|id| is_governance_event(event_by_id[id].draft().kind))
        .copied()
        .collect::<Vec<_>>();
    let mut administrator_forks = Vec::new();
    let mut frozen_roots = BTreeSet::new();
    for (index, left) in governance_ids.iter().enumerate() {
        for right in governance_ids.iter().skip(index + 1) {
            if is_concurrent(*left, *right, &ancestors) {
                frozen_roots.insert(*left);
                frozen_roots.insert(*right);
                let common = common_ancestor_frontier(*left, *right, &ancestors, &event_by_id);
                let mut conflicting_event_ids = alloc::vec![*left, *right];
                conflicting_event_ids.sort_unstable();
                administrator_forks.push(AdministratorMembershipFork {
                    conflicting_event_ids,
                    common_ancestor_frontier: common,
                });
            }
        }
    }
    administrator_forks.sort_by(|left, right| {
        left.conflicting_event_ids.cmp(&right.conflicting_event_ids)
    });
    administrator_forks.dedup_by(|left, right| {
        left.conflicting_event_ids == right.conflicting_event_ids
    });

    let mut disputed_events = Vec::new();
    let accepted_before_conflict = accepted_order.clone();
    let mut disputed_roots = BTreeSet::new();
    for (index, left) in accepted_before_conflict.iter().enumerate() {
        let left_event = event_by_id[left];
        for right in accepted_before_conflict.iter().skip(index + 1) {
            let right_event = event_by_id[right];
            if left_event.draft().target_device_id != right_event.draft().target_device_id
                || !is_concurrent(*left, *right, &ancestors)
            {
                continue;
            }
            let left_kind = left_event.draft().kind;
            let right_kind = right_event.draft().kind;
            let left_revoke = left_kind == MembershipEventKind::RevokeDevice;
            let right_revoke = right_kind == MembershipEventKind::RevokeDevice;
            if left_revoke && is_device_mutation(right_kind) {
                disputed_roots.insert(*right);
                disputed_events.push(DisputedMembershipEvent {
                    event_id: *right,
                    target_device_id: right_event.draft().target_device_id.clone(),
                    conflicting_event_ids: sorted_pair(*left, *right),
                });
            } else if right_revoke && is_device_mutation(left_kind) {
                disputed_roots.insert(*left);
                disputed_events.push(DisputedMembershipEvent {
                    event_id: *left,
                    target_device_id: left_event.draft().target_device_id.clone(),
                    conflicting_event_ids: sorted_pair(*left, *right),
                });
            } else if is_device_mutation(left_kind) && is_device_mutation(right_kind) {
                if left_kind == MembershipEventKind::AdmitDevice
                    || right_kind == MembershipEventKind::AdmitDevice
                    || left_event.draft().role != right_event.draft().role
                    || left_kind != right_kind
                {
                    disputed_roots.insert(*left);
                    disputed_roots.insert(*right);
                    disputed_events.push(DisputedMembershipEvent {
                        event_id: *left,
                        target_device_id: left_event.draft().target_device_id.clone(),
                        conflicting_event_ids: sorted_pair(*left, *right),
                    });
                    disputed_events.push(DisputedMembershipEvent {
                        event_id: *right,
                        target_device_id: right_event.draft().target_device_id.clone(),
                        conflicting_event_ids: sorted_pair(*left, *right),
                    });
                }
            }
        }
    }

    // A governance fork freezes both branches and every descendant. A disputed
    // device mutation also blocks descendants until an explicit future adjudication.
    let mut frozen_or_disputed = frozen_roots.clone();
    frozen_or_disputed.extend(disputed_roots.iter().copied());
    for id in &accepted_before_conflict {
        let past = ancestors.get(id);
        if frozen_roots.iter().any(|root| past.is_some_and(|set| set.contains(root))) {
            frozen_or_disputed.insert(*id);
        }
        if disputed_roots.iter().any(|root| past.is_some_and(|set| set.contains(root))) {
            frozen_or_disputed.insert(*id);
        }
    }
    accepted_order.retain(|id| !frozen_or_disputed.contains(id));
    for id in &frozen_roots {
        status.insert(*id, EventState::Frozen);
        pending_events.push(pending(
            *id,
            MembershipPendingReason::AdministratorGovernanceFrozen,
        ));
    }
    for id in &disputed_roots {
        status.insert(*id, EventState::Disputed);
    }
    for id in frozen_or_disputed.difference(&frozen_roots).filter(|id| !disputed_roots.contains(*id)) {
        status.insert(*id, EventState::Pending);
        pending_events.push(pending(*id, MembershipPendingReason::InvalidDependency));
    }

    let final_state = derive_state(&accepted_order, &event_by_id, &ancestors, anchor)
        .unwrap_or_else(|_| MembershipState::empty());
    let mut hasher = Blake2s256::new();
    hasher.update(b"APPMEMB1-ACCEPTED-FRONTIER");
    for id in &accepted_order {
        hasher.update(id);
    }
    let digest: [u8; 32] = hasher.finalize().into();

    pending_events.sort_by_key(|entry| entry.event_id);
    pending_events.dedup_by(|left, right| left.event_id == right.event_id);
    rejected_events.sort_by_key(|entry| entry.event_id);
    rejected_events.dedup_by_key(|entry| entry.event_id);
    disputed_events.sort_by(|left, right| {
        left.event_id.cmp(&right.event_id).then(left.conflicting_event_ids.cmp(&right.conflicting_event_ids))
    });
    disputed_events.dedup_by(|left, right| {
        left.event_id == right.event_id && left.conflicting_event_ids == right.conflicting_event_ids
    });

    Ok(MembershipEvaluation {
        accepted_event_ids: accepted_order,
        pending_events,
        rejected_events,
        disputed_events,
        actor_chain_forks: analysis.actor_chain_forks,
        administrator_forks,
        registry: final_state.devices.into_values().collect(),
        recovery_public_key: final_state.recovery_public_key,
        frontier_digest: digest,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EventState {
    Accepted,
    Pending,
    Rejected,
    Disputed,
    Frozen,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StateDerivationError {
    AdministratorFork,
    DeviceConflict,
    InvalidTransition,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct MembershipState {
    devices: BTreeMap<Vec<u8>, MembershipDeviceRecord>,
    recovery_public_key: Option<[u8; 65]>,
}

impl MembershipState {
    fn empty() -> Self {
        Self {
            devices: BTreeMap::new(),
            recovery_public_key: None,
        }
    }

    fn admin_keys(&self) -> Vec<TrustedMembershipKey> {
        self.devices
            .values()
            .filter(|device| {
                device.status == MembershipDeviceStatus::Active
                    && device.role == MembershipRole::Administrator
            })
            .map(|device| TrustedMembershipKey {
                device_id: device.device_id.clone(),
                public_key: device.public_key,
            })
            .collect()
    }
}

fn derive_state(
    ids: &[[u8; 32]],
    event_by_id: &BTreeMap<[u8; 32], &MembershipEvent>,
    ancestors: &BTreeMap<[u8; 32], BTreeSet<[u8; 32]>>,
    anchor: &TrustedGenesisAnchor,
) -> Result<MembershipState, StateDerivationError> {
    if ids.is_empty() {
        return Err(StateDerivationError::InvalidTransition);
    }
    let mut state = MembershipState::empty();
    let mut governance = Vec::new();
    for id in ids {
        if is_governance_event(event_by_id[id].draft().kind) {
            governance.push(*id);
        }
    }
    for (index, left) in governance.iter().enumerate() {
        for right in governance.iter().skip(index + 1) {
            if is_concurrent(*left, *right, ancestors) {
                return Err(StateDerivationError::AdministratorFork);
            }
        }
    }

    let mut skipped = BTreeSet::new();
    for (index, left) in ids.iter().enumerate() {
        let left_event = event_by_id[left];
        for right in ids.iter().skip(index + 1) {
            let right_event = event_by_id[right];
            if left_event.draft().target_device_id != right_event.draft().target_device_id
                || !is_concurrent(*left, *right, ancestors)
            {
                continue;
            }
            let left_kind = left_event.draft().kind;
            let right_kind = right_event.draft().kind;
            if left_kind == MembershipEventKind::RevokeDevice && is_device_mutation(right_kind) {
                skipped.insert(*right);
            } else if right_kind == MembershipEventKind::RevokeDevice
                && is_device_mutation(left_kind)
            {
                skipped.insert(*left);
            } else if is_device_mutation(left_kind) && is_device_mutation(right_kind) {
                if left_kind == MembershipEventKind::AdmitDevice
                    || right_kind == MembershipEventKind::AdmitDevice
                    || left_event.draft().role != right_event.draft().role
                    || left_kind != right_kind
                {
                    return Err(StateDerivationError::DeviceConflict);
                }
                skipped.insert(*right);
            }
        }
    }

    for id in ids {
        if skipped.contains(id) {
            continue;
        }
        let event = event_by_id[id];
        if event.draft().kind == MembershipEventKind::Genesis {
            if event.verify_trusted_genesis(anchor).is_err() {
                return Err(StateDerivationError::InvalidTransition);
            }
        }
        apply_event(&mut state, event).map_err(|_| StateDerivationError::InvalidTransition)?;
    }
    Ok(state)
}

fn apply_event(
    state: &mut MembershipState,
    event: &MembershipEvent,
) -> Result<(), ()> {
    let draft = event.draft();
    match draft.kind {
        MembershipEventKind::Genesis | MembershipEventKind::AdmitDevice => {
            if state.devices.contains_key(&draft.target_device_id) {
                return Err(());
            }
            let public_key = draft.target_public_key.ok_or(())?;
            if state.devices.values().any(|device| device.public_key == public_key) {
                return Err(());
            }
            state.devices.insert(
                draft.target_device_id.clone(),
                MembershipDeviceRecord {
                    device_id: draft.target_device_id.clone(),
                    public_key,
                    role: draft.role.ok_or(())?,
                    capabilities: draft.capabilities,
                    status: MembershipDeviceStatus::Active,
                    admission_event_id: *event.event_id(),
                    revocation_event_id: None,
                },
            );
            if draft.kind == MembershipEventKind::Genesis {
                state.recovery_public_key = draft.recovery_public_key;
            }
        }
        MembershipEventKind::RevokeDevice => {
            let device = state.devices.get_mut(&draft.target_device_id).ok_or(())?;
            if device.status != MembershipDeviceStatus::Active
                || device.role == MembershipRole::Administrator
            {
                return Err(());
            }
            device.status = MembershipDeviceStatus::Revoked;
            device.revocation_event_id = Some(*event.event_id());
        }
        MembershipEventKind::ChangeRole => {
            let device = state.devices.get_mut(&draft.target_device_id).ok_or(())?;
            if device.status != MembershipDeviceStatus::Active
                || device.role == MembershipRole::Administrator
            {
                return Err(());
            }
            device.role = draft.role.ok_or(())?;
        }
        MembershipEventKind::AddAdmin => {
            let device = state.devices.get_mut(&draft.target_device_id).ok_or(())?;
            if device.status != MembershipDeviceStatus::Active
                || device.role == MembershipRole::Administrator
                || Some(device.public_key) != draft.target_public_key
            {
                return Err(());
            }
            device.role = MembershipRole::Administrator;
        }
        MembershipEventKind::RemoveAdmin => {
            let device = state.devices.get_mut(&draft.target_device_id).ok_or(())?;
            if device.status != MembershipDeviceStatus::Active
                || device.role != MembershipRole::Administrator
            {
                return Err(());
            }
            device.role = MembershipRole::Operator;
        }
        MembershipEventKind::RotateRecovery => {
            state.recovery_public_key = draft.recovery_public_key;
        }
    }
    Ok(())
}

fn is_governance_event(kind: MembershipEventKind) -> bool {
    matches!(
        kind,
        MembershipEventKind::AddAdmin
            | MembershipEventKind::RemoveAdmin
            | MembershipEventKind::RotateRecovery
    )
}

fn is_device_mutation(kind: MembershipEventKind) -> bool {
    matches!(
        kind,
        MembershipEventKind::AdmitDevice
            | MembershipEventKind::ChangeRole
            | MembershipEventKind::AddAdmin
    )
}

fn is_concurrent(
    left: [u8; 32],
    right: [u8; 32],
    ancestors: &BTreeMap<[u8; 32], BTreeSet<[u8; 32]>>,
) -> bool {
    !ancestors.get(&left).is_some_and(|set| set.contains(&right))
        && !ancestors.get(&right).is_some_and(|set| set.contains(&left))
}

fn common_ancestor_frontier(
    left: [u8; 32],
    right: [u8; 32],
    ancestors: &BTreeMap<[u8; 32], BTreeSet<[u8; 32]>>,
    events: &BTreeMap<[u8; 32], &MembershipEvent>,
) -> Vec<MembershipFrontierEntry> {
    let Some(left_past) = ancestors.get(&left) else {
        return Vec::new();
    };
    let Some(right_past) = ancestors.get(&right) else {
        return Vec::new();
    };
    let mut frontier = BTreeMap::<Vec<u8>, u64>::new();
    for id in left_past.intersection(right_past) {
        if let Some(event) = events.get(id) {
            let draft = event.draft();
            frontier
                .entry(draft.actor_device_id.clone())
                .and_modify(|sequence| *sequence = (*sequence).max(draft.actor_sequence))
                .or_insert(draft.actor_sequence);
        }
    }
    frontier
        .into_iter()
        .map(|(device_id, sequence)| MembershipFrontierEntry {
            device_id,
            sequence,
        })
        .collect()
}

fn sorted_pair(left: [u8; 32], right: [u8; 32]) -> Vec<[u8; 32]> {
    let mut pair = alloc::vec![left, right];
    pair.sort_unstable();
    pair
}

fn pending(
    event_id: [u8; 32],
    reason: MembershipPendingReason,
) -> PendingMembershipEvent {
    PendingMembershipEvent {
        event_id,
        reason,
        missing_dependencies: Vec::new(),
    }
}
