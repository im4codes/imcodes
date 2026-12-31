import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { MessageDelta } from '../../shared/agent-message.js';
import type {
  ProviderCapabilities,
  ProviderSessionInfo,
  RemoteSessionInfo,
  RemoteSessionListOptions,
  SessionConfig,
  TransportProvider,
} from '../../src/agent/transport-provider.js';
import { AGY_NATIVE_SESSION_STATE, AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import { DAEMON_USER_NOTICE_CODE } from '../../shared/daemon-user-notices.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { SUPERVISION_MODE, normalizeSessionSupervisionSnapshot } from '../../shared/supervision-config.js';
import type { ContextNamespace } from '../../shared/context-types.js';

const mocks = vi.hoisted(() => ({
  emits: [] as Array<{ session: string; type: string; payload: Record<string, unknown> }>,
  listSessionsCalls: 0,
  listSessionsResult: [] as RemoteSessionInfo[],
  listSessionsError: undefined as Error | undefined,
  createSessionCalls: [] as Array<{ sessionKey: string; fresh?: boolean; resumeId?: string; prompt?: string }>,
  createSessionFails: false,
  sentPayloads: [] as Array<{ sessionId: string; payload: string; extra?: Record<string, unknown> }>,
  timelineMessagesBySession: new Map<string, Array<{ role: 'user' | 'assistant'; text: string; ts: number }>>(),
  warns: [] as Array<{ msg: string; obj: Record<string, unknown> }>,
  deltaCbs: [] as Array<(sessionId: string, delta: MessageDelta) => void>,
  completeCbs: [] as Array<(sessionId: string) => void>,
  errorCbs: [] as Array<(sessionId: string, err: unknown) => void>,
  sessionInfoCbs: [] as Array<(sessionId: string, info: ProviderSessionInfo) => void>,
  nextResumeSeq: 0,
  autoEmitResumeId: true,
  listSessionsGate: undefined as (() => Promise<void>) | undefined,
  createSessionGate: undefined as (() => Promise<void>) | undefined,
  readTimelineGate: undefined as (() => Promise<void>) | undefined,
  expandSkillsGate: undefined as (() => Promise<void>) | undefined,
  handoffPackPromises: [] as Array<Promise<import('../../shared/cross-vendor-handoff.js').CrossVendorHandoffPack | undefined>>,
}));

vi.mock('../../src/agent/runtime-context-bootstrap.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/runtime-context-bootstrap.js')>();
  return {
    ...actual,
    resolveTransportContextBootstrap: async () => ({ namespace: undefined, diagnostics: [] }),
    buildTransportStartupMemory: async () => undefined,
  };
});

vi.mock('../../src/daemon/session-resource-service.js', () => ({
  registerTmuxSessionResource: async () => undefined,
  releaseSessionChildResources: async () => ({ released: 0, failed: 0 }),
  releaseSessionResources: async () => ({ released: 0, failed: 0 }),
  initializeSessionResourceLifecycle: async () => ({ released: 0, preserved: 0, failed: 0 }),
  resourceOwnerEnv: () => ({}),
}));

vi.mock('../../src/util/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/logger.js')>();
  return {
    ...actual,
    default: {
      ...actual.default,
      info: vi.fn(),
      debug: vi.fn(),
      error: vi.fn((obj: Record<string, unknown>, msg?: string) => {
        mocks.warns.push({ obj: obj ?? {}, msg: `ERROR:${String(msg ?? '')}` });
      }),
      warn: vi.fn((obj: Record<string, unknown>, msg?: string) => {
        mocks.warns.push({ obj: obj ?? {}, msg: String(msg ?? '') });
      }),
    },
  };
});

class StubAgyProvider implements TransportProvider {
  readonly id = AGY_SDK_PROVIDER_ID;
  readonly connectionMode = 'persistent' as const;
  readonly sessionOwnership = 'provider' as const;
  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    multiTurn: false,
    reasoning: false,
    supportedModels: ['gemini-4-hydrogen-high', 'gemini-3.8-flash-high'],
    sessionRestore: true,
    attachments: false,
    supportsSessionList: true,
  } as ProviderCapabilities;
  private sessions = new Map<string, SessionConfig>();

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  canListSessions(): boolean { return true; }

  async listSessions(_options?: RemoteSessionListOptions): Promise<RemoteSessionInfo[]> {
    mocks.listSessionsCalls += 1;
    if (mocks.listSessionsGate) await mocks.listSessionsGate();
    if (mocks.listSessionsError) throw mocks.listSessionsError;
    return mocks.listSessionsResult;
  }

  async createSession(config: SessionConfig): Promise<string> {
    if (mocks.createSessionGate) await mocks.createSessionGate();
    mocks.createSessionCalls.push({
      sessionKey: config.sessionKey,
      fresh: config.fresh,
      resumeId: config.resumeId,
    });
    if (mocks.createSessionFails) {
      throw Object.assign(new Error('stub agy createSession unavailable'), { recoverable: true });
    }
    this.sessions.set(config.sessionKey, config);
    return config.sessionKey;
  }

  async send(sessionId: string, payload: string | { assembledMessage?: string; text?: string; [k: string]: unknown }, extra?: Record<string, unknown>): Promise<void> {
    const config = this.sessions.get(sessionId);
    if (config && !config.resumeId && config.beforeNativeSessionStart) {
      const barrier = config.beforeNativeSessionStart;
      config.beforeNativeSessionStart = undefined;
      await barrier();
      if (mocks.autoEmitResumeId) {
        mocks.nextResumeSeq += 1;
        const resumeId = `agy-native-${mocks.nextResumeSeq}`;
        config.resumeId = resumeId;
        for (const cb of mocks.sessionInfoCbs) cb(sessionId, { resumeId });
      }
    }
    const rendered = typeof payload === 'string'
      ? payload
      : (typeof payload.assembledMessage === 'string' ? payload.assembledMessage : JSON.stringify(payload));
    mocks.sentPayloads.push({ sessionId, payload: rendered, extra });
    const msgId = `msg-${mocks.sentPayloads.length}`;
    queueMicrotask(() => {
      for (const cb of mocks.deltaCbs) cb(sessionId, { messageId: msgId, type: 'text', delta: `ack:${rendered}`, role: 'assistant' });
      for (const cb of mocks.completeCbs) {
        cb(sessionId, {
          id: msgId,
          sessionId,
          role: 'assistant',
          kind: 'text',
          content: `ack:${rendered}`,
          timestamp: Date.now(),
        });
      }
    });
  }

  async endSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  onDelta(cb: (sessionId: string, delta: MessageDelta) => void): () => void {
    mocks.deltaCbs.push(cb);
    return () => { const idx = mocks.deltaCbs.indexOf(cb); if (idx >= 0) mocks.deltaCbs.splice(idx, 1); };
  }
  onComplete(cb: (sessionId: string) => void): () => void {
    mocks.completeCbs.push(cb);
    return () => { const idx = mocks.completeCbs.indexOf(cb); if (idx >= 0) mocks.completeCbs.splice(idx, 1); };
  }
  onError(cb: (sessionId: string, err: unknown) => void): () => void {
    mocks.errorCbs.push(cb);
    return () => { const idx = mocks.errorCbs.indexOf(cb); if (idx >= 0) mocks.errorCbs.splice(idx, 1); };
  }
  onSessionInfo(cb: (sessionId: string, info: ProviderSessionInfo) => void): () => void {
    mocks.sessionInfoCbs.push(cb);
    return () => { const idx = mocks.sessionInfoCbs.indexOf(cb); if (idx >= 0) mocks.sessionInfoCbs.splice(idx, 1); };
  }
}

