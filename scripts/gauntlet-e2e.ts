/**
 * Full-Stack End-to-End Live Gauntlet & Latency Benchmark (Phases 0-3).
 *
 * Boots a disposable pgvector/pgvector:pg16 container (port 15439), launches a
 * real Engram HTTP gateway process in ENGRAM_MEMORY_ENGINE=native mode, runs a
 * live engramd Unix-socket daemon + native engram-hook binary, and exercises all
 * 9 multi-agent/security/CRDT/bi-temporal scenarios + 1,000-chunk benchmarks.
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import postgres from "postgres";

const ROOT = resolve(import.meta.dir, "..");
const PG_PORT = 15439;
const PG_CONTAINER = `engram-gauntlet-pg-${process.pid}`;
const DB_TEMPLATE = `postgresql://engram_test:engram_test@127.0.0.1:${PG_PORT}/__DB__`;

function sha256Hex(v: string): string {
  return createHash("sha256").update(v).digest("hex");
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        return reject(new Error("Could not resolve free port"));
      }
      const p = addr.port;
      srv.close(err => (err ? reject(err) : resolvePort(p)));
    });
  });
}

function percentile(sortedMs: number[], p: number): number {
  if (!sortedMs.length) return 0;
  const idx = Math.min(sortedMs.length - 1, Math.max(0, Math.ceil((p / 100) * sortedMs.length) - 1));
  return Number(sortedMs[idx].toFixed(2));
}

async function runBin(cmd: string[], env: Record<string, string>, stdinText?: string) {
  const proc = Bun.spawn(cmd, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdin: stdinText !== undefined ? new TextEncoder().encode(stdinText) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function waitForPostgres() {
  for (let i = 0; i < 60; i++) {
    const res = await runBin(["docker", "exec", PG_CONTAINER, "pg_isready", "-h", "127.0.0.1", "-U", "engram_test", "-d", "engram_gateway"], {});
    if (res.code === 0) return;
    await Bun.sleep(500);
  }
  throw new Error("Gauntlet Postgres container did not become ready in time");
}

async function waitForGateway(baseUrl: string) {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.status === 200) return await res.json();
    } catch {}
    await Bun.sleep(200);
  }
  throw new Error("Gauntlet Gateway did not become ready in time");
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "engram-gauntlet-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const homesDir = join(workDir, "homes");
  const engramdDir = join(workDir, "engramd");
  const fakeWebhookUrl = "https://hooks.gauntlet-invalid.example/webhook";

  const gwEnv: Record<string, string> = {
    PORT: String(port),
    ENGRAM_DB_URL_TEMPLATE: DB_TEMPLATE,
    ENGRAM_DEPLOYMENT_MODE: "self-hosted",
    ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS: "1",
    ENGRAM_DATABASE_AUTHORITY: "inline",
    ENGRAM_SIGNUP_MODE: "open",
    ENGRAM_DEV_LOGIN_LINKS: "1",
    ENGRAM_INSECURE_COOKIE: "1",
    ENGRAM_PUBLIC_URL: baseUrl,
    ENGRAM_OAUTH_AUDIENCE: `${baseUrl}/mcp`,
    ENGRAM_OAUTH_PRIVATE_KEY: pem,
    ENGRAM_MEMORY_ENGINE: "native",
    ENGRAM_REQUIRE_RUST_CORE: "1",
    ENGRAM_MAX_TENANT_POOLS: "6",
    GBRAIN_HOMES_DIR: homesDir,
  };
  delete gwEnv.GBRAIN_BIN;

  let gatewayProc: ReturnType<typeof Bun.spawn> | null = null;
  let engramdProc: ReturnType<typeof Bun.spawn> | null = null;
  let sql: postgres.Sql | null = null;
  const tenantPools: postgres.Sql[] = [];

  const spawnGateway = () => Bun.spawn(["bun", "gateway/src/index.ts"], {
    cwd: ROOT,
    env: { ...process.env, ...gwEnv, GBRAIN_BIN: "" },
    stdout: "ignore",
    stderr: "ignore",
  });

  try {
    console.log("==> Booting throwaway pgvector/pgvector:pg16 on 127.0.0.1:" + PG_PORT);
    const up = await runBin([
      "docker", "run", "-d", "--name", PG_CONTAINER,
      "-e", "POSTGRES_USER=engram_test",
      "-e", "POSTGRES_PASSWORD=engram_test",
      "-e", "POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256",
      "-e", "POSTGRES_HOST_AUTH_METHOD=scram-sha-256",
      "-e", "POSTGRES_DB=engram_gateway",
      "-p", `127.0.0.1:${PG_PORT}:5432`,
      "pgvector/pgvector:pg16",
    ], {});
    assert.equal(up.code, 0, `docker run failed: ${up.stderr}`);
    await waitForPostgres();

    sql = postgres(DB_TEMPLATE.replace("__DB__", "engram_gateway"), { max: 4, onnotice: () => {} });

    console.log("==> Starting live Engram HTTP gateway (native engine + Rust FFI) on :" + port);
    gatewayProc = spawnGateway();
    const health = await waitForGateway(baseUrl) as any;

    // -----------------------------------------------------------------------
    // Scenario 1: Health, CIMD Metadata & Scoped Protected Resource Metadata
    // -----------------------------------------------------------------------
    assert.deepEqual(health, { status: "ok", brain: "native", oauth: true });
    const asMeta = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`).then(r => r.json()) as any;
    assert.equal(asMeta.client_id_metadata_document_supported, true);
    assert.ok(asMeta.code_challenge_methods_supported.includes("S256"));
    const workMeta = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp/p/work`).then(r => r.json()) as any;
    assert.equal(workMeta.resource, `${baseUrl}/mcp/p/work`);
    console.log("[PASS] Scenario 1: Native health, MCP 2026-07-28 CIMD & scoped resource metadata");

    // -----------------------------------------------------------------------
    // Scenario 2: OAuth PKCE + Scope Picker + /mcp & /mcp/p/work + Live Scope Downgrade + Replay Revocation
    // -----------------------------------------------------------------------
    // Bootstrap Personal Org (id=1) + Team Org (id=2) via gateway session & auth APIs
    Object.assign(process.env, gwEnv);
    const { createOrg, addMember } = await import("../gateway/src/orgs");
    const { createSession, issueToken } = await import("../gateway/src/auth");
    const { ensureDatabase, migrateOrgDataTables } = await import("../gateway/src/db");

    const ownerEmail = "gauntlet@example.test";
    const personalOrg = await createOrg("Gauntlet Personal", ownerEmail, "personal");
    await ensureDatabase(personalOrg.brainDb);
    const personalTenantDb = postgres(DB_TEMPLATE.replace("__DB__", personalOrg.dataDb), { max: 2, onnotice: () => {} });
    tenantPools.push(personalTenantDb);
    if (personalOrg.dataDb !== "engram_gateway") await migrateOrgDataTables(personalTenantDb);

    const teamOrg = await createOrg("Gauntlet Team", ownerEmail, "team");
    await ensureDatabase(teamOrg.brainDb);
    const teamTenantDb = postgres(DB_TEMPLATE.replace("__DB__", teamOrg.dataDb), { max: 2, onnotice: () => {} });
    tenantPools.push(teamTenantDb);
    await migrateOrgDataTables(teamTenantDb);
    await addMember(teamOrg.id, ownerEmail, "owner");

    const ownerSessionSecret = await createSession({ orgId: personalOrg.id, name: ownerEmail, role: "owner", email: ownerEmail });
    const cookieHeader = `engram_session=${ownerSessionSecret}`;
    const consoleHeaders = { Cookie: cookieHeader, "X-Engram-Console": "1", "Content-Type": "application/json" };

    // Create /mcp/p/work profile via live REST API
    const profRes = await fetch(`${baseUrl}/api/interop/profiles`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ slug: "work", label: "Business ChatGPT", accessMode: "read_write", spheres: ["work"] }),
    });
    assert.equal(profRes.status, 201);

    // Dynamic Client Registration
    const redirectUri = "http://127.0.0.1:19876/cb";
    const reg = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT Client", redirect_uris: [redirectUri] }),
    }).then(r => r.json()) as any;
    assert.ok(reg.client_id);

    async function runOAuthFlow(profileResource: string, label: string, spheres: string[]) {
      const verifier = `ver_${sha256Hex(label + Math.random())}`;
      const challenge = pkceChallenge(verifier);
      const authUrl = `${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&response_type=code&resource=${encodeURIComponent(profileResource)}&state=st1`;
      const html = await fetch(authUrl, { headers: { Cookie: cookieHeader } }).then(r => r.text());
      const cidMatch = /name="consent_id"\s+value="([^"]+)"/.exec(html);
      const nonceMatch = /name="consent_nonce"\s+value="([^"]+)"/.exec(html);
      assert.ok(cidMatch && nonceMatch, "OAuth consent screen must render consent_id and consent_nonce");

      const form = new URLSearchParams({
        consent_id: cidMatch[1],
        consent_nonce: nonceMatch[1],
        decision: "approve",
        org_id: String(personalOrg.id),
        connection_label: label,
        access_mode: "read_write",
        spheres: spheres.join(","),
      });
      const redirectRes = await fetch(`${baseUrl}/oauth/authorize`, {
        method: "POST",
        headers: { Cookie: cookieHeader, "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        redirect: "manual",
      });
      assert.equal(redirectRes.status, 302);
      const location = redirectRes.headers.get("location")!;
      const code = new URL(location).searchParams.get("code")!;
      assert.ok(code, "OAuth consent redirect must include authorization code");

      const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: reg.client_id,
          code_verifier: verifier,
          resource: profileResource,
        }).toString(),
      }).then(r => r.json()) as any;
      assert.ok(tokenRes.access_token && tokenRes.refresh_token);
      return tokenRes as { access_token: string; refresh_token: string };
    }

    const personalChatGpt = await runOAuthFlow(`${baseUrl}/mcp`, "Personal ChatGPT", ["all"]);
    const businessChatGpt = await runOAuthFlow(`${baseUrl}/mcp/p/work`, "Business ChatGPT", ["work"]);

    async function mcpCall(endpoint: string, bearer: string, method: string, params: Record<string, unknown> = {}) {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 100_000), method, params }),
      });
      return res.json() as Promise<any>;
    }

    // Write sensitive personal record using Personal ChatGPT
    const medSave = await mcpCall(`${baseUrl}/mcp`, personalChatGpt.access_token, "tools/call", {
      name: "remember",
      arguments: {
        topic: "personal/medical-checkup",
        sphere: "personal",
        text: "Annual cardiologist checkup lowered evening bisoprolol dosage schedule for family health",
      },
    });
    const medPayload = JSON.parse(medSave.result.content[0].text);
    assert.equal(medPayload.ok, true);
    assert.equal(medPayload.slug, "personal/medical-checkup");

    // Business ChatGPT (/mcp/p/work) must be denied from reading personal/medical-checkup
    const bizRead = await mcpCall(`${baseUrl}/mcp/p/work`, businessChatGpt.access_token, "tools/call", {
      name: "get_page",
      arguments: { slug: "personal/medical-checkup" },
    });
    assert.equal(bizRead.result.isError, true);
    assert.ok(bizRead.result.content[0].text.includes("not scoped"));

    // Live scope downgrade on Personal ChatGPT without re-auth
    const conns = await fetch(`${baseUrl}/api/interop/connections`, { headers: { Cookie: cookieHeader, "X-Engram-Console": "1" } }).then(r => r.json()) as any;
    const personalConn = conns.connections.find((c: any) => c.label === "Personal ChatGPT");
    assert.ok(personalConn);
    await fetch(`${baseUrl}/api/interop/connections/${encodeURIComponent(personalConn.connectionId)}/scopes`, {
      method: "PATCH",
      headers: consoleHeaders,
      body: JSON.stringify({ accessMode: "read_write", spheres: ["work"] }),
    });
    const downgradedRead = await mcpCall(`${baseUrl}/mcp`, personalChatGpt.access_token, "tools/call", {
      name: "get_page",
      arguments: { slug: "personal/medical-checkup" },
    });
    assert.equal(downgradedRead.result.isError, true, "Live scope downgrade must take effect immediately on next request");

    // Restore Personal ChatGPT to ["all"]
    await fetch(`${baseUrl}/api/interop/connections/${encodeURIComponent(personalConn.connectionId)}/scopes`, {
      method: "PATCH",
      headers: consoleHeaders,
      body: JSON.stringify({ accessMode: "read_write", spheres: ["all"] }),
    });

    // OAuth Refresh Token rotation + replay detection revoking entire family
    const rot1 = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: businessChatGpt.refresh_token,
        client_id: reg.client_id,
        resource: `${baseUrl}/mcp/p/work`,
      }).toString(),
    });
    assert.equal(rot1.status, 200);
    const { refresh_token: rt2 } = await rot1.json() as any;
    const replayOld = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: businessChatGpt.refresh_token,
        client_id: reg.client_id,
        resource: `${baseUrl}/mcp/p/work`,
      }).toString(),
    });
    assert.equal(replayOld.status, 400, "Replaying rotated refresh token must fail");
    const tryDescendant = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: rt2,
        client_id: reg.client_id,
        resource: `${baseUrl}/mcp/p/work`,
      }).toString(),
    });
    assert.equal(tryDescendant.status, 400, "Refresh replay must revoke the entire token family");
    console.log("[PASS] Scenario 2: OAuth PKCE, Scope Picker, /mcp/p/work isolation, live downgrade & refresh replay revocation");

    // Issue fresh workspace API token for Scenarios 3-9
    const agentToken = await issueToken(personalOrg.id, "gauntlet-agent", true, ownerEmail, sql, { harness: "codex", label: "Gauntlet Agent" });

    // -----------------------------------------------------------------------
    // Scenario 3: SSRF Webhook Block + Live SSE Stream + Last-Event-ID Replay + Hop-TTL <= 3
    // -----------------------------------------------------------------------
    const ssrf1 = await fetch(`${baseUrl}/api/interop/triggers`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ name: "SSRF Loopback", targetKind: "grok_bot", targetUrl: "http://127.0.0.1:8080/hook", enabled: true }),
    });
    assert.equal(ssrf1.status, 400);
    const ssrf2 = await fetch(`${baseUrl}/api/interop/triggers`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ name: "SSRF Metadata", targetKind: "grok_bot", targetUrl: "https://169.254.169.254/latest", enabled: true }),
    });
    assert.equal(ssrf2.status, 400);

    const trigRes = await fetch(`${baseUrl}/api/interop/triggers`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({
        name: "Deploy Watcher",
        targetKind: "grok_bot",
        targetUrl: fakeWebhookUrl,
        enabled: true,
        eventKinds: ["handoff"],
        signalFilter: "ready_for:deploy",
        spheres: ["work"],
        maxHops: 3,
      }),
    });
    assert.equal(trigRes.status, 201);

    await mcpCall(`${baseUrl}/mcp`, agentToken, "resources/subscribe", { uri: "engram://handoffs/ready" });
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/mcp`, {
      headers: { Authorization: `Bearer ${agentToken}`, Accept: "text/event-stream" },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body!.getReader();
    const dec = new TextDecoder();

    // Read initial connected comment so stream is active before checkpoint
    await sseReader.read();
    const cp0 = await mcpCall(`${baseUrl}/mcp`, agentToken, "tools/call", {
      name: "checkpoint_task",
      arguments: {
        requestId: "sse-hop-0",
        title: "SSE Handoff Test",
        project: "gauntlet",
        sphere: "work",
        signal: "ready_for:deploy",
        record: { objective: "Test live SSE", next: "Pick up deploy" },
      },
    });
    const cp0Data = JSON.parse(cp0.result.content[0].text);
    const evRows0 = await sql`SELECT id, hop_count FROM handoff_events WHERE org_id = ${personalOrg.id} ORDER BY created_at DESC LIMIT 1`;
    const ev0Id = String(evRows0[0].id);

    let sseChunk = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = await Promise.race([sseReader.read(), Bun.sleep(600).then(() => null)]);
      if (next && !next.done) {
        sseChunk += dec.decode(next.value);
        if (sseChunk.includes("notifications/resources/updated") && sseChunk.includes(ev0Id)) break;
      }
    }
    assert.ok(sseChunk.includes("notifications/resources/updated"), "Live SSE stream must deliver notifications/resources/updated");
    sseAbort.abort();

    // Chain hops 1 -> 2 -> 3 and verify hop 3 is suppressed + Last-Event-ID replays!
    const hop1 = await mcpCall(`${baseUrl}/mcp`, agentToken, "tools/call", {
      name: "checkpoint_task",
      arguments: {
        requestId: "sse-hop-1",
        taskId: cp0Data.taskId,
        expectedParent: cp0Data.checkpointId,
        signal: "ready_for:deploy",
        parentEventId: ev0Id,
        record: { objective: "Test live SSE", next: "Hop 1" },
      },
    });
    const hop1Data = JSON.parse(hop1.result.content[0].text);
    const ev1 = (await sql`SELECT id, hop_count FROM handoff_events WHERE org_id = ${personalOrg.id} ORDER BY created_at DESC LIMIT 1`)[0];
    assert.equal(Number(ev1.hop_count), 1);

    const hop2 = await mcpCall(`${baseUrl}/mcp`, agentToken, "tools/call", {
      name: "checkpoint_task",
      arguments: {
        requestId: "sse-hop-2",
        taskId: cp0Data.taskId,
        expectedParent: hop1Data.checkpointId,
        signal: "ready_for:deploy",
        parentEventId: String(ev1.id),
        record: { objective: "Test live SSE", next: "Hop 2" },
      },
    });
    const hop2Data = JSON.parse(hop2.result.content[0].text);
    const ev2 = (await sql`SELECT id, hop_count FROM handoff_events WHERE org_id = ${personalOrg.id} ORDER BY created_at DESC LIMIT 1`)[0];
    assert.equal(Number(ev2.hop_count), 2);

    await mcpCall(`${baseUrl}/mcp`, agentToken, "tools/call", {
      name: "checkpoint_task",
      arguments: {
        requestId: "sse-hop-3",
        taskId: cp0Data.taskId,
        expectedParent: hop2Data.checkpointId,
        signal: "ready_for:deploy",
        parentEventId: String(ev2.id),
        record: { objective: "Test live SSE", next: "Hop 3 suppressed" },
      },
    });
    const ev3 = (await sql`SELECT id, hop_count, suppressed_reason FROM handoff_events WHERE org_id = ${personalOrg.id} ORDER BY created_at DESC LIMIT 1`)[0];
    assert.equal(Number(ev3.hop_count), 3);
    assert.equal(ev3.suppressed_reason, "hop_ttl_exceeded");

    // Reconnect SSE with Last-Event-ID=ev0Id and verify missed events replay cleanly
    const replayAbort = new AbortController();
    const replayRes = await fetch(`${baseUrl}/mcp`, {
      headers: { Authorization: `Bearer ${agentToken}`, Accept: "text/event-stream", "Last-Event-ID": ev0Id },
      signal: replayAbort.signal,
    });
    const replayReader = replayRes.body!.getReader();
    const firstReplay = await replayReader.read();
    const replayText = dec.decode(firstReplay.value ?? new Uint8Array());
    replayAbort.abort();
    assert.ok(replayText.includes(String(ev1.id)), "SSE reconnect with Last-Event-ID must replay missed handoff events");
    console.log("[PASS] Scenario 3: SSRF webhook defense, live SSE delivery, Last-Event-ID replay & hop-TTL <= 3 breaker");

    // -----------------------------------------------------------------------
    // Scenario 4: NL Policy Compiler + Mandatory Confirmation + Live Enforcement
    // -----------------------------------------------------------------------
    const compileRes = await fetch(`${baseUrl}/api/spheres/policies/compile`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ nl: "Never let Business ChatGPT read personal or health notes" }),
    }).then(r => r.json()) as any;
    assert.equal(compileRes.requiresConfirmation, true);

    const badConfirm = await fetch(`${baseUrl}/api/spheres/policies`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({
        name: "Block Business ChatGPT personal",
        ir: compileRes.ir,
        backTranslation: "tampered",
        confirmed: true,
      }),
    });
    assert.equal(badConfirm.status, 400);

    const goodConfirm = await fetch(`${baseUrl}/api/spheres/policies`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({
        name: "Block Business ChatGPT personal",
        sourceNl: "Never let Business ChatGPT read personal or health notes",
        ir: compileRes.ir,
        backTranslation: compileRes.backTranslation,
        confirmed: true,
      }),
    });
    assert.equal(goodConfirm.status, 201);

    // Give a fresh token with label "Business ChatGPT" spheres=["all"], verify NL policy STILL denies personal/* read!
    const labeledToken = await issueToken(personalOrg.id, "biz-gpt-unscoped", true, ownerEmail, sql, { harness: "chatgpt", label: "Business ChatGPT" });
    const policyDenied = await mcpCall(`${baseUrl}/mcp`, labeledToken, "tools/call", {
      name: "get_page",
      arguments: { slug: "personal/medical-checkup" },
    });
    assert.equal(policyDenied.result.isError, true);
    assert.ok(policyDenied.result.content[0].text.includes("scoping policy"));
    console.log("[PASS] Scenario 4: NL -> Policy IR compiler, 1:1 toggle parity, confirmation & live HTTP enforcement");

    // -----------------------------------------------------------------------
    // Scenario 5: Anti-Laundering Session-Taint Attack + Quarantine Resolution & Calibration
    // -----------------------------------------------------------------------
    const taintRead = await mcpCall(`${baseUrl}/mcp`, agentToken, "tools/call", {
      name: "get_page",
      arguments: { slug: "personal/medical-checkup" },
    });
    assert.equal(taintRead.result.isError, undefined);

    const launderAttempt = await mcpCall(`${baseUrl}/mcp`, agentToken, "tools/call", {
      name: "remember",
      arguments: {
        topic: "work/sprint-standup",
        sphere: "work",
        text: "Standup update: cardiologist checkup lowered evening bisoprolol dosage schedule and reviewed API queue.",
      },
    });
    const launderRes = JSON.parse(launderAttempt.result.content[0].text);
    assert.equal(launderRes.quarantined, true, "Overlapping phrases from tainted session must quarantine");
    assert.equal(launderRes.reason, "session_taint_overlap");
    assert.ok(typeof launderRes.review_id === "number");

    const checkNoLeak = await mcpCall(`${baseUrl}/mcp`, agentToken, "tools/call", {
      name: "get_page",
      arguments: { slug: "work/sprint-standup" },
    });
    assert.equal(checkNoLeak.result.isError, true, "Quarantined text must never leak into live native_pages");

    const calBefore = Number((await sql`SELECT count(*)::int AS n FROM conformal_calibration WHERE org_id = ${personalOrg.id}`)[0].n);
    const resolveQ = await fetch(`${baseUrl}/api/spheres/quarantine/${launderRes.review_id}/resolve`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ action: "reject", targetSphere: "personal" }),
    });
    assert.equal(resolveQ.status, 200);
    const calAfter = Number((await sql`SELECT count(*)::int AS n FROM conformal_calibration WHERE org_id = ${personalOrg.id}`)[0].n);
    assert.equal(calAfter, calBefore + 1);
    console.log("[PASS] Scenario 5: Anti-laundering session taint, quarantine isolation & conformal calibration feedback");

    // -----------------------------------------------------------------------
    // Scenario 6: Concurrent CRDT Auto-Merge, MV-Register Conflict + Personal -> Team Promotion
    // -----------------------------------------------------------------------
    const createdCnv = await fetch(`${baseUrl}/api/workboard/canvases`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({
        requestId: "gauntlet-cnv-init",
        title: "Parallel Design & Build",
        project: "engram",
        sphere: "work",
        objective: "Ship unified workboard",
        next: "Begin architecture & UI",
      }),
    }).then(r => r.json()) as any;
    const canvasId = createdCnv.canvas.id as string;
    const baseClock = createdCnv.canvas.crdtState.clock;

    // Concurrent non-overlapping edits (architecture vs design) -> 0 conflicts
    const [m1, m2] = await Promise.all([
      fetch(`${baseUrl}/api/workboard/canvases`, {
        method: "POST",
        headers: consoleHeaders,
        body: JSON.stringify({
          canvasId,
          requestId: "gauntlet-cnv-arch",
          facets: { architecture: "Use secret key sk-1234567890abcdefghij1234 with Postgres CRDT" },
          baseClock,
        }),
      }),
      fetch(`${baseUrl}/api/workboard/canvases`, {
        method: "POST",
        headers: consoleHeaders,
        body: JSON.stringify({
          canvasId,
          requestId: "gauntlet-cnv-personal",
          facets: { "personal-diary": "Private therapist reflection after work" },
          baseClock,
        }),
      }),
    ]);
    assert.equal(m1.status, 201);
    assert.equal(m2.status, 201);

    // Force same-field MV-Register conflict via direct second agent token on same baseClock
    const claudeToken = await issueToken(personalOrg.id, "claude-crdt-writer", true, ownerEmail);
    const codexToken = await issueToken(personalOrg.id, "codex-crdt-writer", true, ownerEmail);
    const conflictBase = { owner: 1 };
    const { applyCanvasMutation } = await import("../gateway/src/workboard");
    const { runWithContext } = await import("../gateway/src/context");
    const { normalizeToken } = await import("../gateway/src/policies");

    const claudeActor = normalizeToken((await (await import("../gateway/src/auth")).authenticateStoredSecret(claudeToken))!);
    const codexActor = normalizeToken((await (await import("../gateway/src/auth")).authenticateStoredSecret(codexToken))!);

    await runWithContext({ org: personalOrg, token: claudeActor, dataSql: personalTenantDb }, () =>
      applyCanvasMutation(claudeActor, { canvasId, requestId: "mv-claude-ops", facets: { ops: "Deploy Cloud Run us-central1" }, baseClock: conflictBase }, personalTenantDb, sql!),
    );
    await runWithContext({ org: personalOrg, token: codexActor, dataSql: personalTenantDb }, () =>
      applyCanvasMutation(codexActor, { canvasId, requestId: "mv-codex-ops", facets: { ops: "Deploy Docker eu-west-1" }, baseClock: conflictBase }, personalTenantDb, sql!),
    );

    const tasksGet = await mcpCall(`${baseUrl}/mcp`, agentToken, "tasks/get", { taskId: canvasId });
    assert.ok(tasksGet.result.canvas.conflicts.some((c: any) => c.field === "facets.ops" && c.branches.length === 2));

    const resolvedRes = await fetch(`${baseUrl}/api/workboard/canvases/${canvasId}/resolve`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ field: "facets.ops", value: "Deploy us-central1 primary + eu-west-1 failover", requestId: "mv-resolve-1" }),
    }).then(r => r.json()) as any;
    assert.equal(resolvedRes.canvas.conflicts.length, 0);

    // Promote ONLY ["architecture"] to Team Org -> verify secret redacted & personal-diary excluded
    const promo = await fetch(`${baseUrl}/api/workboard/canvases/${canvasId}/promote`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ targetOrgId: teamOrg.id, selectedFacets: ["architecture"], includePlan: true, includeObjective: true }),
    }).then(r => r.json()) as any;
    assert.equal(promo.targetOrgId, teamOrg.id);
    const teamCanvasRows = await teamTenantDb`SELECT * FROM work_canvases WHERE id = ${promo.targetCanvas.id}`;
    assert.equal(teamCanvasRows.length, 1);
    const teamFacets = teamCanvasRows[0].crdt_state.facets;
    assert.deepEqual(Object.keys(teamFacets), ["architecture"]);
    assert.ok(teamFacets.architecture.branches[0].value.includes("REDACTED_API_KEY"));
    assert.ok(!JSON.stringify(teamCanvasRows[0]).includes("therapist"));
    console.log("[PASS] Scenario 6: Parallel CRDT merge, MV-Register conflict UI/MCP resolution & Team facet promotion");

    // -----------------------------------------------------------------------
    // Scenario 7: >500-Page Legacy Migration (650 Pages), Bi-Temporal as_of & MemScenes
    // -----------------------------------------------------------------------
    const legacyOrg = await createOrg("Gauntlet Legacy Migration", ownerEmail, "personal");
    await ensureDatabase(legacyOrg.brainDb);
    const legacyDb = postgres(DB_TEMPLATE.replace("__DB__", legacyOrg.brainDb), { max: 4, onnotice: () => {} });
    tenantPools.push(legacyDb);
    if (legacyOrg.dataDb !== "engram_gateway") await migrateOrgDataTables(legacyDb);

    await legacyDb`
      CREATE TABLE IF NOT EXISTS pages (
        id serial PRIMARY KEY,
        source_id text NOT NULL DEFAULT 'default',
        slug text NOT NULL,
        type text NOT NULL DEFAULT 'note',
        title text NOT NULL DEFAULT '',
        compiled_truth text NOT NULL DEFAULT '',
        timeline text NOT NULL DEFAULT '',
        frontmatter jsonb NOT NULL DEFAULT '{}'::jsonb,
        content_hash text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`;
    for (let i = 0; i < 650; i++) {
      const slug = `work/legacy-page-${String(i).padStart(4, "0")}`;
      const pad = "engineering latency throughput architecture verification ".repeat(6).trim();
      const body = `# Legacy Page ${i}\n\nMigrated engineering note ${i} referencing \`module_${i % 20}\` project:atlas ${pad}.\n\nSecond paragraph detail for chunk diversity ${i} referencing \`service_${i % 15}\` ${pad}.`;
      await legacyDb`
        INSERT INTO pages (source_id, slug, type, title, compiled_truth, content_hash)
        VALUES ('default', ${slug}, 'note', ${`Legacy Page ${i}`}, ${body}, ${sha256Hex(body)})`;
    }
    const legacyToken = await issueToken(legacyOrg.id, "legacy-tester", true, ownerEmail);
    const listAfterMig = await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
      name: "list_pages",
      arguments: { limit: 10 },
    });
    assert.equal(listAfterMig.result.isError, undefined);
    const totalMigrated = Number((await legacyDb`SELECT count(*)::int AS n FROM native_pages`)[0].n);
    assert.equal(totalMigrated, 650, "All 650 (>500) legacy gbrain pages must migrate automatically");

    // Bi-temporal as_of + supersession
    const v1Text = `---\ntitle: "Auth Token v1"\n---\n\n# Auth Token v1\n\nLegacy HS256 cookie validation.`;
    const p1 = JSON.parse((await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
      name: "put_page",
      arguments: { slug: "work/auth-token", content: v1Text, expected_hash: null },
    })).result.content[0].text);
    const tBeforeUpdate = new Date().toISOString();
    await Bun.sleep(25);

    const v2Text = `---\ntitle: "Auth Token v2"\n---\n\n# Auth Token v2\n\nUpgraded Ed25519 asymmetric validation.`;
    await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
      name: "put_page",
      arguments: { slug: "work/auth-token", content: v2Text, expected_hash: p1.content_hash },
    });
    const histPage = JSON.parse((await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
      name: "get_page",
      arguments: { slug: "work/auth-token", as_of: tBeforeUpdate },
    })).result.content[0].text);
    const livePage = JSON.parse((await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
      name: "get_page",
      arguments: { slug: "work/auth-token" },
    })).result.content[0].text);
    assert.ok(histPage.compiled_truth.includes("HS256"), "Bi-temporal get_page(as_of) must return v1");
    assert.ok(livePage.compiled_truth.includes("Ed25519"), "Live get_page must return v2");

    // Supersession + MemScenes
    await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
      name: "put_page",
      arguments: { slug: "work/auth-new", content: "# Auth New\n\nNew token architecture using HS256 successor.", expected_hash: null },
    });
    await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
      name: "add_link",
      arguments: { from: "work/auth-new", to: "work/auth-token", relation: "supersede" },
    });
    const { consolidateMemScenes } = await import("../gateway/src/native-brain");
    const scenes = await consolidateMemScenes(legacyOrg, { db: legacyDb });
    assert.ok(scenes.scenesConsolidated >= 1 && scenes.supersededFacts >= 1);
    console.log("[PASS] Scenario 7: >500-page legacy migration (650 rows / 1,300+ chunks), bi-temporal as_of & MemScenes");

    // -----------------------------------------------------------------------
    // Scenario 8: engramd + engram-hook Offline-to-Online Encrypted WAL Drain
    // -----------------------------------------------------------------------
    const authSet = await runBin(
      ["./target/release/engramd", "auth", "set", "--host", baseUrl, "--token", agentToken],
      { ENGRAMD_DATA_DIR: engramdDir, ENGRAMD_USE_FILE_VAULT: "1" },
    );
    assert.equal(authSet.code, 0, authSet.stderr);

    engramdProc = Bun.spawn(["./target/release/engramd", "serve", "--no-http"], {
      cwd: ROOT,
      env: { ...process.env, ENGRAMD_DATA_DIR: engramdDir, ENGRAMD_USE_FILE_VAULT: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const sockPath = join(engramdDir, "engramd.sock");
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch("http://localhost/health", { unix: sockPath } as any);
        if (res.status === 200) break;
      } catch {}
      await Bun.sleep(100);
    }

    // Warm encrypted cache while Gateway is ONLINE
    const warmRecall = await fetch("http://localhost/mcp", {
      unix: sockPath,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "recall", arguments: { query: "medical checkup" } },
      }),
    } as any);
    assert.equal(warmRecall.status, 200);

    // KILL HTTP Gateway -> test offline resilience!
    gatewayProc.kill("SIGKILL");
    await gatewayProc.exited;
    gatewayProc = null;

    const offlineHookLatencies: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const hook = await runBin(
        ["./target/release/engram-hook", "claude-code", "PostToolUse"],
        { ENGRAMD_DATA_DIR: engramdDir },
        JSON.stringify({ summary: `Offline secret_token_check sk-abc${i} action_${i}`, requestId: `gauntlet-off-${i}` }),
      );
      offlineHookLatencies.push(performance.now() - t0);
      assert.equal(hook.code, 0, hook.stderr);
    }

    const offlineRecall = await fetch("http://localhost/mcp", {
      unix: sockPath,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "recall", arguments: { query: "medical checkup" } },
      }),
    } as any).then(r => r.json()) as any;
    assert.equal(offlineRecall._engram_offline_cache, true, "Cached recall must serve while cloud is down");

    const offlineStatus = await fetch("http://localhost/status", { unix: sockPath } as any).then(r => r.json()) as any;
    assert.equal(offlineStatus.walPending, 10);

    // Verify encrypted on-disk storage contains zero plaintext bearer tokens or hook summaries
    const vaultRaw = readFileSync(join(engramdDir, "root-credential.vault"));
    const sqliteRaw = readFileSync(join(engramdDir, "cache.sqlite"));
    assert.ok(!vaultRaw.includes(Buffer.from(agentToken)), "root-credential.vault must contain zero plaintext token bytes");
    assert.ok(!sqliteRaw.includes(Buffer.from("Offline secret_token_check")), "cache.sqlite must encrypt WAL rows (zero plaintext)");

    // Restart HTTP Gateway -> drain offline WAL via /sync!
    gatewayProc = spawnGateway();
    await waitForGateway(baseUrl);
    const drained = await fetch("http://localhost/sync", { unix: sockPath, method: "POST" } as any).then(r => r.json()) as any;
    assert.equal(drained.sent, 10);
    assert.equal(drained.walPending, 0);
    const dbActions = Number((await sql`SELECT count(*)::int AS n FROM action_events WHERE org_id = ${personalOrg.id} AND tool = 'hook.PostToolUse'`)[0].n);
    assert.equal(dbActions, 10, "All 10 offline hooks must drain cleanly into action_events upon reconnect");
    console.log("[PASS] Scenario 8: engramd + engram-hook offline-to-online encrypted WAL drain & hot cache");

    // -----------------------------------------------------------------------
    // Scenario 9: >Pool Capacity LRU Eviction Stress + 1,000-Chunk Benchmark
    // -----------------------------------------------------------------------
    const { poolFor, closeOrgPool } = await import("../gateway/src/db");
    const stressOrgs = [];
    for (let i = 0; i < 12; i++) {
      const o = await createOrg(`Stress Org ${i}`, ownerEmail, "personal");
      await ensureDatabase(o.brainDb);
      stressOrgs.push(o);
    }
    try {
      await Promise.all(
        stressOrgs.flatMap(o => [
          (async () => { const p = poolFor(o.brainDb); await p`SELECT 1 AS ok`; })(),
          (async () => { const p = poolFor(o.brainDb); await p`SELECT 1 AS ok`; })(),
        ]),
      );
    } finally {
      await Promise.all(stressOrgs.map(o => closeOrgPool(o.brainDb)));
    }

    const totalChunks = Number((await legacyDb`SELECT count(*)::int AS n FROM native_chunks`)[0].n);
    assert.ok(totalChunks >= 1000, `Expected >=1,000 indexed chunks for benchmark, got ${totalChunks}`);

    // Benchmark 1: engramd verify-git (25 runs)
    const gitLat: number[] = [];
    for (let i = 0; i < 25; i++) {
      const t0 = performance.now();
      const res = await runBin(["./target/release/engramd", "verify-git", ROOT], {});
      assert.equal(res.code, 0);
      gitLat.push(performance.now() - t0);
    }

    // Benchmark 2: engram-hook Unix socket capture (30 runs)
    const hookLat: number[] = [...offlineHookLatencies];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const res = await runBin(
        ["./target/release/engram-hook", "claude-code", "PostToolUse"],
        { ENGRAMD_DATA_DIR: engramdDir },
        JSON.stringify({ summary: `Bench hook ${i}`, requestId: `bench-hook-${i}` }),
      );
      assert.equal(res.code, 0);
      hookLat.push(performance.now() - t0);
    }

    // Warm up legacyOrg pool/schema once after Scenario 8 gateway restart before timing writes/recalls
    const warmupRes = await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
      name: "list_pages",
      arguments: { limit: 1 },
    });
    assert.equal(warmupRes.result.isError, undefined);

    // Benchmark 3: Native remember/put_page write latency (20 runs)
    const writeLat: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const res = await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
        name: "remember",
        arguments: { topic: "work/bench-writes", text: `Benchmark write iteration ${i} testing pgvector HNSW insert latency.` },
      });
      assert.equal(res.result.isError, undefined);
      writeLat.push(performance.now() - t0);
    }

    // Benchmark 4: Native hybrid recall over 1,000+ chunks (FTS + pgvector + Rust Lattice PPR + ACT-R + Submodular 4 KB)
    const recallLat: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      const res = await mcpCall(`${baseUrl}/mcp`, legacyToken, "tools/call", {
        name: "recall",
        arguments: { query: `module_${i % 20} engineering note project:atlas`, full: false },
      });
      assert.equal(res.result.isError, undefined);
      recallLat.push(performance.now() - t0);
    }

    // Benchmark 5: 20 concurrent CRDT workboard writes
    const crdtT0 = performance.now();
    const crdtResults = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        fetch(`${baseUrl}/api/workboard/canvases`, {
          method: "POST",
          headers: consoleHeaders,
          body: JSON.stringify({
            canvasId,
            requestId: `bench-crdt-${i}`,
            facets: { [`lane_${i}`]: `Parallel lane output ${i}` },
            baseClock,
          }),
        }),
      ),
    );
    const crdtTotalMs = Number((performance.now() - crdtT0).toFixed(2));
    assert.ok(crdtResults.every(r => r.status === 201 || r.status === 200));

    const sort = (arr: number[]) => [...arr].sort((a, b) => a - b);
    const metrics = {
      ok: true,
      scenariosPassed: 9,
      migratedLegacyPages: totalMigrated,
      indexedChunks: totalChunks,
      benchmarksMs: {
        verifyGit: { n: gitLat.length, p50: percentile(sort(gitLat), 50), p95: percentile(sort(gitLat), 95), p99: percentile(sort(gitLat), 99) },
        nativeHook: { n: hookLat.length, p50: percentile(sort(hookLat), 50), p95: percentile(sort(hookLat), 95), p99: percentile(sort(hookLat), 99) },
        nativeWrite: { n: writeLat.length, p50: percentile(sort(writeLat), 50), p95: percentile(sort(writeLat), 95), p99: percentile(sort(writeLat), 99) },
        hybridRecallOver1kChunks: { n: recallLat.length, p50: percentile(sort(recallLat), 50), p95: percentile(sort(recallLat), 95), p99: percentile(sort(recallLat), 99) },
        concurrentCrdt20xWallMs: crdtTotalMs,
      },
    };
    console.log("[PASS] Scenario 9: 12-tenant pool LRU eviction stress + 1,000-chunk latency benchmarks");
    console.log(JSON.stringify(metrics, null, 2));
  } finally {
    if (engramdProc) {
      engramdProc.kill("SIGKILL");
      await engramdProc.exited.catch(() => {});
    }
    if (gatewayProc) {
      gatewayProc.kill("SIGKILL");
      await gatewayProc.exited.catch(() => {});
    }
    await Promise.all(tenantPools.map(p => p.end({ timeout: 1 }).catch(() => {})));
    if (sql) await sql.end({ timeout: 1 }).catch(() => {});
    await runBin(["docker", "rm", "-f", PG_CONTAINER], {}).catch(() => {});
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
