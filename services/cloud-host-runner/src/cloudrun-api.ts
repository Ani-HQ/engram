const INVALID_TEXT = /[\p{Cc}\p{Cs}]/u;
const REGION_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
const ORG_ID_PATTERN = /^[a-zA-Z0-9_-]{1,63}$/;
const LABEL_VALUE_SAFE = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;
const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const CLOUD_RUN_API_ORIGIN = "https://run.googleapis.com";
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export const HOST_ID_PATTERN = /^ch_[0-9a-f]{24}$/;
export const MANAGED_BY_LABEL_KEY = "managed-by";
export const MANAGED_BY_LABEL_VALUE = "edith-cloud-runner";
export const HOST_ID_LABEL_KEY = "edith-host-id";
export const ORG_ID_LABEL_KEY = "edith-org-id";
export const DEFAULT_ALLOWED_REGIONS = [
  "us-central1",
  "us-east1",
  "us-west1",
  "europe-west1",
  "asia-southeast1",
  "asia-northeast1",
] as const;
export const DEFAULT_REGION = "us-central1";
export const DEFAULT_IDLE_TIMEOUT_SEC = 1800;
export const MIN_IDLE_TIMEOUT_SEC = 300;
export const MAX_IDLE_TIMEOUT_SEC = 86400;

export class CloudRunApiError extends Error {
  constructor(message: string, readonly status: number = 500) {
    super(message);
    this.name = "CloudRunApiError";
  }
}

export interface HostCreateInput {
  id: string;
  orgId: string | number;
  label: string;
  provider: string;
  region: string;
  repoUrl: string | null;
  idleTimeoutSec: number;
}

export interface CreateHostResult {
  status: "provisioning" | "running";
  relayHostId: string;
  serviceName: string;
}

export interface CloudRunServiceRecord {
  name?: string;
  labels?: Record<string, string>;
  template?: {
    scaling?: {
      minInstanceCount?: number;
      maxInstanceCount?: number;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface CloudRunClient {
  createHost(input: HostCreateInput): Promise<CreateHostResult>;
  setHostMinInstances(
    id: string,
    region: string,
    minInstanceCount: 0 | 1,
  ): Promise<"running" | "sleeping">;
  deleteHost(id: string, region: string): Promise<{ deleted: true }>;
}

export interface CloudRunClientOptions {
  projectId: string;
  hostImage: string;
  relayUrl?: string;
  hostServiceAccount?: string;
  fetchImpl?: typeof fetch;
  getAccessToken?: () => Promise<string>;
  timeoutMs?: number;
}

export function serviceNameForHostId(id: string): string {
  if (typeof id !== "string" || !HOST_ID_PATTERN.test(id)) {
    throw new CloudRunApiError("Invalid host id", 400);
  }
  return `edith-host-${id.slice(3, 19)}`;
}

export function parseAllowedRegions(raw: string | undefined = process.env.ALLOWED_REGIONS): string[] {
  if (!raw || !raw.trim()) return [...DEFAULT_ALLOWED_REGIONS];
  const regions: string[] = [];
  for (const part of raw.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (!normalized) continue;
    if (REGION_PATTERN.test(normalized) && !regions.includes(normalized)) {
      regions.push(normalized);
    }
  }
  return regions.length > 0 ? regions : [...DEFAULT_ALLOWED_REGIONS];
}

export function validateRegion(
  value: unknown,
  allowedRegions: readonly string[],
  defaultRegion: string = DEFAULT_REGION,
): string {
  if (value === undefined || value === null || value === "") {
    if (!allowedRegions.includes(defaultRegion)) {
      throw new CloudRunApiError("Configured default region is not allowed", 400);
    }
    return defaultRegion;
  }
  if (typeof value !== "string" || INVALID_TEXT.test(value)) {
    throw new CloudRunApiError("Invalid region", 400);
  }
  const normalized = value.trim().toLowerCase();
  if (!REGION_PATTERN.test(normalized) || !allowedRegions.includes(normalized)) {
    throw new CloudRunApiError("Region is not in the allowed list", 400);
  }
  return normalized;
}

export function validateRequiredRegion(
  value: unknown,
  allowedRegions: readonly string[],
): string {
  if (typeof value !== "string" || INVALID_TEXT.test(value)) {
    throw new CloudRunApiError("Query parameter 'region' is required", 400);
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    throw new CloudRunApiError("Query parameter 'region' is required", 400);
  }
  if (!REGION_PATTERN.test(normalized) || !allowedRegions.includes(normalized)) {
    throw new CloudRunApiError("Region is not in the allowed list", 400);
  }
  return normalized;
}

export function validateHostId(value: unknown): string {
  if (typeof value !== "string" || !HOST_ID_PATTERN.test(value)) {
    throw new CloudRunApiError("Invalid host id", 400);
  }
  return value;
}

export function validateOrgId(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new CloudRunApiError("Invalid orgId", 400);
    }
    return String(value);
  }
  if (typeof value === "string" && !INVALID_TEXT.test(value)) {
    const trimmed = value.trim();
    if (ORG_ID_PATTERN.test(trimmed)) {
      const normalized = trimmed.toLowerCase();
      if (LABEL_VALUE_SAFE.test(normalized)) {
        return normalized;
      }
    }
  }
  throw new CloudRunApiError("Invalid orgId", 400);
}

export function validateLabel(value: unknown): string {
  if (typeof value !== "string" || INVALID_TEXT.test(value)) {
    throw new CloudRunApiError("Invalid label", 400);
  }
  const trimmed = value.trim();
  const len = Array.from(trimmed).length;
  if (len < 1 || len > 80) {
    throw new CloudRunApiError("Label must be between 1 and 80 characters", 400);
  }
  return trimmed;
}

export function validateIdleTimeoutSec(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_IDLE_TIMEOUT_SEC;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_IDLE_TIMEOUT_SEC ||
    value > MAX_IDLE_TIMEOUT_SEC
  ) {
    throw new CloudRunApiError(
      `idleTimeoutSec must be an integer between ${MIN_IDLE_TIMEOUT_SEC} and ${MAX_IDLE_TIMEOUT_SEC}`,
      400,
    );
  }
  return value;
}

