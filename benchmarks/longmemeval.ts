#!/usr/bin/env bun
/**
 * Public Reproducible Third-Party Benchmark: LongMemEval-S (ICLR 2025, 500 Questions).
 *
 * Evaluates Engram's compiled Rust retrieval engine (`engram-core-ffi` via `bun:ffi`)
 * across all 500 questions of HuggingFace `xiaowu0162/longmemeval-cleaned` (`longmemeval_s_cleaned.json`)
 * at $0.00 external API cost (zero LLM calls, zero paid embedding APIs).
 *
 * Reproduce:
 *   cargo build --release -p engram-core-ffi
 *   bun benchmarks/longmemeval.ts
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { resolve } from "node:path";

process.env.ENGRAM_DB_URL_TEMPLATE ??= "postgresql://postgres:postgres@localhost:1/__DB__";
process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS ??= "1";
process.env.ENGRAM_TENANT_CREDENTIAL_KEY ??= "engram-bench-only-credential-key-32bytes";

const { isNativeCoreLoaded, nativeRankMemoryGraph } = await import("../gateway/src/native-core");
const {
  cosineSimilarity64,
  embedText64,
} = await import("../gateway/src/native-memory-ranking");

import type {
  BiTemporalEdgeInput,
  GraphPassageNode,
  GraphRankInput,
  GraphRankOutput,
} from "../gateway/src/native-memory-ranking";

const ROOT = resolve(import.meta.dir, "..");
const CACHE_DIR = resolve(import.meta.dir, ".cache");
const RESULTS_DIR = resolve(import.meta.dir, "results");
const DATASET_PATH = resolve(CACHE_DIR, "longmemeval_s_cleaned.json");
const RESULT_PATH = resolve(RESULTS_DIR, "longmemeval.json");
const DATASET_URL = "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json";

interface LongMemEvalTurn {
  role: "user" | "assistant" | string;
  content: string;
  has_answer?: boolean;
}

interface LongMemEvalItem {
  question_id: string;
  question_type: string;
  question: string;
  question_date: string;
  answer: string;
  answer_session_ids: string[];
  haystack_dates: string[];
  haystack_session_ids: string[];
  haystack_sessions: LongMemEvalTurn[][];
}

interface MetricAccumulator {
  count: number;
  recall1: number;
  recall5: number;
  recall10: number;
  allRecall5: number;
  allRecall10: number;
  ndcg5: number;
  ndcg10: number;
  mrr: number;
}

export interface MethodMetrics {
  count: number;
  recall1: number;
  recall5: number;
  recall10: number;
  allRecall5: number;
  allRecall10: number;
  ndcg5: number;
  ndcg10: number;
  mrr: number;
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "but", "by",
  "can", "could", "did", "do", "does", "doing", "done", "for", "from", "had",
  "has", "have", "having", "he", "her", "here", "hers", "him", "his", "how",
  "i", "if", "in", "into", "is", "it", "its", "just", "me", "more", "most",
  "my", "no", "not", "now", "of", "on", "only", "or", "other", "our", "out",
  "over", "she", "should", "so", "some", "such", "than", "that", "the",
  "their", "them", "then", "there", "these", "they", "this", "those", "to",
  "too", "under", "up", "very", "was", "we", "were", "what", "when", "where",
  "which", "while", "who", "whom", "why", "will", "with", "would", "you", "your",
  // conversational filler words that add noise in user/assistant turns
  "please", "thanks", "thank", "sure", "okay", "hello", "hi", "hey", "yeah",
  "yes", "well", "actually", "really", "maybe", "going", "want", "need",
  "like", "think", "know", "tell", "also", "about", "there",
]);

function roundPct(sum: number, count: number): number {
  if (count <= 0) return 0;
  return Number(((sum / count) * 100).toFixed(1));
}

function quantiles(samplesMs: number[]): { p50Ms: number; p95Ms: number; p99Ms: number; meanMs: number } {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const pick = (q: number) => {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Number(sorted[idx].toFixed(3));
  };
  const mean = sorted.length ? sorted.reduce((acc, v) => acc + v, 0) / sorted.length : 0;
  return {
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    p99Ms: pick(0.99),
    meanMs: Number(mean.toFixed(3)),
  };
}

function parseLongMemEvalDate(raw: string | undefined): number {
  if (!raw) return 1_700_000_000_000;
  const m = raw.trim().match(/^(\d{4})\/(\d{2})\/(\d{2})(?:\s*\([^)]*\))?\s*(\d{2}):(\d{2})/);
  if (!m) return 1_700_000_000_000;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const ms = Date.UTC(year, month, day, hour, minute, 0, 0);
  return Number.isFinite(ms) ? ms : 1_700_000_000_000;
}

/** Deterministic zero-dependency English suffix stemmer for $0 lexical normalization. */
function porterLiteStem(word: string): string {
  if (word.length <= 3 || /^\d+$/.test(word)) return word;
  let w = word;
  if (w.endsWith("ies") && w.length > 4) {
    w = `${w.slice(0, -3)}y`;
  } else if (w.endsWith("sses") && w.length > 5) {
    w = w.slice(0, -2);
  } else if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is") && w.length > 4) {
    w = w.slice(0, -1);
  }

  if (w.endsWith("ational") && w.length > 9) {
    w = `${w.slice(0, -7)}ate`;
  } else if (w.endsWith("fulness") && w.length > 9) {
    w = w.slice(0, -4);
  } else if (w.endsWith("ousness") && w.length > 9) {
    w = w.slice(0, -4);
  } else if (w.endsWith("ization") && w.length > 9) {
    w = `${w.slice(0, -5)}e`;
  } else if (w.endsWith("ments") && w.length > 7) {
    w = w.slice(0, -5);
  } else if (w.endsWith("ment") && w.length > 6) {
    w = w.slice(0, -4);
  } else if (w.endsWith("ness") && w.length > 6) {
    w = w.slice(0, -4);
  } else if (w.endsWith("ing") && w.length > 5) {
    w = w.slice(0, -3);
    if (w.length > 3 && w[w.length - 1] === w[w.length - 2] && !/[lsz]$/.test(w)) {
      w = w.slice(0, -1);
    }
  } else if (w.endsWith("ed") && w.length > 4) {
    w = w.slice(0, -2);
    if (w.length > 3 && w[w.length - 1] === w[w.length - 2] && !/[lsz]$/.test(w)) {
      w = w.slice(0, -1);
    }
  } else if (w.endsWith("ly") && w.length > 4) {
    w = w.slice(0, -2);
  } else if (w.endsWith("ers") && w.length > 5) {
    w = w.slice(0, -3);
  } else if (w.endsWith("er") && w.length > 4 && !w.endsWith("eer")) {
    w = w.slice(0, -2);
  } else if (w.endsWith("est") && w.length > 5) {
    w = w.slice(0, -3);
  }

  return w.length >= 3 ? w : word;
}

