/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import {
  CLOUD_DOC_DEFAULT_WIKI_NAME,
  CLOUD_DOC_EFFECTIVE_SEARCH_MODES,
  CLOUD_DOC_INDEX_STATUS_API_PATH,
  CLOUD_DOC_ROOT_FOLDER_KEY,
  CLOUD_DOC_SEARCH_API_PATH,
  CLOUD_DOC_SEARCH_HIT_SOURCES,
  CLOUD_DOC_SEARCH_MODES,
  CLOUD_DOC_SEARCH_VISIBILITY,
  CLOUD_DOC_VECTOR_INDEX_STATUSES,
  CLOUD_DOC_WIKI_ACTIONS,
  buildCloudDocFolderReindexPath,
  buildCloudDocFolderWikiIndexPath,
  buildCloudDocReindexPath,
  type CloudDocIndexStatusSummary,
  type CloudDocSearchResponse,
  type CloudDocWikiIndexResponse,
} from '@shared/cloud-doc-search.js';

const mockT = (key: string, fallback?: string | Record<string, unknown>, vars?: Record<string, unknown>) => {
  const tpl = typeof fallback === 'string' ? fallback : key;
  const params = typeof fallback === 'object' && fallback !== null ? fallback : vars;
  if (!params) return tpl;
  return tpl.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(params[k] ?? ''));
};
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

const apiFetchMock = vi.fn();
vi.mock('../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

import {
  generateCloudDocFolderWikiIndex,
  getCloudDocIndexStatus,
  isCloudDocKnowledgeActionInFlight,
  reindexCloudDoc,
  reindexCloudDocFolder,
  runCloudDocFolderWikiWithNotice,
  runCloudDocReindexWithNotice,
  searchCloudDocs,
} from '../src/cloud-docs-search-api.js';
import {
  CloudDocsKnowledgeSearch,
  splitHighlightedSegments,
} from '../src/components/CloudDocsKnowledgeSearch.js';

function makeStatus(overrides: Partial<CloudDocIndexStatusSummary> = {}): CloudDocIndexStatusSummary {
  return {
    totalDocs: 12,
    totalChunks: 84,
    counts: {
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.PENDING]: 2,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED]: 8,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.LEXICAL_ONLY]: 1,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.UNSUPPORTED]: 0,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.EMPTY]: 0,
      [CLOUD_DOC_VECTOR_INDEX_STATUSES.FAILED]: 1,
    },
    embeddingAvailable: true,
    visibility: CLOUD_DOC_SEARCH_VISIBILITY.ACTOR_PRIVATE,
    folderId: null,
    ...overrides,
  };
}

function makeSearchResponse(overrides: Partial<CloudDocSearchResponse> = {}): CloudDocSearchResponse {
  return {
    query: 'breach clause',
    requestedMode: CLOUD_DOC_SEARCH_MODES.HYBRID,
    effectiveMode: CLOUD_DOC_EFFECTIVE_SEARCH_MODES.HYBRID,
    embeddingAvailable: true,
    visibility: CLOUD_DOC_SEARCH_VISIBILITY.ACTOR_PRIVATE,
    totalAccessibleDocs: 12,
    hits: [
      {
        docId: 'doc-1',
        name: 'Contract.docx',
        ext: 'docx',
        folderId: 'fld-1',
        folderPath: 'Legal',
        citation: '[CloudDoc: Contract.docx | id=doc-1]',
        chunkIndex: 0,
        headingPath: '§3.2 Breach Liability',
        locationLabel: 'Page 4',
        excerpt: 'The breach clause requires notice within 30 days.',
        matchedTerms: ['breach', 'clause'],
        score: 0.87,
        vectorScore: 0.82,
        lexicalScore: 0.74,
        source: CLOUD_DOC_SEARCH_HIT_SOURCES.CHUNK,
        indexStatus: CLOUD_DOC_VECTOR_INDEX_STATUSES.INDEXED,
        updatedAt: Date.now(),
      },
    ],
    ...overrides,
  };
}

