import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type postgres from "postgres";
import { authenticateRequest, createSession } from "./auth";
import { runWithContext } from "./context";
import { serializeSessionCookie } from "./cookies";
import { sql } from "./db";
import { sha256 } from "./hash";
import { ensurePersonalOrg, getOrg, memberInOrg } from "./orgs";
import { canDelete, canWrite, isHuman, type TokenRecord } from "./policies";
import { processingOrg } from "./privacy";
import { classifyRemoteMessage } from "./remote-format";
import {
  CloudHostError,
  createCloudHost,
  listCloudHosts,
  setCloudHostPowerState,
  terminateCloudHost,
} from "./cloud-hosts";
import {
  HANDOFF_MAX_BODY_BYTES,
  RemoteHandoffError,
  claimRemoteHandoff,
  completeRemoteHandoff,
  createRemoteHandoff,
  failRemoteHandoff,
  listRemoteHandoffTargets,
  listRemoteHandoffs,
} from "./remote-handoffs";
import { authenticateCookie, hasConsoleHeader } from "./web";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const MAX_BODY_BYTES = 8192;
const HEX_32 = /^[0-9a-f]{64}$/i;
const INVALID_TEXT = /[\p{Cc}\p{Cs}]/u;
const DEFAULT_CAPS = 0x07; // VIEW | DECIDE | STEER. Only engramd can grant additional rights.
const METHODS = new Map([
  ["/api/remote/devices", "GET"],
  ["/api/remote/revocations", "GET"],
  ["/api/remote/pairing/offer", "POST"],
  ["/api/remote/pairing/complete", "POST"],
  ["/api/remote/pairing/claim", "POST"],
  ["/api/remote/pairing/exchange", "POST"],
  ["/api/remote/relay-token", "POST"],
  ["/api/remote/wakeup", "POST"],
  ["/api/remote/structure-message", "POST"],
]);
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: HEADERS });

interface RelayClaims {
  routing_id: string;
  role: "host" | "controller";
  host_id: string;
  device_id: string;
  org_id: string;
  aud: string;
  exp_unix_s: number;
}

function validRelayId(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && Buffer.byteLength(value) <= 256 && !INVALID_TEXT.test(value);
}

// Keep the field order, lowercase hex and exact signed ASCII segment in sync
// with crates/edith-relay/src/auth.rs. The secret is the raw UTF-8 env value.
export function mintRelayRoutingToken(secret: string, claims: RelayClaims): string {
  const { routing_id, role, host_id, device_id, org_id, aud, exp_unix_s } = claims;
  if (!secret || typeof routing_id !== "string" || !HEX_32.test(routing_id) ||
      (role !== "host" && role !== "controller") || ![host_id, device_id, org_id, aud].every(validRelayId) ||
      !Number.isSafeInteger(exp_unix_s) || exp_unix_s < 0) {
    throw new Error("Invalid relay token parameters");
  }
  const payload = Buffer.from(JSON.stringify({
    routing_id: routing_id.toLowerCase(), role, host_id, device_id, org_id, aud, exp_unix_s,
  })).toString("base64url");
  const tag = createHmac("sha256", secret).update(payload, "ascii").digest("base64url");
  return `${payload}.${tag}`;
}

class RemoteError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type Body = Record<string, unknown>;

async function readBody(req: Request, maxBytes = MAX_BODY_BYTES): Promise<Body> {
  if (Number(req.headers.get("content-length")) > maxBytes) throw new RemoteError("Request is too large", 413);
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (req.body) {
    for await (const chunk of req.body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new RemoteError("Request is too large", 413);
      chunks.push(chunk);
    }
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new RemoteError("Expected JSON object");
}

function field(value: unknown, name: string, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || INVALID_TEXT.test(value)) {
    throw new RemoteError(`Invalid ${name}`);
  }
  return value.trim();
}

function hex32(value: unknown, name: string): string {
  if (typeof value !== "string" || !HEX_32.test(value)) throw new RemoteError(`Invalid ${name}`);
  return value.toLowerCase();
}

function isLocalhostHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
}

function socketUrl(value: unknown): string | null {
  if (value == null) return null;
  const url = field(value, "WebSocket URL", 2048);
  const parsed = URL.parse(url);
  if (!parsed || !/^wss?:\/\//i.test(url) || parsed.username || parsed.password ||
      url.includes("?") || url.includes("#")) throw new RemoteError("Invalid WebSocket URL");
  if (parsed.protocol === "ws:" && !isLocalhostHost(parsed.hostname)) {
    throw new RemoteError("WebSocket URL must use wss:// outside localhost");
  }
  return url;
}

