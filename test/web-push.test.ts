import { createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { formatNotificationBody } from "../gateway/src/execution-attention";
import {
  b64uDecode,
  b64uEncode,
  createVapidAuthorization,
  encryptWebPushPayload,
  generateVapidKeyPair,
  parsePushSubscriptionInput,
  sendEncryptedWebPush,
  validatePushEndpoint,
} from "../gateway/src/web-push";
import { detectPushEnvironment, pushNotificationsView } from "../web/push-notifications-view.js";

function hmac(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/**
 * Independent RFC 8291 browser-side decryption to prove wire interoperability.
 */
async function decryptAsBrowserUa(
  packet: Buffer,
  uaPrivateKey: CryptoKey,
  uaPublicBytes: Buffer,
  authSecret: Buffer,
): Promise<string> {
  const salt = packet.subarray(0, 16);
  const rs = packet.readUInt32BE(16);
  expect(rs).toBe(4096);
  const idlen = packet.readUInt8(20);
  expect(idlen).toBe(65);
  const asPublicBytes = packet.subarray(21, 21 + idlen);
  const ciphertextWithTag = packet.subarray(21 + idlen);

  const asPublicKey = await crypto.subtle.importKey(
    "raw",
    asPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = Buffer.from(
    await crypto.subtle.deriveBits({ name: "ECDH", public: asPublicKey }, uaPrivateKey, 256),
  );
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "ascii"),
    uaPublicBytes,
    asPublicBytes,
    Buffer.from([0x01]),
  ]);
  const ikm = hmac(prkKey, keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0", "ascii"), Buffer.from([0x01])]),
  ).subarray(0, 16);
  const nonce = hmac(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: nonce\0", "ascii"), Buffer.from([0x01])]),
  ).subarray(0, 12);

  const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
  const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  expect(padded[padded.length - 1]).toBe(0x02);
  return padded.subarray(0, padded.length - 1).toString("utf8");
}

