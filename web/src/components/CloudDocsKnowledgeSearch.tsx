/**
 * Independent Cloud Docs knowledge search, vector index status bar,
 * folder reindex trigger, and one-click folder Wiki index generator.
 *
 * Strictly XSS-safe: highlights matched terms using plain-text segments
 * rendered as <span>/<mark> nodes — never dangerouslySetInnerHTML.
 */

import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  CLOUD_DOC_EFFECTIVE_SEARCH_MODES,
  CLOUD_DOC_SEARCH_MODES,
  CLOUD_DOC_SEARCH_MODE_VALUES,
  CLOUD_DOC_VECTOR_INDEX_STATUSES,
  CLOUD_DOC_WIKI_ACTIONS,
  type CloudDocEffectiveSearchMode,
  type CloudDocIndexStatusSummary,
  type CloudDocSearchHit,
  type CloudDocSearchMode,
  type CloudDocSearchResponse,
} from '@shared/cloud-doc-search.js';
import {
  generateCloudDocFolderWikiIndex,
  getCloudDocIndexStatus,
  isCloudDocKnowledgeActionInFlight,
  reindexCloudDocFolder,
  runCloudDocKnowledgeActionLocked,
  searchCloudDocs,
  subscribeCloudDocKnowledgeActionLocks,
} from '../cloud-docs-search-api.js';

export type CloudDocsSearchUiMode = 'filename' | 'content';

export interface CloudDocsKnowledgeNotice {
  kind: 'info' | 'warn' | 'error';
  text: string;
}

export interface CloudDocsKnowledgeSearchProps {
  folderId: string | null;
  accountScopeKey?: string;
  canWrite: boolean;
  /** Optional stricter override for folder reindex (server requires folder ownership). */
  canReindexFolder?: boolean;
  disabled?: boolean;
  refreshToken?: number;
  onOpenDoc: (docId: string) => void;
  onRefreshDocs: () => Promise<unknown> | void;
  onNotice?: (notice: CloudDocsKnowledgeNotice) => void;
}

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

const SEARCH_DEBOUNCE_MS = 220;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Splits plain text into matched and unmatched segments without producing HTML.
 */
export function splitHighlightedSegments(
  text: string,
  terms: readonly string[],
): HighlightSegment[] {
  if (!text) return [];
  const cleaned = [...new Set(terms.map((t) => t.trim()).filter((t) => t.length > 0))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 16);
  if (cleaned.length === 0) return [{ text, hit: false }];

  const re = new RegExp(`(${cleaned.map(escapeRegExp).join('|')})`, 'gi');
  const out: HighlightSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push({ text: text.slice(lastIndex, match.index), hit: false });
    }
    const matched = match[0]!;
    if (matched.length > 0) {
      out.push({ text: matched, hit: true });
      lastIndex = match.index + matched.length;
    } else {
      re.lastIndex += 1;
    }
  }
  if (lastIndex < text.length) {
    out.push({ text: text.slice(lastIndex), hit: false });
  }
  return out.length > 0 ? out : [{ text, hit: false }];
}

const MATCH_KIND_FALLBACK: Record<'hybrid' | 'vector' | 'lexical', string> = {
  hybrid: 'Hybrid',
  vector: 'Vector',
  lexical: 'Full-text',
};

function renderHighlightedText(text: string, terms: readonly string[]) {
  const segments = splitHighlightedSegments(text, terms);
  return segments.map((seg, idx) => (
    seg.hit
      ? <mark key={idx} class="cdoc-search-mark">{seg.text}</mark>
      : <span key={idx}>{seg.text}</span>
  ));
}

function resolveHitMatchKind(
  hit: CloudDocSearchHit,
  effectiveMode: CloudDocEffectiveSearchMode,
): 'hybrid' | 'vector' | 'lexical' {
  const hasVec = hit.vectorScore !== null && hit.vectorScore > 0;
  const hasLex = hit.lexicalScore !== null && hit.lexicalScore > 0;
  if (hasVec && hasLex) return 'hybrid';
  if (hasVec || effectiveMode === CLOUD_DOC_EFFECTIVE_SEARCH_MODES.VECTOR) return 'vector';
  return 'lexical';
}

