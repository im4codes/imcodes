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

describe('handleWebCommand transport queue behavior (provider models & ask promotion)', () => {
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

  it('switches model for copilot-sdk transport sessions via /model', async () => {
    const setAgentId = vi.fn();
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'copilot-sdk',
      runtimeType: 'transport',
      state: 'running',
      requestedModel: 'gpt-5.4',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-1',
      setAgentId,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model gpt-5.4-mini',
      commandId: 'cmd-model-copilot',
    }, serverLink as any);
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('gpt-5.4-mini');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'gpt-5.4-mini',
      activeModel: 'gpt-5.4-mini',
      modelDisplay: 'gpt-5.4-mini',
    }));
  });

  it('recovers errored/unloaded copilot-sdk sessions via /model auto and /effort without queuing for reconnect', async () => {
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'copilot-sdk',
      runtimeType: 'transport',
      state: 'error',
      requestedModel: 'claude-sonnet-4.6',
      effort: 'high',
      sessionInstanceId: 'inst-copilot-1',
      createdAt: 1000,
    });
    getTransportRuntimeMock.mockReturnValue(undefined);

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model auto',
      commandId: 'cmd-offline-model-auto',
    }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(getResendEntries('deck_transport_brain')).toEqual([]);
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'auto',
      activeModel: 'auto',
      modelDisplay: 'auto',
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-model-auto',
      status: 'accepted',
    }));

    serverLink.send.mockClear();
    upsertSessionMock.mockClear();

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/effort low',
      commandId: 'cmd-offline-effort-low',
    }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(getResendEntries('deck_transport_brain')).toEqual([]);
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      effort: 'low',
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-effort-low',
      status: 'accepted',
    }));

    // Ordinary text still queues for reconnect on unloaded transport sessions
    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'hello after model recovery',
      commandId: 'cmd-offline-ordinary',
    }, serverLink as any);
    await flushAsync();
    expect(getResendEntries('deck_transport_brain')).toHaveLength(1);
    expect(getResendEntries('deck_transport_brain')[0]?.text).toBe('hello after model recovery');
    clearAllResend();
  });

  it('rejects invalid offline /model and proof-gated offline /effort without queuing for reconnect', async () => {
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();

    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'qoder-sdk',
      runtimeType: 'transport',
      state: 'error',
      sessionInstanceId: 'inst-qoder-1',
      createdAt: 1000,
    });
    getTransportRuntimeMock.mockReturnValue(undefined);

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model some-model',
      commandId: 'cmd-offline-qoder-model',
    }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(getResendEntries('deck_transport_brain')).toEqual([]);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-qoder-model',
      status: 'error',
    }));

    serverLink.send.mockClear();
    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/effort high',
      commandId: 'cmd-offline-qoder-effort',
    }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(getResendEntries('deck_transport_brain')).toEqual([]);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-qoder-effort',
      status: 'error',
    }));
    clearAllResend();
  });

  it('aborts offline /model switch with session_missing when session instance is replaced before mutex check', async () => {
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    const original = {
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'copilot-sdk',
      runtimeType: 'transport',
      state: 'error',
      requestedModel: 'claude-sonnet-4.6',
      sessionInstanceId: 'inst-old',
      createdAt: 1000,
    };
    const replacement = {
      ...original,
      sessionInstanceId: 'inst-new',
      createdAt: 2000,
    };
    let current = original;
    let runtimeReads = 0;
    getSessionMock.mockImplementation(() => current);
    getTransportRuntimeMock.mockImplementation(() => {
      runtimeReads += 1;
      // Call 1 runs before capturedInstanceId; call 2 runs right after
      // liveBeforeTransportDispatch and before the offline mutex re-check.
      if (runtimeReads === 2) {
        current = replacement;
      }
      return undefined;
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model auto',
      commandId: 'cmd-offline-replaced',
    }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(runtimeReads).toBe(2);
    expect(upsertSessionMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      expect.anything(),
      expect.anything(),
    );
    expect(getResendEntries('deck_transport_brain')).toEqual([]);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-replaced',
      status: 'error',
      error: 'session_missing',
    }));
    clearAllResend();
  });

  it('rebinds latest record and runtime when launch completes during async offline /model validation', async () => {
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    const initialRecord = {
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'error',
      providerSessionId: 'old-qwen-sid',
      runtimeEpoch: 'old-epoch',
      requestedModel: 'coder-model',
      qwenAvailableModels: ['coder-model', 'qwen3-coder-plus'],
      sessionInstanceId: 'inst-qwen-rebind',
      createdAt: 1000,
    };
    const launchedRecord = {
      ...initialRecord,
      state: 'idle',
      providerSessionId: 'new-qwen-sid',
      runtimeEpoch: 'new-epoch',
    };
    const setAgentId = vi.fn();
    let currentRecord = initialRecord;
    let currentRuntime: any = undefined;
    getSessionMock.mockImplementation(() => currentRecord);
    getTransportRuntimeMock.mockImplementation(() => currentRuntime);

    let resolveValidation!: (val: any) => void;
    getQwenRuntimeConfigMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveValidation = resolve;
    }));

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model qwen3-coder-plus',
      commandId: 'cmd-offline-model-rebind',
    }, serverLink as any);
    await vi.waitFor(() => expect(getQwenRuntimeConfigMock).toHaveBeenCalledTimes(1));

    // Launch completes while async model validation is still in flight
    currentRecord = launchedRecord;
    currentRuntime = { providerSessionId: 'new-qwen-sid', setAgentId };
    resolveValidation({ availableModels: ['coder-model', 'qwen3-coder-plus'] });
    await flushAsync();
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('qwen3-coder-plus');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'qwen3-coder-plus',
      activeModel: 'qwen3-coder-plus',
      providerSessionId: 'new-qwen-sid',
      runtimeEpoch: 'new-epoch',
      state: 'idle',
    }));
    expect(getResendEntries('deck_transport_brain')).toEqual([]);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-model-rebind',
      status: 'accepted',
    }));
    clearAllResend();
  });

  it('rebinds latest record and runtime when launch completes during async offline /effort validation and rejects replaced instances', async () => {
    const { clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    const initialRecord = {
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'error',
      providerSessionId: 'old-codex-sid',
      runtimeEpoch: 'old-codex-epoch',
      requestedModel: 'gpt-5.4',
      effort: 'high',
      sessionInstanceId: 'inst-codex-rebind',
      createdAt: 1000,
    };
    const launchedRecord = {
      ...initialRecord,
      state: 'idle',
      providerSessionId: 'new-codex-sid',
      runtimeEpoch: 'new-codex-epoch',
    };
    const setEffort = vi.fn();
    let currentRecord = initialRecord;
    let currentRuntime: any = undefined;
    getSessionMock.mockImplementation(() => currentRecord);
    getTransportRuntimeMock.mockImplementation(() => currentRuntime);

    let resolveListModels!: (val: any) => void;
    getProviderMock.mockReturnValue({
      id: 'codex-sdk',
      listModels: vi.fn(() => new Promise((resolve) => { resolveListModels = resolve; })),
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/effort low',
      commandId: 'cmd-offline-effort-rebind',
    }, serverLink as any);
    await vi.waitFor(() => expect(resolveListModels).toBeDefined());

    currentRecord = launchedRecord;
    currentRuntime = { providerSessionId: 'new-codex-sid', setEffort };
    resolveListModels({
      models: [{ id: 'gpt-5.4', supportedEffortLevels: ['low', 'medium', 'high'] }],
    });
    await flushAsync();
    await flushAsync();

    expect(setEffort).toHaveBeenCalledWith('low');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      effort: 'low',
      providerSessionId: 'new-codex-sid',
      runtimeEpoch: 'new-codex-epoch',
      state: 'idle',
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-effort-rebind',
      status: 'accepted',
    }));

    // Instance replaced while async effort validation is in flight -> error ack, no mutation
    serverLink.send.mockClear();
    upsertSessionMock.mockClear();
    setEffort.mockClear();
    currentRecord = initialRecord;
    currentRuntime = undefined;
    let resolveReplaced!: (val: any) => void;
    getProviderMock.mockReturnValue({
      id: 'codex-sdk',
      listModels: vi.fn(() => new Promise((resolve) => { resolveReplaced = resolve; })),
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/effort low',
      commandId: 'cmd-offline-effort-replaced-async',
    }, serverLink as any);
    await vi.waitFor(() => expect(resolveReplaced).toBeDefined());

    currentRecord = { ...initialRecord, sessionInstanceId: 'inst-codex-other', createdAt: 2000 };
    currentRuntime = { providerSessionId: 'other-codex-sid', setEffort };
    resolveReplaced({
      models: [{ id: 'gpt-5.4', supportedEffortLevels: ['low', 'medium', 'high'] }],
    });
    await flushAsync();
    await flushAsync();

    expect(setEffort).not.toHaveBeenCalled();
    expect(upsertSessionMock).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-effort-replaced-async',
      status: 'error',
    }));
    clearAllResend();
  });

  it('rebinds latest record and runtime when launch completes during Qwen preset lookup after model validation', async () => {
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    const initialRecord = {
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'error',
      ccPreset: 'my-qwen-preset',
      providerSessionId: 'old-qwen-preset-sid',
      runtimeEpoch: 'old-qwen-preset-epoch',
      requestedModel: 'qwen-a',
      qwenAvailableModels: ['qwen-a', 'qwen-b'],
      sessionInstanceId: 'inst-qwen-preset-rebind',
      createdAt: 1000,
    };
    const launchedRecord = {
      ...initialRecord,
      state: 'idle',
      providerSessionId: 'new-qwen-preset-sid',
      runtimeEpoch: 'new-qwen-preset-epoch',
    };
    const setAgentId = vi.fn();
    let currentRecord = initialRecord;
    let currentRuntime: any = undefined;
    getSessionMock.mockImplementation(() => currentRecord);
    getTransportRuntimeMock.mockImplementation(() => currentRuntime);
    getQwenRuntimeConfigMock.mockResolvedValue({ availableModels: ['qwen-a', 'qwen-b'] });

    let resolvePresetLookup!: (val: any) => void;
    getPresetMock.mockImplementationOnce(() => new Promise((resolve) => {
      // Runs inside getQwenPresetTransportConfig AFTER resolveValidatedModelList resolved
      resolvePresetLookup = resolve;
    }));

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model qwen-b',
      commandId: 'cmd-offline-qwen-preset-rebind',
    }, serverLink as any);
    await vi.waitFor(() => expect(resolvePresetLookup).toBeDefined());

    // Launch completes during preset lookup
    currentRecord = launchedRecord;
    currentRuntime = { providerSessionId: 'new-qwen-preset-sid', setAgentId };
    resolvePresetLookup({
      name: 'my-qwen-preset',
      env: {},
      contextWindow: 512_000,
      availableModels: [{ id: 'qwen-a' }, { id: 'qwen-b' }],
      defaultModel: 'qwen-a',
    });
    await flushAsync();
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('qwen-b');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'qwen-b',
      activeModel: 'qwen-b',
      providerSessionId: 'new-qwen-preset-sid',
      runtimeEpoch: 'new-qwen-preset-epoch',
      state: 'idle',
      presetContextWindow: 512_000,
    }));
    expect(getResendEntries('deck_transport_brain')).toEqual([]);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-qwen-preset-rebind',
      status: 'accepted',
    }));
    clearAllResend();
  });

  it('rejects OpenCode /model switch when runtime comes online mid-lookup with a mismatched bound preset endpoint', async () => {
    const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    const initialRecord = {
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'opencode-sdk',
      runtimeType: 'transport',
      state: 'error',
      ccPreset: 'my-oc-preset',
      providerSessionId: 'old-oc-sid',
      runtimeEpoch: 'old-oc-epoch',
      requestedModel: 'custom/old-model',
      sessionInstanceId: 'inst-oc-rebind',
      createdAt: 1000,
    };
    const launchedRecord = {
      ...initialRecord,
      state: 'idle',
      providerSessionId: 'new-oc-sid',
      runtimeEpoch: 'new-oc-epoch',
    };
    const setAgentId = vi.fn();
    const setSystemPrompt = vi.fn();
    let currentRecord = initialRecord;
    let currentRuntime: any = undefined;
    getSessionMock.mockImplementation(() => currentRecord);
    getTransportRuntimeMock.mockImplementation(() => currentRuntime);

    let resolveDiskConfig!: (val: any) => void;
    getOpencodePresetTransportConfigMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveDiskConfig = resolve;
    }));

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model new-model',
      commandId: 'cmd-offline-oc-endpoint-mismatch',
    }, serverLink as any);
    await vi.waitFor(() => expect(resolveDiskConfig).toBeDefined());

    // Same logical session comes online with the OLD bound endpoint while disk preset lookup is in flight
    currentRecord = launchedRecord;
    currentRuntime = {
      providerSessionId: 'new-oc-sid',
      setAgentId,
      setSystemPrompt,
      getOpencodePreset: () => ({
        providerId: 'custom',
        hostIdentityKey: 'https://old-endpoint.example/v1',
        presetName: 'my-oc-preset',
        baseUrl: 'https://old-endpoint.example/v1',
        availableModels: ['custom/old-model'],
      }),
    };
    resolveDiskConfig({
      model: 'custom/new-model',
      contextWindow: 128_000,
      opencodePreset: {
        providerId: 'custom',
        hostIdentityKey: 'https://new-endpoint.example/v1',
        presetName: 'my-oc-preset',
        baseUrl: 'https://new-endpoint.example/v1',
        availableModels: ['custom/new-model'],
      },
    });
    await flushAsync();
    await flushAsync();

    expect(setAgentId).not.toHaveBeenCalled();
    expect(setSystemPrompt).not.toHaveBeenCalled();
    expect(upsertSessionMock).not.toHaveBeenCalled();
    expect(getResendEntries('deck_transport_brain')).toEqual([]);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-offline-oc-endpoint-mismatch',
      status: 'error',
    }));
    clearAllResend();
  });

  it('switches model for kimi-sdk transport sessions via /model', async () => {
    const setAgentId = vi.fn();
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'kimi-sdk',
      runtimeType: 'transport',
      state: 'running',
      requestedModel: 'moonshot-v1-auto',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-1',
      setAgentId,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model moonshot-v1-auto,thinking',
      commandId: 'cmd-model-kimi',
    }, serverLink as any);
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('moonshot-v1-auto,thinking');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'moonshot-v1-auto,thinking',
      activeModel: 'moonshot-v1-auto,thinking',
      modelDisplay: 'moonshot-v1-auto,thinking',
    }));
  });

  it('validates /model against preset catalog for kimi-sdk preset sessions', async () => {
    const setAgentId = vi.fn();
    getPresetMock.mockResolvedValue({
      name: 'glm5.3',
      env: {},
      contextWindow: 1_000_000,
      availableModels: [{ id: 'glm-5.3-flash' }, { id: 'glm-5.3' }],
      defaultModel: 'glm-5.3[1m]',
    });
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'kimi-sdk',
      runtimeType: 'transport',
      state: 'running',
      ccPreset: 'glm5.3',
      presetContextWindow: 1_000_000,
      requestedModel: 'glm-5.3-flash',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-1',
      setAgentId,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model glm-5.3',
      commandId: 'cmd-model-kimi-preset',
    }, serverLink as any);
    await flushAsync();

    expect(getPresetMock).toHaveBeenCalledWith('glm5.3');
    expect(setAgentId).toHaveBeenCalledWith('glm-5.3');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'glm-5.3',
      activeModel: 'glm-5.3',
      modelDisplay: 'glm-5.3',
    }));
  });

  it('switches model for grok-sdk transport sessions via /model', async () => {
    const setAgentId = vi.fn();
    getProviderMock.mockReturnValue({
      listModels: vi.fn().mockResolvedValue({
        models: [{ id: 'grok-build' }, { id: 'grok-build-fast' }],
        defaultModel: 'grok-build',
        isAuthenticated: true,
      }),
    });
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'grok-sdk',
      runtimeType: 'transport',
      state: 'running',
      requestedModel: 'grok-build',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-grok',
      setAgentId,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model grok-build-fast',
      commandId: 'cmd-model-grok',
    }, serverLink as any);
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('grok-build-fast');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'grok-build-fast',
      activeModel: 'grok-build-fast',
      modelDisplay: 'grok-build-fast',
    }));
  });

  it('switches model for agy-sdk transport sessions via /model', async () => {
    const setAgentId = vi.fn();
    getProviderMock.mockReturnValue({
      listModels: vi.fn().mockResolvedValue({
        models: [{ id: 'gemini-2.5-pro' }, { id: 'gemini-2.5-flash' }],
        defaultModel: 'gemini-2.5-pro',
        isAuthenticated: true,
      }),
    });
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: AGY_SDK_PROVIDER_ID,
      runtimeType: 'transport',
      state: 'running',
      requestedModel: 'gemini-2.5-pro',
      activeModel: 'gemini-2.5-pro',
      modelDisplay: 'gemini-2.5-pro',
      providerSessionId: 'provider-route-agy',
      sessionInstanceId: 'agy-instance',
      runtimeEpoch: 'agy-epoch',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-agy',
      recipientIdentity: { sessionInstanceId: 'agy-instance', runtimeEpoch: 'agy-epoch' },
      setAgentId,
      getStatus: () => 'streaming',
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model gemini-2.5-flash',
      commandId: 'cmd-model-agy',
    }, serverLink as any);
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('gemini-2.5-flash');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'gemini-2.5-flash',
      activeModel: 'gemini-2.5-pro',
      modelDisplay: 'gemini-2.5-pro',
    }));
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'assistant.text', expect.objectContaining({
      noticeCode: DAEMON_USER_NOTICE_CODE.MODEL_SWITCH_PENDING,
    }), expect.any(Object));
  });

  it('switches model for muse-code-sdk transport sessions via /model', async () => {
    const setAgentId = vi.fn();
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'muse-code-sdk',
      runtimeType: 'transport',
      state: 'running',
      requestedModel: 'muse-spark',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-muse',
      setAgentId,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model muse-spark-1.3',
      commandId: 'cmd-model-muse',
    }, serverLink as any);
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('muse-spark-1.3');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'muse-spark-1.3',
      activeModel: 'muse-spark-1.3',
      modelDisplay: 'muse-spark-1.3',
    }));
  });

  it('rejects an unadvertised grok-sdk model without mutating the session', async () => {
    const setAgentId = vi.fn();
    getProviderMock.mockReturnValue({
      listModels: vi.fn().mockResolvedValue({ models: [{ id: 'grok-build' }], isAuthenticated: true }),
    });
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'grok-sdk',
      runtimeType: 'transport',
      state: 'running',
    });
    getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-grok', setAgentId });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model invented-model',
      commandId: 'cmd-model-grok-invalid',
    }, serverLink as any);
    await flushAsync();

    expect(setAgentId).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'command.ack',
      expect.objectContaining({ status: 'error', error: 'Unknown Grok model: invented-model' }),
    );
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'assistant.text', expect.objectContaining({
      noticeCode: DAEMON_USER_NOTICE_CODE.UNKNOWN_MODEL, streaming: false, automation: true, memoryExcluded: true,
    }), expect.any(Object));
  });

  it('switches model for cursor-headless transport sessions via /model', async () => {
    const setAgentId = vi.fn();
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'cursor-headless',
      runtimeType: 'transport',
      state: 'running',
      requestedModel: 'gpt-5.2',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-1',
      setAgentId,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model claude-sonnet-4.6',
      commandId: 'cmd-model-cursor',
    }, serverLink as any);
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('claude-sonnet-4.6');
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: 'claude-sonnet-4.6',
      activeModel: 'claude-sonnet-4.6',
      modelDisplay: 'claude-sonnet-4.6',
    }));
  });

  it('rejects qoder-sdk /model switches without forwarding them as prompts', async () => {
    const setAgentId = vi.fn();
    const send = vi.fn();
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'qoder-sdk',
      runtimeType: 'transport',
      state: 'running',
      requestedModel: 'performance',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-qoder',
      setAgentId,
      send,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model qoder-next',
      commandId: 'cmd-model-qoder',
    }, serverLink as any);
    await flushAsync();

    expect(setAgentId).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'command.ack',
      expect.objectContaining({
        commandId: 'cmd-model-qoder',
        status: 'error',
        error: expect.stringContaining('Qoder model switching is proof-gated'),
      }),
    );
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      commandId: 'cmd-model-qoder',
      status: 'error',
      error: expect.stringContaining('Qoder model switching is proof-gated'),
    }));
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'assistant.text', expect.objectContaining({
      noticeCode: DAEMON_USER_NOTICE_CODE.MODEL_SWITCH_PROOF_GATED, streaming: false, automation: true, memoryExcluded: true,
    }), expect.any(Object));
  });

  it('acknowledges /model immediately without waiting for hanging or rejecting handleGetSessions quota probes', async () => {
    const setAgentId = vi.fn();
    let rejectSessionList!: (err: Error) => void;
    buildSessionListMock.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectSessionList = reject;
    }));
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'copilot-sdk',
      runtimeType: 'transport',
      state: 'running',
      requestedModel: 'gpt-5.4',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-1',
      setAgentId,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model gpt-5.4-mini',
      commandId: 'cmd-model-nonblocking-ack',
    }, serverLink as any);

    await waitForAsync(() => serverLink.send.mock.calls.some(([msg]) => msg?.type === 'command.ack' && msg?.commandId === 'cmd-model-nonblocking-ack'));
    expect(buildSessionListMock).toHaveBeenCalledTimes(1);
    expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      requestedModel: 'gpt-5.4-mini',
      activeModel: 'gpt-5.4-mini',
    }));
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', expect.objectContaining({
      commandId: 'cmd-model-nonblocking-ack',
      status: 'accepted',
    }));
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'assistant.text', expect.objectContaining({
      noticeCode: DAEMON_USER_NOTICE_CODE.MODEL_SWITCHED,
    }), expect.any(Object));

    rejectSessionList(new Error('quota probe failed'));
    await flushAsync();
  });

  it('preserves AGY session owner semantics while refreshing sessions asynchronously', async () => {
    let releaseApply!: () => void;
    const applyGate = new Promise<string>((resolve) => {
      releaseApply = () => resolve('live');
    });
    const staleRuntime = {
      supportsConfirmedModelSelection: true,
      applyAgentId: vi.fn(() => applyGate),
      pendingCount: 0,
      sending: false,
      getStatus: () => 'idle',
    };
    const agyRecord = {
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: AGY_SDK_PROVIDER_ID,
      runtimeType: 'transport',
      state: 'idle',
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 1,
      providerSessionId: 'agy-1',
    };
    getSessionMock.mockReturnValue(agyRecord);
    getTransportRuntimeMock.mockReturnValue(staleRuntime);

    const switching = switchSessionModelNow('deck_transport_brain', 'model-b', undefined, serverLink as any);
    // Replace the session owner while native model selection is in flight.
    getSessionMock.mockReturnValue({ ...agyRecord, sessionInstanceId: 'inst-2' });
    releaseApply();

    await expect(switching).resolves.toMatchObject({ ok: false, code: SESSION_MODEL_CONTROL_ERROR.SESSION_CHANGED });
    expect(upsertSessionMock).not.toHaveBeenCalled();
    expect(buildSessionListMock).not.toHaveBeenCalled();
  });

  it('rejects qoder-sdk thinking controls without forwarding them as prompts', async () => {
    const setEffort = vi.fn();
    const send = vi.fn();
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'qoder-sdk',
      runtimeType: 'transport',
      state: 'running',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'provider-route-qoder',
      setEffort,
      send,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/thinking high',
      commandId: 'cmd-effort-qoder',
    }, serverLink as any);
    await flushAsync();

    expect(setEffort).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'command.ack',
      expect.objectContaining({
        commandId: 'cmd-effort-qoder',
        status: 'error',
        error: expect.stringContaining('Qoder thinking/effort controls are proof-gated'),
      }),
    );
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'assistant.text', expect.objectContaining({
      noticeCode: DAEMON_USER_NOTICE_CODE.THINKING_LEVEL_UNSUPPORTED, streaming: false, automation: true, memoryExcluded: true,
    }), expect.any(Object));
  });

  describe('automatic supervision execution-pool START gate', () => {
    // Selecting an execution pool is a precondition for running supervision,
    // so the daemon START path has to refuse the same cases the UI and the
    // authoritative save refuse. A session persisted before the gate existed
    // still carries legacy pools, so the refusal cannot live at save time only.
    function seed(supervision: Record<string, unknown>) {
      const transportSend = vi.fn(() => 'sent');
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        projectName: 'transport',
        role: 'brain',
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        state: 'running',
        transportConfig: { supervision },
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: transportSend,
        pendingCount: 0,
      });
      return transportSend;
    }

    const SUPERVISED = {
      mode: 'supervised',
      backend: 'codex-sdk',
      model: 'gpt-5.3-codex-spark',
      timeoutMs: 12_000,
      promptVersion: 'supervision_decision_v1',
      maxParseRetries: 1,
      taskRunPromptVersion: 'task_run_status_v1',
    };

    const CONFIGURED_POOLS = {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [{
          agentType: 'codex-sdk',
          providerFamily: 'openai',
          runtimeType: 'transport',
          model: 'gpt-5.6-sol',
          capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6-sol',
        }],
        controls: {},
      },
      economyTaskPool: { configs: [], controls: {} },
    };

    async function send(text: string, commandId: string) {
      handleWebCommand({
        type: 'session.send',
        session: 'deck_transport_brain',
        text,
        commandId,
        uiLocale: 'zh-CN',
      }, serverLink as any);
      await flushAsync();
    }

    it('never gates a session with supervision turned off', async () => {
      // Turning supervision OFF is not an automatic run, so an unconfigured
      // pool must neither block the send nor warn about pools.
      const transportSend = seed({ mode: 'off' });

      await send('implement the feature', 'cmd-gate-off');

      expect(warnExecutionPoolUnconfiguredMock).not.toHaveBeenCalled();
      expect(queueTaskIntentMock).not.toHaveBeenCalled();
      expect(registerTaskIntentMock).not.toHaveBeenCalled();
      expect(transportSend).toHaveBeenCalled();
    });
  });

  describe('Hermes preset confirmed model switch', () => {
    const hermesRecord = {
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'hermes-acp',
      runtimeType: 'transport',
      state: 'idle',
      ccPreset: 'glm5.3',
      requestedModel: 'glm-5.3-flash',
      activeModel: 'glm-5.3-flash',
      modelDisplay: 'glm-5.3-flash',
      presetContextWindow: 1_000_000,
      sessionInstanceId: 'hermes-inst-1',
      runtimeEpoch: 1,
      providerSessionId: 'hermes-route-1',
    };

    beforeEach(() => {
      getPresetMock.mockResolvedValue({
        name: 'glm5.3',
        env: { ANTHROPIC_MODEL: 'glm-5.3-flash' },
        availableModels: [{ id: 'glm-5.3-flash' }, { id: 'glm-5' }],
      });
      getHermesPresetTransportConfigMock.mockResolvedValue({
        env: { IMCODES_CC_PRESET: 'glm5.3', HERMES_MODEL: 'glm-5' },
        model: 'glm-5',
        contextWindow: 1_000_000,
        systemPrompt: 'Authoritative runtime model: glm-5.',
      });
    });

    it('refuses Hermes preset switch when ACP rejects without mutating systemPrompt, record, or emitting switched notice', async () => {
      const setSystemPrompt = vi.fn();
      const applyAgentId = vi.fn().mockRejectedValue(new Error('Session is busy; switch models while the session is idle'));
      getSessionMock.mockReturnValue(hermesRecord);
      getTransportRuntimeMock.mockReturnValue({
        supportsConfirmedModelSelection: true,
        providerSessionId: 'hermes-route-1',
        applyAgentId,
        setSystemPrompt,
        pendingCount: 0,
        sending: false,
        getStatus: () => 'running',
      });

      const result = await switchSessionModelNow('deck_transport_brain', 'glm-5', undefined, serverLink as any);

      expect(result).toMatchObject({
        ok: false,
        code: SESSION_MODEL_CONTROL_ERROR.MODEL_SWITCH_FAILED,
        error: 'Session is busy; switch models while the session is idle',
      });
      expect(applyAgentId).toHaveBeenCalledWith('glm-5');
      expect(setSystemPrompt).not.toHaveBeenCalled();
      expect(upsertSessionMock).not.toHaveBeenCalled();
      expect(emitMock).not.toHaveBeenCalledWith(
        'deck_transport_brain',
        'assistant.text',
        expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.MODEL_SWITCHED }),
        expect.any(Object),
      );
    });

    it('records pending requestedModel and MODEL_SWITCH_PENDING on NEXT_START without mutating activeModel, systemPrompt, or emitting usage/MODEL_SWITCHED', async () => {
      const setSystemPrompt = vi.fn();
      const applyAgentId = vi.fn().mockResolvedValue('next_start');
      getSessionMock.mockReturnValue({ ...hermesRecord, providerSessionId: undefined });
      getTransportRuntimeMock.mockReturnValue({
        supportsConfirmedModelSelection: true,
        providerSessionId: undefined,
        applyAgentId,
        setSystemPrompt,
        pendingCount: 0,
        sending: false,
        getStatus: () => 'idle',
      });

      const result = await switchSessionModelNow('deck_transport_brain', 'glm-5', undefined, serverLink as any);

      expect(result).toMatchObject({ ok: true, model: 'glm-5', previousModel: 'glm-5.3-flash', applied: 'next_start' });
      expect(setSystemPrompt).not.toHaveBeenCalled();
      expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
        requestedModel: 'glm-5',
        activeModel: 'glm-5.3-flash',
        modelDisplay: 'glm-5.3-flash',
        transportConfig: expect.objectContaining({ hermesPendingModelSwitch: 'glm-5' }),
      }));
      expect(emitMock).not.toHaveBeenCalledWith(
        'deck_transport_brain',
        'usage.update',
        expect.anything(),
        expect.anything(),
      );
      expect(emitMock).not.toHaveBeenCalledWith(
        'deck_transport_brain',
        'assistant.text',
        expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.MODEL_SWITCHED }),
        expect.anything(),
      );
      expect(emitMock).toHaveBeenCalledWith(
        'deck_transport_brain',
        'assistant.text',
        expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.MODEL_SWITCH_PENDING }),
        expect.anything(),
      );

      // Unloaded runtime (undefined) likewise records pending state cleanly without premature activeModel/notification
      upsertSessionMock.mockClear();
      emitMock.mockClear();
      getSessionMock.mockReturnValue({ ...hermesRecord, providerSessionId: undefined });
      getTransportRuntimeMock.mockReturnValue(undefined);
      const unloadedRes = await switchSessionModelNow('deck_transport_brain', 'glm-5', undefined, serverLink as any);
      expect(unloadedRes).toMatchObject({ ok: true, model: 'glm-5', applied: 'next_start' });
      expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
        requestedModel: 'glm-5',
        activeModel: 'glm-5.3-flash',
        transportConfig: expect.objectContaining({ hermesPendingModelSwitch: 'glm-5' }),
      }));
      expect(emitMock).toHaveBeenCalledWith(
        'deck_transport_brain',
        'assistant.text',
        expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.MODEL_SWITCH_PENDING }),
        expect.anything(),
      );
      expect(emitMock).not.toHaveBeenCalledWith(
        'deck_transport_brain',
        'usage.update',
        expect.anything(),
        expect.anything(),
      );
    });

    it('confirms LIVE switch and rejects if runtime ownership changes mid-flight', async () => {
      const setSystemPrompt = vi.fn();
      let resolveSwitch!: (val: string) => void;
      const applyAgentId = vi.fn().mockImplementation(
        () => new Promise<string>((resolve) => { resolveSwitch = resolve; }),
      );
      getSessionMock.mockReturnValue(hermesRecord);
      getTransportRuntimeMock.mockReturnValue({
        supportsConfirmedModelSelection: true,
        providerSessionId: 'hermes-route-1',
        applyAgentId,
        setSystemPrompt,
        pendingCount: 0,
        sending: false,
        getStatus: () => 'idle',
      });

      // Live confirmation
      const okPromise = switchSessionModelNow('deck_transport_brain', 'glm-5', undefined, serverLink as any);
      await flushAsync();
      resolveSwitch('live');
      const okRes = await okPromise;
      expect(okRes).toMatchObject({ ok: true, model: 'glm-5', applied: 'live' });
      expect(setSystemPrompt).toHaveBeenCalledWith('Authoritative runtime model: glm-5.');
      expect(upsertSessionMock).toHaveBeenCalledWith(expect.objectContaining({
        requestedModel: 'glm-5',
        activeModel: 'glm-5',
      }));

      // Ownership change mid-flight refuses without mutating new owner
      upsertSessionMock.mockClear();
      setSystemPrompt.mockClear();
      const racePromise = switchSessionModelNow('deck_transport_brain', 'glm-5', undefined, serverLink as any);
      await flushAsync();
      getSessionMock.mockReturnValue({ ...hermesRecord, sessionInstanceId: 'hermes-inst-2' });
      resolveSwitch('live');
      const raceRes = await racePromise;
      expect(raceRes).toMatchObject({ ok: false, code: SESSION_MODEL_CONTROL_ERROR.SESSION_CHANGED });
      expect(setSystemPrompt).not.toHaveBeenCalled();
      expect(upsertSessionMock).not.toHaveBeenCalled();
    });

    it('uses running delegate route snapshot instead of mutated cc-presets.json on LIVE Hermes hot switch', async () => {
      const setSystemPrompt = vi.fn();
      const applyAgentId = vi.fn().mockResolvedValue('live');
      getSessionMock.mockReturnValue(hermesRecord);
      getTransportRuntimeMock.mockReturnValue({
        supportsConfirmedModelSelection: true,
        providerSessionId: 'hermes-route-1',
        applyAgentId,
        setSystemPrompt,
        pendingCount: 0,
        sending: false,
        getStatus: () => 'idle',
      });
      getProviderMock.mockImplementation((providerId: string) => (
        providerId === 'hermes-acp'
          ? {
              getRoutePresetSnapshot: (routeId: string) => (
                routeId === 'hermes-route-1'
                  ? {
                      presetSlug: 'glm5-3',
                      presetName: 'glm5.3',
                      authType: 'anthropic',
                      baseUrl: 'https://old-live-route.example/api/anthropic',
                      contextWindow: 1_000_000,
                    }
                  : undefined
              ),
            }
          : undefined
      ));
      getHermesPresetTransportConfigMock.mockResolvedValue({
        env: { IMCODES_CC_PRESET: 'glm5.3', HERMES_MODEL: 'glm-9' },
        model: 'glm-9',
        contextWindow: 128_000,
        systemPrompt: 'Authoritative provider endpoint: https://mutated-live.example/v1. Authoritative runtime model: glm-9.',
      });

      const res = await switchSessionModelNow('deck_transport_brain', 'glm-5', undefined, serverLink as any);
      expect(res).toMatchObject({ ok: true, model: 'glm-5', applied: 'live' });
      expect(getHermesPresetTransportConfigMock).not.toHaveBeenCalled();
      expect(setSystemPrompt).toHaveBeenCalledWith(
        expect.stringContaining('Authoritative provider endpoint: https://old-live-route.example/api/anthropic.'),
      );
      expect(setSystemPrompt).toHaveBeenCalledWith(
        expect.stringContaining('Authoritative runtime model: glm-5.'),
      );
      getProviderMock.mockReset();
    });
  });

  describe('BYOK preset model-switch contextWindowSource and authority', () => {
    it.each([
      { agentType: 'qwen', model: 'qwen3.5-plus', models: ['qwen3.5-plus', 'qwen3-max'] },
      { agentType: 'claude-code-sdk', model: 'claude-sonnet-4', models: ['claude-sonnet-4', 'claude-haiku-4-5'] },
      { agentType: 'codex-sdk', model: 'gpt-5.4', models: ['gpt-5.4', 'gpt-5.3'] },
      { agentType: 'deepseek-harness', model: 'glm-5', models: ['glm-5', 'MiniMax-M2.7'] },
      { agentType: 'pi', model: 'claude-haiku-4-5', models: ['claude-haiku-4-5', 'qwen3.5-plus'] },
      { agentType: 'kimi-sdk', model: 'kimi-k2.5', models: ['kimi-k2.5', 'kimi-k2'] },
    ])('keeps presetContextWindow=458000 authoritative over built-in model inference and emits contextWindowSource=preset for $agentType', async ({ agentType, model, models }) => {
      emitMock.mockClear();
      upsertSessionMock.mockClear();
      getPresetMock.mockResolvedValue({
        name: 'custom-byok',
        contextWindow: 458_000,
        env: { ANTHROPIC_BASE_URL: 'https://byok.example/v1' },
        availableModels: models.map((id) => ({ id })),
      });
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        projectName: 'transport',
        role: 'brain',
        agentType,
        runtimeType: 'transport',
        state: 'idle',
        ccPreset: 'custom-byok',
        presetContextWindow: 458_000,
        qwenAvailableModels: agentType === 'qwen' ? models : undefined,
        codexAvailableModels: agentType === 'codex-sdk' ? models : undefined,
      });
      getTransportRuntimeMock.mockReturnValue({
        setAgentId: vi.fn(),
        setSystemPrompt: vi.fn(),
        pendingCount: 0,
        sending: false,
        getStatus: () => 'idle',
      });

      const res = await switchSessionModelNow('deck_transport_brain', model, undefined, serverLink as any);
      expect(res).toMatchObject({ ok: true, model });
      expect(emitMock).toHaveBeenCalledWith(
        'deck_transport_brain',
        'usage.update',
        {
          model,
          contextWindow: 458_000,
          contextWindowSource: 'preset',
        },
        expect.anything(),
      );
    });
  });

  describe('prematurely terminated ask.question promotion to async answerability', () => {
    const ackCalls = (commandId: string) => serverLink.send.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((msg) => msg.type === 'command.ack' && msg.commandId === commandId);

    beforeEach(() => {
      transportRelayTesting.resetRelayState();
      resetAskAnswerLedgerForTests();
      resetSessionCommandDedupForTests();
    });

    it('promotes blocking ask.question end-to-end across unrelated message, idle, restart recovery, and closes on native tool.result while keeping MCP surfaced open', async () => {
      const send = vi.fn(() => 'sent');
      let livePending = true;
      let onToolCb: ((sid: string, tool: any) => void) | undefined;
      let onCompleteCb: ((sid: string, msg: any) => void) | undefined;
      const mockProvider = {
        id: 'claude-code-sdk',
        onDelta: vi.fn(() => () => {}),
        onComplete: vi.fn((cb: any) => { onCompleteCb = cb; return () => {}; }),
        onError: vi.fn(() => () => {}),
        onToolCall: vi.fn((cb: any) => { onToolCb = cb; }),
        onStatus: vi.fn(() => () => {}),
        onUsage: vi.fn(() => () => {}),
        onApprovalRequest: vi.fn(() => {}),
        resolvePendingQuestion: vi.fn(() => 'no_pending'),
        hasPendingQuestion: vi.fn(() => livePending),
      };
      getProviderMock.mockReturnValue(mockProvider);
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'deck_transport_brain',
        send,
        cancel: vi.fn(async () => {}),
        pendingCount: 0,
        pendingMessages: [],
        pendingEntries: [],
        pendingVersion: 1,
        getStatus: () => 'idle',
      });

      // Capture timeline events emitted by transport-relay and forward into command-handler's listeners
      const emittedHistory: Array<{ eventId: string; type: string; payload: Record<string, unknown> }> = [];
      emitMock.mockImplementation((sessionId: string, type: string, payload: Record<string, unknown>, opts?: { eventId?: string }) => {
        const eventId = opts?.eventId ?? `evt-${emittedHistory.length + 1}`;
        const evt = { eventId, sessionId, type, payload };
        const existingIdx = emittedHistory.findIndex((e) => e.eventId === eventId);
        if (existingIdx >= 0) emittedHistory[existingIdx] = evt;
        else emittedHistory.push(evt);
        for (const listener of timelineEmitterListeners) listener(evt);
        return evt;
      });
      vi.mocked(timelineStore.readByTypesPreferred).mockImplementation(async (name) => (
        name === 'deck_transport_brain' ? emittedHistory as any : []
      ));

      wireProviderToRelay(mockProvider as any);

      // 1. Live blocking question emitted while hasPendingQuestion=true -> waitMs=120_000
      const toolUseId = 'call_e2e_promo';
      onToolCb?.('deck_transport_brain', {
        id: toolUseId,
        name: 'AskUserQuestion',
        status: 'complete',
        input: { questions: [{ question: 'Promote e2e?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
      });
      expect(emittedHistory.at(-1)?.payload).toMatchObject({ toolUseId, waitMs: 120_000 });

      // 2. Unrelated user message without askToolUseId must NOT cancel promotion
      for (const listener of timelineEmitterListeners) {
        listener({ eventId: 'u-unrelated', sessionId: 'deck_transport_brain', type: 'user.message', payload: { text: 'Check status' } });
      }

      // 3. Premature completion / idle after wait drops promotes SAME eventId to nonBlocking=true
      livePending = false;
      onCompleteCb?.('deck_transport_brain', { id: 'm1', sessionId: 'deck_transport_brain', kind: 'text', role: 'assistant', content: '', timestamp: Date.now(), status: 'complete' });
      const promotedEvt = emittedHistory.find((e) => e.payload.toolUseId === toolUseId);
      expect(promotedEvt?.payload).toMatchObject({ toolUseId, nonBlocking: true });
      expect(promotedEvt?.payload).not.toHaveProperty('waitMs');

      // 4. Simulate daemon restart (wipe ledger) -> recovery from persisted history accepts ask.answer cleanly!
      resetAskAnswerLedgerForTests();
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId,
        commandId: 'cmd-e2e-recovered',
        answer: 'Yes',
      }, serverLink as any);
      await flushAsync();
      expect(send).toHaveBeenCalledWith(
        'Yes',
        'cmd-e2e-recovered',
        undefined,
        undefined,
        expect.objectContaining({
          deliveryMode: 'append',
          timelineCommitted: true,
          providerText: expect.stringContaining('Promote e2e?'),
        }),
      );
      expect(ackCalls('cmd-e2e-recovered')).toEqual([expect.objectContaining({ status: 'accepted', delivery: 'sent' })]);

      // 5. Native answered tool.result closes a promoted native question (even after ledger reset / restart)
      const nativeDoneId = 'call_e2e_native_done';
      livePending = true;
      onToolCb?.('deck_transport_brain', {
        id: nativeDoneId,
        name: 'AskUserQuestion',
        status: 'complete',
        input: { questions: [{ question: 'Native answered?', options: [{ label: 'Yes' }] }] },
      });
      livePending = false;
      onCompleteCb?.('deck_transport_brain', { id: 'm2', sessionId: 'deck_transport_brain', kind: 'text', role: 'assistant', content: '', timestamp: Date.now(), status: 'complete' });
      onToolCb?.('deck_transport_brain', { id: nativeDoneId, name: 'tool', status: 'complete', output: 'Yes' });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: nativeDoneId,
        commandId: 'cmd-native-dup-live',
        answer: 'No',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-native-dup-live')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED })]);

      resetAskAnswerLedgerForTests();
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: nativeDoneId,
        commandId: 'cmd-native-dup-restart',
        answer: 'No',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-native-dup-restart')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);

      // 6. Counterexample: MCP ask_user with surfaced ack remains answerable
      const mcpSurfacedId = 'call_e2e_mcp_surfaced';
      onToolCb?.('deck_transport_brain', {
        id: mcpSurfacedId,
        name: 'mcp_imcodes-memory_ask_user',
        status: 'complete',
        input: { questions: [{ question: 'MCP surfaced?', options: [{ label: 'Proceed' }] }] },
      });
      onToolCb?.('deck_transport_brain', {
        id: mcpSurfacedId,
        name: 'tool',
        status: 'complete',
        output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 1 }),
      });
      resetAskAnswerLedgerForTests();
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: mcpSurfacedId,
        commandId: 'cmd-mcp-surfaced-ans',
        answer: 'Proceed',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-mcp-surfaced-ans')).toEqual([expect.objectContaining({ status: 'accepted', delivery: 'sent' })]);

      // 7. Failed native tool.result shapes (provider status='error', timeline is_error: true, status: 'error') never close or falsely mark promoted native ask as answered
      for (const [suffix, emitFailure] of [
        ['provider_status_error', (id: string) => onToolCb?.('deck_transport_brain', { id, name: 'tool', status: 'error', output: 'aborted' })],
        ['timeline_is_error', (id: string) => {
          const evt = { eventId: `tr-err-${id}`, sessionId: 'deck_transport_brain', type: 'tool.result', payload: { toolCallId: id, is_error: true, output: 'aborted' } };
          emittedHistory.push(evt);
          for (const listener of timelineEmitterListeners) listener(evt);
        }],
        ['timeline_status_error', (id: string) => {
          const evt = { eventId: `tr-err-${id}`, sessionId: 'deck_transport_brain', type: 'tool.result', payload: { toolCallId: id, status: 'error', output: 'aborted' } };
          emittedHistory.push(evt);
          for (const listener of timelineEmitterListeners) listener(evt);
        }],
      ] as const) {
        const failedNativeId = `call_e2e_native_err_${suffix}`;
        livePending = true;
        onToolCb?.('deck_transport_brain', {
          id: failedNativeId,
          name: 'AskUserQuestion',
          status: 'complete',
          input: { questions: [{ question: `Native failed ${suffix}?`, options: [{ label: 'Retry' }] }] },
        });
        livePending = false;
        onCompleteCb?.('deck_transport_brain', { id: `m-err-${suffix}`, sessionId: 'deck_transport_brain', kind: 'text', role: 'assistant', content: '', timestamp: Date.now(), status: 'complete' });
        emitFailure(failedNativeId);

        // First verify live ledger (before restart) accepts ask.answer
        const liveCmdId = `cmd-native-err-live-${suffix}`;
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          toolUseId: failedNativeId,
          commandId: liveCmdId,
          answer: 'Retry',
        }, serverLink as any);
        await flushAsync();
        expect(ackCalls(liveCmdId)).toEqual([expect.objectContaining({ status: 'accepted', delivery: 'sent' })]);

        // Also verify cold restart recovery on another promoted native question after failure
        const coldId = `call_e2e_native_cold_${suffix}`;
        livePending = true;
        onToolCb?.('deck_transport_brain', {
          id: coldId,
          name: 'AskUserQuestion',
          status: 'complete',
          input: { questions: [{ question: `Native cold ${suffix}?`, options: [{ label: 'Retry' }] }] },
        });
        livePending = false;
        onCompleteCb?.('deck_transport_brain', { id: `m-cold-${suffix}`, sessionId: 'deck_transport_brain', kind: 'text', role: 'assistant', content: '', timestamp: Date.now(), status: 'complete' });
        emitFailure(coldId);

        resetAskAnswerLedgerForTests();
        const coldCmdId = `cmd-native-err-cold-${suffix}`;
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          toolUseId: coldId,
          commandId: coldCmdId,
          answer: 'Retry',
        }, serverLink as any);
        await flushAsync();
        expect(ackCalls(coldCmdId)).toEqual([expect.objectContaining({ status: 'accepted', delivery: 'sent' })]);
      }
    });

    it('ACP audit same id completion before late answer uses append without cancel while active running ask breaks deadlock', async () => {
      resetAskAnswerLedgerForTests();
      const send = vi.fn(() => 'queued');
      const cancel = vi.fn(async () => {});
      let onToolCb: ((sid: string, tool: any) => void) | undefined;
      let onCompleteCb: ((sid: string, msg: any) => void) | undefined;
      const acpProvider = {
        id: 'agy-sdk',
        onDelta: vi.fn(() => () => {}),
        onComplete: vi.fn((cb: any) => { onCompleteCb = cb; return () => {}; }),
        onError: vi.fn(() => () => {}),
        onToolCall: vi.fn((cb: any) => { onToolCb = cb; }),
        onStatus: vi.fn(() => () => {}),
        onUsage: vi.fn(() => () => {}),
        onApprovalRequest: vi.fn(() => {}),
      };
      getProviderMock.mockReturnValue(acpProvider);
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'deck_transport_brain',
        send,
        cancel,
        pendingCount: 0,
        pendingMessages: [],
        pendingEntries: [],
        pendingVersion: 1,
        getStatus: () => 'streaming',
        hasPendingAskQuestion: () => false,
      });

      const emittedHistory: Array<{ eventId: string; type: string; payload: Record<string, unknown> }> = [];
      emitMock.mockImplementation((sessionId: string, type: string, payload: Record<string, unknown>, opts?: { eventId?: string }) => {
        const eventId = opts?.eventId ?? `evt-acp-${emittedHistory.length + 1}`;
        const evt = { eventId, sessionId, type, payload };
        const idx = emittedHistory.findIndex((e) => e.eventId === eventId);
        if (idx >= 0) emittedHistory[idx] = evt;
        else emittedHistory.push(evt);
        for (const listener of timelineEmitterListeners) listener(evt);
        return evt;
      });
      vi.mocked(timelineStore.readByTypesPreferred).mockImplementation(async (name) => (
        name === 'deck_transport_brain' ? emittedHistory as any : []
      ));

      wireProviderToRelay(acpProvider as any);

      // 1. Control: first frame complete -> nonBlocking=true -> append with cancel 0
      onToolCb?.('deck_transport_brain', {
        id: 'acp-ctrl-complete',
        name: 'Run ask_question',
        status: 'complete',
        input: { question: 'Control complete?', options: ['A'] },
      });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'acp-ctrl-complete',
        commandId: 'cmd-acp-ctrl',
        answer: 'A',
      }, serverLink as any);
      await flushAsync();
      expect(cancel).toHaveBeenCalledTimes(0);
      expect(send).toHaveBeenLastCalledWith('A', 'cmd-acp-ctrl', undefined, undefined, expect.objectContaining({
        deliveryMode: 'append',
        timelineCommitted: true,
      }));

      // 2. Counterexample: running -> same-ID complete (no answer) while turn keeps running -> append with cancel 0, and later idle does not duplicate
      send.mockClear();
      cancel.mockClear();
      onToolCb?.('deck_transport_brain', {
        id: 'acp-mid-complete',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Closed mid-turn?', options: ['Yes', 'No'] },
      });
      expect(emittedHistory.find((e) => e.payload.toolUseId === 'acp-mid-complete')?.payload).toMatchObject({ waitMs: 120_000 });

      onToolCb?.('deck_transport_brain', {
        id: 'acp-mid-complete',
        name: 'Run ask_question',
        status: 'complete',
        input: { question: 'Closed mid-turn?', options: ['Yes', 'No'] },
      });
      const promotedEvt = emittedHistory.find((e) => e.payload.toolUseId === 'acp-mid-complete');
      expect(promotedEvt?.payload).toMatchObject({ toolUseId: 'acp-mid-complete', nonBlocking: true });
      expect(promotedEvt?.payload).not.toHaveProperty('waitMs');

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'acp-mid-complete',
        commandId: 'cmd-acp-mid-late',
        answer: 'Yes',
      }, serverLink as any);
      await flushAsync();
      expect(cancel).toHaveBeenCalledTimes(0);
      expect(send).toHaveBeenCalledWith('Yes', 'cmd-acp-mid-late', undefined, undefined, expect.objectContaining({
        deliveryMode: 'append',
        timelineCommitted: true,
      }));

      // Subsequent turn completion / idle must not emit a duplicate ask.question
      const askEmitsBeforeIdle = emitMock.mock.calls.filter((c) => c[1] === 'ask.question' && c[2]?.toolUseId === 'acp-mid-complete').length;
      onCompleteCb?.('deck_transport_brain', { id: 'm-acp-done', sessionId: 'deck_transport_brain', kind: 'text', role: 'assistant', content: 'done', timestamp: Date.now(), status: 'complete' });
      for (const listener of timelineEmitterListeners) {
        listener({ eventId: 'idle-after-complete', sessionId: 'deck_transport_brain', type: 'session.state', payload: { state: 'idle' } });
      }
      const askEmitsAfterIdle = emitMock.mock.calls.filter((c) => c[1] === 'ask.question' && c[2]?.toolUseId === 'acp-mid-complete').length;
      expect(askEmitsAfterIdle).toBe(askEmitsBeforeIdle);

      // 3. Running ask_question without completion STILL takes DEADLOCK BREAK (front + cancel)
      send.mockClear();
      cancel.mockClear();
      onToolCb?.('deck_transport_brain', {
        id: 'acp-still-running',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Still open?', options: ['Proceed'] },
      });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'acp-still-running',
        commandId: 'cmd-acp-running',
        answer: 'Proceed',
      }, serverLink as any);
      await flushAsync();
      expect(send).toHaveBeenCalledWith('Proceed', undefined, undefined, undefined, expect.objectContaining({
        queuePlacement: 'front',
        askAnswer: true,
        askToolUseId: 'acp-still-running',
      }));
      expect(cancel).toHaveBeenCalledTimes(1);

      // 4. Both canonical ask_question complete(output='Yes') AND generic tool(output='Yes') settle the ledger
      //    so late ask.answer('No') returns mismatch with send 0 and cancel 0.
      for (const [label, emitTerminalAnswer] of [
        ['canonical', (id: string) => {
          onToolCb?.('deck_transport_brain', {
            id,
            name: 'Run ask_question',
            status: 'complete',
            input: { question: 'Canonical settle?', options: ['Yes', 'No'] },
            output: 'Yes',
          });
        }],
        ['generic_tool', (id: string) => {
          onToolCb?.('deck_transport_brain', {
            id,
            name: 'tool',
            status: 'complete',
            output: 'Yes',
          });
        }],
      ] as const) {
        send.mockClear();
        cancel.mockClear();
        const ansId = `acp-answered-${label}`;
        onToolCb?.('deck_transport_brain', {
          id: ansId,
          name: 'Run ask_question',
          status: 'running',
          input: { question: `Answered ${label}?`, options: ['Yes', 'No'] },
        });
        emitTerminalAnswer(ansId);

        expect(emittedHistory.filter((e) => e.type === 'tool.result' && e.payload.toolCallId === ansId)).toHaveLength(1);
        const lateCmd = `cmd-acp-late-after-${label}`;
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          toolUseId: ansId,
          commandId: lateCmd,
          answer: 'No',
        }, serverLink as any);
        await flushAsync();
        expect(send).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledTimes(0);
        expect(ackCalls(lateCmd)).toEqual([expect.objectContaining({
          status: 'error',
          error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
        })]);
      }

      // 5. Elapsed ACP wait across 119_999ms, 120_000ms, and 120_001ms: explicit complete (no answer)
      //    still promotes to nonBlocking=true so late ask.answer uses append with cancel 0
      let fakeNow = 1_797_400_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      try {
        for (const elapsedMs of [119_999, 120_000, 120_001]) {
          send.mockClear();
          cancel.mockClear();
          const elapsedId = `acp-elapsed-${elapsedMs}`;
          onToolCb?.('deck_transport_brain', {
            id: elapsedId,
            name: 'Run ask_question',
            status: 'running',
            input: { question: `Elapsed ${elapsedMs}?`, options: ['Yes'] },
          });
          fakeNow += elapsedMs;
          onToolCb?.('deck_transport_brain', {
            id: elapsedId,
            name: 'Run ask_question',
            status: 'complete',
            input: { question: `Elapsed ${elapsedMs}?`, options: ['Yes'] },
          });
          const promotedElapsed = emittedHistory.find((e) => e.payload.toolUseId === elapsedId);
          expect(promotedElapsed?.payload).toMatchObject({ toolUseId: elapsedId, nonBlocking: true });
          expect(promotedElapsed?.payload).not.toHaveProperty('waitMs');

          const cmdId = `cmd-acp-elapsed-${elapsedMs}`;
          handleWebCommand({
            type: ASK_ANSWER_COMMAND,
            sessionName: 'deck_transport_brain',
            toolUseId: elapsedId,
            commandId: cmdId,
            answer: 'Yes',
          }, serverLink as any);
          await flushAsync();
          expect(cancel).toHaveBeenCalledTimes(0);
          expect(send).toHaveBeenLastCalledWith('Yes', cmdId, undefined, undefined, expect.objectContaining({
            deliveryMode: 'append',
            timelineCommitted: true,
            askAnswer: true,
            askToolUseId: elapsedId,
            askAnswerCommandId: cmdId,
          }));
        }
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('deduplicates concurrent event-only (empty toolUseId) ask.answer commands and closes non-text completed native tool.result', async () => {
      resetAskAnswerLedgerForTests();
      let resolvePending!: (val: 'resolved' | 'failed') => void;
      const resolvePendingQuestionAsync = vi.fn(() => new Promise<'resolved' | 'failed'>((resolve) => { resolvePending = resolve; }));
      const send = vi.fn(() => 'sent');
      getProviderMock.mockReturnValue({
        id: 'claude-code-sdk',
        onDelta: vi.fn(() => () => {}),
        onComplete: vi.fn(() => () => {}),
        onError: vi.fn(() => () => {}),
        onToolCall: vi.fn(() => {}),
        onStatus: vi.fn(() => () => {}),
        onUsage: vi.fn(() => () => {}),
        onApprovalRequest: vi.fn(() => {}),
        resolvePendingQuestionAsync,
        resolvePendingQuestion: vi.fn(() => 'no_pending'),
        hasPendingQuestion: vi.fn(() => false),
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'deck_transport_brain',
        send,
        cancel: vi.fn(async () => {}),
        pendingCount: 0,
        pendingMessages: [],
        pendingEntries: [],
        pendingVersion: 1,
        getStatus: () => 'idle',
      });

      const raceEvent = {
        eventId: 'evt-only-race-1',
        type: 'ask.question',
        payload: {
          toolUseId: '',
          questions: [{ question: 'Event-only concurrency?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      };
      const emittedHistory: Array<{ eventId: string; type: string; payload: Record<string, unknown> }> = [raceEvent];
      for (const listener of timelineEmitterListeners) {
        listener({ ...raceEvent, sessionId: 'deck_transport_brain' });
      }
      vi.mocked(timelineStore.readByTypesPreferred).mockImplementation(async (name) => (
        name === 'deck_transport_brain' ? emittedHistory as any : []
      ));

      // 1. Dual concurrent commands targeting event-only ask.question -> second returns ALREADY_ANSWERED while first is in-flight
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: '',
        eventId: 'evt-only-race-1',
        commandId: 'cmd-evt-race-a',
        answer: 'Yes',
      }, serverLink as any);
      await flushAsync();
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: '',
        eventId: 'evt-only-race-1',
        commandId: 'cmd-evt-race-b',
        answer: 'No',
      }, serverLink as any);
      await flushAsync();

      expect(resolvePendingQuestionAsync).toHaveBeenCalledTimes(1);
      expect(ackCalls('cmd-evt-race-b')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
        askAnswerInProgress: true,
      })]);

      // Finish first failure ('failed') -> claim releases so a retry succeeds!
      resolvePending('failed');
      await flushAsync();
      expect(ackCalls('cmd-evt-race-a')).toEqual([expect.objectContaining({ status: 'error' })]);

      resolvePendingQuestionAsync.mockResolvedValueOnce('resolved');
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: '',
        eventId: 'evt-only-race-1',
        commandId: 'cmd-evt-race-retry',
        answer: 'Yes',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-evt-race-retry')).toEqual([expect.objectContaining({ status: 'accepted' })]);

      // Settled holder rejects later contention WITHOUT askAnswerInProgress!
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: '',
        eventId: 'evt-only-race-1',
        commandId: 'cmd-evt-race-after-settled',
        answer: 'No',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-evt-race-after-settled')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
      })]);
      expect(ackCalls('cmd-evt-race-after-settled')[0]).not.toHaveProperty('askAnswerInProgress');

      // 3. Fallback session.send with askQuestionEventId (event-only "Send as message") forwards attribution on transport (direct & queued) AND process echoes
      const sendMetaCalls: unknown[] = [];
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'deck_transport_brain',
        send: vi.fn((_text: string, _cmdId?: string, _att?: unknown, _pre?: string, meta?: unknown) => {
          sendMetaCalls.push(meta);
          return 'sent';
        }),
        cancel: vi.fn(async () => {}),
        pendingCount: 0,
        pendingMessages: [],
        pendingEntries: [],
        pendingVersion: 1,
        getStatus: () => 'idle',
      });
      const transportEmitBefore = emitMock.mock.calls.length;
      handleWebCommand({
        type: 'session.send',
        sessionName: 'deck_transport_brain',
        text: 'Fallback answer',
        askQuestionEventId: 'evt-only-resend-1',
        commandId: 'cmd-send-evt-only-1',
      }, serverLink as any);
      await flushAsync();
      expect(sendMetaCalls[0]).toMatchObject({ askQuestionEventId: 'evt-only-resend-1' });
      expect(emitMock.mock.calls.slice(transportEmitBefore).some(([sid, type, payload]) => (
        sid === 'deck_transport_brain'
        && type === 'user.message'
        && payload?.text === 'Fallback answer'
        && payload?.askQuestionEventId === 'evt-only-resend-1'
      ))).toBe(true);

      // Transport queued send metadata also forwards askQuestionEventId
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'deck_transport_brain',
        send: vi.fn((_text: string, _cmdId?: string, _att?: unknown, _pre?: string, meta?: unknown) => {
          sendMetaCalls.push(meta);
          return 'queued';
        }),
        cancel: vi.fn(async () => {}),
        pendingCount: 1,
        pendingMessages: [],
        pendingEntries: [],
        pendingVersion: 1,
        getStatus: () => 'streaming',
      });
      handleWebCommand({
        type: 'session.send',
        sessionName: 'deck_transport_brain',
        text: 'Queued fallback answer',
        askQuestionEventId: 'evt-only-queued-1',
        commandId: 'cmd-send-evt-queued-1',
      }, serverLink as any);
      await flushAsync();
      expect(sendMetaCalls[1]).toMatchObject({ askQuestionEventId: 'evt-only-queued-1' });

      // Process session fallback session.send propagates askQuestionEventId onto process user.message echo
      getTransportRuntimeMock.mockReturnValue(undefined as any);
      getSessionMock.mockImplementation((name) => (
        name === 'deck_proc_brain'
          ? { name: 'deck_proc_brain', agentType: 'claude-code', runtimeType: 'process', state: 'idle' } as any
          : { name: 'deck_transport_brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' } as any
      ));
      const procEmitBefore = emitMock.mock.calls.length;
      handleWebCommand({
        type: 'session.send',
        sessionName: 'deck_proc_brain',
        text: 'Process fallback answer',
        askQuestionEventId: 'evt-only-proc-1',
        commandId: 'cmd-send-proc-evt-1',
      }, serverLink as any);
      await flushAsync();
      const procUserMsg = emitMock.mock.calls
        .slice(procEmitBefore)
        .find((c) => c[0] === 'deck_proc_brain' && c[1] === 'user.message');
      expect(procUserMsg?.[2]).toMatchObject({
        text: 'Process fallback answer',
        askQuestionEventId: 'evt-only-proc-1',
      });
      getSessionMock.mockReturnValue({ name: 'deck_transport_brain', agentType: 'claude-code-sdk', runtimeType: 'transport', state: 'idle' } as any);

      // 2. Non-text completed native tool.result ({ completed: true }) rejects both live and post-restart recovery
      const nonTextAsk = {
        eventId: 'evt-nontext-native-done',
        type: 'ask.question',
        payload: {
          toolUseId: 'toolu_nontext_done',
          nonBlocking: true,
          questions: [{ question: 'Non-text done?', options: [{ label: 'OK' }] }],
        },
      };
      const nonTextResult = {
        eventId: 'tr-nontext-native-done',
        type: 'tool.result',
        payload: { toolCallId: 'toolu_nontext_done', completed: true },
      };
      emittedHistory.push(nonTextAsk, nonTextResult);
      for (const listener of timelineEmitterListeners) {
        listener({ ...nonTextAsk, sessionId: 'deck_transport_brain' });
        listener({ ...nonTextResult, sessionId: 'deck_transport_brain' });
      }
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_nontext_done',
        commandId: 'cmd-nontext-live',
        answer: 'OK',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-nontext-live')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
      })]);

      resetAskAnswerLedgerForTests();
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_nontext_done',
        commandId: 'cmd-nontext-cold',
        answer: 'OK',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-nontext-cold')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
      })]);
    });

    it('tags askAnswer:true on cachedAsyncPrompt deliverAskAnswer across both live runtime.send and !providerSessionId handleSend fallback', async () => {
      const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
      clearAllResend();
      resetAskAnswerLedgerForTests();
      const send = vi.fn().mockReturnValue('sent');
      const cancel = vi.fn().mockResolvedValue(undefined);
      let currentSid: string | null = 'ag-native-1';
      getTransportRuntimeMock.mockImplementation(() => ({
        get providerSessionId() { return currentSid; },
        send,
        cancel,
        getStatus: () => 'idle',
      }));
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        projectName: 'proj',
        projectDir: '/tmp/proj',
        role: 'brain',
        agentType: 'agy-sdk',
        runtimeType: 'transport',
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: 1,
        updatedAt: 1,
      });

      const serverLink = { send: vi.fn(), sendBinary: vi.fn(), onMessage: vi.fn() };
      const toolUseId = 'call_ag_cached_1';
      timelineEmitter.emit('deck_transport_brain', 'ask.question', {
        toolUseId,
        nonBlocking: true,
        questions: [{ question: 'Pick route?', options: [{ label: 'Route 1' }, { label: 'Route 2' }] }],
      });

      // 1. Live providerSessionId path (command-handler.ts:10919)
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId,
        eventId: 'evt_ag_cached_live_1',
        commandId: 'cmd-ag-cached-live',
        answer: 'Route 1',
      }, serverLink as any);
      await flushAsync();
      expect(send).toHaveBeenCalledWith('Route 1', 'cmd-ag-cached-live', undefined, undefined, expect.objectContaining({
        askAnswer: true,
        askAsyncAnswer: true,
        askToolUseId: toolUseId,
        askQuestionEventId: 'evt_ag_cached_live_1',
        askAnswerCommandId: 'cmd-ag-cached-live',
        deliveryMode: 'append',
        timelineCommitted: true,
        providerText: expect.stringContaining('Pick route?'),
      }));

      // 2. Fallback !providerSessionId handleSend path (command-handler.ts:10904 -> 7336)
      send.mockClear();
      const toolUseId2 = 'call_ag_cached_2';
      timelineEmitter.emit('deck_transport_brain', 'ask.question', {
        toolUseId: toolUseId2,
        nonBlocking: true,
        questions: [{ question: 'Confirm fallback?', options: [{ label: 'Go' }] }],
      });
      currentSid = null;
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: toolUseId2,
        commandId: 'cmd-ag-cached-fallback',
        answer: 'Go',
      }, serverLink as any);
      await flushAsync();
      const resendEntries = getResendEntries('deck_transport_brain');
      expect(resendEntries).toContainEqual(expect.objectContaining({
        text: 'Go',
        askAnswer: true,
        askAsyncAnswer: true,
        askToolUseId: toolUseId2,
        askAnswerCommandId: 'cmd-ag-cached-fallback',
        deliveryMode: 'append',
      }));
      clearAllResend();
    });

    it('keeps blocking-provider old async card A in FIFO while live synchronous question B is pending (no steer/cancel), and drains A once B resolves', async () => {
      const { clearAllResend } = await import('../../src/daemon/transport-resend-queue.js');
      const { TransportSessionRuntime } = await import('../../src/agent/transport-session-runtime.js');
      const { PendingQuestionRegistry } = await import('../../src/agent/pending-question-registry.js');
      clearAllResend();
      resetAskAnswerLedgerForTests();

      const questions = new PendingQuestionRegistry<string>();
      let turnCompleteResolve: (() => void) | null = null;
      const sendCompleteCbs = new Set<(sid: string, msg: { id: string; role: 'assistant'; content: string; status: 'complete' }) => void>();
      const notifyActiveDelegation = vi.fn().mockResolvedValue('delivered');
      const codexProvider = {
        id: 'codex-sdk',
        connectionMode: 'persistent' as const,
        sessionOwnership: 'shared' as const,
        capabilities: {
          streaming: true,
          toolCalling: true,
          approval: false,
          sessionRestore: false,
          multiTurn: true,
          attachments: false,
          activeDelegationNotification: 'native' as const,
        },
        connect: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue('codex-sess-1'),
        endSession: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockImplementation(async (sid: string) => {
          void new Promise<void>((resolve) => {
            turnCompleteResolve = resolve;
          }).then(() => {
            for (const cb of sendCompleteCbs) {
              cb(sid, { id: `m-${Date.now()}`, role: 'assistant', content: 'Done', status: 'complete' });
            }
          });
        }),
        cancel: vi.fn().mockResolvedValue(undefined),
        onDelta: () => () => {},
        onComplete: (cb: (sid: string, msg: { id: string; role: 'assistant'; content: string; status: 'complete' }) => void) => {
          sendCompleteCbs.add(cb);
          return () => sendCompleteCbs.delete(cb);
        },
        onError: () => () => {},
        notifyActiveDelegation,
        hasPendingQuestion: (sid: string, expectedId?: string) => questions.has(sid, expectedId),
        resolvePendingQuestionAsync: vi.fn(async (_sessionName: string, answer: string, expectedId?: string) => {
          const status = questions.resolveIfMatches('codex-sess-1', answer, expectedId);
          return status;
        }),
      };

      const runtime = new TransportSessionRuntime(codexProvider as never, 'deck_codex_sync_b');
      await runtime.initialize({ sessionKey: 'deck_codex_sync_b' });

      const cancelSpy = vi.spyOn(runtime, 'cancel');
      getProviderMock.mockReturnValue(codexProvider);
      getTransportRuntimeMock.mockReturnValue(runtime);
      getSessionMock.mockReturnValue({
        name: 'deck_codex_sync_b',
        projectName: 'proj',
        projectDir: '/tmp/proj',
        role: 'brain',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: 1,
        updatedAt: 1,
      });

      const serverLink = { send: vi.fn(), sendBinary: vi.fn(), onMessage: vi.fn() };
      emitMock.mockImplementation((sessionId: string, type: string, payload: Record<string, unknown>, opts?: { eventId?: string }) => {
        const evt = { eventId: opts?.eventId ?? `evt-${Date.now()}`, sessionId, type, payload };
        for (const listener of timelineEmitterListeners) listener(evt);
        return evt;
      });
      try {
        // Start turn 1 and open synchronous question B while an older async card A exists in ledger.
        expect(runtime.send('start turn with sync B', 'codex-t1')).toBe('sent');
        await vi.waitFor(() => expect(codexProvider.send).toHaveBeenCalledTimes(1));

        const asyncIdA = 'call_async_card_A';
        const syncIdB = 'call_sync_question_B';
        timelineEmitter.emit('deck_codex_sync_b', 'ask.question', {
          toolUseId: asyncIdA,
          nonBlocking: true,
          questions: [{ question: 'Old card A?', options: [{ label: 'Old A' }] }],
        });
        const syncBPromise = questions.wait('codex-sess-1', {
          timeoutMs: 60_000,
          fallback: 'timeout',
          toolUseId: syncIdB,
        });
        timelineEmitter.emit('deck_codex_sync_b', 'ask.question', {
          toolUseId: syncIdB,
          waitMs: 60_000,
          questions: [{ question: 'Live sync B?', options: [{ label: 'Live B' }] }],
        });

        expect(runtime.hasPendingAskQuestion()).toBe(true);
        expect(codexProvider.hasPendingQuestion('codex-sess-1', syncIdB)).toBe(true);
        expect(codexProvider.hasPendingQuestion('codex-sess-1', asyncIdA)).toBe(false);

        // User answers old async card A while live synchronous question B is open ->
        // MUST stay queued in FIFO, MUST NOT call notifyActiveDelegation (turn/steer), MUST NOT cancel B.
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_codex_sync_b',
          toolUseId: asyncIdA,
          commandId: 'cmd-async-a',
          answer: 'Old A',
        }, serverLink as any);
        await flushAsync();

        expect(notifyActiveDelegation).not.toHaveBeenCalled();
        expect(cancelSpy).not.toHaveBeenCalled();
        expect(codexProvider.cancel).not.toHaveBeenCalled();
        expect(codexProvider.send).toHaveBeenCalledTimes(1);
        expect(runtime.pendingEntries).toEqual([
          expect.objectContaining({
            clientMessageId: 'cmd-async-a',
            text: 'Old A',
          }),
        ]);
        expect((runtime as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages).toEqual([
          expect.objectContaining({
            clientMessageId: 'cmd-async-a',
            askAnswer: true,
            askAsyncAnswer: true,
            askToolUseId: asyncIdA,
            askQuestionBlocked: true,
          }),
        ]);
        expect((runtime as unknown as { _pendingMessages: Array<Record<string, unknown>> })._pendingMessages[0]).not.toHaveProperty('deliveryMode');

        // Now resolve live synchronous question B cleanly and finish turn 1 -> deferred A drains into turn 2!
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_codex_sync_b',
          toolUseId: syncIdB,
          commandId: 'cmd-sync-b',
          answer: 'Live B',
        }, serverLink as any);
        await flushAsync();
        await expect(syncBPromise).resolves.toBe('Live B');
        expect(runtime.hasPendingAskQuestion()).toBe(false);

        turnCompleteResolve?.();
        await vi.waitFor(() => expect(codexProvider.send).toHaveBeenCalledTimes(2));
        const drainedCallJson = JSON.stringify(codexProvider.send.mock.calls[1]);
        expect(drainedCallJson).toContain('Old card A?');
        expect(drainedCallJson).toContain('Old A');
      } finally {
        clearAllResend();
        cancelSpy.mockRestore();
        await runtime.kill().catch(() => {});
      }
    });
  });

});
