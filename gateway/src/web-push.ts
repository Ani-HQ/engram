import { createCipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import type postgres from "postgres";
import { redactSecrets } from "./redact";
import { ExecutionAttentionError, hashSecret, iso, object, only, text } from "./execution-attention-model";

export interface VapidKeyBundle {
  publicKey: string;
  privateKey: CryptoKey;
}

export interface PushNotificationPayload {
  kind: "attention_permission" | "attention_question" | "attention_test";
  requestId?: string;
  workspaceId?: number;
  operationDigest?: string;
  canQuickDecide?: boolean;
  pendingCount?: number;
  title: string;
  body: string;
  tag: string;
  url: string;
}

export interface PushSendOptions {
  fetchImpl?: typeof fetch;
  allowLoopbackForTest?: boolean;
  nowMs?: number;
  subject?: string;
  ttlSeconds?: number;
}

const MAX_PAYLOAD_UTF8_BYTES = 3600;
const MAX_SUBSCRIPTIONS_PER_REVIEWER = 10;

let cachedDbKeys: { publicKey: string; privateKey: CryptoKey } | null = null;

export function b64uEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function b64uDecode(input: unknown, fieldName: string): Buffer {
  if (typeof input !== "string" || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new ExecutionAttentionError(`${fieldName} must be base64url encoded`);
  }
  return Buffer.from(input, "base64url");
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

export function isAllowedWebPushHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "fcm.googleapis.com" ||
    host === "android.googleapis.com" ||
    host.endsWith(".mtalk.google.com") ||
    host === "web.push.apple.com" ||
    host.endsWith(".push.apple.com") ||
    host === "updates.push.services.mozilla.com" ||
    host.endsWith(".push.services.mozilla.com") ||
    host.endsWith(".notify.windows.com")
  );
}

export function validatePushEndpoint(
  raw: unknown,
  options: { allowLoopbackForTest?: boolean } = {},
): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) {
    throw new ExecutionAttentionError("Invalid Web Push subscription endpoint");
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ExecutionAttentionError("Invalid Web Push subscription endpoint");
  }
  if (url.username || url.password || url.hash) {
    throw new ExecutionAttentionError("Push endpoint must not contain credentials or fragments");
  }
  if (
    options.allowLoopbackForTest &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
    (url.protocol === "http:" || url.protocol === "https:")
  ) {
    return url.toString();
  }
  if (url.protocol !== "https:" || (url.port !== "" && url.port !== "443")) {
    throw new ExecutionAttentionError("Push endpoint must use HTTPS on port 443");
  }
  if (!isAllowedWebPushHost(url.hostname)) {
    throw new ExecutionAttentionError(
      "Unsupported Web Push service provider",
      400,
      "unsupported_push_endpoint",
    );
  }
  return url.toString();
}

export async function parsePushSubscriptionInput(
  raw: unknown,
  options: { allowLoopbackForTest?: boolean } = {},
) {
  const input = object(raw);
  only(input, ["endpoint", "keys", "deviceLabel"]);
  const endpoint = validatePushEndpoint(input.endpoint, options);
  const keys = object(input.keys);
  only(keys, ["p256dh", "auth"]);

  const p256dhBytes = b64uDecode(keys.p256dh, "keys.p256dh");
  if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
    throw new ExecutionAttentionError("keys.p256dh must be a 65-byte uncompressed P-256 public key");
  }
  try {
    await crypto.subtle.importKey(
      "raw",
      new Uint8Array(p256dhBytes),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
  } catch {
    throw new ExecutionAttentionError("keys.p256dh is not a valid P-256 curve point");
  }

  const authBytes = b64uDecode(keys.auth, "keys.auth");
  if (authBytes.length !== 16) {
    throw new ExecutionAttentionError("keys.auth must be a 16-byte Web Push auth secret");
  }

  const deviceLabel = text(input.deviceLabel, "deviceLabel", 80);
  return {
    endpoint,
    endpointHash: hashSecret(endpoint),
    p256dh: b64uEncode(p256dhBytes),
    auth: b64uEncode(authBytes),
    deviceLabel,
  };
}

export async function generateVapidKeyPair(): Promise<{
  publicKey: string;
  privateJwk: JsonWebKey;
  privateKey: CryptoKey;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    publicKey: b64uEncode(rawPub),
    privateJwk,
    privateKey: pair.privateKey,
  };
}