function formatRelevancePercent(score: number): string {
  if (!Number.isFinite(score) || score <= 0) return '0%';
  if (score <= 1) return `${Math.round(score * 100)}%`;
  // RRF scores can be small or normalized; clamp gracefully for display.
  return `${Math.min(99, Math.round(score * 100))}%`;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

export function CloudDocsKnowledgeSearch({
  folderId,
  accountScopeKey = 'primary',
  canWrite,
  canReindexFolder,
  disabled = false,
  refreshToken = 0,
  onOpenDoc,
  onRefreshDocs,
  onNotice,
}: CloudDocsKnowledgeSearchProps) {
  const { t } = useTranslation();
  const [uiMode, setUiMode] = useState<CloudDocsSearchUiMode>('filename');
  const [query, setQuery] = useState('');
  const [searchMode, setSearchMode] = useState<CloudDocSearchMode>(CLOUD_DOC_SEARCH_MODES.HYBRID);
  const [scopeCurrentFolder, setScopeCurrentFolder] = useState(false);

  const [response, setResponse] = useState<CloudDocSearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [status, setStatus] = useState<CloudDocIndexStatusSummary | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [, setLockTick] = useState(0);
  const [statusRefreshNonce, setStatusRefreshNonce] = useState(0);
  const [searchRefreshNonce, setSearchRefreshNonce] = useState(0);

  const searchReqSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusReqSeqRef = useRef(0);
  const statusAbortRef = useRef<AbortController | null>(null);
  const lastSearchRefreshNonceRef = useRef(0);
  const lastManualSubmitKeyRef = useRef<string | null>(null);
  const tRef = useRef(t);
  tRef.current = t;
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(`${accountScopeKey}\0${folderId ?? ''}`);
  activeScopeRef.current = `${accountScopeKey}\0${folderId ?? ''}`;

  const effectiveCanReindex = canWrite && (canReindexFolder ?? canWrite);
  const effectiveCanWiki = canWrite;
  const reindexing = isCloudDocKnowledgeActionInFlight('folder_reindex', folderId, accountScopeKey);
  const generatingWiki = isCloudDocKnowledgeActionInFlight('folder_wiki', folderId, accountScopeKey);

  useEffect(() => subscribeCloudDocKnowledgeActionLocks(() => {
    if (mountedRef.current) setLockTick((n) => n + 1);
  }), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      searchAbortRef.current?.abort();
      statusAbortRef.current?.abort();
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, []);

  const fetchIndexStatus = useCallback(async () => {
    if (disabled) return;
    statusAbortRef.current?.abort();
    const ac = new AbortController();
    statusAbortRef.current = ac;
    const seq = ++statusReqSeqRef.current;
    setStatusLoading(true);
    try {
      const next = await getCloudDocIndexStatus({ folderId: folderId ?? undefined, signal: ac.signal });
      if (!mountedRef.current || seq !== statusReqSeqRef.current) return;
      setStatus(next);
    } catch (err) {
      if (!mountedRef.current || seq !== statusReqSeqRef.current || isAbortError(err)) return;
      // Leave previous summary intact without spamming notices.
    } finally {
      if (mountedRef.current && seq === statusReqSeqRef.current) {
        setStatusLoading(false);
      }
    }
  }, [disabled, folderId]);

  // Immediately invalidate stale status when folder or account changes.
  useEffect(() => {
    statusAbortRef.current?.abort();
    statusReqSeqRef.current += 1;
    setStatus(null);
    setStatusLoading(false);
  }, [accountScopeKey, folderId]);

  useEffect(() => {
    if (disabled) return;
    void fetchIndexStatus();
  }, [disabled, fetchIndexStatus, refreshToken, statusRefreshNonce, accountScopeKey]);

  const executeSearch = useCallback(async (rawQuery: string, mode: CloudDocSearchMode, onlyCurrent: boolean) => {
    const trimmed = rawQuery.trim();
    searchAbortRef.current?.abort();
    if (!trimmed) {
      searchReqSeqRef.current += 1;
      setResponse(null);
      setSearchError(null);
      setSearching(false);
      return;
    }
    const ac = new AbortController();
    searchAbortRef.current = ac;
    const seq = ++searchReqSeqRef.current;
    setSearching(true);
    setSearchError(null);
    try {
      const res = await searchCloudDocs({
        query: trimmed,
        folderId: onlyCurrent ? folderId : undefined,
        mode,
        signal: ac.signal,
      });
      if (!mountedRef.current || seq !== searchReqSeqRef.current) return;
      setResponse(res);
    } catch (err) {
      if (!mountedRef.current || seq !== searchReqSeqRef.current || isAbortError(err)) return;
      setSearchError(err instanceof Error ? err.message : tRef.current('cloud_docs.knowledge_search.search_failed', 'Search failed'));
      setResponse(null);
    } finally {
      if (mountedRef.current && seq === searchReqSeqRef.current) {
        setSearching(false);
      }
    }
  }, [folderId]);

  useEffect(() => {
    const isRefreshTrigger = searchRefreshNonce !== lastSearchRefreshNonceRef.current;
    lastSearchRefreshNonceRef.current = searchRefreshNonce;
    const trimmed = query.trim();
    const effectKey = `${uiMode}\0${trimmed}\0${searchMode}\0${scopeCurrentFolder}\0${folderId ?? ''}`;

    // Preserve a request just submitted via Enter/Submit before this effect flushed.
    if (!isRefreshTrigger && lastManualSubmitKeyRef.current === effectKey) {
      lastManualSubmitKeyRef.current = null;
      return;
    }
    lastManualSubmitKeyRef.current = null;

    // Immediately invalidate any in-flight search & clear stale hits BEFORE the debounce timer fires.
    searchAbortRef.current?.abort();
    searchReqSeqRef.current += 1;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    setSearchError(null);
    setResponse(null);

    if (uiMode !== 'content') {
      setSearching(false);
      return;
    }
    if (!trimmed) {
      setSearching(false);
      return;
    }
    if (isRefreshTrigger) {
      void executeSearch(trimmed, searchMode, scopeCurrentFolder);
      return;
    }
    debounceTimerRef.current = setTimeout(() => {
      void executeSearch(trimmed, searchMode, scopeCurrentFolder);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, [uiMode, query, searchMode, scopeCurrentFolder, folderId, executeSearch, searchRefreshNonce, accountScopeKey]);

  const handleSearchSubmit = (e: Event) => {
    e.preventDefault();
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    lastManualSubmitKeyRef.current = `${uiMode}\0${query.trim()}\0${searchMode}\0${scopeCurrentFolder}\0${folderId ?? ''}`;
    void executeSearch(query, searchMode, scopeCurrentFolder);
  };

  const handleReindexFolder = async () => {
    if (disabled || !effectiveCanReindex) return;
    const targetFolderId = folderId;
    const targetScopeKey = accountScopeKey;
    await runCloudDocKnowledgeActionLocked('folder_reindex', targetFolderId, targetScopeKey, async () => {
      try {
        const res = await reindexCloudDocFolder(targetFolderId, { force: true });
        if (!mountedRef.current) return;
        onNotice?.({
          kind: res.failed > 0 ? 'warn' : 'info',
          text: t('cloud_docs.knowledge_search.reindex_done', 'Indexed {{indexed}}, lexical-only {{lexicalOnly}}, failed {{failed}}', {
            indexed: res.indexed,
            lexicalOnly: res.lexicalOnly,
            failed: res.failed,
          }),
        });
        // Bump nonces only — never invoke executeSearch/fetchIndexStatus from stale closure values.
        setStatusRefreshNonce((n) => n + 1);
        setSearchRefreshNonce((n) => n + 1);
      } catch (err) {
        if (!mountedRef.current) return;
        onNotice?.({
          kind: 'error',
          text: err instanceof Error ? err.message : t('cloud_docs.knowledge_search.reindex_failed', 'Failed to rebuild vector index'),
        });
      }
    });
  };

  const handleGenerateWiki = async () => {
    if (disabled || !effectiveCanWiki) return;
    const targetFolderId = folderId;
    const targetScopeKey = accountScopeKey;
    const capturedScope = `${targetScopeKey}\0${targetFolderId ?? ''}`;
    await runCloudDocKnowledgeActionLocked('folder_wiki', targetFolderId, targetScopeKey, async () => {
      try {
        const res = await generateCloudDocFolderWikiIndex(targetFolderId);
        if (!mountedRef.current) return;
        const actionText = res.action === CLOUD_DOC_WIKI_ACTIONS.CREATED
          ? t('cloud_docs.knowledge_search.wiki_created', 'Created folder Wiki index "{{name}}"', { name: res.doc.name })
          : t('cloud_docs.knowledge_search.wiki_updated', 'Updated folder Wiki index "{{name}}"', { name: res.doc.name });
        onNotice?.({ kind: 'info', text: actionText });
        await Promise.resolve(onRefreshDocs());
        if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
        setStatusRefreshNonce((n) => n + 1);
        setSearchRefreshNonce((n) => n + 1);
        onOpenDoc(res.doc.id);
      } catch (err) {
        if (!mountedRef.current) return;
        onNotice?.({
          kind: 'error',
          text: err instanceof Error ? err.message : t('cloud_docs.knowledge_search.wiki_failed', 'Failed to generate folder Wiki index'),
        });
      }
    });
  };

  const statusCounts = status?.counts && typeof status.counts === 'object' && !Array.isArray(status.counts)
    ? status.counts
    : null;
  const hasValidStatus = Boolean(
    status
    && statusCounts
    && typeof status.totalDocs === 'number'
    && Number.isFinite(status.totalDocs)
    && typeof status.totalChunks === 'number'
    && Number.isFinite(status.totalChunks),
  );
  const readStatusCount = (key: keyof CloudDocIndexStatusSummary['counts']): number => {
    const val = statusCounts?.[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  };
  const indexedCount = readStatusCount(CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED);
  const pendingCount = readStatusCount(CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING);
  const lexicalOnlyCount = readStatusCount(CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY);
  const failedCount = readStatusCount(CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED);

  return (
    <section class="cdoc-ksearch" data-testid="cloud-docs-knowledge-search">
      <div class="cdoc-ksearch-bar">
        <div class="cdoc-ksearch-mode-switch" role="group" aria-label={t('cloud_docs.knowledge_search.switch_aria', 'Search mode')}>
          <button
            type="button"
            class={`cdoc-ksearch-pill-btn${uiMode === 'filename' ? ' is-active' : ''}`}
            data-testid="cdoc-ksearch-tab-filename"
            aria-pressed={uiMode === 'filename'}
            onClick={() => setUiMode('filename')}
          >
            {t('cloud_docs.knowledge_search.tab_filename', 'Filename')}
          </button>
          <button
            type="button"
            class={`cdoc-ksearch-pill-btn${uiMode === 'content' ? ' is-active' : ''}`}
            data-testid="cdoc-ksearch-tab-content"
            aria-pressed={uiMode === 'content'}
            onClick={() => setUiMode('content')}
          >
            {t('cloud_docs.knowledge_search.tab_content', 'Search Content')}
          </button>
        </div>

        <div class="cdoc-ksearch-status" data-testid="cdoc-index-status-bar">
          {hasValidStatus && status ? (
            <>
              <span class="cdoc-ksearch-status-summary">
                {t('cloud_docs.knowledge_search.status_summary', 'Indexed {{indexed}}/{{total}} · {{chunks}} chunks', {
                  indexed: indexedCount,
                  total: status.totalDocs,
                  chunks: status.totalChunks,
                })}
              </span>
              {pendingCount > 0 && (
                <span class="cdoc-ksearch-badge is-pending" data-testid="cdoc-status-pending">
                  {t('cloud_docs.knowledge_search.status_pending', 'Pending {{count}}', { count: pendingCount })}
                </span>
              )}
              {lexicalOnlyCount > 0 && (
                <span class="cdoc-ksearch-badge is-lexical" data-testid="cdoc-status-lexical">
                  {t('cloud_docs.knowledge_search.status_lexical_only', 'Lexical {{count}}', { count: lexicalOnlyCount })}
                </span>
              )}
              {failedCount > 0 && (
                <span class="cdoc-ksearch-badge is-failed" data-testid="cdoc-status-failed">
                  {t('cloud_docs.knowledge_search.status_failed', 'Failed {{count}}', { count: failedCount })}
                </span>
              )}
              {!status.embeddingAvailable && (
                <span class="cdoc-ksearch-badge is-lexical" data-testid="cdoc-status-offline">
                  {t('cloud_docs.knowledge_search.lexical_fallback_badge', 'Lexical mode')}
                </span>
              )}
            </>
          ) : (
            <span class="cdoc-ksearch-status-summary">
              {statusLoading
                ? t('cloud_docs.knowledge_search.status_loading', 'Loading index status...')
                : t('cloud_docs.knowledge_search.status_unavailable', 'Index status unavailable')}
            </span>
          )}
        </div>

        <div class="cdoc-ksearch-actions">
          <button
            type="button"
            class="cloud-docs-btn cdoc-ksearch-action-btn"
            data-testid="cdoc-reindex-folder-btn"
            disabled={disabled || !effectiveCanReindex || reindexing}
            title={!effectiveCanReindex ? t('cloud_docs.knowledge_search.readonly_disabled', 'Unavailable for read-only or shared folders') : undefined}
            onClick={() => void handleReindexFolder()}
          >
            {reindexing
              ? t('cloud_docs.knowledge_search.reindexing', 'Reindexing...')
              : t('cloud_docs.knowledge_search.reindex_folder', 'Rebuild Index')}
          </button>
          <button
            type="button"
            class="cloud-docs-btn cdoc-ksearch-action-btn"
            data-testid="cdoc-generate-wiki-btn"
            disabled={disabled || !effectiveCanWiki || generatingWiki}
            title={!effectiveCanWiki ? t('cloud_docs.knowledge_search.readonly_disabled', 'Unavailable for read-only or shared folders') : undefined}
            onClick={() => void handleGenerateWiki()}
          >
            {generatingWiki
              ? t('cloud_docs.knowledge_search.wiki_generating', 'Generating Wiki...')
              : t('cloud_docs.knowledge_search.generate_wiki', 'Generate Folder Wiki')}
          </button>
        </div>
      </div>

      {uiMode === 'content' && (
        <div class="cdoc-ksearch-panel" data-testid="cdoc-ksearch-panel">
          <form class="cdoc-ksearch-form" onSubmit={handleSearchSubmit}>
            <input
              type="search"
              class="cloud-docs-input cdoc-ksearch-input"
              data-testid="cdoc-ksearch-input"
              placeholder={t('cloud_docs.knowledge_search.input_placeholder', 'Search document content, clauses, tables, slides...')}
              value={query}
              onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
            />
            <select
              class="cloud-docs-select cdoc-ksearch-select"
              data-testid="cdoc-ksearch-mode-select"
              aria-label={t('cloud_docs.knowledge_search.mode_label', 'Retrieval mode')}
              value={searchMode}
              onChange={(e) => setSearchMode((e.currentTarget as HTMLSelectElement).value as CloudDocSearchMode)}
            >
              {CLOUD_DOC_SEARCH_MODE_VALUES.map((mode) => (
                <option key={mode} value={mode}>
                  {t(`cloud_docs.knowledge_search.mode_${mode}`, mode)}
                </option>
              ))}
            </select>
            <label class="cdoc-ksearch-scope">
              <input
                type="checkbox"
                data-testid="cdoc-ksearch-scope-folder"
                checked={scopeCurrentFolder}
                disabled={!folderId}
                onChange={(e) => setScopeCurrentFolder((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{t('cloud_docs.knowledge_search.scope_current_folder', 'Current folder only')}</span>
            </label>
            <button
              type="submit"
              class="cloud-docs-btn is-primary cdoc-ksearch-submit"
              data-testid="cdoc-ksearch-submit"
              disabled={searching || !query.trim()}
            >
              {searching
                ? t('cloud_docs.knowledge_search.searching', 'Searching...')
                : t('cloud_docs.knowledge_search.search_btn', 'Search')}
            </button>
          </form>

          {response?.effectiveMode === CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL_FALLBACK && (
            <div class="cdoc-ksearch-notice is-fallback" data-testid="cdoc-ksearch-fallback-notice">
              {t('cloud_docs.knowledge_search.lexical_fallback_notice', 'Vector service unavailable — showing lexical full-text matches.')}
            </div>
          )}

          {searchError && (
            <div class="cdoc-ksearch-notice is-error" data-testid="cdoc-ksearch-error">
              {searchError}
            </div>
          )}

          {!searching && response && response.hits.length === 0 && (
            <div class="cdoc-ksearch-empty" data-testid="cdoc-ksearch-empty">
              {t('cloud_docs.knowledge_search.no_results', 'No matching document content found.')}
            </div>
          )}

          {response && response.hits.length > 0 && (
            <ul class="cdoc-ksearch-results" data-testid="cdoc-ksearch-results">
              {response.hits.map((hit) => {
                const matchKind = resolveHitMatchKind(hit, response.effectiveMode);
                const location = hit.headingPath || hit.locationLabel;
                return (
                  <li key={`${hit.docId}:${hit.chunkIndex}`}>
                    <button
                      type="button"
                      class="cdoc-ksearch-card"
                      data-testid={`cdoc-ksearch-hit-${hit.docId}`}
                      onClick={() => onOpenDoc(hit.docId)}
                    >
                      <div class="cdoc-ksearch-card-head">
                        <span class="cdoc-ksearch-ext">{(hit.ext || 'doc').toUpperCase()}</span>
                        <span class="cdoc-ksearch-title">
                          {renderHighlightedText(hit.name, hit.matchedTerms)}
                        </span>
                        <span class={`cdoc-ksearch-badge is-${matchKind}`} data-testid="cdoc-ksearch-match-badge">
                          {t(`cloud_docs.knowledge_search.match_${matchKind}`, MATCH_KIND_FALLBACK[matchKind])}
                        </span>
                        <span class="cdoc-ksearch-score" data-testid="cdoc-ksearch-score">
                          {formatRelevancePercent(hit.score)}
                        </span>
                      </div>
                      {(location || hit.folderPath) && (
                        <div class="cdoc-ksearch-meta">
                          {location && (
                            <span class="cdoc-ksearch-location" data-testid="cdoc-ksearch-location">
                              {location}
                            </span>
                          )}
                          {hit.folderPath && (
                            <span class="cdoc-ksearch-folder">{hit.folderPath}</span>
                          )}
                        </div>
                      )}
                      {hit.excerpt && (
                        <p class="cdoc-ksearch-excerpt" data-testid="cdoc-ksearch-excerpt">
                          {renderHighlightedText(hit.excerpt, hit.matchedTerms)}
                        </p>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
