import { api, AuthError, workspaceApi } from "./api.js";
import { icon } from "./icons.js";
import { profileCard, profileSkeleton, updateProfileCard, updateProfileTimes } from "./profile.js";
import { openShareCardExporter } from "./share-card-export.js";
import { createProfilePresentationEditor, profilePresentationChanged, profilePresentationValue } from "./profile-presentation-editor.js";
import { createProfilePhotoEditor, profilePhotoChanged, profilePhotoUpdate } from "./profile-photo-editor.js";
import { billingPanel, workspacePanel, workspacePending, provisioningPanel, settingsSkeleton } from "./account.js";
import { watchPublicActivity } from "./live-activity.js";
import { activityFeed, activityFilters, activitySkeleton, activityDetail, activityDetailHeader, refreshActivityTimes } from "./activity-view.js";
import { activityDestination, activityHref, activitySections } from "./activity-navigation.js";
import { agentVisual, visualIcon, agentSources, toolVisual, brandIcon, setAgentIdentities, agentIdentity } from "./tooling.js";
import { agentIdentitySection } from "./agent-identity-editor.js";
import { activityKind as normalizeActivityKind, connectionClient, connectionIdentity, withConnectionIdentity } from "./connection-model.js";
import { agentOverview, connectionInventory } from "./connection-view.js";
import { connectionAgents, connectionSetupView } from "./connection-setup-view.js";
import { connectionKeyPayload, genericConnectionDraft } from "./connection-setup-state.js";
import { memoryLoading, setMemoryLoadingDelayed } from "./memory-loading.js";
import { memoryDocumentView } from "./memory-document-view.js";
import { taskReportingSetup, taskReportingInstructions } from "./task-reporting-view.js";
import { taskReportingStatus } from "./task-reporting-model.js";
import { memoryUsagePanel } from "./memory-usage-view.js";
import { aiConfiguration, attentionResults } from "./insights-view.js";
import { confidenceLabel, reviewAllowed, reviewPlan } from "./insight-model.js";
import { onboardingGuide } from "./onboarding-view.js";
import { accessKeyConfiguration, connectionSetupPromptWithKey, maskAccessKey, onboardingProgress, shouldOfferOnboarding, createOnboardingReader } from "./onboarding-model.js";
import { parseInviteEntry, parseSignupPolicy, signupAuthMode, signupEntryMode, emailLinkRecovery } from "./signup-model.js";
import { signupView } from "./signup-view.js";
import { signupAdminPanel } from "./signup-admin.js";
import { sharingView } from "./sharing-view.js";
import { analyticsView } from "./analytics-view.js";
import { approvalsView } from "./approvals-view.js";
import { linkedWorkspacesPanel } from "./linked-workspaces-view.js";
import { handoffsView } from "./handoffs-view.js";
import { executionAttentionView } from "./execution-attention-view.js";
import { jobsBoardView } from "./jobs-board-view.js";
import { executionRuntimeView } from "./execution-runtime-view.js";
import { pushNotificationsView } from "./push-notifications-view.js";
import { workboardView } from "./workboard-view.js";
import { spheresView } from "./spheres-view.js";
import { agentUsageView } from "./agent-usage-view.js";
import { remoteControlView } from "./remote-control-view.js";
import { createRemoteControlClient, clearStoredSigningKey } from "./remote-control-client.js";
import { loadingState, observeLoadingMotion, observeSelects, emptyState, identityMark, markStack, pill, statusPill, commandPalette, showToast, routeProgress, banner, slidingIndicator, themeToggle, attachGlideHighlight } from "./design-system.js";
import { statusLabel } from "./status-label.js";
import { createJevSettingsPanel } from "./jev-settings.js";
import { deviceView } from "./device-view.js";
import { deviceHref, formatUserCode, installCommand, parseDeviceRoute, rememberPendingDevice, takePendingDevice } from "./device-model.js";
import { createAccessClock, friendAccessCard, friendAccessPresentation } from "./access-view.js";
import { applyWorkspaceName, createWorkspaceNameEditor, captureSetupFocus, restoreSetupFocus } from "./workspace-name.js";

