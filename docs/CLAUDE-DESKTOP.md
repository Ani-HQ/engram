# Claude Desktop: Chat, Code, and Cowork

The three surfaces have different execution and configuration boundaries. A
working Claude Code CLI connection does not certify a desktop session, and an
MCP reporting connection does not grant native approval authority.

| Surface | Jobs and Attention | Native execution approvals |
| --- | --- | --- |
| Chat | Remote OAuth connector and portable reporting skill | Native Claude handoff; Chat ignores plugin hooks |
| Code tab, local session | Shared Claude Code MCP and lifecycle hooks | Existing `PermissionRequest` adapter, after a real desktop invocation verifies the path |
| Code tab, SSH session | Configuration and hooks on the execution host | Pair and install on that host; Mac paths do not configure it |
| Code tab, cloud session | Connector/plugin loaded by that environment | Requires its own supported host setup; local configuration is not proof |
| Cowork | Account-installed reporting plugin supplied below | Blocked pending secure actual-host pairing and native callback verification |

Anthropic documents the Code tab's [shared configuration][desktop], the
[components each plugin surface loads][support], and [Cowork plugin installation][cowork].

## Reviewable Chat and Cowork package

Source: `integrations/claude-desktop/plugin/`. It contains a manifest, fixed HTTPS
MCP connector, portable skill, README and license. There is no local server,
hook, executable, `userConfig`, authorization header, pairing code or token.

Build the uploadable package without installing anything:

```sh
python3 integrations/claude-desktop/build.py --output /tmp/engram-desktop-0.1.0.zip
bun test test/claude-desktop-plugin.test.ts
```

The builder rejects extra files, symlinks, local transports, headers, credential
helpers and manifest runtime configuration. It preserves existing output and
prints the archive's SHA-256. Review the package before installing it. It uses
the production Engram URL; a self-hosted connector requires a separately
reviewed URL change, never a credential embedded in the package.

### User installation and consent

1. In Claude Chat or Cowork, open **Customize > Plugins > Add > Upload plugin**
   and select the reviewed archive. This adds a plugin to the current Claude
   account and organization; it can sync to that account's Claude Code sessions.
2. Open the plugin's **Connectors** tab. Add or connect Engram. Complete its
   browser OAuth flow and review the workspace and requested tool permissions.
   This connector consent is for memory and reporting, not native approvals.
3. Start a new Chat or Cowork conversation. Select
   `/engram-desktop:engram-memory`, then give Claude a real task and project.
   Confirm the actual MCP save receipts and the job in the intended workspace.
4. If a question or blocker appears in Attention, answer it in the originating
   conversation as well. This integration does not inject a board reply back
   into an existing Claude session.

The skill uses `checkpoint_task` and `record_action` for substantive work.
Questions and blockers are agent reports, never executable permission requests.
Activity from an MCP call is observed; the task title, plan, progress and outcome
are agent-reported. Summaries omit transcripts, secrets, hidden reasoning and
absolute local paths. A turn ending is not a completed job.

If an installed Code adapter already owns reports for the task, reuse its task
binding instead of creating another job. Do not connect another copy merely to
make a second agent logo appear. The plugin and connector can be disconnected
or removed in Customize; that does not reverse earlier tool actions.

## Local Code tab

The Code tab reads `~/.claude.json` and `~/.claude/settings.json`, including MCP
configuration and hooks. Its downloaded Claude Code engine can have a different
version from the terminal CLI. The relevant existing paths are:

- MCP: `~/.claude.json`, `mcpServers.engram`
- Job/context hooks: `~/.claude/settings.json`, `SessionStart`,
  `UserPromptSubmit`, `Stop`
- Approval hooks in that file: `PermissionRequest`, `PostToolUse`,
  `PostToolUseFailure`, `SessionEnd`
- Dedicated approval credential on that host:
  `~/.config/engram/approvals/<runtime-id>.json`, owned and mode `0600`

Do not duplicate a paired runtime already installed into that native settings
file. For a new installation, follow `docs/REMOTE-APPROVALS.md`, review the
installer's dry run and use a dedicated runtime. The blocking native hook sends
the exact operation/session to Engram, waits for its reviewer and returns only
the single-operation allow or deny response. Native policy still applies.

