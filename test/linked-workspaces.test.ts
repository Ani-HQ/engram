import { describe, expect, test } from "bun:test";
import { linkedToken, planWorkspaceCall, runLinkedPlan, workspaceChoices, type LinkedTarget } from "../gateway/src/linked-workspaces";
import { coveredByTopic, requesterMember, topicWords } from "../gateway/src/share-requests";
import { normalizeToken } from "../gateway/src/policies";

const home = { id: 10, slug: "ani-personal", kind: "personal", name: "Ani's memory" };
const actor = normalizeToken({ name: "oauth:ani:claude", orgId: 10, role: "member", kind: "oauth", email: "ani@example.com", scopes: [] });
const hq: LinkedTarget = { linkId: 1, orgId: 1, name: "Ani HQ", slug: "ani-hq", memberId: 7 };
const lookup = async () => [hq];
const none = async () => [];

describe("planWorkspaceCall", () => {
  test("no workspace argument runs at home, untouched", async () => {
    const args = { query: "deploy" };
    expect(await planWorkspaceCall(home, actor, "recall", args, lookup)).toEqual({ kind: "home", args });
  });

  test("the home slug or an empty value runs at home without the argument", async () => {
    expect(await planWorkspaceCall(home, actor, "recall", { query: "x", workspace: "ani-personal" }, lookup)).toEqual({ kind: "home", args: { query: "x" } });
    expect(await planWorkspaceCall(home, actor, "recall", { query: "x", workspace: "" }, lookup)).toEqual({ kind: "home", args: { query: "x" } });
  });

  test("a linked slug targets that team only, case-insensitively", async () => {
    const plan = await planWorkspaceCall(home, actor, "search", { query: "x", workspace: "Ani-HQ" }, lookup);
    expect(plan).toEqual({ kind: "linked", includeHome: false, targets: [hq], args: { query: "x" } });
  });

  test("an unlinked, unknown or stale slug gets one identical answer", async () => {
    const a = await planWorkspaceCall(home, actor, "recall", { query: "x", workspace: "ani-hq" }, none);
    const b = await planWorkspaceCall(home, actor, "recall", { query: "x", workspace: "no-such-team" }, lookup);
    expect(a.kind).toBe("error");
    expect(b.kind).toBe("error");
    const text = (plan: any) => plan.result.content[0].text.replace(/"[^"]*"/, '"…"');
    expect(text(a)).toBe(text(b));
  });

  test("write tools never run in a linked team", async () => {
    for (const name of ["remember", "put_page", "checkpoint_task", "record_action", "add_tag", "delete_page"]) {
      const plan = await planWorkspaceCall(home, actor, name, { workspace: "ani-hq" }, lookup);
      expect(plan.kind).toBe("error");
    }
  });

  test("\"all\" works only for recall and search, and always includes home", async () => {
    expect(await planWorkspaceCall(home, actor, "recall", { query: "x", workspace: "all" }, lookup)).toEqual({ kind: "linked", includeHome: true, targets: [hq], args: { query: "x" } });
    expect((await planWorkspaceCall(home, actor, "get_page", { slug: "a", workspace: "all" }, lookup)).kind).toBe("error");
  });

  test("teammate requests can be made from a linked team", async () => {
    expect((await planWorkspaceCall(home, actor, "ask_teammate", { teammate: "a@b.co", question: "hello there", workspace: "ani-hq" }, lookup)).kind).toBe("linked");
  });

  test("a console session never resolves links", async () => {
    const session = normalizeToken({ name: "session", orgId: 10, role: "owner", kind: "session", email: "ani@example.com" });
    let looked = false;
    const plan = await planWorkspaceCall(home, session, "recall", { query: "x", workspace: "ani-hq" }, async () => { looked = true; return [hq]; });
    expect(plan.kind).toBe("error");
    expect(looked).toBe(false);
  });

  test("a non-string or oversized workspace is rejected", async () => {
    expect((await planWorkspaceCall(home, actor, "recall", { workspace: 5 }, lookup)).kind).toBe("error");
    expect((await planWorkspaceCall(home, actor, "recall", { workspace: "x".repeat(101) }, lookup)).kind).toBe("error");
  });
});

describe("linkedToken", () => {
  test("is a read-only agent in the team, keeping the connection's scopes", () => {
    const scoped = normalizeToken({ ...actor, scopes: ["memory:read"] });
    expect(linkedToken(scoped, { orgId: 1 })).toEqual({ name: "linked:oauth:ani:claude", orgId: 1, role: "agent", canWrite: false, kind: "oauth", email: "ani@example.com", scopes: ["memory:read"] });
  });

  test("preserves authenticated issuer identity and home workspace on linked API tokens", () => {
    const apiToken = normalizeToken({ name: "cursor", orgId: 10, role: "agent", kind: "token", issuedByEmail: "ani@example.com", homeOrgId: 10 });
    expect(linkedToken(apiToken, { orgId: 1 })).toEqual({
      name: "linked:cursor",
      orgId: 1,
      role: "agent",
      canWrite: false,
      kind: "token",
      email: null,
      scopes: [],
      issuedByEmail: "ani@example.com",
      homeOrgId: 10,
    });
  });
});

