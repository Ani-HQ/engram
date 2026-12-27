import type postgres from "postgres";

export const REMOTE_HANDOFFS_SCHEMA_VERSION = 2026122702;

// Cross-machine session handoff queue. All patch, summary, and resume prompt
// fields are secret-redacted before persistence and expire after 24 hours.
export async function ensureRemoteHandoffsSchema(db: postgres.Sql): Promise<void> {
  await db`CREATE TABLE IF NOT EXISTS remote_handoffs (
    id text PRIMARY KEY CHECK (octet_length(id) BETWEEN 1 AND 128),
    org_id integer NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    owner_email text NOT NULL,
    source_host_id text NOT NULL CHECK (octet_length(source_host_id) BETWEEN 1 AND 128),
    target_host_id text NOT NULL CHECK (octet_length(target_host_id) BETWEEN 1 AND 128),
    source_session_id text,
    harness text NOT NULL CHECK (harness IN ('claude-code', 'codex', 'gemini-cli')),
    repo_name text CHECK (repo_name IS NULL OR octet_length(repo_name) BETWEEN 1 AND 256),
    repo_url text,
    git_branch text,
    git_head_sha text,
    git_patch text NOT NULL DEFAULT '' CHECK (octet_length(git_patch) <= 262144),
    context_summary text NOT NULL DEFAULT '' CHECK (octet_length(context_summary) <= 16384),
    resume_prompt text NOT NULL DEFAULT '' CHECK (octet_length(resume_prompt) <= 8192),
    status text NOT NULL CHECK (status IN ('pending', 'claimed', 'running', 'completed', 'failed', 'expired')),
    target_session_id text,
    error_message text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    claimed_at timestamptz,
    expires_at timestamptz NOT NULL
  )`;
  await db`CREATE INDEX IF NOT EXISTS remote_handoffs_target_status_idx ON remote_handoffs (org_id, target_host_id, status, expires_at)`;
  await db`CREATE INDEX IF NOT EXISTS remote_handoffs_org_owner_created_idx ON remote_handoffs (org_id, owner_email, created_at DESC)`;
}