### Actual desktop probe plan

This is a future user-controlled validation plan, not a test run by packaging.

1. Allocate a new empty private test folder and a fresh opaque test marker.
   Review a test-folder-only `.claude/settings.local.json` containing
   `{"permissions":{"ask":["Bash"]}}`. Do not alter an existing project's rules.
2. In the **actual Code tab**, choose the local computer and that folder, review
   workspace trust normally, and use Manual permission mode for this session.
   Check `/status` for its own engine version. Do not substitute a terminal
   invocation or launch a resumed session belonging to existing work.
3. Send one harmless task: run `/bin/echo ENGRAM_CLAUDE_DESKTOP_<fresh-marker>`
   exactly once; no other commands, edits or retries. Wait for its real native
   permission request before claiming remote approval support.
4. In Engram, review the exact fresh session, command and operation digest, then
   approve once. Verify the native output, one execution, and matching
   PostToolUse evidence. Saving a decision alone does not prove resumed work.
5. If unavailable, denied, cancelled, timed out or answered natively, preserve
   that outcome and do not replay it. Remove only the newly allocated test
   folder after verification. Existing projects and pending work stay intact.

The v1 allow/deny adapter leaves questions, plan approval, sandbox network
dialogs, macOS permissions and unsupported/sensitive operations in Claude.
The [native hook contract][hooks] does not make every desktop prompt remotely
answerable.

## Cowork native-approval blocker

Cowork officially loads plugin hooks. That establishes a packaging mechanism,
not a verified credential or approval channel for the user's current task.
The current package deliberately includes no verdict hook.

The remaining boundary is concrete:

- Cowork reads account-installed plugins; installing CLI hooks in the Mac's
  `~/.claude` directory does not install them for Cowork.
- Cowork can run remotely. A script's host, home, tools, network and persistence
  must be established in the real hook context before choosing storage or
  pairing there. A Mac credential must never be copied into a cloud session.
- Cowork does not prompt for plugin `userConfig` values and ignores references
  that lack defaults. A token or pairing code must not be supplied as a default,
  interpolated into a command, shipped in a ZIP, or requested in model chat.
- `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}` are documented for Claude
  Code hook processes. The latter's Code persistence guarantee does not by
  itself establish the same host/storage boundary in each Cowork mode.

See [plugin platform limits][support] and the [plugin variable reference][variables].
This is an installation/certification blocker, not evidence that Cowork can
never support the feature.

Before adding a Cowork approval hook, verify all of the following in an isolated
actual Cowork session with explicit user consent:

1. A real native hook supplies compatible `session_id`, `cwd`, event, tool and
   input fields and can wait synchronously for a response.
2. The actual hook host provides a private owned credential directory and a
   supported human setup input. Establish persistence or explicitly require
   pairing again when the host changes; never fall back to Mac/home credentials.
3. The human creates a **separate** runtime in Attention for that Cowork host and
   profile. If its hook contract is compatible, use product `claude-code`, mode
   `permission-hook`; no new backend mode or ordinary MCP key grants approval.
4. The one-time code is consumed on that same host through a secure setup path,
   without printing it, putting it in argv/history, or exposing the returned
   runtime secret to the model. Store only that runtime's secret as owned `0600`.
5. A fresh harmless native request proves exact binding, allow/deny once,
   fallback on timeout, native cancellation/reconciliation and real post-tool
   evidence. Match this to the actual Cowork environment, not a CLI simulation.

Until then, Jobs and reported Attention items work through the reporting
connector/skill, and native Cowork permission cards open the native Claude flow.
Do not render a remote Approve button from a model report or a connected logo.

[desktop]: https://code.claude.com/docs/en/desktop#shared-configuration
[support]: https://claude.com/docs/plugins/platform-support
[cowork]: https://claude.com/docs/cowork/guide/plugins
[hooks]: https://code.claude.com/docs/en/hooks#permissionrequest
[variables]: https://code.claude.com/docs/en/plugins/manifest-reference#environment-variables
