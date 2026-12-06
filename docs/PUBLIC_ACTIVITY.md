# Public live activity

Owners publish a workspace's public activity profile from **Public profile** in the app. A visitor can open the profile link without an account. A website can use the same published data through JSON or a live server-sent event stream. All three require publication; there is no public access token to leak or embed in a website.

## Team and personal profiles

Each workspace has its own public address and independent publication settings.
The public `profile.kind` is `team` or `personal`. A team profile includes the
whole team's workspace activity. A personal profile starts with its personal
workspace; its owner can explicitly select up to 16 current teams through the
private settings field `sourceTeams`. Only that owner's attributable token,
OAuth and observed Engram activity from selected teams is added. The same work
can appear in both profiles. Unassigned legacy/operator credentials are never
assumed to belong to a person.

Settings expose `scope: { kind, teams: [{ id, name, slug }] }` for the signed-in
owner's available selections. Source team IDs and ownership emails do not enter
public JSON or SSE. Membership and credential-issuing membership IDs are checked
on every public read and rechecked after aggregation. Removal retires the team
contributions; rejoining does not reattribute old credentials. These source
bindings also retire cached stream hubs, preventing a new viewer from receiving
the prior membership's cached snapshot. The additive schema marker is
`showcase_scope_version = 2026112801`; existing profiles keep empty selections.

| Route | Use |
| --- | --- |
| `GET /u/:slug` | Shareable profile page with live counts and an optional redacted activity stream. |
| `GET /api/public/activity/:slug` | One current public snapshot, with CORS. |
| `GET /api/public/activity/:slug/stream` | Live snapshots over SSE, with CORS. |
| `GET /api/public/activity/:slug/card.svg` | Scalable image snapshot for websites. |
| `GET /api/public/activity/:slug/card.png` | Social preview image snapshot. |
| `GET /api/public/activity/:slug/photo.png?v=:digest` | Current published profile photo as a normalized PNG. |

The app provides copy buttons for the public link, JSON URL, live API URL, a JavaScript website embed, and an image embed. Images are snapshots; the stream and profile page update automatically. External websites must allow the Engram host in their Content Security Policy `connect-src` to use the live API.

## Stream contract

The response uses `Content-Type: text/event-stream`. Each connection starts with a full `snapshot` event and a five-second retry hint:

```text
retry: 5000

event: snapshot
data: {"profile":{...},"stats":{...},"daily":[...],"tools":[...],"connectedProducts":[...],"updatedAt":"...","live":{...},"activity":{"enabled":false,"events":[]}}

```

Each snapshot has the same schema as the JSON endpoint. The `live` object contains:

```json
{
  "workingAgents": 2,
  "recentlyActiveAgents": 3,
  "completedAgents": 5,
  "failedAgents": 1,
  "workingActions": 2,
  "staleActions": 1,
  "lastActivityAt": "2026-10-22T10:00:00.000Z",
  "checkedAt": "2026-10-22T10:00:05.000Z",
  "freshnessSeconds": 900,
  "workingUntil": "2026-10-22T10:14:00.000Z",
  "workingProducts": [{ "product": "codex", "label": "Codex", "agents": 2 }]
}
```

- Working counts require the latest logical action to be running, with a report received by the server in the last 15 minutes. This is reported activity, not proof that an external process is online.
- `workingProducts` groups only these fresh running identities by their latest
  known product, independently of the optional activity stream. Unknown products
  remain generic. `workingUntil` is the earliest included receipt's 15-minute
  deadline, or `null` when unavailable; clients must stop claiming the aggregate
  is current at that boundary and revalidate it. The profile header shows the
  working count once; the token hero does not repeat it.
- Recently active counts identities that reported activity or called an observed Engram tool in that receipt window, regardless of the result.
- Completed/failed agent counts are all-time distinct reporting identities with a terminal action of that result. They can overlap with working/recent identities and with each other.
- Stale actions are still recorded as running but have no recent report. They are excluded from working now. A new running heartbeat with a fresh `eventId` refreshes them; retrying the same report does not.
- `stats` and category/day totals use each logical action's latest state. A keyed running action followed by its completion counts once. Historical reports without an `actionKey` remain individual events.

