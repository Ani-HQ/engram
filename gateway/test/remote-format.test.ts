import { beforeEach, describe, expect, test } from "bun:test";
import { runWithContext } from "../src/context";
import {
  classifyRemoteMessage,
  clearMessageFormatCache,
  heuristicClassifyMessage,
} from "../src/remote-format";
import type { ReflexClient, ReflexResult } from "../src/reflex/types";

function makeOrg(jevProcessing: boolean) {
  return {
    id: 42,
    name: "Test Org",
    slug: "test-org",
    kind: "personal" as const,
    brainDb: "brain_test",
    homeDir: "test",
    dataDb: "data_test",
    policies: {
      jevProcessing,
      jevMayPropose: false,
      externalAiProcessing: false,
      requireApprovals: true,
      allowPublicSharing: false,
    },
  } as any;
}

const actor = {
  id: "tok_1",
  orgId: 42,
  kind: "session",
  role: "owner",
  email: "user@example.com",
  canWrite: true,
  canDelete: true,
} as any;

describe("remote-format (heuristic + Typesafe Jev)", () => {
  beforeEach(() => clearMessageFormatCache());

  test("heuristicClassifyMessage classifies status reports, decisions, checklists, and diffs", () => {
    const status = heuristicClassifyMessage([
      "### Verification & Deploy Status",
      "- **Tests:** passed locally",
      "- **Cloud Run:** pending `gcloud auth login`",
    ].join("\n"));
    expect(status.layout).toBe("status_report");
    expect(status.tone).toBe("warning");
    expect(status.needsUserAction).toBe(true);

    const decision = heuristicClassifyMessage("I found the root cause and committed the fix. Want me to deploy it to Cloud Run now?");
    expect(decision.layout).toBe("decision_needed");
    expect(decision.needsUserAction).toBe(true);

    const checklist = heuristicClassifyMessage("- [x] Done step\n- [ ] Next step");
    expect(checklist.layout).toBe("action_checklist");
    expect(checklist.needsUserAction).toBe(true);

    const diff = heuristicClassifyMessage("```diff\ndiff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n```");
    expect(diff.layout).toBe("code_review");
    expect(diff.tone).toBe("accent");
  });

  test("uses Jev when enabled, redacts secrets, and caches identical excerpts", async () => {
    let calls = 0;
    let lastState: any = null;
    const mockClient: ReflexClient = {
      enabled: () => true,
      available: () => true,
      async evaluate(input): Promise<ReflexResult> {
        calls += 1;
        lastState = input.state;
        return {
          model: "jev-latest",
          answers: {
            layout: { type: "choice", choice: "status_report", confidence: 0.94 },
            tone: { type: "choice", choice: "success", confidence: 0.91 },
            needsUserAction: { type: "noul", noul: 0.12 },
          },
        };
      },
    };

    const text = [
      "### Deployment Report",
      "Everything built cleanly using key sk-1234567890abcdefghijklmnop and all checks passed across every surface.",
      "No remaining blockers exist on local Mac, Simulator, or production gateway services.",
    ].join("\n");

    const first = await runWithContext({ org: makeOrg(true), token: actor, dataSql: {} as any }, () =>
      classifyRemoteMessage({ text, runtime: "antigravity" }, { client: mockClient }),
    );
    expect(first.source).toBe("jev");
    expect(first.model).toBe("jev-latest");
    expect(first.layout).toBe("status_report");
    expect(first.tone).toBe("success");
    expect(first.needsUserAction).toBe(false);
    expect(first.confidence).toBe(0.94);
    expect(lastState.excerpt).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(calls).toBe(1);

    // Second call hits LRU cache without invoking Jev again.
    const second = await runWithContext({ org: makeOrg(true), token: actor, dataSql: {} as any }, () =>
      classifyRemoteMessage({ text, runtime: "antigravity" }, { client: mockClient }),
    );
    expect(second.source).toBe("jev");
    expect(calls).toBe(1);
  });

  test("falls back to heuristic when jevProcessing policy is false", async () => {
    let calls = 0;
    const mockClient: ReflexClient = {
      enabled: () => true,
      available: () => true,
      async evaluate() {
        calls += 1;
        return null;
      },
    };
    const text = "### Verification & Deploy Status\n- **Tests:** passed\n- **Local Mac:** ok and verified with clean working tree and zero warnings.";
    const res = await runWithContext({ org: makeOrg(false), token: actor, dataSql: {} as any }, () =>
      classifyRemoteMessage({ text }, { client: mockClient }),
    );
    expect(res.source).toBe("heuristic");
    expect(res.layout).toBe("status_report");
    expect(calls).toBe(0);
  });

  test("falls back gracefully to heuristic when Jev returns null", async () => {
    const mockClient: ReflexClient = {
      enabled: () => true,
      available: () => true,
      async evaluate() { return null; },
    };
    const text = "### Verification & Deploy Status\n- **Tests:** passed\n- **Local Mac:** ok and verified with clean working tree and zero warnings.";
    const res = await runWithContext({ org: makeOrg(true), token: actor, dataSql: {} as any }, () =>
      classifyRemoteMessage({ text }, { client: mockClient, bypassCache: true }),
    );
    expect(res.source).toBe("heuristic");
    expect(res.layout).toBe("status_report");
  });
});
