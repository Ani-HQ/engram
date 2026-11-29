// Invoked only by the marked disposable PostgreSQL integration runner.
import assert from "node:assert/strict";
import type postgres from "postgres";
import { ensureDatabase, migrateOrgDataTables, poolFor, closeOrgPool } from "../gateway/src/db";
import { checkpointTask } from "../gateway/src/continuation";
import { createSession } from "../gateway/src/auth";
import { handleWeb } from "../gateway/src/web";
import { recordAction } from "../gateway/src/actions";
import { getOrg, withOrg } from "../gateway/src/orgs";
import { DEFAULT_POLICIES, normalizeToken } from "../gateway/src/policies";
import { operationDigest } from "../gateway/src/execution-attention-model";
import { createRuntimePairing, decideExecutionRequest, getExecutionRequest, handleAttentionApi, handleExecutionRuntimeApi, listExecutionRequests, revokeExecutionRuntime } from "../gateway/src/execution-attention";
import { getJob, listJobs } from "../gateway/src/jobs-board";
import { EXECUTION_COMMAND_GATE_SCHEMA_VERSION, ensureExecutionAttentionSchema } from "../gateway/src/execution-attention-schema";
import { assertRuntimeSchema, ensureProvisioningSchema, markSchemaReady } from "../gateway/src/provisioning-schema";

