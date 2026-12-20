/** Presentation only: authorization validation, delivery and redirects stay in oauth-as. */
export interface OAuthAuthorizeViewParams {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly state: string;
  readonly resource: string;
  readonly scope: string;
}

export interface OAuthConsentWorkspaceOption {
  readonly id: number;
  readonly name: string;
  readonly kind: "personal" | "team";
  readonly role: string;
}

export interface OAuthConsentViewParams {
  readonly consentId: string;
  readonly consentNonce: string;
  readonly email: string;
  readonly clientName: string | null;
  readonly verifiedHost: string;
  readonly provider: string;
  readonly suggestedLabel: string;
  readonly profileSlug: string | null;
  readonly selectedOrgId: number;
  readonly workspaces: readonly OAuthConsentWorkspaceOption[];
  readonly requestedReadOnly: boolean;
  readonly defaultAccessMode: "read" | "read_write";
  readonly defaultSpheres: readonly string[];
  readonly redirectOrigin?: string;
  readonly message?: string;
}

function safeRedirectOrigin(value?: string): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.origin !== value || /[\s;,]/.test(url.origin)) return null;
  return url.origin;
}

function oauthHeaders(redirectOrigin?: string): HeadersInit {
  const origin = safeRedirectOrigin(redirectOrigin);
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'${origin ? ` ${origin}` : ""}; frame-ancestors 'none'`,
  };
}

const OAUTH_HEADERS: HeadersInit = oauthHeaders();

export function renderOAuthAuthorizePage(parsed: OAuthAuthorizeViewParams, message = "", link = ""): Response {
  const fields = [
    hidden("client_id", parsed.clientId),
    hidden("redirect_uri", parsed.redirectUri),
    hidden("code_challenge", parsed.challenge),
    hidden("code_challenge_method", "S256"),
    hidden("state", parsed.state),
    hidden("resource", parsed.resource),
    hidden("scope", parsed.scope),
    hidden("response_type", "code"),
  ].join("");
  const scopes = parsed.scope.split(/\s+/).filter(Boolean);
  const readOnly = scopes.some(scope => scope.startsWith("memory:")) && !scopes.includes("memory:write");
  const access = readOnly
    ? `<p id="oauth-access" class="ds-notice" data-tone="warning" role="note">This app is asking for read-only access. It will be able to recall memory but not save it.</p>`
    : "";
  const feedback = link
    ? `<p id="oauth-feedback" class="oauth-feedback" role="status"><span class="ds-icon" data-icon="mail" aria-hidden="true"></span><span>Local mailer is off. Open <a href="${escapeHtml(link)}">this sign-in link</a> to continue.</span></p>`
    : message ? `<p id="oauth-feedback" class="oauth-feedback" role="status"><span class="ds-icon" data-icon="info" aria-hidden="true"></span><span>${escapeHtml(message)}</span></p>` : "";
  const html = `<!doctype html>
<html lang="en" data-design-system="signal">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, noarchive">
  <title>Connect to Edith</title>
  <link rel="icon" href="/favicon.svg?v=edith2" type="image/svg+xml" sizes="any">
  <link rel="icon" href="/favicon.ico?v=edith2" type="image/x-icon" sizes="16x16 32x32 48x48">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png?v=edith2" sizes="180x180">
  <link rel="stylesheet" href="/design-system.css">
  <link rel="stylesheet" href="/oauth.css">
</head>
<body class="oauth-surface">
  <main class="ds-auth oauth-page">
    <div class="ds-auth-main">
      <a class="ds-auth-brand oauth-brand" href="/" aria-label="Edith home"><img src="/brand/engram-mark.svg" alt="" width="24" height="24"><span>edith</span></a>
      <section class="ds-auth-body oauth-card" aria-labelledby="oauth-title">
        <header class="ds-auth-heading oauth-heading">
          <p class="oauth-context"><span class="ds-icon" data-icon="plug" aria-hidden="true"></span>Agent connection</p>
          <h1 id="oauth-title" class="ds-auth-title">Connect to Edith</h1>
          <p id="oauth-description" class="ds-auth-subtitle oauth-description">Sign in with your workspace email. We’ll email you a link to continue.</p>
        </header>
        ${feedback}
        <form method="post" class="oauth-form">
          ${fields}
          <div class="oauth-field">
            <label for="oauth-email">Email address</label>
            <input id="oauth-email" type="email" name="email" autocomplete="email" inputmode="email" spellcheck="false" required placeholder="you@example.com" aria-describedby="oauth-description${feedback ? " oauth-feedback" : ""}">
          </div>
          <button type="submit" class="ds-button primary">Send sign-in link</button>
        </form>
        ${access}
        <p class="oauth-reassurance"><span class="ds-icon" data-icon="shield-check" aria-hidden="true"></span>Your existing workspace permissions still apply.</p>
      </section>
      <footer class="ds-auth-legal oauth-footer"><p>By continuing, you acknowledge Edith’s <a href="/privacy">Privacy Policy</a>.</p></footer>
    </div>
    <aside class="ds-auth-aside ds-dotgrid" aria-label="About Edith">
      <div class="ds-auth-statement">
        <p>A shared drive for your agents’ context. <span>Save a decision in one agent, recall it in another.</span></p>
        <ul class="ds-auth-facts">
          <li><span class="ds-icon" data-icon="plug" aria-hidden="true"></span>Agents connect over MCP and act within your workspace permissions.</li>
          <li><span class="ds-icon" data-icon="brain" aria-hidden="true"></span>Memory pages, decisions and a readable history of work in one console.</li>
          <li><span class="ds-icon" data-icon="key-round" aria-hidden="true"></span>Every connection is listed in the console for you to review.</li>
        </ul>
      </div>
    </aside>
  </main>
</body>
</html>`;
  return new Response(html, { headers: OAUTH_HEADERS });
}

