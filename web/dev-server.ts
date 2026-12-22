// Local, in-memory demo only. Production APIs and authentication live in gateway/.
import { extname, normalize } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { PLANS } from "../gateway/src/plans";
import { PUBLIC_PAGE_FILES } from "../gateway/src/site-routes";
import { devReviewPage } from "./dev-review";
import { reviewApi, uiReviewPage, uiReviewGallery } from "./dev-ui-review";
import { devMailPreview } from "../dev/mail-preview";
import { openSourceSupportPreview } from "../dev/open-source-support-preview";
import { devSharing, devSharedMcp, demoSharedPages } from "./dev-sharing";
import { parsePolicies } from "../gateway/src/policies";
import { parseReportedSource } from "../gateway/src/agent-source";
import { activityDetail, activityPage, latestLogicalActions } from "./activity-model.js";
import { analyzeActions, logicalActivityId } from "../gateway/src/insights-engine";
import { reviewPlan } from "./insight-model.js";
import { createShowcaseStreamManager } from "../gateway/src/showcase-stream";
import { ShowcaseError, SHOWCASE_PAYLOAD_LIMIT, parseShowcaseCardFormat, parseShowcaseCardTheme, parseShowcaseInput, publicActivitySnapshot, renderShowcaseCard, renderShowcasePage, renderShowcasePng, renderUnavailableShowcasePage, sanitizeCardFilenamePart, showcaseCategory, showcaseUrls, validShowcaseSlug, type ShowcaseProfile } from "../gateway/src/showcase-view";
import { normalizeProfilePhoto, normalizeSquarePng, showcasePhotoUrl } from "../gateway/src/showcase-photo";
import { Resvg } from "@resvg/resvg-js";
import { PRODUCTS } from "../gateway/src/public-activity";
import { connectedProductList } from "../gateway/src/connected-products";
import { devWorkBoard } from "./dev-work-board";

// The standalone demo uses parser code only. Its in-memory handlers never call
// database/provider operations, and a local preview cannot inherit hosted DB
// provisioning settings or require production credentials just to start.
if (import.meta.main) {
  process.env.ENGRAM_DEPLOYMENT_MODE = "self-hosted";
  process.env.ENGRAM_ALLOW_LEGACY_DB_CREDENTIALS = "1";
  process.env.ENGRAM_DB_URL_TEMPLATE = "postgresql://engram_demo:demo@127.0.0.1:1/__DB__";
}
const { ActionError, actionInputFingerprint, parseActionInput, parseActionsQuery } = await import("../gateway/src/actions");
const { parseInsightRequest } = await import("../gateway/src/insights");
const { oauthActorName } = await import("../gateway/src/oauth");
const { applyAppMetaPolicy, staticContentSecurityPolicy } = await import("../gateway/src/web");

const PORT = Number(Bun.env.PORT || 8099);
const demoSelfHosted = Bun.env.ENGRAM_DEMO_SELF_HOSTED === "1";
const root = new URL("./", import.meta.url);
const session = { ...await fixture("session.json"), demo: true };
const workspacePolicies = new Map<number, ReturnType<typeof parsePolicies>>(session.orgs.map((org: any) => [org.id, parsePolicies(org.id === session.org.id ? session.org.policies : {})]));
const demoJevSettings = new Map<number, { enabled: boolean; monthlyBudgetUsd: string }>();
// Fixed, simulated metadata only. This preview does not read provider keys,
// approve customer pricing, call TypeSafe, create usage, or contact billing.
const demoJevPricing = { currency: "usd", providerInputPerMillionUsd: "0.042", inputPerMillionUsd: null, outputPerMillionUsd: null, markupBps: null, rateVersion: null };
session.org.policies = workspacePolicies.get(session.org.id)!;
const memoryFixture = await fixture("pages.json");
const detailFixture = await fixture("page-detail.json");
let pages = memoryFixture.pages;
const pageWorkspaces = new Map<string, number>(pages.map((page: any) => [page.slug, session.org.id]));
const sampleActions = (await fixture("actions.json")).actions;
const sampleTimeShift = Date.now() - 20_000 - Math.max(...sampleActions.map((action: any) => Date.parse(action.recordedAt)));
let actions = sampleActions.map((action: any) => ({ ...action,
  occurredAt: new Date(Date.parse(action.occurredAt) + sampleTimeShift).toISOString(),
  recordedAt: new Date(Date.parse(action.recordedAt) + sampleTimeShift).toISOString(),
}));
// A custom agent on a build VM that described itself with set_identity.
actions.push({ id: "demo-action-fleet", agent: "fleet-vm", tool: "shell.exec", summary: "Ran the nightly dependency audit", resource: "engram/package.json", status: "completed", evidence: "reported", runId: "run-fleet-audit", occurredAt: new Date(Date.now() - 95_000).toISOString(), recordedAt: new Date(Date.now() - 95_000).toISOString(), detail: "Sample report: no vulnerable versions found.", approach: null, actionKey: null, eventId: null, harness: null, sourceKind: "reported", taskTitle: "Nightly dependency audit", currentStep: null });
const actionWorkspaces = new Map<string, number>(actions.map((action: any) => [action.id, session.org.id]));
const details = new Map([[detailFixture.page.slug, detailFixture]]);
const forgotten = new Map<string, any>();
const showcaseProfiles = new Map<number, ShowcaseProfile>();
const showcasePhotos = new Map<number, Awaited<ReturnType<typeof normalizeProfilePhoto>>>();
const showcaseRevisions = new Map<number, number>();
// Owner "Show token usage" switch (showTokens), default on. Kept beside the
// profile so the local preview works whether or not the gateway parser knows it.
const showcaseTokens = new Map<number, boolean>();
const demoEvents = new Map<string, { fingerprint: string; action: any }>();
const insightJobs = new Map<string, { workspaceId: number; job: { id: string; status: string; createdAt: string; updatedAt: string }; request: ReturnType<typeof parseInsightRequest>; result: ReturnType<typeof analyzeActions> | null; readyAt: number }>();
const reviewEntries = new Map([
  ["demo-entry-evidence", { id: "demo-entry-evidence", slug: "action-evidence", rawText: pages.find((page: any) => page.slug === "action-evidence")?.body || "Keep observed and reported evidence distinct.", status: "active" }],
  ["demo-entry-deployment", { id: "demo-entry-deployment", slug: "deployment-approvals", rawText: pages.find((page: any) => page.slug === "deployment-approvals")?.body || "Request approval before production deployment.", status: "active" }],
]);
const sampleReviewTime = new Date().toISOString();
const demoReviews = [
  { id: 1, fingerprint: "demo-duplicate-evidence", entryId: "demo-entry-evidence", kind: "refine", state: "pending", confidence: 0.84, payload: { otherSlug: "engram-direction", otherText: "Engram gives agents one shared history with explicit evidence and attribution.", relation: "refine" }, runId: null, resolvedAt: null, resolvedBy: null, createdAt: sampleReviewTime },
  { id: 2, fingerprint: "demo-stale-deployment", entryId: "demo-entry-deployment", kind: "stale", state: "pending", confidence: 0.71, payload: { slug: "deployment-approvals", text: "Confirm that this deployment policy still applies to previews." }, runId: null, resolvedAt: null, resolvedBy: null, createdAt: sampleReviewTime },
  { id: 3, fingerprint: "demo-cluster", entryId: null, kind: "cluster", state: "pending", confidence: null, payload: { clusterSlug: "agent-observability", title: "Agent observability", members: ["action-evidence", "engram-direction", "deployment-approvals"] }, runId: null, resolvedAt: null, resolvedBy: null, createdAt: sampleReviewTime },
];
const reviewWorkspaces = new Map(demoReviews.map(item => [item.id, session.org.id]));
function publicDemoProfile(slug: string) { return [...showcaseProfiles.entries()].find(([, profile]) => profile.slug === slug && profile.published); }
function demoPublication(slug: string) {
  const entry = publicDemoProfile(slug);
  return entry ? `${entry[0]}:${showcaseRevisions.get(entry[0]) || 0}:${entry[1].showActivity === true}:${showcaseTokens.get(entry[0]) !== false}` : null;
}
const demoStreams = createShowcaseStreamManager({
  publication: async slug => demoPublication(slug),
  snapshot: async (slug, publication) => {
    const entry = publicDemoProfile(slug);
    return entry && demoPublication(slug) === publication ? showcaseActivity(entry[1], entry[0]) : null;
  },
});
const invitations = new Map<number, any[]>();
// Simulated computer sign-in requests. Fixed review codes cover each state;
// POST /api/device/start adds more. Issued keys are fake and never authenticate.
type DemoDevice = { userCode: string; deviceCode?: string; device: string; agents: { harness: string; label: string }[]; createdAt: string; expiresAt: string; status: string; workspaceId?: number };
const demoAgents = [{ harness: "claude-code", label: "Claude Code" }, { harness: "codex", label: "Codex" }, { harness: "cursor", label: "Cursor" }];
const demoDevices = new Map<string, DemoDevice>();
function seedDemoDevice(userCode: string, status: string, device: string, minutesAgo: number) {
  const created = Date.now() - minutesAgo * 60_000;
  demoDevices.set(userCode, { userCode, device, agents: demoAgents, createdAt: new Date(created).toISOString(), expiresAt: new Date(created + 600_000).toISOString(), status });
}
seedDemoDevice("BCDFGHJK", "pending", "Ada’s MacBook Pro", 1);
seedDemoDevice("XPRDCDTM", "pending", "Old laptop", 30);
seedDemoDevice("DNLDRQST", "denied", "Shared desktop", 3);
seedDemoDevice("PPRVDKTS", "approved", "Studio iMac", 2);
seedDemoDevice("CNSMDKTS", "consumed", "Work laptop", 4);
const demoDeviceCode = (value: unknown) => typeof value === "string" && value.length <= 32 && /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/.test(value.toUpperCase().replace(/[\s-]/g, "")) ? value.toUpperCase().replace(/[\s-]/g, "") : null;
function demoDeviceStatus(entry: DemoDevice) { return ["pending", "approved"].includes(entry.status) && Date.parse(entry.expiresAt) <= Date.now() ? "expired" : entry.status; }
function demoDevicePublic(entry: DemoDevice) { return { userCode: `${entry.userCode.slice(0, 4)}-${entry.userCode.slice(4)}`, device: entry.device, agents: entry.agents, createdAt: entry.createdAt, expiresAt: entry.expiresAt, status: demoDeviceStatus(entry), demo: true }; }
const signupInvitations = new Map<string, any>();
const signupCodes = new Map<string, string>();
const signupCopyAliases = new Map<string, string>();
const signupLinks = new Map<string, { inviteId: string; email: string }>();
let demoFriendGrant = { active: true, source: "invite", durationDays: 60, unlimitedKnowledgeTransfers: true, extensionUrl: "https://x.com/anirudh_twt", grantedAt: new Date(Date.now() - 13 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 47 * 86_400_000).toISOString(), revokedAt: null as string | null };
function demoAccess() {
  const complimentary = !demoSelfHosted && session.org.id === 2 && session.org.kind === "personal" ? { ...demoFriendGrant, active: !demoFriendGrant.revokedAt && Date.parse(demoFriendGrant.expiresAt) > Date.now(), unlimitedKnowledgeTransfers: !demoFriendGrant.revokedAt && Date.parse(demoFriendGrant.expiresAt) > Date.now() } : null;
  return { serverNow: new Date().toISOString(), canWrite: true, entitlementSource: complimentary?.active ? "complimentary" : demoSelfHosted ? "self-hosted" : "trial", complimentary };
}
// Fixed sample analytics for the local preview. Not real traffic.
// Linked workspaces and teammate requests: sample rows only.
const demoLinks: { id: number; homeId: number; agent: string; kind: string; teamId: number; member: string; createdAt: string }[] = [
  { id: 1, homeId: 2, agent: "Claude", kind: "oauth", teamId: 1, member: "thejus@example.com", createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString() },
];
let demoLinkSeq = 1;
const demoRequests: any[] = [
  { id: "5b7a3c1e-0000-4000-8000-000000000001", question: "What did we decide about the deploy pipeline rollback?", status: "pending", team: { id: 1, name: "Fixture Org" }, requester: "thejus@example.com", agent: "oauth:thejus@example.com:claude", createdAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), expiresAt: new Date(Date.now() + 22 * 3_600_000).toISOString(), decidedAt: null, automatic: false },
  { id: "5b7a3c1e-0000-4000-8000-000000000002", question: "Any notes on the pricing page experiment?", status: "pending", team: { id: 1, name: "Fixture Org" }, requester: "sree@example.com", agent: "token:sree-cursor", createdAt: new Date(Date.now() - 20 * 3_600_000).toISOString(), expiresAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), decidedAt: null, automatic: false },
  { id: "5b7a3c1e-0000-4000-8000-000000000003", question: "How do we pin the Cloud SDK image?", status: "answered", team: { id: 1, name: "Fixture Org" }, requester: "thejus@example.com", agent: "oauth:thejus@example.com:claude", createdAt: new Date(Date.now() - 4 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), decidedAt: new Date(Date.now() - 4 * 86_400_000 + 600_000).toISOString(), automatic: false },
];
const demoGrants: any[] = [
  { id: "9c1d2e3f-0000-4000-8000-000000000001", topic: "release process", team: { id: 1, name: "Fixture Org" }, requester: "thejus@example.com", shares: 2, createdAt: new Date(Date.now() - 4 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 86 * 86_400_000).toISOString(), revokedAt: null },
];
const demoPushSubs: any[] = [];
const demoPushPublicKey = "BExampleDemoVapidPublicKeyForLocalPreview000000000000000000000000000000000000000000000";