describe('cloud-docs-search-api', () => {
  beforeEach(() => { apiFetchMock.mockReset(); });

  it('reuses shared endpoint constants and payloads', async () => {
    apiFetchMock.mockResolvedValue({});
    await searchCloudDocs({ query: '  budget  ', folderId: 'fld-9', mode: CLOUD_DOC_SEARCH_MODES.VECTOR, limit: 5 });
    expect(apiFetchMock).toHaveBeenCalledWith(
      CLOUD_DOC_SEARCH_API_PATH,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ query: 'budget', folderId: 'fld-9', limit: 5, mode: CLOUD_DOC_SEARCH_MODES.VECTOR }),
      }),
    );

    await getCloudDocIndexStatus({ folderId: 'fld-9' });
    expect(apiFetchMock).toHaveBeenCalledWith(
      `${CLOUD_DOC_INDEX_STATUS_API_PATH}?folderId=fld-9`,
      expect.objectContaining({ method: 'GET' }),
    );

    await reindexCloudDoc('doc-42', { force: true });
    expect(apiFetchMock).toHaveBeenCalledWith(
      buildCloudDocReindexPath('doc-42'),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ force: true }) }),
    );

    await reindexCloudDocFolder(null, { force: true });
    expect(apiFetchMock).toHaveBeenCalledWith(
      buildCloudDocFolderReindexPath(CLOUD_DOC_ROOT_FOLDER_KEY),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ force: true }) }),
    );

    await generateCloudDocFolderWikiIndex(null, { name: '_Index.md' });
    expect(apiFetchMock).toHaveBeenCalledWith(
      buildCloudDocFolderWikiIndexPath(CLOUD_DOC_ROOT_FOLDER_KEY),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: '_Index.md' }) }),
    );
  });
});