const MAX_PENDING_OFFERS_PER_ORG = 20;
const MAX_ACTIVE_DEVICES_PER_ORG = 100;

// Explicit projection for both list and completion. Key material, offer hashes
// and actor email are never returned as part of a device listing.
function displayDevice(row: postgres.Row) {
  return {
    id: row.id, label: row.label, kind: row.kind, displayProfile: row.display_profile,
    sigAlg: row.sig_alg, hostId: row.host_id, capsMask: row.caps_mask,
    createdAt: row.created_at, revokedAt: row.revoked_at, lastSeenAt: row.last_seen_at,
  };
}

function actorEmail(actor: TokenRecord): string | null {
  return actor.email ?? actor.issuedByEmail ?? null;
}

async function offerPairing(db: postgres.Sql, actor: TokenRecord, body: Body) {
  const hostId = body.hostId;
  if (!validRelayId(hostId)) throw new RemoteError("Invalid hostId");
  const hostEd25519PubHex = hex32(body.hostEd25519PubHex, "hostEd25519PubHex");
  const hostX25519PubHex = hex32(body.hostX25519PubHex, "hostX25519PubHex");
  const relayUrl = socketUrl(body.relayUrl);
  const lanUrl = socketUrl(body.lanUrl);
  const email = actorEmail(actor);
  if (!email) throw new RemoteError("Account email required to create pairing offer", 403);
  const id = randomBytes(16).toString("hex");
  const hostProvidedHash = body.pairingCodeHash !== undefined ? hex32(body.pairingCodeHash, "pairingCodeHash") : null;
  const pairingCode = hostProvidedHash ? null : randomBytes(32).toString("base64url");
  const pairingCodeHash = hostProvidedHash ?? sha256(pairingCode!);
  await db`DELETE FROM remote_pairing_sessions WHERE org_id = ${actor.orgId} AND expires_at <= now()`;
  const [countRow] = await db`SELECT count(*) AS count FROM remote_pairing_sessions
    WHERE org_id = ${actor.orgId} AND redeemed_at IS NULL AND expires_at > now()`;
  if (Number(countRow?.count ?? 0) >= MAX_PENDING_OFFERS_PER_ORG) {
    throw new RemoteError("Too many active pairing offers", 429);
  }
  const [offer] = await db`INSERT INTO remote_pairing_sessions (
      id, org_id, host_id, pairing_code_hash, host_ed25519_pub_hex, host_x25519_pub_hex,
      relay_url, lan_url, created_by_email, expires_at
    ) VALUES (
      ${id}, ${actor.orgId}, ${hostId}, ${pairingCodeHash}, ${hostEd25519PubHex}, ${hostX25519PubHex},
      ${relayUrl}, ${lanUrl}, ${email}, now() + interval '5 minutes'
    ) RETURNING expires_at`;
  return reply({
    id, hostId, hostEd25519PubHex, hostX25519PubHex, relayUrl, lanUrl,
    ...(pairingCode ? { pairingCode } : {}),
    expiresAt: offer.expires_at,
  }, 201);
}

function parseControllerRegistration(body: Body) {
  const hash = sha256(field(body.pairingCode, "pairingCode", 128));
  const label = field(body.label, "label", 160);
  const kind = field(body.kind ?? "browser", "kind", 40);
  const displayProfile = body.displayProfile ?? "RichMobile";
  if (displayProfile !== "RichMobile" && displayProfile !== "Epaper296x128") throw new RemoteError("Invalid displayProfile");
  const sigAlg = body.sigAlg ?? "Ed25519";
  if (sigAlg !== "Ed25519" && sigAlg !== "EcdsaP256") throw new RemoteError("Invalid sigAlg");
  const verifyKey = field(body.verifyKeyHex, "verifyKeyHex", 130).toLowerCase();
  const keyPattern = sigAlg === "Ed25519" ? HEX_32 : /^(?:0[23][0-9a-f]{64}|04[0-9a-f]{128})$/;
  if (!keyPattern.test(verifyKey)) throw new RemoteError("Invalid verifyKeyHex");
  const x25519 = hex32(body.x25519PubHex, "x25519PubHex");
  const routingIdHash = body.routingId !== undefined ? sha256(hex32(body.routingId, "routingId")) : null;
  return { hash, label, kind, displayProfile, sigAlg, verifyKey, x25519, routingIdHash };
}

