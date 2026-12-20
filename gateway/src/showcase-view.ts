import { publicActivityEvents, PRODUCTS, type PublicActivityEvent } from "./public-activity";
import { compactNumber } from "./compact-number";
import { canonicalAgentProduct } from "../../web/agent-product.js";
import { showcaseCardVersion } from "./showcase-card";
export {
  SHOWCASE_CARD_FORMATS,
  SHOWCASE_CARD_THEMES,
  parseShowcaseCardFormat,
  parseShowcaseCardTheme,
  renderShowcaseCard,
  renderShowcasePng,
  sanitizeCardFilenamePart,
  showcaseCardVersion,
  type RenderShowcaseCardOptions,
  type ShowcaseCardFormat,
  type ShowcaseCardFormatSpec,
  type ShowcaseCardTheme,
} from "./showcase-card";
import { SHOWCASE_CATEGORIES } from "./showcase-categories";
import { loadingTreeHtml, profileLoadingTree } from "../../web/loading-pattern.js";
export { SHOWCASE_CATEGORIES, showcaseCategory } from "./showcase-categories";

export type ShowcaseLayout = "studio" | "field-notes";
export interface ShowcaseHighlight { title: string; body: string; url: string; }

export interface ShowcaseProfile {
  slug: string;
  displayName: string;
  bio: string;
  published: boolean;
  showActivity?: boolean;
  /** Public token counters; defaults to true, including for existing profiles. */
  showTokens?: boolean;
  layout?: ShowcaseLayout;
  highlights?: ShowcaseHighlight[];
  photo?: string | null;
  /** Explicit team sources for the personal owner's activity. Never public. */
  sourceTeams?: number[];
  /** Derived from the workspace, never accepted as an input field. */
  kind?: "personal" | "team";
}

export interface PublicActivity {
  profile: Pick<ShowcaseProfile, "slug" | "displayName" | "bio"> & { kind: "personal" | "team"; layout: ShowcaseLayout; highlights: ShowcaseHighlight[]; photoUrl: string | null };
  stats: {
    totalActions: number;
    completedActions: number;
    failedActions: number;
    runningActions: number;
    activeAgents: number;
    activeDays: number;
    /** Latest agent.task reports whose status is completed. */
    completedTasks: number;
  };
  daily: { date: string; count: number }[];
  tools: { category: string; count: number }[];
  agents: { product: string; label: string; agents: number; actions: number }[];
  /** Currently authorized product associations, not historical workers or live presence. */
  connectedProducts: { product: string; label: string }[];
  updatedAt: string | null;
  activity: { enabled: boolean; events: PublicActivityEvent[] };
  tokens: PublicTokens;
  coding: PublicCoding;
  live: {
    workingAgents: number;
    recentlyActiveAgents: number;
    completedAgents: number;
    failedAgents: number;
    workingActions: number;
    staleActions: number;
    lastActivityAt: string | null;
    checkedAt: string;
    freshnessSeconds: 900;
    workingProducts: { product: string; label: string; agents: number }[];
    /** Earliest running receipt's freshness deadline; revalidate after it. */
    workingUntil: string | null;
  };
}

export interface PublicCoding {
  available: boolean;
  partial: boolean;
  total: number;
  edits: number;
  commands: number;
  reads: number;
  searches: number;
  daily: { date: string; count: number }[];
  agents: { product: string; label: string; count: number }[];
  firstDay: string | null;
  lastDay: string | null;
  updatedAt: string | null;
  source: "local-session-logs";
}

// Token counts come from session logs or account usage exports via the connector.
// Edith does not observe them. When the owner hides them, every number is 0.
export interface PublicTokens {
  enabled: boolean;
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  today: number;
  lastHour: number;
  lastTwoHours: number | null;
  todayComplete: boolean;
  windowStartedAt: string | null;
  daily: { date: string; count: number }[];
  agents: { product: string; label: string; tokens: number }[];
  updatedAt: string | null;
  source: "local-session-logs";
  history: {
    available: boolean;
    daily: { date: string; count: number }[];
    today: number;
    datedTokens: number;
    undatedTokens: number;
    firstDay: string | null;
    lastDay: string | null;
    updatedAt: string | null;
    source: "local-session-logs";
  };
}