const root = document.querySelector("#app");
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "");
const palette = commandPalette([], { placeholder: "Search pages and actions…" });
let detachRailGlide = null;
/** ⌘K commands for the current session. Every entry runs an existing app action. */
function paletteGroups() {
  if (!state.session) return [];
  const go = (hash, label, glyph, keywords = "") => ({ label, glyph: icon(glyph, { size: 16 }), keywords, run: () => { location.hash = hash; } });
  const pages = [go("inbox", "Attention", "bell", "permissions blocked decisions inbox"), go("remote", "Remote", "radio", "live console terminal approval pty handoff"), go("jobs", "Jobs", "layers", "projects tasks work board"), go("workboard", "Workboard", "workflow", "canvases facets handoffs crdt conflicts"), go("activity", "Activity", "activity", "history tasks timeline"), go("usage", "Usage", "zap", "quota remaining limits rate tokens"), go("memory", "Memory", "brain", "pages decisions"), go("connect", "Connections", "plug", "agents keys")];
  if (["owner", "member"].includes(state.session.role)) pages.push(go("spheres", "Spheres", "shield-check", "compartments policy rules scopes"), go("sharing", "Sharing", "share-2", "team excerpts"), go("workspace", "Workspace settings", "settings-2", "members"));
  if (approvalsAvailable()) pages.push(go("approvals", "Memory approvals", "inbox", "requests teammates ask"));
  if (state.session.role === "owner") pages.push(go("showcase", "Public profile", "globe"), go("billing", "Plan & billing", "credit-card", "subscription"));
  if (isOperator()) pages.push(go("analytics", "Site analytics", "filter", "visitors sign-ups traffic funnel"));
  const actions = [];
  if (["owner", "member"].includes(state.session.role)) actions.push({ label: "Connect an agent", glyph: icon("plug-zap", { size: 16 }), keywords: "new key setup", run: () => { location.hash = "connect"; setTimeout(() => beginConnection(), 0); } });
  if (state.session.canWrite !== false) actions.push({ label: "Add a memory", glyph: icon("plus", { size: 16 }), keywords: "remember save", run: () => captureMemory() });
  actions.push({ label: "Search activity", glyph: icon("search", { size: 16 }), keywords: "find", run: () => { location.hash = "activity"; setTimeout(() => document.querySelector(".search")?.focus(), 50); } },
    { label: "Copy setup command", glyph: icon("terminal", { size: 16 }), keywords: "npx install cli", run: async () => { if (await copy(installCommand(location.origin))) showToast("Setup command copied", { glyph: icon("check", { size: 15 }) }); } });
  if (setupState()) actions.push({ label: "Open getting started", glyph: icon("circle-play", { size: 16 }), run: () => openSetup() });
  const themeApi = typeof window !== "undefined" ? window.__edithTheme : null;
  if (themeApi) {
    actions.push(
      { label: "Switch to light mode", glyph: icon("sun", { size: 16 }), keywords: "theme appearance bright", run: () => { themeApi.setPreference("light"); showToast("Light mode enabled", { glyph: icon("sun", { size: 15 }) }); } },
      { label: "Switch to dark mode", glyph: icon("moon", { size: 16 }), keywords: "theme appearance night", run: () => { themeApi.setPreference("dark"); showToast("Dark mode enabled", { glyph: icon("moon", { size: 15 }) }); } },
      { label: "Match system appearance", glyph: icon("sliders-horizontal", { size: 16 }), keywords: "theme appearance auto os", run: () => { themeApi.setPreference("system"); showToast("Following system appearance", { glyph: icon("check", { size: 15 }) }); } },
    );
  }
  const orgs = (state.session.orgs || []).filter(org => org.id !== state.session.org.id);
  const groups = [{ label: "Pages", items: pages }, { label: "Actions", items: actions }];
  if (orgs.length) groups.push({ label: "Switch workspace", items: orgs.map(org => ({ label: org.name, glyph: icon(org.kind === "personal" ? "user" : "users", { size: 16 }), keywords: "workspace org", run: () => switchOrg(String(org.id)) })) });
  groups.push({ label: "Help", items: [
    { label: "Help & support", glyph: icon("life-buoy", { size: 16 }), run: () => window.open("/support", "_blank", "noopener") },
    { label: "What’s new", glyph: icon("megaphone", { size: 16 }), keywords: "changelog", run: () => window.open("/changelog", "_blank", "noopener") },
    { label: "Sign out", glyph: icon("log-out", { size: 16 }), run: () => signOut() }] });
  return groups;
}
const state = {
  session: null, view: "activity", activityTab: "history", activityKind: "all", activities: [], activityStats: {}, checkedAt: null, freshIds: new Set(), agents: [], tools: [], memories: [], tokens: [],
  connections: null, connectionError: "", connectionFetchedAt: 0, connectionList: "current",
  filters: { q: "", agent: "", tool: "", status: "", resource: "", runId: "" },
  account: null,
  insights: null, insightsQuery: "", insightsActivityId: "", insightBusy: false, insightError: "",
  memoryTab: "saved", reviews: [], reviewState: "pending", reviewMore: false,
  device: freshDevice(),
  memoryQuery: "", more: false, loading: false, error: "", demo: Boolean(document.querySelector('meta[name="engram-demo"]')), mcp: "", token: null, showcase: null, showcaseDraft: null,
};
const activityHistoryActive = () => state.view === "activity" && state.activityTab === "history";
const activityChecksActive = () => state.view === "activity" && state.activityTab === "checks";
const activityHandoffsActive = () => state.view === "activity" && state.activityTab === "handoffs";
let generation = 0;
let searchTimer, memoryLoadingTimer;
let returnFocus, returnActivityFocus, returnFocusSelector = null, pendingActivityRender = false;
let detailGeneration = 0;
let showcaseSaving = false;
let previewWatcher;
let profilePhotoEditor;
let currentActivity, activityRequest = 0, activityRefreshTimer;
let inputMode = "pointer";
let navigationOpen = false;
let deferredInstallPrompt = null;
const installListeners = new Set();
const notifyInstallChange = () => { for (const fn of installListeners) { try { fn(); } catch {} } };
const pwaInstallAdapter = {
  canInstall: () => Boolean(deferredInstallPrompt),
  async promptInstall() {
    if (!deferredInstallPrompt) return { outcome: "unavailable" };
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    notifyInstallChange();
    try {
      await promptEvent.prompt();
      return (await promptEvent.userChoice) || { outcome: "accepted" };
    } catch {
      return { outcome: "dismissed" };
    }
  },
  onChange(fn) {
    installListeners.add(fn);
    return () => installListeners.delete(fn);
  },
};
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    deferredInstallPrompt = event;
    notifyInstallChange();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    notifyInstallChange();
  });
}
let accountFocusTarget = null;
let sessionMutation = false, authEpoch = 0;
let insightTimer, pendingInsightRun = false;
let provisioningTimer, provisioningChecking = false, provisioningError = "", provisioningAttempt = 0;
let connectionDraft = null, connectionFocusPending = null, connectionEditor = null, skipDetailReturnFocus = false;
const connectionKeyRequests = new Map();
const connectionMutations = new Map();
let signupPolicy = null, signupPolicyRequest = null, authPanel = null, signupAdmin = null, jevSettingsPanel = null, pendingInviteEntry = null;
let analyticsPanel = null, approvalsPanel = null, linkedPanel = null, sharingPanel = null, sharingSwitchError = null, handoffsPanel = null;
let workboardPanel = null, spheresPanel = null, usagePanel = null, remotePanel = null, workboardCanvasId = null;
let liveWorkspaceSource = null, liveStreamWorkspaceId = null, liveStreamConnected = false;
const liveRefreshTimers = new Map();
let workPanel = null, runtimePanel = null, pushPanel = null, globalPushPanel = null, workRequestId = null, workJobId = null, workVoiceIntent = false, attentionPendingCount = 0;
function isMobileSurface() {
  if (typeof window === "undefined") return false;
  const standalone = Boolean(navigator.standalone || window.matchMedia?.("(display-mode: standalone)")?.matches);
  const narrow = Boolean(window.matchMedia?.("(max-width: 900px)")?.matches);
  return standalone || narrow;
}
function isPushPromptDismissed(workspaceId) {
  try { return sessionStorage.getItem(`edith-push-prompt-dismissed:${workspaceId}`) === "1"; } catch { return false; }
}
function dismissPushPrompt(workspaceId) {
  try { sessionStorage.setItem(`edith-push-prompt-dismissed:${workspaceId}`, "1"); } catch {}
}
function updateAttentionBadge(count) {
  attentionPendingCount = Math.max(0, Math.min(999, Number(count) || 0));
  const label = attentionPendingCount > 99 ? "99+" : attentionPendingCount > 0 ? String(attentionPendingCount) : "";
  const badge = document.querySelector(".ds-tabbar-badge[data-badge='inbox']");
  if (badge) {
    badge.textContent = label;
    badge.hidden = !label;
  }
  if (typeof navigator !== "undefined") {
    if (attentionPendingCount > 0 && typeof navigator.setAppBadge === "function") {
      navigator.setAppBadge(attentionPendingCount).catch(() => null);
    } else if (attentionPendingCount === 0 && typeof navigator.clearAppBadge === "function") {
      navigator.clearAppBadge().catch(() => null);
    }
  }
}
let mountedWorkKey = null;
const workViewState = new Map();
let workspaceNameEpoch = 0;
let deviceRequest = 0, deviceFocusPending = false;
let accessSnapshot = null, accessClock = () => null, accessRefreshTimer, accessRequest = 0, accessError = "", accessRefreshing = false;
const setupByWorkspace = new Map();
const setupReader = createOnboardingReader(workspaceId => api.onboarding(workspaceId), () => state.session?.org.id);
const dialog = el("dialog", { class: "detail", "aria-labelledby": "detail-title" });
dialog.addEventListener("click", event => { if (event.target === dialog) closeDetail(); });
dialog.addEventListener("close", () => {
  dialog.querySelectorAll?.(".memory-document").forEach(node => node._disposeSelection?.());
  document.querySelectorAll?.(".ds-selection-bar").forEach(node => node.remove());
  connectionEditor = null;
  clearDetailContents();
  clearTimeout(memoryLoadingTimer);
  const wasActivity = Boolean(currentActivity);
  detailGeneration += 1; currentActivity = null; ++activityRequest; clearTimeout(activityRefreshTimer);
  if (pendingActivityRender) { pendingActivityRender = false; refreshActivityResults(); }
  const card = returnActivityFocus && [...document.querySelectorAll(".activity-card")].find(node => node.dataset.activityId === returnActivityFocus.id);
  const opener = card && [...card.querySelectorAll("[data-focus-key]")].find(node => node.dataset.focusKey === returnActivityFocus.key);
  const stableOpener = returnFocusSelector && document.querySelector(returnFocusSelector);
  if (skipDetailReturnFocus) skipDetailReturnFocus = false;
  else if (opener) opener.focus(); else if (stableOpener) stableOpener.focus(); else if (returnFocus?.isConnected) returnFocus.focus();
  returnFocusSelector = null;
  returnActivityFocus = null;
  if (wasActivity && state.session && activityHistoryActive() && !state.loading && !sessionMutation) loadActivity({ quiet: true });
});
document.body.append(dialog);
const announcements = el("div", { class: "sr-only", role: "status", "aria-live": "polite" });
document.body.append(announcements);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "value") node.value = value;
    else if (key === "checked") node.checked = value;
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
const button = (label, action, attrs = {}) => el("button", { type: "button", onclick: action, ...attrs }, label);
function iconButton(name, label, action, attrs = {}) {
  return button(icon(name, { size: 16 }), action, { class: "icon-button", title: label, "aria-label": label, ...attrs });
}
function copyButton(label, value, attrs = {}) {
  let copying = false, resetTimer;
  const node = button([icon("copy", { size: 14 }), label], async () => {
    if (copying) return;
    copying = true; clearTimeout(resetTimer); node.setAttribute('aria-busy', 'true'); node.setAttribute('aria-disabled', 'true');
    node.replaceChildren(el('span', { class: 'ds-spinner', 'aria-hidden': 'true' }), 'Copying…');
    const copied = await copy(typeof value === "function" ? value() : value);
    copying = false; node.removeAttribute('aria-busy'); node.removeAttribute('aria-disabled');
    if (!node.isConnected) return;
    if (copied) {
      node.dataset.feedback = 'success'; node.replaceChildren(icon("check", { size: 14, class: 'ds-feedback-icon' }), "Copied");
      resetTimer = setTimeout(() => { if (node.isConnected) { node.replaceChildren(...original); delete node.dataset.feedback; } }, 2000);
    } else node.replaceChildren(...original);
  }, { class: "small", ...attrs });
  const original = [...node.childNodes];
  return node;
}
function busy(button, label, pending) { button.disabled = pending; button.setAttribute('aria-busy', String(pending)); button.replaceChildren(...(pending ? [el("span", { class: "ds-spinner", "aria-hidden": "true" }), label] : [label])); }
function skeletonRows(count = 5, label = "Loading…") {
  return el("div", { class: "ds-panel-list ds-skeleton-panel", role: "status", "aria-live": "polite", "aria-busy": "true" },
    el("div", { class: "ds-panel-head" }, el("span", { class: "ds-spinner", "aria-hidden": "true" }), el("span", {}, label)),
    Array.from({ length: Math.max(1, Math.min(8, count)) }, () => el("div", { class: "ds-skeleton-row", "aria-hidden": "true" }, el("span"), el("span"), el("span"), el("span"))));
}
const option = (value, label) => el("option", { value }, label);
function select(label, value, options, change, attrs = {}) {
  const node = el("select", { "aria-label": label, onchange: event => change(event.target.value), ...attrs }, options.map(([key, text]) => option(key, text)));
  node.value = value;
  return node;
}
const field = (label, input) => el("label", { class: "field" }, label, input);
const day = value => date(value, { month: "short", day: "numeric", year: "numeric" });
function date(value, options) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? "—" : new Intl.DateTimeFormat(undefined, options).format(parsed);
}
function errorMessage(error) { return error instanceof Error ? error.message : "Something went wrong. Please try again."; }
function toast(message, { tone, action } = {}) {
  const failed = tone === "danger" || (!tone && /^(could not|couldn’t|can’t|cannot|unable|failed|something went wrong)/i.test(String(message)));
  showToast(message, { tone: failed ? "danger" : tone || "success", glyph: icon(failed ? "circle-alert" : tone === "info" ? "info" : "circle-check", { size: 16 }), action });
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); announcements.textContent = "Copied to clipboard"; return true; }
  catch { toast("Could not copy. Select and copy the text instead."); return false; }
}
function clearDetailContents() {
  // This dialog is reused. Dispose floating selection listeners and erase fields
  // before detaching contents so no listeners or one-time keys remain reachable.
  dialog.querySelectorAll?.(".memory-document").forEach(node => node._disposeSelection?.());
  document.querySelectorAll?.(".ds-selection-bar").forEach(node => node.remove());
  for (const field of dialog.querySelectorAll("input, textarea")) { field.value = ""; field.removeAttribute("value"); }
  dialog.replaceChildren();
}
function closeDetail() { connectionEditor = null; clearTimeout(memoryLoadingTimer); detailGeneration += 1; dialog.close(); clearDetailContents(); }
function showDetail(title, body, { activity = false, memory = false, reporting = false, returnTo = null } = {}) {
  const previousFocus = document.activeElement;
  const restoreDetailFocus = dialog.open && dialog.contains(previousFocus);
  const restoreCloseFocus = restoreDetailFocus && previousFocus.closest?.(".detail-close-controls");
  clearTimeout(memoryLoadingTimer);
  detailGeneration += 1;
  if (!activity) { currentActivity = null; ++activityRequest; clearTimeout(activityRefreshTimer); }
  dialog.classList.toggle("activity-detail", activity);
  dialog.classList.toggle("memory-detail", memory);
  dialog.classList.toggle("task-reporting-detail", reporting);
  dialog.classList.toggle("motion-open", !dialog.open && inputMode === "pointer");
  if (!dialog.open) {
    returnFocus = document.activeElement;
    returnFocusSelector = returnTo;
    const card = returnFocus?.closest(".activity-card");
    returnActivityFocus = card ? { id: card.dataset.activityId, key: returnFocus.dataset.focusKey } : null;
  }
  dialog.replaceChildren(
    el("div", { class: "detail-header" }, el("span", {}, title), el("div", { class: "detail-close-controls" }, el("kbd", {}, "Esc"), iconButton("x", "Close details", closeDetail))),
    el("div", { class: "detail-body" }, body),
  );
  if (!dialog.open) { dialog.showModal(); dialog.scrollTop = 0; }
  else if (restoreDetailFocus) {
    const target = restoreCloseFocus ? dialog.querySelector(".detail-close-controls button") : dialog.querySelector("#detail-title");
    if (target) { if (!restoreCloseFocus) target.setAttribute("tabindex", "-1"); target.focus({ preventScroll: true }); }
  }
}
function empty(title, description, action, glyph = "activity") { const node = emptyState({ glyph: icon(glyph, { size: 22 }), title, description, action, className: "empty" }); node.setAttribute("data-variant", "dashed"); return node; }
const docsFor = { analytics: "/privacy", activity: "/how-it-works#activity", memory: "/how-it-works#remember", connect: "/how-it-works#connections", device: "/how-it-works#connections", sharing: "/how-it-works#sharing", showcase: "/support", workspace: "/support", billing: "/pricing" };
function heading(title, description, side) {
  const docs = docsFor[state.view] && el("a", { class: "button-link small page-docs", href: docsFor[state.view], target: "_blank", rel: "noopener" }, icon("book-open", { size: 14 }), "Docs");
  return el("div", { class: "page-heading" }, el("div", { class: "ds-heading-group" }, el("h1", {}, title), el("p", {}, description)), el("div", { class: "page-heading-actions" }, docs, side));
}
function notice(message, retry) {
  return el("div", { class: "notice", role: "alert" }, message, retry && button("Try again", retry, { class: "text small" }));
}
function activitySectionHrefs() {
  return {
    historyHref: activityHref({ kind: state.activityKind, filters: state.filters }),
    checksHref: activityHref({ tab: "checks", query: state.insightsQuery, activityId: state.insightsActivityId }),
    handoffsHref: activityHref({ tab: "handoffs" }),
  };
}
function freshDevice(route = { code: "", input: "" }) {
  return { code: route.code, input: route.input || route.code, request: null, loading: false, error: "", errorCode: "", busy: "", result: "",
    entryError: route.input && !route.code ? "Enter the 8-letter code shown in your terminal, like BCDF-GHJK." : "" };
}
function deviceStorage() { try { return window.localStorage; } catch { return null; } }
function writeRoute() {
  if (["inbox", "jobs"].includes(state.view)) {
    const query = new URLSearchParams();
    const id = state.view === "inbox" ? workRequestId : workJobId;
    if (id) query.set(state.view === "inbox" ? "request" : "job", id);
    history.replaceState(null, "", `#${state.view}${query.size ? `?${query}` : ""}`);
    return;
  }
  if (state.view === "workboard") {
    const query = new URLSearchParams();
    if (workboardCanvasId) query.set("canvas", workboardCanvasId);
    history.replaceState(null, "", `#workboard${query.size ? `?${query}` : ""}`);
    return;
  }
  if (state.view === "device") { history.replaceState(null, "", deviceHref(state.device.code)); return; }
  if (state.view === "activity") {
    const hrefs = activitySectionHrefs();
    history.replaceState(null, "", state.activityTab === "checks" ? hrefs.checksHref : state.activityTab === "handoffs" ? hrefs.handoffsHref : hrefs.historyHref);
    for (const key of ["history", "checks", "handoffs"]) document.querySelector(`[data-activity-section="${key}"]`)?.setAttribute("href", hrefs[`${key}Href`]);
    return;
  }
  const query = new URLSearchParams();
  if (state.view === "memory" && state.memoryTab === "review") { query.set("tab", "review"); if (state.reviewState !== "pending") query.set("state", state.reviewState); }
  history.replaceState(null, "", `#${state.view}${query.size ? `?${query}` : ""}`);
}
function readRoute() {
  const [rawView, query = ""] = location.hash.slice(1).split("?");
  const deviceRoute = parseDeviceRoute(location.hash);
  if (deviceRoute) {
    if (state.view !== "device" || deviceRoute.code !== state.device.code || !deviceRoute.code) state.device = freshDevice(deviceRoute);
    state.view = "device"; connectionFocusPending = null;
    return;
  }
  const params = new URLSearchParams(query), destination = activityDestination(rawView, params);
  const fallbackView = !rawView && isMobileSurface() ? "inbox" : "activity";
  state.view = ["inbox", "remote", "jobs", "workboard", "activity", "usage", "memory", "connect", "spheres", "sharing", "approvals", "analytics", "showcase", "workspace", "billing"].includes(destination.view) ? destination.view : fallbackView;
  workRequestId = state.view === "inbox" ? params.get("request") || null : null;
  workVoiceIntent = state.view === "inbox" && params.get("voice") === "1";
  workJobId = state.view === "jobs" ? params.get("job") || null : null;
  workboardCanvasId = state.view === "workboard" ? params.get("canvas") || null : null;
  state.activityTab = destination.activityTab;
  if (state.view !== "connect") connectionFocusPending = null;
  if (activityChecksActive()) {
    const q = params.get("q") || "", activityId = params.get("activityId") || "";
    if (q !== state.insightsQuery || activityId !== state.insightsActivityId) { state.insights = null; state.insightError = ""; }
    state.insightsQuery = q; state.insightsActivityId = activityId;
  } else if (activityHistoryActive()) {
    state.activityKind = normalizeActivityKind(params.get("kind"));
    for (const key of Object.keys(state.filters)) state.filters[key] = params.get(key) || "";
  }
  state.memoryTab = params.get("tab") === "review" ? "review" : "saved";
  state.reviewState = ["pending", "deferred", "applied", "rejected", "approved"].includes(params.get("state")) ? params.get("state") : "pending";
  if (rawView === "attention") writeRoute();
}
function setupState() {
  if (!state.session || !["owner", "member"].includes(state.session.role)) return null;
  const workspaceId = state.session.org.id;
  if (!setupByWorkspace.has(workspaceId)) {
    let dismissed = false;
    try { dismissed = localStorage.getItem(`engram-setup-dismissed:${workspaceId}`) === "1" || sessionStorage.getItem(`engram-setup-dismissed:${workspaceId}`) === "1"; } catch {}
    setupByWorkspace.set(workspaceId, { data: state.session.onboarding, visible: !dismissed && shouldOfferOnboarding(state.session.onboarding), agentId: "", checking: false, error: "" });
  }
  const setup = setupByWorkspace.get(workspaceId), ownerEmail = state.session.role === "owner" ? state.session.email : null;
  if (ownerEmail && setup.nameIdentity !== ownerEmail) {
    setup.nameEditor?.invalidate(); setup.nameIdentity = ownerEmail;
    setup.nameEditor = createWorkspaceNameEditor({ workspaceId, name: state.session.org.name,
      save: name => api.renameWorkspace(name, workspaceId),
      context: () => !sessionMutation && state.session?.org.id === workspaceId && state.session?.role === "owner" && state.session?.email === ownerEmail ? `${authEpoch}:${workspaceNameEpoch}:${workspaceId}:${ownerEmail}` : null,
      changed: () => { if (state.session?.org.id === workspaceId && setupByWorkspace.get(workspaceId) === setup) renderSetup(); },
      saved: org => {
        if (applyWorkspaceName(state.session, org)) render();
      },
      failed: error => { if (error instanceof AuthError) expired("Your session expired. Please sign in again."); },
    });
  }
  setup.nameEditor?.syncName(state.session.org.name);
  return setup;
}
function invalidateWorkspaceNames() { ++workspaceNameEpoch; for (const setup of setupByWorkspace.values()) setup.nameEditor?.invalidate(); }
function setupPanel() {
  const setup = setupState();
  if (!setup?.visible || state.view === "connect" || state.view === "device" || (state.view === "sharing" && !setup.sharingOpened)) return null;
  return onboardingGuide({ ...setup, session: state.session, mcp: state.mcp || `${location.origin}/mcp`, policies: state.session.org.policies, inventory: state.connections, demo: state.demo,
    onChoose: agentId => { setup.agentId = agentId; renderSetup(); },
    onDisclosureChange: (key, open) => { (setup.disclosures ||= {})[key] = open; },
    onCheck: refreshSetup, onDismiss: dismissSetup, onReporting: taskReportingHelp,
    onCreateKey: agentId => beginConnection({ agentId }), copyControl: copyButton });
}
function renderSetup(focusTitle = false) {
  const slot = document.querySelector("#setup-slot");
  if (!slot) return;
  const focus = captureSetupFocus(slot);
  const panel = setupPanel(); slot.replaceChildren(...(panel ? [panel] : []));
  if (focusTitle) slot.querySelector("#setup-title")?.focus({ preventScroll: true });
  else restoreSetupFocus(slot, focus);
}
function openSetup({ agentSetup = false } = {}) {
  const setup = setupState(); if (!setup) return;
  setup.visible = true;
  setup.sharingOpened = state.view === "sharing";
  if (agentSetup) setup.disclosures = { ...setup.disclosures, completedAgent: true, agentHelp: true };
  try { localStorage.removeItem(`engram-setup-dismissed:${state.session.org.id}`); } catch {}
  try { sessionStorage.removeItem(`engram-setup-dismissed:${state.session.org.id}`); } catch {}
  if (state.view === "connect") { location.hash = "activity"; return; }
  renderSetup(true);
  if (agentSetup) document.querySelector("#setup-agent")?.focus({ preventScroll: true });
  document.querySelector(".setup-guide")?.scrollIntoView({ block: "start", behavior: "instant" }); refreshSetup();
}
function dismissSetup() {
  const setup = setupState(); if (!setup) return;
  setup.visible = false;
  setup.sharingOpened = false;
  try { localStorage.setItem(`engram-setup-dismissed:${state.session.org.id}`, "1"); } catch {}
  try { sessionStorage.setItem(`engram-setup-dismissed:${state.session.org.id}`, "1"); } catch {}
  renderSetup(); document.querySelector(".setup-resume")?.focus({ preventScroll: true });
}
async function refreshSetup() {
  const setup = setupState(); if (!setup || setup.checking || workspacePending(state.session)) return;
  const workspaceId = state.session.org.id;
  setup.checking = true; setup.error = ""; renderSetup();
  try {
    const result = await setupReader.read(workspaceId);
    if (result.stale) return;
    if (!onboardingProgress(result.data).available) throw new Error("Progress could not be checked. Please try again.");
    setup.data = result.data; state.session.onboarding = result.data;
    announcements.textContent = onboardingProgress(result.data).done ? "This workspace has received successful connection, save and recall calls." : `${onboardingProgress(result.data).completed} of 3 workspace checks received.`;
  } catch (error) {
    if (state.session?.org.id !== workspaceId) return;
    if (error instanceof AuthError) return expired("Your session expired. Please sign in again.");
    setup.error = errorMessage(error);
  } finally { setup.checking = false; if (state.session?.org.id === workspaceId) renderSetup(); }
}
function render() {
  const setupFocus = captureSetupFocus(document.querySelector("#setup-slot"));
  sharingPanel?.dispose(); sharingPanel = null;
  analyticsPanel?.dispose(); analyticsPanel = null;
  approvalsPanel?.dispose(); approvalsPanel = null;
  linkedPanel?.dispose(); linkedPanel = null;
  handoffsPanel?.dispose(); handoffsPanel = null;
  workboardPanel?.dispose(); workboardPanel = null;
  spheresPanel?.dispose(); spheresPanel = null;
  usagePanel?.dispose(); usagePanel = null;
  remotePanel?.dispose(); remotePanel = null;
  disposeWorkViews();
  authPanel?.dispose(); authPanel = null;
  signupAdmin?.dispose(); signupAdmin = null;
  jevSettingsPanel?.dispose(); jevSettingsPanel = null;
  previewWatcher?.stop(); previewWatcher = null;
  profilePhotoEditor?.dispose(); profilePhotoEditor = null;
  if (!state.session) return;
  if (workspacePending(state.session)) {
    root.replaceChildren(provisioningPanel({ session: state.session, checking: provisioningChecking, error: provisioningError,
      retry: () => pollProvisioning(), signOut, switchOrg }));
    return;
  }
  const orgs = state.session.orgs?.length ? state.session.orgs : [state.session.org];
  const navigation = [["inbox", "Attention", "bell"], ["remote", "Remote", "radio"], ["jobs", "Jobs", "layers"], ["workboard", "Workboard", "workflow"], ["activity", "Activity", "activity"], ["usage", "Usage", "zap"], ["memory", "Memory", "brain"], ["connect", "Connections", "plug"]];
  if (["owner", "member"].includes(state.session.role)) navigation.push(["spheres", "Spheres", "shield-check"], ["sharing", "Sharing", "share-2"]);
  if (approvalsAvailable()) navigation.push(["approvals", "Memory approvals", "inbox"]);
  if (state.session.role === "owner") navigation.push(["showcase", "Public profile", "globe"]);
  if (["owner", "member"].includes(state.session.role)) navigation.push(["workspace", "Workspace", "settings-2"]);
  if (state.session.role === "owner") navigation.push(["billing", "Plan & billing", "file-text"]);
  if (isOperator()) navigation.push(["analytics", "Site analytics", "filter"]);
  const titles = { inbox: "Attention", remote: "Remote", jobs: "Jobs", workboard: "Workboard", approvals: "Memory approvals", analytics: "Site analytics", device: "Connect a computer", activity: "Activity", usage: "Usage", memory: "Memory", connect: "Connections", spheres: "Spheres", sharing: "Sharing", showcase: "Public profile", workspace: "Workspace", billing: "Plan & billing" };
  const navigationLink = ([key, label, name]) => el("a", { href: `#${key}`, "aria-current": state.view === key ? "page" : null, onclick: () => { if (navigationOpen) { setNavigationOpen(false); document.querySelector('#main')?.focus({ preventScroll: true }); } } }, icon(name, { size: 18 }), el("span", {}, label));
  const mobileQuickTabs = [
    ["inbox", "Attention", "bell"],
    ["workboard", "Workboard", "workflow"],
    ["activity", "Activity", "activity"],
    ["memory", "Memory", "brain"],
  ];
  const primaryMobileViews = new Set(mobileQuickTabs.map(([key]) => key));
  const tabbarLink = ([key, label, name]) => el("a", {
    class: "ds-tabbar-item",
    href: `#${key}`,
    "aria-current": state.view === key ? "page" : null,
    onclick: () => { if (navigationOpen) setNavigationOpen(false); },
  }, el("span", { class: "ds-tabbar-icon", "aria-hidden": "true" },
    icon(name, { size: 18 }),
    key === "inbox" ? el("span", { class: "ds-tabbar-badge", "data-badge": "inbox", hidden: attentionPendingCount === 0 }, attentionPendingCount > 99 ? "99+" : attentionPendingCount > 0 ? String(attentionPendingCount) : "") : null),
    el("span", {}, label));
  const tabbarMore = button(
    [el("span", { class: "ds-tabbar-icon", "aria-hidden": "true" }, icon(navigationOpen ? "x" : "ellipsis", { size: 18 })), el("span", {}, "More")],
    () => setNavigationOpen(!navigationOpen),
    {
      class: "ds-tabbar-item app-tabbar-more",
      "aria-controls": "workspace-navigation",
      "aria-expanded": String(navigationOpen || !primaryMobileViews.has(state.view)),
      "aria-label": navigationOpen ? "Close navigation drawer" : "More navigation",
    },
  );
  const workspaceNavigation = navigation.filter(([key]) => !["showcase", "workspace", "billing", "analytics"].includes(key));
  const manageNavigation = navigation.filter(([key]) => ["showcase", "workspace", "billing", "analytics"].includes(key));
  const content = ["inbox", "jobs"].includes(state.view) ? workPageView() : state.view === "remote" ? remotePageView() : state.view === "workboard" ? workboardPageView() : state.view === "spheres" ? spheresPageView() : state.view === "usage" ? usagePageView() : state.view === "device" ? deviceScreen() : state.view === "activity" ? activityView() : state.view === "memory" ? memoryView() : state.view === "sharing" ? selectiveSharingView() : state.view === "approvals" ? approvalsPageView() : state.view === "analytics" ? siteAnalyticsView() : state.view === "showcase" ? showcaseView() : ["workspace", "billing"].includes(state.view) ? accountView() : connectView();
  if (isMobileSurface() && state.view !== "inbox" && state.view !== "device" && ["owner", "member"].includes(state.session.role) && !isPushPromptDismissed(state.session.org.id)) {
    const workspaceId = state.session.org.id, epoch = authEpoch;
    globalPushPanel = pushNotificationsView({
      api: workspaceApi(workspaceId),
      isCurrent: () => !sessionMutation && authEpoch === epoch && state.session?.org.id === workspaceId,
      fail: error => { if (error instanceof AuthError) expired(); },
      canSubscribe: true,
      install: pwaInstallAdapter,
      initialPromptDismissed: false,
      onPromptDismiss: () => dismissPushPrompt(workspaceId),
    });
  }
  const accessSlot = el("div", { id: "friend-access-slot" }), setupSlot = el("div", { id: "setup-slot" }, setupPanel());
  const pushSlot = globalPushPanel?.promptElement || null;
  const macNudgeSlot = macMenuBarNudgeBanner(setupSlot);
  const mainContent = state.view === "sharing" ? [pushSlot, macNudgeSlot, setupSlot, content, accessSlot].filter(Boolean) : [accessSlot, pushSlot, macNudgeSlot, setupSlot, content].filter(Boolean);
  const rail = el("nav", { class: "ds-rail app-rail", id: "workspace-navigation", "aria-label": "Main navigation", "data-navigation-open": String(navigationOpen) },
    workspaceNavigation.map(navigationLink),
    manageNavigation.length > 0 && el("div", { class: "ds-rail-sep", role: "separator" }),
    manageNavigation.map(navigationLink),
    el("div", { class: "ds-rail-bottom" },
      el("a", { href: "/privacy", title: "Privacy & data" }, icon("shield-check", { size: 18 }), el("span", {}, "Privacy & data")),
      button([icon("log-out", { size: 18 }), el("span", {}, "Sign out")], signOut, { title: "Sign out" })));
  detachRailGlide?.();
  detachRailGlide = attachGlideHighlight(rail, "a");
  root.replaceChildren(
    el("a", { class: "ds-button ds-skip-link", href: "#main", onclick: event => { event.preventDefault(); const main = document.querySelector("#main"); main?.focus(); main?.scrollIntoView(); } }, "Skip to content"),
    ...(state.demo ? [el("div", { class: "demo" }, "Local preview", el("span", {}, "Sample data. No connected accounts are being monitored."))] : []),
    el("header", { class: "ds-topbar app-bar" },
      iconButton(navigationOpen ? "x" : "menu", "Navigation", () => setNavigationOpen(!navigationOpen), { class: "ds-icon-button mobile-navigation-toggle", "aria-controls": "workspace-navigation", "aria-expanded": String(navigationOpen) }),
      el("a", { class: "topbar-logo", href: isMobileSurface() ? "#inbox" : "#activity", "aria-label": "Edith home" }, el("img", { class: "brand-mark", src: "/brand/engram-mark.svg", width: 22, height: 22, alt: "" })),
      el("nav", { class: "ds-crumbs", "aria-label": "Breadcrumb" },
        el("span", { class: "ds-crumb-sep", "aria-hidden": "true" }, "/"),
        el("div", { class: "ds-crumb workspace-picker", title: "Switch workspace" },
          el("span", { class: "workspace-initial", "aria-hidden": "true" }, state.session.org.name.slice(0, 1).toUpperCase()),
          select("Workspace", String(state.session.org.id), orgs.map(org => [String(org.id), org.name]), switchOrg, { "data-select-variant": "embedded" }),
          pill(state.session.org.kind === "personal" ? "Personal" : "Team")),
        el("span", { class: "ds-crumb-sep crumb-page-sep", "aria-hidden": "true" }, "/"),
        el("span", { class: "ds-crumb crumb-page", "aria-current": "page" }, titles[state.view] || "Workspace")),
      el("div", { class: "topbar-actions" },
        !["connect", "device"].includes(state.view) && setupState() && !onboardingProgress(setupState()?.data).done && button([icon("circle-play", { size: 14 }), "Getting started"], openSetup, { class: "text small setup-resume", "aria-label": "Open getting started guide", "aria-controls": "setup-slot" }),
        state.session.role === "owner" && state.view !== "showcase" && button([icon("share-2", { size: 14 }), "Share activity"], () => { location.hash = "showcase"; }, { class: "ds-topbar-action topbar-share" }),
        el("a", { class: "ds-topbar-action topbar-feedback", href: "mailto:ani@odstdio.com?subject=Edith%20feedback" }, "Feedback"),
        el("button", { type: "button", class: "ds-search-trigger", onclick: () => palette.open(), "aria-label": "Open command menu", "aria-keyshortcuts": "Meta+K Control+K" }, icon("search", { size: 14 }), el("span", {}, "Search…"), el("kbd", {}, isMac ? "⌘K" : "Ctrl K")),
        themeToggle({ className: "topbar-theme-toggle" }),
        el("a", { class: "ds-topbar-button", href: "/support", target: "_blank", rel: "noopener", "aria-label": "Help and support", title: "Help & support" }, icon("life-buoy", { size: 15 })),
        el("details", { class: "account-menu" },
          el("summary", { class: "ds-topbar-button", "aria-label": "Account" }, el("span", { class: "account-initial", "aria-hidden": "true" }, (state.session.email || state.session.name || "E").slice(0, 1).toUpperCase())),
          el("div", { class: "account-menu-panel", role: "menu", onclick: event => { if (event.target.closest?.("a, button")) event.currentTarget.closest("details")?.removeAttribute("open"); } },
            el("div", { class: "account-menu-head" }, el("strong", { title: state.session.email || state.session.name }, state.session.email || state.session.name), el("span", {}, `${state.session.role.slice(0, 1).toUpperCase()}${state.session.role.slice(1)} · ${state.session.org.name}`)),
            setupState() && button([icon("circle-play", { size: 14 }), "Getting started"], openSetup, { role: "menuitem" }),
            el("a", { href: "/privacy", role: "menuitem" }, icon("shield-check", { size: 14 }), "Privacy & data"),
            el("a", { href: "/support", role: "menuitem" }, icon("life-buoy", { size: 14 }), "Help & support"),
            button([icon("keyboard", { size: 14 }), "Command menu", el("kbd", {}, isMac ? "⌘K" : "Ctrl K")], () => palette.open(), { role: "menuitem" }),
            ...(window.__edithTheme ? [
              button([icon(window.__edithTheme.getResolved() === "dark" ? "sun" : "moon", { size: 14 }), window.__edithTheme.getResolved() === "dark" ? "Light mode" : "Dark mode"], () => { window.__edithTheme.toggle(); }, { role: "menuitem" }),
              button([icon("sliders-horizontal", { size: 14 }), "Match system theme"], () => { window.__edithTheme.setPreference("system"); }, { role: "menuitem" }),
            ] : []),
            button([icon("log-out", { size: 14 }), "Sign out"], signOut, { role: "menuitem", class: "account-sign-out" }))))),
    el("div", { class: "app-shell", "data-shell": "rail" },
      el("div", { class: "app-rail-backdrop", "aria-hidden": "true", "data-navigation-open": String(navigationOpen), onclick: () => setNavigationOpen(false, true) }),
      rail,
      el("div", { class: "main-column" },
        el("main", { class: "workspace ds-view-enter", id: "main", tabindex: -1 }, mainContent)),
      el("nav", { class: "ds-tabbar app-tabbar", "aria-label": "Quick navigation" }, mobileQuickTabs.map(tabbarLink), tabbarMore)));
  palette.setGroups(paletteGroups());
  renderFriendAccess();
  if (state.view === "showcase" && state.showcase?.preview) watchPreview();
  setSessionControlsBusy(sessionMutation);
  restoreSetupFocus(document.querySelector("#setup-slot"), setupFocus);
  if (accountFocusTarget?.workspaceId === state.session.org.id && accountFocusTarget.view === state.view) {
    const target = document.querySelector(`[data-account-focus="${accountFocusTarget.key}"]`);
    if (target) { target.focus({ preventScroll: true }); accountFocusTarget = null; }
  }
  requestAnimationFrame(revealCurrentNavigation);
  if (deviceFocusPending && state.view === "device") { deviceFocusPending = false; document.querySelector("#device-title")?.focus({ preventScroll: true }); }
}
function setNavigationOpen(open, restoreFocus = false) {
  navigationOpen = Boolean(open);
  const sidebar = document.querySelector('.app-rail'), backdrop = document.querySelector('.app-rail-backdrop'), toggle = document.querySelector('.mobile-navigation-toggle'), more = document.querySelector('.app-tabbar-more');
  if (sidebar) sidebar.dataset.navigationOpen = String(navigationOpen);
  if (backdrop) backdrop.dataset.navigationOpen = String(navigationOpen);
  if (toggle) { toggle.setAttribute('aria-expanded', String(navigationOpen)); toggle.replaceChildren(icon(navigationOpen ? 'x' : 'menu', { size: 18 })); if (restoreFocus) toggle.focus(); }
  if (more) {
    more.setAttribute('aria-expanded', String(navigationOpen));
    more.querySelector('.ds-tabbar-icon')?.replaceChildren(icon(navigationOpen ? 'x' : 'ellipsis', { size: 18 }));
  }
}
function revealCurrentNavigation() {
  const nav = document.querySelector(".app-rail"), active = nav?.querySelector('[aria-current="page"]');
  if (!active || nav.scrollWidth <= nav.clientWidth) return;
  const bounds = nav.getBoundingClientRect(), selected = active.getBoundingClientRect();
  if (selected.left < bounds.left) nav.scrollLeft -= bounds.left - selected.left;
  else if (selected.right > bounds.right) nav.scrollLeft += selected.right - bounds.right;
}
function renderFriendAccess() {
  clearTimeout(accessRefreshTimer);
  const slot = document.querySelector("#friend-access-slot"), access = state.session?.access;
  if (!slot) return;
  if (access !== accessSnapshot) { accessSnapshot = access; accessClock = createAccessClock(access); }
  const now = accessClock();
  const view = friendAccessPresentation(access, { now });
  const signature = JSON.stringify(view ? [view.state, view.label, view.days, view.expiresAt, view.unlimited, view.hasOtherAccess, accessError] : null);
  if (slot.dataset.accessSignature !== signature) {
    const focused = slot.contains(document.activeElement) ? document.activeElement.tagName.toLowerCase() : null;
    const card = friendAccessCard(access, { now, error: accessError, retry: refreshFriendAccess });
    slot.replaceChildren(...(card ? [card] : [])); slot.dataset.accessSignature = signature;
    if (focused) (slot.querySelector(focused) || slot.querySelector("a"))?.focus({ preventScroll: true });
  }
  if (view && !document.hidden) accessRefreshTimer = setTimeout(refreshFriendAccess, Math.min(3_600_000, view.nextChangeMs ?? 3_600_000));
}
async function refreshFriendAccess() {
  if (!state.session || sessionMutation || accessRefreshing || document.hidden) return;
  const workspaceId = state.session.org.id, epoch = authEpoch, request = ++accessRequest;
  accessRefreshing = true;
  const retry = document.querySelector("#friend-access-slot button");
  if (retry) { retry.disabled = true; retry.textContent = "Checking…"; }
  try {
    const result = await api.me(workspaceId);
    if (request !== accessRequest || epoch !== authEpoch || sessionMutation || state.session?.org.id !== workspaceId || result.org?.id !== workspaceId) return;
    state.session.access = result.access; accessError = "";
  } catch (error) {
    if (request !== accessRequest || epoch !== authEpoch || state.session?.org.id !== workspaceId) return;
    if (error instanceof AuthError) return expired();
    accessError = "unavailable";
  } finally { accessRefreshing = false; if (request === accessRequest && epoch === authEpoch && state.session?.org.id === workspaceId) { if (retry) { retry.disabled = false; retry.textContent = "Try again"; } renderFriendAccess(); } }
}
function watchPreview() {
  const orgId = state.session.org.id, slug = state.showcase.profile.slug;
  const status = document.querySelector(".preview-label > span");
  const stream = state.showcase.profile.published ? watchPublicActivity(state.showcase.urls.stream || `${state.showcase.urls.json}/stream`, {
    snapshot: data => {
      if (state.session?.org.id !== orgId || state.view !== "showcase" || data.profile.slug !== slug) return;
      // The owner endpoint can preview safe events before opting in. An
      // aggregate-only public update must not erase that private preview.
      state.showcase.preview = { ...data, activity: data.activity?.enabled ? data.activity : state.showcase.preview?.activity || data.activity };
      const card = document.querySelector(".profile-preview-content .public-profile");
      if (card) updateProfileCard(card, showcasePreviewData(state.showcase.preview));
    },
    state: value => { if (status?.isConnected) status.textContent = Boolean(state.showcaseDraft?.showActivity) !== Boolean(state.showcase?.profile.showActivity) ? "Unsaved sharing preview" : profilePhotoChanged(state.showcaseDraft, state.showcase?.profile) || profilePresentationChanged(state.showcaseDraft, state.showcase?.profile) || ["slug", "displayName", "bio"].some(key => state.showcaseDraft?.[key] !== state.showcase?.profile[key]) ? "Unsaved preview" : { live: "Live public preview", connecting: "Connecting…", reconnecting: "Reconnecting…", paused: "Preview paused", closed: "Preview disconnected" }[value] || "Public preview"; },
    closed: () => { if (status?.isConnected) status.textContent = "Preview changed · reload to reconnect"; },
  }) : { stop() {}, pause() {}, resume() {} };
  let timeRefresh;
  const updateTimes = () => {
    if (document.hidden || state.session?.org.id !== orgId || state.view !== "showcase") return;
    const card = document.querySelector(".profile-preview-content .public-profile");
    if (card) updateProfileTimes(card);
  };
  const resumeTimes = () => { clearInterval(timeRefresh); updateTimes(); timeRefresh = setInterval(updateTimes, 30_000); };
  previewWatcher = {
    stop() { clearInterval(timeRefresh); stream.stop(); },
    pause() { clearInterval(timeRefresh); stream.pause(); },
    resume() { resumeTimes(); stream.resume(); },
  };
  resumeTimes();
  if (document.hidden) previewWatcher.pause();
}
function activityView() {
  if (activityHandoffsActive()) return [heading("Activity", "Saved task records any connected agent can continue."), activitySections({ tab: "handoffs", ...activitySectionHrefs() }), handoffsSection()];
  const checking = activityChecksActive(), memory = state.activityKind === "memory";
  const description = checking ? "Review recorded work for loose ends, find related activity, and prepare a handoff."
    : memory ? "Memory calls recorded by Edith in this workspace." : state.activityKind === "tasks" ? "Steps, progress, and outcomes reported by your agents." : "Memory calls and agent-reported work across this workspace.";
  return [heading("Activity", description, !checking && el("div", { class: "activity-refresh-controls" },
    el("span", { class: "activity-refresh-label" }, state.activities.length <= 100 && el("span", { class: "activity-refresh-dot", "aria-hidden": "true" }), state.activities.length > 100 ? "History view · Updates paused" : liveStreamConnected ? "Live updates" : "Auto-updates every 5s"),
    iconButton("refresh-cw", "Refresh activity", () => loadActivity(), { id: "activity-refresh" }))),
    activitySections({ tab: state.activityTab, ...activitySectionHrefs() }),
    checking ? el("section", { class: "activity-checks", "aria-label": "Activity checks" }, activityChecksView()) : activityHistoryView(),
  ];
}
function handoffsSection() {
  const workspaceId = state.session.org.id, epoch = authEpoch;
  handoffsPanel = handoffsView({ api: workspaceApi(workspaceId), role: state.session.role, canWrite: state.session.canWrite !== false, copyControl: copyButton,
    fail: error => { if (error instanceof AuthError) expired("Your session expired. Please sign in again."); },
    isCurrent: () => !sessionMutation && authEpoch === epoch && activityHandoffsActive() && state.session?.org.id === workspaceId });
  return handoffsPanel.element;
}
function activityKindSwitcher() {
  const group = el("div", { class: "activity-kind-switcher", role: "group", "aria-label": "Activity type" },
    [["all", "All activity", "activity"], ["tasks", "Tasks", "layers"], ["memory", "Memory", "brain"]].map(([kind, label, mark]) => button([icon(mark, { size: 15 }), label], () => changeActivityKind(kind), { class: "ds-tab-underline", "aria-pressed": String(state.activityKind === kind), "data-activity-kind": kind })));
  slidingIndicator(group, { variant: "underline", key: "activity-kind", offset: 6 });
  return group;
}
function activityHistoryView() {
  const search = el("input", { type: "search", class: "search", placeholder: "Search work, tools, or approaches…", "aria-label": "Search activity", value: state.filters.q,
    oninput: event => { state.filters.q = event.target.value; clearTimeout(searchTimer); searchTimer = setTimeout(() => { writeRoute(); loadActivity(); }, 250); } });
  return [
    el("div", { id: "activity-agent-overview" }, activityAgents()),
    activityKindSwitcher(),
    activityFilters(state.activityStats, state.filters.status, value => filterActivities("status", value)),
    el("div", { class: "filters activity-search-filters" }, el("div", { class: "search-field" }, icon("search", { size: 16 }), search, el("kbd", {}, "/")),
      button([icon("sparkles", { size: 13 }), "Search by intent"], () => launchInsights({ q: state.filters.q }), { class: "small activity-intent-button", title: "Find related work; text matching is used when model processing is unavailable" }),
      el("span", { class: "filter-spacer" }),
      select("Filter by agent", state.filters.agent, [["", "All agents"], ...state.agents.map(agent => [agent, agentLabel(agent)])], value => filterActivities("agent", value)),
      select("Filter by tool", state.filters.tool, [["", "All tools"], ...state.tools.map(tool => [tool, toolLabel(tool)])], value => filterActivities("tool", value))),
    el("div", { id: "activity-filter-summary" }, activeActivityFilters()),
    el("div", { id: "activity-results", class: "ds-results", "aria-busy": String(state.loading) }, activityResults()),
  ];
}
function agentLabel(agent) { return connectionIdentity(agent, state.connections?.connections)?.displayName || agent; }
function toolLabel(tool) {
  const label = toolVisual(tool).label;
  const operation = String(tool).split(/__|\./).at(-1).replaceAll("_", " ");
  return label.toLowerCase() === operation.toLowerCase() ? label : `${label} · ${operation}`;
}
function activityAgents() {
  if (!["owner", "member"].includes(state.session?.role)) return null;
  return agentOverview(state.connections, { selectedAgent: state.filters.agent, error: state.connectionError,
    onManage: connection => { if (connection?.agent) connectionHelp(connection); else location.hash = "connect"; },
    onFilter: agent => filterActivities("agent", agent) });
}
function changeActivityKind(kind) {
  if (state.activityKind === kind) return;
  if (dialog.open) closeDetail();
  clearTimeout(searchTimer); state.activityKind = kind;
  state.activities = []; state.activityStats = {}; state.agents = []; state.tools = [];
  state.more = false; state.error = ""; state.freshIds = new Set();
  Object.keys(state.filters).forEach(key => state.filters[key] = "");
  writeRoute(); render(); loadActivity();
}
function clearActivityFilters() {
  Object.keys(state.filters).forEach(key => state.filters[key] = "");
  syncActivityControls(); writeRoute(); loadActivity();
}
function filterActivities(key, value) {
  if (activityChecksActive()) {
    state.filters[key] = value;
    if (dialog.open) closeDetail();
    location.hash = activityHref({ kind: state.activityKind, filters: state.filters });
    return;
  }
  if (dialog.open) closeDetail();
  clearTimeout(searchTimer); state.filters[key] = value;
  syncActivityControls(); writeRoute(); loadActivity();
}
function syncActivityControls() {
  for (const tab of document.querySelectorAll("[data-activity-status]")) {
    tab.setAttribute("aria-pressed", String(tab.dataset.activityStatus === state.filters.status));
    const key = tab.dataset.activityStatus || "total";
    tab.querySelector(".filter-count").textContent = state.activityStats[key] ?? "—";
  }
  for (const [label, key] of [["Filter by agent", "agent"], ["Filter by tool", "tool"]]) {
    const control = document.querySelector(`select[aria-label="${label}"]`);
    if (control) control.value = state.filters[key];
  }
  const search = document.querySelector('input[aria-label="Search activity"]');
  if (search && search.value !== state.filters.q) search.value = state.filters.q;
  document.querySelector("#activity-filter-summary")?.replaceChildren(...activeActivityFilters());
}
function activeActivityFilters() {
  const active = Object.entries(state.filters).filter(([key, value]) => value && key !== "status");
  if (!active.length && !state.filters.status) return [];
  const names = { q: "Search", agent: "Agent", tool: "Tool", resource: "Resource", runId: "Run" };
  return [el("div", { class: "activity-filter-summary" },
    active.map(([key, value]) => button([el("span", {}, `${names[key]}: ${key === "agent" ? agentLabel(value) : key === "tool" ? toolLabel(value) : value}`), icon("x", { size: 12 })], () => filterActivities(key, ""), { class: "activity-filter-chip", title: `Remove ${names[key].toLowerCase()} filter`, "aria-label": `Remove ${names[key].toLowerCase()} filter` })),
    button("Clear filters", clearActivityFilters, { class: "text small" }))];
}
function activityResults() {
  const filtered = Object.values(state.filters).some(Boolean);
  const memory = state.activityKind === "memory";
  return [
    state.error && notice(state.error, () => loadActivity()),
    state.activities.length ? el("div", { class: "ds-panel-list activity-panel" },
      el("div", { class: "ds-panel-head activity-panel-head", "aria-hidden": "true" }, el("span", {}, memory ? "Operation" : "Activity"), el("span", {}, "Status"), el("span", {}, "Updated")),
      activityFeed(state.activities.map(activity => withConnectionIdentity(activity, state.connections?.connections)), { onOpen: openActivity, onFilter: filterActivities, onResource: openActivityResource, kind: state.activityKind, filters: state.filters, freshIds: state.freshIds, animate: state.animateFeed }),
      el("div", { class: "ds-panel-foot activity-list-footer" },
        el("span", {}, `${state.activities.length} ${state.activities.length === 1 ? "activity" : "activities"}${state.more ? " shown" : ""}`),
        el("span", { class: "activity-key-hint" }, el("kbd", {}, "↑"), el("kbd", {}, "↓"), "to move", el("kbd", {}, "Enter"), "to inspect"),
        state.more && button(state.loading ? [icon("loader-circle", { size: 14, class: "spin" }), "Loading…"] : "Load more", () => loadActivity({ append: true }), { class: "small", disabled: state.loading }))) : state.loading ? activitySkeleton() : state.error ? null : empty(filtered ? "No results found" : state.activityKind === "tasks" ? "No task reports yet" : "No activity yet", filtered ? "Nothing matches these filters. Try a different search, or clear the filters." : state.activityKind === "tasks" ? "Agents report progress and outcomes here once task reporting is set up. Their memory calls are already in All activity." : "Ask a connected agent to save or recall a memory and its calls show up here. Work in other tools appears when the agent reports it.",
      !filtered && state.activityKind === "tasks" ? el("div", { class: "task-empty-actions" }, button("Set up reporting", taskReportingHelp, { class: "primary" }), button("See all activity", () => changeActivityKind("all"))) : button(filtered ? "Clear filters" : "View connections", () => { if (filtered) clearActivityFilters(); else location.hash = "connect"; })),
    state.activities.length > 100 && el("div", { class: "activity-history-paused", role: "status" }, icon("pause", { size: 13 }), "Live refresh is paused while you explore older work.", button("Back to latest", () => loadActivity(), { class: "text small" })),
    el("p", { class: "activity-footnote" }, icon("shield-check", { size: 13 }), memory ? "Private to this workspace. These operations were observed by Edith." : "Private to this workspace. Memory calls are recorded by Edith; external work comes from agent reports."),
  ];
}
function refreshActivityResults() {
  if (!activityHistoryActive()) return;
  const target = document.querySelector("#activity-results"), refresh = document.querySelector("#activity-refresh");
  const overview = document.querySelector("#activity-agent-overview");
  if (overview && !overview.contains(document.activeElement)) overview.replaceChildren(...[activityAgents()].filter(Boolean));
  if (refresh) { refresh.disabled = state.loading; refresh.replaceChildren(icon(state.loading ? "loader-circle" : "refresh-cw", { size: 16, class: state.loading ? "spin" : "" })); }
  if (target && dialog.open) { pendingActivityRender = true; syncActivityControls(); return; }
  const focus = document.activeElement, card = focus?.closest(".activity-card");
  const focusedId = card?.dataset.activityId, focusKey = focus?.dataset.focusKey;
  const focusedIndex = card ? [...target.querySelectorAll(".activity-card")].indexOf(card) : -1;
  if (target) {
    target.replaceChildren(...activityResults().flat(Infinity).filter(Boolean)); target.setAttribute("aria-busy", String(state.loading));
    if (!state.loading) { state.freshIds = new Set(); state.animateFeed = false; }
    if (focusedId && focusKey) {
      const cards = [...target.querySelectorAll(".activity-card")];
      const nextCard = cards.find(node => node.dataset.activityId === focusedId);
      const nextFocus = [...(nextCard?.querySelectorAll("[data-focus-key]") || [])].find(node => node.dataset.focusKey === focusKey)
        || cards[Math.min(focusedIndex, cards.length - 1)]?.querySelector("[data-open-activity]")
        || document.querySelector('[data-activity-status][aria-pressed="true"]');
      nextFocus?.focus({ preventScroll: true });
    }
  }
  const refreshLabel = document.querySelector(".activity-refresh-label");
  if (refreshLabel) refreshLabel.replaceChildren(...[state.activities.length <= 100 && el("span", { class: "activity-refresh-dot", "aria-hidden": "true" }), state.activities.length > 100 ? "History view · Updates paused" : liveStreamConnected ? "Live updates" : "Auto-updates every 5s"].filter(Boolean));
  syncActivityControls();
}
async function loadActivity({ append = false, quiet = false } = {}) {
  if (!state.session || !activityHistoryActive()) return;
  if (quiet && state.activities.length > 100) return;
  const requestId = ++generation, workspaceId = state.session.org.id;
  let changed = true;
  if (!quiet) { state.loading = true; state.error = ""; state.freshIds = new Set(); refreshActivityResults(); }
  try {
    const inventoryDue = ["owner", "member"].includes(state.session.role) && (!state.connectionFetchedAt || !quiet || Date.now() - state.connectionFetchedAt > 30_000);
    const [feed, inventory] = await Promise.allSettled([
      api.activities({ ...state.filters, kind: state.activityKind, limit: quiet ? Math.max(30, state.activities.length) : 30, offset: append ? state.activities.length : 0 }, workspaceId),
      inventoryDue ? api.connections(workspaceId) : Promise.resolve(state.connections),
    ]);
    if (requestId !== generation || !activityHistoryActive() || workspaceId !== state.session?.org.id) return;
    const previousIdentity = JSON.stringify(state.connections), previousConnectionError = state.connectionError;
    if (inventoryDue) {
      state.connectionFetchedAt = Date.now();
      if (inventory.status === "fulfilled") { state.connections = inventory.value; setAgentIdentities(state.connections?.identities); state.connectionError = ""; }
      else { if (inventory.reason instanceof AuthError) throw inventory.reason; state.connectionError = errorMessage(inventory.reason); }
    }
    if (feed.status === "rejected") throw feed.reason;
    const data = feed.value;
    const existingIds = new Set(state.activities.map(activity => activity.id));
    const next = append ? [...state.activities, ...data.activities] : data.activities;
    const identitiesChanged = previousIdentity !== JSON.stringify(state.connections);
    changed = JSON.stringify(state.activities) !== JSON.stringify(next) || identitiesChanged || previousConnectionError !== state.connectionError || Boolean(state.error);
    state.activities = [...new Map(next.map(activity => [activity.id, activity])).values()];
    // Live refreshes flash genuinely new rows; a fresh load staggers the list in instead.
    state.freshIds = quiet && existingIds.size ? new Set(state.activities.filter(activity => !existingIds.has(activity.id)).map(activity => activity.id)) : new Set();
    state.animateFeed = !quiet && !append;
    state.agents = data.agents ?? []; state.tools = data.tools ?? []; state.more = Boolean(data.more); state.demo ||= Boolean(data.demo); state.error = "";
    state.activityStats = data.stats || {}; state.checkedAt = data.checkedAt;
    if (!quiet) announcements.textContent = `${state.activities.length} ${state.activities.length === 1 ? "activity" : "activities"} loaded`;
    for (const [label, values, selected, placeholder] of [["Filter by agent", state.agents, state.filters.agent, "All agents"], ["Filter by tool", state.tools, state.filters.tool, "All tools"]]) {
      const control = document.querySelector(`select[aria-label="${label}"]`);
      if (!control) continue;
      const focused = control === document.activeElement || control.closest('.ds-select')?.contains(document.activeElement);
      if (focused && control.options.length > 1) continue;
      const options = [["", placeholder], ...values.map(value => [value, label === "Filter by agent" ? agentLabel(value) : toolLabel(value)])];
      // Compare the rendered options so a refresh deferred during keyboard use is retried on the next poll.
      if (JSON.stringify([...control.options].map(item => [item.value, item.textContent])) !== JSON.stringify(options)) {
        control.replaceChildren(...options.map(([value, text]) => option(value, text))); control.value = selected;
      }
    }
  } catch (error) {
    if (requestId !== generation || workspaceId !== state.session?.org.id) return;
    if (error instanceof AuthError) return expired("Your session expired. Please sign in again.");
    state.error = quiet ? "Activity could not refresh. Showing the last loaded results." : errorMessage(error);
  } finally {
    if (requestId === generation) {
      state.loading = false;
      if (!quiet || changed || state.error) refreshActivityResults(); else { syncActivityControls(); const target = document.querySelector("#activity-results"); if (target) refreshActivityTimes(target); }
    }
  }
}
function openActivityResource(resource) {
  if (resource?.kind === "memory" && resource.slug) return memoryDetail(resource.slug);
  if (resource?.href) {
    try {
      const url = new URL(resource.href);
      if (["https:", "http:"].includes(url.protocol)) {
        window.open(url.href, "_blank", "noopener,noreferrer"); return;
      }
    } catch { /* Unsupported resource remains copyable. */ }
  }
  if (resource?.raw) copy(resource.raw).then(ok => { if (ok) toast("Resource copied"); });
}
function openActivity(activity, tab = "overview") {
  clearTimeout(activityRefreshTimer);
  currentActivity = { id: activity.id, orgId: state.session.org.id, data: activity, expandSteps: tab === "log", version: ++activityRequest, loading: true };
  const panel = el("div", { class: "activity-detail-panel", id: "activity-detail-panel" });
  showDetail(activity.kind === "memory" || activity.evidence === "observed" ? "Memory activity" : "Task activity", [
    el("div", { id: "activity-detail-intro" }, activityDetailHeader(activity, { onFilter: filterActivities })),
    panel,
    el("div", { class: "activity-detail-footer" },
      el("span", { id: "activity-detail-connection" }, activity.status === "running" ? "Updates every 5s" : "Activity log"),
      el("details", { class: "activity-options" }, el("summary", {}, icon("ellipsis", { size: 16 }), "More options"),
        el("div", { class: "activity-options-menu" },
          button([icon("file-text", { size: 13 }), "Create handoff"], () => launchInsights({ activityId: activity.id }), { class: "small", disabled: state.session.canWrite === false }),
          copyButton("Copy technical record", () => JSON.stringify(currentActivity?.data || activity, null, 2))))),
  ], { activity: true });
  renderActivityPanel(); fetchActivityDetail();
}
function renderActivityPanel() {
  if (!currentActivity || !dialog.open) return;
  const panel = dialog.querySelector("#activity-detail-panel");
  if (!panel) return;
  if (currentActivity.error) {
    panel.replaceChildren(notice(currentActivity.error, () => fetchActivityDetail())); return;
  }
  const data = withConnectionIdentity(currentActivity.data, state.connections?.connections);
  const openEntries = [...panel.querySelectorAll(".work-log-details[open]")].map(details => details.closest("[data-log-key]")?.dataset.logKey);
  const openSections = [...panel.querySelectorAll("details[open][data-focus-key]")].map(details => details.dataset.focusKey);
  const focusKey = panel.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  const scrollTop = dialog.scrollTop;
  panel.replaceChildren(activityDetail(data, { onFilter: filterActivities, onResource: openActivityResource, expandSteps: currentActivity.expandSteps }));
  if (data.actions) currentActivity.expandSteps = false;
  for (const details of panel.querySelectorAll(".work-log-details")) if (openEntries.includes(details.closest("[data-log-key]")?.dataset.logKey)) details.open = true;
  for (const details of panel.querySelectorAll("details[data-focus-key]")) if (openSections.includes(details.dataset.focusKey)) details.open = true;
  if (focusKey) [...panel.querySelectorAll("[data-focus-key]")].find(node => node.dataset.focusKey === focusKey)?.focus({ preventScroll: true });
  panel.setAttribute("aria-busy", String(currentActivity.loading));
  dialog.scrollTop = scrollTop;
  if (currentActivity.sourceActionId && data.actions) {
    const cited = [...panel.querySelectorAll("[data-action-id]")].find(node => node.dataset.actionId === currentActivity.sourceActionId);
    if (cited) {
      for (let ancestor = cited.parentElement; ancestor && ancestor !== panel; ancestor = ancestor.parentElement) if (ancestor.tagName === "DETAILS") ancestor.open = true;
      cited.classList.add("is-cited"); cited.setAttribute("tabindex", "-1"); cited.querySelector("details")?.setAttribute("open", ""); cited.focus({ preventScroll: true }); cited.scrollIntoView({ block: "center", behavior: "instant" });
    }
    else panel.prepend(el("p", { class: "detail-note" }, "This check cited an earlier action report. The work log shows the latest recorded state."));
    currentActivity.sourceActionId = null;
  }
}
async function fetchActivityDetail({ quiet = false } = {}) {
  const view = currentActivity;
  if (!view || !dialog.open || view.orgId !== state.session?.org.id) return;
  clearTimeout(activityRefreshTimer);
  const version = view.version, request = view.request = (view.request || 0) + 1;
  try {
    const response = await api.activity(view.id, view.orgId);
    if (!dialog.open || version !== currentActivity?.version || view.request !== request || view.orgId !== state.session?.org.id) return;
    const data = response.activity;
    const changed = JSON.stringify(data) !== JSON.stringify(view.data);
    view.data = data; view.loading = false; view.error = "";
    if (changed || !quiet) {
      dialog.querySelector("#activity-detail-intro")?.replaceChildren(activityDetailHeader(withConnectionIdentity(data, state.connections?.connections), { onFilter: filterActivities }));
      renderActivityPanel();
    }
    refreshActivityTimes(dialog);
    const connection = dialog.querySelector("#activity-detail-connection");
    if (connection) connection.textContent = data.status === "running" ? "Updates every 5s" : "Activity log";
  } catch (error) {
    if (!dialog.open || version !== currentActivity?.version || view.request !== request || view.orgId !== state.session?.org.id) return;
    if (error instanceof AuthError) return expired("Your session expired. Please sign in again.");
    if (!quiet || !view.data.actions) { view.loading = false; view.error = errorMessage(error); renderActivityPanel(); }
    const connection = dialog.querySelector("#activity-detail-connection");
    if (connection) connection.textContent = "Could not refresh · Trying again";
  } finally {
    if (currentActivity?.version === version && view.request === request && dialog.open) {
      activityRefreshTimer = setTimeout(() => { if (!document.hidden) fetchActivityDetail({ quiet: true }); }, 5000);
    }
  }
}
function launchInsights({ q = "", activityId = "" } = {}) {
  clearTimeout(searchTimer); clearTimeout(insightTimer); ++generation;
  const wasChecks = activityChecksActive();
  state.insightsQuery = q; state.insightsActivityId = activityId; state.insights = null; state.insightError = ""; state.insightBusy = false;
  pendingInsightRun = state.session.canWrite !== false && Boolean(q.trim() || activityId);
  // Select Checks before closing a source drawer, so close cannot poll History.
  state.activityTab = "checks";
  if (dialog.open) closeDetail();
  if (wasChecks) { writeRoute(); render(); if (pendingInsightRun) { pendingInsightRun = false; runInsights(); } }
  else location.hash = activityHref({ tab: "checks", query: q, activityId });
}
function activityChecksView() {
  const pending = ["queued", "running"].includes(state.insights?.job?.status);
  const checking = state.insightBusy || pending, readOnly = state.session.canWrite === false;
  const query = el("input", { id: "activity-check-query", type: "search", class: "search", maxlength: 500, readonly: checking, placeholder: "e.g. deployment work", "aria-label": "Find related work", "aria-describedby": "activity-check-hint", value: state.insightsQuery,
    oninput: event => { state.insightsQuery = event.target.value; writeRoute(); } });
  const run = el("button", { type: "submit", class: "primary large", disabled: checking || readOnly, 'aria-busy': String(checking) }, icon(checking ? "loader-circle" : "layers", { size: 14, class: checking ? "spin" : "" }), checking ? "Checking…" : "Run checks");
  return [
    state.insightsActivityId && el("div", { class: "insight-scope" }, icon("layers", { size: 13 }), "One activity selected", button("Check all activity", () => {
      if (checking) return;
      clearTimeout(insightTimer); ++generation; state.insightsActivityId = ""; state.insights = null; state.insightError = ""; writeRoute(); render();
      document.querySelector("#activity-check-query")?.focus({ preventScroll: true });
    }, { class: "text small", disabled: checking })),
    el("form", { class: "insight-toolbar activity-check-toolbar", onsubmit: event => { event.preventDefault(); runInsights(); } },
      el("label", { class: "field activity-check-query", for: "activity-check-query" }, "Find related work (optional)", el("span", { class: "search-field" }, icon("search", { size: 15 }), query)), run),
    el("p", { class: "ds-hint activity-check-hint", id: "activity-check-hint" }, "Leave this blank to check recorded work for loose ends. Add a description to find related activity. Results include source links and a handoff brief."),
    readOnly && el("p", { class: "ds-notice", role: "status" }, "Write access is required to run a check. You can still read existing results."),
    el("div", { id: "insights-results", class: "ds-results", "aria-busy": String(checking) }, insightResults()),
  ];
}
function insightResults() {
  const job = state.insights?.job, pending = ["queued", "running"].includes(job?.status);
  return [state.insightError && notice(state.insightError, () => loadInsights()),
    pending && loadingState({ label: job.status === "queued" ? "Checks queued…" : "Checking activity…", description: "Read-only checks. Your agents and memory stay unchanged.", lines: 2 }),
    ["failed", "cancelled"].includes(job?.status) && notice(job.status === "cancelled" ? "This check was cancelled. You can run it again." : "The check could not finish. Run checks to try again."),
    !state.insights && state.insightBusy ? skeletonRows(3, "Starting checks…") : (state.insights?.result || !pending) && attentionResults(state.insights, { onSource: openInsightSource, onActivity: id => openInsightSource(id), onCopy: async text => { if (await copy(text)) toast("Brief copied"); } }),
    state.insights?.external && aiConfiguration(state.insights.external),
  ];
}
function refreshInsights() {
  const target = document.querySelector("#insights-results");
  if (!activityChecksActive() || !target) return;
  target.replaceChildren(...insightResults().flat(Infinity).filter(Boolean)); target.setAttribute("aria-busy", String(state.insightBusy || ["queued", "running"].includes(state.insights?.job?.status)));
  const query = document.querySelector("#activity-check-query");
  if (query) query.readOnly = state.insightBusy || ["queued", "running"].includes(state.insights?.job?.status);
  const scope = document.querySelector(".insight-scope button");
  if (scope) scope.disabled = state.insightBusy || ["queued", "running"].includes(state.insights?.job?.status);
  const run = document.querySelector(".insight-toolbar button");
  if (run) { const checking = state.insightBusy || ["queued", "running"].includes(state.insights?.job?.status); run.disabled = checking || state.session.canWrite === false; run.setAttribute('aria-busy', String(checking)); run.replaceChildren(icon(checking ? "loader-circle" : "layers", { size: 14, class: checking ? "spin" : "" }), checking ? "Checking…" : "Run checks"); }
}
async function runInsights() {
  if (!state.session || state.session.canWrite === false || !activityChecksActive() || state.insightBusy || ["queued", "running"].includes(state.insights?.job?.status) || sessionMutation) return;
  const workspaceId = state.session.org.id, requestId = ++generation;
  clearTimeout(insightTimer); writeRoute(); state.insightBusy = true; state.insightError = ""; refreshInsights();
  try {
    const input = { ...(state.insightsQuery.trim() ? { q: state.insightsQuery.trim() } : {}), ...(state.insightsActivityId ? { activityId: state.insightsActivityId } : {}) };
    const data = await api.runInsights(input, workspaceId);
    if (requestId !== generation || workspaceId !== state.session?.org.id || !activityChecksActive()) return;
    state.insights = { ...data, result: null }; state.insightBusy = false; refreshInsights();
    await loadInsights({ jobId: data.job.id });
  } catch (error) {
    if (requestId !== generation || workspaceId !== state.session?.org.id) return;
    if (error instanceof AuthError) return expired();
    state.insightBusy = false; state.insightError = errorMessage(error); refreshInsights();
  }
}
async function loadInsights({ jobId, quiet = false } = {}) {
  if (!state.session || !activityChecksActive()) return;
  const workspaceId = state.session.org.id, requestId = ++generation;
  clearTimeout(insightTimer); if (!quiet) { state.insightBusy = true; state.insightError = ""; refreshInsights(); }
  try {
    const data = await api.insights(jobId ? { jobId } : {}, workspaceId);
    if (requestId !== generation || workspaceId !== state.session?.org.id || !activityChecksActive()) return;
    state.insights = data; state.insightBusy = false; state.insightError = ""; refreshInsights();
    if (["queued", "running"].includes(data.job?.status)) insightTimer = setTimeout(() => { if (!document.hidden) loadInsights({ jobId: data.job.id, quiet: true }); }, 1500);
    else if (jobId && data.job?.status === "completed") announcements.textContent = `Checks complete. ${data.result?.insights?.length || 0} findings.`;
  } catch (error) {
    if (requestId !== generation || workspaceId !== state.session?.org.id) return;
    if (error instanceof AuthError) return expired();
    state.insightBusy = false; state.insightError = errorMessage(error); refreshInsights();
  }
}
async function openInsightSource(id, actionId) {
  const workspaceId = state.session.org.id;
  showDetail("Source evidence", [el("h2", { id: "detail-title" }, "Opening work log…"), skeletonRows(2)]);
  const requestId = detailGeneration;
  try {
    const data = await api.activity(id, workspaceId);
    if (!dialog.open || requestId !== detailGeneration || workspaceId !== state.session?.org.id) return;
    openActivity(data.activity, "log"); currentActivity.sourceActionId = actionId; renderActivityPanel();
  } catch (error) {
    if (!dialog.open || requestId !== detailGeneration || workspaceId !== state.session?.org.id) return;
    if (error instanceof AuthError) return expired();
    showDetail("Source evidence", [el("h2", { id: "detail-title" }, "Source unavailable"), notice(errorMessage(error))]);
  }
}
function memoryView() {
  const tabs = el("div", { class: "memory-tabs", role: "group", "aria-label": "Memory views" }, ["saved", "review"].map(tab => button([icon(tab === "saved" ? "file-text" : "inbox", { size: 15 }), tab === "saved" ? "Saved memory" : "Review proposals"], () => { if (state.memoryTab === tab) return; state.memoryTab = tab; state.error = ""; state.more = false; ++generation; writeRoute(); render(); loadView(); }, { "aria-pressed": String(state.memoryTab === tab) })));
  slidingIndicator(tabs, { variant: "underline", key: "memory-tabs", offset: 0 });
  if (state.memoryTab === "review") return [heading("Memory", "Review proposed relationships and organization before they change shared memory."), tabs,
    el("div", { class: "filters" }, select("Review state", state.reviewState, [["pending", "Pending"], ["deferred", "Deferred"], ["approved", "Approved"], ["applied", "Applied"], ["rejected", "Rejected"]], value => { state.reviewState = value; writeRoute(); loadReviews(); })),
    el("div", { id: "review-results", class: "ds-results", "aria-busy": String(state.loading) }, reviewResults())];
  return [heading("Memory", "Decisions, preferences, and project context saved in this workspace.", state.session.canWrite !== false && button([icon("plus", { size: 15 }), "Add memory"], captureMemory, { class: "primary small" })),
    tabs,
    el("div", { class: "filters" }, el("div", { class: "search-field memory-search" }, icon("search", { size: 16 }), el("input", { type: "search", class: "search", placeholder: "Search memory…", "aria-label": "Search memory", value: state.memoryQuery, oninput: event => { state.memoryQuery = event.target.value; clearTimeout(searchTimer); searchTimer = setTimeout(loadMemories, 250); } }), el("kbd", {}, "/"))),
    el("div", { id: "memory-results", class: "ds-results", "aria-busy": String(state.loading) }, memoryResults())];
}
function memoryResults() {
  const rows = state.memories.map(memory => button([
      el("span", { class: "memory-icon", "aria-hidden": "true" }, icon(memory.type === "shared-context" ? "share-2" : "file-text", { size: 16 })),
      el("span", { class: "memory-row-copy" }, el("span", { class: "memory-row-title" }, el("strong", { class: "action-title" }, memory.title || memory.slug), memory.type === "shared-context" && pill("Read only", { tone: "accent" })),
        el("span", { class: "muted" }, memory.snippet || (memory.type === "shared-context" ? "An approved excerpt shared with this workspace." : memory.slug))),
      memory.updated_at && el("span", { class: "memory-date" }, day(memory.updated_at)),
      icon("chevron-right", { size: 15, class: "memory-row-chevron" }),
    ], () => memoryDetail(memory.slug), { class: "memory-row ds-row-hover" }));
  const panel = rows.length && el("div", { class: "ds-panel-list memory-panel" },
    el("div", { class: "ds-panel-head", "aria-hidden": "true" }, el("span", {}, "Page"), el("span", {}, "Updated")),
    el("div", { class: "memory-rows" }, rows),
    el("div", { class: "ds-panel-foot" }, el("span", {}, `${state.memories.length} ${state.memories.length === 1 ? "page" : "pages"}${state.more ? " shown" : ""}`),
      state.more && button(state.loading ? [icon("loader-circle", { size: 14, class: "spin" }), "Loading…"] : "Load more", () => loadMemories({ append: true }), { class: "small", disabled: state.loading })));
  return [state.error && notice(state.error, loadMemories), panel,
    !state.memories.length && !state.error && (state.loading ? skeletonRows(5, "Loading memory…") : state.memoryQuery ? empty("No results found", `Nothing matches “${state.memoryQuery}”. Try another search, or clear it to see every page.`, button("Clear search", () => { state.memoryQuery = ""; const search = document.querySelector('input[aria-label="Search memory"]'); if (search) { search.value = ""; search.focus(); } loadMemories(); }), "search")
      : empty("No memory yet", "Save a decision, preference or project detail. Every connected agent can recall it later.", state.session.canWrite !== false && button([icon("plus", { size: 14 }), "Add your first memory"], captureMemory, { class: "small" }), "brain"))];
}
function refreshMemoryResults() {
  const target = document.querySelector("#memory-results");
  if (state.view === "memory" && target) { target.replaceChildren(...memoryResults().flat(Infinity).filter(Boolean)); target.setAttribute("aria-busy", String(state.loading)); }
}
async function loadMemories({ append = false } = {}) {
  const requestId = ++generation, workspaceId = state.session.org.id; state.loading = true; state.error = ""; refreshMemoryResults();
  try {
    const data = state.memoryQuery ? await api.search({ q: state.memoryQuery, limit: 40 }, workspaceId) : await api.pages({ limit: 40, offset: append ? state.memories.length : 0, sort: "updated_desc" }, workspaceId);
    if (requestId !== generation || state.view !== "memory" || state.memoryTab !== "saved" || workspaceId !== state.session?.org.id) return;
    state.memories = append ? [...state.memories, ...(data.pages ?? [])] : data.results ?? data.pages ?? [];
    state.more = !state.memoryQuery && Boolean(data.more);
  } catch (error) { if (requestId === generation && workspaceId === state.session?.org.id) { if (error instanceof AuthError) return expired("Your session expired. Please sign in again."); state.error = errorMessage(error); } }
  finally { if (requestId === generation) { state.loading = false; refreshMemoryResults(); } }
}
async function memoryDetail(slug) {
  const workspaceId = state.session.org.id;
  const loading = memoryLoading(slug);
  showDetail("Memory", loading, { memory: true });
  dialog.scrollTop = 0;
  const requestId = detailGeneration;
  memoryLoadingTimer = setTimeout(() => {
    if (dialog.open && loading.isConnected && requestId === detailGeneration && workspaceId === state.session?.org.id) setMemoryLoadingDelayed(loading);
  }, 8000);
  try {
    const data = await api.page(slug, workspaceId);
    if (!dialog.open || requestId !== detailGeneration || workspaceId !== state.session?.org.id) return;
    showDetail("Memory", memoryDocumentView(data, { copyControl: copyButton("Copy text", data.page.body, { class: "memory-document-copy", "aria-label": "Copy full memory text" }) }), { memory: true });
  } catch (error) { if (requestId !== detailGeneration || !dialog.open || workspaceId !== state.session?.org.id) return; if (error instanceof AuthError) return expired("Your session expired. Please sign in again."); showDetail("Memory", [el("h2", { id: "detail-title" }, "Could not load memory"), notice(errorMessage(error), () => memoryDetail(slug))], { memory: true }); }
}
function captureMemory() {
  const workspaceId = state.session.org.id;
  const title = el("input", { name: "title", autocomplete: "off", placeholder: "A short title…", required: true, maxlength: 160 });
  const text = el("textarea", { name: "memory", autocomplete: "off", placeholder: "A decision, useful context, or something to remember…", required: true });
  const save = el("button", { class: "primary", type: "submit" }, "Save memory");
  const feedback = el("p", { id: "capture-feedback", class: "detail-note", role: "alert", tabindex: -1 });
  showDetail("New memory", el("form", { class: "stack", onsubmit: async event => {
    event.preventDefault(); busy(save, "Saving…", true); event.currentTarget.setAttribute('aria-busy', 'true'); feedback.textContent = "";
    const requestId = detailGeneration;
    try { await api.capture({ title: title.value, text: text.value }, workspaceId); if (workspaceId !== state.session?.org.id || requestId !== detailGeneration) return; closeDetail(); toast("Memory saved"); loadMemories(); }
    catch (error) { if (workspaceId !== state.session?.org.id || requestId !== detailGeneration) return; if (error instanceof AuthError) return expired("Your session expired. Please sign in again."); feedback.textContent = errorMessage(error); feedback.focus(); }
    finally { busy(save, "Save memory", false); save.closest('form')?.setAttribute('aria-busy', 'false'); }
  } }, el("h2", { id: "detail-title" }, "Add memory"), field("Title", title), field("Memory", text), feedback, save));
}
function reviewResults() {
  const formatProposalTitle = kind => kind === "sphere_quarantine" ? "Compartment quarantine" : `${kind.replaceAll("_", " ").replace(/^./, c => c.toUpperCase())} proposal`;
  const rows = state.reviews.map(item => button([
    el("span", { class: "memory-icon", "aria-hidden": "true" }, icon(item.kind === "sphere_quarantine" ? "triangle-alert" : "inbox", { size: 16 })),
    el("span", { class: "memory-row-copy" },
      el("span", { class: "memory-row-title" }, el("strong", { class: "action-title" }, formatProposalTitle(item.kind))),
      el("span", { class: "muted" }, item.payload?.otherSlug || item.payload?.slug || `Review #${item.id}`)),
    el("span", { class: "memory-date" }, `${String(item.state || "pending").replace(/^./, c => c.toUpperCase())} · ${day(item.createdAt)}`),
    icon("chevron-right", { size: 15, class: "memory-row-chevron" }),
  ], () => reviewDetail(item.id), { class: "memory-row ds-row-hover" }));
  const panel = rows.length && el("div", { class: "ds-panel-list memory-panel" },
    el("div", { class: "ds-panel-head", "aria-hidden": "true" }, el("span", {}, "Proposal"), el("span", {}, "Status")),
    el("div", { class: "memory-rows" }, rows),
    el("div", { class: "ds-panel-foot" },
      el("span", {}, `${state.reviews.length} ${state.reviews.length === 1 ? "proposal" : "proposals"}${state.reviewMore ? " shown" : ""}`),
      state.reviewMore && button(state.loading ? [icon("loader-circle", { size: 14, class: "spin" }), "Loading…"] : "Load more", () => loadReviews({ append: true }), { class: "small", disabled: state.loading })));
  return [state.error && notice(state.error, loadReviews), panel,
    !state.reviews.length && !state.error && (state.loading ? skeletonRows(3) : empty("No proposals here", state.reviewState === "pending" ? "New memory proposals appear here when reconciliation finds a relationship or a change worth reviewing. Nothing is applied automatically." : `There are no ${state.reviewState} proposals in this workspace.`)),
  ];
}
function refreshReviews() {
  const target = document.querySelector("#review-results");
  if (state.view === "memory" && state.memoryTab === "review" && target) { target.replaceChildren(...reviewResults().flat(Infinity).filter(Boolean)); target.setAttribute("aria-busy", String(state.loading)); }
}
async function loadReviews({ append = false } = {}) {
  const workspaceId = state.session.org.id, requestId = ++generation; state.loading = true; state.error = ""; refreshReviews();
  try {
    const data = await api.reviews({ state: state.reviewState, limit: 40, offset: append ? state.reviews.length : 0 }, workspaceId);
    if (requestId !== generation || workspaceId !== state.session?.org.id || state.view !== "memory" || state.memoryTab !== "review") return;
    state.reviews = append ? [...state.reviews, ...data.items] : data.items; state.reviewMore = data.more;
  } catch (error) { if (requestId === generation && workspaceId === state.session?.org.id) { if (error instanceof AuthError) return expired(); state.error = errorMessage(error); } }
  finally { if (requestId === generation) { state.loading = false; refreshReviews(); } }
}
async function reviewDetail(id) {
  const workspaceId = state.session.org.id;
  showDetail("Memory review", [el("h2", { id: "detail-title" }, "Loading proposal…"), skeletonRows(2)]);
  const requestId = detailGeneration;
  try {
    const data = await api.review(id, workspaceId);
    if (!dialog.open || requestId !== detailGeneration || workspaceId !== state.session?.org.id) return;
    const { item, entry } = data, plan = reviewPlan(item, entry), feedback = el("p", { role: "status", "aria-live": "polite", tabindex: -1, class: "detail-note" });
    const isQuarantine = item.kind === "sphere_quarantine";
    const allowed = isQuarantine ? state.session?.role === "owner" : reviewAllowed(state.session);
    const pending = item.state === "pending";
    let sphereSelect = null;
    if (isQuarantine && pending && allowed) {
      const sphereRes = await api.spheres(workspaceId).catch(() => ({ spheres: [] }));
      if (!dialog.open || requestId !== detailGeneration || workspaceId !== state.session?.org.id) return;
      const options = [...new Set(["personal", "work", "projects", ...(sphereRes?.spheres || []).map(s => s.slug), plan.proposedSphere].filter(Boolean))];
      sphereSelect = el("select", { "aria-label": "Target compartment" }, options.map(s => el("option", { value: s }, s)));
      sphereSelect.value = plan.proposedSphere || "personal";
    }
    const controls = el("div", { class: "review-actions" });
    const actionLabels = isQuarantine
      ? [["approve", "Approve into compartment"], ["defer", "Defer"], ["reject", "Reject"]]
      : [["approve", "Apply proposed change"], ["defer", "Defer"], ["reject", "Reject"]];
    for (const [action, label] of actionLabels) {
      controls.append(button(label, async event => {
        if (!allowed || !pending || (action === "approve" && !plan.supported)) return;
        const version = detailGeneration, submit = event.currentTarget; controls.querySelectorAll("button").forEach(node => node.disabled = true); if (sphereSelect) sphereSelect.disabled = true; busy(submit, "Saving…", true); controls.setAttribute('aria-busy', 'true'); feedback.setAttribute('role', 'status'); feedback.textContent = "Saving decision…";
        try {
          if (isQuarantine && action !== "defer") {
            await api.resolveQuarantine(id, { action, targetSphere: sphereSelect?.value || plan.proposedSphere }, workspaceId);
          } else {
            await api.resolveReview(id, action, workspaceId);
          }
          if (workspaceId !== state.session?.org.id || version !== detailGeneration) return;
          closeDetail(); toast(isQuarantine && action === "approve" ? `Approved into ${sphereSelect?.value || plan.proposedSphere}` : action === "approve" ? "Proposed change applied" : action === "defer" ? "Proposal deferred" : "Proposal rejected"); loadReviews();
        } catch (error) {
          if (workspaceId !== state.session?.org.id || version !== detailGeneration) return;
          if (error instanceof AuthError) return expired();
          busy(submit, label, false); if (sphereSelect) sphereSelect.disabled = false; controls.setAttribute('aria-busy', 'false'); feedback.setAttribute('role', 'alert'); feedback.textContent = errorMessage(error); controls.querySelectorAll("button").forEach(node => node.disabled = node.dataset.approval === "true" && !plan.supported); feedback.focus();
        }
      }, { class: action === "approve" ? "primary small" : "small", disabled: !allowed || !pending || (action === "approve" && !plan.supported), "data-approval": String(action === "approve") }));
    }
    const quarantineMeta = isQuarantine ? el("div", { class: "ds-row" },
      pill(`Proposed: ${plan.proposedSphere}`, { tone: "accent" }),
      plan.predictionSet?.length > 0 && pill(`Prediction set: ${plan.predictionSet.join(", ")}`, { tone: "neutral" }),
      plan.tainted && pill("Taint guard triggered", { tone: "warning" }),
      plan.mixedSensitivity && pill("Mixed sensitivity", { tone: "warning" })) : null;
    showDetail("Memory review", [el("h2", { id: "detail-title" }, `${item.kind.replaceAll("_", " ")} proposal`),
      el("p", { class: "detail-note" }, `Review #${item.id} · ${item.state}`, confidenceLabel(item.confidence) ? ` · ${confidenceLabel(item.confidence)}` : ""),
      quarantineMeta,
      el("div", { class: "review-proposal" }, el("h3", {}, plan.title), el("p", {}, plan.change), el("p", { class: "detail-note" }, plan.note), plan.target && el("code", {}, plan.target)),
      sphereSelect && field("Target compartment", sphereSelect),
      el("div", { class: "review-comparison" },
        entry && el("section", {}, el("h3", {}, "Current source memory"), button(entry.slug, () => memoryDetail(entry.slug), { class: "text small" }), el("pre", {}, entry.rawText)),
        !entry && item.payload?.excerpt && el("section", {}, el("h3", {}, "Quarantined memory excerpt"), el("pre", {}, item.payload.excerpt)),
        item.payload?.otherText && el("section", {}, el("h3", {}, "Related memory excerpt"), item.payload.otherSlug && button(item.payload.otherSlug, () => memoryDetail(item.payload.otherSlug), { class: "text small" }), el("pre", {}, item.payload.otherText))),
      el("details", {}, el("summary", {}, "Full proposal data"), el("pre", {}, JSON.stringify(item.payload, null, 2))),
      pending && controls, feedback,
      el("p", { class: "review-actions-note" }, !allowed ? (isQuarantine ? "Only a workspace owner can resolve compartment quarantines." : "Your workspace policy limits review decisions to an owner or eligible member.") : pending ? "Defer and reject leave memory unchanged. This interface has no undo action for applied proposals; inspect the change above before applying it." : `Resolved${item.resolvedBy ? ` by ${item.resolvedBy}` : ""}. Deferred proposals are kept for reference; reopening is not available in the current review API.`),
    ]);
  } catch (error) {
    if (!dialog.open || requestId !== detailGeneration || workspaceId !== state.session?.org.id) return;
    if (error instanceof AuthError) return expired();
    showDetail("Memory review", [el("h2", { id: "detail-title" }, "Could not load proposal"), notice(errorMessage(error))]);
  }
}
function resumePendingDevice() {
  const pending = takePendingDevice(deviceStorage());
  if (pending && !parseDeviceRoute(location.hash)) history.replaceState(null, "", deviceHref(pending));
}
function deviceScreen() {
  const device = state.device;
  const orgs = state.session.orgs?.length ? state.session.orgs : [state.session.org];
  return deviceView({ ...device, workspace: state.session.org, workspaces: orgs.filter(org => !org.role || ["owner", "member"].includes(org.role)),
    role: state.session.role, switching: sessionMutation, origin: location.origin, copyControl: copyButton,
    onSubmitCode: value => {
      const code = formatUserCode(value);
      if (!code) { state.device = { ...freshDevice(), input: String(value || "").slice(0, 12), entryError: "Enter the 8-letter code shown in your terminal, like BCDF-GHJK." }; render(); document.querySelector("#device-code")?.focus(); return; }
      if (location.hash === deviceHref(code)) { state.device = freshDevice({ code, input: code }); loadDevice(); return; }
      location.hash = deviceHref(code);
    },
    onRetry: () => loadDevice(),
    onStartOver: () => { state.device = freshDevice(); deviceFocusPending = true; history.replaceState(null, "", "#device"); render(); },
    onSwitchWorkspace: id => { if (Number(id) !== state.session.org.id) switchOrg(id); },
    onApprove: () => decideDevice("approve"),
    onDeny: () => decideDevice("deny"),
  });
}
function deviceStale(device, workspaceId, epoch, request) {
  return request !== deviceRequest || epoch !== authEpoch || state.view !== "device" || state.device !== device || state.session?.org.id !== workspaceId;
}
async function loadDevice() {
  const device = state.device;
  if (!device.code || device.result || !["owner", "member"].includes(state.session?.role)) return;
  const workspaceId = state.session.org.id, epoch = authEpoch, request = ++deviceRequest;
  device.loading = true; device.error = ""; device.errorCode = ""; render();
  try {
    const data = await api.device(device.code, workspaceId);
    if (deviceStale(device, workspaceId, epoch, request)) return;
    device.request = data;
  } catch (error) {
    if (deviceStale(device, workspaceId, epoch, request)) return;
    if (error instanceof AuthError) { rememberPendingDevice(deviceStorage(), device.code); return expired("Sign in to approve connecting your computer."); }
    device.request = null; device.error = errorMessage(error); device.errorCode = error.status === 404 ? "not_found" : error.code || "";
  } finally {
    if (!deviceStale(device, workspaceId, epoch, request)) { device.loading = false; deviceFocusPending = true; render(); }
  }
}
async function decideDevice(action) {
  const device = state.device;
  if (device.busy || sessionMutation || !device.request || device.request.status !== "pending") return;
  const workspaceId = state.session.org.id, epoch = authEpoch, request = ++deviceRequest;
  device.busy = action; device.error = ""; render();
  try {
    if (action === "approve") await api.approveDevice(device.code, workspaceId);
    else await api.denyDevice(device.code, workspaceId);
    if (deviceStale(device, workspaceId, epoch, request)) return;
    device.result = action === "approve" ? "approved" : "denied";
    announcements.textContent = action === "approve" ? "Approved. Return to your terminal." : "Request denied. Nothing was connected.";
  } catch (error) {
    if (deviceStale(device, workspaceId, epoch, request)) return;
    if (error instanceof AuthError) { rememberPendingDevice(deviceStorage(), device.code); return expired("Your session expired. Sign in again to approve connecting your computer."); }
    if (["expired", "denied", "approved", "consumed"].includes(error.code)) device.request = { ...device.request, status: error.code };
    else device.error = errorMessage(error);
  } finally {
    if (!deviceStale(device, workspaceId, epoch, request)) { device.busy = ""; deviceFocusPending = true; render(); }
  }
}
const MAC_NUDGE_KEY = "edith-menubar-nudge-dismissed";
const isMacClient = () => typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent || "");
const hasActiveLocalAgent = () => {
  const list = state.connections?.connections;
  if (!Array.isArray(list)) return false;
  return list.some(c => !c.archivedAt && c.status === "authorized" && ["claude", "claude-code", "codex", "cursor", "gemini", "gemini-cli", "antigravity", "opencode", "openclaw", "hermesagent", "amp", "devin", "windsurf", "vscode", "github-copilot", "muse-code"].includes(String(c.harness || "").toLowerCase()));
};
function macMenuBarNudgeBanner(setupSlotNode) {
  if (!["inbox", "activity"].includes(state.view)) return null;
  if (!["owner", "member"].includes(state.session?.role)) return null;
  if (!isMacClient()) return null;
  if (setupSlotNode && setupSlotNode.childNodes?.length > 0) return null;
  if (!state.connections || hasActiveLocalAgent()) return null;
  try { if (window.localStorage.getItem(MAC_NUDGE_KEY) === "1") return null; } catch {}
  return el("div", { class: "mac-nudge-slot" }, banner({
    glyph: icon("sparkles", { size: 16 }),
    title: "Using a Mac? Get the Edith Menu Bar app.",
    description: "Auto-discover Claude Code, Codex, Cursor, and local agents in one click with Keychain credentials, live quotas, and remote approvals.",
    action: el("a", { class: "ds-button primary small", href: "/download/macos" }, icon("download", { size: 14 }), "Download for Mac (.dmg)"),
    onDismiss: () => {
      try { window.localStorage.setItem(MAC_NUDGE_KEY, "1"); } catch {}
      render();
    },
  }));
}
function connectComputerPanel() {
  const command = installCommand(location.origin);
  const localReady = hasActiveLocalAgent();
  const canConnect = ["owner", "member"].includes(state.session?.role);
  return el("section", { class: "connect-computer ds-panel-list", "aria-labelledby": "connect-computer-title" },
    el("div", { class: "ds-panel-head" }, icon("plug-zap", { size: 13 }), el("span", {}, "Quick setup · 3 ways to connect")),
    el("div", { class: "ds-stack connect-computer-body" },
      el("div", { class: "ds-heading-group" },
        el("h2", { id: "connect-computer-title" }, "Connect this computer"),
        el("p", { class: "ds-hint" }, "Pick the fastest lane for your setup: Mac Menu Bar app for local agents, Remote MCP for cloud/web agents, or one CLI command for Linux and headless machines.")),
      el("div", { class: "connect-lanes" },
        el("article", { class: "connect-lane connect-lane--primary" },
          el("div", { class: "connect-lane-head" },
            statusPill(localReady ? "Local agent connected" : "Recommended for Mac", { tone: localReady ? "success" : "accent" }),
            markStack(["claude", "codex", "cursor", "openclaw"].map(brand => identityMark(brandIcon(brand, { size: 14 }), { size: "sm" })), { max: 4, label: "Claude Code, Codex, Cursor and OpenClaw" })),
          el("h3", {}, "Mac Menu Bar app"),
          el("p", { class: "ds-hint" }, "One click discovers Claude Code, Codex, Cursor, Antigravity, and Gemini CLI with Keychain credentials, live quotas, dark HUD notifications, and remote control."),
          el("div", { class: "connect-lane-actions" },
            el("a", { class: "ds-button primary small", href: "/download/macos" }, icon("download", { size: 14 }), "Download Edith for Mac (.dmg)"))),
        el("article", { class: "connect-lane" },
          el("div", { class: "connect-lane-head" }, statusPill("Remote MCP · OAuth / Key", { tone: "neutral" })),
          el("h3", {}, "Cloud, web & personal agents"),
          el("p", { class: "ds-hint" }, "ChatGPT, Claude, Grok, Muse, Instinct, and Grok Bot connect directly over HTTPS MCP using OAuth sign-in or a scoped access key — no CLI required."),
          el("div", { class: "connect-lane-actions" },
            canConnect && button("Connect cloud or personal agent", () => beginConnection(), { class: "small" }))),
        el("article", { class: "connect-lane connect-lane--cli" },
          el("div", { class: "connect-lane-head" }, statusPill("Linux · Devbox · SSH", { tone: "neutral" })),
          el("h3", {}, "Terminal CLI"),
          el("p", { class: "ds-hint" }, "Run this in a terminal and approve in your browser. It connects Claude Code, Codex, Cursor, OpenClaw, Hermes Agent, Amp and Devin CLI in one step."),
          el("div", { class: "ds-command" },
            el("code", { class: "ds-code-scroll", tabindex: "0", role: "region", "aria-label": "Setup command. Scroll horizontally to read." }, command),
            copyButton("Copy", command, { "aria-label": "Copy setup command" }))))));
}

