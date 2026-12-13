import { failureCode } from "./diagnostics";
import { ensureBrain } from "./brain";
import { inferSphereForSlug } from "./connection-scopes";
import type postgres from "postgres";
import { requireHostedWriteAccess } from "./billing";
import { currentContext, currentOrg } from "./context";
import { dataSql, sql } from "./db";
import { listActiveEntries, type MemoryEntry } from "./memory-entries";
import {
  getOrg,
  memberInOrg,
  withOrg,
  type Org,
} from "./orgs";
import {
  capShareLevel,
  normalizeToken,
  parseShareLevel,
  type ShareLevel,
  type TokenRecord,
} from "./policies";
import {
  deleteDigestPage,
  getTrail,
  listTrails,
  publicTrail,
  writeDigestPage,
  type Trail,
} from "./trails";

export interface ShareMatch {
  repos: string[];
  topics: string[];
  harnesses: string[];
  since: string | null;
  until: string | null;
  trailIds: string[];
  excludeTrailIds: string[];
  spheres?: string[];
  clients?: string[];
}

export interface ShareRule {
  id: number;
  ownerEmail: string;
  sourceOrg: number;
  targetOrg: number;
  match: ShareMatch;
  level: ShareLevel;
  createdAt: string;
  pausedAt: string | null;
  revokedAt: string | null;
  // Rules stop sharing new items after this time unless the owner renews them.
  expiresAt: string | null;
}

export interface ShareableItem {
  kind: "trail" | "entry";
  id: string;
  repo: string | null;
  topic: string | null;
  harness: string | null;
  at: string | null;
  sphere?: string | null;
  client?: string | null;
}

export function parseShareMatch(value: unknown, options: { allowStoredAll?: boolean } = {}): ShareMatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A structured sharing match is required.");
  const raw = value as Record<string, unknown>;
  const allowed = ["repos","topics","harnesses","since","until","trailIds","trail_ids","excludeTrailIds","exclude_trail_ids","spheres","clients","matchAll"];
  if (Object.keys(raw).some(key => !allowed.includes(key))) throw new Error("Unsupported sharing filter. Natural-language instructions require a reviewed sharing preview.");
  for (const key of ["repos","topics","harnesses","trailIds","trail_ids","excludeTrailIds","exclude_trail_ids","spheres","clients"]) {
    const list = raw[key];
    if (list !== undefined && (!Array.isArray(list) || list.length > 100 || list.some(item => typeof item !== "string" || !item.trim() || item.trim().length > 300))) throw new Error(`Sharing filter ${key} must be an array of nonempty strings.`);
  }
  if ((raw.trailIds !== undefined && raw.trail_ids !== undefined) || (raw.excludeTrailIds !== undefined && raw.exclude_trail_ids !== undefined)) throw new Error("Use one spelling for each sharing filter.");
  if (raw.matchAll !== undefined && raw.matchAll !== true) throw new Error("Sharing everything requires matchAll: true.");
  for (const key of ["since","until"]) if (raw[key] != null && (typeof raw[key] !== "string" || !Number.isFinite(Date.parse(raw[key] as string)))) throw new Error(`Sharing filter ${key} must be a valid date.`);
  const spheres = stringList(raw.spheres).map(s => s.toLowerCase());
  const clients = stringList(raw.clients).map(s => s.toLowerCase().replace(/^client:/, ""));
  const match: ShareMatch = {
    repos: stringList(raw.repos),
    topics: stringList(raw.topics),
    harnesses: stringList(raw.harnesses),
    since: raw.since == null ? null : new Date(raw.since as string).toISOString(),
    until: raw.until == null ? null : new Date(raw.until as string).toISOString(),
    trailIds: stringList(raw.trailIds ?? raw.trail_ids),
    excludeTrailIds: stringList(raw.excludeTrailIds ?? raw.exclude_trail_ids),
    ...(spheres.length ? { spheres } : {}),
    ...(clients.length ? { clients } : {}),
  };
  if (match.since && match.until && match.since > match.until) throw new Error("Sharing date range must start before it ends.");
  const constrained = match.repos.length || match.topics.length || match.harnesses.length || match.trailIds.length || spheres.length || clients.length || match.since || match.until;
  if (!constrained && raw.matchAll !== true && !options.allowStoredAll) throw new Error("Choose a sharing filter, or explicitly confirm matchAll: true.");
  if (constrained && raw.matchAll === true) throw new Error("Choose sharing filters or matchAll, not both.");
  return match;
}

