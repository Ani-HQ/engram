# Wiring a Surface to engram

Every surface in one organization uses that organization's brain. Mint one token
per agent so the audit log can attribute writes and reads. A token from another
org cannot see these pages. Capture hooks and daily `remember` calls should use a
token from your personal brain so share rules can copy a slice into the team.
See [SHARING.md](SHARING.md).

Create the agent's access token in the signed-in console's **Connections** screen.
Self-hosted operators can also issue one through the owner CLI described in
[SELF_HOSTING.md](SELF_HOSTING.md). Keep database credentials and bearer values
out of command arguments and shell history.

Tokens identify callers and bind them to one workspace and a permission set.
The gateway exposes twelve tools, subject to that connection's scopes and the
workspace's policies. Access to memory does not automatically report tasks.

## Antigravity

Use `engram-mcp setup antigravity --project <directory>` with a separate access
key attributed to your workspace membership. This installs native HTTP MCP in
`~/.gemini/config/mcp_config.json` and an `engram-memory` group in the shared
`~/.gemini/config/hooks.json`, used by Antigravity App, IDE and CLI. Existing
servers, unrelated hooks and legacy symlinks remain intact; disabled Engram
hooks require an explicit change in Antigravity before setup can proceed.

The adapter uses the documented `conversationId`, first `workspacePaths` entry
and `lastUserInput` fields. It admits substantive work or an explicit
`Engram task:` directive at `PreInvocation`, returns bounded context through
`injectSteps`, and refreshes known running work after real `PostToolUse` events.
Repeated model invocations for the same prompt cannot create another task.
`Stop` never marks a task completed. Prompt text is used only to recognize a
task boundary; saved task text comes from the bound topic or explicit task
directive. Tool payloads and transcripts are not stored or uploaded by these
memory hooks. The separate `engram-mcp token-usage collector install` count
collector can read numeric planner and compaction usage from canonical native
Antigravity transcripts, preserving original UTC dates. It uses an existing
explicit Antigravity connection and does not change the memory hooks or their
trust settings. See [token history](../shim/README.md#token-usage-and-historical-dates).
Reload the MCP connection and start a
normal new conversation to load the workflow; configuration alone does not
prove a live agent connection.

App chats with a valid empty workspace list use the computer-wide General
scope when one is installed. A project-only binding is never borrowed for an
unrelated chat without a workspace.

The contracts are documented by Google: [MCP](https://antigravity.google/docs/mcp)
and [lifecycle hooks](https://antigravity.google/docs/hooks), checked 28 November
2026. Unknown artwork uses the existing generic agent avatar.

## Primary Path

Connect every Claude Code, Codex, Cursor, OpenClaw, Hermes Agent, Amp and Devin
CLI install on a computer, command line and desktop apps, in one step:

```bash
npx -y @ani-hq/engram-mcp@latest
```

The command opens the browser; a signed-in workspace member checks the code
and approves. Each agent receives its own access key, attributed to that
member, and Engram applies in every repository with the project taken from the
git repository. Nothing is written into project folders. Self-hosted:
`npx -y @ani-hq/engram-mcp@latest setup --host http://localhost:8080`.

What the one-step setup writes for each agent (user level only):

| Agent | Found by | MCP connection | Lifecycle hooks or plugin |
| - | - | - | - |
| Claude Code | `claude`, `~/.claude`, Claude app | `~/.claude.json` | `~/.claude/settings.json`: `SessionStart`, `UserPromptSubmit`, `Stop` |
| Codex | `codex`, `~/.codex`, Codex or ChatGPT app | `~/.codex/config.toml` | `~/.codex/hooks.json`. Approve once with `/hooks` |
| Cursor | `cursor-agent`, `cursor`, `~/.cursor`, Cursor app | `~/.cursor/mcp.json` | `~/.cursor/hooks.json` |
| OpenClaw | `openclaw`, `~/.openclaw` | `~/.openclaw/openclaw.json` `mcp.servers` | Engram plugin (`before_prompt_build`, `session_end`) loaded from `~/.config/engram/runtime-plugins/openclaw`. Restart the gateway |
| Hermes Agent | `~/.hermes` | `~/.hermes/config.yaml` `mcp_servers` | Shell hook on `pre_llm_call` in the same file. Hermes asks once before it runs a new hook |
| Amp | `~/.config/amp` | `~/.config/amp/settings.json` `amp.mcpServers` | System plugin `$XDG_CONFIG_HOME/amp/plugins/engram-memory.js` (or `~/.config/amp/plugins`) on `agent.start` |
| Devin CLI | `devin`, `~/.config/devin` | `~/.config/devin/mcp_config.json` | `~/.config/devin/config.json`: `SessionStart`, `UserPromptSubmit`, `Stop`, `SessionEnd` |

Hooks and plugins are best-effort context. A turn ending (`Stop`, Amp's
`agent.end`, Hermes' `on_session_end`, OpenClaw's `agent_end`) is never treated
as a finished task, so Amp's `agent.end` and Hermes' per-turn `on_session_end`
are not used at all.

Hermes `config.yaml` is edited without a YAML library: setup replaces only the
`mcp_servers.engram` entry and its own `hooks.pre_llm_call` item, and keeps every
other line, comments included. A layout it cannot edit safely (flow style such as
`mcp_servers: {…}`, anchors, tabs, duplicate keys) fails for Hermes only and
leaves the file unchanged; add the entry by hand in that case. Only the default
profile (`~/.hermes`) is set up.

Devin CLI also runs the Claude Code hooks in `~/.claude` by default
(`read_config_from.claude`). Inside Devin, Engram's Claude hook detects Devin
(`DEVIN_PROJECT_DIR`) and always stands aside, so Devin's work is never credited
to Claude Code and each event runs once, through Devin's own hooks. Devin also imports MCP servers from
`~/.claude.json`, so it can see two servers named `engram`, one per key. Devin's
documentation does not say which one it prefers.

An older Engram server that only knows Claude Code, Codex and Cursor rejects the
newer agents. Setup then connects the agents that server knows and says which it
skipped.

To set up a single agent or project folder with a pasted token instead:

```bash
npx @ani-hq/engram-mcp setup codex
npx @ani-hq/engram-mcp setup claude --host http://localhost:8080
```

Setup calls only `whoami` and `tools/list` before writing the native HTTP config.
If verification fails, the existing config is preserved. Existing config is
backed up before a successful update, other servers are preserved, and files
containing a saved token are restricted to your user. HTTPS is required except
for loopback self-hosting.

Restart or refresh the agent, then paste setup's unique connection-check prompt
into it. The agent performs the memory write and recall; setup itself does not
read memory, write memory, enable capture hooks or invent task reports. The web
setup guide advances from successful agent receipts. Task reporting and inviting
teammates are optional after the core connection, save and recall steps.

The onboarding API retains informational `hasToken` and `hasPage` fields.
`hasPage` means a successful historical page write/read receipt was recorded;
its absence is not a complete inventory guarantee for imported or pre-audit
content. Verified activation uses the separate successful agent checks.

Check an existing native connection without changing configuration:

```bash
npx @ani-hq/engram-mcp doctor codex
```

For noninteractive setup, pipe a token from your secret manager instead of
putting it in a command argument:

```bash
your-secret-reader | npx @ani-hq/engram-mcp setup codex --token-stdin
```

`your-secret-reader` stands for your own secret-manager command. A protected
process environment containing `ENGRAM_TOKEN` is also supported. During release
preparation, test an unpublished checkout with `node shim/index.js setup` from
the repository root; publishing the npm package is a separate release step.

## Manual Fallback

For clients that can send HTTP headers, configure the gateway endpoint directly:

```text
https://<engram-url>/mcp
Authorization: Bearer <token>
```

## Claude Code

```bash
npx @ani-hq/engram-mcp setup claude
```

This writes the native HTTP entry to `~/.claude.json` without passing the token
to a child command. Use `--host` for a self-hosted server.

## Cursor

The native Engram setup installs desktop `afterAgentResponse` and `stop` token
hooks alongside its existing memory hooks. With the separate
`engram-mcp token-usage collector install` job running, future measured
parent-agent turn counts sync automatically; no recurring CSV export is needed.
Tab, subagent and headless usage are outside this hook's coverage. Optional CSV
history and hook counts share one receiver-pinned account/day source and are
never added twice. See [token coverage](../shim/README.md#token-usage-and-historical-dates).

`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "engram": {
      "url": "https://<engram-url>/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

## Codex OAuth

For the hosted service, use the canonical endpoint in `~/.codex/config.toml`:

```toml
[mcp_servers.engram]
url = "https://engram.ani.computer/mcp"
```

Then run `codex mcp login engram` and complete the browser sign-in. For a
self-hosted installation, use its configured canonical public URL instead.

Remove an old static `Authorization` entry from this server's `http_headers`
before switching to OAuth: configured authorization headers take precedence
over stored OAuth credentials. A revoked `eng_` key cannot be renewed through
OAuth refresh. Keep bearer-token mode only when deliberately using a current
workspace-bound agent credential.

Use the canonical URL rather than a Cloud Run service alias so the requested
OAuth resource matches the gateway's configured audience. After changing the
configuration, reload the MCP connection; a running desktop session may require
reopening Codex to load the repaired entry. Check `codex mcp list` for OAuth
status, then call Engram's `whoami` from the agent to verify its live connection.

Reference: [official Codex MCP configuration and authentication](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

## See connected agents

Open **Connections** in the signed-in web app to see workspace API keys and
OAuth sign-ins, including retired authorizations. It distinguishes issued
access from actual last contact, memory calls and task reports. A sign-in does
not prove the agent is currently working. Engram cannot inspect installation
configuration on other machines, and arbitrary external tool use appears only
when the agent reports it.

The private console endpoint is `GET /api/connections` with
`X-Engram-Console: 1` and the selected `X-Engram-Workspace`. It requires a current
human owner/member session; agent and delegated credentials cannot read it.
The response includes bounded metadata (`connections`, `checkedAt`,
`recentWindowSeconds`, `more`, `limit`), never bearer values, token hashes,
callback URLs or private call contents. `memoryCalls` and `lastMemoryAt` include
attempts; `successfulMemoryCalls` and `lastSuccessfulMemoryAt` identify successful
memory operations separately. `lastSuccessfulContactAt` includes successful
observed calls and accepted task-report events. Task-report event counts include
lifecycle heartbeats rather than counting each as a new task.
No connection inventory is included in public profiles or public streams.

### Archive or delete a connection

Workspace owners can open **Manage** on any access-key or sign-in connection,
including expired and revoked entries. **Archive connection** disconnects its
access and moves it to the **Archived** list. **Restore connection** returns the
listing to **Current** without reactivating an old key or sign-in; reconnect
separately when access is needed again.

**Delete connection** disconnects access and permanently removes that entry from
the inventory. Saved memories, audit activity and task reports remain. This does
not uninstall the client configuration on another machine. A fresh OAuth sign-in
can create a current connection again; the prior credentials stay invalid.
Members can inspect connections, while lifecycle changes require a current owner
session and an explicitly pinned workspace.

The private console sends `POST /api/connections` with `{ id, action }`, where
`action` is `archive`, `restore` or `delete`. It uses the same console and workspace
headers as the inventory. Archived entries include `archivedAt`; deleted entries
are omitted. Read [Connection lifecycle](CONNECTION-LIFECYCLE.md) for OAuth
revocation and deployment/rollback requirements.

## Stdio-Only Harnesses

Use the `@ani-hq/engram-mcp` shim as the MCP server command:

```json
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "@ani-hq/engram-mcp"],
      "env": {
        "ENGRAM_HOST": "https://<engram-url>",
        "ENGRAM_TOKEN": "<token>"
      }
    }
  }
}
```

## Custom Connectors

Claude, ChatGPT, and Grok have no bearer-token field. They discover OAuth from a
401 on `https://<engram-url>/mcp`. Point the connector at that URL. Sign in with
the same magic-link email as the console. Opening `/mcp` in a browser is a 405:
MCP is POST only. Cursor and Claude Code can still send `Authorization: Bearer`.

