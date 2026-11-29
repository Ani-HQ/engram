# Remote execution approvals v1

Execution approvals are private workspace requests. They are separate from
personal memory-sharing approvals, public profiles and ordinary MCP reporting.
An agent logo or an MCP key does not authorize remote decisions.

## Supported native paths

| Agent | Native path | Activation gate |
| --- | --- | --- |
| Claude Code | Blocking `PermissionRequest` command hook | Explicit installation; a real supported hook invocation |
| Local Codex | Blocking `PermissionRequest` command hook | Explicit `--local-codex`, native `/hooks` trust, enabled local hooks and an actual payload with session and turn IDs |
| Antigravity selected commands | Opt-in blocking `PreToolUse` gate for `run_command` | Explicit `--antigravity-command-gate`; actual compatible native invocation, complete command scope, conversation and step binding |
| OpenClaw | `exec.approval.list` / `exec.approval.resolve`, durable `approval.get` readback | Successful local SDK handshake granting only `operator.approvals`, followed by native pending-list discovery |

Work Cloud Codex orchestration, existing Cursor/Antigravity desktop permission
cards, Hermes queues, Grok Bot, sandbox-network dialogs in Claude Code and
operating-system permissions are not remotely controlled by these adapters.
Special Claude dialogs such as `AskUserQuestion` and `ExitPlanMode` remain native.
Unknown, oversized or sensitive scopes also remain in the native client.

The local Claude app Code tab shares Claude Code's user hooks. Codex desktop
supports these command hooks only when orchestration and execution are local.
Installing a CLI hook does not certify a desktop session. Claude Chat and Grok
Bot can report jobs through MCP but have no verified native permission-card
reply adapter here. Cowork requires its account plugin and a separately verified
hook-host credential boundary; it does not inherit a Mac CLI installation. See
[desktop app setup](DESKTOP-APP-INTEGRATIONS.md) for mode-specific coverage.

Antigravity's gate is an additional review of selected **future commands**, not
a mirror of its existing permission cards. It can add a review even when the
app would otherwise run a command without asking. Explicit native Ask, Deny
and administrator rules remain authoritative. Until an actual native probe has
passed on an installed version, treat its compatibility as unverified.

Claude and Codex outputs contain only `allow` or `deny` for the original operation.
They never rewrite input, install rules, approve a session, interrupt the agent,
or change native policies. No decision is produced on a relay error, timeout,
changed binding or unsupported event.

## Pair one runtime

In the private Attention view, create a runtime for the correct product, machine
and profile. The signed-in creator is its sole v1 reviewer. A short-lived code
exchanges for a dedicated runtime credential; the MCP key is not involved.

On the actual agent host, using a connector build containing these commands:

```sh
engram-mcp approvals pair --host https://engram.example.com
```

Paste the one-time code into the hidden terminal prompt. It is not printed or
passed through shell history. Automation can use `--code-stdin` with a raw code
or JSON `{"pairingCode":"..."}` on stdin. Do not put codes or tokens in argv.

The command prints the non-secret runtime ID. The credential is saved under
`$XDG_CONFIG_HOME/engram/approvals/<runtime-id>.json` (default
`~/.config/engram/approvals/`) with mode `0600`. Pairing alone does not certify
that a native approval channel is active.

## Claude Code and local Codex hooks

Review the managed commands before writing native settings:

```sh
engram-mcp approvals install --runtime <runtime-id> --dry-run
engram-mcp approvals install --runtime <runtime-id>
```

For local Codex, both commands require `--local-codex`. Review and trust the
actual definitions through `/hooks`; disabled or managed-only native policy is
authoritative. A version number or a configuration file does not by itself
verify that a particular Codex session loads local hooks. The hook advertises
capability only when the real local permission event arrives.

Installation preserves unrelated settings and hooks, backs up changed native
configuration privately, and refuses disabled hooks or a second Engram runtime
in the same native configuration. It targets `CLAUDE_CONFIG_DIR` / `CODEX_HOME`
when set, otherwise `~/.claude/settings.json` / `~/.codex/hooks.json`. The chosen
settings path is retained for reversal. Reload the runtime on that host to load
the definitions; refreshing MCP is not evidence that hooks were loaded.

