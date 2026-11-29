import type postgres from "postgres";
import { oauthActorName } from "./oauth";
import { declaredConnectionClient } from "./connection-client";
import { PRODUCTS } from "./public-activity";
import type { ProfileSource } from "./showcase-sources";
import { canonicalAgentProduct } from "../../web/agent-product.js";

export interface ConnectedProduct { product: string; label: string; }
interface ProductConnection {
  kind: "token" | "oauth";
  agent: string;
  harness?: unknown;
  clientNames?: unknown[];
  clientName?: unknown;
  hostedProvider?: "claude" | "chatgpt" | "grok" | null;
  reportedProducts?: unknown[];
}
const families: Record<string, string[]> = { claude: ["claude", "claude-code"], chatgpt: ["chatgpt", "codex"], grok: ["grok", "grok-bot"] };
function known(value: unknown): string | null {
  const product = canonicalAgentProduct(value);
  return product && product !== "other" && Object.hasOwn(PRODUCTS, product) ? product : null;
}

/** A closed product association, never a claim that a process is online or busy. */
export function connectedProductList(connections: ProductConnection[]): ConnectedProduct[] {
  const products = new Set<string>();
  for (const connection of connections) {
    const registered = connection.kind === "token" ? known(connection.harness) : null;
    const reported = (connection.reportedProducts ?? []).map(known).filter((value): value is string => value !== null);
    let associated: string[];
    if (registered) associated = [registered];
    else if (connection.kind === "oauth") {
      const declared = known(declaredConnectionClient(connection.clientName)?.harness);
      const family = connection.hostedProvider && families[connection.hostedProvider];
      // A hosted provider constrains refinements. An actor's latest explicit
      // report can refine a broker's generic/incorrect client label.
      const product = family
        ? reported.find(value => family.includes(value)) ?? (declared && family.includes(declared) ? declared : connection.hostedProvider!)
        : reported[0] ?? declared;
      associated = product ? [product] : [];
    } else {
      associated = (connection.clientNames ?? []).map(value => known(declaredConnectionClient(value)?.harness)).filter((value): value is string => value !== null);
      // Unregistered shared credentials can have multiple explicitly declared
      // product associations. No custom label or private nickname is inspected.
      if (!associated.length && reported.length) associated.push(reported[0]);
    }
    if (!associated.length) products.add("other");
    else associated.forEach(product => products.add(product));
  }
  return [...products].sort((a, b) => Number(a === "other") - Number(b === "other") || a.localeCompare(b))
    .map(product => ({ product, label: PRODUCTS[product] }));
}

/** Read only currently authorized, unarchived associations in the resolved scope. */
export async function currentConnectedProducts(db: postgres.Sql, sources: ProfileSource[], now = new Date()): Promise<ConnectedProduct[]> {
  const connections: ProductConnection[] = [];
  for (const source of sources) {
    const ownToken = source.membershipId === undefined ? db`` : db`AND t.issuer_kind = 'member' AND t.issued_by_member_id = ${source.membershipId}`;
    const ownOauth = source.membershipId === undefined ? db`` : db`AND r.membership_id = ${source.membershipId}`;
    const tokenScope = source.agents === undefined ? db`` : db`AND t.name = ANY(${source.agents}::text[])`;
    const rows = await db`
      WITH authorized_product_connections AS (
        SELECT 'token'::text AS kind, t.name AS agent, t.harness, t.client_names,
          NULL::text AS email, NULL::text AS client_id, NULL::text AS client_name, NULL::text AS hosted_provider
        FROM tokens t LEFT JOIN org_members m ON m.id = t.issued_by_member_id
          AND m.org_id = t.org_id AND m.email = t.issued_by_email
        LEFT JOIN connection_lifecycle l ON l.org_id = t.org_id AND l.kind = 'token' AND l.token_id = t.id
        WHERE t.org_id = ${source.orgId} AND t.revoked_at IS NULL
          AND l.archived_at IS NULL AND l.deleted_at IS NULL
          AND left(t.name, 25) <> 'operator-candidate-smoke-'
          AND (t.issuer_kind IN ('operator', 'legacy') OR (t.issuer_kind = 'member' AND m.role IN ('owner', 'member')))
          ${ownToken} ${tokenScope}
        UNION ALL
        SELECT DISTINCT 'oauth'::text AS kind, NULL::text AS agent, NULL::text AS harness, NULL::jsonb AS client_names,
          r.email, r.client_id, c.client_name,
          CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.redirect_uris) u(value) WHERE u.value ~ '^https://(www\\.)?(claude\\.ai|claude\\.com)/') THEN 'claude'
            WHEN EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.redirect_uris) u(value) WHERE u.value ~ '^https://(chatgpt\\.com|chat\\.openai\\.com)/') THEN 'chatgpt'
            WHEN EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.redirect_uris) u(value) WHERE u.value ~ '^https://(x\\.ai|grok\\.com|www\\.grok\\.com)/') THEN 'grok' END AS hosted_provider
        FROM oauth_refresh_tokens r JOIN org_members m ON m.id = r.membership_id AND m.org_id = r.org_id
          AND m.email = r.email AND m.role IN ('owner', 'member')
        JOIN oauth_clients c ON c.client_id = r.client_id
        LEFT JOIN connection_lifecycle l ON l.org_id = r.org_id AND l.kind = 'oauth' AND l.email = r.email AND l.client_id = r.client_id
        WHERE r.org_id = ${source.orgId} AND r.revoked_at IS NULL AND r.expires_at > ${now.toISOString()}::timestamptz
          AND l.archived_at IS NULL AND l.deleted_at IS NULL ${ownOauth}
      ) SELECT * FROM authorized_product_connections`;
    const allowed = source.agents === undefined ? null : new Set(source.agents);
    const eligible: ProductConnection[] = rows.map(row => ({
      kind: row.kind, agent: row.kind === "oauth" ? oauthActorName({ sub: row.email, client_id: row.client_id }) : String(row.agent),
      harness: row.harness, clientNames: Array.isArray(row.client_names) ? row.client_names : [],
      clientName: row.client_name, hostedProvider: row.hosted_provider,
    })).filter(row => allowed === null || allowed.has(row.agent));
    if (!eligible.length) continue;
    const reports = await db`SELECT DISTINCT ON (agent, lower(harness)) agent, harness, recorded_at, occurred_at
      FROM action_events WHERE org_id = ${source.orgId} AND agent = ANY(${eligible.map(row => row.agent)}::text[])
        AND harness IS NOT NULL
      ORDER BY agent, lower(harness), recorded_at DESC, occurred_at DESC`;
    reports.sort((a, b) => new Date(b.recorded_at).getTime() - new Date(a.recorded_at).getTime() || new Date(b.occurred_at).getTime() - new Date(a.occurred_at).getTime() || String(a.harness).localeCompare(String(b.harness)));
    for (const connection of eligible) {
      connection.reportedProducts = reports.filter(row => row.agent === connection.agent).map(row => row.harness);
      connections.push(connection);
    }
  }
  return connectedProductList(connections);
}
