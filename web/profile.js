import { agentVisual, providerVisual, visualIcon } from "./tooling.js";
import { contributionBands, evidenceList, formatCount, identityMark, logoList, markStack, profileAvatar, statHero, statusText, updateStatHero } from "./design-system.js";
import { canonicalAgentProduct } from "./agent-product.js";
import { icon } from "./icons.js";
import { statusLabel } from "./status-label.js";

export function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  children.flat(Infinity).forEach(child => { if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child))); });
  return node;
}
const number = value => new Intl.NumberFormat().format(value || 0);
const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const dayLabel = date => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
// Derived only from the public 12-week daily counts (UTC days). Today may still
// be in progress, so a streak that ended yesterday is still current.
export function activityRhythm(daily = []) {
  let longest = 0, run = 0, best = null;
  for (const day of daily) {
    run = day.count > 0 ? run + 1 : 0; longest = Math.max(longest, run);
    if (day.count > 0 && (!best || day.count > best.count)) best = day;
  }
  let current = 0, index = daily.length - 1;
  if (index >= 0 && !(daily[index].count > 0)) index--;
  while (index >= 0 && daily[index].count > 0) { current++; index--; }
  return { current, longest, best };
}
const dayCount = value => `${number(value)} ${value === 1 ? "day" : "days"}`;
const metricUnits = { actions: ["action", "actions"], tokens: ["token", "tokens"], coding: ["coding call", "coding calls"] };
const unitCount = (value, metric = "actions", format = "exact") => `${metric === "tokens" ? formatCount(value, format) : number(value)} ${metricUnits[metric][value === 1 ? 0 : 1]}`;
function rhythmFacts(daily, metric = "actions", bestDaily = daily) {
  const { current, longest } = activityRhythm(daily);
  const { best } = activityRhythm(bestDaily);
  const bestLabel = { coding: "Busiest coding day", actions: "Busiest Engram day", tokens: "Busiest token day" }[metric];
  return [
    ["current", "flame", "Activity streak", dayCount(current), current > 0],
    ["longest", "zap", "Longest streak", dayCount(longest), false],
    ["best", "trophy", best ? `${bestLabel} · ${dayLabel(best.date)}` : bestLabel, best ? unitCount(best.count, metric, "compact") : "None yet", false],
  ];
}
function updateRhythm(section, daily, metric = "actions", bestDaily = daily) {
  for (const [key, , label, value, hot] of rhythmFacts(daily, metric, bestDaily)) {
    const fact = section.querySelector(`[data-rhythm="${key}"]`);
    if (!fact) continue;
    setText(fact.querySelector(".profile-rhythm-value"), value);
    setText(fact.querySelector(".profile-rhythm-label"), label);
    fact.dataset.hot = String(hot);
  }
}
const categories = { code: ["Code"], files: ["Files"], email: ["Email"], calendar: ["Calendar"], cloud: ["Cloud"], browser: ["Browser"], data: ["Data"], memory: ["Memory"], tasks: ["Tasks"], other: ["Other tools"] };
const categoryScope = "Coding comes from local session logs. Engram includes received tool calls and agent reports. These sources can overlap and are not added together.";
const categoryShare = value => value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`;

// Square-root scaling keeps ordinary days visible next to one very busy day.
const cellLevel = (count, maximum) => count > 0 ? Math.min(4, Math.max(1, Math.ceil(Math.sqrt(count / maximum) * 4))) : 0;
const seriesName = { coding: "Coding", actions: "Engram", tokens: "Tokens" };
const bandSeries = { coding: "coding", actions: "engram", tokens: "tokens" };
const valueOf = (day, key) => day.values ? day.values[key] : key === "actions" ? count(day.count) : null;
const seriesCount = (value, key, format = "exact") => value === null ? `${seriesName[key]} not reported` : `${seriesName[key]}: ${unitCount(value, key, format)}`;
function combinedLabel(day, series) {
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeZone: "UTC" }).format(new Date(`${day.date}T12:00:00Z`));
  return `${date} · ${series.map(key => seriesCount(valueOf(day, key), key)).join(" · ")}`;
}
function combinedCaption(daily, series, availability = { actions: true }) {
  return series.map(key => seriesCount((availability[key] ?? daily.some(day => valueOf(day, key) !== null)) ? daily.reduce((sum, day) => sum + (valueOf(day, key) || 0), 0) : null, key, "compact")).join(" · ") + " in the last 12 weeks";
}
function calendarFacts(daily, series) {
  const active = daily.map(day => ({ date: day.date, count: series.some(key => valueOf(day, key) > 0) ? 1 : 0 }));
  const preferred = ["coding", "actions", "tokens"].find(key => series.includes(key) && daily.some(day => valueOf(day, key) > 0)) || "actions";
  return { active, preferred, best: daily.map(day => ({ date: day.date, count: valueOf(day, preferred) || 0 })) };
}
function bandRows(day, series, maxima) {
  return series.map(key => ({ series: bandSeries[key], level: valueOf(day, key) === null ? null : cellLevel(valueOf(day, key), maxima[key]) }));
}
function updateDayBands(cell, day, series, maxima) {
  const rows = bandRows(day, series, maxima), bands = cell.querySelector(".ds-activity-bands");
  if (!bands || [...bands.children].map(node => node.dataset.series).join(",") !== rows.map(row => row.series).join(",")) {
    cell.replaceChildren(contributionBands(rows)); return;
  }
  rows.forEach((row, index) => {
    const band = bands.children[index];
    if (row.level === null) { band.removeAttribute("data-level"); band.setAttribute("data-unavailable", "true"); }
    else { band.removeAttribute("data-unavailable"); band.setAttribute("data-level", row.level); }
  });
}
// One day is one keyboard target. Fixed lanes retain their own units and scale.
export function contributionGrid(daily = [], { headingTag = "h3", series = ["actions"], availability = { actions: true } } = {}) {
  const maxima = Object.fromEntries(series.map(key => [key, Math.max(1, ...daily.map(day => valueOf(day, key) || 0))]));
  const facts = calendarFacts(daily, series);
  const live = h("span", { class: "contribution-caption", "aria-live": "polite" }, combinedCaption(daily, series, availability));
  const cells = daily.map((day, index) => {
    const label = combinedLabel(day, series);
    const showDay = event => {
      cells.forEach(cell => { cell.tabIndex = cell === event.currentTarget ? 0 : -1; cell.setAttribute("aria-pressed", String(cell === event.currentTarget)); });
      grid.dataset.selectedDate = day.date;
      live.textContent = event.currentTarget.getAttribute("aria-label");
    };
    return h("button", { type: "button", class: "contribution-cell ds-activity-cell", "data-date": day.date, tabindex: index === daily.length - 1 ? "0" : "-1", "aria-pressed": "false", title: label, "aria-label": label, onclick: showDay, onfocus: showDay }, contributionBands(bandRows(day, series, maxima)));
  });
  const grid = h("div", { class: "contribution-grid", role: "group", "aria-label": `Daily activity for the last 12 weeks: ${series.map(key => seriesName[key]).join(", ")}. Use arrow keys to explore.`, onkeydown: event => {
    const current = cells.indexOf(document.activeElement);
    const offset = { ArrowRight: 7, ArrowLeft: -7, ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (current < 0 || (offset === undefined && !["Home", "End"].includes(event.key))) return;
    event.preventDefault(); const next = event.key === "Home" ? 0 : event.key === "End" ? cells.length - 1 : Math.min(cells.length - 1, Math.max(0, current + offset));
    cells[current].tabIndex = -1; cells[next].tabIndex = 0; cells[next].focus();
  } }, cells);
  const firstWeekday = daily[0] ? new Date(`${daily[0].date}T12:00:00Z`).getUTCDay() : 0;
  const weekLabels = Array.from({ length: 7 }, (_, index) => {
    const day = (firstWeekday + index) % 7;
    return h("span", {}, [1, 3, 5].includes(day) ? ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day] : "");
  });
  const months = Array.from({ length: Math.ceil(daily.length / 7) }, (_, index) => {
    const date = daily[index * 7]?.date, previous = daily[(index - 1) * 7]?.date;
    return h("span", {}, date && (index === 0 || date.slice(0, 7) !== previous?.slice(0, 7)) ? new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`)) : "");
  });
  return h("section", { class: "contributions", "data-series": series.join(",") },
    h("div", { class: "profile-section-heading" }, h(headingTag, {}, "Activity rhythm"), h("span", {}, "Last 12 weeks")),
    h("ul", { class: "profile-rhythm", role: "list", "aria-label": "Activity streaks in the last 12 weeks, UTC days" }, rhythmFacts(facts.active, facts.preferred, facts.best).map(([key, glyph, label, value, hot]) =>
      h("li", { class: "profile-rhythm-fact", "data-rhythm": key, "data-hot": String(hot) }, h("span", { class: "profile-rhythm-icon", "aria-hidden": "true" }, icon(glyph, { size: 16 })),
        h("span", { class: "profile-rhythm-copy" }, h("strong", { class: "profile-rhythm-value" }, value), h("span", { class: "profile-rhythm-label" }, label))))),
    h("ul", { class: "ds-activity-legend", role: "list", "aria-label": "Activity colors, top to bottom in each day" }, series.map(key => h("li", {}, h("span", { class: "ds-activity-key", "data-series": bandSeries[key] }, seriesName[key])))),
    h("div", { class: "contribution-viewport", role: "region", "aria-label": "Daily activity chart. Tap a day or use arrow keys to explore dates." },
      h("div", { class: "contribution-chart" }, h("div", { class: "contribution-months", "aria-hidden": "true" }, months),
        h("div", { class: "contribution-layout" }, h("div", { class: "contribution-weekdays", "aria-hidden": "true" }, weekLabels), grid))),
    h("p", { class: "contribution-explore" }, "Tap a day or use arrow keys to explore dates."),
    h("div", { class: "contribution-footer" }, live),
    h("p", { class: "contribution-scale ds-hint" }, "Brighter means busier within each activity. Each color has its own scale."));
}

