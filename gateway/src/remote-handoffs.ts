import { randomBytes } from "node:crypto";
import type postgres from "postgres";
import { CloudHostError, validateHostRepoUrl } from "./cloud-hosts";
import { isHuman, type TokenRecord } from "./policies";
import { redactSecrets } from "./redact";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const INVALID_SINGLE_LINE = /[\p{Cc}\p{Cs}]/u;
const HANDOFF_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

export const MAX_GIT_PATCH_BYTES = 262144;
export const MAX_CONTEXT_SUMMARY_BYTES = 16384;
export const MAX_RESUME_PROMPT_BYTES = 8192;
export const HANDOFF_MAX_BODY_BYTES = 524288;
export const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
export const HANDOFF_CLAIM_LEASE_MS = 5 * 60 * 1000;
export const PAIRED_HOST_ONLINE_WINDOW_MS = 5 * 60 * 1000;

export type HandoffHarness = "claude-code" | "codex" | "gemini-cli";
export type HandoffStatus = "pending" | "claimed" | "running" | "completed" | "failed" | "expired";

const VALID_HARNESSES = new Set<HandoffHarness>(["claude-code", "codex", "gemini-cli"]);
const VALID_STATUSES = new Set<HandoffStatus>(["pending", "claimed", "running", "completed", "failed", "expired"]);

const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: HEADERS });

export class RemoteHandoffError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface RemoteHandoffContext {
  db: postgres.Sql;
  actor: TokenRecord;
}

function actorEmail(actor: TokenRecord): string | null {
  if (isHuman(actor)) return actor.email ?? null;
  if (actor.kind === "token") return actor.email ?? actor.issuedByEmail ?? null;
  return null;
}

function validateSingleLine(value: unknown, name: string, maxBytes: number): string {
  if (typeof value !== "string" || INVALID_SINGLE_LINE.test(value)) {
    throw new RemoteHandoffError(`Invalid ${name}`, 400);
  }
  const trimmed = value.trim();
  const len = Buffer.byteLength(trimmed, "utf8");
  if (len < 1 || len > maxBytes) {
    throw new RemoteHandoffError(`${name} must be between 1 and ${maxBytes} bytes`, 400);
  }
  return trimmed;
}

function validateOptionalSingleLine(value: unknown, name: string, maxBytes: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  return validateSingleLine(value, name, maxBytes);
}

function validateHandoffId(id: string): string {
  if (!HANDOFF_ID_PATTERN.test(id)) {
    throw new RemoteHandoffError("Invalid handoff id", 400);
  }
  return id;
}

export function validateHandoffHarness(value: unknown): HandoffHarness {
  if (typeof value !== "string" || !VALID_HARNESSES.has(value as HandoffHarness)) {
    throw new RemoteHandoffError("Invalid harness (expected claude-code, codex, or gemini-cli)", 400);
  }
  return value as HandoffHarness;
}

export function validateGitHeadSha(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new RemoteHandoffError("Invalid gitHeadSha", 400);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!GIT_SHA_PATTERN.test(trimmed)) {
    throw new RemoteHandoffError("gitHeadSha must be a 40-character hexadecimal SHA", 400);
  }
  return trimmed.toLowerCase();
}

function validateRejectSecretsPatch(value: unknown, maxBytes: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.includes("\0")) {
    throw new RemoteHandoffError("Invalid gitPatch", 400);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new RemoteHandoffError(`gitPatch exceeds maximum size of ${maxBytes} bytes`, 413);
  }
  if (redactSecrets(value) !== value) {
    throw new RemoteHandoffError("gitPatch contains secret-like values; remove or commit redacted code before handoff", 422);
  }
  return value;
}

function validateRedactedMultiline(value: unknown, name: string, maxBytes: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new RemoteHandoffError(`Invalid ${name}`, 400);
  }
  if (value.includes("\0")) {
    throw new RemoteHandoffError(`Invalid ${name}`, 400);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new RemoteHandoffError(`${name} exceeds maximum size of ${maxBytes} bytes`, 413);
  }
  const redacted = redactSecrets(value);
  if (Buffer.byteLength(redacted, "utf8") > maxBytes) {
    throw new RemoteHandoffError(`${name} exceeds maximum size of ${maxBytes} bytes`, 413);
  }
  return redacted;
}

function validateRepoUrl(value: unknown): string | null {
  try {
    return validateHostRepoUrl(value);
  } catch (err) {
    if (err instanceof CloudHostError) {
      throw new RemoteHandoffError(err.message, err.status);
    }
    throw err;
  }
}

