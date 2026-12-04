import type postgres from "postgres";

export const SHOWCASE_CATEGORIES = ["code", "files", "email", "calendar", "cloud", "browser", "data", "memory", "tasks", "other"] as const;
type ShowcaseCategory = typeof SHOWCASE_CATEGORIES[number];

// These patterns use syntax shared by JavaScript and PostgreSQL. Both public
// projections consume this ordered list; identifiers never become public labels.
const ENGRAM_NAMESPACE = "(((functions|tools)[.:/])?((memory|engram)[.:/]|mcp__(memory|engram)__))";
const CATEGORY_RULES: { pattern: string; category: ShowcaseCategory }[] = [
  { pattern: "^((functions|tools)[.:/])?(agent[.:/]task|mcp__agent__task)$", category: "tasks" },
  { pattern: `^${ENGRAM_NAMESPACE}?(checkpoint_task|find_tasks|resume_task)$`, category: "tasks" },
  { pattern: `^${ENGRAM_NAMESPACE}?(search|get_page|list_pages|put_page|remember|recall|add_tag|add_link|add_timeline_entry)$`, category: "memory" },
  { pattern: "calendar|gcal", category: "calendar" },
  { pattern: "email|gmail|mail[._]", category: "email" },
  { pattern: "deploy|cloud|aws|azure|docker|kubernetes|vercel", category: "cloud" },
  // Explicit native coding tools may be reported with a namespace. Generic
  // operations such as docs.write keep their service's category instead.
  { pattern: "(^|[.:/]|__)(apply_patch|bash|multiedit|multi_edit|exec_command|write_stdin|run_shell_command|run_terminal_cmd|execute_command|shell_command)$", category: "code" },
  { pattern: "^((functions|tools)[.:/])?((functions|tools|claude|claude[-_]code|codex)[.:/]|mcp__(functions|tools|claude|claude[-_]code|codex)__)?(edit|write|exec|shell)$", category: "code" },
  { pattern: "github|gitlab|commit|pull_request|code|shell|terminal|exec_command|build", category: "code" },
  { pattern: "file|drive|dropbox|directory|read_text|write_text", category: "files" },
  { pattern: "browser|browse|playwright|web[._]|search", category: "browser" },
  { pattern: "sql|database|postgres|spreadsheet|sheets|query", category: "data" },
  { pattern: "memory|remember|recall|page|add_tag|add_link|timeline", category: "memory" },
];
const compiledRules = CATEGORY_RULES.map(rule => ({ ...rule, regex: new RegExp(rule.pattern) }));

/** Classify recorded tool identifiers only, never task text or agent identity. */
export function showcaseCategory(tool: string): ShowcaseCategory {
  const name = tool.toLowerCase();
  return compiledRules.find(rule => rule.regex.test(name))?.category ?? "other";
}

/** The same classification in aggregate queries; every pattern stays a parameter. */
export function showcaseCategorySql(db: postgres.Sql) {
  let branches = db``;
  for (const rule of CATEGORY_RULES) branches = db`${branches} WHEN lower(tool) ~ ${rule.pattern} THEN ${rule.category}`;
  return db`CASE ${branches} ELSE 'other' END`;
}
