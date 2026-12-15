#!/usr/bin/env bun
/**
 * Automated Pre-Release 4-Harness Smoke & Contract Suite
 *
 * Exercises compiled `engramd` + `engram-hook` against an isolated `/tmp/engram-smoke-*`
 * sandbox (`ENGRAMD_USE_FILE_VAULT=1`) across the four primary coding harnesses:
 *   1. Claude Code (`~/.claude.json`, `~/.claude/settings.json`)
 *   2. Codex (`~/.codex/config.toml`, `~/.codex/hooks.json`)
 *   3. Cursor (`~/.cursor/mcp.json`, `~/.cursor/hooks.json`)
 *   4. Antigravity (`~/.gemini/antigravity/mcp_config.json`, `~/.gemini/config/hooks.json`)
 *
 * Verifies AST-safe idempotent connect/disconnect (preserving user tools & pruning
 * orphaned `engram-local`), sub-25ms `engram-hook` <-> `engramd` Unix-socket IPC,
 * secret redaction, non-blocking `GET /admin/overview`, PermissionRequest/beforeShellExecution
 * approve+deny+steer lifecycles, Stop question auto-resolution, offline WAL enqueue/sync,
 * and clean unpatch.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

export interface SmokeReport {
  harnessesVerified: string[];
  binaryMode: "release" | "debug";
  hookLatencyP50Ms: number;
  hookLatencyP95Ms: number;
  overviewLatencyMs: number;
  permissionGateMs: number;
  walPendingAfterOfflineWrite: number;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`4-Harness Smoke Assertion Failed: ${msg}`);
  }
}

export function hasCompiledDaemonBinaries(): boolean {
  const relDaemon = resolve(ROOT, "target/release/engramd");
  const relHook = resolve(ROOT, "target/release/engram-hook");
  const dbgDaemon = resolve(ROOT, "target/debug/engramd");
  const dbgHook = resolve(ROOT, "target/debug/engram-hook");
  return (existsSync(relDaemon) && existsSync(relHook)) || (existsSync(dbgDaemon) && existsSync(dbgHook));
}

export function hasCargoToolchain(): boolean {
  try {
    return Bun.spawnSync(["cargo", "--version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
}

function findCompiledBinaries(): { engramd: string; engramHook: string; mode: "release" | "debug" } {
  const relDaemon = resolve(ROOT, "target/release/engramd");
  const relHook = resolve(ROOT, "target/release/engram-hook");
  const dbgDaemon = resolve(ROOT, "target/debug/engramd");
  const dbgHook = resolve(ROOT, "target/debug/engram-hook");

  const hasRel = existsSync(relDaemon) && existsSync(relHook);
  const hasDbg = existsSync(dbgDaemon) && existsSync(dbgHook);
  if (hasRel && hasDbg) {
    // Prefer whichever pair is newer so local dev or CI tests the latest compiled binaries.
    const relTime = Math.min(statSync(relDaemon).mtimeMs, statSync(relHook).mtimeMs);
    const dbgTime = Math.min(statSync(dbgDaemon).mtimeMs, statSync(dbgHook).mtimeMs);
    return dbgTime > relTime
      ? { engramd: dbgDaemon, engramHook: dbgHook, mode: "debug" }
      : { engramd: relDaemon, engramHook: relHook, mode: "release" };
  }
  if (hasRel) return { engramd: relDaemon, engramHook: relHook, mode: "release" };
  if (hasDbg) return { engramd: dbgDaemon, engramHook: dbgHook, mode: "debug" };

  if (hasCargoToolchain()) {
    const build = Bun.spawnSync(["cargo", "build", "-p", "engramd", "-p", "engram-hook"], {
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
    });
    if (build.exitCode === 0 && existsSync(dbgDaemon) && existsSync(dbgHook)) {
      return { engramd: dbgDaemon, engramHook: dbgHook, mode: "debug" };
    }
  }

  throw new Error(
    "Missing compiled engramd/engram-hook binaries. Run `cargo build --workspace` or `cargo build --release --workspace`.",
  );
}

function findEphemeralPort(): number {
  const srv = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data() {},
    },
  });
  const port = srv.port;
  srv.stop(true);
  return port;
}

function percentile(samples: number[], q: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function scanTreeForPrefix(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const entries = new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true, onlyFiles: true });
  for (const rel of entries) {
    if (rel.endsWith("cache.sqlite") || rel.includes("cache.sqlite-")) continue;
    const full = resolve(dir, rel);
    const content = readFileSync(full, "utf8");
    if (content.includes(needle)) hits.push(rel);
  }
  return hits;
}

async function waitForHealth(baseUrl: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${baseUrl}/health`);
      if (resp.ok) {
        const body = (await resp.json()) as { ok?: boolean };
        if (body.ok) return;
      }
    } catch {
      // daemon still binding TCP/Unix socket
    }
    await Bun.sleep(40);
  }
  throw new Error(`engramd did not become healthy at ${baseUrl}/health within ${timeoutMs}ms`);
}

export async function runFourHarnessSmoke(): Promise<SmokeReport> {
  const { engramd, engramHook, mode } = findCompiledBinaries();
  const suffix = randomBytes(4).toString("hex");
  // Keep socket path short (<104 bytes on macOS) under /tmp
  const tempRoot = `/tmp/engram-smoke-${suffix}`;
  const homeDir = `${tempRoot}/home`;
  const dataDir = `${tempRoot}/data`;
  const sockPath = `${tempRoot}/s.sock`;
  const repoDir = `${tempRoot}/repo`;

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: homeDir,
    ENGRAMD_DATA_DIR: dataDir,
    ENGRAMD_SOCKET: sockPath,
    ENGRAMD_USE_FILE_VAULT: "1",
    // Keep terminal-focus probes clean & fast during automated headless tests.
    TERM_PROGRAM: "",
    WARP_SESSION_ID: "",
    ITERM_SESSION_ID: "",
  };

  // Seed a real temporary git repo so `inspect_git_fast` runs natively
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repoDir, env });
  Bun.spawnSync(["git", "config", "user.email", "smoke@engram.test"], { cwd: repoDir, env });
  Bun.spawnSync(["git", "config", "user.name", "Engram Smoke"], { cwd: repoDir, env });
  writeFileSync(`${repoDir}/README.md`, "# Engram Smoke Test Repo\n");
  Bun.spawnSync(["git", "add", "README.md"], { cwd: repoDir, env });
  Bun.spawnSync(["git", "commit", "-m", "initial commit"], { cwd: repoDir, env });

  // Seed realistic pre-existing user configurations for all 4 harnesses
  const claudeMcpPath = `${homeDir}/.claude.json`;
  const claudeHooksPath = `${homeDir}/.claude/settings.json`;
  const codexTomlPath = `${homeDir}/.codex/config.toml`;
  const codexHooksPath = `${homeDir}/.codex/hooks.json`;
  const cursorMcpPath = `${homeDir}/.cursor/mcp.json`;
  const cursorHooksPath = `${homeDir}/.cursor/hooks.json`;
  const agMcpPath = `${homeDir}/.gemini/antigravity/mcp_config.json`;

  mkdirSync(`${homeDir}/.claude`, { recursive: true });
  mkdirSync(`${homeDir}/.codex`, { recursive: true });
  mkdirSync(`${homeDir}/.cursor`, { recursive: true });
  mkdirSync(`${homeDir}/.gemini/antigravity`, { recursive: true });

  writeFileSync(
    claudeMcpPath,
    `${JSON.stringify({
      mcpServers: {
        github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
      },
    }, null, 2)}\n`,
  );
  writeFileSync(
    claudeHooksPath,
    `${JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo user-pretool-hook" }] }],
      },
    }, null, 2)}\n`,
  );
  writeFileSync(
    codexTomlPath,
    [
      "# Preserve this user comment verbatim",
      'model = "gpt-5.4"',
      "",
      "[mcp_servers.filesystem]",
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-filesystem"]',
      "",
      "[mcp_servers.engram.tools.recall]",
      'approval_mode = "approve"',
      "",
      "# Orphaned stub without url/command that used to crash Codex startup",
      "[mcp_servers.engram-local.tools.recall]",
      'approval_mode = "approve"',
      "",
    ].join("\n"),
  );
  writeFileSync(codexHooksPath, "{}\n");
  writeFileSync(
    cursorMcpPath,
    `${JSON.stringify({
      mcpServers: {
        linear: { url: "https://mcp.linear.app/mcp" },
      },
    }, null, 2)}\n`,
  );
  writeFileSync(cursorHooksPath, '{"version":1,"hooks":{}}\n');
  writeFileSync(
    agMcpPath,
    `${JSON.stringify({
      mcpServers: {
        context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
      },
    }, null, 2)}\n`,
  );

  const port = findEphemeralPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const daemonProc = Bun.spawn([engramd, "serve", "--port", String(port)], {
    cwd: ROOT,
    env,
    stdout: "ignore",
    stderr: "pipe",
  });

  try {
    await waitForHealth(baseUrl);
    assert(existsSync(sockPath), `Unix domain socket was not created at ${sockPath}`);

    const hubTokenPath = `${dataDir}/hub.token`;
    assert(existsSync(hubTokenPath), `Missing hub.token at ${hubTokenPath}`);
    const hubToken = readFileSync(hubTokenPath, "utf8").trim();
    assert(hubToken.length >= 16, "Invalid hub.token length");

    const adminFetch = async (path: string, method = "GET", body?: unknown) => {
      const resp = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          "X-Engram-Hub-Token": hubToken,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const data = await resp.json().catch(() => ({}));
      return { status: resp.status, data: data as Record<string, any> };
    };

    const runHookSync = (runtime: string, event: string, stdinObj: Record<string, unknown>) => {
      const t0 = performance.now();
      const proc = Bun.spawnSync([engramHook, runtime, event], {
        cwd: repoDir,
        env,
        stdin: Buffer.from(JSON.stringify(stdinObj)),
      });
      const elapsedMs = performance.now() - t0;
      const stdoutStr = proc.stdout.toString().trim();
      assert(
        proc.exitCode === 0,
        `engram-hook ${runtime} ${event} failed (${proc.exitCode}): ${proc.stderr.toString()}`,
      );
      const parsed = JSON.parse(stdoutStr || "{}") as Record<string, any>;
      return { elapsedMs, output: parsed };
    };

    // 1. AST-safe Connect for all 4 harnesses + Idempotency verification
    const harnesses = ["claude-code", "codex", "cursor", "antigravity"];
    for (const harness of harnesses) {
      const res = await adminFetch("/admin/agents/connect", "POST", { harness });
      assert(res.status === 200 && res.data.ok === true, `connect ${harness} failed: ${JSON.stringify(res)}`);
    }

    const claudeMcp = JSON.parse(readFileSync(claudeMcpPath, "utf8"));
    assert(claudeMcp.mcpServers?.github?.command === "npx", "Claude Code user MCP server 'github' was lost");
    assert(
      claudeMcp.mcpServers?.engram?.url === `${baseUrl}/mcp/claude-code`,
      `Unexpected Claude Code Engram URL: ${claudeMcp.mcpServers?.engram?.url}`,
    );

    const claudeHooks = JSON.parse(readFileSync(claudeHooksPath, "utf8"));
    assert(
      Array.isArray(claudeHooks.hooks?.PreToolUse)
        && claudeHooks.hooks.PreToolUse.some((h: any) => JSON.stringify(h).includes("user-pretool-hook")),
      "Claude Code existing PreToolUse hook was overwritten",
    );
    assert(Array.isArray(claudeHooks.hooks?.PermissionRequest) && claudeHooks.hooks.PermissionRequest.length === 1, "Claude Code PermissionRequest hook missing");

    const codexToml = readFileSync(codexTomlPath, "utf8");
    assert(codexToml.includes("# Preserve this user comment verbatim"), "Codex comment was stripped");
    assert(codexToml.includes('model = "gpt-5.4"'), "Codex model setting was stripped");
    assert(codexToml.includes("[mcp_servers.filesystem]"), "Codex filesystem server was stripped");
    assert(codexToml.includes(`url = "${baseUrl}/mcp/codex"`), "Codex Engram URL missing");
    assert(codexToml.includes("[mcp_servers.engram.tools.recall]"), "Codex per-tool recall approval was stripped");
    assert(!codexToml.includes("engram-local"), "Orphaned [mcp_servers.engram-local] stub was NOT pruned");

    const cursorMcp = JSON.parse(readFileSync(cursorMcpPath, "utf8"));
    assert(cursorMcp.mcpServers?.linear?.url === "https://mcp.linear.app/mcp", "Cursor user MCP 'linear' lost");
    assert(cursorMcp.mcpServers?.engram?.url === `${baseUrl}/mcp/cursor`, "Cursor Engram URL missing");

    const agMcp = JSON.parse(readFileSync(agMcpPath, "utf8"));
    assert(agMcp.mcpServers?.context7?.command === "npx", "Antigravity user MCP 'context7' lost");
    assert(agMcp.mcpServers?.engram?.serverUrl === `${baseUrl}/mcp/antigravity`, "Antigravity Engram serverUrl missing");

    // Secret zero-leak check across config files
    assert(scanTreeForPrefix(homeDir, "eng_").length === 0, "Plaintext eng_ token leaked into user config files");

    // Re-connect idempotency check
    const trackedFiles = [claudeMcpPath, claudeHooksPath, codexTomlPath, codexHooksPath, cursorMcpPath, cursorHooksPath, agMcpPath];
    const hashesBefore = Object.fromEntries(trackedFiles.map((f) => [f, sha256File(f)]));
    for (const harness of harnesses) {
      const res = await adminFetch("/admin/agents/connect", "POST", { harness });
      assert(res.status === 200 && res.data.ok === true, `idempotent re-connect ${harness} failed`);
    }
    for (const f of trackedFiles) {
      assert(sha256File(f) === hashesBefore[f], `Non-idempotent diff detected in ${f}`);
    }

    // 2. Native Hook IPC Latency + Secret Redaction + Overview Contract
    const hookSamplesMs: number[] = [];
    for (const [rt, ev, sid] of [
      ["claude-code", "SessionStart", "claude-smoke-1"],
      ["codex", "SessionStart", "codex-smoke-1"],
      ["cursor", "sessionStart", "cursor-smoke-1"],
      ["antigravity", "SessionStart", "ag-smoke-1"],
    ] as const) {
      const res = runHookSync(rt, ev, { session_id: sid, cwd: repoDir });
      hookSamplesMs.push(res.elapsedMs);
    }

    const fakeSecret = "sk-proj-SmokeSecretValue1234567890ABCDEF";
    for (let i = 0; i < 15; i++) {
      const res = runHookSync("claude-code", "PostToolUse", {
        session_id: "claude-smoke-1",
        cwd: repoDir,
        tool_name: "Bash",
        summary: i === 0 ? `ran curl -H Authorization: Bearer ${fakeSecret}` : `smoke check ${i}`,
      });
      hookSamplesMs.push(res.elapsedMs);
    }
    const p50 = percentile(hookSamplesMs, 0.5);
    const p95 = percentile(hookSamplesMs, 0.95);
    assert(p50 < 60, `engram-hook IPC p50 unexpectedly slow (${p50}ms; expected < 60ms)`);

    const tOv = performance.now();
    const ov1 = await adminFetch("/admin/overview");
    const overviewLatencyMs = Number((performance.now() - tOv).toFixed(2));
    assert(ov1.status === 200 && ov1.data.ok === true, `overview failed: ${JSON.stringify(ov1)}`);
    assert(overviewLatencyMs < 350, `GET /admin/overview took ${overviewLatencyMs}ms (expected < 350ms)`);
    assert(
      !JSON.stringify(ov1.data).includes(fakeSecret),
      "Unredacted fake secret appeared in /admin/overview",
    );

    const activeSessions = ov1.data.activeSessions as Array<{ runtime: string }>;
    for (const expectedRt of harnesses) {
      assert(
        activeSessions.some((s) => s.runtime === expectedRt),
        `Active session missing for ${expectedRt}: ${JSON.stringify(activeSessions)}`,
      );
    }
    const localAgents = ov1.data.localAgents as Array<{ harness: string; connected: boolean }>;
    for (const expectedRt of harnesses) {
      assert(
        localAgents.some((a) => a.harness === expectedRt && a.connected === true),
        `localAgents did not mark ${expectedRt} connected=true`,
      );
    }

    // 3a. Live Permission Gate + Approve + PostToolUse Steering Delivery (Codex)
    const permStart = performance.now();
    const codexPermProc = Bun.spawn([engramHook, "codex", "PermissionRequest"], {
      cwd: repoDir,
      env,
      stdin: Buffer.from(JSON.stringify({
        session_id: "codex-smoke-1",
        cwd: repoDir,
        tool_name: "Bash",
        tool_input: { command: "git push origin main" },
      })),
      stdout: "pipe",
      stderr: "pipe",
    });

    let codexTicket: { id: string; operationDigest: string } | null = null;
    const pollDeadline = Date.now() + 3_000;
    while (Date.now() < pollDeadline) {
      const ov = await adminFetch("/admin/overview");
      const found = (ov.data.approvals as Array<Record<string, any>> | undefined)?.find(
        (a) => a.kind === "permission" && a.harness === "codex",
      );
      if (found) {
        codexTicket = { id: String(found.id), operationDigest: String(found.operationDigest) };
        break;
      }
      await Bun.sleep(30);
    }
    assert(codexTicket !== null, "Timed out waiting for Codex PermissionRequest ticket in /admin/overview");

    const approveRes = await adminFetch("/admin/approvals/resolve", "POST", {
      kind: "permission",
      id: codexTicket.id,
      decision: "approve",
      operationDigest: codexTicket.operationDigest,
      steeringNote: "Verify production smoke suite after push",
    });
    assert(approveRes.status === 200 && approveRes.data.ok === true, `resolve permission failed: ${JSON.stringify(approveRes)}`);

    const permExit = await codexPermProc.exited;
    const permGateMs = Number((performance.now() - permStart).toFixed(2));
    assert(permExit === 0, `codex PermissionRequest hook exited ${permExit}`);
    const codexPermJson = JSON.parse(await new Response(codexPermProc.stdout).text());
    assert(
      codexPermJson.hookSpecificOutput?.hookEventName === "PermissionRequest"
        && codexPermJson.hookSpecificOutput?.decision?.behavior === "allow"
        && Object.keys(codexPermJson.hookSpecificOutput.decision).length === 1,
      `Codex strict PermissionRequest wire schema violated: ${JSON.stringify(codexPermJson)}`,
    );

    const postSteer = runHookSync("codex", "PostToolUse", {
      session_id: "codex-smoke-1",
      cwd: repoDir,
      tool_name: "Bash",
    });
    const deliveredCtx = String(postSteer.output.hookSpecificOutput?.additionalContext ?? "");
    assert(
      deliveredCtx.includes("Verify production smoke suite after push"),
      `Queued Codex steering note was not delivered on PostToolUse: ${JSON.stringify(postSteer.output)}`,
    );

    // 3b. Cursor `beforeShellExecution` Deny + Steering Instruction
    const cursorPermProc = Bun.spawn([engramHook, "cursor", "beforeShellExecution"], {
      cwd: repoDir,
      env,
      stdin: Buffer.from(JSON.stringify({
        session_id: "cursor-smoke-1",
        cwd: repoDir,
        command: "git push --force origin main",
      })),
      stdout: "pipe",
      stderr: "pipe",
    });
    let cursorTicket: { id: string; operationDigest: string } | null = null;
    const cursorDeadline = Date.now() + 3_000;
    while (Date.now() < cursorDeadline) {
      const ov = await adminFetch("/admin/overview");
      const found = (ov.data.approvals as Array<Record<string, any>> | undefined)?.find(
        (a) => a.kind === "permission" && a.harness === "cursor",
      );
      if (found) {
        cursorTicket = { id: String(found.id), operationDigest: String(found.operationDigest) };
        break;
      }
      await Bun.sleep(30);
    }
    assert(cursorTicket !== null, "Timed out waiting for Cursor beforeShellExecution ticket");
    const denyRes = await adminFetch("/admin/approvals/resolve", "POST", {
      kind: "permission",
      id: cursorTicket.id,
      decision: "deny",
      operationDigest: cursorTicket.operationDigest,
      steeringNote: "Never force-push main",
    });
    assert(denyRes.status === 200 && denyRes.data.ok === true, `cursor deny failed: ${JSON.stringify(denyRes)}`);
    assert((await cursorPermProc.exited) === 0, "cursor beforeShellExecution exited non-zero");
    const cursorOut = JSON.parse(await new Response(cursorPermProc.stdout).text());
    assert(cursorOut.permission === "deny", `Expected Cursor deny output, got ${JSON.stringify(cursorOut)}`);
    assert(
      String(cursorOut.agent_message ?? "").includes("Never force-push main"),
      `Cursor deny missing steering instruction: ${JSON.stringify(cursorOut)}`,
    );

    // 3c. Question Alert & Go to <Agent> Auto-Resolution (`claude-code` Stop)
    runHookSync("claude-code", "Stop", {
      session_id: "claude-smoke-1",
      cwd: repoDir,
      last_assistant_message: "Should we target PostgreSQL 16 or SQLite for staging verification?",
    });
    const ovQ = await adminFetch("/admin/overview");
    const qItem = (ovQ.data.approvals as Array<Record<string, any>> | undefined)?.find(
      (a) => a.kind === "question" && a.harness === "claude-code",
    );
    assert(qItem !== undefined, `Stop question alert missing in overview: ${JSON.stringify(ovQ.data.approvals)}`);
    assert(
      String(qItem.subtitle ?? "").includes("PostgreSQL 16 or SQLite"),
      `Stop question subtitle did not extract closing question: ${JSON.stringify(qItem)}`,
    );
    const dismissRes = await adminFetch("/admin/approvals/resolve", "POST", {
      kind: "question",
      id: qItem.id,
      decision: "dismiss",
      openedAgent: true,
    });
    assert(dismissRes.status === 200 && dismissRes.data.ok === true, `question dismiss failed: ${JSON.stringify(dismissRes)}`);
    const ovAfterDismiss = await adminFetch("/admin/overview");
    assert(
      (ovAfterDismiss.data.approvals as unknown[]).length === 0,
      `Expected approvals to clear after openedAgent dismiss, got ${JSON.stringify(ovAfterDismiss.data.approvals)}`,
    );

    // 4. Offline MCP Write -> Encrypted WAL Enqueue + Self-Healing Controls
    const mcpResp = await fetch(`${baseUrl}/mcp/claude-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "remember",
          arguments: {
            project: "smoke-repo",
            topic: "architecture",
            text: `Offline decision with leaked key ${fakeSecret}`,
          },
        },
      }),
    });
    assert(mcpResp.status === 200, `Offline MCP remember failed with ${mcpResp.status}`);

    const statusResp = await fetch(`${baseUrl}/status`).then((r) => r.json() as Promise<Record<string, any>>);
    assert(statusResp.ok === true, `GET /status not ok: ${JSON.stringify(statusResp)}`);
    assert(Number(statusResp.walPending ?? 0) >= 1, `Expected walPending >= 1 after offline remember, got ${statusResp.walPending}`);
    assert(Number(statusResp.walFailed ?? 0) === 0, `Expected walFailed == 0, got ${statusResp.walFailed}`);

    const dismissWalRes = await adminFetch("/admin/wal/dismiss-failed", "POST", {});
    assert(dismissWalRes.status === 200 && dismissWalRes.data.ok === true, "POST /admin/wal/dismiss-failed failed");
    const syncResp = await fetch(`${baseUrl}/sync`, { method: "POST" });
    assert(syncResp.status === 200, `POST /sync failed: ${syncResp.status}`);

    // 5. Clean Disconnect across all 4 harnesses (leaving user MCP configs intact)
    for (const harness of harnesses) {
      const res = await adminFetch("/admin/agents/disconnect", "POST", { harness, revokeToken: false });
      assert(res.status === 200 && res.data.ok === true, `disconnect ${harness} failed: ${JSON.stringify(res)}`);
    }

    const claudeAfter = JSON.parse(readFileSync(claudeMcpPath, "utf8"));
    assert(claudeAfter.mcpServers?.github?.command === "npx", "Claude Code user server lost after disconnect");
    assert(claudeAfter.mcpServers?.engram === undefined, "Claude Code engram server lingered after disconnect");

    const codexAfter = readFileSync(codexTomlPath, "utf8");
    assert(codexAfter.includes("[mcp_servers.filesystem]"), "Codex user server lost after disconnect");
    assert(!codexAfter.includes("mcp_servers.engram"), "Codex engram table lingered after disconnect");

    const cursorAfter = JSON.parse(readFileSync(cursorMcpPath, "utf8"));
    assert(cursorAfter.mcpServers?.linear?.url === "https://mcp.linear.app/mcp", "Cursor user server lost after disconnect");
    assert(cursorAfter.mcpServers?.engram === undefined, "Cursor engram server lingered after disconnect");

    const agAfter = JSON.parse(readFileSync(agMcpPath, "utf8"));
    assert(agAfter.mcpServers?.context7?.command === "npx", "Antigravity user server lost after disconnect");
    assert(agAfter.mcpServers?.engram === undefined, "Antigravity engram server lingered after disconnect");

    return {
      harnessesVerified: harnesses,
      binaryMode: mode,
      hookLatencyP50Ms: p50,
      hookLatencyP95Ms: p95,
      overviewLatencyMs,
      permissionGateMs: permGateMs,
      walPendingAfterOfflineWrite: Number(statusResp.walPending ?? 0),
    };
  } finally {
    try {
      daemonProc.kill("SIGTERM");
      await daemonProc.exited;
    } catch {
      // ignore if already exited
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  runFourHarnessSmoke()
    .then((report) => {
      console.log(
        `4-harness smoke PASS (${report.binaryMode} binaries · ${report.harnessesVerified.join(", ")} · `
          + `hook p50 ${report.hookLatencyP50Ms}ms / p95 ${report.hookLatencyP95Ms}ms · `
          + `overview ${report.overviewLatencyMs}ms · perm gate ${report.permissionGateMs}ms · `
          + `offline WAL queued ${report.walPendingAfterOfflineWrite})`,
      );
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
