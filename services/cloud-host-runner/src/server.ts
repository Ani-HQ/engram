import { createHash, timingSafeEqual } from "node:crypto";
import {
  CloudRunApiError,
  DEFAULT_REGION,
  createCloudRunClient,
  parseAllowedRegions,
  validateHostId,
  validateIdleTimeoutSec,
  validateLabel,
  validateOrgId,
  validateRegion,
  validateRepoUrl,
  type CloudRunClient,
} from "./cloudrun-api";

const RESPONSE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const MAX_BODY_BYTES = 16_384;

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: RESPONSE_HEADERS });

export interface RunnerServerOptions {
  runnerToken?: string;
  region?: string;
  allowedRegions?: readonly string[];
  client: CloudRunClient;
}

function normalizeConfiguredToken(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "unset") return null;
  return trimmed;
}

function digestToken(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyBearerAuth(request: Request, configuredToken: string | null): Response | null {
  if (!configuredToken) {
    return json({ error: "Runner authentication is not configured" }, 503);
  }
  const header = request.headers.get("authorization");
  if (!header || !header.startsWith("Bearer ")) {
    return json({ error: "Unauthorized" }, 401);
  }
  const presented = header.slice("Bearer ".length).trim();
  if (!presented) {
    return json({ error: "Unauthorized" }, 401);
  }
  const expectedDigest = digestToken(configuredToken);
  const presentedDigest = digestToken(presented);
  if (!timingSafeEqual(expectedDigest, presentedDigest)) {
    return json({ error: "Unauthorized" }, 401);
  }
  return null;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const parsedLen = Number(contentLength);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > MAX_BODY_BYTES) {
      throw new CloudRunApiError("Request body is too large", 413);
    }
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    throw new CloudRunApiError("Request body is too large", 413);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CloudRunApiError("Invalid JSON body", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CloudRunApiError("JSON body must be an object", 400);
  }
  return parsed as Record<string, unknown>;
}

export function createRunnerHandler(options: RunnerServerOptions): (request: Request) => Promise<Response> {
  const allowedRegions = options.allowedRegions ?? parseAllowedRegions();
  const defaultRegion = (options.region ?? process.env.CLOUD_RUN_REGION ?? process.env.REGION ?? DEFAULT_REGION).trim().toLowerCase();

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    if (pathname === "/health") {
      if (method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }
      return json({
        ok: true,
        provider: "cloudrun",
        region: defaultRegion,
      });
    }

    const configuredToken = normalizeConfiguredToken(
      options.runnerToken !== undefined ? options.runnerToken : process.env.ENGRAM_CLOUD_HOST_RUNNER_TOKEN,
    );
    const authError = verifyBearerAuth(request, configuredToken);
    if (authError) return authError;

    try {
      if (pathname === "/hosts") {
        if (method !== "POST") {
          return json({ error: "Method not allowed" }, 405);
        }
        const body = await readJsonObject(request);
        const id = validateHostId(body.id);
        const orgId = validateOrgId(body.orgId);
        const label = validateLabel(body.label);
        if (body.provider !== "cloudrun") {
          throw new CloudRunApiError("Unsupported provider", 400);
        }
        const region = validateRegion(body.region, allowedRegions, defaultRegion);
        const repoUrl = validateRepoUrl(body.repoUrl);
        const idleTimeoutSec = validateIdleTimeoutSec(body.idleTimeoutSec);
        const created = await options.client.createHost({
          id,
          orgId,
          label,
          provider: "cloudrun",
          region,
          repoUrl,
          idleTimeoutSec,
        });
        return json(
          {
            ok: true,
            status: created.status,
            relayHostId: created.relayHostId,
          },
          201,
        );
      }

      const powerMatch = pathname.match(/^\/hosts\/([^/]+)\/(wake|sleep)$/);
      if (powerMatch) {
        if (method !== "POST") {
          return json({ error: "Method not allowed" }, 405);
        }
        let rawId: string;
        try {
          rawId = decodeURIComponent(powerMatch[1]);
        } catch {
          throw new CloudRunApiError("Invalid host id encoding", 400);
        }
        const id = validateHostId(rawId);
        const action = powerMatch[2] as "wake" | "sleep";
        const region = validateRegion(url.searchParams.get("region") ?? undefined, allowedRegions, defaultRegion);
        const status = await options.client.setHostMinInstances(
          id,
          region,
          action === "wake" ? 1 : 0,
        );
        return json({ ok: true, status });
      }

      const hostMatch = pathname.match(/^\/hosts\/([^/]+)$/);
      if (hostMatch) {
        if (method !== "DELETE") {
          return json({ error: "Method not allowed" }, 405);
        }
        let rawId: string;
        try {
          rawId = decodeURIComponent(hostMatch[1]);
        } catch {
          throw new CloudRunApiError("Invalid host id encoding", 400);
        }
        const id = validateHostId(rawId);
        const region = validateRegion(url.searchParams.get("region") ?? undefined, allowedRegions, defaultRegion);
        await options.client.deleteHost(id, region);
        return json({ ok: true, deleted: true });
      }

      return json({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof CloudRunApiError) {
        return json({ ok: false, error: error.message }, error.status);
      }
      return json({ ok: false, error: "Internal server error" }, 500);
    }
  };
}

if (import.meta.main) {
  const projectId = (process.env.GCP_PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT ?? "").trim();
  const region = (process.env.CLOUD_RUN_REGION ?? process.env.REGION ?? DEFAULT_REGION).trim().toLowerCase();
  const allowedRegions = parseAllowedRegions(process.env.ALLOWED_REGIONS);
  const hostImage = (
    process.env.EDITH_HOST_IMAGE ?? (projectId ? `gcr.io/${projectId}/edith-host:latest` : "")
  ).trim();
  const relayUrl = process.env.ENGRAMD_RELAY_URL?.trim();
  const hostServiceAccount = process.env.EDITH_HOST_SERVICE_ACCOUNT?.trim();
  const rawPort = Number(process.env.PORT ?? "8080");
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 8080;

  const client = createCloudRunClient({
    projectId,
    hostImage,
    relayUrl,
    hostServiceAccount,
  });

  const handler = createRunnerHandler({
    region,
    allowedRegions,
    client,
  });

  const server = Bun.serve({
    hostname: "0.0.0.0",
    port,
    fetch: handler,
  });

  console.log(
    JSON.stringify({
      msg: "edith-cloud-runner listening",
      port: server.port,
      region,
      allowedRegions,
    }),
  );
}
