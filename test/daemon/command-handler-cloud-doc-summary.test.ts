import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CLOUD_DOC_AUTO_SUMMARY_WS } from '../../shared/cloud-docs.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: vi.fn(() => []),
  getSession: vi.fn(() => null),
  upsertSession: vi.fn(),
  removeSession: vi.fn(),
  updateSessionState: vi.fn(),
}));
vi.mock('../../src/agent/session-manager.js', () => ({
  startProject: vi.fn(),
  stopProject: vi.fn(),
  teardownProject: vi.fn(),
  getTransportRuntime: vi.fn(() => undefined),
  launchTransportSession: vi.fn(),
  isProviderSessionBound: vi.fn(() => false),
  persistSessionRecord: vi.fn(),
  relaunchSessionWithSettings: vi.fn(),
  stopTransportRuntimeSession: vi.fn(),
}));
vi.mock('../../src/agent/tmux.js', () => ({
  sendKeys: vi.fn(),
  sendKeysDelayedEnter: vi.fn(),
  sendRawInput: vi.fn(),
  resizeSession: vi.fn(),
  sendKey: vi.fn(),
  getPaneStartCommand: vi.fn(),
}));
vi.mock('../../src/router/message-router.js', () => ({ routeMessage: vi.fn() }));
vi.mock('../../src/daemon/terminal-streamer.js', () => ({ terminalStreamer: { subscribe: vi.fn(), unsubscribe: vi.fn(), start: vi.fn(), stop: vi.fn() } }));
vi.mock('../../src/daemon/timeline-emitter.js', () => ({ timelineEmitter: { emit: vi.fn(), on: vi.fn(() => () => {}), off: vi.fn(), epoch: 0, replay: vi.fn(() => ({ events: [], truncated: false })) } }));
vi.mock('../../src/daemon/timeline-store.js', () => ({ timelineStore: { append: vi.fn(), read: vi.fn(() => []), clear: vi.fn() } }));
vi.mock('../../src/daemon/subsession-manager.js', () => ({ startSubSession: vi.fn(), stopSubSession: vi.fn(), rebuildSubSessions: vi.fn(), detectShells: vi.fn().mockResolvedValue([]), readSubSessionResponse: vi.fn(), subSessionName: (id: string) => `deck_sub_${id}` }));
vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({ startP2pRun: vi.fn(), cancelP2pRun: vi.fn(), getP2pRun: vi.fn(() => undefined), listP2pRuns: vi.fn(() => []), serializeP2pRun: vi.fn() }));
vi.mock('../../src/daemon/session-list.js', () => ({ buildSessionList: vi.fn(async () => []) }));
vi.mock('../../src/daemon/repo-handler.js', () => ({ handleRepoCommand: vi.fn() }));
vi.mock('../../src/daemon/file-transfer-handler.js', () => ({ handleFileUpload: vi.fn(), handleFileUploadFetch: vi.fn(), handleFileDownload: vi.fn(), createProjectFileHandle: vi.fn(), createProjectFileHandleFromValidatedPath: vi.fn(), tryCreateProjectFileHandle: vi.fn(), lookupAttachment: vi.fn(() => undefined) }));
vi.mock('../../src/daemon/preview-relay.js', () => ({ handlePreviewCommand: vi.fn() }));
vi.mock('../../src/daemon/provider-sessions.js', () => ({ listProviderSessions: vi.fn(() => []) }));
vi.mock('../../src/util/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/util/imc-dir.js', () => ({ ensureImcDir: vi.fn().mockResolvedValue('/tmp/imc'), imcSubDir: vi.fn((dir: string, sub: string) => `${dir}/.imc/${sub}`) }));
vi.mock('../../src/daemon/supervision-broker.js', () => ({ supervisionBroker: { decide: vi.fn() } }));
vi.mock('../../src/daemon/supervision-automation.js', () => ({ supervisionAutomation: { init: vi.fn(), setServerLink: vi.fn(), cancelSession: vi.fn(), queueTaskIntent: vi.fn(), updateQueuedTaskIntent: vi.fn(), removeQueuedTaskIntent: vi.fn(), registerTaskIntent: vi.fn(), applySnapshotUpdate: vi.fn() } }));

import { handleCloudDocSummaryRequest, handleWebCommand } from '../../src/daemon/command-handler.js';

