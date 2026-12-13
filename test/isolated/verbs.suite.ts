import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { runWithContext } from "../../gateway/src/context";
import { DEFAULT_POLICIES, normalizeToken } from "../../gateway/src/policies";
import type postgres from "postgres";

process.env.ENGRAM_DB_URL_TEMPLATE ??= "postgresql://postgres:postgres@localhost:1/__DB__";

const pageHashes = new Map<string, string>();
// Direct fixture/interloper writes are versioned too. A stale read must never
// accidentally keep the old hash after the fake's content has changed.
class FixturePages extends Map<string, string> {
  override set(slug: string, content: string): this {
    pageHashes.set(slug, createHash("sha256").update(content).digest("hex"));
    return super.set(slug, content);
  }
  override delete(slug: string): boolean { pageHashes.delete(slug); return super.delete(slug); }
  override clear(): void { pageHashes.clear(); super.clear(); }
}
const pages = new FixturePages();
const calls: any[] = [];
const auditCalls: any[] = [];
let searchHits: any[] = [];

// gbrain strips frontmatter out of compiled_truth, so the fake does too — remember
// appends to the body it is handed back, not to the raw file it wrote.
function compiledTruth(content: string): string {
  return content.replace(/^---\n[\s\S]*?\n---\n+/, "");
}

const brain = {
  async listTools() {
    return { tools: [] };
  },
  async callTool(request: any) {
    calls.push(request);
    const args = request.arguments ?? {};
    if (request.name === "get_page") {
      const stored = pages.get(args.slug);
      if (stored === undefined) {
        return { content: [{ type: "text", text: `page not found: ${args.slug}` }], isError: true };
      }
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            id: 1,
            slug: args.slug,
            type: "note",
            title: stored.match(/^title: "(.*)"$/m)?.[1] ?? "",
            compiled_truth: compiledTruth(stored),
            content_hash: pageHashes.get(args.slug),
            timeline: "",
            frontmatter: {},
            tags: [],
          }),
        }],
      };
    }
    if (request.name === "put_page") {
      if (Object.prototype.hasOwnProperty.call(args, "expected_hash")) {
        const matches = args.expected_hash === null
          ? !pages.has(args.slug)
          : typeof args.expected_hash === "string" && /^[a-f0-9]{64}$/.test(args.expected_hash) &&
            pages.has(args.slug) && pageHashes.get(args.slug) === args.expected_hash;
        if (!matches) return { content: [{ type: "text", text: "ENGRAM_CAS_CONFLICT" }], isError: true };
      }
      pages.set(args.slug, args.content);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ slug: args.slug, status: "created_or_updated", chunks: 1 }),
        }],
      };
    }
    if (request.name === "search") {
      return {
        content: [{ type: "text", text: JSON.stringify(searchHits.slice(0, args.limit ?? 10)) }],
      };
    }
    if (request.name === "list_pages") {
      return {
        content: [{ type: "text", text: JSON.stringify([...pages.keys()].map(slug => ({ slug }))) }],
      };
    }
    return { content: [{ type: "text", text: "{}" }] };
  },
};

// Spread the real module: mock.module is process-global, so listing only the export
// this suite needs would delete the others for every file evaluated after it.
const realBrain = await import("../../gateway/src/brain");

mock.module("../../gateway/src/brain", () => ({
  ...realBrain,
  brainClient: () => brain,
}));

// Spread for the same reason as the others, and override the two provenance
// readers explicitly: the real ones query Postgres, which no unit test wants.
const realAudit = await import("../../gateway/src/audit");

mock.module("../../gateway/src/audit", () => ({
  ...realAudit,
  audit: async (...args: any[]) => {
    auditCalls.push(args);
  },
  provenance: async () => ({ origin: null, contributors: [] }),
  provenanceFor: async () => new Map(),
}));

const realEntries = await import("../../gateway/src/memory-entries");
mock.module("../../gateway/src/memory-entries", () => ({
  ...realEntries,
  upsertMemoryEntry: async () => null,
  markRolledEntries: async () => {},
}));