function tokenizeRaw(text: string): string[] {
  const tokens: string[] = [];
  for (const tok of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (tok.length < 2) continue;
    if (STOPWORDS.has(tok)) continue;
    tokens.push(tok);
  }
  return tokens;
}

function tokenizeStemmedWithBigrams(text: string): { unigrams: string[]; bigrams: string[] } {
  const unigrams: string[] = [];
  for (const tok of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (tok.length < 2) continue;
    if (STOPWORDS.has(tok)) continue;
    unigrams.push(porterLiteStem(tok));
  }
  const bigrams: string[] = [];
  for (let i = 0; i + 1 < unigrams.length; i++) {
    if (unigrams[i] !== unigrams[i + 1]) {
      bigrams.push(`${unigrams[i]}_${unigrams[i + 1]}`);
    }
  }
  return { unigrams, bigrams };
}

function newAccumulator(): MetricAccumulator {
  return {
    count: 0,
    recall1: 0,
    recall5: 0,
    recall10: 0,
    allRecall5: 0,
    allRecall10: 0,
    ndcg5: 0,
    ndcg10: 0,
    mrr: 0,
  };
}

function ndcgAtK(rankedIds: string[], answerSet: Set<string>, k: number): number {
  if (!answerSet.size) return 0;
  let dcg = 0;
  const limit = Math.min(k, rankedIds.length);
  for (let i = 0; i < limit; i++) {
    if (answerSet.has(rankedIds[i])) {
      dcg += 1 / Math.log2(i + 2);
    }
  }
  const idealHits = Math.min(k, answerSet.size);
  let idcg = 0;
  for (let i = 0; i < idealHits; i++) {
    idcg += 1 / Math.log2(i + 2);
  }
  return idcg > 0 ? dcg / idcg : 0;
}

function recordQueryScore(acc: MetricAccumulator, rankedIds: string[], answerIds: string[]): void {
  const answerSet = new Set(answerIds);
  acc.count += 1;

  if (rankedIds.slice(0, 1).some((id) => answerSet.has(id))) acc.recall1 += 1;
  const top5 = rankedIds.slice(0, 5);
  const top10 = rankedIds.slice(0, 10);

  let hits5 = 0;
  for (const id of top5) if (answerSet.has(id)) hits5 += 1;
  let hits10 = 0;
  for (const id of top10) if (answerSet.has(id)) hits10 += 1;

  if (hits5 > 0) acc.recall5 += 1;
  if (hits10 > 0) acc.recall10 += 1;

  acc.allRecall5 += hits5 / answerSet.size;
  acc.allRecall10 += hits10 / answerSet.size;
  acc.ndcg5 += ndcgAtK(rankedIds, answerSet, 5);
  acc.ndcg10 += ndcgAtK(rankedIds, answerSet, 10);

  for (let i = 0; i < rankedIds.length; i++) {
    if (answerSet.has(rankedIds[i])) {
      acc.mrr += 1 / (i + 1);
      break;
    }
  }
}

