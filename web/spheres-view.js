import { h } from "./profile.js";
import { icon } from "./icons.js";
import { loadingState, observeLoadingMotion, pill, policyTogglePreview, showToast, workflowFlowchart } from "./design-system.js";
import { workButton as button, workEmpty, workNotice, workIdentity } from "./work-board-dom.js";

const RULE_EXAMPLES = [
  "Never share my personal travel plans with the team",
  "Never let Business ChatGPT read personal or health notes",
  "Require approval before any agent writes personal finance notes",
];

/**
 * Memory Compartments (Spheres), Natural-Language Policy Compiler,
 * and Per-Agent Scope Matrix (`#spheres`).
 */
export function spheresView({
  api,
  origin = typeof location !== "undefined" ? location.origin : "",
  copy = null,
  role = "owner",
  isCurrent = () => true,
  fail = () => {},
} = {}) {
  let disposed = false;
  let loading = true;
  let error = "";
  let spheres = [];
  let policies = [];
  let connections = [];
  let profiles = [];
  let compiling = false;
  let confirming = false;
  let creatingSphere = false;
  let creatingProfile = false;
  let busyConnectionId = "";
  let busyPolicyId = "";
  let nlDraft = "";
  let compileDraft = null;
  let compileError = "";

  const isOwner = role === "owner";
  const current = () => !disposed && isCurrent();

  const root = h("div", { class: "ds-settings spheres-view" });
  const nlHost = h("section", { class: "ds-settings-card", "aria-labelledby": "spheres-nl-title" });
  const policiesHost = h("section", { class: "ds-settings-card", "aria-labelledby": "spheres-policies-title" });
  const connectionsHost = h("section", { class: "ds-settings-card", "aria-labelledby": "spheres-connections-title" });
  const compartmentsHost = h("section", { class: "ds-settings-card", "aria-labelledby": "spheres-compartments-title" });
  const profilesHost = h("section", { class: "ds-settings-card", "aria-labelledby": "spheres-profiles-title" });
  const topNotice = h("div", { class: "work-board-messages" });

  root.append(topNotice, nlHost, policiesHost, connectionsHost, compartmentsHost, profilesHost);
  const motion = observeLoadingMotion(root);

  const sphereNames = () => {
    const names = new Set(["personal", "work", "projects", "clients", ...spheres.map(s => s.slug)]);
    return [...names];
  };

  async function copyText(value, message) {
    try {
      if (typeof copy === "function") await copy(value);
      else await navigator.clipboard.writeText(value);
      showToast(message, { glyph: icon("circle-check", { size: 16 }) });
    } catch {
      showToast("Could not copy. Select and copy the value manually.", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) });
    }
  }

  async function compileRule(nlText) {
    const nl = String(nlText || "").trim();
    if (!nl) {
      compileError = "Enter a rule sentence or choose an example below.";
      renderNlComposer();
      return;
    }
    compiling = true;
    compileError = "";
    renderNlComposer();
    try {
      const compiled = await api.compileSpherePolicy({ nl });
      if (!current()) return;
      compileDraft = compiled;
    } catch (err) {
      if (!current()) return;
      fail(err);
      compileError = err?.message || "Could not compile that rule. Try naming the agent and compartment (e.g. personal, work, projects).";
    } finally {
      compiling = false;
      if (current()) renderNlComposer();
    }
  }

  function renderNlComposer() {
    const input = h("input", {
      type: "text",
      value: nlDraft,
      maxlength: 280,
      disabled: !isOwner || compiling || confirming,
      placeholder: "Example: Never share my personal travel plans with the team",
      "aria-label": "Natural language scoping rule",
      oninput: event => { nlDraft = event.target.value; },
    });
    const previewBtn = h("button", {
      type: "submit",
      class: "primary small",
      disabled: !isOwner || compiling || confirming,
    }, compiling ? "Compiling…" : "Preview rule");

    const previewSlot = h("div", { class: "ds-settings-row-full ds-stack" });
    if (compileDraft) {
      const toggles = compileDraft.toggles || {};
      const ir = compileDraft.ir || {};
      const effectRaw = toggles.effect || ir.effect || "deny";
      const actionTitle = effectRaw === "allow" ? "Allow" : effectRaw === "require_approval" ? "Require approval" : "Block";
      const ops = [toggles.read !== false ? "Read" : null, toggles.write ? "Write" : null].filter(Boolean);
      const triggerDetail = ops.length ? ops.join(" & ") : "Read";
      const sphereList = Array.isArray(toggles.spheres) && toggles.spheres.length ? toggles.spheres
        : Array.isArray(ir.spheres) && ir.spheres.length ? ir.spheres : ["personal"];
      const topicList = Array.isArray(toggles.topicPatterns) && toggles.topicPatterns.length ? toggles.topicPatterns : [];
      const conditionDetail = topicList.length
        ? `${sphereList.join(", ")} · ${topicList.join(", ")}`
        : sphereList.join(", ");
      const subjectList = Array.isArray(toggles.subjects) && toggles.subjects.length ? toggles.subjects : ["all"];
      const actionDetail = `${actionTitle} for ${subjectList.join(", ")}`;
      previewSlot.append(
        workflowFlowchart({
          activeNodeId: "action",
          nodes: [
            { id: "trigger", kind: "Trigger", title: "Memory access", detail: triggerDetail },
            { id: "condition", kind: "Condition", title: "Compartment & topic", detail: conditionDetail },
            { id: "action", kind: "Action", title: actionTitle, detail: actionDetail },
          ],
        }),
        policyTogglePreview({
        toggles: compileDraft.toggles,
        backTranslation: compileDraft.backTranslation,
        spheres: sphereNames(),
        editable: isOwner,
        confirming,
        glyph: icon("shield-check", { size: 15 }),
        onChange: async nextToggles => {
          if (!isOwner || confirming || !current()) return;
          try {
            const recompiled = await api.compileSpherePolicy({ toggles: nextToggles });
            if (!current()) return;
            compileDraft = recompiled;
            compileError = "";
            renderNlComposer();
          } catch (err) {
            if (!current()) return;
            fail(err);
            compileError = err?.message || "Could not update compiled rule preview.";
            renderNlComposer();
          }
        },
        onConfirm: async () => {
          if (!isOwner || confirming || !compileDraft || !current()) return;
          const draftSignature = compileDraft.ir ? JSON.stringify(compileDraft.ir) : compileDraft.backTranslation;
          const existing = policies.find(p => (p.ir && compileDraft.ir && JSON.stringify(p.ir) === draftSignature) || p.backTranslation === compileDraft.backTranslation);
          if (existing) {
            if (existing.enabled) {
              nlDraft = "";
              compileDraft = null;
              showToast("This rule is already active", { glyph: icon("circle-check", { size: 16 }) });
              renderNlComposer();
              return;
            }
            confirming = true;
            compileError = "";
            renderNlComposer();
            try {
              const updated = await api.setSpherePolicyEnabled(existing.id, true);
              if (!current()) return;
              if (updated?.policy) policies = policies.map(p => p.id === existing.id ? updated.policy : p);
              nlDraft = "";
              compileDraft = null;
              showToast("Existing rule re-enabled", { glyph: icon("circle-check", { size: 16 }) });
              renderPolicies();
            } catch (err) {
              if (!current()) return;
              fail(err);
              compileError = err?.message || "Could not enable scoping policy.";
            } finally {
              confirming = false;
              if (current()) renderNlComposer();
            }
            return;
          }
          confirming = true;
          compileError = "";
          renderNlComposer();
          try {
            const res = await api.createSpherePolicy({
              name: (nlDraft.trim() || compileDraft.backTranslation).slice(0, 64),
              sourceNl: nlDraft.trim() || null,
              ir: compileDraft.ir,
              backTranslation: compileDraft.backTranslation,
              confirmed: true,
            });
            if (!current()) return;
            if (res?.policy) policies = [res.policy, ...policies.filter(p => p.id !== res.policy.id)];
            nlDraft = "";
            compileDraft = null;
            showToast("Scoping policy enabled", { glyph: icon("circle-check", { size: 16 }) });
            renderPolicies();
          } catch (err) {
            if (!current()) return;
            fail(err);
            compileError = err?.message || "Could not save scoping policy.";
          } finally {
            confirming = false;
            if (current()) renderNlComposer();
          }
        },
      }));
    }

    nlHost.replaceChildren(
      h("header", { class: "ds-settings-head" },
        h("div", {},
          h("h2", { id: "spheres-nl-title" }, "Plain-English scoping rules"),
          h("p", {}, "Write who can read or save to each compartment. Preview your sentence as explicit toggles before turning it on."))),
      h("div", { class: "ds-settings-row-full ds-stack" },
        !isOwner && workNotice("Only a workspace owner can create or modify scoping rules.", { tone: "neutral" }),
        h("form", {
          class: "spheres-nl-form",
          onsubmit: async event => {
            event.preventDefault();
            if (!isOwner || compiling || confirming || !current()) return;
            if (!nlDraft.trim()) {
              await compileRule("");
              input.focus();
              return;
            }
            await compileRule(nlDraft);
          },
        }, input, previewBtn),
        isOwner && h("div", { class: "ds-chip-row", "aria-label": "Example rules" },
          RULE_EXAMPLES.map(example => button(example, () => {
            if (!isOwner || compiling || confirming || !current()) return;
            nlDraft = example;
            void compileRule(example);
          }, { class: "small spheres-example-chip" }))),
        ...(compileError ? [workNotice(compileError, { tone: "danger" })] : [])),
      ...(compileDraft ? [previewSlot] : []),
    );
  }

  function renderPolicies() {
    policiesHost.replaceChildren(
      h("header", { class: "ds-settings-head" },
        h("div", {},
          h("h2", { id: "spheres-policies-title" }, "Active scoping rules"),
          h("p", {}, "Checked on every recall, search, page read, and save.")),
        pill(`${policies.filter(p => p.enabled).length} active`, { tone: policies.some(p => p.enabled) ? "accent" : "neutral" })),
      h("div", { class: "ds-settings-row-full ds-stack" },
        loading && !policies.length ? loadingState({ label: "Loading scoping rules…", compact: true })
          : !policies.length
            ? workEmpty("No custom scoping rules yet", "Preview and confirm a plain-English rule above to constrain any agent or provider across compartments.", null, "shield-check")
            : policies.map(policy => {
                const busy = busyPolicyId === policy.id;
                const toggle = h("input", {
                  type: "checkbox",
                  class: "ds-switch",
                  role: "switch",
                  checked: Boolean(policy.enabled),
                  disabled: !isOwner || busy,
                  "aria-label": `${policy.enabled ? "Disable" : "Enable"} rule ${policy.name}`,
                  onchange: async () => {
                    if (!isOwner || busy || !current()) return;
                    busyPolicyId = policy.id;
                    renderPolicies();
                    try {
                      const updated = await api.setSpherePolicyEnabled(policy.id, !policy.enabled);
                      if (!current()) return;
                      if (updated?.policy) policies = policies.map(p => p.id === policy.id ? updated.policy : p);
                      showToast(updated?.policy?.enabled ? "Rule enabled" : "Rule paused", { glyph: icon("circle-check", { size: 16 }) });
                    } catch (err) {
                      if (current()) { fail(err); showToast(err?.message || "Could not update rule", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) }); }
                    } finally {
                      busyPolicyId = "";
                      if (current()) renderPolicies();
                    }
                  },
                });
                const hasNl = Boolean(policy.sourceNl && policy.backTranslation && policy.sourceNl.trim() !== policy.backTranslation.trim());
                return h("article", { class: "ds-panel spheres-policy-row" },
                  h("div", { class: "ds-panel-body spheres-policy-body" },
                    h("div", { class: "ds-stack" },
                      h("div", { class: "ds-row" },
                        pill(policy.ir?.effect === "allow" ? "Allow" : policy.ir?.effect === "require_approval" ? "Review first" : "Block", {
                          tone: policy.ir?.effect === "allow" ? "success" : policy.ir?.effect === "require_approval" ? "warning" : "danger",
                        }),
                        ...(policy.ir?.spheres || []).map(s => pill(s, { tone: "neutral" }))),
                      hasNl && h("strong", { class: "spheres-policy-title" }, policy.sourceNl),
                      h("p", { class: "spheres-policy-sentence", "data-muted": hasNl ? "true" : null }, policy.backTranslation || policy.name)),
                    h("div", { class: "ds-row spheres-policy-actions" },
                      toggle,
                      isOwner && button([icon("trash-2", { size: 14 }), "Remove"], async () => {
                        if (busy || !current()) return;
                        busyPolicyId = policy.id;
                        renderPolicies();
                        try {
                          await api.deleteSpherePolicy(policy.id);
                          if (!current()) return;
                          policies = policies.filter(p => p.id !== policy.id);
                          showToast("Rule removed", { glyph: icon("circle-check", { size: 16 }) });
                        } catch (err) {
                          if (current()) { fail(err); showToast(err?.message || "Could not remove rule", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) }); }
                        } finally {
                          busyPolicyId = "";
                          if (current()) renderPolicies();
                        }
                      }, { class: "small danger", disabled: busy }))));
              })));
  }

  function renderConnectionsMatrix() {
    connectionsHost.replaceChildren(
      h("header", { class: "ds-settings-head" },
        h("div", {},
          h("h2", { id: "spheres-connections-title" }, "Per-agent compartment clearances"),
          h("p", {}, "Limit any connected key or sign-in to specific compartments without rotating credentials.")),
        button([icon("refresh-cw", { size: 14 }), "Refresh"], () => load(), { class: "small" })),
      h("div", { class: "ds-settings-row-full ds-stack" },
        loading && !connections.length ? loadingState({ label: "Loading connected agents…", compact: true })
          : !connections.length
            ? workEmpty("No connections with scope records", "Connect Claude Code, Codex, ChatGPT, or Antigravity from Connections first.", h("a", { href: "#connect", class: "ds-button small" }, "Open Connections"), "plug")
            : connections.map(conn => {
                const busy = busyConnectionId === conn.connectionId;
                const currentSpheres = new Set(Array.isArray(conn.spheres) && conn.spheres.length ? conn.spheres : ["all"]);
                const allSelected = currentSpheres.has("all");
                const modeSelect = h("select", {
                  "aria-label": `Access mode for ${conn.label || conn.connectionId}`,
                  disabled: !isOwner || busy,
                  onchange: async () => {
                    if (!isOwner || busy || !current()) return;
                    busyConnectionId = conn.connectionId;
                    renderConnectionsMatrix();
                    try {
                      const updated = await api.updateConnectionScopes(conn.connectionId, {
                        accessMode: modeSelect.value,
                        spheres: [...currentSpheres],
                      });
                      if (!current()) return;
                      if (updated?.connection) {
                        connections = connections.map(c => c.connectionId === conn.connectionId ? { ...c, ...updated.connection } : c);
                      }
                      showToast("Agent access updated", { glyph: icon("circle-check", { size: 16 }) });
                    } catch (err) {
                      if (current()) { fail(err); showToast(err?.message || "Could not update connection scope", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) }); }
                    } finally {
                      busyConnectionId = "";
                      if (current()) renderConnectionsMatrix();
                    }
                  },
                }, [
                  h("option", { value: "read_write" }, "Read & write"),
                  h("option", { value: "read_only" }, "Read only"),
                ]);
                modeSelect.value = conn.accessMode === "read_only" ? "read_only" : "read_write";

                const toggleSphere = async target => {
                  if (!isOwner || busy || !current()) return;
                  let next;
                  if (target === "all") {
                    next = ["all"];
                  } else {
                    const base = allSelected ? sphereNames() : [...currentSpheres].filter(s => s !== "all");
                    const nextSet = new Set(base);
                    if (nextSet.has(target)) nextSet.delete(target); else nextSet.add(target);
                    next = nextSet.size ? [...nextSet] : [target];
                  }
                  busyConnectionId = conn.connectionId;
                  renderConnectionsMatrix();
                  try {
                    const updated = await api.updateConnectionScopes(conn.connectionId, {
                      accessMode: modeSelect.value,
                      spheres: next,
                    });
                    if (!current()) return;
                    if (updated?.connection) {
                      connections = connections.map(c => c.connectionId === conn.connectionId ? { ...c, ...updated.connection } : c);
                    }
                    showToast("Compartment clearance saved", { glyph: icon("circle-check", { size: 16 }) });
                  } catch (err) {
                    if (current()) { fail(err); showToast(err?.message || "Could not update compartments", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) }); }
                  } finally {
                    busyConnectionId = "";
                    if (current()) renderConnectionsMatrix();
                  }
                };

                return h("article", { class: "ds-panel spheres-connection-row" },
                  h("div", { class: "ds-panel-body ds-stack" },
                    h("div", { class: "spheres-connection-head" },
                      workIdentity({ agent: conn.label || conn.name || conn.connectionId, product: conn.harness || conn.clientName || conn.provider }),
                      h("div", { class: "ds-row" },
                        pill(conn.connectionId.startsWith("oauth:") ? "OAuth 2.1" : "Access key", { tone: "neutral" }),
                        conn.profileSlug && pill(`/p/${conn.profileSlug}`, { tone: "accent" }),
                        modeSelect)),
                    h("div", { class: "ds-chip-row" },
                      ["all", ...sphereNames()].map(sp => {
                        const cb = h("input", {
                          type: "checkbox",
                          checked: sp === "all" ? allSelected : (allSelected || currentSpheres.has(sp)),
                          disabled: !isOwner || busy,
                          onchange: () => void toggleSphere(sp),
                        });
                        return h("label", { class: "ds-choice-chip" }, cb, h("span", {}, sp === "all" ? "All compartments" : sp));
                      }))));
              })));
  }

  function renderCompartments() {
    const slugInput = h("input", { placeholder: "finance", maxlength: 48, disabled: !isOwner || creatingSphere });
    const labelInput = h("input", { placeholder: "Finance & Tax", maxlength: 60, disabled: !isOwner || creatingSphere });
    const sensSelect = h("select", { "aria-label": "Sensitivity", disabled: !isOwner || creatingSphere }, [
      h("option", { value: "standard" }, "Standard"),
      h("option", { value: "restricted" }, "Restricted"),
      h("option", { value: "shared" }, "Shared"),
    ]);

    compartmentsHost.replaceChildren(
      h("header", { class: "ds-settings-head" },
        h("div", {},
          h("h2", { id: "spheres-compartments-title" }, "Workspace compartments"),
          h("p", {}, "Built-in compartments (personal, work, projects) plus custom compartments for granular memory isolation."))),
      h("div", { class: "ds-settings-row-full ds-stack" },
        h("div", { class: "ds-chip-row" },
          (spheres.length ? spheres : [
            { slug: "personal", label: "Personal", sensitivity: "restricted" },
            { slug: "work", label: "Work", sensitivity: "standard" },
            { slug: "projects", label: "Projects", sensitivity: "standard" },
          ]).map(s => h("span", { class: "ds-choice-chip" },
            h("strong", {}, s.label || s.slug),
            pill(s.sensitivity || "standard", { tone: s.sensitivity === "restricted" ? "warning" : "neutral" })))),
        isOwner && h("form", {
          class: "ds-stack spheres-add-form",
          onsubmit: async event => {
            event.preventDefault();
            if (creatingSphere || !current()) return;
            const slug = slugInput.value.trim().toLowerCase();
            if (!slug) { slugInput.focus(); return; }
            creatingSphere = true;
            renderCompartments();
            try {
              const res = await api.createSphere({
                slug,
                label: labelInput.value.trim() || slug,
                sensitivity: sensSelect.value,
              });
              if (!current()) return;
              if (res?.sphere) spheres = [...spheres.filter(x => x.slug !== res.sphere.slug), res.sphere];
              showToast(`Compartment "${slug}" saved`, { glyph: icon("circle-check", { size: 16 }) });
              renderNlComposer();
              renderConnectionsMatrix();
            } catch (err) {
              if (current()) { fail(err); showToast(err?.message || "Could not create compartment", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) }); }
            } finally {
              creatingSphere = false;
              if (current()) renderCompartments();
            }
          },
        },
          h("div", { class: "spheres-compartment-grid" },
            h("label", { class: "field" }, h("span", {}, "Slug"), slugInput),
            h("label", { class: "field" }, h("span", {}, "Display name"), labelInput),
            h("label", { class: "field" }, h("span", {}, "Sensitivity"), sensSelect)),
          h("div", { class: "ds-row" },
            h("button", { type: "submit", class: "small", disabled: creatingSphere }, creatingSphere ? "Adding…" : "Add compartment")))))
  }

  function renderProfiles() {
    const slugInput = h("input", { placeholder: "work-only", maxlength: 32, disabled: !isOwner || creatingProfile });
    const labelInput = h("input", { placeholder: "Business ChatGPT", maxlength: 60, disabled: !isOwner || creatingProfile });
    const modeSelect = h("select", { "aria-label": "Profile access mode", disabled: !isOwner || creatingProfile }, [
      h("option", { value: "read_only" }, "Read only"),
      h("option", { value: "read_write" }, "Read & write"),
    ]);
    const selectedSpheres = new Set(["work", "projects"]);

    profilesHost.replaceChildren(
      h("header", { class: "ds-settings-head" },
        h("div", {},
          h("h2", { id: "spheres-profiles-title" }, "Pre-scoped MCP connector URLs"),
          h("p", {}, "One-paste endpoints so Business ChatGPT, Personal ChatGPT, or Claude Desktop connect directly to pre-scoped compartments."))),
      h("div", { class: "ds-settings-row-full ds-stack" },
        profiles.length === 0
          ? h("p", { class: "field-hint" }, `No custom connector profiles yet. Default endpoint: ${origin}/mcp`)
          : profiles.map(p => h("article", { class: "ds-panel spheres-policy-row" },
              h("div", { class: "ds-panel-body spheres-policy-body" },
                h("div", { class: "ds-stack" },
                  h("div", { class: "ds-row" },
                    h("strong", {}, p.label || p.slug),
                    pill(p.accessMode === "read_only" ? "Read only" : "Read & write", { tone: p.accessMode === "read_only" ? "warning" : "accent" }),
                    ...(p.spheres || []).map(sp => pill(sp, { tone: "neutral" }))),
                  h("code", { class: "ds-code-scroll", tabindex: "0", role: "region", "aria-label": `Connector URL for ${p.label || p.slug}` }, p.mcpUrl || `${origin}/mcp/p/${p.slug}`)),
                h("div", { class: "ds-row spheres-policy-actions" },
                  button([icon("copy", { size: 14 }), "Copy URL"], () => void copyText(p.mcpUrl || `${origin}/mcp/p/${p.slug}`, "Connector URL copied"), { class: "small" }),
                  isOwner && button([icon("trash-2", { size: 14 }), "Delete"], async () => {
                    if (!current()) return;
                    try {
                      await api.deleteInteropProfile(p.slug);
                      if (!current()) return;
                      profiles = profiles.filter(x => x.slug !== p.slug);
                      showToast("Connector profile deleted", { glyph: icon("circle-check", { size: 16 }) });
                      renderProfiles();
                    } catch (err) {
                      if (current()) showToast(err?.message || "Could not delete profile", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) });
                    }
                  }, { class: "small danger" }))))),
        isOwner && h("form", {
          class: "ds-panel ds-stack spheres-profile-form",
          onsubmit: async event => {
            event.preventDefault();
            if (creatingProfile || !current()) return;
            const slug = slugInput.value.trim().toLowerCase();
            if (!slug) { slugInput.focus(); return; }
            creatingProfile = true;
            renderProfiles();
            try {
              const res = await api.createInteropProfile({
                slug,
                label: labelInput.value.trim() || slug,
                accessMode: modeSelect.value,
                spheres: [...selectedSpheres],
              });
              if (!current()) return;
              if (res?.profile) profiles = [res.profile, ...profiles.filter(x => x.slug !== res.profile.slug)];
              showToast(`Profile /mcp/p/${slug} created`, { glyph: icon("circle-check", { size: 16 }) });
            } catch (err) {
              if (current()) { fail(err); showToast(err?.message || "Could not create connector profile", { tone: "danger", glyph: icon("circle-alert", { size: 16 }) }); }
            } finally {
              creatingProfile = false;
              if (current()) renderProfiles();
            }
          },
        },
          h("div", { class: "ds-panel-body ds-stack" },
            h("div", { class: "workboard-form-grid" },
              h("label", { class: "field" }, h("span", {}, "Profile slug"), slugInput),
              h("label", { class: "field" }, h("span", {}, "Label"), labelInput),
              h("label", { class: "field" }, h("span", {}, "Access mode"), modeSelect)),
            h("div", { class: "ds-chip-row" },
              sphereNames().map(sp => {
                const cb = h("input", {
                  type: "checkbox",
                  checked: selectedSpheres.has(sp),
                  onchange: () => { if (cb.checked) selectedSpheres.add(sp); else if (selectedSpheres.size > 1) selectedSpheres.delete(sp); else cb.checked = true; },
                });
                return h("label", { class: "ds-choice-chip" }, cb, h("span", {}, sp));
              })),
            h("div", { class: "ds-row" }, h("button", { type: "submit", class: "small", disabled: creatingProfile }, creatingProfile ? "Creating…" : "Create scoped URL"))))));
  }

  function renderAll() {
    if (!current()) return;
    topNotice.replaceChildren(...(error ? [workNotice(error, { tone: "danger", action: button("Try again", () => load(), { class: "small" }) })] : []));
    renderNlComposer();
    renderPolicies();
    renderConnectionsMatrix();
    renderCompartments();
    renderProfiles();
  }

  async function load() {
    if (!current()) return;
    loading = true;
    error = "";
    renderAll();
    try {
      const [spheresRes, connRes, invRes, profRes] = await Promise.all([
        api.spheres(),
        api.interopConnections().catch(() => ({ connections: [] })),
        api.connections().catch(() => ({ connections: [] })),
        api.interopProfiles().catch(() => ({ profiles: [] })),
      ]);
      if (!current()) return;
      spheres = Array.isArray(spheresRes?.spheres) ? spheresRes.spheres : [];
      policies = Array.isArray(spheresRes?.policies) ? spheresRes.policies : [];
      const scopeById = new Map((Array.isArray(connRes?.connections) ? connRes.connections : []).map(s => [s.connectionId, s]));
      const baseList = Array.isArray(invRes?.connections)
        ? invRes.connections.filter(c => !c.archivedAt && /^(?:token:[1-9]\d{0,9}|oauth:[a-f0-9]{64})$/.test(String(c.id)))
        : [];
      const seen = new Set();
      const merged = [];
      for (const c of baseList) {
        seen.add(c.id);
        const scope = scopeById.get(c.id);
        merged.push({
          connectionId: c.id,
          label: scope?.label || c.displayName || c.sourceLabel || c.name || c.id,
          name: c.name,
          harness: c.harness || c.client?.harness,
          profileSlug: scope?.profileSlug || null,
          accessMode: scope?.accessMode || (c.canWrite === false ? "read_only" : "read_write"),
          spheres: Array.isArray(scope?.spheres) && scope.spheres.length ? scope.spheres : ["all"],
        });
      }
      for (const s of scopeById.values()) {
        if (!seen.has(s.connectionId)) merged.push(s);
      }
      connections = merged;
      profiles = Array.isArray(profRes?.profiles) ? profRes.profiles : [];
    } catch (err) {
      if (!current()) return;
      fail(err);
      error = err?.message || "Compartment settings could not be loaded.";
    } finally {
      loading = false;
      if (current()) renderAll();
    }
  }

  void load();

  return {
    element: root,
    refreshQuietly: () => { if (current() && !loading && !compiling && !confirming && !busyConnectionId && !busyPolicyId) void load(); },
    dispose: () => { disposed = true; motion(); },
  };
}