const realWrite = await import("../../gateway/src/reflex/write");
mock.module("../../gateway/src/reflex/write", () => ({
  ...realWrite,
  suggestTopic: async () => null,
  afterRemember: async () => {},
}));

// This suite exercises the read/modify/write algorithm in an in-memory brain.
// Real PostgreSQL advisory locking is exercised by the isolated integration run.
const realCoordination = await import("../../gateway/src/write-coordination");
let fixtureWriteTail: Promise<void> = Promise.resolve();
mock.module("../../gateway/src/write-coordination", () => ({
  ...realCoordination,
  async withMemoryWriteLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = fixtureWriteTail;
    let release!: () => void;
    fixtureWriteTail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await work(); } finally { release(); }
  },
}));

const realContextAccess = await import("../../gateway/src/context-sharing-access");
mock.module("../../gateway/src/context-sharing-access", () => ({ ...realContextAccess, listApprovedTeamItems: async () => [] }));
const realUsage = await import("../../gateway/src/memory-usage");
mock.module("../../gateway/src/memory-usage", () => ({ ...realUsage, applyContextBudget: async (_token: any, _name: any, _args: any, result: any) => result }));
const realConformal = await import("../../gateway/src/conformal-scoping");
mock.module("../../gateway/src/conformal-scoping", () => ({
  ...realConformal,
  evaluateWriteScoping: async () => null,
  quarantineWriteEntry: async () => ({ reviewId: null }),
  recordSessionRead: async () => {},
}));
const realPolicyCompiler = await import("../../gateway/src/policy-compiler");
mock.module("../../gateway/src/policy-compiler", () => ({
  ...realPolicyCompiler,
  listScopingPolicies: async () => [],
  listWorkspaceSpheres: async () => realPolicyCompiler.BUILTIN_SPHERES ?? [],
}));
const { callTool: scopedCallTool, slugForRemember, shrinkToolDef, SERVER_INSTRUCTIONS } =
  await import("../../gateway/src/proxy");

const token = normalizeToken({ name: "agent", orgId: 7, canWrite: true });
const fixtureOrg = { id: 7, name: "Fixture", slug: "fixture", kind: "team" as const, brainDb: "brain_org_7", dataDb: "brain_org_7", homeDir: "org-7", policies: DEFAULT_POLICIES };
function callTool(raw: { name: string }, name: string, args: Record<string, unknown>) {
  const actor = normalizeToken({ ...raw, orgId: 7, canWrite: true });
  return runWithContext({ org: fixtureOrg, token: actor, dataSql: {} as postgres.Sql }, () => scopedCallTool(actor, name, args));
}

function hit(overrides: Record<string, unknown> = {}) {
  return {
    slug: "notes/x",
    page_id: 1,
    title: "X",
    type: "note",
    chunk_text: "word ".repeat(400),
    score: 1,
    source_id: "default",
    effective_date: "2026-08-15",
    ...overrides,
  };
}

function payload(result: any) {
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  pages.clear();
  calls.length = 0;
  auditCalls.length = 0;
  searchHits = [];
});

