import { randomBytes } from "node:crypto";
import type postgres from "postgres";
import { cleanConnectionLabel, normalizeSpheres, validateProfileSlug } from "./connection-scopes";
import { sql } from "./db";
import type { TokenRecord } from "./policies";
import { redactSecrets } from "./redact";

export type PolicyEffect = "allow" | "deny" | "require_approval";
export type PolicyOperation = "read" | "write";
export type SphereSensitivity = "restricted" | "standard" | "shared";

export interface PolicyRuleIR {
  version: 1;
  effect: PolicyEffect;
  subjects: string[];
  spheres: string[];
  operations: PolicyOperation[];
  topicPatterns: string[];
  excludeTerms: string[];
}

export interface PolicyToggleView {
  effect: PolicyEffect;
  subjects: string[];
  spheres: string[];
  read: boolean;
  write: boolean;
  topicPatterns: string[];
  excludeTerms: string[];
}

export interface WorkspaceSphereRecord {
  orgId: number;
  slug: string;
  label: string;
  sensitivity: SphereSensitivity;
  parentSlug: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface ScopingPolicyRecord {
  id: string;
  orgId: number;
  name: string;
  sourceNl: string | null;
  backTranslation: string;
  ir: PolicyRuleIR;
  toggles: PolicyToggleView;
  enabled: boolean;
  confirmedBy: string;
  createdAt: string;
  updatedAt: string;
}

export class PolicyCompilerError extends Error {
  constructor(message: string, public status = 400, public code = "invalid_policy") {
    super(message);
  }
}

const SPHERE_SLUG_RE = /^[a-z0-9][a-z0-9:_-]{0,47}$/;
const TOPIC_PATTERN_RE = /^[a-z0-9][a-z0-9/_*-]{0,47}$/;
const SUBJECT_RE = /^(?:all|(?:provider|profile|label):[a-z0-9][a-z0-9._-]{0,63}|agent:[a-z0-9][a-z0-9._:@-]{0,127})$/;

function normalizeSubjectList(input: unknown): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? [input] : [];
  const out = new Set<string>();
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const norm = item.trim().toLowerCase().replace(/\s+/g, "-");
    if (SUBJECT_RE.test(norm)) out.add(norm);
    if (out.size >= 16) break;
  }
  if (!out.size || out.has("all")) return ["all"];
  return [...out].sort();
}

function normalizeOperations(input: unknown): PolicyOperation[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? [input] : [];
  const out = new Set<PolicyOperation>();
  for (const item of arr) {
    if (item === "read" || item === "write") out.add(item);
  }
  if (!out.size) return ["read", "write"];
  return (["read", "write"] as const).filter(op => out.has(op));
}

function normalizeTopicPatterns(input: unknown): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? [input] : [];
  const out = new Set<string>();
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const norm = item.trim().toLowerCase().replace(/^\/+/, "");
    if (TOPIC_PATTERN_RE.test(norm)) out.add(norm);
    if (out.size >= 16) break;
  }
  return [...out].sort();
}

function normalizeExcludeTerms(input: unknown): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[,\s]+/) : [];
  const out = new Set<string>();
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const norm = item.trim().toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, "");
    if (norm.length >= 2 && norm.length <= 48) out.add(norm);
    if (out.size >= 24) break;
  }
  return [...out].sort();
}

function cleanEffect(value: unknown): PolicyEffect {
  if (value === "allow" || value === "deny" || value === "require_approval") return value;
  throw new PolicyCompilerError("effect must be allow, deny, or require_approval.");
}

export function normalizePolicyIr(raw: unknown): PolicyRuleIR {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PolicyCompilerError("Policy IR must be an object.");
  }
  const input = raw as Record<string, unknown>;
  return {
    version: 1,
    effect: cleanEffect(input.effect),
    subjects: normalizeSubjectList(input.subjects),
    spheres: normalizeSpheres(input.spheres).sort(),
    operations: normalizeOperations(input.operations),
    topicPatterns: normalizeTopicPatterns(input.topicPatterns),
    excludeTerms: normalizeExcludeTerms(input.excludeTerms),
  };
}

