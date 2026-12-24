import type postgres from "postgres";
import { ShowcaseError, SHOWCASE_PAYLOAD_LIMIT, parseShowcaseCardFormat, parseShowcaseCardTheme, parseShowcaseInput, publicActivitySnapshot, renderShowcaseCard, renderShowcasePage, renderShowcasePng, renderUnavailableShowcasePage, sanitizeCardFilenamePart, showcasePresentation, showcaseUrls, validShowcaseSlug, type ShowcaseProfile, type PublicActivity } from "./showcase-view";
export * from "./showcase-view";
import { config, databaseSecurity, dbUrl } from "./config";
import { currentOrg } from "./context";
import { sql } from "./db";
import { hasOauthScope, normalizeToken, type TokenRecord } from "./policies";
import { BillingError, requireHostedWriteAccess } from "./billing";
import { actionLedger } from "./actions";
import { createShowcaseStreamManager } from "./showcase-stream";
import { PRODUCTS, publicActivityLedger } from "./public-activity";
import { tokenUsageSourcesRow } from "./token-usage-history";
import { codingActivitySourcesRow } from "./coding-activity";
import { normalizeProfilePhoto, PROFILE_PHOTO_DATA_PREFIX, showcasePhotoUrl } from "./showcase-photo";
import { profileSources, showcaseScope, storedSourceTeams, type ProfileSource } from "./showcase-sources";
import { currentConnectedProducts } from "./connected-products";
import { AGENT_PRODUCT_ALIASES } from "../../web/agent-product.js";
import { showcaseCategorySql } from "./showcase-categories";
export { normalizeProfilePhoto, PROFILE_PHOTO_MAX_BYTES, PROFILE_PHOTO_SIZE, showcasePhotoUrl } from "./showcase-photo";

const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const PUBLIC_JSON_HEADERS = { ...NO_STORE, "Access-Control-Allow-Origin": "*" };

function owner(token: TokenRecord, write = false): TokenRecord {
  const actor = normalizeToken(token);
  if (actor.role !== "owner" || actor.kind === "oauth" || (currentOrg() && currentOrg()!.id !== actor.orgId) ||
      !hasOauthScope(actor, write ? "memory:write" : "memory:read") || (write && !actor.canWrite)) {
    throw new ShowcaseError("Only a workspace owner can " + (write ? "update" : "view") + " showcase settings", 403);
  }
  return actor;
}

function mapProfile(row: any): ShowcaseProfile {
  // Avoid publishing the workspace name or token identity as implicit defaults.
  if (!row) return { slug: "", displayName: "", bio: "", published: false, showActivity: false, showTokens: true, layout: "studio", highlights: [], photo: null, sourceTeams: [] };
  return { slug: String(row.slug), displayName: String(row.display_name), bio: String(row.bio), photo: row.photo_png ? PROFILE_PHOTO_DATA_PREFIX + Buffer.from(row.photo_png).toString("base64") : null, published: row.published === true, showActivity: row.show_activity === true, showTokens: row.show_tokens !== false, sourceTeams: storedSourceTeams(row.source_teams), ...showcasePresentation({ layout: row.layout, highlights: row.highlights }) };
}

export async function getShowcaseSettings(token: TokenRecord, origin: string, db: postgres.Sql = sql) {
  const actor = owner(token);
  const rows = await db`SELECT slug, display_name, bio, published, show_activity, show_tokens, layout, highlights, photo_png, source_teams, source_owner_email FROM action_profiles WHERE org_id = ${actor.orgId}`;
  const profile = mapProfile(rows[0]);
  const scope = await showcaseScope(db, actor.orgId, actor.email);
  return { profile, scope, urls: showcaseUrls(profile, config.publicUrl || origin), preview: await getOrgActivitySnapshot({ ...profile, kind: scope.kind }, actor.orgId, db, undefined, true, undefined, rows[0]?.source_owner_email) };
}