describe("remember", () => {
  test("creates the page when it does not exist yet", async () => {
    const result = await callTool(token, "remember", {
      text: "Chose Bun over Node for the gateway.",
      topic: "Engram Gateway",
    });

    expect(payload(result)).toEqual({
      ok: true,
      slug: "projects/engram-gateway",
      appended: false,
    });
    const written = pages.get("projects/engram-gateway")!;
    expect(written).toContain("title: \"Engram Gateway\"");
    expect(written).toContain("Chose Bun over Node for the gateway.");
    expect(written).toMatch(/- \d{4}-\d{2}-\d{2}T[\d:.]+Z — Chose Bun/);
    expect(calls.find(call => call.name === "put_page").arguments.expected_hash).toBeNull();
    expect(pageHashes.get("projects/engram-gateway")).toMatch(/^[a-f0-9]{64}$/);
    expect(auditCalls.map(call => [call[1], call[3]])).toEqual([["remember", "ok"]]);
  });

  test("appends to an existing topic instead of overwriting it", async () => {
    await callTool(token, "remember", { text: "first decision", topic: "gateway" });
    const result = await callTool(token, "remember", { text: "second decision", topic: "gateway" });

    expect(payload(result).appended).toBe(true);
    const written = pages.get("projects/gateway")!;
    expect(written).toContain("first decision");
    expect(written).toContain("second decision");
    // One header, two bullets: the log grows, the page is not recreated each time,
    // and the title survives the round trip through frontmatter-free compiled_truth.
    expect(written.match(/^---$/gm)?.length).toBe(2);
    expect(written.match(/^- \d{4}/gm)?.length).toBe(2);
    expect(written).toContain("title: \"gateway\"");
    expect(written.match(/^# gateway$/gm)?.length).toBe(1);
  });

  test("derives a dated notes slug when no topic is given", async () => {
    const result = await callTool(token, "remember", {
      text: "Rotated the deploy token after the leak scare today",
    });

    const day = new Date().toISOString().slice(0, 10);
    expect(payload(result).slug).toBe(`notes/${day}-rotated-the-deploy-token-after-the`);
  });

  test("re-homes slugs under prefixes gbrain hides from search", () => {
    expect(slugForRemember("x", "test/thing")).toBe("projects/test/thing");
    expect(slugForRemember("x", "attachments/thing")).toBe("projects/attachments/thing");
    expect(slugForRemember("x", ".raw/thing")).toBe("projects/.raw/thing");
    // A bare topic is namespaced already, so it is never excluded to begin with.
    expect(slugForRemember("x", "test")).toBe("projects/test");
    expect(slugForRemember("x", "Engram / Gateway Work")).toBe("engram/gateway-work");
    expect(slugForRemember("x", "///")).toBe("projects/untitled");
  });

  test("rejects empty text without writing", async () => {
    const result = await callTool(token, "remember", { text: "   " });

    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
    expect(auditCalls.map(call => [call[1], call[3]])).toEqual([["remember", "error"]]);
  });
});

describe("recall", () => {
  test("caps results at five and snippets at 280 chars", async () => {
    searchHits = Array.from({ length: 8 }, (_, i) => hit({ slug: `notes/${i}`, score: i }));

    const result = await callTool(token, "recall", { query: "deploy", limit: 500 });
    const { results, full } = payload(result);

    expect(calls[0]).toEqual({ name: "search", arguments: { query: "deploy", limit: 20 } });
    expect(results.length).toBe(5);
    for (const entry of results) {
      expect(entry.snippet.length).toBeLessThanOrEqual(280);
      expect(entry.snippet.endsWith("…")).toBe(true);
      expect(Object.keys(entry)).toEqual(["slug", "title", "snippet"]);
    }
    expect(full).toBeNull();
    expect(auditCalls.map(call => [call[1], call[3]])).toEqual([["recall", "ok"]]);
  });

  test("leaves short snippets alone", async () => {
    searchHits = [hit({ chunk_text: "# X\nshort body" })];

    const { results } = payload(await callTool(token, "recall", { query: "x" }));
    expect(results).toEqual([{ slug: "notes/x", title: "X", snippet: "# X\nshort body" }]);
  });

  test("full:true keeps both ends of an oversized page, not just the head", async () => {
    searchHits = [
      hit({ slug: "notes/low", score: 0.2 }),
      hit({ slug: "notes/best", score: 9 }),
    ];
    // A topic page is append-only, so returning the head alone hands back the oldest
    // decisions and silently drops every correction made since. The newest entry has
    // to survive; that is the whole reason the page exists.
    pages.set("notes/best", `OLDEST-MARKER\n${"filler line\n".repeat(900)}NEWEST-MARKER`);

    const { full } = payload(await callTool(token, "recall", { query: "x", full: true }));

    expect(full.slug).toBe("notes/best");
    // The byte budget is unchanged: connected agents pay no more context than before.
    expect(full.body.length).toBeLessThanOrEqual(4000);
    expect(full.body).toContain("OLDEST-MARKER");
    expect(full.body).toContain("NEWEST-MARKER");
    expect(full.body).toContain("older entries omitted");
    expect(calls.map(call => call.name)).toEqual(["search", "get_page"]);
  });

  test("full:true leaves a page that fits completely alone", async () => {
    searchHits = [hit({ slug: "notes/small", score: 1 })];
    pages.set("notes/small", "# Small\n\n- one entry");

    const { full } = payload(await callTool(token, "recall", { query: "x", full: true }));
    expect(full.body).toBe("# Small\n\n- one entry");
    expect(full.body).not.toContain("omitted");
  });

  test("full:true on a miss returns null rather than erroring", async () => {
    searchHits = [hit({ slug: "notes/gone" })];

    const { results, full } = payload(await callTool(token, "recall", { query: "x", full: true }));
    expect(results.length).toBe(1);
    expect(full).toBeNull();
  });

  test("rejects an empty query without searching", async () => {
    const result = await callTool(token, "recall", {});

    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
    expect(auditCalls.map(call => [call[1], call[3]])).toEqual([["recall", "error"]]);
  });
});

describe("forwarded search caps", () => {
  test("truncates chunk_text on the way back out", async () => {
    searchHits = [hit(), hit({ slug: "notes/y", chunk_text: "tiny" })];

    const result = await callTool(token, "search", { query: "x", limit: 500 });
    const hits = JSON.parse(result.content[0].text);

    expect(calls[0].arguments.limit).toBe(25);
    expect(hits[0].chunk_text.length).toBeLessThanOrEqual(280);
    expect(hits[0].chunk_text.endsWith("…")).toBe(true);
    expect(hits[1].chunk_text).toBe("tiny");
  });
});

describe("server instructions", () => {
  test("teach memory and truthful task lifecycles within a bounded instruction set", () => {
    expect(SERVER_INSTRUCTIONS.split(/\s+/).filter(Boolean).length).toBeLessThan(250);
    expect(SERVER_INSTRUCTIONS).toContain("recall");
    expect(SERVER_INSTRUCTIONS).toContain("remember");
    for (const term of ["record_action", "running", "completed", "failed", "runId", "actionKey", "eventId", "agent-reported", "Never include credentials or hidden reasoning"]) expect(SERVER_INSTRUCTIONS).toContain(term);
    expect(SERVER_INSTRUCTIONS).toBe(require("../../shim/instructions.js").SERVER_INSTRUCTIONS);
  });
});

describe("tool description shrinking", () => {
  // Shaped like what gbrain actually ships: hundreds of words, and pointers to tools
  // engram does not serve. Every word of it lands in every agent's context.
  const gbrainSearch = {
    name: "search",
    description:
      "Search the knowledge base using hybrid BM25 + vector retrieval with automatic " +
      "query expansion. Returns ranked chunks with provenance. For recency-weighted " +
      "results call get_recent_salience first, then narrow with find_anomalies, and " +
      "for code questions prefer code_callers which walks the call graph. " +
      "Tip: issue several searches with different phrasings.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        limit: { type: "number", description: "How many chunks to return. Defaults to 10." },
        mode: {
          type: "string",
          description:
            "Retrieval mode. Use 'hybrid' unless you have already run get_recent_salience.",
        },
      },
      required: ["query"],
    },
  };

  test("replaces the description and keeps the schema", () => {
    const shrunk = shrinkToolDef(gbrainSearch);

    expect(shrunk.description.split(/\s+/).length).toBeLessThanOrEqual(25);
    expect(shrunk.description).not.toContain("get_recent_salience");
    expect(shrunk.inputSchema.required).toEqual(["query"]);
    expect(Object.keys(shrunk.inputSchema.properties)).toEqual(["query", "limit", "mode"]);
  });

  test("keeps short parameter text, drops text naming tools engram does not serve", () => {
    const props = shrinkToolDef(gbrainSearch).inputSchema.properties;

    expect(props.query.description).toBe("Search query.");
    expect(props.mode.description).toBeUndefined();
    expect("description" in props.mode).toBe(false);
    // The cap is stated where a caller would otherwise guess at it.
    expect(props.limit.description).toBe("Max results (capped at 25).");
  });

  test("leaves a schema without properties alone", () => {
    expect(shrinkToolDef({ name: "whoami", inputSchema: { type: "object" } }).inputSchema)
      .toEqual({ type: "object" });
  });

  test("concurrent appends to one topic do not lose an entry", async () => {
    // The hazard is read-stale-then-write: both callers read the page, then both
    // write based on what they read, and the second write drops the first entry.
    // The fake must snapshot the page BEFORE its latency, or it accidentally lets
    // the later read observe the earlier write and the race never reproduces.
    const realCallTool = brain.callTool.bind(brain);
    brain.callTool = async (request: any) => {
      if (request.name === "get_page") {
        const snapshot = pages.get(request.arguments?.slug);
        await new Promise(r => setTimeout(r, 20));
        const restore = pages.get(request.arguments?.slug);
        if (snapshot === undefined) pages.delete(request.arguments?.slug);
        else pages.set(request.arguments?.slug, snapshot);
        const result = await realCallTool(request);
        if (restore === undefined) pages.delete(request.arguments?.slug);
        else pages.set(request.arguments?.slug, restore);
        return result;
      }
      return realCallTool(request);
    };
    try {
      await Promise.all([
        callTool({ name: "agent-a" } as any, "remember", { topic: "raceweave", text: "entry from agent A" }),
        callTool({ name: "agent-b" } as any, "remember", { topic: "raceweave", text: "entry from agent B" }),
      ]);
    } finally {
      brain.callTool = realCallTool;
    }

    const stored = pages.get("projects/raceweave") ?? "";
    expect(stored).toContain("entry from agent A");
    expect(stored).toContain("entry from agent B");
  });

});

