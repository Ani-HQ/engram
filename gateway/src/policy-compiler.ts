import { randomBytes } from "node:crypto";
import type postgres from "postgres";
import { cleanConnectionLabel, normalizeSpheres, validateProfileSlug } from "./connection-scopes";
import { sql } from "./db";
import type { TokenRecord } from "./policies";
import { redactSecrets } from "./redact";

export type PolicyEffect = "allow" | "deny" | "require_approval";
export type PolicyOperation = "read" | "write";
export type SphereSensitivity = "restricted" | "standard" | "shared";

export interface PolicyRuleIR {
  version: 1;
  effect: PolicyEffect;
  subjects: string[];
  spheres: string[];
  operations: PolicyOperation[];
  topicPatterns: string[];
  excludeTerms: string[];
}

export interface PolicyToggleView {
  effect: PolicyEffect;
  subjects: string[];
  spheres: string[];
  read: boolean;
  write: boolean;
  topicPatterns: string[];
  excludeTerms: string[];
}

export interface WorkspaceSphereRecord {
  orgId: number;
  slug: string;
  label: string;
  sensitivity: SphereSensitivity;
  parentSlug: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface ScopingPolicyRecord {
  id: string;
  orgId: number;
  name: string;
  sourceNl: string | null;
  backTranslation: string;
  ir: PolicyRuleIR;
  toggles: PolicyToggleView;
  enabled: boolean;
  confirmedBy: string;
  createdAt: string;
  updatedAt: string;
}

export class PolicyCompilerError extends Error {
  constructor(message: string, public status = 400, public code = "invalid_policy") {
    super(message);
  }
}

const SPHERE_SLUG_RE = /^[a-z0-9][a-z0-9:_-]{0,47}$/;
const TOPIC_PATTERN_RE = /^[a-z0-9][a-z0-9/_*-]{0,47}$/;
const SUBJECT_RE = /^(?:all|group:(?:team|work|personal|agents|members)|(?:provider|profile|label):[a-z0-9][a-z0-9._-]{0,63}|agent:[a-z0-9][a-z0-9._:@-]{0,127})$/;

const FRIENDLY_SUBJECT_ALIASES: Record<string, string> = {
  "all": "all",
  "team": "group:team",
  "the-team": "group:team",
  "my-team": "group:team",
  "our-team": "group:team",
  "teammate": "group:team",
  "teammates": "group:team",
  "team-member": "group:team",
  "team-members": "group:team",
  "coworker": "group:team",
  "coworkers": "group:team",
  "colleague": "group:team",
  "colleagues": "group:team",
  "shared-agents": "group:team",
  "team-agents": "group:team",
  "everyone-else": "group:team",
  "work-agent": "group:work",
  "work-agents": "group:work",
  "business-agent": "group:work",
  "business-agents": "group:work",
  "company-agents": "group:work",
  "personal-agent": "group:personal",
  "personal-agents": "group:personal",
  "agents": "group:agents",
  "all-agents": "group:agents",
  "members": "group:members",
  "other-members": "group:members",
  "chatgpt": "provider:chatgpt",
  "openai": "provider:chatgpt",
  "chatgpt-dots": "provider:chatgpt",
  "claude": "provider:claude",
  "anthropic": "provider:claude",
  "claude-code": "provider:claude",
  "claude-desktop": "provider:claude",
  "gemini": "provider:gemini",
  "google": "provider:gemini",
  "grok": "provider:grok",
  "grok-bot": "provider:grok",
  "vs-code": "provider:vscode",
  "vscode": "provider:vscode",
  "copilot": "provider:vscode",
  "codex": "provider:codex",
  "cursor": "provider:cursor",
  "antigravity": "provider:antigravity",
  "windsurf": "provider:windsurf",
  "perplexity": "provider:perplexity",
  "openclaw": "provider:openclaw",
  "hermes": "provider:hermes",
};

function normalizeSubjectToken(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const profileMatch = /^(?:https?:\/\/[^/]+)?\/mcp\/p\/([a-z0-9][a-z0-9-]{0,31})$/.exec(trimmed);
  if (profileMatch) {
    const slug = validateProfileSlug(profileMatch[1]);
    return slug ? `profile:${slug}` : null;
  }
  const norm = trimmed.replace(/\s+/g, "-");
  if (SUBJECT_RE.test(norm)) return norm;
  if (FRIENDLY_SUBJECT_ALIASES[norm]) return FRIENDLY_SUBJECT_ALIASES[norm];
  if (/^[a-z0-9][a-z0-9._-]{1,63}$/.test(norm)) return `label:${norm}`;
  return null;
}

function normalizeSubjectList(input: unknown): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? input.split(",") : [];
  const out = new Set<string>();
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const normalized = normalizeSubjectToken(item);
    if (normalized) out.add(normalized);
    if (out.size >= 16) break;
  }
  if (!out.size || out.has("all")) return ["all"];
  return [...out].sort();
}

