import { randomBytes } from "node:crypto";
import type postgres from "postgres";
import { requireHostedWriteAccess } from "./billing";
import { pageMatchesSpheres } from "./connection-scopes";
import { dataSql, sql, usingOrgPool } from "./db";
import { publishHandoffEvent } from "./handoff-triggers";
import { publishWorkspaceEvent } from "./live-stream";
import { nativeMergeCanvasCrdt } from "./native-core";
import { getOrg, memberInOrg, type Org } from "./orgs";
import { canUseTool, DEFAULT_POLICIES, hasOauthScope, isHuman, normalizeToken, parsePolicies, type TokenRecord } from "./policies";
import { redactSecrets } from "./redact";

export type VectorClock = Record<string, number>;

export interface MvBranch<T = string> {
  value: T;
  clock: VectorClock;
  actor: string;
  updated_at_ms: number;
}

export interface MvRegister<T = string> {
  branches: MvBranch<T>[];
}

export interface PlanStepCrdt {
  id: string;
  step: string;
  status: string;
  clock: VectorClock;
  actor: string;
  updated_at_ms: number;
}

export interface CanvasCrdtState {
  objective: MvRegister<string>;
  next: MvRegister<string>;
  facets: Record<string, MvRegister<string>>;
  plan: Record<string, PlanStepCrdt>;
  signals: string[];
  removed_signals: string[];
  clock: VectorClock;
}

