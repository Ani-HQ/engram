import { config } from "./config";

function browserHint(): string {
  const endpoint = `${config.publicUrl || "https://engram.ani.computer"}/mcp`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Edith MCP endpoint</title>
<link rel="stylesheet" href="/design-system.css"></head>
<body class="ds-auth-main"><main class="ds-auth-body">
  <div class="ds-auth-heading">
    <h1 class="ds-auth-title">Edith MCP endpoint</h1>
    <p class="ds-auth-subtitle">This endpoint accepts MCP requests over POST. A browser sends GET.</p>
  </div>
  <div class="ds-stack">
    <p>Paste this URL into a ChatGPT, Claude, or Grok custom connector. Sign in with the same email as the console.</p>
    <pre><code>${Bun.escapeHTML(endpoint)}</code></pre>
  </div>
  <p class="ds-auth-subtitle">Cursor and Claude Code send <code>Authorization: Bearer</code> on POST.</p>
</main></body></html>`;
}

export function mcpMethodNotAllowed(req: Request): Response {
  const accept = req.headers.get("accept") ?? "";
  if (accept.includes("text/html")) {
    return new Response(browserHint(), {
      status: 405,
      headers: {
        Allow: "POST",
        "content-type": "text/html; charset=utf-8",
      },
    });
  }
  return new Response("Method Not Allowed", {
    status: 405,
    headers: { Allow: "POST" },
  });
}
