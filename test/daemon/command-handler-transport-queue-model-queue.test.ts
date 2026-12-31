import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_IDENTITY_SESSION_MAX_CHARS } from '../../shared/session-identity.js';
import { PendingQuestionRegistry } from '../../src/agent/pending-question-registry.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID } from '../../shared/ack-protocol.js';
import {
  ASK_ANSWER_ACK_ERRORS,
  ASK_ANSWER_COMMAND,
  ASK_ANSWER_DELIVERY,
  ASK_CANCEL_COMMAND,
  ASK_CANCEL_OUTCOMES,
  ASK_CANCEL_OUTCOME_FIELD,
} from '../../shared/ask-answer.js';
import { DAEMON_USER_NOTICE_CODE } from '../../shared/daemon-user-notices.js';
import { SESSION_MODEL_CONTROL_ERROR } from '../../shared/session-model-control.js';
import { TRANSPORT_SESSION_AGENT_TYPES } from '../../shared/agent-types.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import {
  TRANSPORT_QUEUE_APPEND_MAX_ENTRIES,
  TRANSPORT_QUEUE_COMMANDS,
} from '../../shared/transport-queue-types.js';
import {
  SESSION_CANCEL_IDLE_DECISION_REASON,
  SESSION_CONTROL_TIMELINE_REASON_USER_CANCEL,
  SESSION_CONTROL_TIMELINE_STATE_STOPPING,
} from '../../shared/session-control-commands.js';
import {
  isAuthoritativeCleanIdlePayload,
  isAuthoritativeIdlePayloadShape,
} from '../../shared/session-activity-types.js';
import {
  MEMORY_MCP_PROVIDER_ID,
  MEMORY_MCP_PROVIDER_IDS,
  MEMORY_MCP_PROVIDER_STATUS_REASON,
  MEMORY_MCP_STATUS,
  MEMORY_MCP_TOOL_FAMILY,
  MEMORY_WS,
} from '../../shared/memory-ws.js';
import { MEMORY_MANAGEMENT_CONTEXT_FIELD } from '../../shared/memory-management-context.js';
import { LEGACY_DAEMON_LOCAL_USER_ID } from '../../shared/memory-namespace.js';
import { computeMemoryFingerprint } from '../../shared/memory-fingerprint.js';
import { createIsolatedSharedContextDb, cleanupIsolatedSharedContextDb } from '../util/shared-context-db.js';
import { clearCapabilityAuthorizationKeys, setCapabilityAuthority } from '../../src/capability/capability-authorization.js';
import { MEMORY_MANAGEMENT_ERROR_CODES } from '../../shared/memory-management.js';
import { MEMORY_FEATURE_CONFIG_MSG, MEMORY_FEATURE_FLAGS_BY_NAME, memoryFeatureFlagEnvKey } from '../../shared/feature-flags.js';
import {
  MEMORY_MCP_DISABLED_FLAGS,
  MEMORY_MCP_SEND_DELIVERY_MODES,
  MEMORY_MCP_TOOL_NAMES,
} from '../../shared/memory-mcp-contracts.js';
import { TIMELINE_DETAIL_ERROR_REASONS, TIMELINE_HISTORY_ERROR_REASONS, TIMELINE_REQUEST_ERROR_REASONS } from '../../shared/timeline-history-errors.js';
import { TIMELINE_PAYLOAD_BUDGET_BYTES } from '../../shared/timeline-payload-budget.js';
import {
  PREFERENCE_CONTEXT_START,
  PREFERENCE_FEATURE_ENV_KEY,
  PREFERENCE_IDEMPOTENCY_PREFIX,
  PREFERENCE_MCP_IDEMPOTENCY_PREFIX,
  PREFERENCE_INGEST_OBSERVATION_CLASS,
  PREFERENCE_INGEST_OBSERVATION_STATE,
  PREFERENCE_INGEST_ORIGIN,
  PREFERENCE_INGEST_SCOPE,
} from '../../shared/preference-ingest.js';
import { TIMELINE_CURSOR_DIRECTIONS, TIMELINE_MESSAGES, TIMELINE_RESPONSE_STATUS, TIMELINE_RESPONSE_SOURCES } from '../../shared/timeline-protocol.js';
import { TRANSPORT_MSG } from '../../shared/transport-events.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../shared/hermes-agent.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import { DEFAULT_CLAUDE_CODE_MODEL_ID } from '../../src/shared/models/options.js';
import { RETIRED_SUPERVISION_EXECUTION_AUDIT_READY_MARKER } from '../../shared/supervision-config.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { ALIAS_LEGEND_DIRECTIVE, buildAliasLegendLine } from '../../shared/alias-types.js';
import { buildAliasSendAudit } from '../../src/daemon/alias-audit.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import type { TransportProvider } from '../../src/agent/transport-provider.js';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import { resetMemoryFeatureConfigStoreForTests } from '../../src/store/memory-feature-config-store.js';
import {
  clearProcessSharedMachineAuthoritiesForTests,
  readProcessSharedMachineAuthority,
} from '../../src/daemon/shared-machine-authority-context.js';
import logger from '../../src/util/logger.js';


