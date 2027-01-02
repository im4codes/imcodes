import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __clearCloudSkillDocsIndexCacheForTests,
  CLOUD_SKILL_DOCS_CACHE_TTL_MS,
  invalidateCloudSkillDocsIndexCache,
} from '../../src/daemon/cloud-docs-mcp-client.js';
import {
  collectCloudSkillDocScopeItemIds,
  type CloudSkillDocIndexResponse,
  type CloudSkillDocsActorDeliveryState,
} from '../../shared/cloud-docs.js';
import { hasRevokedCloudSkillDocItemsForActiveAppend } from '../../shared/cloud-docs-append.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/session-send-delivery.js';
import { __clearOriginUrlCacheForTests } from '../../src/agent/runtime-context-bootstrap.js';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import type {
  ProviderError,
  ProviderStatusUpdate,
  ProviderUsageUpdate,
  ToolCallEvent,
  TransportProvider,
} from '../../src/agent/transport-provider.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import { resetAllSummarySyncHistories } from '../../src/context/summary-sync-history.js';
import { configureSharedContextRuntime } from '../../src/context/shared-context-runtime.js';
import { setMemoryDaemonEnabled } from '../../src/store/memory-daemon-switch.js';
import { setMemoryInjectionEnabled } from '../../src/context/memory-injection-toggle.js';
import { removeSession, upsertSession } from '../../src/store/session-store.js';

function makeDoc(id: string, name: string, summary: string, updatedAt = 1000) {
  return {
    id,
    name,
    folderId: 'cdf_skills',
    folderPath: 'Skills',
    summary,
    aiIndexMode: 'pin' as const,
    shared: false,
    ownerName: 'Owner',
    updatedAt,
  };
}

function makeIndex(
  docs: ReturnType<typeof makeDoc>[],
  opts: { visibility?: 'actor_private' | 'shared_common'; audienceDigest?: string } = {},
): CloudSkillDocIndexResponse {
  return {
    docs,
    foldedFolders: [],
    totalMatched: docs.length,
    truncated: false,
    visibility: opts.visibility ?? 'actor_private',
    audienceDigest: opts.audienceDigest ?? 'private:09ec1aea2cc268ee',
  };
}