const eventStates = {
  running: ["In progress", "neutral"], completed: ["Completed", "neutral"],
  failed: ["Needs attention", "danger"], stale: ["Update overdue", "neutral"],
};
const eventSignatures = new WeakMap();
const profileClocks = new WeakMap();
const profilePhotoSources = new WeakMap();
function updateProfilePhoto(card, profile) {
  const source = Object.hasOwn(profile, "photo") ? profile.photo ?? "" : profile.photoUrl ?? "";
  const slot = card.querySelector(".profile-identity-photo");
  const label = profile.displayName ? `${profile.displayName}'s avatar` : "Profile avatar";
  if (profilePhotoSources.get(card) !== source || !slot.children.length) {
    slot.replaceChildren(profileAvatar({ src: source, label, size: card.classList.contains("compact") ? "md" : "lg" }));
    profilePhotoSources.set(card, source);
  } else slot.children[0].setAttribute("aria-label", label);
}
const eventTiming = data => ({ now: Date.parse(data.live?.checkedAt) || Date.now(), freshness: Math.max(0, Number(data.live?.freshnessSeconds) || 900) * 1000 });
const eventEvidence = event => event.evidence === "observed" ? "Observed by Engram" : "Agent-reported activity; external work is not independently verified.";
// Older snapshots may still contain the former omission notices during a
// rollout. Missing public context stays absent rather than becoming a notice.
const eventContext = event => typeof event.description === "string" && !/\b(?:private|redacted|withheld)\b|\bnot shared\b|\bleft out\b/i.test(event.description) ? event.description : "";
function eventMark(event, className) {
  const agent = agentVisual("", { harness: event.agent?.product || "other", publicSafe: true });
  return h("span", { class: className, role: "img", "aria-label": agent.label, title: agent.label }, visualIcon(agent, { size: 24 }));
}
function updateEventMotion(row, event, timing) {
  const text = row.querySelector(".ds-status-text");
  if (!text) return;
  const updated = Date.parse(event.updatedAt), expires = updated + timing.freshness;
  text.setAttribute("data-active", String(event.status === "running" && Number.isFinite(updated) && updated <= timing.now && timing.now < expires));
  if (event.status === "running" && Number.isFinite(expires)) text.setAttribute("data-active-until", String(expires));
  else text.removeAttribute("data-active-until");
}
const privacyText = (enabled, hasHighlights = false) => enabled
  ? ""
  : hasHighlights ? "Activity streaming is off. Highlights are chosen by the owner; activity is shared as aggregate counts."
    : "Activity streaming is off. This profile shares aggregate activity counts.";