const stubProvider = new StubAgyProvider();

vi.mock('../../src/agent/provider-registry.js', () => ({
  ensureProviderConnected: async () => stubProvider,
  getProvider: () => stubProvider,
  connectProvider: async () => stubProvider,
  disconnectAll: async () => undefined,
}));

vi.mock('../../src/daemon/session-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/session-history.js')>();
  return {
    ...actual,
    readSessionTextMessages: vi.fn(async (sessionName: string) => {
      if (mocks.readTimelineGate) await mocks.readTimelineGate();
      return mocks.timelineMessagesBySession.get(sessionName) ?? [];
    }),
  };
});

vi.mock('../../src/daemon/agent-skills.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/agent-skills.js')>();
  return {
    ...actual,
    expandAgentSkillReferences: async (...args: Parameters<typeof actual.expandAgentSkillReferences>) => {
      if (mocks.expandSkillsGate) await mocks.expandSkillsGate();
      return actual.expandAgentSkillReferences(...args);
    },
  };
});
vi.mock('../../src/daemon/cross-vendor-handoff.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/cross-vendor-handoff.js')>();
  return {
    ...actual,
    resolveCrossVendorHandoffPack: (
      build: Parameters<typeof actual.resolveCrossVendorHandoffPack>[0],
      timeoutMs: number,
    ) => {
      const promise = actual.resolveCrossVendorHandoffPack(build, timeoutMs);
      mocks.handoffPackPromises.push(promise);
      return promise;
    },
  };
});