describe('hasRevokedCloudSkillDocItemsForActiveAppend (pure helper)', () => {
  const docA = makeDoc('cdoc_a', 'a.md', 'Doc A v1');
  const docB = makeDoc('cdoc_b', 'b.md', 'Doc B v1');
  const docC = makeDoc('cdoc_c', 'c.md', 'Doc C v1');
  const zombieIds = Array.from({ length: 24 }, (_, i) => `d:cdoc_zombie_${i}`);

  it('never defers single-owner threads with hadNonEmpty=false even with 24 historical scope IDs', () => {
    expect(hasRevokedCloudSkillDocItemsForActiveAppend({
      sharedContextActive: false,
      prevThreadScope: { visibility: 'actor_private', audienceDigest: 'private:owner', itemIds: zombieIds },
      actorState: { fingerprint: 'fp-empty', hadNonEmpty: false },
      legacyDeliveredHadNonEmpty: false,
      freshFingerprint: 'fp-empty',
      nextIndex: makeIndex([]),
    })).toBe(false);
  });

  it('never defers single-owner threads when fingerprint is unchanged even without actorState.itemIds', () => {
    expect(hasRevokedCloudSkillDocItemsForActiveAppend({
      sharedContextActive: false,
      prevThreadScope: {
        visibility: 'actor_private',
        audienceDigest: 'private:owner',
        itemIds: collectCloudSkillDocScopeItemIds(makeIndex([docA, docB])),
      },
      actorState: { fingerprint: 'fp-a-v1', hadNonEmpty: true },
      legacyDeliveredHadNonEmpty: true,
      freshFingerprint: 'fp-a-v1',
      nextIndex: makeIndex([docA]),
    })).toBe(false);
  });

  it('checks only actorState.itemIds (not sticky thread union) on single-owner threads', () => {
    const activeA = collectCloudSkillDocScopeItemIds(makeIndex([docA]));
    const unionAB = collectCloudSkillDocScopeItemIds(makeIndex([docA, docB]));
    const base = {
      sharedContextActive: false,
      prevThreadScope: { visibility: 'actor_private' as const, audienceDigest: 'private:owner', itemIds: unionAB },
      actorState: { fingerprint: 'fp-a-v1', hadNonEmpty: true, itemIds: activeA },
      legacyDeliveredHadNonEmpty: true,
    };

    // Unpinned historical B must not trigger revocation on unchanged, summary-updated, or additive updates.
    expect(hasRevokedCloudSkillDocItemsForActiveAppend({ ...base, freshFingerprint: 'fp-a-v1', nextIndex: makeIndex([docA]) })).toBe(false);
    expect(hasRevokedCloudSkillDocItemsForActiveAppend({ ...base, freshFingerprint: 'fp-a-v2', nextIndex: makeIndex([makeDoc('cdoc_a', 'a.md', 'Doc A v2', 2000)]) })).toBe(false);
    expect(hasRevokedCloudSkillDocItemsForActiveAppend({ ...base, freshFingerprint: 'fp-a-c', nextIndex: makeIndex([docA, docC]) })).toBe(false);

    // Removing currently active A must still defer.
    expect(hasRevokedCloudSkillDocItemsForActiveAppend({ ...base, freshFingerprint: 'fp-empty', nextIndex: makeIndex([]) })).toBe(true);
    expect(hasRevokedCloudSkillDocItemsForActiveAppend({ ...base, freshFingerprint: 'fp-c', nextIndex: makeIndex([docC]) })).toBe(true);
  });

  it('preserves strict legacy fallback and shared-thread historical revocation checks', () => {
    const unionAB = collectCloudSkillDocScopeItemIds(makeIndex([docA, docB]));
    // Legacy record without actorState.itemIds and changed fingerprint still checks prevThreadScope.itemIds once.
    expect(hasRevokedCloudSkillDocItemsForActiveAppend({
      sharedContextActive: false,
      prevThreadScope: { visibility: 'actor_private', audienceDigest: 'private:owner', itemIds: unionAB },
      actorState: { fingerprint: 'fp-a-v1', hadNonEmpty: true },
      legacyDeliveredHadNonEmpty: true,
      freshFingerprint: 'fp-a-v2',
      nextIndex: makeIndex([docA]),
    })).toBe(true);

    // Shared thread always checks sticky historical union even if hadNonEmpty=false or fingerprint matches.
    expect(hasRevokedCloudSkillDocItemsForActiveAppend({
      sharedContextActive: true,
      prevThreadScope: { visibility: 'shared_common', audienceDigest: 'shared:ab', itemIds: unionAB },
      actorState: { fingerprint: 'fp-empty', hadNonEmpty: false, itemIds: [] },
      legacyDeliveredHadNonEmpty: false,
      freshFingerprint: 'fp-empty',
      nextIndex: makeIndex([], { visibility: 'shared_common', audienceDigest: 'shared:ab' }),
    })).toBe(true);
  });
});

