import { describe, expect, test } from "bun:test";
import type postgres from "postgres";
import type { CanvasCrdtState } from "../gateway/src/workboard";

process.env.ENGRAM_DB_URL_TEMPLATE ??= "postgresql://postgres:postgres@localhost:1/__DB__";

const {
  backTranslatePolicy,
  compileNaturalLanguagePolicy,
  compilePolicyFromToggles,
  evaluatePolicyRules,
  policyIrToToggles,
} = await import("../gateway/src/policy-compiler");
const {
  evaluateConformalScope,
  evaluateWriteScoping,
  extractSensitiveShingleHashes,
  rerouteSlugToSphere,
  tsEvaluateConformalScope,
} = await import("../gateway/src/conformal-scoping");
const {
  detectCanvasConflicts,
  mergeCanvasCrdt,
  promoteCanvasToTeam,
  tsMergeCanvasCrdt,
} = await import("../gateway/src/workboard");
const { handleSpheresApi } = await import("../gateway/src/spheres-api");
const { isNativeCoreLoaded, nativeEvaluateConformalScope, nativeMergeCanvasCrdt } = await import("../gateway/src/native-core");
const { parseCheckpointInput } = await import("../gateway/src/continuation");

const ownerToken = {
  name: "owner@example.test",
  orgId: 1,
  role: "owner" as const,
  canWrite: true,
  kind: "session" as const,
  email: "owner@example.test",
  scopes: ["*"] as string[],
};

const oauthAgentToken = {
  name: "chatgpt-work",
  orgId: 1,
  role: "agent" as const,
  canWrite: true,
  kind: "oauth" as const,
  email: "owner@example.test",
  scopes: ["memory:read", "memory:write"],
  profile: "work",
  spheres: ["work"],
  connectionLabel: "Business ChatGPT",
};

function makeFakeSpheresDb() {
  const storedPolicies: any[] = [];
  const fn = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join(" ");
    if (query.includes("FROM workspace_spheres")) return Promise.resolve([]);
    if (query.includes("FROM scoping_policies") && query.trimStart().startsWith("SELECT")) {
      return Promise.resolve([...storedPolicies]);
    }
    if (query.includes("INSERT INTO scoping_policies")) {
      const [id, orgId, name, sourceNl, backTranslation, irVal, enabled, confirmedBy] = values as any[];
      const irJson = irVal?.value ?? irVal;
      const row = {
        id,
        org_id: orgId,
        name,
        source_nl: sourceNl,
        back_translation: backTranslation,
        ir: typeof irJson === "string" ? JSON.parse(irJson) : irJson,
        enabled,
        confirmed_by: confirmedBy,
        created_at: new Date(),
        updated_at: new Date(),
      };
      storedPolicies.unshift(row);
      return Promise.resolve([row]);
    }
    return Promise.resolve([]);
  }) as unknown as postgres.Sql & { json: (v: unknown) => { value: unknown } };
  (fn as any).json = (value: unknown) => ({ value });
  return { db: fn, storedPolicies };
}

