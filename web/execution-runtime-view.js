import { h } from "./profile.js";
import { evidenceList, identityMark, loadingState } from "./design-system.js";
import { agentVisual, visualIcon } from "./tooling.js";

const products = {
  "claude-code": { label: "Claude Code", mode: "permission-hook", hint: "Local Claude Code and the Claude app’s local Code tab share user hooks. Cloud sessions and Cowork need their own supported setup." },
  openclaw: { label: "OpenClaw", mode: "gateway-approval", hint: "Install the scoped approval relay on the actual Gateway host." },
  codex: { label: "Codex local desktop or CLI", mode: "codex-permission-hook", hint: "Requires local orchestration, a compatible PermissionRequest hook and native hook trust. Work Cloud does not load these local command hooks." },
  antigravity: { label: "Antigravity selected commands", mode: "antigravity-command-gate", hint: "Opt in to an extra review before each selected run_command call. Existing permission cards and explicit permission rules stay in Antigravity. Pairing does not verify native compatibility." },
};
const button = (label, onclick, attrs = {}) => h("button", { type: "button", onclick, ...attrs }, label);
const notice = (text, error = false) => h("p", { class: "ds-notice", role: error ? "alert" : "status", "data-tone": error ? "danger" : "neutral" }, text);
export function runtimePairPayload(product, host, profile) {
  if (!Object.hasOwn(products, product)) throw new Error("Choose a supported agent.");
  if (![host, profile].every(value => typeof value === "string" && value.trim() && value.trim().length <= 120)) throw new Error("Enter the machine and runtime profile (up to 120 characters each).");
  return { product, mode: products[product].mode, host: host.trim(), profile: profile.trim() };
}
export function runtimePairCommand(origin) {
  const url = new URL(origin);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid Engram address.");
  return `npx -y @ani-hq/engram-mcp@latest approvals pair --host ${url.origin}`;
}
export function executionRuntimeView({ api, isCurrent = () => true, fail = () => {}, canPair = false, origin = location.origin }) {
  let disposed = false, request = 0, pairGeneration = 0, loading = false, pairing = false, expiryTimer, codeInput = null, loaded = false;
  const live = () => !disposed && isCurrent();
  const secret = h("div", { class: "ds-heading-group" });
  const feedback = h("div", {}), inventory = h("div", { class: "ds-heading-group" });
  const product = h("select", { required: true, "aria-label": "Agent to pair" }, Object.entries(products).map(([id, entry]) => h("option", { value: id }, entry.label)));
  const host = h("input", { required: true, maxlength: 120, autocomplete: "off", placeholder: "Lenovo", "aria-label": "Machine name" });
  const profile = h("input", { required: true, maxlength: 120, autocomplete: "off", placeholder: "Default", "aria-label": "Runtime profile" });
  const supportHint = h("p", { class: "field-hint", role: "status" }, products[product.value || "claude-code"].hint);
  product.addEventListener("change", () => { supportHint.textContent = products[product.value]?.hint || "Choose a supported agent."; });
  const submit = h("button", { type: "submit", class: "primary" }, "Create pairing code");
  const refresh = button("Refresh runtimes", () => load(), { class: "small" });
  const form = h("form", { class: "ds-heading-group", onsubmit: event => { event.preventDefault(); pair(); } },
    h("p", {}, "Pair a runtime you control. Only the person who creates its pairing can answer its requests in v1."),
    h("label", { class: "field" }, "Agent", product), h("label", { class: "field" }, "Machine", host), h("label", { class: "field" }, "Runtime profile", profile),
    supportHint,
    h("p", { class: "field-hint" }, "Use a separate pairing for each machine and runtime profile. Pairing alone does not verify support. Claude Chat and Grok Bot use native permission controls; their reported jobs and blockers can still appear here."),
    h("div", { class: "ds-toolbar" }, submit));
  const details = h("details", { ontoggle: () => { if (details.open && !loaded && !loading) load(); if (!details.open) clearSecrets(); } },
    h("summary", {}, "Remote approval connections"),
    h("div", { class: "ds-panel" }, h("div", { class: "ds-panel-body ds-heading-group" },
      h("p", {}, "Supported native adapters can send permission requests here. Other agents keep their native approval controls."),
      feedback, inventory, h("div", { class: "ds-toolbar" }, refresh), canPair ? form : h("p", {}, "A signed-in workspace member must create the runtime pairing."), secret)));
  function clearSecrets() { ++pairGeneration; clearTimeout(expiryTimer); if (codeInput) { codeInput.value = ""; codeInput.removeAttribute("value"); } codeInput = null; secret.replaceChildren(); }
  function pending(value) { pairing = value; submit.setAttribute("aria-disabled", String(value)); submit.setAttribute("aria-busy", String(value)); submit.textContent = value ? "Creating code…" : "Create pairing code"; }
  async function copy(value, node) {
    try { await navigator.clipboard.writeText(value); if (live()) { node.textContent = "Copied"; node.dataset.feedback = "success"; } }
    catch { if (live()) feedback.replaceChildren(notice("Could not copy. Select and copy the visible text instead.", true)); }
  }
  async function pair() {
    if (!live() || pairing || !canPair || !form.reportValidity()) return;
    clearSecrets(); feedback.replaceChildren();
    const own = pairGeneration;
    let payload;
    try { payload = runtimePairPayload(product.value, host.value, profile.value); } catch (error) { feedback.replaceChildren(notice(error.message, true)); return; }
    pending(true);
    try {
      const result = await api.pairExecutionRuntime(payload);
      if (!live() || own !== pairGeneration || !details.open) return;
      if (typeof result?.pairingCode !== "string" || !result.runtime?.id || !Number.isFinite(Date.parse(result.expiresAt))) throw new Error("The pairing result could not be read. Create a fresh code.");
      const expires = Date.parse(result.expiresAt);
      codeInput = h("input", { type: "password", readonly: true, autocomplete: "off", spellcheck: "false", "aria-label": "One-time runtime pairing code" });
      codeInput.value = result.pairingCode;
      const reveal = button("Show code", () => { if (!codeInput) return; const shown = codeInput.type === "password"; codeInput.type = shown ? "text" : "password"; reveal.textContent = shown ? "Hide code" : "Show code"; });
      const copyCode = button("Copy code", () => codeInput && copy(codeInput.value, copyCode));
      const command = runtimePairCommand(origin);
      const copyCommand = button("Copy command", () => copy(command, copyCommand));
      secret.replaceChildren(h("h3", {}, "Finish pairing on the machine"),
        notice("Code created. The runtime is not connected yet. Paste this code into the updated connector when prompted."),
        h("label", { class: "field" }, "One-time pairing code", codeInput), h("div", { class: "ds-toolbar" }, reveal, copyCode, button("Hide and clear", clearSecrets)),
        h("p", {}, "Run this on the named machine using an Engram connector version that includes remote approvals:"),
        h("div", { class: "ds-command" }, h("code", { class: "ds-code-scroll", tabindex: "0", role: "region", "aria-label": "Pairing command. Scroll horizontally to read." }, command), copyCommand),
        h("p", {}, `Then follow the connector’s explicit adapter setup for ${products[payload.product].label}. Creating or copying a code does not enable remote approvals.`),
        h("p", { class: "field-hint" }, "Code expires ", h("time", { datetime: result.expiresAt }, new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(expires)), ". It is cleared when you leave this view."));
      expiryTimer = setTimeout(() => { clearSecrets(); if (live()) feedback.replaceChildren(notice("The displayed pairing code expired. Create a fresh code to pair.")); }, Math.max(0, Math.min(expires - Date.now(), 600_000)));
      await load();
    } catch (error) { if (live()) { fail(error); feedback.replaceChildren(notice(error.message || "Could not create a pairing code.", true)); } }
    finally { if (live()) pending(false); }
  }
  async function revoke(runtime, node) {
    if (!live() || node.getAttribute("aria-disabled") === "true") return;
    node.setAttribute("aria-disabled", "true"); node.textContent = "Revoking…";
    try { await api.revokeExecutionRuntime(runtime.id); if (live()) { clearSecrets(); feedback.replaceChildren(notice("Remote approval connection revoked.")); await load(); } }
    catch (error) { if (live()) { fail(error); node.removeAttribute("aria-disabled"); node.textContent = "Revoke connection"; feedback.replaceChildren(notice(error.message || "Could not revoke the connection.", true)); } }
  }
  async function load() {
    if (!live() || loading) return;
    loading = true; const own = ++request;
    refresh.setAttribute("aria-disabled", "true");
    if (!loaded) inventory.replaceChildren(loadingState({ label: "Loading remote approval connections…", compact: true }));
    try {
      const result = await api.executionRuntimes();
      if (!live() || own !== request) return;
      const rows = result.runtimes || [];
      inventory.replaceChildren(rows.length ? h("ul", { class: "ds-heading-group", "aria-label": "Remote approval connections" }, rows.map(runtime => {
        const remove = button("Revoke connection", () => revoke(runtime, remove), { class: "small" });
        return h("li", { class: "ds-panel" }, h("div", { class: "ds-panel-body ds-heading-group" },
          h("div", { class: "ds-toolbar" }, identityMark(visualIcon(agentVisual("", { harness: runtime.product })), { size: "sm" }), h("strong", {}, `${products[runtime.product]?.label || runtime.product} · ${runtime.host}`)),
          evidenceList([{ label: "Runtime profile", value: runtime.profile }, { label: "Approval channel", value: runtime.status === "online" ? "Reporting a live approval channel" : runtime.status === "revoked" ? "Revoked" : runtime.status === "quiet" ? "No recent approval contact" : "Waiting for adapter verification" }, { label: "Reviewer", value: runtime.reviewer || runtime.reviewerEmail || "Paired reviewer" }]),
          (runtime.canRevoke || runtime.canReview) && runtime.status !== "revoked" && h("div", { class: "ds-toolbar" }, remove)));
      })) : notice("No remote approval connections paired yet."));
      loaded = true;
    } catch (error) { if (live() && own === request) { fail(error); if (!loaded) inventory.replaceChildren(notice("Remote approval connections could not be loaded. Try refreshing.", true)); else feedback.replaceChildren(notice("Could not refresh connections. The list shows the last confirmed result.", true)); } }
    finally { if (own === request) { loading = false; refresh.removeAttribute("aria-disabled"); } }
  }
  return { element: details, clearSecrets, dispose() { disposed = true; ++request; clearSecrets(); host.value = ""; profile.value = ""; } };
}
