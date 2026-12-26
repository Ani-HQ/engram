import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  BridgeAuthError,
  BridgeHttpError,
  BridgeValidationError,
  EdithIdeBridgeClient,
  LOCAL_TOKEN_HEADER,
  readTokenFromFile,
  type BridgeCommand,
  type SurfaceDoc,
  type TranscriptEntry,
} from "../packages/edith-ide-bridge/src/index.ts";
import {
  activate,
  deactivate,
  detectIdeKind,
  type ExtensionContextLike,
  type ExtensionHostApi,
} from "../packages/edith-ide-bridge/extension/src/extension.ts";

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

type MockHandler = (
  req: RecordedRequest,
  res: http.ServerResponse,
) => void | Promise<void>;

interface MockServer {
  server: http.Server;
  requests: RecordedRequest[];
  setHandler(fn: MockHandler): void;
  close(): Promise<void>;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  return JSON.parse(text);
}

function createMockServer(initialHandler: MockHandler): MockServer {
  let handler = initialHandler;
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    };
    requests.push(recorded);
    await handler(recorded, res);
  });

  return {
    server,
    requests,
    setHandler(fn: MockHandler) {
      handler = fn;
    },
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

function defaultBridgeHandler(expectedToken: string): MockHandler {
  return (req, res) => {
    if (req.headers["x-engram-local-token"] !== expectedToken) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    if (req.method === "POST" && req.url === "/ide/sessions/register") {
      const body = req.body as { sessionId: string };
      sendJson(res, 200, { ok: true, sessionId: body.sessionId, ttlMs: 30_000 });
      return;
    }

    if (req.method === "POST" && req.url.endsWith("/heartbeat")) {
      sendJson(res, 200, { ok: true, lastHeartbeatMs: 1_735_000_000_000 });
      return;
    }

    if (req.method === "POST" && req.url.endsWith("/events")) {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && req.url.endsWith("/commands")) {
      sendJson(res, 200, {
        ok: true,
        commands: [
          {
            commandId: "cmd-1",
            kind: "Steer",
            payload: { note: "run targeted tests" },
          },
          {
            commandId: "cmd-2",
            kind: "SurfaceInteraction",
            payload: { surface_id: "diff-1", action_id: "approve" },
          },
        ] satisfies BridgeCommand[],
      });
      return;
    }

    if (req.method === "POST" && req.url.endsWith("/unregister")) {
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  };
}

const SAMPLE_TRANSCRIPT: TranscriptEntry[] = [
  {
    id: "t-1",
    role: "ToolUse",
    title: "bun test",
    body: "bun test test/ide-bridge.test.ts",
    is_error: false,
    timestamp_ms: 1_735_000_000_123,
  },
  {
    id: "t-2",
    role: "Diff",
    title: "src/client.ts",
    body: "@@ -1,2 +1,3 @@",
    is_error: false,
    timestamp_ms: "1735000000456",
  },
];

const SAMPLE_SURFACE: SurfaceDoc = {
  surface_id: "diff-1",
  rev: 2,
  title: "Review IDE Bridge",
  subtitle: "2 files changed",
  kind: "DiffReview",
  blocks: [
    { Metrics: { items: [{ label: "Files", value: "2", tone: "Accent" }] } },
    { Progress: { label: "Checks", current: 1, total: 2 } },
  ],
  actions: [{ id: "approve", label: "Approve", style: "Primary", requires_confirm: true }],
  timestamp_ms: 1_735_000_000_500,
};

let tmpDir: string;
let tokenFile: string;
let activeServers: MockServer[];
const TEST_TOKEN = "test-local-token-abc123";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edith-ide-bridge-"));
  tokenFile = path.join(tmpDir, "hub.token");
  fs.writeFileSync(tokenFile, `${TEST_TOKEN}\n`, { mode: 0o600 });
  activeServers = [];
});