const demoRules: any[] = [
  { id: 41, targetOrg: 1, targetName: "Fixture Org", summary: "topics: release process", level: "digest", createdAt: new Date(Date.now() - 85 * 86_400_000).toISOString(), pausedAt: null, expiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString(), revokedAt: null },
  { id: 42, targetOrg: 1, targetName: "Fixture Org", summary: "repos: engram", level: "digest", createdAt: new Date(Date.now() - 100 * 86_400_000).toISOString(), pausedAt: null, expiresAt: new Date(Date.now() - 10 * 86_400_000).toISOString(), revokedAt: null },
  { id: 43, targetOrg: 1, targetName: "Fixture Org", summary: "everything new", level: "digest", createdAt: new Date(Date.now() - 10 * 86_400_000).toISOString(), pausedAt: null, expiresAt: new Date(Date.now() + 80 * 86_400_000).toISOString(), revokedAt: null },
];
const ruleView = (rule: any) => ({ ...rule, expired: Date.parse(rule.expiresAt) <= Date.now() });

function demoAnalytics(days: number) {
  const today = Date.UTC(2026, 10, 5);
  const daily = Array.from({ length: days }, (_, index) => {
    const day = new Date(today - (days - 1 - index) * 86_400_000).toISOString().slice(0, 10);
    const visitors = [4, 6, 3, 0, 9, 14, 11, 5, 7, 2, 1, 8, 12, 23, 17, 10, 6, 5, 9, 13][index % 20];
    return { day, visitors, pageviews: visitors * 3, signup_forms: index % 9 === 4 ? 1 : 0 };
  });
  const pageviews = daily.reduce((sum, row) => sum + row.pageviews, 0), visitors = daily.reduce((sum, row) => sum + row.visitors, 0);
  const signups = daily.reduce((sum, row) => sum + row.signup_forms, 0);
  return {
    days, daily,
    traffic: { pageviews, visitor_days: visitors, signups_submitted: signups },
    funnel: { workspaces_created: 3, with_agent_call: 2, saved_memory: 2, recalled_memory: 1, saved_handoff: 1, resumed_handoff: 0, started_checkout: 0, paying: 0 },
    ctas: [{ cta: "ask-invite", clicks: 18 }, { cta: "how-it-works", clicks: 14 }, { cta: "pricing", clicks: 9 }, { cta: "source", clicks: 6 }, { cta: "sign-in", clicks: 4 }],
    pages: [{ path: "/", views: Math.round(pageviews * .45), visitor_days: Math.round(visitors * .7) }, { path: "/how-it-works", views: Math.round(pageviews * .2), visitor_days: Math.round(visitors * .3) }, { path: "/pricing", views: Math.round(pageviews * .12), visitor_days: Math.round(visitors * .2) }, { path: "/app", views: Math.round(pageviews * .1), visitor_days: Math.round(visitors * .1) }, { path: "/self-host", views: Math.round(pageviews * .05), visitor_days: Math.round(visitors * .06) }],
    referrers: [{ referrer: "(direct)", visitor_days: Math.round(visitors * .5) }, { referrer: "x.com", visitor_days: Math.round(visitors * .25) }, { referrer: "linkedin.com", visitor_days: Math.round(visitors * .12) }, { referrer: "github.com", visitor_days: Math.round(visitors * .08) }],
    campaigns: [{ source: "x", medium: "social", campaign: "launch", visitor_days: Math.round(visitors * .2), invite_requests: 9, signups_submitted: 2 }],
    people: [
      { email: "sample.one@example.com", joinedAt: new Date(today - 2 * 86_400_000).toISOString(), workspace: "Sample's memory", kind: "personal", how: "invite code", agentConnected: true, savedMemory: true },
      { email: "sample.two@example.com", joinedAt: new Date(today - 6 * 86_400_000).toISOString(), workspace: "Ani HQ", kind: "team", how: "team invite", agentConnected: true, savedMemory: false },
      { email: "sample.three@example.com", joinedAt: new Date(today - 11 * 86_400_000).toISOString(), workspace: "Sample team", kind: "team", how: "created workspace", agentConnected: false, savedMemory: false },
    ].filter(person => Date.parse(person.joinedAt) > today - days * 86_400_000),
    notes: ["Local preview: fixed sample numbers, not real traffic.", "Visitor counts are visitor-days: a visitor hash rotates daily and cannot be followed across days."],
  };
}
const demoSession = () => ({ ...session, access: demoAccess(), capabilities: { manageSignupInvites: session.org.id === 1 && session.role === "owner" }, onboarding: demoOnboarding() });
const tokens: any[] = [
  { id: 1, orgId: 1, name: "codex", harness: "codex", sourceLabel: null, canWrite: true, createdAt: "2026-10-20T09:00:00.000Z", revokedAt: null, lastUsedAt: "2026-10-21T09:42:00.000Z", issuerKind: "member", issuedBy: session.email },
  { id: 2, orgId: 1, name: "mac-claude", harness: "claude-code", sourceLabel: null, canWrite: true, createdAt: "2026-10-19T09:00:00.000Z", revokedAt: null, lastUsedAt: "2026-10-21T09:38:00.000Z", issuerKind: "member", issuedBy: session.email },
  { id: 4, orgId: 1, name: "fleet-vm", harness: null, sourceLabel: null, canWrite: true, createdAt: "2026-10-21T08:00:00.000Z", revokedAt: null, lastUsedAt: "2026-10-21T09:40:00.000Z", issuerKind: "member", issuedBy: session.email },
  { id: 3, orgId: 1, name: "old-laptop", harness: null, sourceLabel: null, canWrite: false, createdAt: "2026-10-18T09:00:00.000Z", revokedAt: "2026-10-20T08:00:00.000Z", lastUsedAt: "2026-10-19T12:00:00.000Z", issuerKind: "member", issuedBy: session.email },
];
// These are sign-in metadata fixtures, never usable OAuth grants or secrets.
const oauthConnections = [{ orgId: 1, email: session.email, clientId: "demo-chatgpt", name: "ChatGPT", harness: "chatgpt", sourceLabel: "ChatGPT", status: "authorized", canWrite: true, createdAt: "2026-10-20T12:00:00.000Z" }];
const demoHarnessLabels: Record<string, string> = { codex: "Codex", claude: "Claude", "claude-code": "Claude Code", chatgpt: "ChatGPT", cursor: "Cursor", grok: "Grok", "grok-bot": "GrokBot", openclaw: "OpenClaw", hermes: "Hermes" };
const connectionLifecycle = new Map<string, { archivedAt: string | null; deletedAt: string | null }>();
// Demo agent identities, keyed by workspace and agent name. Mirrors gateway/src/agent-identity.ts.
const demoFleetLogo = "data:image/png;base64," + Buffer.from(new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" fill="#f2994a"/><path d="M14 44 L32 14 L50 44 Z" fill="#1c1c1c"/><circle cx="32" cy="36" r="5" fill="#f2994a"/></svg>`, { font: { loadSystemFonts: false } }).render().asPng()).toString("base64");
const demoIdentities = new Map<string, any>([["1:fleet-vm", { agent: "fleet-vm", kind: "token", reportedName: "Fleet VM", reportedLogo: demoFleetLogo, reportedAt: "2026-10-21T09:40:00.000Z", ownerName: null, ownerLogo: null, locked: false }]]);
function demoIdentity(row: any) {
  const name = row.ownerName ?? row.reportedName ?? null, logo = row.ownerLogo ?? row.reportedLogo ?? null;
  return { agent: row.agent, kind: row.kind, name, logo, source: row.ownerName || row.ownerLogo ? "owner" : name || logo ? "agent" : null, locked: row.locked, reportedName: row.reportedName, reportedLogo: Boolean(row.reportedLogo), reportedAt: row.reportedAt, ownerName: row.ownerName, ownerLogo: Boolean(row.ownerLogo) };
}
const demoWorkspaceIdentities = (workspaceId: number) => [...demoIdentities.entries()].filter(([key]) => key.startsWith(`${workspaceId}:`)).map(([, row]) => demoIdentity(row)).filter(row => row.source || row.locked);
const demoOauthConnectionId = (connection: typeof oauthConnections[number]) => `oauth:${createHash("sha256").update(JSON.stringify([connection.orgId, connection.email, connection.clientId])).digest("hex")}`;
// Fixed, explicitly simulated client metadata for visual review. These entries
// are independent of manually chosen sources and recorded activity receipts.
// Keying by workspace and credential ID keeps a new same-named key unidentified.
type DemoConnectionClient = { state: "identified" | "multiple" | "unknown"; label: string | null; harness: string | null };
const demoClientFixtures = new Map<string, DemoConnectionClient>([
  ["1:token:1", { state: "identified", label: "Codex", harness: "codex" }],
  ["1:token:2", { state: "multiple", label: null, harness: null }],
  ["1:token:3", { state: "unknown", label: null, harness: null }],
  ["1:oauth:demo-chatgpt", { state: "identified", label: "ChatGPT", harness: "chatgpt" }],
]);
const demoConnectionClient = (workspaceId: number, kind: "token" | "oauth", credentialId: number | string): DemoConnectionClient =>
  ({ ...(demoClientFixtures.get(`${workspaceId}:${kind}:${credentialId}`) || { state: "unknown", label: null, harness: null }) });

if (import.meta.main) {
  Bun.serve({ port: PORT, hostname: "127.0.0.1", idleTimeout: 120, fetch: devFetch });
  console.log(`engram demo: http://localhost:${PORT}/`);
}

export async function devFetch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const reviewGallery = await uiReviewGallery(req);
  if (reviewGallery) return reviewGallery;
  if (url.pathname === '/__ui-review' && ['GET', 'HEAD'].includes(req.method)) return uiReviewPage(req.method === 'HEAD');
  if (url.pathname === '/__ui-review/app' && ['GET', 'HEAD'].includes(req.method)) return serveStatic(new URL('/app', url), req.method === 'HEAD');
  const sharedMcp = await devSharedMcp(req);
  if (sharedMcp) return sharedMcp;
  const remote = url.pathname.startsWith("/api/remote/");
  if (url.pathname.startsWith("/api/") && /^Bearer egs_/.test(req.headers.get("authorization") || "")) return json({ error: "Approved-context credentials cannot access workspace APIs." }, 401, remote ? demoRemoteHeaders : {});
  if (url.pathname === "/__open-source-review") return ["GET", "HEAD"].includes(req.method) ? openSourceSupportPreview(req.method === "HEAD") : new Response("Method Not Allowed", { status: 405 });
  const mailPreview = await devMailPreview(req);
  if (mailPreview) return mailPreview;
  if (url.pathname === "/__review" && ["GET", "HEAD"].includes(req.method)) return devReviewPage(url, req.method === "HEAD");
  if (url.pathname === "/source") return Response.redirect("https://github.com/Ani-HQ/engram", 302);
  if (url.pathname === "/hosted") return Response.redirect("https://engram.ani.computer/pricing", 302);
  if (url.pathname === "/download/macos" && ["GET", "HEAD"].includes(req.method)) {
    const raw = (process.env.EDITH_MACOS_DMG_URL ?? "").trim();
    const fallback = "https://github.com/Ani-HQ/engram/releases/download/v0.1.0/Engram-macOS-arm64.dmg";
    let target = fallback;
    if (raw) {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol === "https:" && !parsed.username && !parsed.password) target = parsed.href;
      } catch {}
    }
    return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "no-store" } });
  }
  const showcase = await publicShowcase(req, url);
  if (showcase) return showcase;
  if (url.pathname.startsWith("/api/")) {
    const response = await reviewApi(req, () => handleApi(req, url));
    if (remote) {
      for (const [key, value] of Object.entries(demoRemoteHeaders)) response.headers.set(key, value);
    }
    return response;
  }
  if (!["GET", "HEAD"].includes(req.method)) return new Response("Method Not Allowed", { status: 405 });
  return serveStatic(url, req.method === "HEAD");
}

