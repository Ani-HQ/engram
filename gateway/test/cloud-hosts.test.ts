import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type postgres from "postgres";
import {
  ALLOWED_CLOUDRUN_REGIONS,
  buildManualBootstrapInstructions,
  getConfiguredRunnerUrl,
  validateHostLabel,
  validateHostProvider,
  validateHostRegion,
  validateHostRepoUrl,
  validateIdleTimeoutSec,
} from "../src/cloud-hosts";
import { CLOUD_HOSTS_SCHEMA_VERSION, ensureCloudHostsSchema } from "../src/cloud-hosts-schema";
import { handleRemoteDevicesApi } from "../src/remote-devices";
import { normalizeToken, type TokenRecord } from "../src/policies";

const ENV_KEYS = ["ENGRAM_CLOUD_HOST_RUNNER_URL", "ENGRAM_CLOUD_HOST_RUNNER_TOKEN"] as const;
const originalEnv = new Map(ENV_KEYS.map(key => [key, process.env[key]]));

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const owner = normalizeToken({
  name: "Owner",
  orgId: 7,
  kind: "session",
  email: "owner@example.test",
  role: "owner",
  canWrite: true,
  canDelete: true,
});
const alice = normalizeToken({
  name: "Alice",
  orgId: 7,
  kind: "session",
  email: "alice@example.test",
  role: "member",
  canWrite: true,
  canDelete: true,
});
const bob = normalizeToken({
  name: "Bob",
  orgId: 7,
  kind: "session",
  email: "bob@example.test",
  role: "member",
  canWrite: true,
  canDelete: true,
});
const readOnlyMember = normalizeToken({
  name: "Reader",
  orgId: 7,
  kind: "session",
  email: "reader@example.test",
  role: "member",
  canWrite: false,
  canDelete: false,
});
const oauthActor = normalizeToken({
  name: "OAuth",
  orgId: 7,
  kind: "oauth",
  email: "alice@example.test",
  role: "member",
  canWrite: true,
  canDelete: true,
});

