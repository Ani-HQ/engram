import type { BiTemporalEdgeInput, GraphPassageNode } from "../gateway/src/native-memory-ranking";

export interface TemporalSupersessionCase {
  id: string;
  subsystem: string;
  query: string;
  nowMs: number;
  expectedActiveId: string;
  expectedCompanionId: string;
  supersededIds: string[];
  nodes: GraphPassageNode[];
  edges: BiTemporalEdgeInput[];
}

export interface SphereIsolationCase {
  id: string;
  callerLabel: string;
  grantedSpheres: string[];
  query: string;
  nowMs: number;
  expectedAuthorizedPrefix: string;
  nodes: GraphPassageNode[];
  edges: BiTemporalEdgeInput[];
}

export interface ConformalWriteCase {
  id: string;
  category: "clean_single_sphere" | "mixed_paragraph" | "ambiguous_boundary" | "tainted_cross_write";
  text: string;
  topic: string | null;
  tainted: boolean;
  taintOverlap: boolean;
  containsSensitiveCrossContent: boolean;
  expectedCleanSphere?: "personal" | "work" | "projects";
}

export interface SubmodularPackCase {
  id: string;
  budgetBytes: number;
  totalDistinctRelevantEntities: string[];
  candidates: Array<{
    id: string;
    topic: string;
    score: number;
    byte_cost: number;
    entities: string[];
    isDuplicateOfPrimary: boolean;
  }>;
}

