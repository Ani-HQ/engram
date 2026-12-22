import { randomUUID } from "node:crypto";
import * as http2 from "node:http2";
import type postgres from "postgres";
import { ExecutionAttentionError, hashSecret, iso, object, only, text } from "./execution-attention-model";
import { b64uEncode } from "./web-push";

export type ApnsEnvironment = "production" | "sandbox";

export interface ApnsConfig {
  keyPem: string;
  keyId: string;
  teamId: string;
  bundleId: string;
}

export interface ApnsDeviceRecord {
  id: string;
  deviceToken: string;
  environment: ApnsEnvironment;
  bundleId: string;
  deviceLabel: string | null;
}

export interface ApnsAlertInput {
  kind: "attention_permission" | "attention_question" | "attention_test";
  requestId?: string;
  workspaceId?: number;
  productLabel?: string;
  pendingCount?: number;
  tag?: string;
}

export interface ApnsDeliveryResult {
  status: number;
  ok: boolean;
  gone: boolean;
  reason?: string;
  environment: ApnsEnvironment;
}

export interface ApnsSendOptions {
  config?: ApnsConfig | null;
  nowMs?: number;
  ttlSeconds?: number;
  sendImpl?: (
    device: ApnsDeviceRecord,
    jwt: string,
    payload: Record<string, unknown>,
    options: { expiration: number; collapseId: string; timeoutMs: number },
  ) => Promise<ApnsDeliveryResult>;
}

const DEFAULT_APNS_BUNDLE_ID = "computer.ani.edith.ios";
const MAX_APNS_DEVICES_PER_REVIEWER = 10;
const APNS_JWT_TTL_MS = 45 * 60_000;
const APNS_REQUEST_TIMEOUT_MS = 8000;
const GONE_BAD_TOKEN_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

const cachedKeys = new Map<string, CryptoKey>();
const cachedJwts = new Map<string, { jwt: string; expiresAtMs: number }>();

const apnsDeviceId = () => `ead_${randomUUID().replaceAll("-", "")}`;

export function readApnsConfig(env: NodeJS.ProcessEnv = process.env): ApnsConfig | null {
  const rawPem = (env.EDITH_APNS_KEY_PEM ?? "").trim();
  const keyId = (env.EDITH_APNS_KEY_ID ?? "").trim();
  const teamId = (env.EDITH_APNS_TEAM_ID ?? "").trim();
  const bundleId = (env.EDITH_APNS_BUNDLE_ID ?? DEFAULT_APNS_BUNDLE_ID).trim() || DEFAULT_APNS_BUNDLE_ID;
  if (!rawPem || !keyId || !teamId) return null;
  // Support escaped newlines when injected via single-line env vars.
  const keyPem = rawPem.includes("\\n") ? rawPem.replaceAll("\\n", "\n") : rawPem;
  return { keyPem, keyId, teamId, bundleId };
}

export function isApnsConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return readApnsConfig(env) !== null;
}

function decodePkcs8Pem(pem: string): Uint8Array {
  const stripped = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  if (!stripped) {
    throw new Error("EDITH_APNS_KEY_PEM is empty or not a PKCS#8 PEM private key");
  }
  return new Uint8Array(Buffer.from(stripped, "base64"));
}

async function importApnsSigningKey(keyPem: string): Promise<CryptoKey> {
  const keyHash = hashSecret(keyPem);
  const existing = cachedKeys.get(keyHash);
  if (existing) return existing;
  const der = decodePkcs8Pem(keyPem);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    der as BufferSource,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  cachedKeys.set(keyHash, cryptoKey);
  return cryptoKey;
}

export async function createApnsJwt(config: ApnsConfig, nowMs = Date.now()): Promise<string> {
  const cacheKey = `${config.teamId}:${config.keyId}:${hashSecret(config.keyPem)}`;
  const cached = cachedJwts.get(cacheKey);
  if (cached && nowMs < cached.expiresAtMs) {
    return cached.jwt;
  }
  const signingKey = await importApnsSigningKey(config.keyPem);
  const headerB64 = b64uEncode(
    Buffer.from(JSON.stringify({ alg: "ES256", kid: config.keyId }), "utf8"),
  );
  const claimsB64 = b64uEncode(
    Buffer.from(JSON.stringify({ iss: config.teamId, iat: Math.floor(nowMs / 1000) }), "utf8"),
  );
  const signingInput = Buffer.from(`${headerB64}.${claimsB64}`, "utf8");
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, signingInput),
  );
  const jwt = `${headerB64}.${claimsB64}.${b64uEncode(signature)}`;
  cachedJwts.set(cacheKey, { jwt, expiresAtMs: nowMs + APNS_JWT_TTL_MS });
  return jwt;
}

