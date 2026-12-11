import { createHash, randomBytes } from "node:crypto";
import type postgres from "postgres";
import { inferSphereForSlug, pageMatchesSpheres } from "./connection-scopes";
import { currentContext } from "./context";
import { usingOrgPool } from "./db";
import { ensureNativeMemorySchema } from "./native-brain-schema";
import {
  cosineSimilarity64,
  embedText64,
  extractGraphSignals,
  packSubmodularRecall,
  rankMemoryGraph,
  type BiTemporalEdgeInput,
  type GraphPassageNode,
} from "./native-memory-ranking";
import { type Org } from "./orgs";
import { withMemoryWriteLock } from "./write-coordination";

export type BrainOrg = Pick<Org, "id" | "brainDb" | "homeDir"> & Partial<Pick<Org, "policies">>;

const EXCLUDED_PREFIXES = ["test/", "attachments/", ".raw/"];
const DEFAULT_MAX_TIMESTAMPS = 32;

const NATIVE_TOOL_DEFS = [
  {
    name: "search",
    description: "Search workspace memory pages ranked by bi-temporal graph diffusion and ACT-R activation.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
        tag: { type: "string", description: "Optional tag filter." },
        as_of: { type: "string", description: "Optional ISO timestamp for bi-temporal recall." },
      },
      required: ["query"],
    },
  },
  {
    name: "get_page",
    description: "Read a memory page, content_hash, frontmatter, and timeline by slug.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        as_of: { type: "string", description: "Optional ISO timestamp for historical version." },
      },
      required: ["slug"],
    },
  },
  {
    name: "list_pages",
    description: "List memory pages sorted by update time or slug.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
        offset: { type: "integer", minimum: 0, default: 0 },
        tag: { type: "string" },
        sort: { type: "string", enum: ["updated_desc", "updated_asc", "created_desc", "slug"] },
      },
    },
  },
  {
    name: "put_page",
    description: "Atomically create or update a markdown memory page using expected_hash.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        content: { type: "string" },
        expected_hash: { type: ["string", "null"] },
        valid_from: { type: "string" },
        valid_to: { type: "string" },
      },
      required: ["slug", "content"],
    },
  },
  {
    name: "add_tag",
    description: "Attach a tag to an existing memory page.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" }, tag: { type: "string" } },
      required: ["slug", "tag"],
    },
  },
  {
    name: "add_link",
    description: "Create a typed bi-temporal link or supersession edge between pages.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        source: { type: "string" },
        target: { type: "string" },
        relation: { type: "string" },
        valid_from: { type: "string" },
        valid_to: { type: "string" },
      },
    },
  },
  {
    name: "add_timeline_entry",
    description: "Append a dated timeline event to a memory page.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        date: { type: "string" },
        summary: { type: "string" },
        source: { type: "string" },
      },
      required: ["slug", "summary"],
    },
  },
  {
    name: "delete_page",
    description: "Soft-delete a memory page.",
    inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
  },
  {
    name: "restore_page",
    description: "Restore a soft-deleted memory page.",
    inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
  },
];

function toolJson(payload: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function toolErr(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function normalizeSlug(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^\/+|\/+$/g, "");
}

function parseScalarYaml(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("[") && trimmed.endsWith("]")) || trimmed === "true" || trimmed === "false" || trimmed === "null") {
    try { return JSON.parse(trimmed); } catch {}
  }
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

export function parseMarkdownDocument(slug: string, rawContent: string): {
  title: string;
  type: string;
  tags: string[];
  frontmatter: Record<string, unknown>;
  compiledTruth: string;
  effectiveDate: string | null;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(rawContent);
  const frontmatter: Record<string, unknown> = {};
  let compiledTruth = rawContent;
  if (match) {
    compiledTruth = rawContent.slice(match[0].length).replace(/^\r?\n+/, "");
    for (const line of match[1].split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (!key) continue;
      frontmatter[key] = parseScalarYaml(val);
    }
  }
  const headingMatch = /^#\s+(.+)$/m.exec(compiledTruth);
  const title = typeof frontmatter.title === "string" && frontmatter.title.trim()
    ? frontmatter.title.trim()
    : headingMatch?.[1]?.trim() || slug;
  const type = typeof frontmatter.type === "string" && frontmatter.type.trim()
    ? frontmatter.type.trim()
    : "note";
  const rawTags = frontmatter.tags;
  const tags = Array.isArray(rawTags)
    ? rawTags.map(t => String(t).trim().toLowerCase()).filter(Boolean)
    : typeof rawTags === "string"
      ? rawTags.split(/[\s,]+/).map(t => t.trim().toLowerCase()).filter(Boolean)
      : [];
  const effectiveDate = typeof frontmatter.effective_date === "string"
    ? frontmatter.effective_date
    : (/^notes\/(\d{4}-\d{2}-\d{2})/.exec(slug)?.[1] ?? null);
  return { title, type, tags: [...new Set(tags)], frontmatter, compiledTruth, effectiveDate };
}

export function chunkCompiledTruth(compiledTruth: string): Array<{
  index: number;
  offset: number;
  length: number;
  text: string;
}> {
  if (!compiledTruth.trim()) return [];
  const chunks: Array<{ index: number; offset: number; length: number; text: string }> = [];
  const paragraphs = compiledTruth.split(/\n{2,}/);
  let searchFrom = 0;
  let currentStart = -1;
  let currentEnd = -1;

  const flush = () => {
    if (currentStart < 0 || currentEnd <= currentStart) return;
    const text = compiledTruth.slice(currentStart, currentEnd).trim();
    if (!text) return;
    const leadingTrim = compiledTruth.slice(currentStart, currentEnd).indexOf(text);
    const offset = currentStart + Math.max(0, leadingTrim);
    chunks.push({ index: chunks.length, offset, length: text.length, text });
    currentStart = -1;
    currentEnd = -1;
  };

  for (const rawPara of paragraphs) {
    const trimmed = rawPara.trim();
    if (!trimmed) continue;
    const pos = compiledTruth.indexOf(rawPara, searchFrom);
    const start = pos >= 0 ? pos : searchFrom;
    const end = start + rawPara.length;
    searchFrom = end;

    if (trimmed.length > 600) {
      flush();
      for (let sub = 0; sub < rawPara.length; sub += 560) {
        let subEnd = Math.min(rawPara.length, sub + 560);
        if (subEnd < rawPara.length && /[\uD800-\uDBFF]/.test(rawPara[subEnd - 1]) && /[\uDC00-\uDFFF]/.test(rawPara[subEnd])) {
          subEnd -= 1;
        }
        let sliceStart = sub;
        if (sliceStart > 0 && /[\uDC00-\uDFFF]/.test(rawPara[sliceStart]) && /[\uD800-\uDBFF]/.test(rawPara[sliceStart - 1])) {
          sliceStart += 1;
        }
        const piece = rawPara.slice(sliceStart, subEnd);
        if (piece.trim()) {
          chunks.push({ index: chunks.length, offset: start + sliceStart, length: piece.length, text: piece });
        }
      }
      continue;
    }

    if (currentStart >= 0 && end - currentStart > 560) {
      flush();
    }
    if (currentStart < 0) currentStart = start;
    currentEnd = end;
  }
  flush();

  if (!chunks.length) {
    chunks.push({ index: 0, offset: 0, length: compiledTruth.length, text: compiledTruth });
  }
  return chunks;
}