async function handleApi(req: Request, url: URL): Promise<Response> {
  const route = `${req.method} ${url.pathname}`;
  const signupLink = url.pathname.match(/^\/api\/admin\/signup-invites\/([^/]+)\/link$/);
  const signupSend = url.pathname.match(/^\/api\/admin\/signup-invites\/([^/]+)\/send$/);
  const signupLinkHeaders = signupLink || signupSend ? { "Cache-Control": "no-store" } : {};
  if (route === "GET /api/plans") return json({ mode: demoSelfHosted ? "self-hosted" : "hosted", trialDays: 14, currency: "usd", checkoutAvailable: false, plans: PLANS, addons: { jev: demoJevPricing }, demo: true });
  if (route === "GET /api/signup-policy") return json({ mode: demoSelfHosted ? "open" : "invite-only", complimentary: true, verificationRequired: true, inviteCodeRequired: !demoSelfHosted, tokenSignInAllowed: demoSelfHosted, demo: true });
  if (route === "POST /api/device/start") {
    const body = await bodyObject(req);
    if (typeof body?.device !== "string" || !body.device.trim() || !Array.isArray(body?.agents) || !body.agents.length) return json({ error: "bad_request" }, 400);
    const alphabet = "BCDFGHJKLMNPQRSTVWXZ", userCode = Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => alphabet[byte % 20]).join("");
    const deviceCode = randomBytes(32).toString("base64url"), now = Date.now();
    const labels: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", openclaw: "OpenClaw", hermes: "Hermes Agent", amp: "Amp", devin: "Devin CLI" };
    demoDevices.set(userCode, { userCode, deviceCode, device: body.device.trim().slice(0, 80), agents: body.agents.filter((agent: any) => labels[agent?.harness]).map((agent: any) => ({ harness: agent.harness, label: string(agent.label) || labels[agent.harness] })), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 600_000).toISOString(), status: "pending" });
    const shown = `${userCode.slice(0, 4)}-${userCode.slice(4)}`;
    return json({ deviceCode, userCode: shown, verificationUri: `${url.origin}/app#device`, verificationUriComplete: `${url.origin}/app#device=${shown}`, expiresIn: 600, interval: 3 });
  }
  if (route === "POST /api/device/poll") {
    const body = await bodyObject(req);
    const entry = [...demoDevices.values()].find(item => item.deviceCode && item.deviceCode === body?.deviceCode);
    if (!entry) return json({ status: "expired" });
    const status = demoDeviceStatus(entry);
    if (status !== "approved") return json({ status });
    entry.status = "consumed";
    const workspace = session.orgs.find((org: any) => org.id === entry.workspaceId) || session.org;
    return json({ status: "approved", host: url.origin, mcp: `${url.origin}/mcp`, workspace: { id: workspace.id, name: workspace.name }, tokens: entry.agents.map(agent => ({ harness: agent.harness, name: `${agent.label} on ${entry.device}`, token: `eng_demo_${randomBytes(8).toString("hex")}` })), demo: true });
  }
  if (route === "POST /api/session" && !demoSelfHosted) return json({ error: "Sign in with an email link. Access tokens connect agents only.", code: "token_sign_in_disabled" }, 403);
  if (route === "POST /api/session" || route === "POST /api/invites/accept") {
    const body = await bodyObject(req);
    if (!string(body?.token)) return json({ error: "A token is required." }, 400);
    const proof = signupLinks.get(body.token), signup = proof && signupInvitations.get(proof.inviteId);
    if (route === "POST /api/invites/accept" && body.token.startsWith("svf_") && !signup) return json({ error: "This preview verification link is unavailable." }, 400);
    if (signup) {
      if (signup.revokedAt || signup.redeemedAt || Date.parse(signup.expiresAt) <= Date.now()) return json({ error: "This preview verification link is unavailable." }, 400);
      signup.email = proof!.email; signup.emailBound = true;
      signup.redeemedAt = new Date().toISOString(); signup.complimentaryAppliedAt = signup.redeemedAt; signup.redeemedOrgId = 2;
      signup.accessExpiresAt = new Date(Date.parse(signup.redeemedAt) + 60 * 86_400_000).toISOString();
      demoFriendGrant = { ...demoFriendGrant, grantedAt: signup.redeemedAt, expiresAt: signup.accessExpiresAt, revokedAt: null };
      const personal = session.orgs.find((org: any) => org.id === 2);
      session.org = { ...session.org, ...personal, policies: workspacePolicies.get(2) || parsePolicies({}) };
    }
    return json(demoSession(), 200, { "Set-Cookie": "engram_dev=1; Path=/; HttpOnly; SameSite=Lax" });
  }
  if (route === "DELETE /api/session") {
    return new Response(null, { status: 204, headers: { "Set-Cookie": "engram_dev=0; Path=/; HttpOnly; SameSite=Lax" } });
  }
  if (route === "POST /api/login/email" || route === "POST /api/orgs") {
    const body = await bodyObject(req);
    if (typeof body?.email !== "string" || !body.email.includes("@")) return json({ error: "An email is required." }, 400);
    if (route === "POST /api/orgs" && !demoSelfHosted && (body.inviteCode || body.email.toLowerCase() !== session.email.toLowerCase())) {
      const id = signupCodes.get(String(body.inviteCode || "")), invite = id && signupInvitations.get(id);
      if (!invite || (invite.email && invite.email !== body.email.trim().toLowerCase()) || invite.revokedAt || Date.parse(invite.expiresAt) <= Date.now() || invite.redeemedAt) return json({ error: "Use an unexpired invitation. An email-bound invitation must use its invited address.", code: "invite_invalid" }, 400);
      const token = `svf_demo_${crypto.randomUUID()}`; signupLinks.set(token, { inviteId: invite.id, email: body.email.trim().toLowerCase() });
      return json({ sent: false, url: `${url.origin}/app?preview=${crypto.randomUUID()}#join=${token}`, demo: true });
    }
    // Force a document navigation even when a simulated link is opened from
    // /app itself; hash-only changes select an auth panel rather than booting
    // email verification. The query marker is random sample data, not a secret.
    return json({ sent: false, url: `${url.origin}/app?preview=${crypto.randomUUID()}#join=inv_dev`, demo: true });
  }
  // An initial visit is signed in to the demo. An explicit sign-out stays signed out.
  if (req.headers.get("cookie")?.split(";").some(value => value.trim() === "engram_dev=0")) {
    return json({ error: "unauthorized" }, 401, signupLinkHeaders);
  }
  if (route === "GET /api/me") {
    if (req.headers.get("x-engram-workspace") && req.headers.get("x-engram-workspace") !== String(session.org.id)) return json({ error: "The selected workspace changed." }, 409);
    return json(demoSession(), 200, { "Cache-Control": "no-store" });
  }
  const expectedWorkspace = req.headers.get("x-engram-workspace");
  if (expectedWorkspace && expectedWorkspace !== String(session.org.id)) return json({ error: "The selected workspace changed. Please start the export again." }, 409, signupLinkHeaders);
  const workspaceId = session.org.id;
  if (url.pathname.startsWith("/api/remote/")) return handleDemoRemote(req, url, workspaceId);
  if (url.pathname === "/api/agent-usage") {
    if (req.headers.get("x-engram-console") !== "1" || !expectedWorkspace) return json({ error: "Select a workspace first." }, 400);
    if (req.method === "GET") {
      const now = Date.now();
      return json({
        serverNow: new Date(now).toISOString(),
        agents: [
          {
            harness: "codex",
            label: "Codex",
            host: "MacBook-Pro.local",
            quotaSupported: true,
            source: "codex-session-log",
            planType: "pro",
            windows: [
              { id: "weekly", label: "Weekly limit", usedPercent: 92, remainingPercent: 8, windowMinutes: 10080, resetsAt: new Date(now + 2 * 86_400_000 + 4 * 3_600_000).toISOString(), expired: false },
            ],
            todayTokens: 320_000,
            sessionCostUsd: null,
            observedAt: new Date(now - 90_000).toISOString(),
          },
          {
            harness: "claude-code",
            label: "Claude Code",
            host: "MacBook-Pro.local",
            quotaSupported: true,
            source: "claude-statusline",
            planType: "max",
            windows: [
              { id: "five_hour", label: "5-hour window", usedPercent: 24, remainingPercent: 76, windowMinutes: 300, resetsAt: new Date(now + 3 * 3_600_000 + 18 * 60_000).toISOString(), expired: false },
              { id: "weekly", label: "Weekly limit", usedPercent: 42, remainingPercent: 58, windowMinutes: 10080, resetsAt: new Date(now + 4 * 86_400_000).toISOString(), expired: false },
            ],
            todayTokens: 540_000,
            sessionCostUsd: 1.42,
            observedAt: new Date(now - 120_000).toISOString(),
          },
          {
            harness: "antigravity",
            label: "Antigravity",
            host: "MacBook-Pro.local",
            quotaSupported: false,
            source: "none",
            planType: null,
            windows: [],
            todayTokens: 1_450_000,
            sessionCostUsd: null,
            observedAt: new Date(now - 60_000).toISOString(),
          },
          {
            harness: "cursor",
            label: "Cursor",
            host: "MacBook-Pro.local",
            quotaSupported: false,
            source: "none",
            planType: null,
            windows: [],
            todayTokens: 185_000,
            sessionCostUsd: null,
            observedAt: new Date(now - 600_000).toISOString(),
          },
        ],
      });
    }
    if (req.method === "POST") return json({ updated: 4, host: "MacBook-Pro.local" });
    return json({ error: "Method not allowed." }, 405);
  }
  if (url.pathname === "/api/attention/push" || url.pathname === "/api/attention/push/unsubscribe" || url.pathname === "/api/attention/push/test") {
    if (req.headers.get("x-engram-console") !== "1" || !expectedWorkspace) return json({ error: "Select a workspace first." }, 400);
    if (req.method === "GET" && url.pathname === "/api/attention/push") {
      return json({ supported: true, publicKey: demoPushPublicKey, subscriptions: demoPushSubs });
    }
    if (req.method === "POST" && url.pathname === "/api/attention/push") {
      const body = await bodyObject(req);
      const sub = { id: `eps_demo_${demoPushSubs.length + 1}`, deviceLabel: String(body?.deviceLabel || "Browser device"), createdAt: new Date().toISOString(), lastUsedAt: null };
      demoPushSubs.push(sub);
      return json({ supported: true, publicKey: demoPushPublicKey, subscription: sub });
    }
    if (req.method === "POST" && url.pathname === "/api/attention/push/unsubscribe") {
      const body = await bodyObject(req);
      const before = demoPushSubs.length;
      if (body?.id) {
        const idx = demoPushSubs.findIndex(item => item.id === body.id);
        if (idx >= 0) demoPushSubs.splice(idx, 1);
      } else {
        demoPushSubs.length = 0;
      }
      const removed = before - demoPushSubs.length;
      return json({ removed: removed > 0, count: removed });
    }
    if (req.method === "POST" && url.pathname === "/api/attention/push/test") {
      return json({ sent: demoPushSubs.length, removed: 0, failed: 0 });
    }
    return json({ error: "Method not allowed." }, 405);
  }
  const workBoard = await devWorkBoard(req, session);
  if (workBoard) return workBoard;
  if (["GET /api/device", "POST /api/device/approve", "POST /api/device/deny"].includes(route)) {
    const headers = { "Cache-Control": "no-store" };
    if (req.headers.get("x-engram-console") !== "1") return json({ error: "forbidden" }, 403, headers);
    const code = demoDeviceCode(req.method === "GET" ? url.searchParams.get("code") : (await bodyObject(req))?.userCode);
    if (!code) return json({ error: "Enter the 8-letter code shown in your terminal.", code: "invalid_code" }, 400, headers);
    const entry = demoDevices.get(code);
    if (!entry) return json({ error: "This code was not found. Check the code in your terminal and try again.", code: "not_found" }, 404, headers);
    if (req.method === "GET") return json(demoDevicePublic(entry), 200, headers);
    if (route === "POST /api/device/approve" && !expectedWorkspace) return json({ error: "Select a workspace and try again.", code: "workspace_required" }, 400, headers);
    const status = demoDeviceStatus(entry);
    if (status !== "pending") return json({ error: status === "expired" ? "This code has expired. Run the command again in your terminal for a new code." : "This request can no longer be changed.", code: status }, 409, headers);
    entry.status = route === "POST /api/device/approve" ? "approved" : "denied"; entry.workspaceId = workspaceId;
    return json(route === "POST /api/device/approve" ? { ok: true, workspace: { id: session.org.id, name: session.org.name } } : { ok: true }, 200, headers);
  }
  const sharing = await devSharing(req, session);
  if (sharing) return sharing;
  if (url.pathname === "/api/jev") {
    const headers = { "Cache-Control": "no-store" };
    if (!expectedWorkspace) return json({ error: "Select a workspace and try again." }, 400, headers);
    if (req.method === "GET") return json(demoJevSummary(), 200, headers);
    if (req.method !== "PUT") return json({ error: "method not allowed" }, 405, headers);
    if (req.headers.get("x-engram-console") !== "1" || session.role !== "owner" || !session.email) return json({ error: "Only a signed-in workspace owner can change Jev settings." }, 403, headers);
    const body = await bodyObject(req);
    if (!body || typeof body.enabled !== "boolean" || typeof body.monthlyBudgetUsd !== "string" || !/^(?:0|[1-9]\d{0,4})(?:\.\d{1,2})?$/.test(body.monthlyBudgetUsd) || Number(body.monthlyBudgetUsd) > 10000 || Object.keys(body).some(key => !["enabled", "monthlyBudgetUsd", "acceptedRateVersion"].includes(key))) return json({ error: "Use valid Jev settings and a monthly budget up to 10,000 USD." }, 400, headers);
    const summary = demoJevSummary();
    if (body.enabled && summary.eligibility === "subscription-required") return json({ error: "An active Cloud subscription is required for billed Jev usage." }, 409, headers);
    if (body.enabled && !demoSelfHosted && Number(body.monthlyBudgetUsd) < .01) return json({ error: "Choose a positive monthly soft budget." }, 400, headers);
    demoJevSettings.set(workspaceId, { enabled: body.enabled, monthlyBudgetUsd: body.monthlyBudgetUsd });
    session.org.policies = parsePolicies({ ...session.org.policies, jevProcessing: body.enabled });
    workspacePolicies.set(workspaceId, session.org.policies);
    return json(demoJevSummary(), 200, headers);
  }
  if (url.pathname === "/api/workspace") {
    if (req.method !== "PUT") return json({ error: "method not allowed" }, 405);
    if (req.headers.get("x-engram-console") !== "1") return json({ error: "Use the console to rename this workspace." }, 403);
    if (!expectedWorkspace) return json({ error: "Select a workspace before renaming it." }, 400);
    if (session.role !== "owner" || !session.email) return json({ error: "Only a workspace owner can rename it." }, 403);
    const body = await bodyObject(req), name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 100 || /[\u0000-\u001f\u007f-\u009f]/u.test(body.name) || Object.keys(body).some(key => key !== "name")) return json({ error: "Use a workspace name between 1 and 100 characters without control characters." }, 400);
    session.org.name = name;
    session.orgs = session.orgs.map((org: any) => org.id === workspaceId ? { ...org, name } : org);
    return json({ org: { ...session.org } });
  }
  if (url.pathname === "/api/linked-workspaces") {
    if (req.headers.get("x-engram-console") !== "1" || !expectedWorkspace) return json({ error: "Select a workspace first." }, 400);
    if (session.org.kind === "personal") {
      if (session.role !== "owner") return json({ error: "Open your personal workspace to manage linked teams.", code: "forbidden" }, 403);
      const listed = demoConnections(workspaceId).connections.filter((c: any) => c.status === "authorized" && !c.archivedAt).map((c: any) => ({ agent: c.agent, kind: c.kind, displayName: c.displayName }));
      // The sample personal workspace has no connections; show two so the switches can be tried.
      const connections = listed.length ? listed : [{ agent: "oauth:ada%40example.com:claude", kind: "oauth", displayName: "Claude" }, { agent: "ada-laptop-codex", kind: "token", displayName: "Codex" }];
      const teams = session.orgs.filter((org: any) => org.kind === "team").map((org: any) => ({ id: org.id, name: org.name, slug: org.slug || `team-${org.id}`, linkedReads: (workspacePolicies.get(org.id) as any)?.linkedReads !== false }));
      if (req.method === "GET") return json({ teams, connections, links: demoLinks.filter(link => link.homeId === workspaceId) });
      if (req.method === "POST") {
        const body = await bodyObject(req);
        if (!connections.some((c: any) => c.agent === body?.agent)) return json({ error: "That connection isn't active in this workspace.", code: "not_found" }, 404);
        const team = teams.find((t: any) => t.id === body?.teamId);
        if (!team) return json({ error: "You're not a member of that team.", code: "forbidden" }, 403);
        if (!team.linkedReads) return json({ error: "This team's owners have turned off linked reads.", code: "linking_disabled" }, 403);
        const existing = demoLinks.find(link => link.homeId === workspaceId && link.agent === body.agent && link.teamId === team.id);
        if (existing) return json({ link: existing });
        const link = { id: ++demoLinkSeq, homeId: workspaceId, agent: body.agent, kind: connections.find((c: any) => c.agent === body.agent).kind, teamId: team.id, member: session.email, createdAt: new Date().toISOString() };
        demoLinks.push(link);
        return json({ link });
      }
    }
    if (req.method === "GET") return json({ linkedReads: (workspacePolicies.get(workspaceId) as any)?.linkedReads !== false, canRevoke: session.role === "owner", links: demoLinks.filter(link => link.teamId === workspaceId) });
    if (req.method === "DELETE") {
      const id = Number(url.searchParams.get("id"));
      const index = demoLinks.findIndex(link => link.id === id && (session.org.kind === "personal" ? link.homeId === workspaceId : link.teamId === workspaceId && session.role === "owner"));
      if (index < 0) return json({ error: "Link not found.", code: "not_found" }, 404);
      demoLinks.splice(index, 1);
      return json({ ok: true });
    }
    return json({ error: "Method not allowed." }, 405);
  }
  if (url.pathname === "/api/share/rules" || url.pathname.startsWith("/api/share/rules/")) {
    if (req.headers.get("x-engram-console") !== "1" || !expectedWorkspace) return json({ error: "Select a workspace first." }, 400);
    if (session.org.kind !== "personal") return json({ rules: [] });
    if (req.method === "GET" && url.pathname === "/api/share/rules") return json({ rules: demoRules.filter(rule => !rule.revokedAt).map(ruleView), repos: [] });
    const match = url.pathname.match(/^\/api\/share\/rules\/(\d+)(\/renew)?$/);
    const rule = match && demoRules.find(item => item.id === Number(match[1]) && !item.revokedAt);
    if (!rule) return json({ error: "not found" }, 404);
    if (req.method === "POST" && match![2]) { rule.expiresAt = new Date(Date.now() + 90 * 86_400_000).toISOString(); return json({ rule: ruleView(rule) }); }
    if (req.method === "DELETE" && !match![2]) { rule.revokedAt = new Date().toISOString(); return json({ ok: true, warning: "Teammates' agents may already have read what was shared." }); }
    return json({ error: "Method not allowed." }, 405);
  }
  if (url.pathname === "/api/approvals" || url.pathname.startsWith("/api/approvals/")) {
    if (req.headers.get("x-engram-console") !== "1" || !expectedWorkspace) return json({ error: "Select a workspace first." }, 400);
    if (session.org.kind !== "personal" || session.role !== "owner") return json({ error: "Open your personal workspace to review requests.", code: "forbidden" }, 403);
    if (req.method === "GET" && url.pathname === "/api/approvals") {
      const views = demoRequests.map(item => ({ ...item, status: item.status === "pending" && Date.parse(item.expiresAt) <= Date.now() ? "expired" : item.status }));
      return json({ pending: views.filter(item => item.status === "pending"), history: views.filter(item => item.status !== "pending"), grants: demoGrants.filter(grant => !grant.revokedAt) });
    }
    const grant = url.pathname.match(/^\/api\/approvals\/grants\/([^/]+)$/);
    if (grant && req.method === "DELETE") { const found = demoGrants.find(item => item.id === grant[1]); if (!found) return json({ error: "Approval not found." }, 404); found.revokedAt = new Date().toISOString(); return json({ ok: true }); }
    const action = url.pathname.match(/^\/api\/approvals\/([^/]+)\/(preview|approve|decline)$/);
    const item = action && demoRequests.find(request => request.id === action[1]);
    if (!action || !item || req.method !== "POST") return json({ error: "Request not found." }, 404);
    if (item.status !== "pending") return json({ error: "This request has already been answered.", code: "already_decided" }, 409);
    if (action[2] === "decline") { item.status = "declined"; item.decidedAt = new Date().toISOString(); return json({ ok: true }); }
    if (action[2] === "preview") {
      const candidates = item.id === demoRequests[0].id ? [
        { id: "8f0c1d2e-0000-4000-8000-000000000001", title: "Memory excerpt", text: "Deploys go through a staged rollout: 5% for an hour, then 50%, then everyone. A manual gate sits before 50%.", reason: "Text match only. Check relevance and remove any private material before sharing.", sourceKind: "entry" },
        { id: "8f0c1d2e-0000-4000-8000-000000000002", title: "Conversation excerpt", text: "Rollback is one command: release.py activate with the previous image. We tested it on Nov 4.", reason: "Text match only. Check relevance and remove any private material before sharing.", sourceKind: "trail" },
      ] : [];
      return json({ request: { id: item.id, question: item.question, requester: item.requester }, suggestedTopic: item.id === demoRequests[0].id ? "deploy pipeline rollback" : "pricing page experiment", preview: { previewId: "8f0c1d2e-0000-4000-8000-0000000000ff", expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), method: "text", candidates } });
    }
    const body = await bodyObject(req);
    if (!body || !Array.isArray(body.selections) || !body.selections.length || body.acknowledged !== true || !["once", "standing"].includes(body.mode)) return json({ error: "Review and approve exact excerpts." }, 400);
    item.status = "answered"; item.decidedAt = new Date().toISOString();
    let grantId = null;
    if (body.mode === "standing") { grantId = crypto.randomUUID(); demoGrants.push({ id: grantId, topic: String(body.topic || item.question).slice(0, 200), team: item.team, requester: item.requester, shares: 1, createdAt: item.decidedAt, expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(), revokedAt: null }); }
    return json({ ok: true, grantId, share: { id: crypto.randomUUID() } });
  }
  if (url.pathname === "/api/admin/analytics") {
    if (!demoSession().capabilities.manageSignupInvites) return json({ error: "Operator access is required.", code: "forbidden" }, 403);
    const days = Number(url.searchParams.get("days") ?? 30);
    if (![7, 30, 90].includes(days)) return json({ error: "days must be 7, 30 or 90" }, 400);
    return json(demoAnalytics(days));
  }
  if (url.pathname.startsWith("/api/admin/signup-invites")) {
    if (!demoSession().capabilities.manageSignupInvites) return json({ error: "Operator access is required.", code: "forbidden" }, 403, signupLinkHeaders);
    if (req.method === "POST" && signupLink) {
      if (req.headers.get("x-engram-console") !== "1") return json({ error: "Use the signed-in console to copy an invitation link.", code: "forbidden" }, 403, signupLinkHeaders);
      if (!expectedWorkspace) return json({ error: "Select a workspace and try again." }, 400, signupLinkHeaders);
      let id;
      try { id = decodeURIComponent(signupLink[1]); } catch { return json({ error: "Invitation not found." }, 404, signupLinkHeaders); }
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) return json({ error: "Invitation not found." }, 404, signupLinkHeaders);
      const invite = signupInvitations.get(id);
      if (!invite) return json({ error: "Invitation not found." }, 404, signupLinkHeaders);
      if (invite.revokedAt || invite.redeemedAt || Date.parse(invite.expiresAt) <= Date.now()) return json({ error: "This invitation is no longer available to share.", code: "invite_unavailable" }, 409, signupLinkHeaders);
      // A local sample alias addresses the same in-memory invitation. Production
      // signs its alias; this loopback fixture never creates a real signup grant.
      let alias = signupCopyAliases.get(id);
      if (!alias) {
        alias = `eg_link_v1_${id}_${randomBytes(32).toString("base64url")}`;
        signupCopyAliases.set(id, alias); signupCodes.set(alias, id);
      }
      return json({ inviteUrl: `${url.origin}/app#invite=${encodeURIComponent(alias)}` }, 200, signupLinkHeaders);
    }
    if (req.method === "POST" && signupSend) {
      if (req.headers.get("x-engram-console") !== "1") return json({ error: "Use the signed-in console to send an invitation email.", code: "forbidden" }, 403, signupLinkHeaders);
      if (!expectedWorkspace) return json({ error: "Select a workspace and try again." }, 400, signupLinkHeaders);
      let id;
      try { id = decodeURIComponent(signupSend[1]); } catch { return json({ error: "Invitation not found." }, 404, signupLinkHeaders); }
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) return json({ error: "Invitation not found." }, 404, signupLinkHeaders);
      const body = await bodyObject(req);
      if (!body || Object.keys(body).length) return json({ error: "Sending does not accept invitation or account overrides." }, 400, signupLinkHeaders);
      const invite = signupInvitations.get(id);
      if (!invite) return json({ error: "Invitation not found." }, 404, signupLinkHeaders);
      if (!invite.email) return json({ error: "Only email-bound invitations can be sent by email.", code: "invite_email_required" }, 400, signupLinkHeaders);
      if (invite.revokedAt || invite.redeemedAt || Date.parse(invite.expiresAt) <= Date.now()) return json({ error: "This invitation is no longer available to share.", code: "invite_unavailable" }, 409, signupLinkHeaders);
      return json({ sent: false, demo: true, email: invite.email }, 200, signupLinkHeaders);
    }
    if (route === "GET /api/admin/signup-invites") return json({ invites: [...signupInvitations.values()].reverse().slice(0, 100), more: signupInvitations.size > 100 });
    if (route === "POST /api/admin/signup-invites") {
      const body = await bodyObject(req);
      if (!body || Object.keys(body).some(key => key !== "email" && key !== "sendEmail") || (body.email !== undefined && (typeof body.email !== "string" || !body.email.includes("@")))) return json({ error: "Use an optional email address or leave it blank." }, 400);
      if (body.sendEmail !== undefined && typeof body.sendEmail !== "boolean") return json({ error: "sendEmail must be true or false." }, 400);
      const emailAddress = body.email?.trim().toLowerCase() || null;
      if (body.sendEmail === true && !emailAddress) return json({ error: "Enter an email address to send the invitation by email." }, 400);
      const id = crypto.randomUUID(), inviteCode = `demo_signup_${crypto.randomUUID()}`;
      const invite = { id, email: emailAddress, emailBound: Boolean(emailAddress), createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), revokedAt: null, redeemedAt: null, redeemedOrgId: null, accessExpiresAt: null, accessDurationDays: 60, extensionUrl: "https://x.com/anirudh_twt", complimentaryAppliedAt: null, complimentaryRevokedAt: null };
      signupInvitations.set(id, invite); signupCodes.set(inviteCode, id);
      const inviteUrl = `${url.origin}/app#invite=${encodeURIComponent(inviteCode)}`;
      if (body.sendEmail === true) return json({ invite, inviteCode, inviteUrl, emailDelivery: "demo" }, 201);
      return json({ invite, inviteCode, inviteUrl }, 201);
    }
    const revoke = url.pathname.match(/^\/api\/admin\/signup-invites\/([^/]+)\/revoke$/);
    if (req.method === "POST" && revoke) {
      const invite = signupInvitations.get(decodeURIComponent(revoke[1]));
      if (!invite) return json({ error: "Invite not found." }, 404);
      invite.revokedAt = new Date().toISOString();
      if (invite.complimentaryAppliedAt) { invite.complimentaryRevokedAt = invite.revokedAt; demoFriendGrant.revokedAt = invite.revokedAt; }
      return json({ invite, revocationPending: false });
    }
    return json({ error: "not found" }, 404, signupLinkHeaders);
  }
  if (route === "GET /api/billing") { const access = demoAccess(); return json({ mode: demoSelfHosted ? "self-hosted" : "hosted", planId: access.complimentary?.active ? "complimentary" : "trial", status: access.complimentary?.active ? "complimentary" : "trial", ...access, trialEndsAt: new Date(Date.now() + 14 * 86_400_000).toISOString(), currentPeriodEndsAt: null, cancelAtPeriodEnd: false, checkoutAvailable: false, portalAvailable: false }); }
  if (route === "POST /api/billing/checkout" || route === "POST /api/billing/portal") return json({ error: "Payments are disabled in the local preview. No charge was made." }, 503);
  if (url.pathname === "/api/insights") return handleDemoInsights(req, url);
  if (url.pathname === "/api/review" || url.pathname.startsWith("/api/review/")) return handleDemoReview(req, url);
  if (url.pathname === "/api/showcase") {
    const workspaceId = session.org.id;
    if (session.role !== "owner") return json({ error: "Only a workspace owner can manage showcase settings" }, 403);
    try {
      if (req.method !== "GET" && req.method !== "PUT") return json({ error: "method not allowed" }, 405, { Allow: "GET, PUT" });
      if (req.method === "PUT") {
        if (Number(req.headers.get("content-length")) > SHOWCASE_PAYLOAD_LIMIT) throw new ShowcaseError("Profile payload is too large", 413);
        const raw = await req.text();
        if (new TextEncoder().encode(raw).byteLength > SHOWCASE_PAYLOAD_LIMIT) throw new ShowcaseError("Profile payload is too large", 413);
        let input: unknown;
        try { input = JSON.parse(raw); } catch { throw new ShowcaseError("Expected a profile object"); }
        let showTokens: boolean | undefined;
        if (input && typeof input === "object" && !Array.isArray(input) && Object.hasOwn(input, "showTokens")) {
          const { showTokens: value, ...rest } = input as Record<string, unknown>;
          if (typeof value !== "boolean") throw new ShowcaseError("showTokens must be true or false");
          showTokens = value; input = rest;
        }
        const profile = parseShowcaseInput(input), previous = showcaseProfiles.get(workspaceId);
        if (!Object.hasOwn(input as object, "layout")) profile.layout = previous?.layout ?? "studio";
        if (!Object.hasOwn(input as object, "highlights")) profile.highlights = previous?.highlights ?? [];
        if (!Object.hasOwn(input as object, "photo")) profile.photo = previous?.photo ?? null;
        const kind = session.org.kind === "personal" ? "personal" : "team";
        const availableTeams = session.orgs.filter((org: any) => org.kind === "team").map((org: any) => org.id);
        if (!Object.hasOwn(input as object, "sourceTeams")) profile.sourceTeams = previous?.sourceTeams || [];
        if ((profile.sourceTeams || []).some(id => kind !== "personal" || !availableTeams.includes(id))) throw new ShowcaseError("Choose teams you currently belong to");
        const photo = typeof profile.photo === "string" ? await normalizeProfilePhoto(profile.photo) : null;
        profile.photo = photo?.dataUrl ?? null;
        if ([...showcaseProfiles].some(([orgId, value]) => orgId !== workspaceId && value.slug === profile.slug)) {
          return json({ error: "That showcase address is already taken" }, 409);
        }
        showcaseProfiles.set(workspaceId, profile);
        if (showTokens !== undefined) showcaseTokens.set(workspaceId, showTokens);
        if (photo) showcasePhotos.set(workspaceId, photo); else showcasePhotos.delete(workspaceId);
        showcaseRevisions.set(workspaceId, (showcaseRevisions.get(workspaceId) || 0) + 1);
        await demoStreams.refresh();
      }
      const stored = showcaseProfiles.get(workspaceId) ?? { slug: "", displayName: "", bio: "", published: false, showActivity: false, layout: "studio", highlights: [], photo: null };
      const profile = { ...stored, sourceTeams: stored.sourceTeams || [], showTokens: showcaseTokens.get(workspaceId) !== false };
      const scope = { kind: session.org.kind, teams: session.org.kind === "personal" ? session.orgs.filter((org: any) => org.kind === "team").map(({id, name, slug}: any) => ({id, name, slug})) : [] };
      return json({ scope, profile, urls: showcaseUrls(profile, url.origin), preview: showcaseActivity(profile, workspaceId, true) }, 200, { "Cache-Control": "no-store" });
    } catch (error) {
      if (error instanceof ShowcaseError) return json({ error: error.message }, error.status);
      return json({ error: "Profile could not be saved" }, 400);
    }
  }
  if (route === "GET /api/actions") return listActions(url);
  if (route === "POST /api/actions") return recordAction(req);
  if (route === "GET /api/activities") return listActivities(url);
  if (req.method === "GET" && url.pathname.startsWith("/api/activities/")) return getActivity(url);
  if (route === "GET /api/pages") {
    const source = url.searchParams.get("fixture") === "empty" ? [] : [...pages.filter((page: any) => pageWorkspaces.get(page.slug) === session.org.id), ...demoSharedPages(session.org.id)];
    const scope = url.searchParams.get("scope");
    const rows = source.filter((row: any) => !scope || row.scope === scope).sort((a: any, b: any) => b.updated_at.localeCompare(a.updated_at));
    return json({ ...windowRows(rows, url, "pages", 48), scopes: [...new Set(source.map((row: any) => row.scope))] });
  }
  if (route === "GET /api/search") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const scope = url.searchParams.get("scope");
    const results = q ? [...pages.filter((row: any) => pageWorkspaces.get(row.slug) === session.org.id), ...demoSharedPages(session.org.id)].filter((row: any) => (!scope || row.scope === scope) && `${row.slug} ${row.title} ${row.body || ""}`.toLowerCase().includes(q)).map((row: any) => ({ ...row, snippet: row.body })) : [];
    return json({ results: results.slice(0, integer(url, "limit", 48, 100)) });
  }
  if (route === "GET /api/page") {
    const slug = url.searchParams.get("slug");
    const row = pages.find((page: any) => page.slug === slug && pageWorkspaces.get(page.slug) === session.org.id) || demoSharedPages(session.org.id).find(page => page.slug === slug);
    return row ? json(details.get(slug!) || { page: row, links: [], timeline: [] }) : json({ error: "not found" }, 404);
  }
  if (route === "POST /api/capture") return capture(req);
  if (route === "DELETE /api/page") {
    const slug = url.searchParams.get("slug");
    const row = pages.find((page: any) => page.slug === slug && pageWorkspaces.get(page.slug) === session.org.id);
    if (!row) return json({ error: "not found" }, 404);
    forgotten.set(slug!, { row, detail: details.get(slug!), workspaceId: session.org.id });
    pages = pages.filter((page: any) => page.slug !== slug);
    details.delete(slug!);
    return json({ ok: true, slug, recoverable: true });
  }
  if (route === "POST /api/page/restore") {
    const body = await bodyObject(req);
    const record = forgotten.get(body?.slug);
    if (!record || record.workspaceId !== session.org.id) return json({ error: "not found" }, 404);
    pages.unshift(record.row);
    if (record.detail) details.set(body.slug, record.detail);
    forgotten.delete(body.slug);
    return json({ ok: true, slug: body.slug });
  }
  if (route === "GET /api/onboarding") return json(demoOnboarding());
  if (route === "GET /api/wiring") return json(wiring(url));
  if (url.pathname === "/api/connections") {
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (!["owner", "member"].includes(session.role)) return json({ error: "forbidden" }, 403, headers);
    if (req.method === "GET") return json({ ...demoConnections(workspaceId), identities: demoWorkspaceIdentities(workspaceId) }, 200, headers);
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405, { ...headers, Allow: "GET, POST" });
    if (session.role !== "owner" || req.headers.get("x-engram-console") !== "1" || (req.headers.get("origin") && req.headers.get("origin") !== url.origin)) return json({ error: "Only workspace owners can manage connections." }, 403, headers);
    if (!expectedWorkspace) return json({ error: "Select a workspace before managing connections." }, 400, headers);
    const body = await bodyObject(req);
    if (!body || Object.keys(body).some(key => !["id", "action"].includes(key)) || typeof body.id !== "string" || !["archive", "restore", "delete"].includes(body.action)) return json({ error: "Choose a connection and a valid action." }, 400, headers);
    const accessKey = workspaceTokens(workspaceId).find(token => `token:${token.id}` === body.id && !token.name.startsWith("operator-candidate-smoke-"));
    const signIn = oauthConnections.find(connection => connection.orgId === workspaceId && demoOauthConnectionId(connection) === body.id);
    if (!accessKey && !signIn) return json({ error: "Connection not found." }, 404, headers);
    const key = `${workspaceId}:${body.id}`, previous = connectionLifecycle.get(key) || { archivedAt: null, deletedAt: null };
    if (previous.deletedAt && body.action !== "delete") return json({ error: "Connection not found." }, 404, headers);
    const now = new Date().toISOString();
    if (body.action !== "restore") {
      if (accessKey) accessKey.revokedAt ||= now;
      if (signIn) signIn.status = "revoked";
    }
    const lifecycle = body.action === "archive" ? { ...previous, archivedAt: previous.archivedAt || now }
      : body.action === "delete" ? { ...previous, deletedAt: previous.deletedAt || now }
      : { ...previous, archivedAt: null };
    connectionLifecycle.set(key, lifecycle);
    return json({ ok: true, id: body.id, action: body.action, ...lifecycle }, 200, headers);
  }
  if (url.pathname === "/api/agent-identities") {
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (!["owner", "member"].includes(session.role)) return json({ error: "forbidden" }, 403, headers);
    if (req.method === "GET") return json({ identities: demoWorkspaceIdentities(workspaceId) }, 200, headers);
    if (session.role !== "owner" || req.headers.get("x-engram-console") !== "1") return json({ error: "Only a workspace owner can change an agent's name and logo" }, 403, headers);
    const body = await bodyObject(req);
    const connection = demoConnections(workspaceId).connections.find((row: any) => row.id === body?.id);
    if (!connection) return json({ error: "Connection not found" }, 404, headers);
    const key = `${workspaceId}:${connection.agent}`;
    const row = demoIdentities.get(key) ?? { agent: connection.agent, kind: connection.kind, reportedName: null, reportedLogo: null, reportedAt: null, ownerName: null, ownerLogo: null, locked: false };
    if (body.reset === true) Object.assign(row, { reportedName: null, reportedLogo: null, reportedAt: null, ownerName: null, ownerLogo: null });
    if (typeof body.name === "string") { const name = body.name.replace(/\s+/g, " ").trim(); if ([...name].length > 60) return json({ error: "Name must be at most 60 characters" }, 400, headers); row.ownerName = name || null; }
    if (typeof body.logo === "string") {
      if (!body.logo) row.ownerLogo = null;
      else { try { row.ownerLogo = (await normalizeSquarePng(body.logo, [64, 128, 256, 512], 64)).dataUrl; } catch { return json({ error: "Logos must be a square PNG data URL (64, 128, 256, 512 px, 8-bit RGB or RGBA, up to 512 KB)." }, 400, headers); } }
    }
    if (typeof body.locked === "boolean") row.locked = body.locked;
    demoIdentities.set(key, row);
    return json({ identity: demoIdentity(row) }, 200, headers);
  }
  if (route === "GET /api/tokens") return json({ tokens: workspaceTokens(workspaceId).map(({ id: _, orgId: __, ...token }) => token), mcp: `${url.origin}/mcp` });
  if (route === "POST /api/tokens") {
    const body = await bodyObject(req);
    const name = string(body?.name);
    if (!name) return json({ error: "A connection name is required." }, 400);
    if (workspaceTokens(workspaceId).some(token => token.name === name)) return json({ error: "That connection name already exists." }, 400);
    let source;
    try {
      source = parseReportedSource(body?.harness, body?.sourceLabel);
      if (source.sourceLabel && !source.harness) throw new Error("harness is required for a source label");
    }
    catch { return json({ error: "Choose a valid agent source." }, 400); }
    const canWrite = body?.canWrite !== false;
    tokens.push({ id: Math.max(0, ...tokens.map(token => token.id)) + 1, orgId: workspaceId, name, canWrite, ...source, createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null, issuerKind: "member", issuedBy: session.email });
    return json({ name, canWrite, ...source, token: "eng_demo_token_not_valid_in_production", ...wiring(url, "eng_demo_token_not_valid_in_production") });
  }
  if (route === "POST /api/tokens/source") {
    if (session.role !== "owner") return json({ error: "Only workspace owners can edit connection sources." }, 403);
    const body = await bodyObject(req), token = workspaceTokens(workspaceId).find(row => row.name === body?.name && !row.revokedAt);
    if (!token) return json({ error: "not found" }, 404);
    try {
      const source = parseReportedSource(body?.harness, body?.sourceLabel);
      if (source.sourceLabel && !source.harness) throw new Error("harness is required for a source label");
      Object.assign(token, source);
    }
    catch { return json({ error: "Choose a valid agent source." }, 400); }
    return json({ name: token.name, harness: token.harness, sourceLabel: token.sourceLabel });
  }
  if (route === "POST /api/tokens/revoke" || route === "POST /api/tokens/write") {
    if (session.role !== "owner") return json({ error: "Only workspace owners can manage connection access." }, 403);
    const body = await bodyObject(req);
    const token = workspaceTokens(workspaceId).find(row => row.name === body?.name && !row.revokedAt);
    if (!token) return json({ error: "not found" }, 404);
    if (route.endsWith("revoke")) token.revokedAt = new Date().toISOString();
    else token.canWrite = body?.canWrite !== false;
    return json({ ok: true });
  }
  if (route === "GET /api/policies") return json({ policies: session.org.policies });
  if (route === "PUT /api/policies") {
    const body = await bodyObject(req);
    session.org.policies = parsePolicies({ ...session.org.policies, ...(body?.policies || {}) });
    workspacePolicies.set(session.org.id, session.org.policies);
    return json({ policies: session.org.policies });
  }
  if (route === "GET /api/members") return json({ members: [{ id: 1, orgId: session.org.id, email: session.email, role: "owner" }], invites: invitations.get(session.org.id) || [] });
  if (route === "POST /api/invites") {
    const body = await bodyObject(req);
    if (typeof body?.email !== "string" || !body.email.includes("@")) return json({ error: "An email is required." }, 400);
    invitations.set(session.org.id, [...(invitations.get(session.org.id) || []), { email: body.email, role: "member" }]);
    return json({ email: body?.email, role: "member", url: `${url.origin}/app#join=inv_dev`, demo: true });
  }
  if (route === "DELETE /api/invites") {
    const body = await bodyObject(req);
    invitations.set(session.org.id, (invitations.get(session.org.id) || []).filter(invite => invite.email !== body?.email));
    return json({ ok: true });
  }
  if (route === "GET /api/orgs") return json({ orgs: session.orgs });
  if (route === "POST /api/session/switch") {
    const body = await bodyObject(req);
    const next = session.orgs.find((org: any) => org.id === Number(body?.orgId));
    if (!next) return json({ error: "not found" }, 404);
    session.org = { ...session.org, ...next, policies: workspacePolicies.get(next.id) || parsePolicies({}) };
    return json(demoSession());
  }
  return json({ error: "not found" }, 404);
}