async function claimPairing(db: postgres.Sql, body: Body) {
  const reg = parseControllerRegistration(body);
  const id = randomBytes(16).toString("hex");
  const claimSecret = randomBytes(32).toString("base64url");
  const claimSecretHash = sha256(claimSecret);

  const result = await db.begin(async tx => {
    const [offer] = await tx`SELECT * FROM remote_pairing_sessions
      WHERE pairing_code_hash = ${reg.hash} AND redeemed_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1 FOR UPDATE`;
    if (!offer || !offer.created_by_email) {
      throw new RemoteError("Pairing offer is invalid, expired or already used", 409);
    }
    const orgId = Number(offer.org_id);
    const ownerEmail = String(offer.created_by_email);
    const org = await getOrg(orgId, tx as unknown as postgres.Sql);
    if (!org || org.provisioningStatus !== "ready") {
      throw new RemoteError("Pairing offer is invalid, expired or already used", 409);
    }
    const member = await memberInOrg(orgId, ownerEmail, tx as unknown as postgres.Sql);
    if (!member) {
      throw new RemoteError("Pairing offer is invalid, expired or already used", 409);
    }
    const [activeCount] = await tx`SELECT count(*) AS count FROM remote_paired_devices
      WHERE org_id = ${orgId} AND revoked_at IS NULL`;
    if (Number(activeCount?.count ?? 0) >= MAX_ACTIVE_DEVICES_PER_ORG) {
      throw new RemoteError("Paired device limit reached for this workspace", 429);
    }
    const [device] = await tx`INSERT INTO remote_paired_devices (
        id, org_id, user_email, label, kind, display_profile, sig_alg, verify_key_hex, x25519_pub_hex, host_id, caps_mask, routing_id_hash, host_bound_email
      ) VALUES (
        ${id}, ${orgId}, ${ownerEmail}, ${reg.label}, ${reg.kind}, ${reg.displayProfile}, ${reg.sigAlg}, ${reg.verifyKey}, ${reg.x25519}, ${offer.host_id}, ${DEFAULT_CAPS}, ${reg.routingIdHash}, ${ownerEmail}
      ) RETURNING *`;
    const [claimed] = await tx`UPDATE remote_pairing_sessions
      SET redeemed_at = clock_timestamp(), redeemed_device_id = ${id}, claim_secret_hash = ${claimSecretHash}
      WHERE id = ${offer.id} AND redeemed_at IS NULL RETURNING id`;
    if (!claimed) throw new RemoteError("Pairing offer is invalid, expired or already used", 409);
    return {
      offerId: String(offer.id),
      claimSecret,
      device: displayDevice(device),
      hostEd25519PubHex: offer.host_ed25519_pub_hex,
      hostX25519PubHex: offer.host_x25519_pub_hex,
      relayUrl: offer.relay_url,
      lanUrl: offer.lan_url,
    };
  });
  return reply(result, 201);
}

