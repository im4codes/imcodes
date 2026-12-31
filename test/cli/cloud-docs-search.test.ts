import { describe, expect, it, vi } from 'vitest';
import {
  CLOUD_DOC_DEFAULT_WIKI_NAME,
  CLOUD_DOC_INDEX_STATUS_API_PATH,
  CLOUD_DOC_SEARCH_API_PATH,
} from '../../shared/cloud-doc-search.js';
import {
  CLOUD_DOCS_HISTORY_ISOLATED_HEADER,
  CLOUD_DOCS_SESSION_NAME_HEADER,
  formatCloudDocCitation,
} from '../../shared/cloud-docs.js';
import { IMCODES_SESSION_ENV } from '../../shared/imcodes-send.js';
import { IMCODES_DAEMON_SESSION_NAME_ENV } from '../../shared/memory-mcp-env.js';
import { createDaemonCloudDocsToolDeps, resolveCloudDocsCredentials } from '../../src/daemon/cloud-docs-mcp-deps.js';
import { getCloudDocsGuideText } from '../../src/cli/cloud-docs-guide.js';
import { runCloudDocsCli } from '../../src/cli/cloud-docs.js';

function makeAuthArgs(): string[] {
  return ['--server-url', 'https://im.example.test', '--server-id', 'srv_1', '--token', 'tok_1'];
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('cloud-docs search, index-status, reindex, and wiki-index CLI', () => {
  it('routes search command with mode, folder, limit, and max-chunks-per-doc', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toContain(CLOUD_DOC_SEARCH_API_PATH);
      expect(init?.method).toBe('POST');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        query: '违约金比例',
        folderId: 'fld_1',
        mode: 'hybrid',
        limit: 5,
        maxChunksPerDoc: 1,
      });
      return makeJsonResponse({
        query: '违约金比例',
        requestedMode: 'hybrid',
        effectiveMode: 'hybrid',
        embeddingAvailable: true,
        visibility: 'actor_private',
        totalAccessibleDocs: 12,
        hits: [
          {
            docId: 'cdoc_abc12345678901234567',
            name: '合同.md',
            ext: '.md',
            folderId: 'fld_1',
            folderPath: '法务',
            citation: formatCloudDocCitation('合同.md', 'cdoc_abc12345678901234567'),
            chunkIndex: 0,
            headingPath: '第3章 > 3.2 违约责任',
            locationLabel: '§ 3.2 违约责任',
            excerpt: '违约金比例为 10%。',
            matchedTerms: ['违约金比例'],
            score: 0.032787,
            vectorScore: 0.91,
            lexicalScore: 4.5,
            source: 'chunk',
            indexStatus: 'indexed',
            updatedAt: 1000,
          },
        ],
      });
    });

    const res = await runCloudDocsCli(
      ['search', '违约金比例', '--folder', 'fld_1', '--mode', 'hybrid', '--limit', '5', '--max-chunks-per-doc', '1', ...makeAuthArgs()],
      { fetchImpl: fetchMock as unknown as typeof fetch, env: {} },
    );
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain(formatCloudDocCitation('合同.md', 'cdoc_abc12345678901234567'));
    expect(res.stdout).toContain('违约金比例为 10%');

    const badMode = await runCloudDocsCli(['search', 'q', '--mode', 'bogus', ...makeAuthArgs()], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    expect(badMode.exitCode).toBe(1);
    const emptyQuery = await runCloudDocsCli(['search', '   ', ...makeAuthArgs()], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    expect(emptyQuery.exitCode).toBe(1);
  });

  it('routes index-status, reindex (doc & folder), and wiki-index commands', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : undefined });

      if (url.includes(CLOUD_DOC_INDEX_STATUS_API_PATH)) {
        return makeJsonResponse({
          totalDocs: 10,
          totalChunks: 42,
          counts: { pending: 1, indexed: 7, lexical_only: 1, unsupported: 1, empty: 0, failed: 0 },
          embeddingAvailable: true,
          visibility: 'actor_private',
          folderId: 'fld_ops',
        });
      }
      if (url.endsWith('/reindex')) {
        return makeJsonResponse({ ok: true, results: [{ docId: 'cdoc_12345678901234567890', status: 'indexed', chunksIndexed: 3 }], indexed: 1, lexicalOnly: 0, skipped: 0, failed: 0 });
      }
      if (url.endsWith('/wiki-index')) {
        return makeJsonResponse({
          ok: true,
          action: 'created',
          doc: { id: 'cdoc_wiki123456789012345', name: CLOUD_DOC_DEFAULT_WIKI_NAME, ext: '.md', docVersion: 1, sizeBytes: 512 },
          citation: formatCloudDocCitation(CLOUD_DOC_DEFAULT_WIKI_NAME, 'cdoc_wiki123456789012345'),
          folderId: null,
          folderName: '根目录',
          docCount: 5,
          folderCount: 2,
        }, 201);
      }
      return makeJsonResponse({ error: 'unexpected' }, 500);
    });

    const st = await runCloudDocsCli(['index-status', '--folder', 'fld_ops', ...makeAuthArgs()], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    expect(st.exitCode, st.stderr).toBe(0);
    expect(st.stdout).toContain('indexed=7');

    const reDoc = await runCloudDocsCli(['reindex', 'cdoc_12345678901234567890', '--force', ...makeAuthArgs()], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    expect(reDoc.exitCode).toBe(0);
    expect(calls.some((c) => c.url.includes('/api/cloud-docs/cdoc_12345678901234567890/reindex'))).toBe(true);

    const reFolder = await runCloudDocsCli(['reindex', '--folder', 'root', '--limit', '10', ...makeAuthArgs()], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    expect(reFolder.exitCode).toBe(0);
    expect(calls.some((c) => c.url.includes('/api/cloud-docs/folders/root/reindex'))).toBe(true);

    const reMissing = await runCloudDocsCli(['reindex', ...makeAuthArgs()], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    expect(reMissing.exitCode).toBe(1);

    const wiki = await runCloudDocsCli(['wiki-index', '--name', '总索引.md', ...makeAuthArgs()], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    expect(wiki.exitCode).toBe(0);
    expect(wiki.stdout).toContain(formatCloudDocCitation(CLOUD_DOC_DEFAULT_WIKI_NAME, 'cdoc_wiki123456789012345'));
    expect(calls.some((c) => c.url.includes('/api/cloud-docs/folders/root/wiki-index'))).toBe(true);
  });

  it('documents search, index-status, reindex, and wiki-index in offline docs guide', () => {
    const idx = getCloudDocsGuideText('index');
    expect(idx.ok).toBe(true);
    if (idx.ok) {
      expect(idx.text).toContain('search');
      expect(idx.text).toContain('index-status');
      expect(idx.text).toContain('reindex');
      expect(idx.text).toContain('wiki-index');
    }
    const qs = getCloudDocsGuideText('quickstart');
    expect(qs.ok).toBe(true);
    if (qs.ok) {
      expect(qs.text).toContain('imcodes cloud-docs search');
      expect(qs.text).toContain('imcodes cloud-docs wiki-index');
    }
  });

  it('propagates session scope and explicit actorHistoryIsolated headers without defaulting to isolated', async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      h.forEach((v, k) => {
        flat[k] = v;
      });
      seenHeaders.push(flat);
      return makeJsonResponse({
        totalDocs: 0,
        totalChunks: 0,
        counts: { pending: 0, indexed: 0, lexical_only: 0, unsupported: 0, empty: 0, failed: 0 },
        embeddingAvailable: false,
        visibility: 'actor_private',
        folderId: null,
      });
    });

    // 1. Daemon MCP deps propagate explicit sessionName & omit unconfirmed history-isolated header.
    const deps = createDaemonCloudDocsToolDeps({
      sessionName: 'deck_shared_brain',
      loadSharedMachineAuthority: async () => null,
      loadCredential: async () => ({ serverUrl: 'https://im.example.test', serverId: 'srv_1', token: 'tok_1' }),
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    const r1 = await deps.runCli(['index-status', '--json']);
    expect(r1.exitCode, r1.stderr).toBe(0);
    expect(seenHeaders[0]?.[CLOUD_DOCS_SESSION_NAME_HEADER]).toBe('deck_shared_brain');
    expect(seenHeaders[0]?.[CLOUD_DOCS_HISTORY_ISOLATED_HEADER]).toBeUndefined();

    // 2. Explicit actorHistoryIsolated=true sends "1"; false sends "0".
    const isolatedDeps = createDaemonCloudDocsToolDeps({
      sessionName: 'deck_iso_brain',
      actorHistoryIsolated: true,
      loadSharedMachineAuthority: async () => null,
      loadCredential: async () => ({ serverUrl: 'https://im.example.test', serverId: 'srv_1', token: 'tok_1' }),
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    await isolatedDeps.runCli(['index-status', '--json']);
    expect(seenHeaders[1]?.[CLOUD_DOCS_SESSION_NAME_HEADER]).toBe('deck_iso_brain');
    expect(seenHeaders[1]?.[CLOUD_DOCS_HISTORY_ISOLATED_HEADER]).toBe('1');

    const sharedDeps = createDaemonCloudDocsToolDeps({
      sessionName: 'deck_shared_w1',
      actorHistoryIsolated: false,
      loadSharedMachineAuthority: async () => null,
      loadCredential: async () => ({ serverUrl: 'https://im.example.test', serverId: 'srv_1', token: 'tok_1' }),
      fetchImpl: fetchMock as unknown as typeof fetch,
      env: {},
    });
    await sharedDeps.runCli(['index-status', '--json']);
    expect(seenHeaders[2]?.[CLOUD_DOCS_HISTORY_ISOLATED_HEADER]).toBe('0');

    // 3. Env fallbacks resolve IMCODES_SESSION then IMCODES_DAEMON_SESSION_NAME.
    const fromEnv = await resolveCloudDocsCredentials({
      serverUrl: 'https://im.example.test',
      serverId: 'srv_1',
      token: 'tok_1',
      env: { [IMCODES_SESSION_ENV]: 'deck_env_sess' },
      loadSharedMachineAuthority: async () => null,
    });
    expect(fromEnv.status).toBe('ok');
    if (fromEnv.status === 'ok') {
      expect(fromEnv.credentials.sessionName).toBe('deck_env_sess');
      expect(fromEnv.credentials.actorHistoryIsolated).toBeUndefined();
    }

    const fromDaemonEnv = await resolveCloudDocsCredentials({
      serverUrl: 'https://im.example.test',
      serverId: 'srv_1',
      token: 'tok_1',
      env: { [IMCODES_DAEMON_SESSION_NAME_ENV]: 'deck_daemon_sess' },
      loadSharedMachineAuthority: async () => null,
    });
    expect(fromDaemonEnv.status).toBe('ok');
    if (fromDaemonEnv.status === 'ok') {
      expect(fromDaemonEnv.credentials.sessionName).toBe('deck_daemon_sess');
    }
  });
});
