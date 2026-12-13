import type postgres from "postgres";
import { sql } from "./db";
import { redactSecrets } from "./redact";

export const PROFILE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const BUILTIN_SPHERES = ["all", "work", "personal", "projects", "clients"] as const;
export type AccessMode = "read" | "read_write";

const SPHERE_ENTRY_RE = /^(?:all|work|personal|projects|clients|(?:project|client|sphere):[a-z0-9][a-z0-9-]{0,31})$/;
const MAX_SPHERES = 16;
const MAX_LABEL_CHARS = 60;

export interface ConnectionScopePolicy {
  orgId: number;
  connectionId: string;
  profileSlug: string | null;
  label: string | null;
  accessMode: AccessMode;
  spheres: string[];
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface McpProfileRecord {
  orgId: number;
  slug: string;
  label: string;
  accessMode: AccessMode;
  spheres: string[];
  createdBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export function validateProfileSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return PROFILE_SLUG_RE.test(trimmed) ? trimmed : null;
}

export function parseMcpPath(pathname: string): { isMcp: boolean; profile: string | null; invalidProfile: boolean } {
  if (pathname === "/mcp") return { isMcp: true, profile: null, invalidProfile: false };
  if (pathname.startsWith("/mcp/p/")) {
    const rest = pathname.slice("/mcp/p/".length);
    if (!rest || rest.includes("/")) return { isMcp: false, profile: null, invalidProfile: true };
    const slug = validateProfileSlug(rest);
    if (!slug) return { isMcp: false, profile: null, invalidProfile: true };
    return { isMcp: true, profile: slug, invalidProfile: false };
  }
  return { isMcp: false, profile: null, invalidProfile: false };
}

export function cleanConnectionLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = redactSecrets(
    value
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
  if (!cleaned) return null;
  return [...cleaned].slice(0, MAX_LABEL_CHARS).join("");
}

export function normalizeAccessMode(value: unknown, fallback: AccessMode = "read_write"): AccessMode {
  if (value === "read" || value === "read_only" || value === "readonly") return "read";
  if (value === "read_write" || value === "write") return "read_write";
  return fallback;
}

export function normalizeSpheres(input: unknown): string[] {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[\s,]+/)
      : [];
  const unique = new Set<string>();
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (!normalized || !SPHERE_ENTRY_RE.test(normalized)) continue;
    unique.add(normalized);
    if (unique.size >= MAX_SPHERES) break;
  }
  if (!unique.size || unique.has("all")) return ["all"];
  return [...unique];
}

export function inferSphereForSlug(slug: string): string {
  const lower = slug.trim().toLowerCase().replace(/^\/+/, "");
  if (!lower) return "all";
  if (/^(?:personal|private|home|journal|health|finance)(?:\/|$)/.test(lower)) return "personal";
  const clientMatch = /^clients?\/([a-z0-9][a-z0-9-]{0,31})(?:\/|$)/.exec(lower);
  if (clientMatch) return `client:${clientMatch[1]}`;
  if (/^clients?(?:\/|$)/.test(lower)) return "clients";
  if (/^(?:work|team|company|business|eng|ops|deploy)(?:\/|$)/.test(lower)) return "work";
  const projectMatch = /^(?:projects?|repos?)\/([a-z0-9][a-z0-9-]{0,31})(?:\/|$)/.exec(lower);
  if (projectMatch) return `project:${projectMatch[1]}`;
  if (/^(?:projects?|repos?)(?:\/|$)/.test(lower)) return "projects";
  const sphereMatch = /^spheres\/([a-z0-9][a-z0-9-]{0,31})(?:\/|$)/.exec(lower);
  if (sphereMatch) return `sphere:${sphereMatch[1]}`;
  return "general";
}

/**
 * Deterministic Phase 1A compartment check.
 * - "all" permits every slug/tag.
 * - Explicit sensitive prefixes ("personal/*", "private/*") require "personal" or "all".
 * - Explicit "work/*" prefixes require "work" or "all".
 * - Client paths match "clients" or the specific "client:<slug>" clearance.
 * - Project paths match "projects" or the specific "project:<slug>" clearance.
 * - Uncategorized ("general") pages remain readable when any non-empty sphere
 *   is granted unless tags explicitly classify them into an ungranted sphere.
 */