export function buildExtractiveCitation(
  compiledTruth: string,
  bodyHash: string,
  chunkText: string,
  chunkOffset: number,
  query: string,
): { offset: number; length: number; total: number; source_hash: string } | undefined {
  if (!compiledTruth || chunkOffset < 0 || chunkOffset + chunkText.length > compiledTruth.length) return undefined;
  const maxLen = Math.min(180, chunkText.length);
  if (maxLen <= 0) return undefined;
  const lowerChunk = chunkText.toLowerCase();
  const terms = query.toLowerCase().split(/[^a-z0-9_]+/).filter(t => t.length >= 3);
  let anchor = 0;
  for (const term of terms) {
    const found = lowerChunk.indexOf(term);
    if (found >= 0) {
      anchor = Math.max(0, found - 32);
      break;
    }
  }
  if (anchor + maxLen > chunkText.length) {
    anchor = Math.max(0, chunkText.length - maxLen);
  }
  if (anchor > 0 && /[\uDC00-\uDFFF]/.test(chunkText[anchor]) && /[\uD800-\uDBFF]/.test(chunkText[anchor - 1])) {
    anchor += 1;
  }
  let end = Math.min(chunkText.length, anchor + maxLen);
  if (end > anchor && end < chunkText.length && /[\uD800-\uDBFF]/.test(chunkText[end - 1]) && /[\uDC00-\uDFFF]/.test(chunkText[end])) {
    end -= 1;
  }
  const offset = chunkOffset + anchor;
  const length = end - anchor;
  if (length <= 0 || offset + length > compiledTruth.length) return undefined;
  return {
    offset,
    length,
    total: compiledTruth.length,
    source_hash: bodyHash,
  };
}

function vectorSqlLiteral(vec: readonly number[]): string {
  return `[${vec.map(v => Number(v.toFixed(6))).join(",")}]`;
}

async function indexNativeChunks(
  db: postgres.Sql,
  hasVector: boolean,
  input: { pageId: number; slug: string; title: string; sphere: string; compiledTruth: string },
): Promise<void> {
  const chunks = chunkCompiledTruth(input.compiledTruth);
  for (const chunk of chunks) {
    const sig = extractGraphSignals(chunk.text);
    const vec = embedText64(`${input.title}\n${chunk.text}`);
    const chunkId = `nck_${sha256Hex(`${input.pageId}:${chunk.index}`).slice(0, 24)}`;
    if (hasVector) {
      await db`
        INSERT INTO native_chunks (id, page_id, slug, sphere, chunk_index, char_offset, char_length, chunk_text, entities, wiki_links, embedding_64, embedding)
        VALUES (${chunkId}, ${input.pageId}, ${input.slug}, ${input.sphere}, ${chunk.index}, ${chunk.offset}, ${chunk.length}, ${chunk.text}, ${db.json(sig.entities)}, ${db.json(sig.wiki_links)}, ${db.json(vec)}, ${vectorSqlLiteral(vec)}::vector)
        ON CONFLICT (id) DO NOTHING`;
    } else {
      await db`
        INSERT INTO native_chunks (id, page_id, slug, sphere, chunk_index, char_offset, char_length, chunk_text, entities, wiki_links, embedding_64)
        VALUES (${chunkId}, ${input.pageId}, ${input.slug}, ${input.sphere}, ${chunk.index}, ${chunk.offset}, ${chunk.length}, ${chunk.text}, ${db.json(sig.entities)}, ${db.json(sig.wiki_links)}, ${db.json(vec)})
        ON CONFLICT (id) DO NOTHING`;
    }
  }
}

