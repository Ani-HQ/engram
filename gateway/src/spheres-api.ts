import type postgres from "postgres";
import { resolveQuarantinedEntry } from "./conformal-scoping";
import { currentOrg } from "./context";
import { sql } from "./db";
import { publishWorkspaceEvent } from "./live-stream";
import { isHuman, normalizeToken, type TokenRecord } from "./policies";
import {
  backTranslatePolicy,
  compileNaturalLanguagePolicy,
  compilePolicyFromToggles,
  deleteScopingPolicy,
  listScopingPolicies,
  listWorkspaceSpheres,
  PolicyCompilerError,
  policyIrToToggles,
  saveConfirmedScopingPolicy,
  setScopingPolicyEnabled,
  upsertWorkspaceSphere,
} from "./policy-compiler";
import {
  applyCanvasMutation,
  getCanvas,
  listCanvases,
  matchCanvasForPickup,
  promoteCanvasToTeam,
  resolveCanvasConflict,
  WorkboardError,
} from "./workboard";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const POLICY_ID_RE = /^spol_[A-Za-z0-9_-]{8,32}$/;
const CANVAS_ID_RE = /^cnv_[A-Za-z0-9_-]{8,32}$/;
const MAX_BODY_BYTES = 32_768;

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
    return json({ error: "Only a workspace owner can manage scoping compartments and policies." }, 403);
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

export async function handleSpheresApi(
  req: Request,
  token: TokenRecord,
  options: { db?: postgres.Sql } = {},
): Promise<Response> {
  const pathname = new URL(req.url).pathname;
  const db = options.db ?? sql;
  const requireOwner = req.method !== "GET";
  const actor = requireConsoleHuman(token, requireOwner);
  if (actor instanceof Response) return actor;

  if (req.method === "GET" && pathname === "/api/spheres") {
    const [spheres, policies] = await Promise.all([
      listWorkspaceSpheres(actor.orgId, db),
      listScopingPolicies(actor.orgId, db),
    ]);
    return json({
      spheres,
      policies: policies.map(p => ({ ...p, toggles: policyIrToToggles(p.ir) })),
    });
  }

  if (req.method === "POST" && pathname === "/api/spheres") {
    const body = await readJsonBody(req);
    if (body instanceof Response) return body;
    try {
      const sphere = await upsertWorkspaceSphere(
        actor.orgId,
        { slug: body.slug, label: body.label, sensitivity: body.sensitivity, parentSlug: body.parentSlug },
        actor.email ?? actor.name,
        db,
      );
      publishWorkspaceEvent(actor.orgId, "spheres");
      return json({ sphere }, 201);
    } catch (error) {
      if (error instanceof PolicyCompilerError) return json({ error: error.message }, error.status);
      throw error;
    }
  }

  if (req.method === "POST" && pathname === "/api/spheres/policies/compile") {
    const body = await readJsonBody(req);
    if (body instanceof Response) return body;
    try {
      let ir;
      if (typeof body.nl === "string") {
        const wsSpheres = await listWorkspaceSpheres(actor.orgId, db);
        ir = compileNaturalLanguagePolicy(body.nl, {
          customSpheres: wsSpheres.map(s => s.slug),
        });
      } else {
        ir = compilePolicyFromToggles(body.toggles);
      }
      return json({
        ir,
        toggles: policyIrToToggles(ir),
        backTranslation: backTranslatePolicy(ir),
        requiresConfirmation: true,
      });
    } catch (error) {
      if (error instanceof PolicyCompilerError) return json({ error: error.message }, error.status);
      throw error;
    }
  }

  if (req.method === "POST" && pathname === "/api/spheres/policies") {
    const body = await readJsonBody(req);
    if (body instanceof Response) return body;
    try {
      const confirmed = body.confirmed === true || (typeof body.confirmedBackTranslation === "string" && body.confirmedBackTranslation.trim().length > 0);
      const backTranslation = typeof body.backTranslation === "string"
        ? body.backTranslation
        : typeof body.confirmedBackTranslation === "string"
          ? body.confirmedBackTranslation
          : "";
      const policy = await saveConfirmedScopingPolicy(
        actor.orgId,
        {
          name: body.name,
          sourceNl: body.sourceNl ?? body.nl,
          ir: body.ir,
          toggles: body.toggles,
          backTranslation,
          confirmed,
          enabled: body.enabled,
        },
        actor.email ?? actor.name,
        db,
      );
      publishWorkspaceEvent(actor.orgId, "spheres");
      return json({ policy: { ...policy, toggles: policyIrToToggles(policy.ir) } }, 201);
    } catch (error) {
      if (error instanceof PolicyCompilerError) return json({ error: error.message }, error.status);
      throw error;
    }
  }

  if (pathname.startsWith("/api/spheres/policies/")) {
    const policyId = pathname.slice("/api/spheres/policies/".length);
    if (!POLICY_ID_RE.test(policyId)) return json({ error: "Invalid scoping policy ID." }, 400);
    if (req.method === "PATCH") {
      const body = await readJsonBody(req);
      if (body instanceof Response) return body;
      if (typeof body.enabled !== "boolean") return json({ error: "Provide boolean enabled." }, 400);
      const updated = await setScopingPolicyEnabled(actor.orgId, policyId, body.enabled, db);
      if (!updated) return json({ error: "Scoping policy not found." }, 404);
      publishWorkspaceEvent(actor.orgId, "spheres");
      return json({ policy: { ...updated, toggles: policyIrToToggles(updated.ir) } });
    }
    if (req.method === "DELETE") {
      const deleted = await deleteScopingPolicy(actor.orgId, policyId, db);
      if (!deleted) return json({ error: "Scoping policy not found." }, 404);
      publishWorkspaceEvent(actor.orgId, "spheres");
      return json({ ok: true, id: policyId });
    }
  }

  if (req.method === "POST" && pathname.startsWith("/api/spheres/quarantine/") && pathname.endsWith("/resolve")) {
    const middle = pathname.slice("/api/spheres/quarantine/".length, -"/resolve".length);
    const reviewId = Number(middle);
    if (!Number.isSafeInteger(reviewId) || reviewId < 1) {
      return json({ error: "Invalid quarantine review ID." }, 400);
    }
    const body = await readJsonBody(req);
    if (body instanceof Response) return body;
    const action = body.action === "reject" ? "reject" : body.action === "approve" ? "approve" : null;
    if (!action) return json({ error: "action must be approve or reject." }, 400);
    try {
      const resolved = await resolveQuarantinedEntry(
        actor,
        reviewId,
        { action, targetSphere: typeof body.targetSphere === "string" ? body.targetSphere : undefined },
        db,
      );
      publishWorkspaceEvent(actor.orgId, "memory", { reviewId });
      publishWorkspaceEvent(actor.orgId, "spheres", { reviewId });
      return json(resolved);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Failed to resolve quarantine item." }, 400);
    }
  }

  return json({ error: "not found" }, 404);
}