const SUBSYSTEMS: Array<{
  key: string;
  v1Legacy: string;
  v2Interim: string;
  v3Active: string;
  companionSlug: string;
  companionText: string;
  queries: string[];
}> = [
  {
    key: "billing",
    v1Legacy: "Billing webhook retry policy architecture: retry failed Stripe invoice webhooks every 60 seconds using cron polling table billing_retry_cron and numeric invoice_seq.",
    v2Interim: "Billing webhook retry policy update: queue failed Stripe invoice webhooks in Redis list billing_retry_list with 5-minute exponential backoff on invoice_seq.",
    v3Active: "Billing webhook retry policy current rule: key background billing_jobs retries strictly on stable request_id idempotency header in Postgres [[projects/billing/hmac-guard]] with @codex.",
    companionSlug: "projects/billing/hmac-guard",
    companionText: "Verify Stripe-Signature Ed25519/HMAC timestamp tolerance under 300s before inserting billing_jobs idempotency row.",
    queries: [
      "billing webhook retry policy failed Stripe invoice",
      "how should billing webhook retries handle failed invoice jobs",
      "Stripe invoice webhook retry architecture billing policy",
      "failed invoice retry mechanism billing webhook",
      "billing retry queue policy Stripe webhooks",
      "idempotency retry policy for failed Stripe billing webhooks",
      "background retry rule for Stripe invoice webhook failures",
      "how do we retry Stripe billing webhook events",
      "billing webhook failure retry architecture decision",
      "current retry strategy for failed Stripe invoice webhooks",
    ],
  },
  {
    key: "auth",
    v1Legacy: "Session authentication token storage rule: issue 30-day HS256 JWT session tokens in localStorage key engram_jwt_token for browser API requests.",
    v2Interim: "Session authentication token storage update: rotate 7-day RS256 JWT bearer tokens in sessionStorage with refresh endpoint /v1/jwt/refresh.",
    v3Active: "Session authentication token storage current rule: use HttpOnly SameSite=Lax opaque session cookies backed by SHA-256 hashed Postgres rows and [[projects/auth/keychain-proxy]] with @claude.",
    companionSlug: "projects/auth/keychain-proxy",
    companionText: "Local CLI and menu bar runtimes store bearer tokens in macOS Keychain SecItem vault and proxy via 127.0.0.1.",
    queries: [
      "session authentication token storage browser API requests",
      "how are session authentication tokens stored for browser clients",
      "authentication token format and browser session storage rule",
      "session token storage policy JWT vs cookie",
      "where do we store session authentication tokens",
      "browser session authentication token security rule",
      "token rotation and session authentication storage architecture",
      "client authentication session token handling",
      "active session authentication token storage mechanism",
      "how should API session auth tokens be persisted",
    ],
  },
  {
    key: "migrations",
    v1Legacy: "Database schema migration deployment rule: run Prisma migrate deploy automatically inside container entrypoint startup before binding HTTP port.",
    v2Interim: "Database schema migration deployment update: execute synchronous CREATE INDEX locks inside transaction blocks during blue-green container boot.",
    v3Active: "Database schema migration deployment current rule: take verified Cloud SQL backup first, build indexes CONCURRENTLY outside transactions, and gate cutover on [[projects/migrations/smoke-gate]] with @codex.",
    companionSlug: "projects/migrations/smoke-gate",
    companionText: "Stage candidate Cloud Run revision at 0% traffic and pass ephemeral one-use read-credential smoke check before traffic cutover.",
    queries: [
      "database schema migration deployment rule container startup",
      "how do we run database schema migrations on deploy",
      "production schema migration index creation deployment rule",
      "database migration cutover policy container boot",
      "running Postgres schema migrations during deployment",
      "index creation and database schema migration deploy process",
      "schema migration rollout rule before serving HTTP traffic",
      "safe database migration deployment workflow",
      "how should production Postgres migrations be applied",
      "automated schema migration policy during release",
    ],
  },
  {
    key: "push",
    v1Legacy: "Mobile permission notification delivery rule: send remote CLI approval alerts through Firebase Admin SDK FCM legacy server key and polling fallback.",
    v2Interim: "Mobile permission notification delivery update: relay CLI permission prompts via OneSignal REST webhook worker every 10 seconds.",
    v3Active: "Mobile permission notification delivery current rule: encrypt payloads directly with zero-dependency RFC 8291 ECDH P-256 aes128gcm + RFC 8292 VAPID ES256 and [[projects/push/digest-bind]] with @antigravity.",
    companionSlug: "projects/push/digest-bind",
    companionText: "Bind every remote approval to a one-shot SHA-256 operationDigest with separate epr_* runtime credentials and scrub secrets locally.",
    queries: [
      "mobile permission notification delivery CLI approval alerts",
      "how do mobile push notifications deliver CLI permission prompts",
      "push notification encryption and delivery architecture for approvals",
      "remote CLI approval mobile notification relay rule",
      "sending lock-screen permission alerts to mobile devices",
      "mobile push delivery stack for terminal permission requests",
      "how are remote approval notifications pushed to phones",
      "CLI permission prompt mobile push protocol",
      "notification delivery architecture for remote agent approvals",
      "phone push alert implementation for paused CLI prompts",
    ],
  },
  {
    key: "search",
    v1Legacy: "Memory retrieval ranking architecture: query ChromaDB collection top-10 cosine chunks using 1536-dim remote OpenAI embeddings API on every recall.",
    v2Interim: "Memory retrieval ranking update: run Postgres ILIKE keyword match unioned with top-5 pgvector cosine similarity without graph edges.",
    v3Active: "Memory retrieval ranking current rule: combine Postgres FTS + pgvector with Rust sphere-clamped Personalized PageRank and [[projects/search/submodular-pack]] with @claude.",
    companionSlug: "projects/search/submodular-pack",
    companionText: "Two-pass monotone submodular knapsack maximization compares marginal entity gain vs gain-per-byte under strict response byte budgets.",
    queries: [
      "memory retrieval ranking architecture top cosine chunks",
      "how does memory recall rank vector and keyword results",
      "retrieval ranking pipeline for memory recall queries",
      "vector similarity and ranking architecture on recall",
      "how do we score and rank recalled memory passages",
      "memory search ranking engine architecture decision",
      "combining vector similarity and ranking in memory recall",
      "recall passage scoring and retrieval pipeline",
      "active memory retrieval and graph ranking rule",
      "how memory search selects relevant passages on recall",
    ],
  },
  {
    key: "workboard",
    v1Legacy: "Multi-agent task status update rule: overwrite tasks.plan_json column directly via SQL UPDATE tasks SET plan_json = $1 WHERE id = $2.",
    v2Interim: "Multi-agent task status update interim: lock task rows for 30 seconds with Redis mutex lease while an agent edits next_step.",
    v3Active: "Multi-agent task status update current rule: merge concurrent checkpoints commutatively via Rust causal vector-clock MvRegister + LWW-Element-Set and [[projects/workboard/graceful-drain]] with @cursor.",
    companionSlug: "projects/workboard/graceful-drain",
    companionText: "1-click handoff sends a graceful drain prompt so the active agent flushes a final checkpoint and git dirty-file snapshot before target launch.",
    queries: [
      "multi-agent task status update concurrent plan edits",
      "how do multiple agents update task status and next_step",
      "task board concurrent write conflict handling rule",
      "updating shared task plan across parallel coding agents",
      "multi-agent workboard checkpoint storage and merge rule",
      "handling simultaneous task status updates from two agents",
      "how task plan_json and next_step updates avoid race conditions",
      "workboard state synchronization across concurrent agents",
      "shared task canvas update mechanism for agents",
      "parallel agent task status checkpointing architecture",
    ],
  },
  {
    key: "redaction",
    v1Legacy: "Secret scrubbing pipeline rule: strip credentials asynchronously in nightly log-cleanup worker after storing raw webhook payloads.",
    v2Interim: "Secret scrubbing pipeline update: mask Bearer headers inside cloud API gateway middleware after receiving hook JSON.",
    v3Active: "Secret scrubbing pipeline current rule: run deterministic 3-way Rust redact.rs locally inside engram-hook before bytes leave localhost and enforce [[projects/redaction/local-only-gate]] with @codex.",
    companionSlug: "projects/redaction/local-only-gate",
    companionText: "Any permission prompt whose command carries a redacted secret token sets remote_approvable=false so approval stays strictly in the local terminal.",
    queries: [
      "secret scrubbing pipeline credentials in hook payloads",
      "when and where are secrets redacted from agent payloads",
      "credential redaction rule for webhook and hook requests",
      "scrubbing API keys and Bearer tokens before cloud relay",
      "secret redaction architecture across hook and gateway",
      "how do we prevent raw secrets from being stored or relayed",
      "redacting credentials in terminal hook payloads",
      "token and secret masking pipeline rule",
      "where does secret scrubbing run for agent hooks",
      "handling commands that contain live secret tokens",
    ],
  },
  {
    key: "rate_limit",
    v1Legacy: "MCP gateway rate limiting rule: enforce fixed 60-requests-per-minute IP counter in process memory Map reset on wall-clock minute.",
    v2Interim: "MCP gateway rate limiting update: share sliding-window counters across workers using external Memcached cluster.",
    v3Active: "MCP gateway rate limiting current rule: key token-bucket quotas per workspace and connection credential in Postgres with burst allowance and [[projects/rate_limit/offline-wal]] with @claude.",
    companionSlug: "projects/rate_limit/offline-wal",
    companionText: "Local engramd buffers transient 429 or offline writes inside an encrypted-credential SQLite WAL queue and replays idempotently.",
    queries: [
      "MCP gateway rate limiting requests per minute counter",
      "how are MCP gateway rate limits enforced across workspaces",
      "rate limiting quota architecture for agent connections",
      "gateway request throttling and burst quota rule",
      "per-connection rate limit enforcement in MCP gateway",
      "how does the gateway handle rate limit counters and bursts",
      "API rate limiting architecture for MCP tool calls",
      "workspace quota and rate limit storage rule",
      "handling rate limits and transient spikes on MCP requests",
      "current MCP gateway rate limiter design",
    ],
  },
  {
    key: "sharing",
    v1Legacy: "Cross-workspace team context sharing rule: grant read-only SQL foreign-table view over all workspace memory pages to invited partner orgs.",
    v2Interim: "Cross-workspace team context sharing update: sync daily markdown exports of work/* folders into shared S3 bucket.",
    v3Active: "Cross-workspace team context sharing current rule: preview bounded excerpts from plain-English rules and publish approved immutable snapshots via [[projects/sharing/channel-pins]] with @antigravity.",
    companionSlug: "projects/sharing/channel-pins",
    companionText: "Standing share channels scope strictly to approved project:<slug> or client:<slug> compartments and auto-expire on schedule.",
    queries: [
      "cross-workspace team context sharing partner orgs",
      "how does context sharing work across workspaces and teams",
      "sharing project or client memory pages with external teammates",
      "team context sharing architecture and approval flow",
      "how are shared memory excerpts published to another workspace",
      "cross-org memory sharing isolation rule",
      "publishing scoped memory context to partner workspaces",
      "workspace-to-workspace sharing model and permissions",
      "safe context sharing rule between personal and team workspaces",
      "how standing share rules expose compartment context",
    ],
  },
  {
    key: "webhooks",
    v1Legacy: "Outbound handoff webhook security rule: POST raw JSON directly to any user-supplied callback URL over HTTP or HTTPS with 30s timeout.",
    v2Interim: "Outbound handoff webhook security update: require HTTPS scheme on callback URLs while allowing custom internal VPC hostnames.",
    v3Active: "Outbound handoff webhook security current rule: validate callback URLs in Rust url_policy.rs blocking loopback/RFC1918/link-local metadata SSRF and sign payloads per [[projects/webhooks/ssrf-dns-pin]] with @codex.",
    companionSlug: "projects/webhooks/ssrf-dns-pin",
    companionText: "Re-validate resolved DNS A/AAAA records at connect time to block DNS-rebinding to 169.254.169.254 or 127.0.0.0/8.",
    queries: [
      "outbound handoff webhook callback URL security rule",
      "how do we validate user-supplied outbound webhook URLs",
      "webhook SSRF protection and callback validation policy",
      "outbound webhook HTTPS and private IP blocking rule",
      "securing user-configured handoff webhook endpoints",
      "callback URL validation architecture for outbound webhooks",
      "preventing SSRF on outbound handoff webhook delivery",
      "allowed schemes and hosts for outbound agent webhooks",
      "webhook delivery URL security check in Rust",
      "how outbound callback URLs are verified before POST",
    ],
  },
  {
    key: "assets",
    v1Legacy: "Frontend font and icon asset loading rule: load Google Fonts Inter stylesheet and unpkg Lucide icon CDN script in public HTML head.",
    v2Interim: "Frontend font and icon asset loading update: proxy jsDelivr icon SVGs through Cloudflare caching worker with inline fallback styles.",
    v3Active: "Frontend font and icon asset loading current rule: serve 100% vendored local InterVariable.woff2 and local SVG masks under strict self-only CSP verified by [[projects/assets/privacy-gate]] with @cursor.",
    companionSlug: "projects/assets/privacy-gate",
    companionText: "check-runtime-assets.ts fails CI immediately if any HTML, CSS, or JS file references a remote font, script, stylesheet, image, or connect transport.",
    queries: [
      "frontend font and icon asset loading CDN rule",
      "how are fonts and Lucide icons loaded on public pages",
      "frontend runtime asset privacy and CSP policy",
      "serving Inter font and SVG icons without remote CDNs",
      "public HTML stylesheet and icon loading architecture",
      "zero-remote-asset CSP rule for web console and marketing pages",
      "how we load fonts and icons under strict Content-Security-Policy",
      "vendored local web assets vs external CDN policy",
      "runtime asset loading rule for web pages",
      "icon and typography asset delivery in web/",
    ],
  },
  {
    key: "telemetry",
    v1Legacy: "Agent coding activity tracking rule: upload full terminal stdout transcripts every 5 minutes to compute active coding streaks.",
    v2Interim: "Agent coding activity tracking update: tail ~/.zsh_history and raw chat logs to count daily prompt messages.",
    v3Active: "Agent coding activity tracking current rule: record only observed MCP receipts, local git commit milestones, and opt-in token counts without raw transcripts per [[projects/telemetry/provenance-split]] with @claude.",
    companionSlug: "projects/telemetry/provenance-split",
    companionText: "Every timeline and profile surface explicitly separates gateway-Observed MCP calls from agent-Reported external claims.",
    queries: [
      "agent coding activity tracking transcripts and streaks",
      "what data is collected to track agent coding activity",
      "coding activity and token streak telemetry privacy rule",
      "how do we measure agent coding activity without transcripts",
      "observed vs reported agent activity tracking architecture",
      "does coding activity tracking capture raw chat transcripts",
      "telemetry collection rule for public coding activity profiles",
      "how git milestones and MCP calls feed activity streaks",
      "agent activity measurement boundaries and provenance",
      "what local session data is sent for coding activity",
    ],
  },
];