- `stats.completedTasks` counts logical `agent.task` reports whose latest state is `completed`. Like other stats, a running report later completed counts once.
- The all-time agent crew counts each reporting identity once under its latest
  explicit known product, ordered by server receipt time and then occurrence
  time. A corrected product label takes effect immediately; historical source
  snapshots are never rewritten. Later missing, generic (`other`) or custom
  source labels do not erase the last known product, including when a terminal
  lifecycle report omits its earlier explicit source. Identities without a known
  source stay generic. All logical actions for the identity remain in its crew
  count. Product labels are display metadata, not verification of an app or
  model. Historical token totals keep the product recorded with each session.

### Connected product strip

`connectedProducts` is an additive array of `{ product, label }` objects using
the fixed public product vocabulary. It lists products associated with currently
authorized, unarchived connections in the profile's resolved scope, including
connections that have not reported activity. Revoked, expired, deleted and
membership-invalid connections are excluded. A personal profile's selected-team
connections require the owner's exact current issuing membership; team-owned
operator and legacy connections are not attributed to a person.

Registered token sources take precedence. Otherwise exact declared client names
identify product associations; the latest known report is only a fallback for
an unidentified token. Hosted OAuth providers constrain reported refinements to
their own product family. Generic connections remain generic. Hermes/OpenClaw
aliases normalize to their canonical product keys. Client names and report
sources are display hints, not verified runtime identities.
Stored source identifiers and event fingerprints keep their original format;
alias normalization happens in projections and display, preserving old retries.

The token hero uses this field for its **Connected agents** logo strip, separate
from the historical agent crew and fresh working reports. Logos get a random
order once per rendered card, retain that order during live updates, and never
animate to imply work. The owner’s token visibility setting also hides this hero.
No credential names, actor identifiers, membership IDs, custom labels, project
names or private task contents enter this field. No inventory means no strip;
older clients can ignore the additive field.

### Token counters

Snapshots include a `tokens` object:

```json
{
  "enabled": true,
  "total": 1284000000,
  "input": 2100000, "output": 900000, "cacheRead": 1270000000, "cacheWrite": 11000000,
  "today": 5400000,
  "lastHour": 320000,
  "lastTwoHours": 360000, "todayComplete": true,
  "windowStartedAt": "2026-11-28T00:00:00.000Z",
  "daily": [{ "date": "2026-08-25", "count": 0 }, "... 84 UTC days, the same range as daily ..."],
  "agents": [{ "product": "claude-code", "label": "Claude Code", "tokens": 1100000000 }, { "product": "codex", "label": "Codex", "tokens": 184000000 }],
  "updatedAt": "2026-11-16T10:19:00.000Z",
  "source": "local-session-logs",
  "history": {
    "available": true,
    "today": 3200000,
    "datedTokens": 1200000000, "undatedTokens": 84000000,
    "daily": [{ "date": "2026-11-16", "count": 3200000 }],
    "firstDay": "2026-08-01", "lastDay": "2026-11-16",
    "updatedAt": "2026-11-16T10:19:00.000Z",
    "source": "local-session-logs"
  }
}
```

These numbers are reported from agents' local session logs or account usage exports via the Engram connector; they are not a provider bill. The connector extracts token **counts only** and posts cumulative totals and available UTC usage dates; prompts, outputs and file content are not included in usage reports. The legacy `POST /api/usage` receipt path remains available.

- `total` is `input + output + cacheRead + cacheWrite`, all time, across authorized profile sources. The same runtime/session uploaded by multiple credentials or selected workspaces counts once, using per-counter maxima. An existing lifetime counter remains a floor while original dates are recovered. Cache reads usually dominate for coding agents.
- `today` counts growth reported in the current UTC day. `lastTwoHours` counts receipts in the exact preceding two hours, inclusive at the lower boundary. It is `null` until the receipt ledger covers that whole interval; an incomplete interval must not render as zero. `windowStartedAt` is the receipt-ledger cutover time. For a personal profile including attributed team activity, `todayComplete` is false until that ledger covers the UTC day. The older `lastHour` field remains the sum of current and previous UTC hour buckets for compatibility and must not be labeled as an exact duration.
- Usage is bucketed by the hour the server **received** growth, not the hour the agent used the tokens. A connector installed mid-session reports that session's earlier tokens in its first hour.
- `agents` groups totals by known agent product key; anything else is grouped as `other` (label "Agent"). Session identifiers, model names and credential names are never public.
- `updatedAt` is the latest time any session's totals grew. Zero reports today do not prove zero provider use; display the report time so a quiet connector is distinguishable from current reporting.
- `history` uses original UTC usage dates retained in local logs. Its `today` and 84-day `daily` series are separate from the legacy receipt-time fields above. `available: false` means no trustworthy dated rows were recovered; it is not measured zero use. `datedTokens` counts all recovered original days, including days outside the chart; `undatedTokens` preserves the unmatched lifetime floor. Missing dates are never inferred from upload time, file modification time or a conversation start. `firstDay`, `lastDay` and `updatedAt` describe dated coverage. The current day can still be incomplete while a collector is catching up or some native logs are unavailable.
- The owner's **Show token usage** switch (`showTokens`, default on, including for existing profiles) hides them. Hidden counters return `enabled: false`, zeros, empty arrays and `updatedAt: null`, and the public snapshot does not read usage rows at all. The owner's private settings preview still computes the numbers with `enabled: false`, showing what would be published. Toggling changes the publication revision, so open streams pick up the change on the next refresh.
- The page and share card add a compact total (for example "1.2B tokens · 3,400 actions · 12 agents") only when counters are enabled and non-zero. Compact numbers truncate rather than round up.

