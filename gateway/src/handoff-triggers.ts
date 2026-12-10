import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import type postgres from "postgres";
import { sql } from "./db";
import { cleanConnectionLabel, normalizeSpheres, pageMatchesSpheres } from "./connection-scopes";
import { broadcastMcpEvent, mapHandoffEventRow, type HandoffEventRecord } from "./mcp-events";
import { redactSecrets } from "./redact";

export const MAX_HANDOFF_HOPS = 3;
export const DEFAULT_RATE_LIMIT_PER_HOUR = 6;
export const MAX_RATE_LIMIT_PER_HOUR = 30;
const WEBHOOK_TIMEOUT_MS = 5_000;
const ALLOWED_EVENT_KINDS = new Set(["checkpoint", "handoff", "action", "blocker", "completed"]);
const ALLOWED_TARGET_KINDS = new Set(["webhook", "grok_bot", "chatgpt_dots", "mcp_subscription"]);

export type HandoffEventKind = "checkpoint" | "handoff" | "action" | "blocker" | "completed";
export type TriggerTargetKind = "webhook" | "grok_bot" | "chatgpt_dots" | "mcp_subscription";

export interface HandoffTriggerRecord {
  id: string;
  orgId: number;
  name: string;
  targetKind: TriggerTargetKind;
  targetUrl: string | null;
  signingSecretHint: string | null;
  enabled: boolean;
  eventKinds: HandoffEventKind[];
  signalFilter: string | null;
  spheres: string[];
  maxHops: number;
  rateLimitPerHour: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HandoffDeliveryRecord {
  id: string;
  orgId: number;
  triggerId: string;
  eventId: string;
  taskId: string | null;
  status: "delivered" | "failed" | "suppressed";
  suppressedReason: string | null;
  httpStatus: number | null;
  hopCount: number;
  attemptedAt: string;
}

export class HandoffTriggerError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

function isPrivateOrReservedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost"
    || host === "metadata.google.internal"
    || host === "metadata.google"
    || host === "metadata"
    || host.endsWith(".localhost")
    || host.endsWith(".local")
    || host.endsWith(".internal")
  ) {
    return true;
  }
  // IPv4 literal check
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some(o => o < 0 || o > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
  }
  // IPv6 literal check
  if (host.includes(":")) {
    if (
      host === "::1"
      || host === "::"
      || host.startsWith("fe80:")
      || host.startsWith("fc")
      || host.startsWith("fd")
      || host.startsWith("::ffff:")
    ) {
      return true;
    }
  }
  return false;
}

export function validateWebhookUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new HandoffTriggerError("Webhook target URL is required.");
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HandoffTriggerError("Webhook target URL must be a valid https URL.");
  }
  if (url.protocol !== "https:") {
    throw new HandoffTriggerError("Webhook target URL must use https.");
  }
  if (url.username || url.password) {
    throw new HandoffTriggerError("Webhook target URL must not include embedded credentials.");
  }
  if (url.port && url.port !== "443") {
    throw new HandoffTriggerError("Webhook target URL must use the standard HTTPS port (443).");
  }
  if (isPrivateOrReservedHost(url.hostname)) {
    throw new HandoffTriggerError("Webhook target URL must not point to localhost, private networks, or cloud metadata hosts.");
  }
  return url.toString();
}

function cipherKey(): Buffer {
  const seed = process.env.ENGRAM_TENANT_CREDENTIAL_KEY
    || process.env.ENGRAM_OAUTH_PRIVATE_KEY
    || process.env.ENGRAM_DB_URL_TEMPLATE
    || "engram-local-dev-webhook-key";
  return createHash("sha256").update("engram/handoff-trigger-secret/v1:" + seed).digest();
}