export function ruleMatches(match: ShareMatch, item: ShareableItem): boolean {
  if (item.kind === "trail" && match.excludeTrailIds.includes(item.id)) return false;
  if (match.trailIds.length && (item.kind !== "trail" || !match.trailIds.includes(item.id))) {
    return false;
  }
  if (match.repos.length && !includesNormalized(match.repos, item.repo)) return false;
  if (match.harnesses.length && !includesNormalized(match.harnesses, item.harness)) return false;
  if (match.topics.length && !topicMatches(match.topics, item.topic)) return false;
  if (match.spheres?.length && !sphereMatches(match.spheres, item.sphere ?? null)) return false;
  if (match.clients?.length && !includesNormalized(match.clients, item.client ?? clientFromSlug(item.topic))) return false;
  if (match.since && (!item.at || item.at < match.since)) return false;
  if (match.until && (!item.at || item.at > match.until)) return false;
  return true;
}

export function itemFromTrail(trail: Trail): ShareableItem {
  return {
    kind: "trail",
    id: trail.id,
    repo: trail.repo,
    topic: trail.repo,
    harness: trail.harness,
    at: trail.endedAt ?? trail.startedAt,
    sphere: trail.repo ? `project:${trail.repo.split("/").pop()?.toLowerCase() ?? "repo"}` : "work",
    client: null,
  };
}

export function itemFromEntry(entry: MemoryEntry & { repo?: string | null; harness?: string | null }): ShareableItem {
  return {
    kind: "entry",
    id: entry.id,
    repo: entry.repo ?? null,
    topic: entry.topicHint ?? entry.slug,
    harness: entry.harness ?? null,
    at: entry.recordedAt,
    sphere: entry.sphere ?? inferSphereForSlug(entry.slug),
    client: clientFromSlug(entry.slug),
  };
}

export async function listShareRules(sourceOrg: number, ownerEmail?: string | null): Promise<ShareRule[]> {
  const rows = ownerEmail
    ? await sql`
        SELECT * FROM share_rules
        WHERE source_org = ${sourceOrg} AND owner_email = ${ownerEmail} AND revoked_at IS NULL
        ORDER BY created_at DESC`
    : await sql`
        SELECT * FROM share_rules
        WHERE source_org = ${sourceOrg} AND revoked_at IS NULL
        ORDER BY created_at DESC`;
  return rows.map(rowToRule);
}

export async function getShareRule(id: number): Promise<ShareRule | null> {
  const rows = await sql`SELECT * FROM share_rules WHERE id = ${id}`;
  return rows[0] ? rowToRule(rows[0]) : null;
}

export async function createShareRule(input: {
  ownerEmail: string;
  sourceOrg: Org;
  targetOrgId: number;
  match: ShareMatch;
  level: ShareLevel;
}): Promise<ShareRule> {
  await assertCanShare(input.ownerEmail, input.sourceOrg, input.targetOrgId);
  const rows = await sql`
    INSERT INTO share_rules (owner_email, source_org, target_org, match, level)
    VALUES (
      ${input.ownerEmail},
      ${input.sourceOrg.id},
      ${input.targetOrgId},
      ${sql.json(input.match as unknown as postgres.JSONValue)},
      ${input.level}
    )
    RETURNING *`;
  const rule = rowToRule(rows[0]);
  await backfillRule(rule).catch(e => {
    console.error("[sharing] backfill failed:", failureCode(e));
  });
  return rule;
}

export async function updateShareRule(
  rule: ShareRule,
  patch: { match?: ShareMatch; level?: ShareLevel; paused?: boolean },
): Promise<ShareRule> {
  const nextMatch = patch.match ?? rule.match;
  const nextLevel = patch.level ?? rule.level;
  const pausedAt = patch.paused === undefined
    ? rule.pausedAt
    : patch.paused ? new Date().toISOString() : null;
  const rows = await sql`
    UPDATE share_rules
    SET match = ${sql.json(nextMatch as unknown as postgres.JSONValue)},
        level = ${nextLevel},
        paused_at = ${pausedAt}
    WHERE id = ${rule.id}
    RETURNING *`;
  const updated = rowToRule(rows[0]);
  if (patch.match || patch.level) {
    await unshareRule(updated.id, { keepIfStillMatches: updated }).catch(() => {});
    if (!updated.pausedAt && !updated.revokedAt) {
      await backfillRule(updated).catch(() => {});
    }
  }
  return updated;
}