function connectView() {
  const workspaceId = state.session.org.id, epoch = authEpoch;
  const canConnect = ["owner", "member"].includes(state.session.role);
  return el("div", { class: "connect-layout" },
    heading("Connections", "Connect an agent and manage its access to this workspace.",
      el("div", { class: "ds-row connection-page-actions" },
        button([icon("refresh-cw", { size: 14, class: state.loading ? "spin" : "" }), "Refresh"], loadConnections, { class: "small", "aria-label": "Refresh connections", disabled: state.loading }),
        canConnect && button([icon("plug-zap", { size: 14 }), "Connect an agent"], () => beginConnection(), { class: "primary small", "data-connect-action": "true" }))),
    canConnect && connectComputerPanel(),
    state.error && notice(state.error, loadConnections),
    state.connectionError && notice("Connection status could not load. Refresh to try again.", loadConnections),
    canConnect && state.connections && el("div", { class: "connection-list-filter" }, field("Connection list", select("Connection list", state.connectionList, [
      ["current", `Current (${state.connections.connections.filter(connection => !connection.archivedAt).length})`],
      ["archived", `Archived (${state.connections.connections.filter(connection => connection.archivedAt).length})`],
    ], value => {
      if (authEpoch !== epoch || workspaceId !== state.session?.org.id) return;
      state.connectionList = value; render(); selectControls.update();
      document.querySelector('select[aria-label="Connection list"]')?.focus({ preventScroll: true });
    }))),
    canConnect ? state.connections ? connectionInventory(state.connections, { list: state.connectionList, onInspect: connectionHelp,
      actions: connection => button(state.session.role === "owner" ? "Manage" : "Details", () => connectionHelp(connection), { class: "text small", "aria-label": `${state.session.role === "owner" ? "Manage" : "Details for"} ${connection.displayName || connection.name || "connection"}` }),
    }) : !state.error && !state.connectionError && skeletonRows(3, "Loading connections…") : empty("Managed by your workspace owner", "Sign in with your own account to connect an agent or manage its access."),
    canConnect && linkedTeamsSection(),
  );
}

