import { describe, expect, test } from "bun:test";
import { AGENT_CATALOG_VERSION, publicAgentCatalog } from "../gateway/src/agent-catalog";
import { ContinuationError, delegateTask } from "../gateway/src/continuation";
import { DEFAULT_POLICIES, normalizeToken } from "../gateway/src/policies";
import { withOrg } from "../gateway/src/orgs";

const TEST_ORG = {
  id: 77,
  name: "Delegate Test Org",
  slug: "delegate-test",
  kind: "team" as const,
  brainDb: "brain_org_77",
  dataDb: "brain_org_77",
  homeDir: "org-77",
  policies: DEFAULT_POLICIES,
};

function makeContinuationMockDb(initialTask?: {
  taskId: string;
  checkpointId: string;
  title: string;
  project: string | null;
  repo: string | null;
  branch: string | null;
  record: Record<string, unknown>;
}) {
  const createdTasks: any[] = [];
  const createdCheckpoints: any[] = [];
  const canvasWrites: any[] = [];

  const runSql = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<any[]> => {
    const q = strings.join(" ").replace(/\s+/g, " ").trim();
    if (q.includes("pg_advisory_xact_lock")) return [];
    if (q.includes("FROM continuation_receipts")) return [];
    if (q.includes("FROM continuation_tasks") && q.includes("FOR UPDATE")) {
      if (initialTask) {
        return [{
          id: initialTask.taskId,
          org_id: 77,
          title: initialTask.title,
          project: initialTask.project,
          created_by: "owner@example.test",
          created_at: "2026-12-12T00:00:00.000Z",
          updated_at: "2026-12-12T00:00:00.000Z",
          deleted_at: null,
          closed_at: null,
        }];
      }
      return [];
    }
    if (q.includes("FROM continuation_tasks")) {
      if (initialTask) {
        return [{
          id: initialTask.taskId,
          org_id: 77,
          title: initialTask.title,
          project: initialTask.project,
          created_by: "owner@example.test",
          created_at: "2026-12-12T00:00:00.000Z",
          updated_at: "2026-12-12T00:00:00.000Z",
          deleted_at: null,
          closed_at: null,
        }];
      }
      return [];
    }
    if (q.includes("FROM continuation_heads")) {
      if (initialTask) {
        return [{
          org_id: 77,
          task_id: initialTask.taskId,
          lineage: "main",
          checkpoint_id: initialTask.checkpointId,
          revision: 2,
          updated_at: "2026-12-12T00:05:00.000Z",
          record_hash: "prev_hash",
          head_record: initialTask.record,
          head_author: "codex",
        }];
      }
      return [];
    }
    if (q.includes("FROM continuation_checkpoints") && q.includes("ORDER BY created_at DESC")) {
      if (initialTask) {
        return [{
          id: initialTask.checkpointId,
          org_id: 77,
          task_id: initialTask.taskId,
          lineage: "main",
          parent_id: null,
          revision: 2,
          trigger: "milestone",
          record: initialTask.record,
          author: "codex",
          harness: "codex",
          repo: initialTask.repo,
          branch: initialTask.branch,
          run_id: null,
          created_at: "2026-12-12T00:05:00.000Z",
        }];
      }
      return [];
    }
    if (q.includes("FROM continuation_checkpoints")) {
      if (initialTask) {
        return [{
          id: initialTask.checkpointId,
          org_id: 77,
          task_id: initialTask.taskId,
          lineage: "main",
          parent_id: null,
          revision: 2,
          trigger: "milestone",
          record: initialTask.record,
          author: "codex",
          harness: "codex",
          repo: initialTask.repo,
          branch: initialTask.branch,
          run_id: null,
          created_at: "2026-12-12T00:05:00.000Z",
        }];
      }
      return [];
    }
    if (q.startsWith("INSERT INTO continuation_tasks")) {
      const [id, orgId, title, project, createdBy] = values;
      const row = {
        id,
        org_id: orgId,
        title,
        project,
        created_by: createdBy,
        created_at: "2026-12-12T01:00:00.000Z",
        updated_at: "2026-12-12T01:00:00.000Z",
      };
      createdTasks.push(row);
      return [row];
    }
    if (q.startsWith("INSERT INTO continuation_checkpoints")) {
      const [id, orgId, taskId, lineage, parentId, revision, trigger, record, _hash, author, runId, harness, repo, branch] = values;
      const row = {
        id,
        org_id: orgId,
        task_id: taskId,
        lineage,
        parent_id: parentId,
        revision,
        trigger,
        record,
        author,
        run_id: runId,
        harness,
        repo,
        branch,
        created_at: "2026-12-12T01:00:00.000Z",
      };
      createdCheckpoints.push(row);
      return [row];
    }
    if (q.startsWith("INSERT INTO work_canvases")) {
      canvasWrites.push(values);
      return [];
    }
    return [];
  };

  const sqlFn = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => runSql(strings, ...values),
    {
      json: (v: unknown) => v,
      begin: async (cb: (tx: any) => Promise<any>) => cb(sqlFn),
    },
  );
  return { sqlFn: sqlFn as any, createdTasks, createdCheckpoints, canvasWrites };
}

