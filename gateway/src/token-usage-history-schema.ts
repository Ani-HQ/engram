import type postgres from "postgres";

// Separate additive marker; predecessor token/window schemas remain rollback-safe.
export const TOKEN_USAGE_HISTORY_SCHEMA_VERSION = 2026120601;
export async function ensureTokenUsageHistorySchema(db: postgres.Sql): Promise<void> {
  await db`CREATE TABLE IF NOT EXISTS token_usage_history_daily (
    org_id integer NOT NULL REFERENCES orgs(id),
    agent text NOT NULL CHECK (octet_length(agent) BETWEEN 1 AND 1024),
    harness text NOT NULL CHECK (harness ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
    session_hash text NOT NULL CHECK (session_hash ~ '^[a-f0-9]{64}$'),
    day date NOT NULL,
    input bigint NOT NULL CHECK (input BETWEEN 0 AND 1000000000000),
    output bigint NOT NULL CHECK (output BETWEEN 0 AND 1000000000000),
    cache_read bigint NOT NULL CHECK (cache_read BETWEEN 0 AND 1000000000000),
    cache_write bigint NOT NULL CHECK (cache_write BETWEEN 0 AND 1000000000000),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, agent, harness, session_hash, day)
  )`;
  await db`CREATE INDEX IF NOT EXISTS token_usage_history_daily_org_day_idx ON token_usage_history_daily (org_id, day)`;
}
