import { describe, expect, test } from "bun:test";
import type postgres from "postgres";
import {
  AgentUsageError,
  getAgentUsageOverview,
  parseAgentUsageUpload,
  sortAgentUsageItems,
  upsertAgentUsageSnapshots,
} from "../gateway/src/agent-usage";
import type { TokenRecord } from "../gateway/src/policies";

const memberToken: TokenRecord = {
  name: "session:user@example.com",
  orgId: 7,
  role: "member",
  canWrite: true,
  kind: "session",
  email: "user@example.com",
};

const readOnlyAgentToken: TokenRecord = {
  name: "codex-readonly",
  orgId: 7,
  role: "agent",
  canWrite: false,
  kind: "token",
};

const guestToken: TokenRecord = {
  name: "guest",
  orgId: 7,
  role: "guest",
  canWrite: false,
  kind: "session",
  email: "guest@example.com",
};

describe("agent usage & quota validation", () => {
  test("validates upload payloads, computes remainingPercent, and flags expired reset windows", () => {
    const now = new Date("2026-12-18T05:00:00Z");
    const parsed = parseAgentUsageUpload(
      {
        host: "MacBook-Pro.local",
        agents: [
          {
            harness: "Codex",
            label: "Codex",
            quotaSupported: true,
            source: "codex-session-log",
            planType: "pro",
            windows: [
              {
                id: "weekly",
                label: "Weekly limit",
                usedPercent: 92,
                windowMinutes: 10080,
                resetsAt: "2026-12-20T00:00:00Z",
              },
              {
                id: "five_hour",
                label: "5-hour window",
                usedPercent: 40,
                windowMinutes: 300,
                resetsAt: "2026-12-18T04:00:00Z",
              },
            ],
            todayTokens: 250_000,
          },
          {
            harness: "antigravity",
            label: "Antigravity",
            quotaSupported: false,
            source: "none",
            windows: [],
            todayTokens: 1_200_000,
          },
        ],
      },
      now,
    );

    expect(parsed.host).toBe("MacBook-Pro.local");
    expect(parsed.agents).toHaveLength(2);
    expect(parsed.agents[0].harness).toBe("codex");
    expect(parsed.agents[0].windows[0].remainingPercent).toBe(8);
    expect(parsed.agents[0].windows[0].expired).toBe(false);
    expect(parsed.agents[0].windows[1].expired).toBe(true);
    expect(parsed.agents[1].quotaSupported).toBe(false);

    expect(() =>
      parseAgentUsageUpload({
        host: "Mac",
        agents: [{ harness: "codex", label: "Codex", quotaSupported: true, source: "unknown", windows: [] }],
      }),
    ).toThrow(AgentUsageError);
    expect(() =>
      parseAgentUsageUpload({
        host: "Mac",
        agents: [{ harness: "codex", label: "Codex", quotaSupported: true, source: "none", windows: [{ id: "w", label: "W", usedPercent: 120 }] }],
      }),
    ).toThrow(AgentUsageError);

    const slugged = parseAgentUsageUpload({
      host: "Mac",
      agents: [{ harness: "Antigravity on this Mac", label: "Antigravity", quotaSupported: false, source: "none", windows: [] }],
    });
    expect(slugged.agents[0].harness).toBe("antigravity-on-this-mac");

    expect(() =>
      parseAgentUsageUpload({
        host: "Mac",
        agents: [{ harness: "!!!", label: "Invalid", quotaSupported: false, source: "none", windows: [] }],
      }),
    ).toThrow(AgentUsageError);
  });

  test("enforces writer permissions and workspace scoping on upsert", async () => {
    await expect(upsertAgentUsageSnapshots(guestToken, { host: "m", agents: [] })).rejects.toThrow("Only workspace members");
    await expect(upsertAgentUsageSnapshots(readOnlyAgentToken, { host: "m", agents: [] })).rejects.toThrow("Write permission is required");

    const queries: { sql: string; values: unknown[] }[] = [];
    const tx = Object.assign(
      ((parts: TemplateStringsArray, ...values: unknown[]) => {
        queries.push({ sql: parts.join("?"), values });
        return Promise.resolve([]);
      }) as unknown as postgres.Sql,
      { json: (v: unknown) => v },
    );
    const db = { begin: (fn: (t: any) => Promise<void>) => fn(tx) } as unknown as postgres.Sql;

    const result = await upsertAgentUsageSnapshots(
      memberToken,
      {
        host: "Ani-Mac.local",
        agents: [
          {
            harness: "claude-code",
            label: "Claude Code",
            quotaSupported: true,
            source: "claude-statusline",
            windows: [{ id: "five_hour", label: "5-hour window", usedPercent: 24, resetsAt: "2026-12-18T08:00:00Z" }],
            sessionCostUsd: 1.425,
          },
        ],
      },
      db,
      new Date("2026-12-18T05:00:00Z"),
    );

    expect(result).toEqual({ updated: 1, host: "Ani-Mac.local" });
    expect(queries.some(q => q.sql.includes("INSERT INTO agent_quota_snapshots") && q.values[0] === 7)).toBe(true);
  });

  test("merges snapshots with cloud today tokens, re-evaluates window expiry, and sorts lowest remaining % first", async () => {
    const now = new Date("2026-12-18T05:00:00Z");
    const db = ((parts: TemplateStringsArray, ...values: unknown[]) => {
      const q = parts.join("?");
      if (q.includes("FROM agent_quota_snapshots")) {
        expect(values[0]).toBe(7);
        return Promise.resolve([
          {
            org_id: 7,
            host: "Mac",
            harness: "claude-code",
            label: "Claude Code",
            quota_supported: true,
            source: "claude-statusline",
            plan_type: "max",
            windows: [
              { id: "five_hour", label: "5-hour window", usedPercent: 24, remainingPercent: 76, windowMinutes: 300, resetsAt: "2026-12-18T07:00:00Z", expired: false },
              { id: "weekly", label: "Weekly limit", usedPercent: 42, remainingPercent: 58, windowMinutes: 10080, resetsAt: "2026-12-18T04:00:00Z", expired: false },
            ],
            today_tokens: 100_000,
            session_cost_usd: 0.9,
            observed_at: "2026-12-18T04:55:00Z",
          },
          {
            org_id: 7,
            host: "Mac",
            harness: "codex",
            label: "Codex",
            quota_supported: true,
            source: "codex-session-log",
            plan_type: "pro",
            windows: [
              { id: "weekly", label: "Weekly limit", usedPercent: 92, remainingPercent: 8, windowMinutes: 10080, resetsAt: "2026-12-21T00:00:00Z", expired: false },
            ],
            today_tokens: 50_000,
            session_cost_usd: null,
            observed_at: "2026-12-18T04:58:00Z",
          },
        ]);
      }
      if (q.includes("FROM token_usage_hourly")) {
        return Promise.resolve([
          { harness: "codex", tokens: "320000" },
          { harness: "antigravity", tokens: "1450000" },
        ]);
      }
      return Promise.resolve([]);
    }) as unknown as postgres.Sql;

    const overview = await getAgentUsageOverview(memberToken, {
      db,
      now,
      listConnectionsFn: async () => ({
        connections: [
          { harness: "antigravity", sourceLabel: "Antigravity", displayName: "Antigravity on Mac", status: "authorized", archivedAt: null, lastContactAt: "2026-12-18T04:59:00Z" } as any,
          { harness: "cursor", sourceLabel: "Cursor", displayName: "Cursor on Mac", status: "authorized", archivedAt: null, lastContactAt: "2026-12-18T04:30:00Z" } as any,
          { harness: "openclaw", sourceLabel: "OpenClaw", displayName: "Archived", status: "authorized", archivedAt: "2026-12-17T00:00:00Z", lastContactAt: null } as any,
        ],
        identities: [],
        more: false,
        limit: 200,
        checkedAt: now.toISOString(),
        recentWindowSeconds: 900,
      }),
    });

    expect(overview.agents.map(a => a.harness)).toEqual(["codex", "claude-code", "antigravity", "cursor"]);
    expect(overview.agents[0].todayTokens).toBe(320_000);
    // Recomputed expired status dynamically against `now`:
    expect(overview.agents[1].windows[0].expired).toBe(false);
    expect(overview.agents[1].windows[1].expired).toBe(true);
    expect(overview.agents[2].quotaSupported).toBe(false);
    expect(overview.agents[2].todayTokens).toBe(1_450_000);
    expect(overview.agents[3].quotaSupported).toBe(false);
    expect(overview.agents[3].todayTokens).toBeNull();
  });

  test("accepts antigravity-cli source with 4 quota windows", () => {
    const now = new Date("2026-12-21T04:15:00Z");
    const parsed = parseAgentUsageUpload(
      {
        host: "MacBook-Pro.local",
        agents: [
          {
            harness: "antigravity",
            label: "Antigravity",
            quotaSupported: true,
            source: "antigravity-cli",
            windows: [
              { id: "gemini-5h", label: "Gemini · 5h", usedPercent: 2.6, remainingPercent: 97.4, windowMinutes: 300, resetsAt: "2026-12-21T08:52:58Z" },
              { id: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 12.2, remainingPercent: 87.8, windowMinutes: 10080, resetsAt: "2026-12-24T08:50:39Z" },
              { id: "3p-5h", label: "Claude/GPT · 5h", usedPercent: 0, remainingPercent: 100, windowMinutes: 300 },
              { id: "3p-weekly", label: "Claude/GPT · Weekly", usedPercent: 0, remainingPercent: 100, windowMinutes: 10080 },
            ],
          },
        ],
      },
      now,
    );
    expect(parsed.agents).toHaveLength(1);
    expect(parsed.agents[0].source).toBe("antigravity-cli");
    expect(parsed.agents[0].quotaSupported).toBe(true);
    expect(parsed.agents[0].windows).toHaveLength(4);
    expect(parsed.agents[0].windows[0].id).toBe("gemini-5h");
    expect(parsed.agents[0].windows[0].remainingPercent).toBe(97.4);
  });

  test("sortAgentUsageItems puts active lowest-remaining agents before waiting quota-capable agents before token-only agents", () => {
    const sorted = sortAgentUsageItems([
      { harness: "cursor", label: "Cursor", host: null, quotaSupported: false, source: "none", planType: null, windows: [], todayTokens: 500, sessionCostUsd: null, observedAt: null },
      { harness: "claude-code", label: "Claude Code", host: "m", quotaSupported: true, source: "claude-statusline", planType: null, windows: [], todayTokens: null, sessionCostUsd: null, observedAt: null },
      { harness: "codex", label: "Codex", host: "m", quotaSupported: true, source: "codex-session-log", planType: null, windows: [{ id: "w", label: "W", usedPercent: 88, remainingPercent: 12, windowMinutes: 10080, resetsAt: null, expired: false }], todayTokens: null, sessionCostUsd: null, observedAt: null },
    ]);
    expect(sorted.map(i => i.harness)).toEqual(["codex", "claude-code", "cursor"]);
  });
});