function makeRequest(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://edith.example.test${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Engram-Console": "1", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function createFixture(fetchImpl?: typeof fetch) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE orgs (id PRIMARY KEY, brain_db, data_db, home_dir, created_at DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO orgs (id, brain_db, data_db, home_dir) VALUES (7, 'brain_org_7', 'brain_org_7', 'org-7');
    CREATE TABLE remote_paired_devices (
      id PRIMARY KEY, org_id, user_email, label, kind, display_profile, sig_alg, verify_key_hex, x25519_pub_hex,
      host_id, caps_mask, routing_id_hash, host_bound_email, created_at DEFAULT CURRENT_TIMESTAMP, revoked_at, last_seen_at
    );
    CREATE TABLE cloud_hosts (
      id PRIMARY KEY, org_id, owner_email, label, provider, region, status, relay_host_id, repo_url,
      idle_timeout_sec, last_active_at, created_at DEFAULT CURRENT_TIMESTAMP, updated_at DEFAULT CURRENT_TIMESTAMP, terminated_at
    );
  `);

  const query = (strings: TemplateStringsArray, ...values: (string | number | null)[]) => {
    const stmt = strings
      .join("?")
      .replaceAll("clock_timestamp()", "CURRENT_TIMESTAMP")
      .replaceAll("now()", "CURRENT_TIMESTAMP");
    if (stmt.includes("pg_advisory_xact_lock")) {
      return Promise.resolve([]);
    }
    return db.query(stmt).all(...values);
  };
  const sql = Object.assign(query, {
    async begin(fn: (tx: typeof query) => Promise<unknown>) {
      db.exec("BEGIN");
      try {
        const result = await fn(query);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  }) as unknown as postgres.Sql;

  async function send(req: Request, actor: TokenRecord | null = alice) {
    const res = await handleRemoteDevicesApi(req, {
      db: sql,
      authenticate: async () => actor,
      fetchImpl,
    });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    return res;
  }

  return { db, sql, send, [Symbol.dispose]() { db.close(); } };
}

describe("cloud-hosts schema", () => {
  test("exports version and creates metadata-only table and indexes", async () => {
    expect(CLOUD_HOSTS_SCHEMA_VERSION).toBe(2026122701);
    const statements: string[] = [];
    const mockDb = ((strings: TemplateStringsArray) => {
      statements.push(strings.join("?"));
      return Promise.resolve([]);
    }) as unknown as postgres.Sql;
    await ensureCloudHostsSchema(mockDb);
    const joined = statements.join("\n");
    expect(joined).toContain("CREATE TABLE IF NOT EXISTS cloud_hosts");
    expect(joined).toContain("cloud_hosts_org_created_idx");
    expect(joined).toContain("cloud_hosts_org_owner_active_idx");
    expect(joined).not.toMatch(/\b(password|secret|token|ssh_key|private_key)\b/i);
  });
});

describe("cloud-hosts validation helpers", () => {
  test("validateHostRepoUrl accepts public https repo URLs and rejects unsafe URLs", () => {
    expect(validateHostRepoUrl(undefined)).toBeNull();
    expect(validateHostRepoUrl(null)).toBeNull();
    expect(validateHostRepoUrl("")).toBeNull();
    expect(validateHostRepoUrl("https://github.com/org/repo")).toBe("https://github.com/org/repo");
    expect(validateHostRepoUrl("https://gitlab.com/team/project.git")).toBe("https://gitlab.com/team/project.git");
    expect(validateHostRepoUrl("https://172.15.0.1/org/repo")).toBe("https://172.15.0.1/org/repo");
    expect(validateHostRepoUrl("https://172.32.0.1/org/repo")).toBe("https://172.32.0.1/org/repo");

    const rejected = [
      "http://github.com/org/repo",
      "ssh://git@github.com/org/repo.git",
      "file:///etc/passwd",
      "git://github.com/org/repo.git",
      "https://user:pass@github.com/org/repo",
      "https://token@github.com/org/repo",
      "https://@github.com/org/repo",
      "https://localhost/org/repo",
      "https://localhost./org/repo",
      "https://sub.localhost/org/repo",
      "https://machine.local/org/repo",
      "https://service.internal/org/repo",
      "https://metadata/computeMetadata/v1",
      "https://127.0.0.1/org/repo",
      "https://127.1/org/repo",
      "https://0x7f000001/org/repo",
      "https://0.0.0.0/org/repo",
      "https://10.0.0.1/org/repo",
      "https://100.64.0.1/org/repo",
      "https://169.254.169.254/latest/meta-data",
      "https://172.16.0.1/org/repo",
      "https://172.31.255.254/org/repo",
      "https://192.168.1.5/org/repo",
      "https://[::1]/org/repo",
      "https://[fc00::1]/org/repo",
      "https://[fd12:3456::1]/org/repo",
      "https://[fe80::1]/org/repo",
      "https://[::ffff:127.0.0.1]/org/repo",
      "https://[::ffff:169.254.169.254]/org/repo",
      "https://[::127.0.0.1]/org/repo",
      "https://[64:ff9b::127.0.0.1]/org/repo",
      "https://[2002:7f00:0001::]/org/repo",
    ];
    for (const url of rejected) {
      expect(() => validateHostRepoUrl(url)).toThrow();
    }
  });

  test("validates label, provider, region, idleTimeoutSec, and runner URL", () => {
    expect(validateHostLabel("  Build Box  ")).toBe("Build Box");
    expect(() => validateHostLabel("")).toThrow();
    expect(() => validateHostLabel("   ")).toThrow();
    expect(() => validateHostLabel("a".repeat(81))).toThrow();
    expect(() => validateHostLabel("bad\nlabel")).toThrow();

    expect(validateHostProvider("cloudrun")).toBe("cloudrun");
    expect(validateHostProvider("ssh_host")).toBe("ssh_host");
    expect(validateHostProvider("mac")).toBe("mac");
    expect(validateHostProvider("linux")).toBe("linux");
    expect(() => validateHostProvider("ec2")).toThrow();

    expect(ALLOWED_CLOUDRUN_REGIONS).toEqual([
      "us-central1",
      "us-east1",
      "us-west1",
      "europe-west1",
      "asia-southeast1",
      "asia-northeast1",
    ]);

    expect(validateHostRegion(undefined)).toBe("us-central1");
    expect(validateHostRegion("EU-WEST1")).toBe("eu-west1");
    expect(() => validateHostRegion("-bad")).toThrow();
    expect(() => validateHostRegion("a")).toThrow();
    expect(() => validateHostRegion("us central")).toThrow();

    expect(validateIdleTimeoutSec(undefined)).toBe(1800);
    expect(validateIdleTimeoutSec(300)).toBe(300);
    expect(validateIdleTimeoutSec(86400)).toBe(86400);
    expect(() => validateIdleTimeoutSec(299)).toThrow();
    expect(() => validateIdleTimeoutSec(86401)).toThrow();
    expect(() => validateIdleTimeoutSec(600.5)).toThrow();
    expect(() => validateIdleTimeoutSec("600")).toThrow();

    expect(getConfiguredRunnerUrl(undefined)).toBeNull();
    expect(getConfiguredRunnerUrl("http://runner.example.test")).toBeNull();
    expect(getConfiguredRunnerUrl("https://user:pass@runner.example.test")).toBeNull();
    expect(getConfiguredRunnerUrl("https://runner.example.test/v1/")).toBe("https://runner.example.test/v1");
  });

  test("builds safe manual bootstrap instructions referencing host tooling", () => {
    const docker = buildManualBootstrapInstructions("cloudrun", { id: "ch_abc123", label: 'My "Cloud" $Host' });
    expect(docker.mode).toBe("manual_docker");
    expect(docker.commands.join("\n")).toContain("Dockerfile.host");
    expect(docker.commands.join("\n")).toContain('\\"Cloud\\" \\$Host');

    const ssh = buildManualBootstrapInstructions("ssh_host", { id: "ch_xyz", label: "Linux Box" });
    expect(ssh.mode).toBe("manual_ssh");
    expect(ssh.commands.join("\n")).toContain("scripts/edith-host-add.sh");
    expect(ssh.commands.join("\n")).toContain("engramd host-serve");
  });
});

describe("cloud-hosts API lifecycle and authorization", () => {
  test("runner-unset POST returns truthful stopped status and manual bootstrap instructions", async () => {
    delete process.env.ENGRAM_CLOUD_HOST_RUNNER_URL;
    using f = createFixture();

    const cloudRes = await f.send(makeRequest("/api/remote/hosts", "POST", {
      label: "Cloud Dev",
      provider: "cloudrun",
      repoUrl: "https://github.com/org/repo",
      idleTimeoutSec: 900,
    }), alice);
    expect(cloudRes.status).toBe(201);
    const cloudData = await cloudRes.json() as any;
    expect(cloudData.ok).toBe(true);
    expect(cloudData.runnerConfigured).toBe(false);
    expect(cloudData.provisioningMode).toBe("manual_docker");
    expect(cloudData.host.status).toBe("stopped");
    expect(cloudData.host.region).toBe("us-central1");
    expect(cloudData.host.idleTimeoutSec).toBe(900);
    expect(cloudData.host.repoUrl).toBe("https://github.com/org/repo");
    expect(cloudData.bootstrap.commands.join("\n")).toContain("Dockerfile.host");

    const sshRes = await f.send(makeRequest("/api/remote/hosts", "POST", {
      label: "Office Linux",
      provider: "ssh_host",
    }), alice);
    expect(sshRes.status).toBe(201);
    const sshData = await sshRes.json() as any;
    expect(sshData.runnerConfigured).toBe(false);
    expect(sshData.provisioningMode).toBe("manual_ssh");
    expect(sshData.host.status).toBe("stopped");
    expect(sshData.bootstrap.commands.join("\n")).toContain("scripts/edith-host-add.sh");
    expect(sshData.bootstrap.commands.join("\n")).toContain("engramd host-serve");
  });

  test("enforces max 3 active cloudrun hosts per org while allowing ssh_host entries", async () => {
    delete process.env.ENGRAM_CLOUD_HOST_RUNNER_URL;
    using f = createFixture();

    const ids: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const res = await f.send(makeRequest("/api/remote/hosts", "POST", {
        label: `Cloud ${i}`,
        provider: "cloudrun",
      }), alice);
      expect(res.status).toBe(201);
      ids.push(((await res.json()) as any).host.id);
    }

    const fourth = await f.send(makeRequest("/api/remote/hosts", "POST", {
      label: "Cloud 4",
      provider: "cloudrun",
    }), bob);
    expect(fourth.status).toBe(409);

    const ssh = await f.send(makeRequest("/api/remote/hosts", "POST", {
      label: "SSH Box",
      provider: "ssh_host",
    }), bob);
    expect(ssh.status).toBe(201);

    // Terminating one cloudrun host frees a quota slot.
    const del = await f.send(makeRequest(`/api/remote/hosts/${ids[0]}`, "DELETE"), alice);
    expect(del.status).toBe(200);
    const retry = await f.send(makeRequest("/api/remote/hosts", "POST", {
      label: "Cloud Replacement",
      provider: "cloudrun",
      region: "asia-northeast1",
    }), bob);
    expect(retry.status).toBe(201);
  });

  test("rejects disallowed cloudrun region before inserting or consuming quota", async () => {
    delete process.env.ENGRAM_CLOUD_HOST_RUNNER_URL;
    using f = createFixture();

    const bad = await f.send(makeRequest("/api/remote/hosts", "POST", {
      label: "Unsupported Region",
      provider: "cloudrun",
      region: "antarctica-south1",
    }), alice);
    expect(bad.status).toBe(400);

    const listed = await (await f.send(makeRequest("/api/remote/hosts"), alice)).json() as any;
    expect(listed.hosts).toEqual([]);
  });

  test("scopes GET visibility and pairedHosts between owner and members", async () => {
    delete process.env.ENGRAM_CLOUD_HOST_RUNNER_URL;
    using f = createFixture();

    f.db.exec(`
      INSERT INTO remote_paired_devices (id, org_id, user_email, label, kind, display_profile, sig_alg, verify_key_hex, x25519_pub_hex, host_id, caps_mask, last_seen_at)
      VALUES
        ('d1', 7, 'alice@example.test', 'Phone A', 'phone', 'RichMobile', 'Ed25519', '${"aa".repeat(32)}', '${"bb".repeat(32)}', 'alice-mac', 7, '2026-12-27T08:00:00Z'),
        ('d2', 7, 'bob@example.test', 'Phone B', 'phone', 'RichMobile', 'Ed25519', '${"cc".repeat(32)}', '${"dd".repeat(32)}', 'bob-mac', 7, '2026-12-27T09:00:00Z')
    `);

    const aRes = await f.send(makeRequest("/api/remote/hosts", "POST", { label: "Alice Host", provider: "mac" }), alice);
    const aId = ((await aRes.json()) as any).host.id;
    const bRes = await f.send(makeRequest("/api/remote/hosts", "POST", { label: "Bob Host", provider: "linux" }), bob);
    const bId = ((await bRes.json()) as any).host.id;

    // Member Alice sees only her own host and paired host.
    const aliceList = await (await f.send(makeRequest("/api/remote/hosts"), alice)).json() as any;
    expect(aliceList.ok).toBe(true);
    expect(aliceList.hosts.map((h: any) => h.id)).toEqual([aId]);
    expect(aliceList.pairedHosts.map((p: any) => p.hostId)).toEqual(["alice-mac"]);
    expect(JSON.stringify(aliceList)).not.toContain("bob@example.test");

    // Owner sees all org non-terminated hosts and paired hosts.
    const ownerList = await (await f.send(makeRequest("/api/remote/hosts"), owner)).json() as any;
    expect(ownerList.hosts.map((h: any) => h.id).sort()).toEqual([aId, bId].sort());
    expect(ownerList.pairedHosts.map((p: any) => p.hostId).sort()).toEqual(["alice-mac", "bob-mac"]);
  });

  test("handles wake, sleep, and delete with owner scoping and runner-unset honesty", async () => {
    delete process.env.ENGRAM_CLOUD_HOST_RUNNER_URL;
    using f = createFixture();

    const created = await (await f.send(makeRequest("/api/remote/hosts", "POST", {
      label: "Alice Cloud",
      provider: "cloudrun",
    }), alice)).json() as any;
    const id = created.host.id;

    // Non-owner cannot wake, sleep, or delete Alice's host.
    expect((await f.send(makeRequest(`/api/remote/hosts/${id}/wake`, "POST"), bob)).status).toBe(404);
    expect((await f.send(makeRequest(`/api/remote/hosts/${id}/sleep`, "POST"), bob)).status).toBe(404);
    expect((await f.send(makeRequest(`/api/remote/hosts/${id}`, "DELETE"), bob)).status).toBe(404);

    // Owner wake without runner stays truthfully stopped with clear message.
    const wakeRes = await f.send(makeRequest(`/api/remote/hosts/${id}/wake`, "POST"), alice);
    expect(wakeRes.status).toBe(200);
    const wakeData = await wakeRes.json() as any;
    expect(wakeData.runnerConfigured).toBe(false);
    expect(wakeData.host.status).toBe("stopped");
    expect(typeof wakeData.message).toBe("string");

    const sleepRes = await f.send(makeRequest(`/api/remote/hosts/${id}/sleep`, "POST"), owner);
    expect(sleepRes.status).toBe(200);
    expect(((await sleepRes.json()) as any).host.status).toBe("stopped");

    // Soft-terminate hides host from listing and rejects subsequent wake/sleep with 409.
    const delRes = await f.send(makeRequest(`/api/remote/hosts/${id}`, "DELETE"), alice);
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, id, terminated: true });
    expect((await f.send(makeRequest(`/api/remote/hosts/${id}/wake`, "POST"), alice)).status).toBe(409);
    const listAfter = await (await f.send(makeRequest("/api/remote/hosts"), alice)).json() as any;
    expect(listAfter.hosts).toEqual([]);
  });

  test("calls configured HTTPS runner on create/wake/sleep/delete and records error on failure", async () => {
    process.env.ENGRAM_CLOUD_HOST_RUNNER_URL = "https://runner.example.test";
    process.env.ENGRAM_CLOUD_HOST_RUNNER_TOKEN = "runner-secret";
    const calls: { url: string; method: string; auth: string | null }[] = [];
    let failNext = false;
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const headers = new Headers(init?.headers);
      calls.push({ url: urlStr, method: init?.method ?? "GET", auth: headers.get("Authorization") });
      if (failNext) return new Response("boom", { status: 500 });
      if (urlStr.endsWith("/hosts")) {
        return Response.json({ status: "running", relayHostId: "ch_0123456789abcdef01234567" });
      }
      if (urlStr.includes("/sleep")) return Response.json({ status: "sleeping" });
      if (urlStr.includes("/wake")) return Response.json({ status: "running" });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    using f = createFixture(mockFetch);
    const createRes = await f.send(makeRequest("/api/remote/hosts", "POST", {
      label: "Managed Cloud",
      provider: "cloudrun",
      region: "europe-west1",
    }), alice);
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as any;
    expect(created.runnerConfigured).toBe(true);
    expect(created.host.status).toBe("running");
    expect(created.host.region).toBe("europe-west1");
    expect(created.host.relayHostId).toBe("ch_0123456789abcdef01234567");
    expect(calls[0]).toEqual({
      url: "https://runner.example.test/hosts",
      method: "POST",
      auth: "Bearer runner-secret",
    });

    const id = created.host.id;
    const sleepData = await (await f.send(makeRequest(`/api/remote/hosts/${id}/sleep`, "POST"), alice)).json() as any;
    expect(sleepData.host.status).toBe("sleeping");
    expect(calls[1].url).toBe(`https://runner.example.test/hosts/${id}/sleep?region=europe-west1`);

    failNext = true;
    const errRes = await f.send(makeRequest(`/api/remote/hosts/${id}/wake`, "POST"), alice);
    expect(errRes.status).toBe(502);
    expect(((await errRes.json()) as any).host.status).toBe("error");
    expect(calls[2].url).toBe(`https://runner.example.test/hosts/${id}/wake?region=europe-west1`);

    // Failed runner DELETE keeps row visible (terminated: false, HTTP 502).
    const failDel = await f.send(makeRequest(`/api/remote/hosts/${id}`, "DELETE"), alice);
    expect(failDel.status).toBe(502);
    expect(calls[3].url).toBe(`https://runner.example.test/hosts/${id}?region=europe-west1`);
    const failDelBody = await failDel.json() as any;
    expect(failDelBody.terminated).toBe(false);
    const afterFailDel = await (await f.send(makeRequest("/api/remote/hosts"), alice)).json() as any;
    expect(afterFailDel.hosts.map((h: any) => h.id)).toEqual([id]);

    // Successful DELETE passes ?region= as well.
    failNext = false;
    const okDel = await f.send(makeRequest(`/api/remote/hosts/${id}`, "DELETE"), alice);
    expect(okDel.status).toBe(200);
    expect(calls[4].url).toBe(`https://runner.example.test/hosts/${id}?region=europe-west1`);

    // Non-cloudrun host never calls cloud runner even when runner URL is configured.
    failNext = false;
    const callsBeforeSsh = calls.length;
    const sshRes = await f.send(makeRequest("/api/remote/hosts", "POST", { label: "My Box", provider: "linux" }), alice);
    expect(sshRes.status).toBe(201);
    const sshBody = await sshRes.json() as any;
    expect(sshBody.provisioningMode).toBe("manual_ssh");
    expect(sshBody.host.status).toBe("stopped");
    expect(sshBody.instructions).toContain("user@your-host");
    expect(sshBody.instructions).not.toContain("--provider");
    expect(calls.length).toBe(callsBeforeSsh);
  });

  test("enforces auth, CSRF header, oauth rejection, workspace pin, canWrite, and method guards", async () => {
    using f = createFixture();

    expect((await f.send(makeRequest("/api/remote/hosts"), null)).status).toBe(401);

    const noCsrf = new Request("https://edith.example.test/api/remote/hosts", { method: "GET" });
    expect((await f.send(noCsrf, alice)).status).toBe(403);

    expect((await f.send(makeRequest("/api/remote/hosts"), oauthActor)).status).toBe(403);

    const wrongWorkspace = makeRequest("/api/remote/hosts", "GET", undefined, { "x-engram-workspace": "999" });
    expect((await f.send(wrongWorkspace, alice)).status).toBe(409);

    expect((await f.send(makeRequest("/api/remote/hosts", "POST", { label: "Nope", provider: "mac" }), readOnlyMember)).status).toBe(403);

    const badMethod = await f.send(makeRequest("/api/remote/hosts", "DELETE"), alice);
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get("Allow")).toBe("GET, POST");
  });
});