The existing five-second stream poll delivers new totals within about five seconds. The built-in page animates from the previous real value to the new real value and never extrapolates between updates.

#### Ingest contract

`POST /api/usage` takes a bearer credential (no cookies, no console header) and a JSON body of at most 2 KB:

```json
{ "harness": "claude-code", "session": "<64 lowercase hex>", "model": "claude-opus-5-5",
  "input": 123, "output": 45, "cacheRead": 6789, "cacheWrite": 10, "occurredAt": "2026-11-16T10:00:00.000Z" }
```

Unknown fields are rejected. `session` is a SHA-256 of the runtime and its session id, computed by the connector. Counts are non-negative safe integers up to 10^12 and cumulative for the session. `model` and `occurredAt` are optional; `occurredAt` is informational and may not be more than a day ahead. The agent identity is the authenticated credential, never a body field, and `harness` is kept only if it is a known product key (otherwise `other`). A session keeps the harness it was first reported with.

The server locks the session row, takes the per-column growth over the stored maximum, stores the maximum, and adds the growth to the current UTC hour bucket and a timestamped, agent-attributed receipt, all in one transaction. Retries and out-of-order reports therefore add nothing. A single report whose total growth exceeds 50,000,000,000 tokens is rejected. A credential can start at most 240 new sessions per hour; known sessions can always report.

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | `{"ok":true}` | Stored (or nothing new to add). |
| 400 | `{"ok":false,"error":"invalid_usage"}` | Malformed, oversized, or over the per-report cap. Do not retry. |
| 401 | `{"ok":false,"error":"unauthorized"}` | Missing or invalid credential. |
| 403 | `{"ok":false,"error":"forbidden"}` or `"subscription_required"` | Read-only credential, agent writes disabled by policy, OAuth sign-in without write scope, or a workspace that cannot add content (for example an ended trial). Same rule as `record_action`. |
| 429 / 503 | `{"ok":false,...}` with `Retry-After` | Retry later. |

Storage is additive: `token_usage_sessions`, `token_usage_hourly`, and `action_profiles.show_tokens` (non-null, default `true`), with a separate `token_usage_version` readiness marker of `2026111601`. Exact windows add `token_usage_receipts`, `token_usage_windows`, and the independent `token_usage_window_version` marker `2026112801`. Historical hourly data is preserved and never backfilled with invented receipt times or member attribution. All predecessor markers are unchanged, so older runtime revisions still cold-start after the migration. Apply the provisioner migration before starting runtime instances that require the new marker.

#### Original-date history ingest

`GET /api/usage/history` verifies the bearer credential's receiving workspace and returns exactly `{"workspaceId":123,"source":"local-session-logs"}`. It accepts no cookie authentication and reads no usage counters. The local collector verifies and pins this identity before uploading counts.

`POST /api/usage/history` uses the same workspace, write-policy, OAuth and hosted billing checks as the existing usage endpoint. Its maximum body is 32 KiB:

```json
{
  "harness": "claude-code", "session": "<64 lowercase hex, preserving the v1 identity>",
  "totals": { "input": 123, "output": 45, "cacheRead": 6789, "cacheWrite": 10 },
  "days": [{ "date": "2026-11-16", "input": 100, "output": 40, "cacheRead": 6000, "cacheWrite": 10 }]
}
```

The shape is closed: no agent names, model names, native IDs, paths or transcript text. The harness must be a known product key. Counters are non-negative safe integers up to 10^12 each; positive lifetime growth across all four counters is limited to 50,000,000,000 tokens per report, matching v1. Re-sending or dating an already stored larger lifetime floor adds no growth. A credential may introduce 1,024 sessions per hour, allowing a bounded first historical backfill.

