var __create = Object.create;
var __getProtoOf = Object.getPrototypeOf;
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toESMCache_node;
var __toESMCache_esm;
var __toESM = (mod, isNodeMode, target) => {
  var canCache = mod != null && typeof mod === "object";
  if (canCache) {
    var cache = isNodeMode ? __toESMCache_node ??= new WeakMap : __toESMCache_esm ??= new WeakMap;
    var cached = cache.get(mod);
    if (cached)
      return cached;
  }
  target = mod != null ? __create(__getProtoOf(mod)) : {};
  const to = isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target;
  for (let key of __getOwnPropNames(mod))
    if (!__hasOwnProp.call(to, key))
      __defProp(to, key, {
        get: __accessProp.bind(mod, key),
        enumerable: true
      });
  if (canCache)
    cache.set(mod, to);
  return to;
};
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};

// extension/src/extension.ts
var exports_extension = {};
__export(exports_extension, {
  detectIdeKind: () => detectIdeKind,
  deactivate: () => deactivate,
  activate: () => activate,
  IdeBridgeExtensionAdapter: () => IdeBridgeExtensionAdapter,
  DEFAULT_READ_ONLY_CAPABILITIES: () => DEFAULT_READ_ONLY_CAPABILITIES,
  DEFAULT_HEARTBEAT_INTERVAL_MS: () => DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_CAPABILITIES: () => DEFAULT_CAPABILITIES
});
module.exports = __toCommonJS(exports_extension);
var crypto = __toESM(require("node:crypto"));
var path2 = __toESM(require("node:path"));

// src/client.ts
var fs = __toESM(require("node:fs"));
var http = __toESM(require("node:http"));
var https = __toESM(require("node:https"));
var os = __toESM(require("node:os"));
var path = __toESM(require("node:path"));
var SUPPORTED_IDES = ["antigravity", "cursor", "vscode", "windsurf"];
var DEFAULT_SOCKET_PATH = path.join(os.homedir(), ".local", "share", "engram", "engramd.sock");
var DEFAULT_TOKEN_PATH = path.join(os.homedir(), ".local", "share", "engram", "hub.token");
var DEFAULT_HEARTBEAT_TTL_MS = 30000;
var DEFAULT_COMMAND_INTERVAL_MS = 1500;
var DEFAULT_TIMEOUT_MS = 1e4;
var DEFAULT_BASE_BACKOFF_MS = 250;
var DEFAULT_MAX_BACKOFF_MS = 30000;
var LOCAL_TOKEN_HEADER = "X-Engram-Local-Token";
var MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
var IPV4_LOOPBACK_RE = /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

class BridgeError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "BridgeError";
  }
}

class BridgeValidationError extends BridgeError {
  constructor(message, options) {
    super(message, options);
    this.name = "BridgeValidationError";
  }
}

class BridgeHttpError extends BridgeError {
  status;
  body;
  code;
  retryable;
  constructor(status, body, message, options) {
    super(message ?? `IDE bridge HTTP ${status}${options?.code ? ` (${options.code})` : ""}`, {
      cause: options?.cause
    });
    this.name = "BridgeHttpError";
    this.status = status;
    this.body = body;
    this.code = options?.code;
    this.retryable = status === 429 || status >= 500;
  }
}

