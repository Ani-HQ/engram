import type postgres from "postgres";

export const REMOTE_DEVICES_SCHEMA_VERSION = 2026122301;

// Postgres is a display and revocation mirror only. The host daemon (engramd)
// owns trust enrollment and capability grants. Live streams, pairing secrets
// and plaintext pairing codes never belong in these tables.
export async function ensureRemoteDevicesSchema(db: postgres.Sql): Promise<void> {
  await db`CREATE TABLE IF NOT EXISTS remote_paired_devices (
    id text PRIMARY KEY CHECK (octet_length(id) BETWEEN 1 AND 256),
    org_id integer NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    user_email text,
    label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 160),
    kind text NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 40),
    display_profile text NOT NULL CHECK (display_profile IN ('RichMobile', 'Epaper296x128')),
    sig_alg text NOT NULL CHECK (sig_alg IN ('Ed25519', 'EcdsaP256')),
    verify_key_hex text NOT NULL,
    x25519_pub_hex text NOT NULL CHECK (x25519_pub_hex ~ '^[0-9a-f]{64}$'),
    host_id text NOT NULL CHECK (octet_length(host_id) BETWEEN 1 AND 256),
    caps_mask integer NOT NULL DEFAULT 7 CHECK (caps_mask BETWEEN 0 AND 65535),
    routing_id_hash text CHECK (routing_id_hash ~ '^[0-9a-f]{64}$'),
    host_bound_email text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamptz,
    last_seen_at timestamptz,
    CHECK (
      (sig_alg = 'Ed25519' AND verify_key_hex ~ '^[0-9a-f]{64}$') OR
      (sig_alg = 'EcdsaP256' AND verify_key_hex ~ '^(0[23][0-9a-f]{64}|04[0-9a-f]{128})$')
    )
  )`;
  await db`ALTER TABLE remote_paired_devices ADD COLUMN IF NOT EXISTS routing_id_hash text CHECK (routing_id_hash ~ '^[0-9a-f]{64}$')`;
  await db`ALTER TABLE remote_paired_devices ADD COLUMN IF NOT EXISTS host_bound_email text`;
  await db`CREATE INDEX IF NOT EXISTS remote_paired_devices_org_idx ON remote_paired_devices (org_id, created_at DESC)`;
  await db`CREATE UNIQUE INDEX IF NOT EXISTS remote_paired_devices_active_x25519_idx ON remote_paired_devices (org_id, host_id, x25519_pub_hex) WHERE revoked_at IS NULL`;

  await db`CREATE TABLE IF NOT EXISTS remote_pairing_sessions (
    id text PRIMARY KEY,
    org_id integer NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    host_id text NOT NULL CHECK (octet_length(host_id) BETWEEN 1 AND 256),
    pairing_code_hash text NOT NULL CHECK (pairing_code_hash ~ '^[0-9a-f]{64}$'),
    host_ed25519_pub_hex text NOT NULL CHECK (host_ed25519_pub_hex ~ '^[0-9a-f]{64}$'),
    host_x25519_pub_hex text NOT NULL CHECK (host_x25519_pub_hex ~ '^[0-9a-f]{64}$'),
    relay_url text CHECK (char_length(relay_url) BETWEEN 1 AND 2048),
    lan_url text CHECK (char_length(lan_url) BETWEEN 1 AND 2048),
    created_by_email text,
    expires_at timestamptz NOT NULL,
    redeemed_at timestamptz,
    redeemed_device_id text,
    claim_secret_hash text CHECK (claim_secret_hash ~ '^[0-9a-f]{64}$'),
    host_approved_at timestamptz,
    session_exchanged_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (org_id, pairing_code_hash)
  )`;
  await db`ALTER TABLE remote_pairing_sessions ADD COLUMN IF NOT EXISTS redeemed_device_id text`;
  await db`ALTER TABLE remote_pairing_sessions ADD COLUMN IF NOT EXISTS claim_secret_hash text CHECK (claim_secret_hash ~ '^[0-9a-f]{64}$')`;
  await db`ALTER TABLE remote_pairing_sessions ADD COLUMN IF NOT EXISTS host_approved_at timestamptz`;
  await db`ALTER TABLE remote_pairing_sessions ADD COLUMN IF NOT EXISTS session_exchanged_at timestamptz`;
  await db`CREATE INDEX IF NOT EXISTS remote_pairing_sessions_expiry_idx ON remote_pairing_sessions (org_id, expires_at)`;
  await db`CREATE INDEX IF NOT EXISTS remote_pairing_sessions_code_hash_idx ON remote_pairing_sessions (pairing_code_hash) WHERE redeemed_at IS NULL`;
}
