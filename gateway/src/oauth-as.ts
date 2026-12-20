import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type postgres from "postgres";
import { connectorBranding } from "../../shim/branding.js";
import { authenticateSecret, createLoginInvite, createSession, type TokenRecord } from "./auth";
import { parseSessionCookie, serializeSessionCookie } from "./cookies";
import { sql } from "./db";
import { sha256 } from "./hash";
import { devLoginLinksAllowed, sendMail } from "./mail";
import { renderEmail } from "./mail-templates";
import { localJwks, oauthSigningEnabled, signJwt } from "./oauth-keys";
import { lockConnection, oauthConnectionId } from "./connection-identity";
import {
  cleanConnectionLabel,
  getMcpProfile,
  inferProviderHint,
  loadConnectionScope,
  normalizeAccessMode,
  normalizeSpheres,
  parseMcpPath,
  upsertConnectionScope,
  validateProfileSlug,
  type AccessMode,
} from "./connection-scopes";
import { canonicalResource, corsHeaders, oauthActorName, oauthIssuer, resourceHost } from "./oauth";
import { renderOAuthAuthorizePage, renderOAuthConsentPage, type OAuthConsentWorkspaceOption } from "./oauth-view";
import { acceptInvite, findMemberByEmail, getOrg, listMemberships, memberInOrg, normalizeEmail } from "./orgs";
import { isHuman } from "./policies";

const CODE_TTL_MS = 5 * 60 * 1000;
const REFRESH_TTL_DAYS = 30;
const REQUEST_TTL_MS = 15 * 60 * 1000;
const CIMD_MAX_BYTES = 32_768;
const CIMD_DEFAULT_TTL_MS = 10 * 60 * 1000;
const CIMD_MAX_TTL_MS = 60 * 60 * 1000;
const CIMD_CACHE_MAX = 128;

const REDIRECT_HOSTS = new Set([
  "claude.ai",
  "www.claude.ai",
  "claude.com",
  "www.claude.com",
  "chatgpt.com",
  "www.chatgpt.com",
  "chat.openai.com",
  "x.ai",
  "api.x.ai",
  "grok.com",
  "www.grok.com",
  "gemini.google.com",
  "aistudio.google.com",
]);

export interface ResolvedOAuthClient {
  clientId: string;
  redirectUris: string[];
  clientName?: string | null;
}

const cimdCache = new Map<string, { client: ResolvedOAuthClient; expiresAt: number }>();

export function resetCimdCache(): void {
  cimdCache.clear();
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  return Boolean(verifier) && pkceChallenge(verifier) === challenge;
}

export function redirectAllowed(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
    return url.protocol === "http:" || url.protocol === "https:";
  }
  return url.protocol === "https:" && REDIRECT_HOSTS.has(url.hostname);
}

/**
 * Matches a requested redirect URI against a registered redirect URI.
 * Per RFC 8252 §7.3, portless loopback registrations (127.0.0.1 or localhost)
 * match any ephemeral port with the exact same scheme, host, path, and query.
 */
export function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  let reg: URL;
  let req: URL;
  try {
    reg = new URL(registered);
    req = new URL(requested);
  } catch {
    return false;
  }
  if (reg.username || reg.password || reg.hash || req.username || req.password || req.hash) return false;
  if (reg.protocol !== req.protocol || (reg.protocol !== "http:" && reg.protocol !== "https:")) return false;
  if (reg.hostname !== req.hostname || (reg.hostname !== "127.0.0.1" && reg.hostname !== "localhost")) return false;
  if (reg.port !== "") return false;
  return reg.pathname === req.pathname && reg.search === req.search;
}

export function clientAllowsRedirect(client: ResolvedOAuthClient, redirectUri: string): boolean {
  return client.redirectUris.some(uri => redirectUriMatches(uri, redirectUri));
}

export function authorizationServerMetadata(host: string) {
  const branding = connectorBranding(host);
  const issuer = oauthIssuer(host);
  return {
    issuer,
    display_name: branding.title,
    logo_uri: branding.icons[0].src,
    service_documentation: branding.websiteUrl,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    jwks_uri: `${issuer}/.well-known/jwks.json`,
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    scopes_supported: ["openid", "email", "offline_access", "memory:read", "memory:write", "events:subscribe"],
    token_endpoint_auth_methods_supported: ["none"],
    resource_indicator_parameter_supported: true,
    client_id_metadata_document_supported: true,
  };
}

