import { h } from "./profile.js";
import { icon } from "./icons.js";
import { conflictChoiceCard, observeLoadingMotion, pill, pixelLoader, showToast, slidingIndicator, statusPill, taskRecord } from "./design-system.js";
import { workButton as button, workEmpty, workNotice, workSection, workSelect, updateOptions, preserveWorkFocus } from "./work-board-dom.js";
import { workAgo, workTime } from "./work-board-model.js";

const requestKey = () => `ui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

/**
 * Interactive CRDT Workboard view (`#workboard`).
 * Renders shared canvases, parallel agent facets, MV-Register conflict resolution,
 * `ready_for:*` handoff signals, and one-click Personal -> Team facet promotion.
 */
export function workboardView({
  api,
  isCurrent = () => true,
  fail = () => {},
  workspaceKind = "personal",
  role = "owner",
  canWrite = true,
  teamWorkspaces = [],
  canvasId = null,
  onSelectCanvas = () => {},
  onCloseCanvas = () => {},
} = {}) {
  let disposed = false;
  let loading = false;
  let listVersion = 0;
  let saving = false;
  let creating = false;
  let promoting = false;
  let resolvingKey = "";
  let canvases = [];
  let spheres = ["personal", "work", "projects"];
  let error = "";
  let composerOpen = false;
  let selectedId = canvasId || null;
  let selectedDetail = null;
  let detailBusy = false;
  let detailError = "";

  const filters = { status: "open", sphere: "", query: "" };
  const current = () => !disposed && isCurrent();

  const announce = h("p", { class: "ds-sr-only", role: "status", "aria-live": "polite" });
  const messages = h("div", { class: "work-board-messages" });
  const list = h("div", { class: "work-board-list", role: "list", "aria-label": "Workboard canvases" });
  const results = h("div", { class: "ds-results" }, messages, list);
  const composerHost = h("div", { class: "workboard-composer-host" });
  const count = h("p", { class: "field-hint" });
  const detail = h("section", { class: "ds-panel work-board-detail", "aria-label": "Canvas details", hidden: !selectedId });
  const listSide = h("div", { class: "work-board-list-side" });
  const layout = h("div", { class: "work-board-layout", "data-detail-open": String(Boolean(selectedId)) }, listSide, detail);

  const search = h("input", {
    type: "search",
    placeholder: "Search canvases, updates, or handoffs…",
    "aria-label": "Search workboard",
    value: filters.query,
    oninput: event => { filters.query = event.target.value; renderList(); },
  });
  const statusButtons = [
    ["open", "Open"],
    ["conflicts", "Conflicts"],
    ["closed", "Closed"],
    ["all", "All"],
  ].map(([value, label]) => button(label, () => {
    filters.status = value;
    renderList();
  }, { class: "small", "data-status": value, "aria-pressed": String(filters.status === value) }));
  const statusGroup = h("div", { class: "ds-segmented work-board-switcher", role: "group", "aria-label": "Canvas status" }, statusButtons);
  slidingIndicator(statusGroup, { key: "workboard-status" });
  const sphereFilter = workSelect("Compartment", value => { filters.sphere = value; renderList(); });
  sphereFilter.field.classList.add("workboard-filter-compact");
  const refreshBtn = button([icon("refresh-cw", { size: 14 }), "Refresh"], () => load(), { class: "small", "data-work-focus": "refresh-workboard" });
  const newBtn = canWrite ? button([icon("plus", { size: 14 }), "New canvas"], () => {
    composerOpen = !composerOpen;
    renderComposer();
  }, { class: "primary small", "aria-expanded": String(composerOpen), "data-work-focus": "new-canvas" }) : null;

  listSide.append(
    h("div", { class: "ds-toolbar" },
      statusGroup,
      h("div", { class: "ds-row" }, refreshBtn, newBtn)),
    composerHost,
    h("div", { class: "work-board-filters workboard-filters-compact" },
      h("label", { class: "field work-board-search" }, h("span", { class: "ds-sr-only" }, "Search"), search),
      sphereFilter.field),
    count,
    results,
  );

  const element = h("div", { class: "work-board workboard-view" },
    layout,
    h("p", { class: "field-hint work-board-coverage" }, "Different fields merge. Choose a version for same-field conflicts."),
    announce,
  );
  const motion = observeLoadingMotion(element);

  function renderComposer() {
    if (newBtn) newBtn.setAttribute("aria-expanded", String(composerOpen));
    if (!composerOpen || !canWrite) {
      composerHost.replaceChildren();
      return;
    }
    const titleInput = h("input", { name: "title", required: true, maxlength: 120, placeholder: "Launch billing v2 · API + UI handoff" });
    const projectInput = h("input", { name: "project", maxlength: 80, placeholder: "engram" });
    const sphereInput = h("select", { "aria-label": "Compartment" }, spheres.map(s => h("option", { value: s }, s)));
    sphereInput.value = spheres.includes("work") ? "work" : spheres[0];
    const objectiveInput = h("textarea", { name: "objective", rows: 2, maxlength: 500, placeholder: "Shared goal any connected agent can inspect and advance…" });
    const nextInput = h("input", { name: "next", maxlength: 400, placeholder: "Next step or pickup ask…" });
    const signalInput = h("input", { name: "signal", maxlength: 80, placeholder: "ready_for:design (optional comma-separated signals)" });
    const errLine = h("p", { class: "ds-field-error", role: "alert", hidden: true });
    const submitBtn = h("button", { type: "submit", class: "primary small" }, "Create canvas");

    const form = h("form", {
      class: "ds-panel workboard-composer",
      onsubmit: async event => {
        event.preventDefault();
        if (!current() || creating) return;
        const title = titleInput.value.trim();
        if (!title) {
          errLine.textContent = "Enter a canvas title.";
          errLine.hidden = false;
          titleInput.focus();
          return;
        }
        creating = true;
        errLine.hidden = true;
        submitBtn.disabled = true;
        submitBtn.setAttribute("aria-busy", "true");
        submitBtn.textContent = "Creating…";
        try {
          const addSignals = signalInput.value.split(",").map(s => s.trim()).filter(Boolean);
          const created = await api.saveWorkboardCanvas({
            requestId: requestKey(),
            title,
            project: projectInput.value.trim() || undefined,
            sphere: sphereInput.value,
            objective: objectiveInput.value.trim() || undefined,
            next: nextInput.value.trim() || undefined,
            addSignals,
          });
          if (!current()) return;
          composerOpen = false;
          renderComposer();
          showToast("Workboard canvas created", { glyph: icon("circle-check", { size: 16 }) });
          await load({ quiet: true });
          if (created?.canvas?.id) openCanvas(created.canvas.id);
        } catch (err) {
          if (!current()) return;
          fail(err);
          errLine.textContent = err?.message || "Could not create canvas.";
          errLine.hidden = false;
        } finally {
          creating = false;
          submitBtn.disabled = false;
          submitBtn.removeAttribute("aria-busy");
          submitBtn.textContent = "Create canvas";
        }
      },
    },
      h("div", { class: "ds-panel-header ds-conflict-head" },
        h("h3", {}, "Start a shared canvas"),
        button("Close", () => { composerOpen = false; renderComposer(); }, { class: "text small" })),
      h("div", { class: "ds-panel-body ds-stack" },
        h("div", { class: "workboard-form-grid" },
          h("label", { class: "field" }, h("span", {}, "Title"), titleInput),
          h("label", { class: "field" }, h("span", {}, "Project"), projectInput),
          h("label", { class: "field" }, h("span", {}, "Compartment"), sphereInput),
          h("label", { class: "field" }, h("span", {}, "Handoff signals"), signalInput)),
        h("label", { class: "field" }, h("span", {}, "Objective"), objectiveInput),
        h("label", { class: "field" }, h("span", {}, "Next step"), nextInput),
        errLine,
        h("div", { class: "ds-row" }, submitBtn)));

    composerHost.replaceChildren(form);
    titleInput.focus({ preventScroll: true });
  }

  function filteredCanvases() {
    const q = filters.query.trim().toLowerCase();
    return canvases.filter(c => {
      if (filters.status === "open" && c.status !== "open") return false;
      if (filters.status === "closed" && c.status !== "closed") return false;
      if (filters.status === "conflicts" && !(c.conflicts && c.conflicts.length > 0)) return false;
      if (filters.sphere && c.sphere !== filters.sphere) return false;
      if (!q) return true;
      const haystack = [
        c.title,
        c.project,
        c.sphere,
        c.crdtState?.objective?.branches?.[0]?.value,
        c.crdtState?.next?.branches?.[0]?.value,
        ...(c.crdtState?.signals || []),
        ...Object.keys(c.crdtState?.facets || {}),
        ...Object.values(c.crdtState?.facets || {}).map(reg => reg?.branches?.[0]?.value),
      ].filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }

  function syncControls() {
    for (const btn of statusButtons) btn.setAttribute("aria-pressed", String(btn.dataset.status === filters.status));
    updateOptions(sphereFilter.select, "All compartments", spheres.map(s => [s, s]), filters.sphere);
    refreshBtn.setAttribute("aria-disabled", String(loading));
    refreshBtn.replaceChildren(icon("refresh-cw", { size: 14, class: loading ? "spin" : "" }), loading ? "Refreshing…" : "Refresh");
  }

  function canvasRow(c) {
    const nextVal = c.crdtState?.next?.branches?.[0]?.value || c.crdtState?.objective?.branches?.[0]?.value || "No objective or next step yet.";
    const facetKeys = Object.keys(c.crdtState?.facets || {});
    const signals = c.crdtState?.signals || [];
    const conflicts = c.conflicts?.length || 0;
    const active = c.id === selectedId;
    return h("article", {
      class: "ds-focus-row work-board-item ds-row-hover",
      role: "listitem",
      "data-canvas-id": c.id,
      "data-selected": String(active),
      onclick: event => {
        if (event.target?.closest?.("button, a, input, select, textarea, label, summary")) return;
        if (active) closeDetail();
        else openCanvas(c.id);
      },
    },
      h("div", { class: "ds-focus-content" },
        h("h3", { class: "ds-focus-title" }, c.title),
        h("p", { class: "ds-focus-description" }, nextVal),
        h("div", { class: "ds-focus-meta" },
          statusPill(c.status === "closed" ? "Closed" : "Open", { tone: c.status === "closed" ? "neutral" : conflicts > 0 ? "warning" : "accent", live: false, dot: true }),
          pill(c.sphere || "work", { tone: c.sphere === "personal" ? "warning" : "neutral" }),
          c.project && pill(c.project, { tone: "neutral" }),
          conflicts > 0 && statusPill(`${conflicts} ${conflicts === 1 ? "conflict" : "conflicts"}`, { tone: "warning", live: false, dot: true }),
          ...signals.slice(0, 3).map(sig => pill(sig, { tone: "success" }))),
        h("p", { class: "ds-focus-meta", title: workTime(c.updatedAt) },
          `${facetKeys.length} ${facetKeys.length === 1 ? "contribution" : "contributions"} · Updated ${workAgo(c.updatedAt)}`),
        h("div", { class: "work-board-actions" },
          button(active ? "Close canvas" : "Open canvas", () => active ? closeDetail() : openCanvas(c.id), { class: "small", "data-work-focus": `canvas-${c.id}` }))));
  }

  function renderList() {
    if (!current()) return;
    syncControls();
    messages.replaceChildren();
    const visible = filteredCanvases();
    const hasFilter = Boolean(filters.query || filters.sphere || filters.status !== "open");
    count.textContent = loading && !canvases.length
      ? ""
      : `${visible.length} ${visible.length === 1 ? "canvas" : "canvases"}`;
    if (error) {
      messages.append(workNotice(canvases.length ? `Could not refresh · Last received canvases. ${error}` : error, {
        tone: "danger",
        action: button("Try again", () => load(), { class: "small" }),
      }));
    }
    if (loading && !canvases.length && !error) {
      messages.append(pixelLoader({ variant: "drive", label: "Loading workboard…" }));
    } else if (!visible.length && !error) {
      messages.append(workEmpty(
        hasFilter ? "No matching canvases" : "No shared canvases yet",
        hasFilter ? "Try clearing your search or status filter." : canWrite ? "Create a canvas to coordinate work and handoffs." : "Ask a writer to create a shared canvas.",
        hasFilter
          ? button("Clear filters", () => { filters.status = "all"; filters.sphere = ""; filters.query = ""; search.value = ""; renderList(); }, { class: "small" })
          : (canWrite ? button([icon("plus", { size: 14 }), "Create first canvas"], () => { composerOpen = true; renderComposer(); }, { class: "primary small" }) : null),
        "workflow",
      ));
    }
    list.replaceChildren(...visible.map(canvasRow));
  }

  function renderDetail() {
    if (!current() || !selectedId) {
      detail.hidden = true;
      layout.dataset.detailOpen = "false";
      return;
    }
    detail.hidden = false;
    layout.dataset.detailOpen = "true";
    const back = button("Back to canvases", () => closeDetail(), { class: "small text", "data-work-focus": "close-canvas" });
    const c = selectedDetail || canvases.find(item => item.id === selectedId);
    if (!c) {
      detail.replaceChildren(
        h("div", { class: "ds-heading-label" }, back),
        detailError ? workNotice(detailError, { tone: "danger", action: button("Try again", () => loadCanvas(selectedId), { class: "small" }) }) : pixelLoader({ variant: "orbit", label: "Loading canvas…" }),
      );
      return;
    }

    const objectiveBranch = c.crdtState?.objective?.branches?.[0];
    const nextBranch = c.crdtState?.next?.branches?.[0];
    const facets = Object.entries(c.crdtState?.facets || {});
    const planSteps = Object.values(c.crdtState?.plan || {});
    const signals = c.crdtState?.signals || [];
    const conflicts = c.conflicts || [];

    const conflictCards = conflicts.length
      ? workSection(
          "Resolve concurrent edits",
          workNotice(`${conflicts.length} ${conflicts.length === 1 ? "conflict" : "conflicts"} · All versions retained.`, { tone: "warning" }),
          conflicts.map(conflict => conflictChoiceCard({
            field: conflict.field,
            branches: conflict.branches,
            glyph: icon("circle-alert", { size: 15 }),
            disabled: !canWrite || Boolean(resolvingKey),
            resolvingIndex: resolvingKey.startsWith(`${conflict.field}:`) ? Number(resolvingKey.split(":")[1]) : -1,
            onResolve: async (branch, idx) => {
              if (!current() || !canWrite || resolvingKey) return;
              resolvingKey = `${conflict.field}:${idx}`;
              renderDetail();
              try {
                const updated = await api.resolveWorkboardConflict(c.id, {
                  field: conflict.field,
                  value: branch.value,
                  requestId: requestKey(),
                });
                if (!current()) return;
                if (updated?.canvas) selectedDetail = updated.canvas;
                showToast("Conflict resolved", { glyph: icon("circle-check", { size: 16 }) });
                await load({ quiet: true });
              } catch (err) {
                if (!current()) return;
                fail(err);
                showToast(err?.message || "Could not resolve conflict", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) });
              } finally {
                resolvingKey = "";
                if (current()) renderDetail();
              }
            },
          })),
        )
      : null;

    const facetsNode = facets.length
      ? h("div", { class: "workboard-facet-grid" }, facets.map(([key, reg]) => {
          const top = reg?.branches?.[0];
          return h("article", { class: "ds-panel workboard-facet-card" },
            h("div", { class: "ds-panel-header ds-conflict-head" },
              h("strong", {}, key),
              pill(top?.actor || "agent", { tone: "neutral" })),
            h("div", { class: "ds-panel-body ds-stack" },
              h("p", { class: "workboard-facet-copy" }, top?.value || ""),
              top?.updated_at_ms && h("span", { class: "ds-hint" }, workAgo(new Date(top.updated_at_ms).toISOString()))));
        }))
      : h("p", { class: "field-hint" }, canWrite ? "Add a facet below or ask an agent." : "Ask an agent to add a facet.");

    const handoffEditor = canWrite ? (() => {
      const objInput = h("input", { value: objectiveBranch?.value || "", maxlength: 500, placeholder: "Shared objective…" });
      const nextInput = h("input", { value: nextBranch?.value || "", maxlength: 400, placeholder: "Next handoff step…" });
      const facetKeyInput = h("input", { maxlength: 32, placeholder: "e.g. architecture, design, deploy, qa" });
      const facetValInput = h("textarea", { rows: 2, maxlength: 1200, placeholder: "Write or refine a facet contribution…" });
      const addSigInput = h("input", { maxlength: 80, placeholder: "ready_for:deploy" });
      const saveBtn = h("button", { type: "submit", class: "primary small" }, "Save update / handoff");
      return h("form", {
        class: "ds-panel workboard-edit-form",
        onsubmit: async event => {
          event.preventDefault();
          if (!current() || saving) return;
          saving = true;
          saveBtn.disabled = true;
          saveBtn.setAttribute("aria-busy", "true");
          saveBtn.textContent = "Saving…";
          try {
            const facetsPatch = {};
            const fk = facetKeyInput.value.trim().toLowerCase();
            const fv = facetValInput.value.trim();
            if (fk && fv) facetsPatch[fk] = fv;
            const addSignals = addSigInput.value.split(",").map(s => s.trim()).filter(Boolean);
            const updated = await api.saveWorkboardCanvas({
              canvasId: c.id,
              requestId: requestKey(),
              baseClock: c.crdtState?.clock,
              ...(objInput.value.trim() ? { objective: objInput.value.trim() } : {}),
              ...(nextInput.value.trim() ? { next: nextInput.value.trim() } : {}),
              ...(Object.keys(facetsPatch).length ? { facets: facetsPatch } : {}),
              ...(addSignals.length ? { addSignals } : {}),
            });
            if (!current()) return;
            if (updated?.canvas) selectedDetail = updated.canvas;
            showToast("Canvas updated", { glyph: icon("circle-check", { size: 16 }) });
            await load({ quiet: true });
          } catch (err) {
            if (!current()) return;
            fail(err);
            showToast(err?.message || "Could not update canvas", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) });
          } finally {
            saving = false;
            saveBtn.disabled = false;
            saveBtn.removeAttribute("aria-busy");
            saveBtn.textContent = "Save update / handoff";
            if (current()) renderDetail();
          }
        },
      },
        h("div", { class: "ds-panel-header" }, h("h4", {}, "Update or hand off")),
        h("div", { class: "ds-panel-body ds-stack" },
          h("div", { class: "workboard-form-grid" },
            h("label", { class: "field" }, h("span", {}, "Objective"), objInput),
            h("label", { class: "field" }, h("span", {}, "Next step"), nextInput),
            h("label", { class: "field" }, h("span", {}, "Facet name"), facetKeyInput),
            h("label", { class: "field" }, h("span", {}, "Add handoff signal"), addSigInput)),
          h("label", { class: "field" }, h("span", {}, "Facet notes"), facetValInput),
          h("div", { class: "ds-row" },
            saveBtn,
            button(c.status === "closed" ? "Reopen canvas" : "Mark closed", async () => {
              if (!current() || saving) return;
              saving = true;
              try {
                const updated = await api.saveWorkboardCanvas({
                  canvasId: c.id,
                  requestId: requestKey(),
                  status: c.status === "closed" ? "open" : "closed",
                });
                if (!current()) return;
                if (updated?.canvas) selectedDetail = updated.canvas;
                showToast(c.status === "closed" ? "Canvas reopened" : "Canvas marked closed", { glyph: icon("circle-check", { size: 16 }) });
                await load({ quiet: true });
              } catch (err) {
                if (current()) showToast(err?.message || "Could not change canvas state", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) });
              } finally {
                saving = false;
                if (current()) renderDetail();
              }
            }, { class: "small" }))));
    })() : null;

    const promoteSection = workspaceKind === "personal" && ["owner", "member"].includes(role) && teamWorkspaces.length > 0
      ? (() => {
          const teamSelect = h("select", { "aria-label": "Target team workspace" }, teamWorkspaces.map(org => h("option", { value: String(org.id) }, org.name)));
          const chosen = new Set(facets.filter(([key]) => !key.startsWith("personal")).map(([key]) => key));
          const includeObjective = h("input", { type: "checkbox", checked: true });
          const includePlan = h("input", { type: "checkbox", checked: true });
          const promoteBtn = button([icon("share-2", { size: 14 }), promoting ? "Promoting…" : "Promote selected to team"], async () => {
            if (!current() || promoting) return;
            promoting = true;
            renderDetail();
            try {
              const targetOrgId = Number(teamSelect.value);
              const res = await api.promoteWorkboardCanvas(c.id, {
                targetOrgId,
                selectedFacets: [...chosen],
                includeObjective: includeObjective.checked,
                includePlan: includePlan.checked,
              });
              if (!current()) return;
              showToast(`Promoted to team (${res?.targetCanvas?.id || "ready"})`, { glyph: icon("circle-check", { size: 16 }) });
            } catch (err) {
              if (current()) showToast(err?.message || "Could not promote canvas", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) });
            } finally {
              promoting = false;
              if (current()) renderDetail();
            }
          }, { class: "small", disabled: promoting });

          const promoteSummary = h("p", { class: "field-hint" });
          const updatePromoteSummary = () => {
            const teamName = teamWorkspaces.find(org => String(org.id) === String(teamSelect.value))?.name || "team";
            promoteSummary.textContent = `Review what goes to ${teamName}: ${chosen.size} ${chosen.size === 1 ? "facet" : "facets"} · Objective ${includeObjective.checked ? "on" : "off"} · Plan ${includePlan.checked ? "on" : "off"}. Secrets are redacted automatically and personal-only notes stay excluded unless selected.`;
          };
          teamSelect.addEventListener("change", updatePromoteSummary);
          includeObjective.addEventListener("change", updatePromoteSummary);
          includePlan.addEventListener("change", updatePromoteSummary);
          updatePromoteSummary();

          return workSection("Promote to team",
            promoteSummary,
            h("div", { class: "ds-panel" },
              h("div", { class: "ds-panel-body ds-stack" },
                h("label", { class: "field" }, h("span", {}, "Target team workspace"), teamSelect),
                facets.length > 0 && h("div", { class: "ds-chip-row" }, facets.map(([key]) => {
                  const cb = h("input", {
                    type: "checkbox",
                    checked: chosen.has(key),
                    onchange: () => { if (cb.checked) chosen.add(key); else chosen.delete(key); updatePromoteSummary(); },
                  });
                  return h("label", { class: "ds-choice-chip" }, cb, h("span", {}, key));
                })),
                h("div", { class: "ds-row" },
                  h("label", { class: "ds-switch-inline" }, includeObjective, h("span", {}, "Include objective")),
                  h("label", { class: "ds-switch-inline" }, includePlan, h("span", {}, "Include plan steps"))),
                h("div", { class: "ds-row" }, promoteBtn))));
        })()
      : null;

    preserveWorkFocus(detail, () => detail.replaceChildren(...[
      h("div", { class: "ds-heading-group work-board-detail-head" },
        h("div", { class: "ds-heading-label" }, back, h("span", { class: "field-hint" }, [c.project || "Shared canvas", c.promotedFromOrg ? "Promoted from personal workspace" : null].filter(Boolean).join(" · "))),
        h("h2", { tabindex: "-1", "data-work-heading": "" }, c.title),
        h("div", { class: "ds-focus-meta" },
          statusPill(c.status === "closed" ? "Closed" : "Open", { tone: c.status === "closed" ? "neutral" : conflicts.length > 0 ? "warning" : "accent", live: false, dot: true }),
          pill(c.sphere || "work", { tone: "neutral" }),
          ...signals.map(sig => pill(sig, { tone: "success" })))),
      detailError && workNotice(detailError, { tone: "danger", action: button("Try again", () => loadCanvas(c.id), { class: "small" }) }),
      conflictCards,
      workSection("Current state",
        taskRecord({
          objective: objectiveBranch?.value || "No objective set yet.",
          next: nextBranch?.value || "No next step set yet.",
          plan: planSteps,
        }, { headingLevel: 4 })),
      workSection("Agent contributions", facetsNode),
      handoffEditor,
      promoteSection,
    ].filter(Boolean)));
  }

  async function load({ quiet = false } = {}) {
    if (!current() || loading) return;
    loading = true;
    const version = ++listVersion;
    syncControls();
    if (!canvases.length) renderList();
    try {
      const [canvasRes, spheresRes] = await Promise.all([
        api.workboardCanvases({ status: "all", limit: 60 }),
        api.spheres().catch(() => null),
      ]);
      if (!current() || version !== listVersion) return;
      canvases = Array.isArray(canvasRes?.canvases) ? canvasRes.canvases : [];
      if (Array.isArray(spheresRes?.spheres) && spheresRes.spheres.length) {
        spheres = [...new Set(["personal", "work", "projects", ...spheresRes.spheres.map(s => s.slug)])];
      }
      error = "";
      if (selectedId) {
        const latest = canvases.find(item => item.id === selectedId);
        if (latest) selectedDetail = latest;
      }
      if (!quiet) announce.textContent = `${canvases.length} workboard canvases loaded.`;
    } catch (err) {
      if (!current() || version !== listVersion) return;
      fail(err);
      error = err?.message || "Workboard canvases could not be loaded.";
    } finally {
      if (current() && version === listVersion) {
        loading = false;
        renderList();
        if (selectedId) renderDetail();
      }
    }
  }

  async function loadCanvas(id) {
    if (!current() || !id || detailBusy) return;
    detailBusy = true;
    detailError = "";
    try {
      const res = await api.workboardCanvas(id);
      if (!current() || selectedId !== id) return;
      if (res?.canvas) selectedDetail = res.canvas;
    } catch (err) {
      if (current() && selectedId === id) {
        fail(err);
        detailError = err?.message || "Could not load canvas details.";
      }
    } finally {
      detailBusy = false;
      if (current() && selectedId === id) renderDetail();
    }
  }

  function openCanvas(id, { notify = true } = {}) {
    if (!current() || !id) return;
    selectedId = id;
    selectedDetail = canvases.find(item => item.id === id) || null;
    detailError = "";
    renderList();
    renderDetail();
    if (notify) onSelectCanvas(id);
    void loadCanvas(id);
  }

  function closeDetail({ notify = true } = {}) {
    selectedId = null;
    selectedDetail = null;
    detailError = "";
    renderList();
    renderDetail();
    if (notify) onCloseCanvas();
  }

  void load();
  if (selectedId) renderDetail();

  return {
    element,
    openCanvas,
    closeDetail,
    refreshQuietly: () => { if (current() && !loading && !saving && !creating && !promoting && !resolvingKey) void load({ quiet: true }); },
    snapshot: () => ({ ...filters, selectedId }),
    dispose: () => { disposed = true; motion(); },
  };
}