function normalizeOperations(input: unknown): PolicyOperation[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? [input] : [];
  const out = new Set<PolicyOperation>();
  for (const item of arr) {
    if (item === "read" || item === "write") out.add(item);
  }
  if (!out.size) return ["read", "write"];
  return (["read", "write"] as const).filter(op => out.has(op));
}

function normalizeTopicPatterns(input: unknown): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? input.split(",") : [];
  const out = new Set<string>();
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const norm = item.trim().toLowerCase().replace(/^\/+/, "");
    if (TOPIC_PATTERN_RE.test(norm)) out.add(norm);
    if (out.size >= 16) break;
  }
  return [...out].sort();
}

function normalizeExcludeTerms(input: unknown): string[] {
  const arr = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[,\s]+/) : [];
  const out = new Set<string>();
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const norm = item.trim().toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, "");
    if (norm.length >= 2 && norm.length <= 48) out.add(norm);
    if (out.size >= 24) break;
  }
  return [...out].sort();
}

function cleanEffect(value: unknown): PolicyEffect {
  if (value === "allow" || value === "deny" || value === "require_approval") return value;
  throw new PolicyCompilerError("effect must be allow, deny, or require_approval.");
}

export function normalizePolicyIr(raw: unknown): PolicyRuleIR {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PolicyCompilerError("Policy IR must be an object.");
  }
  const input = raw as Record<string, unknown>;
  return {
    version: 1,
    effect: cleanEffect(input.effect),
    subjects: normalizeSubjectList(input.subjects),
    spheres: normalizeSpheres(input.spheres).sort(),
    operations: normalizeOperations(input.operations),
    topicPatterns: normalizeTopicPatterns(input.topicPatterns),
    excludeTerms: normalizeExcludeTerms(input.excludeTerms),
  };
}

/** Lossless 1:1 conversion from UI toggles to canonical symbolic PolicyRuleIR. */
export function compilePolicyFromToggles(input: unknown): PolicyRuleIR {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PolicyCompilerError("Policy toggles must be an object.");
  }
  const raw = input as Record<string, unknown>;
  const operations: PolicyOperation[] = [];
  if (raw.read !== false) operations.push("read");
  if (raw.write !== false) operations.push("write");
  if (!operations.length) {
    throw new PolicyCompilerError("Select at least one operation (read or write).");
  }
  return {
    version: 1,
    effect: cleanEffect(raw.effect),
    subjects: normalizeSubjectList(raw.subjects),
    spheres: normalizeSpheres(raw.spheres).sort(),
    operations,
    topicPatterns: normalizeTopicPatterns(raw.topicPatterns),
    excludeTerms: normalizeExcludeTerms(raw.excludeTerms),
  };
}

/** Lossless 1:1 conversion from symbolic PolicyRuleIR back to toggle state. */
export function policyIrToToggles(ir: PolicyRuleIR): PolicyToggleView {
  return {
    effect: ir.effect,
    subjects: [...ir.subjects],
    spheres: [...ir.spheres],
    read: ir.operations.includes("read"),
    write: ir.operations.includes("write"),
    topicPatterns: [...ir.topicPatterns],
    excludeTerms: [...ir.excludeTerms],
  };
}

