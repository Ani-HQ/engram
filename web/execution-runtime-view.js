import { h } from "./profile.js";
import { evidenceList, identityMark, liveSignal, loadingState, voiceSteerControl } from "./design-system.js";
import { agentVisual, visualIcon } from "./tooling.js";

const products = {
  "claude-code": { label: "Claude Code", mode: "permission-hook" },
  openclaw: { label: "OpenClaw", mode: "gateway-approval" },
  codex: { label: "Codex", mode: "codex-permission-hook" },
  cursor: { label: "Cursor", mode: "cursor-before-shell" },
  "gemini-cli": { label: "Gemini CLI", mode: "gemini-before-tool" },
  devin: { label: "Devin", mode: "devin-pre-tool" },
  antigravity: { label: "Antigravity", mode: "antigravity-hook" },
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
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid Edith address.");
  return `npx -y @ani-hq/engram-mcp@latest approvals pair --host ${url.origin}`;
}
export function executionRuntimeView({ api, isCurrent = () => true, fail = () => {}, canPair = false, origin = location.origin }) {
  let disposed = false, request = 0, pairGeneration = 0, loading = false, pairing = false, expiryTimer, codeInput = null, loaded = false;
  const voiceControls = [];
  const disposeVoices = () => { while (voiceControls.length) voiceControls.pop()?.dispose?.(); };
  const live = () => !disposed && isCurrent();
  const secret = h("div", { class: "ds-stack" });
  const feedback = h("div", {}), inventory = h("div", { class: "ds-stack" });
  const product = h("select", { required: true, "aria-label": "Agent to pair" }, Object.entries(products).map(([id, entry]) => h("option", { value: id }, entry.label)));
  const host = h("input", { required: true, maxlength: 120, autocomplete: "off", placeholder: "Lenovo", "aria-label": "Machine name" });
  const profile = h("input", { required: true, maxlength: 120, autocomplete: "off", placeholder: "Default", "aria-label": "Runtime profile" });
  const submit = h("button", { type: "submit", class: "primary" }, "Create pairing code");
  const refresh = button("Refresh runtimes", () => load(), { class: "small" });
  const form = h("form", { class: "ds-stack", onsubmit: event => { event.preventDefault(); pair(); } },
    h("p", {}, "Pair a runtime you control. Only the person who creates its pairing can answer its requests in v1."),
    h("label", { class: "ds-field" }, "Agent", product), h("label", { class: "ds-field" }, "Machine", host), h("label", { class: "ds-field" }, "Runtime profile", profile),
    h("p", { class: "field-hint" }, "On macOS, connecting agents in the Edith menu bar app pairs supported runtimes automatically. Use manual pairing here for Linux, remote VMs, or OpenClaw."),
    h("div", { class: "ds-toolbar" }, submit));
  const details = h("details", { class: "ds-disclosure-card", ontoggle: () => { if (details.open && !loaded && !loading) load(); if (!details.open) clearSecrets(); } },
    h("summary", {}, "Remote approval connections"),
    h("div", { class: "ds-disclosure-body" },
      h("p", {}, "Supported native adapters can send permission requests here. Other agents keep their native approval controls."),
      feedback, inventory, h("div", { class: "ds-toolbar" }, refresh), canPair ? form : h("p", {}, "A signed-in workspace member must create the runtime pairing."), secret));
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
        h("p", {}, "Run this on the named machine using an Edith connector version that includes remote approvals:"),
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
      disposeVoices();
      inventory.replaceChildren(rows.length ? h("ul", { class: "ds-item-list", "aria-label": "Remote approval connections" }, rows.map(runtime => {
        const remove = button("Revoke connection", () => revoke(runtime, remove), { class: "small" });
        const visual = agentVisual(runtime.product, { harness: runtime.product });
        const productLabel = products[runtime.product]?.label || visual.label;
        const canSteer = runtime.canReview && runtime.status === "online" && typeof api.steerExecutionRuntime === "function";
        const presence = runtime.status === "online" ? "working" : runtime.status === "revoked" ? "reconnect" : "quiet";
        const steerStatus = h("div", {});
        const steerInput = canSteer ? h("input", { maxlength: 1000, autocomplete: "off", placeholder: "Tell this agent what to do next…", "aria-label": `Steering note for ${productLabel} on ${runtime.host}` }) : null;
        const steerVoice = canSteer ? voiceSteerControl({ input: steerInput, label: `Speak steering note for ${productLabel}` }) : null;
        if (steerVoice) voiceControls.push(steerVoice);
        const steerRemember = canSteer ? h("input", { type: "checkbox" }) : null;
        const steerSubmit = canSteer ? h("button", { type: "submit", class: "primary small" }, "Queue steering note") : null;
        const steerForm = canSteer ? h("details", { class: "ds-disclosure-inline" },
          h("summary", {}, "Steer live session"),
          h("form", { class: "ds-stack", onsubmit: async event => {
            event.preventDefault();
            if (!live() || !steerInput || steerSubmit.getAttribute("aria-disabled") === "true") return;
            if (steerVoice?.isListening?.()) steerVoice.stop();
            const noteText = String(steerInput.value || "").trim();
            if (!noteText) { steerStatus.replaceChildren(notice("Enter a steering instruction before sending.", true)); return; }
            const rememberRule = Boolean(steerRemember?.checked);
            steerSubmit.setAttribute("aria-disabled", "true"); steerSubmit.textContent = "Queueing…"; steerStatus.replaceChildren();
            try {
              await api.steerExecutionRuntime(runtime.id, { note: noteText, ...(rememberRule ? { rememberRule: true } : {}) });
              if (rememberRule && typeof api.capture === "function") {
                api.capture({ title: `${productLabel} steering rule`, text: `Operator steering rule: ${noteText}` }).catch(() => null);
              }
              if (live()) {
                steerInput.value = ""; if (steerRemember) steerRemember.checked = false;
                steerStatus.replaceChildren(notice("Steering note queued for the next agent check-in. Queued delivery does not confirm execution."));
              }
            } catch (err) {
              if (live()) { fail(err); steerStatus.replaceChildren(notice(err.message || "Could not queue the steering note.", true)); }
            } finally {
              if (live()) { steerSubmit.removeAttribute("aria-disabled"); steerSubmit.textContent = "Queue steering note"; }
            }
          } },
            h("label", { class: "ds-field" }, "Steering instruction", steerVoice.element),
            h("label", { class: "ds-option" }, steerRemember, h("span", {}, h("strong", {}, "Save as workspace convention"), h("small", {}, "Also records this guidance in workspace memory for future sessions."))),
            h("div", { class: "ds-toolbar" }, steerSubmit),
            steerStatus)) : null;
        return h("li", { class: "ds-item-card" },
          h("div", { class: "ds-item-card-head" },
            h("div", { class: "ds-item-card-title" },
              identityMark(visualIcon(visual, { size: 16 }), { size: "sm", presence, label: `${productLabel} (${runtime.status})` }),
              h("strong", {}, `${productLabel} · ${runtime.host}`),
              runtime.status === "online" ? liveSignal("Live", { active: true, compact: true, title: "Reporting a live approval channel" }) : null),
            (runtime.canRevoke || runtime.canReview) && runtime.status !== "revoked" && remove),
          evidenceList([{ label: "Runtime profile", value: runtime.profile }, { label: "Approval channel", value: runtime.status === "online" ? "Reporting a live approval channel" : runtime.status === "revoked" ? "Revoked" : runtime.status === "quiet" ? "No recent approval contact" : "Waiting for adapter verification" }, { label: "Reviewer", value: runtime.reviewer || runtime.reviewerEmail || "Paired reviewer" }]),
          steerForm);
      })) : notice("No remote approval connections paired yet."));
      loaded = true;
    } catch (error) { if (live() && own === request) { fail(error); if (!loaded) inventory.replaceChildren(notice("Remote approval connections could not be loaded. Try refreshing.", true)); else feedback.replaceChildren(notice("Could not refresh connections. The list shows the last confirmed result.", true)); } }
    finally { if (own === request) { loading = false; refresh.removeAttribute("aria-disabled"); } }
  }
  return { element: details, refreshQuietly: () => { if (details.open) load(); }, clearSecrets, dispose() { disposed = true; ++request; disposeVoices(); clearSecrets(); host.value = ""; profile.value = ""; } };
}
