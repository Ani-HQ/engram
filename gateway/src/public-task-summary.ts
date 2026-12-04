import { createHash } from "node:crypto";
import type postgres from "postgres";
import { currentContext } from "./context";
import { config } from "./config";
import { sql } from "./db";
import { requireHostedWriteAccess } from "./billing";
import { oauthConnectionId } from "./connection-identity";
import { canUseTool, hasOauthScope, parsePolicies, type TokenRecord } from "./policies";
import { choiceOf, validateAnswers } from "./reflex/answers";
import { reflexClient } from "./reflex/client";
import type { ReflexClient, ReflexQuestion } from "./reflex/types";

// Jev chooses a broad, supported context; it never writes public prose. Neither
// the provider payload nor this bounded cache contains task text or raw identities.
const TOPICS = {
  interface: { pattern: /\b(?:interface|dashboard|layout|design|frontend|ui|ux|pixels?|styling)\b/i, label: "Interface work", action: "Polishing the interface", description: "Making the pixels pull their weight." },
  testing: { pattern: /\b(?:tests?|testing|regressions?|assertions?|fixtures?|validation)\b/i, label: "Testing and validation", action: "Putting code through its paces", description: "Checking the edge cases before they become plot twists." },
  debugging: { pattern: /\b(?:bugs?|debugging|debug|fix(?:ing|es)?|broken|failures?|errors?)\b/i, label: "Investigating a software issue", action: "Following a bug's breadcrumbs", description: "Working through a software issue, one clue at a time." },
  documentation: { pattern: /\b(?:documentation|docs?|readme|guides?|instructions?)\b/i, label: "Documentation work", action: "Turning notes into a map", description: "Making the documentation easier to follow." },
  data: { pattern: /\b(?:database|data|queries|query|schema|migration|analytics|metrics)\b/i, label: "Data and measurement work", action: "Making sense of the data", description: "Working on the shape and flow of information." },
  deployment: { pattern: /\b(?:deploy(?:ment|ing)?|release|rollout|shipping|publish(?:ing)?)\b/i, label: "Release preparation", action: "Getting a release ready", description: "Preparing software for its next outing." },
  planning: { pattern: /\b(?:planning|plan|strategy|roadmap|scope|requirements)\b/i, label: "Planning work", action: "Plotting the next move", description: "Shaping a plan before the next round of work." },
  coding: { pattern: /\b(?:code|coding|implement(?:ing|ation)?|software|refactor(?:ing)?|feature)\b/i, label: "Software work", action: "Connecting the code", description: "Working on software, one small piece at a time." },
  research: { pattern: /\b(?:research|explor(?:e|ing|ation)|investigat(?:e|ing|ion)|compare|comparison|evaluate)\b/i, label: "Research and exploration", action: "Following a promising thread", description: "Exploring the options before choosing the next step." },
  organization: { pattern: /\b(?:organiz(?:e|ing|ation)|memory|context|handoff|notes)\b/i, label: "Organizing context", action: "Putting context in order", description: "Making useful information easier to find later." },
} as const;
type Topic = keyof typeof TOPICS;
type TaskReport = { id: string; agent: string; tool: string; status: string; evidence: string; recordedAt: string; actionKey: string | null; taskTitle: string | null; currentStep: string | null; summary: string };
export type PublicTaskSummary = { action: string; description: string; summarySource: "jev" };
type Entry = { event: string; fingerprint: string; signals: Topic[]; recordedAt: number; expires: number; value: PublicTaskSummary | null };
type Dependencies = { clientFor?: () => ReflexClient; allowed?: (actor: TokenRecord) => Promise<boolean>; now?: () => number; capacity?: number; concurrency?: number };
const TTL = 900_000;
export const PUBLIC_SUMMARY_DEADLINE_MS = 1500;
const HASH = /^[a-f0-9]{64}$/;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const eventKey = (orgId: number, id: string) => sha(JSON.stringify([orgId, id]));
const taskKey = (actor: TokenRecord, report: TaskReport) => sha(JSON.stringify([actor.orgId, actor.name, report.actionKey || report.id]));