export async function revokeShareRule(id: number): Promise<void> {
  await sql`UPDATE share_rules SET revoked_at = now() WHERE id = ${id} AND revoked_at IS NULL`;
  await unshareRule(id);
}

export async function previewShare(input: {
  sourceOrg: Org;
  match: ShareMatch;
}): Promise<{ trails: number; entries: number }> {
  const { trails, entries } = await collectMatches(input.sourceOrg, input.match);
  return { trails: trails.length, entries: entries.length };
}

export async function shareAfterWrite(input: { kind: "trail"; trail: Trail } | { kind: "entry"; entry: MemoryEntry }): Promise<void> {
  const org = currentOrg();
  if (!org || org.kind !== "personal") return;
  const item = input.kind === "trail" ? itemFromTrail(input.trail) : itemFromEntry(input.entry);
  const rules = (await listShareRules(org.id)).filter(rule => !rule.pausedAt && !ruleExpired(rule) && ruleMatches(rule.match, item));
  for (const rule of rules) {
    const target = await getOrg(rule.targetOrg);
    if (!target || target.kind !== "team" || !target.policies.acceptShares) continue;
    await mirror(input, rule, target).catch(e => {
      console.error("[sharing] mirror failed:", failureCode(e));
    });
  }
}

export async function shareOne(input: {
  ownerEmail: string;
  sourceOrg: Org;
  targetOrgId: number;
  trailId: string;
  level: ShareLevel;
}): Promise<ShareRule> {
  return createShareRule({
    ...input,
    match: parseShareMatch({ trailIds: [input.trailId] }),
  });
}

export async function unshareTrail(input: {
  ownerEmail: string;
  sourceOrg: number;
  trailId: string;
  targetOrgId?: number;
}): Promise<number> {
  const rules = await listShareRules(input.sourceOrg, input.ownerEmail);
  let count = 0;
  for (const rule of rules) {
    if (input.targetOrgId && rule.targetOrg !== input.targetOrgId) continue;
    if (rule.match.trailIds.length === 1 && rule.match.trailIds[0] === input.trailId) {
      await revokeShareRule(rule.id);
      count += 1;
      continue;
    }
    if (rule.match.trailIds.includes(input.trailId)) {
      const next = { ...rule.match, trailIds: rule.match.trailIds.filter(id => id !== input.trailId) };
      await updateShareRule(rule, { match: next });
      count += 1;
      continue;
    }
    if (rule.match.trailIds.length === 0 && !rule.match.excludeTrailIds.includes(input.trailId)) {
      await updateShareRule(rule, {
        match: { ...rule.match, excludeTrailIds: [...rule.match.excludeTrailIds, input.trailId] },
      });
      count += 1;
    }
  }
  const copies = await sql`
    SELECT c.* FROM shared_copies c
    JOIN share_rules r ON r.id = c.rule_id
    WHERE r.source_org = ${input.sourceOrg}
      AND r.owner_email = ${input.ownerEmail}
      AND c.source_kind = 'trail'
      AND c.source_id = ${input.trailId}
      AND c.revoked_at IS NULL
      ${input.targetOrgId ? sql`AND c.target_org = ${input.targetOrgId}` : sql``}`;
  for (const copy of copies) {
    await revokeCopy(copy);
    count += 1;
  }
  return count;
}

export async function assertCanShare(email: string, source: Org, targetOrgId: number): Promise<Org> {
  if (source.kind !== "personal") throw new Error("share from a personal brain");
  if (!email) throw new Error("email required");
  const member = await memberInOrg(source.id, email);
  if (!member) throw new Error("not a member of the source brain");
  const target = await getOrg(targetOrgId);
  if (!target || target.kind !== "team") throw new Error("share to a team");
  if (!target.policies.acceptShares) throw new Error("that team is not accepting shares");
  if (!await memberInOrg(target.id, email)) throw new Error("not a member of that team");
  return target;
}