describe("remember durability", () => {
  // A writer outside this gateway's coordination can still race an append. CAS
  // catches a writer between read and write; read-back catches a later clobber.
  function clobberAfterPutPage(body: string, times: number) {
    const realCallTool = brain.callTool.bind(brain);
    let remaining = times;
    brain.callTool = async (request: any) => {
      const result = await realCallTool(request);
      if (request.name === "put_page" && remaining > 0) {
        remaining -= 1;
        pages.set(request.arguments.slug, body);
      }
      return result;
    };
    return () => {
      brain.callTool = realCallTool;
    };
  }

  const otherWriter =
    '---\ntitle: "gateway"\n---\n\n# gateway\n\n- 2026-01-01T00:00:00.000Z — written by another instance\n';

  test("retries a stale CAS after a competing writer and preserves both entries once", async () => {
    const slug = "projects/gateway";
    pages.set(slug, '---\ntitle: "gateway"\n---\n\n# gateway\n\n- 2026-01-01T00:00:00.000Z — original entry\n');
    const originalHash = pageHashes.get(slug)!;
    const realCallTool = brain.callTool.bind(brain);
    let interleaved = false, conflicts = 0;
    brain.callTool = async (request: any) => {
      if (request.name === "put_page" && request.arguments?.slug === slug && !interleaved) {
        interleaved = true;
        expect(request.arguments.expected_hash).toBe(originalHash);
        // The other instance wins using the same version this append read.
        const competing = await realCallTool({ name: "put_page", arguments: {
          slug, expected_hash: originalHash,
          content: `${pages.get(slug)!.trimEnd()}\n\n- 2026-01-02T00:00:00.000Z — competing entry\n`,
        } });
        expect(competing.isError).not.toBe(true);
      }
      const result = await realCallTool(request);
      if (result.isError && result.content?.[0]?.text === "ENGRAM_CAS_CONFLICT") conflicts++;
      return result;
    };
    try {
      expect(payload(await callTool(token, "remember", { text: "retrying entry", topic: "gateway" })).ok).toBe(true);
    } finally { brain.callTool = realCallTool; }
    expect(conflicts).toBe(1);
    const written = pages.get(slug)!;
    for (const text of ["original entry", "competing entry", "retrying entry"]) {
      expect(written.split(text).length - 1).toBe(1);
    }
    const attempts = calls.filter(call => call.name === "put_page" && call.arguments.slug === slug);
    expect(attempts).toHaveLength(3); // competing winner, stale attempt, fresh retry
    expect(attempts[2].arguments.expected_hash).not.toBe(originalHash);
  });

  test("refuses to rewrite an existing page when the engine omits its version", async () => {
    const slug = "projects/unversioned";
    const original = '---\ntitle: "unversioned"\n---\n\n# unversioned\n\n- original entry\n';
    pages.set(slug, original);
    pageHashes.delete(slug); // Simulate an old/misconfigured engine response.
    const result = await callTool(token, "remember", { text: "must not write", topic: "unversioned" })
      .catch(error => ({ isError: true, content: [{ type: "text", text: error.message }] }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/version|content_hash|guard/i);
    expect(calls.some(call => call.name === "put_page")).toBe(false);
    expect(pages.get(slug)).toBe(original);
  });

  test("re-appends when another writer clobbers the page after the write", async () => {
    const restore = clobberAfterPutPage(otherWriter, 1);
    try {
      const result = await callTool(token, "remember", { text: "mine", topic: "gateway" });
      expect(payload(result)).toEqual({ ok: true, slug: "projects/gateway", appended: true });
    } finally {
      restore();
    }

    const stored = pages.get("projects/gateway")!;
    // Both survive: the other writer's entry is the body this append restarted from.
    expect(stored).toContain("written by another instance");
    expect(stored).toContain("mine");
    expect(stored.match(/^- \d{4}/gm)?.length).toBe(2);
    expect(stored.match(/^---$/gm)?.length).toBe(2);
  });

  test("reports an error when the entry never survives", async () => {
    const restore = clobberAfterPutPage(otherWriter, 99);
    try {
      const result = await callTool(token, "remember", { text: "mine", topic: "gateway" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("did not survive");
    } finally {
      restore();
    }
    // A save that is gone is reported as a failure, not as ok.
    expect(auditCalls.map(call => [call[1], call[3]])).toEqual([["remember", "error"]]);
  });
});

describe("topic page rollover", () => {
  // An append-only page grows forever, and get_page has no cap, so every agent that
  // opens one pays the whole history in context. Rolling keeps the live page bounded.
  async function fill(topic: string, label: string, count: number, size = 500) {
    for (let i = 0; i < count; i += 1) {
      await callTool(token, "remember", { topic, text: `${label}-${i} ${"y".repeat(size)}` });
    }
  }

  test("rolls the oldest entries out once the page outgrows the cap", async () => {
    await fill("rollme", "e", 16);

    const live = pages.get("projects/rollme")!;
    const archive = pages.get("projects/rollme-archive")!;

    expect(archive).toBeDefined();
    // Oldest out, newest kept: the opposite choice is what made recall useless.
    expect(archive).toContain("e-0 ");
    expect(live).not.toContain("e-0 ");
    expect(live).toContain("e-15 ");
    // The reader is told where the rest went, and it is a link so recall can follow it.
    expect(live).toContain("Older entries: [[projects/rollme-archive]]");
    // Still one well-formed page, title intact.
    expect(live.match(/^---$/gm)?.length).toBe(2);
    expect(live.match(/^# rollme$/gm)?.length).toBe(1);
  });

  test("leaves a page that has not outgrown the cap completely alone", async () => {
    await fill("small", "e", 3, 20);

    expect(pages.get("projects/small")).toBeDefined();
    expect(pages.get("projects/small-archive")).toBeUndefined();
    expect(pages.get("projects/small")).not.toContain("Older entries:");
  });

  test("a later roll appends to the same archive and does not duplicate the pointer", async () => {
    await fill("twice", "first", 16);
    const afterOne = pages.get("projects/twice-archive")!;
    await fill("twice", "second", 14);

    const live = pages.get("projects/twice")!;
    const archive = pages.get("projects/twice-archive")!;

    // Nothing the first roll archived is lost by the second.
    expect(archive).toContain("first-0 ");
    expect(archive.length).toBeGreaterThan(afterOne.length);
    // One title on the archive, one pointer on the live page.
    expect(archive.match(/^# /gm)?.length).toBe(1);
    expect(live.match(/Older entries:/g)?.length).toBe(1);
    expect(live).toContain("second-13 ");
  });

  test("retries a partial rollover without duplicating entries already copied to the archive", async () => {
    const slug = "projects/partial-roll", archiveSlug = `${slug}-archive`;
    const seeds = Array.from({ length: 20 }, (_, index) =>
      `- 2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z — seed-${index} ${"y".repeat(500)}`);
    pages.set(slug, `---\ntitle: "partial-roll"\n---\n\n# partial-roll\n\n${seeds.join("\n\n")}\n`);
    const realCallTool = brain.callTool.bind(brain);
    let copied = false, interrupted = false;
    brain.callTool = async (request: any) => {
      if (request.name === "put_page" && request.arguments?.slug === slug && copied && !interrupted &&
          request.arguments.content.includes(`Older entries: [[${archiveSlug}]]`)) {
        // The archive is durable, but a fresh live-page write makes its trim
        // stale. The next roll must recognize the entries it already copied.
        interrupted = true;
        pages.set(slug, `${pages.get(slug)!.trimEnd()}\n\n- 2026-01-02T00:00:00.000Z — external rollover entry\n`);
      }
      const result = await realCallTool(request);
      if (request.name === "put_page" && request.arguments?.slug === archiveSlug && !result.isError) copied = true;
      return result;
    };
    try {
      const first = await callTool(token, "remember", { topic: "partial-roll", text: "first rollover entry" });
      expect(payload(first).ok).toBe(true);
      expect(interrupted).toBe(true);
      expect(payload(first).archived).toBeUndefined();
      expect(pages.get(archiveSlug)).toContain("seed-0 ");
      expect(pages.get(slug)).toContain("seed-0 "); // Copy succeeded; trim failed.
      const recovered = await callTool(token, "remember", { topic: "partial-roll", text: "second rollover entry" });
      expect(payload(recovered).archived).toBe(archiveSlug);
    } finally { brain.callTool = realCallTool; }

    const live = pages.get(slug)!, archive = pages.get(archiveSlug)!;
    const combined = `${archive}\n${live}`;
    for (const text of [...seeds, "first rollover entry", "external rollover entry", "second rollover entry"]) {
      expect(combined.split(text).length - 1).toBe(1);
    }
    expect(archive.match(/^# /gm)).toHaveLength(1);
    expect(live.match(/Older entries:/g)).toHaveLength(1);
  });

  test("the live page stays bounded no matter how much is written", async () => {
    await fill("bounded", "e", 40);

    const live = pages.get("projects/bounded")!;
    const archive = pages.get("projects/bounded-archive")!;
    // Over 20k characters were written; the page an agent reads stays small.
    expect(archive.length).toBeGreaterThan(12000);
    expect(live.length).toBeLessThan(6500);
  });

  test("a failing roll still reports the entry as saved", async () => {
    await fill("fragile", "e", 14);

    // Fail only the archive write, after the entry itself is safely stored. Rolling is
    // an optimisation, so its failure must not turn a saved entry into an error.
    const realCallTool = brain.callTool.bind(brain);
    brain.callTool = async (request: any) => {
      if (request.name === "put_page" && String(request.arguments?.slug).endsWith("-archive")) {
        throw new Error("archive write failed");
      }
      return realCallTool(request);
    };
    try {
      const result = await callTool(token, "remember", { topic: "fragile", text: "must survive" });
      expect(payload(result).ok).toBe(true);
    } finally {
      brain.callTool = realCallTool;
    }

    expect(pages.get("projects/fragile")).toContain("must survive");
  });
});

describe("attribution", () => {
  // "Who contributed to this page" was unanswerable: the audit log recorded only the
  // arguments, and remember's arguments carry a topic, never the slug it derives.
  test("remember records the page it derived, not the topic it was given", async () => {
    await callTool(token, "remember", { text: "a decision", topic: "Engram Gateway" });

    const [call] = auditCalls;
    expect(call[1]).toBe("remember");
    expect(call[4]).toBe("projects/engram-gateway");
  });

  test("a forwarded write records the page it names", async () => {
    await callTool(token, "add_tag", { slug: "notes/x", tag: "founder" });

    expect(auditCalls[0][1]).toBe("add_tag");
    expect(auditCalls[0][4]).toBe("notes/x");
  });

  test("a call that touches no page records none rather than guessing", async () => {
    await callTool(token, "whoami", {});
    await callTool(token, "recall", { query: "anything" });

    expect(auditCalls.map(call => call[4])).toEqual([null, null]);
  });
});

describe("compartment taxonomy & anti-client-creep recall", () => {
  test("remember files personal/work/project/client notes into clean namespaces with enriched frontmatter", async () => {
    const clientRes = await callTool(token, "remember", {
      text: "Acme billing cadence is net 30",
      topic: "billing",
      client: "Acme",
    });
    expect(payload(clientRes)).toMatchObject({
      ok: true,
      slug: "clients/acme/billing",
      sphere: "client:acme",
      client: "acme",
    });
    const clientPage = pages.get("clients/acme/billing")!;
    expect(clientPage).toContain('sphere: "client:acme"');
    expect(clientPage).toContain('client: "acme"');
    expect(clientPage).toContain("client:acme");

    const personalRes = await callTool(token, "remember", {
      text: "Tokyo ramen spots in Shibuya",
      topic: "tokyo",
      sphere: "personal",
    });
    expect(payload(personalRes)).toMatchObject({
      ok: true,
      slug: "personal/tokyo",
      sphere: "personal",
    });
  });

  test("recall with client prevents other clients from creeping in, and recall with project excludes clients", async () => {
    searchHits = [
      hit({ slug: "clients/acme/pricing", title: "Acme Pricing", chunk_text: "Acme enterprise tier pricing is $4k/mo", score: 0.9 }),
      hit({ slug: "clients/globex/pricing", title: "Globex Pricing", chunk_text: "Globex discount pricing is confidential", score: 0.95 }),
      hit({ slug: "projects/engram/pricing", title: "Engram Pricing", chunk_text: "Standard Cloud is $19/mo", score: 0.8 }),
      hit({ slug: "personal/travel", title: "Personal Trip", chunk_text: "Pricing flights to Tokyo", score: 0.99 }),
    ];

    const acmeRecall = payload(await callTool(token, "recall", { query: "pricing", client: "acme" }));
    const acmeSlugs = acmeRecall.results.map((r: any) => r.slug);
    expect(acmeSlugs).toContain("clients/acme/pricing");
    expect(acmeSlugs).not.toContain("clients/globex/pricing");
    expect(acmeSlugs).not.toContain("personal/travel");
    const acmeEntry = acmeRecall.results.find((r: any) => r.slug === "clients/acme/pricing");
    expect(acmeEntry.sphere).toBe("client:acme");
    expect(acmeEntry.client).toBe("acme");

    const projectRecall = payload(await callTool(token, "recall", { query: "pricing", project: "engram" }));
    const projSlugs = projectRecall.results.map((r: any) => r.slug);
    expect(projSlugs).toEqual(["projects/engram/pricing"]);

    const projectWithClients = payload(await callTool(token, "recall", { query: "pricing", project: "engram", include_clients: true }));
    expect(projectWithClients.results.some((r: any) => String(r.slug).startsWith("clients/"))).toBe(true);
  });

  test("whoami returns compartments taxonomy only when requested", async () => {
    await callTool(token, "remember", { text: "Acme note", topic: "notes", client: "acme" });
    await callTool(token, "remember", { text: "Engram architecture", topic: "arch", project: "engram" });

    const basic = payload(await callTool(token, "whoami", {}));
    expect(basic.taxonomy).toBeUndefined();

    const full = payload(await callTool(token, "whoami", { compartments: true }));
    expect(full.taxonomy.activeClients).toEqual(["acme"]);
    expect(full.taxonomy.activeProjects).toEqual(["engram"]);
    expect(full.taxonomy.namespaces.clients).toBe("clients/<client>/<topic>");
  });
});
