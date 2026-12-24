import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  arrayBufferToBase64Url,
  base64UrlToUint8Array,
  detectPushEnvironment,
  inferPushDeviceLabel,
  pushNotificationsView,
  subscriptionMatchesVapidKey,
} from "./push-notifications-view.js";

class Element {
  tag: string;
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: Element[] = [];
  events: Record<string, Function> = {};
  parent: Element | null = null;
  text = "";
  open = false;
  hidden = false;
  constructor(tag: string, text = "") {
    this.tag = tag;
    this.text = text;
  }
  setAttribute(key: string, value: string) {
    this.attrs[key] = String(value);
    if (key === "open") this.open = true;
    if (key === "hidden") this.hidden = true;
  }
  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }
  removeAttribute(key: string) {
    delete this.attrs[key];
    if (key === "hidden") this.hidden = false;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
  }
  addEventListener(key: string, callback: Function) {
    this.events[key] = callback;
  }
  append(...children: (Element | string)[]) {
    for (const value of children) {
      const child = value instanceof Element ? value : new Element("#text", String(value));
      child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children: Element[]) {
    this.children = [];
    this.text = "";
    this.append(...children);
  }
  set textContent(value: string) {
    this.text = String(value);
    this.children = [];
  }
  get textContent(): string {
    return this.text + this.children.map(child => child.textContent).join("");
  }
  fire(type: string) {
    return this.events[type]?.({ currentTarget: this, target: this, preventDefault() {} });
  }
}

const nodes = (node: Element): Element[] => [node, ...node.children.flatMap(nodes)];
const findButton = (root: Element, text: string) =>
  nodes(root).find(node => node.tag === "button" && node.textContent === text);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const original = { Node: globalThis.Node, document: globalThis.document };

beforeEach(() => {
  Object.assign(globalThis, {
    Node: Element,
    document: {
      createElement: (tag: string) => new Element(tag),
      createElementNS: (_ns: string, tag: string) => new Element(tag),
      createTextNode: (text: string) => new Element("#text", text),
    },
  });
});

afterEach(() => {
  Object.assign(globalThis, original);
});

