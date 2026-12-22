import type postgres from "postgres";

export const EXECUTION_ATTENTION_SCHEMA_VERSION = 2026122202;

// Execution permission tickets are central private control metadata. They never
// become memory-sharing approvals or public-profile receipts.
export async function ensureExecutionAttentionSchema(db: postgres.Sql) {
  await db`CREATE TABLE IF NOT EXISTS execution_runtimes (
    id text PRIMARY KEY,
    org_id int NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    product text NOT NULL CHECK (product IN ('claude-code','openclaw','codex','cursor','gemini-cli','devin')),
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
  await db`ALTER TABLE execution_runtimes DROP CONSTRAINT IF EXISTS execution_runtimes_product_check`;
  await db`ALTER TABLE execution_runtimes ADD CONSTRAINT execution_runtimes_product_check CHECK (product IN ('claude-code','openclaw','codex','cursor','gemini-cli','devin'))`;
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
    decision_option_id text,
    native_options jsonb,
    steering_note text,
    remember_rule boolean NOT NULL DEFAULT false,
    decided_by_email text,
    decided_at timestamptz,
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE(runtime_id, session_id, native_request_id)
  )`;
  await db`ALTER TABLE execution_requests ADD COLUMN IF NOT EXISTS steering_note text`;
  await db`ALTER TABLE execution_requests ADD COLUMN IF NOT EXISTS remember_rule boolean NOT NULL DEFAULT false`;
  await db`ALTER TABLE execution_requests ADD COLUMN IF NOT EXISTS native_options jsonb`;
  await db`ALTER TABLE execution_requests ADD COLUMN IF NOT EXISTS decision_option_id text`;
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
  await db`CREATE TABLE IF NOT EXISTS execution_steers (
    id text PRIMARY KEY,
    org_id int NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    runtime_id text NOT NULL REFERENCES execution_runtimes(id) ON DELETE CASCADE,
    session_id text,
    project text,
    note text NOT NULL,
    remember_rule boolean NOT NULL DEFAULT false,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','delivered','expired')),
    created_by_email text NOT NULL,
    delivered_at timestamptz,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`;
  await db`CREATE INDEX IF NOT EXISTS execution_steers_runtime_idx ON execution_steers(org_id, runtime_id, status, created_at ASC)`;
  await db`CREATE TABLE IF NOT EXISTS execution_push_config (
    id int PRIMARY KEY CHECK (id = 1),
    public_key text NOT NULL,
    private_jwk jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`;
  await db`CREATE TABLE IF NOT EXISTS execution_push_subscriptions (
    id text PRIMARY KEY,
    org_id int NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    reviewer_email text NOT NULL,
    reviewer_member_id bigint NOT NULL,
    endpoint text NOT NULL,
    endpoint_hash text NOT NULL,
    p256dh text NOT NULL,
    auth text NOT NULL,
    device_label text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_used_at timestamptz,
    UNIQUE(org_id, reviewer_email, endpoint_hash)
  )`;
  await db`CREATE INDEX IF NOT EXISTS execution_push_subscriptions_reviewer_idx ON execution_push_subscriptions(org_id, reviewer_email, created_at DESC)`;
  await db`CREATE TABLE IF NOT EXISTS execution_apns_devices (
    id text PRIMARY KEY,
    org_id int NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    reviewer_email text NOT NULL,
    reviewer_member_id bigint NOT NULL,
    device_token text NOT NULL,
    token_hash text NOT NULL,
    environment text NOT NULL CHECK (environment IN ('production', 'sandbox')),
    bundle_id text NOT NULL,
    device_label text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_used_at timestamptz,
    UNIQUE(org_id, reviewer_email, token_hash)
  )`;
  await db`CREATE INDEX IF NOT EXISTS execution_apns_devices_reviewer_idx ON execution_apns_devices(org_id, reviewer_email, created_at DESC)`;
}
