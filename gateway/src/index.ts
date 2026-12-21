// engram gateway: stateless MCP-over-HTTP endpoint at /mcp.
// Each POST is authenticated, handled, answered with application/json — no
// server-side session state, so Cloud Run can recycle instances freely.
import { authenticateRequest } from "./auth";
import { brainHealth, ensureBrain, memoryEngineMode, stopBrains } from "./brain";
import { config, databaseSecurity } from "./config";
import { connectorBranding } from "../../shim/branding.js";
import { migrate, closeDatabasePools } from "./db";
import { closeWriteCoordinator } from "./write-coordination";
import { startInsightWorker } from "./insights";
import { verifyWorkerIsolation } from "./worker-preflight";
import {
  insufficientScope,
  isAuthorizationServerPath,
  isProtectedResourcePath,
  corsHeaders,
  oauthEnabled,
  profileFromWellKnownPath,
  protectedResourceMetadata,
  resourceHost,
  unauthorizedResponse,
} from "./oauth";
import { authorizationServerMetadata, handleOauth } from "./oauth-as";
import { parseMcpPath } from "./connection-scopes";
import {
  buildMemorySkillPrompt,
  closeMcpEventStreams,
  handleMcpEventStream,
  listMcpResources,
  readMcpResource,
  subscribeMcpResource,
  unsubscribeMcpResource,
} from "./mcp-events";
import { getOrg, resolveOrg, withOrg } from "./orgs";
import { planWorkspaceCall, runLinkedPlan } from "./linked-workspaces";
import { mcpMethodNotAllowed } from "./mcp-http";
import { applyCanvasMutation, getCanvas, listCanvases, WorkboardError } from "./workboard";
import { hasOauthScope, normalizeToken } from "./policies";
import {
  listTools,
  hasCachedToolDefs,
  ENGINE_FREE_TOOLS,
  callTool,
  negotiateProtocolVersion,
  resolveMcpRouting,
  readClientMeta,
  toolsListCacheHints,
  SERVER_INSTRUCTIONS,
} from "./proxy";
import { handleWeb } from "./web";
import { handleRemoteDevicesApi } from "./remote-devices";
import { processingOrg } from "./privacy";
import { handleSharedContextMcp } from "./shared-context-mcp";
import { isSharedContextSlug } from "./shared-context-read";
import { parseMcpMemoryContext } from "./mcp-request-context";
import { sha256 } from "./hash";
import { observeConnectionClient } from "./connection-client";
import { closeShowcaseStreams } from "./showcase";

if (config.deploymentMode === "hosted" && databaseSecurity.authority !== "runtime") {
  throw new Error("Hosted HTTP requires the restricted runtime database identity");
}

function rpcResult(id: unknown, result: unknown) {
  return Response.json({ jsonrpc: "2.0", id, result });
}
function rpcError(id: unknown, code: number, message: string, status = 200) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
}

const ENGINE_FREE_CALLS = ["record_action", "list_actions", "whoami", "set_identity", "checkpoint_task", "find_tasks", "resume_task", "list_workspaces", "ask_teammate", "get_request"];