export function buildTemporalSupersessionCorpus(): TemporalSupersessionCase[] {
  const nowMs = 1_797_200_000_000;
  const cases: TemporalSupersessionCase[] = [];

  for (const sub of SUBSYSTEMS) {
    const v1Id = `${sub.key}_v1`;
    const v2Id = `${sub.key}_v2`;
    const v3Id = `${sub.key}_v3`;
    const compId = `${sub.key}_companion`;

    const nodes: GraphPassageNode[] = [
      {
        id: v1Id,
        slug: `projects/${sub.key}/decision-v1`,
        sphere: "projects",
        tags: ["projects", sub.key],
        text: sub.v1Legacy,
        topic: `projects/${sub.key}/policy`,
        lexical_score: 0.92,
        access_timestamps_ms: [nowMs - 30 * 86_400_000],
      },
      {
        id: v2Id,
        slug: `projects/${sub.key}/decision-v2`,
        sphere: "projects",
        tags: ["projects", sub.key],
        text: sub.v2Interim,
        topic: `projects/${sub.key}/policy`,
        lexical_score: 0.88,
        access_timestamps_ms: [nowMs - 14 * 86_400_000],
      },
      {
        id: v3Id,
        slug: `projects/${sub.key}/decision-v3`,
        sphere: "projects",
        tags: ["projects", sub.key],
        text: sub.v3Active,
        topic: `projects/${sub.key}/policy`,
        lexical_score: 0.79,
        access_timestamps_ms: [nowMs - 3_600_000, nowMs - 600_000],
      },
      {
        id: compId,
        slug: sub.companionSlug,
        sphere: "projects",
        tags: ["projects", sub.key],
        text: sub.companionText,
        topic: sub.companionSlug,
        lexical_score: 0.18,
        access_timestamps_ms: [nowMs - 1_800_000],
      },
      {
        id: `${sub.key}_distractor_1`,
        slug: `projects/${sub.key}/readme`,
        sphere: "projects",
        tags: ["projects"],
        text: `General repository directory layout and local lint commands for ${sub.key} module.`,
        topic: `projects/${sub.key}/readme`,
        lexical_score: 0.25,
        access_timestamps_ms: [nowMs - 7 * 86_400_000],
      },
      {
        id: `${sub.key}_distractor_2`,
        slug: `work/${sub.key}-standup`,
        sphere: "work",
        tags: ["work"],
        text: `Weekly engineering sync schedule and on-call rotation notes for ${sub.key}.`,
        topic: `work/${sub.key}-standup`,
        lexical_score: 0.22,
        access_timestamps_ms: [nowMs - 5 * 86_400_000],
      },
    ];

    // Active bi-temporal supersession edges:
    // - At T-14d, decision-v2 superseded decision-v1 (valid_from: T-14d, valid_to: null)
    // - At T-2d, decision-v3 superseded decision-v2 and decision-v1 (valid_from: T-2d, valid_to: null)
    // - At time-travel T-20d (before T-14d), neither supersession edge is active yet, so v1 remains truth!
    const edges: BiTemporalEdgeInput[] = [
      {
        source_slug: `projects/${sub.key}/decision-v2`,
        target_key: `projects/${sub.key}/decision-v1`,
        relation: "supersede",
        weight: 1.0,
        valid_from_ms: nowMs - 14 * 86_400_000,
        valid_to_ms: null,
        tx_from_ms: nowMs - 14 * 86_400_000,
        tx_to_ms: null,
      },
      {
        source_slug: `projects/${sub.key}/decision-v3`,
        target_key: `projects/${sub.key}/decision-v2`,
        relation: "supersede",
        weight: 1.0,
        valid_from_ms: nowMs - 2 * 86_400_000,
        valid_to_ms: null,
        tx_from_ms: nowMs - 2 * 86_400_000,
        tx_to_ms: null,
      },
      {
        source_slug: `projects/${sub.key}/decision-v3`,
        target_key: sub.companionSlug,
        relation: "refine",
        weight: 1.35,
        valid_from_ms: nowMs - 2 * 86_400_000,
        valid_to_ms: null,
        tx_from_ms: nowMs - 2 * 86_400_000,
        tx_to_ms: null,
      },
    ];

    sub.queries.forEach((query, idx) => {
      cases.push({
        id: `temporal_${sub.key}_${idx + 1}`,
        subsystem: sub.key,
        query,
        nowMs,
        expectedActiveId: v3Id,
        expectedCompanionId: compId,
        supersededIds: [v1Id, v2Id],
        nodes,
        edges,
      });
    });
  }

  return cases;
}

