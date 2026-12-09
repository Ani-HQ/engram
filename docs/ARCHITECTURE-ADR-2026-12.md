# Engram Next-Generation Architecture Decision Record (2026-12)

Finalized 9 December 2026. Locks the 12 core architectural decisions governing Engram's evolution across scoped multi-agent sharing, free-flowing workboard handoffs, zero-friction cloud & desktop setup, and phased Rust/memory-engine architecture.

## Locked Decisions (D1–D12)

### Branch 1 — Scoped Sharing, Trust Boundaries & Privacy Enforcement
- **D1 — Tiered trust:** Conformal-bounded auto-scoping across a person's own connected agents (Personal ChatGPT, Business ChatGPT, Claude, Gemini, Grok Bot, local coding agents), failing closed to 1-tap Approvals for ambiguous or mixed-sensitivity notes. Cross-person team shares stay manual-review by default (with opt-in standing rules).
- **D2 — Database isolation:** Logical compartments (spheres) inside one personal database (lattice labels + DB-enforced filtering) for personal scopes; separate physical databases and isolated roles for Team/Org boundaries.
- **D3 — Anti-laundering:** Soft session-taint + conformal check — track read spheres per session; raise conformal scrutiny and quarantine writes to broader spheres if they fail the clean-work threshold or overlap sensitive terms, stamping immutable provenance on every write.
- **D4 — Hybrid 3-tier classifier:** Deterministic toggles/rules always work with zero AI; a lightweight first-party/local ONNX classifier handles routine conformal scoring with zero third-party data transfer; optional Jev handles complex natural-language policy compilation (with plain-English back-translation and 1:1 toggle parity) and gray-zone note splitting.

### Branch 2 — Free-Flowing Workboard & Clockwork Cross-Agent Handoffs
- **D5 — Concurrent multi-agent writes:** Field-level Causal CRDT + Multi-Value Register (MV-Register) conflicts (upgrading `gateway/src/continuation.ts`). Non-overlapping updates auto-merge mathematically; same-field semantic collisions remain visible as explicit conflicting branches.
- **D6 — Handoff pickup & autonomous wake-up:** Hybrid pull + bounded wake-up. Reactive agents auto-load a uniquely matched canvas on session start (1-line picker on ties). Autonomous cloud agents (ChatGPT Dots via MCP Events/Subscriptions, Grok Bot via webhook/routine) wake up only for explicitly enabled signals, bounded by a strict hop-TTL (max 3 hops) and per-canvas rate cap.
- **D7 — Personal ↔ Team canvas boundary:** Single-home canvas + one-click Promote/Mirror to Team. Every canvas lives in either a personal sphere or a team workspace; promoting selects exact facets to cross over, keeping private personal facets strictly in the personal DB.

### Branch 3 — Zero-Friction Setup, Cloud Interop & Native Daemon (`engramd`)
- **D8 — Cloud chat agent OAuth & URLs:** Canonical `https://engram.ani.computer/mcp` endpoint (supporting official 1-click directories for Claude, ChatGPT, Grok, and Gemini via MCP `2026-07-28` CIMD) with a 3-second interactive OAuth Scope Picker (connection naming + live-editable spheres), plus optional `/mcp/p/<profile>` scoped URLs when a user needs two simultaneous connectors in one chat account.
- **D9 — Local daemon (`engramd`) v1 scope:** Thin local hub + encrypted hot cache in Rust — single root credential in OS Keychain, localhost/Unix-socket MCP hub, 2–5 ms native `engram-hook`, `<2 ms` local `git` handoff verification, encrypted SQLite hot cache for active canvases/recent recalls, durable offline write-ahead queue syncing to Engram Cloud, plus `.mcpb` bundle for Claude Desktop.
- **D10 — OS & packaging rollout:** Signed macOS menu-bar app (`.dmg` + Homebrew cask) plus headless static Rust binaries for Linux/Windows/devboxes (npm `optionalDependencies` / `curl`) in v1; signed Windows `.msi` tray app in v1.1.

### Branch 4 — Memory Engine, Language Strategy & Sequencing
- **D11 — `gbrain` & Rust `engram-core` strategy:** Planned phased replacement of `gbrain`. Keep `gbrain` running during Phases 0–1; introduce shared Rust `engram-core` (redactor, lattice, conformal gate, CRDT, PPR) for `engramd` and `gateway` (via N-API); replace `gbrain` subprocesses in Phase 3 with native Postgres/`pgvector` + Rust bi-temporal graph, lattice-constrained Personalized PageRank, ACT-R decay, and submodular wire-budget packing.
- **D12 — Execution sequence & legacy hygiene:** Phase 0 (P0 security/production fixes + retire `shim/capture.js` + `tsc --noEmit` CI) → Phase 1A (Cloud Interop Wedge: CIMD, Scope Picker, Claude Mobile / ChatGPT Dots / Grok Bot, MCP Events) → Phase 1B (Rust `engram-core` + `engramd` macOS menu-bar app) → Phase 2 (Spheres, NL policy compiler, conformal auto-scoping, CRDT Workboard) → Phase 3 (Native bi-temporal graph memory engine & `gbrain` retirement).
