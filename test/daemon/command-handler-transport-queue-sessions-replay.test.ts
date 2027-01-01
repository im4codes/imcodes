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
import { TIMELINE_CURSOR_DIRECTIONS, TIMELINE_DETAIL_FIELD_PATHS, TIMELINE_MESSAGES, TIMELINE_RESPONSE_STATUS, TIMELINE_RESPONSE_SOURCES } from '../../shared/timeline-protocol.js';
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

describe('handleWebCommand transport queue behavior (sessions, replay & models)', () => {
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

  it('dispatches /clear as a fresh claude-code-sdk relaunch', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/proj',
      label: 'Brain',
      description: 'desc',
      requestedModel: 'sonnet',
      effort: 'high',
      transportConfig: { supervision: { mode: 'off' } },
      ccPreset: 'preset-a',
      ccSessionId: 'cc-old',
    });
    const oldRuntime = { providerSessionId: 'route-transport', cancel: vi.fn(), send: vi.fn(() => 'queued'), pendingCount: 2, pendingMessages: ['a', 'b'] };
    getTransportRuntimeMock.mockReturnValue(oldRuntime);
    stopTransportRuntimeSessionMock.mockImplementationOnce(async () => { getTransportRuntimeMock.mockReturnValue(undefined); });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: '/clear', commandId: 'cmd-clear-cc' }, serverLink as any);
    await flushAsync();

    expect(oldRuntime.send).not.toHaveBeenCalled();
    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain', { preserveTransportQueue: true, preserveLiveQueueAtTeardown: true });
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'claude-code-sdk',
      projectDir: '/proj',
      label: 'Brain',
      description: 'desc',
      requestedModel: 'sonnet',
      effort: 'high',
      transportConfig: { supervision: { mode: 'off' } },
      ccPreset: 'preset-a',
      fresh: true,
      ccSessionId: expect.any(String),
    }));
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      { text: '/clear', allowDuplicate: true, commandId: 'cmd-clear-cc' },
      { source: 'daemon', confidence: 'high', eventId: 'transport-user:cmd-clear-cc' },
    );
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'assistant.text', {
      text: 'Started a fresh conversation',
      noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_STARTED,
      noticeParams: {},
      streaming: false,
      memoryExcluded: true,
    }, expect.objectContaining({ source: 'daemon' }));
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-clear-cc', status: 'accepted' });
    expect(emitMock).not.toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({ state: 'queued' }),
      expect.anything(),
    );
  });

  it('handles /handoff via relaunchSessionWithSettings fresh + handoff, clears resend queue, and acks without queuing', async () => {
    const { clearAllResend, enqueueResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
    clearAllResend();
    enqueueResend('deck_transport_brain', { text: 'stale queued msg', timestamp: Date.now() });
    expect(getResendEntries('deck_transport_brain')).toHaveLength(1);
    relaunchSessionWithSettingsMock.mockResolvedValueOnce(undefined);
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'idle',
      projectDir: '/proj',
      label: 'Brain',
      description: 'desc',
      requestedModel: 'sonnet',
      effort: 'high',
      transportConfig: { supervision: { mode: 'off' } },
      ccPreset: 'preset-a',
      ccSessionId: 'cc-old',
      providerSessionId: 'route-transport',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      cancel: vi.fn(),
      send: vi.fn(() => 'queued'),
      pendingCount: 2,
      pendingMessages: ['a', 'b'],
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: ' /handoff ', commandId: 'cmd-handoff-cc' }, serverLink as any);
    await flushAsync();

    expect(getResendEntries('deck_transport_brain')).toEqual([]);
    expect(relaunchSessionWithSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'deck_transport_brain', agentType: 'claude-code-sdk' }),
      { fresh: true, handoff: true },
    );
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      { text: ' /handoff ', allowDuplicate: true, commandId: 'cmd-handoff-cc' },
      { source: 'daemon', confidence: 'high', eventId: 'transport-user:cmd-handoff-cc' },
    );
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'assistant.text', {
      text: 'New conversation handed off.',
      noticeCode: DAEMON_USER_NOTICE_CODE.CONVERSATION_HANDOFF_COMPLETED,
      noticeParams: {},
      streaming: false,
      memoryExcluded: true,
    }, expect.objectContaining({ source: 'daemon' }));
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-handoff-cc', status: 'accepted' });
  });

  it('passes requestedModel when starting a copilot-sdk main session', async () => {
    handleWebCommand({
      type: 'session.start',
      project: 'transport',
      dir: suiteCtx.getSessionWorkingTempDir()!,
      agentType: 'copilot-sdk',
      requestedModel: 'gpt-5.4-mini',
      thinking: 'high',
    }, serverLink as any);
    await vi.waitFor(() => expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'copilot-sdk',
      projectDir: suiteCtx.getSessionWorkingTempDir()!,
      requestedModel: 'gpt-5.4-mini',
      effort: 'high',
    })));
  });

  it('preserves a persisted main-session effort when restart omits thinking', async () => {
    getSessionMock.mockImplementation((name: string) => name === 'deck_effort_main_brain'
      ? {
        name,
        projectName: 'effort-main',
        role: 'brain',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
        state: 'stopped',
        effort: 'medium',
      }
      : undefined);

    handleWebCommand({
      type: 'session.start',
      project: 'effort-main',
      dir: suiteCtx.getSessionWorkingTempDir()!,
      agentType: 'codex-sdk',
    }, serverLink as any);
    await vi.waitFor(() => expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_effort_main_brain',
      agentType: 'codex-sdk',
      effort: 'medium',
    })));
  });

  it('passes a validated selected-file identity into the initial SDK launch', async () => {
    handleWebCommand({
      type: 'session.start',
      project: 'identity startup',
      dir: suiteCtx.getSessionWorkingTempDir()!,
      agentType: 'codex-sdk',
      identityPrompt: 'Identity loaded from a selected file.',
    }, serverLink as any);

    // The identity is saved to the identity store first (a file write), then the session launches with it.
    await vi.waitFor(() => expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_identity_startup_brain',
      agentType: 'codex-sdk',
      identityPrompt: 'Identity loaded from a selected file.',
    })));
  });

  it('saves the identity chosen at session.start into the SESSION scope of the identity store BEFORE the session launches (what a restart and the sync derive it from), for transport AND process agents', async () => {
    const { getLocalSessionIdentityProfile, removeLocalSessionIdentityProfileQuiet } = await import('../../src/daemon/session-identity-local-store.js');
    const { startProject } = await import('../../src/agent/session-manager.js');
    const keyOf = (sessionName: string) => `:${sessionName}`;
    // What the store held at the moment the launch was called. Observing "the profile exists" is NOT proof that the handler has
    // moved on to the launch (the write is visible a few I/O callbacks before the handler resumes), so nothing here races it:
    // each launch records the store itself, and the test waits for that record.
    const storedAtLaunch = new Map<string, string | null>();
    const recordStoreAtLaunch = (sessionName: string) => async () => {
      storedAtLaunch.set(sessionName, (await getLocalSessionIdentityProfile('session', keyOf(sessionName)))?.content ?? null);
    };
    const launched = (sessionName: string) => vi.waitFor(() => expect(storedAtLaunch.has(sessionName)).toBe(true));
    const names = { sdk: 'deck_identity_persist_sdk_brain', proc: 'deck_identity_persist_proc_brain', none: 'deck_identity_persist_none_brain' };
    try {
      launchTransportSessionMock.mockImplementationOnce(recordStoreAtLaunch(names.sdk));
      handleWebCommand({ type: 'session.start', project: 'identity persist sdk', dir: suiteCtx.getSessionWorkingTempDir()!, agentType: 'codex-sdk', identityPrompt: 'SDK identity to keep.' }, serverLink as any);
      await launched(names.sdk);
      expect(storedAtLaunch.get(names.sdk)).toBe('SDK identity to keep.'); // saved before the launch ...
      expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({ name: names.sdk, identityPrompt: 'SDK identity to keep.' })); // ... and the launch still gets it directly

      vi.mocked(startProject).mockImplementationOnce(recordStoreAtLaunch(names.proc) as never);
      handleWebCommand({ type: 'session.start', project: 'identity persist proc', dir: suiteCtx.getSessionWorkingTempDir()!, agentType: 'codex', identityPrompt: 'Process identity to keep.' }, serverLink as any);
      await launched(names.proc);
      expect(storedAtLaunch.get(names.proc)).toBe('Process identity to keep.');
      expect(vi.mocked(startProject)).toHaveBeenCalledWith(expect.objectContaining({ name: 'identity_persist_proc', identityPrompt: 'Process identity to keep.' }));

      // A session started with none writes none (waited for the launch, so a write that was going to happen has happened).
      launchTransportSessionMock.mockImplementationOnce(recordStoreAtLaunch(names.none));
      handleWebCommand({ type: 'session.start', project: 'identity persist none', dir: suiteCtx.getSessionWorkingTempDir()!, agentType: 'codex-sdk' }, serverLink as any);
      await launched(names.none);
      expect(storedAtLaunch.get(names.none)).toBeNull();
      expect(await getLocalSessionIdentityProfile('session', keyOf(names.none))).toBeNull();
    } finally {
      for (const name of [names.sdk, names.proc, names.none]) await removeLocalSessionIdentityProfileQuiet('session', keyOf(name));
    }
  });

  it('rejects an invalid startup identity before creating an SDK runtime', async () => {
    handleWebCommand({
      type: 'session.start',
      project: 'invalid identity startup',
      dir: suiteCtx.getSessionWorkingTempDir()!,
      agentType: 'codex-sdk',
      // One past the session cap, from the constant: a literal here silently
      // becomes an in-budget value the moment the cap is raised, and the test
      // then asserts that a VALID identity is rejected.
      identityPrompt: 'x'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS + 1),
    }, serverLink as any);
    await vi.waitFor(() => expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.error',
      project: 'invalid_identity_startup',
    })));

    expect(launchTransportSessionMock).not.toHaveBeenCalled();
    const { getLocalSessionIdentityProfile } = await import('../../src/daemon/session-identity-local-store.js');
    expect(await getLocalSessionIdentityProfile('session', ':deck_invalid_identity_startup_brain')).toBeNull(); // nothing invalid is stored
  });

  it('passes requestedModel when starting a cursor-headless main session', async () => {
    handleWebCommand({
      type: 'session.start',
      project: 'transport',
      dir: suiteCtx.getSessionWorkingTempDir()!,
      agentType: 'cursor-headless',
      requestedModel: 'gpt-5.2',
    }, serverLink as any);
    await vi.waitFor(() => expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'cursor-headless',
      projectDir: suiteCtx.getSessionWorkingTempDir()!,
      requestedModel: 'gpt-5.2',
    })));
  });

  it('passes requestedModel when starting a kimi-sdk main session', async () => {
    handleWebCommand({
      type: 'session.start',
      project: 'transport',
      dir: suiteCtx.getSessionWorkingTempDir()!,
      agentType: 'kimi-sdk',
      requestedModel: 'moonshot-v1-auto,thinking',
    }, serverLink as any);
    await vi.waitFor(() => expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'kimi-sdk',
      projectDir: suiteCtx.getSessionWorkingTempDir()!,
      fresh: true,
      requestedModel: 'moonshot-v1-auto,thinking',
    })));
  });

  it('forwards ccPreset when starting a kimi-sdk main session', async () => {
    handleWebCommand({
      type: 'session.start',
      project: 'transport',
      dir: suiteCtx.getSessionWorkingTempDir()!,
      agentType: 'kimi-sdk',
      ccPreset: 'glm5.3',
      requestedModel: 'glm-5.3-flash',
    }, serverLink as any);
    await vi.waitFor(() => expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'kimi-sdk',
      ccPreset: 'glm5.3',
      requestedModel: 'glm-5.3-flash',
      fresh: true,
    })));
  });

  it('starts a fresh grok-sdk main session with the requested model', async () => {
    handleWebCommand({
      type: 'session.start',
      project: 'transport',
      dir: suiteCtx.getSessionWorkingTempDir()!,
      agentType: 'grok-sdk',
      requestedModel: 'grok-build',
    }, serverLink as any);
    await vi.waitFor(() => expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      projectName: 'transport',
      agentType: 'grok-sdk',
      projectDir: suiteCtx.getSessionWorkingTempDir()!,
      fresh: true,
      requestedModel: 'grok-build',
    })));
  });

  it('dispatches /clear as a fresh grok-sdk relaunch without the old resume id', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'grok-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/proj',
      providerSessionId: 'route-grok-old',
      providerResumeId: 'resume-grok-old',
      requestedModel: 'grok-build',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-grok-old',
      send: vi.fn(() => 'queued'),
      pendingCount: 1,
      pendingMessages: ['a'],
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: '/clear', commandId: 'cmd-clear-grok' }, serverLink as any);
    await flushAsync();

    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain', { preserveTransportQueue: true, preserveLiveQueueAtTeardown: true });
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'grok-sdk',
      projectDir: '/proj',
      requestedModel: 'grok-build',
      fresh: true,
    }));
    expect(launchTransportSessionMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('providerResumeId');
    expect(launchTransportSessionMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('bindExistingKey');
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-clear-grok', status: 'accepted' });
  });

  it('starts a fresh agy-sdk main session with the requested model', async () => {
    handleWebCommand({
      type: 'session.start',
      project: 'transport',
      dir: suiteCtx.getSessionWorkingTempDir()!,
      agentType: AGY_SDK_PROVIDER_ID,
      requestedModel: 'gemini-2.5-pro',
    }, serverLink as any);
    await vi.waitFor(() => expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      projectName: 'transport',
      agentType: AGY_SDK_PROVIDER_ID,
      projectDir: suiteCtx.getSessionWorkingTempDir()!,
      fresh: true,
      requestedModel: 'gemini-2.5-pro',
    })));
  });

  it('dispatches /clear as a fresh agy-sdk relaunch without the old resume id', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: AGY_SDK_PROVIDER_ID,
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/proj',
      providerSessionId: 'route-agy-old',
      providerResumeId: 'resume-agy-old',
      requestedModel: 'gemini-2.5-pro',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-agy-old',
      send: vi.fn(() => 'queued'),
      pendingCount: 1,
      pendingMessages: ['a'],
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: '/clear', commandId: 'cmd-clear-agy' }, serverLink as any);
    await flushAsync();

    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain', { preserveTransportQueue: true, preserveLiveQueueAtTeardown: true });
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: AGY_SDK_PROVIDER_ID,
      projectDir: '/proj',
      requestedModel: 'gemini-2.5-pro',
      fresh: true,
    }));
    expect(launchTransportSessionMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('providerResumeId');
    expect(launchTransportSessionMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('bindExistingKey');
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-clear-agy', status: 'accepted' });
  });

  it('dispatches /clear as a fresh CodeBuddy relaunch without the old resume id', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'codebuddy-cn',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/proj',
      providerSessionId: 'route-codebuddy-old',
      providerResumeId: 'resume-codebuddy-old',
      requestedModel: 'hy3',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-codebuddy-old',
      send: vi.fn(() => 'queued'),
      pendingCount: 1,
      pendingMessages: ['a'],
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: '/clear', commandId: 'cmd-clear-codebuddy' }, serverLink as any);
    await flushAsync();

    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain', { preserveTransportQueue: true, preserveLiveQueueAtTeardown: true });
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'codebuddy-cn',
      projectDir: '/proj',
      requestedModel: 'hy3',
      fresh: true,
    }));
    expect(launchTransportSessionMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('providerResumeId');
    expect(launchTransportSessionMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('bindExistingKey');
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-clear-codebuddy', status: 'accepted' });
  });

  it('dispatches /clear as a fresh openclaw relaunch that preserves the provider key', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'openclaw',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/proj',
      providerSessionId: 'agent___main___discord___chan',
      requestedModel: 'oc-model',
      effort: 'medium',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'agent___main___discord___chan',
      send: vi.fn(() => 'queued'),
      pendingCount: 1,
      pendingMessages: ['a'],
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: '/clear', commandId: 'cmd-clear-oc' }, serverLink as any);
    await flushAsync();

    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain', { preserveTransportQueue: true, preserveLiveQueueAtTeardown: true });
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'openclaw',
      projectDir: '/proj',
      requestedModel: 'oc-model',
      effort: 'medium',
      bindExistingKey: 'agent___main___discord___chan',
      fresh: true,
    }));
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-clear-oc', status: 'accepted' });
  });

  it('dispatches /clear as a fresh qwen relaunch without preserving the provider key', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/proj',
      providerSessionId: 'qwen-route-old',
      requestedModel: 'qwen-plus',
      effort: 'low',
      ccPreset: 'preset-q',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'qwen-route-old',
      send: vi.fn(() => 'queued'),
      pendingCount: 1,
      pendingMessages: ['a'],
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: '/clear', commandId: 'cmd-clear-qwen' }, serverLink as any);
    await flushAsync();

    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain', { preserveTransportQueue: true, preserveLiveQueueAtTeardown: true });
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'qwen',
      projectDir: '/proj',
      requestedModel: 'qwen-plus',
      effort: 'low',
      ccPreset: 'preset-q',
      fresh: true,
    }));
    expect(launchTransportSessionMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('bindExistingKey');
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-clear-qwen', status: 'accepted' });
  });

  it('dispatches /clear as a fresh codex-sdk relaunch', async () => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/proj',
      requestedModel: 'gpt-5.4-codex',
      effort: 'medium',
      codexSessionId: 'thread-old',
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-codex-old',
      send: vi.fn(() => 'queued'),
      pendingCount: 1,
      pendingMessages: ['a'],
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: '/clear', commandId: 'cmd-clear-codex' }, serverLink as any);
    await flushAsync();

    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith('deck_transport_brain', { preserveTransportQueue: true, preserveLiveQueueAtTeardown: true });
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_transport_brain',
      agentType: 'codex-sdk',
      projectDir: '/proj',
      requestedModel: 'gpt-5.4-codex',
      effort: 'medium',
      fresh: true,
    }));
    expect(launchTransportSessionMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('bindExistingKey');
    expect(launchTransportSessionMock.mock.calls.at(-1)?.[0]).not.toHaveProperty('codexSessionId');
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', { commandId: 'cmd-clear-codex', status: 'accepted' });
  });

  it('emits a user.message immediately for dispatched transport sends', async () => {
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: vi.fn(() => 'sent'),
      pendingCount: 0,
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'sent msg', commandId: 'cmd-sent' }, serverLink as any);
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      { text: 'sent msg', allowDuplicate: true, commandId: 'cmd-sent', clientMessageId: 'cmd-sent' },
      expect.objectContaining({ eventId: 'transport-user:cmd-sent' }),
    );
    expect(emitMock).not.toHaveBeenCalledWith(
      'deck_transport_brain',
      'session.state',
      expect.objectContaining({ state: 'queued' }),
      expect.anything(),
    );
  });

  it('forwards only the exact composer append delivery mode into runtime metadata', async () => {
    const send = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'append now',
      commandId: 'cmd-composer-append',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    }, serverLink as any);
    await flushAsync();
    expect(send).toHaveBeenCalledWith(
      'append now',
      'cmd-composer-append',
      undefined,
      undefined,
      { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND },
    );

    send.mockClear();
    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'queue explicitly',
      commandId: 'cmd-composer-queue',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
    }, serverLink as any);
    await flushAsync();
    expect(send).toHaveBeenCalledWith(
      'queue explicitly',
      'cmd-composer-queue',
      undefined,
      undefined,
      { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE },
    );

    send.mockClear();
    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'safe default',
      commandId: 'cmd-composer-unknown',
      deliveryMode: 'unexpected-mode',
    }, serverLink as any);
    await flushAsync();
    expect(send).toHaveBeenCalledWith('safe default', 'cmd-composer-unknown');
  });

  it('injects a numbered temporary-upload reminder for the agent without changing the transport timeline', async () => {
    const send = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send,
      pendingCount: 0,
    });
    lookupAttachmentMock.mockImplementation((daemonPath: string) => {
      if (daemonPath !== '/tmp/a.png' && daemonPath !== '/tmp/b.pdf') return undefined;
      return {
        id: daemonPath,
        daemonPath,
        source: 'upload',
        expiresAt: Date.now() + 60_000,
      };
    });
    const text = '#1:(/tmp/a.png) #2:(/tmp/b.pdf) compare #1 and #2';

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text,
      commandId: 'cmd-upload-retention-transport',
    }, serverLink as any);
    await flushAsync();

    expect(send).toHaveBeenCalledWith(
      text,
      'cmd-upload-retention-transport',
      undefined,
      '#1, #2 expire in 24h. Copy only if necessary.',
    );
    const userMessage = emitMock.mock.calls.find(([session, type, payload]) => (
      session === 'deck_transport_brain'
      && type === 'user.message'
      && (payload as { commandId?: string } | undefined)?.commandId === 'cmd-upload-retention-transport'
    ));
    expect(userMessage?.[2]).toMatchObject({ text });
    expect(JSON.stringify(userMessage?.[2] ?? '')).not.toContain('Copy only if necessary');
  });

  it('injects no upload reminder when numbered paths are not live registered uploads', async () => {
    const send = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send,
      pendingCount: 0,
    });
    lookupAttachmentMock.mockImplementation((daemonPath: string) => ({
      id: daemonPath,
      daemonPath,
      source: daemonPath.includes('local') ? 'local' : 'upload',
      expiresAt: daemonPath.includes('expired') ? 0 : Date.now() + 60_000,
    }));
    const text = '#1:(/tmp/local.txt) #2:(/tmp/expired.txt) inspect these';

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text,
      commandId: 'cmd-no-upload-retention',
    }, serverLink as any);
    await flushAsync();

    expect(send).toHaveBeenCalledWith(text, 'cmd-no-upload-retention');
  });

  it('emits ordinary send ack synchronously before the first async delivery boundary', async () => {
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'ack at daemon receipt, then deliver later',
      commandId: 'cmd-receipt-first',
    }, serverLink as any);

    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
      commandId: 'cmd-receipt-first',
      status: 'accepted',
    });
    expect(transportSend).not.toHaveBeenCalled();

    await flushAsync();

    expect(transportSend).toHaveBeenCalledWith('ack at daemon receipt, then deliver later', 'cmd-receipt-first');
    const ackOrder = firstInvocationOrder((call) =>
      call[0] === 'deck_transport_brain'
      && call[1] === 'command.ack'
      && (call[2] as Record<string, unknown>)?.commandId === 'cmd-receipt-first',
    );
    expect(ackOrder).toBeLessThan(transportSend.mock.invocationCallOrder[0]);
  });

  it('strips trusted leading @pref lines from user text, sends same-turn preference context immediately, and persists to project identity without SQLite writes', async () => {
    enablePreferenceFeature();
    const { SESSION_IDENTITY_SCOPES } = await import('../../shared/session-identity.js');
    const { extractProjectPreferencesBlock } = await import('../../shared/preference-identity-sync.js');
    const { getLocalSessionIdentityProfile, resetIdentityStoreCacheForTests } = await import('../../src/daemon/session-identity-local-store.js');
    const idDir = mkdtempSync(join(tmpdir(), 'imcodes-pref-replay-'));
    const prevDb = process.env.IMCODES_SESSION_IDENTITIES_DB_PATH;
    process.env.IMCODES_SESSION_IDENTITIES_DB_PATH = join(idDir, 'identities.sqlite');
    resetIdentityStoreCacheForTests();
    const prevSession = getSessionMock();
    getSessionMock.mockReturnValue({
      ...prevSession,
      contextNamespace: { scope: 'personal', userId: 'user-1', projectId: 'github.com/acme/repo' },
    });
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    try {
      handleWebCommand({
        type: 'session.send',
        session: 'deck_transport_brain',
        text: '@pref: Use pnpm\n\nPlease run tests',
        commandId: 'cmd-pref-trusted',
        origin: 'user_keyboard',
        userId: 'user-1',
      }, serverLink as any);

      expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
        commandId: 'cmd-pref-trusted',
        status: 'accepted',
      });
      expect(transportSend).not.toHaveBeenCalled();
      expect(writeContextObservationMock).not.toHaveBeenCalled();

      await waitForAsync(() => transportSend.mock.calls.some((call) => call[1] === 'cmd-pref-trusted'));

      expect(transportSend).toHaveBeenCalledWith(
        'Please run tests',
        'cmd-pref-trusted',
        undefined,
        expect.stringContaining('Use pnpm'),
      );
      expect(transportSend.mock.calls[0]?.[3]).toContain(PREFERENCE_CONTEXT_START);
      expect(transportSend.mock.calls[0]?.[3]).not.toContain('@pref:');
      expect(emitMock).toHaveBeenCalledWith(
        'deck_transport_brain',
        'user.message',
        { text: 'Please run tests', allowDuplicate: true, commandId: 'cmd-pref-trusted', clientMessageId: 'cmd-pref-trusted' },
        expect.objectContaining({ eventId: 'transport-user:cmd-pref-trusted' }),
      );
      await waitForAsync(async () => {
        const profile = await getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PROJECT, 'github.com/acme/repo');
        return Boolean(profile && extractProjectPreferencesBlock(profile.content).items.includes('Use pnpm'));
      });
      const persistedProfile = await getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PROJECT, 'github.com/acme/repo');
      expect(extractProjectPreferencesBlock(persistedProfile?.content ?? '').items).toContain('Use pnpm');
      expect(extractProjectPreferencesBlock(persistedProfile?.content ?? '').items).not.toContain('Use nonexistent-pref');
      await expect(waitForAsync(async () => false, 2)).rejects.toThrow('Timed out waiting for async condition');
      expect(ensureContextNamespaceMock).not.toHaveBeenCalled();
      expect(writeContextObservationMock).not.toHaveBeenCalled();
      const ackOrder = firstInvocationOrder((call) =>
        call[0] === 'deck_transport_brain'
        && call[1] === 'command.ack'
        && (call[2] as Record<string, unknown>)?.commandId === 'cmd-pref-trusted',
      );
      expect(ackOrder).toBeLessThan(transportSend.mock.invocationCallOrder[0]);
    } finally {
      getSessionMock.mockReturnValue(prevSession);
      resetIdentityStoreCacheForTests();
      if (prevDb === undefined) delete process.env.IMCODES_SESSION_IDENTITIES_DB_PATH;
      else process.env.IMCODES_SESSION_IDENTITIES_DB_PATH = prevDb;
      rmSync(idDir, { recursive: true, force: true });
    }
  });

  it('does not inject legacy SQLite user_private preference observations on normal turns while leaving timeline text unchanged', async () => {
    enablePreferenceFeature();
    listContextObservationsMock.mockReturnValueOnce([
      {
        id: 'pref-observation',
        namespaceId: 'pref-namespace',
        scope: PREFERENCE_INGEST_SCOPE,
        class: PREFERENCE_INGEST_OBSERVATION_CLASS,
        origin: PREFERENCE_INGEST_ORIGIN,
        fingerprint: 'pref-fingerprint',
        content: {
          text: 'Use pnpm',
          idempotencyKey: `${PREFERENCE_IDEMPOTENCY_PREFIX}\u0000user-1\u0000${PREFERENCE_INGEST_SCOPE}:user-1\u0000old-message\u0000pref-fingerprint`,
        },
        textHash: 'hash',
        sourceEventIds: ['old-message'],
        state: PREFERENCE_INGEST_OBSERVATION_STATE,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'Please run tests',
      commandId: 'cmd-pref-future',
      origin: 'user_keyboard',
      userId: 'user-1',
    }, serverLink as any);
    await waitForAsync(() => transportSend.mock.calls.some((call) => call[1] === 'cmd-pref-future'));

    expect(transportSend).toHaveBeenCalledWith('Please run tests', 'cmd-pref-future');
    expect(listContextObservationsMock).not.toHaveBeenCalled();
    expect(writeContextObservationMock).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'user.message',
      { text: 'Please run tests', allowDuplicate: true, commandId: 'cmd-pref-future', clientMessageId: 'cmd-pref-future' },
      expect.objectContaining({ eventId: 'transport-user:cmd-pref-future' }),
    );
  });

  it('fails closed for missing or untrusted @pref origins without stripping provider text', async () => {
    enablePreferenceFeature();
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '@pref: Do not trust missing origin\nRun it',
      commandId: 'cmd-pref-missing-origin',
    }, serverLink as any);
    await flushAsync();

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '@pref: Agent-authored syntax\nRun it',
      commandId: 'cmd-pref-agent-origin',
      origin: 'agent_output',
      userId: 'user-1',
    }, serverLink as any);
    await flushAsync();

    expect(transportSend).toHaveBeenCalledWith('@pref: Do not trust missing origin\nRun it', 'cmd-pref-missing-origin');
    expect(transportSend).toHaveBeenCalledWith('@pref: Agent-authored syntax\nRun it', 'cmd-pref-agent-origin');
    expect(ensureContextNamespaceMock).not.toHaveBeenCalled();
    expect(writeContextObservationMock).not.toHaveBeenCalled();
  });

  it('passes trusted @pref text through unchanged when preferences are disabled', async () => {
    vi.stubEnv(PREFERENCE_FEATURE_ENV_KEY, '0');
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '@pref: Use tabs\nKeep coding',
      commandId: 'cmd-pref-disabled',
      origin: 'user_keyboard',
      userId: 'user-1',
    }, serverLink as any);
    await flushAsync();

    expect(transportSend).toHaveBeenCalledWith('@pref: Use tabs\nKeep coding', 'cmd-pref-disabled');
    expect(ensureContextNamespaceMock).not.toHaveBeenCalled();
    expect(writeContextObservationMock).not.toHaveBeenCalled();
  });

  it('acks ordinary transport sends before waiting on a prior control command lock', async () => {
    let resolveRuntimeConfig: ((value: unknown) => void) | null = null;
    getQwenRuntimeConfigMock.mockReturnValueOnce(new Promise((resolve) => {
      resolveRuntimeConfig = resolve;
    }));
    const transportSend = vi.fn(() => 'sent');
    const setAgentId = vi.fn();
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
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/model qwen-max',
      commandId: 'cmd-model-hold',
    }, serverLink as any);
    await flushAsync();

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'normal while model switch is probing',
      commandId: 'cmd-normal-during-lock',
    }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
      commandId: 'cmd-normal-during-lock',
      status: 'accepted',
    });
    expect(transportSend).not.toHaveBeenCalledWith('normal while model switch is probing', 'cmd-normal-during-lock');

    resolveRuntimeConfig?.({
      availableModels: ['qwen-plus', 'qwen-max'],
    });
    await flushAsync();
    await flushAsync();
    await flushAsync();

    expect(setAgentId).toHaveBeenCalledWith('qwen-max');
    expect(transportSend).toHaveBeenCalledWith('normal while model switch is probing', 'cmd-normal-during-lock');
  });

  it('acks ordinary transport sends before provider send-start settles', async () => {
    vi.stubEnv('IMCODES_TRANSPORT_PROVIDER_SEND_TIMEOUT_MS', '30');
    let settleProviderSend!: () => void;
    let providerSendSettled = false;
    const providerSend = vi.fn(() => new Promise<void>((resolve) => {
      settleProviderSend = () => {
        providerSendSettled = true;
        resolve();
      };
    }));
    const runtime = new TransportSessionRuntime(makeRuntimeProvider(providerSend), 'deck_transport_brain');
    await runtime.initialize({
      sessionKey: 'deck_transport_brain',
      contextNamespace: { scope: 'personal', projectId: 'transport' },
      contextLocalProcessedFreshness: 'fresh',
    });
    getTransportRuntimeMock.mockReturnValue(runtime);

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'ordinary provider send-start should not hold ack',
      commandId: 'cmd-provider-start-hang',
    }, serverLink as any);
    try {
      await waitForAsync(() => providerSend.mock.calls.length === 1);

      expect(providerSendSettled).toBe(false);
      expect(runtime.sending).toBe(true);
      expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
        commandId: 'cmd-provider-start-hang',
        status: 'accepted',
      });
      expect(providerSend).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        userMessage: 'ordinary provider send-start should not hold ack',
      }));
      const ackOrder = firstInvocationOrder((call) =>
        call[0] === 'deck_transport_brain'
        && call[1] === 'command.ack'
        && (call[2] as Record<string, unknown>)?.commandId === 'cmd-provider-start-hang',
      );
      expect(ackOrder).toBeLessThan(providerSend.mock.invocationCallOrder[0]);
    } finally {
      // Do not leave a deliberately unresolved provider send, its watchdog,
      // and an active runtime turn alive after this test. Under a loaded test
      // worker that leaked work can be starved far beyond the 50ms bounded
      // timeout and make an unrelated file-level run look deterministically
      // hung. The deferred still proves the receipt ACK while send-start is
      // unsettled; explicit settlement makes the test lifecycle bounded.
      settleProviderSend?.();
      await flushAsync();
      await runtime.kill();
    }

    expect(providerSendSettled).toBe(true);
    expect(runtime.sending).toBe(false);
  });

  it('acks before bootstrap/recall finish and still sends the SDK turn without recall after failures', async () => {
    vi.stubEnv('IMCODES_TRANSPORT_CONTEXT_BUDGET_MS', '30');
    searchLocalMemorySemanticMock.mockRejectedValueOnce(new Error('recall failed'));
    const providerSend = vi.fn().mockResolvedValue(undefined);
    const runtime = new TransportSessionRuntime(makeRuntimeProvider(providerSend), 'deck_transport_brain');
    await runtime.initialize({
      sessionKey: 'deck_transport_brain',
      contextNamespace: { scope: 'personal', projectId: 'transport' },
      contextLocalProcessedFreshness: 'fresh',
    });
    runtime.setContextBootstrapResolver(() => new Promise(() => {}));
    getTransportRuntimeMock.mockReturnValue(runtime);

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'ordinary recall failure should still reach sdk',
      commandId: 'cmd-bootstrap-recall-fail',
    }, serverLink as any);
    await flushAsync();

    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
      commandId: 'cmd-bootstrap-recall-fail',
      status: 'accepted',
    });
    expect(providerSend).not.toHaveBeenCalled();

    await sleep(80);
    await flushAsync();

    expect(searchLocalMemorySemanticMock).toHaveBeenCalled();
    expect(providerSend).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      userMessage: 'ordinary recall failure should still reach sdk',
      assembledMessage: 'ordinary recall failure should still reach sdk',
    }));
    expect(providerSend.mock.calls[0][1]).not.toHaveProperty('memoryRecall');
    const ackOrder = firstInvocationOrder((call) =>
      call[0] === 'deck_transport_brain'
      && call[1] === 'command.ack'
      && (call[2] as Record<string, unknown>)?.commandId === 'cmd-bootstrap-recall-fail',
    );
    expect(ackOrder).toBeLessThan(providerSend.mock.invocationCallOrder[0]);
  });

  it('acks ordinary transport sends while a timeline history worker request is still active', async () => {
    shouldUseHistoryWorkerMock.mockReturnValue(true);
    let resolveHistory!: (value: {
      events: unknown[];
      eventsRead: number;
      payloadBytes: number;
      droppedEvents: number;
      truncatedEvents: number;
      readMs: number;
      sanitizeMs: number;
    }) => void;
    historyWorkerDispatchMock.mockReturnValue(new Promise((resolve) => {
      resolveHistory = resolve;
    }));
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'hist-worker-still-running',
      limit: 50,
    }, serverLink as any);
    await flushAsync();

    expect(historyWorkerDispatchMock).toHaveBeenCalled();
    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'do not wait for timeline hydration',
      commandId: 'cmd-while-history-worker-active',
    }, serverLink as any);

    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
      commandId: 'cmd-while-history-worker-active',
      status: 'accepted',
    });
    expect(serverLink.send).toHaveBeenCalledWith({
      type: 'command.ack',
      commandId: 'cmd-while-history-worker-active',
      status: 'accepted',
      session: 'deck_transport_brain',
    });
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.HISTORY,
      requestId: 'hist-worker-still-running',
    }));

    await flushAsync();
    expect(transportSend).toHaveBeenCalledWith('do not wait for timeline hydration', 'cmd-while-history-worker-active');

    const ackSendOrder = serverLink.send.mock.invocationCallOrder.find((_, index) => {
      const msg = serverLink.send.mock.calls[index]?.[0] as Record<string, unknown> | undefined;
      return msg?.type === 'command.ack' && msg.commandId === 'cmd-while-history-worker-active';
    }) ?? Number.POSITIVE_INFINITY;

    resolveHistory({
      events: [],
      eventsRead: 0,
      payloadBytes: 2,
      droppedEvents: 0,
      truncatedEvents: 0,
      readMs: 250,
      sanitizeMs: 0,
    });
    await flushAsync();

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.HISTORY,
      requestId: 'hist-worker-still-running',
      status: TIMELINE_RESPONSE_STATUS.OK,
      source: TIMELINE_RESPONSE_SOURCES.WORKER_SQLITE,
    }));
    const historySendOrder = serverLink.send.mock.invocationCallOrder.find((_, index) => {
      const msg = serverLink.send.mock.calls[index]?.[0] as Record<string, unknown> | undefined;
      return msg?.type === TIMELINE_MESSAGES.HISTORY && msg.requestId === 'hist-worker-still-running';
    }) ?? Number.POSITIVE_INFINITY;
    expect(ackSendOrder).toBeLessThan(historySendOrder);
  });

  it('coalesces equivalent in-flight timeline history requests while preserving request ids', async () => {
    shouldUseHistoryWorkerMock.mockReturnValue(true);
    let resolveHistory!: (value: {
      events: unknown[];
      eventsRead: number;
      payloadBytes: number;
      droppedEvents: number;
      truncatedEvents: number;
      readMs: number;
      sanitizeMs: number;
    }) => void;
    historyWorkerDispatchMock.mockReturnValue(new Promise((resolve) => {
      resolveHistory = resolve;
    }));

    handleWebCommand({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'hist-coalesce-1',
      limit: 50,
    }, serverLink as any);
    handleWebCommand({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'hist-coalesce-2',
      limit: 50,
    }, serverLink as any);
    await flushAsync();

    expect(historyWorkerDispatchMock).toHaveBeenCalledTimes(1);
    resolveHistory({
      events: [],
      eventsRead: 0,
      payloadBytes: 2,
      droppedEvents: 0,
      truncatedEvents: 0,
      readMs: 50,
      sanitizeMs: 0,
    });
    await flushAsync();
    await flushAsync();

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.HISTORY,
      requestId: 'hist-coalesce-1',
      status: TIMELINE_RESPONSE_STATUS.OK,
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.HISTORY,
      requestId: 'hist-coalesce-2',
      status: TIMELINE_RESPONSE_STATUS.OK,
    }));
  });

  it('shapes multi-MB timeline.replay payloads under the default envelope budget without legacy gap truncation', async () => {
    vi.mocked(timelineEmitter.replay).mockReturnValueOnce({
      truncated: false,
      source: TIMELINE_RESPONSE_SOURCES.RING_BUFFER,
      events: Array.from({ length: 80 }, (_, index) => timelineEvent({
        eventId: `replay-tool-${index}`,
        ts: index,
        seq: index,
        payload: {
          tool: 'shell',
          output: `${index}: ${'x'.repeat(128 * 1024)}`,
          detail: { raw: { stdout: 'x'.repeat(1024 * 1024) } },
        },
      })),
    });

    handleWebCommand({
      type: TIMELINE_MESSAGES.REPLAY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'replay-big',
      afterSeq: 0,
      epoch: 0,
    }, serverLink as any);
    await waitForTimelineReplies('replay-big');

    const response = serverLink.send.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((msg) => msg.requestId === 'replay-big');
    expect(response).toMatchObject({
      type: TIMELINE_MESSAGES.REPLAY,
      status: TIMELINE_RESPONSE_STATUS.PARTIAL,
      source: TIMELINE_RESPONSE_SOURCES.RING_BUFFER,
      truncated: false,
      payloadTruncated: true,
    });
    expect(response?.payloadBytes).toBeLessThanOrEqual(TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE);
    expect(Buffer.byteLength(JSON.stringify(response?.events), 'utf8')).toBeLessThanOrEqual(TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE);
  });

  it('shapes epoch-mismatch replay from the SQLite projection under the default envelope budget', async () => {
    // Epoch-reset replay now reads the SQLite projection (sole chat-history
    // source) instead of falling back to a synchronous JSONL tail scan.
    vi.mocked(timelineStore.readPreferred).mockResolvedValueOnce(Array.from({ length: 100 }, (_, index) => timelineEvent({
      eventId: `sqlite-tail-${index}`,
      ts: index,
      seq: index,
      payload: { output: 'j'.repeat(96 * 1024), detail: { output: 'j'.repeat(96 * 1024) } },
    })) as never);

    handleWebCommand({
      type: TIMELINE_MESSAGES.REPLAY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'replay-epoch-reset',
      afterSeq: 10,
      epoch: -1,
    }, serverLink as any);
    await waitForTimelineReplies('replay-epoch-reset');

    const response = serverLink.send.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((msg) => msg.requestId === 'replay-epoch-reset');
    expect(response).toMatchObject({
      type: TIMELINE_MESSAGES.REPLAY,
      status: TIMELINE_RESPONSE_STATUS.PARTIAL,
      source: TIMELINE_RESPONSE_SOURCES.MAIN_SQLITE,
      cursorReset: true,
      payloadTruncated: true,
    });
    expect(response?.payloadBytes).toBeLessThanOrEqual(TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE);
    expect(Buffer.byteLength(JSON.stringify(response?.events), 'utf8')).toBeLessThanOrEqual(TIMELINE_PAYLOAD_BUDGET_BYTES.DEFAULT_ENVELOPE);
  });

  it('coalesces equivalent in-flight timeline.replay requests while preserving request ids', async () => {
    vi.mocked(timelineEmitter.replay).mockReturnValueOnce({
      truncated: false,
      source: TIMELINE_RESPONSE_SOURCES.RING_BUFFER,
      events: [timelineEvent({
        eventId: 'replay-coalesced-event',
        payload: { text: 'shared replay' },
      })],
    });

    handleWebCommand({
      type: TIMELINE_MESSAGES.REPLAY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'replay-coalesce-1',
      afterSeq: 41,
      epoch: 0,
    }, serverLink as any);
    handleWebCommand({
      type: TIMELINE_MESSAGES.REPLAY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'replay-coalesce-2',
      afterSeq: 41,
      epoch: 0,
    }, serverLink as any);
    await waitForTimelineReplies('replay-coalesce-1', 'replay-coalesce-2');

    expect(timelineEmitter.replay).toHaveBeenCalledTimes(1);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.REPLAY,
      requestId: 'replay-coalesce-1',
      events: [expect.objectContaining({ eventId: 'replay-coalesced-event' })],
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.REPLAY,
      requestId: 'replay-coalesce-2',
      events: [expect.objectContaining({ eventId: 'replay-coalesced-event' })],
    }));
  });

  it('waits for its replay to finish rather than a timer or unrelated reply', async () => {
    let release!: (events: never[]) => void;
    const projectionRead = new Promise<never[]>((resolve) => { release = resolve; });
    vi.mocked(timelineStore.readPreferred).mockReturnValueOnce(projectionRead);
    let completed = false;
    handleWebCommand({
      type: TIMELINE_MESSAGES.REPLAY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'replay-completion-barrier',
      afterSeq: 10,
      epoch: -1,
    }, serverLink as any);
    // Neither the right id with the wrong type nor another replay's id
    // represents this request completing.
    serverLink.send({ type: TIMELINE_MESSAGES.HISTORY, requestId: 'replay-completion-barrier' });
    serverLink.send({ type: TIMELINE_MESSAGES.REPLAY, requestId: 'another-replay' });
    const completion = waitForTimelineReplies('replay-completion-barrier')
      .then(() => { completed = true; });
    try {
      await flushAsync();
      expect(completed).toBe(false);
    } finally {
      release([]);
      await completion;
      // Drain even when a mutant replaces the completion helper with a timer.
      await waitForAsync(() => hasTimelineReply('replay-completion-barrier'));
    }
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.REPLAY,
      requestId: 'replay-completion-barrier',
      source: TIMELINE_RESPONSE_SOURCES.MAIN_SQLITE,
      status: TIMELINE_RESPONSE_STATUS.OK,
      cursorReset: true,
      events: [],
    }));
  });

  it('returns a terminal malformed error for invalid timeline.replay requests', async () => {
    handleWebCommand({
      type: TIMELINE_MESSAGES.REPLAY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'replay-malformed',
    }, serverLink as any);
    await flushAsync();

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.REPLAY,
      sessionName: 'deck_transport_brain',
      requestId: 'replay-malformed',
      status: TIMELINE_RESPONSE_STATUS.ERROR,
      source: TIMELINE_RESPONSE_SOURCES.ERROR,
      errorReason: TIMELINE_REQUEST_ERROR_REASONS.MALFORMED_REQUEST,
      events: [],
      payloadBytes: 2,
      payloadTruncated: false,
    }));
    expect(timelineEmitter.replay).not.toHaveBeenCalled();
  });

  it('acks ordinary transport sends while a data-plane serverLink.send promise is unsettled', async () => {
    let resolveDataPlane!: () => void;
    serverLink.send.mockImplementation((msg: { type?: string }) => {
      if (msg.type === TIMELINE_MESSAGES.DETAIL) {
        return new Promise<void>((resolve) => {
          resolveDataPlane = resolve;
        });
      }
      return undefined;
    });
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: TIMELINE_MESSAGES.DETAIL_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'detail-data-plane-pending',
      detailId: 'detail-1',
    }, serverLink as any);

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.DETAIL,
      requestId: 'detail-data-plane-pending',
    }));

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'do not wait for data-plane send settlement',
      commandId: 'cmd-while-detail-send-pending',
    }, serverLink as any);

    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
      commandId: 'cmd-while-detail-send-pending',
      status: 'accepted',
    });
    expect(serverLink.send).toHaveBeenCalledWith({
      type: 'command.ack',
      commandId: 'cmd-while-detail-send-pending',
      status: 'accepted',
      session: 'deck_transport_brain',
    });

    await flushAsync();
    expect(transportSend).toHaveBeenCalledWith('do not wait for data-plane send settlement', 'cmd-while-detail-send-pending');
    resolveDataPlane();
  });

  it('acks ordinary transport sends within the hot path while synthetic data-plane jobs are active', async () => {
    shouldUseHistoryWorkerMock.mockReturnValue(true);
    historyWorkerDispatchMock.mockReturnValue(new Promise(() => {}));
    vi.mocked(timelineEmitter.replay).mockReturnValueOnce({
      truncated: false,
      source: TIMELINE_RESPONSE_SOURCES.RING_BUFFER,
      events: Array.from({ length: 60 }, (_, index) => timelineEvent({
        eventId: `synthetic-replay-${index}`,
        ts: index,
        seq: index,
        payload: { output: 'x'.repeat(64 * 1024) },
      })),
    });
    getProviderMock.mockReturnValue({
      listModels: vi.fn(() => new Promise(() => {})),
    });
    const ref = getDefaultTimelineDetailStore().put({
      sessionName: 'deck_transport_brain',
      epoch: 0,
      eventId: 'evt-load',
      fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_OUTPUT,
      value: 'load detail',
    });
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'load-history',
      limit: 50,
    }, serverLink as any);
    handleWebCommand({
      type: TIMELINE_MESSAGES.PAGE_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'load-page',
      limit: 50,
      cursor: { epoch: 0, beforeTs: 10, direction: TIMELINE_CURSOR_DIRECTIONS.OLDER },
    }, serverLink as any);
    handleWebCommand({
      type: TIMELINE_MESSAGES.REPLAY_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'load-replay',
      afterSeq: 1,
      epoch: 0,
    }, serverLink as any);
    handleWebCommand({
      type: TIMELINE_MESSAGES.DETAIL_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'load-detail',
      detailId: ref!.detailId,
      eventId: 'evt-load',
      fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_OUTPUT,
    }, serverLink as any);
    handleWebCommand({
      type: 'transport.list_models',
      agentType: 'codex-sdk',
      providerId: 'local',
      requestId: 'load-models',
    }, serverLink as any);

    const startedAt = performance.now();
    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: 'ack under synthetic load',
      commandId: 'cmd-synthetic-load',
    }, serverLink as any);
    const elapsedMs = performance.now() - startedAt;

    // The ack went out synchronously (asserted below, before any await). The bound only catches a handler that BLOCKS on the load, by
    // orders of magnitude, so a slow machine cannot trip it.
    expect(elapsedMs).toBeLessThan(5_000);
    expect(serverLink.send).toHaveBeenCalledWith({
      type: 'command.ack',
      commandId: 'cmd-synthetic-load',
      status: 'accepted',
      session: 'deck_transport_brain',
    });
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
      commandId: 'cmd-synthetic-load',
      status: 'accepted',
    });
    expect(transportSend).not.toHaveBeenCalled();

    await flushAsync();
    expect(transportSend).toHaveBeenCalledWith('ack under synthetic load', 'cmd-synthetic-load');
    await waitForTimelineReplies('load-replay');
  });

  it('serves timeline.detail from the scoped detail store and rejects mismatched bindings', async () => {
    const ref = getDefaultTimelineDetailStore().put({
      sessionName: 'deck_transport_brain',
      epoch: 0,
      eventId: 'evt-detail',
      fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_OUTPUT,
      value: 'full detail output',
      previewBytes: 1024,
    });

    handleWebCommand({
      type: TIMELINE_MESSAGES.DETAIL_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'detail-ok',
      detailId: ref!.detailId,
      epoch: 0,
      eventId: 'evt-detail',
      fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_OUTPUT,
    }, serverLink as any);

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.DETAIL,
      requestId: 'detail-ok',
      detailId: ref!.detailId,
      status: TIMELINE_RESPONSE_STATUS.OK,
      source: TIMELINE_RESPONSE_SOURCES.CACHE,
      payloadBytes: expect.any(Number),
      payloadTruncated: false,
      value: 'full detail output',
    }));
    const detailOk = serverLink.send.mock.calls.find((call) => (call[0] as Record<string, unknown>).requestId === 'detail-ok')?.[0];
    expect(Buffer.byteLength(JSON.stringify(detailOk), 'utf8')).toBeLessThanOrEqual(TIMELINE_PAYLOAD_BUDGET_BYTES.EXPLICIT_PAGE_OR_DETAIL);

    handleWebCommand({
      type: TIMELINE_MESSAGES.DETAIL_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'detail-bad-field',
      detailId: ref!.detailId,
      epoch: 0,
      eventId: 'evt-detail',
      fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_ERROR,
    }, serverLink as any);

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TIMELINE_MESSAGES.DETAIL,
      requestId: 'detail-bad-field',
      status: TIMELINE_RESPONSE_STATUS.ERROR,
      // eventId/fieldPath mismatch returns MISSING rather than UNAUTHORIZED
      // to avoid leaking detailId existence (CC1 #11 / tasks.md 2.5 / spec D6)
      errorReason: TIMELINE_DETAIL_ERROR_REASONS.MISSING,
    }));
  });

  it('returns stable terminal errors for malformed, missing, oversized, cross-session, and internal timeline.detail requests', async () => {
    handleWebCommand({
      type: TIMELINE_MESSAGES.DETAIL_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'detail-malformed',
    }, serverLink as any);

    handleWebCommand({
      type: TIMELINE_MESSAGES.DETAIL_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'detail-missing',
      detailId: 'td_missing',
      epoch: 0,
    }, serverLink as any);

    const oversized = getDefaultTimelineDetailStore().put({
      sessionName: 'deck_transport_brain',
      epoch: 0,
      eventId: 'evt-big',
      fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_OUTPUT,
      value: 'x'.repeat(2 * 1024 * 1024),
    });
    handleWebCommand({
      type: TIMELINE_MESSAGES.DETAIL_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'detail-oversized',
      detailId: oversized!.detailId,
      epoch: 0,
    }, serverLink as any);

    const scoped = getDefaultTimelineDetailStore().put({
      sessionName: 'deck_transport_brain',
      epoch: 0,
      eventId: 'evt-scoped',
      fieldPath: TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_OUTPUT,
      value: 'private detail',
    });
    getSessionMock.mockImplementation((name: string) => ({
      name,
      projectName: 'transport',
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      state: 'running',
    }));
    handleWebCommand({
      type: TIMELINE_MESSAGES.DETAIL_REQUEST,
      sessionName: 'deck_other_brain',
      requestId: 'detail-cross-session',
      detailId: scoped!.detailId,
      epoch: 0,
    }, serverLink as any);

    const store = getDefaultTimelineDetailStore();
    vi.spyOn(store, 'get').mockImplementationOnce(() => {
      throw new Error('detail store failed');
    });
    handleWebCommand({
      type: TIMELINE_MESSAGES.DETAIL_REQUEST,
      sessionName: 'deck_transport_brain',
      requestId: 'detail-internal',
      detailId: scoped!.detailId,
      epoch: 0,
    }, serverLink as any);

    const reasonByRequestId = new Map(
      serverLink.send.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((msg) => msg.type === TIMELINE_MESSAGES.DETAIL)
        .map((msg) => [msg.requestId, msg.errorReason]),
    );
    expect(reasonByRequestId.get('detail-malformed')).toBe(TIMELINE_DETAIL_ERROR_REASONS.MALFORMED);
    expect(reasonByRequestId.get('detail-missing')).toBe(TIMELINE_DETAIL_ERROR_REASONS.MISSING);
    expect(reasonByRequestId.get('detail-oversized')).toBe(TIMELINE_DETAIL_ERROR_REASONS.OVERSIZED);
    expect(reasonByRequestId.get('detail-cross-session')).toBe(TIMELINE_DETAIL_ERROR_REASONS.MISSING);
    expect(reasonByRequestId.get('detail-internal')).toBe(TIMELINE_DETAIL_ERROR_REASONS.INTERNAL_ERROR);
  });

  it('serves passive transport.list_models without connecting a missing local provider', async () => {
    getProviderMock.mockReturnValue(undefined);

    handleWebCommand({ type: 'transport.list_models', agentType: 'codex-sdk', requestId: 'passive-models' }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).type === 'transport.models_response'
        && (call[0] as Record<string, unknown>).requestId === 'passive-models'
    )));

    expect(ensureProviderConnectedMock).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: 'passive-models',
      models: expect.arrayContaining([expect.objectContaining({ id: 'gpt-5.5' })]),
    }));
  });

  it('advertises Helium High as the passive Antigravity default without launching a provider', async () => {
    getProviderMock.mockReturnValue(undefined);
    handleWebCommand({ type: 'transport.list_models', agentType: AGY_SDK_PROVIDER_ID, requestId: 'passive-agy-default' }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).requestId === 'passive-agy-default'
    )));
    expect(ensureProviderConnectedMock).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: AGY_SDK_PROVIDER_ID,
      requestId: 'passive-agy-default',
      defaultModel: 'gemini-helium-high',
      models: expect.arrayContaining([expect.objectContaining({ id: 'gemini-helium-high' })]),
    }));
  });

  it('serves passive transport.list_models for muse-code-sdk without connecting provider', async () => {
    getProviderMock.mockReturnValue(undefined);

    handleWebCommand({ type: 'transport.list_models', agentType: 'muse-code-sdk', requestId: 'passive-muse-models' }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).type === 'transport.models_response'
        && (call[0] as Record<string, unknown>).requestId === 'passive-muse-models'
    )));

    expect(ensureProviderConnectedMock).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'muse-code-sdk',
      requestId: 'passive-muse-models',
      defaultModel: expect.any(String),
      models: expect.arrayContaining([expect.objectContaining({ id: 'muse-spark-1.3' })]),
    }));
  });

  it('serves passive transport.list_models for claude-code-sdk with DEFAULT_CLAUDE_CODE_MODEL_ID without connecting provider', async () => {
    getProviderMock.mockReturnValue(undefined);

    handleWebCommand({ type: 'transport.list_models', agentType: 'claude-code-sdk', requestId: 'passive-claude-models' }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).type === 'transport.models_response'
        && (call[0] as Record<string, unknown>).requestId === 'passive-claude-models'
    )));

    expect(ensureProviderConnectedMock).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'claude-code-sdk',
      requestId: 'passive-claude-models',
      defaultModel: DEFAULT_CLAUDE_CODE_MODEL_ID,
      models: expect.arrayContaining([expect.objectContaining({ id: 'opus[1M]' })]),
    }));
  });

  it('serves a CC preset model catalog without starting a provider runtime', async () => {
    getPresetModelCatalogMock.mockResolvedValue({
      preset: { name: 'MiniMax', env: {} },
      models: [{ id: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' }],
      defaultModel: 'MiniMax-M3',
    });

    handleWebCommand({
      type: TRANSPORT_MSG.LIST_MODELS,
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      requestId: 'minimax-models',
      force: true,
    }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).requestId === 'minimax-models'
    )));

    expect(getPresetModelCatalogMock).toHaveBeenCalledWith('MiniMax', true);
    expect(getProviderMock).not.toHaveBeenCalled();
    expect(ensureProviderConnectedMock).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      requestId: 'minimax-models',
      models: [{ id: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' }],
      defaultModel: 'MiniMax-M3',
      isAuthenticated: true,
    });
  });

  it('echoes request and session scope when listing owner CC presets', async () => {
    loadPresetsMock.mockResolvedValueOnce([{
      name: 'MiniMax Owner Preset',
      env: { ANTHROPIC_API_KEY: 'owner-secret' },
      defaultModel: 'MiniMax-M2.7',
    }]);

    handleWebCommand({
      type: 'cc.presets.list',
      requestId: 'presets-participant',
      sessionName: 'deck_transport_brain',
    }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).requestId === 'presets-participant'
    )));

    expect(serverLink.send).toHaveBeenCalledWith({
      type: 'cc.presets.list_response',
      requestId: 'presets-participant',
      sessionName: 'deck_transport_brain',
      presets: [{
        name: 'MiniMax Owner Preset',
        env: { ANTHROPIC_API_KEY: 'owner-secret' },
        defaultModel: 'MiniMax-M2.7',
      }],
      version: 'test-presets-v1',
    });
  });

  it('allows forced transport.list_models to connect a missing local provider', async () => {
    const listModels = vi.fn().mockResolvedValue({ models: [{ id: 'live-model' }] });
    getProviderMock.mockReturnValue(undefined);
    ensureProviderConnectedMock.mockResolvedValue({ listModels });

    handleWebCommand({ type: 'transport.list_models', agentType: 'codex-sdk', requestId: 'forced-models', force: true }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).type === 'transport.models_response'
        && (call[0] as Record<string, unknown>).requestId === 'forced-models'
    )));

    expect(ensureProviderConnectedMock).toHaveBeenCalledWith('codex-sdk', {});
    expect(listModels).toHaveBeenCalledWith(true);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: 'forced-models',
      models: [{ id: 'live-model' }],
    }));
  });

  it('force-connects grok-sdk for live model discovery', async () => {
    const listModels = vi.fn().mockResolvedValue({ models: [{ id: 'grok-build' }], defaultModel: 'grok-build' });
    getProviderMock.mockReturnValue(undefined);
    ensureProviderConnectedMock.mockResolvedValue({ listModels });

    handleWebCommand({ type: 'transport.list_models', agentType: 'grok-sdk', requestId: 'grok-models', force: true }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).type === 'transport.models_response'
        && (call[0] as Record<string, unknown>).requestId === 'grok-models'
    )));

    expect(ensureProviderConnectedMock).toHaveBeenCalledWith('grok-sdk', {});
    expect(listModels).toHaveBeenCalledWith(true);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'grok-sdk',
      requestId: 'grok-models',
      models: [{ id: 'grok-build' }],
      defaultModel: 'grok-build',
    }));
  });

  it('force-connects agy-sdk for live model discovery', async () => {
    const listModels = vi.fn().mockResolvedValue({ models: [{ id: 'gemini-2.5-pro' }], defaultModel: 'gemini-2.5-pro' });
    getProviderMock.mockReturnValue(undefined);
    ensureProviderConnectedMock.mockResolvedValue({ listModels });

    handleWebCommand({ type: 'transport.list_models', agentType: AGY_SDK_PROVIDER_ID, requestId: 'agy-models', force: true }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).type === 'transport.models_response'
        && (call[0] as Record<string, unknown>).requestId === 'agy-models'
    )));

    expect(ensureProviderConnectedMock).toHaveBeenCalledWith(AGY_SDK_PROVIDER_ID, {});
    expect(listModels).toHaveBeenCalledWith(true);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: AGY_SDK_PROVIDER_ID,
      requestId: 'agy-models',
      models: [{ id: 'gemini-2.5-pro' }],
      defaultModel: 'gemini-2.5-pro',
    }));
  });

  it.each([
    [Object.assign(new Error('ENOENT /secret/install/path'), { code: 'ENOENT' }), 'unavailable or incompatible', 'cli_unavailable_or_incompatible'],
    [{ code: 'AUTH_FAILED', message: 'token=super-secret', recoverable: false }, 'authentication is required', 'authentication'],
    [{ code: 'CONFIG_ERROR', message: 'api_key=super-secret', recoverable: false }, 'unavailable or incompatible', 'cli_unavailable_or_incompatible'],
    [{ code: 'RATE_LIMITED', message: 'bearer=super-secret', recoverable: true }, 'temporarily rate limited', 'rate_limited'],
    [new Error('generic failure /secret/install/path token=super-secret'), 'model discovery failed', 'provider_failure'],
  ])('surfaces and logs a bounded Hermes model-discovery failure without echoing provider secrets', async (failure, expected, failureClass) => {
    getProviderMock.mockReturnValue(undefined);
    ensureProviderConnectedMock.mockRejectedValue(failure);

    handleWebCommand({
      type: 'transport.list_models',
      agentType: HERMES_AGENT_PROVIDER_ID,
      requestId: 'hermes-model-failure',
      force: true,
    }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).requestId === 'hermes-model-failure'
    )));

    expect(ensureProviderConnectedMock).toHaveBeenCalledWith(HERMES_AGENT_PROVIDER_ID, {});
    const response = serverLink.send.mock.calls.find((call) => (
      (call[0] as Record<string, unknown>).requestId === 'hermes-model-failure'
    ))?.[0] as Record<string, unknown>;
    expect(response).toMatchObject({
      type: 'transport.models_response',
      agentType: HERMES_AGENT_PROVIDER_ID,
      requestId: 'hermes-model-failure',
      models: [],
      isAuthenticated: false,
      error: expect.stringContaining(expected),
    });
    expect(JSON.stringify(response)).not.toContain('super-secret');
    expect(JSON.stringify(response)).not.toContain('/secret/install/path');
    expect(JSON.stringify(response)).not.toContain('Unsupported agentType');
    expect(logger.debug).toHaveBeenCalledWith({
      provider: HERMES_AGENT_PROVIDER_ID,
      failureClass,
    }, 'Hermes Agent auto-connect for model listing failed');
    const serializedHermesLogs = JSON.stringify((logger.debug as ReturnType<typeof vi.fn>).mock.calls.filter((call) => (
      call[1] === 'Hermes Agent auto-connect for model listing failed'
    )));
    expect(serializedHermesLogs).not.toContain('super-secret');
    expect(serializedHermesLogs).not.toContain('/secret/install/path');
  });

  it('classifies codebuddy-cn CONFIG_ERROR/ENOENT model refresh failures as cli_unavailable_or_incompatible without leaking paths', async () => {
    getProviderMock.mockReturnValue(undefined);
    ensureProviderConnectedMock.mockRejectedValue({
      code: 'CONFIG_ERROR',
      message: 'CodeBuddy China CLI is unavailable: /Users/alice/secret/path',
      recoverable: false,
    });

    handleWebCommand({
      type: 'transport.list_models',
      agentType: 'codebuddy-cn',
      requestId: 'codebuddy-cn-cli-unavailable',
      force: true,
    }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).requestId === 'codebuddy-cn-cli-unavailable'
    )));

    const response = serverLink.send.mock.calls.find((call) => (
      (call[0] as Record<string, unknown>).requestId === 'codebuddy-cn-cli-unavailable'
    ))?.[0] as Record<string, unknown>;
    expect(response).toMatchObject({
      type: 'transport.models_response',
      agentType: 'codebuddy-cn',
      requestId: 'codebuddy-cn-cli-unavailable',
      error: expect.stringContaining('unavailable or incompatible'),
    });
    expect(String(response.error)).toContain('If WorkBuddy includes only lite-wb, install the standalone codebuddy CLI.');
    expect(String(response.error)).toContain('Otherwise verify the configured CLI supports ACP');
    expect(String(response.error)).not.toContain('model refresh failed');
    expect(JSON.stringify(response)).not.toContain('/Users/alice/secret/path');
    expect(logger.debug).toHaveBeenCalledWith({
      provider: 'codebuddy-cn',
      failureClass: 'cli_unavailable_or_incompatible',
    }, 'Auto-connect for model listing failed');
  });

  it('does not auto-connect qoder-sdk for forced transport.list_models', async () => {
    getProviderMock.mockReturnValue(undefined);

    handleWebCommand({ type: 'transport.list_models', agentType: 'qoder-sdk', requestId: 'qoder-models', force: true }, serverLink as any);
    await waitForAsync(() => serverLink.send.mock.calls.some((call) => (
      (call[0] as Record<string, unknown>).type === 'transport.models_response'
        && (call[0] as Record<string, unknown>).requestId === 'qoder-models'
    )));

    expect(ensureProviderConnectedMock).not.toHaveBeenCalled();
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'qoder-sdk',
      requestId: 'qoder-models',
      models: [],
      error: expect.stringContaining('Unsupported agentType: qoder-sdk'),
    }));
  });

  it('handles forced transport.list_models cleanly for qwen, pi, and deepseek-harness without Unsupported agentType errors', async () => {
    // qwen connected provider without listModels falls back to passive model list cleanly
    getProviderMock.mockImplementation((agentType: string) => (agentType === 'qwen' ? {} : undefined));
    handleWebCommand({ type: 'transport.list_models', agentType: 'qwen', requestId: 'qwen-forced', force: true }, serverLink as any);
    handleWebCommand({ type: 'transport.list_models', agentType: 'pi', requestId: 'pi-forced-offline', force: true }, serverLink as any);
    handleWebCommand({ type: 'transport.list_models', agentType: 'deepseek-harness', requestId: 'dsh-forced-offline', force: true }, serverLink as any);

    await waitForAsync(() => (
      ['qwen-forced', 'pi-forced-offline', 'dsh-forced-offline'].every((reqId) => (
        serverLink.send.mock.calls.some((call) => (call[0] as Record<string, unknown>).requestId === reqId)
      ))
    ));

    for (const [reqId, expectedAgent] of [
      ['qwen-forced', 'qwen'],
      ['pi-forced-offline', 'pi'],
      ['dsh-forced-offline', 'deepseek-harness'],
    ] as const) {
      const resp = serverLink.send.mock.calls.find((call) => (call[0] as Record<string, unknown>).requestId === reqId)?.[0] as Record<string, unknown>;
      expect(resp).toMatchObject({
        type: 'transport.models_response',
        agentType: expectedAgent,
        requestId: reqId,
      });
      expect(resp.error).toBeUndefined();
      expect(Array.isArray(resp.models)).toBe(true);
    }
  });

  it('uses live listModels(true) for connected pi and deepseek-harness on forced transport.list_models', async () => {
    // Connected pi & deepseek-harness providers use live listModels(true)
    const piListModels = vi.fn().mockResolvedValue({ models: [{ id: 'pi-live-1' }] });
    const dshListModels = vi.fn().mockResolvedValue({ models: [{ id: 'deepseek/deepseek-reasoner' }] });
    getProviderMock.mockImplementation((agentType: string) => {
      if (agentType === 'pi') return { listModels: piListModels };
      if (agentType === 'deepseek-harness') return { listModels: dshListModels };
      return undefined;
    });
    handleWebCommand({ type: 'transport.list_models', agentType: 'pi', requestId: 'pi-forced-live', force: true }, serverLink as any);
    handleWebCommand({ type: 'transport.list_models', agentType: 'deepseek-harness', requestId: 'dsh-forced-live', force: true }, serverLink as any);

    await waitForAsync(() => (
      ['pi-forced-live', 'dsh-forced-live'].every((reqId) => (
        serverLink.send.mock.calls.some((call) => (call[0] as Record<string, unknown>).requestId === reqId)
      ))
    ));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'deepseek-harness',
      requestId: 'dsh-forced-live',
      models: [{ id: 'deepseek/deepseek-reasoner' }],
    }));
    expect(piListModels).toHaveBeenCalledWith(true);
    expect(dshListModels).toHaveBeenCalledWith(true);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'pi',
      requestId: 'pi-forced-live',
      models: [{ id: 'pi-live-1' }],
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'deepseek-harness',
      requestId: 'dsh-forced-live',
      models: [{ id: 'deepseek/deepseek-reasoner' }],
    }));
  });

  it('returns bounded runtime errors instead of Unsupported agentType when auto-connect providers fail on forced transport.list_models', async () => {
    getProviderMock.mockReturnValue(undefined);
    const openCodeFailure = Object.assign(
      new Error('Embedded @opencode/sdk package is not installed at /secret/path'),
      { code: 'CONFIG_ERROR' },
    );
    const codexFailure = new Error('spawn codex-app-server failed with token=xyz');
    ensureProviderConnectedMock.mockImplementation(async (agentType: string) => {
      if (agentType === 'opencode-sdk') throw openCodeFailure;
      if (agentType === 'codex-sdk') throw codexFailure;
      return undefined;
    });

    handleWebCommand({ type: 'transport.list_models', agentType: 'opencode-sdk', requestId: 'oc-forced-fail', force: true }, serverLink as any);
    handleWebCommand({ type: 'transport.list_models', agentType: 'codex-sdk', requestId: 'codex-forced-fail', force: true }, serverLink as any);

    await waitForAsync(() => (
      ['oc-forced-fail', 'codex-forced-fail'].every((reqId) => (
        serverLink.send.mock.calls.some((call) => (call[0] as Record<string, unknown>).requestId === reqId)
      ))
    ));

    const ocResp = serverLink.send.mock.calls.find((call) => (call[0] as Record<string, unknown>).requestId === 'oc-forced-fail')?.[0] as Record<string, unknown>;
    expect(ocResp).toMatchObject({
      type: 'transport.models_response',
      agentType: 'opencode-sdk',
      requestId: 'oc-forced-fail',
      models: [],
      error: expect.stringContaining('opencode-sdk'),
    });
    expect(String(ocResp.error)).not.toContain('Unsupported agentType');
    expect(String(ocResp.error)).not.toContain('/secret/path');

    const codexResp = serverLink.send.mock.calls.find((call) => (call[0] as Record<string, unknown>).requestId === 'codex-forced-fail')?.[0] as Record<string, unknown>;
    expect(codexResp).toMatchObject({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: 'codex-forced-fail',
      error: expect.stringContaining('codex-sdk'),
    });
    expect(Array.isArray(codexResp.models)).toBe(true);
    expect((codexResp.models as unknown[]).length).toBeGreaterThan(0);
    expect(String(codexResp.error)).not.toContain('Unsupported agentType');
    expect(String(codexResp.error)).not.toContain('token=xyz');
  });

  it('coalesces concurrent transport.list_models requests for the same agent/provider and preserves request ids', async () => {
    let resolveModels!: (value: { models: Array<{ id: string }> }) => void;
    const listModels = vi.fn(() => new Promise((resolve) => {
      resolveModels = resolve;
    }));
    getProviderMock.mockReturnValue({ listModels });

    handleWebCommand({ type: 'transport.list_models', agentType: 'codex-sdk', providerId: 'local', requestId: 'models-1' }, serverLink as any);
    handleWebCommand({ type: 'transport.list_models', agentType: 'codex-sdk', providerId: 'local', requestId: 'models-2' }, serverLink as any);
    await flushAsync();

    expect(listModels).toHaveBeenCalledTimes(1);
    resolveModels({ models: [{ id: 'gpt-5-codex' }] });
    await flushAsync();
    await flushAsync();

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: 'models-1',
      models: [{ id: 'gpt-5-codex' }],
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: 'models-2',
      models: [{ id: 'gpt-5-codex' }],
    }));
  });

  it('serves transport.list_models from TTL cache without probing the provider again', async () => {
    const listModels = vi.fn().mockResolvedValue({ models: [{ id: 'cached-model' }], defaultModel: 'cached-model' });
    getProviderMock.mockReturnValue({ listModels });

    handleWebCommand({ type: 'transport.list_models', agentType: 'agy-sdk', requestId: 'ttl-1' }, serverLink as any);
    await flushAsync();
    await flushAsync();

    handleWebCommand({ type: 'transport.list_models', agentType: 'agy-sdk', requestId: 'ttl-2' }, serverLink as any);
    await flushAsync();

    expect(listModels).toHaveBeenCalledTimes(1);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      requestId: 'ttl-2',
      models: [{ id: 'cached-model' }],
      defaultModel: 'cached-model',
    }));
    expect(__resolveTransportListModelsCacheTtlMsForTests()).toBe(5_000);
    vi.stubEnv('IMCODES_TRANSPORT_LIST_MODELS_CACHE_TTL_MS', '120000');
    expect(__resolveTransportListModelsCacheTtlMsForTests()).toBe(60_000);
  });

  it('invalidates transport.list_models TTL cache when session transport config changes', async () => {
    const listModels = vi.fn()
      .mockResolvedValueOnce({ models: [{ id: 'old-config-model' }] })
      .mockResolvedValueOnce({ models: [{ id: 'new-config-model' }] });
    getProviderMock.mockReturnValue({ listModels });

    handleWebCommand({ type: 'transport.list_models', agentType: 'codex-sdk', providerId: 'local', requestId: 'config-cache-1' }, serverLink as any);
    await flushAsync();
    await flushAsync();

    handleWebCommand({
      type: 'session.update_transport_config',
      sessionName: 'deck_transport_brain',
      transportConfig: { providerId: 'local', apiKeyRef: 'synthetic-next' },
    }, serverLink as any);
    await flushAsync();

    handleWebCommand({ type: 'transport.list_models', agentType: 'codex-sdk', providerId: 'local', requestId: 'config-cache-2' }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(listModels).toHaveBeenCalledTimes(2);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      requestId: 'config-cache-2',
      models: [{ id: 'new-config-model' }],
    }));
  });

  it('does not let stale transport.list_models inflight results repopulate cache after invalidation', async () => {
    let resolveOld!: (value: { models: Array<{ id: string }> }) => void;
    let resolveNew!: (value: { models: Array<{ id: string }> }) => void;
    const listModels = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));
    getProviderMock.mockReturnValue({ listModels });

    handleWebCommand({ type: 'transport.list_models', agentType: 'agy-sdk', providerId: 'local', requestId: 'stale-inflight-1' }, serverLink as any);
    await flushAsync();
    expect(listModels).toHaveBeenCalledTimes(1);

    __invalidateTransportListModelsCacheForTests('synthetic_config_change');
    resolveOld({ models: [{ id: 'stale-model' }] });
    await flushAsync();
    await flushAsync();

    handleWebCommand({ type: 'transport.list_models', agentType: 'agy-sdk', providerId: 'local', requestId: 'stale-inflight-2' }, serverLink as any);
    await flushAsync();
    expect(listModels).toHaveBeenCalledTimes(2);
    resolveNew({ models: [{ id: 'fresh-model' }] });
    await flushAsync();
    await flushAsync();

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      requestId: 'stale-inflight-2',
      models: [{ id: 'fresh-model' }],
    }));
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'stale-inflight-2',
      models: [{ id: 'stale-model' }],
    }));
  });

  it('refreshes transport.list_models after TTL expiry', async () => {
    vi.stubEnv('IMCODES_TRANSPORT_LIST_MODELS_CACHE_TTL_MS', '5');
    const listModels = vi.fn()
      .mockResolvedValueOnce({ models: [{ id: 'old-model' }] })
      .mockResolvedValueOnce({ models: [{ id: 'new-model' }] });
    getProviderMock.mockReturnValue({ listModels });

    handleWebCommand({ type: 'transport.list_models', agentType: 'cursor-headless', requestId: 'expire-1' }, serverLink as any);
    await flushAsync();
    await flushAsync();
    await sleep(10);
    handleWebCommand({ type: 'transport.list_models', agentType: 'cursor-headless', requestId: 'expire-2' }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(listModels).toHaveBeenCalledTimes(2);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      requestId: 'expire-2',
      models: [{ id: 'new-model' }],
    }));
  });

  it('does not cache failed transport.list_models work and allows retry', async () => {
    const listModels = vi.fn()
      .mockRejectedValueOnce(new Error('probe failed'))
      .mockResolvedValueOnce({ models: [{ id: 'retry-model' }] });
    getProviderMock.mockReturnValue({ listModels });

    handleWebCommand({ type: 'transport.list_models', agentType: 'copilot-sdk', requestId: 'fail-1' }, serverLink as any);
    await flushAsync();
    await flushAsync();
    handleWebCommand({ type: 'transport.list_models', agentType: 'copilot-sdk', requestId: 'retry-1' }, serverLink as any);
    await flushAsync();
    await flushAsync();

    expect(listModels).toHaveBeenCalledTimes(2);
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      requestId: 'fail-1',
      models: [],
      error: 'probe failed',
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'transport.models_response',
      requestId: 'retry-1',
      models: [{ id: 'retry-model' }],
    }));
  });

  it.each([...TRANSPORT_SESSION_AGENT_TYPES])('forwards /compact unchanged for %s without rendering it as a user message', async (agentType) => {
    getSessionMock.mockReturnValue({
      name: 'deck_transport_brain',
      projectName: 'transport',
      role: 'brain',
      agentType,
      runtimeType: 'transport',
      state: 'running',
    });
    const commandId = `cmd-compact-${agentType}`;
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: '/compact', commandId }, serverLink as any);

    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
      commandId,
      status: 'accepted',
    });
    expect(transportSend).not.toHaveBeenCalled();

    await flushAsync();

    expect(transportSend).toHaveBeenCalledWith('/compact', commandId);
    const compactUserMessages = emitMock.mock.calls.filter((call) =>
      call[0] === 'deck_transport_brain'
      && call[1] === 'user.message'
      && (call[2] as { text?: string } | undefined)?.text === '/compact',
    );
    expect(compactUserMessages).toEqual([]);
    expect(emitMock).not.toHaveBeenCalledWith(
      'deck_transport_brain',
      'compaction.result',
      expect.anything(),
      expect.anything(),
    );
  });

  it('shows a compact-specific visible error when transport runtime rejects /compact synchronously', async () => {
    const transportSend = vi.fn(() => {
      throw new Error('provider does not support compact');
    });
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: '/compact',
      commandId: 'cmd-compact-fail',
    }, serverLink as any);
    await flushAsync();

    expect(transportSend).toHaveBeenCalledWith('/compact', 'cmd-compact-fail');
    expect(emitMock).toHaveBeenCalledWith(
      'deck_transport_brain',
      'assistant.text',
      {
        text: '⚠️ Compact failed: provider does not support compact',
        noticeCode: DAEMON_USER_NOTICE_CODE.COMPACT_FAILED,
        noticeParams: { detail: 'provider does not support compact' },
        streaming: false,
        memoryExcluded: true,
      },
      { source: 'daemon', confidence: 'high' },
    );
    const compactUserMessages = emitMock.mock.calls.filter((call) =>
      call[0] === 'deck_transport_brain'
      && call[1] === 'user.message'
      && (call[2] as { text?: string } | undefined)?.text === '/compact',
    );
    expect(compactUserMessages).toEqual([]);
  });

  it('rejects a duplicate commandId without dispatching it to the transport runtime again', async () => {
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });

    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'sent once', commandId: 'cmd-dup-transport' }, serverLink as any);
    await flushAsync();
    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'sent twice', commandId: 'cmd-dup-transport' }, serverLink as any);
    await flushAsync();

    expect(transportSend).toHaveBeenCalledTimes(1);
    expect(transportSend).toHaveBeenCalledWith('sent once', 'cmd-dup-transport');
    expect(emitMock).toHaveBeenCalledWith('deck_transport_brain', 'command.ack', {
      commandId: 'cmd-dup-transport',
      status: 'error',
      error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
    });
    expect(serverLink.send).toHaveBeenCalledWith({
      type: 'command.ack',
      commandId: 'cmd-dup-transport',
      status: 'error',
      session: 'deck_transport_brain',
      error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
    });
    const userMessages = emitMock.mock.calls.filter((call) =>
      call[0] === 'deck_transport_brain' && call[1] === 'user.message'
      && (call[2] as Record<string, unknown>)?.commandId === 'cmd-dup-transport',
    );
    expect(userMessages).toHaveLength(1);
  });

  it('refuses a replayed commandId after the in-memory window, without executing it again', async () => {
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    try {
      handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'once', commandId: 'cmd-replay-late' }, serverLink as any);
      await flushAsync();
      expect(transportSend).toHaveBeenCalledTimes(1);

      // 2.5h later (the observed reconnect replay): far beyond the 5-minute
      // in-memory dedup, still inside the durable ledger retention.
      nowSpy.mockReturnValue(realNow + 150 * 60 * 1000);
      handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'once', commandId: 'cmd-replay-late' }, serverLink as any);
      await flushAsync();

      expect(transportSend).toHaveBeenCalledTimes(1);
      expect(serverLink.send).toHaveBeenCalledWith({
        type: 'command.ack',
        commandId: 'cmd-replay-late',
        status: 'error',
        session: 'deck_transport_brain',
        error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('still refuses a replayed commandId after the in-memory dedup is gone (daemon restart)', async () => {
    const transportSend = vi.fn(() => 'sent');
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'route-transport',
      send: transportSend,
      pendingCount: 0,
    });
    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'once', commandId: 'cmd-replay-restart' }, serverLink as any);
    await flushAsync();
    expect(transportSend).toHaveBeenCalledTimes(1);

    // A restart empties every in-process map but keeps the sqlite ledger.
    resetSessionCommandDedupForTests();
    handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'once', commandId: 'cmd-replay-restart' }, serverLink as any);
    await flushAsync();

    expect(transportSend).toHaveBeenCalledTimes(1);
  });

  // ── Replay lock ──────────────────────────────────────────────────────────
  // A reconnect (server 502, pod hand-off, browser reload) can hand the daemon a
  // command it accepted long ago. Executing it again re-runs a stale `/model`,
  // re-sends old text, etc. These pin the durable ledger contract.
  describe('replayed session.send commands', () => {
    const replayAfterMs = 150 * 60 * 1000; // observed: replay 2.5h after the original
    let nowSpy: ReturnType<typeof vi.spyOn> | null = null;
    let claimSpy: ReturnType<typeof vi.spyOn> | null = null;
    let realNow = 0;

    beforeEach(() => {
      realNow = Date.now();
      nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    });

    afterEach(() => {
      nowSpy?.mockRestore();
      nowSpy = null;
      claimSpy?.mockRestore();
      claimSpy = null;
    });

    const sendModel = (commandId: string, model: string) => handleWebCommand({
      type: 'session.send',
      session: 'deck_transport_brain',
      text: `/model ${model}`,
      commandId,
    }, serverLink as any);

    it('does not re-run a stale /model switch when the same command is replayed hours later', async () => {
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
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'provider-route-1', setAgentId });

      sendModel('cmd-model-replay-1', 'gpt-5.4-mini');
      await flushAsync();
      expect(setAgentId).toHaveBeenCalledTimes(1);

      // The user later switched to another model.
      sendModel('cmd-model-replay-2', 'gpt-5.4');
      await flushAsync();
      expect(setAgentId).toHaveBeenLastCalledWith('gpt-5.4');
      expect(setAgentId).toHaveBeenCalledTimes(2);

      // Reconnect replays the FIRST command: it must not switch the model back.
      nowSpy!.mockReturnValue(realNow + replayAfterMs);
      sendModel('cmd-model-replay-1', 'gpt-5.4-mini');
      await flushAsync();

      expect(setAgentId).toHaveBeenCalledTimes(2);
      expect(setAgentId).not.toHaveBeenLastCalledWith('gpt-5.4-mini');
    });

    it('replays arriving in a burst after a reconnect are each executed at most once', async () => {
      const transportSend = vi.fn(() => 'sent');
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send: transportSend, pendingCount: 0 });
      const ids = ['cmd-burst-a', 'cmd-burst-b', 'cmd-burst-c'];

      for (const id of ids) {
        handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: `text ${id}`, commandId: id }, serverLink as any);
        await flushAsync();
      }
      expect(transportSend).toHaveBeenCalledTimes(3);

      nowSpy!.mockReturnValue(realNow + replayAfterMs);
      // Replay the whole history twice, in order, like a reconnect storm.
      for (let round = 0; round < 2; round += 1) {
        for (const id of ids) {
          handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: `text ${id}`, commandId: id }, serverLink as any);
          await flushAsync();
        }
      }
      expect(transportSend).toHaveBeenCalledTimes(3);
    });

    it('a bridge retry of an already-owned commandId beyond the memory window is re-acked, not re-executed or errored', async () => {
      const transportSend = vi.fn(() => 'sent');
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send: transportSend, pendingCount: 0 });

      handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'ack lost', commandId: 'cmd-late-bridge-retry' }, serverLink as any);
      await flushAsync();
      expect(transportSend).toHaveBeenCalledTimes(1);
      serverLink.send.mockClear();

      nowSpy!.mockReturnValue(realNow + replayAfterMs);
      handleWebCommand({
        type: 'session.send',
        session: 'deck_transport_brain',
        text: 'ack lost',
        commandId: 'cmd-late-bridge-retry',
        __bridgeRetry: true,
      } as any, serverLink as any);
      await flushAsync();

      expect(transportSend).toHaveBeenCalledTimes(1);
      expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'command.ack',
        commandId: 'cmd-late-bridge-retry',
        status: 'accepted',
      }));
      expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
        commandId: 'cmd-late-bridge-retry',
        status: 'error',
      }));
    });

    it('the same commandId on a different session is an independent command', async () => {
      const transportSend = vi.fn(() => 'sent');
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send: transportSend, pendingCount: 0 });
      getSessionMock.mockImplementation((name: string) => ({
        name,
        projectName: 'transport',
        role: 'brain',
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        state: 'running',
      }));

      handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'one', commandId: 'cmd-shared-id' }, serverLink as any);
      await flushAsync();
      handleWebCommand({ type: 'session.send', session: 'deck_transport_other', text: 'two', commandId: 'cmd-shared-id' }, serverLink as any);
      await flushAsync();

      expect(transportSend).toHaveBeenCalledTimes(2);
    });

    it('fails open when the durable ledger is unavailable: live sends are never blocked', async () => {
      const transportSend = vi.fn(() => 'sent');
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send: transportSend, pendingCount: 0 });
      claimSpy = vi.spyOn(TransportQueueStore.prototype, 'claimSessionCommand').mockImplementation(() => {
        throw new Error('database is locked');
      });

      handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'still delivered', commandId: 'cmd-ledger-down' }, serverLink as any);
      await flushAsync();

      expect(transportSend).toHaveBeenCalledTimes(1);
      expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'command.ack',
        commandId: 'cmd-ledger-down',
        status: 'accepted',
      }));
    });

    it('a command past the ledger retention is accepted again (the ledger is bounded, not permanent)', async () => {
      const transportSend = vi.fn(() => 'sent');
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send: transportSend, pendingCount: 0 });

      handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'old', commandId: 'cmd-retention' }, serverLink as any);
      await flushAsync();
      nowSpy!.mockReturnValue(realNow + SESSION_COMMAND_LEDGER_TTL_MS + 60_000);
      resetSessionCommandDedupForTests();
      handleWebCommand({ type: 'session.send', session: 'deck_transport_brain', text: 'old', commandId: 'cmd-retention' }, serverLink as any);
      await flushAsync();

      expect(transportSend).toHaveBeenCalledTimes(2);
    });
  });

});