export function displayHandoff(row: postgres.Row) {
  const rawStatus = String(row.status) as HandoffStatus;
  const expiresAtMs = row.expires_at ? new Date(String(row.expires_at)).getTime() : NaN;
  const status: HandoffStatus =
    rawStatus === "pending" && Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()
      ? "expired"
      : rawStatus;
  return {
    id: String(row.id),
    sourceHostId: String(row.source_host_id),
    targetHostId: String(row.target_host_id),
    sourceSessionId: row.source_session_id == null ? null : String(row.source_session_id),
    harness: String(row.harness) as HandoffHarness,
    repoName: row.repo_name == null ? null : String(row.repo_name),
    repoUrl: row.repo_url == null ? null : String(row.repo_url),
    gitBranch: row.git_branch == null ? null : String(row.git_branch),
    gitHeadSha: row.git_head_sha == null ? null : String(row.git_head_sha),
    gitPatch: row.git_patch == null ? "" : String(row.git_patch),
    contextSummary: row.context_summary == null ? "" : String(row.context_summary),
    resumePrompt: row.resume_prompt == null ? "" : String(row.resume_prompt),
    status,
    targetSessionId: row.target_session_id == null ? null : String(row.target_session_id),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    claimedAt: row.claimed_at ?? null,
    expiresAt: row.expires_at,
  };
}

export interface HandoffTarget {
  id: string;
  label: string;
  provider: string;
  status: string;
  online: boolean;
}

export async function listRemoteHandoffTargets(
  ctx: RemoteHandoffContext,
): Promise<Response> {
  const { db, actor } = ctx;
  const email = actorEmail(actor);
  if (!email) return reply({ error: "forbidden" }, 403);

  const cloudRows = await db`SELECT id, label, provider, status
    FROM cloud_hosts
    WHERE org_id = ${actor.orgId}
      AND owner_email = ${email}
      AND terminated_at IS NULL
    ORDER BY created_at DESC, id`;

  const pairedRows = await db`SELECT host_id, max(label) AS label, max(last_seen_at) AS last_seen_at, max(created_at) AS last_paired_at
    FROM remote_paired_devices
    WHERE org_id = ${actor.orgId}
      AND user_email = ${email}
      AND revoked_at IS NULL
    GROUP BY host_id
    ORDER BY last_paired_at DESC, host_id`;

  const nowMs = Date.now();
  const seen = new Set<string>();
  const targets: HandoffTarget[] = [];

  for (const row of cloudRows) {
    const id = String(row.id);
    const status = String(row.status);
    seen.add(id);
    targets.push({
      id,
      label: String(row.label),
      provider: String(row.provider),
      status,
      online: status === "running",
    });
  }

  for (const row of pairedRows) {
    const id = String(row.host_id);
    if (seen.has(id)) continue;
    seen.add(id);
    const lastSeenMs = row.last_seen_at ? new Date(String(row.last_seen_at)).getTime() : NaN;
    const online = Number.isFinite(lastSeenMs) && lastSeenMs >= nowMs - PAIRED_HOST_ONLINE_WINDOW_MS;
    const rawLabel = row.label == null ? "" : String(row.label).trim();
    targets.push({
      id,
      label: rawLabel || id,
      provider: "paired",
      status: online ? "running" : "offline",
      online,
    });
  }

  return reply({ ok: true, targets });
}

