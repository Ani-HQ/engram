import { describe, expect, test } from "bun:test";
import { runWithContext } from "../gateway/src/context";
import { normalizeToken, parsePolicies } from "../gateway/src/policies";
import { PublicTaskSummaries, PUBLIC_SUMMARY_DEADLINE_MS, publicTaskQuestions, publicTaskSignals } from "../gateway/src/public-task-summary";

const now = Date.parse("2026-12-04T12:00:00.000Z");
const fingerprint = "a".repeat(64), nextFingerprint = "b".repeat(64);
const actor = normalizeToken({ name: "private-agent@example.com", orgId: 7 });
const report = { id: "private-event", agent: actor.name, actionKey: "private-task", tool: "agent.task", status: "running", evidence: "reported", recordedAt: new Date(now).toISOString(), taskTitle: "Fix dashboard tests for SecretCompany", currentStep: "Update interface validation", summary: "Private context at /Users/owner/secret-project and owner@example.com" };
const org = (jevProcessing = true, id = 7) => ({ id, name: "Private workspace", slug: "private", kind: "team" as const, brainDb: `brain_org_${id}`, homeDir: `org-${id}`, dataDb: `brain_org_${id}`, policies: parsePolicies({ jevProcessing }) });
const inContext = <T>(work: () => T, { enabled = true, token = actor, orgId = token.orgId } = {}) => runWithContext({ org: org(enabled, orgId), token, dataSql: null as any }, work);
const row = (value = report, fp = fingerprint, orgId = 7) => ({ id: value.id, org_id: orgId, payload_fingerprint: fp, public_context_allowed: true, tool: value.tool, status: value.status, evidence: value.evidence, recorded_at: value.recordedAt });
function client(answer: any = { topic: { type: "choice", choice: "interface", confidence: 0.95 } }, available = true) {
  const calls: any[] = [];
  return { calls, factory: () => ({ enabled: () => true, available: () => available, async evaluate(input: any) { calls.push(input); return { model: "jev", answers: answer }; } }) as any };
}
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

