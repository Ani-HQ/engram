import assert from "node:assert/strict";
import type postgres from "postgres";
import { authenticateStoredSecret, issueToken } from "../gateway/src/auth";
import { recordAction } from "../gateway/src/actions";
import { oauthActorName } from "../gateway/src/oauth";
import { DEFAULT_POLICIES, normalizeToken } from "../gateway/src/policies";
import { getPublicActivity, getShowcaseSettings, handlePublicShowcase, updateShowcaseSettings } from "../gateway/src/showcase";
import { parseTokenUsage, recordTokenUsage } from "../gateway/src/token-usage";

// Called only from the disposable PostgreSQL integration sandbox.
export async function checkProfileSources(db: postgres.Sql): Promise<number> {
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks++; };
  const mine = "profile-owner@example.test", other = "profile-teammate@example.test";
  for (const id of [1201, 1202, 1203]) await db`INSERT INTO orgs(id,name,slug,kind,brain_db,data_db,home_dir,policies,provisioning_status)
    VALUES(${id},${`Profile fixture ${id}`},${`profiles-${id}`},${id === 1201 ? "personal" : "team"},${`brain_org_${id}`},${`brain_org_${id}`},${`org-${id}`},${db.json(DEFAULT_POLICIES)},'ready')`;
  await db`INSERT INTO org_members (org_id,email,role) VALUES (1201,${mine},'owner'),(1202,${mine},'owner'),(1202,${other},'member')`;
  const personalOwner = normalizeToken({ name: mine, orgId: 1201, kind: "session", role: "owner", email: mine });
  const teamOwner = normalizeToken({ ...personalOwner, orgId: 1202 });
  const makeAgent = async (id: number, name: string, email: string | null, harness = "codex") =>
    (await authenticateStoredSecret(await issueToken(id, name, true, email, db, { harness }), db))!;
  const home = await makeAgent(1201, "personal-agent", mine);
  const own = await makeAgent(1202, "own-team-agent", mine);
  const teammate = await makeAgent(1202, "teammate-agent", other, "cursor");
  const legacy = await makeAgent(1202, "unattributed-team-agent", null);
  const membership = (await db`SELECT id FROM org_members WHERE org_id=1202 AND email=${mine}`)[0].id;
  await db`INSERT INTO oauth_refresh_tokens(sha256_hash,org_id,email,client_id,membership_id,scope,expires_at)
    VALUES ('profile-sources-oauth-fixture',1202,${mine},'profile-client',${membership},'memory:read memory:write',now()+interval '1 day')`;
  const oauth = normalizeToken({ ...own, name: oauthActorName({ sub: mine, client_id: "profile-client" }), kind: "oauth", role: "member", email: mine, scopes: ["memory:read", "memory:write"] });
  for (const agent of [home, own, teammate, legacy, oauth]) await recordAction(agent, {
    tool: "agent.task", status: agent === own ? "running" : "completed", summary: "Private source fixture", harness: agent === teammate ? "cursor" : "codex",
    actionKey: "source-fixture-task", resource: "https://private.example.test/task",
  }, db);
  await db`INSERT INTO audit_log(org_id,token_name,tool,outcome) VALUES(1202,${own.name},'search','ok'),(1202,${teammate.name},'search','ok')`;
  for (const [index, agent, amount] of [[0, home, 100], [1, own, 200], [2, teammate, 900], [3, legacy, 800], [4, oauth, 300]] as const) {
    await recordTokenUsage(agent, parseTokenUsage({ harness: "codex", session: String(index + 1).repeat(64), input: amount, output: 0, cacheRead: 0, cacheWrite: 0 }), { db });
  }
  const basic = { displayName: "Public source fixture", bio: "", published: true, showActivity: true, showTokens: true };
  const settings = await getShowcaseSettings(personalOwner, "https://integration.example", db);
  equal(settings.scope, { kind: "personal", teams: [{ id: 1202, name: "Profile fixture 1202", slug: "profiles-1202" }] }, "A personal owner can select only current teams");
  await updateShowcaseSettings(personalOwner, { ...basic, slug: "personal-sources" }, "https://integration.example", db);
  await updateShowcaseSettings(teamOwner, { ...basic, slug: "team-sources" }, "https://integration.example", db);
  let personal = (await getPublicActivity("personal-sources", db))!;
  const team = (await getPublicActivity("team-sources", db))!;
  equal([personal.profile.kind, team.profile.kind], ["personal", "team"], "Public profiles declare their separate scope");
  equal([personal.stats.totalActions, personal.tokens.total], [1, 100], "Personal activity starts without team contributions");
  equal([team.stats.totalActions, team.tokens.total], [6, 2200], "Team totals include every member and legacy connection");
  await updateShowcaseSettings(personalOwner, { ...basic, slug: "personal-sources", sourceTeams: [1202] }, "https://integration.example", db);
  personal = (await getPublicActivity("personal-sources", db))!;
  equal([personal.stats.totalActions, personal.tokens.total], [4, 600], "Personal overlap includes only the owner's attributable token, OAuth and audit activity");
  equal(personal.live.workingProducts, [{ product: "codex", label: "Codex", agents: 1 }], "Fresh working products come from the same scoped ledger");
  const runningReceipt = (await db`SELECT recorded_at FROM action_events WHERE org_id=1202 AND agent=${own.name}`)[0].recorded_at;
  equal(personal.live.workingUntil, new Date(new Date(runningReceipt).getTime() + 900_000).toISOString(), "Working signals expire at their actual receipt deadline");
  equal(personal.activity.events.length, 4, "The public activity list uses the identical personal source filter");
  equal(JSON.stringify(personal).includes("profile-owner"), false, "Source owner identities never enter the public projection");
  await updateShowcaseSettings(personalOwner, { ...basic, slug: "personal-sources", bio: "Legacy update" }, "https://integration.example", db);
  equal((await getShowcaseSettings(personalOwner, "https://integration.example", db)).profile.sourceTeams, [1202], "Legacy updates preserve explicit source consent");
  for (const [actor, sources] of [[personalOwner, [1203]], [teamOwner, [1202]]] as const) {
    await assert.rejects(() => updateShowcaseSettings(actor, { ...basic, slug: "invalid-sources", sourceTeams: [...sources] }, "https://integration.example", db), (error: any) => error.status === 403); checks++;
  }
  const streamRequest = () => new Request("https://integration.example/api/public/activity/personal-sources/stream");
  const before = (await handlePublicShowcase(streamRequest(), db))!.body!.getReader();
  await before.read();
  const newOwn = await makeAgent(1202, "new-own-team-agent", mine);
  await recordAction(newOwn, { tool: "code.build", summary: "New private source", status: "completed" }, db);
  const incoming = new TextDecoder().decode((await before.read()).value);
  equal(incoming.includes("event: snapshot"), true, "A new attributable credential updates the existing personal stream without retiring it");
  const incomingSnapshot = JSON.parse(incoming.split("\n").find(line => line.startsWith("data: "))!.slice(6));
  equal(incomingSnapshot.stats.totalActions, 5, "The existing stream includes newly reported own team work");
  await db`DELETE FROM org_members WHERE org_id=1202 AND email=${mine}`;
  const after = (await handlePublicShowcase(streamRequest(), db))!.body!.getReader();
  const frame = new TextDecoder().decode((await after.read()).value);
  const snapshot = JSON.parse(frame.split("\n").find(line => line.startsWith("data: "))!.slice(6));
  equal(snapshot.stats.totalActions, 1, "A new stream viewer never receives a cached pre-revocation team snapshot");
  equal(new TextDecoder().decode((await before.read()).value).includes('"reason":"unpublished"'), true, "Membership changes retire the prior stream publication binding");
  await before.cancel(); await after.cancel();
  personal = (await getPublicActivity("personal-sources", db))!;
  equal([personal.stats.totalActions, personal.tokens.total, personal.live.workingProducts], [1, 100, []], "Membership removal immediately retires team contributions and live logos");
  equal((await getPublicActivity("team-sources", db))?.stats.totalActions, 7, "Team publication retains the team's historical work");
  await db`INSERT INTO org_members(org_id,email,role) VALUES(1202,${mine},'owner')`;
  personal = (await getPublicActivity("personal-sources", db))!;
  equal([personal.stats.totalActions, personal.tokens.total], [1, 100], "Rejoining does not reattribute credentials from a previous membership");
  await updateShowcaseSettings(personalOwner, { ...basic, slug: "personal-sources", sourceTeams: [] }, "https://integration.example", db);
  equal((await getShowcaseSettings(personalOwner, "https://integration.example", db)).profile.sourceTeams, [], "Explicit empty selection removes consent independently of team publication");
  return checks;
}