export async function listRemoteHandoffs(
  ctx: RemoteHandoffContext,
  params: URLSearchParams,
): Promise<Response> {
  const { db, actor } = ctx;
  const email = actorEmail(actor);
  if (!email) return reply({ error: "forbidden" }, 403);

  const rawTarget = params.get("targetHostId");
  const targetHostId = rawTarget !== null && rawTarget !== ""
    ? validateSingleLine(rawTarget, "targetHostId", 128)
    : null;
  const rawStatus = params.get("status");
  let statusFilter: HandoffStatus | null = null;
  if (rawStatus !== null && rawStatus !== "") {
    if (!VALID_STATUSES.has(rawStatus as HandoffStatus)) {
      throw new RemoteHandoffError("Invalid status filter", 400);
    }
    statusFilter = rawStatus as HandoffStatus;
  }

  let rows: postgres.Row[];
  if (targetHostId && statusFilter === "pending") {
    rows = await db`SELECT id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
          git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
          error_message, created_at, updated_at, claimed_at, expires_at
        FROM remote_handoffs
        WHERE org_id = ${actor.orgId}
          AND owner_email = ${email}
          AND target_host_id = ${targetHostId}
          AND (
            status = 'pending'
            OR (status = 'claimed' AND claimed_at < clock_timestamp() - interval '5 minutes')
          )
          AND expires_at > clock_timestamp()
        ORDER BY created_at ASC, id ASC
        LIMIT 50`;
  } else if (targetHostId && statusFilter === "expired") {
    rows = await db`SELECT id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
          git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
          error_message, created_at, updated_at, claimed_at, expires_at
        FROM remote_handoffs
        WHERE org_id = ${actor.orgId}
          AND owner_email = ${email}
          AND target_host_id = ${targetHostId}
          AND (status = 'expired' OR (status = 'pending' AND expires_at <= clock_timestamp()))
        ORDER BY created_at DESC, id DESC
        LIMIT 50`;
  } else if (targetHostId && statusFilter) {
    rows = await db`SELECT id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
          git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
          error_message, created_at, updated_at, claimed_at, expires_at
        FROM remote_handoffs
        WHERE org_id = ${actor.orgId}
          AND owner_email = ${email}
          AND target_host_id = ${targetHostId}
          AND status = ${statusFilter}
        ORDER BY created_at DESC, id DESC
        LIMIT 50`;
  } else if (targetHostId) {
    rows = await db`SELECT id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
          git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
          error_message, created_at, updated_at, claimed_at, expires_at
        FROM remote_handoffs
        WHERE org_id = ${actor.orgId}
          AND owner_email = ${email}
          AND target_host_id = ${targetHostId}
        ORDER BY created_at DESC, id DESC
        LIMIT 50`;
  } else if (statusFilter === "pending") {
    rows = await db`SELECT id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
          git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
          error_message, created_at, updated_at, claimed_at, expires_at
        FROM remote_handoffs
        WHERE org_id = ${actor.orgId}
          AND owner_email = ${email}
          AND status = 'pending'
          AND expires_at > clock_timestamp()
        ORDER BY created_at ASC, id ASC
        LIMIT 50`;
  } else if (statusFilter === "expired") {
    rows = await db`SELECT id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
          git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
          error_message, created_at, updated_at, claimed_at, expires_at
        FROM remote_handoffs
        WHERE org_id = ${actor.orgId}
          AND owner_email = ${email}
          AND (status = 'expired' OR (status = 'pending' AND expires_at <= clock_timestamp()))
        ORDER BY created_at DESC, id DESC
        LIMIT 50`;
  } else if (statusFilter) {
    rows = await db`SELECT id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
          git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
          error_message, created_at, updated_at, claimed_at, expires_at
        FROM remote_handoffs
        WHERE org_id = ${actor.orgId}
          AND owner_email = ${email}
          AND status = ${statusFilter}
        ORDER BY created_at DESC, id DESC
        LIMIT 50`;
  } else {
    rows = await db`SELECT id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
          git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
          error_message, created_at, updated_at, claimed_at, expires_at
        FROM remote_handoffs
        WHERE org_id = ${actor.orgId}
          AND owner_email = ${email}
        ORDER BY created_at DESC, id DESC
        LIMIT 50`;
  }

  return reply({ ok: true, handoffs: rows.map(displayHandoff) });
}

export async function createRemoteHandoff(
  ctx: RemoteHandoffContext,
  body: Record<string, unknown>,
): Promise<Response> {
  const { db, actor } = ctx;
  if (!isHuman(actor) || !actor.email) return reply({ error: "forbidden" }, 403);
  const email = actor.email;

  const sourceHostId = validateSingleLine(body.sourceHostId, "sourceHostId", 128);
  const targetHostId = validateSingleLine(body.targetHostId, "targetHostId", 128);
  const sourceSessionId = validateOptionalSingleLine(body.sourceSessionId, "sourceSessionId", 128);
  const harness = validateHandoffHarness(body.harness);
  const repoName = validateOptionalSingleLine(body.repoName, "repoName", 256);
  const repoUrl = validateRepoUrl(body.repoUrl);
  const gitBranch = validateOptionalSingleLine(body.gitBranch, "gitBranch", 256);
  const gitHeadSha = validateGitHeadSha(body.gitHeadSha);
  const gitPatch = validateRejectSecretsPatch(body.gitPatch, MAX_GIT_PATCH_BYTES);
  const contextSummary = validateRedactedMultiline(body.contextSummary, "contextSummary", MAX_CONTEXT_SUMMARY_BYTES);
  const resumePrompt = validateRedactedMultiline(body.resumePrompt, "resumePrompt", MAX_RESUME_PROMPT_BYTES);

  const id = `ho_${randomBytes(12).toString("hex")}`;
  const expiresAt = new Date(Date.now() + HANDOFF_TTL_MS).toISOString();

  const [row] = await db`INSERT INTO remote_handoffs (
      id, org_id, owner_email, source_host_id, target_host_id, source_session_id,
      harness, repo_name, repo_url, git_branch, git_head_sha,
      git_patch, context_summary, resume_prompt, status, expires_at
    ) VALUES (
      ${id}, ${actor.orgId}, ${email}, ${sourceHostId}, ${targetHostId}, ${sourceSessionId},
      ${harness}, ${repoName}, ${repoUrl}, ${gitBranch}, ${gitHeadSha},
      ${gitPatch}, ${contextSummary}, ${resumePrompt}, 'pending', ${expiresAt}
    ) RETURNING id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
      git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
      error_message, created_at, updated_at, claimed_at, expires_at`;

  return reply({ ok: true, handoff: displayHandoff(row) }, 201);
}

