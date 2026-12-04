import { describe, expect, test } from "bun:test";
import type postgres from "postgres";
import { runWithContext } from "../gateway/src/context";
import { DEFAULT_POLICIES, normalizeToken } from "../gateway/src/policies";
import { BillingError } from "../gateway/src/billing";
import { parseCodingActivity, recordCodingActivity, handleCodingActivityRequest, codingActivitySourcesRow, CODING_ACTIVITY_BODY_LIMIT, CODING_ACTIVITY_MAX_DAYS, CODING_ACTIVITY_NEW_SESSIONS_PER_HOUR } from "../gateway/src/coding-activity";
import { publicActivitySnapshot, publicCoding } from "../gateway/src/showcase-view";

const now = new Date("2026-12-04T10:00:00Z");
const day = { date: "2025-02-03", edits: 3, commands: 4, reads: 5, searches: 6 };
const report = { harness: "codex", format: "tool-calls", session: "a".repeat(64), days: [day] };
const actor = normalizeToken({ name: "coding-laptop", role: "agent", kind: "token", orgId: 7 });
const org = { id: 7, name: "Fixture", slug: "fixture", kind: "team" as const, brainDb: "brain_org_7", dataDb: "brain_org_7", homeDir: "org-7", policies: DEFAULT_POLICIES, createdAt: "2026-01-01T00:00:00Z", provisioningStatus: "ready" as const, provisioningError: null };

function database(options: { known?: boolean; recent?: number } = {}) {
  const calls: { query: string; values: any[] }[] = [];
  const db: any = (strings: TemplateStringsArray, ...values: any[]) => {
    const query = strings.join("?"); calls.push({ query, values });
    if (query.includes("SELECT 1 FROM coding_activity_sessions")) return Promise.resolve(options.known ? [{ exists: true }] : []);
    if (query.includes("SELECT count(*)::int AS count")) return Promise.resolve([{ count: options.recent ?? 0 }]);
    return Promise.resolve([]);
  };
  db.begin = async (work: (tx: any) => Promise<unknown>) => work(db);
  return { db: db as postgres.Sql, calls };
}

