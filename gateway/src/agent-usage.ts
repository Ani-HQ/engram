import type postgres from "postgres";
import { sql } from "./db";
import { listConnections } from "./connections";
import { publishWorkspaceEvent } from "./live-stream";
import { normalizeToken, type TokenRecord } from "./policies";
import { redactSecrets } from "./redact";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const MAX_UPLOAD_BYTES = 32_768;
const MAX_AGENTS = 20;
const MAX_WINDOWS = 4;
const ALLOWED_SOURCES = new Set(["codex-session-log", "claude-statusline", "antigravity-cli", "none"]);

export interface QuotaWindowSnapshot {
  id: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  windowMinutes: number | null;
  resetsAt: string | null;
  expired: boolean;
}

export interface AgentUsageItem {
  harness: string;
  label: string;
  host: string | null;
  quotaSupported: boolean;
  source: "codex-session-log" | "claude-statusline" | "antigravity-cli" | "none";
  planType: string | null;
  windows: QuotaWindowSnapshot[];
  todayTokens: number | null;
  sessionCostUsd: number | null;
  observedAt: string | null;
}

export class AgentUsageError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code = "invalid_agent_usage",
  ) {
    super(message);
  }
}

function cleanText(raw: unknown, field: string, maxLen: number, required = false): string | null {
  if (raw === undefined || raw === null) {
    if (required) throw new AgentUsageError(`${field} is required`);
    return null;
  }
  if (typeof raw !== "string") throw new AgentUsageError(`${field} must be a string`);
  const trimmed = redactSecrets(raw.trim());
  if (!trimmed) {
    if (required) throw new AgentUsageError(`${field} is required`);
    return null;
  }
  if (trimmed.length > maxLen) throw new AgentUsageError(`${field} is too long`);
  return trimmed;
}

function normalizeHarness(raw: unknown): string {
  const s = cleanText(raw, "harness", 80, true)!.toLowerCase();
  if (/^[a-z0-9][a-z0-9._-]{0,39}$/.test(s)) return s;
  const slug = s
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "")
    .slice(0, 40);
  if (/^[a-z0-9][a-z0-9._-]{0,39}$/.test(slug)) return slug;
  throw new AgentUsageError("harness must be a valid identifier");
}

function parseIso(raw: unknown, field: string): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 48) throw new AgentUsageError(`${field} must be ISO-8601`);
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new AgentUsageError(`${field} must be a valid timestamp`);
  return new Date(ms).toISOString();
}

function roundOne(n: number): number {
  return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
}

function parseWindow(raw: unknown, nowMs: number): QuotaWindowSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentUsageError("window must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const id = cleanText(obj.id, "window.id", 32, true)!.toLowerCase();
  if (!/^[a-z0-9_-]{1,32}$/.test(id)) {
    throw new AgentUsageError("window.id must be a short slug");
  }
  const label = cleanText(obj.label, "window.label", 60, true)!;
  if (typeof obj.usedPercent !== "number" || !Number.isFinite(obj.usedPercent) || obj.usedPercent < 0 || obj.usedPercent > 100) {
    throw new AgentUsageError("window.usedPercent must be between 0 and 100");
  }
  const usedPercent = roundOne(obj.usedPercent);
  let remainingPercent = roundOne(100 - usedPercent);
  if (obj.remainingPercent !== undefined && obj.remainingPercent !== null) {
    if (typeof obj.remainingPercent !== "number" || !Number.isFinite(obj.remainingPercent) || obj.remainingPercent < 0 || obj.remainingPercent > 100) {
      throw new AgentUsageError("window.remainingPercent must be between 0 and 100");
    }
    remainingPercent = roundOne(obj.remainingPercent);
  }
  let windowMinutes: number | null = null;
  if (obj.windowMinutes !== undefined && obj.windowMinutes !== null) {
    if (typeof obj.windowMinutes !== "number" || !Number.isInteger(obj.windowMinutes) || obj.windowMinutes < 1 || obj.windowMinutes > 525_600) {
      throw new AgentUsageError("window.windowMinutes must be a positive integer");
    }
    windowMinutes = obj.windowMinutes;
  }
  const resetsAt = parseIso(obj.resetsAt, "window.resetsAt");
  const expired = Boolean(resetsAt && Date.parse(resetsAt) <= nowMs);
  return { id, label, usedPercent, remainingPercent, windowMinutes, resetsAt, expired };
}

