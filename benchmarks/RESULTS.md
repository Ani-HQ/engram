# Engram Benchmark Results

Reproducible quality, compartment-isolation, multi-agent concurrency, and real-hardware latency measurements for Engram's Rust `engram-core` (`bun:ffi`), `engramd` / `engram-hook`, and PostgreSQL 16 + `pgvector` stack.

- **Recorded (UTC):** `2026-12-14T07:30:26.233Z`
- **Git commit:** `da9fcd9`
- **Hardware / OS:** `Apple M4` (10 logical cores) · `darwin 25.3.0 (arm64)`
- **Runtime:** Bun `1.3.10` · `rustc 1.99.1 (58cf8f9c3 2026-10-13)` · `PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) on aarch64-unknown-linux-gnu`
- **External LLM API cost:** **`$0.00`** (zero LLM calls on the hot write/recall path)
- **Reproduce locally (~20s):** `cargo build --release --workspace && bun benchmarks/run.ts`
- **Raw machine-readable output:** [`benchmarks/results/latest.json`](results/latest.json)

---

## 1. Retrieval Accuracy, Isolation & Multi-Agent Concurrency

| Benchmark Dimension | Sample Size ($N$) | Standard Baseline | Engram (Rust + Postgres 16) |
| :--- | :--- | :--- | :--- |
| **Active Truth Top-1 Accuracy** *(after $v_1 \to v_2 \to v_3$ superseding)* | 120 queries (12 subsystems) | 7.5% *(Cosine Top-$K$)* | **100%** *(Bi-Temporal PPR)* |
| **Stale Decision Poisoning Rate** *(superseded rule in Top-2)* | 120 queries | 100% *(Cosine Top-$K$)* | **0%** *(lower is better)* |
| **1-Hop Linked Dependency Recall@2** *(`[[wiki-link]]` companion rule)* | 120 queries | 0% *(Cosine Top-$K$)* | **54.2%** *(PPR graph diffusion)* |
| **Bi-Temporal Time-Travel Audit Replay** *(`as-of` $T - 20\text{d}$)* | 120 queries | N/A *(overwritten or mixed)* | **100%** |
| **Cross-Compartment & Client-Bleed Leakage** *(adversarial high-cosine traps)* | 120 queries | 100% *(Unscoped Vector)* | **0%** *(Sphere-clamped PPR)* |
| **Mixed Personal/Client Write Leak Rate** *(write-time boundary)* | 40 mixed/tainted + 40 clean | 100% *(Single-label argmax)* | **0%** *(100% quarantined · 100% clean auto-filed)* |
| **Distinct Entity Coverage in 768 B Budget** *(strict wire budget)* | 80 recall bundles | 14.3% *(Score Top-$K$, 66.7% dupes)* | **100%** *(Submodular Knapsack, 0% dupes)* |
| **8-Agent Concurrent Checkpoint Survival** *(parallel Workboard writes)* | 800 writes (100 rounds $\times$ 8 agents) | 12.5% *(SQL row overwrite)* | **100%** *(100% order-commutative)* |

---

## 2. Measured Hardware Latency & Native Binary Footprint

| Operation | Iterations | `p50` | `p95` | `p99` |
| :--- | :--- | :--- | :--- | :--- |
| **Rust FFI Compartment Lattice + Split Conformal Check** | 1,000 | **8.6 µs** | 12.7 µs | 46.4 µs |
| **Rust FFI 3-Way Secret Redactor (`redact.rs`)** | 1,000 | **1.3 µs** | 1.7 µs | 6.2 µs |
| **Rust FFI 48-Node Bi-Temporal PPR + Submodular Knapsack** | 500 | **0.45 ms** | 0.75 ms | 1.52 ms |
| **PostgreSQL 16 + `pgvector` HNSW + FTS + Rust PPR Round-Trip** | 200 (240 rows) | **2.59 ms** | 8.61 ms | 15.14 ms |
| **Native `engram-hook` $\leftrightarrow$ `engramd` Unix-Socket Process Spawn + WAL** | 100 spawns | **4.96 ms** | 8.15 ms | 14.53 ms |

### Compiled Native Footprint (Zero JVM / Zero PyTorch / Single Postgres Database)

- `engram-hook`: **1.55 MiB**
- `libengram_core_ffi`: **1.92 MiB**
- `engramd`: **5.16 MiB**
- Backing database: **1** (`PostgreSQL 16 + pgvector`) — no Neo4j JVM, no ChromaDB, no Redis required.
