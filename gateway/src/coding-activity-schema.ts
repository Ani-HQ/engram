import type postgres from "postgres";

// Independent additive marker: older gateway revisions remain rollback-safe.
export const CODING_ACTIVITY_SCHEMA_VERSION = 2026120401;

export async function ensureCodingActivitySchema(db: postgres.Sql): Promise<void> {
  await db`CREATE TABLE IF NOT EXISTS coding_activity_sessions (
    org_id integer NOT NULL REFERENCES orgs(id),
    agent text NOT NULL CHECK (octet_length(agent) BETWEEN 1 AND 1024),
    harness text NOT NULL CHECK (harness IN ('claude-code', 'codex')),
    session_hash text NOT NULL CHECK (session_hash ~ '^[a-f0-9]{64}$'),
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, agent, harness, session_hash)
  )`;
  await db`CREATE INDEX IF NOT EXISTS coding_activity_sessions_recent_idx ON coding_activity_sessions (org_id, agent, first_seen_at)`;
  await db`CREATE TABLE IF NOT EXISTS coding_activity_daily (
    org_id integer NOT NULL REFERENCES orgs(id),
    agent text NOT NULL CHECK (octet_length(agent) BETWEEN 1 AND 1024),
    harness text NOT NULL CHECK (harness IN ('claude-code', 'codex')),
    format text NOT NULL CHECK (format IN ('native-items', 'tool-calls')),
    session_hash text NOT NULL CHECK (session_hash ~ '^[a-f0-9]{64}$'),
    day date NOT NULL,
    edits bigint NOT NULL DEFAULT 0 CHECK (edits BETWEEN 0 AND 1000000000),
    commands bigint NOT NULL DEFAULT 0 CHECK (commands BETWEEN 0 AND 1000000000),
    reads bigint NOT NULL DEFAULT 0 CHECK (reads BETWEEN 0 AND 1000000000),
    searches bigint NOT NULL DEFAULT 0 CHECK (searches BETWEEN 0 AND 1000000000),
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, agent, harness, session_hash, format, day),
    CHECK (harness = 'codex' OR format = 'tool-calls')
  )`;
  await db`CREATE INDEX IF NOT EXISTS coding_activity_daily_org_day_idx ON coding_activity_daily (org_id, day)`;
}