export function pageMatchesSpheres(
  input: { slug?: string | null; tags?: string[] | null; sphere?: string | null },
  spheres: readonly string[] | undefined,
): boolean {
  if (!spheres || !spheres.length || spheres.includes("all")) return true;
  const granted = new Set(spheres.map(s => s.toLowerCase()));

  if (input.sphere) {
    const explicit = input.sphere.trim().toLowerCase();
    if (explicit && explicit !== "all" && explicit !== "general") {
      if (granted.has(explicit)) return true;
      if (explicit.startsWith("project:") && granted.has("projects")) return true;
      if (explicit.startsWith("client:") && granted.has("clients")) return true;
      if (explicit.startsWith("sphere:") && granted.has(explicit.slice("sphere:".length))) return true;
      return false;
    }
  }

  const tags = (input.tags ?? []).map(t => String(t).trim().toLowerCase()).filter(Boolean);
  for (const tag of tags) {
    if (tag === "personal" || tag === "private" || tag === "sphere:personal") {
      if (!granted.has("personal")) return false;
    }
    if (tag === "work" || tag === "business" || tag === "sphere:work") {
      if (!granted.has("work")) return false;
    }
    if (tag === "clients" || tag === "sphere:clients") {
      if (!granted.has("clients")) return false;
    }
    if (tag.startsWith("client:") && !granted.has("clients") && !granted.has(tag)) {
      return false;
    }
    if (tag.startsWith("project:") && !granted.has("projects") && !granted.has(tag)) {
      return false;
    }
    if (tag.startsWith("sphere:") && !granted.has(tag) && !granted.has(tag.slice("sphere:".length))) {
      return false;
    }
  }

  const slug = typeof input.slug === "string" ? input.slug : "";
  if (!slug) return true;
  const inferred = inferSphereForSlug(slug);
  if (inferred === "personal") return granted.has("personal");
  if (inferred === "work") return granted.has("work");
  if (inferred === "clients") return granted.has("clients");
  if (inferred.startsWith("client:")) return granted.has("clients") || granted.has(inferred);
  if (inferred === "projects") return granted.has("projects");
  if (inferred.startsWith("project:")) return granted.has("projects") || granted.has(inferred);
  if (inferred.startsWith("sphere:")) return granted.has(inferred) || granted.has(inferred.slice("sphere:".length));
  return true;
}

export function inferProviderHint(redirectUri: string, clientName?: string | null): {
  provider: string;
  verifiedHost: string;
  suggestedLabel: string;
} {
  let host = "";
  try {
    host = new URL(redirectUri).hostname.toLowerCase();
  } catch {
    host = "";
  }
  const cleanName = cleanConnectionLabel(clientName);
  if (host === "claude.ai" || host === "www.claude.ai" || host === "claude.com" || host === "www.claude.com") {
    return { provider: "claude", verifiedHost: host, suggestedLabel: cleanName && /claude/i.test(cleanName) ? cleanName : "Claude" };
  }
  if (host === "chatgpt.com" || host === "www.chatgpt.com" || host === "chat.openai.com") {
    return { provider: "chatgpt", verifiedHost: host, suggestedLabel: cleanName && /chatgpt|openai/i.test(cleanName) ? cleanName : "ChatGPT" };
  }
  if (host === "grok.com" || host === "www.grok.com" || host === "x.ai" || host === "api.x.ai") {
    return { provider: "grok", verifiedHost: host, suggestedLabel: cleanName && /grok/i.test(cleanName) ? cleanName : "Grok" };
  }
  if (host === "gemini.google.com" || host === "aistudio.google.com") {
    return { provider: "gemini", verifiedHost: host, suggestedLabel: cleanName && /gemini/i.test(cleanName) ? cleanName : "Gemini" };
  }
  if (host === "localhost" || host === "127.0.0.1") {
    return { provider: "local", verifiedHost: host, suggestedLabel: cleanName ?? "Local MCP Client" };
  }
  return { provider: "custom", verifiedHost: host || "unknown", suggestedLabel: cleanName ?? "MCP Connector" };
}