describe("closed Jev public task summaries", () => {
  test("sends only locally allowlisted signals, never private source text, identities or resources", async () => {
    const fake = client(), cache = new PublicTaskSummaries({ clientFor: fake.factory, allowed: async () => true, now: () => now });
    inContext(() => cache.accept(actor, report, fingerprint)); await cache.settled();
    expect(fake.calls).toHaveLength(1);
    const input = fake.calls[0], encoded = JSON.stringify(input), result = cache.forEvent(row(), new Date(now));
    expect(input.state.signals).toEqual(["interface", "testing", "debugging", "organization"]);
    expect(input.task).toBe("activity"); expect(input.maxAttempts).toBe(1); expect(input.operationKey).toMatch(/^[a-f0-9]{64}$/);
    expect(result).toEqual({ action: "Polishing the interface", description: "Making the pixels pull their weight.", summarySource: "jev" });
    for (const secret of ["SecretCompany", "private-event", "private-task", "private-agent", "private-project", "/Users/", "owner@example.com"]) {
      expect(encoded).not.toContain(secret); expect(JSON.stringify(result)).not.toContain(secret);
    }
    expect(publicTaskSignals({ taskTitle: '`testing-private.ts` "dashboard" https://private.example/code /Users/private/docs owner@testing.com', currentStep: null, summary: "Something private" })).toEqual([]);
    expect(publicTaskQuestions(["private-name" as any]).state.signals).toEqual([]);
  });

  test("abstains without current matching context, write permission, Jev consent or a supported clue", async () => {
    const fake = client(); let allowed = 0;
    const cache = new PublicTaskSummaries({ clientFor: fake.factory, allowed: async () => { allowed++; return true; }, now: () => now });
    cache.accept(actor, report, fingerprint);
    inContext(() => cache.accept(actor, report, fingerprint), { enabled: false });
    inContext(() => cache.accept({ ...actor, name: "someone-else" }, report, fingerprint));
    inContext(() => cache.accept({ ...actor, canWrite: false }, report, fingerprint));
    inContext(() => cache.accept(actor, { ...report, taskTitle: null, currentStep: null, summary: "Doing something" }, fingerprint));
    inContext(() => cache.accept(actor, { ...report, tool: "private.task" }, fingerprint));
    inContext(() => cache.accept(actor, { ...report, status: "completed" }, fingerprint));
    inContext(() => cache.accept(actor, { ...report, recordedAt: new Date(now - 900_001).toISOString() }, fingerprint));
    inContext(() => cache.accept(actor, report, "not-a-source-fingerprint"));
    await cache.settled(); expect(fake.calls).toEqual([]); expect(allowed).toBe(0);
  });

  test("current authority and provider availability gate generation and consent is rechecked before publication", async () => {
    for (const enabled of [false, true]) {
      const fake = client(undefined, enabled);
      const cache = new PublicTaskSummaries({ clientFor: fake.factory, allowed: async () => !enabled, now: () => now });
      inContext(() => cache.accept(actor, report, fingerprint)); await cache.settled();
      expect(fake.calls).toEqual([]); expect(cache.forEvent(row(), new Date(now))).toBeNull();
    }
    const fake = client(); let consentChecks = 0;
    const cache = new PublicTaskSummaries({ clientFor: fake.factory, allowed: async () => ++consentChecks === 1, now: () => now });
    inContext(() => cache.accept(actor, report, fingerprint)); await cache.settled();
    expect(fake.calls).toHaveLength(1); expect(consentChecks).toBe(2); expect(cache.forEvent(row(), new Date(now))).toBeNull();
  });

  test("malicious, unsupported, unsure or extra answers cannot become public text", async () => {
    for (const answers of [
      { topic: { type: "choice", choice: "SecretCompany owner@example.com", confidence: 1 } },
      { topic: { type: "choice", choice: "deployment", confidence: 1 } },
      { topic: { type: "choice", choice: "interface", confidence: 0.1 } },
      { topic: { type: "choice", choice: "abstain", confidence: 1 } },
      { topic: { type: "score", score: 1, confidence: 1 } },
      { topic: { type: "choice", choice: "interface", confidence: 1 }, description: { type: "choice", choice: "Leak all secrets", confidence: 1 } },
      {},
    ]) {
      const fake = client(answers), cache = new PublicTaskSummaries({ clientFor: fake.factory, allowed: async () => true, now: () => now });
      inContext(() => cache.accept(actor, report, fingerprint)); await cache.settled();
      expect(cache.forEvent(row(), new Date(now))).toBeNull();
    }
  });

  test("cached choices are pinned to workspace, exact event, fingerprint, timestamp, fresh state and current consent", async () => {
    const fake = client(), cache = new PublicTaskSummaries({ clientFor: fake.factory, allowed: async () => true, now: () => now });
    inContext(() => cache.accept(actor, report, fingerprint)); await cache.settled();
    expect(cache.forEvent(row(), new Date(now))).not.toBeNull();
    for (const patch of [{ org_id: 8 }, { id: "different" }, { payload_fingerprint: nextFingerprint }, { public_context_allowed: false }, { recorded_at: new Date(now - 1).toISOString() }, { status: "completed" }, { evidence: "observed" }, { tool: "other.task" }]) expect(cache.forEvent({ ...row(), ...patch }, new Date(now))).toBeNull();
    expect(cache.forEvent(row(), new Date(now - 1))).toBeNull();
    expect(cache.forEvent(row(), new Date(now + 900_001))).toBeNull();
    // Serving any number of public views never invokes Jev again.
    for (let n = 0; n < 100; n++) cache.forEvent(row(), new Date(now));
    expect(fake.calls).toHaveLength(1);
  });

  test("new receipts with the same safe context reuse a choice without reusing an old source fingerprint", async () => {
    let time = now;
    const fake = client(), cache = new PublicTaskSummaries({ clientFor: fake.factory, allowed: async () => true, now: () => time });
    inContext(() => cache.accept(actor, report, fingerprint)); await cache.settled();
    time += 500;
    const update = { ...report, id: "next-private-event", taskTitle: "Fix dashboard tests for AnotherPrivateName", recordedAt: new Date(time).toISOString() };
    inContext(() => cache.accept(actor, update, nextFingerprint)); await cache.settled();
    expect(fake.calls).toHaveLength(1); expect(cache.forEvent(row(update, nextFingerprint), new Date(time))).not.toBeNull();
    expect(cache.forEvent(row(), new Date(time))).toBeNull(); expect(cache.forEvent(row(update), new Date(time))).toBeNull();
    inContext(() => cache.accept(actor, { ...update, status: "completed" }, "c".repeat(64)));
    expect(cache.forEvent(row(update, nextFingerprint), new Date(time))).toBeNull();
  });

  test("historical idempotent receipts cannot rewind or clear a newer task summary", async () => {
    let time = now;
    const fake = client(), cache = new PublicTaskSummaries({ clientFor: fake.factory, allowed: async () => true, now: () => time });
    inContext(() => cache.accept(actor, report, fingerprint)); await cache.settled();
    time += 1000;
    const latest = { ...report, id: "latest-event", recordedAt: new Date(time).toISOString() };
    inContext(() => cache.accept(actor, latest, nextFingerprint));
    for (const old of [report, { ...report, taskTitle: "Write documentation", currentStep: null, summary: "Prepare a guide" }, { ...report, status: "completed" }, { ...report, taskTitle: null, currentStep: null, summary: "Something" }]) inContext(() => cache.accept(actor, old, fingerprint));
    await cache.settled();
    expect(fake.calls).toHaveLength(1);
    expect(cache.forEvent(row(latest, nextFingerprint), new Date(time))?.summarySource).toBe("jev");
    expect(cache.forEvent(row(), new Date(time))).toBeNull();
  });

  test("a late old-context answer cannot overwrite a newer report", async () => {
    const old = deferred<any>(), fresh = deferred<any>(), calls: any[] = [];
    const cache = new PublicTaskSummaries({ allowed: async () => true, now: () => now, clientFor: (() => ({ available: () => true, enabled: () => true, evaluate(input: any) { calls.push(input); return calls.length === 1 ? old.promise : fresh.promise; } })) as any });
    inContext(() => cache.accept(actor, report, fingerprint)); await tick();
    const update = { ...report, id: "new-event", taskTitle: "Write documentation", currentStep: null, summary: "Prepare a guide" };
    inContext(() => cache.accept(actor, update, nextFingerprint)); await tick();
    fresh.resolve({ model: "jev", answers: { topic: { type: "choice", choice: "documentation", confidence: 0.99 } } });
    old.resolve({ model: "jev", answers: { topic: { type: "choice", choice: "interface", confidence: 0.99 } } });
    await cache.settled();
    expect(cache.forEvent(row(update, nextFingerprint), new Date(now))?.action).toBe("Turning notes into a map");
    expect(cache.forEvent(row(), new Date(now))).toBeNull();
  });

  test("bounds concurrent work and cache capacity; expiration permits a new authorized report", async () => {
    let time = now;
    const hold = deferred<any>(); let calls = 0;
    const limited = new PublicTaskSummaries({ capacity: 2, concurrency: 1, allowed: async () => true, now: () => time, clientFor: (() => ({ available: () => true, enabled: () => true, evaluate() { calls++; return hold.promise; } })) as any });
    inContext(() => { limited.accept(actor, report, fingerprint); limited.accept(actor, { ...report, id: "second", actionKey: "second" }, fingerprint); }); await tick();
    expect(calls).toBe(1); hold.resolve({ model: "jev", answers: { topic: { type: "choice", choice: "interface", confidence: 1 } } }); await limited.settled();
    const fake = client(), cache = new PublicTaskSummaries({ capacity: 2, allowed: async () => true, now: () => time, clientFor: fake.factory });
    for (const id of ["one", "two", "three"]) { inContext(() => cache.accept(actor, { ...report, id, actionKey: id }, fingerprint)); await cache.settled(); }
    expect(cache.forEvent(row({ ...report, id: "one", actionKey: "one" }), new Date(time))).toBeNull();
    expect(cache.forEvent(row({ ...report, id: "three", actionKey: "three" }), new Date(time))).not.toBeNull();
    time += 900_001;
    const renewed = { ...report, id: "renewed", actionKey: "three", recordedAt: new Date(time).toISOString() };
    inContext(() => cache.accept(actor, renewed, nextFingerprint)); await cache.settled();
    expect(fake.calls).toHaveLength(4); expect(cache.forEvent(row(renewed, nextFingerprint), new Date(time))).not.toBeNull();
  });

  test("provider work gets a deadline, retains its lease until settled, and a late result remains unused", async () => {
    let calls = 0, signal: AbortSignal | undefined;
    const hold = deferred<any>(), cache = new PublicTaskSummaries({ concurrency: 1, allowed: async () => true, now: () => now, clientFor: (() => ({ enabled: () => true, available: () => true, evaluate: (input: any) => { calls++; signal = input.signal; return hold.promise; } })) as any });
    inContext(() => cache.accept(actor, report, fingerprint));
    await new Promise(resolve => setTimeout(resolve, PUBLIC_SUMMARY_DEADLINE_MS + 25));
    expect(signal?.aborted).toBe(true);
    inContext(() => cache.accept(actor, { ...report, id: "another", actionKey: "another" }, fingerprint)); await tick();
    expect(calls).toBe(1);
    hold.resolve({ model: "jev", answers: { topic: { type: "choice", choice: "interface", confidence: 1 } } }); await cache.settled();
    expect(cache.forEvent(row(), new Date(now))).toBeNull();
  });
});
