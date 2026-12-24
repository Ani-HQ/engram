import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, createHmac } from "node:crypto";
import type postgres from "postgres";
import { handleRemoteDevicesApi, mintRelayRoutingToken } from "../gateway/src/remote-devices";
import { REMOTE_DEVICES_SCHEMA_VERSION } from "../gateway/src/remote-devices-schema";
import { assertRuntimeSchema, isSchemaCurrent, markSchemaReady } from "../gateway/src/provisioning-schema";
import { normalizeToken, type TokenRecord } from "../gateway/src/policies";
import { handleWeb } from "../gateway/src/web";
import { devFetch } from "../web/dev-server";
import { createRemoteControlClient, encodeRelayMsg } from "../web/remote-control-client.js";
import initProto, { compute_fan_out_json, compute_op_digest_hex, WasmNoiseInitiator } from "../web/vendor/edith-proto-wasm/edith_proto.js";

const original = new Map(["EDITH_RELAY_SECRET", "EDITH_RELAY_AUD", "EDITH_RELAY_ADMIN_URL", "EDITH_RELAY_WS_ORIGIN"].map(key => [key, process.env[key]]));
afterEach(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const member = normalizeToken({ name: "Ada", orgId: 7, kind: "session", email: "ada@example.test", role: "member", canWrite: true });
const other = { ...member, orgId: 8 };
const host = { hostId: "build-mac", hostEd25519PubHex: "ab".repeat(32), hostX25519PubHex: "cd".repeat(32), relayUrl: "wss://relay.example.test/ws" };
const controller = { label: "Phone", kind: "phone", sigAlg: "Ed25519", verifyKeyHex: "ac".repeat(32), x25519PubHex: "bd".repeat(32) };
const routingId = "ef".repeat(32);

function request(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://edith.example.test${path}`, {
    method, headers: { "Content-Type": "application/json", "X-Engram-Console": "1", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// Execute the handler's parameterized predicates, RETURNING clauses and transactions
// offline. SQLite uses database locking and different clock expressions.
function fixture(fetchImpl?: typeof fetch) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE orgs (id PRIMARY KEY, brain_db, data_db, home_dir, created_at DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO orgs (id, brain_db, data_db, home_dir) VALUES
      (7, 'brain_org_7', 'brain_org_7', 'org-7'), (8, 'brain_org_8', 'brain_org_8', 'org-8');
    CREATE TABLE remote_pairing_sessions (
      id PRIMARY KEY, org_id, host_id, pairing_code_hash UNIQUE, host_ed25519_pub_hex, host_x25519_pub_hex,
      relay_url, lan_url, created_by_email, expires_at, redeemed_at, redeemed_device_id, created_at DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE remote_paired_devices (
      id PRIMARY KEY, org_id, user_email, label, kind, display_profile, sig_alg, verify_key_hex, x25519_pub_hex,
      host_id, caps_mask, routing_id_hash, host_bound_email, created_at DEFAULT CURRENT_TIMESTAMP, revoked_at, last_seen_at
    );
  `);
  const query = (strings: TemplateStringsArray, ...values: (string | number | null)[]) => {
    const sql = strings.join("?")
      .replace(" FOR SHARE", "")
      .replace("now() + interval '5 minutes'", "datetime('now', '+5 minutes')")
      .replaceAll("clock_timestamp()", "CURRENT_TIMESTAMP").replaceAll("now()", "CURRENT_TIMESTAMP");
    return db.query(sql).all(...values);
  };
  const sql = Object.assign(query, {
    async begin(fn: (tx: typeof query) => Promise<unknown>) {
      db.exec("BEGIN");
      try {
        const result = await fn(query);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  }) as unknown as postgres.Sql;

  async function send(req: Request, actor: TokenRecord | null = member) {
    const response = await handleRemoteDevicesApi(req, { db: sql, authenticate: async () => actor, fetchImpl });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    return response;
  }

  async function call(path: string, body?: unknown, actor: TokenRecord = member, headers: Record<string, string> = {}) {
    const method = path.startsWith("devices/") ? "DELETE" : body === undefined ? "GET" : "POST";
    const response = await send(request("/api/remote/" + path, method, body, headers), actor);
    return { status: response.status, data: await response.json() };
  }

  function patch(id: string, body: unknown, actor: TokenRecord = member) {
    const req = request(`/api/remote/devices/${id}`, "PATCH", body);
    if (actor.kind !== "session") {
      req.headers.set("Authorization", "Bearer example");
      req.headers.delete("X-Engram-Console");
    }
    return send(req, actor);
  }

  return { call, send, patch, db, [Symbol.dispose]() { db.close(); } };
}

describe("relay token compatibility", () => {
  // Generated by auth::mint_routing_token with the claims in auth.rs's external
  // signature test, serialized in Rust struct order.
  const claims = {
    routing_id: "ab".repeat(32), role: "controller" as const, host_id: "host",
    device_id: "client", org_id: "org", aud: "relay", exp_unix_s: 4102444800,
  };
  test("matches the Rust serialization and auth tag byte for byte", () => {
    const token = mintRelayRoutingToken("test-key", claims);
    expect(token).toBe("eyJyb3V0aW5nX2lkIjoiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYiIsInJvbGUiOiJjb250cm9sbGVyIiwiaG9zdF9pZCI6Imhvc3QiLCJkZXZpY2VfaWQiOiJjbGllbnQiLCJvcmdfaWQiOiJvcmciLCJhdWQiOiJyZWxheSIsImV4cF91bml4X3MiOjQxMDI0NDQ4MDB9.qZnth6HJafsxONAW0eAxuq7kubVp8dnW8QfdjtL77hA");
    const [payload, signature] = token.split(".");
    expect(Buffer.from(payload, "base64url").toString()).toBe(JSON.stringify(claims));
    expect(signature).toBe(createHmac("sha256", "test-key").update(payload, "ascii").digest("base64url"));
  });

  test("rejects malformed routes and invalid relay identifiers", () => {
    for (const invalid of [{ routing_id: "ab" }, { host_id: "bad\n" }, { aud: " " }, { device_id: "é".repeat(129) }]) {
      expect(() => mintRelayRoutingToken("key", { ...claims, ...invalid })).toThrow();
    }
    expect(() => mintRelayRoutingToken("", claims)).toThrow();
  });
});

describe("remote device mirror", () => {
  test("the provisioner records the remote schema version and runtime rejects stale mirrors", async () => {
    // Round-trip the actual version columns and parameters so this fixture also
    // covers newly registered features without copying the entire version list.
    const state: Record<string, unknown> = {};
    const db = (async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const insert = parts[0].match(/INSERT INTO engram_schema_state \(id, (.*?)\) VALUES/);
      if (!insert) return [state];
      insert[1].split(", ").forEach((name, index) => { state[name] = values[index]; });
      return [];
    }) as unknown as postgres.Sql;
    await markSchemaReady(db);
    expect(state.remote_devices_version).toBe(REMOTE_DEVICES_SCHEMA_VERSION);
    expect(await isSchemaCurrent(db)).toBe(true);
    await expect(assertRuntimeSchema(db)).resolves.toBeUndefined();
    state.remote_devices_version = REMOTE_DEVICES_SCHEMA_VERSION - 1;
    expect(await isSchemaCurrent(db)).toBe(false);
    await expect(assertRuntimeSchema(db)).rejects.toThrow("provisioner");
  });

  test("requires authentication, cookie CSRF protection, a matching workspace and write authority", async () => {
    const anonymous = await handleRemoteDevicesApi(request("/api/remote/devices"));
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("Cache-Control")).toBe("no-store");
    expect(anonymous.headers.get("X-Content-Type-Options")).toBe("nosniff");
    using f = fixture();
    expect((await f.call("devices", undefined, member, { "x-engram-workspace": "8" })).status).toBe(409);
    expect((await f.call("pairing/offer", host, member, { "x-engram-console": "" })).status).toBe(403);
    expect((await f.call("devices", undefined, { ...member, canWrite: false })).status).toBe(200);
    for (const actor of [{ ...member, canWrite: false }, { ...member, role: "guest" } as unknown as TokenRecord,
      { ...member, kind: "oauth" as const }, normalizeToken({ name: "agent", orgId: 7, canWrite: false })]) {
      for (const path of ["pairing/offer", "pairing/complete", "devices/example", "relay-token", "wakeup"]) {
        expect((await f.call(path, {}, actor)).status).toBe(403);
      }
    }
    expect((await f.call("pairing/offer", { ...host, hostX25519PubHex: "00" })).status).toBe(400);
    expect((await f.call("pairing/offer", { ...host, relayUrl: "wss://alice:secret@example.test" })).status).toBe(400);
    expect((await f.call("pairing/offer", { ...host, extra: "a".repeat(8192) })).status).toBe(413);
  });

  test("stores only a hash, checks account and expiry, and consumes the offer once in the device transaction", async () => {
    using f = fixture();
    const offered = await f.call("pairing/offer", { ...host, orgId: 8, transcript: "never store this" });
    expect(offered.status).toBe(201);
    const { pairingCode } = offered.data;
    const row = f.db.query("SELECT *, unixepoch(expires_at) - unixepoch(created_at) AS ttl FROM remote_pairing_sessions").get() as any;
    expect(row.ttl).toBe(300);
    expect(row.org_id).toBe(7);
    expect(row.pairing_code_hash).toBe(createHash("sha256").update(pairingCode).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(pairingCode);
    expect(JSON.stringify(row)).not.toContain("never store this");
    const input = { ...controller, pairingCode, capsMask: 63, hostId: "override", orgId: 8 };
    expect((await f.call("pairing/complete", input, other)).status).toBe(409);
    expect((await f.call("pairing/complete", input, { ...member, email: "bob@example.test" })).status).toBe(409);
    expect((await f.call("pairing/complete", { ...input, verifyKeyHex: "00" })).status).toBe(400);

    f.db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON remote_paired_devices BEGIN SELECT RAISE(ABORT, 'private failure'); END");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await f.call("pairing/complete", input);
      expect(failed.status).toBe(503);
      expect(JSON.stringify(failed.data)).not.toContain("private failure");
      expect(log.mock.calls).toEqual([["[remote-devices] request failed"]]);
    } finally {
      log.mockRestore();
    }
    f.db.exec("DROP TRIGGER fail_insert");
    const result = await f.call("pairing/complete", input);
    expect(result.status).toBe(201);
    expect(result.data.device).toMatchObject({ label: "Phone", hostId: host.hostId, capsMask: 7, revokedAt: null });
    expect(result.data.device.id).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(result.data)).not.toContain(pairingCode);
    expect((await f.call("pairing/complete", input)).status).toBe(409);
    const devices = (await f.call("devices")).data.devices;
    expect(devices).toEqual([result.data.device]);
    expect(JSON.stringify(devices)).not.toContain(controller.verifyKeyHex);
    expect((await f.call("devices", undefined, other)).data.devices).toEqual([]);
    const expired = await f.call("pairing/offer", host);
    f.db.exec("UPDATE remote_pairing_sessions SET expires_at = CURRENT_TIMESTAMP");
    expect((await f.call("pairing/complete", { ...input, pairingCode: expired.data.pairingCode })).status).toBe(409);
  });

  test("binds tokens to the active device and workspace, and blocks relay and wakeup after revocation", async () => {
    using f = fixture();
    const { pairingCode } = (await f.call("pairing/offer", host)).data;
    const paired = await f.call("pairing/complete", {
      ...controller, pairingCode, sigAlg: "EcdsaP256", verifyKeyHex: "04" + "42".repeat(64),
    });
    const deviceId = paired.data.device.id;
    const body = { deviceId, routingId, orgId: 8, hostId: "override", aud: "override", exp_unix_s: 1 };
    delete process.env.EDITH_RELAY_SECRET;
    expect((await f.call("relay-token", body)).status).toBe(503);
    process.env.EDITH_RELAY_SECRET = "  test secret π  ";
    delete process.env.EDITH_RELAY_AUD;
    for (const path of ["relay-token", "wakeup", "devices/" + deviceId]) {
      expect((await f.call(path, body, other)).status).toBe(404);
    }
    expect((await f.call("relay-token", { ...body, role: "admin" })).status).toBe(400);
    expect((await f.call("relay-token", { ...body, role: "host" })).status).toBe(403);
    const now = Math.floor(Date.now() / 1000);
    const { token, expiresAt } = (await f.call("relay-token", body)).data;
    const [payload, tag] = token.split(".");
    expect(tag).toBe(createHmac("sha256", process.env.EDITH_RELAY_SECRET).update(payload).digest("base64url"));
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(claims).toEqual({ routing_id: routingId, role: "controller", host_id: host.hostId, device_id: deviceId,
      org_id: "7", aud: "edith-relay", exp_unix_s: Date.parse(expiresAt) / 1000 });
    expect(claims.exp_unix_s).toBeGreaterThanOrEqual(now + 600);
    expect(claims.exp_unix_s).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 600);
    process.env.EDITH_RELAY_AUD = "local-relay";
    const daemon = normalizeToken({ name: "host", orgId: 7, kind: "token", canWrite: true, issuedByEmail: "ada@example.test" });
    const otherDaemon = normalizeToken({ name: "other-agent", orgId: 7, kind: "token", canWrite: true, issuedByEmail: "bob@example.test" });
    const bob = { ...member, email: "bob@example.test" };
    // Non-owner colleague cannot list, revoke, or mint tokens for Ada's device.
    expect((await f.call("devices", undefined, bob)).data.devices).toEqual([]);
    expect((await f.call("devices/" + deviceId, undefined, bob)).status).toBe(404);
    expect((await f.call("relay-token", body, bob)).status).toBe(403);
    expect((await f.call("relay-token", { ...body, role: "host" }, otherDaemon, { authorization: "Bearer example", "x-engram-console": "" })).status).toBe(403);
    expect((await f.call("pairing/offer", { ...host, relayUrl: "ws://insecure.example.test/ws" })).status).toBe(400);
    const minted = await f.call("relay-token", { ...body, role: "host" }, daemon, { authorization: "Bearer example", "x-engram-console": "" });
    expect(JSON.parse(Buffer.from(minted.data.token.split(".")[0], "base64url").toString())).toMatchObject({ role: "host", aud: "local-relay" });
    expect((await f.call("wakeup", body)).data).toEqual({ ok: true, queued: false, reason: "push_optional" });
    expect((await f.call("devices/" + deviceId)).status).toBe(200);
    expect((await f.call("devices/" + deviceId)).status).toBe(200);
    expect((await f.call("devices")).data.devices[0].revokedAt).toBeTruthy();
    expect((await f.call("relay-token", body)).status).toBe(404);
    expect((await f.call("wakeup", body)).status).toBe(404);
  });

  test("pushes revocations to the relay admin endpoint and falls back cleanly on errors or invalid URLs", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let behavior: () => Promise<Response> = async () => Response.json({ ok: true });
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return await behavior();
    }) as typeof fetch;

    using f = fixture(mockFetch);
    const pairDevice = async (label: string) => {
      const { pairingCode } = (await f.call("pairing/offer", host)).data;
      const paired = await f.call("pairing/complete", { ...controller, label, pairingCode });
      return paired.data.device.id as string;
    };

    const devOk = await pairDevice("Push OK");
    process.env.EDITH_RELAY_SECRET = "  relay admin secret  ";
    process.env.EDITH_RELAY_ADMIN_URL = "https://relay-admin.example.test/ignored/path";
    const expectedToken = createHmac("sha256", process.env.EDITH_RELAY_SECRET).update("edith-relay-admin-v1").digest("hex");

    const okRes = await f.call("devices/" + devOk);
    expect(okRes.status).toBe(200);
    expect(okRes.data).toEqual({
      ok: true, revocationScope: "account_and_relay", relayRevoked: true, hostRevocationPending: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://relay-admin.example.test/admin/revocations");
    expect(calls[0].init?.method).toBe("POST");
    expect(new Headers(calls[0].init?.headers).get("authorization")).toBe(`Bearer ${expectedToken}`);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ device_id: devOk });
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);

    // Localhost HTTP is allowed.
    const devLocal = await pairDevice("Push Local");
    process.env.EDITH_RELAY_ADMIN_URL = "http://127.0.0.1:8788";
    const localRes = await f.call("devices/" + devLocal);
    expect(localRes.data).toEqual({
      ok: true, revocationScope: "account_and_relay", relayRevoked: true, hostRevocationPending: true,
    });
    expect(calls[1].url).toBe("http://127.0.0.1:8788/admin/revocations");

    // Non-2xx relay response still succeeds in the DB mirror.
    const dev500 = await pairDevice("Push 500");
    behavior = async () => new Response("nope", { status: 500 });
    const errStatusRes = await f.call("devices/" + dev500);
    expect(errStatusRes.status).toBe(200);
    expect(errStatusRes.data).toEqual({
      ok: true, revocationScope: "account_mirror", relayRevoked: false, hostRevocationPending: true,
    });

    // Network/timeout rejection does not fail the DB revocation.
    const devThrow = await pairDevice("Push Throw");
    behavior = async () => { throw new Error("timeout"); };
    const throwRes = await f.call("devices/" + devThrow);
    expect(throwRes.status).toBe(200);
    expect(throwRes.data).toEqual({
      ok: true, revocationScope: "account_mirror", relayRevoked: false, hostRevocationPending: true,
    });

    // Unsafe admin URLs are skipped without calling fetch.
    const callsBeforeUnsafe = calls.length;
    for (const badUrl of [
      "http://relay.example.test",
      "https://user:pass@relay.example.test",
      "https://relay.example.test?foo=1",
      "https://relay.example.test#frag",
    ]) {
      process.env.EDITH_RELAY_ADMIN_URL = badUrl;
      const res = await f.call("devices/" + devOk);
      expect(res.status).toBe(200);
      expect(res.data.relayRevoked).toBe(false);
    }
    expect(calls).toHaveLength(callsBeforeUnsafe);
  });

  test("scopes GET /api/remote/revocations to owners, owning members, and bound host tokens", async () => {
    using f = fixture();
    const bob = { ...member, email: "bob@example.test" };
    const owner = { ...member, email: "owner@example.test", role: "owner" as const };
    const hostTokenAda = normalizeToken({ name: "ada-host", orgId: 7, kind: "token", canWrite: false, issuedByEmail: "ada@example.test" });
    const hostTokenBob = normalizeToken({ name: "bob-host", orgId: 7, kind: "token", canWrite: false, issuedByEmail: "bob@example.test" });
    const unrelatedNoEmailToken = normalizeToken({ name: "unscoped-agent", orgId: 7, kind: "token", canWrite: false });
    const oauthActor = { ...member, kind: "oauth" as const };

    const pair = async (actor: TokenRecord, label: string) => {
      const { pairingCode } = (await f.call("pairing/offer", host, actor)).data;
      return (await f.call("pairing/complete", { ...controller, label, pairingCode }, actor)).data.device.id as string;
    };

    const adaRevoked = await pair(member, "Ada old");
    const adaActive = await pair(member, "Ada active");
    const bobRevoked = await pair(bob, "Bob old");
    const otherOrgRevoked = await pair(other, "Other org old");

    expect((await f.call("devices/" + adaRevoked, undefined, member)).status).toBe(200);
    expect((await f.call("devices/" + bobRevoked, undefined, bob)).status).toBe(200);
    expect((await f.call("devices/" + otherOrgRevoked, undefined, other)).status).toBe(200);

    const ownerFeed = await f.call("revocations", undefined, owner);
    expect(ownerFeed.status).toBe(200);
    expect(new Set(ownerFeed.data.revokedDeviceIds)).toEqual(new Set([adaRevoked, bobRevoked]));
    expect(ownerFeed.data.revokedDeviceIds).not.toContain(adaActive);
    expect(ownerFeed.data.revokedDeviceIds).not.toContain(otherOrgRevoked);

    const adaFeed = await f.call("revocations", undefined, member);
    expect(adaFeed.status).toBe(200);
    expect(adaFeed.data.revokedDeviceIds).toEqual([adaRevoked]);

    const adaHostFeed = await f.call("revocations", undefined, hostTokenAda, { authorization: "Bearer host", "x-engram-console": "" });
    expect(adaHostFeed.status).toBe(200);
    expect(adaHostFeed.data.revokedDeviceIds).toEqual([adaRevoked]);

    const bobHostFeed = await f.call("revocations", undefined, hostTokenBob, { authorization: "Bearer host", "x-engram-console": "" });
    expect(bobHostFeed.status).toBe(200);
    expect(bobHostFeed.data.revokedDeviceIds).toEqual([bobRevoked]);

    expect((await f.call("revocations", undefined, unrelatedNoEmailToken, { authorization: "Bearer agent", "x-engram-console": "" })).status).toBe(403);
    expect((await f.call("revocations", undefined, oauthActor, { authorization: "Bearer oauth", "x-engram-console": "" })).status).toBe(403);
  });

  test("exposes pairing offer status only to the creating owner and reveals redeemed public keys", async () => {
    using f = fixture();
    const offered = await f.call("pairing/offer", host, member);
    expect(offered.status).toBe(201);
    const { id: offerId, pairingCode } = offered.data;
    const daemonAda = normalizeToken({ name: "mac", orgId: 7, kind: "token", canWrite: true, issuedByEmail: "ada@example.test" });
    const daemonBob = normalizeToken({ name: "bob-mac", orgId: 7, kind: "token", canWrite: true, issuedByEmail: "bob@example.test" });
    const bob = { ...member, email: "bob@example.test" };

    const pending = await f.call(`pairing/offer/${offerId}`, undefined, daemonAda, { authorization: "Bearer host", "x-engram-console": "" });
    expect(pending.status).toBe(200);
    expect(pending.data).toMatchObject({ id: offerId, hostId: host.hostId, relayUrl: host.relayUrl, status: "pending", device: null });

    expect((await f.call(`pairing/offer/${offerId}`, undefined, bob)).status).toBe(403);
    expect((await f.call(`pairing/offer/${offerId}`, undefined, daemonBob, { authorization: "Bearer host", "x-engram-console": "" })).status).toBe(403);
    expect((await f.call(`pairing/offer/${offerId}`, undefined, other)).status).toBe(404);
    expect((await f.call("pairing/offer/not-an-offer-id", undefined, member)).status).toBe(404);

    const completed = await f.call("pairing/complete", { ...controller, pairingCode, routingId }, member);
    expect(completed.status).toBe(201);

    const redeemed = await f.call(`pairing/offer/${offerId}`, undefined, daemonAda, { authorization: "Bearer host", "x-engram-console": "" });
    expect(redeemed.status).toBe(200);
    expect(redeemed.data.status).toBe("redeemed");
    expect(redeemed.data.device).toMatchObject({
      id: completed.data.device.id,
      label: controller.label,
      kind: controller.kind,
      sigAlg: controller.sigAlg,
      verifyKeyHex: controller.verifyKeyHex,
      x25519PubHex: controller.x25519PubHex,
      hostId: host.hostId,
    });

    const expiredOffer = await f.call("pairing/offer", host, member);
    f.db.exec(`UPDATE remote_pairing_sessions SET expires_at = datetime('now', '-1 minute') WHERE id = '${expiredOffer.data.id}'`);
    const expired = await f.call(`pairing/offer/${expiredOffer.data.id}`, undefined, member);
    expect(expired.status).toBe(200);
    expect(expired.data).toMatchObject({ status: "expired", device: null });
  });
});

describe("PATCH /api/remote/devices/:id", () => {
  const daemon = normalizeToken({ name: "host", orgId: 7, kind: "token", canWrite: true, issuedByEmail: member.email });

  async function pair(f: ReturnType<typeof fixture>) {
    const { pairingCode } = (await f.call("pairing/offer", host)).data;
    const { data, status } = await f.call("pairing/complete", { ...controller, pairingCode });
    expect(status).toBe(201);
    expect(data.device.capsMask).toBe(7);
    return data.device;
  }

  for (const actor of [daemon, member]) {
    test(`mirrors only the mask for the bound host's ${actor.kind} and persists it in the device list`, async () => {
      using f = fixture();
      const device = await pair(f);
      for (const capsMask of [15, 23, 31, 7, 1]) {
        const response = await f.patch(device.id, { capsMask, hostId: "ignored", label: "ignored" }, actor);
        expect(response.status).toBe(200);
        const expected = { ...device, capsMask };
        expect(await response.json()).toEqual({ ok: true, device: expected });
        expect((await f.call("devices")).data.devices).toEqual([expected]);
      }
    });
  }

  test("requires an integer with VIEW and no ADMIN or higher bits", async () => {
    using f = fixture();
    const device = await pair(f);
    for (const capsMask of [0, 2, 30, 32, 39, 65, -1, 7.5, "15", null, undefined, true]) {
      const response = await f.patch(device.id, { capsMask });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid capsMask" });
    }
    expect((await f.call("devices")).data.devices).toEqual([device]);
  });

  test("enforces the Epaper296x128 capability ceiling (no PTY_WRITE or SPAWN)", async () => {
    using f = fixture();
    const { pairingCode } = (await f.call("pairing/offer", host)).data;
    const { data, status } = await f.call("pairing/complete", {
      ...controller,
      displayProfile: "Epaper296x128",
      pairingCode,
    });
    expect(status).toBe(201);
    const epaper = data.device;
    expect(epaper.displayProfile).toBe("Epaper296x128");
    for (const badMask of [9, 15, 17, 23, 31]) {
      const response = await f.patch(epaper.id, { capsMask: badMask }, daemon);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid capsMask" });
    }
    for (const okMask of [1, 3, 5, 7]) {
      const response = await f.patch(epaper.id, { capsMask: okMask }, daemon);
      expect(response.status).toBe(200);
      expect((await response.json()).device.capsMask).toBe(okMask);
    }
  });

  test("requires authentication, console CSRF protection, workspace pinning and a scoped writer", async () => {
    using f = fixture();
    const device = await pair(f);
    const path = `/api/remote/devices/${device.id}`;
    expect((await f.send(request(path, "PATCH", { capsMask: 15 }), null)).status).toBe(401);
    const noConsole = request(path, "PATCH", { capsMask: 15 });
    noConsole.headers.delete("X-Engram-Console");
    expect((await f.send(noConsole)).status).toBe(403);
    const mismatch = request(path, "PATCH", { capsMask: 15 }, { "X-Engram-Workspace": "8" });
    expect((await f.send(mismatch)).status).toBe(409);
    expect((await f.patch(device.id, { capsMask: 15 }, { ...member, orgId: 9 })).status).toBe(503);
    for (const actor of [
      { ...member, kind: "oauth" as const },
      { ...member, canWrite: false },
      { ...daemon, canWrite: false },
      { ...daemon, issuedByEmail: null },
    ]) {
      const response = await f.patch(device.id, { capsMask: 15 }, actor);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "forbidden" });
    }
    expect((await f.call("devices")).data.devices).toEqual([device]);
  });

  test("hides other hosts' devices even from workspace owners, and excludes missing or revoked rows", async () => {
    using f = fixture();
    const device = await pair(f);
    const bob = { ...member, email: "bob@example.test" };
    const owner = { ...member, role: "owner" as const, email: "owner@example.test" };
    const otherDaemon = { ...daemon, issuedByEmail: bob.email };
    async function expectMissing(id: string, actor: TokenRecord) {
      const response = await f.patch(id, { capsMask: 31 }, actor);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Device not found" });
    }
    for (const actor of [bob, otherDaemon, owner, other]) await expectMissing(device.id, actor);
    await expectMissing("missing", member);
    expect((await f.call("devices")).data.devices).toEqual([device]);
    expect((await f.call("devices/" + device.id, undefined, owner)).status).toBe(200);
    await expectMissing(device.id, daemon);
    expect((await f.call("devices")).data.devices[0].capsMask).toBe(7);
  });

  test("does not substitute the device user's email for a missing host binding", async () => {
    using f = fixture();
    const device = await pair(f);
    f.db.exec("UPDATE remote_paired_devices SET host_bound_email = NULL");
    expect((await f.patch(device.id, { capsMask: 15 }, daemon)).status).toBe(404);
    expect((await f.patch(device.id, { capsMask: 15 }, member)).status).toBe(404);
    expect((await f.call("devices")).data.devices).toEqual([device]);
  });

  test("advertises both methods on unsupported requests", async () => {
    using f = fixture();
    const response = await f.send(request("/api/remote/devices/example", "PUT"));
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("DELETE, PATCH");
  });
});

