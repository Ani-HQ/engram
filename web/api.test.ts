import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { api, AuthError, workspaceApi } from "./api.js";

const originalFetch = globalThis.fetch;
const calls: { url: string; options: RequestInit }[] = [];
beforeEach(() => {
  calls.length = 0;
  globalThis.fetch = (async (url: any, options: RequestInit) => { calls.push({ url: String(url), options }); return Response.json({ ok: true }); }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = originalFetch; });

describe("private workspace API requests", () => {
  test("pins received-share pagination to its originating team and never caches approved text", async () => {
    const team = workspaceApi(7);
    await team.receivedSharing({ limit: 25, offset: 25 });
    await workspaceApi(11).sharing();
    await team.receivedSharing({ limit: 25, offset: 50 });
    expect(calls.map(call => call.url)).toEqual(["/api/sharing?limit=25&offset=25", "/api/sharing", "/api/sharing?limit=25&offset=50"]);
    expect(calls.map(call => new Headers(call.options.headers).get("X-Engram-Workspace"))).toEqual(["7", "11", "7"]);
    for (const call of calls) {
      expect(call.options.cache).toBe("no-store");
      expect(new Headers(call.options.headers).get("X-Engram-Console")).toBe("1");
      expect(call.options.credentials).toBe("same-origin");
      expect(call.options.body).toBeUndefined();
    }
  });
  test("refreshes finite access metadata without caching and with the originating workspace", async () => {
    await api.me(7);
    expect(calls[0].url).toBe("/api/me"); expect(calls[0].options.cache).toBe("no-store");
    expect(new Headers(calls[0].options.headers).get("X-Engram-Workspace")).toBe("7");
  });
  test("reads and saves separate Jev consent with pinned workspace, no cache, and no provider secret", async () => {
    const selected = workspaceApi(7);
    await selected.jev();
    await selected.saveJev({ enabled: true, monthlyBudgetUsd: "1.50", acceptedRateVersion: "sample-approved-rate" });
    expect(calls.map(call => call.url)).toEqual(["/api/jev", "/api/jev"]);
    expect(calls[0].options.cache).toBe("no-store");
    expect(calls[1].options.method).toBe("PUT");
    expect(JSON.parse(String(calls[1].options.body))).toEqual({ enabled: true, monthlyBudgetUsd: "1.50", acceptedRateVersion: "sample-approved-rate" });
    for (const call of calls) {
      expect(new Headers(call.options.headers).get("X-Engram-Workspace")).toBe("7");
      expect(new Headers(call.options.headers).get("X-Engram-Console")).toBe("1");
      expect(call.options.credentials).toBe("same-origin");
    }
  });
  test("renames only the pinned workspace with a private PUT body", async () => {
    await workspaceApi(7).renameWorkspace("My decisions & notes");
    expect(calls[0].url).toBe("/api/workspace"); expect(calls[0].options.method).toBe("PUT"); expect(JSON.parse(String(calls[0].options.body))).toEqual({ name: "My decisions & notes" });
    expect(new Headers(calls[0].options.headers).get("X-Engram-Workspace")).toBe("7"); expect(new Headers(calls[0].options.headers).get("X-Engram-Console")).toBe("1"); expect(calls[0].options.credentials).toBe("same-origin");
  });
  test("uses scoped operator routes and keeps invite codes in the signup body only", async () => {
    const selected = workspaceApi(1);
    await selected.signupInvites(); await selected.issueSignupInvite({ email: "friend@example.com" }); await selected.revokeSignupInvite("invite/opaque");
    expect(calls.map(call => call.url)).toEqual(["/api/admin/signup-invites", "/api/admin/signup-invites", "/api/admin/signup-invites/invite%2Fopaque/revoke"]);
    for (const call of calls) { expect(new Headers(call.options.headers).get("X-Engram-Workspace")).toBe("1"); expect(new Headers(call.options.headers).get("X-Engram-Console")).toBe("1"); }
    await api.createOrg({ email: "friend@example.com", inviteCode: "example-code" });
    expect(calls[3].url).toBe("/api/orgs"); expect(JSON.parse(String(calls[3].options.body))).toEqual({ email: "friend@example.com", inviteCode: "example-code" });
    await api.signupPolicy(); expect(calls[4].url).toBe("/api/signup-policy"); expect(calls[4].options.cache).toBe("no-store");
  });
  test("copies an existing signup invitation with a scoped uncached console POST", async () => {
    const inviteUrl = "https://engram.example/app#invite=example-private-alias";
    globalThis.fetch = (async (url: any, options: RequestInit) => { calls.push({ url: String(url), options }); return Response.json({ inviteUrl }); }) as typeof fetch;
    expect(await workspaceApi(7).signupInviteLink("invite/opaque")).toEqual({ inviteUrl });
    expect(calls[0].url).toBe("/api/admin/signup-invites/invite%2Fopaque/link");
    expect(calls[0].options.method).toBe("POST"); expect(calls[0].options.cache).toBe("no-store");
    expect(JSON.parse(String(calls[0].options.body))).toEqual({});
    expect(new Headers(calls[0].options.headers).get("X-Engram-Workspace")).toBe("7");
    expect(new Headers(calls[0].options.headers).get("X-Engram-Console")).toBe("1");
    expect(calls[0].options.credentials).toBe("same-origin");
    expect(calls[0].url).not.toContain("example-private-alias");
  });
  test("emails an existing signup invitation with a scoped uncached console POST", async () => {
    globalThis.fetch = (async (url: any, options: RequestInit) => { calls.push({ url: String(url), options }); return Response.json({ sent: true, email: "friend@example.com" }); }) as typeof fetch;
    expect(await workspaceApi(7).sendSignupInvite("invite/opaque")).toEqual({ sent: true, email: "friend@example.com" });
    expect(calls[0].url).toBe("/api/admin/signup-invites/invite%2Fopaque/send");
    expect(calls[0].options.method).toBe("POST"); expect(calls[0].options.cache).toBe("no-store");
    expect(JSON.parse(String(calls[0].options.body))).toEqual({});
    expect(new Headers(calls[0].options.headers).get("X-Engram-Workspace")).toBe("7");
    expect(new Headers(calls[0].options.headers).get("X-Engram-Console")).toBe("1");
    expect(calls[0].options.credentials).toBe("same-origin");
  });
  test("reads getting started evidence with the originating workspace and no mutation", async () => {
    await workspaceApi(7).onboarding();
    expect(calls[0].url).toBe("/api/onboarding");
    expect(new Headers(calls[0].options.headers).get("X-Engram-Workspace")).toBe("7");
    expect(new Headers(calls[0].options.headers).get("X-Engram-Console")).toBe("1");
    expect(calls[0].options.method).toBeUndefined();
    expect(calls[0].options.body).toBeUndefined();
  });
  test("pins the private connection inventory to the human console workspace", async () => {
    await workspaceApi(7).connections();
    expect(calls[0].url).toBe("/api/connections");
    expect(new Headers(calls[0].options.headers).get("X-Engram-Workspace")).toBe("7");
    expect(new Headers(calls[0].options.headers).get("X-Engram-Console")).toBe("1");
    expect(calls[0].options.credentials).toBe("same-origin");
  });
  test("pins each connection lifecycle mutation and preserves opaque inventory IDs", async () => {
    const selected = workspaceApi(7), id = "oauth:opaque/connection?private";
    for (const action of ["archive", "restore", "delete"]) await selected.manageConnection(id, action);
    expect(calls).toHaveLength(3);
    calls.forEach((call, index) => {
      expect(call.url).toBe("/api/connections"); expect(call.options.method).toBe("POST");
      expect(JSON.parse(String(call.options.body))).toEqual({ id, action: ["archive", "restore", "delete"][index] });
      expect(new Headers(call.options.headers).get("X-Engram-Workspace")).toBe("7");
      expect(new Headers(call.options.headers).get("X-Engram-Console")).toBe("1");
      expect(call.options.credentials).toBe("same-origin");
    });
  });
  test("pins asynchronous analysis and review reads and writes to their originating workspace", async () => {
    const selected = workspaceApi(7);
    await selected.runInsights({ q: "deployment intent" });
    await selected.insights({ jobId: "sample-job" });
    await selected.review(42);
    await selected.resolveReview(42, "approve");
    await selected.savePolicies({ externalAiProcessing: false });
    expect(calls.map(call => call.url)).toEqual(["/api/insights", "/api/insights?jobId=sample-job", "/api/review/item?id=42", "/api/review/approve", "/api/policies"]);
    for (const call of calls) {
      expect(new Headers(call.options.headers).get("X-Engram-Workspace")).toBe("7");
      expect(new Headers(call.options.headers).get("X-Engram-Console")).toBe("1");
      expect(call.options.credentials).toBe("same-origin");
    }
    expect(calls[0].options.method).toBe("POST");
    expect(JSON.parse(String(calls[3].options.body))).toEqual({ id: 42 });
    expect(calls[4].options.method).toBe("PUT");
  });

  test("encodes opaque activity IDs and carries scope through memory search and capture", async () => {
    await api.activity("run:client/task?private#name", 11);
    await api.search({ q: "a & b" }, 11);
    await api.capture({ text: "Remember" }, 11);
    expect(calls[0].url).toBe("/api/activities/run%3Aclient%2Ftask%3Fprivate%23name");
    expect(calls[1].url).toBe("/api/search?q=a+%26+b");
    for (const call of calls) expect(new Headers(call.options.headers).get("X-Engram-Workspace")).toBe("11");
  });

  test("distinguishes an expired session from a workspace conflict", async () => {
    globalThis.fetch = (async () => Response.json({ error: "Selected workspace changed" }, { status: 409 })) as typeof fetch;
    await expect(api.insights({}, 7)).rejects.toThrow("Selected workspace changed");
    globalThis.fetch = (async () => Response.json({}, { status: 401 })) as typeof fetch;
    await expect(api.insights({}, 7)).rejects.toBeInstanceOf(AuthError);
  });
  test("polls pending provisioning using the originating workspace and accepts202", async () => {
    globalThis.fetch = (async (url, options) => { calls.push({ url: String(url), options: options! }); return Response.json({ org: { id: 7, provisioningStatus: "pending" } }, { status: 202 }); }) as typeof fetch;
    expect((await workspaceApi(7).provisioning()).org.provisioningStatus).toBe("pending");
    expect(calls[0].url).toBe("/api/provisioning");
    expect(new Headers(calls[0].options.headers).get("X-Engram-Workspace")).toBe("7");
  });

  test("pins spheres, interop scopes, quarantine resolution, and workboard calls to workspace", async () => {
    const selected = workspaceApi(9);
    await selected.spheres();
    await selected.compileSpherePolicy({ nl: "Never let ChatGPT read personal" });
    await selected.resolveQuarantine(12, { action: "approve", targetSphere: "personal" });
    await selected.updateConnectionScopes("token:5", { accessMode: "read_only", spheres: ["work"] });
    await selected.workboardCanvases({ status: "open" });
    await selected.resolveWorkboardConflict("cnv_abc", { field: "next", value: "v2", requestId: "req1" });
    await selected.promoteWorkboardCanvas("cnv_abc", { targetOrgId: 12, selectedFacets: ["architecture"] });
    expect(calls.map(c => c.url)).toEqual([
      "/api/spheres",
      "/api/spheres/policies/compile",
      "/api/spheres/quarantine/12/resolve",
      "/api/interop/connections/token%3A5/scopes",
      "/api/workboard/canvases?status=open",
      "/api/workboard/canvases/cnv_abc/resolve",
      "/api/workboard/canvases/cnv_abc/promote",
    ]);
    for (const call of calls) {
      expect(new Headers(call.options.headers).get("X-Engram-Workspace")).toBe("9");
      expect(new Headers(call.options.headers).get("X-Engram-Console")).toBe("1");
    }
    expect(calls[3].options.method).toBe("PATCH");
  });

  test("normalizes raw timeout aborts to user-friendly copy", async () => {
    globalThis.fetch = (async () => {
      const err = new Error("signal timed out");
      err.name = "TimeoutError";
      throw err;
    }) as typeof fetch;
    await expect(workspaceApi(7).jobs({ status: "open" })).rejects.toThrow("Request timed out. Please try again.");
  });
});