export function clearApnsCacheForTests(): void {
  cachedKeys.clear();
  cachedJwts.clear();
}

export function parseApnsDeviceInput(raw: unknown): {
  deviceToken: string;
  tokenHash: string;
  environment: ApnsEnvironment;
  deviceLabel: string | null;
} {
  const input = object(raw);
  only(input, ["deviceToken", "environment", "deviceLabel"]);
  if (typeof input.deviceToken !== "string") {
    throw new ExecutionAttentionError("deviceToken must be a hex string");
  }
  const normalizedToken = input.deviceToken.trim().toLowerCase();
  if (!/^[a-f0-9]{64,200}$/.test(normalizedToken)) {
    throw new ExecutionAttentionError(
      "deviceToken must be 64 to 200 hexadecimal characters",
      400,
      "invalid_apns_token",
    );
  }
  if (input.environment !== "production" && input.environment !== "sandbox") {
    throw new ExecutionAttentionError(
      "environment must be 'production' or 'sandbox'",
      400,
      "invalid_apns_environment",
    );
  }
  const deviceLabel = text(input.deviceLabel, "deviceLabel", 80);
  return {
    deviceToken: normalizedToken,
    tokenHash: hashSecret(normalizedToken),
    environment: input.environment,
    deviceLabel,
  };
}

/**
 * Lock-screen privacy contract: never place shell commands, operation scopes,
 * prompt text, or secrets in an APNs alert payload. Send only generic copy
 * and opaque identifiers so the iOS app fetches details after unlock.
 */
export function buildApnsPayload(input: ApnsAlertInput): Record<string, unknown> {
  const product = input.productLabel ? input.productLabel.trim().slice(0, 40) : "";
  const pendingCount =
    typeof input.pendingCount === "number" &&
    Number.isInteger(input.pendingCount) &&
    input.pendingCount >= 0
      ? Math.min(input.pendingCount, 999)
      : undefined;

  let title: string;
  let body: string;
  let category: string | undefined;

  if (input.kind === "attention_permission") {
    title = product ? `${product} · Permission` : "Permission requested";
    body = "Open Edith to review the request.";
    category = "EDITH_PERMISSION";
  } else if (input.kind === "attention_question") {
    title = product ? `${product} · Question` : "An agent has a question";
    body = "Open Edith to review the request.";
    category = "EDITH_QUESTION";
  } else {
    title = "Edith push alerts active";
    body = "Your iPhone is registered for real-time agent alerts.";
    category = undefined;
  }

  const aps: Record<string, unknown> = {
    alert: { title, body },
    sound: "default",
    "thread-id": "edith-attention",
  };
  if (category) aps.category = category;
  if (pendingCount !== undefined) aps.badge = pendingCount;

  const edith: Record<string, unknown> = { kind: input.kind };
  if (input.requestId) edith.requestId = input.requestId;
  if (
    typeof input.workspaceId === "number" &&
    Number.isInteger(input.workspaceId) &&
    input.workspaceId > 0
  ) {
    edith.workspaceId = input.workspaceId;
  }

  return { aps, edith };
}

function apnsOrigin(environment: ApnsEnvironment): string {
  // Omit explicit :443 because Bun 1.3.10 node:http2 rejects ALPN h2 when :443 is included.
  return environment === "production"
    ? "https://api.push.apple.com"
    : "https://api.sandbox.push.apple.com";
}

