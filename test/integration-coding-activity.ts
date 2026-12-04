/** Native coding SQL checks; imported by the guarded main PostgreSQL integration. */
import assert from "node:assert/strict";
import postgres from "postgres";

export async function checkCodingActivity(db: postgres.Sql): Promise<number> {
  const { codingActivityRow, codingActivitySourcesRow, parseCodingActivity, recordCodingActivity } = await import("../gateway/src/coding-activity");
  const { DEFAULT_POLICIES, normalizeToken } = await import("../gateway/src/policies");
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  for (const id of [1901, 1902, 1903]) await db`INSERT INTO orgs(id,name,slug,kind,brain_db,data_db,home_dir,policies,provisioning_status)
    VALUES (${id},'Coding activity fixture',${`coding-${id}`},'team',${`brain_org_${id}`},${`brain_org_${id}`},${`org-${id}`},${db.json(DEFAULT_POLICIES)},'ready')`;
  try {
    const at = new Date("2026-12-04T10:00:00Z");
    const agent = (orgId: number, name: string) => normalizeToken({ name, orgId: orgId + 1900, role: "agent", kind: "token" });
    const old = { date: "2025-03-01", edits: 3, commands: 4, reads: 5, searches: 6 };
    const current = { date: "2026-12-03", edits: 2, commands: 3, reads: 4, searches: 5 };
    const native = (session: string, days = [old], format = "tool-calls", harness = "codex") => parseCodingActivity({ harness, format, session: session.repeat(64), days }, at);
    const put = (orgId: number, name: string, session: string, days = [old], format = "tool-calls", harness = "codex") => recordCodingActivity(agent(orgId, name), native(session, days, format, harness), { db, now: at });
    const row = (orgId = 1, agents?: string[]) => codingActivityRow(db, orgId + 1900, "2026-09-12", "2026-12-05", agents);
    equal(await row(), null, "No rows is unknown coverage, not a measured zero");
    await put(1, "original-key", "a", [old, current]);
    await put(1, "original-key", "a", [old, current]);
    equal((await row()).total, "32", "Identical retry does not add native calls");
    await put(1, "original-key", "a", [{ ...old, edits: 9 }]);
    await put(1, "original-key", "a", [{ ...old, reads: 8 }]);
    equal((await row()).total, "41", "Reordering keeps each counter's maximum");
    equal([(await row()).first_day, (await row()).last_day, (await row()).daily], ["2025-03-01", "2026-12-03", [{ date: "2026-12-03", count: 14 }]], "Backfill keeps original days while all-time history outlives chart window");
    await put(1, "rotated-key", "a", [{ ...old, edits: 9, reads: 8 }, current]);
    equal((await row()).total, "41", "Credential rotation deduplicates the same session/day");
    await put(1, "other-member", "b", [{ ...current, edits: 100 }]);
    equal((await row(1, ["original-key"])).total, "41", "Member scoping excludes another member before aggregation");
    equal(await row(1, []), null, "Empty permitted-agent scope reads no coverage");
    await put(2, "my-team-key", "a", [{ ...old, edits: 9, reads: 8 }, current]);
    await put(2, "foreign-team-key", "c", [{ ...current, edits: 500 }]);
    const sources = await codingActivitySourcesRow(db, [{ orgId: 1901, agents: ["original-key"] }, { orgId: 1902, agents: ["my-team-key"] }], "2026-09-12", "2026-12-05");
    equal(sources.total, "41", "Personal plus selected team source deduplicates copied sessions and excludes other members");
    await put(2, "my-team-key", "d", [current]);
    equal((await codingActivitySourcesRow(db, [{ orgId: 1901, agents: ["original-key"] }, { orgId: 1902, agents: ["my-team-key"] }], "2026-09-12", "2026-12-05")).total, "55", "Distinct authorized sessions still add up");
    await put(1, "original-key", "a", [{ ...current, edits: 1, commands: 1, reads: 0, searches: 0 }], "native-items");
    const switched = await row(1, ["original-key"]);
    equal([switched.total, switched.partial, switched.daily], ["29", true, [{ date: "2026-12-03", count: 2 }]], "Native items win only their overlapping UTC day; earlier direct-call history remains and mixed coverage is explicit");
    await put(3, "zero-key", "e", [{ ...current, edits: 0, commands: 0, reads: 0, searches: 0 }], "tool-calls", "claude-code");
    equal([(await row(3)).available, (await row(3)).total, (await row(3)).partial], [true, "0", false], "A scanned zero remains distinguishable from unavailable logs");
    await Promise.all(Array.from({ length: 12 }, (_, index) => put(3, "racing-key", "f", [{ ...current, edits: index + 1, commands: 0, reads: 0, searches: 0 }])));
    equal((await row(3, ["racing-key"])).edits, "12", "Concurrent cumulative uploads keep exactly the maximum");
    await assert.rejects(() => db`INSERT INTO coding_activity_daily (org_id,agent,harness,session_hash,format,day,edits) VALUES (1901,'bad','codex',${"a".repeat(64)},'tool-calls','2026-12-04',-1)`); checks++;
    // Test this independently from the normal quota so a rejection is atomic.
    await db`INSERT INTO coding_activity_sessions(org_id,agent,harness,session_hash,first_seen_at)
      SELECT 1903,'limited-key','codex',lpad(to_hex(i),64,'0'),${at.toISOString()}::timestamptz FROM generate_series(1,1024) i`;
    await assert.rejects(() => put(3, "limited-key", "f", [current]), (error: any) => error.code === "rate_limited"); checks++;
    equal(await row(3, ["limited-key"]), null, "Rate-limited session creates no partial daily rows");

    return checks;
  } finally {
    await db`DELETE FROM coding_activity_daily WHERE org_id = ANY(${[1901, 1902, 1903]}::int[])`;
    await db`DELETE FROM coding_activity_sessions WHERE org_id = ANY(${[1901, 1902, 1903]}::int[])`;
    await db`DELETE FROM orgs WHERE id = ANY(${[1901, 1902, 1903]}::int[])`;
  }
}

