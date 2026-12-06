import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const { readSnapshot } = require("../shim/token-history-antigravity.js");
const SESSION = "d4149c22-a4f5-4f43-8d0f-17ad482fd1aa";
const OTHER_SESSION = "b254f19f-7333-4f78-99f4-316d64a075ad";
const PRIVATE = "PRIVATE_PROMPT_RESPONSE_TOOL_ARGUMENTS";
const now = new Date("2026-12-06T12:00:00Z");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
let home: string;

beforeEach(() => { home = realpathSync(mkdtempSync(path.join(tmpdir(), "engram-antigravity-history-"))); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function logFile(session = SESSION, product = "antigravity") {
  const file = path.join(home, ".gemini", product, "brain", session, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(path.dirname(file), { recursive: true });
  return file;
}
function step(index: number, input: number, output: number, cacheRead: number, extra: any = {}) {
  return JSON.stringify({ step_index: index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
    created_at: "2026-11-25T08:35:38Z", model: "gemini-4-neon-xhigh", input_tokens: input, output_tokens: output,
    cache_read_tokens: cacheRead, content: PRIVATE, thinking: PRIVATE, tool_calls: [{ arguments: PRIVATE }], ...extra }) + "\n";
}
const read = (file: string, prior: any = null, extra: any = {}) => readSnapshot("antigravity", file, prior, { home, now, ...extra });

describe("Antigravity native token history", () => {
  test("counts separate planner and compaction calls, using exclusive cached input and original UTC dates", () => {
    const file = logFile();
    writeFileSync(file, step(1, 10, 7, 100) + step(2, 20, 9, 200, { type: "CHECKPOINT", source: "SYSTEM", created_at: "2026-11-26T00:20:00+02:00", model: undefined }) +
      step(3, 3, 4, 50, { created_at: "2026-11-26T12:00:00Z", status: "ERROR", cache_write_tokens: 2 }));
    const result = read(file);
    expect(result.session).toBe(hash(`antigravity:${SESSION}`));
    expect(result.totals).toEqual({ input: 33, output: 20, cacheRead: 350, cacheWrite: 2 });
    expect(result.days).toEqual([{ date: "2026-11-25", input: 30, output: 16, cacheRead: 300, cacheWrite: 0 }, { date: "2026-11-26", input: 3, output: 4, cacheRead: 50, cacheWrite: 2 }]);
    expect(result).toMatchObject({ hasUsage: true, complete: true, cwd: null, model: "gemini-4-neon-xhigh", skipped: 0, partial: 0 });
    const serialized = JSON.stringify(result.state);
    for (const privateValue of [PRIVATE, SESSION, file]) expect(serialized).not.toContain(privateValue);
    expect(Object.keys(result.state.records).every((id: string) => /^[a-f0-9]{64}$/.test(id))).toBe(true);
    expect(serialized).not.toContain('"thinking"');
  });

  test("deduplicates per-conversation step indices and grows corrected usage without counting replayed calls twice", () => {
    const file = logFile();
    writeFileSync(file, step(42, 10, 1, 100) + step(42, 10, 7, 100));
    let result = read(file);
    expect(result.totals).toEqual({ input: 10, output: 7, cacheRead: 100, cacheWrite: 0 });
    const unchanged = read(file, JSON.parse(JSON.stringify(result.state)));
    expect(unchanged.bytes).toBe(0);
    appendFileSync(file, step(42, 8, 3, 50) + step(43, 2, 4, 10));
    result = read(file, result.state);
    expect(result.totals).toEqual({ input: 12, output: 11, cacheRead: 110, cacheWrite: 0 });
    expect(result.state.recordCount).toBe(2);
  });

  test("keeps app and CLI identity stable and excludes full transcripts and segment copies", () => {
    const file = logFile(SESSION, "antigravity-cli");
    writeFileSync(file, step(1, 1, 2, 3));
    expect(read(file).session).toBe(hash(`antigravity:${SESSION}`));
    for (const name of ["transcript_full.jsonl", "00000000.jsonl"]) {
      const copy = path.join(path.dirname(file), name); writeFileSync(copy, step(1, 500, 500, 500));
      expect(read(copy)).toMatchObject({ hasUsage: false, complete: false, session: null, bytes: 0 });
    }
    const other = logFile(OTHER_SESSION); writeFileSync(other, step(1, 3, 4, 5));
    expect(read(other, read(file).state).totals).toEqual({ input: 3, output: 4, cacheRead: 5, cacheWrite: 0 });
  });

  test("bounds reads, waits for a partial last line, and resumes without retaining line contents", () => {
    const file = logFile(); const lines = Array.from({ length: 12 }, (_, index) => step(index, 1, 2, 3)).join("");
    writeFileSync(file, lines);
    let result: any = read(file, null, { maxBytes: 1024 });
    expect(result.bytes).toBeLessThanOrEqual(1024); expect(result.complete).toBe(false);
    for (let i = 0; i < 20 && !result.complete; i++) result = read(file, result.state, { maxBytes: 1024 });
    expect(result).toMatchObject({ complete: true, totals: { input: 12, output: 24, cacheRead: 36, cacheWrite: 0 } });
    const next = step(12, 4, 5, 6);
    appendFileSync(file, next.slice(0, 80));
    result = read(file, result.state); expect(result.complete).toBe(false);
    expect(JSON.stringify(result.state)).not.toContain(PRIVATE);
    appendFileSync(file, next.slice(80)); result = read(file, result.state);
    expect(result.totals).toEqual({ input: 16, output: 29, cacheRead: 42, cacheWrite: 0 });
  });

  test("rescans a replaced or rewritten native snapshot while retaining hashed deduplication", () => {
    const file = logFile(); writeFileSync(file, step(1, 10, 2, 100));
    let result = read(file);
    const replacement = path.join(path.dirname(file), "replacement.tmp");
    writeFileSync(replacement, step(1, 10, 2, 100) + step(2, 5, 3, 50)); renameSync(replacement, file);
    result = read(file, result.state);
    expect(result.totals).toEqual({ input: 15, output: 5, cacheRead: 150, cacheWrite: 0 });
    writeFileSync(file, step(2, 5, 3, 50)); result = read(file, result.state);
    expect(result.totals).toEqual({ input: 15, output: 5, cacheRead: 150, cacheWrite: 0 });
  });

  test("ignores content estimates and malformed counters, preserving trustworthy undated usage", () => {
    const file = logFile();
    writeFileSync(file, '{"broken"\n' + step(1, -1, 2, 3) + step(2, 1.5, 2, 3) + step(3, 1, 2, 3, { cache_read_tokens: "100" }) +
      step(4, 100, 100, 100, { type: "GENERIC", source: "TOOL", content: { input_tokens: 10000 } }) +
      step(5, 1, 2, 3, { type: "PLANNER_RESPONSE", source: "USER" }) +
      step(6, 7, 8, 9, { created_at: "2026-02-31T12:00:00Z" }) + step(7, 4, 5, 6, { created_at: "2027-01-01T00:00:00Z" }) +
      JSON.stringify({ step_index: 8, source: "MODEL", type: "PLANNER_RESPONSE", contextTokensUsed: 900000, promptTokenBreakdown: { totalUsedTokens: 900000 } }) + "\n");
    const result = read(file);
    expect(result.totals).toEqual({ input: 11, output: 13, cacheRead: 15, cacheWrite: 0 });
    expect(result.days).toEqual([]); expect(result.partial).toBe(1); expect(result.skipped).toBe(7);
    expect(result.hasUsage).toBe(true);
  });

  test("keeps actual usage undated when native ISO calendar, clock, timezone or precision is invalid", () => {
    const invalid = [
      "2026-11-25T24:00:00Z", "2026-11-25T25:00:00Z", "2026-11-25T12:60:00Z", "2026-11-25T12:00:60Z",
      "2026-11-25T12:00:00+24:00", "2026-11-25T12:00:00+01:60", "2026-11-25T12:00:00", "2026-11-25 12:00:00Z",
      "2026-02-29T12:00:00Z", "2026-04-31T12:00:00Z", "2026-11-25T12:00:00.1234567890Z", "2000-01-01T00:00:00+02:00",
    ];
    const file = logFile(); writeFileSync(file, invalid.map((created_at, index) => step(index, 1, 2, 3, { created_at })).join(""));
    const result = read(file);
    expect(result.totals).toEqual({ input: invalid.length, output: invalid.length * 2, cacheRead: invalid.length * 3, cacheWrite: 0 });
    expect(result.days).toEqual([]); expect(result.hasUsage).toBe(true); expect(result.partial).toBe(1); expect(result.skipped).toBe(invalid.length);
    expect(Object.values(result.state.records).every((record: any) => record.day === null)).toBe(true);
  });

  test("accepts real leap days and explicit timezone boundaries while preserving nanosecond ISO dates", () => {
    const file = logFile(); writeFileSync(file,
      step(1, 1, 2, 3, { created_at: "2024-02-29T23:59:59Z" }) +
      step(2, 4, 5, 6, { created_at: "2026-11-25T00:10:00+02:00" }) +
      step(3, 7, 8, 9, { created_at: "2026-11-25T12:00:00.123456789Z" }));
    const result = read(file);
    expect(result.days).toEqual([
      { date: "2024-02-29", input: 1, output: 2, cacheRead: 3, cacheWrite: 0 },
      { date: "2026-11-24", input: 4, output: 5, cacheRead: 6, cacheWrite: 0 },
      { date: "2026-11-25", input: 7, output: 8, cacheRead: 9, cacheWrite: 0 },
    ]);
    expect(result.partial).toBe(0); expect(result.skipped).toBe(0);
  });

  test("recovers usage on a previously oversized line when the caller supplies a larger bounded budget", () => {
    const file = logFile(); writeFileSync(file, step(1, 10, 20, 100, { content: PRIVATE.repeat(100) }) + step(2, 1, 2, 3));
    let result: any = null;
    for (let i = 0; i < 10; i++) result = read(file, result?.state, { maxBytes: 1024 });
    expect(result.totals.input).toBe(1); expect(result.partial).toBe(1);
    result = read(file, result.state, { maxBytes: 8192 });
    expect(result.totals).toEqual({ input: 11, output: 22, cacheRead: 103, cacheWrite: 0 });
    expect(result.complete).toBe(true);
  });

  test("honors an explicitly small byte budget and restores only numeric reader state", () => {
    const file = logFile(); writeFileSync(file, step(1, 1, 2, 3));
    expect(read(file, null, { maxBytes: 17 }).bytes).toBeLessThanOrEqual(17);
    const result = read(file);
    const poisoned = { ...result.state, transcript: PRIVATE, context: { prompt: PRIVATE }, cwd: PRIVATE };
    const restored = read(file, poisoned);
    expect(restored.totals).toEqual(result.totals);
    expect(JSON.stringify(restored.state)).not.toContain(PRIVATE);
  });

  test("rejects symlinked files, symlinked parents, noncanonical paths, and unsupported runtimes", () => {
    const file = logFile(); writeFileSync(file, step(1, 1, 2, 3));
    const target = path.join(home, "outside.jsonl"); writeFileSync(target, step(9, 100, 100, 100));
    rmSync(file); symlinkSync(target, file); expect(read(file).hasUsage).toBe(false);
    rmSync(path.dirname(file), { recursive: true }); symlinkSync(home, path.dirname(file)); expect(read(file).hasUsage).toBe(false);
    expect(read(path.join(home, "transcript.jsonl")).hasUsage).toBe(false);
    expect(() => readSnapshot("cursor", file, null, { home, now })).toThrow("Unsupported token history format.");
  });
});