function sendViaHttp2(
  device: ApnsDeviceRecord,
  jwt: string,
  payload: Record<string, unknown>,
  options: { expiration: number; collapseId: string; timeoutMs: number },
): Promise<ApnsDeliveryResult> {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const client = http2.connect(apnsOrigin(device.environment));
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.close();
      } catch {
        // Ignore close errors after response or timeout.
      }
      fn();
    };

    const timer = setTimeout(() => {
      try {
        client.destroy();
      } catch {
        // Ignore destroy errors.
      }
      finish(() => reject(new Error("APNs HTTP/2 request timed out")));
    }, options.timeoutMs);

    client.on("error", err => {
      finish(() => reject(err));
    });

    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${device.deviceToken}`,
      authorization: `bearer ${jwt}`,
      "apns-topic": device.bundleId,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(options.expiration),
      "apns-collapse-id": options.collapseId,
      "content-type": "application/json",
      "content-length": String(body.byteLength),
    });

    let status = 0;
    const chunks: Buffer[] = [];

    req.on("response", headers => {
      const rawStatus = headers[":status"];
      status = typeof rawStatus === "number" ? rawStatus : Number(rawStatus ?? 0);
    });
    req.on("data", chunk => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on("error", err => {
      finish(() => reject(err));
    });
    req.on("end", () => {
      let reason: string | undefined;
      if (chunks.length) {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reason?: unknown };
          if (typeof parsed.reason === "string") reason = parsed.reason;
        } catch {
          // Ignore non-JSON error payloads.
        }
      }
      const ok = status >= 200 && status < 300;
      const gone =
        status === 410 ||
        (status === 400 && reason !== undefined && GONE_BAD_TOKEN_REASONS.has(reason));
      finish(() => resolve({ status, ok, gone, ...(reason ? { reason } : {}), environment: device.environment }));
    });

    req.end(body);
  });
}

export async function sendApnsNotification(
  device: ApnsDeviceRecord,
  alert: ApnsAlertInput,
  config: ApnsConfig,
  options: ApnsSendOptions = {},
): Promise<ApnsDeliveryResult> {
  const nowMs = options.nowMs ?? Date.now();
  const ttl = Math.max(30, Math.min(3600, options.ttlSeconds ?? 90));
  const expiration = Math.floor(nowMs / 1000) + ttl;
  const collapseId = (alert.tag || alert.requestId || "edith-attention")
    .replace(/[^A-Za-z0-9._-]/g, "")
    .slice(0, 64) || "edith-attention";
  const jwt = await createApnsJwt(config, nowMs);
  const payload = buildApnsPayload(alert);
  const sender = options.sendImpl ?? sendViaHttp2;
  return sender(device, jwt, payload, {
    expiration,
    collapseId,
    timeoutMs: APNS_REQUEST_TIMEOUT_MS,
  });
}

export function publicApnsDevice(row: any) {
  return {
    id: row.id,
    environment: row.environment,
    bundleId: row.bundle_id,
    deviceLabel: row.device_label ?? "iPhone",
    createdAt: iso(row.created_at),
    lastUsedAt: iso(row.last_used_at),
  };
}

export async function listReviewerApnsDevices(
  orgId: number,
  reviewerEmail: string,
  db: postgres.Sql,
) {
  const rows = await db`SELECT id, environment, bundle_id, device_label, created_at, last_used_at
    FROM execution_apns_devices
    WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail}
    ORDER BY created_at DESC`;
  return rows.map(publicApnsDevice);
}

export async function saveReviewerApnsDevice(
  orgId: number,
  reviewerEmail: string,
  reviewerMemberId: number | string,
  raw: unknown,
  db: postgres.Sql,
) {
  const parsed = parseApnsDeviceInput(raw);
  const config = readApnsConfig();
  const bundleId = config?.bundleId ?? DEFAULT_APNS_BUNDLE_ID;
  const row = await db.begin(async tx => {
    const existing = await tx`SELECT id FROM execution_apns_devices
      WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail} AND token_hash = ${parsed.tokenHash}`;
    if (!existing[0]) {
      const count = await tx`SELECT count(*)::int AS n FROM execution_apns_devices
        WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail}`;
      if (Number(count[0]?.n) >= MAX_APNS_DEVICES_PER_REVIEWER) {
        throw new ExecutionAttentionError(
          "Remove an unused iOS push device before adding another",
          409,
          "apns_limit_reached",
        );
      }
    }
    const upserted = await tx`INSERT INTO execution_apns_devices
      (id, org_id, reviewer_email, reviewer_member_id, device_token, token_hash, environment, bundle_id, device_label)
      VALUES (${apnsDeviceId()}, ${orgId}, ${reviewerEmail}, ${reviewerMemberId}, ${parsed.deviceToken}, ${parsed.tokenHash}, ${parsed.environment}, ${bundleId}, ${parsed.deviceLabel})
      ON CONFLICT (org_id, reviewer_email, token_hash)
      DO UPDATE SET
        reviewer_member_id = EXCLUDED.reviewer_member_id,
        device_token = EXCLUDED.device_token,
        environment = EXCLUDED.environment,
        bundle_id = EXCLUDED.bundle_id,
        device_label = COALESCE(EXCLUDED.device_label, execution_apns_devices.device_label)
      RETURNING id, environment, bundle_id, device_label, created_at, last_used_at`;
    return upserted[0];
  });
  return {
    configured: config !== null,
    device: publicApnsDevice(row),
  };
}

export async function removeReviewerApnsDevice(
  orgId: number,
  reviewerEmail: string,
  raw: unknown,
  db: postgres.Sql,
) {
  const input = object(raw);
  only(input, ["id", "deviceToken"]);
  let deleted = 0;
  if (input.id !== undefined && input.id !== null && input.id !== "") {
    if (typeof input.id !== "string" || !/^ead_[a-f0-9]{32}$/.test(input.id)) {
      throw new ExecutionAttentionError("Invalid APNs device ID");
    }
    const rows = await db`DELETE FROM execution_apns_devices
      WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail} AND id = ${input.id}
      RETURNING id`;
    deleted = rows.length;
  } else if (input.deviceToken !== undefined && input.deviceToken !== null && input.deviceToken !== "") {
    if (typeof input.deviceToken !== "string") {
      throw new ExecutionAttentionError("deviceToken must be a hex string");
    }
    const normalizedToken = input.deviceToken.trim().toLowerCase();
    if (!/^[a-f0-9]{64,200}$/.test(normalizedToken)) {
      throw new ExecutionAttentionError("Invalid APNs device token");
    }
    const rows = await db`DELETE FROM execution_apns_devices
      WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail} AND token_hash = ${hashSecret(normalizedToken)}
      RETURNING id`;
    deleted = rows.length;
  } else {
    throw new ExecutionAttentionError("Provide device id or deviceToken to unsubscribe");
  }
  return { removed: deleted > 0, count: deleted };
}

export async function dispatchApnsToReviewer(
  orgId: number,
  reviewerEmail: string,
  reviewerMemberId: number | string | null,
  alert: ApnsAlertInput,
  db: postgres.Sql,
  options: ApnsSendOptions = {},
): Promise<{ sent: number; removed: number; failed: number }> {
  const config = options.config !== undefined ? options.config : readApnsConfig();
  if (!config) return { sent: 0, removed: 0, failed: 0 };

  const rows = await db`SELECT d.*
    FROM execution_apns_devices d
    JOIN org_members m ON m.id = d.reviewer_member_id AND m.org_id = d.org_id AND m.email = d.reviewer_email
    WHERE d.org_id = ${orgId}
      AND d.reviewer_email = ${reviewerEmail}
      AND (${reviewerMemberId ?? null}::bigint IS NULL OR d.reviewer_member_id = ${reviewerMemberId ?? null}::bigint)
      AND m.role IN ('owner','member')`;
  if (!rows.length) return { sent: 0, removed: 0, failed: 0 };

  let sent = 0;
  let removed = 0;
  let failed = 0;
  const succeededIds: string[] = [];
  const goneIds: string[] = [];

  await Promise.all(
    rows.map(async row => {
      try {
        const res = await sendApnsNotification(
          {
            id: String(row.id),
            deviceToken: String(row.device_token),
            environment: row.environment === "production" ? "production" : "sandbox",
            bundleId: String(row.bundle_id || config.bundleId),
            deviceLabel: row.device_label ? String(row.device_label) : null,
          },
          alert,
          config,
          options,
        );
        if (res.ok) {
          sent++;
          succeededIds.push(String(row.id));
        } else if (res.gone) {
          removed++;
          goneIds.push(String(row.id));
        } else {
          failed++;
          console.warn(
            `[apns-push] delivery failed org=${orgId} env=${res.environment} status=${res.status} reason=${res.reason ?? "unknown"}`,
          );
        }
      } catch (error) {
        failed++;
        const code = error instanceof Error ? error.name || "error" : "error";
        console.warn(`[apns-push] delivery error org=${orgId} error=${code}`);
      }
    }),
  );

  if (goneIds.length) {
    await db`DELETE FROM execution_apns_devices WHERE org_id = ${orgId} AND id IN ${db(goneIds)}`.catch(
      () => {},
    );
  }
  if (succeededIds.length) {
    await db`UPDATE execution_apns_devices SET last_used_at = clock_timestamp() WHERE org_id = ${orgId} AND id IN ${db(succeededIds)}`.catch(
      () => {},
    );
  }
  return { sent, removed, failed };
}