// Local fixtures only. Neither session content nor simulated credentials leave the demo.
const demoRemoteHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const demoRemoteWorkspace = session.org.id;
const demoHost = "studio-mac";
const demoPairingDetails = {
  hostEd25519PubHex: "ab".repeat(32), hostX25519PubHex: "cd".repeat(32), relayUrl: null, lanUrl: null,
};
type DemoRemoteDevice = {
  workspaceId: number; hostId: string; id: string; label: string; kind: string; displayProfile: string;
  sigAlg: string; capsMask: number; createdAt: string; revokedAt: string | null; lastSeenAt: string | null;
};
const demoRemoteDevices: DemoRemoteDevice[] = [
  { workspaceId: demoRemoteWorkspace, hostId: demoHost, id: "11".repeat(16), label: "Ada’s phone", kind: "phone",
    displayProfile: "RichMobile", sigAlg: "EcdsaP256", capsMask: 7, createdAt: new Date(Date.now() - 86_400_000).toISOString(),
    revokedAt: null, lastSeenAt: new Date().toISOString() },
  { workspaceId: demoRemoteWorkspace, hostId: demoHost, id: "22".repeat(16), label: "Desk display", kind: "handheld",
    displayProfile: "Epaper296x128", sigAlg: "EcdsaP256", capsMask: 3, createdAt: new Date(Date.now() - 7_200_000).toISOString(),
    revokedAt: null, lastSeenAt: new Date(Date.now() - 60_000).toISOString() },
];
const demoRemoteOffers = new Map<string, { workspaceId: number; hostId: string; expiresAt: number }>();