function isPrivateOrReservedIpv4(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(raw: string): number[] | null {
  const lower = raw.toLowerCase();
  if (lower.includes("%")) return null;
  const v4Match = lower.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  let addr = lower;
  if (v4Match) {
    const o = [Number(v4Match[2]), Number(v4Match[3]), Number(v4Match[4]), Number(v4Match[5])];
    if (o.some((n) => n > 255)) return null;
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
  const allZeroPrefix = groups.slice(0, 7).every((g) => g === 0);
  if (allZeroPrefix && (groups[7] === 0 || groups[7] === 1)) return true;
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  const isV4Compat = groups.slice(0, 6).every((g) => g === 0);
  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (isV4Compat || isV4Mapped) {
    return isPrivateOrReservedIpv4(
      groups[6] >> 8,
      groups[6] & 0xff,
      groups[7] >> 8,
      groups[7] & 0xff,
    );
  }
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    return isPrivateOrReservedIpv4(
      groups[6] >> 8,
      groups[6] & 0xff,
      groups[7] >> 8,
      groups[7] & 0xff,
    );
  }
  if (groups[0] === 0x2002) {
    return isPrivateOrReservedIpv4(
      groups[1] >> 8,
      groups[1] & 0xff,
      groups[2] >> 8,
      groups[2] & 0xff,
    );
  }
  if ((groups[0] & 0xff00) === 0xff00) return true;
  return false;
}

export function validateRepoUrl(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || INVALID_TEXT.test(value)) {
    throw new CloudRunApiError("Invalid repoUrl", 400);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048) {
    throw new CloudRunApiError("repoUrl is too long", 400);
  }
  if (!/^https:\/\//i.test(trimmed)) {
    throw new CloudRunApiError("repoUrl must use https://", 400);
  }
  const authority = trimmed.slice("https://".length).split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("@")) {
    throw new CloudRunApiError("repoUrl must not contain embedded credentials", 400);
  }
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.protocol !== "https:") {
    throw new CloudRunApiError("repoUrl must be a valid https:// URL", 400);
  }
  if (parsed.username || parsed.password) {
    throw new CloudRunApiError("repoUrl must not contain embedded credentials", 400);
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) {
    throw new CloudRunApiError("Invalid repoUrl hostname", 400);
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    if (isPrivateOrReservedIpv6(host.slice(1, -1))) {
      throw new CloudRunApiError("repoUrl host cannot be a private or reserved address", 400);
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
    throw new CloudRunApiError("repoUrl host cannot be a local or internal domain", 400);
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    if (
      isPrivateOrReservedIpv4(
        Number(ipv4Match[1]),
        Number(ipv4Match[2]),
        Number(ipv4Match[3]),
        Number(ipv4Match[4]),
      )
    ) {
      throw new CloudRunApiError("repoUrl host cannot be a private or reserved address", 400);
    }
    return parsed.toString();
  }
  if (!host.includes(".")) {
    throw new CloudRunApiError("repoUrl must use a fully qualified public hostname", 400);
  }
  return parsed.toString();
}