/** Lossless 1:1 conversion from UI toggles to canonical symbolic PolicyRuleIR. */
export function compilePolicyFromToggles(input: unknown): PolicyRuleIR {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PolicyCompilerError("Policy toggles must be an object.");
  }
  const raw = input as Record<string, unknown>;
  const operations: PolicyOperation[] = [];
  if (raw.read !== false) operations.push("read");
  if (raw.write !== false) operations.push("write");
  if (!operations.length) {
    throw new PolicyCompilerError("Select at least one operation (read or write).");
  }
  return {
    version: 1,
    effect: cleanEffect(raw.effect),
    subjects: normalizeSubjectList(raw.subjects),
    spheres: normalizeSpheres(raw.spheres).sort(),
    operations,
    topicPatterns: normalizeTopicPatterns(raw.topicPatterns),
    excludeTerms: normalizeExcludeTerms(raw.excludeTerms),
  };
}

/** Lossless 1:1 conversion from symbolic PolicyRuleIR back to toggle state. */
export function policyIrToToggles(ir: PolicyRuleIR): PolicyToggleView {
  return {
    effect: ir.effect,
    subjects: [...ir.subjects],
    spheres: [...ir.spheres],
    read: ir.operations.includes("read"),
    write: ir.operations.includes("write"),
    topicPatterns: [...ir.topicPatterns],
    excludeTerms: [...ir.excludeTerms],
  };
}

/**
 * Deterministic zero-AI natural-language policy compiler (ADR D4).
 * Always produces an inspectable PolicyRuleIR with 1:1 toggle parity and
 * mandatory plain-English back-translation before activation.
 */
