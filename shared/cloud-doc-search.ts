/**
 * Shared contracts and constants for Cloud Docs full-text chunking,
 * 384-dim pgvector indexing, hybrid semantic+lexical search, and
 * lightweight folder Wiki index generation.
 */

import { CLOUD_DOCS_API_PATH, type CloudDocItem } from './cloud-docs.js';

export const CLOUD_DOC_SEARCH_SUBPATH = '/search';
export const CLOUD_DOC_SEARCH_API_PATH = `${CLOUD_DOCS_API_PATH}${CLOUD_DOC_SEARCH_SUBPATH}`;

export const CLOUD_DOC_INDEX_STATUS_SUBPATH = '/index-status';
export const CLOUD_DOC_INDEX_STATUS_API_PATH = `${CLOUD_DOCS_API_PATH}${CLOUD_DOC_INDEX_STATUS_SUBPATH}`;

export const CLOUD_DOC_REINDEX_SUBPATH = '/reindex';
export const CLOUD_DOC_WIKI_INDEX_SUBPATH = '/wiki-index';
export const CLOUD_DOC_ROOT_FOLDER_KEY = 'root';

export const CLOUD_DOC_VECTOR_INDEX_STATUSES = {
  PENDING: 'pending',
  INDEXED: 'indexed',
  LEXICAL_ONLY: 'lexical_only',
  UNSUPPORTED: 'unsupported',
  EMPTY: 'empty',
  FAILED: 'failed',
} as const;

export type CloudDocVectorIndexStatus =
  (typeof CLOUD_DOC_VECTOR_INDEX_STATUSES)[keyof typeof CLOUD_DOC_VECTOR_INDEX_STATUSES];

export const CLOUD_DOC_VECTOR_INDEX_STATUS_VALUES = [
  CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING,
  CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED,
  CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY,
  CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED,
  CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY,
  CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED,
] as const;

export const CLOUD_DOC_SEARCH_MODES = {
  HYBRID: 'hybrid',
  VECTOR: 'vector',
  LEXICAL: 'lexical',
} as const;

export type CloudDocSearchMode =
  (typeof CLOUD_DOC_SEARCH_MODES)[keyof typeof CLOUD_DOC_SEARCH_MODES];

export const CLOUD_DOC_SEARCH_MODE_VALUES = [
  CLOUD_DOC_SEARCH_MODES.HYBRID,
  CLOUD_DOC_SEARCH_MODES.VECTOR,
  CLOUD_DOC_SEARCH_MODES.LEXICAL,
] as const;

export const CLOUD_DOC_EFFECTIVE_SEARCH_MODES = {
  ...CLOUD_DOC_SEARCH_MODES,
  LEXICAL_FALLBACK: 'lexical_fallback',
} as const;

export type CloudDocEffectiveSearchMode =
  (typeof CLOUD_DOC_EFFECTIVE_SEARCH_MODES)[keyof typeof CLOUD_DOC_EFFECTIVE_SEARCH_MODES];

export const CLOUD_DOC_SEARCH_VISIBILITY = {
  ACTOR_PRIVATE: 'actor_private',
  SHARED_COMMON: 'shared_common',
} as const;

export type CloudDocSearchVisibility =
  (typeof CLOUD_DOC_SEARCH_VISIBILITY)[keyof typeof CLOUD_DOC_SEARCH_VISIBILITY];

export const CLOUD_DOC_AUDIENCE_DIGEST_FAIL_CLOSED = 'fail_closed' as const;

export const CLOUD_DOC_WIKI_ACTIONS = {
  CREATED: 'created',
  UPDATED: 'updated',
} as const;

export type CloudDocWikiAction =
  (typeof CLOUD_DOC_WIKI_ACTIONS)[keyof typeof CLOUD_DOC_WIKI_ACTIONS];

export const CLOUD_DOC_SEARCH_ERROR_CODES = {
  QUERY_REQUIRED: 'query_required',
  INVALID_MODE: 'invalid_mode',
  INVALID_JSON: 'invalid_json',
  INVALID_PAYLOAD: 'invalid_payload',
  FORBIDDEN: 'forbidden',
  CLOUD_DOC_NOT_FOUND: 'cloud_doc_not_found',
  FOLDER_NOT_FOUND: 'folder_not_found',
  SHARED_AUDIENCE_UNAVAILABLE: 'shared_audience_unavailable',
  WIKI_NAME_TOO_LONG: 'wiki_name_too_long',
  WIKI_TARGET_NOT_MARKDOWN: 'wiki_target_not_markdown',
  VERSION_CONFLICT: 'version_conflict',
  WIKI_INDEX_COMMIT_FAILED: 'wiki_index_commit_failed',
  WIKI_INDEX_CREATE_FAILED: 'wiki_index_create_failed',
} as const;

export const CLOUD_DOC_SEARCH_HIT_SOURCES = {
  CHUNK: 'chunk',
  METADATA: 'metadata',
} as const;

export type CloudDocSearchHitSource =
  (typeof CLOUD_DOC_SEARCH_HIT_SOURCES)[keyof typeof CLOUD_DOC_SEARCH_HIT_SOURCES];

