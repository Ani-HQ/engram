import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";

export const SUPPORTED_IDES = ["antigravity", "cursor", "vscode", "windsurf"] as const;
export type IdeKind = (typeof SUPPORTED_IDES)[number];

export const DEFAULT_SOCKET_PATH = path.join(os.homedir(), ".local", "share", "engram", "engramd.sock");
export const DEFAULT_TOKEN_PATH = path.join(os.homedir(), ".local", "share", "engram", "hub.token");
export const DEFAULT_HEARTBEAT_TTL_MS = 30_000;
export const DEFAULT_COMMAND_INTERVAL_MS = 1_500;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_BASE_BACKOFF_MS = 250;
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const LOCAL_TOKEN_HEADER = "X-Engram-Local-Token";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export type TranscriptRole =
  | "User"
  | "Assistant"
  | "ToolUse"
  | "ToolResult"
  | "Thinking"
  | "Diff"
  | "System";

export interface TranscriptEntry {
  id: string;
  role: TranscriptRole;
  title?: string | null;
  body: string;
  is_error: boolean;
  timestamp_ms: number | string;
}

export type SurfaceKind = "Summary" | "DiffReview" | "Decision" | "Progress" | "Comparison" | "Custom";
export type SurfaceTone = "Neutral" | "Accent" | "Warning" | "Danger" | "Success";
export type ActionStyle = "Primary" | "Secondary" | "Destructive";
export type TimelineStatus = "Pending" | "Active" | "Done" | "Failed";

export interface SurfaceMetric {
  label: string;
  value: string;
  tone: SurfaceTone;
}

export interface SurfaceKeyValue {
  key: string;
  value: string;
}

export interface SurfaceChoice {
  id: string;
  label: string;
  description?: string | null;
}

export interface SurfaceChecklistItem {
  id: string;
  label: string;
  checked: boolean;
}

export interface SurfaceTimelineStep {
  label: string;
  detail?: string | null;
  status: TimelineStatus;
}

export type SurfaceBlock =
  | { Markdown: { text: string } }
  | { Metrics: { items: SurfaceMetric[] } }
  | { KeyValue: { rows: SurfaceKeyValue[] } }
  | { Diff: { path: string; additions: number; deletions: number; hunk: string } }
  | { Choices: { group_id: string; prompt: string; multi: boolean; options: SurfaceChoice[] } }
  | { Checklist: { group_id: string; items: SurfaceChecklistItem[] } }
  | { Timeline: { steps: SurfaceTimelineStep[] } }
  | { Code: { language?: string | null; text: string } }
  | { Notice: { tone: SurfaceTone; text: string } }
  | { Progress: { label: string; current: number; total: number } };

export interface SurfaceAction {
  id: string;
  label: string;
  style: ActionStyle;
  requires_confirm: boolean;
}

export interface SurfaceDoc {
  surface_id: string;
  rev: number | string;
  title: string;
  subtitle?: string | null;
  kind: SurfaceKind;
  blocks: SurfaceBlock[];
  actions: SurfaceAction[];
  timestamp_ms: number | string;
}

export interface RegisterSessionInput {
  ide: IdeKind;
  sessionId: string;
  repo: string;
  cwd: string;
  title: string;
  capabilities?: string[];
}

export interface RegisterSessionResponse {
  ok: boolean;
  sessionId: string;
  ttlMs: number;
  heartbeatTtlMs?: number;
}

export interface HeartbeatResponse {
  ok: boolean;
  lastHeartbeatMs: number;
}

export type IdeSessionStatus =
  | "working"
  | "running"
  | "waiting"
  | "idle"
  | "blocked"
  | "error"
  | "failed"
  | "completed";

export interface PushEventsInput {
  status?: IdeSessionStatus;
  transcript?: TranscriptEntry[];
  surface?: SurfaceDoc;
}

export interface PushEventsResponse {
  ok: boolean;
}

export type BridgeCommandKind =
  | "Steer"
  | "Interrupt"
  | "SurfaceInteraction"
  | "steer"
  | "interrupt"
  | "surfaceInteraction"
  | (string & {});