describe("requesterMember", () => {
  test("uses authenticated issuedByEmail directly and never falls back to unscoped token name queries", async () => {
    const queries: string[] = [];
    const fakeDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const sqlText = strings.join("?");
      queries.push(sqlText);
      if (sqlText.includes("FROM tokens")) throw new Error("must not query tokens table when issuedByEmail is known");
      if (sqlText.includes("FROM org_members") && values[0] === 1 && values[1] === "mallory@example.com") {
        return Promise.resolve([{ id: 42, org_id: 1, email: "mallory@example.com", role: "member", created_at: new Date().toISOString() }]);
      }
      return Promise.resolve([]);
    }) as any;

    const mallory = normalizeToken({ name: "cursor", orgId: 20, kind: "token", issuedByEmail: "mallory@example.com", homeOrgId: 20 });
    const member = await requesterMember(linkedToken(mallory, { orgId: 1 }), 1, fakeDb);
    expect(member?.email).toBe("mallory@example.com");

    // An operator token sharing a member token's name has issuedByEmail: null and must resolve to null.
    const operator = normalizeToken({ name: "cursor", orgId: 1, kind: "token", issuedByEmail: null, homeOrgId: 1 });
    expect(await requesterMember(operator, 1, fakeDb)).toBeNull();
  });

  test("scopes legacy fallback lookups by org_id and never strips untrusted linked: prefixes", async () => {
    const calls: { sqlText: string; values: unknown[] }[] = [];
    const fakeDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const sqlText = strings.join("?");
      calls.push({ sqlText, values });
      return Promise.resolve([]);
    }) as any;

    // A literal token named "linked:victim" without homeOrgId must query org_id=1 and name="linked:victim", never "victim".
    const spoofed = normalizeToken({ name: "linked:victim", orgId: 1, kind: "token" });
    expect(await requesterMember(spoofed, 1, fakeDb)).toBeNull();
    expect(calls[0].sqlText).toContain("org_id =");
    expect(calls[0].values).toEqual([1, "linked:victim"]);
  });
});

describe("runLinkedPlan", () => {
  const team = { id: 1, name: "Ani HQ", slug: "ani-hq", kind: "team" } as any;
  test("labels each result with where it came from and runs as the linked identity", async () => {
    const seen: any[] = [];
    const result = await runLinkedPlan({ kind: "linked", includeHome: true, targets: [hq], args: { query: "deploy" } }, actor, home, 4096, {
      getOrg: async () => team,
      runHome: async (_args, maxBytes) => { seen.push(["home", maxBytes]); return { content: [{ type: "text", text: "home hit" }] }; },
      run: async (org, token, args, maxBytes) => { seen.push([org.slug, token.name, token.canWrite, args, maxBytes]); return { content: [{ type: "text", text: "team hit" }] }; },
    });
    expect(result.isError).toBeUndefined();
    expect(result.content.map((item: any) => item.text)).toEqual([
      "From Ani's memory (ani-personal), this connection's own workspace:", "home hit",
      "From Ani HQ (ani-hq), a linked team, read-only:", "team hit",
    ]);
    expect(seen).toEqual([["home", 2048], ["ani-hq", "linked:oauth:ani:claude", false, { query: "deploy" }, 2048]]);
  });

  test("one failing team does not hide the others", async () => {
    const result = await runLinkedPlan({ kind: "linked", includeHome: true, targets: [hq], args: {} }, actor, home, undefined, {
      getOrg: async () => team,
      runHome: async () => ({ content: [{ type: "text", text: "home hit" }] }),
      run: async () => { throw new Error("engine down"); },
    });
    expect(result.isError).toBeUndefined();
    expect(result.content.at(-1).text).toContain("could not be read right now");
  });

  test("\"all\" with no links says how to link one", async () => {
    const result = await runLinkedPlan({ kind: "linked", includeHome: true, targets: [], args: {} }, actor, home, undefined, {
      getOrg: async () => null, runHome: async () => ({ content: [] }), run: async () => ({ content: [] }),
    });
    expect(result.content.at(-1).text).toContain("list_workspaces");
  });
});

describe("teammate request topics", () => {
  test("a question is covered when it shares at least half the topic's words", () => {
    expect(coveredByTopic("What did we decide about the deploy pipeline rollback?", "deploy pipeline")).toBe(true);
    expect(coveredByTopic("How is hiring going?", "deploy pipeline")).toBe(false);
    expect(coveredByTopic("anything", "the and for")).toBe(false);
  });
  test("topic words drop filler and duplicates", () => {
    expect(topicWords("What did we decide about the Deploy deploy pipeline?")).toEqual(["deploy", "pipeline"]);
  });
});

describe("suggestTopic", () => {
  test("keeps the first few specific words of the question", async () => {
    const { suggestTopic } = await import("../gateway/src/share-requests");
    expect(suggestTopic("What did we decide about the deploy pipeline rollback?")).toBe("deploy pipeline rollback");
  });
});

describe("workspaceChoices", () => {
  test("returns #connect linkUrl and accurate 'Let agents read your teams' instructions for unlinked teams", async () => {
    const fakeDb = ((strings: TemplateStringsArray) => {
      const q = strings.join("?");
      if (q.includes("FROM connection_workspace_links")) return Promise.resolve([]);
      if (q.includes("FROM orgs o")) {
        return Promise.resolve([{ id: 1, name: "Ani HQ", slug: "ani-hq", policies: { linkedReads: true } }]);
      }
      return Promise.resolve([]);
    }) as any;
    const result = await workspaceChoices(home, actor, fakeDb, "https://engram.ani.computer");
    expect(result.notLinked).toEqual([
      { name: "Ani HQ", slug: "ani-hq", linkUrl: "https://engram.ani.computer/app#connect" },
    ]);
    expect(result.howToLink).toContain("/app#connect");
    expect(result.howToLink).toContain("Let agents read your teams");
  });
});
