use crate::lattice::page_matches_spheres;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const DIM: usize = 64;
const FNV_OFFSET: u32 = 0x811c_9dc5;
const FNV_PRIME: u32 = 0x0100_0193;

const STOPWORDS: &[&str] = &[
    "about", "after", "again", "also", "another", "because", "before", "being", "between",
    "could", "decision", "does", "doing", "during", "either", "every", "first", "found", "from",
    "have", "having", "here", "into", "just", "know", "like", "made", "make", "many", "more",
    "most", "much", "must", "need", "note", "notes", "only", "other", "over", "page", "pages",
    "project", "same", "should", "since", "some", "such", "take", "than", "that", "their",
    "them", "then", "there", "these", "they", "this", "those", "through", "under", "very",
    "want", "were", "what", "when", "where", "which", "while", "with", "would", "your",
];

#[inline]
fn round6(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.0;
    }
    let rounded = (value * 1_000_000.0).round() / 1_000_000.0;
    if rounded == 0.0 { 0.0 } else { rounded }
}

#[inline]
fn fnv1a32(bytes: &[u8]) -> u32 {
    let mut hash = FNV_OFFSET;
    for &b in bytes {
        hash ^= b as u32;
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

fn accumulate_hash(acc: &mut [f64; DIM], bytes: &[u8], weight: f64) {
    let h = fnv1a32(bytes);
    let dim = (h as usize) % DIM;
    let sign = if ((h >> 16) & 1) == 0 { 1.0 } else { -1.0 };
    acc[dim] += sign * weight;
}

/// Deterministic zero-external-API 64-dimensional signed-hash embedding.
pub fn embed_text_64(text: &str) -> Vec<f64> {
    let lower = text.to_lowercase();
    let mut acc = [0.0_f64; DIM];

    for token in lower.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        if token.len() >= 2 {
            accumulate_hash(&mut acc, token.as_bytes(), 1.0);
        }
    }

    let normalized: Vec<u8> = lower
        .bytes()
        .map(|b| if b.is_ascii_whitespace() { b' ' } else { b })
        .collect();
    if normalized.len() >= 3 {
        for win in normalized.windows(3) {
            accumulate_hash(&mut acc, win, 0.25);
        }
    }

    let norm = acc.iter().map(|v| v * v).sum::<f64>().sqrt();
    if norm <= 1e-12 {
        return vec![0.0; DIM];
    }
    acc.iter().map(|v| round6(v / norm)).collect()
}

pub fn cosine_similarity_64(a: &[f64], b: &[f64]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0_f64;
    let mut norm_a = 0.0_f64;
    let mut norm_b = 0.0_f64;
    for (&x, &y) in a.iter().zip(b.iter()) {
        dot += x * y;
        norm_a += x * x;
        norm_b += y * y;
    }
    let denom = (norm_a * norm_b).sqrt();
    if denom <= 1e-12 {
        0.0
    } else {
        round6((dot / denom).clamp(-1.0, 1.0))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExtractedGraphSignals {
    pub wiki_links: Vec<String>,
    pub entities: Vec<String>,
    pub dates: Vec<String>,
}

fn clean_slug_target(raw: &str) -> Option<String> {
    let first = raw.split('|').next().unwrap_or("").trim();
    let trimmed = first.split('#').next().unwrap_or("").trim();
    let lower = trimmed.to_lowercase();
    if lower.is_empty()
        || lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.contains("..")
    {
        return None;
    }
    let clean = lower.trim_start_matches('/').trim_end_matches('/');
    if clean.len() < 2
        || clean.len() > 160
        || !clean
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(clean.to_string())
}

/// Deterministic extractor for `[[wiki_links]]`, `@actors`, `project:<slug>`, `` `symbols` ``,
/// domain terms, and ISO dates (used to construct the dual Passage–Entity graph).
pub fn extract_graph_signals(text: &str) -> ExtractedGraphSignals {
    let mut wiki_links = BTreeSet::new();
    let mut entities = BTreeSet::new();
    let mut dates = BTreeSet::new();

    // Parse [[target]] wiki-links
    let mut rest = text;
    while let Some(start) = rest.find("[[") {
        let after = &rest[start + 2..];
        if let Some(end) = after.find("]]") {
            if let Some(slug) = clean_slug_target(&after[..end]) {
                wiki_links.insert(slug);
            }
            rest = &after[end + 2..];
        } else {
            break;
        }
    }

    // Parse [label](target) markdown relative links
    rest = text;
    while let Some(open) = rest.find("](") {
        let after = &rest[open + 2..];
        if let Some(close) = after.find(')') {
            let candidate = after[..close].split_whitespace().next().unwrap_or("");
            if let Some(slug) = clean_slug_target(candidate) {
                wiki_links.insert(slug);
            }
            rest = &after[close + 1..];
        } else {
            break;
        }
    }

    // Parse backtick `symbol` identifiers
    rest = text;
    while let Some(start) = rest.find('`') {
        let after = &rest[start + 1..];
        if let Some(end) = after.find('`') {
            let sym = after[..end].trim().to_lowercase();
            if sym.len() >= 3
                && sym.len() <= 40
                && sym
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b':' | b'-'))
            {
                entities.insert(format!("sym:{sym}"));
            }
            rest = &after[end + 1..];
        } else {
            break;
        }
    }

    // Scan whitespace-delimited tokens for @actors, project:<slug>, dates, and key terms
    for raw_tok in text.split_whitespace() {
        let trimmed = raw_tok.trim_matches(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '@' | ':' | '-' | '_' | '.'));
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_lowercase();

        // YYYY-MM-DD
        if lower.len() >= 10 {
            let prefix = &lower.as_bytes()[..10];
            if prefix[0..4].iter().all(|b| b.is_ascii_digit())
                && prefix[4] == b'-'
                && prefix[5..7].iter().all(|b| b.is_ascii_digit())
                && prefix[7] == b'-'
                && prefix[8..10].iter().all(|b| b.is_ascii_digit())
            {
                if let Ok(d) = std::str::from_utf8(prefix) {
                    dates.insert(d.to_string());
                }
            }
        }

        if let Some(handle) = lower.strip_prefix('@') {
            let clean = handle.trim_end_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-');
            if clean.len() >= 2 && clean.len() <= 32 {
                entities.insert(format!("actor:{clean}"));
            }
            continue;
        }

        if let Some(proj) = lower.strip_prefix("project:") {
            let clean = proj.trim_end_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
            if clean.len() >= 2 && clean.len() <= 32 {
                entities.insert(format!("project:{clean}"));
            }
            continue;
        }

        if let Some(client) = lower.strip_prefix("client:") {
            let clean = client.trim_end_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
            if clean.len() >= 2 && clean.len() <= 32 {
                entities.insert(format!("client:{clean}"));
            }
            continue;
        }

        let clean_word = lower.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_');
        if clean_word.len() >= 4
            && clean_word.len() <= 32
            && !STOPWORDS.contains(&clean_word)
            && !clean_word.bytes().all(|b| b.is_ascii_digit())
            && entities.len() < 24
        {
            entities.insert(format!("term:{clean_word}"));
        }
    }

    ExtractedGraphSignals {
        wiki_links: wiki_links.into_iter().collect(),
        entities: entities.into_iter().take(24).collect(),
        dates: dates.into_iter().collect(),
    }
}

