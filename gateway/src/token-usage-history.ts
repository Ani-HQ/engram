import type postgres from "postgres";
import { sql } from "./db";
import { ActionError, actionActorFor } from "./actions";
import { authenticateRequest } from "./auth";
import { BillingError, requireHostedWriteAccess } from "./billing";
import { resolveOrg, withOrg } from "./orgs";
import { normalizeToken, type TokenRecord } from "./policies";
import { PRODUCTS } from "./public-activity";
import { tokenUsageRow, tokenUsageDeltas, TOKEN_USAGE_MAX_COUNT, TOKEN_USAGE_MAX_DELTA, type TokenCounts } from "./token-usage";
import { combineTokenUsage, type ProfileSource } from "./showcase-sources";

export const TOKEN_HISTORY_BODY_LIMIT = 32768;
export const TOKEN_HISTORY_MAX_DAYS = 128;
export const TOKEN_HISTORY_NEW_SESSIONS_PER_HOUR = 1024;
const COUNTERS = ["input", "output", "cacheRead", "cacheWrite"] as const;
export interface TokenHistoryDay extends TokenCounts { date: string; }
export interface TokenHistoryReport { harness: string; session: string; totals: TokenCounts; days: TokenHistoryDay[]; }
export class TokenHistoryError extends Error { constructor(public code = "invalid_usage_history", public status = 400) { super(code); } }
const invalid = (): never => { throw new TokenHistoryError(); };
function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
  return raw as Record<string, unknown>;
}
function parseCounts(raw: unknown, day = false): TokenCounts {
  const value = object(raw);
  if (Object.keys(value).some(key => !COUNTERS.includes(key as any) && !(day && key === "date"))) invalid();
  const counts = {} as TokenCounts;
  for (const key of COUNTERS) {
    const count = value[key];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > TOKEN_USAGE_MAX_COUNT) invalid();
    counts[key] = count;
  }
  return counts;
}
export function parseTokenHistory(raw: unknown, now = new Date()): TokenHistoryReport {
  const value = object(raw);
  if (Object.keys(value).some(key => !["harness", "session", "totals", "days"].includes(key))) invalid();
  if (typeof value.harness !== "string" || value.harness === "other" || !Object.hasOwn(PRODUCTS, value.harness)) invalid();
  if (typeof value.session !== "string" || !/^[a-f0-9]{64}$/.test(value.session)) invalid();
  const totals = parseCounts(value.totals);
  if (!Array.isArray(value.days) || value.days.length > TOKEN_HISTORY_MAX_DAYS) invalid();
  const seen = new Set<string>(), today = now.toISOString().slice(0, 10);
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const days = value.days.map(raw => {
    const day = object(raw);
    if (typeof day.date !== "string" || !/^(?:19|20)\d{2}-\d{2}-\d{2}$/.test(day.date)) invalid();
    const at = Date.parse(day.date + "T00:00:00.000Z");
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== day.date || day.date > today || seen.has(day.date)) invalid();
    seen.add(day.date);
    const counts = parseCounts(day, true);
    for (const key of COUNTERS) { sum[key] += counts[key]; if (sum[key] > totals[key]) invalid(); }
    return { date: day.date, ...counts };
  });
  return { harness: value.harness, session: value.session, totals, days };
}