async function exchangePairingSession(
  db: postgres.Sql,
  body: Body,
  sessionFactory: typeof createSession = createSession,
) {
  const offerId = field(body.offerId, "offerId", 64).toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(offerId)) throw new RemoteError("Invalid offerId");
  const claimSecret = field(body.claimSecret, "claimSecret", 128);
  const claimHash = sha256(claimSecret);

  const outcome = await db.begin(async tx => {
    const [offer] = await tx`SELECT * FROM remote_pairing_sessions WHERE id = ${offerId} FOR UPDATE`;
    if (!offer || !offer.claim_secret_hash || offer.session_exchanged_at) {
      throw new RemoteError("Pairing session is invalid or already completed", 409);
    }
    const expected = Buffer.from(String(offer.claim_secret_hash), "hex");
    const actual = Buffer.from(claimHash, "hex");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new RemoteError("Invalid pairing claim", 401);
    }
    if (new Date(offer.expires_at).getTime() <= Date.now()) {
      await tx`UPDATE remote_pairing_sessions SET claim_secret_hash = NULL WHERE id = ${offer.id}`;
      throw new RemoteError("Pairing offer expired", 409);
    }
    if (!offer.host_approved_at) {
      return { waiting: true as const };
    }
    const [device] = await tx`SELECT id, revoked_at FROM remote_paired_devices
      WHERE org_id = ${Number(offer.org_id)} AND id = ${offer.redeemed_device_id}`;
    if (!device || device.revoked_at) {
      await tx`UPDATE remote_pairing_sessions SET claim_secret_hash = NULL WHERE id = ${offer.id}`;
      throw new RemoteError("Device was revoked", 409);
    }
    const [burned] = await tx`UPDATE remote_pairing_sessions
      SET session_exchanged_at = clock_timestamp(), claim_secret_hash = NULL
      WHERE id = ${offer.id} AND session_exchanged_at IS NULL RETURNING id`;
    if (!burned) {
      throw new RemoteError("Pairing session is invalid or already completed", 409);
    }
    const org = await getOrg(Number(offer.org_id), tx as unknown as postgres.Sql);
    if (!org || org.provisioningStatus !== "ready") {
      throw new RemoteError("Workspace unavailable", 503);
    }
    const member = await memberInOrg(org.id, String(offer.created_by_email), tx as unknown as postgres.Sql);
    if (!member) {
      throw new RemoteError("forbidden", 403);
    }
    return { waiting: false as const, org, member };
  });

  if (outcome.waiting) {
    return reply({ status: "awaiting_confirmation" }, 202);
  }
  if (outcome.org.kind !== "personal") {
    await ensurePersonalOrg(outcome.member.email, db).catch(() => {});
  }
  const session = await sessionFactory({
    orgId: outcome.org.id,
    name: outcome.member.email,
    role: outcome.member.role,
    email: outcome.member.email,
  });
  return Response.json(
    {
      status: "confirmed",
      email: outcome.member.email,
      role: outcome.member.role,
      org: {
        id: outcome.org.id,
        name: outcome.org.name,
        slug: outcome.org.slug,
        kind: outcome.org.kind,
      },
    },
    {
      status: 200,
      headers: {
        ...HEADERS,
        "Set-Cookie": serializeSessionCookie(session),
      },
    },
  );
}

async function completePairing(db: postgres.Sql, actor: TokenRecord, body: Body) {
  if (!isHuman(actor)) throw new RemoteError("Human session required to pair a controller device", 403);
  const email = actor.email;
  if (!email) throw new RemoteError("Account email required to pair a controller device", 403);
  const reg = parseControllerRegistration(body);
  const id = randomBytes(16).toString("hex");

  // Serialize concurrent redemptions and roll back the claim if insertion fails.
  // This only records the mirror. Trust enrollment still requires host confirmation.
  const result = await db.begin(async tx => {
    const [activeCount] = await tx`SELECT count(*) AS count FROM remote_paired_devices
      WHERE org_id = ${actor.orgId} AND revoked_at IS NULL`;
    if (Number(activeCount?.count ?? 0) >= MAX_ACTIVE_DEVICES_PER_ORG) {
      throw new RemoteError("Paired device limit reached for this workspace", 429);
    }
    const [offer] = await tx`UPDATE remote_pairing_sessions SET redeemed_at = clock_timestamp()
      WHERE org_id = ${actor.orgId} AND pairing_code_hash = ${reg.hash}
        AND created_by_email = ${email}
        AND redeemed_at IS NULL AND expires_at > now() RETURNING *`;
    if (!offer) throw new RemoteError("Pairing offer is invalid, expired or already used", 409);
    const [device] = await tx`INSERT INTO remote_paired_devices (
        id, org_id, user_email, label, kind, display_profile, sig_alg, verify_key_hex, x25519_pub_hex, host_id, caps_mask, routing_id_hash, host_bound_email
      ) VALUES (
        ${id}, ${actor.orgId}, ${email}, ${reg.label}, ${reg.kind}, ${reg.displayProfile}, ${reg.sigAlg}, ${reg.verifyKey}, ${reg.x25519}, ${offer.host_id}, ${DEFAULT_CAPS}, ${reg.routingIdHash}, ${offer.created_by_email}
      ) RETURNING *`;
    await tx`UPDATE remote_pairing_sessions SET redeemed_device_id = ${id}
      WHERE org_id = ${actor.orgId} AND id = ${offer.id}`;
    return {
      device: displayDevice(device), hostEd25519PubHex: offer.host_ed25519_pub_hex,
      hostX25519PubHex: offer.host_x25519_pub_hex, relayUrl: offer.relay_url, lanUrl: offer.lan_url,
    };
  });
  return reply(result, 201);
}

