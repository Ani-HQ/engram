import type postgres from "postgres";
import { failureCode } from "../diagnostics";
import { dataSql } from "../db";
import { redactSecrets } from "../redact";

export const REVIEW_STATES = ["pending", "approved", "rejected", "deferred", "applied"] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export interface ReviewItem {
  id: number;
  fingerprint: string;
  entryId: string | null;
  entrySlug?: string | null;
  entryAuthor?: string | null;
  entryExcerpt?: string | null;
  kind: string;
  state: ReviewState;
  confidence: number | null;
  payload: Record<string, unknown>;
  runId: number | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  createdAt: string;
}

export async function enqueueReviewItem(input: {
  fingerprint: string;
  entryId?: string | null;
  kind: string;
  confidence?: number | null;
  payload: Record<string, unknown>;
  runId?: number | null;
}): Promise<ReviewItem | null> {
  try {
    const rows = await dataSql()`
      INSERT INTO review_items (fingerprint, entry_id, kind, state, confidence, payload, run_id)
      VALUES (
        ${input.fingerprint},
        ${input.entryId ?? null},
        ${input.kind},
        'pending',
        ${input.confidence ?? null},
        ${dataSql().json(input.payload as unknown as postgres.JSONValue)},
        ${input.runId ?? null}
      )
      ON CONFLICT (fingerprint) DO NOTHING
      RETURNING *`;
    return rows[0] ? rowToItem(rows[0]) : null;
  } catch (e) {
    console.error("[review] enqueue failed:", failureCode(e));
    return null;
  }
}

export async function listReviewItems(input: {
  state?: string;
  kind?: string | null;
  limit?: number;
  offset?: number;
}): Promise<ReviewItem[]> {
  const state = input.state ?? "pending";
  const limit = Math.min(100, Math.max(1, input.limit ?? 40));
  const offset = Math.max(0, input.offset ?? 0);
  try {
    const rows = input.kind
      ? await dataSql()`
          SELECT r.*, e.slug AS entry_slug, e.token_name AS entry_author, left(e.raw_text, 280) AS entry_excerpt
          FROM review_items r
          LEFT JOIN memory_entries e ON e.id = r.entry_id
          WHERE r.state = ${state} AND r.kind = ${input.kind}
          ORDER BY r.created_at DESC
          LIMIT ${limit} OFFSET ${offset}`
      : await dataSql()`
          SELECT r.*, e.slug AS entry_slug, e.token_name AS entry_author, left(e.raw_text, 280) AS entry_excerpt
          FROM review_items r
          LEFT JOIN memory_entries e ON e.id = r.entry_id
          WHERE r.state = ${state}
          ORDER BY r.created_at DESC
          LIMIT ${limit} OFFSET ${offset}`;
    return rows.map(rowToItem);
  } catch (e) {
    console.error("[review] list failed:", failureCode(e));
    return [];
  }
}

export async function getReviewItem(id: number): Promise<ReviewItem | null> {
  try {
    const rows = await dataSql()`
      SELECT r.*, e.slug AS entry_slug, e.token_name AS entry_author, left(e.raw_text, 280) AS entry_excerpt
      FROM review_items r
      LEFT JOIN memory_entries e ON e.id = r.entry_id
      WHERE r.id = ${id}`;
    return rows[0] ? rowToItem(rows[0]) : null;
  } catch (e) {
    console.error("[review] get failed:", failureCode(e));
    return null;
  }
}

export async function setReviewState(
  id: number,
  state: ReviewState,
  resolvedBy: string,
): Promise<ReviewItem | null> {
  try {
    const rows = await dataSql()`
      UPDATE review_items
      SET state = ${state},
          resolved_at = now(),
          resolved_by = ${resolvedBy}
      WHERE id = ${id} AND state = 'pending'
      RETURNING *`;
    return rows[0] ? rowToItem(rows[0]) : null;
  } catch (e) {
    console.error("[review] update failed:", failureCode(e));
    return null;
  }
}

function rowToItem(row: any): ReviewItem {
  const entryExcerpt = typeof row.entry_excerpt === "string" && row.entry_excerpt.trim()
    ? redactSecrets(row.entry_excerpt.trim()).slice(0, 280)
    : null;
  return {
    id: Number(row.id),
    fingerprint: String(row.fingerprint),
    entryId: row.entry_id ? String(row.entry_id) : null,
    ...(typeof row.entry_slug === "string" && row.entry_slug ? { entrySlug: row.entry_slug } : {}),
    ...(typeof row.entry_author === "string" && row.entry_author ? { entryAuthor: row.entry_author } : {}),
    ...(entryExcerpt ? { entryExcerpt } : {}),
    kind: String(row.kind),
    state: REVIEW_STATES.includes(row.state) ? row.state : "pending",
    confidence: row.confidence === null || row.confidence === undefined ? null : Number(row.confidence),
    payload: row.payload && typeof row.payload === "object" ? row.payload : {},
    runId: row.run_id === null || row.run_id === undefined ? null : Number(row.run_id),
    resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
    resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}
