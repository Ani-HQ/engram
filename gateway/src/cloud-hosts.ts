import { randomBytes } from "node:crypto";
import type postgres from "postgres";
import { canDelete, isHuman, type TokenRecord } from "./policies";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const INVALID_TEXT = /[\p{Cc}\p{Cs}]/u;
const REGION_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
const HOST_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const RUNNER_TIMEOUT_MS = 8000;

export const ALLOWED_CLOUDRUN_REGIONS = [
  "us-central1",
  "us-east1",
  "us-west1",
  "europe-west1",
  "asia-southeast1",
  "asia-northeast1",
] as const;
const ALLOWED_CLOUDRUN_REGION_SET = new Set<string>(ALLOWED_CLOUDRUN_REGIONS);

export const MAX_ACTIVE_CLOUDRUN_HOSTS_PER_ORG = 3;
export const DEFAULT_HOST_REGION = "us-central1";
export const DEFAULT_IDLE_TIMEOUT_SEC = 1800;
export const MIN_IDLE_TIMEOUT_SEC = 300;
export const MAX_IDLE_TIMEOUT_SEC = 86400;

export type CloudHostProvider = "cloudrun" | "ssh_host" | "mac" | "linux";
export type CloudHostStatus = "provisioning" | "running" | "sleeping" | "stopped" | "error";
export type ProvisioningMode = "runner" | "manual_docker" | "manual_ssh";

const VALID_PROVIDERS = new Set<CloudHostProvider>(["cloudrun", "ssh_host", "mac", "linux"]);
const VALID_STATUSES = new Set<CloudHostStatus>(["provisioning", "running", "sleeping", "stopped", "error"]);

const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: HEADERS });

export class CloudHostError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface BootstrapInstructions {
  mode: "manual_docker" | "manual_ssh";
  summary: string;
  commands: string[];
  docsPath: string;
}

export interface CloudHostContext {
  db: postgres.Sql;
  actor: TokenRecord;
  orgPolicies: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}