function relayToken(actor: TokenRecord, device: postgres.Row, body: Body) {
  const secret = process.env.EDITH_RELAY_SECRET;
  const aud = process.env.EDITH_RELAY_AUD ?? "edith-relay";
  if (!secret?.trim() || secret.trim() === "unset" || !validRelayId(aud)) {
    throw new RemoteError("Relay is not configured", 503);
  }
  // The peers derive this ID locally. The pairing secret never reaches the gateway.
  const routingId = hex32(body.routingId, "routingId");
  const role = body.role ?? "controller";
  if (role !== "host" && role !== "controller") throw new RemoteError("Invalid role");
  if (role === "host") {
    const ownerEmail = device.host_bound_email ?? device.user_email ?? null;
    if (actor.kind !== "token" || !ownerEmail || actorEmail(actor) !== ownerEmail) {
      throw new RemoteError("Host credential required", 403);
    }
  } else if (!isHuman(actor) || !actor.email || device.user_email !== actor.email) {
    throw new RemoteError("Device owner session required", 403);
  }
  if (device.routing_id_hash && sha256(routingId) !== device.routing_id_hash) {
    throw new RemoteError("Invalid routingId for this device", 403);
  }
  const exp = Math.floor(Date.now() / 1000) + 600;
  const token = mintRelayRoutingToken(secret, {
    routing_id: routingId, role, host_id: device.host_id, device_id: device.id, org_id: String(actor.orgId), aud, exp_unix_s: exp,
  });
  return { token, expiresAt: new Date(exp * 1000).toISOString() };
}

function validateRelayAdminUrl(raw: string | undefined): string | null {
  if (!raw || INVALID_TEXT.test(raw)) return null;
  const parsed = URL.parse(raw);
  if (!parsed || parsed.username || parsed.password || raw.includes("?") || raw.includes("#")) return null;
  if (parsed.protocol === "https:") return parsed.origin;
  if (parsed.protocol === "http:" && isLocalhostHost(parsed.hostname)) return parsed.origin;
  return null;
}

async function pushRelayRevocation(deviceId: string, fetchImpl: typeof fetch): Promise<boolean> {
  const origin = validateRelayAdminUrl(process.env.EDITH_RELAY_ADMIN_URL);
  const secret = process.env.EDITH_RELAY_SECRET;
  if (!origin || !secret?.trim() || secret.trim() === "unset") return false;
  const token = createHmac("sha256", secret).update("edith-relay-admin-v1").digest("hex");
  try {
    const response = await fetchImpl(`${origin}/admin/revocations`, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ device_id: deviceId }),
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return false;
    }
    const payload = await response.json().catch(() => null);
    return payload !== null && typeof payload === "object" && (payload as Record<string, unknown>).ok === true;
  } catch {
    return false;
  }
}

interface RemoteDependencies {
  db?: postgres.Sql;
  authenticate?: (req: Request) => Promise<TokenRecord | null>;
  fetchImpl?: typeof fetch;
  createSession?: typeof createSession;
}