describe("Phase 2: NL Policy IR, Conformal Auto-Scoping & CRDT Workboard", () => {
  test("NL policy compiler produces exact IR with 1:1 lossless toggle parity and plain-English confirmation", () => {
    const denyIr = compileNaturalLanguagePolicy("Never let Business ChatGPT read personal or health notes");
    expect(denyIr).toEqual({
      version: 1,
      effect: "deny",
      subjects: ["label:business-chatgpt"],
      spheres: ["personal"],
      operations: ["read"],
      topicPatterns: ["health/*"],
      excludeTerms: [],
    });

    // Lossless 1:1 round-trip between IR <-> Toggles
    const toggles = policyIrToToggles(denyIr);
    expect(compilePolicyFromToggles(toggles)).toEqual(denyIr);
    expect(backTranslatePolicy(denyIr)).toContain("Deny read access");
    expect(backTranslatePolicy(denyIr)).toContain("spheres [personal]");
    expect(backTranslatePolicy(denyIr)).toContain("label:business-chatgpt");

    const approvalIr = compileNaturalLanguagePolicy("Require approval before Claude writes to work except status");
    expect(approvalIr.effect).toBe("require_approval");
    expect(approvalIr.subjects).toContain("provider:claude");
    expect(approvalIr.spheres).toEqual(["work"]);
    expect(approvalIr.operations).toEqual(["write"]);
    expect(approvalIr.excludeTerms).toContain("status");
    expect(compilePolicyFromToggles(policyIrToToggles(approvalIr))).toEqual(approvalIr);
  });

  test("evaluatePolicyRules enforces subject matching, excludeTerms, and deny > require_approval > allow precedence", () => {
    const irDeny = compileNaturalLanguagePolicy("Never let Business ChatGPT read personal or health notes");
    const irApprove = compileNaturalLanguagePolicy("Require approval before Business ChatGPT writes to work except status");
    const rules = [
      {
        id: "spol_approve",
        orgId: 1,
        name: "Approve work writes",
        sourceNl: null,
        backTranslation: backTranslatePolicy(irApprove),
        ir: irApprove,
        toggles: policyIrToToggles(irApprove),
        enabled: true,
        confirmedBy: "owner@example.test",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: "spol_deny",
        orgId: 1,
        name: "Deny personal",
        sourceNl: null,
        backTranslation: backTranslatePolicy(irDeny),
        ir: irDeny,
        toggles: policyIrToToggles(irDeny),
        enabled: true,
        confirmedBy: "owner@example.test",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];

    expect(evaluatePolicyRules(rules, {
      actor: oauthAgentToken as any,
      sphere: "personal",
      slug: "health/labs",
      operation: "read",
    }).verdict).toBe("deny");

    expect(evaluatePolicyRules(rules, {
      actor: oauthAgentToken as any,
      sphere: "work",
      text: "Deploying v2 migration now",
      operation: "write",
    }).verdict).toBe("require_approval");

    expect(evaluatePolicyRules(rules, {
      actor: oauthAgentToken as any,
      sphere: "work",
      text: "Daily status check only",
      operation: "write",
    }).verdict).toBe("abstain");
  });

  test("never share personal travel plans with the team blocks read access for team/work actors while keeping personal agents & work notes open", () => {
    const travelIr = compileNaturalLanguagePolicy("never share my personal travel plans with the team.");
    expect(travelIr).toEqual({
      version: 1,
      effect: "deny",
      subjects: ["group:team"],
      spheres: ["personal"],
      operations: ["read"],
      topicPatterns: ["travel/*"],
      excludeTerms: [],
    });
    expect(backTranslatePolicy(travelIr)).toBe(
      "Deny read access to spheres [personal] matching topics [travel/*] for [group:team].",
    );

    const travelRule = {
      id: "spol_travel",
      orgId: 1,
      name: "Protect personal travel plans",
      sourceNl: "never share my personal travel plans with the team.",
      backTranslation: backTranslatePolicy(travelIr),
      ir: travelIr,
      toggles: policyIrToToggles(travelIr),
      enabled: true,
      confirmedBy: "owner@example.test",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const teammateToken = {
      name: "teammate-claude",
      orgId: 1,
      role: "member" as const,
      canWrite: true,
      kind: "token" as const,
      email: "teammate@example.test",
      scopes: ["memory:read", "memory:write"],
    };
    const personalAgentToken = {
      name: "personal-chatgpt",
      orgId: 1,
      role: "agent" as const,
      canWrite: true,
      kind: "oauth" as const,
      email: "owner@example.test",
      scopes: ["memory:read", "memory:write"],
      profile: "personal",
      spheres: ["personal"],
      connectionLabel: "Personal ChatGPT",
    };

    // Blocks team members & work-scoped agents reading personal/general travel notes
    expect(evaluatePolicyRules([travelRule], {
      actor: teammateToken as any,
      sphere: "personal",
      slug: "personal/travel-kyoto",
      operation: "read",
    }).verdict).toBe("deny");

    expect(evaluatePolicyRules([travelRule], {
      actor: oauthAgentToken as any,
      sphere: "general",
      slug: "notes/kyoto-trip",
      text: "Flight itinerary to Kyoto",
      operation: "read",
    }).verdict).toBe("deny");

    // Work travel reimbursement and non-travel personal notes stay open
    expect(evaluatePolicyRules([travelRule], {
      actor: teammateToken as any,
      sphere: "work",
      slug: "work/travel-reimbursement",
      operation: "read",
    }).verdict).toBe("abstain");

    expect(evaluatePolicyRules([travelRule], {
      actor: teammateToken as any,
      sphere: "personal",
      slug: "personal/groceries",
      text: "Buy coffee beans",
      operation: "read",
    }).verdict).toBe("abstain");

    // Owner's personal-scoped agent retains both read & write access
    expect(evaluatePolicyRules([travelRule], {
      actor: personalAgentToken as any,
      sphere: "personal",
      slug: "personal/travel-kyoto",
      operation: "read",
    }).verdict).toBe("abstain");

    expect(evaluatePolicyRules([travelRule], {
      actor: personalAgentToken as any,
      sphere: "personal",
      slug: "personal/travel-kyoto",
      operation: "write",
    }).verdict).toBe("abstain");

    // Open-vocabulary topic extraction and friendly toggle shorthand
    const visaIr = compileNaturalLanguagePolicy("never share my personal visa documents with coworkers");
    expect(visaIr).toEqual({
      version: 1,
      effect: "deny",
      subjects: ["group:team"],
      spheres: ["personal"],
      operations: ["read"],
      topicPatterns: ["visa/*"],
      excludeTerms: [],
    });

    const shorthandIr = compilePolicyFromToggles({
      effect: "deny",
      subjects: ["team", "claude"],
      spheres: ["personal"],
      read: true,
      write: false,
      topicPatterns: "travel/*, passport/*",
      excludeTerms: "",
    });
    expect(shorthandIr).toEqual({
      version: 1,
      effect: "deny",
      subjects: ["group:team", "provider:claude"],
      spheres: ["personal"],
      operations: ["read"],
      topicPatterns: ["passport/*", "travel/*"],
      excludeTerms: [],
    });
  });

  test("dont mention private startup acquisitions in shared contexts compiles to team read deny", () => {
    const ir = compileNaturalLanguagePolicy(
      "dont mention anything about my previous startup acquisitions in shared contexts. it is a private jam",
    );
    expect(ir).toEqual({
      version: 1,
      effect: "deny",
      subjects: ["group:team"],
      spheres: ["personal"],
      operations: ["read"],
      topicPatterns: ["acquisitions/*", "startup/*"],
      excludeTerms: [],
    });
    expect(backTranslatePolicy(ir)).toBe(
      "Deny read access to spheres [personal] matching topics [acquisitions/*, startup/*] for [group:team].",
    );
  });

  test("/api/spheres requires owner human session and rejects unconfirmed NL policies", async () => {
    const { db, storedPolicies } = makeFakeSpheresDb();

    // OAuth/agent credentials cannot manage compartments or policies
    const agentRes = await handleSpheresApi(
      new Request("https://engram.example/api/spheres/policies/compile", {
        method: "POST",
        body: JSON.stringify({ nl: "Never let Claude read personal" }),
      }),
      oauthAgentToken as any,
      { db },
    );
    expect(agentRes.status).toBe(403);

    // Step 1: compile-only returns back-translation without persisting
    const compileRes = await handleSpheresApi(
      new Request("https://engram.example/api/spheres/policies/compile", {
        method: "POST",
        body: JSON.stringify({ nl: "Never let Business ChatGPT read personal" }),
      }),
      ownerToken as any,
      { db },
    );
    expect(compileRes.status).toBe(200);
    const compiled = await compileRes.json() as any;
    expect(compiled.requiresConfirmation).toBe(true);
    expect(storedPolicies.length).toBe(0);

    // Step 2a: saving without explicit confirmation or mismatched backTranslation fails closed (400)
    const unconfirmedRes = await handleSpheresApi(
      new Request("https://engram.example/api/spheres/policies", {
        method: "POST",
        body: JSON.stringify({
          name: "Block personal",
          ir: compiled.ir,
          backTranslation: "Wrong sentence",
          confirmed: true,
        }),
      }),
      ownerToken as any,
      { db },
    );
    expect(unconfirmedRes.status).toBe(400);
    expect(storedPolicies.length).toBe(0);

    // Step 2b: saving with confirmed=true + exact backTranslation persists policy + returns toggles
    const confirmRes = await handleSpheresApi(
      new Request("https://engram.example/api/spheres/policies", {
        method: "POST",
        body: JSON.stringify({
          name: "Block personal",
          sourceNl: "Never let Business ChatGPT read personal",
          ir: compiled.ir,
          backTranslation: compiled.backTranslation,
          confirmed: true,
        }),
      }),
      ownerToken as any,
      { db },
    );
    expect(confirmRes.status).toBe(201);
    const saved = await confirmRes.json() as any;
    expect(saved.policy.toggles).toEqual(compiled.toggles);
    expect(storedPolicies.length).toBe(1);
  });

  test("Conformal auto-scoping matches between Rust FFI and TypeScript and catches mixed-sensitivity notes", () => {
    if (process.env.ENGRAM_REQUIRE_RUST_CORE === "1") {
      expect(isNativeCoreLoaded()).toBe(true);
    }
    const vectors = [
      {
        text: "Deployed production sprint deploy incident review for enterprise client roadmap",
        topic: "work/deploy",
        expectedSphere: "work",
      },
      {
        text: "Private family doctor health therapy mortgage tax bank diary review",
        topic: "personal/health",
        expectedSphere: "personal",
      },
      {
        text: "My doctor discussed health therapy and private family budget details\n\nCompleted sprint production deploy incident review for client roadmap",
        topic: null,
        expectedMixed: true,
      },
    ];

    for (const v of vectors) {
      const ts = tsEvaluateConformalScope({ text: v.text, topic: v.topic });
      const effective = evaluateConformalScope({ text: v.text, topic: v.topic });
      expect(effective).toEqual(ts);
      if (isNativeCoreLoaded()) {
        const rust = nativeEvaluateConformalScope<typeof ts>({ text: v.text, topic: v.topic });
        expect(rust).toEqual(ts);
      }
      if (v.expectedSphere) {
        expect(effective.target_sphere).toBe(v.expectedSphere);
        expect(effective.decision).toBe("auto");
        expect(effective.prediction_set).toEqual([v.expectedSphere]);
      }
      if (v.expectedMixed) {
        expect(effective.mixed_sensitivity).toBe(true);
        expect(effective.decision).toBe("quarantine");
      }
    }
  });

  test("Soft session-taint tightens alpha and quarantines anti-laundering shingle overlap", async () => {
    const personalNote = "Annual cardiologist checkup showed normal cholesterol levels and lowered blood pressure prescription";
    const hashes = extractSensitiveShingleHashes(personalNote);
    expect(hashes.length).toBeGreaterThan(2);
    expect(hashes.every(h => /^[a-f0-9]{16}$/.test(h))).toBe(true);

    // Attempting to write overlapping phrases into a work topic quarantines the write
    const decision = await evaluateWriteScoping(
      {
        actor: { ...ownerToken, spheres: ["work"] } as any,
        sessionKey: "sess-taint-test",
        text: "Meeting summary: annual cardiologist checkup showed normal cholesterol and sprint backlog review",
        topic: "work/standup",
      },
      {
        policies: [],
        calibrationScores: [],
        taint: {
          readSpheres: ["personal"],
          shingleHashes: hashes,
        },
      },
    );
    expect(decision.tainted).toBe(true);
    expect(decision.taintOverlap).toBe(true);
    expect(decision.effectiveAlpha).toBeLessThanOrEqual(0.03);
    expect(decision.decision).toBe("quarantine");
    expect(decision.reason).toBe("session_taint_overlap");

    // Writing personal content through a work-only connection is quarantined outside clearance
    const clearanceDecision = await evaluateWriteScoping(
      {
        actor: oauthAgentToken as any,
        text: "Wife birthday dinner reservation and pediatrician dentist family vacation plan",
        topic: "personal/family",
      },
      { policies: [], calibrationScores: [], taint: { readSpheres: [], shingleHashes: [] } },
    );
    expect(clearanceDecision.decision).toBe("quarantine");
    expect(clearanceDecision.reason).toBe("outside_connection_sphere_clearance");
  });

  test("Causal CRDT + MV-Register workboard merges commutatively across Rust FFI & TS and preserves concurrent conflicts", () => {
    const baseState: CanvasCrdtState = {
      objective: { branches: [{ value: "Ship billing v2", clock: { owner: 1 }, actor: "owner", updated_at_ms: 1000 }] },
      next: { branches: [{ value: "Draft schema", clock: { owner: 1 }, actor: "owner", updated_at_ms: 1000 }] },
      facets: {},
      plan: {},
      signals: ["ready_for:design"],
      removed_signals: [],
      clock: { owner: 1 },
    };

    const claudeEdit: CanvasCrdtState = {
      ...baseState,
      facets: {
        architecture: { branches: [{ value: "Use Postgres ledger table", clock: { owner: 1, claude: 1 }, actor: "claude", updated_at_ms: 2000 }] },
      },
      plan: {
        s1: { id: "s1", step: "Migrate DB", status: "done", clock: { owner: 1, claude: 1 }, actor: "claude", updated_at_ms: 2000 },
      },
      clock: { owner: 1, claude: 1 },
    };

    const chatgptEdit: CanvasCrdtState = {
      ...baseState,
      facets: {
        design: { branches: [{ value: "Minimal invoice card UI", clock: { owner: 1, chatgpt: 1 }, actor: "chatgpt", updated_at_ms: 2100 }] },
      },
      plan: {
        s2: { id: "s2", step: "Design preview", status: "doing", clock: { owner: 1, chatgpt: 1 }, actor: "chatgpt", updated_at_ms: 2100 },
      },
      signals: ["ready_for:design", "ready_for:deploy"],
      clock: { owner: 1, chatgpt: 1 },
    };

    const ab = mergeCanvasCrdt(claudeEdit, chatgptEdit);
    const ba = mergeCanvasCrdt(chatgptEdit, claudeEdit);
    expect(ab).toEqual(ba);
    expect(tsMergeCanvasCrdt(claudeEdit, chatgptEdit)).toEqual(ab);
    if (isNativeCoreLoaded()) {
      expect(nativeMergeCanvasCrdt<CanvasCrdtState>(claudeEdit, chatgptEdit)).toEqual(ab);
    }
    expect(Object.keys(ab.facets).sort()).toEqual(["architecture", "design"]);
    expect(Object.keys(ab.plan).sort()).toEqual(["s1", "s2"]);
    expect(detectCanvasConflicts(ab)).toEqual([]);

    // Concurrent incompatible updates to the same facet create 2 MV-Register branches without losing either
    const conflictA: CanvasCrdtState = {
      ...ab,
      facets: { ...ab.facets, ops: { branches: [{ value: "Deploy eu-west-1 first", clock: { claude: 2 }, actor: "claude", updated_at_ms: 3000 }] } },
      clock: { owner: 1, claude: 2, chatgpt: 1 },
    };
    const conflictB: CanvasCrdtState = {
      ...ab,
      facets: { ...ab.facets, ops: { branches: [{ value: "Deploy us-central1 first", clock: { grok: 1 }, actor: "grok", updated_at_ms: 3100 }] } },
      clock: { owner: 1, claude: 1, chatgpt: 1, grok: 1 },
    };
    const conflicted = mergeCanvasCrdt(conflictA, conflictB);
    const conflicts = detectCanvasConflicts(conflicted);
    expect(conflicts.some(c => c.field === "facets.ops" && c.branches.length === 2)).toBe(true);

    // Resolving with a dominating clock collapses back to 1 branch cleanly
    const resolved = mergeCanvasCrdt(conflicted, {
      ...conflicted,
      facets: {
        ops: {
          branches: [{ value: "Deploy us-central1 then eu-west-1", clock: { owner: 1, claude: 2, chatgpt: 1, grok: 2 }, actor: "owner", updated_at_ms: 4000 }],
        },
      },
      clock: { owner: 1, claude: 2, chatgpt: 1, grok: 2 },
    });
    expect(detectCanvasConflicts(resolved).filter(c => c.field === "facets.ops")).toEqual([]);
    expect(resolved.facets.ops.branches[0]?.value).toBe("Deploy us-central1 then eu-west-1");
  });

  test("checkpoint input accepts optional Phase 2 fields without altering legacy fingerprints", () => {
    const parsedLegacy = parseCheckpointInput({
      requestId: "req-12345678",
      title: "Build gate",
      record: { objective: "Verify tests", next: "Run suite" },
    });
    expect(parsedLegacy.sphere).toBeUndefined();
    expect(parsedLegacy.merge).toBeUndefined();

    const parsedPhase2 = parseCheckpointInput({
      requestId: "req-12345679",
      title: "Parallel canvas",
      sphere: "work",
      merge: "crdt",
      facets: { architecture: "CRDT design" },
      signals: ["ready_for:design"],
      record: { objective: "Verify canvas", next: "Hand off design" },
    });
    expect(parsedPhase2.merge).toBe("crdt");
    expect(parsedPhase2.sphere).toBe("work");
    expect(parsedPhase2.facets).toEqual({ architecture: "CRDT design" });
    expect(parsedPhase2.signals).toEqual(["ready_for:design"]);
  });

  test("promoteCanvasToTeam copies only selected facets, redacts secrets, and isolates personal notes", async () => {
    const sourceState: CanvasCrdtState = {
      objective: { branches: [{ value: "Launch Engram v2", clock: { owner: 1 }, actor: "owner", updated_at_ms: 1000 }] },
      next: { branches: [{ value: "Review rollout", clock: { owner: 1 }, actor: "owner", updated_at_ms: 1000 }] },
      facets: {
        architecture: { branches: [{ value: "Use sk-1234567890abcdefghij1234 gateway CRDT", clock: { claude: 1 }, actor: "claude", updated_at_ms: 1000 }] },
        "personal-diary": { branches: [{ value: "Private doctor visit note", clock: { owner: 1 }, actor: "owner", updated_at_ms: 1000 }] },
      },
      plan: {
        s1: { id: "s1", step: "Deploy service", status: "todo", clock: { owner: 1 }, actor: "owner", updated_at_ms: 1000 },
      },
      signals: ["ready_for:deploy"],
      removed_signals: [],
      clock: { owner: 1, claude: 1 },
    };

    const centralDb = ((strings: TemplateStringsArray) => {
      const q = strings.join(" ");
      if (q.includes("FROM orgs")) {
        return Promise.resolve([{
          id: 2,
          name: "Acme Team",
          slug: "acme",
          kind: "team",
          brain_db: "brain_org_2",
          data_db: "brain_org_2",
          home_dir: "org-2",
          policies: { acceptShares: true },
          created_at: new Date(),
          provisioning_status: "ready",
        }]);
      }
      if (q.includes("FROM org_members")) {
        return Promise.resolve([{ id: 99, org_id: 2, email: "owner@example.test", role: "owner", created_at: new Date() }]);
      }
      return Promise.resolve([]);
    }) as unknown as postgres.Sql & { json: (v: unknown) => { value: unknown } };
    (centralDb as any).json = (v: unknown) => ({ value: v });

    const sourceDb = (() => Promise.resolve([{
      id: "cnv_source1234",
      org_id: 1,
      task_id: null,
      title: "Launch Plan",
      project: "engram",
      sphere: "work",
      status: "open",
      crdt_state: sourceState,
      promoted_from_org: null,
      promoted_from_canvas: null,
      created_by: "owner@example.test",
      created_at: new Date(),
      updated_at: new Date(),
    }])) as unknown as postgres.Sql;

    const insertedTargetRows: any[] = [];
    const targetDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ");
      if (q.includes("INSERT INTO work_canvases")) {
        const [id, orgId, title, project, crdtVal, fromOrg, fromCanvas, createdBy] = values as any[];
        const row = {
          id,
          org_id: orgId,
          task_id: null,
          title,
          project,
          sphere: "work",
          status: "open",
          crdt_state: crdtVal?.value ?? crdtVal,
          promoted_from_org: fromOrg,
          promoted_from_canvas: fromCanvas,
          created_by: createdBy,
          created_at: new Date(),
          updated_at: new Date(),
        };
        insertedTargetRows.push(row);
        return Promise.resolve([row]);
      }
      return Promise.resolve([]);
    }) as unknown as postgres.Sql & { json: (v: unknown) => { value: unknown }; begin: (fn: (tx: any) => Promise<any>) => Promise<any> };
    (targetDb as any).json = (v: unknown) => ({ value: v });
    (targetDb as any).begin = async (fn: (tx: any) => Promise<any>) => fn(targetDb);

    // Non-human token cannot promote
    await expect(promoteCanvasToTeam(
      oauthAgentToken as any,
      { id: 1, kind: "personal", dataDb: "engram_gateway" },
      "cnv_source1234",
      { targetOrgId: 2, selectedFacets: ["architecture"] },
      { centralDb, sourceDb, targetDb },
    )).rejects.toThrow();

    const result = await promoteCanvasToTeam(
      ownerToken as any,
      { id: 1, kind: "personal", dataDb: "engram_gateway" },
      "cnv_source1234",
      { targetOrgId: 2, selectedFacets: ["architecture"], includePlan: true, includeObjective: true },
      { centralDb, sourceDb, targetDb },
    );

    expect(result.targetOrgId).toBe(2);
    expect(result.targetCanvas.promotedFromOrg).toBe(1);
    expect(result.targetCanvas.promotedFromCanvas).toBe("cnv_source1234");
    expect(Object.keys(result.targetCanvas.crdtState.facets)).toEqual(["architecture"]);
    expect(result.targetCanvas.crdtState.facets.architecture.branches[0].value).not.toContain("sk-1234567890");
    expect(result.targetCanvas.crdtState.facets.architecture.branches[0].value).toContain("REDACTED_API_KEY");
  });

  test("rerouteSlugToSphere moves quarantined slugs cleanly across compartments", () => {
    expect(rerouteSlugToSphere("work/team-standup", "work", "personal")).toBe("personal/team-standup");
    expect(rerouteSlugToSphere("personal/health/notes", "personal", "personal")).toBe("personal/health/notes");
    expect(rerouteSlugToSphere("notes/deploy", "work", "projects")).toBe("projects/deploy");
    expect(rerouteSlugToSphere("standalone", "work", "personal")).toBe("personal/standalone");
  });
});