describe('Cloud Skill Docs active-turn append with sticky threadScope history', () => {
  let server: http.Server;
  let baseUrl: string;
  let requestLog: string[] = [];
  let skillIndexStatus = 200;
  let skillIndexPayload: unknown = makeIndex([]);
  let tempDir: string;
  let fakeNow: number;
  let nowSpy: ReturnType<typeof vi.spyOn>;

  const createMockProvider = (prefix: string) => {
    const completes: Array<(sid: string, msg: AgentMessage) => void> = [];
    const histories = new Map<string, string[]>();
    const delegates: string[] = [];
    const releaseQueue: Array<() => void> = [];
    let holdNextTurn = false;
    let seq = 0;
    const provider: TransportProvider = {
      id: 'codex-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'shared',
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: true,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
        actorHistoryIsolation: false,
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
      },
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      createSession: vi.fn(async () => {
        seq += 1;
        const sid = `${prefix}-t-${seq}`;
        histories.set(sid, []);
        return sid;
      }),
      endSession: vi.fn(async () => {}),
      send: vi.fn(async (sid, payload) => {
        const text = typeof payload === 'string' ? payload : payload.assembledMessage;
        histories.set(sid, [...(histories.get(sid) ?? []), text]);
        const complete = () => {
          const msg: AgentMessage = {
            id: `${prefix}-msg-${Date.now()}-${Math.random()}`,
            sessionId: sid,
            kind: 'text',
            role: 'assistant',
            content: 'ok',
            timestamp: fakeNow,
            status: 'complete',
          };
          for (const cb of completes) cb(sid, msg);
        };
        if (holdNextTurn) {
          holdNextTurn = false;
          void new Promise<void>((res) => releaseQueue.push(res)).then(complete);
        } else {
          setTimeout(complete, 0);
        }
      }),
      notifyActiveDelegation: vi.fn(async (_sid, notif) => {
        delegates.push(notif.text);
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      }),
      cancel: vi.fn(async () => {}),
      onDelta: (_cb: (sid: string, d: MessageDelta) => void) => () => {},
      onComplete: (cb) => {
        completes.push(cb);
        return () => {};
      },
      onError: (_cb: (sid: string, err: ProviderError) => void) => () => {},
      onToolCall: (_cb: (sid: string, ev: ToolCallEvent) => void) => () => {},
      onStatus: (_cb: (sid: string, st: ProviderStatusUpdate) => void) => () => {},
      onUsage: (_cb: (sid: string, u: ProviderUsageUpdate) => void) => () => {},
      isConnected: () => true,
      getSessionStatus: () => 'idle',
      getSessionHistory: async () => [],
      listSessions: async () => [],
    };
    return {
      provider,
      histories,
      delegates,
      holdNext: () => { holdNextTurn = true; },
      releaseAll: () => {
        while (releaseQueue.length > 0) releaseQueue.shift()?.();
      },
      getSeq: () => seq,
    };
  };

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'cloud-skill-append-'));
    fakeNow = 1_700_000_000_000;
    nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    __clearCloudSkillDocsIndexCacheForTests();
    __clearOriginUrlCacheForTests();
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    requestLog = [];
    skillIndexStatus = 200;
    skillIndexPayload = makeIndex([]);

    server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      requestLog.push(`${req.method ?? 'GET'} ${url}`);
      if (url === '/api/cloud-docs/skill-index') {
        res.writeHead(skillIndexStatus, { 'Content-Type': 'application/json' });
        res.end(skillIndexPayload === null ? JSON.stringify({ error: 'boom' }) : JSON.stringify(skillIndexPayload));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-append-1', token: 'tok-owner-append' });
    setMemoryInjectionEnabled(false);
    setMemoryDaemonEnabled(false);
  });

  afterEach(async () => {
    nowSpy.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
    __clearCloudSkillDocsIndexCacheForTests();
  });

  it('admits active-turn appends after unpin-to-empty on both epoch invalidation and 30m TTL expiry while preserving sticky scope', async () => {
    const sess = 'deck_test_cloud_append_empty';
    const docA = makeDoc('cdoc_a', 'a.md', 'DOC_A_CONTENT', 100);
    const docB = makeDoc('cdoc_b', 'b.md', 'DOC_B_CONTENT', 100);
    const mock = createMockProvider('emp');
    let lastPersisted: {
      hadNonEmpty?: boolean;
      actorStates?: Record<string, CloudSkillDocsActorDeliveryState>;
      threadScope?: { visibility?: string; audienceDigest?: string; itemIds: string[] };
    } | null = null;
    upsertSession({
      name: sess, projectName: 'proj', projectDir: tempDir, agentType: 'codex-sdk', runtimeType: 'transport',
      role: 'brain', state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1,
    });
    try {
      const rt = new TransportSessionRuntime(mock.provider, sess);
      rt.onCloudSkillDocsStartupDelivered = (meta) => { lastPersisted = meta; };
      await rt.initialize({ sessionName: sess, cwd: tempDir, serverId: 'srv-append-1', fresh: true });

      // Turn 1 delivers [A, B].
      skillIndexPayload = makeIndex([docA, docB]);
      mock.holdNext();
      rt.send('Turn 1', 'emp-m1');
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(mock.histories.get('emp-t-1')?.join('\n')).toContain('DOC_A_CONTENT');
      expect(lastPersisted?.threadScope?.itemIds.length).toBeGreaterThanOrEqual(4);

      // First-time mid-turn revocation of active [A, B] -> [] MUST still defer once.
      invalidateCloudSkillDocsIndexCache('srv-append-1');
      skillIndexPayload = makeIndex([]);
      rt.send('Revoked append', 'emp-revoked');
      expect(await rt.appendPendingMessagesToActiveTurn(['emp-revoked'], 'cmd-revoked')).toEqual({ status: 'deferred' });
      expect(mock.delegates).toHaveLength(0);
      mock.releaseAll();

      // Turn 2 delivers the empty replacement notice and records hadNonEmpty=false, itemIds=[].
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(lastPersisted?.hadNonEmpty).toBe(false);
      expect(lastPersisted?.threadScope?.itemIds.length).toBeGreaterThanOrEqual(4);
      const actorStateAfterEmpty = Object.values(lastPersisted?.actorStates ?? {})[0];
      expect(actorStateAfterEmpty?.hadNonEmpty).toBe(false);
      expect(actorStateAfterEmpty?.itemIds).toEqual([]);

      // Turn 3 active turn: epoch bump with still-empty catalog must admit immediately and cache.
      mock.holdNext();
      rt.send('Turn 3', 'emp-m3');
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });

      invalidateCloudSkillDocsIndexCache('srv-append-1');
      requestLog = [];
      rt.send('Append after epoch bump', 'emp-a1');
      expect(await rt.appendPendingMessagesToActiveTurn(['emp-a1'], 'cmd-a1')).toMatchObject({ status: 'delivered' });
      expect(mock.delegates).toHaveLength(1);
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

      // Second append hits refreshed epoch cache with 0 extra HTTP GETs.
      requestLog = [];
      rt.send('Append cached', 'emp-a2', undefined, undefined, { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND });
      await vi.waitFor(() => expect(mock.delegates).toHaveLength(2), { timeout: 5_000 });
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(0);

      // 30m TTL expiry with still-empty catalog also admits immediately.
      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      requestLog = [];
      rt.send('Append after TTL', 'emp-a3');
      expect(await rt.appendPendingMessagesToActiveTurn(['emp-a3'], 'cmd-a3')).toMatchObject({ status: 'delivered' });
      expect(mock.delegates).toHaveLength(3);
      expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

      // Server 500 still fails closed as deferred.
      invalidateCloudSkillDocsIndexCache('srv-append-1');
      skillIndexStatus = 500;
      skillIndexPayload = null;
      rt.send('Append on 500', 'emp-500');
      expect(await rt.appendPendingMessagesToActiveTurn(['emp-500'], 'cmd-500')).toEqual({ status: 'deferred' });
      expect(mock.delegates).toHaveLength(3);
      expect(mock.getSeq()).toBe(1);

      mock.releaseAll();
      await rt.kill();
    } finally {
      mock.releaseAll();
      removeSession(sess);
    }
  });

  it('admits active-turn appends after partial unpin [A, B] -> [A] across epoch bump, TTL, summary update, and additive doc C', async () => {
    const sess = 'deck_test_cloud_append_partial';
    const docA1 = makeDoc('cdoc_a', 'a.md', 'DOC_A_V1', 100);
    const docA2 = makeDoc('cdoc_a', 'a.md', 'DOC_A_V2', 200);
    const docB = makeDoc('cdoc_b', 'b.md', 'DOC_B_V1', 100);
    const docC = makeDoc('cdoc_c', 'c.md', 'DOC_C_V1', 300);
    const mock = createMockProvider('prt');
    let lastPersisted: {
      actorStates?: Record<string, CloudSkillDocsActorDeliveryState>;
      threadScope?: { itemIds: string[] };
    } | null = null;
    upsertSession({
      name: sess, projectName: 'proj', projectDir: tempDir, agentType: 'codex-sdk', runtimeType: 'transport',
      role: 'brain', state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1,
    });
    try {
      const rt = new TransportSessionRuntime(mock.provider, sess);
      rt.onCloudSkillDocsStartupDelivered = (meta) => { lastPersisted = meta; };
      await rt.initialize({ sessionName: sess, cwd: tempDir, serverId: 'srv-append-1', fresh: true });

      // Turn 1 delivers [A, B].
      skillIndexPayload = makeIndex([docA1, docB]);
      rt.send('Turn 1', 'prt-m1');
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      // Unpin B -> Turn 2 delivers [A] (sticky threadScope retains B, actorState.itemIds only has A).
      invalidateCloudSkillDocsIndexCache('srv-append-1');
      skillIndexPayload = makeIndex([docA1]);
      rt.send('Turn 2', 'prt-m2');
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const activeIds = Object.values(lastPersisted?.actorStates ?? {})[0]?.itemIds ?? [];
      expect(activeIds).toContain('d:cdoc_a');
      expect(activeIds).not.toContain('d:cdoc_b');
      expect(lastPersisted?.threadScope?.itemIds).toContain('d:cdoc_b');

      // Turn 3 active turn: epoch bump (unchanged [A]), TTL expiry, summary A V1->V2, and additive [A, C] all admit immediately.
      mock.holdNext();
      rt.send('Turn 3', 'prt-m3');
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });

      invalidateCloudSkillDocsIndexCache('srv-append-1');
      rt.send('Append epoch', 'prt-a1');
      expect(await rt.appendPendingMessagesToActiveTurn(['prt-a1'], 'cmd-prt-a1')).toMatchObject({ status: 'delivered' });

      fakeNow += CLOUD_SKILL_DOCS_CACHE_TTL_MS + 1_000;
      rt.send('Append TTL', 'prt-a2');
      expect(await rt.appendPendingMessagesToActiveTurn(['prt-a2'], 'cmd-prt-a2')).toMatchObject({ status: 'delivered' });

      invalidateCloudSkillDocsIndexCache('srv-append-1');
      skillIndexPayload = makeIndex([docA2]);
      rt.send('Append summary v2', 'prt-a3');
      expect(await rt.appendPendingMessagesToActiveTurn(['prt-a3'], 'cmd-prt-a3')).toMatchObject({ status: 'delivered' });
      expect(Object.values(lastPersisted?.actorStates ?? {})[0]?.needsReplacement).toBe(true);

      invalidateCloudSkillDocsIndexCache('srv-append-1');
      skillIndexPayload = makeIndex([docA2, docC]);
      rt.send('Append add C', 'prt-a4');
      expect(await rt.appendPendingMessagesToActiveTurn(['prt-a4'], 'cmd-prt-a4')).toMatchObject({ status: 'delivered' });
      expect(mock.delegates).toHaveLength(4);
      // Undelivered doc C must NOT be recorded into actorState.itemIds before next idle delivery.
      expect(Object.values(lastPersisted?.actorStates ?? {})[0]?.itemIds).not.toContain('d:cdoc_c');

      mock.releaseAll();
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      rt.send('Turn 4 delivers A V2 + C', 'prt-m4');
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      expect(mock.histories.get('prt-t-1')?.join('\n')).toContain('DOC_C_V1');
      expect(Object.values(lastPersisted?.actorStates ?? {})[0]?.itemIds).toContain('d:cdoc_c');

      await rt.kill();
    } finally {
      mock.releaseAll();
      removeSession(sess);
    }
  });

  it('self-heals legacy poisoned persisted sessions (no itemIds, hadNonEmpty=false, 24 zombie scope IDs) and legacy fallback without rotation', async () => {
    const sess = 'deck_test_cloud_append_legacy';
    const zombieIds = Array.from({ length: 24 }, (_, i) => `d:cdoc_zombie_${i}`);
    const mock = createMockProvider('leg');
    let lastPersisted: {
      actorStates?: Record<string, CloudSkillDocsActorDeliveryState>;
    } | null = null;
    upsertSession({
      name: sess, projectName: 'proj', projectDir: tempDir, agentType: 'codex-sdk', runtimeType: 'transport',
      role: 'brain', state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1,
    });
    try {
      const rt = new TransportSessionRuntime(mock.provider, sess);
      rt.onCloudSkillDocsStartupDelivered = (meta) => { lastPersisted = meta; };
      await rt.initialize({
        sessionName: sess,
        cwd: tempDir,
        serverId: 'srv-append-1',
        resumeId: 'leg-resumed-1',
        cloudSkillDocsAlreadyDelivered: true,
        cloudSkillDocsDeliveredHadNonEmpty: false,
        cloudSkillDocsPrivateInThread: true,
        cloudSkillDocsDeliveredEpoch: 'stale-epoch-old',
        cloudSkillDocsLastVerifiedAt: fakeNow - CLOUD_SKILL_DOCS_CACHE_TTL_MS - 10_000,
        cloudSkillDocsThreadScope: {
          visibility: 'actor_private',
          audienceDigest: 'private:09ec1aea2cc268ee',
          itemIds: zombieIds,
        },
        cloudSkillDocsActorStates: {
          [`owner:owner:srv-append-1:${sess}`]: {
            fingerprint: 'stale-fp-does-not-matter-when-empty',
            epoch: 'stale-epoch-old',
            lastVerifiedAt: fakeNow - CLOUD_SKILL_DOCS_CACHE_TTL_MS - 10_000,
            hadNonEmpty: false,
          },
        },
      });

      skillIndexPayload = makeIndex([]);
      mock.holdNext();
      rt.send('Active turn on poisoned legacy session', 'leg-m1');
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      rt.send('Mid-turn append', 'leg-a1');
      expect(await rt.appendPendingMessagesToActiveTurn(['leg-a1'], 'cmd-leg-a1')).toMatchObject({ status: 'delivered' });
      expect(mock.delegates).toHaveLength(1);
      expect(Object.values(lastPersisted?.actorStates ?? {})[0]?.itemIds).toEqual([]);
      expect(mock.provider.endSession).not.toHaveBeenCalled();

      // Newly pinned doc D on empty-delivered state admits append, keeps itemIds=[], and marks needsReplacement=true.
      invalidateCloudSkillDocsIndexCache('srv-append-1');
      skillIndexPayload = makeIndex([makeDoc('cdoc_d', 'd.md', 'DOC_D_CONTENT', 500)]);
      rt.send('Mid-turn append with new doc D', 'leg-a2');
      expect(await rt.appendPendingMessagesToActiveTurn(['leg-a2'], 'cmd-leg-a2')).toMatchObject({ status: 'delivered' });
      expect(Object.values(lastPersisted?.actorStates ?? {})[0]?.itemIds).toEqual([]);
      expect(Object.values(lastPersisted?.actorStates ?? {})[0]?.needsReplacement).toBe(true);

      mock.releaseAll();
      await rt.kill();

      // Legacy fallback (no actorStates map at all, hadNonEmpty=false) also self-heals and promotes into actorStates.
      const sess2 = 'deck_test_cloud_append_legacy_fb';
      const mock2 = createMockProvider('fb');
      let lastPersisted2: { actorStates?: Record<string, CloudSkillDocsActorDeliveryState> } | null = null;
      upsertSession({
        name: sess2, projectName: 'proj', projectDir: tempDir, agentType: 'codex-sdk', runtimeType: 'transport',
        role: 'brain', state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1,
      });
      try {
        const rt2 = new TransportSessionRuntime(mock2.provider, sess2);
        rt2.onCloudSkillDocsStartupDelivered = (meta) => { lastPersisted2 = meta; };
        await rt2.initialize({
          sessionName: sess2,
          cwd: tempDir,
          serverId: 'srv-append-1',
          resumeId: 'fb-resumed-1',
          cloudSkillDocsAlreadyDelivered: true,
          cloudSkillDocsDeliveredHadNonEmpty: false,
          cloudSkillDocsPrivateInThread: true,
          cloudSkillDocsDeliveredEpoch: 'old-ep',
          cloudSkillDocsLastVerifiedAt: fakeNow - CLOUD_SKILL_DOCS_CACHE_TTL_MS - 10_000,
          cloudSkillDocsThreadScope: {
            visibility: 'actor_private',
            audienceDigest: 'private:09ec1aea2cc268ee',
            itemIds: zombieIds,
          },
        });
        skillIndexPayload = makeIndex([]);
        mock2.holdNext();
        rt2.send('Active turn on legacy fallback', 'fb-m1');
        await vi.waitFor(() => expect(mock2.provider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
        rt2.send('Mid-turn append', 'fb-a1');
        expect(await rt2.appendPendingMessagesToActiveTurn(['fb-a1'], 'cmd-fb-a1')).toMatchObject({ status: 'delivered' });
        expect(Object.values(lastPersisted2?.actorStates ?? {})[0]?.itemIds).toEqual([]);
        mock2.releaseAll();
        await rt2.kill();
      } finally {
        mock2.releaseAll();
        removeSession(sess2);
      }
    } finally {
      mock.releaseAll();
      removeSession(sess);
    }
  });

  it('keeps shared_common historical revocation, audienceDigest rotation, and owner-to-participant transition fail-closed', async () => {
    const sess = 'deck_test_cloud_append_shared_guard';
    const docA = makeDoc('cdoc_a', 'a.md', 'SHARED_DOC_A', 100);
    const mock = createMockProvider('shd');
    upsertSession({
      name: sess, projectName: 'proj', projectDir: tempDir, agentType: 'codex-sdk', runtimeType: 'transport',
      role: 'brain', state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1,
    });
    try {
      const rt = new TransportSessionRuntime(mock.provider, sess);
      await rt.initialize({
        sessionName: sess,
        cwd: tempDir,
        serverId: 'srv-append-1',
        resumeId: 'shd-resumed-1',
        cloudSkillDocsAlreadyDelivered: true,
        cloudSkillDocsDeliveredHadNonEmpty: false,
        cloudSkillDocsSharedHistory: true,
        cloudSkillDocsDeliveredEpoch: 'old-ep',
        cloudSkillDocsLastVerifiedAt: fakeNow - CLOUD_SKILL_DOCS_CACHE_TTL_MS - 10_000,
        cloudSkillDocsThreadScope: {
          visibility: 'shared_common',
          audienceDigest: 'shared:ab',
          itemIds: collectCloudSkillDocScopeItemIds(makeIndex([docA], { visibility: 'shared_common', audienceDigest: 'shared:ab' })),
        },
        cloudSkillDocsActorStates: {
          [`owner:owner:srv-append-1:${sess}`]: {
            fingerprint: 'fp-empty',
            epoch: 'old-ep',
            lastVerifiedAt: fakeNow - CLOUD_SKILL_DOCS_CACHE_TTL_MS - 10_000,
            hadNonEmpty: false,
            itemIds: [],
          },
        },
      });
      skillIndexPayload = makeIndex([docA], { visibility: 'shared_common', audienceDigest: 'shared:ab' });
      mock.holdNext();
      rt.send('Shared active turn', 'shd-m1');
      await vi.waitFor(() => expect(mock.provider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      // Revoke historical docA mid-turn on shared_common thread -> MUST defer.
      invalidateCloudSkillDocsIndexCache('srv-append-1');
      skillIndexPayload = makeIndex([], { visibility: 'shared_common', audienceDigest: 'shared:ab' });
      rt.send('Append on shared missing historical doc', 'shd-a1');
      expect(await rt.appendPendingMessagesToActiveTurn(['shd-a1'], 'cmd-shd-a1')).toEqual({ status: 'deferred' });
      expect(mock.delegates).toHaveLength(0);

      // Audience digest change mid-turn on shared_common thread -> MUST also defer.
      invalidateCloudSkillDocsIndexCache('srv-append-1');
      skillIndexPayload = makeIndex([docA], { visibility: 'shared_common', audienceDigest: 'shared:ac' });
      rt.send('Append on audienceDigest change', 'shd-a2');
      expect(await rt.appendPendingMessagesToActiveTurn(['shd-a2'], 'cmd-shd-a2')).toEqual({ status: 'deferred' });
      expect(mock.delegates).toHaveLength(0);
      mock.releaseAll();

      await rt.kill();

      const sessPriv = 'deck_test_cloud_append_priv_to_part';
      const mockPriv = createMockProvider('pp');
      upsertSession({
        name: sessPriv, projectName: 'proj', projectDir: tempDir, agentType: 'codex-sdk', runtimeType: 'transport',
        role: 'brain', state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1,
      });
      try {
        const rtPriv = new TransportSessionRuntime(mockPriv.provider, sessPriv);
        await rtPriv.initialize({
          sessionName: sessPriv,
          cwd: tempDir,
          serverId: 'srv-append-1',
          resumeId: 'pp-resumed-1',
          cloudSkillDocsAlreadyDelivered: true,
          cloudSkillDocsDeliveredHadNonEmpty: false,
          cloudSkillDocsPrivateInThread: true,
          cloudSkillDocsDeliveredEpoch: 'ep-1',
          cloudSkillDocsLastVerifiedAt: fakeNow,
          cloudSkillDocsThreadScope: {
            visibility: 'actor_private',
            audienceDigest: 'private:09ec1aea2cc268ee',
            itemIds: collectCloudSkillDocScopeItemIds(makeIndex([docA])),
          },
        });
        skillIndexPayload = makeIndex([docA]);
        mockPriv.holdNext();
        rtPriv.send('Owner turn on private-history thread', 'pp-owner-1');
        await vi.waitFor(() => expect(mockPriv.provider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });

        // Participant message arriving into private-history thread MUST still defer (not append).
        rtPriv.send('Participant msg', 'pp-part-1', undefined, undefined, {
          sharedActor: {
            actorUserId: 'bob',
            effectiveActorRole: 'participant',
            origin: 'share',
            actionId: 'act-bob',
            authorizedAt: fakeNow,
            queuedAt: fakeNow,
            primaryShareId: 'sh-1',
            snapshot: {
              effectiveRole: 'participant',
              coveringShareIds: ['sh-1'],
              primaryShareId: 'sh-1',
              historyCutoffAt: 0,
              authorizedAt: fakeNow,
              nextCoverageRecheckAt: null,
              target: { kind: 'main', serverId: 'srv-append-1', sessionName: sessPriv },
            },
          },
        });
        expect(await rtPriv.appendPendingMessagesToActiveTurn(['pp-part-1'], 'cmd-pp-part-1')).toEqual({ status: 'deferred' });
        expect(mockPriv.delegates).toHaveLength(0);
        mockPriv.releaseAll();
        await rtPriv.kill();
      } finally {
        mockPriv.releaseAll();
        removeSession(sessPriv);
      }
    } finally {
      mock.releaseAll();
      removeSession(sess);
    }
  });
});