const exactTime = value => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(date) + " UTC" : "Time unavailable";
};
function relativeTime(value, now = Date.now()) {
  const age = Math.max(0, now - Date.parse(value));
  if (!Number.isFinite(age)) return "Time unavailable";
  if (age < 60_000) return "Just now";
  const [duration, unit] = age < 3_600_000 ? [60_000, "minute"] : age < 86_400_000 ? [3_600_000, "hour"] : [86_400_000, "day"];
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-Math.floor(age / duration), unit);
}
function publicEvent(event) {
  const service = event.service === "tasks" ? { label: "Tasks" } : providerVisual(event.service);
  const [label, tone] = eventStates[event.status] || eventStates.stale;
  return h("li", { class: "public-event", "data-public-event": event.id, "data-event-status": event.status, title: eventEvidence(event), "aria-description": eventEvidence(event) },
    eventMark(event, "public-event-mark"),
    h("div", { class: "public-event-content" },
      h("div", { class: "public-event-heading" }, h("h3", {}, statusText(event.action || "Agent activity")), statusLabel(label, { tone })),
      eventContext(event) && h("p", { class: "ds-hint" }, eventContext(event)),
      h("div", { class: "public-event-meta" }, h("span", {}, event.agent?.label || "Other agent"), h("span", {}, event.evidence === "observed" ? "Observed by Engram" : "Agent-reported"), event.summarySource === "jev" && h("span", {}, "Jev summary"), h("span", { class: "public-event-service", title: `Service: ${service.label}` }, service.label),
        h("time", { datetime: event.updatedAt, title: exactTime(event.updatedAt), "data-public-time": event.updatedAt }, relativeTime(event.updatedAt)))));
}
function streamEvents(activity) {
  if (activity?.enabled !== true || !Array.isArray(activity.events)) return [];
  const seen = new Set();
  return activity.events.filter(event => event && typeof event.id === "string" && !seen.has(event.id) && seen.add(event.id)).slice(0, 20);
}
function activityStream(activity, { headingTag = "h2" } = {}) {
  const section = h("section", { class: "public-stream", "aria-label": "Public activity stream" },
    h("div", { class: "profile-section-heading public-stream-heading" }, h(headingTag, {}, "The live thread."), h("span", {}, "Recent updates")),

    h("p", { class: "public-stream-state" }),
    h("section", { class: "public-stream-active", "aria-label": "Work in progress" }, h("p", { class: "public-stream-label" }, "In progress"), h("ol", { class: "public-event-list", role: "list", "data-public-events": "running" })),
    h("section", { class: "public-stream-recent", "aria-label": "Recent activity" }, h("p", { class: "public-stream-label" }, "Recent activity"), h("ol", { class: "public-event-list", role: "list", "data-public-events": "recent" })));
  updateActivityStream(section, activity);
  return section;
}
function updateActivityStream(section, activity, timing = { now: Date.now(), freshness: 900_000 }) {
  if (!section) return;
  const enabled = activity?.enabled === true, events = streamEvents(activity);
  section.dataset.enabled = String(enabled);
  const state = section.querySelector(".public-stream-state");
  state.hidden = enabled && events.length > 0;
  const stateText = !enabled ? "Activity streaming is off for this profile. Aggregate counts remain visible." : "A quiet moment. New activity will appear when an agent reports work or uses Engram.";
  if (state.textContent !== stateText) state.textContent = stateText;
  const rows = new Map([...section.querySelectorAll("[data-public-event]")].map(row => [row.dataset.publicEvent, row]));
  for (const group of ["running", "recent"]) {
    const list = section.querySelector(`[data-public-events="${group}"]`);
    const selected = events.filter(event => (event.status === "running") === (group === "running"));
    list.parentElement.hidden = !selected.length;
    selected.forEach((event, index) => {
      const signature = JSON.stringify([event.agent?.product, event.agent?.label, event.service, event.action, event.description, event.summarySource, event.status, event.evidence, event.updatedAt]);
      let row = rows.get(event.id);
      if (!row) row = publicEvent(event);
      else if (eventSignatures.get(row) !== signature) {
        const replacement = publicEvent(event);
        row.replaceChildren(...replacement.childNodes);
        row.dataset.eventStatus = event.status;
      }
      row.setAttribute("title", eventEvidence(event)); row.setAttribute("aria-description", eventEvidence(event));
      updateEventMotion(row, event, timing);
      eventSignatures.set(row, signature);
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
      rows.delete(event.id);
    });
  }
  for (const row of rows.values()) row.remove();
}
export function updateProfileTimes(card, now = Date.now()) {
  card.querySelectorAll("[data-public-time]").forEach(node => {
    const relative = relativeTime(node.dataset.publicTime, now);
    const label = node.closest(".profile-presence") ? relative.toLowerCase() : relative;
    if (node.textContent !== label) node.textContent = label;
  });
  const clock = profileClocks.get(card);
  const freshnessNow = clock ? clock.serverNow + Math.max(0, now - clock.receivedAt) : now;
  const deadline = Date.parse(cardData.get(card)?.live?.workingUntil);
  if (clock && (Number.isFinite(deadline) ? freshnessNow >= deadline : freshnessNow - clock.serverNow >= 900_000)) {
    const working = card.querySelector('[data-public-live="workingAgents"]');
    if (working) working.textContent = "—";
    const explanation = card.querySelector(".live-explanation");
    if (explanation) explanation.textContent = "Awaiting a fresh activity signal. The last running count is no longer current.";
    const presence = card.querySelector(".profile-presence");
    if (presence?.dataset.state === "working") { presence.dataset.state = "quiet"; presence.dataset.signature = "expired"; presence.replaceChildren(document.createTextNode("Awaiting a fresh activity signal")); }
  }
  card.querySelectorAll("[data-active-until]").forEach(node => {
    if (freshnessNow >= Number(node.getAttribute("data-active-until"))) {
      node.setAttribute("data-active", "false");
      const stage = node.closest(".profile-stage-event");
      if (stage) stage.hidden = true;
      const row = node.closest(".public-event"), status = row?.querySelector(".status-label");
      if (status) { status.textContent = "Update overdue"; status.dataset.tone = "warning"; }
    }
  });
}

export function profileCard(data, { compact = false } = {}) {
  const { profile, tools = [] } = data;
  const headingTag = compact ? "h3" : "h2";
  const card = h("article", { class: `public-profile${compact ? " compact" : ""}`, "data-tools": JSON.stringify(tools) },
    h("header", { class: `profile-identity ds-heading-group${compact ? "" : " ds-dotgrid"}` },
      h("div", { class: "profile-identity-top" }, h("div", { class: "profile-identity-photo" }),
        h("div", { class: "profile-identity-copy ds-heading-group" },
          h(compact ? "h2" : "h1", {}, profile.displayName || "Your public profile"),
          h("div", { class: "profile-handle" }, h("span", { class: "profile-slug" }), h("span", { class: "profile-scope ds-hint" }), h("span", { class: "profile-presence", "data-state": "quiet" })))),
      h("p", {}, profile.bio || "A small window into the work across my agents."),
      h("div", { class: "profile-actions" })),
    h("div", { class: "profile-main" },
      profileFlex(data),
      h("section", { class: "profile-desk", "aria-label": "The public desk" },
        h("div", { class: "profile-section-heading" }, h(headingTag, {}, "Right now"), h("span", {}, "Last 15 minutes")),
        liveActivity(data.live, { headingTag }),
        h("div", { class: "profile-desk-state" }),
        h("ol", { class: "profile-stage-list", role: "list", "aria-label": "Fresh running actions" })),
      h("section", { class: "profile-overview", "aria-label": "Activity overview" }, chartFor(null, data, headingTag)),
      h("section", { class: "profile-highlights", "aria-label": "Owner-selected highlights" },
        h("div", { class: "profile-section-heading" }, h(headingTag, { tabindex: "-1" }, "Pinned work"), h("span", {}, "Chosen by the owner")),
        h("div", { class: "profile-highlight-list" }),
        h("div", { class: "profile-highlight-empty" }, h("strong", {}, "Nothing pinned here yet."), h("p", {}, "This space is ready for the notes and links the owner chooses to share."))),
      categorySummary(tools, headingTag, data.coding),
      tokenSummary(data, headingTag),
      agentRoster(data.agents, headingTag)),
    h("details", { class: "profile-receipts" }, h("summary", {}, h("span", { class: "profile-summary-title" }, "Recent activity"), h("span", { class: "profile-receipt-count" })), activityStream(data.activity, { headingTag })),
    h("details", { class: "profile-history" }, h("summary", {}, h("span", { class: "profile-summary-title" }, "All recorded tool categories"), h("span", {}, "All time")), profileTools(tools, headingTag)),
    h("footer", { class: "profile-footnote", hidden: data.activity?.enabled === true }, h("p", {}, privacyText(data.activity?.enabled === true, profileHighlights(profile).length > 0))));
  const checkedAt = Date.parse(data.live?.checkedAt);
  if (Number.isFinite(checkedAt)) profileClocks.set(card, { serverNow: checkedAt, receivedAt: Date.now() });
  cardData.set(card, data);
  updateProfilePhoto(card, profile);
  updateActivityStream(card.querySelector(".public-stream"), data.activity, eventTiming(data));
  updatePresentation(card, data);
  updateIdentityExtras(card, data);
  return card;
}

