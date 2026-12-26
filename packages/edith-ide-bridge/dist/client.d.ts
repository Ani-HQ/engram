export declare const SUPPORTED_IDES: readonly ["antigravity", "cursor", "vscode", "windsurf"];
export type IdeKind = (typeof SUPPORTED_IDES)[number];
export declare const DEFAULT_SOCKET_PATH: string;
export declare const DEFAULT_TOKEN_PATH: string;
export declare const DEFAULT_HEARTBEAT_TTL_MS = 30000;
export declare const DEFAULT_COMMAND_INTERVAL_MS = 1500;
export declare const DEFAULT_TIMEOUT_MS = 10000;
export declare const DEFAULT_BASE_BACKOFF_MS = 250;
export declare const DEFAULT_MAX_BACKOFF_MS = 30000;
export declare const LOCAL_TOKEN_HEADER = "X-Engram-Local-Token";
export type TranscriptRole = "User" | "Assistant" | "ToolUse" | "ToolResult" | "Thinking" | "Diff" | "System";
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
export type SurfaceBlock = {
    Markdown: {
        text: string;
    };
} | {
    Metrics: {
        items: SurfaceMetric[];
    };
} | {
    KeyValue: {
        rows: SurfaceKeyValue[];
    };
} | {
    Diff: {
        path: string;
        additions: number;
        deletions: number;
        hunk: string;
    };
} | {
    Choices: {
        group_id: string;
        prompt: string;
        multi: boolean;
        options: SurfaceChoice[];
    };
} | {
    Checklist: {
        group_id: string;
        items: SurfaceChecklistItem[];
    };
} | {
    Timeline: {
        steps: SurfaceTimelineStep[];
    };
} | {
    Code: {
        language?: string | null;
        text: string;
    };
} | {
    Notice: {
        tone: SurfaceTone;
        text: string;
    };
} | {
    Progress: {
        label: string;
        current: number;
        total: number;
    };
};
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
export type IdeSessionStatus = "working" | "running" | "waiting" | "idle" | "blocked" | "error" | "failed" | "completed";
export interface PushEventsInput {
    status?: IdeSessionStatus;
    transcript?: TranscriptEntry[];
    surface?: SurfaceDoc;
}
export interface PushEventsResponse {
    ok: boolean;
}
export type BridgeCommandKind = "Steer" | "Interrupt" | "SurfaceInteraction" | "steer" | "interrupt" | "surfaceInteraction" | (string & {});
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
    onError?: (error: unknown, context: {
        attempt: number;
        backoffMs?: number;
    }) => void;
    /** Cancellation signal. Aborting halts the loop immediately without retrying. */
    signal?: AbortSignal;
}
export declare class BridgeError extends Error {
    constructor(message: string, options?: {
        cause?: unknown;
    });
}
export declare class BridgeValidationError extends BridgeError {
    constructor(message: string, options?: {
        cause?: unknown;
    });
}
export declare class BridgeHttpError extends BridgeError {
    readonly status: number;
    readonly body: string;
    readonly code?: string;
    readonly retryable: boolean;
    constructor(status: number, body: string, message?: string, options?: {
        code?: string;
        cause?: unknown;
    });
}
export declare class BridgeAuthError extends BridgeHttpError {
    readonly retryable = false;
    constructor(status: number, body: string, message?: string, options?: {
        code?: string;
        cause?: unknown;
    });
}
/**
 * Reads and trims a local hub token file. Returns `undefined` when the default
 * token file does not exist so callers receive a truthful 401 from the daemon
 * (or succeed against unauthenticated mock servers).
 */
export declare function readTokenFromFile(tokenPath?: string, required?: boolean): string | undefined;
/**
 * Zero-dependency client for `engramd`'s Universal IDE Bridge (`/ide/sessions/*`).
 * Uses built-in `node:http`, `node:https`, and `node:fs` only.
 */
export declare class EdithIdeBridgeClient {
    private readonly transport;
    private readonly explicitToken?;
    private readonly tokenPath;
    private readonly explicitTokenPath;
    private readonly timeoutMs;
    private readonly baseBackoffMs;
    private readonly maxBackoffMs;
    private readonly random;
    private lastSessionId?;
    constructor(options?: EdithIdeBridgeClientOptions);
    private resolveToken;
    private sessionSegment;
    private computeBackoffMs;
    private request;
    /**
     * Registers an IDE session with `engramd`. While heartbeats stay within the
     * daemon's TTL (30s), the session upgrades from `ObservedHook` to `NativeRpc`.
     */
    registerSession(input: RegisterSessionInput, options?: RequestOptions): Promise<RegisterSessionResponse>;
    /**
     * Refreshes the session's heartbeat timestamp in `engramd`.
     */
    heartbeat(sessionId: string, options?: RequestOptions): Promise<HeartbeatResponse>;
    /**
     * Pushes bounded status, transcript entries, and/or an explicit visual surface update.
     */
    pushEvents(sessionId: string, events: PushEventsInput, options?: RequestOptions): Promise<PushEventsResponse>;
    /**
     * Drains pending authorized commands (`Steer`, `Interrupt`, `SurfaceInteraction`).
     */
    pollCommands(sessionId: string, options?: RequestOptions): Promise<PollCommandsResponse>;
    /**
     * Unregisters the IDE session immediately, degrading it back to `ObservedHook`.
     */
    unregister(sessionId: string, options?: RequestOptions): Promise<UnregisterResponse>;
    /**
     * Polls `/ide/sessions/<id>/commands` until aborted or authentication fails (401/403).
     * Applies exponential backoff on transient failures (e.g. 429/5xx/network errors)
     * and resets backoff immediately after a successful poll.
     */
    startCommandLoop(options: CommandLoopOptions): Promise<void>;
}