vi.mock('../../src/store/session-store.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createSessionStoreMock());
vi.mock('../../src/agent/session-manager.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createSessionManagerMock());
vi.mock('../../src/agent/tmux.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createTmuxMock());
vi.mock('../../src/router/message-router.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createMessageRouterMock());
vi.mock('../../src/daemon/terminal-streamer.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createTerminalStreamerMock());
vi.mock('../../src/daemon/timeline-emitter.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createTimelineEmitterMock());
vi.mock('../../src/daemon/timeline-store.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createTimelineStoreMock());
vi.mock('../../src/daemon/timeline-history-pool.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createTimelineHistoryPoolMock());
vi.mock('../../src/daemon/subsession-manager.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createSubsessionManagerMock());
vi.mock('../../src/daemon/p2p-orchestrator.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createP2pOrchestratorMock());
vi.mock('../../src/daemon/repo-handler.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createRepoHandlerMock());
vi.mock('../../src/daemon/file-transfer-handler.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createFileTransferHandlerMock());
vi.mock('../../src/daemon/provider-sessions.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createProviderSessionsMock());
vi.mock('../../src/daemon/session-list.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createSessionListMock());
vi.mock('../../src/agent/qwen-runtime-config.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createQwenRuntimeConfigMock());
vi.mock('../../src/agent/codex-runtime-config.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createCodexRuntimeConfigMock());
vi.mock('../../src/agent/provider-registry.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createProviderRegistryMock());
vi.mock('../../src/daemon/cc-presets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/daemon/cc-presets.js')>()),
  ...(await import('./helpers/command-handler-transport-queue-harness.js')).createCcPresetsOverrides(),
}));
vi.mock('../../src/context/memory-search.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createMemorySearchMock());
vi.mock('../../src/store/context-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/store/context-store.js')>()),
  ...(await import('./helpers/command-handler-transport-queue-harness.js')).createContextStoreOverrides(),
}));
vi.mock('../../src/store/context-store-worker-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/store/context-store-worker-client.js')>();
  const { buildContextStoreOpHandlers } = await import('../../src/store/context-store-op-handlers.js');
  let handlers: Map<string, (args: unknown[]) => unknown> | null = null;
  const dispatch = (op: string, args: unknown[] = []): unknown => {
    if (!handlers) handlers = buildContextStoreOpHandlers().handlers;
    const handler = handlers.get(op);
    if (!handler) throw new Error(`no in-process handler for op: ${op}`);
    return handler(args);
  };
  const fakeClient = {
    get isReady() { return false; },
    async run(op: string, args: unknown[] = []) { return dispatch(op, args); },
    fireAndForget(op: string, args: unknown[] = []) { dispatch(op, args); },
    fireAndForgetCount: 0,
  };
  return {
    ...actual,
    getContextStoreClient: () => fakeClient,
  };
});
vi.mock('../../src/util/logger.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createLoggerMock());
vi.mock('../../src/util/imc-dir.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createImcDirMock());
vi.mock('../../src/daemon/supervision-broker.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createSupervisionBrokerMock());
const agentSkillsTestGate = vi.hoisted(() => ({
  next: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../../src/daemon/agent-skills.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon/agent-skills.js')>();
  return {
    ...actual,
    expandAgentSkillReferences: async (...args: Parameters<typeof actual.expandAgentSkillReferences>) => {
      const gate = agentSkillsTestGate.next;
      if (gate) {
        agentSkillsTestGate.next = undefined;
        await gate();
      }
      return actual.expandAgentSkillReferences(...args);
    },
  };
});
vi.mock('../../src/daemon/supervision-automation.js', async () =>
  (await import('./helpers/command-handler-transport-queue-harness.js')).createSupervisionAutomationMock());

import {
  handleWebCommand,
  listSessionModelsNow,
  switchSessionModelNow,
  resetSessionCommandDedupForTests,
  resetAskAnswerLedgerForTests,
  recordSurfacedAskQuestionForTests,
  switchSessionThinkingNow,
  restartSessionNow,
  __invalidateTransportListModelsCacheForTests,
  __resetTransportListModelsCacheForTests,
  __resolveTransportListModelsCacheTtlMsForTests,
} from '../../src/daemon/command-handler.js';
import {
  SUPERVISION_AUTOMATION_POOL_GATE_REASONS,
  buildSupervisionPoolGateGuidance,
} from '../../shared/supervision-execution-pool.js';
import { getDefaultTimelineDetailStore } from '../../src/daemon/timeline-detail-store.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import { TimelinePreferredReadError, timelineStore } from '../../src/daemon/timeline-store.js';
import {
  clearAllTransportQueueRevisions,
} from '../../src/daemon/transport-queue-revision.js';
import {
  wireProviderToRelay,
  __testing__ as transportRelayTesting,
} from '../../src/daemon/transport-relay.js';
import {
  getTransportQueueStore,
  resetTransportQueueStoreForTests,
  SESSION_COMMAND_LEDGER_TTL_MS,
  TransportQueueStore,
} from '../../src/daemon/transport-queue-store.js';


import {
  harnessMocks,
  flushAsync,
  sleep,
  waitForAsync,
  timelineEvent,
  enableMemoryFoundationFlags,
  enablePreferenceFeature,
  enableMdIngestFeature,
  localMemoryManagementContext,
  makeRuntimeProvider,
  emptyMemorySearchResult,
  firstInvocationOrder,
  createTransportQueueSuiteContext,
} from './helpers/command-handler-transport-queue-harness.js';

const {
  getSessionMock,
  upsertSessionMock,
  getTransportRuntimeMock,
  emitMock,
  launchTransportSessionMock,
  relaunchSessionWithSettingsMock,
  stopTransportRuntimeSessionMock,
  resizeSessionMock,
  terminalSubscribeMock,
  terminalRequestSnapshotMock,
  supervisionDecideMock,
  queueTaskIntentMock,
  warnExecutionPoolUnconfiguredMock,
  cancelForUserStopMock,
  registerTaskIntentMock,
  applySnapshotUpdateMock,
  updateQueuedTaskIntentMock,
  removeQueuedTaskIntentMock,
  getQwenRuntimeConfigMock,
  getCodexRuntimeConfigMock,
  searchLocalMemoryMock,
  searchLocalMemoryAuthorizedMock,
  searchLocalMemorySemanticMock,
  getProcessedProjectionStatsMock,
  queryPendingContextEventsMock,
  queryProcessedProjectionsMock,
  recordMemoryHitsMock,
  listContextObservationsMock,
  deleteContextObservationMock,
  updateContextObservationTextMock,
  ensureContextNamespaceMock,
  promoteContextObservationMock,
  writeContextObservationMock,
  historyWorkerDispatchMock,
  shouldUseHistoryWorkerMock,
  getProviderMock,
  ensureProviderConnectedMock,
  getPresetModelCatalogMock,
  getPresetMock,
  getHermesPresetTransportConfigMock,
  getOpencodePresetTransportConfigMock,
  loadPresetsMock,
  lookupAttachmentMock,
  buildSessionListMock,
  timelineEmitterListeners,
} = harnessMocks;

describe('handleWebCommand transport queue behavior (resend, session_model & queue)', () => {
  const suiteCtx = createTransportQueueSuiteContext({
    resetMemoryFeatureConfigStoreForTests,
    resetTransportListModelsCacheForTests: __resetTransportListModelsCacheForTests,
    clearAllTransportQueueRevisions,
    resetTransportQueueStoreForTests,
    clearTimelineDetailStore: () => getDefaultTimelineDetailStore().clear(),
  });
  const { serverLink, hasTimelineReply, waitForTimelineReplies } = suiteCtx;

  beforeEach(() => suiteCtx.setupBeforeEach());
  afterEach(() => suiteCtx.setupAfterEach());

  it('passes the raw user message to transport runtime assembly without client-side context shaping', async () => {
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'review the latest patch',
      commandId: 'cmd-parity',
    }, serverLink as any);
    await flushAsync();

    expect(transportSend).toHaveBeenCalledTimes(1);
    expect(transportSend).toHaveBeenCalledWith('review the latest patch', 'cmd-parity');
    expect(typeof transportSend.mock.calls[0][0]).toBe('string');
  });

  it('does not short-circuit transport identity questions in the daemon', async () => {
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '你在用什么模型',
      commandId: 'cmd-identity',
    }, serverLink as any);
    await flushAsync();

    expect(transportSend).toHaveBeenCalledWith('你在用什么模型', 'cmd-identity');
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      { text: '你在用什么模型', allowDuplicate: true, commandId: 'cmd-identity', clientMessageId: 'cmd-identity' },
      expect.objectContaining({ eventId: 'transport-user:cmd-identity' }),
    );
    expect(emitMock).not.toHaveBeenCalledWith(
      'deck_transport_brain',
      'assistant.text',
      expect.objectContaining({ text: expect.any(String), streaming: false }),
      expect.anything(),
    );
  });

  it('carries the alias audit anchor into the offline resend queue', async () => {
    // The offline branch enqueued the expanded providerText (the SECRET) but no
    // anchor, so on reconnect the provider received the alias value while the
    // timeline recorded nothing about what had been delivered.
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();

    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      providerId: 'claude-code-sdk',
      state: 'idle',
    });
    getTransportRuntimeMock.mockReturnValue(undefined);

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'offline ;;(host)',
      commandId: 'cmd-offline-alias',
      resolvedAliases: { host: 'prod.example.com' },
      resolvedAliasNotes: { host: 'read replica only' },
    }, serverLink as any);
    await flushAsync();

    const entry = getResendEntries('deck_transport_brain')
      .find((e) => e.commandId === 'cmd-offline-alias');
    expect(entry).toBeDefined();
    // The expanded copy rides for delivery …
    expect(entry?.providerText).toContain('prod.example.com');
    // … and so does the anchor that makes that delivery auditable.
    expect(entry?.aliasAudit?.names).toEqual(['host']);
    expect(entry?.aliasAudit?.resolvedHash).toMatch(/^[0-9a-f]{64}$/);
    // Anchor stays plaintext-free.
    expect(JSON.stringify(entry?.aliasAudit)).not.toContain('prod.example.com');
    expect(JSON.stringify(entry?.aliasAudit)).not.toContain('read replica only');
  });

  it('carries the numbered-upload reminder through the offline resend queue', async () => {
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      providerId: 'claude-code-sdk',
      state: 'idle',
    });
    getTransportRuntimeMock.mockReturnValue(undefined);
    lookupAttachmentMock.mockReturnValue({
      id: 'offline.png',
      daemonPath: '/tmp/offline.png',
      source: 'upload',
      expiresAt: Date.now() + 60_000,
    });
    const text = '#1:(/tmp/offline.png) inspect #1';

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text,
      commandId: 'cmd-offline-upload-retention',
    }, serverLink as any);
    await flushAsync();

    const entry = getResendEntries('deck_transport_brain')
      .find((candidate) => candidate.commandId === 'cmd-offline-upload-retention');
    expect(entry).toMatchObject({
      text,
      messagePreamble: '#1 expires in 24h. Copy only if necessary.',
    });
    const userMessages = emitMock.mock.calls.filter(([session, type, payload]) => (
      session === 'deck_transport_brain'
      && type === 'user.message'
      && (payload as { commandId?: string } | undefined)?.commandId === 'cmd-offline-upload-retention'
    ));
    expect(userMessages).toHaveLength(0);
  });

  it('carries the anchor on the missing-providerSessionId branch too', async () => {
    // The no-runtime branch had a test; this one did not, so deleting its
    // anchor wiring would not have gone red.
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();

    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      providerId: 'claude-code-sdk',
      state: 'idle',
    });
    // Runtime exists but has no provider session id yet.
    getTransportRuntimeMock.mockReturnValue({ providerSessionId: undefined, send: vi.fn(() => 'sent') });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'no-sid ;;(host)',
      commandId: 'cmd-missing-sid-alias',
      resolvedAliases: { host: 'prod.example.com' },
    }, serverLink as any);
    await flushAsync();

    const entry = getResendEntries('deck_transport_brain')
      .find((e) => e.commandId === 'cmd-missing-sid-alias');
    expect(entry).toBeDefined();
    expect(entry?.providerText).toContain('prod.example.com');
    expect(entry?.aliasAudit?.names).toEqual(['host']);
    expect(JSON.stringify(entry?.aliasAudit)).not.toContain('prod.example.com');
  });

  it('queues sends for resend when the transport runtime has not connected yet', async () => {
    // Reset module state between tests — the queue lives in module scope.
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();

    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      providerId: 'claude-code-sdk',
      state: 'idle',
    });
    // No runtime yet — provider is still reconnecting.
    getTransportRuntimeMock.mockReturnValue(undefined);

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'first msg while offline',
      commandId: 'cmd-offline-1',
    }, serverLink as any);
    await flushAsync();

    // 1. Command is accepted, NOT errored — we queued it, we didn't drop it.
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'command.ack',
      { commandId: 'cmd-offline-1', status: 'accepted' },
    );
    expect(serverLink.send).toHaveBeenCalledWith({
      type: 'command.ack',
      commandId: 'cmd-offline-1',
      status: 'accepted',
      session: 'deck_transport_brain',
    });
    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain');
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'claude-code-sdk',
      projectName: 'transport',
    }));

    // 2. NO user.message timeline event — the agent hasn't seen this message
    //    yet, it's sitting in the daemon's resend queue. Emitting a
    //    user.message here would lie to the timeline: committed rows mean
    //    "the agent saw this". The optimistic pending bubble on the web
    //    client stays in its "sending" state, and the real user.message
    //    event fires on drain when runtime.send() actually dispatches.
    expect(emitMock).not.toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      expect.anything(),
      expect.anything(),
    );

    // 3. A memory-excluded info message explains the queued state.
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'assistant.text',
      expect.objectContaining({
        text: expect.stringContaining('Agent claude-code-sdk is restoring'),
        streaming: false,
        memoryExcluded: true,
      }),
      expect.objectContaining({ source: 'daemon' }),
    );

    // 4. session.state reports the queued entry so the UI can surface pending count.
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({
        state: 'queued',
        pendingMessageEntries: [
          expect.objectContaining({ commandId: 'cmd-offline-1', clientMessageId: expect.any(String), text: 'first msg while offline' }),
        ],
        queueEpoch: expect.any(String),
        queueAuthorityId: expect.any(String),
      }),
      expect.objectContaining({ source: 'daemon' }),
    );
    const offlineStateCall = emitMock.mock.calls.find((call) => (
      call[0] === 'deck_transport_brain'
      && call[1] === 'session.state'
      && (call[2] as { pendingMessageEntries?: unknown[] }).pendingMessageEntries?.some((entry) => (
        (entry as { commandId?: string }).commandId === 'cmd-offline-1'
      ))
    ));
    const offlineEntry = ((offlineStateCall?.[2] as { pendingMessageEntries?: Array<{ clientMessageId?: string; commandId?: string }> } | undefined)?.pendingMessageEntries ?? [])
      .find((entry) => entry.commandId === 'cmd-offline-1');
    expect(offlineEntry?.clientMessageId).toEqual(expect.any(String));
    expect(offlineEntry?.clientMessageId).not.toBe('cmd-offline-1');
    expect(offlineStateCall?.[2]).toHaveProperty('pendingCount', 1);
    expect(offlineStateCall?.[2]).not.toHaveProperty('pendingMessages');

    // 5. The entry is actually sitting in the resend queue for later drain.
    expect(getResendEntries('deck_transport_brain')).toEqual([
      expect.objectContaining({ text: 'first msg while offline', commandId: 'cmd-offline-1' }),
    ]);

    // A second offline send accumulates.
    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'second msg while offline',
      commandId: 'cmd-offline-2',
    }, serverLink as any);
    await flushAsync();

    expect(getResendEntries('deck_transport_brain').map((e) => e.commandId)).toEqual([
      'cmd-offline-1',
      'cmd-offline-2',
    ]);

    // Cleanup so later tests start from empty state.
    clearAllResend();
  });

  it('queues SDK sends by agentType when runtimeType has not propagated yet', async () => {
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();

    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'agy-sdk',
      providerId: 'agy-sdk',
      state: 'idle',
    });
    getTransportRuntimeMock.mockReturnValue(undefined);

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'hello before runtimeType propagated',
      commandId: 'cmd-missing-runtime-type-model',
    }, serverLink as any);
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'command.ack',
      { commandId: 'cmd-missing-runtime-type-model', status: 'accepted' },
    );
    expect(emitMock).not.toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      expect.anything(),
      expect.anything(),
    );
    expect(getResendEntries('deck_transport_brain')).toEqual([
      expect.objectContaining({ text: 'hello before runtimeType propagated', commandId: 'cmd-missing-runtime-type-model' }),
    ]);

    clearAllResend();
  });

  it('executes /clear even when transport runtime is missing instead of queuing it for resend', async () => {
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();

    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: AGY_SDK_PROVIDER_ID,
      providerId: AGY_SDK_PROVIDER_ID,
      runtimeType: 'transport',
      state: 'idle',
    });
    getTransportRuntimeMock.mockReturnValue(undefined);

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/clear',
      commandId: 'cmd-missing-runtime-clear',
    }, serverLink as any);
    await flushAsync();

    expect(getResendEntries('deck_transport_brain')).toHaveLength(0);
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      fresh: true,
    }));

    clearAllResend();
  });

  it('persists a transport error record when subsession.start fails before runtime creation', async () => {
    launchTransportSessionMock.mockRejectedValueOnce(new Error('provider bootstrap failed'));

    handleWebCommand({
      type: 'subsession.start',
      id: 'cursor_fail',
      sessionType: 'cursor-headless',
      cwd: '/tmp/project',
      parentSession: 'deck_proj_brain',
      requestedModel: 'gpt-5.4',
    }, serverLink as any);
    await flushAsync();

    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_cursor_fail',
      agentType: 'cursor-headless',
      projectDir: '/tmp/project',
      runtimeType: 'transport',
      providerId: 'cursor-headless',
      state: 'error',
      parentSession: 'deck_proj_brain',
      requestedModel: 'gpt-5.4',
      userCreated: true,
    }));
    expect(emitMock).toHaveBeenCalledWith(
      'deck_sub_cursor_fail',
      'session.state',
      expect.objectContaining({ state: 'error', error: 'provider bootstrap failed' }),
      expect.objectContaining({ source: 'daemon' }),
    );
  });

  it('starts a fresh grok-sdk sub-session with exact parent project identity', async () => {
    getSessionMock.mockImplementation((name: string) => name === 'deck_parent_brain'
      ? { name, projectName: 'parent-project' }
      : undefined);

    handleWebCommand({
      type: 'subsession.start',
      id: 'grok_child',
      sessionType: 'grok-sdk',
      cwd: '/tmp/project',
      parentSession: 'deck_parent_brain',
      requestedModel: 'grok-build',
    }, serverLink as any);
    await flushAsync();

    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_grok_child',
      projectName: 'parent-project',
      agentType: 'grok-sdk',
      projectDir: '/tmp/project',
      parentSession: 'deck_parent_brain',
      requestedModel: 'grok-build',
      fresh: true,
      userCreated: true,
    }));
  });

  it('starts a fresh agy-sdk sub-session with exact parent project identity', async () => {
    getSessionMock.mockImplementation((name: string) => name === 'deck_parent_brain'
      ? { name, projectName: 'parent-project' }
      : undefined);

    handleWebCommand({
      type: 'subsession.start',
      id: 'agy_child',
      sessionType: AGY_SDK_PROVIDER_ID,
      cwd: '/tmp/project',
      parentSession: 'deck_parent_brain',
      requestedModel: 'gemini-2.5-pro',
    }, serverLink as any);
    await flushAsync();

    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_agy_child',
      projectName: 'parent-project',
      agentType: AGY_SDK_PROVIDER_ID,
      projectDir: '/tmp/project',
      parentSession: 'deck_parent_brain',
      requestedModel: 'gemini-2.5-pro',
      fresh: true,
      userCreated: true,
    }));
  });

  it('preserves a persisted sub-session effort when relaunch omits thinking', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_parent_brain') return { name, projectName: 'parent-project' };
      if (name === 'deck_sub_effort_child') {
        return {
          name,
          projectName: 'parent-project',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          state: 'stopped',
          effort: 'medium',
        };
      }
      return undefined;
    });

    handleWebCommand({
      type: 'subsession.start',
      id: 'effort_child',
      sessionType: 'codex-sdk',
      cwd: '/tmp/project',
      parentSession: 'deck_parent_brain',
    }, serverLink as any);
    await flushAsync();

    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sub_effort_child',
      agentType: 'codex-sdk',
      effort: 'medium',
      fresh: true,
    }));
  });

  it('starts no legacy supervision run for a Brain on a pairs-engine project', async () => {
    const { clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    try {
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        projectName: 'transport',
        role: 'brain',
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        providerId: 'claude-code-sdk',
        state: 'idle',
        transportConfig: {
          supervision: {
            mode: 'supervised_audit',
            backend: 'codex-sdk',
            model: 'gpt-5.4',
            timeoutMs: 12_000,
            promptVersion: 'supervision_decision_v1',
            maxParseRetries: 1,
          },
        },
      });
      getTransportRuntimeMock.mockReturnValue(undefined);
      handleWebCommand({
        type: 'session.send',
        session: 'deck_transport_brain',
        text: 'implement the export feature',
        commandId: 'cmd-pairs-brain',
      }, serverLink as any);
      await flushAsync();
      expect(queueTaskIntentMock).not.toHaveBeenCalledWith('deck_transport_brain', 'cmd-pairs-brain', expect.anything(), expect.anything());
      expect(registerTaskIntentMock).not.toHaveBeenCalledWith('deck_transport_brain', 'cmd-pairs-brain', expect.anything(), expect.anything());
    } finally {
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
      clearAllResend();
    }
  });

  it('treats transport runtimes without a provider session id as unavailable', async () => {
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: null,
      send: vi.fn(() => {
        throw new Error('TransportSessionRuntime not initialized — call initialize() first');
      }),
      pendingCount: 0,
      pendingMessages: [],
    });

    // Reset the resend queue so entries from earlier tests don't leak in.
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'hello after restart',
      commandId: 'cmd-stale-runtime',
    }, serverLink as any);
    await flushAsync();

    // New behavior: the runtime-without-providerSessionId branch auto-resumes
    // instead of erroring. The user message is preserved, enqueued for
    // redelivery, and the command ack is `accepted` (not `error`) so the UI
    // doesn't stay stuck in a "failed send" state.
    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain');
    // No user.message emission on the stale-runtime queue path either —
    // the message is only in daemon memory, not yet re-dispatched. The
    // drain helper (launchTransportSession / restoreTransportSessions)
    // emits user.message when runtime.send() returns 'sent'.
    expect(emitMock).not.toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      expect.anything(),
      expect.anything(),
    );
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'assistant.text',
      expect.objectContaining({
        text: expect.stringContaining('will auto-resend'),
        streaming: false,
        memoryExcluded: true,
      }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({
        state: 'queued',
        pendingMessageEntries: [
          expect.objectContaining({ commandId: 'cmd-stale-runtime', clientMessageId: expect.any(String), text: 'hello after restart' }),
        ],
        queueEpoch: expect.any(String),
        queueAuthorityId: expect.any(String),
      }),
      expect.objectContaining({ source: 'daemon' }),
    );
    const staleRuntimeStateCall = emitMock.mock.calls.find((call) => (
      call[0] === 'deck_transport_brain'
      && call[1] === 'session.state'
      && (call[2] as { pendingMessageEntries?: unknown[] }).pendingMessageEntries?.some((entry) => (
        (entry as { commandId?: string }).commandId === 'cmd-stale-runtime'
      ))
    ));
    const staleRuntimeEntry = ((staleRuntimeStateCall?.[2] as { pendingMessageEntries?: Array<{ clientMessageId?: string; commandId?: string }> } | undefined)?.pendingMessageEntries ?? [])
      .find((entry) => entry.commandId === 'cmd-stale-runtime');
    expect(staleRuntimeEntry?.clientMessageId).toEqual(expect.any(String));
    expect(staleRuntimeEntry?.clientMessageId).not.toBe('cmd-stale-runtime');
    expect(staleRuntimeStateCall?.[2]).toHaveProperty('pendingCount', 1);
    expect(staleRuntimeStateCall?.[2]).not.toHaveProperty('pendingMessages');
    expect(serverLink.send).toHaveBeenCalledWith({
      type: 'command.ack',
      commandId: 'cmd-stale-runtime',
      status: 'accepted',
      session: 'deck_transport_brain',
    });
    // The entry sits in the resend queue until the resumed runtime drains it.
    expect(getResendEntries('deck_transport_brain')).toEqual([
      expect.objectContaining({ text: 'hello after restart', commandId: 'cmd-stale-runtime' }),
    ]);
    clearAllResend();
  });

  it('acks an in-flight settings restart send before waiting to deliver the first transport message', async () => {
    let restartResolved = false;
    let resolveRestart: (() => void) | null = null;
    relaunchSessionWithSettingsMock.mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveRestart = () => {
          restartResolved = true;
          resolve();
        };
      }),
    );
    getSessionMock.mockImplementation(() => ({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: restartResolved ? 'claude-code-sdk' : 'claude-code',
      runtimeType: restartResolved ? 'transport' : 'process',
      state: 'idle',
    }));
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockImplementation(() => (
      restartResolved ? { providerSessionId: 'route-transport', send: transportSend, pendingCount: 0 } : undefined
    ));

    handleWebCommand({ type: 'session.restart', sessionName: 'deck_transport_brain', agentType: 'claude-code-sdk' }, serverLink as any);
    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'after restart', commandId: 'cmd-after-restart' }, serverLink as any);

    await flushAsync();
    expect(transportSend).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-after-restart', status: 'accepted' });

    resolveRestart?.();
    await flushAsync();
    await flushAsync();

    expect(transportSend).toHaveBeenCalledWith('after restart', 'cmd-after-restart');
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      { text: 'after restart', allowDuplicate: true, commandId: 'cmd-after-restart', clientMessageId: 'cmd-after-restart' },
      expect.objectContaining({ eventId: 'transport-user:cmd-after-restart' }),
    );
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-after-restart', status: 'accepted' });
  });

  it('applies live transport-config updates to the daemon session store', async () => {
    const updatedRecord = {
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'running',
      transportConfig: {
        supervision: {
          mode: 'supervised',
          backend: 'codex-sdk',
          model: 'gpt-5.4',
          timeoutMs: 12000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
        },
      },
    };
    getSessionMock
      .mockReturnValueOnce({
        name: 'deck_transport_brain',
        projectName: 'transport',
        role: 'brain',
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        state: 'running',
        transportConfig: null,
      })
      .mockImplementation(() => updatedRecord as any);

    handleWebCommand({
      type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_transport_brain',
      transportConfig: updatedRecord.transportConfig,
    }, serverLink as any);
    await flushAsync();

    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      transportConfig: updatedRecord.transportConfig,
    }));
  });

  it('keeps ordinary Brain execution free of automatic supervision contracts while mode is off', async () => {
    const transportSend = vi.fn(() => 'sent');
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'running',
      transportConfig: { supervision: { mode: 'off' } },
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'implement this directly',
      commandId: 'cmd-supervision-off',
    }, serverLink as any);
    await flushAsync();

    expect(transportSend).toHaveBeenCalled();
    const args = transportSend.mock.calls[0] ?? [];
    expect(args.map(String).join('\n')).not.toContain('supervision_orchestrator_context_v1');
    expect(args.map(String).join('\n')).not.toContain('IMCODES_EXEC');
    expect(registerTaskIntentMock).not.toHaveBeenCalled();
    expect(queueTaskIntentMock).not.toHaveBeenCalled();
  });

  it('marks transport control-plane success messages as automation so supervision does not capture them as task completions', async () => {
    const setAgentId = vi.fn();
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'cursor-headless',
      runtimeType: 'transport',
      state: 'running',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      setAgentId,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model gpt-5.4',
      commandId: 'cmd-model-switch',
    }, serverLink as any);
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('gpt-5.4');
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'assistant.text',
      expect.objectContaining({
        text: 'Switched model to gpt-5.4',
        streaming: false,
        automation: true,
        memoryExcluded: true,
      }),
      expect.any(Object),
    );
  });

  describe('session_model control (MCP, by exact session name)', () => {
    it('switches another session\'s model directly, with no message involved', async () => {
      const setAgentId = vi.fn();
      const record = {
        name: 'deck_sub_cc1',
        projectName: 'other_project',
        role: 'w1',
        agentType: 'cursor-headless',
        runtimeType: 'transport',
        state: 'running',
        activeModel: 'auto',
      };
      getSessionMock.mockReturnValue(record);
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-cc1', setAgentId, pendingCount: 0 });

      const result = await switchSessionModelNow('deck_sub_cc1', ' gpt-6-sol ');

      expect(result).toEqual({ ok: true, sessionName: 'deck_sub_cc1', agentType: 'cursor-headless', model: 'gpt-6-sol', previousModel: 'auto', applied: 'live' });
      expect(setAgentId).toHaveBeenCalledWith('gpt-6-sol');
      expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({ name: 'deck_sub_cc1', requestedModel: 'gpt-6-sol', activeModel: 'gpt-6-sol' }));
      expect(emitMock).toHaveBeenCalledWith('deck_sub_cc1', 'assistant.text', expect.objectContaining({ text: 'Switched model to gpt-6-sol' }), expect.any(Object));
    });

    it('switches an idle session that is not loaded: its next start uses the new model', async () => {
      getSessionMock.mockReturnValue({
        name: 'deck_sub_idle', projectName: 'p', role: 'w1', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle', activeModel: 'opus',
      });
      getTransportRuntimeMock.mockReturnValue(undefined);

      const result = await switchSessionModelNow('deck_sub_idle', 'sonnet');

      expect(result).toMatchObject({ ok: true, model: 'sonnet', previousModel: 'opus', applied: 'next_start' });
      expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({ name: 'deck_sub_idle', requestedModel: 'sonnet' }));
    });

    it('preserves explicit Claude model IDs (claude-fable-5-1 and claude-fable-6) end-to-end without collapsing to fable/opus aliases', async () => {
      for (const explicitModel of ['claude-fable-5-1', 'claude-fable-6']) {
        const setAgentId = vi.fn();
        upsertSessionMock.mockClear();
        getSessionMock.mockReturnValue({
          name: 'deck_sub_cc1', projectName: 'p', role: 'w1', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running', activeModel: 'sonnet',
        });
        getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-cc1', setAgentId, pendingCount: 0 });

        const result = await switchSessionModelNow('deck_sub_cc1', explicitModel);

        expect(result).toMatchObject({ ok: true, model: explicitModel, previousModel: 'sonnet' });
        expect(setAgentId).toHaveBeenCalledWith(explicitModel);
        expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
          name: 'deck_sub_cc1',
          requestedModel: explicitModel,
          activeModel: explicitModel,
        }));
      }
    });

    it('refuses an unknown model for a validated provider and returns the valid list', async () => {
      const setAgentId = vi.fn();
      getSessionMock.mockReturnValue({
        name: 'deck_sub_cc1', projectName: 'p', role: 'w1', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running',
      });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-cc1', setAgentId, pendingCount: 0 });

      const result = await switchSessionModelNow('deck_sub_cc1', 'gpt-6-sol');

      expect(result).toMatchObject({ ok: false, code: 'unknown_model', error: 'Unknown Claude model: gpt-6-sol' });
      expect((result as { availableModels?: string[] }).availableModels).toEqual(expect.arrayContaining(['sonnet']));
      expect(setAgentId).not.toHaveBeenCalled();
    });

    it('reports a missing session or a terminal session clearly', async () => {
      getSessionMock.mockReturnValue(undefined);
      await expect(switchSessionModelNow('deck_sub_nope', 'x')).resolves.toMatchObject({ ok: false, code: 'session_not_found' });
      getSessionMock.mockReturnValue({ name: 'deck_p_w1', projectName: 'p', role: 'w1', agentType: 'claude-code', runtimeType: 'process', state: 'running' });
      await expect(switchSessionModelNow('deck_p_w1', 'sonnet')).resolves.toMatchObject({ ok: false, code: 'unsupported_runtime' });
    });

    it('lists what a Claude session accepts, with its current model', async () => {
      getSessionMock.mockReturnValue({
        name: 'deck_sub_cc1', projectName: 'p', role: 'w1', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running', activeModel: 'sonnet', effort: 'medium',
      });
      await expect(listSessionModelsNow('deck_sub_cc1')).resolves.toMatchObject({
        ok: true, agentType: 'claude-code-sdk', currentModel: 'sonnet', currentThinking: 'medium', thinkingLevels: ['low', 'medium', 'high', 'max'], acceptsAnyModel: false, models: expect.arrayContaining(['sonnet', 'haiku']),
      });
    });

    it('switches thinking only, live when the transport runtime is loaded', async () => {
      const setEffort = vi.fn();
      getSessionMock.mockReturnValue({ name: 'deck_sub_effort', projectName: 'p', role: 'w1', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running', effort: 'low' });
      getTransportRuntimeMock.mockReturnValue({ setEffort, pendingCount: 0 });
      await expect(switchSessionModelNow('deck_sub_effort', undefined, 'high')).resolves.toMatchObject({ ok: true, thinking: 'high', previousThinking: 'low', applied: 'live' });
      expect(setEffort).toHaveBeenCalledWith('high');
    });

    it('switches both in model-then-thinking order', async () => {
      const setAgentId = vi.fn();
      const setEffort = vi.fn();
      getSessionMock.mockReturnValue({ name: 'deck_sub_both', projectName: 'p', role: 'w1', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'running', activeModel: 'opus', effort: 'low' });
      getTransportRuntimeMock.mockReturnValue({ setAgentId, setEffort, pendingCount: 0 });
      await expect(switchSessionModelNow('deck_sub_both', 'sonnet', 'max')).resolves.toMatchObject({ ok: true, model: 'sonnet', thinking: 'max', thinkingApplied: 'live' });
      expect(setAgentId).toHaveBeenCalledWith('sonnet');
      expect(setEffort).toHaveBeenCalledWith('max');
      expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({ requestedModel: 'sonnet' }));
      expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({ effort: 'max' }));
    });

    it('returns the agent-supported levels for an invalid thinking request', async () => {
      getSessionMock.mockReturnValue({ name: 'deck_sub_bad_effort', projectName: 'p', role: 'w1', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle' });
      getTransportRuntimeMock.mockReturnValue(undefined);
      await expect(switchSessionThinkingNow('deck_sub_bad_effort', 'adaptive')).resolves.toMatchObject({ ok: false, code: 'unknown_thinking_level', availableThinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'] });
      expect(emitMock).toHaveBeenCalledWith('deck_sub_bad_effort', 'assistant.text', expect.objectContaining({
        noticeCode: DAEMON_USER_NOTICE_CODE.THINKING_LEVEL_UNSUPPORTED, streaming: false, automation: true, memoryExcluded: true,
      }), expect.any(Object));
    });

    it('uses the selected Codex model metadata instead of accepting a global effort level', async () => {
      const setEffort = vi.fn();
      getSessionMock.mockReturnValue({
        name: 'deck_sub_codex_effort', projectName: 'p', role: 'w1', agentType: 'codex-sdk',
        runtimeType: 'transport', state: 'running', activeModel: 'gpt-6-luna', effort: 'high',
      });
      getProviderMock.mockReturnValue({
        listModels: vi.fn().mockResolvedValue({
          models: [{ id: 'gpt-6-luna', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }],
        }),
      });
      getTransportRuntimeMock.mockReturnValue({ setEffort, pendingCount: 0 });

      await expect(switchSessionThinkingNow('deck_sub_codex_effort', 'ultra')).resolves.toMatchObject({
        ok: false,
        code: 'unknown_thinking_level',
        availableThinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      });
      expect(setEffort).not.toHaveBeenCalled();
    });

    it.each([
      ['provider model/list rejects', vi.fn().mockRejectedValue(new Error('model list unavailable'))],
      ['provider model/list returns no matching model', vi.fn().mockResolvedValue({ models: [] })],
    ])('falls back to the shared Codex effort list when %s', async (_caseName, listModels) => {
      const setEffort = vi.fn();
      getSessionMock.mockReturnValue({
        name: 'deck_sub_codex_fallback_effort', projectName: 'p', role: 'w1', agentType: 'codex-sdk',
        runtimeType: 'transport', state: 'running', activeModel: 'gpt-model-list-unavailable', effort: 'ultra',
      });
      getProviderMock.mockReturnValue({ listModels });
      getTransportRuntimeMock.mockReturnValue({ setEffort, pendingCount: 0 });

      await expect(switchSessionThinkingNow('deck_sub_codex_fallback_effort', 'ultra')).resolves.toMatchObject({
        ok: false,
        code: 'unknown_thinking_level',
        availableThinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      });
      expect(setEffort).not.toHaveBeenCalled();
    });

    it('rejects thinking control for agents without effort support', async () => {
      getSessionMock.mockReturnValue({ name: 'deck_sub_unsupported_effort', projectName: 'p', role: 'w1', agentType: 'cursor-headless', runtimeType: 'transport', state: 'idle' });
      await expect(switchSessionThinkingNow('deck_sub_unsupported_effort', 'high')).resolves.toMatchObject({ ok: false, code: 'thinking_unsupported' });
    });

    it('allows switching a non-preset codex-sdk session to gpt-6.2-sol even when stale runtime catalog omits it', async () => {
      const setAgentId = vi.fn();
      getCodexRuntimeConfigMock.mockResolvedValue({ availableModels: ['gpt-6.1-sol', 'gpt-6-sol'] });
      getSessionMock.mockReturnValue({
        name: 'deck_sub_codex_62',
        projectName: 'p',
        role: 'w1',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
        state: 'running',
        activeModel: 'gpt-6.1-sol',
        codexAvailableModels: ['gpt-6.1-sol', 'gpt-6-sol'],
      });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-codex-62', setAgentId, pendingCount: 0 });

      const result = await switchSessionModelNow('deck_sub_codex_62', 'gpt-6.2-sol');

      expect(result).toMatchObject({
        ok: true,
        sessionName: 'deck_sub_codex_62',
        agentType: 'codex-sdk',
        model: 'gpt-6.2-sol',
        previousModel: 'gpt-6.1-sol',
        applied: 'live',
      });
      expect(setAgentId).toHaveBeenCalledWith('gpt-6.2-sol');
      expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
        name: 'deck_sub_codex_62',
        requestedModel: 'gpt-6.2-sol',
        activeModel: 'gpt-6.2-sol',
      }));
    });

    it('still rejects bare codex-sdk and unknown models on non-preset codex-sdk sessions, and keeps ccPreset strictly gated', async () => {
      const setAgentId = vi.fn();
      getCodexRuntimeConfigMock.mockResolvedValue({ availableModels: ['gpt-6.1-sol', 'gpt-6-sol'] });
      getSessionMock.mockReturnValue({
        name: 'deck_sub_codex_gate',
        projectName: 'p',
        role: 'w1',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
        state: 'running',
        codexAvailableModels: ['gpt-6.1-sol', 'gpt-6-sol'],
      });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-codex-gate', setAgentId, pendingCount: 0 });

      await expect(switchSessionModelNow('deck_sub_codex_gate', 'codex-sdk')).resolves.toMatchObject({
        ok: false,
        code: 'unknown_model',
        error: 'Unknown Codex model: codex-sdk',
      });
      await expect(switchSessionModelNow('deck_sub_codex_gate', 'nonexistent-model')).resolves.toMatchObject({
        ok: false,
        code: 'unknown_model',
        error: 'Unknown Codex model: nonexistent-model',
      });

      getPresetMock.mockResolvedValue({
        name: 'custom-codex-preset',
        env: {},
        availableModels: ['custom-preset-model'],
      });
      getSessionMock.mockReturnValue({
        name: 'deck_sub_codex_preset',
        projectName: 'p',
        role: 'w1',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
        state: 'running',
        ccPreset: 'custom-codex-preset',
        codexAvailableModels: ['custom-preset-model'],
      });
      await expect(switchSessionModelNow('deck_sub_codex_preset', 'gpt-6.2-sol')).resolves.toMatchObject({
        ok: false,
        code: 'unknown_model',
        error: 'Unknown Codex model: gpt-6.2-sol',
      });
      expect(setAgentId).not.toHaveBeenCalled();
    });
  });

  it('updates live supervision state when the browser patches transportConfig', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'running',
      transportConfig: null,
    });

    handleWebCommand({
      type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_transport_brain',
      transportConfig: {
        supervision: {
          mode: 'supervised',
          backend: 'codex-sdk',
          model: 'gpt-5.3-codex-spark',
          timeoutMs: 12_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
        },
      },
    }, serverLink as any);
    await flushAsync();

    expect(applySnapshotUpdateMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      expect.objectContaining({
        mode: 'supervised',
        backend: 'codex-sdk',
      }),
    );
  });

  it('ignores automatic-supervision enablement for a non-Brain main session', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_worker',
      projectName: 'transport',
      role: 'w1',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'running',
      transportConfig: null,
    });

    handleWebCommand({
      type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_transport_worker',
      transportConfig: {
        supervision: {
          mode: 'supervised',
          backend: 'codex-sdk',
          model: 'gpt-5.6-sol',
          timeoutMs: 30_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
          maxAutoContinueStreak: 2,
          maxAutoContinueTotal: 0,
        },
      },
    }, serverLink as any);
    await flushAsync();

    expect(upsertSessionMock).not.toHaveBeenCalled();
    expect(applySnapshotUpdateMock).not.toHaveBeenCalled();
  });

  it('ignores automatic-supervision enablement for a sub-session', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_sub_worker',
      projectName: 'transport',
      parentSession: 'deck_transport_brain',
      role: 'w1',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'running',
      transportConfig: null,
    });

    handleWebCommand({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_sub_worker',
      transportConfig: {
        supervision: {
          mode: 'supervised_audit',
          backend: 'codex-sdk',
          model: 'gpt-5.6-sol',
          timeoutMs: 30_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
          maxAutoContinueStreak: 2,
          maxAutoContinueTotal: 0,
          auditTargetSessionName: 'deck_transport_auditor',
        },
      },
    }, serverLink as any);
    await flushAsync();

    expect(upsertSessionMock).not.toHaveBeenCalled();
    expect(applySnapshotUpdateMock).not.toHaveBeenCalled();
  });

  it('does not create a heavy-mode task run for slash commands', async () => {
    const transportSend = vi.fn(() => 'sent');
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'running',
      transportConfig: {
        supervision: {
          mode: 'supervised_audit',
          backend: 'codex-sdk',
          model: 'gpt-5.3-codex-spark',
          timeoutMs: 12_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
          auditMode: 'audit',
          maxAuditLoops: 2,
          taskRunPromptVersion: 'task_run_status_v1',
        },
      },
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/status',
      commandId: 'cmd-status',
    }, serverLink as any);
    await flushAsync();

    expect(transportSend).toHaveBeenCalledWith('/status', 'cmd-status');
    expect(queueTaskIntentMock).not.toHaveBeenCalled();
  });

  it('falls back to the normal manual send path when the persisted supervision snapshot is invalid', async () => {
    const transportSend = vi.fn(() => 'sent');
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'running',
      transportConfig: {
        supervision: {
          mode: 'supervised',
          backend: 'bad-backend',
          model: '',
          timeoutMs: 0,
          promptVersion: '',
          maxParseRetries: 0,
        },
      },
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'normal message',
      commandId: 'cmd-invalid-supervision',
    }, serverLink as any);
    await flushAsync();

    expect(supervisionDecideMock).not.toHaveBeenCalled();
    expect(transportSend).toHaveBeenCalledWith('normal message', 'cmd-invalid-supervision');
  });

  it('re-expands aliases when a queued message is edited to reference one', async () => {
    // Editing previously dropped the old expansion and computed no new one, so
    // an edited message that still referenced an alias delivered the literal
    // `;;(name)` to the agent.
    const editPendingMessage = vi.fn(() => true);
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      editPendingMessage,
      sending: true,
      pendingCount: 1,
      pendingMessages: ['deploy ;;(host)'],
      pendingEntries: [{ clientMessageId: 'cmd-queued-alias', text: 'deploy ;;(host)' }],
    });

    handleWebCommand({
      type: 'session.edit_queued_message',
      sessionName: 'deck_transport_brain',
      clientMessageId: 'cmd-queued-alias',
      text: 'deploy ;;(host)',
      commandId: 'cmd-edit-alias',
      resolvedAliases: { host: 'prod.example.com' },
      resolvedAliasNotes: { host: 'read replica only' },
    }, serverLink as any);
    await flushAsync();

    const [, editedText, expansion] = editPendingMessage.mock.calls[0] as [string, string, { providerText?: string; aliasAudit?: { names: string[] } }];
    expect(editedText).toBe('deploy ;;(host)');
    expect(expansion.providerText).toContain('prod.example.com');
    expect(expansion.providerText).toContain('— note: read replica only');
    // The edited delivery is auditable too.
    expect(expansion.aliasAudit?.names).toEqual(['host']);
  });

  it('persists the fresh expansion through BOTH edit writes, so a restart still delivers it', async () => {
    // `store.edit` clears the previous expansion and restores only what it is
    // handed. The handler wrote once via the runtime (with the fresh expansion)
    // and once directly (without), so the second call silently undid the first
    // and a restart before drain rehydrated a bare marker with no anchor.
    getTransportQueueStore().enqueue({
      sessionName: 'deck_transport_brain',
      clientMessageId: 'cmd-edit-persist',
      commandId: 'cmd-edit-persist',
      text: 'old ;;(host)',
      privateMaterialJson: JSON.stringify({
        clientMessageId: 'cmd-edit-persist',
        text: 'old ;;(host)',
        providerText: 'old stale-value',
      }),
    });

    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      editPendingMessage: vi.fn(() => true),
      sending: true,
      pendingCount: 1,
      pendingMessages: ['deploy ;;(host)'],
      pendingEntries: [{ clientMessageId: 'cmd-edit-persist', text: 'deploy ;;(host)' }],
    });

    handleWebCommand({
      type: 'session.edit_queued_message',
      sessionName: 'deck_transport_brain',
      clientMessageId: 'cmd-edit-persist',
      text: 'deploy ;;(host)',
      commandId: 'cmd-edit-persist-cmd',
      resolvedAliases: { host: 'prod.example.com' },
    }, serverLink as any);
    await flushAsync();

    const raw = getTransportQueueStore()
      .readPrivateDispatchMaterial('deck_transport_brain', 'cmd-edit-persist');
    expect(raw).toBeDefined();
    const material = JSON.parse(raw!) as { text?: string; providerText?: string; aliasAudit?: { names?: string[] } };
    expect(material.text).toBe('deploy ;;(host)');
    // The NEW expansion survived both writes …
    expect(material.providerText).toContain('prod.example.com');
    expect(material.aliasAudit?.names).toEqual(['host']);
    // … and the expansion belonging to the OLD text is gone.
    expect(material.providerText).not.toContain('stale-value');
  });

  it('edits a queued transport message by clientMessageId', async () => {
    const before = getTransportQueueStore().enqueue({
      sessionName: 'deck_transport_brain',
      clientMessageId: 'cmd-queued',
      text: 'queued send',
      now: 100,
    });
    const previousRevision = before.pendingMessageVersion;
    const editPendingMessage = vi.fn(() => true);
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      editPendingMessage,
      sending: true,
      pendingCount: 1,
      pendingMessages: ['edited queued'],
      pendingEntries: [{ clientMessageId: 'cmd-queued', text: 'edited queued' }],
    });

    handleWebCommand({
      type: 'session.edit_queued_message',
      sessionName: 'deck_transport_brain',
      clientMessageId: 'cmd-queued',
      text: 'edited queued',
      commandId: 'cmd-edit',
    }, serverLink as any);
    await flushAsync();

    // Third arg is the re-resolved expansion for the NEW text; an alias-free
    // edit resolves to nothing, so the entry is delivered verbatim as before.
    expect(editPendingMessage).toHaveBeenCalledWith('cmd-queued', 'edited queued', {});
    expect(updateQueuedTaskIntentMock).toHaveBeenCalledWith('deck_transport_brain', 'cmd-queued', 'edited queued');
    const stateCall = emitMock.mock.calls.find((call) => call[0] === 'deck_transport_brain' && call[1] === 'session.state');
    expect(stateCall).toBeTruthy();
    expect((stateCall?.[2] as { pendingMessageVersion?: number }).pendingMessageVersion).toBeGreaterThan(previousRevision);
    expect(stateCall?.[2]).toEqual(expect.objectContaining({
      queueEpoch: before.queueEpoch,
      queueAuthorityId: before.queueAuthorityId,
      failedMessageEntries: [],
    }));
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({
        state: 'queued',
        pendingMessageEntries: [expect.objectContaining({ clientMessageId: 'cmd-queued', text: 'edited queued' })],
        pendingMessageVersion: expect.any(Number),
        queueSnapshot: expect.objectContaining({
          type: 'transport.queue.snapshot',
          pendingMessageEntries: [expect.objectContaining({ clientMessageId: 'cmd-queued', text: 'edited queued' })],
        }),
      }),
      expect.any(Object),
    );
    expect(stateCall?.[2]).toHaveProperty('pendingCount', 1);
    expect(stateCall?.[2]).not.toHaveProperty('pendingMessages');
  });

  it('removes a queued transport message by clientMessageId', async () => {
    const before = getTransportQueueStore().enqueue({
      sessionName: 'deck_transport_brain',
      clientMessageId: 'cmd-queued',
      text: 'queued msg',
      now: 100,
    });
    const previousRevision = before.pendingMessageVersion;
    const removePendingMessage = vi.fn(() => ({ clientMessageId: 'cmd-queued', text: 'queued msg' }));
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      removePendingMessage,
      sending: true,
      pendingCount: 0,
      pendingMessages: [],
      pendingEntries: [],
    });

    handleWebCommand({
      type: 'session.undo_queued_message',
      sessionName: 'deck_transport_brain',
      clientMessageId: 'cmd-queued',
      commandId: 'cmd-undo',
    }, serverLink as any);
    await flushAsync();

    expect(removePendingMessage).toHaveBeenCalledWith('cmd-queued');
    expect(removeQueuedTaskIntentMock).toHaveBeenCalledWith('deck_transport_brain', 'cmd-queued');
    const stateCall = emitMock.mock.calls.find((call) => call[0] === 'deck_transport_brain' && call[1] === 'session.state');
    expect(stateCall).toBeTruthy();
    expect((stateCall?.[2] as { pendingMessageVersion?: number }).pendingMessageVersion).toBeGreaterThan(previousRevision);
    expect(stateCall?.[2]).toEqual(expect.objectContaining({
      queueEpoch: before.queueEpoch,
      queueAuthorityId: before.queueAuthorityId,
      failedMessageEntries: [],
      dropReason: 'user_cleared',
    }));
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({
        state: 'running',
        pendingMessageEntries: [],
        pendingMessageVersion: expect.any(Number),
        queueSnapshot: expect.objectContaining({
          type: 'transport.queue.snapshot',
          pendingMessageEntries: [],
          dropReason: 'user_cleared',
        }),
      }),
      expect.any(Object),
    );
    expect(stateCall?.[2]).toHaveProperty('pendingCount', 0);
    expect(stateCall?.[2]).not.toHaveProperty('pendingMessages');
  });

  it.each(['stopped_and_dispatched', 'already_delivered', 'retry', 'stale', 'not_found'])('Stop selection reports actual outcome %s, never a request receipt', async (status) => {
    const store = getTransportQueueStore();
    store.enqueue({ sessionName: 'deck_transport_brain', clientMessageId: 'stop-selected-B', text: 'original', now: 100 });
    let finish!: (result: { status: string }) => void;
    const stopAndSendPendingMessages = vi.fn(() => new Promise<{ status: string }>((resolve) => { finish = resolve; }));
    const cancel = vi.fn();
    getTransportRuntimeMock.mockReturnValue({ stopAndSendPendingMessages, cancel, pendingCount: 1, sending: true });
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.SESSION_CANCEL, sessionName: 'deck_transport_brain', commandId: 'stop-selection-click', stopAndSendPendingMessageIds: ['stop-selected-B', 'stop-selected-B'] }, serverLink as any);
    await flushAsync();
    expect(stopAndSendPendingMessages).toHaveBeenCalledWith(['stop-selected-B'], 'stop-selection-click');
    expect(cancel).not.toHaveBeenCalled();
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({ commandId: 'stop-selection-click', status: 'accepted' }));
    finish({ status });
    await flushAsync();
    const accepted = status === 'stopped_and_dispatched' || status === 'already_delivered';
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({ commandId: 'stop-selection-click', status: accepted ? 'accepted' : 'error', ...(accepted ? { stopQueueOutcome: status } : {}) }));
    expect(store.readSnapshot('deck_transport_brain').pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-selected-B']);
  });

  it('Stop selection cannot publish success for a replacement runtime instance', async () => {
    let finish!: (result: { status: string }) => void;
    const runtime = { stopAndSendPendingMessages: vi.fn(() => new Promise<{ status: string }>((resolve) => { finish = resolve; })) };
    getTransportRuntimeMock.mockReturnValue(runtime);
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.SESSION_CANCEL, sessionName: 'deck_transport_brain', commandId: 'stop-replaced', stopAndSendPendingMessageIds: ['B'] }, serverLink as any);
    await flushAsync();
    getTransportRuntimeMock.mockReturnValue({});
    finish({ status: 'stopped_and_dispatched' });
    await flushAsync();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({ commandId: 'stop-replaced', status: 'error', error: expect.stringContaining('instance changed') }));
  });

  it('SESSION_CANCEL Stop & Send cancels active turn and drains deferred participant message instead of failing with deferred', async () => {
    const createdAt = Date.now();
    const recipient = { sessionInstanceId: 'stop-deferred-inst', runtimeEpoch: 'stop-deferred-epoch' };
    const provider = makeRuntimeProvider(vi.fn().mockResolvedValue(undefined));
    provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    (provider.createSession as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce('sess-1')
      .mockResolvedValueOnce('sess-rotated');
    provider.cancelAndWait = vi.fn(async (sid: string) => {
      await (provider.cancel as ReturnType<typeof vi.fn>)(sid);
    });
    const runtime = new TransportSessionRuntime(
      provider,
      'deck_transport_brain',
      recipient,
      { sessionCreatedAt: createdAt },
    );
    await runtime.initialize({
      sessionKey: 'deck_transport_brain',
      sessionName: 'deck_transport_brain',
      cloudSkillDocsAlreadyDelivered: true,
      cloudSkillDocsDeliveredHadNonEmpty: true,
      cloudSkillDocsPrivateInThread: true,
      cloudSkillDocsLastVerifiedAt: createdAt,
      cloudSkillDocsThreadScope: { visibility: 'actor_private', itemIds: ['cdoc_skill_1'] },
    });
    runtime.send('owner active turn', 'stop-cmd-A');
    await flushAsync();
    runtime.send('participant queued msg', 'stop-cmd-B', undefined, undefined, {
      sharedActor: {
        actorUserId: 'participant-1',
        actorDisplayName: 'P',
        effectiveActorRole: 'participant',
        origin: 'shared-tab',
        actionId: 'cmd-share-stop-deferred',
        primaryShareId: 'share-1',
        authorizedAt: createdAt - 10,
        queuedAt: createdAt - 5,
        snapshot: {
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_transport_brain' },
          effectiveRole: 'participant',
          historyCutoffAt: createdAt - 20,
          authorizedAt: createdAt - 10,
          primaryShareId: 'share-1',
          coveringShareIds: ['share-1'],
          expiresAt: null,
          nextCoverageRecheckAt: null,
        },
      },
    });
    getTransportRuntimeMock.mockReturnValue(runtime);
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      runtimeType: 'transport',
      sessionInstanceId: recipient.sessionInstanceId,
      runtimeEpoch: recipient.runtimeEpoch,
      createdAt,
    });

    handleWebCommand({
      type: DAEMON_COMMAND_TYPES.SESSION_CANCEL,
      sessionName: 'deck_transport_brain',
      commandId: 'cmd-stop-deferred',
      stopAndSendPendingMessageIds: ['stop-cmd-B'],
    }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(provider.notifyActiveDelegation).not.toHaveBeenCalled();
    expect(provider.cancel).toHaveBeenCalledOnce();
    expect(provider.send).toHaveBeenCalledTimes(2);
    expect(provider.send).toHaveBeenLastCalledWith('sess-rotated', expect.objectContaining({
      userMessage: 'participant queued msg',
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-stop-deferred',
      status: 'accepted',
      stopQueueOutcome: 'stopped_and_dispatched',
    }));
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-stop-deferred',
      status: 'error',
    }));
  });

  it('SESSION_CANCEL Stop & Send keeps rejected and retry as errors without cancelling the active turn', async () => {
    for (const mode of ['rejected', 'retry'] as const) {
      serverLink.send.mockClear();
      const createdAt = Date.now();
      const recipient = { sessionInstanceId: `stop-${mode}-inst`, runtimeEpoch: `stop-${mode}-epoch` };
      const provider = makeRuntimeProvider(vi.fn().mockResolvedValue(undefined));
      provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
      provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      provider.cancelAndWait = vi.fn(async (sid: string) => {
        await (provider.cancel as ReturnType<typeof vi.fn>)(sid);
      });
      const runtime = new TransportSessionRuntime(
        provider,
        'deck_transport_brain',
        recipient,
        { sessionCreatedAt: createdAt },
      );
      await runtime.initialize({ sessionKey: 'deck_transport_brain', sessionName: 'deck_transport_brain' });
      runtime.send('active turn', `stop-${mode}-A`);
      await flushAsync();
      runtime.send('queued msg', `stop-${mode}-B`);
      runtime.pendingDrainAdmission = () => (mode === 'rejected' ? 'stale' : 'retry');
      getTransportRuntimeMock.mockReturnValue(runtime);
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        runtimeType: 'transport',
        sessionInstanceId: recipient.sessionInstanceId,
        runtimeEpoch: recipient.runtimeEpoch,
        createdAt,
      });

      handleWebCommand({
        type: DAEMON_COMMAND_TYPES.SESSION_CANCEL,
        sessionName: 'deck_transport_brain',
        commandId: `cmd-stop-${mode}`,
        stopAndSendPendingMessageIds: [`stop-${mode}-B`],
      }, serverLink as any);
      await flushAsync();
      await flushAsync();

      expect(provider.cancel).not.toHaveBeenCalled();
      expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
        commandId: `cmd-stop-${mode}`,
        status: 'error',
        error: `Stop queue admission not confirmed: ${mode}`,
      }));
    }
  });

  it('appends selected queued messages to the active turn and emits authoritative delivery facts', async () => {
    const store = getTransportQueueStore();
    store.enqueue({
      sessionName: 'deck_transport_brain',
      clientMessageId: 'cmd-append-1',
      text: 'append now',
      now: 100,
    });
    store.enqueue({
      sessionName: 'deck_transport_brain',
      clientMessageId: 'cmd-append-2',
      text: 'leave queued',
      now: 101,
    });
    const appendPendingMessagesToActiveTurn = vi.fn(async (ids: string[], notificationId: string) => {
      const finalized = store.finalizeSentBatch('deck_transport_brain', ids, notificationId, 200);
      return {
        status: 'delivered' as const,
        entries: [{ clientMessageId: 'cmd-append-1', text: 'append now' }],
        queueSnapshot: finalized.snapshot,
        deliveryFacts: finalized.deliveryFacts,
      };
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      appendPendingMessagesToActiveTurn,
      sending: true,
      pendingCount: 2,
      pendingMessages: ['append now', 'leave queued'],
      pendingEntries: [
        { clientMessageId: 'cmd-append-1', text: 'append now' },
        { clientMessageId: 'cmd-append-2', text: 'leave queued' },
      ],
    });

    handleWebCommand({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      sessionName: 'deck_transport_brain',
      clientMessageIds: ['cmd-append-1'],
      commandId: 'cmd-append-action',
    }, serverLink as any);
    await flushAsync();

    expect(appendPendingMessagesToActiveTurn).toHaveBeenCalledWith(
      ['cmd-append-1'], 'cmd-append-action', undefined, { allowDispatchAsNewTurn: true },
    );
    expect(removeQueuedTaskIntentMock).toHaveBeenCalledWith('deck_transport_brain', 'cmd-append-1');
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      expect.objectContaining({
        text: 'append now',
        clientMessageId: 'cmd-append-1',
        queueAppended: true,
        pendingMessageVersion: expect.any(Number),
      }),
      expect.objectContaining({ eventId: 'transport-user:cmd-append-1' }),
    );
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'transport.queue.delivery',
      expect.objectContaining({ clientMessageId: 'cmd-append-1', deliveryFrameId: 'cmd-append-action' }),
      expect.any(Object),
    );
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({
        state: 'queued',
        pendingMessageEntries: [expect.objectContaining({ clientMessageId: 'cmd-append-2' })],
      }),
      expect.any(Object),
    );
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-append-action',
      status: 'accepted',
    }));
  });

  it('receipts a missing-provider append without reporting native admission while resume is blocked', async () => {
    const { clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    const store = getTransportQueueStore();
    const entry = { clientMessageId: 'append-await-resume', text: 'keep this queued' };
    store.enqueue({ sessionName: 'deck_transport_brain', ...entry });
    const before = store.readSnapshot('deck_transport_brain');
    const appendPendingMessagesToActiveTurn = vi.fn();
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: null,
      appendPendingMessagesToActiveTurn,
      pendingEntries: [entry],
      pendingCount: 1,
      sending: false,
    });
    let releaseStop!: () => void;
    stopTransportRuntimeSessionMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseStop = resolve;
    }));

    try {
      handleWebCommand({
        type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
        sessionName: 'deck_transport_brain',
        clientMessageIds: [entry.clientMessageId],
        commandId: 'cmd-append-await-resume',
      }, serverLink as any);
      await waitForAsync(() => serverLink.send.mock.calls.some(([message]) => (
        message.commandId === 'cmd-append-await-resume' && message.status === 'accepted'
      )));

      expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain');
      expect(launchTransportSessionMock).not.toHaveBeenCalled();
      expect(appendPendingMessagesToActiveTurn).not.toHaveBeenCalled();
      expect(store.readSnapshot('deck_transport_brain')).toEqual(before);
      expect(store.hasDeliveryTombstone('deck_transport_brain', entry.clientMessageId)).toBe(false);
      expect(emitMock).not.toHaveBeenCalledWith(
        'deck_transport_brain', 'user.message', expect.anything(), expect.anything(),
      );
      expect(emitMock).not.toHaveBeenCalledWith(
        'deck_transport_brain', 'transport.queue.delivery', expect.anything(), expect.anything(),
      );
    } finally {
      releaseStop?.();
      await waitForAsync(() => launchTransportSessionMock.mock.calls.length === 1);
      clearAllResend();
    }
  });

  it('does not append and clears stale queue state when ownership adoption is ambiguous', async () => {
    const appendPendingMessagesToActiveTurn = vi.fn();
    const discardDurableQueueStateForRecipientConflict = vi.fn();
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      recipientIdentity: { sessionInstanceId: 'new-instance', runtimeEpoch: 'new-epoch' },
      adoptLegacyQueueRecipient: vi.fn(() => false),
      discardDurableQueueStateForRecipientConflict,
      rehydratePendingFromStore: vi.fn(),
      appendPendingMessagesToActiveTurn,
      sending: true,
      pendingCount: 1,
      pendingMessages: ['quarantined'],
      pendingEntries: [{ clientMessageId: 'legacy-ambiguous', text: 'quarantined' }],
    });

    handleWebCommand({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      sessionName: 'deck_transport_brain',
      clientMessageIds: ['legacy-ambiguous'],
      commandId: 'cmd-legacy-ambiguous-append',
    }, serverLink as any);
    await flushAsync();

    expect(appendPendingMessagesToActiveTurn).not.toHaveBeenCalled();
    expect(discardDurableQueueStateForRecipientConflict).toHaveBeenCalledTimes(1);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-legacy-ambiguous-append', status: 'error', error: 'Queued message state was stale and discarded',
    }));
  });

  it('append retires an older same-name ghost without dispatching its private text or re-projecting the card', async () => {
    const createdAt = Date.now();
    const recipient = { sessionInstanceId: 'append-replacement', runtimeEpoch: 'append-replacement-epoch' };
    const store = getTransportQueueStore();
    store.enqueue({
      sessionName: 'deck_transport_brain',
      clientMessageId: 'legacy-old-append',
      commandId: 'legacy-old-append',
      text: 'old append private text',
      now: createdAt - 1,
      privateMaterialJson: JSON.stringify({ text: 'old append private text' }),
    });
    const provider = makeRuntimeProvider(vi.fn().mockResolvedValue(undefined));
    provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    const runtime = new TransportSessionRuntime(
      provider,
      'deck_transport_brain',
      recipient,
      { sessionCreatedAt: createdAt },
    );
    await runtime.initialize({ sessionKey: 'deck_transport_brain' });
    runtime.send('current foreground turn', 'foreground-current');
    await flushAsync();
    // Simulate the card the browser selected only for the synchronizer's first
    // observation. The real runtime queue remains empty, so the production
    // append path must reconcile SQLite rather than dispatching stale text.
    const pendingSpy = vi.spyOn(runtime, 'pendingEntries', 'get').mockReturnValueOnce([
      { clientMessageId: 'legacy-old-append', text: 'public stale card' },
    ]);
    getTransportRuntimeMock.mockReturnValue(runtime);
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain', runtimeType: 'transport', sessionInstanceId: recipient.sessionInstanceId,
      runtimeEpoch: recipient.runtimeEpoch, createdAt,
    });

    try {
      handleWebCommand({
        type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
        sessionName: 'deck_transport_brain',
        clientMessageIds: ['legacy-old-append'],
        commandId: 'cmd-old-append',
      }, serverLink as any);
      await flushAsync();

      expect(provider.notifyActiveDelegation).not.toHaveBeenCalled();
      expect(store.readSnapshot('deck_transport_brain').pendingMessageEntries).toEqual([]);
      expect(store.readPrivateDispatchMaterial('deck_transport_brain', 'legacy-old-append', recipient)).toBeUndefined();
      expect(emitMock).toHaveBeenCalledWith(
        'deck_transport_brain',
        'session.state',
        expect.objectContaining({
          pendingMessageEntries: [],
          pendingCount: 0,
          queueReconcilesCommandId: 'cmd-old-append',
        }),
        expect.any(Object),
      );
      expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
        commandId: 'cmd-old-append', status: 'error', error: 'Queued message not found',
      }));
    } finally {
      pendingSpy.mockRestore();
      await runtime.kill();
    }
  });

  it('keeps a live handoff visible when append reports not_found instead of treating it as an absent card', async () => {
    const store = getTransportQueueStore();
    store.enqueue({
      sessionName: 'deck_transport_brain',
      clientMessageId: 'append-live-handoff',
      commandId: 'append-live-handoff',
      text: 'already crossing the provider boundary',
      privateMaterialJson: JSON.stringify({ text: 'already crossing the provider boundary' }),
    });
    store.markHandoffInFlight('deck_transport_brain', ['append-live-handoff'], 60_000, Date.now());
    const appendPendingMessagesToActiveTurn = vi.fn().mockResolvedValue({ status: 'not_found' });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      appendPendingMessagesToActiveTurn,
      rehydratePendingFromStore: vi.fn(),
      pendingEntries: [{
        clientMessageId: 'append-live-handoff',
        text: 'already crossing the provider boundary',
      }],
      pendingCount: 0,
      sending: true,
    });

    handleWebCommand({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      sessionName: 'deck_transport_brain',
      clientMessageIds: ['append-live-handoff'],
      commandId: 'cmd-append-live-handoff',
    }, serverLink as any);
    await flushAsync();

    expect(store.readSnapshot('deck_transport_brain').pendingMessageEntries).toEqual([
      expect.objectContaining({
        clientMessageId: 'append-live-handoff',
        status: 'handoff_inflight',
      }),
    ]);
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({
        queueReconcilesCommandId: 'cmd-append-live-handoff',
        pendingMessageEntries: [expect.objectContaining({
          clientMessageId: 'append-live-handoff',
          status: 'handoff_inflight',
        })],
      }),
      expect.any(Object),
    );
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-append-live-handoff', status: 'error', error: 'Queued message not found',
    }));
  });

  it('corrects the browser\'s active-turn belief when append reports stale, instead of leaving it stuck', async () => {
    // The turn this tried to append to already finished by the time the
    // daemon looked (appendPendingMessagesToActiveTurn's very first check),
    // AND the runtime's own drain-fallback could not dispatch it either
    // (e.g. still transiently blocked) -- so the message the browser tried
    // to append to a live turn is genuinely still sitting in the queue.
    // This used to reject with no session.state update at all: a browser
    // that believed a turn was still running never learned otherwise, so it
    // kept showing "working" with a live Stop control and kept queueing new
    // messages behind a turn that would never resume -- stuck forever, with
    // nothing to ever correct it short of a manual reload.
    const store = getTransportQueueStore();
    store.enqueue({
      sessionName: 'deck_transport_brain',
      clientMessageId: 'append-stale-turn',
      commandId: 'append-stale-turn',
      text: 'this turn already finished',
      privateMaterialJson: JSON.stringify({ text: 'this turn already finished' }),
    });
    const appendPendingMessagesToActiveTurn = vi.fn().mockResolvedValue({ status: 'stale' });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      appendPendingMessagesToActiveTurn,
      rehydratePendingFromStore: vi.fn(),
      pendingEntries: [{
        clientMessageId: 'append-stale-turn',
        text: 'this turn already finished',
      }],
      // Realistic, not 0: none of the append failure statuses (including
      // 'stale') consume the pending queue, so the message that failed to
      // append is still sitting right there.
      pendingCount: 1,
      sending: false,
    });

    handleWebCommand({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      sessionName: 'deck_transport_brain',
      clientMessageIds: ['append-stale-turn'],
      commandId: 'cmd-append-stale-turn',
    }, serverLink as any);
    await flushAsync();

    // The fix: the daemon now tells the browser the TRUE current state —
    // still queued (not sending) — instead of leaving it to guess or
    // falsely claiming idle while a message actually still awaits delivery.
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({ state: 'queued' }),
      expect.any(Object),
    );
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-append-stale-turn', status: 'error', error: 'The active turn already finished',
    }));
  });

  it('acks an append as accepted and reports the true running state when no turn was active and the runtime dispatched the queue as a fresh turn instead', async () => {
    // appendPendingMessagesToActiveTurn's new fallback: no turn was active,
    // so the runtime drained the pending queue as a new turn rather than
    // erroring "stale". This must ack success, not the old opaque error, and
    // the broadcast state must reflect the turn now actually running.
    const appendPendingMessagesToActiveTurn = vi.fn().mockResolvedValue({ status: 'dispatched_as_new_turn' });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      appendPendingMessagesToActiveTurn,
      rehydratePendingFromStore: vi.fn(),
      pendingEntries: [{
        clientMessageId: 'append-dispatched-as-new-turn',
        text: 'this turn already finished, so send it as a new one',
      }],
      pendingCount: 0,
      sending: true,
    });

    handleWebCommand({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      sessionName: 'deck_transport_brain',
      clientMessageIds: ['append-dispatched-as-new-turn'],
      commandId: 'cmd-append-dispatched-as-new-turn',
    }, serverLink as any);
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({ state: 'running' }),
      expect.any(Object),
    );
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-append-dispatched-as-new-turn', status: 'accepted',
    }));
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  });

  it('acks an append as accepted (no "already finished" error) when the runtime hands the rows to the session queue because a dispatch is still unsettled', async () => {
    // The provider said the append target is gone but the runtime still owns a
    // dispatch it must not duplicate. The rows stay queued and drain when that
    // dispatch settles, so this is a successful hand-off, never the old
    // "The active turn already finished" rejection that left the user stuck.
    const appendPendingMessagesToActiveTurn = vi.fn().mockResolvedValue({ status: 'deferred' });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      appendPendingMessagesToActiveTurn,
      rehydratePendingFromStore: vi.fn(),
      pendingEntries: [{ clientMessageId: 'append-deferred', text: 'wait for the dispatch to settle' }],
      pendingCount: 1,
      sending: true,
    });

    handleWebCommand({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      sessionName: 'deck_transport_brain',
      clientMessageIds: ['append-deferred'],
      commandId: 'cmd-append-deferred',
    }, serverLink as any);
    await flushAsync();

    expect(appendPendingMessagesToActiveTurn).toHaveBeenCalledWith(
      ['append-deferred'], 'cmd-append-deferred', undefined, { allowDispatchAsNewTurn: true },
    );
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({ state: 'queued' }),
      expect.any(Object),
    );
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-append-deferred', status: 'accepted',
    }));
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  });

  it('carries the whole recipient-gated queue authority on the not-found ack itself', async () => {
    // The snapshot used to travel ONLY on a best-effort timeline session.state.
    // command.ack is the reliable, replayable frame, so a browser that loses the
    // timeline event must still be able to retire the ghost card from the ack
    // alone. Assert the authority is on the ack, not merely broadcast beside it.
    const appendPendingMessagesToActiveTurn = vi.fn().mockResolvedValue({ status: 'not_found' });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      appendPendingMessagesToActiveTurn,
      rehydratePendingFromStore: vi.fn(),
      // The ghost shape: the runtime still lists the row, the canonical SQLite
      // queue does not. Listing it also keeps waitForSelectedSessionSends from
      // polling its bounded window, so the assertion stays deterministic.
      pendingEntries: [{ clientMessageId: 'ghost-only-in-browser', text: 'ghost card' }],
      pendingCount: 0,
      sending: true,
    });

    handleWebCommand({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      sessionName: 'deck_transport_brain',
      clientMessageIds: ['ghost-only-in-browser'],
      commandId: 'cmd-ack-carries-authority',
    }, serverLink as any);
    await flushAsync();

    const snapshot = getTransportQueueStore().readSnapshot('deck_transport_brain');
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-ack-carries-authority',
      status: 'error',
      error: 'Queued message not found',
      queueEpoch: snapshot.queueEpoch,
      queueAuthorityId: snapshot.queueAuthorityId,
      pendingMessageVersion: snapshot.pendingMessageVersion,
      pendingMessageEntries: [],
      failedMessageEntries: [],
      queueReconcilesCommandId: 'cmd-ack-carries-authority',
    }));
  });

  it('appends a displayed canonical row immediately across a stranded same-instance queue epoch', async () => {
    const createdAt = Date.now() - 10_000;
    const canonical = { sessionInstanceId: 'append-stable-instance', runtimeEpoch: 'append-current-epoch' };
    const staleEpoch = { sessionInstanceId: canonical.sessionInstanceId, runtimeEpoch: 'append-stale-epoch' };
    const store = getTransportQueueStore();
    store.enqueue({
      sessionName: 'deck_transport_brain', recipient: staleEpoch,
      clientMessageId: 'same-instance-earlier', text: 'leave this queued', now: createdAt + 1,
      privateMaterialJson: JSON.stringify({ text: 'leave this queued' }),
    });
    store.enqueue({
      sessionName: 'deck_transport_brain', recipient: canonical,
      clientMessageId: 'canonical-append-id', commandId: 'legacy-append-command',
      text: 'append the displayed card', now: createdAt + 2,
      privateMaterialJson: JSON.stringify({ text: 'append the displayed card' }),
    });
    const provider = makeRuntimeProvider(vi.fn().mockResolvedValue(undefined));
    provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    provider.notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    const runtime = new TransportSessionRuntime(
      provider,
      'deck_transport_brain',
      canonical,
      { sessionCreatedAt: createdAt },
    );
    await runtime.initialize({ sessionKey: 'deck_transport_brain' });
    runtime.send('current foreground turn', 'foreground-current');
    getTransportRuntimeMock.mockReturnValue(runtime);
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain', runtimeType: 'transport', createdAt,
      sessionInstanceId: canonical.sessionInstanceId, runtimeEpoch: canonical.runtimeEpoch,
    });

    try {
      handleWebCommand({
        type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
        sessionName: 'deck_transport_brain',
        clientMessageIds: ['canonical-append-id'],
        commandId: 'append-canonical-action',
      }, serverLink as any);
      await flushAsync();

      expect(provider.notifyActiveDelegation).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ text: 'append the displayed card' }),
      );
      expect(store.queueBelongsTo('deck_transport_brain', canonical)).toBe(true);
      expect(store.readSnapshotForRecipient('deck_transport_brain', canonical).pendingMessageEntries)
        .toEqual([expect.objectContaining({ clientMessageId: 'same-instance-earlier' })]);
      expect(store.readPrivateDispatchMaterial('deck_transport_brain', 'canonical-append-id', canonical))
        .toBeUndefined();
      expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'command.ack', commandId: 'append-canonical-action', status: 'accepted',
      }));
    } finally {
      await runtime.kill();
    }
  });

  it('waits for an optimistic queue row even when append arrives before its matching send', async () => {
    enablePreferenceFeature();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    // Hold session.send on the real pre-dispatch async step (expandAgentSkillReferences)
    // since loadPreferenceProviderContext is now synchronous after project-identity migration.
    let releaseSkillExpand!: () => void;
    agentSkillsTestGate.next = () => new Promise<void>((resolve) => {
      releaseSkillExpand = resolve;
    });

    const store = getTransportQueueStore();
    let queued = false;
    const transportSend = vi.fn((text: string, clientMessageId: string) => {
      store.enqueue({
        sessionName: 'deck_transport_brain',
        clientMessageId,
        text,
        now: 100,
      });
      queued = true;
      return 'queued' as const;
    });
    const appendPendingMessagesToActiveTurn = vi.fn(async (ids: string[], notificationId: string) => {
      if (!queued) return { status: 'not_found' as const };
      const finalized = store.finalizeSentBatch('deck_transport_brain', ids, notificationId, 200);
      return {
        status: 'delivered' as const,
        entries: [{ clientMessageId: 'cmd-sync-race', text: 'append after registration' }],
        queueSnapshot: finalized.snapshot,
        deliveryFacts: finalized.deliveryFacts,
      };
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      appendPendingMessagesToActiveTurn,
      sending: true,
      get pendingCount() { return queued ? 1 : 0; },
      get pendingMessages() { return queued ? ['append after registration'] : []; },
      get pendingEntries() {
        return queued
          ? [{ clientMessageId: 'cmd-sync-race', text: 'append after registration' }]
          : [];
      },
    });

    // Exercise the harder ordering: the append frame reaches the daemon before
    // session.send has installed its in-flight barrier or registered the row.
    handleWebCommand({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      sessionName: 'deck_transport_brain',
      clientMessageIds: ['cmd-sync-race'],
      commandId: 'cmd-sync-race-append',
    }, serverLink as any);
    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_transport_brain',
      text: 'append after registration',
      commandId: 'cmd-sync-race',
      origin: 'user_keyboard',
      userId: 'user-1',
    }, serverLink as any);

    await flushAsync();
    expect(transportSend).not.toHaveBeenCalled();
    expect(appendPendingMessagesToActiveTurn).not.toHaveBeenCalled();

    releaseSkillExpand();
    await waitForAsync(() => serverLink.send.mock.calls.some(([payload]) => (
      payload?.type === 'command.ack'
      && payload?.commandId === 'cmd-sync-race-append'
      && payload?.status === 'accepted'
    )));

    expect(transportSend).toHaveBeenCalledOnce();
    expect(appendPendingMessagesToActiveTurn).toHaveBeenCalledOnce();
    expect(appendPendingMessagesToActiveTurn).toHaveBeenCalledWith(
      ['cmd-sync-race'],
      'cmd-sync-race-append',
      undefined,
      { allowDispatchAsNewTurn: true },
    );
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
      commandId: 'cmd-sync-race-append',
      status: 'error',
      error: 'Queued message not found',
    }));

    const pollTimerHandles = setTimeoutSpy.mock.calls.flatMap((call, index) => (
      call[1] === 25 // TRANSPORT_QUEUE_SEND_SYNC_POLL_MS
        ? [setTimeoutSpy.mock.results[index]?.value]
        : []
    )).filter(Boolean);
    const clearedHandles = new Set(clearTimeoutSpy.mock.calls.map(([handle]) => handle));
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    expect(pollTimerHandles.length).toBeGreaterThan(0);
    expect(pollTimerHandles.every((handle) => clearedHandles.has(handle))).toBe(true);
  });

  it('rejects an oversized active-turn append before invoking the runtime', async () => {
    const appendPendingMessagesToActiveTurn = vi.fn();
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      appendPendingMessagesToActiveTurn,
      sending: true,
      pendingCount: 1,
      pendingMessages: ['queued'],
      pendingEntries: [{ clientMessageId: 'queued-1', text: 'queued' }],
    });

    handleWebCommand({
      type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES,
      sessionName: 'deck_transport_brain',
      clientMessageIds: Array.from(
        { length: TRANSPORT_QUEUE_APPEND_MAX_ENTRIES + 1 },
        (_, index) => `queued-${index}`,
      ),
      commandId: 'cmd-append-oversized',
    }, serverLink as any);
    await flushAsync();

    expect(appendPendingMessagesToActiveTurn).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-append-oversized',
      status: 'error',
      error: 'Invalid queued message selection',
    }));
  });

  it('deduplicates concurrent session.restart requests for the same transport session', async () => {
    let resolveRestart: (() => void) | null = null;
    relaunchSessionWithSettingsMock.mockImplementation(
      () => new Promise<void>((resolve) => {
        resolveRestart = resolve;
      }),
    );

    handleWebCommand({ type: 'session.restart', sessionName: 'deck_transport_brain', agentType: 'claude-code-sdk' }, serverLink as any);
    handleWebCommand({ type: 'session.restart', sessionName: 'deck_transport_brain', agentType: 'claude-code-sdk' }, serverLink as any);

    await flushAsync();
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(1);

    resolveRestart?.();
    await flushAsync();
    await flushAsync();
  });

  it('maps MCP restart to resume by default and reset to fresh without creating an unknown session', async () => {
    relaunchSessionWithSettingsMock.mockResolvedValue(undefined);

    await expect(restartSessionNow('deck_transport_brain')).resolves.toBe(true);
    expect(relaunchSessionWithSettingsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'deck_transport_brain' }),
      { fresh: false },
    );

    await expect(restartSessionNow('deck_transport_brain', { reset: true })).resolves.toBe(true);
    expect(relaunchSessionWithSettingsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'deck_transport_brain' }),
      { fresh: true },
    );

    getSessionMock.mockReturnValueOnce(undefined);
    await expect(restartSessionNow('deck_missing_brain')).resolves.toBe(false);
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(2);
  });

  it('deduplicates equal MCP restarts but serializes a reset so start-over is never swallowed', async () => {
    let releaseFirst: (() => void) | undefined;
    relaunchSessionWithSettingsMock
      .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirst = resolve; }))
      .mockResolvedValueOnce(undefined);

    const first = restartSessionNow('deck_transport_brain');
    const duplicate = restartSessionNow('deck_transport_brain');
    const reset = restartSessionNow('deck_transport_brain', { reset: true });
    await flushAsync();
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledTimes(1);

    releaseFirst?.();
    await expect(Promise.all([first, duplicate, reset])).resolves.toEqual([true, true, true]);
    expect(relaunchSessionWithSettingsMock.mock.calls.map(([, options]) => options)).toEqual([
      { fresh: false },
      { fresh: true },
    ]);
  });

  it('skips terminal subscribe and snapshot requests for transport sessions', async () => {
    getTransportRuntimeMock.mockReturnValue(undefined);
    handleWebCommand({ type: 'terminal.subscribe', session: 'deck_transport_brain' }, serverLink as any);
    handleWebCommand({ type: 'terminal.snapshot_request', sessionName: 'deck_transport_brain' }, serverLink as any);
    await waitForAsync(() => launchTransportSessionMock.mock.calls.length > 0);

    expect(terminalSubscribeMock).not.toHaveBeenCalled();
    expect(terminalRequestSnapshotMock).not.toHaveBeenCalled();
    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain');
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'claude-code-sdk',
    }));
  });

  it('skips passive shell/script terminal subscriptions and releases any live shell stream', async () => {
    const unsubscribeShell = vi.fn();
    terminalSubscribeMock.mockReturnValueOnce(unsubscribeShell);
    getSessionMock.mockReturnValue({
      name: 'deck_shell_brain',
      projectName: 'transport',
      role: 'worker',
      agentType: 'shell',
      runtimeType: 'process',
      state: 'running',
    });

    handleWebCommand({ type: 'terminal.subscribe', session: 'deck_shell_brain', raw: false }, serverLink as any);
    await flushAsync();

    expect(terminalSubscribeMock).not.toHaveBeenCalled();

    handleWebCommand({ type: 'terminal.subscribe', session: 'deck_shell_brain', raw: true }, serverLink as any);
    await flushAsync();

    expect(terminalSubscribeMock).toHaveBeenCalledTimes(1);

    handleWebCommand({ type: 'terminal.subscribe', session: 'deck_shell_brain', raw: false }, serverLink as any);
    await flushAsync();

    expect(unsubscribeShell).toHaveBeenCalledTimes(1);
    expect(terminalSubscribeMock).toHaveBeenCalledTimes(1);

    getSessionMock.mockReturnValue({
      name: 'deck_script_brain',
      projectName: 'transport',
      role: 'worker',
      agentType: 'script',
      runtimeType: 'process',
      state: 'running',
    });

    handleWebCommand({ type: 'terminal.subscribe', session: 'deck_script_brain', raw: false }, serverLink as any);
    await flushAsync();

    expect(terminalSubscribeMock).toHaveBeenCalledTimes(1);
  });

  it('skips tmux resize for transport sessions', async () => {
    handleWebCommand({ type: 'session.resize', sessionName: 'deck_transport_brain', cols: 200, rows: 50 }, serverLink as any);
    await flushAsync();

    expect(resizeSessionMock).not.toHaveBeenCalled();
  });

  it('forwards transport approval responses to the live runtime and rebroadcasts them', async () => {
    const respondApproval = vi.fn().mockResolvedValue(undefined);
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'copilot-sdk',
      runtimeType: 'transport',
      state: 'running',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-1',
      respondApproval,
    });

    await handleWebCommand({
      type: TRANSPORT_MSG.APPROVAL_RESPONSE,
      sessionId: 'deck_transport_brain',
      requestId: 'approval-1',
      approved: true,
    }, serverLink as any);
    await flushAsync();

    expect(respondApproval).toHaveBeenCalledWith('approval-1', true);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TRANSPORT_MSG.APPROVAL_RESPONSE,
      sessionId: 'deck_transport_brain',
      requestId: 'approval-1',
      approved: true,
    }));
  });

  it('keeps transport approval feedback on the priority lane while a send control lock is held', async () => {
    let resolveRuntimeConfig: ((value: unknown) => void) | null = null;
    getQwenRuntimeConfigMock.mockReturnValueOnce(new Promise((resolve) => {
      resolveRuntimeConfig = resolve;
    }));
    const setAgentId = vi.fn();
    const respondApproval = vi.fn().mockResolvedValue(undefined);
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      qwenAvailableModels: ['qwen-plus', 'qwen-max'],
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      setAgentId,
      respondApproval,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model qwen-max',
      commandId: 'cmd-feedback-priority-model',
    }, serverLink as any);
    await flushAsync();

    handleWebCommand({
      type: TRANSPORT_MSG.APPROVAL_RESPONSE,
      sessionId: 'deck_transport_brain',
      requestId: 'approval-priority',
      approved: false,
    }, serverLink as any);

    expect(respondApproval).toHaveBeenCalledWith('approval-priority', false);
    expect(setAgentId).not.toHaveBeenCalled();

    resolveRuntimeConfig?.({ availableModels: ['qwen-plus', 'qwen-max'] });
    await flushAsync();
    await flushAsync();
  });

});