export class ShowcaseError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const PROFILE_FIELDS = new Set(["slug", "displayName", "bio", "published", "showActivity", "showTokens", "layout", "highlights", "photo", "sourceTeams"]);
const HIGHLIGHT_FIELDS = new Set(["title", "body", "url"]);
// Text/presentation budget plus one bounded 512 KiB PNG encoded as base64.
export const SHOWCASE_PAYLOAD_LIMIT = 32_768 + Math.ceil(512 * 1024 / 3) * 4 + 64;
const CATEGORY_SET = new Set<string>(SHOWCASE_CATEGORIES);

export function validShowcaseSlug(value: unknown): value is string {
  return typeof value === "string" && /^(?=.{3,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

function parseHighlights(value: unknown): ShowcaseHighlight[] {
  if (!Array.isArray(value) || value.length > 3) throw new ShowcaseError("Choose up to three profile highlights");
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => !HIGHLIGHT_FIELDS.has(key))) throw new ShowcaseError(`Highlight ${index + 1} has unknown or invalid fields`);
    if (typeof item.title !== "string" || !item.title.trim() || item.title.trim().length > 80) throw new ShowcaseError(`Highlight ${index + 1} needs a title from 1 to 80 characters`);
    if (typeof item.body !== "string" || item.body.trim().length > 600) throw new ShowcaseError(`Highlight ${index + 1} text must be at most 600 characters`);
    if (item.url !== undefined && typeof item.url !== "string") throw new ShowcaseError(`Highlight ${index + 1} link must be an HTTP or HTTPS URL`);
    const url = (item.url || "").trim();
    if (url.length > 2048 || /[\u0000-\u001f\u007f]/.test(url)) throw new ShowcaseError(`Highlight ${index + 1} link must be at most 2,048 characters without control characters`);
    if (url) {
      if (!/^https?:\/\//i.test(url)) throw new ShowcaseError(`Highlight ${index + 1} link must be an absolute HTTP or HTTPS URL`);
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw new ShowcaseError(`Highlight ${index + 1} link must be an HTTP or HTTPS URL`); }
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new ShowcaseError(`Highlight ${index + 1} link must use HTTP or HTTPS without credentials`);
    }
    return { title: item.title.trim(), body: item.body.trim(), url };
  });
}

// Legacy rows have no presentation fields. Corrupt stored highlights must not
// introduce unsafe links or arbitrary record fields into the public projection.
export function showcasePresentation(value: { layout?: unknown; highlights?: unknown }): { layout: ShowcaseLayout; highlights: ShowcaseHighlight[] } {
  let highlights: ShowcaseHighlight[] = [];
  try { highlights = parseHighlights(value.highlights ?? []); } catch { /* Invalid stored highlights stay out of the projection. */ }
  return { layout: value.layout === "field-notes" ? "field-notes" : "studio", highlights };
}

