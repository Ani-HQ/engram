import { createHash } from "node:crypto";
import type postgres from "postgres";

export function oauthConnectionId(orgId: number, email: string, clientId: string, profileSlug?: string | null): string {
  const profile = typeof profileSlug === "string" && profileSlug.trim() ? profileSlug.trim() : null;
  const payload = profile ? [orgId, email, clientId, profile] : [orgId, email, clientId];
  return `oauth:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`;
}

// Credential issuance and lifecycle mutations acquire the same transaction
// lock, including when the lifecycle row does not exist yet.
export async function lockConnection(db: postgres.Sql, orgId: number, id: string): Promise<void> {
  await db`SELECT pg_advisory_xact_lock(hashtextextended(${`engram/connection/${orgId}/${id}`}, 0))`;
}
