import type postgres from "postgres";

// Keep the deployed base contract stable for cold starts and traffic rollback.
export const EXECUTION_ATTENTION_SCHEMA_VERSION = 2026112901;
export const EXECUTION_COMMAND_GATE_SCHEMA_VERSION = 2026112902;

// Execution permission tickets are central private control metadata. They never
// become memory-sharing approvals or public-profile receipts.
export async function ensureExecutionAttentionSchema(db: postgres.Sql) {
  await db`CREATE TABLE IF NOT EXISTS execution_runtimes (
    id text PRIMARY KEY,
    org_id int NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    product text NOT NULL CONSTRAINT execution_runtimes_product_v2_check CHECK (product IN ('claude-code','openclaw','codex','antigravity')),
    host text NOT NULL,
    profile text NOT NULL,
    mode text NOT NULL,
    reviewer_email text NOT NULL,
    reviewer_member_id bigint NOT NULL,
    pairing_hash text UNIQUE,
    pairing_expires_at timestamptz,
    secret_hash text UNIQUE,
    paired_at timestamptz,
    last_seen_at timestamptz,
    capable boolean NOT NULL DEFAULT false,
    version text,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`;
  // Widen the provisioner-owned v1 constraint atomically. Existing pairings,
  // credentials, reviewer bindings and request history remain untouched.
  await db`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'execution_runtimes'::regclass AND conname = 'execution_runtimes_product_v2_check') THEN
      ALTER TABLE execution_runtimes DROP CONSTRAINT IF EXISTS execution_runtimes_product_check;
      ALTER TABLE execution_runtimes ADD CONSTRAINT execution_runtimes_product_v2_check CHECK (product IN ('claude-code','openclaw','codex','antigravity'));
    END IF;
  END $$`;
  await db`CREATE INDEX IF NOT EXISTS execution_runtimes_org_idx ON execution_runtimes(org_id, created_at DESC)`;
  await db`CREATE TABLE IF NOT EXISTS execution_requests (
    id text PRIMARY KEY,
    org_id int NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    runtime_id text NOT NULL REFERENCES execution_runtimes(id),
    native_request_id text NOT NULL,
    session_id text NOT NULL,
    fingerprint text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('permission','question','blocked','failed')),
    title text NOT NULL,
    summary text NOT NULL,
    reason text,
    project text,
    task_id text,
    run_id text,
    operation jsonb NOT NULL,
    operation_digest text NOT NULL CHECK (operation_digest ~ '^[a-f0-9]{64}$'),
    scope_redacted boolean NOT NULL DEFAULT false,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','decision_queued','decision_returned','acknowledged','started','completed','denied','expired','cancelled','answered_elsewhere','response_window_ended')),
    decision text CHECK (decision IN ('approve','deny')),
    decision_id text,
    decided_by_email text,
    decided_at timestamptz,
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(runtime_id, session_id, native_request_id)
  )`;
  await db`CREATE INDEX IF NOT EXISTS execution_requests_org_idx ON execution_requests(org_id, updated_at DESC)`;
  await db`CREATE INDEX IF NOT EXISTS execution_requests_task_idx ON execution_requests(org_id, task_id)`;
  await db`CREATE TABLE IF NOT EXISTS execution_request_events (
    id bigserial PRIMARY KEY,
    org_id int NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    request_id text NOT NULL REFERENCES execution_requests(id),
    type text NOT NULL,
    detail text NOT NULL,
    actor text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`;
  await db`CREATE INDEX IF NOT EXISTS execution_request_events_request_idx ON execution_request_events(org_id, request_id, id)`;
}
