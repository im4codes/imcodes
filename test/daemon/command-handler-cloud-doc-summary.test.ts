import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
  CLOUD_DOC_AUTO_SUMMARY_WS,
} from '../../shared/cloud-docs.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
  __testing__ as compressorTesting,
  resetFailureTracking,
  resumeAcceptingCompression,
  summarizeTextWithCompressionModel,
} from '../../src/context/summary-compressor.js';
import { ensureProviderConnected } from '../../src/agent/provider-registry.js';
import { setContextModelRuntimeConfig } from '../../src/context/context-model-config.js';

const { listSessionsMock } = vi.hoisted(() => ({
  listSessionsMock: vi.fn(() => []),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: listSessionsMock,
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
  markEphemeralProviderSid: vi.fn(),
  unmarkEphemeralProviderSid: vi.fn(),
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
vi.mock('../../src/daemon/provider-sessions.js', () => ({ listProviderSessions: vi.fn(() => []) }));
vi.mock('../../src/util/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/util/imc-dir.js', () => ({ ensureImcDir: vi.fn().mockResolvedValue('/tmp/imc'), imcSubDir: vi.fn((dir: string, sub: string) => `${dir}/.imc/${sub}`) }));
vi.mock('../../src/daemon/supervision-broker.js', () => ({ supervisionBroker: { decide: vi.fn() } }));
vi.mock('../../src/agent/provider-registry.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/agent/provider-registry.js')>('../../src/agent/provider-registry.js');
  return {
    ...actual,
    ensureProviderConnected: vi.fn(),
  };
});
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
    const fetchImpl = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (url.endsWith('/auto-summary/start')) {
        if (typeof body.aiSummary === 'string') {
          return new Response(
            JSON.stringify({ ok: true, updated: true, protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, proceed: true, summaryToken: 'exec-tok-main' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, updated: true }), { status: 200 });
    });

    const ok = await handleCloudDocSummaryRequest(
      {
        type: CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST,
        protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
        claimGeneration: 'v2:gen-1:0',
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
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((fetchImpl.mock.calls[0] as [string, RequestInit])[0]).toBe('https://cloud.example.invalid/api/cloud-docs/cdoc_123/auto-summary/start');
    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('https://cloud.example.invalid/api/cloud-docs/cdoc_123/auto-summary/start');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer daemon-tok');
    expect((init.headers as Record<string, string>)[SERVER_ID_HEADER]).toBe('srv-1');
    expect(JSON.parse(String(init.body))).toEqual({
      contentSha256: 'sha_abc',
      aiSummary: 'Deployment SOP covering staging rollout and health checks.',
      summaryToken: 'exec-tok-main',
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

  it('dispatches CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST cleanly through handleWebCommand and emits ACK', () => {
    const serverLink = { send: vi.fn(), sendBinary: vi.fn(), sendTimelineEvent: vi.fn(), daemonVersion: '0.1.0' };
    expect(() =>
      handleWebCommand(
        { type: CLOUD_DOC_AUTO_SUMMARY_WS.REQUEST, requestId: 'req-invalid', docId: '', name: '', contentSha256: '', excerpt: '' },
        serverLink,
      ),
    ).not.toThrow();
    expect(serverLink.send).toHaveBeenCalledWith({
      type: CLOUD_DOC_AUTO_SUMMARY_WS.ACK,
      requestId: 'req-invalid',
      docId: '',
      accepted: false,
      reason: 'invalid',
    });
  });

  it('emits queue_full ACK on overflow, checks /auto-summary/start at dequeue (0 model calls when proceed=false), and reports timeout on expired queue deadline', async () => {
    let currentNow = 1_000_000;
    const summarize = vi.fn().mockResolvedValue({ summary: 'Started item summary.', model: 'haiku', backend: 'claude-code-sdk' });
    const loadCreds = vi.fn().mockResolvedValue({
      workerUrl: 'https://cloud.example.invalid',
      serverId: 'srv-1',
      token: 'daemon-tok',
    });
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      fetchCalls.push({ url, body });
      if (url.endsWith('/auto-summary/start')) {
        if (typeof body.aiSummary === 'string') {
          return new Response(
            JSON.stringify({ ok: true, updated: true, protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL }),
            { status: 200 },
          );
        }
        if (url.includes('cdoc_abort')) {
          return new Response(JSON.stringify({ ok: true, proceed: false, reason: 'stale_or_completed' }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, proceed: true, summaryToken: 'exec-tok-1' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ ok: true, updated: true, protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL }),
        { status: 200 },
      );
    });

    const serverLink = { send: vi.fn() };
    let releaseFirst!: () => void;
    const gateSummarize = vi.fn().mockImplementation(
      () => new Promise<{ summary: string; model: string; backend: string }>((resolve) => {
        releaseFirst = () => resolve({ summary: 'First summary.', model: 'haiku', backend: 'claude-code-sdk' });
      }),
    );

    const pActive = handleCloudDocSummaryRequest(
      { requestId: 'req-1', protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL, claimGeneration: 'v2:g1:0', docId: 'cdoc_first', name: 'first.md', contentSha256: 'sha_1', excerpt: 'Body 1', summaryToken: 'disp-1' },
      { summarize: gateSummarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 2, now: () => currentNow, serverLink },
    );
    const pQueuedAbort = handleCloudDocSummaryRequest(
      { requestId: 'req-2', protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL, claimGeneration: 'v2:g2:0', docId: 'cdoc_abort', name: 'abort.md', contentSha256: 'sha_2', excerpt: 'Body 2', summaryToken: 'disp-2' },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 2, now: () => currentNow, serverLink },
    );
    const pQueuedTimeout = handleCloudDocSummaryRequest(
      { requestId: 'req-3', protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL, claimGeneration: 'v2:g3:0', docId: 'cdoc_expired', name: 'exp.md', contentSha256: 'sha_3', excerpt: 'Body 3', summaryToken: 'disp-3', queueTimeoutMs: 5_000 },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 2, now: () => currentNow, serverLink },
    );
    const pOverflow = handleCloudDocSummaryRequest(
      { requestId: 'req-4', protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL, claimGeneration: 'v2:g4:0', docId: 'cdoc_over', name: 'over.md', contentSha256: 'sha_4', excerpt: 'Body 4', summaryToken: 'disp-4' },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 2, now: () => currentNow, serverLink },
    );

    expect(await pOverflow).toBe(false);
    expect(serverLink.send).toHaveBeenCalledWith({
      type: CLOUD_DOC_AUTO_SUMMARY_WS.ACK,
      requestId: 'req-1',
      docId: 'cdoc_first',
      accepted: true,
    });
    expect(serverLink.send).toHaveBeenCalledWith({
      type: CLOUD_DOC_AUTO_SUMMARY_WS.ACK,
      requestId: 'req-4',
      docId: 'cdoc_over',
      accepted: false,
      reason: 'queue_full',
    });

    // Wait for cdoc_first to pass /auto-summary/start and enter gateSummarize before advancing clock past queueTimeoutMs
    await vi.waitFor(() => {
      expect(gateSummarize).toHaveBeenCalledTimes(1);
    });
    currentNow += 10_000;
    releaseFirst();
    expect(await pActive).toBe(true);
    expect(await pQueuedAbort).toBe(false);
    expect(await pQueuedTimeout).toBe(false);
    // Neither cdoc_abort (proceed=false) nor cdoc_expired (queue deadline expired) invoked summarize!
    expect(summarize).not.toHaveBeenCalled();
    // Active job upgraded summaryToken to exec-tok-1 from /auto-summary/start
    expect(fetchCalls.some((c) => c.url.endsWith('/cdoc_first/auto-summary/start') && typeof c.body.aiSummary === 'string' && c.body.summaryToken === 'exec-tok-1')).toBe(true);
    expect(fetchCalls.some((c) => c.url.endsWith('/cdoc_expired/auto-summary/fail') && c.body.reason === 'timeout')).toBe(true);
  });

  it('Round 4 P0#1: distinguishes claim generations for ACK and dedupe across active & queued jobs', async () => {
    const serverLink = { send: vi.fn() };
    const loadCreds = vi.fn().mockResolvedValue({
      workerUrl: 'https://cloud.example.invalid',
      serverId: 'srv-1',
      token: 'daemon-tok',
    });
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (url.endsWith('/auto-summary/start')) {
        if (typeof body.aiSummary === 'string') {
          return new Response(
            JSON.stringify({ ok: true, updated: true, protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, proceed: true, summaryToken: 'exec-b' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ ok: true, updated: true, protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL }),
        { status: 200 },
      );
    });

    let releaseA: (() => void) | undefined;
    try {
      const gateA = vi.fn().mockImplementationOnce(
        () => new Promise<{ summary: string; model: string; backend: string }>((resolve) => {
          releaseA = () => resolve({ summary: 'Old A summary', model: 'haiku', backend: 'claude-code-sdk' });
        }),
      );
      const summarizeB = vi.fn().mockResolvedValue({
        summary: 'New B summary',
        model: 'haiku',
        backend: 'claude-code-sdk',
      });

      // Claim genA is active on cdoc_gen/sha_same
      const pGenA = handleCloudDocSummaryRequest(
        {
          requestId: 'req-a',
          protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
          claimGeneration: 'v2:gen-a:0',
          docId: 'cdoc_gen',
          name: 'gen.md',
          contentSha256: 'sha_same',
          excerpt: 'Shared body',
          summaryToken: 'tok-a',
        },
        { summarize: gateA as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 2, serverLink },
      );
      await vi.waitFor(() => expect(gateA).toHaveBeenCalledTimes(1));

      // Same docId+sha with NEW claim genB must NOT be deduplicated against genA!
      const pGenB = handleCloudDocSummaryRequest(
        {
          requestId: 'req-b',
          protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
          claimGeneration: 'v2:gen-b:0',
          docId: 'cdoc_gen',
          name: 'gen.md',
          contentSha256: 'sha_same',
          excerpt: 'Shared body',
          summaryToken: 'tok-b',
        },
        { summarize: summarizeB as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 2, serverLink },
      );

      // Exact same genB replay MUST still dedupe as duplicate
      const pGenBDup = await handleCloudDocSummaryRequest(
        {
          requestId: 'req-b-dup',
          protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
          claimGeneration: 'v2:gen-b:0',
          docId: 'cdoc_gen',
          name: 'gen.md',
          contentSha256: 'sha_same',
          excerpt: 'Shared body',
          summaryToken: 'tok-b',
        },
        { summarize: summarizeB as never, loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch, maxQueueSize: 2, serverLink },
      );
      expect(pGenBDup).toBe(false);
      expect(serverLink.send).toHaveBeenCalledWith({
        type: CLOUD_DOC_AUTO_SUMMARY_WS.ACK,
        requestId: 'req-b',
        docId: 'cdoc_gen',
        accepted: true,
      });
      expect(serverLink.send).toHaveBeenCalledWith({
        type: CLOUD_DOC_AUTO_SUMMARY_WS.ACK,
        requestId: 'req-b-dup',
        docId: 'cdoc_gen',
        accepted: true,
        reason: 'duplicate',
      });

      releaseA?.();
      expect(await pGenA).toBe(true);
      expect(await pGenB).toBe(true);
      expect(summarizeB).toHaveBeenCalledTimes(1);
    } finally {
      releaseA?.();
    }
  });

  it('Round 4 P0#2: v2 fails closed on /start timeout/404/malformed-2xx, retries transient 5xx, and defers /start until compression slot acquisition', async () => {
    const loadCreds = vi.fn().mockResolvedValue({
      workerUrl: 'https://cloud.example.invalid',
      serverId: 'srv-1',
      token: 'daemon-tok',
    });
    const summarize = vi.fn().mockResolvedValue({
      summary: 'Should not run on failed /start',
      model: 'haiku',
      backend: 'claude-code-sdk',
    });

    // 1. /start 404, 403, timeout (null), malformed 200 without permit -> 0 model calls
    for (const startMock of [
      async () => new Response('not found', { status: 404 }),
      async () => new Response(JSON.stringify({ error: 'forbidden', reason: 'daemon_token_route_not_allowed' }), { status: 403 }),
      async () => { throw new Error('network timeout'); },
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    ]) {
      const calls: string[] = [];
      const fetchFail = vi.fn(async (url: string) => {
        calls.push(url);
        if (url.endsWith('/auto-summary/start')) return startMock();
        return new Response(JSON.stringify({ ok: true, cleared: true }), { status: 200 });
      });
      const ok = await handleCloudDocSummaryRequest(
        {
          protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
          claimGeneration: 'v2:fail:0',
          docId: 'cdoc_fail_closed',
          name: 'fail.md',
          contentSha256: 'sha_f',
          excerpt: 'Body',
          summaryToken: 'tok-f',
        },
        { summarize: summarize as never, loadCreds, fetchImpl: fetchFail as unknown as typeof fetch, startRetryDelayMs: 5 },
      );
      expect(ok).toBe(false);
      expect(summarize).not.toHaveBeenCalled();
      expect(calls.some((u) => u.endsWith('/auto-summary/fail'))).toBe(true);
    }

    // 2. Transient 503 retries boundedly and succeeds on attempt 3
    let startAttempt = 0;
    const fetchRetryOk = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (url.endsWith('/auto-summary/start')) {
        if (typeof body.aiSummary === 'string') {
          return new Response(
            JSON.stringify({ ok: true, updated: true, protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL }),
            { status: 200 },
          );
        }
        startAttempt += 1;
        if (startAttempt < 3) return new Response('unavailable', { status: 503 });
        return new Response(JSON.stringify({ ok: true, proceed: true, summaryToken: 'exec-retry' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ ok: true, updated: true, protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL }),
        { status: 200 },
      );
    });
    const retryOk = await handleCloudDocSummaryRequest(
      {
        protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
        claimGeneration: 'v2:retry:0',
        docId: 'cdoc_retry_ok',
        name: 'retry.md',
        contentSha256: 'sha_r',
        excerpt: 'Body',
        summaryToken: 'tok-r',
      },
      { summarize: summarize as never, loadCreds, fetchImpl: fetchRetryOk as unknown as typeof fetch, startRetryDelayMs: 5 },
    );
    expect(retryOk).toBe(true);
    expect(startAttempt).toBe(3);

    // 3. Real shared compression slot (enqueueExclusive): /start runs AFTER prior compression finishes and aborts with 0 provider calls!
    resumeAcceptingCompression();
    setContextModelRuntimeConfig({
      primaryContextBackend: 'server-proxy',
      primaryContextModel: 'm1',
      backupContextBackend: undefined,
      backupContextModel: undefined,
    });
    let releaseSlot: (() => void) | undefined;
    try {
      let slotEntered!: () => void;
      const slotEnteredPromise = new Promise<void>((r) => { slotEntered = r; });
      const proxySpy = vi.fn(async () => {
        slotEntered();
        await new Promise<void>((r) => { releaseSlot = r; });
        return new Response(JSON.stringify({ text: 'Occupied compression done', model: 'm1' }), { status: 200 });
      });
      const slotBlocker = summarizeTextWithCompressionModel({
        title: 'blocker.md',
        content: 'Holds enqueueExclusive slot.',
        serverProxyCredentials: { workerUrl: 'https://cloud.example.invalid', serverId: 'srv-1', token: 'daemon-tok' },
        fetchImpl: proxySpy as unknown as typeof fetch,
      });
      await slotEnteredPromise;

      let startInvokedAfterWait = false;
      const realStartFetch = vi.fn(async (url: string) => {
        if (url.endsWith('/auto-summary/start')) {
          startInvokedAfterWait = true;
          return new Response(JSON.stringify({ ok: true, proceed: false, reason: 'stale_or_completed' }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

      const v2WaitingOnSlot = handleCloudDocSummaryRequest(
        {
          protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
          claimGeneration: 'v2:slot:0',
          docId: 'cdoc_slot_wait',
          name: 'slot.md',
          contentSha256: 'sha_slot',
          excerpt: 'Waiting on real compression slot',
          summaryToken: 'tok-slot',
        },
        { loadCreds, fetchImpl: realStartFetch as unknown as typeof fetch },
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(startInvokedAfterWait).toBe(false);

      releaseSlot?.();
      await slotBlocker;
      expect(await v2WaitingOnSlot).toBe(false);
      expect(startInvokedAfterWait).toBe(true);
      // Proxy only called once (for blocker.md), NEVER for slot.md!
      expect(proxySpy).toHaveBeenCalledTimes(1);
    } finally {
      releaseSlot?.();
      setContextModelRuntimeConfig(null);
    }
  });

  it('Round 4 P0#4: preserves legacy 7699a5fe5 auto-summary round-trip and fails closed when v2 writeback hits an old pod', async () => {
    const loadCreds = vi.fn().mockResolvedValue({
      workerUrl: 'https://cloud.example.invalid',
      serverId: 'srv-1',
      token: 'daemon-tok',
    });
    const summarize = vi.fn().mockResolvedValue({
      summary: 'Compat summary',
      model: 'haiku',
      backend: 'claude-code-sdk',
    });

    // 1. Old Pod (7699a5fe5) JWT without claimToken and without protocolVersion -> skips /start, posts /auto-summary directly
    const payloadB64 = Buffer.from(JSON.stringify({
      scope: 'cloud_doc_auto_summary',
      docId: 'cdoc_legacy',
      sub: 'owner-1',
      serverId: 'srv-1',
      contentSha256: 'sha_old',
    })).toString('base64url');
    const oldPodJwt = `hdr.${payloadB64}.sig`;
    const oldUrls: string[] = [];
    const oldFetch = vi.fn(async (url: string) => {
      oldUrls.push(url);
      if (!url.endsWith('/auto-summary')) return new Response('forbidden', { status: 403 });
      return new Response(JSON.stringify({ ok: true, updated: true }), { status: 200 });
    });
    const legacyOk = await handleCloudDocSummaryRequest(
      {
        docId: 'cdoc_legacy',
        name: 'legacy.md',
        contentSha256: 'sha_old',
        excerpt: 'Old pod doc content',
        summaryToken: oldPodJwt,
      },
      { summarize: summarize as never, loadCreds, fetchImpl: oldFetch as unknown as typeof fetch },
    );
    expect(legacyOk).toBe(true);
    expect(oldUrls).toEqual(['https://cloud.example.invalid/api/cloud-docs/cdoc_legacy/auto-summary']);

    // 2. Round 5 P0#1: Single-hop v2 completion hitting Old Pod (where /auto-summary WOULD mutate ai_summary without SHA!)
    // Daemon MUST post completion to /auto-summary/start so Old Pod returns 403 and NEVER runs /auto-summary writer!
    const oldPodRow = { ai_summary: '', ai_summary_content_sha256: null as string | null };
    let oldAutoSummaryCalls = 0;
    const v2OldCallbackUrls: string[] = [];
    const v2OldCallbackFetch = vi.fn(async (url: string, init?: RequestInit) => {
      v2OldCallbackUrls.push(url);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (url.endsWith('/auto-summary/start')) {
        if (typeof body.aiSummary === 'string') {
          // Completion hits Old Pod 7699a5fe5 (403 route not allowed, zero DB mutation!)
          return new Response(JSON.stringify({ error: 'forbidden', reason: 'daemon_token_route_not_allowed' }), { status: 403 });
        }
        return new Response(JSON.stringify({ ok: true, proceed: true, summaryToken: 'exec-old-cb' }), { status: 200 });
      }
      if (url.endsWith('/auto-summary')) {
        oldAutoSummaryCalls += 1;
        oldPodRow.ai_summary = String(body.aiSummary ?? '');
        return new Response(JSON.stringify({ ok: true, updated: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, cleared: true }), { status: 200 });
    });
    const v2FailOk = await handleCloudDocSummaryRequest(
      {
        protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
        claimGeneration: 'v2:oldcb:0',
        docId: 'cdoc_old_cb',
        name: 'oldcb.md',
        contentSha256: 'sha_ocb',
        excerpt: 'Body',
        summaryToken: 'disp-ocb',
      },
      { summarize: summarize as never, loadCreds, fetchImpl: v2OldCallbackFetch as unknown as typeof fetch },
    );
    expect(v2FailOk).toBe(false);
    expect(oldAutoSummaryCalls).toBe(0);
    expect(oldPodRow.ai_summary).toBe('');
    expect(oldPodRow.ai_summary_content_sha256).toBeNull();
    expect(v2OldCallbackUrls.some((u) => u.endsWith('/auto-summary/fail'))).toBe(true);

    // 3. Same v2 completion hitting New Pod (/auto-summary/start with aiSummary) atomically commits summary + content SHA
    const newPodRow = { ai_summary: '', ai_summary_content_sha256: null as string | null };
    const v2NewFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (url.endsWith('/auto-summary/start')) {
        if (typeof body.aiSummary === 'string') {
          newPodRow.ai_summary = body.aiSummary;
          newPodRow.ai_summary_content_sha256 = String(body.contentSha256);
          return new Response(
            JSON.stringify({ ok: true, updated: true, protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, proceed: true, summaryToken: 'exec-new-cb' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 500 });
    });
    const v2NewOk = await handleCloudDocSummaryRequest(
      {
        protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
        claimGeneration: 'v2:newcb:0',
        docId: 'cdoc_new_cb',
        name: 'newcb.md',
        contentSha256: 'sha_ncb',
        excerpt: 'Body',
        summaryToken: 'disp-ncb',
      },
      { summarize: summarize as never, loadCreds, fetchImpl: v2NewFetch as unknown as typeof fetch },
    );
    expect(v2NewOk).toBe(true);
    expect(newPodRow.ai_summary).toBe('Compat summary');
    expect(newPodRow.ai_summary_content_sha256).toBe('sha_ncb');
  });

  it('auditor: v1 and v2 cloud doc summary fall through to active codex-sdk luna when manual primary and backup breakers are open', async () => {
    const completeListeners = new Set<(sid: string, msg: { content: string }) => void>();
    const errorListeners = new Set<(sid: string, err: unknown) => void>();
    const codexProvider = {
      id: 'codex-sdk',
      capabilities: { sessionSystemPrompt: true },
      createSession: vi.fn(async () => 'doc-codex-sid'),
      send: vi.fn(async (sid: string) => {
        queueMicrotask(() => {
          for (const cb of completeListeners) {
            cb(sid, { content: 'Luna cloud doc summary.' });
          }
        });
      }),
      endSession: vi.fn(async () => {}),
      onComplete(cb: (sid: string, msg: { content: string }) => void) {
        completeListeners.add(cb);
        return () => { completeListeners.delete(cb); };
      },
      onError(cb: (sid: string, err: unknown) => void) {
        errorListeners.add(cb);
        return () => { errorListeners.delete(cb); };
      },
    };
    vi.mocked(ensureProviderConnected).mockResolvedValue(codexProvider as never);
    listSessionsMock.mockReturnValue([
      { name: 'deck_app_brain', agentType: 'codex-sdk', state: 'idle', updatedAt: Date.now() },
    ] as never);

    setContextModelRuntimeConfig({
      modelSelectionMode: 'manual',
      primaryContextBackend: 'agy-sdk',
      primaryContextModel: 'gemini-3.8-flash-low',
      backupContextBackend: 'claude-code-sdk',
      backupContextModel: 'haiku',
    });
    resetFailureTracking();
    resumeAcceptingCompression();
    const now = Date.now();
    for (let i = 0; i < 3; i += 1) {
      compressorTesting.recordFailure('agy-sdk', now);
      compressorTesting.recordFailure('claude-code-sdk', now);
    }

    const loadCreds = vi.fn().mockResolvedValue({
      workerUrl: 'https://cloud.example.invalid',
      serverId: 'srv-1',
      token: 'daemon-tok',
    });

    try {
      // v1 path
      const v1Posted: Array<Record<string, unknown>> = [];
      const v1Fetch = vi.fn(async (_url: string, init?: RequestInit) => {
        v1Posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      const v1Ok = await handleCloudDocSummaryRequest(
        {
          docId: 'cdoc_v1_luna',
          name: 'v1.md',
          contentSha256: 'sha_v1_luna',
          excerpt: 'Content for v1 summary',
        },
        { loadCreds, fetchImpl: v1Fetch as unknown as typeof fetch },
      );
      expect(v1Ok).toBe(true);
      expect(v1Posted[0]?.aiSummary).toBe('Luna cloud doc summary.');

      // v2 path
      const v2Bodies: Array<Record<string, unknown>> = [];
      const v2Fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        v2Bodies.push(body);
        if (url.endsWith('/auto-summary/start') && typeof body.aiSummary !== 'string') {
          return new Response(JSON.stringify({ ok: true, proceed: true, summaryToken: 'exec-v2-luna' }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, updated: true, protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL }), { status: 200 });
      });
      const v2Ok = await handleCloudDocSummaryRequest(
        {
          protocolVersion: CLOUD_DOC_AUTO_SUMMARY_V2_PROTOCOL,
          claimGeneration: 'v2:luna:0',
          docId: 'cdoc_v2_luna',
          name: 'v2.md',
          contentSha256: 'sha_v2_luna',
          excerpt: 'Content for v2 summary',
          summaryToken: 'disp-v2-luna',
        },
        { loadCreds, fetchImpl: v2Fetch as unknown as typeof fetch },
      );
      expect(v2Ok).toBe(true);
      expect(v2Bodies.some((b) => b.aiSummary === 'Luna cloud doc summary.')).toBe(true);
      expect(codexProvider.createSession).toHaveBeenCalledTimes(2);
      expect(codexProvider.endSession).toHaveBeenCalledTimes(2);
    } finally {
      setContextModelRuntimeConfig(null);
      resetFailureTracking();
    }
  });

  it('falls back to installed opencode-sdk (big-pickle) when primary/backup breakers are open and no opencode session is active', async () => {
    const completeListeners = new Set<(sid: string, msg: { content: string }) => void>();
    const errorListeners = new Set<(sid: string, err: unknown) => void>();
    const opencodeProvider = {
      id: 'opencode-sdk',
      capabilities: { sessionSystemPrompt: true },
      createSession: vi.fn(async () => 'doc-opencode-sid'),
      send: vi.fn(async (sid: string) => {
        queueMicrotask(() => {
          for (const cb of completeListeners) {
            cb(sid, { content: 'OpenCode fallback cloud doc summary.' });
          }
        });
      }),
      endSession: vi.fn(async () => {}),
      onComplete(cb: (sid: string, msg: { content: string }) => void) {
        completeListeners.add(cb);
        return () => { completeListeners.delete(cb); };
      },
      onError(cb: (sid: string, err: unknown) => void) {
        errorListeners.add(cb);
        return () => { errorListeners.delete(cb); };
      },
    };
    vi.mocked(ensureProviderConnected).mockResolvedValue(opencodeProvider as never);
    listSessionsMock.mockReturnValue([]);

    setContextModelRuntimeConfig({
      modelSelectionMode: 'manual',
      primaryContextBackend: 'agy-sdk',
      primaryContextModel: 'gemini-3.8-flash-low',
      backupContextBackend: 'claude-code-sdk',
      backupContextModel: 'haiku',
    });
    resetFailureTracking();
    resumeAcceptingCompression();
    const now = Date.now();
    for (let i = 0; i < 3; i += 1) {
      compressorTesting.recordFailure('agy-sdk', now);
      compressorTesting.recordFailure('claude-code-sdk', now);
    }

    const loadCreds = vi.fn().mockResolvedValue({
      workerUrl: 'https://cloud.example.invalid',
      serverId: 'srv-1',
      token: 'daemon-tok',
    });
    const opencodeCli = await import('../../src/agent/providers/opencode-cli.js');
    const isEmbeddedSpy = vi.spyOn(opencodeCli, 'isEmbeddedOpenCodeRuntimeSupported').mockReturnValue(true);
    const resolveCliSpy = vi.spyOn(opencodeCli, 'resolveOpenCodeCliAsyncForSdk').mockResolvedValue('/usr/local/bin/opencode');
    const fallbackMod = await import('../../src/context/compression-fallback.js');
    fallbackMod.__resetCompressionFallbackCacheForTests();

    try {
      const posted: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      const ok = await handleCloudDocSummaryRequest(
        {
          docId: 'cdoc_opencode_fb',
          name: 'fallback.md',
          contentSha256: 'sha_oc_fb',
          excerpt: 'Fallback summary content',
        },
        { loadCreds, fetchImpl: fetchImpl as unknown as typeof fetch },
      );
      expect(ok).toBe(true);
      expect(posted[0]?.aiSummary).toBe('OpenCode fallback cloud doc summary.');
      expect(ensureProviderConnected).toHaveBeenCalledWith('opencode-sdk', {}, { fallbackOnly: true });
      expect(opencodeProvider.createSession).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'opencode/big-pickle',
      }));
    } finally {
      isEmbeddedSpy.mockRestore();
      resolveCliSpy.mockRestore();
      fallbackMod.__resetCompressionFallbackCacheForTests();
      setContextModelRuntimeConfig(null);
      resetFailureTracking();
    }
  });
});