function collectLegacyTags(...sources: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    if (!Array.isArray(src)) continue;
    for (const item of src) {
      const tag = typeof item === "string" ? item.trim() : "";
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

async function importLegacyGbrainPages(db: postgres.Sql, hasVector: boolean): Promise<void> {
  const reg = await db`SELECT to_regclass('public.pages') AS name`.catch(() => []);
  if (!reg[0]?.name) return;

  const pageTagsReg = await db`SELECT to_regclass('public.page_tags') AS name`.catch(() => []);
  const tagsByPageId = new Map<string, string[]>();
  const tagsBySlug = new Map<string, string[]>();
  if (pageTagsReg[0]?.name) {
    const tagRows = await db`SELECT to_jsonb(pt) AS data FROM page_tags pt`.catch(() => []);
    for (const row of tagRows) {
      const td = (row.data && typeof row.data === "object" ? row.data : {}) as Record<string, unknown>;
      const tag = typeof td.tag === "string" ? td.tag.trim() : typeof td.name === "string" ? td.name.trim() : "";
      if (!tag) continue;
      const pageId = td.page_id !== undefined && td.page_id !== null ? String(td.page_id).trim() : "";
      const tagSlug = typeof td.slug === "string" ? td.slug.trim() : "";
      if (pageId) {
        const list = tagsByPageId.get(pageId) ?? [];
        list.push(tag);
        tagsByPageId.set(pageId, list);
      }
      if (tagSlug) {
        const list = tagsBySlug.get(tagSlug) ?? [];
        list.push(tag);
        tagsBySlug.set(tagSlug, list);
      }
    }
  }

  for (let batch = 0; batch < 200; batch++) {
    const legacyRows = await db`
      SELECT to_jsonb(p) AS data
      FROM pages p
      WHERE coalesce(trim(p.slug), '') <> ''
        AND NOT EXISTS (
          SELECT 1 FROM native_pages np
          WHERE np.source_id = coalesce(to_jsonb(p)->>'source_id', 'default')
            AND np.slug = trim(p.slug)
        )
      ORDER BY p.slug ASC
      LIMIT 500`.catch(() => []);
    if (!legacyRows.length) break;

    let importedInBatch = 0;
    for (const row of legacyRows) {
      const d = (row.data && typeof row.data === "object" ? row.data : {}) as Record<string, unknown>;
      const slug = String(d.slug ?? "").trim();
      if (!slug) continue;
      const sourceId = typeof d.source_id === "string" && d.source_id.trim() ? d.source_id.trim() : "default";
      const compiledTruth = String(d.compiled_truth ?? "");
      const title = typeof d.title === "string" && d.title.trim() ? d.title : slug;
      const type = typeof d.type === "string" && d.type.trim() ? d.type : "note";
      const timeline = typeof d.timeline === "string" ? d.timeline : "";
      const frontmatter = d.frontmatter && typeof d.frontmatter === "object" && !Array.isArray(d.frontmatter)
        ? (d.frontmatter as Record<string, unknown>)
        : {};
      const legacyIdKey = d.id !== undefined && d.id !== null ? String(d.id).trim() : "";
      const tags = collectLegacyTags(
        d.tags,
        frontmatter.tags,
        legacyIdKey ? tagsByPageId.get(legacyIdKey) : undefined,
        tagsBySlug.get(slug),
      );
      const contentHash = typeof d.content_hash === "string" && /^[a-f0-9]{64}$/.test(d.content_hash)
        ? d.content_hash
        : sha256Hex(compiledTruth);
      const effectiveDate = typeof d.effective_date === "string" && d.effective_date.trim()
        ? d.effective_date.trim()
        : null;
      const updatedAt = d.updated_at ? new Date(String(d.updated_at)) : new Date();
      const createdAt = d.created_at ? new Date(String(d.created_at)) : updatedAt;
      const deletedAt = d.deleted_at ? new Date(String(d.deleted_at)) : null;
      const sphere = inferSphereForSlug(slug);
      const [inserted] = await db`
        INSERT INTO native_pages (
          source_id, slug, type, title, compiled_truth, timeline, frontmatter, tags, sphere, content_hash, effective_date, deleted_at, created_at, updated_at
        ) VALUES (
          ${sourceId}, ${slug}, ${type}, ${title}, ${compiledTruth}, ${timeline},
          ${db.json(frontmatter as postgres.JSONValue)}, ${db.json(tags)}, ${sphere}, ${contentHash}, ${effectiveDate}, ${deletedAt},
          ${createdAt}, ${updatedAt}
        )
        ON CONFLICT (source_id, slug) DO NOTHING
        RETURNING id`;
      if (!inserted) continue;
      importedInBatch++;
      const pageId = Number(inserted.id);
      await db`
        INSERT INTO native_page_versions (source_id, slug, title, type, compiled_truth, timeline, frontmatter, tags, content_hash, valid_from, tx_from)
        VALUES (${sourceId}, ${slug}, ${title}, ${type}, ${compiledTruth}, ${timeline}, ${db.json(frontmatter as postgres.JSONValue)}, ${db.json(tags)}, ${contentHash}, ${createdAt}, ${updatedAt})`;
      if (!deletedAt) {
        await indexNativeChunks(db, hasVector, { pageId, slug, title, sphere, compiledTruth });
      }
    }
    if (importedInBatch === 0 || legacyRows.length < 500) break;
  }
}

export function createNativeBrainClient(org: BrainOrg, injectedDb?: postgres.Sql) {
  let prepared: Promise<{ hasVector: boolean }> | null = null;
  const runDb = async <T>(work: (db: postgres.Sql, hasVector: boolean) => Promise<T>): Promise<T> => {
    const exec = async (db: postgres.Sql) => {
      prepared ??= (async () => {
        const schema = await ensureNativeMemorySchema(db, injectedDb ? undefined : org.brainDb);
        await importLegacyGbrainPages(db, schema.hasVector).catch(() => {});
        return schema;
      })().catch(err => {
        prepared = null;
        throw err;
      });
      const { hasVector } = await prepared;
      return work(db, hasVector);
    };
    return injectedDb ? exec(injectedDb) : usingOrgPool(org.brainDb, exec);
  };

  async function putPage(args: Record<string, unknown>) {
    const slug = normalizeSlug(args.slug);
    if (!slug) return toolErr("put_page requires a non-empty slug");
    const content = typeof args.content === "string" ? args.content : "";
    if (!content) return toolErr("put_page requires content");
    const sourceId = typeof args.source_id === "string" && args.source_id.trim() ? args.source_id.trim() : "default";
    const hasExpectedHash = Object.prototype.hasOwnProperty.call(args, "expected_hash");
    const expectedHash = args.expected_hash;
    if (hasExpectedHash && expectedHash !== null && (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedHash))) {
      return toolErr("expected_hash must be null or a lowercase SHA-256 content hash");
    }

    const parsed = parseMarkdownDocument(slug, content);
    const contentHash = sha256Hex(content);
    const sphere = inferSphereForSlug(slug);
    const chunks = chunkCompiledTruth(parsed.compiledTruth);
    const validFrom = typeof args.valid_from === "string" ? new Date(args.valid_from) : new Date();
    const validTo = typeof args.valid_to === "string" ? new Date(args.valid_to) : null;

    return withMemoryWriteLock(() => runDb(async (db, hasVector) => {
      return db.begin(async txRaw => {
        const tx = txRaw as unknown as postgres.Sql;
        const existingRows = await tx`
          SELECT * FROM native_pages WHERE source_id = ${sourceId} AND slug = ${slug} FOR UPDATE`;
        const existing = existingRows[0];

        if (hasExpectedHash) {
          if (expectedHash === null) {
            if (existing && !existing.deleted_at) {
              return toolErr("ENGRAM_CAS_CONFLICT");
            }
          } else {
            if (!existing || existing.deleted_at || String(existing.content_hash) !== expectedHash) {
              return toolErr("ENGRAM_CAS_CONFLICT");
            }
          }
        }

        const existingTags: string[] = Array.isArray(existing?.tags) ? existing.tags.map(String) : [];
        const mergedTags = [...new Set([...existingTags, ...parsed.tags])];

        const [savedPage] = await tx`
          INSERT INTO native_pages (
            source_id, slug, type, title, compiled_truth, timeline, frontmatter, tags, sphere, content_hash, effective_date, deleted_at, created_at, updated_at
          ) VALUES (
            ${sourceId}, ${slug}, ${parsed.type}, ${parsed.title}, ${parsed.compiledTruth},
            ${existing?.timeline ? String(existing.timeline) : ""},
            ${tx.json(parsed.frontmatter as unknown as postgres.JSONValue)},
            ${tx.json(mergedTags as unknown as postgres.JSONValue)},
            ${sphere}, ${contentHash}, ${parsed.effectiveDate}, NULL, clock_timestamp(), clock_timestamp()
          )
          ON CONFLICT (source_id, slug) DO UPDATE SET
            type = EXCLUDED.type,
            title = EXCLUDED.title,
            compiled_truth = EXCLUDED.compiled_truth,
            frontmatter = EXCLUDED.frontmatter,
            tags = EXCLUDED.tags,
            sphere = EXCLUDED.sphere,
            content_hash = EXCLUDED.content_hash,
            effective_date = COALESCE(EXCLUDED.effective_date, native_pages.effective_date),
            deleted_at = NULL,
            updated_at = clock_timestamp()
          RETURNING *`;

        await tx`
          UPDATE native_page_versions
          SET tx_to = clock_timestamp(),
              valid_to = COALESCE(valid_to, clock_timestamp())
          WHERE source_id = ${sourceId} AND slug = ${slug} AND tx_to IS NULL`;

        await tx`
          INSERT INTO native_page_versions (
            source_id, slug, title, type, compiled_truth, timeline, frontmatter, tags, content_hash, valid_from, valid_to, tx_from
          ) VALUES (
            ${sourceId}, ${slug}, ${parsed.title}, ${parsed.type}, ${parsed.compiledTruth},
            ${String(savedPage.timeline ?? "")},
            ${tx.json(parsed.frontmatter as unknown as postgres.JSONValue)},
            ${tx.json(mergedTags as unknown as postgres.JSONValue)},
            ${contentHash}, ${validFrom}, ${validTo}, clock_timestamp()
          )`;

        const pageId = Number(savedPage.id);
        await tx`DELETE FROM native_chunks WHERE page_id = ${pageId}`;
        await tx`UPDATE native_temporal_edges SET tx_to = clock_timestamp(), valid_to = COALESCE(valid_to, clock_timestamp()) WHERE source_slug = ${slug} AND origin = 'extracted' AND tx_to IS NULL`;

        const discoveredTargets = new Set<string>();
        const chunkInserts: Array<Promise<unknown>> = [];
        for (const chunk of chunks) {
          const sig = extractGraphSignals(chunk.text);
          const vec = embedText64(`${parsed.title}\n${chunk.text}`);
          const chunkId = `nck_${sha256Hex(`${pageId}:${chunk.index}:${contentHash}`).slice(0, 24)}`;
          if (hasVector) {
            chunkInserts.push(tx`
              INSERT INTO native_chunks (
                id, page_id, slug, sphere, chunk_index, char_offset, char_length, chunk_text, entities, wiki_links, embedding_64, embedding
              ) VALUES (
                ${chunkId}, ${pageId}, ${slug}, ${sphere}, ${chunk.index}, ${chunk.offset}, ${chunk.length}, ${chunk.text},
                ${tx.json(sig.entities)}, ${tx.json(sig.wiki_links)}, ${tx.json(vec)}, ${vectorSqlLiteral(vec)}::vector
              )`);
          } else {
            chunkInserts.push(tx`
              INSERT INTO native_chunks (
                id, page_id, slug, sphere, chunk_index, char_offset, char_length, chunk_text, entities, wiki_links, embedding_64
              ) VALUES (
                ${chunkId}, ${pageId}, ${slug}, ${sphere}, ${chunk.index}, ${chunk.offset}, ${chunk.length}, ${chunk.text},
                ${tx.json(sig.entities)}, ${tx.json(sig.wiki_links)}, ${tx.json(vec)}
              )`);
          }
          for (const targetSlug of sig.wiki_links) {
            if (targetSlug !== slug) discoveredTargets.add(targetSlug);
          }
        }
        await Promise.all(chunkInserts);

        const edgeInserts: Array<Promise<unknown>> = [];
        for (const targetSlug of discoveredTargets) {
          const edgeId = `ned_${randomBytes(10).toString("base64url")}`;
          edgeInserts.push(tx`
            INSERT INTO native_temporal_edges (id, source_slug, target_key, relation, weight, sphere, origin, valid_from, valid_to, tx_from)
            VALUES (${edgeId}, ${slug}, ${targetSlug}, 'body', 1.0, ${sphere}, 'extracted', ${validFrom}, ${validTo}, clock_timestamp())`);
        }
        await Promise.all(edgeInserts);

        return toolJson({
          slug,
          content_hash: contentHash,
          version: contentHash,
          status: "created_or_updated",
          chunks: chunks.length,
        });
      });
    }));
  }

  async function getPage(args: Record<string, unknown>) {
    const slug = normalizeSlug(args.slug);
    if (!slug) return toolErr("page_not_found: empty slug");
    const asOf = typeof args.as_of === "string" && args.as_of.trim() ? new Date(args.as_of) : null;

    return runDb(async db => {
      if (asOf && !Number.isNaN(asOf.getTime())) {
        const versions = await db`
          SELECT * FROM native_page_versions
          WHERE source_id = 'default' AND slug = ${slug}
            AND tx_from <= ${asOf} AND (tx_to IS NULL OR tx_to > ${asOf})
            AND valid_from <= ${asOf} AND (valid_to IS NULL OR valid_to > ${asOf})
          ORDER BY tx_from DESC LIMIT 1`;
        const ver = versions[0];
        if (!ver) return toolErr(`page_not_found: ${slug}`);
        return toolJson({
          id: Number(ver.id),
          slug: String(ver.slug),
          type: String(ver.type),
          title: String(ver.title),
          compiled_truth: String(ver.compiled_truth),
          content_hash: String(ver.content_hash),
          timeline: String(ver.timeline ?? ""),
          frontmatter: ver.frontmatter ?? {},
          tags: Array.isArray(ver.tags) ? ver.tags : [],
          links: [],
          as_of: asOf.toISOString(),
          created_at: new Date(ver.tx_from).toISOString(),
          updated_at: new Date(ver.tx_from).toISOString(),
        });
      }

      const rows = await db`
        SELECT * FROM native_pages
        WHERE source_id = 'default' AND slug = ${slug} AND deleted_at IS NULL
        LIMIT 1`;
      const page = rows[0];
      if (!page) return toolErr(`page_not_found: ${slug}`);

      const nowMs = Date.now();
      const prevTs: number[] = Array.isArray(page.access_timestamps)
        ? page.access_timestamps.map(Number).filter(Number.isFinite)
        : [];
      const nextTs = [...prevTs.slice(-(DEFAULT_MAX_TIMESTAMPS - 1)), nowMs];
      await db`
        UPDATE native_pages
        SET access_timestamps = ${db.json(nextTs)},
            access_count = access_count + 1,
            last_accessed_at = now()
        WHERE id = ${page.id}`.catch(() => {});

      const edges = await db`
        SELECT target_key, relation, valid_from, valid_to
        FROM native_temporal_edges
        WHERE source_slug = ${slug} AND tx_to IS NULL
        ORDER BY valid_from DESC LIMIT 32`.catch(() => []);

      return toolJson({
        id: Number(page.id),
        slug: String(page.slug),
        type: String(page.type),
        title: String(page.title),
        compiled_truth: String(page.compiled_truth),
        content_hash: String(page.content_hash),
        timeline: String(page.timeline ?? ""),
        frontmatter: page.frontmatter ?? {},
        tags: Array.isArray(page.tags) ? page.tags : [],
        links: edges.map(e => ({ target: String(e.target_key), relation: String(e.relation) })),
        effective_date: page.effective_date ? String(page.effective_date) : null,
        created_at: new Date(page.created_at).toISOString(),
        updated_at: new Date(page.updated_at).toISOString(),
      });
    });
  }

  async function listPages(args: Record<string, unknown>) {
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 25));
    const offset = Math.max(0, Number(args.offset) || 0);
    const tag = typeof args.tag === "string" && args.tag.trim() ? args.tag.trim().toLowerCase() : null;
    const sort = typeof args.sort === "string" ? args.sort : "updated_desc";
    const orderClause = sort === "updated_asc"
      ? "updated_at ASC, slug ASC"
      : sort === "created_desc"
        ? "created_at DESC, slug ASC"
        : sort === "slug"
          ? "slug ASC"
          : "updated_at DESC, slug ASC";

    return runDb(async db => {
      const rows = tag
        ? await db`
            SELECT id, slug, title, type, source_id, tags, sphere, content_hash, updated_at, created_at
            FROM native_pages
            WHERE source_id = 'default' AND deleted_at IS NULL
              AND NOT (slug LIKE 'test/%' OR slug LIKE 'attachments/%' OR slug LIKE '.raw/%')
              AND tags @> ${db.json([tag])}
            ORDER BY ${db.unsafe(orderClause)}
            LIMIT ${limit} OFFSET ${offset}`
        : await db`
            SELECT id, slug, title, type, source_id, tags, sphere, content_hash, updated_at, created_at
            FROM native_pages
            WHERE source_id = 'default' AND deleted_at IS NULL
              AND NOT (slug LIKE 'test/%' OR slug LIKE 'attachments/%' OR slug LIKE '.raw/%')
            ORDER BY ${db.unsafe(orderClause)}
            LIMIT ${limit} OFFSET ${offset}`;
      return toolJson(rows.map((r: any) => ({
        slug: String(r.slug),
        title: String(r.title || r.slug),
        type: String(r.type || "note"),
        source_id: String(r.source_id || "default"),
        tags: Array.isArray(r.tags) ? r.tags : [],
        content_hash: String(r.content_hash),
        updated_at: new Date(r.updated_at).toISOString(),
        created_at: new Date(r.created_at).toISOString(),
      })));
    });
  }

  async function search(args: Record<string, unknown>) {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return toolJson([]);
    const limit = Math.max(1, Math.min(25, Number(args.limit) || 10));
    const tag = typeof args.tag === "string" && args.tag.trim() ? args.tag.trim().toLowerCase() : null;
    const asOfRaw = typeof args.as_of === "string" && args.as_of.trim() ? new Date(args.as_of) : null;
    const validAtMs = asOfRaw && !Number.isNaN(asOfRaw.getTime()) ? asOfRaw.getTime() : Date.now();
    const allowedSpheres = currentContext()?.token.spheres ?? ["all"];

    return runDb(async (db, hasVector) => {
      const qVec = embedText64(query);
      const qLit = vectorSqlLiteral(qVec);
      const tsTerms = query.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [];
      const orTsQuery = [...new Set(tsTerms)].slice(0, 12).join(" | ");
      const ftsRows = orTsQuery.length > 0
        ? await db`
            SELECT
              c.id AS chunk_id,
              c.page_id,
              c.slug,
              c.sphere,
              c.char_offset,
              c.char_length,
              c.chunk_text,
              c.entities,
              c.embedding_64,
              p.title,
              p.type,
              p.tags,
              p.content_hash,
              p.updated_at,
              p.effective_date,
              p.access_timestamps,
              (
                ts_rank_cd(to_tsvector('simple', c.chunk_text), to_tsquery('simple', ${orTsQuery})) +
                CASE WHEN strpos(lower(p.title), lower(${query})) > 0 THEN 0.5 ELSE 0.0 END
              ) AS lex_score
            FROM native_chunks c
            JOIN native_pages p ON p.id = c.page_id
            WHERE p.source_id = 'default'
              AND p.deleted_at IS NULL
              AND to_tsvector('simple', c.chunk_text) @@ to_tsquery('simple', ${orTsQuery})
              AND NOT (p.slug LIKE 'test/%' OR p.slug LIKE 'attachments/%' OR p.slug LIKE '.raw/%')
              AND (${tag}::text IS NULL OR p.tags @> ${db.json(tag ? [tag] : [])})
            ORDER BY lex_score DESC, p.updated_at DESC
            LIMIT 40`
        : [];

      const mergedRows: any[] = [...ftsRows];
      const seen = new Set(mergedRows.map(r => String(r.chunk_id)));

      if (ftsRows.length < 10) {
        const fallbackRows = await db`
          SELECT
            c.id AS chunk_id,
            c.page_id,
            c.slug,
            c.sphere,
            c.char_offset,
            c.char_length,
            c.chunk_text,
            c.entities,
            c.embedding_64,
            p.title,
            p.type,
            p.tags,
            p.content_hash,
            p.updated_at,
            p.effective_date,
            p.access_timestamps,
            CASE WHEN strpos(lower(p.title || ' ' || c.chunk_text), lower(${query})) > 0 THEN 0.5 ELSE 0.1 END AS lex_score
          FROM native_chunks c
          JOIN native_pages p ON p.id = c.page_id
          WHERE p.source_id = 'default'
            AND p.deleted_at IS NULL
            AND (strpos(lower(p.title), lower(${query})) > 0 OR strpos(lower(c.chunk_text), lower(${query})) > 0)
            AND NOT (p.slug LIKE 'test/%' OR p.slug LIKE 'attachments/%' OR p.slug LIKE '.raw/%')
            AND (${tag}::text IS NULL OR p.tags @> ${db.json(tag ? [tag] : [])})
          ORDER BY p.updated_at DESC
          LIMIT 25`;
        for (const r of fallbackRows) {
          if (!seen.has(String(r.chunk_id))) {
            seen.add(String(r.chunk_id));
            mergedRows.push(r);
          }
        }
      }

      if (hasVector) {
        const vecRows = await db`
          SELECT
            c.id AS chunk_id,
            c.page_id,
            c.slug,
            c.sphere,
            c.char_offset,
            c.char_length,
            c.chunk_text,
            c.entities,
            c.embedding_64,
            p.title,
            p.type,
            p.tags,
            p.content_hash,
            p.updated_at,
            p.effective_date,
            p.access_timestamps,
            (1.0 - (c.embedding <=> ${qLit}::vector)) * 0.4 AS lex_score
          FROM native_chunks c
          JOIN native_pages p ON p.id = c.page_id
          WHERE p.source_id = 'default' AND p.deleted_at IS NULL AND c.embedding IS NOT NULL
            AND NOT (p.slug LIKE 'test/%' OR p.slug LIKE 'attachments/%' OR p.slug LIKE '.raw/%')
            AND (${tag}::text IS NULL OR p.tags @> ${db.json(tag ? [tag] : [])})
          ORDER BY c.embedding <=> ${qLit}::vector ASC
          LIMIT 25`.catch(() => []);
        for (const r of vecRows) {
          if (!seen.has(String(r.chunk_id))) {
            seen.add(String(r.chunk_id));
            mergedRows.push(r);
          }
        }
      } else if (mergedRows.length < 10) {
        const recentRows = await db`
          SELECT
            c.id AS chunk_id,
            c.page_id,
            c.slug,
            c.sphere,
            c.char_offset,
            c.char_length,
            c.chunk_text,
            c.entities,
            c.embedding_64,
            p.title,
            p.type,
            p.tags,
            p.content_hash,
            p.updated_at,
            p.effective_date,
            p.access_timestamps,
            0.0 AS lex_score
          FROM native_chunks c
          JOIN native_pages p ON p.id = c.page_id
          WHERE p.source_id = 'default' AND p.deleted_at IS NULL
            AND NOT (p.slug LIKE 'test/%' OR p.slug LIKE 'attachments/%' OR p.slug LIKE '.raw/%')
            AND (${tag}::text IS NULL OR p.tags @> ${db.json(tag ? [tag] : [])})
          ORDER BY p.updated_at DESC
          LIMIT 25`;
        for (const r of recentRows) {
          if (!seen.has(String(r.chunk_id))) {
            seen.add(String(r.chunk_id));
            mergedRows.push(r);
          }
        }
      }

      if (!mergedRows.length) return toolJson([]);

      const slugs = [...new Set(mergedRows.map(r => String(r.slug)))];
      const edgeRows = await db`
        SELECT source_slug, target_key, relation, weight, valid_from, valid_to, tx_from, tx_to
        FROM native_temporal_edges
        WHERE source_slug IN ${db(slugs)} OR target_key IN ${db(slugs)}
        LIMIT 250`.catch(() => []);

      const rowByChunkId = new Map<string, any>();
      const nodes: GraphPassageNode[] = mergedRows.map(r => {
        const chunkId = String(r.chunk_id);
        rowByChunkId.set(chunkId, r);
        const vec64 = Array.isArray(r.embedding_64) ? r.embedding_64.map(Number) : [];
        const vecBoost = vec64.length === 64 ? Math.max(0, cosineSimilarity64(qVec, vec64)) * 0.25 : 0;
        const topicRoot = String(r.slug).includes("/") ? String(r.slug).split("/").slice(0, 2).join("/") : String(r.slug);
        return {
          id: chunkId,
          slug: String(r.slug),
          sphere: String(r.sphere || "general"),
          tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
          text: String(r.chunk_text ?? ""),
          topic: topicRoot,
          lexical_score: Number(r.lex_score ?? 0) + vecBoost,
          access_timestamps_ms: Array.isArray(r.access_timestamps) ? r.access_timestamps.map(Number).filter(Number.isFinite) : [],
        };
      });

      const edges: BiTemporalEdgeInput[] = edgeRows.map((e: any) => ({
        source_slug: String(e.source_slug),
        target_key: String(e.target_key),
        relation: String(e.relation),
        weight: Number(e.weight ?? 1),
        valid_from_ms: new Date(e.valid_from).getTime(),
        valid_to_ms: e.valid_to ? new Date(e.valid_to).getTime() : null,
        tx_from_ms: new Date(e.tx_from).getTime(),
        tx_to_ms: e.tx_to ? new Date(e.tx_to).getTime() : null,
      }));

      const nowMs = Date.now();
      const graphOut = rankMemoryGraph({
        query,
        allowed_spheres: [...allowedSpheres],
        now_ms: nowMs,
        valid_at_ms: validAtMs,
        tx_at_ms: validAtMs,
        nodes,
        edges,
      });

      const packCandidates = graphOut.ranked.slice(0, Math.min(25, limit * 3)).map(item => {
        const raw = rowByChunkId.get(item.id);
        const chunkText = String(raw?.chunk_text ?? "");
        const entities: string[] = Array.isArray(raw?.entities) ? raw.entities.map(String) : [];
        const slug = String(item.slug);
        const topic = slug.includes("/") ? slug.split("/").slice(0, 2).join("/") : slug;
        const payload = {
          slug,
          title: String(raw?.title ?? slug),
          chunk_text: chunkText.slice(0, 280),
        };
        return {
          id: item.id,
          topic,
          score: item.total_score,
          byte_cost: Buffer.byteLength(JSON.stringify(payload), "utf8") + 64,
          entities,
        };
      });

      const packed = packSubmodularRecall(packCandidates, Math.max(4096, limit * 360));
      const rankById = new Map(graphOut.ranked.map(r => [r.id, r]));
      const selectedIds = packed.selected_ids.slice(0, limit);
      const winnerPageIds = [...new Set(
        selectedIds
          .map(id => Number(rowByChunkId.get(id)?.page_id))
          .filter(n => Number.isFinite(n) && n > 0),
      )];
      const truthByPageId = new Map<number, string>();
      if (winnerPageIds.length > 0) {
        const truthRows = await db`
          SELECT id, compiled_truth FROM native_pages WHERE id IN ${db(winnerPageIds)}`;
        for (const tr of truthRows) {
          truthByPageId.set(Number(tr.id), String(tr.compiled_truth ?? ""));
        }
      }
      const results = selectedIds.map(id => {
        const raw = rowByChunkId.get(id);
        const rank = rankById.get(id)!;
        const compiledTruth = truthByPageId.get(Number(raw.page_id)) ?? String(raw.chunk_text ?? "");
        const bodyHash = sha256Hex(compiledTruth);
        const citation = buildExtractiveCitation(
          compiledTruth,
          bodyHash,
          String(raw.chunk_text ?? ""),
          Number(raw.char_offset ?? 0),
          query,
        );
        const citedExcerpt = citation
          ? compiledTruth.slice(citation.offset, citation.offset + citation.length)
          : String(raw.chunk_text ?? "");
        return {
          slug: String(raw.slug),
          page_id: Number(raw.page_id),
          title: String(raw.title || raw.slug),
          type: String(raw.type || "note"),
          tags: Array.isArray(raw.tags) ? raw.tags : [],
          chunk_text: citedExcerpt,
          score: rank.total_score,
          ppr_score: rank.ppr_score,
          actr_score: rank.actr_score,
          vector_score: rank.vector_score,
          superseded: rank.superseded,
          source_id: "default",
          updated_at: new Date(raw.updated_at).toISOString(),
          effective_date: raw.effective_date ? String(raw.effective_date) : new Date(raw.updated_at).toISOString().slice(0, 10),
          ...(citation ? { recall_passage: citation } : {}),
        };
      });

      return toolJson(results);
    });
  }

  async function addTag(args: Record<string, unknown>) {
    const slug = normalizeSlug(args.slug);
    const tag = typeof args.tag === "string" ? args.tag.trim().toLowerCase() : "";
    if (!slug || !tag) return toolErr("add_tag requires slug and tag");
    return withMemoryWriteLock(() => runDb(async db => {
      const rows = await db`SELECT id, tags FROM native_pages WHERE source_id = 'default' AND slug = ${slug} AND deleted_at IS NULL`;
      if (!rows[0]) return toolErr(`page_not_found: ${slug}`);
      const tags: string[] = Array.isArray(rows[0].tags) ? rows[0].tags.map(String) : [];
      if (!tags.includes(tag)) tags.push(tag);
      await db`UPDATE native_pages SET tags = ${db.json(tags)}, updated_at = clock_timestamp() WHERE id = ${rows[0].id}`;
      return toolJson({ ok: true, slug, tags });
    }));
  }

  async function addLink(args: Record<string, unknown>) {
    const source = normalizeSlug(args.from ?? args.source);
    const target = normalizeSlug(args.to ?? args.target);
    const relation = typeof args.relation === "string" && args.relation.trim() ? args.relation.trim().toLowerCase() : "mentions";
    if (!source || !target) return toolErr("add_link requires source/from and target/to");
    const validFrom = typeof args.valid_from === "string" ? new Date(args.valid_from) : new Date();
    const validTo = typeof args.valid_to === "string" ? new Date(args.valid_to) : null;
    const sphere = inferSphereForSlug(source);

    return withMemoryWriteLock(() => runDb(async db => {
      return db.begin(async txRaw => {
        const tx = txRaw as unknown as postgres.Sql;
        const edgeId = `ned_${randomBytes(10).toString("base64url")}`;
        await tx`
          INSERT INTO native_temporal_edges (id, source_slug, target_key, relation, weight, sphere, origin, valid_from, valid_to, tx_from)
          VALUES (${edgeId}, ${source}, ${target}, ${relation}, ${Number(args.weight) || 1.0}, ${sphere}, 'explicit', ${validFrom}, ${validTo}, clock_timestamp())`;
        if (relation === "supersede" || relation === "contradict") {
          await tx`
            UPDATE native_temporal_edges
            SET valid_to = COALESCE(valid_to, ${validFrom}),
                tx_to = CASE WHEN source_slug = ${target} THEN COALESCE(tx_to, clock_timestamp()) ELSE tx_to END
            WHERE target_key = ${target} AND relation IN ('mentions', 'body', 'refine') AND tx_to IS NULL`;
        }
        return toolJson({ ok: true, id: edgeId, source, target, relation });
      });
    }));
  }

  async function addTimelineEntry(args: Record<string, unknown>) {
    const slug = normalizeSlug(args.slug);
    const summary = typeof args.summary === "string" ? args.summary.trim() : "";
    if (!slug || !summary) return toolErr("add_timeline_entry requires slug and summary");
    const date = typeof args.date === "string" && args.date.trim() ? args.date.trim() : new Date().toISOString().slice(0, 10);
    const source = typeof args.source === "string" && args.source.trim() ? ` (${args.source.trim()})` : "";
    const line = `- ${date} — ${summary}${source}`;

    return withMemoryWriteLock(() => runDb(async db => {
      const rows = await db`SELECT id, timeline FROM native_pages WHERE source_id = 'default' AND slug = ${slug} AND deleted_at IS NULL`;
      if (!rows[0]) {
        const body = `# ${slug}\n\nTimeline started on ${date}.`;
        const sphere = inferSphereForSlug(slug);
        await db`
          INSERT INTO native_pages (source_id, slug, type, title, compiled_truth, timeline, sphere, content_hash)
          VALUES ('default', ${slug}, 'project', ${slug}, ${body}, ${line}, ${sphere}, ${sha256Hex(body)})`;
        return toolJson({ ok: true, slug, entry: line });
      }
      const prior = String(rows[0].timeline ?? "").trim();
      const updated = prior ? `${prior}\n${line}` : line;
      await db`UPDATE native_pages SET timeline = ${updated}, updated_at = clock_timestamp() WHERE id = ${rows[0].id}`;
      return toolJson({ ok: true, slug, entry: line });
    }));
  }

  async function deletePage(args: Record<string, unknown>) {
    const slug = normalizeSlug(args.slug);
    if (!slug) return toolErr("page_not_found: empty slug");
    return withMemoryWriteLock(() => runDb(async db => {
      const rows = await db`SELECT id, deleted_at FROM native_pages WHERE source_id = 'default' AND slug = ${slug}`;
      if (!rows[0]) return toolErr(`page_not_found: ${slug}`);
      if (rows[0].deleted_at) return toolJson({ status: "already_soft_deleted", slug });
      await db`UPDATE native_pages SET deleted_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = ${rows[0].id}`;
      return toolJson({ status: "soft_deleted", slug });
    }));
  }

  async function restorePage(args: Record<string, unknown>) {
    const slug = normalizeSlug(args.slug);
    if (!slug) return toolErr("page_not_found: empty slug");
    return withMemoryWriteLock(() => runDb(async (db, hasVector) => {
      const rows = await db`
        SELECT id, slug, title, sphere, compiled_truth
        FROM native_pages
        WHERE source_id = 'default' AND slug = ${slug}`;
      if (!rows[0]) return toolErr(`page_not_found: ${slug}`);
      const pageId = Number(rows[0].id);
      await db`UPDATE native_pages SET deleted_at = NULL, updated_at = clock_timestamp() WHERE id = ${pageId}`;
      const chunkCount = Number((await db`SELECT count(*)::int AS n FROM native_chunks WHERE page_id = ${pageId}`)[0]?.n ?? 0);
      const compiledTruth = String(rows[0].compiled_truth ?? "");
      if (chunkCount === 0 && compiledTruth.trim()) {
        await indexNativeChunks(db, hasVector, {
          pageId,
          slug: String(rows[0].slug),
          title: String(rows[0].title ?? slug),
          sphere: String(rows[0].sphere ?? "general"),
          compiledTruth,
        });
      }
      return toolJson({ status: "restored", slug });
    }));
  }

  return {
    async listTools() {
      return { tools: NATIVE_TOOL_DEFS };
    },
    async callTool(request: { name: string; arguments?: Record<string, unknown> }) {
      const args = request.arguments ?? {};
      switch (request.name) {
        case "search": return search(args);
        case "get_page": return getPage(args);
        case "list_pages": return listPages(args);
        case "put_page": return putPage(args);
        case "add_tag": return addTag(args);
        case "add_link": return addLink(args);
        case "add_timeline_entry": return addTimelineEntry(args);
        case "delete_page": return deletePage(args);
        case "restore_page": return restorePage(args);
        default: return toolErr(`Unknown tool: ${request.name}`);
      }
    },
    async ensureSchema() {
      return runDb(async (_db, hasVector) => ({ hasVector }));
    },
  };
}