function beginConnection({ agentId, draft } = {}) {
  if (sessionMutation || !["owner", "member"].includes(state.session?.role)) return;
  if (draft) connectionDraft = { ...draft, keyExpanded: true };
  else if (agentId !== undefined) connectionDraft = { name: "", canWrite: true, helpAgentId: agentId, helpExpanded: true, keyExpanded: true };
  else connectionDraft = genericConnectionDraft(connectionDraft || {});
  if (!connectionAgents.some(agent => agent.id === connectionDraft.helpAgentId)) connectionDraft.helpAgentId = "";
  const workspaceId = state.session.org.id;
  if (state.view !== "connect") {
    connectionFocusPending = { workspaceId, afterLoad: true };
    if (dialog.open) { skipDetailReturnFocus = true; closeDetail(); }
    location.hash = "connect";
    return;
  }
  openConnectionDialog();
}

function openConnectionDialog() {
  const workspaceId = state.session.org.id, epoch = authEpoch, scopedApi = workspaceApi(workspaceId);
  const requestKey = `${epoch}:${workspaceId}`;
  const editor = { workspaceId, epoch, draft: { ...connectionDraft }, error: "", generation: -1, render: null, isCurrent: null };
  connectionEditor = editor;
  const currentWorkspace = () => !sessionMutation && authEpoch === epoch && state.session?.org.id === workspaceId && state.view === "connect";
  editor.isCurrent = () => currentWorkspace() && connectionEditor === editor && dialog.open && editor.generation === detailGeneration;
  editor.render = focusKey => {
    if (!currentWorkspace()) return;
    const content = connectionSetupView({ helpAgentId: editor.draft.helpAgentId, keyExpanded: editor.draft.keyExpanded, helpExpanded: editor.draft.helpExpanded, endpoint: state.mcp || `${location.origin}/mcp`, workspace: state.session.org, draft: editor.draft,
      busy: connectionKeyRequests.has(requestKey), error: editor.error, copyControl: copyButton,
      onHelpChoose: helpAgentId => {
        if (!editor.isCurrent() || connectionKeyRequests.has(requestKey)) return;
        editor.draft = { ...editor.draft, helpAgentId, helpExpanded: true }; connectionDraft = { ...editor.draft }; editor.render("help");
      },
      onKeyToggle: keyExpanded => { if (editor.isCurrent() && dialog.contains(content)) { editor.draft.keyExpanded = keyExpanded; connectionDraft = { ...editor.draft }; } },
      onHelpToggle: helpExpanded => { if (editor.isCurrent() && dialog.contains(content)) { editor.draft.helpExpanded = helpExpanded; connectionDraft = { ...editor.draft }; } },
      onDraft: draft => { if (editor.isCurrent()) { editor.draft = { ...editor.draft, name: draft.name, canWrite: draft.canWrite }; connectionDraft = { ...editor.draft }; } },
      onDone: () => { if (editor.isCurrent()) { closeDetail(); loadConnections(); } },
      onSubmit: async input => {
        if (!editor.isCurrent() || connectionKeyRequests.has(requestKey)) return;
        editor.draft = { ...editor.draft, name: input.name, canWrite: input.canWrite, keyExpanded: true }; connectionDraft = { ...editor.draft }; editor.error = "";
        const request = {}; connectionKeyRequests.set(requestKey, request);
        editor.render();
        try {
          const data = await scopedApi.mintToken(connectionKeyPayload(editor.draft, input));
          if (!currentWorkspace()) return;
          state.connectionFetchedAt = 0;
          // A dismissed/replaced dialog never reopens or exposes a late key.
          if (!editor.isCurrent()) { loadConnections(); return; }
          connectionDraft = null; connectionEditor = null;
          tokenDetail(data, editor.draft.helpAgentId);
          loadConnections();
        } catch (error) {
          if (!currentWorkspace()) return;
          if (error instanceof AuthError) return expired("Your session expired. Please sign in again.");
          if (editor.isCurrent()) editor.error = errorMessage(error);
        } finally {
          if (connectionKeyRequests.get(requestKey) === request) connectionKeyRequests.delete(requestKey);
          const active = connectionEditor;
          if (active?.workspaceId === workspaceId && active.epoch === epoch && active.isCurrent()) {
            const focused = document.activeElement;
            const focusKey = focused?.dataset.connectionFocus || focused?.closest('.ds-select')?.querySelector('select')?.dataset.connectionFocus;
            active.render(active === editor ? "name" : focusKey);
          }
        }
      },
    });
    showDetail("Connect an agent", content, { returnTo: '[data-connect-action]' });
    returnFocusSelector = '[data-connect-action]';
    editor.generation = detailGeneration;
    selectControls.update();
    if (focusKey) content.querySelector(`[data-connection-focus="${focusKey}"]`)?.focus({ preventScroll: true });
  };
  editor.render(editor.draft.keyExpanded ? "name" : editor.draft.helpAgentId ? "help" : "prompt");
}

