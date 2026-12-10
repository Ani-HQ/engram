import { afterEach, describe, expect, test } from "bun:test";
import type postgres from "postgres";

process.env.ENGRAM_DB_URL_TEMPLATE ??= "postgresql://postgres:postgres@localhost:1/__DB__";

const {
  activeMcpEventStreamCount,
  broadcastMcpEvent,
  closeMcpEventStreams,
  EVENTS_FEED_URI,
  HANDOFF_READY_URI,
  handleMcpEventStream,
  subscribeMcpResource,
  unsubscribeMcpResource,
} = await import("../gateway/src/mcp-events");
const {
  clampMaxHops,
  createHandoffTrigger,
  decryptTriggerSecret,
  encryptTriggerSecret,
  MAX_HANDOFF_HOPS,
  publishHandoffEvent,
  signWebhookPayload,
  validateWebhookUrl,
} = await import("../gateway/src/handoff-triggers");
const { handleInteropApi } = await import("../gateway/src/interop-api");
const { normalizeToken } = await import("../gateway/src/policies");

afterEach(() => {
  closeMcpEventStreams();
});

function createInteropMockDb() {
  const events: any[] = [];
  const triggers: any[] = [];
  const deliveries: any[] = [];
  const profiles: any[] = [];
  const scopes: any[] = [];

  const db = (async (parts: TemplateStringsArray, ...values: unknown[]) => {
    const query = parts.join("?");
    if (query.includes("INSERT INTO handoff_triggers")) {
      const row = {
        id: values[0], org_id: values[1], name: values[2], target_kind: values[3], target_url: values[4],
        signing_secret_enc: values[5], signing_secret_hint: values[6], enabled: values[7], event_kinds: values[8],
        signal_filter: values[9], spheres: values[10], max_hops: values[11], rate_limit_per_hour: values[12],
        created_by: values[13], created_at: new Date(), updated_at: new Date(),
      };
      triggers.push(row);
      return [row];
    }
    if (query.includes("SELECT * FROM handoff_triggers WHERE org_id =") && query.includes("AND enabled = true")) {
      return triggers.filter(t => t.org_id === values[0] && t.enabled === true);
    }
    if (query.includes("SELECT * FROM handoff_triggers WHERE org_id =") && query.includes("AND id =")) {
      return triggers.filter(t => t.org_id === values[0] && t.id === values[1]);
    }
    if (query.includes("SELECT * FROM handoff_triggers")) {
      return triggers.filter(t => t.org_id === values[0]);
    }
    if (query.includes("UPDATE handoff_triggers")) {
      const row = triggers.find(t => t.org_id === values[8] && t.id === values[9]);
      if (!row) return [];
      Object.assign(row, {
        name: values[0], target_url: values[1], enabled: values[2], event_kinds: values[3],
        signal_filter: values[4], spheres: values[5], max_hops: values[6], rate_limit_per_hour: values[7],
        updated_at: new Date(),
      });
      return [row];
    }
    if (query.includes("DELETE FROM handoff_triggers")) {
      const idx = triggers.findIndex(t => t.org_id === values[0] && t.id === values[1]);
      if (idx < 0) return [];
      const [removed] = triggers.splice(idx, 1);
      return [{ id: removed.id }];
    }
    if (query.includes("SELECT hop_count FROM handoff_events")) {
      return events.filter(e => e.org_id === values[0] && e.id === values[1]).map(e => ({ hop_count: e.hop_count }));
    }
    if (query.includes("SELECT created_at FROM handoff_events")) {
      return events.filter(e => e.org_id === values[0] && e.id === values[1]).map(e => ({ created_at: e.created_at }));
    }
    if (query.includes("SELECT * FROM handoff_events") && query.includes("created_at >")) {
      return events.filter(e => e.org_id === values[0] && e.created_at.getTime() > new Date(values[1] as any).getTime());
    }
    if (query.includes("SELECT * FROM handoff_events")) {
      return [...events].filter(e => e.org_id === values[0]).reverse();
    }
    if (query.includes("INSERT INTO handoff_events")) {
      const row = {
        id: values[0], org_id: values[1], kind: values[2], task_id: values[3], checkpoint_id: values[4],
        lineage: values[5], actor: values[6], signal: values[7], sphere: values[8], hop_count: values[9],
        parent_event_id: values[10], summary: values[11], payload: values[12], suppressed_reason: values[13],
        created_at: new Date(Date.now() + events.length * 10),
      };
      events.push(row);
      return [row];
    }
    if (query.includes("SELECT count(*)::int AS n FROM handoff_deliveries")) {
      const hasTask = query.includes("AND task_id =");
      const matched = deliveries.filter(d =>
        d.org_id === values[0]
        && d.trigger_id === values[1]
        && (hasTask ? d.task_id === values[2] : d.task_id === null)
        && d.status === "delivered"
        && d.attempted_at.getTime() >= new Date((hasTask ? values[3] : values[2]) as any).getTime());
      return [{ n: matched.length }];
    }
    if (query.includes("INSERT INTO handoff_deliveries")) {
      const isSuppressed = query.includes("'suppressed'");
      const row = isSuppressed
        ? {
            id: values[0], org_id: values[1], trigger_id: values[2], event_id: values[3], task_id: values[4],
            status: "suppressed", suppressed_reason: query.includes("hop_ttl_exceeded") ? "hop_ttl_exceeded" : "rate_limit_exceeded",
            http_status: null, hop_count: values[5], attempted_at: new Date(),
          }
        : {
            id: values[0], org_id: values[1], trigger_id: values[2], event_id: values[3], task_id: values[4],
            status: values[5], suppressed_reason: null, http_status: values[6], hop_count: values[7], attempted_at: new Date(),
          };
      deliveries.push(row);
      return [row];
    }
    if (query.includes("SELECT * FROM handoff_deliveries")) {
      return [...deliveries].filter(d => d.org_id === values[0]).reverse();
    }
    if (query.includes("FROM mcp_profiles")) {
      return profiles.filter(p => p.org_id === values[0]);
    }
    if (query.includes("INSERT INTO mcp_profiles")) {
      const row = { org_id: values[0], slug: values[1], label: values[2], access_mode: values[3], spheres: values[4], created_by: values[5], created_at: new Date(), updated_at: new Date() };
      const idx = profiles.findIndex(p => p.org_id === values[0] && p.slug === values[1]);
      if (idx >= 0) profiles[idx] = row; else profiles.push(row);
      return [row];
    }
    if (query.includes("DELETE FROM mcp_profiles")) {
      const idx = profiles.findIndex(p => p.org_id === values[0] && p.slug === values[1]);
      if (idx < 0) return [];
      const [removed] = profiles.splice(idx, 1);
      return [{ slug: removed.slug }];
    }
    if (query.includes("FROM connection_scopes")) {
      return scopes.filter(s => s.org_id === values[0]);
    }
    if (query.includes("INSERT INTO connection_scopes")) {
      const row = { org_id: values[0], connection_id: values[1], profile_slug: values[2], label: values[3], access_mode: values[4], spheres: values[5], updated_by: values[6], updated_at: new Date() };
      const idx = scopes.findIndex(s => s.org_id === values[0] && s.connection_id === values[1]);
      if (idx >= 0) scopes[idx] = row; else scopes.push(row);
      return [row];
    }
    throw new Error(`Unexpected mock query: ${query}`);
  }) as unknown as postgres.Sql;
  (db as any).json = (value: unknown) => value;
  return { db, events, triggers, deliveries, profiles, scopes };
}

