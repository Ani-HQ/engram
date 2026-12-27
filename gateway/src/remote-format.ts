import { createHash } from "node:crypto";
import { currentOrg } from "./context";
import { jevAllowed } from "./privacy";
import { redactSecrets } from "./redact";
import { reflexClient } from "./reflex/client";
import type { ReflexClient, ReflexQuestion } from "./reflex/types";

export type MessageLayoutKind =
  | "status_report"
  | "decision_needed"
  | "action_checklist"
  | "code_review"
  | "investigation"
  | "plain";

export type MessagePresentationTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface MessagePresentation {
  source: "jev" | "heuristic";
  model?: string;
  layout: MessageLayoutKind;
  label: string;
  tone: MessagePresentationTone;
  needsUserAction: boolean;
  confidence?: number;
}

const LAYOUT_LABELS: Record<MessageLayoutKind, string> = {
  status_report: "Status report",
  decision_needed: "Decision needed",
  action_checklist: "Checklist",
  code_review: "Code review",
  investigation: "Investigation",
  plain: "",
};

const VALID_LAYOUTS = new Set<MessageLayoutKind>([
  "status_report",
  "decision_needed",
  "action_checklist",
  "code_review",
  "investigation",
  "plain",
]);

const VALID_TONES = new Set<MessagePresentationTone>([
  "neutral",
  "accent",
  "success",
  "warning",
  "danger",
]);

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 256;
const MAX_EXCERPT_CHARS = 2400;

interface CacheEntry {
  value: MessagePresentation;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

export function clearMessageFormatCache(): void {
  cache.clear();
}

function cacheGet(key: string, now: number): MessagePresentation | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (now >= hit.expiresAt) {
    cache.delete(key);
    return null;
  }
  // Refresh LRU order
  cache.delete(key);
  cache.set(key, hit);
  return hit.value;
}

