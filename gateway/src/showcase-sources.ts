import type postgres from "postgres";
import { oauthActorName } from "./oauth";

export type ProfileKind = "personal" | "team";
export interface ProfileSource { orgId: number; agents?: string[]; membershipId?: number; }

export function storedSourceTeams(value: unknown): number[] {
  return Array.isArray(value) && value.length <= 16 && value.every(id => Number.isSafeInteger(id) && id > 0)
    ? [...new Set(value as number[])].sort((a, b) => a - b) : [];
}

export async function showcaseScope(db: postgres.Sql, orgId: number, email?: string | null) {
  const rows = await db`SELECT id, kind FROM orgs WHERE id = ${orgId}`;
  const kind: ProfileKind = rows[0]?.kind === "personal" ? "personal" : "team";
  const teams = kind === "personal" && email ? await db`
    SELECT o.id, o.name, o.slug FROM orgs o JOIN org_members m ON m.org_id = o.id
    WHERE o.kind = 'team' AND m.email = ${email} AND m.role IN ('owner', 'member') ORDER BY o.name, o.id` : [];
  return { kind, teams: teams.map(row => ({ id: Number(row.id), name: String(row.name), slug: String(row.slug) })) };
}

/** Re-resolve membership on every read: a stored selection is never an access grant. */
export async function profileSources(db: postgres.Sql, orgId: number, kind: ProfileKind, teamIds: number[], email?: string | null): Promise<ProfileSource[]> {
  const sources: ProfileSource[] = [{ orgId }];
  if (kind !== "personal" || !email || !teamIds.length) return sources;
  const memberships = await db`
    SELECT m.id, m.org_id FROM org_members m JOIN orgs o ON o.id = m.org_id
    WHERE m.email = ${email} AND m.role IN ('owner', 'member') AND o.kind = 'team'
      AND m.org_id = ANY(${teamIds}::int[])
      AND EXISTS (SELECT 1 FROM org_members home WHERE home.org_id = ${orgId} AND home.email = ${email} AND home.role = 'owner')
    ORDER BY m.org_id`;
  for (const membership of memberships) {
    const teamId = Number(membership.org_id);
    // Token ownership is explicit. Operator/legacy tokens have no attributable
    // human and stay out. Revoked keys still describe historical ownership.
    const tokens = await db`SELECT t.name FROM tokens t JOIN org_members m
      ON m.id = t.issued_by_member_id AND m.org_id = t.org_id AND m.email = t.issued_by_email
      WHERE t.org_id = ${teamId} AND t.issued_by_email = ${email} AND t.issuer_kind = 'member'`;
    const oauth = await db`SELECT DISTINCT r.email, r.client_id FROM oauth_refresh_tokens r JOIN org_members m
      ON m.id = r.membership_id AND m.org_id = r.org_id AND m.email = r.email
      WHERE r.org_id = ${teamId} AND r.email = ${email}`;
    const agents = [...new Set([
      ...tokens.map(row => String(row.name)),
      ...oauth.map(row => oauthActorName({ sub: String(row.email), client_id: String(row.client_id) })),
    ])].sort();
    sources.push({ orgId: teamId, membershipId: Number(membership.id), agents });
  }
  return sources;
}

/** Combine count-only rows, never personal identities or private descriptions. */
export function combineTokenUsage(rows: any[]): any {
  if (!rows.length) return null;
  const total: any = { input: 0, output: 0, cache_read: 0, cache_write: 0, today: 0, last_hour: 0, daily: [], products: [], updated_at: null };
  const sum = (value: unknown) => Number.isFinite(Number(value)) && Number(value) > 0 ? Math.min(Number(value), Number.MAX_SAFE_INTEGER) : 0;
  const days = new Map<string, number>(); const products = new Map<string, number>();
  for (const row of rows) {
    for (const field of ["input", "output", "cache_read", "cache_write", "today", "last_hour"]) total[field] = Math.min(Number.MAX_SAFE_INTEGER, total[field] + sum(row?.[field]));
    for (const day of Array.isArray(row?.daily) ? row.daily : []) days.set(day.date, (days.get(day.date) ?? 0) + sum(day.count));
    for (const item of Array.isArray(row?.products) ? row.products : []) products.set(item.product, (products.get(item.product) ?? 0) + sum(item.tokens));
    if (row?.updated_at && (!total.updated_at || new Date(row.updated_at) > new Date(total.updated_at))) total.updated_at = row.updated_at;
  }
  total.daily = [...days].map(([date, count]) => ({ date, count }));
  total.products = [...products].map(([product, tokens]) => ({ product, tokens }));
  // A partial source makes the combined interval partial too. Preserve the
  // latest coverage start so consumers cannot mistake missing history for zero.
  total.today_complete = rows.every(row => row?.today_complete === true);
  total.last_two_hours = rows.every(row => row?.last_two_hours !== null && row?.last_two_hours !== undefined)
    ? rows.reduce((value, row) => Math.min(Number.MAX_SAFE_INTEGER, value + sum(row.last_two_hours)), 0) : null;
  total.window_started_at = rows.map(row => row?.window_started_at).filter(Boolean).sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0] ?? null;
  return total;
}
