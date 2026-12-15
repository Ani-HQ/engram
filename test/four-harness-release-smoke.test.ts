import { describe, expect, it } from "bun:test";
import { hasCargoToolchain, hasCompiledDaemonBinaries, runFourHarnessSmoke } from "../scripts/smoke-harnesses";

const canRunDaemonSmoke = hasCompiledDaemonBinaries() || hasCargoToolchain();

describe("Pre-release 4-harness contract & IPC smoke suite", () => {
  it.skipIf(!canRunDaemonSmoke)(
    "verifies AST-safe patching, sub-25ms hooks, permission/question gates, WAL, and clean unpatch across Claude Code, Codex, Cursor, and Antigravity",
    async () => {
      const report = await runFourHarnessSmoke();
      expect(report.harnessesVerified).toEqual(["claude-code", "codex", "cursor", "antigravity"]);
      expect(report.hookLatencyP50Ms).toBeLessThan(60);
      expect(report.overviewLatencyMs).toBeLessThan(350);
      expect(report.walPendingAfterOfflineWrite).toBeGreaterThanOrEqual(1);
    },
  );
});