function cacheSet(key: string, value: MessagePresentation, now: number): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { value, expiresAt: now + CACHE_TTL_MS });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function extractStructuralSignals(text: string) {
  const lines = text.split("\n");
  const hasHeadings = lines.some(l => /^#{1,4}\s+/.test(l.trim()));
  const hasDiff = text.includes("diff --git ") || /^```(?:diff|patch)\b/m.test(text);
  const hasCodeFence = /```/.test(text);
  const hasTable = lines.some(l => /^\|.+\|$/.test(l.trim()) && l.includes("|"));
  const checklistCount = lines.filter(l => /^[-*+]\s+\[[ xX]\]\s+/.test(l.trim())).length;
  const kvBulletCount = lines.filter(l => /^[-*+]\s+\*\*[^*\n]{1,64}:?\*\*:?\s+/.test(l.trim())).length;
  const endsWithQuestion = /\?\s*$/.test(text.trim());
  return {
    lineCount: lines.length,
    charCount: text.length,
    hasHeadings,
    hasDiff,
    hasCodeFence,
    hasTable,
    checklistCount,
    kvBulletCount,
    endsWithQuestion,
  };
}

/** Fast 0ms deterministic classifier used immediately and as fallback when Jev is unavailable or disabled. */
export function heuristicClassifyMessage(text: string): MessagePresentation {
  const trimmed = String(text ?? "").trim();
  const signals = extractStructuralSignals(trimmed);
  const lower = trimmed.toLowerCase();

  let layout: MessageLayoutKind = "plain";
  let tone: MessagePresentationTone = "neutral";
  let needsUserAction = false;

  if (signals.hasDiff) {
    layout = "code_review";
    tone = "accent";
  } else if (signals.checklistCount >= 2) {
    layout = "action_checklist";
    tone = "accent";
    needsUserAction = /\[\s\]/.test(trimmed);
  } else if (
    signals.endsWithQuestion
    && /(?:want me to|should i|which option|do you want|confirm|approve|proceed|choose)/.test(lower)
  ) {
    layout = "decision_needed";
    tone = "warning";
    needsUserAction = true;
  } else if (
    signals.kvBulletCount >= 2
    && /(?:verification|deploy|status|tests?|passed|failed|installed|build|release)/.test(lower)
  ) {
    layout = "status_report";
    if (/(?:\bfailed\b|\berror\b|\bblocked\b)/.test(lower)) tone = "danger";
    else if (/(?:\bpending\b|\bneeds\b|\bwarning\b|\bauth login\b)/.test(lower)) {
      tone = "warning";
      needsUserAction = /(?:gcloud auth|needs a|confirm|approve|pair your browser)/.test(lower);
    } else if (/(?:\bpassed\b|\bok\b|\binstalled\b|\bdeployed\b|\bhealthy\b)/.test(lower)) {
      tone = "success";
    }
  } else if (/(?:root cause|investigat|traced|stack trace|found why|reproduc)/.test(lower) && signals.charCount >= 180) {
    layout = "investigation";
    tone = "neutral";
  }

  return {
    source: "heuristic",
    layout,
    label: LAYOUT_LABELS[layout],
    tone,
    needsUserAction,
  };
}

const STRUCTURE_QUESTIONS: Record<string, ReflexQuestion> = {
  layout: {
    type: "choice",
    instructions: "Classify the primary structure of this coding-agent message so the UI can pick the best visual header.",
    criteria: {
      status_report: "Summarizes verification, build, test, or deploy results across components.",
      decision_needed: "Asks the user to choose, confirm, approve, or unblock a next step.",
      action_checklist: "Presents a sequence of remaining tasks or completed/pending checklist items.",
      code_review: "Focuses on code changes, diffs, patches, or refactoring details.",
      investigation: "Explains a bug diagnosis, root cause analysis, or debugging findings.",
      plain: "Ordinary short reply or conversational text with no special visual card frame needed.",
    },
  },
  tone: {
    type: "choice",
    instructions: "Pick the truthful status tone conveyed by the message.",
    criteria: {
      success: "All reported checks passed or the task completed cleanly without blockers.",
      warning: "Partial completion, pending manual step, caution, or decision waiting on the user.",
      danger: "Failures, errors, broken state, or hard blocker reported.",
      accent: "Informational code review, plan, or structured breakdown.",
      neutral: "Routine update or explanation with no strong status signal.",
    },
  },
  needsUserAction: {
    type: "noul",
    instructions: "Does the message explicitly ask the user to answer, approve, sign in, unlock, or perform a manual step?",
    criteria: {
      true: "Explicit user input, decision, or manual action is requested.",
      false: "Purely informational update; no user action requested.",
    },
  },
};

export async function classifyRemoteMessage(
  input: { text: string; runtime?: string },
  deps: { client?: ReflexClient; orgId?: string | number; now?: () => number; bypassCache?: boolean } = {},
): Promise<MessagePresentation> {
  const raw = String(input.text ?? "").trim();
  const heuristic = heuristicClassifyMessage(raw);
  const now = (deps.now ?? Date.now)();
  const signals = extractStructuralSignals(raw);

  // Skip external calls for trivial messages where no framing header adds value.
  if (signals.charCount < 120 && signals.lineCount < 2) return heuristic;

  const redactedExcerpt = redactSecrets(raw).slice(0, MAX_EXCERPT_CHARS);
  const org = currentOrg();
  const orgKey = String(deps.orgId ?? org?.id ?? "local");
  const digest = createHash("sha256").update(redactedExcerpt).digest("hex");
  const cacheKey = `${orgKey}:${digest}`;

  if (!deps.bypassCache) {
    const cached = cacheGet(cacheKey, now);
    if (cached) return cached;
  }

  // Strictly enforce org-level Jev consent unless an isolated mock client was injected without an org.
  if (org && !jevAllowed(org)) return heuristic;
  const client = deps.client ?? reflexClient();
  if (!client.available()) return heuristic;

  try {
    const result = await client.evaluate({
      task: "classify",
      operationKey: `remote-format:${digest.slice(0, 24)}`,
      state: {
        runtime: typeof input.runtime === "string" ? input.runtime.slice(0, 64) : undefined,
        excerpt: redactedExcerpt,
        structuralSignals: signals,
      },
      questions: STRUCTURE_QUESTIONS,
      maxAttempts: 1,
    });
    if (!result) return heuristic;

    const layoutAnswer = result.answers.layout;
    const toneAnswer = result.answers.tone;
    const actionAnswer = result.answers.needsUserAction;

    const layout: MessageLayoutKind =
      layoutAnswer?.type === "choice" && VALID_LAYOUTS.has(layoutAnswer.choice as MessageLayoutKind)
        ? (layoutAnswer.choice as MessageLayoutKind)
        : heuristic.layout;
    const tone: MessagePresentationTone =
      toneAnswer?.type === "choice" && VALID_TONES.has(toneAnswer.choice as MessagePresentationTone)
        ? (toneAnswer.choice as MessagePresentationTone)
        : heuristic.tone;
    const needsUserAction =
      actionAnswer?.type === "noul"
        ? actionAnswer.noul >= 0.6
        : heuristic.needsUserAction;
    const confidence =
      layoutAnswer?.type === "choice" && typeof layoutAnswer.confidence === "number"
        ? layoutAnswer.confidence
        : undefined;

    const presentation: MessagePresentation = {
      source: "jev",
      model: result.model,
      layout,
      label: LAYOUT_LABELS[layout],
      tone,
      needsUserAction,
      confidence,
    };
    cacheSet(cacheKey, presentation, now);
    return presentation;
  } catch {
    return heuristic;
  }
}