export function compileNaturalLanguagePolicy(instructionRaw: string): PolicyRuleIR {
  const instruction = redactSecrets(instructionRaw).trim();
  if (instruction.length < 4 || instruction.length > 600) {
    throw new PolicyCompilerError("Policy instruction must be 4–600 characters.");
  }
  const lower = instruction.toLowerCase();

  let effect: PolicyEffect = "allow";
  if (/\b(?:never|do not|don't|block|forbid|deny|prohibit|disallow|prevent)\b/.test(lower)) {
    effect = "deny";
  } else if (/\b(?:approve|approval|ask me|ask first|review|quarantine|confirm|require consent)\b/.test(lower)) {
    effect = "require_approval";
  }

  const subjects = new Set<string>();
  if (/\bbusiness\s+chatgpt\b/.test(lower)) subjects.add("label:business-chatgpt");
  else if (/\bpersonal\s+chatgpt\b/.test(lower)) subjects.add("label:personal-chatgpt");
  else if (/\bchatgpt(?:\s+dots)?\b/.test(lower)) subjects.add("provider:chatgpt");

  if (/\bclaude\s+mobile\b/.test(lower)) subjects.add("label:claude-mobile");
  else if (/\bclaude(?:\s+code|\s+desktop)?\b/.test(lower)) subjects.add("provider:claude");

  if (/\bgrok(?:\s*bot)?\b/.test(lower)) subjects.add("provider:grok");
  if (/\bgemini\b/.test(lower)) subjects.add("provider:gemini");
  if (/\bcodex\b/.test(lower)) subjects.add("provider:codex");
  if (/\bcursor\b/.test(lower)) subjects.add("provider:cursor");

  for (const match of lower.matchAll(/\/mcp\/p\/([a-z0-9][a-z0-9-]{0,31})\b/g)) {
    const slug = validateProfileSlug(match[1]);
    if (slug) subjects.add(`profile:${slug}`);
  }

  const spheres = new Set<string>();
  const sphereScan = lower.replace(/\b(?:business|personal)\s+chatgpt\b/g, " ");
  if (/\bpersonal\b|\bprivate\b/.test(sphereScan)) spheres.add("personal");
  if (/\bwork\b|\bbusiness\b|\bcompany\b|\bcorporate\b/.test(sphereScan)) spheres.add("work");
  if (/\bprojects?\b/.test(sphereScan)) spheres.add("projects");
  for (const match of lower.matchAll(/\bproject:([a-z0-9][a-z0-9-]{0,31})\b/g)) {
    spheres.add(`project:${match[1]}`);
  }

  const operations = new Set<PolicyOperation>();
  if (/\b(?:reads?|recalls?|search(?:es)?|views?|sees?|access(?:es)?)\b/.test(lower)) operations.add("read");
  if (/\b(?:writes?|saves?|remembers?|posts?|publish(?:es)?|sends?|shares?|handoffs?)\b/.test(lower)) operations.add("write");
  if (!operations.size) {
    operations.add("read");
    operations.add("write");
  }

  const topicPatterns = new Set<string>();
  const domainKeywords: Array<[RegExp, string]> = [
    [/\bhealth\b|\bmedical\b|\btherapy\b/, "health/*"],
    [/\bfinance\b|\bbank(?:ing)?\b|\bsalary\b|\bincome\b/, "finance/*"],
    [/\btax(?:es)?\b/, "tax/*"],
    [/\blegal\b|\bcontract\b/, "legal/*"],
    [/\bdeploy(?:ment)?\b|\bproduction\b/, "deploy/*"],
    [/\bclients?\b|\bcustomer\b/, "clients/*"],
  ];
  for (const [re, pat] of domainKeywords) {
    if (re.test(lower)) topicPatterns.add(pat);
  }

  const excludeTerms = new Set<string>();
  const excMatch = /\b(?:except|excluding|without|other than)\b\s+([^.;!\n]+)/i.exec(lower);
  if (excMatch) {
    for (const token of excMatch[1].split(/[\s,]+/)) {
      const cleaned = token.trim().replace(/[^\p{L}\p{N}_-]/gu, "");
      if (cleaned.length >= 3 && !["and", "the", "for", "notes", "memory"].includes(cleaned)) {
        excludeTerms.add(cleaned);
      }
    }
  }

  return {
    version: 1,
    effect,
    subjects: subjects.size ? [...subjects].sort() : ["all"],
    spheres: spheres.size ? [...spheres].sort() : ["all"],
    operations: ["read", "write"].filter(op => operations.has(op as PolicyOperation)) as PolicyOperation[],
    topicPatterns: [...topicPatterns].sort(),
    excludeTerms: [...excludeTerms].sort(),
  };
}

/** Deterministic plain-English back-translation used as confirmation proof. */
export function backTranslatePolicy(ir: PolicyRuleIR): string {
  const effectVerb = ir.effect === "deny"
    ? "Deny"
    : ir.effect === "require_approval"
      ? "Require explicit human approval for"
      : "Allow";
  const ops = ir.operations.length === 2 ? "read and write" : ir.operations[0] ?? "read and write";
  const sphereList = ir.spheres.join(", ");
  const topicClause = ir.topicPatterns.length ? ` and topics [${ir.topicPatterns.join(", ")}]` : "";
  const subjectClause = ir.subjects.join(", ");
  const excludeClause = ir.excludeTerms.length ? ` excluding [${ir.excludeTerms.join(", ")}]` : "";
  return `${effectVerb} ${ops} access to spheres [${sphereList}]${topicClause} for [${subjectClause}]${excludeClause}.`;
}

function actorSubjectCandidates(actor: TokenRecord): Set<string> {
  const out = new Set<string>(["all", `agent:${actor.name.toLowerCase()}`]);
  if (actor.profile) out.add(`profile:${actor.profile.toLowerCase()}`);
  for (const rawLabel of [actor.connectionLabel, actor.source?.label, actor.name]) {
    if (!rawLabel) continue;
    const normLabel = rawLabel.trim().toLowerCase().replace(/\s+/g, "-");
    if (normLabel) out.add(`label:${normLabel}`);
    for (const prov of ["chatgpt", "claude", "grok", "gemini", "codex", "cursor"]) {
      if (normLabel.includes(prov)) out.add(`provider:${prov}`);
    }
  }
  const harness = actor.source?.harness?.toLowerCase();
  if (harness) out.add(`provider:${harness}`);
  return out;
}

function topicMatchesPattern(slug: string, pattern: string): boolean {
  const normSlug = slug.trim().toLowerCase().replace(/^\/+/, "");
  const normPat = pattern.trim().toLowerCase();
  if (normPat.endsWith("/*")) {
    const stem = normPat.slice(0, -2);
    return normSlug === stem || normSlug.startsWith(`${stem}/`) || normSlug.includes(`/${stem}`);
  }
  if (normPat.endsWith("*")) {
    const stem = normPat.slice(0, -1);
    return normSlug.startsWith(stem) || normSlug.includes(stem);
  }
  return normSlug === normPat || normSlug.includes(normPat);
}

export function evaluatePolicyRules(
  rules: readonly ScopingPolicyRecord[],
  ctx: {
    actor: TokenRecord;
    sphere: string;
    slug?: string | null;
    text?: string | null;
    operation: PolicyOperation;
  },
): { verdict: PolicyEffect | "abstain"; matchedRuleId?: string } {
  const actorSubjects = actorSubjectCandidates(ctx.actor);
  const sphereLower = ctx.sphere.trim().toLowerCase();
  const textLower = (ctx.text ?? "").toLowerCase();
  const slugLower = (ctx.slug ?? "").toLowerCase();

  let best: { priority: number; verdict: PolicyEffect; id: string } | null = null;

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const { ir } = rule;
    if (!ir.operations.includes(ctx.operation)) continue;
    if (!ir.subjects.includes("all") && !ir.subjects.some(s => actorSubjects.has(s))) continue;
    const hasSpecificSphere = !ir.spheres.includes("all");
    const hasTopicPattern = ir.topicPatterns.length > 0;
    const matchedSphere = !hasSpecificSphere || ir.spheres.includes(sphereLower);
    const matchedTopic = hasTopicPattern && ir.topicPatterns.some(pat =>
      (slugLower && topicMatchesPattern(slugLower, pat))
      || (textLower && topicMatchesPattern(textLower, pat.replace(/\/\*$/, ""))));
    // Fail-closed union when both a sphere and topic keywords were named ("personal or health notes").
    if (hasSpecificSphere && hasTopicPattern) {
      if (!ir.spheres.includes(sphereLower) && !matchedTopic) continue;
    } else {
      if (!matchedSphere) continue;
      if (hasTopicPattern && !matchedTopic) continue;
    }

    if (ir.excludeTerms.some(term => textLower.includes(term) || slugLower.includes(term))) {
      continue;
    }

    const priority = ir.effect === "deny" ? 3 : ir.effect === "require_approval" ? 2 : 1;
    if (!best || priority > best.priority) {
      best = { priority, verdict: ir.effect, id: rule.id };
    }
  }

  return best ? { verdict: best.verdict, matchedRuleId: best.id } : { verdict: "abstain" };
}