function isPrivateOrReservedIpv4(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6(raw: string): number[] | null {
  const lower = raw.toLowerCase();
  if (lower.includes("%")) return null;
  // Convert trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit hextets.
  const v4Match = lower.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  let addr = lower;
  if (v4Match) {
    const o = [Number(v4Match[2]), Number(v4Match[3]), Number(v4Match[4]), Number(v4Match[5])];
    if (o.some(n => n > 255)) return null;
    addr = `${v4Match[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const parts = addr.split("::");
  if (parts.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      nums.push(parseInt(tok, 16));
    }
    return nums;
  };
  const left = parseSide(parts[0] ?? "");
  if (!left) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(parts[1] ?? "");
  if (!right || left.length + right.length >= 8) return null;
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

function isPrivateOrReservedIpv6(raw: string): boolean {
  const groups = expandIpv6(raw);
  if (!groups) return true;
  const allZeroPrefix = groups.slice(0, 7).every(g => g === 0);
  if (allZeroPrefix && (groups[7] === 0 || groups[7] === 1)) return true; // :: or ::1
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  // ::/96 IPv4-compatible (deprecated) and ::ffff:0:0/96 IPv4-mapped
  const isV4Compat = groups.slice(0, 6).every(g => g === 0);
  const isV4Mapped = groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff;
  if (isV4Compat || isV4Mapped) {
    const a = groups[6] >> 8;
    const b = groups[6] & 0xff;
    const c = groups[7] >> 8;
    const d = groups[7] & 0xff;
    return isPrivateOrReservedIpv4(a, b, c, d);
  }
  // 64:ff9b::/96 NAT64 well-known prefix
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every(g => g === 0)) {
    const a = groups[6] >> 8;
    const b = groups[6] & 0xff;
    const c = groups[7] >> 8;
    const d = groups[7] & 0xff;
    return isPrivateOrReservedIpv4(a, b, c, d);
  }
  // 2002::/16 6to4 prefix (encapsulates IPv4 in groups[1..2])
  if (groups[0] === 0x2002) {
    const a = groups[1] >> 8;
    const b = groups[1] & 0xff;
    const c = groups[2] >> 8;
    const d = groups[2] & 0xff;
    return isPrivateOrReservedIpv4(a, b, c, d);
  }
  if ((groups[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

export function validateHostLabel(value: unknown): string {
  if (typeof value !== "string" || INVALID_TEXT.test(value)) {
    throw new CloudHostError("Invalid label", 400);
  }
  const trimmed = value.trim();
  const len = Array.from(trimmed).length;
  if (len < 1 || len > 80) {
    throw new CloudHostError("Label must be between 1 and 80 characters", 400);
  }
  return trimmed;
}

export function validateHostProvider(value: unknown): CloudHostProvider {
  if (typeof value !== "string" || !VALID_PROVIDERS.has(value as CloudHostProvider)) {
    throw new CloudHostError("Invalid provider", 400);
  }
  return value as CloudHostProvider;
}

export function validateHostRegion(value: unknown): string {
  if (value === undefined || value === null || value === "") return DEFAULT_HOST_REGION;
  if (typeof value !== "string" || INVALID_TEXT.test(value)) {
    throw new CloudHostError("Invalid region", 400);
  }
  const normalized = value.trim().toLowerCase();
  if (!REGION_PATTERN.test(normalized)) {
    throw new CloudHostError("Invalid region", 400);
  }
  return normalized;
}

export function validateIdleTimeoutSec(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_IDLE_TIMEOUT_SEC;
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_IDLE_TIMEOUT_SEC || value > MAX_IDLE_TIMEOUT_SEC) {
    throw new CloudHostError(`idleTimeoutSec must be an integer between ${MIN_IDLE_TIMEOUT_SEC} and ${MAX_IDLE_TIMEOUT_SEC}`, 400);
  }
  return value;
}

export function validateHostRepoUrl(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || INVALID_TEXT.test(value)) {
    throw new CloudHostError("Invalid repoUrl", 400);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048) {
    throw new CloudHostError("repoUrl is too long", 400);
  }
  if (!/^https:\/\//i.test(trimmed)) {
    throw new CloudHostError("repoUrl must use https://", 400);
  }
  const authority = trimmed.slice("https://".length).split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("@")) {
    throw new CloudHostError("repoUrl must not contain embedded credentials", 400);
  }
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.protocol !== "https:") {
    throw new CloudHostError("repoUrl must be a valid https:// URL", 400);
  }
  if (parsed.username || parsed.password) {
    throw new CloudHostError("repoUrl must not contain embedded credentials", 400);
  }
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.replace(/\.+$/, "");
  if (!host) {
    throw new CloudHostError("Invalid repoUrl hostname", 400);
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    if (isPrivateOrReservedIpv6(host.slice(1, -1))) {
      throw new CloudHostError("repoUrl host cannot be a loopback, private, or link-local address", 400);
    }
    return parsed.toString();
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new CloudHostError("repoUrl host cannot be a local or internal domain", 400);
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    if (isPrivateOrReservedIpv4(Number(ipv4Match[1]), Number(ipv4Match[2]), Number(ipv4Match[3]), Number(ipv4Match[4]))) {
      throw new CloudHostError("repoUrl host cannot be a loopback, private, or link-local address", 400);
    }
    return parsed.toString();
  }
  if (!host.includes(".")) {
    throw new CloudHostError("repoUrl must use a fully qualified public hostname", 400);
  }
  return parsed.toString();
}

export function getConfiguredRunnerUrl(raw: string | undefined = process.env.ENGRAM_CLOUD_HOST_RUNNER_URL): string | null {
  if (!raw || INVALID_TEXT.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "unset") return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function shellDoubleQuoteSafe(value: string): string {
  return value.replace(/[\\"`$]/g, "\\$&");
}

function containerSafeSlug(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return (slug || "host").slice(0, 32);
}

