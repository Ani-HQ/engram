import * as crypto from "node:crypto";
import * as path from "node:path";
import {
  BridgeAuthError,
  BridgeHttpError,
  DEFAULT_COMMAND_INTERVAL_MS,
  EdithIdeBridgeClient,
  type BridgeCommand,
  type EdithIdeBridgeClientOptions,
  type IdeKind,
  type IdeSessionStatus,
} from "../../src/index.ts";

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
export const DEFAULT_CAPABILITIES = ["transcript", "surface", "steer", "interrupt"] as const;
export const DEFAULT_READ_ONLY_CAPABILITIES = ["transcript", "surface"] as const;
const VALID_SESSION_STATUSES = new Set<IdeSessionStatus>([
  "working",
  "running",
  "waiting",
  "idle",
  "blocked",
  "error",
  "failed",
  "completed",
]);

export interface Disposable {
  dispose(): void;
}

export interface WorkspaceFolderLike {
  readonly name: string;
  readonly uri: { readonly fsPath: string };
}

export interface ConfigurationLike {
  get<T>(section: string, defaultValue?: T): T | undefined;
}

export interface ExtensionContextLike {
  readonly subscriptions: Disposable[];
}

export interface ExtensionHostApi {
  readonly env: { readonly appName: string };
  readonly workspace: {
    readonly workspaceFolders?: readonly WorkspaceFolderLike[];
    getConfiguration(section: string): ConfigurationLike;
  };
  readonly commands: {
    registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable;
  };
  readonly window: {
    showInformationMessage(message: string): unknown;
    showWarningMessage(message: string): unknown;
  };
}

export interface BridgeAdapterOptions {
  client?: EdithIdeBridgeClient;
  onCommand?: (command: BridgeCommand) => void | Promise<void>;
  onError?: (error: unknown) => void;
  sessionId?: string;
  capabilities?: string[];
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
}

/**
 * Maps an editor host `appName` to the `engramd` IDE bridge allowlist.
 */
export function detectIdeKind(appName: string): IdeKind {
  const normalized = appName.trim().toLowerCase();
  if (normalized.includes("antigravity")) return "antigravity";
  if (normalized.includes("cursor")) return "cursor";
  if (normalized.includes("windsurf")) return "windsurf";
  return "vscode";
}

