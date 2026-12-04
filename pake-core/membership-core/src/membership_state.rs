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
    TrustedMembershipKey, MAX_MEMBERSHIP_LEDGER_EVENTS,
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
    /// Maximal accepted actor/sequence frontier, sorted by device ID.
    pub causal_frontier: Vec<MembershipFrontierEntry>,
    /// Digest of the canonical causal frontier vector.
    pub frontier_digest: [u8; 32],
}

/// Errors that prevent evaluation from producing a trustworthy starting point.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipEvaluationError {
    /// Structural analysis could not safely index the supplied batch.
    Structural(MembershipLedgerError),
    /// A structurally ready event had an absent or forward causal dependency.
    InvalidCausalGraph,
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
    if events.len() > MAX_MEMBERSHIP_LEDGER_EVENTS {
        return Err(MembershipEvaluationError::Structural(
            MembershipLedgerError::TooManyEvents,
        ));
    }
    // Isolate the establishment before structural analysis. An out-of-scope event
    // must not be able to fork an in-scope actor sequence and deny membership progress.
    let scoped_events = events
        .iter()
        .filter(|event| {
            event.draft().workspace_id == anchor.workspace_id()
                && event.draft().establishment_id == anchor.establishment_id()
        })
        .cloned()
        .collect::<Vec<_>>();
    let analysis = analyze_membership_history(&scoped_events)
        .map_err(MembershipEvaluationError::Structural)?;
    let mut event_by_id = BTreeMap::<[u8; 32], &MembershipEvent>::new();
    let mut actor_sequences = BTreeMap::<(Vec<u8>, u64), Vec<[u8; 32]>>::new();
    for event in &scoped_events {
        let id = *event.event_id();
        event_by_id.entry(id).or_insert(event);
        actor_sequences
            .entry((
                event.draft().actor_device_id.clone(),
                event.draft().actor_sequence,
            ))
            .or_default()
            .push(id);
    }
    for ids in actor_sequences.values_mut() {
        ids.sort_unstable();
        ids.dedup();
    }

    let genesis_ids = scoped_events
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
    let genesis_id = match genesis_ids.iter().next() {
        Some(id) => *id,
        None => return Err(MembershipEvaluationError::MissingGenesis),
    };

    let structural_rejected = analysis
        .rejected_events
        .iter()
        .map(|entry| (entry.event_id, entry.reason))
        .collect::<BTreeMap<_, _>>();

    // Store transitive ancestry as a compact bitset matrix. A BTreeSet per event
    // would grow quadratically in node allocations for a long linear history.
    let causal_graph = CausalGraph::build(
        &analysis.structurally_ready_event_ids,
        &event_by_id,
        &actor_sequences,
    )?;

    let mut status = BTreeMap::<[u8; 32], EventState>::new();
    let mut pending_events = Vec::new();
    let mut rejected_events = events
        .iter()
        .filter(|event| {
            event.draft().workspace_id != anchor.workspace_id()
                || event.draft().establishment_id != anchor.establishment_id()
        })
        .map(|event| EvaluatedRejectedMembershipEvent {
            event_id: *event.event_id(),
            reason: MembershipRejectionReason::ScopeMismatch,
        })
        .collect::<Vec<_>>();
    let mut accepted_order = Vec::new();

    for id in structural_rejected.keys() {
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

        if !causal_graph.is_ancestor(genesis_id, *id) {
            status.insert(*id, EventState::Rejected);
            rejected_events.push(EvaluatedRejectedMembershipEvent {
                event_id: *id,
                reason: MembershipRejectionReason::InvalidCausalHistory,
            });
            continue;
        }
        let past_ids = causal_graph.ancestor_ids(*id);
        if past_ids
            .iter()
            .any(|dependency| !matches!(status.get(dependency), Some(EventState::Accepted)))
        {
            status.insert(*id, EventState::Pending);
            pending_events.push(pending(*id, MembershipPendingReason::InvalidDependency));
            continue;
        }

        let snapshot_ids = accepted_order
            .iter()
            .filter(|dependency| causal_graph.is_ancestor(**dependency, *id))
            .copied()
            .collect::<Vec<_>>();
        let snapshot = match derive_state(&snapshot_ids, &event_by_id) {
            Ok(snapshot) => snapshot,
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
        .filter(|id| is_governance_event(event_by_id[*id].draft().kind))
        .copied()
        .collect::<Vec<_>>();
    let mut administrator_forks = Vec::new();
    let mut frozen_roots = BTreeSet::new();
    for (index, left) in governance_ids.iter().enumerate() {
        for right in governance_ids.iter().skip(index + 1) {
            if causal_graph.is_concurrent(*left, *right) {
                frozen_roots.insert(*left);
                frozen_roots.insert(*right);
                let common = common_ancestor_frontier(*left, *right, &causal_graph, &event_by_id);
                let mut conflicting_event_ids = alloc::vec![*left, *right];
                conflicting_event_ids.sort_unstable();
                administrator_forks.push(AdministratorMembershipFork {
                    conflicting_event_ids,
                    common_ancestor_frontier: common,
                });
            }
        }
    }
    administrator_forks
        .sort_by(|left, right| left.conflicting_event_ids.cmp(&right.conflicting_event_ids));
    administrator_forks
        .dedup_by(|left, right| left.conflicting_event_ids == right.conflicting_event_ids);

    let mut disputed_events = Vec::new();
    let accepted_before_conflict = accepted_order.clone();
    let mut disputed_roots = BTreeSet::new();
    for (index, left) in accepted_before_conflict.iter().enumerate() {
        let left_event = event_by_id[left];
        for right in accepted_before_conflict.iter().skip(index + 1) {
            let right_event = event_by_id[right];
            if left_event.draft().target_device_id != right_event.draft().target_device_id
                || !causal_graph.is_concurrent(*left, *right)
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
            } else if is_device_mutation(left_kind)
                && is_device_mutation(right_kind)
                && (left_kind == MembershipEventKind::AdmitDevice
                    || right_kind == MembershipEventKind::AdmitDevice
                    || left_event.draft().role != right_event.draft().role
                    || left_kind != right_kind)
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

    // A device concurrently removed from the administrator set cannot have
    // its independent branch accepted merely because its own frontier is stale.
    for removal_id in &accepted_before_conflict {
        let removal = event_by_id[removal_id];
        if removal.draft().kind != MembershipEventKind::RemoveAdmin {
            continue;
        }
        for event_id in &accepted_before_conflict {
            if event_id == removal_id {
                continue;
            }
            let candidate = event_by_id[event_id];
            if candidate.draft().actor_device_id == removal.draft().target_device_id
                && !is_governance_event(candidate.draft().kind)
                && causal_graph.is_concurrent(*removal_id, *event_id)
            {
                disputed_roots.insert(*event_id);
                disputed_events.push(DisputedMembershipEvent {
                    event_id: *event_id,
                    target_device_id: removal.draft().target_device_id.clone(),
                    conflicting_event_ids: sorted_pair(*removal_id, *event_id),
                });
            }
        }
    }

    // A governance fork freezes both branches and every descendant. A disputed
    // device mutation also blocks descendants until an explicit future adjudication.
    let mut frozen_descendants = BTreeSet::new();
    let mut disputed_descendants = BTreeSet::new();
    for id in &analysis.structurally_ready_event_ids {
        if frozen_roots
            .iter()
            .any(|root| causal_graph.is_ancestor(*root, *id))
        {
            frozen_descendants.insert(*id);
        }
        if disputed_roots
            .iter()
            .any(|root| causal_graph.is_ancestor(*root, *id))
        {
            disputed_descendants.insert(*id);
        }
    }
    let mut frozen_or_disputed = frozen_roots.clone();
    frozen_or_disputed.extend(disputed_roots.iter().copied());
    frozen_or_disputed.extend(frozen_descendants.iter().copied());
    frozen_or_disputed.extend(disputed_descendants.iter().copied());
    accepted_order.retain(|id| !frozen_or_disputed.contains(id));
    // A branch-dependent event cannot be permanently rejected based on one
    // arbitrary replay of an ambiguous historical administrator/device state.
    rejected_events.retain(|event| !frozen_or_disputed.contains(&event.event_id));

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
    for id in frozen_descendants.difference(&frozen_roots) {
        if !disputed_roots.contains(id) {
            status.insert(*id, EventState::Pending);
            pending_events.push(pending(
                *id,
                MembershipPendingReason::AdministratorGovernanceFrozen,
            ));
        }
    }
    for id in disputed_descendants.difference(&disputed_roots) {
        if !frozen_roots.contains(id) && !frozen_descendants.contains(id) {
            status.insert(*id, EventState::Pending);
            pending_events.push(pending(*id, MembershipPendingReason::DeviceStateConflict));
        }
    }

    let final_state =
        derive_state(&accepted_order, &event_by_id).unwrap_or_else(|_| MembershipState::empty());
    let mut frontier_by_device = BTreeMap::<Vec<u8>, u64>::new();
    for id in &accepted_order {
        let draft = event_by_id[id].draft();
        frontier_by_device
            .entry(draft.actor_device_id.clone())
            .and_modify(|sequence| *sequence = (*sequence).max(draft.actor_sequence))
            .or_insert(draft.actor_sequence);
    }
    let causal_frontier = frontier_by_device
        .into_iter()
        .map(|(device_id, sequence)| MembershipFrontierEntry {
            device_id,
            sequence,
        })
        .collect::<Vec<_>>();
    let mut hasher = Blake2s256::new();
    hasher.update(b"APPMEMB1-CAUSAL-FRONTIER");
    for entry in &causal_frontier {
        hasher.update((entry.device_id.len() as u16).to_be_bytes());
        hasher.update(&entry.device_id);
        hasher.update(entry.sequence.to_be_bytes());
    }
    let digest: [u8; 32] = hasher.finalize().into();

    pending_events.sort_by_key(|entry| entry.event_id);
    pending_events.dedup_by(|left, right| left.event_id == right.event_id);
    rejected_events.sort_by_key(|entry| entry.event_id);
    rejected_events.dedup_by_key(|entry| entry.event_id);
    disputed_events.sort_by(|left, right| {
        left.event_id
            .cmp(&right.event_id)
            .then(left.conflicting_event_ids.cmp(&right.conflicting_event_ids))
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
        causal_frontier,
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
) -> Result<MembershipState, StateDerivationError> {
    if ids.is_empty() {
        return Err(StateDerivationError::InvalidTransition);
    }
    let mut state = MembershipState::empty();
    for id in ids {
        let event = event_by_id[id];
        // Concurrent revocations of the same target are idempotent. A sequential
        // duplicate revocation is rejected when that event is evaluated against
        // its own frontier, so only independently accepted concurrent copies reach
        // this replay path.
        if event.draft().kind == MembershipEventKind::RevokeDevice
            && state
                .devices
                .get(&event.draft().target_device_id)
                .is_some_and(|device| device.status == MembershipDeviceStatus::Revoked)
        {
            continue;
        }
        apply_event(&mut state, event).map_err(|_| StateDerivationError::InvalidTransition)?;
    }
    Ok(state)
}

fn apply_event(state: &mut MembershipState, event: &MembershipEvent) -> Result<(), ()> {
    let draft = event.draft();
    match draft.kind {
        MembershipEventKind::Genesis | MembershipEventKind::AdmitDevice => {
            if state.devices.contains_key(&draft.target_device_id) {
                return Err(());
            }
            let public_key = draft.target_public_key.ok_or(())?;
            if state
                .devices
                .values()
                .any(|device| device.public_key == public_key)
            {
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
            let recovery_key = draft.recovery_public_key.ok_or(())?;
            if state
                .devices
                .values()
                .any(|device| device.public_key == recovery_key)
            {
                return Err(());
            }
            state.recovery_public_key = Some(recovery_key);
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

#[derive(Clone, Debug)]
struct CausalGraph {
    ids: Vec<[u8; 32]>,
    index_by_id: BTreeMap<[u8; 32], usize>,
    ancestors: Vec<Vec<u64>>,
}

impl CausalGraph {
    fn build(
        ready_ids: &[[u8; 32]],
        events: &BTreeMap<[u8; 32], &MembershipEvent>,
        actor_sequences: &BTreeMap<(Vec<u8>, u64), Vec<[u8; 32]>>,
    ) -> Result<Self, MembershipEvaluationError> {
        let ids = ready_ids.to_vec();
        let index_by_id = ids
            .iter()
            .enumerate()
            .map(|(index, id)| (*id, index))
            .collect::<BTreeMap<_, _>>();
        let word_count = ids.len().div_ceil(64);
        let mut ancestors = alloc::vec![alloc::vec![0u64; word_count]; ids.len()];

        for (index, id) in ids.iter().enumerate() {
            let event = events
                .get(id)
                .ok_or(MembershipEvaluationError::InvalidCausalGraph)?;
            let mut direct_indices = Vec::new();
            for frontier in &event.draft().causal_frontier {
                let key = (frontier.device_id.clone(), frontier.sequence);
                let dependency_ids = actor_sequences
                    .get(&key)
                    .ok_or(MembershipEvaluationError::InvalidCausalGraph)?;
                if dependency_ids.len() != 1 {
                    return Err(MembershipEvaluationError::InvalidCausalGraph);
                }
                let dependency_index = *index_by_id
                    .get(&dependency_ids[0])
                    .ok_or(MembershipEvaluationError::InvalidCausalGraph)?;
                if dependency_index >= index {
                    return Err(MembershipEvaluationError::InvalidCausalGraph);
                }
                direct_indices.push(dependency_index);
            }
            if let Some(previous) = event.draft().previous_actor_event_id {
                let dependency_index = *index_by_id
                    .get(&previous)
                    .ok_or(MembershipEvaluationError::InvalidCausalGraph)?;
                if dependency_index >= index {
                    return Err(MembershipEvaluationError::InvalidCausalGraph);
                }
                direct_indices.push(dependency_index);
            }
            direct_indices.sort_unstable();
            direct_indices.dedup();
            for dependency_index in direct_indices {
                ancestors[index][dependency_index / 64] |= 1u64 << (dependency_index % 64);
                for word in 0..word_count {
                    ancestors[index][word] |= ancestors[dependency_index][word];
                }
            }
        }

        Ok(Self {
            ids,
            index_by_id,
            ancestors,
        })
    }

    fn is_ancestor(&self, ancestor: [u8; 32], descendant: [u8; 32]) -> bool {
        let (Some(ancestor_index), Some(descendant_index)) = (
            self.index_by_id.get(&ancestor),
            self.index_by_id.get(&descendant),
        ) else {
            return false;
        };
        self.ancestors[*descendant_index][*ancestor_index / 64] & (1u64 << (*ancestor_index % 64))
            != 0
    }

    fn is_concurrent(&self, left: [u8; 32], right: [u8; 32]) -> bool {
        !self.is_ancestor(left, right) && !self.is_ancestor(right, left)
    }

    fn ancestor_ids(&self, id: [u8; 32]) -> Vec<[u8; 32]> {
        let Some(index) = self.index_by_id.get(&id).copied() else {
            return Vec::new();
        };
        self.ancestor_indices_at(index)
            .into_iter()
            .map(|ancestor_index| self.ids[ancestor_index])
            .collect()
    }

    fn ancestor_indices_at(&self, index: usize) -> Vec<usize> {
        let mut result = Vec::new();
        for (word_index, word) in self.ancestors[index].iter().copied().enumerate() {
            let mut bits = word;
            while bits != 0 {
                let bit = bits.trailing_zeros() as usize;
                let ancestor_index = word_index * 64 + bit;
                if ancestor_index < self.ids.len() {
                    result.push(ancestor_index);
                }
                bits &= bits - 1;
            }
        }
        result
    }

    fn common_ancestor_indices(&self, left: [u8; 32], right: [u8; 32]) -> Vec<usize> {
        let (Some(left_index), Some(right_index)) =
            (self.index_by_id.get(&left), self.index_by_id.get(&right))
        else {
            return Vec::new();
        };
        let mut result = Vec::new();
        for (word_index, (left_word, right_word)) in self.ancestors[*left_index]
            .iter()
            .zip(self.ancestors[*right_index].iter())
            .enumerate()
        {
            let mut bits = *left_word & *right_word;
            while bits != 0 {
                let bit = bits.trailing_zeros() as usize;
                let ancestor_index = word_index * 64 + bit;
                if ancestor_index < self.ids.len() {
                    result.push(ancestor_index);
                }
                bits &= bits - 1;
            }
        }
        result
    }
}

fn common_ancestor_frontier(
    left: [u8; 32],
    right: [u8; 32],
    graph: &CausalGraph,
    events: &BTreeMap<[u8; 32], &MembershipEvent>,
) -> Vec<MembershipFrontierEntry> {
    let mut frontier = BTreeMap::<Vec<u8>, u64>::new();
    for index in graph.common_ancestor_indices(left, right) {
        if let Some(event) = events.get(&graph.ids[index]) {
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

fn pending(event_id: [u8; 32], reason: MembershipPendingReason) -> PendingMembershipEvent {
    PendingMembershipEvent {
        event_id,
        reason,
        missing_dependencies: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        membership_admin_set_digest, MembershipEventDraft, MEMBERSHIP_SUPPORTED_CAPABILITIES,
    };
    use p256::ecdsa::{signature::Signer, Signature, SigningKey};

    fn signing_key(seed: u8) -> SigningKey {
        SigningKey::from_slice(&[seed; 32]).unwrap()
    }

    fn public_key(key: &SigningKey) -> [u8; 65] {
        key.verifying_key()
            .to_sec1_point(false)
            .as_bytes()
            .try_into()
            .unwrap()
    }

    fn frontier(device: &[u8], sequence: u64) -> MembershipFrontierEntry {
        MembershipFrontierEntry {
            device_id: device.to_vec(),
            sequence,
        }
    }

    fn signed(event: MembershipEvent, signer_id: &[u8], key: &SigningKey) -> MembershipEvent {
        let signature: Signature = key.sign(&event.signing_bytes().unwrap());
        event
            .with_signature(signer_id.to_vec(), signature.to_bytes().into())
            .unwrap()
    }

    fn signed_by(mut event: MembershipEvent, signers: &[(&[u8], &SigningKey)]) -> MembershipEvent {
        for (signer_id, key) in signers {
            let signature: Signature = key.sign(&event.signing_bytes().unwrap());
            event = event
                .with_signature(signer_id.to_vec(), signature.to_bytes().into())
                .unwrap();
        }
        event
    }

    fn genesis() -> (
        MembershipEvent,
        TrustedGenesisAnchor,
        SigningKey,
        SigningKey,
    ) {
        let owner = signing_key(11);
        let recovery = signing_key(12);
        let owner_public = public_key(&owner);
        let recovery_public = public_key(&recovery);
        let admins = [TrustedMembershipKey {
            device_id: b"root".to_vec(),
            public_key: owner_public,
        }];
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::Genesis,
            workspace_id: b"workspace".to_vec(),
            establishment_id: b"hotel".to_vec(),
            actor_device_id: b"root".to_vec(),
            actor_sequence: 1,
            previous_actor_event_id: None,
            causal_frontier: Vec::new(),
            admin_set_digest: membership_admin_set_digest(&admins).unwrap(),
            target_device_id: b"root".to_vec(),
            target_public_key: Some(owner_public),
            recovery_public_key: Some(recovery_public),
            role: Some(MembershipRole::Administrator),
            capabilities: MEMBERSHIP_SUPPORTED_CAPABILITIES,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_000_000,
            reason: Vec::new(),
        };
        let event = MembershipEvent::from_draft(draft).unwrap();
        let event = signed(event, b"root", &owner);
        let proof: Signature = recovery.sign(&event.recovery_proof_bytes());
        let event = event.with_recovery_proof(proof.to_bytes().into()).unwrap();
        let anchor = TrustedGenesisAnchor::new(
            b"workspace".to_vec(),
            b"hotel".to_vec(),
            b"root".to_vec(),
            owner_public,
        )
        .unwrap();
        (event, anchor, owner, recovery)
    }

    fn admit(
        actor_sequence: u64,
        previous: Option<[u8; 32]>,
        target_id: &[u8],
        target_key: [u8; 65],
        target_signer: &SigningKey,
        admins: &[TrustedMembershipKey],
        actor_key: &SigningKey,
    ) -> MembershipEvent {
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::AdmitDevice,
            workspace_id: b"workspace".to_vec(),
            establishment_id: b"hotel".to_vec(),
            actor_device_id: b"root".to_vec(),
            actor_sequence,
            previous_actor_event_id: previous,
            causal_frontier: alloc::vec![frontier(b"root", actor_sequence - 1)],
            admin_set_digest: membership_admin_set_digest(admins).unwrap(),
            target_device_id: target_id.to_vec(),
            target_public_key: Some(target_key),
            recovery_public_key: None,
            role: Some(MembershipRole::Operator),
            capabilities: MEMBERSHIP_SUPPORTED_CAPABILITIES,
            pake_transcript_hash: Some([0xA1; 32]),
            issued_at_ms: 1_795_000_000_100 + actor_sequence,
            reason: Vec::new(),
        };
        let event = MembershipEvent::from_draft(draft).unwrap();
        let target_proof: Signature = target_signer.sign(&event.admission_proof_bytes().unwrap());
        let event = event
            .with_signature(target_id.to_vec(), target_proof.to_bytes().into())
            .unwrap();
        signed(event, b"root", actor_key)
    }

    struct AddAdminArgs<'a> {
        actor_id: &'a [u8],
        actor_sequence: u64,
        previous: Option<[u8; 32]>,
        frontier_entries: Vec<MembershipFrontierEntry>,
        target_id: &'a [u8],
        target_key: [u8; 65],
        admins: &'a [TrustedMembershipKey],
        signers: &'a [(&'a [u8], &'a SigningKey)],
    }

    fn add_admin(args: AddAdminArgs<'_>) -> MembershipEvent {
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::AddAdmin,
            workspace_id: b"workspace".to_vec(),
            establishment_id: b"hotel".to_vec(),
            actor_device_id: args.actor_id.to_vec(),
            actor_sequence: args.actor_sequence,
            previous_actor_event_id: args.previous,
            causal_frontier: args.frontier_entries,
            admin_set_digest: membership_admin_set_digest(args.admins).unwrap(),
            target_device_id: args.target_id.to_vec(),
            target_public_key: Some(args.target_key),
            recovery_public_key: None,
            role: Some(MembershipRole::Administrator),
            capabilities: MEMBERSHIP_SUPPORTED_CAPABILITIES,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_001_000 + args.actor_sequence,
            reason: Vec::new(),
        };
        let mut event = MembershipEvent::from_draft(draft).unwrap();
        for (signer_id, key) in args.signers {
            let signature: Signature = key.sign(&event.signing_bytes().unwrap());
            event = event
                .with_signature(signer_id.to_vec(), signature.to_bytes().into())
                .unwrap();
        }
        event
    }

    struct RoleChangeArgs<'a> {
        actor_id: &'a [u8],
        actor_sequence: u64,
        previous: Option<[u8; 32]>,
        frontier_entries: Vec<MembershipFrontierEntry>,
        target_id: &'a [u8],
        role: MembershipRole,
        admins: &'a [TrustedMembershipKey],
        signer: &'a SigningKey,
    }

    fn role_change(args: RoleChangeArgs<'_>) -> MembershipEvent {
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::ChangeRole,
            workspace_id: b"workspace".to_vec(),
            establishment_id: b"hotel".to_vec(),
            actor_device_id: args.actor_id.to_vec(),
            actor_sequence: args.actor_sequence,
            previous_actor_event_id: args.previous,
            causal_frontier: args.frontier_entries,
            admin_set_digest: membership_admin_set_digest(args.admins).unwrap(),
            target_device_id: args.target_id.to_vec(),
            target_public_key: None,
            recovery_public_key: None,
            role: Some(args.role),
            capabilities: 0,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_002_000 + args.actor_sequence,
            reason: Vec::new(),
        };
        signed(
            MembershipEvent::from_draft(draft).unwrap(),
            args.actor_id,
            args.signer,
        )
    }

    fn revoke(
        actor_sequence: u64,
        previous: [u8; 32],
        target_id: &[u8],
        admins: &[TrustedMembershipKey],
        signer: &SigningKey,
    ) -> MembershipEvent {
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::RevokeDevice,
            workspace_id: b"workspace".to_vec(),
            establishment_id: b"hotel".to_vec(),
            actor_device_id: b"root".to_vec(),
            actor_sequence,
            previous_actor_event_id: Some(previous),
            causal_frontier: alloc::vec![frontier(b"root", actor_sequence - 1)],
            admin_set_digest: membership_admin_set_digest(admins).unwrap(),
            target_device_id: target_id.to_vec(),
            target_public_key: None,
            recovery_public_key: None,
            role: None,
            capabilities: 0,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_003_000 + actor_sequence,
            reason: b"device retired".to_vec(),
        };
        signed(MembershipEvent::from_draft(draft).unwrap(), b"root", signer)
    }

    fn rotate_recovery(
        actor_sequence: u64,
        previous: [u8; 32],
        frontier_entries: Vec<MembershipFrontierEntry>,
        admins: &[TrustedMembershipKey],
        signers: &[(&[u8], &SigningKey)],
        recovery_public_key: [u8; 65],
        recovery_proof_signer: &SigningKey,
    ) -> MembershipEvent {
        let draft = MembershipEventDraft {
            kind: MembershipEventKind::RotateRecovery,
            workspace_id: b"workspace".to_vec(),
            establishment_id: b"hotel".to_vec(),
            actor_device_id: b"root".to_vec(),
            actor_sequence,
            previous_actor_event_id: Some(previous),
            causal_frontier: frontier_entries,
            admin_set_digest: membership_admin_set_digest(admins).unwrap(),
            target_device_id: b"recovery-rotation".to_vec(),
            target_public_key: None,
            recovery_public_key: Some(recovery_public_key),
            role: None,
            capabilities: 0,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_010_000 + actor_sequence,
            reason: b"rotate establishment recovery key".to_vec(),
        };
        let event = MembershipEvent::from_draft(draft).unwrap();
        let proof: Signature = recovery_proof_signer.sign(&event.recovery_proof_bytes());
        let mut event = event.with_recovery_proof(proof.to_bytes().into()).unwrap();
        for (signer_id, key) in signers {
            let signature: Signature = key.sign(&event.signing_bytes().unwrap());
            event = event
                .with_signature(signer_id.to_vec(), signature.to_bytes().into())
                .unwrap();
        }
        event
    }

    #[test]
    fn anchored_genesis_is_the_only_trust_root() {
        let (genesis, anchor, _, _) = genesis();
        let result = evaluate_membership_history(core::slice::from_ref(&genesis), &anchor).unwrap();
        assert_eq!(result.accepted_event_ids, alloc::vec![*genesis.event_id()]);
        assert_eq!(result.registry.len(), 1);
        assert_eq!(result.registry[0].device_id, b"root");
        assert_eq!(result.registry[0].role, MembershipRole::Administrator);
        assert!(result.rejected_events.is_empty());
    }

    #[test]
    fn out_of_scope_events_cannot_fork_an_establishment_actor_chain() {
        let (genesis, anchor, _, _) = genesis();
        let mut other_scope_draft = genesis.draft().clone();
        other_scope_draft.workspace_id = b"other-workspace".to_vec();
        let other_scope = MembershipEvent::from_draft(other_scope_draft).unwrap();

        let result =
            evaluate_membership_history(&[other_scope.clone(), genesis.clone()], &anchor).unwrap();
        assert_eq!(result.accepted_event_ids, alloc::vec![*genesis.event_id()]);
        assert!(result.rejected_events.iter().any(|event| {
            event.event_id == *other_scope.event_id()
                && event.reason == MembershipRejectionReason::ScopeMismatch
        }));
    }

    #[test]
    fn duplicate_event_id_with_different_signature_envelope_is_equivocation() {
        let (genesis, _, owner, _) = genesis();
        let mut alternate = MembershipEvent::from_draft(genesis.draft().clone()).unwrap();
        let signature: Signature = owner.sign(&alternate.signing_bytes().unwrap());
        alternate = alternate
            .with_signature(b"alternate-signer".to_vec(), signature.to_bytes().into())
            .unwrap();

        assert_eq!(genesis.event_id(), alternate.event_id());
        assert_eq!(
            analyze_membership_history(&[genesis, alternate]),
            Err(MembershipLedgerError::EventIdEquivocation)
        );
    }

    #[test]
    fn independent_admissions_to_distinct_devices_are_permutation_stable() {
        let (genesis, anchor, owner, _) = genesis();
        let device_b = signing_key(21);
        let device_x = signing_key(22);
        let device_y = signing_key(23);
        let root_admin = TrustedMembershipKey {
            device_id: b"root".to_vec(),
            public_key: public_key(&owner),
        };
        let admit_b = admit(
            2,
            Some(*genesis.event_id()),
            b"device-b",
            public_key(&device_b),
            &device_b,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let admit_x = admit(
            3,
            Some(*admit_b.event_id()),
            b"device-x",
            public_key(&device_x),
            &device_x,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let admit_y = admit(
            4,
            Some(*admit_x.event_id()),
            b"device-y",
            public_key(&device_y),
            &device_y,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let promote_b = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 5,
            previous: Some(*admit_y.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 4)],
            target_id: b"device-b",
            target_key: public_key(&device_b),
            admins: core::slice::from_ref(&root_admin),
            signers: &[(b"root", &owner)],
        });
        let admins = [
            root_admin.clone(),
            TrustedMembershipKey {
                device_id: b"device-b".to_vec(),
                public_key: public_key(&device_b),
            },
        ];
        let device_p = signing_key(24);
        let owner_admission = admit(
            6,
            Some(*promote_b.event_id()),
            b"device-p",
            public_key(&device_p),
            &device_p,
            &admins,
            &owner,
        );
        let device_q = signing_key(25);
        let second_admin_admission = {
            let draft = MembershipEventDraft {
                kind: MembershipEventKind::AdmitDevice,
                workspace_id: b"workspace".to_vec(),
                establishment_id: b"hotel".to_vec(),
                actor_device_id: b"device-b".to_vec(),
                actor_sequence: 1,
                previous_actor_event_id: None,
                causal_frontier: alloc::vec![frontier(b"root", 5)],
                admin_set_digest: membership_admin_set_digest(&admins).unwrap(),
                target_device_id: b"device-q".to_vec(),
                target_public_key: Some(public_key(&device_q)),
                recovery_public_key: None,
                role: Some(MembershipRole::Operator),
                capabilities: MEMBERSHIP_SUPPORTED_CAPABILITIES,
                pake_transcript_hash: Some([0xB2; 32]),
                issued_at_ms: 1_795_000_004_001,
                reason: Vec::new(),
            };
            let event = MembershipEvent::from_draft(draft).unwrap();
            let target_proof: Signature = device_q.sign(&event.admission_proof_bytes().unwrap());
            let event = event
                .with_signature(b"device-q".to_vec(), target_proof.to_bytes().into())
                .unwrap();
            signed(event, b"device-b", &device_b)
        };

        let batch = [
            second_admin_admission.clone(),
            admit_y.clone(),
            owner_admission.clone(),
            promote_b.clone(),
            genesis.clone(),
            admit_b.clone(),
            admit_x.clone(),
        ];
        let first = evaluate_membership_history(&batch, &anchor).unwrap();
        let permuted = [
            admit_x,
            genesis,
            owner_admission,
            admit_b,
            promote_b,
            second_admin_admission,
            admit_y,
        ];
        let second = evaluate_membership_history(&permuted, &anchor).unwrap();
        assert_eq!(first.accepted_event_ids, second.accepted_event_ids);
        assert_eq!(first.registry, second.registry);
        assert_eq!(first.registry.len(), 6);
        assert!(first.pending_events.is_empty());
        assert!(first.rejected_events.is_empty());
    }

    #[test]
    fn concurrent_admin_additions_freeze_at_common_ancestor() {
        let (genesis, anchor, owner, _) = genesis();
        let device_b = signing_key(31);
        let target_x = signing_key(32);
        let target_y = signing_key(33);
        let root_admin = TrustedMembershipKey {
            device_id: b"root".to_vec(),
            public_key: public_key(&owner),
        };
        let admit_b = admit(
            2,
            Some(*genesis.event_id()),
            b"device-b",
            public_key(&device_b),
            &device_b,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let admit_x = admit(
            3,
            Some(*admit_b.event_id()),
            b"device-x",
            public_key(&target_x),
            &target_x,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let admit_y = admit(
            4,
            Some(*admit_x.event_id()),
            b"device-y",
            public_key(&target_y),
            &target_y,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let promote_b = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 5,
            previous: Some(*admit_y.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 4)],
            target_id: b"device-b",
            target_key: public_key(&device_b),
            admins: core::slice::from_ref(&root_admin),
            signers: &[(b"root", &owner)],
        });
        let admins = [
            root_admin.clone(),
            TrustedMembershipKey {
                device_id: b"device-b".to_vec(),
                public_key: public_key(&device_b),
            },
        ];
        let add_x = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 6,
            previous: Some(*promote_b.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 5)],
            target_id: b"device-x",
            target_key: public_key(&target_x),
            admins: &admins,
            signers: &[(b"root", &owner), (b"device-b", &device_b)],
        });
        let add_y = add_admin(AddAdminArgs {
            actor_id: b"device-b",
            actor_sequence: 1,
            previous: None,
            frontier_entries: alloc::vec![frontier(b"root", 5)],
            target_id: b"device-y",
            target_key: public_key(&target_y),
            admins: &admins,
            signers: &[(b"root", &owner), (b"device-b", &device_b)],
        });
        let result = evaluate_membership_history(
            &[
                add_y.clone(),
                admit_x,
                genesis,
                promote_b,
                add_x.clone(),
                admit_b,
                admit_y,
            ],
            &anchor,
        )
        .unwrap();
        assert_eq!(result.administrator_forks.len(), 1);
        assert_eq!(
            result.administrator_forks[0].common_ancestor_frontier,
            alloc::vec![frontier(b"root", 5)]
        );
        assert!(!result.accepted_event_ids.contains(add_x.event_id()));
        assert!(!result.accepted_event_ids.contains(add_y.event_id()));
        assert_eq!(result.registry.len(), 4);
        assert_eq!(
            result
                .registry
                .iter()
                .find(|device| device.device_id == b"device-b")
                .unwrap()
                .role,
            MembershipRole::Administrator
        );
    }

    #[test]
    fn concurrent_event_from_removed_admin_is_disputed() {
        let (genesis, anchor, owner, _) = genesis();
        let device_b = signing_key(61);
        let device_x = signing_key(62);
        let root_admin = TrustedMembershipKey {
            device_id: b"root".to_vec(),
            public_key: public_key(&owner),
        };
        let admit_b = admit(
            2,
            Some(*genesis.event_id()),
            b"device-b",
            public_key(&device_b),
            &device_b,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let admit_x = admit(
            3,
            Some(*admit_b.event_id()),
            b"device-x",
            public_key(&device_x),
            &device_x,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let promote_b = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 4,
            previous: Some(*admit_x.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 3)],
            target_id: b"device-b",
            target_key: public_key(&device_b),
            admins: core::slice::from_ref(&root_admin),
            signers: &[(b"root", &owner)],
        });
        let admins = [
            root_admin,
            TrustedMembershipKey {
                device_id: b"device-b".to_vec(),
                public_key: public_key(&device_b),
            },
        ];
        let remove_admin = {
            let draft = MembershipEventDraft {
                kind: MembershipEventKind::RemoveAdmin,
                workspace_id: b"workspace".to_vec(),
                establishment_id: b"hotel".to_vec(),
                actor_device_id: b"root".to_vec(),
                actor_sequence: 5,
                previous_actor_event_id: Some(*promote_b.event_id()),
                causal_frontier: alloc::vec![frontier(b"root", 4)],
                admin_set_digest: membership_admin_set_digest(&admins).unwrap(),
                target_device_id: b"device-b".to_vec(),
                target_public_key: None,
                recovery_public_key: None,
                role: Some(MembershipRole::Operator),
                capabilities: 0,
                pake_transcript_hash: None,
                issued_at_ms: 1_795_000_006_000,
                reason: b"administrator role removed".to_vec(),
            };
            signed(MembershipEvent::from_draft(draft).unwrap(), b"root", &owner)
        };
        let concurrent_event = role_change(RoleChangeArgs {
            actor_id: b"device-b",
            actor_sequence: 1,
            previous: None,
            frontier_entries: alloc::vec![frontier(b"root", 4)],
            target_id: b"device-x",
            role: MembershipRole::Viewer,
            admins: &admins,
            signer: &device_b,
        });
        let result = evaluate_membership_history(
            &[
                concurrent_event.clone(),
                remove_admin.clone(),
                genesis,
                admit_b,
                promote_b,
                admit_x,
            ],
            &anchor,
        )
        .unwrap();
        assert!(result.accepted_event_ids.contains(remove_admin.event_id()));
        assert!(!result
            .accepted_event_ids
            .contains(concurrent_event.event_id()));
        assert!(result.disputed_events.iter().any(|item| {
            item.event_id == *concurrent_event.event_id() && item.target_device_id == b"device-b"
        }));
        assert_eq!(
            result
                .registry
                .iter()
                .find(|device| device.device_id == b"device-b")
                .unwrap()
                .role,
            MembershipRole::Operator
        );
    }

    #[test]
    fn concurrent_revocations_are_idempotent_and_keep_both_events() {
        let (genesis, anchor, owner, _) = genesis();
        let device_b = signing_key(51);
        let device_x = signing_key(52);
        let root_admin = TrustedMembershipKey {
            device_id: b"root".to_vec(),
            public_key: public_key(&owner),
        };
        let admit_x = admit(
            2,
            Some(*genesis.event_id()),
            b"device-x",
            public_key(&device_x),
            &device_x,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let admit_b = admit(
            3,
            Some(*admit_x.event_id()),
            b"device-b",
            public_key(&device_b),
            &device_b,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let promote_b = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 4,
            previous: Some(*admit_b.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 3)],
            target_id: b"device-b",
            target_key: public_key(&device_b),
            admins: core::slice::from_ref(&root_admin),
            signers: &[(b"root", &owner)],
        });
        let admins = [
            root_admin,
            TrustedMembershipKey {
                device_id: b"device-b".to_vec(),
                public_key: public_key(&device_b),
            },
        ];
        let revoke_root = revoke(5, *promote_b.event_id(), b"device-x", &admins, &owner);
        let revoke_b = {
            let draft = MembershipEventDraft {
                kind: MembershipEventKind::RevokeDevice,
                workspace_id: b"workspace".to_vec(),
                establishment_id: b"hotel".to_vec(),
                actor_device_id: b"device-b".to_vec(),
                actor_sequence: 1,
                previous_actor_event_id: None,
                causal_frontier: alloc::vec![frontier(b"root", 4)],
                admin_set_digest: membership_admin_set_digest(&admins).unwrap(),
                target_device_id: b"device-x".to_vec(),
                target_public_key: None,
                recovery_public_key: None,
                role: None,
                capabilities: 0,
                pake_transcript_hash: None,
                issued_at_ms: 1_795_000_005_001,
                reason: b"device retired".to_vec(),
            };
            signed(
                MembershipEvent::from_draft(draft).unwrap(),
                b"device-b",
                &device_b,
            )
        };
        let result = evaluate_membership_history(
            &[
                revoke_b.clone(),
                revoke_root.clone(),
                genesis,
                admit_x,
                admit_b,
                promote_b,
            ],
            &anchor,
        )
        .unwrap();
        assert!(result.accepted_event_ids.contains(revoke_root.event_id()));
        assert!(result.accepted_event_ids.contains(revoke_b.event_id()));
        let target = result
            .registry
            .iter()
            .find(|device| device.device_id == b"device-x")
            .unwrap();
        assert_eq!(target.status, MembershipDeviceStatus::Revoked);
    }

    #[test]
    fn concurrent_revocation_wins_over_role_change_and_preserves_evidence() {
        let (genesis, anchor, owner, _) = genesis();
        let device_b = signing_key(41);
        let device_x = signing_key(42);
        let root_admin = TrustedMembershipKey {
            device_id: b"root".to_vec(),
            public_key: public_key(&owner),
        };
        let admit_x = admit(
            2,
            Some(*genesis.event_id()),
            b"device-x",
            public_key(&device_x),
            &device_x,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let admit_b = admit(
            3,
            Some(*admit_x.event_id()),
            b"device-b",
            public_key(&device_b),
            &device_b,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let promote_b = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 4,
            previous: Some(*admit_b.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 3)],
            target_id: b"device-b",
            target_key: public_key(&device_b),
            admins: core::slice::from_ref(&root_admin),
            signers: &[(b"root", &owner)],
        });
        let admins = [
            root_admin.clone(),
            TrustedMembershipKey {
                device_id: b"device-b".to_vec(),
                public_key: public_key(&device_b),
            },
        ];
        let revoke_x = revoke(5, *promote_b.event_id(), b"device-x", &admins, &owner);
        let concurrent_role_change = role_change(RoleChangeArgs {
            actor_id: b"device-b",
            actor_sequence: 1,
            previous: None,
            frontier_entries: alloc::vec![frontier(b"root", 4)],
            target_id: b"device-x",
            role: MembershipRole::Viewer,
            admins: &admins,
            signer: &device_b,
        });
        let result = evaluate_membership_history(
            &[
                concurrent_role_change.clone(),
                revoke_x.clone(),
                genesis,
                admit_x,
                promote_b,
                admit_b,
            ],
            &anchor,
        )
        .unwrap();
        assert!(result.accepted_event_ids.contains(revoke_x.event_id()));
        assert!(!result
            .accepted_event_ids
            .contains(concurrent_role_change.event_id()));
        assert!(result.disputed_events.iter().any(|item| {
            item.event_id == *concurrent_role_change.event_id()
                && item.conflicting_event_ids.contains(revoke_x.event_id())
        }));
        let target = result
            .registry
            .iter()
            .find(|device| device.device_id == b"device-x")
            .unwrap();
        assert_eq!(target.status, MembershipDeviceStatus::Revoked);
        assert_eq!(target.revocation_event_id, Some(*revoke_x.event_id()));
    }

    #[test]
    fn remove_admin_then_rotate_recovery_is_permutation_stable() {
        let (genesis, anchor, owner, _) = genesis();
        let device_b = signing_key(71);
        let next_recovery = signing_key(72);
        let root_admin = TrustedMembershipKey {
            device_id: b"root".to_vec(),
            public_key: public_key(&owner),
        };
        let admit_b = admit(
            2,
            Some(*genesis.event_id()),
            b"device-b",
            public_key(&device_b),
            &device_b,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let promote_b = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 3,
            previous: Some(*admit_b.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 2)],
            target_id: b"device-b",
            target_key: public_key(&device_b),
            admins: core::slice::from_ref(&root_admin),
            signers: &[(b"root", &owner)],
        });
        let admins_before_removal = [
            root_admin.clone(),
            TrustedMembershipKey {
                device_id: b"device-b".to_vec(),
                public_key: public_key(&device_b),
            },
        ];
        let remove_draft = MembershipEventDraft {
            kind: MembershipEventKind::RemoveAdmin,
            workspace_id: b"workspace".to_vec(),
            establishment_id: b"hotel".to_vec(),
            actor_device_id: b"root".to_vec(),
            actor_sequence: 4,
            previous_actor_event_id: Some(*promote_b.event_id()),
            causal_frontier: alloc::vec![frontier(b"root", 3)],
            admin_set_digest: membership_admin_set_digest(&admins_before_removal).unwrap(),
            target_device_id: b"device-b".to_vec(),
            target_public_key: None,
            recovery_public_key: None,
            role: Some(MembershipRole::Operator),
            capabilities: 0,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_010_004,
            reason: b"administrator role removed".to_vec(),
        };
        let remove_admin = signed(
            MembershipEvent::from_draft(remove_draft).unwrap(),
            b"root",
            &owner,
        );
        let rotate = rotate_recovery(
            5,
            *remove_admin.event_id(),
            alloc::vec![frontier(b"root", 4)],
            core::slice::from_ref(&root_admin),
            &[(b"root", &owner)],
            public_key(&next_recovery),
            &next_recovery,
        );

        let batches = [
            alloc::vec![
                rotate.clone(),
                remove_admin.clone(),
                promote_b.clone(),
                admit_b.clone(),
                genesis.clone(),
            ],
            alloc::vec![
                genesis.clone(),
                promote_b.clone(),
                rotate.clone(),
                admit_b.clone(),
                remove_admin.clone(),
            ],
            alloc::vec![remove_admin.clone(), genesis, admit_b, rotate, promote_b,],
        ];
        let first = evaluate_membership_history(&batches[0], &anchor).unwrap();
        for batch in batches.iter().skip(1) {
            let result = evaluate_membership_history(batch, &anchor).unwrap();
            assert_eq!(first.accepted_event_ids, result.accepted_event_ids);
            assert_eq!(first.registry, result.registry);
            assert_eq!(first.recovery_public_key, result.recovery_public_key);
            assert_eq!(first.causal_frontier, result.causal_frontier);
            assert_eq!(first.frontier_digest, result.frontier_digest);
            assert_eq!(first.pending_events, result.pending_events);
            assert_eq!(first.rejected_events, result.rejected_events);
            assert_eq!(first.disputed_events, result.disputed_events);
            assert_eq!(first.administrator_forks, result.administrator_forks);
        }

        assert_eq!(first.accepted_event_ids.len(), 5);
        assert_eq!(first.registry.len(), 2);
        assert_eq!(first.recovery_public_key, Some(public_key(&next_recovery)));
        assert!(first.pending_events.is_empty());
        assert!(first.rejected_events.is_empty());
        assert!(first.disputed_events.is_empty());
        let demoted = first
            .registry
            .iter()
            .find(|device| device.device_id == b"device-b")
            .unwrap();
        assert_eq!(demoted.role, MembershipRole::Operator);
    }

    #[test]
    fn remove_admin_quorum_excludes_the_target_administrator() {
        let (genesis, anchor, owner, _) = genesis();
        let device_b = signing_key(81);
        let device_c = signing_key(82);
        let root_admin = TrustedMembershipKey {
            device_id: b"root".to_vec(),
            public_key: public_key(&owner),
        };
        let admit_b = admit(
            2,
            Some(*genesis.event_id()),
            b"device-b",
            public_key(&device_b),
            &device_b,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let admit_c = admit(
            3,
            Some(*admit_b.event_id()),
            b"device-c",
            public_key(&device_c),
            &device_c,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let promote_b = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 4,
            previous: Some(*admit_c.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 3)],
            target_id: b"device-b",
            target_key: public_key(&device_b),
            admins: core::slice::from_ref(&root_admin),
            signers: &[(b"root", &owner)],
        });
        let admins_after_b = [
            root_admin.clone(),
            TrustedMembershipKey {
                device_id: b"device-b".to_vec(),
                public_key: public_key(&device_b),
            },
        ];
        let promote_c = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 5,
            previous: Some(*promote_b.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 4)],
            target_id: b"device-c",
            target_key: public_key(&device_c),
            admins: &admins_after_b,
            signers: &[(b"root", &owner), (b"device-b", &device_b)],
        });
        let admins_before_removal = [
            root_admin,
            admins_after_b[1].clone(),
            TrustedMembershipKey {
                device_id: b"device-c".to_vec(),
                public_key: public_key(&device_c),
            },
        ];
        let removal_draft = MembershipEventDraft {
            kind: MembershipEventKind::RemoveAdmin,
            workspace_id: b"workspace".to_vec(),
            establishment_id: b"hotel".to_vec(),
            actor_device_id: b"root".to_vec(),
            actor_sequence: 6,
            previous_actor_event_id: Some(*promote_c.event_id()),
            causal_frontier: alloc::vec![frontier(b"root", 5)],
            admin_set_digest: membership_admin_set_digest(&admins_before_removal).unwrap(),
            target_device_id: b"device-c".to_vec(),
            target_public_key: None,
            recovery_public_key: None,
            role: Some(MembershipRole::Operator),
            capabilities: 0,
            pake_transcript_hash: None,
            issued_at_ms: 1_795_000_011_006,
            reason: b"administrator role removed".to_vec(),
        };

        let valid_quorum = signed_by(
            MembershipEvent::from_draft(removal_draft.clone()).unwrap(),
            &[(b"root", &owner), (b"device-b", &device_b)],
        );
        let target_attempts_to_vote = signed_by(
            MembershipEvent::from_draft(removal_draft.clone()).unwrap(),
            &[(b"root", &owner), (b"device-c", &device_c)],
        );
        let insufficient_quorum = signed_by(
            MembershipEvent::from_draft(removal_draft).unwrap(),
            &[(b"root", &owner)],
        );
        let removal_id = *valid_quorum.event_id();
        assert_eq!(target_attempts_to_vote.event_id(), &removal_id);
        assert_eq!(insufficient_quorum.event_id(), &removal_id);

        let valid = evaluate_membership_history(
            &[
                genesis.clone(),
                admit_b.clone(),
                admit_c.clone(),
                promote_b.clone(),
                promote_c.clone(),
                valid_quorum,
            ],
            &anchor,
        )
        .unwrap();
        assert!(valid.accepted_event_ids.contains(&removal_id));
        assert_eq!(
            valid
                .registry
                .iter()
                .find(|device| device.device_id == b"device-c")
                .unwrap()
                .role,
            MembershipRole::Operator
        );

        let target_vote = evaluate_membership_history(
            &[
                genesis.clone(),
                admit_b.clone(),
                admit_c.clone(),
                promote_b.clone(),
                promote_c.clone(),
                target_attempts_to_vote,
            ],
            &anchor,
        )
        .unwrap();
        assert!(!target_vote.accepted_event_ids.contains(&removal_id));
        assert!(target_vote
            .rejected_events
            .iter()
            .any(|event| event.event_id == removal_id));
        assert_eq!(
            target_vote
                .registry
                .iter()
                .find(|device| device.device_id == b"device-c")
                .unwrap()
                .role,
            MembershipRole::Administrator
        );

        let insufficient = evaluate_membership_history(
            &[
                genesis,
                admit_b,
                admit_c,
                promote_b,
                promote_c,
                insufficient_quorum,
            ],
            &anchor,
        )
        .unwrap();
        assert!(!insufficient.accepted_event_ids.contains(&removal_id));
        assert!(insufficient
            .rejected_events
            .iter()
            .any(|event| event.event_id == removal_id));
        assert_eq!(
            insufficient
                .registry
                .iter()
                .find(|device| device.device_id == b"device-c")
                .unwrap()
                .role,
            MembershipRole::Administrator
        );
    }

    #[test]
    fn recovery_rotation_requires_proof_from_the_new_recovery_key() {
        let (genesis, anchor, owner, old_recovery) = genesis();
        let device_b = signing_key(73);
        let next_recovery = signing_key(74);
        let root_admin = TrustedMembershipKey {
            device_id: b"root".to_vec(),
            public_key: public_key(&owner),
        };
        let admit_b = admit(
            2,
            Some(*genesis.event_id()),
            b"device-b",
            public_key(&device_b),
            &device_b,
            core::slice::from_ref(&root_admin),
            &owner,
        );
        let promote_b = add_admin(AddAdminArgs {
            actor_id: b"root",
            actor_sequence: 3,
            previous: Some(*admit_b.event_id()),
            frontier_entries: alloc::vec![frontier(b"root", 2)],
            target_id: b"device-b",
            target_key: public_key(&device_b),
            admins: core::slice::from_ref(&root_admin),
            signers: &[(b"root", &owner)],
        });
        let admins = [
            root_admin,
            TrustedMembershipKey {
                device_id: b"device-b".to_vec(),
                public_key: public_key(&device_b),
            },
        ];
        let invalid_rotation = rotate_recovery(
            4,
            *promote_b.event_id(),
            alloc::vec![frontier(b"root", 3)],
            &admins,
            &[(b"root", &owner), (b"device-b", &device_b)],
            public_key(&next_recovery),
            &old_recovery,
        );
        let invalid_id = *invalid_rotation.event_id();
        let result = evaluate_membership_history(
            &[invalid_rotation, promote_b, genesis.clone(), admit_b],
            &anchor,
        )
        .unwrap();

        assert!(!result.accepted_event_ids.contains(&invalid_id));
        assert!(result
            .rejected_events
            .iter()
            .any(|event| event.event_id == invalid_id));
        assert_eq!(result.recovery_public_key, Some(public_key(&old_recovery)));
    }
}