// Token counts: present only when the owner shares them and the server sends
// them. Older servers omit the field, so every token surface stays hidden.
const cardData = new WeakMap();
export function publicTokens(data) {
  const tokens = data?.tokens;
  return tokens && typeof tokens === "object" && tokens.enabled === true ? tokens : null;
}
const count = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : 0;
const completedTasks = stats => Number.isFinite(stats?.completedTasks) && stats.completedTasks >= 0 ? stats.completedTasks : null;
const plural = (value, one, many) => value === 1 ? one : many;
// Rolling windows are supplied only when the server has complete receipt coverage.
const RECENT_WINDOW = "past 2 hours";
const tokenHistory = tokens => tokens?.history?.available === true ? tokens.history : null;
function tokenSublabel(tokens) {
  const history = tokenHistory(tokens);
  if (history) return [h("strong", {}, formatCount(count(history.today), "compact")), document.createTextNode(" today (UTC)")];
  const recent = count(tokens.lastTwoHours), today = count(tokens.today), parts = [];
  if (recent) parts.push(h("strong", {}, `+${formatCount(recent, "compact")}`), ` in the ${RECENT_WINDOW}`);
  if (today) parts.push(recent ? " · " : "", `${formatCount(today, "compact")} reported today (UTC)`);
  return parts.length ? parts.filter(Boolean).map(part => part instanceof Node ? part : document.createTextNode(part)) : "";
}
const connectedProductOrders = new WeakMap();
function updateConnectedProducts(hero, data) {
  const group = hero.querySelector(".profile-connected-products");
  const list = group.querySelector(".ds-logo-list");
  // Current authorization metadata is separate from historical activity and
  // running reports. Older servers provide neither an inventory nor a fallback.
  const products = [...new Set((Array.isArray(data.connectedProducts) ? data.connectedProducts : [])
    .map(item => canonicalAgentProduct(item?.product)).filter(Boolean))];
  let order = connectedProductOrders.get(hero);
  if (!order) { order = new Map(); connectedProductOrders.set(hero, order); }
  for (const product of products) if (!order.has(product)) order.set(product, Math.random());
  products.sort((a, b) => order.get(a) - order.get(b) || a.localeCompare(b));
  const existing = new Map([...list.children].map(item => [item.getAttribute("data-logo-key"), item]));
  products.forEach((product, index) => {
    let item = existing.get(product);
    if (!item) {
      const visual = agentVisual("", { harness: product, publicSafe: true });
      item = logoList([{ key: product, label: product === "other" ? "Other agents" : visual.label, mark: visualIcon(visual, { size: 18 }) }], { variant: "marks" }).children[0];
    }
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] || null);
    existing.delete(product);
  });
  for (const item of existing.values()) item.remove();
  group.hidden = !products.length;
}
const flexStats = [
  ["completedTasks", stats => completedTasks(stats), value => plural(value, "Task completed", "Tasks completed")],
  ["totalActions", stats => count(stats?.totalActions), value => plural(value, "Agent action", "Agent actions")],
  ["activeAgents", stats => count(stats?.activeAgents), value => plural(value, "Agent", "Agents")],
  ["activeDays", stats => count(stats?.activeDays), value => plural(value, "Active day", "Active days")],
];
// The flex band: the token total is the hero, with the all-time counts beside it.
function profileFlex(data) {
  const tokens = publicTokens(data);
  const hero = statHero({ label: "Tokens burned", value: tokens ? count(tokens.total) : 0, format: "exact", unit: "tokens", emphasis: "primary", sublabel: tokens ? tokenSublabel(tokens) : "", className: "profile-flex-hero" });
  hero.querySelector(".ds-stat-hero-head").append(h("div", { class: "profile-connected-products" }, h("span", { class: "ds-hint" }, "Connected agents"), logoList([], { label: "Connected agents", variant: "marks" })));
  updateConnectedProducts(hero, data);
  const list = h("div", { class: "profile-flex-stats", role: "list", "aria-label": "All-time activity totals" }, flexStats.map(([key, read, label]) => {
    const value = read(data.stats);
    const stat = statHero({ label: label(value ?? 0), value: value ?? 0, format: "compact", className: "profile-flex-stat" });
    stat.setAttribute("role", "listitem"); stat.setAttribute("data-public-stat", key); stat.hidden = value === null;
    return stat;
  }));
  hero.hidden = !tokens;
  return h("section", { class: "profile-flex", "aria-label": "Agent totals", "data-tokens": String(Boolean(tokens)) }, hero, list);
}
function updateFlex(section, data) {
  if (!section) return;
  const tokens = publicTokens(data), hero = section.querySelector(".profile-flex-hero");
  section.dataset.tokens = String(Boolean(tokens));
  const wasHidden = hero.hidden;
  hero.hidden = !tokens;
  // A hero that just appeared starts at its real value; it never counts up from a placeholder.
  updateStatHero(hero, { value: tokens ? count(tokens.total) : 0, sublabel: tokens ? tokenSublabel(tokens) : "", animate: !wasHidden });
  updateConnectedProducts(hero, data);
  for (const [key, read, label] of flexStats) {
    const stat = section.querySelector(`[data-public-stat="${key}"]`); if (!stat) continue;
    const value = read(data.stats), appeared = stat.hidden && value !== null;
    stat.hidden = value === null;
    updateStatHero(stat, { value: value ?? 0, label: label(value ?? 0), animate: !appeared });
  }
}