export async function updateShowcaseSettings(token: TokenRecord, raw: unknown, origin: string, db: postgres.Sql = sql) {
  const actor = owner(token, true);
  let profile = parseShowcaseInput(raw);
  const input = raw as Record<string, unknown>;
  if (profile.published) await requireHostedWriteAccess(actor);
  const photo = typeof profile.photo === "string" ? await normalizeProfilePhoto(profile.photo) : null;
  const scope = await showcaseScope(db, actor.orgId, actor.email);
  if (profile.sourceTeams?.length && (scope.kind !== "personal" || actor.kind !== "session" || !actor.email || profile.sourceTeams.some(id => !scope.teams.some(team => team.id === id)))) throw new ShowcaseError("Choose teams you belong to from your personal workspace", 403);
  try {
    const rows = await db`
      INSERT INTO action_profiles (org_id, slug, display_name, bio, published, show_activity, layout, highlights, photo_png, photo_digest, show_tokens, source_teams, source_owner_email)
      VALUES (${actor.orgId}, ${profile.slug}, ${profile.displayName}, ${profile.bio}, ${profile.published}, ${profile.showActivity === true}, ${profile.layout ?? "studio"}, ${db.json((profile.highlights ?? []) as unknown as postgres.JSONValue)}, ${photo?.bytes ?? null}, ${photo?.digest ?? null}, ${profile.showTokens !== false}, ${db.json(profile.sourceTeams ?? [])}, ${scope.kind === "personal" ? actor.email : null})
      ON CONFLICT (org_id) DO UPDATE SET slug = EXCLUDED.slug, display_name = EXCLUDED.display_name,
        bio = EXCLUDED.bio, published = EXCLUDED.published, show_activity = EXCLUDED.show_activity,
        layout = CASE WHEN ${Object.hasOwn(input, "layout")} THEN EXCLUDED.layout ELSE action_profiles.layout END,
        highlights = CASE WHEN ${Object.hasOwn(input, "highlights")} THEN EXCLUDED.highlights ELSE action_profiles.highlights END,
        photo_png = CASE WHEN ${Object.hasOwn(input, "photo")} THEN EXCLUDED.photo_png ELSE action_profiles.photo_png END,
        photo_digest = CASE WHEN ${Object.hasOwn(input, "photo")} THEN EXCLUDED.photo_digest ELSE action_profiles.photo_digest END,
        show_tokens = CASE WHEN ${Object.hasOwn(input, "showTokens")} THEN EXCLUDED.show_tokens ELSE action_profiles.show_tokens END,
        source_teams = CASE WHEN ${Object.hasOwn(input, "sourceTeams")} THEN EXCLUDED.source_teams ELSE action_profiles.source_teams END,
        source_owner_email = CASE WHEN ${Object.hasOwn(input, "sourceTeams")} THEN EXCLUDED.source_owner_email ELSE action_profiles.source_owner_email END,
        updated_at = now()
      RETURNING slug, display_name, bio, published, show_activity, show_tokens, layout, highlights, photo_png, source_teams, source_owner_email`;
    if (rows[0]) profile = mapProfile(rows[0]);
  } catch (error: any) {
    if (error?.code === "23505") throw new ShowcaseError("That showcase address is already taken", 409);
    throw error;
  }
  // Read the persisted source owner when an old client omits the new field.
  return getShowcaseSettings(actor, origin, db);
}

export async function getPublicActivity(slug: string, db: postgres.Sql = sql, now?: Date): Promise<PublicActivity | null> {
  if (!validShowcaseSlug(slug)) return null;
  return publishedSnapshot(slug, db, now);
}

