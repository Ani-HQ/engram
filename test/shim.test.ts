import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const shim = require("../shim/index.js");

const prevXdgCache = process.env.XDG_CACHE_HOME;
const cacheRoot = mkdtempSync(path.join(tmpdir(), "engram-shim-test-"));
afterAll(() => {
  if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = prevXdgCache;
  rmSync(cacheRoot, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.XDG_CACHE_HOME = cacheRoot;
});

const HOST = "https://engram-test.us-central1.run.app";
const TOKEN = "eng_fixture-credential-never-real";

describe("retry classification", () => {
  // A timeout/error status can arrive after a write was applied. Only callers
  // that explicitly declare an operation idempotent may retry automatically.
  test("a lost response retries only for idempotent calls", () => {
    const err = new Error("fetch failed");
    expect(shim.shouldRetry(null, err, true)).toBe(true);
    expect(shim.shouldRetry(null, err, false)).toBe(false);
    expect(shim.shouldRetry(null, err, undefined)).toBe(false);
  });

  test("transient HTTP statuses retry only explicitly idempotent operations", () => {
    for (const status of [429, 502, 503, 504]) {
      expect(shim.shouldRetry(status, null, true)).toBe(true);
      expect(shim.shouldRetry(status, null, false)).toBe(false);
      expect(shim.shouldRetry(status, null, undefined)).toBe(false);
      expect(shim.shouldRetry(status, null, "true")).toBe(false);
    }
  });

  test("statuses the gateway itself produces never retry", () => {
    // 401 and 400 come from engram, and a 500 means the request was handled.
    for (const status of [400, 401, 403, 404, 500]) {
      expect(shim.shouldRetry(status, null, true)).toBe(false);
    }
  });
});

describe("tool cache", () => {
  const tools = [
    { name: "recall", description: "Search shared memory.", inputSchema: { type: "object" } },
  ];

  test("round trips through a path derived from the host", () => {
    expect(shim.writeToolCache(HOST, TOKEN, tools)).toBe(true);
    expect(shim.toolCachePath(HOST, TOKEN)).toMatch(/tools-v2-[a-f0-9]{64}\.json$/);
    expect(shim.readToolCache(HOST, TOKEN)).toEqual(tools);
    expect(readFileSync(shim.toolCachePath(HOST, TOKEN), "utf8")).not.toContain(TOKEN);
    expect(statSync(shim.toolCachePath(HOST, TOKEN)).mode & 0o777).toBe(0o600);
  });

  test("keys separate hosts apart", () => {
    expect(shim.toolCachePath("https://a.example.com", TOKEN))
      .not.toBe(shim.toolCachePath("https://b.example.com", TOKEN));
    // A host must never produce a path that escapes the cache directory.
    expect(shim.cacheKeyForHost("https://evil/../../etc")).not.toContain("/");
  });

  test("a missing, corrupt or empty cache reads as a miss rather than throwing", () => {
    expect(shim.readToolCache("https://never-written.example.com", TOKEN)).toBeNull();

    const corrupt = shim.toolCachePath("https://corrupt.example.com", TOKEN);
    mkdirSync(path.dirname(corrupt), { recursive: true });
    writeFileSync(corrupt, "{not json");
    expect(shim.readToolCache("https://corrupt.example.com", TOKEN)).toBeNull();

    shim.writeToolCache("https://empty.example.com", TOKEN, []);
    // An empty list is a miss too: serving it would advertise a server with no
    // tools, which is worse than taking the slow path.
    expect(shim.readToolCache("https://empty.example.com", TOKEN)).toBeNull();
  });

  test("an unwritable cache directory fails soft", () => {
    process.env.XDG_CACHE_HOME = "/proc/nonexistent-engram";
    expect(shim.writeToolCache(HOST, TOKEN, tools)).toBe(false);
    expect(shim.readToolCache(HOST, TOKEN)).toBeNull();
  });

  test("binds catalogs to credentials, rejects old versions and requires a credential", () => {
    expect(shim.writeToolCache(HOST, TOKEN, tools)).toBe(true);
    expect(shim.toolCachePath(HOST, TOKEN)).not.toBe(shim.toolCachePath(HOST, "eng_other-fixture"));
    expect(shim.readToolCache(HOST, "eng_other-fixture")).toBeNull();
    expect(shim.toolCachePath(HOST)).toBeNull();
    expect(shim.writeToolCache(HOST, "", tools)).toBe(false);
    writeFileSync(shim.toolCachePath(HOST, TOKEN), JSON.stringify({ version: 1, tools }));
    expect(shim.readToolCache(HOST, TOKEN)).toBeNull();
  });
});

describe("tool normalization", () => {
  test("fills the fields a cached entry must always carry", () => {
    expect(shim.normalizeTools({ tools: [{ name: "whoami" }] })).toEqual([
      { name: "whoami", description: "", inputSchema: { type: "object", properties: {} } },
    ]);
    expect(shim.normalizeTools({})).toEqual([]);
    expect(shim.normalizeTools(null)).toEqual([]);
  });
});

describe("connect-time cache seeding", () => {
  const realFetch = globalThis.fetch;
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  const target = { host: "https://seed.example.com", token: "eng_x" };

  test("writes the cache from a live tools/list", async () => {
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ result: { tools: [{ name: "recall" }, { name: "remember" }] } }),
    })) as any;

    expect(await shim.seedToolCache(target)).toBe(true);
    expect(shim.readToolCache(target.host, target.token).map((t: any) => t.name)).toEqual(["recall", "remember"]);
  });

  test("a server that cannot be reached is reported, not thrown", async () => {
    globalThis.fetch = (async () => {
      throw new Error("fetch failed");
    }) as any;

    // connect has already written the harness config by this point, so a failure
    // here must not look like a failed connect.
    expect(await shim.seedToolCache({ host: "https://unreachable.example.com", token: "t" }))
      .toBe(false);
    expect(shim.readToolCache("https://unreachable.example.com", "t")).toBeNull();
  });

  test("an empty tool list is refused rather than cached", async () => {
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ result: { tools: [] } }),
    })) as any;

    expect(await shim.seedToolCache({ host: "https://empty-seed.example.com", token: "t" }))
      .toBe(false);
  });

  test("connect-time HTML authorization denial also deletes the known-denied credential cache", async () => {
    for (const status of [401, 403]) {
      expect(shim.writeToolCache(target.host, target.token, [{ name: "record_action" }])).toBe(true);
      globalThis.fetch = (async () => new Response("<html>Authorization required</html>", { status })) as any;
      expect(await shim.seedToolCache(target)).toBe(false);
      expect(shim.readToolCache(target.host, target.token)).toBeNull();
    }
  });

  test("nothing to seed without a resolved target", async () => {
    expect(await shim.seedToolCache(null)).toBe(false);
    expect(await shim.seedToolCache({ host: "https://x.example.com" })).toBe(false);
  });
});