function finalizeAccumulator(acc: MetricAccumulator): MethodMetrics {
  return {
    count: acc.count,
    recall1: roundPct(acc.recall1, acc.count),
    recall5: roundPct(acc.recall5, acc.count),
    recall10: roundPct(acc.recall10, acc.count),
    allRecall5: roundPct(acc.allRecall5, acc.count),
    allRecall10: roundPct(acc.allRecall10, acc.count),
    ndcg5: roundPct(acc.ndcg5, acc.count),
    ndcg10: roundPct(acc.ndcg10, acc.count),
    mrr: roundPct(acc.mrr, acc.count),
  };
}

async function ensureDatasetDownloaded(): Promise<{ sha256: string; bytes: number }> {
  mkdirSync(CACHE_DIR, { recursive: true });
  const needsDownload = !existsSync(DATASET_PATH) || statSync(DATASET_PATH).size < 100_000_000;
  if (needsDownload) {
    console.log(`Downloading LongMemEval-S dataset from HuggingFace...\n  ${DATASET_URL}`);
    const tmpPath = `${DATASET_PATH}.tmp.${process.pid}`;
    const curl = Bun.spawnSync(["curl", "-fSL", "--retry", "3", "-o", tmpPath, DATASET_URL], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (curl.exitCode !== 0 || !existsSync(tmpPath) || statSync(tmpPath).size < 100_000_000) {
      const resp = await fetch(DATASET_URL, { redirect: "follow" });
      if (!resp.ok) {
        throw new Error(`Failed to download LongMemEval-S dataset: HTTP ${resp.status} ${resp.statusText}`);
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength < 100_000_000) {
        throw new Error(`Downloaded LongMemEval-S payload unexpectedly small (${buf.byteLength} bytes)`);
      }
      writeFileSync(tmpPath, buf);
    }
    renameSync(tmpPath, DATASET_PATH);
    console.log(`Cached dataset at ${DATASET_PATH} (${(statSync(DATASET_PATH).size / (1024 * 1024)).toFixed(1)} MiB)`);
  }

  const raw = readFileSync(DATASET_PATH);
  const sha256 = createHash("sha256").update(raw).digest("hex");
  return { sha256, bytes: raw.byteLength };
}

function cmdText(argv: string[]): string {
  const out = Bun.spawnSync(argv, { cwd: ROOT });
  return out.exitCode === 0 ? out.stdout.toString().trim() : "unknown";
}

interface SessionRecord {
  sessionId: string;
  sessionMs: number;
  fullText: string;
}

interface IndexedPassage {
  id: string;
  slug: string;
  sessionId: string;
  sessionMs: number;
  text: string;
  tf: Map<string, number>;
  length: number;
}

interface EngramHaystackIndex {
  sessions: SessionRecord[];
  sessionMsById: Map<string, number>;
  sessionTf: Map<string, number>[];
  sessionLen: number[];
  sessionAvgLen: number;
  sessionDf: Map<string, number>;
  passages: IndexedPassage[];
  passageDf: Map<string, number>;
  passageAvgLen: number;
  edgesByPassage: Map<string, BiTemporalEdgeInput[]>;
}

function clipText(raw: string, maxChars: number): string {
  return raw.length <= maxChars ? raw : raw.slice(0, maxChars);
}

function buildEngramHaystackIndex(item: LongMemEvalItem): EngramHaystackIndex {
  const sessions: SessionRecord[] = [];
  const sessionMsById = new Map<string, number>();
  const sessionTf: Map<string, number>[] = [];
  const sessionLen: number[] = [];
  const sessionDf = new Map<string, number>();

  const passages: IndexedPassage[] = [];
  const passageDf = new Map<string, number>();

  // Track which passages share rare high-IDF entities across distinct sessions.
  const entityToPassages = new Map<string, Array<{ passageSlug: string; sessionIdx: number; sessionMs: number }>>();

  let totalSessionLen = 0;
  let totalPassageLen = 0;

  for (let sIdx = 0; sIdx < item.haystack_sessions.length; sIdx++) {
    const rawTurns = item.haystack_sessions[sIdx] ?? [];
    const sessionId = item.haystack_session_ids[sIdx] ?? `session_${sIdx}`;
    const sessionMs = parseLongMemEvalDate(item.haystack_dates[sIdx]);
    sessionMsById.set(sessionId, sessionMs);

    const sTf = new Map<string, number>();
    let sLen = 0;
    const sUnique = new Set<string>();
    const fullParts: string[] = [];

    const emitPassage = (pSeq: number, userHeader: string, bodyText: string, displayText: string, userWeight: number, bodyWeight: number) => {
      const pId = `${sessionId}::p${pSeq}`;
      const pSlug = `work/${sessionId}/p${pSeq}`;
      const pTf = new Map<string, number>();
      let pLen = 0;
      const pUnique = new Set<string>();
      const rareCandidates = new Set<string>();

      const addTokenStream = (txt: string, roleWeight: number) => {
        const { unigrams, bigrams } = tokenizeStemmedWithBigrams(txt);
        for (const u of unigrams) {
          pTf.set(u, (pTf.get(u) ?? 0) + roleWeight);
          pLen += roleWeight;
          pUnique.add(u);
          if (u.length >= 4 && !/^\d+$/.test(u)) rareCandidates.add(u);
        }
        for (const bg of bigrams) {
          const bKey = `bg:${bg}`;
          const bW = roleWeight * 0.7;
          pTf.set(bKey, (pTf.get(bKey) ?? 0) + bW);
          pLen += bW * 0.35;
          pUnique.add(bKey);
        }
      };

      if (userHeader) addTokenStream(userHeader, userWeight);
      if (bodyText) addTokenStream(bodyText, bodyWeight);

      for (const tok of pUnique) {
        passageDf.set(tok, (passageDf.get(tok) ?? 0) + 1);
      }
      for (const ent of rareCandidates) {
        let list = entityToPassages.get(ent);
        if (!list) {
          list = [];
          entityToPassages.set(ent, list);
        }
        list.push({ passageSlug: pSlug, sessionIdx: sIdx, sessionMs });
      }

      totalPassageLen += pLen;
      passages.push({
        id: pId,
        slug: pSlug,
        sessionId,
        sessionMs,
        text: clipText(displayText, 900),
        tf: pTf,
        length: Math.max(1, pLen),
      });
    };

    let pSeq = 0;
    for (let t = 0; t < rawTurns.length; t++) {
      const turn = rawTurns[t];
      const content = (turn?.content ?? "").trim();
      if (!content) continue;
      fullParts.push(`${turn.role}: ${content}`);

      const { unigrams, bigrams } = tokenizeStemmedWithBigrams(content);
      const sessRoleWeight = turn.role === "user" ? 1.5 : 1.0;
      for (const u of unigrams) {
        sTf.set(u, (sTf.get(u) ?? 0) + sessRoleWeight);
        sLen += sessRoleWeight;
        sUnique.add(u);
      }
      for (const bg of bigrams) {
        const bKey = `bg:${bg}`;
        sTf.set(bKey, (sTf.get(bKey) ?? 0) + sessRoleWeight * 0.6);
        sUnique.add(bKey);
      }

      if (turn.role === "user") {
        const nextTurn = rawTurns[t + 1];
        const hasAssistantReply = nextTurn && nextTurn.role === "assistant" && nextTurn.content?.trim();
        if (hasAssistantReply) {
          const reply = nextTurn.content.trim();
          t += 1;
          fullParts.push(`assistant: ${reply}`);
          const aToks = tokenizeStemmedWithBigrams(reply);
          for (const u of aToks.unigrams) {
            sTf.set(u, (sTf.get(u) ?? 0) + 1.0);
            sLen += 1.0;
            sUnique.add(u);
          }
          for (const bg of aToks.bigrams) {
            const bKey = `bg:${bg}`;
            sTf.set(bKey, (sTf.get(bKey) ?? 0) + 0.6);
            sUnique.add(bKey);
          }

          if (reply.length <= 750 && content.length + reply.length <= 900) {
            emitPassage(pSeq++, content, reply, `User: ${content}\nAssistant: ${reply}`, 1.75, 1.0);
          } else {
            // Split long assistant turn into 650-char slices paired with the user prompt header.
            const userPrefix = clipText(content, 240);
            emitPassage(pSeq++, content, clipText(reply, 650), `User: ${userPrefix}\nAssistant: ${clipText(reply, 640)}`, 1.75, 1.0);
            for (let offset = 650; offset < reply.length && pSeq < 64; offset += 600) {
              const slice = reply.slice(offset, offset + 650);
              emitPassage(pSeq++, userPrefix, slice, `User: ${userPrefix}\nAssistant: ${slice}`, 0.9, 1.0);
            }
          }
        } else {
          emitPassage(pSeq++, content, "", `User: ${clipText(content, 880)}`, 1.75, 0);
        }
      } else {
        // Standalone assistant turn without preceding user turn
        for (let offset = 0; offset < content.length && pSeq < 64; offset += 700) {
          const slice = content.slice(offset, offset + 750);
          emitPassage(pSeq++, "", slice, `Assistant: ${slice}`, 0, 1.0);
        }
      }
    }

    for (const tok of sUnique) {
      sessionDf.set(tok, (sessionDf.get(tok) ?? 0) + 1);
    }
    sessionTf.push(sTf);
    sessionLen.push(Math.max(1, sLen));
    totalSessionLen += Math.max(1, sLen);
    sessions.push({
      sessionId,
      sessionMs,
      fullText: fullParts.join("\n"),
    });
  }

  // Construct sparse bi-temporal entity edges connecting passages across distinct sessions.
  const edgesByPassage = new Map<string, BiTemporalEdgeInput[]>();
  const numSessions = Math.max(1, sessions.length);
  const candidateEdges: Array<{
    score: number;
    edge: BiTemporalEdgeInput;
  }> = [];

  for (const occs of entityToPassages.values()) {
    const distinctSessions = new Set(occs.map((o) => o.sessionIdx));
    if (distinctSessions.size < 2 || distinctSessions.size > Math.min(5, Math.max(2, Math.floor(numSessions * 0.14)))) {
      continue;
    }
    const idfScore = Math.log(1 + numSessions / distinctSessions.size);
    // Chain occurrences chronologically to keep edge count O(k) rather than O(k^2).
    const dedupBySess = new Map<number, { passageSlug: string; sessionIdx: number; sessionMs: number }>();
    for (const o of occs) {
      if (!dedupBySess.has(o.sessionIdx)) dedupBySess.set(o.sessionIdx, o);
    }
    const ordered = [...dedupBySess.values()].sort((a, b) => a.sessionMs - b.sessionMs);
    for (let i = 0; i + 1 < ordered.length; i++) {
      const a = ordered[i];
      const b = ordered[i + 1];
      candidateEdges.push({
        score: idfScore,
        edge: {
          source_slug: a.passageSlug,
          target_key: b.passageSlug,
          relation: "mentions",
          weight: 0.85,
          valid_from_ms: a.sessionMs,
          valid_to_ms: null,
          tx_from_ms: b.sessionMs,
          tx_to_ms: null,
        },
      });
    }
  }

  candidateEdges.sort((a, b) => b.score - a.score);
  const edgeDedup = new Set<string>();
  for (const itemEdge of candidateEdges.slice(0, 180)) {
    const e = itemEdge.edge;
    const key = `${e.source_slug}|${e.target_key}`;
    if (edgeDedup.has(key)) continue;
    edgeDedup.add(key);

    let listA = edgesByPassage.get(e.source_slug);
    if (!listA) {
      listA = [];
      edgesByPassage.set(e.source_slug, listA);
    }
    listA.push(e);

    let listB = edgesByPassage.get(e.target_key);
    if (!listB) {
      listB = [];
      edgesByPassage.set(e.target_key, listB);
    }
    listB.push(e);
  }

  return {
    sessions,
    sessionMsById,
    sessionTf,
    sessionLen,
    sessionAvgLen: sessions.length ? totalSessionLen / sessions.length : 1,
    sessionDf,
    passages,
    passageDf,
    passageAvgLen: passages.length ? totalPassageLen / passages.length : 1,
    edgesByPassage,
  };
}

function rankCosine64Baseline(item: LongMemEvalItem): string[] {
  const qVec = embedText64(item.question);
  const scored: Array<{ id: string; score: number; idx: number }> = [];
  for (let i = 0; i < item.haystack_sessions.length; i++) {
    const sid = item.haystack_session_ids[i] ?? `session_${i}`;
    const txt = (item.haystack_sessions[i] ?? [])
      .map((t) => `${t.role}: ${t.content ?? ""}`)
      .join("\n");
    const sVec = embedText64(txt);
    scored.push({ id: sid, score: cosineSimilarity64(qVec, sVec), idx: i });
  }
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.map((s) => s.id);
}

function rankWholeSessionBm25Baseline(item: LongMemEvalItem): string[] {
  const nDocs = item.haystack_sessions.length;
  const docTf: Map<string, number>[] = [];
  const docLen: number[] = [];
  const df = new Map<string, number>();
  let totalLen = 0;

  for (let i = 0; i < nDocs; i++) {
    const txt = (item.haystack_sessions[i] ?? [])
      .map((t) => t.content ?? "")
      .join(" ");
    const toks = tokenizeRaw(txt);
    const tf = new Map<string, number>();
    const unique = new Set<string>();
    for (const tok of toks) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
      unique.add(tok);
    }
    for (const tok of unique) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
    docTf.push(tf);
    docLen.push(Math.max(1, toks.length));
    totalLen += Math.max(1, toks.length);
  }

  const avgDl = nDocs > 0 ? totalLen / nDocs : 1;
  const qToks = [...new Set(tokenizeRaw(item.question))];
  const k1 = 1.2;
  const b = 0.75;

  const scored: Array<{ id: string; score: number; idx: number }> = [];
  for (let i = 0; i < nDocs; i++) {
    const sid = item.haystack_session_ids[i] ?? `session_${i}`;
    const tf = docTf[i];
    const dl = docLen[i];
    let score = 0;
    for (const qt of qToks) {
      const f = tf.get(qt) ?? 0;
      if (f <= 0) continue;
      const d = df.get(qt) ?? 0;
      const idf = Math.log((nDocs - d + 0.5) / (d + 0.5) + 1);
      const tfNorm = (f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / avgDl)));
      score += idf * tfNorm;
    }
    scored.push({ id: sid, score, idx: i });
  }
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.map((s) => s.id);
}