// Optional focused run: the caller must separately create this empty local database.
if (import.meta.main) {
  const address = process.env.ENGRAM_CODING_TEST_DB_URL;
  if (!address) throw new Error("Set ENGRAM_CODING_TEST_DB_URL to a disposable local coding-activity database");
  const target = new URL(address);
  if (!["postgres:", "postgresql:"].includes(target.protocol) || !["localhost", "127.0.0.1"].includes(target.hostname) ||
      !["5433", "15432"].includes(target.port) || !/^\/engram_coding_test_[a-z0-9]+$/.test(target.pathname) ||
      !/^engram_coding_test_[a-z0-9]+$/.test(target.username) || target.search || target.hash) {
    throw new Error("Coding activity integration requires its own disposable loopback database and role");
  }
  const template = new URL(address); template.pathname = "/__DB__";
  process.env.ENGRAM_DB_URL_TEMPLATE = template.toString();
  process.env.ENGRAM_DEPLOYMENT_MODE = "self-hosted";
  process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS = "1";
  const { ensureCodingActivitySchema } = await import("../gateway/src/coding-activity-schema");
  const db = postgres(address, { max: 4, onnotice: () => {} });
  try {
    const tables = await db`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
    if (tables.length) throw new Error("Disposable coding integration database must be empty");
    await db`CREATE TABLE orgs (id integer PRIMARY KEY, name text, slug text, kind text, brain_db text, data_db text, home_dir text, policies jsonb, provisioning_status text)`;
    await ensureCodingActivitySchema(db);
    console.log(`Coding activity PostgreSQL integration: ${await checkCodingActivity(db)} checks passed`);
  } finally { await db.end(); }
}
