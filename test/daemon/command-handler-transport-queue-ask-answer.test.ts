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

describe('handleWebCommand transport queue behavior (ask.answer)', () => {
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

  describe('ask.answer acknowledgement contract', () => {
    const ackCalls = (commandId: string) => serverLink.send.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((msg) => msg.type === 'command.ack' && msg.commandId === commandId);
    const userMessageEmits = () => emitMock.mock.calls.filter((call) => call[1] === 'user.message');

    beforeEach(() => {
      resetAskAnswerLedgerForTests();
      resetSessionCommandDedupForTests();
    });

    it.each(['queued', 'sent'] as const)('delivers multiple async answers with %s admission without cancelling the turn', async (admission) => {
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain', agentType: 'codex-sdk', runtimeType: 'transport',
      });
      const send = vi.fn(() => admission);
      const cancel = vi.fn(async () => {});
      const resolvePendingQuestion = vi.fn(() => 'mismatch');
      getProviderMock.mockReturnValue({ id: 'codex-sdk', resolvePendingQuestion });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send, cancel });
      const q1 = 'codex-async-question:q1';
      const q2 = 'codex-async-question:q2';
      recordSurfacedAskQuestionForTests('deck_transport_brain', q1, 'Pick region');
      recordSurfacedAskQuestionForTests('deck_transport_brain', q2, 'Pick language');
      recordSurfacedAskQuestionForTests('deck_transport_brain', 'sync-newer');
      const reply = (toolUseId: string, commandId: string, answer: string) => {
        handleWebCommand({ type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', toolUseId, commandId, answer }, serverLink as any);
      };
      reply(q1, 'async-answer-1', 'region A');
      await flushAsync();
      reply(q1, 'async-answer-1', 'region A');
      reply(q1, 'duplicate-answer-1', 'region B');
      reply(q2, 'async-answer-2', 'language B');
      await flushAsync();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0]).toEqual(['region A', 'async-answer-1', undefined, undefined,
        expect.objectContaining({ deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND, timelineCommitted: true,
          providerText: expect.stringContaining('Pick region') })]);
      expect(send.mock.calls[1]).toEqual(['language B', 'async-answer-2', undefined, undefined,
        expect.objectContaining({ deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND, timelineCommitted: true,
          providerText: expect.stringContaining('Pick language') })]);
      expect(cancel).not.toHaveBeenCalled();
      expect(resolvePendingQuestion).not.toHaveBeenCalled();
      expect(userMessageEmits().map(call => call[2].askToolUseId)).toEqual([q1, q2]);
      expect(ackCalls('duplicate-answer-1')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED })]);
    });

    it('recovers an async question from the exact session history after reconnect and rejects stale or answered ids', async () => {
      getSessionMock.mockReturnValue({ name: 'deck_transport_brain', agentType: 'codex-sdk', runtimeType: 'transport' });
      const send = vi.fn(() => 'sent');
      const cancel = vi.fn();
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send, cancel });
      const q1 = 'codex-async-question:persisted';
      const q2 = 'codex-async-question:closed';
      const ask = (toolUseId: string) => ({ type: 'ask.question', payload: {
        nonBlocking: true, toolUseId, questions: [{ question: 'Review?' }],
      } });
      const history = [ask(q1), ask(q2), { type: 'user.message', payload: { askToolUseId: q2, text: 'Done' } }];
      vi.mocked(timelineStore.readByTypesPreferred).mockImplementation(async (name) => (
        name === 'deck_transport_brain' ? history as any : []
      ));
      try {
        for (const [sessionName, toolUseId, commandId] of [
          ['deck_other_brain', q1, 'other-session-async-answer'],
          ['deck_transport_brain', q2, 'closed-async-answer'],
          ['deck_transport_brain', q1, 'reconnect-async-answer'],
        ]) {
          handleWebCommand({ type: ASK_ANSWER_COMMAND, sessionName, toolUseId, commandId, answer: 'Answer' }, serverLink as any);
          await flushAsync();
        }
        expect(send).toHaveBeenCalledTimes(1);
        expect(cancel).not.toHaveBeenCalled();
        expect(ackCalls('other-session-async-answer')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);
        expect(ackCalls('closed-async-answer')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);
        expect(ackCalls('reconnect-async-answer')).toEqual([expect.objectContaining({ status: 'accepted' })]);
      } finally {
        vi.mocked(timelineStore.readByTypesPreferred).mockImplementation(async () => []);
      }
    });

    it('delivers non-Codex nonBlocking MCP ask_user answers across sessions and after daemon restart without mismatch', async () => {
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain', agentType: 'agy-sdk', runtimeType: 'transport',
      });
      const send = vi.fn(() => 'sent');
      const cancel = vi.fn(async () => {});
      const resolvePendingQuestion = vi.fn(() => 'mismatch');
      getProviderMock.mockReturnValue({ id: 'agy-sdk', resolvePendingQuestion });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-agy', send, cancel });

      const q1 = 'call_mcp_agy_1';
      const q2 = 'call_mcp_agy_2';
      recordSurfacedAskQuestionForTests('deck_transport_brain', q1, 'Deploy target?');
      recordSurfacedAskQuestionForTests('deck_transport_brain', q2, 'Rollback strategy?');
      recordSurfacedAskQuestionForTests('deck_transport_brain', 'blocking_sync_newer');

      handleWebCommand({ type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', toolUseId: q1, commandId: 'mcp-ans-1', answer: 'Staging' }, serverLink as any);
      await flushAsync();
      handleWebCommand({ type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', toolUseId: q1, commandId: 'mcp-dup-1', answer: 'Prod' }, serverLink as any);
      handleWebCommand({ type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', toolUseId: q2, commandId: 'mcp-ans-2', answer: 'Blue/Green' }, serverLink as any);
      await flushAsync();

      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0]).toEqual(['Staging', 'mcp-ans-1', undefined, undefined,
        expect.objectContaining({
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          timelineCommitted: true,
          providerText: expect.stringContaining('Deploy target?'),
        })]);
      expect(send.mock.calls[1]).toEqual(['Blue/Green', 'mcp-ans-2', undefined, undefined,
        expect.objectContaining({
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          timelineCommitted: true,
          providerText: expect.stringContaining('Rollback strategy?'),
        })]);
      expect(cancel).not.toHaveBeenCalled();
      expect(resolvePendingQuestion).not.toHaveBeenCalled();
      expect(userMessageEmits().map(call => call[2].askToolUseId)).toEqual([q1, q2]);
      expect(ackCalls('mcp-ans-1')).toEqual([expect.objectContaining({ status: 'accepted', delivery: ASK_ANSWER_DELIVERY.SENT })]);
      expect(ackCalls('mcp-ans-2')).toEqual([expect.objectContaining({ status: 'accepted', delivery: ASK_ANSWER_DELIVERY.SENT })]);
      expect(ackCalls('mcp-dup-1')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED })]);

      // Post-restart history recovery: non-Codex nonBlocking ask.question recovers from timelineStore even when a newer blocking question was recorded,
      // while already-answered nonBlocking ids are rejected with QUESTION_MISMATCH and codex-async-question:* stays codex-sdk-only.
      const persistedOpen = 'call_mcp_persisted_open';
      const persistedClosed = 'call_mcp_persisted_closed';
      const ask = (toolUseId: string, q: string) => ({
        type: 'ask.question',
        payload: { nonBlocking: true, toolUseId, questions: [{ question: q }] },
      });
      const history = [
        ask(persistedOpen, 'Confirm restart choice?'),
        ask(persistedClosed, 'Already answered?'),
        { type: 'user.message', payload: { askToolUseId: persistedClosed, text: 'Yes' } },
      ];
      vi.mocked(timelineStore.readByTypesPreferred).mockImplementation(async (name) => (
        name === 'deck_transport_brain' ? history as any : []
      ));
      try {
        for (const [toolUseId, commandId] of [
          [persistedClosed, 'mcp-closed-ans'],
          ['codex-async-question:wrong-agent', 'codex-wrong-agent-ans'],
          [persistedOpen, 'mcp-open-ans'],
        ]) {
          handleWebCommand({
            type: ASK_ANSWER_COMMAND,
            sessionName: 'deck_transport_brain',
            toolUseId,
            commandId,
            answer: 'Proceed',
          }, serverLink as any);
          await flushAsync();
        }
        expect(ackCalls('mcp-closed-ans')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);
        expect(ackCalls('codex-wrong-agent-ans')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);
        expect(ackCalls('mcp-open-ans')).toEqual([expect.objectContaining({ status: 'accepted', delivery: ASK_ANSWER_DELIVERY.SENT })]);
        expect(send).toHaveBeenCalledTimes(3);
      } finally {
        vi.mocked(timelineStore.readByTypesPreferred).mockImplementation(async () => []);
      }
    });

    it('recovers tool.call-only MCP ask_user cards even when a newer latestQuestionId exists and rejects failed/ordinary tool.call', async () => {
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain', agentType: 'agy-sdk', runtimeType: 'transport',
      });
      const send = vi.fn(() => 'sent');
      const cancel = vi.fn(async () => {});
      getProviderMock.mockReturnValue({ id: 'agy-sdk' });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-agy', send, cancel });

      // Newer blocking question sets latestQuestionId so synchronous matching would normally reject older cards.
      recordSurfacedAskQuestionForTests('deck_transport_brain', 'blocking_newer_card');

      const fallbackOpenId = 'call_fallback_only_open';
      const fallbackFailedId = 'call_fallback_failed';
      const fallbackRawFailedId = 'call_fallback_raw_failed_result';
      const fallbackClosedId = 'call_fallback_closed';
      const nonAskToolId = 'call_search_memory_only';
      const literalAnsweredPromptId = 'call_literal_answered_prompt';
      const authoritativeAskId = 'call_authoritative_ask_with_failed_result';

      // Live timelineEmitter path: raw tool.call followed by separate failed tool.result revokes fallback registration,
      // even when a newer blocking latestQuestionId exists, while explicit nonBlocking ask.question remains authoritative.
      for (const listener of timelineEmitterListeners) {
        listener({
          type: 'tool.call',
          sessionId: 'deck_transport_brain',
          payload: {
            tool: 'Run mcp_imcodes-memory_ask_user',
            toolCallId: fallbackRawFailedId,
            input: { questions: [{ question: 'Raw failed fallback?' }] },
          },
        });
        listener({
          type: 'tool.result',
          sessionId: 'deck_transport_brain',
          payload: { toolCallId: fallbackRawFailedId, error: 'validation_failed' },
        });
        listener({
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            nonBlocking: true,
            toolUseId: authoritativeAskId,
            questions: [{ question: 'Authoritative ask despite tool.result error?' }],
          },
        });
        listener({
          type: 'tool.result',
          sessionId: 'deck_transport_brain',
          payload: { toolCallId: authoritativeAskId, error: 'ignored_for_explicit_ask_question' },
        });
      }
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: fallbackRawFailedId,
        commandId: 'live-raw-failed-ans',
        answer: 'Approve',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('live-raw-failed-ans')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);
      expect(send).not.toHaveBeenCalled();

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: authoritativeAskId,
        commandId: 'live-auth-ask-ans',
        answer: 'Proceed',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('live-auth-ask-ans')).toEqual([expect.objectContaining({ status: 'accepted', delivery: ASK_ANSWER_DELIVERY.SENT })]);
      expect(send).toHaveBeenCalledTimes(1);

      // Simulate restart (clear in-memory ledger) and verify persisted history recovery across raw tool.call + separate failed tool.result,
      // explicit authoritative ask.question, and literal prompt text === 'answered'.
      resetAskAnswerLedgerForTests();
      recordSurfacedAskQuestionForTests('deck_transport_brain', 'blocking_newer_card');

      const history = [
        {
          type: 'tool.call',
          payload: {
            tool: 'call_mcp_tool',
            toolCallId: fallbackOpenId,
            input: {
              ServerName: 'imcodes-memory',
              ToolName: 'ask_user',
              Arguments: { questions: [{ question: 'Approve fallback tool.call?' }] },
            },
          },
        },
        {
          type: 'tool.call',
          payload: {
            tool: 'Run mcp_imcodes-memory_ask_user',
            toolCallId: fallbackFailedId,
            _toolFailed: true,
            input: { questions: [{ question: 'Failed ask?' }] },
          },
        },
        {
          type: 'tool.call',
          payload: {
            tool: 'Run mcp_imcodes-memory_ask_user',
            toolCallId: fallbackRawFailedId,
            input: { questions: [{ question: 'Raw failed fallback?' }] },
          },
        },
        {
          type: 'tool.result',
          payload: { toolCallId: fallbackRawFailedId, error: 'validation_failed' },
        },
        {
          type: 'ask.question',
          payload: {
            nonBlocking: true,
            toolUseId: authoritativeAskId,
            questions: [{ question: 'Authoritative ask despite tool.result error?' }],
          },
        },
        {
          type: 'tool.result',
          payload: { toolCallId: authoritativeAskId, error: 'ignored_for_explicit_ask_question' },
        },
        {
          type: 'ask.question',
          payload: {
            nonBlocking: true,
            toolUseId: literalAnsweredPromptId,
            questions: [{ question: 'answered' }],
          },
        },
        {
          type: 'tool.call',
          payload: {
            tool: 'Run mcp_imcodes-memory_ask_user',
            toolCallId: fallbackClosedId,
            input: { questions: [{ question: 'Already answered fallback?' }] },
          },
        },
        { type: 'user.message', payload: { askToolUseId: fallbackClosedId, text: 'Yes' } },
        {
          type: 'tool.call',
          payload: {
            tool: 'call_mcp_tool',
            toolCallId: nonAskToolId,
            input: { ServerName: 'imcodes-memory', ToolName: 'search_memory', Arguments: { query: 'x' } },
          },
        },
      ];
      vi.mocked(timelineStore.readByTypesPreferred).mockImplementation(async (name) => (
        name === 'deck_transport_brain' ? history as any : []
      ));
      try {
        for (const [toolUseId, commandId] of [
          [fallbackFailedId, 'fb-failed-ans'],
          [fallbackRawFailedId, 'fb-raw-failed-ans'],
          [fallbackClosedId, 'fb-closed-ans'],
          [nonAskToolId, 'fb-nonask-ans'],
          [fallbackOpenId, 'fb-open-ans'],
          [authoritativeAskId, 'fb-auth-ask-ans'],
          [literalAnsweredPromptId, 'fb-literal-answered-ans'],
        ]) {
          handleWebCommand({
            type: ASK_ANSWER_COMMAND,
            sessionName: 'deck_transport_brain',
            toolUseId,
            commandId,
            answer: 'Approve',
          }, serverLink as any);
          await flushAsync();
        }
        expect(ackCalls('fb-failed-ans')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);
        expect(ackCalls('fb-raw-failed-ans')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);
        expect(ackCalls('fb-closed-ans')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);
        expect(ackCalls('fb-nonask-ans')).toEqual([expect.objectContaining({ status: 'error', error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH })]);
        expect(ackCalls('fb-open-ans')).toEqual([expect.objectContaining({ status: 'accepted', delivery: ASK_ANSWER_DELIVERY.SENT })]);
        expect(ackCalls('fb-auth-ask-ans')).toEqual([expect.objectContaining({ status: 'accepted', delivery: ASK_ANSWER_DELIVERY.SENT })]);
        expect(ackCalls('fb-literal-answered-ans')).toEqual([expect.objectContaining({ status: 'accepted', delivery: ASK_ANSWER_DELIVERY.SENT })]);
        expect(send).toHaveBeenCalledTimes(4);
        expect(send.mock.calls[1]).toEqual(['Approve', 'fb-open-ans', undefined, undefined,
          expect.objectContaining({
            deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
            timelineCommitted: true,
            providerText: expect.stringContaining('Approve fallback tool.call?'),
          })]);
        expect(send.mock.calls[3]).toEqual(['Approve', 'fb-literal-answered-ans', undefined, undefined,
          expect.objectContaining({
            deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
            timelineCommitted: true,
            providerText: expect.stringContaining('answered'),
          })]);
        expect(userMessageEmits().map(call => call[2].askToolUseId)).toEqual([
          authoritativeAskId,
          fallbackOpenId,
          authoritativeAskId,
          literalAnsweredPromptId,
        ]);
      } finally {
        vi.mocked(timelineStore.readByTypesPreferred).mockImplementation(async () => []);
      }
    });

    it('fails closed and releases claim when cold-start/no-runtime async delivery fails, then supports retry and queued delivery with preserved metadata', async () => {
      const { clearAllResend, enqueueResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
      clearAllResend();
      const baseRecord = { name: 'deck_transport_brain', agentType: 'agy-sdk', runtimeType: 'transport', sessionInstanceId: 'inst-1', createdAt: 100 };
      const qId = 'call_cold_start_retry';
      recordSurfacedAskQuestionForTests('deck_transport_brain', qId, 'Confirm cold-start action?');
      getSessionMock.mockReturnValue(baseRecord);
      getTransportRuntimeMock.mockReturnValue(undefined);

      try {
        // 1. Exhaust resend queue with non-evictable entries so handleSend rejects (!enqueueResult.accepted)
        for (let i = 0; i < 10; i++) {
          expect(enqueueResend('deck_transport_brain', {
            text: `held-${i}`,
            commandId: `held-${i}`,
            nonEvictable: true,
            queuedAt: Date.now(),
          }).accepted).toBe(true);
        }

        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          toolUseId: qId,
          commandId: 'cold-fail-1',
          answer: 'Proceed',
        }, serverLink as any);
        await flushAsync();

        expect(ackCalls('cold-fail-1')).toEqual([expect.objectContaining({
          status: 'error',
          error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
        })]);
        expect(getResendEntries('deck_transport_brain')).toHaveLength(10);
        expect(userMessageEmits()).toHaveLength(0);

        // 2. Claim was released on failure: clearing capacity & retrying with a new commandId while runtime is absent queues as QUEUED (not SENT)
        clearAllResend();
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          toolUseId: qId,
          commandId: 'cold-retry-queued',
          answer: 'Proceed',
        }, serverLink as any);
        await flushAsync();

        expect(ackCalls('cold-retry-queued')).toEqual([expect.objectContaining({
          status: 'accepted',
          delivery: ASK_ANSWER_DELIVERY.QUEUED,
        })]);
        expect(getResendEntries('deck_transport_brain')).toEqual([
          expect.objectContaining({
            text: 'Proceed',
            providerText: expect.stringContaining('Confirm cold-start action?'),
            askToolUseId: qId,
            askAnswerCommandId: 'cold-retry-queued',
            deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
          }),
        ]);
        // Must not emit fake user.message while merely queued in resend queue
        expect(userMessageEmits()).toHaveLength(0);
      } finally {
        clearAllResend();
      }
    });

    it('resolves a paused question in place, records the answer in the timeline and acks the delivery', async () => {
      const answerPendingQuestion = vi.fn(() => true);
      getProviderMock.mockReturnValue({ id: 'mock-provider', answerPendingQuestion });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Option A',
        commandId: 'ans-1',
        toolUseId: 'toolu_1',
      }, serverLink as any);
      await flushAsync();

      expect(answerPendingQuestion).toHaveBeenCalledWith('deck_transport_brain', 'Option A');
      // Timeline: exactly one user.message, naming the question it settled.
      expect(userMessageEmits()).toHaveLength(1);
      expect(userMessageEmits()[0]?.[2]).toMatchObject({
        text: 'Option A',
        askToolUseId: 'toolu_1',
        askAnswerCommandId: 'ans-1',
      });
      expect(ackCalls('ans-1')).toEqual([expect.objectContaining({
        status: 'accepted',
        delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
        session: 'deck_transport_brain',
      })]);
    });

    it('delivers an answer to a question that already timed out as a new turn, once', async () => {
      const send = vi.fn(() => 'sent');
      getProviderMock.mockReturnValue({ id: 'mock-provider', answerPendingQuestion: vi.fn(() => false) });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send, cancel: vi.fn(async () => {}) });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'Late pick', commandId: 'ans-late', toolUseId: 'toolu_late',
      }, serverLink as any);
      await flushAsync();

      expect(send).toHaveBeenCalledTimes(1);
      expect(userMessageEmits()).toHaveLength(1);
      expect(ackCalls('ans-late')).toEqual([expect.objectContaining({ status: 'accepted', delivery: ASK_ANSWER_DELIVERY.SENT })]);
    });

    it('acks a queued front-of-queue answer as queued (the drain writes its timeline row)', async () => {
      const send = vi.fn(() => 'queued');
      const cancel = vi.fn(async () => {});
      getProviderMock.mockReturnValue({ id: 'mock-provider' });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send, cancel });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'B', commandId: 'ans-q', toolUseId: 'toolu_q', eventId: 'evt-q',
      }, serverLink as any);
      await flushAsync();

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(userMessageEmits()).toHaveLength(0);
      expect(ackCalls('ans-q')).toEqual([
        expect.objectContaining({
          status: 'accepted',
          delivery: ASK_ANSWER_DELIVERY.QUEUED,
          askToolUseId: 'toolu_q',
          askQuestionEventId: 'evt-q',
        }),
      ]);
    });

    it('forwards askQuestionEventId on command.ack and user.message when toolUseId is empty', async () => {
      const send = vi.fn(() => 'sent');
      getProviderMock.mockReturnValue({ id: 'mock-provider' });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send, cancel: vi.fn(async () => {}) });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'Confirm', commandId: 'ans-evt-only', toolUseId: '', eventId: 'evt-empty-tool',
      }, serverLink as any);
      await flushAsync();

      expect(ackCalls('ans-evt-only')).toEqual([
        expect.objectContaining({
          status: 'accepted',
          delivery: ASK_ANSWER_DELIVERY.SENT,
          askQuestionEventId: 'evt-empty-tool',
        }),
      ]);
      expect(userMessageEmits()).toHaveLength(1);
      expect(userMessageEmits()[0]?.[2]).toEqual(
        expect.objectContaining({
          text: 'Confirm',
          askQuestionEventId: 'evt-empty-tool',
        }),
      );
    });

    it('re-emits the SAME ack for a bridge redispatch instead of delivering the answer twice', async () => {
      const answerPendingQuestion = vi.fn(() => true);
      getProviderMock.mockReturnValue({ id: 'mock-provider', answerPendingQuestion });
      const cmd = {
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'Option A', commandId: 'ans-dup', toolUseId: 'toolu_dup',
      };

      handleWebCommand(cmd as any, serverLink as any);
      await flushAsync();
      handleWebCommand({ ...cmd, __bridgeRetry: true } as any, serverLink as any);
      await flushAsync();

      expect(answerPendingQuestion).toHaveBeenCalledTimes(1);
      expect(userMessageEmits()).toHaveLength(1);
      const acks = ackCalls('ans-dup');
      expect(acks).toHaveLength(2);
      expect(acks.every((ack) => ack.status === 'accepted' && ack.delivery === ASK_ANSWER_DELIVERY.IN_PLACE)).toBe(true);
    });

    it('refuses a second device answering the same question and never steers the model twice', async () => {
      const answerPendingQuestion = vi.fn(() => true);
      getProviderMock.mockReturnValue({ id: 'mock-provider', answerPendingQuestion });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'Phone pick', commandId: 'ans-phone', toolUseId: 'toolu_same',
      }, serverLink as any);
      await flushAsync();
      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'Desktop pick', commandId: 'ans-desktop', toolUseId: 'toolu_same',
      }, serverLink as any);
      await flushAsync();

      expect(answerPendingQuestion).toHaveBeenCalledTimes(1);
      expect(userMessageEmits()).toHaveLength(1);
      expect(ackCalls('ans-desktop')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
      })]);
    });

    it('turns a delivery exception into an error ack (no silent loss) and lets the same question be answered again', async () => {
      const send = vi.fn(() => { throw new Error('transport message authority rejected before dispatch'); });
      getProviderMock.mockReturnValue({ id: 'mock-provider' });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send, cancel: vi.fn(async () => {}) });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'X', commandId: 'ans-fail', toolUseId: 'toolu_retry',
      }, serverLink as any);
      await flushAsync();

      expect(userMessageEmits()).toHaveLength(0);
      expect(ackCalls('ans-fail')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
      })]);

      // The failed attempt must not burn the question: a retry can still land.
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send: vi.fn(() => 'sent'), cancel: vi.fn(async () => {}) });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'X', commandId: 'ans-retry', toolUseId: 'toolu_retry',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-retry')).toEqual([expect.objectContaining({ status: 'accepted' })]);
    });

    it('acks a vanished session as an error instead of typing into a missing terminal', async () => {
      getSessionMock.mockReturnValue(undefined);

      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_gone_brain', answer: 'Y', commandId: 'ans-gone',
      }, serverLink as any);
      await flushAsync();

      expect(ackCalls('ans-gone')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
      })]);
    });

    it('acks an empty answer as an error', async () => {
      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: '   ', commandId: 'ans-empty',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-empty')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.EMPTY_ANSWER,
      })]);
    });

    it('dispatches ask.cancel with latestQuestion binding (including eventId-only) and serializes cancel vs answer claims', async () => {
      const cancelPendingAskQuestion = vi.fn(async (target: { onClaimed?: (k: string) => void }) => {
        target.onClaimed?.('toolu_cancel_1');
        return ASK_CANCEL_OUTCOMES.CANCELLED;
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: vi.fn(() => 'sent'),
        cancel: vi.fn(async () => {}),
        cancelPendingAskQuestion,
      });

      // Surface ask.question with BOTH toolUseId and eventId -> ledger binds both.
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_cancel_1',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'toolu_cancel_1',
            questions: [{ question: 'Proceed?' }],
          },
        });
      }

      // eventId-only ask.cancel receives the full { key, toolUseId, eventId } binding.
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        eventId: 'evt_cancel_1',
        commandId: 'cmd-cancel-1',
      }, serverLink as any);
      await flushAsync();

      expect(cancelPendingAskQuestion).toHaveBeenCalledWith(expect.objectContaining({
        eventId: 'evt_cancel_1',
        latestQuestion: {
          key: 'toolu_cancel_1',
          toolUseId: 'toolu_cancel_1',
          eventId: 'evt_cancel_1',
        },
      }));
      expect(ackCalls('cmd-cancel-1')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
        askQuestionEventId: 'evt_cancel_1',
      })]);

      // After ask.cancel claimed toolu_cancel_1, a late ask.answer for the same question fails with QUESTION_MISMATCH.
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_cancel_1',
        eventId: 'evt_cancel_1',
        answer: 'Late answer',
        commandId: 'cmd-ans-after-cancel',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-ans-after-cancel')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
      })]);

      // Process/missing session returns safe no_pending without crashing.
      getTransportRuntimeMock.mockReturnValue(undefined);
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_tmux_shell',
        toolUseId: 'toolu_tmux',
        commandId: 'cmd-cancel-tmux',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-cancel-tmux')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);
    });

    it('shares canonical ownership when eventId-only ask.answer claims first and toolUseId ask.cancel arrives second', async () => {
      const answerPendingQuestion = vi.fn(() => true);
      getProviderMock.mockReturnValue({ id: 'mock-provider', answerPendingQuestion });
      const cancelPendingAskQuestion = vi.fn(async () => ASK_CANCEL_OUTCOMES.CANCELLED);
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: vi.fn(() => 'sent'),
        cancel: vi.fn(async () => {}),
        cancelPendingAskQuestion,
      });

      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_alias_1',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'toolu_alias_1',
            questions: [{ question: 'Alias race?' }],
          },
        });
      }

      // 1. Answer arrives first by eventId only.
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        eventId: 'evt_alias_1',
        answer: 'Chosen',
        commandId: 'cmd-ans-evt-first',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-ans-evt-first')).toEqual([expect.objectContaining({ status: 'accepted' })]);

      // 2. Cancel arrives second by toolUseId for the same question -> MUST NOT cancel!
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_alias_1',
        commandId: 'cmd-cancel-tid-second',
      }, serverLink as any);
      await flushAsync();
      expect(cancelPendingAskQuestion).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-tid-second')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);
    });

    it('emits unconfirmed error ack (never CANCELLED) when ask.cancel stop confirmation rejects or times out', async () => {
      const cancelPendingAskQuestion = vi.fn(async (target: { onClaimed?: (k: string) => void }) => {
        target.onClaimed?.('toolu_timeout_1');
        throw new Error('Provider stop timed out; queued work retained');
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: vi.fn(() => 'sent'),
        cancel: vi.fn(async () => {}),
        cancelPendingAskQuestion,
      });

      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_timeout_1',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'toolu_timeout_1',
            questions: [{ question: 'Timeout?' }],
          },
        });
      }

      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_timeout_1',
        eventId: 'evt_timeout_1',
        commandId: 'cmd-cancel-timeout',
      }, serverLink as any);
      await flushAsync();

      expect(ackCalls('cmd-cancel-timeout')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED,
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.FAILED,
        askToolUseId: 'toolu_timeout_1',
        askQuestionEventId: 'evt_timeout_1',
      })]);
    });

    it('updates latestQuestion binding for nonBlocking ask.question and tool_call fallback so ask.cancel cancels the newest card instead of stale prior card', async () => {
      const cancelPendingAskQuestion = vi.fn(async (target: { onClaimed?: (k: string) => void }) => {
        target.onClaimed?.('toolu_nb_2');
        return ASK_CANCEL_OUTCOMES.CANCELLED;
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: vi.fn(() => 'sent'),
        cancel: vi.fn(async () => {}),
        cancelPendingAskQuestion,
      });

      // Emit an older blocking question first.
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_old_blocking',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'toolu_old_blocking',
            questions: [{ question: 'Old blocking?' }],
          },
        });
      }

      // Now emit a newer nonBlocking ask.question (e.g. agy-sdk / mcpAskUser).
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_nb_2',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'toolu_nb_2',
            nonBlocking: true,
            mcpAskUser: true,
            questions: [{ question: 'New non-blocking?' }],
          },
        });
      }

      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_nb_2',
        eventId: 'evt_nb_2',
        commandId: 'cmd-cancel-nb-2',
      }, serverLink as any);
      await flushAsync();

      expect(cancelPendingAskQuestion).toHaveBeenCalledWith(expect.objectContaining({
        toolUseId: 'toolu_nb_2',
        eventId: 'evt_nb_2',
        latestQuestion: { key: 'toolu_nb_2', toolUseId: 'toolu_nb_2', eventId: 'evt_nb_2' },
      }));
      expect(ackCalls('cmd-cancel-nb-2')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      })]);

      // Emit a wrapped call_mcp_tool(ask_user) fallback event and confirm latestQuestion updates to it too.
      cancelPendingAskQuestion.mockClear();
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_fb_3',
          type: 'tool.call',
          sessionId: 'deck_transport_brain',
          payload: {
            toolCallId: 'toolu_fb_3',
            tool: 'call_mcp_tool',
            input: {
              ServerName: 'imcodes-memory',
              ToolName: 'ask_user',
              Arguments: { questions: [{ question: 'Fallback ask?' }] },
            },
          },
        });
      }

      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_fb_3',
        eventId: 'evt_fb_3',
        commandId: 'cmd-cancel-fb-3',
      }, serverLink as any);
      await flushAsync();

      expect(cancelPendingAskQuestion).toHaveBeenCalledWith(expect.objectContaining({
        toolUseId: 'toolu_fb_3',
        eventId: 'evt_fb_3',
        latestQuestion: { key: 'toolu_fb_3', toolUseId: 'toolu_fb_3', eventId: 'evt_fb_3' },
      }));
      expect(ackCalls('cmd-cancel-fb-3')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      })]);
    });

    it('preserves live q2/e2 latestQuestion binding when recovering older persisted q1 for ask.answer', async () => {
      const sendSpy = vi.fn(() => 'sent');
      const cancelPendingAskQuestion = vi.fn(async () => ASK_CANCEL_OUTCOMES.CANCELLED);
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: sendSpy,
        cancel: vi.fn(async () => {}),
        cancelPendingAskQuestion,
      });

      // Live newer question q2/e2 is surfaced first.
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'e2_live',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'q2_live',
            nonBlocking: true,
            questions: [{ question: 'Current Q2?' }],
          },
        });
      }

      // Persisted history contains older async q1 that the user answers after restart.
      vi.mocked(timelineStore.readByTypesPreferred).mockResolvedValueOnce([
        {
          eventId: 'e1_old',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'q1_old',
            nonBlocking: true,
            questions: [{ question: 'Older Q1?' }],
          },
        } as any,
      ]);

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q1_old',
        eventId: 'e1_old',
        answer: 'old answer',
        commandId: 'cmd-answer-old-q1',
      }, serverLink as any);
      await flushAsync();
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // Now cancel live q2/e2 -> latestQuestion MUST still be q2_live/e2_live, NOT clobbered to q1_old!
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q2_live',
        eventId: 'e2_live',
        commandId: 'cmd-cancel-live-q2',
      }, serverLink as any);
      await flushAsync();
      expect(cancelPendingAskQuestion).toHaveBeenCalledWith(expect.objectContaining({
        toolUseId: 'q2_live',
        eventId: 'e2_live',
        latestQuestion: { key: 'q2_live', toolUseId: 'q2_live', eventId: 'e2_live' },
      }));
      expect(ackCalls('cmd-cancel-live-q2')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      })]);
    });

    it('blocks cancelled codex-async, post-recovery async, and no-commandId answers once ask.cancel wins', async () => {
      const sendSpy = vi.fn(() => 'sent');
      const cancelPendingAskQuestion = vi.fn(async (target: { onClaimed?: (k: string) => void; toolUseId?: string }) => {
        target.onClaimed?.(target.toolUseId ?? 'unknown');
        return ASK_CANCEL_OUTCOMES.CANCELLED;
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: sendSpy,
        cancel: vi.fn(async () => {}),
        cancelPendingAskQuestion,
      });

      // 1. Codex async question cancelled first -> subsequent ask.answer fails QUESTION_MISMATCH and never calls send.
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
      });
      const codexTid = 'codex-async-question:item_1';
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_codex_1',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: codexTid,
            nonBlocking: true,
            questions: [{ question: 'Codex async?' }],
          },
        });
      }
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: codexTid,
        eventId: 'evt_codex_1',
        commandId: 'cmd-cancel-codex-1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-cancel-codex-1')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      })]);

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: codexTid,
        eventId: 'evt_codex_1',
        answer: 'late codex answer',
        commandId: 'cmd-answer-codex-1',
      }, serverLink as any);
      await flushAsync();
      expect(sendSpy).not.toHaveBeenCalled();
      expect(ackCalls('cmd-answer-codex-1')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
      })]);

      // 2. Non-Codex async question cancelled WHILE recoverPersistedAsyncQuestion is awaiting history -> answer rejected!
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        agentType: 'agy-sdk',
        runtimeType: 'transport',
      });
      let resolveHistory!: (rows: any[]) => void;
      vi.mocked(timelineStore.readByTypesPreferred).mockImplementationOnce(() => new Promise((resolve) => {
        resolveHistory = resolve;
      }));
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q_race_1',
        eventId: 'e_race_1',
        answer: 'racing answer',
        commandId: 'cmd-answer-race-1',
      }, serverLink as any);
      await flushAsync();

      // Cancel wins before history read resolves.
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q_race_1',
        eventId: 'e_race_1',
        commandId: 'cmd-cancel-race-1',
      }, serverLink as any);
      await flushAsync();

      resolveHistory([{
        eventId: 'e_race_1',
        type: 'ask.question',
        sessionId: 'deck_transport_brain',
        payload: {
          toolUseId: 'q_race_1',
          nonBlocking: true,
          questions: [{ question: 'Race?' }],
        },
      }]);
      await flushAsync();
      expect(sendSpy).not.toHaveBeenCalled();
      expect(ackCalls('cmd-answer-race-1')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
      })]);

      // 3. No-commandId legacy answer after cancellation is also blocked without sending.
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q_race_1',
        eventId: 'e_race_1',
        answer: 'legacy no-commandId answer',
      }, serverLink as any);
      await flushAsync();
      expect(sendSpy).not.toHaveBeenCalled();

      // 4. Delayed-stop race: cancel claims before async stop resolves; concurrent answer fails and duplicate cancel returns no_pending.
      let resolveStop!: (outcome: string) => void;
      let cancelInFlight = false;
      const delayedStopCancel = vi.fn(async (target: { onClaimed?: (k: string) => void; toolUseId?: string }) => {
        if (cancelInFlight) return ASK_CANCEL_OUTCOMES.NO_PENDING;
        cancelInFlight = true;
        target.onClaimed?.(target.toolUseId ?? 'unknown');
        try {
          return await new Promise<string>((resolve) => {
            resolveStop = resolve;
          });
        } finally {
          cancelInFlight = false;
        }
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: sendSpy,
        cancel: vi.fn(async () => {}),
        cancelPendingAskQuestion: delayedStopCancel,
      });
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'e_delay_1',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'q_delay_1',
            nonBlocking: true,
            questions: [{ question: 'Delayed stop?' }],
          },
        });
      }
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q_delay_1',
        eventId: 'e_delay_1',
        commandId: 'cmd-cancel-delay-1',
      }, serverLink as any);
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q_delay_1',
        eventId: 'e_delay_1',
        commandId: 'cmd-cancel-delay-dup',
      }, serverLink as any);
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q_delay_1',
        eventId: 'e_delay_1',
        answer: 'answer during delayed stop',
        commandId: 'cmd-answer-during-stop',
      }, serverLink as any);
      await flushAsync();
      expect(sendSpy).not.toHaveBeenCalled();
      expect(ackCalls('cmd-answer-during-stop')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
      })]);
      expect(ackCalls('cmd-cancel-delay-dup')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);
      resolveStop(ASK_CANCEL_OUTCOMES.CANCELLED);
      await flushAsync();
      expect(ackCalls('cmd-cancel-delay-1')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      })]);

      // 5. Answer-first race: once ask.answer claims an async question, ask.cancel returns no_pending without calling runtime cancel.
      const answerFirstCancelSpy = vi.fn(async () => ASK_CANCEL_OUTCOMES.CANCELLED);
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: sendSpy,
        cancel: vi.fn(async () => {}),
        cancelPendingAskQuestion: answerFirstCancelSpy,
      });
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'e_ans_first',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'q_ans_first',
            nonBlocking: true,
            questions: [{ question: 'Answer first?' }],
          },
        });
      }
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q_ans_first',
        eventId: 'e_ans_first',
        answer: 'normal async answer',
        commandId: 'cmd-answer-first-1',
      }, serverLink as any);
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'q_ans_first',
        eventId: 'e_ans_first',
        commandId: 'cmd-cancel-after-answer',
      }, serverLink as any);
      await flushAsync();
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(answerFirstCancelSpy).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-after-answer')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);
    });

    it('cancels idle settled async questions and live process questions directly with stop/Escape only (no extra user message)', async () => {
      const { sendKey, sendKeys } = await import('../../src/agent/tmux.js');
      vi.mocked(sendKey).mockClear();
      vi.mocked(sendKeys).mockClear();
      const sendSpy = vi.fn(() => 'sent');
      const cancelPendingAskQuestion = vi.fn(async () => ASK_CANCEL_OUTCOMES.NO_PENDING);
      const isIdleForAskCancel = vi.fn(() => true);
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send: sendSpy,
        cancel: vi.fn(async () => {}),
        cancelPendingAskQuestion,
        isIdleForAskCancel,
      });

      // 1. Idle settled async question: cancel marks ledger cancelled and acks CANCELLED without sending any text message.
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_idle_async_1',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'toolu_idle_async_1',
            nonBlocking: true,
            questions: [{ question: 'Idle async?' }],
          },
        });
      }
      const userEventsBefore = emitMock.mock.calls.filter((call) => call[1] === 'user.message').length;
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_idle_async_1',
        eventId: 'evt_idle_async_1',
        commandId: 'cmd-cancel-idle-1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-cancel-idle-1')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      })]);
      expect(sendSpy).not.toHaveBeenCalled();
      expect(emitMock.mock.calls.filter((call) => call[1] === 'user.message').length).toBe(userEventsBefore);

      // Duplicate cancel on the same already-cancelled question is idempotent NO_PENDING and skips runtime.
      cancelPendingAskQuestion.mockClear();
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_idle_async_1',
        eventId: 'evt_idle_async_1',
        commandId: 'cmd-cancel-idle-dup',
      }, serverLink as any);
      await flushAsync();
      expect(cancelPendingAskQuestion).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-idle-dup')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);

      // Busy runtime must NOT cancel a settled async question or stop a newer turn.
      isIdleForAskCancel.mockReturnValue(false);
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_busy_async_2',
          type: 'ask.question',
          sessionId: 'deck_transport_brain',
          payload: {
            toolUseId: 'toolu_busy_async_2',
            nonBlocking: true,
            questions: [{ question: 'Busy async?' }],
          },
        });
      }
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_transport_brain',
        toolUseId: 'toolu_busy_async_2',
        eventId: 'evt_busy_async_2',
        commandId: 'cmd-cancel-busy-2',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('cmd-cancel-busy-2')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);
      expect(sendSpy).not.toHaveBeenCalled();

      // 2. Process/tmux session: Escape only, no sendKeys text, no user.message, mismatch/dup guarded.
      getTransportRuntimeMock.mockReturnValue(undefined);
      getSessionMock.mockReturnValue({
        name: 'deck_proc_cancel',
        agentType: 'claude-code',
        runtimeType: 'process',
      });
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_proc_1',
          type: 'ask.question',
          sessionId: 'deck_proc_cancel',
          payload: {
            toolUseId: 'toolu_proc_1',
            questions: [{ question: 'Process Q?' }],
          },
        });
      }
      // Stale/mismatched id -> MISMATCH without Escape.
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_stale',
        eventId: 'evt_proc_stale',
        commandId: 'cmd-cancel-proc-stale',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-proc-stale')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.MISMATCH,
      })]);

      // Matching live process question -> Escape only, zero sendKeys text, ack CANCELLED.
      const procUserEventsBefore = emitMock.mock.calls.filter((call) => call[1] === 'user.message').length;
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_1',
        eventId: 'evt_proc_1',
        commandId: 'cmd-cancel-proc-ok',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).toHaveBeenCalledExactlyOnceWith('deck_proc_cancel', 'Escape');
      expect(sendKeys).not.toHaveBeenCalled();
      expect(emitMock.mock.calls.filter((call) => call[1] === 'user.message').length).toBe(procUserEventsBefore);
      expect(ackCalls('cmd-cancel-proc-ok')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      })]);

      // Duplicate process cancel -> NO_PENDING without second Escape.
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_1',
        eventId: 'evt_proc_1',
        commandId: 'cmd-cancel-proc-dup',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).toHaveBeenCalledTimes(1);
      expect(ackCalls('cmd-cancel-proc-dup')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);

      // 3. Stale process counterexamples: zero Escape, zero sendKeys text, NO_PENDING.
      vi.mocked(sendKey).mockClear();
      vi.mocked(sendKeys).mockClear();
      getSessionMock.mockReturnValue({
        name: 'deck_proc_cancel',
        agentType: 'claude-code',
        runtimeType: 'process',
        sessionInstanceId: 'inst-1',
        runtimeEpoch: 'epoch-1',
        paneId: '%1',
      });

      // 3a. Live question superseded by idle -> new user.message -> running.
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_proc_superseded',
          type: 'ask.question',
          sessionId: 'deck_proc_cancel',
          payload: { toolUseId: 'toolu_proc_superseded', questions: [{ question: 'Old Q?' }] },
        });
        listener({ eventId: 'evt_proc_idle_1', type: 'session.state', sessionId: 'deck_proc_cancel', payload: { state: 'idle' } });
        listener({ eventId: 'evt_proc_u_new', type: 'user.message', sessionId: 'deck_proc_cancel', payload: { text: 'New task' } });
        listener({ eventId: 'evt_proc_run_1', type: 'session.state', sessionId: 'deck_proc_cancel', payload: { state: 'running' } });
      }
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_superseded',
        eventId: 'evt_proc_superseded',
        commandId: 'cmd-cancel-proc-superseded',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-proc-superseded')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);

      // 3b. Historical replay (suppressPush: true) must NOT authorize Escape.
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_proc_hist',
          type: 'ask.question',
          sessionId: 'deck_proc_cancel',
          payload: { toolUseId: 'toolu_proc_hist', suppressPush: true, questions: [{ question: 'Replayed Q?' }] },
        });
      }
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_hist',
        eventId: 'evt_proc_hist',
        commandId: 'cmd-cancel-proc-hist',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-proc-hist')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);

      // 3c. Async/nonBlocking question on process session must NOT authorize Escape.
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_proc_async',
          type: 'ask.question',
          sessionId: 'deck_proc_cancel',
          payload: { toolUseId: 'toolu_proc_async', nonBlocking: true, questions: [{ question: 'Async Q?' }] },
        });
      }
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_async',
        eventId: 'evt_proc_async',
        commandId: 'cmd-cancel-proc-async',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-proc-async')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);

      // 3d. Terminal recreated / runtimeEpoch replaced must NOT authorize Escape.
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_proc_epoch',
          type: 'ask.question',
          sessionId: 'deck_proc_cancel',
          payload: { toolUseId: 'toolu_proc_epoch', questions: [{ question: 'Epoch 1 Q?' }] },
        });
      }
      getSessionMock.mockReturnValue({
        name: 'deck_proc_cancel',
        agentType: 'claude-code',
        runtimeType: 'process',
        sessionInstanceId: 'inst-1',
        runtimeEpoch: 'epoch-2',
        paneId: '%1',
      });
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_epoch',
        eventId: 'evt_proc_epoch',
        commandId: 'cmd-cancel-proc-epoch',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-proc-epoch')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);

      // 3e. Positive control: live process question reporting idle (without new user.message) stays cancellable via Escape.
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_proc_live_idle',
          type: 'ask.question',
          sessionId: 'deck_proc_cancel',
          payload: { toolUseId: 'toolu_proc_live_idle', questions: [{ question: 'Still waiting?' }] },
        });
        listener({ eventId: 'evt_proc_wait_idle', type: 'session.state', sessionId: 'deck_proc_cancel', payload: { state: 'idle' } });
      }
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_live_idle',
        eventId: 'evt_proc_live_idle',
        commandId: 'cmd-cancel-proc-live-idle',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).toHaveBeenCalledExactlyOnceWith('deck_proc_cancel', 'Escape');
      expect(sendKeys).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-proc-live-idle')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      })]);

      // 3f. Rejected ask.answer BEFORE first Escape (EAGAIN): claim releases and question stays cancellable once.
      vi.mocked(sendKey).mockClear();
      vi.mocked(sendKeys).mockClear();
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_proc_eagain',
          type: 'ask.question',
          sessionId: 'deck_proc_cancel',
          payload: { toolUseId: 'toolu_proc_eagain', questions: [{ question: 'Retry cancel after EAGAIN?' }] },
        });
      }
      vi.mocked(sendKey).mockRejectedValueOnce(new Error('EAGAIN'));
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_eagain',
        eventId: 'evt_proc_eagain',
        answer: 'Option A',
        commandId: 'cmd-ans-proc-eagain',
      }, serverLink as any);
      await flushAsync();
      expect(sendKeys).not.toHaveBeenCalled();
      expect(ackCalls('cmd-ans-proc-eagain')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
      })]);

      // Same session, same turn, same question -> ask.cancel MUST still succeed and send Escape once.
      vi.mocked(sendKey).mockClear();
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_eagain',
        eventId: 'evt_proc_eagain',
        commandId: 'cmd-cancel-proc-after-eagain',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).toHaveBeenCalledExactlyOnceWith('deck_proc_cancel', 'Escape');
      expect(sendKeys).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-proc-after-eagain')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      })]);

      // 3g. ask.answer AFTER Escape succeeded but sendKeys failed: must NOT send a duplicate Escape on subsequent ask.cancel.
      vi.mocked(sendKey).mockClear();
      vi.mocked(sendKeys).mockClear();
      for (const listener of timelineEmitterListeners) {
        listener({
          eventId: 'evt_proc_post_esc_fail',
          type: 'ask.question',
          sessionId: 'deck_proc_cancel',
          payload: { toolUseId: 'toolu_proc_post_esc_fail', questions: [{ question: 'Post-Escape sendKeys fail?' }] },
        });
      }
      vi.mocked(sendKeys).mockRejectedValueOnce(new Error('pane exited'));
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_post_esc_fail',
        eventId: 'evt_proc_post_esc_fail',
        answer: 'Option B',
        commandId: 'cmd-ans-proc-post-esc-fail',
      }, serverLink as any);
      await vi.waitFor(() => expect(ackCalls('cmd-ans-proc-post-esc-fail')).toHaveLength(1), { timeout: 2000 });
      expect(sendKey).toHaveBeenCalledExactlyOnceWith('deck_proc_cancel', 'Escape');
      expect(ackCalls('cmd-ans-proc-post-esc-fail')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
      })]);

      vi.mocked(sendKey).mockClear();
      handleWebCommand({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_proc_cancel',
        toolUseId: 'toolu_proc_post_esc_fail',
        eventId: 'evt_proc_post_esc_fail',
        commandId: 'cmd-cancel-proc-after-post-esc-fail',
      }, serverLink as any);
      await flushAsync();
      expect(sendKey).not.toHaveBeenCalled();
      expect(ackCalls('cmd-cancel-proc-after-post-esc-fail')).toEqual([expect.objectContaining({
        status: 'accepted',
        [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.NO_PENDING,
      })]);
    });

    it('keeps the legacy fire-and-forget behaviour (no ack) for a browser that sends no commandId', async () => {
      const answerPendingQuestion = vi.fn(() => true);
      getProviderMock.mockReturnValue({ id: 'mock-provider', answerPendingQuestion });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'Option A',
      }, serverLink as any);
      await flushAsync();

      expect(answerPendingQuestion).toHaveBeenCalledTimes(1);
      expect(userMessageEmits()).toHaveLength(1);
      expect(userMessageEmits()[0]?.[2]).not.toHaveProperty('askToolUseId');
      expect(serverLink.send.mock.calls.filter((call) => (call[0] as { type?: string }).type === 'command.ack')).toHaveLength(0);
    });

    it('does not leave an unhandled rejection when a legacy answer cannot be delivered', async () => {
      const send = vi.fn(() => { throw new Error('boom'); });
      getProviderMock.mockReturnValue({ id: 'mock-provider' });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send, cancel: vi.fn(async () => {}) });
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        handleWebCommand({
          type: ASK_ANSWER_COMMAND, sessionName: 'deck_transport_brain', answer: 'Z',
        }, serverLink as any);
        await flushAsync();
        await new Promise((resolve) => setTimeout(resolve, 10));
      } finally {
        process.off('unhandledRejection', unhandled);
      }
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('rejects a stale ask.answer for Q1 when Q2 is waiting (or already surfaced) without resolving Q2 or falling back', async () => {
      const { PendingQuestionRegistry } = await import('../../src/agent/pending-question-registry.js');
      const registry = new PendingQuestionRegistry<{ answer: string }>();
      const q2Promise = registry.wait('deck_transport_brain', {
        timeoutMs: 5_000,
        fallback: { answer: 'timeout' },
        toolUseId: 'toolu_q2',
      });
      const send = vi.fn(() => 'sent');
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send, cancel: vi.fn(async () => {}) });
      getProviderMock.mockReturnValue({
        id: 'mock-provider',
        resolvePendingQuestion: (s: string, a: string, tid?: string) => registry.resolveIfMatches(s, { answer: a }, tid),
      });

      // Stale answer from Q1 arrives while Q2 is active -> must reject with QUESTION_MISMATCH and keep Q2 pending.
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Answer for Q1',
        commandId: 'ans-q1-stale',
        toolUseId: 'toolu_q1',
        requireToolUseId: true,
      }, serverLink as any);
      await flushAsync();

      expect(ackCalls('ans-q1-stale')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
      })]);
      expect(send).not.toHaveBeenCalled();
      expect(registry.has('deck_transport_brain')).toBe(true);

      // Even after Q2 times out / completes, if Q2 was surfaced on the session, Q1 must still fail with QUESTION_MISMATCH.
      registry.release('deck_transport_brain');
      await q2Promise;
      recordSurfacedAskQuestionForTests('deck_transport_brain', 'toolu_q2');

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Answer for Q1 after timeout',
        commandId: 'ans-q1-late',
        toolUseId: 'toolu_q1',
        requireToolUseId: true,
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-q1-late')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
      })]);
      expect(send).not.toHaveBeenCalled();

      // Missing toolUseId with requireToolUseId -> TOOL_USE_ID_REQUIRED
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'No ID',
        commandId: 'ans-no-tid',
        requireToolUseId: true,
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-no-tid')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.TOOL_USE_ID_REQUIRED,
      })]);
    });

    it('preserves sharedActor and turn authority across in_place, front-queue, and fallback ask.answer delivery', async () => {
      const sharedActor = {
        actorUserId: 'shared-user-1',
        effectiveActorRole: 'participant',
        origin: 'shared-tab',
      };

      // 1. in_place binds active turn origin via recordInPlaceAnswerOrigin and stamps user.message
      const recordInPlaceAnswerOrigin = vi.fn();
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        recordInPlaceAnswerOrigin,
        send: vi.fn(),
        cancel: vi.fn(async () => {}),
      });
      getProviderMock.mockReturnValue({
        id: 'mock-provider',
        resolvePendingQuestion: vi.fn(() => 'resolved'),
      });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Yes in place',
        commandId: 'ans-sh-1',
        toolUseId: 'toolu_sh_1',
        sharedActor,
        sharedMachineAuthority: 'trg_share_in_place',
      }, serverLink as any);
      await flushAsync();

      expect(recordInPlaceAnswerOrigin).toHaveBeenCalledWith(expect.objectContaining({
        sharedActor,
        sharedMachineAuthority: 'trg_share_in_place',
      }));
      expect(userMessageEmits()[0]?.[2]).toMatchObject({
        sharedActor,
        askToolUseId: 'toolu_sh_1',
      });

      // 2. front-queue runtime.send receives sharedActor & sharedMachineAuthority metadata
      const send = vi.fn(() => 'queued');
      const cancel = vi.fn(async () => {});
      getProviderMock.mockReturnValue({
        id: 'mock-provider',
        resolvePendingQuestion: vi.fn(() => 'no_pending'),
      });
      getTransportRuntimeMock.mockReturnValue({ providerSessionId: 'route-transport', send, cancel });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Queued answer',
        commandId: 'ans-sh-2',
        toolUseId: 'toolu_sh_2',
        sharedActor,
        sharedMachineAuthority: 'trg_share_queued',
      }, serverLink as any);
      await flushAsync();

      expect(send).toHaveBeenCalledWith(
        'Queued answer',
        undefined,
        undefined,
        undefined,
        expect.objectContaining({
          queuePlacement: 'front',
          sharedActor,
          sharedMachineAuthority: 'trg_share_queued',
        }),
      );
    });

    it('binds ownerMachineAuthority cleanly across transport in_place/front-queue and process ask.answer paths', async () => {
      clearProcessSharedMachineAuthoritiesForTests();

      // 1. Owner transport in_place binds ownerMachineAuthority via recordInPlaceAnswerOrigin
      const recordInPlaceAnswerOrigin = vi.fn();
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        recordInPlaceAnswerOrigin,
        send: vi.fn(),
        cancel: vi.fn(async () => {}),
      });
      getProviderMock.mockReturnValue({
        id: 'mock-provider',
        resolvePendingQuestion: vi.fn(() => 'resolved'),
      });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Owner pick in place',
        commandId: 'ans-own-1',
        toolUseId: 'toolu_own_1',
        ownerMachineAuthority: 'trg_owner_in_place',
      }, serverLink as any);
      await flushAsync();
      expect(recordInPlaceAnswerOrigin).toHaveBeenCalledWith(expect.objectContaining({
        ownerMachineAuthority: 'trg_owner_in_place',
      }));

      // 2. Owner transport front-queue runtime.send receives ownerMachineAuthority metadata
      const send = vi.fn(() => 'queued');
      getProviderMock.mockReturnValue({
        id: 'mock-provider',
        resolvePendingQuestion: vi.fn(() => 'no_pending'),
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send,
        cancel: vi.fn(async () => {}),
      });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Owner pick queued',
        commandId: 'ans-own-2',
        toolUseId: 'toolu_own_2',
        ownerMachineAuthority: 'trg_owner_queued',
      }, serverLink as any);
      await flushAsync();
      expect(send).toHaveBeenCalledWith(
        'Owner pick queued',
        undefined,
        undefined,
        undefined,
        expect.objectContaining({
          queuePlacement: 'front',
          ownerMachineAuthority: 'trg_owner_queued',
        }),
      );

      // 3. Process/tmux ask.answer binds ownerMachineAuthority cleanly for subsequent MCP/HTTP checks
      getSessionMock.mockImplementation((name: string) => (
        name === 'deck_proc_brain'
          ? {
              name: 'deck_proc_brain',
              projectName: 'proc_proj',
              role: 'brain',
              agentType: 'claude-code',
              runtimeType: 'process',
              state: 'idle',
              sessionInstanceId: 'inst-proc-ask',
              runtimeEpoch: 'epoch-proc-ask',
            }
          : {
              name: 'deck_transport_brain',
              projectName: 'transport_proj',
              role: 'brain',
              agentType: 'mock-provider',
              runtimeType: 'transport',
            }
      ));
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_proc_brain',
        answer: 'Process pick',
        commandId: 'ans-proc-own',
        toolUseId: 'toolu_proc_1',
        ownerMachineAuthority: 'trg_owner_proc',
      }, serverLink as any);
      await new Promise((r) => setTimeout(r, 220));
      await flushAsync();

      expect(readProcessSharedMachineAuthority(
        'deck_proc_brain',
        { sessionInstanceId: 'inst-proc-ask', runtimeEpoch: 'epoch-proc-ask' },
      )).toMatchObject({
        required: false,
        authority: 'trg_owner_proc',
      });
      expect(ackCalls('ans-proc-own')).toEqual([expect.objectContaining({
        status: 'accepted',
        delivery: ASK_ANSWER_DELIVERY.TERMINAL,
      })]);
    });

    it('rejects ask.answer with DELIVERY_FAILED when async provider reply fails and never falls back to runtime.send', async () => {
      const send = vi.fn(() => 'sent');
      const resolvePendingQuestionAsync = vi.fn(async () => 'failed' as const);
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-oc-fail',
        send,
        cancel: vi.fn(async () => {}),
      });
      getProviderMock.mockReturnValue({
        id: 'opencode',
        resolvePendingQuestionAsync,
      });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Approve',
        commandId: 'ans-oc-fail-1',
        toolUseId: 'toolu_oc_1',
      }, serverLink as any);
      await flushAsync();

      expect(resolvePendingQuestionAsync).toHaveBeenCalledWith(
        'deck_transport_brain',
        'Approve',
        'toolu_oc_1',
        expect.objectContaining({
          onBeforeSubmit: expect.any(Function),
          onLateSettled: expect.any(Function),
        }),
      );
      expect(send).not.toHaveBeenCalled();
      expect(ackCalls('ans-oc-fail-1')).toEqual([expect.objectContaining({
        commandId: 'ans-oc-fail-1',
        session: 'deck_transport_brain',
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
      })]);
      expect(userMessageEmits()).toEqual([]);
    });

    it('settled commandId replays exact match but rejects changed question, session, actor, or answer with COMMAND_ID_CONFLICT', async () => {
      const answerPendingQuestion = vi.fn(() => true);
      getProviderMock.mockReturnValue({ id: 'mock-provider', answerPendingQuestion });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Option A',
        commandId: 'ans-settled-1',
        toolUseId: 'toolu_s_1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-settled-1')).toHaveLength(1);
      expect(ackCalls('ans-settled-1')[0]).toMatchObject({ status: 'accepted', session: 'deck_transport_brain' });

      // Exact same commandId + session + question + actor + answer replays accepted without re-delivering
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Option A',
        commandId: 'ans-settled-1',
        toolUseId: 'toolu_s_1',
      }, serverLink as any);
      await flushAsync();
      expect(answerPendingQuestion).toHaveBeenCalledTimes(1);
      expect(ackCalls('ans-settled-1')).toHaveLength(2);
      expect(ackCalls('ans-settled-1')[1]).toMatchObject({ status: 'accepted', session: 'deck_transport_brain' });

      // Reuse settled commandId for different question / answer / session / actor -> COMMAND_ID_CONFLICT
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Option B',
        commandId: 'ans-settled-1',
        toolUseId: 'toolu_s_2',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-settled-1')).toHaveLength(3);
      expect(ackCalls('ans-settled-1')[2]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.COMMAND_ID_CONFLICT,
      });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'other_session',
        answer: 'Option A',
        commandId: 'ans-settled-1',
        toolUseId: 'toolu_s_1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-settled-1')[3]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.COMMAND_ID_CONFLICT,
        session: 'other_session',
      });
    });

    it('holds question claim on OpenCode unconfirmed timeout until late rejection and pre-binds participant authority before submit', async () => {
      const callOrder: string[] = [];
      let lateSettledCb: ((outcome: 'resolved' | 'failed') => void) | undefined;
      const rollbackMock = vi.fn();
      const commitMock = vi.fn();
      const beginInPlaceAnswerOrigin = vi.fn(() => {
        callOrder.push('beginInPlaceAnswerOrigin');
        return { commit: commitMock, rollback: rollbackMock };
      });
      const send = vi.fn(() => 'sent');
      const resolvePendingQuestionAsync = vi.fn(async (
        _s: string,
        _a: string,
        _id?: string,
        opts?: { onBeforeSubmit?: () => boolean; onLateSettled?: (outcome: 'resolved' | 'failed') => void },
      ) => {
        expect(opts?.onBeforeSubmit?.()).toBe(true);
        callOrder.push('providerSubmit');
        lateSettledCb = opts?.onLateSettled;
        return 'unconfirmed' as const;
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-oc-unconf',
        beginInPlaceAnswerOrigin,
        send,
        cancel: vi.fn(async () => {}),
      });
      getProviderMock.mockReturnValue({
        id: 'opencode',
        resolvePendingQuestionAsync,
      });

      const sharedActor = {
        actorUserId: 'shared-user-unconf',
        effectiveActorRole: 'participant',
        origin: 'shared-tab',
      };
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Proceed',
        commandId: 'ans-unconf-1',
        toolUseId: 'toolu_unconf_1',
        sharedActor,
        sharedMachineAuthority: 'trg_unconf_1',
      }, serverLink as any);
      await flushAsync();

      expect(callOrder).toEqual(['beginInPlaceAnswerOrigin', 'providerSubmit']);
      expect(commitMock).toHaveBeenCalledTimes(1);
      expect(rollbackMock).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(ackCalls('ans-unconf-1')[0]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED,
      });

      // Retry with a different commandId while unconfirmed -> rejected ALREADY_ANSWERED, never falls back to runtime.send
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Proceed',
        commandId: 'ans-unconf-2',
        toolUseId: 'toolu_unconf_1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-unconf-2')[0]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
      });
      expect(send).not.toHaveBeenCalled();

      // When provider late-rejects explicitly, claim releases so a retry can submit cleanly
      lateSettledCb?.('failed');
      resolvePendingQuestionAsync.mockResolvedValueOnce('resolved' as any);
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Proceed',
        commandId: 'ans-unconf-3',
        toolUseId: 'toolu_unconf_1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-unconf-3')[0]).toMatchObject({
        status: 'accepted',
        delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
      });
    });

    it('upgrades settled DELIVERY_UNCONFIRMED ledger to accepted on late resolved and preserves DELIVERY_UNCONFIRMED on external_terminal', async () => {
      let lateSettledCb: ((outcome: 'resolved' | 'failed' | 'external_terminal', meta?: { retryable?: boolean }) => void) | undefined;
      const beginInPlaceAnswerOrigin = vi.fn(() => ({ commit: vi.fn(), rollback: vi.fn() }));
      const resolvePendingQuestionAsync = vi.fn(async (
        _s: string,
        _a: string,
        _id?: string,
        opts?: {
          onBeforeSubmit?: () => boolean;
          onLateSettled?: (outcome: 'resolved' | 'failed' | 'external_terminal', meta?: { retryable?: boolean }) => void;
        },
      ) => {
        expect(opts?.onBeforeSubmit?.()).toBe(true);
        lateSettledCb = opts?.onLateSettled;
        return 'unconfirmed' as const;
      });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-oc-late-res',
        beginInPlaceAnswerOrigin,
        send: vi.fn(() => 'sent'),
        cancel: vi.fn(async () => {}),
      });
      getProviderMock.mockReturnValue({
        id: 'opencode',
        resolvePendingQuestionAsync,
      });

      const sharedActor = {
        actorUserId: 'shared-user-late-res',
        effectiveActorRole: 'participant',
        origin: 'shared-tab',
      };
      // 1. Timeout -> external SSE terminal ('external_terminal') -> late HTTP resolution ('resolved')
      // updates settled ledger entry to accepted and replays accepted on same commandId with no second RPC
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Deploy',
        commandId: 'ans-late-res-1',
        toolUseId: 'toolu_late_res_1',
        sharedActor,
        sharedMachineAuthority: 'trg_late_res_1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-late-res-1')[0]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED,
      });

      lateSettledCb?.('external_terminal');
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Deploy',
        commandId: 'ans-late-res-1',
        toolUseId: 'toolu_late_res_1',
        sharedActor,
        sharedMachineAuthority: 'trg_late_res_1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-late-res-1')[1]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED,
      });
      expect(resolvePendingQuestionAsync).toHaveBeenCalledTimes(1);

      lateSettledCb?.('resolved');

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Deploy',
        commandId: 'ans-late-res-1',
        toolUseId: 'toolu_late_res_1',
        sharedActor,
        sharedMachineAuthority: 'trg_late_res_1',
      }, serverLink as any);
      await flushAsync();
      expect(resolvePendingQuestionAsync).toHaveBeenCalledTimes(1);
      expect(ackCalls('ans-late-res-1')[2]).toMatchObject({
        status: 'accepted',
        delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
      });

      // 2. External terminal SSE settlement alone preserves DELIVERY_UNCONFIRMED and stops retries without forging accepted
      lateSettledCb = undefined;
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Approve',
        commandId: 'ans-ext-term-1',
        toolUseId: 'toolu_ext_term_1',
        sharedActor,
        sharedMachineAuthority: 'trg_ext_term_1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-ext-term-1')[0]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED,
      });

      lateSettledCb?.('external_terminal');

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Approve',
        commandId: 'ans-ext-term-1',
        toolUseId: 'toolu_ext_term_1',
        sharedActor,
        sharedMachineAuthority: 'trg_ext_term_1',
      }, serverLink as any);
      await flushAsync();
      expect(resolvePendingQuestionAsync).toHaveBeenCalledTimes(2);
      expect(ackCalls('ans-ext-term-1')[1]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED,
      });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Approve',
        commandId: 'ans-ext-term-2',
        toolUseId: 'toolu_ext_term_1',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-ext-term-2')[0]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
      });

      // 3. Late explicit rejection: converges same commandId from DELIVERY_UNCONFIRMED to DELIVERY_FAILED,
      // releases claim only when retryable !== false, and preserves claim when retryable === false
      lateSettledCb = undefined;
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'RetryMe',
        commandId: 'ans-late-rej-retry',
        toolUseId: 'toolu_late_rej_retry',
        sharedActor,
        sharedMachineAuthority: 'trg_late_rej_retry',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-late-rej-retry')[0]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_UNCONFIRMED,
      });
      lateSettledCb?.('failed', { retryable: true });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'RetryMe',
        commandId: 'ans-late-rej-retry',
        toolUseId: 'toolu_late_rej_retry',
        sharedActor,
        sharedMachineAuthority: 'trg_late_rej_retry',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-late-rej-retry')[1]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
      });
      resolvePendingQuestionAsync.mockResolvedValueOnce('resolved' as any);
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'RetryMe',
        commandId: 'ans-late-rej-retry-2',
        toolUseId: 'toolu_late_rej_retry',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-late-rej-retry-2')[0]).toMatchObject({
        status: 'accepted',
        delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
      });

      // Now test non-retryable late rejection (external SSE closed pending question first)
      lateSettledCb = undefined;
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'ClosedExt',
        commandId: 'ans-late-rej-closed',
        toolUseId: 'toolu_late_rej_closed',
        sharedActor,
        sharedMachineAuthority: 'trg_late_rej_closed',
      }, serverLink as any);
      await flushAsync();
      lateSettledCb?.('external_terminal');
      lateSettledCb?.('failed', { retryable: false });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'ClosedExt',
        commandId: 'ans-late-rej-closed',
        toolUseId: 'toolu_late_rej_closed',
        sharedActor,
        sharedMachineAuthority: 'trg_late_rej_closed',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-late-rej-closed')[1]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
      });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'ClosedExt',
        commandId: 'ans-late-rej-closed-2',
        toolUseId: 'toolu_late_rej_closed',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-late-rej-closed-2')[0]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
      });
    });

    it('falls back to queued message on idle runtime when timed-out sync question has no active pending entry, while failing closed if an active entry cannot bind', async () => {
      const registry = new PendingQuestionRegistry<boolean>();
      let hasActiveDispatch = false;
      const beginInPlaceAnswerOrigin = vi.fn(() => (hasActiveDispatch ? { commit: vi.fn(), rollback: vi.fn() } : null));
      const send = vi.fn(() => 'queued');
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-sync-idle',
        beginInPlaceAnswerOrigin,
        send,
        cancel: vi.fn(async () => {}),
      });
      getProviderMock.mockReturnValue({
        id: 'claude-code-sdk',
        resolvePendingQuestion: (
          sessionId: string,
          _answer: string,
          expectedToolUseId?: string,
          opts?: { onBeforeSubmit?: () => boolean },
        ) => registry.resolveIfMatches(sessionId, true, expectedToolUseId, opts?.onBeforeSubmit),
      });

      const sharedActor = {
        actorUserId: 'shared-user-sync-idle',
        effectiveActorRole: 'participant',
        origin: 'shared-tab',
      };

      // Case A: Timed-out question (no pending entry) on idle runtime -> must NOT call beginInPlaceAnswerOrigin and must fall back to runtime.send
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Option B',
        commandId: 'ans-sync-idle-1',
        toolUseId: 'toolu_sync_idle_1',
        sharedActor,
        sharedMachineAuthority: 'trg_sync_idle_1',
      }, serverLink as any);
      await flushAsync();
      expect(beginInPlaceAnswerOrigin).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith(
        'Option B',
        undefined,
        undefined,
        undefined,
        expect.objectContaining({
          sharedActor,
          sharedMachineAuthority: 'trg_sync_idle_1',
          queuePlacement: 'front',
        }),
      );
      expect(ackCalls('ans-sync-idle-1')[0]).toMatchObject({
        status: 'accepted',
        delivery: ASK_ANSWER_DELIVERY.QUEUED,
      });

      // Case B: Active pending entry exists, but runtime cannot bind origin (returns null) -> fail closed without settling entry
      const waitPromise = registry.wait('deck_transport_brain', {
        timeoutMs: 5_000,
        fallback: false,
        toolUseId: 'toolu_sync_active_fail',
      });
      hasActiveDispatch = false;
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Option A',
        commandId: 'ans-sync-active-1',
        toolUseId: 'toolu_sync_active_fail',
        sharedActor,
        sharedMachineAuthority: 'trg_sync_active_1',
      }, serverLink as any);
      await flushAsync();
      expect(beginInPlaceAnswerOrigin).toHaveBeenCalledTimes(1);
      expect(registry.has('deck_transport_brain')).toBe(true);
      expect(ackCalls('ans-sync-active-1')[0]).toMatchObject({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
      });
      registry.release('deck_transport_brain');
      await expect(waitPromise).resolves.toBe(false);
    });

    it('preserves askToolUseId and askAnswerCommandId across queued front-queue runtime.send and !providerSessionId resend fallback', async () => {
      const { clearAllResend, getResendEntries } = await import('../../src/daemon/transport-resend-queue.js');
      clearAllResend();

      // 1. Queued runtime.send preserves askToolUseId & askAnswerCommandId
      const send = vi.fn(() => 'queued');
      const cancel = vi.fn(async () => {});
      getProviderMock.mockReturnValue({ id: 'mock-provider' });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send,
        cancel,
        pendingEntries: [{ clientMessageId: 'ans-q-attr', text: 'Queued choice' }],
        pendingVersion: 2,
      });

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Queued choice',
        commandId: 'ans-q-attr',
        toolUseId: 'toolu_q_attr',
      }, serverLink as any);
      await flushAsync();

      expect(send).toHaveBeenCalledWith(
        'Queued choice',
        undefined,
        undefined,
        undefined,
        expect.objectContaining({
          queuePlacement: 'front',
          askAnswer: true,
          askToolUseId: 'toolu_q_attr',
          askAnswerCommandId: 'ans-q-attr',
        }),
      );

      // 2. Fallback into handleSend when !providerSessionId persists askToolUseId & askAnswerCommandId into resend queue
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: null,
        send: vi.fn(),
        cancel: vi.fn(async () => {}),
      });
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Resend choice',
        commandId: 'ans-resend-attr',
        toolUseId: 'toolu_resend_attr',
      }, serverLink as any);
      await flushAsync();

      expect(getResendEntries('deck_transport_brain')).toEqual([
        expect.objectContaining({
          text: 'Resend choice',
          askToolUseId: 'toolu_resend_attr',
          askAnswerCommandId: 'ans-resend-attr',
        }),
      ]);
      clearAllResend();
    });

    it('propagates askToolUseId on owner session.send while ignoring client askToolUseId from shared participants', async () => {
      const send = vi.fn(() => 'sent');
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-transport',
        send,
        cancel: vi.fn(async () => {}),
      });

      handleWebCommand({
        type: 'session.send',
        sessionName: 'deck_transport_brain',
        text: '[Deploy] Staging',
        commandId: 'send-ask-owner-1',
        askToolUseId: 'toolu_send_owner',
      }, serverLink as any);
      await flushAsync();

      expect(userMessageEmits().some((call) =>
        call[2]?.commandId === 'send-ask-owner-1' && call[2]?.askToolUseId === 'toolu_send_owner',
      )).toBe(true);

      handleWebCommand({
        type: 'session.send',
        sessionName: 'deck_transport_brain',
        text: 'Participant message',
        commandId: 'send-ask-participant-1',
        askToolUseId: 'toolu_spoofed',
        sharedActor: {
          actorUserId: 'guest-1',
          actorLabel: 'Guest',
          effectiveActorRole: 'participant',
          shareTargetKind: 'main',
          actionId: 'act-1',
          issuedAt: Date.now(),
        },
      }, serverLink as any);
      await flushAsync();

      const participantEmit = userMessageEmits().find((call) => call[2]?.commandId === 'send-ask-participant-1');
      expect(participantEmit).toBeDefined();
      expect(participantEmit?.[2]).not.toHaveProperty('askToolUseId');
    });

    it('emits correlated user.message on direct TERMINAL ask.answer success and omits echo when sendKeys fails', async () => {
      const { sendKey, sendKeys } = await import('../../src/agent/tmux.js');
      vi.mocked(sendKey).mockClear();
      vi.mocked(sendKeys).mockClear();
      getSessionMock.mockReturnValue({
        name: 'deck_proc_brain',
        runtimeType: 'process',
        agentType: 'claude-code',
      });
      getTransportRuntimeMock.mockReturnValue(undefined);

      // 1. Direct TERMINAL success -> accepted ack + correlated user.message echo
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_proc_brain',
        answer: '[Target] Staging',
        commandId: 'ans-proc-ok-1',
        toolUseId: 'toolu_proc_1',
      }, serverLink as any);
      await vi.waitFor(() => {
        expect(ackCalls('ans-proc-ok-1')).toHaveLength(1);
      }, { timeout: 2_000 });

      expect(sendKey).toHaveBeenCalledWith('deck_proc_brain', 'Escape');
      expect(sendKeys).toHaveBeenCalledWith('deck_proc_brain', '[Target] Staging', undefined);
      expect(ackCalls('ans-proc-ok-1')).toEqual([expect.objectContaining({
        status: 'accepted',
        delivery: ASK_ANSWER_DELIVERY.TERMINAL,
        session: 'deck_proc_brain',
      })]);
      expect(userMessageEmits()).toContainEqual([
        'deck_proc_brain',
        'user.message',
        expect.objectContaining({
          text: '[Target] Staging',
          askToolUseId: 'toolu_proc_1',
          askAnswerCommandId: 'ans-proc-ok-1',
          clientMessageId: 'ans-proc-ok-1',
        }),
        expect.objectContaining({
          eventId: 'process-ask-user:ans-proc-ok-1',
        }),
      ]);

      // 2. Direct TERMINAL failure (sendKeys throws) -> DELIVERY_FAILED ack and ZERO user.message echo
      emitMock.mockClear();
      vi.mocked(sendKeys).mockRejectedValueOnce(new Error('pane exited'));
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_proc_brain',
        answer: '[Target] Prod',
        commandId: 'ans-proc-fail-1',
        toolUseId: 'toolu_proc_2',
      }, serverLink as any);
      await vi.waitFor(() => {
        expect(ackCalls('ans-proc-fail-1')).toHaveLength(1);
      }, { timeout: 2_000 });

      expect(ackCalls('ans-proc-fail-1')).toEqual([expect.objectContaining({
        status: 'error',
        error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
        session: 'deck_proc_brain',
      })]);
      expect(userMessageEmits()).toHaveLength(0);
    });

    it('skips timelineStore.readByTypesPreferred for live blocking questions and keeps QUESTION_MISMATCH on superseded IDs', async () => {
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        agentType: AGY_SDK_PROVIDER_ID,
        runtimeType: 'transport',
      });
      const resolvePendingQuestion = vi.fn(() => 'resolved' as const);
      getProviderMock.mockReturnValue({ id: AGY_SDK_PROVIDER_ID, resolvePendingQuestion });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-agy-live',
        send: vi.fn(() => 'sent'),
        cancel: vi.fn(async () => {}),
      });

      const readSpy = vi.mocked(timelineStore.readByTypesPreferred).mockRejectedValue(
        new TimelinePreferredReadError(TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_BUSY),
      );
      readSpy.mockClear();

      try {
        // Record two blocking questions sequentially so live-q1 is superseded by live-q2.
        recordSurfacedAskQuestionForTests('deck_transport_brain', 'call_live_q1');
        recordSurfacedAskQuestionForTests('deck_transport_brain', 'call_live_q2');

        // Superseded blocking question must still reject QUESTION_MISMATCH without hitting timelineStore.
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          answer: 'Old choice',
          commandId: 'ans-live-superseded',
          toolUseId: 'call_live_q1',
        }, serverLink as any);
        await flushAsync();
        expect(ackCalls('ans-live-superseded')[0]).toMatchObject({
          status: 'error',
          error: ASK_ANSWER_ACK_ERRORS.QUESTION_MISMATCH,
        });
        expect(readSpy).not.toHaveBeenCalled();

        // Active live blocking question succeeds even while timeline projection is busy, without querying SQLite.
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          answer: 'Selected option',
          commandId: 'ans-live-active',
          toolUseId: 'call_live_q2',
        }, serverLink as any);
        await flushAsync();
        expect(ackCalls('ans-live-active')[0]).toMatchObject({
          status: 'accepted',
          delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
        });
        expect(resolvePendingQuestion).toHaveBeenCalledWith(
          'deck_transport_brain',
          'Selected option',
          'call_live_q2',
          expect.any(Object),
        );
        expect(readSpy).not.toHaveBeenCalled();
      } finally {
        readSpy.mockImplementation(async () => []);
      }
    });

    it('retries transient projection_busy in recoverPersistedAsyncQuestion and succeeds after bounded backoff', async () => {
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        agentType: AGY_SDK_PROVIDER_ID,
        runtimeType: 'transport',
      });
      const send = vi.fn(() => 'sent');
      getProviderMock.mockReturnValue({ id: AGY_SDK_PROVIDER_ID });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-agy-recover',
        send,
        cancel: vi.fn(async () => {}),
      });

      const readSpy = vi.mocked(timelineStore.readByTypesPreferred);
      readSpy.mockClear();
      readSpy
        .mockRejectedValueOnce(new TimelinePreferredReadError(TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_BUSY))
        .mockRejectedValueOnce(new TimelinePreferredReadError(TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_BUSY))
        .mockResolvedValueOnce([{
          type: 'ask.question',
          payload: {
            nonBlocking: true,
            toolUseId: 'call_transient_busy',
            questions: [{ question: 'Proceed after restart?' }],
          },
        }] as any);

      try {
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          answer: 'Yes proceed',
          commandId: 'ans-transient-busy-1',
          toolUseId: 'call_transient_busy',
        }, serverLink as any);

        await vi.waitFor(() => {
          expect(ackCalls('ans-transient-busy-1')).toHaveLength(1);
        }, { timeout: 2_500 });

        expect(readSpy).toHaveBeenCalledTimes(3);
        expect(ackCalls('ans-transient-busy-1')[0]).toMatchObject({
          status: 'accepted',
        });
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        readSpy.mockImplementation(async () => []);
      }
    });

    it('settles persistent projection_busy cleanly with DELIVERY_FAILED, zero unhandled rejections, exact replay, and retry release', async () => {
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        agentType: AGY_SDK_PROVIDER_ID,
        runtimeType: 'transport',
      });
      const send = vi.fn(() => 'sent');
      const resolvePendingQuestion = vi.fn(() => 'resolved' as const);
      getProviderMock.mockReturnValue({ id: AGY_SDK_PROVIDER_ID, resolvePendingQuestion });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-agy-busy-fail',
        send,
        cancel: vi.fn(async () => {}),
      });

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);

      const readSpy = vi.mocked(timelineStore.readByTypesPreferred).mockRejectedValue(
        new TimelinePreferredReadError(TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_BUSY),
      );
      readSpy.mockClear();

      try {
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          answer: 'Option X',
          commandId: 'ans-busy-fail-1',
          toolUseId: 'call_busy_fail',
        }, serverLink as any);

        await vi.waitFor(() => {
          expect(ackCalls('ans-busy-fail-1')).toHaveLength(1);
        }, { timeout: 2_500 });

        expect(unhandled).toEqual([]);
        expect(readSpy).toHaveBeenCalledTimes(3);
        expect(ackCalls('ans-busy-fail-1')[0]).toMatchObject({
          status: 'error',
          error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
        });

        // Exact-fingerprint WS retry replays DELIVERY_FAILED without stuck pending or hitting SQLite again.
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          answer: 'Option X',
          commandId: 'ans-busy-fail-1',
          toolUseId: 'call_busy_fail',
        }, serverLink as any);
        await flushAsync();
        expect(ackCalls('ans-busy-fail-1')).toHaveLength(2);
        expect(ackCalls('ans-busy-fail-1')[1]).toMatchObject({
          status: 'error',
          error: ASK_ANSWER_ACK_ERRORS.DELIVERY_FAILED,
        });
        expect(readSpy).toHaveBeenCalledTimes(3);

        // Once projection recovers, a fresh commandId for the same toolUseId is NOT blocked by ALREADY_ANSWERED.
        readSpy.mockResolvedValueOnce([{
          type: 'ask.question',
          payload: {
            nonBlocking: true,
            toolUseId: 'call_busy_fail',
            questions: [{ question: 'Retry me?' }],
          },
        }] as any);
        handleWebCommand({
          type: ASK_ANSWER_COMMAND,
          sessionName: 'deck_transport_brain',
          answer: 'Option X',
          commandId: 'ans-busy-fail-retry',
          toolUseId: 'call_busy_fail',
        }, serverLink as any);
        await vi.waitFor(() => {
          expect(ackCalls('ans-busy-fail-retry')).toHaveLength(1);
        }, { timeout: 2_000 });
        expect(ackCalls('ans-busy-fail-retry')[0]).toMatchObject({
          status: 'accepted',
        });
      } finally {
        process.off('unhandledRejection', onUnhandled);
        readSpy.mockImplementation(async () => []);
      }
    });

    it('settles durable duplicate commandId rejection on replay instead of leaving commandId pending', async () => {
      getSessionMock.mockReturnValue({
        name: 'deck_transport_brain',
        agentType: AGY_SDK_PROVIDER_ID,
        runtimeType: 'transport',
      });
      const resolvePendingQuestion = vi.fn(() => 'resolved' as const);
      getProviderMock.mockReturnValue({ id: AGY_SDK_PROVIDER_ID, resolvePendingQuestion });
      getTransportRuntimeMock.mockReturnValue({
        providerSessionId: 'route-agy-dup',
        send: vi.fn(() => 'sent'),
        cancel: vi.fn(async () => {}),
      });

      // Seed durable session command ledger for this commandId, then wipe in-memory ledgers (daemon restart).
      getTransportQueueStore().claimSessionCommand('deck_transport_brain', 'ans-durable-dup-1');
      resetAskAnswerLedgerForTests();
      resetSessionCommandDedupForTests();

      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Approve',
        commandId: 'ans-durable-dup-1',
        toolUseId: 'call_durable_dup',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-durable-dup-1')).toHaveLength(1);
      expect(ackCalls('ans-durable-dup-1')[0]).toMatchObject({
        status: 'error',
        error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
      });

      // Second identical-fingerprint replay in the same process must replay the error ACK instead of stalling in pending.
      handleWebCommand({
        type: ASK_ANSWER_COMMAND,
        sessionName: 'deck_transport_brain',
        answer: 'Approve',
        commandId: 'ans-durable-dup-1',
        toolUseId: 'call_durable_dup',
      }, serverLink as any);
      await flushAsync();
      expect(ackCalls('ans-durable-dup-1')).toHaveLength(2);
      expect(ackCalls('ans-durable-dup-1')[1]).toMatchObject({
        status: 'error',
        error: COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
      });
      expect(resolvePendingQuestion).not.toHaveBeenCalled();
    });
  });

});