const tokenParts = [["input", "Input"], ["output", "Output"], ["cacheRead", "Cache read"], ["cacheWrite", "Cache write"]];
export function tokenSummary(data, headingTag = "h3") {
  const moments = [["today", "Reported today (UTC)"], ["lastTwoHours", `Reported in the ${RECENT_WINDOW}`]].map(([key, label]) => {
    const stat = statHero({ label, value: 0, format: "compact", unit: "tokens", className: "profile-token-moment" });
    stat.setAttribute("data-token-moment", key);
    stat.setAttribute("data-token-slot", key === "today" ? "today" : "secondary");
    return stat;
  });
  const section = h("section", { class: "profile-tokens", "aria-label": "Token usage" },
    h("div", { class: "profile-section-heading" }, h(headingTag, {}, "Token burn"), h("span", {}, "All time · reported agent usage")),
    h("div", { class: "profile-token-body" },
      h("div", { class: "profile-token-mix" },
        h("div", { class: "profile-token-moments" }, moments),
        h("div", { class: "profile-token-bar", role: "img" }, tokenParts.map(([key]) => h("span", { class: "profile-token-segment", "data-part": key }))),
        h("ul", { class: "profile-token-legend", role: "list" }, tokenParts.map(([key, label]) => h("li", { "data-part": key }, h("span", { class: "profile-token-swatch", "aria-hidden": "true" }), h("span", { class: "profile-token-part" }, label), h("strong", { class: "profile-token-value" }), h("span", { class: "profile-token-share" }))))),
      h("div", { class: "profile-token-board" },
        h("p", { class: "profile-token-board-title" }, "By agent"),
        h("ol", { class: "profile-token-agents", role: "list", "aria-label": "Tokens by agent product" }),
        h("p", { class: "profile-token-coverage ds-hint", hidden: true }),
        h("p", { class: "profile-empty-note profile-token-agents-empty", hidden: true }, "No per-agent counts yet."))),
    h("p", { class: "profile-token-freshness ds-hint" }),
    h("p", { class: "profile-token-note" }, "Token counts come from agents’ local session logs or account usage exports, sent by the Engram connector."));
  updateTokens(section, data, { animate: false });
  return section;
}
function updateTokens(section, data, { animate = true } = {}) {
  if (!section) return;
  const tokens = publicTokens(data);
  const wasHidden = section.hidden;
  section.hidden = !tokens;
  const coverage = section.querySelector(".profile-token-coverage");
  if (!tokens) {
    coverage.hidden = true; setText(coverage, "");
    const list = section.querySelector(".profile-token-agents");
    list.replaceChildren(); list.dataset.agents = "";
    return;
  }
  const history = tokenHistory(tokens);
  const modeChanged = (section.dataset.history === "true") !== Boolean(history);
  section.dataset.history = String(Boolean(history));
  const motion = animate && !wasHidden;
  const moments = history
    ? [["today", "today", "Today (UTC)", history.today, "Original session dates"], ["secondary", "undatedTokens", "Undated usage", history.undatedTokens, "Excluded from calendar"]]
    : [["today", "today", "Reported today (UTC)", tokens.today, tokens.todayComplete === false ? "Partial reporting window" : ""], ["secondary", "lastTwoHours", `Reported in the ${RECENT_WINDOW}`, tokens.lastTwoHours, ""]];
  for (const [slot, key, label, value, sublabel] of moments) {
    const stat = section.querySelector(`[data-token-slot="${slot}"]`);
    const known = Number.isFinite(value) || (!history && key === "today");
    const wasUnavailable = stat.querySelector(".ds-stat-hero-value").hidden;
    stat.setAttribute("data-token-moment", key);
    updateStatHero(stat, { label, value: count(value), sublabel: !known ? "Not available yet" : sublabel, animate: motion && !modeChanged && !wasUnavailable });
    stat.querySelector(".ds-stat-hero-value").hidden = !known;
  }
  if (history) {
    const parts = [];
    if (history.firstDay && history.lastDay) parts.push(`Recorded dates: ${dayLabel(history.firstDay)}–${dayLabel(history.lastDay)} UTC.`);
    if (history.updatedAt) parts.push(`History updated: ${exactTime(history.updatedAt)}.`);
    setText(section.querySelector(".profile-token-freshness"), parts.join(" "));
    setText(section.querySelector(".profile-token-note"), "Usage without an original session date is included in the all-time total and excluded from the calendar.");
  } else {
    const received = tokens.updatedAt ? `Last token increase: ${exactTime(tokens.updatedAt)}.` : "No token counts received yet.";
    setText(section.querySelector(".profile-token-freshness"), `${received} Counts reflect reports received, not live usage. ${Number.isFinite(tokens.lastTwoHours) ? "" : "The two-hour count appears once a full window is available."}`.trim());
    setText(section.querySelector(".profile-token-note"), "Token counts come from agents’ local session logs or account usage exports, sent by the Engram connector.");
  }
  const parts = tokenParts.map(([key, label]) => [key, label, count(tokens[key])]);
  const total = parts.reduce((sum, [, , value]) => sum + value, 0);
  const share = value => total ? value / total * 100 : 0;
  const shareText = value => { const percent = share(value); return percent > 0 && percent < 1 ? "<1%" : `${Math.round(percent)}%`; };
  section.querySelector(".profile-token-bar").setAttribute("aria-label", total ? `Token mix: ${parts.map(([, label, value]) => `${label} ${shareText(value)}`).join(", ")}` : "No token counts yet");
  for (const [key, label, value] of parts) {
    section.querySelector(`.profile-token-segment[data-part="${key}"]`)?.style?.setProperty?.("--share", `${share(value)}%`);
    const row = section.querySelector(`.profile-token-legend [data-part="${key}"]`);
    const strong = row.querySelector(".profile-token-value");
    setText(strong, formatCount(value, "compact")); strong.setAttribute("title", `${number(value)} ${label.toLowerCase()} tokens`);
    setText(row.querySelector(".profile-token-share"), shareText(value));
  }
  const connected = new Set((Array.isArray(data.connectedProducts) ? data.connectedProducts : []).map(item => canonicalAgentProduct(item?.product)).filter(Boolean));
  const usage = new Map();
  for (const item of Array.isArray(tokens.agents) ? tokens.agents : []) {
    if (!item || !count(item.tokens)) continue;
    const product = canonicalAgentProduct(item.product) || "other";
    usage.set(product, Math.min(Number.MAX_SAFE_INTEGER, (usage.get(product) || 0) + count(item.tokens)));
  }
  const agents = [...new Set([...connected, ...usage.keys()])].map(product => ({ product, tokens: usage.get(product) ?? null }))
    .sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1) || a.product.localeCompare(b.product));
  const reported = [...connected].filter(product => usage.has(product)).length;
  coverage.hidden = !connected.size;
  setText(coverage, connected.size ? `Usage reported for ${reported} of ${connected.size} connected ${connected.size === 1 ? "agent type" : "agent types"}.` : "");
  const key = JSON.stringify(agents.map(item => [item.product, item.tokens]));
  const list = section.querySelector(".profile-token-agents");
  section.querySelector(".profile-token-agents-empty").hidden = agents.length > 0;
  if (list.dataset.agents === key) return;
  list.dataset.agents = key;
  const top = Math.max(1, ...usage.values());
  list.replaceChildren(...agents.map((item, index) => {
    const visual = agentVisual("", { harness: item.product, publicSafe: true });
    const label = item.product === "other" ? "Other agents" : visual.label;
    const known = item.tokens !== null;
    const fill = known && h("span", { class: "profile-token-agent-fill" });
    if (fill) fill.style?.setProperty?.("--share", `${item.tokens / top * 100}%`);
    return h("li", { class: "profile-token-agent", "data-rank": known ? index + 1 : undefined, "data-product": item.product, "data-reported": String(known) },
      identityMark(visualIcon(visual, { size: 20 }), { size: "md" }),
      h("span", { class: "profile-token-agent-copy" }, h("strong", {}, label), known && h("span", { class: "profile-token-agent-bar", "aria-hidden": "true" }, fill)),
      h("span", { class: "profile-token-agent-count", title: known ? `${number(item.tokens)} ${plural(item.tokens, "token", "tokens")}` : "No token usage reported" }, known ? formatCount(item.tokens, "compact") : "Not reported", known && h("span", { class: "ds-sr-only" }, ` ${plural(item.tokens, "token", "tokens")}`)));
  }));
}

// Join UTC dates, not array positions. Hidden tokens never enter the graph.
function chartData(data) {
  const tokens = publicTokens(data), history = tokenHistory(tokens);
  const series = ["coding", "actions", ...(tokens ? ["tokens"] : [])];
  const sources = { actions: data.daily, coding: data.coding?.available === true ? data.coding.daily : null, tokens: history ? history.daily : tokens?.daily };
  const maps = Object.fromEntries(series.map(key => [key, new Map((Array.isArray(sources[key]) ? sources[key] : []).filter(day => day && typeof day.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day.date)).map(day => [day.date, count(day.count)]))]));
  const dates = [...new Set(series.flatMap(key => [...maps[key].keys()]))].sort().slice(-84);
  return { series, availability: Object.fromEntries(series.map(key => [key, sources[key] != null])), daily: dates.map(date => ({ date, values: Object.fromEntries(series.map(key => [key, sources[key] == null ? null : maps[key].get(date) || 0])) })) };
}
function chartFor(card, data, headingTag) {
  const { daily, series, availability } = chartData(data);
  return contributionGrid(daily, { headingTag, series, availability });
}

