import { createHmac } from "node:crypto";
import type postgres from "postgres";
import { resourceService, RESOURCE_SERVICES } from "../../web/resource-model.js";
import { canonicalAgentProduct } from "../../web/agent-product.js";
import { publicTaskSummaries } from "./public-task-summary";

export interface PublicActivityEvent {
  id: string;
  agent: { product: string; label: string };
  service: string;
  action: string;
  /** Fixed operation context, never a summary or other source-written text. */
  description: string;
  /** Jev chose a supported generic context; public prose remains fixed copy. */
  summarySource?: "jev";
  status: "running" | "completed" | "failed" | "stale";
  evidence: "observed" | "reported";
  updatedAt: string;
}

export const PRODUCTS: Record<string, string> = {
  codex: "Codex", "claude-code": "Claude Code", claude: "Claude", cursor: "Cursor", chatgpt: "ChatGPT",
  "grok-bot": "Grok Bot", grok: "Grok", "gemini-cli": "Gemini CLI", antigravity: "Antigravity", opencode: "OpenCode", cline: "Cline",
  windsurf: "Windsurf", aider: "Aider", goose: "Goose", amp: "Amp", "github-copilot": "GitHub Copilot",
  openclaw: "OpenClaw", hermes: "Hermes", devin: "Devin", vscode: "Visual Studio Code", other: "Agent",
};
const SERVICES = new Set(RESOURCE_SERVICES);
const ACTIONS: Record<string, string> = {
  github: "GitHub activity", gitlab: "GitLab activity", googledrive: "Google Drive activity",
  googledocs: "Google Docs activity", googlesheets: "Google Sheets activity", figma: "Figma activity",
  slack: "Slack activity", notion: "Notion activity", linear: "Linear activity", gmail: "Gmail activity",
  googlecalendar: "Google Calendar activity", microsoftoutlook: "Outlook activity", dropbox: "Dropbox activity",
  postgresql: "PostgreSQL activity", supabase: "Supabase activity", vercel: "Vercel activity",
  git: "Git activity", code: "Code activity", cloud: "Cloud activity", data: "Data activity", browser: "Browser activity",
  calendar: "Calendar activity", email: "Email activity", memory: "Memory activity", files: "File activity", tasks: "Task activity", other: "Agent activity",
};
const MEMORY_TOOLS = new Set(["search", "get_page", "list_pages", "put_page", "remember", "recall", "add_tag", "add_link", "add_timeline_entry"]);
type Operation = { category: string; running: string; completed: string; failed: string; description?: string };
const OPERATIONS = new Map<string, Operation>();
function operation(namespaces: string[], names: string[], category: string, running: string, completed: string, failed: string, description?: string) {
  const template = { category, running, completed, failed, description };
  for (const namespace of namespaces) for (const name of names) OPERATIONS.set(`${namespace}.${name}`, template);
}
operation(["memory", "engram", ""], ["search"], "memory", "Searching memory", "Searched memory", "Attempted to search memory", "A search for saved context. Search terms and results are private.");
operation(["memory", "engram", ""], ["recall"], "memory", "Recalling saved context", "Recalled saved context", "Attempted to recall saved context", "A lookup of relevant saved context. The query and returned memories are private.");
operation(["memory", "engram", ""], ["get_page"], "memory", "Reading a memory page", "Read a memory page", "Attempted to read a memory page", "A saved memory page. Its title and contents are private.");
operation(["memory", "engram", ""], ["list_pages"], "memory", "Listing memory pages", "Listed memory pages", "Attempted to list memory pages", "A list of saved memory pages. Page titles and contents are private.");
operation(["memory", "engram", ""], ["remember"], "memory", "Saving a decision or note", "Saved a decision or note", "Attempted to save a decision or note", "A decision, correction or note for future work. Its contents are private.");
operation(["memory", "engram", ""], ["put_page"], "memory", "Updating a memory page", "Updated a memory page", "Attempted to update a memory page", "A memory page update. Its title and contents are private.");
operation(["memory", "engram", ""], ["add_tag"], "memory", "Tagging a memory page", "Tagged a memory page", "Attempted to tag a memory page", "Organization of saved context with a tag. The tag and page are private.");
operation(["memory", "engram", ""], ["add_link"], "memory", "Linking memory pages", "Linked memory pages", "Attempted to link memory pages", "A relationship between saved memory pages. The pages and link details are private.");
operation(["memory", "engram", ""], ["add_timeline_entry"], "memory", "Adding a timeline entry", "Added a timeline entry", "Attempted to add a timeline entry", "A dated entry on a memory page. Its contents are private.");
operation(["agent"], ["task"], "tasks", "Working on a task", "Completed a task", "Task needs attention", "A task status update. Its title, steps and results are private.");
operation(["memory", "engram", ""], ["checkpoint_task"], "tasks", "Saving a task handoff", "Saved a task handoff", "Attempted to save a task handoff", "A continuation record for another agent or session. The task details and next steps are private.");
operation(["memory", "engram", ""], ["find_tasks"], "tasks", "Searching task handoffs", "Searched task handoffs", "Attempted to search task handoffs", "A search for saved task handoffs. Search terms and matching tasks are private.");
operation(["memory", "engram", ""], ["resume_task"], "tasks", "Loading a task handoff", "Loaded a task handoff", "Attempted to load a task handoff", "A saved task record retrieved to continue work. Its contents are private.");
operation(["files", "file", "filesystem", "fs"], ["read", "read_file", "read_text", "read_text_file"], "files", "Reading a file", "Read a file", "Attempted to read a file");
operation(["files", "file", "filesystem", "fs"], ["write", "write_file", "write_text", "write_text_file", "edit_file"], "files", "Writing a file", "Wrote a file", "Attempted to write a file");
operation(["browser", "playwright"], ["navigate", "open", "goto"], "browser", "Browsing a page", "Browsed a page", "Attempted to browse a page");
operation(["browser", "playwright"], ["screenshot", "take_screenshot"], "browser", "Taking a screenshot", "Took a screenshot", "Attempted to take a screenshot");
operation(["terminal", "shell", "functions", ""], ["execute", "run", "exec", "exec_command"], "code", "Running a command", "Ran a command", "Attempted to run a command");
operation(["github", "gitlab"], ["create_pull_request", "create_pr", "create_merge_request"], "code", "Creating a pull request", "Created a pull request", "Attempted to create a pull request");
operation(["github", "gitlab"], ["get_pull_request", "read_pull_request", "list_pull_requests", "get_merge_request"], "code", "Reading a pull request", "Read a pull request", "Attempted to read a pull request");
operation(["github", "gitlab"], ["review_pull_request"], "code", "Reviewing a pull request", "Reviewed a pull request", "Attempted to review a pull request");
operation(["github", "gitlab"], ["merge_pull_request", "merge_merge_request"], "code", "Merging a pull request", "Merged a pull request", "Attempted to merge a pull request");
operation(["github", "gitlab", "linear"], ["create_issue"], "code", "Creating an issue", "Created an issue", "Attempted to create an issue");
operation(["github", "gitlab", "linear"], ["get_issue", "read_issue", "list_issues", "search_issues"], "code", "Reading issues", "Read issues", "Attempted to read issues");
operation(["github", "gitlab", "linear"], ["update_issue", "close_issue"], "code", "Updating an issue", "Updated an issue", "Attempted to update an issue");
operation(["email", "mail", "gmail", "outlook", "microsoftoutlook"], ["draft", "create_draft", "draft_email"], "email", "Drafting an email", "Drafted an email", "Attempted to draft an email");
operation(["email", "mail", "gmail", "outlook", "microsoftoutlook"], ["send", "send_email", "send_message"], "email", "Sending an email", "Sent an email", "Attempted to send an email");
operation(["calendar", "gcal", "googlecalendar"], ["read", "get_event", "list_events"], "calendar", "Reading calendar events", "Read calendar events", "Attempted to read calendar events");
operation(["calendar", "gcal", "googlecalendar"], ["create_event", "insert_event"], "calendar", "Creating a calendar event", "Created a calendar event", "Attempted to create a calendar event");
operation(["cloud", "deployment", "aws", "vercel", "kubernetes"], ["deploy", "create_deployment"], "cloud", "Deploying a service", "Deployed a service", "Attempted to deploy a service");
operation(["cloud", "deployment", "aws", "vercel", "kubernetes"], ["restart", "restart_service"], "cloud", "Restarting a service", "Restarted a service", "Attempted to restart a service");
operation(["docs", "googledocs", "google_docs", "notion"], ["read", "get_document", "read_document", "get_page"], "files", "Reading a document", "Read a document", "Attempted to read a document");
operation(["docs", "googledocs", "google_docs", "notion"], ["edit", "edit_document", "update_document", "update_page"], "files", "Editing a document", "Edited a document", "Attempted to edit a document");
operation(["database", "postgres", "postgresql", "sql", "supabase"], ["query", "execute_query"], "data", "Querying a database", "Queried a database", "Attempted to query a database");
function knownOperation(tool: unknown): Operation | undefined {
  if (typeof tool !== "string" || tool.length > 256 || !/^[a-z0-9][a-z0-9._:/-]*$/i.test(tool) || tool.includes("://")) return;
  const name = tool.toLowerCase();
  if (name.startsWith("mcp__")) {
    const match = /^mcp__([a-z0-9_-]+)__([a-z0-9_]+)$/.exec(name);
    return match ? OPERATIONS.get(`${match[1]}.${match[2]}`) : undefined;
  }
  const direct = OPERATIONS.get(`.${name}`);
  if (direct) return direct;
  const match = /^([a-z][a-z0-9_-]*)[.:/]([a-z][a-z0-9_]*)$/.exec(name);
  return match ? OPERATIONS.get(`${match[1]}.${match[2]}`) : undefined;
}
const MEMORY_CONTEXT_KINDS = new Map([
  ["projects", "project context"], ["decisions", "saved decisions"], ["notes", "notes"],
  ["meetings", "meeting notes"], ["people", "people context"], ["companies", "company context"],
]);
/** Publish only a closed context kind, never a page name or decoded path. */
function memoryReadOperation(template: Operation | undefined, resource: string): Operation | undefined {
  if (template !== OPERATIONS.get(".get_page") || resource.length > 4096) return template;
  // Match the canonical Engram resource before decoding. URL normalization
  // must not turn a traversal, encoded separator or lookalike into a kind.
  const match = /^engram:\/\/([a-z]+)\/(.+)$/.exec(resource);
  const kind = match && MEMORY_CONTEXT_KINDS.get(match[1]);
  if (!kind || /[\u0000-\u0020\u007f-\u009f\\?#]/.test(resource)) return template;
  try {
    const parts = match[2].split("/").map(part => decodeURIComponent(part));
    if (!parts.every(part => /^[\p{L}\p{N}_.~-]+$/u.test(part) && part !== "." && part !== "..")) return template;
  } catch { return template; }
  return { category: "memory", running: `Reading ${kind}`, completed: `Read ${kind}`, failed: `Attempted to read ${kind}`, description: `A saved page of ${kind}. Its title and contents are private.` };
}
function genericToolService(tool: unknown): string {
  if (typeof tool !== "string") return "other";
  const name = tool.toLowerCase();
  if (MEMORY_TOOLS.has(name) || /^memory[._]/.test(name)) return "memory";
  for (const [prefix, service] of [["files", "files"], ["file", "files"], ["browser", "browser"], ["calendar", "calendar"], ["email", "email"], ["cloud", "cloud"], ["deployment", "cloud"], ["database", "data"], ["terminal", "code"], ["code", "code"]]) {
    if (name.startsWith(`${prefix}.`) || name.startsWith(`${prefix}_`)) return service;
  }
  return name === "exec_command" ? "code" : "other";
}

/** A closed public projection. Free-form descriptions and identities never become labels. */
export function publicActivityEvents(rows: unknown, { enabled, scope, key, now = new Date() }: { enabled: boolean; scope: string; key: string; now?: Date }): PublicActivityEvent[] {
  if (!enabled || !scope || !key || !Array.isArray(rows)) return [];
  const events: PublicActivityEvent[] = [];
  for (const value of rows) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id : "";
    const identity = typeof row.agent === "string" ? row.agent : "";
    const actionKey = typeof row.action_key === "string" && row.action_key ? row.action_key : null;
    if (!(row.recorded_at instanceof Date) && (typeof row.recorded_at !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(row.recorded_at))) continue;
    const timestamp = new Date(row.recorded_at as string);
    if (!id || !Number.isFinite(timestamp.getTime()) || !["running", "completed", "failed"].includes(String(row.status)) || !["observed", "reported"].includes(String(row.evidence))) continue;
    const source = canonicalAgentProduct(row.harness);
    const product = source && Object.hasOwn(PRODUCTS, source) ? source : "other";
    const resource = typeof row.resource === "string" ? row.resource : "";
    const classified = resourceService(resource, typeof row.tool === "string" ? row.tool : "");
    const known = SERVICES.has(classified) ? classified : "other";
    const service = ({ deployment: "cloud", database: "data" } as Record<string, string>)[known] || known;
    const template = memoryReadOperation(knownOperation(row.tool), resource);
    const publicService = service === "other" ? template?.category || genericToolService(row.tool) : service;
    const age = now.getTime() - timestamp.getTime();
    const status = row.status === "running" ? age >= 0 && age <= 900_000 ? "running" : "stale" : row.status as "completed" | "failed";
    const publicId = createHmac("sha256", key).update(JSON.stringify(["engram-public-activity-v1", scope, row.evidence, identity, actionKey ? "action" : "event", actionKey || id])).digest("hex").slice(0, 32);
    const action = template ? template[status === "stale" ? "running" : status] : ACTIONS[publicService] || ACTIONS.other;
    const description = template?.description || (template ? "The operation is shown without private resource names or contents." : "An activity update. Operation details and private resources are not shared.");
    const summary = status === "running" ? publicTaskSummaries.forEvent(row, now) : null;
    events.push({ id: publicId, agent: { product, label: PRODUCTS[product] }, service: Object.hasOwn(ACTIONS, publicService) ? publicService : "other", action, description, ...summary, status, evidence: row.evidence as "observed" | "reported", updatedAt: timestamp.toISOString() });
  }
  const unique = new Map<string, PublicActivityEvent>();
  for (const event of events.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))) if (!unique.has(event.id)) unique.set(event.id, event);
  return [...unique.values()].slice(0, 20);
}

