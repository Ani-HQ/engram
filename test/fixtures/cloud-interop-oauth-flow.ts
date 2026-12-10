// Isolated OAuth Phase 1A flow fixture: tests explicit POST consent (approve/deny/CSRF),
// rotating refresh tokens + replay family revocation, /mcp/p/<profile> audience isolation,
// and live-editable read-only scope downgrade without re-authentication.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mock } from "bun:test";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
process.env.ENGRAM_OAUTH_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
process.env.ENGRAM_DB_URL_TEMPLATE = "postgresql://fixture:fixture@localhost:1/__DB__";
process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS = "1";
process.env.ENGRAM_DEPLOYMENT_MODE = "self-hosted";
process.env.ENGRAM_DATABASE_AUTHORITY = "inline";
delete process.env.ENGRAM_PUBLIC_URL;
delete process.env.ENGRAM_OAUTH_ISSUER;
delete process.env.ENGRAM_OAUTH_AUDIENCE;

const member = { id: 51, org_id: 9, email: "builder@example.com", role: "owner" };
const org = { id: 9, name: "Personal", slug: "personal", kind: "personal", brain_db: "brain_org_9", data_db: "brain_org_9", home_dir: "org-9", policies: {}, created_at: new Date(), provisioning_status: "ready" };
const codes: any[] = [], refreshes: any[] = [], requests: any[] = [], scopes = new Map<string, any>(), lifecycles = new Map<string, any>();
let nextId = 1, checks = 0;

function equal(actual: unknown, expected: unknown, message: string) {
  assert.deepEqual(actual, expected, message);
  checks++;
}

function insert(statement: string, values: unknown[], list: any[]) {
  const columns = /INSERT INTO \w+\s*\(([^)]+)\)/.exec(statement)![1].split(",").map(part => part.trim());
  const row: any = { id: nextId++ };
  columns.forEach((column, index) => { row[column] = values[index]; });
  list.push(row);
  return [];
}

const fixtureSql = (async (parts: TemplateStringsArray, ...values: unknown[]) => {
  const statement = parts.join("?");
  if (statement.includes("pg_advisory_xact_lock")) return [];
  if (statement.includes("INSERT INTO connection_lifecycle")) {
    const key = `${values[0]}:${values[1]}`;
    const existing = lifecycles.get(key);
    lifecycles.set(key, { generation: (existing?.generation ?? 0) + 1, archived_at: null, deleted_at: null });
    return [];
  }
  if (statement.includes("UPDATE connection_lifecycle")) {
    const key = `${values[0]}:${values[1]}`;
    const existing = lifecycles.get(key);
    if (existing) { existing.archived_at = null; existing.deleted_at = null; }
    return [];
  }
  if (statement.includes("FROM connection_lifecycle")) {
    const key = `${values[0]}:${values[1]}`;
    const row = lifecycles.get(key);
    return row ? [{ ...row }] : [];
  }
  if (statement.includes("FROM tokens t")) return [];
  if (statement.includes("FROM sessions s")) return [{ name: member.email, org_id: 9, role: member.role, email: member.email }];
  if (statement.includes("FROM org_members")) return values[0] === 9 && values[1] === member.email ? [{ ...member }] : [];
  if (statement.includes("JOIN orgs o ON o.id = m.org_id")) return [{ ...org, role: member.role }];
  if (statement.includes("FROM orgs")) return values[0] === 9 ? [org] : [];
  if (statement.includes("FROM oauth_clients")) {
    return [{ client_id: "oc_chatgpt", client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] }];
  }
  if (statement.includes("FROM mcp_profiles")) return [];
  if (statement.includes("INSERT INTO agent_identities")) return [];
  if (statement.includes("INSERT INTO oauth_requests")) return insert(statement, values, requests);
  if (statement.includes("SELECT * FROM oauth_requests")) {
    return requests.filter(r => r.id === values[0] && !r.used_at && r.consent_nonce).map(r => ({ ...r }));
  }
  if (statement.includes("UPDATE oauth_requests SET used_at")) {
    const row = requests.find(r => r.id === values[1] || r.id === values[0]);
    if (row) row.used_at = new Date();
    return [];
  }
  if (statement.includes("FROM connection_scopes")) {
    const row = scopes.get(`${values[0]}:${values[1]}`);
    return row ? [{ ...row }] : [];
  }
  if (statement.includes("INSERT INTO connection_scopes")) {
    const row = {
      org_id: values[0], connection_id: values[1], profile_slug: values[2], label: values[3],
      access_mode: values[4], spheres: values[5], updated_by: values[6], updated_at: new Date(),
    };
    scopes.set(`${values[0]}:${values[1]}`, row);
    return [row];
  }
  if (statement.includes("INSERT INTO oauth_codes")) return insert(statement, values, codes);
  if (statement.includes("SELECT * FROM oauth_codes")) {
    return codes.filter(r => r.sha256_hash === values[0] && !r.used_at).map(r => ({ ...r }));
  }
  if (statement.includes("UPDATE oauth_codes SET used_at")) {
    const row = codes.find(r => r.id === values[0] && !r.used_at);
    if (!row) return [];
    row.used_at = new Date();
    return [{ id: row.id }];
  }
  if (statement.includes("INSERT INTO oauth_refresh_tokens")) return insert(statement, values, refreshes);
  if (statement.includes("SET revoked_at = now(), replaced_by_hash =")) {
    const row = refreshes.find(r => r.id === values[1] && !r.revoked_at);
    if (!row) return [];
    row.revoked_at = new Date();
    row.replaced_by_hash = values[0];
    return [{ id: row.id }];
  }
  if (statement.includes("UPDATE oauth_refresh_tokens SET revoked_at = now()")) {
    for (const row of refreshes) {
      if (row.org_id === values[0] && row.email === values[1] && row.client_id === values[2] && (row.profile_slug ?? "") === values[3]) {
        row.revoked_at = new Date();
      }
    }
    return [];
  }
  if (statement.includes("SELECT id, revoked_at, replaced_by_hash")) {
    return refreshes.filter(r => r.org_id === values[0] && r.email === values[1] && r.client_id === values[2] && r.sha256_hash === values[3] && r.membership_id === values[4]).map(r => ({ ...r }));
  }
  if (statement.includes("FROM oauth_refresh_tokens")) {
    return refreshes.filter(r => r.sha256_hash === values[0] && r.client_id === values[1]).map(r => ({ ...r }));
  }
  throw new Error(`Unexpected fixture query: ${statement}`);
}) as any;
fixtureSql.json = (value: unknown) => value;
fixtureSql.begin = async (work: (tx: any) => unknown) => work(fixtureSql);