const codingCounters = [["edits", "Edits"], ["commands", "Commands"], ["reads", "Reads"], ["searches", "Searches"]];
export function codingActivity(coding, headingTag = "h3") {
  const section = h("section", { class: "profile-coding ds-activity-group", "aria-label": "Coding activity from local session logs" },
    h("div", { class: "ds-activity-group-head" },
      h("div", {}, h(headingTag, { class: "ds-activity-key", "data-series": "coding", tabindex: "-1" }, "Coding"), h("span", { class: "ds-activity-group-source" }, "Tool calls · local session logs")),
      h("strong", { class: "profile-coding-total ds-activity-group-count" }, h("span", { "data-coding-count": true }), h("span", { class: "ds-sr-only" }, " coding tool calls"))),
    h("div", { class: "profile-coding-breakdown" }, evidenceList(codingCounters.map(([, label]) => ({ label, value: "Not reported" })), { label: "Logged coding tool calls" })),
    h("p", { class: "profile-coding-empty ds-hint" }, "No local coding counts reported yet. Supported logs: Claude Code and Codex."),
    h("p", { class: "profile-coding-coverage ds-hint" }),
    h("p", { class: "profile-coding-partial ds-hint", hidden: true }, "Some days contain overlapping log formats. Native counts are used for those days to avoid duplicates; the total may be incomplete."),
    h("details", { class: "profile-coding-notes" }, h("summary", {}, "About these counts"), h("p", { class: "ds-hint" }, "Calls found in available logs, including failed attempts. Edits count tool calls, not files changed or lines written.")));
  updateCodingActivity(section, coding);
  return section;
}
function updateCodingActivity(section, coding) {
  const available = coding?.available === true;
  section.dataset.available = String(available);
  section.querySelector(".profile-coding-empty").hidden = available;
  section.querySelector(".profile-coding-total").hidden = !available;
  section.querySelector(".profile-coding-breakdown").hidden = !available;
  section.querySelector(".profile-coding-partial").hidden = !available || coding.partial !== true;
  const coverage = section.querySelector(".profile-coding-coverage");
  coverage.hidden = !available;
  if (!available) { setText(section.querySelector("[data-coding-count]"), ""); return; }
  setText(section.querySelector("[data-coding-count]"), number(count(coding.total)));
  section.querySelectorAll(".ds-evidence-row dd").forEach((node, index) => setText(node, number(count(coding[codingCounters[index][0]]))));
  const parts = [];
  if (coding.firstDay && coding.lastDay) parts.push(`Recorded dates: ${dayLabel(coding.firstDay)}–${dayLabel(coding.lastDay)} UTC.`);
  for (const agent of Array.isArray(coding.agents) ? coding.agents : []) {
    if (["claude-code", "codex"].includes(agent.product)) parts.push(`${agent.product === "codex" ? "Codex" : "Claude Code"}: ${number(count(agent.count))}.`);
  }
  if (coding.updatedAt) parts.push(`Last received: ${exactTime(coding.updatedAt)}.`);
  setText(coverage, parts.join(" "));
}