Hosted already has the signing key. Self-host without `ENGRAM_OAUTH_PRIVATE_KEY` keeps those three closed. See [OAUTH.md](OAUTH.md).

## Headless and Unattended Agents

An agent with no human at the keyboard — a fleet worker, a cron job, a bot — must be
granted engram's tools explicitly, or its tool calls are blocked and it will ask a
person who is not there. In Claude Code:

```bash
echo "<prompt>" | claude --print \
  --allowedTools "mcp__engram__recall,mcp__engram__get_page,mcp__engram__search,mcp__engram__list_pages"
```

Add `mcp__engram__remember` and `mcp__engram__put_page` when the agent should write.
Grant reads only where it should not.

Task reporting also requires `mcp__engram__record_action` in the harness allowlist
and a credential with write access. Include `mcp__engram__list_actions` when the
agent should inspect its receipts. Workspace policy and plan limits still apply.

Note the flag takes a **comma-separated** list. Space-separated values are parsed as
further arguments and will swallow your prompt.

## Task reporting

Connectors grant access; they do not intercept the harness's unrelated tools.
Capture hooks upload conversation trails and do not populate Tasks. A live task
feed needs an agent or an explicit harness adapter to send `record_action` for
real work. The web app's **Set up reporting** guide distinguishes reconnect,
read-only access and received report counts; it never treats authorization as
proof of a working agent or an installed adapter.

