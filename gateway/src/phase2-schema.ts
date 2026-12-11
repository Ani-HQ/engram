import type postgres from "postgres";

// Additive readiness marker for Phase 2:
// - Workspace logical spheres / compartments (ADR D2)
// - Confirmed NL -> Symbolic IR scoping policies with 1:1 toggle parity (ADR D4)
// - Split-conformal calibration feedback from Approvals (ADR D1, D4)
// - Hashed soft session-taint ledger (ADR D3)
export const PHASE2_SCHEMA_VERSION = 2026121101;

export async function ensurePhase2Schema(db: postgres.Sql): Promise<void> {
  await db`
    CREATE TABLE IF NOT EXISTS workspace_spheres (
      org_id      integer NOT NULL REFERENCES orgs(id),
      slug        text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9:_-]{0,47}$'),
      label       text NOT NULL,
      sensitivity text NOT NULL DEFAULT 'standard' CHECK (sensitivity IN ('restricted', 'standard', 'shared')),
      parent_slug text,
      created_by  text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (org_id, slug)
    )`;

  await db`
    CREATE TABLE IF NOT EXISTS scoping_policies (
      id               text PRIMARY KEY,
      org_id           integer NOT NULL REFERENCES orgs(id),
      name             text NOT NULL,
      source_nl        text,
      back_translation text NOT NULL,
      ir               jsonb NOT NULL,
      enabled          boolean NOT NULL DEFAULT true,
      confirmed_by     text NOT NULL,
      created_at       timestamptz NOT NULL DEFAULT now(),
      updated_at       timestamptz NOT NULL DEFAULT now()
    )`;
  await db`CREATE INDEX IF NOT EXISTS scoping_policies_org_enabled_idx ON scoping_policies (org_id, enabled)`;

  await db`
    CREATE TABLE IF NOT EXISTS conformal_calibration (
      id               bigserial PRIMARY KEY,
      org_id           integer NOT NULL REFERENCES orgs(id),
      predicted_sphere text NOT NULL,
      true_sphere      text NOT NULL,
      nonconformity    double precision NOT NULL CHECK (nonconformity >= 0 AND nonconformity <= 1),
      tainted          boolean NOT NULL DEFAULT false,
      recorded_at      timestamptz NOT NULL DEFAULT now()
    )`;
  await db`CREATE INDEX IF NOT EXISTS conformal_calibration_org_idx ON conformal_calibration (org_id, recorded_at DESC)`;

  await db`
    CREATE TABLE IF NOT EXISTS session_taint_ledger (
      org_id         integer NOT NULL REFERENCES orgs(id),
      session_key    text NOT NULL,
      actor          text NOT NULL,
      read_spheres   jsonb NOT NULL DEFAULT '[]'::jsonb,
      shingle_hashes jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_at     timestamptz NOT NULL DEFAULT now(),
      expires_at     timestamptz NOT NULL,
      PRIMARY KEY (org_id, session_key)
    )`;
  await db`CREATE INDEX IF NOT EXISTS session_taint_ledger_exp_idx ON session_taint_ledger (org_id, expires_at)`;
}