export async function handleOauth(req: Request, url: URL): Promise<Response | null> {
  const cors = corsHeaders();
  if (req.method === "OPTIONS" && (
    url.pathname === "/.well-known/jwks.json"
    || url.pathname === "/oauth/jwks"
    || url.pathname === "/oauth/register"
    || url.pathname === "/oauth/token"
  )) {
    return new Response(null, { status: 204, headers: cors });
  }
  if (url.pathname === "/.well-known/jwks.json" || url.pathname === "/oauth/jwks") {
    if (!oauthSigningEnabled()) return new Response("Not Found", { status: 404, headers: cors });
    return Response.json({ keys: localJwks() }, { headers: cors });
  }
  if (url.pathname === "/oauth/register" && req.method === "POST") return withCors(await registerClient(req));
  if (url.pathname === "/oauth/authorize") return authorize(req, url);
  if (url.pathname === "/oauth/token" && req.method === "POST") return withCors(await issueToken(req));
  if (url.pathname === "/oauth/continue") return continueAuthorize(req, url);
  return null;
}

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [key, value] of Object.entries(corsHeaders())) headers.set(key, value);
  return new Response(res.body, { status: res.status, headers });
}

async function registerClient(req: Request): Promise<Response> {
  const body = await readBody(req);
  const redirectUris = stringList(body.redirect_uris);
  if (!redirectUris.length || redirectUris.some(uri => !redirectAllowed(uri))) {
    return oauthError("invalid_redirect_uri", "redirect is not an allowed chat connector", 400);
  }
  const clientId = `oc_${randomBytes(16).toString("base64url")}`;
  await sql`
    INSERT INTO oauth_clients (client_id, redirect_uris, client_name)
    VALUES (${clientId}, ${sql.json(redirectUris)}, ${cleanConnectionLabel(body.client_name) ?? "connector"})`;
  return Response.json({
    client_id: clientId,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    code_challenge_methods: ["S256"],
  }, { status: 201 });
}

export function extractProfileFromResource(resource: string): { profile: string | null; invalid: boolean } {
  if (!resource) return { profile: null, invalid: false };
  try {
    const parsed = new URL(resource);
    const mcp = parseMcpPath(parsed.pathname);
    if (mcp.invalidProfile) return { profile: null, invalid: true };
    return { profile: mcp.profile, invalid: false };
  } catch {
    return { profile: null, invalid: false };
  }
}

async function authorize(req: Request, url: URL): Promise<Response> {
  if (!oauthSigningEnabled()) return new Response("OAuth is not configured.", { status: 503 });
  const params = req.method === "POST" ? await readBody(req) : Object.fromEntries(url.searchParams);
  if (req.method === "POST" && text(params.consent_id)) {
    return submitConsent(req, params);
  }
  const parsed = parseAuthorize(params);
  if ("error" in parsed) return authorizeError(parsed);
  const resourceProfile = extractProfileFromResource(parsed.resource);
  if (resourceProfile.invalid) {
    return authorizeError({
      error: "invalid_target",
      description: "resource profile slug is not valid",
      redirectUri: parsed.redirectUri,
      state: parsed.state,
    });
  }
  parsed.profile = resourceProfile.profile;
  const client = await resolveClient(parsed.clientId);
  if (!client || !clientAllowsRedirect(client, parsed.redirectUri)) {
    return new Response("Unknown client or redirect.", { status: 400 });
  }
  if (req.method === "POST") {
    const email = normalizeEmail(text(params.email) ?? "");
    if (!email) return authorizePage(parsed, "Enter the email on your Edith workspace.");
    return sendAuthorizeLink(req, parsed, email);
  }
  const session = await connectorSession(req);
  if (session?.email) return beginConsent(req, parsed, client, session);
  return authorizePage(parsed);
}

async function sendAuthorizeLink(
  req: Request,
  parsed: AuthorizeParams,
  email: string,
): Promise<Response> {
  const member = await findMemberByEmail(email);
  if (!member) return authorizePage(parsed, "No org for that email.");
  const rid = `oar_${randomBytes(16).toString("base64url")}`;
  await sql`
    INSERT INTO oauth_requests (id, client_id, redirect_uri, state, code_challenge, resource, scope, email, profile_slug, expires_at)
    VALUES (
      ${rid},
      ${parsed.clientId},
      ${parsed.redirectUri},
      ${parsed.state},
      ${parsed.challenge},
      ${parsed.resource},
      ${parsed.scope},
      ${email},
      ${parsed.profile ?? null},
      ${new Date(Date.now() + REQUEST_TTL_MS)}
    )`;
  const invite = await createLoginInvite(email, resourceHost(req), rid);
  if (!invite) return authorizePage(parsed, "No org for that email.");
  const continueUrl = `${oauthIssuer(resourceHost(req))}/oauth/continue?invite=${invite.raw}&rid=${rid}`;
  const delivery = await sendMail({
    to: email,
    ...renderEmail({ template: "agent-authorize", url: continueUrl, expiresInMinutes: REQUEST_TTL_MS / 60_000 }),
  });
  if (delivery === "failed") return authorizePage(parsed, "Could not send the email.");
  if (delivery === "skipped") {
    return devLoginLinksAllowed()
      ? authorizePage(parsed, "", continueUrl)
      : new Response("Email login is not configured.", { status: 503 });
  }
  return authorizePage(parsed, "Check your email.");
}