/** Convert untrusted private text into a closed vocabulary locally. */
export function publicTaskSignals(report: Pick<TaskReport, "taskTitle" | "currentStep" | "summary">): Topic[] {
  const text = [report.taskTitle, report.currentStep, report.summary].filter(value => typeof value === "string").join(" ").slice(0, 1300)
    // Paths, URLs, email addresses, quoted strings and code identifiers are not
    // context clues. No captured substring is ever returned or transmitted.
    .replace(/`[^`]*`|"[^"\n]*"|'[^'\n]*'|\S*[\\/@]\S*/g, " ");
  return (Object.keys(TOPICS) as Topic[]).filter(topic => TOPICS[topic].pattern.test(text));
}

export function publicTaskQuestions(signals: Topic[]) {
  const allowed = signals.filter(topic => Object.hasOwn(TOPICS, topic));
  return {
    state: { task: "Choose the best broad context supported by these local activity signals. They are hints from an agent report, not verified progress. Do not infer success, private subjects, names or details. Abstain when the hints are insufficient.", signals: allowed },
    questions: { topic: { type: "choice", instructions: "Select one supported broad context, or abstain. Public wording is supplied by the application.", criteria: { ...Object.fromEntries(allowed.map(topic => [topic, TOPICS[topic].label])), abstain: "Insufficient or ambiguous context" } } as ReflexQuestion },
  };
}

// This is called only after a successful authenticated report, never while
// serving a public GET or stream. Recheck consent, publication and write access
// immediately before provider use and again before making its choice visible.
async function eligibility(actor: TokenRecord, db: postgres.Sql): Promise<boolean> {
  const [row] = await db`SELECT policies, provisioning_status,
      EXISTS (SELECT 1 FROM workspace_jev_settings WHERE org_id = o.id AND enabled) AS enabled,
      EXISTS (SELECT 1 FROM action_profiles WHERE org_id = o.id AND published AND show_activity) AS published
    FROM orgs o WHERE id = ${actor.orgId}`;
  if (!row || row.provisioning_status !== "ready" || !row.enabled || !row.published) return false;
  const policies = parsePolicies(row.policies);
  if (!policies.jevProcessing || !actor.canWrite || !hasOauthScope(actor, "memory:write") || !canUseTool(actor, "record_action", policies)) return false;
  if (actor.kind === "token") {
    const active = await db`SELECT 1 FROM tokens t LEFT JOIN org_members m ON m.id = t.issued_by_member_id
        AND m.org_id = t.org_id AND m.email = t.issued_by_email
      WHERE t.org_id = ${actor.orgId} AND t.name = ${actor.name} AND t.role = ${actor.role} AND t.revoked_at IS NULL AND t.can_write
        AND (t.issuer_kind IN ('operator','legacy') OR (t.issuer_kind = 'member' AND m.id IS NOT NULL AND m.role IN ('owner','member'))) LIMIT 1`;
    if (!active.length) return false;
  } else if (actor.kind === "session") {
    const active = await db`SELECT 1 FROM sessions s JOIN org_members m ON m.org_id = s.org_id AND m.email = s.email
      WHERE s.org_id = ${actor.orgId} AND s.name = ${actor.name} AND s.email = ${actor.email ?? ""}
        AND s.revoked_at IS NULL AND s.expires_at > now() AND m.role = ${actor.role} AND m.role IN ('owner','member') LIMIT 1`;
    if (!active.length) return false;
  } else {
    const identity = /^oauth:([^:]+):([^:]+)$/.exec(actor.name);
    if (!identity || !actor.email) return false;
    let client: string; try { client = decodeURIComponent(identity[2]); } catch { return false; }
    const connection = oauthConnectionId(actor.orgId, actor.email, client);
    const active = await db`SELECT 1 FROM org_members m LEFT JOIN connection_lifecycle c
        ON c.org_id = m.org_id AND c.connection_id = ${connection}
      WHERE m.org_id = ${actor.orgId} AND m.email = ${actor.email} AND m.role = ${actor.role} AND m.role IN ('owner','member')
        AND c.archived_at IS NULL AND c.deleted_at IS NULL LIMIT 1`;
    if (!active.length) return false;
  }
  try { await requireHostedWriteAccess(actor, { db }); return true; } catch { return false; }
}

export async function publicTaskSummaryEligibility(actor: TokenRecord, db: postgres.Sql = sql): Promise<boolean> {
  try {
    return await db.begin(async transaction => {
      const connection = transaction as unknown as postgres.Sql;
      // Local settings restore automatically on commit/rollback and bound
      // active auth/billing queries without changing the gateway's shared pool.
      await connection`SET LOCAL statement_timeout = '1000ms'`;
      await connection`SET LOCAL lock_timeout = '250ms'`;
      await connection`SET LOCAL idle_in_transaction_session_timeout = '3000ms'`;
      return eligibility(actor, connection);
    });
  } catch { return false; }
}

export class PublicTaskSummaries {
  private entries = new Map<string, Entry>();
  private events = new Map<string, string>();
  private pending = new Set<Promise<void>>();
  private now: () => number;
  private allowed: (actor: TokenRecord) => Promise<boolean>;
  private clientFor: () => ReflexClient;
  private capacity: number;
  private concurrency: number;
  constructor(deps: Dependencies = {}) {
    this.now = deps.now ?? Date.now; this.allowed = deps.allowed ?? publicTaskSummaryEligibility; this.clientFor = deps.clientFor ?? reflexClient;
    this.capacity = Math.min(512, Math.max(1, deps.capacity ?? 512)); this.concurrency = Math.min(8, Math.max(1, deps.concurrency ?? 8));
  }
  private remove(key: string) { const entry = this.entries.get(key); if (entry) this.events.delete(entry.event); this.entries.delete(key); }
  private prune() { for (const [key, entry] of this.entries) if (entry.expires <= this.now()) this.remove(key); }
  accept(actor: TokenRecord, report: TaskReport, fingerprint: string): void {
    const context = currentContext();
    if (!context || context.org.id !== actor.orgId || context.token.name !== actor.name || !actor.canWrite) return;
    const key = taskKey(actor, report), timestamp = Date.parse(report.recordedAt);
    // Idempotent ingestion can return an old receipt after newer reports were
    // accepted. A retry must not rewind or clear the current logical task.
    const current = this.entries.get(key);
    if (!Number.isFinite(timestamp) || (current && timestamp < current.recordedAt)) return;
    if (report.tool !== "agent.task" || report.status !== "running" || report.evidence !== "reported" || !HASH.test(fingerprint) ||
      !context.org.policies.jevProcessing || !Number.isFinite(timestamp) || timestamp > this.now() || this.now() - timestamp > TTL) { this.remove(key); return; }
    const signals = publicTaskSignals(report);
    if (!signals.length) { this.remove(key); return; }
    this.prune();
    const prior = this.entries.get(key), event = eventKey(actor.orgId, report.id);
    if (prior && JSON.stringify(prior.signals) === JSON.stringify(signals)) {
      this.events.delete(prior.event); prior.event = event; prior.fingerprint = fingerprint; prior.recordedAt = timestamp; this.events.set(event, key); return;
    }
    this.remove(key);
    if (this.pending.size >= this.concurrency) return;
    while (this.entries.size >= this.capacity) this.remove(this.entries.keys().next().value!);
    const entry: Entry = { event, fingerprint, signals, recordedAt: timestamp, expires: this.now() + TTL, value: null };
    this.entries.set(key, entry); this.events.set(event, key);
    const work = this.judge(key, entry, actor).catch(() => {}).finally(() => this.pending.delete(work));
    this.pending.add(work);
  }
  private async judge(key: string, entry: Entry, actor: TokenRecord) {
    const client = this.clientFor(); if (!client.available()) return;
    if (!await this.allowed(actor) || this.entries.get(key) !== entry) return;
    const input = publicTaskQuestions(entry.signals), signal = AbortSignal.timeout(PUBLIC_SUMMARY_DEADLINE_MS);
    // The transport receives the deadline, while this lease remains held until
    // evaluation/accounting actually settles. A hung provider cannot create
    // an unbounded chain of abandoned background work behind public fallbacks.
    const result = await client.evaluate({ ...input, task: "activity", operationKey: key, signal, maxAttempts: 1 });
    if (!result || signal.aborted || this.entries.get(key) !== entry || entry.expires <= this.now() || !await this.allowed(actor)) return;
    if (signal.aborted || this.entries.get(key) !== entry || entry.expires <= this.now()) return;
    const answers = validateAnswers(result.answers, input.questions);
    const topic = answers && choiceOf(answers, "topic", Math.max(0.75, config.reflex.minConfidence));
    if (!topic || !entry.signals.includes(topic as Topic) || !Object.hasOwn(TOPICS, topic)) return;
    const copy = TOPICS[topic as Topic];
    entry.value = { action: copy.action, description: copy.description, summarySource: "jev" };
  }
  forEvent(row: Record<string, unknown>, now: Date): PublicTaskSummary | null {
    const orgId = Number(row.org_id), id = typeof row.id === "string" ? row.id : "";
    if (row.public_context_allowed !== true || !Number.isSafeInteger(orgId) || orgId < 1 || !id || row.tool !== "agent.task" || row.status !== "running" || row.evidence !== "reported") return null;
    this.prune();
    const key = this.events.get(eventKey(orgId, id)), entry = key && this.entries.get(key);
    if (!entry || !entry.value || entry.fingerprint !== row.payload_fingerprint || entry.recordedAt !== new Date(row.recorded_at as string).getTime() || entry.expires <= now.getTime() || now.getTime() < entry.recordedAt || now.getTime() - entry.recordedAt > TTL) return null;
    return { ...entry.value };
  }
  /** Tests can await already queued work; public serving never calls this. */
  async settled() { await Promise.all([...this.pending]); }
}

export const publicTaskSummaries = new PublicTaskSummaries();
