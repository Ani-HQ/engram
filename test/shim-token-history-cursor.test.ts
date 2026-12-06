import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const { readSnapshot } = require("../shim/token-history-cursor.js");
const accountScope = "cursor-personal-account-source";
const now = new Date("2026-12-06T12:00:00Z");
const PRIVATE = "PRIVATE_UNKNOWN_COLUMN_ACCOUNT_EMAIL_TOKEN_CONTENT";
const headers = ["Date", "Input (w/ Cache Write)", "Input (w/o Cache Write)", "Cache Read", "Output", "Total Tokens"];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
let home: string;

beforeEach(() => { home = realpathSync(mkdtempSync(path.join(tmpdir(), "engram-cursor-history-"))); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });
const quote = (value: any) => '"' + String(value).replaceAll('"', '""') + '"';
function csv(rows: any[][], fields = headers, separator = "\r\n") { return fields.map(quote).join(",") + separator + rows.map(row => row.map(quote).join(",")).join(separator) + separator; }
function row(date = "2026-11-25T08:35:38.123Z", input: any = 10, output: any = 7, cacheRead: any = 100, cacheWrite: any = 3) {
  return [date, cacheWrite, input, cacheRead, output, [input, output, cacheRead, cacheWrite].reduce((sum, n) => sum + (typeof n === "number" ? n : 0), 0)];
}
function file(name = "usage.csv") { mkdirSync(path.join(home, "exports"), { recursive: true }); return path.join(home, "exports", name); }
const read = (name: string, prior: any = null, options: any = {}) => readSnapshot("cursor", name, prior, { home, now, accountScope, ...options });

