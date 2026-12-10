use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BudgetCandidate {
    pub id: String,
    pub topic: String,
    pub score: f64,
    pub payload: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackedBudget {
    pub items: Vec<BudgetCandidate>,
    pub used_bytes: usize,
    pub budget_bytes: usize,
    pub dropped: usize,
}

/// Knapsack-constrained submodular packer (ADR Phase 1B / D11):
/// selects whole items that fit within `budget_bytes`, rewarding marginal utility
/// per byte with diminishing returns on repeated topics so a single noisy topic
/// never crowds out distinct relevant context in a 4 KB recall envelope.
pub fn pack_wire_budget(candidates: &[BudgetCandidate], budget_bytes: usize) -> PackedBudget {
    if budget_bytes == 0 || candidates.is_empty() {
        return PackedBudget {
            items: Vec::new(),
            used_bytes: 0,
            budget_bytes,
            dropped: candidates.len(),
        };
    }

    let mut remaining: Vec<usize> = (0..candidates.len()).collect();
    let mut topic_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut selected: Vec<BudgetCandidate> = Vec::new();
    let mut used_bytes: usize = 2; // JSON array overhead "[]"

    loop {
        let mut best_pos: Option<usize> = None;
        let mut best_density = -1.0_f64;

        for (pos, &idx) in remaining.iter().enumerate() {
            let item = &candidates[idx];
            let cost = serde_json::to_string(item).map(|s| s.len()).unwrap_or(usize::MAX);
            let sep = if selected.is_empty() { 0 } else { 1 };
            if used_bytes.saturating_add(cost).saturating_add(sep) > budget_bytes {
                continue;
            }
            let repeats = *topic_counts.get(&item.topic).unwrap_or(&0) as f64;
            let base_score = if item.score.is_finite() && item.score > 0.0 { item.score } else { 0.01 };
            // Concave diminishing returns: 1 / (1 + repeats)
            let marginal_gain = base_score / (1.0 + repeats);
            let density = marginal_gain / (cost.max(1) as f64);
            if density > best_density {
                best_density = density;
                best_pos = Some(pos);
            }
        }

        let Some(pos) = best_pos else {
            break;
        };
        let idx = remaining.remove(pos);
        let item = candidates[idx].clone();
        let cost = serde_json::to_string(&item).map(|s| s.len()).unwrap_or(0);
        let sep = if selected.is_empty() { 0 } else { 1 };
        used_bytes += cost + sep;
        *topic_counts.entry(item.topic.clone()).or_insert(0) += 1;
        selected.push(item);
    }

    let dropped = candidates.len().saturating_sub(selected.len());
    PackedBudget {
        items: selected,
        used_bytes,
        budget_bytes,
        dropped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packs_diverse_high_value_items_strictly_within_byte_budget() {
        let items = vec![
            BudgetCandidate { id: "a1".into(), topic: "auth".into(), score: 1.0, payload: "Auth decision one".into() },
            BudgetCandidate { id: "a2".into(), topic: "auth".into(), score: 0.95, payload: "Auth decision two".into() },
            BudgetCandidate { id: "b1".into(), topic: "billing".into(), score: 0.9, payload: "Billing rule".into() },
            BudgetCandidate { id: "huge".into(), topic: "dump".into(), score: 5.0, payload: "x".repeat(5000) },
        ];
        let packed = pack_wire_budget(&items, 420);
        assert!(packed.used_bytes <= 420);
        assert!(packed.items.iter().any(|i| i.id == "a1"));
        assert!(packed.items.iter().any(|i| i.id == "b1"));
        assert!(!packed.items.iter().any(|i| i.id == "huge"));
    }
}
