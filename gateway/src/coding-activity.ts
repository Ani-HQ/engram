import type postgres from "postgres";
import { sql } from "./db";
import { ActionError, actionActorFor } from "./actions";
import { authenticateRequest } from "./auth";
import { BillingError, requireHostedWriteAccess } from "./billing";
import { resolveOrg, withOrg } from "./orgs";
import { normalizeToken, type TokenRecord } from "./policies";

export const CODING_ACTIVITY_BODY_LIMIT = 32768;
export const CODING_ACTIVITY_MAX_DAYS = 128;
export const CODING_ACTIVITY_MAX_COUNT = 1_000_000_000;
export const CODING_ACTIVITY_NEW_SESSIONS_PER_HOUR = 1024;
export const CODING_COUNTERS = ["edits", "commands", "reads", "searches"] as const;
export type CodingCounts = Record<typeof CODING_COUNTERS[number], number>;
export interface CodingDay extends CodingCounts { date: string; }
export interface CodingActivityReport { harness: "claude-code" | "codex"; format: "native-items" | "tool-calls"; session: string; days: CodingDay[]; }
export class CodingActivityError extends Error {
  constructor(public code = "invalid_coding_activity", public status = 400) { super(code); }
}
const invalid = (): never => { throw new CodingActivityError(); };
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
};

/** Exact count-only contract; original tool identifiers and log text are rejected. */
export function parseCodingActivity(raw: unknown, now = new Date()): CodingActivityReport {
  const body = object(raw);
  if (Object.keys(body).some(key => !["harness", "format", "session", "days"].includes(key))) invalid();
  if (body.harness !== "claude-code" && body.harness !== "codex") invalid();
  if (body.format !== "native-items" && body.format !== "tool-calls") invalid();
  if (body.harness === "claude-code" && body.format !== "tool-calls") invalid();
  if (typeof body.session !== "string" || !/^[a-f0-9]{64}$/.test(body.session)) invalid();
  if (!Array.isArray(body.days) || !body.days.length || body.days.length > CODING_ACTIVITY_MAX_DAYS) invalid();
  const seen = new Set<string>();
  const today = now.toISOString().slice(0, 10);
  const days = body.days.map(value => {
    const day = object(value);
    if (Object.keys(day).some(key => key !== "date" && !CODING_COUNTERS.includes(key as any))) invalid();
    if (typeof day.date !== "string" || !/^(?:19|20)\d{2}-\d{2}-\d{2}$/.test(day.date)) invalid();
    const stamp = Date.parse(`${day.date}T00:00:00.000Z`);
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== day.date || day.date > today || seen.has(day.date)) invalid();
    seen.add(day.date);
    const counts = {} as CodingCounts;
    for (const key of CODING_COUNTERS) {
      const count = day[key];
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > CODING_ACTIVITY_MAX_COUNT) invalid();
      counts[key] = count;
    }
    return { date: day.date, ...counts };
  });
  return { harness: body.harness, format: body.format, session: body.session, days };
}

export async function recordCodingActivity(token: TokenRecord, report: CodingActivityReport, options: { db?: postgres.Sql; now?: Date } = {}): Promise<void> {
  const actor = actionActorFor(token, true);
  const db = options.db ?? sql;
  const now = (options.now ?? new Date()).toISOString();
  await db.begin(async tx => {
    // Serialize a credential's first-session check so concurrent uploads cannot
    // overrun the rate cap. Known sessions and their retries do not consume it.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`coding-activity:${actor.orgId}:${actor.name}`}, 0))`;
    const [known] = await tx`SELECT 1 FROM coding_activity_sessions
      WHERE org_id = ${actor.orgId} AND agent = ${actor.name} AND harness = ${report.harness} AND session_hash = ${report.session}`;
    if (!known) {
      const [recent] = await tx`SELECT count(*)::int AS count FROM coding_activity_sessions
        WHERE org_id = ${actor.orgId} AND agent = ${actor.name} AND first_seen_at > ${now}::timestamptz - interval '1 hour'`;
      if (Number(recent?.count) >= CODING_ACTIVITY_NEW_SESSIONS_PER_HOUR) throw new CodingActivityError("rate_limited", 429);
      await tx`INSERT INTO coding_activity_sessions (org_id, agent, harness, session_hash, first_seen_at)
        VALUES (${actor.orgId}, ${actor.name}, ${report.harness}, ${report.session}, ${now}::timestamptz)`;
    }
    // A fixed order prevents overlapping multi-day uploads from deadlocking.
    for (const day of [...report.days].sort((a, b) => a.date.localeCompare(b.date))) {
      await tx`INSERT INTO coding_activity_daily
        (org_id, agent, harness, session_hash, format, day, edits, commands, reads, searches, first_seen_at, updated_at)
        VALUES (${actor.orgId}, ${actor.name}, ${report.harness}, ${report.session}, ${report.format}, ${day.date}::date,
          ${day.edits}, ${day.commands}, ${day.reads}, ${day.searches}, ${now}::timestamptz, ${now}::timestamptz)
        ON CONFLICT (org_id, agent, harness, session_hash, format, day) DO UPDATE SET
          edits = GREATEST(coding_activity_daily.edits, EXCLUDED.edits),
          commands = GREATEST(coding_activity_daily.commands, EXCLUDED.commands),
          reads = GREATEST(coding_activity_daily.reads, EXCLUDED.reads),
          searches = GREATEST(coding_activity_daily.searches, EXCLUDED.searches),
          updated_at = GREATEST(coding_activity_daily.updated_at, EXCLUDED.updated_at)`;
    }
  });
}