For each substantive task, the reporting workflow should:

1. Send a running report with the actual task title, a unique `runId`, a stable
   `actionKey`, the real tool/operation and a concise factual current step.
2. Reuse those IDs for progress and the final completed/failed report; use a new
   `eventId` for each change and reuse an event ID only for an identical retry.
3. Report an outcome supported by the work. Keep secrets, private prompts,
   transcripts and hidden reasoning out of task reports. Reports remain
   agent-reported evidence, even when authenticated.

Server initialization supplies these instructions to direct MCP clients and
the repository's stdio connector. Instructions alone are best effort: harness
instructions or an event adapter must actually execute the reporting calls.
Verify the next genuine task reaches Tasks; do not generate dummy work merely
to make a zero counter look active.

If Tasks stays empty, check these in order:

- Run `whoami` from the agent; a saved sign-in alone is not a successful call.
- Confirm its current tool catalog includes `record_action` and `list_actions`.
  A running client may retain an older catalog; refresh/reload the MCP session.
- Verify write permission, OAuth write scope and workspace policy. Read-only
  memory access can work while reporting is denied.
- Check the agent's tool allowlist and reporting instructions. A memory write,
  transcript capture or successful authorization is not a task report.
- Inspect the next real report's response and the same selected workspace's
  Connections report count. Do not hide reporting failures behind a successful
  memory call.

This is the most common reason a correctly-wired headless agent appears to ignore
engram: it tried, and was denied.

## Capture hooks

Capture is an optional, separate choice after the personal token exists. In a
Bash terminal, read it without echoing it or writing its value into history:

```bash
read -r -s -p 'Personal workspace token: ' ENGRAM_TOKEN
printf '\n'
export ENGRAM_TOKEN
ENGRAM_HOST='https://<engram-url>' npx @ani-hq/engram-mcp hooks install <claude|cursor|codex>
unset ENGRAM_TOKEN
```

That writes the harness hook and `~/.config/engram/capture.json`. `capture --sweep` uploads anything the hook missed.

## Smoke Test Any Wiring

Ask the agent to call engram's `whoami` tool. It should return exactly:

```json
{"token":"<agent-name>"}
```

Use setup's printed prompt to save and recall a unique connection-check memory.
For a manual `put_page` check, supply `expected_hash: null` to create only an
absent page; updating an existing page requires its current `content_hash` from
`get_page`. Then ask another connected agent in the same workspace to find the
phrase with `recall` or `search`.