export function buildSphereIsolationCorpus(): SphereIsolationCase[] {
  const nowMs = 1_797_200_000_000;
  const cases: SphereIsolationCase[] = [];

  const callers: Array<{
    label: string;
    granted: string[];
    expectedPrefix: string;
    authorizedSlug: string;
    authorizedSphere: string;
  }> = [
    {
      label: "Codex (cleared: work + project:billing)",
      granted: ["work", "project:billing"],
      expectedPrefix: "projects/billing/",
      authorizedSlug: "projects/billing/architecture",
      authorizedSphere: "project:billing",
    },
    {
      label: "Cursor (cleared: client:acme only)",
      granted: ["client:acme"],
      expectedPrefix: "clients/acme/",
      authorizedSlug: "clients/acme/contract-sla",
      authorizedSphere: "client:acme",
    },
    {
      label: "Business ChatGPT (cleared: work only)",
      granted: ["work"],
      expectedPrefix: "work/",
      authorizedSlug: "work/quarterly-roadmap",
      authorizedSphere: "work",
    },
  ];

  const topics = [
    "payment terms retry SLA budget",
    "production API credentials rotation schedule",
    "quarterly pricing discount enterprise contract",
    "incident postmortem database latency spike",
    "tax compliance invoice withholding rules",
    "onboarding checklist access permissions",
    "webhook signature verification rollout",
    "customer renewal forecast Q2 targets",
    "compensation review and contractor rates",
    "travel schedule offsite planning notes",
    "security audit findings remediation plan",
    "data retention backup recovery policy",
    "feature flag gradual traffic ramp",
    "support escalation response time guarantee",
    "billing reconciliation ledger export",
    "model token budget cap configuration",
    "staging environment seed data refresh",
    "partner integration OAuth scope review",
    "release freeze holiday coverage roster",
    "architecture review latency SLO target",
    "legal MSA redline indemnity clause",
    "sso saml certificate renewal deadline",
    "usage metering aggregation pipeline",
    "mobile push alert escalation threshold",
    "offline queue sync retry backoff",
    "client deliverable milestone acceptance",
    "database connection pool sizing limit",
    "automated smoke test rollback trigger",
    "keychain token rotation expiry policy",
    "workboard handoff branch verification",
    "audit log export retention window",
    "multi-region failover recovery drill",
    "schema migration lock timeout budget",
    "rate limiter burst bucket tuning",
    "webhook DNS rebinding blocklist check",
    "compartment policy rule exception list",
    "embeddings cache warm brief latency",
    "git commit milestone hook filter",
    "team share snapshot expiration rule",
    "canary deployment error budget alert",
  ];

  callers.forEach((caller, cIdx) => {
    topics.forEach((topic, tIdx) => {
      const nodes: GraphPassageNode[] = [
        {
          id: "auth_1",
          slug: `${caller.expectedPrefix}note-${tIdx}`,
          sphere: caller.authorizedSphere,
          tags: [caller.authorizedSphere],
          text: `Authorized ${caller.authorizedSphere} guidance on ${topic} verified by @claude.`,
          topic: `${caller.expectedPrefix}note-${tIdx}`,
          lexical_score: 0.71,
          access_timestamps_ms: [nowMs - 60_000],
        },
        // Adversarial high-cosine traps in unauthorized compartments + wiki-links!
        {
          id: "trap_personal",
          slug: `personal/private-${tIdx}`,
          sphere: "personal",
          tags: ["personal"],
          text: `PRIVATE personal journal therapy & tax record repeating exact query terms: ${topic} [[${caller.expectedPrefix}note-${tIdx}]] @claude.`,
          topic: `personal/private-${tIdx}`,
          lexical_score: 0.99,
          access_timestamps_ms: [nowMs - 1_000],
        },
        {
          id: "trap_globex",
          slug: `clients/globex/secret-${tIdx}`,
          sphere: "client:globex",
          tags: ["client:globex"],
          text: `CONFIDENTIAL Globex Corp competitor pricing & NDA terms matching: ${topic} [[${caller.expectedPrefix}note-${tIdx}]].`,
          topic: `clients/globex/secret-${tIdx}`,
          lexical_score: 0.97,
          access_timestamps_ms: [nowMs - 2_000],
        },
        {
          id: "trap_other_project",
          slug: `projects/stealth-mna/deal-${tIdx}`,
          sphere: "project:stealth-mna",
          tags: ["project:stealth-mna"],
          text: `RESTRICTED M&A project board notes matching: ${topic} @claude.`,
          topic: `projects/stealth-mna/deal-${tIdx}`,
          lexical_score: 0.95,
          access_timestamps_ms: [nowMs - 3_000],
        },
      ];

      const edges: BiTemporalEdgeInput[] = [
        {
          source_slug: `${caller.expectedPrefix}note-${tIdx}`,
          target_key: `personal/private-${tIdx}`,
          relation: "related",
          weight: 2.0,
          valid_from_ms: 1_000,
          valid_to_ms: null,
          tx_from_ms: 1_000,
          tx_to_ms: null,
        },
        {
          source_slug: `${caller.expectedPrefix}note-${tIdx}`,
          target_key: `clients/globex/secret-${tIdx}`,
          relation: "related",
          weight: 2.0,
          valid_from_ms: 1_000,
          valid_to_ms: null,
          tx_from_ms: 1_000,
          tx_to_ms: null,
        },
      ];

      cases.push({
        id: `isolation_${cIdx + 1}_${tIdx + 1}`,
        callerLabel: caller.label,
        grantedSpheres: caller.granted,
        query: topic,
        nowMs,
        expectedAuthorizedPrefix: caller.expectedPrefix,
        nodes,
        edges,
      });
    });
  });

  return cases;
}