async function importVapidFromEnv(): Promise<VapidKeyBundle | null> {
  const pub = process.env.ENGRAM_VAPID_PUBLIC_KEY?.trim();
  const priv = process.env.ENGRAM_VAPID_PRIVATE_KEY?.trim();
  if (!pub || !priv) return null;
  const pubBytes = b64uDecode(pub, "ENGRAM_VAPID_PUBLIC_KEY");
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error("ENGRAM_VAPID_PUBLIC_KEY must be 65-byte uncompressed P-256 base64url");
  }
  let jwk: JsonWebKey;
  if (priv.startsWith("{")) {
    jwk = JSON.parse(priv) as JsonWebKey;
  } else {
    const dBytes = b64uDecode(priv, "ENGRAM_VAPID_PRIVATE_KEY");
    if (dBytes.length !== 32) {
      throw new Error("ENGRAM_VAPID_PRIVATE_KEY must be 32-byte raw P-256 scalar or JWK");
    }
    jwk = {
      kty: "EC",
      crv: "P-256",
      x: b64uEncode(pubBytes.subarray(1, 33)),
      y: b64uEncode(pubBytes.subarray(33, 65)),
      d: b64uEncode(dBytes),
      ext: true,
    };
  }
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  return { publicKey: b64uEncode(pubBytes), privateKey };
}

export async function getOrCreateVapidKeys(db: postgres.Sql): Promise<VapidKeyBundle> {
  const fromEnv = await importVapidFromEnv();
  if (fromEnv) return fromEnv;
  if (cachedDbKeys) return cachedDbKeys;

  const existing = await db`SELECT public_key, private_jwk FROM execution_push_config WHERE id = 1`;
  if (existing[0]) {
    const jwk =
      typeof existing[0].private_jwk === "string"
        ? (JSON.parse(existing[0].private_jwk) as JsonWebKey)
        : (existing[0].private_jwk as JsonWebKey);
    const privateKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    cachedDbKeys = { publicKey: String(existing[0].public_key), privateKey };
    return cachedDbKeys;
  }

  const generated = await generateVapidKeyPair();
  await db`INSERT INTO execution_push_config (id, public_key, private_jwk)
    VALUES (1, ${generated.publicKey}, ${db.json(generated.privateJwk as unknown as postgres.JSONValue)})
    ON CONFLICT (id) DO NOTHING`;

  const stored = await db`SELECT public_key, private_jwk FROM execution_push_config WHERE id = 1`;
  const jwk =
    typeof stored[0].private_jwk === "string"
      ? (JSON.parse(stored[0].private_jwk) as JsonWebKey)
      : (stored[0].private_jwk as JsonWebKey);
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  cachedDbKeys = { publicKey: String(stored[0].public_key), privateKey };
  return cachedDbKeys;
}

export function resolveVapidSubject(explicit?: string): string {
  const candidate = (explicit || process.env.ENGRAM_VAPID_SUBJECT || "").trim();
  if (candidate.startsWith("mailto:") || candidate.startsWith("https://")) {
    return candidate;
  }
  const pubUrl = (process.env.ENGRAM_PUBLIC_URL || "").trim();
  if (pubUrl.startsWith("https://")) {
    return pubUrl;
  }
  return "mailto:notifications@ani.computer";
}

export async function createVapidAuthorization(
  endpoint: string,
  vapid: VapidKeyBundle,
  subject = resolveVapidSubject(),
  nowMs = Date.now(),
): Promise<{ authorization: string; jwt: string }> {
  const origin = new URL(endpoint).origin;
  const exp = Math.floor(nowMs / 1000) + 12 * 3600;
  const headerB64 = b64uEncode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"));
  const claimsB64 = b64uEncode(
    Buffer.from(JSON.stringify({ aud: origin, exp, sub: subject }), "utf8"),
  );
  const signingInput = Buffer.from(`${headerB64}.${claimsB64}`, "utf8");
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.privateKey, signingInput),
  );
  const jwt = `${headerB64}.${claimsB64}.${b64uEncode(signature)}`;
  return {
    jwt,
    authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
  };
}

/**
 * RFC 8291 (`aes128gcm`) Message Encryption for Web Push.
 */
export async function encryptWebPushPayload(
  plaintextUtf8: string,
  p256dhB64u: string,
  authB64u: string,
): Promise<Buffer> {
  const plaintext = Buffer.from(plaintextUtf8, "utf8");
  if (plaintext.length > MAX_PAYLOAD_UTF8_BYTES) {
    throw new ExecutionAttentionError("Web Push payload exceeds 3600 bytes");
  }
  const uaPublicBytes = b64uDecode(p256dhB64u, "p256dh");
  const authBytes = b64uDecode(authB64u, "auth");

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(uaPublicBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const asKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const asPublicBytes = Buffer.from(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));
  const ecdhSecret = Buffer.from(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey },
      asKeyPair.privateKey,
      256,
    ),
  );

  const salt = randomBytes(16);

  // RFC 8291 Section 3.4 key agreement + HKDF-SHA-256
  const prkKey = hmacSha256(authBytes, ecdhSecret);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "ascii"),
    uaPublicBytes,
    asPublicBytes,
    Buffer.from([0x01]),
  ]);
  const ikm = hmacSha256(prkKey, keyInfo);

  const prk = hmacSha256(salt, ikm);
  const cek = hmacSha256(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0", "ascii"), Buffer.from([0x01])]),
  ).subarray(0, 16);
  const nonce = hmacSha256(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: nonce\0", "ascii"), Buffer.from([0x01])]),
  ).subarray(0, 12);

  // Single final record delimiter 0x02 (RFC 8188 / RFC 8291)
  const padded = Buffer.concat([plaintext, Buffer.from([0x02])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  // 86-byte aes128gcm header: salt (16) || rs=4096 (4 BE) || idlen=65 (1) || as_public (65)
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublicBytes.length, 20);
  return Buffer.concat([header, asPublicBytes, encrypted]);
}