export function parseAgentUsageUpload(raw: unknown, now = new Date()): { host: string; agents: Omit<AgentUsageItem, "host">[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentUsageError("Expected JSON object");
  }
  const body = raw as Record<string, unknown>;
  const host = cleanText(body.host, "host", 160, true)!;
  if (!Array.isArray(body.agents) || body.agents.length > MAX_AGENTS) {
    throw new AgentUsageError(`agents must be an array of at most ${MAX_AGENTS} entries`);
  }
  const nowMs = now.getTime();
  const seen = new Set<string>();
  const agents: Omit<AgentUsageItem, "host">[] = [];
  for (const item of body.agents) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new AgentUsageError("Each agent entry must be an object");
    }
    const row = item as Record<string, unknown>;
    const harness = normalizeHarness(row.harness);
    if (seen.has(harness)) continue;
    seen.add(harness);
    const label = cleanText(row.label, "label", 80, true)!;
    if (typeof row.quotaSupported !== "boolean") {
      throw new AgentUsageError("quotaSupported must be a boolean");
    }
    const sourceRaw = typeof row.source === "string" ? row.source.trim() : "none";
    if (!ALLOWED_SOURCES.has(sourceRaw)) {
      throw new AgentUsageError("Invalid quota source");
    }
    const planType = cleanText(row.planType, "planType", 40);
    const rawWindows = row.windows === undefined || row.windows === null ? [] : row.windows;
    if (!Array.isArray(rawWindows) || rawWindows.length > MAX_WINDOWS) {
      throw new AgentUsageError(`windows must contain at most ${MAX_WINDOWS} entries`);
    }
    const windows = rawWindows.map(entry => parseWindow(entry, nowMs));
    let todayTokens: number | null = null;
    if (row.todayTokens !== undefined && row.todayTokens !== null) {
      if (typeof row.todayTokens !== "number" || !Number.isSafeInteger(row.todayTokens) || row.todayTokens < 0 || row.todayTokens > 1e12) {
        throw new AgentUsageError("todayTokens must be a valid integer");
      }
      todayTokens = row.todayTokens;
    }
    let sessionCostUsd: number | null = null;
    if (row.sessionCostUsd !== undefined && row.sessionCostUsd !== null) {
      if (typeof row.sessionCostUsd !== "number" || !Number.isFinite(row.sessionCostUsd) || row.sessionCostUsd < 0 || row.sessionCostUsd > 100_000) {
        throw new AgentUsageError("sessionCostUsd must be a valid number");
      }
      sessionCostUsd = Math.round(row.sessionCostUsd * 100) / 100;
    }
    const observedAt = parseIso(row.observedAt, "observedAt") ?? now.toISOString();
    agents.push({
      harness,
      label,
      quotaSupported: row.quotaSupported,
      source: sourceRaw as AgentUsageItem["source"],
      planType,
      windows,
      todayTokens,
      sessionCostUsd,
      observedAt,
    });
  }
  return { host, agents };
}

function normalizeWindowsForRead(raw: unknown, nowMs: number): QuotaWindowSnapshot[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {}
  }
  return list
    .map(item => {
      try {
        return parseWindow(item, nowMs);
      } catch {
        return null;
      }
    })
    .filter((item): item is QuotaWindowSnapshot => item !== null);
}

export function sortAgentUsageItems(items: AgentUsageItem[]): AgentUsageItem[] {
  const lowestRemaining = (item: AgentUsageItem): number | null => {
    const active = item.windows.filter(w => !w.expired);
    if (!active.length) return null;
    return Math.min(...active.map(w => w.remainingPercent));
  };
  return [...items].sort((a, b) => {
    const remA = lowestRemaining(a);
    const remB = lowestRemaining(b);
    if (remA !== null && remB !== null) return remA - remB || a.label.localeCompare(b.label);
    if (remA !== null) return -1;
    if (remB !== null) return 1;
    if (a.quotaSupported !== b.quotaSupported) return a.quotaSupported ? -1 : 1;
    const tokDiff = (b.todayTokens ?? -1) - (a.todayTokens ?? -1);
    if (tokDiff !== 0) return tokDiff;
    return a.label.localeCompare(b.label);
  });
}

function requireUsageReader(token: TokenRecord): TokenRecord {
  const actor = normalizeToken(token);
  if (actor.kind === "session" && !["owner", "member"].includes(actor.role)) {
    throw new AgentUsageError("Only workspace members can view agent usage", 403, "forbidden");
  }
  return actor;
}

