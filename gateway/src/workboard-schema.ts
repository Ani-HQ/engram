import type postgres from "postgres";

// Tenant-scoped storage for Phase 2:
// - Logical sphere, immutable provenance, and quarantine status on memory_entries (D1, D2, D3)
// - Field-level Causal CRDT + MV-Register work_canvases + idempotent op log + team promotions (D5, D6, D7)
export async function migrateWorkboardTables(client: postgres.Sql): Promise<void> {
  await client`ALTER TABLE memory_entries ADD COLUMN IF NOT EXISTS sphere text NOT NULL DEFAULT 'general'`;
  await client`ALTER TABLE memory_entries ADD COLUMN IF NOT EXISTS provenance jsonb NOT NULL DEFAULT '{}'::jsonb`;
  await client`ALTER TABLE memory_entries ADD COLUMN IF NOT EXISTS quarantine_state text NOT NULL DEFAULT 'clear'`;
  await client`CREATE INDEX IF NOT EXISTS memory_entries_sphere_idx ON memory_entries (sphere, status, recorded_at DESC)`;

  await client`
    CREATE TABLE IF NOT EXISTS work_canvases (
      id                   text PRIMARY KEY,
      org_id               integer NOT NULL,
      task_id              text,
      title                text NOT NULL,
      project              text,
      sphere               text NOT NULL DEFAULT 'work',
      status               text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'deleted')),
      crdt_state           jsonb NOT NULL,
      promoted_from_org    integer,
      promoted_from_canvas text,
      created_by           text NOT NULL,
      created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
      updated_at           timestamptz NOT NULL DEFAULT clock_timestamp()
    )`;
  await client`CREATE INDEX IF NOT EXISTS work_canvases_org_status_idx ON work_canvases (org_id, status, updated_at DESC)`;
  await client`CREATE INDEX IF NOT EXISTS work_canvases_org_sphere_idx ON work_canvases (org_id, sphere, updated_at DESC)`;

  await client`
    CREATE TABLE IF NOT EXISTS work_canvas_ops (
      id         text PRIMARY KEY,
      org_id     integer NOT NULL,
      canvas_id  text NOT NULL REFERENCES work_canvases(id) ON DELETE CASCADE,
      actor      text NOT NULL,
      request_id text NOT NULL,
      clock      jsonb NOT NULL,
      patch      jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (org_id, actor, request_id)
    )`;

  await client`
    CREATE TABLE IF NOT EXISTS work_canvas_promotions (
      id               text PRIMARY KEY,
      source_org       integer NOT NULL,
      source_canvas_id text NOT NULL,
      target_org       integer NOT NULL,
      target_canvas_id text NOT NULL,
      selected_facets  jsonb NOT NULL,
      include_plan     boolean NOT NULL DEFAULT true,
      promoted_by      text NOT NULL,
      promoted_at      timestamptz NOT NULL DEFAULT clock_timestamp()
    )`;
}
