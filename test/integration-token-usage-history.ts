/** Original-date usage checks; the main caller verifies its disposable sandbox. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import postgres from "postgres";

export async function checkTokenUsageHistory(db: postgres.Sql): Promise<number> {
  const { normalizeToken, DEFAULT_POLICIES } = await import("../gateway/src/policies");
  const { parseTokenUsage, recordTokenUsage } = await import("../gateway/src/token-usage");
  const { parseTokenHistory, recordTokenHistory, tokenUsageSourcesRow } = await import("../gateway/src/token-usage-history");
  const { publicTokens } = await import("../gateway/src/showcase-view");
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const ids = [4101, 4102, 4103];
  for (const id of ids) await db`INSERT INTO orgs(id,name,slug,kind,brain_db,data_db,home_dir,policies,provisioning_status)
    VALUES (${id},'Dated token fixture',${`usage-history-${id}`},'team',${`brain_org_${id}`},${`brain_org_${id}`},${`org-${id}`},${db.json(DEFAULT_POLICIES)},'ready')`;
  try {
    const at = new Date("2026-12-06T10:00:00Z");
    const actor = (orgId = 4101, name = "original-key") => normalizeToken({ name, orgId, kind: "token", role: "agent" });
    const totals = { input: 100, output: 20, cacheRead: 35_000_000_000, cacheWrite: 0 };
    const old = { date: "2025-02-03", input: 80, output: 0, cacheRead: 20_000_000_000, cacheWrite: 0 };
    const current = { date: "2026-12-06", input: 10, output: 10, cacheRead: 5_000_000_000, cacheWrite: 0 };
    const report = (session = "a", days = [old, current], counts = totals, harness = "claude-code") => parseTokenHistory({ harness, session: session.repeat(64), totals: counts, days }, at);
    const put = (who = actor(), value = report(), now = at) => recordTokenHistory(who, value, { db, now });
    const read = (sources = [{ orgId: 4101, agents: ["original-key"] }]) => tokenUsageSourcesRow(db, sources, at);
    const project = async (sources?: { orgId: number; agents: string[] }[]) => publicTokens(true, await read(sources), new Date("2026-12-06T00:00:00Z"));
    const receiptState = () => db`SELECT
      (SELECT coalesce(json_agg(r),'[]'::json) FROM (SELECT * FROM token_usage_receipts WHERE org_id = 4101 ORDER BY received_at) r) AS receipts,
      (SELECT coalesce(json_agg(h),'[]'::json) FROM (SELECT * FROM token_usage_hourly WHERE org_id = 4101 ORDER BY hour,harness) h) AS hours,
      (SELECT coalesce(json_agg(w),'[]'::json) FROM token_usage_windows w WHERE org_id = 4101) AS windows`;
    equal((await project()).history.available, false, "No scanned original days means unavailable history");
    await recordTokenUsage(actor(), parseTokenUsage({ harness: "claude-code", session: "a".repeat(64), ...totals }), { db, now: new Date("2026-12-04T09:00:00Z") });
    const before = await receiptState();
    await put();
    equal(await receiptState(), before, "Historical synchronization never rewrites receipt windows, hours or deltas");
    const first = await project();
    equal([first.total, first.today, first.lastTwoHours, first.history.today], [35_000_000_120, 0, 0, 5_000_000_020], "The existing 35B floor survives while original usage today stays separate from receipt time");
    equal([first.history.datedTokens, first.history.undatedTokens, first.history.firstDay, first.history.lastDay], [25_000_000_100, 10_000_000_020, "2025-02-03", "2026-12-06"], "Known dated totals leave unmatched legacy tokens honestly undated");
    equal([first.history.daily.length, first.history.daily.at(-1)], [84, { date: "2026-12-06", count: 5_000_000_020 }], "Old original days survive in lifetime history outside the chart window");
    equal(Number((await db`SELECT count(*) AS n FROM token_usage_sessions WHERE org_id = 4101`)[0].n), 1, "The old v1 identity is reused, never added as a second lifetime counter");
    const parentHash = createHash('sha256').update('claude-code:fixture-parent').digest('hex');
    const parent = actor(4103, "parent-floor-key"), parentFloor = { input: 100, output: 20, cacheRead: 30, cacheWrite: 40 }, nativeUnion = { input: 40, output: 8, cacheRead: 12, cacheWrite: 16 };
    await recordTokenUsage(parent, parseTokenUsage({ harness: "claude-code", session: parentHash, ...parentFloor }), { db, now: new Date("2026-12-04T09:00:00Z") });
    await put(parent, parseTokenHistory({ harness: "claude-code", session: parentHash, totals: nativeUnion, days: [{ date: "2026-11-04", ...nativeUnion }] }, at));
    const reconciledParent = await project([{ orgId: 4103, agents: [parent.name] }]);
    equal([reconciledParent.total, reconciledParent.history.datedTokens, reconciledParent.history.undatedTokens], [190, 76, 114], "A main/child native message union shares the legacy parent floor; unmatched old counts stay undated rather than adding a child floor");
    await put(actor(), report(), new Date("2026-12-06T10:05:00Z"));
    await put(actor(), report("a", [{ ...old, input: 40 }, { ...current, output: 2 }]), new Date("2026-12-06T10:10:00Z"));
    equal((await project()).history, first.history, "Retries and out-of-order snapshots preserve maxima and freshness");
    await put(actor(4101, "rotated-key"));
    equal((await project([{ orgId: 4101, agents: ["original-key", "rotated-key"] }])).total, first.total, "Credential rotation cannot double lifetime or original-date totals");
    await put(actor(4102, "my-team-key"));
    const mine = [{ orgId: 4101, agents: ["original-key", "rotated-key"] }, { orgId: 4102, agents: ["my-team-key"] }];
    equal([(await project(mine)).total, (await project(mine)).history.datedTokens], [first.total, first.history.datedTokens], "The same session copied to personal and team workspaces counts once");
    await put(actor(4102, "foreign-member"), report("a", [{ ...old, input: 800 }], { ...totals, input: 900 }));
    equal((await project(mine)).input, 100, "Authorization selects member rows before the same-session maximum");
    equal((await project([{ orgId: 4102, agents: [] }])).total, 0, "An empty permitted-member set reads no private lifetime totals");
    await put(actor(4102, "my-team-key"), report("b", [{ ...current, input: 7, output: 0, cacheRead: 0 }], { input: 7, output: 0, cacheRead: 0, cacheWrite: 0 }, "codex"));
    equal([(await project(mine)).total, (await project(mine)).agents.map(row => row.product)], [first.total + 7, ["claude-code", "codex"]], "Distinct allowed sessions add under closed product labels");

    await put(actor(4103, "undated-key"), report("c", [], { input: 8, output: 0, cacheRead: 0, cacheWrite: 0 }, "antigravity"));
    const undated = await project([{ orgId: 4103, agents: ["undated-key"] }]);
    equal([undated.total, undated.history.available, undated.history.undatedTokens, undated.history.daily], [8, false, 8, []], "A trustworthy undated lifetime counter does not invent dated coverage");
    await put(actor(4103, "zero-key"), report("d", [{ ...current, input: 0, output: 0, cacheRead: 0 }], { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, "codex"));
    equal([(await project([{ orgId: 4103, agents: ["zero-key"] }])).history.available, (await project([{ orgId: 4103, agents: ["zero-key"] }])).history.datedTokens], [true, 0], "A proven scanned zero differs from missing logs");
    await Promise.all(Array.from({ length: 12 }, (_, index) => {
      const counts = { input: index + 1, output: 0, cacheRead: 0, cacheWrite: 0 };
      return put(actor(4103, "racing-key"), report("e", [{ ...current, ...counts }], counts, "codex"));
    }));
    const racing = await project([{ orgId: 4103, agents: ["racing-key"] }]);
    equal([racing.input, racing.history.datedTokens], [12, 12], "Concurrent cumulative reports retain exactly the largest lifetime and day counters");
    const mixed = actor(4103, "mixed-racing-key");
    const liveGrowth = await Promise.all(Array.from({ length: 24 }, async (_, index) => {
      const input = Math.floor(index / 2 + 1) * 10 + (index % 2), counts = { input, output: 0, cacheRead: 0, cacheWrite: 0 };
      if (index % 2) return (await recordTokenUsage(mixed, parseTokenUsage({ harness: "codex", session: "b".repeat(64), ...counts }), { db, now: at })).added;
      await put(mixed, report("b", [{ ...current, ...counts }], counts, "codex")); return 0;
    }));
    const mixedView = await project([{ orgId: 4103, agents: [mixed.name] }]);
    equal([mixedView.input, mixedView.history.datedTokens], [121, 120], "Concurrent v1 and history insert/upserts share the same locked lifetime maximum");
    const receiptGrowth = Number((await db`SELECT coalesce(sum(input),0) AS n FROM token_usage_receipts WHERE org_id = 4103 AND agent = ${mixed.name}`)[0].n);
    equal(receiptGrowth, liveGrowth.reduce((sum, value) => sum + value, 0), "Only actual v1 positive growth creates receipts during mixed concurrent delivery");
    equal(receiptGrowth > 0 && receiptGrowth <= 121, true, "Mixed receipt growth never exceeds the final canonical lifetime total");

    const allDays = Array.from({ length: 130 }, (_, index) => ({ date: new Date(Date.UTC(2025, 0, 1) + index * 86400000).toISOString().slice(0, 10), input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }));
    const batchCounts = { input: 130, output: 0, cacheRead: 0, cacheWrite: 0 };
    await put(actor(4103, "batch-key"), report("c", allDays.slice(0, 128), batchCounts, "codex"));
    await put(actor(4103, "batch-key"), report("c", allDays.slice(128), batchCounts, "codex"));
    const batched = await project([{ orgId: 4103, agents: ["batch-key"] }]);
    equal([batched.input, batched.history.datedTokens, batched.history.firstDay, batched.history.lastDay], [130, 130, "2025-01-01", "2025-05-10"], "128-day batches join under one lifetime floor without adding it twice");

    const oversized = { input: 50_000_000_001, output: 0, cacheRead: 0, cacheWrite: 0 };
    await assert.rejects(() => put(actor(4103, "growth-key"), report("a", [{ ...current, ...oversized }], oversized, "codex")), (error: any) => error.code === "invalid_usage_history"); checks++;
    equal(Number((await db`SELECT count(*) AS n FROM token_usage_sessions WHERE org_id = 4103 AND agent = 'growth-key'`)[0].n), 0, "An oversized initial lifetime growth rolls back its new session and dates");
    const grownFloor = { input: 10, output: 0, cacheRead: 35_000_000_000, cacheWrite: 0 };
    await put(actor(4103, "growth-key"), report("a", [{ ...current, ...grownFloor }], grownFloor, "codex"));
    await assert.rejects(() => put(actor(4103, "growth-key"), report("a", [], { ...grownFloor, input: 50_000_000_011 }, "codex")), (error: any) => error.code === "invalid_usage_history"); checks++;
    equal((await project([{ orgId: 4103, agents: ["growth-key"] }])).input, 10, "An oversized later growth cannot alter a retained 35B lifetime floor");

    // Each batch fits its lifetime envelope, but the accumulated dates do not.
    const ten = { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 };
    await put(actor(4103, "envelope-key"), report("f", [{ ...current, ...ten }], ten, "codex"));
    await assert.rejects(() => put(actor(4103, "envelope-key"), report("f", [{ date: "2026-12-05", ...ten }], ten, "codex")), (error: any) => error.code === "invalid_usage_history"); checks++;
    equal((await project([{ orgId: 4103, agents: ["envelope-key"] }])).history.datedTokens, 10, "A cross-batch envelope rejection rolls back every new day");
    await assert.rejects(() => put(actor(), report("a", [], totals, "codex")), (error: any) => error.code === "invalid_usage_history"); checks++;
    equal((await project()).agents[0].product, "claude-code", "A session's original harness cannot be relabeled");
    await db`INSERT INTO token_usage_sessions(org_id,agent,harness,session_hash,first_seen_at)
      SELECT 4103,'limited-key','codex',lpad(to_hex(i),64,'0'),${at.toISOString()}::timestamptz FROM generate_series(1,1024) i`;
    await assert.rejects(() => put(actor(4103, "limited-key"), report("f", [{ ...current, ...ten }], ten, "codex")), (error: any) => error.code === "rate_limited"); checks++;
    equal((await project([{ orgId: 4103, agents: ["limited-key"] }])).history.available, false, "Rate rejection creates no partial historical coverage");
    const growth = await recordTokenUsage(actor(), parseTokenUsage({ harness: "claude-code", session: "a".repeat(64), ...totals, input: 110 }), { db, now: at });
    equal(growth, { added: 10 }, "Legacy live reports add only new growth after a historical highwater sync");
    equal([(await project()).today, (await project()).history.today], [10, first.history.today], "Legacy receipt growth and original-date history retain separate meanings");
    await assert.rejects(() => db`INSERT INTO token_usage_history_daily(org_id,agent,harness,session_hash,day,input,output,cache_read,cache_write)
      VALUES (4101,'invalid','codex',${"a".repeat(64)},'2026-12-06',-1,0,0,0)`); checks++;
    return checks;
  } finally {
    for (const table of ["token_usage_history_daily", "token_usage_receipts", "token_usage_windows", "token_usage_hourly", "token_usage_sessions"])
      await db.unsafe(`DELETE FROM ${table} WHERE org_id IN (4101,4102,4103)`);
    await db`DELETE FROM orgs WHERE id = ANY(${ids}::int[])`;
  }
}

// Optional focused run, restricted to a caller-created empty local database/role.
if (import.meta.main) {
  const address = process.env.ENGRAM_USAGE_HISTORY_TEST_DB_URL;
  if (!address) throw new Error("Set ENGRAM_USAGE_HISTORY_TEST_DB_URL to an empty disposable local database");
  const target = new URL(address);
  if (!["postgres:", "postgresql:"].includes(target.protocol) || !["localhost", "127.0.0.1"].includes(target.hostname) ||
      !["5433", "15432"].includes(target.port) || !/^\/engram_usage_history_test_[a-z0-9]+$/.test(target.pathname) ||
      !/^engram_usage_history_test_[a-z0-9]+$/.test(target.username) || target.search || target.hash) {
    throw new Error("Usage history integration requires its own disposable loopback database and role");
  }
  const template = new URL(address); template.pathname = "/__DB__";
  process.env.ENGRAM_DB_URL_TEMPLATE = template.toString();
  process.env.ENGRAM_DEPLOYMENT_MODE = "self-hosted";
  process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS = "1";
  const { ensureTokenUsageSchema } = await import("../gateway/src/token-usage-schema");
  const { ensureTokenUsageHistorySchema } = await import("../gateway/src/token-usage-history-schema");
  const db = postgres(address, { max: 4, onnotice: () => {} });
  try {
    if ((await db`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`).length) throw new Error("Disposable usage-history database must be empty");
    await db`CREATE TABLE orgs(id integer PRIMARY KEY,name text,slug text,kind text,brain_db text,data_db text,home_dir text,policies jsonb,provisioning_status text)`;
    await db`CREATE TABLE action_profiles(org_id integer PRIMARY KEY REFERENCES orgs(id))`;
    await ensureTokenUsageSchema(db); await ensureTokenUsageHistorySchema(db);
    console.log(`Token usage history PostgreSQL integration: ${await checkTokenUsageHistory(db)} checks passed`);
  } finally { await db.end(); }
}