describe("PWA & Web Push environment detection and UI", () => {
  test("detects iOS Home Screen prerequisite, blocked permission, and capable browsers", () => {
    const iosTab = detectPushEnvironment({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15",
      standalone: false,
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: false,
      hasNotification: false,
    });
    expect(iosTab.state).toBe("ios_install_required");
    expect(iosTab.reason).toContain("Add to Home Screen");

    const iosPwa = detectPushEnvironment({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15",
      standalone: true,
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
      permission: "default",
    });
    expect(iosPwa.state).toBe("capable");
    expect(inferPushDeviceLabel({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)",
      standalone: true,
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
    })).toBe("iPhone Home Screen");

    const denied = detectPushEnvironment({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)",
      standalone: false,
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
      permission: "denied",
    });
    expect(denied.state).toBe("permission_denied");
  });

  test("roundtrips base64url VAPID key buffers cleanly", () => {
    const bytes = new Uint8Array([4, 17, 99, 250, 0, 128, 255]);
    const b64u = arrayBufferToBase64Url(bytes.buffer);
    expect([...base64UrlToUint8Array(b64u)]).toEqual([...bytes]);
  });

  test("subscribes, sends test alert, and unsubscribes while pinning workspace state", async () => {
    const calls: any[] = [];
    let subscribed = false;
    const api = {
      attentionPush: async () => ({
        supported: true,
        publicKey: "BExampleKey",
        subscriptions: subscribed
          ? [{ id: "eps_1", deviceLabel: "iPhone Home Screen", createdAt: "2026-12-13T10:00:00Z", lastUsedAt: null }]
          : [],
      }),
      subscribeAttentionPush: async (body: any) => {
        calls.push(["subscribe", body]);
        subscribed = true;
        return { publicKey: "BExampleKey", subscription: { id: "eps_1", deviceLabel: body.deviceLabel } };
      },
      testAttentionPush: async () => {
        calls.push(["test"]);
        return { sent: 1, removed: 0, failed: 0 };
      },
      unsubscribeAttentionPush: async (body: any) => {
        calls.push(["unsubscribe", body]);
        subscribed = false;
        return { removed: true };
      },
    };
    const browser = {
      env: () => ({ state: "capable", isIos: true, standalone: true, permission: "granted", reason: "" }),
      deviceLabel: () => "iPhone Home Screen",
      currentEndpoint: async () => (subscribed ? "https://web.push.apple.com/sub-1" : null),
      subscribe: async () => ({
        endpoint: "https://web.push.apple.com/sub-1",
        keys: { p256dh: "pub123", auth: "auth123" },
      }),
      unsubscribeLocal: async () => "https://web.push.apple.com/sub-1",
    };

    const view = pushNotificationsView({ api, browser, defaultOpen: true });
    const root = view.element as unknown as Element;
    await tick();
    expect(root.textContent).toContain("No devices subscribed");

    await findButton(root, "Enable push alerts on this device")!.fire("click");
    await tick();
    expect(calls[0]).toEqual([
      "subscribe",
      {
        endpoint: "https://web.push.apple.com/sub-1",
        keys: { p256dh: "pub123", auth: "auth123" },
        deviceLabel: "iPhone Home Screen",
      },
    ]);
    expect(root.textContent).toContain("Active on this device");

    await findButton(root, "Send test alert")!.fire("click");
    await tick();
    expect(root.textContent).toContain("Test push alert sent");

    await findButton(root, "Turn off on this device")!.fire("click");
    await tick();
    expect(calls[2]).toEqual(["unsubscribe", { endpoint: "https://web.push.apple.com/sub-1" }]);
    expect(root.textContent).toContain("turned off on this device");
    view.dispose();
  });

  test("supports Android Chrome detection, device labels, and 1-tap PWA install", async () => {
    const androidUa = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    const androidEnv = detectPushEnvironment({
      userAgent: androidUa,
      standalone: false,
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
      permission: "default",
    });
    expect(androidEnv.state).toBe("capable");
    expect(androidEnv.isAndroid).toBe(true);
    expect(inferPushDeviceLabel({
      userAgent: androidUa,
      standalone: false,
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
    })).toBe("Android Chrome");
    expect(inferPushDeviceLabel({
      userAgent: androidUa,
      standalone: true,
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
    })).toBe("Android Home Screen");

    let canInstall = true;
    let prompted = 0;
    const view = pushNotificationsView({
      api: { attentionPush: async () => ({ supported: true, publicKey: "BKey", subscriptions: [] }) },
      browser: {
        env: () => androidEnv,
        deviceLabel: () => "Android Chrome",
        currentEndpoint: async () => null,
      },
      install: {
        canInstall: () => canInstall,
        async promptInstall() {
          prompted++;
          canInstall = false;
          return { outcome: "accepted" };
        },
        onChange: () => () => {},
      },
      defaultOpen: true,
    });
    const root = view.element as unknown as Element;
    await tick();
    const installBtn = findButton(root, "Install app");
    expect(installBtn).toBeDefined();
    await installBtn!.fire("click");
    await tick();
    expect(prompted).toBe(1);
    expect(root.textContent).toContain("Installation requested.");
    expect(root.textContent).not.toContain("installed on your Home Screen");
    expect(findButton(root, "Install app")).toBeUndefined();
    view.dispose();
  });

  test("distinguishes confirmed installation and avoids claiming active status for unrelated device subscriptions", async () => {
    let installed = false;
    let notifyInstall: (() => void) | null = null;
    const view = pushNotificationsView({
      api: {
        attentionPush: async () => ({
          supported: true,
          publicKey: "BKey",
          subscriptions: [{ id: "eps_other", deviceLabel: "Other laptop", createdAt: "2026-12-18T00:00:00Z", lastUsedAt: null }],
        }),
      },
      browser: {
        env: () => ({ state: "capable", isIos: false, isAndroid: false, standalone: false, permission: "granted", reason: "" }),
        deviceLabel: () => "Mac browser",
        currentEndpoint: async () => "https://push.example/local-unmatched",
      },
      install: {
        canInstall: () => false,
        isInstalled: () => installed,
        onChange: (fn: () => void) => { notifyInstall = fn; return () => {}; },
      },
      defaultOpen: true,
    });
    const root = view.element as unknown as Element;
    await tick();
    expect(root.textContent).toContain("This device · Unverified");
    expect(root.textContent).not.toContain("Active on this device");

    installed = true;
    notifyInstall?.();
    await tick();
    expect(root.textContent).toContain("Edith app installed on your Home Screen.");
    view.dispose();
  });

  test("checks VAPID key equality and renders top push prompt banner cleanly", async () => {
    const keyBytes = new Uint8Array([4, 1, 2, 3, 4]);
    const keyB64 = arrayBufferToBase64Url(keyBytes.buffer);
    expect(subscriptionMatchesVapidKey({ options: { applicationServerKey: keyBytes.buffer } }, keyB64)).toBe(true);
    expect(subscriptionMatchesVapidKey({ options: { applicationServerKey: new Uint8Array([4, 9, 9, 9, 9]) } }, keyB64)).toBe(false);

    let subscribed = false;
    const view = pushNotificationsView({
      api: {
        attentionPush: async () => ({
          supported: true,
          publicKey: keyB64,
          subscriptions: subscribed
            ? [{ id: "eps_1", deviceLabel: "iPhone Home Screen", createdAt: "2026-12-18T00:00:00Z", lastUsedAt: null }]
            : [],
        }),
        subscribeAttentionPush: async () => {
          subscribed = true;
          return { publicKey: keyB64, subscription: { id: "eps_1" } };
        },
      },
      browser: {
        env: () => ({ state: "capable", isIos: true, standalone: true, permission: "default", reason: "" }),
        deviceLabel: () => "iPhone Home Screen",
        currentEndpoint: async () => (subscribed ? "https://web.push.apple.com/sub-1" : null),
        subscribe: async () => ({
          endpoint: "https://web.push.apple.com/sub-1",
          keys: { p256dh: "pub123", auth: "auth123" },
        }),
      },
    });
    const prompt = view.promptElement as unknown as Element;
    await tick();
    expect(prompt.hidden).toBe(false);
    expect(prompt.textContent).toContain("Turn on lock-screen alerts on this device");
    await findButton(prompt, "Enable push alerts")!.fire("click");
    await tick();
    expect(prompt.hidden).toBe(true);
    view.dispose();

    const safariView = pushNotificationsView({
      api: { attentionPush: async () => ({ supported: true, publicKey: keyB64, subscriptions: [] }) },
      browser: {
        env: () => ({ state: "ios_install_required", isIos: true, standalone: false, reason: "Add to Home Screen" }),
        currentEndpoint: async () => null,
      },
    });
    const safariPrompt = safariView.promptElement as unknown as Element;
    expect(safariPrompt.hidden).toBe(false);
    expect(safariPrompt.textContent).toContain("Add Edith to your Home Screen");
    await findButton(safariPrompt, "×")!.fire("click");
    expect(safariPrompt.hidden).toBe(true);
    safariView.dispose();
  });

  test("persists subscription per workspace across reload, clears on removeDevice, and tolerates restricted storage", async () => {
    const prevStorage = (globalThis as any).localStorage;
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    };
    try {
      const endpoint = "https://push.example/device-1";
      let subs: any[] = [];
      const api = {
        attentionPush: async () => ({ supported: true, publicKey: "BKey", subscriptions: subs }),
        subscribeAttentionPush: async (body: any) => {
          subs = [{ id: "eps_persist", deviceLabel: body.deviceLabel, createdAt: "2026-12-20T00:00:00Z", lastUsedAt: null }];
          return { publicKey: "BKey", subscription: subs[0] };
        },
        unsubscribeAttentionPush: async (body: any) => {
          subs = subs.filter(s => s.id !== body.id);
          return { removed: true };
        },
      };
      const browser = {
        env: () => ({ state: "capable", isIos: false, isAndroid: false, standalone: false, permission: "granted", reason: "" }),
        deviceLabel: () => "Mac browser",
        currentEndpoint: async () => (subs.length ? endpoint : null),
        subscribe: async () => ({ endpoint, keys: { p256dh: "pub", auth: "auth" } }),
        unsubscribeLocal: async () => endpoint,
      };

      const v1 = pushNotificationsView({ api, workspaceKey: "org_1", browser, defaultOpen: true });
      await tick();
      await findButton(v1.element as unknown as Element, "Enable push alerts on this device")!.fire("click");
      await tick();
      expect(store.get("edith-push-sub:org_1")).toBeDefined();
      v1.dispose();

      // Reload verifies device and removeDevice clears storage
      const v2 = pushNotificationsView({ api, workspaceKey: "org_1", browser, defaultOpen: true });
      await tick();
      expect((v2.element as unknown as Element).textContent).toContain("Active on this device");
      await findButton(v2.element as unknown as Element, "Remove device")!.fire("click");
      await tick();
      expect(store.has("edith-push-sub:org_1")).toBe(false);
      expect((v2.element as unknown as Element).textContent).not.toContain("Active on this device");
      v2.dispose();

      // Restricted storage that throws must not break view load
      (globalThis as any).localStorage = {
        getItem: () => { throw new Error("SecurityError"); },
        setItem: () => { throw new Error("SecurityError"); },
        removeItem: () => { throw new Error("SecurityError"); },
      };
      const v3 = pushNotificationsView({ api, workspaceKey: "org_1", browser, defaultOpen: true });
      await tick();
      expect((v3.element as unknown as Element).textContent).toContain("No devices subscribed");
      v3.dispose();
    } finally {
      (globalThis as any).localStorage = prevStorage;
    }
  });
});
