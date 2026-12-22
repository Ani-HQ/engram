import { afterEach, describe, expect, test } from "bun:test";
import { config } from "../gateway/src/config";
import { mcpMethodNotAllowed } from "../gateway/src/mcp-http";
import { handleWeb } from "../gateway/src/web";

describe("public gateway URLs", () => {
  const original = config.publicUrl;
  afterEach(() => { config.publicUrl = original; });

  function browserRequest() {
    return new Request("https://untrusted.example/mcp", { headers: { accept: "text/html" } });
  }

  for (const [configured, expected] of [
    ["", "https://engram.ani.computer"],
    ["https://edith.example.com", "https://edith.example.com"],
  ]) {
    test(`browser hint and pricing redirect use ${expected}`, async () => {
      config.publicUrl = configured;
      const hint = mcpMethodNotAllowed(browserRequest());
      expect(hint.status).toBe(405);
      expect(hint.headers.get("allow")).toBe("POST");
      expect(await hint.text()).toContain(`<code>${expected}/mcp</code>`);

      const hosted = await handleWeb(new Request("https://untrusted.example/hosted"));
      expect(hosted.status).toBe(302);
      expect(hosted.headers.get("location")).toBe(`${expected}/pricing`);
    });
  }

  test("the endpoint is escaped as text", async () => {
    config.publicUrl = 'https://edith.example.com/<img alt="a&b">';
    const html = await mcpMethodNotAllowed(browserRequest()).text();
    expect(html).toContain("https://edith.example.com/&lt;img alt=&quot;a&amp;b&quot;&gt;/mcp");
    expect(html).not.toContain('<img alt="a&b">');
  });
});

function python(script: string, ...args: string[]) {
  return Bun.spawnSync(["python3", `${import.meta.dir}/../deploy/${script}.py`, ...args]);
}

describe("offline domain plans", () => {
  test("dry run leaves stdout parseable and preserves the current relay by default", () => {
    const result = python("cutover-domain", "--domain", "edith.example.com", "--dry-run");
    expect(result.exitCode).toBe(0);
    const plan = JSON.parse(result.stdout.toString());
    expect(plan).toMatchObject({
      dryRun: true, publicUrl: "https://edith.example.com", project: "ani-hq",
      region: "us-central1", relayWsOrigin: null,
    });
    const steps = plan.checklist.join("\n");
    for (const item of ["Cloud Run", "Cloudflare", "OAuth", "release.py", "--public-url https://edith.example.com", "mail-series.py", "edith-relay"]) {
      expect(steps).toContain(item);
    }
    expect(result.stderr.toString()).toContain(plan.checklist[0]);
  });

  test("a separate relay uses WSS and the planner stays offline without --dry-run", () => {
    const result = python("cutover-domain", "--domain", "edith.example.com", "--relay-domain", "relay.example.com",
      "--project", "test-project", "--region", "europe-west1");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      dryRun: true, relayWsOrigin: "wss://relay.example.com", project: "test-project", region: "europe-west1",
    });
  });

  test("malformed hostnames never produce a plan", () => {
    for (const domain of ["https://example.com", "x..example.com", "example.com/path", "example.com:443", "a.example;echo"]) {
      expect(python("cutover-domain", "--domain", domain, "--dry-run").exitCode).not.toBe(0);
    }
    expect(python("cutover-domain", "--domain", "edith.example.com", "--relay-domain", "*.example.com").exitCode).not.toBe(0);
  });

  test("custom edge rules target only the new host and leave the default rule IDs alone", () => {
    const current = JSON.parse(python("configure-edge").stdout.toString());
    const next = JSON.parse(python("configure-edge", "--host", "edith.example.com").stdout.toString());
    expect(current.hostname).toBe("engram.ani.computer");
    expect(next.offline).toBe(true);
    expect(next.rules).toHaveLength(2);
    for (const rule of next.rules) {
      expect(rule.expression).toContain('http.host eq "edith.example.com"');
      expect(rule.expression).not.toContain(current.hostname);
      expect(current.rules.map((r: { ref: string }) => r.ref)).not.toContain(rule.ref);
    }
  });
});
