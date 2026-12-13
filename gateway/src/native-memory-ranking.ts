import { pageMatchesSpheres } from "./connection-scopes";
import { nativePackSubmodularRecall, nativeRankMemoryGraph } from "./native-core";

const DIM = 64;
const STOPWORDS = new Set([
  "about", "after", "again", "also", "another", "because", "before", "being", "between",
  "could", "decision", "does", "doing", "during", "either", "every", "first", "found", "from",
  "have", "having", "here", "into", "just", "know", "like", "made", "make", "many", "more",
  "most", "much", "must", "need", "note", "notes", "only", "other", "over", "page", "pages",
  "project", "same", "should", "since", "some", "such", "take", "than", "that", "their",
  "them", "then", "there", "these", "they", "this", "those", "through", "under", "very",
  "want", "were", "what", "when", "where", "which", "while", "with", "would", "your",
]);

function round6(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return rounded === 0 ? 0 : rounded;
}

function fnv1a32(bytes: Uint8Array): number {
  let hash = 0x811c_9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x0100_0193) >>> 0;
  }
  return hash;
}

const utf8 = new TextEncoder();

function accumulateHash(acc: Float64Array, bytes: Uint8Array, weight: number): void {
  const h = fnv1a32(bytes);
  const dim = h % DIM;
  const sign = ((h >>> 16) & 1) === 0 ? 1 : -1;
  acc[dim] += sign * weight;
}

export function embedText64(text: string): number[] {
  const lower = text.toLowerCase();
  const acc = new Float64Array(DIM);

  for (const token of lower.split(/[^a-z0-9_]+/)) {
    if (token.length >= 2) {
      accumulateHash(acc, utf8.encode(token), 1.0);
    }
  }

  const normalized = utf8.encode(lower.replace(/\s/g, " "));
  if (normalized.length >= 3) {
    for (let i = 0; i <= normalized.length - 3; i++) {
      accumulateHash(acc, normalized.subarray(i, i + 3), 0.25);
    }
  }

  let sq = 0;
  for (let i = 0; i < DIM; i++) sq += acc[i] * acc[i];
  const norm = Math.sqrt(sq);
  if (norm <= 1e-12) return Array.from({ length: DIM }, () => 0);
  const out = new Array<number>(DIM);
  for (let i = 0; i < DIM; i++) out[i] = round6(acc[i] / norm);
  return out;
}

export function cosineSimilarity64(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na * nb);
  if (denom <= 1e-12) return 0;
  return round6(Math.max(-1, Math.min(1, dot / denom)));
}

export interface ExtractedGraphSignals {
  wiki_links: string[];
  entities: string[];
  dates: string[];
}

function cleanSlugTarget(raw: string): string | null {
  const first = raw.split("|")[0]?.trim() ?? "";
  const trimmed = first.split("#")[0]?.trim() ?? "";
  const lower = trimmed.toLowerCase();
  if (!lower || lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("mailto:") || lower.includes("..")) {
    return null;
  }
  const clean = lower.replace(/^\/+|\/+$/g, "");
  if (clean.length < 2 || clean.length > 160 || !/^[a-z0-9/_.-]+$/.test(clean)) return null;
  return clean;
}

export function extractGraphSignals(text: string): ExtractedGraphSignals {
  const wikiLinks = new Set<string>();
  const entities = new Set<string>();
  const dates = new Set<string>();

  for (const m of text.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const slug = cleanSlugTarget(m[1]);
    if (slug) wikiLinks.add(slug);
  }
  for (const m of text.matchAll(/\]\(([^)\s]+)(?:\s+[^)]*)?\)/g)) {
    const slug = cleanSlugTarget(m[1]);
    if (slug) wikiLinks.add(slug);
  }
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    const sym = m[1].trim().toLowerCase();
    if (sym.length >= 3 && sym.length <= 40 && /^[a-z0-9_./:-]+$/.test(sym)) {
      entities.add(`sym:${sym}`);
    }
  }

  for (const rawTok of text.split(/\s+/)) {
    const trimmed = rawTok.replace(/^[^a-zA-Z0-9@:_-]+|[^a-zA-Z0-9@:_.-]+$/g, "");
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (/^\d{4}-\d{2}-\d{2}/.test(lower)) {
      dates.add(lower.slice(0, 10));
    }
    if (lower.startsWith("@")) {
      const clean = lower.slice(1).replace(/[^a-z0-9_-]+$/g, "");
      if (clean.length >= 2 && clean.length <= 32) entities.add(`actor:${clean}`);
      continue;
    }
    if (lower.startsWith("project:")) {
      const clean = lower.slice("project:".length).replace(/[^a-z0-9-]+$/g, "");
      if (clean.length >= 2 && clean.length <= 32) entities.add(`project:${clean}`);
      continue;
    }
    if (lower.startsWith("client:")) {
      const clean = lower.slice("client:".length).replace(/[^a-z0-9-]+$/g, "");
      if (clean.length >= 2 && clean.length <= 32) entities.add(`client:${clean}`);
      continue;
    }
    const cleanWord = lower.replace(/^[^a-z0-9_-]+|[^a-z0-9_-]+$/g, "");
    if (cleanWord.length >= 4 && cleanWord.length <= 32 && !STOPWORDS.has(cleanWord) && !/^\d+$/.test(cleanWord) && entities.size < 24) {
      entities.add(`term:${cleanWord}`);
    }
  }

  return {
    wiki_links: [...wikiLinks].sort(),
    entities: [...entities].sort().slice(0, 24),
    dates: [...dates].sort(),
  };
}