export function renderOAuthConsentPage(params: OAuthConsentViewParams): Response {
  const sphereSet = new Set(params.defaultSpheres.length ? params.defaultSpheres : ["all"]);
  const hasAll = sphereSet.has("all");
  const feedback = params.message
    ? `<p id="oauth-feedback" class="oauth-feedback" role="status"><span class="ds-icon" data-icon="info" aria-hidden="true"></span><span>${escapeHtml(params.message)}</span></p>`
    : "";
  const profileBadge = params.profileSlug
    ? `<span class="oauth-badge">/mcp/p/${escapeHtml(params.profileSlug)}</span>`
    : "";
  const workspaceControl = params.workspaces.length > 1
    ? `<div class="oauth-field">
        <label for="oauth-workspace">Workspace</label>
        <select id="oauth-workspace" name="org_id">
          ${params.workspaces.map(ws => `<option value="${ws.id}"${ws.id === params.selectedOrgId ? " selected" : ""}>${escapeHtml(ws.name)} (${escapeHtml(ws.kind)})</option>`).join("")}
        </select>
      </div>`
    : `${hidden("org_id", String(params.selectedOrgId))}`;

  const accessControl = params.requestedReadOnly
    ? `${hidden("access_mode", "read")}<p id="oauth-access" class="ds-notice" data-tone="warning" role="note">This connector requested read-only access. It can recall memory but cannot write.</p>`
    : `<fieldset class="oauth-fieldset">
        <legend>Access level</legend>
        <div class="oauth-choice-grid">
          <label class="oauth-choice">
            <input type="radio" name="access_mode" value="read_write"${params.defaultAccessMode === "read_write" ? " checked" : ""}>
            <span><strong>Read &amp; write</strong><small>Recall memory, save notes, and hand off tasks.</small></span>
          </label>
          <label class="oauth-choice">
            <input type="radio" name="access_mode" value="read"${params.defaultAccessMode === "read" ? " checked" : ""}>
            <span><strong>Read-only</strong><small>Recall memory and inspect tasks without writing.</small></span>
          </label>
        </div>
      </fieldset>`;

  const sphereOptions: Array<{ value: string; title: string; detail: string }> = [
    { value: "all", title: "All workspace memory", detail: "Access every compartment in this workspace." },
    { value: "work", title: "Work", detail: "Business, team, engineering, and client context." },
    { value: "personal", title: "Personal", detail: "Private personal notes and preferences." },
    { value: "projects", title: "Projects", detail: "Project-scoped plans, repos, and handoffs." },
  ];

  const html = `<!doctype html>
<html lang="en" data-design-system="signal">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, noarchive">
  <title>Approve connection — Edith</title>
  <link rel="icon" href="/favicon.svg?v=edith2" type="image/svg+xml" sizes="any">
  <link rel="icon" href="/favicon.ico?v=edith2" type="image/x-icon" sizes="16x16 32x32 48x48">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png?v=edith2" sizes="180x180">
  <link rel="stylesheet" href="/design-system.css">
  <link rel="stylesheet" href="/oauth.css">
</head>
<body class="oauth-surface">
  <main class="ds-auth oauth-page">
    <div class="ds-auth-main">
      <a class="ds-auth-brand oauth-brand" href="/" aria-label="Edith home"><img src="/brand/engram-mark.svg" alt="" width="24" height="24"><span>edith</span></a>
      <section class="ds-auth-body oauth-card" aria-labelledby="oauth-title">
        <header class="ds-auth-heading oauth-heading">
          <p class="oauth-context"><span class="ds-icon" data-icon="shield-check" aria-hidden="true"></span>Scope picker ${profileBadge}</p>
          <h1 id="oauth-title" class="ds-auth-title">Approve ${escapeHtml(params.suggestedLabel)}</h1>
          <p id="oauth-description" class="ds-auth-subtitle oauth-description">Signed in as <strong>${escapeHtml(params.email)}</strong>. Callback host: <code>${escapeHtml(params.verifiedHost)}</code>${params.clientName ? ` (reported as ${escapeHtml(params.clientName)})` : ""}.</p>
        </header>
        ${feedback}
        <form method="post" action="/oauth/authorize" class="oauth-form">
          ${hidden("consent_id", params.consentId)}
          ${hidden("consent_nonce", params.consentNonce)}
          ${workspaceControl}
          <div class="oauth-field">
            <label for="oauth-label">Connection label</label>
            <input id="oauth-label" type="text" name="connection_label" maxlength="60" value="${escapeHtml(params.suggestedLabel)}" placeholder="e.g. Personal ChatGPT, Business Claude, Grok Bot">
          </div>
          ${accessControl}
          <fieldset class="oauth-fieldset">
            <legend>Compartments (editable live later)</legend>
            <div class="oauth-choice-grid">
              ${sphereOptions.map(option => {
                const checked = option.value === "all" ? hasAll : (!hasAll && sphereSet.has(option.value));
                return `<label class="oauth-choice">
                  <input type="checkbox" name="spheres" value="${escapeHtml(option.value)}"${checked ? " checked" : ""}>
                  <span><strong>${escapeHtml(option.title)}</strong><small>${escapeHtml(option.detail)}</small></span>
                </label>`;
              }).join("")}
            </div>
          </fieldset>
          <div class="oauth-actions">
            <button type="submit" name="decision" value="approve" class="ds-button primary">Allow connection</button>
            <button type="submit" name="decision" value="deny" class="ds-button">Deny</button>
          </div>
        </form>
        <p class="oauth-reassurance"><span class="ds-icon" data-icon="key-round" aria-hidden="true"></span>Changes to read-only mode or compartments take effect immediately without reconnecting.</p>
      </section>
      <footer class="ds-auth-legal oauth-footer"><p>By continuing, you acknowledge Edith’s <a href="/privacy">Privacy Policy</a>.</p></footer>
    </div>
    <aside class="ds-auth-aside ds-dotgrid" aria-label="About Edith">
      <div class="ds-auth-statement">
        <p>Scoped context across every agent. <span>Name each connector and narrow its compartments anytime.</span></p>
        <ul class="ds-auth-facts">
          <li><span class="ds-icon" data-icon="shield-check" aria-hidden="true"></span>Explicit approval is required before any token is issued.</li>
          <li><span class="ds-icon" data-icon="plug" aria-hidden="true"></span>Use /mcp/p/&lt;profile&gt; when one account needs separate work and personal connectors.</li>
          <li><span class="ds-icon" data-icon="key-round" aria-hidden="true"></span>Refresh tokens rotate on every use and revoke immediately on archive.</li>
        </ul>
      </div>
    </aside>
  </main>
</body>
</html>`;
  return new Response(html, { headers: oauthHeaders(params.redirectOrigin) });
}

function hidden(name: string, value: string): string {
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch] ?? ch));
}
