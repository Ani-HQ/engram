# Engram for Claude Chat and Cowork

Use shared project memory and make actual work visible in Engram's Jobs and
Attention views. This plugin supplies a remote MCP connector and a portable
workflow. Claude chooses when to follow that workflow; it is not a background
monitor of your conversations.

## Connect

1. In Claude, open Customize > Plugins > Add > Upload plugin and select the
   reviewed ZIP package.
2. Open the plugin's Connectors tab. Add or connect Engram, sign in through the
   browser flow, and review the workspace and tool permissions.
3. Start a new Chat or Cowork conversation and select
   `/engram-desktop:engram-memory`, or ask Claude to use the Engram workflow.
4. Give Claude a real task. Check the success receipts and the resulting job in
   the intended Engram workspace. Keep connection setup separate from starting
   work.

The connector has a fixed public HTTPS URL. Authentication happens through the
connector's OAuth flow. This package contains no credentials, local programs,
approval hooks, or per-user secret defaults. Do not paste credentials or pairing
codes into a conversation or edit them into the plugin.

## What appears in Engram

- Observed Engram tool calls, when the connector is used.
- Agent-reported jobs and meaningful progress, backed by successful tool
  receipts.
- Reported questions and blockers saved with a task checkpoint. Ask and answer
  those in the current conversation too; Engram does not deliver replies into
  this session.

Do not publish prompts, transcripts, file contents, hidden reasoning, or secrets
as job summaries. A completed turn or successful memory call does not mean the
task is complete. The skill preserves that distinction.

## Permission requests

This plugin does not control Claude's native permission dialogs. Chat ignores
plugin hooks. Cowork supports plugin hooks, but Engram has not yet verified a
secure pairing and credential-storage boundary on the actual Cowork hook host.
Until that boundary and a real native permission callback are verified, approve
or decline those requests in Claude. A reported blocker is not a native approval.

Local sessions in Claude's Code tab use Claude Code's shared MCP and hook
configuration. They have a separate native approval setup. If that setup already
owns the job reports, reuse its task binding and avoid duplicate reports from
this skill. Installing this account plugin can also make it available in Code;
it does not activate or replace Code approval hooks.

Remove the plugin or disconnect its connector from Customize when you no longer
want it available. Disconnecting does not reverse a tool action already run.

[Privacy and data](https://engram.ani.computer/privacy) ·
[Support](https://engram.ani.computer/support)