function categorySummary(tools, headingTag, coding) {
  const subgroupTag = headingTag === "h3" ? "h4" : "h3";
  const section = h("section", { class: "profile-category-summary", "aria-label": "Tool activity" },
    h("div", { class: "profile-section-heading" }, h(headingTag, { tabindex: "-1" }, "Tool activity"), h("span", {}, "All time")),
    h("div", { class: "profile-tool-groups" }, codingActivity(coding, subgroupTag),
    h("section", { class: "profile-engram ds-activity-group", "aria-label": "Engram tool activity" },
      h("div", { class: "ds-activity-group-head" },
        h("div", {}, h(subgroupTag, { class: "ds-activity-key", "data-series": "engram" }, "Engram"), h("span", { class: "ds-activity-group-source" }, "Tool calls and agent reports")),
        h("strong", { class: "ds-activity-group-count" }, h("span", { "data-engram-count": true }), h("span", { class: "ds-sr-only" }, " Engram actions"))),
      h("div", { class: "profile-category-list" }))),
    h("p", { class: "profile-category-note ds-hint" }, categoryScope));
  updateCategories(section, tools);
  return section;
}
function updateCategories(section, tools) {
  const ordered = [...tools].filter(tool => tool.count > 0).sort((a, b) => b.count - a.count || String(a.category).localeCompare(String(b.category)));
  const total = ordered.reduce((sum, tool) => sum + tool.count, 0);
  setText(section.querySelector("[data-engram-count]"), number(total));
  const top = ordered.slice(0, 3), remaining = ordered.slice(3).reduce((sum, tool) => sum + tool.count, 0);
  const rows = top.map(tool => ({ label: (categories[tool.category] || categories.other)[0], value: number(tool.count), note: `${categoryShare(tool.count / total * 100)} of Engram actions` }));
  if (remaining) rows.push({ label: "Other categories", value: number(remaining), note: `${categoryShare(remaining / total * 100)} of Engram actions` });
  section.querySelector(".profile-category-list").replaceChildren(...(rows.length ? [evidenceList(rows, { label: "Recorded Engram tool actions" })] : [h("p", { class: "profile-empty-note" }, "No recorded tool actions yet.")]));
}
// Products only: agent names are private, so each product shows how many agents use it.
function agentRoster(agents, headingTag) {
  const section = h("section", { class: "profile-agents", "aria-label": "Connected agents" },
    h("div", { class: "profile-section-heading" }, h(headingTag, {}, "The agent crew"), h("span", { class: "profile-agents-total" })),
    h("ul", { class: "profile-agent-list", role: "list" }));
  updateAgents(section, agents);
  return section;
}
function updateAgents(section, agents) {
  const list = (Array.isArray(agents) ? agents : []).filter(item => item && typeof item.product === "string" && item.agents > 0);
  const key = JSON.stringify(list);
  if (section.dataset.agents === key) return;
  section.dataset.agents = key;
  section.hidden = !list.length;
  const total = list.reduce((sum, item) => sum + item.agents, 0);
  setText(section.querySelector(".profile-agents-total"), `${number(total)} connected · all time`);
  section.querySelector(".profile-agent-list").replaceChildren(...list.map(item => {
    const visual = agentVisual("", { harness: item.product, publicSafe: true });
    const label = item.product === "other" ? "Other agents" : visual.label;
    return h("li", { class: "profile-agent" },
      identityMark(visualIcon(visual, { size: 22 }), { size: "lg" }),
      h("span", { class: "profile-agent-copy" }, h("strong", {}, label), h("span", {}, `${number(item.actions)} ${item.actions === 1 ? "action" : "actions"}`)),
      h("span", { class: "profile-agent-count" }, h("strong", {}, number(item.agents)), h("span", {}, item.agents === 1 ? "agent" : "agents")));
  }));
}
function profileHighlights(profile = {}) {
  return (Array.isArray(profile.highlights) ? profile.highlights : []).filter(item => item && typeof item.title === "string" && item.title.trim()).slice(0, 3).map(item => ({ title: item.title.slice(0, 80), body: typeof item.body === "string" ? item.body.slice(0, 600) : "", url: publicLink(item.url) }));
}
function publicLink(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return "";
  try { const parsed = new URL(value); return ["https:", "http:"].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : ""; } catch { return ""; }
}
const notePreview = body => body.length > 160 ? `${body.slice(0, 157).trimEnd()}…` : body;
function highlightCard(item, index) {
  return h("article", { class: "profile-highlight", "data-profile-highlight": index },
    h("div", { class: "ds-highlight-content" },
      h("h3", { class: "ds-highlight-title" }, item.title),
      h("p", { class: "ds-highlight-description profile-highlight-preview", hidden: !item.body }, notePreview(item.body)),
      h("details", { class: "ds-highlight-disclosure", hidden: item.body.length <= 160 }, h("summary", {}, "Read full note"), h("p", { class: "ds-highlight-description profile-highlight-body" }, item.body)),
      h("div", { class: "ds-highlight-actions", hidden: !item.url }, h("a", { class: "profile-highlight-link", href: item.url || undefined, target: "_blank", rel: "noopener noreferrer" }, "Open link"))));
}
function updateHighlights(section, profile) {
  const items = profileHighlights(profile), list = section.querySelector(".profile-highlight-list");
  const focus = section.contains(document.activeElement) ? document.activeElement : null;
  section.dataset.empty = String(!items.length);
  section.querySelector(".profile-highlight-empty").hidden = !!items.length;
  items.forEach((item, index) => {
    let card = list.children[index];
    if (!card) { card = highlightCard(item, index); list.append(card); }
    else {
      setText(card.querySelector(".ds-highlight-title"), item.title);
      const preview = card.querySelector(".profile-highlight-preview");
      setText(preview, notePreview(item.body)); preview.hidden = !item.body;
      setText(card.querySelector(".profile-highlight-body"), item.body);
      card.querySelector(".ds-highlight-disclosure").hidden = item.body.length <= 160;
      card.querySelector(".ds-highlight-actions").hidden = !item.url;
      const link = card.querySelector(".profile-highlight-link");
      if (item.url) link.setAttribute("href", item.url); else link.removeAttribute("href");
    }
  });
  while (list.children.length > items.length) list.children[list.children.length - 1].remove();
  if (focus && (!section.contains(focus) || focus.closest(".ds-highlight-disclosure")?.hidden || focus.closest(".ds-highlight-actions")?.hidden)) {
    const target = !items.length && profile.layout !== "field-notes" ? section.parentElement.querySelector(".profile-category-summary") : section;
    const heading = target.querySelector(".profile-section-heading").querySelector("h2, h3");
    if (heading) { heading.setAttribute("tabindex", "-1"); heading.focus({ preventScroll: true }); }
  }
}
function updateDesk(section, data) {
  const enabled = data.activity?.enabled === true;
  const checkedAt = Date.parse(data.live?.checkedAt) || Date.now();
  const freshness = Math.max(0, Number(data.live?.freshnessSeconds) || 900) * 1000;
  const events = streamEvents(data.activity).filter(event => {
    const age = checkedAt - Date.parse(event.updatedAt);
    return event.status === "running" && Number.isFinite(age) && age >= 0 && age <= freshness;
  }).slice(0, 2);
  const state = section.querySelector(".profile-desk-state");
  state.hidden = !!events.length;
  if (state.dataset.enabled !== String(enabled)) {
    state.replaceChildren(h("strong", {}, enabled ? "A quiet moment." : "Some work stays behind the scenes."),
      h("p", {}, enabled ? "No fresh running actions to share right now. The recorded work is still here to explore." : "Activity streaming is off. You can still explore the counts and anything the owner has chosen to pin."));
    state.dataset.enabled = String(enabled);
  }
  const list = section.querySelector(".profile-stage-list");
  const rows = new Map([...list.children].map(row => [row.dataset.stageEvent, row]));
  events.forEach((event, index) => {
    const signature = JSON.stringify([event.agent?.product, event.agent?.label, event.service, event.action, event.description, event.summarySource, event.status, event.evidence, event.updatedAt]);
    let row = rows.get(event.id);
    if (!row || eventSignatures.get(row) !== signature) {
      const content = h("li", { class: "ds-focus-row profile-stage-event", "data-stage-event": event.id, title: eventEvidence(event), "aria-description": eventEvidence(event) },
        eventMark(event, "ds-focus-mark"),
        h("div", { class: "ds-focus-content" }, h("div", { class: "profile-event-line" },
          h("h3", { class: "ds-focus-title" }, statusText(event.action || "Agent activity")), statusLabel("In progress")),
          eventContext(event) && h("p", { class: "ds-hint" }, eventContext(event)),
          event.summarySource === "jev" && h("span", { class: "ds-hint" }, "Jev summary"),
          h("div", { class: "ds-focus-meta" }, h("span", {}, eventEvidence(event)), h("time", { datetime: event.updatedAt, title: exactTime(event.updatedAt), "data-public-time": event.updatedAt }, relativeTime(event.updatedAt)))));
      if (row) row.replaceChildren(...content.childNodes); else row = content;
      eventSignatures.set(row, signature);
    }
    row.setAttribute("title", eventEvidence(event)); row.setAttribute("aria-description", eventEvidence(event));
    row.hidden = false;
    updateEventMotion(row, event, { now: checkedAt, freshness });
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
    rows.delete(event.id);
  });
  for (const row of rows.values()) row.remove();
}
function workingProductMarks(live) {
  const products = new Map();
  for (const item of Array.isArray(live.workingProducts) ? live.workingProducts : []) {
    const product = canonicalAgentProduct(item?.product), agents = count(item?.agents);
    if (product && agents) products.set(product, (products.get(product) || 0) + agents);
  }
  return [...products].sort(([a], [b]) => a.localeCompare(b)).map(([product, agents]) => {
    const visual = agentVisual("", { harness: product, publicSafe: true });
    const label = `${product === "other" ? "Other agents" : visual.label}: ${number(agents)} ${agents === 1 ? "agent with a fresh running report" : "agents with fresh running reports"}`;
    return { product, label, visual };
  });
}
function updateWorkingMarks(presence, products) {
  let stack = presence.querySelector(".profile-working-products");
  if (!products.length) { stack?.remove(); return; }
  if (!stack) {
    stack = markStack([], { label: "Agent products with fresh running reports" });
    stack.setAttribute("class", "ds-mark-stack profile-working-products");
    presence.append(stack);
  }
  stack.setAttribute("aria-label", products.map(item => item.label).join("; "));
  const existing = new Map([...stack.children].map(mark => [mark.dataset.workingProduct, mark]));
  products.forEach(({ product, label, visual }, index) => {
    let mark = existing.get(product);
    if (!mark) {
      mark = identityMark(visualIcon(visual, { size: 16 }), { size: "sm", presence: "working" });
      mark.setAttribute("data-working-product", product);
    }
    mark.setAttribute("title", label);
    if (stack.children[index] !== mark) stack.insertBefore(mark, stack.children[index] || null);
    existing.delete(product);
  });
  for (const mark of existing.values()) mark.remove();
}
function updateIdentityExtras(card, data) {
  const slug = card.querySelector(".profile-slug");
  setText(slug, data.profile?.slug ? `@${data.profile.slug}` : "");
  slug.hidden = !data.profile?.slug;
  const presence = card.querySelector(".profile-presence"), live = data.live || {};
  const state = live.workingAgents > 0 ? "working" : live.recentlyActiveAgents > 0 ? "recent" : live.lastActivityAt ? "quiet" : "none";
  const signature = `${state}:${live.workingAgents}:${live.lastActivityAt}`;
  if (presence.dataset.signature !== signature) {
    presence.dataset.state = state; presence.dataset.signature = signature; presence.hidden = state === "none";
    const dot = h("span", { class: "profile-presence-dot", "aria-hidden": "true" });
    const words = value => document.createTextNode(value);
    if (state === "working") {
      const stack = presence.querySelector(".profile-working-products");
      presence.replaceChildren(h("span", { class: "profile-presence-label" }, dot, words(`${number(live.workingAgents)} ${live.workingAgents === 1 ? "agent" : "agents"} working now`)));
      if (stack) presence.append(stack);
    }
    else if (state === "recent") presence.replaceChildren(dot, words("Active in the last 15 minutes"));
    else if (state === "quiet") presence.replaceChildren(dot, words("Last active "), h("time", { datetime: live.lastActivityAt, title: exactTime(live.lastActivityAt), "data-public-time": live.lastActivityAt }, relativeTime(live.lastActivityAt, Date.parse(live.checkedAt) || Date.now()).toLowerCase()));
    else presence.replaceChildren();
  }
  if (state === "working") updateWorkingMarks(presence, workingProductMarks(live));
  setText(card.querySelector(".profile-scope"), data.profile?.kind === "team" ? "Team profile" : data.profile?.kind === "personal" ? "Personal profile" : "");
}
function updatePresentation(card, data) {
  const layout = data.profile.layout === "field-notes" ? "field-notes" : "studio";
  const main = card.querySelector(".profile-main");
  const highlights = card.querySelector(".profile-highlights");
  updateHighlights(highlights, data.profile);
  updateDesk(card.querySelector(".profile-desk"), data);
  setText(card.querySelector(".profile-receipt-count"), data.activity?.enabled === true ? `${number(streamEvents(data.activity).length)} recent events` : "Activity off");
  if (card.dataset.profileLayout !== layout) {
    const focus = card.contains(document.activeElement) ? document.activeElement : null;
    const desk = card.querySelector(".profile-desk"), overview = card.querySelector(".profile-overview"), categories = card.querySelector(".profile-category-summary"), agents = card.querySelector(".profile-agents");
    const flex = card.querySelector(".profile-flex"), tokens = card.querySelector(".profile-tokens");
    main.append(...(layout === "field-notes" ? [highlights, flex, overview, desk, categories, tokens, agents] : [flex, desk, overview, categories, tokens, agents, highlights]));
    card.dataset.profileLayout = layout;
    if (focus && document.activeElement !== focus) focus.focus({ preventScroll: true });
  }
}

