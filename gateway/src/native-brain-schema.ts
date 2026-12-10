import type postgres from "postgres";

const schemaReadyByDb = new Map<string, Promise<{ hasVector: boolean }>>();

export function resetNativeMemorySchemaCache(dbName?: string): void {
  if (dbName) schemaReadyByDb.delete(dbName);
  else schemaReadyByDb.clear();
}

export async function ensureNativeMemorySchema(
  db: postgres.Sql,
  cacheKey?: string,
): Promise<{ hasVector: boolean }> {
  const run = async () => {
    await db`CREATE EXTENSION IF NOT EXISTS vector`.catch(() => {});
    const extRows = await db`SELECT 1 FROM pg_extension WHERE extname = 'vector' LIMIT 1`.catch(() => []);
    const hasVector = extRows.length > 0;

    await db`
      CREATE TABLE IF NOT EXISTS native_pages (
        id                   bigserial PRIMARY KEY,
        source_id            text NOT NULL DEFAULT 'default',
        slug                 text NOT NULL,
        type                 text NOT NULL DEFAULT 'note',
        title                text NOT NULL DEFAULT '',
        compiled_truth       text NOT NULL DEFAULT '',
        timeline             text NOT NULL DEFAULT '',
        frontmatter          jsonb NOT NULL DEFAULT '{}'::jsonb,
        tags                 jsonb NOT NULL DEFAULT '[]'::jsonb,
        sphere               text NOT NULL DEFAULT 'general',
        content_hash         text NOT NULL,
        effective_date       text,
        access_timestamps    jsonb NOT NULL DEFAULT '[]'::jsonb,
        access_count         integer NOT NULL DEFAULT 0,
        last_accessed_at     timestamptz,
        deleted_at           timestamptz,
        created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (source_id, slug)
      )`;
    await db`CREATE INDEX IF NOT EXISTS native_pages_updated_idx ON native_pages (deleted_at, updated_at DESC)`;
    await db`CREATE INDEX IF NOT EXISTS native_pages_sphere_idx ON native_pages (sphere, updated_at DESC) WHERE deleted_at IS NULL`;

    await db`
      CREATE TABLE IF NOT EXISTS native_page_versions (
        id              bigserial PRIMARY KEY,
        source_id       text NOT NULL DEFAULT 'default',
        slug            text NOT NULL,
        title           text NOT NULL,
        type            text NOT NULL DEFAULT 'note',
        compiled_truth  text NOT NULL,
        timeline        text NOT NULL DEFAULT '',
        frontmatter     jsonb NOT NULL DEFAULT '{}'::jsonb,
        tags            jsonb NOT NULL DEFAULT '[]'::jsonb,
        content_hash    text NOT NULL,
        valid_from      timestamptz NOT NULL DEFAULT clock_timestamp(),
        valid_to        timestamptz,
        tx_from         timestamptz NOT NULL DEFAULT clock_timestamp(),
        tx_to           timestamptz
      )`;
    await db`CREATE INDEX IF NOT EXISTS native_page_versions_slug_tx_idx ON native_page_versions (source_id, slug, tx_from DESC, tx_to)`;

    await db`
      CREATE TABLE IF NOT EXISTS native_chunks (
        id            text PRIMARY KEY,
        page_id       bigint NOT NULL REFERENCES native_pages(id) ON DELETE CASCADE,
        slug          text NOT NULL,
        sphere        text NOT NULL DEFAULT 'general',
        chunk_index   integer NOT NULL,
        char_offset   integer NOT NULL,
        char_length   integer NOT NULL,
        chunk_text    text NOT NULL,
        entities      jsonb NOT NULL DEFAULT '[]'::jsonb,
        wiki_links    jsonb NOT NULL DEFAULT '[]'::jsonb,
        embedding_64  jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_at    timestamptz NOT NULL DEFAULT clock_timestamp()
      )`;
    await db`CREATE INDEX IF NOT EXISTS native_chunks_page_idx ON native_chunks (page_id, chunk_index)`;
    await db`CREATE INDEX IF NOT EXISTS native_chunks_fts_idx ON native_chunks USING gin (to_tsvector('simple', chunk_text))`;

    if (hasVector) {
      await db`ALTER TABLE native_chunks ADD COLUMN IF NOT EXISTS embedding vector(64)`.catch(() => {});
      await db`CREATE INDEX IF NOT EXISTS native_chunks_vec_idx ON native_chunks USING hnsw (embedding vector_cosine_ops)`.catch(() => {});
    }

    await db`
      CREATE TABLE IF NOT EXISTS native_temporal_edges (
        id            text PRIMARY KEY,
        source_slug   text NOT NULL,
        target_key    text NOT NULL,
        relation      text NOT NULL DEFAULT 'mentions',
        weight        double precision NOT NULL DEFAULT 1.0,
        sphere        text NOT NULL DEFAULT 'general',
        origin        text NOT NULL DEFAULT 'extracted',
        valid_from    timestamptz NOT NULL DEFAULT clock_timestamp(),
        valid_to      timestamptz,
        tx_from       timestamptz NOT NULL DEFAULT clock_timestamp(),
        tx_to         timestamptz,
        metadata      jsonb NOT NULL DEFAULT '{}'::jsonb
      )`;
    await db`CREATE INDEX IF NOT EXISTS native_edges_source_active_idx ON native_temporal_edges (source_slug, relation) WHERE tx_to IS NULL`;
    await db`CREATE INDEX IF NOT EXISTS native_edges_target_active_idx ON native_temporal_edges (target_key, relation) WHERE tx_to IS NULL`;

    await db`
      CREATE TABLE IF NOT EXISTS native_mem_scenes (
        id               text PRIMARY KEY,
        sphere           text NOT NULL DEFAULT 'general',
        topic_slug       text NOT NULL,
        title            text NOT NULL,
        summary          text NOT NULL,
        cell_ids         jsonb NOT NULL DEFAULT '[]'::jsonb,
        entities         jsonb NOT NULL DEFAULT '[]'::jsonb,
        active_facts     integer NOT NULL DEFAULT 0,
        superseded_facts integer NOT NULL DEFAULT 0,
        consolidated_at  timestamptz NOT NULL DEFAULT clock_timestamp()
      )`;
    await db`CREATE INDEX IF NOT EXISTS native_mem_scenes_sphere_idx ON native_mem_scenes (sphere, consolidated_at DESC)`;

    return { hasVector };
  };

  if (!cacheKey) return run();
  let pending = schemaReadyByDb.get(cacheKey);
  if (!pending) {
    pending = run().catch(err => {
      schemaReadyByDb.delete(cacheKey);
      throw err;
    });
    schemaReadyByDb.set(cacheKey, pending);
  }
  return pending;
}