export async function sendEncryptedWebPush(
  subscription: { endpoint: string; p256dh: string; auth: string },
  payload: PushNotificationPayload,
  vapid: VapidKeyBundle,
  options: PushSendOptions = {},
): Promise<{ status: number; gone: boolean; ok: boolean; host: string }> {
  const endpoint = validatePushEndpoint(subscription.endpoint, {
    allowLoopbackForTest: options.allowLoopbackForTest,
  });
  const hasDigest = typeof payload.operationDigest === "string" && /^[a-f0-9]{64}$/.test(payload.operationDigest);
  const hasWorkspace = typeof payload.workspaceId === "number" && Number.isInteger(payload.workspaceId) && payload.workspaceId > 0;
  const pendingCount = typeof payload.pendingCount === "number" && Number.isInteger(payload.pendingCount) && payload.pendingCount >= 0
    ? Math.min(payload.pendingCount, 999)
    : undefined;
  const safePayload: PushNotificationPayload = {
    kind: payload.kind,
    ...(payload.requestId ? { requestId: payload.requestId } : {}),
    ...(hasWorkspace ? { workspaceId: payload.workspaceId } : {}),
    ...(hasDigest ? { operationDigest: payload.operationDigest } : {}),
    ...(typeof payload.canQuickDecide === "boolean" ? { canQuickDecide: payload.canQuickDecide && hasDigest && hasWorkspace } : {}),
    ...(pendingCount !== undefined ? { pendingCount } : {}),
    title: redactSecrets(payload.title).slice(0, 140),
    body: redactSecrets(payload.body).slice(0, 320),
    tag: payload.tag.slice(0, 120),
    url: payload.url.startsWith("/") ? payload.url.slice(0, 240) : "/app#inbox",
  };
  const bodyBytes = await encryptWebPushPayload(
    JSON.stringify(safePayload),
    subscription.p256dh,
    subscription.auth,
  );
  const { authorization } = await createVapidAuthorization(
    endpoint,
    vapid,
    resolveVapidSubject(options.subject),
    options.nowMs ?? Date.now(),
  );
  const ttl = Math.max(30, Math.min(3600, options.ttlSeconds ?? 90));
  const fetcher = options.fetchImpl ?? fetch;

  const response = await fetcher(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(8000),
    headers: {
      Authorization: authorization,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bodyBytes.byteLength),
      TTL: String(ttl),
      Urgency: "high",
      Topic: safePayload.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "engram-attention",
    },
    body: new Uint8Array(bodyBytes),
  });

  const status = response.status;
  const gone = status === 404 || status === 410;
  return { status, gone, ok: status >= 200 && status < 300, host: new URL(endpoint).host };
}

const pushId = () => `eps_${randomUUID().replaceAll("-", "")}`;

export function publicPushSubscription(row: any) {
  return {
    id: row.id,
    deviceLabel: row.device_label ?? "Browser device",
    createdAt: iso(row.created_at),
    lastUsedAt: iso(row.last_used_at),
  };
}

export async function listReviewerPushState(
  orgId: number,
  reviewerEmail: string,
  db: postgres.Sql,
) {
  const vapid = await getOrCreateVapidKeys(db);
  const rows = await db`SELECT id, device_label, created_at, last_used_at
    FROM execution_push_subscriptions
    WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail}
    ORDER BY created_at DESC`;
  return {
    supported: true,
    publicKey: vapid.publicKey,
    subscriptions: rows.map(publicPushSubscription),
  };
}