/** Latest logical reports plus observed calls; intentionally never select free-form content. */
export function publicActivityLedger(db: postgres.Sql, orgId: number, agents?: string[]) {
  const reportedScope = agents ? db`AND agent = ANY(${agents}::text[])` : db``;
  const observedScope = agents ? db`AND audit_log.token_name = ANY(${agents}::text[])` : db``;
  return db`
    WITH latest_reports AS (
      SELECT id, agent, action_key, tool, resource, status, evidence, recorded_at, payload_fingerprint,
        first_value(harness) OVER (
          PARTITION BY agent, (action_key IS NULL), coalesce(action_key, id)
          ORDER BY (harness IS NULL AND source_label IS NULL) ASC, occurred_at DESC, recorded_at DESC, id DESC
        ) AS effective_harness,
        row_number() OVER (
          PARTITION BY agent, (action_key IS NULL), coalesce(action_key, id)
          ORDER BY occurred_at DESC, recorded_at DESC, (status <> 'running') DESC, id DESC
        ) AS action_version
      FROM action_events WHERE org_id = ${orgId} ${reportedScope}
    ), report_events AS (
      SELECT id, agent, action_key, tool, resource, status, evidence, recorded_at, effective_harness AS harness, payload_fingerprint
      FROM latest_reports WHERE action_version = 1 AND tool NOT IN ('list_actions', 'record_action', 'whoami')
      ORDER BY recorded_at DESC, id DESC LIMIT 20
    ), observed_events AS (
      SELECT 'audit:' || audit_log.id::text, token_name, NULL, tool,
        CASE WHEN slug IS NOT NULL THEN 'engram://' || slug ELSE NULL END,
        CASE WHEN outcome = 'ok' THEN 'completed' ELSE 'failed' END, 'observed', ts, registered_source.harness, NULL
      FROM audit_log LEFT JOIN tokens registered_source
        ON registered_source.org_id = audit_log.org_id AND registered_source.name = audit_log.token_name
      WHERE audit_log.org_id = ${orgId} ${observedScope} AND tool NOT IN ('list_actions', 'record_action', 'whoami')
      ORDER BY audit_log.ts DESC, audit_log.id DESC LIMIT 20
    ), events AS (
      SELECT * FROM report_events UNION ALL SELECT * FROM observed_events
    ) SELECT id, agent, action_key, tool, resource, status, evidence, recorded_at, harness, payload_fingerprint,
      ${orgId}::integer AS org_id,
      EXISTS (SELECT 1 FROM orgs o JOIN workspace_jev_settings j ON j.org_id = o.id
        WHERE o.id = ${orgId} AND o.policies->>'jevProcessing' = 'true' AND j.enabled) AS public_context_allowed
      FROM events ORDER BY recorded_at DESC, id DESC LIMIT 20`;
}