export function parseShowcaseInput(value: unknown): ShowcaseProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ShowcaseError("Expected a profile object");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !PROFILE_FIELDS.has(key))) throw new ShowcaseError("Unknown profile field");
  if (!validShowcaseSlug(input.slug)) throw new ShowcaseError("Use 3–48 lowercase letters, numbers, or single hyphens for your address");
  if (typeof input.displayName !== "string" || input.displayName.trim().length > 80) throw new ShowcaseError("Display name must be at most 80 characters");
  if (typeof input.bio !== "string" || input.bio.trim().length > 160) throw new ShowcaseError("Bio must be at most 160 characters");
  if (typeof input.published !== "boolean") throw new ShowcaseError("published must be true or false");
  if (input.showActivity !== undefined && typeof input.showActivity !== "boolean") throw new ShowcaseError("showActivity must be true or false");
  if (input.showTokens !== undefined && typeof input.showTokens !== "boolean") throw new ShowcaseError("showTokens must be true or false");
  if (Object.hasOwn(input, "sourceTeams") && (!Array.isArray(input.sourceTeams) || input.sourceTeams.length > 16 || input.sourceTeams.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(input.sourceTeams).size !== input.sourceTeams.length)) throw new ShowcaseError("Choose up to 16 different teams for your personal profile");
  if (Object.hasOwn(input, "layout") && !["studio", "field-notes"].includes(input.layout as string)) throw new ShowcaseError("Choose the Studio or Field notes profile layout");
  const highlights = Object.hasOwn(input, "highlights") ? parseHighlights(input.highlights) : [];
  if (Object.hasOwn(input, "photo") && input.photo !== null && (typeof input.photo !== "string" || !input.photo.startsWith("data:image/png;base64,") || input.photo.length > Math.ceil(512 * 1024 / 3) * 4 + 22)) throw new ShowcaseError("Choose a PNG profile photo, up to 512 KB");
  return { slug: input.slug, displayName: input.displayName.trim(), bio: input.bio.trim(), published: input.published, showActivity: input.showActivity === true, ...(Object.hasOwn(input, "showTokens") ? { showTokens: input.showTokens as boolean } : {}), layout: input.layout === "field-notes" ? "field-notes" : "studio", highlights, ...(Object.hasOwn(input, "photo") ? { photo: input.photo as string | null } : {}), ...(Object.hasOwn(input, "sourceTeams") ? { sourceTeams: [...input.sourceTeams as number[]].sort((a, b) => a - b) } : {}) };
}

export function showcaseUrls(profile: ShowcaseProfile, origin: string) {
  const base = origin.replace(/\/$/, "");
  return profile.slug ? {
    page: `${base}/u/${profile.slug}`,
    json: `${base}/api/public/activity/${profile.slug}`,
    card: `${base}/api/public/activity/${profile.slug}/card.png`,
    stream: `${base}/api/public/activity/${profile.slug}/stream`,
  } : { page: null, json: null, card: null, stream: null };
}

function count(value: unknown): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

// Token sums can exceed what count() accepts; clamp instead of zeroing.
function tokenCount(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(Math.floor(number), Number.MAX_SAFE_INTEGER) : 0;
}

function dailySeries(rows: unknown, today: Date, parse: (value: unknown) => number): { date: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const day of Array.isArray(rows) ? rows : []) {
    if (typeof day?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day.date)) counts.set(day.date, parse(day.count));
  }
  return Array.from({ length: 84 }, (_, index) => {
    const date = new Date(today.getTime() - (83 - index) * 86_400_000).toISOString().slice(0, 10);
    return { date, count: counts.get(date) ?? 0 };
  });
}