The default remote response window is 90 seconds. `--wait-seconds 5..90` can
shorten it. This is an Engram response window, not an asserted native expiry.
When it ends, the hook returns no decision and leaves the native flow in charge.
It reports `response_window_ended` rather than claiming native cancellation.

Reversal removes only this runtime's managed approval commands:

```sh
engram-mcp approvals uninstall --runtime <runtime-id> --dry-run
engram-mcp approvals uninstall --runtime <runtime-id>
```

Revoke the paired runtime in Attention to invalidate its relay credential too.
Uninstalling or revoking never reverses a native action already performed.

## Antigravity selected-command gate

This is a separate opt-in gate, initially selecting every `run_command` call.
It can add reviews to commands that native default policy would otherwise run.
Other tools and existing permission cards remain in Antigravity. Pair its own
runtime using product `antigravity` and mode `antigravity-command-gate`.

```sh
engram-mcp approvals install --runtime <runtime-id> --antigravity-command-gate --dry-run
engram-mcp approvals install --runtime <runtime-id> --antigravity-command-gate
```

The installer preserves other groups in `~/.gemini/config/hooks.json` and adds
only `engram-approvals`. Review it in Antigravity Customizations and start a
fresh conversation. A real compatible `PreToolUse` invocation is required to
advertise the channel; installation and pairing do not certify compatibility.
Do not enable it for existing work until the installed-version native probe
has passed.

The exact conversation, step, tool arguments and working directory bind the
one-time decision. Duplicate invocations never replay an approval. A confirmed
approval returns native `auto_approve`, denial returns `deny`, and an unavailable
decision asks for native review with `force_ask`. Explicit native Ask/Deny and
managed rules remain authoritative. A matching `PostToolUse` can establish that
the action started; it cannot establish background-process or job completion.
No transcript or tool result is uploaded as execution evidence.

Uninstall uses `engram-mcp approvals uninstall --runtime <runtime-id>`. It
removes only that runtime's managed group and preserves other hooks. Revoke the
runtime in Attention to invalidate its dedicated credential as well.

## OpenClaw local reviewer

The adapter runs beside the Gateway. It does not install a daemon, change native
approval policy or read the Gateway's ambient admin token/configuration. Supply
an explicitly provisioned, native paired reviewer device with only
`operator.approvals`, including its device identity and token, in a private
`0600` JSON file:

```json
{
  "url": "ws://127.0.0.1:18789",
  "scopes": ["operator.approvals"],
  "approvalRuntimeTokenFile": "/private/path/derived-approval-runtime.json",
  "deviceToken": "<native paired reviewer token>",
  "deviceIdentity": {
    "deviceId": "<native paired device ID>",
    "publicKeyPem": "<native public key>",
    "privateKeyPem": "<native private key>"
  }
}
```

Provision and authorize that reviewer through OpenClaw's native device/reviewer
controls first. This file is not generated by Engram pairing, never uploaded to
Engram, and must not be committed. Do not reuse a shared Gateway admin credential.
Native reviewer visibility still determines which requests the device can see.

A paired device with `operator.approvals` alone does not necessarily see other
agents' requests. OpenClaw `2026.9.8` also binds approvals to their requester or
designated reviewer device IDs. Its official local operator-approval helper uses
a separate, loopback-only approval-runtime credential to review across those
requester connections. To opt into that native path, set
`approvalRuntimeTokenFile` to an absolute, owner-only `0600` JSON file containing
only the derived credential:

```json
{ "approvalRuntimeToken": "<derived local approval-runtime token>" }
```

Provision that file explicitly on the Gateway host through native setup. The
native derivation is HMAC-SHA256 of the existing exec-approval socket secret with
context `openclaw:gateway-approval-runtime-token:v1`, encoded as base64url. Only
the derived token belongs in this file; do not copy the raw socket secret or a
Gateway administrator token. No token value belongs in argv, logs or the repo.
The relay never derives it implicitly or reads the native approval store. Omit
the field to retain ordinary paired-device visibility.

