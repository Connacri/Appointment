//! Deterministic structural analysis of an unordered membership event batch.
//!
//! This module deliberately does not authorize membership changes. It validates
//! actor-sequence and causal-DAG structure only. Signature verification against
//! the administrator set reconstructed at each historical frontier remains a
//! separate mandatory step before any event can be applied.

use alloc::collections::{BTreeMap, BTreeSet};
use alloc::vec::Vec;

use crate::{
    MembershipError, MembershipEvent, MembershipFrontierEntry, MAX_MEMBERSHIP_FRONTIER_ENTRIES,
};

/// Maximum number of events accepted by one in-memory structural analysis.
pub const MAX_MEMBERSHIP_LEDGER_EVENTS: usize = 4096;

/// Exact actor sequence required by an event but absent from the supplied history.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct MissingMembershipDependency {
    /// Device whose event is required.
    pub device_id: Vec<u8>,
    /// Exact actor-local sequence required.
    pub sequence: u64,
}

/// A structural dependency that is present but cannot be selected because its actor chain forked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForkedMembershipDependency {
    /// Device whose actor chain forked.
    pub device_id: Vec<u8>,
    /// Actor-local sequence containing multiple event IDs.
    pub sequence: u64,
    /// All conflicting immutable event IDs, sorted lexicographically.
    pub conflicting_event_ids: Vec<[u8; 32]>,
}

/// A canonical event rejected by structural analysis.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RejectedMembershipEvent {
    /// Rejected event ID.
    pub event_id: [u8; 32],
    /// Stable structural rejection reason.
    pub reason: MembershipStructureError,
}

/// Stable structural rejection reason.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipStructureError {
    /// The actor's previous-event pointer does not match its sequence N-1 event.
    PreviousActorEventMismatch,
    /// The event's own actor frontier does not contain the required N-1 sequence.
    MissingPreviousActorFrontier,
}

/// Result of deterministic structural analysis. Ready means only that the
/// supplied history contains a complete, non-forked causal path for the event;
/// it does not mean that signatures, quorum, scope or business policy are valid.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MembershipLedgerAnalysis {
    /// Event IDs in deterministic topological order, with event ID as tie-breaker.
    pub structurally_ready_event_ids: Vec<[u8; 32]>,
    /// Events waiting for exact dependencies or a fork resolution.
    pub pending_event_ids: Vec<[u8; 32]>,
    /// Actor-sequence forks. No branch is selected.
    pub actor_chain_forks: Vec<ForkedMembershipDependency>,
    /// Events with invalid previous-actor links or self-frontier structure.
    pub rejected_events: Vec<RejectedMembershipEvent>,
    /// Direct exact dependencies missing from the supplied event history.
    pub missing_dependencies: Vec<([u8; 32], MissingMembershipDependency)>,
}

/// Errors that prevent bounded structural analysis from starting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipLedgerError {
    /// The batch exceeds the strict in-memory event bound.
    TooManyEvents,
    /// An event cannot produce its canonical unsigned representation.
    InvalidEvent(MembershipError),
    /// One event ID was associated with different canonical signed-envelope bytes.
    EventIdEquivocation,
    /// An event contains more causal dependencies than the protocol bound.
    TooManyDependencies,
}

