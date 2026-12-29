import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { effectiveRequestStatus, operationDigest, parseNativeRequest, parseRuntimeInput, requestBinding, requirePerson, reviewUnavailable, runtimeLive, transitionNative } from "../gateway/src/execution-attention-model";
import { normalizeToken } from "../gateway/src/policies";
import { handleAttentionApi, handleExecutionRuntimeApi, listExecutionRequests } from "../gateway/src/execution-attention";
import { jobFromTask, jobRunBindings } from "../gateway/src/jobs-board";
import { listReportedAttention, reportedAttentionCard } from "../gateway/src/execution-reported";
import { redactSecrets } from "../gateway/src/redact";

const now = Date.parse("2026-11-29T12:00:00Z");
const person = normalizeToken({ name: "Ani", orgId: 7, role: "owner", kind: "session", email: "ani@example.test" });
const operation = { tool: "Bash", command: "bun test", cwd: "/work/engram", arguments: { command: "bun test" } };
const request = { nativeRequestId: "native-1", sessionId: "session-1", kind: "permission", title: "Run tests", summary: "Run repository tests", operation, operationDigest: operationDigest(operation) };
const runtime = { id: "runtime", reviewer_email: person.email, capable: true, secret_hash: "hash", last_seen_at: new Date(now), revoked_at: null };
const row = { operation, status: "pending", kind: "permission", scope_redacted: false, session_id: request.sessionId, native_request_id: request.nativeRequestId, operation_digest: request.operationDigest };

