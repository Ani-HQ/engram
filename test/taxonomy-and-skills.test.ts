import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.ENGRAM_DB_URL_TEMPLATE ??= "postgresql://postgres:postgres@localhost:1/__DB__";

const { BUILTIN_SPHERES, inferSphereForSlug, pageMatchesSpheres } = await import("../gateway/src/connection-scopes");
const { parseSlugTaxonomy, slugForRemember, SERVER_INSTRUCTIONS } = await import("../gateway/src/proxy");
const { itemFromEntry, parseShareMatch, ruleMatches } = await import("../gateway/src/sharing");
const { compileNaturalLanguagePolicy, evaluatePolicyRules } = await import("../gateway/src/policy-compiler");
const { TAXONOMY_URI, buildMemorySkillPrompt, listMcpResources, readMcpResource } = await import("../gateway/src/mcp-events");
const { normalizeToken } = await import("../gateway/src/policies");

describe("Canonical storage taxonomy & client isolation", () => {
  test("BUILTIN_SPHERES and inferSphereForSlug isolate personal, work, projects, and clients", () => {
    expect([...BUILTIN_SPHERES]).toContain("clients");
    expect(inferSphereForSlug("personal/tokyo-trip")).toBe("personal");
    expect(inferSphereForSlug("work/hiring-rubric")).toBe("work");
    expect(inferSphereForSlug("projects/engram/architecture")).toBe("project:engram");
    expect(inferSphereForSlug("clients/acme/pricing")).toBe("client:acme");
    expect(inferSphereForSlug("spheres/advisor/board-notes")).toBe("sphere:advisor");

    expect(pageMatchesSpheres({ slug: "clients/acme/pricing" }, ["client:acme"])).toBe(true);
    expect(pageMatchesSpheres({ slug: "clients/globex/pricing" }, ["client:acme"])).toBe(false);
    expect(pageMatchesSpheres({ slug: "clients/acme/pricing" }, ["work"])).toBe(false);
    expect(pageMatchesSpheres({ slug: "clients/acme/pricing" }, ["clients"])).toBe(true);
  });

  test("slugForRemember preserves legacy 2-arg behavior while routing explicit spheres, projects, and clients cleanly", () => {
    // Legacy 2-argument behavior stays intact
    expect(slugForRemember("Decision", "engram")).toBe("projects/engram");
    expect(slugForRemember("Shared item", "shared/e_1")).toBe("shared/e_1");

    // Explicit sphere / project / client routing
    expect(slugForRemember("Flight details", "tokyo-trip", { sphere: "personal" })).toBe("personal/tokyo-trip");
    expect(slugForRemember("Hotel booking", undefined, { sphere: "personal" })).toMatch(/^personal\/notes\/\d{4}-\d{2}-\d{2}-/);
    expect(slugForRemember("Team standup notes", "standup", { sphere: "work" })).toBe("work/standup");
    expect(slugForRemember("Retry idempotency", "retries", { project: "engram" })).toBe("projects/engram/retries");
    expect(slugForRemember("Engram overview", "engram", { project: "engram" })).toBe("projects/engram");
    expect(slugForRemember("MSA discount terms", "pricing", { client: "Acme Corp" })).toBe("clients/acme-corp/pricing");
    expect(slugForRemember("Client status", undefined, { client: "Acme" })).toMatch(/^clients\/acme\/notes\/\d{4}-\d{2}-\d{2}-/);
    expect(slugForRemember("Q4 board memo", "q4", { sphere: "sphere:board" })).toBe("spheres/board/q4");
  });

  test("parseSlugTaxonomy extracts sphere, namespace, project, client, and shared provenance", () => {
    expect(parseSlugTaxonomy("clients/acme/pricing")).toEqual({
      sphere: "client:acme",
      namespace: "clients",
      client: "acme",
    });
    expect(parseSlugTaxonomy("shared/clients/acme/pricing/e_1")).toEqual({
      sphere: "client:acme",
      namespace: "shared",
      client: "acme",
      sharedFrom: "shared",
    });
    expect(parseSlugTaxonomy("projects/engram/deploy")).toEqual({
      sphere: "project:engram",
      namespace: "projects",
      project: "engram",
    });
    expect(parseSlugTaxonomy("notes/2026-12-12-misc", ["client:globex"])).toEqual({
      sphere: "client:globex",
      namespace: "clients",
      client: "globex",
    });
  });

  test("NL policy compiler supports client compartments without client creep", () => {
    const ir = compileNaturalLanguagePolicy("Never let Codex read client:acme");
    expect(ir.effect).toBe("deny");
    expect(ir.spheres).toEqual(["client:acme"]);
    expect(ir.subjects).toContain("provider:codex");

    const broadClientsIr = compileNaturalLanguagePolicy("Never let Business ChatGPT read clients");
    expect(broadClientsIr.spheres).toEqual(["clients"]);
    expect(evaluatePolicyRules([
      {
        id: "spol_clients",
        orgId: 1,
        name: "Protect clients",
        sourceNl: null,
        backTranslation: "Deny",
        ir: broadClientsIr,
        toggles: { effect: "deny", subjects: broadClientsIr.subjects, spheres: broadClientsIr.spheres, read: true, write: false, topicPatterns: [], excludeTerms: [] },
        enabled: true,
        confirmedBy: "owner@example.test",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ], {
      actor: normalizeToken({ name: "oauth:1:chatgpt", orgId: 1, role: "agent", connectionLabel: "Business ChatGPT" }),
      sphere: "client:acme",
      slug: "clients/acme/pricing",
      operation: "read",
    }).verdict).toBe("deny");
  });

  test("Slack-Connect standing share rules support spheres and clients filters", () => {
    const match = parseShareMatch({ spheres: ["clients"], clients: ["acme"] });
    const acmeEntry = itemFromEntry({
      id: "e_acme",
      fingerprint: "f1",
      slug: "clients/acme/pricing",
      archiveSlug: null,
      recordedAt: "2026-12-12T00:00:00.000Z",
      tokenName: "claude",
      rawText: "Acme SOW approved",
      topicHint: "clients/acme/pricing",
      status: "active",
    });
    const globexEntry = itemFromEntry({
      id: "e_globex",
      fingerprint: "f2",
      slug: "clients/globex/pricing",
      archiveSlug: null,
      recordedAt: "2026-12-12T00:00:00.000Z",
      tokenName: "claude",
      rawText: "Globex NDA",
      topicHint: "clients/globex/pricing",
      status: "active",
    });
    expect(ruleMatches(match, acmeEntry)).toBe(true);
    expect(ruleMatches(match, globexEntry)).toBe(false);
  });
});

describe("MCP skill & taxonomy resource delivery", () => {
  test("SERVER_INSTRUCTIONS and packaged SKILL.md stay bounded and teach compartment hygiene", () => {
    expect(SERVER_INSTRUCTIONS).toContain("clients/<client>");
    expect(SERVER_INSTRUCTIONS).toContain("engram://taxonomy");
    expect(SERVER_INSTRUCTIONS.split(/\s+/).filter(Boolean).length).toBeLessThan(250);

    const root = join(import.meta.dir, "..");
    const grokSkill = readFileSync(join(root, "shim/skills/engram-memory/SKILL.md"), "utf8");
    const portableSkill = readFileSync(join(root, "shim/skills/engram-portable/SKILL.md"), "utf8");
    expect(Buffer.byteLength(grokSkill, "utf8")).toBeLessThan(5000);
    expect(grokSkill).toContain("Compartments & client isolation");
    expect(portableSkill).toContain("Compartments & client isolation");
    expect(portableSkill).toContain("engram://taxonomy");
  });

  test("engram://taxonomy and engram-memory-skill filter unauthorized clients/projects", async () => {
    const fakeOrgDb = (async () => [
      { slug: "clients/acme/sow", tags: ["client:acme"] },
      { slug: "clients/globex/nda", tags: ["client:globex"] },
      { slug: "projects/engram/roadmap", tags: ["project:engram"] },
      { slug: "personal/travel", tags: ["personal"] },
    ]) as any;

    const acmeActor = normalizeToken({ name: "client-bot", orgId: 7, role: "agent", spheres: ["client:acme", "project:engram"] });
    const resources = await listMcpResources(acmeActor, { orgDb: fakeOrgDb });
    expect(resources.resources.some(r => r.uri === TAXONOMY_URI)).toBe(true);

    const taxRes = await readMcpResource(acmeActor, TAXONOMY_URI, { orgDb: fakeOrgDb });
    expect("contents" in taxRes).toBe(true);
    if ("contents" in taxRes) {
      const parsed = JSON.parse(taxRes.contents[0].text);
      expect(parsed.allowedSpheres).toEqual(["client:acme", "project:engram"]);
      expect(parsed.activeClients).toEqual(["acme"]);
      expect(parsed.activeProjects).toEqual(["engram"]);
    }

    const promptText = await buildMemorySkillPrompt(acmeActor, { client: "acme", project: "engram", orgDb: fakeOrgDb });
    expect(promptText).toContain("Visible clients: acme");
    expect(promptText).not.toContain("globex");
    expect(promptText).toContain("client: \"acme\"");
  });
});