test("the web console consumes host records without creating sessions or displaying control JSON", async () => {
  const wasm = await import("../web/vendor/edith-proto-wasm/edith_proto.js");
  await initProto({ module_or_path: await Bun.file(new URL("../web/vendor/edith-proto-wasm/edith_proto_bg.wasm", import.meta.url)).arrayBuffer() });
  // Exercise the real relay and envelope decoders with an in-memory transport.
  const transport = spyOn(WasmNoiseInitiator, "from_static_secret").mockReturnValue({
    start: () => new Uint8Array(96), finish() {}, static_public_key: () => new Uint8Array(32),
    encrypt: bytes => Uint8Array.from(bytes), decrypt: bytes => Uint8Array.from(bytes),
    free() {}, [Symbol.dispose]() {},
  });
  const socket = Object.assign(new EventTarget(), { send() {}, close() {} });
  const client = createRemoteControlClient({
    wasmLoader: async () => wasm,
    apiFetch: async () => Response.json({ token: "test-only" }),
  });
  let seq = 0n;
  function packet(ciphertext: Uint8Array) {
    const header = { routing_id: Buffer.from(routingId, "hex"), session_epoch: 1n, seq: ++seq, flags: 0 };
    const data = encodeRelayMsg({ type: "Packet", header, ciphertext });
    socket.dispatchEvent(new MessageEvent("message", { data }));
  }
  function send(session_id: string, event: object) {
    const envelope = { session_id, session_epoch: "1", seq: String(seq), timestamp_ms: "1", body: { Event: event } };
    packet(Buffer.from(wasm.encode_envelope_hex(JSON.stringify(envelope), "RichMobile"), "hex"));
  }
  const text = (id: string, Text: string) => send(id, { Output: { Text } });
  try {
    const connected = client.connectLive({
      ...host, deviceId: "ab".repeat(16), routingId,
      webSocketFactory: () => {
        queueMicrotask(() => {
          socket.dispatchEvent(new Event("open"));
          packet(new Uint8Array(48));
          send("edith-host", { Status: { tier: "NativeRpc", status: "Running" } });
        });
        return socket as unknown as WebSocket;
      },
    });
    expect((await connected).ok).toBe(true);
    text("edith-host", "Host output");
    text("edith-host", '\x1eedith-session:{"label":"Host"}');
    const records = ['\x1eedith-host-catalog:{"agents":[]}', '\x1eedith-spawn-result:{"ok":true}', '\x1efuture:{"v":1}'];
    for (const record of records) {
      text("edith-host", record);
      text("unseen", record);
    }
    expect(client.getState()).toMatchObject({ sessions: [], activeSessionId: null, error: "" });
    send("real", { Status: { tier: "LivePty", status: "Running" } });
    text("real", '\x1eedith-session:{"label":"Shell","agent":"codex","repo":"team/site"}');
    for (const record of records) text("real", record);
    text("real", "\x1e" + records[0]);
    const state = client.getState();
    expect(state.activeSessionId).toBe("real");
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]).toMatchObject({ id: "real", label: "Shell", agent: "codex", repo: "team/site" });
    expect(state.sessions[0].items).toHaveLength(1);
    expect(state.sessions[0].items[0]).toMatchObject({ kind: "text", text: records[0] });
    expect(state.error).toBe("");
  } finally {
    client.dispose();
    transport.mockRestore();
  }
});