async function publishedSnapshot(slug: string, db: postgres.Sql, now?: Date, expectedPublication?: string): Promise<PublicActivity | null> {
  const published = await publishedProfile(slug, db);
  if (!published) return null;
  const profile = { ...mapProfile(published), kind: published.profile_kind === "personal" ? "personal" as const : "team" as const };
  const sources = await profileSources(db, Number(published.org_id), profile.kind, profile.sourceTeams ?? [], published.source_owner_email);
  const binding = sourcePublicationKey(published, sources);
  if (expectedPublication && binding !== expectedPublication) return null;
  const snapshotKey = JSON.stringify([binding, sources]);
  const loadActivity = () => getOrgActivitySnapshot(profile, Number(published.org_id), db, now, false, published.photo_digest, published.source_owner_email, sources);
  const activity = now ? await loadActivity() : await coalescedOrgActivitySnapshot(snapshotKey, db, loadActivity);
  // Aggregation can outlive a publication change in another request/instance.
  // Do not return counts read after revocation or from a reassigned public slug.
  const current = await publishedProfile(slug, db);
  if (!current || publicationKey(current) !== publicationKey(published)) return null;
  const currentSources = await profileSources(db, Number(current.org_id), profile.kind, profile.sourceTeams ?? [], current.source_owner_email);
  return sourcePublicationKey(current, currentSources) === binding && JSON.stringify(currentSources) === JSON.stringify(sources) ? activity : null;
}

async function publishedProfile(slug: string, db: postgres.Sql) {
  const profiles = await db`
    SELECT org_id, slug, display_name, bio, published, show_activity, show_tokens, layout, highlights, photo_digest, source_teams, source_owner_email,
      (SELECT kind FROM orgs WHERE id = org_id) AS profile_kind, updated_at::text AS publication_revision FROM action_profiles
    WHERE slug = ${slug} AND published = true`;
  return profiles[0] ?? null;
}

const streamManagers = new WeakMap<postgres.Sql, ReturnType<typeof createShowcaseStreamManager>>();
const activeStreamManagers = new Set<ReturnType<typeof createShowcaseStreamManager>>();
const MAX_CONCURRENT_PUBLIC_SHOWCASE = 4;
let activePublicShowcaseLoads = 0;
const inFlightPublicActivity = new WeakMap<postgres.Sql, Map<string, Promise<PublicActivity | null>>>();
const inFlightSnapshots = new WeakMap<postgres.Sql, Map<string, Promise<PublicActivity>>>();

function coalescedOrgActivitySnapshot(key: string, db: postgres.Sql, load: () => Promise<PublicActivity>): Promise<PublicActivity> {
  let map = inFlightSnapshots.get(db);
  if (!map) { map = new Map(); inFlightSnapshots.set(db, map); }
  const existing = map.get(key);
  if (existing) return existing;
  const promise = load().finally(() => {
    if (map!.get(key) === promise) map!.delete(key);
  });
  map.set(key, promise);
  return promise;
}

export function closeShowcaseStreams(): void {
  for (const manager of activeStreamManagers) manager.close();
  activeStreamManagers.clear();
}

function coalescedPublicActivity(slug: string, db: postgres.Sql): Promise<PublicActivity | null> | null {
  let map = inFlightPublicActivity.get(db);
  if (!map) { map = new Map(); inFlightPublicActivity.set(db, map); }
  const existing = map.get(slug);
  if (existing) return existing;
  if (activePublicShowcaseLoads >= MAX_CONCURRENT_PUBLIC_SHOWCASE) return null;
  activePublicShowcaseLoads++;
  const promise = getPublicActivity(slug, db).finally(() => {
    activePublicShowcaseLoads = Math.max(0, activePublicShowcaseLoads - 1);
    if (map!.get(slug) === promise) map!.delete(slug);
  });
  map.set(slug, promise);
  return promise;
}
function publicationKey(row: any): string {
  // This internal binding never enters the public projection or SSE frames.
  // Keep PostgreSQL's full timestamp precision instead of truncating to JS ms.
  return JSON.stringify([row.org_id, row.publication_revision, row.slug, row.display_name, row.bio, row.photo_digest ?? null, row.show_activity === true, showcasePresentation({ layout: row.layout, highlights: row.highlights }), row.show_tokens !== false, row.profile_kind, row.source_teams, row.source_owner_email]);
}
function sourcePublicationKey(row: any, sources: ProfileSource[]): string {
  // A removed/rejoined membership retires cached stream hubs. New credentials
  // within the same authorized membership can arrive through normal snapshots.
  return JSON.stringify([publicationKey(row), sources.map(source => [source.orgId, source.membershipId ?? null])]);
}
function streams(db: postgres.Sql) {
  let manager = streamManagers.get(db);
  if (!manager) {
    manager = createShowcaseStreamManager({
      publication: async slug => {
        const published = await publishedProfile(slug, db);
        if (!published) return null;
        const kind = published.profile_kind === "personal" ? "personal" : "team";
        const sources = await profileSources(db, Number(published.org_id), kind, storedSourceTeams(published.source_teams), published.source_owner_email);
        return sourcePublicationKey(published, sources);
      },
      snapshot: (slug, expected) => publishedSnapshot(slug, db, undefined, expected),
    }, { pollMs: 10_000, heartbeatMs: 30_000 });
    streamManagers.set(db, manager);
    activeStreamManagers.add(manager);
  }
  return manager;
}

