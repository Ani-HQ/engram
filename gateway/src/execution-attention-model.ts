import { createHash } from "node:crypto";
import { redactSecrets } from "./redact";
import { isHuman, normalizeToken, type TokenRecord } from "./policies";

export class ExecutionAttentionError extends Error {
  constructor(message: string, public status = 400, public code = "invalid_request") { super(message); }
}
export const MODES = Object.freeze({
  "claude-code": "permission-hook",
  openclaw: "gateway-approval",
  codex: "codex-permission-hook",
  cursor: "cursor-before-shell",
  "gemini-cli": "gemini-before-tool",
  devin: "devin-pre-tool",
  antigravity: "antigravity-hook",
});
export const LIVE_RUNTIME_MS = 120_000;
export const LEGACY_PENDING_TTL_MS = 24 * 60 * 60_000;
export const TERMINAL_REQUESTS = new Set(["completed", "denied", "expired", "cancelled", "answered_elsewhere"]);
export const iso = (value: unknown): string | null => value ? new Date(value as string).toISOString() : null;
export const hashSecret = (value: string) => createHash("sha256").update(value).digest("hex");
export function canonicalOperation(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalOperation).join(",")}]`;
  if (value && typeof value === "object") return "{" + Object.keys(value as object).sort().map(key => JSON.stringify(key) + ":" + canonicalOperation((value as any)[key])).join(",") + "}";
  return JSON.stringify(value);
}
export const operationDigest = (operation: unknown) => hashSecret(canonicalOperation(operation));
export function object(raw: unknown): Record<string, any> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ExecutionAttentionError("Expected an object");
  return raw as Record<string, any>;
}
export function only(raw: Record<string, unknown>, fields: string[]) {
  for (const key of Object.keys(raw)) if (!fields.includes(key)) throw new ExecutionAttentionError(`Unknown field: ${key}`);
}
export function text(value: unknown, name: string, max: number, required = false): string | null {
  if (value === undefined || value === null || value === "") { if (required) throw new ExecutionAttentionError(`${name} is required`); return null; }
  if (typeof value !== "string" || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new ExecutionAttentionError(`${name} is not valid text`);
  const result = value.trim();
  if (required && !result) throw new ExecutionAttentionError(`${name} is required`);
  return redactSecrets(result);
}
export function opaque(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value) || redactSecrets(value) !== value) throw new ExecutionAttentionError(`${name} must be a non-secret opaque identifier`);
  return value;
}
export function digest(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new ExecutionAttentionError("operationDigest must be a SHA-256 digest");
  return value;
}
export function requirePerson(token: TokenRecord): TokenRecord {
  const actor = normalizeToken(token);
  if (!isHuman(actor) || actor.kind !== "session" || !actor.email) throw new ExecutionAttentionError("A signed-in workspace member is required", 403, "human_required");
  return actor;
}
export function parseRuntimeInput(raw: unknown) {
  const input = object(raw); only(input, ["product", "host", "profile", "mode"]);
  if (typeof input.product !== "string" || typeof input.mode !== "string" || !Object.hasOwn(MODES, input.product) || MODES[input.product as keyof typeof MODES] !== input.mode) throw new ExecutionAttentionError("This agent and permission mode do not support remote approvals", 400, "unsupported_runtime");
  return { product: input.product as keyof typeof MODES, mode: input.mode as string, host: text(input.host, "host", 120, true)!, profile: text(input.profile, "profile", 120, true)! };
}
export function parseNativeOptions(raw: unknown) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 8) throw new ExecutionAttentionError("nativeOptions must be a list of at most 8 options");
  return raw.map(entry => {
    const obj = object(entry);
    only(obj, ["id", "label", "description", "decision", "tone", "interactive"]);
    const optId = opaque(obj.id, "nativeOption.id");
    if (optId.length > 64) throw new ExecutionAttentionError("nativeOption.id is too long");
    const label = text(obj.label, "nativeOption.label", 160, true)!;
    const description = text(obj.description, "nativeOption.description", 240);
    if (obj.decision !== "approve" && obj.decision !== "deny") throw new ExecutionAttentionError("nativeOption.decision must be approve or deny");
    const tone = obj.tone == null ? null : obj.tone;
    if (tone !== null && !["primary", "secondary", "danger"].includes(tone)) throw new ExecutionAttentionError("nativeOption.tone is invalid");
    if (obj.interactive !== undefined && typeof obj.interactive !== "boolean") throw new ExecutionAttentionError("nativeOption.interactive must be a boolean");
    return {
      id: optId,
      label,
      ...(description ? { description } : {}),
      decision: obj.decision as "approve" | "deny",
      ...(tone ? { tone: tone as "primary" | "secondary" | "danger" } : {}),
      interactive: Boolean(obj.interactive),
    };
  });
}
export function hasInteractiveNativeOptions(row: any): boolean {
  return Array.isArray(row?.native_options) && row.native_options.some((o: any) => o && o.interactive === true);
}
export function parseNativeRequest(raw: unknown, now = Date.now()) {
  const input = object(raw);
  only(input, ["nativeRequestId", "sessionId", "kind", "title", "summary", "reason", "project", "taskId", "runId", "operation", "operationDigest", "expiresAt", "nativeOptions", "suppressPush"]);
  if (input.suppressPush !== undefined && typeof input.suppressPush !== "boolean") {
    throw new ExecutionAttentionError("suppressPush must be a boolean");
  }
  const suppressPush = input.suppressPush === true;
  const operation = object(input.operation);
  only(operation, ["tool", "command", "arguments", "cwd", "resources"]);
  if (typeof operation.tool !== "string" || !operation.tool.trim() || operation.tool.length > 160) throw new ExecutionAttentionError("operation.tool is required");
  // Bound nested payloads before parsing/sanitizing. The raw digest still binds
  // the exact native action; a redacted scope can never be remotely approved.
  const validateScope = (value: unknown, depth = 0) => {
    if (depth > 12) throw new ExecutionAttentionError("Operation scope is too deeply nested");
    if (typeof value === "string" && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new ExecutionAttentionError("Operation scope contains control characters");
    if (Array.isArray(value)) { if (value.length > 500) throw new ExecutionAttentionError("Operation scope contains too many values"); value.forEach(entry => validateScope(entry, depth + 1)); }
    else if (value && typeof value === "object") { if (Object.keys(value).length > 100) throw new ExecutionAttentionError("Operation scope contains too many fields"); Object.values(value).forEach(entry => validateScope(entry, depth + 1)); }
  };
  validateScope(operation);
  const rawOperation = JSON.stringify(operation);
  if (rawOperation.length > 20_000) throw new ExecutionAttentionError("Operation scope is too large");
  for (const field of ["command", "cwd"]) if (operation[field] !== undefined && typeof operation[field] !== "string") throw new ExecutionAttentionError(`operation.${field} must be text`);
  if (operation.resources !== undefined && (!Array.isArray(operation.resources) || operation.resources.length > 30 || operation.resources.some((entry: unknown) => typeof entry !== "string"))) throw new ExecutionAttentionError("operation.resources must be a list of paths");
  if (operation.arguments !== undefined) object(operation.arguments);
  const actualDigest = operationDigest(operation);
  if (digest(input.operationDigest) !== actualDigest) throw new ExecutionAttentionError("The operation digest does not match its scope", 409, "scope_mismatch");
  const sanitized = redactSecrets(rawOperation);
  let safeOperation: Record<string, unknown>;
  try { safeOperation = JSON.parse(sanitized); } catch { throw new ExecutionAttentionError("Operation scope cannot be safely displayed"); }
  const kind = input.kind ?? "permission";
  if (!["permission", "question", "blocked", "failed"].includes(kind)) throw new ExecutionAttentionError("Unknown attention kind");
  let expiresAt: string | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    if (typeof input.expiresAt !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(input.expiresAt)) throw new ExecutionAttentionError("expiresAt must include a timezone");
    const expiry = Date.parse(input.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= now || expiry > now + 24 * 60 * 60_000) throw new ExecutionAttentionError("expiresAt must be within the next 24 hours");
    expiresAt = new Date(expiry).toISOString();
  }
  const taskId = input.taskId == null ? null : text(input.taskId, "taskId", 80, true);
  if (taskId && !/^task_[a-f0-9]{32}$/.test(taskId)) throw new ExecutionAttentionError("taskId must be a saved task ID");
  const nativeOptions = parseNativeOptions(input.nativeOptions);
  const parsed = { nativeRequestId: opaque(input.nativeRequestId, "nativeRequestId"), sessionId: opaque(input.sessionId, "sessionId"), kind,
    title: text(input.title, "title", 300, true)!, summary: text(input.summary, "summary", 1000, true)!, reason: text(input.reason, "reason", 3000),
    project: text(input.project, "project", 160), taskId, runId: input.runId == null ? null : opaque(input.runId, "runId"),
    operation: safeOperation, operationDigest: actualDigest, scopeRedacted: rawOperation !== sanitized, expiresAt };
  return { ...parsed, nativeOptions, suppressPush, fingerprint: hashSecret(canonicalOperation(parsed)) };
}
export function runtimeLive(row: any, now = Date.now()) {
  return !row.revoked_at && !!row.secret_hash && row.capable === true && !!row.last_seen_at && now - new Date(row.last_seen_at).getTime() <= LIVE_RUNTIME_MS;
}
export function effectiveRequestStatus(row: any, now = Date.now()) {
  if (["pending", "decision_queued"].includes(row.status)) {
    if (row.expires_at && new Date(row.expires_at).getTime() <= now) return "expired";
    if (!row.expires_at && row.created_at) {
      const createdAtMs = new Date(row.created_at).getTime();
      if (Number.isFinite(createdAtMs) && now - createdAtMs >= LEGACY_PENDING_TTL_MS) return "expired";
    }
  }
  return row.status;
}
export function completeOperationScope(operation: any) {
  return !!operation && typeof operation.tool === "string" && !!operation.tool.trim() &&
    ((typeof operation.command === "string" && !!operation.command.trim()) ||
      (!!operation.arguments && typeof operation.arguments === "object" && !Array.isArray(operation.arguments) && Object.keys(operation.arguments).length > 0));
}
export function reviewUnavailable(row: any, runtime: any, actor: TokenRecord, now = Date.now()): string | null {
  if (effectiveRequestStatus(row, now) !== "pending") return "This request is no longer awaiting a decision.";
  const isInteractiveQuestion = row.kind === "question" && hasInteractiveNativeOptions(row);
  if (row.kind !== "permission" && !isInteractiveQuestion) return "This item must be handled in the native agent.";
  if (row.scope_redacted) return "The complete scope cannot be shown safely. Review it in the native agent.";
  if (!completeOperationScope(row.operation)) return "The complete operation scope was not supplied. Review it in the native agent.";
  if (!isHuman(actor) || actor.kind !== "session" || actor.email !== runtime.reviewer_email) return "Only this runtime’s paired reviewer can decide.";
  if (runtime.reviewer_active === false) return "The paired reviewer’s workspace membership has changed.";
  if (!runtimeLive(runtime, now)) return "The paired runtime is not reporting a live approval channel.";
  return null;
}
export function requestBinding(row: any, raw: any) {
  if (opaque(raw.sessionId, "sessionId") !== row.session_id || digest(raw.operationDigest) !== row.operation_digest) throw new ExecutionAttentionError("The native session or action has changed", 409, "binding_mismatch");
}
export function transitionNative(row: any, update: string) {
  const terminal = TERMINAL_REQUESTS.has(row.status);
  const map: Record<string, string> = { returned: "decision_returned", accepted: "acknowledged", denied: "denied", expired: "expired", cancelled: "cancelled", answered_elsewhere: "answered_elsewhere", started: "started", completed: "completed", response_window_ended: "response_window_ended" };
  const next = map[update];
  if (!next) throw new ExecutionAttentionError("Unknown native acknowledgement");
  if (next === row.status) return row.status;
  if (terminal) throw new ExecutionAttentionError("The native request has already ended", 409, "request_ended");
  if (row.status === "response_window_ended" && !["answered_elsewhere", "cancelled"].includes(next)) {
    throw new ExecutionAttentionError("The Engram response window has already ended", 409, "request_ended");
  }
  if (["decision_returned", "acknowledged"].includes(next) && !row.decision_id) throw new ExecutionAttentionError("No decision has been made for this request", 409);
  if (["started", "completed"].includes(next) && (!row.decision_id || row.decision !== "approve" || !["decision_returned", "acknowledged", "started"].includes(row.status))) throw new ExecutionAttentionError("Execution evidence must follow the matching approval response", 409);
  if (next === "response_window_ended" && ["acknowledged", "started"].includes(row.status)) throw new ExecutionAttentionError("A local response window cannot replace confirmed native evidence", 409);
  if (next === "decision_returned" && !["decision_queued", "decision_returned"].includes(row.status)) throw new ExecutionAttentionError("A response cannot replace later native evidence", 409);
  if (next === "acknowledged" && !["decision_queued", "decision_returned", "acknowledged"].includes(row.status)) throw new ExecutionAttentionError("Acknowledgement cannot replace later execution evidence", 409);
  return next;
}
