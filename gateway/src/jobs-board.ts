import type postgres from "postgres";
import { dataSql, sql } from "./db";
import { getTask, listTasks, ContinuationError } from "./continuation";
import { mapAction } from "./actions";
import { requirePerson, ExecutionAttentionError } from "./execution-attention-model";
import { listNativeExecutionRequests } from "./execution-attention";
import type { TokenRecord } from "./policies";

// Only saved task IDs and their explicit author/run pairs establish membership
// in a job. Titles, repositories, timestamps and product logos never do.
export function jobRunBindings(detail: any): { agent: string; runId: string }[] {
  const result = new Map<string, { agent: string; runId: string }>();
  for (const checkpoint of [detail.current, ...(detail.history ?? [])]) {
    if (checkpoint?.runId && checkpoint?.savedBy) result.set(JSON.stringify([checkpoint.savedBy, checkpoint.runId]), { agent: checkpoint.savedBy, runId: checkpoint.runId });
  }
  return [...result.values()];
}
const time = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
export function jobFromTask(detail: any, actions: any[] = [], requests: any[] = []) {
  const task = detail.task, current = detail.current, record = current?.record ?? {};
  const openRequests = requests.filter(request => !["completed", "denied", "expired", "cancelled", "answered_elsewhere", "response_window_ended"].includes(request.status));
  const needsHuman = openRequests.filter(request => request.status === "pending");
  const contributors = new Map<string, any>();
  for (const checkpoint of [...(detail.history ?? []), detail.current].filter(Boolean)) {
    if (checkpoint.savedBy) {
      const previous = contributors.get(checkpoint.savedBy);
      if (!previous || Date.parse(checkpoint.savedAt) >= Date.parse(previous.lastSignalAt)) contributors.set(checkpoint.savedBy, { agent: checkpoint.savedBy, product: checkpoint.harness ?? checkpoint.reportedSource ?? previous?.product ?? "other", lastSignalAt: checkpoint.savedAt });
    }
  }
  for (const action of actions) {
    const previous = contributors.get(action.agent);
    if (!previous || Date.parse(action.recordedAt) > Date.parse(previous.lastSignalAt)) contributors.set(action.agent, { agent: action.agent, product: action.harness ?? previous?.product ?? "other", lastSignalAt: action.recordedAt });
  }
  for (const request of requests) {
    const key = `runtime:${request.runtimeId}`;
    const lastSignalAt = request.lastConfirmedAt ?? request.updatedAt, previous = contributors.get(key);
    if (!previous || Date.parse(lastSignalAt) >= Date.parse(previous.lastSignalAt)) contributors.set(key, { agent: `${request.product} on ${request.host}`, product: request.product, host: request.host, profile: request.profile, lastSignalAt });
  }
  const taskActions = actions.filter(action => action.tool === "agent.task" && action.evidence === "reported");
  const failedRuns = new Map<string, any>();
  for (const action of taskActions.slice().sort((a,b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt))) failedRuns.set(JSON.stringify([action.agent,action.runId]), action);
  const failureCount = [...failedRuns.values()].filter(action => action.status === "failed").length;
  const latestAction = taskActions.slice().sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))[0];
  const lastSignalAt = [task.updatedAt, current?.savedAt, ...actions.map(action => action.recordedAt), ...requests.map(request => request.updatedAt)].filter(time).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? task.updatedAt;
  const heads = detail.lineages ?? [];
  const completedHeads = heads.every((head: any) => (head.checkpointId === current?.id ? current : (detail.history ?? []).find((checkpoint: any) => checkpoint.id === head.checkpointId))?.trigger === "completed");
  const closed = task.status === "closed" || !!task.closedAt;
  const state = closed ? completedHeads && heads.length ? "completed" : "closed" : "open";
  const blockers = Array.isArray(record.blockers) ? record.blockers : [], questions = Array.isArray(record.questions) ? record.questions : [];
  return {
    id: task.id, title: task.title, project: task.project ?? null, state, objective: record.objective ?? "",
    currentStep: latestAction?.status === "running" && latestAction.currentStep ? latestAction.currentStep : record.plan?.find((step: any) => step.status === "doing")?.step ?? record.next ?? null,
    next: record.next ?? null, updatedAt: task.updatedAt, lastSignalAt, attentionCount: needsHuman.length + blockers.length + questions.length + failureCount,
    contributors: [...contributors.values()], source: "reported", lineages: heads.length,
    blockers, questions, requests: requests.map(request => request.id), attentionRequestId: needsHuman[0]?.id ?? null, pendingRequestCount: needsHuman.length,
    reportingQuiet: Date.now() - Date.parse(lastSignalAt) > 15 * 60_000,
    contextIncomplete: !!detail.moreHistory,
  };
}
async function jobActions(detail: any, db: postgres.Sql) {
  const bindings = jobRunBindings(detail);
  if (!bindings.length) return [];
  const rows = await db`SELECT a.* FROM action_events a
    WHERE a.org_id = ${detail.workspaceId} AND EXISTS (
      SELECT 1 FROM jsonb_to_recordset(${db.json(bindings)}::jsonb) AS b(agent text, "runId" text)
      WHERE b.agent = a.agent AND b."runId" = a.run_id)
    ORDER BY a.recorded_at DESC, a.id DESC LIMIT 100`;
  return rows.map(mapAction);
}
export async function getJob(token: TokenRecord, taskId: string, db: postgres.Sql = sql, tenant: postgres.Sql = dataSql()) {
  const actor = requirePerson(token);
  const detail = await getTask(actor, taskId, tenant);
  const [actions, inbox] = await Promise.all([jobActions({ ...detail, workspaceId: actor.orgId }, db), listNativeExecutionRequests(actor, new URLSearchParams("status=all"), db)]);
  const requests = inbox.requests.filter(request => request.taskId === taskId);
  return { ...detail, job: jobFromTask(detail, actions, requests), actions, requests, serverNow: new Date().toISOString() };
}
export async function listJobs(token: TokenRecord, params: URLSearchParams, db: postgres.Sql = sql, tenant: postgres.Sql = dataSql()) {
  const actor = requirePerson(token), status = params.get("status") ?? "open";
  if (!["all", "open", "finished", "attention"].includes(status)) throw new ExecutionAttentionError("status must be all, open, finished or attention");
  const query = new URLSearchParams(params);
  query.set("status", status === "finished" ? "closed" : status === "all" ? "all" : "open");
  const listed = await listTasks(actor, query, tenant);
  const inbox = await listNativeExecutionRequests(actor, new URLSearchParams("status=all"), db);
  const jobs = await Promise.all(listed.tasks.map(async task => {
    const detail = await getTask(actor, task.id, tenant);
    const actions = await jobActions({ ...detail, workspaceId: actor.orgId }, db);
    return jobFromTask(detail, actions, inbox.requests.filter(request => request.taskId === task.id));
  }));
  return { jobs: status === "attention" ? jobs.filter(job => job.attentionCount > 0) : jobs, more: listed.more, serverNow: new Date().toISOString() };
}
export async function handleJobsApi(req: Request, token: TokenRecord, db: postgres.Sql = sql, tenant?: postgres.Sql) {
  const headers = { "Cache-Control": "no-store" };
  try {
    requirePerson(token);
    if (req.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405, headers: { ...headers, Allow: "GET" } });
    const url = new URL(req.url);
    if (url.pathname === "/api/jobs") return Response.json(await listJobs(token, url.searchParams, db, tenant ?? dataSql()), { headers });
    const match = url.pathname.match(/^\/api\/jobs\/(task_[a-f0-9]{32})$/);
    if (match) return Response.json(await getJob(token, match[1], db, tenant ?? dataSql()), { headers });
    return Response.json({ error: "not found" }, { status: 404, headers });
  } catch (error) {
    if (error instanceof ExecutionAttentionError || error instanceof ContinuationError) return Response.json({ error: error.message, code: error.code }, { status: error.status, headers });
    console.error("[jobs-board] request failed");
    return Response.json({ error: "Jobs are temporarily unavailable" }, { status: 503, headers });
  }
}
