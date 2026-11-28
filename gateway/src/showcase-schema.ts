// Retain the predecessor marker so existing runtime revisions can cold-start
// after this additive migration or a traffic rollback.
export const SHOWCASE_SCHEMA_VERSION = 2026102501;
// Layout and highlights are explicit owner-written presentation fields.
export const PROFILE_PRESENTATION_SCHEMA_VERSION = 2026102502;

// Owner-uploaded normalized PNGs use a separate additive readiness marker.
export const PROFILE_PHOTO_SCHEMA_VERSION = 2026102602;

import type postgres from "postgres";
export const SHOWCASE_SCOPE_SCHEMA_VERSION = 2026112801;

export async function ensureShowcaseScopeSchema(db: postgres.Sql): Promise<void> {
  // Each workspace keeps its own profile and public address. A personal owner
  // may explicitly include their attributable activity from selected teams.
  await db`ALTER TABLE action_profiles ADD COLUMN IF NOT EXISTS source_teams jsonb NOT NULL DEFAULT '[]'::jsonb`;
  await db`ALTER TABLE action_profiles ADD COLUMN IF NOT EXISTS source_owner_email text`;
  await db`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'action_profiles_sources_valid' AND conrelid = 'action_profiles'::regclass) THEN
      ALTER TABLE action_profiles ADD CONSTRAINT action_profiles_sources_valid
        CHECK (jsonb_typeof(source_teams) = 'array' AND jsonb_array_length(source_teams) <= 16);
    END IF;
  END $$`;
}
