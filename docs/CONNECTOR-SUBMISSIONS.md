# Cloud Connector Directory & Interop Guide

Engram exposes one canonical remote MCP server URL (`https://engram.ani.computer/mcp`) plus optional named profile URLs (`https://engram.ani.computer/mcp/p/<profile>`) for users who need multiple isolated connectors (such as work and personal) inside a single chat account.

## Verified Protocol & Discovery Endpoints

| Surface | Path | Notes |
| --- | --- | --- |
| Canonical MCP endpoint | `/mcp` | Streamable HTTP (`POST` JSON-RPC 2.0 + authenticated `GET` SSE with `Accept: text/event-stream`). Negotiates MCP `2026-07-28`, `2025-06-18`, `2025-03-26`, and `2024-11-05`. |
| Scoped profile endpoint | `/mcp/p/<slug>` | Same Streamable HTTP contract with strict RFC 8707 JWT audience isolation (`aud = https://<host>/mcp/p/<slug>`). `<slug>` matches `^[a-z0-9][a-z0-9-]{0,31}$`. |
| Protected Resource Metadata (RFC 9728) | `/.well-known/oauth-protected-resource` and `/.../mcp/p/<slug>` | Advertises `resource`, `authorization_servers`, `scopes_supported` (`openid`, `email`, `offline_access`, `memory:read`, `memory:write`, `events:subscribe`), `resource_name`, and local `logo_uri`. |
| Authorization Server Metadata (RFC 8414) | `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration` | Advertises `client_id_metadata_document_supported: true` (MCP `2026-07-28` CIMD), `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, and `resource_indicator_parameter_supported: true`. |
| OAuth Authorization & Scope Picker | `/oauth/authorize` | Requires explicit `POST` approval with a CSRF-bound consent nonce. Lets the user pick workspace, connection label, read-only vs. read-write access, and live-editable compartments (`all`, `work`, `personal`, `projects`). |
| OAuth Token Endpoint | `/oauth/token` | PKCE `S256`, single-use rotating refresh tokens with family-level replay revocation, and membership-pinned RS256 JWTs. |
| MCP Subscriptions & Resources | `resources/list`, `resources/read`, `resources/subscribe`, `resources/unsubscribe` | Exposes `engram://handoffs/ready`, `engram://events/feed`, and `engram://tasks/<taskId>`, streaming `notifications/resources/updated` over `GET /mcp` SSE with `Last-Event-ID` replay. |

## Platform-Specific Checklist

### 1. Claude Connectors (Web & Mobile)
- **Server URL:** `https://engram.ani.computer/mcp`
- **Allowed Redirect / CIMD Hosts:** `claude.ai`, `www.claude.ai`, `claude.com`, `www.claude.com`
- **Auth Flow:** OAuth 2.1 + PKCE `S256` (Dynamic Client Registration at `/oauth/register` or CIMD `client_id` metadata document).
- **Review Evidence to Provide:**
  - Read-only and read-write tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) returned in `tools/list`.
  - Explicit consent screen at `/oauth/authorize` (zero inline scripts, `Content-Security-Policy: default-src 'none'`).
  - Live scope revocation and connection archival via Engram Console and `PATCH /api/interop/connections/:id/scopes`.
  - Privacy Policy at `https://engram.ani.computer/privacy`.

### 2. ChatGPT Connector Directory & ChatGPT Dots
- **Server URL:** `https://engram.ani.computer/mcp` (or `https://engram.ani.computer/mcp/p/work` + `https://engram.ani.computer/mcp/p/personal` for separate connectors in one account)
- **Allowed Redirect / CIMD Hosts:** `chatgpt.com`, `www.chatgpt.com`, `chat.openai.com`
- **Autonomous Handoff Subscriptions:**
  - Subscribe via `resources/subscribe` on `engram://handoffs/ready` or `engram://tasks/<taskId>` and stream updates via authenticated `GET /mcp` (`Accept: text/event-stream`), or configure an explicit `chatgpt_dots` trigger via `POST /api/interop/triggers`.
  - Every autonomous trigger is disabled by default until explicitly enabled, hard-capped at **3 hops** (`MAX_HANDOFF_HOPS = 3`), and bounded by a per-task hourly rate cap.

### 3. Grok (`grok.com/connectors`) & Grok Bot
- **Server URL:** `https://engram.ani.computer/mcp`
- **Allowed Redirect / CIMD Hosts:** `grok.com`, `www.grok.com`, `x.ai`, `api.x.ai`
- **Provider Attribution:** Engram derives the hosted provider from the verified OAuth callback domain (`grok.com` / `x.ai`), even when a client self-reports a generic name during registration.
- **Webhook / Routine Wake-Ups:**
  - Create an explicit `grok_bot` trigger via `POST /api/interop/triggers` with an HTTPS webhook target, optional `signalFilter` (for example `ready_for:deploy`), and compartment filter.
  - Engram signs deliveries with `X-Engram-Signature-256: sha256=<hmac>` over `<X-Engram-Timestamp>.<raw-body>` and sends `X-Engram-Hop-Count` so downstream agents pass `parentEventId` on follow-up `checkpoint_task` calls.

### 4. Gemini
- **Server URL:** `https://engram.ani.computer/mcp`
- **Allowed Redirect / CIMD Hosts:** `gemini.google.com`, `aistudio.google.com`
- **Auth Flow:** Standard OAuth 2.1 + PKCE `S256` + CIMD discovery (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`).

## Copy & Disclosure Guardrails

When submitting directory descriptions, keep all statements grounded in implemented repository behavior (see `.agents/product-marketing-context.md`):
- Describe Engram as a shared drive for agent context (memory pages, decisions, and task handoffs across MCP clients).
- State clearly that personal and team workspaces have separate storage, agent connections require explicit consent, and external work appears only when reported by an agent.
- Do not claim automatic universal sync, compliance certifications, uptime SLAs, or zero processing by third-party model providers.