describe("Cursor personal Usage CSV imports", () => {
  test("preserves the four disjoint token columns and original UTC days without inventing request identities", () => {
    const name = file(); writeFileSync(name, csv([row(), row("2026-11-25T09:00:00Z", 2, 4, 50, 1), row("2026-11-26T00:00:00Z", 3, 5, 10, 2)]));
    const result = read(name);
    expect(result.session).toBe(hash(`cursor:personal-usage-csv:${accountScope}`));
    expect(result.totals).toEqual({ input: 15, output: 16, cacheRead: 160, cacheWrite: 6 });
    expect(result.days).toEqual([{ date: "2026-11-25", input: 12, output: 11, cacheRead: 150, cacheWrite: 4 }, { date: "2026-11-26", input: 3, output: 5, cacheRead: 10, cacheWrite: 2 }]);
    expect(result).toMatchObject({ hasUsage: true, complete: true, cwd: null, model: null, skipped: 0, partial: 0 });
    expect(Object.keys(result.state.records)).toHaveLength(2);
    expect(Object.keys(result.state.records).every(key => /^[a-f0-9]{64}$/.test(key))).toBe(true);
    expect(JSON.stringify(result.state)).not.toContain(accountScope);
    expect(JSON.stringify(result.state)).not.toContain(name);
  });

  test("copied and overlapping exports retain one account/day maximum, while identical rows within an export remain additive", () => {
    const a = file("a.csv"), b = file("copy.csv"); const data = csv([row(), row()]);
    writeFileSync(a, data); writeFileSync(b, data);
    const first = read(a), copy = read(b);
    expect(first.totals).toEqual({ input: 20, output: 14, cacheRead: 200, cacheWrite: 6 });
    expect(copy.session).toBe(first.session); expect(copy.state.records).toEqual(first.state.records);
    expect(read(a, first.state).bytes).toBe(0);
    writeFileSync(a, csv([row()]));
    const smaller = read(a, first.state); expect(smaller.totals).toEqual(first.totals);
    writeFileSync(a, csv([row(), row(), row("2026-11-25T10:00:00Z", 1, 2, 3, 4)]));
    const larger = read(a, smaller.state);
    expect(larger.totals).toEqual({ input: 21, output: 16, cacheRead: 203, cacheWrite: 10 });
    const otherAccount = read(b, copy.state, { accountScope: "a-different-personal-account" });
    expect(otherAccount.session).not.toBe(first.session);
    expect(Object.keys(otherAccount.state.records)).not.toEqual(Object.keys(first.state.records));
  });

  test("parses reordered quoted headers, a BOM, escaped quotes and multiline ignored columns in bounded chunks", () => {
    const fields = ["Model", "Output", "Date", "Total Tokens", "Cache Read", "Input (w/o Cache Write)", "Input (w/ Cache Write)", "Account"];
    const name = file(); writeFileSync(name, '\ufeff' + csv([[PRIVATE + ', "quoted"\nsecond line', 7, "2026-11-25T08:35:38Z", 120, 100, 10, 3, PRIVATE]], fields));
    let result: any = null, passes = 0;
    while (!result?.complete && passes++ < 100) {
      result = read(name, result?.state, { maxBytes: 17 });
      expect(result.bytes).toBeLessThanOrEqual(17);
      expect(JSON.stringify(result.state)).not.toContain(PRIVATE);
    }
    expect(result).toMatchObject({ complete: true, partial: 0, hasUsage: true });
    expect(result.totals).toEqual({ input: 10, output: 7, cacheRead: 100, cacheWrite: 3 });
  });

  test("mixed-product exports attribute only explicit Cursor rows and count excluded products without retaining their labels", () => {
    const name = file(); writeFileSync(name, csv([
      ['Cursor', ...row()], ['GrokBot', ...row(undefined, 900000)], ['grok-bot', ...row(undefined, 800000)],
      ['CURSOR', ...row("2026-11-26T00:00:00Z", 2, 4, 50, 1)],
    ], ['pRoDuCt', ...headers]));
    let result: any = null;
    for (let i = 0; i < 200 && !result?.complete; i++) result = read(name, result?.state, { maxBytes: 7 });
    expect(result).toMatchObject({ hasUsage: true, complete: true, skipped: 2, partial: 0 });
    expect(result.totals).toEqual({ input: 12, output: 11, cacheRead: 150, cacheWrite: 4 });
    expect(result.days).toEqual([{ date: "2026-11-25", input: 10, output: 7, cacheRead: 100, cacheWrite: 3 }, { date: "2026-11-26", input: 2, output: 4, cacheRead: 50, cacheWrite: 1 }]);
    expect(JSON.stringify(result.state)).not.toContain('GrokBot');
  });

  test("present product columns never fall back to Cursor for blank, missing, unknown or ambiguous labels", () => {
    const labels = ['', 'Cursor, GrokBot', 'Cursor/GrokBot', 'Cursor Desktop', ' Cursor ', PRIVATE, 'Сursor'];
    const name = file(); writeFileSync(name, csv(labels.map(label => [...row(), label]).concat([row()]), [...headers, 'Product']));
    let result: any = null;
    for (let i = 0; i < 100 && !result?.complete; i++) {
      result = read(name, result?.state, { maxBytes: 17 });
      expect(JSON.stringify(result.state)).not.toContain(PRIVATE);
    }
    expect(result).toMatchObject({ hasUsage: false, complete: true, skipped: labels.length + 1, partial: 1 });
    expect(result.totals).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    const onlyOther = file('other.csv'); writeFileSync(onlyOther, csv([['Grok Bot', ...row()]], ['Product', ...headers]));
    expect(read(onlyOther)).toMatchObject({ hasUsage: false, skipped: 1, partial: 0 });
  });

  test("a product label does not authorize unsupported token headers or duplicate product columns", () => {
    const newSchema = file('new.csv'); writeFileSync(newSchema, csv([['Cursor', '2026-11-25T00:00:00Z', 100]], ['Product', 'Date', 'Input Tokens']));
    expect(read(newSchema)).toMatchObject({ hasUsage: false, partial: 1, skipped: 1 });
    const ambiguous = file('duplicate-product.csv'); writeFileSync(ambiguous, csv([['Cursor', 'GrokBot', ...row()]], ['Product', 'product', ...headers]));
    expect(read(ambiguous)).toMatchObject({ hasUsage: false, partial: 1, skipped: 1 });
  });

  test("accepts a complete final row without a newline and safely rescans if the file later grows", () => {
    const name = file(); writeFileSync(name, csv([row()]).trimEnd());
    const first = read(name); expect(first.complete).toBe(true); expect(first.totals.input).toBe(10);
    appendFileSync(name, '\r\n' + row("2026-11-25T09:00:00Z", 2, 4, 50, 1).map(quote).join(","));
    const result = read(name, first.state);
    expect(result).toMatchObject({ complete: true, totals: { input: 12, output: 11, cacheRead: 150, cacheWrite: 4 } });
  });

  test("waits for an unterminated quoted record without retaining ignored private fields", () => {
    const name = file(), data = csv([[...row(), PRIVATE + '\nmore'] ], [...headers, "Notes"]);
    const cut = data.lastIndexOf('"'); writeFileSync(name, data.slice(0, cut));
    const first = read(name); expect(first.complete).toBe(false); expect(first.hasUsage).toBe(false);
    expect(JSON.stringify(first.state)).not.toContain(PRIVATE);
    appendFileSync(name, data.slice(cut));
    expect(read(name, first.state)).toMatchObject({ complete: true, hasUsage: true, totals: { input: 10, output: 7, cacheRead: 100, cacheWrite: 3 } });
  });

  test("rejects estimates, malformed counters, wrong totals, non-UTC dates, impossible dates and future rows", () => {
    const invalid = [row(undefined, -1), row(undefined, "1e3"), row(undefined, "1,000"), row(undefined, "=SUM(A1)"), row(undefined, 1.5), row(undefined, 1000000000001),
      row("2026-02-31T00:00:00Z"), row("2026-11-25T24:00:00Z"), row("2026-11-25T00:00:00+02:00"), row("2026-11-25"), row("2027-01-01T00:00:00Z"), [...row().slice(0, 5), 999]];
    const name = file(); writeFileSync(name, csv([...invalid, row()]));
    const result = read(name);
    expect(result.totals).toEqual({ input: 10, output: 7, cacheRead: 100, cacheWrite: 3 });
    expect(result.skipped).toBe(invalid.length); expect(result.partial).toBe(1);
    const estimates = file("context.csv"); writeFileSync(estimates, csv([["2026-11-25T00:00:00Z", 12345]], ["Date", "Context Tokens Used"]));
    expect(read(estimates)).toMatchObject({ hasUsage: false, partial: 1 });
  });

  test("requires an exact unambiguous token schema and an explicit stable account scope", () => {
    const name = file(); writeFileSync(name, csv([row()]));
    const result = read(name);
    expect(read(name, result.state, { accountScope: undefined })).toMatchObject({ hasUsage: false, session: null, bytes: 0 });
    for (const [label, fields] of [["duplicate", [...headers, "Output"]], ["missing", headers.slice(0, -1)], ["renamed", headers.map(h => h === "Cache Read" ? "Cached Tokens" : h)]] as const) {
      const bad = file(label + ".csv"); writeFileSync(bad, csv([row()], [...fields]));
      expect(read(bad)).toMatchObject({ hasUsage: false, partial: 1, skipped: 1 });
    }
  });

  test("restores only validated metadata and rejects symlinks, non-CSV files, and other runtimes", () => {
    const name = file(); writeFileSync(name, csv([row()])); const first = read(name);
    const poisoned = { ...first.state, prompt: PRIVATE, accountScope: PRIVATE, scanner: { ...first.state.scanner, ignored: PRIVATE } };
    expect(JSON.stringify(read(name, poisoned).state)).not.toContain(PRIVATE);
    const link = file("link.csv"); symlinkSync(name, link); expect(read(link).hasUsage).toBe(false);
    const wrong = file("usage.jsonl"); writeFileSync(wrong, csv([row()])); expect(read(wrong).hasUsage).toBe(false);
    expect(() => readSnapshot("codex", name, null, { home, now, accountScope })).toThrow("Unsupported token history format.");
  });
});