describe("zero-dependency RFC 8291/8292 Web Push engine", () => {
  test("strictly allowlists official HTTPS push providers and blocks SSRF targets", () => {
    expect(validatePushEndpoint("https://web.push.apple.com/Q12345")).toBe(
      "https://web.push.apple.com/Q12345",
    );
    expect(validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(
      "https://fcm.googleapis.com/fcm/send/abc",
    );
    expect(validatePushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/xyz")).toBe(
      "https://updates.push.services.mozilla.com/wpush/v2/xyz",
    );
    expect(validatePushEndpoint("https://wns2-bn3p.notify.windows.com/w/?token=123")).toBe(
      "https://wns2-bn3p.notify.windows.com/w/?token=123",
    );

    for (const bad of [
      "http://web.push.apple.com/Q123",
      "https://127.0.0.1/push",
      "https://169.254.169.254/latest/meta-data",
      "https://evil.example.com/web.push.apple.com",
      "https://user:pass@fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
    ]) {
      expect(() => validatePushEndpoint(bad)).toThrow();
    }
  });

  test("validates P-256 curve membership and 16-byte auth secret on subscription keys", async () => {
    const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const p256dh = b64uEncode(new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey)));
    const auth = b64uEncode(randomBytes(16));

    const valid = await parsePushSubscriptionInput({
      endpoint: "https://web.push.apple.com/sub-1",
      keys: { p256dh, auth },
      deviceLabel: "Ani iPhone",
    });
    expect(valid.deviceLabel).toBe("Ani iPhone");

    const fakePoint = Buffer.alloc(65, 0x11);
    fakePoint[0] = 0x04;
    await expect(
      parsePushSubscriptionInput({
        endpoint: "https://web.push.apple.com/sub-1",
        keys: { p256dh: b64uEncode(fakePoint), auth },
      }),
    ).rejects.toThrow("P-256");

    await expect(
      parsePushSubscriptionInput({
        endpoint: "https://web.push.apple.com/sub-1",
        keys: { p256dh, auth: b64uEncode(randomBytes(12)) },
      }),
    ).rejects.toThrow("16-byte");
  });

  test("signs verifiable ES256 VAPID JWT and encrypts RFC 8291 aes128gcm payload with secret redaction", async () => {
    const vapid = await generateVapidKeyPair();
    const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const uaPubBytes = Buffer.from(await crypto.subtle.exportKey("raw", ua.publicKey));
    const authBytes = randomBytes(16);

    const { jwt, authorization } = await createVapidAuthorization(
      "https://web.push.apple.com/Q999",
      { publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      "https://engram.ani.computer",
      1_700_000_000_000,
    );
    expect(authorization).toBe(`vapid t=${jwt}, k=${vapid.publicKey}`);
    const [hB64, cB64, sB64] = jwt.split(".");
    const verifyKey = await crypto.subtle.importKey(
      "raw",
      b64uDecode(vapid.publicKey, "pub"),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verifyKey,
      b64uDecode(sB64, "sig"),
      Buffer.from(`${hB64}.${cB64}`, "utf8"),
    );
    expect(verified).toBe(true);
    const claims = JSON.parse(b64uDecode(cB64, "claims").toString("utf8"));
    expect(claims.aud).toBe("https://web.push.apple.com");
    expect(claims.sub).toBe("https://engram.ani.computer");

    let capturedInit: RequestInit | undefined;
    const res = await sendEncryptedWebPush(
      {
        endpoint: "https://web.push.apple.com/Q999",
        p256dh: b64uEncode(uaPubBytes),
        auth: b64uEncode(authBytes),
      },
      {
        kind: "attention_permission",
        requestId: "ear_123",
        title: "Codex needs permission · inference",
        body: "echo sk-abcdefghijklmnopqrstuvwxyz12345",
        tag: "engram-req-ear_123",
        url: "/app#inbox?request=ear_123",
      },
      { publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      {
        fetchImpl: (async (_url, init) => {
          capturedInit = init;
          return new Response("", { status: 201 });
        }) as typeof fetch,
      },
    );
    expect(res.ok).toBe(true);
    expect(res.gone).toBe(false);
    expect(res.host).toBe("web.push.apple.com");
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("Content-Encoding")).toBe("aes128gcm");
    expect(headers.get("Urgency")).toBe("high");

    const decryptedJson = await decryptAsBrowserUa(
      Buffer.from(capturedInit!.body as Uint8Array),
      ua.privateKey,
      uaPubBytes,
      authBytes,
    );
    expect(decryptedJson).not.toContain("sk-abcdefghijklmnopqrstuvwxyz12345");
    const decoded = JSON.parse(decryptedJson);
    expect(decoded.title).toBe("Codex needs permission · inference");
    expect(decoded.url).toBe("/app#inbox?request=ear_123");

    // Exact-question push alerts also encrypt cleanly and preserve question text without leaking secrets
    let questionInit: RequestInit | undefined;
    const qRes = await sendEncryptedWebPush(
      {
        endpoint: "https://web.push.apple.com/Q999",
        p256dh: b64uEncode(uaPubBytes),
        auth: b64uEncode(authBytes),
      },
      {
        kind: "attention_question",
        requestId: "ear_q_456",
        title: "Claude Code has a question · engram",
        body: "Should we deploy to production now?",
        tag: "engram-req-ear_q_456",
        url: "/app#inbox?request=ear_q_456",
      },
      { publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      {
        fetchImpl: (async (_url, init) => {
          questionInit = init;
          return new Response("", { status: 201 });
        }) as typeof fetch,
      },
    );
    expect(qRes.ok).toBe(true);
    const decryptedQ = JSON.parse(
      await decryptAsBrowserUa(
        Buffer.from(questionInit!.body as Uint8Array),
        ua.privateKey,
        uaPubBytes,
        authBytes,
      ),
    );
    expect(decryptedQ.kind).toBe("attention_question");
    expect(decryptedQ.title).toBe("Claude Code has a question · engram");
    expect(decryptedQ.body).toBe("Should we deploy to production now?");

    // 410 Gone marks subscription for cleanup
    const rawPacket = await encryptWebPushPayload(
      '{"hello":"world"}',
      b64uEncode(uaPubBytes),
      b64uEncode(authBytes),
    );
    expect(await decryptAsBrowserUa(rawPacket, ua.privateKey, uaPubBytes, authBytes)).toBe(
      '{"hello":"world"}',
    );
  });

  test("formatNotificationBody strips markdown cleanly and truncates on word boundaries", () => {
    expect(
      formatNotificationBody("## For the body\nKeep the first line concrete and put the breadth after it."),
    ).toBe("For the body: Keep the first line concrete and put the breadth after it.");

    expect(
      formatNotificationBody("```ts\nconst x = 1;\n```\n- Check [**docs**](https://example.com) with `bun test`\n- Verify *italic* output"),
    ).toBe("const x = 1; • Check docs with bun test • Verify italic output");

    const truncated = formatNotificationBody("Alpha beta gamma delta epsilon zeta eta theta iota kappa", 30);
    expect(truncated.endsWith("…")).toBe(true);
    expect(truncated.length).toBeLessThanOrEqual(30);
    expect(truncated).toBe("Alpha beta gamma delta…");
  });

  test("preserves valid actionable metadata and strips malformed or unbacked quick-decide fields", async () => {
    const vapid = await generateVapidKeyPair();
    const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const uaPubBytes = Buffer.from(await crypto.subtle.exportKey("raw", ua.publicKey));
    const authBytes = randomBytes(16);
    const packets: Uint8Array[] = [];
    const fetchImpl = (async (_url: any, init: any) => {
      packets.push(new Uint8Array(init.body));
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const validDigest = "a".repeat(64);
    await sendEncryptedWebPush(
      { endpoint: "https://fcm.googleapis.com/fcm/send/actionable", p256dh: b64uEncode(uaPubBytes), auth: b64uEncode(authBytes) },
      { kind: "attention_permission", requestId: "ear_1", workspaceId: 7, operationDigest: validDigest, canQuickDecide: true, pendingCount: 3, title: "Claude Code", body: "Run tests", tag: "t1", url: "/app#inbox?request=ear_1" },
      { publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      { fetchImpl },
    );
    await sendEncryptedWebPush(
      { endpoint: "https://fcm.googleapis.com/fcm/send/redacted", p256dh: b64uEncode(uaPubBytes), auth: b64uEncode(authBytes) },
      { kind: "attention_permission", requestId: "ear_2", workspaceId: 7, operationDigest: "not-a-digest", canQuickDecide: true, pendingCount: 1, title: "Claude Code", body: "Redacted", tag: "t2", url: "/app#inbox?request=ear_2" },
      { publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      { fetchImpl },
    );
    const ok = JSON.parse(await decryptAsBrowserUa(Buffer.from(packets[0]), ua.privateKey, uaPubBytes, authBytes));
    expect(ok.workspaceId).toBe(7);
    expect(ok.operationDigest).toBe(validDigest);
    expect(ok.canQuickDecide).toBe(true);
    expect(ok.pendingCount).toBe(3);

    const bad = JSON.parse(await decryptAsBrowserUa(Buffer.from(packets[1]), ua.privateKey, uaPubBytes, authBytes));
    expect(bad.operationDigest).toBeUndefined();
    expect(bad.canQuickDecide).toBe(false);
  });

  test("detectPushEnvironment gives iPhone-specific recovery guidance when notifications are blocked", () => {
    const iosDenied = detectPushEnvironment({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      standalone: true,
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
      permission: "denied",
    });
    expect(iosDenied.state).toBe("permission_denied");
    expect(iosDenied.reason).toContain("iPhone Settings → Notifications → Edith");

    const desktopDenied = detectPushEnvironment({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/158.0.0.0 Safari/537.36",
      standalone: false,
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
      permission: "denied",
    });
    expect(desktopDenied.state).toBe("permission_denied");
    expect(desktopDenied.reason).toContain("browser settings");
  });

  test("pushNotificationsView respects initialPromptDismissed and invokes onPromptDismiss for blocked iOS prompts", () => {
    const prevDoc = (globalThis as any).document;
    const prevText = (globalThis as any).Text;
    const prevNode = (globalThis as any).Node;
    class MockNode {}
    const makeEl = (tag: string): any => {
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Function[]>();
      const el: any = Object.assign(new MockNode(), {
        tagName: tag.toUpperCase(),
        children: [] as any[],
        hidden: false,
        textContent: "",
        setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
        getAttribute(k: string) { return attrs.get(k) ?? null; },
        removeAttribute(k: string) { attrs.delete(k); },
        addEventListener(type: string, fn: Function) {
          listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
        click() {
          for (const fn of listeners.get("click") ?? []) fn({ currentTarget: el, target: el });
        },
        append(...nodes: any[]) {
          for (const n of nodes) el.children.push(n);
        },
        replaceChildren(...nodes: any[]) {
          el.children = [...nodes];
        },
        remove() {},
      });
      return el;
    };
    (globalThis as any).Node = MockNode;
    (globalThis as any).document = {
      createElement: makeEl,
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (value: string) => Object.assign(new MockNode(), { nodeType: 3, textContent: String(value) }),
    };
    (globalThis as any).Text = class extends MockNode {};
    const findButtons = (node: any): any[] => {
      if (!node || typeof node !== "object") return [];
      const self = node.tagName === "BUTTON" ? [node] : [];
      return [...self, ...(Array.isArray(node.children) ? node.children.flatMap(findButtons) : [])];
    };
    try {
      const iosBlockedBrowser = {
        env: () => ({
          state: "permission_denied",
          isIos: true,
          isAndroid: false,
          standalone: true,
          reason: "Notifications are blocked for Edith. Open iPhone Settings → Notifications → Edith, turn on Allow Notifications, then reopen Edith.",
        }),
        deviceLabel: () => "iPhone Home Screen",
        currentEndpoint: async () => null,
        subscribe: async () => { throw new Error("unused"); },
        unsubscribeLocal: async () => null,
      };
      let dismissedCalls = 0;
      const view = pushNotificationsView({
        api: {},
        canSubscribe: true,
        browser: iosBlockedBrowser,
        onPromptDismiss: () => { dismissedCalls += 1; },
      });
      expect(view.promptElement.hidden).toBe(false);
      expect(view.promptElement.children.length).toBe(1);
      const dismissBtn = findButtons(view.promptElement).find(b => b.getAttribute("aria-label") === "Dismiss");
      expect(dismissBtn).toBeDefined();
      dismissBtn.click();
      expect(dismissedCalls).toBe(1);
      expect(view.promptElement.hidden).toBe(true);
      view.dispose();

      const alreadyDismissed = pushNotificationsView({
        api: {},
        canSubscribe: true,
        browser: iosBlockedBrowser,
        initialPromptDismissed: true,
      });
      expect(alreadyDismissed.promptElement.hidden).toBe(true);
      alreadyDismissed.dispose();
    } finally {
      (globalThis as any).document = prevDoc;
      (globalThis as any).Text = prevText;
      (globalThis as any).Node = prevNode;
    }
  });

  test("pushNotificationsView verifies persisted device subscription across page reload per workspace", async () => {
    const prevDoc = (globalThis as any).document;
    const prevText = (globalThis as any).Text;
    const prevNode = (globalThis as any).Node;
    const prevStorage = (globalThis as any).localStorage;
    const storageMap = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
      removeItem: (k: string) => { storageMap.delete(k); },
    };
    class MockNode {}
    const makeEl = (tag: string): any => {
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Function[]>();
      const el: any = Object.assign(new MockNode(), {
        tagName: tag.toUpperCase(),
        children: [] as any[],
        hidden: false,
        open: true,
        text: "",
        setAttribute(k: string, v: string) { attrs.set(k, String(v)); if (k === "hidden") el.hidden = true; },
        getAttribute(k: string) { return attrs.get(k) ?? null; },
        removeAttribute(k: string) { attrs.delete(k); if (k === "hidden") el.hidden = false; },
        addEventListener(type: string, fn: Function) {
          listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
        click() {
          for (const fn of listeners.get("click") ?? []) fn({ currentTarget: el, target: el, preventDefault() {} });
        },
        append(...nodes: any[]) {
          for (const n of nodes) el.children.push(typeof n === "string" ? Object.assign(new MockNode(), { nodeType: 3, textContent: n }) : n);
        },
        replaceChildren(...nodes: any[]) {
          el.text = "";
          el.children = [];
          el.append(...nodes);
        },
        remove() {},
      });
      Object.defineProperty(el, "textContent", {
        get() { return el.text + el.children.map((c: any) => c.textContent || "").join(""); },
        set(v: string) { el.text = String(v); el.children = []; },
      });
      return el;
    };
    (globalThis as any).Node = MockNode;
    (globalThis as any).document = {
      createElement: makeEl,
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (value: string) => Object.assign(new MockNode(), { nodeType: 3, textContent: String(value) }),
    };
    (globalThis as any).Text = class extends MockNode {};
    (globalThis as any).localStorage = mockStorage;

    const findBtn = (node: any, label: string): any => {
      if (!node || typeof node !== "object") return undefined;
      if (node.tagName === "BUTTON" && node.textContent === label) return node;
      for (const child of node.children || []) {
        const hit = findBtn(child, label);
        if (hit) return hit;
      }
      return undefined;
    };
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));

    try {
      const endpoint = "https://web.push.apple.com/reload-sub-1";
      let serverSubs: any[] = [];
      const api = {
        attentionPush: async () => ({ supported: true, publicKey: "BKey", subscriptions: serverSubs }),
        subscribeAttentionPush: async (body: any) => {
          serverSubs = [{ id: "eps_reload_1", deviceLabel: body.deviceLabel, createdAt: "2026-12-20T00:00:00Z", lastUsedAt: null }];
          return { publicKey: "BKey", subscription: serverSubs[0] };
        },
        unsubscribeAttentionPush: async (body: any) => {
          serverSubs = serverSubs.filter(s => s.id !== body.id && body.endpoint !== endpoint);
          return { removed: true };
        },
      };
      const browser = {
        env: () => ({ state: "capable", isIos: true, isAndroid: false, standalone: true, permission: "granted", reason: "" }),
        deviceLabel: () => "iPhone Home Screen",
        currentEndpoint: async () => (serverSubs.length ? endpoint : null),
        subscribe: async () => ({ endpoint, keys: { p256dh: "pub", auth: "auth" } }),
        unsubscribeLocal: async () => endpoint,
      };

      // Session 1: subscribe in workspace ws_alpha
      const first = pushNotificationsView({ api, workspaceKey: "ws_alpha", browser, defaultOpen: true });
      await tick();
      await findBtn(first.element, "Enable push alerts on this device")!.click();
      await tick();
      expect(first.element.textContent).toContain("Active on this device");
      expect(storageMap.get("edith-push-sub:ws_alpha")).toBe(JSON.stringify({ subscriptionId: "eps_reload_1", endpoint }));
      first.dispose();

      // Session 2 (simulated reload): API omits endpoint, localStorage verifies device in ws_alpha
      const reloaded = pushNotificationsView({ api, workspaceKey: "ws_alpha", browser, defaultOpen: true });
      await tick();
      expect(reloaded.element.textContent).toContain("Active on this device");
      expect(findBtn(reloaded.element, "Send test alert")).toBeDefined();
      expect(findBtn(reloaded.element, "Turn off on this device")).toBeDefined();
      expect(reloaded.promptElement.hidden).toBe(true);
      reloaded.dispose();

      // Other workspace must not inherit ws_alpha verification
      const otherWs = pushNotificationsView({ api, workspaceKey: "ws_beta", browser, defaultOpen: true });
      await tick();
      expect(otherWs.element.textContent).not.toContain("Active on this device");
      otherWs.dispose();

      // Turning off clears localStorage
      const disableView = pushNotificationsView({ api, workspaceKey: "ws_alpha", browser, defaultOpen: true });
      await tick();
      await findBtn(disableView.element, "Turn off on this device")!.click();
      await tick();
      expect(storageMap.has("edith-push-sub:ws_alpha")).toBe(false);
      disableView.dispose();
    } finally {
      (globalThis as any).document = prevDoc;
      (globalThis as any).Text = prevText;
      (globalThis as any).Node = prevNode;
      (globalThis as any).localStorage = prevStorage;
    }
  });
});