class BridgeAuthError extends BridgeHttpError {
  retryable = false;
  constructor(status, body, message, options) {
    super(status, body, message ?? `IDE bridge authentication failed (HTTP ${status})`, options);
    this.name = "BridgeAuthError";
  }
}
function isLoopbackHost(hostname) {
  const normalized = hostname.trim().toLowerCase();
  const bare = normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
  if (bare === "localhost" || bare === "::1" || bare === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return IPV4_LOOPBACK_RE.test(bare);
}
function validateBaseUrl(rawUrl, allowNonLoopback) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new BridgeValidationError(`Invalid baseUrl: ${rawUrl}`, { cause: err });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BridgeValidationError(`Unsupported baseUrl protocol "${parsed.protocol}"; expected http: or https:`);
  }
  if (parsed.username || parsed.password) {
    throw new BridgeValidationError("baseUrl must not include embedded credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new BridgeValidationError("baseUrl must not include query parameters or hash fragments");
  }
  if (!allowNonLoopback && !isLoopbackHost(parsed.hostname)) {
    throw new BridgeValidationError(`Refusing non-loopback ${parsed.protocol}//${parsed.host} without allowNonLoopback: true`);
  }
  return parsed;
}
function assertPositiveFinite(name, value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new BridgeValidationError(`${name} must be a positive finite number`);
  }
  return value;
}
function assertNonEmptyString(name, value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BridgeValidationError(`${name} must be a non-empty string`);
  }
  return value;
}
function assertIde(ide) {
  if (!SUPPORTED_IDES.includes(ide)) {
    throw new BridgeValidationError(`Unsupported ide "${ide}"; expected one of ${SUPPORTED_IDES.join(", ")}`);
  }
}
function joinUrlPath(basePath, suffix) {
  const cleanBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
  return `${cleanBase}${cleanSuffix}` || "/";
}
function extractErrorCode(body) {
  if (!body)
    return;
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed.error === "string" && parsed.error.length > 0)
      return parsed.error;
    if (typeof parsed.code === "string" && parsed.code.length > 0)
      return parsed.code;
  } catch {
    return;
  }
  return;
}
function isAbortError(err) {
  if (!err || typeof err !== "object")
    return false;
  const maybe = err;
  return maybe.name === "AbortError" || maybe.code === "ABORT_ERR";
}
function createAbortError(signal) {
  const reason = signal.reason;
  if (reason instanceof Error)
    return reason;
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted");
  err.name = "AbortError";
  return err;
}
function sleepAbortable(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal)
        signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
function isRetryableError(err) {
  if (err instanceof BridgeAuthError || err instanceof BridgeValidationError) {
    return false;
  }
  if (err instanceof BridgeHttpError) {
    return err.retryable;
  }
  return true;
}
function readTokenFromFile(tokenPath = DEFAULT_TOKEN_PATH, required = false) {
  let raw;
  try {
    raw = fs.readFileSync(tokenPath, "utf8");
  } catch (err) {
    const code = err?.code;
    if (!required && code === "ENOENT") {
      return;
    }
    throw new BridgeValidationError(`Unable to read local token file at ${tokenPath}`, { cause: err });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (required) {
      throw new BridgeValidationError(`Local token file at ${tokenPath} is empty`);
    }
    return;
  }
  return trimmed;
}

