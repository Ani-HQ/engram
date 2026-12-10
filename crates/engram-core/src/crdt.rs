use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// Logical vector clock for Causal CRDT + MV-Register merging (ADR D5).
pub type VectorClock = BTreeMap<String, u64>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MvBranch<T> {
    pub value: T,
    pub clock: VectorClock,
    pub actor: String,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MvRegister<T> {
    pub branches: Vec<MvBranch<T>>,
}

impl<T: Clone + PartialEq> MvRegister<T> {
    pub fn singleton(value: T, clock: VectorClock, actor: impl Into<String>, updated_at_ms: u64) -> Self {
        Self {
            branches: vec![MvBranch {
                value,
                clock,
                actor: actor.into(),
                updated_at_ms,
            }],
        }
    }

    pub fn has_conflict(&self) -> bool {
        self.branches.len() > 1
    }

    /// Commutative, associative, idempotent MV-Register merge.
    /// Any branch strictly dominated by a causally newer clock is pruned;
    /// concurrent distinct edits survive explicitly as conflict branches.
    pub fn merge(&self, other: &Self) -> Self {
        let mut combined = Vec::with_capacity(self.branches.len() + other.branches.len());
        combined.extend(self.branches.iter().cloned());
        combined.extend(other.branches.iter().cloned());

        let mut survivors: Vec<MvBranch<T>> = Vec::new();
        for (i, candidate) in combined.iter().enumerate() {
            let dominated = combined.iter().enumerate().any(|(j, other_branch)| {
                i != j && clock_strictly_dominates(&other_branch.clock, &candidate.clock)
            });
            if dominated {
                continue;
            }
            if let Some(existing) = survivors.iter_mut().find(|s| s.value == candidate.value) {
                existing.clock = clock_join(&existing.clock, &candidate.clock);
                if candidate.updated_at_ms > existing.updated_at_ms {
                    existing.updated_at_ms = candidate.updated_at_ms;
                    existing.actor = candidate.actor.clone();
                }
            } else {
                survivors.push(candidate.clone());
            }
        }
        survivors.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms).then_with(|| a.actor.cmp(&b.actor)));
        Self { branches: survivors }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanStepState {
    pub id: String,
    pub step: String,
    pub status: String,
    pub clock: VectorClock,
    pub actor: String,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanvasState {
    pub objective: MvRegister<String>,
    pub next: MvRegister<String>,
    #[serde(default)]
    pub facets: BTreeMap<String, MvRegister<String>>,
    #[serde(default)]
    pub plan: BTreeMap<String, PlanStepState>,
    #[serde(default)]
    pub signals: BTreeSet<String>,
    #[serde(default)]
    pub removed_signals: BTreeSet<String>,
    #[serde(default)]
    pub clock: VectorClock,
}

pub fn clock_dominates_or_eq(a: &VectorClock, b: &VectorClock) -> bool {
    b.iter().all(|(k, v)| a.get(k).copied().unwrap_or(0) >= *v)
}

pub fn clock_strictly_dominates(a: &VectorClock, b: &VectorClock) -> bool {
    clock_dominates_or_eq(a, b) && a != b
}

pub fn clock_join(a: &VectorClock, b: &VectorClock) -> VectorClock {
    let mut merged = a.clone();
    for (k, v) in b {
        let entry = merged.entry(k.clone()).or_insert(0);
        if *v > *entry {
            *entry = *v;
        }
    }
    merged
}

/// Merges two concurrent living workboard canvases without losing non-overlapping edits
/// while surfacing same-field concurrent semantic collisions as explicit MV-Register branches.
pub fn merge_canvas(a: &CanvasState, b: &CanvasState) -> CanvasState {
    let objective = a.objective.merge(&b.objective);
    let next = a.next.merge(&b.next);

    let mut facets: BTreeMap<String, MvRegister<String>> = BTreeMap::new();
    for (key, a_reg) in &a.facets {
        if let Some(b_reg) = b.facets.get(key) {
            facets.insert(key.clone(), a_reg.merge(b_reg));
        } else {
            facets.insert(key.clone(), a_reg.clone());
        }
    }
    for (key, b_reg) in &b.facets {
        if !facets.contains_key(key) {
            facets.insert(key.clone(), b_reg.clone());
        }
    }

    let mut plan = a.plan.clone();
    for (id, b_step) in &b.plan {
        match plan.get(id) {
            None => {
                plan.insert(id.clone(), b_step.clone());
            }
            Some(a_step) => {
                let take_b = if clock_strictly_dominates(&b_step.clock, &a_step.clock) {
                    true
                } else if clock_strictly_dominates(&a_step.clock, &b_step.clock) {
                    false
                } else {
                    (b_step.updated_at_ms, &b_step.actor) > (a_step.updated_at_ms, &a_step.actor)
                };
                if take_b {
                    plan.insert(id.clone(), b_step.clone());
                }
            }
        }
    }

    let mut removed_signals: BTreeSet<String> = a.removed_signals.union(&b.removed_signals).cloned().collect();
    let signals: BTreeSet<String> = a
        .signals
        .union(&b.signals)
        .filter(|sig| !removed_signals.contains(*sig))
        .cloned()
        .collect();
    removed_signals.retain(|sig| !signals.contains(sig));

    CanvasState {
        objective,
        next,
        facets,
        plan,
        signals,
        removed_signals,
        clock: clock_join(&a.clock, &b.clock),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vc(pairs: &[(&str, u64)]) -> VectorClock {
        pairs.iter().map(|(k, v)| ((*k).to_string(), *v)).collect()
    }

    #[test]
    fn non_overlapping_updates_auto_merge_and_same_field_collisions_surface_conflicts() {
        let base_clock = vc(&[("claude", 1)]);
        let mut a = CanvasState {
            objective: MvRegister::singleton("Ship Phase 1B".into(), base_clock.clone(), "claude", 100),
            next: MvRegister::singleton("Deploy via Claude".into(), vc(&[("claude", 2)]), "claude", 200),
            facets: BTreeMap::from([(
                "deploy".into(),
                MvRegister::singleton("Staging green on rev 42".into(), vc(&[("claude", 2)]), "claude", 200),
            ), (
                "handoff_note".into(),
                MvRegister::singleton("Focus on mobile layout".into(), vc(&[("claude", 2)]), "claude", 200),
            )]),
            plan: BTreeMap::from([(
                "s1".into(),
                PlanStepState {
                    id: "s1".into(),
                    step: "Build engram-core".into(),
                    status: "done".into(),
                    clock: vc(&[("claude", 2)]),
                    actor: "claude".into(),
                    updated_at_ms: 200,
                },
            )]),
            signals: BTreeSet::from(["ready_for:design".into()]),
            removed_signals: BTreeSet::new(),
            clock: vc(&[("claude", 2)]),
        };

        let b = CanvasState {
            objective: MvRegister::singleton("Ship Phase 1B".into(), base_clock, "claude", 100),
            next: MvRegister::singleton("Redesign hero in ChatGPT".into(), vc(&[("claude", 1), ("chatgpt", 1)]), "chatgpt", 210),
            facets: BTreeMap::from([(
                "design".into(),
                MvRegister::singleton("Updated dark-mode contrast tokens".into(), vc(&[("claude", 1), ("chatgpt", 1)]), "chatgpt", 210),
            ), (
                "handoff_note".into(),
                MvRegister::singleton("Rewrite hero tagline first".into(), vc(&[("claude", 1), ("chatgpt", 1)]), "chatgpt", 210),
            )]),
            plan: BTreeMap::from([(
                "s2".into(),
                PlanStepState {
                    id: "s2".into(),
                    step: "Audit copy".into(),
                    status: "doing".into(),
                    clock: vc(&[("claude", 1), ("chatgpt", 1)]),
                    actor: "chatgpt".into(),
                    updated_at_ms: 210,
                },
            )]),
            signals: BTreeSet::from(["ready_for:deploy".into()]),
            removed_signals: BTreeSet::new(),
            clock: vc(&[("claude", 1), ("chatgpt", 1)]),
        };

        let merged_ab = merge_canvas(&a, &b);
        let merged_ba = merge_canvas(&b, &a);
        assert_eq!(merged_ab, merged_ba, "CRDT merge must be commutative");
        assert!(!merged_ab.objective.has_conflict());
        assert!(merged_ab.next.has_conflict(), "Concurrent next edits must remain explicit conflict branches");
        assert_eq!(merged_ab.next.branches.len(), 2);
        assert!(merged_ab.facets.contains_key("deploy") && merged_ab.facets.contains_key("design"));
        assert!(!merged_ab.facets["deploy"].has_conflict());
        assert!(!merged_ab.facets["design"].has_conflict());
        assert!(merged_ab.facets["handoff_note"].has_conflict());
        assert_eq!(merged_ab.facets["handoff_note"].branches.len(), 2);
        assert!(merged_ab.plan.contains_key("s1") && merged_ab.plan.contains_key("s2"));
        assert!(merged_ab.signals.contains("ready_for:design") && merged_ab.signals.contains("ready_for:deploy"));

        // Causal resolution supersedes both conflict branches
        a.next = MvRegister::singleton("Run design then deploy".into(), vc(&[("claude", 3), ("chatgpt", 1)]), "human", 300);
        let resolved = merge_canvas(&merged_ab, &a);
        assert!(!resolved.next.has_conflict());
        assert_eq!(resolved.next.branches[0].value, "Run design then deploy");
    }
}