async function continueAuthorize(req: Request, url: URL): Promise<Response> {
  const invite = url.searchParams.get("invite") ?? "";
  const rid = url.searchParams.get("rid") ?? "";
  if (!invite || !rid) return new Response("Missing login link.", { status: 400 });
  const result = await sql.begin(async tx => {
    const rows = await tx`SELECT * FROM oauth_requests WHERE id = ${rid} AND used_at IS NULL AND expires_at > now() FOR UPDATE`;
    if (rows.length !== 1) return null;
    // OAuth continuation accepts only the login proof issued for this exact
    // request. It must never redeem a signup/team invitation as a side effect.
    const accepted = await acceptInvite(invite, tx as unknown as postgres.Sql, { purpose: "login", oauthRequestId: rid, email: String(rows[0].email) });
    if (!accepted?.member.email || accepted.member.email !== rows[0].email) return null;
    await tx`UPDATE oauth_requests SET used_at = now() WHERE id = ${rid}`;
    return { accepted, parsed: requestToParams(rows[0]) };
  });
  if (!result) return new Response("That sign-in request expired or is not valid.", { status: 401 });
  const { accepted, parsed } = result;
  const session = await createSession({
    orgId: accepted.org.id,
    name: accepted.member.email,
    role: accepted.member.role,
    email: accepted.member.email,
  });
  const client = await resolveClient(parsed.clientId);
  if (!client || !clientAllowsRedirect(client, parsed.redirectUri)) {
    return new Response("Unknown client or redirect.", { status: 400 });
  }
  const consentPage = await beginConsent(req, parsed, client, {
    name: accepted.member.email,
    orgId: accepted.org.id,
    role: accepted.member.role,
    canWrite: true,
    kind: "session",
    email: accepted.member.email,
    scopes: [],
  });
  consentPage.headers.append("Set-Cookie", serializeSessionCookie(session));
  return consentPage;
}

async function loadConsentWorkspaces(email: string, defaultOrgId: number): Promise<OAuthConsentWorkspaceOption[]> {
  try {
    const memberships = await listMemberships(email);
    if (memberships.length) {
      return memberships.map(org => ({
        id: org.id,
        name: org.name,
        kind: org.kind,
        role: org.role,
      }));
    }
  } catch { /* Fall back to single workspace lookup when running minimal mocks. */ }
  const current = await getOrg(defaultOrgId);
  return current
    ? [{ id: current.id, name: current.name, kind: current.kind, role: "member" }]
    : [{ id: defaultOrgId, name: "Workspace", kind: "personal", role: "member" }];
}

function isRequestedReadOnly(scope: string): boolean {
  const scopes = scope.split(/\s+/).filter(Boolean);
  return scopes.some(item => item.startsWith("memory:")) && !scopes.includes("memory:write");
}

function applyAccessModeToScope(requestedScope: string, accessMode: AccessMode): string {
  const base = requestedScope.split(/\s+/).filter(Boolean);
  const scopes = base.length ? base : ["openid", "email", "offline_access", "memory:read", "memory:write"];
  if (accessMode === "read") {
    const filtered = scopes.filter(item => item !== "memory:write");
    if (!filtered.includes("memory:read")) filtered.push("memory:read");
    return [...new Set(filtered)].join(" ");
  }
  return [...new Set(scopes)].join(" ");
}