async function getOrgActivitySnapshot(profile: ShowcaseProfile, orgId: number, db: postgres.Sql, now?: Date, preview = false, photoDigest?: string, sourceOwnerEmail?: string | null, resolvedSources?: ProfileSource[]): Promise<PublicActivity> {
  const queryAt = now ?? new Date();
  const start = new Date(Date.UTC(queryAt.getUTCFullYear(), queryAt.getUTCMonth(), queryAt.getUTCDate()) - 83 * 86_400_000).toISOString();
  const end = new Date(Date.UTC(queryAt.getUTCFullYear(), queryAt.getUTCMonth(), queryAt.getUTCDate()) + 86_400_000).toISOString();
  const recent = new Date(queryAt.getTime() - 15 * 60_000).toISOString();
  const sources = resolvedSources ?? await profileSources(db, orgId, profile.kind === "personal" ? "personal" : "team", profile.sourceTeams ?? [], sourceOwnerEmail);
  const hermesAliases = Object.entries(AGENT_PRODUCT_ALIASES).filter(([, product]) => product === "hermes").map(([alias]) => alias);
  const openclawAliases = Object.entries(AGENT_PRODUCT_ALIASES).filter(([, product]) => product === "openclaw").map(([alias]) => alias);
  const knownProducts = Object.keys(PRODUCTS).filter(product => product !== "other");
  const productKey = db`CASE WHEN lower(harness) = ANY(${hermesAliases}::text[]) THEN 'hermes'
    WHEN lower(harness) = ANY(${openclawAliases}::text[]) THEN 'openclaw' ELSE lower(harness) END`;
  let ledger: any;
  let sourceHistory: any;
  for (const source of sources) {
    const part = actionLedger(db, source.orgId, { aggregate: true, agents: source.agents });
    const scoped = db`SELECT ${String(source.orgId) + ":"} || agent AS agent, tool, status, occurred_at, recorded_at, harness FROM (${part}) source_activity`;
    ledger = ledger ? db`${ledger} UNION ALL ${scoped}` : scoped;
    // Optional source metadata can be omitted on a lifecycle's terminal row.
    // Collapse per (source, agent) without adding rows to logical counts.
    const sourceScope = source.agents ? db`AND agent = ANY(${source.agents}::text[])` : db``;
    const history = db`SELECT agent, harness, recorded_at, occurred_at FROM (
      SELECT DISTINCT ON (agent) ${String(source.orgId) + ":"} || agent AS agent, harness, recorded_at, occurred_at
      FROM action_events WHERE org_id = ${source.orgId} ${sourceScope} AND harness IS NOT NULL
        AND ${productKey} = ANY(${knownProducts}::text[])
      ORDER BY agent, recorded_at DESC, occurred_at DESC, ${productKey} COLLATE "C"
    ) source_latest`;
    sourceHistory = sourceHistory ? db`${sourceHistory} UNION ALL ${history}` : history;
  }
  // This query returns aggregates. The optional ledger below passes through a
  // separate closed projection before any event enters a public response.
  const aggregateRowsPromise = db`
    WITH ledger AS MATERIALIZED (${ledger}), bounds AS (SELECT ${recent}::timestamptz AS recent_cutoff), tool_counts AS (
      SELECT tool, count(*) AS count FROM ledger GROUP BY tool
    ), categories AS (
      SELECT ${showcaseCategorySql(db)} AS category, sum(count) AS count FROM tool_counts GROUP BY 1
    ), days AS (
      SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date, count(*) AS count
      FROM ledger WHERE occurred_at >= ${start}::timestamptz AND occurred_at < ${end}::timestamptz
      GROUP BY 1
    ), latest_products AS (
      -- A connection can correct an old product label without outvoting its
      -- history. Unidentified receipts never erase its last known product.
      SELECT DISTINCT ON (agent) agent, ${productKey} AS product
      FROM (SELECT agent, harness, recorded_at, occurred_at FROM ledger UNION ALL ${sourceHistory}) source_history
      WHERE ${productKey} = ANY(${knownProducts}::text[])
      ORDER BY agent, recorded_at DESC, occurred_at DESC, ${productKey} COLLATE "C"
    ), agent_products AS (
      -- Source-history rows never change the logical action count.
      SELECT ledger.agent, latest_products.product, count(*) AS actions
      FROM ledger LEFT JOIN latest_products ON latest_products.agent = ledger.agent
      GROUP BY ledger.agent, latest_products.product
    ), working_agent_products AS (
      SELECT DISTINCT ON (agent) agent, ${productKey} AS product
      FROM ledger CROSS JOIN bounds WHERE status = 'running' AND recorded_at >= bounds.recent_cutoff
      ORDER BY agent, recorded_at DESC, occurred_at DESC
    ), working_products AS (
      SELECT coalesce(product, 'other') AS product, count(*) AS agents FROM working_agent_products GROUP BY 1
    ), products AS (
      SELECT coalesce(product, 'other') AS product, count(*) AS agents, sum(actions) AS actions
      FROM agent_products GROUP BY 1
    ) SELECT count(*) AS total_actions,
      count(*) FILTER (WHERE status = 'completed') AS completed_actions,
      count(*) FILTER (WHERE status = 'failed') AS failed_actions,
      count(*) FILTER (WHERE status = 'running') AS running_actions,
      count(*) FILTER (WHERE tool = 'agent.task' AND status = 'completed') AS completed_tasks,
      count(DISTINCT agent) AS active_agents,
      count(DISTINCT (occurred_at AT TIME ZONE 'UTC')::date) AS active_days,
      max(occurred_at) AS updated_at,
      count(DISTINCT agent) FILTER (WHERE status = 'running' AND recorded_at >= bounds.recent_cutoff) AS working_agents,
      count(DISTINCT agent) FILTER (WHERE recorded_at >= bounds.recent_cutoff) AS recently_active_agents,
      count(DISTINCT agent) FILTER (WHERE status = 'completed') AS completed_agents,
      count(DISTINCT agent) FILTER (WHERE status = 'failed') AS failed_agents,
      count(*) FILTER (WHERE status = 'running' AND recorded_at >= bounds.recent_cutoff) AS working_actions,
      count(*) FILTER (WHERE status = 'running' AND recorded_at < bounds.recent_cutoff) AS stale_actions,
      max(recorded_at) AS last_activity_at,
      min(recorded_at) FILTER (WHERE status = 'running' AND recorded_at >= bounds.recent_cutoff) AS oldest_working_at,
      (SELECT coalesce(json_agg(days ORDER BY date), '[]'::json) FROM days) AS daily,
      (SELECT coalesce(json_agg(categories), '[]'::json) FROM categories) AS tools,
      (SELECT coalesce(json_agg(products), '[]'::json) FROM products) AS products,
      (SELECT coalesce(json_agg(working_products), '[]'::json) FROM working_products) AS working_products
    FROM ledger CROSS JOIN bounds`;
  // Two bounded parallel waves (<= 3 queries each) protect the 8-connection Cloud Run pool
  // and preserve ordering so receipts arriving during the aggregate read are included in events.
  const [rows, connectedProducts] = await Promise.all([
    aggregateRowsPromise,
    currentConnectedProducts(db, sources, queryAt),
  ]);
  const eventsPromise = profile.showActivity === true || preview
    ? Promise.all(sources.map(async source => (await publicActivityLedger(db, source.orgId, source.agents)).map(row => ({ ...row, agent: `${source.orgId}:${row.agent}` })))).then(parts => parts.flat())
    : Promise.resolve([]);
  // Hidden token counters are never read for a public snapshot.
  const tokensPromise = profile.showTokens !== false || preview ? tokenUsageSourcesRow(db, sources, queryAt) : Promise.resolve(null);
  const [events, tokens, coding] = await Promise.all([
    eventsPromise,
    tokensPromise,
    codingActivitySourcesRow(db, sources, start, end),
  ]);
  // Receipts may arrive while these reads are pending. Observe after the reads
  // so a newly received running event is not mistaken for a future timestamp.
  // An explicitly supplied clock remains fixed for deterministic callers.
  const observedAt = now ?? new Date();
  // A stable deployment secret keeps public IDs opaque across polls/restarts.
  // Legacy self-hosted installs use their existing server-only database URL.
  return publicActivitySnapshot(profile, rows[0], observedAt, { rows: events, scope: `${orgId}:${profile.slug}`, key: databaseSecurity.tenantCredentialKey || dbUrl("engram_gateway"), preview, tokens, coding, connectedProducts, photoUrl: preview ? profile.photo ?? null : showcasePhotoUrl(profile.slug, photoDigest) });
}