function demoRemoteSessions(workspaceId: number) {
  if (workspaceId !== demoRemoteWorkspace) return { sessions: [], meanNeglectMs: 0, meanInteractionMs: 0, metrics: { fanOut: 0, attentionDemand: 0 } };
  const expiresAtMs = (Math.floor(Date.now() / 300_000) + 1) * 300_000;
  const nowIso = new Date().toISOString();
  return {
    meanNeglectMs: 90_000,
    meanInteractionMs: 30_000,
    metrics: { meanNeglectMs: 90_000, meanInteractionMs: 30_000, fanOut: 4, attentionDemand: 0.25 },
    sessions: [
      {
        id: "demo-retry", hostId: demoHost, harness: "claude-code", agent: "claude-code", label: "Bound retry delays", repo: "atlas-api", branch: "feat/retry-bounds",
        tier: "NativeRpc", status: "WaitingPermission", autonomy: "Guarded", taint: 2, example: true, updatedAt: nowIso,
        items: [
          { id: "retry-1", kind: "text", role: "user", text: "Cap exponential backoff at 8 seconds and verify the PR test file.", timestamp: nowIso },
          { id: "retry-2", kind: "text", role: "assistant", text: "Updated src/retry.ts. I read the external PR test file and want to run it next.", timestamp: nowIso },
          { id: "retry-3", kind: "diff", diff: [
            "diff --git a/src/retry.ts b/src/retry.ts", "--- a/src/retry.ts", "+++ b/src/retry.ts",
            "@@ -12,3 +12,3 @@", " export function delay(attempt: number) {",
            "-  return 250 * 2 ** attempt", "+  return Math.min(8000, 250 * 2 ** attempt)", " }",
          ].join("\n"), timestamp: nowIso },
        ],
        gates: [
          {
            boot_epoch: 1, gate_id: expiresAtMs.toString(16).padStart(32, "0"), kind: "Exec", summary: "bun test test/retry.test.ts",
            taint: 2, expires_at_ms: expiresAtMs, repo: "atlas-api", state: "pending",
            operation: {
              harness: "claude-code", tool_name: "exec", argv: ["bun", "test", "test/retry.test.ts"],
              cwd: "/workspace/atlas-api", repo: "atlas-api", target_path: null, content_sha256: null, env_delta: [],
            },
            operation_digest: "0e2215e0a42817b36c9edbbfe07dfd37110f35119f9e4e4959c1af534d43c571",
          },
        ],
        terminal: { rev: 1, cols: 80, rows: 10, cursorRow: 2, cursorCol: 0, lines: [
          "$ git diff --stat", " src/retry.ts | 2 +-", "Waiting for approval to run bun test test/retry.test.ts",
          "", "", "", "", "", "", "",
        ] },
      },
      {
        id: "demo-sync", hostId: demoHost, harness: "codex", agent: "codex", label: "Test offline sync", repo: "atlas-client", branch: "fix/reconnect",
        tier: "LivePty", status: "Running", readOnly: true, taint: 0, example: true, updatedAt: nowIso,
        items: [
          { id: "sync-1", kind: "text", role: "assistant", text: "Attached to the supervised test runner over Live PTY.", timestamp: nowIso },
        ],
        gates: [],
        terminal: { rev: 2, cols: 80, rows: 10, cursorRow: 4, cursorCol: 0, lines: [
          "$ bun test test/sync.test.ts", "test/sync.test.ts:", "(pass) resumes an interrupted upload",
          "(pass) skips duplicate events", "Running reconnect tests…", "", "", "", "", "",
        ] },
      },
      {
        id: "demo-audit", hostId: demoHost, harness: "antigravity", agent: "antigravity", label: "Review sync accessibility", repo: "atlas-client", branch: "main",
        tier: "ObservedHook", status: "Running", readOnly: true, taint: 0, example: true, updatedAt: nowIso,
        items: [
          { id: "audit-1", kind: "text", role: "user", text: "Check whether the sync status is announced to screen readers.", timestamp: nowIso },
          { id: "audit-2", kind: "text", role: "assistant", text: "The offline banner has a status region. The retry counter updates outside it.", timestamp: nowIso },
          { id: "audit-3", kind: "text", role: "assistant", text: "I’m checking the reconnect path for duplicate announcements.", timestamp: nowIso },
        ],
        gates: [],
        terminal: { rev: 0, cols: 80, rows: 10, cursorRow: 0, cursorCol: 0, lines: ["", "", "", "", "", "", "", "", "", ""] },
      },
    ],
  };
}