function taskReportingHelp() {
  const workspaceId = state.session.org.id;
  showDetail("Task reporting", taskReportingSetup(state.connections, {
    copyControl: copyButton("Copy agent instructions", taskReportingInstructions),
    onInspect: connection => { if (workspaceId === state.session?.org.id) connectionHelp(connection); },
    onManage: () => { if (workspaceId !== state.session?.org.id) return; closeDetail(); location.hash = "connect"; },
    onSetup: () => { if (workspaceId !== state.session?.org.id) return; closeDetail(); openSetup({ agentSetup: true }); },
  }), { reporting: true });
  dialog.scrollTop = 0;
}
function connectionHelp(connection) {
  const workspaceId = state.session.org.id, epoch = authEpoch, reporting = taskReportingStatus(connection), reconnect = reporting.reconnect;
  const owner = state.session.role === "owner", archived = Boolean(connection.archivedAt);
  const token = connection.kind === "token" && !archived && connection.status === "authorized" ? state.tokens.find(token => token.name === connection.name && !token.revokedAt) : null;
  const pending = connectionMutations.has(`${epoch}:${workspaceId}:${connection.id}`);
  const endpoint = state.mcp || `${location.origin}/mcp`;
  showDetail(owner ? "Manage connection" : archived ? "Archived connection" : reconnect ? "Reconnect agent" : "Connection details", [
    el("div", { class: "detail-tool-icon" }, visualIcon(agentVisual(connection.agent, { ...connection, harness: connection.harness || connectionClient(connection).harness || "other" }), { size: 26 })),
    el("h2", { id: "detail-title" }, agentIdentity(connection.agent)?.name || connection.displayName || connection.name || "Agent connection"),
    el("p", { class: "detail-note", title: connectionClient(connection).detail }, `Client: ${connectionClient(connection).label}`),
    el("p", { class: "detail-note" }, archived ? "This connection is archived and disconnected. Its memory and activity stay available. Restore it to the current list, then reconnect separately when you need it." : reconnect ? "This authorization no longer grants access. Reconnect in the agent, or replace its access key." : connection.status === "authorized" ? "This authorization can access Edith. Activity appears when the agent makes memory calls or reports its work." : "This connection's access could not be verified. Refresh Connections to check its current status."),
    !archived && agentIdentitySection(connection, { owner, save: body => workspaceApi(workspaceId).saveAgentIdentity(body), onSaved: identity => {
      if (workspaceId !== state.session?.org.id || epoch !== authEpoch || !state.connections) return;
      const others = (state.connections.identities || []).filter(row => !(row.agent === identity.agent && row.kind === identity.kind));
      state.connections = { ...state.connections, identities: identity.source || identity.locked ? [...others, identity] : others };
      setAgentIdentities(state.connections.identities);
      toast(identity.source ? "Name and logo saved" : "Reset to the detected name and logo");
      render(); connectionHelp(connection);
    } }),
    owner && el("section", { class: "connection-management stack", "aria-label": "Manage connection" },
      el("h3", {}, "Connection actions"),
      pending && el("p", { class: "detail-note", role: "status" }, el("span", { class: "ds-spinner", "aria-hidden": "true" }), "Updating this connection… Refresh Connections to check the result."),
      token && el("div", { class: "ds-toolbar" },
        button("Edit source", () => connectionSource(token), { class: "small", disabled: pending }),
        button(token.canWrite === false ? "Allow writes" : "Make read only", () => changeConnectionPermission(connection, token), { class: "small", disabled: pending }),
        button("Disconnect", () => disconnect(token.name), { class: "small", disabled: pending })),
      el("p", { class: "detail-note" }, archived ? "Restore returns the listing. Access stays disconnected." : "Archive disconnects the agent and keeps its listing in Archived."),
      el("div", { class: "ds-toolbar" },
        button(archived ? "Restore connection" : "Archive connection", () => connectionLifecycleConfirm(connection, archived ? "restore" : "archive"), { class: "small", disabled: pending }),
        button("Delete connection", () => connectionLifecycleConfirm(connection, "delete"), { class: "ds-button small", "data-variant": "danger", disabled: pending })),
      el("p", { class: "detail-note" }, "Delete removes this connection permanently. Memories and activity stay available.")),
    el("dl", {}, el("dt", {}, "Connection"), el("dd", {}, connection.kind === "oauth" ? "Agent sign-in" : connection.name || "Unavailable"), el("dt", {}, "Access"), el("dd", {}, connection.canWrite === true ? "Read and write" : connection.canWrite === false ? "Read only" : "Unavailable"), el("dt", {}, "Task reports"), el("dd", {}, reporting.label)),
    el("p", { class: "detail-note" }, reporting.detail),
    memoryUsagePanel(connection),
    !archived && el("details", { class: "connection-guide" }, el("summary", {}, "Reconnect from your agent"), el("ol", {},
      el("li", {}, "Open the agent’s MCP or connector settings and choose Edith."),
      el("li", {}, "Use this endpoint, then sign in or update the bearer token as required by the agent."),
      el("li", {}, "Ask the agent to call Edith’s whoami tool, then refresh Connections to check for contact.")),
      el("div", { class: "endpoint" }, el("code", {}, endpoint), copyButton("Copy", endpoint)),
      el("p", { class: "detail-note" }, "For access keys, replace the bearer token in the agent’s MCP settings with a fresh key. Give each agent or computer its own connection."),
    owner && connection.kind === "token" && button("Create a fresh key", () => {
      if (workspaceId !== state.session?.org.id) return;
      beginConnection({ draft: { name: `${connection.name.slice(0, 96)}-new`, harness: connection.harness, sourceLabel: connection.sourceLabel, canWrite: connection.canWrite, helpAgentId: connection.harness || "", keyExpanded: true } });
    }, { class: "small", disabled: pending })),

  ]);
}
function connectionLifecycleConfirm(connection, action) {
  if (state.session?.role !== "owner" || sessionMutation) return;
  const workspaceId = state.session.org.id, epoch = authEpoch, key = `${epoch}:${workspaceId}:${connection.id}`;
  const scopedApi = workspaceApi(workspaceId);
  const name = connection.displayName || connection.name || "this connection";
  const label = action === "delete" ? "Delete connection" : action === "restore" ? "Restore connection" : "Archive connection";
  const feedback = el("p", { class: "form-feedback detail-note ds-notice", "data-tone": "danger", role: "alert", tabindex: "-1" });
  const submit = button(label, async () => {
    if (connectionMutations.has(key) || sessionMutation || authEpoch !== epoch || state.session?.org.id !== workspaceId || state.session?.role !== "owner") return;
    const requestId = detailGeneration, request = {};
    connectionMutations.set(key, request); busy(submit, action === "delete" ? "Deleting…" : action === "restore" ? "Restoring…" : "Archiving…", true); cancel.disabled = true; feedback.textContent = "";
    const current = () => authEpoch === epoch && state.session?.org.id === workspaceId && !sessionMutation;
    const currentDialog = () => current() && dialog.open && requestId === detailGeneration;
    try {
      const result = await scopedApi.manageConnection(connection.id, action);
      if (!current()) return;
      state.connectionFetchedAt = 0;
      if (!currentDialog()) return;
      if (result?.ok !== true || result.id !== connection.id || result.action !== action) throw new Error("The connection change could not be confirmed. Refresh Connections before trying again.");
      if (state.connections) state.connections = { ...state.connections, connections: state.connections.connections.flatMap(row => row.id !== connection.id ? [row] : action === "delete" ? [] : [{ ...row, archivedAt: action === "archive" ? result.archivedAt : null, status: "revoked" }]) };
      if (action === "restore") state.connectionList = "current";
      returnFocusSelector = '[aria-label="Refresh connections"]';
      closeDetail(); render(); toast(action === "delete" ? "Connection deleted. History kept." : action === "restore" ? "Connection restored. Reconnect to grant access." : "Connection archived and disconnected.");
      if (state.view === "connect") loadConnections();
    } catch (error) {
      if (!currentDialog()) return;
      if (error instanceof AuthError) return expired("Your session expired. Please sign in again.");
      feedback.textContent = errorMessage(error); feedback.focus();
    } finally {
      if (connectionMutations.get(key) === request) connectionMutations.delete(key);
      if (currentDialog()) { busy(submit, label, false); cancel.disabled = false; }
    }
  }, { class: action === "delete" ? "ds-button" : "primary", "data-variant": action === "delete" ? "danger" : undefined, disabled: connectionMutations.has(key) });
  const cancel = button("Cancel", () => connectionHelp(connection), { disabled: connectionMutations.has(key) });
  showDetail("Manage connection", [el("h2", { id: "detail-title" }, `${action === "delete" ? "Delete" : action === "restore" ? "Restore" : "Archive"} ${name}?`),
    el("p", { class: "detail-note" }, action === "delete" ? "This permanently removes the connection from your list and revokes its access. You cannot undo this deletion. Its memories, activity, and task reports stay available." : action === "restore" ? "This returns the connection to your current list. Access stays disconnected. Sign in again from the agent or create a fresh key when you want to reconnect." : "This revokes the connection’s access and moves it to Archived. Its memories, activity, and task reports stay available. Restoring its listing later will not restore access."),
    feedback, el("div", { class: "ds-toolbar" }, cancel, submit)]);
}
function changeConnectionPermission(connection, token) {
  const workspaceId = state.session.org.id, epoch = authEpoch, canWrite = token.canWrite === false;
  const feedback = el("p", { class: "form-feedback detail-note ds-notice", "data-tone": "danger", role: "alert", tabindex: "-1" });
  const save = button(canWrite ? "Allow writes" : "Make read only", async () => {
    if (sessionMutation || epoch !== authEpoch || workspaceId !== state.session?.org.id || state.session.role !== "owner" || save.disabled) return;
    const requestId = detailGeneration; busy(save, "Updating…", true); feedback.textContent = "";
    try {
      await api.setTokenWrite(token.name, canWrite, workspaceId);
      if (epoch !== authEpoch || workspaceId !== state.session?.org.id || requestId !== detailGeneration || !dialog.open || sessionMutation) return;
      token.canWrite = canWrite; connection.canWrite = canWrite; connectionHelp(connection); toast("Connection permission updated");
      if (state.view === "connect") loadConnections();
    } catch (error) {
      if (epoch !== authEpoch || workspaceId !== state.session?.org.id || requestId !== detailGeneration || !dialog.open || sessionMutation) return;
      if (error instanceof AuthError) return expired();
      feedback.textContent = errorMessage(error); feedback.focus(); busy(save, canWrite ? "Allow writes" : "Make read only", false);
    }
  }, { class: "primary" });
  showDetail("Connection permission", [el("h2", { id: "detail-title" }, canWrite ? "Allow this connection to write?" : "Make this connection read only?"),
    el("p", { class: "detail-note" }, canWrite ? "The connection can save memory and send task reports, subject to workspace policy and plan access." : "The connection can still read memory. New memory writes and task reports will be denied."), feedback,
    el("div", { class: "ds-toolbar" }, button("Cancel", () => connectionHelp(connection)), save)]);
}
function focusConnectionKey(afterLoad = false) {
  const intent = connectionFocusPending;
  if (!intent || intent.workspaceId !== state.session?.org.id || state.view !== "connect" || !connectionDraft) return;
  if (intent.afterLoad && !afterLoad) return;
  connectionFocusPending = null;
  if (!dialog.open) openConnectionDialog();
}
function connectionSource(token) {
  const workspaceId = state.session.org.id;
  const source = select("Agent source", token.harness || "other", agentSources, () => {});
  const sourceLabel = el("input", { name: "source-label", value: token.sourceLabel || "", autocomplete: "off", maxlength: 100, placeholder: "Optional source label…" });
  const feedback = el("p", { class: "detail-note", role: "alert" });
  const save = el("button", { type: "submit", class: "primary" }, "Save source");
  showDetail("Connection source", el("form", { class: "stack", onsubmit: async event => {
    event.preventDefault(); busy(save, "Saving…", true); feedback.textContent = "";
    const requestId = detailGeneration;
    try {
      await api.setTokenSource({ name: token.name, harness: source.value, ...(sourceLabel.value.trim() ? { sourceLabel: sourceLabel.value.trim() } : {}) }, workspaceId);
      if (workspaceId !== state.session?.org.id || requestId !== detailGeneration) return;
      closeDetail(); await loadConnections(); toast("Connection source updated");
    } catch (error) {
      if (workspaceId !== state.session?.org.id || requestId !== detailGeneration) return;
      if (error instanceof AuthError) return expired(); feedback.textContent = errorMessage(error);
    } finally { busy(save, "Save source", false); }
  } }, el("h2", { id: "detail-title" }, token.name), el("p", { class: "detail-note" }, "This is a source label you set. Client names received from a connection are shown separately."), field("Source", source), field("Display label", sourceLabel), feedback, save));
}
async function loadConnections() {
  const requestId = ++generation, workspaceId = state.session.org.id; state.loading = true; state.error = "";
  try {
    const canInspect = ["owner", "member"].includes(state.session.role);
    const [tokens, inventory] = await Promise.allSettled([canInspect ? api.tokens(workspaceId) : Promise.resolve({ tokens: [], mcp: `${location.origin}/mcp` }), canInspect ? api.connections(workspaceId) : Promise.resolve(null)]);
    if (requestId !== generation || state.view !== "connect" || workspaceId !== state.session?.org.id) return;
    if (inventory.status === "fulfilled") { state.connections = inventory.value; setAgentIdentities(state.connections?.identities); state.connectionError = ""; state.connectionFetchedAt = Date.now(); }
    else { if (inventory.reason instanceof AuthError) throw inventory.reason; state.connectionError = errorMessage(inventory.reason); }
    if (tokens.status === "rejected") throw tokens.reason;
    state.tokens = tokens.value.tokens ?? []; state.mcp = tokens.value.mcp || `${location.origin}/mcp`;
  }
  catch (error) { if (requestId === generation) { if (error instanceof AuthError) return expired("Your session expired. Please sign in again."); state.error = errorMessage(error); } }
  finally {
    if (requestId === generation) {
      const focusLabel = !dialog.open && state.view === "connect" ? document.activeElement?.getAttribute("aria-label") : null;
      const focusConnect = !dialog.open && state.view === "connect" && document.activeElement?.hasAttribute("data-connect-action");
      state.loading = false; render();
      if (["Refresh connections", "Connection list"].includes(focusLabel)) {
        selectControls.update();
        document.querySelector(`[aria-label="${focusLabel}"]`)?.focus({ preventScroll: true });
      }
      if (focusConnect) document.querySelector("[data-connect-action]")?.focus({ preventScroll: true });
      focusConnectionKey(true);
    }
  }
}
function tokenDetail(data, helpAgentId = "") {
  const secret = el("input", { type: "password", class: "connection-secret", value: data.token, readonly: true, autocomplete: "off", spellcheck: "false", "aria-label": "New access key" });
  const reveal = button("Show key", () => { const shown = secret.type === "text"; secret.type = shown ? "password" : "text"; reveal.textContent = shown ? "Show key" : "Hide key"; reveal.setAttribute("aria-pressed", String(!shown)); }, { class: "small", "aria-pressed": "false" });
  const formats = [["other", "Any client · MCP JSON"], ["claude-code", "Claude Code · JSON"], ["codex", "Codex · TOML"], ["cursor", "Cursor · JSON"], ["vscode", "VS Code · JSON"], ["github-copilot", "GitHub Copilot · JSON"], ["gemini-cli", "Gemini CLI · JSON"], ["opencode", "OpenCode · JSON"], ["openclaw", "OpenClaw · JSON"]];
  const selected = formats.some(([id]) => id === helpAgentId) ? helpAgentId : "other";
  const workspace = state.session?.org ? { id: state.session.org.id, name: state.session.org.name } : null;
  const masked = maskAccessKey(data.token);
  const showMasked = text => text.split(data.token).join(masked);
  const fullPrompt = () => connectionSetupPromptWithKey(data.mcp, workspace, secret.value, format.value);
  // Previews never show the key; the copy buttons carry it in full.
  const promptPreview = el("pre", { tabindex: "0", role: "region", "aria-label": "Setup prompt preview, key hidden" });
  const configPreview = el("pre", { tabindex: "0", role: "region", "aria-label": "Configuration preview, key hidden" });
  const format = select("Client", selected, formats, () => refresh());
  const refresh = () => { promptPreview.textContent = showMasked(fullPrompt() || ""); configPreview.textContent = showMasked(accessKeyConfiguration(format.value, data.mcp, secret.value)); };
  const panels = {
    prompt: el("div", { class: "ds-stack connection-ready-panel", id: "ready-panel-prompt", role: "tabpanel", "aria-labelledby": "ready-tab-prompt" },
      el("p", { class: "ds-hint" }, "Paste this into the agent. It adds Edith with your key and checks the connection. The key will be in that agent’s chat history; use the configuration file instead to keep it out."),
      el("div", { class: "ds-row" }, copyButton("Copy setup prompt with key", () => fullPrompt() || "", { class: "primary small", "data-connection-focus": "ready-prompt" })),
      el("details", { class: "connection-setup-disclosure" }, el("summary", {}, "Review prompt"), promptPreview)),
    config: el("div", { class: "ds-stack connection-ready-panel", id: "ready-panel-config", role: "tabpanel", "aria-labelledby": "ready-tab-config", hidden: true },
      el("p", { class: "ds-hint" }, "Add this to the client’s MCP configuration file, then reload the agent. Formats vary by client; choosing one does not label the connection."),
      configPreview,
      el("div", { class: "ds-row" }, copyButton("Copy configuration with key", () => accessKeyConfiguration(format.value, data.mcp, secret.value), { class: "primary small" }))),
  };
  const tabs = [["prompt", "Setup prompt"], ["config", "Configuration file"]].map(([id, label]) => el("button", { type: "button", role: "tab", class: "ds-client-tab", id: `ready-tab-${id}`, "aria-controls": `ready-panel-${id}`, "aria-selected": String(id === "prompt"), tabindex: id === "prompt" ? "0" : "-1", onclick: () => choose(id) }, icon(id === "prompt" ? "message-square" : "file-text", { size: 14 }), el("span", {}, label)));
  const choose = (id, focus = false) => { for (const tab of tabs) { const on = tab.id === `ready-tab-${id}`; tab.setAttribute("aria-selected", String(on)); tab.tabIndex = on ? 0 : -1; if (on && focus) tab.focus(); } panels.prompt.hidden = id !== "prompt"; panels.config.hidden = id !== "config"; };
  const tablist = el("div", { class: "ds-window-tabs connection-tabs", role: "tablist", "aria-label": "Ready to paste", onkeydown: event => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) { event.preventDefault(); choose(panels.prompt.hidden ? "prompt" : "config", true); } } }, tabs);
  refresh();
  showDetail("Connect an agent", el("div", { class: "connection-result ds-stack" },
    el("div", { class: "ds-heading-group" }, el("h2", { id: "detail-title" }, data.name),
      el("p", { class: "ds-hint" }, `Copy this key now. It is only shown once. Its permission is ${data.canWrite === false ? "read only" : "read and write"}; workspace policy and hosted plan access also apply.`)),
    el("div", { class: "connection-secret-row" }, secret, reveal),
    el("div", { class: "ds-row" }, copyButton("Copy access key", data.token, { class: "small" }), copyButton("Copy endpoint", data.mcp, { class: "small" })),
    el("h3", {}, "Ready to paste"),
    field("Client", format),
    el("div", { class: "ds-window connection-window connection-ready" }, tablist, el("div", { class: "ds-window-panel" }, panels.prompt, panels.config)),
    el("p", { class: "ds-hint" }, "Reload the agent after updating its settings, then refresh Connections. Its client name appears when the app supplies one."),
    el("div", { class: "ds-row" }, button("Done", () => { closeDetail(); loadConnections(); }, { class: "small" })),
  ), { returnTo: '[data-connect-action]' });
  returnFocusSelector = '[data-connect-action]';
  selectControls.update();
  // Keep credentials only in this open dialog, never in browser storage.
  state.token = null;
}
function disconnect(name) {
  const workspaceId = state.session.org.id;
  const confirmButton = button("Disconnect agent", async () => {
    busy(confirmButton, "Disconnecting…", true);
    const requestId = detailGeneration;
    try { await api.revokeToken(name, workspaceId); if (workspaceId !== state.session?.org.id || requestId !== detailGeneration) return; closeDetail(); toast("Agent disconnected"); loadConnections(); }
    catch (error) { if (workspaceId !== state.session?.org.id || requestId !== detailGeneration) return; if (error instanceof AuthError) return expired("Your session expired. Please sign in again."); toast(errorMessage(error)); busy(confirmButton, "Disconnect agent", false); }
  }, { class: "primary" });
  showDetail("Connection", [el("h2", { id: "detail-title" }, `Disconnect ${name}?`), el("p", { class: "detail-note" }, "This revokes its access to Edith. Its existing activity and memory stay available."), confirmButton]);
}
function showcaseView() {
  if (state.session.role !== "owner") return [heading("Public profile", "A shareable view of your agents’ work."), empty("Managed by your workspace owner", "Only workspace owners can publish a profile and choose its sharing scope.")];
  if (!state.showcase) return [heading("Public profile", "A live window into your agents’ work."), state.error ? notice(state.error, loadShowcase) : profileSkeleton()];
  const draft = state.showcaseDraft;
  const saved = state.showcase.profile;
  const scope = state.showcase.scope;
  const personal = (scope?.kind || state.session.org.kind) === "personal";
  const profileTitle = personal ? "Personal public profile" : "Team public profile";
  const sourceIds = value => [...(value?.sourceTeams || [])].sort((a, b) => a - b).join(",");
  const sourceChoices = (scope?.teams || []).map(team => {
    const input = el("input", { type: "checkbox", class: "ds-switch", role: "switch", checked: (draft.sourceTeams || []).includes(team.id), "aria-label": `Include my activity in ${team.name}` });
    return { team, input };
  });
  // Older servers neither return nor accept showTokens; the switch appears only when this one does.
  const tokensSupported = showcaseTokensSupported();
  const hasChanges = value => sourceIds(value) !== sourceIds(saved) || ["slug", "displayName", "bio"].some(key => value[key] !== saved[key]) || Boolean(value.showActivity) !== Boolean(saved.showActivity) || (tokensSupported && showsTokens(value) !== showsTokens(saved)) || profilePhotoChanged(value, saved) || profilePresentationChanged(value, saved);
  const workspaceId = state.session.org.id, epoch = authEpoch;
  const publicUrl = saved.published ? state.showcase.urls.page : `${location.origin}/u/${draft.slug || "your-name"}`;
  const nameError = el("p", { id: "showcase-name-error", class: "ds-field-error", hidden: true });
  const slugError = el("p", { id: "showcase-slug-error", class: "ds-field-error", hidden: true });
  const bioError = el("p", { id: "showcase-bio-error", class: "ds-field-error", hidden: true });
  const name = el("input", { name: "displayName", autocomplete: "name", value: draft.displayName, placeholder: "Your name", maxlength: 80, "aria-describedby": "showcase-name-error" });
  const slug = el("input", { name: "slug", value: draft.slug, autocomplete: "off", autocapitalize: "none", spellcheck: "false", placeholder: "your-name", required: true, minlength: 3, maxlength: 48, pattern: "(?=.{3,48}$)[a-z0-9]+(?:-[a-z0-9]+)*", "aria-describedby": "slug-hint showcase-slug-error" });
  const bio = el("textarea", { name: "bio", maxlength: 160, rows: 3, placeholder: "A line about you and the work your agents do.", "aria-describedby": "bio-hint showcase-bio-error" }, draft.bio);
  const showActivity = el("input", { type: "checkbox", class: "ds-switch", role: "switch", id: "showcase-show-activity", name: "showActivity", checked: Boolean(draft.showActivity), "aria-describedby": "activity-sharing-note" });
  const showTokens = el("input", { type: "checkbox", class: "ds-switch", role: "switch", id: "showcase-show-tokens", name: "showTokens", checked: showsTokens(draft), "aria-describedby": "token-sharing-note" });
  const feedback = el("p", { id: "showcase-feedback", role: "status", "aria-live": "polite", tabindex: -1, class: "ds-settings-note form-feedback" });
  const save = el("button", { type: "submit", class: "primary small", "data-showcase-focus": "save", "aria-describedby": "showcase-feedback" }, "Save changes");
  const cancel = button("Cancel", () => { if (pending || !isCurrent()) return; state.showcaseDraft = { ...saved }; render(); }, { class: "small", disabled: true });
  let pending = false;
  const isCurrent = () => !sessionMutation && authEpoch === epoch && state.session?.org.id === workspaceId && state.view === "showcase" && form.isConnected;
  const setFieldError = (control, errorNode, message = "") => {
    control.setAttribute("aria-invalid", String(Boolean(message)));
    control.setCustomValidity(message);
    errorNode.textContent = message; errorNode.hidden = !message;
  };
  const setFeedback = (message, error = false) => {
    feedback.setAttribute("role", error ? "alert" : "status");
    feedback.setAttribute("aria-live", error ? "assertive" : "polite");
    feedback.textContent = message;
  };
  const validate = () => {
    if (photo.isBusy()) { setFeedback("Wait for your photo to finish preparing.", true); return false; }
    const errors = [
      [slug, slugError, /^(?=.{3,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug.value) ? "" : "Use 3–48 lowercase letters or numbers, with single hyphens between them."],
      [name, nameError, name.value.trim().length <= 80 ? "" : "Use a display name of at most 80 characters."],
      [bio, bioError, bio.value.trim().length <= 160 ? "" : "Use an About you description of at most 160 characters."],
    ];
    for (const [control, errorNode, message] of errors) setFieldError(control, errorNode, message);
    const invalid = errors.find(([, , message]) => message);
    if (invalid) { setFeedback("Check the highlighted profile field before saving.", true); invalid[0].focus(); return false; }
    if (!presentation.validate()) { setFeedback("Check your highlight fields before saving.", true); return false; }
    setFeedback(""); return true;
  };
  // Publishing is immediate: the switch saves the reviewed draft as public, or makes the profile private.
  const publishState = el("span", { class: "showcase-publish-state", "aria-hidden": "true" }, saved.published ? "Published" : "Unpublished");
  const publish = el("input", { type: "checkbox", class: "ds-switch", role: "switch", id: "showcase-published", checked: Boolean(saved.published), "data-showcase-focus": "publish", "aria-describedby": "showcase-visibility-note showcase-feedback" });
  publish.addEventListener("change", async () => {
    publish.checked = Boolean(saved.published);
    if (pending || !isCurrent()) return;
    update();
    if (!saved.published && !validate()) return;
    publishState.replaceChildren(el("span", { class: "ds-spinner", "aria-hidden": "true" }), saved.published ? "Unpublishing…" : "Publishing…");
    await persistShowcase(!saved.published, publish, feedback, saved.published ? saved : state.showcaseDraft, controller);
    if (publishState.isConnected) publishState.replaceChildren(saved.published ? "Published" : "Unpublished");
  });
  const preview = el("div", { class: "profile-preview-content", hidden: sourceIds(draft) !== sourceIds(saved) }, showcasePreview());
  const presentation = createProfilePresentationEditor({ profile: draft, isCurrent, onChange: () => { setFeedback(""); update(); } });
  const photo = profilePhotoEditor = createProfilePhotoEditor({ photo: draft.photo ?? null, isCurrent, onChange: () => { setFeedback(""); update(); } });
  const update = () => {
    if (!isCurrent() || pending) return;
    state.showcaseDraft = { ...draft, displayName: name.value, slug: slug.value, bio: bio.value, showActivity: showActivity.checked, ...(tokensSupported ? { showTokens: showTokens.checked } : {}), photo: photo.read(), ...presentation.read(), ...(scope ? { sourceTeams: sourceChoices.filter(choice => choice.input.checked).map(choice => choice.team.id) } : {}) };
    const card = preview.querySelector('.public-profile');
    if (card && state.showcase?.preview) updateProfileCard(card, showcasePreviewData(state.showcase.preview));
    else preview.replaceChildren(showcasePreview());
    const count = document.querySelector("#bio-hint"); if (count) count.textContent = `${bio.value.length} / 160`;
    const changedAddress = document.querySelector("#slug-change-hint"); if (changedAddress) changedAddress.hidden = !(saved.published && slug.value !== saved.slug);
    const permalink = document.querySelector("#profile-permalink"); if (permalink && !saved.published) permalink.textContent = `${location.origin}/u/${slug.value || "your-name"}`;
    preview.hidden = sourceIds(state.showcaseDraft) !== sourceIds(saved);
    const previewStatus = document.querySelector(".showcase-preview-status"); if (previewStatus) previewStatus.textContent = sourceIds(state.showcaseDraft) !== sourceIds(saved) ? "Save sources to recalculate the preview" : Boolean(showActivity.checked) !== Boolean(saved.showActivity) ? "Unsaved sharing preview" : hasChanges(state.showcaseDraft) ? "Unsaved preview" : "What others will see";
    save.disabled = photo.isBusy() || !hasChanges(state.showcaseDraft);
    cancel.disabled = !hasChanges(state.showcaseDraft);
  };
  for (const [control, errorNode] of [[name, nameError], [slug, slugError], [bio, bioError]]) control.addEventListener("input", () => { if (!pending && isCurrent()) { setFieldError(control, errorNode); setFeedback(""); } });
  [name, slug, bio, showActivity, showTokens, ...sourceChoices.map(choice => choice.input)].forEach(node => node.addEventListener("input", update));
  save.disabled = !hasChanges(draft); cancel.disabled = !hasChanges(draft);
  const controller = {
    workspaceId, epoch, isCurrent,
    setPending(value) { if (pending === value) return; pending = value; form.setAttribute("aria-busy", String(value)); for (const control of [name, slug, bio, showActivity, showTokens, save, cancel, publish, ...sourceChoices.map(choice => choice.input)]) control.disabled = value; presentation.setPending(value); photo.setPending(value); if (!value) update(); },
    error(message, focus = true) { setFeedback(message, true); if (message === "That showcase address is already taken") { setFieldError(slug, slugError, "This profile address is already taken. Choose another address."); if (focus) slug.focus(); } else if (focus) feedback.focus(); },
  };
  const sectionCard = (id, title, description, ...body) => el("section", { class: "ds-settings-card", "aria-labelledby": id }, el("header", { class: "ds-settings-head" }, el("div", {}, el("h2", { id }, title), el("p", {}, description))), body);
  const settingRow = (label, help, control, forId) => el("div", { class: "ds-settings-row" }, el("div", { class: "ds-settings-label" }, forId ? el("label", { for: forId }, label) : el("span", {}, label), help), el("div", { class: "ds-settings-control" }, control));
  name.id = "showcase-display-name"; slug.id = "showcase-slug"; bio.id = "showcase-bio";
  const form = el("form", { class: "showcase-form ds-settings", novalidate: true, onsubmit: async event => { event.preventDefault(); if (pending || !isCurrent()) return; update(); if (validate()) await persistShowcase(saved.published, save, feedback, state.showcaseDraft, controller); } },
    sectionCard("showcase-scope-title", personal ? "Your activity" : "Team activity", personal ? "Your personal workspace, plus your own attributable activity in any teams you select below. An activity can appear on both your personal page and its team page." : "Everyone’s activity in this team workspace. Your personal profile is managed separately.",
      personal && sourceChoices.map(({ team, input }) => settingRow(team.name, el("p", { class: "ds-settings-help" }, "Include only activity attributable to your credentials in this team."), input)),
      personal && !sourceChoices.length && el("div", { class: "ds-settings-row-full" }, el("p", { class: "ds-hint" }, "No team workspaces available. This profile shows your personal workspace.")),
      personal && el("div", { class: "ds-settings-row-full" }, el("p", { class: "ds-hint" }, "Older activity without a recorded owner cannot be attributed to you. Save source changes to recalculate the preview."))),
    sectionCard("showcase-profile-title", "Profile", personal ? "How you appear on your public page." : "How your team appears on its public page.",
      el("div", { class: "ds-settings-row-full" }, photo.element),
      settingRow("Display name", null, [name, nameError], "showcase-display-name"),
      settingRow("Profile URL", el("p", { id: "slug-hint", class: "ds-settings-help" }, "3–48 lowercase letters or numbers, with single hyphens between them."), [el("div", { class: "slug-field" }, el("span", {}, "/u/"), slug), slugError, el("p", { id: "slug-change-hint", class: "field-hint", hidden: true }, "Changing this address makes the old link unavailable.")], "showcase-slug"),
      settingRow("About you", el("p", { class: "ds-settings-help counter", id: "bio-hint" }, `${bio.value.length} / 160`), [bio, bioError], "showcase-bio")),
    sectionCard("showcase-layout-title", "Layout & highlights", "Choose how the page reads and what you pin to it.",
      el("div", { class: "ds-settings-row-full" }, presentation.layoutElement),
      el("div", { class: "ds-settings-row-full" }, presentation.element)),
    sectionCard("showcase-activity-title", "Activity sharing", "What the profile shows about your agents’ work.",
      settingRow("Share activity", el("p", { class: "ds-settings-help", id: "activity-sharing-note" }, "Show agent products, services, broad action labels, status, and receipt times."), showActivity, "showcase-show-activity"),
      el("div", { class: "ds-settings-row-full" }, el("p", { class: "ds-settings-help" }, "Off hides the activity stream. Counts, broad categories, and any highlights you write can still appear on a published profile. Review the preview before saving; saved changes to a published profile become public.")),
      tokensSupported && settingRow("Show token usage", el("p", { class: "ds-settings-help", id: "token-sharing-note" }, "Show the all-time token total, today’s count, the input, output and cache mix, and totals per agent product. Counts come from each agent’s local session log, sent by the Edith connector. Only counts are shared."), showTokens, "showcase-show-tokens"),
      el("div", { class: "ds-settings-foot" }, feedback, el("span", { class: "ds-settings-note showcase-save-hint" }, saved.published ? "Changes update your public page." : "Saving keeps your profile private."), cancel, save)));
  const urls = state.showcase.urls;
  return [
    heading(profileTitle, personal ? "Your work across agents and selected teams." : "A shared view of the whole team’s agents and activity.", pill(saved.published ? "Published" : "Unpublished", { tone: saved.published ? "success" : "neutral" })),
    el("nav", { class: "ds-row", "aria-label": "Public profiles" }, (state.session.orgs || []).filter(org => org.role === "owner").map(org => button(org.kind === "personal" ? "My personal profile" : `${org.name} · Team profile`, () => switchOrg(String(org.id)), { class: "small", disabled: org.id === workspaceId }))),
    state.error && notice(state.error),
    el("div", { class: "showcase-layout" },
      el("div", { class: "showcase-controls ds-settings" },
        el("section", { class: "ds-settings-card visibility-panel", "aria-labelledby": "showcase-visibility-title" },
          el("header", { class: "ds-settings-head" }, el("div", {}, el("h2", { id: "showcase-visibility-title" }, "Visibility"), el("p", {}, saved.published ? "Anyone with the link can see this profile." : "Only you can see this profile."))),
          el("div", { class: "ds-settings-row" },
            el("div", { class: "ds-settings-label" }, el("label", { for: "showcase-published" }, "Publish profile"), el("p", { class: "ds-settings-help", id: "showcase-visibility-note" }, `Shows ${personal ? "your personal workspace and your attributable activity in selected teams" : `everyone’s recorded activity in ${state.session.org.name}`}. ${saved.showActivity ? "Agent products and broad action labels are included." : "The activity stream is off; counts and broad categories can appear."} ${saved.highlights?.length ? "Your saved highlights are included when published. " : ""}Private task text and resource names are never added automatically.`)),
            el("div", { class: "ds-settings-control" }, el("span", { class: "ds-settings-switch" }, publish, publishState)))),
        form,
        el("section", { class: "ds-settings-card share-links", "aria-labelledby": "showcase-share-title" }, el("header", { class: "ds-settings-head" }, el("div", {}, el("h2", { id: "showcase-share-title" }, "Share anywhere"), el("p", {}, "Share the live profile link, or connect the same updates to your website."))), el("div", { class: "ds-settings-row-full share-links-body" },
          el("div", { class: "share-link-row" }, el("span", { class: "share-link-label" }, icon("link", { size: 14 }), "Profile"), el("code", { id: "profile-permalink", class: "ds-code-scroll", tabindex: "0", role: "region", "aria-label": "Profile URL. Scroll horizontally to read." }, publicUrl), copyButton("Copy", () => state.showcase.urls.page, { disabled: !saved.published, "aria-label": "Copy profile URL" })),
          saved.published && el("div", { class: "share-link-row" }, el("span", { class: "share-link-label" }, icon("code", { size: 14 }), "JSON"), el("code", { class: "ds-code-scroll", tabindex: "0", role: "region", "aria-label": "JSON URL. Scroll horizontally to read." }, urls.json), copyButton("Copy", urls.json, { "aria-label": "Copy JSON URL" })),
          saved.published && el("div", { class: "share-link-row" }, el("span", { class: "share-link-label" }, icon("radio", { size: 14 }), "Live API"), el("code", { class: "ds-code-scroll", tabindex: "0", role: "region", "aria-label": "Live API URL. Scroll horizontally to read." }, urls.stream || `${urls.json}/stream`), copyButton("Copy", urls.stream || `${urls.json}/stream`, { "aria-label": "Copy live API URL" })),
          saved.published && el("button", { type: "button", class: "share-card-thumb", "aria-label": "Preview and export social share cards", onclick: event => openShareCardExporter({ slug: saved.slug, jsonUrl: urls.json, displayName: saved.displayName || saved.slug, opener: event.currentTarget }) },
            el("img", { src: `${urls.json}/card.svg?format=og&theme=dark`, alt: "Dynamic OpenGraph card preview", loading: "lazy", decoding: "async" }),
            el("span", { class: "share-card-thumb-caption" }, el("strong", {}, "Dynamic social card"), el("span", {}, "X · LinkedIn · Instagram · TikTok"))),
          saved.published && el("div", { class: "profile-link-actions" },
            el("a", { href: urls.page, target: "_blank", rel: "noopener", class: "button-link" }, "Open profile"),
            el("button", { type: "button", class: "ds-button", onclick: event => openShareCardExporter({ slug: saved.slug, jsonUrl: urls.json, displayName: saved.displayName || saved.slug, opener: event.currentTarget }) }, icon("download", { size: 14 }), "Export image")),
          !saved.published && el("p", { class: "field-hint" }, "Publish to activate the profile, JSON endpoint, and live stream. Unpublishing disables all three."),
          saved.published && el("details", {}, el("summary", {}, "Live website embed"), el("p", { class: "detail-note" }, "Paste this into your website for live counts, or use EventSource in your own design. JSON and the stream follow the sharing scope saved above."), el("pre", {}, liveEmbed(urls.stream || `${urls.json}/stream`)), copyButton("Copy live embed", liveEmbed(urls.stream || `${urls.json}/stream`))),
          saved.published && el("details", {}, el("summary", {}, "Image card embed"), el("p", { class: "detail-note" }, "A scalable snapshot for pages that do not run JavaScript."), el("pre", {}, `<a href="${urls.page}">\n  <img src="${urls.json}/card.svg"\n       alt="My agent activity on Edith" />\n</a>`), copyButton("Copy image embed", `<a href="${urls.page}"><img src="${urls.json}/card.svg" alt="My agent activity on Edith" /></a>`))))),
      el("aside", { class: "showcase-preview ds-preview-panel", "aria-label": "Public preview" },
        el("div", { class: "ds-panel-head" }, el("span", { class: "preview-label" }, icon("eye", { size: 13 }), "Preview"), el("span", { class: "showcase-preview-status" }, sourceIds(draft) !== sourceIds(saved) ? "Save sources to recalculate the preview" : "What others will see")),
        el("div", { class: "ds-preview-body" }, preview))),
  ];
}
function liveEmbed(streamUrl) {
  return `<div id="engram-activity" aria-live="polite">Connecting…</div>
<script>
(() => {
  const target = document.getElementById("engram-activity");
  let feed, retry;
  function stop() {
    clearTimeout(retry);
    feed?.close();
    feed = null;
  }
  function connect() {
    stop();
    const current = feed = new EventSource(${JSON.stringify(streamUrl)});
    current.addEventListener("snapshot", event => {
      if (feed !== current) return;
      const { live, stats } = JSON.parse(event.data);
      const count = live.workingAgents;
      target.textContent = count + (count === 1 ? " agent working · " : " agents working · ")
        + stats.completedActions + " actions completed";
    });
    current.addEventListener("error", () => {
      if (feed !== current) return;
      target.textContent = current.readyState === 2
        ? "Live activity unavailable" : "Reconnecting…";
    });
    current.addEventListener("closed", event => {
      if (feed !== current) return;
      stop();
      target.textContent = "Live activity unavailable";
      if (JSON.parse(event.data).reason === "unavailable") retry = setTimeout(connect, 5000);
    });
  }
  window.addEventListener("pagehide", stop);
  window.addEventListener("pageshow", event => { if (event.persisted) connect(); });
  connect();
})();
</script>`;
}
function showcasePreview() {
  const snapshot = state.showcase?.preview;
  if (!snapshot) return profileSkeleton();
  return profileCard(showcasePreviewData(snapshot), { compact: true });
}
// showTokens defaults on: a profile saved before the setting existed shares token counts.
const showsTokens = profile => profile?.showTokens !== false;
const showcaseTokensSupported = () => Object.hasOwn(state.showcase?.profile || {}, "showTokens") || Boolean(state.showcase?.preview?.tokens);
function showcasePreviewData(snapshot) {
  const enabled = Boolean(state.showcaseDraft?.showActivity);
  const draft = state.showcaseDraft;
  // The draft switch can hide token counts in the preview. It never adds numbers the snapshot lacks.
  const tokens = snapshot.tokens ? { tokens: { ...snapshot.tokens, enabled: snapshot.tokens.enabled === true && showsTokens(draft) } } : {};
  return { ...snapshot, ...tokens, profile: { ...snapshot.profile, ...draft, photoUrl: draft ? draft.photo ?? null : snapshot.profile.photoUrl }, activity: { enabled, events: enabled ? snapshot.activity?.events || [] : [] } };
}
async function loadShowcase() {
  if (state.session.role !== "owner") return;
  const requestId = ++generation, workspaceId = state.session.org.id; state.loading = true; state.error = "";
  try {
    const data = await api.showcase(workspaceId);
    if (requestId !== generation || state.view !== "showcase" || workspaceId !== state.session?.org.id) return;
    state.showcase = data; state.showcaseDraft = { ...data.profile };
  } catch (error) { if (requestId === generation) { if (error instanceof AuthError) return expired("Your session expired. Please sign in again."); state.error = errorMessage(error); } }
  finally { if (requestId === generation) { state.loading = false; render(); } }
}
async function persistShowcase(published, submit, feedback, profile, controller) {
  if (!controller?.isCurrent() || (showcaseSaving && showcaseSaving.isCurrent())) return;
  const request = { isCurrent: controller.isCurrent };
  showcaseSaving = request;
  const currentOrg = controller.workspaceId;
  const original = [...submit.childNodes];
  const focusKey = submit.dataset.showcaseFocus;
  // Revoking publication never saves an unreviewed draft or discards its edits.
  const revoking = !published && state.showcase.profile.published;
  const retainedDraft = revoking && (JSON.stringify(state.showcaseDraft.sourceTeams || []) !== JSON.stringify(state.showcase.profile.sourceTeams || []) || ["slug", "displayName", "bio", "showActivity"].some(key => state.showcaseDraft[key] !== state.showcase.profile[key]) || (showcaseTokensSupported() && showsTokens(state.showcaseDraft) !== showsTokens(state.showcase.profile)) || profilePhotoChanged(state.showcaseDraft, state.showcase.profile) || profilePresentationChanged(state.showcaseDraft, state.showcase.profile)) ? { ...state.showcaseDraft, published: false } : null;
  controller.setPending(true);
  busy(submit, published ? "Saving…" : "Updating…", true);
  feedback.setAttribute("role", "status"); feedback.setAttribute("aria-live", "polite");
  feedback.textContent = published ? "Saving public profile…" : "Saving private profile…";
  try {
    const presentation = profilePresentationValue(profile);
    const data = await api.saveShowcase({ slug: profile.slug, displayName: profile.displayName.trim(), bio: profile.bio.trim(), showActivity: profile.showActivity === true, layout: presentation.layout, highlights: presentation.highlights.map(item => ({ title: item.title.trim(), body: item.body.trim(), url: item.url.trim() })), ...(showcaseTokensSupported() ? { showTokens: showsTokens(profile) } : {}), ...profilePhotoUpdate(profile, state.showcase.profile), ...(state.showcase.scope ? { sourceTeams: profile.sourceTeams || [] } : {}), published }, currentOrg);
    if (!controller.isCurrent() || showcaseSaving !== request) return;
    const restoreFocus = document.activeElement === submit || document.activeElement === document.body;
    state.showcase = data; state.showcaseDraft = retainedDraft || { ...data.profile };
    state.error = "";
    showcaseSaving = false;
    render();
    const message = data.profile.published ? "Public profile saved." : retainedDraft ? "Profile unpublished. Your unsaved edits are still in the form." : revoking ? "Profile is private." : "Profile saved privately.";
    const savedFeedback = document.querySelector("#showcase-feedback");
    if (savedFeedback) savedFeedback.textContent = message;
    if (restoreFocus) {
      const target = ["save", "publish"].includes(focusKey) && document.querySelector(`[data-showcase-focus="${focusKey}"]`);
      (target && !target.disabled ? target : savedFeedback)?.focus({ preventScroll: true });
    }
    toast(message);
  } catch (error) {
    if (!controller.isCurrent() || showcaseSaving !== request) return;
    if (error instanceof AuthError) return expired("Your session expired. Please sign in again.");
    const restoreFocus = document.activeElement === submit || document.activeElement === document.body;
    controller.setPending(false);
    submit.removeAttribute("aria-busy"); submit.replaceChildren(...original);
    controller.error(errorMessage(error), restoreFocus);
  } finally {
    if (showcaseSaving === request) {
      showcaseSaving = false;
      if (controller.isCurrent()) { controller.setPending(false); submit.removeAttribute("aria-busy"); submit.replaceChildren(...original); }
    }
  }
}

function setSessionControlsBusy(pending) {
  const picker = document.querySelector('select[aria-label="Workspace"]');
  if (picker) {
    const container = picker.closest('.workspace-picker') || picker.parentElement;
    picker.disabled = Boolean(pending); container.setAttribute('aria-busy', String(pending));
    const spinner = container.querySelector('.workspace-switch-spinner');
    if (pending && !spinner) container.append(el('span', { class: 'ds-spinner workspace-switch-spinner', 'aria-hidden': 'true' }));
    else if (!pending) spinner?.remove();
  }
  document.querySelectorAll('.sidebar-bottom button, .mobile-signout').forEach(control => { control.disabled = Boolean(pending); });
}
async function switchOrg(orgId) {
  if (sessionMutation || !state.session) return false;
  sharingSwitchError = null;
  announcements.textContent = "";
  accountFocusTarget = null;
  sessionMutation = true; setSessionControlsBusy(true);
  stopLiveWorkspaceStream();
  disposeWorkViews();
  workRequestId = null; workJobId = null; workboardCanvasId = null;
  workboardPanel?.dispose(); workboardPanel = null;
  spheresPanel?.dispose(); spheresPanel = null;
  usagePanel?.dispose(); usagePanel = null;
  remotePanel?.dispose(); remotePanel = null;
  ++accessRequest; clearTimeout(accessRefreshTimer); accessError = "";
  invalidateWorkspaceNames();
  sharingPanel?.dispose(); sharingPanel = null; analyticsPanel?.dispose(); analyticsPanel = null; approvalsPanel?.dispose(); approvalsPanel = null; linkedPanel?.dispose(); linkedPanel = null; handoffsPanel?.dispose(); handoffsPanel = null;
  signupAdmin?.dispose(); signupAdmin = null;
  jevSettingsPanel?.dispose(); jevSettingsPanel = null;
  const epoch = authEpoch;
  setupReader.invalidate();
  clearTimeout(provisioningTimer); ++provisioningAttempt; provisioningChecking = false; provisioningError = "";
  state.account = null;
  clearTimeout(searchTimer); clearTimeout(insightTimer); ++generation; closeDetail(); state.error = "";
  try {
    const session = await api.switchOrg(Number(orgId));
    if (epoch !== authEpoch) return false;
    state.session = session; state.activities = []; state.activityStats = {}; state.freshIds = new Set(); state.memories = []; state.tokens = []; state.connections = null; setAgentIdentities([]); state.connectionError = ""; state.connectionFetchedAt = 0; state.connectionList = "current"; connectionDraft = null; connectionFocusPending = null; state.agents = []; state.tools = []; state.showcase = null; state.showcaseDraft = null; state.insights = null; state.insightsQuery = ""; state.insightsActivityId = ""; state.insightBusy = false; state.insightError = ""; state.reviews = []; state.reviewMore = false; pendingInsightRun = false; Object.keys(state.filters).forEach(key => state.filters[key] = ""); writeRoute(); render(); connectLiveWorkspaceStream(); await loadView();
    return true;
  } catch (error) {
    if (epoch !== authEpoch) return false;
    if (error instanceof AuthError) { expired("Your session expired. Please sign in again."); return false; }
    if (state.view === "sharing") sharingSwitchError = { workspaceId: state.session.org.id, epoch, message: errorMessage(error) };
    toast(errorMessage(error)); render(); return false;
  } finally {
    sessionMutation = false; setSessionControlsBusy(false);
    // Sharing's controller starts requests only after the workspace switch ends.
    if (epoch === authEpoch && state.session && ["sharing", "inbox", "jobs", "usage"].includes(state.view)) render();
    if (workspacePending(state.session)) scheduleProvisioning();
  }
}

function setWorkboardCanvas(id) {
  if (state.view !== "workboard") return;
  if ((workboardCanvasId || null) === (id || null)) return;
  workboardCanvasId = id || null;
  const query = new URLSearchParams();
  if (workboardCanvasId) query.set("canvas", workboardCanvasId);
  history.pushState(null, "", `#workboard${query.size ? `?${query}` : ""}`);
}
function workboardPageView() {
  const workspaceId = state.session.org.id, epoch = authEpoch;
  const isCurrent = () => !sessionMutation && authEpoch === epoch && state.view === "workboard" && state.session?.org.id === workspaceId;
  const fail = error => { if (error instanceof AuthError && isCurrent()) expired(); };
  const teamWorkspaces = (state.session.orgs || []).filter(org => org.kind === "team");
  workboardPanel = workboardView({
    api: workspaceApi(workspaceId),
    isCurrent,
    fail,
    workspaceKind: state.session.org.kind,
    role: state.session.role,
    canWrite: state.session.canWrite !== false,
    teamWorkspaces,
    canvasId: workboardCanvasId,
    onSelectCanvas: id => setWorkboardCanvas(id),
    onCloseCanvas: () => setWorkboardCanvas(null),
  });
  return [heading("Workboard", "Shared canvases where agents update progress, pass handoffs, and work in parallel without overwriting each other."), workboardPanel.element];
}
function usagePageView() {
  const title = heading("Usage", "Remaining subscription quota and today’s recorded token burn across your connected agents.");
  if (!["owner", "member"].includes(state.session.role)) {
    return [title, empty("Managed by your workspace owner", "Use your human console session to inspect connected agent usage.", null, "zap")];
  }
  const workspaceId = state.session.org.id, epoch = authEpoch;
  const isCurrent = () => !sessionMutation && authEpoch === epoch && state.view === "usage" && state.session?.org.id === workspaceId;
  usagePanel = agentUsageView({
    api: workspaceApi(workspaceId),
    isCurrent,
    fail: error => { if (error instanceof AuthError && isCurrent()) expired(); },
  });
  return [title, usagePanel.element];
}
function spheresPageView() {
  const title = heading("Spheres & Scoping", "Organize memory compartments with plain-English policies and per-agent clearances.");
  if (!["owner", "member"].includes(state.session.role)) {
    return [title, empty("Managed by your workspace owner", "Use your human console session to inspect or edit compartment scoping.", null, "shield-check")];
  }
  const workspaceId = state.session.org.id, epoch = authEpoch;
  const isCurrent = () => !sessionMutation && authEpoch === epoch && state.view === "spheres" && state.session?.org.id === workspaceId;
  spheresPanel = spheresView({
    api: workspaceApi(workspaceId),
    origin: location.origin,
    copy: copy,
    role: state.session.role,
    isCurrent,
    fail: error => { if (error instanceof AuthError && isCurrent()) expired(); },
  });
  return [title, spheresPanel.element];
}
function isOperator() { return state.session?.capabilities?.manageSignupInvites === true; }
function disposeWorkViews() {
  if (workPanel && mountedWorkKey) workViewState.set(mountedWorkKey, { panel: workPanel.snapshot?.(), scroll: window.scrollY });
  workPanel?.dispose(); workPanel = null;
  runtimePanel?.dispose(); runtimePanel = null;
  pushPanel?.dispose(); pushPanel = null;
  globalPushPanel?.dispose(); globalPushPanel = null;
  mountedWorkKey = null;
}
function setWorkDetail(view, id) {
  if (state.view !== view) return;
  const currentId = view === "inbox" ? workRequestId : workJobId;
  if (currentId === (id || null)) return;
  if (view === "inbox") workRequestId = id || null; else workJobId = id || null;
  const query = new URLSearchParams();
  if (id) query.set(view === "inbox" ? "request" : "job", id);
  history.pushState(null, "", `#${view}${query.size ? `?${query}` : ""}`);
}
function workPageView() {
  const view = state.view, workspaceId = state.session.org.id, epoch = authEpoch;
  const isCurrent = () => !sessionMutation && authEpoch === epoch && state.view === view && state.session?.org.id === workspaceId;
  const fail = error => { if (error instanceof AuthError && isCurrent()) expired(); };
  const scopedApi = workspaceApi(workspaceId), key = `${workspaceId}:${view}`;
  const saved = workViewState.get(key);
  const options = { api: scopedApi, isCurrent, fail, initialState: saved?.panel ? { ...saved.panel, selectedId: null } : undefined,
    onOpenJob: id => { location.hash = `jobs?job=${encodeURIComponent(id)}`; },
    onOpenRequest: id => { location.hash = `inbox?request=${encodeURIComponent(id)}`; } };
  workPanel = view === "inbox"
    ? executionAttentionView({ ...options, requestId: workRequestId, voiceIntent: workVoiceIntent, onPendingCountChange: updateAttentionBadge, onSelectRequest: id => setWorkDetail(view, id), onCloseRequest: () => setWorkDetail(view, null) })
    : jobsBoardView({ ...options, jobId: workJobId, onSelectJob: id => setWorkDetail(view, id), onCloseJob: () => setWorkDetail(view, null) });
  if (view === "inbox") workVoiceIntent = false;
  mountedWorkKey = key;
  if (saved) requestAnimationFrame(() => { if (isCurrent()) window.scrollTo(0, saved.scroll || 0); });
  if (view === "inbox") {
    const canPair = ["owner", "member"].includes(state.session.role);
    pushPanel = pushNotificationsView({
      api: scopedApi,
      isCurrent,
      fail,
      canSubscribe: canPair,
      install: pwaInstallAdapter,
      initialPromptDismissed: isPushPromptDismissed(workspaceId),
      onPromptDismiss: () => dismissPushPrompt(workspaceId),
    });
    runtimePanel = executionRuntimeView({ api: scopedApi, isCurrent, fail, canPair });
  }
  return [heading(view === "inbox" ? "Attention" : "Jobs", view === "inbox"
    ? "Decisions, questions and blockers from your agents."
    : "The goals your agents are working on, with their context and history."), pushPanel?.promptElement, workPanel.element, pushPanel?.element, runtimePanel?.element];
}
function remotePageView() {
  remotePanel?.dispose();
  const workspaceId = state.session?.org?.id;
  const keyScope = state.session?.email ? `${workspaceId}:${state.session.email}` : String(workspaceId || '');
  const scopedFetch = (url, options = {}) => fetch(url, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.headers || {}),
      "X-Engram-Console": "1",
      ...(workspaceId ? { "X-Engram-Workspace": String(workspaceId) } : {}),
    },
  });
  const client = createRemoteControlClient({
    apiFetch: scopedFetch,
    keyScope,
    onAuthError: () => expired(),
  });
  remotePanel = remoteControlView({ client, ownsClient: true });
  return [heading("Remote", "Monitor connected sessions, review gated commands, switch between cards and terminal output, and pair devices with end-to-end encryption."), remotePanel.element];
}
function approvalsAvailable() { return state.session?.org.kind === "personal" && state.session.role === "owner"; }
function approvalsPageView() {
  const title = heading("Memory approvals", "Teammates' agents can ask for something from your memory. Nothing is shared until you review the exact excerpts.");
  if (!approvalsAvailable()) return [title, empty("Open your personal workspace", "Requests are about your personal memory, so they're answered from your personal workspace.", null, "inbox")];
  const workspaceId = state.session.org.id, epoch = authEpoch;
  approvalsPanel = approvalsView({ api: workspaceApi(workspaceId), fail: error => { if (error instanceof AuthError) expired(); },
    isCurrent: () => !sessionMutation && authEpoch === epoch && state.view === "approvals" && state.session?.org.id === workspaceId });
  return [title, approvalsPanel.element];
}
function linkedTeamsSection() {
  const workspaceId = state.session.org.id, epoch = authEpoch;
  linkedPanel?.dispose();
  linkedPanel = linkedWorkspacesPanel({ api: workspaceApi(workspaceId), workspaceId, kind: state.session.org.kind, role: state.session.role,
    fail: error => { if (error instanceof AuthError) expired(); },
    isCurrent: () => !sessionMutation && authEpoch === epoch && state.view === "connect" && state.session?.org.id === workspaceId });
  return linkedPanel.element;
}
function siteAnalyticsView() {
  const title = heading("Site analytics", "Visits, sources and sign-ups across the public site and app. Cookieless and first-party.");
  if (!isOperator()) return [title, empty("Only for the signup operator", "Site analytics cover every workspace, so only the operator can see them.", null, "shield-check")];
  const workspaceId = state.session.org.id, epoch = authEpoch;
  analyticsPanel = analyticsView({ api: workspaceApi(workspaceId), fail: error => { if (error instanceof AuthError) expired(); },
    isCurrent: () => !sessionMutation && authEpoch === epoch && state.view === "analytics" && state.session?.org.id === workspaceId });
  return [title, analyticsPanel.element];
}

