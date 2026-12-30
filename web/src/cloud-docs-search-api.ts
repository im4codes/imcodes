/**
 * Thin API client for Cloud Docs hybrid semantic+lexical search,
 * vector index status, reindexing, and folder Wiki index generation.
 *
 * Reuses all endpoint constants, enums, and DTOs from @shared/cloud-doc-search.js.
 */

import { apiFetch } from './api.js';
import {
  CLOUD_DOC_INDEX_STATUS_API_PATH,
  CLOUD_DOC_ROOT_FOLDER_KEY,
  CLOUD_DOC_SEARCH_API_PATH,
  CLOUD_DOC_SEARCH_DEFAULT_LIMIT,
  CLOUD_DOC_SEARCH_MODES,
  CLOUD_DOC_WIKI_ACTIONS,
  buildCloudDocFolderReindexPath,
  buildCloudDocFolderWikiIndexPath,
  buildCloudDocReindexPath,
  type CloudDocIndexStatusSummary,
  type CloudDocReindexResponse,
  type CloudDocSearchMode,
  type CloudDocSearchRequest,
  type CloudDocSearchResponse,
  type CloudDocWikiIndexRequest,
  type CloudDocWikiIndexResponse,
} from '@shared/cloud-doc-search.js';

export interface SearchCloudDocsParams {
  query: string;
  folderId?: string | null;
  limit?: number;
  mode?: CloudDocSearchMode;
  maxChunksPerDoc?: number;
  signal?: AbortSignal;
}

export interface GetCloudDocIndexStatusParams {
  folderId?: string | null;
  signal?: AbortSignal;
}

export async function searchCloudDocs(params: SearchCloudDocsParams): Promise<CloudDocSearchResponse> {
  const payload: CloudDocSearchRequest = {
    query: params.query.trim(),
    ...(params.folderId ? { folderId: params.folderId } : {}),
    limit: params.limit ?? CLOUD_DOC_SEARCH_DEFAULT_LIMIT,
    mode: params.mode ?? CLOUD_DOC_SEARCH_MODES.HYBRID,
    ...(params.maxChunksPerDoc !== undefined ? { maxChunksPerDoc: params.maxChunksPerDoc } : {}),
  };
  return apiFetch<CloudDocSearchResponse>(CLOUD_DOC_SEARCH_API_PATH, {
    method: 'POST',
    body: JSON.stringify(payload),
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

export async function getCloudDocIndexStatus(
  params: GetCloudDocIndexStatusParams = {},
): Promise<CloudDocIndexStatusSummary> {
  const qs = params.folderId ? `?folderId=${encodeURIComponent(params.folderId)}` : '';
  return apiFetch<CloudDocIndexStatusSummary>(`${CLOUD_DOC_INDEX_STATUS_API_PATH}${qs}`, {
    method: 'GET',
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

export async function reindexCloudDoc(
  docId: string,
  opts: { force?: boolean } = {},
): Promise<CloudDocReindexResponse> {
  return apiFetch<CloudDocReindexResponse>(buildCloudDocReindexPath(docId), {
    method: 'POST',
    body: JSON.stringify({ force: opts.force === true }),
  });
}

export async function reindexCloudDocFolder(
  folderId: string | null | undefined,
  opts: { force?: boolean; limit?: number } = {},
): Promise<CloudDocReindexResponse> {
  const key = folderId && folderId.trim() ? folderId.trim() : CLOUD_DOC_ROOT_FOLDER_KEY;
  return apiFetch<CloudDocReindexResponse>(buildCloudDocFolderReindexPath(key), {
    method: 'POST',
    body: JSON.stringify({
      force: opts.force === true,
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    }),
  });
}

export async function generateCloudDocFolderWikiIndex(
  folderId: string | null | undefined,
  opts: CloudDocWikiIndexRequest = {},
): Promise<CloudDocWikiIndexResponse> {
  const key = folderId && folderId.trim() ? folderId.trim() : CLOUD_DOC_ROOT_FOLDER_KEY;
  const body: CloudDocWikiIndexRequest = opts.name?.trim() ? { name: opts.name.trim() } : {};
  return apiFetch<CloudDocWikiIndexResponse>(buildCloudDocFolderWikiIndexPath(key), {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function runCloudDocReindexWithNotice(
  docId: string,
  t: (key: string, fallback: string, vars?: Record<string, unknown>) => string,
  onNotice: (notice: { kind: 'info' | 'warn' | 'error'; text: string }) => void,
  onDone?: () => void,
): Promise<void> {
  try {
    const res = await reindexCloudDoc(docId, { force: true });
    onDone?.();
    onNotice({ kind: res.failed > 0 ? 'warn' : 'info', text: t('cloud_docs.knowledge_search.reindex_done', 'Indexed {{indexed}}, lexical-only {{lexicalOnly}}, failed {{failed}}', { indexed: res.indexed, lexicalOnly: res.lexicalOnly, failed: res.failed }) });
  } catch (err) {
    onNotice({ kind: 'error', text: err instanceof Error ? err.message : t('cloud_docs.knowledge_search.reindex_failed', 'Failed to rebuild vector index') });
  }
}

export async function runCloudDocFolderWikiWithNotice(
  folderId: string | null,
  t: (key: string, fallback: string, vars?: Record<string, unknown>) => string,
  onNotice: (notice: { kind: 'info' | 'warn' | 'error'; text: string }) => void,
  onAfter: (docId: string) => Promise<void> | void,
): Promise<void> {
  try {
    const res = await generateCloudDocFolderWikiIndex(folderId);
    onNotice({ kind: 'info', text: t(res.action === CLOUD_DOC_WIKI_ACTIONS.CREATED ? 'cloud_docs.knowledge_search.wiki_created' : 'cloud_docs.knowledge_search.wiki_updated', res.doc.name, { name: res.doc.name }) });
    await onAfter(res.doc.id);
  } catch (err) {
    onNotice({ kind: 'error', text: err instanceof Error ? err.message : t('cloud_docs.knowledge_search.wiki_failed', 'Failed to generate folder Wiki index') });
  }
}
