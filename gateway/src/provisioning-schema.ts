import type postgres from "postgres";
import { EXECUTION_ATTENTION_SCHEMA_VERSION } from "./execution-attention-schema";
import { AGENT_QUOTA_SCHEMA_VERSION } from "./agent-usage-schema";
import { CLOUD_INTEROP_SCHEMA_VERSION } from "./cloud-interop-schema";
import { PHASE2_SCHEMA_VERSION } from "./phase2-schema";
import { REMOTE_DEVICES_SCHEMA_VERSION } from "./remote-devices-schema";
import { CLOUD_HOSTS_SCHEMA_VERSION } from "./cloud-hosts-schema";
import { REMOTE_HANDOFFS_SCHEMA_VERSION } from "./remote-handoffs-schema";
import { BILLING_SCHEMA_VERSION } from "./billing-schema";
import { HOSTED_SIGNUP_SCHEMA_VERSION, SIGNUP_ACCESS_SCHEMA_VERSION } from "./signup-invites-schema";
import { MAIL_SERIES_SCHEMA_VERSION } from "./mail-series-schema";
import { JEV_SCHEMA_VERSION } from "./jev-schema";
import { PROFILE_PHOTO_SCHEMA_VERSION, PROFILE_PRESENTATION_SCHEMA_VERSION, SHOWCASE_SCHEMA_VERSION, SHOWCASE_SCOPE_SCHEMA_VERSION } from "./showcase-schema";
import { CONTEXT_SHARING_SCHEMA_VERSION } from "./context-sharing-schema";
import { CONNECTIONS_SCHEMA_VERSION } from "./connections-schema";
import { MEMORY_USAGE_SCHEMA_VERSION } from "./memory-usage-schema";
import { CONNECTION_CLIENT_SCHEMA_VERSION } from "./connection-client-schema";
import { AGENT_IDENTITY_SCHEMA_VERSION } from "./agent-identity-schema";
import { WORKSPACE_ACCESS_SCHEMA_VERSION } from "./workspace-access-schema";
import { SHARE_RULE_EXPIRY_SCHEMA_VERSION } from "./share-rule-expiry-schema";
import { TOKEN_USAGE_SCHEMA_VERSION, TOKEN_USAGE_WINDOW_SCHEMA_VERSION } from "./token-usage-schema";
import { CODING_ACTIVITY_SCHEMA_VERSION } from "./coding-activity-schema";
import { TOKEN_USAGE_HISTORY_SCHEMA_VERSION } from "./token-usage-history-schema";

export const GATEWAY_SCHEMA_VERSION = 2026102202;
export const ACTIVITY_SCHEMA_VERSION = 2026102301;
export const LOGIN_CODE_SCHEMA_VERSION = 2026122301;
export const ACTION_LIFECYCLE_INDEX_SCHEMA_VERSION = 2026122401;
export async function ensureProvisioningSchema(db: postgres.Sql): Promise<void> {
  await db`CREATE TABLE IF NOT EXISTS engram_schema_state (id boolean PRIMARY KEY DEFAULT true CHECK (id), version integer NOT NULL)`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS activity_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS billing_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS signup_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS signup_access_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS mail_series_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS jev_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS showcase_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS profile_presentation_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS profile_photo_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS context_sharing_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS connections_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS memory_usage_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS client_identity_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS agent_identity_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS workspace_access_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS share_rule_expiry_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS token_usage_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS token_usage_window_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS coding_activity_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS token_usage_history_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS showcase_scope_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS execution_attention_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS agent_quota_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS cloud_interop_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS phase2_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS remote_devices_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS cloud_hosts_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS remote_handoffs_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS login_code_version integer`;
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS action_lifecycle_index_version integer`;
  // Stable cutover timestamp: post-feature upstream success is not proof that
  // context passed the final delivery budget. Repeated migrations preserve it.
  await db`ALTER TABLE engram_schema_state ADD COLUMN IF NOT EXISTS memory_usage_started_at timestamptz NOT NULL DEFAULT now()`;
  await db`ALTER TABLE orgs ADD COLUMN IF NOT EXISTS provisioning_status text NOT NULL DEFAULT 'pending'`;
  await db`ALTER TABLE orgs ADD COLUMN IF NOT EXISTS provisioned_at timestamptz`;
  await db`ALTER TABLE orgs ADD COLUMN IF NOT EXISTS provisioning_attempts integer NOT NULL DEFAULT 0`;
  await db`ALTER TABLE orgs ADD COLUMN IF NOT EXISTS provisioning_lease_until timestamptz`;
  await db`ALTER TABLE orgs ADD COLUMN IF NOT EXISTS provisioning_lease_token uuid`;
  await db`ALTER TABLE orgs ADD COLUMN IF NOT EXISTS provisioning_retry_at timestamptz`;
  await db`ALTER TABLE orgs ADD COLUMN IF NOT EXISTS provisioning_error_code text`;
  await db`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orgs_provisioning_status_valid') THEN
        ALTER TABLE orgs ADD CONSTRAINT orgs_provisioning_status_valid
          CHECK (provisioning_status IN ('pending', 'provisioning', 'ready', 'failed'));
      END IF;
    END $$`;
  await db`CREATE INDEX IF NOT EXISTS orgs_provisioning_idx ON orgs (provisioning_status, provisioning_retry_at)`;
}