async function handleMcp(req: Request, profile: string | null = null): Promise<Response> {
  const token = await authenticateRequest(req, profile);
  if (!token) return unauthorizedResponse(req, "unauthorized", 401, profile);

  let msg: any;
  try {
    msg = await req.json();
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }
  if (Array.isArray(msg)) {
    return rpcError(null, -32600, "Batching not supported", 400);
  }

  // 2026-07-28: protocol version / client identity / capabilities travel in
  // params._meta so a tools/call needs no prior initialize. Older clients omit it.
  const clientMeta = readClientMeta(msg.params);
  const { method, name, conflict } = resolveMcpRouting(req.headers, msg);

  // Notifications and responses get 202 with no body per streamable HTTP spec.
  if (msg.id === undefined || msg.id === null) {
    return new Response(null, { status: 202 });
  }

  // Routing headers that contradict the body are malformed, not a routing hint.
  if (conflict) return rpcError(msg.id, -32600, conflict, 400);

  let memoryContext: import("./mcp-context").McpCallContext = {};
  try { if (method === "tools/call") memoryContext = parseMcpMemoryContext(msg.params?._meta); }
  catch (error) { return rpcError(msg.id, -32602, error instanceof Error ? error.message : "Invalid Engram context metadata.", 400); }
  if (memoryContext.verification && name !== "whoami") return rpcError(msg.id, -32602, "Verification control is available only through whoami.", 400);
  // The bearer is authenticated above. Its digest scopes checks to this exact
  // credential without putting a secret or client-chosen authority in storage.
  memoryContext.credentialKey = sha256(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "");

  const actor = normalizeToken(token);
  if (actor.kind === "oauth" && !hasOauthScope(actor, "memory:read")) {
    return insufficientScope(req, profile);
  }

  const org = await processingOrg(await resolveOrg(actor), actor);

  return withOrg(org, actor, async () => {
    try {
      // Display metadata is best-effort and never changes credential authority.
      await observeConnectionClient(actor, memoryContext.credentialKey!, method, msg.params).catch(() => {});
      const snapshotRead = name === "get_page" && isSharedContextSlug(msg.params?.arguments?.slug);
      // An unavailable memory engine must not hide the tools that never use it.
      let engineAvailable = true;
      if (method === "tools/list" && !hasCachedToolDefs()) { try { await ensureBrain(org); } catch { engineAvailable = false; } }
      // A call aimed at a linked team needs that team's engine, not this one.
      const aimed = method === "tools/call" && msg.params?.arguments && typeof msg.params.arguments === "object" && Object.prototype.hasOwnProperty.call(msg.params.arguments, "workspace");
      if (method === "tools/call" && !aimed && !snapshotRead && !ENGINE_FREE_CALLS.includes(typeof name === "string" ? name : "")) await ensureBrain(org);
      switch (method) {
        case "initialize": {
          const requested = msg.params?.protocolVersion;
          const protocolVersion = negotiateProtocolVersion(requested);
          const serverInfo = connectorBranding(resourceHost(req));
          return rpcResult(msg.id, {
            protocolVersion,
            capabilities: { tools: {}, resources: { subscribe: true, listChanged: false }, prompts: { listChanged: false }, tasks: {} },
            serverInfo,
            ...(protocolVersion === "2026-07-28" ? { _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } } : {}),
            instructions: SERVER_INSTRUCTIONS,
          });
        }
        case "ping":
          return rpcResult(msg.id, {});
        case "prompts/list":
          return rpcResult(msg.id, {
            prompts: [
              {
                name: "engram-memory-skill",
                description: "Compartment taxonomy, anti-client-creep recall, and Workboard handoff rules for Engram.",
                arguments: [
                  { name: "project", description: "Optional current project or repository slug", required: false },
                  { name: "client", description: "Optional current client slug", required: false },
                ],
              },
            ],
          });
        case "prompts/get": {
          const promptName = typeof msg.params?.name === "string" ? msg.params.name.trim() : "";
          if (promptName !== "engram-memory-skill") {
            return rpcError(msg.id, -32602, "Unknown prompt.");
          }
          const promptArgs = msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {};
          const text = await buildMemorySkillPrompt(actor, {
            project: (promptArgs as Record<string, unknown>).project,
            client: (promptArgs as Record<string, unknown>).client,
          });
          return rpcResult(msg.id, {
            description: "Engram compartment taxonomy and anti-client-creep memory skill",
            messages: [{ role: "user", content: { type: "text", text } }],
          });
        }
        case "resources/list":
          return rpcResult(msg.id, await listMcpResources(actor));
        case "resources/read": {
          const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
          if (!uri) return rpcError(msg.id, -32602, "uri is required");
          const read = await readMcpResource(actor, uri);
          if ("error" in read) return rpcError(msg.id, -32002, read.error);
          return rpcResult(msg.id, read);
        }
        case "resources/subscribe": {
          const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
          const sub = subscribeMcpResource(memoryContext.credentialKey!, actor.orgId, uri);
          if (!sub.ok) return rpcError(msg.id, -32602, sub.error ?? "invalid subscription");
          return rpcResult(msg.id, {});
        }
        case "resources/unsubscribe": {
          const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
          unsubscribeMcpResource(memoryContext.credentialKey!, actor.orgId, uri);
          return rpcResult(msg.id, {});
        }
        case "tasks/list": {
          const canvases = await listCanvases(actor, {
            status: typeof msg.params?.status === "string" ? msg.params.status : undefined,
            sphere: typeof msg.params?.sphere === "string" ? msg.params.sphere : undefined,
            signal: typeof msg.params?.signal === "string" ? msg.params.signal : undefined,
            limit: typeof msg.params?.limit === "number" ? msg.params.limit : 20,
          });
          return rpcResult(msg.id, {
            tasks: canvases.map(c => ({
              taskId: c.id,
              linkedContinuationTaskId: c.taskId,
              title: c.title,
              status: c.status === "open" ? "working" : "completed",
              statusMessage: c.crdtState.next.branches[0]?.value ?? "",
              sphere: c.sphere,
              signals: c.crdtState.signals,
              hasConflicts: c.conflicts.length > 0,
              lastUpdatedAt: c.updatedAt,
            })),
          });
        }
        case "tasks/get": {
          const taskId = typeof msg.params?.taskId === "string" ? msg.params.taskId.trim() : "";
          if (!taskId) return rpcError(msg.id, -32602, "taskId is required");
          try {
            const canvas = await getCanvas(actor, taskId);
            if (!canvas) return rpcError(msg.id, -32002, "Task not found.");
            return rpcResult(msg.id, {
              taskId: canvas.id,
              status: canvas.status === "open" ? "working" : "completed",
              title: canvas.title,
              sphere: canvas.sphere,
              canvas,
            });
          } catch (error) {
            if (error instanceof WorkboardError) return rpcError(msg.id, -32002, error.message);
            throw error;
          }
        }
        case "tasks/cancel": {
          const taskId = typeof msg.params?.taskId === "string" ? msg.params.taskId.trim() : "";
          if (!taskId) return rpcError(msg.id, -32602, "taskId is required");
          try {
            const updated = await applyCanvasMutation(actor, {
              canvasId: taskId,
              requestId: `cancel_${taskId}_${Date.now()}`,
              status: "closed",
            });
            return rpcResult(msg.id, { taskId: updated.canvas.id, status: "cancelled" });
          } catch (error) {
            if (error instanceof WorkboardError) {
              return rpcError(msg.id, error.status === 403 ? -32001 : -32002, error.message);
            }
            throw error;
          }
        }
        case "tools/list":
          return rpcResult(msg.id, {
            ...await (async () => {
              const tools = await listTools(actor, { engineAvailable });
              // A degraded list must not be cached as the full surface.
              return { tools, ...(tools.length && engineAvailable && tools !== ENGINE_FREE_TOOLS() ? toolsListCacheHints(actor, clientMeta.protocolVersion) : {}) };
            })(),
          });
        case "tools/call": {
          const args = msg.params?.arguments ?? {};
          if (typeof name !== "string") return rpcError(msg.id, -32602, "missing tool name");
          const plan = await planWorkspaceCall(org, actor, name, args ?? {});
          if (plan.kind === "error") return rpcResult(msg.id, plan.result);
          if (plan.kind === "home") {
            if (args && typeof args === "object" && Object.prototype.hasOwnProperty.call(args, "workspace") && !snapshotRead && !ENGINE_FREE_CALLS.includes(name)) await ensureBrain(org);
            return rpcResult(msg.id, await callTool(actor, name, plan.args, memoryContext));
          }
          const needsEngine = !ENGINE_FREE_CALLS.includes(name) && !(name === "get_page" && isSharedContextSlug(plan.args.slug));
          return rpcResult(msg.id, await runLinkedPlan(plan, actor, org, memoryContext.maxBytes, {
            getOrg: id => getOrg(id),
            runHome: async (homeArgs, maxBytes) => {
              if (needsEngine) await ensureBrain(org);
              return callTool(actor, name, homeArgs, { ...memoryContext, maxBytes, verification: undefined });
            },
            run: async (target, linked, linkedArgs, maxBytes) => {
              const scoped = await processingOrg(target, linked);
              return withOrg(scoped, linked, async () => {
                if (needsEngine) await ensureBrain(scoped);
                return callTool(linked, name, linkedArgs, { ...memoryContext, maxBytes, verification: undefined });
              });
            },
          }));
        }
        default:
          return rpcError(msg.id, -32601, `Method not found: ${method}`);
      }
    } catch (e) {
      console.error("[mcp] request failed");
      return rpcError(msg.id, -32603, "Memory is temporarily unavailable. Please retry.");
    }
  });
}

