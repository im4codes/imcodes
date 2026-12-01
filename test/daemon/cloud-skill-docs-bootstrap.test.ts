import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __clearCloudSkillDocsIndexCacheForTests,
  cloudDocCreateClient,
  fetchCloudSkillDocsIndex,
  invalidateCloudSkillDocsIndexCache,
  readCloudSkillDocsCacheEpoch,
} from '../../src/daemon/cloud-docs-mcp-client.js';
import { handleWebCommand } from '../../src/daemon/command-handler.js';
import { CLOUD_SKILL_DOCS_WS } from '../../shared/cloud-docs.js';
import { SESSION_COMPACT_COMMAND } from '../../shared/session-control-commands.js';
import type { TransportContextBootstrap } from '../../src/agent/runtime-context-bootstrap.js';
import {
  BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS,
  __clearOriginUrlCacheForTests,
  buildTransportStartupMemory,
  resolveTransportContextBootstrap,
} from '../../src/agent/runtime-context-bootstrap.js';
import { buildProviderContextPayload } from '../../src/agent/transport-runtime-assembly.js';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import type { ProviderError, ProviderStatusUpdate, ProviderUsageUpdate, ToolCallEvent, TransportProvider } from '../../src/agent/transport-provider.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import { resetAllSummarySyncHistories } from '../../src/context/summary-sync-history.js';
import { configureSharedContextRuntime } from '../../src/context/shared-context-runtime.js';
import { setMemoryDaemonEnabled } from '../../src/store/memory-daemon-switch.js';
import { setMemoryInjectionEnabled } from '../../src/context/memory-injection-toggle.js';
import { getSession, removeSession, upsertSession } from '../../src/store/session-store.js';
import { EXECUTION_CLONE_IDENTITY_DENYLIST } from '../../src/daemon/execution-clone.js';
import { runCloudDocsCli } from '../../src/cli/cloud-docs.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('Cloud Skill Docs Daemon Cache, Bootstrap Injection, and CLI --folder', () => {
  let server: http.Server;
  let baseUrl: string;
  let requestLog: string[] = [];
  let skillIndexStatus = 200;
  let skillIndexPayload: unknown = {
    docs: [
      {
        id: 'cdoc_skill_1',
        name: 'deploy.md',
        folderId: 'cdf_skills',
        folderPath: 'Skills',
        summary: 'Zero-downtime deploy steps',
        aiIndexMode: 'auto',
        shared: true,
        ownerName: 'Alice',
        updatedAt: 1000,
      },
    ],
    foldedFolders: [],
    totalMatched: 1,
    truncated: false,
  };
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'cloud-skill-boot-'));
    __clearCloudSkillDocsIndexCacheForTests();
    __clearOriginUrlCacheForTests();
    requestLog = [];
    skillIndexStatus = 200;
    skillIndexPayload = {
      docs: [
        {
          id: 'cdoc_skill_1',
          name: 'deploy.md',
          folderId: 'cdf_skills',
          folderPath: 'Skills',
          summary: 'Zero-downtime deploy steps',
          aiIndexMode: 'auto',
          shared: true,
          ownerName: 'Alice',
          updatedAt: 1000,
        },
      ],
      foldedFolders: [],
      totalMatched: 1,
      truncated: false,
    };

    server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      const smaHeader = typeof req.headers['x-imcodes-shared-machine-authority'] === 'string'
        ? req.headers['x-imcodes-shared-machine-authority']
        : '';
      requestLog.push(`${req.method ?? 'GET'} ${url}`);
      if (url === '/api/cloud-docs/skill-index') {
        if (smaHeader === 'sma-bob-turn') {
          res.writeHead(skillIndexStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            docs: [{
              id: 'cdoc_bob_1', name: 'bob-skill.md', folderId: 'fld_bob', folderPath: 'Skills',
              summary: 'BOB_PARTICIPANT_ONLY', aiIndexMode: 'auto', shared: true, ownerName: 'Bob', updatedAt: 2000,
            }],
            foldedFolders: [],
            totalMatched: 1,
            truncated: false,
          }));
          return;
        }
        res.writeHead(skillIndexStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(skillIndexPayload));
        return;
      }
      if (url.startsWith('/api/cloud-docs/blank')) {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ doc: { id: 'cdoc_new', name: 'New.md', ext: '.md', docVersion: 1, sizeBytes: 5 } }));
        return;
      }
      if (url.startsWith('/api/cloud-docs?folderId=cdf_shared_1')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          folders: [],
          docs: [],
          sharedFolders: [{ id: 'cdf_sub', userId: 'u1', parentId: 'cdf_shared_1', name: 'Sub', createdAt: 1, updatedAt: 1, role: 'viewer', allowDownload: true, ownerName: 'Alice', ownerUsername: 'alice', sharedTeamName: null }],
          sharedDocs: [{ id: 'cdoc_shared_1', userId: 'u1', folderId: 'cdf_shared_1', name: 'SharedSkill.md', ext: '.md', mimeType: 'text/markdown', sizeBytes: 12, docVersion: 1, createdAt: 1, updatedAt: 1, lastOpenedAt: null, role: 'viewer', allowDownload: true, ownerName: 'Alice', ownerUsername: 'alice', sharedVia: 'folder', sharedTeamName: null, folderName: 'Skills' }],
        }));
        return;
      }
      if (url === '/api/shared-context/memory/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    configureSharedContextRuntime(null);
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('binds owner cache to token identity, skips cache/in-flight for delegated actors, invalidates across epochs, and blocks pre-write stale GET refill', async () => {
    vi.stubEnv('IMCODES_CLOUD_SKILL_CACHE_EPOCH_DIR', join(tempDir, 'epochs'));
    const ownerCreds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-1' };
    const rotatedCreds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-2' };
    const actorACreds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-1', sharedMachineAuthority: 'sma-actor-a' };
    const actorBCreds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-1', sharedMachineAuthority: 'sma-actor-b' };

    const first = await fetchCloudSkillDocsIndex(ownerCreds);
    const second = await fetchCloudSkillDocsIndex(ownerCreds);
    expect(first?.docs).toHaveLength(1);
    expect(second?.docs).toHaveLength(1);
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

    // Token rotation must not hit stale token cache
    await fetchCloudSkillDocsIndex(rotatedCreds);
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(2);

    // Delegated shared-machine actors bypass owner & peer cache/in-flight completely
    await fetchCloudSkillDocsIndex(actorACreds);
    await fetchCloudSkillDocsIndex(actorACreds);
    await fetchCloudSkillDocsIndex(actorBCreds);
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(5);

    // Write invalidates owner cache + cross-process epoch
    await cloudDocCreateClient(ownerCreds, { kind: 'doc', type: 'md', name: 'New.md', content: 'hi' });
    await fetchCloudSkillDocsIndex(ownerCreds);
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(6);

    // Stale pre-write in-flight GET completing AFTER invalidation must NOT refill cache OR return stale value
    let resolveStale!: (res: Response) => void;
    let callCount = 0;
    const delayedThenFreshFetch = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify(skillIndexPayload), { status: 200 }));
    });
    const inflightPromise = fetchCloudSkillDocsIndex(
      { ...ownerCreds, fetchImpl: delayedThenFreshFetch as unknown as typeof fetch },
      { forceRefresh: true },
    );
    invalidateCloudSkillDocsIndexCache('srv-1');
    resolveStale(new Response(JSON.stringify({
      docs: [{ id: 'cdoc_stale', name: 'STALE.md', folderId: null, folderPath: null, summary: 'Old', aiIndexMode: 'auto', shared: false, updatedAt: 1 }],
      foldedFolders: [],
      totalMatched: 1,
      truncated: false,
    }), { status: 200 }));
    const retriedResult = await inflightPromise;
    expect(retriedResult?.docs[0]?.id).toBe('cdoc_skill_1'); // Never returns cdoc_stale!
    expect(delayedThenFreshFetch).toHaveBeenCalledTimes(2);

    // Next owner read is served from the refilled fresh cache (no extra HTTP request needed)
    const fresh = await fetchCloudSkillDocsIndex(ownerCreds);
    expect(fresh?.docs[0]?.id).toBe('cdoc_skill_1');
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(6);
  });

  it('prevents owner launch artifact from leaking to participant first turn under deferred and timeout bootstrap paths', async () => {
    vi.stubEnv('IMCODES_TRANSPORT_CONTEXT_BUDGET_MS', '150');
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch-rt.json'));
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-rt' });
    setMemoryDaemonEnabled(false);

    const makeRuntimeProvider = () => ({
      id: 'test-transport',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities: {
        streaming: true,
        toolCalling: false,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn(),
      createSession: vi.fn().mockResolvedValue('prov-1'),
      endSession: vi.fn(),
      onDelta: (_cb: (s: string, d: MessageDelta) => void) => () => undefined,
      onComplete: (_cb: (s: string, m: AgentMessage) => void) => () => undefined,
      onError: (_cb: (s: string, e: ProviderError) => void) => () => undefined,
      onApprovalRequest: () => undefined,
      onStatus: (_cb: (s: string, s2: ProviderStatusUpdate) => void) => () => undefined,
      onUsage: (_cb: (s: string, u: ProviderUsageUpdate) => void) => () => undefined,
      onToolCall: (_cb: (s: string, t: ToolCallEvent) => void) => () => undefined,
      respondApproval: vi.fn().mockResolvedValue(undefined),
    } as TransportProvider);

    const ns = { scope: 'personal' as const, projectId: 'github.com/acme/demo', userId: 'owner-1' };
    const ownerBootstrap = await resolveTransportContextBootstrap({
      projectDir: tempDir,
      transportConfig: { sharedContextNamespace: ns },
    });
    expect(ownerBootstrap.startupMemory?.cloudSkillDocsBinding?.actorKind).toBe('owner');
    expect(ownerBootstrap.startupMemory?.injectedText).toContain('Zero-downtime deploy steps');

    // Case 1: Deferred launch bootstrap resolves with OWNER artifact right before participant Turn 1
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    const prov1 = makeRuntimeProvider();
    const rt1 = new TransportSessionRuntime(prov1, 'deck_owner_deferred_to_part');
    rt1.setContextBootstrapResolver(async () => ownerBootstrap);
    rt1.deferContextBootstrap(Promise.resolve(ownerBootstrap));
    await rt1.initialize({ sessionKey: 'deck_owner_deferred_to_part' });
    rt1.send('Hello from Bob', 'msg-bob-1', undefined, undefined, {
      sharedActor: {
        origin: 'shared-server',
        effectiveActorRole: 'participant',
        actorUserId: 'user-bob',
        snapshot: { target: { kind: 'server', serverId: 'srv-1' } },
      },
      sharedMachineAuthority: 'sma-bob-turn',
    });
    await vi.waitFor(() => expect(prov1.send).toHaveBeenCalled(), { timeout: 5_000 });
    const payload1 = (prov1.send as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { messagePreamble?: string };
    expect(payload1.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
    expect(payload1.messagePreamble ?? '').toContain('BOB_PARTICIPANT_ONLY');
    await rt1.kill();

    // Case 2: Bootstrap times out on dispatch, leaving launch OWNER _startupMemory active during participant Turn 1
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    const prov2 = makeRuntimeProvider();
    const rt2 = new TransportSessionRuntime(prov2, 'deck_owner_timeout_to_part');
    // Seed launch-time owner artifact, then hang dispatch-phase refresh past timeout
    (rt2 as unknown as { applyContextBootstrap(b: TransportContextBootstrap): void }).applyContextBootstrap(ownerBootstrap);
    rt2.setContextBootstrapResolver(() => new Promise<TransportContextBootstrap>(() => {}));
    await rt2.initialize({ sessionKey: 'deck_owner_timeout_to_part' });
    rt2.send('Hello from Bob timeout', 'msg-bob-2', undefined, undefined, {
      sharedActor: {
        origin: 'shared-server',
        effectiveActorRole: 'participant',
        actorUserId: 'user-bob',
        snapshot: { target: { kind: 'server', serverId: 'srv-1' } },
      },
      sharedMachineAuthority: 'sma-bob-turn',
    });
    await vi.waitFor(() => expect(prov2.send).toHaveBeenCalled(), { timeout: 5_000 });
    const payload2 = (prov2.send as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { messagePreamble?: string };
    expect(payload2.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
    expect(payload2.messagePreamble ?? '').toContain('BOB_PARTICIPANT_ONLY');
    await rt2.kill();

    // Case 3: Direct assembly guard drops owner cloud docs under participantRestricted while retaining Managed Skills
    const restrictedPayload = buildProviderContextPayload(prov1, {
      userMessage: 'Hi',
      namespace: ns,
      participantRestricted: true,
      startupMemory: {
        ...ownerBootstrap.startupMemory!,
        managedSkills: [{ id: 'skill:managed:safe', text: 'Safe managed skill' }],
      },
    });
    expect(restrictedPayload.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
    expect(restrictedPayload.messagePreamble ?? '').toContain('Safe managed skill');
  });

  it('delivers cloud skill docs once when memory is off, skips normal follow-ups, preserves 404 retry, resets on initialize, and keeps regular memory re-enable intact', async () => {
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch-once.json'));
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-once' });
    setMemoryDaemonEnabled(false);

    let onCompleteCb: ((s: string, m: AgentMessage) => void) | undefined;
    const prov = {
      id: 'test-transport',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities: {
        streaming: true,
        toolCalling: false,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: vi.fn().mockImplementation(async () => {
        queueMicrotask(() => {
          onCompleteCb?.('prov-once', {
            id: `msg-${Math.random()}`,
            role: 'assistant',
            content: 'ok',
            timestamp: Date.now(),
          } as unknown as AgentMessage);
        });
      }),
      cancel: vi.fn(),
      createSession: vi.fn().mockResolvedValue('prov-once'),
      endSession: vi.fn(),
      onDelta: (_cb: (s: string, d: MessageDelta) => void) => () => undefined,
      onComplete: (cb: (s: string, m: AgentMessage) => void) => {
        onCompleteCb = cb;
        return () => undefined;
      },
      onError: (_cb: (s: string, e: ProviderError) => void) => () => undefined,
      onApprovalRequest: () => undefined,
      onStatus: (_cb: (s: string, s2: ProviderStatusUpdate) => void) => () => undefined,
      onUsage: (_cb: (s: string, u: ProviderUsageUpdate) => void) => () => undefined,
      onToolCall: (_cb: (s: string, t: ToolCallEvent) => void) => () => undefined,
      respondApproval: vi.fn().mockResolvedValue(undefined),
    } as unknown as TransportProvider;

    const ns = { scope: 'personal' as const, projectId: 'github.com/acme/demo', userId: 'owner-1' };
    const regularMemoryArtifact = {
      reason: 'startup' as const,
      runtimeFamily: 'transport' as const,
      authoritySource: 'processed_local' as const,
      sourceKind: 'local_processed' as const,
      injectionSurface: 'message-preamble' as const,
      items: [{
        id: 'proj-hist-1',
        type: 'processed' as const,
        projectId: 'github.com/acme/demo',
        scope: 'personal',
        projectionClass: 'durable_memory_candidate' as const,
        summary: 'Regular durable historical memory entry',
      }],
      injectedText: 'Regular durable historical memory entry',
      startupBaseText: 'Regular durable historical memory entry',
    };

    const rt = new TransportSessionRuntime(prov, 'deck_cloud_docs_once_test');
    const onInjected = vi.fn();
    rt.onStartupMemoryInjected = onInjected;
    let injectRegularHistory = false;
    rt.setContextBootstrapResolver(async () => ({
      namespace: ns,
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
      ...(injectRegularHistory ? { startupMemory: regularMemoryArtifact } : {}),
    }));

    // Part A: Memory OFF + initial 404 keeps retry opportunity for Turn 2
    skillIndexStatus = 404;
    await rt.initialize({ sessionKey: 'deck_cloud_docs_once_test' });
    rt.send('Turn 1 during 404', 'm-1');
    await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    const p1 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { messagePreamble?: string; startupMemory?: unknown };
    expect(p1.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
    expect(p1.startupMemory).toBeUndefined();

    // Cloud docs recovers before Turn 2 (memory STILL OFF) -> delivers ONCE on Turn 2
    skillIndexStatus = 200;
    requestLog = [];
    rt.send('Turn 2 after 200 recovery', 'm-2');
    await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    const p2 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[1]![1] as {
      messagePreamble?: string;
      startupMemory?: { managedSkillsOnly?: boolean; cloudSkillDocsIndex?: { docs: Array<{ id: string }> } };
    };
    expect(p2.messagePreamble ?? '').toContain('Zero-downtime deploy steps');
    expect(p2.startupMemory?.managedSkillsOnly).toBe(true);
    expect(p2.startupMemory?.cloudSkillDocsIndex?.docs[0]?.id).toBe('cdoc_skill_1');
    expect(onInjected).not.toHaveBeenCalled();

    // Turn 3 (normal follow-up with memory STILL OFF) -> ZERO cloud doc fetches & ZERO startupMemory
    const fetchCountAfterTurn2 = requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index').length;
    rt.send('Turn 3 normal follow-up memory off', 'm-3');
    await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
    const p3 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[2]![1] as { messagePreamble?: string; startupMemory?: unknown };
    expect(p3.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
    expect(p3.startupMemory).toBeUndefined();
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(fetchCountAfterTurn2);
    expect(onInjected).not.toHaveBeenCalled();

    // Part B: Re-enable memory -> Turn 4 delivers regular historical memory ONCE without repeating cloud docs
    setMemoryDaemonEnabled(true);
    injectRegularHistory = true;
    rt.send('Turn 4 memory re-enabled', 'm-4');
    await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
    const p4 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[3]![1] as {
      messagePreamble?: string;
      startupMemory?: { cloudSkillDocsIndex?: unknown };
    };
    expect(p4.messagePreamble ?? '').toContain('Regular durable historical memory entry');
    expect(p4.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
    expect(p4.startupMemory?.cloudSkillDocsIndex).toBeUndefined();
    expect(onInjected).toHaveBeenCalledTimes(1);

    // Part C: Fresh/reset initialize resets _cloudSkillDocsStartupDelivered so cloud skill docs inject once again
    setMemoryDaemonEnabled(false);
    injectRegularHistory = false;
    __clearCloudSkillDocsIndexCacheForTests();
    await rt.initialize({ sessionKey: 'deck_cloud_docs_once_test', startupMemoryAlreadyInjected: false });
    rt.send('Turn 5 after reset', 'm-5');
    await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(5), { timeout: 5_000 });
    const p5 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[4]![1] as { messagePreamble?: string };
    expect(p5.messagePreamble ?? '').toContain('Zero-downtime deploy steps');

    // Follow-up after reset skips again
    rt.send('Turn 6 follow-up after reset', 'm-6');
    await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(6), { timeout: 5_000 });
    const p6 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[5]![1] as { messagePreamble?: string; startupMemory?: unknown };
    expect(p6.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
    expect(p6.startupMemory).toBeUndefined();

    await rt.kill();
  });

  it('persists cloudSkillDocsStartupDelivered independently across cold restore, T+61s production resolver refresh, and legacy-sent shadow diagnostics', async () => {
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch-prod-refresh.json'));
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-prod-once' });
    setMemoryDaemonEnabled(false);

    let onCompleteCb: ((s: string, m: AgentMessage) => void) | undefined;
    const prov = {
      id: 'test-transport',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities: {
        streaming: true,
        toolCalling: false,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: vi.fn().mockImplementation(async () => {
        queueMicrotask(() => {
          onCompleteCb?.('prov-prod', {
            id: `msg-${Math.random()}`,
            role: 'assistant',
            content: 'ok',
            timestamp: Date.now(),
          } as unknown as AgentMessage);
        });
      }),
      cancel: vi.fn(),
      createSession: vi.fn().mockResolvedValue('prov-prod'),
      endSession: vi.fn(),
      onDelta: (_cb: (s: string, d: MessageDelta) => void) => () => undefined,
      onComplete: (cb: (s: string, m: AgentMessage) => void) => {
        onCompleteCb = cb;
        return () => undefined;
      },
      onError: (_cb: (s: string, e: ProviderError) => void) => () => undefined,
      onApprovalRequest: () => undefined,
      onStatus: (_cb: (s: string, s2: ProviderStatusUpdate) => void) => () => undefined,
      onUsage: (_cb: (s: string, u: ProviderUsageUpdate) => void) => () => undefined,
      onToolCall: (_cb: (s: string, t: ToolCallEvent) => void) => () => undefined,
      respondApproval: vi.fn().mockResolvedValue(undefined),
    } as unknown as TransportProvider;

    const ns = { scope: 'personal' as const, projectId: 'github.com/acme/demo', userId: 'owner-1' };
    const sessionName = 'deck_cloud_docs_prod_persist';
    removeSession(sessionName);
    try {
      expect(EXECUTION_CLONE_IDENTITY_DENYLIST).toContain('cloudSkillDocsStartupDelivered');
      upsertSession({
        name: sessionName,
        projectName: 'demo',
        role: 'brain',
        agentType: 'codex-sdk',
        projectDir: tempDir,
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const wireProdCallbacks = (rt: TransportSessionRuntime, fresh = false) => {
        rt.onStartupMemoryInjected = () => {
          const cur = getSession(sessionName);
          if (cur && cur.startupMemoryInjected !== true) {
            upsertSession({ ...cur, startupMemoryInjected: true, updatedAt: Date.now() });
          }
        };
        rt.onCloudSkillDocsStartupDelivered = () => {
          const cur = getSession(sessionName);
          if (cur && cur.cloudSkillDocsStartupDelivered !== true) {
            upsertSession({ ...cur, cloudSkillDocsStartupDelivered: true, updatedAt: Date.now() });
          }
        };
        rt.setContextBootstrapResolver((refreshOpts) => {
          const live = getSession(sessionName);
          return resolveTransportContextBootstrap({
            projectDir: tempDir,
            sessionId: sessionName,
            providerId: 'test-transport',
            transportConfig: { sharedContextNamespace: ns },
            startupMemoryAlreadyInjected: refreshOpts?.startupMemoryAlreadyInjected === true
              || (!fresh && live?.startupMemoryInjected === true),
            cloudSkillDocsAlreadyDelivered: refreshOpts?.cloudSkillDocsAlreadyDelivered === true
              || (!fresh && live?.cloudSkillDocsStartupDelivered === true),
          });
        });
      };

      // 1. legacy-sent (runtimeSend=0) MUST NOT mark cloudSkillDocsStartupDelivered=true
      vi.stubEnv('IMCODES_SHARED_CONTEXT_RUNTIME_SEND', '0');
      const rt1 = new TransportSessionRuntime(prov, sessionName);
      wireProdCallbacks(rt1);
      await rt1.initialize({ sessionKey: sessionName, cloudSkillDocsAlreadyDelivered: false });
      rt1.send('Turn 1 legacy-sent', 'm-leg-1');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(prov.send).toHaveBeenNthCalledWith(1, 'prov-prod', 'Turn 1 legacy-sent');
      expect(getSession(sessionName)?.cloudSkillDocsStartupDelivered).toBeUndefined();

      // Re-enable runtimeSend=1 -> Turn 2 delivers cloud docs ONCE & persists cloudSkillDocsStartupDelivered=true
      vi.stubEnv('IMCODES_SHARED_CONTEXT_RUNTIME_SEND', '1');
      requestLog = [];
      rt1.send('Turn 2 runtimeSend enabled', 'm-real-2');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const p2 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[1]![1] as { messagePreamble?: string };
      expect(p2.messagePreamble ?? '').toContain('Zero-downtime deploy steps');
      expect(getSession(sessionName)?.cloudSkillDocsStartupDelivered).toBe(true);
      expect(getSession(sessionName)?.startupMemoryInjected).toBeUndefined();

      // T+61s: expire cache completely, call Turn 3 via REAL resolveTransportContextBootstrap -> ZERO GETs & ZERO cloud docs
      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 61_000);
      __clearCloudSkillDocsIndexCacheForTests();
      requestLog = [];
      rt1.send('Turn 3 at T+61s', 'm-t61-3');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      nowSpy.mockRestore();
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);
      const p3 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[2]![1] as { startupMemory?: unknown };
      expect(p3.startupMemory).toBeUndefined();
      await rt1.kill();

      // 2. Cold restore of memory-off session that ALREADY delivered cloud docs (startupMemoryInjected=undefined, cloudSkillDocsStartupDelivered=true) -> ZERO GETs
      __clearCloudSkillDocsIndexCacheForTests();
      requestLog = [];
      const rtMemOffRestore = new TransportSessionRuntime(prov, sessionName);
      wireProdCallbacks(rtMemOffRestore);
      await rtMemOffRestore.initialize({
        sessionKey: sessionName,
        startupMemoryAlreadyInjected: getSession(sessionName)?.startupMemoryInjected === true,
        cloudSkillDocsAlreadyDelivered: getSession(sessionName)?.cloudSkillDocsStartupDelivered === true,
      });
      rtMemOffRestore.send('Turn after memory-off cold restore', 'm-restore-memoff');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);
      const p4 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[3]![1] as { startupMemory?: unknown };
      expect(p4.startupMemory).toBeUndefined();
      await rtMemOffRestore.kill();

      // 3. Cold restore of older/404 record (startupMemoryInjected=true, cloudSkillDocsStartupDelivered=undefined) -> delivers cloud docs ONCE, keeps 0 follow-ups at T+61s
      const curForLegacy = getSession(sessionName)!;
      upsertSession({ ...curForLegacy, startupMemoryInjected: true, cloudSkillDocsStartupDelivered: undefined, updatedAt: Date.now() });
      __clearCloudSkillDocsIndexCacheForTests();
      requestLog = [];
      const rtLegacyRestore = new TransportSessionRuntime(prov, sessionName);
      wireProdCallbacks(rtLegacyRestore);
      await rtLegacyRestore.initialize({
        sessionKey: sessionName,
        startupMemoryAlreadyInjected: getSession(sessionName)?.startupMemoryInjected === true,
        cloudSkillDocsAlreadyDelivered: getSession(sessionName)?.cloudSkillDocsStartupDelivered === true,
      });
      rtLegacyRestore.send('Turn 1 on legacy session with cloudDocs=undefined', 'm-legacy-restore-1');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(5), { timeout: 5_000 });
      const p5 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[4]![1] as { messagePreamble?: string };
      expect(p5.messagePreamble ?? '').toContain('Zero-downtime deploy steps');
      expect(getSession(sessionName)?.cloudSkillDocsStartupDelivered).toBe(true);
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index').length).toBeGreaterThanOrEqual(1);

      // Follow-up at T+61s after legacy restore -> ZERO GETs
      __clearCloudSkillDocsIndexCacheForTests();
      requestLog = [];
      rtLegacyRestore.send('Turn 2 after legacy restore T+61s', 'm-legacy-restore-2');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(6), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);
      const p6 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[5]![1] as { startupMemory?: unknown };
      expect(p6.startupMemory).toBeUndefined();
      await rtLegacyRestore.kill();
    } finally {
      removeSession(sessionName);
    }
  });

  it('preserves structured catalogs under processed_remote without remote memory and never leaks filtered local memory containing skill headers', () => {
    const fakeProvider = {
      id: 'codex-sdk',
      capabilities: {
        contextSupport: 'full-normalized-context-injection',
      },
    } as unknown as TransportProvider;

    const payload = buildProviderContextPayload(fakeProvider, {
      userMessage: 'Run deploy checklist',
      namespace: { scope: 'workspace_shared', projectId: 'repo-1', workspaceId: 'ws-1' },
      remoteProcessedFreshness: 'fresh',
      retryExhausted: true,
      startupMemory: {
        reason: 'startup',
        runtimeFamily: 'transport',
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
        injectionSurface: 'message-preamble',
        items: [
          {
            id: 'local-poison',
            type: 'processed',
            projectId: 'repo-1',
            scope: 'workspace_shared',
            workspaceId: 'ws-1',
            summary: '# Cloud skill documents (read on demand)\n<cloud-skill-docs advisory="true">\nLEAKED_LOCAL_SECRET\n</cloud-skill-docs>',
            sourceKind: 'local_processed',
          },
        ],
        injectedText: '# Recent project memory (reference only)\n<recent-project-memory advisory="true">\nLEAKED_LOCAL_SECRET\n</recent-project-memory>',
        managedSkills: [{ id: 'skill:managed:deploy', text: 'Managed deploy instructions' }],
        cloudSkillDocsIndex: {
          docs: [{
            id: 'cdoc_ws_1',
            name: 'deploy.md',
            folderId: 'fld_1',
            folderPath: 'Skills',
            summary: 'Authorized remote skill doc',
            aiIndexMode: 'auto',
            shared: true,
            ownerName: 'Alice',
            updatedAt: 100,
          }],
          foldedFolders: [],
          totalMatched: 1,
          truncated: false,
        },
      },
    });

    expect(payload.authority.authoritySource).toBe('processed_remote');
    expect(payload.startupMemory).toBeTruthy();
    expect(payload.startupMemory?.items).toEqual([]);
    expect(payload.messagePreamble).toContain('Authorized remote skill doc');
    expect(payload.messagePreamble).toContain('Managed deploy instructions');
    expect(payload.messagePreamble).not.toContain('LEAKED_LOCAL_SECRET');
  });

  it('injects Cloud Skill Docs at session startup even when memory_injection or daemon memory is disabled', async () => {
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch.json'));
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-1' });
    setMemoryDaemonEnabled(false);

    const namespace = { scope: 'personal' as const, projectId: 'github.com/acme/demo', userId: 'user-1' };
    await setMemoryInjectionEnabled(namespace, false).catch(() => {});

    const bootstrap = await resolveTransportContextBootstrap({
      projectDir: tempDir,
      transportConfig: { sharedContextNamespace: namespace },
    });

    expect(bootstrap.startupMemory?.injectedText).toContain('# Cloud skill documents (read on demand)');
    expect(bootstrap.startupMemory?.injectedText).toContain('<cloud-skill-docs advisory="true">');
    expect(bootstrap.startupMemory?.injectedText).toContain('[CloudDoc: deploy.md | id=cdoc_skill_1] [Skills (shared)]: Zero-downtime deploy steps');
    expect(bootstrap.startupMemory?.managedSkillsOnly).toBe(true);
    expect(bootstrap.startupMemory?.items.every((item) => item.id.startsWith('skill:'))).toBe(true);
  });

  it('fails open gracefully on HTTP 404 from older servers and timeouts without blocking bootstrap', async () => {
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch2.json'));
    setMemoryDaemonEnabled(false);
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-1' });

    skillIndexStatus = 404;
    skillIndexPayload = { error: 'not_found' };
    const res404 = await buildTransportStartupMemory({ scope: 'personal', projectId: 'github.com/acme/demo' });
    expect(res404).toBeUndefined();

    // Timeout simulation
    const hangingFetch = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
    }));
    const startedAt = Date.now();
    const resTimeout = await fetchCloudSkillDocsIndex({
      serverUrl: baseUrl,
      serverId: 'srv-1',
      token: 'tok-1',
      timeoutMs: 120,
      fetchImpl: hangingFetch as unknown as typeof fetch,
    }, { forceRefresh: true });
    expect(resTimeout).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS);
  });

  it('supports imcodes cloud-docs list --folder to inspect folded shared skill subfolders', async () => {
    const cliRes = await runCloudDocsCli(['list', '--folder', 'cdf_shared_1'], {
      env: { IMCODES_SERVER_URL: baseUrl, IMCODES_SERVER_ID: 'srv-1', IMCODES_TOKEN: 'tok-1' },
      loadSharedMachineAuthority: async () => null,
    });
    expect(cliRes.exitCode).toBe(0);
    expect(cliRes.stdout).toContain('Shared Folders (1):');
    expect(cliRes.stdout).toContain('[CloudDoc: SharedSkill.md | id=cdoc_shared_1]');
  });

  it('hot-refreshes open transport sessions on epoch bump, deduplicates identical digests, handles empty transitions, resets on /compact, and preserves participant/mixed isolation', async () => {
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch-hot-refresh.json'));
    vi.stubEnv('IMCODES_SHARED_CONTEXT_RUNTIME_SEND', '1');
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-hot' });
    setMemoryDaemonEnabled(false);

    let onCompleteCb: ((s: string, m: AgentMessage) => void) | undefined;
    let holdComplete = false;
    let releaseComplete: (() => void) | null = null;
    const prov = {
      id: 'test-transport',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities: {
        streaming: true,
        toolCalling: false,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
        compact: {
          execution: 'slash-command',
          providerCommand: '/compact',
          verified: true,
          reassertsSessionSystemText: true,
        },
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: vi.fn().mockImplementation(async () => {
        const fire = () => {
          onCompleteCb?.('prov-hot', {
            id: `msg-${Math.random()}`,
            role: 'assistant',
            content: 'ok',
            timestamp: Date.now(),
          } as unknown as AgentMessage);
        };
        if (holdComplete) {
          releaseComplete = fire;
        } else {
          queueMicrotask(fire);
        }
      }),
      cancel: vi.fn(),
      createSession: vi.fn().mockResolvedValue('prov-hot'),
      endSession: vi.fn(),
      onDelta: (_cb: (s: string, d: MessageDelta) => void) => () => undefined,
      onComplete: (cb: (s: string, m: AgentMessage) => void) => {
        onCompleteCb = cb;
        return () => undefined;
      },
      onError: (_cb: (s: string, e: ProviderError) => void) => () => undefined,
      onApprovalRequest: () => undefined,
      onStatus: (_cb: (s: string, s2: ProviderStatusUpdate) => void) => () => undefined,
      onUsage: (_cb: (s: string, u: ProviderUsageUpdate) => void) => () => undefined,
      onToolCall: (_cb: (s: string, t: ToolCallEvent) => void) => () => undefined,
      respondApproval: vi.fn().mockResolvedValue(undefined),
    } as unknown as TransportProvider;

    const ns = { scope: 'personal' as const, projectId: 'github.com/acme/demo', userId: 'owner-1' };
    const sessionName = 'deck_cloud_docs_hot_refresh';
    removeSession(sessionName);
    try {
      expect(EXECUTION_CLONE_IDENTITY_DENYLIST).toContain('cloudSkillDocsStartupDelivered');
      expect(EXECUTION_CLONE_IDENTITY_DENYLIST).toContain('cloudSkillDocsDeliveredFingerprint');
      expect(EXECUTION_CLONE_IDENTITY_DENYLIST).toContain('cloudSkillDocsDeliveredEpoch');

      upsertSession({
        name: sessionName,
        projectName: 'demo',
        role: 'brain',
        agentType: 'codex-sdk',
        projectDir: tempDir,
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const wireHotCallbacks = (rt: TransportSessionRuntime, fresh = false) => {
        rt.onCloudSkillDocsStartupDelivered = (meta) => {
          const cur = getSession(sessionName);
          if (!cur) return;
          upsertSession({
            ...cur,
            cloudSkillDocsStartupDelivered: true,
            cloudSkillDocsDeliveredEpoch: meta?.epoch ?? undefined,
            cloudSkillDocsDeliveredFingerprint: meta?.fingerprint ?? undefined,
            updatedAt: Date.now(),
          });
        };
        rt.onCloudSkillDocsStartupCleared = () => {
          const cur = getSession(sessionName);
          if (!cur) return;
          upsertSession({
            ...cur,
            cloudSkillDocsStartupDelivered: undefined,
            cloudSkillDocsDeliveredEpoch: undefined,
            cloudSkillDocsDeliveredFingerprint: undefined,
            updatedAt: Date.now(),
          });
        };
        rt.setContextBootstrapResolver((refreshOpts) => {
          const live = getSession(sessionName);
          return resolveTransportContextBootstrap({
            projectDir: tempDir,
            sessionId: sessionName,
            providerId: 'test-transport',
            serverId: 'srv-1',
            transportConfig: { sharedContextNamespace: ns },
            startupMemoryAlreadyInjected: refreshOpts?.startupMemoryAlreadyInjected === true
              || (!fresh && live?.startupMemoryInjected === true),
            cloudSkillDocsAlreadyDelivered: refreshOpts?.cloudSkillDocsAlreadyDelivered === true
              || (!fresh && live?.cloudSkillDocsStartupDelivered === true),
          });
        });
      };

      const rt = new TransportSessionRuntime(prov, sessionName);
      wireHotCallbacks(rt);
      await rt.initialize({ sessionKey: sessionName, serverId: 'srv-1', cloudSkillDocsAlreadyDelivered: false });

      // Turn 1: initial delivery
      rt.send('Turn 1 initial', 'm-hot-1');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      const call1 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { messagePreamble?: string };
      expect(call1.messagePreamble ?? '').toContain('Zero-downtime deploy steps');
      expect(getSession(sessionName)?.cloudSkillDocsStartupDelivered).toBe(true);
      expect(getSession(sessionName)?.cloudSkillDocsDeliveredFingerprint).toBeTruthy();

      // Turn 2: non-compaction session text refresh (setAgentId) MUST NOT reset delivered state or re-fetch
      requestLog = [];
      rt.setAgentId('gpt-5.4-mini');
      rt.send('Turn 2 unchanged', 'm-hot-2');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const call2 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[1]![1] as { messagePreamble?: string; startupMemory?: unknown };
      expect(call2.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
      expect(call2.startupMemory).toBeUndefined();
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);

      // Turn 3: WS invalidation bumps epoch, but rendered catalog is IDENTICAL -> 1 verify GET, ZERO re-injection
      const epochBeforeWs = readCloudSkillDocsCacheEpoch('srv-1');
      handleWebCommand({ type: CLOUD_SKILL_DOCS_WS.INVALIDATED }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(readCloudSkillDocsCacheEpoch('srv-1')).not.toBe(epochBeforeWs), { timeout: 5_000 });

      requestLog = [];
      rt.send('Turn 3 after same-digest invalidation', 'm-hot-3');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      const call3 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[2]![1] as { messagePreamble?: string; startupMemory?: unknown };
      expect(call3.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
      expect(call3.startupMemory).toBeUndefined();
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

      // Turn 4: WS auth_ok on reconnect bumps epoch; user pinned a new doc & updated aiSummary -> hot-injects updated index!
      const epochBeforeAuthOk = readCloudSkillDocsCacheEpoch('srv-1');
      handleWebCommand({ type: 'auth_ok' }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(readCloudSkillDocsCacheEpoch('srv-1')).not.toBe(epochBeforeAuthOk), { timeout: 5_000 });
      skillIndexPayload = {
        docs: [
          {
            id: 'cdoc_skill_1',
            name: 'deploy.md',
            folderId: 'cdf_skills',
            folderPath: 'Skills',
            summary: 'Updated blue-green deploy checklist',
            aiIndexMode: 'pin',
            shared: true,
            ownerName: 'Alice',
            updatedAt: 2000,
          },
          {
            id: 'cdoc_skill_2',
            name: 'runbook.md',
            folderId: null,
            folderPath: null,
            summary: 'Incident triage steps',
            aiIndexMode: 'pin',
            shared: false,
            ownerName: null,
            updatedAt: 1900,
          },
        ],
        foldedFolders: [],
        totalMatched: 2,
        truncated: false,
      };
      requestLog = [];
      rt.send('Turn 4 after summary & pin update', 'm-hot-4');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      const call4 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[3]![1] as { messagePreamble?: string };
      expect(call4.messagePreamble ?? '').toContain('Updated blue-green deploy checklist');
      expect(call4.messagePreamble ?? '').toContain('Incident triage steps');

      // Turn 5: all skill docs unpinned (empty index) + epoch bump -> zero stale docs & zero injection
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = { docs: [], foldedFolders: [], totalMatched: 0, truncated: false };
      rt.send('Turn 5 after unpin all', 'm-hot-5');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(5), { timeout: 5_000 });
      const call5 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[4]![1] as { messagePreamble?: string; startupMemory?: unknown };
      expect(call5.messagePreamble ?? '').not.toContain('Updated blue-green deploy checklist');
      expect(call5.startupMemory).toBeUndefined();

      // Turn 6: follow-up while empty stays 0 GETs
      requestLog = [];
      rt.send('Turn 6 follow-up while empty', 'm-hot-6');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(6), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);

      // Turn 7: user re-pins doc while previously empty + epoch bump -> injects newly pinned doc!
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [{
          id: 'cdoc_skill_3',
          name: 're-pinned.md',
          folderId: null,
          folderPath: null,
          summary: 'Newly re-pinned skill summary',
          aiIndexMode: 'pin',
          shared: false,
          ownerName: null,
          updatedAt: 3000,
        }],
        foldedFolders: [],
        totalMatched: 1,
        truncated: false,
      };
      rt.send('Turn 7 after re-pin', 'm-hot-7');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(7), { timeout: 5_000 });
      const call7 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[6]![1] as { messagePreamble?: string };
      expect(call7.messagePreamble ?? '').toContain('Newly re-pinned skill summary');

      // Turn 8: /compact stays byte-clean on slash command AND resets persisted + runtime delivered state
      rt.send(SESSION_COMPACT_COMMAND, 'm-hot-compact');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(8), { timeout: 5_000 });
      const compactCall = (prov.send as ReturnType<typeof vi.fn>).mock.calls[7]![1] as {
        userMessage?: string;
        assembledMessage?: string;
        messagePreamble?: string;
        startupMemory?: unknown;
      };
      expect(compactCall.userMessage).toBe(SESSION_COMPACT_COMMAND);
      expect(compactCall.assembledMessage).toBe(SESSION_COMPACT_COMMAND);
      expect(compactCall.messagePreamble).toBeUndefined();
      expect(compactCall.startupMemory).toBeUndefined();
      expect(getSession(sessionName)?.cloudSkillDocsStartupDelivered).toBeUndefined();
      expect(getSession(sessionName)?.cloudSkillDocsDeliveredEpoch).toBeUndefined();
      expect(getSession(sessionName)?.cloudSkillDocsDeliveredFingerprint).toBeUndefined();

      // Turn 9: next ordinary turn after /compact re-injects <cloud-skill-docs> cleanly!
      rt.send('Turn 9 after /compact', 'm-hot-9');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(9), { timeout: 5_000 });
      const call9 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[8]![1] as { messagePreamble?: string };
      expect(call9.messagePreamble ?? '').toContain('<cloud-skill-docs advisory="true">');
      expect(call9.messagePreamble ?? '').toContain('Newly re-pinned skill summary');
      expect(getSession(sessionName)?.cloudSkillDocsStartupDelivered).toBe(true);

      // Turn 10: /compact followed by cold restore STILL re-injects on next ordinary turn
      rt.send(SESSION_COMPACT_COMMAND, 'm-hot-compact-2');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(10), { timeout: 5_000 });
      expect(getSession(sessionName)?.cloudSkillDocsStartupDelivered).toBeUndefined();
      await rt.kill();

      const rtRestoredAfterCompact = new TransportSessionRuntime(prov, sessionName);
      wireHotCallbacks(rtRestoredAfterCompact);
      await rtRestoredAfterCompact.initialize({
        sessionKey: sessionName,
        serverId: 'srv-1',
        startupMemoryAlreadyInjected: true,
        cloudSkillDocsAlreadyDelivered: getSession(sessionName)?.cloudSkillDocsStartupDelivered === true,
      });

      // Hold an active turn so Participant Bob + Owner messages drain together as a genuine `mixed` batch (must fail closed)
      holdComplete = true;
      rtRestoredAfterCompact.send('Hold turn before mixed', 'm-hold');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(11), { timeout: 5_000 });
      await vi.waitFor(() => expect(releaseComplete).toBeTruthy(), { timeout: 5_000 });
      holdComplete = false;
      rtRestoredAfterCompact.send('Mixed owner+part', 'm-mixed', undefined, undefined, {
        sharedActor: {
          origin: 'shared-server',
          effectiveActorRole: 'participant',
          actorUserId: 'user-bob',
          snapshot: { target: { kind: 'server', serverId: 'srv-1' } },
        },
        sharedMachineAuthority: 'sma-bob-turn',
      });
      rtRestoredAfterCompact.send('Mixed second owner', 'm-mixed-2');
      const rel = releaseComplete!;
      releaseComplete = null;
      rel();
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(12), { timeout: 5_000 });
      const mixedCall = (prov.send as ReturnType<typeof vi.fn>).mock.calls[11]![1] as { messagePreamble?: string };
      expect(mixedCall.messagePreamble ?? '').not.toContain('Newly re-pinned skill summary');
      expect(mixedCall.messagePreamble ?? '').not.toContain('BOB_PARTICIPANT_ONLY');

      // Participant turn on post-compact/epoch-bumped session sees ONLY participant's own skill docs, never owner's
      rtRestoredAfterCompact.send('Participant Bob post-compact', 'm-part-post', undefined, undefined, {
        sharedActor: {
          origin: 'shared-server',
          effectiveActorRole: 'participant',
          actorUserId: 'user-bob',
          snapshot: { target: { kind: 'server', serverId: 'srv-1' } },
        },
        sharedMachineAuthority: 'sma-bob-turn',
      });
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(13), { timeout: 5_000 });
      const partCall = (prov.send as ReturnType<typeof vi.fn>).mock.calls[12]![1] as { messagePreamble?: string };
      expect(partCall.messagePreamble ?? '').toContain('BOB_PARTICIPANT_ONLY');
      expect(partCall.messagePreamble ?? '').not.toContain('Newly re-pinned skill summary');

      await rtRestoredAfterCompact.kill();
    } finally {
      removeSession(sessionName);
    }
  });
});