describe("agent catalog launch metadata & task delegation", () => {
  test("agent catalog v3 declares safe launch metadata for every harness", () => {
    const cat = publicAgentCatalog();
    expect(cat.version).toBe(AGENT_CATALOG_VERSION);
    expect(cat.version).toBe(3);
    expect(cat.harnesses.some(h => h.harness === "grok-bot")).toBe(true);
    for (const entry of cat.harnesses) {
      expect(["terminal_cli", "ide_workspace", "desktop_app", "clipboard_only"]).toContain(entry.launch.mode);
      if (entry.launch.binary) {
        expect(entry.launch.binary).toMatch(/^[a-zA-Z0-9._-]{1,32}$/);
      }
      if (entry.launch.promptFlag) {
        expect(entry.launch.promptFlag).toMatch(/^-[a-zA-Z]$|^--[a-z0-9-]{1,32}$/);
      }
    }
    const claude = cat.harnesses.find(h => h.harness === "claude-code")!;
    expect(claude.launch).toEqual({
      mode: "terminal_cli",
      binary: "claude",
      promptDelivery: "positional",
    });
    const gemini = cat.harnesses.find(h => h.harness === "gemini-cli")!;
    expect(gemini.launch.promptFlag).toBe("-i");
    const cursor = cat.harnesses.find(h => h.harness === "cursor")!;
    expect(cursor.launch.mode).toBe("ide_workspace");
  });

  test("delegateTask creates a quick delegated handoff + Workboard canvas + pickUp prompt", async () => {
    const actor = normalizeToken({
      name: "owner@example.test",
      orgId: 77,
      role: "owner",
      kind: "session",
      email: "owner@example.test",
    });
    const { sqlFn, createdCheckpoints, canvasWrites } = makeContinuationMockDb();
    const res = await withOrg(TEST_ORG as any, actor, () =>
      delegateTask(actor, {
        requestId: "req_quick_delegate_1",
        objective: "Run staging deploy and verify /healthz endpoint",
        project: "engram",
        repo: "Ani-HQ/engram",
        branch: "main",
        sphere: "work",
        targetHarness: "claude-code",
        targetLabel: "Claude Code",
      }, sqlFn),
    );

    expect(res.ok).toBe(true);
    expect(res.taskId).toMatch(/^task_[a-f0-9]{32}$/);
    expect(res.title).toBe("Run staging deploy and verify /healthz endpoint");
    expect(res.targetHarness).toBe("claude-code");
    expect(res.pickUp?.prompt).toContain(res.taskId);
    expect(res.pickUp?.prompt).toContain("Load it with resume_task");
    expect(createdCheckpoints).toHaveLength(1);
    expect(createdCheckpoints[0].repo).toBe("Ani-HQ/engram");
    expect(canvasWrites.length).toBeGreaterThanOrEqual(1);
    expect(canvasWrites[0][5]).toBe("work");
  });

  test("delegateTask advances an existing task while preserving prior decisions and plan steps", async () => {
    const actor = normalizeToken({
      name: "owner@example.test",
      orgId: 77,
      role: "owner",
      kind: "session",
      email: "owner@example.test",
    });
    const existingTaskId = "task_11112222333344445555666677778888";
    const { sqlFn, createdCheckpoints } = makeContinuationMockDb({
      taskId: existingTaskId,
      checkpointId: "cp_11112222333344445555666677778888",
      title: "Launch Menu Bar Handoffs",
      project: "engram",
      repo: "Ani-HQ/engram",
      branch: "feat/handoff",
      record: {
        objective: "Build 1-click menu bar handoffs",
        next: "Wire SwiftUI popover",
        plan: [{ id: "s1", step: "Rust hub endpoint", status: "done" }],
        decisions: [{ text: "Use POSIX single-quoted .command scripts instead of Accessibility injection" }],
      },
    });

    const res = await withOrg(TEST_ORG as any, actor, () =>
      delegateTask(actor, {
        requestId: "req_existing_handoff_1",
        taskId: existingTaskId,
        targetHarness: "codex",
        targetLabel: "Codex",
        sphere: "project:engram",
      }, sqlFn),
    );

    expect(res.ok).toBe(true);
    expect(res.taskId).toBe(existingTaskId);
    expect(res.repo).toBe("Ani-HQ/engram");
    expect(res.pickUp?.prompt).toContain("Launch Menu Bar Handoffs");
    expect(createdCheckpoints).toHaveLength(1);
    const savedRecord = createdCheckpoints[0].record;
    expect(savedRecord.decisions).toEqual([
      { text: "Use POSIX single-quoted .command scripts instead of Accessibility injection" },
    ]);
    expect(savedRecord.plan).toEqual([
      { id: "s1", step: "Rust hub endpoint", status: "done" },
    ]);
  });

  test("delegateTask attaches observedSnapshot facet and observedRefs while staying within resume envelope", async () => {
    const actor = normalizeToken({
      name: "owner@example.test",
      orgId: 77,
      role: "owner",
      kind: "session",
      email: "owner@example.test",
    });
    const { sqlFn, createdCheckpoints, canvasWrites } = makeContinuationMockDb();
    const res = await withOrg(TEST_ORG as any, actor, () =>
      delegateTask(actor, {
        requestId: "req_observed_snap_1",
        objective: "Continue feature work cleanly",
        project: "engram",
        repo: "Ani-HQ/engram",
        branch: "feat/handoff",
        sphere: "work",
        targetHarness: "codex",
        targetLabel: "Codex",
        observedSnapshot: "branch feat/handoff (abc1234); 2 modified file(s): gateway/src/continuation.ts, crates/engramd/src/handoff.rs",
        observedRefs: [
          { kind: "commit", sha: "abc1234" },
          { kind: "path", path: "gateway/src/continuation.ts" },
          { kind: "path", path: "crates/engramd/src/handoff.rs" },
        ],
      }, sqlFn),
    );

    expect(res.ok).toBe(true);
    expect(createdCheckpoints[0].record.refs).toEqual([
      { kind: "commit", sha: "abc1234" },
      { kind: "path", path: "gateway/src/continuation.ts" },
      { kind: "path", path: "crates/engramd/src/handoff.rs" },
    ]);
    const crdtState = canvasWrites[0][7];
    expect(crdtState.facets.local_snapshot.branches[0].value).toContain("feat/handoff");
  });

  test("delegateTask rejects empty quick delegates and read-only actors", async () => {
    const owner = normalizeToken({
      name: "owner@example.test",
      orgId: 77,
      role: "owner",
      kind: "session",
      email: "owner@example.test",
    });
    const reader = normalizeToken({ name: "readonly", orgId: 77, canWrite: false });
    const { sqlFn } = makeContinuationMockDb();

    await expect(
      withOrg(TEST_ORG as any, owner, () => delegateTask(owner, { targetHarness: "codex" }, sqlFn)),
    ).rejects.toThrow(ContinuationError);

    await expect(
      withOrg(TEST_ORG as any, reader, () => delegateTask(reader, { objective: "Blocked write" }, sqlFn)),
    ).rejects.toThrow(ContinuationError);
  });
});
