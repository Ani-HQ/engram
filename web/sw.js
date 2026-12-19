// Edith Service Worker — Actionable Web Push alerts, app badging & deep-link routing.
// Deliberately does not intercept or cache fetch responses so workspace auth,
// CSP boundaries, and live console data remain strictly authoritative.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    const raw = event.data ? event.data.text() : "";
    payload = { title: "Edith Attention", body: raw || "An agent needs your review." };
  }
  const title = typeof payload.title === "string" && payload.title.trim()
    ? payload.title.trim().slice(0, 140)
    : "Edith Attention";
  const body = typeof payload.body === "string" && payload.body.trim()
    ? payload.body.trim().slice(0, 320)
    : "Open Attention to review the current agent request.";
  const url = typeof payload.url === "string" && payload.url.startsWith("/")
    ? payload.url
    : "/app#inbox";
  const tag = typeof payload.tag === "string" && payload.tag.trim()
    ? payload.tag.trim()
    : "engram-attention";
  const requestId = typeof payload.requestId === "string" ? payload.requestId : null;
  const workspaceId = typeof payload.workspaceId === "number" && Number.isInteger(payload.workspaceId) && payload.workspaceId > 0
    ? payload.workspaceId
    : null;
  const operationDigest = typeof payload.operationDigest === "string" && /^[a-f0-9]{64}$/.test(payload.operationDigest)
    ? payload.operationDigest
    : null;
  const canQuickDecide = Boolean(
    payload.kind === "attention_permission" &&
    payload.canQuickDecide === true &&
    requestId &&
    workspaceId &&
    operationDigest,
  );
  const pendingCount = typeof payload.pendingCount === "number" && Number.isInteger(payload.pendingCount) && payload.pendingCount > 0
    ? payload.pendingCount
    : 0;

  const actions = canQuickDecide
    ? [
        { action: "approve", title: "Approve once" },
        { action: "deny", title: "Deny" },
      ]
    : payload.kind === "attention_question"
      ? [{ action: "voice-steer", title: "Voice steer / reply" }]
      : [{ action: "review", title: "Review request" }];

  const tasks = [
    self.registration.showNotification(title, {
      body,
      icon: "/brand/engram-192.png",
      badge: "/brand/engram-badge-96.png",
      tag,
      renotify: true,
      requireInteraction: payload.kind === "attention_permission" || payload.kind === "attention_question",
      data: { url, requestId, workspaceId, operationDigest, canQuickDecide, kind: payload.kind || null, title, tag },
      actions,
    }),
  ];
  if (pendingCount > 0 && typeof self.navigator?.setAppBadge === "function") {
    tasks.push(self.navigator.setAppBadge(pendingCount).catch(() => {}));
  }
  event.waitUntil(Promise.all(tasks));
});

async function openOrFocusApp(relUrl, message) {
  const targetUrl = new URL(relUrl, self.location.origin).href;
  const windowClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of windowClients) {
    try {
      const parsed = new URL(client.url);
      if (parsed.origin === self.location.origin && (parsed.pathname === "/app" || parsed.pathname === "/app/")) {
        client.postMessage(message);
        return client.focus();
      }
    } catch {}
  }
  return self.clients.openWindow(targetUrl);
}

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const data = event.notification.data || {};
  const action = event.action || "";
  const requestId = typeof data.requestId === "string" ? data.requestId : null;
  const baseRel = typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/app#inbox";

  // Direct OS notification action: Approve once / Deny without even opening the app.
  if (
    (action === "approve" || action === "deny") &&
    data.canQuickDecide &&
    requestId &&
    data.operationDigest &&
    data.workspaceId
  ) {
    event.waitUntil((async () => {
      try {
        const response = await fetch(`/api/attention/${encodeURIComponent(requestId)}/decision`, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "x-engram-console": "1",
            "x-engram-workspace": String(data.workspaceId),
          },
          body: JSON.stringify({
            choice: action,
            operationDigest: data.operationDigest,
          }),
        });
        if (response.ok) {
          const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
          for (const client of clients) {
            try {
              const parsed = new URL(client.url);
              if (parsed.origin === self.location.origin && (parsed.pathname === "/app" || parsed.pathname === "/app/")) {
                client.postMessage({ type: "engram:attention-decided", requestId, choice: action });
              }
            } catch {}
          }
          const verb = action === "approve" ? "Approved" : "Denied";
          const label = typeof data.title === "string" && data.title ? data.title : "agent request";
          await self.registration.showNotification(`${verb} · ${label}`, {
            body: "Decision saved for your agent. Tap to open Attention.",
            icon: "/brand/engram-192.png",
            badge: "/brand/engram-badge-96.png",
            tag: data.tag || `engram-req-${requestId}`,
            silent: true,
            data: { url: `/app#inbox?request=${encodeURIComponent(requestId)}`, requestId },
          });
          return;
        }
      } catch {}
      const fallbackUrl = `/app#inbox?request=${encodeURIComponent(requestId)}&action=${encodeURIComponent(action)}`;
      return openOrFocusApp(fallbackUrl, { type: "engram:open-attention", url: fallbackUrl, requestId, action });
    })());
    return;
  }

  // Question "Voice steer / reply" action or default tap (iOS Safari PWA lands straight in quick action dock).
  const isVoice = action === "voice-steer";
  const relUrl = requestId
    ? `/app#inbox?request=${encodeURIComponent(requestId)}${isVoice ? "&voice=1" : "&quick=1"}`
    : baseRel;

  event.waitUntil(
    openOrFocusApp(relUrl, {
      type: "engram:open-attention",
      url: relUrl,
      requestId,
      voice: isVoice,
      quick: !isVoice,
    }),
  );
});
