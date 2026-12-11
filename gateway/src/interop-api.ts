import type postgres from "postgres";
import { currentOrg } from "./context";
import { sql } from "./db";
import {
  cleanConnectionLabel,
  deleteMcpProfile,
  listConnectionScopes,
  listMcpProfiles,
  normalizeAccessMode,
  normalizeSpheres,
  upsertConnectionScope,
  upsertMcpProfile,
  validateProfileSlug,
} from "./connection-scopes";
import {
  createHandoffTrigger,
  deleteHandoffTrigger,
  HandoffTriggerError,
  listHandoffDeliveries,
  listHandoffEvents,
  listHandoffTriggers,
  MAX_HANDOFF_HOPS,
  updateHandoffTrigger,
} from "./handoff-triggers";
import { canonicalResource, resourceHost } from "./oauth";
import { isHuman, normalizeToken, type TokenRecord } from "./policies";
import { publishWorkspaceEvent } from "./live-stream";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const CONNECTION_ID_RE = /^(?:token:[1-9]\d{0,9}|oauth:[a-f0-9]{64})$/;
const TRIGGER_ID_RE = /^htrg_[A-Za-z0-9_-]{8,32}$/;
const MAX_BODY_BYTES = 16_384;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

function requireConsoleHuman(token: TokenRecord, requireOwner = false): TokenRecord | Response {
  const actor = normalizeToken(token);
  const org = currentOrg();
  if (!isHuman(actor) || actor.kind === "oauth" || (org && org.id !== actor.orgId)) {
    return json({ error: "forbidden" }, 403);
  }
  if (requireOwner && actor.role !== "owner") {
    return json({ error: "Only a workspace owner can change connector interop settings." }, 403);
  }
  return actor;
}

async function readJsonBody(req: Request): Promise<Record<string, unknown> | Response> {
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return json({ error: "Request body is too large." }, 413);
  }
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return json({ error: "Provide a valid JSON object." }, 400);
}