export function buildManualBootstrapInstructions(
  provider: CloudHostProvider,
  options: { id: string; label: string; region?: string; repoUrl?: string | null },
): BootstrapInstructions {
  const safeLabel = shellDoubleQuoteSafe(options.label);
  const safeId = containerSafeSlug(options.id);
  if (provider === "cloudrun") {
    return {
      mode: "manual_docker",
      summary: "No cloud host runner is configured. Build and run Dockerfile.host manually, then pair it over the relay.",
      commands: [
        "docker build -f Dockerfile.host -t edith-host .",
        `docker run -d --name edith-host-${safeId} --restart unless-stopped -v edith-host-data-${safeId}:/home/edith/.local/share/engram -e EDITH_HOST_KIND=cloud -e ENGRAMD_RELAY_URL="wss://your-relay-host/ws" edith-host`,
        `docker exec -it edith-host-${safeId} engramd pair --label "${safeLabel}" --qr-ascii`,
      ],
      docsPath: "docs/DISTRIBUTION.md",
    };
  }
  const hostKind = provider === "mac" ? "mac" : "linux";
  return {
    mode: "manual_ssh",
    summary: "Run scripts/edith-host-add.sh on your Mac to probe the remote host and pair it over the relay.",
    commands: [
      `./scripts/edith-host-add.sh user@your-host --label "${safeLabel}"`,
      `EDITH_HOST_KIND=${hostKind} ENGRAMD_USE_FILE_VAULT=1 engramd host-serve --port 41937 --health-port 41938`,
      `ENGRAMD_RELAY_URL="wss://your-relay-host/ws" engramd pair --label "${safeLabel}" --qr-ascii`,
    ],
    docsPath: "docs/DISTRIBUTION.md",
  };
}

function formatInstructionsText(bootstrap: BootstrapInstructions): string {
  return bootstrap.commands.join("\n");
}

export function displayHost(row: postgres.Row, actorEmail?: string | null, runnerConfigured = false) {
  const provider = String(row.provider) as CloudHostProvider;
  const rawStatus = String(row.status) as CloudHostStatus;
  const status: CloudHostStatus = !runnerConfigured && provider === "cloudrun" && rawStatus === "running"
    ? "stopped"
    : rawStatus;
  const isManual = provider !== "cloudrun" || (!runnerConfigured && status === "stopped");
  const bootstrap = isManual
    ? buildManualBootstrapInstructions(provider, {
        id: String(row.id),
        label: String(row.label),
        region: String(row.region),
        repoUrl: row.repo_url == null ? null : String(row.repo_url),
      })
    : undefined;
  return {
    id: String(row.id),
    label: String(row.label),
    provider,
    region: String(row.region),
    status,
    relayHostId: row.relay_host_id == null ? null : String(row.relay_host_id),
    repoUrl: row.repo_url == null ? null : String(row.repo_url),
    idleTimeoutSec: Number(row.idle_timeout_sec),
    lastActiveAt: row.last_active_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    terminatedAt: row.terminated_at ?? null,
    ...(bootstrap ? { provisioningMode: bootstrap.mode, instructions: formatInstructionsText(bootstrap), bootstrap } : {}),
    ...(actorEmail ? { isMine: row.owner_email === actorEmail } : {}),
  };
}

interface RunnerCallResult {
  ok: boolean;
  status?: CloudHostStatus;
  relayHostId?: string | null;
  error?: string;
}

async function callRunner(
  runnerUrl: string,
  path: string,
  method: "POST" | "DELETE",
  body: Record<string, unknown> | undefined,
  fetchImpl: typeof fetch,
): Promise<RunnerCallResult> {
  const token = process.env.ENGRAM_CLOUD_HOST_RUNNER_TOKEN?.trim();
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token && token !== "unset") headers.Authorization = `Bearer ${token}`;
  try {
    const response = await fetchImpl(`${runnerUrl}${path}`, {
      method,
      redirect: "error",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(RUNNER_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, error: `Runner returned HTTP ${response.status}` };
    }
    if (method === "DELETE") {
      await response.body?.cancel?.().catch(() => {});
      return { ok: true };
    }
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    const rawStatus = payload && typeof payload.status === "string" ? payload.status : null;
    const status = rawStatus && VALID_STATUSES.has(rawStatus as CloudHostStatus)
      ? (rawStatus as CloudHostStatus)
      : undefined;
    const rawRelayId = payload && typeof payload.relayHostId === "string" && payload.relayHostId.trim() && !INVALID_TEXT.test(payload.relayHostId)
      ? payload.relayHostId.trim().slice(0, 256)
      : undefined;
    return { ok: true, status, relayHostId: rawRelayId };
  } catch {
    return { ok: false, error: "Cloud host runner is unreachable" };
  }
}

