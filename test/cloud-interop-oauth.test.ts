import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "bun:test";

process.env.ENGRAM_DB_URL_TEMPLATE ??= "postgresql://postgres:postgres@localhost:1/__DB__";

const prevOauthPrivateKey = process.env.ENGRAM_OAUTH_PRIVATE_KEY;
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
process.env.ENGRAM_OAUTH_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
afterAll(() => {
  if (prevOauthPrivateKey === undefined) delete process.env.ENGRAM_OAUTH_PRIVATE_KEY;
  else process.env.ENGRAM_OAUTH_PRIVATE_KEY = prevOauthPrivateKey;
});

const {
  canonicalResource,
  isAuthorizationServerPath,
  isProtectedResourcePath,
  profileFromWellKnownPath,
  protectedResourceMetadata,
  wwwAuthenticate,
} = await import("../gateway/src/oauth");
const {
  authorizationServerMetadata,
  extractProfileFromResource,
  fetchCimd,
  redirectAllowed,
} = await import("../gateway/src/oauth-as");
const { renderOAuthConsentPage } = await import("../gateway/src/oauth-view");
const {
  inferProviderHint,
  normalizeSpheres,
  pageMatchesSpheres,
  parseMcpPath,
  validateProfileSlug,
} = await import("../gateway/src/connection-scopes");

describe("Phase 1A CIMD, Gemini/Grok/ChatGPT/Claude redirects, and /mcp/p/<profile> discovery", () => {
  test("authorization server metadata advertises MCP 2026-07-28 CIMD and events scope", () => {
    const as = authorizationServerMetadata("https://engram.ani.computer");
    expect(as.client_id_metadata_document_supported).toBe(true);
    expect(as.resource_indicator_parameter_supported).toBe(true);
    expect(as.scopes_supported).toContain("events:subscribe");
  });

  test("redirect allowlist covers Claude, ChatGPT, Grok, Gemini, and localhost while blocking untrusted hosts", () => {
    for (const allowed of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://www.chatgpt.com/connector_platform_oauth_redirect",
      "https://grok.com/oauth/callback",
      "https://api.x.ai/oauth/callback",
      "https://gemini.google.com/oauth/callback",
      "https://aistudio.google.com/oauth/callback",
      "http://localhost:4321/cb",
    ]) {
      expect(redirectAllowed(allowed)).toBe(true);
    }
    for (const blocked of [
      "https://evil.example/cb",
      "http://gemini.google.com/cb",
      "https://user:pass@gemini.google.com/cb",
      "javascript:alert(1)",
    ]) {
      expect(redirectAllowed(blocked)).toBe(false);
    }
  });

  test("CIMD enforces strict MCP 2026-07-28 path, client_id match, auth method, and size bounds", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (input) => {
      calls++;
      const url = String(input);
      if (url.endsWith("/oversized.json")) return new Response("a".repeat(40_000));
      if (url.endsWith("/mismatch.json")) {
        return Response.json({ client_id: "https://claude.ai/other.json", redirect_uris: ["https://claude.ai/cb"] });
      }
      if (url.endsWith("/confidential.json")) {
        return Response.json({
          client_id: url,
          token_endpoint_auth_method: "client_secret_post",
          redirect_uris: ["https://claude.ai/cb"],
        });
      }
      return Response.json({
        client_id: url,
        client_name: "Gemini Workspace",
        token_endpoint_auth_method: "none",
        redirect_uris: ["https://gemini.google.com/oauth/callback"],
      });
    };

    // Root path, fragment, and traversal are rejected before any HTTP call
    expect(await fetchCimd("https://claude.ai/", mockFetch)).toBeNull();
    expect(await fetchCimd("https://claude.ai/client.json#frag", mockFetch)).toBeNull();
    expect(await fetchCimd("https://claude.ai/a/../client.json", mockFetch)).toBeNull();
    expect(calls).toBe(0);

    expect(await fetchCimd("https://claude.ai/oversized.json", mockFetch)).toBeNull();
    expect(await fetchCimd("https://claude.ai/mismatch.json", mockFetch)).toBeNull();
    expect(await fetchCimd("https://claude.ai/confidential.json", mockFetch)).toBeNull();

    const ok = await fetchCimd("https://gemini.google.com/mcp/client.json", mockFetch);
    expect(ok).toEqual({
      clientId: "https://gemini.google.com/mcp/client.json",
      redirectUris: ["https://gemini.google.com/oauth/callback"],
      clientName: "Gemini Workspace",
    });
  });

  test("scoped /mcp/p/<profile> discovery, resource metadata, and WWW-Authenticate", () => {
    expect(parseMcpPath("/mcp")).toEqual({ isMcp: true, profile: null, invalidProfile: false });
    expect(parseMcpPath("/mcp/p/work")).toEqual({ isMcp: true, profile: "work", invalidProfile: false });
    expect(parseMcpPath("/mcp/p/BAD_SLUG")).toEqual({ isMcp: false, profile: null, invalidProfile: true });
    expect(parseMcpPath("/mcp/p/a/b")).toEqual({ isMcp: false, profile: null, invalidProfile: true });

    expect(isProtectedResourcePath("/.well-known/oauth-protected-resource/mcp/p/work")).toBe(true);
    expect(isProtectedResourcePath("/.well-known/oauth-protected-resource/mcp/p/BAD")).toBe(false);
    expect(isAuthorizationServerPath("/.well-known/oauth-authorization-server/mcp/p/work")).toBe(true);
    expect(profileFromWellKnownPath("/.well-known/oauth-protected-resource/mcp/p/work")).toBe("work");

    const prm = protectedResourceMetadata("https://engram.ani.computer", "work");
    expect(prm.resource).toBe("https://engram.ani.computer/mcp/p/work");
    expect(prm.resource_name).toBe("Engram (work)");
    expect(canonicalResource("https://engram.ani.computer", "work")).toBe("https://engram.ani.computer/mcp/p/work");
    expect(wwwAuthenticate("https://engram.ani.computer", undefined, "work"))
      .toContain('resource_metadata="https://engram.ani.computer/.well-known/oauth-protected-resource/mcp/p/work"');

    expect(extractProfileFromResource("https://engram.ani.computer/mcp/p/work")).toEqual({ profile: "work", invalid: false });
    expect(extractProfileFromResource("https://engram.ani.computer/mcp/p/BAD!")).toEqual({ profile: null, invalid: true });
    expect(validateProfileSlug("personal-gpt")).toBe("personal-gpt");
    expect(validateProfileSlug("../etc")).toBeNull();
  });
});