export async function handleInteropApi(
  req: Request,
  token: TokenRecord,
  db: postgres.Sql = sql,
): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const host = resourceHost(req).replace(/\/$/, "");

  // GET /api/interop/connections
  if (req.method === "GET" && path === "/api/interop/connections") {
    const actor = requireConsoleHuman(token);
    if (actor instanceof Response) return actor;
    const scopes = await listConnectionScopes(actor.orgId, db);
    return json({
      canonicalMcpUrl: canonicalResource(host),
      cimdSupported: true,
      maxHandoffHops: MAX_HANDOFF_HOPS,
      connections: scopes,
    });
  }

  // PATCH /api/interop/connections/:id/scopes
  const scopeMatch = /^\/api\/interop\/connections\/([^/]+)\/scopes$/.exec(path);
  if (req.method === "PATCH" && scopeMatch) {
    const actor = requireConsoleHuman(token, true);
    if (actor instanceof Response) return actor;
    let connectionId: string;
    try { connectionId = decodeURIComponent(scopeMatch[1]); } catch { return json({ error: "Invalid connection ID." }, 400); }
    if (!CONNECTION_ID_RE.test(connectionId)) return json({ error: "Invalid connection ID." }, 400);
    const body = await readJsonBody(req);
    if (body instanceof Response) return body;
    const updated = await upsertConnectionScope({
      orgId: actor.orgId,
      connectionId,
      ...(Object.hasOwn(body, "label") ? { label: cleanConnectionLabel(body.label) } : {}),
      ...(Object.hasOwn(body, "profileSlug") ? { profileSlug: validateProfileSlug(body.profileSlug) } : {}),
      accessMode: normalizeAccessMode(body.accessMode),
      spheres: normalizeSpheres(body.spheres),
      updatedBy: actor.email ?? actor.name,
    }, db);
    publishWorkspaceEvent(actor.orgId, "spheres");
    return json({ connection: updated });
  }

  // GET /api/interop/profiles
  if (req.method === "GET" && path === "/api/interop/profiles") {
    const actor = requireConsoleHuman(token);
    if (actor instanceof Response) return actor;
    const profiles = await listMcpProfiles(actor.orgId, db);
    return json({
      canonicalMcpUrl: canonicalResource(host),
      profiles: profiles.map(profile => ({
        ...profile,
        mcpUrl: canonicalResource(host, profile.slug),
        protectedResourceMetadataUrl: `${host}/.well-known/oauth-protected-resource/mcp/p/${profile.slug}`,
      })),
    });
  }

  // POST /api/interop/profiles
  if (req.method === "POST" && path === "/api/interop/profiles") {
    const actor = requireConsoleHuman(token, true);
    if (actor instanceof Response) return actor;
    const body = await readJsonBody(req);
    if (body instanceof Response) return body;
    const slug = validateProfileSlug(body.slug);
    if (!slug) return json({ error: "Profile slug must be 1–32 lowercase letters, numbers, or hyphens." }, 400);
    const label = cleanConnectionLabel(body.label) ?? slug;
    const profile = await upsertMcpProfile({
      orgId: actor.orgId,
      slug,
      label,
      accessMode: normalizeAccessMode(body.accessMode),
      spheres: normalizeSpheres(body.spheres),
      createdBy: actor.email ?? actor.name,
    }, db);
    publishWorkspaceEvent(actor.orgId, "spheres");
    return json({ profile: {
        ...profile,
        mcpUrl: canonicalResource(host, profile.slug),
        protectedResourceMetadataUrl: `${host}/.well-known/oauth-protected-resource/mcp/p/${profile.slug}`,
      },
    }, 201);
  }

  // DELETE /api/interop/profiles/:slug
  const profileDeleteMatch = /^\/api\/interop\/profiles\/([^/]+)$/.exec(path);
  if (req.method === "DELETE" && profileDeleteMatch) {
    const actor = requireConsoleHuman(token, true);
    if (actor instanceof Response) return actor;
    const slug = validateProfileSlug(decodeURIComponent(profileDeleteMatch[1]));
    if (!slug) return json({ error: "Invalid profile slug." }, 400);
    const deleted = await deleteMcpProfile(actor.orgId, slug, db);
    if (!deleted) return json({ error: "Profile not found." }, 404);
    publishWorkspaceEvent(actor.orgId, "spheres");
    return json({ ok: true, slug });
  }

  // GET /api/interop/triggers
  if (req.method === "GET" && path === "/api/interop/triggers") {
    const actor = requireConsoleHuman(token);
    if (actor instanceof Response) return actor;
    const triggers = await listHandoffTriggers(actor.orgId, db);
    return json({ maxHandoffHops: MAX_HANDOFF_HOPS, triggers });
  }

  // POST /api/interop/triggers
  if (req.method === "POST" && path === "/api/interop/triggers") {
    const actor = requireConsoleHuman(token, true);
    if (actor instanceof Response) return actor;
    const body = await readJsonBody(req);
    if (body instanceof Response) return body;
    try {
      const created = await createHandoffTrigger(actor.orgId, body, actor.email ?? actor.name, db);
      return json(created, 201);
    } catch (error) {
      if (error instanceof HandoffTriggerError) return json({ error: error.message }, error.status);
      throw error;
    }
  }

  // PATCH / DELETE /api/interop/triggers/:id
  const triggerMatch = /^\/api\/interop\/triggers\/([^/]+)$/.exec(path);
  if (triggerMatch && (req.method === "PATCH" || req.method === "DELETE")) {
    const actor = requireConsoleHuman(token, true);
    if (actor instanceof Response) return actor;
    const id = triggerMatch[1];
    if (!TRIGGER_ID_RE.test(id)) return json({ error: "Invalid trigger ID." }, 400);
    if (req.method === "DELETE") {
      const removed = await deleteHandoffTrigger(actor.orgId, id, db);
      if (!removed) return json({ error: "Trigger not found." }, 404);
      return json({ ok: true, id });
    }
    const body = await readJsonBody(req);
    if (body instanceof Response) return body;
    try {
      const updated = await updateHandoffTrigger(actor.orgId, id, body, db);
      if (!updated) return json({ error: "Trigger not found." }, 404);
      return json({ trigger: updated });
    } catch (error) {
      if (error instanceof HandoffTriggerError) return json({ error: error.message }, error.status);
      throw error;
    }
  }

  // GET /api/interop/events
  if (req.method === "GET" && path === "/api/interop/events") {
    const actor = requireConsoleHuman(token);
    if (actor instanceof Response) return actor;
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 30));
    const [events, deliveries] = await Promise.all([
      listHandoffEvents(actor.orgId, limit, db),
      listHandoffDeliveries(actor.orgId, limit, db),
    ]);
    return json({ maxHandoffHops: MAX_HANDOFF_HOPS, events, deliveries });
  }

  return json({ error: "not found" }, 404);
}