export async function listCloudHosts(ctx: CloudHostContext): Promise<Response> {
  const { db, actor } = ctx;
  if (!isHuman(actor) || !actor.email) return reply({ error: "forbidden" }, 403);
  const runnerConfigured = getConfiguredRunnerUrl() !== null;
  const hostRows = actor.role === "owner"
    ? await db`SELECT id, owner_email, label, provider, region, status, relay_host_id, repo_url,
          idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at
        FROM cloud_hosts
        WHERE org_id = ${actor.orgId} AND terminated_at IS NULL
        ORDER BY created_at DESC, id`
    : await db`SELECT id, owner_email, label, provider, region, status, relay_host_id, repo_url,
          idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at
        FROM cloud_hosts
        WHERE org_id = ${actor.orgId} AND owner_email = ${actor.email} AND terminated_at IS NULL
        ORDER BY created_at DESC, id`;
  const pairedRows = actor.role === "owner"
    ? await db`SELECT host_id, count(*) AS device_count, max(last_seen_at) AS last_seen_at, max(created_at) AS last_paired_at
        FROM remote_paired_devices
        WHERE org_id = ${actor.orgId} AND revoked_at IS NULL
        GROUP BY host_id
        ORDER BY last_paired_at DESC, host_id`
    : await db`SELECT host_id, count(*) AS device_count, max(last_seen_at) AS last_seen_at, max(created_at) AS last_paired_at
        FROM remote_paired_devices
        WHERE org_id = ${actor.orgId} AND user_email = ${actor.email} AND revoked_at IS NULL
        GROUP BY host_id
        ORDER BY last_paired_at DESC, host_id`;

  return reply({
    ok: true,
    runnerConfigured,
    hosts: hostRows.map(row => displayHost(row, actor.email, runnerConfigured)),
    pairedHosts: pairedRows.map(row => ({
      hostId: String(row.host_id),
      deviceCount: Number(row.device_count),
      lastSeenAt: row.last_seen_at ?? null,
      lastPairedAt: row.last_paired_at ?? null,
    })),
  });
}