export function isEdgeActive(
  validFromMs: number,
  validToMs: number | null | undefined,
  txFromMs: number,
  txToMs: number | null | undefined,
  validAtMs: number,
  txAtMs: number,
): boolean {
  return validFromMs <= validAtMs
    && (validToMs == null || validAtMs < validToMs)
    && txFromMs <= txAtMs
    && (txToMs == null || txAtMs < txToMs);
}

export function actrActivation(nowMs: number, accessTimestampsMs: readonly number[]): number {
  if (!accessTimestampsMs.length) return 0.25;
  let sum = 0;
  for (const ts of accessTimestampsMs) {
    const ageSecs = Math.max((nowMs - ts) / 1000, 1);
    sum += ageSecs ** -0.5;
  }
  const baseLevel = Math.log(Math.max(sum, 1e-9));
  return round6(1 / (1 + Math.exp(-(baseLevel + 2) / 1.5)));
}

export interface GraphPassageNode {
  id: string;
  slug: string;
  sphere?: string;
  tags?: string[];
  text: string;
  topic?: string;
  lexical_score?: number;
  access_timestamps_ms?: number[];
}

export interface BiTemporalEdgeInput {
  source_slug: string;
  target_key: string;
  relation: string;
  weight?: number;
  valid_from_ms?: number;
  valid_to_ms?: number | null;
  tx_from_ms?: number;
  tx_to_ms?: number | null;
}

export interface GraphRankInput {
  query: string;
  allowed_spheres: string[];
  now_ms: number;
  valid_at_ms?: number | null;
  tx_at_ms?: number | null;
  nodes: GraphPassageNode[];
  edges: BiTemporalEdgeInput[];
}

export interface RankedMemoryNode {
  id: string;
  slug: string;
  total_score: number;
  ppr_score: number;
  actr_score: number;
  vector_score: number;
  superseded: boolean;
}

export interface GraphRankOutput {
  ranked: RankedMemoryNode[];
  filtered_nodes: number;
  active_edges: number;
}

function addUndirected(adj: Array<Map<number, number>>, u: number, v: number, weight: number): void {
  if (u === v || weight <= 0) return;
  adj[u].set(v, (adj[u].get(v) ?? 0) + weight);
  adj[v].set(u, (adj[v].get(u) ?? 0) + weight);
}

