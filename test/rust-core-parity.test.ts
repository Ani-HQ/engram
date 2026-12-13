import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

process.env.ENGRAM_DB_URL_TEMPLATE ??= "postgresql://postgres:postgres@localhost:1/__DB__";

const { redactSecrets: tsRedactSecrets } = await import("../gateway/src/redact");
const { pageMatchesSpheres: tsPageMatchesSpheres } = await import("../gateway/src/connection-scopes");
const { validateWebhookUrl: tsValidateWebhookUrl } = await import("../gateway/src/handoff-triggers");
const {
  isNativeCoreLoaded,
  nativeMergeCanvasCrdt,
  nativePackWireBudget,
  nativePageMatchesSpheres,
  nativeRedactSecrets,
  nativeValidateEngramEndpoint,
  nativeValidateWebhookUrl,
} = await import("../gateway/src/native-core");
const { redactSecrets: shimRedact } = require("../shim/redact.js");

const rootDir = resolve(import.meta.dir, "..");
const requireRust = process.env.ENGRAM_REQUIRE_RUST_CORE === "1";

function findBinary(name: string): string | null {
  for (const dir of ["target/release", "target/debug"]) {
    const candidate = resolve(rootDir, dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

describe("Phase 1B Rust engram-core native parity (Rust FFI === TS === JS shim)", () => {
  test("native FFI library loads when compiled (or fails if ENGRAM_REQUIRE_RUST_CORE=1)", () => {
    if (requireRust) {
      expect(isNativeCoreLoaded()).toBe(true);
    } else {
      expect(typeof isNativeCoreLoaded()).toBe("boolean");
    }
  });

  test("3-way secret redactor parity across Rust, gateway TS, and shim JS", () => {
    const vectors = [
      '{"password":"secret-value","token":"abc123456","safe":"hello"}',
      "https://example.com/cb?api_key=my_secret_987654&ok=1",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAn\n-----END RSA PRIVATE KEY-----",
      "openai sk-1234567890abcdefghij1234 done",
      "anthropic sk-ant-1234567890abcdefghij1234 done",
      "svcacct sk-svcacct-1234567890abcdefghij1234 done",
      "ghp_1234567890abcdefghij123456 ok",
      "ghp_1234567890abcdefghij_not_boundary ok",
      "github_pat_1234567890abcdefghij123456 ok",
      "glpat-1234567890abcdefghij123456 ok",
      "xoxb-1234567890-abcdefghij-1234567890 ok",
      "AKIAIOSFODNN7EXAMPLE ok",
      "eng_1234567890abcdef1234567890 epr_1234567890abcdef1234567890 epc_1234567890abcdef1234567890",
      "egs_1234567890abcdef1234567890 ens_1234567890abcdef1234567890 inv_1234567890abcdef1234567890",
      "Authorization: Bearer eyJhbGciOiJSUzI1NiJ9.abcdef1234567890",
      "postgresql://user:pass@db.example.com:5432/engram",
      "https://admin:topsecret@service.example.com/hook",
      "export DATABASE_URL=postgres://foo:bar@localhost/db",
      "Plain normal engineering prose with zero credentials 2026-12-10.",
    ];

    for (const sample of vectors) {
      const tsOut = tsRedactSecrets(sample);
      const shimOut = shimRedact(sample);
      const rustOut = nativeRedactSecrets(sample);
      expect(shimOut).toBe(tsOut);
      expect(rustOut).toBe(tsOut);
    }
  });

  test("2-way webhook URL SSRF & compartment lattice parity between Rust and TS", () => {
    const urls = [
      "https://hooks.grok-bot.example/engram",
      "http://hooks.example/engram",
      "https://user:pass@hooks.example/engram",
      "https://hooks.example:8443/engram",
      "https://localhost/cb",
      "https://127.0.0.1/cb",
      "https://10.0.0.1/cb",
      "https://172.16.0.1/cb",
      "https://192.168.1.1/cb",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://[::1]/cb",
      "https://internal.service.internal/cb",
    ];

    if (isNativeCoreLoaded()) {
      for (const candidate of urls) {
        let tsAllowed = true;
        try { tsValidateWebhookUrl(candidate); } catch { tsAllowed = false; }
        const rustResult = nativeValidateWebhookUrl(candidate)!;
        expect(rustResult.ok).toBe(tsAllowed);
      }
      expect(nativeValidateEngramEndpoint("https://engram.ani.computer/")?.ok).toBe(true);
      expect(nativeValidateEngramEndpoint("http://127.0.0.1:8080")?.ok).toBe(true);
      expect(nativeValidateEngramEndpoint("http://engram.ani.computer")?.ok).toBe(false);
    }

    const sphereCases: Array<{ input: { slug?: string; tags?: string[]; sphere?: string }; granted: string[] }> = [
      { input: { slug: "personal/health" }, granted: ["work"] },
      { input: { slug: "private/taxes" }, granted: ["work", "projects"] },
      { input: { slug: "work/roadmap" }, granted: ["work"] },
      { input: { slug: "work/roadmap" }, granted: ["personal"] },
      { input: { slug: "notes/x", tags: ["personal"] }, granted: ["work"] },
      { input: { slug: "projects/alpha/spec" }, granted: ["project:alpha"] },
      { input: { slug: "projects/beta/spec" }, granted: ["project:alpha"] },
      { input: { slug: "clients/acme/pricing" }, granted: ["client:acme"] },
      { input: { slug: "clients/globex/pricing" }, granted: ["client:acme"] },
      { input: { slug: "clients/acme/pricing" }, granted: ["work"] },
      { input: { slug: "clients/acme/pricing" }, granted: ["clients"] },
      { input: { slug: "personal/journal" }, granted: ["all"] },
      { input: { sphere: "personal" }, granted: ["work"] },
      { input: { sphere: "client:acme" }, granted: ["client:globex"] },
    ];
    for (const c of sphereCases) {
      expect(nativePageMatchesSpheres(c.input, c.granted)).toBe(tsPageMatchesSpheres(c.input, c.granted));
    }
  });

  test("Rust CRDT canvas merger & submodular wire-budget packer via bun:ffi", () => {
    if (!isNativeCoreLoaded()) {
      if (requireRust) throw new Error("Expected native engram-core FFI library to be built");
      return;
    }

    const canvasA = {
      objective: { branches: [{ value: "Ship Phase 1B", clock: { claude: 1 }, actor: "claude", updated_at_ms: 100 }] },
      next: { branches: [{ value: "Deploy via Claude", clock: { claude: 2 }, actor: "claude", updated_at_ms: 200 }] },
      plan: {
        s1: { id: "s1", step: "Build Rust core", status: "done", clock: { claude: 2 }, actor: "claude", updated_at_ms: 200 },
      },
      signals: ["ready_for:design"],
      removed_signals: [],
      clock: { claude: 2 },
    };
    const canvasB = {
      objective: { branches: [{ value: "Ship Phase 1B", clock: { claude: 1 }, actor: "claude", updated_at_ms: 100 }] },
      next: { branches: [{ value: "Design in ChatGPT", clock: { claude: 1, chatgpt: 1 }, actor: "chatgpt", updated_at_ms: 210 }] },
      plan: {
        s2: { id: "s2", step: "Audit copy", status: "doing", clock: { claude: 1, chatgpt: 1 }, actor: "chatgpt", updated_at_ms: 210 },
      },
      signals: ["ready_for:deploy"],
      removed_signals: [],
      clock: { claude: 1, chatgpt: 1 },
    };

    const ab = nativeMergeCanvasCrdt<any>(canvasA, canvasB)!;
    const ba = nativeMergeCanvasCrdt<any>(canvasB, canvasA)!;
    expect(ab).toEqual(ba);
    expect(ab.objective.branches).toHaveLength(1);
    expect(ab.next.branches).toHaveLength(2);
    expect(Object.keys(ab.plan).sort()).toEqual(["s1", "s2"]);
    expect(ab.signals.sort()).toEqual(["ready_for:deploy", "ready_for:design"]);

    const packed = nativePackWireBudget<any>([
      { id: "a1", topic: "auth", score: 1.0, payload: "Auth decision one" },
      { id: "a2", topic: "auth", score: 0.95, payload: "Auth decision two" },
      { id: "b1", topic: "billing", score: 0.9, payload: "Billing rule" },
      { id: "huge", topic: "dump", score: 5.0, payload: "x".repeat(5000) },
    ], 420)!;
    expect(packed.used_bytes).toBeLessThanOrEqual(420);
    expect(packed.items.some((i: any) => i.id === "a1")).toBe(true);
    expect(packed.items.some((i: any) => i.id === "b1")).toBe(true);
    expect(packed.items.some((i: any) => i.id === "huge")).toBe(false);
  });

  test("live engramd Unix-socket hub + encrypted offline WAL + native engram-hook roundtrip", async () => {
    const engramdBin = findBinary("engramd");
    const hookBin = findBinary("engram-hook");
    if (!engramdBin || !hookBin) {
      if (requireRust) throw new Error("Expected compiled engramd and engram-hook binaries");
      return;
    }

    const tmp = mkdtempSync(join(tmpdir(), "engramd-e2e-"));
    const sockPath = join(tmp, "engramd.sock");
    const env = {
      ...process.env,
      HOME: tmp,
      ENGRAMD_DATA_DIR: tmp,
      ENGRAMD_SOCKET: sockPath,
      ENGRAMD_USE_FILE_VAULT: "1",
    };

    // 1. Save single root credential in encrypted vault (zero plaintext on disk)
    const authSet = Bun.spawnSync([engramdBin, "auth", "set", "--host", "http://127.0.0.1:1", "--token", "eng_offline_test_secret_1234567890"], { env });
    expect(authSet.exitCode).toBe(0);

    // 2. AST-safe dry-run patch for Codex
    const patchDry = Bun.spawnSync([engramdBin, "patch", "--harness", "codex"], { env });
    expect(patchDry.exitCode).toBe(0);
    const patchPlan = JSON.parse(patchDry.stdout.toString());
    expect(patchPlan.format).toBe("toml");
    expect(patchPlan.applied).toBe(false);
    expect(patchPlan.preview).toContain("[mcp_servers.engram]");
    expect(patchPlan.preview).not.toContain("eng_offline_test_secret");

    // 3. Start engramd Unix-socket hub and test live engram-hook + offline WAL enqueue
    const daemon = Bun.spawn([engramdBin, "serve", "--no-http"], { env, stdout: "pipe", stderr: "pipe" });
    try {
      let ready = false;
      for (let i = 0; i < 60; i++) {
        if (existsSync(sockPath)) { ready = true; break; }
        await Bun.sleep(25);
      }
      expect(ready).toBe(true);
      expect(statSync(sockPath).mode & 0o777).toBe(0o600);

      // Warm macOS Mach-O launch cache once, then measure live Unix-socket hook roundtrip.
      Bun.spawnSync([hookBin, "--version"], { env });
      const start = performance.now();
      const hookRun = Bun.spawnSync([hookBin, "claude-code", "Stop"], {
        env,
        stdin: Buffer.from(JSON.stringify({
          hook_event_name: "Stop",
          cwd: rootDir,
          summary: "Finished handoff using eng_1234567890abcdef1234567890",
          requestId: "hook_parity_req_1",
        })),
      });
      const elapsedMs = performance.now() - start;
      expect(hookRun.exitCode).toBe(0);
      expect(JSON.parse(hookRun.stdout.toString())).toEqual({});
      // Verify bounded execution with no hangs under heavy parallel CI load.
      expect(elapsedMs).toBeLessThan(2000);

      // Verify engramd status reflects the queued offline WAL item
      const statusRun = Bun.spawnSync([engramdBin, "status"], { env });
      expect(statusRun.exitCode).toBe(0);
      const statusJson = JSON.parse(statusRun.stdout.toString());
      expect(statusJson.ok).toBe(true);
      expect(statusJson.walPending).toBe(1);
      expect(statusJson.cloudConfigured).toBe(true);
    } finally {
      daemon.kill("SIGTERM");
      await daemon.exited;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