export interface WorkCanvasRecord {
  id: string;
  orgId: number;
  taskId: string | null;
  title: string;
  project: string | null;
  sphere: string;
  status: "open" | "closed" | "deleted";
  crdtState: CanvasCrdtState;
  conflicts: Array<{ field: string; branches: MvBranch<string>[] }>;
  promotedFromOrg: number | null;
  promotedFromCanvas: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export class WorkboardError extends Error {
  constructor(message: string, public status = 400, public code = "invalid_request") {
    super(message);
  }
}

export function clockDominatesOrEq(a: VectorClock, b: VectorClock): boolean {
  for (const [k, v] of Object.entries(b)) {
    if ((a[k] ?? 0) < v) return false;
  }
  return true;
}

export function clockStrictlyDominates(a: VectorClock, b: VectorClock): boolean {
  if (!clockDominatesOrEq(a, b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if ((a[k] ?? 0) !== (b[k] ?? 0)) return true;
  }
  return false;
}

export function clockJoin(a: VectorClock, b: VectorClock): VectorClock {
  const merged: VectorClock = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if ((merged[k] ?? 0) < v) merged[k] = v;
  }
  return merged;
}

function mergeMvRegister<T>(a: MvRegister<T>, b: MvRegister<T>): MvRegister<T> {
  const combined = [...(a.branches ?? []), ...(b.branches ?? [])];
  const survivors: MvBranch<T>[] = [];
  for (let i = 0; i < combined.length; i++) {
    const candidate = combined[i];
    const dominated = combined.some((other, j) => i !== j && clockStrictlyDominates(other.clock, candidate.clock));
    if (dominated) continue;
    const existing = survivors.find(s => s.value === candidate.value);
    if (existing) {
      existing.clock = clockJoin(existing.clock, candidate.clock);
      if (candidate.updated_at_ms > existing.updated_at_ms) {
        existing.updated_at_ms = candidate.updated_at_ms;
        existing.actor = candidate.actor;
      }
    } else {
      survivors.push({ ...candidate, clock: { ...candidate.clock } });
    }
  }
  survivors.sort((x, y) => (y.updated_at_ms - x.updated_at_ms) || x.actor.localeCompare(y.actor));
  return { branches: survivors };
}

/** Pure-TS implementation matching crates/engram-core/src/crdt.rs 1:1. */
export function tsMergeCanvasCrdt(a: CanvasCrdtState, b: CanvasCrdtState): CanvasCrdtState {
  const objective = mergeMvRegister(a.objective, b.objective);
  const next = mergeMvRegister(a.next, b.next);

  const facets: Record<string, MvRegister<string>> = {};
  const facetKeys = new Set([...Object.keys(a.facets ?? {}), ...Object.keys(b.facets ?? {})]);
  for (const key of [...facetKeys].sort()) {
    const fa = a.facets?.[key];
    const fb = b.facets?.[key];
    if (fa && fb) facets[key] = mergeMvRegister(fa, fb);
    else if (fa) facets[key] = mergeMvRegister(fa, { branches: [] });
    else if (fb) facets[key] = mergeMvRegister({ branches: [] }, fb);
  }

  const plan: Record<string, PlanStepCrdt> = { ...(a.plan ?? {}) };
  for (const [id, bStep] of Object.entries(b.plan ?? {})) {
    const aStep = plan[id];
    if (!aStep) {
      plan[id] = { ...bStep, clock: { ...bStep.clock } };
    } else {
      const takeB = clockStrictlyDominates(bStep.clock, aStep.clock)
        ? true
        : clockStrictlyDominates(aStep.clock, bStep.clock)
          ? false
          : bStep.updated_at_ms !== aStep.updated_at_ms
            ? bStep.updated_at_ms > aStep.updated_at_ms
            : bStep.actor > aStep.actor;
      if (takeB) plan[id] = { ...bStep, clock: { ...bStep.clock } };
    }
  }

  const removedSet = new Set([...(a.removed_signals ?? []), ...(b.removed_signals ?? [])]);
  const signals = [...new Set([...(a.signals ?? []), ...(b.signals ?? [])])].filter(s => !removedSet.has(s)).sort();
  const removed_signals = [...removedSet].filter(s => !signals.includes(s)).sort();

  return {
    objective,
    next,
    facets,
    plan,
    signals,
    removed_signals,
    clock: clockJoin(a.clock ?? {}, b.clock ?? {}),
  };
}

export function mergeCanvasCrdt(a: CanvasCrdtState, b: CanvasCrdtState): CanvasCrdtState {
  return nativeMergeCanvasCrdt<CanvasCrdtState>(a, b) ?? tsMergeCanvasCrdt(a, b);
}

export function detectCanvasConflicts(state: CanvasCrdtState): Array<{ field: string; branches: MvBranch<string>[] }> {
  const conflicts: Array<{ field: string; branches: MvBranch<string>[] }> = [];
  if (state.objective.branches.length > 1) {
    conflicts.push({ field: "objective", branches: state.objective.branches });
  }
  if (state.next.branches.length > 1) {
    conflicts.push({ field: "next", branches: state.next.branches });
  }
  for (const [key, reg] of Object.entries(state.facets ?? {})) {
    if (reg.branches.length > 1) {
      conflicts.push({ field: `facets.${key}`, branches: reg.branches });
    }
  }
  return conflicts;
}

function emptyCanvasState(objective = "", next = "", actor = "system", nowMs = Date.now()): CanvasCrdtState {
  const initClock: VectorClock = { [actor]: 1 };
  return {
    objective: { branches: objective ? [{ value: objective, clock: { ...initClock }, actor, updated_at_ms: nowMs }] : [] },
    next: { branches: next ? [{ value: next, clock: { ...initClock }, actor, updated_at_ms: nowMs }] : [] },
    facets: {},
    plan: {},
    signals: [],
    removed_signals: [],
    clock: initClock,
  };
}

function cleanText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new WorkboardError(`${field} must be a string.`);
  const trimmed = redactSecrets(value.trim());
  if (!trimmed || trimmed.length > max) throw new WorkboardError(`${field} must be 1–${max} characters.`);
  return trimmed;
}