function mapSphereRow(row: any): WorkspaceSphereRecord {
  return {
    orgId: Number(row.org_id),
    slug: String(row.slug),
    label: String(row.label),
    sensitivity: row.sensitivity,
    parentSlug: row.parent_slug ? String(row.parent_slug) : null,
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function mapPolicyRow(row: any): ScopingPolicyRecord {
  const ir = normalizePolicyIr(row.ir);
  return {
    id: String(row.id),
    orgId: Number(row.org_id),
    name: String(row.name),
    sourceNl: row.source_nl ? String(row.source_nl) : null,
    backTranslation: String(row.back_translation),
    ir,
    toggles: policyIrToToggles(ir),
    enabled: row.enabled === true,
    confirmedBy: String(row.confirmed_by),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function listWorkspaceSpheres(orgId: number, db: postgres.Sql = sql): Promise<WorkspaceSphereRecord[]> {
  const defaults: WorkspaceSphereRecord[] = [
    { orgId, slug: "personal", label: "Personal", sensitivity: "restricted", parentSlug: null, createdBy: null, createdAt: new Date(0).toISOString() },
    { orgId, slug: "work", label: "Work", sensitivity: "standard", parentSlug: null, createdBy: null, createdAt: new Date(0).toISOString() },
    { orgId, slug: "projects", label: "Projects", sensitivity: "shared", parentSlug: null, createdBy: null, createdAt: new Date(0).toISOString() },
  ];
  try {
    const rows = await db`SELECT * FROM workspace_spheres WHERE org_id = ${orgId} ORDER BY slug ASC LIMIT 100`;
    const custom = rows.map(mapSphereRow);
    const seen = new Set(custom.map(s => s.slug));
    return [...custom, ...defaults.filter(d => !seen.has(d.slug))];
  } catch {
    return defaults;
  }
}

export async function upsertWorkspaceSphere(
  orgId: number,
  input: { slug: unknown; label: unknown; sensitivity?: unknown; parentSlug?: unknown },
  createdBy: string,
  db: postgres.Sql = sql,
): Promise<WorkspaceSphereRecord> {
  const slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
  if (!SPHERE_SLUG_RE.test(slug)) {
    throw new PolicyCompilerError("Sphere slug must be 1–48 lowercase letters, numbers, colons, underscores, or hyphens.");
  }
  const label = cleanConnectionLabel(input.label) ?? slug;
  const sensitivity: SphereSensitivity = input.sensitivity === "restricted" || input.sensitivity === "shared" ? input.sensitivity : "standard";
  const parentSlug = typeof input.parentSlug === "string" && SPHERE_SLUG_RE.test(input.parentSlug.trim().toLowerCase())
    ? input.parentSlug.trim().toLowerCase()
    : null;
  const [row] = await db`
    INSERT INTO workspace_spheres (org_id, slug, label, sensitivity, parent_slug, created_by)
    VALUES (${orgId}, ${slug}, ${label}, ${sensitivity}, ${parentSlug}, ${createdBy})
    ON CONFLICT (org_id, slug) DO UPDATE SET
      label = EXCLUDED.label,
      sensitivity = EXCLUDED.sensitivity,
      parent_slug = EXCLUDED.parent_slug
    RETURNING *`;
  return mapSphereRow(row);
}

export async function listScopingPolicies(orgId: number, db: postgres.Sql = sql): Promise<ScopingPolicyRecord[]> {
  try {
    const rows = await db`SELECT * FROM scoping_policies WHERE org_id = ${orgId} ORDER BY created_at DESC LIMIT 100`;
    return rows.map(mapPolicyRow);
  } catch {
    return [];
  }
}

export async function saveConfirmedScopingPolicy(
  orgId: number,
  input: {
    name?: unknown;
    sourceNl?: unknown;
    ir?: unknown;
    toggles?: unknown;
    backTranslation?: unknown;
    confirmed?: unknown;
    enabled?: unknown;
  },
  confirmedBy: string,
  db: postgres.Sql = sql,
): Promise<ScopingPolicyRecord> {
  if (input.confirmed !== true) {
    throw new PolicyCompilerError("Explicit confirmation of the plain-English back-translation is required before activating a scoping policy.");
  }
  const ir = input.toggles ? compilePolicyFromToggles(input.toggles) : normalizePolicyIr(input.ir);
  const expectedBack = backTranslatePolicy(ir);
  if (typeof input.backTranslation !== "string" || input.backTranslation.trim() !== expectedBack) {
    throw new PolicyCompilerError("backTranslation does not match the compiled policy rule. Re-compile and confirm before saving.");
  }
  const name = cleanConnectionLabel(input.name) ?? expectedBack.slice(0, 60);
  const sourceNl = typeof input.sourceNl === "string" && input.sourceNl.trim() ? redactSecrets(input.sourceNl.trim()).slice(0, 600) : null;
  const enabled = input.enabled !== false;
  const id = `spol_${randomBytes(12).toString("base64url")}`;
  const [row] = await db`
    INSERT INTO scoping_policies (id, org_id, name, source_nl, back_translation, ir, enabled, confirmed_by)
    VALUES (${id}, ${orgId}, ${name}, ${sourceNl}, ${expectedBack}, ${db.json(ir as unknown as postgres.JSONValue)}, ${enabled}, ${confirmedBy})
    RETURNING *`;
  return mapPolicyRow(row);
}

export async function setScopingPolicyEnabled(
  orgId: number,
  policyId: string,
  enabled: boolean,
  db: postgres.Sql = sql,
): Promise<ScopingPolicyRecord | null> {
  const rows = await db`
    UPDATE scoping_policies SET enabled = ${enabled}, updated_at = now()
    WHERE org_id = ${orgId} AND id = ${policyId}
    RETURNING *`;
  return rows[0] ? mapPolicyRow(rows[0]) : null;
}

export async function deleteScopingPolicy(orgId: number, policyId: string, db: postgres.Sql = sql): Promise<boolean> {
  const rows = await db`DELETE FROM scoping_policies WHERE org_id = ${orgId} AND id = ${policyId} RETURNING id`;
  return rows.length > 0;
}