export async function handleRemoteDevicesApi(req: Request, deps: RemoteDependencies = {}): Promise<Response> {
  try {
    const db = deps.db ?? sql;
    const path = new URL(req.url).pathname;

    // Public 1-step pairing endpoints (require X-Engram-Console CSRF header).
    // Possession of the QR code alone cannot mint a session until the authenticated
    // Mac host explicitly calls POST /api/remote/pairing/offer/:id/approve.
    if (path === "/api/remote/pairing/claim" || path === "/api/remote/pairing/exchange") {
      if (req.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405, headers: { ...HEADERS, Allow: "POST" } });
      if (!hasConsoleHeader(req.headers)) return reply({ error: "forbidden" }, 403);
      const body = await readBody(req);
      if (path === "/api/remote/pairing/claim") return await claimPairing(db, body);
      return await exchangePairingSession(db, body, deps.createSession ?? createSession);
    }

    const bearer = req.headers.has("authorization");
    const authenticate = deps.authenticate ?? (bearer ? authenticateRequest : authenticateCookie);
    const actor = await authenticate(req);
    if (!actor) return reply({ error: "unauthorized" }, 401);
    if (!bearer && !hasConsoleHeader(req.headers)) return reply({ error: "forbidden" }, 403);
    const expected = req.headers.get("x-engram-workspace");
    if (expected && expected !== String(actor.orgId)) return reply({ error: "The selected workspace changed." }, 409);
    // Memory connector OAuth scopes do not confer device management authority.
    if (actor.kind === "oauth") return reply({ error: "forbidden" }, 403);
    const approveOfferId = path.match(/^\/api\/remote\/pairing\/offer\/([0-9a-f]{32})\/approve$/)?.[1];
    const offerId = path.match(/^\/api\/remote\/pairing\/offer\/([0-9a-f]{32})$/)?.[1];
    const hostActionMatch = path.match(/^\/api\/remote\/hosts\/([a-zA-Z0-9_-]{1,128})\/(wake|sleep)$/);
    const hostId = path.match(/^\/api\/remote\/hosts\/([a-zA-Z0-9_-]{1,128})$/)?.[1];
    const isHostsRoot = path === "/api/remote/hosts";
    const handoffActionMatch = path.match(/^\/api\/remote\/handoffs\/([a-zA-Z0-9_-]{1,128})\/(claim|complete|fail)$/);
    const isHandoffTargets = path === "/api/remote/handoffs/targets";
    const isHandoffsRoot = path === "/api/remote/handoffs";
    const id = path.match(/^\/api\/remote\/devices\/([^/]+)$/)?.[1];
    const method = approveOfferId ? "POST" : offerId ? "GET" : METHODS.get(path);
    const allowed = isHostsRoot || isHandoffsRoot
      ? ["GET", "POST"]
      : isHandoffTargets
        ? ["GET"]
        : hostActionMatch || handoffActionMatch
          ? ["POST"]
          : hostId
            ? ["DELETE"]
            : id
              ? ["DELETE", "PATCH"]
              : method
                ? [method]
                : [];
    if (!allowed.length) return reply({ error: "not found" }, 404);
    if (!allowed.includes(req.method)) {
      return Response.json({ error: "method not allowed" }, { status: 405, headers: { ...HEADERS, Allow: allowed.join(", ") } });
    }

    const writer = isHuman(actor) || (actor.kind === "token" && actor.role === "agent");
    if (req.method !== "GET" && (!writer || actor.canWrite !== true)) return reply({ error: "forbidden" }, 403);
    const org = await getOrg(actor.orgId, db);
    if (!org || org.provisioningStatus !== "ready") return reply({ error: "Workspace unavailable" }, 503);
    if (isHostsRoot && req.method === "GET") {
      return await listCloudHosts({ db, actor, orgPolicies: org.policies as unknown as Record<string, unknown>, fetchImpl: deps.fetchImpl });
    }
    if (isHandoffTargets && req.method === "GET") {
      return await listRemoteHandoffTargets({ db, actor });
    }
    if (isHandoffsRoot && req.method === "GET") {
      return await listRemoteHandoffs({ db, actor }, new URL(req.url).searchParams);
    }
    if (req.method === "GET") {
      if (offerId) {
        const email = actorEmail(actor);
        if (!email) return reply({ error: "forbidden" }, 403);
        const [offer] = await db`SELECT id, host_id, relay_url, created_by_email, expires_at, redeemed_at, redeemed_device_id,
            CASE WHEN expires_at <= now() THEN 1 ELSE 0 END AS is_expired
          FROM remote_pairing_sessions WHERE org_id = ${actor.orgId} AND id = ${offerId}`;
        if (!offer) return reply({ error: "Pairing offer not found" }, 404);
        if (!offer.created_by_email || offer.created_by_email !== email) {
          return reply({ error: "forbidden" }, 403);
        }
        let status: "pending" | "redeemed" | "expired" = "pending";
        let device: Record<string, unknown> | null = null;
        if (offer.redeemed_at) {
          status = "redeemed";
          if (offer.redeemed_device_id) {
            const [row] = await db`SELECT id, label, kind, display_profile, sig_alg, verify_key_hex, x25519_pub_hex,
                host_id, caps_mask, created_at, revoked_at, last_seen_at
              FROM remote_paired_devices WHERE org_id = ${actor.orgId} AND id = ${offer.redeemed_device_id}`;
            if (row) {
              device = {
                ...displayDevice(row),
                verifyKeyHex: row.verify_key_hex,
                x25519PubHex: row.x25519_pub_hex,
              };
            }
          }
        } else if (Number(offer.is_expired) === 1) {
          status = "expired";
        }
        return reply({
          id: offer.id,
          hostId: offer.host_id,
          relayUrl: offer.relay_url,
          expiresAt: offer.expires_at,
          status,
          device,
        });
      }
      if (path === "/api/remote/revocations") {
        let rows: postgres.Row[];
        if (isHuman(actor)) {
          rows = actor.role === "owner"
            ? await db`SELECT id FROM remote_paired_devices WHERE org_id = ${actor.orgId} AND revoked_at IS NOT NULL ORDER BY revoked_at DESC, id`
            : await db`SELECT id FROM remote_paired_devices WHERE org_id = ${actor.orgId} AND user_email = ${actor.email} AND revoked_at IS NOT NULL ORDER BY revoked_at DESC, id`;
        } else if (actor.kind === "token") {
          const email = actorEmail(actor);
          if (!email) return reply({ error: "forbidden" }, 403);
          rows = await db`SELECT id FROM remote_paired_devices
            WHERE org_id = ${actor.orgId} AND (host_bound_email = ${email} OR user_email = ${email}) AND revoked_at IS NOT NULL
            ORDER BY revoked_at DESC, id`;
        } else {
          return reply({ error: "forbidden" }, 403);
        }
        return reply({ revokedDeviceIds: rows.map(row => String(row.id)) });
      }
      if (!isHuman(actor)) return reply({ error: "forbidden" }, 403);
      const rows = actor.role === "owner"
        ? await db`SELECT id, label, kind, display_profile, sig_alg, host_id, caps_mask, created_at, revoked_at, last_seen_at
            FROM remote_paired_devices WHERE org_id = ${actor.orgId} ORDER BY created_at DESC, id`
        : await db`SELECT id, label, kind, display_profile, sig_alg, host_id, caps_mask, created_at, revoked_at, last_seen_at
            FROM remote_paired_devices WHERE org_id = ${actor.orgId} AND user_email = ${actor.email} ORDER BY created_at DESC, id`;
      return reply({ devices: rows.map(displayDevice) });
    }
    if (!canWrite(actor, org.policies)) return reply({ error: "forbidden" }, 403);
    const hostCtx = { db, actor, orgPolicies: org.policies as unknown as Record<string, unknown>, fetchImpl: deps.fetchImpl };
    if (isHostsRoot && req.method === "POST") {
      const body = await readBody(req);
      return await createCloudHost(hostCtx, body);
    }
    if (isHandoffsRoot && req.method === "POST") {
      if (!isHuman(actor)) return reply({ error: "Human authentication required to create a handoff" }, 403);
      const body = await readBody(req, HANDOFF_MAX_BODY_BYTES);
      return await createRemoteHandoff({ db, actor }, body);
    }
    if (handoffActionMatch) {
      const body = await readBody(req);
      const [, handoffId, action] = handoffActionMatch;
      if (action === "claim") return await claimRemoteHandoff({ db, actor }, handoffId, body);
      if (action === "complete") return await completeRemoteHandoff({ db, actor }, handoffId, body);
      return await failRemoteHandoff({ db, actor }, handoffId, body);
    }
    if (hostActionMatch) {
      return await setCloudHostPowerState(hostCtx, hostActionMatch[1], hostActionMatch[2] as "wake" | "sleep");
    }
    if (hostId && req.method === "DELETE") {
      return await terminateCloudHost(hostCtx, hostId);
    }
    if (approveOfferId) {
      const email = actorEmail(actor);
      if (!email) return reply({ error: "forbidden" }, 403);
      const [approved] = await db`UPDATE remote_pairing_sessions
        SET host_approved_at = COALESCE(host_approved_at, clock_timestamp())
        WHERE org_id = ${actor.orgId} AND id = ${approveOfferId}
          AND created_by_email = ${email} AND redeemed_at IS NOT NULL AND expires_at > now()
        RETURNING id, host_approved_at`;
      if (!approved) return reply({ error: "Pairing offer cannot be approved" }, 409);
      return reply({ ok: true, id: approved.id, approvedAt: approved.host_approved_at });
    }
    if (id && req.method === "PATCH") {
      // Only the host's account can mirror its grants, even for workspace owners.
      const email = actorEmail(actor);
      if (!email) return reply({ error: "forbidden" }, 403);
      const { capsMask } = await readBody(req);
      if (typeof capsMask !== "number" || !Number.isInteger(capsMask) ||
          capsMask < 1 || capsMask > 31 || (capsMask & 1) !== 1) {
        throw new RemoteError("Invalid capsMask", 400);
      }
      const [existing] = await db`SELECT id, display_profile FROM remote_paired_devices
        WHERE org_id = ${actor.orgId} AND id = ${id} AND revoked_at IS NULL AND host_bound_email = ${email}`;
      if (!existing) return reply({ error: "Device not found" }, 404);
      if (existing.display_profile === "Epaper296x128" && (capsMask & ~0x07) !== 0) {
        throw new RemoteError("Invalid capsMask", 400);
      }
      const [row] = await db`UPDATE remote_paired_devices SET caps_mask = ${capsMask}
        WHERE org_id = ${actor.orgId} AND id = ${id} AND revoked_at IS NULL AND host_bound_email = ${email}
          AND (display_profile != 'Epaper296x128' OR ${capsMask} <= 7)
        RETURNING id, label, kind, display_profile, sig_alg, host_id, caps_mask, created_at, revoked_at, last_seen_at`;
      if (!row) return reply({ error: "Device not found" }, 404);
      return reply({ ok: true, device: displayDevice(row) });
    }
    if (id) {
      if (!isHuman(actor) || !canDelete(actor, org.policies)) return reply({ error: "forbidden" }, 403);
      const [row] = actor.role === "owner"
        ? await db`UPDATE remote_paired_devices SET revoked_at = COALESCE(revoked_at, clock_timestamp())
            WHERE org_id = ${actor.orgId} AND id = ${id} RETURNING id`
        : await db`UPDATE remote_paired_devices SET revoked_at = COALESCE(revoked_at, clock_timestamp())
            WHERE org_id = ${actor.orgId} AND id = ${id} AND user_email = ${actor.email} RETURNING id`;
      if (!row) return reply({ error: "Device not found" }, 404);
      const relayRevoked = await pushRelayRevocation(id, deps.fetchImpl ?? globalThis.fetch);
      return reply({
        ok: true,
        revocationScope: relayRevoked ? "account_and_relay" : "account_mirror",
        relayRevoked,
        hostRevocationPending: true,
      });
    }
    const body = await readBody(req);
    if (path === "/api/remote/structure-message") {
      if (!isHuman(actor)) return reply({ error: "forbidden" }, 403);
      const rawText = typeof body.text === "string" ? body.text : "";
      if (!rawText.trim() || rawText.length > 8192) {
        throw new RemoteError("Invalid text", 400);
      }
      const runtime = typeof body.runtime === "string" ? body.runtime.slice(0, 64) : undefined;
      const effectiveOrg = await processingOrg(org, actor);
      const presentation = await runWithContext(
        { org: effectiveOrg, token: actor, dataSql: db },
        () => classifyRemoteMessage({ text: rawText, runtime }, { orgId: effectiveOrg.id }),
      );
      return reply({ ok: true, presentation });
    }
    if (path === "/api/remote/pairing/offer") return await offerPairing(db, actor, body);
    if (path === "/api/remote/pairing/complete") return await completePairing(db, actor, body);
    const deviceId = field(body.deviceId, "deviceId", 256);
    // Hold the active row through signing so revocation cannot commit between
    // the authorization check and minting a new token.
    const result = await db.begin(async tx => {
      const [device] = await tx`SELECT id, host_id, user_email, host_bound_email, routing_id_hash FROM remote_paired_devices
        WHERE org_id = ${actor.orgId} AND id = ${deviceId} AND revoked_at IS NULL FOR SHARE`;
      if (!device) throw new RemoteError("Device not found", 404);
      if (path === "/api/remote/wakeup") {
        if (!isHuman(actor) || !actor.email || device.user_email !== actor.email) {
          throw new RemoteError("Device owner session required", 403);
        }
        return { ok: true, queued: false, reason: "push_optional" };
      }
      return relayToken(actor, device, body);
    });
    return reply(result);
  } catch (error) {
    if (error instanceof RemoteError || error instanceof CloudHostError || error instanceof RemoteHandoffError) return reply({ error: error.message }, error.status);
    console.error("[remote-devices] request failed");
    return reply({ error: "Remote devices are temporarily unavailable" }, 503);
  }
}