async function readBody(req: Request): Promise<unknown> {
  if (Number(req.headers.get("content-length")) > CODING_ACTIVITY_BODY_LIMIT) invalid();
  const reader = req.body?.getReader();
  if (!reader) invalid();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > CODING_ACTIVITY_BODY_LIMIT) { await reader.cancel(); invalid(); }
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { invalid(); }
  } finally { reader.releaseLock(); }
}

export interface CodingActivityHttpDependencies {
  db?: postgres.Sql;
  now?: () => Date;
  authenticate?: (req: Request) => Promise<TokenRecord | null>;
  resolveOrg?: typeof resolveOrg;
  withOrg?: typeof withOrg;
  entitlement?: (actor: TokenRecord, db: postgres.Sql) => Promise<void>;
}
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const reply = (status: number, body: object, extra: Record<string, string> = {}) => Response.json(body, { status, headers: { ...headers, ...extra } });

/** Bearer-only connector ingestion, separate from both audit actions and token receipts. */
export async function handleCodingActivityRequest(req: Request, deps: CodingActivityHttpDependencies = {}): Promise<Response> {
  if (req.method !== "POST" && req.method !== "GET") return reply(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET, POST" });
  const db = deps.db ?? sql;
  try {
    const token = await (deps.authenticate ?? authenticateRequest)(req);
    if (!token) return reply(401, { ok: false, error: "unauthorized" });
    const actor = normalizeToken(token);
    const org = await (deps.resolveOrg ?? resolveOrg)(actor);
    return await (deps.withOrg ?? withOrg)(org, actor, async () => {
      try {
        if (req.method === "GET") {
          // Verify a rotated credential's workspace before a connector sends
          // local counts. A read never expands access or mutates usage state.
          actionActorFor(actor, false);
          return reply(200, { workspaceId: actor.orgId, source: "local-session-logs" });
        }
        actionActorFor(actor, true);
        await (deps.entitlement ?? ((current, database) => requireHostedWriteAccess(current, { db: database })))(actor, db);
        const now = deps.now?.() ?? new Date();
        await recordCodingActivity(actor, parseCodingActivity(await readBody(req), now), { db, now });
        return reply(200, { ok: true });
      } catch (error) {
        if (error instanceof CodingActivityError) return reply(error.status, { ok: false, error: error.code }, error.status === 429 ? { "Retry-After": "60" } : {});
        if (error instanceof ActionError) return reply(error.status === 403 ? 403 : 400, { ok: false, error: error.status === 403 ? "forbidden" : "invalid_coding_activity" });
        if (error instanceof BillingError) return reply(error.status === 402 ? 403 : 503, { ok: false, error: error.status === 402 ? "subscription_required" : "unavailable" });
        throw error;
      }
    });
  } catch {
    console.error("[coding-activity] report failed");
    return reply(503, { ok: false, error: "unavailable" }, { "Retry-After": "30" });
  }
}

/** Historical days use log dates, never upload/receipt dates. No raw session data is projected. */
export async function codingActivityRow(db: postgres.Sql, orgId: number, start: string, end: string, agents?: string[]): Promise<any | null> {
  return codingActivitySourcesRow(db, [{ orgId, agents }], start, end);
}

/** Authorization filters precede deduplication across credentials and selected workspaces. */
export async function codingActivitySourcesRow(db: postgres.Sql, sources: { orgId: number; agents?: string[] }[], start: string, end: string): Promise<any | null> {
  if (!sources.length) return null;
  let allowed: any;
  for (const source of sources) {
    const selected = source.agents ?? null;
    const part = db`SELECT harness, session_hash, format, day, edits, commands, reads, searches, updated_at
      FROM coding_activity_daily WHERE org_id = ${source.orgId}
        AND (${selected}::text[] IS NULL OR agent = ANY(${selected}::text[]))`;
    allowed = allowed ? db`${allowed} UNION ALL ${part}` : part;
  }
  const [row] = await db`WITH authorized AS (${allowed}), formats AS (
    SELECT harness, session_hash, day, bool_or(format = 'native-items') AS native,
      bool_or(format = 'tool-calls') AS tools FROM authorized GROUP BY harness, session_hash, day
  ), buckets AS (
    SELECT a.harness, a.session_hash, a.day, max(edits) AS edits, max(commands) AS commands,
      max(reads) AS reads, max(searches) AS searches, max(updated_at) AS updated_at,
      bool_or(f.native AND f.tools) AS partial
    FROM authorized a JOIN formats f ON f.harness = a.harness AND f.session_hash = a.session_hash AND f.day = a.day
    WHERE a.format = CASE WHEN f.native THEN 'native-items' ELSE 'tool-calls' END
    GROUP BY a.harness, a.session_hash, a.day
  ), counted AS (
    SELECT *, edits + commands + reads + searches AS count FROM buckets
  ), days AS (
    SELECT to_char(day, 'YYYY-MM-DD') AS date, sum(count) AS count FROM counted
    WHERE day >= ${start}::date AND day < ${end}::date GROUP BY day
  ), products AS (
    SELECT harness AS product, sum(count) AS count FROM counted GROUP BY harness
  ) SELECT count(*) > 0 AS available, coalesce(bool_or(partial), false) AS partial, coalesce(sum(edits), 0)::text AS edits,
    coalesce(sum(commands), 0)::text AS commands, coalesce(sum(reads), 0)::text AS reads,
    coalesce(sum(searches), 0)::text AS searches, coalesce(sum(count), 0)::text AS total,
    min(day)::text AS first_day, max(day)::text AS last_day, max(updated_at) AS updated_at,
    (SELECT coalesce(json_agg(days ORDER BY date), '[]'::json) FROM days) AS daily,
    (SELECT coalesce(json_agg(products), '[]'::json) FROM products) AS products FROM counted`;
  return row?.available === true ? row : null;
}