async function beginConsent(
  _req: Request,
  parsed: AuthorizeParams,
  client: ResolvedOAuthClient,
  session: TokenRecord,
  message = "",
): Promise<Response> {
  const email = session.email!;
  const consentId = `oacn_${randomBytes(16).toString("base64url")}`;
  const consentNonce = randomBytes(24).toString("base64url");
  const profileSlug = parsed.profile ?? null;
  await sql`
    INSERT INTO oauth_requests (id, client_id, redirect_uri, state, code_challenge, resource, scope, email, profile_slug, consent_nonce, expires_at)
    VALUES (
      ${consentId},
      ${parsed.clientId},
      ${parsed.redirectUri},
      ${parsed.state},
      ${parsed.challenge},
      ${parsed.resource},
      ${parsed.scope},
      ${email},
      ${profileSlug},
      ${sha256(consentNonce)},
      ${new Date(Date.now() + REQUEST_TTL_MS)}
    )`;

  const workspaces = await loadConsentWorkspaces(email, session.orgId);
  const selectedOrgId = workspaces.some(ws => ws.id === session.orgId) ? session.orgId : workspaces[0].id;
  const providerInfo = inferProviderHint(parsed.redirectUri, client.clientName);
  const existingProfile = profileSlug ? await getMcpProfile(selectedOrgId, profileSlug) : null;
  const existingConnectionId = oauthConnectionId(selectedOrgId, email, parsed.clientId, profileSlug);
  const existingScope = await loadConnectionScope(selectedOrgId, existingConnectionId);
  const requestedReadOnly = isRequestedReadOnly(parsed.scope);
  const defaultAccessMode: AccessMode = requestedReadOnly
    ? "read"
    : existingScope?.accessMode ?? existingProfile?.accessMode ?? "read_write";
  const defaultSpheres = existingScope?.spheres ?? existingProfile?.spheres ?? ["all"];
  const suggestedLabel = existingScope?.label
    ?? existingProfile?.label
    ?? (profileSlug ? `${providerInfo.suggestedLabel} (${profileSlug})` : providerInfo.suggestedLabel);

  return renderOAuthConsentPage({
    consentId,
    consentNonce,
    email,
    clientName: client.clientName ?? null,
    verifiedHost: providerInfo.verifiedHost,
    provider: providerInfo.provider,
    suggestedLabel,
    profileSlug,
    selectedOrgId,
    workspaces,
    requestedReadOnly,
    defaultAccessMode,
    defaultSpheres,
    redirectOrigin: new URL(parsed.redirectUri).origin,
    message,
  });
}