async function wellKnown(req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  const cors = corsHeaders();
  if (req.method === "OPTIONS" && (isProtectedResourcePath(url.pathname) || isAuthorizationServerPath(url.pathname))) {
    return new Response(null, { status: 204, headers: cors });
  }
  if (isProtectedResourcePath(url.pathname)) {
    const profile = profileFromWellKnownPath(url.pathname);
    return Response.json(protectedResourceMetadata(resourceHost(req), profile), { headers: cors });
  }
  if (isAuthorizationServerPath(url.pathname)) {
    if (!oauthEnabled()) return new Response("Not Found", { status: 404, headers: cors });
    return Response.json(authorizationServerMetadata(resourceHost(req)), { headers: cors });
  }
  return null;
}

console.error("[engram] migrating gateway db...");
if (memoryEngineMode() === "gbrain") await verifyWorkerIsolation();
await migrate();
console.error(memoryEngineMode() === "native"
  ? "[engram] native bi-temporal graph memory engine ready"
  : "[engram] brains start on first use");

const insights = startInsightWorker();
const server = Bun.serve({
  port: config.port,
  idleTimeout: 120,
  maxRequestBodySize: 1024 * 1024,
  error() { console.error("[http] request failed"); return Response.json({error:"Temporarily unavailable"},{status:503}); },
  async fetch(req) {
    const url = new URL(req.url);
    const metadata = await wellKnown(req);
    if (metadata) return metadata;
    const oauth = await handleOauth(req, url);
    if (oauth) return oauth;
    // /health, not /healthz: Google's frontend reserves /healthz on run.app
    // domains and answers 404 before the request reaches the container.
    if (url.pathname === "/health" || url.pathname === "/healthz") {
      return Response.json({
        status: "ok",
        brain: await brainHealth(),
        oauth: oauthEnabled(),
      });
    }
    if (url.pathname === "/mcp/shared") return handleSharedContextMcp(req);
    const mcpRoute = parseMcpPath(url.pathname);
    if (mcpRoute.invalidProfile) return new Response("Not Found", { status: 404 });
    if (mcpRoute.isMcp) {
      if (req.method === "POST") return handleMcp(req, mcpRoute.profile);
      if (req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/event-stream")) {
        const token = await authenticateRequest(req, mcpRoute.profile);
        if (!token) return unauthorizedResponse(req, "unauthorized", 401, mcpRoute.profile);
        const actor = normalizeToken(token);
        if (actor.kind === "oauth" && !hasOauthScope(actor, "memory:read")) {
          return insufficientScope(req, mcpRoute.profile);
        }
        const credentialKey = sha256(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "");
        return handleMcpEventStream(req, actor, credentialKey);
      }
      // Browsers get a short connector hint; non-SSE probes still see 405.
      return mcpMethodNotAllowed(req);
    }
    if (url.pathname.startsWith("/api/remote/")) return handleRemoteDevicesApi(req);
    return handleWeb(req);
  },
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => process.exit(0),8500);
  deadline.unref?.();
  const draining = server.stop();
  await Promise.race([draining,new Promise(resolve => setTimeout(resolve,1000))]);
  await server.stop(true);
  closeShowcaseStreams();
  closeMcpEventStreams();
  await Promise.allSettled([insights.close(), stopBrains()]);
  await closeWriteCoordinator();
  await closeDatabasePools();
  clearTimeout(deadline);
}
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
console.error(`[engram] listening on :${config.port}`);