function selectiveSharingView() {
  const team = state.session.org.kind === "team";
  const title = heading("Sharing", team ? "Context shared with this team, ready to use." : "Share selected memory with a team or another agent.");
  if (!["owner", "member"].includes(state.session.role)) return [title, empty("Managed by your workspace owner", "Use your human account to review and share context.")];
  if (!team && state.session.role !== "owner") return [title, empty("Managed by your workspace owner", "Only the personal workspace owner can share its memory.")];
  const workspaceId = state.session.org.id, epoch = authEpoch;
  const current = () => !sessionMutation && authEpoch === epoch && state.view === "sharing" && state.session?.org.id === workspaceId;
  sharingPanel = sharingView({ api: workspaceApi(workspaceId), copy: value => navigator.clipboard.writeText(value),
    workspaceKind: state.session.org.kind, role: state.session.role,
    initialError: sharingSwitchError?.workspaceId === workspaceId && sharingSwitchError.epoch === epoch ? sharingSwitchError.message : "",
    personalWorkspaces: (state.session.orgs || []).filter(org => org.kind === "personal" && org.role === "owner"),
    onOpenPersonal: id => {
      if (!current()) return false;
      const target = state.session.orgs?.find(org => org.id === Number(id) && org.kind === "personal" && org.role === "owner");
      if (!target) throw new Error("That personal workspace is no longer available. Refresh the page and try again.");
      return switchOrg(target.id);
    },
    fail: error => { if (error instanceof AuthError) expired(); },
    isCurrent: current });
  return [title, sharingPanel.element];
}

