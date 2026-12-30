/**
 * HTTP routes for Cloud Docs vector indexing, hybrid search, and Wiki index generation.
 *
 * Mounted on `/api` BEFORE `createCloudDocsRoutes` so `/cloud-docs/search` and
 * `/cloud-docs/index-status` are never shadowed by `/cloud-docs/:id`.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import {
  CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
  CLOUD_DOC_BACKFILL_DEFAULT_LIMIT,
  CLOUD_DOC_BACKFILL_MAX_LIMIT,
  CLOUD_DOC_EFFECTIVE_SEARCH_MODES,
  CLOUD_DOC_INDEX_STATUS_SUBPATH,
  CLOUD_DOC_REINDEX_SUBPATH,
  CLOUD_DOC_ROOT_FOLDER_KEY,
  CLOUD_DOC_SEARCH_DEFAULT_LIMIT,
  CLOUD_DOC_SEARCH_DEFAULT_MAX_CHUNKS_PER_DOC,
  CLOUD_DOC_SEARCH_ERROR_CODES,
  CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC,
  CLOUD_DOC_SEARCH_MAX_LIMIT,
  CLOUD_DOC_SEARCH_MAX_QUERY_CHARS,
  CLOUD_DOC_SEARCH_MODES,
  CLOUD_DOC_SEARCH_MODE_VALUES,
  CLOUD_DOC_SEARCH_SUBPATH,
  CLOUD_DOC_SEARCH_VISIBILITY,
  CLOUD_DOC_VECTOR_INDEX_STATUSES,
  CLOUD_DOC_WIKI_ACTIONS,
  CLOUD_DOC_WIKI_INDEX_SUBPATH,
  type CloudDocReindexResponse,
  type CloudDocReindexResult,
} from '../../../shared/cloud-doc-search.js';
import {
  CLOUD_DOCS_HISTORY_ISOLATED_HEADER,
  CLOUD_DOCS_SESSION_NAME_HEADER,
} from '../../../shared/cloud-docs.js';
import {
  resolveCloudDocAccess,
  resolveCloudDocFolderAccess,
} from '../db/cloud-docs.js';
import type { Env } from '../env.js';
import { listSharedSessionAudienceUserIds } from '../security/server-share-boundary.js';
import type { CloudDocStorage } from '../storage/cloud-doc-storage.js';
import {
  getCloudDocIndexStatus,
  indexCloudDocById,
  resolveAccessibleCloudDocsForSearch,
  searchCloudDocChunks,
  type CloudDocSharedSessionAudience,
} from '../cloud-docs/vector-index.js';
import { generateFolderWikiIndex } from '../cloud-docs/wiki-index.js';
import { resolveRegularUserAuth, type RegularUserAuthContext } from './cloud-docs.js';

const searchBodySchema = z.object({
  query: z.string().trim().min(1).max(CLOUD_DOC_SEARCH_MAX_QUERY_CHARS),
  folderId: z.string().trim().max(128).nullable().optional(),
  mode: z.enum(CLOUD_DOC_SEARCH_MODE_VALUES).optional(),
  limit: z.number().int().min(1).max(CLOUD_DOC_SEARCH_MAX_LIMIT).optional(),
  maxChunksPerDoc: z.number().int().min(1).max(CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC).optional(),
}).strict();

const reindexBodySchema = z.object({
  force: z.boolean().optional(),
  limit: z.number().int().min(1).max(CLOUD_DOC_BACKFILL_MAX_LIMIT).optional(),
}).strict();

const wikiIndexBodySchema = z.object({
  name: z.string().trim().min(1).max(512).optional(),
}).strict();

function parseOptionalInt(raw: string | undefined, min: number, max: number, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

async function resolveSharedAudience(
  env: Env,
  auth: RegularUserAuthContext,
  headers: Headers,
): Promise<{ ok: true; audience?: CloudDocSharedSessionAudience } | { ok: false }> {
  if (!auth.serverId) return { ok: true };
  if (headers.get(CLOUD_DOCS_HISTORY_ISOLATED_HEADER) === '1') return { ok: true };
  try {
    const res = await listSharedSessionAudienceUserIds(
      env.DB,
      auth.serverId,
      headers.get(CLOUD_DOCS_SESSION_NAME_HEADER) ?? undefined,
    );
    if (!res.ownerUserId) {
      return { ok: false };
    }
    return {
      ok: true,
      audience: {
        ownerUserId: res.ownerUserId,
        actingUserId: auth.userId,
        collaboratorUserIds: res.collaboratorUserIds,
      },
    };
  } catch {
    return { ok: false };
  }
}

function summarizeReindexResults(results: CloudDocReindexResult[]): CloudDocReindexResponse {
  let indexed = 0;
  let lexicalOnly = 0;
  let skipped = 0;
  let failed = 0;
  for (const r of results) {
    if (r.status === CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED) indexed += 1;
    else if (r.status === CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY) lexicalOnly += 1;
    else if (r.status === CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED) failed += 1;
    else skipped += 1;
  }
  return { ok: true, results, indexed, lexicalOnly, skipped, failed };
}

export function createCloudDocSearchRoutes(storage: CloudDocStorage) {
  const routes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

  // ── GET /api/cloud-docs/search ──────────────────────────────────────────────
  routes.get(`/cloud-docs${CLOUD_DOC_SEARCH_SUBPATH}`, async (c): Promise<Response> => {
    const auth = await resolveRegularUserAuth(c);
    if (auth instanceof Response) return auth;

    const rawQuery = (c.req.query('q') ?? c.req.query('query') ?? '').trim();
    if (!rawQuery) {
      return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.QUERY_REQUIRED }, 400);
    }
    const modeParam = c.req.query('mode')?.trim();
    const mode = modeParam && (CLOUD_DOC_SEARCH_MODE_VALUES as readonly string[]).includes(modeParam)
      ? modeParam as (typeof CLOUD_DOC_SEARCH_MODE_VALUES)[number]
      : undefined;
    if (modeParam && !mode) {
      return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.INVALID_MODE }, 400);
    }

    const folderId = c.req.query('folderId')?.trim() || undefined;
    const limit = parseOptionalInt(c.req.query('limit'), 1, CLOUD_DOC_SEARCH_MAX_LIMIT, CLOUD_DOC_SEARCH_DEFAULT_LIMIT);
    const maxChunksPerDoc = parseOptionalInt(
      c.req.query('maxChunksPerDoc'),
      1,
      CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC,
      CLOUD_DOC_SEARCH_DEFAULT_MAX_CHUNKS_PER_DOC,
    );

    const audRes = await resolveSharedAudience(c.env, auth, c.req.raw.headers);
    if (!audRes.ok) {
      return c.json({
        query: rawQuery.slice(0, CLOUD_DOC_SEARCH_MAX_QUERY_CHARS),
        requestedMode: mode ?? CLOUD_DOC_SEARCH_MODES.HYBRID,
        effectiveMode: CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL_FALLBACK,
        embeddingAvailable: false,
        visibility: CLOUD_DOC_SEARCH_VISIBILITY.SHARED_COMMON,
        audienceDigest: CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
        totalAccessibleDocs: 0,
        hits: [],
      });
    }

    const result = await searchCloudDocChunks(c.env.DB, {
      userId: auth.userId,
      query: rawQuery,
      folderId,
      mode,
      limit,
      maxChunksPerDoc,
      sharedAudience: audRes.audience,
    });
    return c.json(result);
  });

  // ── POST /api/cloud-docs/search ─────────────────────────────────────────────
  routes.post(`/cloud-docs${CLOUD_DOC_SEARCH_SUBPATH}`, async (c): Promise<Response> => {
    const auth = await resolveRegularUserAuth(c);
    if (auth instanceof Response) return auth;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.INVALID_JSON }, 400);
    }
    const parsed = searchBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.INVALID_PAYLOAD, details: parsed.error.flatten() }, 400);
    }

    const audRes = await resolveSharedAudience(c.env, auth, c.req.raw.headers);
    if (!audRes.ok) {
      return c.json({
        query: parsed.data.query,
        requestedMode: parsed.data.mode ?? CLOUD_DOC_SEARCH_MODES.HYBRID,
        effectiveMode: CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL_FALLBACK,
        embeddingAvailable: false,
        visibility: CLOUD_DOC_SEARCH_VISIBILITY.SHARED_COMMON,
        audienceDigest: CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
        totalAccessibleDocs: 0,
        hits: [],
      });
    }

    const result = await searchCloudDocChunks(c.env.DB, {
      userId: auth.userId,
      query: parsed.data.query,
      folderId: parsed.data.folderId,
      mode: parsed.data.mode,
      limit: parsed.data.limit,
      maxChunksPerDoc: parsed.data.maxChunksPerDoc,
      sharedAudience: audRes.audience,
    });
    return c.json(result);
  });

  // ── GET /api/cloud-docs/index-status ────────────────────────────────────────
  routes.get(`/cloud-docs${CLOUD_DOC_INDEX_STATUS_SUBPATH}`, async (c): Promise<Response> => {
    const auth = await resolveRegularUserAuth(c);
    if (auth instanceof Response) return auth;

    const folderId = c.req.query('folderId')?.trim() || undefined;
    const audRes = await resolveSharedAudience(c.env, auth, c.req.raw.headers);
    if (!audRes.ok) {
      return c.json({
        totalDocs: 0,
        totalChunks: 0,
        counts: {
          [CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING]: 0,
          [CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED]: 0,
          [CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY]: 0,
          [CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED]: 0,
          [CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY]: 0,
          [CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED]: 0,
        },
        embeddingAvailable: false,
        visibility: CLOUD_DOC_SEARCH_VISIBILITY.SHARED_COMMON,
        audienceDigest: CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED,
        folderId: folderId && folderId !== CLOUD_DOC_ROOT_FOLDER_KEY ? folderId : null,
      });
    }

    const status = await getCloudDocIndexStatus(c.env.DB, {
      userId: auth.userId,
      folderId,
      sharedAudience: audRes.audience,
    });
    return c.json(status);
  });

  // ── POST /api/cloud-docs/:id/reindex ────────────────────────────────────────
  routes.post(`/cloud-docs/:id${CLOUD_DOC_REINDEX_SUBPATH}`, async (c): Promise<Response> => {
    const auth = await resolveRegularUserAuth(c);
    if (auth instanceof Response) return auth;

    const docId = c.req.param('id').trim();
    const access = await resolveCloudDocAccess(c.env.DB, docId, auth.userId);
    if (!access.allowed) {
      return c.json(
        {
          error: access.reason === 'not_found'
            ? CLOUD_DOC_SEARCH_ERROR_CODES.CLOUD_DOC_NOT_FOUND
            : CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN,
        },
        access.reason === 'not_found' ? 404 : 403,
      );
    }
    if (!access.isOwner) {
      return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN }, 403);
    }

    const audRes = await resolveSharedAudience(c.env, auth, c.req.raw.headers);
    if (!audRes.ok) {
      return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.SHARED_AUDIENCE_UNAVAILABLE }, 403);
    }
    if (audRes.audience) {
      const accessible = await resolveAccessibleCloudDocsForSearch(c.env.DB, {
        userId: auth.userId,
        sharedAudience: audRes.audience,
      });
      if (!accessible.docs.some((d) => d.id === docId)) {
        return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN }, 403);
      }
    }

    let force = false;
    const rawText = await c.req.text();
    if (rawText.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.INVALID_JSON }, 400);
      }
      const parsed = reindexBodySchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.INVALID_PAYLOAD, details: parsed.error.flatten() }, 400);
      }
      force = parsed.data.force ?? false;
    }

    const result = await indexCloudDocById(c.env.DB, storage, docId, { force });
    return c.json(summarizeReindexResults([result]));
  });

  // ── POST /api/cloud-docs/folders/:id/reindex ────────────────────────────────
  routes.post(`/cloud-docs/folders/:id${CLOUD_DOC_REINDEX_SUBPATH}`, async (c): Promise<Response> => {
    const auth = await resolveRegularUserAuth(c);
    if (auth instanceof Response) return auth;

    const folderParam = c.req.param('id').trim();
    const isRoot = folderParam === CLOUD_DOC_ROOT_FOLDER_KEY;
    if (!isRoot) {
      const access = await resolveCloudDocFolderAccess(c.env.DB, folderParam, auth.userId);
      if (!access.allowed) {
        return c.json(
          {
            error: access.reason === 'not_found'
              ? CLOUD_DOC_SEARCH_ERROR_CODES.FOLDER_NOT_FOUND
              : CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN,
          },
          access.reason === 'not_found' ? 404 : 403,
        );
      }
      if (!access.isOwner) {
        return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.FORBIDDEN }, 403);
      }
    }

    const audRes = await resolveSharedAudience(c.env, auth, c.req.raw.headers);
    if (!audRes.ok) {
      return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.SHARED_AUDIENCE_UNAVAILABLE }, 403);
    }

    let force = false;
    let limit = CLOUD_DOC_BACKFILL_DEFAULT_LIMIT;
    const rawText = await c.req.text();
    if (rawText.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.INVALID_JSON }, 400);
      }
      const parsed = reindexBodySchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.INVALID_PAYLOAD, details: parsed.error.flatten() }, 400);
      }
      force = parsed.data.force ?? false;
      limit = parsed.data.limit ?? CLOUD_DOC_BACKFILL_DEFAULT_LIMIT;
    }

    const accessible = await resolveAccessibleCloudDocsForSearch(c.env.DB, {
      userId: auth.userId,
      folderId: isRoot ? CLOUD_DOC_ROOT_FOLDER_KEY : folderParam,
      sharedAudience: audRes.audience,
    });
    const candidates = (isRoot && !audRes.audience ? accessible.docs.filter((d) => !d.shared) : accessible.docs).slice(0, limit);

    const results: CloudDocReindexResult[] = [];
    for (const doc of candidates) {
      const docAccess = await resolveCloudDocAccess(c.env.DB, doc.id, auth.userId);
      if (!docAccess.allowed || !docAccess.isOwner) {
        continue;
      }
      results.push(await indexCloudDocById(c.env.DB, storage, doc.id, { force }));
    }
    return c.json(summarizeReindexResults(results));
  });

  // ── POST /api/cloud-docs/folders/:id/wiki-index ─────────────────────────────
  routes.post(`/cloud-docs/folders/:id${CLOUD_DOC_WIKI_INDEX_SUBPATH}`, async (c): Promise<Response> => {
    const auth = await resolveRegularUserAuth(c);
    if (auth instanceof Response) return auth;

    const folderParam = c.req.param('id').trim();
    const isRoot = folderParam === CLOUD_DOC_ROOT_FOLDER_KEY;

    const audRes = await resolveSharedAudience(c.env, auth, c.req.raw.headers);
    if (!audRes.ok) {
      return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.SHARED_AUDIENCE_UNAVAILABLE }, 403);
    }

    let name: string | undefined;
    const rawText = await c.req.text();
    if (rawText.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.INVALID_JSON }, 400);
      }
      const parsed = wikiIndexBodySchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: CLOUD_DOC_SEARCH_ERROR_CODES.INVALID_PAYLOAD, details: parsed.error.flatten() }, 400);
      }
      name = parsed.data.name;
    }

    const outcome = await generateFolderWikiIndex(c.env.DB, storage, {
      userId: auth.userId,
      folderId: isRoot ? null : folderParam,
      name,
      sharedAudience: audRes.audience,
    });
    if (!outcome.ok) {
      return c.json({ error: outcome.error }, outcome.status);
    }
    return c.json(outcome, outcome.action === CLOUD_DOC_WIKI_ACTIONS.CREATED ? 201 : 200);
  });

  return routes;
}