async function readProfileBody(req: Request): Promise<string> {
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > SHOWCASE_PAYLOAD_LIMIT) {
        await reader.cancel();
        throw new ShowcaseError("Profile payload is too large", 413);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally { reader.releaseLock(); }
}

export async function handleShowcaseApi(req: Request, token: TokenRecord, db: postgres.Sql = sql): Promise<Response> {
  const origin = new URL(req.url).origin;
  try {
    if (req.method === "GET") return Response.json(await getShowcaseSettings(token, origin, db), { headers: NO_STORE });
    if (req.method !== "PUT") return Response.json({ error: "method not allowed" }, { status: 405, headers: { ...NO_STORE, Allow: "GET, PUT" } });
    // Check identity before reading untrusted input or revealing validation errors.
    owner(token, true);
    if (Number(req.headers.get("content-length")) > SHOWCASE_PAYLOAD_LIMIT) throw new ShowcaseError("Profile payload is too large", 413);
    const raw = await readProfileBody(req);
    let input: unknown;
    try { input = JSON.parse(raw); } catch { throw new ShowcaseError("Expected a profile object"); }
    return Response.json(await updateShowcaseSettings(token, input, origin, db), { headers: NO_STORE });
  } catch (error) {
    if (error instanceof BillingError) return Response.json({ error: error.message }, { status: error.status, headers: NO_STORE });
    if (error instanceof ShowcaseError) return Response.json({ error: error.message }, { status: error.status, headers: NO_STORE });
    console.error("[showcase] settings unavailable");
    return Response.json({ error: "Showcase settings are temporarily unavailable" }, { status: 503, headers: NO_STORE });
  }
}

