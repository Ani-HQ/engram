import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connectionAgents, connectionSetupView } from "./connection-setup-view.js";
import { agentSources } from "./tooling.js";
import { connectionSetupPrompt } from "./onboarding-model.js";

class Element {
  tag: string; attrs: Record<string, string> = {}; children: Element[] = []; events: Record<string, Function> = {};
  value = ""; text = ""; open = false; isConnected = true; parentNode?: Element; reportValidity?: () => boolean;
  constructor(tag: string, text = "") { this.tag = tag; this.text = text; }
  setAttribute(key: string, value: string) { this.attrs[key] = value; if (key === "open") this.open = true; }
  addEventListener(key: string, action: Function) { this.events[key] = action; }
  append(...children: Element[]) { for (const child of children) { child.parentNode = this; this.children.push(child); } }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  fire(type: string) { return this.events[type]?.({ preventDefault() {}, currentTarget: this, target: this }); }
}
const nodes = (node: Element): Element[] => [node, ...node.children.flatMap(nodes)];
const find = (node: Element, predicate: (item: Element) => boolean) => nodes(node).find(predicate)!;
const focus = (node: Element, key: string) => find(node, item => item.attrs["data-connection-focus"] === key);
const tab = (node: Element) => focus(node, "help");
const disclosure = (node: Element, key: "key" | "prompt") => focus(node, `${key}-toggle`).parentNode!;
const original = { Node: globalThis.Node, document: globalThis.document };
beforeEach(() => Object.assign(globalThis, { Node: Element, document: { createElement: (tag: string) => new Element(tag), createElementNS: (_: string, tag: string) => new Element(tag), createTextNode: (text: string) => new Element("#text", text) } }));
afterEach(() => Object.assign(globalThis, original));
const endpoint = "https://engram.example/custom/mcp";
const render = (options: Record<string, unknown> = {}) => connectionSetupView({ endpoint, ...options }) as Element;