function requireUsageWriter(token: TokenRecord): TokenRecord {
  const actor = normalizeToken(token);
  if (actor.kind === "session") {
    if (!["owner", "member"].includes(actor.role)) {
      throw new AgentUsageError("Only workspace members can update agent usage", 403, "forbidden");
    }
    return actor;
  }
  if (!actor.canWrite) {
    throw new AgentUsageError("Write permission is required to report agent usage", 403, "forbidden");
  }
  return actor;
}

export async function upsertAgentUsageSnapshots(
  token: TokenRecord,
  raw: unknown,
  db: postgres.Sql = sql,
  now = new Date(),
): Promise<{ updated: number; host: string }> {
  const actor = requireUsageWriter(token);
  const parsed = parseAgentUsageUpload(raw, now);
  const cutoff = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  await db.begin(async tx => {
    await tx`DELETE FROM agent_quota_snapshots WHERE org_id = ${actor.orgId} AND updated_at < ${cutoff}::timestamptz`;
    for (const agent of parsed.agents) {
      await tx`INSERT INTO agent_quota_snapshots (
        org_id, host, harness, label, quota_supported, source, plan_type,
        windows, today_tokens, session_cost_usd, observed_at, updated_at
      ) VALUES (
        ${actor.orgId}, ${parsed.host}, ${agent.harness}, ${agent.label}, ${agent.quotaSupported}, ${agent.source}, ${agent.planType},
        ${tx.json(agent.windows as unknown as postgres.JSONValue)}, ${agent.todayTokens}, ${agent.sessionCostUsd},
        ${agent.observedAt}::timestamptz, clock_timestamp()
      )
      ON CONFLICT (org_id, host, harness) DO UPDATE SET
        label = EXCLUDED.label,
        quota_supported = EXCLUDED.quota_supported,
        source = EXCLUDED.source,
        plan_type = COALESCE(EXCLUDED.plan_type, agent_quota_snapshots.plan_type),
        windows = CASE WHEN jsonb_array_length(EXCLUDED.windows) > 0 THEN EXCLUDED.windows ELSE agent_quota_snapshots.windows END,
        today_tokens = COALESCE(EXCLUDED.today_tokens, agent_quota_snapshots.today_tokens),
        session_cost_usd = COALESCE(EXCLUDED.session_cost_usd, agent_quota_snapshots.session_cost_usd),
        observed_at = GREATEST(agent_quota_snapshots.observed_at, EXCLUDED.observed_at),
        updated_at = clock_timestamp()`;
    }
  });
  publishWorkspaceEvent(actor.orgId, "usage", { host: parsed.host });
  return { updated: parsed.agents.length, host: parsed.host };
}