export function assertManagedServiceOwnership(
  service: CloudRunServiceRecord,
  expectedHostId: string,
  serviceName: string,
): void {
  if (!serviceName.startsWith("edith-host-")) {
    throw new CloudRunApiError("Refusing to modify a service outside edith-host- prefix", 403);
  }
  const labels = service.labels ?? {};
  if (labels[MANAGED_BY_LABEL_KEY] !== MANAGED_BY_LABEL_VALUE) {
    throw new CloudRunApiError("Refusing to modify unmanaged Cloud Run service", 403);
  }
  if (labels[HOST_ID_LABEL_KEY] !== expectedHostId) {
    throw new CloudRunApiError("Refusing to modify service with mismatched host id label", 403);
  }
}

export function createMetadataTokenFetcher(
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): () => Promise<string> {
  let cachedToken = "";
  let expiresAtMs = 0;

  return async () => {
    const now = Date.now();
    if (cachedToken && now < expiresAtMs - 60_000) {
      return cachedToken;
    }
    const response = await fetchImpl(METADATA_TOKEN_URL, {
      method: "GET",
      headers: { "Metadata-Flavor": "Google" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new CloudRunApiError("Failed to fetch GCE metadata access token", 502);
    }
    const data = (await response.json().catch(() => null)) as
      | { access_token?: unknown; expires_in?: unknown }
      | null;
    if (!data || typeof data.access_token !== "string" || !data.access_token.trim()) {
      throw new CloudRunApiError("Metadata server returned invalid token payload", 502);
    }
    const expiresInSec =
      typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? data.expires_in
        : 300;
    cachedToken = data.access_token.trim();
    expiresAtMs = now + expiresInSec * 1000;
    return cachedToken;
  };
}

export function createCloudRunClient(options: CloudRunClientOptions): CloudRunClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const getAccessToken = options.getAccessToken ?? createMetadataTokenFetcher(fetchImpl, timeoutMs);
  const projectId = options.projectId.trim();
  const hostImage = options.hostImage.trim();
  const relayUrl = options.relayUrl?.trim();
  const hostServiceAccount = options.hostServiceAccount?.trim();

  function servicesBaseUrl(region: string): string {
    return `${CLOUD_RUN_API_ORIGIN}/v2/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/services`;
  }

  function assertConfigured(): void {
    if (!projectId) {
      throw new CloudRunApiError("GCP_PROJECT_ID is not configured", 503);
    }
    if (!hostImage) {
      throw new CloudRunApiError("EDITH_HOST_IMAGE is not configured", 503);
    }
  }

  async function apiRequest(
    url: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    body?: Record<string, unknown>,
  ): Promise<Response> {
    const token = await getAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    try {
      return await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new CloudRunApiError("Cloud Run API request failed", 502);
    }
  }

  async function fetchServiceOrNull(region: string, serviceName: string): Promise<CloudRunServiceRecord | null> {
    const url = `${servicesBaseUrl(region)}/${encodeURIComponent(serviceName)}`;
    const response = await apiRequest(url, "GET");
    if (response.status === 404) {
      await response.body?.cancel?.().catch(() => {});
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new CloudRunApiError(`Cloud Run GET failed with HTTP ${response.status}`, response.status >= 500 ? 502 : response.status);
    }
    const data = (await response.json().catch(() => null)) as CloudRunServiceRecord | null;
    if (!data || typeof data !== "object") {
      throw new CloudRunApiError("Cloud Run returned invalid service payload", 502);
    }
    return data;
  }

  return {
    async createHost(input: HostCreateInput): Promise<CreateHostResult> {
      assertConfigured();
      if (
        !hostServiceAccount ||
        hostServiceAccount.toLowerCase().endsWith("-compute@developer.gserviceaccount.com")
      ) {
        throw new CloudRunApiError(
          "EDITH_HOST_SERVICE_ACCOUNT must be set to a dedicated zero-role service account",
          500,
        );
      }
      const id = validateHostId(input.id);
      const serviceName = serviceNameForHostId(id);
      const orgId = validateOrgId(input.orgId);
      const repoUrl = validateRepoUrl(input.repoUrl);
      const idleTimeoutSec = validateIdleTimeoutSec(input.idleTimeoutSec);

      const env: Array<{ name: string; value: string }> = [
        { name: "EDITH_HOST_KIND", value: "cloud" },
        { name: "ENGRAMD_USE_FILE_VAULT", value: "1" },
        { name: "EDITH_HOST_ID", value: id },
        { name: "EDITH_IDLE_TIMEOUT_SEC", value: String(idleTimeoutSec) },
      ];
      if (relayUrl && !INVALID_TEXT.test(relayUrl)) {
        env.push({ name: "ENGRAMD_RELAY_URL", value: relayUrl });
      }
      if (repoUrl) {
        env.push({ name: "EDITH_CLONE_REPO_URL", value: repoUrl });
      }

      const template: Record<string, unknown> = {
        serviceAccount: hostServiceAccount,
        scaling: {
          minInstanceCount: 1,
          maxInstanceCount: 1,
        },
        containers: [
          {
            image: hostImage,
            ports: [{ containerPort: 41938 }],
            resources: {
              limits: {
                cpu: "2",
                memory: "2Gi",
              },
              cpuIdle: false,
            },
            env,
            startupProbe: {
              httpGet: { path: "/healthz", port: 41938 },
              initialDelaySeconds: 2,
              periodSeconds: 5,
              failureThreshold: 6,
            },
            livenessProbe: {
              httpGet: { path: "/healthz", port: 41938 },
              periodSeconds: 30,
              failureThreshold: 3,
            },
          },
        ],
      };

      const payload: Record<string, unknown> = {
        ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY",
        labels: {
          [MANAGED_BY_LABEL_KEY]: MANAGED_BY_LABEL_VALUE,
          [HOST_ID_LABEL_KEY]: id,
          [ORG_ID_LABEL_KEY]: orgId,
        },
        template,
      };

      const url = `${servicesBaseUrl(input.region)}?serviceId=${encodeURIComponent(serviceName)}`;
      const response = await apiRequest(url, "POST", payload);
      if (response.status === 409) {
        await response.body?.cancel?.().catch(() => {});
        throw new CloudRunApiError("Cloud host service already exists", 409);
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new CloudRunApiError(
          `Cloud Run create failed with HTTP ${response.status}`,
          response.status >= 500 ? 502 : response.status,
        );
      }
      const data = (await response.json().catch(() => null)) as { done?: unknown } | null;
      const status: "provisioning" | "running" = data && data.done === true ? "running" : "provisioning";
      return {
        status,
        relayHostId: id,
        serviceName,
      };
    },

    async setHostMinInstances(
      id: string,
      region: string,
      minInstanceCount: 0 | 1,
    ): Promise<"running" | "sleeping"> {
      assertConfigured();
      const validId = validateHostId(id);
      const serviceName = serviceNameForHostId(validId);
      const existing = await fetchServiceOrNull(region, serviceName);
      if (!existing) {
        throw new CloudRunApiError("Host service not found", 404);
      }
      assertManagedServiceOwnership(existing, validId, serviceName);

      const url = `${servicesBaseUrl(region)}/${encodeURIComponent(serviceName)}?updateMask=template.scaling.minInstanceCount`;
      const patchBody: Record<string, unknown> = {
        template: {
          scaling: {
            minInstanceCount,
          },
        },
      };
      const response = await apiRequest(url, "PATCH", patchBody);
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new CloudRunApiError(
          `Cloud Run patch failed with HTTP ${response.status}`,
          response.status >= 500 ? 502 : response.status,
        );
      }
      await response.body?.cancel?.().catch(() => {});
      return minInstanceCount === 1 ? "running" : "sleeping";
    },

    async deleteHost(id: string, region: string): Promise<{ deleted: true }> {
      assertConfigured();
      const validId = validateHostId(id);
      const serviceName = serviceNameForHostId(validId);
      const existing = await fetchServiceOrNull(region, serviceName);
      if (!existing) {
        return { deleted: true };
      }
      assertManagedServiceOwnership(existing, validId, serviceName);

      const url = `${servicesBaseUrl(region)}/${encodeURIComponent(serviceName)}`;
      const response = await apiRequest(url, "DELETE");
      if (response.status === 404) {
        await response.body?.cancel?.().catch(() => {});
        return { deleted: true };
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new CloudRunApiError(
          `Cloud Run delete failed with HTTP ${response.status}`,
          response.status >= 500 ? 502 : response.status,
        );
      }
      await response.body?.cancel?.().catch(() => {});
      return { deleted: true };
    },
  };
}