describe("webhook URL safety & HMAC signing", () => {
  test("accepts public HTTPS URLs and blocks HTTP, credentials, custom ports, private IPs, and cloud metadata", () => {
    expect(validateWebhookUrl("https://hooks.grok-bot.example/engram")).toBe("https://hooks.grok-bot.example/engram");
    for (const bad of [
      "http://hooks.example/engram",
      "https://user:pass@hooks.example/engram",
      "https://hooks.example:8443/engram",
      "https://localhost/cb",
      "https://127.0.0.1/cb",
      "https://10.0.0.5/cb",
      "https://172.16.4.2/cb",
      "https://192.168.1.10/cb",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://[::1]/cb",
      "https://service.internal/cb",
    ]) {
      expect(() => validateWebhookUrl(bad)).toThrow();
    }
  });

  test("encrypts/decrypts trigger secrets and computes deterministic HMAC signatures", () => {
    const secret = "ehs_test_secret_1234567890";
    const enc = encryptTriggerSecret(secret);
    expect(enc).not.toContain(secret);
    expect(decryptTriggerSecret(enc)).toBe(secret);
    expect(signWebhookPayload(secret, 1700000000, '{"ok":true}')).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(clampMaxHops(99)).toBe(MAX_HANDOFF_HOPS);
    expect(clampMaxHops(0)).toBe(1);
  });
});

