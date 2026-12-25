import type postgres from "postgres";
import { dataSql, sql } from "./db";
import { getTask, getCheckpoint, getTasksCurrentAndRunBindings, listTasks } from "./continuation";
import { mapAction } from "./actions";
import { ExecutionAttentionError } from "./execution-attention-model";
import type { TokenRecord } from "./policies";

export function reportedAttentionId(taskId: string, checkpointId: string, kind: "blocked" | "question" | "failed", suffix: string | number) {
  return `erp_${taskId.slice(5)}_${checkpointId.slice(3)}_${{ blocked: "b", question: "q", failed: "f" }[kind]}_${suffix}`;
}
export function reportedAttentionCard(task: any, checkpoint: any, kind: "blocked" | "question" | "failed", summary: string, suffix: string | number, action?: any) {
  const product = action?.harness ?? checkpoint.harness ?? checkpoint.reportedSource ?? "other";
  return {
    id: reportedAttentionId(task.id, checkpoint.id, kind, suffix), kind,
    title: kind === "blocked" ? "Work is blocked" : kind === "question" ? "An agent has a question" : "An agent reported a failure",
    summary, reason: null, project: task.project ?? null, taskId: task.id, runId: action?.runId ?? checkpoint.runId ?? null,
    runtimeId: null, product, host: null, profile: null, agent: action?.agent ?? checkpoint.savedBy,
    sessionId: null, nativeRequestId: null, operation: {}, operationDigest: null, scopeRedacted: false,
    status: "pending", createdAt: action?.recordedAt ?? checkpoint.savedAt, updatedAt: action?.recordedAt ?? checkpoint.savedAt,
    expiresAt: null, decidedAt: null, decision: null, canDecide: false,
    decisionUnavailableReason: "This is an agent report. Continue in the native agent; Edith has no verified response channel for it.",
    source: "reported", lastConfirmedAt: action?.recordedAt ?? checkpoint.savedAt,
    handoff: { instructions: `Open ${action?.agent ?? checkpoint.savedBy ?? product} and continue the job “${task.title}”.` },
  };
}
function dedupeBindings(bindings: Array<{ agent: string; runId: string }>) {
  return [...new Map(bindings.filter(b => b?.agent && b?.runId).map(b => [JSON.stringify([b.agent, b.runId]), { agent: b.agent, runId: b.runId }])).values()];
}
async function latestFailedActionsForBindings(actor: TokenRecord, bindings: Array<{ agent: string; runId: string }>, db: postgres.Sql, limit?: number) {
  const unique = dedupeBindings(bindings);
  if (!unique.length) return [];
  const cap = limit ?? Math.max(50, unique.length);
  // A later task-level running/completed report supersedes a failure in the same run. We
  // never infer recovery, or a link to a job, from titles or project paths.
  const rows = await db`SELECT * FROM (
    SELECT DISTINCT ON (a.agent, a.run_id) a.* FROM action_events a
    WHERE a.org_id = ${actor.orgId} AND a.tool = 'agent.task' AND a.evidence = 'reported' AND EXISTS (
      SELECT 1 FROM jsonb_to_recordset(${db.json(unique)}::jsonb) AS b(agent text, "runId" text) WHERE b.agent = a.agent AND b."runId" = a.run_id)
    ORDER BY a.agent, a.run_id, a.recorded_at DESC, a.id DESC) latest WHERE latest.status = 'failed' LIMIT ${cap}`;
  return rows.map(mapAction);
}
async function latestFailedActions(actor: TokenRecord, detail: any, db: postgres.Sql) {
  const bindings = [detail.current, ...(detail.history ?? [])]
    .filter(checkpoint => checkpoint?.runId && checkpoint.savedBy)
    .map(checkpoint => ({ agent: checkpoint.savedBy, runId: checkpoint.runId }));
  return latestFailedActionsForBindings(actor, bindings, db, 50);
}
export async function listReportedAttention(token: TokenRecord, db: postgres.Sql = sql, tenant: postgres.Sql = dataSql()) {
  const listed = await listTasks(token, new URLSearchParams("status=open&limit=50"), tenant);
  if (!listed.tasks.length) return { requests: [], more: listed.more };
  const detailsByTask = await getTasksCurrentAndRunBindings(token, listed.tasks.map(task => task.id), tenant);
  const allBindings = dedupeBindings(listed.tasks.flatMap(task => detailsByTask.get(task.id)?.bindings ?? []));
  const failedActions = allBindings.length ? await latestFailedActionsForBindings(token, allBindings, db) : [];
  const failedByBinding = new Map<string, any>(
    failedActions.map(action => [JSON.stringify([action.agent, action.runId]), action]),
  );
  const requests = listed.tasks.flatMap(task => {
    const detail = detailsByTask.get(task.id);
    if (!detail) return [];
    const current = detail.current;
    const record = current.record;
    const taskFailed = detail.bindings
      .flatMap(binding => {
        const hit = failedByBinding.get(JSON.stringify([binding.agent, binding.runId]));
        return hit ? [hit] : [];
      })
      .slice(0, 50);
    return [
      ...(record.blockers ?? []).map((entry: string, index: number) => reportedAttentionCard(task, current, "blocked", entry, index)),
      ...(record.questions ?? []).map((entry: string, index: number) => reportedAttentionCard(task, current, "question", entry, index)),
      ...taskFailed.map(action => reportedAttentionCard(task, current, "failed", action.outcome ?? action.summary, action.id, action)),
    ];
  });
  return { requests, more: listed.more };
}
export async function getReportedAttention(token: TokenRecord, id: string, db: postgres.Sql = sql, tenant: postgres.Sql = dataSql()) {
  const match = id.match(/^erp_([a-f0-9]{32})_([a-f0-9]{32})_([bqf])_([a-f0-9-]+)$/);
  if (!match) throw new ExecutionAttentionError("Reported item not found", 404);
  const taskId = `task_${match[1]}`, checkpointId = `cp_${match[2]}`;
  const detail = await getTask(token, taskId, tenant), { checkpoint } = await getCheckpoint(token, taskId, checkpointId, tenant);
  const kind = ({ b: "blocked", q: "question", f: "failed" } as const)[match[3] as "b" | "q" | "f"];
  let action: any;
  let summary: string | undefined;
  if (kind === "failed") {
    action = (await latestFailedActions(token, detail, db)).find(entry => entry.id === match[4]);
    summary = action?.outcome ?? action?.summary;
  } else summary = (kind === "blocked" ? checkpoint.record.blockers : checkpoint.record.questions)?.[Number(match[4])];
  if (!summary) throw new ExecutionAttentionError("Reported item is no longer present in its source checkpoint", 404);
  const request = reportedAttentionCard(detail.task, checkpoint, kind, summary, match[4], action);
  const current = detail.current?.id === checkpoint.id && detail.task.status === "open";
  return { request: { ...request, status: current ? "pending" : "superseded", decisionUnavailableReason: current ? request.decisionUnavailableReason : "A newer checkpoint superseded this report. Check the job for its current state." }, runtime: null,
    events: [{ id: checkpoint.id, type: "reported", detail: "Reported in a saved job checkpoint; no native approval or answer channel was observed.", at: checkpoint.savedAt, actor: checkpoint.savedBy }] };
}
