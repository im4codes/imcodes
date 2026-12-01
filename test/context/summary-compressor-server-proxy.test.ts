import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextModelConfig } from '../../shared/context-types.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';

const queryMock = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (...args: unknown[]) => queryMock(...args),
}));

vi.mock('../../src/bind/bind-flow.js', () => ({
  loadCredentials: vi.fn(),
}));

import { loadCredentials } from '../../src/bind/bind-flow.js';

const loadCredentialsMock = loadCredentials as unknown as ReturnType<typeof vi.fn>;

describe('summary-compressor — server-proxy backend & summarizeTextWithCompressionModel', () => {
  beforeEach(async () => {
    queryMock.mockReset();
    loadCredentialsMock.mockReset();
    loadCredentialsMock.mockResolvedValue({
      serverId: 'srv-1',
      token: 'daemon-secret',
      workerUrl: 'https://cloud.example.invalid/',
      serverName: 'Node 1',
      boundAt: Date.now(),
    });
    const mod = await import('../../src/context/summary-compressor.js');
    mod.resetActiveCompressionRunsForTests();
    mod.resumeAcceptingCompression();
    mod.resetFailureTracking();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const mod = await import('../../src/context/summary-compressor.js');
    mod.resetActiveCompressionRunsForTests();
    mod.resetFailureTracking();
  });

  it('compressWithSdk routes server-proxy backend through POST /api/server/:id/shared-context/compress-proxy and supports failover', async () => {
    const { compressWithSdk, getCircuitBreakerStats } = await import('../../src/context/summary-compressor.js');
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ text: '## Problem\nServer proxy compressed.\n## Done\n- Checked.', model: 'gpt-4o-mini' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const proxyConfig = {
      primaryContextBackend: 'server-proxy',
      primaryContextModel: 'default',
      backupContextBackend: 'claude-code-sdk',
      backupContextModel: 'haiku',
    } as ContextModelConfig;

    const result = await compressWithSdk({
      events: [
        {
          id: 'e1',
          sessionId: 's1',
          namespace: { scope: 'personal', projectId: 'proj' },
          eventType: 'user.message',
          content: 'Check deployment plan',
          createdAt: Date.now(),
        } as never,
      ],
      modelConfig: proxyConfig,
    });

    expect(result.fromSdk).toBe(true);
    expect(result.backend).toBe('server-proxy');
    expect(result.model).toBe('gpt-4o-mini');
    expect(result.usedBackup).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://cloud.example.invalid/api/server/srv-1/shared-context/compress-proxy');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer daemon-secret');
    expect(JSON.parse(String(init.body))).toMatchObject({
      purpose: 'memory_compression',
    });

    // When server-proxy returns 503 compression_proxy_unavailable, fail over cleanly to backup SDK.
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'compression_proxy_unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    queryMock.mockImplementation(async function* () {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text: '## Problem\nBackup handled it.\n## Done\n- Fallback OK.' }] },
      };
    });

    const failoverResult = await compressWithSdk({
      events: [
        {
          id: 'e2',
          sessionId: 's1',
          namespace: { scope: 'personal', projectId: 'proj' },
          eventType: 'user.message',
          content: 'Retry via backup',
          createdAt: Date.now(),
        } as never,
      ],
      modelConfig: proxyConfig,
    });

    expect(failoverResult.fromSdk).toBe(true);
    expect(failoverResult.usedBackup).toBe(true);
    expect(failoverResult.backend).toBe('claude-code-sdk');
    expect(getCircuitBreakerStats()['server-proxy']?.consecutiveFailures).toBe(1);
  });

  it('summarizeTextWithCompressionModel redacts sensitive tokens, enforces 1-sentence bounded output, and fails over cleanly', async () => {
    const { summarizeTextWithCompressionModel } = await import('../../src/context/summary-compressor.js');

    const recordedBodies: Array<Record<string, unknown>> = [];
    const recordedHeaders: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      recordedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      recordedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          text: 'Architecture\n<spec> covering API routing and storage invariants across multiple modules and deployment environments.',
          model: 'org-summary-model',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const out = await summarizeTextWithCompressionModel({
      title: 'Architecture Spec sk-secret1234567890abcdef1234567890',
      content: 'Contains Bearer secret-bearer-token-abcdef123456 and describes API routing invariants.',
      maxChars: 80,
      modelConfig: {
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
        backupContextBackend: 'claude-code-sdk',
        backupContextModel: 'haiku',
      } as ContextModelConfig,
      serverProxyCredentials: {
        workerUrl: 'https://proxy.example.invalid',
        serverId: 'srv-9',
        token: 'tok-9',
        sharedMachineAuthority: 'auth-tok',
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(out).not.toBeNull();
    expect(out!.backend).toBe('server-proxy');
    expect(out!.model).toBe('org-summary-model');
    expect(out!.summary.length).toBeLessThanOrEqual(80);
    expect(out!.summary).not.toMatch(/[<>]/);
    expect(out!.summary).not.toContain('\n');
    expect(out!.summary.endsWith('...')).toBe(true);
    expect(recordedHeaders[0]![SHARED_MACHINE_AUTHORITY_HEADER]).toBe('auth-tok');
    // Sensitive tokens were redacted before outbound prompt dispatch.
    expect(String(recordedBodies[0]!.userPrompt)).not.toContain('sk-secret1234567890abcdef1234567890');
    expect(String(recordedBodies[0]!.userPrompt)).not.toContain('secret-bearer-token-abcdef123456');

    // Empty content returns null cleanly without invoking backend.
    const emptyOut = await summarizeTextWithCompressionModel({
      title: 'Empty',
      content: '   ',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(emptyOut).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