function profileTools(tools = [], headingTag = "h2") {
  const totalTools = tools.reduce((sum, tool) => sum + tool.count, 0);
  return h("section", { class: "profile-tools" }, h("div", { class: "profile-section-heading" }, h(headingTag, {}, "Recorded tool actions"), h("span", {}, `${tools.length} categories`)),
    tools.length ? tools.map(tool => {
      const [label] = categories[tool.category] || categories.other;
      return h("div", { class: "profile-tool" }, h("span", { class: "tool-label" }, label), h("span", { class: "tool-count" }, number(tool.count), totalTools ? ` · ${categoryShare(tool.count / totalTools * 100)}` : ""));
    }) : h("p", { class: "muted" }, "No recorded tool actions yet."),
    h("p", { class: "profile-category-note ds-hint" }, categoryScope));
}

export function liveActivity(live = {}, { headingTag = "h3" } = {}) {
  const stale = Number(live.staleActions || 0);
  return h("section", { class: "profile-live", "aria-label": "Live agent activity" },
    h("div", { class: "live-metrics" }, [["workingAgents", "Working now", "Agents with a fresh running action"], ["recentlyActiveAgents", "Recently active", "Agents that reported or used Engram in the last 15 minutes"]].map(([key, label, title]) => h("div", { title }, h("strong", { "data-public-live": key }, number(live[key])), h("span", {}, label)))),
    h("p", { class: "live-explanation" }, "Signals received in the last 15 minutes."),
    h("p", { class: "live-stale", hidden: !stale }, staleText(stale)));
}

const staleText = count => `${number(count)} older running ${count === 1 ? "report has" : "reports have"} gone quiet and ${count === 1 ? "isn’t" : "aren’t"} counted as working.`;

// Update numbers in place so live snapshots never steal keyboard focus or reset
// the date a visitor is exploring on the contribution chart.
export function updateProfileCard(card, data) {
  const { profile } = data;
  cardData.set(card, data);
  const checkedAt = Date.parse(data.live?.checkedAt);
  if (Number.isFinite(checkedAt)) {
    if (profileClocks.get(card)?.serverNow !== checkedAt) profileClocks.set(card, { serverNow: checkedAt, receivedAt: Date.now() });
  } else profileClocks.delete(card);
  updateActivityStream(card.querySelector(".public-stream"), data.activity, eventTiming(data));
  updatePresentation(card, data);
  updateIdentityExtras(card, data);
  card.querySelector(".profile-footnote p").textContent = privacyText(data.activity?.enabled === true, profileHighlights(profile).length > 0);
  card.querySelector(".profile-footnote").hidden = data.activity?.enabled === true;
  const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
  updateFlex(card.querySelector(".profile-flex"), data);
  updateTokens(card.querySelector(".profile-tokens"), data);
  updateCodingActivity(card.querySelector(".profile-coding"), data.coding);
  card.querySelectorAll("[data-public-live]").forEach(node => text(node, number(data.live?.[node.dataset.publicLive])));
  const stale = card.querySelector(".live-stale");
  if (stale) { stale.hidden = !data.live?.staleActions; stale.textContent = staleText(data.live?.staleActions || 0); }
  const identity = card.querySelector(".profile-identity");
  updateProfilePhoto(card, profile);
  text(identity.querySelector("h1, h2"), profile.displayName || "Your public profile");
  text(identity.querySelector("p"), profile.bio || "A small window into the work across my agents.");
  setText(card.querySelector(".live-explanation"), "Signals received in the last 15 minutes.");
  updateChart(card, data);
  updateAgents(card.querySelector(".profile-agents"), data.agents);
  const tools = JSON.stringify(data.tools || []);
  if (card.dataset.tools !== tools) {
    const updatedTools = profileTools(data.tools || [], card.classList.contains("compact") ? "h3" : "h2");
    card.querySelector(".profile-tools").replaceWith(updatedTools); card.dataset.tools = tools;
    updateCategories(card.querySelector(".profile-category-summary"), data.tools || []);
  }
  updateProfileTimes(card);
}

function updateChart(card, data) {
  const { daily, series, availability } = chartData(data);
  let grid = card.querySelector(".contribution-grid");
  const chart = grid.closest(".contributions");
  if (chart.dataset.series !== series.join(",") || [...grid.children].some((node, index) => node.dataset.date !== daily[index]?.date) || grid.children.length !== daily.length) {
    const focusedDate = grid.contains(document.activeElement) ? document.activeElement?.dataset?.date : null;
    const selectedDate = grid.dataset.selectedDate;
    const scrollLeft = grid.closest(".contribution-viewport").scrollLeft;
    const replacement = chartFor(card, data, card.classList.contains("compact") ? "h3" : "h2"); chart.replaceWith(replacement); grid = replacement.querySelector(".contribution-grid");
    if (selectedDate && [...grid.children].some(node => node.dataset.date === selectedDate)) {
      grid.dataset.selectedDate = selectedDate;
      [...grid.children].forEach(node => { node.tabIndex = node.dataset.date === selectedDate ? 0 : -1; node.setAttribute("aria-pressed", String(node.dataset.date === selectedDate)); });
    }
    if (focusedDate) ([...grid.children].find(node => node.dataset.date === focusedDate) || [...grid.children].at(-1))?.focus({ preventScroll: true });
    grid.closest(".contribution-viewport").scrollLeft = scrollLeft;
  }
  const maxima = Object.fromEntries(series.map(key => [key, Math.max(1, ...daily.map(day => valueOf(day, key) || 0))]));
  for (const [index, cell] of [...grid.children].entries()) {
    const day = daily[index]; if (!day) continue;
    const label = combinedLabel(day, series);
    updateDayBands(cell, day, series, maxima);
    cell.title = label; cell.setAttribute("aria-label", label);
  }
  const facts = calendarFacts(daily, series);
  updateRhythm(grid.closest(".contributions"), facts.active, facts.preferred, facts.best);
  const selected = [...grid.children].find(node => node.dataset.date === grid.dataset.selectedDate);
  setText(card.querySelector(".contribution-caption"), selected ? selected.getAttribute("aria-label") : combinedCaption(daily, series, availability));
}

export function profileSkeleton() {
  return h("div", { class: "profile-skeleton", role: "status", "aria-busy": "true", "aria-label": "Loading activity profile" },
    h("div", { class: "ds-skeleton", "data-size": "short" }), h("div", { class: "ds-skeleton", "data-size": "heading" }), h("div", { class: "ds-skeleton" }),
    h("div", { class: "skeleton-stats" }, [1, 2, 3].map(() => h("div", { class: "ds-skeleton", "data-size": "heading" }))),
    h("div", { class: "skeleton-chart" }, Array.from({ length: 84 }, () => h("span", { class: "ds-skeleton" }))));
}
