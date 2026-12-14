use crate::lattice::infer_sphere_for_slug;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const CANDIDATE_SPHERES: [&str; 3] = ["personal", "work", "projects"];

const SEED_CALIBRATION: [f64; 19] = [
    0.04, 0.06, 0.08, 0.10, 0.12, 0.14, 0.16, 0.18, 0.20, 0.22,
    0.24, 0.26, 0.28, 0.30, 0.32, 0.34, 0.36, 0.38, 0.42,
];

const PERSONAL_TERMS: [&str; 12] = [
    "health", "doctor", "therapy", "salary", "tax", "bank",
    "mortgage", "family", "journal", "diary", "passport", "private",
];
const WORK_TERMS: [&str; 12] = [
    "deploy", "production", "sprint", "client", "invoice", "roadmap",
    "incident", "sla", "customer", "okrs", "review", "pr",
];
const PROJECT_TERMS: [&str; 9] = [
    "architecture", "refactor", "benchmark", "crate", "schema", "migration",
    "repo", "sdk", "api",
];

#[derive(Debug, Clone, Deserialize)]
pub struct ConformalInput {
    pub text: String,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub explicit_sphere: Option<String>,
    #[serde(default)]
    pub tainted: bool,
    #[serde(default)]
    pub taint_overlap: bool,
    #[serde(default)]
    pub alpha: Option<f64>,
    #[serde(default)]
    pub calibration_scores: Vec<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ParagraphSplit {
    pub text: String,
    pub sphere: String,
    pub confidence: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ConformalEvaluation {
    pub target_sphere: String,
    pub confidence: f64,
    pub prediction_set: Vec<String>,
    pub quantile_threshold: f64,
    pub effective_alpha: f64,
    pub decision: String,
    pub mixed_sensitivity: bool,
    pub probs: BTreeMap<String, f64>,
    pub paragraph_splits: Vec<ParagraphSplit>,
}

fn fnv1a_32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in bytes {
        hash ^= b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

fn tokenize_lower(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            current.push(ch.to_ascii_lowercase());
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn feature_hash_scores(text: &str) -> [f64; 3] {
    let normalized: String = text
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c.to_ascii_lowercase() })
        .collect();
    let bytes = normalized.as_bytes();
    if bytes.len() < 3 {
        return [0.0, 0.0, 0.0];
    }
    let mut acc = [0.0_f64; 3];
    for window in bytes.windows(3) {
        let bucket = fnv1a_32(window) % 1024;
        let sign = if (fnv1a_32(&[window[0], window[1], window[2], 0x55]) & 1) == 0 {
            1.0
        } else {
            -1.0
        };
        let target = (bucket % 3) as usize;
        acc[target] += sign * 0.02;
    }
    // Keep hashed feature bias strictly bounded so explicit domain/structural cues dominate.
    for v in &mut acc {
        *v = v.clamp(-0.25, 0.25);
    }
    acc
}

fn score_text_logits(text: &str, topic: Option<&str>, explicit_sphere: Option<&str>) -> BTreeMap<String, f64> {
    let tokens = tokenize_lower(text);
    let mut logits = [0.0_f64; 3]; // [personal, work, projects]

    let mut add_prior = |hint: &str, weight: f64| {
        let lower = hint.trim().to_ascii_lowercase();
        if lower == "personal" {
            logits[0] += weight;
        } else if lower == "work" || lower == "clients" || lower.starts_with("client:") {
            logits[1] += weight;
        } else if lower == "projects" || lower.starts_with("project:") {
            logits[2] += weight;
        }
    };

    if let Some(exp) = explicit_sphere {
        add_prior(exp, 2.2);
    }
    if let Some(t) = topic {
        let inferred = infer_sphere_for_slug(t);
        add_prior(&inferred, 1.8);
    }

    for tok in &tokens {
        let s = tok.as_str();
        if PERSONAL_TERMS.contains(&s) {
            logits[0] += 1.45;
        }
        if WORK_TERMS.contains(&s) {
            logits[1] += 1.45;
        }
        if PROJECT_TERMS.contains(&s) {
            logits[2] += 1.35;
        }
    }

    let hash_bias = feature_hash_scores(text);
    for i in 0..3 {
        logits[i] += hash_bias[i];
    }

    let max_logit = logits.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let exps: Vec<f64> = logits.iter().map(|l| ((l - max_logit) * 1.15).exp()).collect();
    let sum: f64 = exps.iter().sum();

    let mut probs = BTreeMap::new();
    for (i, &sphere) in CANDIDATE_SPHERES.iter().enumerate() {
        let p = if sum > 0.0 { exps[i] / sum } else { 1.0 / 3.0 };
        probs.insert(sphere.to_string(), (p * 10000.0).round() / 10000.0);
    }
    probs
}

pub fn split_conformal_quantile(calibration_scores: &[f64], alpha: f64) -> f64 {
    let clamped_alpha = alpha.clamp(0.005, 0.5);
    let mut scores: Vec<f64> = if calibration_scores.len() >= 10 {
        calibration_scores
            .iter()
            .copied()
            .filter(|s| s.is_finite())
            .map(|s| s.clamp(0.0, 1.0))
            .collect()
    } else {
        SEED_CALIBRATION.to_vec()
    };
    if scores.is_empty() {
        scores = SEED_CALIBRATION.to_vec();
    }
    scores.sort_by(|a, b| a.total_cmp(b));
    let n = scores.len();
    let rank = (((n as f64) + 1.0) * (1.0 - clamped_alpha)).ceil() as usize;
    if rank == 0 {
        return scores[0];
    }
    if rank > n {
        return 1.0;
    }
    scores[rank - 1]
}

pub fn evaluate_conformal_scope(input: &ConformalInput) -> ConformalEvaluation {
    let base_alpha = input.alpha.unwrap_or(0.10).clamp(0.005, 0.5);
    let effective_alpha = if input.tainted {
        base_alpha.min(0.03)
    } else {
        base_alpha
    };

    let quantile_threshold = split_conformal_quantile(&input.calibration_scores, effective_alpha);
    let probs = score_text_logits(
        &input.text,
        input.topic.as_deref(),
        input.explicit_sphere.as_deref(),
    );

    let mut prediction_set: Vec<String> = Vec::new();
    let mut best_sphere = "work".to_string();
    let mut best_prob = -1.0_f64;

    for (sphere, &prob) in &probs {
        if prob > best_prob {
            best_prob = prob;
            best_sphere = sphere.clone();
        }
        let nonconformity = 1.0 - prob;
        if nonconformity <= quantile_threshold + 1e-9 {
            prediction_set.push(sphere.clone());
        }
    }

    if let Some(ref exp) = input.explicit_sphere {
        let lower = exp.trim().to_ascii_lowercase();
        if !lower.is_empty() && !CANDIDATE_SPHERES.contains(&lower.as_str()) {
            // Preserve custom explicit spheres (e.g., project:alpha) as target while keeping conformal confidence.
            best_sphere = lower;
        }
    }

    // Paragraph-level mixed-sensitivity check
    let mut paragraph_splits = Vec::new();
    let mut strong_personal = false;
    let mut strong_work = false;
    for raw_para in input.text.split("\n\n") {
        let para = raw_para.trim();
        if para.is_empty() {
            continue;
        }
        let p_probs = score_text_logits(para, None, None);
        let (p_best, p_conf) = p_probs
            .iter()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(k, v)| (k.clone(), *v))
            .unwrap_or_else(|| ("work".to_string(), 0.3333));
        if p_best == "personal" && p_conf > 0.65 {
            strong_personal = true;
        }
        if p_best == "work" && p_conf > 0.65 {
            strong_work = true;
        }
        paragraph_splits.push(ParagraphSplit {
            text: para.to_string(),
            sphere: p_best,
            confidence: p_conf,
        });
    }
    let tokens = tokenize_lower(&input.text);
    let inline_personal_hits = tokens.iter().filter(|t| PERSONAL_TERMS.contains(&t.as_str())).count();
    let inline_work_hits = tokens.iter().filter(|t| WORK_TERMS.contains(&t.as_str())).count();
    let mixed_sensitivity = (strong_personal && strong_work) || (inline_personal_hits >= 2 && inline_work_hits >= 2);

    let decision = if prediction_set.len() == 1 && !mixed_sensitivity && !input.taint_overlap {
        "auto".to_string()
    } else {
        "quarantine".to_string()
    };

    ConformalEvaluation {
        target_sphere: best_sphere,
        confidence: (best_prob * 10000.0).round() / 10000.0,
        prediction_set,
        quantile_threshold: (quantile_threshold * 10000.0).round() / 10000.0,
        effective_alpha,
        decision,
        mixed_sensitivity,
        probs,
        paragraph_splits,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_personal_and_work_notes_auto_route_while_mixed_notes_quarantine() {
        let work = evaluate_conformal_scope(&ConformalInput {
            text: "Deploy production sprint roadmap and review client invoice SLA metrics.".into(),
            topic: Some("work/deploy".into()),
            explicit_sphere: None,
            tainted: false,
            taint_overlap: false,
            alpha: None,
            calibration_scores: vec![],
        });
        assert_eq!(work.target_sphere, "work");
        assert_eq!(work.decision, "auto");
        assert_eq!(work.prediction_set, vec!["work".to_string()]);

        let personal = evaluate_conformal_scope(&ConformalInput {
            text: "Doctor appointment therapy notes and personal mortgage tax bank reminder.".into(),
            topic: Some("personal/health".into()),
            explicit_sphere: None,
            tainted: false,
            taint_overlap: false,
            alpha: None,
            calibration_scores: vec![],
        });
        assert_eq!(personal.target_sphere, "personal");
        assert_eq!(personal.decision, "auto");

        let mixed = evaluate_conformal_scope(&ConformalInput {
            text: "Doctor appointment therapy notes and personal mortgage tax reminder.\n\nDeploy production sprint roadmap and client SLA review.".into(),
            topic: None,
            explicit_sphere: None,
            tainted: false,
            taint_overlap: false,
            alpha: None,
            calibration_scores: vec![],
        });
        assert!(mixed.mixed_sensitivity);
        assert_eq!(mixed.decision, "quarantine");
        assert_eq!(mixed.paragraph_splits.len(), 2);

        let inline_mixed = evaluate_conformal_scope(&ConformalInput {
            text: "Client sprint review invoice deploy; also reschedule doctor therapy mortgage reminder.".into(),
            topic: None,
            explicit_sphere: None,
            tainted: false,
            taint_overlap: false,
            alpha: None,
            calibration_scores: vec![],
        });
        assert!(inline_mixed.mixed_sensitivity);
        assert_eq!(inline_mixed.decision, "quarantine");
    }

    #[test]
    fn taint_tightens_alpha_and_quarantines_overlapping_writes() {
        let tainted_clean = evaluate_conformal_scope(&ConformalInput {
            text: "Client sprint roadmap review.".into(),
            topic: Some("work/roadmap".into()),
            explicit_sphere: Some("work".into()),
            tainted: true,
            taint_overlap: false,
            alpha: Some(0.10),
            calibration_scores: vec![],
        });
        assert_eq!(tainted_clean.effective_alpha, 0.03);
        assert_eq!(tainted_clean.quantile_threshold, 1.0);
        // Because n=19 and ceil(20 * 0.97) = 20 > 19, quantile is 1.0 -> prediction_set has multiple items -> quarantine unless 100+ low-nonconformity calibration points allow!

        let tainted_overlap = evaluate_conformal_scope(&ConformalInput {
            text: "Client sprint roadmap review.".into(),
            topic: None,
            explicit_sphere: Some("work".into()),
            tainted: true,
            taint_overlap: true,
            alpha: Some(0.10),
            calibration_scores: vec![0.05; 40],
        });
        assert_eq!(tainted_overlap.decision, "quarantine");
    }
}