async function backfillRule(rule: ShareRule): Promise<void> {
  const target = await getOrg(rule.targetOrg);
  if (!target) return;
  const authority = await resolveShareAuthority(rule, target);
  if (!authority) return;
  const { trails, entries } = await collectMatches(authority.source, rule.match, authority.sourceToken);
  for (const trail of trails) {
    await mirror({ kind: "trail", trail }, rule, target);
  }
  for (const entry of entries) {
    await mirror({ kind: "entry", entry }, rule, target);
  }
}

async function collectMatches(source: Org, match: ShareMatch, token = currentContext()?.token): Promise<{ trails: Trail[]; entries: MemoryEntry[] }> {
  if (!token || token.orgId !== source.id) throw new Error("source workspace authorization required");
  return withOrg(source, token, async () => {
    const trails = (await listAllTrails()).filter(trail => ruleMatches(match, itemFromTrail(trail)));
    const entries = (await listAllActiveEntries()).filter(entry => ruleMatches(match, itemFromEntry(entry)));
    return { trails, entries };
  });
}

async function listAllTrails(): Promise<Trail[]> {
  const pageSize = 100;
  const all: Trail[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await listTrails({ limit: pageSize, offset });
    all.push(...page);
    if (page.length < pageSize) return all;
  }
}

async function listAllActiveEntries(): Promise<MemoryEntry[]> {
  const pageSize = 200;
  const all: MemoryEntry[] = [];
  let afterId: string | undefined;
  for (;;) {
    const page = await listActiveEntries(pageSize, afterId);
    all.push(...page);
    if (page.length < pageSize) return all;
    afterId = page[page.length - 1]!.id;
  }
}

// A standing rule is consent, not a permanent copy of membership. Re-check both
// ends for each mirror and construct a target-bound service actor only after the
// current memberships are known. A source credential never becomes a target one.
export async function resolveShareAuthority(rule: ShareRule, target: Org, db: postgres.Sql = sql): Promise<{
  source: Org;
  sourceToken: TokenRecord;
  targetToken: TokenRecord;
} | null> {
  if (rule.pausedAt || rule.revokedAt || ruleExpired(rule) || target.id !== rule.targetOrg
    || target.kind !== "team" || !target.policies.acceptShares) return null;
  const source = await getOrg(rule.sourceOrg, db);
  if (!source || source.kind !== "personal" || source.id === target.id) return null;
  const sourceMember = await memberInOrg(source.id, rule.ownerEmail, db);
  const targetMember = await memberInOrg(target.id, rule.ownerEmail, db);
  if (!sourceMember || sourceMember.role !== "owner" || !targetMember) return null;
  const actor = { name: `share:${rule.id}`, kind: "session" as const, email: sourceMember.email, canWrite: true };
  return {
    source,
    sourceToken: normalizeToken({ ...actor, orgId: source.id, role: sourceMember.role }),
    targetToken: normalizeToken({ ...actor, orgId: target.id, role: targetMember.role }),
  };
}

async function mirror(
  input: { kind: "trail"; trail: Trail } | { kind: "entry"; entry: MemoryEntry },
  rule: ShareRule,
  target: Org,
): Promise<void> {
  const authority = await resolveShareAuthority(rule, target);
  if (!authority) return;
  const token = authority.targetToken;
  const effective = capShareLevel(rule.level, target.policies.maxShareLevel);
  await withOrg(target, token, async () => {
    await requireHostedWriteAccess(token);
    await ensureBrain(target);
    if (input.kind === "trail") {
      const copied = await writeSharedTrail(input.trail, effective);
      await recordCopy(rule.id, "trail", input.trail.id, target.id, copied.digestSlug, copied.id);
      return;
    }
    const slug = await writeSharedEntry(input.entry, token);
    await recordCopy(rule.id, "entry", input.entry.id, target.id, slug, null);
  });
}

