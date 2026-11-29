# Desktop app integrations

Engram's private Jobs view combines saved task context with agent-reported
activity. Attention combines reported questions/blockers with separately paired
native permission requests. A connection, skill or logo does not certify either
automatic reporting or remote approval coverage.

This matrix records the boundaries reviewed on 2026-11-29. “Documented” means the
vendor exposes the route. Native certification additionally requires a real
event and response from the named app, mode, machine and installed version;
success in a CLI does not certify its desktop app.

## Capability matrix

| App and mode | Jobs, context and reported attention | Native permission decisions |
| --- | --- | --- |
| Claude Desktop Chat | Account-connected Engram MCP and the portable workflow; model-chosen reporting | Chat does not load Claude Code plugin hooks. Connector consent and other native cards stay in Claude. |
| Claude Desktop local Code tab | Local Claude Code memory/activity hooks and task checkpoints; shared local configuration with the CLI | Documented `PermissionRequest` allow/deny command hook. Local Engram hooks are installed on the audited Mac; proof from an actual Desktop Code session is still required. Cloud or SSH sessions need their own host setup. |
| Claude Desktop Cowork | Account-installed connector/plugin with a portable reporting skill | Cowork supports plugin hooks, but secure pairing and credential persistence on its actual execution host have not been established here. This integration must remain reporting-only until that boundary and a real permission callback are certified. A Mac CLI installation is insufficient. |
| Codex desktop, local orchestration | Local native hooks plus checkpoints; trusted definitions and stable session/turn IDs are required | Documented local `PermissionRequest` hook. Existing CLI trust/configuration is not proof that an app session loaded it; certify the actual desktop session. |
| Codex with Work Cloud orchestration | Connected MCP/portable reporting or that environment's supported integration | Local command hooks are not loaded, even with a local executor. Enterprise Global MCP Hooks are a separate configuration; do not assume they expose the same permission event or configure them through the Mac installer. |
| Antigravity App/IDE with the supported local hook contract | Existing memory/activity hooks and checkpoints | A selected-command Engram gate is a separate, explicitly opted-in boundary for `run_command`; its installed-version callback/return contract still needs native certification. It does not answer existing Antigravity permission cards or grant standing access. |
| Grok Bot desktop | Connected MCP and the Grok Bot skill; model-chosen reporting from actual work | No supported native approval-card subscription/reply adapter has been established. Answer the native card in Grok Bot. A model MCP call or chat message is not that reply. |

Antigravity's opt-in mode is `antigravity-command-gate`. Installation requires
`--antigravity-command-gate` and uses a separate named `engram-approvals` group.
It gates future `run_command` invocations through that hook, rather than reading
an existing permission queue. The installed App reviewed here is 2.36.0; its
actual callback/decision probe is pending. Native explicit Ask/Deny and managed
policy still apply after the Engram gate.

Claude setup and its mode-specific checks are described in
[Claude Desktop](CLAUDE-DESKTOP.md). Paired credentials, response windows and
native decision evidence are described in [remote approvals](REMOTE-APPROVALS.md).
The adapter registry and general limits are in
[agent compatibility](AGENT-COMPATIBILITY.md).