function mapScopeRow(row: any): ConnectionScopePolicy {
  return {
    orgId: Number(row.org_id),
    connectionId: String(row.connection_id),
    profileSlug: row.profile_slug ? String(row.profile_slug) : null,
    label: row.label ? String(row.label) : null,
    accessMode: normalizeAccessMode(row.access_mode),
    spheres: normalizeSpheres(row.spheres),
    updatedBy: row.updated_by ? String(row.updated_by) : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

function mapProfileRow(row: any): McpProfileRecord {
  return {
    orgId: Number(row.org_id),
    slug: String(row.slug),
    label: String(row.label),
    accessMode: normalizeAccessMode(row.access_mode),
    spheres: normalizeSpheres(row.spheres),
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function loadConnectionScope(
  orgId: number,
  connectionId: string,
  db: postgres.Sql = sql,
): Promise<ConnectionScopePolicy | null> {
  try {
    const rows = await db`
      SELECT org_id, connection_id, profile_slug, label, access_mode, spheres, updated_by, updated_at
      FROM connection_scopes
      WHERE org_id = ${orgId} AND connection_id = ${connectionId}`;
    return rows[0] ? mapScopeRow(rows[0]) : null;
  } catch {
    return null;
  }
}

export async function listConnectionScopes(orgId: number, db: postgres.Sql = sql): Promise<ConnectionScopePolicy[]> {
  const rows = await db`
    SELECT org_id, connection_id, profile_slug, label, access_mode, spheres, updated_by, updated_at
    FROM connection_scopes
    WHERE org_id = ${orgId}
    ORDER BY updated_at DESC
    LIMIT 200`;
  return rows.map(mapScopeRow);
}

export async function upsertConnectionScope(
  input: {
    orgId: number;
    connectionId: string;
    profileSlug?: string | null;
    label?: string | null;
    accessMode?: AccessMode;
    spheres?: string[];
    updatedBy?: string | null;
  },
  db: postgres.Sql = sql,
): Promise<ConnectionScopePolicy> {
  const profileSlug = input.profileSlug ? validateProfileSlug(input.profileSlug) : null;
  const label = cleanConnectionLabel(input.label);
  const accessMode = normalizeAccessMode(input.accessMode);
  const spheres = normalizeSpheres(input.spheres);
  const [row] = await db`
    INSERT INTO connection_scopes (org_id, connection_id, profile_slug, label, access_mode, spheres, updated_by, updated_at)
    VALUES (${input.orgId}, ${input.connectionId}, ${profileSlug}, ${label}, ${accessMode}, ${db.json(spheres)}, ${input.updatedBy ?? null}, now())
    ON CONFLICT (org_id, connection_id) DO UPDATE SET
      profile_slug = COALESCE(EXCLUDED.profile_slug, connection_scopes.profile_slug),
      label = CASE WHEN ${input.label !== undefined} THEN EXCLUDED.label ELSE connection_scopes.label END,
      access_mode = EXCLUDED.access_mode,
      spheres = EXCLUDED.spheres,
      updated_by = EXCLUDED.updated_by,
      updated_at = now()
    RETURNING org_id, connection_id, profile_slug, label, access_mode, spheres, updated_by, updated_at`;
  return mapScopeRow(row);
}

export async function getMcpProfile(orgId: number, slug: string, db: postgres.Sql = sql): Promise<McpProfileRecord | null> {
  const valid = validateProfileSlug(slug);
  if (!valid) return null;
  try {
    const rows = await db`
      SELECT org_id, slug, label, access_mode, spheres, created_by, created_at, updated_at
      FROM mcp_profiles
      WHERE org_id = ${orgId} AND slug = ${valid}`;
    return rows[0] ? mapProfileRow(rows[0]) : null;
  } catch {
    return null;
  }
}

export async function listMcpProfiles(orgId: number, db: postgres.Sql = sql): Promise<McpProfileRecord[]> {
  const rows = await db`
    SELECT org_id, slug, label, access_mode, spheres, created_by, created_at, updated_at
    FROM mcp_profiles
    WHERE org_id = ${orgId}
    ORDER BY slug ASC
    LIMIT 100`;
  return rows.map(mapProfileRow);
}

export async function upsertMcpProfile(
  input: {
    orgId: number;
    slug: string;
    label: string;
    accessMode?: AccessMode;
    spheres?: string[];
    createdBy?: string | null;
  },
  db: postgres.Sql = sql,
): Promise<McpProfileRecord> {
  const slug = validateProfileSlug(input.slug);
  if (!slug) throw new Error("Profile slug must be 1–32 lowercase letters, numbers, or hyphens");
  const label = cleanConnectionLabel(input.label) ?? slug;
  const accessMode = normalizeAccessMode(input.accessMode);
  const spheres = normalizeSpheres(input.spheres);
  const [row] = await db`
    INSERT INTO mcp_profiles (org_id, slug, label, access_mode, spheres, created_by, created_at, updated_at)
    VALUES (${input.orgId}, ${slug}, ${label}, ${accessMode}, ${db.json(spheres)}, ${input.createdBy ?? null}, now(), now())
    ON CONFLICT (org_id, slug) DO UPDATE SET
      label = EXCLUDED.label,
      access_mode = EXCLUDED.access_mode,
      spheres = EXCLUDED.spheres,
      updated_at = now()
    RETURNING org_id, slug, label, access_mode, spheres, created_by, created_at, updated_at`;
  return mapProfileRow(row);
}

export async function deleteMcpProfile(orgId: number, slug: string, db: postgres.Sql = sql): Promise<boolean> {
  const valid = validateProfileSlug(slug);
  if (!valid) return false;
  const rows = await db`DELETE FROM mcp_profiles WHERE org_id = ${orgId} AND slug = ${valid} RETURNING slug`;
  return rows.length > 0;
}