export interface BridgeCommand {
  commandId: string;
  kind: BridgeCommandKind;
  payload: Record<string, unknown>;
}

export interface PollCommandsResponse {
  ok: boolean;
  commands: BridgeCommand[];
}

export interface UnregisterResponse {
  ok: boolean;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface EdithIdeBridgeClientOptions {
  /** Unix domain socket path for engramd. Defaults to `~/.local/share/engram/engramd.sock`. */
  socketPath?: string;
  /** Explicit loopback HTTP base URL (e.g. `http://127.0.0.1:8787`). Mutually exclusive with `socketPath`. */
  baseUrl?: string;
  /** Explicitly opt in to non-loopback `http://` or `https://` base URLs. Defaults to `false`. */
  allowNonLoopback?: boolean;
  /** Explicit `X-Engram-Local-Token` value. Takes precedence over `tokenPath`. */
  token?: string;
  /** Path to the local hub token file. Defaults to `~/.local/share/engram/hub.token`. */
  tokenPath?: string;
  /** Per-request timeout in milliseconds. Defaults to `10_000`. */
  timeoutMs?: number;
  /** Initial exponential backoff delay in milliseconds. Defaults to `250`. */
  baseBackoffMs?: number;
  /** Maximum exponential backoff delay in milliseconds. Defaults to `30_000`. */
  maxBackoffMs?: number;
  /** Optional random source in `[0, 1]` used for backoff jitter. Defaults to `Math.random`. */
  random?: () => number;
}

export interface CommandLoopOptions {
  /** Session ID to poll. Falls back to the most recently registered session ID if omitted. */
  sessionId?: string;
  /** Delay between successful polls in milliseconds. Defaults to `1_500`. */
  intervalMs?: number;
  /** Handler invoked for each polled command. */
  onCommand: (command: BridgeCommand) => void | Promise<void>;
  /** Optional callback invoked on poll errors (including auth errors before halting) and handler errors. */
  onError?: (error: unknown, context: { attempt: number; backoffMs?: number }) => void;
  /** Cancellation signal. Aborting halts the loop immediately without retrying. */
  signal?: AbortSignal;
}

export class BridgeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BridgeError";
  }
}

export class BridgeValidationError extends BridgeError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BridgeValidationError";
  }
}

export class BridgeHttpError extends BridgeError {
  readonly status: number;
  readonly body: string;
  readonly code?: string;
  readonly retryable: boolean;

  constructor(
    status: number,
    body: string,
    message?: string,
    options?: { code?: string; cause?: unknown },
  ) {
    super(message ?? `IDE bridge HTTP ${status}${options?.code ? ` (${options.code})` : ""}`, {
      cause: options?.cause,
    });
    this.name = "BridgeHttpError";
    this.status = status;
    this.body = body;
    this.code = options?.code;
    this.retryable = status === 429 || status >= 500;
  }
}

export class BridgeAuthError extends BridgeHttpError {
  override readonly retryable = false;

  constructor(status: number, body: string, message?: string, options?: { code?: string; cause?: unknown }) {
    super(
      status,
      body,
      message ?? `IDE bridge authentication failed (HTTP ${status})`,
      options,
    );
    this.name = "BridgeAuthError";
  }
}

type TransportConfig =
  | { kind: "unix"; socketPath: string }
  | { kind: "http"; url: URL };

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  const bare =
    normalized.startsWith("[") && normalized.endsWith("]")
      ? normalized.slice(1, -1)
      : normalized;
  if (bare === "localhost" || bare === "::1" || bare === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return IPV4_LOOPBACK_RE.test(bare);
}