/** A historical synchronization changes lifetime/day maxima, never receipt-time usage. */
export async function recordTokenHistory(token: TokenRecord, report: TokenHistoryReport, options: { db?: postgres.Sql; now?: Date } = {}): Promise<void> {
  const actor = actionActorFor(token, true), db = options.db ?? sql;
  const now = (options.now ?? new Date()).toISOString();
  await db.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`token-history:${actor.orgId}:${actor.name}`}, 0))`;
    const lock = () => tx`SELECT harness,input,output,cache_read,cache_write FROM token_usage_sessions
      WHERE org_id = ${actor.orgId} AND agent = ${actor.name} AND session_hash = ${report.session} FOR UPDATE`;
    let [previous] = await lock();
    if (!previous) {
      const [recent] = await tx`SELECT count(*)::int AS count FROM token_usage_sessions
        WHERE org_id = ${actor.orgId} AND agent = ${actor.name} AND first_seen_at > ${now}::timestamptz - interval '1 hour'`;
      if (Number(recent?.count) >= TOKEN_HISTORY_NEW_SESSIONS_PER_HOUR) throw new TokenHistoryError("rate_limited", 429);
      await tx`INSERT INTO token_usage_sessions (org_id,agent,session_hash,harness,first_seen_at,updated_at)
        VALUES (${actor.orgId},${actor.name},${report.session},${report.harness},${now}::timestamptz,${now}::timestamptz)
        ON CONFLICT (org_id,agent,session_hash) DO NOTHING`;
      [previous] = await lock();
    }
    if (!previous || previous.harness !== report.harness) invalid();
    const counts = report.totals;
    // Dating an existing floor is not growth. New lifetime growth keeps the
    // same bound as v1, including when one cumulative snapshot spans batches.
    const delta = tokenUsageDeltas({ input: Number(previous.input), output: Number(previous.output),
      cacheRead: Number(previous.cache_read), cacheWrite: Number(previous.cache_write) }, counts);
    if (delta.total > TOKEN_USAGE_MAX_DELTA) invalid();
    await tx`UPDATE token_usage_sessions SET
      input = GREATEST(input,${counts.input}), output = GREATEST(output,${counts.output}),
      cache_read = GREATEST(cache_read,${counts.cacheRead}), cache_write = GREATEST(cache_write,${counts.cacheWrite}),
      updated_at = CASE WHEN input < ${counts.input} OR output < ${counts.output} OR cache_read < ${counts.cacheRead} OR cache_write < ${counts.cacheWrite}
        THEN GREATEST(updated_at,${now}::timestamptz) ELSE updated_at END
      WHERE org_id = ${actor.orgId} AND agent = ${actor.name} AND session_hash = ${report.session}`;
    for (const day of [...report.days].sort((a, b) => a.date.localeCompare(b.date))) {
      await tx`INSERT INTO token_usage_history_daily (org_id,agent,harness,session_hash,day,input,output,cache_read,cache_write,updated_at)
        VALUES (${actor.orgId},${actor.name},${report.harness},${report.session},${day.date}::date,
          ${day.input},${day.output},${day.cacheRead},${day.cacheWrite},${now}::timestamptz)
        ON CONFLICT (org_id,agent,harness,session_hash,day) DO UPDATE SET
          input = GREATEST(token_usage_history_daily.input,EXCLUDED.input), output = GREATEST(token_usage_history_daily.output,EXCLUDED.output),
          cache_read = GREATEST(token_usage_history_daily.cache_read,EXCLUDED.cache_read), cache_write = GREATEST(token_usage_history_daily.cache_write,EXCLUDED.cache_write),
          updated_at = GREATEST(token_usage_history_daily.updated_at,EXCLUDED.updated_at)
        WHERE token_usage_history_daily.input < EXCLUDED.input OR token_usage_history_daily.output < EXCLUDED.output
          OR token_usage_history_daily.cache_read < EXCLUDED.cache_read OR token_usage_history_daily.cache_write < EXCLUDED.cache_write`;
    }
    const [dated] = await tx`SELECT coalesce(sum(input),0)::text AS input,coalesce(sum(output),0)::text AS output,
      coalesce(sum(cache_read),0)::text AS cache_read,coalesce(sum(cache_write),0)::text AS cache_write
      FROM token_usage_history_daily WHERE org_id = ${actor.orgId} AND agent = ${actor.name} AND harness = ${report.harness} AND session_hash = ${report.session}`;
    for (const [key, stored] of [["input","input"],["output","output"],["cacheRead","cache_read"],["cacheWrite","cache_write"]] as const) {
      if (Number(dated?.[stored] ?? 0) > Math.max(Number(previous[stored]), counts[key])) invalid();
    }
  });
}

async function readBody(req: Request): Promise<unknown> {
  if (Number(req.headers.get("content-length")) > TOKEN_HISTORY_BODY_LIMIT) invalid();
  const reader = req.body?.getReader(); if (!reader) invalid();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > TOKEN_HISTORY_BODY_LIMIT) { await reader.cancel(); invalid(); } chunks.push(part.value); }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { invalid(); }
  } finally { reader.releaseLock(); }
}
export interface TokenHistoryHttpDependencies {
  db?: postgres.Sql; now?: () => Date;
  authenticate?: (req: Request) => Promise<TokenRecord | null>;
  resolveOrg?: typeof resolveOrg; withOrg?: typeof withOrg;
  entitlement?: (actor: TokenRecord, db: postgres.Sql) => Promise<void>;
}
const reply = (status: number, body: object, extra: Record<string,string> = {}) => Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra } });
export async function handleTokenHistoryRequest(req: Request, deps: TokenHistoryHttpDependencies = {}): Promise<Response> {
  if (!["GET","POST"].includes(req.method)) return reply(405,{ok:false,error:"method_not_allowed"},{Allow:"GET, POST"});
  const db = deps.db ?? sql;
  try {
    const token = await (deps.authenticate ?? authenticateRequest)(req);
    if (!token) return reply(401,{ok:false,error:"unauthorized"});
    const actor = normalizeToken(token), org = await (deps.resolveOrg ?? resolveOrg)(actor);
    return await (deps.withOrg ?? withOrg)(org, actor, async () => {
      try {
        if (req.method === "GET") { actionActorFor(actor,false); return reply(200,{workspaceId:actor.orgId,source:"local-session-logs"}); }
        actionActorFor(actor,true);
        await (deps.entitlement ?? ((current,database) => requireHostedWriteAccess(current,{db:database})))(actor,db);
        const now = deps.now?.() ?? new Date();
        await recordTokenHistory(actor,parseTokenHistory(await readBody(req),now),{db,now});
        return reply(200,{ok:true});
      } catch (error) {
        if (error instanceof TokenHistoryError) return reply(error.status,{ok:false,error:error.code},error.status === 429 ? {"Retry-After":"60"} : {});
        if (error instanceof ActionError) return reply(error.status === 403 ? 403 : 400,{ok:false,error:error.status === 403 ? "forbidden" : "invalid_usage_history"});
        if (error instanceof BillingError) return reply(error.status === 402 ? 403 : 503,{ok:false,error:error.status === 402 ? "subscription_required" : "unavailable"});
        throw error;
      }
    });
  } catch { console.error("[usage-history] report failed"); return reply(503,{ok:false,error:"unavailable"},{"Retry-After":"30"}); }
}

/** Preserve v1 receipt windows, replacing only lifetime totals with a deduplicated floor. */
export async function tokenUsageSourcesRow(db: postgres.Sql, sources: ProfileSource[], at: Date): Promise<any> {
  if (!sources.length) return null;
  const receiptRows = await Promise.all(sources.map(source => tokenUsageRow(db,source.orgId,at,source.agents)));
  const receipts = receiptRows.length === 1 ? receiptRows[0] : combineTokenUsage(receiptRows);
  let reported: any, history: any;
  for (const source of sources) {
    const selected = source.agents ?? null;
    const lifetime = db`SELECT harness,session_hash,input,output,cache_read,cache_write,updated_at FROM token_usage_sessions
      WHERE org_id = ${source.orgId} AND (${selected}::text[] IS NULL OR agent = ANY(${selected}::text[]))`;
    const days = db`SELECT harness,session_hash,day,input,output,cache_read,cache_write,updated_at FROM token_usage_history_daily
      WHERE org_id = ${source.orgId} AND (${selected}::text[] IS NULL OR agent = ANY(${selected}::text[]))`;
    reported = reported ? db`${reported} UNION ALL ${lifetime}` : lifetime;
    history = history ? db`${history} UNION ALL ${days}` : days;
  }
  const today = Date.UTC(at.getUTCFullYear(),at.getUTCMonth(),at.getUTCDate());
  const start = new Date(today - 83 * 86400000).toISOString().slice(0,10), end = new Date(today + 86400000).toISOString().slice(0,10);
  const [row] = await db`WITH reported AS (${reported}), history AS (${history}), lifetimes AS (
    SELECT harness,session_hash,max(input) AS input,max(output) AS output,max(cache_read) AS cache_read,max(cache_write) AS cache_write,max(updated_at) AS updated_at
    FROM reported GROUP BY harness,session_hash
  ), dated AS (
    SELECT harness,session_hash,day,max(input) AS input,max(output) AS output,max(cache_read) AS cache_read,max(cache_write) AS cache_write
    FROM history GROUP BY harness,session_hash,day
  ), dated_sessions AS (
    SELECT harness,session_hash,sum(input) AS input,sum(output) AS output,sum(cache_read) AS cache_read,sum(cache_write) AS cache_write FROM dated GROUP BY harness,session_hash
  ), identities AS (SELECT harness,session_hash FROM lifetimes UNION SELECT harness,session_hash FROM dated_sessions), sessions AS (
    SELECT i.harness,i.session_hash,GREATEST(coalesce(l.input,0),coalesce(d.input,0)) AS input,
      GREATEST(coalesce(l.output,0),coalesce(d.output,0)) AS output,GREATEST(coalesce(l.cache_read,0),coalesce(d.cache_read,0)) AS cache_read,
      GREATEST(coalesce(l.cache_write,0),coalesce(d.cache_write,0)) AS cache_write
    FROM identities i LEFT JOIN lifetimes l USING(harness,session_hash) LEFT JOIN dated_sessions d USING(harness,session_hash)
  ), products AS (SELECT harness AS product,sum(input+output+cache_read+cache_write)::text AS tokens FROM sessions GROUP BY harness), days AS (
    SELECT to_char(day,'YYYY-MM-DD') AS date,sum(input+output+cache_read+cache_write)::text AS count FROM dated
      WHERE day >= ${start}::date AND day < ${end}::date GROUP BY day
  ) SELECT coalesce(sum(input),0)::text AS input,coalesce(sum(output),0)::text AS output,
    coalesce(sum(cache_read),0)::text AS cache_read,coalesce(sum(cache_write),0)::text AS cache_write,
    (SELECT max(updated_at) FROM lifetimes) AS updated_at,
    (SELECT coalesce(json_agg(products),'[]'::json) FROM products) AS products,
    EXISTS(SELECT 1 FROM history) AS history_available,
    (SELECT coalesce(sum(input+output+cache_read+cache_write),0)::text FROM dated) AS history_dated_tokens,
    (coalesce(sum(input+output+cache_read+cache_write),0) - (SELECT coalesce(sum(input+output+cache_read+cache_write),0) FROM dated))::text AS history_undated_tokens,
    (SELECT coalesce(sum(input+output+cache_read+cache_write),0)::text FROM dated WHERE day = ${new Date(today).toISOString().slice(0,10)}::date) AS history_today,
    (SELECT min(day)::text FROM dated) AS history_first_day,(SELECT max(day)::text FROM dated) AS history_last_day,
    (SELECT max(updated_at) FROM history) AS history_updated_at,
    (SELECT coalesce(json_agg(days ORDER BY date),'[]'::json) FROM days) AS history_daily FROM sessions`;
  return { ...receipts, ...row };
}