/**
 * Nightly zero-AI MemCell -> MemScene consolidation (ADR D11 / Phase 3):
 * clusters active memory cells strictly *within* each logical sphere so personal,
 * work, and project scenes never merge across compartment boundaries.
 */
export async function consolidateMemScenes(
  org: BrainOrg,
  options: { db?: postgres.Sql; now?: Date } = {},
): Promise<{ scenesConsolidated: number; cellsProcessed: number; supersededFacts: number }> {
  const exec = async (db: postgres.Sql) => {
    await ensureNativeMemorySchema(db, options.db ? undefined : org.brainDb);
    const pages = await db`
      SELECT p.id, p.slug, p.title, p.sphere, p.compiled_truth, c.entities
      FROM native_pages p
      LEFT JOIN native_chunks c ON c.page_id = p.id AND c.chunk_index = 0
      WHERE p.source_id = 'default' AND p.deleted_at IS NULL
        AND NOT (p.slug LIKE 'meta/%' OR p.slug LIKE 'test/%')
      ORDER BY p.updated_at DESC
      LIMIT 400`;

    const edges = await db`
      SELECT source_slug, target_key, relation, valid_to, tx_to
      FROM native_temporal_edges
      LIMIT 1000`.catch(() => []);

    const supersededFacts = edges.filter((e: any) =>
      e.relation === "supersede" || e.relation === "contradict" || e.valid_to !== null || e.tx_to !== null,
    ).length;

    // Partition strictly by sphere first (never mix spheres inside a scene!)
    const bySphereTopic = new Map<string, {
      sphere: string;
      topicSlug: string;
      cells: Array<{ slug: string; title: string; summaryLine: string; entities: string[] }>;
    }>();

    for (const p of pages) {
      const slug = String(p.slug);
      const sphere = String(p.sphere || inferSphereForSlug(slug));
      const parts = slug.split("/");
      const topicSlug = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
      const key = `${sphere}::${topicSlug}`;
      const bucket = bySphereTopic.get(key) ?? { sphere, topicSlug, cells: [] };
      const truth = String(p.compiled_truth ?? "").replace(/^#.*\n+/, "").trim();
      const firstLine = truth.split(/\r?\n/).find(l => l.trim())?.trim() ?? "";
      bucket.cells.push({
        slug,
        title: String(p.title || slug),
        summaryLine: firstLine.slice(0, 140),
        entities: Array.isArray(p.entities) ? p.entities.map(String) : [],
      });
      bySphereTopic.set(key, bucket);
    }

    let scenesConsolidated = 0;
    const now = options.now ?? new Date();
    for (const bucket of bySphereTopic.values()) {
      const allEntities = [...new Set(bucket.cells.flatMap(c => c.entities))].slice(0, 16);
      const cellIds = bucket.cells.map(c => c.slug);
      const sceneId = `msc_${sha256Hex(`${bucket.sphere}:${bucket.topicSlug}`).slice(0, 20)}`;
      const title = `${bucket.topicSlug} (${bucket.sphere})`;
      const summary = bucket.cells
        .slice(0, 4)
        .map(c => `${c.title}: ${c.summaryLine}`)
        .join(" | ")
        .slice(0, 600);
      await db`
        INSERT INTO native_mem_scenes (
          id, sphere, topic_slug, title, summary, cell_ids, entities, active_facts, superseded_facts, consolidated_at
        ) VALUES (
          ${sceneId}, ${bucket.sphere}, ${bucket.topicSlug}, ${title}, ${summary},
          ${db.json(cellIds)}, ${db.json(allEntities)}, ${bucket.cells.length}, ${supersededFacts}, ${now}
        )
        ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title,
          summary = EXCLUDED.summary,
          cell_ids = EXCLUDED.cell_ids,
          entities = EXCLUDED.entities,
          active_facts = EXCLUDED.active_facts,
          superseded_facts = EXCLUDED.superseded_facts,
          consolidated_at = EXCLUDED.consolidated_at`;
      scenesConsolidated++;
    }

    return {
      scenesConsolidated,
      cellsProcessed: pages.length,
      supersededFacts,
    };
  };

  return options.db ? exec(options.db) : usingOrgPool(org.brainDb, exec);
}