describe("app assets and offline preview", () => {
  for (const [name, serve] of [["gateway", handleWeb], ["demo", devFetch]] as const) {
    test(`${name} serves the vendored WASM and restricts relay CSP to app HTML`, async () => {
      const wasm = await serve(request("/vendor/edith-proto-wasm/edith_proto_bg.wasm"));
      expect(wasm.status).toBe(200);
      expect(wasm.headers.get("content-type")).toBe("application/wasm");
      expect(wasm.headers.get("x-content-type-options")).toBe("nosniff");
      expect(WebAssembly.validate(await wasm.arrayBuffer())).toBe(true);
      const csp = async (path = "/app") => (await serve(request(path, "HEAD"))).headers.get("content-security-policy")!;
      delete process.env.EDITH_RELAY_WS_ORIGIN;
      expect(await csp()).toContain("connect-src 'self';");
      for (const origin of ["wss://relay.example.test", "ws://127.0.0.1:8787"]) {
        process.env.EDITH_RELAY_WS_ORIGIN = origin;
        const policy = await csp();
        expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval';");
        expect(policy).toContain(`connect-src 'self' ${origin};`);
        const html = await (await serve(request("/app"))).text();
        const meta = html.match(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i)?.[0];
        expect(meta).toContain("script-src 'self' 'wasm-unsafe-eval';");
        expect(meta).toContain(`connect-src 'self' ${origin};`);
        expect(policy).toContain(name === "gateway" ? "frame-ancestors 'none'" : "frame-ancestors 'self'");
        const publicPolicy = await csp("/");
        expect(publicPolicy).toContain("script-src 'self';");
        expect(publicPolicy).toContain("connect-src 'self';");
      }
      for (const unsafe of ["https://relay.test", "wss://user@relay.test", "wss://relay.test/path", "ws://relay.test?q",
        "ws://relay.test#frag", "wss://*.test", "ws://a;script-src", "wss://a ws://b", "ws://a:65536"]) {
        process.env.EDITH_RELAY_WS_ORIGIN = unsafe;
        expect(await csp()).toContain("connect-src 'self';");
      }
    });
  }

  test("keeps all three control tiers, metrics and simulated credentials in the local demo", async () => {
    const demo = (path: string, method = "GET", body?: unknown) => devFetch(request("/api/remote/" + path, method, body));
    const response = await demo("demo-sessions");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const { sessions, metrics } = await response.json();
    const wasm = await devFetch(request("/vendor/edith-proto-wasm/edith_proto_bg.wasm"));
    await initProto({ module_or_path: await wasm.arrayBuffer() });
    expect(sessions).toHaveLength(3);
    expect(sessions[0]).toMatchObject({ tier: "NativeRpc", taint: 2, harness: "claude-code" });
    expect(sessions[0].gates[0].operation_digest).toBe(compute_op_digest_hex(JSON.stringify(sessions[0].gates[0].operation)));
    expect(sessions[0].items.some((i: any) => i.kind === "diff" && i.diff.includes("@@"))).toBe(true);
    expect(sessions[1]).toMatchObject({ tier: "LivePty", harness: "codex" });
    expect(sessions[1].terminal.lines.length).toBeGreaterThan(1);
    expect(sessions[2]).toMatchObject({ tier: "ObservedHook", harness: "antigravity", readOnly: true });
    expect(sessions[2].items.length).toBeGreaterThan(1);
    expect(JSON.parse(compute_fan_out_json(metrics.meanNeglectMs, metrics.meanInteractionMs))).toEqual({
      fan_out: metrics.fanOut, attention_demand: metrics.attentionDemand,
    });
    const offered = await (await demo("pairing/offer", "POST", {})).json();
    const completed = await (await demo("pairing/complete", "POST", { ...controller, pairingCode: offered.pairingCode })).json();
    const deviceId = completed.device.id;
    expect((await (await demo("devices")).json()).devices.some(device => device.id === deviceId)).toBe(true);
    const issued = await (await demo("relay-token", "POST", { deviceId, routingId })).json();
    expect(issued.demo).toBe(true);
    expect(issued.token).not.toContain(".");
    expect((await demo("devices/" + deviceId, "DELETE")).status).toBe(200);
    expect((await demo("relay-token", "POST", { deviceId, routingId })).status).toBe(404);
  });

  test("1-step QR claim + host approve + exchange issues a session once and never before confirmation", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(`
        CREATE TABLE orgs (id PRIMARY KEY, name, slug, kind, brain_db, data_db, home_dir, policies, provisioning_status, provisioning_error_code, created_at DEFAULT CURRENT_TIMESTAMP);
        INSERT INTO orgs (id, name, slug, kind, brain_db, data_db, home_dir, policies, provisioning_status) VALUES
          (7, 'Personal', 'me-ada', 'personal', 'brain_org_7', 'brain_org_7', 'org-7', '{}', 'ready');
        CREATE TABLE org_members (id PRIMARY KEY, org_id, email, role);
        INSERT INTO org_members (id, org_id, email, role) VALUES (1, 7, 'ada@example.test', 'owner');
        CREATE TABLE remote_pairing_sessions (
          id PRIMARY KEY, org_id, host_id, pairing_code_hash UNIQUE, host_ed25519_pub_hex, host_x25519_pub_hex,
          relay_url, lan_url, created_by_email, expires_at, redeemed_at, redeemed_device_id,
          claim_secret_hash, host_approved_at, session_exchanged_at, created_at DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE remote_paired_devices (
          id PRIMARY KEY, org_id, user_email, label, kind, display_profile, sig_alg, verify_key_hex, x25519_pub_hex,
          host_id, caps_mask, routing_id_hash, host_bound_email, created_at DEFAULT CURRENT_TIMESTAMP, revoked_at, last_seen_at
        );
      `);
      const query = (strings: TemplateStringsArray, ...values: (string | number | null)[]) => {
        const sqlText = strings.join("?")
          .replace(" FOR UPDATE", "")
          .replace(" FOR SHARE", "")
          .replace("now() + interval '5 minutes'", "datetime('now', '+5 minutes')")
          .replaceAll("clock_timestamp()", "CURRENT_TIMESTAMP")
          .replaceAll("now()", "CURRENT_TIMESTAMP");
        return db.query(sqlText).all(...values);
      };
      const sql = Object.assign(query, {
        async begin(fn: (tx: typeof query) => Promise<unknown>) {
          db.exec("BEGIN");
          try {
            const out = await fn(query);
            db.exec("COMMIT");
            return out;
          } catch (err) {
            db.exec("ROLLBACK");
            throw err;
          }
        },
      }) as unknown as postgres.Sql;

      const owner = normalizeToken({ name: "Ada", orgId: 7, kind: "session", email: "ada@example.test", role: "owner", canWrite: true });
      const stranger = normalizeToken({ name: "Bob", orgId: 7, kind: "session", email: "bob@example.test", role: "member", canWrite: true });

      const offeredRes = await handleRemoteDevicesApi(request("/api/remote/pairing/offer", "POST", host), { db: sql, authenticate: async () => owner });
      expect(offeredRes.status).toBe(201);
      const offered = await offeredRes.json();

      // Missing CSRF header rejected on public claim.
      const noCsrf = await handleRemoteDevicesApi(new Request("https://edith.example.test/api/remote/pairing/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...controller, pairingCode: offered.pairingCode }),
      }), { db: sql });
      expect(noCsrf.status).toBe(403);

      // Valid claim returns claimSecret + device, with NO session cookie.
      const claimRes = await handleRemoteDevicesApi(request("/api/remote/pairing/claim", "POST", {
        ...controller, pairingCode: offered.pairingCode,
      }), { db: sql });
      expect(claimRes.status).toBe(201);
      expect(claimRes.headers.get("Set-Cookie")).toBeNull();
      const claimed = await claimRes.json();
      expect(claimed.offerId).toBe(offered.id);
      expect(typeof claimed.claimSecret).toBe("string");

      // Wrong claimSecret rejected.
      const badSecret = await handleRemoteDevicesApi(request("/api/remote/pairing/exchange", "POST", {
        offerId: claimed.offerId, claimSecret: "wrong-secret",
      }), { db: sql, createSession: async () => "ens_" + "x".repeat(32) });
      expect(badSecret.status).toBe(401);

      // Before host approval: 202 awaiting_confirmation, NO cookie.
      const waitingRes = await handleRemoteDevicesApi(request("/api/remote/pairing/exchange", "POST", {
        offerId: claimed.offerId, claimSecret: claimed.claimSecret,
      }), { db: sql, createSession: async () => "ens_" + "x".repeat(32) });
      expect(waitingRes.status).toBe(202);
      expect(waitingRes.headers.get("Set-Cookie")).toBeNull();
      expect((await waitingRes.json()).status).toBe("awaiting_confirmation");

      // Non-owner cannot approve the offer.
      const deniedApprove = await handleRemoteDevicesApi(request(`/api/remote/pairing/offer/${offered.id}/approve`, "POST", {}), {
        db: sql, authenticate: async () => stranger,
      });
      expect(deniedApprove.status).toBe(409);

      // Offer owner approves on the Mac.
      const approveRes = await handleRemoteDevicesApi(request(`/api/remote/pairing/offer/${offered.id}/approve`, "POST", {}), {
        db: sql, authenticate: async () => owner,
      });
      expect(approveRes.status).toBe(200);
      expect((await approveRes.json()).ok).toBe(true);

      // Exchange succeeds once with session cookie.
      const minted = "ens_" + "a".repeat(32);
      const exchangeRes = await handleRemoteDevicesApi(request("/api/remote/pairing/exchange", "POST", {
        offerId: claimed.offerId, claimSecret: claimed.claimSecret,
      }), { db: sql, createSession: async () => minted });
      expect(exchangeRes.status).toBe(200);
      expect(exchangeRes.headers.get("Set-Cookie")).toContain(`engram_session=${minted}`);
      expect(await exchangeRes.json()).toMatchObject({
        status: "confirmed",
        email: "ada@example.test",
        role: "owner",
        org: { id: 7, name: "Personal" },
      });

      // Replay rejected.
      const replayRes = await handleRemoteDevicesApi(request("/api/remote/pairing/exchange", "POST", {
        offerId: claimed.offerId, claimSecret: claimed.claimSecret,
      }), { db: sql, createSession: async () => "ens_" + "b".repeat(32) });
      expect(replayRes.status).toBe(409);
    } finally {
      db.close();
    }
  });
});