describe("native approval scope and authentication", () => {
  test("pins product and mode, refuses unsupported desktop/agent identities", () => {
    expect(parseRuntimeInput({ product: "claude-code", host: "Lenovo", profile: "default", mode: "permission-hook" }).product).toBe("claude-code");
    expect(parseRuntimeInput({ product: "codex", host: "Mac", profile: "default", mode: "codex-permission-hook" }).product).toBe("codex");
    expect(parseRuntimeInput({ product: "cursor", host: "Mac", profile: "default", mode: "cursor-before-shell" }).product).toBe("cursor");
    expect(parseRuntimeInput({ product: "gemini-cli", host: "Mac", profile: "default", mode: "gemini-before-tool" }).product).toBe("gemini-cli");
    expect(parseRuntimeInput({ product: "devin", host: "Mac", profile: "default", mode: "devin-pre-tool" }).product).toBe("devin");
    expect(parseRuntimeInput({ product: "antigravity", host: "Mac", profile: "default", mode: "antigravity-hook" }).product).toBe("antigravity");
    for (const product of ["hermes", "grok", "cursor", "windsurf", "other", "__proto__"]) expect(() => parseRuntimeInput({ product, host: "Mac", profile: "default", mode: "permission-hook" })).toThrow("do not support");
    expect(() => parseRuntimeInput({ product: "codex", host: "Mac", profile: "default", mode: "permission-hook" })).toThrow();
  });
  test("ordinary agent keys, OAuth roles and console-like bearer tokens cannot approve", async () => {
    for (const actor of [normalizeToken({ name: "agent", orgId: 7 }), normalizeToken({ ...person, kind: "token" }), normalizeToken({ ...person, kind: "oauth" })]) {
      expect(() => requirePerson(actor)).toThrow("signed-in");
      expect((await handleAttentionApi(new Request("https://example.test/api/attention"), actor)).status).toBe(403);
    }
    expect((await handleExecutionRuntimeApi(new Request("https://example.test/api/execution-runtime/heartbeat", { method: "POST", headers: { authorization: "Bearer eng_example_ordinary_mcp_token" }, body: "{}" }))).status).toBe(401);
  });
  test("canonical digest binds all arguments, cwd and tool while ignoring object key order", () => {
    const parsed = parseNativeRequest(request, now);
    expect(parsed.operationDigest).toBe(createHash("sha256").update('{"arguments":{"command":"bun test"},"command":"bun test","cwd":"/work/engram","tool":"Bash"}').digest("hex"));
    expect(parsed.operationDigest).toBe(operationDigest({ arguments: { command: "bun test" }, cwd: "/work/engram", command: "bun test", tool: "Bash" }));
    expect(() => parseNativeRequest({ ...request, operation: { ...operation, command: "bun publish" } }, now)).toThrow("digest");
    expect(() => requestBinding(row, { sessionId: "new-session", operationDigest: request.operationDigest })).toThrow("changed");
    expect(() => requestBinding(row, { sessionId: request.sessionId, operationDigest: "a".repeat(64) })).toThrow("changed");
  });
  test("redacted operations cannot be remotely approved", () => {
    const secretOp = { tool: "Bash", command: "echo sk-abcdefghijklmnopqrstuvwxyz12345" };
    const parsed = parseNativeRequest({ ...request, operation: secretOp, operationDigest: operationDigest(secretOp) }, now);
    expect(parsed.scopeRedacted).toBe(true);
    expect(JSON.stringify(parsed)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz12345");
    expect(reviewUnavailable({ ...row, scope_redacted: true }, runtime, person, now)).toContain("complete scope");
    for (const prefix of ["epr_", "epc_"]) expect(redactSecrets(`${prefix}${"x".repeat(43)}`)).toBe("REDACTED_TOKEN");
  });
  test("rejects invalid control characters, nesting, timelines and unknown fields", () => {
    expect(() => parseNativeRequest({ ...request, alwaysAllow: true }, now)).toThrow("Unknown");
    const bad = { tool: "Bash", command: "bun\u0000 test" };
    expect(() => parseNativeRequest({ ...request, operation: bad, operationDigest: operationDigest(bad) }, now)).toThrow("control");
    expect(() => parseNativeRequest({ ...request, expiresAt: new Date(now - 1).toISOString() }, now)).toThrow("next 24");
    expect(() => parseNativeRequest({ ...request, taskId: "task-from-another-format" }, now)).toThrow("saved task");
  });
  test("validates bounded nativeOptions without altering operationDigest and enables interactive questions", () => {
    const nativeOptions = [
      { id: "approve", label: "Allow", description: "Once", decision: "approve", tone: "primary", interactive: true },
      { id: "suggestion:0", label: "Always allow Bash(bun test)", description: "In this project", decision: "approve", tone: "secondary", interactive: true },
      { id: "deny", label: "Deny", decision: "deny", tone: "danger", interactive: true },
    ];
    const parsed = parseNativeRequest({ ...request, nativeOptions }, now);
    expect(parsed.operationDigest).toBe(request.operationDigest);
    expect(parsed.nativeOptions).toEqual(nativeOptions);
    expect(() => parseNativeRequest({ ...request, nativeOptions: [{ id: "bad id!", label: "Nope", decision: "approve" }] }, now)).toThrow("opaque");
    expect(() => parseNativeRequest({ ...request, nativeOptions: [{ id: "x", label: "Nope", decision: "always" }] }, now)).toThrow("approve or deny");
    expect(() => parseNativeRequest({ ...request, nativeOptions: Array.from({ length: 9 }, (_, i) => ({ id: `opt_${i}`, label: "Option", decision: "approve" })) }, now)).toThrow("at most 8");
    const interactiveQ = { ...row, kind: "question", native_options: [{ id: "answer:0", label: "Canary", decision: "approve", interactive: true }] };
    expect(reviewUnavailable(interactiveQ, runtime, person, now)).toBeNull();
    expect(reviewUnavailable({ ...row, kind: "question", native_options: [{ id: "answer:0", label: "Canary", decision: "approve", interactive: false }] }, runtime, person, now)).toContain("native agent");

    const suppressed = parseNativeRequest({ ...request, suppressPush: true }, now);
    const unsuppressed = parseNativeRequest({ ...request, suppressPush: false }, now);
    expect(suppressed.suppressPush).toBe(true);
    expect(unsuppressed.suppressPush).toBe(false);
    expect(suppressed.fingerprint).toBe(unsuppressed.fingerprint);
    expect(() => parseNativeRequest({ ...request, suppressPush: "yes" }, now)).toThrow("boolean");
  });
});

describe("decision delivery and execution are different states", () => {
  test("only paired, live, current reviewer and complete pending native scope can decide", () => {
    expect(runtimeLive(runtime, now)).toBe(true);
    expect(reviewUnavailable(row, runtime, person, now)).toBeNull();
    expect(reviewUnavailable({ ...row, operation: { tool: "Bash" } }, runtime, person, now)).toContain("complete operation scope");
    expect(reviewUnavailable(row, { ...runtime, last_seen_at: new Date(now - 121_000) }, person, now)).toContain("not reporting");
    expect(reviewUnavailable(row, { ...runtime, reviewer_active: false }, person, now)).toContain("membership");
    expect(reviewUnavailable(row, { ...runtime, reviewer_email: "someone@example.test" }, person, now)).toContain("paired reviewer");
    expect(reviewUnavailable({ ...row, kind: "question" }, runtime, person, now)).toContain("native agent");
    expect(reviewUnavailable({ ...row, expires_at: new Date(now - 1) }, runtime, person, now)).toContain("no longer");
  });
  test("native expiry and local response window remain distinct", () => {
    expect(effectiveRequestStatus({ ...row, expires_at: new Date(now - 1) }, now)).toBe("expired");
    expect(effectiveRequestStatus({ ...row, expires_at: null, created_at: new Date(now - 24 * 60 * 60_000 - 1000) }, now)).toBe("expired");
    expect(effectiveRequestStatus({ ...row, expires_at: null, created_at: new Date(now - 60_000) }, now)).toBe("pending");
    expect(transitionNative(row, "response_window_ended")).toBe("response_window_ended");
    expect(effectiveRequestStatus({ ...row, status: "response_window_ended", expires_at: null }, now)).toBe("response_window_ended");
    expect(transitionNative({ ...row, status: "response_window_ended" }, "answered_elsewhere")).toBe("answered_elsewhere");
    expect(transitionNative({ ...row, status: "response_window_ended" }, "cancelled")).toBe("cancelled");
    expect(() => transitionNative({ ...row, status: "response_window_ended", decision_id: "d1", decision: "approve" }, "started")).toThrow("ended");
  });
  test("hook return is not native acceptance and cannot imply work resumed", () => {
    const decided = { ...row, decision_id: "decision-1", decision: "approve", status: "decision_queued" };
    expect(transitionNative(decided, "returned")).toBe("decision_returned");
    expect(() => transitionNative(decided, "started")).toThrow("follow");
    expect(transitionNative({ ...decided, status: "decision_returned" }, "started")).toBe("started");
    expect(transitionNative({ ...decided, status: "started" }, "completed")).toBe("completed");
    expect(() => transitionNative({ ...decided, status: "started" }, "returned")).toThrow("later");
    expect(() => transitionNative({ ...decided, status: "started" }, "response_window_ended")).toThrow("confirmed native");
    expect(() => transitionNative({ ...decided, decision: "deny", status: "decision_returned" }, "started")).toThrow();
    expect(() => transitionNative({ ...decided, status: "cancelled" }, "accepted")).toThrow("ended");
  });
});

describe("jobs use explicit task, contributor and run identities", () => {
  const checkpoint = { id: "cp_1", savedBy: "claude-lenovo", harness: "claude-code", runId: "run-one", savedAt: "2026-11-29T12:00:00Z", trigger: "plan", record: { objective: "Fix reporting", next: "Run tests", blockers: ["Need test access"] } };
  const detail = { task: { id: `task_${"a".repeat(32)}`, title: "Reporting", project: "engram", status: "open", updatedAt: checkpoint.savedAt }, current: checkpoint, history: [], lineages: [{ checkpointId: checkpoint.id }], moreHistory: false };
  test("same titles are not grouping keys; author/run pairs are explicit", () => {
    expect(jobRunBindings(detail)).toEqual([{ agent: "claude-lenovo", runId: "run-one" }]);
    expect(jobRunBindings({ history: [{ ...checkpoint, runId: null }] })).toEqual([]);
    const job = jobFromTask(detail);
    expect(job.contributors[0].product).toBe("claude-code");
    expect(job.state).toBe("open");
    expect(job.attentionCount).toBe(1);
  });
  test("closing and child run completion do not invent whole-job completion", () => {
    const action = { agent: "claude-lenovo", harness: "claude-code", status: "completed", recordedAt: checkpoint.savedAt };
    expect(jobFromTask(detail, [action]).state).toBe("open");
    expect(jobFromTask({ ...detail, task: { ...detail.task, status: "closed" } }).state).toBe("closed");
    expect(jobFromTask({ ...detail, task: { ...detail.task, status: "closed" }, current: { ...checkpoint, trigger: "completed" } }).state).toBe("completed");
    expect(jobFromTask({ ...detail, task: { ...detail.task, status: "closed" }, lineages: [...detail.lineages, { checkpointId: "missing-in-truncated-history" }], current: { ...checkpoint, trigger: "completed" } }).state).toBe("closed");
  });
  test("unrelated successful memory calls do not clear task failure or mark it recovered", () => {
    const failed = { tool: "agent.task", evidence: "reported", agent: "claude-lenovo", runId: "run-one", status: "failed", recordedAt: checkpoint.savedAt };
    const memory = { ...failed, tool: "memory.read", status: "completed", recordedAt: "2026-11-29T12:01:00Z" };
    expect(jobFromTask({ ...detail, current: { ...checkpoint, record: { objective: "Fix reporting", next: "Investigate" } } }, [failed, memory]).attentionCount).toBe(1);
  });
  test("unsupported agent reports stay visible with no native control", () => {
    const card = reportedAttentionCard(detail.task, { ...checkpoint, harness: "hermes" }, "blocked", "Waiting for credentials", 0);
    expect(card.product).toBe("hermes");
    expect(card.source).toBe("reported");
    expect(card.canDecide).toBe(false);
    expect(card.operationDigest).toBeNull();
    expect(card.decisionUnavailableReason).toContain("Edith has no verified response channel for it.");
    expect(card.decisionUnavailableReason).not.toContain("Engram has no verified response channel");
    expect(card.handoff.instructions).toContain("Open claude-lenovo");
  });
  test("listReportedAttention batches 50 tasks into 3 SQL queries with exact card parity", async () => {
    const ts = "2026-11-29T12:00:00.000Z";
    const taskCount = 50;
    const taskRows = Array.from({ length: taskCount + 1 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(32, "0");
      return {
        id: `task_${hex}`,
        title: `Task ${i + 1}`,
        project: "engram",
        closed_at: null,
        deleted_at: null,
        created_by: "claude-lenovo",
        created_at: ts,
        updated_at: ts,
        lineage_count: 1,
        checkpoint_id: `cp_${hex}`,
        revision: 1,
        trigger: "plan",
        author: "claude-lenovo",
        harness: "claude-code",
        saved_at: ts,
        lineage: "main",
        repo: null,
        branch: null,
        objective: `Objective ${i + 1}`,
        next: `Next ${i + 1}`,
      };
    });
    const cpRows = taskRows.slice(0, taskCount).map((t, i) => ({
      id: t.checkpoint_id,
      task_id: t.id,
      lineage: "main",
      parent_id: null,
      revision: 1,
      trigger: "plan",
      created_at: ts,
      author: i === 0 ? "claude-lenovo" : `agent-${i + 1}`,
      harness: "claude-code",
      repo: null,
      branch: null,
      run_id: `run-id-${String(i + 1).padStart(4, "0")}`,
      record: {
        objective: t.objective,
        next: t.next,
        ...(i === 0 ? { blockers: ["Blocked on fixture"], questions: ["Which env?"] } : {}),
      },
      history_bindings: [{ agent: i === 0 ? "claude-lenovo" : `agent-${i + 1}`, runId: `run-id-${String(i + 1).padStart(4, "0")}` }],
    }));
    let tenantQueries = 0;
    const tenantMock: any = Object.assign(
      async (strings: TemplateStringsArray) => {
        tenantQueries++;
        const q = strings.join("?");
        if (q.includes("FROM continuation_tasks t")) return taskRows;
        if (q.includes("WITH current_cp AS")) return cpRows;
        throw new Error(`Unexpected tenant query: ${q}`);
      },
      { json: (v: unknown) => v },
    );
    // For postgres.js IN ${db(array)} helper
    const tenantSql: any = new Proxy(tenantMock, {
      apply(_target, _thisArg, args) {
        if (Array.isArray(args[0]) && typeof args[0][0] === "string" && args[0][0].startsWith("task_")) {
          return args[0];
        }
        return tenantMock(args[0]);
      },
    });
    let mainQueries = 0;
    const mainDb: any = Object.assign(
      async (strings: TemplateStringsArray) => {
        mainQueries++;
        const q = strings.join("?");
        if (q.includes("FROM action_events a")) {
          return [{
            id: "act_fail_1",
            org_id: person.orgId,
            agent: "claude-lenovo",
            tool: "agent.task",
            summary: "Run failed",
            outcome: "Tests crashed",
            resource: null,
            status: "failed",
            evidence: "reported",
            run_id: "run-id-0001",
            harness: "claude-code",
            occurred_at: ts,
            recorded_at: ts,
            detail: null,
          }];
        }
        throw new Error(`Unexpected main query: ${q}`);
      },
      { json: (v: unknown) => v },
    );
    const result = await listReportedAttention(person, mainDb, tenantSql);
    expect(tenantQueries).toBe(2);
    expect(mainQueries).toBe(1);
    expect(result.more).toBe(true);
    expect(result.requests.map(r => r.kind)).toEqual(["blocked", "question", "failed"]);
    expect(result.requests[0].summary).toBe("Blocked on fixture");
    expect(result.requests[1].summary).toBe("Which env?");
    expect(result.requests[2].summary).toBe("Tests crashed");
    expect(result.requests[0].decisionUnavailableReason).toContain("Edith has no verified response channel for it.");
  });
  test("listExecutionRequests coalesces identical in-flight calls and isolates callers", async () => {
    let queryCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const dbMock: any = async (strings: TemplateStringsArray) => {
      const q = strings.join("?");
      queryCalls++;
      if (q.includes("FROM org_members")) {
        await gate;
        return [{ id: 1, email: "x" }];
      }
      if (q.includes("FROM execution_runtimes")) return [];
      if (q.includes("FROM execution_requests")) return [];
      throw new Error(`Unexpected query: ${q}`);
    };
    const other = normalizeToken({ ...person, email: "other@example.test" });
    const p1 = listExecutionRequests(person, new URLSearchParams("status=history"), dbMock);
    const p2 = listExecutionRequests(person, new URLSearchParams("status=history"), dbMock);
    const pOther = listExecutionRequests(other, new URLSearchParams("status=history"), dbMock);
    // Let membership queries enter the gate
    await Promise.resolve();
    release();
    const [r1, r2, rOther] = await Promise.all([p1, p2, pOther]);
    expect(r1).toBe(r2);
    expect(r1).not.toBe(rOther);
    // 2 distinct callers × 3 queries (org_members, execution_runtimes, execution_requests) = 6
    expect(queryCalls).toBe(6);

    // After settle, next call executes fresh queries (no stale cache)
    const r3 = await listExecutionRequests(person, new URLSearchParams("status=history"), dbMock);
    expect(r3).not.toBe(r1);
    expect(queryCalls).toBe(9);
  });
});