async function handleDemoRemote(req: Request, url: URL, workspaceId: number) {
  const route = `${req.method} ${url.pathname}`;
  const devices = demoRemoteDevices.filter(device => device.workspaceId === workspaceId);
  if (route === "GET /api/remote/devices") return json({ devices, demo: true });
  if (route === "GET /api/remote/demo-sessions") return json({ ...demoRemoteSessions(workspaceId), demo: true });
  if (!session.canWrite || session.role === "guest" || req.headers.get("x-engram-console") !== "1") return json({ error: "forbidden" }, 403);
  const deletion = url.pathname.match(/^\/api\/remote\/devices\/([^/]+)$/);
  if (req.method === "DELETE" && deletion) {
    const device = devices.find(item => item.id === deletion[1]);
    if (!device) return json({ error: "Device not found" }, 404);
    device.revokedAt ??= new Date().toISOString();
    return json({ ok: true, revocationScope: "account_mirror", hostRevocationPending: true, relayRevoked: false, demo: true });
  }
  const body = await bodyObject(req);
  const now = Date.now();
  if (route === "POST /api/remote/pairing/offer") {
    for (const [key, entry] of demoRemoteOffers) if (entry.expiresAt <= now) demoRemoteOffers.delete(key);
    const hostId = string(body?.hostId) || demoHost, pairingCode = randomBytes(32).toString("base64url"), expiresAt = now + 300_000;
    demoRemoteOffers.set(createHash("sha256").update(pairingCode).digest("hex"), { workspaceId, hostId, expiresAt });
    return json({ id: randomBytes(16).toString("hex"), hostId, pairingCode, expiresAt: new Date(expiresAt).toISOString(),
      ...demoPairingDetails, demo: true }, 201);
  }
  if (route === "POST /api/remote/pairing/complete") {
    const hash = createHash("sha256").update(string(body?.pairingCode)).digest("hex");
    const offer = demoRemoteOffers.get(hash);
    if (!offer || offer.workspaceId !== workspaceId || offer.expiresAt <= now) return json({ error: "Pairing code unavailable" }, 409);
    if (body?.routingId !== undefined && (typeof body.routingId !== "string" || !/^[0-9a-f]{64}$/i.test(body.routingId))) {
      return json({ error: "Invalid routingId" }, 400);
    }
    demoRemoteOffers.delete(hash);
    const device = { workspaceId, id: randomBytes(16).toString("hex"), hostId: offer.hostId,
      label: string(body.label) || "Demo browser", kind: string(body.kind) || "browser", capsMask: 7,
      displayProfile: string(body.displayProfile) || "RichMobile", sigAlg: string(body.sigAlg) || "Ed25519",
      createdAt: new Date(now).toISOString(), revokedAt: null, lastSeenAt: null };
    demoRemoteDevices.push(device);
    return json({ device, ...demoPairingDetails, demo: true }, 201);
  }
  if (route === "POST /api/remote/relay-token" || route === "POST /api/remote/wakeup") {
    if (!devices.some(device => device.id === body?.deviceId && !device.revokedAt)) return json({ error: "Device unavailable" }, 404);
    if (route === "POST /api/remote/wakeup") return json({ ok: true, queued: false, reason: "push_optional", demo: true });
    if (typeof body?.routingId !== "string" || !/^[0-9a-f]{64}$/i.test(body.routingId)) {
      return json({ error: "Invalid routingId" }, 400);
    }
    return json({ demo: true, token: "demo-only", expiresAt: new Date(now + 600_000).toISOString() });
  }
  return json({ error: "not found" }, 404);
}

function demoExternalStatus() {
  return { consented: session.org.policies.externalAiProcessing === true, generativeConsented: session.org.policies.externalAiProcessing === true, jevConsented: session.org.policies.jevProcessing === true, configured: demoJevSummary().configured, jevConfigured: demoJevSummary().configured, embeddingConfigured: false, generativeConfigured: false };
}

function demoJevSummary() {
  const settings = demoJevSettings.get(session.org.id) || { enabled: false, monthlyBudgetUsd: "0" };
  const eligibility = demoSelfHosted ? "self-hosted" : session.org.id === 2 && session.org.kind === "personal" ? "operator-funded" : "subscription-required";
  const configured = eligibility !== "subscription-required";
  const start = new Date(), end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
  const unavailableReason = !settings.enabled ? "disabled" : !configured ? "not-configured" : !demoSelfHosted && Number(settings.monthlyBudgetUsd) <= 0 ? "budget-reached" : null;
  return { enabled: settings.enabled, available: unavailableReason === null, canManage: session.role === "owner" && Boolean(session.email), configured, eligibility, unavailableReason, pricing: demoJevPricing,
    budget: { monthlyUsd: settings.monthlyBudgetUsd, spentUsd: "0", remainingUsd: settings.monthlyBudgetUsd, periodStartsAt: start.toISOString(), periodEndsAt: end.toISOString(), softLimit: true },
    usage: { calls: 0, inputTokens: "0", outputTokens: "0", pendingCalls: 0, unknownCalls: 0 }, demo: true };
}

async function handleDemoInsights(req: Request, url: URL) {
  const headers = { "Cache-Control": "no-store" };
  try {
    if (req.method === "GET") {
      const id = url.searchParams.get("jobId");
      if (id && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) return json({ error: "Invalid job identifier" }, 400, headers);
      const own = [...insightJobs.values()].filter(record => record.workspaceId === session.org.id);
      const record = id ? own.find(record => record.job.id === id) : own.at(-1);
      if (id && !record) return json({ error: "Insight job not found" }, 404, headers);
      if (record && record.job.status === "queued" && Date.now() >= record.readyAt) {
        const source = latestDemoActions(record.workspaceId).map((action: any) => ({ ...action, activityId: logicalActivityId(action) }));
        const filtered = record.request.activityId ? source.filter((action: any) => action.activityId === record.request.activityId) : source;
        record.result = analyzeActions({ actions: filtered, q: record.request.q });
        record.job.status = "completed"; record.job.updatedAt = new Date().toISOString();
      }
      return json({ job: record?.job || null, result: record?.result || null, external: demoExternalStatus(), demo: true }, 200, headers);
    }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405, { ...headers, Allow: "GET, POST" });
    const text = await req.text();
    if (text.length > 2000) return json({ error: "Insight request too large" }, 413, headers);
    let body;
    try { body = JSON.parse(text); } catch { return json({ error: "Invalid JSON" }, 400, headers); }
    const input = parseInsightRequest(body);
    if (input.activityId && !activityDetail(workspaceActions(), input.activityId)) return json({ error: "Activity not found" }, 404, headers);
    const pending = [...insightJobs.values()].find(record => record.workspaceId === session.org.id && ["queued", "running"].includes(record.job.status));
    if (pending) return JSON.stringify(pending.request) === JSON.stringify(input)
      ? json({ job: pending.job, external: demoExternalStatus(), demo: true }, 202, headers)
      : json({ error: "Another check is running. Wait for it to finish before starting a different check." }, 409, headers);
    const recentCount = [...insightJobs.values()].filter(record => record.workspaceId === session.org.id && Date.parse(record.job.createdAt) >= Date.now() - 3_600_000).length;
    if (recentCount >= 10) return json({ error: "Hourly check limit reached. Try again later." }, 429, headers);
    const createdAt = new Date().toISOString(), id = crypto.randomUUID();
    const record = { workspaceId: session.org.id, job: { id, status: "queued", createdAt, updatedAt: createdAt }, request: input, result: null, readyAt: Date.now() + 250 };
    insightJobs.set(id, record);
    return json({ job: record.job, external: demoExternalStatus(), demo: true }, 202, headers);
  } catch (error) {
    if (error instanceof ActionError) return json({ error: error.message }, error.status, headers);
    throw error;
  }
}

async function handleDemoReview(req: Request, url: URL) {
  const headers = { "Cache-Control": "no-store" };
  if (req.method === "GET" && url.pathname === "/api/review") {
    const state = url.searchParams.get("state") || "pending", kind = url.searchParams.get("kind");
    const rows = demoReviews.filter(item => reviewWorkspaces.get(item.id) === session.org.id && item.state === state && (!kind || item.kind === kind));
    return json({ ...windowRows(rows, url, "items", 40), demo: true }, 200, headers);
  }
  const id = req.method === "GET" ? Number(url.searchParams.get("id")) : Number((await bodyObject(req))?.id);
  if (!Number.isSafeInteger(id) || id < 1) return json({ error: "bad request" }, 400, headers);
  const item = demoReviews.find(item => item.id === id && reviewWorkspaces.get(item.id) === session.org.id);
  if (!item) return json({ error: "not found" }, 404, headers);
  const entry = item.entryId ? reviewEntries.get(item.entryId) || null : null;
  if (req.method === "GET" && url.pathname === "/api/review/item") return json({ item, entry, demo: true }, 200, headers);
  const action = url.pathname.slice("/api/review/".length);
  if (req.method !== "POST" || !["approve", "defer", "reject"].includes(action)) return json({ error: "not found" }, 404, headers);
  if (session.role !== "owner" && !(session.role === "member" && session.org.policies.reviewApprovers === "members")) return json({ error: "forbidden" }, 403, headers);
  if (item.state !== "pending") return json({ error: "already resolved", item }, 400, headers);
  if (action === "approve") {
    const plan = reviewPlan(item, entry);
    if (!plan.supported) return json({ error: "unsafe or incomplete proposal", item }, 400, headers);
    if (["duplicate", "refine", "contradict"].includes(item.kind) && entry) {
      const page = pages.find((page: any) => page.slug === entry.slug);
      const detail = details.get(entry.slug) || { page, links: [], timeline: [] };
      detail.links = [...(detail.links || []), { source: entry.slug, target: item.payload.otherSlug, relation: item.kind }];
      details.set(entry.slug, detail);
    } else if (item.kind === "supersede" && entry) entry.status = "superseded";
    else if (item.kind === "stale" && entry) {
      const page = pages.find((page: any) => page.slug === entry.slug);
      if (page) page.tags = [...new Set([...(page.tags || []), "stale"])];
    } else if (item.kind === "cluster") {
      const target = plan.target!, members = Array.isArray(item.payload.members) ? item.payload.members : [];
      const body = `# ${item.payload.title || target}\n\n${members.map(member => `- [[${member}]]`).join("\n")}\n`;
      const existing = pages.find((page: any) => page.slug === target);
      const page = { ...(existing || {}), slug: target, title: item.payload.title || target, body, type: "note", source_id: "demo", scope: "shared", updated_at: new Date().toISOString() };
      pages = [page, ...pages.filter((row: any) => row.slug !== target)]; pageWorkspaces.set(target, session.org.id); details.set(target, { page, links: [], timeline: [] });
    }
  }
  item.state = action === "approve" ? "applied" : action === "defer" ? "deferred" : "rejected";
  Object.assign(item, { resolvedAt: new Date().toISOString(), resolvedBy: session.name });
  return json({ ok: true, item, demo: true }, 200, headers);
}