export async function handleWorkboardApi(
  req: Request,
  token: TokenRecord,
  options: { tenantDb?: postgres.Sql; centralDb?: postgres.Sql } = {},
): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname;
  const actor = requireConsoleHuman(token, false);
  if (actor instanceof Response) return actor;

  try {
    if (req.method === "GET" && pathname === "/api/workboard/canvases") {
      const canvases = await listCanvases(
        actor,
        {
          status: url.searchParams.get("status") ?? undefined,
          sphere: url.searchParams.get("sphere") ?? undefined,
          signal: url.searchParams.get("signal") ?? undefined,
          project: url.searchParams.get("project") ?? undefined,
          limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
        },
        options.tenantDb,
      );
      return json({ canvases });
    }

    if (req.method === "POST" && pathname === "/api/workboard/canvases") {
      const body = await readJsonBody(req);
      if (body instanceof Response) return body;
      const result = await applyCanvasMutation(actor, body as any, options.tenantDb, options.centralDb);
      return json(result, result.duplicate ? 200 : 201);
    }

    if (req.method === "POST" && pathname === "/api/workboard/pickup") {
      const body = await readJsonBody(req);
      if (body instanceof Response) return body;
      const match = await matchCanvasForPickup(
        actor,
        {
          project: typeof body.project === "string" ? body.project : undefined,
          signal: typeof body.signal === "string" ? body.signal : undefined,
          sphere: typeof body.sphere === "string" ? body.sphere : undefined,
        },
        options.tenantDb,
      );
      return json(match);
    }

    if (pathname.startsWith("/api/workboard/canvases/")) {
      const rest = pathname.slice("/api/workboard/canvases/".length);
      if (req.method === "GET" && !rest.includes("/")) {
        if (!CANVAS_ID_RE.test(rest)) return json({ error: "Invalid canvas ID." }, 400);
        const canvas = await getCanvas(actor, rest, options.tenantDb);
        if (!canvas) return json({ error: "Canvas not found." }, 404);
        return json({ canvas });
      }
      if (req.method === "POST" && rest.endsWith("/resolve")) {
        const canvasId = rest.slice(0, -"/resolve".length);
        if (!CANVAS_ID_RE.test(canvasId)) return json({ error: "Invalid canvas ID." }, 400);
        const body = await readJsonBody(req);
        if (body instanceof Response) return body;
        if (typeof body.field !== "string" || typeof body.value !== "string" || typeof body.requestId !== "string") {
          return json({ error: "field, value, and requestId are required." }, 400);
        }
        const canvas = await resolveCanvasConflict(
          actor,
          canvasId,
          { field: body.field, value: body.value, requestId: body.requestId },
          options.tenantDb,
        );
        return json({ canvas });
      }
      if (req.method === "POST" && rest.endsWith("/promote")) {
        const canvasId = rest.slice(0, -"/promote".length);
        if (!CANVAS_ID_RE.test(canvasId)) return json({ error: "Invalid canvas ID." }, 400);
        const org = currentOrg();
        if (!org) return json({ error: "Workspace context is required." }, 400);
        const body = await readJsonBody(req);
        if (body instanceof Response) return body;
        const targetOrgId = Number(body.targetOrgId);
        const selectedFacets = Array.isArray(body.selectedFacets) ? body.selectedFacets.map(String) : [];
        if (!Number.isSafeInteger(targetOrgId) || targetOrgId < 1) {
          return json({ error: "Provide a valid targetOrgId." }, 400);
        }
        const promoted = await promoteCanvasToTeam(
          actor,
          org,
          canvasId,
          {
            targetOrgId,
            selectedFacets,
            includePlan: body.includePlan !== false,
            includeObjective: body.includeObjective !== false,
          },
          { sourceDb: options.tenantDb, centralDb: options.centralDb },
        );
        return json(promoted, 201);
      }
    }

    return json({ error: "not found" }, 404);
  } catch (error) {
    if (error instanceof WorkboardError) {
      return json({ error: error.message, code: error.code }, error.status);
    }
    throw error;
  }
}
