// In-memory, explicitly simulated data for the local preview only. Production
// never imports this module; no native process or permission is controlled.
import { randomBytes } from "node:crypto";
import { operationDigest } from "../gateway/src/execution-attention-model";

const workspaces = new Map<number, ReturnType<typeof seed>>();
const taskOne = `task_${"1".repeat(32)}`, taskTwo = `task_${"2".repeat(32)}`, taskThree = `task_${"3".repeat(32)}`;
function seed(email: string) {
  const now = Date.now(), at = (ago: number) => new Date(now - ago).toISOString();
  const runtime = { id: `ert_${"1".repeat(32)}`, product: "claude-code", host: "Example Lenovo", profile: "Default", mode: "permission-hook", status: "online", paired: true, capable: true, canReview: true, reviewer: email, lastSeenAt: at(2000), createdAt: at(86400000), version: "Local preview adapter" };
  const codexRuntime = { id: `ert_${"2".repeat(32)}`, product: "codex", host: "MacBook Pro", profile: "Default", mode: "codex-permission-hook", status: "online", paired: true, capable: true, canReview: true, reviewer: email, lastSeenAt: at(5000), createdAt: at(43200000), version: "Local preview adapter" };
  const operation = { tool: "Bash", command: "bun test test/actions.test.ts", cwd: "/work/example-engram", resources: ["test/actions.test.ts"] };
  const native = { id: `ear_${"1".repeat(32)}`, runtimeId: runtime.id, product: runtime.product, host: runtime.host, profile: runtime.profile, taskId: taskOne, runId: "sample-run-1", sessionId: "sample-session-1", nativeRequestId: "sample-request-1", kind: "permission", title: "Run the activity reporting tests", summary: "Illustrative request: run repository test code with this session’s existing access.", reason: "The example agent is checking the activity changes.", project: "Example Engram", operation, operationDigest: operationDigest(operation), scopeRedacted: false, status: "pending", createdAt: at(45000), updatedAt: at(2000), expiresAt: new Date(now + 600000).toISOString(), canDecide: true, decisionUnavailableReason: null, source: "native", lastConfirmedAt: at(2000), decision: null as string | null, decidedAt: null as string | null, decidedBy: null as string | null };
  const questionOp = { tool: "AskUserQuestion", cwd: "/work/example-billing", arguments: { question: "Should **billing retry webhooks** fire immediately after a 429 or wait with exponential backoff?", options: ["Exponential backoff (Recommended)", "Immediate retry once", "Pause and inspect logs"], branch: "feat/webhook-retries", recentTools: ["Read", "Grep", "Bash"] } };
  const question = { id: `ear_${"3".repeat(32)}`, runtimeId: codexRuntime.id, product: codexRuntime.product, host: codexRuntime.host, profile: codexRuntime.profile, taskId: taskOne, runId: "sample-run-2", sessionId: "sample-session-2", nativeRequestId: "sample-request-2", kind: "question", title: "Webhook retry policy question", summary: "Should **billing retry webhooks** fire immediately after a 429 or wait with exponential backoff?", reason: "Preparing the retry worker update in `feat/webhook-retries`.", project: "Example Billing", operation: questionOp, operationDigest: operationDigest(questionOp), scopeRedacted: false, status: "pending", createdAt: at(95000), updatedAt: at(4000), expiresAt: new Date(now + 1800000).toISOString(), canDecide: false, decisionUnavailableReason: "Reply or queue a steering note for this session.", source: "native", lastConfirmedAt: at(4000), decision: null as string | null, decidedAt: null as string | null, decidedBy: null as string | null };
  const blocked = { ...native, id: `ear_${"2".repeat(32)}`, runtimeId: null, nativeRequestId: null, taskId: taskTwo, product: "hermes", host: "Example Fleet VM", profile: "Research", kind: "blocked", title: "Waiting for source material", summary: "Illustrative report: the research agent needs the document owner to provide the missing source.", reason: "The requested source was not available to the agent.", operation: {}, operationDigest: "2".repeat(64), source: "reported", canDecide: false, decisionUnavailableReason: "Handle this blocker in the agent’s native session.", expiresAt: null };
  blocked.project = "Example Research";
  const checkpoint = (id: string, record: any, completed = false) => ({ id: `cp_${id.slice(-32)}`, lineage: "main", revision: 1, trigger: completed ? "completed" : "plan", savedAt: at(60000), savedBy: "Example Codex", harness: "codex", runId: "sample-run-1", record });
  const record = { objective: "Illustrative: make activity reporting easier to understand.", next: "Run the reporting tests, then review the result.", plan: [{ id: "s1", step: "Review the reporting model", status: "done" }, { id: "s2", step: "Verify the reporting tests", status: "doing" }], decisions: [{ text: "Keep observed work separate from agent reports." }], constraints: ["No production changes in this example."], blockers: [], questions: [], refs: [{ kind: "path", path: "test/actions.test.ts" }] };
  const jobs = [
    { id: taskOne, title: "Improve live activity reporting", project: "Example Engram", state: "open", objective: record.objective, currentStep: "Claude Code is waiting to run tests; Codex is reviewing the example changes.", next: record.next, lastSignalAt: at(2000), updatedAt: at(2000), attentionCount: 1, pendingRequestCount: 1, contributors: [{ agent: "Example Codex", product: "codex", lastSignalAt: at(22000) }, { agent: "Example Claude Code", product: "claude-code", host: runtime.host, profile: runtime.profile, lastSignalAt: at(2000) }], source: "reported", reportingQuiet: false, lineages: 1, blockers: [], questions: [], requests: [native.id] },
    { id: taskTwo, title: "Prepare a research summary", project: "Example Research", state: "open", objective: "Illustrative: summarize approved source documents.", currentStep: "Waiting for the missing source document.", next: "Ask the document owner for the source.", lastSignalAt: at(1200000), updatedAt: at(1200000), attentionCount: 1, pendingRequestCount: 0, contributors: [{ agent: "Example Hermes", product: "hermes", host: "Example Fleet VM", profile: "Research", lastSignalAt: at(1200000) }], source: "reported", reportingQuiet: true, lineages: 1, blockers: [blocked.summary], questions: [], requests: [blocked.id] },
    { id: taskThree, title: "Review the example release notes", project: "Example Engram", state: "completed", objective: "Illustrative: review the release summary.", currentStep: "Example review completed.", next: "No further work recorded.", lastSignalAt: at(7200000), updatedAt: at(7200000), attentionCount: 0, pendingRequestCount: 0, contributors: [{ agent: "Example Codex", product: "codex", lastSignalAt: at(7200000) }], source: "reported", reportingQuiet: true, lineages: 1, blockers: [], questions: [], requests: [] },
  ];
  const details = new Map(jobs.map(job => {
    const cp = checkpoint(job.id, job.id === taskOne ? record : { ...record, objective: job.objective, next: job.next, blockers: job.blockers }, job.state === "completed");
    return [job.id, { job, task: { id: job.id, title: job.title, project: job.project, status: job.state === "completed" ? "closed" : "open", updatedAt: job.updatedAt }, current: cp, history: [cp], lineages: [{ lineage: "main", checkpointId: cp.id, revision: 1, savedAt: cp.savedAt }], moreHistory: false,
      actions: job.id === taskOne ? [{ id: "sample-action-1", agent: "Example Codex", harness: "codex", tool: "agent.task", taskTitle: job.title, currentStep: "Reviewing the example changes", summary: "Reviewing the example changes", status: "running", evidence: "reported", recordedAt: at(22000), occurredAt: at(22000), runId: "sample-run-1" }] : [], requests: [] as any[] }];
  }));
  return { runtimes: [runtime, codexRuntime] as any[], requests: [native, question, blocked] as any[], details, events: new Map<string, any[]>([[native.id, [{ id: "1", type: "request_received", detail: "Illustrative native permission request received.", actor: "Example Claude Code", at: native.createdAt }]], [question.id, [{ id: "q1", type: "request_received", detail: "Illustrative agent question received.", actor: "Example Codex", at: question.createdAt }]], [blocked.id, [{ id: "2", type: "reported", detail: blocked.summary, actor: "Example Hermes", at: blocked.createdAt }]]]) };
}
export async function devWorkBoard(req: Request, session: any): Promise<Response | null> {
  const url = new URL(req.url), path = url.pathname;
  if (!(path === "/api/attention" || path.startsWith("/api/attention/") || path === "/api/jobs" || path.startsWith("/api/jobs/"))) return null;
  const headers = { "Cache-Control": "no-store" }, json = (body: any, status = 200) => Response.json({ ...body, demo: true }, { status, headers });
  if (req.headers.get("x-engram-console") !== "1") return json({ error: "Use the local console." }, 403);
  let data = workspaces.get(session.org.id);
  if (!data) { data = seed(session.email || "sample@example.com"); workspaces.set(session.org.id, data); }
  const stamp = () => new Date().toISOString();
  const requestView = (row: any) => {
    const expired = row.expiresAt && Date.parse(row.expiresAt) <= Date.now() && ["pending", "decision_queued"].includes(row.status);
    return { ...row, status: expired ? "expired" : row.status, canDecide: row.canDecide && !expired && row.status === "pending" };
  };
  const detail = (row: any) => ({ request: requestView(row), runtime: data!.runtimes.find(runtime => runtime.id === row.runtimeId) || null, events: data!.events.get(row.id) || [] });
  if (path === "/api/attention/runtimes") {
    if (req.method === "GET") return json({ runtimes: data.runtimes, serverNow: stamp() });
    if (req.method === "POST") {
      const input = await req.json().catch(() => null);
      if (!input || !["claude-code", "codex", "openclaw"].includes(input.product) || !input.host?.trim() || !input.profile?.trim()) return json({ error: "Choose an agent, machine and profile." }, 400);
      const runtime = { ...data.runtimes[0], ...input, id: `ert_${randomBytes(16).toString("hex")}`, status: "paired", paired: false, capable: false, canReview: true, lastSeenAt: null, createdAt: stamp() };
      data.runtimes.push(runtime);
      return json({ runtime, pairingCode: `epc_${randomBytes(32).toString("base64url")}`, expiresAt: new Date(Date.now() + 600000).toISOString() }, 201);
    }
  }
  const steer = path.match(/^\/api\/attention\/runtimes\/([^/]+)\/steer$/);
  if (steer && req.method === "POST") {
    const row = data.runtimes.find(runtime => runtime.id === steer[1]);
    if (!row) return json({ error: "Runtime not found." }, 404);
    const input = await req.json().catch(() => null);
    if (!input || typeof input.note !== "string" || !input.note.trim()) return json({ error: "Enter a steering note." }, 400);
    return json({ steer: { id: `est_${randomBytes(16).toString("hex")}`, runtimeId: row.id, note: input.note.trim(), rememberRule: Boolean(input.rememberRule), status: "queued", createdAt: stamp() } }, 201);
  }
  const revoke = path.match(/^\/api\/attention\/runtimes\/([^/]+)\/revoke$/);
  if (revoke && req.method === "POST") {
    const row = data.runtimes.find(runtime => runtime.id === revoke[1]);
    if (!row) return json({ error: "Runtime not found." }, 404);
    row.status = "revoked"; row.capable = false; row.canReview = false;
    for (const request of data.requests) if (request.runtimeId === row.id) { request.canDecide = false; request.decisionUnavailableReason = "Runtime pairing was revoked."; }
    return json({ revoked: true });
  }
  if (path === "/api/attention" && req.method === "GET") return json({ requests: data.requests.map(requestView), runtimes: data.runtimes, coverage: { paired: data.runtimes.filter(runtime => runtime.paired).length, online: data.runtimes.filter(runtime => runtime.status === "online").length }, serverNow: stamp() });
  const requestRoute = path.match(/^\/api\/attention\/([^/]+)(\/decision)?$/);
  if (requestRoute) {
    const row = data.requests.find(request => request.id === decodeURIComponent(requestRoute[1]));
    if (!row) return json({ error: "Request not found." }, 404);
    if (req.method === "GET" && !requestRoute[2]) return json(detail(row));
    if (req.method === "POST" && requestRoute[2]) {
      const input = await req.json().catch(() => null);
      if (!input || !["approve", "deny"].includes(input.choice) || input.operationDigest !== row.operationDigest) return json({ error: "Review the exact current operation." }, 409);
      if (!requestView(row).canDecide) return json({ error: "This request cannot be decided here." }, 409);
      row.status = "decision_queued"; row.canDecide = false; row.decision = input.choice; row.decidedAt = row.updatedAt = stamp(); row.decidedBy = session.email;
      data.events.get(row.id)?.push({ id: "3", type: "decision_queued", detail: "Sample decision saved. No native action was performed.", actor: session.email, at: stamp() });
      return json(detail(row));
    }
  }
  function jobDetail(id: string) {
    const entry = data!.details.get(id); if (!entry) return null;
    const requests = data!.requests.filter(request => request.taskId === id).map(requestView);
    const pending = requests.filter(request => request.kind === "permission" && request.status === "pending");
    return { ...entry, job: { ...entry.job, pendingRequestCount: pending.length, attentionRequestId: pending[0]?.id ?? null, attentionCount: pending.length + entry.job.blockers.length + entry.job.questions.length }, requests, serverNow: stamp() };
  }
  if (path === "/api/jobs" && req.method === "GET") return json({ jobs: [...data.details.keys()].map(id => jobDetail(id)!.job), more: false, serverNow: stamp() });
  const jobRoute = path.match(/^\/api\/jobs\/([^/]+)$/);
  if (jobRoute && req.method === "GET") { const entry = jobDetail(decodeURIComponent(jobRoute[1])); return entry ? json(entry) : json({ error: "Job not found." }, 404); }
  return json({ error: "Method not allowed." }, 405);
}
