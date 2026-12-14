import { createHash } from "node:crypto";
import type postgres from "postgres";
import { brainClient, ensureBrain } from "./brain";
import { inferSphereForSlug, pageMatchesSpheres } from "./connection-scopes";
import { currentOrg } from "./context";
import { dataSql, sql } from "./db";
import { nativeEvaluateConformalScope } from "./native-core";
import { evaluatePolicyRules, listScopingPolicies, type ScopingPolicyRecord } from "./policy-compiler";
import type { TokenRecord } from "./policies";
import { enqueueReviewItem, getReviewItem, setReviewState } from "./review/store";
import { sha256 } from "./hash";
import { withMemoryWriteLock } from "./write-coordination";

const SEED_CALIBRATION = [
  0.04, 0.06, 0.08, 0.10, 0.12, 0.14, 0.16, 0.18, 0.20, 0.22,
  0.24, 0.26, 0.28, 0.30, 0.32, 0.34, 0.36, 0.38, 0.42,
];
const CANDIDATE_SPHERES = ["personal", "work", "projects"] as const;
const PERSONAL_TERMS = new Set([
  "health", "doctor", "therapy", "salary", "tax", "bank",
  "mortgage", "family", "journal", "diary", "passport", "private",
]);
const WORK_TERMS = new Set([
  "deploy", "production", "sprint", "client", "invoice", "roadmap",
  "incident", "sla", "customer", "okrs", "review", "pr",
]);
const PROJECT_TERMS = new Set([
  "architecture", "refactor", "benchmark", "crate", "schema", "migration",
  "repo", "sdk", "api",
]);
const TAINT_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_SHINGLES = 128;

export interface ParagraphSplit {
  text: string;
  sphere: string;
  confidence: number;
}

export interface ConformalEvaluation {
  target_sphere: string;
  confidence: number;
  prediction_set: string[];
  quantile_threshold: number;
  effective_alpha: number;
  decision: "auto" | "quarantine";
  mixed_sensitivity: boolean;
  probs: Record<string, number>;
  paragraph_splits: ParagraphSplit[];
}

export interface WriteScopingProvenance {
  originAgent: string;
  profile: string | null;
  sessionReadSpheres: string[];
  tainted: boolean;
  taintOverlap: boolean;
  confidence: number;
  predictionSet: string[];
  quantileThreshold: number;
  effectiveAlpha: number;
  policyRuleId: string | null;
  decidedAt: string;
}

export interface WriteScopingDecision {
  decision: "auto" | "quarantine" | "deny";
  reason: string;
  targetSphere: string;
  confidence: number;
  predictionSet: string[];
  quantileThreshold: number;
  effectiveAlpha: number;
  mixedSensitivity: boolean;
  paragraphSplits: ParagraphSplit[];
  tainted: boolean;
  taintOverlap: boolean;
  provenance: WriteScopingProvenance;
}

