import type postgres from "postgres";

// Additive readiness marker for Phase 1A Cloud Interop Wedge:
// - /mcp/p/<profile> scoped connector profiles
// - Explicit POST consent nonces + live-editable connection scopes/compartments
// - Rotating OAuth refresh token family tracking
// - Durable handoff events & bounded autonomous wake-up triggers (hop-TTL <= 3)
export const CLOUD_INTEROP_SCHEMA_VERSION = 2026121001;

export async function ensureCloudInteropSchema(db: postgres.Sql): Promise<void> {
  // Profile & consent columns on existing OAuth tables.
  await db`ALTER TABLE oauth_requests ADD COLUMN IF NOT EXISTS profile_slug text`;
  await db`ALTER TABLE oauth_requests ADD COLUMN IF NOT EXISTS consent_nonce text`;
  await db`ALTER TABLE oauth_requests ADD COLUMN IF NOT EXISTS approved_at timestamptz`;

  await db`ALTER TABLE oauth_codes ADD COLUMN IF NOT EXISTS profile_slug text`;
  await db`ALTER TABLE oauth_codes ADD COLUMN IF NOT EXISTS connection_label text`;
  await db`ALTER TABLE oauth_codes ADD COLUMN IF NOT EXISTS spheres jsonb NOT NULL DEFAULT '["all"]'::jsonb`;

  await db`ALTER TABLE oauth_refresh_tokens ADD COLUMN IF NOT EXISTS profile_slug text`;
  await db`ALTER TABLE oauth_refresh_tokens ADD COLUMN IF NOT EXISTS family_id text`;
  await db`ALTER TABLE oauth_refresh_tokens ADD COLUMN IF NOT EXISTS replaced_by_hash text`;
  await db`CREATE INDEX IF NOT EXISTS oauth_refresh_tokens_family_idx ON oauth_refresh_tokens (org_id, family_id) WHERE family_id IS NOT NULL`;

  // Allow one person to maintain distinct /mcp/p/<profile> connections on the
  // same client_id inside one workspace without colliding on (org_id, email, client_id).
  await db`ALTER TABLE connection_lifecycle ADD COLUMN IF NOT EXISTS profile_slug text`;
  await db`DROP INDEX IF EXISTS connection_lifecycle_oauth_idx`;
  await db`
    CREATE UNIQUE INDEX IF NOT EXISTS connection_lifecycle_oauth_profile_idx
    ON connection_lifecycle(org_id, email, client_id, coalesce(profile_slug, ''))
    WHERE kind = 'oauth'`;

  // Live-editable connection scopes & compartment clearances (applied on every
  // request without forcing re-authorization).
  await db`
    CREATE TABLE IF NOT EXISTS connection_scopes (
      org_id        integer NOT NULL REFERENCES orgs(id),
      connection_id text NOT NULL,
      profile_slug  text,
      label         text,
      access_mode   text NOT NULL DEFAULT 'read_write' CHECK (access_mode IN ('read', 'read_write')),
      spheres       jsonb NOT NULL DEFAULT '["all"]'::jsonb,
      updated_by    text,
      updated_at    timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (org_id, connection_id)
    )`;

  // Optional named /mcp/p/<profile> presets for multi-connector chat accounts.
  await db`
    CREATE TABLE IF NOT EXISTS mcp_profiles (
      org_id      integer NOT NULL REFERENCES orgs(id),
      slug        text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
      label       text NOT NULL,
      access_mode text NOT NULL DEFAULT 'read_write' CHECK (access_mode IN ('read', 'read_write')),
      spheres     jsonb NOT NULL DEFAULT '["all"]'::jsonb,
      created_by  text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (org_id, slug)
    )`;

  // Durable handoff / workboard events backing MCP resource subscriptions and
  // bounded autonomous agent wake-ups.
  await db`
    CREATE TABLE IF NOT EXISTS handoff_events (
      id                text PRIMARY KEY,
      org_id            integer NOT NULL REFERENCES orgs(id),
      kind              text NOT NULL CHECK (kind IN ('checkpoint', 'handoff', 'action', 'blocker', 'completed')),
      task_id           text,
      checkpoint_id     text,
      lineage           text,
      actor             text NOT NULL,
      signal            text,
      sphere            text NOT NULL DEFAULT 'all',
      hop_count         integer NOT NULL DEFAULT 0 CHECK (hop_count >= 0 AND hop_count <= 16),
      parent_event_id   text,
      summary           text NOT NULL,
      payload           jsonb NOT NULL DEFAULT '{}'::jsonb,
      suppressed_reason text,
      created_at        timestamptz NOT NULL DEFAULT now()
    )`;
  await db`CREATE INDEX IF NOT EXISTS handoff_events_org_created_idx ON handoff_events (org_id, created_at DESC)`;
  await db`CREATE INDEX IF NOT EXISTS handoff_events_org_task_idx ON handoff_events (org_id, task_id, created_at DESC) WHERE task_id IS NOT NULL`;

  // Explicit per-target autonomous wake-up triggers (disabled by default;
  // hop-TTL hard-capped at 3 and bounded by per-task hourly rate cap).
  await db`
    CREATE TABLE IF NOT EXISTS handoff_triggers (
      id                  text PRIMARY KEY,
      org_id              integer NOT NULL REFERENCES orgs(id),
      name                text NOT NULL,
      target_kind         text NOT NULL CHECK (target_kind IN ('webhook', 'grok_bot', 'chatgpt_dots', 'mcp_subscription')),
      target_url          text,
      signing_secret_enc  text,
      signing_secret_hint text,
      enabled             boolean NOT NULL DEFAULT false,
      event_kinds         jsonb NOT NULL DEFAULT '["handoff"]'::jsonb,
      signal_filter       text,
      spheres             jsonb NOT NULL DEFAULT '["all"]'::jsonb,
      max_hops            integer NOT NULL DEFAULT 3 CHECK (max_hops >= 1 AND max_hops <= 3),
      rate_limit_per_hour integer NOT NULL DEFAULT 6 CHECK (rate_limit_per_hour >= 1 AND rate_limit_per_hour <= 30),
      created_by          text,
      created_at          timestamptz NOT NULL DEFAULT now(),
      updated_at          timestamptz NOT NULL DEFAULT now()
    )`;
  await db`CREATE INDEX IF NOT EXISTS handoff_triggers_org_enabled_idx ON handoff_triggers (org_id, enabled)`;

  // Durable delivery & loop-breaker suppression receipts.
  await db`
    CREATE TABLE IF NOT EXISTS handoff_deliveries (
      id                text PRIMARY KEY,
      org_id            integer NOT NULL REFERENCES orgs(id),
      trigger_id        text NOT NULL REFERENCES handoff_triggers(id) ON DELETE CASCADE,
      event_id          text NOT NULL REFERENCES handoff_events(id) ON DELETE CASCADE,
      task_id           text,
      status            text NOT NULL CHECK (status IN ('delivered', 'failed', 'suppressed')),
      suppressed_reason text,
      http_status       integer,
      hop_count         integer NOT NULL DEFAULT 0,
      attempted_at      timestamptz NOT NULL DEFAULT now()
    )`;
  await db`CREATE INDEX IF NOT EXISTS handoff_deliveries_rate_idx ON handoff_deliveries (org_id, trigger_id, task_id, attempted_at DESC)`;
  await db`CREATE INDEX IF NOT EXISTS handoff_deliveries_org_recent_idx ON handoff_deliveries (org_id, attempted_at DESC)`;
}
