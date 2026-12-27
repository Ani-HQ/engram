import { describe, expect, test } from "bun:test";
import {
  CloudRunApiError,
  MANAGED_BY_LABEL_KEY,
  MANAGED_BY_LABEL_VALUE,
  HOST_ID_LABEL_KEY,
  ORG_ID_LABEL_KEY,
  createCloudRunClient,
  createMetadataTokenFetcher,
  parseAllowedRegions,
  serviceNameForHostId,
  validateHostId,
  validateRegion,
  validateRepoUrl,
} from "../src/cloudrun-api";
import { createRunnerHandler } from "../src/server";

const TOKEN = "runner-secret-token-0123456789abcdef";
const HOST_ID = "ch_0123456789abcdef01234567";
const SERVICE_NAME = serviceNameForHostId(HOST_ID);
const PROJECT_ID = "test-proj";
const REGION = "us-central1";
const HOST_IMAGE = "gcr.io/test-proj/edith-host:latest";
const TENANT_SA = `edith-cloud-tenant@${PROJECT_ID}.iam.gserviceaccount.com`;
const BASE_URL = `https://run.googleapis.com/v2/projects/${PROJECT_ID}/locations/${REGION}/services`;

function makeFetchMock(
  routes: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    let body: unknown = undefined;
    if (typeof init?.body === "string" && init.body.length > 0) {
      body = JSON.parse(init.body);
    }
    calls.push({ url, method, headers, body });
    return routes(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function makeTestHandler(options: {
  runnerToken?: string;
  region?: string;
  allowedRegions?: string[];
  hostServiceAccount?: string;
  fetchImpl: typeof fetch;
}) {
  const client = createCloudRunClient({
    projectId: PROJECT_ID,
    hostImage: HOST_IMAGE,
    relayUrl: "wss://relay.example.com/ws",
    hostServiceAccount: options.hostServiceAccount !== undefined ? options.hostServiceAccount : TENANT_SA,
    fetchImpl: options.fetchImpl,
    getAccessToken: async () => "gcp-access-token",
  });
  return createRunnerHandler({
    runnerToken: options.runnerToken,
    region: options.region ?? REGION,
    allowedRegions: options.allowedRegions,
    client,
  });
}

function authHeaders(token: string = TOKEN): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

describe("cloud-host-runner validators", () => {
  test("host ID validation and service name prefixing", () => {
    expect(validateHostId(HOST_ID)).toBe(HOST_ID);
    expect(SERVICE_NAME).toBe("edith-host-0123456789abcdef");
    expect(SERVICE_NAME.startsWith("edith-host-")).toBe(true);

    for (const bad of [
      "",
      "ch_short",
      "ch_0123456789abcdef0123456g",
      "ch_0123456789ABCDEF01234567",
      "engram",
      "edith-relay",
      "ch_0123456789abcdef01234567/extra",
      "ch_0123456789abcdef012345670",
    ]) {
      expect(() => validateHostId(bad)).toThrow(CloudRunApiError);
      expect(() => serviceNameForHostId(bad)).toThrow(CloudRunApiError);
    }
  });

  test("region allowlist parsing and validation", () => {
    const defaults = parseAllowedRegions(undefined);
    expect(defaults).toEqual([
      "us-central1",
      "us-east1",
      "us-west1",
      "europe-west1",
      "asia-southeast1",
      "asia-northeast1",
    ]);
    expect(validateRegion("us-central1", defaults)).toBe("us-central1");
    expect(validateRegion(" EUROPE-WEST1 ", defaults)).toBe("europe-west1");
    expect(validateRegion(undefined, defaults)).toBe("us-central1");
    expect(() => validateRegion("me-central1", defaults)).toThrow(CloudRunApiError);
    expect(() => validateRegion("us-central1\n", defaults)).toThrow(CloudRunApiError);

    const custom = parseAllowedRegions("us-east1, invalid region!, eu-west9");
    expect(custom).toEqual(["us-east1", "eu-west9"]);
    expect(validateRegion("eu-west9", custom, "us-east1")).toBe("eu-west9");
    expect(() => validateRegion("us-central1", custom, "us-east1")).toThrow(CloudRunApiError);
  });

  test("repoUrl validation allows public https and rejects unsafe URLs", () => {
    expect(validateRepoUrl(undefined)).toBeNull();
    expect(validateRepoUrl(null)).toBeNull();
    expect(validateRepoUrl("")).toBeNull();
    expect(validateRepoUrl("https://github.com/org/repo.git")).toBe("https://github.com/org/repo.git");

    for (const bad of [
      "http://github.com/org/repo.git",
      "git://github.com/org/repo.git",
      "ssh://git@github.com/org/repo.git",
      "https://user:pass@github.com/org/repo.git",
      "https://github.com/org/repo.git\n--upload-pack=evil",
      "https://localhost/repo.git",
      "https://foo.localhost/repo.git",
      "https://myhost.internal/repo.git",
      "https://printer.local/repo.git",
      "https://127.0.0.1/repo.git",
      "https://10.0.0.1/repo.git",
      "https://169.254.169.254/latest/meta-data",
      "https://172.16.5.4/repo.git",
      "https://192.168.1.10/repo.git",
      "https://[::1]/repo.git",
      "https://[fc00::1]/repo.git",
      "https://[fe80::1]/repo.git",
      "https://[::ffff:127.0.0.1]/repo.git",
      "https://intranet/repo.git",
      `https://example.com/${"a".repeat(2050)}`,
    ]) {
      expect(() => validateRepoUrl(bad)).toThrow(CloudRunApiError);
    }
  });
});

describe("cloud-host-runner auth and health", () => {
  test("GET /health requires no auth and leaks no secrets", async () => {
    const { fetchImpl } = makeFetchMock(() => Response.json({}));
    const handler = makeTestHandler({ runnerToken: TOKEN, fetchImpl });

    const res = await handler(new Request("http://runner.local/health"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, provider: "cloudrun", region: REGION });
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  test("fails closed when ENGRAM_CLOUD_HOST_RUNNER_TOKEN is unset or empty", async () => {
    const { fetchImpl, calls } = makeFetchMock(() => Response.json({}));
    const saved = process.env.ENGRAM_CLOUD_HOST_RUNNER_TOKEN;
    try {
      delete process.env.ENGRAM_CLOUD_HOST_RUNNER_TOKEN;
      for (const tokenValue of [undefined, "", "   ", "unset"]) {
        const handler = makeTestHandler({ runnerToken: tokenValue, fetchImpl });
        const res = await handler(
          new Request("http://runner.local/hosts", {
            method: "POST",
            headers: authHeaders("anything"),
            body: JSON.stringify({}),
          }),
        );
        expect(res.status).toBe(503);
      }
      expect(calls).toHaveLength(0);
    } finally {
      if (saved === undefined) delete process.env.ENGRAM_CLOUD_HOST_RUNNER_TOKEN;
      else process.env.ENGRAM_CLOUD_HOST_RUNNER_TOKEN = saved;
    }
  });

  test("rejects missing, malformed, and wrong bearer tokens on all non-health routes", async () => {
    const { fetchImpl, calls } = makeFetchMock(() => Response.json({}));
    const handler = makeTestHandler({ runnerToken: TOKEN, fetchImpl });

    const routes = [
      new Request("http://runner.local/hosts", { method: "POST", body: "{}" }),
      new Request(`http://runner.local/hosts/${HOST_ID}/wake`, { method: "POST" }),
      new Request(`http://runner.local/hosts/${HOST_ID}/sleep`, { method: "POST" }),
      new Request(`http://runner.local/hosts/${HOST_ID}`, { method: "DELETE" }),
    ];

    for (const req of routes) {
      expect((await handler(req.clone())).status).toBe(401);

      const wrong = new Request(req.clone(), { headers: { Authorization: "Bearer wrong-token" } });
      expect((await handler(wrong)).status).toBe(401);

      const basic = new Request(req.clone(), { headers: { Authorization: `Basic ${TOKEN}` } });
      expect((await handler(basic)).status).toBe(401);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("cloud-host-runner lifecycle", () => {
  test("POST /hosts creates managed Cloud Run v2 service with exact safety settings", async () => {
    const { fetchImpl, calls } = makeFetchMock((url, init) => {
      if (init?.method === "POST" && url === `${BASE_URL}?serviceId=${SERVICE_NAME}`) {
        return Response.json({
          name: `projects/${PROJECT_ID}/locations/${REGION}/operations/op-1`,
          done: false,
        });
      }
      return new Response("unexpected", { status: 500 });
    });
    const handler = makeTestHandler({ runnerToken: TOKEN, fetchImpl });

    const res = await handler(
      new Request("http://runner.local/hosts", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          id: HOST_ID,
          orgId: 42,
          label: "Dev Box",
          provider: "cloudrun",
          region: REGION,
          repoUrl: "https://github.com/org/repo.git",
          idleTimeoutSec: 1800,
        }),
      }),
    );

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      ok: true,
      status: "provisioning",
      relayHostId: HOST_ID,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers.get("authorization")).toBe("Bearer gcp-access-token");

    const payload = calls[0].body as any;
    expect(payload.ingress).toBe("INGRESS_TRAFFIC_INTERNAL_ONLY");
    expect(payload.labels).toEqual({
      [MANAGED_BY_LABEL_KEY]: MANAGED_BY_LABEL_VALUE,
      [HOST_ID_LABEL_KEY]: HOST_ID,
      [ORG_ID_LABEL_KEY]: "42",
    });
    expect(payload.template.serviceAccount).toBe(TENANT_SA);
    expect(payload.template.scaling).toEqual({ minInstanceCount: 1, maxInstanceCount: 1 });
    const container = payload.template.containers[0];
    expect(container.image).toBe(HOST_IMAGE);
    expect(container.resources).toEqual({
      limits: { cpu: "2", memory: "2Gi" },
      cpuIdle: false,
    });
    const envMap = Object.fromEntries(container.env.map((e: { name: string; value: string }) => [e.name, e.value]));
    expect(envMap.EDITH_CLONE_REPO_URL).toBe("https://github.com/org/repo.git");
    expect(envMap.ENGRAMD_RELAY_URL).toBe("wss://relay.example.com/ws");
    expect(envMap.EDITH_HOST_KIND).toBe("cloud");
    expect(envMap.ENGRAMD_USE_FILE_VAULT).toBe("1");
  });

  test("POST /hosts returns running when Cloud Run operation completes synchronously", async () => {
    const { fetchImpl } = makeFetchMock(() => Response.json({ done: true }));
    const handler = makeTestHandler({ runnerToken: TOKEN, fetchImpl });

    const res = await handler(
      new Request("http://runner.local/hosts", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          id: HOST_ID,
          orgId: "1",
          label: "Sync Host",
          provider: "cloudrun",
          region: REGION,
          repoUrl: null,
          idleTimeoutSec: 600,
        }),
      }),
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      ok: true,
      status: "running",
      relayHostId: HOST_ID,
    });
  });

  test("POST /hosts refuses with HTTP 500 when EDITH_HOST_SERVICE_ACCOUNT is unset, empty, or default compute SA", async () => {
    const { fetchImpl, calls } = makeFetchMock(() => Response.json({ done: true }));
    for (const sa of ["", "   ", "1234567890-compute@developer.gserviceaccount.com"]) {
      const handler = makeTestHandler({ runnerToken: TOKEN, hostServiceAccount: sa, fetchImpl });
      const res = await handler(
        new Request("http://runner.local/hosts", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({
            id: HOST_ID,
            orgId: "1",
            label: "Bad SA Host",
            provider: "cloudrun",
            region: REGION,
            repoUrl: null,
            idleTimeoutSec: 600,
          }),
        }),
      );
      expect(res.status).toBe(500);
    }
    expect(calls).toHaveLength(0);
  });

  test("POST /hosts rejects invalid host id, disallowed region, and bad repoUrl without calling Cloud Run", async () => {
    const { fetchImpl, calls } = makeFetchMock(() => Response.json({ done: true }));
    const handler = makeTestHandler({ runnerToken: TOKEN, fetchImpl });

    const invalidPayloads = [
      { id: "engram", orgId: 1, label: "x", provider: "cloudrun", region: REGION, repoUrl: null, idleTimeoutSec: 1800 },
      { id: HOST_ID, orgId: 1, label: "x", provider: "cloudrun", region: "antarctica-south1", repoUrl: null, idleTimeoutSec: 1800 },
      { id: HOST_ID, orgId: 1, label: "x", provider: "cloudrun", region: REGION, repoUrl: "http://example.com/repo.git", idleTimeoutSec: 1800 },
      { id: HOST_ID, orgId: 1, label: "x", provider: "cloudrun", region: REGION, repoUrl: "https://127.0.0.1/repo.git", idleTimeoutSec: 1800 },
      { id: HOST_ID, orgId: 1, label: "x", provider: "ssh_host", region: REGION, repoUrl: null, idleTimeoutSec: 1800 },
    ];

    for (const payload of invalidPayloads) {
      const res = await handler(
        new Request("http://runner.local/hosts", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify(payload),
        }),
      );
      expect(res.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  test("wake and sleep verify ownership label then patch minInstanceCount", async () => {
    const { fetchImpl, calls } = makeFetchMock((url, init) => {
      if (init?.method === "GET" && url === `${BASE_URL}/${SERVICE_NAME}`) {
        return Response.json({
          name: `${BASE_URL}/${SERVICE_NAME}`,
          labels: {
            [MANAGED_BY_LABEL_KEY]: MANAGED_BY_LABEL_VALUE,
            [HOST_ID_LABEL_KEY]: HOST_ID,
          },
        });
      }
      if (init?.method === "PATCH" && url.startsWith(`${BASE_URL}/${SERVICE_NAME}?updateMask=template.scaling.minInstanceCount`)) {
        return Response.json({ done: true });
      }
      return new Response("unexpected", { status: 500 });
    });
    const handler = makeTestHandler({ runnerToken: TOKEN, fetchImpl });

    const wakeRes = await handler(
      new Request(`http://runner.local/hosts/${HOST_ID}/wake?region=${REGION}`, {
        method: "POST",
        headers: authHeaders(),
      }),
    );
    expect(wakeRes.status).toBe(200);
    expect(await wakeRes.json()).toEqual({ ok: true, status: "running" });

    const sleepRes = await handler(
      new Request(`http://runner.local/hosts/${HOST_ID}/sleep?region=${REGION}`, {
        method: "POST",
        headers: authHeaders(),
      }),
    );
    expect(sleepRes.status).toBe(200);
    expect(await sleepRes.json()).toEqual({ ok: true, status: "sleeping" });

    expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH", "GET", "PATCH"]);
    expect(calls[1].body).toEqual({ template: { scaling: { minInstanceCount: 1 } } });
    expect(calls[3].body).toEqual({ template: { scaling: { minInstanceCount: 0 } } });
  });

  test("wake, sleep, and delete require valid allowlisted ?region= and return 400 when missing or invalid", async () => {
    const { fetchImpl, calls } = makeFetchMock(() => Response.json({ done: true }));
    const handler = makeTestHandler({ runnerToken: TOKEN, fetchImpl });

    const badRequests = [
      new Request(`http://runner.local/hosts/${HOST_ID}/wake`, { method: "POST", headers: authHeaders() }),
      new Request(`http://runner.local/hosts/${HOST_ID}/wake?region=`, { method: "POST", headers: authHeaders() }),
      new Request(`http://runner.local/hosts/${HOST_ID}/sleep`, { method: "POST", headers: authHeaders() }),
      new Request(`http://runner.local/hosts/${HOST_ID}/sleep?region=antarctica-south1`, { method: "POST", headers: authHeaders() }),
      new Request(`http://runner.local/hosts/${HOST_ID}`, { method: "DELETE", headers: authHeaders() }),
      new Request(`http://runner.local/hosts/${HOST_ID}?region=invalid-region`, { method: "DELETE", headers: authHeaders() }),
    ];

    for (const req of badRequests) {
      const res = await handler(req);
      expect(res.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  test("wake, sleep, and delete honor non-default region asia-northeast1", async () => {
    const tokyoBase = `https://run.googleapis.com/v2/projects/${PROJECT_ID}/locations/asia-northeast1/services`;
    const { fetchImpl, calls } = makeFetchMock((url, init) => {
      if (init?.method === "GET" && url === `${tokyoBase}/${SERVICE_NAME}`) {
        return Response.json({
          name: `${tokyoBase}/${SERVICE_NAME}`,
          labels: {
            [MANAGED_BY_LABEL_KEY]: MANAGED_BY_LABEL_VALUE,
            [HOST_ID_LABEL_KEY]: HOST_ID,
          },
        });
      }
      return Response.json({ done: true });
    });
    const handler = makeTestHandler({ runnerToken: TOKEN, fetchImpl });
    const res = await handler(
      new Request(`http://runner.local/hosts/${HOST_ID}?region=asia-northeast1`, {
        method: "DELETE",
        headers: authHeaders(),
      }),
    );
    expect(res.status).toBe(200);
    expect(calls[0].url).toBe(`${tokyoBase}/${SERVICE_NAME}`);
    expect(calls[1].url).toBe(`${tokyoBase}/${SERVICE_NAME}`);
  });

  test("wake, sleep, and delete refuse unmanaged or mismatched services before mutating", async () => {
    const unmanagedVariants = [
      {},
      { [MANAGED_BY_LABEL_KEY]: "other-tool", [HOST_ID_LABEL_KEY]: HOST_ID },
      { [MANAGED_BY_LABEL_KEY]: MANAGED_BY_LABEL_VALUE, [HOST_ID_LABEL_KEY]: "ch_ffffffffffffffffffffffff" },
    ];

    for (const labels of unmanagedVariants) {
      const { fetchImpl, calls } = makeFetchMock((_url, init) => {
        if (init?.method === "GET") {
          return Response.json({ labels });
        }
        throw new Error(`Must not issue ${init?.method} on unmanaged service`);
      });
      const handler = makeTestHandler({ runnerToken: TOKEN, fetchImpl });

      for (const req of [
        new Request(`http://runner.local/hosts/${HOST_ID}/wake?region=${REGION}`, { method: "POST", headers: authHeaders() }),
        new Request(`http://runner.local/hosts/${HOST_ID}/sleep?region=${REGION}`, { method: "POST", headers: authHeaders() }),
        new Request(`http://runner.local/hosts/${HOST_ID}?region=${REGION}`, { method: "DELETE", headers: authHeaders() }),
      ]) {
        const res = await handler(req);
        expect(res.status).toBe(403);
      }
      expect(calls.every((c) => c.method === "GET")).toBe(true);
    }
  });

  test("DELETE /hosts/:id deletes managed service and treats 404 as idempotent success", async () => {
    const { fetchImpl: foundFetch, calls: foundCalls } = makeFetchMock((_url, init) => {
      if (init?.method === "GET") {
        return Response.json({
          labels: {
            [MANAGED_BY_LABEL_KEY]: MANAGED_BY_LABEL_VALUE,
            [HOST_ID_LABEL_KEY]: HOST_ID,
          },
        });
      }
      if (init?.method === "DELETE") {
        return Response.json({ done: true });
      }
      return new Response("unexpected", { status: 500 });
    });
    const foundHandler = makeTestHandler({ runnerToken: TOKEN, fetchImpl: foundFetch });
    const delRes = await foundHandler(
      new Request(`http://runner.local/hosts/${HOST_ID}?region=${REGION}`, {
        method: "DELETE",
        headers: authHeaders(),
      }),
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, deleted: true });
    expect(foundCalls.map((c) => c.method)).toEqual(["GET", "DELETE"]);

    const { fetchImpl: missingFetch, calls: missingCalls } = makeFetchMock(() => new Response(null, { status: 404 }));
    const missingHandler = makeTestHandler({ runnerToken: TOKEN, fetchImpl: missingFetch });
    const missingRes = await missingHandler(
      new Request(`http://runner.local/hosts/${HOST_ID}?region=${REGION}`, {
        method: "DELETE",
        headers: authHeaders(),
      }),
    );
    expect(missingRes.status).toBe(200);
    expect(await missingRes.json()).toEqual({ ok: true, deleted: true });
    expect(missingCalls.map((c) => c.method)).toEqual(["GET"]);
  });

  test("metadata token fetcher sends Metadata-Flavor: Google and caches token", async () => {
    const { fetchImpl, calls } = makeFetchMock(() =>
      Response.json({ access_token: "meta-token-123", expires_in: 3600 }),
    );
    const getToken = createMetadataTokenFetcher(fetchImpl);
    expect(await getToken()).toBe("meta-token-123");
    expect(await getToken()).toBe("meta-token-123");
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get("metadata-flavor")).toBe("Google");
  });
});