// Mirrors the SQL roll-up: one identity, under its latest explicit known product.
export function demoAgentProducts(rows: any[], sourceRows = rows) {
  const byAgent = new Map<string, { product: string; receivedAt: number; occurredAt: number; actions: number }>();
  for (const row of rows) {
    const entry = byAgent.get(row.agent) ?? { product: "other", receivedAt: -Infinity, occurredAt: -Infinity, actions: 0 };
    entry.actions++;
    byAgent.set(row.agent, entry);
  }
  for (const row of sourceRows) {
    const entry = byAgent.get(row.agent);
    if (!entry) continue;
    const product = typeof row.harness === "string" ? row.harness.toLowerCase() : "other";
    const receivedAt = Date.parse(row.recordedAt), occurredAt = Date.parse(row.occurredAt);
    if (product !== "other" && Object.hasOwn(PRODUCTS, product) && Number.isFinite(receivedAt) && Number.isFinite(occurredAt)
      && (receivedAt > entry.receivedAt || receivedAt === entry.receivedAt && (occurredAt > entry.occurredAt || occurredAt === entry.occurredAt && product < entry.product))) {
      Object.assign(entry, { product, receivedAt, occurredAt });
    }
    byAgent.set(row.agent, entry);
  }
  const products = new Map<string, { agents: number; actions: number }>();
  for (const { product, actions } of byAgent.values()) {
    const total = products.get(product) ?? { agents: 0, actions: 0 };
    total.agents++; total.actions += actions; products.set(product, total);
  }
  return [...products].map(([product, total]) => ({ product, ...total }));
}

// Local preview only: sample token counts in the contract's shape, so the
// profile flex can be reviewed without a connector. A fixed base plus a steady
// sample burn that steps on each 5-second stream poll, so counters visibly move.
// Real profiles get these numbers from the gateway, never from this code.
const demoTokenEpoch = Date.now();
const demoTokenShare = { input: .05, output: .03, cacheRead: .82, cacheWrite: .1 } as const;
const demoTokenBase = { input: 61_204_118, output: 23_940_552, cacheRead: 1_612_877_903, cacheWrite: 143_519_224 };
const demoTokenDays = [0.62, 1.1, 0.94, 1.38, 0.71, 0, 0.18, 0.88, 1.27, 1.04, 1.52, 0.9, 0.12, 0, 0.74, 1.18, 1.41, 0.97, 1.63, 0.3, 0.08];
function demoTokens(enabled: boolean, now = new Date()) {
  if (!enabled) return { enabled: false, total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, today: 0, lastHour: 0, lastTwoHours: null, todayComplete: false, windowStartedAt: null, daily: [], agents: [], updatedAt: null, source: "local-session-logs" };
  const step = Math.floor(Math.max(0, now.getTime() - demoTokenEpoch) / 5000);
  const burn = step * 38_400 + (step % 4) * 9_150;
  const parts = Object.fromEntries(Object.entries(demoTokenBase).map(([key, value]) => [key, value + Math.floor(burn * demoTokenShare[key as keyof typeof demoTokenShare])])) as typeof demoTokenBase;
  const total = parts.input + parts.output + parts.cacheRead + parts.cacheWrite;
  const today = 18_420_331 + burn;
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const daily = Array.from({ length: 84 }, (_, index) => {
    const date = new Date(midnight - (83 - index) * 86_400_000).toISOString().slice(0, 10);
    return { date, count: index === 83 ? today : Math.round(13_900_000 * demoTokenDays[index % demoTokenDays.length] * (0.55 + index / 160)) };
  });
  const agents = [["claude-code", "Claude Code", .61], ["codex", "Codex", .27], ["cursor", "Cursor", .09], ["other", "Agent", .03]] as const;
  return {
    enabled: true, total, ...parts, today, lastHour: 1_284_550 + burn, lastTwoHours: 1_284_550 + burn, todayComplete: true, windowStartedAt: new Date(now.getTime() - 86_400_000).toISOString(), daily,
    agents: agents.map(([product, label, share]) => ({ product, label, tokens: Math.floor(total * share) })),
    updatedAt: now.toISOString(), source: "local-session-logs",
  };
}

function showcaseActivity(profile: ShowcaseProfile, workspaceId = session.org.id, preview = false) {
  const snapshot = demoShowcaseActivity(profile, workspaceId, preview);
  const rows = demoProfileRows(profile, workspaceId).filter((row: any) => row.tool === "agent.task");
  return { ...snapshot, profile: { ...snapshot.profile, kind: session.orgs.find((org: any) => org.id === workspaceId)?.kind === "personal" ? "personal" : "team" }, stats: { ...snapshot.stats, completedTasks: rows.filter((row: any) => row.status === "completed").length },
    // The owner preview always carries counts so the draft switch can show them; the public view follows the saved switch.
    tokens: demoTokens(preview || showcaseTokens.get(workspaceId) !== false) };
}

// Illustrative ownership only: fixture actions except the separate fleet bot
// belong to the demo person. Real attribution is enforced by the gateway.
function demoProfileRows(profile: ShowcaseProfile, workspaceId: number, history = false) {
  const read = history ? workspaceActions : latestDemoActions;
  const own = read(workspaceId);
  const teams = profile.sourceTeams || [];
  return [...own, ...teams.flatMap(id => read(id).filter((row: any) => row.agent !== "fleet-vm"))];
}
function demoShowcaseActivity(profile: ShowcaseProfile, workspaceId = session.org.id, preview = false) {
  const rows = demoProfileRows(profile, workspaceId).filter((row: any) => !["list_actions", "record_action", "whoami"].includes(row.tool));
  const now = new Date();
  // Same authorization/ownership boundary as the fixture activity sources, but
  // based on connection metadata rather than historical action participants.
  const connections = [workspaceId, ...(profile.sourceTeams || [])].flatMap(id => demoConnections(id, now).connections
    .filter(connection => connection.status === "authorized" && !connection.archivedAt && (id === workspaceId || connection.agent !== "fleet-vm"))
    .map(connection => ({ kind: connection.kind, agent: connection.agent, harness: connection.harness,
      clientNames: connection.client?.harness ? [connection.client.label] : [], clientName: connection.client?.label,
      reportedProducts: workspaceActions(id).filter(row => row.agent === connection.agent).sort((a, b) => b.recordedAt.localeCompare(a.recordedAt)).map(row => row.harness) })));
  const connectedProducts = connectedProductList(connections);
  const cutoff = now.getTime() - 15 * 60_000;
  // Fixed illustrative coding counts for the explicitly labeled local demo.
  // Real profiles use only authenticated connector uploads from retained logs.
  const codingDay = (offset: number) => new Date(now.getTime() - offset * 86_400_000).toISOString().slice(0, 10);
  const coding = { available: true, edits: 240, commands: 420, reads: 500, searches: 124,
    first_day: codingDay(2), last_day: codingDay(0), updated_at: now.toISOString(),
    daily: [400, 400, 484].map((count, index) => ({ date: codingDay(2 - index), count })),
    products: [{ product: "claude-code", count: 900 }, { product: "codex", count: 384 }] };
  const recent = (row: any) => new Date(row.recordedAt).getTime() >= cutoff;
  const days = new Map<string, number>();
  const categories = new Map<string, number>();
  for (const row of rows) {
    const day = new Date(row.occurredAt).toISOString().slice(0, 10);
    const category = showcaseCategory(row.tool);
    days.set(day, (days.get(day) ?? 0) + 1);
    categories.set(category, (categories.get(category) ?? 0) + 1);
  }
  const latest = rows.map((row: any) => row.occurredAt).sort().at(-1) ?? null;
  return publicActivitySnapshot(profile, {
    total_actions: rows.length,
    completed_actions: rows.filter((row: any) => row.status === "completed").length,
    failed_actions: rows.filter((row: any) => row.status === "failed").length,
    running_actions: rows.filter((row: any) => row.status === "running").length,
    active_agents: new Set(rows.map((row: any) => row.agent)).size,
    active_days: days.size, updated_at: latest,
    working_agents: new Set(rows.filter((row: any) => row.status === "running" && recent(row)).map((row: any) => row.agent)).size,
    recently_active_agents: new Set(rows.filter(recent).map((row: any) => row.agent)).size,
    completed_agents: new Set(rows.filter((row: any) => row.status === "completed").map((row: any) => row.agent)).size,
    failed_agents: new Set(rows.filter((row: any) => row.status === "failed").map((row: any) => row.agent)).size,
    oldest_working_at: rows.filter((row: any) => row.status === "running" && recent(row)).map((row: any) => row.recordedAt).sort()[0] || null,
    working_products: demoAgentProducts(rows.filter((row: any) => row.status === "running" && recent(row))),
    working_actions: rows.filter((row: any) => row.status === "running" && recent(row)).length,
    stale_actions: rows.filter((row: any) => row.status === "running" && !recent(row)).length,
    last_activity_at: rows.map((row: any) => row.recordedAt).sort().at(-1) || null,
    daily: [...days].map(([date, count]) => ({ date, count })),
    tools: [...categories].map(([category, count]) => ({ category, count })),
    products: demoAgentProducts(rows, demoProfileRows(profile, workspaceId, true)),
  }, now, { rows: rows.map((row: any) => ({ id: row.id, agent: row.agent, action_key: row.actionKey, tool: row.tool, resource: row.resource, status: row.status, evidence: row.evidence, recorded_at: row.recordedAt, harness: row.harness })), scope: `demo:${workspaceId}:${profile.slug}`, key: "local-preview-public-activity-key", preview, connectedProducts, coding, photoUrl: preview ? profile.photo ?? null : showcasePhotoUrl(profile.slug, showcasePhotos.get(workspaceId)?.digest) });
}

function demoCardOptions(activity: { profile: { slug: string } }, url: URL) {
  const entry = publicDemoProfile(activity.profile.slug);
  return { origin: url.origin, photo: entry ? showcasePhotos.get(entry[0])?.bytes ?? null : null };
}

