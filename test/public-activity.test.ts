import { describe, expect, test } from "bun:test";
import { publicActivityEvents } from "../gateway/src/public-activity";
import { publicActivitySnapshot } from "../gateway/src/showcase-view";

const now = new Date("2026-10-25T12:00:00Z");
const options = { enabled: true, scope: "tenant-7:public-page", key: "server-only-test-key", now };
const row = { id: "private-action-id", agent: "private-owner@example.com", action_key: "private-logical-key", tool: "github.create_pull_request", resource: "https://github.com/private-org/private-repo/pull/42?token=private-token", status: "running", evidence: "reported", recorded_at: "2026-10-25T11:59:00Z", harness: "codex", source_label: "Private agent alias", summary: "Secret task title", task_title: "Secret repository", current_step: "Secret branch", outcome: "Secret results", detail: "Secret transcript", run_id: "private-run" };

describe("closed public activity projection", () => {
  test("publishes canonical Hermes and OpenClaw products from explicit aliases without private labels", () => {
    for (const [harness, product, label] of [["hermes-agent", "hermes", "Hermes"], ["Hermes Agent", "hermes", "Hermes"], ["hermes_agent", "hermes", "Hermes"], ["open-claw", "openclaw", "OpenClaw"], ["OpenClaw Gateway", "openclaw", "OpenClaw"]]) {
      const [event] = publicActivityEvents([{ ...row, harness, source_label: "Fleet private worker" }], options);
      expect(event.agent).toEqual({ product, label });
      expect(JSON.stringify(event)).not.toContain("Fleet private worker");
    }
    for (const harness of ["fleet-vm-new", "hermes-agent-compatible", "openclaw-mcp-proxy", "nous-hermes"]) expect(publicActivityEvents([{ ...row, harness, source_label: "Hermes Agent" }], options)[0].agent).toEqual({ product: "other", label: "Agent" });
  });
  test("publishes only fixed labels and opaque scoped identities, never source descriptions or resources", () => {
    const [event] = publicActivityEvents([row], options);
    expect(event).toEqual({ id: expect.stringMatching(/^[a-f0-9]{32}$/), agent: { product: "codex", label: "Codex" }, service: "github", action: "Creating a pull request", description: "The operation is shown without private resource names or contents.", status: "running", evidence: "reported", updatedAt: "2026-10-25T11:59:00.000Z" });
    for (const secret of ["private-", "private@", "Secret", "token=", "pull/42", "alias", "transcript", "github.com"]) expect(JSON.stringify(event)).not.toContain(secret);
    expect(publicActivityEvents([{ ...row, id: "new-lifecycle-event", status: "completed" }], options)[0].id).toBe(event.id);
    expect(publicActivityEvents([row], { ...options, scope: "tenant-8:public-page" })[0].id).not.toBe(event.id);
    expect(publicActivityEvents([row], { ...options, key: "different-server-key" })[0].id).not.toBe(event.id);
  });

  test("publishes Antigravity as its own fixed product while private aliases and lookalikes remain excluded", () => {
    const source = { ...row, harness: "antigravity", source_label: "Private Antigravity machine", tool: "agent.task", resource: null };
    const [event] = publicActivityEvents([source], options);
    expect(event.agent).toEqual({ product: "antigravity", label: "Antigravity" });
    expect(JSON.stringify(event)).not.toContain("Private Antigravity machine");
    for (const harness of ["antigravity-compatible", "antigravity-private-machine"]) {
      expect(publicActivityEvents([{ ...source, harness, source_label: "Antigravity" }], options)[0].agent).toEqual({ product: "other", label: "Agent" });
    }
    const profile = { slug: "public-page", displayName: "Ada", bio: "", published: true, showActivity: true };
    const snapshot = publicActivitySnapshot(profile, { products: [{ product: "antigravity", agents: 1, actions: 7 }], working_products: [{ product: "antigravity", agents: 1 }] }, now, { rows: [source], scope: options.scope, key: options.key, tokens: { products: [{ product: "antigravity", tokens: 12 }] } });
    expect(snapshot.agents).toEqual([{ product: "antigravity", label: "Antigravity", agents: 1, actions: 7 }]);
    expect(snapshot.live.workingProducts).toEqual([{ product: "antigravity", label: "Antigravity", agents: 1 }]);
    expect(snapshot.tokens.agents).toEqual([{ product: "antigravity", label: "Antigravity", tokens: 12 }]);
  });

  test("unknown products and provider lookalikes stay generic without inheriting private labels", () => {
    for (const resource of ["https://github.com.evil.example/private-repo", "https://github-example.com/private-repo", "mcp://github-lookalike/private-repo"]) {
      const [event] = publicActivityEvents([{ ...row, harness: "private-agent-name", source_label: "GitHub", resource }], options);
      expect(event.agent).toEqual({ product: "other", label: "Agent" });
      expect(event.service).toBe(resource.startsWith("https:") ? "browser" : "code");
      expect(event.action).toBe("Creating a pull request");
    }
    expect(publicActivityEvents([{ ...row, resource: "/Users/private-owner/private-repo/secret.ts" }], options)[0].service).toBe("files");
    expect(publicActivityEvents([{ ...row, resource: "engram://secret-query", tool: "search" }], options)[0].action).toBe("Searching memory");
    expect(publicActivityEvents([{ ...row, resource: null, tool: "search" }], options)[0].service).toBe("memory");
    expect(publicActivityEvents([{ ...row, resource: null, tool: "private_github_proxy.search" }], options)[0].service).toBe("other");
    const git = publicActivityEvents([{ ...row, resource: "repo:private-owner/private-repo", tool: "custom.operation" }], options)[0];
    expect([git.service, git.action]).toEqual(["git", "Git activity"]);
  });

  test("fresh receipt evidence bounds running state; malformed receipts and evidence never become events", () => {
    expect(publicActivityEvents([{ ...row, recorded_at: "2026-10-25T11:45:00Z" }], options)[0].status).toBe("running");
    expect(publicActivityEvents([{ ...row, recorded_at: "2026-10-25T11:44:59Z" }], options)[0].status).toBe("stale");
    expect(publicActivityEvents([{ ...row, recorded_at: "2026-10-25T12:01:00Z" }], options)[0].status).toBe("stale");
    for (const recorded_at of [null, undefined, "", "invalid", "0", {}, 42]) expect(publicActivityEvents([{ ...row, recorded_at }], options)).toEqual([]);
    for (const bad of [{ evidence: "verified" }, { status: "success" }, { id: "" }]) expect(publicActivityEvents([{ ...row, ...bad }], options)).toEqual([]);
    expect(publicActivityEvents([{ ...row, evidence: "observed", status: "failed" }], options)[0].evidence).toBe("observed");
  });

  test("known operations use closed status-aware templates while lookalike namespaces never supply labels", () => {
    const cases = [
      ["search", "Searched memory"], ["recall", "Recalled saved context"], ["get_page", "Read a memory page"], ["list_pages", "Listed memory pages"],
      ["remember", "Saved a decision or note"], ["put_page", "Updated a memory page"], ["add_tag", "Tagged a memory page"],
      ["add_link", "Linked memory pages"], ["add_timeline_entry", "Added a timeline entry"],
      ["checkpoint_task", "Saved a task handoff"], ["find_tasks", "Searched task handoffs"], ["resume_task", "Loaded a task handoff"],
      ["agent.task", "Completed a task"],
      ["files.read", "Read a file"], ["files.write", "Wrote a file"], ["browser.navigate", "Browsed a page"],
      ["browser.screenshot", "Took a screenshot"], ["terminal.execute", "Ran a command"], ["shell.execute", "Ran a command"],
      ["github.create_pull_request", "Created a pull request"], ["mcp__github__get_pull_request", "Read a pull request"],
      ["github.merge_pull_request", "Merged a pull request"], ["github.create_issue", "Created an issue"],
      ["github.get_issue", "Read issues"], ["email.create_draft", "Drafted an email"], ["email.send", "Sent an email"],
      ["calendar.list_events", "Read calendar events"], ["calendar.create_event", "Created a calendar event"],
      ["cloud.deploy", "Deployed a service"], ["cloud.restart_service", "Restarted a service"],
      ["docs.read", "Read a document"], ["docs.edit", "Edited a document"], ["database.query", "Queried a database"],
    ];
    for (const [tool, action] of cases) expect(publicActivityEvents([{ ...row, tool, status: "completed" }], options)[0].action).toBe(action);
    expect(publicActivityEvents([{ ...row, tool: "email.create_draft" }], options)[0].action).toBe("Drafting an email");
    expect(publicActivityEvents([{ ...row, tool: "email.send", status: "failed" }], options)[0].action).toBe("Attempted to send an email");
    for (const tool of ["mcp__github-lookalike__create_pull_request", "mcp__private__github_create_pull_request", "private_github.create_pull_request", "github.create_pull_request_private_repo", "github.com/create_pull_request"]) {
      const event = publicActivityEvents([{ ...row, tool, resource: null }], options)[0];
      expect(event.service).toBe("other");
      expect(event.action).toBe("Agent activity");
      expect(JSON.stringify(event)).not.toContain(tool);
    }
    for (const [tool, service] of [["cloud.restart_service", "cloud"], ["database.query", "data"], ["shell.execute", "code"]]) expect(publicActivityEvents([{ ...row, tool, resource: "custom://private-resource" }], options)[0].service).toBe(service);
  });

  test("distinguishes task reports from memory operations without publishing task or memory text", () => {
    for (const [status, action] of [["running", "Working on a task"], ["completed", "Completed a task"], ["failed", "Task needs attention"]]) {
      const event = publicActivityEvents([{ ...row, tool: "agent.task", resource: null, status, description: "secret-public-looking-text" }], options)[0];
      expect(event).toMatchObject({ action, status, service: "tasks", description: "A task status update. Its title, steps and results are private." });
      for (const secret of ["secret-public-looking-text", "Secret task title", "Secret repository", "Secret branch", "Secret results"]) expect(JSON.stringify(event)).not.toContain(secret);
    }
    const stale = publicActivityEvents([{ ...row, tool: "agent.task", resource: null, recorded_at: "2026-10-25T11:00:00Z" }], options)[0];
    expect([stale.action, stale.status]).toEqual(["Working on a task", "stale"]);
    const lookup = publicActivityEvents([{ ...row, tool: "get_page", resource: "engram://private-page", status: "completed", title: "Private page title", description: "Private memory content", query: "secret lookup query" }], options)[0];
    expect(lookup).toMatchObject({ action: "Read a memory page", description: "A saved memory page. Its title and contents are private." });
    for (const secret of ["private-page", "Private page title", "Private memory content", "secret lookup query"]) expect(JSON.stringify(lookup)).not.toContain(secret);
    for (const tool of ["get_page", "list_pages", "recall", "remember", "put_page", "add_tag", "add_link", "checkpoint_task", "find_tasks", "resume_task"]) {
      const event = publicActivityEvents([{ ...row, tool: `mcp__engram__${tool}`, resource: null, status: "completed" }], options)[0];
      expect(event.action).not.toBe("Agent activity");
      expect(event.description).toContain("private");
    }
  });

  test("requires explicit public opt-in and bounds the newest logical events", () => {
    const rows = Array.from({ length: 30 }, (_, index) => ({ ...row, id: `private-${index}`, action_key: `private-key-${index}`, recorded_at: new Date(now.getTime() - index * 1000) }));
    const events = publicActivityEvents([...rows.reverse(), rows[0]], options);
    expect(events).toHaveLength(20);
    expect(events[0].updatedAt).toBe(now.toISOString());
    expect(new Set(events.map(event => event.id)).size).toBe(20);
    expect(publicActivityEvents(rows, { ...options, enabled: false })).toEqual([]);
    expect(publicActivityEvents(rows, { ...options, scope: "" })).toEqual([]);
    expect(publicActivityEvents(rows, { ...options, key: "" })).toEqual([]);
    const profile = { slug: "public-page", displayName: "Ada", bio: "", published: true };
    expect(publicActivitySnapshot(profile, {}, now, { rows, scope: options.scope, key: options.key }).activity).toEqual({ enabled: false, events: [] });
    const preview = publicActivitySnapshot(profile, {}, now, { rows, scope: options.scope, key: options.key, preview: true });
    expect(preview.activity.enabled).toBe(false);
    expect(preview.activity.events).toHaveLength(20);
    const publicValue = publicActivitySnapshot({ ...profile, showActivity: true }, {}, now, { rows: rows.map(value => ({ ...value, summary: "private-source-sentinel".repeat(10_000), source_label: "private-source-sentinel".repeat(10_000) })), scope: options.scope, key: options.key });
    expect(Buffer.byteLength(JSON.stringify(publicValue))).toBeLessThan(16_000);
    expect(JSON.stringify(publicValue)).not.toContain("private-source-sentinel");
  });

  test("memory page reads disclose only a fixed context kind from canonical allowlisted prefixes", () => {
    for (const [prefix, kind] of [["projects", "project context"], ["decisions", "saved decisions"], ["notes", "notes"], ["meetings", "meeting notes"], ["people", "people context"], ["companies", "company context"]]) {
      for (const tool of ["get_page", "memory.get_page", "engram/get_page", "mcp__engram__get_page"]) {
        for (const [status, action] of [["running", `Reading ${kind}`], ["completed", `Read ${kind}`], ["failed", `Attempted to read ${kind}`]]) {
          const event = publicActivityEvents([{ ...row, tool, status, resource: `engram://${prefix}/private-page/secret-topic`, title: "Secret title", query: "Secret query" }], options)[0];
          expect(event).toMatchObject({ action, description: `A saved page of ${kind}. Its title and contents are private.`, service: "memory" });
          for (const secret of [`engram://${prefix}`, "private-page", "secret-topic", "Secret title", "Secret query"]) expect(JSON.stringify(event)).not.toContain(secret);
        }
      }
    }
    const encoded = publicActivityEvents([{ ...row, tool: "get_page", resource: "engram://projects/private%2Dpage/%E6%96%87%E6%A1%A3", status: "completed" }], options)[0];
    expect(encoded.action).toBe("Read project context");
    for (const secret of ["private-page", "%2D", "文档", "%E6"]) expect(JSON.stringify(encoded)).not.toContain(secret);
    const stale = publicActivityEvents([{ ...row, tool: "get_page", resource: "engram://projects/private-page", recorded_at: "2026-10-25T11:00:00Z" }], options)[0];
    expect([stale.action, stale.status]).toEqual(["Reading project context", "stale"]);
  });

  test("unknown prefixes, ambiguous paths and operations other than exact memory reads stay generic", () => {
    for (const resource of [
      "engram://private-projects/private-page", "engram://projects.evil/private-page", "engram://projects@evil/private-page", "engram://projects:443/private-page",
      "engram://%70rojects/private-page", "ENGRAM://projects/private-page", "memory://projects/private-page", "https://projects/private-page", "projects/private-page",
      "engram://projects", "engram://projects/", "engram://projects//private-page", "engram://projects/private-page/", "engram://projects/../private-page", "engram://projects/%2e%2e/private-page",
      "engram://projects/private%2Fpage", "engram://projects/private%5Cpage", "engram://projects/private%252Fpage", "engram://projects/private%3Fquery", "engram://projects/private%23fragment", "engram://projects/private%00page",
      "engram://projects/private%ZZpage", "engram://projects/private%E0%A4page", "engram://projects/private-page?secret=query", "engram://projects/private-page#secret", "engram://projects/private\npage",
    ]) {
      const event = publicActivityEvents([{ ...row, tool: "get_page", resource, status: "completed" }], options)[0];
      expect(event.action).toBe("Read a memory page");
      expect(event.description).toBe("A saved memory page. Its title and contents are private.");
      for (const secret of ["private-page", "private%", "secret=query"]) expect(JSON.stringify(event)).not.toContain(secret);
    }
    for (const tool of ["search", "recall", "put_page", "notion.get_page", "mcp__private_engram__get_page", "get_page_private"]) {
      const event = publicActivityEvents([{ ...row, tool, resource: "engram://projects/private-page", status: "completed" }], options)[0];
      expect(event.action).not.toBe("Read project context");
      expect(event.description).not.toContain("project context");
      expect(JSON.stringify(event)).not.toContain("private-page");
    }
  });
});
