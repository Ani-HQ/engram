import { h } from "./profile.js";
import { banner, evidenceList, pixelLoader } from "./design-system.js";
import { icon } from "./icons.js";
import { workTime } from "./work-board-model.js";

const button = (label, onclick, attrs = {}) => h("button", { type: "button", onclick, ...attrs }, label);
const notice = (text, tone = "neutral") =>
  h("p", { class: "ds-notice", role: tone === "danger" ? "alert" : "status", "data-tone": tone }, text);

export function base64UrlToUint8Array(base64Url) {
  const clean = String(base64Url || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function arrayBufferToBase64Url(buffer) {
  if (!buffer) return "";
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function subscriptionMatchesVapidKey(subscription, publicKey) {
  if (!subscription || !publicKey) return true;
  const rawKey = subscription.options?.applicationServerKey;
  if (!rawKey) return true;
  let buffer = null;
  if (rawKey instanceof ArrayBuffer) {
    buffer = rawKey;
  } else if (ArrayBuffer.isView(rawKey)) {
    buffer = rawKey.buffer.slice(rawKey.byteOffset, rawKey.byteOffset + rawKey.byteLength);
  } else if (rawKey.buffer instanceof ArrayBuffer) {
    buffer = rawKey.buffer;
  }
  if (!buffer || buffer.byteLength === 0) return true;
  return arrayBufferToBase64Url(buffer) === String(publicKey).trim();
}

export function detectPushEnvironment(rawEnv) {
  const nav = rawEnv?.navigator ?? (typeof navigator !== "undefined" ? navigator : {});
  const win = rawEnv?.window ?? (typeof window !== "undefined" ? window : {});
  const ua = String(rawEnv?.userAgent ?? nav.userAgent ?? "");
  const maxTouch = Number(rawEnv?.maxTouchPoints ?? nav.maxTouchPoints ?? 0);
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && maxTouch > 1);
  const isAndroid = /Android/i.test(ua);
  const standalone =
    typeof rawEnv?.standalone === "boolean"
      ? rawEnv.standalone
      : Boolean(nav.standalone || win.matchMedia?.("(display-mode: standalone)")?.matches);
  const isSecureContext =
    typeof rawEnv?.isSecureContext === "boolean"
      ? rawEnv.isSecureContext
      : win.isSecureContext !== false;
  const hasServiceWorker =
    typeof rawEnv?.hasServiceWorker === "boolean"
      ? rawEnv.hasServiceWorker
      : Boolean(nav.serviceWorker);
  const hasPushManager =
    typeof rawEnv?.hasPushManager === "boolean"
      ? rawEnv.hasPushManager
      : Boolean("PushManager" in win);
  const hasNotification =
    typeof rawEnv?.hasNotification === "boolean"
      ? rawEnv.hasNotification
      : Boolean("Notification" in win);
  const permission =
    rawEnv?.permission ??
    (hasNotification && win.Notification ? win.Notification.permission : "default");

  if (!isSecureContext) {
    return {
      state: "insecure",
      isIos,
      isAndroid,
      standalone,
      reason: "Web Push requires HTTPS or localhost.",
    };
  }
  if (isIos && !standalone && !hasPushManager) {
    return {
      state: "ios_install_required",
      isIos,
      isAndroid,
      standalone,
      reason:
        "In Safari, tap Share → Add to Home Screen. Open Edith from its icon to enable alerts.",
    };
  }
  if (!hasServiceWorker || !hasPushManager || !hasNotification) {
    return {
      state: "unsupported",
      isIos,
      isAndroid,
      standalone,
      reason:
        "Web Push unavailable. Try a supported browser.",
    };
  }
  if (permission === "denied") {
    return {
      state: "permission_denied",
      isIos,
      isAndroid,
      standalone,
      reason: isIos
        ? "Open iPhone Settings → Notifications → Edith. Allow notifications, then reopen Edith."
        : "Allow notifications in browser settings, then refresh.",
    };
  }
  return { state: "capable", isIos, isAndroid, standalone, permission, reason: "" };
}

export function inferPushDeviceLabel(rawEnv) {
  const nav = rawEnv?.navigator ?? (typeof navigator !== "undefined" ? navigator : {});
  const ua = String(rawEnv?.userAgent ?? nav.userAgent ?? "");
  const env = detectPushEnvironment(rawEnv);
  if (/iPhone/i.test(ua)) return env.standalone ? "iPhone Home Screen" : "iPhone Safari";
  if (/iPad/i.test(ua) || env.isIos) return env.standalone ? "iPad Home Screen" : "iPad Safari";
  if (/Android/i.test(ua)) {
    if (env.standalone) return "Android Home Screen";
    if (/Firefox/i.test(ua)) return "Android Firefox";
    if (/Chrome|Edg/i.test(ua)) return "Android Chrome";
    return "Android browser";
  }
  if (/Macintosh|Mac OS X/i.test(ua)) {
    if (/Chrome|Chromium|Edg/i.test(ua)) return "Mac browser";
    if (/Firefox/i.test(ua)) return "Mac Firefox";
    return "Mac Safari";
  }
  if (/Windows/i.test(ua)) return "Windows browser";
  if (/Linux/i.test(ua)) return "Linux browser";
  return env.standalone ? "Installed web app" : "Browser device";
}

function defaultBrowserPushAdapter() {
  return {
    env: () => detectPushEnvironment(),
    deviceLabel: () => inferPushDeviceLabel(),
    async currentEndpoint(publicKey) {
      if (typeof navigator === "undefined" || !navigator.serviceWorker) return null;
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager?.getSubscription();
      if (!sub?.endpoint) return null;
      if (publicKey && !subscriptionMatchesVapidKey(sub, publicKey)) return null;
      return sub.endpoint;
    },
    async subscribe(publicKey) {
      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        const perm = await Notification.requestPermission();
        if (perm !== "granted") {
          throw new Error(
            perm === "denied"
              ? "Notifications were blocked. Allow notifications in browser site settings to enable push alerts."
              : "Notification permission was dismissed before completing setup.",
          );
        }
      }
      const reg =
        (await navigator.serviceWorker.getRegistration("/")) ||
        (await navigator.serviceWorker.register("/sw.js", { scope: "/" }));
      await navigator.serviceWorker.ready;
      let existing = await reg.pushManager.getSubscription();
      if (existing && !subscriptionMatchesVapidKey(existing, publicKey)) {
        await existing.unsubscribe().catch(() => false);
        existing = null;
      }
      const sub =
        existing ||
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(publicKey),
        }));
      const p256dh = arrayBufferToBase64Url(sub.getKey("p256dh"));
      const auth = arrayBufferToBase64Url(sub.getKey("auth"));
      if (!sub.endpoint || !p256dh || !auth) {
        throw new Error("The browser returned an incomplete Web Push subscription.");
      }
      return { endpoint: sub.endpoint, keys: { p256dh, auth } };
    },
    async unsubscribeLocal() {
      if (typeof navigator === "undefined" || !navigator.serviceWorker) return null;
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager?.getSubscription();
      const endpoint = sub?.endpoint || null;
      if (sub) await sub.unsubscribe().catch(() => false);
      return endpoint;
    },
  };
}

