import { describe, expect, test } from "bun:test";
import { handleLiveStreamRequest, liveSubscriberCount, publishWorkspaceEvent } from "../gateway/src/live-stream";
import { needsConsoleHeader } from "../gateway/src/web";
import { DEFAULT_POLICIES, normalizeToken } from "../gateway/src/policies";

const actor = normalizeToken({ name: "owner", email: "owner@example.test", role: "owner", kind: "session", orgId: 42 }, DEFAULT_POLICIES);

describe("workspace live SSE stream", () => {
  test("exempts GET /api/live/stream from X-Engram-Console while keeping other /api routes protected", () => {
    expect(needsConsoleHeader("GET", "/api/live/stream")).toBe(false);
    expect(needsConsoleHeader("HEAD", "/api/live/stream")).toBe(false);
    expect(needsConsoleHeader("POST", "/api/live/stream")).toBe(true);
    expect(needsConsoleHeader("GET", "/api/activities")).toBe(true);
    expect(needsConsoleHeader("GET", "/api/workboard/canvases")).toBe(true);
  });

  test("rejects mismatched workspace or cross-site fetches", () => {
    const crossSite = handleLiveStreamRequest(
      new Request("https://engram.example/api/live/stream?workspace=42", {
        headers: { "Sec-Fetch-Site": "cross-site" },
      }),
      actor,
    );
    expect(crossSite.status).toBe(403);

    const wrongOrigin = handleLiveStreamRequest(
      new Request("https://engram.example/api/live/stream?workspace=42", {
        headers: { Origin: "https://evil.example" },
      }),
      actor,
    );
    expect(wrongOrigin.status).toBe(403);

    const mismatched = handleLiveStreamRequest(
      new Request("https://engram.example/api/live/stream?workspace=99", {
        headers: { "Sec-Fetch-Site": "same-origin" },
      }),
      actor,
    );
    expect(mismatched.status).toBe(409);
  });

  test("streams workspace updates immediately and cleans up on abort", async () => {
    const controller = new AbortController();
    const res = handleLiveStreamRequest(
      new Request("https://engram.example/api/live/stream?workspace=42", {
        headers: { "Sec-Fetch-Site": "same-origin" },
        signal: controller.signal,
      }),
      actor,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(liveSubscriberCount(42)).toBe(1);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain("event: connected");

    publishWorkspaceEvent(42, "activity", { actionId: "act_1" });
    publishWorkspaceEvent(999, "activity", { actionId: "other_org" });
    const next = await reader.read();
    const text = decoder.decode(next.value);
    expect(text).toContain("event: update");
    expect(text).toContain('"kind":"activity"');
    expect(text).toContain('"actionId":"act_1"');
    expect(text).not.toContain("other_org");

    controller.abort();
    await reader.cancel().catch(() => {});
    expect(liveSubscriberCount(42)).toBe(0);
  });
});
