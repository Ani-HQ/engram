import type { TokenRecord } from "./policies";

export type LiveEventKind = "activity" | "workboard" | "memory" | "spheres" | "attention" | "usage";

interface LiveClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
  keepalive: ReturnType<typeof setInterval>;
  closed: boolean;
}

const MAX_CLIENTS_PER_ORG = 16;
const KEEPALIVE_MS = 20_000;
const encoder = new TextEncoder();
const clients = new Map<number, Set<LiveClient>>();

function closeClient(orgId: number, client: LiveClient) {
  if (client.closed) return;
  client.closed = true;
  clearInterval(client.keepalive);
  const group = clients.get(orgId);
  if (group) {
    group.delete(client);
    if (!group.size) clients.delete(orgId);
  }
  try { client.controller.close(); } catch {}
}

/**
 * Broadcasts an invalidation signal to authenticated console tabs pinned to `orgId`.
 * Safe synchronous no-op when no SSE subscribers are connected.
 */
export function publishWorkspaceEvent(
  orgId: number | null | undefined,
  kind: LiveEventKind,
  detail: Record<string, unknown> = {},
): void {
  if (!Number.isSafeInteger(orgId) || (orgId ?? 0) < 1) return;
  const group = clients.get(orgId as number);
  if (!group?.size) return;
  const payload = JSON.stringify({ workspaceId: orgId, kind, ts: Date.now(), ...detail });
  const frame = encoder.encode(`event: update\ndata: ${payload}\n\n`);
  for (const client of [...group]) {
    if (client.closed) {
      group.delete(client);
      continue;
    }
    try {
      client.controller.enqueue(frame);
    } catch {
      closeClient(orgId as number, client);
    }
  }
}

export function liveSubscriberCount(orgId?: number): number {
  if (typeof orgId === "number") return clients.get(orgId)?.size ?? 0;
  let total = 0;
  for (const group of clients.values()) total += group.size;
  return total;
}

/**
 * Authenticated same-origin SSE endpoint (`GET /api/live/stream?workspace=<orgId>`).
 * EventSource cannot set custom headers, so CSRF safety relies on session cookies,
 * strict same-origin `Sec-Fetch-Site` / `Origin` checks, zero CORS headers, and workspace pinning.
 */
export function handleLiveStreamRequest(req: Request, actor: TokenRecord): Response {
  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  if (req.method !== "GET") {
    return Response.json({ error: "Method Not Allowed" }, { status: 405 });
  }

  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const url = new URL(req.url);
  const origin = req.headers.get("origin");
  if (origin && origin !== url.origin) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }

  const requestedWorkspace = url.searchParams.get("workspace");
  if (!requestedWorkspace || requestedWorkspace !== String(actor.orgId)) {
    return Response.json(
      { error: "The selected workspace changed. Please reconnect live updates." },
      { status: 409 },
    );
  }

  const orgId = actor.orgId;
  let activeClient: LiveClient | null = null;
  const onAbort = () => {
    if (activeClient) closeClient(orgId, activeClient);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let group = clients.get(orgId);
      if (!group) {
        group = new Set();
        clients.set(orgId, group);
      }
      while (group.size >= MAX_CLIENTS_PER_ORG) {
        const oldest = group.values().next().value as LiveClient | undefined;
        if (!oldest) break;
        closeClient(orgId, oldest);
      }

      const client: LiveClient = {
        controller,
        closed: false,
        keepalive: setInterval(() => {
          if (client.closed) return;
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            closeClient(orgId, client);
          }
        }, KEEPALIVE_MS),
      };
      (client.keepalive as { unref?: () => void }).unref?.();
      activeClient = client;
      group.add(client);
      req.signal.addEventListener("abort", onAbort, { once: true });

      try {
        controller.enqueue(
          encoder.encode(`: connected\n\nevent: connected\ndata: ${JSON.stringify({ workspaceId: orgId })}\n\n`),
        );
      } catch {
        closeClient(orgId, client);
      }
    },
    cancel() {
      req.signal.removeEventListener("abort", onAbort);
      if (activeClient) closeClient(orgId, activeClient);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no",
    },
  });
}