export function tsRankMemoryGraph(input: GraphRankInput): GraphRankOutput {
  const validAt = input.valid_at_ms ?? input.now_ms;
  const txAt = input.tx_at_ms ?? input.now_ms;

  const allowedNodes = input.nodes
    .filter(n => pageMatchesSpheres({
      slug: n.slug,
      tags: n.tags?.length ? n.tags : undefined,
      sphere: n.sphere || undefined,
    }, input.allowed_spheres))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const n = allowedNodes.length;
  if (!n) {
    return { ranked: [], filtered_nodes: input.nodes.length, active_edges: 0 };
  }

  const slugToNodes = new Map<string, number[]>();
  const allowedSlugs = new Set<string>();
  for (let i = 0; i < n; i++) {
    const slug = allowedNodes[i].slug;
    allowedSlugs.add(slug);
    const arr = slugToNodes.get(slug) ?? [];
    arr.push(i);
    slugToNodes.set(slug, arr);
  }

  const nodeSignals = allowedNodes.map(node => extractGraphSignals(node.text));
  const activeEdges = input.edges.filter(e =>
    isEdgeActive(e.valid_from_ms ?? 0, e.valid_to_ms, e.tx_from_ms ?? 0, e.tx_to_ms, validAt, txAt)
    && allowedSlugs.has(e.source_slug)
    && (e.target_key.includes(":") || allowedSlugs.has(e.target_key)),
  );

  const virtualKeys = new Set<string>();
  for (const sig of nodeSignals) {
    for (const ent of sig.entities) virtualKeys.add(ent);
    for (const link of sig.wiki_links) {
      if (!allowedSlugs.has(link) && pageMatchesSpheres({ slug: link }, input.allowed_spheres)) {
        virtualKeys.add(`slug:${link}`);
      }
    }
  }
  for (const edge of activeEdges) {
    if (edge.target_key.includes(":")) virtualKeys.add(edge.target_key);
  }

  const sortedVirtual = [...virtualKeys].sort();
  const virtualMap = new Map<string, number>();
  sortedVirtual.forEach((key, idx) => virtualMap.set(key, n + idx));

  const totalVertices = n + sortedVirtual.length;
  const adj: Array<Map<number, number>> = Array.from({ length: totalVertices }, () => new Map());

  nodeSignals.forEach((sig, i) => {
    for (const ent of sig.entities) {
      const v = virtualMap.get(ent);
      if (v !== undefined) addUndirected(adj, i, v, 0.6);
    }
    for (const link of sig.wiki_links) {
      const targets = slugToNodes.get(link);
      if (targets) {
        for (const j of targets) addUndirected(adj, i, j, 1.0);
      } else {
        const v = virtualMap.get(`slug:${link}`);
        if (v !== undefined) addUndirected(adj, i, v, 0.5);
      }
    }
  });

  const supersededSlugs = new Set<string>();
  for (const edge of activeEdges) {
    const srcNodes = slugToNodes.get(edge.source_slug);
    if (!srcNodes) continue;
    let factor = 0.8;
    if (edge.relation === "refine") factor = 1.25;
    else if (edge.relation === "mentions" || edge.relation === "body") factor = 1.0;
    else if (edge.relation === "duplicate") factor = 0.9;
    else if (edge.relation === "supersede" || edge.relation === "contradict") {
      supersededSlugs.add(edge.target_key);
      factor = 0.5;
    }
    const w = Math.max(0.1, Math.min(2.0, edge.weight ?? 1.0)) * factor;
    const dstNodes = slugToNodes.get(edge.target_key);
    if (dstNodes) {
      for (const u of srcNodes) {
        for (const v of dstNodes) addUndirected(adj, u, v, w);
      }
    } else {
      const v = virtualMap.get(edge.target_key);
      if (v !== undefined) {
        for (const u of srcNodes) addUndirected(adj, u, v, w);
      }
    }
  }

  const qVec = embedText64(input.query);
  const qSig = extractGraphSignals(input.query);
  let maxLex = 1e-9;
  for (const node of allowedNodes) {
    const v = Number.isFinite(node.lexical_score) ? Math.max(0, node.lexical_score ?? 0) : 0;
    if (v > maxLex) maxLex = v;
  }

  const lexNorms = new Array<number>(n);
  const vecScores = new Array<number>(n);
  const seed = new Float64Array(totalVertices);

  for (let i = 0; i < n; i++) {
    const node = allowedNodes[i];
    const lexRaw = Number.isFinite(node.lexical_score) ? Math.max(0, node.lexical_score ?? 0) : 0;
    const lexNorm = Math.max(0, Math.min(1, lexRaw / maxLex));
    const cos = Math.max(0, cosineSimilarity64(qVec, embedText64(node.text)));
    lexNorms[i] = lexNorm;
    vecScores[i] = cos;
    seed[i] = 0.6 * lexNorm + 0.4 * cos;
  }

  for (const ent of qSig.entities) {
    const v = virtualMap.get(ent);
    if (v !== undefined) seed[v] = 0.5;
  }

  let seedSum = 0;
  for (let i = 0; i < totalVertices; i++) seedSum += seed[i];
  if (seedSum > 1e-12) {
    for (let i = 0; i < totalVertices; i++) seed[i] /= seedSum;
  } else {
    for (let i = 0; i < n; i++) seed[i] = 1 / n;
  }

  const deg = adj.map(nbrs => {
    let total = 0;
    for (const w of nbrs.values()) total += w;
    return total;
  });

  let p = new Float64Array(seed);
  const restart = 0.20;
  for (let iter = 0; iter < 20; iter++) {
    const next = new Float64Array(totalVertices);
    let dangling = 0;
    for (let u = 0; u < totalVertices; u++) {
      const prob = p[u];
      if (prob <= 0) continue;
      if (deg[u] <= 1e-12) {
        dangling += prob;
      } else {
        for (const [v, w] of adj[u].entries()) {
          next[v] += (1 - restart) * prob * (w / deg[u]);
        }
      }
    }
    const inject = restart + (1 - restart) * dangling;
    for (let u = 0; u < totalVertices; u++) {
      next[u] += inject * seed[u];
    }
    p = next;
  }

  let maxPpr = 1e-12;
  for (let i = 0; i < n; i++) {
    if (p[i] > maxPpr) maxPpr = p[i];
  }

  const ranked: RankedMemoryNode[] = allowedNodes.map((node, i) => {
    const superseded = supersededSlugs.has(node.slug);
    const penalty = superseded ? 0.35 : 1.0;
    const pprScore = round6(Math.max(0, Math.min(1, p[i] / maxPpr)));
    const actrScore = actrActivation(input.now_ms, node.access_timestamps_ms ?? []);
    const vectorScore = round6(vecScores[i]);
    const totalScore = round6(
      penalty * (0.42 * lexNorms[i] + 0.23 * vecScores[i] + 0.20 * pprScore + 0.15 * actrScore),
    );
    return {
      id: node.id,
      slug: node.slug,
      total_score: totalScore,
      ppr_score: pprScore,
      actr_score: actrScore,
      vector_score: vectorScore,
      superseded,
    };
  });

  ranked.sort((a, b) => (b.total_score - a.total_score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ranked, filtered_nodes: input.nodes.length - n, active_edges: activeEdges.length };
}

export function rankMemoryGraph(input: GraphRankInput): GraphRankOutput {
  return nativeRankMemoryGraph<GraphRankOutput>(input) ?? tsRankMemoryGraph(input);
}

export interface SubmodularCandidate {
  id: string;
  topic: string;
  score: number;
  byte_cost: number;
  entities?: string[];
}

export interface SubmodularPackOutput {
  selected_ids: string[];
  total_value: number;
  used_bytes: number;
  budget_bytes: number;
  dropped: number;
}

function greedySubmodularPass(candidates: SubmodularCandidate[], budgetBytes: number, byDensity: boolean) {
  if (budgetBytes <= 0 || !candidates.length) return { ids: [] as string[], val: 0, used: 0 };
  const remaining = candidates.map((_, i) => i);
  const topicCounts = new Map<string, number>();
  const coveredEntities = new Set<string>();
  const selectedIds: string[] = [];
  let usedBytes = 0;
  let totalValue = 0;

  while (remaining.length) {
    let bestPos = -1;
    let bestKey = -1;
    let bestGain = 0;
    for (let pos = 0; pos < remaining.length; pos++) {
      const item = candidates[remaining[pos]];
      if (usedBytes + item.byte_cost > budgetBytes) continue;
      const repeats = topicCounts.get(item.topic) ?? 0;
      const base = Number.isFinite(item.score) && item.score > 0 ? item.score : 0.001;
      const newEntities = (item.entities ?? []).filter(e => !coveredEntities.has(e)).length;
      const gain = base / (1 + repeats) + 0.08 * newEntities;
      const key = byDensity ? gain / Math.max(1, item.byte_cost) : gain;
      if (key > bestKey || (Math.abs(key - bestKey) <= 1e-12 && bestPos >= 0 && item.id < candidates[remaining[bestPos]].id)) {
        bestKey = key;
        bestGain = gain;
        bestPos = pos;
      }
    }
    if (bestPos < 0) break;
    const idx = remaining.splice(bestPos, 1)[0];
    const chosen = candidates[idx];
    usedBytes += chosen.byte_cost;
    totalValue += bestGain;
    topicCounts.set(chosen.topic, (topicCounts.get(chosen.topic) ?? 0) + 1);
    for (const e of chosen.entities ?? []) coveredEntities.add(e);
    selectedIds.push(chosen.id);
  }
  return { ids: selectedIds, val: round6(totalValue), used: usedBytes };
}

export function tsPackSubmodularRecall(candidates: SubmodularCandidate[], budgetBytes: number): SubmodularPackOutput {
  const sorted = [...candidates].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const gainPass = greedySubmodularPass(sorted, budgetBytes, false);
  const densPass = greedySubmodularPass(sorted, budgetBytes, true);
  const chosen = densPass.val > gainPass.val ? densPass : gainPass;
  return {
    selected_ids: chosen.ids,
    total_value: chosen.val,
    used_bytes: chosen.used,
    budget_bytes: budgetBytes,
    dropped: Math.max(0, sorted.length - chosen.ids.length),
  };
}

export function packSubmodularRecall(candidates: SubmodularCandidate[], budgetBytes: number): SubmodularPackOutput {
  return nativePackSubmodularRecall<SubmodularPackOutput>({ candidates, budget_bytes: budgetBytes })
    ?? tsPackSubmodularRecall(candidates, budgetBytes);
}