// `row` is the aggregate from token-usage.ts. Pass null to publish nothing.
export function publicTokens(enabled: boolean, row: any, today: Date): PublicTokens {
  const source = row && typeof row === "object" ? row : {};
  const counts = { input: tokenCount(source.input), output: tokenCount(source.output), cacheRead: tokenCount(source.cache_read), cacheWrite: tokenCount(source.cache_write) };
  // Known product keys only; anything else is grouped as "other", never named.
  const products = new Map<string, number>();
  for (const item of Array.isArray(source.products) ? source.products : []) {
    const candidate = canonicalAgentProduct(item?.product);
    const key = candidate && Object.hasOwn(PRODUCTS, candidate) ? candidate : "other";
    products.set(key, (products.get(key) ?? 0) + tokenCount(item?.tokens));
  }
  const updated = source.updated_at ? new Date(source.updated_at) : null;
  const windowStarted = source.window_started_at ? new Date(source.window_started_at) : null;
  const total = Math.min(Number.MAX_SAFE_INTEGER, counts.input + counts.output + counts.cacheRead + counts.cacheWrite);
  const historyAvailable = source.history_available === true;
  const datedTokens = Math.min(total, tokenCount(source.history_dated_tokens));
  const historyUpdated = source.history_updated_at ? new Date(source.history_updated_at) : null;
  const historyDay = (value: unknown) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const at = new Date(value + "T00:00:00.000Z");
    return Number.isFinite(at.getTime()) && at <= today && at.toISOString().slice(0,10) === value ? value : null;
  };
  return {
    enabled,
    total,
    ...counts,
    today: tokenCount(source.today), lastHour: tokenCount(source.last_hour),
    lastTwoHours: source.last_two_hours == null ? null : tokenCount(source.last_two_hours),
    todayComplete: row ? source.today_complete !== false : false,
    windowStartedAt: windowStarted && Number.isFinite(windowStarted.getTime()) ? windowStarted.toISOString() : null,
    daily: row ? dailySeries(source.daily, today, tokenCount) : [],
    agents: [...products].filter(([, tokens]) => tokens > 0).map(([product, tokens]) => ({ product, label: PRODUCTS[product], tokens }))
      .sort((a, b) => Number(a.product === "other") - Number(b.product === "other") || b.tokens - a.tokens || a.product.localeCompare(b.product)),
    updatedAt: updated && Number.isFinite(updated.getTime()) ? updated.toISOString() : null,
    source: "local-session-logs",
    history: {
      available: historyAvailable,
      daily: historyAvailable ? dailySeries(source.history_daily,today,tokenCount) : [],
      today: historyAvailable ? tokenCount(source.history_today) : 0,
      datedTokens,
      undatedTokens: Math.max(0,total - datedTokens),
      firstDay: historyAvailable ? historyDay(source.history_first_day) : null,
      lastDay: historyAvailable ? historyDay(source.history_last_day) : null,
      updatedAt: historyAvailable && historyUpdated && Number.isFinite(historyUpdated.getTime()) ? historyUpdated.toISOString() : null,
      source: "local-session-logs",
    },
  };
}

/** Native log counts remain separate from audit calls and explicit task reports. */
export function publicCoding(row: any, today: Date): PublicCoding {
  const available = row?.available === true;
  const source = available ? row : {};
  const edits = count(source.edits), commands = count(source.commands), reads = count(source.reads), searches = count(source.searches);
  const total = Math.min(Number.MAX_SAFE_INTEGER, edits + commands + reads + searches);
  const products = new Map<string, number>();
  for (const item of Array.isArray(source.products) ? source.products : []) {
    if (item?.product === "claude-code" || item?.product === "codex") products.set(item.product, (products.get(item.product) ?? 0) + count(item.count));
  }
  const day = (value: unknown) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value && parsed <= today ? value : null;
  };
  const updated = source.updated_at ? new Date(source.updated_at) : null;
  return {
    available, partial: available && source.partial === true, total, edits, commands, reads, searches,
    daily: available ? dailySeries(source.daily, today, count) : [],
    agents: [...products].map(([product, count]) => ({ product, label: PRODUCTS[product], count })).sort((a, b) => b.count - a.count || a.product.localeCompare(b.product)),
    firstDay: day(source.first_day), lastDay: day(source.last_day),
    updatedAt: updated && Number.isFinite(updated.getTime()) ? updated.toISOString() : null,
    source: "local-session-logs",
  };
}

