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
import { createRuntimePairing, decideExecutionRequest, getExecutionRequest, handleAttentionApi, handleExecutionRuntimeApi, listAttentionPushState, listExecutionRequests, revokeExecutionRuntime, subscribeAttentionPush, unsubscribeAttentionPush } from "../gateway/src/execution-attention";
import { b64uEncode } from "../gateway/src/web-push";
import { randomBytes } from "node:crypto";
import { getJob, listJobs } from "../gateway/src/jobs-board";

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

    const cursorPairReq = await inA(owner, () => createRuntimePairing(owner, { product: "cursor", host: "MacBook", profile: "default", mode: "cursor-before-shell" }, db));
    const cursorPaired = await (await handleExecutionRuntimeApi(request("pair", "POST", { pairingCode: cursorPairReq.pairingCode }), db)).json();
    equal((await handleExecutionRuntimeApi(request("heartbeat", "POST", { protocolVersion: 1, capable: true, version: "0.1.0", mode: "cursor-before-shell" }, cursorPaired.secret), db)).status, 200, "Cursor runtime capability heartbeat is accepted");
    const cursorOp = { tool: "Bash", command: "npm publish", arguments: { command: "npm publish" }, cwd: "/work/engram" };
    const cursorPub = await (await handleExecutionRuntimeApi(request("requests", "POST", { nativeRequestId: "cursor-req-1", sessionId: "cursor-sess-1", kind: "permission", title: "Run command", summary: "npm publish", operation: cursorOp, operationDigest: operationDigest(cursorOp), project: "engram" }, cursorPaired.secret), db)).json();
    const steeredDecide = await inA(owner, () => decideExecutionRequest(owner, cursorPub.requestId, { choice: "deny", operationDigest: operationDigest(cursorOp), steeringNote: "Run bun test && bun run dry-run first", rememberRule: true }, db));
    equal(steeredDecide.request.steeringNote, "Run bun test && bun run dry-run first", "Steering note is persisted on permission decision");
    equal(steeredDecide.request.rememberRule, true, "Remember-rule flag is persisted on permission decision");
    const cursorPoll = await (await handleExecutionRuntimeApi(request(`requests/cursor-req-1/decision?sessionId=cursor-sess-1&operationDigest=${operationDigest(cursorOp)}`, "GET", undefined, cursorPaired.secret), db)).json();
    equal(cursorPoll.decision.steeringNote, "Run bun test && bun run dry-run first", "Runtime receives steering note with decision");
    equal(cursorPoll.decision.rememberRule, true, "Runtime receives rememberRule flag with decision");
    equal((await inA(another, () => handleAttentionApi(new Request(`https://integration.example/api/attention/runtimes/${cursorPairReq.runtime.id}/steer`, { method: "POST", headers: { "x-engram-workspace": String(a) }, body: JSON.stringify({ note: "Switch branch" }) }), another, db))).status, 403, "Unpaired owner cannot steer another reviewer's runtime");
    const steerQueued = await inA(owner, () => handleAttentionApi(new Request(`https://integration.example/api/attention/runtimes/${cursorPairReq.runtime.id}/steer`, { method: "POST", headers: { "x-engram-workspace": String(a) }, body: JSON.stringify({ note: "Focus on crates/engramd tests next", project: "engram", rememberRule: true }) }), owner, db));
    equal(steerQueued.status, 201, "Paired reviewer can queue mid-flight steering instruction");
    const claimed = await (await handleExecutionRuntimeApi(request("steers/claim", "POST", {}, cursorPaired.secret), db)).json();
    equal(claimed.steers.length, 1, "Paired runtime claims queued mid-flight steer once");
    equal(claimed.steers[0].note, "Focus on crates/engramd tests next", "Claimed steer carries sanitized note");
    const claimedAgain = await (await handleExecutionRuntimeApi(request("steers/claim", "POST", {}, cursorPaired.secret), db)).json();
    equal(claimedAgain.steers.length, 0, "Delivered steer is not delivered twice");

    // Web Push subscription isolation + automatic permission push dispatch + 410 pruning
    const uaPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const p256dh = b64uEncode(new Uint8Array(await crypto.subtle.exportKey("raw", uaPair.publicKey)));
    const authSecret = b64uEncode(randomBytes(16));
    const subSaved = await inA(owner, () => subscribeAttentionPush(owner, {
      endpoint: "https://web.push.apple.com/integration-device-1",
      keys: { p256dh, auth: authSecret },
      deviceLabel: "Ani iPhone PWA",
    }, db));
    ok(subSaved.publicKey.length >= 80, "VAPID public key is auto-provisioned in PostgreSQL");
    equal((await inA(another, () => listAttentionPushState(another, db))).subscriptions.length, 0, "Another workspace member cannot see reviewer push devices");
    let pushDeliveries = 0;
    let nextPushStatus = 201;
    const pushOp = { tool: "Bash", command: "git push origin main", arguments: { command: "git push origin main" }, cwd: "/work/engram" };
    const pushPub1 = await (await handleExecutionRuntimeApi(
      request("requests", "POST", { nativeRequestId: "cursor-push-1", sessionId: "cursor-sess-push", kind: "permission", title: "Run command", summary: "git push origin main", operation: pushOp, operationDigest: operationDigest(pushOp), project: "engram" }, cursorPaired.secret),
      db,
      { fetchImpl: (async () => { pushDeliveries++; return new Response("", { status: nextPushStatus }); }) as typeof fetch },
    )).json();
    equal(pushDeliveries, 1, "Publishing a new permission request dispatches encrypted Web Push to paired reviewer");
    nextPushStatus = 410;
    const pushPub2 = await (await handleExecutionRuntimeApi(
      request("requests", "POST", { nativeRequestId: "cursor-push-2", sessionId: "cursor-sess-push", kind: "permission", title: "Run command", summary: "git push origin main", operation: pushOp, operationDigest: operationDigest(pushOp), project: "engram" }, cursorPaired.secret),
      db,
      { fetchImpl: (async () => { pushDeliveries++; return new Response("", { status: nextPushStatus }); }) as typeof fetch },
    )).json();
    equal((await inA(owner, () => getExecutionRequest(owner, pushPub1.requestId, db))).request.status, "answered_elsewhere", "Publishing a new hook permission request in the same session auto-settles an orphaned pending request");
    ok(Boolean((await inA(owner, () => getExecutionRequest(owner, pushPub2.requestId, db))).request.expiresAt), "Hook-mode permission requests always receive a bounded expiresAt even when omitted");
    equal((await handleExecutionRuntimeApi(request("requests/cursor-push-2/ack", "POST", { sessionId: "cursor-sess-push", operationDigest: operationDigest(pushOp), status: "response_window_ended" }, cursorPaired.secret), db)).status, 200, "Runtime can mark remote response window ended while falling back to native prompt");
    equal((await handleExecutionRuntimeApi(request("requests/cursor-push-2/ack", "POST", { sessionId: "cursor-sess-push", operationDigest: operationDigest(pushOp), status: "answered_elsewhere", detail: "Resolved directly in the terminal or native agent." }, cursorPaired.secret), db)).status, 200, "Subsequent terminal resolution updates response_window_ended to answered_elsewhere");
    equal((await inA(owner, () => getExecutionRequest(owner, pushPub2.requestId, db))).request.status, "answered_elsewhere", "Attention history reflects terminal resolution even after response_window_ended");
    equal((await inA(owner, () => listAttentionPushState(owner, db))).subscriptions.length, 0, "410 Gone push endpoint is automatically pruned");
    const subAgain = await inA(owner, () => subscribeAttentionPush(owner, { endpoint: "https://fcm.googleapis.com/fcm/send/dev-2", keys: { p256dh, auth: authSecret }, deviceLabel: "Android PWA" }, db));
    equal((await inA(owner, () => unsubscribeAttentionPush(owner, { id: subAgain.subscription.id }, db))).removed, true, "Reviewer can unsubscribe a push device cleanly");
    return checks;
  } finally { await Promise.all([closeOrgPool(`brain_org_${a}`), closeOrgPool(`brain_org_${b}`)]); }
}