export async function claimRemoteHandoff(
  ctx: RemoteHandoffContext,
  id: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const { db, actor } = ctx;
  const email = actorEmail(actor);
  if (!email) return reply({ error: "forbidden" }, 403);

  const handoffId = validateHandoffId(id);
  const targetHostId = validateSingleLine(body.targetHostId, "targetHostId", 128);

  const [row] = await db`UPDATE remote_handoffs
    SET status = 'claimed',
        claimed_at = clock_timestamp(),
        updated_at = clock_timestamp()
    WHERE id = ${handoffId}
      AND org_id = ${actor.orgId}
      AND owner_email = ${email}
      AND target_host_id = ${targetHostId}
      AND expires_at > clock_timestamp()
      AND (
        status = 'pending'
        OR (status = 'claimed' AND claimed_at < clock_timestamp() - interval '5 minutes')
      )
    RETURNING id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
      git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
      error_message, created_at, updated_at, claimed_at, expires_at`;

  if (!row) {
    return reply({ error: "Handoff is already claimed, expired, or unavailable" }, 409);
  }
  return reply({ ok: true, handoff: displayHandoff(row) });
}

export async function completeRemoteHandoff(
  ctx: RemoteHandoffContext,
  id: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const { db, actor } = ctx;
  const email = actorEmail(actor);
  if (!email) return reply({ error: "forbidden" }, 403);

  const handoffId = validateHandoffId(id);
  const targetSessionId = validateSingleLine(body.targetSessionId, "targetSessionId", 128);

  const [row] = await db`UPDATE remote_handoffs
    SET status = 'running',
        target_session_id = ${targetSessionId},
        error_message = NULL,
        updated_at = clock_timestamp()
    WHERE id = ${handoffId}
      AND org_id = ${actor.orgId}
      AND owner_email = ${email}
      AND status = 'claimed'
    RETURNING id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
      git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
      error_message, created_at, updated_at, claimed_at, expires_at`;

  if (!row) {
    return reply({ error: "Handoff not found or not in claimed state" }, 409);
  }
  return reply({ ok: true, handoff: displayHandoff(row) });
}

export async function failRemoteHandoff(
  ctx: RemoteHandoffContext,
  id: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const { db, actor } = ctx;
  const email = actorEmail(actor);
  if (!email) return reply({ error: "forbidden" }, 403);

  const handoffId = validateHandoffId(id);
  const rawError = typeof body.errorMessage === "string" ? body.errorMessage : "";
  const sanitized = redactSecrets(rawError.replace(/[\p{Cc}\p{Cs}]/gu, " ").trim());
  const errorMessage = (sanitized || "handoff_failed").slice(0, 1024);

  const [row] = await db`UPDATE remote_handoffs
    SET status = 'failed',
        error_message = ${errorMessage},
        updated_at = clock_timestamp()
    WHERE id = ${handoffId}
      AND org_id = ${actor.orgId}
      AND owner_email = ${email}
      AND status IN ('pending', 'claimed', 'running')
    RETURNING id, source_host_id, target_host_id, source_session_id, harness, repo_name, repo_url,
      git_branch, git_head_sha, git_patch, context_summary, resume_prompt, status, target_session_id,
      error_message, created_at, updated_at, claimed_at, expires_at`;

  if (!row) {
    return reply({ error: "Handoff not found or already closed" }, 409);
  }
  return reply({ ok: true, handoff: displayHandoff(row) });
}