function buildClientOptions(config: ConfigurationLike): EdithIdeBridgeClientOptions {
  const socketPath = config.get<string>("socketPath", "")?.trim();
  const baseUrl = config.get<string>("baseUrl", "")?.trim();
  const tokenPath = config.get<string>("tokenPath", "")?.trim();

  const opts: EdithIdeBridgeClientOptions = {};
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

function resolveIdeKind(config: ConfigurationLike, appName: string): IdeKind {
  const configured = config.get<string>("ide", "auto")?.trim().toLowerCase();
  if (
    configured === "antigravity" ||
    configured === "cursor" ||
    configured === "vscode" ||
    configured === "windsurf"
  ) {
    return configured;
  }
  return detectIdeKind(appName);
}

function deriveSessionInfo(api: ExtensionHostApi, customSessionId?: string) {
  const folder = api.workspace.workspaceFolders?.[0];
  const cwd = folder?.uri.fsPath || process.cwd();
  const repo = folder?.name || path.basename(cwd) || "workspace";
  const sessionId =
    customSessionId?.trim() ||
    `${repo.replace(/[^a-zA-Z0-9._-]/g, "-")}-${crypto.randomUUID().slice(0, 8)}`;
  const title = folder ? `${repo} (${api.env.appName})` : api.env.appName;
  return { sessionId, repo, cwd, title };
}

/**
 * Minimal, shell-free adapter connecting an extension host (VS Code, Cursor,
 * Antigravity, or Windsurf) to `engramd`'s Universal IDE Bridge.
 *
 * Inbound commands are forwarded to `onCommand` only — this scaffold never
 * spawns a shell or executes untrusted command strings.
 */
export class IdeBridgeExtensionAdapter implements Disposable {
  private readonly api: ExtensionHostApi;
  private readonly options: BridgeAdapterOptions;
  private client?: EdithIdeBridgeClient;
  private sessionId?: string;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private loopAbort?: AbortController;
  private loopPromise?: Promise<void>;
  private connected = false;
  private reconnecting = false;

  constructor(api: ExtensionHostApi, options: BridgeAdapterOptions = {}) {
    this.api = api;
    this.options = options;
  }

  get activeSessionId(): string | undefined {
    return this.sessionId;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  async connect(): Promise<string> {
    if (this.connected && this.sessionId) {
      return this.sessionId;
    }

    const config = this.api.workspace.getConfiguration("edithBridge");
    const ide = resolveIdeKind(config, this.api.env.appName);
    const client = this.options.client ?? new EdithIdeBridgeClient(buildClientOptions(config));
    const { sessionId, repo, cwd, title } = deriveSessionInfo(this.api, this.options.sessionId);

    const configuredHeartbeat = config.get<number>(
      "heartbeatIntervalMs",
      DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
    const configuredPoll = config.get<number>("pollIntervalMs", DEFAULT_COMMAND_INTERVAL_MS);
    const heartbeatIntervalMs =
      this.options.heartbeatIntervalMs ??
      (configuredHeartbeat && configuredHeartbeat > 0
        ? Math.min(configuredHeartbeat, 25_000)
        : DEFAULT_HEARTBEAT_INTERVAL_MS);
    const pollIntervalMs =
      this.options.pollIntervalMs ??
      (configuredPoll && configuredPoll > 0 ? configuredPoll : DEFAULT_COMMAND_INTERVAL_MS);

    const defaultCaps = this.options.onCommand
      ? DEFAULT_CAPABILITIES
      : DEFAULT_READ_ONLY_CAPABILITIES;
    const registered = await client.registerSession({
      ide,
      sessionId,
      repo,
      cwd,
      title,
      capabilities: this.options.capabilities ?? [...defaultCaps],
    });

    this.client = client;
    this.sessionId = registered.sessionId || sessionId;
    this.connected = true;

    const handleMissingSession = async () => {
      if (this.reconnecting) return;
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
      if (!this.connected || !this.client || !this.sessionId) return;
      void this.client.heartbeat(this.sessionId).catch((err) => {
        this.options.onError?.(err);
        if (err instanceof BridgeAuthError) {
          this.api.window.showWarningMessage(
            "Edith Bridge authentication failed; session disconnected.",
          );
          void this.disconnect();
        } else if (err instanceof BridgeHttpError && err.status === 404) {
          void handleMissingSession();
        }
      });
    }, heartbeatIntervalMs);

    if (typeof this.heartbeatTimer.unref === "function") {
      this.heartbeatTimer.unref();
    }

    if (this.options.onCommand) {
      const handler = this.options.onCommand;
      const controller = new AbortController();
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
            this.api.window.showWarningMessage(
              "Edith Bridge authentication failed; polling stopped.",
            );
            void this.disconnect();
          } else if (err instanceof BridgeHttpError && err.status === 404) {
            void handleMissingSession();
          }
        },
      });
    }

    this.api.window.showInformationMessage(`Edith Bridge connected (${this.sessionId}).`);
    return this.sessionId;
  }

  async pushStatus(status: IdeSessionStatus): Promise<void> {
    if (!this.connected || !this.client || !this.sessionId) {
      throw new Error("Edith Bridge is not connected");
    }
    await this.client.pushEvents(this.sessionId, { status });
  }

  async disconnect(): Promise<void> {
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

  dispose(): void {
    void this.disconnect();
  }
}

let activeAdapter: IdeBridgeExtensionAdapter | undefined;

/**
 * Standard VS Code / Cursor / Antigravity extension activation entrypoint.
 * Accepts an explicit `hostApi` for testing or falls back to the host's
 * global `vscode` runtime module.
 */
export async function activate(
  context: ExtensionContextLike,
  hostApi?: ExtensionHostApi,
  adapterOptions: BridgeAdapterOptions = {},
): Promise<IdeBridgeExtensionAdapter> {
  const api = hostApi ?? (await loadVscodeApi());
  const adapter = new IdeBridgeExtensionAdapter(api, adapterOptions);
  activeAdapter = adapter;

  context.subscriptions.push(
    adapter,
    api.commands.registerCommand("edithBridge.connect", () => adapter.connect()),
    api.commands.registerCommand("edithBridge.disconnect", () => adapter.disconnect()),
    api.commands.registerCommand("edithBridge.pushStatus", (status?: unknown) => {
      const normalized =
        typeof status === "string" && VALID_SESSION_STATUSES.has(status as IdeSessionStatus)
          ? (status as IdeSessionStatus)
          : "running";
      return adapter.pushStatus(normalized);
    }),
  );

  const autoConnect = api.workspace.getConfiguration("edithBridge").get<boolean>("autoConnect", true);
  if (autoConnect) {
    try {
      await adapter.connect();
    } catch (err) {
      adapterOptions.onError?.(err);
      api.window.showWarningMessage(
        `Edith Bridge could not connect automatically: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return adapter;
}

export async function deactivate(): Promise<void> {
  const adapter = activeAdapter;
  activeAdapter = undefined;
  if (adapter) {
    await adapter.disconnect();
  }
}

async function loadVscodeApi(): Promise<ExtensionHostApi> {
  const moduleName = "vscode";
  const mod = (await import(moduleName)) as ExtensionHostApi;
  return mod;
}
