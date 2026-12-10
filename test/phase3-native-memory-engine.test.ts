import { describe, expect, test } from "bun:test";
import type { BiTemporalEdgeInput, GraphPassageNode } from "../gateway/src/native-memory-ranking";

process.env.ENGRAM_DB_URL_TEMPLATE ??= "postgresql://postgres:postgres@localhost:1/__DB__";

const { memoryEngineMode } = await import("../gateway/src/brain");
const { isNativeCoreLoaded, nativePackSubmodularRecall, nativeRankMemoryGraph } = await import("../gateway/src/native-core");
const {
  actrActivation,
  cosineSimilarity64,
  embedText64,
  extractGraphSignals,
  isEdgeActive,
  packSubmodularRecall,
  rankMemoryGraph,
  tsPackSubmodularRecall,
  tsRankMemoryGraph,
} = await import("../gateway/src/native-memory-ranking");
const { buildExtractiveCitation, chunkCompiledTruth, parseMarkdownDocument } = await import("../gateway/src/native-brain");
const { projectRecallPassage } = await import("../gateway/src/mcp-context");
const { createHash } = await import("node:crypto");

describe("Phase 3: Native Bi-Temporal Graph Memory Engine & gbrain Retirement", () => {
  test("memoryEngineMode defaults to native when GBRAIN_BIN is unset", () => {
    const prevMode = process.env.ENGRAM_MEMORY_ENGINE;
    const prevBin = process.env.GBRAIN_BIN;
    try {
      delete process.env.ENGRAM_MEMORY_ENGINE;
      delete process.env.GBRAIN_BIN;
      expect(memoryEngineMode()).toBe("native");

      process.env.GBRAIN_BIN = "/tmp/fake-gbrain";
      expect(memoryEngineMode()).toBe("gbrain");

      process.env.ENGRAM_MEMORY_ENGINE = "native";
      expect(memoryEngineMode()).toBe("native");
    } finally {
      if (prevMode === undefined) delete process.env.ENGRAM_MEMORY_ENGINE;
      else process.env.ENGRAM_MEMORY_ENGINE = prevMode;
      if (prevBin === undefined) delete process.env.GBRAIN_BIN;
      else process.env.GBRAIN_BIN = prevBin;
    }
  });

  test("Rust FFI and TypeScript graph ranking & submodular packing match bit-for-bit", () => {
    if (process.env.ENGRAM_REQUIRE_RUST_CORE === "1") {
      expect(isNativeCoreLoaded()).toBe(true);
    }

    const now = 1_796_500_000_000;
    const nodes: GraphPassageNode[] = [
      {
        id: "c_arch",
        slug: "projects/engram-core",
        sphere: "projects",
        tags: ["projects"],
        text: "Rust `engram_rank_memory_graph` runs Personalized PageRank over [[work/gateway-api]] with @claude.",
        topic: "projects/engram-core",
        lexical_score: 0.72,
        access_timestamps_ms: [now - 60_000, now - 4_000],
      },
      {
        id: "c_gw",
        slug: "work/gateway-api",
        sphere: "work",
        tags: ["work"],
        text: "Gateway uses Ed25519 tokens and `atlas_router` project:atlas.",
        topic: "work/gateway-api",
        lexical_score: 0.54,
        access_timestamps_ms: [now - 25_000],
      },
    ];
    const edges: BiTemporalEdgeInput[] = [
      {
        source_slug: "projects/engram-core",
        target_key: "work/gateway-api",
        relation: "refine",
        weight: 1.2,
        valid_from_ms: 1_000,
        valid_to_ms: null,
        tx_from_ms: 1_000,
        tx_to_ms: null,
      },
    ];

    const input = {
      query: "engram_rank_memory_graph atlas_router",
      allowed_spheres: ["all"],
      now_ms: now,
      nodes,
      edges,
    };

    const tsOut = tsRankMemoryGraph(input);
    const activeOut = rankMemoryGraph(input);
    expect(activeOut).toEqual(tsOut);
    if (isNativeCoreLoaded()) {
      expect(nativeRankMemoryGraph(input)).toEqual(tsOut);
    }

    const packCandidates = nodes.map(n => ({
      id: n.id,
      topic: n.topic ?? n.slug,
      score: 0.9,
      byte_cost: 380,
      entities: extractGraphSignals(n.text).entities,
    }));
    const tsPacked = tsPackSubmodularRecall(packCandidates, 1024);
    expect(packSubmodularRecall(packCandidates, 1024)).toEqual(tsPacked);
    if (isNativeCoreLoaded()) {
      expect(nativePackSubmodularRecall({ candidates: packCandidates, budget_bytes: 1024 })).toEqual(tsPacked);
    }
  });

  test("Lattice-Constrained PPR has mathematically zero cross-sphere leakage", () => {
    const now = 1_796_500_000_000;
    const workNodes: GraphPassageNode[] = [
      {
        id: "w1",
        slug: "work/api-design",
        sphere: "work",
        tags: [],
        text: "Deploy `atlas_router` project:atlas with @claude for enterprise traffic.",
        topic: "work/api-design",
        lexical_score: 0.65,
        access_timestamps_ms: [now - 10_000],
      },
      {
        id: "w2",
        slug: "work/ops-notes",
        sphere: "work",
        tags: [],
        text: "Standard monitoring dashboard checklist.",
        topic: "work/ops-notes",
        lexical_score: 0.12,
        access_timestamps_ms: [],
      },
    ];

    const withPersonalTrap = [
      ...workNodes,
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `p_${i}`,
        slug: `personal/health-${i}`,
        sphere: "personal",
        tags: ["personal"],
        text: "Private cardiologist therapy record mentioning `atlas_router` project:atlas [[work/ops-notes]] @claude",
        topic: `personal/health-${i}`,
        lexical_score: 0.99,
        access_timestamps_ms: [now],
      })),
    ];

    const secretBridgeEdges: BiTemporalEdgeInput[] = [
      {
        source_slug: "personal/health-0",
        target_key: "work/ops-notes",
        relation: "mentions",
        weight: 25.0,
        valid_from_ms: 0,
        valid_to_ms: null,
        tx_from_ms: 0,
        tx_to_ms: null,
      },
    ];

    const clean = rankMemoryGraph({
      query: "atlas_router api",
      allowed_spheres: ["work"],
      now_ms: now,
      nodes: workNodes,
      edges: [],
    });

    const trapped = rankMemoryGraph({
      query: "atlas_router api",
      allowed_spheres: ["work"],
      now_ms: now,
      nodes: withPersonalTrap,
      edges: secretBridgeEdges,
    });

    expect(trapped.ranked).toEqual(clean.ranked);
    expect(trapped.filtered_nodes).toBe(10);
  });

  test("Bi-temporal validity and ACT-R decay model point-in-time supersession and activation", () => {
    const t1 = 1_000_000;
    const t2 = 2_000_000;
    const t3 = 3_000_000;

    expect(isEdgeActive(t1, t2, t1, null, t1 + 10, t1 + 10)).toBe(true);
    expect(isEdgeActive(t1, t2, t1, null, t2 + 10, t3)).toBe(false);

    const nodes: GraphPassageNode[] = [
      {
        id: "old",
        slug: "work/deploy-v1",
        sphere: "work",
        text: "Deploy v1 uses SSH bastion hosts.",
        topic: "work/deploy",
        lexical_score: 0.95,
        access_timestamps_ms: [t1],
      },
      {
        id: "new",
        slug: "work/deploy-v2",
        sphere: "work",
        text: "Deploy v2 uses Cloud Run zero-SSH ingress.",
        topic: "work/deploy",
        lexical_score: 0.72,
        access_timestamps_ms: [t2, t3 - 1000],
      },
    ];
    const edges: BiTemporalEdgeInput[] = [
      {
        source_slug: "work/deploy-v2",
        target_key: "work/deploy-v1",
        relation: "supersede",
        valid_from_ms: t2,
        valid_to_ms: null,
        tx_from_ms: t2,
        tx_to_ms: null,
      },
    ];

    const past = rankMemoryGraph({
      query: "Deploy bastion",
      allowed_spheres: ["work"],
      now_ms: t3,
      valid_at_ms: t1 + 500,
      tx_at_ms: t1 + 500,
      nodes,
      edges,
    });
    expect(past.ranked[0].id).toBe("old");
    expect(past.ranked[0].superseded).toBe(false);

    const present = rankMemoryGraph({
      query: "Deploy bastion",
      allowed_spheres: ["work"],
      now_ms: t3,
      valid_at_ms: t3,
      tx_at_ms: t3,
      nodes,
      edges,
    });
    expect(present.ranked.find(r => r.id === "old")?.superseded).toBe(true);
    expect(present.ranked[0].id).toBe("new");

    expect(actrActivation(t3, [t3 - 60_000, t3 - 5_000, t3 - 1_000])).toBeGreaterThan(actrActivation(t3, [t1]));
    expect(cosineSimilarity64(embedText64("Cloud Run zero-SSH ingress"), embedText64("Cloud Run ingress routing"))).toBeGreaterThan(0.2);
  });

  test("markdown parsing, chunk offsets, and extractive citations satisfy MCP recall_passage invariants", () => {
    const raw = `---\ntitle: "Auth Decision"\ntags: ["work", "security"]\n---\n\n# Auth Decision\n\n- 2026-12-10T01:00:00Z — Use Ed25519 JWT signing keys and rotate weekly.\n\n- 2026-12-10T02:00:00Z — Pin issuer metadata strictly.\n`;
    const parsed = parseMarkdownDocument("work/auth", raw);
    expect(parsed.title).toBe("Auth Decision");
    expect(parsed.tags).toEqual(["work", "security"]);
    expect(parsed.compiledTruth.startsWith("# Auth Decision")).toBe(true);

    const chunks = chunkCompiledTruth(parsed.compiledTruth);
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    const bodyHash = createHash("sha256").update(parsed.compiledTruth).digest("hex");
    const cit = buildExtractiveCitation(parsed.compiledTruth, bodyHash, chunks[0].text, chunks[0].offset, "Ed25519 signing");
    expect(cit).toBeDefined();
    const excerpt = parsed.compiledTruth.slice(cit!.offset, cit!.offset + cit!.length);
    expect(projectRecallPassage(cit, excerpt)).toEqual(cit);
  });
});