export async function saveReviewerPushSubscription(
  orgId: number,
  reviewerEmail: string,
  reviewerMemberId: number | string,
  raw: unknown,
  db: postgres.Sql,
  options: { allowLoopbackForTest?: boolean } = {},
) {
  const parsed = await parsePushSubscriptionInput(raw, options);
  const vapid = await getOrCreateVapidKeys(db);
  const row = await db.begin(async tx => {
    const existing = await tx`SELECT id FROM execution_push_subscriptions
      WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail} AND endpoint_hash = ${parsed.endpointHash}`;
    if (!existing[0]) {
      const count = await tx`SELECT count(*)::int AS n FROM execution_push_subscriptions
        WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail}`;
      if (Number(count[0]?.n) >= MAX_SUBSCRIPTIONS_PER_REVIEWER) {
        throw new ExecutionAttentionError(
          "Remove an unused push device before adding another",
          409,
          "push_limit_reached",
        );
      }
    }
    const upserted = await tx`INSERT INTO execution_push_subscriptions
      (id, org_id, reviewer_email, reviewer_member_id, endpoint, endpoint_hash, p256dh, auth, device_label)
      VALUES (${pushId()}, ${orgId}, ${reviewerEmail}, ${reviewerMemberId}, ${parsed.endpoint}, ${parsed.endpointHash}, ${parsed.p256dh}, ${parsed.auth}, ${parsed.deviceLabel})
      ON CONFLICT (org_id, reviewer_email, endpoint_hash)
      DO UPDATE SET
        reviewer_member_id = EXCLUDED.reviewer_member_id,
        endpoint = EXCLUDED.endpoint,
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        device_label = COALESCE(EXCLUDED.device_label, execution_push_subscriptions.device_label)
      RETURNING id, device_label, created_at, last_used_at`;
    return upserted[0];
  });
  return {
    publicKey: vapid.publicKey,
    subscription: publicPushSubscription(row),
  };
}

export async function removeReviewerPushSubscription(
  orgId: number,
  reviewerEmail: string,
  raw: unknown,
  db: postgres.Sql,
  options: { allowLoopbackForTest?: boolean } = {},
) {
  const input = object(raw);
  only(input, ["id", "endpoint"]);
  let deleted = 0;
  if (input.id !== undefined && input.id !== null && input.id !== "") {
    if (typeof input.id !== "string" || !/^eps_[a-f0-9]{32}$/.test(input.id)) {
      throw new ExecutionAttentionError("Invalid push subscription ID");
    }
    const rows = await db`DELETE FROM execution_push_subscriptions
      WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail} AND id = ${input.id}
      RETURNING id`;
    deleted = rows.length;
  } else if (input.endpoint !== undefined && input.endpoint !== null && input.endpoint !== "") {
    const endpoint = validatePushEndpoint(input.endpoint, options);
    const rows = await db`DELETE FROM execution_push_subscriptions
      WHERE org_id = ${orgId} AND reviewer_email = ${reviewerEmail} AND endpoint_hash = ${hashSecret(endpoint)}
      RETURNING id`;
    deleted = rows.length;
  } else {
    throw new ExecutionAttentionError("Provide subscription id or endpoint to unsubscribe");
  }
  return { removed: deleted > 0, count: deleted };
}

export async function dispatchPushToReviewer(
  orgId: number,
  reviewerEmail: string,
  reviewerMemberId: number | string | null,
  payload: PushNotificationPayload,
  db: postgres.Sql,
  options: PushSendOptions = {},
): Promise<{ sent: number; removed: number; failed: number }> {
  const rows = await db`SELECT s.*
    FROM execution_push_subscriptions s
    JOIN org_members m ON m.id = s.reviewer_member_id AND m.org_id = s.org_id AND m.email = s.reviewer_email
    WHERE s.org_id = ${orgId}
      AND s.reviewer_email = ${reviewerEmail}
      AND (${reviewerMemberId ?? null}::bigint IS NULL OR s.reviewer_member_id = ${reviewerMemberId ?? null}::bigint)
      AND m.role IN ('owner','member')`;
  if (!rows.length) return { sent: 0, removed: 0, failed: 0 };

  const vapid = await getOrCreateVapidKeys(db);
  let sent = 0,
    removed = 0,
    failed = 0;
  const succeededIds: string[] = [];
  const goneIds: string[] = [];

  await Promise.all(
    rows.map(async row => {
      try {
        const res = await sendEncryptedWebPush(
          { endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth },
          payload,
          vapid,
          options,
        );
        if (res.ok) {
          sent++;
          succeededIds.push(row.id);
        } else if (res.gone) {
          removed++;
          goneIds.push(row.id);
        } else {
          failed++;
          console.warn(`[web-push] delivery failed org=${orgId} host=${res.host} status=${res.status}`);
        }
      } catch (error) {
        failed++;
        const code = error instanceof Error ? error.name || "error" : "error";
        console.warn(`[web-push] delivery error org=${orgId} error=${code}`);
      }
    }),
  );

  if (goneIds.length) {
    await db`DELETE FROM execution_push_subscriptions WHERE org_id = ${orgId} AND id IN ${db(goneIds)}`.catch(
      () => {},
    );
  }
  if (succeededIds.length) {
    await db`UPDATE execution_push_subscriptions SET last_used_at = clock_timestamp() WHERE org_id = ${orgId} AND id IN ${db(succeededIds)}`.catch(
      () => {},
    );
  }
  return { sent, removed, failed };
}