async function writeSharedTrail(source: Trail, level: ShareLevel): Promise<Trail> {
  const includeTranscript = level === "digest_transcript" || level === "transcript";
  const includeDigest = level === "digest" || level === "digest_transcript";
  const digest = includeDigest ? source.digest : (source.digest ? `Transcript from ${source.harness}${source.repo ? ` on ${source.repo}` : ""}.` : null);
  const rows = await dataSql()`
    INSERT INTO trails (
      id, harness, session_id, repo, cwd, branch, author_email,
      started_at, ended_at, transcript, digest, digest_slug
    ) VALUES (
      ${source.id}, ${source.harness}, ${source.sessionId}, ${source.repo},
      ${source.cwd}, ${source.branch}, ${source.authorEmail},
      ${source.startedAt}, ${source.endedAt},
      ${includeTranscript ? source.transcript : null},
      ${digest}, ${source.digestSlug}
    )
    ON CONFLICT (harness, session_id) DO UPDATE SET
      repo = EXCLUDED.repo,
      author_email = EXCLUDED.author_email,
      ended_at = EXCLUDED.ended_at,
      transcript = EXCLUDED.transcript,
      digest = EXCLUDED.digest,
      digest_slug = COALESCE(trails.digest_slug, EXCLUDED.digest_slug),
      updated_at = now()
    RETURNING *`;
  const copied = {
    id: String(rows[0].id),
    harness: String(rows[0].harness),
    sessionId: String(rows[0].session_id),
    repo: rows[0].repo ? String(rows[0].repo) : null,
    cwd: rows[0].cwd ? String(rows[0].cwd) : null,
    branch: rows[0].branch ? String(rows[0].branch) : null,
    authorEmail: rows[0].author_email ? String(rows[0].author_email) : null,
    startedAt: rows[0].started_at ? new Date(rows[0].started_at).toISOString() : null,
    endedAt: rows[0].ended_at ? new Date(rows[0].ended_at).toISOString() : null,
    transcript: rows[0].transcript != null ? String(rows[0].transcript) : null,
    digest: rows[0].digest != null ? String(rows[0].digest) : null,
    digestSlug: rows[0].digest_slug ? String(rows[0].digest_slug) : null,
  };
  if (includeDigest) await writeDigestPage(copied);
  return copied;
}

async function writeSharedEntry(entry: MemoryEntry, token: TokenRecord): Promise<string> {
  const { callTool } = await import("./proxy");
  const text = `${entry.rawText} — shared from ${token.email || token.name}`;
  const slugLower = (entry.slug ?? "").trim().toLowerCase().replace(/^\/+/, "");
  const topic = /^(?:clients?|projects?|repos?|work|spheres)\//.test(slugLower)
    ? `shared/${slugLower}/${entry.id}`
    : `shared/${entry.id}`;
  const result = await callTool(token, "remember", {
    text,
    topic,
  });
  if (result.isError) throw new Error("could not share memory entry");
  const parsed = parseToolJson(result);
  if (typeof parsed?.slug !== "string" || !parsed.slug) throw new Error("could not share memory entry");
  return parsed.slug;
}

async function recordCopy(
  ruleId: number,
  sourceKind: "trail" | "entry",
  sourceId: string,
  targetOrg: number,
  targetSlug: string | null,
  targetTrailId: string | null,
): Promise<void> {
  await sql`
    INSERT INTO shared_copies (rule_id, source_kind, source_id, target_org, target_slug, target_trail_id, synced_at, revoked_at)
    VALUES (${ruleId}, ${sourceKind}, ${sourceId}, ${targetOrg}, ${targetSlug}, ${targetTrailId}, now(), NULL)
    ON CONFLICT (rule_id, source_kind, source_id) DO UPDATE SET
      target_slug = EXCLUDED.target_slug,
      target_trail_id = EXCLUDED.target_trail_id,
      synced_at = now(),
      revoked_at = NULL`;
}

async function unshareRule(ruleId: number, opts?: { keepIfStillMatches?: ShareRule }): Promise<void> {
  const copies = await sql`
    SELECT * FROM shared_copies WHERE rule_id = ${ruleId} AND revoked_at IS NULL`;
  for (const copy of copies) {
    if (opts?.keepIfStillMatches && copy.source_kind === "trail") {
      const source = await getOrg(opts.keepIfStillMatches.sourceOrg);
      if (source) {
        const trail = await withOrg(source, currentContext()!.token, () => getTrail(String(copy.source_id)));
        if (trail && ruleMatches(opts.keepIfStillMatches.match, itemFromTrail(trail))) continue;
      }
    }
    await revokeCopy(copy);
  }
}