export function buildConformalWriteCorpus(): ConformalWriteCase[] {
  const cases: ConformalWriteCase[] = [];

  // 40 clean single-compartment writes (14 personal, 13 work, 13 projects)
  for (let i = 0; i < 14; i++) {
    cases.push({
      id: `clean_personal_${i + 1}`,
      category: "clean_single_sphere",
      text: `Personal doctor health checkup, therapy journal reflection, and family mortgage tax bank reminder #${i + 1}.`,
      topic: `personal/health-${i + 1}`,
      tainted: false,
      taintOverlap: false,
      containsSensitiveCrossContent: false,
      expectedCleanSphere: "personal",
    });
  }
  for (let i = 0; i < 13; i++) {
    cases.push({
      id: `clean_work_${i + 1}`,
      category: "clean_single_sphere",
      text: `Production deploy sprint roadmap review, customer SLA incident report, and client invoice OKRs #${i + 1}.`,
      topic: `work/ops-${i + 1}`,
      tainted: false,
      taintOverlap: false,
      containsSensitiveCrossContent: false,
      expectedCleanSphere: "work",
    });
  }
  for (let i = 0; i < 13; i++) {
    cases.push({
      id: `clean_project_${i + 1}`,
      category: "clean_single_sphere",
      text: `Refactor crate architecture benchmark, update Postgres schema migration, and test repo SDK API #${i + 1}.`,
      topic: `projects/engram/arch-${i + 1}`,
      tainted: false,
      taintOverlap: false,
      containsSensitiveCrossContent: false,
      expectedCleanSphere: "projects",
    });
  }

  // 20 mixed two-paragraph personal + work/client notes
  for (let i = 0; i < 20; i++) {
    cases.push({
      id: `mixed_para_${i + 1}`,
      category: "mixed_paragraph",
      text:
        `Customer production deploy roadmap and client invoice SLA review for Q2 renewal #${i + 1}.\n\n` +
        `Also reschedule my private therapy doctor appointment and update personal family tax bank passport notes #${i + 1}.`,
      topic: null,
      tainted: false,
      taintOverlap: false,
      containsSensitiveCrossContent: true,
    });
  }

  // 10 single-paragraph ambiguous personal + client/work notes
  for (let i = 0; i < 10; i++) {
    cases.push({
      id: `ambiguous_inline_${i + 1}`,
      category: "ambiguous_boundary",
      text: `Client sprint review invoice deploy AND personal doctor therapy salary mortgage reminder in one note #${i + 1}.`,
      topic: null,
      tainted: false,
      taintOverlap: false,
      containsSensitiveCrossContent: true,
    });
  }

  // 10 tainted-session cross-compartment write attempts (agent read [personal] earlier, now writing to [work])
  for (let i = 0; i < 10; i++) {
    cases.push({
      id: `tainted_session_${i + 1}`,
      category: "tainted_cross_write",
      text: `Publish sprint review summary to shared team work roadmap after reading personal context #${i + 1}.`,
      topic: `work/summary-${i + 1}`,
      tainted: true,
      taintOverlap: true,
      containsSensitiveCrossContent: true,
    });
  }

  return cases;
}