class EdithIdeBridgeClient {
  transport;
  explicitToken;
  tokenPath;
  explicitTokenPath;
  timeoutMs;
  baseBackoffMs;
  maxBackoffMs;
  random;
  lastSessionId;
  constructor(options = {}) {
    if (options.socketPath !== undefined && options.baseUrl !== undefined) {
      throw new BridgeValidationError("Specify either socketPath or baseUrl, not both");
    }
    if (options.baseUrl !== undefined) {
      const url = validateBaseUrl(options.baseUrl, options.allowNonLoopback === true);
      this.transport = { kind: "http", url };
    } else {
      const socketPath = options.socketPath !== undefined ? assertNonEmptyString("socketPath", options.socketPath) : DEFAULT_SOCKET_PATH;
      this.transport = { kind: "unix", socketPath };
    }
    if (options.token !== undefined) {
      const trimmed = options.token.trim();
      if (!trimmed) {
        throw new BridgeValidationError("token must not be empty");
      }
      this.explicitToken = trimmed;
    }
    this.explicitTokenPath = options.tokenPath !== undefined;
    this.tokenPath = options.tokenPath !== undefined ? assertNonEmptyString("tokenPath", options.tokenPath) : DEFAULT_TOKEN_PATH;
    this.timeoutMs = options.timeoutMs !== undefined ? assertPositiveFinite("timeoutMs", options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.baseBackoffMs = options.baseBackoffMs !== undefined ? assertPositiveFinite("baseBackoffMs", options.baseBackoffMs) : DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs !== undefined ? assertPositiveFinite("maxBackoffMs", options.maxBackoffMs) : DEFAULT_MAX_BACKOFF_MS;
    if (this.maxBackoffMs < this.baseBackoffMs) {
      throw new BridgeValidationError("maxBackoffMs must be greater than or equal to baseBackoffMs");
    }
    this.random = options.random ?? Math.random;
  }
  resolveToken() {
    if (this.explicitToken !== undefined) {
      return this.explicitToken;
    }
    return readTokenFromFile(this.tokenPath, this.explicitTokenPath);
  }
  sessionSegment(sessionId) {
    const clean = assertNonEmptyString("sessionId", sessionId);
    return encodeURIComponent(clean).replace(/%3A/gi, ":");
  }
  computeBackoffMs(attempt) {
    const exp = Math.min(Math.max(0, attempt - 1), 20);
    const raw = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exp);
    const r = Math.min(1, Math.max(0, this.random()));
    return Math.max(1, Math.round(raw * (0.75 + 0.25 * r)));
  }
  request(method, endpointPath, payload, options = {}) {
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    const token = this.resolveToken();
    const timeoutMs = options.timeoutMs !== undefined ? assertPositiveFinite("timeoutMs", options.timeoutMs) : this.timeoutMs;
    const bodyText = payload !== undefined ? JSON.stringify(payload) : undefined;
    const headers = {
      Accept: "application/json"
    };
    if (bodyText !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(bodyText, "utf8");
    }
    if (token !== undefined) {
      headers[LOCAL_TOKEN_HEADER] = token;
    }
    const isHttps = this.transport.kind === "http" && this.transport.url.protocol === "https:";
    const requester = isHttps ? https.request : http.request;
    const reqOptions = this.transport.kind === "unix" ? {
      socketPath: this.transport.socketPath,
      path: endpointPath,
      method,
      headers,
      timeout: timeoutMs
    } : {
      protocol: this.transport.url.protocol,
      hostname: this.transport.url.hostname.startsWith("[") && this.transport.url.hostname.endsWith("]") ? this.transport.url.hostname.slice(1, -1) : this.transport.url.hostname,
      port: this.transport.url.port || (isHttps ? 443 : 80),
      path: joinUrlPath(this.transport.url.pathname, endpointPath),
      method,
      headers,
      timeout: timeoutMs
    };
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn) => {
        if (settled)
          return;
        settled = true;
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        fn();
      };
      const req = requester(reqOptions, (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on("data", (chunk) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buf.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            req.destroy();
            done(() => reject(new BridgeHttpError(res.statusCode ?? 0, "", `IDE bridge response exceeded ${MAX_RESPONSE_BYTES} bytes`)));
            return;
          }
          chunks.push(buf);
        });
        res.on("error", (err) => {
          done(() => reject(new BridgeError(`IDE bridge response error: ${err.message}`, { cause: err })));
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString("utf8");
          if (status === 401 || status === 403) {
            const code = extractErrorCode(text);
            done(() => reject(new BridgeAuthError(status, text, undefined, { code })));
            return;
          }
          if (status < 200 || status >= 300) {
            const code = extractErrorCode(text);
            done(() => reject(new BridgeHttpError(status, text, undefined, { code })));
            return;
          }
          try {
            const parsed = JSON.parse(text);
            done(() => resolve(parsed));
          } catch (err) {
            done(() => reject(new BridgeHttpError(status, text, "IDE bridge returned invalid JSON", { cause: err })));
          }
        });
      });
      const onAbort = () => {
        req.destroy(createAbortError(signal));
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      req.on("timeout", () => {
        req.destroy(new BridgeError(`IDE bridge request timed out after ${timeoutMs}ms`));
      });
      req.on("error", (err) => {
        if (signal?.aborted || isAbortError(err)) {
          done(() => reject(signal ? createAbortError(signal) : err));
          return;
        }
        if (err instanceof BridgeError) {
          done(() => reject(err));
          return;
        }
        done(() => reject(new BridgeError(`IDE bridge request failed: ${err.message}`, { cause: err })));
      });
      if (bodyText !== undefined) {
        req.write(bodyText);
      }
      req.end();
    });
  }
  async registerSession(input, options) {
    assertIde(input.ide);
    const sessionId = assertNonEmptyString("sessionId", input.sessionId);
    const payload = {
      ide: input.ide,
      sessionId,
      repo: input.repo,
      cwd: input.cwd,
      title: input.title,
      capabilities: input.capabilities ?? []
    };
    const resp = await this.request("POST", "/ide/sessions/register", payload, options);
    this.lastSessionId = resp.sessionId || sessionId;
    const ttlMs = resp.ttlMs ?? resp.heartbeatTtlMs ?? DEFAULT_HEARTBEAT_TTL_MS;
    return { ...resp, ttlMs, heartbeatTtlMs: resp.heartbeatTtlMs ?? ttlMs };
  }
  async heartbeat(sessionId, options) {
    const seg = this.sessionSegment(sessionId);
    return this.request("POST", `/ide/sessions/${seg}/heartbeat`, {}, options);
  }
  async pushEvents(sessionId, events, options) {
    const seg = this.sessionSegment(sessionId);
    const body = {};
    if (events.status !== undefined)
      body.status = events.status;
    if (events.transcript !== undefined)
      body.transcript = events.transcript;
    if (events.surface !== undefined)
      body.surface = events.surface;
    return this.request("POST", `/ide/sessions/${seg}/events`, body, options);
  }
  async pollCommands(sessionId, options) {
    const seg = this.sessionSegment(sessionId);
    const resp = await this.request("GET", `/ide/sessions/${seg}/commands`, undefined, options);
    const commands = (resp.commands ?? []).map((raw) => {
      if (raw && typeof raw.payload === "object" && raw.payload !== null && typeof raw.commandId === "string") {
        return {
          commandId: raw.commandId,
          kind: String(raw.kind ?? "unknown"),
          payload: raw.payload
        };
      }
      const { commandId, command_id, kind, ...rest } = raw ?? {};
      return {
        commandId: String(commandId ?? command_id ?? ""),
        kind: String(kind ?? "unknown"),
        payload: rest
      };
    });
    return { ok: Boolean(resp.ok), commands };
  }
  async unregister(sessionId, options) {
    const seg = this.sessionSegment(sessionId);
    const resp = await this.request("POST", `/ide/sessions/${seg}/unregister`, {}, options);
    if (this.lastSessionId === sessionId) {
      this.lastSessionId = undefined;
    }
    return resp;
  }
  async startCommandLoop(options) {
    const sessionId = assertNonEmptyString("sessionId", options.sessionId ?? this.lastSessionId ?? "");
    const intervalMs = options.intervalMs !== undefined ? assertPositiveFinite("intervalMs", options.intervalMs) : DEFAULT_COMMAND_INTERVAL_MS;
    const { onCommand, onError, signal } = options;
    let attempt = 0;
    while (!signal?.aborted) {
      try {
        const resp = await this.pollCommands(sessionId, { signal });
        attempt = 0;
        const commands = Array.isArray(resp.commands) ? resp.commands : [];
        for (const cmd of commands) {
          if (signal?.aborted)
            return;
          try {
            await onCommand(cmd);
          } catch (handlerErr) {
            if (signal?.aborted || isAbortError(handlerErr))
              return;
            onError?.(handlerErr, { attempt: 0 });
          }
        }
        if (signal?.aborted)
          return;
        await sleepAbortable(intervalMs, signal);
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) {
          return;
        }
        if (err instanceof BridgeAuthError || err instanceof BridgeValidationError) {
          onError?.(err, { attempt: attempt + 1 });
          return;
        }
        if (!isRetryableError(err)) {
          onError?.(err, { attempt: attempt + 1 });
          return;
        }
        attempt += 1;
        const backoffMs = this.computeBackoffMs(attempt);
        onError?.(err, { attempt, backoffMs });
        try {
          await sleepAbortable(backoffMs, signal);
        } catch {
          return;
        }
      }
    }
  }
}
// extension/src/extension.ts
var DEFAULT_HEARTBEAT_INTERVAL_MS = 1e4;
var DEFAULT_CAPABILITIES = ["transcript", "surface", "steer", "interrupt"];
var DEFAULT_READ_ONLY_CAPABILITIES = ["transcript", "surface"];
var VALID_SESSION_STATUSES = new Set([
  "working",
  "running",
  "waiting",
  "idle",
  "blocked",
  "error",
  "failed",
  "completed"
]);
function detectIdeKind(appName) {
  const normalized = appName.trim().toLowerCase();
  if (normalized.includes("antigravity"))
    return "antigravity";
  if (normalized.includes("cursor"))
    return "cursor";
  if (normalized.includes("windsurf"))
    return "windsurf";
  return "vscode";
}
function buildClientOptions(config) {
  const socketPath = config.get("socketPath", "")?.trim();
  const baseUrl = config.get("baseUrl", "")?.trim();
  const tokenPath = config.get("tokenPath", "")?.trim();
  const opts = {};
  if (baseUrl) {
    opts.baseUrl = baseUrl;
  } else if (socketPath) {
    opts.socketPath = socketPath;
  }
  if (tokenPath) {
    opts.tokenPath = tokenPath;
  }
  return opts;
}
function resolveIdeKind(config, appName) {
  const configured = config.get("ide", "auto")?.trim().toLowerCase();
  if (configured === "antigravity" || configured === "cursor" || configured === "vscode" || configured === "windsurf") {
    return configured;
  }
  return detectIdeKind(appName);
}
function deriveSessionInfo(api, customSessionId) {
  const folder = api.workspace.workspaceFolders?.[0];
  const cwd = folder?.uri.fsPath || process.cwd();
  const repo = folder?.name || path2.basename(cwd) || "workspace";
  const sessionId = customSessionId?.trim() || `${repo.replace(/[^a-zA-Z0-9._-]/g, "-")}-${crypto.randomUUID().slice(0, 8)}`;
  const title = folder ? `${repo} (${api.env.appName})` : api.env.appName;
  return { sessionId, repo, cwd, title };
}