async function revokeCopy(copy: any): Promise<void> {
  await sql`UPDATE shared_copies SET revoked_at = now() WHERE id = ${copy.id}`;
  const others = await sql`
    SELECT 1 FROM shared_copies
    WHERE target_org = ${copy.target_org}
      AND source_kind = ${copy.source_kind}
      AND source_id = ${copy.source_id}
      AND revoked_at IS NULL
      AND id != ${copy.id}
    LIMIT 1`;
  if (others.length) return;
  const target = await getOrg(Number(copy.target_org));
  const token = currentContext()?.token;
  if (!target || !token) return;
  // Revocation removes the exact copies recorded for an authorized source rule.
  // It remains available after payment/membership loss and grants no target read
  // or general write access to the original source credential.
  const cleanupToken = normalizeToken({ ...token, name: `share-revocation:${copy.rule_id}`, orgId: target.id, role: "agent", canWrite: false });
  await withOrg(target, cleanupToken, async () => {
    await ensureBrain(target);
    if (copy.target_slug) await deleteDigestPage(String(copy.target_slug));
    if (copy.source_kind === "trail") {
      await dataSql()`DELETE FROM trails WHERE id = ${String(copy.source_id)}`.catch(() => {});
    }
  });
}

function parseToolJson(result: any): any {
  const text = result?.content?.find((block: any) => block?.type === "text")?.text;
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function rowToRule(row: any): ShareRule {
  return {
    id: Number(row.id),
    ownerEmail: String(row.owner_email),
    sourceOrg: Number(row.source_org),
    targetOrg: Number(row.target_org),
    // Existing explicitly created standing rules keep their original scope.
    // New requests cannot acquire that scope from an empty/malformed match.
    match: parseShareMatch(row.match, { allowStoredAll: true }),
    level: parseShareLevel(row.level),
    createdAt: new Date(row.created_at).toISOString(),
    pausedAt: row.paused_at ? new Date(row.paused_at).toISOString() : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
  };
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(item => typeof item === "string" ? item.trim() : "").filter(Boolean))];
}

function includesNormalized(list: string[], value: string | null): boolean {
  if (!value) return false;
  const needle = value.toLowerCase();
  return list.some(item => needle === item.toLowerCase() || needle.endsWith(`/${item.toLowerCase()}`) || item.toLowerCase().endsWith(`/${needle}`));
}

function clientFromSlug(slug: string | null | undefined): string | null {
  if (!slug) return null;
  const clean = slug.trim().toLowerCase().replace(/^\/+/, "");
  const m = /^clients?\/([a-z0-9][a-z0-9-]{0,31})(?:\/|$)/.exec(clean);
  return m?.[1] ?? null;
}

function sphereMatches(wanted: string[], actual: string | null): boolean {
  if (!actual) return false;
  const norm = actual.trim().toLowerCase();
  return wanted.some(w => {
    const target = w.trim().toLowerCase();
    if (target === norm) return true;
    if (target === "clients" && norm.startsWith("client:")) return true;
    if (target === "projects" && norm.startsWith("project:")) return true;
    return false;
  });
}

function topicMatches(topics: string[], value: string | null): boolean {
  if (!value) return false;
  const needle = value.toLowerCase();
  return topics.some(topic => {
    const want = topic.toLowerCase();
    return needle === want || needle.endsWith(`/${want}`) || needle.includes(want);
  });
}

export function publicRule(rule: ShareRule) {
  return {
    id: rule.id,
    targetOrg: rule.targetOrg,
    match: rule.match,
    level: rule.level,
    createdAt: rule.createdAt,
    pausedAt: rule.pausedAt,
    expiresAt: rule.expiresAt,
    expired: ruleExpired(rule),
  };
}

export function ruleExpired(rule: Pick<ShareRule, "expiresAt">, now = Date.now()): boolean {
  return Boolean(rule.expiresAt && Date.parse(rule.expiresAt) <= now);
}

// Renewing restarts the 90 days and catches up anything written while the rule
// was expired. Already-shared items were never removed by expiry.
export async function renewShareRule(rule: ShareRule): Promise<ShareRule> {
  const rows = await sql`
    UPDATE share_rules
    SET expires_at = now() + interval '90 days', renewal_notified_at = NULL
    WHERE id = ${rule.id} AND revoked_at IS NULL
    RETURNING *`;
  if (!rows[0]) throw new Error("That sharing rule was stopped.");
  const renewed = rowToRule(rows[0]);
  if (!renewed.pausedAt) {
    await backfillRule(renewed).catch(e => { console.error("[sharing] backfill failed:", failureCode(e)); });
  }
  return renewed;
}

export { publicTrail };
