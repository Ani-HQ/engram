import { describe, expect, test } from "bun:test";
import { EXECUTION_ATTENTION_SCHEMA_VERSION } from "../gateway/src/execution-attention-schema";
import { AGENT_QUOTA_SCHEMA_VERSION } from "../gateway/src/agent-usage-schema";
import { CLOUD_INTEROP_SCHEMA_VERSION } from "../gateway/src/cloud-interop-schema";
import { PHASE2_SCHEMA_VERSION } from "../gateway/src/phase2-schema";
import { REMOTE_DEVICES_SCHEMA_VERSION } from "../gateway/src/remote-devices-schema";
import { CLOUD_HOSTS_SCHEMA_VERSION } from "../gateway/src/cloud-hosts-schema";
import { REMOTE_HANDOFFS_SCHEMA_VERSION } from "../gateway/src/remote-handoffs-schema";
import type postgres from "postgres";
import { ACTION_LIFECYCLE_INDEX_SCHEMA_VERSION, ACTIVITY_SCHEMA_VERSION, GATEWAY_SCHEMA_VERSION, LOGIN_CODE_SCHEMA_VERSION, assertRuntimeSchema, ensureProvisioningSchema, markSchemaReady } from "../gateway/src/provisioning-schema";
import { BILLING_SCHEMA_VERSION } from "../gateway/src/billing-schema";
import { HOSTED_SIGNUP_SCHEMA_VERSION, SIGNUP_ACCESS_SCHEMA_VERSION } from "../gateway/src/signup-invites-schema";
import { MAIL_SERIES_SCHEMA_VERSION } from "../gateway/src/mail-series-schema";
import { JEV_SCHEMA_VERSION } from "../gateway/src/jev-schema";
import { PROFILE_PHOTO_SCHEMA_VERSION, PROFILE_PRESENTATION_SCHEMA_VERSION, SHOWCASE_SCHEMA_VERSION, SHOWCASE_SCOPE_SCHEMA_VERSION } from "../gateway/src/showcase-schema";
import { CONTEXT_SHARING_SCHEMA_VERSION } from "../gateway/src/context-sharing-schema";
import { CONNECTIONS_SCHEMA_VERSION } from "../gateway/src/connections-schema";
import { MEMORY_USAGE_SCHEMA_VERSION } from "../gateway/src/memory-usage-schema";
import { CONNECTION_CLIENT_SCHEMA_VERSION } from "../gateway/src/connection-client-schema";
import { AGENT_IDENTITY_SCHEMA_VERSION } from "../gateway/src/agent-identity-schema";
import { WORKSPACE_ACCESS_SCHEMA_VERSION } from "../gateway/src/workspace-access-schema";
import { SHARE_RULE_EXPIRY_SCHEMA_VERSION } from "../gateway/src/share-rule-expiry-schema";
import { TOKEN_USAGE_SCHEMA_VERSION, TOKEN_USAGE_WINDOW_SCHEMA_VERSION } from "../gateway/src/token-usage-schema";
import { CODING_ACTIVITY_SCHEMA_VERSION } from "../gateway/src/coding-activity-schema";
import { TOKEN_USAGE_HISTORY_SCHEMA_VERSION } from "../gateway/src/token-usage-history-schema";

const ready = { action_lifecycle_index_version: ACTION_LIFECYCLE_INDEX_SCHEMA_VERSION as number | null | undefined, login_code_version: LOGIN_CODE_SCHEMA_VERSION as number | null | undefined, remote_handoffs_version: REMOTE_HANDOFFS_SCHEMA_VERSION as number | null | undefined, cloud_hosts_version: CLOUD_HOSTS_SCHEMA_VERSION as number | null | undefined, remote_devices_version: REMOTE_DEVICES_SCHEMA_VERSION as number | null | undefined, phase2_version: PHASE2_SCHEMA_VERSION as number | null | undefined, cloud_interop_version: CLOUD_INTEROP_SCHEMA_VERSION as number | null | undefined, agent_quota_version: AGENT_QUOTA_SCHEMA_VERSION as number | null | undefined, execution_attention_version: EXECUTION_ATTENTION_SCHEMA_VERSION as number | null | undefined, version: GATEWAY_SCHEMA_VERSION, activity_version: ACTIVITY_SCHEMA_VERSION, billing_version: BILLING_SCHEMA_VERSION, signup_version: HOSTED_SIGNUP_SCHEMA_VERSION, signup_access_version: SIGNUP_ACCESS_SCHEMA_VERSION, mail_series_version: MAIL_SERIES_SCHEMA_VERSION, jev_version: JEV_SCHEMA_VERSION, showcase_version: SHOWCASE_SCHEMA_VERSION, profile_presentation_version: PROFILE_PRESENTATION_SCHEMA_VERSION, profile_photo_version: PROFILE_PHOTO_SCHEMA_VERSION, context_sharing_version: CONTEXT_SHARING_SCHEMA_VERSION, connections_version: CONNECTIONS_SCHEMA_VERSION, memory_usage_version: MEMORY_USAGE_SCHEMA_VERSION as number | null | undefined, client_identity_version: CONNECTION_CLIENT_SCHEMA_VERSION as number | null | undefined, agent_identity_version: AGENT_IDENTITY_SCHEMA_VERSION as number | null | undefined, workspace_access_version: WORKSPACE_ACCESS_SCHEMA_VERSION as number | null | undefined, share_rule_expiry_version: SHARE_RULE_EXPIRY_SCHEMA_VERSION as number | null | undefined, token_usage_version: TOKEN_USAGE_SCHEMA_VERSION as number | null | undefined, token_usage_window_version: TOKEN_USAGE_WINDOW_SCHEMA_VERSION as number | null | undefined, coding_activity_version: CODING_ACTIVITY_SCHEMA_VERSION as number | null | undefined, token_usage_history_version: TOKEN_USAGE_HISTORY_SCHEMA_VERSION as number | null | undefined, showcase_scope_version: SHOWCASE_SCOPE_SCHEMA_VERSION as number | null | undefined, role:"engram_gateway_runtime", rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolbypassrls:false,rolreplication:false,inherits_roles:false };
function database(row:Record<string,unknown>|null=ready){
  const calls:{query:string;values:unknown[]}[]=[];
  const db=((parts:TemplateStringsArray,...values:unknown[])=>{const query=parts.join("?");calls.push({query,values});return Promise.resolve(query.includes("SELECT s.version")?(row?[row]:[]):[]);}) as unknown as postgres.Sql;
  return {db,calls};
}

