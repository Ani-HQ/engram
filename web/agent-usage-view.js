import { h } from "./profile.js";
import { emptyState, formatCount, identityMark, pill, pixelLoader, progressBar, valuePill } from "./design-system.js";
import { icon } from "./icons.js";
import { agentVisual, visualIcon } from "./tooling.js";
import { workTime } from "./work-board-model.js";

const button = (label, onclick, attrs = {}) => h("button", { type: "button", onclick, ...attrs }, label);
const notice = (text, tone = "neutral") =>
  h("p", { class: "ds-notice", role: tone === "danger" ? "alert" : "status", "data-tone": tone }, text);

export function quotaTone(remainingPercent, expired = false) {
  if (expired) return "neutral";
  const value = Number(remainingPercent);
  if (!Number.isFinite(value)) return "neutral";
  if (value <= 10) return "danger";
  if (value <= 25) return "warning";
  return "accent";
}

export function formatRemainingPercent(value) {
  const n = Math.max(0, Math.min(100, Number(value) || 0));
  const rounded = Math.round(n * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}% left`;
}

export function formatResetCountdown(resetsAt, nowMs = Date.now()) {
  if (!resetsAt) return "";
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs)) return "";
  if (targetMs <= nowMs) return "Window reset · waiting for next turn";
  const totalMins = Math.max(1, Math.floor((targetMs - nowMs) / 60_000));
  if (totalMins < 60) return `Resets in ${totalMins}m`;
  const hours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (hours < 24) {
    return remMins > 0 ? `Resets in ${hours}h ${remMins}m` : `Resets in ${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `Resets in ${days}d ${remHours}h` : `Resets in ${days}d`;
}

function sourceCaption(item) {
  if (item.source === "codex-session-log") return "From local Codex session logs";
  if (item.source === "claude-statusline") return "From Claude Code statusLine";
  if (item.source === "antigravity-cli") return "From Antigravity CLI";
  return "Quota not exposed by provider";
}

function renderAgentCard(item, nowMs) {
  const visual = agentVisual(item.label, { harness: item.harness, sourceLabel: item.label });
  const mark = identityMark(visualIcon(visual, { size: 18 }), {
    size: "md",
    label: item.label,
  });

  const head = h(
    "div",
    { class: "ds-item-card-head" },
    h(
      "div",
      { class: "ds-item-card-title" },
      mark,
      h("strong", {}, item.label || visual.label),
      item.planType && pill(String(item.planType)),
      item.host && h("span", { class: "field-hint" }, item.host),
    ),
    item.todayTokens > 0 &&
      Object.assign(
        valuePill(`Today: ${formatCount(item.todayTokens, "compact")} tok`, { tone: "neutral", mono: true, className: "agent-usage-today" }),
        { title: `${formatCount(item.todayTokens, "exact")} tokens today (UTC)` },
      ),
  );

  const body = h("div", { class: "agent-usage-windows" });
  const windows = Array.isArray(item.windows) ? item.windows : [];
  if (windows.length) {
    for (const w of windows) {
      const expired = Boolean(w.expired || (w.resetsAt && Date.parse(w.resetsAt) <= nowMs));
      const tone = quotaTone(w.remainingPercent, expired);
      const pctLabel = formatRemainingPercent(w.remainingPercent);
      const bar = progressBar({
        label: `${item.label} ${w.label}`,
        value: Math.max(0, Math.min(100, Number(w.remainingPercent) || 0)),
        max: 100,
        valueText: pctLabel,
      });
      bar.setAttribute("data-tone", tone);
      const resetText = expired ? "Window reset · waiting for next turn" : formatResetCountdown(w.resetsAt, nowMs);
      const valueEl = h("span", { class: "ds-usage-value", "data-tone": tone }, pctLabel);
      body.append(
        h(
          "div",
          { class: "ds-usage" },
          h(
            "div",
            { class: "ds-usage-line" },
            h("span", {}, w.label || w.id),
            valueEl,
          ),
          bar,
          (resetText || w.usedPercent != null) &&
            h(
              "div",
              { class: "ds-usage-meta" },
              h("span", {}, resetText || `${Math.round(Number(w.usedPercent) || 0)}% used`),
            ),
        ),
      );
    }
  } else if (item.quotaSupported) {
    body.append(
      h(
        "p",
        { class: "field-hint" },
        `Waiting for next turn in ${item.label || "this agent"} to report live rate limits.`,
      ),
    );
  } else {
    body.append(
      h(
        "p",
        { class: "field-hint" },
        item.todayTokens > 0
          ? `Quota not exposed by provider · ${formatCount(item.todayTokens, "exact")} tokens recorded today (UTC).`
          : "Quota not exposed by provider.",
      ),
    );
  }

  const footerBits = [sourceCaption(item)];
  if (item.observedAt) footerBits.push(`Updated ${workTime(item.observedAt, nowMs)}`);

  return h(
    "li",
    { class: "ds-item-card agent-usage-card" },
    head,
    body,
    h("p", { class: "field-hint agent-usage-source" }, footerBits.join(" · ")),
  );
}

export function agentUsageView({ api, isCurrent = () => true, fail = () => {} }) {
  let disposed = false,
    request = 0,
    loading = false,
    loaded = false,
    errorText = "",
    agents = [],
    serverNow = null;

  const live = () => !disposed && isCurrent();
  const root = h("section", { class: "work-board agent-usage-view", "aria-label": "Agent usage and quota" });
  const toolbar = h("div", { class: "ds-toolbar" });
  const body = h("div", { class: "ds-stack" });
  root.append(toolbar, body);

  function renderToolbar() {
    const refreshBtn = button(loading ? "Refreshing…" : "Refresh", () => load({ quiet: false }), {
      class: "small",
      "aria-disabled": String(loading),
    });
    const stamp = serverNow ? `Synced ${workTime(serverNow)}` : "Live quota snapshots";
    toolbar.replaceChildren(
      h("span", { class: "field-hint" }, stamp),
      h("div", { class: "ds-row" }, refreshBtn),
    );
  }

  function renderBody() {
    renderToolbar();
    if (!loaded && loading) {
      body.replaceChildren(pixelLoader({ variant: "drive", label: "Loading connected agent usage…" }));
      return;
    }
    if (errorText && !loaded) {
      body.replaceChildren(
        notice(errorText, "danger"),
        h("div", { class: "ds-row" }, button("Retry", () => load({ quiet: false }), { class: "small" })),
      );
      return;
    }
    if (!agents.length) {
      body.replaceChildren(
        emptyState({
          glyph: icon("zap", { size: 20 }),
          title: "No connected agents yet",
          description:
            "Open the Edith Mac menu bar app or connect an agent to see remaining Codex and Claude Code quota alongside daily token burn.",
          variant: "dashed",
        }),
      );
      return;
    }
    const nowMs = serverNow ? Date.parse(serverNow) || Date.now() : Date.now();
    body.replaceChildren(
      ...(errorText ? [notice(errorText, "danger")] : []),
      h(
        "ul",
        { class: "ds-item-list agent-usage-grid", "aria-label": "Connected agents usage" },
        agents.map(item => renderAgentCard(item, nowMs)),
      ),
    );
  }

  async function load({ quiet = false } = {}) {
    if (!live() || typeof api.agentUsage !== "function") return;
    const own = ++request;
    if (!quiet) {
      loading = true;
      errorText = "";
      renderBody();
    }
    try {
      const data = await api.agentUsage();
      if (!live() || own !== request) return;
      agents = Array.isArray(data?.agents) ? data.agents : [];
      serverNow = typeof data?.serverNow === "string" ? data.serverNow : new Date().toISOString();
      errorText = "";
      loaded = true;
    } catch (error) {
      if (!live() || own !== request) return;
      fail(error);
      errorText = error?.message || "Could not load agent usage.";
    } finally {
      if (live() && own === request) {
        loading = false;
        renderBody();
      }
    }
  }

  load({ quiet: false });

  return {
    element: root,
    refresh: () => load({ quiet: false }),
    refreshQuietly: () => load({ quiet: true }),
    dispose() {
      disposed = true;
      ++request;
    },
  };
}