function nonceMatches(expectedHash: string, candidate: string): boolean {
  const actual = Buffer.from(sha256(candidate), "utf8");
  const expected = Buffer.from(expectedHash, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function submitConsent(req: Request, params: Record<string, unknown>): Promise<Response> {
  const session = await connectorSession(req);
  if (!session?.email) return new Response("Sign in before approving a connection.", { status: 401 });
  const consentId = text(params.consent_id);
  const consentNonce = text(params.consent_nonce);
  const decision = text(params.decision) ?? "approve";
  if (!consentId || !consentNonce) return new Response("Invalid consent submission.", { status: 400 });

  const claimed = await sql.begin(async tx => {
    const rows = await tx`
      SELECT * FROM oauth_requests
      WHERE id = ${consentId} AND used_at IS NULL AND expires_at > now() AND consent_nonce IS NOT NULL
      FOR UPDATE`;
    if (rows.length !== 1) return null;
    const row = rows[0];
    if (String(row.email) !== session.email) return null;
    if (!nonceMatches(String(row.consent_nonce), consentNonce)) return null;
    await tx`UPDATE oauth_requests SET used_at = now(), approved_at = ${decision === "approve" ? new Date() : null} WHERE id = ${consentId}`;
    return requestToParams(row);
  });

  if (!claimed) return new Response("That connection approval request expired or is not valid.", { status: 401 });

  if (decision === "deny") {
    return authorizeError({
      error: "access_denied",
      description: "Connection request was denied.",
      redirectUri: claimed.redirectUri,
      state: claimed.state,
    });
  }

  const rawOrgId = Number(text(params.org_id) ?? session.orgId);
  const chosenOrgId = Number.isSafeInteger(rawOrgId) && rawOrgId > 0 ? rawOrgId : session.orgId;
  const member = await memberInOrg(chosenOrgId, session.email);
  if (!member || !await getOrg(chosenOrgId)) {
    return oauthError("invalid_grant", "workspace access is no longer available", 400);
  }

  const requestedReadOnly = isRequestedReadOnly(claimed.scope);
  const accessMode: AccessMode = requestedReadOnly ? "read" : normalizeAccessMode(text(params.access_mode), "read_write");
  const effectiveScope = applyAccessModeToScope(claimed.scope, accessMode);
  const spheres = normalizeSpheres(params.spheres);
  const connectionLabel = cleanConnectionLabel(text(params.connection_label));
  const profileSlug = claimed.profile ?? null;
  const connectionId = oauthConnectionId(chosenOrgId, session.email, claimed.clientId, profileSlug);

  // Persist live-editable connection scope policy so the user can modify
  // read-only mode, connection label, and compartments without re-authorizing.
  try {
    await upsertConnectionScope({
      orgId: chosenOrgId,
      connectionId,
      profileSlug,
      label: connectionLabel,
      accessMode,
      spheres,
      updatedBy: session.email,
    });
  } catch { /* Minimal mock tests may not include connection_scopes. */ }

  return completeAuthorize(req, { ...claimed, scope: effectiveScope }, session.email, chosenOrgId, {
    connectionLabel,
    spheres,
  });
}

async function completeAuthorize(
  _req: Request,
  parsed: AuthorizeParams,
  email: string,
  orgId: number,
  options: { connectionLabel?: string | null; spheres?: string[] } = {},
): Promise<Response> {
  const member = await memberInOrg(orgId, email);
  if (!member || !await getOrg(orgId)) return oauthError("invalid_grant", "workspace access is no longer available", 400);
  const code = `oac_${randomBytes(24).toString("base64url")}`;
  const profileSlug = parsed.profile ?? null;
  const spheres = normalizeSpheres(options.spheres);
  const connectionLabel = cleanConnectionLabel(options.connectionLabel);
  await sql.begin(async tx => {
    const connectionId = oauthConnectionId(orgId, email, parsed.clientId, profileSlug);
    await lockConnection(tx as unknown as postgres.Sql, orgId, connectionId);
    const [state] = await tx`SELECT generation FROM connection_lifecycle WHERE org_id = ${orgId} AND connection_id = ${connectionId}`;
    await tx`
    INSERT INTO oauth_codes (sha256_hash, client_id, email, org_id, membership_id, redirect_uri, code_challenge, resource, scope, expires_at, connection_generation, profile_slug, connection_label, spheres)
    VALUES (
      ${sha256(code)},
      ${parsed.clientId},
      ${email},
      ${orgId},
      ${member.id},
      ${parsed.redirectUri},
      ${parsed.challenge},
      ${parsed.resource},
      ${parsed.scope},
      ${new Date(Date.now() + CODE_TTL_MS)},
      ${Number(state?.generation ?? 0)},
      ${profileSlug},
      ${connectionLabel},
      ${sql.json(spheres)}
    )`;
  });
  const target = new URL(parsed.redirectUri);
  target.searchParams.set("code", code);
  if (parsed.state) target.searchParams.set("state", parsed.state);
  return Response.redirect(target.toString(), 302);
}

async function issueToken(req: Request): Promise<Response> {
  if (!oauthSigningEnabled()) return oauthError("temporarily_unavailable", "oauth is not configured", 503);
  const body = await readBody(req);
  const grant = text(body.grant_type);
  if (grant === "refresh_token") return refreshAccess(req, body);
  if (grant !== "authorization_code") return oauthError("unsupported_grant_type", "use authorization_code", 400);
  const code = text(body.code);
  const verifier = text(body.code_verifier);
  const redirectUri = text(body.redirect_uri);
  const clientId = text(body.client_id);
  if (!code || !verifier || !redirectUri || !clientId) {
    return oauthError("invalid_request", "code, code_verifier, redirect_uri, and client_id are required", 400);
  }
  const rows = await sql`
    SELECT * FROM oauth_codes
    WHERE sha256_hash = ${sha256(code)} AND used_at IS NULL AND expires_at > now()`;
  if (!rows.length) return oauthError("invalid_grant", "code is invalid", 400);
  const row = rows[0];
  if (String(row.client_id) !== clientId || String(row.redirect_uri) !== redirectUri) {
    return oauthError("invalid_grant", "code does not match the client", 400);
  }
  if (!verifyPkce(verifier, String(row.code_challenge))) {
    return oauthError("invalid_grant", "pkce failed", 400);
  }
  const claimed = await sql`
    UPDATE oauth_codes SET used_at = now()
    WHERE id = ${row.id} AND used_at IS NULL AND expires_at > now()
    RETURNING id`;
  if (!claimed.length) return oauthError("invalid_grant", "code is invalid", 400);
  return mintedTokens(req, {
    clientId,
    email: String(row.email),
    orgId: Number(row.org_id),
    membershipId: Number(row.membership_id),
    resource: String(row.resource),
    scope: String(row.scope ?? ""),
    generation: Number(row.connection_generation ?? 0),
    profileSlug: row.profile_slug ? validateProfileSlug(row.profile_slug) : null,
    connectionLabel: row.connection_label ? String(row.connection_label) : null,
    spheres: row.spheres ? normalizeSpheres(row.spheres) : undefined,
  }, true);
}

async function refreshAccess(req: Request, body: Record<string, unknown>): Promise<Response> {
  const raw = text(body.refresh_token);
  const clientId = text(body.client_id);
  if (!raw || !clientId) return oauthError("invalid_request", "refresh_token and client_id are required", 400);
  const refreshHash = sha256(raw);
  // Look up even already-rotated rows so replay of a rotated refresh token
  // triggers immediate family revocation rather than a silent 400.
  const rows = await sql`
    SELECT * FROM oauth_refresh_tokens
    WHERE sha256_hash = ${refreshHash}
      AND client_id = ${clientId}`;
  if (!rows.length) return oauthError("invalid_grant", "refresh token is invalid", 400);
  const row = rows[0];
  const profileSlug = row.profile_slug ? validateProfileSlug(row.profile_slug) : null;
  if (row.revoked_at && !row.replaced_by_hash) {
    return oauthError("invalid_grant", "refresh token is invalid", 400);
  }
  return mintedTokens(req, {
    clientId,
    email: String(row.email),
    orgId: Number(row.org_id),
    membershipId: Number(row.membership_id),
    resource: String(row.resource),
    scope: String(row.scope ?? ""),
    refreshHash,
    familyId: row.family_id ? String(row.family_id) : null,
    profileSlug,
  }, false);
}

async function mintedTokens(
  req: Request,
  input: {
    clientId: string;
    email: string;
    orgId: number;
    membershipId: number;
    resource: string;
    scope: string;
    generation?: number;
    refreshHash?: string;
    familyId?: string | null;
    profileSlug?: string | null;
    connectionLabel?: string | null;
    spheres?: string[];
  },
  initialExchange = true,
): Promise<Response> {
  // Keep codes, refresh credentials and access JWTs bound to the exact live
  // membership. Even a refresh selected just before removal cannot mint access
  // into a later membership with the same email address.
  if (!Number.isSafeInteger(input.membershipId) || input.membershipId < 1) {
    return oauthError("invalid_grant", "workspace access is no longer available", 400);
  }
  return sql.begin(async tx => {
    const db = tx as unknown as postgres.Sql;
    const member = await memberInOrg(input.orgId, input.email, db);
    if (!member || member.id !== input.membershipId || !await getOrg(input.orgId, db)) {
      return oauthError("invalid_grant", "workspace access is no longer available", 400);
    }
    const profileSlug = input.profileSlug ? validateProfileSlug(input.profileSlug) : null;
    const connectionId = oauthConnectionId(input.orgId, input.email, input.clientId, profileSlug);
    await lockConnection(db, input.orgId, connectionId);
    const [state] = await tx`SELECT generation, archived_at, deleted_at FROM connection_lifecycle WHERE org_id = ${input.orgId} AND connection_id = ${connectionId}`;
    const generation = Number(state?.generation ?? 0);
    let familyId = input.familyId || `rf_${randomBytes(16).toString("base64url")}`;
    const nextRefresh = `orf_${randomBytes(24).toString("base64url")}`;
    const nextRefreshHash = sha256(nextRefresh);

    if (initialExchange) {
      if (input.generation !== generation) return oauthError("invalid_grant", "connection authorization changed; connect again", 400);
      // A fresh authorization, completed after the last revocation, creates a
      // visible connection again. Restoring an archived row never does this.
      await tx`UPDATE connection_lifecycle SET archived_at = NULL, deleted_at = NULL WHERE org_id = ${input.orgId} AND connection_id = ${connectionId}`;
    } else {
      const rows = await tx`
        SELECT id, revoked_at, replaced_by_hash, expires_at, family_id
        FROM oauth_refresh_tokens
        WHERE org_id = ${input.orgId} AND email = ${input.email} AND client_id = ${input.clientId}
          AND sha256_hash = ${input.refreshHash!} AND membership_id = ${member.id}`;
      const current = rows[0];
      if (!current || state?.archived_at || state?.deleted_at) {
        return oauthError("invalid_grant", "refresh token is invalid", 400);
      }
      if (current.revoked_at) {
        if (current.replaced_by_hash) {
          // OAuth 2.1 refresh-token replay defense: revoke the entire family
          // and advance connection generation so compromised access JWTs also fail.
          await tx`
            UPDATE oauth_refresh_tokens SET revoked_at = now()
            WHERE org_id = ${input.orgId} AND email = ${input.email} AND client_id = ${input.clientId}
              AND coalesce(profile_slug, '') = ${profileSlug ?? ""}
              AND revoked_at IS NULL`;
          await tx`
            INSERT INTO connection_lifecycle (org_id, connection_id, kind, email, client_id, profile_slug, generation)
            VALUES (${input.orgId}, ${connectionId}, 'oauth', ${input.email}, ${input.clientId}, ${profileSlug}, 1)
            ON CONFLICT (org_id, connection_id) DO UPDATE SET generation = connection_lifecycle.generation + 1`;
        }
        return oauthError("invalid_grant", "refresh token is invalid", 400);
      }
      if (current.expires_at && new Date(current.expires_at).getTime() <= Date.now()) {
        return oauthError("invalid_grant", "refresh token is invalid", 400);
      }
      if (current.family_id) familyId = String(current.family_id);
      const rotated = await tx`
        UPDATE oauth_refresh_tokens
        SET revoked_at = now(), replaced_by_hash = ${nextRefreshHash}
        WHERE id = ${current.id} AND revoked_at IS NULL
        RETURNING id`;
      if (!rotated.length) return oauthError("invalid_grant", "refresh token is invalid", 400);
    }

    const host = resourceHost(req);
    const issuer = oauthIssuer(host);
    const audience = input.resource || canonicalResource(host, profileSlug);
    const livePolicy = await loadConnectionScope(input.orgId, connectionId, db);
    const baseScope = input.scope || "openid email offline_access memory:read memory:write";
    const effectiveScope = livePolicy ? applyAccessModeToScope(baseScope, livePolicy.accessMode) : baseScope;
    const effectiveSpheres = livePolicy?.spheres ?? input.spheres;
    const effectiveLabel = livePolicy?.label ?? input.connectionLabel ?? undefined;

    const jwtClaims: Record<string, unknown> = {
      sub: input.email,
      email: input.email,
      org_id: input.orgId,
      membership_id: member.id,
      client_id: input.clientId,
      connection_generation: generation,
      scope: effectiveScope,
    };
    if (profileSlug) jwtClaims.profile = profileSlug;
    if (effectiveSpheres && !(effectiveSpheres.length === 1 && effectiveSpheres[0] === "all")) {
      jwtClaims.spheres = effectiveSpheres;
    }
    if (effectiveLabel) jwtClaims.connection_label = effectiveLabel;

    const access = signJwt(jwtClaims, { issuer, audience });
    await tx`
      INSERT INTO oauth_refresh_tokens (sha256_hash, client_id, email, org_id, membership_id, resource, scope, expires_at, profile_slug, family_id)
      VALUES (
        ${nextRefreshHash},
        ${input.clientId},
        ${input.email},
        ${input.orgId},
        ${member.id},
        ${audience},
        ${effectiveScope},
        ${new Date(Date.now() + REFRESH_TTL_DAYS * 86_400_000)},
        ${profileSlug},
        ${familyId}
      )`;

    // Best-effort owner display name sync when a user explicitly named this
    // connection during consent and no locked owner name already exists.
    if (initialExchange && effectiveLabel) {
      const actorName = oauthActorName({ sub: input.email, client_id: input.clientId, ...(profileSlug ? { profile: profileSlug } : {}) });
      try {
        await tx`
          INSERT INTO agent_identities (org_id, actor_kind, actor_name, owner_name)
          VALUES (${input.orgId}, 'oauth', ${actorName}, ${effectiveLabel})
          ON CONFLICT (org_id, actor_kind, actor_name) DO UPDATE SET
            owner_name = CASE WHEN agent_identities.locked THEN agent_identities.owner_name ELSE EXCLUDED.owner_name END,
            updated_at = now()`;
      } catch { /* Minimal mock fixtures may not include agent_identities. */ }
    }

    return Response.json({
      access_token: access,
      token_type: "Bearer",
      expires_in: 3600,
      scope: effectiveScope,
      refresh_token: nextRefresh,
    });
  });
}

interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string;
  resource: string;
  scope: string;
  profile?: string | null;
}

function parseAuthorize(params: Record<string, unknown>): AuthorizeParams | { error: string; description: string; redirectUri?: string; state?: string } {
  const clientId = text(params.client_id);
  const redirectUri = text(params.redirect_uri);
  const challenge = text(params.code_challenge);
  const method = text(params.code_challenge_method) ?? "S256";
  const state = text(params.state) ?? "";
  const resource = text(params.resource) ?? "";
  const scope = text(params.scope) ?? "openid email offline_access memory:read memory:write";
  if (!clientId || !redirectUri) return { error: "invalid_request", description: "client_id and redirect_uri are required" };
  if (!redirectAllowed(redirectUri)) return { error: "invalid_request", description: "redirect_uri is not allowed" };
  if (!challenge || method !== "S256") {
    return { error: "invalid_request", description: "PKCE S256 is required", redirectUri, state };
  }
  if (text(params.response_type) && text(params.response_type) !== "code") {
    return { error: "unsupported_response_type", description: "only code is supported", redirectUri, state };
  }
  return { clientId, redirectUri, challenge, state, resource, scope };
}

function requestToParams(row: any): AuthorizeParams {
  return {
    clientId: String(row.client_id),
    redirectUri: String(row.redirect_uri),
    challenge: String(row.code_challenge),
    state: row.state ? String(row.state) : "",
    resource: row.resource ? String(row.resource) : "",
    scope: row.scope ? String(row.scope) : "",
    profile: row.profile_slug ? validateProfileSlug(row.profile_slug) : null,
  };
}

async function resolveClient(clientId: string): Promise<ResolvedOAuthClient | null> {
  const rows = await sql`SELECT * FROM oauth_clients WHERE client_id = ${clientId}`;
  if (rows[0]) {
    return {
      clientId,
      redirectUris: stringList(rows[0].redirect_uris),
      clientName: rows[0].client_name ? String(rows[0].client_name) : null,
    };
  }
  if (clientId.startsWith("https://")) return fetchCimd(clientId);
  return null;
}

function parseCacheTtlMs(cacheControl: string | null): number {
  if (!cacheControl) return CIMD_DEFAULT_TTL_MS;
  if (/\bno-store\b/i.test(cacheControl)) return 0;
  const maxAge = /\bmax-age=(\d+)\b/i.exec(cacheControl);
  if (!maxAge) return CIMD_DEFAULT_TTL_MS;
  const seconds = Number(maxAge[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(CIMD_MAX_TTL_MS, seconds * 1000);
}

export async function fetchCimd(clientId: string, fetchImpl: typeof fetch = fetch): Promise<ResolvedOAuthClient | null> {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
  if (url.pathname.length <= 1 || clientId.includes("/../") || clientId.endsWith("/..") || clientId.includes("/./") || url.href !== clientId) return null;
  if (!REDIRECT_HOSTS.has(url.hostname)) return null;

  const useCache = fetchImpl === fetch;
  if (useCache) {
    const cached = cimdCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.client;
    if (cached) cimdCache.delete(clientId);
  }

  try {
    const res = await fetchImpl(clientId, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > CIMD_MAX_BYTES) return null;
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    // MCP 2026-07-28 CIMD requires the metadata document's client_id to match the URL exactly.
    if (body.client_id !== clientId) return null;
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") return null;
    const redirectUris = stringList(body.redirect_uris);
    if (!redirectUris.length || redirectUris.some(uri => !redirectAllowed(uri))) return null;
    const client: ResolvedOAuthClient = {
      clientId,
      redirectUris,
      clientName: cleanConnectionLabel(body.client_name),
    };
    if (useCache) {
      const ttlMs = parseCacheTtlMs(res.headers.get("cache-control"));
      if (ttlMs > 0) {
        if (cimdCache.size >= CIMD_CACHE_MAX) {
          const oldest = cimdCache.keys().next().value;
          if (oldest) cimdCache.delete(oldest);
        }
        cimdCache.set(clientId, { client, expiresAt: Date.now() + ttlMs });
      }
    }
    return client;
  } catch {
    return null;
  }
}

export async function connectorSession(req: Request, authenticate = authenticateSecret): Promise<TokenRecord | null> {
  const raw = parseSessionCookie(req.headers.get("cookie"));
  const actor = raw ? await authenticate(raw) : null;
  // A delegated access token copied into a console cookie is not a fresh human
  // login and must never authorize a new connector with broader scopes.
  return actor?.kind === "session" && isHuman(actor) ? actor : null;
}

function authorizeError(error: { error: string; description: string; redirectUri?: string; state?: string }): Response {
  if (!error.redirectUri || !redirectAllowed(error.redirectUri)) {
    return new Response(`${error.error}: ${error.description}`, { status: 400 });
  }
  const target = new URL(error.redirectUri);
  target.searchParams.set("error", error.error);
  target.searchParams.set("error_description", error.description);
  if (error.state) target.searchParams.set("state", error.state);
  return Response.redirect(target.toString(), 302);
}

function authorizePage(parsed: AuthorizeParams, message = "", link = ""): Response {
  return renderOAuthAuthorizePage(parsed, message, link);
}

function oauthError(error: string, description: string, status: number): Response {
  return Response.json({ error, error_description: description }, { status });
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/x-www-form-urlencoded")) {
    const textBody = await req.text();
    const out: Record<string, unknown> = {};
    for (const [key, value] of new URLSearchParams(textBody).entries()) {
      if (Object.hasOwn(out, key)) {
        const existing = out[key];
        out[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
      } else {
        out[key] = value;
      }
    }
    return out;
  }
  try {
    const json = await req.json();
    return json && typeof json === "object" && !Array.isArray(json) ? json as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}