/// Analyze an unordered, bounded event history without selecting fork winners.
///
/// Identical duplicate deliveries are collapsed. Actor sequence forks are
/// retained and reported; events depending on a fork remain pending. Missing
/// causal dependencies are reported by exact device ID and sequence. The
/// returned topological order is stable across input permutations.
///
/// This function is not a signature verifier, membership state machine, or
/// persistence adapter. Never use its ready list alone to grant authorization.
pub fn analyze_membership_history(
    events: &[MembershipEvent],
) -> Result<MembershipLedgerAnalysis, MembershipLedgerError> {
    if events.len() > MAX_MEMBERSHIP_LEDGER_EVENTS {
        return Err(MembershipLedgerError::TooManyEvents);
    }

    let mut canonical_by_id = BTreeMap::<[u8; 32], Vec<u8>>::new();
    let mut event_by_id = BTreeMap::<[u8; 32], &MembershipEvent>::new();
    let mut actor_sequences = BTreeMap::<(Vec<u8>, u64), Vec<[u8; 32]>>::new();

    for event in events {
        let id = *event.event_id();
        let wire = event
            .canonical_envelope_bytes()
            .map_err(MembershipLedgerError::InvalidEvent)?;
        if let Some(existing) = canonical_by_id.get(&id) {
            if existing != &wire {
                return Err(MembershipLedgerError::EventIdEquivocation);
            }
            continue;
        }
        canonical_by_id.insert(id, wire);
        event_by_id.insert(id, event);
        let draft = event.draft();
        actor_sequences
            .entry((draft.actor_device_id.clone(), draft.actor_sequence))
            .or_default()
            .push(id);
    }

    for ids in actor_sequences.values_mut() {
        ids.sort_unstable();
        ids.dedup();
    }

    let mut forks = Vec::new();
    for ((device_id, sequence), ids) in &actor_sequences {
        if ids.len() > 1 {
            forks.push(ForkedMembershipDependency {
                device_id: device_id.clone(),
                sequence: *sequence,
                conflicting_event_ids: ids.clone(),
            });
        }
    }

    let mut dependencies = BTreeMap::<[u8; 32], BTreeSet<[u8; 32]>>::new();
    let mut missing = Vec::<([u8; 32], MissingMembershipDependency)>::new();
    let mut rejected = Vec::new();
    let mut structurally_invalid = BTreeSet::new();
    let mut blocked_by_fork = BTreeSet::new();

    for (id, event) in &event_by_id {
        let draft = event.draft();
        if draft.causal_frontier.len() > MAX_MEMBERSHIP_FRONTIER_ENTRIES {
            return Err(MembershipLedgerError::TooManyDependencies);
        }
        let mut event_dependencies = BTreeSet::new();
        let mut invalid_reason = None;

        if draft.actor_sequence == 1 {
            if draft.previous_actor_event_id.is_some() {
                invalid_reason = Some(MembershipStructureError::PreviousActorEventMismatch);
            }
        } else {
            let previous_sequence = draft.actor_sequence - 1;
            let has_previous_frontier = draft.causal_frontier.iter().any(|entry| {
                entry.device_id == draft.actor_device_id && entry.sequence == previous_sequence
            });
            if !has_previous_frontier {
                invalid_reason = Some(MembershipStructureError::MissingPreviousActorFrontier);
            }
            if let Some(previous_id) = draft.previous_actor_event_id {
                match actor_sequences.get(&(draft.actor_device_id.clone(), previous_sequence)) {
                    Some(ids) if ids.len() == 1 => {
                        if ids[0] != previous_id {
                            invalid_reason =
                                Some(MembershipStructureError::PreviousActorEventMismatch);
                        } else {
                            event_dependencies.insert(previous_id);
                        }
                    }
                    Some(_) => {
                        blocked_by_fork.insert(*id);
                    }
                    None => missing.push((
                        *id,
                        MissingMembershipDependency {
                            device_id: draft.actor_device_id.clone(),
                            sequence: previous_sequence,
                        },
                    )),
                }
            }
        }

        for MembershipFrontierEntry {
            device_id,
            sequence,
        } in &draft.causal_frontier
        {
            match actor_sequences.get(&(device_id.clone(), *sequence)) {
                Some(ids) if ids.len() == 1 => {
                    event_dependencies.insert(ids[0]);
                }
                Some(_) => {
                    blocked_by_fork.insert(*id);
                }
                None => missing.push((
                    *id,
                    MissingMembershipDependency {
                        device_id: device_id.clone(),
                        sequence: *sequence,
                    },
                )),
            }
        }

        if let Some(reason) = invalid_reason {
            structurally_invalid.insert(*id);
            rejected.push(RejectedMembershipEvent {
                event_id: *id,
                reason,
            });
        }
        dependencies.insert(*id, event_dependencies);
    }

    let mut ready = BTreeSet::<[u8; 32]>::new();
    let mut ready_order = Vec::new();
    loop {
        let mut newly_ready = Vec::new();
        for id in event_by_id.keys() {
            if ready.contains(id)
                || structurally_invalid.contains(id)
                || blocked_by_fork.contains(id)
                || forks
                    .iter()
                    .any(|fork| fork.conflicting_event_ids.contains(id))
                || missing.iter().any(|(event_id, _)| event_id == id)
            {
                continue;
            }
            let Some(deps) = dependencies.get(id) else {
                continue;
            };
            if deps.iter().all(|dependency| ready.contains(dependency)) {
                newly_ready.push(*id);
            }
        }
        if newly_ready.is_empty() {
            break;
        }
        // BTreeMap iteration already orders event IDs; retain the explicit sort
        // so this remains deterministic if the backing collection changes.
        newly_ready.sort_unstable();
        for id in newly_ready {
            if ready.insert(id) {
                ready_order.push(id);
            }
        }
    }

    let pending = event_by_id
        .keys()
        .filter(|id| !ready.contains(*id) && !structurally_invalid.contains(*id))
        .copied()
        .collect::<Vec<_>>();
    missing.sort_by(|left, right| left.0.cmp(&right.0).then(left.1.cmp(&right.1)));
    missing.dedup();
    rejected.sort_by_key(|entry| entry.event_id);

    Ok(MembershipLedgerAnalysis {
        structurally_ready_event_ids: ready_order,
        pending_event_ids: pending,
        actor_chain_forks: forks,
        rejected_events: rejected,
        missing_dependencies: missing,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{MembershipEventDraft, MembershipEventKind, MembershipRole};

    fn change_role(
        actor: &[u8],
        sequence: u64,
        previous: Option<[u8; 32]>,
        frontier: Vec<MembershipFrontierEntry>,
        target: &[u8],
    ) -> MembershipEvent {
        MembershipEvent::from_draft(MembershipEventDraft {
            kind: MembershipEventKind::ChangeRole,
            workspace_id: b"workspace".to_vec(),
            establishment_id: b"establishment".to_vec(),
            actor_device_id: actor.to_vec(),
            actor_sequence: sequence,
            previous_actor_event_id: previous,
            causal_frontier: frontier,
            admin_set_digest: [0xA5; 32],
            target_device_id: target.to_vec(),
            target_public_key: None,
            recovery_public_key: None,
            role: Some(MembershipRole::Operator),
            capabilities: 0,
            pake_transcript_hash: None,
            issued_at_ms: sequence + 1,
            reason: Vec::new(),
        })
        .unwrap()
    }

    fn frontier(device: &[u8], sequence: u64) -> MembershipFrontierEntry {
        MembershipFrontierEntry {
            device_id: device.to_vec(),
            sequence,
        }
    }

    #[test]
    fn unordered_history_is_returned_in_deterministic_causal_order() {
        let first = change_role(b"admin-a", 1, None, Vec::new(), b"device-x");
        let second = change_role(
            b"admin-a",
            2,
            Some(*first.event_id()),
            alloc::vec![frontier(b"admin-a", 1)],
            b"device-y",
        );
        let independent = change_role(b"admin-b", 1, None, Vec::new(), b"device-z");

        let analysis =
            analyze_membership_history(&[second.clone(), independent.clone(), first.clone()])
                .unwrap();
        assert_eq!(analysis.structurally_ready_event_ids.len(), 3);
        let first_position = analysis
            .structurally_ready_event_ids
            .iter()
            .position(|id| id == first.event_id())
            .unwrap();
        let second_position = analysis
            .structurally_ready_event_ids
            .iter()
            .position(|id| id == second.event_id())
            .unwrap();
        assert!(first_position < second_position);

        let permuted =
            analyze_membership_history(&[first.clone(), second.clone(), independent]).unwrap();
        assert_eq!(
            analysis.structurally_ready_event_ids,
            permuted.structurally_ready_event_ids
        );
    }

    #[test]
    fn absent_exact_dependency_stays_pending() {
        let event = change_role(
            b"admin-a",
            2,
            Some([0x44; 32]),
            alloc::vec![frontier(b"admin-a", 1)],
            b"device-x",
        );
        let analysis = analyze_membership_history(core::slice::from_ref(&event)).unwrap();
        assert!(analysis.structurally_ready_event_ids.is_empty());
        assert_eq!(analysis.pending_event_ids, alloc::vec![*event.event_id()]);
        assert_eq!(analysis.missing_dependencies.len(), 1);
        assert_eq!(analysis.missing_dependencies[0].1.device_id, b"admin-a");
        assert_eq!(analysis.missing_dependencies[0].1.sequence, 1);
    }

    #[test]
    fn actor_sequence_fork_is_reported_without_selecting_a_branch() {
        let first = change_role(b"admin-a", 1, None, Vec::new(), b"device-x");
        let fork = change_role(b"admin-a", 1, None, Vec::new(), b"device-y");
        let analysis = analyze_membership_history(&[first.clone(), fork.clone()]).unwrap();
        assert_eq!(analysis.actor_chain_forks.len(), 1);
        assert_eq!(analysis.actor_chain_forks[0].conflicting_event_ids.len(), 2);
        assert!(analysis.structurally_ready_event_ids.is_empty());
        assert_eq!(analysis.pending_event_ids.len(), 2);
    }

    #[test]
    fn descendants_of_actor_forks_remain_pending() {
        let first = change_role(b"admin-a", 1, None, Vec::new(), b"device-x");
        let fork = change_role(b"admin-a", 1, None, Vec::new(), b"device-y");
        let descendant = change_role(
            b"admin-a",
            2,
            Some(*first.event_id()),
            alloc::vec![frontier(b"admin-a", 1)],
            b"device-z",
        );
        let analysis = analyze_membership_history(&[descendant.clone(), first, fork]).unwrap();
        assert!(analysis.structurally_ready_event_ids.is_empty());
        assert_eq!(analysis.pending_event_ids.len(), 3);
    }

    #[test]
    fn identical_delivery_is_idempotently_collapsed() {
        let event = change_role(b"admin-a", 1, None, Vec::new(), b"device-x");
        let analysis = analyze_membership_history(&[event.clone(), event.clone()]).unwrap();
        assert_eq!(
            analysis.structurally_ready_event_ids,
            alloc::vec![*event.event_id()]
        );
        assert!(analysis.actor_chain_forks.is_empty());
    }
}