function validateBaseUrl(rawUrl: string, allowNonLoopback: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new BridgeValidationError(`Invalid baseUrl: ${rawUrl}`, { cause: err });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BridgeValidationError(
      `Unsupported baseUrl protocol "${parsed.protocol}"; expected http: or https:`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new BridgeValidationError("baseUrl must not include embedded credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new BridgeValidationError("baseUrl must not include query parameters or hash fragments");
  }
  if (!allowNonLoopback && !isLoopbackHost(parsed.hostname)) {
    throw new BridgeValidationError(
      `Refusing non-loopback ${parsed.protocol}//${parsed.host} without allowNonLoopback: true`,
    );
  }
  return parsed;
}

function assertPositiveFinite(name: string, value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new BridgeValidationError(`${name} must be a positive finite number`);
  }
  return value;
}

function assertNonEmptyString(name: string, value: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BridgeValidationError(`${name} must be a non-empty string`);
  }
  return value;
}

function assertIde(ide: string): asserts ide is IdeKind {
  if (!(SUPPORTED_IDES as readonly string[]).includes(ide)) {
    throw new BridgeValidationError(
      `Unsupported ide "${ide}"; expected one of ${SUPPORTED_IDES.join(", ")}`,
    );
  }
}

function joinUrlPath(basePath: string, suffix: string): string {
  const cleanBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
  return `${cleanBase}${cleanSuffix}` || "/";
}

function extractErrorCode(body: string): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; code?: unknown };
    if (typeof parsed.error === "string" && parsed.error.length > 0) return parsed.error;
    if (typeof parsed.code === "string" && parsed.code.length > 0) return parsed.code;
  } catch {
    return undefined;
  }
  return undefined;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const maybe = err as { name?: unknown; code?: unknown };
  return maybe.name === "AbortError" || maybe.code === "ABORT_ERR";
}

function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted");
  err.name = "AbortError";
  return err;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof BridgeAuthError || err instanceof BridgeValidationError) {
    return false;
  }
  if (err instanceof BridgeHttpError) {
    return err.retryable;
  }
  return true;
}

/**
 * Reads and trims a local hub token file. Returns `undefined` when the default
 * token file does not exist so callers receive a truthful 401 from the daemon
 * (or succeed against unauthenticated mock servers).
 */
export function readTokenFromFile(tokenPath: string = DEFAULT_TOKEN_PATH, required = false): string | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(tokenPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (!required && code === "ENOENT") {
      return undefined;
    }
    throw new BridgeValidationError(`Unable to read local token file at ${tokenPath}`, { cause: err });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (required) {
      throw new BridgeValidationError(`Local token file at ${tokenPath} is empty`);
    }
    return undefined;
  }
  return trimmed;
}

/**
 * Zero-dependency client for `engramd`'s Universal IDE Bridge (`/ide/sessions/*`).
 * Uses built-in `node:http`, `node:https`, and `node:fs` only.
 */
export class EdithIdeBridgeClient {
  private readonly transport: TransportConfig;
  private readonly explicitToken?: string;
  private readonly tokenPath: string;
  private readonly explicitTokenPath: boolean;
  private readonly timeoutMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly random: () => number;
  private lastSessionId?: string;

  constructor(options: EdithIdeBridgeClientOptions = {}) {
    if (options.socketPath !== undefined && options.baseUrl !== undefined) {
      throw new BridgeValidationError("Specify either socketPath or baseUrl, not both");
    }

    if (options.baseUrl !== undefined) {
      const url = validateBaseUrl(options.baseUrl, options.allowNonLoopback === true);
      this.transport = { kind: "http", url };
    } else {
      const socketPath =
        options.socketPath !== undefined
          ? assertNonEmptyString("socketPath", options.socketPath)
          : DEFAULT_SOCKET_PATH;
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
    this.tokenPath =
      options.tokenPath !== undefined
        ? assertNonEmptyString("tokenPath", options.tokenPath)
        : DEFAULT_TOKEN_PATH;

    this.timeoutMs =
      options.timeoutMs !== undefined
        ? assertPositiveFinite("timeoutMs", options.timeoutMs)
        : DEFAULT_TIMEOUT_MS;
    this.baseBackoffMs =
      options.baseBackoffMs !== undefined
        ? assertPositiveFinite("baseBackoffMs", options.baseBackoffMs)
        : DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs =
      options.maxBackoffMs !== undefined
        ? assertPositiveFinite("maxBackoffMs", options.maxBackoffMs)
        : DEFAULT_MAX_BACKOFF_MS;
    if (this.maxBackoffMs < this.baseBackoffMs) {
      throw new BridgeValidationError("maxBackoffMs must be greater than or equal to baseBackoffMs");
    }
    this.random = options.random ?? Math.random;
  }

  private resolveToken(): string | undefined {
    if (this.explicitToken !== undefined) {
      return this.explicitToken;
    }
    return readTokenFromFile(this.tokenPath, this.explicitTokenPath);
  }

  private sessionSegment(sessionId: string): string {
    const clean = assertNonEmptyString("sessionId", sessionId);
    // Preserve ':' (allowed by engramd's session_id validator) while encoding unsafe chars.
    return encodeURIComponent(clean).replace(/%3A/gi, ":");
  }

  private computeBackoffMs(attempt: number): number {
    const exp = Math.min(Math.max(0, attempt - 1), 20);
    const raw = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exp);
    const r = Math.min(1, Math.max(0, this.random()));
    return Math.max(1, Math.round(raw * (0.75 + 0.25 * r)));
  }