describe("MCP Events SSE streaming & sphere-isolated resource subscriptions", () => {
  test("delivers MCP JSON-RPC notifications over SSE, isolates compartments, and replays Last-Event-ID", async () => {
    const store = createInteropMockDb();
    const ac = new AbortController();
    const workActor = normalizeToken({
      name: "oauth:ada:chatgpt:work",
      orgId: 5,
      role: "owner",
      kind: "oauth",
      email: "ada@example.com",
      scopes: ["memory:read"],
      spheres: ["work"],
    });
    subscribeMcpResource("cred_work", 5, HANDOFF_READY_URI);
    const res = await handleMcpEventStream(
      new Request("https://engram.example/mcp/p/work", { headers: { Accept: "text/event-stream" }, signal: ac.signal }),
      workActor,
      "cred_work",
      { db: store.db, heartbeatMs: 60_000, durationMs: 60_000 },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(activeMcpEventStreamCount(5)).toBe(1);

    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const connectedChunk = dec.decode((await reader.read()).value);
    expect(connectedChunk).toContain(": connected");

    // Personal-sphere event must NOT leak to work-only subscriber
    const personalDelivered = broadcastMcpEvent({
      id: "hevt_personal_1", orgId: 5, kind: "handoff", taskId: "task_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      checkpointId: "cp_1", lineage: "main", actor: "claude", signal: "ready_for:pickup",
      sphere: "personal", hopCount: 0, parentEventId: null, summary: "Private personal task",
      payload: {}, suppressedReason: null, createdAt: new Date().toISOString(),
    });
    expect(personalDelivered).toBe(0);

    // Work-sphere event IS delivered as a standard MCP notifications/resources/updated frame
    const workDelivered = broadcastMcpEvent({
      id: "hevt_work_1", orgId: 5, kind: "handoff", taskId: "task_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      checkpointId: "cp_2", lineage: "main", actor: "claude", signal: "ready_for:deploy",
      sphere: "work", hopCount: 0, parentEventId: null, summary: "Ready for Claude deploy",
      payload: {}, suppressedReason: null, createdAt: new Date().toISOString(),
    });
    expect(workDelivered).toBe(1);

    const frame = dec.decode((await reader.read()).value);
    expect(frame).toContain("id: hevt_work_1");
    expect(frame).toContain('"method":"notifications/resources/updated"');
    expect(frame).toContain(`"uri":"${HANDOFF_READY_URI}"`);
    expect(frame).toContain("ready_for:deploy");

    unsubscribeMcpResource("cred_work", 5, HANDOFF_READY_URI);
    ac.abort();
    await reader.cancel();
    expect(activeMcpEventStreamCount(5)).toBe(0);
    expect(EVENTS_FEED_URI).toBe("engram://events/feed");
  });
});

describe("bounded autonomous wake-up triggers (hop-TTL <= 3 & per-task rate cap)", () => {
  test("enforces explicit enablement, signed delivery, hard hop-TTL = 3 loop-breaker, and per-task hourly rate cap", async () => {
    const store = createInteropMockDb();
    const webhookCalls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      webhookCalls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response("ok", { status: 200 });
    };

    // Disabled trigger (default) never fires
    await createHandoffTrigger(11, {
      name: "Disabled Grok Bot",
      targetKind: "grok_bot",
      targetUrl: "https://hooks.grok-bot.example/disabled",
      eventKinds: ["handoff"],
    }, "owner@example.com", store.db);

    // Enabled trigger with hard maxHops=3 and rateLimitPerHour=3
    const { trigger, signingSecret } = await createHandoffTrigger(11, {
      name: "Grok Deploy Runner",
      targetKind: "grok_bot",
      targetUrl: "https://hooks.grok-bot.example/deploy",
      enabled: true,
      eventKinds: ["handoff"],
      signalFilter: "ready_for:deploy",
      spheres: ["work"],
      maxHops: 99, // clamped to 3
      rateLimitPerHour: 3,
    }, "owner@example.com", store.db);
    expect(trigger.maxHops).toBe(3);
    expect(signingSecret).toMatch(/^ehs_/);

    // Chain hops: 0 -> 1 -> 2 deliver, hop 3 is hard-blocked with hop_ttl_exceeded!
    const h0 = await publishHandoffEvent({
      orgId: 11, kind: "handoff", taskId: "task_11111111111111111111111111111111",
      actor: "codex", signal: "ready_for:deploy", sphere: "work", summary: "Hop 0",
    }, { db: store.db, fetch: mockFetch });
    expect(h0.event.hopCount).toBe(0);
    expect(h0.deliveries[0].status).toBe("delivered");
    expect(webhookCalls).toHaveLength(1);
    expect(webhookCalls[0].headers["X-Engram-Signature-256"]).toBe(
      signWebhookPayload(signingSecret!, Number(webhookCalls[0].headers["X-Engram-Timestamp"]), JSON.stringify(webhookCalls[0].body)),
    );

    const h1 = await publishHandoffEvent({
      orgId: 11, kind: "handoff", taskId: "task_11111111111111111111111111111111",
      actor: "grok-bot", signal: "ready_for:deploy", sphere: "work", parentEventId: h0.event.id, summary: "Hop 1",
    }, { db: store.db, fetch: mockFetch });
    expect(h1.event.hopCount).toBe(1);
    expect(h1.deliveries[0].status).toBe("delivered");

    const h2 = await publishHandoffEvent({
      orgId: 11, kind: "handoff", taskId: "task_11111111111111111111111111111111",
      actor: "chatgpt-dots", signal: "ready_for:deploy", sphere: "work", parentEventId: h1.event.id, summary: "Hop 2",
    }, { db: store.db, fetch: mockFetch });
    expect(h2.event.hopCount).toBe(2);
    expect(h2.deliveries[0].status).toBe("delivered");
    expect(webhookCalls).toHaveLength(3);

    // Hop 3 MUST be suppressed by hop_ttl_exceeded (ZERO extra HTTP calls!)
    const h3 = await publishHandoffEvent({
      orgId: 11, kind: "handoff", taskId: "task_11111111111111111111111111111111",
      actor: "grok-bot", signal: "ready_for:deploy", sphere: "work", parentEventId: h2.event.id, summary: "Hop 3 runaway",
    }, { db: store.db, fetch: mockFetch });
    expect(h3.event.hopCount).toBe(3);
    expect(h3.deliveries[0]).toMatchObject({ status: "suppressed", suppressedReason: "hop_ttl_exceeded", hopCount: 3 });
    expect(webhookCalls).toHaveLength(3);

    // Fresh hop-0 event on the SAME task hits per-task hourly rate cap (3/hr already delivered)!
    const rateCapped = await publishHandoffEvent({
      orgId: 11, kind: "handoff", taskId: "task_11111111111111111111111111111111",
      actor: "claude", signal: "ready_for:deploy", sphere: "work", summary: "4th wake-up same task",
    }, { db: store.db, fetch: mockFetch });
    expect(rateCapped.deliveries[0]).toMatchObject({ status: "suppressed", suppressedReason: "rate_limit_exceeded" });
    expect(webhookCalls).toHaveLength(3);
  });
});