const realDb = await import("../../gateway/src/db");
mock.module("../../gateway/src/db", () => ({ ...realDb, sql: fixtureSql }));

const { handleOauth, pkceChallenge } = await import("../../gateway/src/oauth-as");
const { authenticateJwt, decodeJwt } = await import("../../gateway/src/oauth");
const { oauthConnectionId } = await import("../../gateway/src/connection-identity");
const { upsertConnectionScope } = await import("../../gateway/src/connection-scopes");
const { hasOauthScope } = await import("../../gateway/src/policies");

const issuer = "https://engram.example";
const workResource = `${issuer}/mcp/p/work`;
const personalResource = `${issuer}/mcp/p/personal`;
const verifier = "v".repeat(48);

async function startConsent(resource: string) {
  const url = new URL(`${issuer}/oauth/authorize`);
  for (const [k, v] of Object.entries({
    client_id: "oc_chatgpt",
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    code_challenge: pkceChallenge(verifier),
    resource,
    scope: "openid email offline_access memory:read memory:write",
    state: "st_123",
  })) url.searchParams.set(k, v);
  const res = await handleOauth(new Request(url, { headers: { cookie: "engram_session=ens_fixture" } }), url);
  equal(res?.status, 200, "GET /oauth/authorize renders Scope Picker consent screen");
  const html = await res!.text();
  return {
    html,
    consentId: /name="consent_id" value="([^"]+)"/.exec(html)![1],
    consentNonce: /name="consent_nonce" value="([^"]+)"/.exec(html)![1],
  };
}