export function publicActivitySnapshot(profile: ShowcaseProfile, row: any = {}, now = new Date(), eventSource: { rows?: unknown; scope?: string; key?: string; preview?: boolean; photoUrl?: string | null; tokens?: unknown; coding?: unknown; connectedProducts?: unknown } = {}): PublicActivity {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const daily = dailySeries(row.daily, today, count);
  // Like activity events, the owner's private preview shows what would publish.
  const showTokens = profile.showTokens !== false;
  const categories = new Map<string, number>();
  for (const tool of Array.isArray(row.tools) ? row.tools : []) {
    const category = CATEGORY_SET.has(tool?.category) ? tool.category : "other";
    categories.set(category, (categories.get(category) ?? 0) + count(tool?.count));
  }
  // Known product keys only; anything else is grouped as "other", never named.
  const products = new Map<string, { agents: number; actions: number }>();
  for (const item of Array.isArray(row.products) ? row.products : []) {
    const candidate = canonicalAgentProduct(item?.product);
    const key = candidate && Object.hasOwn(PRODUCTS, candidate) ? candidate : "other";
    const total = products.get(key) ?? { agents: 0, actions: 0 };
    total.agents += count(item?.agents); total.actions += count(item?.actions);
    products.set(key, total);
  }
  const last = row.updated_at ? new Date(row.updated_at) : null;
  const received = row.last_activity_at ? new Date(row.last_activity_at) : null;
  const oldestWorking = row.oldest_working_at ? new Date(row.oldest_working_at) : null;
  const workingDeadline = oldestWorking && Number.isFinite(oldestWorking.getTime()) && oldestWorking.getTime() <= now.getTime() && oldestWorking.getTime() + 900_000 > now.getTime() ? new Date(oldestWorking.getTime() + 900_000).toISOString() : null;
  const workingProducts = new Map<string, number>();
  for (const item of Array.isArray(row.working_products) ? row.working_products : []) {
    const candidate = canonicalAgentProduct(item?.product);
    const product = candidate && Object.hasOwn(PRODUCTS, candidate) ? candidate : "other";
    workingProducts.set(product, (workingProducts.get(product) ?? 0) + count(item?.agents));
  }
  const connected = new Set<string>();
  for (const item of Array.isArray(eventSource.connectedProducts) ? eventSource.connectedProducts : []) {
    const product = canonicalAgentProduct(item?.product);
    // Never accept supplied labels or turn malformed/private objects into a
    // public identity. The authority query explicitly supplies generic rows.
    if (product && Object.hasOwn(PRODUCTS, product)) connected.add(product);
  }
  return {
    profile: { slug: profile.slug, displayName: profile.displayName, bio: profile.bio, kind: profile.kind === "personal" ? "personal" : "team", ...showcasePresentation(profile), photoUrl: eventSource.photoUrl ?? null },
    stats: {
      totalActions: count(row.total_actions), completedActions: count(row.completed_actions),
      failedActions: count(row.failed_actions), runningActions: count(row.running_actions),
      activeAgents: count(row.active_agents), activeDays: count(row.active_days),
      completedTasks: count(row.completed_tasks),
    },
    daily,
    tools: [...categories].filter(([, total]) => total > 0).map(([category, total]) => ({ category, count: total }))
      .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)),
    agents: [...products].filter(([, total]) => total.agents > 0)
      .map(([product, total]) => ({ product, label: PRODUCTS[product], ...total }))
      .sort((a, b) => Number(a.product === "other") - Number(b.product === "other") || b.agents - a.agents || b.actions - a.actions || a.product.localeCompare(b.product)),
    connectedProducts: [...connected].sort((a, b) => Number(a === "other") - Number(b === "other") || a.localeCompare(b))
      .map(product => ({ product, label: PRODUCTS[product] })),
    updatedAt: last && Number.isFinite(last.getTime()) ? last.toISOString() : null,
    activity: { enabled: profile.showActivity === true, events: publicActivityEvents(eventSource.rows, { enabled: profile.showActivity === true || eventSource.preview === true, scope: eventSource.scope || "", key: eventSource.key || "", now }) },
    tokens: publicTokens(showTokens, showTokens || eventSource.preview === true ? eventSource.tokens ?? {} : null, today),
    coding: publicCoding(eventSource.coding, today),
    live: {
      workingAgents: count(row.working_agents), recentlyActiveAgents: count(row.recently_active_agents),
      completedAgents: count(row.completed_agents), failedAgents: count(row.failed_agents),
      workingActions: count(row.working_actions), staleActions: count(row.stale_actions),
      lastActivityAt: received && Number.isFinite(received.getTime()) ? received.toISOString() : null,
      checkedAt: now.toISOString(), freshnessSeconds: 900,
      workingUntil: workingDeadline,
      workingProducts: [...workingProducts].filter(([, agents]) => agents > 0)
        .map(([product, agents]) => ({ product, label: PRODUCTS[product], agents }))
        .sort((a, b) => b.agents - a.agents || a.product.localeCompare(b.product)),
    },
  };
}

export function escapeShowcaseHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