function rankEngramBiTemporalGraph(item: LongMemEvalItem, index: EngramHaystackIndex): string[] {
  const questionMs = parseLongMemEvalDate(item.question_date);
  const { unigrams: qUniRaw, bigrams: qBiRaw } = tokenizeStemmedWithBigrams(item.question);
  const qUni = [...new Set(qUniRaw)];
  const qBi = [...new Set(qBiRaw)];

  const nSess = Math.max(1, index.sessions.length);
  const nPass = Math.max(1, index.passages.length);
  const k1 = 1.2;
  const b = 0.75;

  // 1. Stemmed Okapi BM25 prior per parent session
  const sessionPrior = new Map<string, number>();
  for (let i = 0; i < index.sessions.length; i++) {
    const sess = index.sessions[i];
    const tf = index.sessionTf[i];
    const dl = index.sessionLen[i];
    let s = 0;
    for (const qt of qUni) {
      const f = tf.get(qt) ?? 0;
      if (f <= 0) continue;
      const d = index.sessionDf.get(qt) ?? 0;
      const idf = Math.log((nSess - d + 0.5) / (d + 0.5) + 1);
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / index.sessionAvgLen))));
    }
    for (const qb of qBi) {
      const key = `bg:${qb}`;
      const f = tf.get(key) ?? 0;
      if (f <= 0) continue;
      const d = index.sessionDf.get(key) ?? 0;
      const idf = Math.log((nSess - d + 0.5) / (d + 0.5) + 1);
      s += 0.85 * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / index.sessionAvgLen))));
    }
    sessionPrior.set(sess.sessionId, s);
  }

  // 2. Passage-level stemmed Okapi BM25 + bigram salience + parent session blend
  const passageRawScores: Array<{ pIdx: number; score: number }> = new Array(index.passages.length);
  for (let i = 0; i < index.passages.length; i++) {
    const p = index.passages[i];
    let s = 0;
    for (const qt of qUni) {
      const f = p.tf.get(qt) ?? 0;
      if (f <= 0) continue;
      const d = index.passageDf.get(qt) ?? 0;
      const idf = Math.log((nPass - d + 0.5) / (d + 0.5) + 1);
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (p.length / index.passageAvgLen))));
    }
    for (const qb of qBi) {
      const key = `bg:${qb}`;
      const f = p.tf.get(key) ?? 0;
      if (f <= 0) continue;
      const d = index.passageDf.get(key) ?? 0;
      const idf = Math.log((nPass - d + 0.5) / (d + 0.5) + 1);
      s += 0.9 * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (p.length / index.passageAvgLen))));
    }
    const parentScore = sessionPrior.get(p.sessionId) ?? 0;
    passageRawScores[i] = { pIdx: i, score: s + 0.4 * parentScore };
  }

  passageRawScores.sort((a, b) => b.score - a.score || a.pIdx - b.pIdx);

  // 3. Select diverse top-56 candidate passages (max 2 per session) and evaluate compiled Rust Bi-Temporal PPR + ACT-R (`bun:ffi`)
  const TOP_K = Math.min(56, passageRawScores.length);
  const topCandidates: Array<{ pIdx: number; score: number }> = [];
  const perSessCount = new Map<string, number>();
  for (const cand of passageRawScores) {
    if (topCandidates.length >= TOP_K) break;
    const sid = index.passages[cand.pIdx].sessionId;
    const seen = perSessCount.get(sid) ?? 0;
    if (seen >= 2) continue;
    perSessCount.set(sid, seen + 1);
    topCandidates.push(cand);
  }
  const floorScore = topCandidates.length > 0 ? topCandidates[topCandidates.length - 1].score : 0;

  const selectedSlugs = new Set<string>();
  const passageById = new Map<string, IndexedPassage>();
  const nodes: GraphPassageNode[] = topCandidates.map(({ pIdx, score }) => {
    const p = index.passages[pIdx];
    selectedSlugs.add(p.slug);
    passageById.set(p.id, p);
    return {
      id: p.id,
      slug: p.slug,
      sphere: "work",
      text: p.text,
      lexical_score: Math.max(0.001, score - floorScore * 0.5),
      access_timestamps_ms: [p.sessionMs],
    };
  });

  const activeEdges: BiTemporalEdgeInput[] = [];
  const seenEdge = new Set<string>();
  for (const node of nodes) {
    const edges = index.edgesByPassage.get(node.slug);
    if (!edges) continue;
    for (const e of edges) {
      if (!selectedSlugs.has(e.source_slug) || !selectedSlugs.has(e.target_key)) continue;
      const key = `${e.source_slug}|${e.target_key}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      activeEdges.push(e);
    }
  }

  const graphInput: GraphRankInput = {
    query: item.question,
    allowed_spheres: ["work"],
    now_ms: questionMs,
    valid_at_ms: questionMs,
    tx_at_ms: questionMs,
    nodes,
    edges: activeEdges,
  };

  const graphOut = nativeRankMemoryGraph<GraphRankOutput>(graphInput);
  if (!graphOut) {
    throw new Error("Compiled Rust engram_rank_memory_graph returned null during benchmark");
  }

  // 4. Aggregate passage scores from compiled Rust graph engine back to parent session ID
  const sessionPassageScores = new Map<string, number[]>();
  for (const r of graphOut.ranked) {
    const p = passageById.get(r.id);
    if (!p) continue;
    let arr = sessionPassageScores.get(p.sessionId);
    if (!arr) {
      arr = [];
      sessionPassageScores.set(p.sessionId, arr);
    }
    arr.push(r.total_score);
  }

  let maxSessionPrior = 1e-9;
  for (const v of sessionPrior.values()) {
    if (v > maxSessionPrior) maxSessionPrior = v;
  }

  const rankedSessions: Array<{ id: string; score: number; sessionMs: number }> = [];
  for (let i = 0; i < index.sessions.length; i++) {
    const sess = index.sessions[i];
    const pScores = sessionPassageScores.get(sess.sessionId);
    const normPrior = (sessionPrior.get(sess.sessionId) ?? 0) / maxSessionPrior;
    let agg = 0;
    if (pScores && pScores.length > 0) {
      pScores.sort((a, b) => b - a);
      agg = 1 + pScores[0] + 0.2 * (pScores[1] ?? 0) + 0.18 * normPrior;
    } else {
      agg = 0.18 * normPrior;
    }
    rankedSessions.push({
      id: sess.sessionId,
      score: agg,
      sessionMs: sess.sessionMs,
    });
  }

  rankedSessions.sort((a, b) => b.score - a.score || b.sessionMs - a.sessionMs);
  return rankedSessions.map((s) => s.id);
}

async function main() {
  if (!isNativeCoreLoaded()) {
    throw new Error(
      "Compiled Rust FFI library not found. Build it first:\n  cargo build --release -p engram-core-ffi",
    );
  }

  const startedAt = performance.now();
  const { sha256, bytes } = await ensureDatasetDownloaded();
  const dataset = JSON.parse(readFileSync(DATASET_PATH, "utf8")) as LongMemEvalItem[];
  if (!Array.isArray(dataset) || dataset.length !== 500) {
    throw new Error(`Expected 500 questions in LongMemEval-S dataset, got ${Array.isArray(dataset) ? dataset.length : "non-array"}`);
  }

  const methods = {
    cosine64: {
      overall: newAccumulator(),
      byType: new Map<string, MetricAccumulator>(),
      queryMs: [] as number[],
    },
    bm25Session: {
      overall: newAccumulator(),
      byType: new Map<string, MetricAccumulator>(),
      queryMs: [] as number[],
    },
    engram: {
      overall: newAccumulator(),
      byType: new Map<string, MetricAccumulator>(),
      ingestMs: [] as number[],
      queryMs: [] as number[],
    },
  };

  let evaluatedQuestions = 0;
  let abstentionExcluded = 0;

  for (let i = 0; i < dataset.length; i++) {
    const item = dataset[i];
    const validIds = (item.answer_session_ids ?? []).filter((id) =>
      item.haystack_session_ids.includes(id),
    );
    if (item.question_id.endsWith("_abs") || validIds.length === 0) {
      abstentionExcluded += 1;
      continue;
    }

    evaluatedQuestions += 1;
    const qType = item.question_type || "unknown";

    const getBucket = (m: Map<string, MetricAccumulator>) => {
      let bucket = m.get(qType);
      if (!bucket) {
        bucket = newAccumulator();
        m.set(qType, bucket);
      }
      return bucket;
    };

    // Method 1: Whole-Session Cosine-64 Baseline
    const t0 = performance.now();
    const cosRanked = rankCosine64Baseline(item);
    methods.cosine64.queryMs.push(performance.now() - t0);
    recordQueryScore(methods.cosine64.overall, cosRanked, validIds);
    recordQueryScore(getBucket(methods.cosine64.byType), cosRanked, validIds);

    // Method 2: Whole-Session Unstemmed Okapi BM25 Baseline
    const t1 = performance.now();
    const bm25Ranked = rankWholeSessionBm25Baseline(item);
    methods.bm25Session.queryMs.push(performance.now() - t1);
    recordQueryScore(methods.bm25Session.overall, bm25Ranked, validIds);
    recordQueryScore(getBucket(methods.bm25Session.byType), bm25Ranked, validIds);

    // Method 3: Engram Turn-Salient Stemmed BM25 + Rust Bi-Temporal PPR + ACT-R (`bun:ffi`)
    const tIngest = performance.now();
    const index = buildEngramHaystackIndex(item);
    methods.engram.ingestMs.push(performance.now() - tIngest);

    const tQuery = performance.now();
    const engramRanked = rankEngramBiTemporalGraph(item, index);
    methods.engram.queryMs.push(performance.now() - tQuery);
    recordQueryScore(methods.engram.overall, engramRanked, validIds);
    recordQueryScore(getBucket(methods.engram.byType), engramRanked, validIds);
  }

  const wallSeconds = Number(((performance.now() - startedAt) / 1000).toFixed(2));
  const categoryOrder = [
    "single-session-user",
    "single-session-assistant",
    "single-session-preference",
    "multi-session",
    "temporal-reasoning",
    "knowledge-update",
  ];

  const categoriesJson: Record<string, {
    count: number;
    cosine_64_session: MethodMetrics;
    bm25_session: MethodMetrics;
    engram_bitemporal_graph: MethodMetrics;
  }> = {};

  for (const cat of categoryOrder) {
    const eAcc = methods.engram.byType.get(cat);
    const bAcc = methods.bm25Session.byType.get(cat);
    const cAcc = methods.cosine64.byType.get(cat);
    if (!eAcc || !bAcc || !cAcc) continue;
    categoriesJson[cat] = {
      count: eAcc.count,
      cosine_64_session: finalizeAccumulator(cAcc),
      bm25_session: finalizeAccumulator(bAcc),
      engram_bitemporal_graph: finalizeAccumulator(eAcc),
    };
  }

  const output = {
    benchmark: "LongMemEval-S",
    sourceUrl: DATASET_URL,
    datasetSha256: sha256,
    datasetBytes: bytes,
    recordedAt: new Date().toISOString(),
    gitCommit: cmdText(["git", "rev-parse", "--short", "HEAD"]),
    hardware: {
      cpu: cpus()[0]?.model?.trim() || "unknown",
      cores: cpus().length,
      platform: `${platform()} ${release()} (${arch()})`,
      bunVersion: typeof Bun !== "undefined" ? Bun.version : "unknown",
      rustcVersion: cmdText(["rustc", "--version"]),
      nativeFfiLoaded: true,
    },
    apiCostUsd: 0,
    wallTimeSeconds: wallSeconds,
    datasetCounts: {
      totalDatasetQuestions: dataset.length,
      evaluatedQuestions,
      abstentionQuestionsExcluded: abstentionExcluded,
    },
    overall: {
      cosine_64_session: finalizeAccumulator(methods.cosine64.overall),
      bm25_session: finalizeAccumulator(methods.bm25Session.overall),
      engram_bitemporal_graph: finalizeAccumulator(methods.engram.overall),
    },
    categories: categoriesJson,
    latency: {
      cosine64Query: quantiles(methods.cosine64.queryMs),
      bm25SessionQuery: quantiles(methods.bm25Session.queryMs),
      engramIngestPerHaystack: quantiles(methods.engram.ingestMs),
      engramQueryWithRustPpr: quantiles(methods.engram.queryMs),
    },
  };

  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(RESULT_PATH, `${JSON.stringify(output, null, 2)}\n`);

  const ovE = output.overall.engram_bitemporal_graph;
  const ovB = output.overall.bm25_session;
  const ovC = output.overall.cosine_64_session;
  console.log(`\nLongMemEval-S (${evaluatedQuestions}/${dataset.length} answerable questions · ${abstentionExcluded} _abs excluded · $${output.apiCostUsd.toFixed(2)} API cost · ${wallSeconds}s)`);
  console.log(`Overall Recall@1 : Engram ${ovE.recall1}% | Session-BM25 ${ovB.recall1}% | Cosine-64 ${ovC.recall1}%`);
  console.log(`Overall Recall@5 : Engram ${ovE.recall5}% | Session-BM25 ${ovB.recall5}% | Cosine-64 ${ovC.recall5}%`);
  console.log(`Overall Recall@10: Engram ${ovE.recall10}% | Session-BM25 ${ovB.recall10}% | Cosine-64 ${ovC.recall10}%`);
  console.log(`Overall NDCG@5   : Engram ${ovE.ndcg5}% | Session-BM25 ${ovB.ndcg5}% | Cosine-64 ${ovC.ndcg5}%`);
  console.log(`Engram Query + Rust PPR Latency: p50 ${output.latency.engramQueryWithRustPpr.p50Ms} ms · p95 ${output.latency.engramQueryWithRustPpr.p95Ms} ms`);
  console.log("\nPer-Category Recall@5:");
  for (const cat of categoryOrder) {
    const row = categoriesJson[cat];
    if (!row) continue;
    console.log(
      `  ${cat.padEnd(26)} (N=${String(row.count).padStart(3)}): Engram ${String(row.engram_bitemporal_graph.recall5).padStart(5)}% | BM25 ${String(row.bm25_session.recall5).padStart(5)}% | Cosine-64 ${String(row.cosine_64_session.recall5).padStart(5)}%`,
    );
  }
  console.log(`\nWrote ${RESULT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