function mapCanvasRow(row: any): WorkCanvasRecord {
  const crdtState = row.crdt_state as CanvasCrdtState;
  return {
    id: String(row.id),
    orgId: Number(row.org_id),
    taskId: row.task_id ? String(row.task_id) : null,
    title: String(row.title),
    project: row.project ? String(row.project) : null,
    sphere: row.sphere ? String(row.sphere) : "work",
    status: row.status,
    crdtState,
    conflicts: detectCanvasConflicts(crdtState),
    promotedFromOrg: row.promoted_from_org === null || row.promoted_from_org === undefined ? null : Number(row.promoted_from_org),
    promotedFromCanvas: row.promoted_from_canvas ? String(row.promoted_from_canvas) : null,
    createdBy: String(row.created_by),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export interface CanvasMutationInput {
  canvasId?: string;
  taskId?: string;
  requestId: string;
  title?: string;
  project?: string;
  sphere?: string;
  objective?: string;
  next?: string;
  facets?: Record<string, string>;
  plan?: Array<{ id: string; step: string; status: string }>;
  addSignals?: string[];
  removeSignals?: string[];
  status?: "open" | "closed";
  baseClock?: VectorClock;
}

export async function applyCanvasMutation(
  token: TokenRecord,
  input: CanvasMutationInput,
  tenantDb: postgres.Sql = dataSql(),
  centralDb: postgres.Sql = sql,
): Promise<{ canvas: WorkCanvasRecord; duplicate: boolean }> {
  const actor = normalizeToken(token);
  if (!hasOauthScope(actor, "memory:write") || !actor.canWrite || !canUseTool(actor, "checkpoint_task", DEFAULT_POLICIES)) {
    throw new WorkboardError("This connection is read only.", 403, "write_denied");
  }
  const requestId = cleanText(input.requestId, "requestId", 128);
  const sphere = (input.sphere?.trim().toLowerCase() || (input.project ? `project:${input.project.trim().toLowerCase()}` : "work")).slice(0, 48);
  if (!pageMatchesSpheres({ sphere }, actor.spheres)) {
    throw new WorkboardError("This connection is not scoped for that canvas compartment.", 403, "forbidden");
  }

  let newlyAddedSignals: string[] = [];
  const res = await tenantDb.begin(async tx => {
    const db = tx as unknown as postgres.Sql;
    const priorOp = await db`
      SELECT canvas_id FROM work_canvas_ops
      WHERE org_id = ${actor.orgId} AND actor = ${actor.name} AND request_id = ${requestId}`;
    if (priorOp[0]) {
      const existing = await db`SELECT * FROM work_canvases WHERE org_id = ${actor.orgId} AND id = ${priorOp[0].canvas_id}`;
      if (existing[0]) return { canvas: mapCanvasRow(existing[0]), duplicate: true };
    }

    const nowMs = Date.now();
    let row: any;
    let currentState: CanvasCrdtState;
    let canvasId = input.canvasId?.trim();

    if (canvasId) {
      const rows = await db`SELECT * FROM work_canvases WHERE org_id = ${actor.orgId} AND id = ${canvasId} FOR UPDATE`;
      if (!rows[0]) throw new WorkboardError("Canvas not found.", 404, "not_found");
      row = rows[0];
      currentState = row.crdt_state as CanvasCrdtState;
    } else {
      const title = cleanText(input.title ?? input.objective ?? "Work canvas", "title", 120);
      canvasId = `cnv_${randomBytes(12).toString("base64url")}`;
      currentState = emptyCanvasState("", "", actor.name, nowMs);
      currentState.clock = {};
      row = {
        id: canvasId,
        org_id: actor.orgId,
        task_id: input.taskId ?? null,
        title,
        project: input.project ?? null,
        sphere,
        status: "open",
        promoted_from_org: null,
        promoted_from_canvas: null,
        created_by: actor.name,
        created_at: new Date(nowMs),
        updated_at: new Date(nowMs),
      };
    }

    const baseClock = input.baseClock ?? currentState.clock ?? {};
    const mergedClock = clockJoin(currentState.clock ?? {}, baseClock);
    const nextTick = (mergedClock[actor.name] ?? 0) + 1;
    const writeClock: VectorClock = { ...baseClock, [actor.name]: nextTick };

    const delta: CanvasCrdtState = {
      objective: input.objective !== undefined
        ? { branches: [{ value: cleanText(input.objective, "objective", 500), clock: { ...writeClock }, actor: actor.name, updated_at_ms: nowMs }] }
        : currentState.objective,
      next: input.next !== undefined
        ? { branches: [{ value: cleanText(input.next, "next", 400), clock: { ...writeClock }, actor: actor.name, updated_at_ms: nowMs }] }
        : currentState.next,
      facets: {},
      plan: {},
      signals: (input.addSignals ?? []).map(s => s.trim().toLowerCase()).filter(Boolean),
      removed_signals: (input.removeSignals ?? []).map(s => s.trim().toLowerCase()).filter(Boolean),
      clock: writeClock,
    };

    for (const [k, v] of Object.entries(input.facets ?? {})) {
      const key = k.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(key)) continue;
      delta.facets[key] = {
        branches: [{ value: cleanText(v, `facets.${key}`, 1200), clock: { ...writeClock }, actor: actor.name, updated_at_ms: nowMs }],
      };
    }

    for (const step of input.plan ?? []) {
      delta.plan[step.id] = {
        id: step.id,
        step: cleanText(step.step, `plan.${step.id}.step`, 240),
        status: step.status || "todo",
        clock: { ...writeClock },
        actor: actor.name,
        updated_at_ms: nowMs,
      };
    }

    // Apply signal removals cleanly even across concurrent writers.
    const nextStateBase: CanvasCrdtState = {
      ...currentState,
      signals: (currentState.signals ?? []).filter(s => !delta.removed_signals.includes(s)),
      removed_signals: [...new Set([...(currentState.removed_signals ?? []), ...delta.removed_signals])],
    };
    const nextState = mergeCanvasCrdt(nextStateBase, delta);
    const prevSignals = new Set(currentState.signals ?? []);
    newlyAddedSignals = nextState.signals.filter(s => !prevSignals.has(s));

    const updatedTitle = input.title ? cleanText(input.title, "title", 120) : row.title;
    const nextStatus = input.status === "closed" ? "closed" : (input.status === "open" ? "open" : (row.status === "closed" ? "closed" : "open"));
    const opId = `cop_${randomBytes(12).toString("base64url")}`;
    const [saved] = await db`
      INSERT INTO work_canvases (id, org_id, task_id, title, project, sphere, status, crdt_state, created_by)
      VALUES (${canvasId}, ${actor.orgId}, ${row.task_id}, ${updatedTitle}, ${input.project ?? row.project}, ${row.sphere}, ${nextStatus}, ${db.json(nextState as unknown as postgres.JSONValue)}, ${row.created_by})
      ON CONFLICT (id) DO UPDATE SET
        title = EXCLUDED.title,
        project = COALESCE(EXCLUDED.project, work_canvases.project),
        task_id = COALESCE(EXCLUDED.task_id, work_canvases.task_id),
        status = EXCLUDED.status,
        crdt_state = EXCLUDED.crdt_state,
        updated_at = clock_timestamp()
      RETURNING *`;

    await db`
      INSERT INTO work_canvas_ops (id, org_id, canvas_id, actor, request_id, clock, patch)
      VALUES (${opId}, ${actor.orgId}, ${canvasId}, ${actor.name}, ${requestId}, ${db.json(writeClock as unknown as postgres.JSONValue)}, ${db.json(delta as unknown as postgres.JSONValue)})`;

    return { canvas: mapCanvasRow(saved), duplicate: false };
  });

  if (!res.duplicate && newlyAddedSignals.length) {
    for (const signal of newlyAddedSignals) {
      await publishHandoffEvent({
        orgId: actor.orgId,
        kind: "handoff",
        taskId: res.canvas.taskId,
        actor: actor.name,
        signal,
        sphere: res.canvas.sphere,
        summary: res.canvas.crdtState.next.branches[0]?.value ?? res.canvas.title,
        payload: { canvasId: res.canvas.id, title: res.canvas.title, project: res.canvas.project },
      }, { db: centralDb }).catch(() => {});
    }
  }

  publishWorkspaceEvent(actor.orgId, "workboard", { canvasId: res.canvas.id });
  return res;
}

export async function resolveCanvasConflict(
  token: TokenRecord,
  canvasId: string,
  input: { field: string; value: string; requestId: string },
  tenantDb: postgres.Sql = dataSql(),
): Promise<WorkCanvasRecord> {
  const actor = normalizeToken(token);
  const requestId = cleanText(input.requestId, "requestId", 128);
  const value = cleanText(input.value, "value", 1200);
  const nowMs = Date.now();

  const resolved = await tenantDb.begin(async tx => {
    const db = tx as unknown as postgres.Sql;
    const rows = await db`SELECT * FROM work_canvases WHERE org_id = ${actor.orgId} AND id = ${canvasId} FOR UPDATE`;
    if (!rows[0]) throw new WorkboardError("Canvas not found.", 404, "not_found");
    const state = rows[0].crdt_state as CanvasCrdtState;
    if (!pageMatchesSpheres({ sphere: String(rows[0].sphere ?? "work") }, actor.spheres)) {
      throw new WorkboardError("Canvas is outside this connection's compartment scope.", 403, "forbidden");
    }

    let joinedClock = { ...(state.clock ?? {}) };
    const collectBranches = (reg?: MvRegister<string>) => {
      for (const br of reg?.branches ?? []) joinedClock = clockJoin(joinedClock, br.clock);
    };
    if (input.field === "objective") collectBranches(state.objective);
    else if (input.field === "next") collectBranches(state.next);
    else if (input.field.startsWith("facets.")) collectBranches(state.facets?.[input.field.slice(7)]);
    else throw new WorkboardError("Unsupported conflict field. Use objective, next, or facets.<key>.");

    joinedClock[actor.name] = (joinedClock[actor.name] ?? 0) + 1;
    const resolvedBranch: MvBranch<string> = { value, clock: joinedClock, actor: actor.name, updated_at_ms: nowMs };

    const nextState: CanvasCrdtState = {
      ...state,
      clock: joinedClock,
      ...(input.field === "objective" ? { objective: { branches: [resolvedBranch] } } : {}),
      ...(input.field === "next" ? { next: { branches: [resolvedBranch] } } : {}),
      ...(input.field.startsWith("facets.")
        ? { facets: { ...(state.facets ?? {}), [input.field.slice(7)]: { branches: [resolvedBranch] } } }
        : {}),
    };

    const [saved] = await db`
      UPDATE work_canvases SET crdt_state = ${db.json(nextState as unknown as postgres.JSONValue)}, updated_at = clock_timestamp()
      WHERE org_id = ${actor.orgId} AND id = ${canvasId}
      RETURNING *`;

    await db`
      INSERT INTO work_canvas_ops (id, org_id, canvas_id, actor, request_id, clock, patch)
      VALUES (${`cop_${randomBytes(12).toString("base64url")}`}, ${actor.orgId}, ${canvasId}, ${actor.name}, ${requestId}, ${db.json(joinedClock as unknown as postgres.JSONValue)}, ${db.json({ resolvedField: input.field, value } as unknown as postgres.JSONValue)})
      ON CONFLICT (org_id, actor, request_id) DO NOTHING`;

    return mapCanvasRow(saved);
  });
  publishWorkspaceEvent(actor.orgId, "workboard", { canvasId });
  return resolved;
}

export async function listCanvases(
  token: TokenRecord,
  filter: { status?: string; sphere?: string; signal?: string; project?: string; limit?: number } = {},
  tenantDb: postgres.Sql = dataSql(),
): Promise<WorkCanvasRecord[]> {
  const actor = normalizeToken(token);
  const status = filter.status === "closed" || filter.status === "all" ? filter.status : "open";
  const limit = Math.max(1, Math.min(100, filter.limit ?? 30));
  const rows = await tenantDb`
    SELECT * FROM work_canvases
    WHERE org_id = ${actor.orgId}
      AND status <> 'deleted'
      AND (${status === "all"} OR status = ${status})
      AND (${filter.project ?? null}::text IS NULL OR lower(project) = lower(${filter.project ?? null}))
    ORDER BY updated_at DESC
    LIMIT ${limit}`;
  return rows
    .map(mapCanvasRow)
    .filter(c => pageMatchesSpheres({ sphere: c.sphere }, actor.spheres))
    .filter(c => !filter.sphere || c.sphere === filter.sphere.trim().toLowerCase())
    .filter(c => !filter.signal || c.crdtState.signals.includes(filter.signal.trim().toLowerCase()));
}

export async function getCanvas(
  token: TokenRecord,
  canvasId: string,
  tenantDb: postgres.Sql = dataSql(),
): Promise<WorkCanvasRecord | null> {
  const actor = normalizeToken(token);
  const rows = await tenantDb`SELECT * FROM work_canvases WHERE org_id = ${actor.orgId} AND id = ${canvasId} AND status <> 'deleted'`;
  if (!rows[0]) return null;
  const canvas = mapCanvasRow(rows[0]);
  if (!pageMatchesSpheres({ sphere: canvas.sphere }, actor.spheres)) {
    throw new WorkboardError("Canvas is outside this connection's compartment scope.", 403, "forbidden");
  }
  return canvas;
}

export async function matchCanvasForPickup(
  token: TokenRecord,
  query: { project?: string; signal?: string; sphere?: string } = {},
  tenantDb: postgres.Sql = dataSql(),
): Promise<{ mode: "auto" | "picker" | "none"; canvas?: WorkCanvasRecord; candidates: WorkCanvasRecord[] }> {
  const candidates = await listCanvases(token, { status: "open", project: query.project, signal: query.signal, sphere: query.sphere, limit: 10 }, tenantDb);
  if (!candidates.length) return { mode: "none", candidates: [] };
  if (candidates.length === 1) return { mode: "auto", canvas: candidates[0], candidates };
  return { mode: "picker", candidates: candidates.slice(0, 5) };
}

/** One-click Personal -> Team canvas promotion (ADR D7): copies ONLY selected facets. */
export async function promoteCanvasToTeam(
  token: TokenRecord,
  sourceOrg: Pick<Org, "id" | "kind" | "dataDb">,
  canvasId: string,
  input: { targetOrgId: number; selectedFacets: string[]; includePlan?: boolean; includeObjective?: boolean },
  options: { centralDb?: postgres.Sql; sourceDb?: postgres.Sql; targetDb?: postgres.Sql } = {},
): Promise<{ promotionId: string; targetOrgId: number; targetCanvas: WorkCanvasRecord }> {
  const actor = normalizeToken(token);
  if (actor.kind !== "session" || !isHuman(actor) || !actor.email || actor.orgId !== sourceOrg.id) {
    throw new WorkboardError("Sign in as a workspace owner/member to promote a canvas to a team.", 403, "forbidden");
  }
  if (sourceOrg.kind !== "personal") {
    throw new WorkboardError("Only personal workspace canvases can be promoted to a team.", 400);
  }
  const centralDb = options.centralDb ?? sql;
  const targetOrg = await getOrg(input.targetOrgId, centralDb);
  if (!targetOrg || targetOrg.kind !== "team") {
    throw new WorkboardError("Choose a valid team workspace to promote into.", 404, "not_found");
  }
  const member = await memberInOrg(targetOrg.id, actor.email, centralDb);
  if (!member) {
    throw new WorkboardError("You are not a member of the target team workspace.", 403, "forbidden");
  }
  if (!parsePolicies(targetOrg.policies).acceptShares) {
    throw new WorkboardError("The target team workspace does not accept promoted shares.", 403, "forbidden");
  }
  await requireHostedWriteAccess(actor, { db: centralDb });

  const selectedKeys = [...new Set(input.selectedFacets.map(s => s.trim().toLowerCase()).filter(Boolean))];
  if (!selectedKeys.length && input.includePlan !== true && input.includeObjective !== true) {
    throw new WorkboardError("Select at least one facet, plan, or objective to promote.");
  }

  const readSource = options.sourceDb
    ? Promise.resolve(await getCanvas(actor, canvasId, options.sourceDb))
    : usingOrgPool(sourceOrg.dataDb, db => getCanvas(actor, canvasId, db));
  const sourceCanvas = await readSource;
  if (!sourceCanvas) throw new WorkboardError("Source canvas not found.", 404, "not_found");

  const nowMs = Date.now();
  const actorLabel = actor.email ?? actor.name;
  const teamClock: VectorClock = { [actorLabel]: 1 };
  const promotedFacets: Record<string, MvRegister<string>> = {};
  for (const key of selectedKeys) {
    const reg = sourceCanvas.crdtState.facets?.[key];
    if (!reg || !reg.branches.length) continue;
    promotedFacets[key] = {
      branches: [{
        value: redactSecrets(reg.branches[0].value),
        clock: { ...teamClock },
        actor: actorLabel,
        updated_at_ms: nowMs,
      }],
    };
  }

  const promotedState: CanvasCrdtState = {
    objective: input.includeObjective !== false && sourceCanvas.crdtState.objective.branches[0]
      ? { branches: [{ value: redactSecrets(sourceCanvas.crdtState.objective.branches[0].value), clock: { ...teamClock }, actor: actorLabel, updated_at_ms: nowMs }] }
      : { branches: [] },
    next: sourceCanvas.crdtState.next.branches[0]
      ? { branches: [{ value: redactSecrets(sourceCanvas.crdtState.next.branches[0].value), clock: { ...teamClock }, actor: actorLabel, updated_at_ms: nowMs }] }
      : { branches: [] },
    facets: promotedFacets,
    plan: input.includePlan !== false
      ? Object.fromEntries(Object.entries(sourceCanvas.crdtState.plan ?? {}).map(([id, step]) => [
        id,
        { id, step: redactSecrets(step.step), status: step.status, clock: { ...teamClock }, actor: actorLabel, updated_at_ms: nowMs },
      ]))
      : {},
    signals: [...sourceCanvas.crdtState.signals],
    removed_signals: [],
    clock: teamClock,
  };

  const targetCanvasId = `cnv_${randomBytes(12).toString("base64url")}`;
  const promotionId = `prm_${randomBytes(12).toString("base64url")}`;

  const writeTarget = async (targetDb: postgres.Sql) => {
    const [inserted] = await targetDb`
      INSERT INTO work_canvases (
        id, org_id, task_id, title, project, sphere, status, crdt_state,
        promoted_from_org, promoted_from_canvas, created_by
      ) VALUES (
        ${targetCanvasId}, ${targetOrg.id}, NULL, ${sourceCanvas.title}, ${sourceCanvas.project},
        'work', 'open', ${targetDb.json(promotedState as unknown as postgres.JSONValue)},
        ${sourceOrg.id}, ${sourceCanvas.id}, ${actor.email!}
      )
      RETURNING *`;
    await targetDb`
      INSERT INTO work_canvas_promotions (
        id, source_org, source_canvas_id, target_org, target_canvas_id,
        selected_facets, include_plan, promoted_by
      ) VALUES (
        ${promotionId}, ${sourceOrg.id}, ${sourceCanvas.id}, ${targetOrg.id}, ${targetCanvasId},
        ${targetDb.json(selectedKeys as unknown as postgres.JSONValue)}, ${input.includePlan !== false}, ${actor.email!}
      )`;
    return mapCanvasRow(inserted);
  };

  const targetCanvas = options.targetDb
    ? await writeTarget(options.targetDb)
    : await usingOrgPool(targetOrg.dataDb, writeTarget);

  publishWorkspaceEvent(sourceOrg.id, "workboard", { canvasId: sourceCanvas.id });
  publishWorkspaceEvent(targetOrg.id, "workboard", { canvasId: targetCanvas.id });
  return { promotionId, targetOrgId: targetOrg.id, targetCanvas };
}