/// Evaluates bi-temporal validity (`valid_from <= valid_at < valid_to`) AND
/// transaction-time ledger visibility (`tx_from <= tx_at < tx_to`).
pub fn is_edge_active(
    valid_from_ms: i64,
    valid_to_ms: Option<i64>,
    tx_from_ms: i64,
    tx_to_ms: Option<i64>,
    valid_at_ms: i64,
    tx_at_ms: i64,
) -> bool {
    valid_from_ms <= valid_at_ms
        && valid_to_ms.map_or(true, |end| valid_at_ms < end)
        && tx_from_ms <= tx_at_ms
        && tx_to_ms.map_or(true, |end| tx_at_ms < end)
}

/// ACT-R base-level activation equation:
/// $B_i(t) = \ln \sum_k \max(t - t_k, 1)^{-0.5}$, mapped via sigmoid into (0, 1).
pub fn actr_activation(now_ms: i64, access_timestamps_ms: &[i64]) -> f64 {
    if access_timestamps_ms.is_empty() {
        return 0.25;
    }
    let sum: f64 = access_timestamps_ms
        .iter()
        .map(|&ts| {
            let age_secs = ((now_ms.saturating_sub(ts)) as f64 / 1000.0).max(1.0);
            age_secs.powf(-0.5)
        })
        .sum();
    let base_level = sum.max(1e-9).ln();
    round6(1.0 / (1.0 + (-(base_level + 2.0) / 1.5).exp()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphPassageNode {
    pub id: String,
    pub slug: String,
    #[serde(default)]
    pub sphere: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub text: String,
    #[serde(default)]
    pub topic: String,
    #[serde(default)]
    pub lexical_score: f64,
    #[serde(default)]
    pub access_timestamps_ms: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BiTemporalEdgeInput {
    pub source_slug: String,
    pub target_key: String,
    pub relation: String,
    #[serde(default = "default_edge_weight")]
    pub weight: f64,
    #[serde(default)]
    pub valid_from_ms: i64,
    #[serde(default)]
    pub valid_to_ms: Option<i64>,
    #[serde(default)]
    pub tx_from_ms: i64,
    #[serde(default)]
    pub tx_to_ms: Option<i64>,
}

fn default_edge_weight() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphRankInput {
    pub query: String,
    #[serde(default)]
    pub allowed_spheres: Vec<String>,
    pub now_ms: i64,
    #[serde(default)]
    pub valid_at_ms: Option<i64>,
    #[serde(default)]
    pub tx_at_ms: Option<i64>,
    #[serde(default)]
    pub nodes: Vec<GraphPassageNode>,
    #[serde(default)]
    pub edges: Vec<BiTemporalEdgeInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RankedMemoryNode {
    pub id: String,
    pub slug: String,
    pub total_score: f64,
    pub ppr_score: f64,
    pub actr_score: f64,
    pub vector_score: f64,
    pub superseded: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GraphRankOutput {
    pub ranked: Vec<RankedMemoryNode>,
    pub filtered_nodes: usize,
    pub active_edges: usize,
}

fn add_undirected(adj: &mut [BTreeMap<usize, f64>], u: usize, v: usize, weight: f64) {
    if u == v || weight <= 0.0 {
        return;
    }
    *adj[u].entry(v).or_insert(0.0) += weight;
    *adj[v].entry(u).or_insert(0.0) += weight;
}

/// Lattice-Constrained Personalized PageRank over a strictly projected dual Passage–Entity subgraph.
/// Secret/out-of-sphere nodes & edges are removed BEFORE constructing the graph so forbidden nodes
/// contribute zero degree normalization and zero random-walk probability mass.
pub fn rank_memory_graph(input: &GraphRankInput) -> GraphRankOutput {
    let valid_at = input.valid_at_ms.unwrap_or(input.now_ms);
    let tx_at = input.tx_at_ms.unwrap_or(input.now_ms);

    let mut allowed_nodes: Vec<&GraphPassageNode> = input
        .nodes
        .iter()
        .filter(|n| {
            let sphere_opt = if n.sphere.is_empty() { None } else { Some(n.sphere.as_str()) };
            let tags_opt = if n.tags.is_empty() { None } else { Some(n.tags.as_slice()) };
            page_matches_spheres(Some(&n.slug), tags_opt, sphere_opt, &input.allowed_spheres)
        })
        .collect();

    // Sort strictly by id so floating point summation is deterministic regardless of input permutation.
    allowed_nodes.sort_by(|a, b| a.id.cmp(&b.id));
    let n = allowed_nodes.len();
    if n == 0 {
        return GraphRankOutput {
            ranked: Vec::new(),
            filtered_nodes: input.nodes.len(),
            active_edges: 0,
        };
    }

    let mut slug_to_nodes: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut allowed_slugs: BTreeSet<String> = BTreeSet::new();
    for (idx, node) in allowed_nodes.iter().enumerate() {
        allowed_slugs.insert(node.slug.clone());
        slug_to_nodes.entry(node.slug.clone()).or_default().push(idx);
    }

    let node_signals: Vec<ExtractedGraphSignals> = allowed_nodes
        .iter()
        .map(|node| extract_graph_signals(&node.text))
        .collect();

    let active_edges: Vec<&BiTemporalEdgeInput> = input
        .edges
        .iter()
        .filter(|e| {
            is_edge_active(e.valid_from_ms, e.valid_to_ms, e.tx_from_ms, e.tx_to_ms, valid_at, tx_at)
                && allowed_slugs.contains(&e.source_slug)
                && (e.target_key.contains(':') || allowed_slugs.contains(&e.target_key))
        })
        .collect();

    // Discover virtual vertices deterministically in lexicographical order
    let mut virtual_keys: BTreeSet<String> = BTreeSet::new();
    for sig in &node_signals {
        for ent in &sig.entities {
            virtual_keys.insert(ent.clone());
        }
        for link in &sig.wiki_links {
            if !allowed_slugs.contains(link)
                && page_matches_spheres(Some(link), None, None, &input.allowed_spheres)
            {
                virtual_keys.insert(format!("slug:{link}"));
            }
        }
    }
    for edge in &active_edges {
        if edge.target_key.contains(':') {
            virtual_keys.insert(edge.target_key.clone());
        }
    }

    let virtual_map: BTreeMap<String, usize> = virtual_keys
        .into_iter()
        .enumerate()
        .map(|(i, key)| (key, n + i))
        .collect();
    let total_vertices = n + virtual_map.len();
    let mut adj: Vec<BTreeMap<usize, f64>> = vec![BTreeMap::new(); total_vertices];

    for (i, sig) in node_signals.iter().enumerate() {
        for ent in &sig.entities {
            if let Some(&v) = virtual_map.get(ent) {
                add_undirected(&mut adj, i, v, 0.6);
            }
        }
        for link in &sig.wiki_links {
            if let Some(targets) = slug_to_nodes.get(link) {
                for &j in targets {
                    add_undirected(&mut adj, i, j, 1.0);
                }
            } else if let Some(&v) = virtual_map.get(&format!("slug:{link}")) {
                add_undirected(&mut adj, i, v, 0.5);
            }
        }
    }

    let mut superseded_slugs: BTreeSet<String> = BTreeSet::new();
    for edge in &active_edges {
        let Some(src_nodes) = slug_to_nodes.get(&edge.source_slug) else {
            continue;
        };
        let factor = match edge.relation.as_str() {
            "refine" => 1.25,
            "mentions" | "body" => 1.0,
            "duplicate" => 0.9,
            "supersede" | "contradict" => {
                superseded_slugs.insert(edge.target_key.clone());
                0.5
            }
            _ => 0.8,
        };
        let w = edge.weight.clamp(0.1, 2.0) * factor;
        if let Some(dst_nodes) = slug_to_nodes.get(&edge.target_key) {
            for &u in src_nodes {
                for &v in dst_nodes {
                    add_undirected(&mut adj, u, v, w);
                }
            }
        } else if let Some(&v) = virtual_map.get(&edge.target_key) {
            for &u in src_nodes {
                add_undirected(&mut adj, u, v, w);
            }
        }
    }

    let q_vec = embed_text_64(&input.query);
    let q_sig = extract_graph_signals(&input.query);

    let max_lex = allowed_nodes
        .iter()
        .map(|node| if node.lexical_score.is_finite() { node.lexical_score.max(0.0) } else { 0.0 })
        .fold(0.0_f64, f64::max)
        .max(1e-9);

    let mut lex_norms = Vec::with_capacity(n);
    let mut vec_scores = Vec::with_capacity(n);
    let mut seed = vec![0.0_f64; total_vertices];

    for (i, node) in allowed_nodes.iter().enumerate() {
        let lex_raw = if node.lexical_score.is_finite() { node.lexical_score.max(0.0) } else { 0.0 };
        let lex_norm = (lex_raw / max_lex).clamp(0.0, 1.0);
        let node_vec = embed_text_64(&node.text);
        let cos = cosine_similarity_64(&q_vec, &node_vec).max(0.0);
        lex_norms.push(lex_norm);
        vec_scores.push(cos);
        seed[i] = 0.6 * lex_norm + 0.4 * cos;
    }

    for ent in &q_sig.entities {
        if let Some(&v) = virtual_map.get(ent) {
            seed[v] = 0.5;
        }
    }

    let seed_sum: f64 = seed.iter().sum();
    if seed_sum > 1e-12 {
        for s in &mut seed {
            *s /= seed_sum;
        }
    } else {
        let uni = 1.0 / (n as f64);
        for s in seed.iter_mut().take(n) {
            *s = uni;
        }
    }

    let deg: Vec<f64> = adj
        .iter()
        .map(|nbrs| nbrs.values().sum::<f64>())
        .collect();

    let mut p = seed.clone();
    let restart = 0.20_f64;
    for _ in 0..20 {
        let mut next = vec![0.0_f64; total_vertices];
        let mut dangling = 0.0_f64;
        for (u, &prob) in p.iter().enumerate() {
            if prob <= 0.0 {
                continue;
            }
            if deg[u] <= 1e-12 {
                dangling += prob;
            } else {
                for (&v, &w) in &adj[u] {
                    next[v] += (1.0 - restart) * prob * (w / deg[u]);
                }
            }
        }
        for u in 0..total_vertices {
            next[u] += (restart + (1.0 - restart) * dangling) * seed[u];
        }
        p = next;
    }

    let max_ppr = p
        .iter()
        .take(n)
        .copied()
        .fold(0.0_f64, f64::max)
        .max(1e-12);

    let mut ranked: Vec<RankedMemoryNode> = allowed_nodes
        .iter()
        .enumerate()
        .map(|(i, node)| {
            let superseded = superseded_slugs.contains(&node.slug);
            let penalty = if superseded { 0.35 } else { 1.0 };
            let ppr_score = round6((p[i] / max_ppr).clamp(0.0, 1.0));
            let actr_score = actr_activation(input.now_ms, &node.access_timestamps_ms);
            let vector_score = round6(vec_scores[i]);
            let total_score = round6(
                penalty
                    * (0.42 * lex_norms[i]
                        + 0.23 * vec_scores[i]
                        + 0.20 * ppr_score
                        + 0.15 * actr_score),
            );
            RankedMemoryNode {
                id: node.id.clone(),
                slug: node.slug.clone(),
                total_score,
                ppr_score,
                actr_score,
                vector_score,
                superseded,
            }
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.total_score
            .partial_cmp(&a.total_score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });

    GraphRankOutput {
        ranked,
        filtered_nodes: input.nodes.len().saturating_sub(n),
        active_edges: active_edges.len(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmodularCandidate {
    pub id: String,
    pub topic: String,
    pub score: f64,
    pub byte_cost: usize,
    #[serde(default)]
    pub entities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmodularPackInput {
    pub candidates: Vec<SubmodularCandidate>,
    pub budget_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SubmodularPackOutput {
    pub selected_ids: Vec<String>,
    pub total_value: f64,
    pub used_bytes: usize,
    pub budget_bytes: usize,
    pub dropped: usize,
}

fn greedy_submodular_pass(
    candidates: &[SubmodularCandidate],
    budget_bytes: usize,
    by_density: bool,
) -> (Vec<String>, f64, usize) {
    if budget_bytes == 0 || candidates.is_empty() {
        return (Vec::new(), 0.0, 0);
    }
    let mut remaining: Vec<usize> = (0..candidates.len()).collect();
    let mut topic_counts: BTreeMap<&str, usize> = BTreeMap::new();
    let mut covered_entities: BTreeSet<&str> = BTreeSet::new();
    let mut selected_ids: Vec<String> = Vec::new();
    let mut used_bytes: usize = 0;
    let mut total_value: f64 = 0.0;

    loop {
        let mut best_pos: Option<usize> = None;
        let mut best_key = -1.0_f64;
        let mut best_gain = 0.0_f64;

        for (pos, &idx) in remaining.iter().enumerate() {
            let item = &candidates[idx];
            if used_bytes.saturating_add(item.byte_cost) > budget_bytes {
                continue;
            }
            let repeats = *topic_counts.get(item.topic.as_str()).unwrap_or(&0) as f64;
            let base = if item.score.is_finite() && item.score > 0.0 {
                item.score
            } else {
                0.001
            };
            let new_entities = item
                .entities
                .iter()
                .filter(|e| !covered_entities.contains(e.as_str()))
                .count() as f64;
            let marginal_gain = base / (1.0 + repeats) + 0.08 * new_entities;
            let key = if by_density {
                marginal_gain / (item.byte_cost.max(1) as f64)
            } else {
                marginal_gain
            };
            if key > best_key
                || ((key - best_key).abs() <= 1e-12
                    && best_pos
                        .map(|bp| item.id < candidates[remaining[bp]].id)
                        .unwrap_or(false))
            {
                best_key = key;
                best_gain = marginal_gain;
                best_pos = Some(pos);
            }
        }

        let Some(pos) = best_pos else {
            break;
        };
        let idx = remaining.remove(pos);
        let item = &candidates[idx];
        used_bytes += item.byte_cost;
        total_value += best_gain;
        *topic_counts.entry(item.topic.as_str()).or_insert(0) += 1;
        for e in &item.entities {
            covered_entities.insert(e.as_str());
        }
        selected_ids.push(item.id.clone());
    }

    (selected_ids, round6(total_value), used_bytes)
}

/// Knapsack-constrained monotone submodular maximization: compares pure marginal-gain
/// vs marginal-gain-per-byte greedy solutions ($\frac{1}{2}(1 - 1/e)$ approximation).
pub fn pack_submodular_recall(input: &SubmodularPackInput) -> SubmodularPackOutput {
    let mut sorted = input.candidates.clone();
    sorted.sort_by(|a, b| a.id.cmp(&b.id));

    let (ids_gain, val_gain, bytes_gain) = greedy_submodular_pass(&sorted, input.budget_bytes, false);
    let (ids_dens, val_dens, bytes_dens) = greedy_submodular_pass(&sorted, input.budget_bytes, true);

    let (selected_ids, total_value, used_bytes) = if val_dens > val_gain {
        (ids_dens, val_dens, bytes_dens)
    } else {
        (ids_gain, val_gain, bytes_gain)
    };
    let dropped = sorted.len().saturating_sub(selected_ids.len());
    SubmodularPackOutput {
        selected_ids,
        total_value,
        used_bytes,
        budget_bytes: input.budget_bytes,
        dropped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_cross_sphere_ppr_leakage() {
        let now = 1_796_000_000_000_i64;
        let work_nodes = vec![
            GraphPassageNode {
                id: "w1".into(),
                slug: "work/api-design".into(),
                sphere: "work".into(),
                tags: vec![],
                text: "Gateway API uses `atlas_router` project:atlas with @claude".into(),
                topic: "work/api-design".into(),
                lexical_score: 0.7,
                access_timestamps_ms: vec![now - 5_000],
            },
            GraphPassageNode {
                id: "w2".into(),
                slug: "work/unrelated".into(),
                sphere: "work".into(),
                tags: vec![],
                text: "Weekly cafeteria menu updated".into(),
                topic: "work/unrelated".into(),
                lexical_score: 0.1,
                access_timestamps_ms: vec![],
            },
        ];

        let mut with_secret_personal = work_nodes.clone();
        for i in 0..8 {
            with_secret_personal.push(GraphPassageNode {
                id: format!("p{i}"),
                slug: format!("personal/health-{i}"),
                sphere: "personal".into(),
                tags: vec!["personal".into()],
                text: "Secret medical therapy note referencing `atlas_router` project:atlas @claude".into(),
                topic: format!("personal/health-{i}"),
                lexical_score: 0.99,
                access_timestamps_ms: vec![now],
            });
        }

        let secret_edges = vec![BiTemporalEdgeInput {
            source_slug: "personal/health-0".into(),
            target_key: "work/unrelated".into(),
            relation: "mentions".into(),
            weight: 10.0,
            valid_from_ms: 0,
            valid_to_ms: None,
            tx_from_ms: 0,
            tx_to_ms: None,
        }];

        let out_clean = rank_memory_graph(&GraphRankInput {
            query: "atlas_router api".into(),
            allowed_spheres: vec!["work".into()],
            now_ms: now,
            valid_at_ms: None,
            tx_at_ms: None,
            nodes: work_nodes,
            edges: vec![],
        });

        let out_with_secret = rank_memory_graph(&GraphRankInput {
            query: "atlas_router api".into(),
            allowed_spheres: vec!["work".into()],
            now_ms: now,
            valid_at_ms: None,
            tx_at_ms: None,
            nodes: with_secret_personal,
            edges: secret_edges,
        });

        assert_eq!(out_clean.ranked, out_with_secret.ranked);
        assert_eq!(out_with_secret.filtered_nodes, 8);
    }

    #[test]
    fn bitemporal_as_of_tracks_supersession() {
        let t1 = 1_000_000_i64;
        let t2 = 2_000_000_i64;
        let t3 = 3_000_000_i64;
        let nodes = vec![
            GraphPassageNode {
                id: "n_old".into(),
                slug: "projects/auth-v1".into(),
                sphere: "projects".into(),
                tags: vec![],
                text: "Session cookies use HS256 secret token validation".into(),
                topic: "projects/auth".into(),
                lexical_score: 0.9,
                access_timestamps_ms: vec![t1],
            },
            GraphPassageNode {
                id: "n_new".into(),
                slug: "projects/auth-v2".into(),
                sphere: "projects".into(),
                tags: vec![],
                text: "Session cookies migrated to Ed25519 asymmetric verification".into(),
                topic: "projects/auth".into(),
                lexical_score: 0.75,
                access_timestamps_ms: vec![t2],
            },
        ];
        let edges = vec![BiTemporalEdgeInput {
            source_slug: "projects/auth-v2".into(),
            target_key: "projects/auth-v1".into(),
            relation: "supersede".into(),
            weight: 1.0,
            valid_from_ms: t2,
            valid_to_ms: None,
            tx_from_ms: t2,
            tx_to_ms: None,
        }];

        let before = rank_memory_graph(&GraphRankInput {
            query: "Session cookies".into(),
            allowed_spheres: vec!["all".into()],
            now_ms: t3,
            valid_at_ms: Some(t1 + 500),
            tx_at_ms: Some(t1 + 500),
            nodes: nodes.clone(),
            edges: edges.clone(),
        });
        assert!(!before.ranked.iter().find(|r| r.id == "n_old").unwrap().superseded);
        assert_eq!(before.ranked[0].id, "n_old");

        let after = rank_memory_graph(&GraphRankInput {
            query: "Session cookies".into(),
            allowed_spheres: vec!["all".into()],
            now_ms: t3,
            valid_at_ms: Some(t3),
            tx_at_ms: Some(t3),
            nodes,
            edges,
        });
        assert!(after.ranked.iter().find(|r| r.id == "n_old").unwrap().superseded);
        assert_eq!(after.ranked[0].id, "n_new");
    }

    #[test]
    fn actr_rewards_recency_and_frequency() {
        let now = 10_000_000_i64;
        let baseline = actr_activation(now, &[]);
        let stale = actr_activation(now, &[now - 8_000_000]);
        let recent_single = actr_activation(now, &[now - 5_000]);
        let recent_frequent = actr_activation(now, &[now - 60_000, now - 10_000, now - 2_000]);
        assert!(baseline < recent_single);
        assert!(stale < recent_single);
        assert!(recent_single < recent_frequent);
    }

    #[test]
    fn submodular_knapsack_prefers_diverse_coverage_under_4kb() {
        let out = pack_submodular_recall(&SubmodularPackInput {
            budget_bytes: 1200,
            candidates: vec![
                SubmodularCandidate {
                    id: "c1".into(),
                    topic: "auth".into(),
                    score: 0.9,
                    byte_cost: 400,
                    entities: vec!["sym:oauth".into(), "actor:claude".into()],
                },
                SubmodularCandidate {
                    id: "c2".into(),
                    topic: "auth".into(),
                    score: 0.88,
                    byte_cost: 400,
                    entities: vec!["sym:oauth".into()],
                },
                SubmodularCandidate {
                    id: "c3".into(),
                    topic: "billing".into(),
                    score: 0.82,
                    byte_cost: 400,
                    entities: vec!["sym:stripe".into(), "project:billing".into()],
                },
                SubmodularCandidate {
                    id: "huge".into(),
                    topic: "huge".into(),
                    score: 9.0,
                    byte_cost: 3500,
                    entities: vec!["sym:none".into()],
                },
            ],
        });
        assert!(out.used_bytes <= 1200);
        assert!(out.selected_ids.contains(&"c1".to_string()));
        assert!(out.selected_ids.contains(&"c3".to_string()));
        assert!(!out.selected_ids.contains(&"huge".to_string()));
    }
}