export const CLOUD_DOC_CHUNK_TARGET_CHARS = 700;
export const CLOUD_DOC_CHUNK_OVERLAP_CHARS = 100;
export const CLOUD_DOC_MAX_CHUNKS_PER_DOC = 200;
export const CLOUD_DOC_MAX_INDEX_CHARS = 200_000;

export const CLOUD_DOC_SEARCH_DEFAULT_LIMIT = 10;
export const CLOUD_DOC_SEARCH_MAX_LIMIT = 30;
export const CLOUD_DOC_SEARCH_MAX_QUERY_CHARS = 500;
export const CLOUD_DOC_SEARCH_DEFAULT_MAX_CHUNKS_PER_DOC = 2;
export const CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC = 10;
export const CLOUD_DOC_SEARCH_MAX_EXCERPT_CHARS = 360;
export const CLOUD_DOC_RRF_K = 60;

export const CLOUD_DOC_BACKFILL_DEFAULT_LIMIT = 20;
export const CLOUD_DOC_BACKFILL_MAX_LIMIT = 100;
export const CLOUD_DOC_VECTOR_INDEX_CONCURRENCY = 2;

export const CLOUD_DOC_DEFAULT_WIKI_NAME = '_Wiki索引.md';
export const CLOUD_DOC_WIKI_MAX_NAME_CHARS = 120;
export const CLOUD_DOC_MAX_WIKI_OUTLINE_HEADINGS = 6;

export function buildCloudDocReindexPath(docId: string): string {
  return `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(docId)}${CLOUD_DOC_REINDEX_SUBPATH}`;
}

export function buildCloudDocFolderReindexPath(folderId: string): string {
  return `${CLOUD_DOCS_API_PATH}/folders/${encodeURIComponent(folderId)}${CLOUD_DOC_REINDEX_SUBPATH}`;
}

export function buildCloudDocFolderWikiIndexPath(folderId: string): string {
  return `${CLOUD_DOCS_API_PATH}/folders/${encodeURIComponent(folderId)}${CLOUD_DOC_WIKI_INDEX_SUBPATH}`;
}

export interface CloudDocSearchRequest {
  query: string;
  folderId?: string | null;
  mode?: CloudDocSearchMode;
  limit?: number;
  maxChunksPerDoc?: number;
}

export interface CloudDocSearchHit {
  docId: string;
  name: string;
  ext: string;
  folderId: string | null;
  folderPath: string | null;
  citation: string;
  chunkIndex: number;
  headingPath: string;
  locationLabel: string;
  excerpt: string;
  matchedTerms: string[];
  score: number;
  vectorScore: number | null;
  lexicalScore: number | null;
  source: CloudDocSearchHitSource;
  indexStatus: CloudDocVectorIndexStatus;
  updatedAt: number;
}

export interface CloudDocSearchResponse {
  query: string;
  requestedMode: CloudDocSearchMode;
  effectiveMode: CloudDocEffectiveSearchMode;
  embeddingAvailable: boolean;
  visibility: CloudDocSearchVisibility;
  audienceDigest?: string;
  totalAccessibleDocs: number;
  hits: CloudDocSearchHit[];
}

export interface CloudDocIndexStatusSummary {
  totalDocs: number;
  totalChunks: number;
  counts: Record<CloudDocVectorIndexStatus, number>;
  embeddingAvailable: boolean;
  visibility: CloudDocSearchVisibility;
  audienceDigest?: string;
  folderId: string | null;
}

export const CLOUD_DOC_REINDEX_OUTCOME_STATUSES = {
  ...CLOUD_DOC_VECTOR_INDEX_STATUSES,
  SKIPPED_CURRENT: 'skipped_current',
  SKIPPED_STALE: 'skipped_stale',
  NOT_FOUND: 'not_found',
} as const;

export type CloudDocReindexOutcomeStatus =
  (typeof CLOUD_DOC_REINDEX_OUTCOME_STATUSES)[keyof typeof CLOUD_DOC_REINDEX_OUTCOME_STATUSES];

export function createEmptyCloudDocVectorIndexCounts(): Record<CloudDocVectorIndexStatus, number> {
  return {
    [CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING]: 0,
    [CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED]: 0,
    [CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY]: 0,
    [CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED]: 0,
    [CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY]: 0,
    [CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED]: 0,
  };
}

export interface CloudDocReindexResult {
  docId: string;
  status: CloudDocReindexOutcomeStatus;
  chunksIndexed: number;
  truncated?: boolean;
  error?: string | null;
}

export interface CloudDocReindexResponse {
  ok: true;
  results: CloudDocReindexResult[];
  indexed: number;
  lexicalOnly: number;
  skipped: number;
  failed: number;
}

export interface CloudDocWikiIndexRequest {
  name?: string;
}

export interface CloudDocWikiIndexResponse {
  ok: true;
  action: CloudDocWikiAction;
  doc: CloudDocItem;
  citation: string;
  folderId: string | null;
  folderName: string;
  docCount: number;
  folderCount: number;
}
