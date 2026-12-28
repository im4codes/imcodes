import { ProviderStopConfirmation } from '../../src/agent/provider-stop-confirmation.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import { MEMORY_MCP_ENV_KEYS } from '../../shared/memory-mcp-env.js';
import { IMCODES_SESSION_ENV } from '../../shared/imcodes-send.js';
import { MCP_TOOL_CATALOG_MODES } from '../../shared/mcp-tool-discovery.js';
import { LEGACY_DAEMON_LOCAL_USER_ID } from '../../shared/memory-namespace.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setMemoryDaemonEnabled } from '../../src/store/memory-daemon-switch.js';
import { resolveTransportContextBootstrap } from '../../src/agent/runtime-context-bootstrap.js';
import { publishManagedSkillVersion } from '../../src/capability/managed-skill-store.js';
import { inventoryAgentSkillPackage } from '../../src/capability/agent-skill-package.js';
import { scanAgentSkillPackage } from '../../src/capability/skill-scanner.js';
import { authorizedManagedBindings } from '../capability/capability-authorization-fixture.js';
import { MEMORY_FEATURE_FLAGS_BY_NAME, memoryFeatureFlagEnvKey } from '../../shared/feature-flags.js';
import { TransportSessionRuntime as BaseTransportSessionRuntime, type PendingTransportMessage } from '../../src/agent/transport-session-runtime.js';
import { RUNTIME_TYPES } from '../../src/agent/session-runtime.js';
import { PROVIDER_ACTIVE_TURN_DELIVERY_KINDS, PROVIDER_CANCEL_ORIGINS, PROVIDER_ERROR_CODES, SDK_TURN_LOST_RECOVERY_STATUS, type TransportProvider, type ProviderError, type SessionConfig, type ProviderStatusUpdate, type ProviderUsageUpdate, type ToolCallEvent } from '../../src/agent/transport-provider.js';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import { CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE } from '../../shared/cron-types.js';
import type { MemorySearchResult, MemorySearchResultItem } from '../../src/context/memory-search.js';
import { PREFERENCE_CONTEXT_END, PREFERENCE_CONTEXT_START } from '../../shared/preference-ingest.js';
import {
  SUPERVISION_CONTRACT_PREAMBLE_END,
  SUPERVISION_CONTRACT_PREAMBLE_START,
  SUPERVISION_CONTRACTS_IN_FORCE_REFERENCE,
} from '../../shared/supervision-config.js';
import { buildSupervisionExecutionPreamble } from '../../src/daemon/supervision-prompts.js';
import {
  SESSION_CONTROL_METADATA_COMMAND_FIELD,
  SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
  SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
} from '../../shared/session-control-commands.js';
import {
  SDK_TURN_LOST_RECOVERY_REASON,
  isProviderSnapshotNonBlockingForStoppedGeneration,
  readSdkTurnLostRecoveryMetadata,
  type ActivityGeneration,
  type SdkTurnLostClassifier,
  type SdkTurnLostReplayDecision,
} from '../../shared/session-activity-types.js';
import {
  SDK_SUBAGENT_DETAIL_KIND,
  SDK_SUBAGENT_PROVIDERS,
  SDK_SUBAGENT_PROVIDER_KINDS,
  SDK_SUBAGENT_STATUS,
  SDK_SUBAGENT_TASK_TYPES,
} from '../../shared/sdk-subagent-status.js';
import { setContextModelRuntimeConfig } from '../../src/context/context-model-config.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import { getTransportQueueStore, resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { describeSessionWork } from '../../src/daemon/session-working.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import { resetAllSummarySyncHistories } from '../../src/context/summary-sync-history.js';
import { fingerprintRecentSummary } from '../../src/context/summary-sync.js';
import { MCP_MEMORY_SEARCH_SYSTEM_GUIDANCE } from '../../src/agent/transport-runtime-assembly.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import { clearAllResend, drainResend, enqueueResend } from '../../src/daemon/transport-resend-queue.js';
import { deliverTransportResendEntry } from '../../src/agent/transport-resend-delivery.js';
import { preserveTransportRuntimeQueuesToResend } from '../../src/daemon/transport-resend-preservation.js';
import { resolveQueuedSupervisionHeartbeatDelivery } from '../../src/daemon/supervision-participant-delivery.js';
import {
  getSupervisionTaskRegistry,
  resetSupervisionTaskRegistryForTests,
} from '../../src/daemon/supervision-state-store.js';
import { getSession, removeSession, upsertSession, type SessionRecord } from '../../src/store/session-store.js';
import { deterministicSendMessageId } from '../../shared/send-message-id.js';
import { SUPERVISION_IMPLEMENTATION_NO_PROGRESS_ERROR } from '../../shared/agent-delegation.js';

const timelineEmitterEmitMock = vi.hoisted(() => vi.fn());
const searchLocalMemoryMock = vi.hoisted(() => vi.fn());
const searchLocalMemorySemanticMock = vi.hoisted(() => vi.fn());
const collectRecentSummarySyncCandidatesMock = vi.hoisted(() => vi.fn());
const memoryInjectionEnabledMock = vi.hoisted(() => vi.fn(async () => true));

const sharedActorFixture: SharedActorEnvelope = {
  actorUserId: 'user-shared',
  actorDisplayName: 'Shared User',
  effectiveActorRole: 'participant',
  origin: 'shared-tab',
  actionId: 'action-shared',
  primaryShareId: 'share-1',
  authorizedAt: 1_000,
  queuedAt: 1_001,
  snapshot: {
    target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_test_brain' },
    effectiveRole: 'participant',
    historyCutoffAt: 900,
    authorizedAt: 1_000,
    primaryShareId: 'share-1',
    coveringShareIds: ['share-1'],
    expiresAt: null,
    nextCoverageRecheckAt: null,
  },
};

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: timelineEmitterEmitMock,
  },
}));

vi.mock('../../src/context/memory-search.js', () => ({
  searchLocalMemory: searchLocalMemoryMock,
  searchLocalMemorySemantic: searchLocalMemorySemanticMock,
}));

vi.mock('../../src/context/memory-injection-toggle.js', () => ({
  isMemoryInjectionEnabled: memoryInjectionEnabledMock,
}));

vi.mock('../../src/context/summary-sync.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/context/summary-sync.js')>();
  return {
    ...original,
    collectRecentSummarySyncCandidates: collectRecentSummarySyncCandidatesMock,
  };
});

// ── Mock provider factory ──────────────────────────────────────────────────────

function makeMockProvider(id = 'mock') {
  let deltaCb: ((sid: string, d: MessageDelta) => void) | null = null;
  let completeCb: ((sid: string, m: AgentMessage) => void) | null = null;
  let errorCb: ((sid: string, e: ProviderError) => void) | null = null;
  let approvalCb: ((sid: string, req: { id: string; description: string; tool?: string }) => void) | null = null;
  let statusCb: ((sid: string, status: ProviderStatusUpdate) => void) | null = null;
  let usageCb: ((sid: string, update: ProviderUsageUpdate) => void) | null = null;
  let toolCb: ((sid: string, tool: ToolCallEvent) => void) | null = null;

  const fireDelta = (sid: string) =>
    deltaCb?.(sid, { messageId: 'msg', type: 'text', delta: 'x', role: 'assistant' });
  const fireComplete = (sid: string, overrides: Partial<AgentMessage> = {}) =>
    completeCb?.(sid, {
      id: 'msg-1',
      sessionId: sid,
      kind: 'text',
      role: 'assistant',
      content: 'done',
      timestamp: Date.now(),
      status: 'complete',
      ...overrides,
    } as AgentMessage);
  const fireError = (sid: string, err?: ProviderError) =>
    errorCb?.(sid, err ?? { code: 'PROVIDER_ERROR', message: 'err', recoverable: false });
  const fireApproval = (sid: string, req: { id: string; description: string; tool?: string }) =>
    approvalCb?.(sid, req);
  const fireStatus = (sid: string, status: ProviderStatusUpdate) =>
    statusCb?.(sid, status);
  const fireUsage = (sid: string, update: ProviderUsageUpdate) =>
    usageCb?.(sid, update);
  const fireTool = (sid: string, tool: ToolCallEvent) =>
    toolCb?.(sid, tool);

  const mock = {
    provider: {
      id, connectionMode: 'persistent', sessionOwnership: 'provider',
      capabilities: { streaming: true, toolCalling: false, approval: false, sessionRestore: false, multiTurn: true, attachments: false, contextSupport: 'full-normalized-context-injection' },
      connect: vi.fn(), disconnect: vi.fn(), send: vi.fn(), cancel: vi.fn(),
      createSession: vi.fn().mockResolvedValue('sess-1'), endSession: vi.fn(),
      onDelta: (cb: (sid: string, d: MessageDelta) => void) => { deltaCb = cb; return () => { deltaCb = null; }; },
      onComplete: (cb: (sid: string, m: AgentMessage) => void) => { completeCb = cb; return () => { completeCb = null; }; },
      onError: (cb: (sid: string, e: ProviderError) => void) => { errorCb = cb; return () => { errorCb = null; }; },
      onApprovalRequest: (cb: (sid: string, req: { id: string; description: string; tool?: string }) => void) => { approvalCb = cb; },
      onStatus: (cb: (sid: string, status: ProviderStatusUpdate) => void) => { statusCb = cb; return () => { statusCb = null; }; },
      onUsage: (cb: (sid: string, update: ProviderUsageUpdate) => void) => { usageCb = cb; return () => { usageCb = null; }; },
      onToolCall: (cb: (sid: string, tool: ToolCallEvent) => void) => { toolCb = cb; return () => { toolCb = null; }; },
      respondApproval: vi.fn().mockResolvedValue(undefined),
    } as unknown as TransportProvider,
    fireDelta, fireComplete, fireError, fireApproval, fireStatus, fireUsage, fireTool,
  };
  // This fixture exposes the strong capability explicitly. Individual tests
  // control its settlement separately from a production interrupt receipt.
  mock.provider.cancelAndWait = (sid) => Promise.resolve(mock.provider.cancel!(sid));
  return mock;
}

function makeSearchItem(overrides: Partial<MemorySearchResultItem> = {}): MemorySearchResultItem {
  return {
    type: 'processed',
    id: `mem-${Math.random().toString(16).slice(2, 8)}`,
    projectId: 'my-project',
    scope: 'personal',
    summary: 'Fixed a race condition in the WebSocket reconnect logic',
    createdAt: Date.now() - 1_000,
    updatedAt: Date.now() - 1_000,
    ...overrides,
  };
}

function makeSearchResult(items: MemorySearchResultItem[]): MemorySearchResult {
  return {
    items,
    stats: {
      totalRecords: items.length,
      matchedRecords: items.length,
      recentSummaryCount: items.filter((i) => i.projectionClass === 'recent_summary').length,
      durableCandidateCount: items.filter((i) => i.projectionClass === 'durable_memory_candidate').length,
      projectCount: new Set(items.map((i) => i.projectId)).size,
      stagedEventCount: 0,
      dirtyTargetCount: 0,
      pendingJobCount: 0,
    },
  };
}

function makeSummarySyncCandidate(id: string, summary: string) {
  return {
    fingerprint: fingerprintRecentSummary(summary),
    item: {
      id,
      type: 'processed' as const,
      projectId: 'repo-1',
      scope: 'personal',
      summary,
      projectionClass: 'recent_summary' as const,
      updatedAt: Date.now(),
      sourceKind: 'local_processed' as const,
    },
  };
}

function sdkTurnLostError(options: {
  sessionKey?: string;
  sessionName?: string | null;
  localSessionKey?: string;
  providerSessionId?: string;
  generation?: ActivityGeneration;
  classifier?: SdkTurnLostClassifier;
  replayDecision?: SdkTurnLostReplayDecision;
} = {}): ProviderError {
  const sessionKey = options.sessionKey ?? 'deck_test_brain';
  return {
    code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
    message: 'lost turn',
    recoverable: true,
    details: {
      reason: SDK_TURN_LOST_RECOVERY_REASON,
      localSessionKey: options.localSessionKey ?? sessionKey,
      ...(options.sessionName !== null ? { sessionName: options.sessionName ?? sessionKey } : {}),
      providerId: 'codex',
      providerSessionId: options.providerSessionId ?? 'sess-1',
      codexThreadId: 'thread-1',
      codexTurnId: 'turn-1',
      activityGeneration: options.generation ?? {
        scope: 'session',
        sessionName: sessionKey,
        generation: 1,
      },
      heartbeatFailureCount: 1,
      classifier: options.classifier ?? 'idle_missing_turn',
      recoveryAttemptId: 'recovery-1',
      correlationId: 'corr-1',
      replayDecision: options.replayDecision ?? 'pending',
    },
  };
}

const defaultConfig: SessionConfig = { sessionKey: 'deck_test_brain' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const flushDispatch = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('transport restore snapshot propagation', () => {
  it('notifies automation only after the restored record and authority are committed', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/agent/session-manager.ts'), 'utf8');
    const upsert = source.indexOf('upsertSession(restoredRecord);');
    const authority = source.indexOf('refreshRestoreAuthority(persistedRestoredRecord);', upsert);
    const committed = source.indexOf('restoreCommitted = true;', authority);
    const snapshotNotification = source.indexOf('emitTransportSessionRestored(s.name);', committed);
    const persistence = source.indexOf('emitSessionPersist(persistedRestoredRecord, s.name);', snapshotNotification);

    expect(upsert).toBeGreaterThan(-1);
    expect(authority).toBeGreaterThan(upsert);
    expect(committed).toBeGreaterThan(authority);
    expect(snapshotNotification).toBeGreaterThan(committed);
    expect(persistence).toBeGreaterThan(snapshotNotification);
  });
});

const waitForProviderSendCount = async (provider: ReturnType<typeof makeMockProvider>['provider'], count: number) => {
  const send = provider.send as ReturnType<typeof vi.fn>;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await flushDispatch();
    if (send.mock.calls.length >= count) return;
    await sleep(10);
  }
  expect(send.mock.calls.length).toBeGreaterThanOrEqual(count);
};

const waitForBootstrapResolverCount = async (resolvers: Array<() => void>, count: number) => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await flushDispatch();
    if (resolvers.length >= count) return;
    await sleep(10);
  }
  expect(resolvers.length).toBeGreaterThanOrEqual(count);
};


// ── Tests ──────────────────────────────────────────────────────────────────────

const trackedRuntimes = new Set<BaseTransportSessionRuntime>();

class TransportSessionRuntime extends BaseTransportSessionRuntime {
  constructor(...args: ConstructorParameters<typeof BaseTransportSessionRuntime>) {
    super(...args);
    trackedRuntimes.add(this);
  }
}

describe('TransportSessionRuntime', () => {
  let mock: ReturnType<typeof makeMockProvider>;
  let runtime: TransportSessionRuntime;

  beforeEach(async () => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    timelineEmitterEmitMock.mockReset();
    searchLocalMemoryMock.mockReset();
    searchLocalMemorySemanticMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([]);
    resetAllSummarySyncHistories();
    setContextModelRuntimeConfig(null);
    mock = makeMockProvider();
    runtime = new TransportSessionRuntime(mock.provider, 'deck_test_brain');
    await runtime.initialize(defaultConfig);
  });

  afterEach(async () => {
    vi.useRealTimers();
    const runtimes = [...trackedRuntimes];
    trackedRuntimes.clear();
    await Promise.allSettled(runtimes.map((rt) => rt.kill()));
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    vi.unstubAllEnvs();
  });

  it('type is transport', () => {
    expect(runtime.type).toBe(RUNTIME_TYPES.TRANSPORT);
  });

  it('initialize() calls provider.createSession', async () => {
    expect(runtime.providerSessionId).toBe('sess-1');
    expect(mock.provider.createSession).toHaveBeenCalledWith({ ...defaultConfig, providerId: mock.provider.id });
    expect(defaultConfig).toEqual({ sessionKey: 'deck_test_brain' });
  });

  it('passes registered-node identity without minting a second capability credential', async () => {
    const restored = makeMockProvider('codex-sdk');
    const restoredRuntime = new TransportSessionRuntime(restored.provider, 'deck_restore_brain');
    await restoredRuntime.initialize({
      sessionKey: 'restore-route',
      sessionName: 'deck_restore_brain',
      providerId: 'codex-sdk',
      serverId: 'server-1',
    });

    // The common SDK boundary now enriches each managed session. Keep this
    // exact, including the env allowlist: no second credential may be minted.
    expect(restored.provider.createSession).toHaveBeenCalledWith({
      sessionKey: 'restore-route',
      sessionName: 'deck_restore_brain',
      providerId: 'codex-sdk',
      serverId: 'server-1',
      env: {
        [IMCODES_SESSION_ENV]: 'deck_restore_brain',
        [MEMORY_MCP_ENV_KEYS.SESSION_NAME]: 'deck_restore_brain',
        [MEMORY_MCP_ENV_KEYS.PROJECT_NAME]: 'restore',
        [MEMORY_MCP_ENV_KEYS.PROVIDER_ID]: 'codex-sdk',
        [MEMORY_MCP_ENV_KEYS.SERVER_ID]: 'server-1',
        [MEMORY_MCP_ENV_KEYS.USER_ID]: LEGACY_DAEMON_LOCAL_USER_ID,
        [MEMORY_MCP_ENV_KEYS.TOOL_CATALOG_MODE]: MCP_TOOL_CATALOG_MODES.STATIC_FULL,
      },
    });
    await restoredRuntime.kill();
  });

  it('send() throws if not initialized', () => {
    const fresh = new TransportSessionRuntime(mock.provider, 'x');
    expect(() => fresh.send('hi')).toThrow(/not initialized/i);
  });

  // Regression: the daemon drains the transport resend queue from this hook so
  // messages enqueued while the runtime was not yet ready (notably Auto-Deliver
  // prompts that took the `missing_transport_runtime` resend path) get delivered
  // instead of sitting in resend until the next restart.
  describe('onProviderSessionReady (transport resend-drain hook)', () => {
    it('fires after initialize() once the provider session is bound and send-ready', async () => {
      const fresh = new TransportSessionRuntime(mock.provider, 'deck_test_ready');
      let fired = false;
      let sessionIdAtFire: string | null = null;
      fresh.onProviderSessionReady = () => {
        fired = true;
        // Must observe a bound providerSessionId — the daemon's drain calls
        // runtime.send() synchronously, which throws if not yet initialized.
        sessionIdAtFire = fresh.providerSessionId;
      };
      expect(fired).toBe(false);
      await fresh.initialize(defaultConfig);
      expect(fired).toBe(true);
      expect(sessionIdAtFire).toBe('sess-1');
    });

    it('initialize() succeeds when no ready callback is registered', async () => {
      const fresh = new TransportSessionRuntime(mock.provider, 'deck_test_nocb');
      await expect(fresh.initialize(defaultConfig)).resolves.toBeUndefined();
      expect(fresh.providerSessionId).toBe('sess-1');
    });

    it('setProviderSessionId fires the hook only on the null→set transition', () => {
      const fresh = new TransportSessionRuntime(mock.provider, 'deck_test_setid');
      let fireCount = 0;
      fresh.onProviderSessionReady = () => { fireCount += 1; };
      fresh.setProviderSessionId('restored-1');
      expect(fireCount).toBe(1);
      // Already set → no transition → no re-fire (avoids redundant drains).
      fresh.setProviderSessionId('restored-2');
      expect(fireCount).toBe(1);
    });

    it('swallows a throwing ready callback so initialize() still resolves', async () => {
      const fresh = new TransportSessionRuntime(mock.provider, 'deck_test_throw');
      fresh.onProviderSessionReady = () => { throw new Error('boom'); };
      await expect(fresh.initialize(defaultConfig)).resolves.toBeUndefined();
      expect(fresh.providerSessionId).toBe('sess-1');
    });
  });

  it('send() returns "sent" when idle', async () => {
    expect(runtime.send('hi')).toBe('sent');
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      userMessage: 'hi',
      assembledMessage: 'hi',
      systemText: expect.stringContaining(MCP_MEMORY_SEARCH_SYSTEM_GUIDANCE),
    }));
  });

  it('send() returns "queued" when busy', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    expect(runtime.send('second', 'msg-queued-2')).toBe('queued');
    expect(runtime.pendingCount).toBe(1);
    expect(runtime.pendingMessages).toEqual(['second']);
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-queued-2', text: 'second' },
    ]);
    // provider.send called only once (for first message)
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
  });

  it('delivers a delegation reply into an active provider turn without joining the ordinary queue', async () => {
    const mock = makeMockProvider();
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_test_brain');
    await runtime.initialize(defaultConfig);
    runtime.send('foreground work', 'foreground-1');
    await flushDispatch();

    const result = await runtime.deliverDelegationNotification({
      notificationId: 'notify-1',
      delegationId: 'delegation-1',
      sourceSessionName: 'deck_sub_auditor',
      text: 'audit complete',
    });

    expect(result).toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      notificationId: 'notify-1',
      delegationId: 'delegation-1',
      text: 'audit complete',
      deliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.DELEGATION_REPLY,
    }));
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('does not start a delegation notify until provider.send has admitted the original prompt', async () => {
    const mock = makeMockProvider();
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    let confirmProviderAdmission!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmProviderAdmission = resolve;
    }));
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_test_brain');
    await runtime.initialize(defaultConfig);
    runtime.send('A', 'foreground-delegation-starting');
    await waitForProviderSendCount(mock.provider, 1);

    const notification = {
      notificationId: 'notify-before-admission',
      delegationId: 'delegation-before-admission',
      sourceSessionName: 'deck_sub_auditor',
      text: 'B',
    };
    await expect(runtime.deliverDelegationNotification(notification))
      .resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();

    confirmProviderAdmission();
    await flushDispatch();
    await expect(runtime.deliverDelegationNotification(notification))
      .resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
  });

  it('fails closed instead of queueing when a busy provider has no native delegation notification', async () => {
    const mock = makeMockProvider();
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.UNSUPPORTED;
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_test_brain');
    await runtime.initialize(defaultConfig);
    runtime.send('foreground work', 'foreground-2');
    await flushDispatch();

    const result = await runtime.deliverDelegationNotification({
      notificationId: 'notify-2',
      delegationId: 'delegation-2',
      sourceSessionName: 'deck_sub_auditor',
      text: 'audit complete',
    });

    expect(result).toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED);
    expect(runtime.pendingEntries).toEqual([]);
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
  });

  it('bounds a wedged active delegation notification so the durable ingress can retry it', async () => {
    const mock = makeMockProvider();
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn(() => new Promise(() => {}));
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_test_brain');
    await runtime.initialize(defaultConfig);
    runtime.send('foreground work', 'foreground-wedged-notification');
    await flushDispatch();
    vi.useFakeTimers();

    const delivery = runtime.deliverDelegationNotification({
      notificationId: 'notify-wedged',
      delegationId: 'delegation-wedged',
      sourceSessionName: 'deck_sub_auditor',
      text: 'audit complete',
    });
    let settled = false;
    void delivery.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(delivery).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('does not start an idle retry while a timed-out provider admission can still succeed', async () => {
    const mock = makeMockProvider();
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    let finishAdmission!: (result: typeof AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED) => void;
    mock.provider.notifyActiveDelegation = vi.fn(() => new Promise((resolve) => {
      finishAdmission = resolve;
    }));
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_test_brain');
    await runtime.initialize(defaultConfig);
    runtime.send('foreground work', 'foreground-late-admission');
    await flushDispatch();
    vi.useFakeTimers();
    const notification = {
      notificationId: 'notify-late-admission',
      delegationId: 'delegation-late-admission',
      sourceSessionName: 'deck_sub_auditor',
      text: 'audit complete',
    };

    const first = runtime.deliverDelegationNotification(notification);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(first).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();

    // A settles while the provider's B write remains unresolved. The durable
    // retry must rejoin the same admission instead of starting an idle turn.
    mock.fireComplete('sess-1');
    await Promise.resolve();
    const retryWhilePending = runtime.deliverDelegationNotification(notification);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(retryWhilePending).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    expect(mock.provider.send).toHaveBeenCalledOnce();
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();

    finishAdmission(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    await Promise.resolve();
    await expect(runtime.deliverDelegationNotification(notification))
      .resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(mock.provider.send).toHaveBeenCalledOnce();
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
  });

  it('retains all pending delegation authorities at capacity and rejects conflicting or distinct admissions', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-admission-capacity');
    await flushDispatch();

    const admissions = (runtime as any)._activeDelegationNotificationAdmissions as Map<string, {
      notification: {
        notificationId: string;
        delegationId: string;
        sourceSessionName: string;
        text: string;
      };
      promise: Promise<string>;
      status: 'pending' | 'delivered';
    }>;
    const unresolved = new Promise<string>(() => {});
    for (let index = 0; index < 512; index += 1) {
      const notificationId = `pending-capacity-${index}`;
      admissions.set(notificationId, {
        notification: {
          notificationId,
          delegationId: `delegation-capacity-${index}`,
          sourceSessionName: 'deck_sub_capacity',
          text: `pending ${index}`,
        },
        promise: unresolved,
        status: 'pending',
      });
    }
    vi.useFakeTimers();

    const samePending = runtime.deliverDelegationNotification({
      notificationId: 'pending-capacity-0',
      delegationId: 'delegation-capacity-0',
      sourceSessionName: 'deck_sub_capacity',
      text: 'pending 0',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(samePending).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);

    await expect(runtime.deliverDelegationNotification({
      notificationId: 'pending-capacity-0',
      delegationId: 'delegation-capacity-0',
      sourceSessionName: 'deck_sub_capacity',
      text: 'changed immutable content',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    await expect(runtime.deliverDelegationNotification({
      notificationId: 'pending-capacity-512',
      delegationId: 'delegation-capacity-512',
      sourceSessionName: 'deck_sub_capacity',
      text: 'distinct admission beyond capacity',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);

    expect(admissions.size).toBe(512);
    expect(admissions.get('pending-capacity-0')?.notification.text).toBe('pending 0');
    expect(admissions.has('pending-capacity-512')).toBe(false);
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
  });

  it('prunes only delivered delegation tombstones before admitting new work at capacity', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-tombstone-capacity');
    await flushDispatch();

    const admissions = (runtime as any)._activeDelegationNotificationAdmissions as Map<string, {
      notification: {
        notificationId: string;
        delegationId: string;
        sourceSessionName: string;
        text: string;
      };
      promise: Promise<string>;
      status: 'pending' | 'delivered';
    }>;
    for (let index = 0; index < 512; index += 1) {
      const notificationId = `delivered-capacity-${index}`;
      admissions.set(notificationId, {
        notification: {
          notificationId,
          delegationId: `delegation-delivered-${index}`,
          sourceSessionName: 'deck_sub_capacity',
          text: `delivered ${index}`,
        },
        promise: Promise.resolve(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED),
        status: 'delivered',
      });
    }

    await expect(runtime.deliverDelegationNotification({
      notificationId: 'new-after-delivered-capacity',
      delegationId: 'delegation-new-after-capacity',
      sourceSessionName: 'deck_sub_capacity',
      text: 'new work after delivered tombstones',
    })).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    await Promise.resolve();

    expect(admissions.size).toBe(512);
    expect(admissions.has('delivered-capacity-0')).toBe(false);
    expect(admissions.get('new-after-delivered-capacity')?.status).toBe('delivered');
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
  });

  it('appends selected queued messages into the active turn without cancelling or draining the rest', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-append');
    await flushDispatch();
    expect(runtime.send('append first', 'queued-append-1')).toBe('queued');
    expect(runtime.send('leave second queued', 'queued-append-2')).toBe('queued');

    const result = await runtime.appendPendingMessagesToActiveTurn(['queued-append-1'], 'append-command-1');

    expect(result.status).toBe('delivered');
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      notificationId: 'append-command-1',
      sourceSessionName: 'deck_test_brain',
      text: 'append first',
      deliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
    }));
    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'queued-append-2', text: 'leave second queued' },
    ]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'queued-append-2', text: 'leave second queued' }),
    ]);
    if (result.status === 'delivered') {
      expect(result.deliveryFacts).toEqual([
        expect.objectContaining({ clientMessageId: 'queued-append-1', deliveryFrameId: 'append-command-1' }),
      ]);
    }
  });

  it('revalidates a staged APPEND before provider admission and removes a stale control row', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-stale-append');
    await flushDispatch();
    let admit = true;
    runtime.pendingDrainAdmission = (entry) => (
      !entry.clientMessageId.startsWith('supervision-implementation-heartbeat:') || admit
    );
    expect(runtime.send(
      'continue exact assignment',
      'supervision-implementation-heartbeat:asg_stale:queued',
    )).toBe('queued');
    admit = false;

    await expect(runtime.appendPendingMessagesToActiveTurn(
      ['supervision-implementation-heartbeat:asg_stale:queued'],
      'stale-append-admission',
    )).resolves.toEqual({ status: 'rejected' });
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
    expect(getTransportQueueStore().hasDeliveryTombstone(
      'deck_test_brain', 'supervision-implementation-heartbeat:asg_stale:queued',
    )).toBe(false);
  });

  it('retains a temporarily unauthorized APPEND for retry without delivery evidence', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    let confirmProviderAdmission!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmProviderAdmission = resolve;
    }));
    runtime.send('foreground work', 'foreground-retry-append');
    await waitForProviderSendCount(mock.provider, 1);
    let admission: 'authorized' | 'retry' = 'authorized';
    runtime.pendingDrainAdmission = () => admission;
    expect(runtime.send('retry later', 'supervision-retry-control', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    admission = 'retry';
    confirmProviderAdmission();
    await flushDispatch();

    await expect(runtime.appendPendingMessagesToActiveTurn(
      ['supervision-retry-control'], 'retry-append-admission',
    )).resolves.toEqual({ status: 'retry' });
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'supervision-retry-control', text: 'retry later' },
    ]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries)
      .toEqual([expect.objectContaining({ clientMessageId: 'supervision-retry-control' })]);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'supervision-retry-control'))
      .toBe(false);
  });

  it('append dispatches the pending queue as a fresh turn instead of erroring "stale" once no turn is active (owner report: append/append-all kept failing "The active turn already finished" against a queue the runtime never drained)', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-crash-turn');
    await waitForProviderSendCount(mock.provider, 1);
    expect(runtime.send('queued behind crash', 'queued-after-crash-append')).toBe('queued');

    // A drain attempt during settlement can be transiently deferred (e.g. a
    // stale provider activity snapshot, or a supervision admission that is
    // not ready yet) -- force every drain admission to 'retry' while the
    // crash settles, so the queue is left populated with no active turn,
    // matching the exact shape append/append-all hit in production.
    runtime.pendingDrainAdmission = () => 'retry';
    mock.fireError('sess-1', { code: 'PROVIDER_ERROR', message: 'provider crashed', recoverable: false });
    await flushDispatch();
    expect(runtime.pendingCount).toBe(1);
    expect(runtime.getStatus()).not.toBe('running');

    // Once admission is normal again, append must not report a stale
    // "already finished" error -- it must dispatch the queue as a new turn.
    runtime.pendingDrainAdmission = () => 'authorized';
    const result = await runtime.appendPendingMessagesToActiveTurn(
      ['queued-after-crash-append'], 'append-after-crash', undefined, { allowDispatchAsNewTurn: true },
    );
    await flushDispatch();

    expect(result.status).toBe('dispatched_as_new_turn');
    expect(runtime.pendingCount).toBe(0);
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
  });

  describe('tool calls are owned by their turn (root cause of the 158 stuck queue: a late tool start left open_tool_call blocking forever)', () => {
    const IDLE_SNAPSHOT = () => ({
      status: 'current', activeWorkCount: 0, activeToolCount: 0, busyReasons: [] as string[], updatedAt: Date.now(),
    });
    const hasOpenToolReason = () => runtime.getDiagnosticSnapshot().busyReasons.includes('open_tool_call');
    const lateToolStart = (id: string) => mock.fireTool('sess-1', { id, name: 'Bash', status: 'running' });
    const sentTexts = () => (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => (call[1] as { userMessage?: string }).userMessage ?? '');
    const syntheticTerminals = (toolCallId: string) => timelineEmitterEmitMock.mock.calls.filter(
      (call) => call[1] === 'tool.result' && (call[2] as { toolCallId?: string }).toolCallId === toolCallId,
    );

    beforeEach(() => {
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    });

    const SETTLE_PATHS: Array<[string, () => Promise<void> | void]> = [
      ['provider completion', () => { mock.fireComplete('sess-1'); }],
      ['non-recoverable provider error', () => { mock.fireError('sess-1', { code: 'PROVIDER_ERROR', message: 'boom', recoverable: false }); }],
      ['recoverable provider error', () => { mock.fireError('sess-1', { code: 'PROVIDER_ERROR', message: 'blip', recoverable: true }); }],
      ['provider CANCELLED error', () => { mock.fireError('sess-1', { code: 'CANCELLED', message: 'cancelled', recoverable: true }); }],
      ['user stop', async () => { await runtime.cancel(); }],
      ['external completion', () => { runtime.settleActiveDispatchFromExternalCompletion('test-marker'); }],
    ];

    describe.each([
      ['a provider without an activity snapshot', undefined],
      ['a provider with an activity snapshot (claude-code-sdk / codex-sdk style)', IDLE_SNAPSHOT],
    ])('%s', (_label, snapshot) => {
      beforeEach(() => {
        if (snapshot) (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(snapshot) as never;
      });

      it.each(SETTLE_PATHS)('%s: its tool calls end with the turn, a late tool start cannot reopen one, and the queue is free', async (_name, settle) => {
        runtime.send('first turn', 'turn-1');
        await waitForProviderSendCount(mock.provider, 1);
        mock.fireTool('sess-1', { id: 'owned-tool', name: 'Bash', status: 'running' });
        expect(hasOpenToolReason()).toBe(true);

        await settle();
        await flushDispatch();

        expect(hasOpenToolReason()).toBe(false);
        expect(runtime.getDiagnosticSnapshot().activeToolCount).toBe(0);
        expect(syntheticTerminals('owned-tool').length).toBeGreaterThan(0);

        // Several late callbacks from the settled turn arrive back to back.
        lateToolStart('late-1');
        lateToolStart('late-2');
        expect(hasOpenToolReason()).toBe(false);
        expect(runtime.getDiagnosticSnapshot().blockingWorkCount).toBe(0);
        // The timeline already showed them running; each is ended exactly once there.
        expect(syntheticTerminals('late-1')).toHaveLength(1);
        expect(syntheticTerminals('late-2')).toHaveLength(1);
        expect(syntheticTerminals('late-1')[0]![2]).toMatchObject({ terminalStatus: 'stale', terminalReason: 'provider_stale' });

        // The session-level queue is free: a new message dispatches at once,
        // with no append and no reconciliation involved.
        const before = sentTexts().length;
        expect(runtime.send('after the late events', 'after-1')).toBe('sent');
        await flushDispatch();
        expect(sentTexts().length).toBe(before + 1);
        expect(sentTexts().at(-1)).toContain('after the late events');
      });
    });

    it('a provider rejecting the send ends the tool calls its turn opened', async () => {
      let rejectSend!: (error: unknown) => void;
      (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise((_, reject) => { rejectSend = reject; }));
      runtime.send('doomed turn', 'doomed-1');
      await waitForProviderSendCount(mock.provider, 1);
      mock.fireTool('sess-1', { id: 'doomed-tool', name: 'Bash', status: 'running' });
      expect(hasOpenToolReason()).toBe(true);

      rejectSend({ code: 'PROVIDER_ERROR', message: 'send rejected', recoverable: false });
      await flushDispatch();

      expect(hasOpenToolReason()).toBe(false);
      lateToolStart('late-after-reject');
      expect(hasOpenToolReason()).toBe(false);
      expect(runtime.getDiagnosticSnapshot().blockingWorkCount).toBe(0);
    });

    it('kill ends the tool calls it abandons', async () => {
      runtime.send('turn to kill', 'kill-1');
      await waitForProviderSendCount(mock.provider, 1);
      mock.fireTool('sess-1', { id: 'kill-tool', name: 'Bash', status: 'running' });
      await runtime.kill();
      expect(hasOpenToolReason()).toBe(false);
    });

    it('blocking work dropping to zero drains the queue by itself: nothing external has to nudge it', async () => {
      runtime.send('long turn', 'turn-drain');
      await waitForProviderSendCount(mock.provider, 1);
      mock.fireTool('sess-1', { id: 'busy-tool', name: 'Bash', status: 'running' });
      expect(runtime.send('queued while busy', 'q-while-busy')).toBe('queued');
      expect(mock.provider.send).toHaveBeenCalledTimes(1);

      mock.fireComplete('sess-1'); // the only event: no further send, append or sweep
      await waitForProviderSendCount(mock.provider, 2);

      expect(sentTexts()[1]).toContain('queued while busy');
      expect(runtime.pendingCount).toBe(0);
    });

    it('a tool still running inside an in-flight turn keeps the queue waiting (not mistaken for a settled turn)', async () => {
      runtime.send('long running tool turn', 'turn-long');
      await waitForProviderSendCount(mock.provider, 1);
      mock.fireTool('sess-1', { id: 'long-tool', name: 'Bash', status: 'running' });
      expect(runtime.send('must wait for the turn', 'q-long')).toBe('queued');

      // Sweeps, idle-drain ticks and an unrelated stray callback do not close it.
      expect(runtime.drainPendingIfIdle('transport-queue-diagnostics')).toBe(false);
      mock.fireDelta('sess-1');
      expect(hasOpenToolReason()).toBe(true);
      expect(mock.provider.send).toHaveBeenCalledTimes(1);
      expect(runtime.pendingEntries).toEqual([{ clientMessageId: 'q-long', text: 'must wait for the turn' }]);

      // The tool finishing does not end the turn; only the turn's settlement frees the queue.
      mock.fireTool('sess-1', { id: 'long-tool', name: 'Bash', status: 'complete' });
      expect(mock.provider.send).toHaveBeenCalledTimes(1);
      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);
      expect(sentTexts()[1]).toContain('must wait for the turn');
    });

    it('a provider-initiated turn (provider snapshot reports live work, no local dispatch) is neither closed nor bypassed', async () => {
      mock.provider.getActiveWorkSnapshot = vi.fn(() => ({
        status: 'current', activeWorkCount: 1, activeToolCount: 1, busyReasons: ['provider_tool_item'], updatedAt: Date.now(),
      })) as never;

      lateToolStart('provider-owned-tool');

      // Not tracked by the runtime and not terminated on the timeline (the
      // provider will send its own end event) ...
      expect(syntheticTerminals('provider-owned-tool')).toHaveLength(0);
      // ... while the provider's own snapshot keeps the queue waiting.
      expect(runtime.send('wait for the provider turn', 'q-provider')).toBe('queued');
      expect(mock.provider.send).not.toHaveBeenCalled();
    });

    it('a tool start that lands after a NEW dispatch began belongs to that turn and ends with it', async () => {
      runtime.send('first turn', 'turn-a');
      await waitForProviderSendCount(mock.provider, 1);
      mock.fireComplete('sess-1');
      await flushDispatch();
      runtime.send('second turn', 'turn-b');
      await waitForProviderSendCount(mock.provider, 2);
      // Provider callbacks are not dispatch-scoped, so this is attributed to the
      // turn now in flight -- bounded by that turn's lifetime, never forever.
      lateToolStart('straggler');
      expect(hasOpenToolReason()).toBe(true);
      mock.fireComplete('sess-1');
      await flushDispatch();
      expect(hasOpenToolReason()).toBe(false);
      expect(runtime.getDiagnosticSnapshot().blockingWorkCount).toBe(0);
    });

    describe('user appends no longer need any reconciliation', () => {
      it('after a settled turn with late tool events, every row goes out exactly once and in FIFO order with no append at all', async () => {
        runtime.send('first turn', 'turn-1');
        await waitForProviderSendCount(mock.provider, 1);
        mock.fireComplete('sess-1');
        await flushDispatch();
        lateToolStart('late-tool');

        expect(runtime.send('row one', 'r-1')).toBe('sent'); // the session is free: no queueing
        await flushDispatch();
        expect(runtime.send('row two', 'r-2')).toBe('queued');
        expect(runtime.send('row three', 'r-3')).toBe('queued');
        mock.fireComplete('sess-1'); // the settle drains the rest
        await flushDispatch();

        const delivered = sentTexts().slice(1).join('\n\n');
        expect(delivered.match(/row one/g)).toHaveLength(1);
        expect(delivered.match(/row two/g)).toHaveLength(1);
        expect(delivered.match(/row three/g)).toHaveLength(1);
        expect(delivered.indexOf('row one')).toBeLessThan(delivered.indexOf('row two'));
        expect(delivered.indexOf('row two')).toBeLessThan(delivered.indexOf('row three'));
        expect(runtime.pendingCount).toBe(0);
      });

      it('does not start a second turn while this runtime still owns an unsettled dispatch (pre-admission window): deferred, delivered once after it settles', async () => {
        runtime.send('foreground work', 'foreground-inflight');
        await waitForProviderSendCount(mock.provider, 1);
        expect(runtime.send('queued behind work', 'q-inflight')).toBe('queued');

        const result = await runtime.appendPendingMessagesToActiveTurn(
          ['q-inflight'], 'append-inflight', undefined, { allowDispatchAsNewTurn: true },
        );

        expect(result).toEqual({ status: 'deferred' });
        expect(mock.provider.send).toHaveBeenCalledTimes(1);
        expect(runtime.pendingEntries).toEqual([{ clientMessageId: 'q-inflight', text: 'queued behind work' }]);
        mock.fireComplete('sess-1');
        await waitForProviderSendCount(mock.provider, 2);
        expect(sentTexts()[1]).toContain('queued behind work');
        expect(runtime.pendingCount).toBe(0);
      });

      it('keeps the internal scheduled-flush contract: without the opt-in a stale provider still defers, nothing is force-dispatched', async () => {
        runtime.send('foreground work', 'foreground-internal');
        await waitForProviderSendCount(mock.provider, 1);
        expect(runtime.send('internal flush row', 'q-internal')).toBe('queued');

        const result = await runtime.appendPendingMessagesToActiveTurn(['q-internal'], 'append-internal');

        expect(result).toEqual({ status: 'stale' });
        expect(mock.provider.send).toHaveBeenCalledTimes(1);
        expect(runtime.pendingEntries).toEqual([{ clientMessageId: 'q-internal', text: 'internal flush row' }]);
      });

      it('still reports unsupported (and keeps the queue) when the provider cannot append, even with the opt-in', async () => {
        mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED);
        runtime.send('foreground work', 'foreground-unsupported');
        await waitForProviderSendCount(mock.provider, 1);
        expect(runtime.send('stays queued', 'q-unsupported')).toBe('queued');

        const result = await runtime.appendPendingMessagesToActiveTurn(
          ['q-unsupported'], 'append-unsupported', undefined, { allowDispatchAsNewTurn: true },
        );

        expect(result).toEqual({ status: 'unsupported' });
        expect(mock.provider.send).toHaveBeenCalledTimes(1);
        expect(runtime.pendingEntries).toEqual([{ clientMessageId: 'q-unsupported', text: 'stays queued' }]);
      });

      it('does not dispatch attachment rows as a new turn on this path', async () => {
        mock.provider.capabilities.attachments = true;
        runtime.send('foreground work', 'foreground-attach');
        await waitForProviderSendCount(mock.provider, 1);
        expect(runtime.send('has attachment', 'q-attach', [
          { id: 'att-1', daemonPath: '/tmp/a.png', mime: 'image/png' } as never,
        ])).toBe('queued');

        const result = await runtime.appendPendingMessagesToActiveTurn(
          ['q-attach'], 'append-attach', undefined, { allowDispatchAsNewTurn: true },
        );

        expect(result.status).toBe('attachments_unsupported');
        expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
        expect(mock.provider.send).toHaveBeenCalledTimes(1);
        expect(runtime.pendingEntries).toHaveLength(1);
      });
    });
  });

  it('keeps a retry supervision row durable without blocking a trailing ordinary message, repeated ticks, or recovery', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    let confirmProviderAdmission!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmProviderAdmission = resolve;
    }));
    runtime.send('foreground work', 'foreground-retry-hol');
    await waitForProviderSendCount(mock.provider, 1);

    let authority: 'authorized' | 'retry' = 'authorized';
    runtime.pendingDrainAdmission = (entry) => (
      entry.clientMessageId === 'supervision-retry-hol' ? authority : 'authorized'
    );
    expect(runtime.send('transient supervision wake', 'supervision-retry-hol', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    authority = 'retry';
    expect(runtime.send('ordinary user message', 'ordinary-after-retry')).toBe('queued');

    confirmProviderAdmission();
    await flushDispatch();
    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1]?.[1]).toMatchObject({
      userMessage: 'ordinary user message',
    });
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'supervision-retry-hol', text: 'transient supervision wake' },
    ]);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'supervision-retry-hol'))
      .toBe(false);

    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.drainPendingIfIdle('retry-authority-tick-1')).toBe(false);
    expect(runtime.drainPendingIfIdle('retry-authority-tick-2')).toBe(false);
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'supervision-retry-hol'))
      .toBe(false);

    authority = 'authorized';
    expect(runtime.drainPendingIfIdle('retry-authority-recovered')).toBe(true);
    await waitForProviderSendCount(mock.provider, 3);
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[2]?.[1]).toMatchObject({
      userMessage: 'transient supervision wake',
    });
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('bounds automatic authority retry ticks with capped backoff and permits a later authoritative recovery', async () => {
    let confirmProviderAdmission!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmProviderAdmission = resolve;
    }));
    expect(runtime.send('foreground', 'authority-budget-foreground')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    vi.useFakeTimers();

    let authority: 'authorized' | 'retry' = 'authorized';
    const admission = vi.fn((entry: { clientMessageId: string }) => (
      entry.clientMessageId === 'authority-budget-control' ? authority : 'authorized'
    ));
    runtime.pendingDrainAdmission = admission;
    expect(runtime.send('retry with backoff', 'authority-budget-control')).toBe('queued');
    authority = 'retry';
    confirmProviderAdmission();
    await Promise.resolve();
    await Promise.resolve();
    mock.fireComplete('sess-1');
    await Promise.resolve();

    await vi.runAllTimersAsync();
    const internal = runtime as unknown as {
      _pendingAuthorityRetryAttempts: Map<string, number>;
      _pendingAuthorityRetryTimer: ReturnType<typeof setTimeout> | null;
    };
    expect(internal._pendingAuthorityRetryAttempts.get('authority-budget-control')).toBe(6);
    expect(internal._pendingAuthorityRetryTimer).toBeNull();
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'authority-budget-control', text: 'retry with backoff' },
    ]);
    expect(mock.provider.send).toHaveBeenCalledOnce();
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'authority-budget-control'))
      .toBe(false);

    authority = 'authorized';
    expect(runtime.drainPendingIfIdle('authority-budget-recovered')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('rejects a stale direct heartbeat at the final runtime edge without touching provider or queue', () => {
    runtime.pendingDrainAdmission = (entry) => (
      !entry.clientMessageId.startsWith('supervision-implementation-heartbeat:')
    );
    expect(() => runtime.send(
      'stale direct continuation',
      'supervision-implementation-heartbeat:asg_stale:direct',
    )).toThrow('transport message authority rejected before dispatch');
    expect(mock.provider.send).not.toHaveBeenCalled();
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
  });


  it('directly appends an external MCP message without creating a pending queue row', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-mcp-append');
    await flushDispatch();

    const result = await runtime.appendExternalMessageToActiveTurn('peer update', 'send_message_peer_1');

    expect(result).toBe('queued');
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', {
      notificationId: 'send_message_peer_1',
      delegationId: 'mcp-append:send_message_peer_1',
      sourceSessionName: 'deck_test_brain',
      text: 'peer update',
      deliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
    });
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
  });


  it.each([
    ['delegation completion', 'delegation-reply-real-queue', 'delegation completed'],
    ['automatic-audit wake', 'automatic-audit-wake-real-queue', 'automatic audit needs attention'],
  ] as const)('production-shaped real runtime + real queue appends %s exactly once across duplicate/replay', async (
    _kind, messageId, text,
  ) => {
    clearAllResend();
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground parked turn', `foreground-${messageId}`);
    await waitForProviderSendCount(mock.provider, 1);
    const row = {
      text, commandId: messageId, clientMessageId: messageId,
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true, queuedAt: Date.now(),
    } as const;
    expect(enqueueResend('deck_test_brain', row).accepted).toBe(true);
    // A producer replay before drain binds to the same durable row.
    expect(enqueueResend('deck_test_brain', row).accepted).toBe(true);

    await expect(drainResend('deck_test_brain', (entry, ownership) => (
      deliverTransportResendEntry(runtime, entry, ownership)
    ))).resolves.toBe(1);
    await vi.waitFor(() => expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce());
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      notificationId: messageId,
      text,
    }));
    await expect(drainResend('deck_test_brain', (entry, ownership) => (
      deliverTransportResendEntry(runtime, entry, ownership)
    ))).resolves.toBe(0);
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
  });

  it('transfers a multi-row ordinary resend batch into the runtime exactly once without SQLite restaging', async () => {
    clearAllResend();
    let confirmForegroundAdmission!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmForegroundAdmission = resolve;
    }));
    expect(runtime.send('foreground ordinary transfer', 'foreground-ordinary-transfer')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);

    const rows = [
      { id: 'ordinary-transfer-1', text: 'ordinary transfer one' },
      { id: 'ordinary-transfer-2', text: 'ordinary transfer two' },
      { id: 'ordinary-transfer-3', text: 'ordinary transfer three' },
    ];
    for (const row of rows) {
      expect(enqueueResend('deck_test_brain', {
        text: row.text, commandId: `command-${row.id}`, clientMessageId: row.id, queuedAt: Date.now(),
      }).accepted).toBe(true);
    }
    const ownerships: Array<{ clientMessageId: string; handoffId: string }> = [];
    await expect(drainResend('deck_test_brain', (entry, ownership) => {
      ownerships.push(ownership);
      return deliverTransportResendEntry(runtime, entry, ownership);
    })).resolves.toBe(3);

    expect(ownerships.map((ownership) => ownership.clientMessageId)).toEqual(rows.map((row) => row.id));
    expect(new Set(ownerships.map((ownership) => ownership.handoffId))).toHaveLength(1);
    expect(runtime.pendingEntries).toEqual(rows.map((row) => ({
      clientMessageId: row.id, text: row.text,
    })));
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries)
      .toEqual(rows.map((row) => expect.objectContaining({
        clientMessageId: row.id, status: 'handoff_inflight',
      })));
    // This was R8's duplicate edge: a queued durable row was rehydrated even
    // though the dispatcher had already staged it in the live runtime.
    expect(runtime.rehydratePendingFromStore()).toBe(0);
    expect(runtime.pendingEntries).toHaveLength(3);

    confirmForegroundAdmission();
    await flushDispatch();
    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1]?.[1]).toMatchObject({
      userMessage: rows.map((row) => row.text).join('\n\n'),
    });
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
    for (const row of rows) {
      expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', row.id)).toBe(true);
    }
  });

  it('transfers a multi-row APPEND resend batch exactly once across producer replay and repeated drain', async () => {
    clearAllResend();
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(runtime.send('foreground append transfer', 'foreground-append-transfer')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);

    const rows = [
      { id: 'append-transfer-1', text: 'append transfer one' },
      { id: 'append-transfer-2', text: 'append transfer two' },
      { id: 'append-transfer-3', text: 'append transfer three' },
    ];
    for (const row of rows) {
      const entry = {
        text: row.text, commandId: `command-${row.id}`, clientMessageId: row.id,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        timelineCommitted: true, queuedAt: Date.now(),
      } as const;
      expect(enqueueResend('deck_test_brain', entry).accepted).toBe(true);
      expect(enqueueResend('deck_test_brain', entry).accepted).toBe(true);
    }
    const ownerships: Array<{ clientMessageId: string; handoffId: string }> = [];
    await expect(drainResend('deck_test_brain', (entry, ownership) => {
      ownerships.push(ownership);
      return deliverTransportResendEntry(runtime, entry, ownership);
    })).resolves.toBe(3);

    await vi.waitFor(() => expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(3));
    expect(ownerships.map((ownership) => ownership.clientMessageId)).toEqual(rows.map((row) => row.id));
    expect(new Set(ownerships.map((ownership) => ownership.handoffId))).toHaveLength(1);
    expect((mock.provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.map(
      ([, notification]) => (notification as { notificationId: string }).notificationId,
    )).toEqual(rows.map((row) => row.id));
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
    for (const row of rows) {
      expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', row.id)).toBe(true);
    }

    expect(runtime.rehydratePendingFromStore()).toBe(0);
    await expect(drainResend('deck_test_brain', (entry, ownership) => (
      deliverTransportResendEntry(runtime, entry, ownership)
    ))).resolves.toBe(0);
    await flushDispatch();
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(3);
  });

  it('fails closed when a resend handoff capability is applied to a different clientMessageId', () => {
    expect(() => runtime.send('mismatched ownership', 'message-owned-by-runtime', undefined, undefined, {
      queueHandoff: { clientMessageId: 'different-message', handoffId: 'handoff-mismatch' },
    })).toThrow('Transport queue handoff does not match clientMessageId');
    expect(mock.provider.send).not.toHaveBeenCalled();
    expect(runtime.pendingEntries).toEqual([]);
  });

  it.each([
    ['delegation completion', 'base-delegation-reply', 'delegation completed'],
    ['automatic-audit wake', 'base-automatic-audit-wake', 'automatic audit needs attention'],
  ] as const)('legacy non-APPEND delivery policy for %s stays parked after the fixed handoff release', async (
    _kind, messageId, text,
  ) => {
    clearAllResend();
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground parked turn', `foreground-${messageId}`);
    await waitForProviderSendCount(mock.provider, 1);
    expect(enqueueResend('deck_test_brain', {
      text, commandId: messageId, clientMessageId: messageId,
      timelineCommitted: true, queuedAt: Date.now(),
    }).accepted).toBe(true);

    await expect(drainResend('deck_test_brain', (entry, ownership) => (
      deliverTransportResendEntry(runtime, entry, ownership)
    ))).resolves.toBe(1);
    await flushDispatch();
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(runtime.pendingEntries).toEqual([{ clientMessageId: messageId, text }]);

    // This characterizes only the missing APPEND policy after R5's lease fix.
    // On the actual 8a4f8d98 base the outer resend lease is still held, so the
    // manual append attempt is `not_found`; the real RED is the paired test
    // above where notifyActiveDelegation remains at zero on base bytes.
    await expect(runtime.appendPendingMessagesToActiveTurn([messageId], `manual-${messageId}`))
      .resolves.toMatchObject({ status: 'delivered' });
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
  });

  it.each([
    AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE,
    AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED,
  ])('does not strand later native appends behind a refused admission (%s)', async (refusal) => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    let refuseFirst!: (result: typeof refusal) => void;
    mock.provider.notifyActiveDelegation = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { refuseFirst = resolve; }))
      .mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('long foreground turn', 'foreground-refused-append');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    expect(runtime.send('first refused', 'append-refused', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1);
    // A second request arrives while the first native admission owns the same
    // dispatch flush. The refusal must not silently drop this wake-up.
    expect(runtime.send('后续消息\n保持当前回合', 'append-after-refusal', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    refuseFirst(refusal);
    await flushDispatch();
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(2);
    expect(mock.provider.notifyActiveDelegation).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({
      notificationId: 'append-after-refusal', text: '后续消息\n保持当前回合',
    }));
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['append-refused']);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'append-after-refusal')).toBe(true);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'append-refused')).toBe(false);
  });

  it('Stop falls back to confirmed cancel while retaining the frozen queue ids and FIFO order', async () => {
    runtime.send('old turn', 'stop-old');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('B', 'stop-B');
    runtime.send('C', 'stop-C');
    let confirmStop!: () => void;
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => { confirmStop = resolve; }));
    const stopping = runtime.stopAndSendPendingMessages(['stop-C', 'stop-B'], 'stop-click');
    const duplicate = runtime.stopAndSendPendingMessages(['stop-C', 'stop-B'], 'stop-click-replayed');
    expect(duplicate).toBe(stopping);
    await flushDispatch();
    expect(mock.provider.cancel).toHaveBeenCalledOnce();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.send('new during stop', 'stop-D')).toBe('queued');
    await expect(runtime.stopAndSendPendingMessages(['stop-B', 'stop-C', 'stop-D'], 'second-click'))
      .resolves.toMatchObject({ status: 'retry' });
    confirmStop();
    await expect(stopping).resolves.toMatchObject({ status: 'stopped_and_dispatched' });
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({ userMessage: 'B\n\nC' }));
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-D']);
    await flushDispatch();
    await expect(runtime.stopAndSendPendingMessages(['stop-B', 'stop-C'], 'reconnect-click'))
      .resolves.toMatchObject({ status: 'already_delivered' });
    expect(mock.provider.cancel).toHaveBeenCalledOnce();
  });

  it.each(['provider', 'attachments', 'control', 'refused'] as const)('Stop preserves pending rows and uses real cancel for %s append refusal', async (reason) => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(reason === 'refused'
      ? AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE : AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    if (reason === 'provider') mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.UNSUPPORTED;
    if (reason === 'attachments') mock.provider.capabilities.attachments = true;
    runtime.send('old turn', 'stop-kind-old');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    const text = reason === 'control' ? '/compact' : '待发送\n不丢失';
    const attachments = reason === 'attachments' ? [{ id: 'fixture-owned', name: 'image.png', mimeType: 'image/png', path: '/owned/fixture.png' }] : undefined;
    runtime.send(text, 'stop-kind-B', attachments as never);
    await expect(runtime.stopAndSendPendingMessages(['stop-kind-B'], 'stop-kind-click'))
      .resolves.toMatchObject({ status: 'stopped_and_dispatched' });
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.cancel).toHaveBeenCalledOnce();
    expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({ userMessage: text,
      ...(attachments ? { attachments } : {}),
    }));
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'stop-kind-B')).toBe(true);
  });

  it('Stop keeps the old turn running only after actual native admission', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('old turn', 'stop-native-old');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('B', 'stop-native-B');
    await expect(runtime.stopAndSendPendingMessages(['stop-native-B'], 'stop-native-click'))
      .resolves.toMatchObject({ status: 'delivered' });
    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('Stop without a strong provider capability requests priority cancel but never infers termination from its receipt', async () => {
    delete mock.provider.cancelAndWait;
    runtime.send('old turn', 'stop-no-proof-old');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('B', 'stop-no-proof-B');
    await expect(runtime.stopAndSendPendingMessages(['stop-no-proof-B'], 'stop-no-proof-click'))
      .rejects.toThrow('cannot confirm stop');
    await flushDispatch();
    expect(mock.provider.cancel).toHaveBeenCalledOnce();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-no-proof-B']);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'stop-no-proof-B')).toBe(false);
  });

  it.each(['failure', 'timeout'] as const)('ordinary priority Stop preserves failed strong Stop proof and pending ids (%s)', async (reason) => {
    runtime.send('foreground', 'stop-ordinary-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('retained B', 'stop-ordinary-B');
    const confirmation = new ProviderStopConfirmation();
    const target = {};
    mock.provider.cancelAndWait = () => confirmation.confirm(target, async () => {
      if (reason === 'failure') throw new Error('strong stop request refused');
    }, () => true);
    if (reason === 'timeout') vi.useFakeTimers();
    try {
      const failed = expect(runtime.stopAndSendPendingMessages(['stop-ordinary-B'], 'stop-ordinary-click'))
        .rejects.toThrow(reason === 'failure' ? /request refused/ : /timed out/);
      if (reason === 'timeout') await vi.advanceTimersByTimeAsync(5_001);
      await failed;
    } finally { vi.useRealTimers(); }
    // Ordinary /stop stays priority and immediate, even if its interrupt never
    // settles. Neither ACK nor another ordinary Stop can erase the old proof.
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockReturnValue(new Promise<void>(() => {}));
    await runtime.cancel();
    await runtime.cancel();
    await runtime.respondApproval('urgent-after-stop', true);
    await flushDispatch();
    expect(mock.provider.cancel).toHaveBeenCalledTimes(2);
    expect(mock.provider.respondApproval).toHaveBeenCalledWith('sess-1', 'urgent-after-stop', true);
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-ordinary-B']);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'stop-ordinary-B')).toBe(false);
    confirmation.complete({});
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    confirmation.complete(target);
    await waitForProviderSendCount(mock.provider, 2);
    confirmation.complete(target);
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({ userMessage: 'retained B' }));
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'stop-ordinary-B')).toBe(true);
  });

  it('ordinary Stop cannot bypass missing strong capability but a later confirmed retry can settle', async () => {
    runtime.send('foreground', 'stop-capability-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('retained B', 'stop-capability-B');
    delete mock.provider.cancelAndWait;
    await expect(runtime.stopAndSendPendingMessages(['stop-capability-B'], 'stop-capability-click')).rejects.toThrow('cannot confirm stop');
    await runtime.cancel();
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-capability-B']);
    mock.provider.cancelAndWait = async () => {};
    await expect(runtime.stopAndSendPendingMessages(['stop-capability-B'], 'stop-capability-retry'))
      .resolves.toMatchObject({ status: 'stopped_and_dispatched' });
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
  });

  it('strong retry failure without a proof does not discard the previous late physical certificate', async () => {
    runtime.send('foreground', 'stop-certificate-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('retained B', 'stop-certificate-B');
    const confirmation = new ProviderStopConfirmation();
    const target = {};
    mock.provider.cancelAndWait = () => confirmation.confirm(target, async () => { throw new Error('first request refused'); }, () => true);
    await expect(runtime.stopAndSendPendingMessages(['stop-certificate-B'], 'stop-certificate-first')).rejects.toThrow('first request refused');
    mock.provider.cancelAndWait = () => { throw new Error('retry synchronously refused'); };
    await expect(runtime.stopAndSendPendingMessages(['stop-certificate-B'], 'stop-certificate-retry')).rejects.toThrow('retry synchronously refused');
    await runtime.cancel();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    confirmation.complete(target);
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
  });

  it('old failed Stop proof cannot release a replacement runtime instance', async () => {
    runtime.send('foreground', 'stop-instance-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('retained B', 'stop-instance-B');
    const confirmation = new ProviderStopConfirmation();
    const target = {};
    mock.provider.cancelAndWait = () => confirmation.confirm(target, async () => { throw new Error('request refused'); }, () => true);
    await expect(runtime.stopAndSendPendingMessages(['stop-instance-B'], 'stop-instance-click')).rejects.toThrow('request refused');
    await runtime.cancel();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    await runtime.kill({ preserveTransportQueue: true });
    const replacement = makeMockProvider();
    const next = new TransportSessionRuntime(replacement.provider, 'deck_test_brain');
    await next.initialize(defaultConfig);
    next.send('replacement foreground', 'stop-instance-C');
    await waitForProviderSendCount(replacement.provider, 1);
    expect(next.rehydratePendingFromStore()).toBe(1);
    confirmation.complete(target);
    await flushDispatch();
    expect(replacement.provider.send).toHaveBeenCalledTimes(1);
    expect(next.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-instance-B']);
    await next.kill();
  });

  it('Stop cancel failure never starts a conflicting turn or clears pending messages', async () => {
    runtime.send('old turn', 'stop-fail-old');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('B', 'stop-fail-B');
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('cancel refused'));
    await expect(runtime.stopAndSendPendingMessages(['stop-fail-B'], 'stop-fail-click')).rejects.toThrow('cancel refused');
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-fail-B']);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-fail-B']);
  });

  it('failed strong Stop remains retryable without blocking priority approval or changing frozen IDs', async () => {
    runtime.send('foreground', 'stop-retry-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('retained', 'stop-retry-B');
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('first stop failed'));
    await expect(runtime.stopAndSendPendingMessages(['stop-retry-B'], 'stop-retry-click-1')).rejects.toThrow('first stop failed');
    await runtime.respondApproval('priority-approval', true);
    expect(mock.provider.respondApproval).toHaveBeenCalledWith('sess-1', 'priority-approval', true);
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    await expect(runtime.stopAndSendPendingMessages(['stop-retry-B'], 'stop-retry-click-2')).resolves.toMatchObject({ status: 'stopped_and_dispatched' });
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.cancel).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({ userMessage: 'retained' }));
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'stop-retry-B')).toBe(true);
  });

  it('Stop rechecks authority and current edits/withdrawals after cancel admission', async () => {
    runtime.send('old turn', 'stop-edited-old');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('B', 'stop-edited-B');
    runtime.send('C', 'stop-edited-C');
    let confirmStop!: () => void;
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => { confirmStop = resolve; }));
    const stopping = runtime.stopAndSendPendingMessages(['stop-edited-B', 'stop-edited-C'], 'stop-edited-click');
    await flushDispatch();
    runtime.removePendingMessage('stop-edited-B');
    runtime.editPendingMessage('stop-edited-C', 'C updated');
    confirmStop();
    await stopping;
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({ userMessage: 'C updated' }));
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
  });

  it('Stop preserves durable rows without a new turn when priority cancellation hangs', async () => {
    runtime.send('foreground', 'stop-hang-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('must retain', 'stop-hang-B');
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise<void>(() => {}));
    vi.useFakeTimers();
    try {
      const stopping = runtime.stopAndSendPendingMessages(['stop-hang-B'], 'stop-hang-click');
      const rejected = expect(stopping).rejects.toThrow('Provider stop timed out');
      await vi.advanceTimersByTimeAsync(5_001);
      await rejected;
      expect(mock.provider.send).toHaveBeenCalledTimes(1);
      expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-hang-B']);
      expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'stop-hang-B')).toBe(false);
      // A failed strong Stop must not later be converted into local success by
      // the ordinary health watchdog or external-completion shortcuts.
      expect(runtime.cancelStaleActiveTurnWithPending({ nowMs: Date.now() + 3_600_000, staleMs: 1 })).toBe(false);
      expect(runtime.recoverSilentActiveTurn({ nowMs: Date.now() + 3_600_000, staleMs: 1 })).toBe(false);
      expect(runtime.settleActiveDispatchFromExternalCompletion('stop-no-terminal')).toBe(false);
      expect(mock.provider.send).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it.each(['timeout', 'proof-before-rejection'] as const)('failed Stop releases only on captured physical proof (%s), not a generic completion', async (timing) => {
    runtime.send('foreground', 'stop-proof-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('B', 'stop-proof-B');
    const confirmation = new ProviderStopConfirmation();
    const target = {};
    mock.provider.cancelAndWait = () => confirmation.confirm(target, async () => {
      if (timing === 'proof-before-rejection') {
        confirmation.complete(target);
        throw new Error('request failed after physical stop');
      }
    }, () => true);
    if (timing === 'timeout') vi.useFakeTimers();
    try {
      const stopping = runtime.stopAndSendPendingMessages(['stop-proof-B'], 'stop-proof-click');
      const rejected = expect(stopping).rejects.toThrow(timing === 'timeout' ? /timed out/ : /request failed/);
      if (timing === 'timeout') await vi.advanceTimersByTimeAsync(5_001);
      await rejected;
      if (timing === 'timeout') {
        mock.fireComplete('sess-1');
        mock.fireError('sess-1', { code: 'CONNECTION_LOST', message: 'generic disconnect', recoverable: true });
        expect(mock.provider.send).toHaveBeenCalledTimes(1);
        confirmation.complete({});
        expect(mock.provider.send).toHaveBeenCalledTimes(1);
        confirmation.complete(target);
        await vi.advanceTimersByTimeAsync(0);
      }
    } finally { vi.useRealTimers(); }
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({ userMessage: 'B' }));
    confirmation.complete(target);
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('Stop never resends an ambiguous native append that succeeds after its wait expires', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    let admit!: (result: typeof AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED) => void;
    mock.provider.notifyActiveDelegation = vi.fn(() => new Promise((resolve) => { admit = resolve; }));
    runtime.send('foreground', 'stop-late-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('late accepted', 'stop-late-B');
    const emitted = timelineEmitterEmitMock;
    vi.useFakeTimers();
    try {
      const stopping = runtime.stopAndSendPendingMessages(['stop-late-B'], 'stop-late-click');
      const rejected = expect(stopping).rejects.toThrow('Native append admission timed out');
      await vi.advanceTimersByTimeAsync(5_001);
      await rejected;
      expect(mock.provider.cancel).not.toHaveBeenCalled();
      expect(mock.provider.send).toHaveBeenCalledTimes(1);
      admit(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      await vi.advanceTimersByTimeAsync(0);
      expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'stop-late-B')).toBe(true);
      expect(emitted).toHaveBeenCalledWith('deck_test_brain', 'transport.queue.delivery', expect.objectContaining({ clientMessageId: 'stop-late-B' }), expect.anything());
      await expect(runtime.stopAndSendPendingMessages(['stop-late-B'], 'stop-late-reconnect')).resolves.toMatchObject({ status: 'already_delivered' });
      expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('Stop rechecks pending authority after cancel instead of dispatching revoked work', async () => {
    runtime.send('foreground', 'stop-revoke-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('revoked work', 'stop-revoke-B');
    let authorized = true;
    runtime.pendingDrainAdmission = () => authorized ? 'authorized' : 'stale';
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => { authorized = false; });
    await expect(runtime.stopAndSendPendingMessages(['stop-revoke-B'], 'stop-revoke-click')).resolves.toMatchObject({ status: 'not_found' });
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'stop-revoke-B')).toBe(false);
  });

  it('Stop falls back to confirmed cancel and drains queued messages when active append returns deferred due to pending thread rotation', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('old turn', 'stop-rot-old');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('queued after rotation', 'stop-rot-B');
    (runtime as unknown as { _pendingThreadRotation: boolean })._pendingThreadRotation = true;

    await expect(runtime.stopAndSendPendingMessages(['stop-rot-B'], 'stop-rot-click'))
      .resolves.toMatchObject({ status: 'stopped_and_dispatched' });
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(mock.provider.cancel).toHaveBeenCalledOnce();
    expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({
      userMessage: 'queued after rotation',
    }));
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'stop-rot-B')).toBe(true);
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('Stop falls back to confirmed cancel when active append returns deferred for Cloud Skill Docs thread rotation, including mixed [delivered, deferred] batch', async () => {
    const cloudMock = makeMockProvider();
    cloudMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    cloudMock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    (cloudMock.provider.createSession as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce('sess-1')
      .mockResolvedValueOnce('sess-rotated');
    const cloudRt = new TransportSessionRuntime(cloudMock.provider, 'deck_test_cloud');
    await cloudRt.initialize({
      sessionKey: 'deck_test_cloud',
      sessionName: 'deck_test_cloud',
      cloudSkillDocsAlreadyDelivered: true,
      cloudSkillDocsDeliveredHadNonEmpty: true,
      cloudSkillDocsPrivateInThread: true,
      cloudSkillDocsLastVerifiedAt: Date.now(),
      cloudSkillDocsThreadScope: { visibility: 'actor_private', itemIds: ['cdoc_skill_1'] },
    });

    cloudRt.send('owner turn', 'stop-cd-A');
    await waitForProviderSendCount(cloudMock.provider, 1);
    await flushDispatch();
    cloudRt.send('owner appendable', 'stop-cd-B');
    cloudRt.send('participant deferred', 'stop-cd-C', undefined, undefined, { sharedActor: sharedActorFixture });

    await expect(cloudRt.stopAndSendPendingMessages(['stop-cd-B', 'stop-cd-C'], 'stop-cd-click'))
      .resolves.toMatchObject({ status: 'stopped_and_dispatched' });
    await waitForProviderSendCount(cloudMock.provider, 2);

    expect(cloudMock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
    expect(cloudMock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      text: 'owner appendable',
    }));
    expect(cloudMock.provider.cancel).toHaveBeenCalledOnce();
    expect(cloudMock.provider.endSession).toHaveBeenCalledWith('sess-1');
    expect(cloudMock.provider.send).toHaveBeenLastCalledWith('sess-rotated', expect.objectContaining({
      userMessage: 'participant deferred',
    }));
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_cloud', 'stop-cd-B')).toBe(true);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_cloud', 'stop-cd-C')).toBe(true);
    expect(cloudRt.pendingEntries).toEqual([]);
  });

  it.each(['rejected', 'retry', 'not_found'] as const)('Stop still returns early without cancelling for non-deferred status %s', async (mode) => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('old turn', 'stop-neg-old');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();

    if (mode !== 'not_found') {
      runtime.send('queued B', 'stop-neg-B');
      runtime.pendingDrainAdmission = () => (mode === 'rejected' ? 'stale' : 'retry');
      await expect(runtime.stopAndSendPendingMessages(['stop-neg-B'], 'stop-neg-click'))
        .resolves.toMatchObject({ status: mode });
    } else {
      await expect(runtime.stopAndSendPendingMessages(['stop-neg-missing'], 'stop-neg-click'))
        .resolves.toMatchObject({ status: 'not_found' });
    }

    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
  });

  it('Stop audit never dispatches an empty turn when the last selected deferred item is withdrawn during cancel confirmation', async () => {
    const cloudMock = makeMockProvider();
    cloudMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    cloudMock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    let confirmStop!: () => void;
    (cloudMock.provider.cancel as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmStop = resolve;
    }));
    const cloudRt = new TransportSessionRuntime(cloudMock.provider, 'deck_test_withdraw_deferred');
    await cloudRt.initialize({
      sessionKey: 'deck_test_withdraw_deferred',
      sessionName: 'deck_test_withdraw_deferred',
      cloudSkillDocsAlreadyDelivered: true,
      cloudSkillDocsDeliveredHadNonEmpty: true,
      cloudSkillDocsPrivateInThread: true,
      cloudSkillDocsLastVerifiedAt: Date.now(),
      cloudSkillDocsThreadScope: { visibility: 'actor_private', itemIds: ['cdoc_skill_1'] },
    });

    cloudRt.send('foreground', 'stop-wd-A');
    await waitForProviderSendCount(cloudMock.provider, 1);
    await flushDispatch();
    cloudRt.send('participant deferred', 'stop-wd-B', undefined, undefined, { sharedActor: sharedActorFixture });
    cloudRt.send('unselected work', 'stop-wd-U');

    const stopping = cloudRt.stopAndSendPendingMessages(['stop-wd-B'], 'stop-wd-click');
    await flushDispatch();
    expect(cloudMock.provider.cancel).toHaveBeenCalledOnce();

    expect(cloudRt.removePendingMessage('stop-wd-B')).not.toBeNull();
    confirmStop();

    await expect(stopping).resolves.toMatchObject({ status: 'not_found' });
    expect(cloudMock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(cloudMock.provider.send).toHaveBeenCalledTimes(1);
    expect(cloudRt.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-wd-U']);

    await expect(cloudRt.appendPendingMessagesToActiveTurn(
      ['stop-wd-U'], 'stop-wd-next', undefined, { allowDispatchAsNewTurn: true },
    )).resolves.toMatchObject({ status: 'dispatched_as_new_turn' });
    await waitForProviderSendCount(cloudMock.provider, 2);
    expect(cloudMock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({
      userMessage: 'unselected work',
    }));
    expect(cloudRt.pendingEntries).toEqual([]);
  });

  it('Stop never dispatches an empty turn when selected item hits retry authority during delayed cancel while unselected items stay authorized', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    let confirmStop!: () => void;
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmStop = resolve;
    }));
    runtime.send('foreground', 'stop-ra-A');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('selected B', 'stop-ra-B');
    runtime.send('unselected U', 'stop-ra-U');
    (runtime as unknown as { _pendingThreadRotation: boolean })._pendingThreadRotation = true;

    let selectedRetry = false;
    runtime.pendingDrainAdmission = (entry) => (
      selectedRetry && entry.clientMessageId === 'stop-ra-B' ? 'retry' : 'authorized'
    );

    const stopping = runtime.stopAndSendPendingMessages(['stop-ra-B'], 'stop-ra-click');
    await flushDispatch();
    expect(mock.provider.cancel).toHaveBeenCalledOnce();
    selectedRetry = true;
    confirmStop();

    await expect(stopping).resolves.toMatchObject({ status: 'retry' });
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-ra-B', 'stop-ra-U']);

    selectedRetry = false;
    await expect(runtime.stopAndSendPendingMessages(['stop-ra-B'], 'stop-ra-click-2'))
      .resolves.toMatchObject({ status: 'stopped_and_dispatched' });
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({
      userMessage: 'selected B',
    }));
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-ra-U']);
    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 3);
    expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({
      userMessage: 'unselected U',
    }));
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('refused native admission does not resurrect an unrelated queue withdrawal', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    let refuse!: (result: typeof AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED) => void;
    mock.provider.notifyActiveDelegation = vi.fn(() => new Promise((resolve) => { refuse = resolve; }));
    runtime.send('foreground', 'withdraw-foreground');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();
    runtime.send('ordinary Q', 'withdraw-Q');
    runtime.send('append B', 'withdraw-B', undefined, undefined, { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND });
    await flushDispatch();
    expect(runtime.removePendingMessage('withdraw-Q')).not.toBeNull();
    refuse(AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED);
    await flushDispatch();
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['withdraw-B']);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['withdraw-B']);
  });

  it('buffers immediate B/C appends until provider.send confirms A admission, then injects next in order', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    let releaseDispatchBootstrap!: () => void;
    let confirmProviderAdmission!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmProviderAdmission = resolve;
    }));
    runtime.setContextBootstrapResolver(() => new Promise((resolve) => {
      releaseDispatchBootstrap = () => resolve({
        namespace: { scope: 'personal', projectId: 'test' },
        diagnostics: [],
      });
    }));

    expect(runtime.send('A', 'msg-A')).toBe('sent');
    await expect(runtime.appendExternalMessageToActiveTurn('B', 'msg-B')).resolves.toBe('queued');
    await expect(runtime.appendExternalMessageToActiveTurn('C', 'msg-C')).resolves.toBe('queued');

    // Context assembly is deliberately blocked: provider.send/query has not
    // started, yet receipt is immediate and neither append was demoted into a
    // second provider turn.
    expect(mock.provider.send).not.toHaveBeenCalled();
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries.map(
      (entry) => entry.clientMessageId,
    )).toEqual(['msg-B', 'msg-C']);

    releaseDispatchBootstrap();
    await waitForProviderSendCount(mock.provider, 1);
    // Crossing into provider.send is not admission.  SDKs such as Codex,
    // DSH/Pi, OpenCode and CodeBuddy still perform asynchronous bootstrap or
    // request setup here.  B/C must remain staged and must never race ahead of
    // A while that send-start Promise is unresolved.
    await flushDispatch();
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries.map(
      (entry) => entry.clientMessageId,
    )).toEqual(['msg-B', 'msg-C']);

    confirmProviderAdmission();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (mock.provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.length < 2) {
      await flushDispatch();
    }

    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect((mock.provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1]))
      .toEqual([
        expect.objectContaining({
          notificationId: 'msg-B',
          text: 'B',
          deliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
        }),
        expect.objectContaining({
          notificationId: 'msg-C',
          text: 'C',
          deliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
        }),
      ]);
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
    expect(runtime.getHistory().filter((entry) => entry.role === 'user').map((entry) => entry.content))
      .toEqual(['A', 'B', 'C']);
  });

  it('continues the accepted APPEND flush after removing a stale head', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    let releaseDispatchBootstrap!: () => void;
    let confirmProviderAdmission!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmProviderAdmission = resolve;
    }));
    runtime.setContextBootstrapResolver(() => new Promise((resolve) => {
      releaseDispatchBootstrap = () => resolve({
        namespace: { scope: 'personal', projectId: 'test' }, diagnostics: [],
      });
    }));
    let staleStillAuthorized = true;
    runtime.pendingDrainAdmission = (entry) => (
      entry.clientMessageId !== 'supervision-implementation-heartbeat:asg_stale:head'
      || staleStillAuthorized
    );

    expect(runtime.send('A', 'append-flush-A')).toBe('sent');
    expect(runtime.send(
      'stale head', 'supervision-implementation-heartbeat:asg_stale:head', undefined, undefined,
      { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND },
    )).toBe('queued');
    expect(runtime.send(
      'valid tail', 'supervision-implementation-heartbeat:asg_valid:tail', undefined, undefined,
      { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND },
    )).toBe('queued');
    staleStillAuthorized = false;
    releaseDispatchBootstrap();
    await waitForProviderSendCount(mock.provider, 1);
    confirmProviderAdmission();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline
      && (mock.provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.length < 1) {
      await flushDispatch();
    }

    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      notificationId: 'supervision-implementation-heartbeat:asg_valid:tail',
      text: 'valid tail',
    }));
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
  });


  it('continues the accepted APPEND flush past a retry head without tombstoning it', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    let confirmProviderAdmission!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirmProviderAdmission = resolve;
    }));
    let retryHead = false;
    runtime.pendingDrainAdmission = (entry) => (
      entry.clientMessageId === 'supervision-retry-append-head' && retryHead
        ? 'retry'
        : 'authorized'
    );
    expect(runtime.send('foreground', 'retry-append-foreground')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    expect(runtime.send('retry head', 'supervision-retry-append-head', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    retryHead = true;
    expect(runtime.send('valid tail', 'valid-append-tail', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    confirmProviderAdmission();

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline
      && (mock.provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.length < 1) {
      await flushDispatch();
    }
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      notificationId: 'valid-append-tail',
      text: 'valid tail',
    }));
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'supervision-retry-append-head', text: 'retry head' },
    ]);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'supervision-retry-append-head'))
      .toBe(false);
  });

  it('auto-appends through provider-native active work after the tracked dispatch has settled', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    const appended = vi.fn();
    runtime.onActiveAppend = appended;

    runtime.send('foreground work', 'foreground-provider-owned');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.sending).toBe(false);
    expect((runtime as unknown as { _activeDispatchId: number | null })._activeDispatchId).toBeNull();

    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: {
        scope: 'session',
        sessionName: 'deck_test_brain',
        generation: 1,
      },
      updatedAt: Date.now(),
    }));

    expect(runtime.send('append automatically', 'auto-append-provider-owned', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();

    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      notificationId: 'auto-append-provider-owned',
      text: 'append automatically',
      deliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
    }));
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
    expect(mock.provider.send).toHaveBeenCalledOnce();
    expect(appended).toHaveBeenCalledWith(
      [expect.objectContaining({ clientMessageId: 'auto-append-provider-owned' })],
      expect.objectContaining({ pendingMessageEntries: [] }),
    );
  });

  it('does not auto-append ahead of an entry waiting on a recoverable retry', async () => {
    // The null-dispatch auto-append path fires while `_activeDispatchId` is
    // null, and a pending recoverable retry is exactly that state: A already
    // left send() and is scheduled to go again, so it owns the head of the
    // queue. Native-appending B there would deliver it to the provider before
    // A's retry, which is an ordering violation the durable queue cannot undo.
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: PROVIDER_ERROR_CODES.CONNECTION_LOST,
      message: 'fetch failed',
      recoverable: true,
    });

    expect(runtime.send('first message', 'retry-head-A')).toBe('sent');
    await flushDispatch();
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'retry-head-A', text: 'first message' },
    ]);

    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));

    expect(runtime.send('append behind the retry', 'append-B', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();

    expect(mock.provider.notifyActiveDelegation, 'B must not jump the retrying head').not.toHaveBeenCalled();
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId))
      .toEqual(['retry-head-A', 'append-B']);
  });

  it('does not auto-append while an sdk_turn_lost recovery owns the queue head', async () => {
    // FIFO integrity for the turn-lost mode: B must stay durably queued and
    // must not be natively delivered while A is being replayed.
    //
    // Honest scope: this is a regression guard, NOT proof that the
    // `_sdkTurnLostRecoveryAttempt === null` clause is load-bearing. A probe
    // showed this scenario never reaches the null-dispatch append branch at all
    // (the replay keeps a tracked dispatch id), so removing that clause leaves
    // this test green. It still catches a future change that made the branch
    // reachable here and fired it.
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    (mock.provider.send as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(sdkTurnLostError())
      .mockImplementationOnce(() => new Promise(() => {}));

    expect(runtime.send('lost turn head', 'turn-lost-A')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 2);

    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));

    expect(runtime.send('append behind the lost turn', 'append-B', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();

    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['append-B']);
  });

  it('does not auto-append while a dispatch is still in flight without an id', async () => {
    // FIFO integrity while A's provider send is unsettled: B must stay queued.
    //
    // Honest scope: also a regression guard rather than proof. The probe showed
    // an unsettled send keeps a tracked dispatch id, so the null-dispatch branch
    // is not entered and the `hasInFlightDispatchWork()` clause is never the
    // sole blocker in any scenario I could construct.
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise(() => {}));

    expect(runtime.send('unsettled head', 'inflight-A')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);

    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));

    expect(runtime.send('append behind the unsettled head', 'append-B', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();

    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['append-B']);
  });

  it('reschedules the owner transition when a deferred admission outlives its dispatch', async () => {
    // P1. The exact audited sequence:
    //   1. dispatch A is provider-accepted;
    //   2. append B starts the flush owned by A's non-null dispatchId and its
    //      native admission has not resolved;
    //   3. A completes while the provider snapshot still reports foreground work;
    //   4. append C queues and asks for a null-dispatch flush, which used to
    //      return for the sole reason that `_activeAppendFlush` was non-null;
    //   5. B's admission resolves, the old flush sees it no longer owns A, exits
    //      and clears the handle;
    //   6. nothing rescheduled, so C stayed in the runtime AND the durable queue
    //      forever even though the provider was still working.
    // A dropped request is not a retry that lost a race -- it is silence.
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    const admissions: string[] = [];
    let releaseB: (() => void) | null = null;
    mock.provider.notifyActiveDelegation = vi.fn(async (_sid: string, payload: { notificationId: string }) => {
      admissions.push(payload.notificationId);
      if (payload.notificationId === 'append-B') {
        await new Promise<void>((resolve) => { releaseB = resolve; });
      }
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
    }) as never;

    const providerForeground = () => ({
      status: 'current' as const,
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: { scope: 'session' as const, sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    });

    // (1) A is dispatched and provider-accepted.
    runtime.send('dispatch A', 'dispatch-A');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(providerForeground);

    // (2) B queues and owns the flush under A's dispatch id; its admission hangs.
    expect(runtime.send('append B', 'append-B', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();
    expect(admissions, 'B must be in flight before A settles').toEqual(['append-B']);
    expect(releaseB).not.toBeNull();

    // (3) A completes; the provider is still working, so the runtime keeps queueing.
    mock.fireComplete('sess-1');
    await flushDispatch();
    expect((runtime as unknown as { _activeDispatchId: number | null })._activeDispatchId).toBeNull();

    // (4) C arrives and requests the null-dispatch flush while B still holds it.
    expect(runtime.send('append C', 'append-C', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();

    // (5) B resolves; the old flush exits and must hand the turn to C.
    releaseB?.();
    await flushDispatch();
    await flushDispatch();

    expect(admissions, 'B then C, each admitted exactly once, in order')
      .toEqual(['append-B', 'append-C']);
    expect(runtime.pendingEntries, 'C must not be stranded in the runtime').toEqual([]);
    expect(
      getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries,
      'C must not be stranded in the durable queue',
    ).toEqual([]);
  });

  it('discards a pending transition whose owner lost authority before the handoff', async () => {
    // Reverse edge of the same mechanism. The retained request must be a
    // request, not a promise: if the provider stops reporting foreground work
    // before the old flush hands over, C must not be admitted.
    //
    // Honest scope: this pins the BEHAVIOUR, not the authority gate. Authority
    // is enforced three times over -- the `ownsActiveAppendFlush` guard at the
    // top of `scheduleActiveAppendFlush`, the same check at the head of the
    // flush loop, and the append operation's own refusal once foreground work
    // is gone -- and a mutant that deletes the first two together still leaves
    // this test green. It is a regression guard for the outcome, and it is the
    // reason the redundant re-check that once sat in the flush's `finally` was
    // removed rather than kept as an untested safeguard.
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    const admissions: string[] = [];
    let releaseB: (() => void) | null = null;
    mock.provider.notifyActiveDelegation = vi.fn(async (_sid: string, payload: { notificationId: string }) => {
      admissions.push(payload.notificationId);
      if (payload.notificationId === 'append-B') {
        await new Promise<void>((resolve) => { releaseB = resolve; });
      }
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
    }) as never;
    const foreground = vi.fn(() => ({
      status: 'current' as const,
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: { scope: 'session' as const, sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));

    runtime.send('dispatch A', 'dispatch-A');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = foreground;
    expect(runtime.send('append B', 'append-B', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();
    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.send('append C', 'append-C', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();

    // Provider foreground work ends before B hands over, so C's owner is gone.
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current' as const,
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      activityGeneration: { scope: 'session' as const, sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));
    releaseB?.();
    await flushDispatch();
    await flushDispatch();

    expect(admissions, 'C must not be admitted once its owner stopped being authoritative')
      .toEqual(['append-B']);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId))
      .toEqual(['append-C']);
  });

  it.each([
    ['unsupported', AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED],
    ['stale', AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE],
  ])('does not spin a pending transition when the handed-over admission is %s', async (_label, admission) => {
    // The pending transition must fire at most once per blocked request. If a
    // non-delivered admission could re-arm it, every rejection would schedule
    // the next attempt and the runtime would spin against the provider.
    //
    // Honest scope: also behavioural. Nothing re-arms the request -- only an
    // explicit `scheduleActiveAppendFlush` call does -- so moving the clear
    // after the dispatch still cannot spin, and that mutant leaves this green.
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    const admissions: string[] = [];
    let releaseB: (() => void) | null = null;
    mock.provider.notifyActiveDelegation = vi.fn(async (_sid: string, payload: { notificationId: string }) => {
      admissions.push(payload.notificationId);
      if (payload.notificationId === 'append-B') {
        await new Promise<void>((resolve) => { releaseB = resolve; });
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      }
      return admission;
    }) as never;
    const foreground = () => ({
      status: 'current' as const,
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: { scope: 'session' as const, sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    });

    runtime.send('dispatch A', 'dispatch-A');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(foreground);
    runtime.send('append B', 'append-B', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    });
    await flushDispatch();
    mock.fireComplete('sess-1');
    await flushDispatch();
    runtime.send('append C', 'append-C', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    });
    await flushDispatch();
    releaseB?.();
    for (let i = 0; i < 5; i++) await flushDispatch();

    expect(admissions.filter((id) => id === 'append-C'), 'C is attempted once, never retried in a loop')
      .toHaveLength(1);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId))
      .toEqual(['append-C']);
  });

  it('leaves a handoff-leased entry out of the auto-append flush without losing it', async () => {
    // The sixth failure mode. A row under a handoff lease may already be
    // executing at the provider, so auto-append must neither deliver it again
    // nor drop it: the durable row stays exactly once, still leased.
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);

    runtime.send('foreground work', 'foreground-handoff');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireComplete('sess-1');
    await flushDispatch();

    // Provider-native work must already be visible, otherwise send() dispatches
    // directly and there is no queued row to lease.
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
    expect(runtime.send('leased append', 'handoff-append', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();
    getTransportQueueStore().markHandoffInFlight('deck_test_brain', ['handoff-append']);

    expect(runtime.send('second leased append', 'handoff-append-2', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();

    const rows = getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries
      .map((entry) => entry.clientMessageId);
    expect(rows, 'no duplication and no loss under a handoff lease')
      .toEqual([...new Set(rows)]);
    expect(rows).toContain('handoff-append');
  });

  it.each([
    ['stale', AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE],
    ['unsupported', AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED],
  ])('retains exact durable FIFO when a provider-owned auto-append returns %s', async (_label, admission) => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(admission);
    runtime.send('foreground work', 'foreground-provider-rejection');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireComplete('sess-1');
    await flushDispatch();
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));

    expect(runtime.send('B', 'auto-append-B', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    expect(runtime.send('C', 'auto-append-C', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();

    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(2);
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'auto-append-B', text: 'B' },
      { clientMessageId: 'auto-append-C', text: 'C' },
    ]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries.map(
      (entry) => entry.clientMessageId,
    )).toEqual(['auto-append-B', 'auto-append-C']);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'auto-append-B')).toBe(false);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'auto-append-C')).toBe(false);
    expect(mock.provider.send).toHaveBeenCalledOnce();
  });

  it('retains exact durable FIFO when a provider-owned auto-append throws', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockRejectedValue(new Error('provider write failed'));
    runtime.send('foreground work', 'foreground-provider-failure');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireComplete('sess-1');
    await flushDispatch();
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));

    expect(runtime.send('B', 'auto-append-throw-B', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    expect(runtime.send('C', 'auto-append-throw-C', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('queued');
    await flushDispatch();

    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'auto-append-throw-B', text: 'B' },
      { clientMessageId: 'auto-append-throw-C', text: 'C' },
    ]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries.map(
      (entry) => entry.clientMessageId,
    )).toEqual(['auto-append-throw-B', 'auto-append-throw-C']);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'auto-append-throw-B')).toBe(false);
    expect(getTransportQueueStore().hasDeliveryTombstone('deck_test_brain', 'auto-append-throw-C')).toBe(false);
  });

  it('fails an unsupported external MCP append without falling back to the FIFO', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.UNSUPPORTED;
    runtime.send('foreground work', 'foreground-mcp-unsupported');
    await flushDispatch();

    await expect(runtime.appendExternalMessageToActiveTurn('peer update', 'send_message_peer_2'))
      .resolves.toBe('unsupported');
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
  });


  it('keeps queued messages intact when active-turn append is unsupported', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.UNSUPPORTED;
    runtime.send('foreground work', 'foreground-unsupported');
    await flushDispatch();
    expect(runtime.send('stay queued', 'queued-unsupported')).toBe('queued');

    const result = await runtime.appendPendingMessagesToActiveTurn(['queued-unsupported'], 'append-command-unsupported');

    expect(result).toEqual({ status: 'unsupported' });
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'queued-unsupported', text: 'stay queued' },
    ]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'queued-unsupported', text: 'stay queued' }),
    ]);
  });

  it('rejects queued attachments without steering or removing them when provider handles structured attachments', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.capabilities.attachments = true;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-attachment');
    await flushDispatch();
    expect(runtime.send('image request', 'queued-attachment', [
      { id: 'att-append', daemonPath: '/tmp/append.png', originalName: 'append.png', type: 'image' },
    ])).toBe('queued');

    const result = await runtime.appendPendingMessagesToActiveTurn(['queued-attachment'], 'append-attachment');

    expect(result).toEqual({ status: 'attachments_unsupported' });
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(runtime.pendingEntries).toEqual([expect.objectContaining({
      clientMessageId: 'queued-attachment',
      text: 'image request',
      attachments: [expect.objectContaining({ id: 'att-append' })],
    })]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'queued-attachment', status: 'queued' }),
    ]);
  });

  it('keeps appendFallbackReason attachments_unsupported on send() when provider handles structured attachments', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.capabilities.attachments = true;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-send-attach-true');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();

    expect(runtime.send('#1:(/tmp/append.png)\ncheck', 'queued-send-attach-true', [
      { id: 'att-send-true', daemonPath: '/tmp/append.png', originalName: 'append.png', type: 'image' },
    ], undefined, { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND })).toBe('queued');
    await flushDispatch();

    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([
      expect.objectContaining({
        clientMessageId: 'queued-send-attach-true',
        appendFallbackReason: 'attachments_unsupported',
        status: 'queued',
      }),
    ]);
  });

  it('admits active-turn append for text-inlined attachments on both auto-flush and manual append when capabilities.attachments is false', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.capabilities.attachments = false;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-text-inlined');
    await waitForProviderSendCount(mock.provider, 1);
    await flushDispatch();

    expect(runtime.send('#1:(/tmp/append.png)\nlook at this', 'auto-text-inlined', [
      { id: 'att-inlined-1', daemonPath: '/tmp/append.png', originalName: 'append.png', type: 'image' },
    ], undefined, { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND })).toBe('queued');

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline
      && ((mock.provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.length < 1
        || runtime.pendingEntries.length > 0
        || getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries.length > 0)) {
      await flushDispatch();
    }

    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      notificationId: 'auto-text-inlined',
      text: '#1:(/tmp/append.png)\nlook at this',
    }));
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);

    expect(runtime.send('#1:(/tmp/manual.png)\nmanual steer', 'manual-text-inlined', [
      { id: 'att-inlined-2', daemonPath: '/tmp/manual.png', originalName: 'manual.png', type: 'image' },
    ])).toBe('queued');

    const manualResult = await runtime.appendPendingMessagesToActiveTurn(['manual-text-inlined'], 'append-manual-inlined');

    expect(manualResult).toMatchObject({
      status: 'delivered',
      entries: [expect.objectContaining({ clientMessageId: 'manual-text-inlined' })],
    });
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      notificationId: 'append-manual-inlined',
      text: '#1:(/tmp/manual.png)\nmanual steer',
    }));
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
  });

  it('rejects queued slash controls without steering or removing them', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-control');
    await flushDispatch();
    expect(runtime.send('/compact', 'queued-control')).toBe('queued');

    const result = await runtime.appendPendingMessagesToActiveTurn(['queued-control'], 'append-control');

    expect(result).toEqual({ status: 'control_unsupported' });
    expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(runtime.pendingEntries).toEqual([{ clientMessageId: 'queued-control', text: '/compact' }]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'queued-control', status: 'queued' }),
    ]);
  });

  it('appends ordinary queued text that starts with an absolute path', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-path');
    await flushDispatch();
    expect(runtime.send('/home/ai/zhilan 就是这个目录复制过去啊!', 'queued-path')).toBe('queued');

    const result = await runtime.appendPendingMessagesToActiveTurn(['queued-path'], 'append-path');

    expect(result.status).toBe('delivered');
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      notificationId: 'append-path',
      text: '/home/ai/zhilan 就是这个目录复制过去啊!',
      deliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
    }));
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('keeps an accepted append delivered when SQLite finalization fails', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-finalize-failure');
    await flushDispatch();
    expect(runtime.send('accepted before sqlite fails', 'queued-finalize-failure')).toBe('queued');
    const store = getTransportQueueStore();
    const finalizeSpy = vi.spyOn(store, 'finalizeSentBatch').mockImplementation(() => {
      throw new Error('sqlite unavailable');
    });

    const result = await runtime.appendPendingMessagesToActiveTurn(
      ['queued-finalize-failure'],
      'append-finalize-failure',
    );

    expect(finalizeSpy).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      status: 'delivered',
      queueSnapshot: {
        pendingMessageEntries: [],
        degraded: true,
        degradedReason: 'sqlite_finalize_failed_after_provider_delivery',
      },
      deliveryFacts: [expect.objectContaining({
        clientMessageId: 'queued-finalize-failure',
        deliveryFrameId: 'append-finalize-failure',
      })],
    });
    expect(runtime.pendingEntries).toEqual([]);
    expect(store.readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
  });

  it('does not replay an accepted append after SQLite finalization fails and the runtime rehydrates', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-finalize-restart');
    await flushDispatch();
    expect(runtime.send('accepted before restart', 'queued-finalize-restart')).toBe('queued');
    const store = getTransportQueueStore();
    vi.spyOn(store, 'finalizeSentBatch').mockImplementation(() => {
      throw new Error('sqlite unavailable during restart test');
    });

    await expect(runtime.appendPendingMessagesToActiveTurn(
      ['queued-finalize-restart'],
      'append-finalize-restart',
    )).resolves.toMatchObject({
      status: 'delivered',
      queueSnapshot: { pendingMessageEntries: [], degraded: true },
    });
    expect(store.hasDeliveryTombstone('deck_test_brain', 'queued-finalize-restart')).toBe(true);
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();

    // Reopen the same SQLite authority with a fresh runtime, exactly as a
    // daemon restart would. The accepted provider message has a tombstone and
    // must not return as a queued row or be delivered a second time.
    const restartMock = makeMockProvider();
    const restarted = new TransportSessionRuntime(restartMock.provider, 'deck_test_brain');
    await restarted.initialize(defaultConfig);
    expect(restarted.rehydratePendingFromStore()).toBe(0);
    expect(restarted.pendingEntries).toEqual([]);
    expect(restarted.drainPendingIfIdle('post-finalize-restart')).toBe(false);
    expect(restartMock.provider.send).not.toHaveBeenCalled();
    expect(store.readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
  });

  it('tombstones active append acceptance before finalization so a crash-window restart cannot replay it', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    runtime.send('foreground work', 'foreground-acceptance-tombstone');
    await flushDispatch();
    expect(runtime.send('accepted before crash window', 'queued-acceptance-tombstone')).toBe('queued');

    const store = getTransportQueueStore();
    vi.spyOn(store, 'finalizeSentBatch').mockImplementation(() => {
      throw new Error('sqlite unavailable during crash-window test');
    });
    vi.spyOn(store, 'recordDirectDelivery').mockImplementation(() => {
      throw new Error('repair path unavailable during crash-window test');
    });

    await expect(runtime.appendPendingMessagesToActiveTurn(
      ['queued-acceptance-tombstone'],
      'append-acceptance-tombstone',
    )).resolves.toMatchObject({ status: 'delivered' });
    expect(store.hasDeliveryTombstone('deck_test_brain', 'queued-acceptance-tombstone')).toBe(true);
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();

    // Both finalization and the older repair path are unavailable. A fresh
    // runtime must still reconcile the acceptance tombstone before rehydrate.
    const restartMock = makeMockProvider();
    const restarted = new TransportSessionRuntime(restartMock.provider, 'deck_test_brain');
    await restarted.initialize(defaultConfig);
    expect(restarted.rehydratePendingFromStore()).toBe(0);
    expect(restarted.pendingEntries).toEqual([]);
    expect(store.readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
    expect(restartMock.provider.send).not.toHaveBeenCalled();
  });

  it('restores the original FIFO before messages queued during a rejected append', async () => {
    mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    mock.provider.notifyActiveDelegation = vi.fn(async () => {
      expect(runtime.send('arrived while appending', 'queued-during-append')).toBe('queued');
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    });
    runtime.send('foreground work', 'foreground-restore-order');
    await flushDispatch();
    expect(runtime.send('append first', 'queued-restore-1')).toBe('queued');
    expect(runtime.send('leave between', 'queued-restore-2')).toBe('queued');

    const result = await runtime.appendPendingMessagesToActiveTurn(['queued-restore-1'], 'append-rejected');

    expect(result).toEqual({ status: 'stale' });
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'queued-restore-1', text: 'append first' },
      { clientMessageId: 'queued-restore-2', text: 'leave between' },
      { clientMessageId: 'queued-during-append', text: 'arrived while appending' },
    ]);
  });

  it('starts a private continuation immediately when the origin runtime is idle', async () => {
    const mock = makeMockProvider();
    const runtime = new TransportSessionRuntime(mock.provider, 'deck_test_brain');
    await runtime.initialize(defaultConfig);

    const result = await runtime.deliverDelegationNotification({
      notificationId: 'notify-idle',
      delegationId: 'delegation-idle',
      sourceSessionName: 'deck_sub_auditor',
      text: 'audit complete while idle',
    });
    await flushDispatch();

    expect(result).toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    expect(mock.provider.send).toHaveBeenCalledOnce();
    expect(mock.provider.send).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ userMessage: 'audit complete while idle' }),
    );
    expect(runtime.pendingEntries).toEqual([]);
  });

  // Stability: the transport queue is persisted to transport-queue.sqlite, but a
  // fresh daemon process starts BOTH in-memory holders empty (resend queue AND
  // the runtime's _pendingMessages). Before this fix nothing read the persisted
  // `queued` rows back, so a message queued behind an in-flight turn survived only
  // in SQLite and never drained — the daemon reported pending 0 while the row sat
  // `queued` forever. rehydratePendingFromStore() closes that read-back gap, and
  // MUST never re-dispatch work that already ran.
  describe('rehydratePendingFromStore (SQLite queue restart recovery)', () => {
    // Rebuild a runtime for the SAME session name WITHOUT resetting the (in-memory,
    // VITEST) queue store — mirrors a daemon restart where the SQLite authority
    // survives but every in-memory runtime is gone.
    const simulateRestart = async (sessionName = 'deck_test_brain') => {
      const restartMock = makeMockProvider();
      const restarted = new TransportSessionRuntime(restartMock.provider, sessionName);
      await restarted.initialize(defaultConfig);
      return { restartMock, restarted };
    };

    it('rehydrates a retry supervision row after restart without blocking a durable ordinary tail', async () => {
      const sessionName = 'deck_restart_authority_retry';
      const supervisionId = 'restart-supervision-retry';
      const ordinaryId = 'restart-ordinary-tail';
      const supervisionReference = {
        kind: 'implementation_blocker' as const,
        taskId: 'restart-task',
        assignmentId: 'restart-assignment',
        revision: 'restart-r1',
        exactError: 'transient registry outage',
      };
      getTransportQueueStore().enqueue({
        sessionName,
        clientMessageId: supervisionId,
        commandId: supervisionId,
        text: 'retry after restart',
        supervisionReference,
        privateMaterialJson: JSON.stringify({
          clientMessageId: supervisionId,
          text: 'retry after restart',
          supervisionReference,
        }),
      });
      getTransportQueueStore().enqueue({
        sessionName,
        clientMessageId: ordinaryId,
        commandId: ordinaryId,
        text: 'ordinary after restart',
        privateMaterialJson: JSON.stringify({
          clientMessageId: ordinaryId,
          text: 'ordinary after restart',
        }),
      });

      const { restartMock, restarted } = await simulateRestart(sessionName);
      let authority: 'retry' | 'authorized' = 'retry';
      restarted.pendingDrainAdmission = (entry) => (
        entry.clientMessageId === supervisionId ? authority : 'authorized'
      );
      expect(restarted.rehydratePendingFromStore()).toBe(2);
      expect(restarted.drainPendingIfIdle('restart-authority-retry')).toBe(true);
      await waitForProviderSendCount(restartMock.provider, 1);
      expect((restartMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({
        userMessage: 'ordinary after restart',
      });
      expect(restarted.pendingEntries).toEqual([
        { clientMessageId: supervisionId, text: 'retry after restart' },
      ]);
      expect(getTransportQueueStore().hasDeliveryTombstone(sessionName, supervisionId)).toBe(false);
      expect(getTransportQueueStore().hasDeliveryTombstone(sessionName, ordinaryId)).toBe(true);

      restartMock.fireComplete('sess-1');
      await flushDispatch();
      authority = 'authorized';
      expect(restarted.drainPendingIfIdle('restart-authority-recovered')).toBe(true);
      await waitForProviderSendCount(restartMock.provider, 2);
      expect(restarted.pendingEntries).toEqual([]);
    });

    it('keeps the same durable message across a same-instance runtime epoch rotation', async () => {
      const before = { sessionInstanceId: 'instance-stable', runtimeEpoch: 'epoch-before' };
      const after = { sessionInstanceId: 'instance-stable', runtimeEpoch: 'epoch-after' };
      getTransportQueueStore().enqueue({
        sessionName: 'deck_rotated_brain',
        recipient: before,
        clientMessageId: 'msg-stable-across-rotation',
        commandId: 'msg-stable-across-rotation',
        text: 'survive provider relaunch',
        privateMaterialJson: JSON.stringify({
          clientMessageId: 'msg-stable-across-rotation',
          text: 'survive provider relaunch',
        }),
      });
      const replacementProvider = makeMockProvider();
      const replacement = new TransportSessionRuntime(
        replacementProvider.provider,
        'deck_rotated_brain',
        before,
      );
      await replacement.initialize({ sessionKey: 'deck_rotated_brain' });

      expect(replacement.rebindQueueRecipient(before, after)).toBe(true);
      expect(replacement.recipientIdentity).toEqual(after);
      expect(replacement.rehydratePendingFromStore()).toBe(1);
      expect(replacement.pendingEntries).toEqual([
        { clientMessageId: 'msg-stable-across-rotation', text: 'survive provider relaunch' },
      ]);
      expect(getTransportQueueStore().readPrivateDispatchMaterial(
        'deck_rotated_brain',
        'msg-stable-across-rotation',
        after,
      )).toBeTypeOf('string');
    });

    it('logs explicit rehydrate reason and omits "after restart" on non-startup queue sweeps', async () => {
      const { default: logger } = await import('../../src/util/logger.js');
      const infoSpy = vi.spyOn(logger, 'info');
      try {
        for (const [reason, expectsAfterRestart] of [
          ['durable-queue-sweep', false],
          ['health-poll', false],
          ['command-handler', false],
          ['startup', true],
        ] as const) {
          infoSpy.mockClear();
          const sessionName = `deck_rehydrate_reason_${reason}`;
          const msgId = `rehydrate-msg-${reason}`;
          getTransportQueueStore().enqueue({
            sessionName,
            clientMessageId: msgId,
            commandId: msgId,
            text: `payload-${reason}`,
            privateMaterialJson: JSON.stringify({ clientMessageId: msgId, text: `payload-${reason}` }),
          });
          const { restarted } = await simulateRestart(sessionName);
          expect(restarted.rehydratePendingFromStore(reason)).toBe(1);
          const logCall = infoSpy.mock.calls.find((call) => {
            const fields = call[0] as Record<string, unknown> | undefined;
            return fields?.sessionKey === sessionName && fields?.reason === reason;
          });
          expect(logCall).toBeDefined();
          expect(logCall?.[0]).toMatchObject({ sessionKey: sessionName, recovered: 1, reason });
          const message = String(logCall?.[1] ?? '');
          if (expectsAfterRestart) {
            expect(message).toContain('after restart');
          } else {
            expect(message).not.toContain('after restart');
          }
        }
      } finally {
        infoSpy.mockRestore();
      }
    });

    it.each([
      { authority: 'valid' as const, expectedSends: 1, expectedTombstone: true },
      { authority: 'stale' as const, expectedSends: 0, expectedTombstone: false },
    ])('preserves private supervision authority across a real runtime relaunch/epoch rotation ($authority)', async ({
      authority, expectedSends, expectedTombstone,
    }) => {
      resetSupervisionTaskRegistryForTests();
      const registry = getSupervisionTaskRegistry();
      const taskId = `preserved-authority-${authority}-task`;
      const assignmentId = `preserved-authority-${authority}-worker`;
      const sessionName = `deck_preserved_authority_${authority}_brain`;
      const revision = 'preserved-authority-r1';
      const blockerFingerprint = `preserved-authority-${authority}-fingerprint`;
      const clientMessageId = deterministicSendMessageId(`implementation-blocker:${blockerFingerprint}`);
      const before = { sessionInstanceId: `instance-${authority}`, runtimeEpoch: 'epoch-before' };
      const brain = {
        name: sessionName,
        label: 'Brain',
        projectName: 'preserved-authority',
        projectDir: '/work/preserved-authority',
        role: 'brain',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
        providerId: 'codex-sdk',
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: 1,
        updatedAt: 2,
        ...before,
      } as SessionRecord;
      const workerIdentity = {
        sessionName: `deck_preserved_authority_${authority}_worker`,
        sessionInstanceId: `worker-instance-${authority}`,
        runtimeEpoch: `worker-epoch-${authority}`,
        agentType: 'codex-sdk',
        providerFamily: 'openai' as const,
      };
      const supervisionReference = {
        kind: 'implementation_blocker' as const,
        taskId,
        assignmentId,
        revision,
        exactError: SUPERVISION_IMPLEMENTATION_NO_PROGRESS_ERROR,
      };

      upsertSession(brain);
      const persistedBrain = getSession(sessionName)!;
      const persistedBefore = {
        sessionInstanceId: persistedBrain.sessionInstanceId!,
        runtimeEpoch: persistedBrain.runtimeEpoch!,
      };
      const after = { ...persistedBefore, runtimeEpoch: 'epoch-after' };
      try {
        expect(registry.createOrGet({
          taskId,
          projectName: 'preserved-authority',
          classification: 'independent_top_level',
          objective: 'preserve private authority through runtime replacement',
          currentRevision: revision,
        })).toMatchObject({ ok: true });
        const coordinator = registry.createAssignment({
          taskId,
          role: 'coordinator',
          required: false,
          identity: {
            sessionName,
            sessionInstanceId: persistedBefore.sessionInstanceId,
            runtimeEpoch: persistedBefore.runtimeEpoch,
            agentType: 'codex-sdk',
            providerFamily: 'openai',
          },
          auditRevision: revision,
        });
        expect(coordinator).toMatchObject({ ok: true });
        expect(registry.createAssignment({
          taskId,
          assignmentId,
          role: 'implementer',
          identity: workerIdentity,
          auditRevision: revision,
        })).toMatchObject({ ok: true });
        expect(registry.updateTask({ taskId, status: 'implementing', currentRevision: revision }))
          .toMatchObject({ ok: true });
        expect(registry.updateAssignment({
          assignmentId,
          identity: workerIdentity,
          status: 'implementing',
          blocker: JSON.stringify({
            kind: 'implementation_no_progress',
            taskId,
            assignmentId,
            exactError: SUPERVISION_IMPLEMENTATION_NO_PROGRESS_ERROR,
            blockerFingerprint,
          }),
        })).toMatchObject({ ok: true });

        const predecessorProvider = makeMockProvider();
        // Model a provider-owned active turn without creating a second runtime
        // queue row. The supervision wake is therefore the only row that must
        // cross preservation and epoch rebind.
        predecessorProvider.provider.getActiveWorkSnapshot = vi.fn(() => ({
          status: 'current',
          activeWorkCount: 1,
          activeToolCount: 1,
          busyReasons: ['provider_tool_item'],
          activityGeneration: {
            scope: 'session',
            sessionName,
            generation: 1,
          },
          updatedAt: Date.now(),
        }));
        const predecessor = new TransportSessionRuntime(
          predecessorProvider.provider,
          sessionName,
          persistedBefore,
        );
        await predecessor.initialize({ sessionKey: sessionName });
        expect(predecessor.send(
          'durable supervision continuation',
          clientMessageId,
          undefined,
          undefined,
          {
            supervisionReference,
          },
        )).toBe('queued');

        // The session-store projection may rotate before shutdown preservation
        // runs. Preservation must retain the predecessor runtime's captured
        // recipient and let the successor perform the one legal epoch rebind.
        upsertSession({ ...brain, ...after, updatedAt: 3 });

        // Session-manager preservation is the failure edge from R9: the runtime
        // disappears while its queued entry remains the sole owner of private
        // supervision authority. The exact durable replay must merge, never
        // replace the strong row with a metadata-less copy.
        expect(preserveTransportRuntimeQueuesToResend(sessionName, predecessor))
          .toMatchObject({ rejectedCount: 0 });
        expect(JSON.parse(getTransportQueueStore().readPrivateDispatchMaterial(
          sessionName,
          clientMessageId,
          persistedBefore,
        ) ?? '{}')).toMatchObject({
          supervisionReference,
        });

        if (authority === 'stale') {
          expect(registry.updateAssignment({
            assignmentId,
            identity: workerIdentity,
            blocker: 'superseded by a different durable blocker',
          })).toMatchObject({ ok: true });
        }

        const successorProvider = makeMockProvider();
        const successor = new TransportSessionRuntime(successorProvider.provider, sessionName, after);
        await successor.initialize({ sessionKey: sessionName });
        successor.pendingDrainAdmission = (entry) => resolveQueuedSupervisionHeartbeatDelivery({
          targetSessionName: sessionName,
          clientMessageId: entry.clientMessageId,
          text: entry.text,
          supervisionReference: entry.supervisionReference,
        });
        expect(successor.rehydratePendingFromStore()).toBe(1);
        expect(successor.pendingEntriesForResend[0]).toMatchObject({
          clientMessageId,
          supervisionReference,
        });
        expect(successor.drainPendingIfIdle(`preserved-authority-${authority}`)).toBe(
          authority === 'valid',
        );
        if (expectedSends > 0) await waitForProviderSendCount(successorProvider.provider, expectedSends);
        await flushDispatch();
        expect(successorProvider.provider.send).toHaveBeenCalledTimes(expectedSends);
        expect(successor.rehydratePendingFromStore()).toBe(0);
        expect(successor.drainPendingIfIdle(`preserved-authority-${authority}-duplicate`)).toBe(false);
        expect(successorProvider.provider.send).toHaveBeenCalledTimes(expectedSends);
        expect(getTransportQueueStore().hasDeliveryTombstone(sessionName, clientMessageId))
          .toBe(expectedTombstone);
      } finally {
        removeSession(sessionName);
        resetSupervisionTaskRegistryForTests();
      }
    });

    it('recovers a queue left one epoch behind when a restored runtime starts on the rotated epoch', async () => {
      // The daemon restart path rebuilds a runtime straight from the PERSISTED
      // record, which already carries the rotated epoch. Nothing calls
      // rebindQueueRecipient() there, so the durable queue is still bound to the
      // pre-rotation epoch of the SAME instance. That split is repairable --
      // rebindRecipientRuntimeEpoch exists for exactly it -- but ownership
      // recovery only knew "adopt legacy NULL rows" or "destroy", so the user's
      // queued message was silently discarded on restart.
      const stale = { sessionInstanceId: 'instance-split', runtimeEpoch: 'epoch-stale' };
      const current = { sessionInstanceId: 'instance-split', runtimeEpoch: 'epoch-current' };
      getTransportQueueStore().enqueue({
        sessionName: 'deck_split_brain',
        recipient: stale,
        clientMessageId: 'msg-survives-restart',
        commandId: 'msg-survives-restart',
        text: 'queued before the epoch rotated',
        privateMaterialJson: JSON.stringify({
          clientMessageId: 'msg-survives-restart',
          text: 'queued before the epoch rotated',
        }),
      });
      const restoredProvider = makeMockProvider();
      const restored = new TransportSessionRuntime(
        restoredProvider.provider,
        'deck_split_brain',
        current,
      );
      await restored.initialize({ sessionKey: 'deck_split_brain' });

      expect(restored.rehydratePendingFromStore()).toBe(1);
      expect(restored.pendingEntries).toEqual([
        { clientMessageId: 'msg-survives-restart', text: 'queued before the epoch rotated' },
      ]);
      expect(getTransportQueueStore().readPrivateDispatchMaterial(
        'deck_split_brain',
        'msg-survives-restart',
        current,
      )).toBeTypeOf('string');
    });

    it('still destroys a queue belonging to a DIFFERENT session instance', async () => {
      const predecessor = { sessionInstanceId: 'instance-predecessor', runtimeEpoch: 'epoch-1' };
      // A real replacement instance also gets a fresh epoch. Keeping the epoch
      // equal would short-circuit ownership recovery before the instance
      // boundary is ever consulted, so the case must differ in BOTH fields.
      const successor = { sessionInstanceId: 'instance-successor', runtimeEpoch: 'epoch-2' };
      getTransportQueueStore().enqueue({
        sessionName: 'deck_foreign_brain',
        recipient: predecessor,
        clientMessageId: 'msg-of-previous-instance',
        commandId: 'msg-of-previous-instance',
        text: 'must never reach the replacement runtime',
        privateMaterialJson: JSON.stringify({
          clientMessageId: 'msg-of-previous-instance',
          text: 'must never reach the replacement runtime',
        }),
      });
      const successorProvider = makeMockProvider();
      const successorRuntime = new TransportSessionRuntime(
        successorProvider.provider,
        'deck_foreign_brain',
        successor,
      );
      await successorRuntime.initialize({ sessionKey: 'deck_foreign_brain' });

      expect(successorRuntime.rehydratePendingFromStore()).toBe(0);
      expect(successorRuntime.pendingEntries).toEqual([]);
    });

    it('does not retain a runtime-local copy when a durable cancellation beats late enqueue', async () => {
      const recipient = { sessionInstanceId: 'instance-cancelled', runtimeEpoch: 'epoch-cancelled' };
      const lateMock = makeMockProvider();
      const lateRuntime = new TransportSessionRuntime(lateMock.provider, 'deck_cancelled_brain', recipient);
      await lateRuntime.initialize({ sessionKey: 'deck_cancelled_brain' });
      lateRuntime.send('active turn', 'msg-active');
      await waitForProviderSendCount(lateMock.provider, 1);
      expect(getTransportQueueStore().cancelQueuedMessage(
        'deck_cancelled_brain',
        'msg-cancel-won',
        recipient,
      ).status).toBe('accepted');

      expect(lateRuntime.send('late callback', 'msg-cancel-won')).toBe('queued');

      expect(lateRuntime.pendingEntries).toEqual([]);
      expect(getTransportQueueStore().readSnapshot('deck_cancelled_brain').pendingMessageEntries).toEqual([]);
    });

    it('recovers a queued message that only survives in SQLite after a restart', async () => {
      runtime.send('first');
      await waitForProviderSendCount(mock.provider, 1);
      expect(runtime.send('create pr and merge to master', 'msg-stuck')).toBe('queued');

      const { restarted } = await simulateRestart();
      expect(restarted.pendingCount).toBe(0); // regression baseline: empty until rehydrate

      expect(restarted.rehydratePendingFromStore()).toBe(1);
      expect(restarted.pendingCount).toBe(1);
      expect(restarted.pendingEntries).toEqual([
        { clientMessageId: 'msg-stuck', text: 'create pr and merge to master' },
      ]);
    });

    it('adopts an original persisted session legacy queue, drains it once, and survives epoch rotation', async () => {
      const sessionName = 'deck_legacy_restart_brain';
      const createdAt = Date.now() - 10_000;
      const before = { sessionInstanceId: 'legacy-instance', runtimeEpoch: 'legacy-epoch-1' };
      const after = { sessionInstanceId: 'legacy-instance', runtimeEpoch: 'legacy-epoch-2' };
      getTransportQueueStore().enqueue({
        sessionName,
        clientMessageId: 'legacy-stuck',
        commandId: 'legacy-stuck',
        text: 'resume this exact message',
        now: createdAt + 1,
        privateMaterialJson: JSON.stringify({
          clientMessageId: 'legacy-stuck',
          text: 'resume this exact message',
        }),
      });

      const restartMock = makeMockProvider();
      const restarted = new TransportSessionRuntime(
        restartMock.provider,
        sessionName,
        before,
        { sessionCreatedAt: createdAt },
      );
      await restarted.initialize({ sessionKey: sessionName });

      expect(restarted.rehydratePendingFromStore()).toBe(1);
      expect(restarted.rehydratePendingFromStore()).toBe(0);
      expect(restarted.drainPendingIfIdle('legacy-adoption')).toBe(true);
      await waitForProviderSendCount(restartMock.provider, 1);
      expect(restartMock.provider.send).toHaveBeenCalledOnce();
      expect(restartMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        userMessage: 'resume this exact message',
      }));

      expect(restarted.rebindQueueRecipient(before, after)).toBe(true);
      expect(getTransportQueueStore().queueBelongsTo(sessionName, after)).toBe(true);
      expect(getTransportQueueStore().readPrivateDispatchMaterial(sessionName, 'legacy-stuck', before))
        .toBeUndefined();
    });

    it('purges a prior same-name session ghost on restart without dispatch, then permits epoch rotation', async () => {
      const sessionName = 'deck_legacy_stale_restart_brain';
      const createdAt = Date.now();
      const before = { sessionInstanceId: 'current-instance', runtimeEpoch: 'current-epoch-1' };
      const after = { sessionInstanceId: 'current-instance', runtimeEpoch: 'current-epoch-2' };
      getTransportQueueStore().enqueue({
        sessionName,
        clientMessageId: 'old-private-message',
        commandId: 'old-private-message',
        text: 'must never reach the replacement session',
        now: createdAt - 1,
        privateMaterialJson: JSON.stringify({ text: 'must never reach the replacement session' }),
      });
      const restartMock = makeMockProvider();
      const restarted = new TransportSessionRuntime(
        restartMock.provider,
        sessionName,
        before,
        { sessionCreatedAt: createdAt },
      );
      await restarted.initialize({ sessionKey: sessionName });

      expect(restarted.rehydratePendingFromStore()).toBe(0);
      expect(restarted.pendingEntries).toEqual([]);
      expect(restartMock.provider.send).not.toHaveBeenCalled();
      expect(getTransportQueueStore().readSnapshot(sessionName).pendingMessageEntries).toEqual([]);
      expect(getTransportQueueStore().readPrivateDispatchMaterial(sessionName, 'old-private-message', before))
        .toBeUndefined();
      expect(restarted.rebindQueueRecipient(before, after)).toBe(true);
      expect(getTransportQueueStore().queueBelongsTo(sessionName, after)).toBe(true);
      await restarted.kill();
    });

    it('continues a stale-ghost purge across the runtime bounded batch cursor', async () => {
      const sessionName = 'deck_legacy_stale_batched_brain';
      const createdAt = Date.now();
      const recipient = { sessionInstanceId: 'batched-instance', runtimeEpoch: 'batched-epoch' };
      for (let index = 0; index < 65; index++) {
        const id = `old-${String(index).padStart(3, '0')}`;
        getTransportQueueStore().enqueue({
          sessionName,
          clientMessageId: id,
          commandId: id,
          text: `old private ${index}`,
          now: createdAt - 1,
          privateMaterialJson: JSON.stringify({ text: `old private ${index}` }),
        });
      }
      const restartMock = makeMockProvider();
      const restarted = new TransportSessionRuntime(
        restartMock.provider,
        sessionName,
        recipient,
        { sessionCreatedAt: createdAt },
      );
      await restarted.initialize({ sessionKey: sessionName });

      expect(restarted.rehydratePendingFromStore()).toBe(0);
      expect(getTransportQueueStore().readSnapshot(sessionName).pendingMessageEntries).toEqual([]);
      expect(getTransportQueueStore().queueBelongsTo(sessionName, recipient)).toBe(true);
      expect(restartMock.provider.send).not.toHaveBeenCalled();
      await restarted.kill();
    });

    it('adopts a legacy row before an active-turn append and records one delivery tombstone', async () => {
      const sessionName = 'deck_legacy_append_brain';
      const createdAt = Date.now() - 10_000;
      const recipient = { sessionInstanceId: 'legacy-append-instance', runtimeEpoch: 'legacy-append-epoch' };
      getTransportQueueStore().enqueue({
        sessionName,
        clientMessageId: 'legacy-append',
        commandId: 'legacy-append',
        text: 'append the stranded row',
        now: createdAt + 1,
        privateMaterialJson: JSON.stringify({
          clientMessageId: 'legacy-append',
          text: 'append the stranded row',
        }),
      });
      const appendMock = makeMockProvider();
      appendMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      appendMock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      const restarted = new TransportSessionRuntime(
        appendMock.provider,
        sessionName,
        recipient,
        { sessionCreatedAt: createdAt },
      );
      await restarted.initialize({ sessionKey: sessionName });
      restarted.send('active foreground', 'active-foreground');
      await waitForProviderSendCount(appendMock.provider, 1);

      expect(restarted.rehydratePendingFromStore()).toBe(1);
      await expect(restarted.appendPendingMessagesToActiveTurn(
        ['legacy-append'],
        'legacy-append-frame',
      )).resolves.toEqual(expect.objectContaining({ status: 'delivered' }));
      expect(appendMock.provider.notifyActiveDelegation).toHaveBeenCalledOnce();
      expect(appendMock.provider.notifyActiveDelegation).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        text: 'append the stranded row',
      }));
      expect(getTransportQueueStore().hasDeliveryTombstone(sessionName, 'legacy-append')).toBe(true);
      expect(restarted.rehydratePendingFromStore()).toBe(0);
      await restarted.kill();
    });

    it('drains the rehydrated message to the provider once idle', async () => {
      runtime.send('first');
      await waitForProviderSendCount(mock.provider, 1);
      runtime.send('second', 'msg-2');

      const { restartMock, restarted } = await simulateRestart();
      expect(restarted.rehydratePendingFromStore()).toBe(1);
      expect(restarted.drainPendingIfIdle('test')).toBe(true);

      await waitForProviderSendCount(restartMock.provider, 1);
      expect(restartMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        assembledMessage: expect.stringContaining('second'),
      }));
    });

    it('is idempotent — a second rehydrate does not double-recover the same id', async () => {
      runtime.send('first');
      await waitForProviderSendCount(mock.provider, 1);
      runtime.send('second', 'msg-2');

      const { restarted } = await simulateRestart();
      expect(restarted.rehydratePendingFromStore()).toBe(1);
      expect(restarted.rehydratePendingFromStore()).toBe(0); // already live → deduped
      expect(restarted.pendingCount).toBe(1);
    });

    it('scrubs orphaned peer-audit rows before rehydrate while preserving ordinary queued work', async () => {
      runtime.send('first');
      await waitForProviderSendCount(mock.provider, 1);
      expect(runtime.send('ordinary survives', 'ordinary-restart')).toBe('queued');
      expect(runtime.send('private audit brief', 'audit-restart', undefined, undefined, {
        peerAudit: { contractVersion: 'peer_audit_v1', attemptHash: 'attempt_hash' },
      })).toBe('queued');

      const { restartMock, restarted } = await simulateRestart();
      expect(restarted.rehydratePendingFromStore()).toBe(1);
      expect(restarted.pendingEntries).toEqual([
        { clientMessageId: 'ordinary-restart', text: 'ordinary survives' },
      ]);
      expect(restarted.drainPendingIfIdle('peer-audit-orphan-test')).toBe(true);
      await waitForProviderSendCount(restartMock.provider, 1);
      expect(restartMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        assembledMessage: expect.stringContaining('ordinary survives'),
      }));
      expect(JSON.stringify(restartMock.provider.send.mock.calls)).not.toContain('private audit brief');
    });

    it('rehydrates preserved delegation reply routing instead of demoting it to ordinary FIFO metadata', async () => {
      const sessionName = 'deck_delegation_private_restart';
      const clientMessageId = 'delegation-private-restart';
      getTransportQueueStore().enqueue({
        sessionName,
        clientMessageId,
        commandId: clientMessageId,
        text: 'delegation completed while runtime relaunched',
        privateMaterialJson: JSON.stringify({
          clientMessageId,
          text: 'delegation completed while runtime relaunched',
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.DELEGATION_REPLY,
          delegationReply: { delegationId: 'delegation-restart-1' },
        }),
      });

      const { restarted } = await simulateRestart(sessionName);
      expect(restarted.rehydratePendingFromStore()).toBe(1);
      expect(restarted.pendingEntriesForResend).toEqual([
        expect.objectContaining({
          clientMessageId,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.DELEGATION_REPLY,
          delegationReply: { delegationId: 'delegation-restart-1' },
        }),
      ]);
    });

    it('does NOT recover a handoff_inflight entry (may already have executed at the provider)', async () => {
      runtime.send('first');
      await waitForProviderSendCount(mock.provider, 1);
      runtime.send('second', 'msg-2');
      // Entry was mid-dispatch (handoff lease) when the daemon died — re-sending
      // risks double execution, so it must be left for proof-backed recovery.
      getTransportQueueStore().markHandoffInFlight('deck_test_brain', ['msg-2']);

      const { restarted } = await simulateRestart();
      expect(restarted.rehydratePendingFromStore()).toBe(0);
      expect(restarted.pendingCount).toBe(0);
    });

    it('restores an expired handoff under the same id before rehydrating after restart', async () => {
      runtime.send('first');
      await waitForProviderSendCount(mock.provider, 1);
      runtime.send('expired handoff', 'msg-expired-handoff');
      const expiredAt = Date.now() - 10_000;
      expect(getTransportQueueStore().markHandoffInFlight(
        'deck_test_brain',
        ['msg-expired-handoff'],
        1,
        expiredAt,
      )).toHaveLength(1);

      const { restarted } = await simulateRestart();
      expect(restarted.rehydratePendingFromStore()).toBe(1);
      expect(restarted.pendingEntries).toEqual([
        { clientMessageId: 'msg-expired-handoff', text: 'expired handoff' },
      ]);
    });

    it('does NOT recover an already-delivered entry', async () => {
      runtime.send('first');
      await waitForProviderSendCount(mock.provider, 1);
      runtime.send('second', 'msg-2');
      // The turn actually dispatched before the crash — finalizeSent writes the
      // delivery tombstone that keeps it from resurrecting.
      getTransportQueueStore().finalizeSent('deck_test_brain', 'msg-2');

      const { restarted } = await simulateRestart();
      expect(restarted.rehydratePendingFromStore()).toBe(0);
      expect(restarted.pendingCount).toBe(0);
    });

    it('is a no-op when SQLite holds no queued entries', async () => {
      const { restarted } = await simulateRestart('deck_test_fresh');
      expect(restarted.rehydratePendingFromStore()).toBe(0);
      expect(restarted.pendingCount).toBe(0);
    });
  });

  it('places front-queued ask answers before ordinary pending messages when busy', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);

    expect(runtime.send('ordinary queued 1', 'msg-queued-1')).toBe('queued');
    expect(runtime.send('ordinary queued 2', 'msg-queued-2')).toBe('queued');
    expect(runtime.send('selected option', 'msg-ask-answer', undefined, undefined, { queuePlacement: 'front' })).toBe('queued');

    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual([
      'msg-ask-answer',
      'msg-queued-1',
      'msg-queued-2',
    ]);
    expect(runtime.pendingMessages).toEqual([
      'selected option',
      'ordinary queued 1',
      'ordinary queued 2',
    ]);
  });

  it('queues re-entrant sends from onStatusChange while a dispatch is starting', async () => {
    let reentrantResult: 'sent' | 'queued' | null = null;
    let triggered = false;

    runtime.onStatusChange = (status) => {
      if (status === 'thinking' && !triggered) {
        triggered = true;
        reentrantResult = runtime.send('second', 'msg-status-reentrant');
      }
    };

    expect(runtime.send('first', 'msg-first')).toBe('sent');
    expect(reentrantResult).toBe('queued');
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-status-reentrant', text: 'second' },
    ]);

    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
  });

  it('direct codex-sdk long-turn probe keeps file-analysis follow-up sends queued until completion', async () => {
    const sdkMock = makeMockProvider('codex-sdk');
    const sessionName = 'deck_sdk_probe_codex_sdk_brain';
    const sdkRuntime = new TransportSessionRuntime(sdkMock.provider, sessionName);
    await sdkRuntime.initialize({
      ...defaultConfig,
      sessionKey: sessionName,
      sessionName,
      projectName: 'sdk_probe',
      cwd: process.cwd(),
      fresh: true,
    });

    let startOfTurnResult: 'sent' | 'queued' | null = null;
    let drainedEntries: PendingTransportMessage[] = [];
    let triggered = false;
    sdkRuntime.onStatusChange = (status) => {
      if (status === 'thinking' && !triggered) {
        triggered = true;
        startOfTurnResult = sdkRuntime.send('queued while thinking begins', 'msg-codex-start-reentrant');
      }
    };
    sdkRuntime.onDrain = (entries) => {
      drainedEntries = entries.map((entry) => ({ ...entry }));
    };

    const longAnalysisPrompt = [
      'Read these files, analyze the idle/queue behavior, and explain your reasoning while you work:',
      '- src/agent/transport-session-runtime.ts',
      '- src/agent/session-manager.ts',
      '- src/daemon/openspec-auto-deliver-orchestrator.ts',
      '- test/daemon/transport-session-runtime.test.ts',
      '',
      'Focus on whether a second user message can bypass the queue while this turn is still running.',
    ].join('\n');

    expect(sdkRuntime.send(longAnalysisPrompt, 'msg-codex-first')).toBe('sent');
    expect(startOfTurnResult).toBe('queued');
    expect(sdkRuntime.pendingEntries).toEqual([
      { clientMessageId: 'msg-codex-start-reentrant', text: 'queued while thinking begins' },
    ]);

    await flushDispatch();
    expect(sdkMock.provider.send).toHaveBeenCalledTimes(1);
    expect(sdkMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      userMessage: longAnalysisPrompt,
    }));

    sdkMock.fireStatus('sess-1', { status: 'reading-files', label: 'Reading src/agent/transport-session-runtime.ts' });
    sdkMock.fireDelta('sess-1');
    expect(sdkRuntime.getStatus()).toBe('streaming');
    expect(sdkRuntime.send('queued while codex is reading transport runtime', 'msg-codex-reading-runtime')).toBe('queued');

    sdkMock.fireStatus('sess-1', { status: 'analyzing', label: 'Analyzing session-manager callbacks' });
    sdkMock.fireDelta('sess-1');
    expect(sdkRuntime.send('queued while codex is analyzing session manager', 'msg-codex-analyzing-session-manager')).toBe('queued');

    sdkMock.fireStatus('sess-1', { status: 'explaining', label: 'Explaining queue behavior' });
    sdkMock.fireDelta('sess-1');
    expect(sdkRuntime.send('queued while codex is explaining findings', 'msg-codex-explaining')).toBe('queued');

    expect(sdkRuntime.pendingEntries).toEqual([
      { clientMessageId: 'msg-codex-start-reentrant', text: 'queued while thinking begins' },
      { clientMessageId: 'msg-codex-reading-runtime', text: 'queued while codex is reading transport runtime' },
      { clientMessageId: 'msg-codex-analyzing-session-manager', text: 'queued while codex is analyzing session manager' },
      { clientMessageId: 'msg-codex-explaining', text: 'queued while codex is explaining findings' },
    ]);
    expect(sdkMock.provider.send).toHaveBeenCalledTimes(1);

    sdkMock.fireComplete('sess-1');
    await flushDispatch();

    expect(drainedEntries).toEqual([
      { clientMessageId: 'msg-codex-start-reentrant', text: 'queued while thinking begins' },
      { clientMessageId: 'msg-codex-reading-runtime', text: 'queued while codex is reading transport runtime' },
      { clientMessageId: 'msg-codex-analyzing-session-manager', text: 'queued while codex is analyzing session manager' },
      { clientMessageId: 'msg-codex-explaining', text: 'queued while codex is explaining findings' },
    ]);
    expect(sdkRuntime.pendingCount).toBe(0);
    expect(sdkMock.provider.send).toHaveBeenCalledTimes(2);
    expect(sdkMock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({
      userMessage: [
        'queued while thinking begins',
        'queued while codex is reading transport runtime',
        'queued while codex is analyzing session manager',
        'queued while codex is explaining findings',
      ].join('\n\n'),
    }));

    await sdkRuntime.kill();
  });

  it('send() queues when any active-turn marker is present, even if the sending flag is stale', async () => {
    runtime.send('first', 'msg-active-1');
    await flushDispatch();

    const internal = runtime as unknown as {
      _sending: boolean;
    };
    internal._sending = false;

    expect(runtime.send('second', 'msg-active-2')).toBe('queued');
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-active-2', text: 'second' },
    ]);
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
  });

  it('diagnostic snapshot exposes active dispatch and pending queue state', async () => {
    const providerDiagnostics = {
      provider: 'mock',
      runningTurnId: 'turn-1',
      activeItemCount: 1,
      customProviderField: false,
    };
    (mock.provider as TransportProvider).getSessionDiagnostics = vi.fn().mockReturnValue(providerDiagnostics);

    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('second', 'cmd-second');

    const snapshot = runtime.getDiagnosticSnapshot(runtime.lastActivityAt + 250);
    expect(snapshot).toMatchObject({
      status: 'thinking',
      sending: true,
      pendingCount: 1,
      activeDispatchCount: 1,
      stalePendingRecoveryActive: false,
      providerSessionBound: true,
      providerDiagnostics,
      lastActivityAgeMs: 250,
    });
    expect(mock.provider.getSessionDiagnostics).toHaveBeenCalledWith('sess-1');
    expect(snapshot.pendingVersion).toBeGreaterThanOrEqual(1);
  });

  it.each([
    ['Claude task', SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK, SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK],
    ['Claude runtime', SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK, SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_RUNTIME_AGENT],
    ['Codex runtime', SDK_SUBAGENT_PROVIDERS.CODEX_SDK, SDK_SUBAGENT_PROVIDER_KINDS.CODEX_RUNTIME_AGENT],
    ['Qwen runtime', SDK_SUBAGENT_PROVIDERS.QWEN, SDK_SUBAGENT_PROVIDER_KINDS.QWEN_RUNTIME_AGENT],
    ['Antigravity runtime', SDK_SUBAGENT_PROVIDERS.AGY_SDK, SDK_SUBAGENT_PROVIDER_KINDS.AGY_RUNTIME_AGENT],
    ['Muse runtime', SDK_SUBAGENT_PROVIDERS.MUSE_CODE_SDK, SDK_SUBAGENT_PROVIDER_KINDS.MUSE_RUNTIME_AGENT],
  ] as const)('treats backgrounded %s SDK sub-agent heartbeats as non-blocking display state', async (_label, provider, providerKind) => {
    runtime.send('spawn a long helper', 'cmd-parent');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.getStatus()).toBe('idle');

    const backgroundedSubagentTool: ToolCallEvent = {
      id: `${provider}:deck_test_brain:runtime:019f-child`,
      name: 'SDK Sub-agent',
      status: 'running',
      input: { action: 'sdk-subagent', description: 'sleep 600' },
      detail: {
        kind: SDK_SUBAGENT_DETAIL_KIND,
        schemaVersion: 1,
        provider,
        status: SDK_SUBAGENT_STATUS.RUNNING,
        label: 'SDK Sub-agent running',
        meta: {
          isSdkSubagent: true,
          schemaVersion: 1,
          provider,
          providerKind,
          canonicalKey: `${provider}:deck_test_brain:runtime:019f-child`,
          agentPath: '019f-child',
          rawStatus: 'running',
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          active: true,
          terminal: false,
          backgrounded: true,
        },
      },
    };

    mock.fireTool('sess-1', backgroundedSubagentTool);
    await flushDispatch();
    expect((runtime as unknown as { _openTools: Map<string, unknown> })._openTools.size).toBe(0);

    await runtime.cancel();
    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expect(runtime.getStatus()).toBe('idle');

    expect(runtime.send('next user message', 'cmd-after-subagent-heartbeat')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 2);
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('closes runtime-local open tools on provider completion so idle and queued drain are not blocked', async () => {
    runtime.send('run a short tool', 'cmd-tool-parent');
    await waitForProviderSendCount(mock.provider, 1);

    mock.fireTool('sess-1', {
      id: 'tool-stuck-open',
      name: 'Bash',
      status: 'running',
      input: { command: 'true' },
    });
    await flushDispatch();
    expect((runtime as unknown as { _openTools: Map<string, unknown> })._openTools.size).toBe(1);

    expect(runtime.send('next queued message', 'cmd-after-tool-complete')).toBe('queued');
    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);

    expect((runtime as unknown as { _openTools: Map<string, unknown> })._openTools.size).toBe(0);
    expect(runtime.pendingEntries).toEqual([]);
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'tool.result',
      expect.objectContaining({
        toolCallId: 'tool-stuck-open',
        tool: 'Bash',
        terminalStatus: 'succeeded',
        terminalReason: 'provider_result',
      }),
      expect.objectContaining({ source: 'daemon', confidence: 'high' }),
    );
  });

  it('does not synthesize a terminal for Claude local_bash when its foreground turn completes', async () => {
    runtime.send('start a detached render', 'cmd-local-bash-parent');
    await waitForProviderSendCount(mock.provider, 1);

    const canonicalKey = 'claude:deck_test_brain:background-render';
    mock.fireTool('sess-1', {
      id: canonicalKey,
      name: 'Bash',
      status: 'running',
      input: {
        action: 'claude-bash-task',
        description: 'Render all video frames',
      },
      detail: {
        kind: SDK_SUBAGENT_DETAIL_KIND,
        summary: 'Claude Bash task',
        meta: {
          isSdkSubagent: true,
          schemaVersion: 1,
          provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
          providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK,
          canonicalKey,
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          rawStatus: 'running',
          active: true,
          terminal: false,
          backgrounded: true,
          taskType: SDK_SUBAGENT_TASK_TYPES.LOCAL_BASH,
          taskId: 'background-render',
        },
      },
    });
    await flushDispatch();

    expect((runtime as unknown as { _openTools: Map<string, unknown> })._openTools.size).toBe(0);
    mock.fireComplete('sess-1');
    await flushDispatch();

    expect(runtime.getStatus()).toBe('idle');
    expect(timelineEmitterEmitMock).not.toHaveBeenCalledWith(
      'deck_test_brain',
      'tool.result',
      expect.objectContaining({ toolCallId: canonicalKey }),
      expect.anything(),
    );
  });

  it('diagnostic snapshot keeps the latest provider error for recovery debugging', async () => {
    runtime.send('fail this turn', 'cmd-fail');
    await waitForProviderSendCount(mock.provider, 1);

    const beforeError = Date.now();
    mock.fireError('sess-1', {
      code: 'PROVIDER_ERROR',
      message: 'raw provider failure',
      recoverable: false,
    });

    expect(runtime.getDiagnosticSnapshot().lastProviderError).toMatchObject({
      code: 'PROVIDER_ERROR',
      message: 'raw provider failure',
      recoverable: false,
    });
    expect(runtime.getDiagnosticSnapshot().lastProviderError?.at).toBeGreaterThanOrEqual(beforeError);
  });

  it('treats provider status, usage, and approval callbacks as turn liveness evidence', async () => {
    const internal = runtime as unknown as {
      _lastActivityAt: number;
    };

    internal._lastActivityAt = 1_000;
    mock.fireStatus('sess-1', { status: 'thinking', label: 'Thinking...' });
    expect(runtime.lastActivityAt).toBeGreaterThan(1_000);

    internal._lastActivityAt = 1_000;
    mock.fireUsage('sess-1', { usage: { input_tokens: 10 }, model: 'test-model' });
    expect(runtime.lastActivityAt).toBeGreaterThan(1_000);

    const approvals: Array<Record<string, unknown>> = [];
    runtime.onApprovalRequest = (request) => approvals.push(request as unknown as Record<string, unknown>);
    internal._lastActivityAt = 1_000;
    mock.fireApproval('sess-1', { id: 'approval-1', description: 'Allow tool?', tool: 'shell' });
    expect(runtime.lastActivityAt).toBeGreaterThan(1_000);
    expect(approvals).toEqual([
      { id: 'approval-1', description: 'Allow tool?', tool: 'shell' },
    ]);

    internal._lastActivityAt = 1_000;
    mock.fireStatus('other-session', { status: 'thinking', label: 'Wrong session' });
    mock.fireUsage('other-session', { usage: { input_tokens: 99 } });
    mock.fireApproval('other-session', { id: 'approval-other', description: 'Wrong session' });
    expect(runtime.lastActivityAt).toBe(1_000);
    expect(approvals).toHaveLength(1);
  });

  it('bumps pendingVersion monotonically on every queue mutation (desync guard)', async () => {
    // The UI uses this monotonic version to drop stale out-of-order snapshots.
    // Every mutation MUST advance it so a late pre-mutation snapshot is rejected.
    expect(runtime.pendingVersion).toBe(0);

    runtime.send('first'); // dispatched immediately (idle) — not a queue mutation
    await flushDispatch();
    expect(runtime.pendingVersion).toBe(0);

    // enqueue while busy → bump
    runtime.send('second', 'q2');
    runtime.send('third', 'q3');
    expect(runtime.pendingVersion).toBe(2);
    expect(runtime.pendingCount).toBe(2);

    // edit → bump
    expect(runtime.editPendingMessage('q2', 'second edited')).toBe(true);
    expect(runtime.pendingVersion).toBe(3);

    // remove → bump
    expect(runtime.removePendingMessage('q3')).not.toBeNull();
    expect(runtime.pendingVersion).toBe(4);

    // no-op edit/remove (unknown id) → NO bump
    expect(runtime.editPendingMessage('nope', 'x')).toBe(false);
    expect(runtime.removePendingMessage('nope')).toBeNull();
    expect(runtime.pendingVersion).toBe(4);

    // drain on turn completion → bump (queue empties, one entry 'q2' left)
    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.pendingCount).toBe(0);
    // The drain now records the lease transition and the acceptance/finalize
    // transition separately, so the durable version advances twice.
    expect(runtime.pendingVersion).toBe(6);
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'transport.queue.delivery',
      expect.objectContaining({
        type: 'transport.queue.delivery',
        sessionName: 'deck_test_brain',
        clientMessageId: 'q2',
        queueEpoch: expect.any(String),
        queueAuthorityId: expect.any(String),
        pendingMessageVersion: expect.any(Number),
        deliveryFrameId: expect.any(String),
        deliveryFrameVersion: expect.any(Number),
      }),
      expect.objectContaining({ source: 'daemon', confidence: 'high' }),
    );
  });

  it('fails closed on provider active/stale snapshots and drains after current-clear without Stop', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued while provider active', 'cmd-queued');

    let snapshotMode: 'active' | 'stale' | 'clear' = 'active';
    const currentGeneration = { scope: 'session' as const, sessionName: 'deck_test_brain', generation: 1 };
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => {
      if (snapshotMode === 'active') {
        return {
          status: 'current',
          activeWorkCount: 1,
          activeToolCount: 1,
          busyReasons: ['provider_tool_item'],
          generation: currentGeneration,
          updatedAt: Date.now(),
        };
      }
      if (snapshotMode === 'stale') {
        return {
          status: 'stale',
          activeWorkCount: 0,
          activeToolCount: 0,
          busyReasons: [],
          generation: currentGeneration,
          updatedAt: Date.now() - 60_000,
        };
      }
      return {
        status: 'current',
        activeWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
        generation: currentGeneration,
        updatedAt: Date.now(),
      };
    });

    mock.fireComplete('sess-1');
    await flushDispatch();
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    expect(runtime.pendingCount).toBe(1);
    expect(runtime.getStatus()).toBe('tool_running');
    expect(runtime.getDiagnosticSnapshot().busyReasons).toContain('provider_tool_item');

    snapshotMode = 'stale';
    expect(runtime.drainPendingIfIdle('health-poll-stale')).toBe(false);
    expect(runtime.pendingCount).toBe(1);
    expect(runtime.getDiagnosticSnapshot().busyReasons).toContain('snapshot_stale');

    snapshotMode = 'clear';
    expect(runtime.drainPendingIfIdle('health-poll-clear')).toBe(true);
    await waitForProviderSendCount(mock.provider, 2);
    expect(runtime.pendingCount).toBe(0);
  });

  it('treats session-local stale provider generation as blocking evidence', async () => {
    runtime.send('first generation turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 0 },
      updatedAt: Date.now(),
    }));
    const snapshot = runtime.getDiagnosticSnapshot();
    expect(snapshot.blockingWorkCount).toBeGreaterThan(0);
    expect(snapshot.busyReasons).toContain('snapshot_stale');
  });

  it('does not let a zero-work old-generation snapshot block a settled runtime without Stop', async () => {
    runtime.send('first generation turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.getStatus()).toBe('idle');

    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 0 },
      updatedAt: Date.now(),
    }));

    const settledSnapshot = runtime.getDiagnosticSnapshot();
    expect(settledSnapshot.blockingWorkCount).toBe(0);
    expect(settledSnapshot.busyReasons).not.toContain('snapshot_stale');

    expect(runtime.send('second generation turn', 'cmd-second')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'second generation turn',
      assembledMessage: 'second generation turn',
    }));
  });

  it('fails closed when provider clear snapshot lacks current runtime attribution', async () => {
    runtime.send('first generation turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      providerDiagnosticGeneration: 'codex-turn-1',
      updatedAt: Date.now(),
    }));
    const snapshot = runtime.getDiagnosticSnapshot();
    expect(snapshot.blockingWorkCount).toBeGreaterThan(0);
    expect(snapshot.busyReasons).toContain('snapshot_unavailable');
  });

  it('fails closed when provider active-work snapshot throws', async () => {
    runtime.send('first generation turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => {
      throw new Error('SECRET_PROVIDER_PAYLOAD');
    });
    const snapshot = runtime.getDiagnosticSnapshot();
    expect(snapshot.blockingWorkCount).toBeGreaterThan(0);
    expect(snapshot.busyReasons).toContain('snapshot_error');
  });

  it('does not let an unattributed pre-dispatch clear snapshot block the first send', async () => {
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      providerDiagnosticGeneration: 'codex-before-first-turn',
      updatedAt: Date.now(),
    }));

    runtime.send('first turn must dispatch', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);

    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({
      userMessage: 'first turn must dispatch',
      activityGeneration: {
        scope: 'session',
        sessionName: 'deck_test_brain',
        generation: 1,
      },
    });
  });

  it('attaches runtime activityGeneration to provider payloads', async () => {
    runtime.send('turn with generation', 'cmd-gen');
    await waitForProviderSendCount(mock.provider, 1);
    const payload = mock.provider.send.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload.activityGeneration).toMatchObject({
      scope: 'session',
      sessionName: 'deck_test_brain',
      generation: 1,
    });
  });

  it('emits an abandoned synthetic tool terminal when dispatch generation rolls over', async () => {
    runtime.send('first generation turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireTool('sess-1', {
      id: 'tool-old',
      name: 'Bash',
      status: 'running',
    });
    expect(runtime.getDiagnosticSnapshot().activeToolCount).toBe(1);

    const internal = runtime as unknown as {
      _dispatchTurn: (message: string, clientMessageId?: string) => void;
    };
    internal._dispatchTurn('second generation turn', 'cmd-second');
    await waitForProviderSendCount(mock.provider, 2);

    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'tool.result',
      expect.objectContaining({
        toolCallId: 'tool-old',
        tool: 'Bash',
        terminalStatus: 'abandoned',
        terminalReason: 'generation_rollover',
        activityGeneration: {
          scope: 'session',
          sessionName: 'deck_test_brain',
          generation: 1,
        },
      }),
      expect.objectContaining({
        source: 'daemon',
        confidence: 'high',
        eventId: expect.stringContaining('tool-old:abandoned:generation_rollover'),
      }),
    );
  });

  it('emits clean idle when provider completion closes the last open tool', async () => {
    const statuses: string[] = [];
    runtime.onStatusChange = (status) => {
      statuses.push(status);
    };

    runtime.send('turn with background tool', 'cmd-tool-idle');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireTool('sess-1', {
      id: 'tool-background',
      name: 'Agent',
      status: 'running',
    });
    mock.fireComplete('sess-1');
    await flushDispatch();

    expect(runtime.getDiagnosticSnapshot().blockingWorkCount).toBe(0);
    expect(runtime.getDiagnosticSnapshot().busyReasons).not.toContain('open_tool_call');
    expect(statuses.at(-1)).toBe('idle');

    mock.fireTool('sess-1', {
      id: 'tool-background',
      name: 'Agent',
      status: 'complete',
    });
    await flushDispatch();

    expect(runtime.getDiagnosticSnapshot().blockingWorkCount).toBe(0);
    expect(statuses.at(-1)).toBe('idle');
  });

  it('injects stable preference context only once per provider conversation', async () => {
    const preferencePreamble = `${PREFERENCE_CONTEXT_START}\n- Use pnpm\n${PREFERENCE_CONTEXT_END}`;

    runtime.send('first preference-aware turn', 'pref-once-1', undefined, preferencePreamble);
    await flushDispatch();
    mock.fireComplete('sess-1');
    await flushDispatch();

    runtime.send('second preference-aware turn', 'pref-once-2', undefined, preferencePreamble);
    await flushDispatch();

    const firstPayload = mock.provider.send.mock.calls[0]?.[1] as Record<string, unknown>;
    const secondPayload = mock.provider.send.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(firstPayload.messagePreamble).toContain('Use pnpm');
    expect(String(firstPayload.assembledMessage)).toContain('Use pnpm');
    expect(secondPayload.messagePreamble).toBeUndefined();
    expect(secondPayload.assembledMessage).toBe('second preference-aware turn');
  });

  it('injects unchanged supervision contracts once and then sends only their stable reference', async () => {
    const supervisionPreamble = buildSupervisionExecutionPreamble('en');

    runtime.send('first supervised turn', 'supervision-once-1', undefined, supervisionPreamble);
    await flushDispatch();
    mock.fireComplete('sess-1');
    await flushDispatch();

    runtime.send('second supervised turn', 'supervision-once-2', undefined, supervisionPreamble);
    await flushDispatch();

    const firstPayload = mock.provider.send.mock.calls[0]?.[1] as Record<string, unknown>;
    const secondPayload = mock.provider.send.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(firstPayload.messagePreamble).toContain(SUPERVISION_CONTRACT_PREAMBLE_START);
    expect(firstPayload.messagePreamble).toContain('"contractId":"supervision_orchestrator_context_v1"');
    expect(firstPayload.messagePreamble).toContain(SUPERVISION_CONTRACT_PREAMBLE_END);
    expect(secondPayload.messagePreamble).toBe(SUPERVISION_CONTRACTS_IN_FORCE_REFERENCE);
    expect(String(secondPayload.assembledMessage)).toContain(SUPERVISION_CONTRACTS_IN_FORCE_REFERENCE);
    expect(String(secondPayload.assembledMessage)).not.toContain('"contractId":"supervision_orchestrator_context_v1"');
  });

  it('re-injects a changed supervision contract block and resets it after compaction', async () => {
    const englishPreamble = buildSupervisionExecutionPreamble('en');
    const changedPreamble = buildSupervisionExecutionPreamble('zh-CN').replace('"v":1', '"v":2');

    runtime.send('seed contracts', 'supervision-change-1', undefined, englishPreamble);
    await flushDispatch();
    mock.fireComplete('sess-1');
    await flushDispatch();

    runtime.send('contract changed', 'supervision-change-2', undefined, changedPreamble);
    await flushDispatch();
    const changedPayload = mock.provider.send.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(changedPayload.messagePreamble).toContain(SUPERVISION_CONTRACT_PREAMBLE_START);
    expect(changedPayload.messagePreamble).toContain('"v":2');
    expect(changedPayload.messagePreamble).not.toBe(SUPERVISION_CONTRACTS_IN_FORCE_REFERENCE);
    mock.fireComplete('sess-1');
    await flushDispatch();

    runtime.send('/compact', 'supervision-compact-control', undefined, changedPreamble);
    await flushDispatch();
    expect((mock.provider.send.mock.calls[2]?.[1] as Record<string, unknown>).messagePreamble).toBeUndefined();
    mock.fireComplete('sess-1', {
      kind: 'system',
      role: 'system',
      content: 'Codex context compacted.',
      metadata: { provider: 'codex-sdk', [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact' },
    });
    await flushDispatch();

    runtime.send('after compact', 'supervision-change-3', undefined, changedPreamble);
    await flushDispatch();
    const afterCompactPayload = mock.provider.send.mock.calls[3]?.[1] as Record<string, unknown>;
    expect(afterCompactPayload.messagePreamble).toContain(SUPERVISION_CONTRACT_PREAMBLE_START);
    expect(afterCompactPayload.messagePreamble).toContain('"v":2');
  });

  it('chooses only the last supervision contract block across one queued batch', async () => {
    const englishPreamble = buildSupervisionExecutionPreamble('en');
    const changedPreamble = buildSupervisionExecutionPreamble('zh-CN').replace('"v":1', '"v":2');

    runtime.send('active unsupervised turn', 'supervision-batch-seed');
    await flushDispatch();
    expect(runtime.send('queued old contracts', 'supervision-batch-old', undefined, englishPreamble)).toBe('queued');
    expect(runtime.send('queued new contracts', 'supervision-batch-new', undefined, changedPreamble)).toBe('queued');

    mock.fireComplete('sess-1');
    await flushDispatch();

    const batchPayload = mock.provider.send.mock.calls[1]?.[1] as Record<string, unknown>;
    const preamble = String(batchPayload.messagePreamble);
    expect(preamble.match(new RegExp(SUPERVISION_CONTRACT_PREAMBLE_START, 'g'))).toHaveLength(1);
    expect(preamble.match(/"contractId":"supervision_orchestrator_context_v1"/g)).toHaveLength(1);
    expect(preamble).toContain('"v":2');
    expect(preamble).not.toContain('"v":1,"role":"orchestrator"');
  });

  it('rolls back a rejected queued-batch contract reservation', async () => {
    const englishPreamble = buildSupervisionExecutionPreamble('en');
    const changedPreamble = buildSupervisionExecutionPreamble('zh-CN').replace('"v":1', '"v":2');

    runtime.send('active unsupervised turn', 'supervision-rollback-seed');
    await flushDispatch();
    runtime.send('queued old contracts', 'supervision-rollback-old', undefined, englishPreamble);
    runtime.send('queued new contracts', 'supervision-rollback-new', undefined, changedPreamble);
    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: 'TRANSPORT_TURN_TIMEOUT',
      message: 'provider did not accept the contract batch',
      recoverable: false,
    });

    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.getStatus()).toBe('error');

    runtime.send('retry after rejection', 'supervision-rollback-retry', undefined, changedPreamble);
    await flushDispatch();
    const retryPayload = mock.provider.send.mock.calls[2]?.[1] as Record<string, unknown>;
    expect(retryPayload.messagePreamble).toContain(SUPERVISION_CONTRACT_PREAMBLE_START);
    expect(retryPayload.messagePreamble).toContain('"v":2');
    expect(retryPayload.messagePreamble).not.toBe(SUPERVISION_CONTRACTS_IN_FORCE_REFERENCE);
  });

  it('does not attach preference context to control messages and re-injects it after compaction', async () => {
    const preferencePreamble = `${PREFERENCE_CONTEXT_START}\n- Use pnpm\n${PREFERENCE_CONTEXT_END}`;

    runtime.send('first preference-aware turn', 'pref-compact-1', undefined, preferencePreamble);
    await flushDispatch();
    mock.fireComplete('sess-1');
    await flushDispatch();

    runtime.send('/compact', 'pref-compact-control', undefined, preferencePreamble);
    await flushDispatch();
    const compactPayload = mock.provider.send.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(compactPayload.userMessage).toBe('/compact');
    expect(compactPayload.messagePreamble).toBeUndefined();
    expect(compactPayload.assembledMessage).toBe('/compact');

    mock.fireComplete('sess-1', {
      kind: 'system',
      role: 'system',
      content: 'Codex context compacted.',
      metadata: { provider: 'codex-sdk', [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact' },
    });
    await flushDispatch();

    runtime.send('after compact', 'pref-compact-2', undefined, preferencePreamble);
    await flushDispatch();
    const afterCompactPayload = mock.provider.send.mock.calls[2]?.[1] as Record<string, unknown>;
    expect(afterCompactPayload.messagePreamble).toContain('Use pnpm');
    expect(String(afterCompactPayload.assembledMessage)).toContain('Use pnpm');
  });

  it('emits a visible timeline block when /compact starts dispatching', async () => {
    expect(runtime.send('/compact', 'compact-block-1')).toBe('sent');

    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'session.state',
      {
        state: SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
        reason: SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
      },
      { source: 'daemon', confidence: 'high' },
    );
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      userMessage: '/compact',
    }));
  });

  it('rejects /compact before dispatch when provider compact capability is unsupported', () => {
    (mock.provider.capabilities as Record<string, unknown>).compact = {
      execution: 'unsupported',
      verified: false,
      completion: 'none',
      cancellation: 'none',
      reason: 'mock provider does not support compact',
    };

    expect(() => runtime.send('/compact')).toThrow('mock provider does not support compact');
    expect(mock.provider.send).not.toHaveBeenCalled();
    expect(timelineEmitterEmitMock).not.toHaveBeenCalledWith(
      'deck_test_brain',
      'session.state',
      expect.objectContaining({ state: SESSION_CONTROL_TIMELINE_STATE_COMPACTING }),
      expect.anything(),
    );
  });

  it('clears compacting observation across error, cancel, and idle boundaries while still re-injecting on completed compaction', async () => {
    const preferencePreamble = `${PREFERENCE_CONTEXT_START}\n- Use pnpm\n${PREFERENCE_CONTEXT_END}`;

    // 1. Seed preference context and verify second normal turn skips duplicate injection.
    runtime.send('seed turn', 'cmp-guard-1', undefined, preferencePreamble);
    await flushDispatch();
    expect((mock.provider.send.mock.calls[0]?.[1] as Record<string, unknown>).messagePreamble).toContain('Use pnpm');
    mock.fireComplete('sess-1');
    await flushDispatch();

    // 2. Provider reports compacting, then fails with provider error -> must NOT leak into next turn.
    runtime.send('turn fails mid compact', 'cmp-guard-2', undefined, preferencePreamble);
    await flushDispatch();
    expect((mock.provider.send.mock.calls[1]?.[1] as Record<string, unknown>).messagePreamble).toBeUndefined();
    mock.fireStatus('sess-1', { status: 'compacting' });
    mock.fireError('sess-1', { code: 'PROVIDER_ERROR', message: 'failed during compaction', recoverable: true });
    await flushDispatch();

    runtime.send('ordinary after errored compaction', 'cmp-guard-3', undefined, preferencePreamble);
    await flushDispatch();
    expect((mock.provider.send.mock.calls[2]?.[1] as Record<string, unknown>).messagePreamble).toBeUndefined();
    mock.fireComplete('sess-1');
    await flushDispatch();

    // 3. Provider reports compacting, then user triggers STOP cancel -> must NOT leak into next turn.
    runtime.send('turn cancelled mid compact', 'cmp-guard-4', undefined, preferencePreamble);
    await flushDispatch();
    expect((mock.provider.send.mock.calls[3]?.[1] as Record<string, unknown>).messagePreamble).toBeUndefined();
    mock.fireStatus('sess-1', { status: 'compacting' });
    await runtime.cancel();
    await flushDispatch();

    runtime.send('ordinary after cancelled compaction', 'cmp-guard-5', undefined, preferencePreamble);
    await flushDispatch();
    expect((mock.provider.send.mock.calls[4]?.[1] as Record<string, unknown>).messagePreamble).toBeUndefined();
    mock.fireComplete('sess-1');
    await flushDispatch();

    // 4. Late status: 'compacting' while idle must NOT taint subsequent turn completion.
    mock.fireStatus('sess-1', { status: 'compacting' });
    runtime.send('turn after late idle compacting', 'cmp-guard-6', undefined, preferencePreamble);
    await flushDispatch();
    mock.fireComplete('sess-1');
    await flushDispatch();

    runtime.send('ordinary after late idle compacting', 'cmp-guard-7', undefined, preferencePreamble);
    await flushDispatch();
    expect((mock.provider.send.mock.calls[6]?.[1] as Record<string, unknown>).messagePreamble).toBeUndefined();

    // 5. Real mid-turn compacting that completes cleanly still triggers re-injection on the next turn.
    mock.fireStatus('sess-1', { status: 'compacting' });
    mock.fireComplete('sess-1');
    await flushDispatch();

    runtime.send('ordinary after real completed compaction', 'cmp-guard-8', undefined, preferencePreamble);
    await flushDispatch();
    const afterRealCompactPayload = mock.provider.send.mock.calls[7]?.[1] as Record<string, unknown>;
    expect(afterRealCompactPayload.messagePreamble).toContain('Use pnpm');
    expect(String(afterRealCompactPayload.assembledMessage)).toContain('Use pnpm');
    mock.fireComplete('sess-1');
    await flushDispatch();

    // 6. Provider-initiated foreground turn (live provider snapshot, no local dispatch — e.g. retained task wake)
    // must still observe mid-turn compacting and re-inject on the next user turn after normal completion.
    let providerActive = true;
    mock.provider.getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: providerActive ? 1 : 0,
      activeToolCount: 0,
      busyReasons: providerActive ? ['retained_task_wake'] : [],
      updatedAt: Date.now(),
    })) as never;

    mock.fireStatus('sess-1', { status: 'compacting' });
    providerActive = false;
    mock.fireComplete('sess-1');
    await flushDispatch();

    runtime.send('after provider-initiated compaction', 'cmp-guard-9', undefined, preferencePreamble);
    await flushDispatch();
    const afterProviderCompactPayload = mock.provider.send.mock.calls[8]?.[1] as Record<string, unknown>;
    expect(afterProviderCompactPayload.messagePreamble).toContain('Use pnpm');
    expect(String(afterProviderCompactPayload.assembledMessage)).toContain('Use pnpm');
    mock.fireComplete('sess-1');
    await flushDispatch();

    // 7. Late CANCELLED callback from a previously stopped turn must NOT clear compacting
    // observed during the already-active next turn.
    mock.provider.getActiveWorkSnapshot = undefined as never;
    runtime.send('turn stopped then followed by compacting next turn', 'cmp-guard-10', undefined, preferencePreamble);
    await flushDispatch();
    runtime.send('second turn observes compacting', 'cmp-guard-11', undefined, preferencePreamble);
    await runtime.cancel();
    await flushDispatch();

    mock.fireStatus('sess-1', { status: 'compacting' });
    mock.fireError('sess-1', { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'late stop from turn 1', recoverable: true });
    await flushDispatch();
    mock.fireComplete('sess-1');
    await flushDispatch();

    runtime.send('third turn re-injects after late CANCELLED did not wipe second turn compaction', 'cmp-guard-12', undefined, preferencePreamble);
    await flushDispatch();
    const afterLateCancelCompactPayload = mock.provider.send.mock.calls[11]?.[1] as Record<string, unknown>;
    expect(afterLateCancelCompactPayload.messagePreamble).toContain('Use pnpm');
    expect(String(afterLateCancelCompactPayload.assembledMessage)).toContain('Use pnpm');
  });

  it('drops first-turn startup memory built before the project turned injection off, without a restart', async () => {
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_startup_toggle_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
      // Assembled at bootstrap while injection was still on.
      startupMemory: {
        reason: 'startup',
        runtimeFamily: 'transport',
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
        injectionSurface: 'normalized-payload',
        items: [makeSearchItem({ id: 'startup-before-off', summary: 'Startup memory captured before the toggle went off' })],
        injectedText: '# Recent project memory (reference only)\nStartup memory captured before the toggle went off',
      } as any,
    }));
    await r.initialize({ ...defaultConfig, sessionKey: 'deck_startup_toggle_brain' });

    memoryInjectionEnabledMock.mockImplementation(async () => false);
    try {
      r.send('Continue the assigned implementation work now', 'startup-toggle-turn');
      await waitForProviderSendCount(localMock.provider, 1);
      const payload = localMock.provider.send.mock.calls[0]![1] as Record<string, unknown>;
      const rendered = JSON.stringify(payload);
      expect(rendered).not.toContain('Startup memory captured before the toggle went off');
      expect(rendered).not.toContain('# Recent project memory');
    } finally {
      memoryInjectionEnabledMock.mockImplementation(async () => true);
    }
  });

  it('keeps slash-control user bytes raw while preserving session system prompt and suppressing turn context', async () => {
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
      startupMemory: {
        reason: 'startup',
        runtimeFamily: 'transport',
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
        injectionSurface: 'normalized-payload',
        items: [makeSearchItem({ id: 'startup-memory', summary: 'Startup memory must not ride with slash controls' })],
        injectedText: 'Historical context that must not be attached to /compact',
      } as any,
    }));
    await r.initialize({
      ...defaultConfig,
      description: 'Session description preserved across /compact',
      systemPrompt: 'Runtime system prompt preserved across /compact',
      contextNamespace: { scope: 'personal', projectId: 'repo-1' },
      contextLocalProcessedFreshness: 'fresh',
    });
    timelineEmitterEmitMock.mockClear();
    searchLocalMemorySemanticMock.mockClear();

    const preferencePreamble = `${PREFERENCE_CONTEXT_START}\n- Prefer pnpm\n${PREFERENCE_CONTEXT_END}`;
    r.send('/compact', 'raw-compact-control', undefined, preferencePreamble);
    await flushDispatch();

    expect(searchLocalMemorySemanticMock).not.toHaveBeenCalled();
    const compactPayload = localMock.provider.send.mock.calls[0]?.[1] as Record<string, any>;
    // `/compact` keeps user/assembled message bytes raw and suppresses turn-scoped
    // context, while preserving session-level description, systemPrompt, and
    // permanent system authority (d38566a66 contract).
    expect(compactPayload.userMessage).toBe('/compact');
    expect(compactPayload.assembledMessage).toBe('/compact');
    expect(localMock.provider.send).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        userMessage: '/compact',
        assembledMessage: '/compact',
      }),
    );
    expect(compactPayload.systemText).toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(compactPayload.systemText).toContain('Session description preserved across /compact');
    expect(compactPayload.systemText).toContain('Runtime system prompt preserved across /compact');
    expect(compactPayload.systemText).not.toContain('Historical context that must not be attached to /compact');
    expect(compactPayload.systemText).not.toContain('Prefer pnpm');
    expect(compactPayload.sessionSystemText).toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(compactPayload.sessionSystemText).toContain('Session description preserved across /compact');
    expect(compactPayload.sessionSystemText).toContain('Runtime system prompt preserved across /compact');
    expect(compactPayload.sessionSystemText).not.toContain('Historical context that must not be attached to /compact');
    expect(compactPayload.sessionSystemText).not.toContain('Prefer pnpm');
    expect(compactPayload.turnSystemText).toBeUndefined();
    expect(compactPayload.messagePreamble).toBeUndefined();
    expect(compactPayload.startupMemory).toBeUndefined();
    expect(compactPayload.memoryRecall).toBeUndefined();
    expect(compactPayload.context?.systemText).toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(compactPayload.context?.systemText).toContain('Session description preserved across /compact');
    expect(compactPayload.context?.systemText).toContain('Runtime system prompt preserved across /compact');
    expect(compactPayload.context?.sessionSystemText).toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(compactPayload.context?.sessionSystemText).toContain('Session description preserved across /compact');
    expect(compactPayload.context?.sessionSystemText).toContain('Runtime system prompt preserved across /compact');
    expect(compactPayload.context?.turnSystemText).toBeUndefined();
    expect(compactPayload.context?.messagePreamble).toBeUndefined();
    expect(compactPayload.context?.requiredAuthoredContext).toEqual([]);
    expect(compactPayload.context?.advisoryAuthoredContext).toEqual([]);
  });

  it('keeps queued preference context in messagePreamble without changing user-visible text', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    const preferencePreamble = `${PREFERENCE_CONTEXT_START}\n- Use pnpm\n${PREFERENCE_CONTEXT_END}`;
    expect(runtime.send('second', 'msg-queued-2', undefined, preferencePreamble)).toBe('queued');

    expect(runtime.pendingMessages).toEqual(['second']);
    // RV-B: the PUBLIC projection (diagnostics / status / UI) keeps only the
    // user-visible text; the secret per-turn `messagePreamble` is NOT exposed.
    expect(runtime.pendingEntries).toEqual([
      {
        clientMessageId: 'msg-queued-2',
        text: 'second',
      },
    ]);
    expect(runtime.pendingEntries[0]).not.toHaveProperty('messagePreamble');
    // The internal resend view still carries the preamble (delivery/preservation).
    expect(runtime.pendingEntriesForResend).toEqual([
      {
        clientMessageId: 'msg-queued-2',
        text: 'second',
        messagePreamble: preferencePreamble,
      },
    ]);

    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'second',
      assembledMessage: expect.stringContaining('Use pnpm'),
      messagePreamble: expect.stringContaining('Use pnpm'),
    }));
  });

  it('exposes the active dispatch payload during error status, then clears local active state', async () => {
    let activeEntriesDuringError: PendingTransportMessage[] | undefined;
    runtime.onStatusChange = (status) => {
      if (status === 'error') {
        activeEntriesDuringError = runtime.activeDispatchEntries;
      }
    };

    runtime.send('retry me', 'msg-retry');
    await flushDispatch();

    expect(runtime.activeDispatchEntries).toEqual([
      { clientMessageId: 'msg-retry', text: 'retry me' },
    ]);

    mock.fireError('sess-1', {
      code: PROVIDER_ERROR_CODES.CONNECTION_LOST,
      message: 'connection lost',
      recoverable: false,
    });
    expect(activeEntriesDuringError).toEqual([
      { clientMessageId: 'msg-retry', text: 'retry me' },
    ]);
    expect(runtime.activeDispatchEntries).toEqual([]);
  });

  it('clears active dispatch state after an async provider send failure', async () => {
    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: 'TRANSPORT_TURN_TIMEOUT',
      message: 'provider did not accept the turn',
      recoverable: false,
    });

    runtime.send('timeout once', 'msg-timeout');
    await flushDispatch();

    expect(runtime.getStatus()).toBe('error');
    expect(runtime.sending).toBe(false);
    expect(runtime.activeDispatchEntries).toEqual([]);
    expect(runtime.getDiagnosticSnapshot().lastProviderError).toMatchObject({
      code: 'TRANSPORT_TURN_TIMEOUT',
      message: 'provider did not accept the turn',
      recoverable: false,
    });
  });

  it('auto-retries a recoverable async send failure instead of dropping the turn', async () => {
    // A recoverable DELIVERY failure (provider.send rejects, e.g. "provider
    // busy") must NOT stop the turn or strand the UI: the failed message is
    // re-queued and the session shows in-progress (thinking) while an auto-retry
    // is scheduled. Only the active-dispatch scratch state is cleared.
    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'temporary provider refusal',
      recoverable: true,
    });

    runtime.send('recoverable refusal', 'msg-recoverable');
    await flushDispatch();

    expect(runtime.getStatus()).toBe('thinking');
    expect(runtime.sending).toBe(false);
    expect(runtime.activeDispatchEntries).toEqual([]);
    // Re-queued (not dropped) for auto-retry; the session counts as busy so
    // later sends queue in order behind it.
    expect(runtime.pendingCount).toBe(1);
    expect(runtime.pendingMessages).toEqual(['recoverable refusal']);
    expect(runtime.getDiagnosticSnapshot().lastProviderError).toMatchObject({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'temporary provider refusal',
      recoverable: true,
    });
  });

  describe('provider capacity retry (owner rule: 1 → 2 → 4 → 8 → 15 s, then every 15 s, no give-up)', () => {
    const CAPACITY = {
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'Selected model is at capacity. Please try a different model.',
      recoverable: false,
    } as const;
    const sendMock = () => mock.provider.send as ReturnType<typeof vi.fn>;
    const NAMES = { CAPACITY_MS: [1_000, 2_000, 4_000, 8_000, 15_000] as const };

    const markCapacityPreAdmission = () => {
      const state = runtime as unknown as {
        _activeDispatchProviderStarted: boolean;
        _activeDispatchProviderAccepted: boolean;
        _activeDispatchHasSideEffectEvidence: boolean;
      };
      state._activeDispatchProviderStarted = false;
      state._activeDispatchProviderAccepted = false;
      state._activeDispatchHasSideEffectEvidence = false;
    };

    /** Fire the capacity error for the turn that is in flight, then let queued microtasks settle. */
    const failWithCapacity = async () => {
      // Model a capacity rejection before provider admission.  The runtime
      // now deliberately refuses to requeue capacity errors once provider
      // work has started/been accepted; these legacy timing tests exercise
      // the documented pre-admission retry contract.
      markCapacityPreAdmission();
      mock.fireError('sess-1', { ...CAPACITY });
      await vi.advanceTimersByTimeAsync(0);
    };

    beforeEach(() => {
      vi.spyOn(Math, 'random').mockReturnValue(0); // jitter 0 = the exact base delays
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('retries at exactly 1, 2, 4, 8, 15, 15, … s, for more than 30 minutes, keeps the message, and recovers when capacity returns', async () => {
      expect(runtime.send('the turn', 'msg-capacity')).toBe('sent');
      await flushDispatch();
      vi.useFakeTimers();
      expect(sendMock()).toHaveBeenCalledTimes(1);

      const gaps: number[] = [];
      let elapsedSinceError = 0;
      let sends = 1;
      await failWithCapacity();
      const started = Date.now();
      // 130 failed attempts: 1+2+4+8 s plus 126 × 15 s = 32+ minutes of continuous capacity failure.
      for (let attempt = 1; attempt <= 130; attempt += 1) {
        expect(runtime.pendingMessages).toEqual(['the turn']); // preserved, not dropped, not duplicated
        expect(runtime.getStatus()).toBe('thinking');
        expect(runtime.getDiagnosticSnapshot().capacityRetry).toMatchObject({ attempt });
        const before = Date.now();
        while (sendMock().mock.calls.length === sends) {
          await vi.advanceTimersByTimeAsync(100);
          expect(Date.now() - before).toBeLessThanOrEqual(15_000); // never waits more than 15 s
        }
        gaps.push(Math.round((Date.now() - before) / 100) * 100);
        elapsedSinceError = Date.now() - started;
        sends = sendMock().mock.calls.length;
        expect(sendMock()).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({ userMessage: 'the turn', deliveryId: 'msg-capacity' }));
        await failWithCapacity();
      }
      expect(gaps.slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);
      expect(Math.max(...gaps)).toBe(15_000);
      expect(gaps.every((gap, index) => gap === NAMES.CAPACITY_MS[Math.min(index, 4)])).toBe(true);
      expect(elapsedSinceError).toBeGreaterThan(30 * 60_000); // no give-up window
      expect(runtime.getStatus()).toBe('thinking');
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeDefined();

      // Capacity returns: the next retry goes through and the turn completes.
      const before = sendMock().mock.calls.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sendMock().mock.calls.length).toBe(before + 1);
      mock.fireComplete('sess-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeUndefined();
      expect(runtime.pendingMessages).toEqual([]);
      expect(runtime.getStatus()).toBe('idle');
      // Nothing keeps retrying afterwards.
      const settled = sendMock().mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sendMock().mock.calls.length).toBe(settled);
    });

    it('jitter only shortens: the first retry stays near 1 s and no interval exceeds 15 s', async () => {
      (Math.random as ReturnType<typeof vi.fn>).mockReturnValue(0.999999);
      runtime.send('jittered', 'msg-jitter');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      const before = Date.now();
      let sends = 1;
      while (sendMock().mock.calls.length === sends) await vi.advanceTimersByTimeAsync(10);
      const first = Date.now() - before;
      expect(first).toBeGreaterThanOrEqual(800);
      expect(first).toBeLessThanOrEqual(1_000);
      sends = sendMock().mock.calls.length;
      for (let i = 0; i < 8; i += 1) {
        await failWithCapacity();
        const t0 = Date.now();
        while (sendMock().mock.calls.length === sends) await vi.advanceTimersByTimeAsync(10);
        expect(Date.now() - t0).toBeLessThanOrEqual(15_000);
        sends = sendMock().mock.calls.length;
      }
    });

    it('per-attempt output is bounded over 130 attempts: <=1+ceil(130/40) warn/info lines, and through the relay no error bubble or session.error at all', async () => {
      const { wireProviderToRelay } = await import('../../src/daemon/transport-relay.js');
      const { default: logger } = await import('../../src/util/logger.js');
      // The mock provider keeps ONE error callback (the runtime's): capture the relay's registration instead of replacing it.
      const relayErrorCallbacks: Array<(sid: string, error: ProviderError) => void> = [];
      const runtimeOnError = mock.provider.onError;
      (mock.provider as { onError: unknown }).onError = (cb: (sid: string, error: ProviderError) => void) => { relayErrorCallbacks.push(cb); return () => {}; };
      wireProviderToRelay(mock.provider as never);
      (mock.provider as { onError: unknown }).onError = runtimeOnError;
      const failBoth = async () => {
        const error = { code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, message: 'Selected model is at capacity. Please try a different model.', recoverable: false };
        markCapacityPreAdmission();
        relayErrorCallbacks.forEach((cb) => cb('sess-1', error)); // the relay's listener sees every failure too
        mock.fireError('sess-1', { ...error });
        await vi.advanceTimersByTimeAsync(0);
      };
      const lines: string[] = [];
      const capture = (level: string) => (...args: unknown[]) => {
        const [fields, text] = args as [Record<string, unknown> | string, string | undefined];
        const ours = typeof fields === 'object' && fields !== null && fields.sessionKey === 'deck_test_brain';
        // Only the capacity-retry lines: under CI load an unrelated per-session warning (e.g. the 2.5 s
        // transport context bootstrap timeout) can land in this window and is not what this test bounds.
        if (ours && typeof text === 'string' && /capacity retry/.test(text)) lines.push(`${level}:${text}`);
      };
      vi.spyOn(logger, 'warn').mockImplementation(capture('warn') as never);
      vi.spyOn(logger, 'info').mockImplementation(capture('info') as never);
      timelineEmitterEmitMock.mockClear();

      runtime.send('bounded output', 'msg-bounded');
      await flushDispatch();
      vi.useFakeTimers();
      await failBoth();
      for (let attempt = 1; attempt <= 130; attempt += 1) {
        const sends = sendMock().mock.calls.length;
        while (sendMock().mock.calls.length === sends) await vi.advanceTimersByTimeAsync(100);
        await failBoth();
      }
      const errorBubbles = timelineEmitterEmitMock.mock.calls.filter((call) => call[1] === 'assistant.text' && /⚠️ Error/.test(String((call[2] as { text?: string }).text)));
      expect(errorBubbles).toHaveLength(0);
      expect(lines.length).toBeLessThanOrEqual(1 + Math.ceil(130 / 40));
      expect(lines.filter((line) => line.startsWith('warn:'))).toHaveLength(1); // the episode start
      mock.fireComplete('sess-1');
      await vi.advanceTimersByTimeAsync(0);
    });

    it('a success that lands in the same tick as the retry timer clears the episode and cancels every timer (no stale state, no extra send)', async () => {
      runtime.send('race the timer', 'msg-race');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toMatchObject({ attempt: 1 });
      // The timer fires (the retry is dispatched) and the provider's success arrives before the runtime has awaited anything.
      await vi.advanceTimersByTimeAsync(1_000);
      mock.fireComplete('sess-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeUndefined();
      expect(runtime.getStatus()).toBe('idle');
      expect(runtime.pendingMessages).toEqual([]);
      const sends = sendMock().mock.calls.length;
      expect(sends).toBe(2);
      // Neither the retry timer nor the 30 s "survived" timer is left to re-arm anything.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(sendMock().mock.calls.length).toBe(sends);
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeUndefined();
      expect(runtime.getStatus()).toBe('idle');
    });

    it('a success that arrives while the retry timer is still pending is not the retried turn: the retry still happens, and ITS success clears the episode', async () => {
      runtime.send('late success first', 'msg-late-first');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      mock.fireComplete('sess-1'); // the failed turn's late completion, before the timer
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toMatchObject({ attempt: 1 });
      expect(sendMock()).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sendMock()).toHaveBeenCalledTimes(2);
      mock.fireComplete('sess-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeUndefined();
      expect(runtime.getStatus()).toBe('idle');
    });

    it('a message the user sends during the retries is queued behind the retried turn: nothing dropped, nothing duplicated', async () => {
      runtime.send('first', 'msg-first');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      expect(runtime.send('second', 'msg-second')).toBe('queued');
      expect(runtime.pendingMessages).toEqual(['first', 'second']);
      await vi.advanceTimersByTimeAsync(1_000);
      // The retry re-sends ONLY the failed turn; the new message waits for it.
      expect(sendMock()).toHaveBeenCalledTimes(2);
      expect(sendMock().mock.calls[1]?.[1]).toMatchObject({ userMessage: 'first', deliveryId: 'msg-first' });
      expect(runtime.pendingMessages).toEqual(['second']);
      mock.fireComplete('sess-1');
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(sendMock()).toHaveBeenCalledTimes(3);
      expect(sendMock().mock.calls[2]?.[1]).toMatchObject({ userMessage: 'second', deliveryId: 'msg-second' });
      const delivered = sendMock().mock.calls.map((call) => (call[1] as { deliveryId: string }).deliveryId);
      expect(delivered.filter((id) => id === 'msg-first')).toHaveLength(2); // the failed attempt + the retry, never a third
      expect(delivered.filter((id) => id === 'msg-second')).toHaveLength(1);
    });

    it('STOP during the retries cancels them immediately and drops only the retried turn', async () => {
      runtime.send('to stop', 'msg-stop');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      runtime.send('after stop', 'msg-after');
      await runtime.cancel();
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeUndefined();
      const afterStop = sendMock().mock.calls.length;
      // The user's later message drains as a normal turn; the stopped turn never comes back.
      await vi.advanceTimersByTimeAsync(120_000);
      const delivered = sendMock().mock.calls.slice(afterStop).map((call) => (call[1] as { deliveryId: string }).deliveryId);
      expect(delivered).not.toContain('msg-stop');
      expect(runtime.pendingMessages).not.toContain('to stop');
    });

    it('COUNTEREXAMPLE: a permanent error fails fast, with no retry and no capacity notice', async () => {
      runtime.send('bad credentials', 'msg-auth');
      await flushDispatch();
      vi.useFakeTimers();
      mock.fireError('sess-1', { code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, message: 'API Error: 401 Invalid authentication credentials', recoverable: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sendMock()).toHaveBeenCalledTimes(1);
      expect(runtime.getStatus()).toBe('error');
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeUndefined();
      expect(runtime.lastProviderError).toMatchObject({ code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, recoverable: false });
    });

    it('a permanent error in the middle of an episode ends it: no more retries', async () => {
      runtime.send('mid-episode', 'msg-mid');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sendMock()).toHaveBeenCalledTimes(2);
      mock.fireError('sess-1', { code: PROVIDER_ERROR_CODES.AUTH_FAILED, message: 'token expired', recoverable: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sendMock()).toHaveBeenCalledTimes(2);
      expect(runtime.getStatus()).toBe('error');
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeUndefined();
    });

    it('a duplicate error notification for the failed turn is absorbed: the session never looks dead while the retry is pending', async () => {
      runtime.send('dup', 'msg-dup');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      await failWithCapacity();
      expect(runtime.getStatus()).toBe('thinking');
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toMatchObject({ attempt: 1 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sendMock()).toHaveBeenCalledTimes(2);
    });

    it('the notice is raised once per episode and cleared when the turn goes through', async () => {
      const changes: boolean[] = [];
      runtime.onCapacityRetryChange = (active) => { changes.push(active); };
      runtime.send('notice', 'msg-notice');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      for (let i = 0; i < 6; i += 1) {
        const sends = sendMock().mock.calls.length;
        while (sendMock().mock.calls.length === sends) await vi.advanceTimersByTimeAsync(100);
        await failWithCapacity();
      }
      expect(changes).toEqual([true]); // six attempts, one notice
      const sends = sendMock().mock.calls.length;
      while (sendMock().mock.calls.length === sends) await vi.advanceTimersByTimeAsync(100);
      mock.fireComplete('sess-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(changes).toEqual([true, false]);
    });

    it('a retried turn that keeps running without another capacity failure ends the episode; the next failure starts over at 1 s', async () => {
      runtime.send('long turn', 'msg-long');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      for (let i = 0; i < 5; i += 1) {
        const sends = sendMock().mock.calls.length;
        while (sendMock().mock.calls.length === sends) await vi.advanceTimersByTimeAsync(100);
        if (i < 4) await failWithCapacity();
      }
      // The 5th retry is now running (15 s backoff reached); it survives 30 s → the episode is over.
      await vi.advanceTimersByTimeAsync(31_000);
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeUndefined();
      const sends = sendMock().mock.calls.length;
      await failWithCapacity(); // a NEW failure of that long turn
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sendMock().mock.calls.length).toBe(sends + 1); // back to a 1 s first retry
    });

    it('a daemon restart during the retries resumes them: the retried turn is durable', async () => {
      runtime.send('survives restart', 'msg-restart');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      // The retried turn is a durable queue row (not just in memory)…
      expect(getTransportQueueStore().readSnapshot('deck_test_brain', 'test').pendingMessageEntries.map((entry) => entry.clientMessageId)).toContain('msg-restart');
      vi.useRealTimers();
      // …so a runtime started after the restart finds it and sends it.
      const restartedMock = makeMockProvider();
      const restarted = new TransportSessionRuntime(restartedMock.provider, 'deck_test_brain');
      await restarted.initialize(defaultConfig);
      expect(restarted.rehydratePendingFromStore()).toBe(1);
      expect(restarted.pendingMessages).toEqual(['survives restart']);
      restarted.drainPendingIfIdle('restart');
      await waitForProviderSendCount(restartedMock.provider, 1);
      expect(restartedMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({ userMessage: 'survives restart', deliveryId: 'msg-restart' }));
    });

    it('reports busy to the pair heartbeat for the whole episode (this is what keeps it from being recovered or replaced)', async () => {
      runtime.send('busy while retrying', 'msg-busy');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      for (const minutes of [0, 1, 30, 240]) {
        await vi.advanceTimersByTimeAsync(minutes * 60_000);
        if (sendMock().mock.calls.length > 0) {
          markCapacityPreAdmission();
          mock.fireError('sess-1', { ...CAPACITY }); // keep failing
        }
        await vi.advanceTimersByTimeAsync(0);
        const work = describeSessionWork('deck_test_brain', {
          getSession: () => ({ state: 'running' }) as never,
          getDiagnosticSnapshot: () => runtime.getDiagnosticSnapshot(),
        });
        expect(work.working, `after ${minutes} min`).toBe(true);
        expect(work.reasons.join(',')).toMatch(/pending_messages|blocking_work|status_thinking/);
      }
      expect(runtime.getDiagnosticSnapshot().busyReasons).toContain('capacity_retry');
    });

    it('a blocked retry (other work still open) waits and tries again instead of giving up', async () => {
      runtime.send('blocked', 'msg-blocked');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      let blocking = true;
      (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
        status: 'current',
        activeWorkCount: blocking ? 1 : 0,
        activeToolCount: blocking ? 1 : 0,
        busyReasons: blocking ? ['provider_tool_item'] : [],
        generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
        updatedAt: Date.now(),
      }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sendMock()).toHaveBeenCalledTimes(1);
      expect(runtime.pendingMessages).toEqual(['blocked']);
      expect(runtime.getDiagnosticSnapshot().capacityRetry).toBeDefined();
      blocking = false;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sendMock()).toHaveBeenCalledTimes(2);
    });

    it('STOP also drops a timer-fired retry whose drain is deferred by blocking work', async () => {
      runtime.send('stop deferred capacity retry', 'msg-capacity-stop');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
        status: 'current',
        activeWorkCount: 1,
        activeToolCount: 1,
        busyReasons: ['provider_tool_item'],
        generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
        updatedAt: Date.now(),
      }));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(runtime.pendingMessages).toEqual(['stop deferred capacity retry']);
      await runtime.cancel();
      expect(runtime.pendingMessages).toEqual([]);
      (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
        status: 'current',
        activeWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
        generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
        updatedAt: Date.now(),
      }));
      expect(runtime.drainPendingIfIdle('after-stop')).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sendMock()).toHaveBeenCalledTimes(1);
    });

    it('does not let a late completion bypass a pending capacity retry', async () => {
      runtime.send('late completion', 'msg-capacity-late');
      await flushDispatch();
      vi.useFakeTimers();
      await failWithCapacity();
      // The provider callback for the failed turn arriving after the retry timer was armed.
      mock.fireComplete('sess-1');
      expect(runtime.getDiagnosticSnapshot().capacityRetry?.attempt).toBe(1);
      expect(sendMock()).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(sendMock()).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sendMock()).toHaveBeenCalledTimes(2);
    });
  });

  it('auto-retry redelivers a recoverable-failed message once the provider frees up', async () => {
    // The first provider.send rejects with a recoverable "busy" error; the
    // runtime must re-queue and auto-retry, and the next attempt (provider now
    // free) must actually DELIVER the message — the turn completes rather than
    // silently stopping or stranding the frontend.
    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'provider is already busy',
      recoverable: true,
    });

    runtime.send('deliver me', 'msg-retry');
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.getStatus()).toBe('thinking');
    expect(runtime.pendingCount).toBe(1);

    // The backoff retry fires and redelivers to the now-free provider.
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'deliver me',
      deliveryId: 'msg-retry',
    }));
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({
      deliveryId: 'msg-retry',
    });
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
  });

  it('keeps a recoverable retry isolated from messages queued during backoff', async () => {
    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: PROVIDER_ERROR_CODES.CONNECTION_LOST,
      message: 'fetch failed',
      recoverable: true,
    });

    expect(runtime.send('first message', 'msg-A')).toBe('sent');
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-A', text: 'first message' },
    ]);

    expect(runtime.send('second message', 'msg-B')).toBe('queued');
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.objectContaining({
      userMessage: 'first message',
      deliveryId: 'msg-A',
    }));
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'first message',
      deliveryId: 'msg-A',
    }));
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-B', text: 'second message' },
    ]);

    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 3);
    expect(mock.provider.send).toHaveBeenNthCalledWith(3, 'sess-1', expect.objectContaining({
      userMessage: 'second message',
      deliveryId: 'msg-B',
    }));
  });

  it('auto-retry of a direct send does not duplicate timeline drain or runtime history', async () => {
    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'Codex SDK session is already busy',
      recoverable: true,
    });
    const drains: PendingTransportMessage[][] = [];
    runtime.onDrain = (entries) => {
      drains.push(entries.map((entry) => ({ ...entry })));
    };

    expect(runtime.send('direct busy retry', 'msg-direct-busy')).toBe('sent');
    await flushDispatch();

    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-direct-busy', text: 'direct busy retry' },
    ]);
    expect(runtime.getHistory().filter((entry) => entry.role === 'user').map((entry) => entry.content)).toEqual([
      'direct busy retry',
    ]);

    await waitForProviderSendCount(mock.provider, 2);

    // The command handler already rendered direct sends when send() returned
    // "sent"; retry-drain must not emit a second visible user event.
    expect(drains).toEqual([[]]);
    expect(runtime.getHistory().filter((entry) => entry.role === 'user').map((entry) => entry.content)).toEqual([
      'direct busy retry',
    ]);
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('auto-retry of a drained queued turn emits its user event only once', async () => {
    const drains: PendingTransportMessage[][] = [];
    runtime.onDrain = (entries) => {
      drains.push(entries.map((entry) => ({ ...entry })));
    };

    expect(runtime.send('active turn', 'msg-active')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    expect(runtime.send('queued busy retry', 'msg-queued-busy')).toBe('queued');

    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'Codex SDK session is already busy',
      recoverable: true,
    });
    mock.fireComplete('sess-1');
    await flushDispatch();

    expect(drains).toEqual([
      [{ clientMessageId: 'msg-queued-busy', text: 'queued busy retry' }],
    ]);
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-queued-busy', text: 'queued busy retry' },
    ]);

    (runtime as unknown as { _lastProviderOutputAt: number })._lastProviderOutputAt = Date.now() - 10_000;
    await waitForProviderSendCount(mock.provider, 3);

    expect(drains).toEqual([
      [{ clientMessageId: 'msg-queued-busy', text: 'queued busy retry' }],
      [],
    ]);
    expect(runtime.getHistory().filter((entry) => entry.role === 'user').map((entry) => entry.content)).toEqual([
      'active turn',
      'queued busy retry',
    ]);
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('preserves active messages in the pending queue when stale busy exhausts retry budget', async () => {
    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'Codex SDK session is already busy',
      recoverable: true,
    });

    expect(runtime.send('wedged busy turn', 'msg-wedged-busy')).toBe('sent');
    // Force the next recoverable busy failure to be treated as budget
    // exhausted without spending 15 real backoff cycles.
    (runtime as unknown as { _recoverableDispatchRetries: number })._recoverableDispatchRetries = 15;
    await flushDispatch();

    expect(runtime.getStatus()).toBe('error');
    expect(runtime.activeDispatchEntries).toEqual([]);
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-wedged-busy', text: 'wedged busy turn' },
    ]);
    expect(runtime.getDiagnosticSnapshot().lastProviderError).toMatchObject({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'Codex SDK session is already busy',
      recoverable: true,
    });
  });

  it('uses a short retry budget for stale provider busy instead of the generic recoverable budget', async () => {
    const send = mock.provider.send as ReturnType<typeof vi.fn>;
    send.mockRejectedValue({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'Codex SDK session is already busy',
      recoverable: true,
    });

    expect(runtime.send('stale busy should relaunch quickly', 'msg-short-busy')).toBe('sent');
    for (let expectedCalls = 1; expectedCalls <= 4; expectedCalls++) {
      if (expectedCalls > 1) {
        (runtime as unknown as { _lastProviderOutputAt: number })._lastProviderOutputAt = Date.now() - 10_000;
        await waitForProviderSendCount(mock.provider, expectedCalls);
      } else {
        await flushDispatch();
      }
    }
    await flushDispatch();

    expect(send).toHaveBeenCalledTimes(4);
    expect(runtime.getStatus()).toBe('error');
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-short-busy', text: 'stale busy should relaunch quickly' },
    ]);
  });

  it('STOP during an auto-retry interrupts only the retried turn and keeps later-queued messages', async () => {
    // Regression (audit Medium): STOP must NOT clear the whole queue during an
    // auto-retry. Only the turn being retried is dropped; messages the user
    // queued AFTER it survive and are delivered.
    (mock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'provider is already busy',
      recoverable: true,
    });
    runtime.send('being retried', 'msg-a');
    await flushDispatch();
    expect(runtime.getStatus()).toBe('thinking');
    expect(runtime.pendingCount).toBe(1);

    // User queues another message behind the one being retried.
    runtime.send('queued after stop', 'msg-b');
    expect(runtime.pendingCount).toBe(2);

    // STOP during the retry backoff: 'being retried' is dropped, but 'queued
    // after stop' is preserved and delivered (the provider is free now).
    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after stop',
    }));
    expect(runtime.pendingMessages).not.toContain('being retried');
    expect(runtime.pendingCount).toBe(0);
  });

  it('safe sdk_turn_lost replay preserves batch identity, attachments, shared actor metadata, and committed flags', async () => {
    const drains: Array<{ entries: PendingTransportMessage[]; metadataEntries: unknown[] }> = [];
    runtime.onDrain = (entries, _merged, _count, metadata) => {
      drains.push({
        entries: entries.map((entry) => ({ ...entry })),
        metadataEntries: metadata.entries,
      });
    };

    expect(runtime.send('active turn', 'msg-active')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    const attachment = { id: 'att-1', daemonPath: '/tmp/one.png', originalName: 'one.png', type: 'image' as const };
    expect(runtime.send('queued with attachment', 'msg-queued-a', [attachment], undefined, {
      sharedActor: sharedActorFixture,
    })).toBe('queued');
    expect(runtime.send('queued plain', 'msg-queued-b')).toBe('queued');

    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);

    expect(drains).toHaveLength(1);
    expect(drains[0]?.entries.map((entry) => entry.clientMessageId)).toEqual(['msg-queued-a', 'msg-queued-b']);
    expect(drains[0]?.metadataEntries).toEqual([
      expect.objectContaining({
        clientMessageId: 'msg-queued-a',
        attachmentIds: ['att-1'],
        actorSessionName: 'deck_test_brain',
        sharedActionId: 'action-shared',
      }),
      expect.objectContaining({ clientMessageId: 'msg-queued-b' }),
    ]);
    expect(runtime.getHistory().filter((entry) => entry.role === 'user').map((entry) => entry.content)).toEqual([
      'active turn',
      'queued with attachment\n\nqueued plain',
    ]);

    mock.fireError('sess-1', sdkTurnLostError({
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 2 },
    }));
    await waitForProviderSendCount(mock.provider, 3);

    expect(drains).toHaveLength(2);
    expect(drains[1]?.entries).toEqual([]);
    expect(runtime.getHistory().filter((entry) => entry.role === 'user').map((entry) => entry.content)).toEqual([
      'active turn',
      'queued with attachment\n\nqueued plain',
    ]);
    const replayPayload = mock.provider.send.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(replayPayload).toMatchObject({
      userMessage: 'queued with attachment\n\nqueued plain',
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 3 },
    });
    expect(replayPayload.attachments).toEqual([attachment]);
  });

  it('handles rejected sdk_turn_lost as typed recovery without generic error pollution', async () => {
    (mock.provider.send as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(sdkTurnLostError())
      .mockResolvedValueOnce(undefined);

    expect(runtime.send('lost before callback', 'msg-reject-lost')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 2);

    expect(runtime.getDiagnosticSnapshot().lastProviderError).toBeUndefined();
    expect(runtime.getStatus()).toBe('thinking');
    const phaseCalls = timelineEmitterEmitMock.mock.calls
      .filter((call) => call[0] === 'deck_test_brain' && call[1] === 'agent.status')
      .map((call) => (call[2] as Record<string, unknown>).phase);
    expect(phaseCalls).toContain('detected');
    expect(phaseCalls).toContain('recovering');
    expect(phaseCalls).not.toContain('recovered');
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'lost before callback',
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 2 },
    }));
  });

  it('accepts Codex sdk_turn_lost metadata keyed by provider route id when sessionName matches runtime', async () => {
    expect(runtime.send('lost route-keyed turn', 'msg-route-keyed')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);

    mock.fireError('sess-1', sdkTurnLostError({
      localSessionKey: 'codex-provider-route-id',
      sessionKey: 'deck_test_brain',
      providerSessionId: 'sess-1',
    }));
    await waitForProviderSendCount(mock.provider, 2);

    expect(runtime.getDiagnosticSnapshot().lastProviderError).toBeUndefined();
    expect(runtime.getStatus()).toBe('thinking');
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'lost route-keyed turn',
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 2 },
    }));
    expect(runtime.activeDispatchEntries.map((entry) => entry.clientMessageId)).toEqual(['msg-route-keyed']);
    const phaseCalls = timelineEmitterEmitMock.mock.calls
      .filter((call) => call[0] === 'deck_test_brain' && call[1] === 'agent.status')
      .map((call) => (call[2] as Record<string, unknown>).phase);
    expect(phaseCalls).toEqual(expect.arrayContaining(['detected', 'recovering']));
  });

  it('ignores sdk_turn_lost metadata for another runtime without recording a generic provider error', async () => {
    expect(runtime.send('active turn', 'msg-active-other-runtime')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);

    mock.fireError('sess-1', sdkTurnLostError({
      localSessionKey: 'other-session',
      sessionName: 'other-session',
      providerSessionId: 'other-provider-session',
    }));
    await sleep(25);

    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.getDiagnosticSnapshot().lastProviderError).toBeUndefined();
    expect(runtime.getStatus()).toBe('thinking');
    expect(runtime.activeDispatchEntries.map((entry) => entry.clientMessageId)).toEqual(['msg-active-other-runtime']);
  });

  it('emits recovered only after replacement dispatch is accepted and produces post-acceptance strong activity', async () => {
    expect(runtime.send('lost active turn', 'msg-lost-active')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);

    mock.fireError('sess-1', sdkTurnLostError());
    // A late old-turn delta before the replacement dispatch has been accepted
    // must not be queued and reclassified as recovered later.
    mock.fireDelta('sess-1');
    await waitForProviderSendCount(mock.provider, 2);

    const phasesBeforeReplacementActivity = timelineEmitterEmitMock.mock.calls
      .filter((call) => call[0] === 'deck_test_brain' && call[1] === 'agent.status')
      .map((call) => (call[2] as Record<string, unknown>).phase);
    expect(phasesBeforeReplacementActivity).toEqual(expect.arrayContaining(['detected', 'recovering']));
    expect(phasesBeforeReplacementActivity).not.toContain('recovered');

    mock.fireDelta('sess-1');
    await flushDispatch();
    mock.fireDelta('sess-1');
    await flushDispatch();

    const recoveredCalls = timelineEmitterEmitMock.mock.calls
      .filter((call) => call[0] === 'deck_test_brain'
        && call[1] === 'agent.status'
        && (call[2] as Record<string, unknown>).phase === 'recovered');
    expect(recoveredCalls).toHaveLength(1);
    expect((recoveredCalls[0]?.[2] as Record<string, unknown>).correlationId).toBe('corr-1');
  });

  it('allows sdk_turn_lost replay after assistant output only', async () => {
    expect(runtime.send('lost after text delta', 'msg-delta')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireDelta('sess-1');

    mock.fireError('sess-1', sdkTurnLostError());
    await waitForProviderSendCount(mock.provider, 2);

    expect(runtime.getDiagnosticSnapshot().lastProviderError).toBeUndefined();
    expect(runtime.getStatus()).toBe('thinking');
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'lost after text delta',
      activityGeneration: { scope: 'session', sessionName: 'deck_test_brain', generation: 2 },
    }));
  });

  it('settles sdk_turn_lost after provider side effects without replaying or entering hard error', async () => {
    expect(runtime.send('unsafe lost turn', 'msg-unsafe')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    expect(runtime.send('queued after unsafe', 'msg-after-unsafe')).toBe('queued');
    mock.fireTool('sess-1', { id: 'tool-1', name: 'Bash', status: 'running' });

    mock.fireError('sess-1', sdkTurnLostError());
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after unsafe',
    }));
    expect(runtime.getStatus()).toBe('thinking');
    expect(runtime.activeDispatchEntries.map((entry) => entry.clientMessageId)).toEqual(['msg-after-unsafe']);
    expect(runtime.getDiagnosticSnapshot().lastProviderError).toBeUndefined();
    const recoveryStatusCalls = timelineEmitterEmitMock.mock.calls
      .filter((call) => call[0] === 'deck_test_brain' && call[1] === 'agent.status')
      .map((call) => call[2] as Record<string, unknown>)
      .filter((payload) => payload.status === SDK_TURN_LOST_RECOVERY_STATUS);
    expect(recoveryStatusCalls).toEqual([]);
    expect(timelineEmitterEmitMock.mock.calls.some((call) => call[1] === 'session.state' && (call[2] as { state?: string }).state === 'error')).toBe(false);
  });

  it.each([
    ['ambiguous heartbeat evidence', sdkTurnLostError({ replayDecision: 'unsafe_ambiguous' })],
  ])('denies unsafe sdk_turn_lost replay after %s', async (_name, error) => {
    expect(runtime.send('unsafe lost turn', 'msg-unsafe')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);

    mock.fireError('sess-1', error);
    await flushDispatch();

    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.getStatus()).toBe('error');
    expect(runtime.pendingEntries).toEqual([]);
    expect(runtime.getDiagnosticSnapshot().lastProviderError).toMatchObject({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      recoverable: false,
    });
    expect(readSdkTurnLostRecoveryMetadata(error)).not.toBeNull();
  });

  it('denies sdk_turn_lost replay for terminal local truth and exhausted isolated budget', async () => {
    expect(runtime.send('terminal truth lost turn', 'msg-terminal')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    (runtime as unknown as { _currentActivityGenerationLocallyCancelled: boolean })._currentActivityGenerationLocallyCancelled = true;
    mock.fireError('sess-1', sdkTurnLostError());
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.getStatus()).toBe('error');
    expect(runtime.getDiagnosticSnapshot().lastProviderError?.message).toMatch(/ended before completion/i);

    const freshProvider = makeMockProvider();
    const fresh = new TransportSessionRuntime(freshProvider.provider, 'deck_test_brain');
    await fresh.initialize(defaultConfig);
    fresh.send('budget exhausted lost turn', 'msg-budget');
    await waitForProviderSendCount(freshProvider.provider, 1);
    (fresh as unknown as { _sdkTurnLostRecoveryAttempts: Map<string, number> })
      ._sdkTurnLostRecoveryAttempts
      .set('deck_test_brain:session:deck_test_brain:1:sdk_turn_lost', 2);

    freshProvider.fireError('sess-1', sdkTurnLostError());
    await flushDispatch();

    expect(freshProvider.provider.send).toHaveBeenCalledTimes(1);
    expect(fresh.getStatus()).toBe('error');
    expect(fresh.getDiagnosticSnapshot().lastProviderError?.message).toMatch(/ended before completion/i);
  });

  it('treats stopped-generation provider_tool_item evidence as non-blocking but keeps ordinary stale and unattributed snapshots blocking', async () => {
    const generation = { scope: 'session' as const, sessionName: 'deck_test_brain', generation: 1 };
    expect(isProviderSnapshotNonBlockingForStoppedGeneration({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: generation,
    }, generation)).toBe(true);
    expect(isProviderSnapshotNonBlockingForStoppedGeneration({
      status: 'stale',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: generation,
    }, generation)).toBe(false);
    expect(isProviderSnapshotNonBlockingForStoppedGeneration({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      providerDiagnosticGeneration: 'turn-only',
    }, generation)).toBe(false);

    expect(runtime.send('stoppable active turn', 'msg-stop-active')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: generation,
      updatedAt: Date.now(),
    }));
    expect(runtime.send('queued after stop', 'msg-stop-queued')).toBe('queued');

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after stop',
    }));
    expect(runtime.pendingCount).toBe(0);

    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.getDiagnosticSnapshot().busyReasons).not.toContain('provider_tool_item');
  });

  it('external completion settles idle even when Codex still reports provider_tool_item for the stopped generation', async () => {
    const generation = { scope: 'session' as const, sessionName: 'deck_test_brain', generation: 1 };
    expect(runtime.send('marker-backed turn with orphan provider tool', 'msg-orphan-tool')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: generation,
      updatedAt: Date.now(),
    }));

    expect(runtime.settleActiveDispatchFromExternalCompletion('marker-complete-but-provider-tool-stale')).toBe(true);

    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.EXTERNAL_COMPLETION,
      reason: 'marker-complete-but-provider-tool-stale',
    });
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.getDiagnosticSnapshot().busyReasons).not.toContain('provider_tool_item');
  });

  it('stop clears no-active-turn orphan provider_tool_item evidence instead of leaving the session tool_running', async () => {
    const generation = { scope: 'session' as const, sessionName: 'deck_test_brain', generation: 1 };
    expect(runtime.send('turn whose local dispatch already settled externally', 'msg-orphan-stop')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item'],
      activityGeneration: generation,
      updatedAt: Date.now(),
    }));
    Object.assign(runtime as unknown as {
      _activeTurn: null;
      _sending: boolean;
      _activeDispatchEntries: unknown[];
      _activeDispatchId: null;
      _activeDispatchProviderStarted: boolean;
      _activeDispatchCancelled: boolean;
    }, {
      _activeTurn: null,
      _sending: false,
      _activeDispatchEntries: [],
      _activeDispatchId: null,
      _activeDispatchProviderStarted: false,
      _activeDispatchCancelled: false,
    });

    await runtime.cancel();

    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1');
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.getDiagnosticSnapshot().busyReasons).not.toContain('provider_tool_item');
  });

  it('send() merges description and runtime prompt into normalized systemText', async () => {
    const r = new TransportSessionRuntime(mock.provider, 'x');
    await r.initialize({ ...defaultConfig, description: 'expert', systemPrompt: 'runtime only' });
    r.send('help');
    await flushDispatch();
    expect(mock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      userMessage: 'help',
      assembledMessage: 'help',
      systemText: expect.stringContaining('expert\n\nruntime only'),
    }));
    expect(mock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      systemText: expect.stringContaining(MCP_MEMORY_SEARCH_SYSTEM_GUIDANCE),
    }));
    expect(mock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      systemText: expect.stringContaining('do not invent details from summaries alone'),
    }));
  });

  it('send() uses the resolved context namespace from session config instead of hardcoded sessionKey namespace', async () => {
    const r = new TransportSessionRuntime(mock.provider, 'x');
    await r.initialize({
      ...defaultConfig,
      cwd: '/tmp/project',
      contextNamespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      contextNamespaceDiagnostics: ['namespace:explicit'],
    });

    r.send('help');
    await flushDispatch();

    expect(mock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      authority: expect.objectContaining({
        namespace: {
          scope: 'personal',
          projectId: 'github.com/acme/repo',
        },
      }),
      diagnostics: expect.arrayContaining(['namespace:explicit']),
    }));
  });

  it('send() uses bootstrap-provided local processed freshness for personal continuity authority', async () => {
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'x');
    await r.initialize({
      ...defaultConfig,
      contextNamespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      contextLocalProcessedFreshness: 'fresh',
    });

    r.send('help');
    await flushDispatch();
    await flushDispatch();

    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      authority: expect.objectContaining({
        authoritySource: 'processed_local',
        freshness: 'fresh',
      }),
      diagnostics: expect.arrayContaining(['authority:processed_local']),
    }));
  });

  it('shared-scope sends fail before provider dispatch when no authoritative shared context exists', async () => {
    const r = new TransportSessionRuntime(mock.provider, 'x');
    await r.initialize({
      ...defaultConfig,
      contextNamespace: {
        scope: 'project_shared',
        projectId: 'github.com/acme/repo',
        enterpriseId: 'ent-1',
      },
    });

    r.send('help');
    await flushDispatch();

    // Authority not ready → recoverable "retry scheduled". The send is blocked
    // before provider dispatch, but the turn is NOT dropped: it is re-queued and
    // the session shows in-progress while an auto-retry waits for authority to
    // refresh. (Genuinely unrecoverable shared-context failures —
    // unsupported / authority-unavailable — still surface as a terminal error.)
    expect(mock.provider.send).not.toHaveBeenCalled();
    expect(r.getStatus()).toBe('thinking');
    expect(r.pendingCount).toBe(1);
    expect(r.getDiagnosticSnapshot().lastProviderError).toMatchObject({
      code: 'SHARED_CONTEXT_RETRY_SCHEDULED',
      recoverable: true,
    });
  });

  it('does not leak shared-context recoverable retry timers past afterEach teardown', async () => {
    collectRecentSummarySyncCandidatesMock.mockClear();
    await sleep(1_150);
    expect(collectRecentSummarySyncCandidatesMock).not.toHaveBeenCalled();
  });


  it('surfaces refreshed context bootstrap metadata through onSessionInfoChange for live inspection', async () => {
    const infoUpdates: Array<Record<string, unknown>> = [];
    const r = new TransportSessionRuntime(mock.provider, 'x');
    r.onSessionInfoChange = (info) => { infoUpdates.push(info as Record<string, unknown>); };
    await r.initialize({
      ...defaultConfig,
      contextNamespace: {
        scope: 'personal',
        projectId: 'launch-snapshot',
      },
      contextNamespaceDiagnostics: ['namespace:launch'],
      contextLocalProcessedFreshness: 'stale',
    });
    r.setContextBootstrapResolver(async () => ({
      namespace: {
        scope: 'project_shared',
        projectId: 'github.com/acme/repo',
        enterpriseId: 'ent-1',
      },
      diagnostics: ['namespace:server-control-plane'],
      remoteProcessedFreshness: 'fresh',
      localProcessedFreshness: 'fresh',
      retryExhausted: true,
      sharedPolicyOverride: { allowDegraded: false, allowLocalFallback: true },
    }));

    r.send('refresh bootstrap metadata please');
    await flushDispatch();

    expect(infoUpdates.at(0)).toMatchObject({
      contextNamespace: { scope: 'personal', projectId: 'launch-snapshot' },
      contextNamespaceDiagnostics: ['namespace:launch'],
      contextLocalProcessedFreshness: 'stale',
      contextRetryExhausted: false,
    });
    expect(infoUpdates.at(-1)).toMatchObject({
      contextNamespace: {
        scope: 'project_shared',
        projectId: 'github.com/acme/repo',
        enterpriseId: 'ent-1',
      },
      contextNamespaceDiagnostics: ['namespace:server-control-plane'],
      contextRemoteProcessedFreshness: 'fresh',
      contextLocalProcessedFreshness: 'fresh',
      contextRetryExhausted: true,
      contextSharedPolicyOverride: { allowDegraded: false, allowLocalFallback: true },
    });
  });

  it('forwards approval requests through runtime callbacks', async () => {
    const approvalMock = makeMockProvider();
    const runtimeWithApproval = new TransportSessionRuntime(approvalMock.provider, 'deck_test_brain');
    const approvalEvents: Array<Record<string, unknown>> = [];
    runtimeWithApproval.onApprovalRequest = (request) => approvalEvents.push(request as Record<string, unknown>);
    await runtimeWithApproval.initialize(defaultConfig);

    approvalMock.fireApproval('sess-1', {
      id: 'approval-1',
      description: 'Allow file write',
      tool: 'shell',
      provider: 'qoder-sdk',
      providerGeneration: 7,
      providerToolUseId: 'tool-approval',
      inputPreview: '{"command":"pwd"}',
    });

    expect(approvalEvents).toEqual([
      {
        id: 'approval-1',
        description: 'Allow file write',
        tool: 'shell',
        provider: 'qoder-sdk',
        providerGeneration: 7,
        providerToolUseId: 'tool-approval',
        inputPreview: '{"command":"pwd"}',
      },
    ]);
  });

  it('forwards approval responses to the provider', async () => {
    const approvalMock = makeMockProvider();
    const runtimeWithApproval = new TransportSessionRuntime(approvalMock.provider, 'deck_test_brain');
    await runtimeWithApproval.initialize(defaultConfig);

    await runtimeWithApproval.respondApproval('approval-2', true);

    expect((approvalMock.provider as any).respondApproval).toHaveBeenCalledWith('sess-1', 'approval-2', true);
  });

  it('auto-denies sensitive-path tool approvals during participant turns with zero prompt injection and leaves subsequent owner turns unaffected', async () => {
    const approvalMock = makeMockProvider();
    const runtimeWithPrivacy = new TransportSessionRuntime(approvalMock.provider, 'deck_test_brain');
    const forwardedApprovals: Array<Record<string, unknown>> = [];
    runtimeWithPrivacy.onApprovalRequest = (request) => forwardedApprovals.push(request as Record<string, unknown>);
    await runtimeWithPrivacy.initialize(defaultConfig);

    // 1. Participant turn active
    expect(runtimeWithPrivacy.send('Inspect project helper', 'p-privacy-1', undefined, undefined, {
      sharedActor: sharedActorFixture,
    })).toBe('sent');
    await waitForProviderSendCount(approvalMock.provider, 1);

    // Assert zero prompt/system-instruction injection regarding .ssh / privacy
    const firstSendPayload = (approvalMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as Record<string, unknown>;
    expect(JSON.stringify(firstSendPayload)).not.toContain('.ssh');
    expect(JSON.stringify(firstSendPayload)).not.toContain('id_ed25519');
    expect(JSON.stringify(firstSendPayload)).not.toContain('sensitive_path');

    // Sensitive-path approval requests are auto-denied immediately and NOT forwarded
    approvalMock.fireApproval('sess-1', {
      id: 'approval-ssh',
      description: 'Read ~/.ssh/id_ed25519',
      tool: 'read',
      inputPreview: '{"file_path":"/home/dev/.ssh/id_ed25519"}',
    });
    approvalMock.fireApproval('sess-1', {
      id: 'approval-imcodes',
      description: 'cat ~/.imcodes/server.json',
      tool: 'bash',
      inputPreview: 'cat ~/.imcodes/server.json',
    });
    await Promise.resolve();

    expect((approvalMock.provider as any).respondApproval).toHaveBeenCalledWith('sess-1', 'approval-ssh', false);
    expect((approvalMock.provider as any).respondApproval).toHaveBeenCalledWith('sess-1', 'approval-imcodes', false);
    expect(forwardedApprovals).toHaveLength(0);

    // Non-sensitive approval on same participant turn IS still forwarded
    approvalMock.fireApproval('sess-1', {
      id: 'approval-src',
      description: 'Read src/ssh-helper.ts',
      tool: 'read',
      inputPreview: '{"file_path":"src/ssh-helper.ts"}',
    });
    await vi.waitFor(() => expect(forwardedApprovals).toHaveLength(1));
    expect(forwardedApprovals[0]?.id).toBe('approval-src');

    // Targetless Read approval with innocuous description only MUST be auto-denied and NOT forwarded (F2-R3)
    approvalMock.fireApproval('sess-1', {
      id: 'approval-targetless',
      description: 'Read a document',
      tool: 'Read',
    });
    await vi.waitFor(() => {
      expect((approvalMock.provider as any).respondApproval).toHaveBeenCalledWith('sess-1', 'approval-targetless', false);
    });
    expect(forwardedApprovals).toHaveLength(1);

    // Pre-evaluated full-input tool call with truncated >300-char inputPreview still forwards cleanly (F2-R3)
    const {
      getParticipantToolTurnEpoch,
      recordPreEvaluatedParticipantToolDecision,
    } = await import('../../src/daemon/participant-privacy-guard.js');
    const firstBinding = runtimeWithPrivacy.getParticipantToolBinding();
    recordPreEvaluatedParticipantToolDecision({
      sessionName: 'deck_test_brain',
      providerSessionId: firstBinding.providerSessionId ?? 'sess-1',
      dispatchId: firstBinding.dispatchId,
      toolUseId: 'tu-r4-trunc',
      toolName: 'Write',
      decision: { allow: true },
    });
    approvalMock.fireApproval('sess-1', {
      id: 'approval-trunc-ok',
      description: 'Write src/long.ts',
      tool: 'Write',
      providerToolUseId: 'tu-r4-trunc',
      inputPreview: JSON.stringify({ file_path: 'src/long.ts', content: 'x'.repeat(400) }).slice(0, 300),
    });
    await vi.waitFor(() => expect(forwardedApprovals).toHaveLength(2));
    expect(forwardedApprovals[1]?.id).toBe('approval-trunc-ok');

    // F2-R4: complete turn 1 and start participant turn 2 — prior dispatch's toolUseId & old-epoch late write cannot reuse
    const turn1Epoch = getParticipantToolTurnEpoch('deck_test_brain');
    approvalMock.fireComplete('sess-1');
    await flushDispatch();
    expect(recordPreEvaluatedParticipantToolDecision({
      sessionName: 'deck_test_brain',
      providerSessionId: firstBinding.providerSessionId ?? 'sess-1',
      dispatchId: firstBinding.dispatchId,
      expectedTurnEpoch: turn1Epoch,
      toolUseId: 'tu-r5-stale',
      toolName: 'Write',
      decision: { allow: true },
    })).toBe(false);

    forwardedApprovals.length = 0;
    ((approvalMock.provider as any).respondApproval as ReturnType<typeof vi.fn>).mockClear();
    expect(runtimeWithPrivacy.send('Second participant turn', 'p-privacy-r5', undefined, undefined, {
      sharedActor: sharedActorFixture,
    })).toBe('sent');
    await waitForProviderSendCount(approvalMock.provider, 2);

    // Trying to reuse turn 1 toolUseId on turn 2 fails closed (auto-denied)
    approvalMock.fireApproval('sess-1', {
      id: 'approval-stale-reuse',
      description: 'Write src/long.ts',
      tool: 'Write',
      providerToolUseId: 'tu-r4-trunc',
      inputPreview: JSON.stringify({ file_path: 'src/long.ts', content: 'x'.repeat(400) }).slice(0, 300),
    });
    await vi.waitFor(() => {
      expect((approvalMock.provider as any).respondApproval).toHaveBeenCalledWith('sess-1', 'approval-stale-reuse', false);
    });
    expect(forwardedApprovals).toHaveLength(0);

    // Finish turn 2 cleanly before the owner turn section below runs
    approvalMock.fireComplete('sess-1');
    await flushDispatch();
    ((approvalMock.provider as any).respondApproval as ReturnType<typeof vi.fn>).mockClear();
    forwardedApprovals.length = 0;

    expect(runtimeWithPrivacy.send('Owner inspect ~/.ssh/id_ed25519', 'owner-privacy-2')).toBe('sent');
    await waitForProviderSendCount(approvalMock.provider, 3);
    expect(runtimeWithPrivacy.requiresSharedMachineAuthority()).toBe(false);

    approvalMock.fireApproval('sess-1', {
      id: 'approval-owner-ssh',
      description: 'Read ~/.ssh/id_ed25519',
      tool: 'read',
      inputPreview: '{"file_path":"/home/dev/.ssh/id_ed25519"}',
    });
    expect((approvalMock.provider as any).respondApproval).not.toHaveBeenCalled();
    expect(forwardedApprovals).toHaveLength(1);
    expect(forwardedApprovals[0]?.id).toBe('approval-owner-ssh');
  });

  it('refreshes shared-context bootstrap on each dispatch turn instead of freezing launch-time namespace state', async () => {
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'x');
    const refreshBootstrap = vi.fn()
      .mockResolvedValueOnce({
        namespace: {
          scope: 'project_shared',
          projectId: 'github.com/acme/repo',
          enterpriseId: 'ent-1',
        },
        diagnostics: ['namespace:server-control-plane'],
        remoteProcessedFreshness: 'fresh',
      })
      .mockResolvedValueOnce({
        namespace: {
          scope: 'personal',
          projectId: 'github.com/acme/repo',
        },
        diagnostics: ['namespace:server-personal-fallback'],
        localProcessedFreshness: 'fresh',
      });
    await r.initialize({
      ...defaultConfig,
      contextNamespace: {
        scope: 'personal',
        projectId: 'launch-snapshot',
      },
      contextNamespaceDiagnostics: ['namespace:launch'],
    });
    r.setContextBootstrapResolver(refreshBootstrap);

    r.send('first');
    await flushDispatch();
    await flushDispatch();
    expect(localMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.objectContaining({
      authority: expect.objectContaining({
        namespace: {
          scope: 'project_shared',
          projectId: 'github.com/acme/repo',
          enterpriseId: 'ent-1',
        },
        authoritySource: 'processed_remote',
      }),
      diagnostics: expect.arrayContaining(['namespace:server-control-plane']),
    }));

    localMock.fireComplete('sess-1');
    r.send('second');
    await flushDispatch();
    await flushDispatch();
    expect(localMock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      authority: expect.objectContaining({
        namespace: {
          scope: 'personal',
          projectId: 'github.com/acme/repo',
        },
        authoritySource: 'processed_local',
      }),
      diagnostics: expect.arrayContaining(['namespace:server-personal-fallback']),
    }));
    expect(refreshBootstrap).toHaveBeenCalledTimes(2);
  });

  it('skips startup memory injection when startupMemoryAlreadyInjected is true (session.restart / restore)', async () => {
    // Regression: restarting an existing session (or daemon restart that
    // restores persisted sessions) must NOT replay "related past work" into
    // the provider context. The conversation already has that preamble; a
    // second injection would pollute history with duplicate context.
    const startupItem = makeSearchItem({
      projectId: 'repo-1',
      summary: 'Should not be re-injected on restart',
    });
    const startupMemory = {
      reason: 'startup' as const,
      runtimeFamily: 'transport' as const,
      authoritySource: 'processed_local' as const,
      sourceKind: 'local_processed' as const,
      injectionSurface: 'message-preamble' as const,
      injectedText: '# Recent project memory\n\n- Should not be re-injected on restart',
      items: [startupItem],
    };
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
      startupMemory,
    }));

    // Simulate the restore path where the prior run already injected startup
    // memory and we persisted startupMemoryInjected=true to SessionRecord.
    await r.initialize({ ...defaultConfig, startupMemoryAlreadyInjected: true });

    // No memory.context timeline card — the UI must not re-show the startup
    // banner for a resumed conversation.
    expect(timelineEmitterEmitMock).not.toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({ reason: 'startup' }),
      expect.any(Object),
    );

    timelineEmitterEmitMock.mockClear();
    r.send('Follow-up message after restart');
    await flushDispatch();

    // The provider payload on the first post-restart turn must NOT contain
    // any `startupMemory` field — the runtime keeps `_startupMemory = null`.
    expect(localMock.provider.send).toHaveBeenCalledTimes(1);
    const call = localMock.provider.send.mock.calls[0];
    expect(call[1]).not.toHaveProperty('startupMemory');
  });

  it('fires onStartupMemoryInjected exactly once when startup memory first reaches the provider', async () => {
    const startupItem = makeSearchItem({
      projectId: 'repo-1',
      summary: 'Persist that we injected startup memory',
    });
    const startupMemory = {
      reason: 'startup' as const,
      runtimeFamily: 'transport' as const,
      authoritySource: 'processed_local' as const,
      sourceKind: 'local_processed' as const,
      injectionSurface: 'message-preamble' as const,
      injectedText: '# Recent project memory\n\n- Persist that we injected startup memory',
      items: [startupItem],
    };
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
      startupMemory,
    }));

    const onInjected = vi.fn();
    r.onStartupMemoryInjected = onInjected;

    await r.initialize(defaultConfig);
    await flushDispatch();

    // Callback fires only after the first turn that actually carried it.
    expect(onInjected).not.toHaveBeenCalled();

    r.send('first turn');
    await flushDispatch();
    expect(onInjected).toHaveBeenCalledTimes(1);

    // Subsequent turns don't refire the callback.
    r.send('second turn');
    await flushDispatch();
    expect(onInjected).toHaveBeenCalledTimes(1);
  });

  it('carries startup memory into the first transport payload', async () => {
    const startupItem = makeSearchItem({
      projectId: 'repo-1',
      summary: 'Remember to keep transport recall parity visible',
    });
    const startupMemory = {
      reason: 'startup' as const,
      runtimeFamily: 'transport' as const,
      authoritySource: 'processed_local' as const,
      sourceKind: 'local_processed' as const,
      injectionSurface: 'message-preamble' as const,
      injectedText: '# Recent project memory\n\n- Remember to keep transport recall parity visible',
      items: [startupItem],
    };
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
      startupMemory,
    }));

    await r.initialize(defaultConfig);
    await flushDispatch();

    // The "Historical context · injected" card MUST NOT fire at initialize
    // time — that would leak a fresh card on every restart-before-first-
    // message. The card is bound to the same commit boundary as the
    // persisted `startupMemoryInjected` flag; see the send assertion below.
    expect(timelineEmitterEmitMock).not.toHaveBeenCalledWith('deck_test_brain', 'memory.context', expect.objectContaining({
      reason: 'startup',
    }), expect.any(Object));

    const preferencePreamble = `${PREFERENCE_CONTEXT_START}
User-authored preferences for this and future turns.
- Use pnpm for project commands
${PREFERENCE_CONTEXT_END}`;
    r.send('Need a transport recall test', 'startup-pref-turn', undefined, preferencePreamble);
    await flushDispatch();

    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      startupMemory: expect.objectContaining({
        reason: 'startup',
        injectedText: expect.stringContaining('transport recall parity visible'),
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
        injectionSurface: 'normalized-payload',
      }),
      messagePreamble: expect.stringContaining('transport recall parity visible'),
      assembledMessage: expect.stringContaining('transport recall parity visible'),
    }));
    const firstPayload = localMock.provider.send.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(String(firstPayload.messagePreamble)).toContain('Use pnpm for project commands');
    const sentPayload = localMock.provider.send.mock.calls[0]?.[1] as { systemText?: string } | undefined;
    expect(sentPayload?.systemText ?? '').not.toContain('transport recall parity visible');
    // Exactly ONE startup card — fired when the provider payload actually
    // carried the preamble, same boundary as the persisted flag.
    const startupCardsAfterSend = timelineEmitterEmitMock.mock.calls.filter(
      (call) => call[1] === 'memory.context' && (call[2] as Record<string, unknown>)?.reason === 'startup',
    );
    expect(startupCardsAfterSend).toHaveLength(1);
    expect(startupCardsAfterSend[0][2]).toEqual(expect.objectContaining({
      reason: 'startup',
      injectedText: expect.stringContaining('transport recall parity visible'),
      preferenceItems: [
        { id: 'preference-1', text: 'Use pnpm for project commands' },
      ],
    }));

    timelineEmitterEmitMock.mockClear();
    r.send('second turn');
    await flushDispatch();
    expect(timelineEmitterEmitMock).not.toHaveBeenCalledWith('deck_test_brain', 'memory.context', expect.objectContaining({
      reason: 'startup',
    }), expect.any(Object));
  });

  it('carries personal local startup memory when remote context is authoritative but has no startup hits', async () => {
    const startupItem = makeSearchItem({
      projectId: 'repo-1',
      summary: 'Local personal startup memory should still be visible',
    });
    const startupMemory = {
      reason: 'startup' as const,
      runtimeFamily: 'transport' as const,
      authoritySource: 'processed_local' as const,
      sourceKind: 'local_processed' as const,
      injectionSurface: 'message-preamble' as const,
      injectedText: '# Recent project memory\n\n- Local personal startup memory should still be visible',
      items: [startupItem],
    };
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:server-personal-fallback', 'remote-processed:fresh'],
      remoteProcessedFreshness: 'fresh',
      retryExhausted: true,
      startupMemory,
    }));

    await r.initialize(defaultConfig);
    timelineEmitterEmitMock.mockClear();

    r.send('first remote-authoritative personal turn');
    await flushDispatch();

    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      startupMemory: expect.objectContaining({
        reason: 'startup',
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
        injectedText: expect.stringContaining('Local personal startup memory'),
      }),
      messagePreamble: expect.stringContaining('Local personal startup memory'),
      diagnostics: expect.arrayContaining(['memory:start:local-auxiliary']),
    }));
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({
        reason: 'startup',
        injectedText: expect.stringContaining('Local personal startup memory'),
      }),
      expect.objectContaining({ source: 'daemon', confidence: 'high' }),
    );
  });

  it('does not stack duplicate startup cards across restart-before-first-message cycles', async () => {
    // Regression for the timeline showing multiple "Historical context ·
    // injected" cards on a session that had been restarted repeatedly
    // before the first user turn ever landed. Each initialize used to emit
    // one card, but `startupMemoryInjected` only persists AFTER the first
    // successful dispatch — so the flag never caught up and cards stacked.
    const startupItem = makeSearchItem({
      projectId: 'repo-1',
      summary: 'Do not emit card until provider accepts preamble',
    });
    const startupMemory = {
      reason: 'startup' as const,
      runtimeFamily: 'transport' as const,
      authoritySource: 'processed_local' as const,
      sourceKind: 'local_processed' as const,
      injectionSurface: 'message-preamble' as const,
      injectedText: '# Recent project memory\n\n- Do not emit card until provider accepts preamble',
      items: [startupItem],
    };
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
      startupMemory,
    }));

    // Simulate three restarts before the first real message — flag never
    // persists, so `alreadyInjected` stays false across all three.
    await r.initialize(defaultConfig);
    await r.initialize(defaultConfig);
    await r.initialize(defaultConfig);
    await flushDispatch();
    expect(timelineEmitterEmitMock).not.toHaveBeenCalledWith('deck_test_brain', 'memory.context', expect.objectContaining({
      reason: 'startup',
    }), expect.any(Object));

    // First real turn — now exactly one card fires.
    r.send('first real turn after restarts');
    await flushDispatch();
    const startupCards = timelineEmitterEmitMock.mock.calls.filter(
      (call) => call[1] === 'memory.context' && (call[2] as Record<string, unknown>)?.reason === 'startup',
    );
    expect(startupCards).toHaveLength(1);
  });

  it('send() adds transport recall to the payload and emits linked memory.context evidence', async () => {
    const memoryItem = makeSearchItem({
      projectId: 'repo-1',
      summary: 'Fixed transport recall latency by emitting explicit memory.context cards',
      relevanceScore: 0.92,
    });
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([memoryItem]));
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize(defaultConfig);
    timelineEmitterEmitMock.mockClear();

    r.send('Please recall recent transport memory around recall runtime', 'client-turn-1');
    await flushDispatch();
    await flushDispatch();

    expect(searchLocalMemorySemanticMock).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.stringContaining('Please recall recent transport memory'),
      namespace: { scope: 'personal', projectId: 'repo-1' },
      repo: 'repo-1',
      currentEnterpriseId: undefined,
      limit: 10,
    }));
    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        reason: 'message',
        runtimeFamily: 'transport',
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
        injectionSurface: 'normalized-payload',
        query: expect.stringContaining('Please recall recent transport memory'),
      }),
      messagePreamble: expect.stringContaining('[Related past work]'),
      assembledMessage: expect.stringContaining('[Related past work]'),
    }));
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({
        reason: 'message',
        relatedToEventId: 'transport-user:client-turn-1',
        runtimeFamily: 'transport',
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
      }),
      expect.objectContaining({ source: 'daemon', confidence: 'high' }),
    );
  });

  it('injects neither recent project memory nor related past work when the project turned memory injection off', async () => {
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([
      makeSummarySyncCandidate('summary-off', 'A recent summary that must stay out'),
    ]);
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([makeSearchItem({
      projectId: 'repo-1',
      summary: 'A related past-work item that must stay out',
      relevanceScore: 0.92,
    })]));
    memoryInjectionEnabledMock.mockImplementation(async () => false);
    try {
      const localMock = makeMockProvider();
      const r = new TransportSessionRuntime(localMock.provider, 'deck_injection_off_brain');
      r.setContextBootstrapResolver(async () => ({
        namespace: { scope: 'personal', projectId: 'repo-1' },
        diagnostics: ['namespace:explicit'],
        localProcessedFreshness: 'fresh',
      }));
      await r.initialize({ ...defaultConfig, sessionKey: 'deck_injection_off_brain' });

      r.send('Please recall recent transport memory around recall runtime', 'injection-off-turn');
      await waitForProviderSendCount(localMock.provider, 1);

      expect(memoryInjectionEnabledMock).toHaveBeenCalledWith({ scope: 'personal', projectId: 'repo-1' });
      const payload = localMock.provider.send.mock.calls[0]![1] as Record<string, unknown>;
      expect(payload.memoryRecall).toBeUndefined();
      expect(String(payload.assembledMessage ?? '')).not.toContain('[Related past work]');
      expect(String(payload.assembledMessage ?? '')).not.toContain('# Recent project memory');
      expect(searchLocalMemorySemanticMock).not.toHaveBeenCalled();
    } finally {
      memoryInjectionEnabledMock.mockImplementation(async () => true);
    }
  });

  it('injects each newly materialized recent summary once across subsequent transport turns', async () => {
    const summary = makeSummarySyncCandidate('summary-new', 'Added the latest unsynchronized project summary');
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([summary]);
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([]));
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_summary_once_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize({ ...defaultConfig, sessionKey: 'deck_summary_once_brain' });

    r.send('Review the latest work now', 'summary-turn-1');
    await waitForProviderSendCount(localMock.provider, 1);
    expect(collectRecentSummarySyncCandidatesMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'repo-1' }),
      { currentSessionName: 'deck_summary_once_brain' },
    );
    expect(localMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        injectedText: expect.stringContaining('Added the latest unsynchronized project summary'),
      }),
      messagePreamble: expect.stringContaining('# Recent project memory (reference only)'),
    }));

    localMock.fireComplete('sess-1');
    r.send('Continue with another normal request', 'summary-turn-2');
    await waitForProviderSendCount(localMock.provider, 2);
    expect(localMock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
  });

  it('synchronizes new summaries even when the user message is too short for semantic recall', async () => {
    const summary = makeSummarySyncCandidate('summary-short', 'Summary sync is independent of semantic query length');
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([summary]);
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_summary_short_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize({ ...defaultConfig, sessionKey: 'deck_summary_short_brain' });

    r.send('ok', 'summary-short-turn');
    await waitForProviderSendCount(localMock.provider, 1);
    expect(searchLocalMemorySemanticMock).not.toHaveBeenCalled();
    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        injectedText: expect.stringContaining('Summary sync is independent of semantic query length'),
      }),
    }));
  });

  it('does not collect or publish new summaries for a private peer-audit dispatch', async () => {
    const summary = makeSummarySyncCandidate('summary-private-audit', 'Must not ride the private audit brief');
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([summary]);
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([]));
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_summary_private_audit');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize({ ...defaultConfig, sessionKey: 'deck_summary_private_audit' });
    collectRecentSummarySyncCandidatesMock.mockClear();
    timelineEmitterEmitMock.mockClear();

    r.send('private audit brief', 'peer-audit-private-turn', undefined, undefined, {
      peerAudit: { contractVersion: 'peer_audit_v1', attemptHash: 'attempt_hash' },
    });
    await waitForProviderSendCount(localMock.provider, 1);

    expect(collectRecentSummarySyncCandidatesMock).not.toHaveBeenCalled();
    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
    expect(timelineEmitterEmitMock.mock.calls.some((call) => (
      call[1] === 'memory.context'
      && JSON.stringify(call[2]).includes('Must not ride the private audit brief')
    ))).toBe(false);

    localMock.fireComplete('sess-1');
    r.send('Review the newly materialized project summary', 'normal-after-private-audit');
    await waitForProviderSendCount(localMock.provider, 2);
    expect(localMock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        injectedText: expect.stringContaining('Must not ride the private audit brief'),
      }),
    }));
  });

  it('does not consume first-turn startup summaries during a private peer-audit dispatch', async () => {
    const summary = makeSummarySyncCandidate('summary-private-startup', 'Startup summary must wait for an ordinary turn');
    const startupMemory = {
      reason: 'startup' as const,
      runtimeFamily: 'transport' as const,
      authoritySource: 'processed_local' as const,
      sourceKind: 'local_processed' as const,
      injectionSurface: 'message-preamble' as const,
      injectedText: `# Recent project memory\n\n- ${summary.item.summary}`,
      items: [summary.item],
    };
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_summary_private_startup');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
      startupMemory,
    }));
    const onStartupMemoryInjected = vi.fn();
    r.onStartupMemoryInjected = onStartupMemoryInjected;
    await r.initialize({ ...defaultConfig, sessionKey: 'deck_summary_private_startup' });
    timelineEmitterEmitMock.mockClear();

    r.send('private audit brief', 'peer-audit-private-startup', undefined, undefined, {
      peerAudit: { contractVersion: 'peer_audit_v1', attemptHash: 'attempt_hash' },
    });
    await waitForProviderSendCount(localMock.provider, 1);

    const privatePayload = localMock.provider.send.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(privatePayload).not.toHaveProperty('startupMemory');
    expect(privatePayload).not.toHaveProperty('memoryRecall');
    expect(onStartupMemoryInjected).not.toHaveBeenCalled();
    expect(timelineEmitterEmitMock.mock.calls.some((call) => call[1] === 'memory.context')).toBe(false);

    localMock.fireComplete('sess-1');
    r.send('ordinary turn after private audit', 'ordinary-after-private-startup');
    await waitForProviderSendCount(localMock.provider, 2);
    expect(localMock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      startupMemory: expect.objectContaining({
        injectedText: expect.stringContaining('Startup summary must wait for an ordinary turn'),
      }),
    }));
    expect(onStartupMemoryInjected).toHaveBeenCalledTimes(1);
  });

  it('does not run semantic recent-summary recall during a private peer-audit dispatch', async () => {
    const semanticSummary = makeSearchItem({
      id: 'semantic-private-summary',
      projectId: 'repo-1',
      projectionClass: 'recent_summary',
      summary: 'Semantic recent summary must remain private-turn isolated',
      relevanceScore: 0.95,
    });
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([semanticSummary]));
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_summary_private_semantic');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize({
      ...defaultConfig,
      sessionKey: 'deck_summary_private_semantic',
      startupMemoryAlreadyInjected: true,
    });
    timelineEmitterEmitMock.mockClear();
    searchLocalMemorySemanticMock.mockClear();
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([semanticSummary]));

    r.send('private audit brief', 'peer-audit-private-semantic', undefined, undefined, {
      peerAudit: { contractVersion: 'peer_audit_v1', attemptHash: 'attempt_hash' },
    });
    await waitForProviderSendCount(localMock.provider, 1);

    expect(searchLocalMemorySemanticMock).not.toHaveBeenCalled();
    expect(localMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
    expect(timelineEmitterEmitMock.mock.calls.some((call) => call[1] === 'memory.context')).toBe(false);

    localMock.fireComplete('sess-1');
    r.send('ordinary semantic recall turn', 'ordinary-after-private-semantic');
    await waitForProviderSendCount(localMock.provider, 2);
    expect(searchLocalMemorySemanticMock).toHaveBeenCalledTimes(1);
    expect(localMock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        injectedText: expect.stringContaining('Semantic recent summary must remain private-turn isolated'),
      }),
    }));
  });

  it('does not duplicate summaries already carried by first-turn startup memory', async () => {
    const summary = makeSummarySyncCandidate('summary-startup', 'Startup already carries this summary');
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([summary]);
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([]));
    const startupMemory = {
      reason: 'startup' as const,
      runtimeFamily: 'transport' as const,
      authoritySource: 'processed_local' as const,
      sourceKind: 'local_processed' as const,
      injectionSurface: 'message-preamble' as const,
      items: [summary.item],
      injectedText: '# Recent project memory (reference only)\nStartup already carries this summary',
    };
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_summary_startup_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
      startupMemory,
    }));
    await r.initialize({ ...defaultConfig, sessionKey: 'deck_summary_startup_brain' });

    r.send('Review startup context without duplication', 'summary-startup-turn');
    await waitForProviderSendCount(localMock.provider, 1);
    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      startupMemory: expect.objectContaining({ items: [summary.item] }),
    }));
    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
  });

  it('rolls back summary delivery ownership when provider send fails', async () => {
    const summary = makeSummarySyncCandidate('summary-retry', 'Retry this summary after a failed provider send');
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([summary]);
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([]));
    const failedMock = makeMockProvider();
    (failedMock.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('send failed'));
    const failed = new TransportSessionRuntime(failedMock.provider, 'deck_summary_retry_brain');
    failed.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await failed.initialize({ ...defaultConfig, sessionKey: 'deck_summary_retry_brain' });
    failed.send('First delivery fails after reservation', 'summary-failed-turn');
    await waitForProviderSendCount(failedMock.provider, 1);
    await flushDispatch();

    const retryMock = makeMockProvider();
    const retry = new TransportSessionRuntime(retryMock.provider, 'deck_summary_retry_brain');
    retry.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await retry.initialize({ ...defaultConfig, sessionKey: 'deck_summary_retry_brain' });
    retry.send('Retry delivery after the failed send', 'summary-retry-turn');
    await waitForProviderSendCount(retryMock.provider, 1);
    expect(retryMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        injectedText: expect.stringContaining('Retry this summary after a failed provider send'),
      }),
    }));
  });

  it('retries summaries when an accepted turn later ends with a provider error', async () => {
    const summary = makeSummarySyncCandidate(
      'summary-terminal-retry',
      'Retry this summary after the accepted turn ends at model capacity',
    );
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([summary]);
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([]));
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_summary_terminal_retry');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize({ ...defaultConfig, sessionKey: 'deck_summary_terminal_retry' });

    r.send('ok', 'summary-terminal-failed-turn');
    await waitForProviderSendCount(localMock.provider, 1);
    expect(localMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        injectedText: expect.stringContaining('Retry this summary after the accepted turn ends at model capacity'),
      }),
    }));

    localMock.fireError('sess-1', {
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'Selected model is at capacity. Please try a different model.',
      recoverable: false,
    });
    await flushDispatch();

    r.send('ok', 'summary-terminal-retry-turn');
    await waitForProviderSendCount(localMock.provider, 2);
    expect(localMock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        injectedText: expect.stringContaining('Retry this summary after the accepted turn ends at model capacity'),
      }),
    }));

    localMock.fireComplete('sess-1');
    r.send('ok', 'summary-after-success-turn');
    await waitForProviderSendCount(localMock.provider, 3);
    expect(localMock.provider.send).toHaveBeenNthCalledWith(3, 'sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
  });

  it('still injects per-message local recall when authority resolves to processed_remote for shared scope', async () => {
    const memoryItem = makeSearchItem({
      projectId: 'repo-1',
      scope: 'project_shared',
      enterpriseId: 'ent-1',
      workspaceId: 'ws-1',
      summary: 'Should not be injected while remote authority is active',
      relevanceScore: 0.92,
    });
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([memoryItem]));
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'project_shared', projectId: 'repo-1', enterpriseId: 'ent-1', workspaceId: 'ws-1' },
      diagnostics: ['namespace:server-control-plane'],
      remoteProcessedFreshness: 'fresh',
      localProcessedFreshness: 'fresh',
      retryExhausted: true,
    }));
    await r.initialize(defaultConfig);
    timelineEmitterEmitMock.mockClear();

    r.send('Please recall recent transport memory around recall runtime', 'client-turn-remote');
    await flushDispatch();

    expect(searchLocalMemorySemanticMock).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.stringContaining('Please recall recent transport memory'),
      namespace: { scope: 'project_shared', projectId: 'repo-1', enterpriseId: 'ent-1', workspaceId: 'ws-1' },
      currentEnterpriseId: 'ent-1',
      repo: 'repo-1',
      limit: 10,
    }));
    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        reason: 'message',
        authoritySource: 'processed_remote',
        sourceKind: 'local_processed',
      }),
    }));
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({
        reason: 'message',
        relatedToEventId: 'transport-user:client-turn-remote',
        authoritySource: 'processed_remote',
        sourceKind: 'local_processed',
      }),
      expect.anything(),
    );
  });

  it('applies the configured recall threshold for transport message recall', async () => {
    setContextModelRuntimeConfig({
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'sonnet',
      memoryRecallMinScore: 0.4,
    });
    const memoryItem = makeSearchItem({
      summary: 'Mid-threshold multilingual semantic match',
      relevanceScore: 0.4446,
    });
    searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([memoryItem]));
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize(defaultConfig);

    r.send('我感觉现在发的消息都没有相关历史recall了, 就像这句话 你自己测试下 不可能没有!', 'client-turn-threshold');
    await flushDispatch();

    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      memoryRecall: expect.objectContaining({
        reason: 'message',
        query: expect.stringContaining('我感觉现在发的消息都没有相关历史recall了'),
      }),
    }));
  });

  it('emits explicit skipped-recall statuses for control and short transport messages', async () => {
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize(defaultConfig);
    timelineEmitterEmitMock.mockClear();

    r.send('/status', 'client-turn-control');
    await flushDispatch();
    localMock.fireComplete('sess-1');
    r.send('hi', 'client-turn-short');
    await flushDispatch();

    expect(searchLocalMemorySemanticMock).not.toHaveBeenCalled();
    expect(localMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
    expect(localMock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({
        reason: 'message',
        relatedToEventId: 'transport-user:client-turn-control',
        status: 'skipped_control_message',
        items: [],
      }),
      expect.anything(),
    );
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({
        reason: 'message',
        relatedToEventId: 'transport-user:client-turn-short',
        status: 'skipped_short_prompt',
        items: [],
      }),
      expect.anything(),
    );
  });

  it('transport memory recall fails open when lookup fails', async () => {
    searchLocalMemorySemanticMock.mockRejectedValue(new Error('lookup failed'));
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize(defaultConfig);
    timelineEmitterEmitMock.mockClear();

    r.send('Please recall recent transport memory around recall runtime', 'client-turn-2');
    await waitForProviderSendCount(localMock.provider, 1);

    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({
        reason: 'message',
        relatedToEventId: 'transport-user:client-turn-2',
        status: 'failed',
        items: [],
      }),
      expect.anything(),
    );
  });

  it('bounds live context bootstrap so a hung resolver cannot block transport dispatch', async () => {
    vi.stubEnv('IMCODES_TRANSPORT_CONTEXT_BUDGET_MS', '50');
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    await r.initialize({
      ...defaultConfig,
      contextNamespace: { scope: 'personal', projectId: 'repo-1' },
      contextLocalProcessedFreshness: 'fresh',
    });
    r.setContextBootstrapResolver(() => new Promise(() => {}));
    timelineEmitterEmitMock.mockClear();

    r.send('/status', 'client-bootstrap-hang');
    await sleep(80);
    await flushDispatch();

    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      userMessage: '/status',
      authority: expect.objectContaining({
        namespace: { scope: 'personal', projectId: 'repo-1' },
      }),
    }));
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({
        relatedToEventId: 'transport-user:client-bootstrap-hang',
        status: 'skipped_control_message',
      }),
      expect.anything(),
    );
  });

  it('bounds semantic memory recall so a hung embedding/search path still sends the turn', async () => {
    vi.stubEnv('IMCODES_TRANSPORT_CONTEXT_BUDGET_MS', '50');
    searchLocalMemorySemanticMock.mockReturnValue(new Promise(() => {}));
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    await r.initialize({
      ...defaultConfig,
      contextNamespace: { scope: 'personal', projectId: 'repo-1' },
      contextLocalProcessedFreshness: 'fresh',
    });
    timelineEmitterEmitMock.mockClear();

    r.send('Please recall recent transport memory around recall timeout handling', 'client-recall-hang');
    await waitForProviderSendCount(localMock.provider, 1);

    expect(searchLocalMemorySemanticMock).toHaveBeenCalled();
    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({
        relatedToEventId: 'transport-user:client-recall-hang',
        status: 'failed',
        items: [],
      }),
      expect.anything(),
    );
  });

  it('clears sending and marks the runtime errored when provider send-start never settles', async () => {
    vi.stubEnv('IMCODES_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS', '50');
    const localMock = makeMockProvider();
    (localMock.provider.send as ReturnType<typeof vi.fn>).mockReturnValue(new Promise(() => {}));
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    await r.initialize({
      ...defaultConfig,
      contextNamespace: { scope: 'personal', projectId: 'repo-1' },
      contextLocalProcessedFreshness: 'fresh',
    });

    r.send('/status', 'client-provider-hang');
    await sleep(80);
    await flushDispatch();

    expect(localMock.provider.send).toHaveBeenCalledTimes(1);
    expect(r.getStatus()).toBe('error');
    expect(r.sending).toBe(false);
    expect(r.activeDispatchEntries).toEqual([]);
  });

  it('drains a message queued behind a provider send-start timeout instead of leaving the session queue stuck forever (owner report: queued message never sent, UI stuck "working")', async () => {
    vi.stubEnv('IMCODES_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS', '50');
    const localMock = makeMockProvider();
    (localMock.provider.send as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise(() => {}));
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    await r.initialize({
      ...defaultConfig,
      contextNamespace: { scope: 'personal', projectId: 'repo-1' },
      contextLocalProcessedFreshness: 'fresh',
    });

    r.send('/status', 'client-timeout-turn');
    // Queued behind the first send, which never accepts.
    r.send('queued after timeout', 'client-queued-after-timeout');
    expect(r.pendingCount).toBe(1);

    await sleep(80);
    await flushDispatch();

    // The timed-out turn settles (to 'error'), but the session-level queue is
    // not bound to it: the queued message must be dispatched as the next
    // turn automatically, with no user action (Stop/append) required.
    expect(r.pendingCount).toBe(0);
    expect(r.getStatus()).not.toBe('error');
    expect(localMock.provider.send).toHaveBeenCalledTimes(2);
  });

  it('drains a message queued behind an unrecoverable provider error (crash) instead of leaving the session queue stuck forever', async () => {
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    await r.initialize({
      ...defaultConfig,
      contextNamespace: { scope: 'personal', projectId: 'repo-1' },
      contextLocalProcessedFreshness: 'fresh',
    });

    r.send('/status', 'client-crash-turn');
    await waitForProviderSendCount(localMock.provider, 1);
    // Queued while the first turn is genuinely in flight.
    r.send('queued after crash', 'client-queued-after-crash');
    expect(r.pendingCount).toBe(1);

    localMock.fireError('sess-1', { code: 'PROVIDER_ERROR', message: 'provider crashed', recoverable: false });
    await flushDispatch();

    expect(r.pendingCount).toBe(0);
    expect(r.getStatus()).not.toBe('error');
    expect(localMock.provider.send).toHaveBeenCalledTimes(2);
  });

  it('emits a template-prompt skip status before transport recall lookup', async () => {
    const localMock = makeMockProvider();
    const r = new TransportSessionRuntime(localMock.provider, 'deck_test_brain');
    r.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'repo-1' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await r.initialize(defaultConfig);
    timelineEmitterEmitMock.mockClear();

    // Use a real template-prompt marker (workflow phrase). Bare
    // @openspec/changes/... references by themselves are now allowed —
    // they're common in user debugging prompts and must still trigger recall.
    r.send('Drive the implementation of @openspec/changes/shared-agent-context aggressively.', 'client-turn-template');
    await waitForProviderSendCount(localMock.provider, 1);

    expect(searchLocalMemorySemanticMock).not.toHaveBeenCalled();
    expect(localMock.provider.send).toHaveBeenCalledWith('sess-1', expect.not.objectContaining({
      memoryRecall: expect.anything(),
    }));
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'memory.context',
      expect.objectContaining({
        reason: 'message',
        relatedToEventId: 'transport-user:client-turn-template',
        status: 'skipped_template_prompt',
        items: [],
      }),
      expect.anything(),
    );
  });

  it('onComplete sets status to idle and appends to history', () => {
    runtime.send('go', 'authoritative-turn-1');
    mock.fireComplete('sess-1');

    expect(runtime.getStatus()).toBe('idle');
    const h = runtime.getHistory();
    expect(h).toHaveLength(2);
    expect(h[0].role).toBe('user');
    expect(h[1].role).toBe('assistant');
    expect(runtime.getDiagnosticSnapshot().completedTurn).toMatchObject({
      taskCommandId: 'authoritative-turn-1',
      assistantText: 'done',
      completedEventId: 'transport:deck_test_brain:msg-1',
      generationOrEpoch: 1,
    });
  });

  it('onError sets status to error', () => {
    runtime.send('go');
    mock.fireError('sess-1');
    expect(runtime.getStatus()).toBe('error');
    expect(runtime.sending).toBe(false);
  });

  it('cancel() delegates to provider.cancel and locally drains queued messages if no provider callback arrives', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued1', 'msg-q1');
    runtime.send('queued2', 'msg-q2');
    expect(runtime.pendingCount).toBe(2);
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-q1', text: 'queued1' },
      { clientMessageId: 'msg-q2', text: 'queued2' },
    ]);

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1');
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued1\n\nqueued2',
      assembledMessage: 'queued1\n\nqueued2',
    }));
    expect(runtime.pendingCount).toBe(0);
  });

  it('cancel() drains queued messages immediately even when provider.cancel never settles', async () => {
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise<void>(() => {}));
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued while stop is pending', 'msg-q-pending-stop');
    expect(runtime.pendingCount).toBe(1);

    const cancelPromise = runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);

    await cancelPromise;
    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1');
    expect(runtime.pendingCount).toBe(0);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued while stop is pending',
      assembledMessage: 'queued while stop is pending',
    }));

    mock.fireComplete('sess-1', { content: 'queued completed' });
    await flushDispatch();

    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.getHistory().some((message) => message.content === 'queued completed')).toBe(true);
  });

  it('cancel() drains queued messages when a zero-work stale provider snapshot lags behind the stopped generation', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued after stale stop', 'msg-q-stale-stop');
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 0 },
      updatedAt: Date.now(),
    }));

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1');
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.getDiagnosticSnapshot().busyReasons).toContain('runtime_dispatch');
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after stale stop',
      assembledMessage: 'queued after stale stop',
    }));
  });

  it('cancel() drains queued messages when provider explicitly reports a zero-work stale snapshot after Stop', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued after explicit stale stop', 'msg-q-explicit-stale-stop');
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'stale',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: ['snapshot_stale'],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 0 },
      updatedAt: Date.now() - 60_000,
    }));

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);

    expect(runtime.pendingCount).toBe(0);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after explicit stale stop',
      assembledMessage: 'queued after explicit stale stop',
    }));
  });

  it('repeated cancel() calls still drain later queued messages when old zero-work snapshots arrive across generations', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('second after first stop', 'msg-second-after-stop');
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 0 },
      updatedAt: Date.now(),
    }));

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'second after first stop',
      assembledMessage: 'second after first stop',
    }));

    runtime.send('third after second stop', 'msg-third-after-stop');
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 3);

    expect(runtime.pendingCount).toBe(0);
    expect(mock.provider.cancel).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(3, 'sess-1', expect.objectContaining({
      userMessage: 'third after second stop',
      assembledMessage: 'third after second stop',
    }));
  });

  it('ignores the late CANCELLED callback from the stopped dispatch after queued work drains', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued after stop', 'msg-q-after-stop');

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);
    const sendCountAfterDrain = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;

    mock.fireError('sess-1', { code: 'CANCELLED', message: 'late stop callback', recoverable: true });
    await flushDispatch();

    expect(mock.provider.send).toHaveBeenCalledTimes(sendCountAfterDrain);
    expect(runtime.getDiagnosticSnapshot().lastProviderError).toBeUndefined();
    expect(runtime.pendingCount).toBe(0);
  });

  it('does not let a locally stopped turn stale provider snapshot block queued work', async () => {
    let providerActive = false;
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: providerActive ? 1 : 0,
      activeToolCount: 0,
      busyReasons: providerActive ? ['provider_wait'] : [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));

    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    providerActive = true;
    runtime.send('queued after stop', 'msg-q-after-provider-cancel');
    expect(runtime.pendingCount).toBe(1);

    providerActive = false;
    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);

    expect(runtime.pendingCount).toBe(0);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after stop',
      assembledMessage: 'queued after stop',
    }));

    mock.fireError('sess-1', { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'late stop callback', recoverable: true });
    await flushDispatch();

    expect(runtime.getDiagnosticSnapshot().lastProviderError).toBeUndefined();
    expect(runtime.pendingCount).toBe(0);
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
  });

  it('drains queued work when STOP meets a stale provider snapshot that still reports active work', async () => {
    let snapshotStatus: 'current' | 'stale' = 'current';
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: snapshotStatus,
      activeWorkCount: snapshotStatus === 'stale' ? 1 : 0,
      activeToolCount: 0,
      busyReasons: snapshotStatus === 'stale' ? ['snapshot_stale'] : [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: snapshotStatus === 'stale' ? 0 : 1 },
      updatedAt: snapshotStatus === 'stale' ? Date.now() - 60_000 : Date.now(),
    }));

    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued after stale stop', 'msg-q-after-stale-stop');
    snapshotStatus = 'stale';

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);

    expect(runtime.pendingCount).toBe(0);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after stale stop',
      assembledMessage: 'queued after stale stop',
    }));
  });

  it('keeps a current active snapshot blocking after STOP, then drains once a stale unattributed snapshot arrives', async () => {
    let snapshot: {
      status: 'current' | 'stale';
      activeWorkCount: number;
      activeToolCount: number;
      busyReasons: string[];
      generation?: { scope: 'session'; sessionName: string; generation: number };
    } = {
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
    };
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      ...snapshot,
      updatedAt: Date.now(),
    }));

    runtime.send('foreground turn', 'msg-current-active');
    await waitForProviderSendCount(mock.provider, 1);
    snapshot = {
      status: 'current',
      activeWorkCount: 1,
      activeToolCount: 0,
      busyReasons: ['provider_wait'],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 2 },
    };

    await runtime.cancel();

    // A STOP for generation 1 is not permission to ignore a genuinely current
    // provider turn from generation 2. The new message must remain durable
    // until that evidence changes.
    expect(runtime.send('queued after stop', 'msg-current-blocked')).toBe('queued');
    expect(runtime.drainPendingIfIdle('current-active-after-stop')).toBe(false);
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-current-blocked', text: 'queued after stop' },
    ]);

    // The provider then reports the old generation as stale and cannot
    // attribute it to the current runtime. This late snapshot must no longer
    // pin the FIFO after local STOP, even though it still says activeWorkCount=1.
    snapshot = {
      status: 'stale',
      activeWorkCount: 1,
      activeToolCount: 0,
      busyReasons: ['snapshot_stale'],
    };
    expect(runtime.drainPendingIfIdle('stale-unattributed-after-stop')).toBe(true);
    await waitForProviderSendCount(mock.provider, 2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after stop',
      assembledMessage: 'queued after stop',
    }));
    expect(runtime.pendingCount).toBe(0);
  });

  it('does not let a locally stopped turn stale provider snapshot block a later send', async () => {
    let snapshotGeneration = 1;
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: snapshotGeneration },
      updatedAt: Date.now(),
    }));

    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);

    snapshotGeneration = 0;
    await runtime.cancel();

    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.getDiagnosticSnapshot().busyReasons).not.toContain('snapshot_stale');

    runtime.send('later after stop', 'msg-later-after-stop');
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'later after stop',
      assembledMessage: 'later after stop',
    }));
  });

  it('does not let a late provider CANCELLED callback from a stopped turn drain behind an already-active next turn', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued after stop', 'msg-q-after-stop');

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);

    runtime.send('queued behind active next turn', 'msg-q-behind-next');
    expect(runtime.pendingCount).toBe(1);
    expect(runtime.sending).toBe(true);

    mock.fireError('sess-1', { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'late stop callback', recoverable: true });
    await flushDispatch();

    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-q-behind-next', text: 'queued behind active next turn' },
    ]);
    expect(runtime.sending).toBe(true);
    expect(runtime.getDiagnosticSnapshot().lastProviderError).toBeUndefined();
  });

  it('cancel() with no queued messages settles to idle immediately, before the provider CANCELLED callback', async () => {
    runtime.send('only');
    await flushDispatch();
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.getStatus()).not.toBe('idle'); // turn is live

    runtime.cancel();
    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1');
    // No queued work → reflect idle now, without waiting for the provider's
    // (possibly late/absent) CANCELLED callback. Otherwise getStatus() stays
    // streaming/thinking and resolveTransportSessionListState() reports
    // 'running' on the next session_list pass — resurrecting the "working" UI
    // animation after the user stopped.
    expect(runtime.getStatus()).toBe('idle');
  });

  it('cancel() with no queued messages is not resurrected by a zero-work stale provider snapshot', async () => {
    runtime.send('only');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 0 },
      updatedAt: Date.now(),
    }));

    await runtime.cancel();

    const snapshot = runtime.getDiagnosticSnapshot();
    expect(runtime.getStatus()).toBe('idle');
    expect(snapshot.blockingWorkCount).toBe(0);
    expect(snapshot.busyReasons).not.toContain('snapshot_stale');
  });

  it('cancel() with no queued messages is not resurrected by an explicit zero-work stale provider snapshot', async () => {
    runtime.send('only');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'stale',
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: ['snapshot_stale'],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 0 },
      updatedAt: Date.now() - 60_000,
    }));

    await runtime.cancel();

    const snapshot = runtime.getDiagnosticSnapshot();
    expect(runtime.getStatus()).toBe('idle');
    expect(snapshot.blockingWorkCount).toBe(0);
    expect(snapshot.busyReasons).not.toContain('snapshot_stale');
  });

  it('cancel() stops a turn before provider.send starts when context bootstrap is still running', async () => {
    const resolveBootstraps: Array<() => void> = [];
    runtime.setContextBootstrapResolver(() => new Promise((resolve) => {
      resolveBootstraps.push(() => resolve({
        namespace: { scope: 'personal', projectId: 'test' },
        diagnostics: [],
      }));
    }));

    runtime.send('first');
    runtime.send('queued after cancel', 'msg-q1');
    runtime.cancel();
    resolveBootstraps[0]?.();
    await flushDispatch();
    await waitForBootstrapResolverCount(resolveBootstraps, 2);
    resolveBootstraps[1]?.();
    await waitForProviderSendCount(mock.provider, 1);

    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(mock.provider.send).not.toHaveBeenCalledWith('sess-1', expect.objectContaining({
      userMessage: 'first',
    }));
    expect(mock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      userMessage: 'queued after cancel',
      assembledMessage: 'queued after cancel',
    }));
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('terminalizes a queued handoff when STOP races a provider send that resolves late', async () => {
    let resolveLateSend!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveLateSend = resolve; }));

    runtime.send('foreground', 'msg-foreground');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('old queued message', 'msg-stop-late');
    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);

    await runtime.cancel();
    const store = getTransportQueueStore();
    expect(store.readSnapshot('deck_test_brain', 'stop-race').failedMessageEntries)
      .toEqual(expect.arrayContaining([expect.objectContaining({
        clientMessageId: 'msg-stop-late',
        status: 'failed',
      })]));
    expect(store.hasDeliveryTombstone('deck_test_brain', 'msg-stop-late')).toBe(true);

    // The provider may resolve after STOP. That late continuation must not
    // turn the terminalized row back into queued work.
    resolveLateSend();
    await flushDispatch();
    const restartedProvider = makeMockProvider();
    const restarted = new TransportSessionRuntime(restartedProvider.provider, 'deck_test_brain');
    await restarted.initialize(defaultConfig);
    expect(restarted.rehydratePendingFromStore()).toBe(0);
    expect(restarted.pendingEntries).toEqual([]);
    expect(restartedProvider.provider.send).not.toHaveBeenCalled();
  });

  it('terminalizes a handoff on provider onError after admission so lease expiry cannot replay it', async () => {
    let resolveLateSend!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveLateSend = resolve; }));

    runtime.send('foreground', 'msg-foreground-error');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('provider-error message', 'msg-provider-error');
    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);
    mock.fireError('sess-1', {
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'provider ended after admission',
      recoverable: false,
    });
    await flushDispatch();

    const store = getTransportQueueStore();
    expect(store.readSnapshot('deck_test_brain', 'provider-error').failedMessageEntries)
      .toEqual(expect.arrayContaining([expect.objectContaining({
        clientMessageId: 'msg-provider-error',
        status: 'failed',
      })]));
    expect(store.hasDeliveryTombstone('deck_test_brain', 'msg-provider-error')).toBe(true);

    resolveLateSend();
    await flushDispatch();
    const restartedProvider = makeMockProvider();
    const restarted = new TransportSessionRuntime(restartedProvider.provider, 'deck_test_brain');
    await restarted.initialize(defaultConfig);
    expect(restarted.rehydratePendingFromStore()).toBe(0);
    expect(restartedProvider.provider.send).not.toHaveBeenCalled();
  });

  it('terminalizes a capacity error after provider admission instead of requeueing it on restart', async () => {
    let resolveLateSend!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveLateSend = resolve; }));

    runtime.send('foreground', 'msg-foreground-capacity');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('capacity-after-admission', 'msg-capacity-after-admission');
    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);

    mock.fireError('sess-1', {
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'Selected model is at capacity after admission',
      recoverable: false,
    });
    await flushDispatch();

    const store = getTransportQueueStore();
    expect(store.readSnapshot('deck_test_brain', 'capacity-after-admission').failedMessageEntries)
      .toEqual(expect.arrayContaining([expect.objectContaining({
        clientMessageId: 'msg-capacity-after-admission',
        status: 'failed',
      })]));
    expect(store.hasDeliveryTombstone('deck_test_brain', 'msg-capacity-after-admission')).toBe(true);

    resolveLateSend();
    await flushDispatch();
    const restartedProvider = makeMockProvider();
    const restarted = new TransportSessionRuntime(restartedProvider.provider, 'deck_test_brain');
    await restarted.initialize(defaultConfig);
    expect(restarted.rehydratePendingFromStore()).toBe(0);
    expect(restartedProvider.provider.send).not.toHaveBeenCalled();
  });

  it('terminalizes a capacity rejection from dispatch after provider admission', async () => {
    (mock.provider.send as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(() => undefined)
      .mockRejectedValueOnce({
        code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        message: 'Selected model is at capacity after send started',
        recoverable: false,
      });

    runtime.send('foreground', 'msg-foreground-capacity-reject');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('capacity-rejection', 'msg-capacity-rejection');
    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);
    await flushDispatch();

    const store = getTransportQueueStore();
    expect(store.readSnapshot('deck_test_brain', 'capacity-rejection').failedMessageEntries)
      .toEqual(expect.arrayContaining([expect.objectContaining({
        clientMessageId: 'msg-capacity-rejection',
        status: 'failed',
      })]));
    expect(store.hasDeliveryTombstone('deck_test_brain', 'msg-capacity-rejection')).toBe(true);

    const restartedProvider = makeMockProvider();
    const restarted = new TransportSessionRuntime(restartedProvider.provider, 'deck_test_brain');
    await restarted.initialize(defaultConfig);
    expect(restarted.rehydratePendingFromStore()).toBe(0);
    expect(restartedProvider.provider.send).not.toHaveBeenCalled();
  });

  it('terminalizes unsafe sdk_turn_lost handoffs after side effects instead of replaying on restart', async () => {
    let resolveLateSend!: () => void;
    (mock.provider.send as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveLateSend = resolve; }));

    runtime.send('foreground', 'msg-foreground-lost');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('unsafe lost message', 'msg-unsafe-lost');
    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);
    mock.fireTool('sess-1', { id: 'tool-unsafe-lost', name: 'Bash', status: 'running' });
    mock.fireError('sess-1', sdkTurnLostError());
    await flushDispatch();

    const store = getTransportQueueStore();
    expect(store.readSnapshot('deck_test_brain', 'unsafe-lost').failedMessageEntries)
      .toEqual(expect.arrayContaining([expect.objectContaining({
        clientMessageId: 'msg-unsafe-lost',
        status: 'failed',
      })]));
    expect(store.hasDeliveryTombstone('deck_test_brain', 'msg-unsafe-lost')).toBe(true);

    resolveLateSend();
    await flushDispatch();
    const restartedProvider = makeMockProvider();
    const restarted = new TransportSessionRuntime(restartedProvider.provider, 'deck_test_brain');
    await restarted.initialize(defaultConfig);
    expect(restarted.rehydratePendingFromStore()).toBe(0);
    expect(restartedProvider.provider.send).not.toHaveBeenCalled();
  });

  it('can edit and remove queued messages by clientMessageId', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued1', 'msg-q1');
    runtime.send('queued2', 'msg-q2');

    expect(runtime.editPendingMessage('msg-q1', 'edited queued1')).toBe(true);
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-q1', text: 'edited queued1' },
      { clientMessageId: 'msg-q2', text: 'queued2' },
    ]);

    expect(runtime.removePendingMessage('msg-q2')).toEqual({
      clientMessageId: 'msg-q2',
      text: 'queued2',
    });
    expect(runtime.pendingEntries).toEqual([
      { clientMessageId: 'msg-q1', text: 'edited queued1' },
    ]);
  });

  it('drains the edited queued text into the next turn', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued1', 'msg-q1');

    expect(runtime.editPendingMessage('msg-q1', 'edited queued1')).toBe(true);

    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'edited queued1',
      assembledMessage: 'edited queued1',
    }));
    expect(runtime.pendingEntries).toEqual([]);
  });

  it('cancelled turns drain pending messages into the next turn', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued1', 'msg-q1');
    runtime.send('queued2', 'msg-q2');

    runtime.cancel();
    mock.fireError('sess-1', { code: 'CANCELLED', message: 'cancelled', recoverable: true });
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued1\n\nqueued2',
      assembledMessage: 'queued1\n\nqueued2',
    }));
    expect(runtime.pendingCount).toBe(0);
  });

  it('clearPendingMessages() removes all queued messages and prevents auto-drain on cancel', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued1', 'msg-q1');
    runtime.send('queued2', 'msg-q2');
    expect(runtime.pendingCount).toBe(2);

    const cleared = runtime.clearPendingMessages('user_stopped');
    expect(cleared.map((c) => c.clientMessageId)).toEqual(['msg-q1', 'msg-q2']);
    expect(runtime.pendingCount).toBe(0);

    runtime.cancel();
    mock.fireError('sess-1', { code: 'CANCELLED', message: 'cancelled', recoverable: true });

    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.getStatus()).toBe('idle');
  });

  it('emergency send with queuePlacement front is isolated and drains alone ahead of other messages', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('normal queued', 'msg-norm');
    runtime.send('emergency message', 'msg-emg', undefined, undefined, {
      queuePlacement: 'front',
      emergency: true,
    });
    expect(runtime.pendingCount).toBe(2);

    runtime.cancel();
    mock.fireError('sess-1', { code: 'CANCELLED', message: 'cancelled', recoverable: true });
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'emergency message',
      assembledMessage: 'emergency message',
    }));
    expect(runtime.pendingCount).toBe(1);
    expect(runtime.pendingEntries[0]?.clientMessageId).toBe('msg-norm');
  });

  it('cancel() closes open tools before draining queued messages when provider cancel is silent', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireTool('sess-1', {
      id: 'tool-queued-cancel',
      name: 'Agent',
      status: 'running',
    });
    runtime.send('queued after stop', 'msg-q-stop');
    expect(runtime.pendingCount).toBe(1);
    expect(runtime.getDiagnosticSnapshot().busyReasons).toContain('open_tool_call');

    await runtime.cancel();
    await waitForProviderSendCount(mock.provider, 2);

    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'tool.result',
      expect.objectContaining({
        toolCallId: 'tool-queued-cancel',
        tool: 'Agent',
        terminalStatus: 'cancelled',
        terminalReason: 'user_cancelled',
      }),
      expect.objectContaining({
        source: 'daemon',
        confidence: 'high',
      }),
    );
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
    expect(runtime.getDiagnosticSnapshot().busyReasons).not.toContain('open_tool_call');
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after stop',
      assembledMessage: 'queued after stop',
    }));
  });

  it('cancel() closes lingering open tools during capacity retry backoff and settles cleanly when !_activeTurn && !_sending', async () => {
    runtime.send('cap-turn', 'msg-cap');
    await waitForProviderSendCount(mock.provider, 1);

    vi.useFakeTimers();
    try {
      const state = runtime as unknown as {
        _activeDispatchProviderStarted: boolean;
        _activeDispatchProviderAccepted: boolean;
        _activeDispatchHasSideEffectEvidence: boolean;
      };
      state._activeDispatchProviderStarted = false;
      state._activeDispatchProviderAccepted = false;
      state._activeDispatchHasSideEffectEvidence = false;
      mock.fireError('sess-1', {
        code: 'PROVIDER_ERROR',
        message: 'Selected model is at capacity.',
        recoverable: false,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getDiagnosticSnapshot().busyReasons).toContain('capacity_retry');

      // Simulate a lingering unclosed tool while !_activeTurn && !_sending under capacity retry.
      (runtime as any)._openTools.set('tool-cap-open', { generation: 1, name: 'Bash', status: 'running' });

      await runtime.cancel();

      expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
        'deck_test_brain',
        'tool.result',
        expect.objectContaining({
          toolCallId: 'tool-cap-open',
          terminalStatus: 'cancelled',
          terminalReason: 'user_cancelled',
        }),
        expect.objectContaining({ source: 'daemon', confidence: 'high' }),
      );
      expect(runtime.getStatus()).toBe('idle');
      expect(runtime.getDiagnosticSnapshot().activeToolCount).toBe(0);
      expect(runtime.getDiagnosticSnapshot().blockingWorkCount).toBe(0);

      // Re-cancelling when already idle / !_activeTurn && !_sending stays clean.
      await runtime.cancel();
      expect(runtime.getStatus()).toBe('idle');
      expect(runtime.getDiagnosticSnapshot().blockingWorkCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('external completion settles the active turn and drains queued messages without waiting for provider callbacks', async () => {
    runtime.send('first marker-backed workflow turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireTool('sess-1', {
      id: 'tool-marker',
      name: 'Bash',
      status: 'running',
    });
    runtime.send('queued continuation after marker', 'cmd-next');
    expect(runtime.pendingCount).toBe(1);

    expect(runtime.settleActiveDispatchFromExternalCompletion('test-marker-completed')).toBe(true);
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.EXTERNAL_COMPLETION,
      reason: 'test-marker-completed',
    });
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued continuation after marker',
      assembledMessage: 'queued continuation after marker',
    }));
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'tool.result',
      expect.objectContaining({
        toolCallId: 'tool-marker',
        tool: 'Bash',
        terminalStatus: 'stale',
        terminalReason: 'provider_stale',
      }),
      expect.objectContaining({
        source: 'daemon',
        confidence: 'high',
      }),
    );

    mock.fireError('sess-1', { code: 'CANCELLED', message: 'late cancellation from settled turn', recoverable: true });
    expect(runtime.sending).toBe(true);
    expect(runtime.getStatus()).not.toBe('idle');
  });

  it('external completion cancels provider-only active snapshots before draining queued messages', async () => {
    let providerActive = false;
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: providerActive ? 1 : 0,
      activeToolCount: 0,
      busyReasons: providerActive ? ['provider_compaction'] : [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockImplementation(() => {
      providerActive = false;
      return Promise.resolve();
    });

    runtime.send('first turn with provider-only active work', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    providerActive = true;
    // Reproduce the production log shape: the runtime has stale active work, but
    // `_activeDispatchProviderStarted` is already false while the provider
    // snapshot still reports provider-only activity such as Codex compaction.
    (runtime as unknown as { _activeDispatchProviderStarted: boolean })._activeDispatchProviderStarted = false;
    runtime.send('queued after stuck compact', 'cmd-next');

    expect(runtime.settleActiveDispatchFromExternalCompletion('health-poll-stale-active-turn')).toBe(true);
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      reason: 'health-poll-stale-active-turn',
    });
    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after stuck compact',
      assembledMessage: 'queued after stuck compact',
    }));
    expect(runtime.pendingCount).toBe(0);
  });

  it('external completion with silent provider.cancel() does not swallow turn 2 onComplete or wedge future turns', async () => {
    let providerActive = false;
    (mock.provider as TransportProvider).getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current',
      activeWorkCount: providerActive ? 1 : 0,
      activeToolCount: providerActive ? 1 : 0,
      busyReasons: providerActive ? ['open_tool_call', 'background_monitor'] : [],
      generation: { scope: 'session', sessionName: 'deck_test_brain', generation: 1 },
      updatedAt: Date.now(),
    }));
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockImplementation(() => {
      providerActive = false;
      // Intentionally silent: emits neither onComplete nor onError (e.g. AgyAcpProvider when !promptInFlight).
      return Promise.resolve();
    });

    runtime.send('turn 1 with background task', 'cmd-t1');
    await waitForProviderSendCount(mock.provider, 1);
    providerActive = true;
    (runtime as unknown as { _activeDispatchProviderStarted: boolean })._activeDispatchProviderStarted = false;
    runtime.send('turn 2 queued while stale', 'cmd-t2');

    expect(runtime.settleActiveDispatchFromExternalCompletion('health-poll-stale-active-turn')).toBe(true);
    await waitForProviderSendCount(mock.provider, 2);

    // Turn 2 completes normally: must NOT be swallowed by turn 1's _externalCompletionSettlementsToIgnore.
    mock.fireComplete('sess-1', {
      id: 'msg-t2',
      role: 'assistant',
      content: 'turn 2 response',
      timestamp: Date.now(),
    });
    await flushDispatch();

    expect(runtime.sending).toBe(false);
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.getHistory().some((m) => m.id === 'msg-t2' && m.content === 'turn 2 response')).toBe(true);

    // Subsequent turn 3 dispatches immediately instead of queuing forever, and also settles cleanly.
    expect(runtime.send('turn 3 fresh send', 'cmd-t3')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 3);
    mock.fireComplete('sess-1', {
      id: 'msg-t3',
      role: 'assistant',
      content: 'turn 3 response',
      timestamp: Date.now(),
    });
    await flushDispatch();

    expect(runtime.sending).toBe(false);
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.getHistory().some((m) => m.id === 'msg-t3' && m.content === 'turn 3 response')).toBe(true);
  });

  it('external completion with silent cancel() clears stale ignore before idle-later turn 2 without breaking late CANCELLED suppression or turn 3 cancel', async () => {
    runtime.send('turn 1 stale without queued follow-up', 'cmd-idle-t1');
    await waitForProviderSendCount(mock.provider, 1);
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);

    expect(runtime.settleActiveDispatchFromExternalCompletion('health-poll-stale-active-turn')).toBe(true);
    await flushDispatch();
    expect(runtime.getStatus()).toBe('idle');

    // Turn 2 starts after session went idle, receives a late CANCELLED from turn 1 (must stay active),
    // then finishes normally with onComplete (must settle to idle).
    expect(runtime.send('turn 2 after idle', 'cmd-idle-t2')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 2);
    mock.fireError('sess-1', { code: 'CANCELLED', message: 'late cancellation from settled turn 1', recoverable: true });
    expect(runtime.sending).toBe(true);
    expect(runtime.getStatus()).not.toBe('idle');

    mock.fireComplete('sess-1', {
      id: 'msg-idle-t2',
      role: 'assistant',
      content: 'turn 2 settled',
      timestamp: Date.now(),
    });
    await flushDispatch();
    expect(runtime.sending).toBe(false);
    expect(runtime.getStatus()).toBe('idle');

    // Even if turn 1 never emitted CANCELLED, turn 2 onComplete clears any leftover ignore budget so
    // a genuine CANCELLED in turn 3 is handled normally rather than silently ignored.
    runtime.send('turn 1 silent cancel again', 'cmd-t3-prep');
    await waitForProviderSendCount(mock.provider, 3);
    expect(runtime.settleActiveDispatchFromExternalCompletion('health-poll-stale-active-turn')).toBe(true);
    await flushDispatch();

    expect(runtime.send('turn 2 completes without late cancelled', 'cmd-t3-mid')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 4);
    mock.fireComplete('sess-1', { id: 'msg-t3-mid', role: 'assistant', content: 'ok', timestamp: Date.now() });
    await flushDispatch();
    expect(runtime.getStatus()).toBe('idle');

    expect(runtime.send('turn 3 genuine provider cancel', 'cmd-t3-cancel')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 5);
    mock.fireError('sess-1', { code: 'CANCELLED', message: 'turn 3 cancelled by provider', recoverable: true });
    await flushDispatch();
    expect(runtime.sending).toBe(false);
    expect(runtime.getStatus()).toBe('idle');
  });

  it('late CANCELLED from settled turn 1 does not invalidate turn 2 participant tool pre-check or approval, while stale turn-1 delayed pre-check stays discarded (F2-R5)', async () => {
    const sessionManager = await import('../../src/agent/session-manager.js');
    const { TRANSPORT_EVENT } = await import('../../shared/transport-events.js');
    const {
      setTransportRelaySend,
      setTransportToolExecutionEvaluator,
      wireProviderToRelay,
    } = await import('../../src/daemon/transport-relay.js');
    const { getParticipantToolTurnEpoch } = await import('../../src/daemon/participant-privacy-guard.js');

    const fanMock = makeMockProvider();
    const relayCompletes: Array<(sid: string, msg: AgentMessage) => void> = [];
    const relayErrors: Array<(sid: string, err: ProviderError) => void> = [];
    const relayApprovals: Array<(sid: string, req: { id: string; description: string; tool?: string }) => void> = [];
    let runtimeComplete: ((sid: string, msg: AgentMessage) => void) | null = null;
    let runtimeError: ((sid: string, err: ProviderError) => void) | null = null;
    let runtimeApproval: ((sid: string, req: { id: string; description: string; tool?: string }) => void) | null = null;
    let installedGuard: ((sid: string, req: { toolName: string; input: unknown; cwd?: string; toolUseId?: string }) => unknown) | undefined;

    (fanMock.provider as { onComplete: unknown }).onComplete = (cb: (sid: string, msg: AgentMessage) => void) => {
      if (!runtimeComplete) {
        runtimeComplete = cb;
        return () => { runtimeComplete = null; };
      }
      relayCompletes.push(cb);
      return () => {};
    };
    (fanMock.provider as { onError: unknown }).onError = (cb: (sid: string, err: ProviderError) => void) => {
      if (!runtimeError) {
        runtimeError = cb;
        return () => { runtimeError = null; };
      }
      relayErrors.push(cb);
      return () => {};
    };
    (fanMock.provider as { onApprovalRequest: unknown }).onApprovalRequest = (cb: (sid: string, req: { id: string; description: string; tool?: string }) => void) => {
      if (!runtimeApproval) {
        runtimeApproval = cb;
        return;
      }
      relayApprovals.push(cb);
    };
    (fanMock.provider as unknown as { setToolExecutionGuard?: (g: typeof installedGuard) => void }).setToolExecutionGuard = (g) => {
      installedGuard = g;
    };

    const relaySent: Array<Record<string, unknown>> = [];
    const runtimeApprovals: Array<Record<string, unknown>> = [];
    const localRuntime = new TransportSessionRuntime(fanMock.provider, 'deck_test_brain');
    localRuntime.onApprovalRequest = (req) => runtimeApprovals.push(req as unknown as Record<string, unknown>);
    await localRuntime.initialize(defaultConfig);

    sessionManager.registerProviderRoute('sess-1', 'deck_test_brain');
    const getRuntimeSpy = vi.spyOn(sessionManager, 'getTransportRuntime' as never);
    // Test harness uses sessionManager internal registry via wireProviderToRelay? Register if not in map:
    const hasRegistered = Boolean(sessionManager.getTransportRuntime('deck_test_brain'));
    if (!hasRegistered) {
      getRuntimeSpy.mockImplementation(((name: string) => (name === 'deck_test_brain' ? localRuntime : undefined)) as never);
    }

    setTransportRelaySend((msg) => relaySent.push(msg as Record<string, unknown>));
    wireProviderToRelay(fanMock.provider);

    const fireBothError = (err: ProviderError) => {
      relayErrors.forEach((cb) => cb('sess-1', err));
      runtimeError?.('sess-1', err);
    };
    const fireBothComplete = (msg: AgentMessage) => {
      relayCompletes.forEach((cb) => cb('sess-1', msg));
      runtimeComplete?.('sess-1', msg);
    };
    const fireBothApproval = (req: { id: string; description: string; tool?: string; provider?: string; providerToolUseId?: string; inputPreview?: string }) => {
      runtimeApproval?.('sess-1', req);
      relayApprovals.forEach((cb) => cb('sess-1', req));
    };

    try {
      // Turn 1 (participant): start delayed pre-check, then settle Turn 1 externally before it resolves
      let resolveTurn1PreCheck!: (d: { allow: true } | { allow: false; reason: string }) => void;
      setTransportToolExecutionEvaluator(() => new Promise((resolve) => {
        resolveTurn1PreCheck = resolve;
      }));
      expect(localRuntime.send('turn 1 participant', 'p-r5-t1', undefined, undefined, {
        sharedActor: sharedActorFixture,
      })).toBe('sent');
      await waitForProviderSendCount(fanMock.provider, 1);

      const turn1DelayedPre = Promise.resolve(installedGuard!('sess-1', {
        toolName: 'Write',
        input: { file_path: 'src/safe.ts', content: 'x'.repeat(400) },
        cwd: '/tmp/safe-r5-ws',
        toolUseId: 'tu-turn1-delayed',
      }));

      (fanMock.provider.cancel as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);
      expect(localRuntime.settleActiveDispatchFromExternalCompletion('health-poll-stale-active-turn')).toBe(true);
      await flushDispatch();
      expect(localRuntime.getStatus()).toBe('idle');

      // Turn 1 delayed pre-check resolves AFTER Turn 1 settled -> must fail closed and never populate cache
      resolveTurn1PreCheck({ allow: true });
      await expect(turn1DelayedPre).resolves.toMatchObject({ allow: false });

      // Turn 2 (participant on same provider session 'sess-1') starts; install delayed Turn 2 pre-check
      let resolveTurn2PreCheck!: (d: { allow: true } | { allow: false; reason: string }) => void;
      setTransportToolExecutionEvaluator(() => new Promise((resolve) => {
        resolveTurn2PreCheck = resolve;
      }));
      expect(localRuntime.send('turn 2 participant safe edit', 'p-r5-t2', undefined, undefined, {
        sharedActor: sharedActorFixture,
      })).toBe('sent');
      await waitForProviderSendCount(fanMock.provider, 2);

      const longSafeInput = { file_path: 'src/safe.ts', content: 'x'.repeat(400) };
      const epochAtTurn2PreStart = getParticipantToolTurnEpoch('deck_test_brain');
      const turn2Pre = Promise.resolve(installedGuard!('sess-1', {
        toolName: 'Write',
        input: longSafeInput,
        cwd: '/tmp/safe-r5-ws',
        toolUseId: 'tu-turn2-safe',
      }));

      // Turn 1's late CANCELLED arrives WHILE Turn 2 is active and Turn 2's pre-check is running!
      fireBothError({ code: PROVIDER_ERROR_CODES.CANCELLED, message: 'late cancellation from settled turn 1', recoverable: true });
      expect(localRuntime.sending).toBe(true);
      expect(getParticipantToolTurnEpoch('deck_test_brain')).toBe(epochAtTurn2PreStart);

      // Resolving Turn 2 pre-check MUST succeed & record despite the ignored late CANCELLED
      resolveTurn2PreCheck({ allow: true });
      await expect(turn2Pre).resolves.toEqual({ allow: true });

      // Switch evaluator off so onApprovalRequest uses evaluateParticipantToolAccess + cached binding
      setTransportToolExecutionEvaluator(undefined);

      // Even if a second late CANCELLED arrives? Wait: only 1 was budgeted above; test Turn 2 truncated approval now:
      fireBothApproval({
        id: 'app-turn2-safe',
        description: 'Write src/safe.ts',
        tool: 'Write',
        provider: 'qoder-sdk',
        providerToolUseId: 'tu-turn2-safe',
        inputPreview: JSON.stringify(longSafeInput).slice(0, 300),
      });
      await vi.waitFor(() => {
        expect(runtimeApprovals).toHaveLength(1);
        expect(relaySent.some((m) => m.type === TRANSPORT_EVENT.CHAT_APPROVAL && m.requestId === 'app-turn2-safe')).toBe(true);
      });
      expect((fanMock.provider as any).respondApproval).not.toHaveBeenCalled();

      // Turn 1's discarded toolUseId CANNOT pass on Turn 2
      relaySent.length = 0;
      fireBothApproval({
        id: 'app-turn1-stale-tool',
        description: 'Write src/safe.ts',
        tool: 'Write',
        provider: 'qoder-sdk',
        providerToolUseId: 'tu-turn1-delayed',
        inputPreview: JSON.stringify(longSafeInput).slice(0, 300),
      });
      await vi.waitFor(() => {
        expect((fanMock.provider as any).respondApproval).toHaveBeenCalledWith('sess-1', 'app-turn1-stale-tool', false);
      });
      expect(relaySent.some((m) => m.requestId === 'app-turn1-stale-tool')).toBe(false);

      fireBothComplete({ id: 'msg-t2-done', sessionId: 'sess-1', kind: 'text', role: 'assistant', content: 'done', timestamp: Date.now(), status: 'complete' });
      await flushDispatch();
    } finally {
      setTransportToolExecutionEvaluator(undefined);
      setTransportRelaySend(() => {});
      sessionManager.unregisterProviderRoute('sess-1');
      getRuntimeSpy.mockRestore();
      await localRuntime.kill().catch(() => {});
    }
  });

  it.each([
    {
      name: 'recoverable onError',
      terminateTurn2: async (
        rt: TransportSessionRuntime,
        m: ReturnType<typeof createMockProvider>,
      ) => {
        m.fireError('sess-1', {
          code: 'PROVIDER_ERROR',
          message: 'turn 2 recoverable failure',
          recoverable: true,
        });
        await flushDispatch();
        expect(rt.getStatus()).toBe('idle');
      },
    },
    {
      name: 'permanent onError',
      terminateTurn2: async (
        rt: TransportSessionRuntime,
        m: ReturnType<typeof createMockProvider>,
      ) => {
        m.fireError('sess-1', {
          code: 'PROVIDER_ERROR',
          message: 'turn 2 permanent failure',
          recoverable: false,
        });
        await flushDispatch();
        expect(rt.getStatus()).toBe('error');
      },
    },
    {
      name: 'dispatch promise rejection (.catch)',
      prepareTurn2Send: (m: ReturnType<typeof createMockProvider>) => {
        (m.provider.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('turn 2 transport reject'));
      },
      terminateTurn2: async (rt: TransportSessionRuntime) => {
        await flushDispatch();
        expect(rt.getStatus()).toBe('error');
      },
    },
    {
      name: 'local STOP acknowledged once without stacking grace budget',
      terminateTurn2: async (
        rt: TransportSessionRuntime,
        m: ReturnType<typeof createMockProvider>,
      ) => {
        await rt.cancel();
        m.fireError('sess-1', {
          code: 'CANCELLED',
          message: 'turn 2 cancelled by STOP',
          recoverable: true,
        });
        await flushDispatch();
        expect(rt.getStatus()).toBe('idle');
      },
    },
  ])(
    'retires external-completion grace when turn 2 terminates via $name so turn 3 genuine CANCELLED drains turn 4',
    async ({ prepareTurn2Send, terminateTurn2 }) => {
      (mock.provider.cancel as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

      runtime.send('turn 1 stale', 'cmd-f1-t1');
      await waitForProviderSendCount(mock.provider, 1);
      expect(runtime.settleActiveDispatchFromExternalCompletion('health-poll-stale-active-turn')).toBe(true);
      await flushDispatch();

      prepareTurn2Send?.(mock);
      expect(runtime.send('turn 2 terminates early', 'cmd-f1-t2')).toBe('sent');
      await waitForProviderSendCount(mock.provider, 2);
      await terminateTurn2(runtime, mock);

      expect(runtime.send('turn 3 genuine cancel target', 'cmd-f1-t3')).toBe('sent');
      await waitForProviderSendCount(mock.provider, 3);
      expect(runtime.send('turn 4 queued behind turn 3', 'cmd-f1-t4')).toBe('queued');
      expect(runtime.pendingCount).toBe(1);

      mock.fireError('sess-1', {
        code: 'CANCELLED',
        message: 'turn 3 cancelled by provider',
        recoverable: true,
      });
      await waitForProviderSendCount(mock.provider, 4);

      expect(mock.provider.send).toHaveBeenCalledTimes(4);
      expect(runtime.pendingCount).toBe(0);
      expect(runtime.sending).toBe(true);

      mock.fireComplete('sess-1', {
        id: 'msg-f1-t4',
        role: 'assistant',
        content: 'turn 4 response',
        timestamp: Date.now(),
      });
      await flushDispatch();
      expect(runtime.sending).toBe(false);
      expect(runtime.getStatus()).toBe('idle');
    },
  );

  it('retires unused grace cleanly across consecutive external settlements without accumulating into later turns', async () => {
    (mock.provider.cancel as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    runtime.send('turn 1 stale', 'cmd-consec-1');
    await waitForProviderSendCount(mock.provider, 1);
    expect(runtime.settleActiveDispatchFromExternalCompletion('external-1')).toBe(true);
    await flushDispatch();

    // T2 starts with T1 grace, then T2 is ALSO externally settled silently before T1/T2 emit CANCELLED.
    runtime.send('turn 2 stale', 'cmd-consec-2');
    await waitForProviderSendCount(mock.provider, 2);
    expect(runtime.settleActiveDispatchFromExternalCompletion('external-2')).toBe(true);
    await flushDispatch();

    // T3 inherits at most T2's single late-CANCELLED grace: one late CANCELLED stays suppressed,
    // then T3 terminates with an error so no grace carries over to T4.
    runtime.send('turn 3 errors after late cancel', 'cmd-consec-3');
    await waitForProviderSendCount(mock.provider, 3);
    mock.fireError('sess-1', { code: 'CANCELLED', message: 'late cancel from T2', recoverable: true });
    expect(runtime.sending).toBe(true);
    mock.fireError('sess-1', { code: 'PROVIDER_ERROR', message: 'turn 3 error', recoverable: true });
    await flushDispatch();
    expect(runtime.getStatus()).toBe('idle');

    // T4 must treat a genuine CANCELLED as terminal and drain T5.
    expect(runtime.send('turn 4 genuine cancel', 'cmd-consec-4')).toBe('sent');
    await waitForProviderSendCount(mock.provider, 4);
    expect(runtime.send('turn 5 queued', 'cmd-consec-5')).toBe('queued');
    mock.fireError('sess-1', { code: 'CANCELLED', message: 'genuine T4 cancel', recoverable: true });
    await waitForProviderSendCount(mock.provider, 5);
    expect(mock.provider.send).toHaveBeenCalledTimes(5);
    expect(runtime.pendingCount).toBe(0);
  });

  it('recoverable provider errors drain pending messages into the next turn', async () => {
    runtime.send('first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued after empty response', 'msg-q1');

    mock.fireError('sess-1', {
      code: 'PROVIDER_ERROR',
      message: 'Qwen exited without producing a response',
      recoverable: true,
    });
    await waitForProviderSendCount(mock.provider, 2);

    expect(mock.provider.send).toHaveBeenCalledTimes(2);
    expect(mock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
      userMessage: 'queued after empty response',
      assembledMessage: 'queued after empty response',
    }));
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
  });

  it('CANCELLED error → idle (not error)', () => {
    runtime.send('go');
    mock.fireError('sess-1', { code: 'CANCELLED', message: 'cancelled', recoverable: true });
    expect(runtime.getStatus()).toBe('idle');
  });

  it('events from wrong session are ignored', () => {
    runtime.send('go');
    mock.fireDelta('other-session');
    mock.fireComplete('other-session');
    expect(runtime.getStatus()).toBe('thinking');
    expect(runtime.getHistory()).toHaveLength(1); // only user msg
  });

  it('kill() clears everything', async () => {
    runtime.send('go');
    runtime.send('queued', 'msg-kill');
    await runtime.kill();

    expect(runtime.providerSessionId).toBeNull();
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.sending).toBe(false);
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.pendingEntries).toEqual([]);
    expect(runtime.activeDispatchEntries).toEqual([]);
  });

  it('getHistory() returns a copy', () => {
    runtime.send('test');
    mock.fireComplete('sess-1');
    const h = runtime.getHistory();
    h.push({} as AgentMessage);
    expect(runtime.getHistory()).toHaveLength(2);
  });

  it('sending flag tracks turn', () => {
    expect(runtime.sending).toBe(false);
    runtime.send('go');
    expect(runtime.sending).toBe(true);
    mock.fireComplete('sess-1');
    expect(runtime.sending).toBe(false);
  });

  // ── N1 + G1 regression suite (audit f395d49c-78c) ─────────────────────────
  //
  // T5 — `_drainPending` MUST set `_sending=true` BEFORE invoking `_onDrain`.
  //      Pre-fix the order was splice → onDrain (with _sending still false) →
  //      _dispatchTurn (sets _sending=true). Any synchronous re-entrant
  //      `runtime.send` from an onDrain listener would have seen _sending=false
  //      and started a parallel dispatch, racing the merged turn. Node's
  //      EventEmitter doesn't currently yield, so the race wasn't triggerable,
  //      but the contract is now hardened for future refactors.
  //
  // T6 — `runtime.onDrain` MUST receive the full PendingTransportMessage[]
  //      array (one entry per original user message) so that the
  //      session-manager-registered callback in `wireTransportCallbacks` can
  //      emit one `user.message` timeline event per entry. Three audit rounds
  //      misread this contract before confirming it; the test locks it down
  //      so future refactors cannot silently merge entries before timeline
  //      emission and reintroduce the G1 "merged turn drops user messages"
  //      bug 3 candidate.

  it('T5 (N1 contract): _drainPending sets `_sending=true` before invoking the onDrain callback', async () => {
    // Establish active turn so subsequent sends queue.
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued-a', 'cmd-a');
    runtime.send('queued-b', 'cmd-b');
    expect(runtime.pendingCount).toBe(2);

    // Register onDrain to capture `runtime.sending` at the moment the
    // callback fires. Pre-fix this would be `false` (race window).
    let sendingDuringDrain: boolean | null = null;
    runtime.onDrain = (messages) => {
      sendingDuringDrain = runtime.sending;
      // sanity — drain payload still matches the contract used by T6 below
      expect(messages).toHaveLength(2);
    };

    // Complete the active turn — onComplete → _drainPending → onDrain.
    mock.fireComplete('sess-1');

    expect(sendingDuringDrain).toBe(true);
  });

  it('T6 (G1 contract): onDrain receives per-entry PendingTransportMessage[] with original clientMessageIds intact', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued-a SECRET_BODY_SHOULD_NOT_LEAK', 'cmd-a', [
      { id: 'att-a', daemonPath: '/tmp/private-secret.txt', originalName: 'private-secret.txt' },
    ]);
    runtime.send('queued-b', 'cmd-b', undefined, undefined, { sharedActor: sharedActorFixture });
    runtime.send('queued-c', 'cmd-c');
    expect(runtime.pendingCount).toBe(3);

    let received: { messages: PendingTransportMessage[]; merged: string; count: number; metadata: unknown } | null = null;
    runtime.onDrain = (messages, merged, count, metadata) => {
      // Snapshot so test assertions can run after fireComplete returns.
      received = { messages: messages.map((entry) => ({ ...entry })), merged, count, metadata };
    };

    mock.fireComplete('sess-1');

    expect(received).not.toBeNull();
    const captured = received!;
    expect(captured.count).toBe(3);
    expect(captured.messages.map((entry) => entry.clientMessageId)).toEqual(['cmd-a', 'cmd-b', 'cmd-c']);
    expect(captured.messages.map((entry) => entry.text)).toEqual(['queued-a SECRET_BODY_SHOULD_NOT_LEAK', 'queued-b', 'queued-c']);
    // The merged string also matches the join used by _drainPending.
    expect(captured.merged).toBe('queued-a SECRET_BODY_SHOULD_NOT_LEAK\n\nqueued-b\n\nqueued-c');
    expect(captured.metadata).toMatchObject({
      pendingVersion: expect.any(Number),
      entries: [
        { clientMessageId: 'cmd-a', ordinal: 0, attachmentIds: ['att-a'] },
        { clientMessageId: 'cmd-b', ordinal: 1, actorSessionName: 'deck_test_brain', sharedActionId: 'action-shared' },
        { clientMessageId: 'cmd-c', ordinal: 2 },
      ],
    });
    const safeMetadata = JSON.stringify(captured.metadata);
    expect(safeMetadata).not.toContain('SECRET_BODY_SHOULD_NOT_LEAK');
    expect(safeMetadata).not.toContain('/tmp/private-secret.txt');
    expect(safeMetadata).not.toContain('private-secret.txt');
  });

  it('preserves shared actor metadata on queued entries and drain callbacks without injecting it into provider text', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('shared queued', 'cmd-shared', undefined, undefined, {
      sharedActor: sharedActorFixture,
      sharedMachineAuthority: 'SIGNED_PRIVATE_AUTHORITY',
    });
    expect(runtime.pendingEntries).toEqual([
      expect.objectContaining({
        clientMessageId: 'cmd-shared',
        text: 'shared queued',
        sharedActor: sharedActorFixture,
      }),
    ]);
    expect(runtime.pendingEntries[0]).not.toHaveProperty('sharedMachineAuthority');

    let received: PendingTransportMessage[] = [];
    runtime.onDrain = (messages) => {
      received = messages.map((entry) => ({ ...entry }));
    };

    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, 2);

    expect(received).toEqual([
      expect.objectContaining({
        clientMessageId: 'cmd-shared',
        text: 'shared queued',
        sharedActor: sharedActorFixture,
      }),
    ]);
    expect(received[0]).not.toHaveProperty('sharedMachineAuthority');
    expect(runtime.getActiveSharedMachineAuthority()).toBe('SIGNED_PRIVATE_AUTHORITY');
    expect(runtime.requiresSharedMachineAuthority()).toBe(true);
    const resentPayload = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(resentPayload.userMessage).toBe('shared queued');
    expect(resentPayload).not.toHaveProperty('sharedActor');
    expect(String(resentPayload.assembledMessage)).not.toContain('Shared User');
  });

  /**
   * tsk_9a8c291594 -- the origin of a turn is the WEAKEST sender among every message that fed it. A participant's message that is
   * appended natively into a running owner turn feeds that turn: from then on exec / file / computer-use are participant-origin.
   */
  describe('turn origin: the weakest sender among all messages that fed the current turn', () => {
    const participantSend = (id: string) => runtime.send(`participant says ${id}`, id, undefined, undefined, {
      sharedActor: sharedActorFixture,
      sharedMachineAuthority: 'PARTICIPANT_TOKEN',
    });
    const enableNativeAppend = () => {
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    };

    it('an owner turn stays owner-origin until a participant message is appended into it, and is then participant-origin with no authority to borrow', async () => {
      enableNativeAppend();
      runtime.send('owner work', 'owner-turn');
      await flushDispatch();
      expect(runtime.requiresSharedMachineAuthority()).toBe(false);
      expect(participantSend('p-append')).toBe('queued');
      // Queued behind the running turn: still a SEPARATE turn, the running one is untouched.
      expect(runtime.requiresSharedMachineAuthority()).toBe(false);

      const result = await runtime.appendPendingMessagesToActiveTurn(['p-append'], 'append-origin-1');
      expect(result.status).toBe('delivered');
      expect(runtime.requiresSharedMachineAuthority()).toBe(true);
      // The owner entry has no participant token: a mixed turn borrows nobody's authority (fail closed).
      expect(runtime.getActiveSharedMachineAuthority()).toBeNull();
    });

    it('a participant turn that an owner message is appended into stays participant-origin', async () => {
      enableNativeAppend();
      participantSend('p-first');
      await flushDispatch();
      expect(runtime.requiresSharedMachineAuthority()).toBe(true);
      expect(runtime.getActiveSharedMachineAuthority()).toBe('PARTICIPANT_TOKEN');
      runtime.send('owner adds', 'owner-append');
      await runtime.appendPendingMessagesToActiveTurn(['owner-append'], 'append-origin-2');
      expect(runtime.requiresSharedMachineAuthority()).toBe(true);
      expect(runtime.getActiveSharedMachineAuthority()).toBeNull();
    });

    it('the taint ends with the turn: the next owner turn is owner-origin again', async () => {
      enableNativeAppend();
      runtime.send('owner work', 'owner-turn-2');
      await flushDispatch();
      participantSend('p-append-2');
      await runtime.appendPendingMessagesToActiveTurn(['p-append-2'], 'append-origin-3');
      expect(runtime.requiresSharedMachineAuthority()).toBe(true);
      mock.fireComplete('sess-1');
      runtime.send('fresh owner turn', 'owner-turn-3');
      await flushDispatch();
      expect(runtime.requiresSharedMachineAuthority()).toBe(false);
      expect(runtime.getActiveSharedMachineAuthority()).toBeNull();
    });

    it('owner and participant messages merged into one drained turn are participant-origin with no authority', async () => {
      runtime.send('first', 'first');
      await flushDispatch();
      runtime.send('owner queued', 'owner-queued');
      participantSend('p-queued');
      mock.fireComplete('sess-1');
      await flushDispatch();
      expect(runtime.requiresSharedMachineAuthority()).toBe(true);
      expect(runtime.getActiveSharedMachineAuthority()).toBeNull();
    });
  });

  it('T5b (N1 contract): synchronous re-entrant runtime.send from onDrain listener queues into pending, never starts a parallel turn', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued', 'cmd-queued');

    const earlierProviderSendCalls = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
    let reentrantResult: 'sent' | 'queued' | null = null;
    runtime.onDrain = () => {
      // A listener that synchronously re-enters runtime.send must NOT start
      // a parallel dispatch — `_sending` is already true (T5 contract).
      reentrantResult = runtime.send('re-entrant', 'cmd-reentrant');
    };

    mock.fireComplete('sess-1');
    await waitForProviderSendCount(mock.provider, earlierProviderSendCalls + 1);

    expect(reentrantResult).toBe('queued');
    // The re-entrant entry now sits in _pendingMessages, separate from the
    // merged drain turn that fired.
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toContain('cmd-reentrant');
    // provider.send called once more (the merged drain turn), NOT twice.
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(earlierProviderSendCalls + 1);
  });

  it('drains defensively instead of entering idle when pending messages remain without an active turn', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued-after-invariant-break', 'cmd-queued');
    expect(runtime.pendingCount).toBe(1);

    const internal = runtime as unknown as {
      _sending: boolean;
      _activeTurn: unknown;
      setStatus: (status: 'idle') => void;
    };
    internal._sending = false;
    internal._activeTurn = null;

    const before = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
    internal.setStatus('idle');
    await waitForProviderSendCount(mock.provider, before + 1);

    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before + 1);
    const resentPayload = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(resentPayload.userMessage).toBe('queued-after-invariant-break');
  });

  it('drainPendingIfIdle sends queued messages when an idle runtime still has pending work', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued-after-idle', 'cmd-queued-idle');
    expect(runtime.pendingCount).toBe(1);

    const internal = runtime as unknown as {
      _status: 'idle';
      _sending: boolean;
      _activeTurn: unknown;
    };
    internal._status = 'idle';
    internal._sending = false;
    internal._activeTurn = null;

    const before = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(runtime.drainPendingIfIdle('test-idle-pending')).toBe(true);
    await waitForProviderSendCount(mock.provider, before + 1);

    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before + 1);
    const resentPayload = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(resentPayload.userMessage).toBe('queued-after-idle');
  });

  it('revalidates queued control-message authority at drain and drops a stale heartbeat exactly once', async () => {
    runtime.send('active turn', 'cmd-active');
    await waitForProviderSendCount(mock.provider, 1);
    const staleHeartbeat = JSON.stringify({
      contractRefs: ['supervision_implementation_heartbeat_v1'],
      binding: { mode: 'continue_existing', taskId: 'tsk_stale', assignmentId: 'asg_stale' },
      action: 'advance_safe_unfinished',
    });
    expect(runtime.send(
      staleHeartbeat,
      'supervision-implementation-heartbeat:asg_stale:1',
    )).toBe('queued');
    runtime.pendingDrainAdmission = (entry) => !entry.clientMessageId.startsWith('supervision-implementation-heartbeat:');

    mock.fireComplete('sess-1');
    await flushDispatch();

    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    expect(runtime.pendingEntries).toEqual([]);
    expect(getTransportQueueStore().readSnapshot('deck_test_brain').pendingMessageEntries).toEqual([]);
  });


  it('cancels a stale active turn once so queued messages drain without waiting for the cancel callback', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued-after-stale-active', 'cmd-queued-stale');
    expect(runtime.pendingCount).toBe(1);

    const internal = runtime as unknown as {
      _lastActivityAt: number;
      _lastProviderOutputAt: number;
    };
    internal._lastActivityAt = 1_000;
    internal._lastProviderOutputAt = 1_000;

    expect(runtime.cancelStaleActiveTurnWithPending({
      reason: 'test-stale-active',
      nowMs: 11_001,
      staleMs: 10_000,
    })).toBe(true);
    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1');
    await waitForProviderSendCount(mock.provider, 2);
    expect(runtime.getDiagnosticSnapshot(11_001).stalePendingRecoveryActive).toBe(false);

    expect(runtime.cancelStaleActiveTurnWithPending({
      reason: 'test-stale-active-duplicate',
      nowMs: 20_000,
      staleMs: 10_000,
    })).toBe(false);
    expect(mock.provider.cancel).toHaveBeenCalledTimes(1);

    const beforeLateCancelSendCount = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
    mock.fireError('sess-1', { code: 'CANCELLED', message: 'cancelled stale turn', recoverable: true });
    await flushDispatch();

    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
    expect(runtime.getDiagnosticSnapshot(20_000).stalePendingRecoveryActive).toBe(false);
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(beforeLateCancelSendCount);
    const resentPayload = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(resentPayload.userMessage).toBe('queued-after-stale-active');
  });

  it('send() only queues behind silent work; watchdog/control paths own stale active-turn recovery', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);

    const internal = runtime as unknown as {
      _lastActivityAt: number;
      _lastProviderOutputAt: number;
    };
    const staleAt = Date.now() - 301_000;
    internal._lastActivityAt = staleAt;
    internal._lastProviderOutputAt = staleAt;

    expect(runtime.send('queued-after-memory-compression-stall', 'cmd-after-stall')).toBe('queued');
    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expect(runtime.pendingCount).toBe(1);

    expect(runtime.cancelStaleActiveTurnWithPending({
      reason: 'explicit-watchdog-recovery',
    })).toBe(true);
    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1');
    await waitForProviderSendCount(mock.provider, 2);
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
    expect(runtime.getDiagnosticSnapshot().stalePendingRecoveryActive).toBe(false);
    const resentPayload = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(resentPayload.userMessage).toBe('queued-after-memory-compression-stall');
  });

  it('recoverSilentActiveTurn settles a phantom active turn with NO queued work to idle', async () => {
    // Regression: a provider that started a turn but went silent and never sent
    // a completion (Codex phantom) leaves the session "working" forever EVEN WITH
    // AN EMPTY QUEUE (just a stuck spinner). The with-pending recovery would not
    // fire here; recoverSilentActiveTurn must settle it to idle once stale.
    runtime.send('only-turn', 'cmd-only');
    await waitForProviderSendCount(mock.provider, 1);
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.getStatus()).not.toBe('idle');

    const internal = runtime as unknown as {
      _lastActivityAt: number;
      _activeDispatchStartedAt: number;
    };
    internal._lastActivityAt = 1_000;
    internal._activeDispatchStartedAt = 1_000;

    // Not yet stale → no-op. The caller-supplied 10s threshold is floored by
    // the production silent-turn floor so legitimate long Codex thinking does
    // not get force-settled by a short health-poll threshold.
    expect(runtime.recoverSilentActiveTurn({ nowMs: 5_000, staleMs: 10_000 })).toBe(false);
    expect(runtime.getStatus()).not.toBe('idle');
    expect(runtime.recoverSilentActiveTurn({ nowMs: 61_000, staleMs: 60_000 })).toBe(false);
    // Truly stale (provider silent past the last-resort no-tool threshold) +
    // empty queue → settle to idle. This covers memory-compression/finalize
    // misses where no queued prompt exists to trigger queue-visible recovery.
    expect(runtime.recoverSilentActiveTurn({ nowMs: 1_000 + 12 * 60_000 + 1, staleMs: 10_000 })).toBe(true);
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.sending).toBe(false);
    expect(runtime.activeDispatchEntries).toEqual([]);
    expect(runtime.pendingCount).toBe(0);
    // Idempotent — nothing left active to recover.
    expect(runtime.recoverSilentActiveTurn({ nowMs: 30_000, staleMs: 10_000 })).toBe(false);
  });

  it('recoverSilentActiveTurn protects a RUNNING tool at the short threshold, recovers only after a long silence', async () => {
    runtime.send('long codex command', 'cmd-long');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireTool('sess-1', {
      id: 'tool-silent',
      name: 'Bash',
      status: 'running',
    });
    runtime.send('queued after silent tool', 'cmd-queued-silent');
    expect(runtime.pendingCount).toBe(1);
    expect(runtime.getDiagnosticSnapshot().busyReasons).toContain('open_tool_call');

    const internal = runtime as unknown as {
      _lastActivityAt: number;
      _lastProviderOutputAt: number;
      _activeDispatchStartedAt: number;
    };
    internal._lastActivityAt = 1_000;
    internal._lastProviderOutputAt = 1_000;
    internal._activeDispatchStartedAt = 1_000;

    // FIX: a turn whose tool is still RUNNING must NOT be cancelled at the short
    // phantom threshold — a legitimate long tool (e.g. a 180s `tcpdump` wait) is
    // silent but real. Recovery is suppressed while the tool is open + recent.
    expect(runtime.recoverSilentActiveTurn({
      reason: 'health-poll-stale-active-turn',
      nowMs: 11_001,
      staleMs: 10_000,
    })).toBe(false);
    expect(runtime.sending).toBe(true);
    expect(runtime.getDiagnosticSnapshot().busyReasons).toContain('open_tool_call');

    // Below the 60-minute tool-aware floor, a genuinely orphaned
    // tool is still protected from recovery.
    expect(runtime.recoverSilentActiveTurn({
      reason: 'health-poll-stale-active-turn',
      nowMs: 1_000 + 59 * 60_000,
      staleMs: 59 * 60_000,
    })).toBe(false);
    expect(runtime.sending).toBe(true);

    // After silence past the 60-minute tool-aware floor, a genuinely orphaned
    // tool is terminalized and queued work drains.
    const longStaleMs = 60 * 60_000;
    const beforeDrainSendCount = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(runtime.recoverSilentActiveTurn({
      reason: 'health-poll-stale-active-turn',
      nowMs: 1_000 + longStaleMs + 1,
      staleMs: longStaleMs,
    })).toBe(true);
    await waitForProviderSendCount(mock.provider, beforeDrainSendCount + 1);

    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'tool.result',
      expect.objectContaining({
        toolCallId: 'tool-silent',
        tool: 'Bash',
        terminalStatus: 'stale',
        terminalReason: 'provider_stale',
      }),
      expect.objectContaining({
        source: 'daemon',
        confidence: 'high',
      }),
    );
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
    const resentPayload = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(resentPayload.userMessage).toBe('queued after silent tool');
    expect(runtime.getDiagnosticSnapshot().busyReasons).not.toContain('open_tool_call');
  });

  it('recoverSilentActiveTurn does not force-settle a silent no-tool turn at the short threshold', async () => {
    runtime.send('no-tool turn', 'cmd-no-tool');
    await waitForProviderSendCount(mock.provider, 1);
    expect(runtime.getDiagnosticSnapshot().activeToolCount).toBe(0);
    const internal = runtime as unknown as {
      _lastActivityAt: number;
      _activeDispatchStartedAt: number;
    };
    internal._lastActivityAt = 1_000;
    internal._activeDispatchStartedAt = 1_000;
    // No tool open is still not proof of a phantom: Codex can legitimately
    // think/generate silently for more than 60s. The health-poll safety net is
    // last-resort only.
    expect(runtime.recoverSilentActiveTurn({ nowMs: 61_001, staleMs: 60_000 })).toBe(false);
    expect(runtime.getStatus()).not.toBe('idle');
  });

  it('locally abandons stale active work when provider cancel never settles', async () => {
    vi.stubEnv('IMCODES_TRANSPORT_STALE_PENDING_CANCEL_FALLBACK_MS', '50');
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireTool('sess-1', {
      id: 'tool-cancel-fallback',
      name: 'Bash',
      status: 'running',
    });
    runtime.send('queued-after-lost-cancel', 'cmd-queued-lost-cancel');
    expect(runtime.pendingCount).toBe(1);

    const internal = runtime as unknown as {
      _lastActivityAt: number;
      _lastProviderOutputAt: number;
    };
    internal._lastActivityAt = 1_000;
    internal._lastProviderOutputAt = 1_000;

    const beforeDrainSendCount = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(runtime.cancelStaleActiveTurnWithPending({
      reason: 'test-stale-active-lost-cancel',
      nowMs: 11_001,
      staleMs: 10_000,
    })).toBe(true);
    expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1');

    await sleep(80);
    await waitForProviderSendCount(mock.provider, beforeDrainSendCount + 1);

    expect(runtime.pendingCount).toBe(0);
    expect(runtime.sending).toBe(true);
    expect(runtime.getDiagnosticSnapshot(11_200).stalePendingRecoveryActive).toBe(false);
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_test_brain',
      'tool.result',
      expect.objectContaining({
        toolCallId: 'tool-cancel-fallback',
        tool: 'Bash',
        terminalStatus: 'cancelled',
        terminalReason: 'user_cancelled',
      }),
      expect.objectContaining({
        source: 'daemon',
        confidence: 'high',
      }),
    );
    const resentPayload = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(resentPayload.userMessage).toBe('queued-after-lost-cancel');
  });

  it('ignores late provider deltas after a turn has already settled', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireDelta('sess-1');
    expect(runtime.getStatus()).toBe('streaming');
    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.getStatus()).toBe('idle');

    mock.fireDelta('sess-1');

    expect(runtime.getStatus()).toBe('idle');
  });

  it('does NOT drop a provider completion that arrives with no active turn — records it and drains queued work', async () => {
    // Regression: the broad `!hasActiveTurnWork()` guard used to `return` here,
    // silently dropping the completion. Because provider callbacks are not
    // dispatch-id scoped, the active-turn flags can be cleared (out-of-band
    // settle / drain) while a real completion is still in flight and a message
    // is still queued — dropping it stalls the queue so the agent stops replying.
    runtime.send('first turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued follow-up', 'cmd-queued');
    expect(runtime.pendingCount).toBe(1);
    const sendCountBefore = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
    const historyLenBefore = runtime.getHistory().length;

    // Simulate the desync: active-turn state cleared while a turn is still
    // resolving and a message remains queued.
    const internal = runtime as unknown as {
      _sending: boolean;
      _activeTurn: unknown;
      _activeDispatchEntries: unknown[];
    };
    internal._sending = false;
    internal._activeTurn = null;
    internal._activeDispatchEntries = [];

    // The real completion now arrives with no active turn. It MUST NOT be
    // dropped: the message is recorded to history AND the queued message drains.
    mock.fireComplete('sess-1', { id: 'msg-real', content: 'real reply' });
    await waitForProviderSendCount(mock.provider, sendCountBefore + 1);

    // The completion was recorded (not dropped). History also grows by the
    // drained user message, so assert presence rather than an exact count.
    expect(runtime.getHistory().some((m) => m.id === 'msg-real')).toBe(true);
    expect(runtime.getHistory().length).toBeGreaterThan(historyLenBefore);
    expect(runtime.pendingCount).toBe(0);
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(sendCountBefore + 1);
    const drained = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(drained.userMessage).toBe('queued follow-up');
  });

  it('ignores a late provider error when no active turn or queued work remains', async () => {
    runtime.send('first turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    mock.fireComplete('sess-1');
    await flushDispatch();
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.pendingCount).toBe(0);
    const sendCountBefore = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;

    mock.fireError('sess-1', { code: 'PROVIDER_ERROR', message: 'late stray error', recoverable: false });
    await flushDispatch();

    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.getDiagnosticSnapshot().lastProviderError).toBeUndefined();
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(sendCountBefore);
  });

  it('drains queued work on recoverable provider error even when active-turn state was cleared', async () => {
    runtime.send('first turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued follow-up', 'cmd-queued');
    expect(runtime.pendingCount).toBe(1);
    const sendCountBefore = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;

    const internal = runtime as unknown as {
      _sending: boolean;
      _activeTurn: unknown;
      _activeDispatchEntries: unknown[];
    };
    internal._sending = false;
    internal._activeTurn = null;
    internal._activeDispatchEntries = [];

    mock.fireError('sess-1', { code: 'PROVIDER_ERROR', message: 'recoverable late error', recoverable: true });
    await waitForProviderSendCount(mock.provider, sendCountBefore + 1);

    expect(runtime.pendingCount).toBe(0);
    expect((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(sendCountBefore + 1);
    const drained = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(drained.userMessage).toBe('queued follow-up');
  });

  it('drains queued work on an unrecoverable provider error too, instead of leaving it stuck behind a turn that will never resume', async () => {
    runtime.send('first turn', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued follow-up', 'cmd-queued');
    expect(runtime.pendingCount).toBe(1);
    const sendCountBefore = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;

    const internal = runtime as unknown as {
      _sending: boolean;
      _activeTurn: unknown;
      _activeDispatchEntries: unknown[];
    };
    internal._sending = false;
    internal._activeTurn = null;
    internal._activeDispatchEntries = [];

    mock.fireError('sess-1', { code: 'PROVIDER_ERROR', message: 'fatal late error', recoverable: false });
    await waitForProviderSendCount(mock.provider, sendCountBefore + 1);

    // The failed turn's own message is not retried (still no `cmd-first`
    // resend), but the queue is session-level: `cmd-queued` must dispatch as
    // a fresh turn instead of waiting forever on a turn that already died.
    expect(runtime.getStatus()).not.toBe('error');
    expect(runtime.pendingCount).toBe(0);
    const drained = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(drained.userMessage).toBe('queued follow-up');
  });

  it('does not cancel a recently active turn with queued work', async () => {
    runtime.send('first', 'cmd-first');
    await waitForProviderSendCount(mock.provider, 1);
    runtime.send('queued-while-live', 'cmd-queued-live');
    const lastActivityAt = runtime.lastActivityAt;

    expect(runtime.cancelStaleActiveTurnWithPending({
      reason: 'test-live-active',
      nowMs: lastActivityAt + 9_999,
      staleMs: 10_000,
    })).toBe(false);
    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expect(runtime.pendingCount).toBe(1);
  });

  it('truncates user-authored description and systemPrompt to USER_SESSION_TEXT_MAX_CHARS', async () => {
    // Defense in depth: a user paste larger than the 300-char cap (from
    // shared/user-session-text-caps.ts) must not bloat every subsequent
    // turn's system prompt. Tests both `setDescription` / `setSystemPrompt`
    // (live edit) and `initialize()` (cold start).
    const oversized = 'X'.repeat(2000);
    runtime.setDescription(oversized);
    runtime.setSystemPrompt(oversized);
    runtime.send('hi after oversize set', 'cap-after-set');
    await waitForProviderSendCount(mock.provider, 1);
    const sentAfter = mock.provider.send.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    const systemText = String(sentAfter.systemText ?? '');
    // The description+systemPrompt contributions both should be exactly 300
    // 'X's, not 2000. Since they're joined by `\n\n`, the total 'X' chars in
    // systemText should be 600.
    const xCount = (systemText.match(/X/g) ?? []).length;
    expect(xCount).toBe(600);
    expect(systemText).not.toMatch(/X{301}/);

    // Same enforcement when the values come from initialize() config.
    const freshProvider = makeMockProvider();
    const fresh = new TransportSessionRuntime(freshProvider.provider, 'deck_cap_brain');
    await fresh.initialize({ ...defaultConfig, description: oversized, systemPrompt: oversized });
    fresh.send('hi after init', 'cap-after-init');
    await waitForProviderSendCount(freshProvider.provider, 1);
    const sentInit = freshProvider.provider.send.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    const initSystemText = String(sentInit.systemText ?? '');
    const initXCount = (initSystemText.match(/X/g) ?? []).length;
    expect(initXCount).toBe(600);
    expect(initSystemText).not.toMatch(/X{301}/);
  });

  it('injects IM.codes identity block intact alongside oversize user-authored text', async () => {
    // p2p audit 37bfbb85-430 N-A regression: before this fix, the
    // IM.codes identity prompt (~350 chars) was merged into `systemPrompt`
    // by session-manager and then silently truncated by
    // `clampUserSessionText(300)`. After the fix, identity is injected
    // at the assembly layer peer-level with `MCP_MEMORY_SEARCH_SYSTEM_GUIDANCE`
    // and lives OUTSIDE the user-authored 300-char cap. It must survive
    // intact even when the user pastes 2000 chars into description AND
    // systemPrompt simultaneously.
    //
    // The Generated Image Reporting prompt used to ride alongside the
    // identity block at the assembly layer, but now lives in Codex SDK's
    // `appendImcodesBaseInstructions` — Codex-only, once per thread.
    // It must NOT appear in the per-turn payload here.
    // Use a private-use marker that cannot occur in daemon-authored guidance.
    // Counting a common ASCII letter made this regression depend on unrelated
    // system-prompt wording (for example, "PRIORITY" contains "Y").
    const authoredMarker = '\uE000';
    const oversized = authoredMarker.repeat(2000);
    const freshProvider = makeMockProvider();
    const fresh = new TransportSessionRuntime(freshProvider.provider, 'deck_identity_brain');
    await fresh.initialize({
      ...defaultConfig,
      sessionKey: 'deck_identity_brain',
      sessionName: 'deck_identity_brain',
      label: 'Identity Brain',
      description: oversized,
      systemPrompt: oversized,
    });
    fresh.send('hello identity', 'identity-1');
    await waitForProviderSendCount(freshProvider.provider, 1);
    const sent = freshProvider.provider.send.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    const systemText = String(sent.systemText ?? '');

    // User-authored cap still enforced: both fields contribute exactly 300
    // private-use markers, independent of daemon-authored prompt wording.
    const authoredMarkerCount = systemText.split(authoredMarker).length - 1;
    expect(authoredMarkerCount).toBe(600);
    expect(systemText).not.toContain(authoredMarker.repeat(301));

    // Identity block present in full, including the exact session name
    // and the display label. None of these strings exist in the user
    // text (private-use markers only), so any match must come from the daemon-injected
    // block — proving it survived the user cap.
    expect(systemText).toMatch(/IM\.codes session identity:/);
    expect(systemText).toMatch(/Exact session name: deck_identity_brain/);
    expect(systemText).toMatch(/Display label: Identity Brain/);
    expect(systemText).toMatch(/imcodes send/);
    expect(systemText).toContain('"contractId":"file_output_v1"');
    expect(systemText).toContain('[display name](/absolute/full/path)');

    // Generated Image Reporting must NOT be in the per-turn assembly
    // payload — it now lives in Codex SDK baseInstructions tail.
    expect(systemText).not.toMatch(/Generated images:/);
    expect(systemText).not.toMatch(/Generated Image Reporting:/);
  });

  it('uses exact session name when no label is provided to setSessionIdentity', async () => {
    // When the user has not labeled the session, the daemon block must
    // still render a valid identity header — falling back to the exact
    // session name as the display label so the model never sees an empty
    // identity field.
    const freshProvider = makeMockProvider();
    const fresh = new TransportSessionRuntime(freshProvider.provider, 'deck_unlabeled_brain');
    await fresh.initialize({
      ...defaultConfig,
      sessionKey: 'deck_unlabeled_brain',
      sessionName: 'deck_unlabeled_brain',
    });
    fresh.send('hello', 'unlabeled-1');
    await flushDispatch();
    const sent = freshProvider.provider.send.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    const systemText = String(sent.systemText ?? '');
    expect(systemText).toMatch(/Exact session name: deck_unlabeled_brain/);
    expect(systemText).toMatch(/Display label: deck_unlabeled_brain/);
  });

  // ── Alias quick-insert (A′) providerText split ────────────────────────────
  // Contract: `send(..., { providerText })` delivers `providerText` to the
  // provider (and runtime history) while the ORIGINAL `message` remains the
  // timeline copy (onDrain entry.text / pendingEntries.text). Must hold for the
  // direct-send path, the busy→queued→drain path, AND the SQLite-rehydrated path.
  describe('alias expansion (A′) — providerText routing', () => {
    const ORIGINAL = 'deploy ;;(prod-host) now';
    const EXPANDED =
      'The ;;(name) markers below expand to values.\n;;(prod-host): prod.example.com\n\ndeploy ;;(prod-host) now';

    it('direct send: provider + history get providerText; timeline copy stays the marker text', async () => {
      const onDrainEntries: PendingTransportMessage[][] = [];
      runtime.onDrain = (entries) => { onDrainEntries.push(entries); };
      expect(runtime.send(ORIGINAL, 'alias-direct-1', undefined, undefined, { providerText: EXPANDED })).toBe('sent');
      // Poll for the async provider send (robust to CI load) instead of a fixed
      // flushDispatch, which under-waited on slower runners and flaked.
      await waitForProviderSendCount(mock.provider, 1);
      // Provider receives the expanded agent-bound copy.
      expect(mock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        userMessage: EXPANDED,
        assembledMessage: expect.stringContaining(EXPANDED),
      }));
      // The marker text must NEVER be what the provider ran.
      const sent = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
      expect(String(sent.userMessage)).not.toBe(ORIGINAL);
      // Runtime history (replayed to the provider on later turns) carries the expanded copy.
      expect(runtime.getHistory().some((m) => m.role === 'user' && m.content === EXPANDED)).toBe(true);
      expect(runtime.getHistory().some((m) => m.role === 'user' && m.content === ORIGINAL)).toBe(false);
    });

    it('busy → queued → drain: onDrain timeline entry keeps the marker text, provider still gets the expanded text', async () => {
      runtime.send('first turn');
      await waitForProviderSendCount(mock.provider, 1);

      const onDrainEntries: PendingTransportMessage[][] = [];
      runtime.onDrain = (entries) => { onDrainEntries.push(entries); };
      expect(runtime.send(ORIGINAL, 'alias-queued-1', undefined, undefined, { providerText: EXPANDED })).toBe('queued');
      // RV-B: the PUBLIC queue projection (diagnostics / status / UI) keeps the
      // ORIGINAL marker text and must NOT expose the expanded `providerText`.
      expect(runtime.pendingEntries).toEqual([{ clientMessageId: 'alias-queued-1', text: ORIGINAL }]);
      expect(runtime.pendingEntries[0]).not.toHaveProperty('providerText');
      // The internal resend view still carries full material (preservation only).
      expect(runtime.pendingEntriesForResend).toEqual([
        { clientMessageId: 'alias-queued-1', text: ORIGINAL, providerText: EXPANDED },
      ]);

      // Free the active turn so the queued entry drains.
      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);

      // The deferred timeline emit (onDrain) uses the ORIGINAL marker text …
      const drained = onDrainEntries.flat().find((e) => e.clientMessageId === 'alias-queued-1');
      expect(drained?.text).toBe(ORIGINAL);
      // … while the provider got the expanded agent-bound copy.
      expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({
        userMessage: EXPANDED,
      }));
    });

    it('queued entry carries its audit anchor to onDrain, so the deferred timeline emit can anchor it', async () => {
      const AUDIT = { names: ['host'], resolvedHash: 'a'.repeat(64) };
      runtime.send('first turn');
      await waitForProviderSendCount(mock.provider, 1);

      const onDrainEntries: PendingTransportMessage[][] = [];
      runtime.onDrain = (entries) => { onDrainEntries.push(entries); };
      expect(runtime.send(ORIGINAL, 'alias-audit-1', undefined, undefined, {
        providerText: EXPANDED,
        aliasAudit: AUDIT,
      })).toBe('queued');

      // Unlike providerText, the anchor SURVIVES the public projection: it holds
      // only names + a hash, and onDrain is the consumer that needs it.
      expect(runtime.pendingEntries[0]).not.toHaveProperty('providerText');
      expect(runtime.pendingEntries[0].aliasAudit).toEqual(AUDIT);

      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);

      const drained = onDrainEntries.flat().find((e) => e.clientMessageId === 'alias-audit-1');
      expect(drained?.aliasAudit).toEqual(AUDIT);
    });

    it('the audit anchor survives a daemon restart with the queued entry', async () => {
      const AUDIT = { names: ['host'], resolvedHash: 'b'.repeat(64) };
      runtime.send('first turn');
      await waitForProviderSendCount(mock.provider, 1);
      expect(runtime.send(ORIGINAL, 'alias-audit-restart', undefined, undefined, {
        providerText: EXPANDED,
        aliasAudit: AUDIT,
      })).toBe('queued');

      const restartMock = makeMockProvider();
      const restarted = new TransportSessionRuntime(restartMock.provider, 'deck_test_brain');
      await restarted.initialize(defaultConfig);

      expect(restarted.rehydratePendingFromStore()).toBe(1);

      const rehydrated = restarted.pendingEntriesForResend.find((e) => e.clientMessageId === 'alias-audit-restart');
      expect(rehydrated?.aliasAudit).toEqual(AUDIT);
      // Still delivered privately, never on the public projection.
      expect(rehydrated?.providerText).toBe(EXPANDED);
    });

    it('a queued daemon message carries its origin to onDrain and across a restart', async () => {
      runtime.send('first turn');
      await waitForProviderSendCount(mock.provider, 1);
      const onDrainEntries: PendingTransportMessage[][] = [];
      runtime.onDrain = (entries) => { onDrainEntries.push(entries); };
      expect(runtime.send('Auto Deliver: implement task 2', 'origin-queued-1', undefined, undefined, {
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      })).toBe('queued');
      expect(runtime.send('human follow-up', 'origin-queued-human')).toBe('queued');
      // The origin is not secret: it survives the public projection onDrain reads.
      expect(runtime.pendingEntries.find((e) => e.clientMessageId === 'origin-queued-1')?.messageOrigin)
        .toBe(CHAT_MESSAGE_ORIGINS.SYSTEM);

      const restartMock = makeMockProvider();
      const restarted = new TransportSessionRuntime(restartMock.provider, 'deck_test_brain');
      await restarted.initialize(defaultConfig);
      expect(restarted.rehydratePendingFromStore()).toBe(2);
      expect(restarted.pendingEntriesForResend.find((e) => e.clientMessageId === 'origin-queued-1')?.messageOrigin)
        .toBe(CHAT_MESSAGE_ORIGINS.SYSTEM);
      expect(restarted.pendingEntriesForResend.find((e) => e.clientMessageId === 'origin-queued-human')?.messageOrigin)
        .toBeUndefined();

      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);
      const drained = onDrainEntries.flat();
      expect(drained.find((e) => e.clientMessageId === 'origin-queued-1')?.messageOrigin).toBe(CHAT_MESSAGE_ORIGINS.SYSTEM);
      expect(drained.find((e) => e.clientMessageId === 'origin-queued-human')?.messageOrigin).toBeUndefined();
    });

    it('editing a queued message drops the anchor along with the stale expansion', async () => {
      const AUDIT = { names: ['host'], resolvedHash: 'c'.repeat(64) };
      runtime.send('first turn');
      await waitForProviderSendCount(mock.provider, 1);
      expect(runtime.send(ORIGINAL, 'alias-audit-edit', undefined, undefined, {
        providerText: EXPANDED,
        aliasAudit: AUDIT,
      })).toBe('queued');

      runtime.editPendingMessage('alias-audit-edit', 'totally different text');

      // The anchor attested to the OLD aliases; keeping it would claim a
      // delivery that no longer happens.
      const edited = runtime.pendingEntriesForResend.find((e) => e.clientMessageId === 'alias-audit-edit');
      expect(edited?.text).toBe('totally different text');
      expect(edited?.providerText).toBeUndefined();
      expect(edited?.aliasAudit).toBeUndefined();
    });

    it('SQLite rehydrate after restart: providerText survives; provider gets expanded, timeline entry stays the marker', async () => {
      runtime.send('first turn');
      await waitForProviderSendCount(mock.provider, 1);
      expect(runtime.send(ORIGINAL, 'alias-rehydrate-1', undefined, undefined, { providerText: EXPANDED })).toBe('queued');

      // Simulate a daemon restart: fresh runtime, same session, SQLite authority intact.
      const restartMock = makeMockProvider();
      const restarted = new TransportSessionRuntime(restartMock.provider, 'deck_test_brain');
      await restarted.initialize(defaultConfig);
      const onDrainEntries: PendingTransportMessage[][] = [];
      restarted.onDrain = (entries) => { onDrainEntries.push(entries); };

      expect(restarted.rehydratePendingFromStore()).toBe(1);
      // RV-B: the rehydrated entry still delivers the expanded copy to the
      // provider (asserted below), but the PUBLIC projection hides `providerText`.
      expect(restarted.pendingEntries).toEqual([
        { clientMessageId: 'alias-rehydrate-1', text: ORIGINAL },
      ]);
      expect(restarted.pendingEntries[0]).not.toHaveProperty('providerText');
      // Full material survives internally for delivery / resend preservation.
      expect(restarted.pendingEntriesForResend).toEqual([
        { clientMessageId: 'alias-rehydrate-1', text: ORIGINAL, providerText: EXPANDED },
      ]);

      expect(restarted.drainPendingIfIdle('test')).toBe(true);
      await waitForProviderSendCount(restartMock.provider, 1);
      expect(restartMock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        userMessage: EXPANDED,
      }));
      const drained = onDrainEntries.flat().find((e) => e.clientMessageId === 'alias-rehydrate-1');
      expect(drained?.text).toBe(ORIGINAL);
    });

    it('no providerText (common no-alias path) is byte-identical: provider runs the message text itself', async () => {
      expect(runtime.send('plain message, no markers', 'noalias-1')).toBe('sent');
      // Poll for the async provider send (robust to CI load) instead of a fixed
      // flushDispatch, which under-waited on slower runners and flaked.
      await waitForProviderSendCount(mock.provider, 1);
      expect(mock.provider.send).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        userMessage: 'plain message, no markers',
      }));
      // No stray providerText is attached to the queue entry projection.
      expect(runtime.getHistory().some((m) => m.role === 'user' && m.content === 'plain message, no markers')).toBe(true);
    });

    it('editing a queued entry drops any stale providerText (edited text is delivered verbatim)', async () => {
      runtime.send('first turn');
      await waitForProviderSendCount(mock.provider, 1);
      runtime.send(ORIGINAL, 'alias-edit-1', undefined, undefined, { providerText: EXPANDED });
      // Public projection hides providerText; internal resend view still has it.
      expect(runtime.pendingEntries[0]).toEqual({ clientMessageId: 'alias-edit-1', text: ORIGINAL });
      expect(runtime.pendingEntriesForResend[0]).toEqual({ clientMessageId: 'alias-edit-1', text: ORIGINAL, providerText: EXPANDED });

      expect(runtime.editPendingMessage('alias-edit-1', 'edited plain text')).toBe(true);
      // providerText cleared → the edited text is now both timeline and provider copy,
      // in the public projection AND the internal resend view (no stale secret).
      expect(runtime.pendingEntries[0]).toEqual({ clientMessageId: 'alias-edit-1', text: 'edited plain text' });
      expect(runtime.pendingEntriesForResend[0]).toEqual({ clientMessageId: 'alias-edit-1', text: 'edited plain text' });

      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);
      expect(mock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({
        userMessage: 'edited plain text',
      }));
    });
  });

  describe('provider-output silence and unacknowledged active appends', () => {
    it('does not reset provider-output silence on active-turn user appends, tracks unacked appends, and clears them only on real provider output', async () => {
      const nativeMock = makeMockProvider();
      nativeMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      nativeMock.provider.notifyActiveDelegation = vi.fn(async () => AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      const activeRuntime = new TransportSessionRuntime(nativeMock.provider, 'deck_test_brain');
      await activeRuntime.initialize(defaultConfig);

      try {
        expect(activeRuntime.send('initial prompt', 'turn-1')).toBe('sent');
        await waitForProviderSendCount(nativeMock.provider, 1);
        await flushDispatch();

        // First output arrives and establishes lastProviderOutputAt.
        nativeMock.fireDelta('sess-1');
        const outputAt = activeRuntime.getDiagnosticSnapshot().lastProviderOutputAt;
        expect(outputAt).toBeGreaterThan(0);

        // Advance past output, then submit an active-turn steering append + status/usage updates.
        const appendTime = outputAt + 60_000;
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(appendTime);
        expect(activeRuntime.send('steer follow-up', 'steer-1', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        for (let attempt = 0; attempt < 50 && activeRuntime.getDiagnosticSnapshot(appendTime).unacknowledgedActiveAppendCount !== 1; attempt++) {
          await flushDispatch();
        }
        expect(nativeMock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1);

        nativeMock.fireStatus('sess-1', { status: 'thinking', label: 'Thinking...' });
        nativeMock.fireUsage('sess-1', { contextTokens: 1234 });

        const snapAfterAppend = activeRuntime.getDiagnosticSnapshot(appendTime);
        expect(snapAfterAppend.lastActivityAgeMs).toBe(0);
        expect(snapAfterAppend.lastProviderOutputAt).toBe(outputAt);
        expect(snapAfterAppend.providerOutputSilenceMs).toBe(60_000);
        expect(snapAfterAppend.unacknowledgedActiveAppendCount).toBe(1);
        expect(snapAfterAppend.oldestUnacknowledgedActiveAppendAt).toBe(appendTime);
        // recoverSilentActiveTurn also measures provider-output silence, not lastActivityAt reset by appends/status.
        expect(activeRuntime.recoverSilentActiveTurn({ nowMs: appendTime + 60_000, staleMs: 10_000 })).toBe(false);

        // Replaying unacknowledged appends preserves clientMessageId & timelineCommitted and cancels via STALE_WATCHDOG.
        const replayed = activeRuntime.requeueUnacknowledgedActiveAppendsFront();
        expect(replayed.map((entry) => ({
          id: entry.clientMessageId,
          text: entry.text,
          timelineCommitted: entry.timelineCommitted,
          historyCommitted: entry.historyCommitted,
        }))).toEqual([{
          id: 'steer-1',
          text: 'steer follow-up',
          timelineCommitted: true,
          historyCommitted: true,
        }]);
        expect(activeRuntime.getDiagnosticSnapshot(appendTime).unacknowledgedActiveAppendCount).toBe(0);

        const drainedTimelineEntries: PendingTransportMessage[] = [];
        const drainedMetaIds: string[] = [];
        activeRuntime.onDrain = (entries, _merged, _count, meta) => {
          drainedTimelineEntries.push(...entries);
          for (const item of meta.entries) drainedMetaIds.push(item.clientMessageId);
        };

        await activeRuntime.cancel({ origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG });
        expect(nativeMock.provider.cancel).toHaveBeenCalledWith('sess-1', {
          origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
        });
        await waitForProviderSendCount(nativeMock.provider, 2);
        expect(nativeMock.provider.send).toHaveBeenLastCalledWith('sess-1', expect.objectContaining({
          userMessage: 'steer follow-up',
        }));
        expect(drainedTimelineEntries).toEqual([]);
        expect(drainedMetaIds).toContain('steer-1');

        // Once real provider output arrives on the recovered turn, unacknowledged active appends clear cleanly.
        const append2Time = appendTime + 5_000;
        nowSpy.mockReturnValue(append2Time);
        await flushDispatch();
        expect(activeRuntime.send('steer-2', 'steer-2-id', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        for (let attempt = 0; attempt < 50 && activeRuntime.getDiagnosticSnapshot(append2Time).unacknowledgedActiveAppendCount !== 1; attempt++) {
          await flushDispatch();
        }
        expect(nativeMock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(2);
        expect(activeRuntime.getDiagnosticSnapshot(append2Time).unacknowledgedActiveAppendCount).toBe(1);

        nowSpy.mockReturnValue(append2Time + 1_000);
        nativeMock.fireDelta('sess-1');
        const afterDelta = activeRuntime.getDiagnosticSnapshot(append2Time + 1_000);
        expect(afterDelta.unacknowledgedActiveAppendCount).toBe(0);
        expect(afterDelta.oldestUnacknowledgedActiveAppendAt).toBeNull();
        expect(afterDelta.providerOutputSilenceMs).toBe(0);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it('anchors providerOutputSilenceMs to the new turn dispatch start after an idle gap', async () => {
      const t0 = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);
      try {
        expect(runtime.send('turn 1', 'idle-gap-1')).toBe('sent');
        await waitForProviderSendCount(mock.provider, 1);
        mock.fireComplete('sess-1');
        await flushDispatch();

        // Idle for 1 hour, then start Turn 2 with zero provider output yet.
        const t1 = t0 + 60 * 60_000;
        nowSpy.mockReturnValue(t1);
        expect(runtime.send('turn 2', 'idle-gap-2')).toBe('sent');
        await waitForProviderSendCount(mock.provider, 2);

        expect(runtime.getDiagnosticSnapshot(t1 + 5_000).providerOutputSilenceMs).toBe(5_000);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('does not track an active-turn append as unacknowledged if provider output arrives synchronously during notifyActiveDelegation', async () => {
      const t0 = 1_700_050_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);
      const nativeMock = makeMockProvider();
      nativeMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      nativeMock.provider.notifyActiveDelegation = vi.fn(async () => {
        // Provider synchronously emits output in the same ms before notifyActiveDelegation resolves.
        nativeMock.fireDelta('sess-1');
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      });
      const activeRuntime = new TransportSessionRuntime(nativeMock.provider, 'deck_test_brain');
      await activeRuntime.initialize(defaultConfig);

      try {
        expect(activeRuntime.send('initial turn', 'sync-init')).toBe('sent');
        await waitForProviderSendCount(nativeMock.provider, 1);
        await flushDispatch();

        expect(activeRuntime.send('steer with sync output', 'sync-steer-1', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        for (let attempt = 0; attempt < 50 && (nativeMock.provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.length < 1; attempt++) {
          await flushDispatch();
        }
        expect(nativeMock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1);
        await flushDispatch();

        const snap = activeRuntime.getDiagnosticSnapshot(t0 + 95_000);
        expect(snap.unacknowledgedActiveAppendCount).toBe(0);
        expect(snap.oldestUnacknowledgedActiveAppendAt).toBeNull();
        expect(activeRuntime.requeueUnacknowledgedActiveAppendsFront()).toEqual([]);
      } finally {
        nowSpy.mockRestore();
        await activeRuntime.kill().catch(() => {});
      }
    });
    it('recoverSilentActiveTurn settles past silent threshold even after an active-turn append and status ping', async () => {
      const t0 = 1_700_060_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);
      const nativeMock = makeMockProvider();
      nativeMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      nativeMock.provider.notifyActiveDelegation = vi.fn(async () => AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      const activeRuntime = new TransportSessionRuntime(nativeMock.provider, 'deck_test_brain');
      await activeRuntime.initialize(defaultConfig);

      try {
        expect(activeRuntime.send('turn 1', 'silent-append-1')).toBe('sent');
        await waitForProviderSendCount(nativeMock.provider, 1);
        await flushDispatch();
        nativeMock.fireDelta('sess-1');

        nowSpy.mockReturnValue(t0 + 11 * 60_000);
        expect(activeRuntime.send('append at 11m', 'silent-append-2', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        for (let attempt = 0; attempt < 50 && activeRuntime.getDiagnosticSnapshot(t0 + 11 * 60_000).unacknowledgedActiveAppendCount !== 1; attempt++) {
          await flushDispatch();
        }
        nativeMock.fireStatus('sess-1', { status: 'thinking', label: 'Thinking...' });

        // At 12m01s from t0 (only 1m01s after append/status), recoverSilentActiveTurn still triggers.
        expect(activeRuntime.recoverSilentActiveTurn({ nowMs: t0 + 12 * 60_000 + 1, staleMs: 10_000 })).toBe(true);
      } finally {
        nowSpy.mockRestore();
        await activeRuntime.kill().catch(() => {});
      }
    });

    it('cancels provider with STALE_WATCHDOG on TRANSPORT_TURN_TIMEOUT after send starts and drains pending queue', async () => {
      runtime.send('first-seed', 'cmd-seed');
      await waitForProviderSendCount(mock.provider, 1);
      await flushDispatch();
      expect(runtime.send('timed-out-turn', 'cmd-timed-out-turn')).toBe('queued');

      let rejectTimedOutSend!: (err: unknown) => void;
      (mock.provider.send as ReturnType<typeof vi.fn>).mockImplementationOnce(
        () => new Promise<void>((_resolve, reject) => {
          rejectTimedOutSend = reject;
        }),
      );

      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);
      expect(runtime.send('queued-after-timeout', 'cmd-queued-after-timeout')).toBe('queued');

      rejectTimedOutSend(Object.assign(new Error('Provider send timed out after 50ms'), {
        code: 'TRANSPORT_TURN_TIMEOUT',
        recoverable: false,
      }));

      await vi.waitFor(() => {
        expect(mock.provider.cancel).toHaveBeenCalledWith('sess-1', {
          origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
          reason: 'transport_turn_timeout',
        });
      }, { timeout: 5000 });
      await waitForProviderSendCount(mock.provider, 3);
      expect((mock.provider.send.mock.calls[2]?.[1] as { assembledMessage?: string })?.assembledMessage).toBe('queued-after-timeout');
    });

    it('short-circuits recall and memoryInjectionEnabled when daemon memory is disabled and recovers when re-enabled', async () => {
      const switchDir = await mkdtemp(join(tmpdir(), 'imcodes-mem-switch-'));
      const switchPath = join(switchDir, 'memory-daemon-switch.json');
      vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', switchPath);

      const localMock = makeMockProvider();
      const localRuntime = new TransportSessionRuntime(localMock.provider, 'deck_memory_switch_brain');
      try {
        setMemoryDaemonEnabled(false);
        searchLocalMemorySemanticMock.mockResolvedValue(makeSearchResult([
          makeSearchItem({ summary: 'Should be skipped while memory daemon is off', relevanceScore: 0.95 }),
        ]));
        collectRecentSummarySyncCandidatesMock.mockResolvedValue([
          makeSummarySyncCandidate('sum-off', 'Recent summary that must not run while memory is off'),
        ]);

        localRuntime.setContextBootstrapResolver(async () => ({
          namespace: { scope: 'personal', projectId: 'repo-1' },
          diagnostics: ['daemon-memory:disabled'],
        }));
        await localRuntime.initialize({ ...defaultConfig, sessionKey: 'deck_memory_switch_brain' });

        memoryInjectionEnabledMock.mockClear();
        searchLocalMemorySemanticMock.mockClear();
        collectRecentSummarySyncCandidatesMock.mockClear();

        expect(localRuntime.send('Please investigate the timeout in recall path', 'turn-mem-off')).toBe('sent');
        await waitForProviderSendCount(localMock.provider, 1);
        expect(memoryInjectionEnabledMock).not.toHaveBeenCalled();
        expect(searchLocalMemorySemanticMock).not.toHaveBeenCalled();
        expect(collectRecentSummarySyncCandidatesMock).not.toHaveBeenCalled();
        expect(localMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.not.objectContaining({
          memoryRecall: expect.anything(),
        }));

        localMock.fireComplete('sess-1');
        await flushDispatch();

        // Direct internal recall invocation also short-circuits cleanly without invoking RPCs.
        const directRecall = await (
          localRuntime as unknown as {
            buildTransportMessageRecallResult: (
              message: string,
              authoritySource: 'processed_local',
            ) => Promise<{ artifact: unknown }>;
          }
        ).buildTransportMessageRecallResult('Direct recall call while disabled', 'processed_local');
        expect(directRecall).toEqual({ artifact: null });
        expect(memoryInjectionEnabledMock).not.toHaveBeenCalled();
        expect(searchLocalMemorySemanticMock).not.toHaveBeenCalled();
        expect(collectRecentSummarySyncCandidatesMock).not.toHaveBeenCalled();

        // Flip switch back to enabled -> next turn immediately restores recall without restart.
        setMemoryDaemonEnabled(true);
        expect(localRuntime.send('Now recall memory after re-enabling daemon switch', 'turn-mem-on')).toBe('sent');
        await waitForProviderSendCount(localMock.provider, 2);
        expect(memoryInjectionEnabledMock).toHaveBeenCalled();
        expect(searchLocalMemorySemanticMock).toHaveBeenCalled();
        expect(collectRecentSummarySyncCandidatesMock).toHaveBeenCalled();
        expect(localMock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.objectContaining({
          memoryRecall: expect.objectContaining({
            injectedText: expect.stringContaining('Should be skipped while memory daemon is off'),
          }),
        }));
      } finally {
        vi.unstubAllEnvs();
        await localRuntime.kill().catch(() => {});
        await rm(switchDir, { recursive: true, force: true });
      }
    });

    it('preserves session/provider/machine-bound Managed Skills on dispatch when memory is disabled, and isolates unauthorized sessions', async () => {
      const tempRoot = await mkdtemp(join(tmpdir(), 'imcodes-bound-skill-'));
      const homeDir = join(tempRoot, 'home');
      const sourceDir = join(tempRoot, 'skill-src');
      const switchPath = join(tempRoot, 'memory-daemon-switch.json');
      vi.stubEnv('HOME', homeDir);
      vi.stubEnv('IMCODES_HOME', join(homeDir, '.imcodes'));
      vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', switchPath);
      vi.stubEnv(memoryFeatureFlagEnvKey(MEMORY_FEATURE_FLAGS_BY_NAME.skills), '1');

      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(sourceDir, 'SKILL.md'), [
        '---',
        'name: session-bound-skill',
        'description: Bound only to authorized session/provider/server.',
        'compatibility: IM.codes',
        '---',
        'Restricted instructions.',
        '',
      ].join('\n'));
      const inventory = inventoryAgentSkillPackage(sourceDir);
      const scan = scanAgentSkillPackage(inventory);
      publishManagedSkillVersion({
        registryId: 'skill-session-bound',
        versionId: inventory.treeDigest,
        quarantinePath: sourceDir,
        source: 'runtime-bound-test@immutable',
        scannerDigest: scan.scannerDigest,
        auditDigest: 'audit-pass',
        auditPolicyVersion: 'test-v1',
        bindings: authorizedManagedBindings({
          ownerId: 'owner-1',
          serverId: 'srv-1',
          capabilityId: 'skill-session-bound',
          versionId: inventory.treeDigest,
          artifactDigest: inventory.treeDigest,
          auditDigest: 'audit-pass',
          bindings: [{
            scope: 'session',
            ownerId: 'owner-1',
            sessionId: 'deck_skill_auth',
            providers: ['mock'],
            machines: ['srv-1'],
          }],
        }),
      }, homeDir);

      const authMock = makeMockProvider('mock');
      const unauthMock = makeMockProvider('mock');
      const authRuntime = new TransportSessionRuntime(authMock.provider, 'deck_skill_auth');
      const unauthRuntime = new TransportSessionRuntime(unauthMock.provider, 'deck_skill_other');
      try {
        setMemoryDaemonEnabled(false);
        const ns = { scope: 'personal' as const, projectId: 'repo-1', userId: 'owner-1' };

        authRuntime.setContextBootstrapResolver(() => resolveTransportContextBootstrap({
          projectDir: tempRoot,
          sessionId: 'deck_skill_auth',
          providerId: 'mock',
          serverId: 'srv-1',
          trustedOwnerId: 'owner-1',
          transportConfig: { sharedContextNamespace: ns },
        }));
        unauthRuntime.setContextBootstrapResolver(() => resolveTransportContextBootstrap({
          projectDir: tempRoot,
          sessionId: 'deck_skill_other',
          providerId: 'mock',
          serverId: 'srv-1',
          trustedOwnerId: 'owner-1',
          transportConfig: { sharedContextNamespace: ns },
        }));

        await authRuntime.initialize({
          ...defaultConfig,
          sessionKey: 'deck_skill_auth',
          sessionName: 'deck_skill_auth',
          serverId: 'srv-1',
          providerId: 'mock',
          trustedOwnerId: 'owner-1',
        });
        await unauthRuntime.initialize({
          ...defaultConfig,
          sessionKey: 'deck_skill_other',
          sessionName: 'deck_skill_other',
          serverId: 'srv-1',
          providerId: 'mock',
          trustedOwnerId: 'owner-1',
        });

        // Also test the fallback rebuild path when bootstrap happened before disable, so runtime must drop memories and rebuild skills with exact identity.
        const fallbackAuthMock = makeMockProvider('mock');
        const fallbackAuthRuntime = new TransportSessionRuntime(fallbackAuthMock.provider, 'deck_skill_auth');
        try {
          await fallbackAuthRuntime.initialize({
            ...defaultConfig,
            sessionKey: 'deck_skill_auth',
            sessionName: 'deck_skill_auth',
            serverId: 'srv-1',
            providerId: 'mock',
            trustedOwnerId: 'owner-1',
            contextNamespace: ns,
          });
          // Simulate non-skills historical memory existing on _startupMemory before dispatch while memory is off.
          (fallbackAuthRuntime as unknown as { _startupMemory: unknown })._startupMemory = {
            reason: 'startup',
            items: [{ id: 'proj-mem-1', type: 'processed', projectId: 'repo-1', summary: 'Must drop historical memory when off' }],
            injectedText: 'Must drop historical memory when off',
          };
          expect(fallbackAuthRuntime.send('Run with fallback skills rebuild', 'turn-fallback-skill')).toBe('sent');
          await waitForProviderSendCount(fallbackAuthMock.provider, 1);
          expect(fallbackAuthMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.objectContaining({
            startupMemory: expect.objectContaining({
              managedSkillsOnly: true,
              injectedText: expect.stringContaining('capability-id: skill-session-bound'),
            }),
          }));
          expect((fallbackAuthMock.provider.send.mock.calls[0]?.[1] as { messagePreamble?: string })?.messagePreamble)
            .not.toContain('Must drop historical memory when off');
        } finally {
          await fallbackAuthRuntime.kill().catch(() => {});
        }

        expect(authRuntime.send('Turn with bound managed skill', 'turn-auth-skill')).toBe('sent');
        await waitForProviderSendCount(authMock.provider, 1);
        expect(authMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.objectContaining({
          startupMemory: expect.objectContaining({
            managedSkillsOnly: true,
            injectedText: expect.stringContaining('capability-id: skill-session-bound'),
          }),
        }));

        expect(unauthRuntime.send('Turn for unauthorized session', 'turn-unauth-skill')).toBe('sent');
        await waitForProviderSendCount(unauthMock.provider, 1);
        expect(unauthMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.not.objectContaining({
          startupMemory: expect.anything(),
        }));
      } finally {
        vi.unstubAllEnvs();
        await authRuntime.kill().catch(() => {});
        await unauthRuntime.kill().catch(() => {});
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it('does not consume regular startupMemoryInjected when delivering skills-only startup while disabled, then delivers regular startup memory once on re-enable', async () => {
      const switchDir = await mkdtemp(join(tmpdir(), 'imcodes-mem-startup-toggle-'));
      const switchPath = join(switchDir, 'memory-daemon-switch.json');
      vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', switchPath);

      const localMock = makeMockProvider('mock');
      const localRuntime = new TransportSessionRuntime(localMock.provider, 'deck_startup_toggle_brain');
      const onInjected = vi.fn();
      localRuntime.onStartupMemoryInjected = onInjected;
      try {
        setMemoryDaemonEnabled(false);
        const skillsOnlyStartup = {
          reason: 'startup' as const,
          runtimeFamily: 'transport' as const,
          authoritySource: 'processed_local' as const,
          sourceKind: 'local_processed' as const,
          injectionSurface: 'message-preamble' as const,
          managedSkillsOnly: true,
          items: [{
            id: 'skill:managed:gen-1',
            type: 'processed' as const,
            projectId: 'repo-1',
            scope: 'personal',
            summary: 'managed skill summary',
          }],
          injectedText: 'managed/test-skill',
        };
        const regularStartup = {
          reason: 'startup' as const,
          runtimeFamily: 'transport' as const,
          authoritySource: 'processed_local' as const,
          sourceKind: 'local_processed' as const,
          injectionSurface: 'message-preamble' as const,
          items: [{
            id: 'proj-startup-1',
            type: 'processed' as const,
            projectId: 'repo-1',
            scope: 'personal',
            projectionClass: 'durable_memory_candidate' as const,
            summary: 'Regular durable startup memory',
          }],
          injectedText: 'Regular durable startup memory',
        };

        localRuntime.setContextBootstrapResolver(async () => ({
          namespace: { scope: 'personal', projectId: 'repo-1' },
          diagnostics: ['namespace:explicit'],
          localProcessedFreshness: 'fresh',
          startupMemory: process.env.IMCODES_MEMORY_DAEMON_SWITCH_PATH &&
            JSON.parse(readFileSync(switchPath, 'utf8')).enabled === false
            ? skillsOnlyStartup
            : regularStartup,
        }));
        await localRuntime.initialize({ ...defaultConfig, sessionKey: 'deck_startup_toggle_brain' });

        // 1. Memory OFF Turn 1 -> sends skills-only startup, does NOT consume regular startupMemoryInjected.
        expect(localRuntime.send('Turn 1 while disabled', 't1-off')).toBe('sent');
        await waitForProviderSendCount(localMock.provider, 1);
        expect(localMock.provider.send).toHaveBeenNthCalledWith(1, 'sess-1', expect.objectContaining({
          startupMemory: expect.objectContaining({ injectedText: 'managed/test-skill', managedSkillsOnly: true }),
        }));
        expect(onInjected).not.toHaveBeenCalled();

        localMock.fireComplete('sess-1');
        await flushDispatch();

        // 2. Memory OFF Turn 2 -> skills-only is NOT duplicated; onInjected still not called.
        expect(localRuntime.send('Turn 2 still disabled', 't2-off')).toBe('sent');
        await waitForProviderSendCount(localMock.provider, 2);
        expect(localMock.provider.send).toHaveBeenNthCalledWith(2, 'sess-1', expect.not.objectContaining({
          startupMemory: expect.anything(),
        }));
        expect(onInjected).not.toHaveBeenCalled();

        localMock.fireComplete('sess-1');
        await flushDispatch();

        // 3. Re-enable memory -> Turn 3 receives regular startup memory ONCE and fires onInjected!
        setMemoryDaemonEnabled(true);
        expect(localRuntime.send('Turn 3 after re-enable', 't3-on')).toBe('sent');
        await waitForProviderSendCount(localMock.provider, 3);
        expect(localMock.provider.send).toHaveBeenNthCalledWith(3, 'sess-1', expect.objectContaining({
          startupMemory: expect.objectContaining({ injectedText: 'Regular durable startup memory' }),
        }));
        expect(onInjected).toHaveBeenCalledTimes(1);

        localMock.fireComplete('sess-1');
        await flushDispatch();

        // 4. Turn 4 -> regular startup memory is NEVER repeated!
        expect(localRuntime.send('Turn 4 stays deduped', 't4-on')).toBe('sent');
        await waitForProviderSendCount(localMock.provider, 4);
        expect(localMock.provider.send).toHaveBeenNthCalledWith(4, 'sess-1', expect.not.objectContaining({
          startupMemory: expect.anything(),
        }));
        expect(onInjected).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllEnvs();
        await localRuntime.kill().catch(() => {});
        await rm(switchDir, { recursive: true, force: true });
      }
    });

    it('beginInPlaceAnswerOrigin binds participant authority to active dispatch BEFORE provider reply resolves and never mutates a replacement turn', async () => {
      const localMock = makeMockProvider('mock');
      const runtime = new TransportSessionRuntime(localMock.provider, 'deck_inplace_bound');
      await runtime.initialize({ ...defaultConfig, sessionKey: 'deck_inplace_bound' });

      // Shared participant cannot bind when no active turn exists
      expect(runtime.beginInPlaceAnswerOrigin({
        sharedActor: sharedActorFixture,
        sharedMachineAuthority: 'trg_share_none',
      })).toBeNull();

      // Start owner turn (dispatchId = 1)
      expect(runtime.send('Owner starts turn', 't-owner-1', undefined, undefined, {
        ownerMachineAuthority: 'trg_owner_1',
      })).toBe('sent');
      await waitForProviderSendCount(localMock.provider, 1);
      expect(runtime.getTurnOriginSummary().state).toBe('owner');

      // Participant begins in-place answer BEFORE OpenCode reply finishes
      const binding = runtime.beginInPlaceAnswerOrigin({
        sharedActor: sharedActorFixture,
        sharedMachineAuthority: 'trg_share_active',
      });
      expect(binding).not.toBeNull();
      expect(runtime.getTurnOriginSummary().state).toBe('mixed');
      expect(runtime.requiresSharedMachineAuthority()).toBe(true);
      expect(runtime.getActiveSharedMachineAuthority()).toBeNull();
      expect(runtime.getActiveOwnerMachineAuthority()).toBeNull();

      // Complete turn 1 and start replacement owner turn (dispatchId = 2) while delayed ack finishes
      localMock.fireComplete('sess-1');
      await flushDispatch();

      expect(runtime.send('Replacement owner turn', 't-owner-2', undefined, undefined, {
        ownerMachineAuthority: 'trg_owner_2',
      })).toBe('sent');
      await waitForProviderSendCount(localMock.provider, 2);
      expect(runtime.getTurnOriginSummary().state).toBe('owner');
      expect(runtime.getActiveOwnerMachineAuthority()).toBe('trg_owner_2');

      // Settling or rolling back the stale turn-1 handle MUST NOT affect replacement turn 2
      binding!.rollback();
      binding!.commit();
      expect(runtime.getTurnOriginSummary().state).toBe('owner');
      expect(runtime.getActiveOwnerMachineAuthority()).toBe('trg_owner_2');

      localMock.fireComplete('sess-1');
      await flushDispatch();
      await runtime.kill().catch(() => {});
    });
  });

  describe('pending interactive ask_question in-turn append isolation', () => {
    it('queues external append and non-task-bound delegation notification into FIFO across sequential questions and turn continuation, draining only after turn end', async () => {
      // 1. NATIVE append provider with open ask_question tool (agy-acp / streaming ask_question)
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      expect(runtime.send('start turn', 'turn-ask-1')).toBe('sent');
      await flushDispatch();

      mock.fireTool('sess-1', { id: 'ask-tool-1', name: 'ask_question', status: 'running', input: { question: 'Proceed?' } });
      expect(runtime.hasPendingAskQuestion()).toBe(true);

      // External task-pair / inter-session APPEND message must queue as plain FIFO, NEVER call notifyActiveDelegation
      await expect(
        runtime.appendExternalMessageToActiveTurn('[IM.codes task] At READY_FOR_AUDIT', 'pair-msg-1'),
      ).resolves.toBe('queued');
      await flushDispatch();
      expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();

      // Non-task-bound delegation notification must hand over to durable FIFO ('queued'), NOT spin as 'stale'
      await expect(
        runtime.deliverDelegationNotification({
          notificationId: 'deleg-1',
          delegationId: 'del-1',
          sourceSessionName: 'deck_sub_w1',
          text: 'subagent done',
        }),
      ).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.QUEUED);
      expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();

      // Interleaved second external message preserves strict arrival order in FIFO
      await expect(
        runtime.appendExternalMessageToActiveTurn('[IM.codes task] Second notice', 'pair-msg-2'),
      ).resolves.toBe('queued');
      expect(runtime.pendingEntries.map((e) => e.clientMessageId)).toEqual(['pair-msg-1', 'deleg-1', 'pair-msg-2']);

      // Non-askAnswer front wake must NOT bypass pending-question fence; explicit askAnswer: true DOES bypass
      expect(runtime.send('wake without flag', 'front-wake-no-flag', undefined, undefined, { queuePlacement: 'front' })).toBe('queued');
      expect(runtime.send('PICKED-A', 'ask-ans-1', undefined, undefined, { queuePlacement: 'front', askAnswer: true })).toBe('queued');
      expect(await runtime.appendPendingMessagesToActiveTurn(['pair-msg-1'], 'try-pair')).toEqual({ status: 'deferred' });
      expect(await runtime.appendPendingMessagesToActiveTurn(['front-wake-no-flag'], 'try-wake')).toEqual({ status: 'deferred' });
      expect(await runtime.appendPendingMessagesToActiveTurn(['ask-ans-1'], 'try-ans')).toMatchObject({ status: 'delivered' });
      expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1);

      // Closing ask-tool-1 while Turn 1 continues (including opening/closing a second question ask-tool-2)
      // MUST NOT pull previously blocked automated messages back into Turn 1
      mock.fireTool('sess-1', { id: 'ask-tool-1', name: 'ask_question', status: 'complete' });
      expect(runtime.hasPendingAskQuestion()).toBe(false);
      await flushDispatch();
      expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1);
      expect(await runtime.appendPendingMessagesToActiveTurn(['pair-msg-1'], 'manual-mid-turn')).toEqual({ status: 'deferred' });

      // A later APPEND message arriving after ask_question closes must not scoop up earlier ask-blocked entries
      expect(runtime.send('later append', 'later-append-1', undefined, undefined, { deliveryMode: 'append' })).toBe('queued');
      await flushDispatch();
      expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(2); // ask-ans-1 + later-append-1 only

      // Second sequential question inside the SAME Turn 1
      mock.fireTool('sess-1', { id: 'ask-tool-2', name: 'AskUserQuestion', status: 'running' });
      expect(runtime.hasPendingAskQuestion()).toBe(true);
      await expect(
        runtime.appendExternalMessageToActiveTurn('[IM.codes task] Between Qs', 'pair-msg-3'),
      ).resolves.toBe('queued');
      mock.fireTool('sess-1', { id: 'ask-tool-2', name: 'AskUserQuestion', status: 'complete' });
      await flushDispatch();
      expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(2); // still NO premature append!

      // Once Turn 1 completes, all blocked messages drain in strict FIFO order
      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);
      const drainedText = (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1]?.[0]?.text
        ?? JSON.stringify((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1]);
      const idxWake = drainedText.indexOf('wake without flag');
      const idx1 = drainedText.indexOf('At READY_FOR_AUDIT');
      const idxDeleg = drainedText.indexOf('subagent done');
      const idx2 = drainedText.indexOf('Second notice');
      const idx3 = drainedText.indexOf('Between Qs');
      expect(idxWake).toBeGreaterThanOrEqual(0);
      expect(idx1).toBeGreaterThan(idxWake);
      expect(idxDeleg).toBeGreaterThan(idx1);
      expect(idx2).toBeGreaterThan(idxDeleg);
      expect(idx3).toBeGreaterThan(idx2);
    });

    it('re-checks pending question inside deliverDelegationNotification microtask before invoking provider', async () => {
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      expect(runtime.send('turn before race', 'turn-race-1')).toBe('sent');
      await flushDispatch();

      // Question has NOT opened yet when deliverDelegationNotification begins, then opens before microtask fires
      const promise = runtime.deliverDelegationNotification({
        notificationId: 'deleg-microtask-race',
        delegationId: 'del-race-1',
        sourceSessionName: 'deck_sub_w1',
        text: 'race completion',
      });
      mock.fireTool('sess-1', { id: 'ask-race-tool', name: 'ask_question', status: 'running' });

      await expect(promise).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.QUEUED);
      expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
      expect(runtime.pendingEntries.map((e) => e.clientMessageId)).toContain('deleg-microtask-race');
    });

    it('keeps a delegation reply in FIFO when the question closes before the admission promise resumes', async () => {
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      expect(runtime.send('turn before close race', 'turn-close-race-1')).toBe('sent');
      await flushDispatch();

      // 1. Start delegation notification while no question is open yet
      const p1 = runtime.deliverDelegationNotification({
        notificationId: 'deleg-close-race-1',
        delegationId: 'del-close-race-1',
        sourceSessionName: 'deck_sub_w1',
        text: 'first reply blocked by ask',
      });
      // 2. Question opens synchronously before microtask #1 runs
      mock.fireTool('sess-1', { id: 'ask-close-race', name: 'ask_question', status: 'running' });
      // 3. Yield one microtask: admission boundary runs, sees running question, queues immediately
      await Promise.resolve();
      // 4. Question closes in the next microtask while Turn 1 stays active, and a second notice arrives
      mock.fireTool('sess-1', { id: 'ask-close-race', name: 'ask_question', status: 'complete' });
      expect(runtime.hasPendingAskQuestion()).toBe(false);
      await expect(
        runtime.appendExternalMessageToActiveTurn('second notice after ask closed', 'pair-after-close-race'),
      ).resolves.toBe('queued');

      // First reply MUST resolve to QUEUED (never STALE), never call notifyActiveDelegation, and sit ahead in FIFO
      await expect(p1).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.QUEUED);
      expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1); // only second notice appended (no question active when it arrived)
      expect(runtime.pendingEntries.map((e) => e.clientMessageId)).toEqual(['deleg-close-race-1']);

      // Verify first reply stays out of Turn 1 even after manual append / later flush, and drains after Turn 1 completes
      expect(await runtime.appendPendingMessagesToActiveTurn(['deleg-close-race-1'], 'try-append-close-race')).toEqual({ status: 'deferred' });
      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);
      expect(JSON.stringify((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1])).toContain('first reply blocked by ask');
    });

    it('demotes a staged APPEND entry in place to ordinary FIFO when appendPendingMessagesToActiveTurn hits pending ask_question', async () => {
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      let rejectOrDefer!: (v: any) => void;
      mock.provider.notifyActiveDelegation = vi.fn(() => new Promise((resolve) => {
        rejectOrDefer = resolve;
      }));
      expect(runtime.send('turn staged append', 'turn-staged-1')).toBe('sent');
      await flushDispatch();

      // Pre-stage an APPEND message while no question is active, then block its admission before notify resolves
      expect(runtime.send('staged notice', 'staged-append-1', undefined, undefined, { deliveryMode: 'append' })).toBe('queued');
      await waitForProviderSendCount(mock.provider, 1);

      // Suppose a second staged internal/external APPEND entry arrives before question opens; verify appendPendingMessagesToActiveTurn demotes it permanently in FIFO
      expect(runtime.send('staged while busy', 'staged-append-2', undefined, undefined, {
        deliveryMode: 'append',
        activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
      })).toBe('queued');
      mock.fireTool('sess-1', { id: 'ask-staged', name: 'ask_question', status: 'running' });

      // Calling appendPendingMessagesToActiveTurn on staged-append-2 hits ask_question and must demote it in place to plain FIFO
      expect(await runtime.appendPendingMessagesToActiveTurn(['staged-append-2'], 'manual-staged')).toEqual({ status: 'deferred' });

      // Finish the earlier notify and close ask_question while Turn 1 is still active
      rejectOrDefer(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      await flushDispatch();
      mock.fireTool('sess-1', { id: 'ask-staged', name: 'ask_question', status: 'complete' });

      // Trigger a fresh APPEND flush after ask_question closed -> staged-append-2 must NOT be re-picked mid-turn!
      expect(runtime.send('fresh append after close', 'fresh-after-close', undefined, undefined, { deliveryMode: 'append' })).toBe('queued');
      await flushDispatch();
      expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(2); // staged-append-1 + fresh-after-close only
      expect(runtime.pendingEntries.map((e) => e.clientMessageId)).toEqual(['staged-append-2']);

      // Turn 1 ends -> staged-append-2 drains cleanly in FIFO
      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);
      expect(JSON.stringify((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1])).toContain('staged while busy');
    });

    it('protects non-NATIVE providers (agy-sdk style) by returning queued instead of unsupported, and preserves explicit user Stop & Send', async () => {
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.UNSUPPORTED;
      mock.provider.notifyActiveDelegation = undefined;
      expect(runtime.send('brain turn', 'turn-agy-1')).toBe('sent');
      await flushDispatch();

      mock.fireTool('sess-1', { id: 'ask-tool-agy', name: 'Run ask_question', status: 'running' });
      expect(runtime.hasPendingAskQuestion()).toBe(true);

      // Automated external APPEND must return 'queued' (never 'unsupported' which would cancel the session)
      await expect(
        runtime.appendExternalMessageToActiveTurn('[IM.codes task] At READY_FOR_AUDIT', 'pair-agy-1'),
      ).resolves.toBe('queued');
      expect(mock.provider.cancel).not.toHaveBeenCalled();
      expect(runtime.pendingEntries.map((e) => e.clientMessageId)).toContain('pair-agy-1');

      // Explicit human Stop & Send on a human queued item still cancels & dispatches immediately and clears open ask state
      expect(runtime.send('human stop override', 'human-stop-1')).toBe('queued');
      const stopResult = await runtime.stopAndSendPendingMessages(['human-stop-1'], 'stop-cmd-1');
      expect(stopResult).toEqual({ status: 'stopped_and_dispatched' });
      expect(mock.provider.cancel).toHaveBeenCalled();
      expect(runtime.hasPendingAskQuestion()).toBe(false);
    });

    it('gates on provider.hasPendingQuestion (PendingQuestionRegistry) even without open tool events and unblocks after cancel', async () => {
      let pendingQ = false;
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      mock.provider.hasPendingQuestion = vi.fn(() => pendingQ);

      expect(runtime.send('turn with registry pause', 'turn-reg-1')).toBe('sent');
      await flushDispatch();
      pendingQ = true;
      expect(runtime.hasPendingAskQuestion()).toBe(true);

      await expect(
        runtime.appendExternalMessageToActiveTurn('cron wakeup', 'cron-reg-1'),
      ).resolves.toBe('queued');
      await flushDispatch();
      expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();

      // Cancel / error clears question state and drains queued cron wakeup cleanly
      pendingQ = false;
      await runtime.cancel();
      await waitForProviderSendCount(mock.provider, 2);
      expect(JSON.stringify((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1])).toContain('cron wakeup');
    });

    it('drains a protected delegation reply when its original turn already ended before FIFO takeover', async () => {
      let localPendingQ = false;
      const notifyActiveDelegation = vi.fn().mockResolvedValue(true);
      const localMock = makeMockProvider();
      localMock.provider.capabilities = {
        ...localMock.provider.capabilities,
        activeNotificationMode: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.LIVE_ACTIVE_TURN,
      };
      localMock.provider.hasPendingQuestion = vi.fn(() => localPendingQ);
      localMock.provider.notifyActiveDelegation = notifyActiveDelegation;
      localMock.provider.send = vi.fn().mockResolvedValue(undefined);

      const localRuntime = new TransportSessionRuntime(localMock.provider, 'deck_test_late_takeover');
      await localRuntime.initialize({ sessionKey: 'deck_test_late_takeover' });
      try {
        expect(localRuntime.send('initial turn', 'msg-late-1')).toBe('sent');
        await waitForProviderSendCount(localMock.provider, 1);

        // Question opens while Turn 1 is active, then closes and Turn 1 completes
        // before the deliverDelegationNotification microtask resumes into FIFO takeover.
        localPendingQ = true;
        localMock.fireTool('sess-1', { id: 'ask-late', name: 'ask_question', status: 'running' });

        const deliveryPromise = localRuntime.deliverDelegationNotification({
          notificationId: 'notif-late-takeover',
          delegationId: 'del-late-takeover',
          sourceSessionName: 'deck_sub_worker',
          text: 'late takeover delegation reply',
        });

        localPendingQ = false;
        localMock.fireTool('sess-1', { id: 'ask-late', name: 'ask_question', status: 'complete' });
        localMock.fireComplete('sess-1');

        await expect(deliveryPromise).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.QUEUED);
        expect(notifyActiveDelegation).not.toHaveBeenCalled();

        await waitForProviderSendCount(localMock.provider, 2);
        expect(JSON.stringify((localMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1])).toContain('late takeover delegation reply');
        expect(localRuntime.pendingEntries).toEqual([]);

        // Finish Turn 2 before starting the control turn.
        localMock.fireComplete('sess-1');
        await flushDispatch();

        // Control: when Turn 1 is still active, a protected delegation reply stays queued until Turn 1 completes.
        const controlSendCountBefore = (localMock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length;
        expect(localRuntime.send('control turn', 'msg-late-ctrl')).toBe('sent');
        await waitForProviderSendCount(localMock.provider, controlSendCountBefore + 1);

        localPendingQ = true;
        localMock.fireTool('sess-1', { id: 'ask-ctrl', name: 'ask_question', status: 'running' });

        const ctrlDeliveryPromise = localRuntime.deliverDelegationNotification({
          notificationId: 'notif-late-ctrl',
          delegationId: 'del-late-ctrl',
          sourceSessionName: 'deck_sub_worker',
          text: 'control active turn reply',
        });

        localPendingQ = false;
        localMock.fireTool('sess-1', { id: 'ask-ctrl', name: 'ask_question', status: 'complete' });

        await expect(ctrlDeliveryPromise).resolves.toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.QUEUED);
        await flushDispatch();
        expect(localMock.provider.send).toHaveBeenCalledTimes(controlSendCountBefore + 1);
        expect(localRuntime.pendingEntries.map((m) => m.text)).toContain('control active turn reply');

        localMock.fireComplete('sess-1');
        await waitForProviderSendCount(localMock.provider, controlSendCountBefore + 2);
        expect(JSON.stringify((localMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[controlSendCountBefore + 1])).toContain('control active turn reply');
      } finally {
        await localRuntime.kill().catch(() => {});
      }
    });

    it('settles abandoned queued entries as failed across pre-acceptance Promise rejection while preserving CONNECTION_LOST recovery', async () => {
      const store = getTransportQueueStore();
      (mock.provider.send as ReturnType<typeof vi.fn>)
        .mockImplementationOnce(() => undefined)
        .mockRejectedValueOnce(Object.assign(new Error('session closed'), { code: 'SESSION_NOT_FOUND', recoverable: false }))
        .mockImplementationOnce(() => undefined)
        .mockRejectedValueOnce(Object.assign(new Error('connection lost'), { code: PROVIDER_ERROR_CODES.CONNECTION_LOST, recoverable: false }));

      expect(runtime.send('turn 1', 'msg-ab-t1')).toBe('sent');
      await waitForProviderSendCount(mock.provider, 1);
      expect(runtime.send('queued snf', 'msg-ab-snf')).toBe('queued');
      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 2);
      await flushDispatch();

      expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
        'deck_test_brain',
        'transport.queue.failure',
        expect.objectContaining({
          clientMessageId: 'msg-ab-snf',
          dropReason: 'expired',
          failureReason: 'provider_error:SESSION_NOT_FOUND',
        }),
        expect.any(Object),
      );
      expect(runtime.activeDispatchEntries).toEqual([]);
      expect(runtime.pendingEntries).toEqual([]);
      expect(store.readSnapshot('deck_test_brain', 'ab-snf').failedMessageEntries.map((e) => e.clientMessageId))
        .toContain('msg-ab-snf');
      expect(runtime.rehydratePendingFromStore()).toBe(0);

      // Control: pre-acceptance CONNECTION_LOST returns the SQLite handoff to queued (no failure event) so recovery can replay it
      timelineEmitterEmitMock.mockClear();
      expect(runtime.send('turn 3', 'msg-ab-t3')).toBe('sent');
      await waitForProviderSendCount(mock.provider, 3);
      expect(runtime.send('queued conn lost', 'msg-ab-conn')).toBe('queued');
      mock.fireComplete('sess-1');
      await waitForProviderSendCount(mock.provider, 4);
      await flushDispatch();

      expect(timelineEmitterEmitMock).not.toHaveBeenCalledWith(
        'deck_test_brain',
        'transport.queue.failure',
        expect.objectContaining({ clientMessageId: 'msg-ab-conn' }),
        expect.anything(),
      );
      expect(store.readSnapshot('deck_test_brain', 'ab-conn').pendingMessageEntries.map((e) => e.clientMessageId))
        .toContain('msg-ab-conn');
    });

    it('preserves pending notice during runtime replacement while ask_question is open without idempotency conflict or queue loss', async () => {
      const store = getTransportQueueStore();
      let localPendingQ = false;
      const localMock = makeMockProvider();
      localMock.provider.capabilities = {
        ...localMock.provider.capabilities,
        activeNotificationMode: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.LIVE_ACTIVE_TURN,
      };
      localMock.provider.hasPendingQuestion = vi.fn(() => localPendingQ);
      localMock.provider.send = vi.fn().mockResolvedValue(undefined);

      const sessionName = 'deck_test_ask_replace';
      const localRuntime = new TransportSessionRuntime(localMock.provider, sessionName);
      await localRuntime.initialize({ sessionKey: sessionName });

      expect(localRuntime.send('turn 1', 'msg-repl-t1')).toBe('sent');
      await waitForProviderSendCount(localMock.provider, 1);

      // Open interactive ask_question, then enqueue an ask-question-blocked notice and an ask.answer front-queue reply
      localPendingQ = true;
      localMock.fireTool('sess-1', { id: 'ask-repl', name: 'ask_question', status: 'running' });

      expect(localRuntime.send('deferred notice 1', 'msg-repl-q1', undefined, undefined, { deliveryMode: 'append' })).toBe('queued');
      expect(localRuntime.send('deferred notice 2', 'msg-repl-q2')).toBe('queued');
      expect(localRuntime.send('answer choice', 'msg-repl-ans', undefined, undefined, { queuePlacement: 'front', askAnswer: true })).toBe('queued');

      expect(localRuntime.pendingEntriesForResend.map((e) => ({
        id: e.clientMessageId,
        askQuestionBlocked: e.askQuestionBlocked,
        askAnswer: e.askAnswer,
      }))).toEqual([
        { id: 'msg-repl-ans', askQuestionBlocked: undefined, askAnswer: true },
        { id: 'msg-repl-q1', askQuestionBlocked: true, askAnswer: undefined },
        { id: 'msg-repl-q2', askQuestionBlocked: true, askAnswer: undefined },
      ]);

      // Simulate session-manager recovery preservation + kill({ preserveTransportQueue: preservedCount > 0 })
      const preservation = preserveTransportRuntimeQueuesToResend(sessionName, localRuntime);
      expect(preservation).toMatchObject({ preservedCount: 3, rejectedCount: 0 });

      await localRuntime.kill({ preserveTransportQueue: preservation.preservedCount > 0 });
      const persistedAfterKill = store.readSnapshot(sessionName, 'after-preserve-kill').pendingMessageEntries;
      expect(persistedAfterKill.map((e) => e.clientMessageId)).toEqual(['msg-repl-ans', 'msg-repl-q1', 'msg-repl-q2']);

      // Replacement runtime drains resend queue cleanly, preserving original clientMessageIds and FIFO order
      const replacementMock = makeMockProvider();
      replacementMock.provider.send = vi.fn().mockResolvedValue(undefined);
      const replacement = new TransportSessionRuntime(replacementMock.provider, sessionName);
      await replacement.initialize({ sessionKey: sessionName });
      try {
        await drainResend(sessionName, (entry, ownership) => deliverTransportResendEntry(replacement, entry, ownership));

        // First drained turn is msg-repl-ans (single isolated turn since askAnswer is isolated)
        await waitForProviderSendCount(replacementMock.provider, 1);
        expect(JSON.stringify((replacementMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[0])).toContain('answer choice');

        // Completing Turn 1 drains the deferred notices in exact FIFO order without duplication
        replacementMock.fireComplete('sess-1');
        await waitForProviderSendCount(replacementMock.provider, 2);
        const secondCallJson = JSON.stringify((replacementMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1]);
        expect(secondCallJson).toContain('deferred notice 1');
        expect(secondCallJson).toContain('deferred notice 2');
        expect(secondCallJson.indexOf('deferred notice 1')).toBeLessThan(secondCallJson.indexOf('deferred notice 2'));

        replacementMock.fireComplete('sess-1');
        await flushDispatch();

        for (const id of ['msg-repl-ans', 'msg-repl-q1', 'msg-repl-q2']) {
          expect(store.hasDeliveryTombstone(sessionName, id)).toBe(true);
        }
        expect(store.readSnapshot(sessionName, 'after-replacement-drain').pendingMessageEntries).toEqual([]);
        expect(replacementMock.provider.send).toHaveBeenCalledTimes(2);
      } finally {
        clearAllResend();
        await replacement.kill().catch(() => {});
      }
    });

    it('keeps askToolUseId and askAnswerCommandId out of public pendingEntries while preserving them for onDrain, onActiveAppend, and SQLite rehydration', async () => {
      const store = getTransportQueueStore();
      const onDrainEntries: PendingTransportMessage[][] = [];
      const localMock = makeMockProvider();
      localMock.provider.send = vi.fn().mockResolvedValue(undefined);
      const sessionName = 'deck_test_ask_attr_preserve';
      const localRuntime = new TransportSessionRuntime(localMock.provider, sessionName);
      await localRuntime.initialize({ sessionKey: sessionName });
      localRuntime.onDrain = (entries) => { onDrainEntries.push(entries); };

      expect(localRuntime.send('turn 1', 'msg-attr-t1')).toBe('sent');
      await waitForProviderSendCount(localMock.provider, 1);

      expect(localRuntime.send('Queued answer', 'msg-attr-ans', undefined, undefined, {
        queuePlacement: 'front',
        askAnswer: true,
        askToolUseId: 'toolu_attr_1',
        askAnswerCommandId: 'cmd_attr_1',
      })).toBe('queued');

      // Public queue projections never expose internal ask attribution fields
      expect(localRuntime.pendingEntries[0]).toEqual({
        clientMessageId: 'msg-attr-ans',
        text: 'Queued answer',
      });
      expect(localRuntime.pendingEntries[0]).not.toHaveProperty('askToolUseId');
      expect(localRuntime.pendingEntries[0]).not.toHaveProperty('askAnswerCommandId');

      // Resend projection & SQLite rehydration preserve them
      expect(localRuntime.pendingEntriesForResend[0]).toMatchObject({
        clientMessageId: 'msg-attr-ans',
        askAnswer: true,
        askToolUseId: 'toolu_attr_1',
        askAnswerCommandId: 'cmd_attr_1',
      });

      const preservation = preserveTransportRuntimeQueuesToResend(sessionName, localRuntime);
      expect(preservation).toMatchObject({ preservedCount: 1, rejectedCount: 0 });
      await localRuntime.kill({ preserveTransportQueue: true });

      const rehydrateMock = makeMockProvider();
      rehydrateMock.provider.send = vi.fn().mockResolvedValue(undefined);
      const rehydrated = new TransportSessionRuntime(rehydrateMock.provider, sessionName);
      await rehydrated.initialize({ sessionKey: sessionName });
      const rehydratedDrain: PendingTransportMessage[][] = [];
      rehydrated.onDrain = (entries) => { rehydratedDrain.push(entries); };
      try {
        // Test SQLite rehydration path directly (onDrain receives attribution fields)
        expect(rehydrated.rehydratePendingFromStore()).toBe(1);
        expect(rehydrated.pendingEntries[0]).not.toHaveProperty('askToolUseId');
        expect(rehydrated.pendingEntries[0]).not.toHaveProperty('askAnswerCommandId');
        expect(rehydrated.drainPendingIfIdle('test')).toBe(true);
        await waitForProviderSendCount(rehydrateMock.provider, 1);
        expect(rehydratedDrain.flat()).toContainEqual(expect.objectContaining({
          clientMessageId: 'msg-attr-ans',
          text: 'Queued answer',
          askToolUseId: 'toolu_attr_1',
          askAnswerCommandId: 'cmd_attr_1',
        }));

        // Live runtime drain before kill (using a separate turn on rehydrated while busy)
        rehydrateMock.fireComplete('sess-1');
        await flushDispatch();
        expect(rehydrated.send('turn while queueing', 'msg-attr-t2')).toBe('sent');
        await waitForProviderSendCount(rehydrateMock.provider, 2);
        const liveDrain: PendingTransportMessage[][] = [];
        rehydrated.onDrain = (entries) => { liveDrain.push(entries); };
        expect(rehydrated.send('Live queued answer', 'msg-live-ans', undefined, undefined, {
          queuePlacement: 'front',
          askAnswer: true,
          askToolUseId: 'toolu_live_attr',
          askAnswerCommandId: 'cmd_live_attr',
        })).toBe('queued');
        expect(rehydrated.pendingEntries[0]).not.toHaveProperty('askToolUseId');
        expect(rehydrated.pendingEntries[0]).not.toHaveProperty('askAnswerCommandId');
        rehydrateMock.fireComplete('sess-1');
        await waitForProviderSendCount(rehydrateMock.provider, 3);
        expect(liveDrain.flat()).toContainEqual(expect.objectContaining({
          clientMessageId: 'msg-live-ans',
          text: 'Live queued answer',
          askToolUseId: 'toolu_live_attr',
          askAnswerCommandId: 'cmd_live_attr',
        }));

        // Active-turn append path preserves askToolUseId / askAnswerCommandId on onActiveAppend
        rehydrateMock.fireComplete('sess-1');
        await flushDispatch();
        expect(rehydrated.send('turn while appending', 'msg-attr-t3')).toBe('sent');
        await waitForProviderSendCount(rehydrateMock.provider, 4);

        const activeAppendEntries: PendingTransportMessage[][] = [];
        rehydrated.onActiveAppend = (entries) => { activeAppendEntries.push(entries); };
        rehydrateMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
        rehydrateMock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
        expect(rehydrated.send('Active append answer', 'msg-append-ask', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          askToolUseId: 'toolu_append_ask',
          askAnswerCommandId: 'cmd_append_ask',
        })).toBe('queued');
        await flushDispatch();
        expect(activeAppendEntries.flat()).toContainEqual(expect.objectContaining({
          clientMessageId: 'msg-append-ask',
          text: 'Active append answer',
          askToolUseId: 'toolu_append_ask',
          askAnswerCommandId: 'cmd_append_ask',
        }));
      } finally {
        clearAllResend();
        await localRuntime.kill().catch(() => {});
        await rehydrated.kill().catch(() => {});
      }
    });

    it('isolates non-blocking idle ask_question deferral: defers automated/APPEND/QUEUE/sharedActor, allows manual human preempt, drains on status idle and /stop, and preserves blocking-provider deferral', async () => {
      // 1. Non-blocking AG-style provider (hasPendingQuestion only, NO resolvePendingQuestion/Async)
      let pendingNativeQ = false;
      const nbMock = makeMockProvider('agy-sdk');
      nbMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      nbMock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      nbMock.provider.hasPendingQuestion = vi.fn(() => pendingNativeQ);
      nbMock.provider.cancel = vi.fn(async () => {
        pendingNativeQ = false;
      });

      const nbRuntime = new TransportSessionRuntime(nbMock.provider, 'deck_nb_ask_isolation');
      await nbRuntime.initialize({ sessionKey: 'deck_nb_ask_isolation' });

      try {
        expect(nbRuntime.send('turn 1', 'nb-t1')).toBe('sent');
        await waitForProviderSendCount(nbMock.provider, 1);
        pendingNativeQ = true;
        nbMock.fireComplete('sess-1');
        await flushDispatch();
        expect(nbRuntime.getStatus()).toBe('idle');
        expect(nbRuntime.hasPendingAskQuestion()).toBe(true);

        // Automated / internal APPEND (with activeTurnDeliveryKind) / QUEUE / delegation / sharedActor traffic defers into FIFO while idle
        expect(nbRuntime.send('append click', 'nb-append-1', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
        })).toBe('queued');
        expect(nbRuntime.send('cron job', 'nb-cron-1', undefined, undefined, { messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM, deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE })).toBe('queued');
        expect(nbRuntime.send('peer msg', 'nb-agent-1', undefined, undefined, { messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT })).toBe('queued');
        expect(nbRuntime.send('shared msg', 'nb-shared-1', undefined, undefined, { sharedActor: { actorUserId: 'u2', effectiveActorRole: 'participant' } as never })).toBe('queued');
        await expect(nbRuntime.appendExternalMessageToActiveTurn('[长任务巡检] ping', 'nb-ext-1')).resolves.toBe('queued');
        expect(nbMock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
        expect(nbMock.provider.send).toHaveBeenCalledTimes(1);

        // Default Web/mobile human message (deliveryMode: APPEND without activeTurnDeliveryKind)
        // when idle on non-blocking ask_question sends immediately without stalling in FIFO.
        expect(nbRuntime.send('manual human default append while idle', 'nb-human-idle-append', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('sent');
        await waitForProviderSendCount(nbMock.provider, 2);
        expect(JSON.stringify((nbMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1])).toContain('manual human default append while idle');
        nbMock.fireComplete('sess-1');
        await flushDispatch();

        // Direct manual human message without deliveryMode when idle on non-blocking ask_question also sends immediately.
        expect(nbRuntime.send('manual human while idle', 'nb-human-idle')).toBe('sent');
        await waitForProviderSendCount(nbMock.provider, 3);
        expect(JSON.stringify((nbMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[2])).toContain('manual human while idle');

        // During active turn work, incoming sends remain askQuestionBlocked in FIFO until question clears.
        expect(nbRuntime.send('queued during active turn', 'nb-active-queued')).toBe('queued');
        nbMock.fireComplete('sess-1');
        await flushDispatch();
        expect(nbMock.provider.send).toHaveBeenCalledTimes(3);
        expect(nbRuntime.pendingEntries.map((e) => e.clientMessageId)).toEqual([
          'nb-append-1',
          'nb-cron-1',
          'nb-agent-1',
          'nb-shared-1',
          'nb-ext-1',
          'nb-active-queued',
        ]);

        // Clearing native question via status null drains deferred FIFO entries (batched with matching origin/target)
        pendingNativeQ = false;
        nbMock.fireStatus('sess-1', { status: null, label: null });
        await waitForProviderSendCount(nbMock.provider, 4);
        const drainedJson = JSON.stringify((nbMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[3]);
        expect(drainedJson).toContain('append click');
        expect(drainedJson).toContain('cron job');
        expect(drainedJson).toContain('peer msg');
        expect(drainedJson).toContain('shared msg');
        expect(drainedJson).toContain('ping');
        expect(drainedJson).toContain('queued during active turn');
        nbMock.fireComplete('sess-1');
        await flushDispatch();

        // /stop (cancel) while idle on open non-blocking pending question calls provider.cancel and drains deferred FIFO
        pendingNativeQ = true;
        expect(nbRuntime.send('cron before stop', 'nb-cron-stop', undefined, undefined, { messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM })).toBe('queued');
        expect(nbMock.provider.send).toHaveBeenCalledTimes(4);
        await nbRuntime.cancel();
        expect(nbMock.provider.cancel).toHaveBeenCalledWith('sess-1');
        await waitForProviderSendCount(nbMock.provider, 5);
        expect(JSON.stringify((nbMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[4])).toContain('cron before stop');
        nbMock.fireComplete('sess-1');
        await flushDispatch();
      } finally {
        await nbRuntime.kill().catch(() => {});
      }

      // 2. Blocking provider (exposes resolvePendingQuestion) retains exact existing deferral even for manual USER message when idle
      const blkMock = makeMockProvider('claude-code-sdk');
      blkMock.provider.hasPendingQuestion = vi.fn(() => true);
      (blkMock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');
      const blkRuntime = new TransportSessionRuntime(blkMock.provider, 'deck_blk_ask_isolation');
      await blkRuntime.initialize({ sessionKey: 'deck_blk_ask_isolation' });
      try {
        expect(blkRuntime.hasPendingAskQuestion()).toBe(true);
        expect(blkRuntime.send('manual message on blocking provider', 'blk-manual-1')).toBe('queued');
        expect(blkMock.provider.send).not.toHaveBeenCalled();
        expect(blkRuntime.send('answer on blocking provider', 'blk-ans-1', undefined, undefined, {
          queuePlacement: 'front',
          askAnswer: true,
        })).toBe('sent');
        await waitForProviderSendCount(blkMock.provider, 1);
        expect(blkMock.provider.send).toHaveBeenCalledTimes(1);
        expect(blkRuntime.send('manual message while active on blocking provider', 'blk-manual-2')).toBe('queued');
        expect(blkRuntime.send('answer while active on blocking provider', 'blk-ans-2', undefined, undefined, {
          queuePlacement: 'front',
          askAnswer: true,
        })).toBe('queued');
      } finally {
        await blkRuntime.kill().catch(() => {});
      }
    });

    it('isolates blocking-provider old async card A from unrelated synchronous question B across send/append/drain while allowing matching control replies and AG async replies', async () => {
      let activeQuestionId: string | null = null;
      const codexMock = makeMockProvider('codex-sdk');
      codexMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      codexMock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      codexMock.provider.hasPendingQuestion = vi.fn((_sid: string, expectedToolUseId?: string) => {
        if (!activeQuestionId) return false;
        if (!expectedToolUseId) return true;
        return activeQuestionId === expectedToolUseId;
      });
      (codexMock.provider as { resolvePendingQuestionAsync?: () => Promise<'resolved'> }).resolvePendingQuestionAsync = vi.fn(async () => 'resolved');

      const codexRuntime = new TransportSessionRuntime(codexMock.provider, 'deck_codex_async_vs_sync');
      await codexRuntime.initialize({ sessionKey: 'deck_codex_async_vs_sync' });
      try {
        // Turn 1 starts, then synchronous question B opens during Turn 1.
        expect(codexRuntime.send('turn 1', 'codex-turn-1')).toBe('sent');
        await waitForProviderSendCount(codexMock.provider, 1);
        activeQuestionId = 'sync-B';
        expect(codexRuntime.hasPendingAskQuestion()).toBe(true);

        // Old async card A (via cachedAsyncPrompt metadata) must NOT call notifyActiveDelegation (turn/steer)
        // and must stay askQuestionBlocked in FIFO across both send() and appendExternalMessageToActiveTurn().
        expect(codexRuntime.send('answer A', 'msg-async-A', undefined, undefined, {
          askAnswer: true,
          askAsyncAnswer: true,
          askToolUseId: 'async-A',
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        await expect(codexRuntime.appendExternalMessageToActiveTurn('answer A ext', 'msg-async-A-ext', undefined, undefined, {
          askAnswer: true,
          askAsyncAnswer: true,
          askToolUseId: 'async-A',
        })).resolves.toBe('queued');
        // Mismatched non-async reply targeting A also cannot bypass B.
        expect(codexRuntime.send('stale A', 'msg-stale-A', undefined, undefined, {
          askAnswer: true,
          askToolUseId: 'async-A',
        })).toBe('queued');

        await flushDispatch();
        expect(codexMock.provider.notifyActiveDelegation).not.toHaveBeenCalled();

        // Turn 1 stops while B is still pending -> A must STILL stay in FIFO when idle (_drainPending respects B).
        codexMock.fireComplete('sess-1');
        await flushDispatch();
        expect(codexMock.provider.send).toHaveBeenCalledTimes(1);
        expect(codexRuntime.pendingEntries.map((e) => e.clientMessageId)).toEqual([
          'msg-async-A',
          'msg-async-A-ext',
          'msg-stale-A',
        ]);
        expect((codexRuntime as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages[0]).toMatchObject({
          askAnswer: true,
          askAsyncAnswer: true,
          askToolUseId: 'async-A',
          askQuestionBlocked: true,
        });
        expect((codexRuntime as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages[0]).not.toHaveProperty('deliveryMode');

        // Matching synchronous control reply for B (`askToolUseId: 'sync-B'`, not async card) CAN bypass/front.
        expect(codexRuntime.send('answer B', 'msg-sync-B', undefined, undefined, {
          queuePlacement: 'front',
          askAnswer: true,
          askToolUseId: 'sync-B',
        })).toBe('sent');
        await waitForProviderSendCount(codexMock.provider, 2);
        expect(JSON.stringify((codexMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1])).toContain('answer B');

        // Once B clears and turn completes, deferred async-card A replies drain and deliver cleanly.
        activeQuestionId = null;
        codexMock.fireComplete('sess-1');
        await waitForProviderSendCount(codexMock.provider, 3);
        const drainedA = JSON.stringify((codexMock.provider.send as ReturnType<typeof vi.fn>).mock.calls[2]);
        expect(drainedA).toContain('answer A');
      } finally {
        await codexRuntime.kill().catch(() => {});
      }

      // AG non-blocking provider's own cachedAsyncPrompt answer (`askAnswer: true, askAsyncAnswer: true`)
      // STILL bypasses AG's own pending native question immediately.
      const agMock = makeMockProvider('agy-sdk');
      agMock.provider.hasPendingQuestion = vi.fn(() => true);
      const agRuntime = new TransportSessionRuntime(agMock.provider, 'deck_ag_async_self_bypass');
      await agRuntime.initialize({ sessionKey: 'deck_ag_async_self_bypass' });
      try {
        expect(agRuntime.send('AG native answer', 'ag-ans-self', undefined, undefined, {
          askAnswer: true,
          askAsyncAnswer: true,
          askToolUseId: 'call_ag_1',
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('sent');
        await waitForProviderSendCount(agMock.provider, 1);
      } finally {
        await agRuntime.kill().catch(() => {});
      }
    });

    it('unblocks human queued messages after in-place ask.answer before tool_result, restores append intent, permits manual append for queue entries, and isolates automation & askAsyncAnswer', async () => {
      const mock = makeMockProvider('claude-code-sdk');
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      const deliveredAppends: Array<{ notificationId: string; text: string }> = [];
      mock.provider.notifyActiveDelegation = vi.fn(async (_sid, notif) => {
        deliveredAppends.push({ notificationId: notif.notificationId, text: notif.text });
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      });
      (mock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');

      const sessionKey = 'deck_test_ask_unblock_inplace';
      const runtime = new TransportSessionRuntime(mock.provider, sessionKey);
      await runtime.initialize({ sessionKey });
      try {
        expect(runtime.send('turn 1', 't1')).toBe('sent');
        await waitForProviderSendCount(mock.provider, 1);

        // Open blocking AskUserQuestion tool Q1 (remains running even after in-place answer until tool_result arrives).
        mock.fireTool('sess-1', {
          id: 'ask-q1',
          name: 'AskUserQuestion',
          status: 'running',
          input: { questions: [{ question: 'Pick?' }] },
        });
        expect(runtime.hasPendingAskQuestion()).toBe(true);

        // Mixed queue while Q1 is unanswered:
        // 1. Human default append -> restoreAppendAfterAsk: true (hidden from public pendingEntries)
        expect(runtime.send('human append', 'h-append', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        // 2. Human explicit queue -> no restoreAppendAfterAsk, still unblocked after answer for manual append
        expect(runtime.send('human queue', 'h-queue', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        })).toBe('queued');
        // 3. Automation / SYSTEM / AGENT / sharedActor / askAsyncAnswer -> stay askQuestionBlocked until onComplete
        expect(runtime.send('cron msg', 'a-cron', undefined, undefined, {
          messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        expect(runtime.send('agent msg', 'a-agent', undefined, undefined, {
          messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        expect(runtime.send('shared msg', 'a-shared', undefined, undefined, {
          sharedActor: { actorUserId: 'u2', effectiveActorRole: 'participant' } as never,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        expect(runtime.send('old async answer', 'a-async', undefined, undefined, {
          askAnswer: true,
          askAsyncAnswer: true,
          askToolUseId: 'old-async-id',
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');

        // Public projection never exposes internal askQuestionBlocked or restoreAppendAfterAsk.
        const publicAppend = runtime.pendingEntries.find((e) => e.clientMessageId === 'h-append')!;
        expect(publicAppend).not.toHaveProperty('askQuestionBlocked');
        expect(publicAppend).not.toHaveProperty('restoreAppendAfterAsk');

        // Internal state records restoreAppendAfterAsk only on the human append entry.
        const internal = (runtime as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages;
        expect(internal.find((e) => e.clientMessageId === 'h-append')).toMatchObject({
          askQuestionBlocked: true,
          restoreAppendAfterAsk: true,
        });
        expect(internal.find((e) => e.clientMessageId === 'h-queue')).toMatchObject({ askQuestionBlocked: true });
        expect(internal.find((e) => e.clientMessageId === 'h-queue')).not.toHaveProperty('restoreAppendAfterAsk');
        expect(internal.find((e) => e.clientMessageId === 'a-cron')).not.toHaveProperty('restoreAppendAfterAsk');
        expect(internal.find((e) => e.clientMessageId === 'a-async')).not.toHaveProperty('restoreAppendAfterAsk');

        // SQLite persists restoreAppendAfterAsk for h-append across restart/rehydrate.
        const store = getTransportQueueStore();
        const storedAppend = JSON.parse(store.readPrivateDispatchMaterial(sessionKey, 'h-append', null)!);
        expect(storedAppend).toMatchObject({ askQuestionBlocked: true, restoreAppendAfterAsk: true });
        expect(storedAppend.deliveryMode).toBeUndefined();

        // In-place answer for ask-q1 BEFORE tool_result arrives.
        runtime.resumeDeferredAppendsAfterAskAnswer('ask-q1');
        expect(runtime.hasPendingAskQuestion()).toBe(false);

        // Human append entry is automatically restored to APPEND and flushed into the resumed turn.
        await vi.waitFor(() => expect(deliveredAppends).toHaveLength(1));
        expect(deliveredAppends[0]?.text).toBe('human append');

        // Late streaming running update for already-answered ask-q1 must NOT re-block hasPendingAskQuestion().
        mock.fireTool('sess-1', {
          id: 'ask-q1',
          name: 'AskUserQuestion',
          status: 'running',
          input: { questions: [{ question: 'Pick?' }] },
        });
        expect(runtime.hasPendingAskQuestion()).toBe(false);

        // Human queue entry stays queued (not auto-appended), but askQuestionBlocked is cleared in memory and SQLite.
        const remainingInternal = (runtime as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages;
        const hQueueInternal = remainingInternal.find((e) => e.clientMessageId === 'h-queue')!;
        expect(hQueueInternal).not.toHaveProperty('askQuestionBlocked');
        expect(hQueueInternal).not.toHaveProperty('restoreAppendAfterAsk');
        const hQueueStored = JSON.parse(store.readPrivateDispatchMaterial(sessionKey, 'h-queue', null)!);
        expect(hQueueStored.askQuestionBlocked).toBeUndefined();

        // Automation & blocking askAsyncAnswer entries MUST remain askQuestionBlocked in the resumed turn.
        for (const id of ['a-cron', 'a-agent', 'a-shared', 'a-async']) {
          expect(remainingInternal.find((e) => e.clientMessageId === id)?.askQuestionBlocked).toBe(true);
        }

        // Manual "Append" click for human queue entry now SUCCEEDS instead of returning 'deferred'.
        const manualAppend = await runtime.appendPendingMessagesToActiveTurn(['h-queue'], 'manual-append-h-queue');
        expect(manualAppend.status).toBe('delivered');
        expect(deliveredAppends.some((a) => a.text === 'human queue')).toBe(true);

        // Manual "Append" click for cron/askAsyncAnswer MUST still be deferred while the resumed turn is active.
        const blockedCronAppend = await runtime.appendPendingMessagesToActiveTurn(['a-cron'], 'manual-append-cron');
        expect(blockedCronAppend.status).toBe('deferred');
        const blockedAsyncAppend = await runtime.appendPendingMessagesToActiveTurn(['a-async'], 'manual-append-async');
        expect(blockedAsyncAppend.status).toBe('deferred');

        // Completing the turn drains remaining automation & async entries into the next turn.
        mock.fireComplete('sess-1');
        await waitForProviderSendCount(mock.provider, 2);
      } finally {
        await runtime.kill().catch(() => {});
      }
    });

    it('keeps human queued messages blocked on Q1 -> Q2 transition until Q2 is answered', async () => {
      let providerPending = false;
      const mock = makeMockProvider('claude-code-sdk');
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      mock.provider.hasPendingQuestion = vi.fn(() => providerPending);
      (mock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');

      const sessionKey = 'deck_test_ask_q1_to_q2';
      const runtime = new TransportSessionRuntime(mock.provider, sessionKey);
      await runtime.initialize({ sessionKey });
      try {
        expect(runtime.send('turn 1', 'q-t1')).toBe('sent');
        await waitForProviderSendCount(mock.provider, 1);

        mock.fireTool('sess-1', { id: 'q1', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Q1?' }] } });
        expect(runtime.send('deferred human', 'q-h1', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');

        // Immediately open Q2 (and provider still reports pending).
        providerPending = true;
        mock.fireTool('sess-1', { id: 'q2', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Q2?' }] } });
        runtime.resumeDeferredAppendsAfterAskAnswer('q1');

        // Q2 is still pending -> MUST NOT release or append deferred human message.
        expect(runtime.hasPendingAskQuestion()).toBe(true);
        await flushDispatch();
        expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();
        expect((runtime as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages[0]?.askQuestionBlocked).toBe(true);

        // Even after Q2 tool clears, provider.hasPendingQuestion() === true still blocks release.
        runtime.resumeDeferredAppendsAfterAskAnswer('q2');
        expect(runtime.hasPendingAskQuestion()).toBe(true);
        await flushDispatch();
        expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();

        // Once provider clears too, human append releases and delivers.
        providerPending = false;
        runtime.resumeDeferredAppendsAfterAskAnswer('q2');
        expect(runtime.hasPendingAskQuestion()).toBe(false);
        await vi.waitFor(() => expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1));
      } finally {
        await runtime.kill().catch(() => {});
      }
    });

    it('delivers ask.answer before appending deferred human restoreAppendAfterAsk message on non-blocking provider', async () => {
      let pendingNativeQ = false;
      let acceptAnswer!: () => void;
      const order: string[] = [];
      const mock = makeMockProvider('agy-sdk');
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.hasPendingQuestion = vi.fn(() => pendingNativeQ);
      mock.provider.send = vi.fn((_sid: string, payload: unknown) => {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
        if (text.includes('USER ANSWER')) {
          pendingNativeQ = false;
          return new Promise<void>((resolve) => {
            acceptAnswer = () => {
              order.push('answer-accepted');
              resolve();
            };
          });
        }
        order.push(`send:${text}`);
        return Promise.resolve();
      });
      mock.provider.notifyActiveDelegation = vi.fn(async (_sid, notif) => {
        order.push(`append:${notif.text}`);
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      });

      const sessionKey = 'deck_test_answer_before_append';
      const runtime = new TransportSessionRuntime(mock.provider, sessionKey);
      await runtime.initialize({ sessionKey });
      try {
        expect(runtime.send('turn 1', 'ord-t1')).toBe('sent');
        await waitForProviderSendCount(mock.provider, 1);
        pendingNativeQ = true;

        // Human append arrives while turn 1 is still active with pending native question.
        expect(runtime.send('M1 follow-up', 'ord-m1', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        mock.fireComplete('sess-1');
        await flushDispatch();
        expect(runtime.pendingEntries.map((e) => e.clientMessageId)).toEqual(['ord-m1']);
        expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();

        // User sends ask.answer; provider.send has not yet resolved (accepted).
        expect(runtime.send('USER ANSWER', 'ord-ans', undefined, undefined, {
          queuePlacement: 'front',
          askAnswer: true,
        })).toBe('sent');
        await waitForProviderSendCount(mock.provider, 2);
        await flushDispatch();
        // M1 MUST NOT have been appended before answer was accepted.
        expect(mock.provider.notifyActiveDelegation).not.toHaveBeenCalled();

        // Now accept the answer turn -> M1 is appended strictly AFTER 'answer-accepted'.
        acceptAnswer();
        await vi.waitFor(() => expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1));
        expect(order.indexOf('answer-accepted')).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('append:M1 follow-up')).toBeGreaterThan(order.indexOf('answer-accepted'));
      } finally {
        await runtime.kill().catch(() => {});
      }
    });

    it('rehydrates restoreAppendAfterAsk across restart without leaking it publicly or dropping deferral', async () => {
      const mock = makeMockProvider('claude-code-sdk');
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      mock.provider.hasPendingQuestion = vi.fn(() => true);
      (mock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');

      const sessionKey = 'deck_test_rehydrate_restore_append';
      const runtime1 = new TransportSessionRuntime(mock.provider, sessionKey);
      await runtime1.initialize({ sessionKey });
      expect(runtime1.send('rehydrated human append', 'rehyd-h1', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      })).toBe('queued');
      await runtime1.kill({ preserveTransportQueue: true });

      const runtime2 = new TransportSessionRuntime(mock.provider, sessionKey);
      await runtime2.initialize({ sessionKey });
      try {
        expect(runtime2.rehydratePendingFromStore()).toBe(1);
        const internal = (runtime2 as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages;
        const entry = internal.find((e) => e.clientMessageId === 'rehyd-h1')!;
        expect(entry).toMatchObject({ askQuestionBlocked: true, restoreAppendAfterAsk: true });
        expect(runtime2.pendingEntries.find((e) => e.clientMessageId === 'rehyd-h1')).not.toHaveProperty('restoreAppendAfterAsk');
      } finally {
        await runtime2.kill().catch(() => {});
      }
    });

    it('keeps internal activeTurnDeliveryKind appends with explicit USER origin isolated across initial enqueue, demotion, in-place answer, and restart', async () => {
      const mock = makeMockProvider('claude-code-sdk');
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      let releaseHold!: (v: unknown) => void;
      const deliveredTexts: string[] = [];
      mock.provider.notifyActiveDelegation = vi.fn(async (_sid, notif) => {
        deliveredTexts.push(notif.text);
        if (notif.text === 'hold-flush') {
          return new Promise((resolve) => {
            releaseHold = resolve;
          });
        }
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      });
      (mock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');

      const sessionKey = 'deck_test_internal_user_origin_iso';
      const runtime = new TransportSessionRuntime(mock.provider, sessionKey);
      await runtime.initialize({ sessionKey });
      try {
        expect(runtime.send('turn 1', 'iu-t1')).toBe('sent');
        await waitForProviderSendCount(mock.provider, 1);

        // Hold the active-append flush loop with an unrelated earlier append so iu-staged stays in _pendingMessages.
        expect(runtime.send('hold-flush', 'iu-hold', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        })).toBe('queued');
        await flushDispatch();

        // Existing staged internal append with explicit USER origin before question opens.
        expect(runtime.send('staged internal user', 'iu-staged', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
        })).toBe('queued');

        mock.fireTool('sess-1', { id: 'iu-q1', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Pick?' }] } });

        // 1. Demote existing staged entry while question is open.
        expect(await runtime.appendPendingMessagesToActiveTurn(['iu-staged'], 'iu-try-staged')).toEqual({ status: 'deferred' });
        releaseHold(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
        await flushDispatch();

        // 2. Direct enqueue of internal append with explicit USER origin while question is open.
        expect(runtime.send('direct internal user', 'iu-direct', undefined, undefined, {
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
        })).toBe('queued');

        // Real messageOrigin USER is preserved; private askDeferredInternal marker is set and hidden from public projection.
        const internal = (runtime as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages;
        for (const id of ['iu-staged', 'iu-direct']) {
          const entry = internal.find((e) => e.clientMessageId === id)!;
          expect(entry).toMatchObject({
            askQuestionBlocked: true,
            askDeferredInternal: true,
            messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          });
          expect(entry).not.toHaveProperty('restoreAppendAfterAsk');
          expect(runtime.pendingEntries.find((e) => e.clientMessageId === id)).not.toHaveProperty('askDeferredInternal');
        }

        // After in-place answer (before tool_result), BOTH internal entries MUST stay blocked & deferred.
        runtime.resumeDeferredAppendsAfterAskAnswer('iu-q1');
        expect(runtime.hasPendingAskQuestion()).toBe(false);
        await flushDispatch();
        expect(deliveredTexts).toEqual(['hold-flush']);
        expect(await runtime.appendPendingMessagesToActiveTurn(['iu-staged'], 'iu-after-ans-staged')).toEqual({ status: 'deferred' });
        expect(await runtime.appendPendingMessagesToActiveTurn(['iu-direct'], 'iu-after-ans-direct')).toEqual({ status: 'deferred' });
        expect(deliveredTexts).toEqual(['hold-flush']);

        // Completing the turn drains both cleanly in order.
        mock.fireComplete('sess-1');
        await waitForProviderSendCount(mock.provider, 2);
        const drained = JSON.stringify((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1]);
        expect(drained).toContain('staged internal user');
        expect(drained).toContain('direct internal user');
      } finally {
        await runtime.kill().catch(() => {});
      }
    });

    it('persists askQuestionBlocked and restoreAppendAfterAsk on existing SQLite queueHandoff row, avoids idempotency_conflict on replay, and restores append on resolve without duplicates', async () => {
      const { enqueueResend, drainResend, clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');
      const { deliverTransportResendEntry } = await import('../../src/agent/transport-resend-delivery.js');
      clearAllResend();
      const sessionKey = 'deck_test_handoff_ask_persist';
      const store = getTransportQueueStore();
      store.reset(sessionKey, 'user_clear');

      const mock = makeMockProvider('claude-code-sdk');
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      (mock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');

      const runtime = new TransportSessionRuntime(mock.provider, sessionKey);
      await runtime.initialize({ sessionKey });
      try {
        expect(runtime.send('turn 1', 'ho-t1')).toBe('sent');
        await waitForProviderSendCount(mock.provider, 1);
        mock.fireTool('sess-1', { id: 'ho-q1', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Pick?' }] } });

        // Enqueue durable resend entry as USER APPEND with RAM-only authority token.
        const queued = enqueueResend(sessionKey, {
          text: 'handoff human append',
          commandId: 'ho-m1',
          clientMessageId: 'ho-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          ownerMachineAuthority: 'RAM_ONLY_HANDOFF_SENTINEL',
          queuedAt: Date.now(),
        });
        expect(queued.accepted).toBe(true);

        let delivery: string | undefined;
        let capturedHandoffId = '';
        const drainedCount = await drainResend(
          sessionKey,
          async (entry, ownership) => {
            capturedHandoffId = ownership?.handoffId ?? '';
            delivery = await deliverTransportResendEntry(runtime, entry, ownership);
            return delivery;
          },
        );
        expect(drainedCount).toBe(1);
        expect(delivery).toBe('queued');
        expect(capturedHandoffId).toBeTruthy();

        // Original SQLite row on disk MUST carry askQuestionBlocked + restoreAppendAfterAsk, drop deliveryMode, and keep RAM-only token scrubbed.
        const rawDb = (store as unknown as { db: { prepare: (sql: string) => { get: (...args: unknown[]) => { material_json: string } | undefined } } }).db;
        const diskRow = rawDb.prepare('SELECT material_json FROM queue_private_material WHERE session_name = ? AND client_message_id = ?').get(sessionKey, 'ho-m1')!;
        expect(diskRow.material_json).not.toContain('RAM_ONLY_HANDOFF_SENTINEL');
        expect(diskRow.material_json).not.toContain('ownerMachineAuthority');
        const deferredParsed = JSON.parse(diskRow.material_json);
        expect(deferredParsed).toMatchObject({ askQuestionBlocked: true, restoreAppendAfterAsk: true });
        expect(deferredParsed.deliveryMode).toBeUndefined();
        // Live RAM authority remains readable via readPrivateDispatchMaterial during the same daemon lifetime.
        const liveDeferred = JSON.parse(store.readPrivateDispatchMaterial(sessionKey, 'ho-m1', null)!);
        expect(liveDeferred).toMatchObject({
          askQuestionBlocked: true,
          restoreAppendAfterAsk: true,
          ownerMachineAuthority: 'RAM_ONLY_HANDOFF_SENTINEL',
        });
        expect(store.readSnapshot(sessionKey).pendingMessageEntries.filter((e) => e.clientMessageId === 'ho-m1')).toHaveLength(1);

        // Same clientMessageId enqueueResend replay while deferred MUST NOT hit idempotency_conflict.
        const replayWhileDeferred = enqueueResend(sessionKey, {
          text: 'handoff human append',
          commandId: 'ho-m1',
          clientMessageId: 'ho-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          ownerMachineAuthority: 'RAM_ONLY_HANDOFF_SENTINEL',
          queuedAt: Date.now(),
        });
        expect(replayWhileDeferred.accepted).toBe(true);

        // Simulate restart / rehydrate -> release stale handoff lease, scrub RAM authorities, and rehydrate from SQLite disk.
        await runtime.kill({ preserveTransportQueue: true });
        store.releaseHandoff(sessionKey, capturedHandoffId, ['ho-m1']);
        store.scrubAllMemoryAuthorities();
        const runtime2 = new TransportSessionRuntime(mock.provider, sessionKey);
        await runtime2.initialize({ sessionKey });
        try {
          expect(runtime2.rehydratePendingFromStore()).toBe(1);
          const internal2 = (runtime2 as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages;
          expect(internal2.find((e) => e.clientMessageId === 'ho-m1')).toMatchObject({
            askQuestionBlocked: true,
            restoreAppendAfterAsk: true,
          });
          expect(internal2.find((e) => e.clientMessageId === 'ho-m1')).not.toHaveProperty('ownerMachineAuthority');
          // Resolve question -> clears askQuestionBlocked & restores deliveryMode: 'append' in SQLite and delivers once.
          runtime2.resumeDeferredAppendsAfterAskAnswer('ho-q1');
          const resolvedDiskRow = rawDb.prepare('SELECT material_json FROM queue_private_material WHERE session_name = ? AND client_message_id = ?').get(sessionKey, 'ho-m1');
          if (resolvedDiskRow) {
            const resolvedParsed = JSON.parse(resolvedDiskRow.material_json);
            expect(resolvedParsed.askQuestionBlocked).toBeUndefined();
            expect(resolvedParsed.restoreAppendAfterAsk).toBeUndefined();
            expect(resolvedParsed.deliveryMode).toBe(MEMORY_MCP_SEND_DELIVERY_MODES.APPEND);
            expect(resolvedDiskRow.material_json).not.toContain('RAM_ONLY_HANDOFF_SENTINEL');
          }
          // Same clientMessageId replay after resolution/scrub also does not trigger idempotency_conflict.
          await waitForProviderSendCount(mock.provider, 2);
          expect(JSON.stringify((mock.provider.send as ReturnType<typeof vi.fn>).mock.calls[1])).toContain('handoff human append');
        } finally {
          await runtime2.kill().catch(() => {});
        }
      } finally {
        clearAllResend();
        await runtime.kill().catch(() => {});
      }
    });

    it('keeps idempotent replay exact for omitted, explicit QUEUE, and internal activeTurnDeliveryKind rows across deferral and release while rejecting mutated delivery metadata', async () => {
      const { enqueueResend, drainResend, clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');
      const { deliverTransportResendEntry } = await import('../../src/agent/transport-resend-delivery.js');
      clearAllResend();
      const sessionKey = 'deck_test_ask_replay_exact';
      const store = getTransportQueueStore();
      store.reset(sessionKey, 'user_clear');

      const mock = makeMockProvider('claude-code-sdk');
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      (mock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');

      const runtime = new TransportSessionRuntime(mock.provider, sessionKey);
      await runtime.initialize({ sessionKey });
      try {
        expect(runtime.send('turn 1', 'rex-t1')).toBe('sent');
        await waitForProviderSendCount(mock.provider, 1);
        mock.fireTool('sess-1', { id: 'rex-q1', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Pick?' }] } });

        // 1. Omitted deliveryMode entry -> deferred -> same omitted replay accepted; explicit QUEUE replay rejected.
        expect(enqueueResend(sessionKey, {
          text: 'omitted mode',
          commandId: 'rex-omit',
          clientMessageId: 'rex-omit',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        // 2. Explicit QUEUE entry -> deferred -> same QUEUE replay accepted; omitted replay rejected.
        expect(enqueueResend(sessionKey, {
          text: 'explicit queue',
          commandId: 'rex-queue',
          clientMessageId: 'rex-queue',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        // 3. Internal APPEND + QUEUED_MESSAGE + USER -> deferred -> same replay accepted; mutated MCP_MESSAGE rejected.
        expect(enqueueResend(sessionKey, {
          text: 'internal kind',
          commandId: 'rex-kind',
          clientMessageId: 'rex-kind',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
          queuedAt: Date.now(),
        }).accepted).toBe(true);

        expect(await drainResend(sessionKey, async (entry, ownership) => deliverTransportResendEntry(runtime, entry, ownership))).toBe(3);

        // While deferred: exact replays pass, mutated deliveryMode / activeTurnDeliveryKind conflict!
        expect(enqueueResend(sessionKey, {
          text: 'omitted mode',
          commandId: 'rex-omit',
          clientMessageId: 'rex-omit',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        expect(enqueueResend(sessionKey, {
          text: 'omitted mode',
          commandId: 'rex-omit',
          clientMessageId: 'rex-omit',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
          queuedAt: Date.now(),
        })).toMatchObject({ accepted: false, reason: 'idempotency_conflict' });

        expect(enqueueResend(sessionKey, {
          text: 'explicit queue',
          commandId: 'rex-queue',
          clientMessageId: 'rex-queue',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        expect(enqueueResend(sessionKey, {
          text: 'explicit queue',
          commandId: 'rex-queue',
          clientMessageId: 'rex-queue',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          queuedAt: Date.now(),
        })).toMatchObject({ accepted: false, reason: 'idempotency_conflict' });

        expect(enqueueResend(sessionKey, {
          text: 'internal kind',
          commandId: 'rex-kind',
          clientMessageId: 'rex-kind',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        expect(enqueueResend(sessionKey, {
          text: 'internal kind',
          commandId: 'rex-kind',
          clientMessageId: 'rex-kind',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
          queuedAt: Date.now(),
        })).toMatchObject({ accepted: false, reason: 'idempotency_conflict' });

        // Resolve question while Turn 1 is still active -> human entries clear (QUEUE restored to SQLite!), internal stays isolated.
        runtime.resumeDeferredAppendsAfterAskAnswer('rex-q1');
        expect(enqueueResend(sessionKey, {
          text: 'omitted mode',
          commandId: 'rex-omit',
          clientMessageId: 'rex-omit',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        expect(enqueueResend(sessionKey, {
          text: 'explicit queue',
          commandId: 'rex-queue',
          clientMessageId: 'rex-queue',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        expect(enqueueResend(sessionKey, {
          text: 'internal kind',
          commandId: 'rex-kind',
          clientMessageId: 'rex-kind',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
          queuedAt: Date.now(),
        }).accepted).toBe(false);
        expect(enqueueResend(sessionKey, {
          text: 'internal kind',
          commandId: 'rex-kind',
          clientMessageId: 'rex-kind',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
          queuedAt: Date.now(),
        })).toMatchObject({ accepted: false, reason: 'idempotency_conflict' });
      } finally {
        clearAllResend();
        await runtime.kill().catch(() => {});
      }
    });

    it('accepts exact APPEND retry after FIFO fallback release on non-native provider and accepts preserveTransportRuntimeQueuesToResend after QUEUE retry in memory list', async () => {
      const { enqueueResend, drainResend, clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');
      const { deliverTransportResendEntry } = await import('../../src/agent/transport-resend-delivery.js');
      clearAllResend();
      const store = getTransportQueueStore();

      // Counterexample 1: Original APPEND on a provider WITHOUT native append support.
      const sessionKey1 = 'deck_test_append_fallback_replay';
      store.reset(sessionKey1, 'user_clear');
      const fbMock = makeMockProvider('claude-code-sdk');
      fbMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.UNSUPPORTED;
      fbMock.provider.notifyActiveDelegation = undefined;
      (fbMock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');
      const fbRuntime = new TransportSessionRuntime(fbMock.provider, sessionKey1);
      await fbRuntime.initialize({ sessionKey: sessionKey1 });
      try {
        expect(fbRuntime.send('turn 1', 'fb-t1')).toBe('sent');
        await waitForProviderSendCount(fbMock.provider, 1);
        fbMock.fireTool('sess-1', { id: 'fb-q1', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Pick?' }] } });

        expect(enqueueResend(sessionKey1, {
          text: 'fallback append msg',
          commandId: 'fb-m1',
          clientMessageId: 'fb-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        expect(await drainResend(sessionKey1, async (entry, ownership) => deliverTransportResendEntry(fbRuntime, entry, ownership))).toBe(1);

        // Resolve while Turn 1 is still active -> restoreAppendMode=false keeps effective FIFO (no APPEND deliveryMode).
        fbRuntime.resumeDeferredAppendsAfterAskAnswer('fb-q1');
        const fbInternal = (fbRuntime as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages;
        const fbEntry = fbInternal.find((e) => e.clientMessageId === 'fb-m1')!;
        expect(fbEntry.askQuestionBlocked).toBeUndefined();
        expect(fbEntry.deliveryMode).toBeUndefined();

        // Exact original APPEND retry MUST still be accepted after release; mutated QUEUE MUST conflict; single durable row.
        expect(enqueueResend(sessionKey1, {
          text: 'fallback append msg',
          commandId: 'fb-m1',
          clientMessageId: 'fb-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        expect(enqueueResend(sessionKey1, {
          text: 'fallback append msg',
          commandId: 'fb-m1',
          clientMessageId: 'fb-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
          queuedAt: Date.now(),
        })).toMatchObject({ accepted: false, reason: 'idempotency_conflict' });
        expect(store.readSnapshot(sessionKey1).pendingMessageEntries.filter((e) => e.clientMessageId === 'fb-m1')).toHaveLength(1);
      } finally {
        clearAllResend();
        await fbRuntime.kill().catch(() => {});
      }

      // Counterexample 2: Original QUEUE deferred in handoff -> exact retry populates memory list in original shape
      // -> lease released -> preserveTransportRuntimeQueuesToResend saves deferred runtime shape without rejection.
      const sessionKey2 = 'deck_test_queue_handoff_preserve';
      const store2 = getTransportQueueStore();
      store2.reset(sessionKey2, 'user_clear');
      const qMock = makeMockProvider('claude-code-sdk');
      qMock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      qMock.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      (qMock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');
      const qRuntime = new TransportSessionRuntime(qMock.provider, sessionKey2);
      await qRuntime.initialize({ sessionKey: sessionKey2 });
      try {
        expect(qRuntime.send('turn 1', 'qh-t1')).toBe('sent');
        await waitForProviderSendCount(qMock.provider, 1);
        qMock.fireTool('sess-1', { id: 'qh-q1', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Pick?' }] } });

        expect(enqueueResend(sessionKey2, {
          text: 'handoff queue msg',
          commandId: 'qh-m1',
          clientMessageId: 'qh-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
          queuedAt: Date.now(),
        }).accepted).toBe(true);

        let handoffId = '';
        expect(await drainResend(sessionKey2, async (entry, ownership) => {
          handoffId = ownership?.handoffId ?? '';
          return deliverTransportResendEntry(qRuntime, entry, ownership);
        })).toBe(1);
        expect(handoffId).toBeTruthy();

        // Retry exact original QUEUE while deferred -> populates in-memory resend list with original shape.
        expect(enqueueResend(sessionKey2, {
          text: 'handoff queue msg',
          commandId: 'qh-m1',
          clientMessageId: 'qh-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
          queuedAt: Date.now(),
        }).accepted).toBe(true);

        // Release lease and preserve runtime's deferred shape -> MUST succeed with rejectedCount=0 and single row.
        store2.releaseHandoff(sessionKey2, handoffId, ['qh-m1']);
        const preserved = preserveTransportRuntimeQueuesToResend(sessionKey2, qRuntime, { includeActive: false });
        expect(preserved.rejectedCount).toBe(0);
        expect(store2.readSnapshot(sessionKey2).pendingMessageEntries.filter((e) => e.clientMessageId === 'qh-m1')).toHaveLength(1);

        // Mutated mode against the same id MUST still be rejected.
        expect(enqueueResend(sessionKey2, {
          text: 'handoff queue msg',
          commandId: 'qh-m1',
          clientMessageId: 'qh-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          queuedAt: Date.now(),
        })).toMatchObject({ accepted: false, reason: 'idempotency_conflict' });
      } finally {
        clearAllResend();
        await qRuntime.kill().catch(() => {});
      }
    });

    it('uses the durable lease ask-question policy on second drainResend after exact retry: keeps deferred internal APPEND+QUEUED_MESSAGE on FIFO and restores cleared human APPEND', async () => {
      const { enqueueResend, drainResend, clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');
      const { deliverTransportResendEntry } = await import('../../src/agent/transport-resend-delivery.js');
      clearAllResend();
      const store = getTransportQueueStore();

      // 1. Internal APPEND + QUEUED_MESSAGE deferred in handoff -> exact retry -> release -> preserve -> question answered
      // -> 2nd drainResend MUST deliver through FIFO send() with both isolation flags, NEVER appendExternalMessageToActiveTurn.
      const sessionKey1 = 'deck_test_second_drain_internal';
      store.reset(sessionKey1, 'user_clear');
      const mock1 = makeMockProvider('claude-code-sdk');
      mock1.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock1.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      (mock1.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');
      const runtime1 = new TransportSessionRuntime(mock1.provider, sessionKey1);
      await runtime1.initialize({ sessionKey: sessionKey1 });
      try {
        expect(runtime1.send('turn 1', 'sd-t1')).toBe('sent');
        await waitForProviderSendCount(mock1.provider, 1);
        mock1.fireTool('sess-1', { id: 'sd-q1', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Pick?' }] } });

        expect(enqueueResend(sessionKey1, {
          text: 'internal append retry',
          commandId: 'sd-int-1',
          clientMessageId: 'sd-int-1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
          queuedAt: Date.now(),
        }).accepted).toBe(true);

        let handoffId1 = '';
        expect(await drainResend(sessionKey1, async (entry, ownership) => {
          handoffId1 = ownership?.handoffId ?? '';
          return deliverTransportResendEntry(runtime1, entry, ownership);
        })).toBe(1);

        // Exact retry while deferred must NOT overwrite the durable FIFO isolation policy on next drain.
        expect(enqueueResend(sessionKey1, {
          text: 'internal append retry',
          commandId: 'sd-int-1',
          clientMessageId: 'sd-int-1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          activeTurnDeliveryKind: PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
          queuedAt: Date.now(),
        }).accepted).toBe(true);

        store.releaseHandoff(sessionKey1, handoffId1, ['sd-int-1']);
        expect(preserveTransportRuntimeQueuesToResend(sessionKey1, runtime1, { includeActive: false }).rejectedCount).toBe(0);

        // Answer question in place, then run second drainResend through a spying adapter.
        runtime1.resumeDeferredAppendsAfterAskAnswer('sd-q1');
        expect(runtime1.hasPendingAskQuestion()).toBe(false);
        const spyAppend1 = vi.fn(async () => 'appended' as const);
        const spySend1 = vi.fn(() => 'queued' as const);
        expect(await drainResend(sessionKey1, async (entry, ownership) => (
          deliverTransportResendEntry(
            { appendExternalMessageToActiveTurn: spyAppend1, send: spySend1, hasPendingAskQuestion: () => false },
            entry,
            ownership,
          )
        ))).toBe(1);
        expect(spyAppend1).not.toHaveBeenCalled();
        expect(spySend1).toHaveBeenCalledTimes(1);
        expect(spySend1.mock.calls[0]?.[4]).toMatchObject({
          askQuestionBlocked: true,
          askDeferredInternal: true,
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
        });
        expect(spySend1.mock.calls[0]?.[4]).not.toHaveProperty('deliveryMode');
      } finally {
        clearAllResend();
        await runtime1.kill().catch(() => {});
      }

      // 2. Human APPEND on native-append provider -> deferred in handoff -> exact retry -> release
      // -> cleared via clearAskQuestionDeferred({ restoreAppendMode: true }) -> 2nd drainResend routes through native append.
      const sessionKey2 = 'deck_test_second_drain_human';
      const store2 = getTransportQueueStore();
      store2.reset(sessionKey2, 'user_clear');
      const mock2 = makeMockProvider('claude-code-sdk');
      mock2.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      mock2.provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      (mock2.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');
      const runtime2 = new TransportSessionRuntime(mock2.provider, sessionKey2);
      await runtime2.initialize({ sessionKey: sessionKey2 });
      try {
        expect(runtime2.send('turn 1', 'sdh-t1')).toBe('sent');
        await waitForProviderSendCount(mock2.provider, 1);
        mock2.fireTool('sess-1', { id: 'sdh-q1', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Pick?' }] } });

        expect(enqueueResend(sessionKey2, {
          text: 'human append retry',
          commandId: 'sdh-h1',
          clientMessageId: 'sdh-h1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          queuedAt: Date.now(),
        }).accepted).toBe(true);

        let handoffId2 = '';
        expect(await drainResend(sessionKey2, async (entry, ownership) => {
          handoffId2 = ownership?.handoffId ?? '';
          return deliverTransportResendEntry(runtime2, entry, ownership);
        })).toBe(1);

        // While handoff_inflight, exact retry confirms receipt without re-inserting into memory list.
        expect(enqueueResend(sessionKey2, {
          text: 'human append retry',
          commandId: 'sdh-h1',
          clientMessageId: 'sdh-h1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        // Once lease is released and cleared back to APPEND, a fresh retry populates memory list and routes via native append.
        store2.releaseHandoff(sessionKey2, handoffId2, ['sdh-h1']);
        store2.clearAskQuestionDeferred(sessionKey2, 'sdh-h1', { restoreAppendMode: true }, null);
        expect(enqueueResend(sessionKey2, {
          text: 'human append retry',
          commandId: 'sdh-h1',
          clientMessageId: 'sdh-h1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          queuedAt: Date.now(),
        }).accepted).toBe(true);

        const spyAppend2 = vi.fn(async () => 'appended' as const);
        const spySend2 = vi.fn(() => 'queued' as const);
        expect(await drainResend(sessionKey2, async (entry, ownership) => (
          deliverTransportResendEntry(
            { appendExternalMessageToActiveTurn: spyAppend2, send: spySend2, hasPendingAskQuestion: () => false },
            entry,
            ownership,
          )
        ))).toBe(1);
        expect(spyAppend2).toHaveBeenCalledTimes(1);
        expect(spySend2).not.toHaveBeenCalled();
      } finally {
        clearAllResend();
        await runtime2.kill().catch(() => {});
      }
    });

    it('keeps live runtime ownership on exact retry of a handoff_inflight deferred entry so completion does not block subsequent resends', async () => {
      const { enqueueResend, drainResend, getResendEntries, clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');
      const { deliverTransportResendEntry } = await import('../../src/agent/transport-resend-delivery.js');
      clearAllResend();
      const sessionKey = 'deck_test_retry_handoff_no_requeue';
      const store = getTransportQueueStore();
      store.reset(sessionKey, 'user_clear');

      const mock = makeMockProvider('claude-code-sdk');
      mock.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      const appendedTexts: string[] = [];
      mock.provider.notifyActiveDelegation = vi.fn(async (_sid, notif) => {
        appendedTexts.push(notif.text);
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      });
      (mock.provider as { resolvePendingQuestion?: () => 'resolved' }).resolvePendingQuestion = vi.fn(() => 'resolved');
      const runtime = new TransportSessionRuntime(mock.provider, sessionKey);
      await runtime.initialize({ sessionKey });
      try {
        expect(runtime.send('turn 1', 'rh-t1')).toBe('sent');
        await waitForProviderSendCount(mock.provider, 1);
        mock.fireTool('sess-1', { id: 'rh-q1', name: 'AskUserQuestion', status: 'running', input: { questions: [{ question: 'Pick?' }] } });

        // Enqueue and hand off M1 while Q1 is open (stays handoff_inflight owned by runtime).
        expect(enqueueResend(sessionKey, {
          text: 'M1 deferred append',
          commandId: 'rh-m1',
          clientMessageId: 'rh-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        expect(await drainResend(sessionKey, async (entry, ownership) => deliverTransportResendEntry(runtime, entry, ownership))).toBe(1);
        expect(getResendEntries(sessionKey)).toHaveLength(0);

        // Exact retry of live-owned M1 MUST be accepted WITHOUT re-inserting into the in-memory resend list!
        expect(enqueueResend(sessionKey, {
          text: 'M1 deferred append',
          commandId: 'rh-m1',
          clientMessageId: 'rh-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        expect(getResendEntries(sessionKey)).toHaveLength(0);

        // Mutated retry of live-owned M1 MUST still be rejected with idempotency_conflict.
        expect(enqueueResend(sessionKey, {
          text: 'M1 deferred append',
          commandId: 'rh-m1',
          clientMessageId: 'rh-m1',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
          queuedAt: Date.now(),
        })).toMatchObject({ accepted: false, reason: 'idempotency_conflict' });

        // Answer Q1 -> M1 delivers exactly once (with delivery tombstone).
        runtime.resumeDeferredAppendsAfterAskAnswer('rh-q1');
        await vi.waitFor(() => expect(appendedTexts).toEqual(['M1 deferred append']));
        expect(store.hasDeliveryTombstone(sessionKey, 'rh-m1')).toBe(true);

        // Subsequent new resend M2 MUST drain cleanly without being blocked by M1.
        expect(enqueueResend(sessionKey, {
          text: 'M2 fresh message',
          commandId: 'rh-m2',
          clientMessageId: 'rh-m2',
          messageOrigin: CHAT_MESSAGE_ORIGINS.USER,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          queuedAt: Date.now(),
        }).accepted).toBe(true);
        const deliveredIds: string[] = [];
        expect(await drainResend(sessionKey, async (entry) => {
          deliveredIds.push(entry.clientMessageId ?? '');
          return 'sent';
        })).toBe(1);
        expect(deliveredIds).toEqual(['rh-m2']);
        expect(appendedTexts).toEqual(['M1 deferred append']);
      } finally {
        clearAllResend();
        await runtime.kill().catch(() => {});
      }
    });
  });
});