async function publicShowcase(req: Request, url: URL): Promise<Response | null> {
  const photo = /^\/api\/public\/activity\/([^/]+)\/photo\.png$/.exec(url.pathname);
  if (photo) {
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (!["GET", "HEAD"].includes(req.method)) return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
    const entry = validShowcaseSlug(photo[1]) ? publicDemoProfile(photo[1]) : null;
    const stored = entry ? showcasePhotos.get(entry[0]) : null;
    if (!stored || url.searchParams.get("v") !== stored.digest) return new Response(null, { status: 404, headers });
    return new Response(req.method === "HEAD" ? null : stored.bytes, { headers: { ...headers, "Content-Type": "image/png", "Content-Length": String(stored.bytes.length), "Cross-Origin-Resource-Policy": "cross-origin" } });
  }
  const stream = /^\/api\/public\/activity\/([^/]+)\/stream$/.exec(url.pathname);
  if (stream) return demoStreams.handle(req, stream[1]);
  const api = /^\/api\/public\/activity\/([^/]+)(\/card\.(?:svg|png))?$/.exec(url.pathname);
  const page = /^\/u\/([^/]+)$/.exec(url.pathname);
  if (!api && !page) return null;
  const headers: Record<string, string> = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (api && !api[2]) headers["Access-Control-Allow-Origin"] = "*";
  if (req.method === "OPTIONS" && api && !api[2]) return new Response(null, { status: 204, headers: { ...headers, "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS" } });
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
  const slug = (api ?? page)![1];
  const entry = validShowcaseSlug(slug) ? publicDemoProfile(slug) : null;
  if (!entry) return new Response(req.method === "HEAD" ? null : page ? renderUnavailableShowcasePage() : "Not Found", { status: 404, headers: { ...headers, "X-Robots-Tag": "noindex", "Content-Type": page ? "text/html; charset=utf-8" : "text/plain; charset=utf-8" } });
  const activity = showcaseActivity(entry[1], entry[0]);
  if (api && !api[2]) return new Response(req.method === "HEAD" ? null : JSON.stringify(activity), { headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
  const card = Boolean(api?.[2]);
  const format = card ? parseShowcaseCardFormat(url.searchParams.get("format")) : "og";
  const theme = card ? parseShowcaseCardTheme(url.searchParams.get("theme")) : "dark";
  if (card && (!format || !theme)) {
    return new Response(!format ? "Unsupported card format" : "Unsupported card theme", { status: 400, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
  }
  const png = Boolean(api?.[2].endsWith("png"));
  const cardOptions = { ...demoCardOptions(activity, url), format: format!, theme: theme! };
  const download = card && url.searchParams.get("download") === "1";
  const filename = download ? `edith-${sanitizeCardFilenamePart(activity.profile.slug)}-${format}-${theme}.${png ? "png" : "svg"}` : null;
  return new Response(req.method === "HEAD" ? null : card ? png ? await renderShowcasePng(activity, cardOptions) : renderShowcaseCard(activity, cardOptions) : renderShowcasePage(activity, url.origin).replace("</head>", '<meta name="engram-demo" content="sample-data"></head>'), {
    headers: { ...headers, "Content-Type": card ? png ? "image/png" : "image/svg+xml; charset=utf-8" : "text/html; charset=utf-8", ...(filename ? { "Content-Disposition": `attachment; filename="${filename}"` } : {}) },
  });
}

function workspaceActions(workspaceId = session.org.id) {
  return actions.filter((action: any) => actionWorkspaces.get(action.id) === workspaceId);
}

function workspaceTokens(workspaceId = session.org.id) {
  return tokens.filter(token => token.orgId === workspaceId);
}

function demoOnboarding(workspaceId = session.org.id) {
  // Local preview evidence is explicitly simulated, never production verification.
  const receipts = workspaceActions(workspaceId);
  const success = receipts.filter((row: any) => row.evidence === "observed" && row.status === "completed");
  const tool = (row: any) => String(row.tool).replace(/^engram\./, "");
  const checks = { agentConnected: success.length > 0,
    memorySaved: success.some((row: any) => ["remember", "put_page"].includes(tool(row))),
    memoryRecalled: success.some((row: any) => ["recall", "search", "get_page"].includes(tool(row))),
    taskReported: receipts.some((row: any) => row.evidence === "reported") };
  const step = !checks.agentConnected ? "connect" : !checks.memorySaved ? "remember" : !checks.memoryRecalled ? "recall" : "done";
  return { step, provisioning: false, checks, hasToken: workspaceTokens(workspaceId).some(token => !token.revokedAt), hasPage: pages.some((page: any) => pageWorkspaces.get(page.slug) === workspaceId), demo: true };
}

function demoConnections(workspaceId: number, now = new Date()) {
  const metadata = [
    ...workspaceTokens(workspaceId).filter(token => !token.name.startsWith("operator-candidate-smoke-")).map(token => ({
      id: `token:${token.id}`, kind: "token", name: token.name,
      displayName: token.sourceLabel || (token.harness && Object.hasOwn(demoHarnessLabels, token.harness) ? demoHarnessLabels[token.harness] : token.name),
      agent: token.name, harness: token.harness, sourceLabel: token.sourceLabel,
      client: demoConnectionClient(workspaceId, "token", token.id),
      status: token.revokedAt ? "revoked" : "authorized", canWrite: token.canWrite,
      createdAt: token.createdAt, lastAuthenticatedAt: token.lastUsedAt,
    })),
    ...oauthConnections.filter(connection => connection.orgId === workspaceId).map(connection => ({
      id: demoOauthConnectionId(connection),
      kind: "oauth", name: connection.name, displayName: "ChatGPT",
      agent: oauthActorName({ sub: connection.email, client_id: connection.clientId }),
      harness: connection.harness, sourceLabel: connection.sourceLabel, status: connection.status,
      client: demoConnectionClient(workspaceId, "oauth", connection.clientId),
      canWrite: connection.canWrite, createdAt: connection.createdAt, lastAuthenticatedAt: null,
    })),
  ].filter(connection => !connectionLifecycle.get(`${workspaceId}:${connection.id}`)?.deletedAt)
    .map(connection => ({ ...connection, archivedAt: connectionLifecycle.get(`${workspaceId}:${connection.id}`)?.archivedAt || null }))
    .sort((a, b) => Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt)) || b.createdAt.localeCompare(a.createdAt) || a.kind.localeCompare(b.kind) || b.id.localeCompare(a.id));
  // Count raw receipts, including lifecycle heartbeats, rather than grouped
  // logical actions. Sign-in metadata never invents contact or running work.
  const receipts = workspaceActions(workspaceId);
  const latest = (rows: any[]) => rows.map(row => row.recordedAt).filter(Boolean).sort().at(-1) || null;
  const connections = metadata.slice(0, 200).map((connection, index) => {
    const own = receipts.filter((receipt: any) => receipt.agent === connection.agent);
    const observed = own.filter((receipt: any) => receipt.evidence === "observed");
    const memory = observed.filter((receipt: any) => !["whoami", "list_actions", "record_action"].includes(receipt.tool));
    const reported = own.filter((receipt: any) => receipt.evidence === "reported");
    const measured = index === 0;
    // Fixed review measurements, never production telemetry or model billing.
    const memoryUse = { available: measured, trackingSince: measured ? now.toISOString() : null,
      lastRecallAt: measured ? now.toISOString() : null, lastRememberAt: measured ? now.toISOString() : null,
      recalls: measured ? 3 : null, remembers: measured ? 2 : null, responseBytes: measured ? 6144 : null,
      estimatedTokens: measured ? 1536 : null, tokenEstimate: 'utf8-bytes-divided-by-4', duplicateRecalls: measured ? 2 : null,
      budgetStops: measured ? 1 : null, truncatedResponses: measured ? 1 : null, runScopedResponses: measured ? 4 : null,
      responseScopedResponses: measured ? 1 : null,
      integration: { declaration: measured ? { id: 'engram-sdk-js', version: '0.1.0', runtime: 'generic', capabilities: ['task-context', 'lifecycle-events', 'explicit-deltas'] } : null,
        declaredAt: measured ? now.toISOString() : null, lastSeenAt: measured ? now.toISOString() : null,
        connected: measured, recallVerified: measured, saveVerified: measured, workflowCheck: measured ? 'passed' : 'not-checked',
        checkStartedAt: measured ? now.toISOString() : null, checkedAt: measured ? now.toISOString() : null,
        checkExpiresAt: measured ? new Date(now.getTime() + 900000).toISOString() : null, automaticWorkflowVerified: null } };
    return { ...connection, lastContactAt: latest([...observed, ...reported]), lastMemoryAt: latest(memory),
      lastTaskReportAt: latest(reported), memoryCalls: memory.length, taskReports: reported.length, memoryUse };
  });
  return { connections, more: metadata.length > 200, limit: 200, checkedAt: now.toISOString(), recentWindowSeconds: 900, demo: true };
}

function latestDemoActions(workspaceId = session.org.id) {
  return latestLogicalActions(workspaceActions(workspaceId));
}

function listActions(url: URL) {
  const q = (url.searchParams.get("q") || "").trim().toLowerCase();
  const exact = ["agent", "tool", "status", "runId"];
  const resource = (url.searchParams.get("resource") || "").toLowerCase();
  const rows = latestDemoActions().filter((row: any) => exact.every(key => !url.searchParams.get(key) || row[key] === url.searchParams.get(key)) && (!resource || String(row.resource || "").toLowerCase().includes(resource)) && (!q || [row.agent, row.tool, row.summary, row.resource, row.runId, row.detail].join(" ").toLowerCase().includes(q))).sort((a: any, b: any) => b.occurredAt.localeCompare(a.occurredAt) || b.recordedAt.localeCompare(a.recordedAt));
  const all = latestDemoActions();
  return json({ ...windowRows(rows, url, "actions", 40), agents: [...new Set(all.map((row: any) => row.agent))].sort(), tools: [...new Set(all.map((row: any) => row.tool))].sort(), demo: true });
}

function listActivities(url: URL) {
  try {
    const kind = url.searchParams.get("kind") || "all";
    if (!["all", "tasks", "memory"].includes(kind)) return json({ error: "Invalid activity kind" }, 400);
    return json({ ...activityPage(workspaceActions(), { ...parseActionsQuery(url.searchParams), kind }), demo: true }, 200, { "Cache-Control": "no-store" });
  } catch (error) {
    if (error instanceof ActionError) return json({ error: error.message }, error.status);
    throw error;
  }
}

function getActivity(url: URL) {
  let id: string;
  try { id = decodeURIComponent(url.pathname.slice("/api/activities/".length)); }
  catch { return json({ error: "Invalid activity identifier" }, 400); }
  const activity = activityDetail(workspaceActions(), id);
  return activity ? json({ activity, demo: true }, 200, { "Cache-Control": "no-store" }) : json({ error: "not found" }, 404);
}

async function recordAction(req: Request) {
  const body = await bodyObject(req);
  let input: ReturnType<typeof parseActionInput>;
  try { input = parseActionInput(body); }
  catch (error) {
    if (error instanceof ActionError) return json({ error: error.message }, error.status);
    throw error;
  }
  const fingerprint = actionInputFingerprint(input);
  const eventKey = JSON.stringify([session.org.id, session.name, input.eventId]);
  if (input.eventId && demoEvents.has(eventKey)) {
    const previous = demoEvents.get(eventKey)!;
    return previous.fingerprint === fingerprint ? json({ action: previous.action, demo: true }, 201) : json({ error: "eventId was already used for a different report" }, 409);
  }
  const recordedAt = new Date().toISOString();
  const previous = input.actionKey && latestDemoActions().find((row: any) => row.agent === session.name && row.actionKey === input.actionKey);
  if (previous && previous.runId !== input.runId) return json({ error: "An actionKey cannot change runs. Use a new actionKey for a different run." }, 409);
  if (previous && (previous.status !== "running" || previous.tool !== input.tool || input.occurredAt < previous.occurredAt)) return json({ error: "This action cannot move backward or change tools. Use a new actionKey for a new attempt." }, 409);
  const { explicitOccurredAt: _, ...fields } = input;
  const action = { ...fields, id: `demo-${crypto.randomUUID()}`, agent: session.name, evidence: "reported", recordedAt, startedAt: input.occurredAt };
  actions.unshift(action);
  actionWorkspaces.set(action.id, session.org.id);
  if (input.eventId) demoEvents.set(eventKey, { fingerprint, action });
  await demoStreams.refresh();
  return json({ action, demo: true }, 201);
}

async function capture(req: Request) {
  const body = await bodyObject(req);
  const text = string(body?.text);
  if (!text) return json({ error: "A memory is required." }, 400);
  const title = (string(body?.title) || text.split("\n")[0]).replace(/^#+\s*/, "").slice(0, 80);
  const base = (string(body?.slug) || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")).slice(0, 72) || "memory";
  let slug = base;
  let suffix = 2;
  while (pages.some((page: any) => page.slug === slug)) slug = `${base}-${suffix++}`;
  const updated_at = new Date().toISOString();
  const page = { slug, title, body: text, type: "capture", source_id: "demo", scope: string(body?.scope) || "shared", updated_at };
  pages.unshift(page);
  pageWorkspaces.set(slug, session.org.id);
  details.set(slug, { page, links: [], timeline: [{ at: updated_at, text: `Saved by ${session.name}.` }] });
  return json({ ok: true, slug });
}

function wiring(url: URL, token?: string) {
  const mcp = `${url.origin}/mcp`;
  const secret = token || "YOUR_ENGRAM_TOKEN";
  return { mcp, cursor: { mcpServers: { engram: { url: mcp, headers: { Authorization: `Bearer ${secret}` } } } }, claudeCode: `claude mcp add --scope user --transport http engram ${mcp} --header "Authorization: Bearer ${secret}"`, chatConnectors: "Use the MCP URL with a connected agent. Demo tokens work only in this local preview." };
}

function windowRows(rows: any[], url: URL, key: string, defaultLimit: number) {
  const limit = integer(url, "limit", defaultLimit, 100);
  const offset = integer(url, "offset", 0, Number.MAX_SAFE_INTEGER);
  return { [key]: rows.slice(offset, offset + limit), more: offset + limit < rows.length };
}

function integer(url: URL, key: string, fallback: number, max: number) {
  const value = Number(url.searchParams.get(key) ?? fallback);
  return Number.isSafeInteger(value) && value >= (key === "limit" ? 1 : 0) ? Math.min(value, max) : fallback;
}

async function serveStatic(url: URL, head = false): Promise<Response> {
  let pathname: string;
  try { pathname = decodeURIComponent(url.pathname); } catch { return new Response(head ? null : "Bad Request", { status: 400 }); }
  pathname = PUBLIC_PAGE_FILES[pathname] ?? pathname;
  const safe = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  let fileUrl = new URL(`.${safe}`, root), status = 200;
  if (!fileUrl.pathname.startsWith(root.pathname)) return new Response(head ? null : "Forbidden", { status: 403 });
  let file = Bun.file(fileUrl);
  if (!await file.exists()) {
    if (pathname.startsWith("/workspace/")) fileUrl = new URL("./index.html", root);
    else if (!extname(pathname) && !pathname.startsWith("/brand")) { fileUrl = new URL("./not-found.html", root); status = 404; }
    else return new Response(head ? null : "Not Found", { status: 404 });
    file = Bun.file(fileUrl);
    if (!await file.exists()) return new Response(head ? null : "Not Found", { status: 404 });
  }
  const type = ({ ".wasm": "application/wasm", ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml; charset=utf-8", ".woff2": "font/woff2", ".ttf": "font/ttf", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json", ".xml": "application/xml; charset=utf-8", ".txt": "text/plain; charset=utf-8" } as Record<string, string>)[extname(fileUrl.pathname)];
  const assetPath = fileUrl.pathname.slice(root.pathname.length - 1);
  let content: BodyInit | null = head ? null : file;
  if (!head && extname(fileUrl.pathname) === ".html") {
    const html = (await file.text()).replace("</head>", '<meta name="engram-demo" content="sample-data"></head>');
    content = assetPath === "/index.html" ? applyAppMetaPolicy(html) : html;
  }
  const publicBrandAsset = assetPath.startsWith("/brand/") || ["/favicon.svg", "/favicon.ico", "/apple-touch-icon.png", "/site.webmanifest"].includes(assetPath);
  // Only this loopback sample-data server permits same-origin review frames.
  // Production's static responses keep frame-ancestors 'none'.
  const isSw = assetPath === "/sw.js";
  return new Response(content, { status, headers: { ...(type ? { "Content-Type": type } : {}), "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "Content-Security-Policy": staticContentSecurityPolicy(assetPath === "/index.html", true), ...(isSw ? { "Service-Worker-Allowed": "/" } : {}), ...(publicBrandAsset ? { "Access-Control-Allow-Origin": "*" } : {}) } });
}

async function bodyObject(req: Request): Promise<any> {
  const body = await req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? body : null;
}
function string(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function json(data: unknown, status = 200, headers: Record<string, string> = {}) { return Response.json(data, { status, headers }); }
async function fixture(name: string) { return Bun.file(new URL(`./fixtures/${name}`, root)).json(); }