async function publicPhoto(req: Request, slug: string, version: string | null, db: postgres.Sql): Promise<Response> {
  const headers = { ...NO_STORE, "Content-Type": "image/png", "Cross-Origin-Resource-Policy": "cross-origin" };
  const missing = () => new Response(null, { status: 404, headers: { ...NO_STORE, "X-Robots-Tag": "noindex" } });
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { ...NO_STORE, Allow: "GET, HEAD" } });
  if (!validShowcaseSlug(slug) || !version || !/^[a-f0-9]{64}$/.test(version)) return missing();
  const published = await publishedProfile(slug, db);
  if (!published || published.photo_digest !== version) return missing();
  const binding = publicationKey(published);
  const rows = await db`SELECT photo_png FROM action_profiles WHERE slug = ${slug} AND published = true AND photo_digest = ${version} AND org_id = ${Number(published.org_id)}`;
  const bytes = rows[0]?.photo_png;
  if (!bytes) return missing();
  // An unpublish, rename, replacement, or slug reassignment during this read
  // must retire the old image just as it retires JSON and SSE projections.
  const current = await publishedProfile(slug, db);
  if (!current || publicationKey(current) !== binding) return missing();
  return new Response(req.method === "HEAD" ? null : bytes, { headers: { ...headers, "Content-Length": String(bytes.byteLength) } });
}