export async function markSchemaReady(db: postgres.Sql): Promise<void> {
  await db`INSERT INTO engram_schema_state (id, version, activity_version, billing_version, signup_version, signup_access_version, mail_series_version, jev_version, showcase_version, profile_presentation_version, profile_photo_version, context_sharing_version, connections_version, memory_usage_version, client_identity_version, agent_identity_version, workspace_access_version, share_rule_expiry_version, token_usage_version, token_usage_window_version, coding_activity_version, token_usage_history_version, showcase_scope_version, execution_attention_version, agent_quota_version, cloud_interop_version, phase2_version, remote_devices_version, cloud_hosts_version, remote_handoffs_version, login_code_version, action_lifecycle_index_version) VALUES (true, ${GATEWAY_SCHEMA_VERSION}, ${ACTIVITY_SCHEMA_VERSION}, ${BILLING_SCHEMA_VERSION}, ${HOSTED_SIGNUP_SCHEMA_VERSION}, ${SIGNUP_ACCESS_SCHEMA_VERSION}, ${MAIL_SERIES_SCHEMA_VERSION}, ${JEV_SCHEMA_VERSION}, ${SHOWCASE_SCHEMA_VERSION}, ${PROFILE_PRESENTATION_SCHEMA_VERSION}, ${PROFILE_PHOTO_SCHEMA_VERSION}, ${CONTEXT_SHARING_SCHEMA_VERSION}, ${CONNECTIONS_SCHEMA_VERSION}, ${MEMORY_USAGE_SCHEMA_VERSION}, ${CONNECTION_CLIENT_SCHEMA_VERSION}, ${AGENT_IDENTITY_SCHEMA_VERSION}, ${WORKSPACE_ACCESS_SCHEMA_VERSION}, ${SHARE_RULE_EXPIRY_SCHEMA_VERSION}, ${TOKEN_USAGE_SCHEMA_VERSION}, ${TOKEN_USAGE_WINDOW_SCHEMA_VERSION}, ${CODING_ACTIVITY_SCHEMA_VERSION}, ${TOKEN_USAGE_HISTORY_SCHEMA_VERSION}, ${SHOWCASE_SCOPE_SCHEMA_VERSION}, ${EXECUTION_ATTENTION_SCHEMA_VERSION}, ${AGENT_QUOTA_SCHEMA_VERSION}, ${CLOUD_INTEROP_SCHEMA_VERSION}, ${PHASE2_SCHEMA_VERSION}, ${REMOTE_DEVICES_SCHEMA_VERSION}, ${CLOUD_HOSTS_SCHEMA_VERSION}, ${REMOTE_HANDOFFS_SCHEMA_VERSION}, ${LOGIN_CODE_SCHEMA_VERSION}, ${ACTION_LIFECYCLE_INDEX_SCHEMA_VERSION}) ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, activity_version = EXCLUDED.activity_version, billing_version = EXCLUDED.billing_version, signup_version = EXCLUDED.signup_version, signup_access_version = EXCLUDED.signup_access_version, mail_series_version = EXCLUDED.mail_series_version, jev_version = EXCLUDED.jev_version, showcase_version = EXCLUDED.showcase_version, profile_presentation_version = EXCLUDED.profile_presentation_version, profile_photo_version = EXCLUDED.profile_photo_version, context_sharing_version = EXCLUDED.context_sharing_version, connections_version = EXCLUDED.connections_version, memory_usage_version = EXCLUDED.memory_usage_version, client_identity_version = EXCLUDED.client_identity_version, agent_identity_version = EXCLUDED.agent_identity_version, workspace_access_version = EXCLUDED.workspace_access_version, share_rule_expiry_version = EXCLUDED.share_rule_expiry_version, token_usage_version = EXCLUDED.token_usage_version, token_usage_window_version = EXCLUDED.token_usage_window_version, coding_activity_version = EXCLUDED.coding_activity_version, token_usage_history_version = EXCLUDED.token_usage_history_version, showcase_scope_version = EXCLUDED.showcase_scope_version, execution_attention_version = EXCLUDED.execution_attention_version, agent_quota_version = EXCLUDED.agent_quota_version, cloud_interop_version = EXCLUDED.cloud_interop_version, phase2_version = EXCLUDED.phase2_version, remote_devices_version = EXCLUDED.remote_devices_version, cloud_hosts_version = EXCLUDED.cloud_hosts_version, remote_handoffs_version = EXCLUDED.remote_handoffs_version, login_code_version = EXCLUDED.login_code_version, action_lifecycle_index_version = EXCLUDED.action_lifecycle_index_version`;
}