afterEach(async () => {
  await deactivate();
  for (const s of activeServers) {
    await s.close();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function startUnixMock(handler: MockHandler): Promise<{ mock: MockServer; socketPath: string }> {
  const socketPath = path.join(tmpDir, "engramd.sock");
  const mock = createMockServer(handler);
  await new Promise<void>((resolve, reject) => {
    mock.server.once("error", reject);
    mock.server.listen(socketPath, () => resolve());
  });
  activeServers.push(mock);
  return { mock, socketPath };
}

async function startHttpMock(handler: MockHandler): Promise<{ mock: MockServer; baseUrl: string }> {
  const mock = createMockServer(handler);
  await new Promise<void>((resolve, reject) => {
    mock.server.once("error", reject);
    mock.server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = mock.server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP address");
  }
  activeServers.push(mock);
  return { mock, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("EdithIdeBridgeClient lifecycle", () => {
  test("full lifecycle over Unix socket with token loaded from file", async () => {
    const { mock, socketPath } = await startUnixMock(defaultBridgeHandler(TEST_TOKEN));
    const client = new EdithIdeBridgeClient({
      socketPath,
      tokenPath: tokenFile,
    });

    const reg = await client.registerSession({
      ide: "antigravity",
      sessionId: "sess-1",
      repo: "engram",
      cwd: "/workspace/engram",
      title: "Build IDE Bridge SDK",
      capabilities: ["transcript", "surface", "steer"],
    });
    expect(reg).toEqual({ ok: true, sessionId: "sess-1", ttlMs: 30_000, heartbeatTtlMs: 30_000 });

    const hb = await client.heartbeat("sess-1");
    expect(hb).toEqual({ ok: true, lastHeartbeatMs: 1_735_000_000_000 });

    const ev = await client.pushEvents("sess-1", {
      status: "running",
      transcript: SAMPLE_TRANSCRIPT,
      surface: SAMPLE_SURFACE,
    });
    expect(ev).toEqual({ ok: true });

    const polled = await client.pollCommands("sess-1");
    expect(polled.ok).toBe(true);
    expect(polled.commands).toHaveLength(2);
    expect(polled.commands[0]?.kind).toBe("Steer");
    expect(polled.commands[1]?.kind).toBe("SurfaceInteraction");

    const unreg = await client.unregister("sess-1");
    expect(unreg).toEqual({ ok: true });

    expect(mock.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /ide/sessions/register",
      "POST /ide/sessions/sess-1/heartbeat",
      "POST /ide/sessions/sess-1/events",
      "GET /ide/sessions/sess-1/commands",
      "POST /ide/sessions/sess-1/unregister",
    ]);

    for (const r of mock.requests) {
      expect(r.headers[LOCAL_TOKEN_HEADER.toLowerCase()]).toBe(TEST_TOKEN);
    }

    expect(mock.requests[0]?.body).toEqual({
      ide: "antigravity",
      sessionId: "sess-1",
      repo: "engram",
      cwd: "/workspace/engram",
      title: "Build IDE Bridge SDK",
      capabilities: ["transcript", "surface", "steer"],
    });
    expect(mock.requests[1]?.body).toEqual({});
    expect(mock.requests[2]?.body).toEqual({
      status: "running",
      transcript: SAMPLE_TRANSCRIPT,
      surface: SAMPLE_SURFACE,
    });
    expect(mock.requests[4]?.body).toEqual({});
  });

  test("full lifecycle over loopback HTTP with explicit token and encoded sessionId", async () => {
    const { mock, baseUrl } = await startHttpMock(defaultBridgeHandler(TEST_TOKEN));
    const client = new EdithIdeBridgeClient({
      baseUrl,
      token: TEST_TOKEN,
    });

    const specialId = "team/repo session?a=1#frag";
    const encoded = encodeURIComponent(specialId);

    expect(
      await client.registerSession({
        ide: "cursor",
        sessionId: specialId,
        repo: "repo",
        cwd: "/tmp/repo",
        title: "Encoded ID test",
      }),
    ).toEqual({ ok: true, sessionId: specialId, ttlMs: 30_000, heartbeatTtlMs: 30_000 });

    await client.heartbeat(specialId);
    await client.pushEvents(specialId, { status: "idle" });
    await client.pollCommands(specialId);
    await client.unregister(specialId);

    expect(mock.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /ide/sessions/register",
      `POST /ide/sessions/${encoded}/heartbeat`,
      `POST /ide/sessions/${encoded}/events`,
      `GET /ide/sessions/${encoded}/commands`,
      `POST /ide/sessions/${encoded}/unregister`,
    ]);
    for (const r of mock.requests) {
      expect(r.headers["x-engram-local-token"]).toBe(TEST_TOKEN);
    }
  });
});

describe("EdithIdeBridgeClient validation and loopback enforcement", () => {
  test("rejects non-loopback HTTP URLs unless allowNonLoopback is true", () => {
    for (const bad of [
      "http://example.com:8787",
      "http://10.0.0.1:8787",
      "http://192.168.1.50:8787",
      "http://127.0.0.1.evil.com:8787",
      "http://evil-localhost:8787",
      "https://api.example.com",
    ]) {
      expect(() => new EdithIdeBridgeClient({ baseUrl: bad })).toThrow(BridgeValidationError);
    }

    for (const ok of [
      "http://127.0.0.1:8787",
      "http://127.0.0.2:8787",
      "http://localhost:8787",
      "http://[::1]:8787",
    ]) {
      expect(() => new EdithIdeBridgeClient({ baseUrl: ok })).not.toThrow();
    }

    expect(
      () => new EdithIdeBridgeClient({ baseUrl: "http://example.com:8787", allowNonLoopback: true }),
    ).not.toThrow();
  });

  test("rejects ambiguous transport, embedded credentials, query strings, invalid ide, and empty token", async () => {
    expect(
      () =>
        new EdithIdeBridgeClient({
          socketPath: "/tmp/a.sock",
          baseUrl: "http://127.0.0.1:8787",
        }),
    ).toThrow(BridgeValidationError);

    expect(
      () => new EdithIdeBridgeClient({ baseUrl: "http://user:pass@127.0.0.1:8787" }),
    ).toThrow(BridgeValidationError);

    expect(
      () => new EdithIdeBridgeClient({ baseUrl: "http://127.0.0.1:8787/?foo=bar" }),
    ).toThrow(BridgeValidationError);

    expect(
      () => new EdithIdeBridgeClient({ baseUrl: "ftp://127.0.0.1:8787" }),
    ).toThrow(BridgeValidationError);

    expect(
      () => new EdithIdeBridgeClient({ baseUrl: "http://127.0.0.1:8787", token: "   " }),
    ).toThrow(BridgeValidationError);

    const missingPath = path.join(tmpDir, "missing-token");
    expect(readTokenFromFile(missingPath, false)).toBeUndefined();
    expect(() => readTokenFromFile(missingPath, true)).toThrow(BridgeValidationError);

    const client = new EdithIdeBridgeClient({
      baseUrl: "http://127.0.0.1:9999",
      tokenPath: missingPath,
    });
    await expect(client.heartbeat("sess-1")).rejects.toThrow(BridgeValidationError);

    const validClient = new EdithIdeBridgeClient({
      baseUrl: "http://127.0.0.1:9999",
      token: TEST_TOKEN,
    });
    await expect(
      validClient.registerSession({
        ide: "emacs" as unknown as "vscode",
        sessionId: "sess-1",
        repo: "repo",
        cwd: "/tmp",
        title: "bad",
      }),
    ).rejects.toThrow(BridgeValidationError);
    await expect(validClient.heartbeat("   ")).rejects.toThrow(BridgeValidationError);
  });
});

describe("EdithIdeBridgeClient auth errors and startCommandLoop", () => {
  test("401 throws BridgeAuthError and halts startCommandLoop immediately", async () => {
    const { mock, socketPath } = await startUnixMock((_req, res) => {
      sendJson(res, 401, { error: "unauthorized" });
    });
    const client = new EdithIdeBridgeClient({
      socketPath,
      token: "wrong-token",
      baseBackoffMs: 10,
      maxBackoffMs: 50,
    });

    await expect(client.pollCommands("sess-auth")).rejects.toBeInstanceOf(BridgeAuthError);
    try {
      await client.pollCommands("sess-auth");
    } catch (err) {
      expect(err).toBeInstanceOf(BridgeAuthError);
      expect((err as BridgeAuthError).status).toBe(401);
      expect((err as BridgeAuthError).retryable).toBe(false);
      expect((err as BridgeAuthError).code).toBe("unauthorized");
    }

    const beforeLoop = mock.requests.length;
    const errors: unknown[] = [];
    const commands: BridgeCommand[] = [];

    await client.startCommandLoop({
      sessionId: "sess-auth",
      intervalMs: 10,
      onCommand: (cmd) => {
        commands.push(cmd);
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    expect(mock.requests.length - beforeLoop).toBe(1);
    expect(commands).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(BridgeAuthError);
  });

  test("403 also throws BridgeAuthError and halts startCommandLoop", async () => {
    const { mock, baseUrl } = await startHttpMock((_req, res) => {
      sendJson(res, 403, { error: "forbidden_origin" });
    });
    const client = new EdithIdeBridgeClient({ baseUrl, token: TEST_TOKEN });
    const errors: unknown[] = [];

    await client.startCommandLoop({
      sessionId: "sess-403",
      intervalMs: 10,
      onCommand: () => {},
      onError: (err) => errors.push(err),
    });

    expect(mock.requests).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(BridgeAuthError);
    expect((errors[0] as BridgeAuthError).status).toBe(403);
  });

  test("AbortSignal stops startCommandLoop cleanly (pre-aborted and during backoff)", async () => {
    const { mock, baseUrl } = await startHttpMock((_req, res) => {
      sendJson(res, 503, { error: "unavailable" });
    });
    const client = new EdithIdeBridgeClient({
      baseUrl,
      token: TEST_TOKEN,
      baseBackoffMs: 5_000,
      maxBackoffMs: 5_000,
    });

    const preAborted = new AbortController();
    preAborted.abort();
    await client.startCommandLoop({
      sessionId: "sess-pre",
      intervalMs: 10,
      signal: preAborted.signal,
      onCommand: () => {},
    });
    expect(mock.requests).toHaveLength(0);

    const controller = new AbortController();
    const start = Date.now();
    await client.startCommandLoop({
      sessionId: "sess-mid",
      intervalMs: 10,
      signal: controller.signal,
      onCommand: () => {},
      onError: () => {
        // Abort immediately when entering the 5s backoff window.
        controller.abort();
      },
    });
    const elapsedMs = Date.now() - start;

    expect(mock.requests).toHaveLength(1);
    expect(elapsedMs).toBeLessThan(1_000);
  });

  test("exponential backoff retries on 503 and recovers cleanly on 200", async () => {
    let pollCount = 0;
    const { mock, socketPath } = await startUnixMock((_req, res) => {
      pollCount += 1;
      if (pollCount <= 3) {
        sendJson(res, 503, { error: "starting_up" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        commands: [
          {
            commandId: "cmd-recovered",
            kind: "Interrupt",
            payload: { reason: "user_stop" },
          },
        ],
      });
    });

    const client = new EdithIdeBridgeClient({
      socketPath,
      token: TEST_TOKEN,
      baseBackoffMs: 20,
      maxBackoffMs: 200,
      random: () => 1,
    });

    const controller = new AbortController();
    const seenErrors: Array<{ status: number; attempt: number; backoffMs?: number }> = [];
    const seenCommands: BridgeCommand[] = [];

    await client.startCommandLoop({
      sessionId: "sess-retry",
      intervalMs: 10,
      signal: controller.signal,
      onError: (err, ctx) => {
        if (err instanceof BridgeHttpError) {
          seenErrors.push({
            status: err.status,
            attempt: ctx.attempt,
            backoffMs: ctx.backoffMs,
          });
        }
      },
      onCommand: (cmd) => {
        seenCommands.push(cmd);
        controller.abort();
      },
    });

    expect(mock.requests).toHaveLength(4);
    expect(seenErrors).toEqual([
      { status: 503, attempt: 1, backoffMs: 20 },
      { status: 503, attempt: 2, backoffMs: 40 },
      { status: 503, attempt: 3, backoffMs: 80 },
    ]);
    expect(seenCommands).toEqual([
      {
        commandId: "cmd-recovered",
        kind: "Interrupt",
        payload: { reason: "user_stop" },
      },
    ]);
  });
});

describe("extension scaffold", () => {
  test("detectIdeKind maps host app names accurately", () => {
    expect(detectIdeKind("Antigravity IDE")).toBe("antigravity");
    expect(detectIdeKind("Cursor")).toBe("cursor");
    expect(detectIdeKind("Windsurf Editor")).toBe("windsurf");
    expect(detectIdeKind("Visual Studio Code")).toBe("vscode");
  });

  test("activate registers session, receives command via callback, pushStatus works, deactivate unregisters", async () => {
    let delivered = false;
    const { mock, socketPath } = await startUnixMock((req, res) => {
      if (req.method === "GET" && req.url.endsWith("/commands")) {
        if (!delivered) {
          delivered = true;
          sendJson(res, 200, {
            ok: true,
            commands: [{ commandId: "ext-1", kind: "Steer", payload: { note: "ping" } }],
          });
        } else {
          sendJson(res, 200, { ok: true, commands: [] });
        }
        return;
      }
      defaultBridgeHandler(TEST_TOKEN)(req, res);
    });

    const received: BridgeCommand[] = [];
    const messages: string[] = [];
    const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
    const context: ExtensionContextLike = { subscriptions: [] };

    const hostApi: ExtensionHostApi = {
      env: { appName: "Cursor" },
      workspace: {
        workspaceFolders: [{ name: "engram", uri: { fsPath: "/workspace/engram" } }],
        getConfiguration: () => ({
          get: <T,>(key: string, defaultValue?: T): T | undefined => {
            const values: Record<string, unknown> = {
              socketPath,
              tokenPath: tokenFile,
              autoConnect: true,
              heartbeatIntervalMs: 10_000,
              pollIntervalMs: 25,
            };
            return (key in values ? values[key] : defaultValue) as T | undefined;
          },
        }),
      },
      commands: {
        registerCommand: (name, cb) => {
          registeredCommands.set(name, cb);
          return { dispose: () => registeredCommands.delete(name) };
        },
      },
      window: {
        showInformationMessage: (msg) => messages.push(msg),
        showWarningMessage: (msg) => messages.push(msg),
      },
    };

    const adapter = await activate(context, hostApi, {
      sessionId: "ext-session-1",
      onCommand: (cmd) => {
        received.push(cmd);
      },
    });

    expect(adapter.isConnected).toBe(true);
    expect(adapter.activeSessionId).toBe("ext-session-1");
    expect(registeredCommands.has("edithBridge.connect")).toBe(true);
    expect(registeredCommands.has("edithBridge.disconnect")).toBe(true);
    expect(registeredCommands.has("edithBridge.pushStatus")).toBe(true);

    // Wait briefly for the first command poll to deliver ext-1.
    for (let i = 0; i < 40 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(received).toEqual([
      { commandId: "ext-1", kind: "Steer", payload: { note: "ping" } },
    ]);

    await adapter.pushStatus("running");
    await deactivate();

    expect(adapter.isConnected).toBe(false);
    expect(mock.requests.some((r) => r.method === "POST" && r.url === "/ide/sessions/register")).toBe(true);
    expect(
      mock.requests.some(
        (r) =>
          r.method === "POST" &&
          r.url === "/ide/sessions/ext-session-1/events" &&
          (r.body as { status?: string })?.status === "running",
      ),
    ).toBe(true);
    expect(
      mock.requests.some(
        (r) => r.method === "POST" && r.url === "/ide/sessions/ext-session-1/unregister",
      ),
    ).toBe(true);
    expect(messages.some((m) => m.includes("connected"))).toBe(true);
  });

  test("preserves colons in sessionId without percent-encoding", async () => {
    const { mock, baseUrl } = await startHttpMock(defaultBridgeHandler(TEST_TOKEN));
    const client = new EdithIdeBridgeClient({ baseUrl, token: TEST_TOKEN });
    await client.heartbeat("antigravity:sess:1");
    await client.pollCommands("antigravity:sess:1");
    expect(mock.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /ide/sessions/antigravity:sess:1/heartbeat",
      "GET /ide/sessions/antigravity:sess:1/commands",
    ]);
  });

  test("omitting onCommand registers read-only capabilities and skips polling", async () => {
    let registeredCaps: string[] | undefined;
    let polledCommands = false;
    const { baseUrl } = await startHttpMock((req, res) => {
      if (req.url === "/ide/sessions/register") {
        registeredCaps = (req.body as { capabilities?: string[] })?.capabilities;
        sendJson(res, 200, { ok: true, sessionId: "ro-1", heartbeatTtlMs: 30_000 });
        return;
      }
      if (req.url?.endsWith("/commands")) {
        polledCommands = true;
        sendJson(res, 200, { ok: true, commands: [] });
        return;
      }
      sendJson(res, 200, { ok: true });
    });
    const hostApi: ExtensionHostApi = {
      env: { appName: "Cursor" },
      workspace: {
        workspaceFolders: [{ name: "engram", uri: { fsPath: "/tmp/engram" } }],
        getConfiguration: () => ({
          get<T>(key: string, def?: T): T | undefined {
            if (key === "baseUrl") return baseUrl as T;
            if (key === "tokenPath") return tokenFile as T;
            if (key === "autoConnect") return true as T;
            if (key === "pollIntervalMs") return 20 as T;
            return def;
          },
        }),
      },
      commands: { registerCommand: () => ({ dispose() {} }) },
      window: { showInformationMessage: () => {}, showWarningMessage: () => {} },
    };
    const context: ExtensionContextLike = { subscriptions: [] };
    const adapter = await activate(context, hostApi, { sessionId: "ro-1" });
    await new Promise((r) => setTimeout(r, 80));
    await adapter.disconnect();
    expect(registeredCaps).toEqual(["transcript", "surface"]);
    expect(polledCommands).toBe(false);
  });

  test("404 on heartbeat triggers clean re-registration", async () => {
    let registers = 0;
    let heartbeats = 0;
    const { baseUrl } = await startHttpMock((req, res) => {
      if (req.url === "/ide/sessions/register") {
        registers += 1;
        sendJson(res, 200, { ok: true, sessionId: "rec-1", heartbeatTtlMs: 30_000 });
        return;
      }
      if (req.url === "/ide/sessions/rec-1/heartbeat") {
        heartbeats += 1;
        if (heartbeats === 1) {
          sendJson(res, 404, { error: "session_not_found" });
          return;
        }
        sendJson(res, 200, { ok: true, lastHeartbeatMs: Date.now() });
        return;
      }
      sendJson(res, 200, { ok: true, commands: [] });
    });
    const hostApi: ExtensionHostApi = {
      env: { appName: "Antigravity" },
      workspace: {
        workspaceFolders: [{ name: "engram", uri: { fsPath: "/tmp/engram" } }],
        getConfiguration: () => ({
          get<T>(key: string, def?: T): T | undefined {
            if (key === "baseUrl") return baseUrl as T;
            if (key === "tokenPath") return tokenFile as T;
            if (key === "autoConnect") return true as T;
            return def;
          },
        }),
      },
      commands: { registerCommand: () => ({ dispose() {} }) },
      window: { showInformationMessage: () => {}, showWarningMessage: () => {} },
    };
    const adapter = await activate({ subscriptions: [] }, hostApi, {
      sessionId: "rec-1",
      heartbeatIntervalMs: 25,
    });
    for (let i = 0; i < 40 && registers < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await adapter.disconnect();
    expect(registers).toBeGreaterThanOrEqual(2);
  });
});