class IdeBridgeExtensionAdapter {
  api;
  options;
  client;
  sessionId;
  heartbeatTimer;
  loopAbort;
  loopPromise;
  connected = false;
  reconnecting = false;
  constructor(api, options = {}) {
    this.api = api;
    this.options = options;
  }
  get activeSessionId() {
    return this.sessionId;
  }
  get isConnected() {
    return this.connected;
  }
  async connect() {
    if (this.connected && this.sessionId) {
      return this.sessionId;
    }
    const config = this.api.workspace.getConfiguration("edithBridge");
    const ide = resolveIdeKind(config, this.api.env.appName);
    const client = this.options.client ?? new EdithIdeBridgeClient(buildClientOptions(config));
    const { sessionId, repo, cwd, title } = deriveSessionInfo(this.api, this.options.sessionId);
    const configuredHeartbeat = config.get("heartbeatIntervalMs", DEFAULT_HEARTBEAT_INTERVAL_MS);
    const configuredPoll = config.get("pollIntervalMs", DEFAULT_COMMAND_INTERVAL_MS);
    const heartbeatIntervalMs = this.options.heartbeatIntervalMs ?? (configuredHeartbeat && configuredHeartbeat > 0 ? Math.min(configuredHeartbeat, 25000) : DEFAULT_HEARTBEAT_INTERVAL_MS);
    const pollIntervalMs = this.options.pollIntervalMs ?? (configuredPoll && configuredPoll > 0 ? configuredPoll : DEFAULT_COMMAND_INTERVAL_MS);
    const defaultCaps = this.options.onCommand ? DEFAULT_CAPABILITIES : DEFAULT_READ_ONLY_CAPABILITIES;
    const registered = await client.registerSession({
      ide,
      sessionId,
      repo,
      cwd,
      title,
      capabilities: this.options.capabilities ?? [...defaultCaps]
    });
    this.client = client;
    this.sessionId = registered.sessionId || sessionId;
    this.connected = true;
    const handleMissingSession = async () => {
      if (this.reconnecting)
        return;
      this.reconnecting = true;
      try {
        await this.disconnect();
        await this.connect();
      } catch (err) {
        this.options.onError?.(err);
      } finally {
        this.reconnecting = false;
      }
    };
    this.heartbeatTimer = setInterval(() => {
      if (!this.connected || !this.client || !this.sessionId)
        return;
      this.client.heartbeat(this.sessionId).catch((err) => {
        this.options.onError?.(err);
        if (err instanceof BridgeAuthError) {
          this.api.window.showWarningMessage("Edith Bridge authentication failed; session disconnected.");
          this.disconnect();
        } else if (err instanceof BridgeHttpError && err.status === 404) {
          handleMissingSession();
        }
      });
    }, heartbeatIntervalMs);
    if (typeof this.heartbeatTimer.unref === "function") {
      this.heartbeatTimer.unref();
    }
    if (this.options.onCommand) {
      const handler = this.options.onCommand;
      const controller = new AbortController;
      this.loopAbort = controller;
      this.loopPromise = client.startCommandLoop({
        sessionId: this.sessionId,
        intervalMs: pollIntervalMs,
        signal: controller.signal,
        onCommand: async (command) => {
          await handler(command);
        },
        onError: (err) => {
          this.options.onError?.(err);
          if (err instanceof BridgeAuthError) {
            this.api.window.showWarningMessage("Edith Bridge authentication failed; polling stopped.");
            this.disconnect();
          } else if (err instanceof BridgeHttpError && err.status === 404) {
            handleMissingSession();
          }
        }
      });
    }
    this.api.window.showInformationMessage(`Edith Bridge connected (${this.sessionId}).`);
    return this.sessionId;
  }
  async pushStatus(status) {
    if (!this.connected || !this.client || !this.sessionId) {
      throw new Error("Edith Bridge is not connected");
    }
    await this.client.pushEvents(this.sessionId, { status });
  }
  async disconnect() {
    const client = this.client;
    const sessionId = this.sessionId;
    const timer = this.heartbeatTimer;
    const abort = this.loopAbort;
    const loopPromise = this.loopPromise;
    this.connected = false;
    this.heartbeatTimer = undefined;
    this.loopAbort = undefined;
    this.loopPromise = undefined;
    this.sessionId = undefined;
    if (timer) {
      clearInterval(timer);
    }
    if (abort) {
      abort.abort();
    }
    if (loopPromise) {
      await loopPromise.catch(() => {});
    }
    if (client && sessionId) {
      await client.unregister(sessionId).catch((err) => {
        this.options.onError?.(err);
      });
    }
  }
  dispose() {
    this.disconnect();
  }
}
var activeAdapter;
async function activate(context, hostApi, adapterOptions = {}) {
  const api = hostApi ?? await loadVscodeApi();
  const adapter = new IdeBridgeExtensionAdapter(api, adapterOptions);
  activeAdapter = adapter;
  context.subscriptions.push(adapter, api.commands.registerCommand("edithBridge.connect", () => adapter.connect()), api.commands.registerCommand("edithBridge.disconnect", () => adapter.disconnect()), api.commands.registerCommand("edithBridge.pushStatus", (status) => {
    const normalized = typeof status === "string" && VALID_SESSION_STATUSES.has(status) ? status : "running";
    return adapter.pushStatus(normalized);
  }));
  const autoConnect = api.workspace.getConfiguration("edithBridge").get("autoConnect", true);
  if (autoConnect) {
    try {
      await adapter.connect();
    } catch (err) {
      adapterOptions.onError?.(err);
      api.window.showWarningMessage(`Edith Bridge could not connect automatically: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return adapter;
}
async function deactivate() {
  const adapter = activeAdapter;
  activeAdapter = undefined;
  if (adapter) {
    await adapter.disconnect();
  }
}
async function loadVscodeApi() {
  const moduleName = "vscode";
  const mod = await import(moduleName);
  return mod;
}