import * as store from '../../src/store/session-store.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import {
  ensureTransportRuntimeAvailable,
  ensureTransportRuntimeForPendingResend,
  getTransportRuntime,
  hasOwnedPendingTransportInput,
  relaunchSessionWithSettings,
  restoreTransportSessions,
  stopTransportRuntimeSession,
} from '../../src/agent/session-manager.js';
import { getContextStoreClient } from '../../src/store/context-store-worker-client.js';
import { classifyQueueSweepCandidate } from '../../src/daemon/transport-queue-store.js';
import { resetTransportRestoreBackoffForTests } from '../../src/agent/transport-restore-backoff.js';
import { clearAllResend, enqueueResend, getResendCount } from '../../src/daemon/transport-resend-queue.js';
import { getTransportQueueStore, resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { handleWebCommand, waitForPendingSessionRelaunchForTests } from '../../src/daemon/command-handler.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import { getTaskPairStore, setTaskPairStoreForTests, TaskPairStore } from '../../src/daemon/task-pairs/store.js';
import { listTaskPairCandidates } from '../../src/daemon/task-pairs/pool.js';
import { setTaskPairDeliveryDepsForTests } from '../../src/daemon/task-pairs/delivery.js';
import { buildSessionList } from '../../src/daemon/session-list.js';
import { buildSubSessionSyncPayload } from '../../src/daemon/subsession-sync.js';
import { putTaskPairFixture } from '../helpers/task-pair-fixture.js';
import { drainSessionTestPersistence } from '../helpers/session-test-persistence.js';
import { markDaemonProcess, resetProcessRoleForTests } from '../../src/daemon/process-role.js';
import { CROSS_VENDOR_HANDOFF_DEFAULTS } from '../../shared/cross-vendor-handoff.js';
import { countTokensAsync } from '../../src/context/tokenizer.js';

const PROJECT = 'clawd';
const BRAIN = 'deck_clawd_brain';
const AG5 = 'deck_sub_4v5m1t28';

const caller = {
  userId: 'u-test',
  namespace: { scope: 'user_private', userId: 'u-test', projectId: PROJECT } as ContextNamespace,
  sessionName: BRAIN,
  projectName: PROJECT,
  projectRoot: '/tmp/clawd',
  serverId: 'srv-test',
  transport: 'in_process' as const,
};

let home: string;
let unsubTimeline: (() => void) | undefined;

const WAIT_FOR_TIMEOUT_MS = Math.max(5_000, CROSS_VENDOR_HANDOFF_DEFAULTS.timeoutMs + 2_000);

async function waitForCondition<T>(assertion: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(assertion, { timeout: WAIT_FOR_TIMEOUT_MS });
}

async function waitForHandoffComplete(sessionName: string): Promise<void> {
  await waitForCondition(() => {
    expect(getTransportRuntime(sessionName)?.providerSessionId).toBeTruthy();
    expect(
      mocks.emits.some(
        (e) =>
          e.session === sessionName
          && e.type === 'assistant.text'
          && e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED,
      ),
    ).toBe(true);
  });
  await waitForPendingSessionRelaunchForTests(sessionName);
}

function makeServerLink() {
  return { send: vi.fn(), isConnected: () => true } as any;
}

describe('AGY unrecoverable legacy session: pair reassign, send auto-handoff, and 5s restore backoff', () => {
  let previousEngine: string | undefined;

  beforeAll(async () => {
    await countTokensAsync('warmup');
  });

  beforeEach(async () => {
    markDaemonProcess();
    previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    home = mkdtempSync(path.join(tmpdir(), 'imcodes-agy-bug-'));
    mkdirSync(path.join(home, '.imcodes'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('IMCODES_HOME', path.join(home, '.imcodes'));
    resetTransportQueueStoreForTests();
    store.resetSessionStoreAuthorityForTests();
    await store.loadStore({ probe: false });
    clearAllResend();
    resetTransportRestoreBackoffForTests();
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    mocks.emits.length = 0;
    mocks.warns.length = 0;
    mocks.listSessionsCalls = 0;
    mocks.listSessionsResult = [];
    mocks.listSessionsError = undefined;
    mocks.createSessionCalls.length = 0;
    mocks.createSessionFails = false;
    mocks.sentPayloads.length = 0;
    mocks.timelineMessagesBySession.clear();
    mocks.autoEmitResumeId = true;
    mocks.listSessionsGate = undefined;
    mocks.createSessionGate = undefined;
    mocks.readTimelineGate = undefined;
    mocks.handoffPackPromises.length = 0;
    vi.restoreAllMocks();
    unsubTimeline = timelineEmitter.on((event) => {
      mocks.emits.push({ session: event.sessionId, type: event.type, payload: event.payload as Record<string, unknown> });
    });
  });

  afterEach(async () => {
    unsubTimeline?.();
    for (const s of store.listSessions()) {
      await stopTransportRuntimeSession(s.name).catch(() => {});
    }
    vi.useRealTimers();
    await store.flushStore().catch(() => {});
    await drainSessionTestPersistence();
    setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairStoreForTests(undefined);
    clearAllResend();
    resetTransportRestoreBackoffForTests();
    resetTransportQueueStoreForTests();
    store.resetSessionStoreAuthorityForTests();
    resetProcessRoleForTests();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
    else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
  });

  function seedLegacyAg5(over: Record<string, unknown> = {}): store.SessionRecord {
    const rec: store.SessionRecord = {
      name: AG5,
      projectName: PROJECT,
      role: 'w1',
      agentType: AGY_SDK_PROVIDER_ID,
      providerId: AGY_SDK_PROVIDER_ID,
      providerSessionId: 'legacy-route-ag5',
      projectDir: home,
      state: 'idle',
      label: 'Ag5',
      parentSession: BRAIN,
      requestedModel: 'gemini-4-hydrogen-high',
      activeModel: 'gemini-4-hydrogen-high',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1000,
      updatedAt: 1000,
      runtimeType: 'transport',
      sessionInstanceId: randomUUID(),
      runtimeEpoch: randomUUID(),
      ...over,
    };
    store.upsertSession(rec);
    return store.getSession(rec.name) ?? rec;
  }

  function seedBrainWithAgyPool(): void {
    const agyCfg = {
      capabilityId: 'supervision-exec-v1:transport:agy-sdk:google:gemini-4-hydrogen-high',
      agentType: AGY_SDK_PROVIDER_ID,
      runtimeType: 'transport' as const,
      providerFamily: 'google',
      model: 'gemini-4-hydrogen-high',
      role: 'executor' as const,
    };
    const codexCfg = {
      capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-6.2-sol',
      agentType: 'codex-sdk',
      runtimeType: 'transport' as const,
      providerFamily: 'openai',
      model: 'gpt-6.2-sol',
      role: 'auditor' as const,
    };
    const snapshot = normalizeSessionSupervisionSnapshot({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: { configs: [agyCfg, codexCfg], controls: { leaseMs: 1_800_000, maxSpawned: 2, changeBudget: 200, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
        economyTaskPool: { configs: [], controls: { leaseMs: 900_000, maxSpawned: 2, changeBudget: 40, maxConcurrency: 4, auditHeadroomPerProviderFamily: 1 } },
      },
    });
    store.upsertSession({
      name: BRAIN,
      projectName: PROJECT,
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: home,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      transportConfig: { supervision: snapshot },
    });
  }

  it('excludes unrecoverable legacy AGY from pool selection, rejects pair_reassign, and flags UI/list state', async () => {
    seedBrainWithAgyPool();
    const broken = seedLegacyAg5();
    const healthyAgy: store.SessionRecord = {
      name: 'deck_sub_ag_healthy',
      projectName: PROJECT,
      role: 'w2',
      agentType: AGY_SDK_PROVIDER_ID,
      providerId: AGY_SDK_PROVIDER_ID,
      providerSessionId: 'route-healthy',
      providerResumeId: 'native-healthy-1',
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
      projectDir: home,
      state: 'idle',
      label: 'AgHealthy',
      parentSession: BRAIN,
      activeModel: 'gemini-4-hydrogen-high',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 2000,
      updatedAt: 2000,
      runtimeType: 'transport',
      sessionInstanceId: 'inst-healthy',
      runtimeEpoch: 'epoch-healthy',
    };
    store.upsertSession(healthyAgy);
    store.upsertSession({
      name: 'deck_sub_codex_exec',
      projectName: PROJECT,
      role: 'w3',
      agentType: 'codex-sdk',
      projectDir: home,
      state: 'idle',
      parentSession: BRAIN,
      activeModel: 'gpt-6.2-sol',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 3000,
      updatedAt: 3000,
      runtimeType: 'transport',
    });

    // Pool selection skips broken legacy Ag5 and picks healthy AgHealthy
    const candidates = listTaskPairCandidates({
      brain: BRAIN,
      role: 'executor',
      pool: 'primary',
      exclude: new Set([BRAIN]),
    });
    expect(candidates.map((c) => c.name)).toEqual(['deck_sub_ag_healthy']);

    // Explicit pair_reassign rejects broken Ag5 without changing the pair
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'tsk_ag5_bug',
      brain: BRAIN,
      executor: 'deck_sub_ag_healthy',
      auditor: 'deck_sub_codex_exec',
      title: 'Fix AGY',
      status: 'working',
      flags: [],
      flagSides: {},
      round: 1,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 1,
      createdAt: 100,
      updatedAt: 100,
    });
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => store.listSessions() },
    });
    const reassignRes = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
      taskId: 'tsk_ag5_bug',
      executor: broken.name,
    });
    expect(reassignRes.status).toBe('error');
    expect(reassignRes.failure).toBe('session_not_live');
    expect(getTaskPairStore().getPair(PROJECT, 'tsk_ag5_bug')?.state.executor).toBe('deck_sub_ag_healthy');

    // UI/projection flags broken Ag5 as error while healthy remains idle
    const syncBroken = await buildSubSessionSyncPayload('4v5m1t28');
    expect(syncBroken?.state).toBe('error');
    const syncHealthy = await buildSubSessionSyncPayload('ag_healthy');
    expect(syncHealthy?.state).toBe('idle');

    // Main-session list projection flags broken unrecoverable AGY too
    store.upsertSession({
      ...broken,
      name: 'deck_legacy_main_agy',
      role: 'brain',
      parentSession: undefined,
    });
    const sessionList = await buildSessionList();
    const listedMain = sessionList.find((item) => item.name === 'deck_legacy_main_agy');
    expect(listedMain?.state).toBe('error');
    expect(listedMain?.error).toMatch(/handoff|Start over/i);
  });

  it('auto-handoffs once with existing summary on pending send, delivers pre-queued + concurrent messages in FIFO order, and keeps no-input idle sessions unlaunched', async () => {
    seedBrainWithAgyPool();
    const ag5 = seedLegacyAg5({ agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
    mocks.timelineMessagesBySession.set(AG5, [
      { role: 'user', text: 'Investigate AGY restore bug on Ag5', ts: 100 },
      { role: 'assistant', text: 'Checking session-manager restore path now.', ts: 200 },
    ]);

    // 1. Pre-queued message before recovery (same instance)
    expect(enqueueResend(AG5, {
      text: 'msg-0 queued before recovery',
      commandId: 'cmd-0',
      clientMessageId: 'msg-0',
      queuedAt: Date.now(),
      recipient: { sessionInstanceId: ag5.sessionInstanceId!, runtimeEpoch: ag5.runtimeEpoch! },
    }).accepted).toBe(true);

    // 2. Concurrent session.send calls arrive on missing runtime
    const link = makeServerLink();
    await Promise.all([
      handleWebCommand({ type: 'session.send', session: AG5, text: 'msg-1 first send', commandId: 'cmd-1' }, link),
      handleWebCommand({ type: 'session.send', session: AG5, text: 'msg-2 concurrent send', commandId: 'cmd-2' }, link),
    ]);
    await waitForCondition(() => expect(getResendCount(AG5)).toBe(0));
    await waitForCondition(() => expect(mocks.sentPayloads.map((p) => p.payload).join('\n')).toContain('msg-2 concurrent send'));
    await waitForPendingSessionRelaunchForTests(AG5);

    // Exactly ONE handoff fresh launch (no SESSION_AUTO_RESUME_FAILED)
    expect(mocks.createSessionCalls.length).toBe(1);
    expect(mocks.createSessionCalls[0]?.fresh).toBe(true);
    const autoResumeFailures = mocks.emits.filter(
      (e) => e.session === AG5 && e.type === 'assistant.text' && e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.SESSION_AUTO_RESUME_FAILED,
    );
    expect(autoResumeFailures).toHaveLength(0);

    // Pre-queued msg-0, msg-1, and msg-2 all delivered in FIFO sequence (queued entries may batch into turns),
    // with handoff summary injected ONCE on the first turn only.
    expect(mocks.sentPayloads.length).toBeGreaterThanOrEqual(1);
    const combinedPayloads = mocks.sentPayloads.map((p) => p.payload).join('\n---\n');
    expect(mocks.sentPayloads[0]!.payload).toContain('Investigate AGY restore bug on Ag5');
    for (const later of mocks.sentPayloads.slice(1)) {
      expect(later.payload).not.toContain('Investigate AGY restore bug on Ag5');
    }
    const idx0 = combinedPayloads.indexOf('msg-0 queued before recovery');
    const idx1 = combinedPayloads.indexOf('msg-1 first send');
    const idx2 = combinedPayloads.indexOf('msg-2 concurrent send');
    expect(idx0).toBeGreaterThanOrEqual(0);
    expect(idx1).toBeGreaterThan(idx0);
    expect(idx2).toBeGreaterThan(idx1);
    expect(combinedPayloads.match(/msg-0 queued before recovery/g)).toHaveLength(1);
    expect(combinedPayloads.match(/msg-1 first send/g)).toHaveLength(1);
    expect(combinedPayloads.match(/msg-2 concurrent send/g)).toHaveLength(1);
    expect(getResendCount(AG5)).toBe(0);
    expect(getTransportRuntime(AG5)?.providerSessionId).toBeTruthy();

    // No-input unrecoverable session does NOT trigger bulk handoff on sweep/restore
    seedLegacyAg5({ name: 'deck_sub_idle_no_input' });
    await restoreTransportSessions(AGY_SDK_PROVIDER_ID, { sessionName: 'deck_sub_idle_no_input' });
    expect(getTransportRuntime('deck_sub_idle_no_input')).toBeUndefined();
    expect(mocks.createSessionCalls).toHaveLength(1);
  });

  it('preserves retryable messages on auto-handoff failure and stops the 5s restore warning loop via backoff', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const T0 = Date.UTC(2026, 11, 5, 21, 30, 0);
    vi.setSystemTime(T0);

    const ag5 = seedLegacyAg5({ agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
    mocks.createSessionFails = true;

    expect(enqueueResend(AG5, {
      text: 'important queued work',
      commandId: 'cmd-retry',
      clientMessageId: 'msg-retry',
      queuedAt: T0,
      recipient: { sessionInstanceId: ag5.sessionInstanceId!, runtimeEpoch: ag5.runtimeEpoch! },
    }).accepted).toBe(true);

    // Sweep 1 (t=0): tries restore -> fails !recoveredResumeId -> tries auto-handoff -> fails -> keeps queue!
    await ensureTransportRuntimeForPendingResend(AG5);
    expect(getResendCount(AG5)).toBe(1);
    expect(getTransportQueueStore().listLiveQueueSessions().some((s) => s.sessionName === AG5)).toBe(true);

    // Sweep 2 at t=5s and Sweeps 3..6 at 10s..25s should back off instead of spamming every 5s
    const callsAfterFirst = mocks.listSessionsCalls;
    vi.setSystemTime(T0 + 5_000);
    await ensureTransportRuntimeAvailable(AG5);
    const callsAt5s = mocks.listSessionsCalls;
    for (let s = 1; s <= 5; s += 1) {
      vi.setSystemTime(T0 + 5_000 + s * 5_000);
      await ensureTransportRuntimeAvailable(AG5);
    }
    expect(mocks.listSessionsCalls).toBe(callsAt5s);
    expect(callsAt5s).toBeLessThanOrEqual(callsAfterFirst + 1);

    // Once provider recovers & record updates (or new send retries), backoff clears & queued message delivers
    mocks.createSessionFails = false;
    await ensureTransportRuntimeForPendingResend(AG5, { bypassBackoff: true });
    await waitForCondition(() => expect(mocks.sentPayloads.length).toBe(1));
    expect(mocks.sentPayloads[0]!.payload).toContain('important queued work');
    expect(getResendCount(AG5)).toBe(0);
  });

  it('recovers uniquely identified legacy session via trusted listSessions without handoff and isolates distinct owners & replaced instances', async () => {
    // 1. Session 1 has a unique remote match by label -> resumes existing conversation without handoff
    const ag5 = seedLegacyAg5({ label: 'Ag5-unique' });
    mocks.listSessionsResult = [
      { key: 'native-legacy-unique', displayName: 'Ag5-unique', directory: home },
    ];
    expect(enqueueResend(AG5, {
      text: 'resume existing native conv',
      commandId: 'cmd-res',
      clientMessageId: 'msg-res',
      queuedAt: Date.now(),
      recipient: { sessionInstanceId: ag5.sessionInstanceId!, runtimeEpoch: ag5.runtimeEpoch! },
    }).accepted).toBe(true);

    await ensureTransportRuntimeForPendingResend(AG5, { bypassBackoff: true });
    await waitForCondition(() => {
      expect(mocks.createSessionCalls).toHaveLength(1);
      expect(mocks.sentPayloads).toHaveLength(1);
      expect(getResendCount(AG5)).toBe(0);
    });
    expect(mocks.createSessionCalls[0]!.resumeId).toBe('native-legacy-unique');
    expect(mocks.createSessionCalls[0]!.fresh).toBe(false);
    expect(mocks.sentPayloads[0]!.payload).toBe('resume existing native conv');

    // 2. Ambiguous / conflicting claimants: two local sessions match the same remote label -> refused & backed off, no steal
    seedLegacyAg5({ name: 'deck_sub_dup_1', label: 'AgDup', providerResumeId: undefined, agyNativeSessionState: undefined });
    seedLegacyAg5({ name: 'deck_sub_dup_2', label: 'AgDup', providerResumeId: undefined, agyNativeSessionState: undefined });
    mocks.listSessionsResult = [
      { key: 'native-dup-shared', displayName: 'AgDup', directory: home },
    ];
    mocks.createSessionCalls.length = 0;
    await restoreTransportSessions(AGY_SDK_PROVIDER_ID, { sessionName: 'deck_sub_dup_1' });
    expect(getTransportRuntime('deck_sub_dup_1')).toBeUndefined();
    expect(store.getSession('deck_sub_dup_1')?.providerResumeId).toBeUndefined();
    expect(store.getSession('deck_sub_dup_2')?.providerResumeId).toBeUndefined();
    expect(mocks.createSessionCalls).toHaveLength(0);
    expect(mocks.warns.some((w) => w.msg.includes('conflicting') || w.msg.includes('multiple local legacy sessions'))).toBe(true);

    // 3. Same-name replacement (sessionInstanceId mismatch): new instance must NOT auto-handoff or deliver predecessor's queue
    const prevName = 'deck_sub_replaced';
    const prevRec = seedLegacyAg5({ name: prevName, agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
    expect(enqueueResend(prevName, {
      text: 'predecessor private queued input',
      commandId: 'cmd-prev',
      clientMessageId: 'msg-prev',
      queuedAt: Date.now(),
      recipient: { sessionInstanceId: prevRec.sessionInstanceId!, runtimeEpoch: prevRec.runtimeEpoch! },
    }).accepted).toBe(true);
    // Replace same-named record with a brand new sessionInstanceId BEFORE resend/queue cleanup
    store.removeSession(prevName);
    const nextRec = seedLegacyAg5({
      name: prevName,
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
    });
    expect(nextRec.sessionInstanceId).not.toBe(prevRec.sessionInstanceId);
    await ensureTransportRuntimeAvailable(prevName);
    expect(getTransportRuntime(prevName)).toBeUndefined();
    expect(mocks.createSessionCalls).toHaveLength(0);
    // Even once the successor sends its own message (after stale removed-session queue cleanup or explicit handoff),
    // predecessor's queued work is NEVER delivered to the successor instance.
    mocks.sentPayloads.length = 0;
    handleWebCommand({ type: 'session.send', session: prevName, text: '/handoff', commandId: 'cmd-succ-handoff' }, makeServerLink());
    await waitForHandoffComplete(prevName);
    expect(getTransportRuntime(prevName)?.providerSessionId).toBeTruthy();
    handleWebCommand({ type: 'session.send', session: prevName, text: 'successor own message', commandId: 'cmd-succ' }, makeServerLink());
    await waitForCondition(() => {
      expect(mocks.sentPayloads.map((p) => p.payload).join('\n')).toContain('successor own message');
      expect(getResendCount(prevName)).toBe(0);
    });
    expect(mocks.sentPayloads.map((p) => p.payload).join('\n')).not.toContain('predecessor private queued input');
    expect(mocks.sentPayloads.map((p) => p.payload).join('\n')).toContain('successor own message');

    // 4. Ordinary transient disconnect (providerResumeId present, listSessions throws) preserves normal resume without auto-handoff
    const transientName = 'deck_sub_transient';
    seedLegacyAg5({
      name: transientName,
      providerResumeId: 'native-transient-1',
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
    });
    mocks.listSessionsError = new Error('transient RPC timeout');
    mocks.createSessionCalls.length = 0;
    mocks.sentPayloads.length = 0;
    handleWebCommand({ type: 'session.send', session: transientName, text: 'after transient disconnect', commandId: 'cmd-tr' }, makeServerLink());
    await waitForCondition(() => {
      expect(mocks.sentPayloads.some((p) => p.payload.includes('after transient disconnect'))).toBe(true);
      expect(getResendCount(transientName)).toBe(0);
    });
    await waitForPendingSessionRelaunchForTests(transientName);
    expect(mocks.createSessionCalls.every((c) => c.fresh === false)).toBe(true);
    expect(mocks.sentPayloads.some((p) => p.payload.includes('after transient disconnect'))).toBe(true);
  });

  it('allows live runtime before native ID arrives, preserves manual /handoff, and keeps pool/reassign/UI live while ID is pending', async () => {
    seedBrainWithAgyPool();
    mocks.autoEmitResumeId = false;
    seedLegacyAg5({ name: 'deck_sub_live_pre_id', agyNativeSessionState: AGY_NATIVE_SESSION_STATE.UNSTARTED });
    const link = makeServerLink();
    handleWebCommand({ type: 'session.send', session: 'deck_sub_live_pre_id', text: 'normal first send', commandId: 'cmd-unstarted' }, link);
    await waitForCondition(() => {
      expect(mocks.sentPayloads.length).toBeGreaterThanOrEqual(1);
      expect(getResendCount('deck_sub_live_pre_id')).toBe(0);
      expect(store.getSession('deck_sub_live_pre_id')?.agyNativeSessionState).toBe(AGY_NATIVE_SESSION_STATE.STARTED);
    });
    await waitForPendingSessionRelaunchForTests('deck_sub_live_pre_id');
    expect(mocks.sentPayloads[0]!.payload).toBe('normal first send');

    // Before native ID arrives, runtime has providerSessionId + state=STARTED without providerResumeId -> MUST stay live/eligible
    const preIdRuntime = getTransportRuntime('deck_sub_live_pre_id');
    const preIdRecord = store.getSession('deck_sub_live_pre_id');
    expect(preIdRuntime?.providerSessionId).toBeTruthy();
    expect(preIdRecord?.agyNativeSessionState).toBe(AGY_NATIVE_SESSION_STATE.STARTED);
    expect(preIdRecord?.providerResumeId).toBeUndefined();

    const liveCandidates = listTaskPairCandidates({
      brain: BRAIN,
      role: 'executor',
      pool: 'primary',
      exclude: new Set([BRAIN]),
    });
    expect(liveCandidates.map((c) => c.name)).toContain('deck_sub_live_pre_id');

    const syncLive = await buildSubSessionSyncPayload('live_pre_id');
    expect(syncLive?.state).toBe('idle');
    // pair_reassign MUST accept a live pre-ID AGY runtime (has providerSessionId even before providerResumeId arrives)
    store.upsertSession({
      name: 'deck_sub_other_exec',
      projectName: PROJECT,
      role: 'w2',
      agentType: 'codex-sdk',
      projectDir: home,
      state: 'idle',
      parentSession: BRAIN,
      activeModel: 'gpt-6.2-sol',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 3000,
      updatedAt: 3000,
      runtimeType: 'transport',
    });
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'tsk_live_pre_id',
      brain: BRAIN,
      executor: 'deck_sub_other_exec',
      auditor: 'deck_sub_other_exec',
      title: 'Live pre-ID reassign check',
      status: 'working',
      flags: [],
      flagSides: {},
      round: 1,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 1,
      createdAt: 100,
      updatedAt: 100,
    });
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => store.listSessions() },
    });
    const reassignLive = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
      taskId: 'tsk_live_pre_id',
      executor: 'deck_sub_live_pre_id',
    });
    expect(reassignLive.status).toBe('ok');

    // Manual /handoff still works cleanly even on unrecoverable record (and under slow I/O >100ms)
    mocks.autoEmitResumeId = true;
    mocks.listSessionsGate = undefined;
    mocks.createSessionGate = undefined;
    mocks.readTimelineGate = undefined;
    mocks.handoffPackPromises.length = 0;
    vi.restoreAllMocks();
    seedLegacyAg5({ name: 'deck_sub_manual_handoff', agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
    mocks.timelineMessagesBySession.set('deck_sub_manual_handoff', [
      { role: 'user', text: 'manual handoff context', ts: 100 },
    ]);
    mocks.readTimelineGate = async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    };
    mocks.sentPayloads.length = 0;
    try {
      handleWebCommand({ type: 'session.send', session: 'deck_sub_manual_handoff', text: '/handoff', commandId: 'cmd-handoff' }, link);
      await waitForHandoffComplete('deck_sub_manual_handoff');
    } finally {
      mocks.readTimelineGate = undefined;
    }
    expect(getTransportRuntime('deck_sub_manual_handoff')?.providerSessionId).toBeTruthy();
  });

  it('P0-1 counterexample: transient listSessions failure on legacy AGY (with or without providerSessionId) never auto-handoffs and later recovers unique native ID', async () => {
    // Part A: legacy AGY missing providerResumeId AND missing providerSessionId (local route)
    const noRouteName = 'deck_sub_legacy_no_route';
    const noRouteRec = seedLegacyAg5({
      name: noRouteName,
      label: 'Ag5-NoRoute',
      providerSessionId: undefined,
      providerResumeId: undefined,
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
    });

    // Durable sweep orphan guard must NOT treat AGY session without providerSessionId as orphan
    const sweepDecision = classifyQueueSweepCandidate({
      hasLiveRows: true,
      hasBoundRuntime: false,
      restorableSession: true,
    });
    expect(sweepDecision).toBe('restore_runtime');

    // Enqueue pending input for this exact instance while listSessions fails transiently
    expect(enqueueResend(noRouteName, {
      text: 'survive transient list failure',
      commandId: 'cmd-tr-1',
      clientMessageId: 'msg-tr-1',
      queuedAt: Date.now(),
      recipient: { sessionInstanceId: noRouteRec.sessionInstanceId!, runtimeEpoch: noRouteRec.runtimeEpoch! },
    }).accepted).toBe(true);
    mocks.listSessionsError = new Error('temporary list RPC failure');

    await ensureTransportRuntimeForPendingResend(noRouteName, { bypassBackoff: true });
    expect(mocks.createSessionCalls.filter((c) => c.fresh)).toHaveLength(0);
    expect(getResendCount(noRouteName)).toBe(1);
    expect(getTransportQueueStore().listLiveQueueSessions().some((s) => s.sessionName === noRouteName)).toBe(true);

    // Part B: public session.send on legacy AGY with providerSessionId while listSessions still throws
    const withRouteName = 'deck_sub_legacy_transient_send';
    seedLegacyAg5({
      name: withRouteName,
      label: 'Ag5-TransientSend',
      providerSessionId: 'route-transient',
      providerResumeId: undefined,
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
    });
    const link = makeServerLink();
    const listCallsBeforeB = mocks.listSessionsCalls;
    handleWebCommand({ type: 'session.send', session: withRouteName, text: 'send during transient list outage', commandId: 'cmd-tr-send' }, link);
    await waitForCondition(() => {
      expect(mocks.listSessionsCalls).toBeGreaterThanOrEqual(listCallsBeforeB + 1);
      expect(
        mocks.emits.some(
          (e) =>
            e.session === withRouteName
            && e.type === 'assistant.text'
            && e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.TRANSPORT_RECOVERING,
        ),
      ).toBe(true);
    });
    await waitForPendingSessionRelaunchForTests(withRouteName);
    expect(mocks.createSessionCalls.filter((c) => c.fresh)).toHaveLength(0);
    expect(getResendCount(withRouteName)).toBe(1);
    const transientEmits = mocks.emits.filter((e) => e.session === withRouteName && e.type === 'assistant.text');
    expect(transientEmits.some((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.AGY_RESUME_UNAVAILABLE)).toBe(false);
    expect(transientEmits.some((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.SESSION_AUTO_RESUME_FAILED)).toBe(false);
    const recoveringNotices = transientEmits.filter((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.TRANSPORT_RECOVERING);
    expect(recoveringNotices.length).toBeGreaterThan(0);
    expect(recoveringNotices.some((e) => String(e.payload.text ?? '').includes('handing off') || String(e.payload.text ?? '').includes('cannot resume'))).toBe(false);

    // Part C: unbound live runtime (!providerSessionId) + session.send while listSessions throws
    const unboundRuntimeName = 'deck_sub_legacy_unbound_rt_transient';
    seedLegacyAg5({
      name: unboundRuntimeName,
      label: 'Ag5-UnboundTransient',
      providerSessionId: undefined,
      providerResumeId: undefined,
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.UNSTARTED,
    });
    // Start a real live runtime, then clear its bound providerSessionId & native state to enter the !providerSessionId send branch
    await relaunchSessionWithSettings(store.getSession(unboundRuntimeName)!, { fresh: true });
    const unboundRt = getTransportRuntime(unboundRuntimeName) as unknown as { _providerSessionId: string | null };
    expect(unboundRt).toBeTruthy();
    unboundRt._providerSessionId = null;
    store.upsertSession({
      ...store.getSession(unboundRuntimeName)!,
      providerSessionId: undefined,
      providerResumeId: undefined,
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
    });
    mocks.createSessionCalls.length = 0;
    mocks.listSessionsResult = [];
    const listCallsBeforeC = mocks.listSessionsCalls;
    handleWebCommand({ type: 'session.send', session: unboundRuntimeName, text: 'unbound runtime transient send', commandId: 'cmd-tr-unbound' }, link);
    await waitForCondition(() => {
      expect(mocks.listSessionsCalls).toBeGreaterThanOrEqual(listCallsBeforeC + 1);
      expect(
        mocks.emits.some(
          (e) =>
            e.session === unboundRuntimeName
            && e.type === 'assistant.text'
            && e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.TRANSPORT_RECOVERING,
        ),
      ).toBe(true);
    });
    await waitForPendingSessionRelaunchForTests(unboundRuntimeName);
    expect(mocks.createSessionCalls.filter((c) => c.fresh)).toHaveLength(0);
    expect(getResendCount(unboundRuntimeName)).toBe(1);
    const unboundTransientEmits = mocks.emits.filter((e) => e.session === unboundRuntimeName && e.type === 'assistant.text');
    expect(unboundTransientEmits.some((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.AGY_RESUME_UNAVAILABLE)).toBe(false);
    expect(unboundTransientEmits.some((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.SESSION_AUTO_RESUME_FAILED)).toBe(false);
    const unboundRecovering = unboundTransientEmits.filter((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.TRANSPORT_RECOVERING);
    expect(unboundRecovering.length).toBeGreaterThan(0);
    expect(unboundRecovering.some((e) => String(e.payload.text ?? '').includes('handing off') || String(e.payload.text ?? '').includes('cannot resume'))).toBe(false);

    // Recovery: listSessions recovers with unique native ID -> resumes without fresh handoff & delivers queued work ONCE
    mocks.listSessionsError = undefined;
    mocks.listSessionsResult = [
      { key: 'native-recovered-no-route', displayName: 'Ag5-NoRoute', directory: home },
      { key: 'native-recovered-transient-send', displayName: 'Ag5-TransientSend', directory: home },
      { key: 'native-recovered-unbound-rt', displayName: 'Ag5-UnboundTransient', directory: home },
    ];
    await ensureTransportRuntimeForPendingResend(noRouteName, { bypassBackoff: true });
    await ensureTransportRuntimeForPendingResend(withRouteName, { bypassBackoff: true });
    await ensureTransportRuntimeForPendingResend(unboundRuntimeName, { bypassBackoff: true });
    await waitForCondition(() => expect(getResendCount(noRouteName)).toBe(0));
    await waitForCondition(() => expect(getResendCount(withRouteName)).toBe(0));
    await waitForCondition(() => expect(getResendCount(unboundRuntimeName)).toBe(0));
    await waitForCondition(() => expect(mocks.sentPayloads.length).toBeGreaterThanOrEqual(3));

    expect(mocks.createSessionCalls.filter((c) => c.fresh)).toHaveLength(0);
    expect(mocks.createSessionCalls.map((c) => c.resumeId)).toEqual(
      expect.arrayContaining(['native-recovered-no-route', 'native-recovered-transient-send', 'native-recovered-unbound-rt']),
    );
    expect(mocks.sentPayloads.map((p) => p.payload)).toEqual(
      expect.arrayContaining(['survive transient list failure', 'send during transient list outage', 'unbound runtime transient send']),
    );

    // Part D: confirmed definitive_unbound + actual auto-handoff failure -> emits AGY_RESUME_UNAVAILABLE ONLY on real handoff failure
    // Keep createSessionFails armed under forced async delay until terminal notice & relaunch complete.
    const failHandoffName = 'deck_sub_confirmed_handoff_fail';
    seedLegacyAg5({
      name: failHandoffName,
      label: 'Ag5-ConfirmedHandoffFail',
      providerSessionId: 'route-gone',
      providerResumeId: undefined,
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
    });
    mocks.listSessionsResult = [];
    mocks.createSessionFails = true;
    mocks.listSessionsGate = async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    };
    const freshCallsBeforeFail = mocks.createSessionCalls.filter((c) => c.fresh).length;
    try {
      handleWebCommand({ type: 'session.send', session: failHandoffName, text: 'send when handoff fails', commandId: 'cmd-hf-fail' }, link);
      await waitForCondition(() => {
        expect(
          mocks.emits.some(
            (e) =>
              e.session === failHandoffName
              && e.type === 'assistant.text'
              && e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.AGY_RESUME_UNAVAILABLE,
          ),
        ).toBe(true);
      });
      await waitForPendingSessionRelaunchForTests(failHandoffName);
    } finally {
      mocks.listSessionsGate = undefined;
      mocks.createSessionFails = false;
    }
    const failEmits = mocks.emits.filter((e) => e.session === failHandoffName && e.type === 'assistant.text');
    expect(mocks.createSessionCalls.filter((c) => c.fresh).length).toBe(freshCallsBeforeFail + 1);
    expect(failEmits.some((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.AGY_RESUME_UNAVAILABLE)).toBe(true);
    expect(failEmits.some((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.SESSION_AUTO_RESUME_FAILED)).toBe(false);
    expect(getResendCount(failHandoffName)).toBe(1);
  });

  it('P0-2 counterexample: aborts cleanly without stamping or auto-handoff when session is replaced mid-send or mid-listSessions', async () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => { resolve = res; });
      return { promise, resolve };
    };

    // Guard check: unattributed/stale-legacy resend entry older than current instance cannot claim ownership
    const unattrName = 'deck_sub_unattributed_resend';
    const unattrRec = seedLegacyAg5({ name: unattrName, createdAt: 2000, agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
    expect(enqueueResend(unattrName, {
      text: 'anonymous entry',
      commandId: 'cmd-anon',
      clientMessageId: 'msg-anon',
      queuedAt: 1000,
    }).accepted).toBe(true);
    expect(hasOwnedPendingTransportInput(unattrName, unattrRec)).toBe(false);

    // Gate A: send captured old instance -> suspended on real pre-dispatch async step (expandAgentSkillReferences) -> replaced mid-await
    const gateAName = 'deck_sub_replace_mid_send';
    const gateAOld = seedLegacyAg5({ name: gateAName, agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
    const prefGate = deferred();
    const prefEntered = deferred();
    mocks.expandSkillsGate = async () => {
      prefEntered.resolve();
      await prefGate.promise;
    };
    const link = makeServerLink();
    try {
      handleWebCommand({
        type: 'session.send',
        session: gateAName,
        text: 'old instance send before replacement',
        commandId: 'cmd-gate-a',
        clientMessageId: 'msg-gate-a',
        userId: 'u-test',
      }, link);
      await prefEntered.promise;
      store.removeSession(gateAName);
      const gateANew = seedLegacyAg5({ name: gateAName, agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
      expect(gateANew.sessionInstanceId).not.toBe(gateAOld.sessionInstanceId);
      prefGate.resolve();
      await waitForCondition(() => {
        expect(link.send).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'command.ack',
            commandId: 'cmd-gate-a',
            session: gateAName,
            status: 'error',
            error: 'session_missing',
          }),
        );
      });
      await waitForPendingSessionRelaunchForTests(gateAName);
    } finally {
      mocks.expandSkillsGate = undefined;
      prefGate.resolve();
      vi.restoreAllMocks();
    }
    expect(mocks.createSessionCalls).toHaveLength(0);
    expect(mocks.sentPayloads).toHaveLength(0);
    expect(getResendCount(gateAName)).toBe(0);

    // Gate B: listSessions RPC in-flight -> replaced mid-RPC -> must NOT launch/handoff new instance
    const gateBName = 'deck_sub_replace_mid_list';
    const gateBOld = seedLegacyAg5({ name: gateBName, agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
    expect(enqueueResend(gateBName, {
      text: 'pending input before replacement',
      commandId: 'cmd-gate-b',
      clientMessageId: 'msg-gate-b',
      queuedAt: Date.now(),
      recipient: { sessionInstanceId: gateBOld.sessionInstanceId!, runtimeEpoch: gateBOld.runtimeEpoch! },
    }).accepted).toBe(true);
    const listGate = deferred();
    const listEntered = deferred();
    mocks.listSessionsGate = async () => {
      listEntered.resolve();
      await listGate.promise;
    };
    let recoveredRuntime: Awaited<ReturnType<typeof ensureTransportRuntimeAvailable>>;
    try {
      const pendingRecovery = ensureTransportRuntimeAvailable(gateBName, {
        bypassBackoff: true,
        expectedSessionInstanceId: gateBOld.sessionInstanceId,
      });
      await listEntered.promise;
      store.removeSession(gateBName);
      seedLegacyAg5({ name: gateBName, agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
      listGate.resolve();
      recoveredRuntime = await pendingRecovery;
    } finally {
      listGate.resolve();
      mocks.listSessionsGate = undefined;
    }
    expect(recoveredRuntime).toBeUndefined();
    expect(mocks.createSessionCalls).toHaveLength(0);
    expect(getTransportRuntime(gateBName)).toBeUndefined();

    // Gate C: public session.send queues input -> listSessions in-flight -> user STOP (session.cancel) clears queue ->
    // listSessions finishes returning [] (definitive_unbound) -> must NOT auto-handoff or emit AGY_RESUME_UNAVAILABLE;
    // subsequent fresh session.send MUST still auto-handoff cleanly.
    const stopName = 'deck_sub_stop_mid_list';
    seedLegacyAg5({ name: stopName, agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED });
    mocks.listSessionsResult = [];
    const stopListGate = deferred();
    const stopListEntered = deferred();
    mocks.listSessionsGate = async () => {
      stopListEntered.resolve();
      await stopListGate.promise;
    };
    mocks.createSessionCalls.length = 0;
    mocks.sentPayloads.length = 0;
    try {
      handleWebCommand({
        type: 'session.send',
        session: stopName,
        text: 'stopped before handoff',
        commandId: 'cmd-stop-send',
        clientMessageId: 'msg-stop-send',
      }, link);
      await stopListEntered.promise;
      await waitForCondition(() => expect(getResendCount(stopName)).toBe(1));

      // User clicks STOP while listSessions() is still running
      handleWebCommand({ type: 'session.cancel', session: stopName, commandId: 'cmd-stop-cancel' }, link);
      await waitForCondition(() => expect(getResendCount(stopName)).toBe(0));

      stopListGate.resolve();
      mocks.listSessionsGate = undefined;
      await waitForPendingSessionRelaunchForTests(stopName);
    } finally {
      stopListGate.resolve();
      mocks.listSessionsGate = undefined;
    }

    expect(mocks.createSessionCalls.filter((c) => c.fresh)).toHaveLength(0);
    expect(mocks.sentPayloads).toHaveLength(0);
    expect(getTransportRuntime(stopName)).toBeUndefined();
    const stopEmits = mocks.emits.filter((e) => e.session === stopName && e.type === 'assistant.text');
    expect(stopEmits.some((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.AGY_RESUME_UNAVAILABLE)).toBe(false);
    expect(stopEmits.some((e) => e.payload.noticeCode === DAEMON_USER_NOTICE_CODE.SESSION_AUTO_RESUME_FAILED)).toBe(false);

    // Subsequent message on same instance still auto-handoffs cleanly and delivers ONLY the post-stop message
    await handleWebCommand({
      type: 'session.send',
      session: stopName,
      text: 'new message after stop',
      commandId: 'cmd-after-stop',
      clientMessageId: 'msg-after-stop',
    }, link);
    await waitForCondition(() => expect(mocks.sentPayloads).toHaveLength(1));
    expect(mocks.createSessionCalls.filter((c) => c.fresh)).toHaveLength(1);
    expect(mocks.sentPayloads[0]!.payload).toBe('new message after stop');
  });

  it('P0-3 counterexample: persists early handoff pack post-commit, prevents duplicate Turn-2 injection after early consume, and drops replaced pack builds', async () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => { resolve = res; });
      return { promise, resolve };
    };

    // Case 1: Handoff pack resolves early BEFORE createSession commits (same-provider fresh with NO queued sends yet)
    const earlyName = 'deck_sub_handoff_early_pack';
    const earlyRec = seedLegacyAg5({
      name: earlyName,
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
      label: 'EarlyPack',
    });
    mocks.timelineMessagesBySession.set(earlyName, [
      { role: 'user', text: 'Prior summary before early pack commit', ts: 100 },
    ]);
    const createGate = deferred();
    const createEntered = deferred();
    mocks.createSessionGate = async () => {
      createEntered.resolve();
      await createGate.promise;
    };
    const packCountBeforeCase1 = mocks.handoffPackPromises.length;
    try {
      const relaunchPromise = relaunchSessionWithSettings(earlyRec, { fresh: true, handoff: true });
      await createEntered.promise;
      // Wait for the real resolveCrossVendorHandoffPack promise to finish with a non-empty pack
      // while createSession is still blocked on createGate; pending pack must remain unpersisted pre-commit.
      await waitForCondition(() => expect(mocks.handoffPackPromises.length).toBeGreaterThan(packCountBeforeCase1));
      const settledPack = await mocks.handoffPackPromises[packCountBeforeCase1]!;
      expect(settledPack?.text).toContain('Prior summary before early pack commit');
      expect(store.getSession(earlyName)?.crossVendorHandoff?.pending).toBeUndefined();
      createGate.resolve();
      await relaunchPromise;
    } finally {
      createGate.resolve();
      mocks.createSessionGate = undefined;
    }

    // Because no turn consumed it yet, pending pack MUST be persisted on committed record and delivered ONCE on Turn 1, NEVER on Turn 2
    expect(store.getSession(earlyName)?.crossVendorHandoff?.pending?.text).toContain('Prior summary before early pack commit');
    const link = makeServerLink();
    await handleWebCommand({ type: 'session.send', session: earlyName, text: 'turn 1 after relaunch', commandId: 'cmd-e1' }, link);
    await waitForCondition(() => expect(mocks.sentPayloads).toHaveLength(1));
    expect(mocks.sentPayloads[0]!.payload).toContain('Prior summary before early pack commit');
    expect(mocks.sentPayloads[0]!.payload).toContain('turn 1 after relaunch');
    await waitForCondition(() => expect(store.getSession(earlyName)?.crossVendorHandoff?.pending).toBeUndefined());

    await handleWebCommand({ type: 'session.send', session: earlyName, text: 'turn 2 clean', commandId: 'cmd-e2' }, link);
    await waitForCondition(() => expect(mocks.sentPayloads).toHaveLength(2));
    expect(mocks.sentPayloads[1]!.payload).toBe('turn 2 clean');

    // Case 2: First queued message consumes handoff BEFORE relaunch returns -> Turn 2 MUST NOT inject pack a second time
    const consumedName = 'deck_sub_handoff_consumed_early';
    const consumedRec = seedLegacyAg5({
      name: consumedName,
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
    });
    mocks.timelineMessagesBySession.set(consumedName, [
      { role: 'user', text: 'Consumed-during-relaunch context', ts: 100 },
    ]);
    expect(enqueueResend(consumedName, {
      text: 'queued turn 1 inside relaunch',
      commandId: 'cmd-ce1',
      clientMessageId: 'msg-ce1',
      queuedAt: Date.now(),
      recipient: { sessionInstanceId: consumedRec.sessionInstanceId!, runtimeEpoch: consumedRec.runtimeEpoch! },
    }).accepted).toBe(true);
    mocks.sentPayloads.length = 0;
    await relaunchSessionWithSettings(consumedRec, { fresh: true, handoff: true });
    await waitForCondition(() => expect(mocks.sentPayloads).toHaveLength(1));
    expect(mocks.sentPayloads[0]!.payload).toContain('Consumed-during-relaunch context');
    await waitForCondition(() => expect(store.getSession(consumedName)?.crossVendorHandoff?.pending).toBeUndefined());

    await handleWebCommand({ type: 'session.send', session: consumedName, text: 'turn 2 after early consume', commandId: 'cmd-ce2' }, link);
    await waitForCondition(() => expect(mocks.sentPayloads).toHaveLength(2));
    expect(mocks.sentPayloads[1]!.payload).toBe('turn 2 after early consume');

    // Case 3: Replacement happens while handoff pack build is still pending -> aborted cleanly, zero leak onto successor
    const buildGateName = 'deck_sub_handoff_build_replaced';
    const buildOldRec = seedLegacyAg5({
      name: buildGateName,
      agyNativeSessionState: AGY_NATIVE_SESSION_STATE.STARTED,
    });
    mocks.timelineMessagesBySession.set(buildGateName, [
      { role: 'user', text: 'Predecessor confidential handoff text', ts: 100 },
    ]);
    const tlGate = deferred();
    const tlEntered = deferred();
    mocks.readTimelineGate = async () => {
      tlEntered.resolve();
      await tlGate.promise;
    };
    mocks.sentPayloads.length = 0;
    const packCountBeforeCase3 = mocks.handoffPackPromises.length;
    try {
      const oldRelaunch = relaunchSessionWithSettings(buildOldRec, { fresh: true, handoff: true }).catch(() => {});
      await tlEntered.promise;
      await waitForCondition(() => expect(mocks.handoffPackPromises.length).toBeGreaterThan(packCountBeforeCase3));
      const oldPackPromise = mocks.handoffPackPromises[packCountBeforeCase3]!;
      store.removeSession(buildGateName);
      const buildNewRec = seedLegacyAg5({
        name: buildGateName,
        agyNativeSessionState: AGY_NATIVE_SESSION_STATE.UNSTARTED,
      });
      expect(buildNewRec.sessionInstanceId).not.toBe(buildOldRec.sessionInstanceId);
      tlGate.resolve();
      mocks.readTimelineGate = undefined;
      const settledOldPack = await oldPackPromise;
      expect(settledOldPack?.text).toContain('Predecessor confidential handoff text');
      await oldRelaunch;
      await drainSessionTestPersistence();
    } finally {
      tlGate.resolve();
      mocks.readTimelineGate = undefined;
    }
    expect(store.getSession(buildGateName)?.crossVendorHandoff?.pending).toBeUndefined();
    await handleWebCommand({ type: 'session.send', session: buildGateName, text: 'successor first clean send', commandId: 'cmd-bn' }, link);
    await waitForCondition(() => expect(mocks.sentPayloads).toHaveLength(1));
    expect(mocks.sentPayloads[0]!.payload).toBe('successor first clean send');
  });
});