const POLICY_GRAMMAR_STOPWORDS = new Set([
  "only", "before", "after", "unless", "when", "while", "where", "whose", "whom", "what", "which", "that", "this",
  "these", "those", "my", "your", "our", "their", "its", "his", "her", "any", "every", "each", "some", "no", "not",
  "never", "ever", "always", "just", "from", "into", "onto", "upon", "with", "without", "within", "across", "about",
  "around", "between", "among", "during", "through", "against", "let", "lets", "allow", "allows", "allowing",
  "permit", "permits", "grant", "grants", "enable", "enables", "require", "requires", "need", "needs", "must",
  "should", "can", "could", "may", "might", "will", "would", "block", "blocks", "blocking", "forbid", "forbids",
  "deny", "denies", "prohibit", "prohibits", "disallow", "disallows", "prevent", "prevents", "hide", "hides",
  "hidden", "private", "secret", "keep", "keeps", "approve", "approval", "ask", "review", "quarantine", "confirm",
  "consent", "read", "reads", "reading", "recall", "recalls", "recalling", "search", "searches", "searching", "view",
  "views", "viewing", "see", "sees", "seeing", "access", "accesses", "accessing", "share", "shares", "sharing",
  "expose", "exposes", "exposing", "reveal", "reveals", "revealing", "leak", "leaks", "leaking", "disclose",
  "discloses", "disclosing", "show", "shows", "showing", "surface", "surfaces", "surfacing", "write", "writes",
  "writing", "save", "saves", "saving", "remember", "remembers", "remembering", "store", "stores", "storing",
  "record", "records", "recording", "log", "logs", "logging", "update", "updates", "updating", "edit", "edits",
  "editing", "modify", "modifies", "modifying", "put", "puts", "post", "posts", "posting", "publish", "publishes",
  "publishing", "send", "sends", "sending", "handoff", "handoffs", "agent", "agents", "assistant", "assistants",
  "bot", "bots", "connection", "connections", "connector", "connectors", "tool", "tools", "team", "teammate",
  "teammates", "coworker", "coworkers", "colleague", "colleagues", "member", "members", "everyone", "else", "other",
  "others", "all", "personal", "work", "business", "company", "corporate", "project", "projects", "shared",
  "general", "note", "notes", "memory", "memories", "page", "pages", "entry", "entries", "item", "items", "stuff",
  "thing", "things", "info", "information", "data", "detail", "details", "content", "contents", "context", "doc",
  "docs", "document", "documents", "file", "files", "plan", "plans", "list", "lists", "message", "messages", "chat",
  "chats", "topic", "topics", "folder", "folders", "sphere", "spheres", "compartment", "compartments", "chatgpt",
  "dots", "openai", "claude", "code", "desktop", "mobile", "anthropic", "gemini", "google", "grok", "codex", "cursor",
  "antigravity", "windsurf", "vscode", "copilot", "perplexity", "openclaw", "hermes", "and", "or", "nor", "but",
  "the", "for", "off", "out", "over", "under", "above", "below", "via", "per", "than", "then", "also", "first",
  "last", "new", "old", "same", "different", "explicit", "human", "user", "users", "owner", "owners", "anyone",
  "someone", "anything", "something", "everything", "nothing", "mcp", "dont", "don", "do",
  "mention", "mentions", "mentioning", "previous", "prior", "past", "former", "contexts",
  "jam", "jams", "discussion", "discussions", "discuss", "discusses", "discussing",
  "talk", "talks", "talking", "bring", "brings", "bringing", "channel", "channels", "public",
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DOMAIN_TOPIC_BUCKETS: Array<{ re: RegExp; pattern: string; words: string[] }> = [
  { re: /\b(?:health|medical|therapy|doctor|medication|medications|clinical)\b/, pattern: "health/*", words: ["health", "medical", "therapy", "doctor", "medication", "medications", "clinical"] },
  { re: /\b(?:finance|financial|bank|banking|salary|salaries|income|payroll|compensation)\b/, pattern: "finance/*", words: ["finance", "financial", "bank", "banking", "salary", "salaries", "income", "payroll", "compensation"] },
  { re: /\b(?:tax|taxes)\b/, pattern: "tax/*", words: ["tax", "taxes"] },
  { re: /\b(?:legal|contract|contracts|nda|lawsuit)\b/, pattern: "legal/*", words: ["legal", "contract", "contracts", "nda", "lawsuit"] },
  { re: /\b(?:deploy|deploys|deployment|deployments|production|infra|infrastructure)\b/, pattern: "deploy/*", words: ["deploy", "deploys", "deployment", "deployments", "production", "infra", "infrastructure"] },
  { re: /\b(?:client|clients|customer|customers)\b/, pattern: "clients/*", words: ["client", "clients", "customer", "customers"] },
  { re: /\b(?:travel|travels|traveling|travelling|flight|flights|itinerary|itineraries|vacation|vacations|trip|trips|hotel|hotels|passport|passports)\b/, pattern: "travel/*", words: ["travel", "travels", "traveling", "travelling", "flight", "flights", "itinerary", "itineraries", "vacation", "vacations", "trip", "trips", "hotel", "hotels", "passport", "passports"] },
  { re: /\b(?:family|kid|kids|children|spouse|parenting)\b/, pattern: "family/*", words: ["family", "kid", "kids", "children", "spouse", "parenting"] },
  { re: /\b(?:journal|journals|journaling|diary|diaries)\b/, pattern: "journal/*", words: ["journal", "journals", "journaling", "diary", "diaries"] },
  { re: /\b(?:credential|credentials|password|passwords|passkey|passkeys|apikey|apikeys)\b/, pattern: "secrets/*", words: ["credential", "credentials", "password", "passwords", "passkey", "passkeys", "apikey", "apikeys"] },
  { re: /\b(?:hiring|recruit|recruiting|recruitment|candidate|candidates|interview|interviews)\b/, pattern: "hiring/*", words: ["hiring", "recruit", "recruiting", "recruitment", "candidate", "candidates", "interview", "interviews"] },
  { re: /\b(?:roadmap|strategy)\b/, pattern: "roadmap/*", words: ["roadmap", "strategy"] },
  { re: /\b(?:pricing|discount|discounts|quote|quotes)\b/, pattern: "pricing/*", words: ["pricing", "discount", "discounts", "quote", "quotes"] },
  { re: /\b(?:calendar|schedule|meeting|meetings)\b/, pattern: "calendar/*", words: ["calendar", "schedule", "meeting", "meetings"] },
];

/**
 * Deterministic zero-AI natural-language policy compiler (ADR D4).
 * Always produces an inspectable PolicyRuleIR with 1:1 toggle parity and
 * mandatory plain-English back-translation before activation.
 */
export function compileNaturalLanguagePolicy(
  instructionRaw: string,
  options: { customSpheres?: readonly string[]; connectionLabels?: readonly string[] } = {},
): PolicyRuleIR {
  const instruction = redactSecrets(instructionRaw).trim();
  if (instruction.length < 4 || instruction.length > 600) {
    throw new PolicyCompilerError("Policy instruction must be 4–600 characters.");
  }
  const lower = instruction.toLowerCase();

  let effect: PolicyEffect = "allow";
  if (/\b(?:never|do\s+not|don't|dont|block|forbid|deny|prohibit|disallow|prevent|hide|keep\s+.+\s+(?:private|secret|hidden))\b/.test(lower)) {
    effect = "deny";
  } else if (/\b(?:approve|approval|ask\s+me|ask\s+first|review|quarantine|confirm|require\s+consent)\b/.test(lower)) {
    effect = "require_approval";
  }

  const excludeTerms = new Set<string>();
  const excMatch = /\b(?:except(?:\s+for)?|excluding|without|other\s+than)\b\s+([^.;!\n]+)/i.exec(lower);
  if (excMatch) {
    for (const token of excMatch[1].split(/[\s,]+/)) {
      const cleaned = token.trim().replace(/[^\p{L}\p{N}_-]/gu, "");
      if (cleaned.length >= 3 && !["and", "the", "for", "notes", "memory"].includes(cleaned)) {
        excludeTerms.add(cleaned);
      }
    }
  }
  const mainClause = excMatch ? lower.slice(0, excMatch.index) : lower;

  const subjects = new Set<string>();
  if (/\bbusiness\s+chatgpt\b/.test(mainClause)) subjects.add("label:business-chatgpt");
  else if (/\bpersonal\s+chatgpt\b/.test(mainClause)) subjects.add("label:personal-chatgpt");
  else if (/\b(?:chatgpt(?:\s+dots)?|openai)\b/.test(mainClause)) subjects.add("provider:chatgpt");

  if (/\bclaude\s+mobile\b/.test(mainClause)) subjects.add("label:claude-mobile");
  else if (/\b(?:claude(?:\s+code|\s+desktop)?|anthropic)\b/.test(mainClause)) subjects.add("provider:claude");

  if (/\bgrok(?:\s*bot)?\b/.test(mainClause)) subjects.add("provider:grok");
  if (/\b(?:gemini|google)\b/.test(mainClause)) subjects.add("provider:gemini");
  if (/\bcodex\b/.test(mainClause)) subjects.add("provider:codex");
  if (/\bcursor\b/.test(mainClause)) subjects.add("provider:cursor");
  if (/\bantigravity\b/.test(mainClause)) subjects.add("provider:antigravity");
  if (/\bwindsurf\b/.test(mainClause)) subjects.add("provider:windsurf");
  if (/\b(?:vs\s*code|vscode|copilot)\b/.test(mainClause)) subjects.add("provider:vscode");
  if (/\bperplexity\b/.test(mainClause)) subjects.add("provider:perplexity");
  if (/\bopenclaw\b/.test(mainClause)) subjects.add("provider:openclaw");
  if (/\bhermes\b/.test(mainClause)) subjects.add("provider:hermes");

  for (const match of mainClause.matchAll(/\/mcp\/p\/([a-z0-9][a-z0-9-]{0,31})\b/g)) {
    const slug = validateProfileSlug(match[1]);
    if (slug) subjects.add(`profile:${slug}`);
  }

  if (/\b(?:(?:with|to|from|for|by)\s+(?:the\s+|my\s+|our\s+)?team|the\s+team|my\s+team|our\s+team|team\s+members?|teammates?|coworkers?|colleagues?|everyone\s+else|other\s+members?|shared\s+(?:agents?|contexts?|channels?|chats?)|public\s+contexts?|team\s+agents?)\b/.test(mainClause)) {
    subjects.add("group:team");
  }
  if (/\b(?:work|business|company)\s+(?:agents?|assistants?|bots?|connections?|connectors?|tools?)\b/.test(mainClause)) {
    subjects.add("group:work");
  }
  if (/\bpersonal\s+(?:agents?|assistants?|bots?|connections?|connectors?)\b/.test(mainClause)) {
    subjects.add("group:personal");
  }
  for (const rawLabel of options.connectionLabels ?? []) {
    const phrase = rawLabel.trim().toLowerCase();
    if (phrase.length < 3) continue;
    const norm = phrase.replace(/\s+/g, "-");
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(norm)) continue;
    if (new RegExp(`(^|[^a-z0-9])${escapeRegex(phrase)}(?=$|[^a-z0-9])`).test(mainClause)) {
      subjects.add(`label:${norm}`);
    }
  }

  const sphereScan = mainClause
    .replace(/\b(?:business|personal)\s+chatgpt\b/g, " ")
    .replace(/\bclaude\s+(?:mobile|code|desktop)\b/g, " ")
    .replace(/\b(?:work|business|company|personal|team|shared)\s+(?:agents?|assistants?|bots?|connections?|connectors?|tools?)\b/g, " ")
    .replace(/\b(?:shared\s+(?:contexts?|channels?|chats?)|public\s+contexts?)\b/g, " ")
    .replace(/\b(?:with|to|from|for|by)\s+(?:the\s+|my\s+|our\s+)?(?:team|team\s+members?|teammates?|coworkers?|colleagues?|everyone\s+else|other\s+members?)\b/g, " ");

  const spheres = new Set<string>();
  if (/\bpersonal\b|\bprivate\b/.test(sphereScan)) spheres.add("personal");
  if (/\bwork\b|\bbusiness\b|\bcompany\b|\bcorporate\b/.test(sphereScan)) spheres.add("work");
  if (/\bprojects?\b/.test(sphereScan)) spheres.add("projects");
  if (/\bclients\b/.test(sphereScan)) spheres.add("clients");
  for (const match of sphereScan.matchAll(/\bproject:([a-z0-9][a-z0-9-]{0,31})\b/g)) {
    spheres.add(`project:${match[1]}`);
  }
  for (const match of sphereScan.matchAll(/\bclient:([a-z0-9][a-z0-9-]{0,31})\b/g)) {
    spheres.add(`client:${match[1]}`);
  }
  const customSphereSlugs = new Set<string>();
  for (const custom of options.customSpheres ?? []) {
    const slug = custom.trim().toLowerCase();
    if (!slug || !SPHERE_SLUG_RE.test(slug) || ["personal", "work", "projects", "clients", "all"].includes(slug)) continue;
    if (new RegExp(`(^|[^a-z0-9])${escapeRegex(slug)}(?=$|[^a-z0-9])`).test(sphereScan)) {
      spheres.add(slug);
      customSphereSlugs.add(slug);
    }
  }

  const operations = new Set<PolicyOperation>();
  if (/\b(?:reads?|reading|recalls?|recalling|search(?:es|ing)?|views?|viewing|sees?|seeing|access(?:es|ing)?|shares?|sharing|exposes?|exposing|reveals?|revealing|leaks?|leaking|discloses?|disclosing|shows?|showing|surfaces?|surfacing|mentions?|mentioning|bring\s+up|talk\s+about|discuss(?:es|ing)?|hide|hidden|keep\s+.+\s+(?:private|secret))\b/.test(mainClause)) {
    operations.add("read");
  }
  if (/\b(?:writes?|writing|saves?|saving|remembers?|remembering|stores?|storing|records?|recording|logs?|logging|updates?|updating|edits?|editing|modif(?:y|ies|ying)|puts?|posts?|posting|publish(?:es|ing)?|sends?|sending|handoffs?)\b/.test(mainClause)) {
    operations.add("write");
  }
  if (!operations.size) {
    operations.add("read");
    operations.add("write");
  }

  const topicPatterns = new Set<string>();
  const coveredBucketWords = new Set<string>();
  const topicText = sphereScan.replace(/\/mcp\/p\/[a-z0-9-]+/g, " ").replace(/\b(?:project|client):[a-z0-9-]+/g, " ");
  for (const match of topicText.matchAll(/\b([a-z0-9][a-z0-9_-]{0,24}\/[a-z0-9_*-]{1,24})\b/g)) {
    const candidate = match[1].toLowerCase();
    if (TOPIC_PATTERN_RE.test(candidate)) topicPatterns.add(candidate);
  }
  for (const bucket of DOMAIN_TOPIC_BUCKETS) {
    if (bucket.re.test(topicText)) {
      topicPatterns.add(bucket.pattern);
      for (const word of bucket.words) coveredBucketWords.add(word);
    }
  }
  const bareTopicSource = topicText.replace(/\b[a-z0-9][a-z0-9_-]{0,24}\/[a-z0-9_*-]{1,24}\b/g, " ");
  for (const token of bareTopicSource.matchAll(/\b([a-z][a-z0-9-]{2,30})\b/g)) {
    const word = token[1];
    if (topicPatterns.size >= 8) break;
    if (POLICY_GRAMMAR_STOPWORDS.has(word) || coveredBucketWords.has(word) || customSphereSlugs.has(word)) continue;
    const candidate = `${word}/*`;
    if (TOPIC_PATTERN_RE.test(candidate)) topicPatterns.add(candidate);
  }

  return {
    version: 1,
    effect,
    subjects: subjects.size ? [...subjects].sort() : ["all"],
    spheres: spheres.size ? [...spheres].sort() : ["all"],
    operations: ["read", "write"].filter(op => operations.has(op as PolicyOperation)) as PolicyOperation[],
    topicPatterns: [...topicPatterns].sort(),
    excludeTerms: [...excludeTerms].sort(),
  };
}

/** Deterministic plain-English back-translation used as confirmation proof. */
export function backTranslatePolicy(ir: PolicyRuleIR): string {
  const effectVerb = ir.effect === "deny"
    ? "Deny"
    : ir.effect === "require_approval"
      ? "Require explicit human approval for"
      : "Allow";
  const ops = ir.operations.length === 2 ? "read and write" : ir.operations[0] ?? "read and write";
  const sphereList = ir.spheres.join(", ");
  const topicClause = ir.topicPatterns.length ? ` matching topics [${ir.topicPatterns.join(", ")}]` : "";
  const subjectClause = ir.subjects.join(", ");
  const excludeClause = ir.excludeTerms.length ? ` excluding [${ir.excludeTerms.join(", ")}]` : "";
  return `${effectVerb} ${ops} access to spheres [${sphereList}]${topicClause} for [${subjectClause}]${excludeClause}.`;
}

const KNOWN_PROVIDERS: Array<[string, string[]]> = [
  ["chatgpt", ["chatgpt", "openai"]],
  ["openai", ["chatgpt", "openai"]],
  ["claude", ["claude", "anthropic"]],
  ["anthropic", ["claude", "anthropic"]],
  ["gemini", ["gemini", "google"]],
  ["google", ["gemini", "google"]],
  ["grok", ["grok"]],
  ["codex", ["codex"]],
  ["cursor", ["cursor"]],
  ["antigravity", ["antigravity"]],
  ["windsurf", ["windsurf"]],
  ["vscode", ["vscode"]],
  ["perplexity", ["perplexity"]],
  ["openclaw", ["openclaw"]],
  ["hermes", ["hermes"]],
];

function actorSubjectCandidates(actor: TokenRecord): Set<string> {
  const out = new Set<string>(["all", `agent:${actor.name.toLowerCase()}`]);
  if (actor.profile) out.add(`profile:${actor.profile.toLowerCase()}`);
  for (const rawLabel of [actor.connectionLabel, actor.source?.label, actor.name]) {
    if (!rawLabel) continue;
    const normLabel = rawLabel.trim().toLowerCase().replace(/\s+/g, "-");
    if (normLabel) out.add(`label:${normLabel}`);
    for (const [needle, aliases] of KNOWN_PROVIDERS) {
      if (normLabel.includes(needle)) {
        for (const alias of aliases) out.add(`provider:${alias}`);
      }
    }
  }
  const harness = actor.source?.harness?.toLowerCase();
  if (harness) {
    out.add(`provider:${harness}`);
    for (const [needle, aliases] of KNOWN_PROVIDERS) {
      if (harness.includes(needle)) {
        for (const alias of aliases) out.add(`provider:${alias}`);
      }
    }
  }
  if (actor.kind !== "session") out.add("group:agents");
  if (actor.role === "member") {
    out.add("group:members");
    out.add("group:team");
  }
  if (actor.homeOrgId !== undefined && actor.homeOrgId !== actor.orgId) {
    out.add("group:team");
  }
  const profile = (actor.profile ?? "").toLowerCase();
  const labelText = [actor.connectionLabel, actor.source?.label, actor.name].filter(Boolean).join(" ").toLowerCase();
  const spheres = (actor.spheres ?? []).map(s => s.toLowerCase());
  const isPersonalScoped = profile === "personal"
    || /\bpersonal\b/.test(labelText)
    || (spheres.length > 0 && !spheres.includes("all") && spheres.every(s => s === "personal"));
  const isWorkOrTeamScoped = /^(?:work|team|business|shared)(?:[-_]|$)/.test(profile)
    || /\b(?:team|work|business|shared)\b/.test(labelText)
    || (spheres.length > 0 && !spheres.includes("all") && !spheres.includes("personal"));
  if (isPersonalScoped) out.add("group:personal");
  if (isWorkOrTeamScoped) {
    out.add("group:work");
    out.add("group:team");
  }
  return out;
}

function topicMatchesPattern(slug: string, pattern: string): boolean {
  const normSlug = slug.trim().toLowerCase().replace(/^\/+/, "");
  const normPat = pattern.trim().toLowerCase();
  const bucket = DOMAIN_TOPIC_BUCKETS.find(b => b.pattern === normPat);
  if (bucket && bucket.words.some(w => new RegExp(`(^|[/_-])${escapeRegex(w)}(?=[/_-]|$)`).test(normSlug))) {
    return true;
  }
  if (normPat.endsWith("/*")) {
    const stem = normPat.slice(0, -2);
    return normSlug === stem || normSlug.startsWith(`${stem}/`) || normSlug.includes(`/${stem}`)
      || new RegExp(`(^|[/_-])${escapeRegex(stem)}(?=[/_-]|$|[a-z0-9]*s$)`).test(normSlug);
  }
  if (normPat.endsWith("*")) {
    const stem = normPat.slice(0, -1);
    return normSlug.startsWith(stem) || normSlug.includes(stem);
  }
  return normSlug === normPat || normSlug.includes(normPat);
}

function textMatchesTopicPattern(textLower: string, pattern: string): boolean {
  if (!textLower) return false;
  const normPat = pattern.trim().toLowerCase();
  const bucket = DOMAIN_TOPIC_BUCKETS.find(b => b.pattern === normPat);
  if (bucket && bucket.re.test(textLower)) return true;
  const stem = normPat.replace(/\/?\*+$/, "");
  if (!stem) return false;
  return new RegExp(`(^|[^a-z0-9])${escapeRegex(stem)}`).test(textLower);
}

export function evaluatePolicyRules(
  rules: readonly ScopingPolicyRecord[],
  ctx: {
    actor: TokenRecord;
    sphere: string;
    slug?: string | null;
    text?: string | null;
    operation: PolicyOperation;
  },
): { verdict: PolicyEffect | "abstain"; matchedRuleId?: string } {
  const actorSubjects = actorSubjectCandidates(ctx.actor);
  const sphereLower = ctx.sphere.trim().toLowerCase();
  const textLower = (ctx.text ?? "").toLowerCase();
  const slugLower = (ctx.slug ?? "").toLowerCase();

  let best: { priority: number; verdict: PolicyEffect; id: string } | null = null;

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const { ir } = rule;
    if (!ir.operations.includes(ctx.operation)) continue;
    if (!ir.subjects.includes("all") && !ir.subjects.some(s => actorSubjects.has(s))) continue;
    const hasSpecificSphere = !ir.spheres.includes("all");
    const hasTopicPattern = ir.topicPatterns.length > 0;
    const matchedSphere = !hasSpecificSphere
      || ir.spheres.includes(sphereLower)
      || (sphereLower.startsWith("client:") && ir.spheres.includes("clients"))
      || (sphereLower.startsWith("project:") && ir.spheres.includes("projects"))
      || (hasTopicPattern && sphereLower === "general" && ir.spheres.includes("personal"));
    const matchedTopic = hasTopicPattern && ir.topicPatterns.some(pat =>
      (slugLower && topicMatchesPattern(slugLower, pat))
      || (textLower && textMatchesTopicPattern(textLower, pat)));

    if (!matchedSphere) continue;
    if (hasTopicPattern && !matchedTopic) continue;

    if (ir.excludeTerms.some(term => textLower.includes(term) || slugLower.includes(term))) {
      continue;
    }

    const priority = ir.effect === "deny" ? 3 : ir.effect === "require_approval" ? 2 : 1;
    if (!best || priority > best.priority) {
      best = { priority, verdict: ir.effect, id: rule.id };
    }
  }

  return best ? { verdict: best.verdict, matchedRuleId: best.id } : { verdict: "abstain" };
}

function mapSphereRow(row: any): WorkspaceSphereRecord {
  return {
    orgId: Number(row.org_id),
    slug: String(row.slug),
    label: String(row.label),
    sensitivity: row.sensitivity,
    parentSlug: row.parent_slug ? String(row.parent_slug) : null,
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function mapPolicyRow(row: any): ScopingPolicyRecord {
  const ir = normalizePolicyIr(row.ir);
  return {
    id: String(row.id),
    orgId: Number(row.org_id),
    name: String(row.name),
    sourceNl: row.source_nl ? String(row.source_nl) : null,
    backTranslation: String(row.back_translation),
    ir,
    toggles: policyIrToToggles(ir),
    enabled: row.enabled === true,
    confirmedBy: String(row.confirmed_by),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function listWorkspaceSpheres(orgId: number, db: postgres.Sql = sql): Promise<WorkspaceSphereRecord[]> {
  const defaults: WorkspaceSphereRecord[] = [
    { orgId, slug: "personal", label: "Personal", sensitivity: "restricted", parentSlug: null, createdBy: null, createdAt: new Date(0).toISOString() },
    { orgId, slug: "work", label: "Work", sensitivity: "standard", parentSlug: null, createdBy: null, createdAt: new Date(0).toISOString() },
    { orgId, slug: "projects", label: "Projects", sensitivity: "shared", parentSlug: null, createdBy: null, createdAt: new Date(0).toISOString() },
    { orgId, slug: "clients", label: "Clients", sensitivity: "restricted", parentSlug: null, createdBy: null, createdAt: new Date(0).toISOString() },
  ];
  try {
    const rows = await db`SELECT * FROM workspace_spheres WHERE org_id = ${orgId} ORDER BY slug ASC LIMIT 100`;
    const custom = rows.map(mapSphereRow);
    const seen = new Set(custom.map(s => s.slug));
    return [...custom, ...defaults.filter(d => !seen.has(d.slug))];
  } catch {
    return defaults;
  }
}

export async function upsertWorkspaceSphere(
  orgId: number,
  input: { slug: unknown; label: unknown; sensitivity?: unknown; parentSlug?: unknown },
  createdBy: string,
  db: postgres.Sql = sql,
): Promise<WorkspaceSphereRecord> {
  const slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
  if (!SPHERE_SLUG_RE.test(slug)) {
    throw new PolicyCompilerError("Sphere slug must be 1–48 lowercase letters, numbers, colons, underscores, or hyphens.");
  }
  const label = cleanConnectionLabel(input.label) ?? slug;
  const sensitivity: SphereSensitivity = input.sensitivity === "restricted" || input.sensitivity === "shared" ? input.sensitivity : "standard";
  const parentSlug = typeof input.parentSlug === "string" && SPHERE_SLUG_RE.test(input.parentSlug.trim().toLowerCase())
    ? input.parentSlug.trim().toLowerCase()
    : null;
  const [row] = await db`
    INSERT INTO workspace_spheres (org_id, slug, label, sensitivity, parent_slug, created_by)
    VALUES (${orgId}, ${slug}, ${label}, ${sensitivity}, ${parentSlug}, ${createdBy})
    ON CONFLICT (org_id, slug) DO UPDATE SET
      label = EXCLUDED.label,
      sensitivity = EXCLUDED.sensitivity,
      parent_slug = EXCLUDED.parent_slug
    RETURNING *`;
  return mapSphereRow(row);
}

export async function listScopingPolicies(orgId: number, db: postgres.Sql = sql): Promise<ScopingPolicyRecord[]> {
  try {
    const rows = await db`SELECT * FROM scoping_policies WHERE org_id = ${orgId} ORDER BY created_at DESC LIMIT 100`;
    return rows.map(mapPolicyRow);
  } catch {
    return [];
  }
}

export async function saveConfirmedScopingPolicy(
  orgId: number,
  input: {
    name?: unknown;
    sourceNl?: unknown;
    ir?: unknown;
    toggles?: unknown;
    backTranslation?: unknown;
    confirmed?: unknown;
    enabled?: unknown;
  },
  confirmedBy: string,
  db: postgres.Sql = sql,
): Promise<ScopingPolicyRecord> {
  if (input.confirmed !== true) {
    throw new PolicyCompilerError("Explicit confirmation of the plain-English back-translation is required before activating a scoping policy.");
  }
  const ir = input.toggles ? compilePolicyFromToggles(input.toggles) : normalizePolicyIr(input.ir);
  const expectedBack = backTranslatePolicy(ir);
  if (typeof input.backTranslation !== "string" || input.backTranslation.trim() !== expectedBack) {
    throw new PolicyCompilerError("backTranslation does not match the compiled policy rule. Re-compile and confirm before saving.");
  }
  const name = cleanConnectionLabel(input.name) ?? expectedBack.slice(0, 60);
  const sourceNl = typeof input.sourceNl === "string" && input.sourceNl.trim() ? redactSecrets(input.sourceNl.trim()).slice(0, 600) : null;
  const enabled = input.enabled !== false;
  const id = `spol_${randomBytes(12).toString("base64url")}`;
  const [row] = await db`
    INSERT INTO scoping_policies (id, org_id, name, source_nl, back_translation, ir, enabled, confirmed_by)
    VALUES (${id}, ${orgId}, ${name}, ${sourceNl}, ${expectedBack}, ${db.json(ir as unknown as postgres.JSONValue)}, ${enabled}, ${confirmedBy})
    RETURNING *`;
  return mapPolicyRow(row);
}

export async function setScopingPolicyEnabled(
  orgId: number,
  policyId: string,
  enabled: boolean,
  db: postgres.Sql = sql,
): Promise<ScopingPolicyRecord | null> {
  const rows = await db`
    UPDATE scoping_policies SET enabled = ${enabled}, updated_at = now()
    WHERE org_id = ${orgId} AND id = ${policyId}
    RETURNING *`;
  return rows[0] ? mapPolicyRow(rows[0]) : null;
}

export async function deleteScopingPolicy(orgId: number, policyId: string, db: postgres.Sql = sql): Promise<boolean> {
  const rows = await db`DELETE FROM scoping_policies WHERE org_id = ${orgId} AND id = ${policyId} RETURNING id`;
  return rows.length > 0;
}