// Only a published, enabled, non-zero total appears in page text and cards.
function publishedTokenTotal(activity: PublicActivity): number {
  return activity.tokens?.enabled === true && activity.tokens.total > 0 ? activity.tokens.total : 0;
}

export function renderShowcasePage(activity: PublicActivity, origin: string): string {
  const { profile } = activity;
  const urls = showcaseUrls({ ...profile, published: true }, origin);
  const title = `${profile.displayName || profile.slug} · Agent activity`;
  const tokens = publishedTokenTotal(activity);
  const actions = activity.stats.totalActions.toLocaleString("en-US");
  // Token totals are agent-reported, so the description names their source.
  const description = profile.bio || (tokens
    ? `${compactNumber(tokens)} reported agent tokens and ${actions} agent actions, connected through Edith.`
    : `${actions} agent actions, connected through Edith.`);
  const summary = [...(tokens ? [`${compactNumber(tokens)} tokens`] : []), `${actions} actions`, `${activity.stats.activeAgents.toLocaleString("en-US")} agents`].join(" · ");
  const imageAlt = `${profile.displayName || profile.slug} on Edith — ${summary}`;
  const ogImageUrl = `${urls.card!}?v=${showcaseCardVersion(activity)}`;
  const escape = escapeShowcaseHtml;
  return `<!doctype html>
<html lang="en" data-design-system="signal"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><meta name="description" content="${escape(description)}">
<link rel="canonical" href="${escape(urls.page!)}"><meta property="og:site_name" content="Edith"><meta property="og:type" content="profile">
<meta property="og:title" content="${escape(title)}"><meta property="og:description" content="${escape(description)}">
<meta property="og:url" content="${escape(urls.page!)}"><meta property="og:image" content="${escape(ogImageUrl)}">
<meta property="og:image:type" content="image/png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${escape(imageAlt)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${escape(title)}">
<meta name="twitter:description" content="${escape(description)}"><meta name="twitter:image" content="${escape(ogImageUrl)}">
<meta name="twitter:image:alt" content="${escape(imageAlt)}">
<link rel="icon" href="/favicon.svg?v=edith2" type="image/svg+xml" sizes="any"><link rel="icon" href="/favicon.ico?v=edith2" type="image/x-icon" sizes="16x16 32x32 48x48"><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=edith2" sizes="180x180">
<script src="/theme.js"></script><link rel="stylesheet" href="/design-system.css"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/showcase.css"><link rel="stylesheet" href="/app-theme.css"><script type="module" src="/showcase.js"></script>
</head><body><div id="public-showcase" data-slug="${escape(profile.slug)}"><a class="ds-button ds-skip-link" href="#main">Skip to content</a><header class="public-header"><a class="wordmark" href="/" aria-label="Edith home"><img class="brand-mark" src="/brand/engram-mark.svg" width="32" height="32" alt="">edith</a><a class="ds-button public-header-cta" href="/">Make your own</a></header><main class="public-page" id="main" tabindex="-1">${loadingTreeHtml(profileLoadingTree())}<noscript><section class="public-showcase-fallback"><p>edith</p><h1>${escape(profile.displayName || profile.slug)}</h1><p>${escape(description)}</p><p>${escape(summary)}</p></section></noscript></main></div></body></html>`;
}

export function renderUnavailableShowcasePage(): string {
  return `<!doctype html><html lang="en" data-design-system="signal"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Profile unavailable · Edith</title><link rel="icon" href="/favicon.svg?v=edith2" type="image/svg+xml" sizes="any"><link rel="icon" href="/favicon.ico?v=edith2" type="image/x-icon" sizes="16x16 32x32 48x48"><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=edith2" sizes="180x180"><script src="/theme.js"></script><link rel="stylesheet" href="/design-system.css"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/showcase.css"><link rel="stylesheet" href="/app-theme.css"></head><body><main class="public-unavailable"><a class="wordmark" href="/">edith</a><h1>Nothing public here yet.</h1><p>This profile is unavailable or has moved.</p><a class="button-link" href="/">Back to Edith</a></main></body></html>`;
}