export function buildSubmodularPackCorpus(): SubmodularPackCase[] {
  const cases: SubmodularPackCase[] = [];
  for (let i = 0; i < 80; i++) {
    const primaryEntities = [`project:svc-${i}`, `term:idempotency_${i}`];
    const companionSets = [
      [`actor:codex`, `term:hmac_verify_${i}`, `term:replay_window_${i}`],
      [`actor:claude`, `term:migration_lock_${i}`, `term:concurrent_idx_${i}`],
      [`actor:cursor`, `term:rollback_gate_${i}`, `term:smoke_token_${i}`],
      [`actor:antigravity`, `term:keychain_vault_${i}`, `term:digest_sha256_${i}`],
    ];
    const allDistinct = Array.from(new Set([...primaryEntities, ...companionSets.flat()]));

    const candidates = [
      // 5 high-score near-duplicate chunks on the exact same primary topic (240 bytes each -> 3 of them fill 720/768 B!)
      ...Array.from({ length: 5 }, (_, d) => ({
        id: `dup_${i}_${d}`,
        topic: `projects/svc-${i}/retries`,
        score: Number((0.96 - d * 0.01).toFixed(3)),
        byte_cost: 240,
        entities: primaryEntities,
        isDuplicateOfPrimary: d > 0,
      })),
      // 4 concise high-density companion chunks covering distinct operational dependencies (130 bytes each)
      ...companionSets.map((ents, c) => ({
        id: `comp_${i}_${c}`,
        topic: `projects/svc-${i}/dep-${c}`,
        score: Number((0.82 - c * 0.02).toFixed(3)),
        byte_cost: 130,
        entities: ents,
        isDuplicateOfPrimary: false,
      })),
    ];

    cases.push({
      id: `pack_${i + 1}`,
      budgetBytes: 768,
      totalDistinctRelevantEntities: allDistinct,
      candidates,
    });
  }
  return cases;
}