export async function createCloudHost(ctx: CloudHostContext, body: Record<string, unknown>): Promise<Response> {
  const { db, actor } = ctx;
  if (!isHuman(actor) || !actor.email) return reply({ error: "forbidden" }, 403);
  const label = validateHostLabel(body.label);
  const provider = validateHostProvider(body.provider);
  const region = validateHostRegion(body.region);
  if (provider === "cloudrun" && !ALLOWED_CLOUDRUN_REGION_SET.has(region)) {
    throw new CloudHostError(
      `Unsupported region for cloudrun host (allowed: ${ALLOWED_CLOUDRUN_REGIONS.join(", ")})`,
      400,
    );
  }
  const repoUrl = validateHostRepoUrl(body.repoUrl);
  const idleTimeoutSec = validateIdleTimeoutSec(body.idleTimeoutSec);
  const runnerUrl = getConfiguredRunnerUrl();
  const runnerConfigured = runnerUrl !== null;
  const usesRunner = provider === "cloudrun" && runnerUrl !== null;
  const id = `ch_${randomBytes(12).toString("hex")}`;
  const initialStatus: CloudHostStatus = usesRunner ? "provisioning" : "stopped";

  const created = await db.begin(async tx => {
    if (provider === "cloudrun") {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`cloud_hosts:${actor.orgId}`}))`;
      const [countRow] = await tx`SELECT count(*) AS count FROM cloud_hosts
        WHERE org_id = ${actor.orgId} AND provider = 'cloudrun' AND terminated_at IS NULL`;
      if (Number(countRow?.count ?? 0) >= MAX_ACTIVE_CLOUDRUN_HOSTS_PER_ORG) {
        throw new CloudHostError(`Active cloud host limit reached (max ${MAX_ACTIVE_CLOUDRUN_HOSTS_PER_ORG} per workspace)`, 409);
      }
    }
    const [row] = await tx`INSERT INTO cloud_hosts (
        id, org_id, owner_email, label, provider, region, status, relay_host_id, repo_url, idle_timeout_sec
      ) VALUES (
        ${id}, ${actor.orgId}, ${actor.email}, ${label}, ${provider}, ${region}, ${initialStatus}, NULL, ${repoUrl}, ${idleTimeoutSec}
      ) RETURNING id, owner_email, label, provider, region, status, relay_host_id, repo_url,
          idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at`;
    return row;
  });

  if (!usesRunner) {
    const bootstrap = buildManualBootstrapInstructions(provider, { id, label, region, repoUrl });
    const instructions = formatInstructionsText(bootstrap);
    return reply({
      ok: true,
      runnerConfigured,
      provisioningMode: bootstrap.mode,
      instructions,
      bootstrap,
      host: displayHost(created, actor.email, runnerConfigured),
    }, 201);
  }

  const result = await callRunner(
    runnerUrl!,
    "/hosts",
    "POST",
    { id, orgId: actor.orgId, label, provider, region, repoUrl, idleTimeoutSec },
    ctx.fetchImpl ?? globalThis.fetch,
  );
  if (!result.ok) {
    const [failed] = await db`UPDATE cloud_hosts
      SET status = 'error', updated_at = clock_timestamp()
      WHERE org_id = ${actor.orgId} AND id = ${id}
      RETURNING id, owner_email, label, provider, region, status, relay_host_id, repo_url,
        idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at`;
    return reply({
      ok: false,
      error: result.error ?? "Cloud host runner failed",
      runnerConfigured: true,
      provisioningMode: "runner" as ProvisioningMode,
      host: displayHost(failed ?? created, actor.email, true),
    }, 502);
  }

  const nextStatus: CloudHostStatus = result.status ?? "provisioning";
  const [updated] = await db`UPDATE cloud_hosts
    SET status = ${nextStatus},
        relay_host_id = COALESCE(${result.relayHostId ?? null}, relay_host_id),
        updated_at = clock_timestamp()
    WHERE org_id = ${actor.orgId} AND id = ${id}
    RETURNING id, owner_email, label, provider, region, status, relay_host_id, repo_url,
      idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at`;
  return reply({
    ok: true,
    runnerConfigured: true,
    provisioningMode: "runner" as ProvisioningMode,
    host: displayHost(updated ?? created, actor.email, true),
  }, 201);
}

export async function setCloudHostPowerState(
  ctx: CloudHostContext,
  id: string,
  action: "wake" | "sleep",
): Promise<Response> {
  const { db, actor } = ctx;
  if (!isHuman(actor) || !actor.email) return reply({ error: "forbidden" }, 403);
  if (!HOST_ID_PATTERN.test(id)) throw new CloudHostError("Invalid host id", 400);
  const [row] = actor.role === "owner"
    ? await db`SELECT id, owner_email, label, provider, region, status, relay_host_id, repo_url,
          idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at
        FROM cloud_hosts WHERE org_id = ${actor.orgId} AND id = ${id}`
    : await db`SELECT id, owner_email, label, provider, region, status, relay_host_id, repo_url,
          idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at
        FROM cloud_hosts WHERE org_id = ${actor.orgId} AND id = ${id} AND owner_email = ${actor.email}`;
  if (!row) return reply({ error: "Host not found" }, 404);
  if (row.terminated_at != null) return reply({ error: "Host has been terminated" }, 409);

  const runnerUrl = getConfiguredRunnerUrl();
  const provider = String(row.provider) as CloudHostProvider;
  const usesRunner = provider === "cloudrun" && runnerUrl !== null;
  if (!usesRunner) {
    const bootstrap = buildManualBootstrapInstructions(provider, {
      id: String(row.id),
      label: String(row.label),
      region: String(row.region),
      repoUrl: row.repo_url == null ? null : String(row.repo_url),
    });
    return reply({
      ok: true,
      runnerConfigured: runnerUrl !== null,
      changed: false,
      instructions: formatInstructionsText(bootstrap),
      bootstrap,
      host: displayHost(row, actor.email, runnerUrl !== null),
      message: provider !== "cloudrun"
        ? "SSH and local hosts are managed directly on that machine."
        : action === "wake"
          ? "No cloud host runner is configured. Start the host manually using its bootstrap instructions."
          : "No cloud host runner is configured; host power state was not changed.",
    });
  }

  const result = await callRunner(
    runnerUrl!,
    `/hosts/${encodeURIComponent(id)}/${action}?region=${encodeURIComponent(String(row.region))}`,
    "POST",
    undefined,
    ctx.fetchImpl ?? globalThis.fetch,
  );
  if (!result.ok) {
    const [failed] = await db`UPDATE cloud_hosts
      SET status = 'error', updated_at = clock_timestamp()
      WHERE org_id = ${actor.orgId} AND id = ${id} AND terminated_at IS NULL
      RETURNING id, owner_email, label, provider, region, status, relay_host_id, repo_url,
        idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at`;
    return reply({
      ok: false,
      error: result.error ?? "Cloud host runner failed",
      runnerConfigured: true,
      host: displayHost(failed ?? row, actor.email, true),
    }, 502);
  }

  const fallbackStatus: CloudHostStatus = action === "wake" ? "provisioning" : "sleeping";
  const nextStatus: CloudHostStatus = result.status ?? fallbackStatus;
  const [updated] = await db`UPDATE cloud_hosts
    SET status = ${nextStatus},
        last_active_at = CASE WHEN ${action} = 'wake' THEN clock_timestamp() ELSE last_active_at END,
        updated_at = clock_timestamp()
    WHERE org_id = ${actor.orgId} AND id = ${id} AND terminated_at IS NULL
    RETURNING id, owner_email, label, provider, region, status, relay_host_id, repo_url,
      idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at`;
  return reply({
    ok: true,
    runnerConfigured: true,
    host: displayHost(updated ?? row, actor.email, true),
  });
}

export async function terminateCloudHost(ctx: CloudHostContext, id: string): Promise<Response> {
  const { db, actor, orgPolicies } = ctx;
  if (!isHuman(actor) || !actor.email || !canDelete(actor, orgPolicies as any)) {
    return reply({ error: "forbidden" }, 403);
  }
  if (!HOST_ID_PATTERN.test(id)) throw new CloudHostError("Invalid host id", 400);
  const [existing] = actor.role === "owner"
    ? await db`SELECT id, owner_email, label, provider, region, status, relay_host_id, repo_url,
          idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at
        FROM cloud_hosts WHERE org_id = ${actor.orgId} AND id = ${id}`
    : await db`SELECT id, owner_email, label, provider, region, status, relay_host_id, repo_url,
          idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at
        FROM cloud_hosts WHERE org_id = ${actor.orgId} AND id = ${id} AND owner_email = ${actor.email}`;
  if (!existing) return reply({ error: "Host not found" }, 404);
  if (existing.terminated_at != null) {
    return reply({ ok: true, id: String(existing.id), terminated: true });
  }

  const runnerUrl = getConfiguredRunnerUrl();
  if (runnerUrl && String(existing.provider) === "cloudrun") {
    const result = await callRunner(
      runnerUrl,
      `/hosts/${encodeURIComponent(id)}?region=${encodeURIComponent(String(existing.region))}`,
      "DELETE",
      undefined,
      ctx.fetchImpl ?? globalThis.fetch,
    );
    if (!result.ok) {
      const [failed] = await db`UPDATE cloud_hosts
        SET status = 'error', updated_at = clock_timestamp()
        WHERE org_id = ${actor.orgId} AND id = ${id} AND terminated_at IS NULL
        RETURNING id, owner_email, label, provider, region, status, relay_host_id, repo_url,
          idle_timeout_sec, last_active_at, created_at, updated_at, terminated_at`;
      return reply({
        ok: false,
        terminated: false,
        error: result.error ?? "Cloud host runner failed to terminate host",
        runnerConfigured: true,
        host: displayHost(failed ?? existing, actor.email, true),
      }, 502);
    }
  }

  const [row] = actor.role === "owner"
    ? await db`UPDATE cloud_hosts
        SET status = 'stopped', terminated_at = COALESCE(terminated_at, clock_timestamp()), updated_at = clock_timestamp()
        WHERE org_id = ${actor.orgId} AND id = ${id}
        RETURNING id`
    : await db`UPDATE cloud_hosts
        SET status = 'stopped', terminated_at = COALESCE(terminated_at, clock_timestamp()), updated_at = clock_timestamp()
        WHERE org_id = ${actor.orgId} AND id = ${id} AND owner_email = ${actor.email}
        RETURNING id`;
  if (!row) return reply({ error: "Host not found" }, 404);
  return reply({ ok: true, id: String(row.id), terminated: true });
}