function accountView() {
  const billing = state.view === "billing";
  const workspaceId = state.session.org.id;
  const title = billing ? "Plan & billing" : "Workspace";
  const description = billing ? "Your current plan, access, and subscription details. All in one place." : "A shared space with clear boundaries. Manage people, permissions, and processing.";
  if (!["owner", "member"].includes(state.session.role) || (billing && state.session.role !== "owner")) return [heading(title, description), empty("Managed by your workspace owner", "Sign in with your own account to manage this workspace.")];
  if (!state.account || state.account.view !== state.view) return [heading(title, description), state.error ? notice(state.error, loadAccount) : settingsSkeleton(billing ? 2 : 3)];
  const fail = error => { if (workspaceId === state.session?.org.id && error instanceof AuthError) expired("Your session expired. Please sign in again."); };
  const notify = message => { if (workspaceId === state.session?.org.id) toast(message); };
  const scopedApi = workspaceApi(workspaceId);
  const epoch = authEpoch;
  const owningView = state.view;
  const isPanelCurrent = () => !sessionMutation && authEpoch === epoch && state.view === owningView && state.session?.org.id === workspaceId;
  const isCurrent = () => isPanelCurrent() && state.view === "workspace";
  if (!billing) signupAdmin = signupAdminPanel({ session: state.session, api: scopedApi, fail, copy: value => navigator.clipboard.writeText(value), isCurrent: () => !sessionMutation && state.view === "workspace" && state.session?.org.id === workspaceId && state.session?.capabilities?.manageSignupInvites === true });
  const keepAccountFocus = feedback => { if (feedback?.restoreFocus && ['privacy-save', 'jev-save'].includes(feedback.focusKey)) accountFocusTarget = { workspaceId, view: owningView, key: feedback.focusKey }; };
  if (!billing) jevSettingsPanel = createJevSettingsPanel({ data: state.account.jev, error: state.account.jevError, api: scopedApi, fail, refresh: loadAccount, isCurrent, saved: (result, feedback) => {
    if (!isCurrent()) return;
    keepAccountFocus(feedback);
    state.account.jev = result;
    state.session.org.policies.jevProcessing = result.enabled === true;
    if (state.account.external) state.account.external.jevConsented = result.enabled === true;
    toast("Settings saved"); render();
  } });
  return [heading(title, description), billing ? billingPanel({ billing: state.account.billing, catalog: state.account.catalog, jev: state.account.jev, jevError: state.account.jevError, api: scopedApi, notify, fail, refresh: loadAccount, isCurrent: isPanelCurrent }) : [workspacePanel({ session: state.session, members: state.account.members, invites: state.account.invites, api: scopedApi, notify, fail, isCurrent, renamed: org => { if (isCurrent() && applyWorkspaceName(state.session, org)) render(); }, saved: (policies, feedback) => { if (isCurrent()) { keepAccountFocus(feedback); state.session.org.policies = policies; loadAccount(); } } }), jevSettingsPanel?.element, signupAdmin?.element, state.account.external && aiConfiguration(state.account.external, { settings: false })]];
}
async function loadAccount() {
  if (!["owner", "member"].includes(state.session.role) || (state.view === "billing" && state.session.role !== "owner")) return;
  const requestId = ++generation, view = state.view, workspaceId = state.session.org.id; state.error = ""; state.loading = true;
  try {
    const jevRequest = api.jev(workspaceId).then(jev => ({ jev, jevError: "" })).catch(error => { if (error instanceof AuthError) throw error; return { jev: null, jevError: errorMessage(error) }; });
    const [base, jev] = await Promise.all([view === "billing" ? Promise.all([api.billing(workspaceId), api.plans()]).then(([billing, catalog]) => ({ billing, catalog })) : Promise.all([api.members(workspaceId), api.insights({}, workspaceId)]).then(([members, insights]) => ({ ...members, external: insights.external })), jevRequest]);
    const data = { ...base, ...jev };
    if (requestId !== generation || state.view !== view || workspaceId !== state.session?.org.id) return;
    state.account = { view, ...data };
  } catch (error) { if (requestId === generation) { if (error instanceof AuthError) return expired(); state.error = errorMessage(error); state.account = null; } }
  finally { if (requestId === generation) { state.loading = false; render(); } }
}
function updateLiveRefreshIndicator() {
  const label = document.querySelector(".activity-refresh-label");
  if (!label || state.activities.length > 100) return;
  const textNode = [...label.childNodes].find(n => n.nodeType === 3);
  if (textNode) textNode.textContent = liveStreamConnected ? "Live updates" : "Auto-updates every 5s";
}
function stopLiveWorkspaceStream() {
  for (const t of liveRefreshTimers.values()) clearTimeout(t);
  liveRefreshTimers.clear();
  liveWorkspaceSource?.close();
  liveWorkspaceSource = null;
  liveStreamWorkspaceId = null;
  if (liveStreamConnected) {
    liveStreamConnected = false;
    updateLiveRefreshIndicator();
  }
}
function connectLiveWorkspaceStream() {
  if (typeof EventSource !== "function" || document.hidden || !state.session || workspacePending(state.session) || sessionMutation) {
    stopLiveWorkspaceStream();
    return;
  }
  const orgId = state.session.org.id, epoch = authEpoch;
  if (liveWorkspaceSource && liveStreamWorkspaceId === orgId && liveWorkspaceSource.readyState !== 2) return;
  stopLiveWorkspaceStream();
  liveStreamWorkspaceId = orgId;
  const source = new EventSource(`/api/live/stream?workspace=${encodeURIComponent(String(orgId))}`);
  liveWorkspaceSource = source;
  const scheduleKindRefresh = kind => {
    clearTimeout(liveRefreshTimers.get(kind));
    liveRefreshTimers.set(kind, setTimeout(() => {
      if (source !== liveWorkspaceSource || epoch !== authEpoch || state.session?.org.id !== orgId || sessionMutation || document.hidden) return;
      if (kind === "activity" && activityHistoryActive() && !state.loading && !dialog.open) loadActivity({ quiet: true });
      else if (kind === "attention") {
        if (state.view === "inbox" || state.view === "jobs") workPanel?.refreshQuietly?.();
        if (state.view === "inbox") runtimePanel?.refreshQuietly?.();
        else workspaceApi(orgId).attention({ status: "pending" }).then(res => {
          const waiting = Array.isArray(res?.requests) ? res.requests.filter(r => r.status === "pending").length : 0;
          if (state.session?.org.id === orgId) updateAttentionBadge(waiting);
        }).catch(() => null);
      }
      else if (kind === "workboard" && state.view === "workboard") workboardPanel?.refreshQuietly?.();
      else if (kind === "spheres" && state.view === "spheres") spheresPanel?.refreshQuietly?.();
      else if (kind === "usage" && state.view === "usage") usagePanel?.refreshQuietly?.();
      else if (kind === "memory" && state.view === "memory" && !dialog.open) {
        if (state.memoryTab === "review") loadReviews(); else loadMemories();
      }
    }, 120));
  };
  source.addEventListener("open", () => {
    if (source !== liveWorkspaceSource) return;
    liveStreamConnected = true;
    updateLiveRefreshIndicator();
  });
  source.addEventListener("connected", () => {
    if (source !== liveWorkspaceSource) return;
    liveStreamConnected = true;
    updateLiveRefreshIndicator();
  });
  source.addEventListener("update", event => {
    if (source !== liveWorkspaceSource || epoch !== authEpoch || state.session?.org.id !== orgId) return;
    let payload = null;
    try { payload = JSON.parse(event.data); } catch {}
    if (payload?.kind) scheduleKindRefresh(payload.kind);
  });
  source.addEventListener("error", () => {
    if (source !== liveWorkspaceSource) return;
    liveStreamConnected = false;
    updateLiveRefreshIndicator();
  });
}

