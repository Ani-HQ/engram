import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type postgres from "postgres";
import { issueToken } from "../gateway/src/auth";
import { currentConnectedProducts } from "../gateway/src/connected-products";
import { oauthActorName } from "../gateway/src/oauth";
import { DEFAULT_POLICIES, normalizeToken } from "../gateway/src/policies";
import { getPublicActivity } from "../gateway/src/showcase";
import { profileSources, type ProfileSource } from "../gateway/src/showcase-sources";
import { recordAction } from "../gateway/src/actions";

// Called only after integration-postgres.ts verifies its disposable DB marker.
export async function checkConnectedProducts(db: postgres.Sql): Promise<number> {
  let checks = 0, serial = 0;
  const equal = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks++; };
  const team = 980, home = 981, foreign = 982;
  const email = "connected-owner@example.test", teammate = "connected-teammate@example.test";
  const now = new Date(), earlier = new Date(now.getTime() - 60_000), future = new Date(now.getTime() + 86_400_000);
  for (const [id, kind] of [[team, "team"], [home, "personal"], [foreign, "team"]] as const) {
    await db`INSERT INTO orgs(id,name,slug,kind,brain_db,data_db,home_dir,policies,provisioning_status)
      VALUES(${id},'Connected product fixture',${`connected-products-${id}`},${kind},${`brain_org_${id}`},${`brain_org_${id}`},${`org-${id}`},${db.json(DEFAULT_POLICIES)},'ready')`;
  }
  const [owner] = await db`INSERT INTO org_members(org_id,email,role) VALUES(${team},${email},'owner') RETURNING id`;
  const [other] = await db`INSERT INTO org_members(org_id,email,role) VALUES(${team},${teammate},'member') RETURNING id`;
  await db`INSERT INTO org_members(org_id,email,role) VALUES(${home},${email},'owner'),(${foreign},${email},'owner')`;
  const token = async (name: string, product?: string, issuer: string | null = email, orgId = team, clientNames: string[] = []) => {
    await issueToken(orgId, name, true, issuer, db, product ? { harness: product, label: "Private credential nickname" } : undefined);
    await db`UPDATE tokens SET client_names=${db.json(clientNames)} WHERE org_id=${orgId} AND name=${name}`;
  };
  const report = async (agent: string, harness: string, recordedAt = now) => {
    await db`INSERT INTO action_events(id,org_id,agent,tool,summary,status,evidence,harness,occurred_at,recorded_at)
      VALUES(${`connected-product-event-${serial++}`},${team},${agent},'files.write','Private action summary','completed','reported',${harness},${recordedAt.toISOString()},${recordedAt.toISOString()})`;
  };
  const read = (sources: ProfileSource[] = [{ orgId: team }]) => currentConnectedProducts(db, sources, now);
  const ids = async (sources?: ProfileSource[]) => (await read(sources)).map(row => row.product).sort();
  const one = (agent: string, membershipId = Number(owner.id)) => [{ orgId: team, membershipId, agents: [agent] }];

  await token("connected-unused", "codex");
  equal(await ids(), ["codex"], "An authorized unused key contributes a product without inventing ledger activity");
  equal(Number((await db`SELECT count(*) AS n FROM action_events WHERE org_id=${team}`)[0].n), 0, "Connection discovery never manufactures task receipts");
  await token("connected-shared", undefined, email, team, ["Cursor", "Hermes Agent", "Private custom client"]);
  equal(await ids(one("connected-shared")), ["cursor", "hermes"], "One current unregistered credential can describe multiple known clients without publishing a custom name");
  await report("connected-shared", "aider", earlier);
  equal(await ids(one("connected-shared")), ["cursor", "hermes"], "Historical reports do not add products when current credential client metadata is available");
  await token("connected-grok-corrected", "grok-bot", email, team, ["Cursor"]);
  equal(await ids(one("connected-grok-corrected")), ["grok-bot"], "Explicit registration wins over a fork's conflicting client name");
  await token("connected-report-fallback");
  await report("connected-report-fallback", "cursor", earlier);
  await report("connected-report-fallback", "grok-bot");
  await report("connected-report-fallback", "private-custom-product", new Date(now.getTime() + 1000));
  equal(await ids(one("connected-report-fallback")), ["grok-bot"], "Only the latest known report refines an unidentified current credential; custom reports cannot erase it");
  await token("connected-unknown", "private-custom-product");
  equal(await read(one("connected-unknown")), [{ product: "other", label: "Agent" }], "An unknown current connection becomes a single closed generic product");
  await token("connected-teammate", "claude-code", teammate);
  await token("connected-unused-devin", "devin", teammate);
  await token("connected-unused-vscode", "vscode", teammate);
  await token("connected-operator", "antigravity", null);
  await token("connected-legacy", "windsurf", null);
  await db`UPDATE tokens SET issuer_kind='legacy' WHERE org_id=${team} AND name='connected-legacy'`;
  await token("connected-revoked", "aider");
  await token("connected-archived", "goose");
  await token("connected-deleted", "amp");
  await token("connected-stale-membership", "devin");
  await token("operator-candidate-smoke-connected-fixture", "aider", null);
  await token("connected-shared", "opencode", email, foreign);
  await token("connected-personal", "claude", email, home);
  await db`UPDATE tokens SET revoked_at=now() WHERE org_id=${team} AND name='connected-revoked'`;
  await db`UPDATE tokens SET issued_by_member_id=${Number(owner.id) + 1000000} WHERE org_id=${team} AND name='connected-stale-membership'`;
  for (const [name, action] of [["connected-archived", "archived"], ["connected-deleted", "deleted"]] as const) {
    const [row] = await db`SELECT id FROM tokens WHERE org_id=${team} AND name=${name}`;
    await db`INSERT INTO connection_lifecycle(org_id,connection_id,kind,token_id,archived_at,deleted_at)
      VALUES(${team},${`token:${row.id}`},'token',${row.id},${action === "archived" ? now.toISOString() : null},${action === "deleted" ? now.toISOString() : null})`;
    equal(await ids(one(name)), [], `${action} lifecycle state excludes even an otherwise unrevoked key`);
  }

  const client = async (id: string, name: string, redirects = ["https://private-callback.example/secret"]) => {
    await db`INSERT INTO oauth_clients(client_id,client_name,redirect_uris) VALUES(${id},${name},${db.json(redirects)})`;
  };
  const grant = async (clientId: string, membership: number | null = Number(owner.id), expiresAt = future, revoked = false, who = email) => {
    await db`INSERT INTO oauth_refresh_tokens(sha256_hash,org_id,client_id,email,membership_id,scope,created_at,expires_at,revoked_at)
      VALUES(${`connected-fixture-hash-${serial++}`},${team},${clientId},${who},${membership},'memory:read',${earlier.toISOString()},${expiresAt.toISOString()},${revoked ? now.toISOString() : null})`;
    return oauthActorName({ sub: who, client_id: clientId });
  };
  await client("connected-grok-oauth", "Cursor", ["https://grok.com/callback"]);
  const grokOauth = await grant("connected-grok-oauth");
  await report(grokOauth, "grok-bot", earlier);
  await report(grokOauth, "cursor");
  equal(await ids(one(grokOauth)), ["grok-bot"], "Hosted Grok constrains report refinement even when the registered client and latest report say Cursor");
  await client("connected-live-duplicate", "Codex");
  const duplicate = await grant("connected-live-duplicate");
  await grant("connected-live-duplicate", Number(owner.id), future, true);
  equal(await ids(one(duplicate)), ["codex"], "A revoked duplicate does not hide another still-current OAuth grant");
  for (const [id, name, binding, expiry, revoked] of [
    ["connected-expired-oauth", "Aider", Number(owner.id), earlier, false],
    ["connected-revoked-oauth", "Goose", Number(owner.id), future, true],
    ["connected-unbound-oauth", "Amp", null, future, false],
    ["connected-stale-oauth", "Devin", Number(owner.id) + 1000000, future, false],
  ] as const) {
    await client(id, name); const agent = await grant(id, binding, expiry, revoked);
    equal(await ids(one(agent)), [], `${id} cannot claim a currently connected product`);
  }
  await client("connected-teammate-oauth", "OpenClaw");
  await grant("connected-teammate-oauth", Number(other.id), future, false, teammate);
  await client("connected-private-oauth", "Private OAuth client");
  await grant("connected-private-oauth");
  equal(await ids(), ["antigravity", "claude-code", "codex", "cursor", "devin", "grok-bot", "hermes", "openclaw", "other", "vscode", "windsurf"], "Team inventory includes all eligible team connections and excludes retired, foreign and stale-member credentials");

  const selected = () => profileSources(db, home, "personal", [team], email);
  equal(await ids(await selected()), ["claude", "codex", "cursor", "grok-bot", "hermes", "other"], "Personal overlap includes only exact current-owner credentials from the selected team");
  equal(await ids([{ orgId: team, membershipId: Number(owner.id), agents: ["connected-teammate", oauthActorName({ sub: teammate, client_id: "connected-teammate-oauth" })] }]), [], "Actor-name allowlists cannot substitute for exact credential ownership");
  equal(await ids(await profileSources(db, home, "personal", [foreign], "not-an-owner@example.test")), ["claude"], "A stored team selection grants no access without the personal owner's current membership");

  await db`INSERT INTO action_profiles(org_id,slug,display_name,bio,published,show_activity,show_tokens)
    VALUES(${team},'connected-products-public','Product fixture','Public fixture',true,false,false)`;
  const before = await getPublicActivity("connected-products-public", db, now);
  equal(before?.connectedProducts, await read(), "The actual public snapshot uses current connection scope rather than historical actors");
  equal(before?.connectedProducts.filter(row => ["devin", "vscode"].includes(row.product)), [{ product: "devin", label: "Devin" }, { product: "vscode", label: "Visual Studio Code" }], "Unused registered Devin and VS Code credentials retain their fixed public product labels");
  equal(Number((await db`SELECT count(*) AS n FROM action_events WHERE org_id=${team} AND agent IN ('connected-unused-devin','connected-unused-vscode')`)[0].n), 0, "Known product logos do not depend on manufacturing activity for unused keys");
  const serialized = JSON.stringify(before?.connectedProducts);
  equal([email, teammate, "Private", "secret", "connected-fixture-hash", "private-custom-product"].some(text => serialized.includes(text)), false, "Public product rows never contain credential names, emails, callback URLs, hashes or private labels");
  equal(before?.connectedProducts.every(row => Object.keys(row).sort().join(",") === "label,product"), true, "Public rows contain only the closed product and label fields");
  await db`UPDATE tokens SET revoked_at=now() WHERE org_id=${team} AND name='connected-shared'`;
  const after = await getPublicActivity("connected-products-public", db, now);
  equal(after?.connectedProducts.some(row => ["cursor", "hermes"].includes(row.product)), false, "Revoking a shared key removes its products from the next public read");
  equal(after?.stats.totalActions, before?.stats.totalActions, "Revocation does not rewrite historical activity counts");

  await db`INSERT INTO connection_lifecycle(org_id,connection_id,kind,email,client_id,archived_at)
    VALUES(${team},'oauth:fixture-archive','oauth',${email},'connected-grok-oauth',${now.toISOString()})`;
  equal(await ids(one(grokOauth)), [], "Archived OAuth identity excludes every live refresh credential");
  await db`UPDATE connection_lifecycle SET archived_at=NULL WHERE org_id=${team} AND client_id='connected-grok-oauth'`;
  await db`UPDATE oauth_refresh_tokens SET revoked_at=now() WHERE org_id=${team} AND client_id='connected-grok-oauth'`;
  equal(await ids(one(grokOauth)), [], "Clearing archive metadata does not restore revoked OAuth authorization");

  await db`DELETE FROM org_members WHERE id=${owner.id}`;
  await db`INSERT INTO org_members(org_id,email,role) VALUES(${team},${email},'owner')`;
  equal(await ids(await selected()), ["claude"], "Rejoining with the same email cannot revive keys or grants bound to a previous membership ID");
  await token("connected-rejoined", "goose");
  equal(await ids(await selected()), ["claude", "goose"], "A new explicitly issued credential belongs to the rejoined membership");
  const sharedActor = normalizeToken({ name: "connected-generic-runtime", orgId: foreign, source: { harness: "other", label: null, kind: "registered" } });
  const { action } = await recordAction(sharedActor, { tool: "agent.task", summary: "Explicit fixture task report", harness: "open-claw", eventId: "connected-generic-runtime-report" }, db);
  equal([action.agent, action.harness, action.sourceKind], [sharedActor.name, "open-claw", "reported"], "A shared generic registration keeps the actual known runtime report without changing authenticated identity");
  equal((await db`SELECT org_id,harness,source_kind FROM action_events WHERE id=${action.id}`)[0], { org_id: foreign, harness: "open-claw", source_kind: "reported" }, "The actual persisted report retains tenant ownership, original identifier and reported source provenance");
  const legacyReport = { tool: "agent.task", summary: "Legacy alias fixture", harness: "hermes-agent", eventId: "connected-legacy-alias-retry" };
  const legacyFingerprint = createHash("sha256").update(JSON.stringify({ tool: legacyReport.tool, summary: legacyReport.summary, resource: null, status: "completed", runId: null, detail: null, actionKey: null, occurredAt: null, harness: legacyReport.harness })).digest("hex");
  const legacyId = "19c77820-0a12-4bcd-9359-d827575c0764";
  await db`INSERT INTO action_events(id,org_id,agent,tool,summary,status,evidence,harness,source_kind,event_id,payload_fingerprint,occurred_at,recorded_at)
    VALUES(${legacyId},${foreign},${sharedActor.name},${legacyReport.tool},${legacyReport.summary},'completed','reported','other','registered',${legacyReport.eventId},${legacyFingerprint},${earlier.toISOString()},${earlier.toISOString()})`;
  const replay = await recordAction(sharedActor, legacyReport, db);
  equal([replay.action.id, replay.action.harness, replay.action.sourceKind, replay.action.recordedAt], [legacyId, "other", "registered", earlier.toISOString()], "An identical predeployment alias retry returns its immutable original receipt and provenance");
  equal(Number((await db`SELECT count(*) AS n FROM action_events WHERE org_id=${foreign} AND agent=${sharedActor.name} AND event_id=${legacyReport.eventId}`)[0].n), 1, "A legacy alias retry never inserts a duplicate event");
  return checks;
}