describe("3-second Scope Picker consent HTML & compartment isolation", () => {
  test("renders zero-script strict-CSP Scope Picker with CSRF nonce, escaping hostile values", async () => {
    const res = renderOAuthConsentPage({
      consentId: "oacn_123",
      consentNonce: "nonce_abc",
      email: "owner@example.com",
      clientName: `<script>alert(1)</script>`,
      verifiedHost: "chatgpt.com",
      provider: "chatgpt",
      suggestedLabel: `ChatGPT "Work"`,
      profileSlug: "work",
      selectedOrgId: 1,
      workspaces: [
        { id: 1, name: "Personal", kind: "personal", role: "owner" },
        { id: 2, name: "Acme Team", kind: "team", role: "member" },
      ],
      requestedReadOnly: false,
      defaultAccessMode: "read_write",
      defaultSpheres: ["work", "projects"],
    });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(res.headers.get("Content-Security-Policy")).not.toContain("unsafe-inline");
    expect(html).not.toMatch(/<script\b/i);
    expect(html).toContain('name="consent_id" value="oacn_123"');
    expect(html).toContain('name="consent_nonce" value="nonce_abc"');
    expect(html).toContain("/mcp/p/work");
    expect(html).toContain("Acme Team (team)");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain('value="approve"');
    expect(html).toContain('value="deny"');
  });

  test("deterministic sphere filtering blocks cross-compartment leaks", () => {
    expect(normalizeSpheres(["work", "PERSONAL", "invalid space"])).toEqual(["work", "personal"]);
    expect(normalizeSpheres(["all", "work"])).toEqual(["all"]);
    expect(pageMatchesSpheres({ slug: "personal/health-notes" }, ["work"])).toBe(false);
    expect(pageMatchesSpheres({ slug: "private/taxes" }, ["work", "projects"])).toBe(false);
    expect(pageMatchesSpheres({ slug: "work/q4-roadmap" }, ["work"])).toBe(true);
    expect(pageMatchesSpheres({ slug: "work/q4-roadmap" }, ["personal"])).toBe(false);
    expect(pageMatchesSpheres({ slug: "notes/general", tags: ["personal"] }, ["work"])).toBe(false);
    expect(pageMatchesSpheres({ slug: "projects/alpha/spec" }, ["project:alpha"])).toBe(true);
    expect(pageMatchesSpheres({ slug: "projects/alpha/spec" }, ["project:beta"])).toBe(false);
    expect(pageMatchesSpheres({ slug: "personal/journal" }, ["all"])).toBe(true);
    expect(inferProviderHint("https://gemini.google.com/oauth/callback", "Gemini").provider).toBe("gemini");
    expect(inferProviderHint("https://grok.com/oauth/callback", "Cursor").suggestedLabel).toBe("Grok");
  });

  test("end-to-end isolated OAuth flow: POST consent, profile audience isolation, live read-only downgrade, and refresh-token rotation + replay revocation", async () => {
    const fixture = fileURLToPath(new URL("./fixtures/cloud-interop-oauth-flow.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, fixture], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(stdout.trim()).checks).toBeGreaterThanOrEqual(20);
  });
});