export function encryptTriggerSecret(secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptTriggerSecret(encoded: string): string | null {
  try {
    const parts = encoded.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") return null;
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const data = Buffer.from(parts[3], "base64url");
    const decipher = createDecipheriv("aes-256-gcm", cipherKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function signWebhookPayload(secret: string, timestampSec: number, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestampSec}.${body}`).digest("hex")}`;
}

export function clampMaxHops(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return MAX_HANDOFF_HOPS;
  return Math.max(1, Math.min(MAX_HANDOFF_HOPS, Math.trunc(parsed)));
}

export function clampRateLimit(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_RATE_LIMIT_PER_HOUR;
  return Math.max(1, Math.min(MAX_RATE_LIMIT_PER_HOUR, Math.trunc(parsed)));
}

function normalizeEventKinds(input: unknown): HandoffEventKind[] {
  const raw = Array.isArray(input) ? input : typeof input === "string" ? [input] : [];
  const unique = new Set<HandoffEventKind>();
  for (const item of raw) {
    if (typeof item === "string" && ALLOWED_EVENT_KINDS.has(item.trim().toLowerCase())) {
      unique.add(item.trim().toLowerCase() as HandoffEventKind);
    }
  }
  return unique.size ? [...unique] : ["handoff"];
}

function cleanSignalFilter(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new HandoffTriggerError("signalFilter must be a string.");
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (!/^[a-z0-9][a-z0-9:._-]{0,63}$/.test(trimmed)) {
    throw new HandoffTriggerError("signalFilter must be 1–64 lowercase letters, numbers, colons, dots, underscores, or hyphens.");
  }
  return trimmed;
}

export function signalMatchesFilter(signal: string | null, filter: string | null): boolean {
  if (!filter) return true;
  if (!signal) return false;
  const normalized = signal.trim().toLowerCase();
  if (filter.endsWith(":")) return normalized.startsWith(filter);
  return normalized === filter || normalized.startsWith(`${filter}:`);
}

function mapTriggerRow(row: any): HandoffTriggerRecord {
  return {
    id: String(row.id),
    orgId: Number(row.org_id),
    name: String(row.name),
    targetKind: row.target_kind,
    targetUrl: row.target_url ? String(row.target_url) : null,
    signingSecretHint: row.signing_secret_hint ? String(row.signing_secret_hint) : null,
    enabled: row.enabled === true,
    eventKinds: normalizeEventKinds(row.event_kinds),
    signalFilter: row.signal_filter ? String(row.signal_filter) : null,
    spheres: normalizeSpheres(row.spheres),
    maxHops: clampMaxHops(row.max_hops),
    rateLimitPerHour: clampRateLimit(row.rate_limit_per_hour),
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function mapDeliveryRow(row: any): HandoffDeliveryRecord {
  return {
    id: String(row.id),
    orgId: Number(row.org_id),
    triggerId: String(row.trigger_id),
    eventId: String(row.event_id),
    taskId: row.task_id ? String(row.task_id) : null,
    status: row.status,
    suppressedReason: row.suppressed_reason ? String(row.suppressed_reason) : null,
    httpStatus: row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
    hopCount: Number(row.hop_count ?? 0),
    attemptedAt: new Date(row.attempted_at).toISOString(),
  };
}

export async function createHandoffTrigger(
  orgId: number,
  input: Record<string, unknown>,
  createdBy: string,
  db: postgres.Sql = sql,
): Promise<{ trigger: HandoffTriggerRecord; signingSecret?: string }> {
  const name = cleanConnectionLabel(input.name);
  if (!name) throw new HandoffTriggerError("Trigger name is required.");
  const targetKind = typeof input.targetKind === "string" && ALLOWED_TARGET_KINDS.has(input.targetKind)
    ? input.targetKind as TriggerTargetKind
    : null;
  if (!targetKind) throw new HandoffTriggerError("targetKind must be webhook, grok_bot, chatgpt_dots, or mcp_subscription.");

  let targetUrl: string | null = null;
  let signingSecret: string | undefined;
  let signingSecretEnc: string | null = null;
  let signingSecretHint: string | null = null;
  if (targetKind !== "mcp_subscription") {
    targetUrl = validateWebhookUrl(input.targetUrl);
    signingSecret = `ehs_${randomBytes(24).toString("base64url")}`;
    signingSecretEnc = encryptTriggerSecret(signingSecret);
    signingSecretHint = `${signingSecret.slice(0, 8)}…${signingSecret.slice(-4)}`;
  }

  // Per ADR D6: autonomous wake-ups require explicit per-target enablement.
  const enabled = input.enabled === true;
  const eventKinds = normalizeEventKinds(input.eventKinds);
  const signalFilter = cleanSignalFilter(input.signalFilter);
  const spheres = normalizeSpheres(input.spheres);
  const maxHops = clampMaxHops(input.maxHops);
  const rateLimitPerHour = clampRateLimit(input.rateLimitPerHour);
  const id = `htrg_${randomBytes(12).toString("base64url")}`;

  const [row] = await db`
    INSERT INTO handoff_triggers (
      id, org_id, name, target_kind, target_url, signing_secret_enc, signing_secret_hint,
      enabled, event_kinds, signal_filter, spheres, max_hops, rate_limit_per_hour, created_by
    ) VALUES (
      ${id}, ${orgId}, ${name}, ${targetKind}, ${targetUrl}, ${signingSecretEnc}, ${signingSecretHint},
      ${enabled}, ${db.json(eventKinds)}, ${signalFilter}, ${db.json(spheres)}, ${maxHops}, ${rateLimitPerHour}, ${createdBy}
    )
    RETURNING *`;
  return { trigger: mapTriggerRow(row), ...(signingSecret ? { signingSecret } : {}) };
}

export async function updateHandoffTrigger(
  orgId: number,
  triggerId: string,
  input: Record<string, unknown>,
  db: postgres.Sql = sql,
): Promise<HandoffTriggerRecord | null> {
  const existingRows = await db`SELECT * FROM handoff_triggers WHERE org_id = ${orgId} AND id = ${triggerId}`;
  if (!existingRows[0]) return null;
  const existing = mapTriggerRow(existingRows[0]);

  const name = Object.hasOwn(input, "name") ? cleanConnectionLabel(input.name) : existing.name;
  if (!name) throw new HandoffTriggerError("Trigger name cannot be empty.");
  const enabled = Object.hasOwn(input, "enabled") ? Boolean(input.enabled) : existing.enabled;
  const eventKinds = Object.hasOwn(input, "eventKinds") ? normalizeEventKinds(input.eventKinds) : existing.eventKinds;
  const signalFilter = Object.hasOwn(input, "signalFilter") ? cleanSignalFilter(input.signalFilter) : existing.signalFilter;
  const spheres = Object.hasOwn(input, "spheres") ? normalizeSpheres(input.spheres) : existing.spheres;
  const maxHops = Object.hasOwn(input, "maxHops") ? clampMaxHops(input.maxHops) : existing.maxHops;
  const rateLimitPerHour = Object.hasOwn(input, "rateLimitPerHour") ? clampRateLimit(input.rateLimitPerHour) : existing.rateLimitPerHour;
  let targetUrl = existing.targetUrl;
  if (Object.hasOwn(input, "targetUrl") && existing.targetKind !== "mcp_subscription") {
    targetUrl = validateWebhookUrl(input.targetUrl);
  }

  const [row] = await db`
    UPDATE handoff_triggers
    SET name = ${name},
        target_url = ${targetUrl},
        enabled = ${enabled},
        event_kinds = ${db.json(eventKinds)},
        signal_filter = ${signalFilter},
        spheres = ${db.json(spheres)},
        max_hops = ${maxHops},
        rate_limit_per_hour = ${rateLimitPerHour},
        updated_at = now()
    WHERE org_id = ${orgId} AND id = ${triggerId}
    RETURNING *`;
  return row ? mapTriggerRow(row) : null;
}

export async function deleteHandoffTrigger(orgId: number, triggerId: string, db: postgres.Sql = sql): Promise<boolean> {
  const rows = await db`DELETE FROM handoff_triggers WHERE org_id = ${orgId} AND id = ${triggerId} RETURNING id`;
  return rows.length > 0;
}

export async function listHandoffTriggers(orgId: number, db: postgres.Sql = sql): Promise<HandoffTriggerRecord[]> {
  const rows = await db`SELECT * FROM handoff_triggers WHERE org_id = ${orgId} ORDER BY created_at DESC LIMIT 100`;
  return rows.map(mapTriggerRow);
}

export async function listHandoffEvents(orgId: number, limit = 50, db: postgres.Sql = sql): Promise<HandoffEventRecord[]> {
  const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
  const rows = await db`SELECT * FROM handoff_events WHERE org_id = ${orgId} ORDER BY created_at DESC LIMIT ${bounded}`;
  return rows.map(mapHandoffEventRow);
}

export async function listHandoffDeliveries(orgId: number, limit = 50, db: postgres.Sql = sql): Promise<HandoffDeliveryRecord[]> {
  const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
  const rows = await db`SELECT * FROM handoff_deliveries WHERE org_id = ${orgId} ORDER BY attempted_at DESC LIMIT ${bounded}`;
  return rows.map(mapDeliveryRow);
}

export interface PublishHandoffEventInput {
  orgId: number;
  kind: HandoffEventKind;
  taskId?: string | null;
  checkpointId?: string | null;
  lineage?: string | null;
  actor: string;
  signal?: string | null;
  sphere?: string | null;
  hopCount?: number;
  parentEventId?: string | null;
  summary: string;
  payload?: Record<string, unknown>;
}

export interface PublishHandoffResult {
  event: HandoffEventRecord;
  streamDeliveries: number;
  deliveries: HandoffDeliveryRecord[];
}

export async function publishHandoffEvent(
  input: PublishHandoffEventInput,
  options: { db?: postgres.Sql; fetch?: typeof fetch; now?: () => Date } = {},
): Promise<PublishHandoffResult> {
  const db = options.db ?? sql;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());

  let hopCount = Number.isFinite(input.hopCount) ? Math.max(0, Math.min(16, Math.trunc(input.hopCount!))) : 0;
  const parentEventId = typeof input.parentEventId === "string" && input.parentEventId.trim() ? input.parentEventId.trim() : null;
  if (parentEventId) {
    const parentRows = await db`SELECT hop_count FROM handoff_events WHERE org_id = ${input.orgId} AND id = ${parentEventId} LIMIT 1`;
    if (parentRows[0]) {
      hopCount = Math.min(16, Math.max(hopCount, Number(parentRows[0].hop_count ?? 0) + 1));
    }
  }

  const eventId = `hevt_${randomBytes(12).toString("base64url")}`;
  const summary = redactSecrets(String(input.summary ?? "").trim()).slice(0, 300) || input.kind;
  const sphere = (input.sphere?.trim().toLowerCase() || "all").slice(0, 48);
  const signal = input.signal ? cleanSignalFilter(input.signal) : null;
  const safePayload = JSON.parse(redactSecrets(JSON.stringify(input.payload ?? {}))) as Record<string, unknown>;
  const globalSuppressed = hopCount >= MAX_HANDOFF_HOPS ? "hop_ttl_exceeded" : null;

  const [inserted] = await db`
    INSERT INTO handoff_events (
      id, org_id, kind, task_id, checkpoint_id, lineage, actor, signal, sphere,
      hop_count, parent_event_id, summary, payload, suppressed_reason
    ) VALUES (
      ${eventId}, ${input.orgId}, ${input.kind}, ${input.taskId ?? null}, ${input.checkpointId ?? null},
      ${input.lineage ?? null}, ${input.actor}, ${signal}, ${sphere},
      ${hopCount}, ${parentEventId}, ${summary}, ${db.json(safePayload as unknown as postgres.JSONValue)}, ${globalSuppressed}
    )
    RETURNING *`;
  const event = mapHandoffEventRow(inserted);

  // Real-time MCP SSE subscribers always receive the notification (respecting sphere filters).
  const streamDeliveries = broadcastMcpEvent(event);

  // Evaluate enabled autonomous wake-up triggers with mandatory hop-TTL & per-task rate breakers.
  const triggerRows = await db`SELECT * FROM handoff_triggers WHERE org_id = ${input.orgId} AND enabled = true`;
  const deliveries: HandoffDeliveryRecord[] = [];
  const oneHourAgo = new Date(now().getTime() - 60 * 60 * 1000);

  for (const row of triggerRows) {
    const trigger = mapTriggerRow(row);
    if (!trigger.eventKinds.includes(event.kind)) continue;
    if (!signalMatchesFilter(event.signal, trigger.signalFilter)) continue;
    if (!pageMatchesSpheres({ sphere: event.sphere }, trigger.spheres)) continue;
    if (trigger.targetKind === "mcp_subscription" || !trigger.targetUrl) continue;

    const deliveryId = `hdel_${randomBytes(12).toString("base64url")}`;
    const effectiveMaxHops = Math.min(trigger.maxHops, MAX_HANDOFF_HOPS);

    // Loop-breaker 1: Strict hop-TTL (max 3 hops across autonomous chains).
    if (event.hopCount >= effectiveMaxHops) {
      const [rec] = await db`
        INSERT INTO handoff_deliveries (id, org_id, trigger_id, event_id, task_id, status, suppressed_reason, hop_count)
        VALUES (${deliveryId}, ${input.orgId}, ${trigger.id}, ${event.id}, ${event.taskId}, 'suppressed', 'hop_ttl_exceeded', ${event.hopCount})
        RETURNING *`;
      deliveries.push(mapDeliveryRow(rec));
      continue;
    }

    // Loop-breaker 2: Per-canvas / per-task hourly wake-up cap.
    const rateRows = event.taskId
      ? await db`
          SELECT count(*)::int AS n FROM handoff_deliveries
          WHERE org_id = ${input.orgId} AND trigger_id = ${trigger.id} AND task_id = ${event.taskId}
            AND status = 'delivered' AND attempted_at >= ${oneHourAgo}`
      : await db`
          SELECT count(*)::int AS n FROM handoff_deliveries
          WHERE org_id = ${input.orgId} AND trigger_id = ${trigger.id} AND task_id IS NULL
            AND status = 'delivered' AND attempted_at >= ${oneHourAgo}`;
    if (Number(rateRows[0]?.n ?? 0) >= trigger.rateLimitPerHour) {
      const [rec] = await db`
        INSERT INTO handoff_deliveries (id, org_id, trigger_id, event_id, task_id, status, suppressed_reason, hop_count)
        VALUES (${deliveryId}, ${input.orgId}, ${trigger.id}, ${event.id}, ${event.taskId}, 'suppressed', 'rate_limit_exceeded', ${event.hopCount})
        RETURNING *`;
      deliveries.push(mapDeliveryRow(rec));
      continue;
    }

    const body = JSON.stringify({
      eventId: event.id,
      kind: event.kind,
      orgId: event.orgId,
      taskId: event.taskId,
      checkpointId: event.checkpointId,
      lineage: event.lineage,
      actor: event.actor,
      signal: event.signal,
      sphere: event.sphere,
      hopCount: event.hopCount,
      nextHopCount: event.hopCount + 1,
      maxHops: effectiveMaxHops,
      summary: event.summary,
      payload: event.payload,
      createdAt: event.createdAt,
    });
    const ts = Math.floor(now().getTime() / 1000);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Engram-Event-Id": event.id,
      "X-Engram-Event-Kind": event.kind,
      "X-Engram-Hop-Count": String(event.hopCount),
      "X-Engram-Timestamp": String(ts),
    };
    const secret = row.signing_secret_enc ? decryptTriggerSecret(String(row.signing_secret_enc)) : null;
    if (secret) headers["X-Engram-Signature-256"] = signWebhookPayload(secret, ts, body);

    let status: "delivered" | "failed" = "failed";
    let httpStatus: number | null = null;
    try {
      const validatedUrl = validateWebhookUrl(trigger.targetUrl);
      const res = await fetchImpl(validatedUrl, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      httpStatus = res.status;
      status = res.ok ? "delivered" : "failed";
    } catch {
      status = "failed";
    }

    const [rec] = await db`
      INSERT INTO handoff_deliveries (id, org_id, trigger_id, event_id, task_id, status, http_status, hop_count)
      VALUES (${deliveryId}, ${input.orgId}, ${trigger.id}, ${event.id}, ${event.taskId}, ${status}, ${httpStatus}, ${event.hopCount})
      RETURNING *`;
    deliveries.push(mapDeliveryRow(rec));
  }

  return { event, streamDeliveries, deliveries };
}