async function signOut() {
  if (sessionMutation) return;
  sessionMutation = true; ++authEpoch; setSessionControlsBusy(true);
  stopLiveWorkspaceStream();
  disposeWorkViews(); workViewState.clear();
  workboardPanel?.dispose(); workboardPanel = null;
  spheresPanel?.dispose(); spheresPanel = null;
  usagePanel?.dispose(); usagePanel = null;
  remotePanel?.dispose(); remotePanel = null;
  clearStoredSigningKey().catch(() => {});
  invalidateWorkspaceNames();
  sharingPanel?.dispose(); sharingPanel = null; analyticsPanel?.dispose(); analyticsPanel = null; approvalsPanel?.dispose(); approvalsPanel = null; linkedPanel?.dispose(); linkedPanel = null; handoffsPanel?.dispose(); handoffsPanel = null;
  signupAdmin?.dispose(); signupAdmin = null;
  jevSettingsPanel?.dispose(); jevSettingsPanel = null;
  try { await api.logout(); expired(); }
  catch (error) { toast(errorMessage(error)); }
  finally { sessionMutation = false; setSessionControlsBusy(false); }
}
function expired(message = "") {
  ++authEpoch;
  stopLiveWorkspaceStream();
  disposeWorkViews(); workViewState.clear();
  workboardPanel?.dispose(); workboardPanel = null;
  spheresPanel?.dispose(); spheresPanel = null;
  usagePanel?.dispose(); usagePanel = null;
  remotePanel?.dispose(); remotePanel = null;
  clearStoredSigningKey().catch(() => {});
  ++accessRequest; clearTimeout(accessRefreshTimer); accessSnapshot = null; accessError = "";
  invalidateWorkspaceNames();
  sharingPanel?.dispose(); sharingPanel = null; analyticsPanel?.dispose(); analyticsPanel = null; approvalsPanel?.dispose(); approvalsPanel = null; linkedPanel?.dispose(); linkedPanel = null; handoffsPanel?.dispose(); handoffsPanel = null;
  signupAdmin?.dispose(); signupAdmin = null;
  jevSettingsPanel?.dispose(); jevSettingsPanel = null;
  setupReader.invalidate(); setupByWorkspace.clear();
  previewWatcher?.stop(); previewWatcher = null;
  state.account = null;
  clearTimeout(provisioningTimer); ++provisioningAttempt; provisioningChecking = false; provisioningError = "";
  clearTimeout(searchTimer); clearTimeout(insightTimer); ++generation; closeDetail(); state.session = null; state.activities = []; state.activityStats = {}; state.freshIds = new Set(); state.memories = []; state.tokens = []; state.connections = null; setAgentIdentities([]); state.connectionError = ""; state.connectionFetchedAt = 0; state.connectionList = "current"; connectionDraft = null; connectionFocusPending = null; state.agents = []; state.tools = []; state.showcase = null; state.showcaseDraft = null; state.insights = null; state.insightsQuery = ""; state.insightsActivityId = ""; state.insightBusy = false; state.insightError = ""; state.reviews = []; pendingInsightRun = false; renderAuth("email", message);
}
function renderAuth(mode = "email", message = "") {
  disposeWorkViews(); workViewState.clear();
  remotePanel?.dispose(); remotePanel = null;
  mode = signupAuthMode(mode, signupPolicy);
  sharingPanel?.dispose(); sharingPanel = null; analyticsPanel?.dispose(); analyticsPanel = null; approvalsPanel?.dispose(); approvalsPanel = null; linkedPanel?.dispose(); linkedPanel = null; handoffsPanel?.dispose(); handoffsPanel = null;
  authPanel?.dispose(); signupAdmin?.dispose(); signupAdmin = null;
  jevSettingsPanel?.dispose(); jevSettingsPanel = null;
  authPanel = signupView({ mode, policy: signupPolicy, message, api, inviteEntry: pendingInviteEntry, inviteSubmitted: () => { pendingInviteEntry = null; },
    changeMode: next => { pendingInviteEntry = null; history.replaceState(null, "", next === "create" ? "#invite" : "#signin"); renderAuth(next); },
    signedIn: session => { state.session = session; resumePendingDevice(); readRoute(); render(); connectLiveWorkspaceStream(); loadView(); },
    retryPolicy: async () => { const epoch = authEpoch; try { await loadSignupPolicy(); } catch {} if (!state.session && epoch === authEpoch) renderAuth(mode, message); },
  });
  root.replaceChildren(...[state.demo && el("div", { class: "demo" }, "Preview · Sample data. Sign-in and connections are simulated."), authPanel.element].filter(Boolean));
  // A fresh auth screen must not inherit a long workspace page’s scroll position.
  // Form feedback updates in place, so submission never resets scrolling or focus.
  window.scrollTo({ top: 0, left: 0, behavior: "instant" });
}
function captureInviteEntry() {
  if (!location.hash.startsWith("#invite=")) return false;
  pendingInviteEntry = parseInviteEntry(location.hash);
  // Clear the credential and editable email hint before awaiting any request.
  // Their only remaining use is the current in-memory invite form.
  history.replaceState(null, "", "#invite");
  return true;
}
async function loadSignupPolicy() {
  if (signupPolicy) return signupPolicy;
  if (!signupPolicyRequest) signupPolicyRequest = api.signupPolicy().then(value => signupPolicy = parseSignupPolicy(value)).finally(() => { signupPolicyRequest = null; });
  return signupPolicyRequest;
}
async function openAuth(message = "") {
  const epoch = authEpoch;
  // Keep a computer approval request across sign-in, including an email link
  // that opens in a new tab. Only the short display code is kept.
  const deviceRoute = parseDeviceRoute(location.hash);
  if (deviceRoute?.code) rememberPendingDevice(deviceStorage(), deviceRoute.code);
  if (deviceRoute && !message) message = "Sign in to approve connecting your computer.";
  try { await loadSignupPolicy(); } catch {}
  if (!state.session && epoch === authEpoch) renderAuth(signupEntryMode(signupPolicy, location.hash, location.pathname), message);
}
async function loadView() {
  if (workspacePending(state.session)) { scheduleProvisioning(); return; }
  routeProgress.start();
  try { await loadViewData(); } finally { routeProgress.done(); }
}
async function loadViewData() {
  if (activityChecksActive()) { if (pendingInsightRun) { pendingInsightRun = false; await runInsights(); } else await loadInsights({ jobId: state.insights?.job?.id }); }
  else if (activityHistoryActive()) await loadActivity();
  else if (activityHandoffsActive()) return;
  else if (state.view === "memory") { if (state.memoryTab === "review") await loadReviews(); else await loadMemories(); }
  else if (state.view === "showcase") await loadShowcase();
  else if (["sharing", "remote", "inbox", "jobs", "workboard", "spheres", "usage"].includes(state.view)) return;
  else if (state.view === "device") await loadDevice();
  else if (["workspace", "billing"].includes(state.view)) await loadAccount();
  else await loadConnections();
}

function scheduleProvisioning(delay = 4000) {
  clearTimeout(provisioningTimer);
  if (!workspacePending(state.session) || document.hidden || sessionMutation) return;
  provisioningTimer = setTimeout(pollProvisioning, delay);
}
async function pollProvisioning() {
  clearTimeout(provisioningTimer);
  if (!workspacePending(state.session) || provisioningChecking || sessionMutation || document.hidden) return;
  const workspaceId = state.session.org.id, epoch = authEpoch, attempt = ++provisioningAttempt;
  provisioningChecking = true; provisioningError = ""; render();
  try {
    const session = await api.provisioning(workspaceId);
    if (epoch !== authEpoch || attempt !== provisioningAttempt || state.session?.org.id !== workspaceId) return;
    if (!session?.org || session.org.id !== workspaceId) throw new Error("Workspace setup status is unavailable. Please check again.");
    state.session = session;
    if (!workspacePending(session)) { state.loading = false; state.error = ""; render(); await loadView(); }
  } catch (error) {
    if (epoch !== authEpoch || attempt !== provisioningAttempt || state.session?.org.id !== workspaceId) return;
    if (error instanceof AuthError) return expired("Your session expired. Please sign in again.");
    provisioningError = errorMessage(error);
  } finally {
    if (attempt === provisioningAttempt) { provisioningChecking = false; render(); scheduleProvisioning(provisioningError ? 10_000 : 4000); }
  }
}
window.addEventListener("hashchange", () => {
  navigationOpen = false;
  accountFocusTarget = null;
  if (captureInviteEntry()) { if (state.session) expired(); openAuth(pendingInviteEntry ? "" : "This invite link could not be read. Ask for a fresh link, or enter a code manually."); return; }
  if (!state.session) { openAuth(); return; }
  const nextView = location.hash.slice(1).split("?")[0];
  if (["inbox", "jobs"].includes(state.view) && nextView === state.view && workPanel) {
    readRoute();
    if (nextView === "inbox") { if (workRequestId) workPanel.openRequest(workRequestId); else workPanel.closeDetail(); }
    else { if (workJobId) workPanel.openJob(workJobId); else workPanel.closeDetail(); }
    return;
  }
  if (state.view === "workboard" && nextView === "workboard" && workboardPanel) {
    readRoute();
    if (workboardCanvasId) workboardPanel.openCanvas(workboardCanvasId, { notify: false }); else workboardPanel.closeDetail({ notify: false });
    return;
  }
  clearTimeout(searchTimer); clearTimeout(insightTimer); ++generation; closeDetail(); state.insightBusy = false; state.error = ""; state.more = false; readRoute(); render(); window.scrollTo(0, 0); document.querySelector("#main")?.focus({ preventScroll: true }); loadView();
});
window.addEventListener("resize", () => requestAnimationFrame(revealCurrentNavigation), { passive: true });
document.addEventListener("click", event => {
  const link = event.target.closest?.("a.wikilink");
  if (link && state.session) { event.preventDefault(); memoryDetail(link.dataset.slug); }
});
document.addEventListener("pointerdown", event => {
  inputMode = "pointer"; document.documentElement.dataset.input = inputMode;
  const openMenu = document.querySelector(".account-menu[open]");
  if (openMenu && !openMenu.contains(event.target)) openMenu.removeAttribute("open");
}, { passive: true });
document.addEventListener("keydown", event => {
  inputMode = "keyboard"; document.documentElement.dataset.input = inputMode;
  if (event.key === "Escape") {
    const openMenu = document.querySelector(".account-menu[open]");
    if (openMenu) { event.preventDefault(); openMenu.removeAttribute("open"); openMenu.querySelector("summary")?.focus(); return; }
    if (navigationOpen && !dialog.open) { event.preventDefault(); setNavigationOpen(false, true); return; }
    if (!dialog.open && setupState()?.visible) { event.preventDefault(); dismissSetup(); return; }
  }
  if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k" && state.session && !workspacePending(state.session)) { event.preventDefault(); palette.setGroups(paletteGroups()); palette.open(); }
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !dialog.open && !document.activeElement?.isContentEditable && !document.activeElement?.closest('[role="combobox"], [role="listbox"]') && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
    const search = document.querySelector(".search"); if (search) { event.preventDefault(); search.focus(); }
  }
});
setInterval(() => { if (!document.hidden && !liveStreamConnected && state.session && !workspacePending(state.session) && !sessionMutation && activityHistoryActive() && !state.loading && !dialog.open) loadActivity({ quiet: true }); }, 5000);
function refreshReturnedConnections() {
  if (!document.hidden && state.view === "connect" && ["owner", "member"].includes(state.session?.role) && !sessionMutation && !state.loading && !connectionKeyRequests.size && Date.now() - state.connectionFetchedAt > 3000) loadConnections();
}
window.addEventListener("focus", refreshReturnedConnections);
document.addEventListener("visibilitychange", () => {
  document.documentElement.dataset.pageHidden = String(document.hidden);
  if (document.hidden) { stopLiveWorkspaceStream(); previewWatcher?.pause(); clearTimeout(activityRefreshTimer); clearTimeout(insightTimer); clearTimeout(provisioningTimer); clearTimeout(accessRefreshTimer); }
  else { if (workspacePending(state.session)) { scheduleProvisioning(0); return; } connectLiveWorkspaceStream(); if (friendAccessPresentation(state.session?.access)) refreshFriendAccess(); previewWatcher?.resume(); refreshReturnedConnections(); if (currentActivity && dialog.open) fetchActivityDetail({ quiet: true }); if (activityChecksActive() && ["queued", "running"].includes(state.insights?.job?.status)) loadInsights({ jobId: state.insights.job.id, quiet: true }); }
});
window.addEventListener("pagehide", () => { stopLiveWorkspaceStream(); disposeWorkViews(); workboardPanel?.dispose(); spheresPanel?.dispose(); usagePanel?.dispose(); remotePanel?.dispose(); pendingInviteEntry = null; authPanel?.clearSecrets(); signupAdmin?.clearSecrets(); sharingPanel?.clearSecrets(); profilePhotoEditor?.dispose(); profilePhotoEditor = null; previewWatcher?.pause(); clearTimeout(activityRefreshTimer); clearTimeout(insightTimer); clearTimeout(provisioningTimer); clearTimeout(accessRefreshTimer); });
window.addEventListener("pageshow", event => {
  if (!event.persisted) return;
  if (state.session && ["inbox", "jobs", "workboard", "spheres", "usage", "remote"].includes(state.view)) render();
  if (workspacePending(state.session)) { scheduleProvisioning(0); return; }
  connectLiveWorkspaceStream();
  if (friendAccessPresentation(state.session?.access)) refreshFriendAccess();
  previewWatcher?.resume();
  if (currentActivity && dialog.open) fetchActivityDetail({ quiet: true });
  else if (state.session && activityHistoryActive() && !sessionMutation) loadActivity({ quiet: true });
  else if (state.session && activityChecksActive()) loadInsights({ jobId: state.insights?.job?.id, quiet: true });
  else if (state.session && state.view === "connect") refreshReturnedConnections();
  else if (state.session && state.view === "showcase" && !sessionMutation) render();
});
async function boot() {
  const invited = captureInviteEntry();
  // Warm the public policy for sign-out too; a failed policy check never stops
  // an existing session or makes signup available by assumption.
  loadSignupPolicy().catch(() => {});
  root.replaceChildren(el("main", { class: "auth boot-loader", role: "status" }, el("img", { class: "brand-mark", src: "/brand/engram-mark.svg", width: 27, height: 27, alt: "" }), el("span", { class: "ds-spinner", "aria-hidden": "true" }), el("p", { class: "muted" }, "Opening your workspace…")));
  if (invited) { await openAuth(pendingInviteEntry ? "" : "This invite link could not be read. Ask for a fresh link, or enter a code manually."); return; }
  const hash = location.hash.slice(1), joining = hash.startsWith("join="), recovery = joining ? emailLinkRecovery(hash.slice(5)) : null;
  // Email bearer links must leave the address bar on both success and failure.
  if (joining) history.replaceState(null, "", recovery.hash);
  try {
    state.session = joining ? await api.acceptInvite(hash.slice(5)) : await api.me();
    if (joining) history.replaceState(null, "", "#activity");
    resumePendingDevice();
    state.demo = Boolean(state.session.demo); readRoute(); render(); connectLiveWorkspaceStream(); await loadView();
  } catch (error) { await openAuth(recovery ? [error instanceof AuthError ? "" : errorMessage(error), recovery.message].filter(Boolean).join(" ") : error instanceof AuthError ? "" : errorMessage(error)); }
}
let stopLoadingMotion = observeLoadingMotion(document.body);
let selectControls = observeSelects(document.body);
window.addEventListener('pagehide', () => { stopLoadingMotion(); selectControls.dispose(); });
window.addEventListener('pageshow', event => {
  if (event.persisted) { stopLoadingMotion = observeLoadingMotion(document.body); selectControls = observeSelects(document.body); }
});
if ("serviceWorker" in navigator && (location.protocol === "https:" || ["localhost", "127.0.0.1"].includes(location.hostname))) {
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => null);
  navigator.serviceWorker.addEventListener("message", event => {
    const type = event.data?.type;
    if (type === "engram:attention-decided") {
      const choice = event.data.choice === "deny" ? "Denied" : "Approved";
      showToast(`${choice} from notification`, { glyph: icon(event.data.choice === "deny" ? "circle-x" : "circle-check", { size: 15 }) });
      workPanel?.refresh?.();
      if (state.session?.org?.id) {
        workspaceApi(state.session.org.id).attention({ status: "pending" }).then(res => {
          const waiting = Array.isArray(res?.requests) ? res.requests.filter(r => r.status === "pending").length : 0;
          updateAttentionBadge(waiting);
        }).catch(() => null);
      }
      return;
    }
    if (type !== "engram:open-attention") return;
    const reqId = typeof event.data.requestId === "string" && event.data.requestId ? event.data.requestId : null;
    const voice = Boolean(event.data.voice);
    workVoiceIntent = voice;
    const targetHash = reqId ? `inbox?request=${encodeURIComponent(reqId)}${voice ? "&voice=1" : ""}` : "inbox";
    if (location.hash.slice(1) !== targetHash) {
      location.hash = targetHash;
    } else if (state.view === "inbox" && reqId && workPanel?.openRequest) {
      workPanel.openRequest(reqId, { voice });
      workPanel.refresh?.();
    }
  });
}
boot();