The Code tab's shared configuration is documented in the
[Claude Code desktop guide](https://code.claude.com/docs/en/desktop), with the
permission contract in [Claude Code hooks](https://code.claude.com/docs/en/hooks#permissionrequest).
[Codex hooks](https://learn.chatgpt.com/docs/hooks) distinguish local command
handlers from cloud/global hooks. Cowork's runtime and account surface can
differ from a local Code session; see the
[Cowork guide](https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork).
Antigravity's documented integration surfaces are
[MCP](https://antigravity.google/docs/mcp) and
[hooks](https://antigravity.google/docs/hooks).

## Portable job workflow

Use this path in Chat, Grok Bot, or another supported MCP client that has no
certified lifecycle adapter. Discover the connection's current tool definitions
first; an older deployment may not expose all the tools below. Use its account
connector/OAuth flow. Never request a token in chat, read another app's private
database, or assume local Mac settings configure a hosted agent.

1. **Continue or start the actual objective.** For ongoing work, use `find_tasks`
   with the actual project/query and `resume_task` with the selected receipt's
   task ID. Recheck the current sources before relying on saved context. For a
   new substantive objective, `checkpoint_task` creates the durable job. Avoid
   a separate job for every message, memory call or agent handoff.
2. **Keep job and attempt identity separate.** Retain the server's `taskId` and
   checkpoint ID. One agent's attempt has one opaque `runId`; checkpoints and
   factual activity reports share it. A different agent or retry gets its own
   run, while continuing the objective reuses the job. Resume/restart of the
   same attempt keeps its existing IDs. Do not duplicate an installed adapter.
3. **Report the current stage only while doing work.** `record_action` with
   `tool:"agent.task"`, `status:"running"` and concise `currentStep` supplies
   agent-reported activity. It is not independent observation of an external
   action. Do not emit timer heartbeats or keep waiting work artificially busy.
4. **Save useful recovery context.** `checkpoint_task` takes the whole current
   record: `objective`, `next`, and optional plan, decisions, constraints,
   blockers, questions and portable references. Save at meaningful changes and
   handoff; a receipt establishes what was saved.
5. **Ask and unblock honestly.** `record.questions` and `record.blockers` become
   reported Attention items. Ask in the current conversation too. Their cards
   hand off to the native session; they are not paired permission requests and
   do not provide a reply channel back to every app. When resolved, save a new
   whole record with the entry removed and the real next step.
6. **Finish only known work.** A known attempt result can be `completed` or
   `failed` with an `outcome`. Only `checkpoint_task` with `trigger:"completed"`
   closes the whole job. Stop, silence, permission approval, a successful MCP
   call or one contributor finishing does not establish that the objective is
   complete.

### Schema-checked examples

These illustrate tool arguments, not live work. Replace the example text and
identifiers with actual task details and newly generated IDs; do not submit
these fixtures merely to test a connection. No credential belongs in them.

Start a new job with `checkpoint_task` (omit `taskId` and `expectedParent`):

```json
{
  "requestId": "example-save-01",
  "runId": "example-attempt-01",
  "project": "Example project",
  "title": "Review the release plan",
  "trigger": "start",
  "record": {
    "objective": "Produce a reviewed release plan.",
    "next": "Check the stated release requirements.",
    "plan": [
      { "id": "requirements", "step": "Check the requirements", "status": "doing" },
      { "id": "review", "step": "Review the plan", "status": "todo" }
    ],
    "constraints": ["Do not publish or change production."]
  }
}
```

When that stage is actually underway, `record_action` can report:

```json
{
  "tool": "agent.task",
  "summary": "Checking the release requirements",
  "taskTitle": "Review the release plan",
  "status": "running",
  "currentStep": "Comparing the requirements with the proposed checks.",
  "runId": "example-attempt-01",
  "actionKey": "example-attempt-01-main",
  "eventId": "example-event-01"
}
```

Later checkpoints include the receipt's `taskId` and `expectedParent` equal to
the last saved/resumed `checkpointId`. For a blocker/question use
`trigger:"blocker"`, keep the whole record, and add the actual concise
`record.blockers` or `record.questions`. On `revision_conflict`, resume and
reconcile. A new lineage is for deliberate parallel work, not conflict avoidance.
Use a new `requestId` per new save. A deliberate retry after an unconfirmed
checkpoint response must reuse its exact ID and payload. Identical activity
retries likewise reuse the event ID, timestamp and payload; new factual updates
get new event IDs. Do not loop or invent a receipt after uncertain delivery.

Keep summaries useful without uploading transcripts, raw tool inputs/outputs,
private command arguments, credentials or hidden reasoning. References may be
memory slugs, HTTPS URLs, repository-relative paths or commits; do not put local
absolute paths into task records. These private workspace records do not add
private task content to the public activity projection.

## Grok Bot runs beyond the Mac

The installed Mac app reviewed here is Grok Bot 1.3.0 (`com.anysphere.sand`),
matching the [November 24 release](https://x.ai/changelog/bot). Bots execute on a
hosted computer. [Custom connectors](https://docs.x.ai/grok-bot/computer-and-apps)
support remote HTTPS MCP or a command running on that computer. A Mac CLI binding
does not configure it. Private skills are a model-chosen workflow, not an event
subscription to every Bot or routine.

Native approval remains in Grok Bot's own UI. The documented
[prompt deep link](https://docs.x.ai/grok-bot/deep-links) only fills an unsent
message; it does not answer a permission card. Sending another message can close
an outstanding card. See [approvals](https://docs.x.ai/grok-bot/approvals-security-and-privacy).

Enterprise [inference hooks](https://docs.x.ai/grok-bot/inference-hooks) are a
different policy integration: signed prompt/tool-call HTTP frames, a maximum
10-second verdict window, and deny ending the turn. Their Bot-level session ID
is shared across conversations. They do not establish an asynchronous human
approval/resume API and introduce broader conversation-data handling.
Enterprise Action Recording and OpenTelemetry Export can provide sanitized
activity events; see [security](https://docs.x.ai/grok-bot/security). Neither is
the ordinary MCP skill nor a native approval reply channel.

## Proof before enabling remote decisions

Certification uses a deliberately harmless, explicitly authorized native action
from the actual app/mode. Verify the exact request/session/operation binding,
one-time allow and deny behavior, cancellation/timeout and concurrent decisions,
then confirm the native receipt. An Engram queued response is not native
acknowledgement; acknowledgement is not proof that the command ran or job ended.
Unsupported dialogs and expired or changed scopes stay with the native app.
Do not rewrite native inputs, disable native review or use private IPC/database
control as a substitute for a supported interface.