describe('CloudDocsKnowledgeSearch component', () => {
  beforeEach(() => { apiFetchMock.mockReset(); });
  afterEach(() => { cleanup(); });

  it('switches to content search, renders hybrid hits with location/badge/score, and opens doc on click', async () => {
    const onOpenDoc = vi.fn();
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith(CLOUD_DOC_INDEX_STATUS_API_PATH)) return makeStatus();
      if (path === CLOUD_DOC_SEARCH_API_PATH) return makeSearchResponse();
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId } = render(
      <CloudDocsKnowledgeSearch
        folderId="fld-1"
        canWrite
        onOpenDoc={onOpenDoc}
        onRefreshDocs={vi.fn()}
      />,
    );

    await waitFor(() => expect(getByTestId('cdoc-index-status-bar').textContent).toContain('8/12'));
    expect(getByTestId('cdoc-status-pending').textContent).toContain('2');
    expect(getByTestId('cdoc-status-lexical').textContent).toContain('1');
    expect(getByTestId('cdoc-status-failed').textContent).toContain('1');

    fireEvent.click(getByTestId('cdoc-ksearch-tab-content'));
    const input = getByTestId('cdoc-ksearch-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'breach clause' } });
    fireEvent.submit(input.closest('form')!);

    await waitFor(() => expect(getByTestId('cdoc-ksearch-results')).toBeTruthy());
    expect(getByTestId('cdoc-ksearch-match-badge').textContent).toBe('Hybrid');
    expect(getByTestId('cdoc-ksearch-location').textContent).toBe('§3.2 Breach Liability');
    expect(getByTestId('cdoc-ksearch-score').textContent).toBe('87%');
    expect(getByTestId('cdoc-ksearch-excerpt').querySelectorAll('mark').length).toBe(2);

    fireEvent.click(getByTestId('cdoc-ksearch-hit-doc-1'));
    expect(onOpenDoc).toHaveBeenCalledWith('doc-1');
  });

  it('escapes HTML/script payloads safely (no dangerouslySetInnerHTML XSS)', async () => {
    const xssTitle = '<img src=x onerror=alert(1)> Plan.md';
    const xssExcerpt = '<script>alert("xss")</script> breach clause safe text';
    expect(splitHighlightedSegments(xssExcerpt, ['breach']).some((s) => s.hit)).toBe(true);

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith(CLOUD_DOC_INDEX_STATUS_API_PATH)) return makeStatus();
      if (path === CLOUD_DOC_SEARCH_API_PATH) {
        const res = makeSearchResponse();
        res.hits[0]!.name = xssTitle;
        res.hits[0]!.excerpt = xssExcerpt;
        return res;
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { container, getByTestId } = render(
      <CloudDocsKnowledgeSearch folderId={null} canWrite onOpenDoc={vi.fn()} onRefreshDocs={vi.fn()} />,
    );
    fireEvent.click(getByTestId('cdoc-ksearch-tab-content'));
    const input = getByTestId('cdoc-ksearch-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'breach' } });
    fireEvent.submit(input.closest('form')!);

    await waitFor(() => expect(getByTestId('cdoc-ksearch-results')).toBeTruthy());
    expect(container.querySelectorAll('script').length).toBe(0);
    expect(container.querySelectorAll('img').length).toBe(0);
    expect(getByTestId('cdoc-ksearch-excerpt').textContent).toContain('<script>alert("xss")</script>');
  });

  it('skips empty queries and displays lexical_fallback & empty-result notices', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith(CLOUD_DOC_INDEX_STATUS_API_PATH)) return makeStatus({ embeddingAvailable: false });
      if (path === CLOUD_DOC_SEARCH_API_PATH) {
        return makeSearchResponse({
          effectiveMode: CLOUD_DOC_EFFECTIVE_SEARCH_MODES.LEXICAL_FALLBACK,
          embeddingAvailable: false,
          hits: [],
        });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId } = render(
      <CloudDocsKnowledgeSearch folderId={null} canWrite onOpenDoc={vi.fn()} onRefreshDocs={vi.fn()} />,
    );
    await waitFor(() => expect(getByTestId('cdoc-status-offline')).toBeTruthy());

    fireEvent.click(getByTestId('cdoc-ksearch-tab-content'));
    const input = getByTestId('cdoc-ksearch-input') as HTMLInputElement;
    fireEvent.submit(input.closest('form')!);
    expect(apiFetchMock.mock.calls.filter((c) => c[0] === CLOUD_DOC_SEARCH_API_PATH)).toHaveLength(0);

    fireEvent.input(input, { target: { value: 'nonexistent term' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(getByTestId('cdoc-ksearch-fallback-notice')).toBeTruthy());
    expect(getByTestId('cdoc-ksearch-empty')).toBeTruthy();
  });

  it('discards stale responses during rapid consecutive searches', async () => {
    let resolveFirst!: (val: CloudDocSearchResponse) => void;
    let resolveSecond!: (val: CloudDocSearchResponse) => void;
    let searchCall = 0;

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith(CLOUD_DOC_INDEX_STATUS_API_PATH)) return makeStatus();
      if (path === CLOUD_DOC_SEARCH_API_PATH) {
        searchCall += 1;
        if (searchCall === 1) {
          return new Promise<CloudDocSearchResponse>((resolve) => { resolveFirst = resolve; });
        }
        return new Promise<CloudDocSearchResponse>((resolve) => { resolveSecond = resolve; });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId } = render(
      <CloudDocsKnowledgeSearch folderId={null} canWrite onOpenDoc={vi.fn()} onRefreshDocs={vi.fn()} />,
    );
    fireEvent.click(getByTestId('cdoc-ksearch-tab-content'));
    const input = getByTestId('cdoc-ksearch-input') as HTMLInputElement;

    fireEvent.input(input, { target: { value: 'old query' } });
    fireEvent.submit(input.closest('form')!);
    fireEvent.input(input, { target: { value: 'new query' } });
    fireEvent.submit(input.closest('form')!);

    await waitFor(() => expect(searchCall).toBe(2));
    // Resolve newer first, then stale older response
    resolveSecond(makeSearchResponse({
      query: 'new query',
      hits: [{ ...makeSearchResponse().hits[0]!, docId: 'doc-new', name: 'NewResult.md' }],
    }));
    await waitFor(() => expect(getByTestId('cdoc-ksearch-hit-doc-new')).toBeTruthy());

    resolveFirst(makeSearchResponse({
      query: 'old query',
      hits: [{ ...makeSearchResponse().hits[0]!, docId: 'doc-old', name: 'OldResult.md' }],
    }));
    await new Promise((r) => setTimeout(r, 20));
    expect(getByTestId('cdoc-ksearch-results').textContent).toContain('NewResult.md');
    expect(getByTestId('cdoc-ksearch-results').textContent).not.toContain('OldResult.md');
  });

  it('guards reindex and wiki generation against re-entrancy, refreshes and opens generated wiki, and disables writes on read-only folders', async () => {
    let resolveReindex!: (val: unknown) => void;
    let resolveWiki!: (val: CloudDocWikiIndexResponse) => void;
    let reindexCalls = 0;
    let wikiCalls = 0;

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith(CLOUD_DOC_INDEX_STATUS_API_PATH)) return makeStatus();
      if (path === buildCloudDocFolderReindexPath('fld-1')) {
        reindexCalls += 1;
        return new Promise((resolve) => { resolveReindex = resolve; });
      }
      if (path === buildCloudDocFolderWikiIndexPath('fld-1')) {
        wikiCalls += 1;
        return new Promise((resolve) => { resolveWiki = resolve; });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const onOpenDoc = vi.fn();
    const onRefreshDocs = vi.fn(async () => {});
    const onNotice = vi.fn();

    const { getByTestId, rerender } = render(
      <CloudDocsKnowledgeSearch
        folderId="fld-1"
        canWrite
        onOpenDoc={onOpenDoc}
        onRefreshDocs={onRefreshDocs}
        onNotice={onNotice}
      />,
    );

    await waitFor(() => expect(getByTestId('cdoc-index-status-bar').textContent).toContain('8/12'));

    // Re-entrancy guard on reindex
    fireEvent.click(getByTestId('cdoc-reindex-folder-btn'));
    fireEvent.click(getByTestId('cdoc-reindex-folder-btn'));
    expect(reindexCalls).toBe(1);
    resolveReindex({ ok: true, results: [], indexed: 3, lexicalOnly: 0, skipped: 0, failed: 0 });
    await waitFor(() => expect(onNotice).toHaveBeenCalled());

    // Re-entrancy guard + refresh + open doc on Wiki generation
    fireEvent.click(getByTestId('cdoc-generate-wiki-btn'));
    fireEvent.click(getByTestId('cdoc-generate-wiki-btn'));
    expect(wikiCalls).toBe(1);
    resolveWiki({
      ok: true,
      action: CLOUD_DOC_WIKI_ACTIONS.CREATED,
      doc: {
        id: 'wiki-doc-9',
        userId: 'u1',
        folderId: 'fld-1',
        name: CLOUD_DOC_DEFAULT_WIKI_NAME,
        mimeType: 'text/markdown',
        sizeBytes: 120,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      citation: `[CloudDoc: ${CLOUD_DOC_DEFAULT_WIKI_NAME} | id=wiki-doc-9]`,
      folderId: 'fld-1',
      folderName: 'Legal',
      docCount: 3,
      folderCount: 0,
    });
    await waitFor(() => expect(onOpenDoc).toHaveBeenCalledWith('wiki-doc-9'));
    expect(onRefreshDocs).toHaveBeenCalledTimes(1);

    // Read-only shared folder disables both write actions and skips API calls
    rerender(
      <CloudDocsKnowledgeSearch
        folderId="fld-ro"
        canWrite={false}
        onOpenDoc={onOpenDoc}
        onRefreshDocs={onRefreshDocs}
      />,
    );
    expect((getByTestId('cdoc-reindex-folder-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((getByTestId('cdoc-generate-wiki-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByTestId('cdoc-reindex-folder-btn'));
    fireEvent.click(getByTestId('cdoc-generate-wiki-btn'));
    expect(reindexCalls).toBe(1);
    expect(wikiCalls).toBe(1);
  });

  it('drops stale responses during 220ms debounce, on folder switch, and after delayed reindex', async () => {
    let resolveSearchA!: (val: CloudDocSearchResponse) => void;
    let resolveReindex!: (val: unknown) => void;
    let resolveStatus1!: (val: CloudDocIndexStatusSummary) => void;
    const searchedQueries: string[] = [];

    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.startsWith(CLOUD_DOC_INDEX_STATUS_API_PATH)) {
        if (path.includes('folderId=fld-1')) {
          return new Promise<CloudDocIndexStatusSummary>((resolve) => { resolveStatus1 = resolve; });
        }
        return makeStatus({ totalDocs: 2, totalChunks: 4, counts: { ...makeStatus().counts, indexed: 2, pending: 0, lexical_only: 0, failed: 0 } });
      }
      if (path === buildCloudDocFolderReindexPath('fld-1')) {
        return new Promise((resolve) => { resolveReindex = resolve; });
      }
      if (path === CLOUD_DOC_SEARCH_API_PATH) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query: string };
        searchedQueries.push(body.query);
        if (body.query === 'alpha' && searchedQueries.length === 1) {
          return new Promise<CloudDocSearchResponse>((resolve) => { resolveSearchA = resolve; });
        }
        return makeSearchResponse({
          query: body.query,
          hits: [{ ...makeSearchResponse().hits[0]!, docId: `doc-${body.query}`, name: `Result-${body.query}.md` }],
        });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId, queryByTestId, rerender } = render(
      <CloudDocsKnowledgeSearch folderId="fld-1" canWrite onOpenDoc={vi.fn()} onRefreshDocs={vi.fn()} />,
    );

    // 1. Folder switch invalidates slow status for fld-1
    rerender(<CloudDocsKnowledgeSearch folderId="fld-2" canWrite onOpenDoc={vi.fn()} onRefreshDocs={vi.fn()} />);
    await waitFor(() => expect(getByTestId('cdoc-index-status-bar').textContent).toContain('2/2'));
    resolveStatus1(makeStatus({ totalDocs: 99, totalChunks: 999, counts: { ...makeStatus().counts, indexed: 99 } }));
    await new Promise((r) => setTimeout(r, 15));
    expect(getByTestId('cdoc-index-status-bar').textContent).toContain('2/2');
    expect(getByTestId('cdoc-index-status-bar').textContent).not.toContain('99/99');

    // 2. Typing beta immediately invalidates slow in-flight alpha BEFORE the 220ms debounce fires
    fireEvent.click(getByTestId('cdoc-ksearch-tab-content'));
    const input = getByTestId('cdoc-ksearch-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'alpha' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(searchedQueries).toContain('alpha'));

    fireEvent.input(input, { target: { value: 'beta' } });
    resolveSearchA(makeSearchResponse({
      query: 'alpha',
      hits: [{ ...makeSearchResponse().hits[0]!, docId: 'doc-alpha', name: 'StaleAlpha.md' }],
    }));
    await new Promise((r) => setTimeout(r, 15));
    expect(queryByTestId('cdoc-ksearch-hit-doc-alpha')).toBeNull();

    // 3. Reindex started while query was alpha, user switches to beta before reindex settles -> refresh MUST re-query beta (NEVER alpha!)
    rerender(<CloudDocsKnowledgeSearch folderId="fld-1" canWrite onOpenDoc={vi.fn()} onRefreshDocs={vi.fn()} />);
    fireEvent.input(input, { target: { value: 'alpha' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(getByTestId('cdoc-ksearch-hit-doc-alpha')).toBeTruthy());

    fireEvent.click(getByTestId('cdoc-reindex-folder-btn'));
    fireEvent.input(input, { target: { value: 'beta' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(getByTestId('cdoc-ksearch-hit-doc-beta')).toBeTruthy());
    const countBeforeReindexDone = searchedQueries.length;

    resolveReindex({ ok: true, results: [], indexed: 1, lexicalOnly: 0, skipped: 0, failed: 0 });
    await waitFor(() => expect(searchedQueries.length).toBeGreaterThan(countBeforeReindexDone));
    expect(searchedQueries.at(-1)).toBe('beta');
    await waitFor(() => expect(getByTestId('cdoc-ksearch-hit-doc-beta')).toBeTruthy());
  });

  it('shares re-entrancy locks across toolbar and context menu, releases on error for retry, and isolates per account', async () => {
    let resolveWiki!: (val: CloudDocWikiIndexResponse) => void;
    let rejectWiki!: (err: Error) => void;
    let wikiCalls = 0;
    let docReindexCalls = 0;
    let rejectDoc!: (err: Error) => void;

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith(CLOUD_DOC_INDEX_STATUS_API_PATH)) return makeStatus();
      if (path === buildCloudDocFolderWikiIndexPath('fld-lock')) {
        wikiCalls += 1;
        return new Promise<CloudDocWikiIndexResponse>((resolve, reject) => {
          resolveWiki = resolve;
          rejectWiki = reject;
        });
      }
      if (path === buildCloudDocReindexPath('doc-lock')) {
        docReindexCalls += 1;
        if (docReindexCalls === 1) {
          return new Promise((_resolve, reject) => { rejectDoc = reject; });
        }
        return { ok: true, results: [], indexed: 1, lexicalOnly: 0, skipped: 0, failed: 0 };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const tMock = (_k: string, fallback: string) => fallback;
    const onNotice = vi.fn();
    const { getByTestId } = render(
      <CloudDocsKnowledgeSearch folderId="fld-lock" accountScopeKey="acct-A" canWrite onOpenDoc={vi.fn()} onRefreshDocs={vi.fn()} />,
    );

    // Menu launches wiki generation -> toolbar button immediately disables and shares lock
    const p1 = runCloudDocFolderWikiWithNotice('fld-lock', tMock, onNotice, vi.fn(), 'acct-A');
    await waitFor(() => expect((getByTestId('cdoc-generate-wiki-btn') as HTMLButtonElement).disabled).toBe(true));
    expect(isCloudDocKnowledgeActionInFlight('folder_wiki', 'fld-lock', 'acct-A')).toBe(true);
    expect(isCloudDocKnowledgeActionInFlight('folder_wiki', 'fld-lock', 'acct-B')).toBe(false);

    // Duplicate calls from toolbar & menu are blocked
    fireEvent.click(getByTestId('cdoc-generate-wiki-btn'));
    const p2 = runCloudDocFolderWikiWithNotice('fld-lock', tMock, onNotice, vi.fn(), 'acct-A');
    expect(await p2).toBe(false);
    expect(wikiCalls).toBe(1);

    // Failure releases lock so retry succeeds
    rejectWiki(new Error('boom'));
    await p1;
    await waitFor(() => expect((getByTestId('cdoc-generate-wiki-btn') as HTMLButtonElement).disabled).toBe(false));

    const pRetry = runCloudDocFolderWikiWithNotice('fld-lock', tMock, onNotice, vi.fn(), 'acct-A');
    expect(wikiCalls).toBe(2);
    resolveWiki({
      ok: true,
      action: CLOUD_DOC_WIKI_ACTIONS.CREATED,
      doc: { id: 'w2', userId: 'u1', folderId: 'fld-lock', name: CLOUD_DOC_DEFAULT_WIKI_NAME, mimeType: 'text/markdown', sizeBytes: 10, createdAt: 1, updatedAt: 1 },
      citation: 'c', folderId: 'fld-lock', folderName: 'Lock', docCount: 1, folderCount: 0,
    });
    expect(await pRetry).toBe(true);

    // Single-doc context menu reindex lock + failure retry
    const d1 = runCloudDocReindexWithNotice('doc-lock', tMock, onNotice, vi.fn(), 'acct-A');
    expect(await runCloudDocReindexWithNotice('doc-lock', tMock, onNotice, vi.fn(), 'acct-A')).toBe(false);
    expect(docReindexCalls).toBe(1);
    rejectDoc(new Error('transient'));
    await d1;
    expect(await runCloudDocReindexWithNotice('doc-lock', tMock, onNotice, vi.fn(), 'acct-A')).toBe(true);
    expect(docReindexCalls).toBe(2);
  });

  it('safely falls back to unavailable status when index-status returns {}, null, undefined, or missing counts', async () => {
    for (const malformed of [{}, null, undefined, { totalDocs: 3, totalChunks: 5 }]) {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path.startsWith(CLOUD_DOC_INDEX_STATUS_API_PATH)) return malformed;
        throw new Error(`Unexpected path: ${path}`);
      });

      const direct = await getCloudDocIndexStatus({ folderId: 'fld-old' });
      expect(direct).toBeNull();

      const { getByTestId, unmount } = render(
        <CloudDocsKnowledgeSearch
          folderId="fld-old"
          canWrite={false}
          onOpenDoc={vi.fn()}
          onRefreshDocs={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(getByTestId('cdoc-index-status-bar').textContent).toContain('Index status unavailable');
      });
      unmount();
    }
  });
});
