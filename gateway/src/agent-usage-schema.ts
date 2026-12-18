import type postgres from "postgres";

export const AGENT_QUOTA_SCHEMA_VERSION = 2026121801;

// Additive per-workspace agent quota and today-usage snapshots reported by the
// local companion hub from documented CLI interfaces (Codex session logs, Claude statusLine).
export async function ensureAgentUsageSchema(db: postgres.Sql): Promise<void> {
  await db`CREATE TABLE IF NOT EXISTS agent_quota_snapshots (
    org_id integer NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    host text NOT NULL CHECK (octet_length(host) BETWEEN 1 AND 160),
    harness text NOT NULL CHECK (harness ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
    label text NOT NULL CHECK (octet_length(label) BETWEEN 1 AND 80),
    quota_supported boolean NOT NULL DEFAULT false,
    source text NOT NULL DEFAULT 'none' CHECK (source IN ('codex-session-log','claude-statusline','none')),
    plan_type text CHECK (plan_type IS NULL OR octet_length(plan_type) <= 40),
    windows jsonb NOT NULL DEFAULT '[]'::jsonb,
    today_tokens bigint CHECK (today_tokens IS NULL OR (today_tokens >= 0 AND today_tokens <= 1000000000000)),
    session_cost_usd double precision CHECK (session_cost_usd IS NULL OR (session_cost_usd >= 0 AND session_cost_usd <= 100000)),
    observed_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (org_id, host, harness)
  )`;
  await db`CREATE INDEX IF NOT EXISTS agent_quota_snapshots_org_idx ON agent_quota_snapshots(org_id, updated_at DESC)`;
}
