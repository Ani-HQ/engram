import { icon } from "./icons.js";

export const SOCIAL_CARD_FORMATS = [
  { id: "og", label: "OG Card", ratio: "1.91:1", width: 1200, height: 630, note: "Optimized for link previews on X, Slack, Discord, and iMessage." },
  { id: "x", label: "X / Twitter", ratio: "16:9", width: 1600, height: 900, note: "Widescreen command-center layout with fleet bars and 12-week heatmap." },
  { id: "linkedin", label: "LinkedIn", ratio: "1.91:1", width: 1200, height: 627, note: "Sized for LinkedIn feed posts and link shares." },
  { id: "ig-post", label: "IG Post", ratio: "4:5", width: 1080, height: 1350, note: "Tall vertical portrait post for maximum Instagram feed presence." },
  { id: "ig-square", label: "IG Square", ratio: "1:1", width: 1080, height: 1080, note: "Balanced square layout for Instagram, X, and LinkedIn." },
  { id: "tiktok", label: "TikTok / Story", ratio: "9:16", width: 1080, height: 1920, note: "Framed inside 9:16 safe zones (top 220px & bottom 280px clear for UI overlays)." },
];

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  children.flat(Infinity).forEach(child => {
    if (child !== undefined && child !== null && child !== false) {
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
  });
  return node;
}

export function cardExportUrl(jsonUrl, format, theme, { ext = "png", download = false, version = "" } = {}) {
  const base = jsonUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({ format, theme });
  if (download) params.set("download", "1");
  if (version) params.set("v", version);
  return `${base}/card.${ext}?${params.toString()}`;
}