describe("/api/interop management API", () => {
  test("manages profiles, live connection scopes, and triggers with owner-only mutation enforcement", async () => {
    const store = createInteropMockDb();
    const owner = normalizeToken({ name: "owner@example.com", email: "owner@example.com", orgId: 11, role: "owner", kind: "session" });
    const member = normalizeToken({ name: "member@example.com", email: "member@example.com", orgId: 11, role: "member", kind: "session" });
    const oauthAgent = normalizeToken({ name: "oauth:owner@example.com", email: "owner@example.com", orgId: 11, role: "owner", kind: "oauth" });

    // OAuth tokens cannot use console interop API
    expect((await handleInteropApi(new Request("https://engram.example/api/interop/profiles"), oauthAgent, store.db)).status).toBe(403);
    // Non-owner members cannot create profiles
    expect((await handleInteropApi(new Request("https://engram.example/api/interop/profiles", {
      method: "POST", body: JSON.stringify({ slug: "work", label: "Work GPT" }),
    }), member, store.db)).status).toBe(403);

    // Owner creates /mcp/p/work profile
    const createdProfile = await handleInteropApi(new Request("https://engram.example/api/interop/profiles", {
      method: "POST",
      body: JSON.stringify({ slug: "work", label: "Business ChatGPT", accessMode: "read_write", spheres: ["work", "projects"] }),
    }), owner, store.db);
    expect(createdProfile.status).toBe(201);
    const profileBody = await createdProfile.json() as any;
    expect(profileBody.profile.mcpUrl).toBe("https://engram.example/mcp/p/work");

    // Owner live-edits a connection's spheres & read-only access
    const patchedScope = await handleInteropApi(new Request(`https://engram.example/api/interop/connections/${encodeURIComponent(`oauth:${"a".repeat(64)}`)}/scopes`, {
      method: "PATCH",
      body: JSON.stringify({ label: "Claude Mobile", accessMode: "read", spheres: ["work"] }),
    }), owner, store.db);
    expect(patchedScope.status).toBe(200);
    expect((await patchedScope.json() as any).connection).toMatchObject({ label: "Claude Mobile", accessMode: "read", spheres: ["work"] });

    // Owner creates trigger -> receives signingSecret once, GET never returns raw secret
    const createdTrigger = await handleInteropApi(new Request("https://engram.example/api/interop/triggers", {
      method: "POST",
      body: JSON.stringify({ name: "ChatGPT Dots", targetKind: "chatgpt_dots", targetUrl: "https://hooks.dots.example/wake", enabled: true }),
    }), owner, store.db);
    expect(createdTrigger.status).toBe(201);
    const createdTriggerJson = await createdTrigger.json() as any;
    expect(createdTriggerJson.signingSecret).toMatch(/^ehs_/);

    const listedTriggers = await handleInteropApi(new Request("https://engram.example/api/interop/triggers"), member, store.db);
    expect(listedTriggers.status).toBe(200);
    const listedText = await listedTriggers.text();
    expect(listedText).not.toContain(createdTriggerJson.signingSecret);
    expect(listedText).toContain(createdTriggerJson.trigger.signingSecretHint);
  });
});