The adapter uses the public `GatewayClient` with this explicit credential rather
than calling the ambient-reading helper factory. Native authority still requires
a local backend `gateway-client` connection with `operator.approvals`; the token
does not grant administrator scopes. The native `approvals` capability is sent
for this mode. Connection and controlled-request validation must establish actual
coverage; an empty queue by itself does not prove visibility across all agents.

```sh
engram-mcp approvals openclaw --runtime <runtime-id> \
  --sdk /absolute/openclaw/dist/plugin-sdk/gateway-runtime.js \
  --credential-file /private/path/openclaw-reviewer.json
```

This is a foreground process; Ctrl-C stops it. A supervisor can run that exact
command after separate explicit setup. No supervisor is installed automatically.
Use the actual installed public SDK, not a downloaded replacement.

Source inspection of an installed OpenClaw `2026.9.8` confirmed its public SDK,
pending-list projection and durable readback wrapper. No live pending request
was read or resolved during that inspection.

The SDK receives an explicit device token/identity and prepared device auth,
with read-only shared state and no ambient credential fallback. The optional
derived runtime token is loaded only from its explicit private file. A handshake
that does not grant exactly `operator.approvals` fails. Only loopback Gateway URLs are
supported by this v1 adapter; remote TLS/SSH routing is outside its scope.

## Delivery and evidence

Every request binds a runtime, native request ID, session ID and SHA-256 digest
of the complete operation. The gateway independently checks the canonical digest.
The hook response is returned only for the matching decision. OpenClaw rereads
the native pending operation immediately before resolution and journals a single
attempt before dispatch. After a timeout/crash it reads back the native outcome;
it never blindly repeats an uncertain resolver call.

A saved decision is not native acknowledgement or resumed work. Command hooks
record `returned` only after stdout flushes. Subsequent exact-operation
`PostToolUse` evidence can establish that work occurred, without claiming the
whole job completed. Ambiguous identical concurrent operations are not matched.
Codex Bash evidence handles its documented omission of the approval's
`description` field after execution, while retaining the complete approval digest
and exact session, turn, command and working-directory binding.
The OpenClaw `2026.9.8` exec resolver's `{ "ok": true }` reply does not identify
the winning reviewer. Paired-device mode reads `approval.get`'s
`{ "approval": ... }` projection, which can establish a different verdict,
expiry or cancellation. A matching terminal verdict alone cannot prove that this
relay's response won, so it remains unconfirmed. The explicit
local approval-runtime mode uses native durable `approval.resolve` with
`kind: "exec"` instead. Its `{ "applied": ..., "approval": ... }` reply carries
the exact request's recorded winning verdict. An already resolved request stays
answered elsewhere, even if its verdict matches the queued decision. Only
`allow-once` and `deny` are supported; plugin approvals, policy writes and standing
grants are not exposed. Every path keeps the full operation/session recheck and
single-attempt journal before dispatch.

On an uncertain native response, subsequent cycles only read back that exact
request. Native reviewer restrictions can make terminal projections unavailable;
that outcome remains unconfirmed. The same is true when another reviewer may
have chosen the same decision. A saved authoritative winning receipt is retained
before cloud acknowledgement and its exact acknowledgement can be retried
without re-resolving or reclassifying the native outcome. The relay does not retry the resolver, infer a
verdict from event hints, or infer execution from any approval verdict.

The separate opt-in approval hook reads the current operation for review, never
the transcript or tool response. Known secret patterns, credential-bearing
fields and command flags cause native fallback before operation transmission.
A non-actionable handoff can still show which native client needs attention,
with its operation details withheld. Other
operation context can still be private project information; it belongs only in
the authenticated workspace. Normal memory lifecycle hooks keep their existing
no-tool-input contract.

Tests: `bun test test/shim-approvals.test.ts`. Tests use inert native payloads and
relay fixtures; they do not send agent chats or decide real native requests.

Native contracts: [Claude Code hooks](https://code.claude.com/docs/en/hooks#permissionrequest),
[Codex hooks](https://learn.chatgpt.com/docs/hooks#permissionrequest),
[OpenClaw approval RPCs](https://docs.openclaw.ai/gateway/protocol/rpc-devices-nodes-and-approvals).