export function openShareCardExporter({ slug = "profile", jsonUrl, displayName = "", defaultTheme = "dark", initialFormat = "x", opener = null } = {}) {
  if (!jsonUrl) return null;
  const trigger = opener || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  let activeFormat = SOCIAL_CARD_FORMATS.some(f => f.id === initialFormat) ? initialFormat : "og";
  let activeTheme = defaultTheme === "light" ? "light" : "dark";
  let statusTimer = null;

  const titleId = `share-export-title-${Math.random().toString(36).slice(2, 8)}`;
  const dimsBadge = h("span", { class: "ds-pill share-export-dims" });
  const closeBtn = h("button", { type: "button", class: "ds-icon-button share-export-close", "aria-label": "Close export dialog", onclick: () => dialog.close() }, icon("x", { size: 16 }));

  const formatButtons = SOCIAL_CARD_FORMATS.map(spec => {
    const btn = h("button", {
      type: "button",
      class: "share-export-preset",
      "data-format": spec.id,
      "aria-pressed": String(spec.id === activeFormat),
      onclick: () => {
        activeFormat = spec.id;
        sync();
      },
    }, h("span", { class: "share-export-preset-name" }, spec.label), h("span", { class: "share-export-preset-ratio" }, spec.ratio));
    return btn;
  });

  const darkBtn = h("button", {
    type: "button",
    "data-theme-choice": "dark",
    "aria-pressed": String(activeTheme === "dark"),
    onclick: () => { activeTheme = "dark"; sync(); },
  }, icon("moon", { size: 14 }), "Dark");

  const lightBtn = h("button", {
    type: "button",
    "data-theme-choice": "light",
    "aria-pressed": String(activeTheme === "light"),
    onclick: () => { activeTheme = "light"; sync(); },
  }, icon("sun", { size: 14 }), "Light");

  const themeToggle = h("div", { class: "ds-segmented share-export-theme", role: "group", "aria-label": "Card color theme" }, darkBtn, lightBtn);

  const previewImg = h("img", {
    class: "share-export-img",
    alt: `${displayName || slug} social card preview`,
    decoding: "async",
  });
  const loader = h("div", { class: "share-export-loader", role: "status", "aria-live": "polite" },
    h("span", { class: "ds-spinner", "aria-hidden": "true" }),
    h("span", {}, "Rendering preview…"));
  const errorBox = h("div", { class: "share-export-error", hidden: true },
    h("p", {}, "Couldn’t render this card preview."),
    h("button", { type: "button", class: "ds-button small", onclick: () => loadPreview(true) }, "Retry"));

  const stage = h("div", { class: "ds-export-stage share-export-stage", "data-loading": "true" }, previewImg, loader, errorBox);
  const noteText = h("p", { class: "share-export-note ds-hint" });
  const feedback = h("span", { class: "share-export-feedback", role: "status", "aria-live": "polite" });

  const downloadPng = h("a", {
    class: "ds-button",
    "data-variant": "primary",
    rel: "noopener",
  }, icon("download", { size: 15 }), "Download PNG");

  const copyPngBtn = h("button", {
    type: "button",
    class: "ds-button",
    onclick: () => copyPng(),
  }, icon("copy", { size: 15 }), "Copy PNG");

  const downloadSvg = h("a", {
    class: "ds-button",
    rel: "noopener",
  }, "Download SVG");

  const copyUrlBtn = h("button", {
    type: "button",
    class: "ds-button text",
    onclick: () => copyImageUrl(),
  }, icon("link", { size: 14 }), "Copy link");

  const dialog = h("dialog", {
    class: "ds-dialog share-export-dialog",
    "data-size": "wide",
    "aria-labelledby": titleId,
  },
  h("header", { class: "share-export-head" },
    h("div", { class: "share-export-title-wrap" },
      h("h2", { id: titleId }, "Export social card"),
      dimsBadge),
    closeBtn),
  h("div", { class: "share-export-controls" },
    h("div", { class: "share-export-presets", role: "group", "aria-label": "Platform dimensions" }, formatButtons),
    themeToggle),
  stage,
  noteText,
  h("footer", { class: "share-export-actions" },
    h("div", { class: "share-export-action-buttons" }, downloadPng, copyPngBtn, downloadSvg, copyUrlBtn),
    feedback));

  function setFeedback(text) {
    feedback.textContent = text;
    clearTimeout(statusTimer);
    if (text) {
      statusTimer = setTimeout(() => { if (dialog.isConnected) feedback.textContent = ""; }, 3000);
    }
  }

  let currentReq = 0;
  function loadPreview(bust = false) {
    const reqId = ++currentReq;
    stage.dataset.loading = "true";
    stage.dataset.error = "false";
    errorBox.hidden = true;
    loader.hidden = false;
    previewImg.onload = () => {
      if (reqId !== currentReq) return;
      stage.dataset.loading = "false";
      loader.hidden = true;
    };
    previewImg.onerror = () => {
      if (reqId !== currentReq) return;
      stage.dataset.loading = "false";
      stage.dataset.error = "true";
      loader.hidden = true;
      errorBox.hidden = false;
    };
    previewImg.src = cardExportUrl(jsonUrl, activeFormat, activeTheme, {
      ext: "svg",
      version: bust ? String(Date.now()) : "",
    });
  }

  function sync() {
    const spec = SOCIAL_CARD_FORMATS.find(f => f.id === activeFormat) || SOCIAL_CARD_FORMATS[0];
    dimsBadge.textContent = `${spec.width} × ${spec.height} · ${spec.ratio}`;
    noteText.textContent = spec.note;
    stage.dataset.aspect = spec.id;
    formatButtons.forEach(btn => {
      btn.setAttribute("aria-pressed", String(btn.dataset.format === activeFormat));
    });
    darkBtn.setAttribute("aria-pressed", String(activeTheme === "dark"));
    lightBtn.setAttribute("aria-pressed", String(activeTheme === "light"));

    const safeSlug = slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "profile";
    downloadPng.href = cardExportUrl(jsonUrl, activeFormat, activeTheme, { ext: "png", download: true });
    downloadPng.download = `edith-${safeSlug}-${activeFormat}-${activeTheme}.png`;
    downloadSvg.href = cardExportUrl(jsonUrl, activeFormat, activeTheme, { ext: "svg", download: true });
    downloadSvg.download = `edith-${safeSlug}-${activeFormat}-${activeTheme}.svg`;
    setFeedback("");
    loadPreview();
  }

  async function copyPng() {
    if (copyPngBtn.getAttribute("aria-busy") === "true") return;
    copyPngBtn.setAttribute("aria-busy", "true");
    copyPngBtn.setAttribute("aria-disabled", "true");
    setFeedback("Preparing PNG…");
    try {
      const response = await fetch(cardExportUrl(jsonUrl, activeFormat, activeTheme, { ext: "png" }), { cache: "no-store" });
      if (!response.ok) throw new Error("fetch failed");
      const blob = await response.blob();
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        setFeedback("PNG copied to clipboard.");
      } else {
        setFeedback("Clipboard image copy isn’t supported here — use Download PNG.");
      }
    } catch {
      setFeedback("Couldn’t copy PNG — try Download PNG instead.");
    } finally {
      copyPngBtn.removeAttribute("aria-busy");
      copyPngBtn.removeAttribute("aria-disabled");
    }
  }

  async function copyImageUrl() {
    const abs = new URL(cardExportUrl(jsonUrl, activeFormat, activeTheme, { ext: "png" }), location.origin).href;
    try {
      await navigator.clipboard.writeText(abs);
      setFeedback("Direct PNG link copied.");
    } catch {
      setFeedback("Couldn’t copy link. Use Download PNG instead.");
    }
  }

  dialog.addEventListener("click", event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    clearTimeout(statusTimer);
    dialog.remove();
    if (trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
  });

  document.body.append(dialog);
  sync();
  dialog.showModal();
  closeBtn.focus({ preventScroll: true });
  return dialog;
}
