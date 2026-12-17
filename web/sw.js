// Engram Service Worker — Web Push alerts & deep-link routing only.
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
    payload = { title: "Engram Attention", body: raw || "An agent needs your review." };
  }
  const title = typeof payload.title === "string" && payload.title.trim()
    ? payload.title.trim().slice(0, 140)
    : "Engram Attention";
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

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "/brand/engram-192.png",
      badge: "/brand/engram-badge-96.png",
      tag,
      renotify: true,
      requireInteraction: payload.kind === "attention_permission" || payload.kind === "attention_question",
      data: { url, requestId },
      actions: [{ action: "review", title: payload.kind === "attention_question" ? "View question" : "Review & steer" }],
    }),
  );
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const data = event.notification.data || {};
  const relUrl = typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/app#inbox";
  const requestId = typeof data.requestId === "string" ? data.requestId : null;
  const targetUrl = new URL(relUrl, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(windowClients => {
      for (const client of windowClients) {
        try {
          const parsed = new URL(client.url);
          if (parsed.origin === self.location.origin && (parsed.pathname === "/app" || parsed.pathname === "/app/")) {
            client.postMessage({ type: "engram:open-attention", url: relUrl, requestId });
            return client.focus();
          }
        } catch {}
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