function pushSubscriptionStorageKey(workspaceKey) {
  const key = String(workspaceKey || "").trim();
  return key ? `edith-push-sub:${key}` : "";
}

function readStoredPushSubscription(storageKey) {
  if (!storageKey) return null;
  try {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.subscriptionId === "string" &&
      parsed.subscriptionId &&
      typeof parsed.endpoint === "string" &&
      parsed.endpoint
    ) {
      return { subscriptionId: parsed.subscriptionId, endpoint: parsed.endpoint };
    }
  } catch {}
  return null;
}

function writeStoredPushSubscription(storageKey, record) {
  if (!storageKey) return;
  try {
    if (record?.subscriptionId && record?.endpoint) {
      globalThis.localStorage?.setItem(
        storageKey,
        JSON.stringify({ subscriptionId: record.subscriptionId, endpoint: record.endpoint }),
      );
    } else {
      globalThis.localStorage?.removeItem(storageKey);
    }
  } catch {}
}

export function pushNotificationsView({
  api,
  workspaceKey = "",
  isCurrent = () => true,
  fail = () => {},
  canSubscribe = true,
  browser = defaultBrowserPushAdapter(),
  install = null,
  defaultOpen = false,
  initialPromptDismissed = false,
  onPromptDismiss = null,
}) {
  const storageKey = pushSubscriptionStorageKey(workspaceKey);
  let disposed = false,
    request = 0,
    loading = false,
    busy = false,
    loaded = false,
    publicKey = "",
    subscriptions = [],
    localEndpoint = null,
    localSubscriptionId = null,
    localDeviceVerified = false,
    promptDismissed = Boolean(initialPromptDismissed),
    promptError = "";

  const live = () => !disposed && isCurrent();
  const initialEnv = browser.env();
  const promptHost = h("div", { class: "work-board-push-prompt", hidden: true });
  const summaryText = h("span", {}, "Mobile & browser push alerts");
  const feedback = h("div", {});
  const controls = h("div", { class: "ds-row" });
  const installHint = h("div", {});
  const inventory = h("div", { class: "ds-stack" });

  const details = h(
    "details",
    {
      class: "ds-disclosure-card",
      open: Boolean(defaultOpen || initialEnv.standalone || initialEnv.state === "ios_install_required"),
      ontoggle: () => {
        if (details.open && !loaded && !loading) load();
      },
    },
    h("summary", {}, summaryText),
    h(
      "div",
      { class: "ds-disclosure-body" },
      h(
        "p",
        {},
        initialEnv.isIos
          ? "Get alerts for paired agent requests. iPhone and iPad Home Screen alerts open directly into quick actions and voice steer."
          : "Get alerts for paired agent requests. Supported desktop and Android notifications include inline Approve once and Deny actions.",
      ),
      feedback,
      controls,
      installHint,
      inventory,
    ),
  );

  const stopInstallListener = install?.onChange?.(() => {
    if (live()) {
      if (install?.isInstalled?.()) {
        feedback.replaceChildren(notice("Edith app installed on your Home Screen."));
      }
      renderControls();
    }
  });

  function syncSummary() {
    const count = subscriptions.length;
    summaryText.textContent = localDeviceVerified
      ? "Mobile & browser push alerts · Active on this device"
      : localEndpoint && count > 0
        ? `Mobile & browser push alerts · This device · Unverified (${count} ${count === 1 ? "device" : "devices"})`
        : count > 0
          ? `Mobile & browser push alerts · ${count} ${count === 1 ? "device" : "devices"}`
          : "Mobile & browser push alerts";
  }

  function dismissPrompt() {
    promptDismissed = true;
    onPromptDismiss?.();
    renderPrompt();
  }

  function renderPrompt() {
    promptHost.replaceChildren();
    const env = browser.env();
    if (!canSubscribe || promptDismissed || localDeviceVerified) {
      promptHost.hidden = true;
      promptHost.setAttribute("hidden", "");
      return;
    }
    if (env.state === "ios_install_required") {
      promptHost.hidden = false;
      promptHost.removeAttribute("hidden");
      promptHost.append(
        banner({
          glyph: icon("bell", { size: 18 }),
          title: "Add Edith to your Home Screen for push alerts",
          description:
            "In Safari, tap Share → Add to Home Screen. Open Edith from its icon to enable alerts.",
          onDismiss: dismissPrompt,
        }),
      );
      return;
    }
    if (env.state === "permission_denied") {
      promptHost.hidden = false;
      promptHost.removeAttribute("hidden");
      promptHost.append(
        banner({
          glyph: icon("bell", { size: 18 }),
          title: "Notifications are blocked on this device",
          description: env.reason,
          tone: "warning",
          onDismiss: dismissPrompt,
        }),
      );
      return;
    }
    if (loaded && publicKey && env.state === "capable") {
      promptHost.hidden = false;
      promptHost.removeAttribute("hidden");
      const enableBtn = button(
        busy ? "Enabling push alerts…" : "Enable push alerts",
        () => enableThisDevice(),
        { class: "primary small", "aria-disabled": String(busy || loading) },
      );
      promptHost.append(
        banner({
          glyph: icon("bell", { size: 18 }),
          title: promptError ? "Could not enable push alerts" : "Turn on lock-screen alerts on this device",
          description:
            promptError ||
            "Get alerts for questions and permission requests.",
          action: enableBtn,
          tone: promptError ? "danger" : "neutral",
          onDismiss: dismissPrompt,
        }),
      );
      return;
    }
    promptHost.hidden = true;
    promptHost.setAttribute("hidden", "");
  }

  function renderControls() {
    const env = browser.env();
    controls.replaceChildren();
    installHint.replaceChildren();
    syncSummary();
    renderPrompt();

    if (!canSubscribe) {
      controls.append(notice("Sign in as a workspace member to manage push alerts."));
      return;
    }

    if (env.state !== "capable") {
      controls.append(
        notice(env.reason, env.state === "permission_denied" ? "warning" : "neutral"),
      );
    } else if (localDeviceVerified) {
      const testBtn = button(
        busy ? "Working…" : "Send test alert",
        () => sendTest(),
        { class: "small", "aria-disabled": String(busy || loading) },
      );
      const disableBtn = button(
        "Turn off on this device",
        () => disableThisDevice(),
        { class: "small", "aria-disabled": String(busy || loading) },
      );
      controls.append(testBtn, disableBtn);
    } else {
      const enableBtn = button(
        busy ? "Enabling push alerts…" : "Enable push alerts on this device",
        () => enableThisDevice(),
        {
          class: "primary small",
          "aria-disabled": String(busy || loading || !loaded || !publicKey),
        },
      );
      controls.append(enableBtn);
    }

    if (!env.standalone && install?.canInstall?.()) {
      controls.append(
        button("Install app", () => promptInstallApp(), {
          class: "small",
          "aria-disabled": String(busy),
        }),
      );
    } else if (env.isAndroid && !env.standalone && env.state === "capable") {
      installHint.append(
        h(
          "p",
          { class: "field-hint" },
          "Android Chrome · Menu → Install app.",
        ),
      );
    }

    const refreshBtn = button(
      loading ? "Refreshing…" : "Refresh devices",
      () => load(),
      { class: "small", "aria-disabled": String(loading || busy) },
    );
    controls.append(refreshBtn);
  }

  async function promptInstallApp() {
    if (!live() || busy || !install?.promptInstall) return;
    busy = true;
    renderControls();
    try {
      const choice = await install.promptInstall();
      if (!live()) return;
      if (choice?.outcome === "accepted") {
        feedback.replaceChildren(
          notice("Installation requested."),
        );
      }
    } finally {
      if (live()) {
        busy = false;
        renderControls();
      }
    }
  }

  function renderInventory() {
    if (!loaded && loading) {
      inventory.replaceChildren(pixelLoader({ variant: "dots", size: "sm", label: "Loading push alert devices…" }));
      return;
    }
    if (!loaded) return;
    if (!subscriptions.length) {
      inventory.replaceChildren(
        h(
          "p",
          { class: "field-hint" },
          "No devices subscribed yet.",
        ),
      );
      return;
    }
    inventory.replaceChildren(
      h(
        "ul",
        { class: "ds-item-list", "aria-label": "Subscribed push alert devices" },
        subscriptions.map(sub => {
          const removeBtn = button(
            "Remove device",
            () => removeDevice(sub, removeBtn),
            { class: "small", "aria-disabled": String(busy) },
          );
          return h(
            "li",
            { class: "ds-item-card" },
            h(
              "div",
              { class: "ds-item-card-head" },
              h("strong", {}, sub.deviceLabel || "Browser device"),
              canSubscribe && removeBtn,
            ),
            evidenceList([
              { label: "Subscribed", value: sub.createdAt ? workTime(sub.createdAt) : "Saved" },
              {
                label: "Last alert",
                value: sub.lastUsedAt ? workTime(sub.lastUsedAt) : "No alert sent yet",
              },
            ]),
          );
        }),
      ),
    );
  }

  async function load() {
    if (!live() || loading || typeof api.attentionPush !== "function") return;
    loading = true;
    const own = ++request;
    renderControls();
    renderInventory();
    try {
      const result = await api.attentionPush();
      if (!live() || own !== request) return;
      publicKey = typeof result?.publicKey === "string" ? result.publicKey : "";
      subscriptions = Array.isArray(result?.subscriptions) ? result.subscriptions : [];
      const endpoint = await Promise.resolve(browser.currentEndpoint?.(publicKey)).catch(() => null);
      if (!live() || own !== request) return;
      localEndpoint = endpoint || null;
      const stored = readStoredPushSubscription(storageKey);
      const matchedById = Boolean(localSubscriptionId && subscriptions.some(sub => sub?.id === localSubscriptionId));
      const matchedByStored = Boolean(
        localEndpoint &&
        stored &&
        stored.endpoint === localEndpoint &&
        subscriptions.some(sub => sub?.id === stored.subscriptionId),
      );
      const matchedByEndpoint = Boolean(localEndpoint && subscriptions.some(sub => sub?.endpoint && sub.endpoint === localEndpoint));
      localDeviceVerified = Boolean(localEndpoint && (matchedById || matchedByStored || matchedByEndpoint));
      if (matchedByStored && !matchedById) {
        localSubscriptionId = stored.subscriptionId;
      } else if (!matchedById && !matchedByStored && !matchedByEndpoint) {
        localSubscriptionId = null;
        if (stored) writeStoredPushSubscription(storageKey, null);
      }
      loaded = true;
    } catch (error) {
      if (live() && own === request) {
        fail(error);
        if (!loaded) {
          inventory.replaceChildren(
            notice("Couldn’t load push settings. Refresh to retry.", "danger"),
          );
        } else {
          feedback.replaceChildren(
            notice("Refresh failed · Last confirmed list.", "danger"),
          );
        }
      }
    } finally {
      if (own === request && live()) {
        loading = false;
        renderControls();
        renderInventory();
      }
    }
  }

  async function enableThisDevice() {
    if (!live() || busy || loading || !canSubscribe || !publicKey) return;
    busy = true;
    promptError = "";
    feedback.replaceChildren();
    renderControls();
    try {
      const sub = await browser.subscribe(publicKey);
      if (!live()) return;
      const saved = await api.subscribeAttentionPush({
        ...sub,
        deviceLabel: browser.deviceLabel?.() || "Browser device",
      });
      if (!live()) return;
      localEndpoint = sub.endpoint;
      localSubscriptionId = saved?.subscription?.id || null;
      localDeviceVerified = Boolean(localSubscriptionId);
      if (localSubscriptionId && localEndpoint) {
        writeStoredPushSubscription(storageKey, {
          subscriptionId: localSubscriptionId,
          endpoint: localEndpoint,
        });
      }
      promptError = "";
      feedback.replaceChildren(
        notice("Push alerts enabled on this device."),
      );
      await load();
    } catch (error) {
      if (live()) {
        fail(error);
        const msg = error.message || "Could not enable push alerts on this device.";
        promptError = msg;
        feedback.replaceChildren(
          notice(msg, "danger"),
        );
      }
    } finally {
      if (live()) {
        busy = false;
        renderControls();
        renderInventory();
      }
    }
  }

  async function disableThisDevice() {
    if (!live() || busy || loading) return;
    busy = true;
    feedback.replaceChildren();
    renderControls();
    try {
      const endpoint = (await browser.unsubscribeLocal?.()) || localEndpoint;
      if (endpoint && typeof api.unsubscribeAttentionPush === "function") {
        await api.unsubscribeAttentionPush({ endpoint }).catch(() => null);
      }
      if (!live()) return;
      localEndpoint = null;
      localSubscriptionId = null;
      localDeviceVerified = false;
      writeStoredPushSubscription(storageKey, null);
      feedback.replaceChildren(notice("Push alerts turned off on this device."));
      await load();
    } catch (error) {
      if (live()) {
        fail(error);
        feedback.replaceChildren(
          notice(error.message || "Could not turn off push alerts.", "danger"),
        );
      }
    } finally {
      if (live()) {
        busy = false;
        renderControls();
        renderInventory();
      }
    }
  }

  async function sendTest() {
    if (!live() || busy || loading || typeof api.testAttentionPush !== "function") return;
    busy = true;
    feedback.replaceChildren();
    renderControls();
    try {
      const res = await api.testAttentionPush();
      if (!live()) return;
      if (res?.sent > 0) {
        feedback.replaceChildren(
          notice("Test push alert sent. Check notifications."),
        );
      } else {
        feedback.replaceChildren(
          notice(
            "Subscription expired or unreachable. Enable alerts again.",
            "warning",
          ),
        );
      }
      await load();
    } catch (error) {
      if (live()) {
        fail(error);
        feedback.replaceChildren(
          notice(error.message || "Could not send a test push alert.", "danger"),
        );
      }
    } finally {
      if (live()) {
        busy = false;
        renderControls();
        renderInventory();
      }
    }
  }

  async function removeDevice(sub, btn) {
    if (!live() || busy || btn.getAttribute("aria-disabled") === "true") return;
    btn.setAttribute("aria-disabled", "true");
    btn.textContent = "Removing…";
    feedback.replaceChildren();
    try {
      await api.unsubscribeAttentionPush({ id: sub.id });
      if (!live()) return;
      const stored = readStoredPushSubscription(storageKey);
      if (sub.id && (sub.id === localSubscriptionId || sub.id === stored?.subscriptionId)) {
        localSubscriptionId = null;
        localDeviceVerified = false;
        writeStoredPushSubscription(storageKey, null);
      }
      feedback.replaceChildren(notice(`Removed ${sub.deviceLabel || "device"} from push alerts.`));
      await load();
    } catch (error) {
      if (live()) {
        fail(error);
        btn.removeAttribute("aria-disabled");
        btn.textContent = "Remove device";
        feedback.replaceChildren(
          notice(error.message || "Could not remove push device.", "danger"),
        );
      }
    }
  }

  renderControls();
  if (details.open || (canSubscribe && initialEnv.state === "capable")) load();

  return {
    element: details,
    promptElement: promptHost,
    refresh: load,
    dispose() {
      disposed = true;
      ++request;
      stopInstallListener?.();
    },
  };
}