export async function getAgentUsageOverview(
  token: TokenRecord,
  options: {
    db?: postgres.Sql;
    now?: Date;
    listConnectionsFn?: typeof listConnections;
  } = {},
): Promise<{ agents: AgentUsageItem[]; serverNow: string }> {
  const actor = requireUsageReader(token);
  const db = options.db ?? sql;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();

  const [snapshotRows, hourlyRows, connectionInventory] = await Promise.all([
    db`SELECT org_id, host, harness, label, quota_supported, source, plan_type, windows, today_tokens, session_cost_usd, observed_at, updated_at
      FROM agent_quota_snapshots WHERE org_id = ${actor.orgId} ORDER BY updated_at DESC`,
    db`SELECT harness, sum(input + output + cache_read + cache_write)::bigint AS tokens
      FROM token_usage_hourly WHERE org_id = ${actor.orgId} AND hour >= ${todayUtc}::timestamptz GROUP BY harness`,
    (options.listConnectionsFn ?? listConnections)(actor, db, now).catch(() => ({ connections: [] })),
  ]);

  const cloudTodayByHarness = new Map<string, number>();
  for (const row of hourlyRows) {
    const h = String(row.harness ?? "").toLowerCase();
    const n = Number(row.tokens ?? 0);
    if (h && Number.isFinite(n) && n > 0) {
      cloudTodayByHarness.set(h, Math.trunc(n));
    }
  }

  const byHarness = new Map<string, AgentUsageItem>();
  for (const row of snapshotRows) {
    const harness = String(row.harness).toLowerCase();
    const candidateWindows = normalizeWindowsForRead(row.windows, nowMs);
    const localToday = row.today_tokens == null ? null : Number(row.today_tokens);
    const cloudToday = cloudTodayByHarness.get(harness) ?? null;
    const todayTokens =
      localToday !== null || cloudToday !== null
        ? Math.max(localToday ?? 0, cloudToday ?? 0)
        : null;
    const candidate: AgentUsageItem = {
      harness,
      label: String(row.label),
      host: row.host ? String(row.host) : null,
      quotaSupported: Boolean(row.quota_supported),
      source: (ALLOWED_SOURCES.has(String(row.source)) ? String(row.source) : "none") as AgentUsageItem["source"],
      planType: row.plan_type ? String(row.plan_type) : null,
      windows: candidateWindows,
      todayTokens,
      sessionCostUsd: row.session_cost_usd == null ? null : Number(row.session_cost_usd),
      observedAt: row.observed_at ? new Date(String(row.observed_at)).toISOString() : null,
    };
    const existing = byHarness.get(harness);
    if (!existing) {
      byHarness.set(harness, candidate);
    } else {
      // Keep the freshest snapshot that has active quota windows or higher token burn
      const existingActive = existing.windows.some(w => !w.expired);
      const candidateActive = candidate.windows.some(w => !w.expired);
      if (!existingActive && candidateActive) {
        byHarness.set(harness, candidate);
      } else if (existing.todayTokens !== null || candidate.todayTokens !== null) {
        existing.todayTokens = Math.max(existing.todayTokens ?? 0, candidate.todayTokens ?? 0);
      }
    }
  }

  const connections = Array.isArray(connectionInventory?.connections) ? connectionInventory.connections : [];
  for (const conn of connections) {
    if (conn.status !== "authorized" || conn.archivedAt) continue;
    const rawHarness = String(conn.harness || "").trim().toLowerCase();
    const harness = rawHarness === "claude" ? "claude-code" : rawHarness;
    if (!harness || harness === "engram-menubar") continue;
    const cloudToday = cloudTodayByHarness.get(harness) ?? cloudTodayByHarness.get(rawHarness) ?? null;
    const existing = byHarness.get(harness);
    if (existing) {
      if (cloudToday !== null) {
        existing.todayTokens = Math.max(existing.todayTokens ?? 0, cloudToday);
      }
      continue;
    }
    const label = String(conn.sourceLabel || conn.displayName || harness).trim() || harness;
    byHarness.set(harness, {
      harness,
      label,
      host: null,
      quotaSupported: false,
      source: "none",
      planType: null,
      windows: [],
      todayTokens: cloudToday,
      sessionCostUsd: null,
      observedAt: conn.lastContactAt ?? conn.createdAt ?? null,
    });
  }

  return {
    agents: sortAgentUsageItems([...byHarness.values()]),
    serverNow: now.toISOString(),
  };
}

async function readJsonBody(req: Request): Promise<unknown> {
  if (Number(req.headers.get("content-length")) > MAX_UPLOAD_BYTES) {
    throw new AgentUsageError("Request is too large", 413);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = req.body?.getReader();
  if (reader) {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > MAX_UPLOAD_BYTES) {
        await reader.cancel();
        throw new AgentUsageError("Request is too large", 413);
      }
      chunks.push(chunk.value);
    }
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AgentUsageError("Expected JSON object");
  }
}

export async function handleAgentUsageApi(
  req: Request,
  token: TokenRecord,
  db: postgres.Sql = sql,
): Promise<Response> {
  try {
    if (req.method === "GET") {
      return Response.json(await getAgentUsageOverview(token, { db }), { headers: HEADERS });
    }
    if (req.method === "POST") {
      if (token.kind === "session" && req.headers.get("x-engram-console") !== "1") {
        throw new AgentUsageError("forbidden", 403, "forbidden");
      }
      const body = await readJsonBody(req);
      return Response.json(await upsertAgentUsageSnapshots(token, body, db), { headers: HEADERS });
    }
    return Response.json({ error: "method not allowed" }, { status: 405, headers: { ...HEADERS, Allow: "GET, POST" } });
  } catch (error) {
    if (error instanceof AgentUsageError) {
      return Response.json({ error: error.message, code: error.code }, { status: error.status, headers: HEADERS });
    }
    console.error("[agent-usage] request failed");
    return Response.json({ error: "Agent usage is temporarily unavailable" }, { status: 503, headers: HEADERS });
  }
}
