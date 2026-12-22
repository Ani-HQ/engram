import { beforeEach, describe, expect, test } from "bun:test";
import {
  buildApnsPayload,
  clearApnsCacheForTests,
  createApnsJwt,
  dispatchApnsToReviewer,
  parseApnsDeviceInput,
  readApnsConfig,
  sendApnsNotification,
  type ApnsConfig,
} from "../gateway/src/apns-push";
import { b64uDecode } from "../gateway/src/web-push";

async function generateTestApnsConfig(): Promise<{
  config: ApnsConfig;
  publicKey: CryptoKey;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const b64 = pkcs8.toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  const keyPem = `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----`;
  return {
    config: {
      keyPem,
      keyId: "TESTKEY123",
      teamId: "3ST4L4QFU7",
      bundleId: "computer.ani.edith.ios",
    },
    publicKey: pair.publicKey,
  };
}

function makeFakeDb(rows: any[]) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const db: any = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?").replace(/\s+/g, " ").trim();
      calls.push({ text, values });
      if (text.startsWith("SELECT d.*")) return rows;
      return [];
    },
    {
      calls,
    },
  );
  return db;
}

describe("APNs ES256 HTTP/2 delivery engine", () => {
  beforeEach(() => {
    clearApnsCacheForTests();
  });

  test("validates and normalizes APNs device registration input", () => {
    const validUpper = "AB".repeat(32);
    const parsed = parseApnsDeviceInput({
      deviceToken: validUpper,
      environment: "sandbox",
      deviceLabel: "Anirudh's iPhone",
    });
    expect(parsed.deviceToken).toBe(validUpper.toLowerCase());
    expect(parsed.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(parsed.environment).toBe("sandbox");
    expect(parsed.deviceLabel).toBe("Anirudh's iPhone");

    expect(() =>
      parseApnsDeviceInput({ deviceToken: "short", environment: "production" }),
    ).toThrow();
    expect(() =>
      parseApnsDeviceInput({ deviceToken: "zz".repeat(32), environment: "production" }),
    ).toThrow();
    expect(() =>
      parseApnsDeviceInput({ deviceToken: "ab".repeat(32), environment: "staging" }),
    ).toThrow();
    expect(() =>
      parseApnsDeviceInput({
        deviceToken: "ab".repeat(32),
        environment: "production",
        extra: "nope",
      }),
    ).toThrow();
  });

  test("reads APNs config from env and handles escaped newlines", () => {
    expect(readApnsConfig({})).toBeNull();
    const cfg = readApnsConfig({
      EDITH_APNS_KEY_PEM: "line1\\nline2",
      EDITH_APNS_KEY_ID: "K1",
      EDITH_APNS_TEAM_ID: "T1",
    });
    expect(cfg).toEqual({
      keyPem: "line1\nline2",
      keyId: "K1",
      teamId: "T1",
      bundleId: "computer.ani.edith.ios",
    });
  });

  test("creates a verifiable ES256 APNs provider JWT and caches it", async () => {
    const { config, publicKey } = await generateTestApnsConfig();
    const jwt1 = await createApnsJwt(config, 1_700_000_000_000);
    const jwt2 = await createApnsJwt(config, 1_700_000_060_000);
    expect(jwt2).toBe(jwt1);

    const parts = jwt1.split(".");
    expect(parts).toHaveLength(3);
    const header = JSON.parse(b64uDecode(parts[0], "header").toString("utf8"));
    const claims = JSON.parse(b64uDecode(parts[1], "claims").toString("utf8"));
    expect(header).toEqual({ alg: "ES256", kid: "TESTKEY123" });
    expect(claims).toEqual({ iss: "3ST4L4QFU7", iat: 1_700_000_000 });

    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      b64uDecode(parts[2], "sig"),
      Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
    );
    expect(verified).toBe(true);
  });

  test("buildApnsPayload keeps lock-screen copy generic and uses exact categories", () => {
    const perm = buildApnsPayload({
      kind: "attention_permission",
      requestId: "ear_11111111111111111111111111111111",
      workspaceId: 1,
      productLabel: "Claude Code",
      pendingCount: 3,
      tag: "engram-req-1",
    }) as any;
    expect(perm.aps.category).toBe("EDITH_PERMISSION");
    expect(perm.aps.alert.title).toBe("Claude Code · Permission");
    expect(perm.aps.alert.body).toBe("Open Edith to review the request.");
    expect(perm.aps.badge).toBe(3);
    expect(perm.aps.sound).toBe("default");
    expect(perm.aps["thread-id"]).toBe("edith-attention");
    expect(perm.edith).toEqual({
      kind: "attention_permission",
      requestId: "ear_11111111111111111111111111111111",
      workspaceId: 1,
    });

    const question = buildApnsPayload({
      kind: "attention_question",
      requestId: "ear_22222222222222222222222222222222",
      workspaceId: 2,
    }) as any;
    expect(question.aps.category).toBe("EDITH_QUESTION");
    expect(question.aps.alert.title).toBe("An agent has a question");
    expect(question.aps.alert.body).toBe("Open Edith to review the request.");

    const testPush = buildApnsPayload({
      kind: "attention_test",
      workspaceId: 1,
    }) as any;
    expect(testPush.aps.category).toBeUndefined();
    expect(testPush.aps.alert.title).toBe("Edith push alerts active");
  });

  test("sendApnsNotification passes JWT, collapseId, and payload to sender", async () => {
    const { config } = await generateTestApnsConfig();
    let captured: any = null;
    const res = await sendApnsNotification(
      {
        id: "ead_01",
        deviceToken: "ab".repeat(32),
        environment: "sandbox",
        bundleId: "computer.ani.edith.ios",
        deviceLabel: "iPhone",
      },
      { kind: "attention_permission", requestId: "ear_abc", tag: "engram req/1" },
      config,
      {
        nowMs: 1_700_000_000_000,
        ttlSeconds: 120,
        sendImpl: async (device, jwt, payload, opts) => {
          captured = { device, jwt, payload, opts };
          return { status: 200, ok: true, gone: false, environment: device.environment };
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(captured.jwt.split(".")).toHaveLength(3);
    expect(captured.opts.expiration).toBe(1_700_000_120);
    expect(captured.opts.collapseId).toBe("engramreq1");
    expect(captured.payload.aps.category).toBe("EDITH_PERMISSION");
  });

  test("dispatchApnsToReviewer tracks sent, removed (410/400 BadDeviceToken), and failed (500)", async () => {
    const { config } = await generateTestApnsConfig();
    const rows = [
      { id: "ead_ok", device_token: "11".repeat(32), environment: "sandbox", bundle_id: config.bundleId },
      { id: "ead_410", device_token: "22".repeat(32), environment: "production", bundle_id: config.bundleId },
      { id: "ead_400", device_token: "33".repeat(32), environment: "sandbox", bundle_id: config.bundleId },
      { id: "ead_500", device_token: "44".repeat(32), environment: "sandbox", bundle_id: config.bundleId },
    ];
    const db = makeFakeDb(rows);
    const result = await dispatchApnsToReviewer(
      1,
      "ani@example.com",
      7,
      { kind: "attention_test" },
      db,
      {
        config,
        sendImpl: async device => {
          if (device.id === "ead_ok") return { status: 200, ok: true, gone: false, environment: device.environment };
          if (device.id === "ead_410") return { status: 410, ok: false, gone: true, reason: "Unregistered", environment: device.environment };
          if (device.id === "ead_400") return { status: 400, ok: false, gone: true, reason: "BadDeviceToken", environment: device.environment };
          return { status: 500, ok: false, gone: false, reason: "InternalServerError", environment: device.environment };
        },
      },
    );
    expect(result).toEqual({ sent: 1, removed: 2, failed: 1 });
    expect(db.calls.some((c: any) => c.text.startsWith("DELETE FROM execution_apns_devices"))).toBe(true);
    expect(db.calls.some((c: any) => c.text.startsWith("UPDATE execution_apns_devices SET last_used_at"))).toBe(true);
  });

  test("dispatchApnsToReviewer is a no-op when unconfigured", async () => {
    const db = makeFakeDb([]);
    const result = await dispatchApnsToReviewer(
      1,
      "ani@example.com",
      null,
      { kind: "attention_test" },
      db,
      { config: null },
    );
    expect(result).toEqual({ sent: 0, removed: 0, failed: 0 });
    expect(db.calls).toHaveLength(0);
  });
});