// The share card embeds the published photo; any failure just leaves it out.
async function cardPhoto(slug: string, db: postgres.Sql): Promise<Uint8Array | null> {
  try {
    const rows = await db`SELECT photo_png FROM action_profiles WHERE slug = ${slug} AND published = true AND photo_digest IS NOT NULL`;
    return rows[0]?.photo_png ?? null;
  } catch { return null; }
}

export async function handlePublicShowcase(req: Request, db: postgres.Sql = sql): Promise<Response | null> {
  const url = new URL(req.url);
  const photo = /^\/api\/public\/activity\/([^/]+)\/photo\.png$/.exec(url.pathname);
  if (photo) {
    try { return await publicPhoto(req, photo[1], url.searchParams.get("v"), db); }
    catch { return new Response("Photo is temporarily unavailable", { status: 503, headers: NO_STORE }); }
  }
  const stream = /^\/api\/public\/activity\/([^/]+)\/stream$/.exec(url.pathname);
  if (stream) return streams(db).handle(req, stream[1]);
  const api = /^\/api\/public\/activity\/([^/]+)(\/card\.(?:svg|png))?$/.exec(url.pathname);
  const page = /^\/u\/([^/]+)$/.exec(url.pathname);
  if (!api && !page) return null;
  const headers = api && !api[2] ? PUBLIC_JSON_HEADERS : NO_STORE;
  if (req.method === "OPTIONS" && api && !api[2]) return new Response(null, {
    status: 204, headers: { ...headers, "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS" },
  });
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
  try {
    const slug = (api ?? page)![1];
    const load = coalescedPublicActivity(slug, db);
    if (!load) return new Response("Activity is busy; retry shortly", { status: 503, headers: { ...headers, "Retry-After": "2" } });
    const activity = await load;
    if (!activity) return new Response(req.method === "HEAD" ? null : page ? renderUnavailableShowcasePage() : "Not Found", { status: 404, headers: { ...headers, "X-Robots-Tag": "noindex", "Content-Type": page ? "text/html; charset=utf-8" : "text/plain; charset=utf-8" } });
    if (api && !api[2]) return new Response(req.method === "HEAD" ? null : JSON.stringify(activity), { headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
    const card = Boolean(api?.[2]);
    const format = card ? parseShowcaseCardFormat(url.searchParams.get("format")) : "og";
    const theme = card ? parseShowcaseCardTheme(url.searchParams.get("theme")) : "dark";
    if (card && (!format || !theme)) {
      return new Response(!format ? "Unsupported card format" : "Unsupported card theme", { status: 400, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
    }
    const isPng = Boolean(card && api![2].endsWith("png"));
    const cardOptions = card && req.method !== "HEAD" ? { origin: config.publicUrl || url.origin, photo: activity.profile.photoUrl ? await cardPhoto((api ?? page)![1], db) : null, format: format!, theme: theme! } : {};
    const body = req.method === "HEAD" ? null : card ? (isPng ? new Uint8Array(await renderShowcasePng(activity, cardOptions)) : renderShowcaseCard(activity, cardOptions)) : renderShowcasePage(activity, config.publicUrl || url.origin);
    const download = card && url.searchParams.get("download") === "1";
    const filename = download ? `edith-${sanitizeCardFilenamePart(activity.profile.slug)}-${format}-${theme}.${isPng ? "png" : "svg"}` : null;
    return new Response(body, {
      headers: {
        ...headers,
        "Content-Type": card ? (isPng ? "image/png" : "image/svg+xml; charset=utf-8") : "text/html; charset=utf-8",
        ...(filename ? { "Content-Disposition": `attachment; filename="${filename}"` } : {}),
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
      },
    });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String((error as any).code)
      : error instanceof Error ? error.name : "error";
    console.error("[showcase] public activity unavailable", code);
    return new Response("Activity is temporarily unavailable", { status: 503, headers });
  }
}
