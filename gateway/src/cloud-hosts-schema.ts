import type postgres from "postgres";

export const CLOUD_HOSTS_SCHEMA_VERSION = 2026122701;

// Metadata-only registry for cloud computers and SSH/remote fleet hosts.
// Credentials, SSH keys, bearer tokens, and pairing secrets are never stored here.
export async function ensureCloudHostsSchema(db: postgres.Sql): Promise<void> {
  await db`CREATE TABLE IF NOT EXISTS cloud_hosts (
    id text PRIMARY KEY CHECK (octet_length(id) BETWEEN 1 AND 128),
    org_id integer NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    owner_email text NOT NULL,
    label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
    provider text NOT NULL CHECK (provider IN ('cloudrun', 'ssh_host', 'mac', 'linux')),
    region text NOT NULL DEFAULT 'us-central1',
    status text NOT NULL CHECK (status IN ('provisioning', 'running', 'sleeping', 'stopped', 'error')),
    relay_host_id text,
    repo_url text,
    idle_timeout_sec integer NOT NULL DEFAULT 1800 CHECK (idle_timeout_sec BETWEEN 300 AND 86400),
    last_active_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    terminated_at timestamptz
  )`;
  await db`CREATE INDEX IF NOT EXISTS cloud_hosts_org_created_idx ON cloud_hosts (org_id, created_at DESC)`;
  await db`CREATE INDEX IF NOT EXISTS cloud_hosts_org_owner_active_idx ON cloud_hosts (org_id, owner_email) WHERE terminated_at IS NULL`;
}
