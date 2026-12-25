# @ani-hq/edith-ide-bridge

Zero-dependency TypeScript SDK and VS Code / Cursor / Antigravity / Windsurf extension scaffold for `engramd`'s Universal IDE Bridge (`/ide/sessions/*`).

Uses Node built-ins only (`node:http`, `node:https`, `node:fs`, `node:os`, `node:path`) and works in Node.js 18.17+, Bun, and extension hosts.

## Transport & Authentication

- **Default transport:** Unix domain socket `~/.local/share/engram/engramd.sock`.
- **Optional HTTP transport:** Loopback URL (`http://127.0.0.1:<port>`, `http://localhost:<port>`, `http://[::1]:<port>`). Non-loopback URLs are rejected with `BridgeValidationError` unless `allowNonLoopback: true` is passed explicitly.
- **Auth header:** `X-Engram-Local-Token: <token>`, read from `~/.local/share/engram/hub-token` by default (or overridden with `token` / `tokenPath`).

## Quick Start

```ts
import { EdithIdeBridgeClient } from "@ani-hq/edith-ide-bridge";

const client = new EdithIdeBridgeClient();
const controller = new AbortController();

const { sessionId } = await client.registerSession({
  ide: "cursor",
  sessionId: "repo-42",
  repo: "engram",
  cwd: "/path/to/engram",
  title: "Fix auth refresh",
  capabilities: ["transcript", "surface", "steer", "interrupt"],
});

await client.heartbeat(sessionId);

await client.pushEvents(sessionId, {
  status: "running",
  transcript: [
    {
      id: "t-1",
      role: "Assistant",
      title: "Inspecting tests",
      body: "Running targeted unit tests.",
      is_error: false,
      timestamp_ms: Date.now(),
    },
  ],
});

const loop = client.startCommandLoop({
  sessionId,
  intervalMs: 1500,
  signal: controller.signal,
  onCommand: async (cmd) => {
    console.log(cmd.kind, cmd.commandId, cmd.payload);
  },
  onError: (err, { attempt, backoffMs }) => {
    console.error("bridge poll error", { attempt, backoffMs, err });
  },
});

// On shutdown:
controller.abort();
await loop;
await client.unregister(sessionId);
```

## Endpoints

| Method | Path | SDK Method |
| --- | --- | --- |
| `POST` | `/ide/sessions/register` | `registerSession(input)` |
| `POST` | `/ide/sessions/<id>/heartbeat` | `heartbeat(sessionId)` |
| `POST` | `/ide/sessions/<id>/events` | `pushEvents(sessionId, events)` |
| `GET` | `/ide/sessions/<id>/commands` | `pollCommands(sessionId)` |
| `POST` | `/ide/sessions/<id>/unregister` | `unregister(sessionId)` |

All `<id>` path segments are encoded with `encodeURIComponent(sessionId)`.

## Error Handling & Command Loop

- `BridgeValidationError` — invalid config, non-loopback `baseUrl` without `allowNonLoopback: true`, invalid `ide`, or empty `sessionId`.
- `BridgeAuthError` — HTTP `401` or `403`. `retryable` is `false`; `startCommandLoop` calls `onError` and halts immediately.
- `BridgeHttpError` — non-2xx HTTP response (`retryable` is `true` for `429` and `5xx`).
- `startCommandLoop` retries transient failures with exponential backoff + jitter and stops cleanly when `signal` aborts.

## Extension Scaffold

`extension/` contains a VS Code / Cursor / Antigravity / Windsurf compatible manifest (`extension/package.json`) and adapter (`extension/src/extension.ts`). It registers the active workspace session on startup, sends heartbeats every `10s` (below the daemon's `30s` TTL so `NativeRpc` stays truthful), polls commands via `EdithIdeBridgeClient`, and unregisters on `deactivate()`.

Commands:
- `edithBridge.connect`
- `edithBridge.disconnect`
- `edithBridge.pushStatus`

Settings: `edithBridge.ide`, `edithBridge.socketPath`, `edithBridge.baseUrl`, `edithBridge.tokenPath`, `edithBridge.heartbeatIntervalMs`, `edithBridge.pollIntervalMs`, `edithBridge.autoConnect`.

Security note: the extension scaffold never executes shell commands or evaluates inbound command payloads; callers must route `onCommand` through safe IDE APIs only.
