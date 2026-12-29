import { randomBytes, randomUUID } from "node:crypto";
import type postgres from "postgres";
import { sql } from "./db";
import { currentOrg } from "./context";
import { dataSql } from "./db";
import { publishWorkspaceEvent } from "./live-stream";
import { getOrg, withOrg } from "./orgs";
import { normalizeToken } from "./policies";
import { getReportedAttention, listReportedAttention } from "./execution-reported";
import type { TokenRecord } from "./policies";
import {
  ExecutionAttentionError, MODES, canonicalOperation, digest, effectiveRequestStatus, hasInteractiveNativeOptions, hashSecret, iso, object, only, opaque,
  parseNativeRequest, parseRuntimeInput, requestBinding, requirePerson, reviewUnavailable, runtimeLive, text, transitionNative,
} from "./execution-attention-model";
import {
  dispatchPushToReviewer,
  listReviewerPushState,
  removeReviewerPushSubscription,
  saveReviewerPushSubscription,
  type PushSendOptions,
} from "./web-push";
import {
  dispatchApnsToReviewer,
  isApnsConfigured,
  listReviewerApnsDevices,
  removeReviewerApnsDevice,
  saveReviewerApnsDevice,
  type ApnsSendOptions,
} from "./apns-push";

const PRODUCT_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  openclaw: "OpenClaw",
  codex: "Codex",
  cursor: "Cursor",
  "gemini-cli": "Gemini CLI",
  devin: "Devin",
  antigravity: "Antigravity",
};

export { ExecutionAttentionError } from "./execution-attention-model";
const HEADERS = { "Cache-Control": "no-store" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: HEADERS });
const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const runtimeId = (value: string) => { if (!/^ert_[a-f0-9]{32}$/.test(value)) throw new ExecutionAttentionError("Invalid runtime ID"); return value; };
const requestId = (value: string) => { if (!/^ear_[a-f0-9]{32}$/.test(value)) throw new ExecutionAttentionError("Invalid request ID"); return value; };