describe('command-handler cloud_doc.summary_request', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('summarizes excerpt and posts back to /api/cloud-docs/:id/auto-summary with server header & token', async () => {
    const summarize = vi.fn().mockResolvedValue({
      summary: 'Deployment SOP covering staging rollout and health checks.',
      model: 'gpt-6-luna',
      backend: 'codex-sdk',
    });
    const loadCreds = vi.fn().mockResolvedValue({
      workerUrl: 'https://cloud.example.invalid/',
      serverId: 'srv-1',
      token: 'daemon-tok',
    });
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, updated: true }), { status: 200 }));

    const ok = await handleCloudDocSummaryRequest(
      {
        type: CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST,
        docId: 'cdoc_123',
        name: 'deploy.md',
        contentSha256: 'sha_abc',
        excerpt: 'Step 1: run migration...',
        summaryToken: 'signed-summary-jwt',
      },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    expect(ok).toBe(true);
    expect(summarize).toHaveBeenCalledWith({ title: 'deploy.md', content: 'Step 1: run migration...' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://cloud.example.invalid/api/cloud-docs/cdoc_123/auto-summary');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer daemon-tok');
    expect((init.headers as Record<string, string>)[SERVER_ID_HEADER]).toBe('srv-1');
    expect(JSON.parse(String(init.body))).toEqual({
      contentSha256: 'sha_abc',
      aiSummary: 'Deployment SOP covering staging rollout and health checks.',
      summaryToken: 'signed-summary-jwt',
    });
  });

  it('deduplicates same doc+sha, queues distinct requests sequentially at cap=1, and drops queue overflow', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let callCount = 0;
    const summarize = vi.fn().mockImplementation(
      () => new Promise<{ summary: string; model: string; backend: string }>((resolve) => {
        callCount += 1;
        if (callCount === 1) {
          releaseFirst = () => resolve({ summary: 'Concise summary 1.', model: 'haiku', backend: 'claude-code-sdk' });
          return;
        }
        releaseSecond = () => resolve({ summary: 'Concise summary 2.', model: 'haiku', backend: 'claude-code-sdk' });
      }),
    );
    const loadCreds = vi.fn().mockResolvedValue({
      workerUrl: 'https://cloud.example.invalid',
      serverId: 'srv-1',
      token: 'daemon-tok',
    });
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, updated: true }), { status: 200 }));

    const p1 = handleCloudDocSummaryRequest(
      { docId: 'cdoc_1', name: 'a.md', contentSha256: 'sha_1', excerpt: 'Body A' },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 1 },
    );
    // Same doc+sha in flight -> dropped
    const pDupActive = handleCloudDocSummaryRequest(
      { docId: 'cdoc_1', name: 'a.md', contentSha256: 'sha_1', excerpt: 'Body A' },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 1 },
    );
    // Different doc while slot active -> queued (max active=1, FIFO queue)
    const p2 = handleCloudDocSummaryRequest(
      { docId: 'cdoc_2', name: 'b.md', contentSha256: 'sha_2', excerpt: 'Body B' },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 1 },
    );
    // Same doc+sha already queued -> dropped
    const pDupQueued = handleCloudDocSummaryRequest(
      { docId: 'cdoc_2', name: 'b.md', contentSha256: 'sha_2', excerpt: 'Body B' },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 1 },
    );
    // 3rd distinct doc exceeds maxQueueSize=1 -> dropped
    const pOverflow = handleCloudDocSummaryRequest(
      { docId: 'cdoc_3', name: 'c.md', contentSha256: 'sha_3', excerpt: 'Body C' },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 1 },
    );

    expect(await pDupActive).toBe(false);
    expect(await pDupQueued).toBe(false);
    expect(await pOverflow).toBe(false);
    expect(summarize).toHaveBeenCalledTimes(1);

    releaseFirst();
    expect(await p1).toBe(true);
    await vi.waitFor(() => {
      expect(summarize).toHaveBeenCalledTimes(2);
    });

    releaseSecond();
    expect(await p2).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('bounds multibyte excerpts/auto-summaries and releases slot on hung writeback timeout', async () => {
    const summarize = vi.fn().mockResolvedValue({
      summary: 'Summary: 第一句总结。第二句不应保留。',
      model: 'gpt-6-luna',
      backend: 'codex-sdk',
    });
    const loadCreds = vi.fn().mockResolvedValue({
      workerUrl: 'https://cloud.example.invalid',
      serverId: 'srv-1',
      token: 'daemon-tok',
    });

    // First writeback hangs until aborted; finite timeout releases slot so doc #2 succeeds.
    const hungFetch = vi.fn()
      .mockImplementationOnce((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, updated: true }), { status: 200 }));

    const hugeMultibyte = `${'中文内容'.repeat(3000)}🚀`;
    const firstOk = await handleCloudDocSummaryRequest(
      { docId: 'cdoc_hung', name: 'big.md', contentSha256: 'sha_h', excerpt: hugeMultibyte },
      { summarize: summarize as never, loadCreds, fetchImpl: hungFetch as unknown as typeof fetch, writebackTimeoutMs: 25 },
    );
    expect(firstOk).toBe(false);
    const passedExcerpt = summarize.mock.calls[0]![0].content as string;
    expect(Buffer.byteLength(passedExcerpt, 'utf8')).toBeLessThanOrEqual(8192);

    const secondOk = await handleCloudDocSummaryRequest(
      { docId: 'cdoc_next', name: 'next.md', contentSha256: 'sha_n', excerpt: 'Second doc excerpt' },
      { summarize: summarize as never, loadCreds, fetchImpl: hungFetch as unknown as typeof fetch, writebackTimeoutMs: 25 },
    );
    expect(secondOk).toBe(true);
    const body = JSON.parse(String((hungFetch.mock.calls[1]![1] as RequestInit).body));
    expect(body.aiSummary).toBe('第一句总结。');
  });

  it('dispatches CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST cleanly through handleWebCommand without throwing', () => {
    const serverLink = { send: vi.fn(), sendBinary: vi.fn(), sendTimelineEvent: vi.fn(), daemonVersion: '0.1.0' };
    expect(() =>
      handleWebCommand(
        { type: CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST, docId: '', name: '', contentSha256: '', excerpt: '' },
        serverLink,
      ),
    ).not.toThrow();
  });
});