function fnv1a32(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function featureHashScores(text: string): [number, number, number] {
  const normalized = text.toLowerCase().replace(/\s/g, " ");
  const bytes = new TextEncoder().encode(normalized);
  if (bytes.length < 3) return [0, 0, 0];
  const acc: [number, number, number] = [0, 0, 0];
  for (let i = 0; i <= bytes.length - 3; i++) {
    const tri = bytes.subarray(i, i + 3);
    const bucket = fnv1a32(tri) % 1024;
    const sign = (fnv1a32(new Uint8Array([tri[0], tri[1], tri[2], 0x55])) & 1) === 0 ? 1 : -1;
    acc[bucket % 3] += sign * 0.02;
  }
  for (let i = 0; i < 3; i++) {
    acc[i] = Math.max(-0.25, Math.min(0.25, acc[i]));
  }
  return acc;
}

function scoreTextLogits(text: string, topic?: string | null, explicitSphere?: string | null): Record<string, number> {
  const tokens = text.toLowerCase().match(/[a-z0-9_-]+/g) ?? [];
  const logits = [0, 0, 0];
  const addPrior = (hint: string, weight: number) => {
    const lower = hint.trim().toLowerCase();
    if (lower === "personal") logits[0] += weight;
    else if (lower === "work" || lower === "clients" || lower.startsWith("client:")) logits[1] += weight;
    else if (lower === "projects" || lower.startsWith("project:")) logits[2] += weight;
  };
  if (explicitSphere) addPrior(explicitSphere, 2.2);
  if (topic) addPrior(inferSphereForSlug(topic), 1.8);
  for (const tok of tokens) {
    if (PERSONAL_TERMS.has(tok)) logits[0] += 1.45;
    if (WORK_TERMS.has(tok)) logits[1] += 1.45;
    if (PROJECT_TERMS.has(tok)) logits[2] += 1.35;
  }
  const hashBias = featureHashScores(text);
  for (let i = 0; i < 3; i++) logits[i] += hashBias[i];
  const maxLogit = Math.max(...logits);
  const exps = logits.map(l => Math.exp((l - maxLogit) * 1.15));
  const sum = exps.reduce((a, b) => a + b, 0);
  const probs: Record<string, number> = {};
  CANDIDATE_SPHERES.forEach((sphere, i) => {
    const p = sum > 0 ? exps[i] / sum : 1 / 3;
    probs[sphere] = Math.round(p * 10000) / 10000;
  });
  return probs;
}

export function splitConformalQuantile(calibrationScores: number[], alpha: number): number {
  const clampedAlpha = Math.max(0.005, Math.min(0.5, alpha));
  let scores = calibrationScores.length >= 10
    ? calibrationScores.filter(Number.isFinite).map(s => Math.max(0, Math.min(1, s)))
    : [...SEED_CALIBRATION];
  if (!scores.length) scores = [...SEED_CALIBRATION];
  scores.sort((a, b) => a - b);
  const n = scores.length;
  const rank = Math.ceil((n + 1) * (1 - clampedAlpha));
  if (rank <= 0) return scores[0];
  if (rank > n) return 1.0;
  return scores[rank - 1];
}

export function tsEvaluateConformalScope(input: {
  text: string;
  topic?: string | null;
  explicit_sphere?: string | null;
  tainted?: boolean;
  taint_overlap?: boolean;
  alpha?: number;
  calibration_scores?: number[];
}): ConformalEvaluation {
  const baseAlpha = Math.max(0.005, Math.min(0.5, input.alpha ?? 0.10));
  const effectiveAlpha = input.tainted ? Math.min(baseAlpha, 0.03) : baseAlpha;
  const quantile = splitConformalQuantile(input.calibration_scores ?? [], effectiveAlpha);
  const probs = scoreTextLogits(input.text, input.topic, input.explicit_sphere);

  const predictionSet: string[] = [];
  let bestSphere = "work";
  let bestProb = -1;
  for (const sphere of Object.keys(probs).sort()) {
    const prob = probs[sphere];
    if (prob > bestProb) {
      bestProb = prob;
      bestSphere = sphere;
    }
    if (1 - prob <= quantile + 1e-9) {
      predictionSet.push(sphere);
    }
  }
  if (input.explicit_sphere) {
    const lower = input.explicit_sphere.trim().toLowerCase();
    if (lower && !(CANDIDATE_SPHERES as readonly string[]).includes(lower)) {
      bestSphere = lower;
    }
  }

  const splits: ParagraphSplit[] = [];
  let strongPersonal = false;
  let strongWork = false;
  for (const rawPara of input.text.split("\n\n")) {
    const para = rawPara.trim();
    if (!para) continue;
    const pProbs = scoreTextLogits(para, null, null);
    let pBest = "work";
    let pConf = -1;
    for (const [k, v] of Object.entries(pProbs)) {
      if (v > pConf) { pBest = k; pConf = v; }
    }
    if (pBest === "personal" && pConf > 0.65) strongPersonal = true;
    if (pBest === "work" && pConf > 0.65) strongWork = true;
    splits.push({ text: para, sphere: pBest, confidence: pConf });
  }
  const allTokens = input.text.toLowerCase().match(/[a-z0-9_-]+/g) ?? [];
  const inlinePersonalHits = allTokens.filter(t => PERSONAL_TERMS.has(t)).length;
  const inlineWorkHits = allTokens.filter(t => WORK_TERMS.has(t)).length;
  const mixedSensitivity = (strongPersonal && strongWork) || (inlinePersonalHits >= 2 && inlineWorkHits >= 2);
  const decision = predictionSet.length === 1 && !mixedSensitivity && !input.taint_overlap ? "auto" : "quarantine";
  return {
    target_sphere: bestSphere,
    confidence: Math.round(bestProb * 10000) / 10000,
    prediction_set: predictionSet,
    quantile_threshold: Math.round(quantile * 10000) / 10000,
    effective_alpha: effectiveAlpha,
    decision,
    mixed_sensitivity: mixedSensitivity,
    probs,
    paragraph_splits: splits,
  };
}

export function evaluateConformalScope(input: {
  text: string;
  topic?: string | null;
  explicit_sphere?: string | null;
  tainted?: boolean;
  taint_overlap?: boolean;
  alpha?: number;
  calibration_scores?: number[];
}): ConformalEvaluation {
  return nativeEvaluateConformalScope<ConformalEvaluation>(input) ?? tsEvaluateConformalScope(input);
}

/** Extracts salted 4-word shingle digests without retaining plaintext personal text. */
export function extractSensitiveShingleHashes(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  if (words.length < 4) return [];
  const out = new Set<string>();
  for (let i = 0; i <= words.length - 4; i++) {
    const quad = `${words[i]} ${words[i + 1]} ${words[i + 2]} ${words[i + 3]}`;
    out.add(createHash("sha256").update(`engram-shingle/v1:${quad}`).digest("hex").slice(0, 16));
    if (out.size >= MAX_SHINGLES) break;
  }
  return [...out];
}

export interface SessionTaintState {
  readSpheres: string[];
  shingleHashes: string[];
}

export async function recordSessionRead(
  orgId: number,
  sessionKey: string,
  actorName: string,
  sphere: string,
  textSample: string,
  db: postgres.Sql = sql,
): Promise<void> {
  const normSphere = sphere.trim().toLowerCase();
  if (!sessionKey || !normSphere || normSphere === "all" || normSphere === "general") return;
  const newShingles = normSphere === "personal" ? extractSensitiveShingleHashes(textSample) : [];
  try {
    await db.begin(async tx => {
      const existing = await tx`
        SELECT read_spheres, shingle_hashes FROM session_taint_ledger
        WHERE org_id = ${orgId} AND session_key = ${sessionKey} AND expires_at > now()
        FOR UPDATE`;
      const prevSpheres = Array.isArray(existing[0]?.read_spheres) ? existing[0].read_spheres.map(String) : [];
      const prevShingles = Array.isArray(existing[0]?.shingle_hashes) ? existing[0].shingle_hashes.map(String) : [];
      const mergedSpheres = [...new Set([...prevSpheres, normSphere])].slice(0, 16);
      const mergedShingles = [...new Set([...prevShingles, ...newShingles])].slice(-MAX_SHINGLES);
      const expiresAt = new Date(Date.now() + TAINT_TTL_MS);
      await tx`
        INSERT INTO session_taint_ledger (org_id, session_key, actor, read_spheres, shingle_hashes, updated_at, expires_at)
        VALUES (${orgId}, ${sessionKey}, ${actorName}, ${tx.json(mergedSpheres)}, ${tx.json(mergedShingles)}, now(), ${expiresAt})
        ON CONFLICT (org_id, session_key) DO UPDATE SET
          actor = EXCLUDED.actor,
          read_spheres = EXCLUDED.read_spheres,
          shingle_hashes = EXCLUDED.shingle_hashes,
          updated_at = now(),
          expires_at = EXCLUDED.expires_at`;
    });
  } catch { /* Taint tracking is best-effort on minimal unit mocks without DB tables. */ }
}

export async function loadSessionTaint(
  orgId: number,
  sessionKey: string | undefined,
  db: postgres.Sql = sql,
): Promise<SessionTaintState> {
  if (!sessionKey) return { readSpheres: [], shingleHashes: [] };
  try {
    const rows = await db`
      SELECT read_spheres, shingle_hashes FROM session_taint_ledger
      WHERE org_id = ${orgId} AND session_key = ${sessionKey} AND expires_at > now()
      LIMIT 1`;
    if (!rows[0]) return { readSpheres: [], shingleHashes: [] };
    return {
      readSpheres: Array.isArray(rows[0].read_spheres) ? rows[0].read_spheres.map(String) : [],
      shingleHashes: Array.isArray(rows[0].shingle_hashes) ? rows[0].shingle_hashes.map(String) : [],
    };
  } catch {
    return { readSpheres: [], shingleHashes: [] };
  }
}

async function loadCalibrationScores(orgId: number, db: postgres.Sql): Promise<number[]> {
  try {
    const rows = await db`
      SELECT nonconformity FROM conformal_calibration
      WHERE org_id = ${orgId}
      ORDER BY recorded_at DESC
      LIMIT 200`;
    return rows.map(r => Number(r.nonconformity)).filter(Number.isFinite);
  } catch {
    return [];
  }
}

export async function evaluateWriteScoping(
  input: {
    actor: TokenRecord;
    sessionKey?: string;
    text: string;
    topic?: string | null;
    explicitSphere?: string | null;
    alpha?: number;
  },
  options: { db?: postgres.Sql; policies?: ScopingPolicyRecord[]; calibrationScores?: number[]; taint?: SessionTaintState } = {},
): Promise<WriteScopingDecision> {
  const db = options.db ?? sql;
  const [policies, taint, calibration] = await Promise.all([
    options.policies ?? listScopingPolicies(input.actor.orgId, db),
    options.taint ?? loadSessionTaint(input.actor.orgId, input.sessionKey, db),
    options.calibrationScores ?? loadCalibrationScores(input.actor.orgId, db),
  ]);

  const preliminarySphere = input.explicitSphere?.trim().toLowerCase()
    || (input.topic ? inferSphereForSlug(input.topic) : "general");
  const tainted = taint.readSpheres.includes("personal") && preliminarySphere !== "personal";
  const writeShingles = extractSensitiveShingleHashes(input.text);
  const taintShingleSet = new Set(taint.shingleHashes);
  const overlapCount = writeShingles.filter(s => taintShingleSet.has(s)).length;
  const taintOverlap = tainted && overlapCount > 0;

  const evalResult = evaluateConformalScope({
    text: input.text,
    topic: input.topic ?? null,
    explicit_sphere: input.explicitSphere ?? null,
    tainted,
    taint_overlap: taintOverlap,
    alpha: input.alpha,
    calibration_scores: calibration,
  });

  const targetSphere = input.explicitSphere?.trim().toLowerCase() || evalResult.target_sphere;
  const policyCheck = evaluatePolicyRules(policies, {
    actor: input.actor,
    sphere: targetSphere,
    slug: input.topic ?? null,
    text: input.text,
    operation: "write",
  });

  const provenance: WriteScopingProvenance = {
    originAgent: input.actor.name,
    profile: input.actor.profile ?? null,
    sessionReadSpheres: taint.readSpheres,
    tainted,
    taintOverlap,
    confidence: evalResult.confidence,
    predictionSet: evalResult.prediction_set,
    quantileThreshold: evalResult.quantile_threshold,
    effectiveAlpha: evalResult.effective_alpha,
    policyRuleId: policyCheck.matchedRuleId ?? null,
    decidedAt: new Date().toISOString(),
  };

  if (policyCheck.verdict === "deny") {
    return {
      decision: "deny",
      reason: "policy_denied",
      targetSphere,
      confidence: evalResult.confidence,
      predictionSet: evalResult.prediction_set,
      quantileThreshold: evalResult.quantile_threshold,
      effectiveAlpha: evalResult.effective_alpha,
      mixedSensitivity: evalResult.mixed_sensitivity,
      paragraphSplits: evalResult.paragraph_splits,
      tainted,
      taintOverlap,
      provenance,
    };
  }

  if (input.actor.spheres && input.actor.spheres.length && !input.actor.spheres.includes("all")) {
    if (!pageMatchesSpheres({ sphere: targetSphere, slug: input.topic ?? undefined }, input.actor.spheres)) {
      return {
        decision: "quarantine",
        reason: "outside_connection_sphere_clearance",
        targetSphere,
        confidence: evalResult.confidence,
        predictionSet: evalResult.prediction_set,
        quantileThreshold: evalResult.quantile_threshold,
        effectiveAlpha: evalResult.effective_alpha,
        mixedSensitivity: evalResult.mixed_sensitivity,
        paragraphSplits: evalResult.paragraph_splits,
        tainted,
        taintOverlap,
        provenance,
      };
    }
  }

  if (policyCheck.verdict === "require_approval") {
    return {
      decision: "quarantine",
      reason: "policy_requires_approval",
      targetSphere,
      confidence: evalResult.confidence,
      predictionSet: evalResult.prediction_set,
      quantileThreshold: evalResult.quantile_threshold,
      effectiveAlpha: evalResult.effective_alpha,
      mixedSensitivity: evalResult.mixed_sensitivity,
      paragraphSplits: evalResult.paragraph_splits,
      tainted,
      taintOverlap,
      provenance,
    };
  }

  const reason = evalResult.decision === "auto"
    ? "conformal_single_set"
    : taintOverlap
      ? "session_taint_overlap"
      : evalResult.mixed_sensitivity
        ? "mixed_sensitivity"
        : "conformal_uncertainty";

  return {
    decision: evalResult.decision,
    reason,
    targetSphere,
    confidence: evalResult.confidence,
    predictionSet: evalResult.prediction_set,
    quantileThreshold: evalResult.quantile_threshold,
    effectiveAlpha: evalResult.effective_alpha,
    mixedSensitivity: evalResult.mixed_sensitivity,
    paragraphSplits: evalResult.paragraph_splits,
    tainted,
    taintOverlap,
    provenance,
  };
}

export async function quarantineWriteEntry(
  input: {
    orgId: number;
    entryId: string;
    slug: string;
    text: string;
    scoping: WriteScopingDecision;
  },
): Promise<{ reviewId: number | null }> {
  const fingerprint = sha256(JSON.stringify(["sphere_quarantine", input.orgId, input.entryId, input.scoping.targetSphere]));
  const review = await enqueueReviewItem({
    fingerprint,
    entryId: input.entryId,
    kind: "sphere_quarantine",
    confidence: input.scoping.confidence,
    payload: {
      slug: input.slug,
      proposedSphere: input.scoping.targetSphere,
      reason: input.scoping.reason,
      predictionSet: input.scoping.predictionSet,
      mixedSensitivity: input.scoping.mixedSensitivity,
      tainted: input.scoping.tainted,
      taintOverlap: input.scoping.taintOverlap,
      provenance: input.scoping.provenance,
      excerpt: input.text.slice(0, 600),
    },
  });
  return { reviewId: review?.id ?? null };
}

const KNOWN_TOP_SPHERES = new Set(["personal", "work", "projects", "general", "notes"]);

/** Re-routes a quarantined page slug into the confirmed target compartment without losing its leaf path. */
export function rerouteSlugToSphere(slug: string, proposedSphere: string, resolvedSphere: string): string {
  const safeSphere = resolvedSphere.trim().toLowerCase().replace(/[^a-z0-9:_-]/g, "") || "personal";
  const parts = slug
    .trim()
    .split("/")
    .map(p => p.trim())
    .filter(p => p && p !== "." && p !== "..");
  if (!parts.length) return `${safeSphere}/approved-memory`;
  const first = parts[0].toLowerCase();
  if (first === safeSphere) return parts.join("/");
  if (KNOWN_TOP_SPHERES.has(first) || first === proposedSphere.trim().toLowerCase()) {
    return [safeSphere, ...(parts.slice(1).length ? parts.slice(1) : ["entry"])].join("/");
  }
  return [safeSphere, ...parts].join("/");
}

function parseBrainJson(result: any): any {
  if (!result || result.isError) return null;
  const text = Array.isArray(result.content)
    ? result.content.find((c: any) => c?.type === "text")?.text
    : null;
  if (typeof text !== "string") return null;
  try { return JSON.parse(text); } catch { return null; }
}

export async function resolveQuarantinedEntry(
  actor: TokenRecord,
  reviewId: number,
  input: { action: "approve" | "reject"; targetSphere?: string },
  centralDb: postgres.Sql = sql,
  tenantDb: postgres.Sql = dataSql(),
): Promise<{ ok: boolean; reviewId: number; state: string; sphere: string; slug: string }> {
  const item = await getReviewItem(reviewId);
  if (!item || item.kind !== "sphere_quarantine") {
    throw new Error("Quarantine item not found.");
  }
  if (item.state !== "pending") {
    throw new Error("Quarantine item was already resolved.");
  }
  const proposedSphere = typeof item.payload?.proposedSphere === "string" ? item.payload.proposedSphere : "personal";
  const resolvedSphere = (input.targetSphere?.trim().toLowerCase() || (input.action === "approve" ? proposedSphere : "personal"));
  const state = input.action === "approve" ? "approved" : "rejected";

  const entryRows = item.entryId
    ? await tenantDb`SELECT id, slug, raw_text FROM memory_entries WHERE id = ${item.entryId} LIMIT 1`
    : [];
  const rawSlug = typeof entryRows[0]?.slug === "string"
    ? entryRows[0].slug
    : (typeof item.payload?.slug === "string" ? item.payload.slug : `${proposedSphere}/entry`);
  const rawText = typeof entryRows[0]?.raw_text === "string" && entryRows[0].raw_text.trim()
    ? entryRows[0].raw_text.trim()
    : (typeof item.payload?.excerpt === "string" ? item.payload.excerpt.trim() : "");
  const targetSlug = input.action === "approve"
    ? rerouteSlugToSphere(rawSlug, proposedSphere, resolvedSphere)
    : rawSlug;

  // Materialize approved memory into native_pages BEFORE marking the review approved
  // so a failed brain write leaves the quarantine proposal recoverable.
  const org = currentOrg();
  if (input.action === "approve" && rawText && org) {
    await ensureBrain(org);
    const bullet = rawText.startsWith("- ") ? rawText : `- ${new Date().toISOString()} — ${rawText}`;
    await withMemoryWriteLock(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const existing = parseBrainJson(await brainClient().callTool({
          name: "get_page",
          arguments: { slug: targetSlug },
        }));
        const expectedHash = typeof existing?.content_hash === "string" ? existing.content_hash : null;
        const prior = typeof existing?.compiled_truth === "string" && existing.compiled_truth.trim()
          ? existing.compiled_truth.trimEnd()
          : "";
        if (prior.includes(rawText)) return;
        const leafTitle = targetSlug.split("/").pop()?.replace(/[-_]+/g, " ") || "Approved memory";
        const title = (typeof existing?.title === "string" && existing.title.trim()) ? existing.title.trim() : leafTitle;
        const body = prior ? `${prior}\n\n${bullet}` : `# ${title}\n\n${bullet}`;
        const content = `---\ntitle: ${JSON.stringify(title)}\n---\n\n${body}\n`;
        const putRes = await brainClient().callTool({
          name: "put_page",
          arguments: { slug: targetSlug, content, expected_hash: expectedHash },
        });
        if (!putRes?.isError) return;
        const errText = Array.isArray(putRes?.content)
          ? putRes.content.map((c: any) => c?.text ?? "").join(" ")
          : "put_page rejected";
        if (errText.includes("ENGRAM_CAS_CONFLICT") && attempt < 2) continue;
        throw new Error(`Could not write approved memory to ${targetSlug}: ${errText}`);
      }
    });
  }

  const updated = await setReviewState(reviewId, state, actor.email ?? actor.name);
  if (!updated) throw new Error("Quarantine item was already resolved.");

  if (item.entryId) {
    await tenantDb`
      UPDATE memory_entries
      SET quarantine_state = ${state},
          sphere = ${resolvedSphere},
          slug = ${targetSlug},
          updated_at = now()
      WHERE id = ${item.entryId}`;
  }

  // Calibration feedback for conformal auto-scoping (nonconformity = 1 - P(true_sphere))
  const conf = Number(item.confidence ?? 0.5);
  const same = proposedSphere === resolvedSphere && input.action === "approve";
  const nonconformity = Math.max(0, Math.min(1, same ? 1 - conf : 1 - (1 - conf) / 2));
  const tainted = Boolean((item.payload as any)?.tainted);
  await centralDb`
    INSERT INTO conformal_calibration (org_id, predicted_sphere, true_sphere, nonconformity, tainted)
    VALUES (${actor.orgId}, ${proposedSphere}, ${resolvedSphere}, ${nonconformity}, ${tainted})`;

  return { ok: true, reviewId, state, sphere: resolvedSphere, slug: targetSlug };
}
