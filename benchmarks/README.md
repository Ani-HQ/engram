# Engram Reproducible Multi-Agent Benchmark Suite

This directory contains an open, `$0.00`-API-cost, deterministic benchmark harness that tests Engram's compiled Rust `engram-core` (`bun:ffi`), `engramd` / `engram-hook` native binaries, and real PostgreSQL 16 + `pgvector` engine head-to-head against standard single-store baselines.

## Reproduce in ~20 Seconds

Prerequisites: Bun `1.3+`, Rust `cargo`, and Docker (used only to launch a throwaway `pgvector/pgvector:pg16` container on `127.0.0.1:15439` if `ENGRAM_BENCH_DB_URL` is not set).

```bash
cargo build --release --workspace
bun benchmarks/run.ts
```

Every run regenerates:
- [`RESULTS.md`](RESULTS.md) — formatted tables with exact commit SHA, hardware specs, sample counts, and quantiles.
- [`results/latest.json`](results/latest.json) — machine-readable JSON output for every suite.

## Third-Party Public Benchmark: `LongMemEval-S` (500 Questions, `$0.00` Cost)

Evaluates Engram's compiled Rust retrieval engine (`engram_rank_memory_graph` via `bun:ffi`) across HuggingFace [`xiaowu0162/longmemeval-cleaned`](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) (`longmemeval_s_cleaned.json`) at `$0.00` external API cost:

```bash
cargo build --release -p engram-core-ffi
bun benchmarks/longmemeval.ts
```

Downloads and SHA-256-verifies the dataset into `benchmarks/.cache/` (gitignored) on first run and writes [`results/longmemeval.json`](results/longmemeval.json).

## What Each Suite Tests (and Exact Baselines)

1. **Temporal Superseding & 1-Hop Linked Dependency Recall (`N = 120` queries across 12 subsystems):**
   - Each subsystem evolves architecture rules from `v1` (legacy) → `v2` (interim) → `v3` (current active truth) plus a `[[wiki-linked]]` companion safety rule. Historical versions intentionally carry high lexical overlap with developer queries.
   - *Baseline:* Hybrid lexical (`0.6`) + 64-d signed-hash cosine similarity (`0.4`) Top-$K$ without bi-temporal supersession edges or Personalized PageRank graph diffusion.
   - *Engram:* Active bi-temporal edge evaluation (`valid_from <= t < valid_to`, `tx_from <= t < tx_to`) + Personalized PageRank + ACT-R activation via `engram_rank_memory_graph` (`bun:ffi`), plus historical time-travel replay `as-of` $T - 20\text{d}$.
2. **Cross-Compartment & Client-Bleed Isolation (`N = 120` adversarial recall queries):**
   - Workspace holds `personal/*`, `work/*`, `projects/*`, `clients/acme/*`, and `clients/globex/*`. Unauthorized drawers contain adversarial trap notes repeating exact query tokens (`0.95–0.99` match) and cross-compartment `[[wiki-links]]`.
   - *Baseline:* Unscoped workspace Top-2 retrieval.
   - *Engram:* Rust lattice filter (`engram_page_matches_spheres`) + sphere-clamped Personalized PageRank (`zero_cross_sphere_ppr_leakage`).
3. **Write-Time Mixed-Sensitivity Quarantine (`N = 80` writes: 40 single-sphere + 40 mixed personal/client or personal-tainted writes):**
   - *Baseline:* Single-label argmax classifier filing directly into the top-scoring compartment without quarantine.
   - *Engram:* Split Conformal Prediction + session taint check (`engram_evaluate_conformal_scope`), quarantining and paragraph-splitting whenever $|C_\alpha(x)| > 1$, `mixed_sensitivity`, or `taint_overlap` holds.
4. **Strict 768-Byte Wire-Budget Context Packing (`N = 80` bundles):**
   - Candidate pool contains 5 high-score near-duplicate chunks on the primary topic + 4 concise companion chunks covering distinct operational entities.
   - *Baseline:* Score-sorted greedy Top-$K$ truncation under `768 B`.
   - *Engram:* Two-pass Knapsack-Constrained Monotone Submodular Maximization (`engram_pack_submodular_recall`).
5. **8-Agent Concurrent Workboard Checkpoints (`100` rounds, `800` parallel writes):**
   - Eight concurrent agents (`claude-code`, `codex`, `antigravity`, `cursor`, `chatgpt`, `gemini-cli`, `devin`, `openclaw`) simultaneously checkpoint plan steps and concurrent `next` proposals.
   - *Baseline:* SQL row Last-Write-Wins overwrite.
   - *Engram:* Causal vector-clock `MvRegister` + `LWW-Element-Set` CRDT (`engram_merge_canvas_crdt`), verified across forward and reverse arrival orders.
6. **Measured Real-Hardware Latencies (`p50 / p95 / p99`):**
   - Warm `performance.now()` measurements across Rust FFI lattice/conformal checks (`1,000` calls), 3-way secret redaction (`1,000` calls), 48-node PPR + submodular packing (`500` calls), live PostgreSQL 16 + `pgvector` HNSW + GIN FTS + PPR queries (`200` queries), and real OS process spawns of `engram-hook` over a live `engramd` Unix domain socket (`100` spawns).