  private request<T>(
    method: "GET" | "POST",
    endpointPath: string,
    payload: unknown | undefined,
    options: RequestOptions = {},
  ): Promise<T> {
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    const token = this.resolveToken();
    const timeoutMs =
      options.timeoutMs !== undefined
        ? assertPositiveFinite("timeoutMs", options.timeoutMs)
        : this.timeoutMs;

    const bodyText = payload !== undefined ? JSON.stringify(payload) : undefined;
    const headers: http.OutgoingHttpHeaders = {
      Accept: "application/json",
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

    const reqOptions: http.RequestOptions =
      this.transport.kind === "unix"
        ? {
            socketPath: this.transport.socketPath,
            path: endpointPath,
            method,
            headers,
            timeout: timeoutMs,
          }
        : {
            protocol: this.transport.url.protocol,
            hostname:
              this.transport.url.hostname.startsWith("[") &&
              this.transport.url.hostname.endsWith("]")
                ? this.transport.url.hostname.slice(1, -1)
                : this.transport.url.hostname,
            port: this.transport.url.port || (isHttps ? 443 : 80),
            path: joinUrlPath(this.transport.url.pathname, endpointPath),
            method,
            headers,
            timeout: timeoutMs,
          };

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        fn();
      };

      const req = requester(reqOptions, (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buf.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            req.destroy();
            done(() =>
              reject(
                new BridgeHttpError(
                  res.statusCode ?? 0,
                  "",
                  `IDE bridge response exceeded ${MAX_RESPONSE_BYTES} bytes`,
                ),
              ),
            );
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
            const parsed = JSON.parse(text) as T;
            done(() => resolve(parsed));
          } catch (err) {
            done(() =>
              reject(
                new BridgeHttpError(status, text, "IDE bridge returned invalid JSON", { cause: err }),
              ),
            );
          }
        });
      });

      const onAbort = () => {
        req.destroy(createAbortError(signal!));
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

  /**
   * Registers an IDE session with `engramd`. While heartbeats stay within the
   * daemon's TTL (30s), the session upgrades from `ObservedHook` to `NativeRpc`.
   */
  async registerSession(
    input: RegisterSessionInput,
    options?: RequestOptions,
  ): Promise<RegisterSessionResponse> {
    assertIde(input.ide);
    const sessionId = assertNonEmptyString("sessionId", input.sessionId);
    const payload = {
      ide: input.ide,
      sessionId,
      repo: input.repo,
      cwd: input.cwd,
      title: input.title,
      capabilities: input.capabilities ?? [],
    };
    const resp = await this.request<RegisterSessionResponse>(
      "POST",
      "/ide/sessions/register",
      payload,
      options,
    );
    this.lastSessionId = resp.sessionId || sessionId;
    const ttlMs = resp.ttlMs ?? resp.heartbeatTtlMs ?? DEFAULT_HEARTBEAT_TTL_MS;
    return { ...resp, ttlMs, heartbeatTtlMs: resp.heartbeatTtlMs ?? ttlMs };
  }

  /**
   * Refreshes the session's heartbeat timestamp in `engramd`.
   */
  async heartbeat(sessionId: string, options?: RequestOptions): Promise<HeartbeatResponse> {
    const seg = this.sessionSegment(sessionId);
    return this.request<HeartbeatResponse>("POST", `/ide/sessions/${seg}/heartbeat`, {}, options);
  }

  /**
   * Pushes bounded status, transcript entries, and/or an explicit visual surface update.
   */
  async pushEvents(
    sessionId: string,
    events: PushEventsInput,
    options?: RequestOptions,
  ): Promise<PushEventsResponse> {
    const seg = this.sessionSegment(sessionId);
    const body: PushEventsInput = {};
    if (events.status !== undefined) body.status = events.status;
    if (events.transcript !== undefined) body.transcript = events.transcript;
    if (events.surface !== undefined) body.surface = events.surface;
    return this.request<PushEventsResponse>("POST", `/ide/sessions/${seg}/events`, body, options);
  }

  /**
   * Drains pending authorized commands (`Steer`, `Interrupt`, `SurfaceInteraction`).
   */
  async pollCommands(sessionId: string, options?: RequestOptions): Promise<PollCommandsResponse> {
    const seg = this.sessionSegment(sessionId);
    const resp = await this.request<{ ok: boolean; commands?: Array<Record<string, unknown>> }>(
      "GET",
      `/ide/sessions/${seg}/commands`,
      undefined,
      options,
    );
    const commands: BridgeCommand[] = (resp.commands ?? []).map((raw) => {
      if (raw && typeof raw.payload === "object" && raw.payload !== null && typeof raw.commandId === "string") {
        return {
          commandId: raw.commandId,
          kind: String(raw.kind ?? "unknown") as BridgeCommandKind,
          payload: raw.payload as Record<string, unknown>,
        };
      }
      const { commandId, command_id, kind, ...rest } = raw ?? {};
      return {
        commandId: String(commandId ?? command_id ?? ""),
        kind: String(kind ?? "unknown") as BridgeCommandKind,
        payload: rest,
      };
    });
    return { ok: Boolean(resp.ok), commands };
  }

  /**
   * Unregisters the IDE session immediately, degrading it back to `ObservedHook`.
   */
  async unregister(sessionId: string, options?: RequestOptions): Promise<UnregisterResponse> {
    const seg = this.sessionSegment(sessionId);
    const resp = await this.request<UnregisterResponse>(
      "POST",
      `/ide/sessions/${seg}/unregister`,
      {},
      options,
    );
    if (this.lastSessionId === sessionId) {
      this.lastSessionId = undefined;
    }
    return resp;
  }

  /**
   * Polls `/ide/sessions/<id>/commands` until aborted or authentication fails (401/403).
   * Applies exponential backoff on transient failures (e.g. 429/5xx/network errors)
   * and resets backoff immediately after a successful poll.
   */
  async startCommandLoop(options: CommandLoopOptions): Promise<void> {
    const sessionId = assertNonEmptyString("sessionId", options.sessionId ?? this.lastSessionId ?? "");
    const intervalMs =
      options.intervalMs !== undefined
        ? assertPositiveFinite("intervalMs", options.intervalMs)
        : DEFAULT_COMMAND_INTERVAL_MS;
    const { onCommand, onError, signal } = options;

    let attempt = 0;

    while (!signal?.aborted) {
      try {
        const resp = await this.pollCommands(sessionId, { signal });
        attempt = 0;
        const commands = Array.isArray(resp.commands) ? resp.commands : [];
        for (const cmd of commands) {
          if (signal?.aborted) return;
          try {
            await onCommand(cmd);
          } catch (handlerErr) {
            if (signal?.aborted || isAbortError(handlerErr)) return;
            onError?.(handlerErr, { attempt: 0 });
          }
        }
        if (signal?.aborted) return;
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