describe("additive activity schema readiness",()=>{
  test("keeps the old authority marker while recording feature readiness separately",async()=>{
    const {db,calls}=database();
    expect(GATEWAY_SCHEMA_VERSION).toBe(2026102202);
    expect(ACTIVITY_SCHEMA_VERSION).toBe(2026102301);
    expect(HOSTED_SIGNUP_SCHEMA_VERSION).toBe(2026102401);
    expect(SHOWCASE_SCHEMA_VERSION).toBe(2026102501);
    expect(PROFILE_PRESENTATION_SCHEMA_VERSION).toBe(2026102502);
    await ensureProvisioningSchema(db);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS activity_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS signup_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS signup_access_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS profile_presentation_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS profile_photo_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS memory_usage_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS client_identity_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS agent_identity_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS workspace_access_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS share_rule_expiry_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS token_usage_version integer"))).toBe(true);
    expect(calls.some(call=>call.query.includes("ADD COLUMN IF NOT EXISTS remote_handoffs_version integer"))).toBe(true);
    await markSchemaReady(db);
    expect(calls.at(-1)?.values).toEqual([2026102202,2026102301,BILLING_SCHEMA_VERSION,HOSTED_SIGNUP_SCHEMA_VERSION,SIGNUP_ACCESS_SCHEMA_VERSION,MAIL_SERIES_SCHEMA_VERSION,JEV_SCHEMA_VERSION,2026102501,2026102502,PROFILE_PHOTO_SCHEMA_VERSION,CONTEXT_SHARING_SCHEMA_VERSION,CONNECTIONS_SCHEMA_VERSION,MEMORY_USAGE_SCHEMA_VERSION,CONNECTION_CLIENT_SCHEMA_VERSION,AGENT_IDENTITY_SCHEMA_VERSION,WORKSPACE_ACCESS_SCHEMA_VERSION,SHARE_RULE_EXPIRY_SCHEMA_VERSION,TOKEN_USAGE_SCHEMA_VERSION,TOKEN_USAGE_WINDOW_SCHEMA_VERSION,CODING_ACTIVITY_SCHEMA_VERSION,TOKEN_USAGE_HISTORY_SCHEMA_VERSION,SHOWCASE_SCOPE_SCHEMA_VERSION,EXECUTION_ATTENTION_SCHEMA_VERSION,AGENT_QUOTA_SCHEMA_VERSION,CLOUD_INTEROP_SCHEMA_VERSION,PHASE2_SCHEMA_VERSION,REMOTE_DEVICES_SCHEMA_VERSION,CLOUD_HOSTS_SCHEMA_VERSION,REMOTE_HANDOFFS_SCHEMA_VERSION,LOGIN_CODE_SCHEMA_VERSION,ACTION_LIFECYCLE_INDEX_SCHEMA_VERSION]);
    expect(calls.at(-1)?.query).toContain("activity_version = EXCLUDED.activity_version");
    expect(calls.at(-1)?.query).toContain("profile_presentation_version = EXCLUDED.profile_presentation_version");
    expect(calls.at(-1)?.query).toContain("coding_activity_version = EXCLUDED.coding_activity_version");
    await expect(assertRuntimeSchema(db)).resolves.toBeUndefined();
  });
  test("new runtime rejects absent or wrong feature readiness without weakening role constraints",async()=>{
    for (const remote_handoffs_version of [undefined, null, REMOTE_HANDOFFS_SCHEMA_VERSION-1, REMOTE_HANDOFFS_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, remote_handoffs_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const action_lifecycle_index_version of [undefined, null, ACTION_LIFECYCLE_INDEX_SCHEMA_VERSION-1, ACTION_LIFECYCLE_INDEX_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, action_lifecycle_index_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const login_code_version of [undefined, null, LOGIN_CODE_SCHEMA_VERSION-1, LOGIN_CODE_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, login_code_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const phase2_version of [undefined, null, PHASE2_SCHEMA_VERSION-1, PHASE2_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, phase2_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const cloud_interop_version of [undefined, null, CLOUD_INTEROP_SCHEMA_VERSION-1, CLOUD_INTEROP_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, cloud_interop_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const execution_attention_version of [undefined, null, EXECUTION_ATTENTION_SCHEMA_VERSION-1, EXECUTION_ATTENTION_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, execution_attention_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const agent_quota_version of [undefined, null, AGENT_QUOTA_SCHEMA_VERSION-1, AGENT_QUOTA_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, agent_quota_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const profile_photo_version of [undefined, null, PROFILE_PHOTO_SCHEMA_VERSION-1, PROFILE_PHOTO_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, profile_photo_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const client_identity_version of [undefined, null, CONNECTION_CLIENT_SCHEMA_VERSION-1, CONNECTION_CLIENT_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, client_identity_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const workspace_access_version of [undefined, null, WORKSPACE_ACCESS_SCHEMA_VERSION-1, WORKSPACE_ACCESS_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, workspace_access_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const share_rule_expiry_version of [undefined, null, SHARE_RULE_EXPIRY_SCHEMA_VERSION-1, SHARE_RULE_EXPIRY_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, share_rule_expiry_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const token_usage_history_version of [undefined, null, TOKEN_USAGE_HISTORY_SCHEMA_VERSION-1, TOKEN_USAGE_HISTORY_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, token_usage_history_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const coding_activity_version of [undefined, null, CODING_ACTIVITY_SCHEMA_VERSION-1, CODING_ACTIVITY_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, coding_activity_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const token_usage_window_version of [undefined, null, TOKEN_USAGE_WINDOW_SCHEMA_VERSION-1, TOKEN_USAGE_WINDOW_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, token_usage_window_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const showcase_scope_version of [undefined, null, SHOWCASE_SCOPE_SCHEMA_VERSION-1, SHOWCASE_SCOPE_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, showcase_scope_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const token_usage_version of [undefined, null, TOKEN_USAGE_SCHEMA_VERSION-1, TOKEN_USAGE_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, token_usage_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const agent_identity_version of [undefined, null, AGENT_IDENTITY_SCHEMA_VERSION-1, AGENT_IDENTITY_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, agent_identity_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const memory_usage_version of [undefined, null, MEMORY_USAGE_SCHEMA_VERSION-1, MEMORY_USAGE_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, memory_usage_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const connections_version of [undefined, null, CONNECTIONS_SCHEMA_VERSION-1]) await expect(assertRuntimeSchema(database({ ...ready, connections_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const context_sharing_version of [undefined, null, CONTEXT_SHARING_SCHEMA_VERSION-1]) await expect(assertRuntimeSchema(database({ ...ready, context_sharing_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const signup_access_version of [undefined, null, SIGNUP_ACCESS_SCHEMA_VERSION-1]) await expect(assertRuntimeSchema(database({ ...ready, signup_access_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const showcase_version of [undefined, null, SHOWCASE_SCHEMA_VERSION-1, SHOWCASE_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, showcase_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const profile_presentation_version of [undefined, null, PROFILE_PRESENTATION_SCHEMA_VERSION-1, PROFILE_PRESENTATION_SCHEMA_VERSION+1]) await expect(assertRuntimeSchema(database({ ...ready, profile_presentation_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const jev_version of [undefined, null, JEV_SCHEMA_VERSION-1]) await expect(assertRuntimeSchema(database({ ...ready, jev_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for (const mail_series_version of [undefined, null, MAIL_SERIES_SCHEMA_VERSION - 1]) await expect(assertRuntimeSchema(database({ ...ready, mail_series_version }).db)).rejects.toThrow("run the separate provisioner job first");
    for(const row of [null,{...ready,activity_version:undefined},{...ready,activity_version:null},{...ready,activity_version:2026102202},{...ready,activity_version:2026102302},{...ready,billing_version:undefined},{...ready,billing_version:BILLING_SCHEMA_VERSION-1},{...ready,signup_version:undefined},{...ready,signup_version:null},{...ready,signup_version:HOSTED_SIGNUP_SCHEMA_VERSION-1},{...ready,version:2026102301},{...ready,rolsuper:true},{...ready,inherits_roles:true}]){
      await expect(assertRuntimeSchema(database(row).db)).rejects.toThrow("run the separate provisioner job first");
    }
    const missingColumn=((...args:any[])=>Promise.reject(Object.assign(new Error("private SQL details"),{code:"42703"}))) as unknown as postgres.Sql;
    await expect(assertRuntimeSchema(missingColumn)).rejects.toThrow("run the separate provisioner job first");
  });
});