export async function checkExecutionAttention(db: postgres.Sql): Promise<number> {
  assert.equal((await db`SELECT purpose FROM _engram_integration_sandbox WHERE id = 1`)[0]?.purpose, "engram-disposable-integration-v1");
  let checks = 1;
  const equal = (a: unknown, b: unknown, message: string) => { assert.deepEqual(a, b, message); checks++; };
  const ok = (value: unknown, message: string) => { assert.ok(value, message); checks++; };
  const rejects = async (fn: () => Promise<unknown>, status: number, message: string) => { await assert.rejects(fn, (error: any) => error.status === status, message); checks++; };
  const a = 880001, b = 880002, email = "reviewer@execution.test";
  const request = (path: string, method = "GET", payload?: unknown, secret?: string) => new Request(`https://integration.example/api/execution-runtime/${path}`, { method, headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), "content-type": "application/json" }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  try {
    equal(Number((await db`SELECT count(*)::int AS n FROM orgs WHERE id IN (${a},${b})`)[0].n), 0, "Execution fixtures must not overwrite existing workspaces");
    for (const orgId of [a,b]) {
      await db`INSERT INTO orgs (id,name,slug,kind,brain_db,data_db,home_dir,policies,provisioning_status) VALUES (${orgId}, ${`Execution ${orgId}`}, ${`execution-${orgId}`}, 'team', ${`brain_org_${orgId}`}, ${`brain_org_${orgId}`}, ${`org-${orgId}`}, ${db.json(DEFAULT_POLICIES)}, 'ready')`;
      await db`INSERT INTO org_members (org_id,email,role) VALUES (${orgId},${email},'owner'), (${orgId},'other@execution.test','owner')`;
      await ensureDatabase(`brain_org_${orgId}`);
      await migrateOrgDataTables(poolFor(`brain_org_${orgId}`));
      await poolFor(`brain_org_${orgId}`)`TRUNCATE continuation_receipts, continuation_heads, continuation_checkpoints, continuation_tasks`;
    }
    const orgA = (await getOrg(a, db))!, orgB = (await getOrg(b, db))!;
    const owner = normalizeToken({ name: "Reviewer", orgId: a, role: "owner", kind: "session", email });
    const another = normalizeToken({ ...owner, email: "other@execution.test" });
    const outsider = normalizeToken({ ...owner, orgId: b });
    const agent = normalizeToken({ name: "claude-on-lenovo", orgId: a, canWrite: true });
    const inA = <T>(actor: any, fn: () => Promise<T>) => withOrg(orgA, actor, fn);
    const session = await createSession({ name: owner.name, orgId: a, role: "owner", email });
    const http = (path: string, method = "GET", payload?: unknown, extra: Record<string,string> = {}) => handleWeb(new Request(`https://integration.example${path}`, {
      method, headers: { Cookie: `engram_session=${session}`, "X-Engram-Console": "1", "X-Engram-Workspace": String(a), "Content-Type": "application/json", ...extra },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }));
    equal((await http("/api/attention", "GET", undefined, { "X-Engram-Console": "" })).status, 403, "Attention requires the console CSRF boundary even on reads");
    equal((await http("/api/jobs", "GET", undefined, { "X-Engram-Console": "" })).status, 403, "Jobs preserves console CSRF boundary");
    equal((await http("/api/attention", "GET", undefined, { Cookie: "", Authorization: "Bearer eng_ordinary_mcp_key_123456789012345678901234" })).status, 401, "A bearer/MCP key cannot replace a human cookie for private attention");
    equal((await http("/api/jobs", "GET", undefined, { Cookie: "" })).status, 401, "Job routes return an authentication error for expired or absent sessions");
    equal((await http("/api/attention/runtimes", "POST", { product: "claude-code", host: "Mac", profile: "default", mode: "permission-hook" }, { "X-Engram-Workspace": "" })).status, 409, "Pairing mutations require an explicit current workspace pin");
    equal((await http("/api/attention/runtimes", "POST", {}, { "X-Engram-Workspace": String(b) })).status, 409, "A stale workspace cannot redirect an approval mutation");
    const task = await inA(agent, () => checkpointTask(agent, { requestId: "execution_task_01", title: "Activity reporting", project: "engram", runId: "execution-run-one", harness: "claude-code", record: { objective: "Fix native reporting", next: "Run tests", blockers: ["Waiting for a test fixture"], questions: ["Which test environment?"] } }));
    const pairing = await inA(owner, () => createRuntimePairing(owner, { product: "claude-code", host: "Lenovo", profile: "default", mode: "permission-hook" }, db));
    ok(!JSON.stringify(pairing.runtime).includes("pairing_hash"), "Runtime public representation contains no secret or secret hash");
    // Exercise the deployed v1 constraint, preserving an existing pairing and
    // proving the widened constraint remains idempotent and rejects other apps.
    equal(Number((await db`SELECT count(*)::int AS n FROM execution_runtimes WHERE product = 'antigravity'`)[0].n), 0, "Legacy migration fixture starts without new-product rows");
    // Preserve every predecessor readiness value, including the exact marker
    // an old revision checks on cold start or traffic rollback. The additional
    // marker belongs only to new runtimes, never to the deployed base contract.
    const predecessor = (await db`SELECT to_jsonb(s) - 'execution_command_gate_version' AS markers FROM engram_schema_state s WHERE id = true`)[0].markers;
    equal(predecessor.execution_attention_version, 2026112901, "The deployed attention readiness contract remains exact");
    equal(Number((await db`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'engram_execution_readiness_test'`)[0].n), 0, "Readiness fixture must not reuse an existing role");
    await db`CREATE ROLE engram_execution_readiness_test NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`;
    try {
      await db`GRANT USAGE ON SCHEMA public TO engram_execution_readiness_test`;
      await db`GRANT SELECT ON engram_schema_state TO engram_execution_readiness_test`;
      const restrictedReadiness = () => db.begin(async tx => {
        await tx`SET LOCAL ROLE engram_execution_readiness_test`;
        await assertRuntimeSchema(tx as unknown as postgres.Sql);
      });
      await restrictedReadiness(); checks++;
      await db`ALTER TABLE engram_schema_state DROP COLUMN execution_command_gate_version`;
      await assert.rejects(restrictedReadiness, /run the separate provisioner job first/); checks++;
      equal((await db`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'engram_schema_state' AND column_name = 'execution_command_gate_version') AS present`)[0].present, false, "Restricted runtime never recreates missing readiness columns");
      await ensureProvisioningSchema(db);
      await assert.rejects(restrictedReadiness, /run the separate provisioner job first/); checks++;
      equal((await db`SELECT execution_command_gate_version FROM engram_schema_state WHERE id = true`)[0].execution_command_gate_version, null, "Adding a marker column alone does not certify the new contract");
      for (let migration = 0; migration < 2; migration++) {
        await ensureExecutionAttentionSchema(db);
        await markSchemaReady(db);
        equal((await db`SELECT to_jsonb(s) - 'execution_command_gate_version' AS markers FROM engram_schema_state s WHERE id = true`)[0].markers, predecessor, "Command-gate upgrade preserves all predecessor readiness for old revisions");
        equal((await db`SELECT execution_command_gate_version FROM engram_schema_state WHERE id = true`)[0].execution_command_gate_version, EXECUTION_COMMAND_GATE_SCHEMA_VERSION, "Command-gate readiness is recorded separately and remains idempotent");
        await restrictedReadiness(); checks++;
      }
      await assert.rejects(() => db.begin(async tx => {
        await tx`SET LOCAL ROLE engram_execution_readiness_test`;
        await tx`UPDATE engram_schema_state SET execution_command_gate_version = 1 WHERE id = true`;
      }), (error: any) => error.code === "42501"); checks++;
    } finally {
      await db`DROP OWNED BY engram_execution_readiness_test`;
      await db`DROP ROLE engram_execution_readiness_test`;
    }
    await db`ALTER TABLE execution_runtimes DROP CONSTRAINT execution_runtimes_product_v2_check, ADD CONSTRAINT execution_runtimes_product_check CHECK (product IN ('claude-code','openclaw','codex'))`;
    await ensureExecutionAttentionSchema(db);
    await ensureExecutionAttentionSchema(db);
    await assert.rejects(() => db`UPDATE execution_runtimes SET product = 'grokbot' WHERE id = ${pairing.runtime.id}`, (error: any) => error.code === "23514"); checks++;
    const gatePairing = await inA(owner, () => createRuntimePairing(owner, { product: "antigravity", host: "Mac", profile: "Selected commands", mode: "antigravity-command-gate" }, db));
    const gate = await (await handleExecutionRuntimeApi(request("pair", "POST", { pairingCode: gatePairing.pairingCode }), db)).json();
    const gateOperation = { tool: "run_command", command: "/bin/echo fixture", cwd: "/work/engram", arguments: { CommandLine: "/bin/echo fixture", Cwd: "/work/engram" } };
    const gateInput = { nativeRequestId: "gate-first", sessionId: "gate-session", title: "Review selected command", summary: "Extra review for a selected Antigravity command", operation: gateOperation, operationDigest: operationDigest(gateOperation) };
    equal((await handleExecutionRuntimeApi(request("requests", "POST", gateInput, gate.secret), db)).status, 409, "Pairing alone cannot enable the command gate");
    equal((await handleExecutionRuntimeApi(request("heartbeat", "POST", { protocolVersion: 1, capable: true, version: "fixture", mode: "permission-hook" }, gate.secret), db)).status, 400, "Command gate cannot masquerade as a permission-request hook");
    equal((await handleExecutionRuntimeApi(request("heartbeat", "POST", { protocolVersion: 1, capable: true, version: "fixture", mode: "antigravity-command-gate" }, gate.secret), db)).status, 200, "Command gate native verification uses its separate mode");
    const wrongTool = { ...gateOperation, tool: "read_file" };
    equal((await handleExecutionRuntimeApi(request("requests", "POST", { ...gateInput, operation: wrongTool, operationDigest: operationDigest(wrongTool) }, gate.secret), db)).status, 400, "Selected-command runtime cannot publish a different tool");
    const gated = await handleExecutionRuntimeApi(request("requests", "POST", gateInput, gate.secret), db);
    equal(gated.status, 201, "Migrated database accepts the explicitly verified Antigravity command gate");
    const gateRequest = (await gated.json()).requestId;
    equal((await inA(owner, () => getExecutionRequest(owner, gateRequest, db))).request.canDecide, true, "Only the live, complete selected-command request can be reviewed");
    await revokeExecutionRuntime(owner, gatePairing.runtime.id, db);
    const pairedResponse = await handleExecutionRuntimeApi(request("pair", "POST", { pairingCode: pairing.pairingCode }), db);
    equal(pairedResponse.status, 201, "One-time pairing code exchanges for a runtime-specific credential");
    const paired = await pairedResponse.json();
    equal((await handleExecutionRuntimeApi(request("pair", "POST", { pairingCode: pairing.pairingCode }), db)).status, 409, "Pairing code cannot be exchanged twice");
    equal((await handleExecutionRuntimeApi(request("heartbeat", "POST", { protocolVersion: 1, capable: true, version: "2.1.0", mode: "permission-hook" }, "eng_ordinary_mcp_key_123456789012345678901234"), db)).status, 401, "MCP credential never authenticates native runtime traffic");
    equal((await handleExecutionRuntimeApi(request("heartbeat", "POST", { protocolVersion: 1, capable: true, version: "2.1.0", mode: "permission-hook" }, paired.secret), db)).status, 200, "Verified runtime capability heartbeat is accepted");
    const operation = { tool: "Bash", command: "bun test", arguments: { command: "bun test" }, cwd: "/work/engram" };
    const input = { nativeRequestId: "native-first", sessionId: "native-session-one", kind: "permission", title: "Run reporting tests", summary: "Run repository test code", operation, operationDigest: operationDigest(operation), taskId: task.taskId, runId: "execution-run-one", project: "engram" };
    const published = await handleExecutionRuntimeApi(request("requests", "POST", input, paired.secret), db);
    equal(published.status, 201, "Native request with valid workspace/task/run link is stored");
    const ticket = await published.json();
    equal((await (await handleExecutionRuntimeApi(request("requests", "POST", input, paired.secret), db)).json()).requestId, ticket.requestId, "Identical native publish retries share one request identity");
    equal((await handleExecutionRuntimeApi(request("requests", "POST", { ...input, summary: "Changed request" }, paired.secret), db)).status, 409, "A native handle cannot change review context or action");
    equal((await handleExecutionRuntimeApi(request("requests", "POST", { ...input, nativeRequestId: "foreign-job", taskId: `task_${"f".repeat(32)}` }, paired.secret), db)).status, 400, "Unknown or foreign job cannot be attached to the paired workspace");
    const before = await inA(owner, () => getExecutionRequest(owner, ticket.requestId, db));
    equal(before.request.canDecide, true, "Only complete live request enables the paired reviewer decision");
    equal((await inA(another, () => getExecutionRequest(another, ticket.requestId, db))).request.canDecide, false, "Another owner does not inherit native reviewer authority");
    await rejects(() => withOrg(orgB, outsider, () => getExecutionRequest(outsider, ticket.requestId, db)), 404, "Other workspace cannot read the private native request");
    await rejects(() => inA(another, () => decideExecutionRequest(another, ticket.requestId, { choice: "approve", operationDigest: input.operationDigest }, db)), 403, "Unpaired owner cannot approve");
    await rejects(() => inA(owner, () => decideExecutionRequest(owner, ticket.requestId, { choice: "approve", operationDigest: "a".repeat(64) }, db)), 409, "Stale action scope cannot be approved");
    const decisions = await Promise.allSettled(["approve", "deny"].map(choice => inA(owner, () => decideExecutionRequest(owner, ticket.requestId, { choice, operationDigest: input.operationDigest }, db))));
    equal(decisions.map(result => result.status).sort(), ["fulfilled", "rejected"], "Concurrent decisions serialize and first accepted decision wins");
    const choice = (await inA(owner, () => getExecutionRequest(owner, ticket.requestId, db))).request.decision;
    const pollPath = `requests/native-first/decision?sessionId=native-session-one&operationDigest=${input.operationDigest}`;
    const poll = await (await handleExecutionRuntimeApi(request(pollPath, "GET", undefined, paired.secret), db)).json();
    equal(poll.decision.choice, choice, "Runtime receives only the stored single-use decision for its native binding");
    equal((await handleExecutionRuntimeApi(request(pollPath.replace("native-session-one", "another-session"), "GET", undefined, paired.secret), db)).status, 404, "A decision cannot be fetched in a different session");
    const ack = { sessionId: input.sessionId, operationDigest: input.operationDigest, decisionId: poll.decision.id, status: "returned" };
    equal((await handleExecutionRuntimeApi(request("requests/native-first/ack", "POST", { ...ack, decisionId: "different" }, paired.secret), db)).status, 409, "A stale decision acknowledgement cannot settle another request");
    equal((await handleExecutionRuntimeApi(request("requests/native-first/ack", "POST", ack, paired.secret), db)).status, 200, "Returning native response is separately recorded");
    equal((await inA(owner, () => getExecutionRequest(owner, ticket.requestId, db))).request.status, "decision_returned", "Hook response does not claim native acceptance or execution");
    if (choice === "approve") {
      equal((await handleExecutionRuntimeApi(request("requests/native-first/ack", "POST", { ...ack, status: "started" }, paired.secret), db)).status, 200, "Subsequent native evidence may report execution start");
      equal((await handleExecutionRuntimeApi(request("requests/native-first/ack", "POST", { ...ack, status: "completed" }, paired.secret), db)).status, 200, "Subsequent native evidence may report action completion");
    }
    const report = await inA(agent, () => recordAction(agent, { tool: "agent.task", summary: "Testing report", runId: "execution-run-one", taskTitle: "Activity reporting", currentStep: "Review logs", harness: "claude-code", status: "running", actionKey: "exec-action-running", eventId: "exec-event-running" }, db));
    const job = await inA(owner, () => getJob(owner, task.taskId, db));
    equal(job.job.state, "open", "Completing one approved operation never completes the whole job");
    ok(job.actions.some(action => action.id === report.action.id), "Job action history joins only explicit checkpoint author/run identity");
    equal(job.job.contributors.find(contributor => contributor.agent === agent.name)?.product, "claude-code", "Checkpoint/runtime agent logos retain actual source product");
    await inA(agent, () => recordAction(agent, { tool: "agent.task", summary: "Task failed", runId: "execution-run-one", taskTitle: "Activity reporting", outcome: "Tests failed", harness: "claude-code", status: "failed", actionKey: "exec-action-failure", eventId: "exec-event-failure" }, db));
    await inA(agent, () => recordAction(agent, { tool: "memory.read", summary: "Read a memory after failure", runId: "execution-run-one", status: "completed", actionKey: "exec-action-memory", eventId: "exec-event-memory" }, db));
    const inbox = await inA(owner, () => listExecutionRequests(owner, new URLSearchParams("status=all"), db));
    ok(inbox.requests.some(entry => entry.kind === "failed" && entry.summary === "Tests failed"), "An unrelated successful memory read does not clear a failed task report");
    const reported = inbox.requests.find(entry => entry.kind === "blocked" && entry.source === "reported");
    ok(reported && !reported.canDecide, "Reported blockers from connected agents remain visible without a control channel");
    const readOnly = await inA(owner, () => getExecutionRequest(owner, reported!.id, db));
    equal(readOnly.request.summary, "Waiting for a test fixture", "Reported attention drill-down resolves the authoritative checkpoint");
    equal((await inA(owner, () => handleAttentionApi(new Request(`https://integration.example/api/attention/${reported!.id}/decision`, { method: "POST", headers: { "x-engram-workspace": String(a) }, body: JSON.stringify({ choice: "approve", operationDigest: input.operationDigest }) }), owner, db))).status, 400, "A reported blocker can never become an execution permission");
    ok((await inA(owner, () => listJobs(owner, new URLSearchParams("status=attention"), db))).jobs.some(entry => entry.id === task.taskId), "Jobs attention filter includes reported blockers/questions");
    const secretOperation = { tool: "Bash", command: `echo sk-${"a".repeat(30)}` };
    const redacted = await (await handleExecutionRuntimeApi(request("requests", "POST", { ...input, nativeRequestId: "secret-scope", operation: secretOperation, operationDigest: operationDigest(secretOperation) }, paired.secret), db)).json();
    equal((await inA(owner, () => getExecutionRequest(owner, redacted.requestId, db))).request.canDecide, false, "Redacted secret-bearing scope has no remote approval control");
    // Force the revoke-vs-delivery ordering: auth reads the old runtime while
    // the delivery lock waits, then must revalidate after revocation commits.
    let releaseRevocation!: () => void, lockReady!: () => void;
    const released = new Promise<void>(resolve => { releaseRevocation = resolve; });
    const ready = new Promise<void>(resolve => { lockReady = resolve; });
    const revocation = db.begin(async tx => {
      await tx`SELECT id FROM execution_runtimes WHERE id = ${pairing.runtime.id} FOR UPDATE`;
      lockReady();
      await released;
      await tx`UPDATE execution_runtimes SET revoked_at = clock_timestamp(), secret_hash = NULL, capable = false WHERE id = ${pairing.runtime.id}`;
    });
    await ready;
    const racingPoll = handleExecutionRuntimeApi(request(pollPath, "GET", undefined, paired.secret), db);
    let waiting = false;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const blocked = await db`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE OF r FOR KEY SHARE OF m%' LIMIT 1`;
        if (blocked.length) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    } finally { releaseRevocation(); }
    await revocation;
    equal(waiting, true, "Poll reached the runtime delivery lock while revocation was pending");
    equal((await racingPoll).status, 401, "An authenticated-but-blocked poll cannot deliver after revocation commits");
    await revokeExecutionRuntime(owner, pairing.runtime.id, db);
    equal((await handleExecutionRuntimeApi(request(pollPath, "GET", undefined, paired.secret), db)).status, 401, "Revoking pairing disables native delivery immediately");
    equal((await inA(owner, () => getExecutionRequest(owner, redacted.requestId, db))).request.canDecide, false, "Revocation preserves history without actionable controls");
    const second = await createRuntimePairing(owner, { product: "openclaw", host: "Fleet", profile: "main", mode: "gateway-approval" }, db);
    const secondPair = await (await handleExecutionRuntimeApi(request("pair", "POST", { pairingCode: second.pairingCode }), db)).json();
    await db`DELETE FROM org_members WHERE org_id = ${a} AND email = ${email}`;
    await db`INSERT INTO org_members (org_id,email,role) VALUES (${a},${email},'owner')`;
    equal((await handleExecutionRuntimeApi(request("heartbeat", "POST", { protocolVersion: 1, capable: true, version: "2026.9.8", mode: "gateway-approval" }, secondPair.secret), db)).status, 401, "Removing and readding a member never revives old native reviewer authority");
    return checks;
  } finally { await Promise.all([closeOrgPool(`brain_org_${a}`), closeOrgPool(`brain_org_${b}`)]); }
}
