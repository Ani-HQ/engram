import { describe, expect, test } from "bun:test";
import { AuthError, workspaceApi } from "./api.js";
import { runtimePairCommand, runtimePairPayload } from "./execution-runtime-view.js";

describe("private work console API", () => {
  test("requests and mutations stay pinned to the originating workspace", async () => {
    const original = globalThis.fetch, calls: { path: string; options: RequestInit }[] = [];
    globalThis.fetch = (async (path: string, options: RequestInit) => { calls.push({ path, options }); return Response.json({ ok: true }); }) as typeof fetch;
    try {
      const api = workspaceApi(17);
      await api.attention({ status: "all" });
      await api.attentionRequest("reported:task/one");
      await api.decideAttention("ear_one", { choice: "approve", operationDigest: "a".repeat(64) });
      await api.jobs({ status: "open", limit: 100 });
      await api.job("task_one");
      await api.pairExecutionRuntime(runtimePairPayload("claude-code", "Lenovo", "Default"));
      await api.executionRuntimes();
      await api.revokeExecutionRuntime("ert_one");
      await api.steerExecutionRuntime("ert_one", { note: "Run bun test first", rememberRule: true });
      await api.attentionPush();
      await api.subscribeAttentionPush({ endpoint: "https://web.push.apple.com/one", keys: { p256dh: "k", auth: "a" } });
      await api.testAttentionPush();
      await api.unsubscribeAttentionPush({ id: "eps_one" });
      expect(calls.map(call => call.path)).toEqual(["/api/attention?status=all", "/api/attention/reported%3Atask%2Fone", "/api/attention/ear_one/decision", "/api/jobs?status=open&limit=100", "/api/jobs/task_one", "/api/attention/runtimes", "/api/attention/runtimes", "/api/attention/runtimes/ert_one/revoke", "/api/attention/runtimes/ert_one/steer", "/api/attention/push", "/api/attention/push", "/api/attention/push/test", "/api/attention/push/unsubscribe"]);
      for (const { options } of calls) {
        const headers = new Headers(options.headers);
        expect(headers.get("X-Engram-Workspace")).toBe("17");
        expect(headers.get("X-Engram-Console")).toBe("1");
        expect(options.credentials).toBe("same-origin");
      }
      expect(JSON.parse(calls[2].options.body as string)).toEqual({ choice: "approve", operationDigest: "a".repeat(64) });
      expect(calls[2].options.method).toBe("POST");
    } finally { globalThis.fetch = original; }
  });
  test("expired sessions cannot be mistaken for a saved decision", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ error: "unauthorized" }, { status: 401 })) as typeof fetch;
    try { await expect(workspaceApi(17).decideAttention("ear_one", { choice: "deny", operationDigest: "a".repeat(64) })).rejects.toBeInstanceOf(AuthError); }
    finally { globalThis.fetch = original; }
  });
});
describe("runtime pairing form", () => {
  test("only supported explicit product and mode combinations are emitted", () => {
    expect(runtimePairPayload("claude-code", " Lenovo ", " Default ")).toEqual({ product: "claude-code", host: "Lenovo", profile: "Default", mode: "permission-hook" });
    expect(runtimePairPayload("openclaw", "Fleet", "Main").mode).toBe("gateway-approval");
    expect(runtimePairPayload("codex", "Mac", "Local").mode).toBe("codex-permission-hook");
    expect(runtimePairPayload("cursor", "Mac", "Local").mode).toBe("cursor-before-shell");
    expect(runtimePairPayload("gemini-cli", "Mac", "Local").mode).toBe("gemini-before-tool");
    expect(runtimePairPayload("devin", "Mac", "Local").mode).toBe("devin-pre-tool");
    expect(runtimePairPayload("antigravity", "Mac", "Local").mode).toBe("antigravity-hook");
    for (const product of ["windsurf", "grokbot", "hermes", "__proto__"]) expect(() => runtimePairPayload(product, "Mac", "Main")).toThrow("supported agent");
    expect(() => runtimePairPayload("codex", " ", "Main")).toThrow("machine");
  });
  test("the copyable command contains the host but no pairing credential or URL credentials", () => {
    expect(runtimePairCommand("https://engram.example/app#inbox")).toBe("npx -y @ani-hq/engram-mcp@latest approvals pair --host https://engram.example");
    expect(() => runtimePairCommand("https://user:password@engram.example")).toThrow("Invalid Edith address");
    expect(() => runtimePairCommand("javascript:alert(1)")).toThrow("Invalid Edith address");
  });
});