describe("generic connection composer", () => {
  test("starts with the setup prompt and secondary endpoint copy, with optional sections closed", () => {
    let refreshes = 0;
    const copied: unknown[] = [];
    const view = render({ onDone: () => { refreshes++; }, copyControl: (label: string, value: string, attrs: unknown) => { copied.push({ label, value, attrs }); return new Element("button", label); } });
    expect(find(view, node => node.attrs.id === "detail-title").textContent).toBe("Connect an agent");
    expect(find(view, node => node.tag === "code").textContent).toBe(endpoint);
    expect(copied).toEqual([
      { label: "Copy endpoint", value: endpoint, attrs: { class: "small", "data-connection-focus": "endpoint" } },
      { label: "Copy setup prompt", value: connectionSetupPrompt(endpoint), attrs: { class: "primary small", "data-connection-focus": "prompt" } },
    ]);
    expect(find(view, node => node.attrs.class?.includes("connection-setup-endpoint"))).toBeDefined();
    expect(disclosure(view, "key").open).toBe(false); expect(disclosure(view, "prompt").open).toBe(false);
    expect(tab(view).attrs).toMatchObject({ role: "tab", "aria-selected": "true", id: "connection-tab-any" });
    expect(nodes(view).filter(node => node.attrs.role === "tab")).toHaveLength(connectionAgents.length + 1);
    expect(view.textContent).toContain("Copy this setup prompt into your agent");
    expect(view.textContent).toContain("refresh Connections to see its client name when available");
    focus(view, "refresh").fire("click"); expect(refreshes).toBe(1);
  });

  test("the review preview matches the copied workspace-pinned prompt and excludes unrelated dialog state", () => {
    const workspace = { id: 42, name: 'Project "A"', token: "eng_NOT_WORKSPACE_DATA" };
    const copies = (options: Record<string, unknown>) => {
      const copied: { label: string; value: string }[] = [];
      const view = render({ workspace, ...options, copyControl: (label: string, value: string) => { copied.push({ label, value }); return new Element("button", label); } });
      return { view, prompt: copied.find(item => item.label === "Copy setup prompt")!.value };
    };
    const plain = copies({});
    const withHelp = copies({ draft: { name: "Do not copy this name", harness: "cursor", sourceLabel: "Do not copy this source", token: "eng_NOT_A_PROMPT" } });
    expect(withHelp.prompt).toBe(plain.prompt); expect(plain.prompt).toBe(connectionSetupPrompt(endpoint, workspace));
    const preview = find(withHelp.view, node => node.tag === "pre" && node.attrs["aria-label"] === "Connection setup prompt");
    expect(preview.textContent).toBe(withHelp.prompt); expect(preview.attrs).toMatchObject({ tabindex: "0", role: "region" });
    expect(disclosure(withHelp.view, "prompt").open).toBe(false);
    for (const privateValue of ["eng_NOT_WORKSPACE_DATA", "eng_NOT_A_PROMPT", "Do not copy this name", "Do not copy this source", "codex", "cursor"]) expect(withHelp.prompt).not.toContain(privateValue);
    const data = JSON.parse(withHelp.prompt.split("Connection data (JSON):\n")[1].split("\n\n")[0]);
    expect(data).toEqual({ endpoint, workspace: { id: 42, name: 'Project "A"' } });
  });

  test("creates a key without choosing an agent and submits no display-source metadata", () => {
    const submitted: unknown[] = [];
    const view = render({ keyExpanded: true, draft: { name: "Work laptop", canWrite: false, harness: "codex", sourceLabel: "Manual source" }, onSubmit: (value: unknown) => submitted.push(value) });
    expect(disclosure(view, "key").open).toBe(true);
    expect(focus(view, "name").attrs).toMatchObject({ name: "agent-name", required: "", maxlength: "100", autocomplete: "off" });
    expect(focus(view, "permission").value).toBe("read");
    find(view, node => node.tag === "form").fire("submit");
    expect(submitted).toEqual([{ name: "Work laptop", canWrite: false }]);
  });

  test("selecting optional help has no effect on key drafts or credential payloads", () => {
    const chosen: string[] = [], drafts: unknown[] = [], submitted: unknown[] = [];
    const view = render({ helpExpanded: true, draft: { name: "Personal computer", canWrite: false }, onHelpChoose: (value: string) => chosen.push(value), onDraft: (value: unknown) => drafts.push(value), onSubmit: (value: unknown) => submitted.push(value) });
    focus(view, "help-codex").fire("click"); tab(view).fire("click");
    expect(chosen).toEqual(["codex"]); expect(drafts).toEqual([]);
    find(view, node => node.tag === "form").fire("submit");
    expect(submitted).toEqual([{ name: "Personal computer", canWrite: false }]);
  });

  test("OAuth setup help remains optional while access-key creation stays available", () => {
    for (const helpAgentId of ["claude", "chatgpt", "grok", "muse"]) {
      const view = render({ helpAgentId, helpExpanded: true });
      expect(view.textContent).toContain("add Edith as a custom MCP connector with the endpoint above");
      expect(view.textContent).toContain("sign in to your Edith workspace");
      expect(view.textContent).toContain("this Edith installation support OAuth");
      expect(nodes(view).filter(node => node.tag === "form")).toHaveLength(1);
      expect(nodes(view).some(node => node.tag === "pre" && node.attrs["aria-label"]?.includes("MCP configuration example"))).toBe(false);
      expect(disclosure(view, "key").open).toBe(false);
      expect(tab(view).attrs.id).toBe(`connection-tab-${helpAgentId}`);
    }
  });

  test("key-client help uses configuration examples with placeholders, never draft credentials", () => {
    for (const helpAgentId of ["codex", "vscode", "cline", "grok-bot", "muse-code", "other"]) {
      const view = render({ helpAgentId, helpExpanded: true, draft: { name: "Office", token: "eng_NEVER_RENDER_THIS" } });
      const example = find(view, node => node.tag === "pre" && node.attrs["aria-label"]?.includes("MCP configuration example"));
      expect(example.textContent).toContain(endpoint); expect(example.textContent).toContain("<access-token>");
      expect(view.textContent).not.toContain("eng_NEVER_RENDER_THIS");
      expect(example.attrs.tabindex).toBe("0"); expect(example.attrs["aria-label"]).toContain("MCP configuration example");
      if (helpAgentId === "codex") expect(example.textContent).toContain("[mcp_servers.engram]");
      if (helpAgentId === "vscode") expect(example.textContent).toContain('"servers"');
    }
  });

  test("preserves the full source catalog only as optional setup help", () => {
    for (const [id] of agentSources) expect(connectionAgents.some(agent => agent.id === id)).toBe(true);
    expect(new Set(connectionAgents.map(agent => agent.id)).size).toBe(connectionAgents.length);
    expect(connectionAgents.at(-1)?.id).toBe("other");
    const view = render({ helpAgentId: "hermes" });
    expect(tab(view).attrs.id).toBe("connection-tab-hermes");
    expect(nodes(view).filter(node => node.tag === "select")).toHaveLength(1);
    expect(nodes(view).filter(node => node.tag === "select" && node.attrs.required !== undefined)).toHaveLength(0);
    expect(nodes(view).filter(node => node.attrs["aria-selected"] === "true")).toHaveLength(1);
  });

  test("personal agent setup guidance scopes credentials to the personal sphere", () => {
    const view = render({ helpAgentId: "instinct", helpExpanded: true });
    expect(view.textContent).toContain("Create a scoped access key");
    expect(view.textContent).toContain("personal sphere");
    expect(view.textContent).toContain("Verify with whoami");
    expect(tab(view).attrs.id).toBe("connection-tab-instinct");
  });

  test("disclosure callbacks preserve independently controlled open states", () => {
    const keyStates: boolean[] = [];
    const view = render({ keyExpanded: true, onKeyToggle: (value: boolean) => keyStates.push(value) });
    const key = disclosure(view, "key");
    expect(key.open).toBe(true);
    key.open = false; key.fire("toggle");
    expect(keyStates).toEqual([false]);
    const rerendered = render({ keyExpanded: keyStates.at(-1) });
    expect(disclosure(rerendered, "key").open).toBe(false);
  });

  test("retains drafts and submits only when native validation succeeds", () => {
    const drafts: unknown[] = [], submitted: unknown[] = [];
    const view = render({ draft: { name: "Work machine", canWrite: false }, onDraft: (value: unknown) => drafts.push(value), onSubmit: (value: unknown) => submitted.push(value) });
    const name = focus(view, "name"), permission = focus(view, "permission"), form = find(view, node => node.tag === "form");
    expect(name.value).toBe("Work machine"); expect(permission.value).toBe("read");
    name.value = "Home machine"; name.fire("input"); permission.value = "write"; permission.fire("change");
    expect(drafts).toEqual([{ name: "Home machine", canWrite: false }, { name: "Home machine", canWrite: true }]);
    form.reportValidity = () => false; form.fire("submit"); expect(submitted).toHaveLength(0);
    form.reportValidity = () => true; form.fire("submit"); expect(submitted).toEqual([{ name: "Home machine", canWrite: true }]);
  });

  test("queued disclosure events from a replaced dialog cannot overwrite current open state", () => {
    const events: boolean[] = [];
    const view = render({ keyExpanded: true, onKeyToggle: (value: boolean) => events.push(value) });
    for (const key of ["key"] as const) {
      const section = disclosure(view, key);
      section.isConnected = false; section.open = false; section.fire("toggle");
    }
    expect(events).toEqual([]);
  });

  test("pending issuance opens the key section and blocks duplicate submission or editor changes", () => {
    let calls = 0;
    const count = () => { calls++; };
    const view = render({ busy: true, onHelpChoose: count, onDraft: count, onSubmit: count, onDone: count });
    expect(view.attrs["aria-busy"]).toBe("true"); expect(disclosure(view, "key").open).toBe(true);
    expect(focus(view, "help").attrs.disabled).toBe(""); expect(focus(view, "name").attrs.readonly).toBe("");
    expect(focus(view, "permission").attrs.disabled).toBe(""); expect(focus(view, "submit").attrs.disabled).toBe(""); expect(focus(view, "refresh").attrs.disabled).toBe("");
    expect(find(view, node => node.attrs.role === "status").textContent).toContain("Creating access key");
    focus(view, "help-codex").fire("click"); focus(view, "name").fire("input"); focus(view, "permission").fire("change"); focus(view, "refresh").fire("click");
    find(view, node => node.tag === "form").fire("submit"); expect(calls).toBe(0);
  });

  test("issuance errors open the key section, link feedback, and keep entered values", () => {
    const view = render({ helpAgentId: "cursor", draft: { name: "My project", canWrite: false }, error: "The key could not be created. Try again." });
    expect(disclosure(view, "key").open).toBe(true);
    expect(find(view, node => node.attrs.role === "alert").textContent).toContain("could not be created");
    expect(tab(view).attrs.id).toBe("connection-tab-cursor"); expect(focus(view, "name").value).toBe("My project"); expect(focus(view, "permission").value).toBe("read");
    expect(focus(view, "name").attrs["aria-describedby"]).toContain("connection-create-feedback"); expect(focus(view, "submit").attrs.disabled).toBeUndefined();
  });

  test("invalid endpoints cannot be copied or used for key issuance", () => {
    for (const endpoint of ["javascript:alert(1)", "https://user:secret@example.com/mcp", "http://remote.example/mcp", "https://engram.example/mcp?token=secret"]) {
      let copied = false;
      const view = render({ endpoint, copyControl: () => { copied = true; return new Element("button"); } });
      expect(view.textContent).toContain("Connection instructions are unavailable");
      expect(nodes(view).some(node => node.tag === "form" || node.tag === "code")).toBe(false); expect(copied).toBe(false);
    }
    const local = render({ endpoint: "http://localhost:8107/mcp/" });
    expect(find(local, node => node.tag === "code").textContent).toBe("http://localhost:8107/mcp");
  });

  test("missing or unrecognized help does not block the generic flow or expose workflow setup", () => {
    for (const helpAgentId of ["", "unknown-product"]) {
      const view = render({ helpAgentId });
      expect(tab(view).attrs.id).toBe("connection-tab-any");
      expect(nodes(view).some(node => node.tag === "form")).toBe(true);
      expect(find(view, node => node.tag === "code").textContent).toBe(endpoint);
      for (const text of ["Private skills", "Copy skill setup prompt", "npx", "Copy save prompt", "Set up or repair memory workflow", "Copy connection check"]) expect(view.textContent).not.toContain(text);
    }
  });
  test("client tabs carry product marks and arrow keys choose the next client", () => {
    const chosen: string[] = [];
    const view = render({ helpAgentId: "codex", onHelpChoose: (value: string) => chosen.push(value) });
    const tabs = nodes(view).filter(node => node.attrs.role === "tab");
    expect(tabs[0].textContent).toBe("Any agent");
    expect(tabs.every(item => item.children[0]?.attrs.class?.includes("ds-mark"))).toBe(true);
    expect(tabs.filter(item => item.attrs.tabindex === "0").map(item => item.attrs.id)).toEqual(["connection-tab-codex"]);
    const list = find(view, node => node.attrs.role === "tablist");
    for (const key of ["ArrowRight", "ArrowLeft", "Home", "End", "a"]) list.events.keydown({ key, preventDefault() {} });
    const index = connectionAgents.findIndex(agent => agent.id === "codex") + 1;
    expect(chosen).toEqual([connectionAgents[index].id, connectionAgents[index - 2].id, "", "other"]);
    expect(find(view, node => node.attrs.role === "tabpanel").attrs["aria-labelledby"]).toBe("connection-tab-codex");
  });
});