async function body(req: Request) {
  if (Number(req.headers.get("content-length")) > 64_000) throw new ExecutionAttentionError("Request is too large", 413);
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = req.body?.getReader();
  if (reader) {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > 64_000) { await reader.cancel(); throw new ExecutionAttentionError("Request is too large", 413); }
      chunks.push(chunk.value);
    }
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  try { return object(JSON.parse(raw)); } catch (error) { if (error instanceof ExecutionAttentionError) throw error; throw new ExecutionAttentionError("Expected JSON object"); }
}
function checkWorkspace(actor: TokenRecord) {
  if (currentOrg() && currentOrg()!.id !== actor.orgId) throw new ExecutionAttentionError("Workspace mismatch", 403);
}
async function reviewerMembership(actor: TokenRecord, db: postgres.Sql, lock = false) {
  const rows = lock
    ? await db`SELECT id, email FROM org_members WHERE org_id = ${actor.orgId} AND email = ${actor.email!} AND role IN ('owner','member') FOR KEY SHARE`
    : await db`SELECT id, email FROM org_members WHERE org_id = ${actor.orgId} AND email = ${actor.email!} AND role IN ('owner','member')`;
  if (!rows[0]) throw new ExecutionAttentionError("Your workspace membership has changed", 403, "membership_changed");
  return rows[0];
}
export function publicRuntime(row: any, actor?: TokenRecord, now = Date.now()) {
  return {
    id: row.id, product: row.product, host: row.host, profile: row.profile, mode: row.mode,
    status: row.revoked_at ? "revoked" : runtimeLive(row, now) ? "online" : row.paired_at ? "quiet" : "paired",
    paired: !!row.paired_at, capable: !!row.capable, lastSeenAt: iso(row.last_seen_at), createdAt: iso(row.created_at),
    canReview: !!actor && actor.email === row.reviewer_email && row.reviewer_active !== false && !row.revoked_at, reviewer: row.reviewer_email,
    version: row.version ?? null,
  };
}
export function publicAttentionRequest(row: any, runtime: any, actor: TokenRecord, now = Date.now()) {
  const unavailable = reviewUnavailable(row, runtime, actor, now);
  return {
    id: row.id, kind: row.kind, title: row.title, summary: row.summary, reason: row.reason ?? null,
    project: row.project ?? null, taskId: row.task_id ?? null, runId: row.run_id ?? null, runtimeId: row.runtime_id,
    product: runtime.product, host: runtime.host, profile: runtime.profile, sessionId: row.session_id, nativeRequestId: row.native_request_id,
    operation: row.operation, operationDigest: row.operation_digest, scopeRedacted: !!row.scope_redacted,
    status: effectiveRequestStatus(row, now), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), expiresAt: iso(row.expires_at),
    decidedAt: iso(row.decided_at), decision: row.decision ?? null, decidedBy: row.decided_by_email ?? null,
    decisionOptionId: row.decision_option_id ?? null,
    nativeOptions: Array.isArray(row.native_options) ? row.native_options : [],
    steeringNote: row.steering_note ?? null, rememberRule: !!row.remember_rule,
    canDecide: !unavailable, decisionUnavailableReason: unavailable,
    source: row.kind === "permission" || (row.kind === "question" && hasInteractiveNativeOptions(row)) ? "native" : "reported", lastConfirmedAt: iso(runtime.last_seen_at),
  };
}
async function event(db: postgres.Sql, row: any, type: string, detail: string, actor: string) {
  await db`INSERT INTO execution_request_events (org_id, request_id, type, detail, actor) VALUES (${row.org_id}, ${row.id}, ${type}, ${detail}, ${actor})`;
}
async function runtimeForSecret(req: Request, db: postgres.Sql) {
  // Deliberately does not consult MCP tokens, cookies or human roles. A paired
  // runtime is only allowed to publish/poll its own exact native requests.
  const raw = req.headers.get("authorization")?.match(/^Bearer (epr_[a-zA-Z0-9_-]{43})$/)?.[1];
  if (!raw) throw new ExecutionAttentionError("A paired runtime credential is required", 401, "runtime_auth_required");
  const rows = await db`SELECT r.* FROM execution_runtimes r
    JOIN org_members m ON m.id = r.reviewer_member_id AND m.org_id = r.org_id AND m.email = r.reviewer_email
    WHERE r.secret_hash = ${hashSecret(raw)} AND r.revoked_at IS NULL AND m.role IN ('owner','member')`;
  if (!rows[0]) throw new ExecutionAttentionError("The runtime is unpaired or revoked", 401, "runtime_revoked");
  const expected = req.headers.get("x-engram-workspace");
  if (expected && expected !== String(rows[0].org_id)) throw new ExecutionAttentionError("Workspace mismatch", 409);
  return rows[0];
}
export async function createRuntimePairing(token: TokenRecord, raw: unknown, db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor);
  const input = parseRuntimeInput(raw), pairingCode = `epc_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  return db.begin(async tx => {
    const member = await reviewerMembership(actor, tx as unknown as postgres.Sql, true);
    const active = await tx`SELECT count(*)::int AS n FROM execution_runtimes WHERE org_id = ${actor.orgId} AND revoked_at IS NULL`;
    if (Number(active[0]?.n) >= 100) throw new ExecutionAttentionError("Revoke an unused runtime before pairing another", 409);
    const rows = await tx`INSERT INTO execution_runtimes
      (id, org_id, product, host, profile, mode, reviewer_email, reviewer_member_id, pairing_hash, pairing_expires_at)
      VALUES (${id("ert")}, ${actor.orgId}, ${input.product}, ${input.host}, ${input.profile}, ${input.mode}, ${actor.email!}, ${member.id}, ${hashSecret(pairingCode)}, ${expiresAt}) RETURNING *`;
    return { runtime: publicRuntime(rows[0], actor), pairingCode, expiresAt };
  });
}
export async function listExecutionRuntimes(token: TokenRecord, db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor); await reviewerMembership(actor, db);
  return { runtimes: (await db`SELECT r.*, (m.id IS NOT NULL) AS reviewer_active FROM execution_runtimes r LEFT JOIN org_members m ON m.id = r.reviewer_member_id AND m.org_id = r.org_id AND m.email = r.reviewer_email WHERE r.org_id = ${actor.orgId} ORDER BY r.created_at DESC`).map(row => publicRuntime(row, actor)), serverNow: new Date().toISOString() };
}
export async function listNativeExecutionRequests(token: TokenRecord, params = new URLSearchParams(), db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor); await reviewerMembership(actor, db);
  const status = params.get("status") ?? "pending";
  if (!["pending", "history", "all"].includes(status)) throw new ExecutionAttentionError("status must be pending, history or all");
  const runtimeRows = await db`SELECT r.*, (m.id IS NOT NULL) AS reviewer_active FROM execution_runtimes r LEFT JOIN org_members m ON m.id = r.reviewer_member_id AND m.org_id = r.org_id AND m.email = r.reviewer_email WHERE r.org_id = ${actor.orgId} ORDER BY r.created_at DESC`;
  const runtimes = new Map(runtimeRows.map(row => [row.id, row]));
  // Keep the result bounded. Each request retains its immutable identity when
  // polling refreshes it; native duplicate publishes do not add extra cards.
  const rows = await db`SELECT * FROM execution_requests WHERE org_id = ${actor.orgId}
    AND (${status} = 'all' OR (${status} = 'pending' AND (status IN ('decision_returned','acknowledged') OR (status IN ('pending','decision_queued') AND coalesce(expires_at, created_at + interval '24 hours') > now()))) OR (${status} = 'history' AND (status IN ('started','completed','denied','expired','cancelled','answered_elsewhere','response_window_ended') OR (status IN ('pending','decision_queued') AND coalesce(expires_at, created_at + interval '24 hours') <= now()))))
    ORDER BY CASE WHEN status IN ('decision_returned','acknowledged')
      OR (status IN ('pending','decision_queued') AND coalesce(expires_at, created_at + interval '24 hours') > now()) THEN 0 ELSE 1 END,
      created_at DESC, id DESC LIMIT 201`;
  const requests = rows.slice(0,200).flatMap(row => {
    const runtime = runtimes.get(row.runtime_id); if (!runtime) return [];
    const request = publicAttentionRequest(row, runtime, actor);
    if (status === "pending" && ["expired", "completed", "denied", "cancelled", "answered_elsewhere", "response_window_ended"].includes(request.status)) return [];
    return [request];
  });
  return { requests, moreRequests: rows.length > 200, runtimes: runtimeRows.map(row => publicRuntime(row, actor)), coverage: { paired: runtimeRows.filter(row => !!row.paired_at && !row.revoked_at).length, online: runtimeRows.filter(row => runtimeLive(row)).length }, serverNow: new Date().toISOString() };
}
async function loadExecutionRequests(token: TokenRecord, params: URLSearchParams, db: postgres.Sql) {
  const native = await listNativeExecutionRequests(token, params, db);
  const reported = params.get("status") === "history" ? { requests: [], more: false } : await listReportedAttention(token, db);
  return { ...native, requests: [...native.requests, ...reported.requests], moreReported: reported.more };
}
const inFlightExecutionListRequests = new WeakMap<object, Map<string, Promise<Awaited<ReturnType<typeof loadExecutionRequests>>>>>();
export async function listExecutionRequests(token: TokenRecord, params = new URLSearchParams(), db: postgres.Sql = sql) {
  const actor = requirePerson(token);
  checkWorkspace(actor);
  const status = params.get("status") ?? "pending";
  if (!["pending", "history", "all"].includes(status)) throw new ExecutionAttentionError("status must be pending, history or all");
  let bucket = inFlightExecutionListRequests.get(db as unknown as object);
  if (!bucket) {
    bucket = new Map();
    inFlightExecutionListRequests.set(db as unknown as object, bucket);
  }
  const key = JSON.stringify([
    actor.orgId,
    actor.email,
    actor.role,
    actor.kind,
    actor.canWrite,
    [...actor.scopes].sort(),
    actor.spheres ? [...actor.spheres].sort() : null,
    status,
  ]);
  const existing = bucket.get(key);
  if (existing) return existing;
  const pending = loadExecutionRequests(actor, params, db).finally(() => {
    if (bucket!.get(key) === pending) bucket!.delete(key);
  });
  bucket.set(key, pending);
  return pending;
}
export async function getExecutionRequest(token: TokenRecord, value: string, db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor); await reviewerMembership(actor, db);
  if (value.startsWith("erp_")) return getReportedAttention(actor, value, db);
  requestId(value);
  const rows = await db`SELECT * FROM execution_requests WHERE org_id = ${actor.orgId} AND id = ${value}`;
  if (!rows[0]) throw new ExecutionAttentionError("Request not found", 404);
  const runtime = (await db`SELECT r.*, (m.id IS NOT NULL) AS reviewer_active FROM execution_runtimes r LEFT JOIN org_members m ON m.id = r.reviewer_member_id AND m.org_id = r.org_id AND m.email = r.reviewer_email WHERE r.org_id = ${actor.orgId} AND r.id = ${rows[0].runtime_id}`)[0];
  if (!runtime) throw new ExecutionAttentionError("Runtime not found", 404);
  const events = await db`SELECT * FROM execution_request_events WHERE org_id = ${actor.orgId} AND request_id = ${value} ORDER BY id LIMIT 200`;
  return { request: publicAttentionRequest(rows[0], runtime, actor), runtime: publicRuntime(runtime, actor), events: events.map(entry => ({ id: String(entry.id), type: entry.type, detail: entry.detail, at: iso(entry.created_at), actor: entry.actor })) };
}
export async function decideExecutionRequest(token: TokenRecord, value: string, raw: unknown, db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor); requestId(value);
  const input = object(raw); only(input, ["choice", "operationDigest", "steeringNote", "rememberRule", "optionId"]);
  if (!["approve", "deny"].includes(input.choice)) throw new ExecutionAttentionError("choice must be approve or deny");
  const boundDigest = digest(input.operationDigest);
  const steeringNote = text(input.steeringNote, "steeringNote", 1000);
  const optionId = input.optionId === undefined || input.optionId === null || input.optionId === "" ? null : opaque(input.optionId, "optionId");
  if (optionId && optionId.length > 64) throw new ExecutionAttentionError("optionId is too long");
  if (input.rememberRule !== undefined && typeof input.rememberRule !== "boolean") throw new ExecutionAttentionError("rememberRule must be a boolean");
  const rememberRule = Boolean(input.rememberRule && steeringNote);
  await db.begin(async tx => {
    const member = await reviewerMembership(actor, tx as unknown as postgres.Sql, true);
    const row = (await tx`SELECT * FROM execution_requests WHERE org_id = ${actor.orgId} AND id = ${value} FOR UPDATE`)[0];
    if (!row) throw new ExecutionAttentionError("Request not found", 404);
    const runtime = (await tx`SELECT * FROM execution_runtimes WHERE org_id = ${actor.orgId} AND id = ${row.runtime_id} FOR UPDATE`)[0];
    if (!runtime || runtime.reviewer_email !== actor.email || String(runtime.reviewer_member_id) !== String(member.id)) throw new ExecutionAttentionError("Only the paired native reviewer can decide", 403, "reviewer_required");
    if (boundDigest !== row.operation_digest) throw new ExecutionAttentionError("The action scope changed. Review the current request.", 409, "scope_mismatch");
    let matchedOptionLabel: string | null = null;
    if (optionId) {
      const opts = Array.isArray(row.native_options) ? row.native_options : [];
      if (optionId === "custom") {
        if (row.kind !== "question" || !hasInteractiveNativeOptions(row) || !steeringNote || input.choice !== "approve") {
          throw new ExecutionAttentionError("Invalid custom answer option", 400, "invalid_option");
        }
        matchedOptionLabel = "Custom answer";
      } else {
        const matchedOpt = opts.find((o: any) => o && o.id === optionId && o.interactive === true);
        if (!matchedOpt || matchedOpt.decision !== input.choice) {
          throw new ExecutionAttentionError("Requested option is not available for this request", 400, "invalid_option");
        }
        matchedOptionLabel = typeof matchedOpt.label === "string" ? matchedOpt.label : null;
      }
    }
    if (row.decision) {
      if (row.decision === input.choice && row.decided_by_email === actor.email && (row.steering_note ?? null) === steeringNote && (row.decision_option_id ?? null) === optionId) return;
      throw new ExecutionAttentionError("This request was already decided", 409, "already_decided");
    }
    const unavailable = reviewUnavailable(row, runtime, actor);
    if (unavailable) throw new ExecutionAttentionError(unavailable, 409, "decision_unavailable");
    await tx`UPDATE execution_requests SET decision = ${input.choice}, decision_id = ${id("edc")}, decision_option_id = ${optionId}, steering_note = ${steeringNote}, remember_rule = ${rememberRule}, decided_by_email = ${actor.email!}, decided_at = clock_timestamp(), status = 'decision_queued', updated_at = clock_timestamp() WHERE id = ${value} AND org_id = ${actor.orgId}`;
    const labelSuffix = matchedOptionLabel ? ` (${matchedOptionLabel})` : "";
    const detail = input.choice === "approve"
      ? (steeringNote ? `Approval saved${labelSuffix} with steering note: ${steeringNote}` : `Approval saved${labelSuffix}; waiting for the native agent.`)
      : (steeringNote ? `Denial saved${labelSuffix} with steering instruction: ${steeringNote}` : `Denial saved${labelSuffix}; waiting for the native agent.`);
    await event(tx as unknown as postgres.Sql, row, "decision_queued", detail, actor.email!);
  });
  publishWorkspaceEvent(actor.orgId, "attention", { requestId: value, status: "decision_queued" });
  return getExecutionRequest(actor, value, db);
}
export async function listAttentionPushState(token: TokenRecord, db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor); await reviewerMembership(actor, db);
  const [webPush, apnsDevices] = await Promise.all([
    listReviewerPushState(actor.orgId, actor.email!, db),
    listReviewerApnsDevices(actor.orgId, actor.email!, db),
  ]);
  return {
    ...webPush,
    apnsConfigured: isApnsConfigured(),
    apnsDevices,
  };
}
export async function subscribeAttentionPush(token: TokenRecord, raw: unknown, db: postgres.Sql = sql, options: { allowLoopbackForTest?: boolean } = {}) {
  const actor = requirePerson(token); checkWorkspace(actor);
  const member = await reviewerMembership(actor, db);
  return saveReviewerPushSubscription(actor.orgId, actor.email!, member.id, raw, db, options);
}
export async function unsubscribeAttentionPush(token: TokenRecord, raw: unknown, db: postgres.Sql = sql, options: { allowLoopbackForTest?: boolean } = {}) {
  const actor = requirePerson(token); checkWorkspace(actor); await reviewerMembership(actor, db);
  return removeReviewerPushSubscription(actor.orgId, actor.email!, raw, db, options);
}
export async function registerAttentionApnsDevice(token: TokenRecord, raw: unknown, db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor);
  const member = await reviewerMembership(actor, db);
  return saveReviewerApnsDevice(actor.orgId, actor.email!, member.id, raw, db);
}
export async function unregisterAttentionApnsDevice(token: TokenRecord, raw: unknown, db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor); await reviewerMembership(actor, db);
  return removeReviewerApnsDevice(actor.orgId, actor.email!, raw, db);
}
export async function sendTestAttentionPush(
  token: TokenRecord,
  db: postgres.Sql = sql,
  options: PushSendOptions = {},
  apnsOptions: ApnsSendOptions = {},
) {
  const actor = requirePerson(token); checkWorkspace(actor);
  const member = await reviewerMembership(actor, db);
  const [webDelivery, apnsDelivery] = await Promise.all([
    dispatchPushToReviewer(
      actor.orgId,
      actor.email!,
      member.id,
      {
        kind: "attention_test",
        title: "Edith push alerts active",
        body: "Approve, deny, or voice-steer waiting agents straight from your alerts.",
        tag: `engram-push-test-${actor.orgId}`,
        url: "/app#inbox",
      },
      db,
      options,
    ),
    dispatchApnsToReviewer(
      actor.orgId,
      actor.email!,
      member.id,
      {
        kind: "attention_test",
        workspaceId: actor.orgId,
        tag: `engram-push-test-${actor.orgId}`,
      },
      db,
      apnsOptions,
    ),
  ]);
  const delivery = {
    sent: webDelivery.sent + apnsDelivery.sent,
    removed: webDelivery.removed + apnsDelivery.removed,
    failed: webDelivery.failed + apnsDelivery.failed,
  };
  if (delivery.sent === 0 && delivery.removed === 0 && delivery.failed === 0) {
    throw new ExecutionAttentionError("Enable push alerts on a device before sending a test notification.", 409, "no_push_subscriptions");
  }
  return delivery;
}
export async function revokeExecutionRuntime(token: TokenRecord, value: string, db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor); runtimeId(value);
  await db.begin(async tx => {
    const member = await reviewerMembership(actor, tx as unknown as postgres.Sql, true);
    const rows = await tx`UPDATE execution_runtimes SET revoked_at = coalesce(revoked_at, clock_timestamp()), secret_hash = NULL, pairing_hash = NULL, capable = false
      WHERE id = ${value} AND org_id = ${actor.orgId} AND reviewer_email = ${actor.email!} AND reviewer_member_id = ${member.id} RETURNING id`;
    if (!rows[0]) throw new ExecutionAttentionError("Runtime not found or you are not its paired reviewer", 404);
  });
  publishWorkspaceEvent(actor.orgId, "attention", { runtimeId: value, status: "revoked" });
  return { revoked: true };
}
async function exchangePairing(raw: unknown, db: postgres.Sql) {
  const input = object(raw); only(input, ["pairingCode"]);
  if (typeof input.pairingCode !== "string" || !/^epc_[a-zA-Z0-9_-]{43}$/.test(input.pairingCode)) throw new ExecutionAttentionError("Invalid pairing code");
  return db.begin(async tx => {
    const row = (await tx`SELECT r.* FROM execution_runtimes r JOIN org_members m ON m.id = r.reviewer_member_id AND m.org_id = r.org_id AND m.email = r.reviewer_email
      WHERE r.pairing_hash = ${hashSecret(input.pairingCode)} AND r.pairing_expires_at > now() AND r.revoked_at IS NULL AND r.secret_hash IS NULL AND m.role IN ('owner','member') FOR UPDATE OF r`)[0];
    if (!row) throw new ExecutionAttentionError("Pairing code expired or already used", 409, "pairing_unavailable");
    const secret = `epr_${randomBytes(32).toString("base64url")}`;
    await tx`UPDATE execution_runtimes SET secret_hash = ${hashSecret(secret)}, paired_at = clock_timestamp(), pairing_hash = NULL WHERE id = ${row.id} AND org_id = ${row.org_id}`;
    return { runtimeId: row.id, secret, workspaceId: row.org_id, product: row.product, host: row.host, profile: row.profile, mode: row.mode };
  }).then(paired => {
    publishWorkspaceEvent(Number(paired.workspaceId), "attention", { runtimeId: paired.runtimeId, status: "paired" });
    return paired;
  });
}
async function heartbeat(runtime: any, raw: unknown, db: postgres.Sql) {
  const input = object(raw); only(input, ["protocolVersion", "capable", "version", "mode"]);
  if (input.protocolVersion !== 1 || typeof input.capable !== "boolean" || input.mode !== MODES[runtime.product as keyof typeof MODES]) throw new ExecutionAttentionError("Unsupported native approval capability", 400, "unsupported_capability");
  const version = text(input.version, "version", 120, true)!;
  await db`UPDATE execution_runtimes SET last_seen_at = clock_timestamp(), capable = ${input.capable}, version = ${version} WHERE id = ${runtime.id} AND org_id = ${runtime.org_id} AND revoked_at IS NULL`;
  return { accepted: true, serverNow: new Date().toISOString() };
}
export function formatNotificationBody(raw: string, maxChars = 220): string {
  const lines = String(raw || "")
    .replace(/\r\n/g, "\n")
    .split("\n");
  const blocks: Array<{ isHeading: boolean; text: string }> = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^```/.test(trimmed)) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;

    let isHeading = false;
    let line = trimmed;
    const headingMatch = line.match(/^#{1,6}\s+(.*)$/);
    if (headingMatch) {
      isHeading = true;
      line = headingMatch[1].trim();
    } else if (/^>\s*/.test(line)) {
      line = line.replace(/^>\s*/, "").trim();
    }

    if (!isHeading && /^[-*+]\s+/.test(line)) {
      line = `• ${line.replace(/^[-*+]\s+/, "")}`;
    }

    const cleaned = line
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*|\_\_|`/g, "")
      .replace(/(^|[\s(])\*([^*\n]+)\*([\s.,;:!?)]|$)/g, "$1$2$3")
      .replace(/(^|[\s(])_([^_\n]+)_([\s.,;:!?)]|$)/g, "$1$2$3")
      .replace(/\s+/g, " ")
      .trim();

    if (!cleaned) continue;

    const prev = blocks[blocks.length - 1];
    if (prev && prev.isHeading && !isHeading) {
      const endsPunct = /[:?!.—…]$/.test(prev.text);
      blocks[blocks.length - 1] = {
        isHeading: false,
        text: endsPunct ? `${prev.text} ${cleaned}` : `${prev.text}: ${cleaned}`,
      };
    } else {
      blocks.push({ isHeading, text: cleaned });
    }
  }

  const joined = blocks.slice(0, 3).map(b => b.text).join(" ").replace(/\s+/g, " ").trim();
  if (joined.length <= maxChars || maxChars <= 1) return joined;
  const slice = joined.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= 0 && slice.length - lastSpace <= 32) {
    const cleanSlice = slice.slice(0, lastSpace).trim();
    if (cleanSlice) return `${cleanSlice}…`;
  }
  return `${slice.trim()}…`;
}

async function publishNativeRequest(runtime: any, raw: unknown, db: postgres.Sql, pushOptions: PushSendOptions = {}) {
  const input = parseNativeRequest(raw);
  if (input.taskId) {
    const actor = normalizeToken({ name: runtime.id, orgId: Number(runtime.org_id), role: "agent", canWrite: false });
    const org = await getOrg(actor.orgId, db);
    if (!org) throw new ExecutionAttentionError("Paired workspace not found", 404);
    await withOrg(org, actor, async () => {
      const tenant = dataSql();
      const task = (await tenant`SELECT id FROM continuation_tasks WHERE org_id = ${actor.orgId} AND id = ${input.taskId!} AND deleted_at IS NULL`)[0];
      if (!task) throw new ExecutionAttentionError("The linked job is not in this paired workspace", 400, "job_binding_mismatch");
      if (input.runId) {
        const linked = await tenant`SELECT id FROM continuation_checkpoints WHERE org_id = ${actor.orgId} AND task_id = ${input.taskId!} AND run_id = ${input.runId} LIMIT 1`;
        if (!linked[0]) throw new ExecutionAttentionError("The linked run is not recorded for this job", 400, "run_binding_mismatch");
      }
    });
  }
  if (!runtime.capable) throw new ExecutionAttentionError("Verify the native approval adapter before publishing requests", 409, "capability_unverified");
  const result = await db.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${canonicalOperation([runtime.id, input.sessionId, input.nativeRequestId])}, 0))`;
    const previous = (await tx`SELECT * FROM execution_requests WHERE org_id = ${runtime.org_id} AND runtime_id = ${runtime.id} AND session_id = ${input.sessionId} AND native_request_id = ${input.nativeRequestId}`)[0];
    if (previous) {
      if (previous.fingerprint !== input.fingerprint) throw new ExecutionAttentionError("A native request cannot change its scope or context", 409, "native_request_conflict");
      return { requestId: previous.id, status: effectiveRequestStatus(previous), duplicate: true };
    }
    if (runtime.mode !== "gateway-approval" && (input.kind === "permission" || input.kind === "question")) {
      const superseded = await tx`UPDATE execution_requests SET status = 'answered_elsewhere', updated_at = clock_timestamp()
        WHERE org_id = ${runtime.org_id} AND runtime_id = ${runtime.id} AND session_id = ${input.sessionId} AND status IN ('pending', 'response_window_ended') RETURNING *`;
      for (const oldRow of superseded) {
        await event(tx as unknown as postgres.Sql, oldRow, "answered_elsewhere", "Resolved directly in the terminal or native agent; the session continued to a newer action.", `${runtime.product} on ${runtime.host}`);
      }
    }
    const defaultWindowMs = input.kind === "question" ? 30 * 60_000 : 120_000;
    const effectiveExpiresAt = input.expiresAt ?? (runtime.mode !== "gateway-approval" ? new Date(Date.now() + defaultWindowMs).toISOString() : null);
    const request = (await tx`INSERT INTO execution_requests (id, org_id, runtime_id, native_request_id, session_id, fingerprint, kind, title, summary, reason, project, task_id, run_id, operation, operation_digest, scope_redacted, expires_at, native_options)
      VALUES (${id("ear")}, ${runtime.org_id}, ${runtime.id}, ${input.nativeRequestId}, ${input.sessionId}, ${input.fingerprint}, ${input.kind}, ${input.title}, ${input.summary}, ${input.reason}, ${input.project}, ${input.taskId}, ${input.runId}, ${tx.json(input.operation as unknown as postgres.JSONValue)}, ${input.operationDigest}, ${input.scopeRedacted}, ${effectiveExpiresAt}, ${input.nativeOptions.length ? tx.json(input.nativeOptions as unknown as postgres.JSONValue) : null}) RETURNING *`)[0];
    const receivedDetail = input.kind === "question" ? "Agent question received." : "Native permission request received.";
    await event(tx as unknown as postgres.Sql, request, "request_received", receivedDetail, `${runtime.product} on ${runtime.host}`);
    await tx`UPDATE execution_runtimes SET last_seen_at = clock_timestamp() WHERE id = ${runtime.id} AND org_id = ${runtime.org_id}`;
    return { requestId: request.id, status: request.status, duplicate: false };
  });
  if (!result.duplicate) {
    publishWorkspaceEvent(Number(runtime.org_id), "attention", { requestId: result.requestId, status: result.status });
  }
  if (!result.duplicate && !input.suppressPush && (input.kind === "permission" || input.kind === "question")) {
    const label = PRODUCT_LABELS[runtime.product] || runtime.product;
    const isQuestion = input.kind === "question";
    const formattedPrompt = formatNotificationBody(input.summary || input.title, 200);
    const cleanCmd = !isQuestion && typeof input.operation?.command === "string" && input.operation.command.trim()
      ? input.operation.command.trim().replace(/\s+/g, " ")
      : "";
    const pushBody = input.scopeRedacted
      ? (isQuestion
        ? "Needs your input — review in your native agent window."
        : "Needs approval — review in your native agent window.")
      : cleanCmd
        ? formatNotificationBody(`Approve ${input.title || "command"}: ${cleanCmd}`, 220)
        : isQuestion
          ? (formattedPrompt ? `Needs input — ${formattedPrompt}` : "Needs your input.")
          : (formattedPrompt ? `Needs approval — ${formattedPrompt}` : "Needs approval.");
    const pendingRows = await db`SELECT count(*)::int AS n FROM execution_requests
      WHERE org_id = ${runtime.org_id} AND status = 'pending' AND (expires_at IS NULL OR expires_at > now())`.catch(() => [{ n: 1 }]);
    const pendingCount = Math.max(1, Number(pendingRows[0]?.n ?? 1));
    await Promise.all([
      dispatchPushToReviewer(
        Number(runtime.org_id),
        String(runtime.reviewer_email),
        runtime.reviewer_member_id,
        {
          kind: isQuestion ? "attention_question" : "attention_permission",
          requestId: result.requestId,
          workspaceId: Number(runtime.org_id),
          ...(isQuestion || input.scopeRedacted ? {} : { operationDigest: input.operationDigest }),
          canQuickDecide: !isQuestion && !input.scopeRedacted,
          pendingCount,
          title: `${label}${input.project ? ` · ${input.project}` : ""}`,
          body: pushBody,
          tag: `engram-req-${result.requestId}`,
          url: `/app#inbox?request=${encodeURIComponent(result.requestId)}`,
        },
        db,
        pushOptions,
      ).catch(error => {
        console.warn(
          "[web-push] dispatch error:",
          error instanceof Error ? error.name || "error" : "error",
        );
        return null;
      }),
      dispatchApnsToReviewer(
        Number(runtime.org_id),
        String(runtime.reviewer_email),
        runtime.reviewer_member_id,
        {
          kind: isQuestion ? "attention_question" : "attention_permission",
          requestId: result.requestId,
          workspaceId: Number(runtime.org_id),
          productLabel: label,
          pendingCount,
          tag: `engram-req-${result.requestId}`,
        },
        db,
      ).catch(error => {
        console.warn(
          "[apns-push] dispatch error:",
          error instanceof Error ? error.name || "error" : "error",
        );
        return null;
      }),
    ]);
  }
  return result;
}
async function nativeRequest(runtime: any, native: string, sessionId: string, db: postgres.Sql, lock = false) {
  opaque(native, "nativeRequestId"); opaque(sessionId, "sessionId");
  const rows = lock
    ? await db`SELECT * FROM execution_requests WHERE org_id = ${runtime.org_id} AND runtime_id = ${runtime.id} AND native_request_id = ${native} AND session_id = ${sessionId} FOR UPDATE`
    : await db`SELECT * FROM execution_requests WHERE org_id = ${runtime.org_id} AND runtime_id = ${runtime.id} AND native_request_id = ${native} AND session_id = ${sessionId}`;
  if (!rows[0]) throw new ExecutionAttentionError("Native request not found", 404);
  return rows[0];
}
async function pollNativeDecision(runtime: any, native: string, params: URLSearchParams, db: postgres.Sql) {
  return db.begin(async tx => {
    // Revalidate under the same runtime row lock used by revocation. A poll
    // authorized before revocation cannot read a decision after that revocation
    // wins this lock. No unscoped token or stale auth snapshot can deliver it.
    const fresh = (await tx`SELECT r.* FROM execution_runtimes r
      JOIN org_members m ON m.id = r.reviewer_member_id AND m.org_id = r.org_id AND m.email = r.reviewer_email
      WHERE r.id = ${runtime.id} AND r.org_id = ${runtime.org_id} AND r.secret_hash = ${runtime.secret_hash}
        AND r.revoked_at IS NULL AND m.role IN ('owner','member') FOR UPDATE OF r FOR KEY SHARE OF m`)[0];
    if (!fresh) throw new ExecutionAttentionError("The runtime was revoked before delivery", 401, "runtime_revoked");
    const row = await nativeRequest(fresh, native, opaque(params.get("sessionId"), "sessionId"), tx as unknown as postgres.Sql);
    requestBinding(row, { sessionId: params.get("sessionId"), operationDigest: params.get("operationDigest") });
    if (!fresh.capable) throw new ExecutionAttentionError("Native capability is unavailable", 409);
    await tx`UPDATE execution_runtimes SET last_seen_at = clock_timestamp() WHERE id = ${fresh.id} AND org_id = ${fresh.org_id}`;
    const status = effectiveRequestStatus(row);
    return {
      requestId: row.id,
      status,
      decision: row.decision && ["decision_queued", "decision_returned", "acknowledged"].includes(status)
        ? {
            id: row.decision_id,
            choice: row.decision,
            operationDigest: row.operation_digest,
            sessionId: row.session_id,
            nativeRequestId: row.native_request_id,
            ...(row.steering_note ? { steeringNote: row.steering_note } : {}),
            ...(row.decision_option_id ? { optionId: row.decision_option_id } : {}),
            ...(row.remember_rule ? { rememberRule: true } : {}),
          }
        : null,
    };
  });
}
export async function queueRuntimeSteer(token: TokenRecord, value: string, raw: unknown, db: postgres.Sql = sql) {
  const actor = requirePerson(token); checkWorkspace(actor); runtimeId(value);
  const input = object(raw); only(input, ["note", "sessionId", "project", "rememberRule"]);
  const note = text(input.note, "note", 1000, true)!;
  const sessionId = input.sessionId == null || input.sessionId === "" ? null : opaque(input.sessionId, "sessionId");
  const project = text(input.project, "project", 160);
  if (input.rememberRule !== undefined && typeof input.rememberRule !== "boolean") throw new ExecutionAttentionError("rememberRule must be a boolean");
  const rememberRule = Boolean(input.rememberRule);
  const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
  return db.begin(async tx => {
    const member = await reviewerMembership(actor, tx as unknown as postgres.Sql, true);
    const runtime = (await tx`SELECT * FROM execution_runtimes WHERE org_id = ${actor.orgId} AND id = ${value} FOR UPDATE`)[0];
    if (!runtime) throw new ExecutionAttentionError("Runtime not found", 404);
    if (runtime.reviewer_email !== actor.email || String(runtime.reviewer_member_id) !== String(member.id)) throw new ExecutionAttentionError("Only the paired native reviewer can steer this runtime", 403, "reviewer_required");
    if (!runtimeLive(runtime)) throw new ExecutionAttentionError("The paired runtime is not reporting a live channel", 409, "runtime_offline");
    const pending = await tx`SELECT count(*)::int AS n FROM execution_steers WHERE org_id = ${actor.orgId} AND runtime_id = ${value} AND status = 'queued' AND expires_at > now()`;
    if (Number(pending[0]?.n) >= 20) throw new ExecutionAttentionError("Wait for queued steering notes to deliver before sending more", 409, "steer_queue_full");
    const row = (await tx`INSERT INTO execution_steers (id, org_id, runtime_id, session_id, project, note, remember_rule, created_by_email, expires_at)
      VALUES (${id("est")}, ${actor.orgId}, ${value}, ${sessionId}, ${project}, ${note}, ${rememberRule}, ${actor.email!}, ${expiresAt}) RETURNING *`)[0];
    return {
      steer: {
        id: row.id,
        runtimeId: row.runtime_id,
        sessionId: row.session_id ?? null,
        project: row.project ?? null,
        note: row.note,
        rememberRule: !!row.remember_rule,
        status: row.status,
        createdAt: iso(row.created_at),
        expiresAt: iso(row.expires_at),
      },
    };
  });
}
async function claimRuntimeSteers(runtime: any, db: postgres.Sql) {
  return db.begin(async tx => {
    const fresh = (await tx`SELECT r.* FROM execution_runtimes r
      JOIN org_members m ON m.id = r.reviewer_member_id AND m.org_id = r.org_id AND m.email = r.reviewer_email
      WHERE r.id = ${runtime.id} AND r.org_id = ${runtime.org_id} AND r.secret_hash = ${runtime.secret_hash}
        AND r.revoked_at IS NULL AND m.role IN ('owner','member') FOR UPDATE OF r FOR KEY SHARE OF m`)[0];
    if (!fresh) throw new ExecutionAttentionError("The runtime was revoked before delivery", 401, "runtime_revoked");
    if (!fresh.capable) throw new ExecutionAttentionError("Native capability is unavailable", 409);
    await tx`UPDATE execution_steers SET status = 'expired' WHERE org_id = ${fresh.org_id} AND runtime_id = ${fresh.id} AND status = 'queued' AND expires_at <= now()`;
    const rows = await tx`SELECT * FROM execution_steers WHERE org_id = ${fresh.org_id} AND runtime_id = ${fresh.id} AND status = 'queued' AND expires_at > now() ORDER BY created_at ASC, id ASC LIMIT 10 FOR UPDATE`;
    if (rows.length > 0) {
      const ids = rows.map(r => r.id);
      await tx`UPDATE execution_steers SET status = 'delivered', delivered_at = clock_timestamp() WHERE org_id = ${fresh.org_id} AND id IN ${tx(ids)}`;
    }
    await tx`UPDATE execution_runtimes SET last_seen_at = clock_timestamp() WHERE id = ${fresh.id} AND org_id = ${fresh.org_id}`;
    return {
      steers: rows.map(r => ({
        id: r.id,
        sessionId: r.session_id ?? null,
        project: r.project ?? null,
        note: r.note,
        rememberRule: !!r.remember_rule,
        createdBy: r.created_by_email,
        createdAt: iso(r.created_at),
      })),
    };
  });
}
async function acknowledgeNative(runtime: any, native: string, raw: unknown, db: postgres.Sql) {
  const input = object(raw); only(input, ["sessionId", "operationDigest", "decisionId", "status", "detail"]);
  return db.begin(async tx => {
    const row = await nativeRequest(runtime, native, opaque(input.sessionId, "sessionId"), tx as unknown as postgres.Sql, true);
    requestBinding(row, input);
    if (["returned", "accepted", "started", "completed"].includes(input.status) && (!input.decisionId || input.decisionId !== row.decision_id)) throw new ExecutionAttentionError("The acknowledgement does not match this decision", 409, "decision_mismatch");
    const status = transitionNative(row, input.status);
    const changed = status !== row.status;
    if (changed) {
      const detail = text(input.detail, "detail", 2000) ?? ({
        returned: "Native response returned; acceptance is not confirmed.",
        accepted: "Native agent acknowledged the decision.",
        started: "The native adapter observed the approved action start.",
        completed: "The native adapter observed the approved action finish.",
        answered_elsewhere: "Resolved directly in the terminal or native agent.",
        cancelled: "Cancelled in the terminal or native agent session.",
        response_window_ended: "Engram response window ended; the native request may still be waiting.",
      } as Record<string, string>)[input.status] ?? `Native request ${status.replaceAll("_", " ")}.`;
      await tx`UPDATE execution_requests SET status = ${status}, updated_at = clock_timestamp() WHERE id = ${row.id} AND org_id = ${runtime.org_id}`;
      await event(tx as unknown as postgres.Sql, row, input.status, detail, `${runtime.product} on ${runtime.host}`);
    }
    await tx`UPDATE execution_runtimes SET last_seen_at = clock_timestamp() WHERE id = ${runtime.id} AND org_id = ${runtime.org_id} AND revoked_at IS NULL`;
    return { requestId: row.id, status, changed };
  }).then(({ changed, ...ack }) => {
    if (changed) publishWorkspaceEvent(Number(runtime.org_id), "attention", { requestId: ack.requestId, status: ack.status });
    return ack;
  });
}
export async function requestsForTask(token: TokenRecord, taskId: string, db: postgres.Sql = sql) {
  const result = await listNativeExecutionRequests(token, new URLSearchParams("status=all"), db);
  return result.requests.filter(request => request.taskId === taskId);
}
export async function handleAttentionApi(req: Request, token: TokenRecord, db: postgres.Sql = sql): Promise<Response> {
  try {
    requirePerson(token);
    if (req.method !== "GET" && req.headers.get("x-engram-workspace") !== String(token.orgId)) throw new ExecutionAttentionError("Pin the selected workspace before deciding or pairing a runtime.", 409, "workspace_pin_required");
    const path = new URL(req.url).pathname, params = new URL(req.url).searchParams;
    if (path === "/api/attention/push") {
      if (req.method === "GET") return json(await listAttentionPushState(token, db));
      if (req.method === "POST") return json(await subscribeAttentionPush(token, await body(req), db), 201);
    }
    if (path === "/api/attention/push/unsubscribe" && req.method === "POST") {
      return json(await unsubscribeAttentionPush(token, await body(req), db));
    }
    if (path === "/api/attention/push/test" && req.method === "POST") {
      return json(await sendTestAttentionPush(token, db));
    }
    if (path === "/api/attention/push/apns") {
      if (req.method === "POST") return json(await registerAttentionApnsDevice(token, await body(req), db), 201);
      if (req.method === "DELETE") return json(await unregisterAttentionApnsDevice(token, await body(req), db));
    }
    if (path === "/api/attention/push/apns/unsubscribe" && req.method === "POST") {
      return json(await unregisterAttentionApnsDevice(token, await body(req), db));
    }
    if (path === "/api/attention/runtimes") {
      if (req.method === "GET") return json(await listExecutionRuntimes(token, db));
      if (req.method === "POST") return json(await createRuntimePairing(token, await body(req), db), 201);
    }
    const revoke = path.match(/^\/api\/attention\/runtimes\/(ert_[a-f0-9]{32})\/revoke$/);
    if (revoke && req.method === "POST") return json(await revokeExecutionRuntime(token, revoke[1], db));
    const steer = path.match(/^\/api\/attention\/runtimes\/(ert_[a-f0-9]{32})\/steer$/);
    if (steer && req.method === "POST") return json(await queueRuntimeSteer(token, steer[1], await body(req), db), 201);
    if (path === "/api/attention" && req.method === "GET") return json(await listExecutionRequests(token, params, db));
    const detail = path.match(/^\/api\/attention\/((?:ear_[a-f0-9]{32}|erp_[a-f0-9]{32}_[a-f0-9]{32}_[bqf]_[a-f0-9-]+))(\/decision)?$/);
    if (detail && !detail[2] && req.method === "GET") return json(await getExecutionRequest(token, detail[1], db));
    if (detail?.[2] && req.method === "POST") return json(await decideExecutionRequest(token, detail[1], await body(req), db));
    return json({ error: "not found" }, 404);
  } catch (error) { return executionError(error); }
}
export async function handleExecutionRuntimeApi(req: Request, db: postgres.Sql = sql, pushOptions: PushSendOptions = {}): Promise<Response> {
  try {
    const url = new URL(req.url);
    if (url.pathname === "/api/execution-runtime/pair" && req.method === "POST") return json(await exchangePairing(await body(req), db), 201);
    const runtime = await runtimeForSecret(req, db);
    if (url.pathname === "/api/execution-runtime/heartbeat" && req.method === "POST") return json(await heartbeat(runtime, await body(req), db));
    if (url.pathname === "/api/execution-runtime/steers/claim" && req.method === "POST") return json(await claimRuntimeSteers(runtime, db));
    if (url.pathname === "/api/execution-runtime/requests" && req.method === "POST") return json(await publishNativeRequest(runtime, await body(req), db, pushOptions), 201);
    const path = url.pathname.match(/^\/api\/execution-runtime\/requests\/([^/]+)\/(decision|ack)$/);
    if (path) {
      let native: string; try { native = decodeURIComponent(path[1]); } catch { throw new ExecutionAttentionError("Invalid request ID"); }
      if (path[2] === "decision" && req.method === "GET") return json(await pollNativeDecision(runtime, native, url.searchParams, db));
      if (path[2] === "ack" && req.method === "POST") return json(await acknowledgeNative(runtime, native, await body(req), db));
    }
    return json({ error: "not found" }, 404);
  } catch (error) { return executionError(error); }
}
function executionError(error: unknown) {
  if (error instanceof ExecutionAttentionError) return json({ error: error.message, code: error.code }, error.status);
  console.error("[execution-attention] request failed");
  return json({ error: "Agent requests are temporarily unavailable", code: "attention_unavailable" }, 503);
}
