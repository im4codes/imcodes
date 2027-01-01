import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __clearCloudSkillDocsIndexCacheForTests,
  CLOUD_SKILL_DOCS_CACHE_SOFT_REFRESH_MS,
  CLOUD_SKILL_DOCS_CACHE_TTL_MS,
  cloudDocCreateClient,
  fetchCloudSkillDocsIndex,
  invalidateCloudSkillDocsIndexCache,
  prewarmCloudSkillDocsIndexCacheForServer,
  readCloudSkillDocsCacheEpoch,
} from '../../src/daemon/cloud-docs-mcp-client.js';
import { handleWebCommand } from '../../src/daemon/command-handler.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/session-send-delivery.js';
import { CLOUD_SKILL_DOCS_WS } from '../../shared/cloud-docs.js';
import { OpenCodeSdkProvider, openCodeSdkRuntimeHooks } from '../../src/agent/providers/opencode-sdk.js';
import { SESSION_COMPACT_COMMAND } from '../../shared/session-control-commands.js';
import type { TransportContextBootstrap } from '../../src/agent/runtime-context-bootstrap.js';
import {
  BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS,
  __clearOriginUrlCacheForTests,
  buildTransportStartupMemory,
  resolveTransportContextBootstrap,
} from '../../src/agent/runtime-context-bootstrap.js';
import {
  buildProviderContextPayload,
  rematerializeOutboundPayload,
} from '../../src/agent/transport-runtime-assembly.js';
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
  let skillIndexGate: (() => Promise<void>) | null = null;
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
    skillIndexGate = null;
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

    server = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      const smaHeader = typeof req.headers['x-imcodes-shared-machine-authority'] === 'string'
        ? req.headers['x-imcodes-shared-machine-authority']
        : '';
      requestLog.push(`${req.method ?? 'GET'} ${url}`);
      if (url === '/api/cloud-docs/skill-index') {
        if (skillIndexGate) {
          await skillIndexGate();
        }
        if (smaHeader.startsWith('sma-bob-turn')) {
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
        if (smaHeader.startsWith('sma-carol-turn')) {
          res.writeHead(skillIndexStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            docs: [{
              id: 'cdoc_carol_1', name: 'carol-skill.md', folderId: 'fld_carol', folderPath: 'Skills',
              summary: 'CAROL_PARTICIPANT_ONLY', aiIndexMode: 'auto', shared: true, ownerName: 'Carol', updatedAt: 2000,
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
    try {
      vi.useRealTimers();
      skillIndexGate = null;
      configureSharedContextRuntime(null);
      __clearCloudSkillDocsIndexCacheForTests();
      __clearOriginUrlCacheForTests();
      vi.restoreAllMocks();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      vi.unstubAllEnvs();
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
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
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch-rt.json'));
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-rt' });
    setMemoryDaemonEnabled(false);

    const makeRuntimeProvider = (opts?: { actorHistoryIsolation?: boolean }) => ({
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
        ...(opts?.actorHistoryIsolation ? { actorHistoryIsolation: true } : {}),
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
    const prov1 = makeRuntimeProvider({ actorHistoryIsolation: true });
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
    vi.stubEnv('IMCODES_TRANSPORT_CONTEXT_BUDGET_MS', '600');
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    const prov2 = makeRuntimeProvider({ actorHistoryIsolation: true });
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
        rt.onCloudSkillDocsStartupDelivered = (meta) => {
          const cur = getSession(sessionName);
          if (!cur) return;
          upsertSession({
            ...cur,
            cloudSkillDocsStartupDelivered: true,
            cloudSkillDocsDeliveredEpoch: meta?.epoch ?? undefined,
            cloudSkillDocsDeliveredFingerprint: meta?.fingerprint ?? undefined,
            cloudSkillDocsLastVerifiedAt: meta?.lastVerifiedAt ?? undefined,
            cloudSkillDocsDeliveredActorKey: meta?.actorKey ?? undefined,
            cloudSkillDocsDeliveredHadNonEmpty: meta?.hadNonEmpty,
            cloudSkillDocsActorStates: meta?.actorStates,
            ...(meta?.sharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
            updatedAt: Date.now(),
          });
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
            actorHistoryIsolated: prov.capabilities.actorHistoryIsolation === true,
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

      // Past 30m TTL: expire cache completely -> performs bounded 1 GET verification, and since content is UNCHANGED sends ZERO duplicate cloud docs
      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000);
      __clearCloudSkillDocsIndexCacheForTests();
      requestLog = [];
      rt1.send('Turn 3 past 30m TTL', 'm-t61-3');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      nowSpy.mockRestore();
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);
      const p3 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[2]![1] as { startupMemory?: unknown };
      expect(p3.startupMemory).toBeUndefined();
      await rt1.kill();

      // 2. Cold restore of memory-off session within 30m TTL -> ZERO GETs
      __clearCloudSkillDocsIndexCacheForTests();
      requestLog = [];
      const rtMemOffRestore = new TransportSessionRuntime(prov, sessionName);
      wireProdCallbacks(rtMemOffRestore);
      const savedMemOff = getSession(sessionName);
      await rtMemOffRestore.initialize({
        sessionKey: sessionName,
        startupMemoryAlreadyInjected: savedMemOff?.startupMemoryInjected === true,
        cloudSkillDocsAlreadyDelivered: savedMemOff?.cloudSkillDocsStartupDelivered === true,
        cloudSkillDocsDeliveredEpoch: savedMemOff?.cloudSkillDocsDeliveredEpoch,
        cloudSkillDocsDeliveredFingerprint: savedMemOff?.cloudSkillDocsDeliveredFingerprint,
        cloudSkillDocsLastVerifiedAt: savedMemOff?.cloudSkillDocsLastVerifiedAt,
        cloudSkillDocsDeliveredActorKey: savedMemOff?.cloudSkillDocsDeliveredActorKey,
        cloudSkillDocsDeliveredHadNonEmpty: savedMemOff?.cloudSkillDocsDeliveredHadNonEmpty,
        cloudSkillDocsActorStates: savedMemOff?.cloudSkillDocsActorStates,
        cloudSkillDocsSharedHistory: savedMemOff?.cloudSkillDocsSharedHistory,
      });
      rtMemOffRestore.send('Turn after memory-off cold restore', 'm-restore-memoff');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);
      const p4 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[3]![1] as { startupMemory?: unknown };
      expect(p4.startupMemory).toBeUndefined();
      await rtMemOffRestore.kill();

      // 3. Cold restore of older/404 record (startupMemoryInjected=true, cloudSkillDocsStartupDelivered=undefined) -> delivers cloud docs ONCE, keeps 0 follow-ups within 30m TTL
      const curForLegacy = getSession(sessionName)!;
      upsertSession({
        ...curForLegacy,
        startupMemoryInjected: true,
        cloudSkillDocsStartupDelivered: undefined,
        cloudSkillDocsDeliveredEpoch: undefined,
        cloudSkillDocsDeliveredFingerprint: undefined,
        cloudSkillDocsLastVerifiedAt: undefined,
        cloudSkillDocsDeliveredActorKey: undefined,
        cloudSkillDocsDeliveredHadNonEmpty: undefined,
        cloudSkillDocsActorStates: undefined,
        updatedAt: Date.now(),
      });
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

      // Follow-up within TTL after legacy restore -> ZERO GETs
      __clearCloudSkillDocsIndexCacheForTests();
      requestLog = [];
      rtLegacyRestore.send('Turn 2 after legacy restore within TTL', 'm-legacy-restore-2');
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
        actorHistoryIsolation: true,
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
            cloudSkillDocsLastVerifiedAt: meta?.lastVerifiedAt ?? undefined,
            cloudSkillDocsDeliveredActorKey: meta?.actorKey ?? undefined,
            cloudSkillDocsDeliveredHadNonEmpty: meta?.hadNonEmpty,
            cloudSkillDocsActorStates: meta?.actorStates,
            ...(meta?.sharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
            updatedAt: Date.now(),
          });
        };
        rt.onCloudSkillDocsStartupCleared = (clearOpts) => {
          const cur = getSession(sessionName);
          if (!cur) return;
          upsertSession({
            ...cur,
            cloudSkillDocsStartupDelivered: undefined,
            cloudSkillDocsDeliveredEpoch: undefined,
            cloudSkillDocsDeliveredFingerprint: undefined,
            cloudSkillDocsLastVerifiedAt: undefined,
            cloudSkillDocsDeliveredActorKey: undefined,
            cloudSkillDocsDeliveredHadNonEmpty: undefined,
            cloudSkillDocsActorStates: undefined,
            cloudSkillDocsSharedHistory: clearOpts?.preserveSharedHistory ? cur.cloudSkillDocsSharedHistory : undefined,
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
            actorHistoryIsolated: prov.capabilities.actorHistoryIsolation === true,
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

      // Turn 3: WS invalidation bumps epoch, prewarms in background, and rendered catalog is IDENTICAL -> 1 verify GET total, ZERO re-injection
      requestLog = [];
      const epochBeforeWs = readCloudSkillDocsCacheEpoch('srv-1');
      handleWebCommand({ type: CLOUD_SKILL_DOCS_WS.INVALIDATED }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(readCloudSkillDocsCacheEpoch('srv-1')).not.toBe(epochBeforeWs), { timeout: 5_000 });

      rt.send('Turn 3 after same-digest invalidation', 'm-hot-3');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      const call3 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[2]![1] as { messagePreamble?: string; startupMemory?: unknown };
      expect(call3.messagePreamble ?? '').not.toContain('Zero-downtime deploy steps');
      expect(call3.startupMemory).toBeUndefined();
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

      // Turn 4: user pinned a new doc & updated aiSummary while disconnected; WS auth_ok on reconnect bumps epoch & prewarms -> hot-injects updated index!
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
      const epochBeforeAuthOk = readCloudSkillDocsCacheEpoch('srv-1');
      handleWebCommand({ type: 'auth_ok' }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(readCloudSkillDocsCacheEpoch('srv-1')).not.toBe(epochBeforeAuthOk), { timeout: 5_000 });
      requestLog = [];
      rt.send('Turn 4 after summary & pin update', 'm-hot-4');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      const call4 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[3]![1] as { messagePreamble?: string };
      expect(call4.messagePreamble ?? '').toContain('Updated blue-green deploy checklist');
      expect(call4.messagePreamble ?? '').toContain('Incident triage steps');

      // Turn 5: all skill docs unpinned (empty index) + epoch bump -> emits explicit empty-replacement marker once, dropping old catalog
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = { docs: [], foldedFolders: [], totalMatched: 0, truncated: false };
      rt.send('Turn 5 after unpin all', 'm-hot-5');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(5), { timeout: 5_000 });
      const call5 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[4]![1] as { messagePreamble?: string; startupMemory?: unknown };
      expect(call5.messagePreamble ?? '').not.toContain('Updated blue-green deploy checklist');
      expect(call5.messagePreamble ?? '').toContain('<cloud-skill-docs advisory="true">');
      expect(call5.messagePreamble ?? '').toContain('previously injected Cloud Docs AI skill entries are now empty/inactive');

      // Turn 6: follow-up while empty stays 0 GETs and emits NO repeated empty notice (even after epoch bump while still empty)
      requestLog = [];
      rt.send('Turn 6 follow-up while empty', 'm-hot-6');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(6), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);
      const call6 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[5]![1] as { startupMemory?: unknown };
      expect(call6.startupMemory).toBeUndefined();

      // Also verify an epoch bump while still empty re-verifies (1 GET) without emitting a repeat empty notice
      invalidateCloudSkillDocsIndexCache('srv-1');
      requestLog = [];
      rt.send('Turn 6b epoch bump while still empty', 'm-hot-6b');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(7), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);
      const call6b = (prov.send as ReturnType<typeof vi.fn>).mock.calls[6]![1] as { startupMemory?: unknown };
      expect(call6b.startupMemory).toBeUndefined();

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
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(8), { timeout: 5_000 });
      const call7 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[7]![1] as { messagePreamble?: string };
      expect(call7.messagePreamble ?? '').toContain('Newly re-pinned skill summary');

      // Turn 8: /compact stays byte-clean on slash command AND resets persisted + runtime delivered state
      rt.send(SESSION_COMPACT_COMMAND, 'm-hot-compact');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(9), { timeout: 5_000 });
      const compactCall = (prov.send as ReturnType<typeof vi.fn>).mock.calls[8]![1] as {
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
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(10), { timeout: 5_000 });
      const call9 = (prov.send as ReturnType<typeof vi.fn>).mock.calls[9]![1] as { messagePreamble?: string };
      expect(call9.messagePreamble ?? '').toContain('<cloud-skill-docs advisory="true">');
      expect(call9.messagePreamble ?? '').toContain('Newly re-pinned skill summary');
      expect(getSession(sessionName)?.cloudSkillDocsStartupDelivered).toBe(true);

      // Turn 10: /compact followed by cold restore STILL re-injects on next ordinary turn
      rt.send(SESSION_COMPACT_COMMAND, 'm-hot-compact-2');
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(11), { timeout: 5_000 });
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
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(12), { timeout: 5_000 });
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
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(13), { timeout: 5_000 });
      const mixedCall = (prov.send as ReturnType<typeof vi.fn>).mock.calls[12]![1] as { messagePreamble?: string };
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
      await vi.waitFor(() => expect(prov.send).toHaveBeenCalledTimes(14), { timeout: 5_000 });
      const partCall = (prov.send as ReturnType<typeof vi.fn>).mock.calls[13]![1] as { messagePreamble?: string };
      expect(partCall.messagePreamble ?? '').toContain('BOB_PARTICIPANT_ONLY');
      expect(partCall.messagePreamble ?? '').not.toContain('Newly re-pinned skill summary');

      await rtRestoredAfterCompact.kill();
    } finally {
      removeSession(sessionName);
    }
  });

  it('counterexamples for P0 #1/#2/#4/#5: same-epoch 30m TTL refresh & error retry, rotated participant token dedup, actor-scoped cold restore, unpin send-failure retry, shared persistent thread history isolation, and mid-flight recall invalidation strip', async () => {
    vi.stubEnv('IMCODES_SHARED_CONTEXT_RUNTIME_SEND', '1');
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch-p0.json'));
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-p0' });
    setMemoryDaemonEnabled(false);

    // ── 1) P0 #1 & #2: Same-epoch 30m TTL refresh (missed WS), 500 failure retry, and unpin failure retry ──
    let currentTime = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    let rejectNextSend = false;
    let onCompleteA: ((s: string, m: AgentMessage) => void) | undefined;
    const provIsolated = {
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
        actorHistoryIsolation: true,
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: vi.fn().mockImplementation(async () => {
        if (rejectNextSend) {
          rejectNextSend = false;
          throw new Error('transient provider send failure');
        }
        queueMicrotask(() => onCompleteA?.('prov-p0-a', { id: `m-${Math.random()}`, role: 'assistant', content: 'ok', timestamp: currentTime } as unknown as AgentMessage));
      }),
      cancel: vi.fn(),
      createSession: vi.fn().mockResolvedValue('prov-p0-a'),
      endSession: vi.fn(),
      onDelta: () => () => undefined,
      onComplete: (cb: (s: string, m: AgentMessage) => void) => { onCompleteA = cb; return () => undefined; },
      onError: () => () => undefined,
      onApprovalRequest: () => undefined,
      onStatus: () => () => undefined,
      onUsage: () => () => undefined,
      onToolCall: () => () => undefined,
      respondApproval: vi.fn().mockResolvedValue(undefined),
    } as unknown as TransportProvider;

    const sessionA = 'deck_p0_ttl_and_tokens';
    removeSession(sessionA);
    try {
      upsertSession({
        name: sessionA, projectName: 'demo', role: 'brain', agentType: 'claude-code-sdk', projectDir: tempDir,
        state: 'idle', restarts: 0, restartTimestamps: [], createdAt: currentTime, updatedAt: currentTime,
      });
      const rtA = new TransportSessionRuntime(provIsolated, sessionA);
      rtA.onCloudSkillDocsStartupDelivered = (meta) => {
        const cur = getSession(sessionA);
        if (!cur) return;
        upsertSession({
          ...cur,
          cloudSkillDocsStartupDelivered: true,
          cloudSkillDocsDeliveredEpoch: meta?.epoch ?? undefined,
          cloudSkillDocsDeliveredFingerprint: meta?.fingerprint ?? undefined,
          cloudSkillDocsLastVerifiedAt: meta?.lastVerifiedAt ?? undefined,
          cloudSkillDocsDeliveredActorKey: meta?.actorKey ?? undefined,
          cloudSkillDocsDeliveredHadNonEmpty: meta?.hadNonEmpty,
          cloudSkillDocsActorStates: meta?.actorStates,
          ...(meta?.sharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
          updatedAt: currentTime,
        });
      };
      await rtA.initialize({ sessionKey: sessionA, serverId: 'srv-1' });

      // T=0: owner delivers v1
      rtA.send('T0 initial', 'm-ttl-0');
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(((provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { messagePreamble?: string }).messagePreamble ?? '').toContain('Zero-downtime deploy steps');

      // Server updates doc WITHOUT WS invalidation (epoch does NOT change!)
      skillIndexPayload = {
        docs: [{ id: 'cdoc_skill_1', name: 'deploy.md', folderId: 'cdf_skills', folderPath: 'Skills', summary: 'TTL_REFRESHED_NO_WS_V2', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 2000 }],
        foldedFolders: [], totalMatched: 1, truncated: false,
      };
      // T+61s (< 30m TTL, SAME epoch): 0 GETs, no re-injection
      currentTime += 61_000;
      requestLog = [];
      rtA.send('T+61s within 30m TTL', 'm-ttl-30');
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);

      // Past 30m TTL (>= CLOUD_SKILL_DOCS_CACHE_TTL_MS, SAME epoch) with 500 failure -> MUST NOT advance lastVerifiedAt
      currentTime += CLOUD_SKILL_DOCS_CACHE_TTL_MS;
      skillIndexStatus = 500;
      requestLog = [];
      rtA.send('T+61s server 500', 'm-ttl-61-err');
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);
      expect(((provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[2]![1] as { startupMemory?: unknown }).startupMemory).toBeUndefined();

      // Next turn immediately retries (server recovered 200) -> hot-injects TTL_REFRESHED_NO_WS_V2!
      skillIndexStatus = 200;
      requestLog = [];
      rtA.send('T+62s retry after 500', 'm-ttl-62-ok');
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      expect(((provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[3]![1] as { messagePreamble?: string }).messagePreamble ?? '').toContain('TTL_REFRESHED_NO_WS_V2');

      // P0 #1b: Same participant Bob with rotated per-turn sharedMachineAuthority tokens deduplicates cleanly!
      rtA.send('Bob turn 1 token-1', 'm-bob-t1', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-turn-1',
      });
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(5), { timeout: 5_000 });
      expect(((provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[4]![1] as { messagePreamble?: string }).messagePreamble ?? '').toContain('BOB_PARTICIPANT_ONLY');

      requestLog = [];
      rtA.send('Bob turn 2 rotated token-2', 'm-bob-t2', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-turn-2',
      });
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(6), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);
      expect(((provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[5]![1] as { startupMemory?: unknown }).startupMemory).toBeUndefined();

      // Even across epoch bump with identical Bob catalog + fresh token-3, Bob deduplicates cleanly
      invalidateCloudSkillDocsIndexCache('srv-1');
      requestLog = [];
      rtA.send('Bob turn 3 epoch bump unchanged token-3', 'm-bob-t3', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-turn-3',
      });
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(7), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);
      expect(((provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[6]![1] as { startupMemory?: unknown }).startupMemory).toBeUndefined();

      // P0 #1c: Cold restore actor isolation: saved Bob & Owner states must NOT suppress a brand-new participant user-carol!
      await rtA.kill();
      const savedA = getSession(sessionA)!;
      const rtACold = new TransportSessionRuntime(provIsolated, sessionA);
      await rtACold.initialize({
        sessionKey: sessionA,
        serverId: 'srv-1',
        cloudSkillDocsAlreadyDelivered: savedA.cloudSkillDocsStartupDelivered === true,
        cloudSkillDocsDeliveredEpoch: savedA.cloudSkillDocsDeliveredEpoch,
        cloudSkillDocsDeliveredFingerprint: savedA.cloudSkillDocsDeliveredFingerprint,
        cloudSkillDocsLastVerifiedAt: savedA.cloudSkillDocsLastVerifiedAt,
        cloudSkillDocsDeliveredActorKey: savedA.cloudSkillDocsDeliveredActorKey,
        cloudSkillDocsDeliveredHadNonEmpty: savedA.cloudSkillDocsDeliveredHadNonEmpty,
        cloudSkillDocsActorStates: savedA.cloudSkillDocsActorStates,
      });
      rtACold.send('Bob restored within TTL', 'm-bob-restored', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-turn-restored',
      });
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(8), { timeout: 5_000 });
      expect(((provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[7]![1] as { startupMemory?: unknown }).startupMemory).toBeUndefined();

      rtACold.send('Carol first turn after restore', 'm-carol-restored', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-carol', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-carol-turn',
      });
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(9), { timeout: 5_000 });
      expect(((provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[8]![1] as { messagePreamble?: string }).messagePreamble ?? '').toContain('CAROL_PARTICIPANT_ONLY');

      // P0 #2: Unpin transition rejected by provider MUST retry empty replacement on next turn, then suppress repeats once accepted
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = { docs: [], foldedFolders: [], totalMatched: 0, truncated: false };
      rejectNextSend = true;
      rtACold.send('Owner unpin fails first', 'm-unpin-fail');
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(10), { timeout: 5_000 });
      // Wait for retryable error dispatch failure handling before sending Turn 11 -> reset runtime with clean send
      await rtACold.kill();

      const rtAColdRetry = new TransportSessionRuntime(provIsolated, sessionA);
      await rtAColdRetry.initialize({
        sessionKey: sessionA,
        serverId: 'srv-1',
        cloudSkillDocsAlreadyDelivered: savedA.cloudSkillDocsStartupDelivered === true,
        cloudSkillDocsDeliveredEpoch: savedA.cloudSkillDocsDeliveredEpoch,
        cloudSkillDocsDeliveredFingerprint: savedA.cloudSkillDocsDeliveredFingerprint,
        cloudSkillDocsLastVerifiedAt: savedA.cloudSkillDocsLastVerifiedAt,
        cloudSkillDocsDeliveredActorKey: savedA.cloudSkillDocsDeliveredActorKey,
        cloudSkillDocsDeliveredHadNonEmpty: savedA.cloudSkillDocsDeliveredHadNonEmpty,
        cloudSkillDocsActorStates: savedA.cloudSkillDocsActorStates,
      });
      rtAColdRetry.send('Owner unpin accepted retry', 'm-unpin-retry-ok');
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(11), { timeout: 5_000 });
      expect(((provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[10]![1] as { messagePreamble?: string }).messagePreamble ?? '').toContain('previously injected Cloud Docs AI skill entries are now empty/inactive');
      await rtAColdRetry.kill();

      // ── 2) P0 #4: Stateful persistent thread (Codex-style, actorHistoryIsolation=false) with accumulated threadHistory[] ──
      const threadHistory: string[] = [];
      let onCompleteCodex: ((s: string, m: AgentMessage) => void) | undefined;
      const provCodexPersistent = {
        id: 'codex-sdk',
        connectionMode: 'local-sdk',
        sessionOwnership: 'shared',
        capabilities: {
          streaming: true, toolCalling: true, approval: true, sessionRestore: true,
          multiTurn: true, attachments: true, contextSupport: 'degraded-message-side-context-mapping',
        },
        connect: vi.fn(), disconnect: vi.fn(), cancel: vi.fn(), endSession: vi.fn(),
        createSession: vi.fn().mockResolvedValue('codex-thr-1'),
        onDelta: () => () => undefined,
        onComplete: (cb: (s: string, m: AgentMessage) => void) => { onCompleteCodex = cb; return () => undefined; },
        onError: () => () => undefined, onApprovalRequest: () => undefined, onStatus: () => () => undefined,
        onUsage: () => () => undefined, onToolCall: () => () => undefined, respondApproval: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockImplementation(async (_sid: string, p: { messagePreamble?: string; userMessage: string }) => {
          threadHistory.push([p.messagePreamble, p.userMessage].filter(Boolean).join('\n\n'));
          queueMicrotask(() => onCompleteCodex?.('codex-thr-1', { id: `cm-${Math.random()}`, role: 'assistant', content: 'ok', timestamp: currentTime } as unknown as AgentMessage));
        }),
      } as unknown as TransportProvider;

      const rtCodex = new TransportSessionRuntime(provCodexPersistent, 'deck_p0_codex_shared');
      await rtCodex.initialize({ sessionKey: 'deck_p0_codex_shared', serverId: 'srv-1' });
      skillIndexPayload = {
        docs: [{ id: 'cdoc_common', name: 'common.md', folderId: null, folderPath: null, summary: 'COMMON_MUTUAL_DOC', aiIndexMode: 'pin', shared: true, ownerName: 'Alice', updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common',
      };
      rtCodex.send('Owner Turn 1 on shared Codex thread', 'c-1');
      await vi.waitFor(() => expect(threadHistory).toHaveLength(1), { timeout: 5_000 });
      expect(threadHistory.join('\n')).toContain('COMMON_MUTUAL_DOC');

      // Participant joins thread -> marks thread shared permanently; subsequent Owner hot-refresh with non-shared_common private doc MUST NOT enter threadHistory!
      rtCodex.send('Bob Turn 2 joins thread', 'c-2', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-codex',
      });
      await vi.waitFor(() => expect(threadHistory).toHaveLength(2), { timeout: 5_000 });
      // Participant turn did NOT get BOB_PARTICIPANT_ONLY private doc (server mock lacks shared_common -> fail-closed!)
      expect(threadHistory.join('\n')).not.toContain('BOB_PARTICIPANT_ONLY');

      // Now simulate owner adding private summary without visibility: 'shared_common' + epoch bump
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [{ id: 'cdoc_priv', name: 'priv.md', folderId: null, folderPath: null, summary: 'OWNER_PRIVATE_HOT_SECRET', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 500 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private',
      };
      rtCodex.send('Owner Turn 3 after share', 'c-3');
      await vi.waitFor(() => expect(threadHistory).toHaveLength(3), { timeout: 5_000 });
      expect(threadHistory.join('\n')).not.toContain('OWNER_PRIVATE_HOT_SECRET');
      // Even a subsequent mixed/participant turn sees zero owner-private hot-refresh leakage in full persistent threadHistory
      rtCodex.send('Bob Turn 4 reads thread history', 'c-4', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-codex-2',
      });
      await vi.waitFor(() => expect(threadHistory).toHaveLength(4), { timeout: 5_000 });
      expect(threadHistory.join('\n')).not.toContain('OWNER_PRIVATE_HOT_SECRET');
      await rtCodex.kill();

      // ── 3) P0 #5: Mid-flight invalidation during suspended recall await strips stale docs before send AND skips commit ──
      const rtMidFlight = new TransportSessionRuntime(provIsolated, 'deck_p0_midflight');
      await rtMidFlight.initialize({ sessionKey: 'deck_p0_midflight', serverId: 'srv-1' });
      skillIndexPayload = {
        docs: [{ id: 'cdoc_old', name: 'old.md', folderId: null, folderPath: null, summary: 'STALE_PRE_RECALL_DOC', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false,
      };
      let releaseRecall!: () => void;
      const recallGate = new Promise<void>((resolve) => { releaseRecall = resolve; });
      const origRecall = (rtMidFlight as unknown as { buildTransportMessageRecallResultWithinBudget: (...args: unknown[]) => Promise<unknown> }).buildTransportMessageRecallResultWithinBudget.bind(rtMidFlight);
      let holdOnce = true;
      vi.spyOn(rtMidFlight as unknown as { buildTransportMessageRecallResultWithinBudget: (...args: unknown[]) => Promise<unknown> }, 'buildTransportMessageRecallResultWithinBudget')
        .mockImplementation(async (...args: unknown[]) => {
          if (holdOnce) {
            holdOnce = false;
            await recallGate;
          }
          return origRecall(...args);
        });

      const sendCountBeforeMid = (provIsolated.send as ReturnType<typeof vi.fn>).mock.calls.length;
      rtMidFlight.send('Turn suspended in recall', 'm-mid-1');
      // Wait until reconciliation fetch completed and recall is paused
      await vi.waitFor(() => expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index').length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
      // Invalidate mid-flight & update server payload while recall is still blocked!
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [{ id: 'cdoc_new', name: 'new.md', folderId: null, folderPath: null, summary: 'FRESH_POST_INVALIDATION_DOC', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 200 }],
        foldedFolders: [], totalMatched: 1, truncated: false,
      };
      releaseRecall();
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(sendCountBeforeMid + 1), { timeout: 5_000 });
      const midCall1 = (provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[sendCountBeforeMid]![1] as { messagePreamble?: string };
      expect(midCall1.messagePreamble ?? '').not.toContain('STALE_PRE_RECALL_DOC');

      // Because mid-flight invalidation withheld ledger commit, the very next turn MUST fetch & deliver FRESH_POST_INVALIDATION_DOC!
      rtMidFlight.send('Turn after mid-flight strip', 'm-mid-2');
      await vi.waitFor(() => expect(provIsolated.send).toHaveBeenCalledTimes(sendCountBeforeMid + 2), { timeout: 5_000 });
      const midCall2 = (provIsolated.send as ReturnType<typeof vi.fn>).mock.calls[sendCountBeforeMid + 1]![1] as { messagePreamble?: string };
      expect(midCall2.messagePreamble ?? '').toContain('FRESH_POST_INVALIDATION_DOC');
      await rtMidFlight.kill();
    } finally {
      nowSpy.mockRestore();
      removeSession(sessionA);
    }
  });

  it('Round 2 P0 #1/#3/#4 counterexamples: legacy boolean-only restore, unshared-to-shared thread rotation, and OpenCodeSdkProvider mid-send invalidation strip', async () => {
    vi.stubEnv('IMCODES_SHARED_CONTEXT_RUNTIME_SEND', '1');
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch-r2-p0.json'));
    vi.stubEnv('IMCODES_CLOUD_SKILL_CACHE_EPOCH_DIR', join(tempDir, 'epochs'));
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-r2' });
    setMemoryDaemonEnabled(false);
    const legacySession = 'deck_sub_r2_legacy_bool';
    const rotateSession = 'deck_sub_r2_rotate';
    const opencodeSession = 'deck_sub_r2_opencode';
    const origHookStart = openCodeSdkRuntimeHooks.start;
    let nowMs = 20_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    try {
      const { EXECUTION_CLONE_IDENTITY_DENYLIST } = await import('../../src/daemon/execution-clone.js');
      expect(EXECUTION_CLONE_IDENTITY_DENYLIST).toContain('cloudSkillDocsPrivateInThread');

      const attachTestPersistence = (rt: TransportSessionRuntime, sessName: string) => {
        rt.onCloudSkillDocsStartupDelivered = (meta) => {
          const cur = getSession(sessName);
          if (!cur) return;
          upsertSession({
            ...cur,
            cloudSkillDocsStartupDelivered: true,
            cloudSkillDocsDeliveredActorKey: meta?.actorKey,
            cloudSkillDocsDeliveredFingerprint: meta?.fingerprint ?? undefined,
            cloudSkillDocsDeliveredEpoch: meta?.epoch ?? undefined,
            cloudSkillDocsLastVerifiedAt: meta?.lastVerifiedAt ?? undefined,
            cloudSkillDocsDeliveredHadNonEmpty: meta?.hadNonEmpty,
            cloudSkillDocsActorStates: meta?.actorStates,
            ...(meta?.sharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
            ...(meta?.privateInThread ? { cloudSkillDocsPrivateInThread: true } : {}),
            updatedAt: Date.now(),
          });
        };
        rt.onCloudSkillDocsStartupCleared = (opts) => {
          const cur = getSession(sessName);
          if (!cur) return;
          upsertSession({
            ...cur,
            cloudSkillDocsStartupDelivered: undefined,
            cloudSkillDocsDeliveredActorKey: undefined,
            cloudSkillDocsDeliveredFingerprint: undefined,
            cloudSkillDocsDeliveredEpoch: undefined,
            cloudSkillDocsLastVerifiedAt: undefined,
            cloudSkillDocsDeliveredHadNonEmpty: undefined,
            cloudSkillDocsActorStates: undefined,
            cloudSkillDocsSharedHistory: opts?.preserveSharedHistory
              ? cur.cloudSkillDocsSharedHistory
              : (opts?.sharedHistory ? true : undefined),
            cloudSkillDocsPrivateInThread: opts?.clearPrivateInThread ? undefined : cur.cloudSkillDocsPrivateInThread,
            ...(opts?.clearResumeIds ? {
              ccSessionId: undefined,
              codexSessionId: undefined,
              geminiSessionId: undefined,
              opencodeSessionId: undefined,
              providerResumeId: undefined,
            } : {}),
            updatedAt: Date.now(),
          });
        };
      };

      const makeTestProvider = (actorHistoryIsolation: boolean): TransportProvider => {
        let onCompleteCb: ((sid: string, msg: AgentMessage) => void) | undefined;
        return {
          id: actorHistoryIsolation ? 'test-transport' : 'codex-sdk',
          connectionMode: 'persistent',
          sessionOwnership: actorHistoryIsolation ? 'provider' : 'shared',
          capabilities: {
            streaming: false,
            toolCalling: false,
            approval: false,
            sessionRestore: true,
            multiTurn: true,
            attachments: false,
            contextSupport: 'full-normalized-context-injection',
            actorHistoryIsolation,
          },
          connect: vi.fn(async () => {}),
          disconnect: vi.fn(async () => {}),
          createSession: vi.fn(async (cfg) => cfg.sessionKey),
          endSession: vi.fn(async () => {}),
          send: vi.fn(async (sid) => {
            setTimeout(() => onCompleteCb?.(sid, {
              id: `msg-${Date.now()}`,
              sessionId: sid,
              kind: 'text',
              role: 'assistant',
              content: 'ok',
              timestamp: Date.now(),
              status: 'complete',
            }), 0);
          }),
          cancel: vi.fn(async () => {}),
          onDelta: () => () => {},
          onComplete: (cb) => { onCompleteCb = cb; return () => {}; },
          onError: () => () => {},
          onToolCall: () => {},
          onStatus: () => () => {},
          onUsage: () => () => {},
          onSessionInfo: () => () => {},
          onApprovalRequest: () => () => {},
        };
      };

      // ── 1) R2 P0 #1: Legacy boolean-only record ({ cloudSkillDocsStartupDelivered: true }, no fingerprint/hadNonEmpty)
      // When restored and the first re-fetch returns empty, it MUST infer hadNonEmpty=true and send the empty replacement ONCE.
      skillIndexStatus = 200;
      skillIndexPayload = { docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'actor_private' };
      upsertSession({
        name: legacySession,
        projectName: 'test-proj',
        role: 'w1',
        agentType: 'claude-code-sdk',
        state: 'running',
        projectDir: '/tmp',
        cloudSkillDocsStartupDelivered: true,
        createdAt: 1,
        updatedAt: 1,
      });
      const legacyProvider = makeTestProvider(true);
      const rtLegacy = new TransportSessionRuntime(legacyProvider, legacySession);
      attachTestPersistence(rtLegacy, legacySession);
      await rtLegacy.initialize({
        sessionKey: legacySession,
        serverId: 'srv-1',
        trustedOwnerId: 'owner-1',
        cloudSkillDocsAlreadyDelivered: true,
      });

      rtLegacy.send('Legacy restored turn 1', 'm-leg-1');
      await vi.waitFor(() => expect(legacyProvider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      const legMsg1 = (legacyProvider.send as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { messagePreamble?: string };
      expect(legMsg1.messagePreamble ?? '').toContain('<cloud-skill-docs advisory="true">');
      expect(legMsg1.messagePreamble ?? '').toContain('now empty');
      expect(getSession(legacySession)?.cloudSkillDocsDeliveredHadNonEmpty).toBe(false);

      // Next turn with unchanged empty catalog must NOT repeat the empty replacement notice
      nowMs += 70_000;
      rtLegacy.send('Legacy restored turn 2', 'm-leg-2');
      await vi.waitFor(() => expect(legacyProvider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const legMsg2 = (legacyProvider.send as ReturnType<typeof vi.fn>).mock.calls[1]![1] as { messagePreamble?: string };
      expect(legMsg2.messagePreamble ?? '').not.toContain('<cloud-skill-docs');
      await rtLegacy.kill();

      // ── 2) R2 P0 #3: Owner delivers actor_private on persistent non-isolated thread, then sharing is added / Bob joins -> rotates cleanly!
      const threadHistories = new Map<string, string[]>();
      let threadSeq = 0;
      const rotatingCompleteListeners: Array<(sid: string, msg: AgentMessage) => void> = [];
      const rotatingProvider: TransportProvider = {
        ...makeTestProvider(false),
        onComplete: (cb) => {
          rotatingCompleteListeners.push(cb);
          return () => {
            const idx = rotatingCompleteListeners.indexOf(cb);
            if (idx >= 0) rotatingCompleteListeners.splice(idx, 1);
          };
        },
        createSession: vi.fn(async (cfg) => {
          const sid = `thread-rot-${++threadSeq}`;
          expect(cfg.resumeId).toBeUndefined();
          threadHistories.set(sid, []);
          return sid;
        }),
        endSession: vi.fn(async () => {}),
        send: vi.fn(async (sid, payload) => {
          const text = typeof payload === 'string' ? payload : payload.assembledMessage;
          const hist = threadHistories.get(sid) ?? [];
          hist.push(text);
          threadHistories.set(sid, hist);
          setTimeout(() => {
            const msg: AgentMessage = { id: `rot-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
            for (const cb of rotatingCompleteListeners) cb(sid, msg);
          }, 0);
        }),
      };

      upsertSession({
        name: rotateSession,
        projectName: 'test-proj',
        role: 'w1',
        agentType: 'codex-sdk',
        state: 'running',
        projectDir: '/tmp',
        codexSessionId: 'old-codex-rollout',
        createdAt: 1,
        updatedAt: 1,
      });
      skillIndexPayload = {
        docs: [{ id: 'cdoc_owner_secret', name: 'secret.md', folderId: null, folderPath: null, summary: 'OWNER_PRIVATE_SECRET_SKILL', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private',
      };
      const rtRot = new TransportSessionRuntime(rotatingProvider, rotateSession);
      attachTestPersistence(rtRot, rotateSession);
      await rtRot.initialize({
        sessionKey: rotateSession,
        serverId: 'srv-1',
        trustedOwnerId: 'owner-1',
      });

      rtRot.send('Owner unshared turn 1', 'm-rot-1', undefined, undefined, {
        sharedActor: { origin: 'owner', effectiveActorRole: 'owner', actorUserId: 'owner-1', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
      });
      await vi.waitFor(() => expect(rotatingProvider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(threadHistories.get('thread-rot-1')!.join('\n')).toContain('OWNER_PRIVATE_SECRET_SKILL');
      expect(getSession(rotateSession)?.cloudSkillDocsPrivateInThread).toBe(true);

      // Now Bob is shared in AND server returns shared_common! Even via cold restore, the old thread MUST rotate before shared/participant turns run.
      skillIndexPayload = {
        docs: [{ id: 'cdoc_common', name: 'common.md', folderId: null, folderPath: null, summary: 'SHARED_COMMON_ONLY_SKILL', aiIndexMode: 'pin', shared: true, ownerName: 'Owner', updatedAt: 200 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common',
      };
      await rtRot.kill();
      const endCountBeforeRestore = (rotatingProvider.endSession as ReturnType<typeof vi.fn>).mock.calls.length;

      const restoredState = getSession(rotateSession)!;
      const rtRot2 = new TransportSessionRuntime(rotatingProvider, rotateSession);
      attachTestPersistence(rtRot2, rotateSession);
      await rtRot2.initialize({
        sessionKey: rotateSession,
        serverId: 'srv-1',
        trustedOwnerId: 'owner-1',
        cloudSkillDocsAlreadyDelivered: restoredState.cloudSkillDocsStartupDelivered === true,
        cloudSkillDocsDeliveredActorKey: restoredState.cloudSkillDocsDeliveredActorKey,
        cloudSkillDocsDeliveredFingerprint: restoredState.cloudSkillDocsDeliveredFingerprint,
        cloudSkillDocsDeliveredEpoch: restoredState.cloudSkillDocsDeliveredEpoch,
        cloudSkillDocsLastVerifiedAt: restoredState.cloudSkillDocsLastVerifiedAt,
        cloudSkillDocsDeliveredHadNonEmpty: restoredState.cloudSkillDocsDeliveredHadNonEmpty,
        cloudSkillDocsActorStates: restoredState.cloudSkillDocsActorStates,
        cloudSkillDocsPrivateInThread: restoredState.cloudSkillDocsPrivateInThread === true,
        cloudSkillDocsSharedHistory: restoredState.cloudSkillDocsSharedHistory === true,
      });

      rtRot2.send('Bob joins turn 2', 'm-rot-2', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-rot',
      });
      await vi.waitFor(() => expect(rotatingProvider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      // Thread rotated from thread-rot-2 (initial restored) -> thread-rot-3 (isolated fresh thread)!
      const postEndCalls = (rotatingProvider.endSession as ReturnType<typeof vi.fn>).mock.calls.slice(endCountBeforeRestore).map((c) => c[0]);
      expect(postEndCalls).toContain('thread-rot-2');
      const postRotateHistory = threadHistories.get('thread-rot-3')!.join('\n');
      expect(postRotateHistory).toContain('SHARED_COMMON_ONLY_SKILL');
      expect(postRotateHistory).not.toContain('OWNER_PRIVATE_SECRET_SKILL');
      expect(threadHistories.get('thread-rot-2')).toEqual([]);
      expect(getSession(rotateSession)?.codexSessionId).toBeUndefined();
      expect(getSession(rotateSession)?.cloudSkillDocsPrivateInThread).toBeUndefined();
      expect(getSession(rotateSession)?.cloudSkillDocsSharedHistory).toBe(true);
      await rtRot2.kill();

      // Also verify Owner Turn 2 rotates when sharing is added on a live thread (`shared_common`), and fails closed if createSession fails during rotation
      const ownerShareRotSess = 'deck_sub_r2_owner_share_rot';
      upsertSession({
        name: ownerShareRotSess, projectName: 'test-proj', role: 'w1', agentType: 'codex-sdk',
        state: 'running', projectDir: '/tmp', createdAt: 1, updatedAt: 1,
      });
      skillIndexPayload = {
        docs: [{ id: 'cdoc_priv_only', name: 'priv.md', folderId: null, folderPath: null, summary: 'PRIV_BEFORE_SHARE_ADDED', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private',
      };
      const rtOwnerRot = new TransportSessionRuntime(rotatingProvider, ownerShareRotSess);
      attachTestPersistence(rtOwnerRot, ownerShareRotSess);
      await rtOwnerRot.initialize({ sessionKey: ownerShareRotSess, serverId: 'srv-1', trustedOwnerId: 'owner-1' });
      rtOwnerRot.send('Owner before share', 'm-or-1', undefined, undefined, {
        sharedActor: { origin: 'owner', effectiveActorRole: 'owner', actorUserId: 'owner-1', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
      });
      await vi.waitFor(() => expect(rotatingProvider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = { docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common' };
      rtOwnerRot.send('Owner after share added', 'm-or-2', undefined, undefined, {
        sharedActor: { origin: 'owner', effectiveActorRole: 'owner', actorUserId: 'owner-1', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
      });
      await vi.waitFor(() => expect(rotatingProvider.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      // Initial thread-rot-4 was replaced by fresh thread-rot-5 with ZERO prior private history!
      expect(threadHistories.get('thread-rot-5')!.join('\n')).not.toContain('PRIV_BEFORE_SHARE_ADDED');
      expect(getSession(ownerShareRotSess)?.cloudSkillDocsPrivateInThread).toBeUndefined();
      expect(getSession(ownerShareRotSess)?.cloudSkillDocsSharedHistory).toBe(true);
      await rtOwnerRot.kill();
      removeSession(ownerShareRotSess);

      // Fail-closed + recoverable retry check (R2 P0 #3 + R3 P0 #3):
      // 1) If createSession transiently fails once during rotation, old thread MUST stay retired (0 sends to oldSid),
      // 2) Follow-up runtime.send() while _pendingThreadRotation is true MUST queue safely instead of throwing "not initialized",
      // 3) Auto-retry recovers onto fail-rot-thread-2 cleanly without leaking private docs.
      const failRotSess = 'deck_sub_r2_fail_rot';
      upsertSession({
        name: failRotSess, projectName: 'test-proj', role: 'w1', agentType: 'codex-sdk',
        state: 'running', projectDir: '/tmp', createdAt: 1, updatedAt: 1,
      });
      let failCreateCount = 0;
      const failRotCompleteListeners: Array<(sid: string, msg: AgentMessage) => void> = [];
      const failRotProvider: TransportProvider = {
        ...makeTestProvider(false),
        onComplete: (cb) => { failRotCompleteListeners.push(cb); return () => {}; },
        createSession: vi.fn(async () => {
          failCreateCount += 1;
          if (failCreateCount === 1) return 'fail-rot-thread-1';
          if (failCreateCount === 2) throw new Error('simulated transient thread create failure');
          return 'fail-rot-thread-2';
        }),
        send: vi.fn(async (sid) => {
          setTimeout(() => {
            const msg: AgentMessage = { id: `frot-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
            for (const cb of failRotCompleteListeners) cb(sid, msg);
          }, 0);
        }),
      };
      const failRotErrors: unknown[] = [];
      skillIndexPayload = {
        docs: [{ id: 'cdoc_priv_fail', name: 'priv2.md', folderId: null, folderPath: null, summary: 'PRIV_FAIL_ROT', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      const rtFailRot = new TransportSessionRuntime(failRotProvider, failRotSess);
      rtFailRot.onStatusChange = (status) => {
        if (status === 'error') failRotErrors.push(status);
      };
      attachTestPersistence(rtFailRot, failRotSess);
      await rtFailRot.initialize({ sessionKey: failRotSess, serverId: 'srv-1', trustedOwnerId: 'owner-1' });
      rtFailRot.send('Owner turn before rotation failure', 'm-fr-1');
      await vi.waitFor(() => expect(failRotProvider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(failRotProvider.send).toHaveBeenLastCalledWith('fail-rot-thread-1', expect.any(Object));

      skillIndexPayload = {
        docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:bob+owner',
      };
      const fr2Status = rtFailRot.send('Participant turn fails closed then recovers', 'm-fr-2', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-fail',
      });
      expect(['sent', 'queued']).toContain(fr2Status);
      await vi.waitFor(() => expect(failCreateCount).toBe(2), { timeout: 5_000 });
      // Old thread must NEVER receive the participant message; and follow-up send during pending rotation must queue cleanly
      expect(failRotProvider.send).toHaveBeenCalledTimes(1);
      expect(failRotErrors).toEqual([]);
      const fr3Status = rtFailRot.send('Follow-up during pending rotation', 'm-fr-3', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-fail',
      });
      expect(fr3Status).toBe('queued');
      expect((rtFailRot as any)._pendingThreadRotation).toBe(true);
      await vi.waitFor(() => expect(failRotProvider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      const failRotCalls = (failRotProvider.send as ReturnType<typeof vi.fn>).mock.calls;
      expect(failRotCalls[1]![0]).toBe('fail-rot-thread-2');
      expect(failRotCalls[2]![0]).toBe('fail-rot-thread-2');
      expect(JSON.stringify(failRotCalls[1]![1])).not.toContain('PRIV_FAIL_ROT');
      expect(failRotErrors).toEqual([]);
      await rtFailRot.kill();
      removeSession(failRotSess);

      // ── 3) R2 P0 #4: Real OpenCodeSdkProvider awaiting syncSessionMcp (bindSessionMcp) strips stale cloud-skill-docs if invalidation hits mid-wait!
      nowSpy.mockRestore();
      vi.stubEnv('IMCODES_OPENCODE_TRANSPORT', 'embedded');
      const promptCalls: Array<{ text: string }> = [];
      let releaseMcp!: () => void;
      let mcpPausedOnce = false;
      const mcpGate = new Promise<void>((r) => { releaseMcp = r; });
      const opencodeListeners: Array<(ev: Record<string, any>) => void> = [];
      openCodeSdkRuntimeHooks.start = vi.fn(async () => ({
        client: {
          sessions: {
            create: vi.fn(async () => ({ id: 'oc-ses-1' })),
            get: vi.fn(async () => ({ id: 'oc-ses-1' })),
            messages: vi.fn(async () => []),
            prompt: vi.fn(async (arg: { text?: string; body?: { parts?: Array<{ text?: string }> } }) => {
              const txt = arg?.text ?? arg?.body?.parts?.[0]?.text ?? '';
              promptCalls.push({ text: txt });
              setTimeout(() => {
                for (const fn of opencodeListeners) {
                  fn({ id: `ev-d-${promptCalls.length}`, type: 'session.text.delta', properties: { sessionID: 'oc-ses-1', delta: 'ok' } });
                  fn({ id: `ev-s-${promptCalls.length}`, type: 'session.status', properties: { sessionID: 'oc-ses-1', status: { type: 'idle' } } });
                }
              }, 0);
              return {};
            }),
            update: vi.fn(async () => ({ id: 'oc-ses-1' })),
          },
          session: {
            switchModel: vi.fn(async () => ({})),
            interrupt: vi.fn(async () => ({})),
            message: {
              get: vi.fn(async () => {
                if (!mcpPausedOnce) {
                  mcpPausedOnce = true;
                  await mcpGate;
                }
                const e: any = new Error('404');
                e.status = 404;
                throw e;
              }),
            },
          },
          provider: { list: vi.fn(async () => ({ data: [] })) },
          model: { list: vi.fn(async () => ({ data: [] })), default: vi.fn(async () => ({ data: null })) },
          mcp: {
            list: vi.fn(async () => ({ data: [] })),
            add: vi.fn(async () => ({})),
          },
          permission: { reply: vi.fn(async () => ({})) },
          events: {
            subscribe: vi.fn(async () => ({
              stream: {
                async *[Symbol.asyncIterator]() {
                  await new Promise(() => {});
                },
              },
            })),
          },
        } as any,
        server: { url: 'http://127.0.0.1:49999', close: vi.fn(async () => {}) },
        subscribeEvents: async (_cid: symbol, listener: (ev: Record<string, any>) => void) => {
          opencodeListeners.push(listener);
          return async () => {};
        },
        bindSessionMcp: vi.fn(async () => true),
      }));

      upsertSession({
        name: opencodeSession,
        projectName: 'test-proj',
        role: 'w1',
        agentType: 'opencode-sdk',
        state: 'running',
        projectDir: '/tmp',
        createdAt: 1,
        updatedAt: 1,
      });
      skillIndexPayload = {
        docs: [{ id: 'cdoc_oc_stale', name: 'stale-oc.md', folderId: null, folderPath: null, summary: 'OPENCODE_STALE_PRE_WAIT_SKILL', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private',
      };
      const ocProvider = new OpenCodeSdkProvider();
      await ocProvider.connect({});
      const rtOc = new TransportSessionRuntime(ocProvider, opencodeSession);
      attachTestPersistence(rtOc, opencodeSession);
      await rtOc.initialize({
        sessionKey: opencodeSession,
        serverId: 'srv-1',
        trustedOwnerId: 'owner-1',
        cwd: '/tmp',
      });

      rtOc.send('OpenCode async send turn 1', 'm-oc-1', undefined, undefined, { actorId: 'owner-1' });
      await vi.waitFor(() => expect(mcpPausedOnce).toBe(true), { timeout: 5_000 });

      // Fire WS invalidation while OpenCodeSdkProvider is suspended inside syncSessionMcp
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [{ id: 'cdoc_oc_fresh', name: 'fresh-oc.md', folderId: null, folderPath: null, summary: 'OPENCODE_FRESH_POST_WAIT_SKILL', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 200 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private',
      };
      releaseMcp();

      await vi.waitFor(() => expect(promptCalls.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
      expect(promptCalls[0]!.text).not.toContain('OPENCODE_STALE_PRE_WAIT_SKILL');
      expect(getSession(opencodeSession)?.cloudSkillDocsStartupDelivered).toBeUndefined();

      // Next turn delivers FRESH post-invalidation skill docs cleanly!
      rtOc.send('OpenCode recovery turn 2', 'm-oc-2', undefined, undefined, { actorId: 'owner-1' });
      await vi.waitFor(() => expect(promptCalls.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
      expect(promptCalls[1]!.text).toContain('OPENCODE_FRESH_POST_WAIT_SKILL');

      await rtOc.kill();
      await ocProvider.disconnect();
    } finally {
      openCodeSdkRuntimeHooks.start = origHookStart;
      nowSpy.mockRestore();
      removeSession(legacySession);
      removeSession(rotateSession);
      removeSession(opencodeSession);
    }
  });

  it('Round 3 P0 #1/#2/#3 counterexamples: shared_common audience/contraction/fail-closed rotation, in-turn append/delegation isolation, and recoverable endSession retry', async () => {
    expect(EXECUTION_CLONE_IDENTITY_DENYLIST).toContain('cloudSkillDocsThreadScope');
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner' });
    setMemoryInjectionEnabled(false);
    setMemoryDaemonEnabled(false);

    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const scSess = 'deck_sub_r3_shared_common';
    const appSess = 'deck_sub_r3_append_iso';
    const endRetrySess = 'deck_sub_r3_end_retry';

    const attachPersistence = (rt: TransportSessionRuntime, sessionName: string) => {
      rt.onCloudSkillDocsStartupDelivered = (meta) => {
        const cur = getSession(sessionName);
        if (!cur) return;
        upsertSession({
          ...cur,
          cloudSkillDocsStartupDelivered: true,
          cloudSkillDocsDeliveredEpoch: meta?.epoch ?? undefined,
          cloudSkillDocsDeliveredFingerprint: meta?.fingerprint ?? undefined,
          cloudSkillDocsLastVerifiedAt: meta?.lastVerifiedAt ?? undefined,
          cloudSkillDocsDeliveredActorKey: meta?.actorKey ?? undefined,
          cloudSkillDocsDeliveredHadNonEmpty: meta?.hadNonEmpty,
          cloudSkillDocsActorStates: meta?.actorStates,
          ...(meta?.sharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
          ...(meta?.privateInThread ? { cloudSkillDocsPrivateInThread: true } : {}),
          ...(meta?.threadScope ? { cloudSkillDocsThreadScope: meta.threadScope } : {}),
          updatedAt: Date.now(),
        });
      };
      rt.onCloudSkillDocsStartupCleared = (clearOpts) => {
        const cur = getSession(sessionName);
        if (!cur) return;
        upsertSession({
          ...cur,
          cloudSkillDocsStartupDelivered: undefined,
          cloudSkillDocsDeliveredEpoch: undefined,
          cloudSkillDocsDeliveredFingerprint: undefined,
          cloudSkillDocsLastVerifiedAt: undefined,
          cloudSkillDocsDeliveredActorKey: undefined,
          cloudSkillDocsDeliveredHadNonEmpty: undefined,
          cloudSkillDocsActorStates: undefined,
          cloudSkillDocsSharedHistory: clearOpts?.preserveSharedHistory
            ? cur.cloudSkillDocsSharedHistory
            : clearOpts?.sharedHistory
              ? true
              : undefined,
          cloudSkillDocsPrivateInThread: clearOpts?.clearPrivateInThread ? undefined : cur.cloudSkillDocsPrivateInThread,
          cloudSkillDocsThreadScope: clearOpts?.clearThreadScope ? undefined : cur.cloudSkillDocsThreadScope,
          updatedAt: Date.now(),
        });
      };
    };

    try {
      // ── 1) R3 P0 #1: shared_common audience join, permission contraction, and unverified fail-closed rotation
      const scHistories = new Map<string, string[]>();
      let scSeq = 0;
      const scCompletes: Array<(sid: string, msg: AgentMessage) => void> = [];
      const scProvider: TransportProvider = {
        id: 'codex-sdk',
        connectionMode: 'persistent',
        sessionOwnership: 'shared',
        capabilities: {
          streaming: false, toolCalling: false, approval: false, sessionRestore: true,
          multiTurn: true, attachments: false, contextSupport: 'full-normalized-context-injection',
          actorHistoryIsolation: false,
        },
        connect: vi.fn(async () => {}),
        disconnect: vi.fn(async () => {}),
        createSession: vi.fn(async () => {
          const sid = `r3-sc-${++scSeq}`;
          scHistories.set(sid, []);
          return sid;
        }),
        endSession: vi.fn(async () => {}),
        send: vi.fn(async (sid, payload) => {
          const text = typeof payload === 'string' ? payload : payload.assembledMessage;
          scHistories.set(sid, [...(scHistories.get(sid) ?? []), text]);
          setTimeout(() => {
            const msg: AgentMessage = { id: `sc-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
            for (const cb of scCompletes) cb(sid, msg);
          }, 0);
        }),
        cancel: vi.fn(async () => {}),
        onDelta: () => () => {},
        onComplete: (cb) => { scCompletes.push(cb); return () => {}; },
        onError: () => () => {},
        onToolCall: () => {},
        onStatus: () => () => {},
        onUsage: () => () => {},
        onSessionInfo: () => () => {},
        onApprovalRequest: () => () => {},
      };

      upsertSession({
        name: scSess, projectName: 'test-proj', role: 'w1', agentType: 'codex-sdk',
        state: 'running', projectDir: '/tmp', createdAt: 1, updatedAt: 1,
      });
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [{ id: 'cdoc_sc_1', name: 'sc1.md', folderId: null, folderPath: null, summary: 'SC1_SUMMARY', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      const rtSc = new TransportSessionRuntime(scProvider, scSess);
      attachPersistence(rtSc, scSess);
      await rtSc.initialize({ sessionKey: scSess, serverId: 'srv-1', trustedOwnerId: 'owner-1' });

      // Turn 1: owner gets shared_common {owner, bob} [cdoc_sc_1] -> r3-sc-1
      rtSc.send('Owner turn on shared_common ab', 'sc-m1');
      await vi.waitFor(() => expect(scProvider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(scHistories.get('r3-sc-1')?.join('\n')).toContain('SC1_SUMMARY');

      // Turn 2: Bob's initial turn (same audience 'shared:ab', same [cdoc_sc_1]) stays on r3-sc-1 and delivers SC1 once for Bob;
      // Turn 2b: Bob's repeat turn deduplicates with zero re-injection and stays on r3-sc-1
      rtSc.send('Bob turn same audience ab', 'sc-m2', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-sc',
      });
      await vi.waitFor(() => expect(scProvider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(scSeq).toBe(1);
      expect(scHistories.get('r3-sc-1')?.[1]).toContain('SC1_SUMMARY');

      rtSc.send('Bob repeat turn same audience ab', 'sc-m2b', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-sc',
      });
      await vi.waitFor(() => expect(scProvider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      expect(scSeq).toBe(1);
      expect(scHistories.get('r3-sc-1')?.[2]).not.toContain('SC1_SUMMARY');

      // Turn 3: Carol joins ({owner, bob, carol} -> audienceDigest 'shared:abc', plus cdoc_sc_2) -> MUST rotate to r3-sc-2!
      skillIndexPayload = {
        docs: [
          { id: 'cdoc_sc_1', name: 'sc1.md', folderId: null, folderPath: null, summary: 'SC1_SUMMARY', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 100 },
          { id: 'cdoc_sc_2', name: 'sc2.md', folderId: null, folderPath: null, summary: 'SC2_SUMMARY', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 110 },
        ],
        foldedFolders: [], totalMatched: 2, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:abc',
      };
      rtSc.send('Carol joins audience abc', 'sc-m3', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-carol', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-carol-sc',
      });
      await vi.waitFor(() => expect(scProvider.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      expect(scSeq).toBe(2);
      expect(scHistories.get('r3-sc-2')?.join('\n')).toContain('SC2_SUMMARY');

      // Turn 4: Same audience 'shared:abc', but cdoc_sc_1 is unshared/revoked -> permission contraction MUST rotate to r3-sc-3!
      const epochBeforeT4 = readCloudSkillDocsCacheEpoch('srv-1');
      handleWebCommand({ type: CLOUD_SKILL_DOCS_WS.INVALIDATED }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(readCloudSkillDocsCacheEpoch('srv-1')).not.toBe(epochBeforeT4), { timeout: 5_000 });
      skillIndexPayload = {
        docs: [
          { id: 'cdoc_sc_2', name: 'sc2.md', folderId: null, folderPath: null, summary: 'SC2_SUMMARY', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 110 },
        ],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:abc',
      };
      rtSc.send('Bob after cdoc_sc_1 revoked', 'sc-m4', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-sc',
      });
      await vi.waitFor(() => expect(scProvider.send).toHaveBeenCalledTimes(5), { timeout: 5_000 });
      expect(scSeq).toBe(3);
      expect(scHistories.get('r3-sc-3')?.join('\n')).not.toContain('SC1_SUMMARY');
      expect(scHistories.get('r3-sc-3')?.join('\n')).toContain('SC2_SUMMARY');

      // Turn 5: Invalidation followed by server 500 error on shared_common thread -> fail-closed rotates to r3-sc-4!
      skillIndexStatus = 500;
      skillIndexPayload = { error: 'boom' };
      const epochBeforeT5 = readCloudSkillDocsCacheEpoch('srv-1');
      handleWebCommand({ type: CLOUD_SKILL_DOCS_WS.INVALIDATED }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(readCloudSkillDocsCacheEpoch('srv-1')).not.toBe(epochBeforeT5), { timeout: 5_000 });
      rtSc.send('Owner turn when server fails verify after invalidation', 'sc-m5');
      await vi.waitFor(() => expect(scProvider.send).toHaveBeenCalledTimes(6), { timeout: 5_000 });
      expect(scSeq).toBe(4);
      expect(scHistories.get('r3-sc-4')?.join('\n')).not.toContain('SC2_SUMMARY');

      await rtSc.kill();
      removeSession(scSess);

      // ── 2) R3 P0 #2: In-turn active append & delegation isolation
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [{ id: 'cdoc_priv_app', name: 'priv-app.md', folderId: null, folderPath: null, summary: 'PRIV_APPEND_SKILL', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 200 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      const appHistories = new Map<string, string[]>();
      const appDelegates: string[] = [];
      let appSeq = 0;
      let holdTurn1Complete!: () => void;
      const appCompletes: Array<(sid: string, msg: AgentMessage) => void> = [];
      const appProvider: TransportProvider = {
        id: 'codex-sdk',
        connectionMode: 'persistent',
        sessionOwnership: 'shared',
        capabilities: {
          streaming: false, toolCalling: false, approval: false, sessionRestore: true,
          multiTurn: true, attachments: false, contextSupport: 'full-normalized-context-injection',
          actorHistoryIsolation: false,
          activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
        },
        connect: vi.fn(async () => {}),
        disconnect: vi.fn(async () => {}),
        createSession: vi.fn(async () => {
          const sid = `r3-app-${++appSeq}`;
          appHistories.set(sid, []);
          return sid;
        }),
        endSession: vi.fn(async () => {}),
        notifyActiveDelegation: vi.fn(async (_sid, notif) => {
          appDelegates.push(notif.text);
          return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
        }),
        send: vi.fn(async (sid, payload) => {
          const text = typeof payload === 'string' ? payload : payload.assembledMessage;
          appHistories.set(sid, [...(appHistories.get(sid) ?? []), text]);
          if (sid === 'r3-app-1') {
            void new Promise<void>((res) => { holdTurn1Complete = res; }).then(() => {
              const msg: AgentMessage = { id: `app-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
              for (const cb of appCompletes) cb(sid, msg);
            });
            return;
          }
          setTimeout(() => {
            const msg: AgentMessage = { id: `app-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
            for (const cb of appCompletes) cb(sid, msg);
          }, 0);
        }),
        cancel: vi.fn(async () => {}),
        onDelta: () => () => {},
        onComplete: (cb) => { appCompletes.push(cb); return () => {}; },
        onError: () => () => {},
        onToolCall: () => {},
        onStatus: () => () => {},
        onUsage: () => () => {},
        onSessionInfo: () => () => {},
        onApprovalRequest: () => () => {},
      };
      upsertSession({
        name: appSess, projectName: 'test-proj', role: 'w1', agentType: 'codex-sdk',
        state: 'running', projectDir: '/tmp', createdAt: 1, updatedAt: 1,
      });
      const rtApp = new TransportSessionRuntime(appProvider, appSess);
      attachPersistence(rtApp, appSess);
      await rtApp.initialize({ sessionKey: appSess, serverId: 'srv-1', trustedOwnerId: 'owner-1' });

      // Start owner private Turn 1 and hold until active append checks run
      rtApp.send('Owner Turn 1 private', 'app-m1');
      await vi.waitFor(() => expect(holdTurn1Complete).toBeTypeOf('function'), { timeout: 5_000 });
      expect(appHistories.get('r3-app-1')?.[0]).toContain('PRIV_APPEND_SKILL');

      // Owner append onto same private thread succeeds via notifyActiveDelegation
      rtApp.send('Owner append ok', 'app-m2', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      });
      await vi.waitFor(() => expect(appDelegates).toContain('Owner append ok'), { timeout: 5_000 });

      // Participant append while Turn 1 is active MUST be deferred cleanly and NEVER invoke notifyActiveDelegation
      rtApp.send('Bob append must defer', 'app-m3', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-app',
      });
      const manualAppendRes = await rtApp.appendPendingMessagesToActiveTurn(['app-m3'], 'manual-app-m3');
      expect(manualAppendRes).toEqual({ status: 'deferred' });
      expect(appDelegates).toEqual(['Owner append ok']);

      // Simulate pending thread rotation blocking deliverDelegationNotification too
      (rtApp as any)._pendingThreadRotation = true;
      expect(await rtApp.deliverDelegationNotification({
        notificationId: 'del-rot-1',
        delegationId: 'del-rot-1',
        sourceSessionName: 'sub-1',
        text: 'delegation while rotating',
      })).toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
      (rtApp as any)._pendingThreadRotation = false;

      // Finish Turn 1 -> Bob's deferred message drains, rotates onto r3-app-2 cleanly without PRIV_APPEND_SKILL
      skillIndexPayload = {
        docs: [{ id: 'cdoc_sc_app', name: 'sc-app.md', folderId: null, folderPath: null, summary: 'SHARED_APP_SKILL', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 210 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      holdTurn1Complete();
      await vi.waitFor(() => expect(appProvider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(appSeq).toBe(2);
      expect(appHistories.get('r3-app-2')?.[0]).toContain('Bob append must defer');
      expect(appHistories.get('r3-app-2')?.[0]).not.toContain('PRIV_APPEND_SKILL');

      // Also verify mid-turn epoch invalidation re-verifies on shared_common thread:
      // harmless WS invalidation with unchanged doc admits active append, while WS invalidation + revoked doc defers!
      let holdSharedTurn!: () => void;
      (appProvider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(async (sid: string, payload: any) => {
        const text = typeof payload === 'string' ? payload : payload.assembledMessage;
        appHistories.set(sid, [...(appHistories.get(sid) ?? []), text]);
        void new Promise<void>((res) => { holdSharedTurn = res; }).then(() => {
          const msg: AgentMessage = { id: `app-sh-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
          for (const cb of appCompletes) cb(sid, msg);
        });
      });
      rtApp.send('Start active shared turn', 'app-m4');
      await vi.waitFor(() => expect(holdSharedTurn).toBeTypeOf('function'), { timeout: 5_000 });
      const epochBeforeAppInv = readCloudSkillDocsCacheEpoch('srv-1');
      handleWebCommand({ type: CLOUD_SKILL_DOCS_WS.INVALIDATED }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(readCloudSkillDocsCacheEpoch('srv-1')).not.toBe(epochBeforeAppInv), { timeout: 5_000 });
      const m5Status = rtApp.send('Append after harmless WS invalidation', 'app-m5', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      });
      expect(m5Status).toBe('queued');
      await vi.waitFor(
        () => expect(appDelegates).toEqual(['Owner append ok', 'Append after harmless WS invalidation']),
        { timeout: 5_000 },
      );

      // Now revoke shared doc alongside WS invalidation -> active append MUST stay deferred with 0 new delegates!
      skillIndexPayload = {
        docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      const epochBeforeRevInv = readCloudSkillDocsCacheEpoch('srv-1');
      handleWebCommand({ type: CLOUD_SKILL_DOCS_WS.INVALIDATED }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(readCloudSkillDocsCacheEpoch('srv-1')).not.toBe(epochBeforeRevInv), { timeout: 5_000 });
      const m5bStatus = rtApp.send('Append after WS invalidation revoked', 'app-m5b');
      expect(m5bStatus).toBe('queued');
      const invAppendRes = await rtApp.appendPendingMessagesToActiveTurn(['app-m5b'], 'manual-app-m5b');
      expect(invAppendRes).toEqual({ status: 'deferred' });
      expect(appDelegates).toEqual(['Owner append ok', 'Append after harmless WS invalidation']);
      holdSharedTurn();
      await vi.waitFor(() => expect(appProvider.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });

      await rtApp.kill();
      removeSession(appSess);

      // ── 3) R3 P0 #3: Transient endSession failure during rotation recovers cleanly without sending on oldSid
      let endAttempts = 0;
      let endSeq = 0;
      const endCompletes: Array<(sid: string, msg: AgentMessage) => void> = [];
      const endRetryProvider: TransportProvider = {
        ...scProvider,
        createSession: vi.fn(async () => `r3-end-${++endSeq}`),
        endSession: vi.fn(async () => {
          endAttempts += 1;
          if (endAttempts === 1) throw new Error('transient endSession failure');
        }),
        send: vi.fn(async (sid) => {
          setTimeout(() => {
            const msg: AgentMessage = { id: `end-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
            for (const cb of endCompletes) cb(sid, msg);
          }, 0);
        }),
        onComplete: (cb) => { endCompletes.push(cb); return () => {}; },
      };
      upsertSession({
        name: endRetrySess, projectName: 'test-proj', role: 'w1', agentType: 'codex-sdk',
        state: 'running', projectDir: '/tmp', createdAt: 1, updatedAt: 1,
      });
      skillIndexPayload = {
        docs: [{ id: 'cdoc_priv_end', name: 'priv-end.md', folderId: null, folderPath: null, summary: 'PRIV_END_SKILL', aiIndexMode: 'pin', shared: false, ownerName: null, updatedAt: 300 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      const rtEndRetry = new TransportSessionRuntime(endRetryProvider, endRetrySess);
      attachPersistence(rtEndRetry, endRetrySess);
      await rtEndRetry.initialize({ sessionKey: endRetrySess, serverId: 'srv-1', trustedOwnerId: 'owner-1' });
      rtEndRetry.send('Owner turn before endSession failure', 'er-1');
      await vi.waitFor(() => expect(endRetryProvider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      skillIndexPayload = {
        docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      rtEndRetry.send('Participant turn recovers after endSession failure', 'er-2', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-er',
      });
      await vi.waitFor(() => expect(endRetryProvider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(endAttempts).toBe(2);
      expect((endRetryProvider.send as ReturnType<typeof vi.fn>).mock.calls[1]![0]).toBe('r3-end-2');
      await rtEndRetry.kill();
      removeSession(endRetrySess);
    } finally {
      nowSpy.mockRestore();
      removeSession(scSess);
      removeSession(appSess);
      removeSession(endRetrySess);
    }
  });

  it('Round 4 P0 #1/#2 counterexamples: shared folder-path revocation rotates same-doc threads, dedup pre-send/in-send invalidation aborts unaccepted submit into rotation, and expired-TTL active append stays deferred', async () => {
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-r4' });
    setMemoryInjectionEnabled(false);
    setMemoryDaemonEnabled(false);

    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const r4Sess = 'deck_sub_r4_p0';

    try {
      const histories = new Map<string, string[]>();
      const delegates: string[] = [];
      let seq = 0;
      const completes: Array<(sid: string, msg: AgentMessage) => void> = [];
      const provider: TransportProvider = {
        id: 'codex-sdk',
        connectionMode: 'persistent',
        sessionOwnership: 'shared',
        capabilities: {
          streaming: false, toolCalling: false, approval: false, sessionRestore: true,
          multiTurn: true, attachments: false, contextSupport: 'full-normalized-context-injection',
          actorHistoryIsolation: false,
          activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
        },
        connect: vi.fn(async () => {}),
        disconnect: vi.fn(async () => {}),
        createSession: vi.fn(async () => {
          const sid = `r4-t-${++seq}`;
          histories.set(sid, []);
          return sid;
        }),
        endSession: vi.fn(async () => {}),
        notifyActiveDelegation: vi.fn(async (_sid, notif) => {
          delegates.push(notif.text);
          return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
        }),
        send: vi.fn(async (sid, payload) => {
          const text = typeof payload === 'string' ? payload : payload.assembledMessage;
          histories.set(sid, [...(histories.get(sid) ?? []), text]);
          setTimeout(() => {
            const msg: AgentMessage = { id: `r4-${Date.now()}-${Math.random()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
            for (const cb of completes) cb(sid, msg);
          }, 0);
        }),
        cancel: vi.fn(async () => {}),
        onDelta: () => () => {},
        onComplete: (cb) => { completes.push(cb); return () => {}; },
        onError: () => () => {},
        onToolCall: () => {},
        onStatus: () => () => {},
        onUsage: () => () => {},
        onSessionInfo: () => () => {},
        onApprovalRequest: () => () => {},
      };

      upsertSession({
        name: r4Sess, projectName: 'test-proj', role: 'w1', agentType: 'codex-sdk',
        state: 'running', projectDir: '/tmp', createdAt: 1, updatedAt: 1,
      });
      const rt = new TransportSessionRuntime(provider, r4Sess);
      rt.onCloudSkillDocsStartupDelivered = (meta) => {
        const cur = getSession(r4Sess);
        if (!cur) return;
        upsertSession({
          ...cur,
          cloudSkillDocsStartupDelivered: true,
          cloudSkillDocsDeliveredEpoch: meta?.epoch ?? undefined,
          cloudSkillDocsDeliveredFingerprint: meta?.fingerprint ?? undefined,
          cloudSkillDocsLastVerifiedAt: meta?.lastVerifiedAt ?? undefined,
          cloudSkillDocsDeliveredActorKey: meta?.actorKey ?? undefined,
          cloudSkillDocsDeliveredHadNonEmpty: meta?.hadNonEmpty,
          cloudSkillDocsActorStates: meta?.actorStates,
          ...(meta?.sharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
          ...(meta?.privateInThread ? { cloudSkillDocsPrivateInThread: true } : {}),
          ...(meta?.threadScope ? { cloudSkillDocsThreadScope: meta.threadScope } : {}),
          updatedAt: Date.now(),
        });
      };
      rt.onCloudSkillDocsStartupCleared = (clearOpts) => {
        const cur = getSession(r4Sess);
        if (!cur) return;
        upsertSession({
          ...cur,
          cloudSkillDocsStartupDelivered: undefined,
          cloudSkillDocsDeliveredEpoch: undefined,
          cloudSkillDocsDeliveredFingerprint: undefined,
          cloudSkillDocsLastVerifiedAt: undefined,
          cloudSkillDocsDeliveredActorKey: undefined,
          cloudSkillDocsDeliveredHadNonEmpty: undefined,
          cloudSkillDocsActorStates: undefined,
          cloudSkillDocsSharedHistory: clearOpts?.preserveSharedHistory
            ? cur.cloudSkillDocsSharedHistory
            : clearOpts?.sharedHistory
              ? true
              : undefined,
          cloudSkillDocsPrivateInThread: clearOpts?.clearPrivateInThread ? undefined : cur.cloudSkillDocsPrivateInThread,
          cloudSkillDocsThreadScope: clearOpts?.clearThreadScope ? undefined : cur.cloudSkillDocsThreadScope,
          updatedAt: Date.now(),
        });
      };
      await rt.initialize({ sessionKey: r4Sess, serverId: 'srv-1', trustedOwnerId: 'owner-1' });

      // ── 1) R4 P0 #1: shared doc keeps d:cdoc_r4_dir, loses folderPath ('Secret/Runbooks' -> null) -> MUST rotate!
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [{ id: 'cdoc_r4_dir', name: 'runbook.md', folderId: 'f_secret_r4', folderPath: 'Secret/Runbooks', summary: 'R4_DIR_SKILL', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      rt.send('Turn 1 with shared folder path', 'r4-m1');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      const savedScope = getSession(r4Sess)?.cloudSkillDocsThreadScope;
      expect(savedScope?.itemIds).toContain('d:cdoc_r4_dir');
      expect(savedScope?.itemIds.some((id) => id.startsWith('dp:cdoc_r4_dir:'))).toBe(true);
      expect(JSON.stringify(savedScope)).not.toContain('Secret/Runbooks');

      // Same folder path for Bob stays on r4-t-1
      rt.send('Turn 2 Bob same folder path', 'r4-m2', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-r4',
      });
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(seq).toBe(1);

      // Folder share revoked for Bob; direct doc share on cdoc_r4_dir remains -> folderId/folderPath become null!
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [{ id: 'cdoc_r4_dir', name: 'runbook.md', folderId: null, folderPath: null, summary: 'R4_DIR_SKILL', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      rt.send('Turn 3 Bob after folder path revoked', 'r4-m3', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-r4',
      });
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      expect(seq).toBe(2);
      expect(histories.get('r4-t-2')?.[0]).not.toContain('Secret/Runbooks');

      // ── 2a) R4 P0 #2: Dedup turn (no startupMemory.cloudSkillDocsIndex on turn) invalidated during async recall prep -> aborts unaccepted submit & rotates!
      // First owner delivers cdoc_r4_dir (without folder) cleanly on r4-t-2
      rt.send('Turn 4 owner establishes owner cache on r4-t-2', 'r4-m4');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      expect(seq).toBe(2);

      // Turn 5 is an owner DEDUP turn (`startupMemory` has NO cloudSkillDocsIndex). Suspend during recall prep!
      let markDedupRecallEntered!: () => void;
      const dedupRecallEnteredP = new Promise<void>((res) => { markDedupRecallEntered = res; });
      let releaseDedupRecall!: () => void;
      const dedupRecallGate = new Promise<void>((res) => { releaseDedupRecall = res; });
      const origRecall = (rt as unknown as { buildTransportMessageRecallResultWithinBudget: (...args: unknown[]) => Promise<unknown> }).buildTransportMessageRecallResultWithinBudget.bind(rt);
      let holdDedupOnce = true;
      vi.spyOn(rt as unknown as { buildTransportMessageRecallResultWithinBudget: (...args: unknown[]) => Promise<unknown> }, 'buildTransportMessageRecallResultWithinBudget')
        .mockImplementation(async (...args: unknown[]) => {
          if (holdDedupOnce) {
            holdDedupOnce = false;
            markDedupRecallEntered();
            await dedupRecallGate;
          }
          return origRecall(...args);
        });

      const sendCountBeforeDedup = (provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
      try {
        rt.send('Turn 5 dedup invalidated mid-prepare', 'r4-m5');
        // Deterministically wait until Turn 5 advances past reconcile (dedup) and enters buildTransportMessageRecallResultWithinBudget.
        await dedupRecallEnteredP;
        invalidateCloudSkillDocsIndexCache('srv-1');
        skillIndexPayload = {
          docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
        };
      } finally {
        releaseDedupRecall();
      }

      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(sendCountBeforeDedup + 1), { timeout: 5_000 });
      expect(seq).toBe(3);
      expect((provider.send as ReturnType<typeof vi.fn>).mock.calls[sendCountBeforeDedup]![0]).toBe('r4-t-3');
      expect(histories.get('r4-t-3')?.[0]).toContain('Turn 5 dedup invalidated mid-prepare');
      expect(histories.get('r4-t-3')?.[0]).not.toContain('R4_DIR_SKILL');

      // ── 2b) R4 P0 #2: In-send lock invalidation via rematerializeOutboundPayload on dedup turn (after previous non-empty delivery) aborts unaccepted submit & rotates!
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [{ id: 'cdoc_r4_lock', name: 'lock.md', folderId: null, folderPath: null, summary: 'R4_LOCK_SKILL_BODY', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 200 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      rt.send('Turn 6 delivers doc lock', 'r4-m6');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(sendCountBeforeDedup + 2), { timeout: 5_000 });
      expect(histories.get('r4-t-3')?.join('\n')).toContain('R4_LOCK_SKILL_BODY');

      let lockEntered!: () => void;
      const lockEnteredP = new Promise<void>((r) => { lockEntered = r; });
      let releaseProviderLock!: () => void;
      const providerLockGate = new Promise<void>((r) => { releaseProviderLock = r; });
      (provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(async (sid, payload) => {
        lockEntered();
        await providerLockGate;
        // Provider adapter rematerializes right before calling wire RPC while unaccepted!
        const remat = typeof payload === 'string' ? payload : rematerializeOutboundPayload(payload);
        const text = typeof remat === 'string' ? remat : remat.assembledMessage;
        histories.set(sid, [...(histories.get(sid) ?? []), text]);
        setTimeout(() => {
          const msg: AgentMessage = { id: `r4-lk-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
          for (const cb of completes) cb(sid, msg);
        }, 0);
      });
      rt.send('Turn 7 dedup invalidated inside provider send lock', 'r4-m7');
      await lockEnteredP;
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      releaseProviderLock();
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(sendCountBeforeDedup + 4), { timeout: 5_000 });
      expect(seq).toBe(4);
      expect((provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]).toBe('r4-t-4');
      expect(histories.get('r4-t-4')?.[0]).toContain('Turn 7 dedup invalidated inside provider send lock');

      // ── 2c) R4 P0 #2: Expired-TTL active append re-verifies live server:
      //        - unchanged docs & audienceDigest -> refreshes and admits active append (2nd append hits cache)
      //        - server 500 or revoked doc/narrowed audienceDigest -> fails closed as deferred with 0 notifyActiveDelegation calls
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [{ id: 'cdoc_r4_ttl', name: 'ttl.md', folderId: null, folderPath: null, summary: 'R4_TTL_SKILL_BODY', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 300 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      rt.send('Turn 8 delivers doc ttl', 'r4-m8');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(sendCountBeforeDedup + 5), { timeout: 5_000 });
      expect(histories.get('r4-t-4')?.join('\n')).toContain('R4_TTL_SKILL_BODY');

      let releaseHoldTurn9!: () => void;
      (provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(async (sid, payload) => {
        const text = typeof payload === 'string' ? payload : payload.assembledMessage;
        histories.set(sid, [...(histories.get(sid) ?? []), text]);
        void new Promise<void>((res) => { releaseHoldTurn9 = res; }).then(() => {
          const msg: AgentMessage = { id: `r4-ttl-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
          for (const cb of completes) cb(sid, msg);
        });
      });
      rt.send('Turn 9 active shared turn', 'r4-m9');
      await vi.waitFor(() => expect(releaseHoldTurn9).toBeTypeOf('function'), { timeout: 5_000 });

      // Advance clock past 30m TTL while live server confirms unchanged doc & audienceDigest -> active append admits!
      now += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      requestLog = [];
      const appTtlStatus = rt.send('Append after actor TTL expired unchanged', 'r4-m10');
      expect(appTtlStatus).toBe('queued');
      const ttlAppendRes = await rt.appendPendingMessagesToActiveTurn(['r4-m10'], 'manual-r4-m10');
      expect(ttlAppendRes).toMatchObject({ status: 'delivered' });
      expect(delegates).toHaveLength(1);
      expect(delegates[0]).toContain('Append after actor TTL expired unchanged');
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

      // Subsequent auto-append at T+61s within refreshed 30m TTL succeeds from cache with 0 extra HTTP GETs
      now += 61_000;
      requestLog = [];
      rt.send('Append within refreshed TTL', 'r4-m11', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      });
      await vi.waitFor(() => expect(delegates).toHaveLength(2), { timeout: 5_000 });
      expect(delegates[1]).toContain('Append within refreshed TTL');
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);

      // Expire TTL again while server returns 500 -> fails closed with deferred & 0 new notifyActiveDelegation calls
      now += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      skillIndexStatus = 500;
      skillIndexPayload = null;
      rt.send('Append when server 500', 'r4-m12');
      const fail500Res = await rt.appendPendingMessagesToActiveTurn(['r4-m12'], 'manual-r4-m12');
      expect(fail500Res).toEqual({ status: 'deferred' });
      expect(delegates).toHaveLength(2);
      rt.removePendingMessage('r4-m12');

      // Server recovers with revoked doc (cdoc_r4_ttl missing) -> fails closed with deferred & 0 new notifyActiveDelegation calls
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      rt.send('Append when doc revoked', 'r4-m13');
      const revokedAppendRes = await rt.appendPendingMessagesToActiveTurn(['r4-m13'], 'manual-r4-m13');
      expect(revokedAppendRes).toEqual({ status: 'deferred' });
      expect(delegates).toHaveLength(2);

      releaseHoldTurn9();
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(sendCountBeforeDedup + 7), { timeout: 5_000 });
      await rt.kill();
    } finally {
      nowSpy.mockRestore();
      removeSession(r4Sess);
    }
  });

  it('R5 P0 #2: single-owner persistent thread holding prior Cloud Docs rotates once cleanly on unverified TTL/epoch refresh instead of looping or dropping turns', async () => {
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-r5' });
    setMemoryInjectionEnabled(false);
    setMemoryDaemonEnabled(false);
    invalidateCloudSkillDocsIndexCache('srv-1');

    const r5Sess = 'deck_cloud_docs_r5_owner_unverified';
    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    let seq = 0;
    const histories = new Map<string, string[]>();
    const completes: Array<(sid: string, msg: AgentMessage) => void> = [];
    const provider: TransportProvider = {
      id: 'codex-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'shared',
      capabilities: {
        streaming: false, toolCalling: false, approval: false, sessionRestore: true,
        multiTurn: true, attachments: false, contextSupport: 'full-normalized-context-injection',
        actorHistoryIsolation: false,
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
      },
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      createSession: vi.fn(async () => {
        const sid = `r5-t-${++seq}`;
        histories.set(sid, []);
        return sid;
      }),
      endSession: vi.fn(async () => {}),
      notifyActiveDelegation: vi.fn(async () => AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED),
      send: vi.fn(async (sid, payload) => {
        const text = typeof payload === 'string' ? payload : payload.assembledMessage;
        histories.set(sid, [...(histories.get(sid) ?? []), text]);
        setTimeout(() => {
          const msg: AgentMessage = { id: `r5-${Date.now()}-${Math.random()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
          for (const cb of completes) cb(sid, msg);
        }, 0);
      }),
      cancel: vi.fn(async () => {}),
      onDelta: () => () => {},
      onComplete: (cb) => { completes.push(cb); return () => {}; },
      onError: () => () => {},
      onToolCall: () => {},
      onStatus: () => () => {},
      onUsage: () => () => {},
      onSessionInfo: () => () => {},
      onApprovalRequest: () => () => {},
    };
    upsertSession({
      name: r5Sess, projectName: 'test-proj', role: 'w1', agentType: 'codex-sdk',
      state: 'running', projectDir: '/tmp', createdAt: 1, updatedAt: 1,
    });
    const rt = new TransportSessionRuntime(provider, r5Sess);
    rt.onCloudSkillDocsStartupDelivered = (meta) => {
      const cur = getSession(r5Sess);
      if (!cur) return;
      upsertSession({
        ...cur,
        cloudSkillDocsStartupDelivered: true,
        cloudSkillDocsDeliveredEpoch: meta?.epoch ?? undefined,
        cloudSkillDocsDeliveredFingerprint: meta?.fingerprint ?? undefined,
        cloudSkillDocsLastVerifiedAt: meta?.lastVerifiedAt ?? undefined,
        cloudSkillDocsDeliveredActorKey: meta?.actorKey ?? undefined,
        cloudSkillDocsDeliveredHadNonEmpty: meta?.hadNonEmpty,
        cloudSkillDocsActorStates: meta?.actorStates,
        ...(meta?.sharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
        ...(meta?.privateInThread ? { cloudSkillDocsPrivateInThread: true } : {}),
        ...(meta?.threadScope ? { cloudSkillDocsThreadScope: meta.threadScope } : {}),
        updatedAt: Date.now(),
      });
    };
    rt.onCloudSkillDocsStartupCleared = (clearOpts) => {
      const cur = getSession(r5Sess);
      if (!cur) return;
      upsertSession({
        ...cur,
        cloudSkillDocsStartupDelivered: undefined,
        cloudSkillDocsDeliveredEpoch: undefined,
        cloudSkillDocsDeliveredFingerprint: undefined,
        cloudSkillDocsLastVerifiedAt: undefined,
        cloudSkillDocsDeliveredActorKey: undefined,
        cloudSkillDocsDeliveredHadNonEmpty: undefined,
        cloudSkillDocsActorStates: undefined,
        cloudSkillDocsSharedHistory: clearOpts?.preserveSharedHistory
          ? cur.cloudSkillDocsSharedHistory
          : clearOpts?.sharedHistory
            ? true
            : undefined,
        cloudSkillDocsPrivateInThread: clearOpts?.clearPrivateInThread ? undefined : cur.cloudSkillDocsPrivateInThread,
        cloudSkillDocsThreadScope: clearOpts?.clearThreadScope ? undefined : cur.cloudSkillDocsThreadScope,
        updatedAt: Date.now(),
      });
    };
    try {
      await rt.initialize({ sessionKey: r5Sess, serverId: 'srv-1', trustedOwnerId: 'owner-1' });

      // Turn 1 (single-owner): delivers actor_private Cloud Docs onto r5-t-1
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [{ id: 'cdoc_r5_priv', name: 'owner-only.md', folderId: null, folderPath: null, summary: 'R5_OWNER_ONLY_SECRET', aiIndexMode: 'pin', shared: false, ownerName: 'Owner', updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      rt.send('Turn 1 owner initial', 'r5-m1');
      await vi.waitFor(() => expect(histories.get('r5-t-1')?.length).toBe(1), { timeout: 5_000 });
      expect(histories.get('r5-t-1')?.[0]).toContain('R5_OWNER_ONLY_SECRET');
      expect(seq).toBe(1);

      // Advance past 30m TTL while server fails with 500 continuously:
      // single-owner non-isolated thread MUST rotate ONCE to r5-t-2 and deliver Turn 2 cleanly (no loop, no dropped turn).
      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      skillIndexStatus = 500;
      skillIndexPayload = null;
      rt.send('Turn 2 ordinary message while index down', 'r5-m2');
      await vi.waitFor(() => expect(histories.get('r5-t-2')?.length).toBe(1), { timeout: 5_000 });

      expect(seq).toBe(2);
      expect(histories.get('r5-t-1')?.length).toBe(1);
      expect(histories.get('r5-t-2')?.[0]).toContain('Turn 2 ordinary message while index down');
      expect(histories.get('r5-t-2')?.[0]).not.toContain('R5_OWNER_ONLY_SECRET');
      expect(rt.getStatus()).not.toBe('error');
      await vi.waitFor(() => expect(rt.getStatus()).toBe('idle'), { timeout: 5_000 });

      // Server recovers -> Turn 3 delivers updated catalog cleanly without extra rotation
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [{ id: 'cdoc_r5_priv', name: 'owner-only.md', folderId: null, folderPath: null, summary: 'R5_OWNER_RECOVERED', aiIndexMode: 'pin', shared: false, ownerName: 'Owner', updatedAt: 200 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      requestLog = [];
      rt.send('Turn 3 after recovery', 'r5-m3');
      await vi.waitFor(() => expect(histories.get('r5-t-2')?.length).toBe(2), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);
      expect(histories.get('r5-t-2')?.[1]).toContain('R5_OWNER_RECOVERED');
      expect(seq).toBe(2);
      expect(rt.getStatus()).not.toBe('error');

      await rt.kill();
    } finally {
      nowSpy.mockRestore();
      removeSession(r5Sess);
    }
  });

  it('active-turn append re-verifies past 30m TTL/epoch bump while keeping summary replacement, owner revocation fail-closed, participant isolation, and settle-race guards', async () => {
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-append' });
    setMemoryInjectionEnabled(false);
    setMemoryDaemonEnabled(false);
    invalidateCloudSkillDocsIndexCache('srv-1');

    const sessName = 'deck_cdn_m_brain_append_reval';
    let fakeNow = 1_796_183_944_681;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    let seq = 0;
    const histories = new Map<string, string[]>();
    const delegates: string[] = [];
    const completes: Array<(sid: string, msg: AgentMessage) => void> = [];
    let releaseHoldTurn1!: () => void;

    const provider: TransportProvider = {
      id: 'codex-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'shared',
      capabilities: {
        streaming: false, toolCalling: false, approval: false, sessionRestore: true,
        multiTurn: true, attachments: false, contextSupport: 'full-normalized-context-injection',
        actorHistoryIsolation: false,
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
      },
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      createSession: vi.fn(async () => {
        const sid = `app-t-${++seq}`;
        histories.set(sid, []);
        return sid;
      }),
      endSession: vi.fn(async () => {}),
      notifyActiveDelegation: vi.fn(async (_sid, notif) => {
        delegates.push(notif.text);
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      }),
      send: vi.fn(async (sid, payload) => {
        const text = typeof payload === 'string' ? payload : payload.assembledMessage;
        histories.set(sid, [...(histories.get(sid) ?? []), text]);
        if (sid === 'app-t-1' && histories.get(sid)!.length === 1) {
          void new Promise<void>((res) => { releaseHoldTurn1 = res; }).then(() => {
            const msg: AgentMessage = { id: `app-t1-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
            for (const cb of completes) cb(sid, msg);
          });
          return;
        }
        setTimeout(() => {
          const msg: AgentMessage = { id: `app-${Date.now()}-${Math.random()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
          for (const cb of completes) cb(sid, msg);
        }, 0);
      }),
      cancel: vi.fn(async () => {}),
      onDelta: () => () => {},
      onComplete: (cb) => { completes.push(cb); return () => {}; },
      onError: () => () => {},
      onToolCall: () => {},
      onStatus: () => () => {},
      onUsage: () => () => {},
      onSessionInfo: () => () => {},
      onApprovalRequest: () => () => {},
    };

    upsertSession({
      name: sessName, projectName: 'test-proj', role: 'brain', agentType: 'agy-sdk',
      state: 'running', projectDir: '/Users/dev/project', createdAt: 1, updatedAt: 1,
    });
    const rt = new TransportSessionRuntime(provider, sessName);
    rt.onCloudSkillDocsStartupDelivered = (meta) => {
      const cur = getSession(sessName);
      if (!cur) return;
      upsertSession({
        ...cur,
        cloudSkillDocsStartupDelivered: true,
        cloudSkillDocsDeliveredEpoch: meta?.epoch ?? undefined,
        cloudSkillDocsDeliveredFingerprint: meta?.fingerprint ?? undefined,
        cloudSkillDocsLastVerifiedAt: meta?.lastVerifiedAt ?? undefined,
        cloudSkillDocsDeliveredActorKey: meta?.actorKey ?? undefined,
        cloudSkillDocsDeliveredHadNonEmpty: meta?.hadNonEmpty,
        cloudSkillDocsActorStates: meta?.actorStates,
        ...(meta?.sharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
        ...(meta?.privateInThread ? { cloudSkillDocsPrivateInThread: true } : {}),
        ...(meta?.threadScope ? { cloudSkillDocsThreadScope: meta.threadScope } : {}),
        updatedAt: Date.now(),
      });
    };
    rt.onCloudSkillDocsStartupCleared = (clearOpts) => {
      const cur = getSession(sessName);
      if (!cur) return;
      upsertSession({
        ...cur,
        cloudSkillDocsStartupDelivered: undefined,
        cloudSkillDocsDeliveredEpoch: undefined,
        cloudSkillDocsDeliveredFingerprint: undefined,
        cloudSkillDocsLastVerifiedAt: undefined,
        cloudSkillDocsDeliveredActorKey: undefined,
        cloudSkillDocsDeliveredHadNonEmpty: undefined,
        cloudSkillDocsActorStates: undefined,
        cloudSkillDocsSharedHistory: clearOpts?.preserveSharedHistory
          ? cur.cloudSkillDocsSharedHistory
          : clearOpts?.sharedHistory
            ? true
            : undefined,
        cloudSkillDocsPrivateInThread: clearOpts?.clearPrivateInThread ? undefined : cur.cloudSkillDocsPrivateInThread,
        cloudSkillDocsThreadScope: clearOpts?.clearThreadScope ? undefined : cur.cloudSkillDocsThreadScope,
        updatedAt: Date.now(),
      });
    };

    try {
      await rt.initialize({ sessionKey: sessName, serverId: 'srv-1', trustedOwnerId: 'owner-1' });

      // Turn 1: single-owner active turn holds open while clock advances past 30m TTL AND epoch bumps harmlessly
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [{ id: 'cdoc_owner_keep', name: 'ops.md', folderId: null, folderPath: null, summary: 'OPS_SUMMARY_V1', aiIndexMode: 'pin', shared: false, ownerName: 'Owner', updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      rt.send('Turn 1 long running tool turn', 'app-m1');
      await vi.waitFor(() => expect(releaseHoldTurn1).toBeTypeOf('function'), { timeout: 5_000 });
      expect(histories.get('app-t-1')?.[0]).toContain('OPS_SUMMARY_V1');

      // 1) >30m TTL + harmless epoch bump with updated summary V2 (same doc id & audienceDigest) -> auto-append MUST admit!
      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [{ id: 'cdoc_owner_keep', name: 'ops.md', folderId: null, folderPath: null, summary: 'OPS_SUMMARY_V2', aiIndexMode: 'pin', shared: false, ownerName: 'Owner', updatedAt: 200 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      requestLog = [];
      rt.send('Append at +191s', 'app-m2', undefined, undefined, { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND });
      await vi.waitFor(() => expect(delegates).toHaveLength(1), { timeout: 5_000 });
      expect(delegates[0]).toContain('Append at +191s');
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

      // 2) Second append 61s later within refreshed 30m TTL -> delivers from cache with 0 extra HTTP GETs
      fakeNow += 61_000;
      requestLog = [];
      rt.send('Append at +61s cached', 'app-m3');
      const resCached = await rt.appendPendingMessagesToActiveTurn(['app-m3'], 'manual-app-m3');
      expect(resCached).toMatchObject({ status: 'delivered' });
      expect(delegates).toHaveLength(2);
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);

      // 3) Mixed batch [ownerMsg, participantMsg] past 30m TTL on owner actor_private thread -> owner delivers cleanly, participant stays deferred!
      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      rt.send('Owner mixed batch ok', 'app-m3b');
      rt.send('Participant blocked on private active turn', 'app-m4', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-priv',
      });
      const resPartBlocked = await rt.appendPendingMessagesToActiveTurn(['app-m3b', 'app-m4'], 'manual-app-mixed');
      expect(resPartBlocked).toEqual({ status: 'deferred' });
      expect(delegates).toHaveLength(3);
      expect(delegates[2]).toContain('Owner mixed batch ok');
      expect(delegates.join('\n')).not.toContain('Participant blocked on private active turn');
      rt.removePendingMessage('app-m4');

      // 4) Owner-private doc revoked (item missing even with SAME audienceDigest) past 30m TTL -> active append MUST fail closed!
      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [], foldedFolders: [], totalMatched: 0, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      const delegatesBeforeRevoke = delegates.length;
      rt.send('Append after owner doc revoked', 'app-m5');
      const resOwnerRevoked = await rt.appendPendingMessagesToActiveTurn(['app-m5'], 'manual-app-m5');
      expect(resOwnerRevoked).toEqual({ status: 'deferred' });
      expect(delegates).toHaveLength(delegatesBeforeRevoke);
      rt.removePendingMessage('app-m5');

      // 5) Restore doc V2 & advance TTL, settle active Turn 1 MID-REVALIDATION -> MUST abort cleanly with 'stale' and 0 notifyActiveDelegation calls, then Turn 2 injects OPS_SUMMARY_V2 via replacePrevious!
      skillIndexPayload = {
        docs: [{ id: 'cdoc_owner_keep', name: 'ops.md', folderId: null, folderPath: null, summary: 'OPS_SUMMARY_V2', aiIndexMode: 'pin', shared: false, ownerName: 'Owner', updatedAt: 200 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      rt.send('Append racing turn settlement', 'app-m6');
      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      const delegatesBeforeRace = delegates.length;
      const racePromise = rt.appendPendingMessagesToActiveTurn(['app-m6'], 'manual-app-m6');
      releaseHoldTurn1();
      const raceRes = await racePromise;
      expect(['stale', 'deferred']).toContain(raceRes.status);
      expect(delegates).toHaveLength(delegatesBeforeRace);

      await vi.waitFor(() => expect(histories.get('app-t-1')?.length).toBe(2), { timeout: 5_000 });
      expect(histories.get('app-t-1')?.[1]).toContain('OPS_SUMMARY_V2');
      expect(histories.get('app-t-1')?.[1]).toContain('Append racing turn settlement');

      // 6) Verify immediate Turn 4 after summary V2 -> V3 change on active Turn 3 WITHOUT advancing TTL or bumping epoch between Turn 3 & Turn 4!
      let releaseHoldTurn3!: () => void;
      (provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(async (sid, payload) => {
        const text = typeof payload === 'string' ? payload : payload.assembledMessage;
        histories.set(sid, [...(histories.get(sid) ?? []), text]);
        void new Promise<void>((res) => { releaseHoldTurn3 = res; }).then(() => {
          const msg: AgentMessage = { id: `app-t3-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
          for (const cb of completes) cb(sid, msg);
        });
      });
      rt.send('Turn 3 holds open for V3 test', 'app-m7');
      await vi.waitFor(() => expect(releaseHoldTurn3).toBeTypeOf('function'), { timeout: 5_000 });

      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      invalidateCloudSkillDocsIndexCache('srv-1');
      skillIndexPayload = {
        docs: [{ id: 'cdoc_owner_keep', name: 'ops.md', folderId: null, folderPath: null, summary: 'OPS_SUMMARY_V3', aiIndexMode: 'pin', shared: false, ownerName: 'Owner', updatedAt: 300 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'actor_private', audienceDigest: 'private:owner-1',
      };
      rt.send('Append during Turn 3 sees V3', 'app-m8');
      const resV3Append = await rt.appendPendingMessagesToActiveTurn(['app-m8'], 'manual-app-m8');
      expect(resV3Append).toMatchObject({ status: 'delivered' });

      // Settle Turn 3 & immediately dispatch Turn 4 at the EXACT SAME fakeNow & epoch -> MUST inject OPS_SUMMARY_V3!
      releaseHoldTurn3();
      await vi.waitFor(() => expect(rt.getStatus()).toBe('idle'), { timeout: 5_000 });
      rt.send('Turn 4 immediately after Turn 3', 'app-m9');
      await vi.waitFor(() => expect(histories.get('app-t-1')?.length).toBe(4), { timeout: 5_000 });
      expect(histories.get('app-t-1')?.[3]).toContain('OPS_SUMMARY_V3');
      expect(histories.get('app-t-1')?.[3]).toContain('Turn 4 immediately after Turn 3');

      await rt.kill();
    } finally {
      nowSpy.mockRestore();
      removeSession(sessName);
    }
  });

  it('blocks active append once active turn becomes mixed_turn_origin and prevents allowDispatchAsNewTurn new-turn dispatch after async revalidation turn settlement', async () => {
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-r2-p0' });
    setMemoryInjectionEnabled(false);
    setMemoryDaemonEnabled(false);
    invalidateCloudSkillDocsIndexCache('srv-1');

    const sessName = 'deck_sub_r2_p0_mixed_and_settle';
    let fakeNow = 1_796_200_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    let seq = 0;
    const histories = new Map<string, string[]>();
    const delegates: string[] = [];
    const completes: Array<(sid: string, msg: AgentMessage) => void> = [];
    let releaseHoldTurn3!: () => void;
    let releaseHoldTurn4!: () => void;

    const provider: TransportProvider = {
      id: 'codex-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'shared',
      capabilities: {
        streaming: false, toolCalling: false, approval: false, sessionRestore: true,
        multiTurn: true, attachments: false, contextSupport: 'full-normalized-context-injection',
        actorHistoryIsolation: false,
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
      },
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      createSession: vi.fn(async () => {
        const sid = `r2-t-${++seq}`;
        histories.set(sid, []);
        return sid;
      }),
      endSession: vi.fn(async () => {}),
      notifyActiveDelegation: vi.fn(async (_sid, notif) => {
        delegates.push(notif.text);
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      }),
      send: vi.fn(async (sid, payload) => {
        const text = typeof payload === 'string' ? payload : payload.assembledMessage;
        histories.set(sid, [...(histories.get(sid) ?? []), text]);
        if (text.includes('Turn 3 hold mixed check')) {
          void new Promise<void>((res) => { releaseHoldTurn3 = res; }).then(() => {
            const msg: AgentMessage = { id: `r2-t3-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
            for (const cb of completes) cb(sid, msg);
          });
          return;
        }
        if (text.includes('Turn 4 hold async fetch settle')) {
          void new Promise<void>((res) => { releaseHoldTurn4 = res; }).then(() => {
            const msg: AgentMessage = { id: `r2-t4-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
            for (const cb of completes) cb(sid, msg);
          });
          return;
        }
        setTimeout(() => {
          const msg: AgentMessage = { id: `r2-${Date.now()}-${Math.random()}`, sessionId: sid, kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' };
          for (const cb of completes) cb(sid, msg);
        }, 0);
      }),
      cancel: vi.fn(async () => {}),
      onDelta: () => () => {},
      onComplete: (cb) => { completes.push(cb); return () => {}; },
      onError: () => () => {},
      onToolCall: () => {},
      onStatus: () => () => {},
      onUsage: () => () => {},
      onSessionInfo: () => () => {},
      onApprovalRequest: () => () => {},
    };

    upsertSession({
      name: sessName, projectName: 'test-proj', role: 'brain', agentType: 'agy-sdk',
      state: 'running', projectDir: '/Users/dev/project', createdAt: 1, updatedAt: 1,
    });
    const rt = new TransportSessionRuntime(provider, sessName);
    try {
      await rt.initialize({ sessionKey: sessName, serverId: 'srv-1', trustedOwnerId: 'owner-1' });

      // Turn 1 (owner) + Turn 2 (Bob) establish shared_common history for BOTH verified actors
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [{ id: 'cdoc_shared_r2', name: 'shared-ops.md', folderId: null, folderPath: null, summary: 'SHARED_OPS_V1', aiIndexMode: 'pin', shared: true, ownerName: null, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false, visibility: 'shared_common', audienceDigest: 'shared:ab',
      };
      rt.send('Turn 1 owner init', 'r2-m1');
      await vi.waitFor(() => expect(rt.getStatus()).toBe('idle'), { timeout: 5_000 });
      rt.send('Turn 2 Bob init', 'r2-m2', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-r2',
      });
      await vi.waitFor(() => expect(rt.getStatus()).toBe('idle'), { timeout: 5_000 });
      expect(seq).toBe(1);

      // Hold Turn 3 open with clear owner origin -> multi-actor batch past TTL verifies both owner & Bob cleanly (positive control)
      rt.send('Turn 3 hold mixed check', 'r2-m3');
      await vi.waitFor(() => expect(releaseHoldTurn3).toBeTypeOf('function'), { timeout: 5_000 });
      expect(rt.getTurnOriginSummary().state).toBe('owner');

      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      rt.send('Owner clear batch', 'r2-m3a');
      rt.send('Bob clear batch', 'r2-m3b', undefined, undefined, {
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant', actorUserId: 'user-bob', snapshot: { target: { kind: 'server', serverId: 'srv-1' } } },
        sharedMachineAuthority: 'sma-bob-r2',
      });
      const clearBatchRes = await rt.appendPendingMessagesToActiveTurn(['r2-m3a', 'r2-m3b'], 'manual-r2-clear-batch');
      expect(clearBatchRes).toMatchObject({ status: 'delivered' });
      expect(delegates).toHaveLength(1);
      expect(delegates[0]).toContain('Bob clear batch');

      // Now Turn 3 holds BOTH owner + participant in turn origins -> mixed_turn_origin!
      expect(rt.getTurnOriginSummary().state).toBe('mixed');

      // Verified owner append into an already-mixed active turn (both within TTL AND past TTL/epoch bump) MUST defer with 0 notifications & 0 re-verify fetches!
      requestLog = [];
      rt.send('Owner append into mixed fresh TTL', 'r2-m3c');
      const mixedFreshRes = await rt.appendPendingMessagesToActiveTurn(['r2-m3c'], 'manual-r2-mixed-fresh');
      expect(mixedFreshRes).toEqual({ status: 'deferred' });
      expect(delegates).toHaveLength(1);
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);
      rt.removePendingMessage('r2-m3c');

      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      invalidateCloudSkillDocsIndexCache('srv-1');
      requestLog = [];
      rt.send('Owner append into mixed expired TTL', 'r2-m3d');
      const mixedExpiredRes = await rt.appendPendingMessagesToActiveTurn(['r2-m3d'], 'manual-r2-mixed-expired');
      expect(mixedExpiredRes).toEqual({ status: 'deferred' });
      expect(delegates).toHaveLength(1);
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);
      rt.removePendingMessage('r2-m3d');

      // Idle fast-dispatch positive control: when already idle with a queued message BEFORE revalidation,
      // allowDispatchAsNewTurn dispatches cleanly as a new turn
      rt.send('Idle queued positive control', 'r2-idle-1');
      rt.pendingDrainAdmission = () => 'retry';
      releaseHoldTurn3();
      await vi.waitFor(() => expect(rt.getStatus()).toBe('idle'), { timeout: 5_000 });
      expect(rt.pendingEntries.some((e) => e.clientMessageId === 'r2-idle-1')).toBe(true);
      rt.pendingDrainAdmission = () => 'authorized';
      const idleRes = await rt.appendPendingMessagesToActiveTurn(['r2-idle-1'], 'cmd-idle-1', undefined, { allowDispatchAsNewTurn: true });
      expect(idleRes).toEqual({ status: 'dispatched_as_new_turn' });
      await vi.waitFor(() => expect(rt.getStatus()).toBe('idle'), { timeout: 5_000 });

      // Hold Turn 4 active, advance past 30m TTL, hold skill-index HTTP response while settling Turn 4 mid-await:
      // allowDispatchAsNewTurn MUST abort cleanly with 'stale' (never calling _drainPending or starting a new turn during reval) and 0 notifyActiveDelegation!
      rt.send('Turn 4 hold async fetch settle', 'r2-m4');
      await vi.waitFor(() => expect(releaseHoldTurn4).toBeTypeOf('function'), { timeout: 5_000 });

      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      invalidateCloudSkillDocsIndexCache('srv-1');
      rt.send('External append during mid-fetch settle', 'r2-m5');

      let gateEnteredResolve!: () => void;
      const gateEntered = new Promise<void>((res) => { gateEnteredResolve = res; });
      let releaseGate!: () => void;
      const fetchGate = new Promise<void>((res) => { releaseGate = res; });
      skillIndexGate = async () => {
        gateEnteredResolve();
        await fetchGate;
      };

      const sendCountBefore = (provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
      const delegatesBefore = delegates.length;
      const drainSpy = vi.spyOn(rt as unknown as { _drainPending: () => boolean }, '_drainPending');

      const extPromise = rt.appendPendingMessagesToActiveTurn(['r2-m5'], 'cmd-ext-r2-m5', undefined, { allowDispatchAsNewTurn: true });
      await gateEntered;

      // Simulate active turn ending mid-revalidation while r2-m5 remains queued
      (rt as unknown as { _sending: boolean })._sending = false;
      (rt as unknown as { _activeDispatchEntries: unknown[] })._activeDispatchEntries = [];
      (rt as unknown as { _activeTurn: { resolve: () => void } | null })._activeTurn?.resolve();
      (rt as unknown as { _activeTurn: null })._activeTurn = null;
      (rt as unknown as { _activityGeneration: number })._activityGeneration += 1;

      releaseGate();
      skillIndexGate = null;
      const extRes = await extPromise;
      expect(extRes).toEqual({ status: 'stale' });
      expect(drainSpy).not.toHaveBeenCalled();
      expect((provider.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(sendCountBefore);
      expect(delegates).toHaveLength(delegatesBefore);
      expect(rt.pendingEntries.some((e) => e.clientMessageId === 'r2-m5')).toBe(true);

      await rt.kill();
    } finally {
      skillIndexGate = null;
      nowSpy.mockRestore();
      removeSession(sessName);
    }
  });

  it('serves soft-stale cache in 0ms while deduplicating background refresh across gated HTTP and preserving valid cache on 500', async () => {
    let fakeNow = 2_000_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const creds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-soft-refresh', sessionName: 'deck_soft_sess' };
    try {
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [{ id: 'cdoc_v1', name: 'v1.md', folderId: null, folderPath: null, summary: 'V1 summary', aiIndexMode: 'pin', shared: false, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false,
      };
      const first = await fetchCloudSkillDocsIndex(creds);
      expect(first?.docs[0]?.id).toBe('cdoc_v1');
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

      // Advance past soft-refresh window (T + 6m) while strictly inside 30m TTL; gate HTTP response to prove 0ms non-blocking return
      fakeNow += CLOUD_SKILL_DOCS_CACHE_SOFT_REFRESH_MS + 60_000;
      requestLog = [];
      skillIndexPayload = {
        docs: [{ id: 'cdoc_v2', name: 'v2.md', folderId: null, folderPath: null, summary: 'V2 summary', aiIndexMode: 'pin', shared: false, updatedAt: 200 }],
        foldedFolders: [], totalMatched: 1, truncated: false,
      };
      let bgEnteredResolve!: () => void;
      const bgEntered = new Promise<void>((res) => { bgEnteredResolve = res; });
      let releaseBgGate!: () => void;
      const bgGate = new Promise<void>((res) => { releaseBgGate = res; });
      skillIndexGate = async () => {
        bgEnteredResolve();
        await bgGate;
      };

      // Concurrent callers inside soft-refresh window both return V1 immediately without waiting on bgGate and share 1 background GET
      const [hit1, hit2] = await Promise.all([
        fetchCloudSkillDocsIndex(creds),
        fetchCloudSkillDocsIndex(creds),
      ]);
      expect(hit1?.docs[0]?.id).toBe('cdoc_v1');
      expect(hit2?.docs[0]?.id).toBe('cdoc_v1');
      await bgEntered;
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

      // Release gated background refresh -> subsequent call gets V2 in 0 HTTP requests
      releaseBgGate();
      skillIndexGate = null;
      await vi.waitFor(async () => {
        const refreshed = await fetchCloudSkillDocsIndex(creds);
        expect(refreshed?.docs[0]?.id).toBe('cdoc_v2');
      }, { timeout: 5_000 });
      requestLog = [];
      const cachedV2 = await fetchCloudSkillDocsIndex(creds);
      expect(cachedV2?.docs[0]?.id).toBe('cdoc_v2');
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);

      // Background refresh HTTP 500 at T + 6m later does NOT throw or corrupt valid V2 cache; recovery to V3 refreshes cleanly
      fakeNow += CLOUD_SKILL_DOCS_CACHE_SOFT_REFRESH_MS + 60_000;
      skillIndexStatus = 500;
      skillIndexPayload = { error: 'transient_500' };
      requestLog = [];
      const stillValidOn500 = await fetchCloudSkillDocsIndex(creds);
      expect(stillValidOn500?.docs[0]?.id).toBe('cdoc_v2');
      await vi.waitFor(() => expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1), { timeout: 5_000 });
      // Valid V2 stays intact after failed background refresh
      skillIndexStatus = 200;
      skillIndexPayload = {
        docs: [{ id: 'cdoc_v3', name: 'v3.md', folderId: null, folderPath: null, summary: 'V3 summary', aiIndexMode: 'pin', shared: false, updatedAt: 300 }],
        foldedFolders: [], totalMatched: 1, truncated: false,
      };
      const hitBeforeRecovery = await fetchCloudSkillDocsIndex(creds);
      expect(hitBeforeRecovery?.docs[0]?.id).toBe('cdoc_v2');
      await vi.waitFor(async () => {
        const updated = await fetchCloudSkillDocsIndex(creds);
        expect(updated?.docs[0]?.id).toBe('cdoc_v3');
      }, { timeout: 5_000 });
    } finally {
      skillIndexStatus = 200;
      skillIndexGate = null;
      nowSpy.mockRestore();
    }
  });

  it('prewarms cached owner sessions on WS invalidation/auth_ok for 0-GET interactive sends/appends, coalesces mid-flight, and isolates delegated actors', async () => {
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch-prewarm.json'));
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-prewarm-owner' });
    setMemoryDaemonEnabled(false);

    const sessName = 'deck_prewarm_rt';
    upsertSession({
      name: sessName, projectName: 'test-proj', role: 'w1', agentType: 'codex-sdk',
      state: 'running', projectDir: '/tmp', createdAt: 1, updatedAt: 1,
    });
    const delegates: string[] = [];
    const completes: Array<(sid: string, msg: AgentMessage) => void> = [];
    let holdTurn2!: () => void;
    let turnCount = 0;
    const provider: TransportProvider = {
      id: 'codex-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'shared',
      capabilities: {
        streaming: true, toolCalling: false, approval: false, sessionRestore: false,
        multiTurn: true, attachments: false, contextSupport: 'full-normalized-context-injection',
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
      },
      connect: vi.fn(), disconnect: vi.fn(), cancel: vi.fn(),
      createSession: vi.fn().mockResolvedValue('prewarm-sid-1'),
      endSession: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(async (sid) => {
        turnCount += 1;
        if (turnCount === 2) {
          await new Promise<void>((resolve) => { holdTurn2 = resolve; });
        }
        const msg: AgentMessage = {
          id: `pw-${Date.now()}`, sessionId: sid, kind: 'text', role: 'assistant',
          content: 'ok', timestamp: Date.now(), status: 'complete',
        };
        for (const cb of completes) cb(sid, msg);
      }),
      notifyActiveDelegation: vi.fn(async (_sid, notif) => {
        delegates.push(notif.text);
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      }),
      onDelta: () => () => {},
      onComplete: (cb) => { completes.push(cb); return () => {}; },
      onError: () => () => {},
    } as unknown as TransportProvider;

    const rt = new TransportSessionRuntime(provider, sessName);
    rt.onCloudSkillDocsStartupDelivered = (meta) => {
      const cur = getSession(sessName);
      if (!cur) return;
      upsertSession({
        ...cur,
        cloudSkillDocsStartupDelivered: true,
        cloudSkillDocsDeliveredEpoch: meta?.epoch ?? undefined,
        cloudSkillDocsDeliveredFingerprint: meta?.fingerprint ?? undefined,
        cloudSkillDocsLastVerifiedAt: meta?.lastVerifiedAt ?? undefined,
        cloudSkillDocsDeliveredActorKey: meta?.actorKey ?? undefined,
        cloudSkillDocsDeliveredHadNonEmpty: meta?.hadNonEmpty,
        cloudSkillDocsActorStates: meta?.actorStates,
        updatedAt: Date.now(),
      });
    };
    rt.setContextBootstrapResolver((opts) => resolveTransportContextBootstrap({
      projectDir: tempDir,
      sessionId: sessName,
      providerId: 'codex-sdk',
      serverId: 'srv-1',
      transportConfig: { sharedContextNamespace: { scope: 'personal', projectId: 'test-prewarm' } },
      startupMemoryAlreadyInjected: true,
      cloudSkillDocsAlreadyDelivered: opts?.cloudSkillDocsAlreadyDelivered === true,
    }));

    try {
      await rt.initialize({ sessionKey: sessName, serverId: 'srv-1' });
      rt.send('Turn 1 initial', 'pw-m1');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      await vi.waitFor(() => expect(rt.getStatus()).toBe('idle'), { timeout: 5_000 });

      // Delegated actor request must NOT register in owner prewarm targets or share cache
      await fetchCloudSkillDocsIndex({
        serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-prewarm-owner',
        sessionName: sessName, sharedMachineAuthority: 'sma-delegated-only',
      });

      // Start Turn 2 and hold it active for active-turn append check
      rt.send('Turn 2 active', 'pw-m2');
      await vi.waitFor(() => expect(holdTurn2).toBeTypeOf('function'), { timeout: 5_000 });

      // WS invalidation prewarms owner cache under new epoch BEFORE interactive active-turn append runs
      skillIndexPayload = {
        docs: [{
          id: 'cdoc_skill_1',
          name: 'deploy.md',
          folderId: 'cdf_skills',
          folderPath: 'Skills',
          summary: 'Zero-downtime deploy steps',
          aiIndexMode: 'auto',
          shared: true,
          updatedAt: 200,
        }],
        foldedFolders: [], totalMatched: 1, truncated: false,
      };
      requestLog = [];
      handleWebCommand({ type: CLOUD_SKILL_DOCS_WS.INVALIDATED }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1), { timeout: 5_000 });

      // Active-turn append consumes prewarmed new-epoch cache in 0 extra HTTP GETs!
      requestLog = [];
      rt.send('Append during Turn 2', 'pw-m2-app');
      const appendRes = await rt.appendPendingMessagesToActiveTurn(['pw-m2-app'], 'cmd-pw-app');
      expect(appendRes).toMatchObject({ status: 'delivered' });
      expect(delegates).toEqual(['Append during Turn 2']);
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);

      holdTurn2();
      await vi.waitFor(() => expect(rt.getStatus()).toBe('idle'), { timeout: 5_000 });

      // auth_ok prewarms V3 in background -> next rt.send hot-injects V3 with 0 extra HTTP GETs on interactive path
      skillIndexPayload = {
        docs: [
          { id: 'cdoc_skill_1', name: 'deploy.md', folderId: 'cdf_skills', folderPath: 'Skills', summary: 'Zero-downtime deploy steps', aiIndexMode: 'auto', shared: true, updatedAt: 200 },
          { id: 'cdoc_skill_v3', name: 'v3.md', folderId: null, folderPath: null, summary: 'Prewarm V3', aiIndexMode: 'pin', shared: false, updatedAt: 300 },
        ],
        foldedFolders: [], totalMatched: 2, truncated: false,
      };
      requestLog = [];
      handleWebCommand({ type: 'auth_ok' }, { getServerId: () => 'srv-1' } as never);
      await vi.waitFor(() => expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1), { timeout: 5_000 });

      requestLog = [];
      rt.send('Turn 3 after auth_ok prewarm', 'pw-m3');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      const call3 = (provider.send as ReturnType<typeof vi.fn>).mock.calls[2]![1] as { messagePreamble?: string };
      expect(call3.messagePreamble ?? '').toContain('Prewarm V3');
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);

      // Inflight coalescing race: if interactive owner send runs BEFORE prewarm finishes, it joins the prewarm inflight GET (1 GET total),
      // while a delegated actor still runs its own uncached GET (1 separate GET).
      let enteredResolve!: () => void;
      const entered = new Promise<void>((res) => { enteredResolve = res; });
      let releasePrewarmGate!: () => void;
      const prewarmGate = new Promise<void>((res) => { releasePrewarmGate = res; });
      skillIndexGate = async () => {
        enteredResolve();
        await prewarmGate;
      };
      skillIndexPayload = {
        docs: [{ id: 'cdoc_skill_v4', name: 'v4.md', folderId: null, folderPath: null, summary: 'Coalesced V4', aiIndexMode: 'pin', shared: false, updatedAt: 400 }],
        foldedFolders: [], totalMatched: 1, truncated: false,
      };
      requestLog = [];
      invalidateCloudSkillDocsIndexCache('srv-1');
      const prewarmPromise = prewarmCloudSkillDocsIndexCacheForServer('srv-1', {
        serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-prewarm-owner',
      });
      await entered;

      const ownerDuringPrewarmPromise = fetchCloudSkillDocsIndex({
        serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-prewarm-owner', sessionName: sessName, projectKey: 'test-prewarm',
      });
      releasePrewarmGate();
      skillIndexGate = null;

      const [ownerRes] = await Promise.all([ownerDuringPrewarmPromise, prewarmPromise]);
      expect(ownerRes?.docs[0]?.id).toBe('cdoc_skill_v4');
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

      const delegatedRes = await fetchCloudSkillDocsIndex({
        serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-prewarm-owner',
        sessionName: sessName, sharedMachineAuthority: 'sma-delegated-only',
      });
      expect(delegatedRes?.docs[0]?.id).toBe('cdoc_skill_v4');
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(2);

      await rt.kill();
    } finally {
      skillIndexGate = null;
      removeSession(sessName);
    }
  });

  it('bounds interactive callers coalesced onto a slower prewarm inflight by caller timeoutMs and AbortSignal without cancelling prewarm', async () => {
    vi.stubEnv('IMCODES_CLOUD_SKILL_CACHE_EPOCH_DIR', join(tempDir, 'epochs-budget'));
    vi.useFakeTimers();
    try {
      const makePayload = (id: string) => ({
        docs: [{ id, name: `${id}.md`, folderId: null, folderPath: null, summary: `Summary ${id}`, aiIndexMode: 'pin', shared: false, updatedAt: 100 }],
        foldedFolders: [], totalMatched: 1, truncated: false,
      });

      const warmFetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(makePayload('cdoc_init')), { status: 200 }));
      const baseCreds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-budget', sessionName: 'deck_budget_sess' };
      const initRes = await fetchCloudSkillDocsIndex({ ...baseCreds, fetchImpl: warmFetch as unknown as typeof fetch });
      expect(initRes?.docs[0]?.id).toBe('cdoc_init');

      let resolvePrewarmFetch!: (res: Response) => void;
      const slowFetch = vi.fn(() => new Promise<Response>((resolve) => {
        resolvePrewarmFetch = resolve;
      }));

      invalidateCloudSkillDocsIndexCache('srv-1');
      const prewarmPromise = prewarmCloudSkillDocsIndexCacheForServer('srv-1', {
        ...baseCreds,
        fetchImpl: slowFetch as unknown as typeof fetch,
      });

      // Interactive caller with 2s budget coalesces onto prewarm (15s default) — must return null at 2s while prewarm stays alive
      let interactiveResolved = false;
      const interactivePromise = fetchCloudSkillDocsIndex({
        ...baseCreds,
        timeoutMs: 2_000,
        fetchImpl: slowFetch as unknown as typeof fetch,
      }).then((res) => {
        interactiveResolved = true;
        return res;
      });

      // AbortSignal-bounded caller also aborts independently without cancelling shared prewarm
      const ac = new AbortController();
      let abortedResolved = false;
      const abortedPromise = fetchCloudSkillDocsIndex({
        ...baseCreds,
        timeoutMs: 10_000,
        signal: ac.signal,
        fetchImpl: slowFetch as unknown as typeof fetch,
      }).then((res) => {
        abortedResolved = true;
        return res;
      });

      expect(slowFetch).toHaveBeenCalledTimes(1);
      ac.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(abortedResolved).toBe(true);
      await expect(abortedPromise).resolves.toBeNull();
      expect(interactiveResolved).toBe(false);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(interactiveResolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(interactiveResolved).toBe(true);
      await expect(interactivePromise).resolves.toBeNull();

      // Still only 1 HTTP request fired; resolve shared prewarm now before its 15s default timeout
      expect(slowFetch).toHaveBeenCalledTimes(1);
      resolvePrewarmFetch(new Response(JSON.stringify(makePayload('cdoc_prewarmed')), { status: 200 }));
      await prewarmPromise;

      // Next interactive caller hits same-epoch cache populated by prewarm with 0 new requests
      const cachedAfter = await fetchCloudSkillDocsIndex({
        ...baseCreds,
        timeoutMs: 2_000,
        fetchImpl: slowFetch as unknown as typeof fetch,
      });
      expect(cachedAfter?.docs[0]?.id).toBe('cdoc_prewarmed');
      expect(slowFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards stale background soft-refresh after WS invalidation and prevents old soft-refresh from overwriting newer forced cache', async () => {
    vi.stubEnv('IMCODES_CLOUD_SKILL_CACHE_EPOCH_DIR', join(tempDir, 'epochs-seq'));
    let fakeNow = 2_100_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const makePayload = (id: string) => ({
      docs: [{ id, name: `${id}.md`, folderId: null, folderPath: null, summary: `Summary ${id}`, aiIndexMode: 'pin', shared: false, updatedAt: 100 }],
      foldedFolders: [], totalMatched: 1, truncated: false,
    });
    const creds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-seq', sessionName: 'deck_seq_sess' };

    try {
      // Case A: old soft-refresh settling AFTER WS invalidation & new-epoch prewarm must NOT trigger duplicate fetch or overwrite new epoch
      let resolveSoft1!: (res: Response) => void;
      let resolvePrewarm2!: (res: Response) => void;
      let callIdx = 0;
      const crossEpochFetch = vi.fn(() => {
        callIdx += 1;
        if (callIdx === 1) return Promise.resolve(new Response(JSON.stringify(makePayload('cdoc_ep1_v1')), { status: 200 }));
        if (callIdx === 2) return new Promise<Response>((resolve) => { resolveSoft1 = resolve; });
        return new Promise<Response>((resolve) => { resolvePrewarm2 = resolve; });
      });

      const ep1Initial = await fetchCloudSkillDocsIndex({ ...creds, fetchImpl: crossEpochFetch as unknown as typeof fetch });
      expect(ep1Initial?.docs[0]?.id).toBe('cdoc_ep1_v1');

      fakeNow += CLOUD_SKILL_DOCS_CACHE_SOFT_REFRESH_MS + 1_000;
      const ep1SoftHit = await fetchCloudSkillDocsIndex({ ...creds, fetchImpl: crossEpochFetch as unknown as typeof fetch });
      expect(ep1SoftHit?.docs[0]?.id).toBe('cdoc_ep1_v1');
      expect(crossEpochFetch).toHaveBeenCalledTimes(2);

      // Invalidate -> epoch2 + prewarm on epoch2 settles with cdoc_ep2_v2 BEFORE stale soft1 resolves with cdoc_ep1_stale
      invalidateCloudSkillDocsIndexCache('srv-1');
      const prewarm2Promise = prewarmCloudSkillDocsIndexCacheForServer('srv-1', {
        ...creds,
        fetchImpl: crossEpochFetch as unknown as typeof fetch,
      });
      expect(crossEpochFetch).toHaveBeenCalledTimes(3);
      resolvePrewarm2(new Response(JSON.stringify(makePayload('cdoc_ep2_v2')), { status: 200 }));
      await prewarm2Promise;

      resolveSoft1(new Response(JSON.stringify(makePayload('cdoc_ep1_stale')), { status: 200 }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(crossEpochFetch).toHaveBeenCalledTimes(3);

      const ep2After = await fetchCloudSkillDocsIndex({ ...creds, fetchImpl: crossEpochFetch as unknown as typeof fetch });
      expect(ep2After?.docs[0]?.id).toBe('cdoc_ep2_v2');
      expect(crossEpochFetch).toHaveBeenCalledTimes(3);

      // Case B: same-epoch newer forceRefresh finishes first; older concurrent soft-refresh finishes second and must NOT overwrite newer forced value
      let resolveOldSoft!: (res: Response) => void;
      let resolveNewForced!: (res: Response) => void;
      let sameEpochCall = 0;
      const sameEpochFetch = vi.fn(() => {
        sameEpochCall += 1;
        if (sameEpochCall === 1) return new Promise<Response>((resolve) => { resolveOldSoft = resolve; });
        return new Promise<Response>((resolve) => { resolveNewForced = resolve; });
      });

      fakeNow += CLOUD_SKILL_DOCS_CACHE_SOFT_REFRESH_MS + 1_000;
      const hitBeforeForced = await fetchCloudSkillDocsIndex({ ...creds, fetchImpl: sameEpochFetch as unknown as typeof fetch });
      expect(hitBeforeForced?.docs[0]?.id).toBe('cdoc_ep2_v2');
      expect(sameEpochCall).toBe(1);

      const forcedPromise = fetchCloudSkillDocsIndex(
        { ...creds, fetchImpl: sameEpochFetch as unknown as typeof fetch },
        { forceRefresh: true },
      );
      expect(sameEpochCall).toBe(2);

      // Newer forceRefresh resolves first
      resolveNewForced(new Response(JSON.stringify(makePayload('cdoc_forced_fresh')), { status: 200 }));
      const forcedRes = await forcedPromise;
      expect(forcedRes?.docs[0]?.id).toBe('cdoc_forced_fresh');

      // Older soft-refresh resolves second with stale data -> ignored cleanly, cache keeps cdoc_forced_fresh
      resolveOldSoft(new Response(JSON.stringify(makePayload('cdoc_soft_older')), { status: 200 }));
      await new Promise((resolve) => setTimeout(resolve, 20));

      const afterRace = await fetchCloudSkillDocsIndex({ ...creds, fetchImpl: sameEpochFetch as unknown as typeof fetch });
      expect(afterRace?.docs[0]?.id).toBe('cdoc_forced_fresh');
      expect(sameEpochCall).toBe(2);

      // Case C: foreground normal fetch crossing epoch joins existing new-epoch cache without forcing duplicate GET
      invalidateCloudSkillDocsIndexCache('srv-1');
      let resolveOldFg!: (res: Response) => void;
      let fgCrossCall = 0;
      const fgCrossFetch = vi.fn(() => {
        fgCrossCall += 1;
        if (fgCrossCall === 1) return new Promise<Response>((resolve) => { resolveOldFg = resolve; });
        return Promise.resolve(new Response(JSON.stringify(makePayload('cdoc_ep3_prewarmed')), { status: 200 }));
      });
      const fgPromise = fetchCloudSkillDocsIndex({ ...creds, fetchImpl: fgCrossFetch as unknown as typeof fetch });
      expect(fgCrossCall).toBe(1);
      invalidateCloudSkillDocsIndexCache('srv-1');
      await prewarmCloudSkillDocsIndexCacheForServer('srv-1', { ...creds, fetchImpl: fgCrossFetch as unknown as typeof fetch });
      expect(fgCrossCall).toBe(2);
      resolveOldFg(new Response(JSON.stringify(makePayload('cdoc_ep2_late')), { status: 200 }));
      const fgRes = await fgPromise;
      expect(fgRes?.docs[0]?.id).toBe('cdoc_ep3_prewarmed');
      expect(fgCrossCall).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('never hands expired cache or stale superseded response to coalesced interactive callers when older lookup resolves before newer forced lookup', async () => {
    vi.stubEnv('IMCODES_CLOUD_SKILL_CACHE_EPOCH_DIR', join(tempDir, 'epochs-superseded-first'));
    vi.useFakeTimers();
    const baseNow = 2_200_000_000_000;
    vi.setSystemTime(baseNow);
    const makePayload = (ids: string[]) => ({
      docs: ids.map((id) => ({ id, name: `${id}.md`, folderId: null, folderPath: null, summary: `Summary ${id}`, aiIndexMode: 'pin', shared: false, updatedAt: 100 })),
      foldedFolders: [], totalMatched: ids.length, truncated: false,
    });
    const creds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-superseded-first', sessionName: 'deck_superseded_sess' };

    try {
      // 1. Hard-expired cache boundary: soft refresh starts 1s before 30m hard expiry; expires; interactive joins; forced starts; soft finishes first -> forced empty wins
      let resolveSoft1!: (res: Response) => void;
      let resolveForced2!: (res: Response) => void;
      let callCount = 0;
      const raceFetch = vi.fn(() => {
        callCount += 1;
        if (callCount === 1) return Promise.resolve(new Response(JSON.stringify(makePayload(['cdoc_init'])), { status: 200 }));
        if (callCount === 2) return new Promise<Response>((resolve) => { resolveSoft1 = resolve; });
        return new Promise<Response>((resolve) => { resolveForced2 = resolve; });
      });

      const init = await fetchCloudSkillDocsIndex({ ...creds, fetchImpl: raceFetch as unknown as typeof fetch });
      expect(init?.docs.map((d) => d.id)).toEqual(['cdoc_init']);

      await vi.advanceTimersByTimeAsync(CLOUD_SKILL_DOCS_CACHE_TTL_MS - 1_000);
      const preExpiryHit = await fetchCloudSkillDocsIndex({ ...creds, fetchImpl: raceFetch as unknown as typeof fetch });
      expect(preExpiryHit?.docs.map((d) => d.id)).toEqual(['cdoc_init']);
      expect(callCount).toBe(2);

      // Cross 30m hard expiry: interactive caller misses expired cache and joins Lookup #1
      await vi.advanceTimersByTimeAsync(2_000);
      let interactiveDone = false;
      const interactivePromise = fetchCloudSkillDocsIndex({
        ...creds,
        timeoutMs: 5_000,
        fetchImpl: raceFetch as unknown as typeof fetch,
      }).then((res) => {
        interactiveDone = true;
        return res;
      });

      const forcedPromise = fetchCloudSkillDocsIndex(
        { ...creds, timeoutMs: 5_000, fetchImpl: raceFetch as unknown as typeof fetch },
        { forceRefresh: true },
      );
      expect(callCount).toBe(3);

      // Earlier soft refresh finishes FIRST with stale catalog -> interactive caller must NOT get cdoc_init or cdoc_soft_stale
      resolveSoft1(new Response(JSON.stringify(makePayload(['cdoc_soft_stale'])), { status: 200 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(interactiveDone).toBe(false);

      // Newer forced query finishes SECOND with empty catalog -> interactive caller receives empty catalog
      resolveForced2(new Response(JSON.stringify(makePayload([])), { status: 200 }));
      const [interactiveRes, forcedRes] = await Promise.all([interactivePromise, forcedPromise]);
      expect(interactiveRes?.docs).toEqual([]);
      expect(forcedRes?.docs).toEqual([]);

      // 2. Empty cache after WS invalidation + superseded prewarm resolving first + newer forced returning 500 -> returns null (fail-closed)
      let resolvePrewarm!: (res: Response) => void;
      let resolveForcedErr!: (res: Response) => void;
      let invCall = 0;
      const invRaceFetch = vi.fn(() => {
        invCall += 1;
        if (invCall === 1) return new Promise<Response>((resolve) => { resolvePrewarm = resolve; });
        return new Promise<Response>((resolve) => { resolveForcedErr = resolve; });
      });

      invalidateCloudSkillDocsIndexCache('srv-1');
      const prewarmPromise = prewarmCloudSkillDocsIndexCacheForServer('srv-1', {
        ...creds,
        fetchImpl: invRaceFetch as unknown as typeof fetch,
      });
      const coalescedPromise = fetchCloudSkillDocsIndex({
        ...creds,
        timeoutMs: 2_000,
        fetchImpl: invRaceFetch as unknown as typeof fetch,
      });
      const forcedErrPromise = fetchCloudSkillDocsIndex(
        { ...creds, timeoutMs: 2_000, fetchImpl: invRaceFetch as unknown as typeof fetch },
        { forceRefresh: true },
      );
      expect(invCall).toBe(2);

      // Earlier prewarm resolves first with stale docs while forced fails 500 -> must NOT return stale prewarm docs or populate cache
      resolvePrewarm(new Response(JSON.stringify(makePayload(['cdoc_prewarm_stale'])), { status: 200 }));
      await prewarmPromise;
      resolveForcedErr(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
      await expect(forcedErrPromise).resolves.toBeNull();
      await expect(coalescedPromise).resolves.toBeNull();

      // 3. Budget expiry while waiting for superseding forced lookup still respects caller's 2s timeout
      let resolvePrewarmBudget!: (res: Response) => void;
      let resolveForcedSlow!: (res: Response) => void;
      let budgetCall = 0;
      const budgetRaceFetch = vi.fn(() => {
        budgetCall += 1;
        if (budgetCall === 1) return new Promise<Response>((resolve) => { resolvePrewarmBudget = resolve; });
        return new Promise<Response>((resolve) => { resolveForcedSlow = resolve; });
      });
      invalidateCloudSkillDocsIndexCache('srv-1');
      const pwBudgetPromise = prewarmCloudSkillDocsIndexCacheForServer('srv-1', {
        ...creds,
        fetchImpl: budgetRaceFetch as unknown as typeof fetch,
      });
      let budgetCallerDone = false;
      const budgetCallerPromise = fetchCloudSkillDocsIndex({
        ...creds,
        timeoutMs: 2_000,
        fetchImpl: budgetRaceFetch as unknown as typeof fetch,
      }).then((res) => {
        budgetCallerDone = true;
        return res;
      });
      const forcedSlowPromise = fetchCloudSkillDocsIndex(
        { ...creds, timeoutMs: 10_000, fetchImpl: budgetRaceFetch as unknown as typeof fetch },
        { forceRefresh: true },
      );

      await vi.advanceTimersByTimeAsync(1_000);
      resolvePrewarmBudget(new Response(JSON.stringify(makePayload(['cdoc_pw_old'])), { status: 200 }));
      await pwBudgetPromise;
      expect(budgetCallerDone).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(budgetCallerDone).toBe(true);
      await expect(budgetCallerPromise).resolves.toBeNull();

      resolveForcedSlow(new Response(JSON.stringify(makePayload(['cdoc_slow_new'])), { status: 200 }));
      await expect(forcedSlowPromise).resolves.toMatchObject({ docs: [expect.objectContaining({ id: 'cdoc_slow_new' })] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns null when forceRefresh HTTP 500 fails even if a valid same-epoch cache entry exists, while preserving non-forced valid cache', async () => {
    vi.stubEnv('IMCODES_CLOUD_SKILL_CACHE_EPOCH_DIR', join(tempDir, 'epochs-force-fail'));
    const makePayload = (id: string) => ({
      docs: [{ id, name: `${id}.md`, folderId: null, folderPath: null, summary: `Summary ${id}`, aiIndexMode: 'pin', shared: false, updatedAt: 100 }],
      foldedFolders: [], totalMatched: 1, truncated: false,
    });
    const creds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-force-fail', sessionName: 'deck_force_fail_sess' };
    let callCount = 0;
    const mockFetch = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(new Response(JSON.stringify(makePayload('cdoc_valid_cached')), { status: 200 }));
      return Promise.resolve(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
    });

    const initial = await fetchCloudSkillDocsIndex({ ...creds, fetchImpl: mockFetch as unknown as typeof fetch });
    expect(initial?.docs[0]?.id).toBe('cdoc_valid_cached');

    // Explicit forceRefresh fails with HTTP 500 -> MUST fail closed (null), NOT return pre-existing cdoc_valid_cached
    const forcedFail = await fetchCloudSkillDocsIndex(
      { ...creds, fetchImpl: mockFetch as unknown as typeof fetch },
      { forceRefresh: true },
    );
    expect(forcedFail).toBeNull();
    expect(callCount).toBe(2);

    // Non-forced hot cache hit still serves cdoc_valid_cached in 0 extra GETs
    const nonForcedHit = await fetchCloudSkillDocsIndex({ ...creds, fetchImpl: mockFetch as unknown as typeof fetch });
    expect(nonForcedHit?.docs[0]?.id).toBe('cdoc_valid_cached');
    expect(callCount).toBe(2);
  });
});