function versionsMatch(row: any): boolean {
  return Boolean(row)
    && row.version === GATEWAY_SCHEMA_VERSION
    && row.activity_version === ACTIVITY_SCHEMA_VERSION
    && row.billing_version === BILLING_SCHEMA_VERSION
    && row.signup_version === HOSTED_SIGNUP_SCHEMA_VERSION
    && row.signup_access_version === SIGNUP_ACCESS_SCHEMA_VERSION
    && row.mail_series_version === MAIL_SERIES_SCHEMA_VERSION
    && row.jev_version === JEV_SCHEMA_VERSION
    && row.showcase_version === SHOWCASE_SCHEMA_VERSION
    && row.profile_presentation_version === PROFILE_PRESENTATION_SCHEMA_VERSION
    && row.profile_photo_version === PROFILE_PHOTO_SCHEMA_VERSION
    && row.context_sharing_version === CONTEXT_SHARING_SCHEMA_VERSION
    && row.connections_version === CONNECTIONS_SCHEMA_VERSION
    && row.memory_usage_version === MEMORY_USAGE_SCHEMA_VERSION
    && row.client_identity_version === CONNECTION_CLIENT_SCHEMA_VERSION
    && row.agent_identity_version === AGENT_IDENTITY_SCHEMA_VERSION
    && row.workspace_access_version === WORKSPACE_ACCESS_SCHEMA_VERSION
    && row.share_rule_expiry_version === SHARE_RULE_EXPIRY_SCHEMA_VERSION
    && row.token_usage_version === TOKEN_USAGE_SCHEMA_VERSION
    && row.token_usage_window_version === TOKEN_USAGE_WINDOW_SCHEMA_VERSION
    && row.coding_activity_version === CODING_ACTIVITY_SCHEMA_VERSION
    && row.token_usage_history_version === TOKEN_USAGE_HISTORY_SCHEMA_VERSION
    && row.showcase_scope_version === SHOWCASE_SCOPE_SCHEMA_VERSION
    && row.execution_attention_version === EXECUTION_ATTENTION_SCHEMA_VERSION
    && row.agent_quota_version === AGENT_QUOTA_SCHEMA_VERSION
    && row.cloud_interop_version === CLOUD_INTEROP_SCHEMA_VERSION
    && row.phase2_version === PHASE2_SCHEMA_VERSION
    && row.remote_devices_version === REMOTE_DEVICES_SCHEMA_VERSION
    && row.cloud_hosts_version === CLOUD_HOSTS_SCHEMA_VERSION
    && row.remote_handoffs_version === REMOTE_HANDOFFS_SCHEMA_VERSION
    && row.login_code_version === LOGIN_CODE_SCHEMA_VERSION
    && row.action_lifecycle_index_version === ACTION_LIFECYCLE_INDEX_SCHEMA_VERSION;
}

export async function isSchemaCurrent(db: postgres.Sql): Promise<boolean> {
  try {
    const rows = await db`
      SELECT version, activity_version, billing_version, signup_version, signup_access_version, mail_series_version, jev_version, showcase_version, profile_presentation_version, profile_photo_version, context_sharing_version, connections_version, memory_usage_version, client_identity_version, agent_identity_version, workspace_access_version, share_rule_expiry_version, token_usage_version, token_usage_window_version, coding_activity_version, token_usage_history_version, showcase_scope_version, execution_attention_version, agent_quota_version, cloud_interop_version, phase2_version, remote_devices_version, cloud_hosts_version, remote_handoffs_version, login_code_version, action_lifecycle_index_version
      FROM engram_schema_state WHERE id = true`;
    return versionsMatch(rows[0]);
  } catch {
    return false;
  }
}

export async function assertRuntimeSchema(db: postgres.Sql): Promise<void> {
  try {
    const rows = await db`
      SELECT s.version, s.activity_version, s.billing_version, s.signup_version, s.signup_access_version, s.mail_series_version, s.jev_version, s.showcase_version, s.profile_presentation_version, s.profile_photo_version, s.context_sharing_version, s.connections_version, s.memory_usage_version, s.client_identity_version, s.agent_identity_version, s.workspace_access_version, s.share_rule_expiry_version, s.token_usage_version, s.token_usage_window_version, s.coding_activity_version, s.token_usage_history_version, s.showcase_scope_version, s.execution_attention_version, s.agent_quota_version, s.cloud_interop_version, s.phase2_version, s.remote_devices_version, s.cloud_hosts_version, s.remote_handoffs_version, s.login_code_version, s.action_lifecycle_index_version, current_user AS role, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolbypassrls, r.rolreplication,
        EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid) AS inherits_roles
      FROM engram_schema_state s JOIN pg_roles r ON r.rolname = current_user WHERE s.id = true`;
    const row = rows[0];
    if (!versionsMatch(row)) throw new Error("schema version mismatch");
    if ([row.rolsuper, row.rolcreatedb, row.rolcreaterole, row.rolbypassrls, row.rolreplication, row.inherits_roles].some(Boolean)) throw new Error("runtime role is privileged");
  } catch {
    throw new Error("Gateway database is not ready for restricted runtime; run the separate provisioner job first");
  }
}