Each request carries at most 128 unique real UTC dates, up to the current UTC day. `days: []` preserves trustworthy undated usage without inventing coverage. Large histories send multiple batches with the same cumulative lifetime totals. Each batch and the accumulated per-counter day maxima must fit the session's lifetime floor. Invalid growth or an invalid accumulated envelope rolls the entire transaction back.

The writer locks and monotonically updates the existing v1 session row, then upserts original-day maxima in `token_usage_history_daily`. It never writes receipt, hourly or coverage-window deltas. Concurrent v1 and history deliveries share that row lock; a later v1 hook reports only growth beyond the retained floor. Public reads apply each source's member/credential authorization before taking runtime/session/day maxima across credentials and selected workspaces. Hashes and format details stay private.

The optional count collector also accepts measured Cursor desktop parent-turn
hooks, Hermes native cumulative session counters and OpenClaw's native Gateway
usage response. Cursor's two turn-end hooks share one hashed turn identity;
same-receiver project routes are joined before taking the maximum against any
imported account/day export. Hermes aggregate counters have no request dates
and remain undated. OpenClaw uses its retained UTC daily buckets and a separate
private installation identity on each computer. None of these sources turns
an MCP connection, quota, context-window estimate or cost estimate into measured
token usage. See the [collector coverage](../shim/README.md#token-usage-and-historical-dates).

This adds the independent `token_usage_history_version` readiness marker `2026120601`. Earlier schema markers and `/api/usage` behavior remain unchanged. Older runtimes can start after this additive migration, but their old public reader still sums credential rows: canonical cross-credential/source deduplication requires the new reader. Keeping existing credential bindings and v1 session hashes avoids duplicating previously recorded lifetime counters during activation.

Claude main and child transcripts sharing one native parent session use that existing parent v1 hash. Hashed provider message IDs union their records across files and copies, so child counts do not become additional lifetime floors above an already inclusive parent counter. Existing floors may contain unrecoverable earlier usage or legacy transcript-rotation accounting. Backfill does not guess old aliases or claim to repair those floors; unmatched amounts remain explicitly undated.

History replies use the same status meanings as v1, with `invalid_usage_history` for invalid bodies or growth; retryable 429/503 replies carry `Retry-After`.

The profile's chosen name/bio is public. Counts refer to authenticated reporting identities, which need not correspond one-to-one to a physical agent process. Raw tool identifiers, private agent aliases, task summaries, resources, details, run IDs, action/event keys, and transcripts are excluded.

### Owner-written layout and highlights

The profile projection includes `layout` (`"studio"` or `"field-notes"`) and `highlights`, an array of up to three records. An owner writes and approves these public records in Public profile; they are not generated from private memory or task activity. Each record contains a trimmed `title` (1–80 characters), `body` (0–600 characters), and an optional `url` (empty or up to 2,048 characters, absolute HTTP/HTTPS without credentials or control characters). Unknown nested keys are rejected. Render titles and bodies as text, and use the validated URL only as a link destination.

Older records default to `layout: "studio"` and `highlights: []`. Legacy clients that omit these new fields on update preserve the saved values; an explicit empty array clears highlights. The owner settings response, public JSON and public SSE snapshots use the same normalized fields. Invalid stored highlight records are excluded rather than projected. Changing these fields changes the publication revision; unpublishing still removes all public endpoints.

### Owner-uploaded profile photo

Owner settings accept optional `photo`: a prepared `data:image/png;base64,...`
string or `null`. Omission preserves the saved image; `null` removes it. The
console omits unchanged photos when saving other fields so an old form does
not overwrite a photo changed in another tab. The authenticated settings
response includes the saved normalized photo for editing. The browser accepts
JPG, PNG or WebP input up to 5 MB and prepares a 256 × 256 PNG; the server
validates that square PNG, bounds it to 512 KiB, and re-encodes its pixels
without source metadata before storage.

Public JSON and SSE instead expose `profile.photoUrl`, either `null` or the
relative URL `/api/public/activity/:slug/photo.png?v=:digest`, where the digest
is the normalized image's 64-character SHA-256 hex value. They contain no image
bytes. The image endpoint supports GET and HEAD, uses `Cache-Control: no-store`
and `X-Content-Type-Options: nosniff`, and checks the current published profile
and digest before and after reading bytes. Missing, private, removed, replaced,
or renamed image URLs return 404. Already downloaded public images cannot be
recalled.

The additive migration adds nullable `photo_png` and `photo_digest` columns to
`action_profiles`, constrained to a complete bounded image/digest pair, and an
exact `profile_photo_version` readiness marker of `2026102602`. Existing rows
retain no photo and use the shared local avatar. Apply the separate provisioner
before starting photo-enabled runtime instances; all existing readiness markers
remain unchanged. Repeated migration preserves saved images and publication.

### Optional redacted activity

An owner can enable **Share a redacted activity stream** in Public profile. `showActivity` defaults to `false`, including for existing published profiles. The owner can inspect the private preview before saving. JSON and SSE follow the same saved setting; turning it off retires the old publication binding and subsequent snapshots return `activity: { enabled: false, events: [] }`.

When enabled, `activity.events` contains at most 20 latest logical actions, newest receipt first:

```json
{
  "id": "opaque-public-id",
  "agent": { "product": "codex", "label": "Codex" },
  "service": "github",
  "action": "Reviewing a pull request",
  "description": "The operation is shown without private resource names or contents.",
  "status": "running",
  "evidence": "reported",
  "updatedAt": "2026-10-25T10:00:00.000Z"
}
```

Agent products and services come from fixed allowlists; unknown products are labeled Agent. Exact memory-page reads can name a coarse context kind from six literal path prefixes (projects, decisions, notes, meetings, people and companies), for example “Read project context”. Unknown or malformed paths stay generic. The path and page name never enter the public projection. Action descriptions are fixed templates derived from operation types. They never reuse or redact a private task's free text. Repository owners/names, document titles, URL paths/query strings, memory queries, personal aliases, and custom source labels are omitted. Public identifiers are keyed projections scoped to the profile, not private action IDs. A running action without a receipt in the last 15 minutes becomes `stale`; it does not claim the agent is still working. `observed` identifies Engram operations, while external work remains `reported`.

The private owner-settings response can include these same safe events for a prospective preview before opt-in. That authenticated preview is never evidence that the events are already public. Social image cards retain aggregate counts.

Upgrades retain `action_profiles.show_activity` with its `false` default and add `layout` (non-null text, default `studio`) plus `highlights` (non-null JSONB, default `[]`). Database constraints bound the supported layouts and array size. The existing `showcase_version` readiness marker remains exactly `2026102501`; a separate `profile_presentation_version` marker records `2026102502`. All predecessor readiness markers remain unchanged, so existing runtime revisions can cold-start after migration and serve a traffic rollback. The new runtime requires both exact marker values and rejects absent or mismatched presentation readiness. Apply the normal provisioner migration before rolling out new runtime instances. The additive migration preserves existing publication choices and sharing scope and can run repeatedly; a traffic rollback does not remove the new columns or stored owner content.

Use the existing provisioner delivery path (`bun gateway/src/jobs/provision.ts`, with the restricted runtime/provisioner identities described in [ORGS.md](ORGS.md)), or the release staging workflow that runs that job. Do not give the public runtime migration credentials. The guarded `test/integration-postgres.ts` scenario verifies an old published row across the additive upgrade, repeats the migration, checks unchanged predecessor markers plus separate presentation readiness, preserves owner text/publication choice, and exercises storage constraints and legacy updates. It requires the documented disposable local PostgreSQL cluster; the in-memory demo does not need that migration and mirrors validation and field-preservation behavior.

## Use it on a website

Replace the host and slug with the URLs copied from Engram:

```html
<div id="engram-activity" aria-live="polite">Connecting…</div>
<script>
(() => {
  const target = document.getElementById("engram-activity");
  let feed, retry;
  function stop() {
    clearTimeout(retry);
    feed?.close();
    feed = null;
  }
  function connect() {
    stop();
    const current = feed = new EventSource("https://YOUR_HOST/api/public/activity/YOUR_SLUG/stream");
    current.addEventListener("snapshot", event => {
      if (feed !== current) return;
      const { live, stats } = JSON.parse(event.data);
      const count = live.workingAgents;
      target.textContent = count + (count === 1 ? " agent working · " : " agents working · ")
        + stats.completedActions + " actions completed";
    });
    current.addEventListener("error", () => {
      if (feed !== current) return;
      target.textContent = current.readyState === 2
        ? "Live activity unavailable" : "Reconnecting…";
    });
    current.addEventListener("closed", event => {
      if (feed !== current) return;
      stop();
      target.textContent = "Live activity unavailable";
      if (JSON.parse(event.data).reason === "unavailable") retry = setTimeout(connect, 5000);
    });
  }
  window.addEventListener("pagehide", stop);
  window.addEventListener("pageshow", event => { if (event.persisted) connect(); });
  connect();
})();
</script>
```

`snapshot` is a complete current view, not a raw event log or replay cursor. Reconnecting always starts from current state. A website should close its connection when its widget is removed. The built-in profile pauses hidden pages, reconnects when visible, distinguishes connection states, and updates the stream and counts without resetting keyboard focus in the chart. A transient server failure clears its old public view and retries; returning through browser history fetches a fresh public snapshot.

## Publication, retries, and resource limits

### Coding activity from local logs

`coding` is a separate count-only series from supported Claude Code and Codex
session logs. It is never added to `stats.totalActions`, `daily` or `tools`:
those retain their Engram-call and explicit-agent-report meaning. A profile with
received native counts leads with the Coding chart and permits switching to
Engram and enabled Tokens. Missing reports show `available: false`, not evidence
of zero coding work.

The projection contains `available`, `total`, `edits`, `commands`, `reads`,
`searches`, an 84-day UTC `daily` series, closed-product `agents` totals,
`firstDay`, `lastDay`, `updatedAt`, `partial`, and
`source: "local-session-logs"`. Counts describe logged calls/attempts, not lines
written, files changed, hours worked or independently verified success.
Retained historical dates are preserved; backfill never places old activity on
today's receipt date. Missing/deleted logs cannot contribute counts.

The connector posts cumulative session/day counters to the bearer-only
`POST /api/coding-activity` route. Requests are limited to 32 KiB and 128 unique
UTC days, with a closed harness (`claude-code` or `codex`), a 64-hex session
hash, a fixed format (`tool-calls` or `native-items`) and `days` rows containing
only `date`, `edits`, `commands`, `reads` and `searches`. Old dates are accepted;
invalid/future dates, unknown fields and malformed counts are rejected. Current
write authority, workspace policies and hosted write entitlement apply before
the body is read. New-session admission is bounded per credential; known-session
retries remain available.

Ingestion stores per-column maxima. Public aggregation applies each source's
current workspace/member scope before deduplicating the same session/day across
credentials and selected workspaces. On a day with overlapping Codex formats,
native items take precedence; earlier direct-call-only days remain intact.
Such overlaps set `partial: true` because exact correspondence between formats
cannot be proven. Session hashes, format identifiers and private agent names
never enter the public projection. Existing profile publication and source-team
membership checks continue to govern all public access.

The local CLI supports
`engram-mcp coding-activity backfill --dry-run` for a read-only aggregate preview
and `engram-mcp coding-activity backfill` for resumable upload through existing
bindings. Runtime and project filters restrict the selected history. Live
natural tool/stop hooks use the same local deduplication state. The package and
server must both include this feature before live tracking/backfill can upload.

On macOS, `engram-mcp coding-activity collector install` opts into an independent
local count collector. A user LaunchAgent runs the same incremental backfill
every 60 seconds and at login using a private content-hashed runtime snapshot.
This also covers supported Codex cloud-orchestrated records mirrored locally,
where command hooks do not run. The collector uses the same workspace checks
and global collection lock as manual backfill and hooks. It sends changed count
metadata and does not create working-state or task lifecycle reports. Native
hook trust and unrelated LaunchAgents remain unchanged. `collector status`
reports managed service state; `collector uninstall` unloads and removes it.

New requests to unpublished/missing profiles return 404. Open streams recheck publication while refreshing and send `event: closed` with a generic reason when publication changes or access becomes unavailable, then close. Clients must close their `EventSource` after that event and remove the old view. Existing streams normally observe publication changes on the next five-second check. In-flight or already downloaded public data cannot be recalled. A profile edit can also retire an old stream; retrying reloads the current public profile.

The service shares one five-second aggregate poll per published profile per process, sends comment heartbeats every 15 seconds, and rotates connections after 90 seconds for normal browser reconnection. It bounds active streams and buffers (128 per process, 32 per profile, 32 KiB per subscriber) and releases resources on abort, cancellation, or a slow subscriber. At most four source loads run at once per process; a timed-out load retains its slot until the underlying work settles, preventing retries from stacking abandoned queries. Saturation returns 503 with `Retry-After: 5`. Database failures stop delivery instead of serving cached data as currently public. Public streams use no-store/no-transform responses; reverse proxies must not buffer them.

Standard references: [WHATWG server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html) and [MDN EventSource usage](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events).
