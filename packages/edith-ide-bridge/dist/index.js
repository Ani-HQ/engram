// src/client.ts
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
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
export {
  readTokenFromFile,
  SUPPORTED_IDES,
  LOCAL_TOKEN_HEADER,
  EdithIdeBridgeClient,
  DEFAULT_TOKEN_PATH,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_SOCKET_PATH,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_HEARTBEAT_TTL_MS,
  DEFAULT_COMMAND_INTERVAL_MS,
  DEFAULT_BASE_BACKOFF_MS,
  BridgeValidationError,
  BridgeHttpError,
  BridgeError,
  BridgeAuthError
};