describe("native coding activity ingestion", () => {
  test("accepts only closed counters, formats, hashed session IDs and genuine historical UTC dates", () => {
    expect(parseCodingActivity(report, now)).toEqual(report);
    expect(parseCodingActivity({ ...report, harness: "claude-code" }, now).harness).toBe("claude-code");
    expect(parseCodingActivity({ ...report, format: "native-items" }, now).format).toBe("native-items");
    expect(parseCodingActivity({ ...report, days: [{ ...day, date: "2024-02-29" }] }, now).days[0].date).toBe("2024-02-29");
    expect(parseCodingActivity({ ...report, days: [{ ...day, date: "2026-12-04", edits: 0 }] }, now).days[0].edits).toBe(0);
    const invalid = [null, [], {}, { ...report, tool: "private_tool" }, { ...report, agent: "spoof" }, { ...report, harness: "unknown" }, { ...report, format: "unknown" },
      { ...report, harness: "claude-code", format: "native-items" }, { ...report, session: "raw-session-id" }, { ...report, session: "A".repeat(64) },
      { ...report, days: [] }, { ...report, days: Array(CODING_ACTIVITY_MAX_DAYS + 1).fill(day) }, { ...report, days: [day, day] },
      ...["2026-02-29", "2026-02-30", "2026-13-01", "2026-12-05", "2025-2-03", "2025-02-03T00:00:00Z"].map(date => ({ ...report, days: [{ ...day, date }] })),
      ...[-1, 1.5, "3", Infinity, 1_000_000_001, undefined].map(edits => ({ ...report, days: [{ ...day, edits }] })),
      { ...report, days: [{ ...day, path: "/private/file" }] }, { ...report, days: [{ ...day, output: "private text" }] }];
    for (const value of invalid) expect(() => parseCodingActivity(value, now)).toThrow("invalid_coding_activity");
  });

  test("binds tenant and credential identity, keeps historical dates, and never updates the action ledger", async () => {
    const store = database();
    await recordCodingActivity(actor, parseCodingActivity(report, now), { db: store.db, now });
    const write = store.calls.find(call => call.query.includes("INSERT INTO coding_activity_daily"))!;
    expect(write.values.slice(0, 6)).toEqual([7, "coding-laptop", "codex", "a".repeat(64), "tool-calls", "2025-02-03"]);
    expect(write.query).toContain("GREATEST(coding_activity_daily.edits, EXCLUDED.edits)");
    expect(store.calls.some(call => call.query.includes("action_events") || call.query.includes("audit_log"))).toBe(false);
    await expect(runWithContext({ org: { ...org, id: 8 }, token: { ...actor, orgId: 8 } }, () => recordCodingActivity(actor, parseCodingActivity(report, now), { db: store.db, now }))).rejects.toThrow("Organization mismatch");
  });

  test("caps new session uploads atomically while leaving known-session retries available", async () => {
    const full = database({ recent: CODING_ACTIVITY_NEW_SESSIONS_PER_HOUR });
    await expect(recordCodingActivity(actor, parseCodingActivity(report, now), { db: full.db, now })).rejects.toMatchObject({ code: "rate_limited", status: 429 });
    expect(full.calls.some(call => call.query.includes("INSERT"))).toBe(false);
    expect(full.calls[0].query).toContain("pg_advisory_xact_lock");
    const known = database({ known: true, recent: CODING_ACTIVITY_NEW_SESSIONS_PER_HOUR });
    await recordCodingActivity(actor, parseCodingActivity(report, now), { db: known.db, now });
    expect(known.calls.some(call => call.query.includes("INSERT INTO coding_activity_daily"))).toBe(true);
    expect(known.calls.some(call => call.query.includes("SELECT count(*)"))).toBe(false);
  });

  test("checks bearer authorization, workspace policy and subscription before reading a body", async () => {
    let reads = 0;
    const request = () => new Request("https://engram.example/api/coding-activity", { method: "POST", body: "{}", headers: { cookie: "session=browser-cookie" } });
    const deps: any = { db: database().db, now: () => now, resolveOrg: async () => org, withOrg: (_org: unknown, _actor: unknown, work: Function) => work(), entitlement: async () => {} };
    const unauth = request();
    Object.defineProperty(unauth, "body", { get: () => { reads++; throw new Error("must not read"); } });
    expect((await handleCodingActivityRequest(unauth, { ...deps, authenticate: async () => null })).status).toBe(401);
    const denied = request(); Object.defineProperty(denied, "body", { get: () => { reads++; throw new Error("must not read"); } });
    expect((await handleCodingActivityRequest(denied, { ...deps, authenticate: async () => ({ ...actor, canWrite: false }) })).status).toBe(403);
    const expired = request(); Object.defineProperty(expired, "body", { get: () => { reads++; throw new Error("must not read"); } });
    expect((await handleCodingActivityRequest(expired, { ...deps, authenticate: async () => actor, entitlement: async () => { throw new BillingError("subscription required", 402); } })).status).toBe(403);
    expect(reads).toBe(0);
  });

  test("verifies only the authenticated workspace for credential rotation without exposing activity or requiring write access", async () => {
    const store = database(); let billingChecks = 0;
    const deps: any = { db: store.db, authenticate: async () => ({ ...actor, canWrite: false }), resolveOrg: async () => org,
      withOrg: (_org: unknown, _actor: unknown, work: Function) => work(), entitlement: async () => { billingChecks++; throw new Error("must not check billing"); } };
    const response = await handleCodingActivityRequest(new Request("https://engram.example/api/coding-activity"), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ workspaceId: 7, source: "local-session-logs" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(store.calls).toHaveLength(0); expect(billingChecks).toBe(0);
    expect((await handleCodingActivityRequest(new Request("https://engram.example/api/coding-activity", { headers: { cookie: "session=browser" } }), { ...deps, authenticate: async () => null })).status).toBe(401);
    expect((await handleCodingActivityRequest(new Request("https://engram.example/api/coding-activity"), { ...deps, authenticate: async () => ({ ...actor, scopes: ["memory:unsupported"], kind: "oauth" }) })).status).toBe(403);
  });

  test("bounds streamed input, reports retries safely, and contains provider/database errors", async () => {
    const store = database();
    const deps: any = { db: store.db, now: () => now, authenticate: async () => actor, resolveOrg: async () => org, withOrg: (_org: unknown, _actor: unknown, work: Function) => work(), entitlement: async () => {} };
    const request = (body: string) => new Request("https://engram.example/api/coding-activity", { method: "POST", body });
    const accepted = await handleCodingActivityRequest(request(JSON.stringify(report)), deps);
    expect(accepted.status).toBe(200); expect(await accepted.json()).toEqual({ ok: true });
    expect(accepted.headers.get("cache-control")).toBe("no-store");
    expect((await handleCodingActivityRequest(request(" ".repeat(CODING_ACTIVITY_BODY_LIMIT + 1)), deps)).status).toBe(400);
    expect((await handleCodingActivityRequest(new Request("https://engram.example/api/coding-activity", { method: "PUT" }), deps)).status).toBe(405);
    const limited = await handleCodingActivityRequest(request(JSON.stringify(report)), { ...deps, db: database({ recent: CODING_ACTIVITY_NEW_SESSIONS_PER_HOUR }).db });
    expect(limited.status).toBe(429); expect(limited.headers.get("retry-after")).toBe("60");
    const broken = await handleCodingActivityRequest(request(JSON.stringify(report)), { ...deps, db: { begin: () => Promise.reject(new Error("private infrastructure details")) } });
    expect(broken.status).toBe(503); expect(await broken.text()).not.toContain("private");
  });
});

describe("native coding public projection", () => {
  test("distinguishes unavailable coverage from a scanned zero and excludes raw identifiers", () => {
    const missing = publicCoding(null, now);
    expect(missing).toMatchObject({ available: false, partial: false, total: 0, daily: [], agents: [], firstDay: null, lastDay: null });
    const zero = publicCoding({ available: true, first_day: "2026-12-03", last_day: "2026-12-04" }, now);
    expect(zero.available).toBe(true); expect(zero.total).toBe(0); expect(zero.daily).toHaveLength(84);
    const projected = publicCoding({ available: true, partial: true, edits: "3", commands: 4, reads: 5, searches: 6, total: 999,
      products: [{ product: "codex", count: 18 }, { product: "private-harness", count: 99 }],
      session_hash: "private-hash", format: "native-items", first_day: "2026-12-03", last_day: "2026-12-04", updated_at: now.toISOString(), daily: [{ date: "2026-12-03", count: 18 }] }, now);
    expect(projected.total).toBe(18); expect(projected.agents).toEqual([{ product: "codex", label: "Codex", count: 18 }]);
    expect(projected.partial).toBe(true);
    expect(projected.daily.at(-2)).toEqual({ date: "2026-12-03", count: 18 });
    expect(JSON.stringify(projected)).not.toMatch(/private|native-items|session_hash/);
    const activity = publicActivitySnapshot({ slug: "fixture", displayName: "Fixture", bio: "", published: true }, { total_actions: 4, tools: [{ category: "code", count: 4 }] }, now, { coding: { available: true, edits: 18 } });
    expect(activity.stats.totalActions).toBe(4); expect(activity.tools).toEqual([{ category: "code", count: 4 }]); expect(activity.coding.total).toBe(18);
  });

  test("authorized source filters precede session/format deduplication and no private IDs are returned", async () => {
    const calls: { query: string; values: any[] }[] = [];
    const db: any = (strings: TemplateStringsArray, ...parameters: any[]) => {
      let query = strings[0]; const values: any[] = [];
      parameters.forEach((value, index) => { if (value?.fragment) { query += value.query; values.push(...value.values); } else { query += "?"; values.push(value); } query += strings[index + 1]; });
      return { fragment: true, query, values, then(resolve: Function) { calls.push({ query, values }); return Promise.resolve([]).then(resolve as any); } };
    };
    expect(await codingActivitySourcesRow(db, [{ orgId: 7 }, { orgId: 8, agents: ["mine"] }, { orgId: 9, agents: [] }], "2026-09-12", "2026-12-05")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].values.slice(0, 9)).toEqual([7, null, null, 8, ["mine"], ["mine"], 9, [], []]);
    expect(calls[0].query).toContain("UNION ALL");
    expect(calls[0].query).toContain("bool_or(format = 'native-items')");
    expect(calls[0].query).toContain("max(edits)");
    expect(calls[0].query.indexOf("agent = ANY")).toBeLessThan(calls[0].query.indexOf("GROUP BY harness, session_hash"));
  });
});
