import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type postgres from "postgres";
import {
  MAX_CONTEXT_SUMMARY_BYTES,
  MAX_GIT_PATCH_BYTES,
  MAX_RESUME_PROMPT_BYTES,
  validateGitHeadSha,
  validateHandoffHarness,
} from "../src/remote-handoffs";
import {
  REMOTE_HANDOFFS_SCHEMA_VERSION,
  ensureRemoteHandoffsSchema,
} from "../src/remote-handoffs-schema";
import { handleRemoteDevicesApi } from "../src/remote-devices";
import { normalizeToken, type TokenRecord } from "../src/policies";

const alice = normalizeToken({
  name: "Alice",
  orgId: 7,
  kind: "session",
  email: "alice@example.test",
  role: "member",
  canWrite: true,
  canDelete: true,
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
const aliceHumanBearer = normalizeToken({
  name: "Alice CLI Human",
  orgId: 7,
  kind: "token",
  email: "alice@example.test",
  role: "member",
  canWrite: true,
  canDelete: true,
});
const aliceDaemon = normalizeToken({
  name: "Alice MacBook",
  orgId: 7,
  kind: "token",
  role: "agent",
  issuedByEmail: "alice@example.test",
  canWrite: true,
  canDelete: false,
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
const otherOrgAlice = normalizeToken({
  name: "Alice Org 8",
  orgId: 8,
  kind: "session",
  email: "alice@example.test",
  role: "member",
  canWrite: true,
  canDelete: true,
});
const readOnly = normalizeToken({
  name: "Reader",
  orgId: 7,
  kind: "session",
  email: "alice@example.test",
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
const operatorTokenNoEmail = normalizeToken({
  name: "Operator",
  orgId: 7,
  kind: "token",
  role: "agent",
  canWrite: true,
  canDelete: false,
});

function makeRequest(
  path: string,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return new Request(`https://edith.example.test${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(headers.Authorization ? {} : { "X-Engram-Console": "1" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function createFixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE orgs (id PRIMARY KEY, brain_db, data_db, home_dir, created_at DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO orgs (id, brain_db, data_db, home_dir) VALUES (7, 'brain_org_7', 'brain_org_7', 'org-7');
    INSERT INTO orgs (id, brain_db, data_db, home_dir) VALUES (8, 'brain_org_8', 'brain_org_8', 'org-8');
    CREATE TABLE cloud_hosts (
      id PRIMARY KEY,
      org_id,
      owner_email,
      label,
      provider,
      region,
      status,
      relay_host_id,
      repo_url,
      idle_timeout_sec,
      last_active_at,
      created_at DEFAULT CURRENT_TIMESTAMP,
      updated_at DEFAULT CURRENT_TIMESTAMP,
      terminated_at
    );
    CREATE TABLE remote_paired_devices (
      id PRIMARY KEY,
      org_id,
      user_email,
      label,
      kind,
      display_profile,
      sig_alg,
      verify_key_hex,
      x25519_pub_hex,
      host_id,
      caps_mask,
      routing_id_hash,
      host_bound_email,
      created_at DEFAULT CURRENT_TIMESTAMP,
      revoked_at,
      last_seen_at
    );
    CREATE TABLE remote_handoffs (
      id PRIMARY KEY,
      org_id,
      owner_email,
      source_host_id,
      target_host_id,
      source_session_id,
      harness,
      repo_name,
      repo_url,
      git_branch,
      git_head_sha,
      git_patch DEFAULT '',
      context_summary DEFAULT '',
      resume_prompt DEFAULT '',
      status,
      target_session_id,
      error_message,
      created_at,
      updated_at,
      claimed_at,
      expires_at
    );
  `);

  const nowIso = () => new Date().toISOString();
  const fiveMinAgoIso = () => new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const query = (strings: TemplateStringsArray, ...values: (string | number | null)[]) => {
    const raw = strings.join("?");
    const now = nowIso();
    const fiveMinAgo = fiveMinAgoIso();
    const stmt = raw
      .replaceAll("clock_timestamp() - interval '5 minutes'", `'${fiveMinAgo}'`)
      .replaceAll("now() - interval '5 minutes'", `'${fiveMinAgo}'`)
      .replaceAll("clock_timestamp()", `'${now}'`)
      .replaceAll("now()", `'${now}'`);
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
    return handleRemoteDevicesApi(req, {
      db: sql,
      authenticate: async () => actor,
    });
  }

  return { db, sql, send };
}

const VALID_SHA = "0123456789abcdef0123456789abcdef01234567";
const VALID_CREATE_BODY = {
  sourceHostId: "macbook-pro",
  targetHostId: "ch_cloudbox1",
  sourceSessionId: "sess-123",
  harness: "claude-code",
  repoName: "Ani-HQ/engram",
  repoUrl: "https://github.com/Ani-HQ/engram.git",
  gitBranch: "feat/handoff",
  gitHeadSha: VALID_SHA,
  gitPatch: "diff --git a/a.txt b/a.txt\n+hello\n",
  contextSummary: "Implemented API route",
  resumePrompt: "Continue with tests",
};

describe("remote handoffs schema", () => {
  test("exports expected version and issues CREATE TABLE + indexes", async () => {
    expect(REMOTE_HANDOFFS_SCHEMA_VERSION).toBe(2026122702);
    const statements: string[] = [];
    const mockDb = ((parts: TemplateStringsArray) => {
      statements.push(parts.join("?"));
      return Promise.resolve([]);
    }) as unknown as postgres.Sql;
    await ensureRemoteHandoffsSchema(mockDb);
    expect(statements.some(s => s.includes("CREATE TABLE IF NOT EXISTS remote_handoffs"))).toBe(true);
    expect(statements.some(s => s.includes("remote_handoffs_target_status_idx"))).toBe(true);
    expect(statements.some(s => s.includes("remote_handoffs_org_owner_created_idx"))).toBe(true);
    expect(statements.some(s => s.includes("octet_length(git_patch) <= 262144"))).toBe(true);
    expect(statements.some(s => s.includes("octet_length(context_summary) <= 16384"))).toBe(true);
    expect(statements.some(s => s.includes("octet_length(resume_prompt) <= 8192"))).toBe(true);
  });
});

describe("remote handoffs validation helpers", () => {
  test("validates harness allowlist and git head sha", () => {
    expect(validateHandoffHarness("claude-code")).toBe("claude-code");
    expect(validateHandoffHarness("codex")).toBe("codex");
    expect(validateHandoffHarness("gemini-cli")).toBe("gemini-cli");
    expect(() => validateHandoffHarness("bash")).toThrow();
    expect(() => validateHandoffHarness("")).toThrow();

    expect(validateGitHeadSha(null)).toBeNull();
    expect(validateGitHeadSha(undefined)).toBeNull();
    expect(validateGitHeadSha("")).toBeNull();
    expect(validateGitHeadSha(VALID_SHA.toUpperCase())).toBe(VALID_SHA);
    expect(() => validateGitHeadSha("deadbeef")).toThrow();
    expect(() => validateGitHeadSha("z".repeat(40))).toThrow();
  });
});

describe("remote handoffs API", () => {
  test("enforces auth, CSRF header, workspace pin, canWrite, OAuth rejection, and method checks", async () => {
    const { send } = createFixture();

    // Missing auth -> 401
    expect((await send(makeRequest("/api/remote/handoffs"), null)).status).toBe(401);

    // Cookie without X-Engram-Console -> 403
    expect(
      (
        await send(
          new Request("https://edith.example.test/api/remote/handoffs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(VALID_CREATE_BODY),
          }),
          alice,
        )
      ).status,
    ).toBe(403);

    // Workspace pin mismatch -> 409
    expect(
      (
        await send(
          makeRequest("/api/remote/handoffs", "GET", undefined, { "X-Engram-Workspace": "999" }),
          alice,
        )
      ).status,
    ).toBe(409);

    // Read-only actor cannot POST -> 403
    expect((await send(makeRequest("/api/remote/handoffs", "POST", VALID_CREATE_BODY), readOnly)).status).toBe(403);

    // OAuth rejected -> 403
    expect((await send(makeRequest("/api/remote/handoffs"), oauthActor)).status).toBe(403);

    // Operator token with no owning email rejected -> 403
    expect(
      (
        await send(
          makeRequest("/api/remote/handoffs", "POST", VALID_CREATE_BODY, { Authorization: "Bearer eng_test" }),
          operatorTokenNoEmail,
        )
      ).status,
    ).toBe(403);

    // Ordinary agent/MCP write token cannot POST /api/remote/handoffs -> 403
    expect(
      (
        await send(
          makeRequest("/api/remote/handoffs", "POST", VALID_CREATE_BODY, { Authorization: "Bearer eng_daemon" }),
          aliceDaemon,
        )
      ).status,
    ).toBe(403);

    // Human bearer token IS allowed to POST /api/remote/handoffs -> 201
    expect(
      (
        await send(
          makeRequest("/api/remote/handoffs", "POST", VALID_CREATE_BODY, { Authorization: "Bearer eng_human" }),
          aliceHumanBearer,
        )
      ).status,
    ).toBe(201);

    // Wrong HTTP method -> 405
    const wrongMethod = await send(makeRequest("/api/remote/handoffs", "DELETE"), alice);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("Allow")).toBe("GET, POST");

    const wrongTargetsMethod = await send(makeRequest("/api/remote/handoffs/targets", "POST", {}), alice);
    expect(wrongTargetsMethod.status).toBe(405);
    expect(wrongTargetsMethod.headers.get("Allow")).toBe("GET");

    const wrongActionMethod = await send(makeRequest("/api/remote/handoffs/ho_abc/claim", "GET"), alice);
    expect(wrongActionMethod.status).toBe(405);
    expect(wrongActionMethod.headers.get("Allow")).toBe("POST");
  });

  test("validates harness, repoUrl, gitHeadSha, and byte caps", async () => {
    const { send } = createFixture();

    const badHarness = await send(
      makeRequest("/api/remote/handoffs", "POST", { ...VALID_CREATE_BODY, harness: "shell" }),
      alice,
    );
    expect(badHarness.status).toBe(400);

    const badRepo = await send(
      makeRequest("/api/remote/handoffs", "POST", { ...VALID_CREATE_BODY, repoUrl: "http://example.com/repo.git" }),
      alice,
    );
    expect(badRepo.status).toBe(400);

    const credRepo = await send(
      makeRequest("/api/remote/handoffs", "POST", { ...VALID_CREATE_BODY, repoUrl: "https://user:pass@github.com/a/b.git" }),
      alice,
    );
    expect(credRepo.status).toBe(400);

    const privateRepo = await send(
      makeRequest("/api/remote/handoffs", "POST", { ...VALID_CREATE_BODY, repoUrl: "https://127.0.0.1/a/b.git" }),
      alice,
    );
    expect(privateRepo.status).toBe(400);

    const badSha = await send(
      makeRequest("/api/remote/handoffs", "POST", { ...VALID_CREATE_BODY, gitHeadSha: "not-a-sha" }),
      alice,
    );
    expect(badSha.status).toBe(400);

    const bigPatch = await send(
      makeRequest("/api/remote/handoffs", "POST", {
        ...VALID_CREATE_BODY,
        gitPatch: "x".repeat(MAX_GIT_PATCH_BYTES + 1),
      }),
      alice,
    );
    expect(bigPatch.status).toBe(413);

    const bigSummary = await send(
      makeRequest("/api/remote/handoffs", "POST", {
        ...VALID_CREATE_BODY,
        contextSummary: "x".repeat(MAX_CONTEXT_SUMMARY_BYTES + 1),
      }),
      alice,
    );
    expect(bigSummary.status).toBe(413);

    const bigPrompt = await send(
      makeRequest("/api/remote/handoffs", "POST", {
        ...VALID_CREATE_BODY,
        resumePrompt: "x".repeat(MAX_RESUME_PROMPT_BYTES + 1),
      }),
      alice,
    );
    expect(bigPrompt.status).toBe(413);
  });

  test("redacts known secret patterns server-side on create and fail", async () => {
    const { send } = createFixture();
    const fakeKey = "sk-ant-" + "a1b2c3d4e5f6g7h8i9j0k1l2";
    const fakeGh = "ghp_" + "1234567890abcdefghij123456";
    const fakeDb = "postgresql://admin:supersecret@db.example.com:5432/app";

    const secretPatchRes = await send(
      makeRequest(
        "/api/remote/handoffs",
        "POST",
        {
          ...VALID_CREATE_BODY,
          gitPatch: `+const key = "${fakeKey}";\n+const db = "${fakeDb}";\n`,
        },
      ),
      alice,
    );
    expect(secretPatchRes.status).toBe(422);

    const createRes = await send(
      makeRequest(
        "/api/remote/handoffs",
        "POST",
        {
          ...VALID_CREATE_BODY,
          gitPatch: "+const ok = true;\n",
          contextSummary: `Used token ${fakeGh}`,
          resumePrompt: `Rotate Bearer eyJhbGciOiJSUzI1NiJ9.abcdefghijklmno`,
        },
      ),
      alice,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { ok: boolean; handoff: Record<string, any> };
    expect(created.ok).toBe(true);
    expect(created.handoff.gitPatch).toBe("+const ok = true;\n");
    expect(created.handoff.contextSummary).not.toContain(fakeGh);
    expect(created.handoff.resumePrompt).toContain("REDACTED_TOKEN");

    const failRes = await send(
      makeRequest(`/api/remote/handoffs/${created.handoff.id}/fail`, "POST", {
        errorMessage: `clone failed with ${fakeKey}`,
      }),
      alice,
    );
    expect(failRes.status).toBe(200);
    const failed = (await failRes.json()) as { handoff: Record<string, any> };
    expect(failed.handoff.status).toBe("failed");
    expect(failed.handoff.errorMessage).not.toContain(fakeKey);
  });

  test("supports full lifecycle: create, list, atomic claim conflict, complete, fail, scoping, and expiry", async () => {
    const { db, send } = createFixture();

    // Create via human cookie session (agent bearer tokens are rejected with 403)
    const agentCreate = await send(
      makeRequest("/api/remote/handoffs", "POST", VALID_CREATE_BODY, {
        Authorization: "Bearer eng_daemon",
      }),
      aliceDaemon,
    );
    expect(agentCreate.status).toBe(403);

    const createRes = await send(
      makeRequest("/api/remote/handoffs", "POST", VALID_CREATE_BODY),
      alice,
    );
    expect(createRes.status).toBe(201);
    const { handoff } = (await createRes.json()) as { handoff: Record<string, any> };
    expect(handoff.status).toBe("pending");
    expect(new Date(handoff.expiresAt).getTime()).toBeGreaterThan(Date.now() + 23 * 3600 * 1000);

    // Alice (and Alice's daemon) can list it for targetHostId
    const listRes = await send(
      makeRequest("/api/remote/handoffs?targetHostId=ch_cloudbox1&status=pending"),
      alice,
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { handoffs: Array<Record<string, any>> };
    expect(listed.handoffs.map(h => h.id)).toEqual([handoff.id]);

    // Bob, org owner, and Alice in another org CANNOT see or claim Alice's handoff
    for (const outsider of [bob, owner, otherOrgAlice]) {
      const outList = await send(
        makeRequest("/api/remote/handoffs?targetHostId=ch_cloudbox1&status=pending"),
        outsider,
      );
      expect(((await outList.json()) as { handoffs: unknown[] }).handoffs).toHaveLength(0);

      const outClaim = await send(
        makeRequest(`/api/remote/handoffs/${handoff.id}/claim`, "POST", {
          targetHostId: "ch_cloudbox1",
        }),
        outsider,
      );
      expect(outClaim.status).toBe(409);
    }

    // Wrong targetHostId cannot claim
    const wrongTargetClaim = await send(
      makeRequest(`/api/remote/handoffs/${handoff.id}/claim`, "POST", {
        targetHostId: "ch_other",
      }),
      aliceDaemon,
    );
    expect(wrongTargetClaim.status).toBe(409);

    // First claim succeeds
    const claim1 = await send(
      makeRequest(`/api/remote/handoffs/${handoff.id}/claim`, "POST", {
        targetHostId: "ch_cloudbox1",
      }, { Authorization: "Bearer eng_daemon" }),
      aliceDaemon,
    );
    expect(claim1.status).toBe(200);
    const claimed = (await claim1.json()) as { handoff: Record<string, any> };
    expect(claimed.handoff.status).toBe("claimed");
    expect(claimed.handoff.claimedAt).toBeTruthy();

    // Second active claim conflicts with 409
    const claim2 = await send(
      makeRequest(`/api/remote/handoffs/${handoff.id}/claim`, "POST", {
        targetHostId: "ch_cloudbox1",
      }, { Authorization: "Bearer eng_daemon" }),
      aliceDaemon,
    );
    expect(claim2.status).toBe(409);

    // Stale claim (>5 minutes old) can be atomically reclaimed
    const staleClaimedAt = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    db.query("UPDATE remote_handoffs SET claimed_at = ? WHERE id = ?").run(staleClaimedAt, handoff.id);
    const reclaimRes = await send(
      makeRequest(`/api/remote/handoffs/${handoff.id}/claim`, "POST", {
        targetHostId: "ch_cloudbox1",
      }, { Authorization: "Bearer eng_daemon" }),
      aliceDaemon,
    );
    expect(reclaimRes.status).toBe(200);
    const reclaimed = (await reclaimRes.json()) as { handoff: Record<string, any> };
    expect(reclaimed.handoff.status).toBe("claimed");
    expect(new Date(reclaimed.handoff.claimedAt).getTime()).toBeGreaterThan(new Date(staleClaimedAt).getTime());

    // Complete sets status = running and targetSessionId
    const completeRes = await send(
      makeRequest(`/api/remote/handoffs/${handoff.id}/complete`, "POST", {
        targetSessionId: "pty_target_42",
      }, { Authorization: "Bearer eng_daemon" }),
      aliceDaemon,
    );
    expect(completeRes.status).toBe(200);
    const completed = (await completeRes.json()) as { handoff: Record<string, any> };
    expect(completed.handoff.status).toBe("running");
    expect(completed.handoff.targetSessionId).toBe("pty_target_42");

    // Expired pending handoff is hidden from pending list and returns 409 on claim
    const expiredCreate = await send(
      makeRequest("/api/remote/handoffs", "POST", VALID_CREATE_BODY),
      alice,
    );
    const expiredId = ((await expiredCreate.json()) as { handoff: { id: string } }).handoff.id;
    db.query("UPDATE remote_handoffs SET expires_at = ? WHERE id = ?").run(
      new Date(Date.now() - 60_000).toISOString(),
      expiredId,
    );

    const pendingAfterExpiry = await send(
      makeRequest("/api/remote/handoffs?targetHostId=ch_cloudbox1&status=pending"),
      alice,
    );
    expect(((await pendingAfterExpiry.json()) as { handoffs: unknown[] }).handoffs).toHaveLength(0);

    const claimExpired = await send(
      makeRequest(`/api/remote/handoffs/${expiredId}/claim`, "POST", {
        targetHostId: "ch_cloudbox1",
      }),
      alice,
    );
    expect(claimExpired.status).toBe(409);

    // Derived status on read returns "expired" when pending row is past expires_at
    const allAfterExpiry = await (await send(makeRequest("/api/remote/handoffs"), alice)).json() as {
      handoffs: Array<Record<string, any>>;
    };
    const expiredRow = allAfterExpiry.handoffs.find(h => h.id === expiredId);
    expect(expiredRow?.status).toBe("expired");

    const expiredFilter = await (
      await send(makeRequest("/api/remote/handoffs?status=expired"), alice)
    ).json() as { handoffs: Array<Record<string, any>> };
    expect(expiredFilter.handoffs.map(h => h.id)).toEqual([expiredId]);
    expect(expiredFilter.handoffs[0].status).toBe("expired");
  });

  test("GET /api/remote/handoffs/targets returns unified cloud and paired hosts for human cookie and org bearer", async () => {
    const { db, send } = createFixture();
    const recentIso = new Date(Date.now() - 60_000).toISOString();
    const oldIso = new Date(Date.now() - 10 * 60_000).toISOString();

    db.exec(`
      INSERT INTO cloud_hosts (id, org_id, owner_email, label, provider, region, status, idle_timeout_sec)
      VALUES
        ('ch_running000000000000001', 7, 'alice@example.test', 'Alice Cloud Run', 'cloudrun', 'us-central1', 'running', 1800),
        ('ch_sleep00000000000000002', 7, 'alice@example.test', 'Alice Sleeping', 'cloudrun', 'europe-west1', 'sleeping', 1800),
        ('ch_bob0000000000000000003', 7, 'bob@example.test', 'Bob Cloud', 'cloudrun', 'us-central1', 'running', 1800);
      INSERT INTO cloud_hosts (id, org_id, owner_email, label, provider, region, status, idle_timeout_sec, terminated_at)
      VALUES
        ('ch_dead0000000000000000004', 7, 'alice@example.test', 'Terminated', 'cloudrun', 'us-central1', 'stopped', 1800, '${recentIso}');
      INSERT INTO remote_paired_devices (id, org_id, user_email, label, kind, display_profile, sig_alg, verify_key_hex, x25519_pub_hex, host_id, caps_mask, last_seen_at)
      VALUES
        ('dev1', 7, 'alice@example.test', 'MacBook Pro', 'desktop', 'RichMobile', 'Ed25519', '${"aa".repeat(32)}', '${"bb".repeat(32)}', 'host-mac-live', 7, '${recentIso}'),
        ('dev2', 7, 'alice@example.test', 'Phone', 'phone', 'RichMobile', 'Ed25519', '${"cc".repeat(32)}', '${"dd".repeat(32)}', 'host-mac-live', 7, '${oldIso}'),
        ('dev3', 7, 'alice@example.test', 'Old Linux', 'desktop', 'RichMobile', 'Ed25519', '${"ee".repeat(32)}', '${"ff".repeat(32)}', 'host-linux-off', 7, '${oldIso}'),
        ('dev4', 7, 'bob@example.test', 'Bob Mac', 'desktop', 'RichMobile', 'Ed25519', '${"11".repeat(32)}', '${"22".repeat(32)}', 'host-bob-mac', 7, '${recentIso}');
    `);

    // Human cookie sees Alice's active cloud + paired hosts only.
    const humanRes = await send(makeRequest("/api/remote/handoffs/targets"), alice);
    expect(humanRes.status).toBe(200);
    const humanBody = (await humanRes.json()) as { ok: boolean; targets: Array<Record<string, any>> };
    expect(humanBody.ok).toBe(true);
    expect(humanBody.targets).toHaveLength(4);
    expect(humanBody.targets).toEqual(
      expect.arrayContaining([
        { id: "ch_running000000000000001", label: "Alice Cloud Run", provider: "cloudrun", status: "running", online: true },
        { id: "ch_sleep00000000000000002", label: "Alice Sleeping", provider: "cloudrun", status: "sleeping", online: false },
        expect.objectContaining({ id: "host-mac-live", provider: "paired", status: "running", online: true }),
        expect.objectContaining({ id: "host-linux-off", provider: "paired", status: "offline", online: false }),
      ]),
    );

    // Non-OAuth org bearer token gets the exact same scoped target list.
    const bearerRes = await send(
      makeRequest("/api/remote/handoffs/targets", "GET", undefined, { Authorization: "Bearer eng_daemon" }),
      aliceDaemon,
    );
    expect(bearerRes.status).toBe(200);
    expect(await bearerRes.json()).toEqual(humanBody);

    // OAuth token is rejected with 403.
    expect((await send(makeRequest("/api/remote/handoffs/targets"), oauthActor)).status).toBe(403);
  });

  test("contract test: Web, iOS, and Mac payloads flow through create -> targets -> poll -> claim -> complete", async () => {
    const { db, send } = createFixture();
    const recentIso = new Date(Date.now() - 30_000).toISOString();
    const canonicalCloudId = "ch_0123456789abcdef01234567";
    db.exec(`
      INSERT INTO cloud_hosts (id, org_id, owner_email, label, provider, region, status, relay_host_id, idle_timeout_sec)
      VALUES ('${canonicalCloudId}', 7, 'alice@example.test', 'Cloud Runner Box', 'cloudrun', 'us-central1', 'running', '${canonicalCloudId}', 1800);
      INSERT INTO remote_paired_devices (id, org_id, user_email, label, kind, display_profile, sig_alg, verify_key_hex, x25519_pub_hex, host_id, caps_mask, last_seen_at)
      VALUES ('mac_dev', 7, 'alice@example.test', 'Alice MacBook', 'desktop', 'RichMobile', 'Ed25519', '${"aa".repeat(32)}', '${"bb".repeat(32)}', 'alice-mac-host', 7, '${recentIso}');
    `);

    const targetsBody = (await (
      await send(
        makeRequest("/api/remote/handoffs/targets", "GET", undefined, { Authorization: "Bearer eng_daemon" }),
        aliceDaemon,
      )
    ).json()) as { ok: boolean; targets: Array<{ id: string; online: boolean; provider: string; status: string }> };
    expect(targetsBody.targets.find(t => t.id === canonicalCloudId)).toMatchObject({
      provider: "cloudrun",
      status: "running",
      online: true,
    });
    expect(targetsBody.targets.find(t => t.id === "alice-mac-host")).toMatchObject({
      provider: "paired",
      status: "running",
      online: true,
    });

    const cases = [
      {
        name: "Web (omitted repoName, metadata-only)",
        actor: alice,
        headers: {},
        payload: {
          sourceHostId: "alice-mac-host",
          targetHostId: canonicalCloudId,
          sourceSessionId: "web_sess_1",
          harness: "claude-code",
          contextSummary: "Hand off from web",
        },
        expectedRepoName: null,
        expectedSourceSessionId: "web_sess_1",
      },
      {
        name: "iOS (empty repoName, canonical harness)",
        actor: alice,
        headers: {},
        payload: {
          sourceHostId: "alice-mac-host",
          targetHostId: canonicalCloudId,
          sourceSessionId: "ios_sess_2",
          harness: "gemini-cli",
          repoName: "",
          contextSummary: "Hand off from iOS",
        },
        expectedRepoName: null,
        expectedSourceSessionId: "ios_sess_2",
      },
      {
        name: "Mac (human bearer, null sourceSessionId, optional repoName)",
        actor: aliceHumanBearer,
        headers: { Authorization: "Bearer eng_human" },
        payload: {
          sourceHostId: "alice-mac-host",
          targetHostId: canonicalCloudId,
          sourceSessionId: null,
          harness: "codex",
          repoName: "Ani-HQ/engram",
          gitHeadSha: VALID_SHA,
          gitPatch: "diff --git a/README.md b/README.md\n+update\n",
          resumePrompt: "Finish PR review",
        },
        expectedRepoName: "Ani-HQ/engram",
        expectedSourceSessionId: null,
      },
    ];

    for (const c of cases) {
      const createRes = await send(makeRequest("/api/remote/handoffs", "POST", c.payload, c.headers), c.actor);
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { handoff: Record<string, any> };
      expect(created.handoff.repoName).toBe(c.expectedRepoName);
      expect(created.handoff.sourceSessionId).toBe(c.expectedSourceSessionId);
      expect(created.handoff.status).toBe("pending");

      // Target daemon polls pending queue
      const pollRes = await send(
        makeRequest(`/api/remote/handoffs?targetHostId=${canonicalCloudId}&status=pending`, "GET", undefined, {
          Authorization: "Bearer eng_daemon",
        }),
        aliceDaemon,
      );
      expect(pollRes.status).toBe(200);
      const polled = (await pollRes.json()) as { handoffs: Array<Record<string, any>> };
      expect(polled.handoffs.some(h => h.id === created.handoff.id)).toBe(true);

      // Target daemon claims and completes
      const claimRes = await send(
        makeRequest(`/api/remote/handoffs/${created.handoff.id}/claim`, "POST", { targetHostId: canonicalCloudId }, {
          Authorization: "Bearer eng_daemon",
        }),
        aliceDaemon,
      );
      expect(claimRes.status).toBe(200);
      expect(((await claimRes.json()) as { handoff: { status: string } }).handoff.status).toBe("claimed");

      const completeRes = await send(
        makeRequest(
          `/api/remote/handoffs/${created.handoff.id}/complete`,
          "POST",
          { targetSessionId: `pty_${created.handoff.id}` },
          { Authorization: "Bearer eng_daemon" },
        ),
        aliceDaemon,
      );
      expect(completeRes.status).toBe(200);
      const completed = (await completeRes.json()) as { handoff: { status: string; targetSessionId: string } };
      expect(completed.handoff.status).toBe("running");
      expect(completed.handoff.targetSessionId).toBe(`pty_${created.handoff.id}`);
    }
  });
});