const shimRedact = require("../shim/redact.js");

describe("client redaction and bounded repo detection", () => {
  test("redacts tokens, query parameters, JSON secrets, and connection strings while keeping ordinary URLs", () => {
    expect(shimRedact.redactSecrets("Bearer eng_supersecrettokenvalue123")).toContain("REDACTED");
    expect(shimRedact.redactSecrets("epr_abcdefghijklmnopqrstuvwxyz1234-")).toBe("REDACTED_TOKEN");
    expect(shimRedact.redactSecrets("https://example.test/cb?api_key=secret123456")).toBe("https://example.test/cb?api_key=REDACTED");
    expect(shimRedact.redactSecrets('{"password":"top-secret"}')).toBe('{"password":"REDACTED"}');
    expect(shimRedact.redactSecrets("See https://github.com/Ani-HQ/engram/issues/22")).toContain("https://github.com/Ani-HQ/engram/issues/22");
    expect(shimRedact.redactSecrets("https://user:pass@db.example.com/engram")).toContain("REDACTED_CONNECTION");
  });

  test("normalizes git remotes without leaking embedded credentials", () => {
    expect(shimRedact.normalizeRepo("git@github.com:Ani-HQ/engram.git")).toBe("github.com/ani-hq/engram");
    expect(shimRedact.normalizeRepo("https://token@github.com/Ani-HQ/engram.git")).toBe("github.com/ani-hq/engram");
  });
});