// 1. CSRF nonce mismatch fails closed with 401
const csrfPrompt = await startConsent(workResource);
equal(csrfPrompt.html.includes("/mcp/p/work"), true, "Scope Picker displays scoped profile badge");
const badCsrf = await handleOauth(new Request(`${issuer}/oauth/authorize`, {
  method: "POST",
  headers: { cookie: "engram_session=ens_fixture", "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ consent_id: csrfPrompt.consentId, consent_nonce: "wrong-nonce", decision: "approve" }).toString(),
}), new URL(`${issuer}/oauth/authorize`));
equal(badCsrf?.status, 401, "Wrong CSRF consent nonce is rejected");

// 2. Explicit Deny redirects with error=access_denied
const denyPrompt = await startConsent(workResource);
const denied = await handleOauth(new Request(`${issuer}/oauth/authorize`, {
  method: "POST",
  headers: { cookie: "engram_session=ens_fixture", "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ consent_id: denyPrompt.consentId, consent_nonce: denyPrompt.consentNonce, decision: "deny" }).toString(),
}), new URL(`${issuer}/oauth/authorize`));
equal(denied?.status, 302, "Deny redirects back to connector");
equal(new URL(denied!.headers.get("location")!).searchParams.get("error"), "access_denied", "Deny returns OAuth access_denied");

// 3. Explicit Approve on /mcp/p/work with custom label and ["work", "projects"] spheres
const approvePrompt = await startConsent(workResource);
const form = new URLSearchParams();
form.append("consent_id", approvePrompt.consentId);
form.append("consent_nonce", approvePrompt.consentNonce);
form.append("decision", "approve");
form.append("org_id", "9");
form.append("connection_label", "Business ChatGPT");
form.append("access_mode", "read_write");
form.append("spheres", "work");
form.append("spheres", "projects");
const approved = await handleOauth(new Request(`${issuer}/oauth/authorize`, {
  method: "POST",
  headers: { cookie: "engram_session=ens_fixture", "Content-Type": "application/x-www-form-urlencoded" },
  body: form.toString(),
}), new URL(`${issuer}/oauth/authorize`));
equal(approved?.status, 302, "Approve redirects with code");
const code = new URL(approved!.headers.get("location")!).searchParams.get("code")!;

// 4. Exchange code -> JWT bound strictly to /mcp/p/work, spheres, and label
const exchangeRes = await handleOauth(new Request(`${issuer}/oauth/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    grant_type: "authorization_code",
    code,
    client_id: "oc_chatgpt",
    code_verifier: verifier,
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
  }),
}), new URL(`${issuer}/oauth/token`));
equal(exchangeRes?.status, 200, "Code exchange succeeds");
const initialTokens = await exchangeRes!.json() as any;
const claims = decodeJwt(initialTokens.access_token)?.payload;
equal(claims?.profile, "work", "JWT carries profile slug");
equal(claims?.spheres, ["work", "projects"], "JWT carries selected compartment spheres");
equal(claims?.connection_label, "Business ChatGPT", "JWT carries user-chosen connection label");

// 5. Strict cross-profile audience isolation
const authedWork = await authenticateJwt(initialTokens.access_token, workResource, "work");
equal(authedWork?.orgId, 9, "Work JWT authenticates /mcp/p/work");
equal(authedWork?.profile, "work", "Authenticated TokenRecord carries profile");
equal(authedWork?.spheres, ["work", "projects"], "Authenticated TokenRecord carries live spheres");
equal(hasOauthScope(authedWork!, "memory:write"), true, "Initial work connection has write scope");
equal(await authenticateJwt(initialTokens.access_token, `${issuer}/mcp`, null), null, "Work profile JWT cannot authenticate default /mcp");
equal(await authenticateJwt(initialTokens.access_token, personalResource, "personal"), null, "Work profile JWT cannot authenticate /mcp/p/personal");

// 6. Live scope downgrade to read-only takes effect immediately without re-auth
const connId = oauthConnectionId(9, member.email, "oc_chatgpt", "work");
await upsertConnectionScope({
  orgId: 9,
  connectionId: connId,
  profileSlug: "work",
  label: "Business ChatGPT (RO)",
  accessMode: "read",
  spheres: ["work"],
  updatedBy: member.email,
}, fixtureSql);
const downgraded = await authenticateJwt(initialTokens.access_token, workResource, "work");
equal(downgraded?.canWrite, false, "Live read-only toggle flips canWrite immediately");
equal(hasOauthScope(downgraded!, "memory:write"), false, "Live read-only toggle strips memory:write immediately");
equal(downgraded?.spheres, ["work"], "Live sphere update applies on next request");

// 7. Rotating refresh token & replay-detection family revocation
const rotatedRes = await handleOauth(new Request(`${issuer}/oauth/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ grant_type: "refresh_token", refresh_token: initialTokens.refresh_token, client_id: "oc_chatgpt" }),
}), new URL(`${issuer}/oauth/token`));
equal(rotatedRes?.status, 200, "First refresh succeeds and rotates token");
const rotatedTokens = await rotatedRes!.json() as any;
equal(Boolean(rotatedTokens.refresh_token && rotatedTokens.refresh_token !== initialTokens.refresh_token), true, "Refresh returns a fresh distinct refresh token");
equal((await authenticateJwt(rotatedTokens.access_token, workResource, "work"))?.orgId, 9, "Rotated access JWT authenticates normally");

// Replay the ALREADY-ROTATED initial refresh token -> triggers family revocation!
const replayRes = await handleOauth(new Request(`${issuer}/oauth/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ grant_type: "refresh_token", refresh_token: initialTokens.refresh_token, client_id: "oc_chatgpt" }),
}), new URL(`${issuer}/oauth/token`));
equal(replayRes?.status, 400, "Replaying a rotated refresh token is rejected");

// Both the replacement refresh token AND active access JWTs are now revoked!
const afterReplayRefresh = await handleOauth(new Request(`${issuer}/oauth/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ grant_type: "refresh_token", refresh_token: rotatedTokens.refresh_token, client_id: "oc_chatgpt" }),
}), new URL(`${issuer}/oauth/token`));
equal(afterReplayRefresh?.status, 400, "Replay detection revokes the successor refresh token family");
equal(await authenticateJwt(rotatedTokens.access_token, workResource, "work"), null, "Replay detection advances generation so active access JWTs fail immediately");

console.log(JSON.stringify({ checks }));
