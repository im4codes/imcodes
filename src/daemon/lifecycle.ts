import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { isIncognitoSession } from '../../shared/session-incognito-types.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import { AGENT_AVAILABILITY_MSG } from '../../shared/agent-availability.js';
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../shared/chat-message-origin.js';
import { IMCODES_AUTOMATIC_COMPACTION_ENABLED } from '../../shared/automatic-compaction.js';
import { taskPairService } from './task-pairs/service.js';
import {
  buildGlobalTaskFleetSnapshotPayload,
  createGlobalTaskFleetSnapshotScheduler,
  isActiveTaskPairProgressEvent,
  type GlobalTaskFleetSnapshotScheduler,
} from './task-pairs/fleet-snapshot.js';
import { evaluatePairMainCheckoutGitWrite, mainCheckoutWriteRefusal } from './task-pairs/main-checkout-write-guard.js';
import { evaluateParticipantToolAccess } from './participant-privacy-guard.js';
import { setTransportToolExecutionEvaluator } from './transport-relay.js';
import { taskPairAutomation } from './task-pairs/scheduler.js';
import { getTaskPairStore } from './task-pairs/store.js';
import { isAutoCreatedSubSessionName, isTerminalTaskPairStatus } from '../../shared/task-pair.js';
import { pruneExpiredSessionQuotaFields } from '../../shared/provider-quota.js';
import { TIMELINE_SUPPRESS_PUSH_FIELD } from '../../shared/push-notifications.js';
import { isSessionWorking } from './session-working.js';
import { createSupervisionSessionPresentationResolver } from './supervision-session-presentation.js';
import { createSupervisionPairRefreshScheduler } from './supervision-pair-refresh.js';
import { loadStore, flushStore, listSessions, getSession, upsertSession, removeSession, markSessionStoreAuthoritative, configureSessionStoreWriteAuthority, type SessionRecord } from '../store/session-store.js';
import { markDaemonProcess } from './process-role.js';
import { stopProject, restoreFromStore, setSessionEventCallback, setSessionPersistCallback, setSessionInfoModelSyncCallback, setTransportSessionRestoredCallback, restartSession, respawnSession, initOnStartup, rebuildProviderRoutes, getTransportRuntime, scrubTransportRuntimeTurnAuthorities, scrubTransportRuntimeOwnerAuthorityForTree, unregisterProviderRoute, resyncTransportSessionStatesAfterLinkRestore, ensureTransportRuntimeForPendingResend, type SessionPersistOptions } from '../agent/session-manager.js';
import { beginUpgradeReadinessTracking, markGracefulShutdownStarted, markStartupPhaseDone } from './upgrade-readiness.js';
import {
  captureRestartContinuationsBeforeShutdownDetailed,
  captureUncleanRestartContinuations,
  hasPendingRestartContinuation,
} from './restart-continuation.js';
import { DAEMON_STARTUP_PHASE } from '../../shared/daemon-upgrade.js';
import { sessionExists, isPaneAlive, BACKEND, killSession, createTmuxHealthProbe, type TmuxHealthProbe } from '../agent/tmux.js';
import { detectRepo } from '../repo/detector.js';
import { repoCache, RepoCache } from '../repo/cache.js';
import { ServerLink, setServerLinkDisconnectSecurityHandler, setServerLinkReconnectResyncHandler } from './server-link.js';
import { DaemonRemoteDesktop } from './remote-desktop-daemon.js';
import { closeDaemonRemoteDesktop, refreshDaemonRemoteDesktop, setDaemonRemoteDesktop } from './remote-desktop-registry.js';
import { handleWebCommand, handoffSessionConversation, getSessionHandoffStopGeneration, isSessionResetTokenCurrent, closeDaemonPortForwards, pushSessionModelProjection, setRouterContext, refreshCodexQuotaMetadata, refreshClaudeSdkSubQuotaMetadata, refreshAgyQuotaMetadataForSessions, refreshGrokQuotaMetadataForSessions, refreshMuseQuotaMetadataForSessions, type WatchdogHandoffOutcome } from './command-handler.js';
import { buildAgyWatchdogHandoffNote, formatRecentToolCallsForHandoff } from './agy-watchdog-handoff-hint.js';
import { transportQueueSnapshotToPayload } from '../../shared/transport-queue-wire.js';
import { resolveQueueLiveSessionState } from './transport-queue-projection.js';
import { getActiveServerLink } from './active-server-link.js';
import { COLLAB_WS_MSG } from '../../shared/cross-server-collab.js';
import { QUICK_COLLAB_WS_MSG } from '../../shared/quick-collab-agents.js';
import {
  ADVISORY_COUNCIL_L1_SOURCE,
  ADVISORY_COUNCIL_WIRE_MSG,
} from '../../shared/advisory-council.js';
import {
  handleAdvisoryCouncilDriftAckRequest,
  handleAdvisoryCouncilWsApplyRequest,
} from './advisory-council-provision.js';
import {
  handleMiniAppsWsRpcRequest,
  isMiniAppsWsRpcFrame,
} from './mini-apps/ws-handler.js';
import {
  defaultAdvisoryCouncilDriftWatchdog,
  setAdvisoryCouncilOrgBindingPredicate,
} from './advisory-council-drift-watchdog.js';
import { isSessionBoundToLocalOrgUnit } from './session-identity-resolver.js';
import { setAdvisoryCouncilDriftRuntimeHooks } from '../agent/transport-session-runtime.js';
import { QUICK_COLLAB_VOTE_WS_MSG } from '../../shared/quick-collab-votes.js';
import { handleQuickCollabVoteUpdatedFrame } from './quick-collab-vote-mcp.js';
import { QUICK_COLLAB_ADD_APPROVAL_WS_MSG } from '../../shared/quick-collab-approvals.js';
import { handleQuickCollabAddApprovalUpdatedFrame } from './quick-collab-approval-mcp.js';
import {
  cancelPendingCollabDrainRetry,
  drainPendingCollabOnReconnect,
  handleCollabDeliverFrame,
  handleCollabHistoryRequestFrame,
} from './collab-inbound.js';
import {
  drainPendingQuickCollabMessages,
  handleQuickCollabAgentsUpdatedFrame,
  handleQuickCollabDeliverFrame,
  handleQuickCollabMirrorReplyFrame,
  handleQuickCollabOutboundFrame,
  handleQuickCollabThreadClosedFrame,
  handleQuickCollabTimelineEvent,
} from './quick-collab.js';
import { dispatchSessionMessageByName } from './session-dispatch.js';
import { dispatchReadyAuditSweep } from './send-tool.js';
import { initFileTransfer, startCleanupTimer } from './file-transfer-handler.js';
import { initializeDirectFileTransfer, shutdownDirectFileTransfers } from './direct-file-transfer.js';
import { initializeLiveControlP2p, defaultDaemonLiveControlP2pManager } from './live-control-p2p.js';
import { loadMemoryShortRefsFromStore } from '../context/memory-short-ref.js';
import { notifySessionIdle, listP2pRuns, serializeP2pRun } from './p2p-orchestrator.js';
import { isP2pParticipantMemoryNoise } from './p2p-memory-filter.js';
import { handleTcpTunnelBinaryFrame } from './tcp-tunnel-relay.js';
import { buildSessionList, isTaskPairEngineDisabledByDeploymentEnv, resolveAuthoritativeSessionListState } from './session-list.js';
import { timelineEmitter } from './timeline-emitter.js';
import { getActiveChannelPluginManager, setActiveChannelPluginManager, startLifecycleChannelPluginManager } from './channels/manager.js';
import { ExternalMcpHost, getActiveExternalMcpHost, setActiveExternalMcpHost } from './external-mcp-host.js';
import { EXTERNAL_MCP_ENV_DIR_OVERRIDE } from '../../shared/external-mcp-local.js';
import { isUnderTestRunner } from '../util/test-home-guard.js';
import {
  cleanupSessionSharedMachineAuthorityOnRemoval,
  clearAllDaemonTurnAuthoritiesOnDisconnect,
  readProcessSharedMachineActivityEpoch,
  readTimelineEventActivityEpoch,
  registerTreeSessionActivityProbe,
  releaseProcessSharedMachineAuthority,
  setOwnerAuthorityScrubHook,
} from './shared-machine-authority-context.js';
import { hasInFlightTaskPairMessageForSession } from './task-pairs/delivery.js';
import { isDuplicateTimelineForward } from './timeline-forward-dedup.js';
import type { TimelineEvent } from './timeline-event.js';
import { attachDaemonUserNotice, DAEMON_USER_NOTICE_CODE } from '../../shared/daemon-user-notices.js';
import { isExecutionClone, sweepExecutionClones, destroyExecutionClone, resolveExecutionCloneRetentionMs } from './execution-clone.js';
import { EXECUTION_CLONE_TIMELINE } from '../../shared/execution-clone.js';
import { startLatencyTracer } from './latency-tracer.js';
import { startEventLoopWatchdog, stopEventLoopWatchdog } from './event-loop-watchdog.js';
import { supervisionAutomation } from './supervision-automation.js';
import {
  getSupervisionHeartbeatProjectionForWire,
  setSupervisionHeartbeatProjectionListener,
} from './supervision-heartbeat-projection.js';
import { sendSubSessionSync } from './subsession-sync.js';
import { peerAuditService } from './peer-audit-service.js';
import { timelineStore } from './timeline-store.js';
import { getDefaultAckOutbox } from './ack-outbox.js';
import { closeHookServer, drainQueue, startHookServer } from './hook-server.js';
import { initializeCronRuntime, startCronPreCheckCallbackSweeper, stopCronPreCheckCallbackSweeper } from './cron-executor.js';
import { getMiniAppsRuntimeManager, initializeMiniAppsRuntime, shutdownMiniAppsRuntime } from './mini-apps/index.js';
import { initTempFileStore } from '../store/temp-file-store.js';
import { setupCCHooks } from '../agent/signal.js';
import type http from 'http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { loadConfig, type Config } from '../config.js';
import { loadCredentials } from '../bind/bind-flow.js';
import logger from '../util/logger.js';
import { startMemoryGuard, stopMemoryGuard } from './memory-guard.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import { augmentEnvWithBundledNodeToolchain } from '../util/bundled-npm.js';
import { registerMemoryProbe } from './memory-probes.js';
import { DAEMON_MEMORY_GUARD_EXIT_CODE, DAEMON_MEMORY_GUARD_HARD_EXIT_MS } from '../../shared/daemon-memory-guard.js';
import { recordDaemonStart } from '../util/daemon-status.js';
import { spawnDaemonKeepaliveBackfill } from '../util/linux-keepalive.js';
import { installDaemonRuntimeDiagnosticsProvider } from './runtime-diagnostics.js';
import { P2P_TERMINAL_RUN_STATUSES } from '../../shared/p2p-status.js';
import { pickReadableSessionDisplay } from '../../shared/session-display.js';
import { buildWorkerSessionPersistBody, mergeWorkerSessionSnapshot, shouldPersistMainSessionToWorkerOnStartup } from './session-bootstrap.js';
import { replicatePendingProcessedContext } from '../context/processed-context-replication.js';
import { configureSharedContextRuntime } from '../context/shared-context-runtime.js';
import { fetchBackendSharedContextRuntimeConfig } from '../context/backend-runtime-config.js';
import { setContextModelRuntimeConfig } from '../context/context-model-config.js';
import {
  closeLiveContextMaterializationAdmission,
  LiveContextIngestion,
  registerActiveLiveContextIngestion,
} from '../context/live-context-ingestion.js';
import { LocalSkillReviewWorker } from '../context/skill-review-worker.js';
import { execFileOffMain, execFileOffMainIdempotent, shutdownExecHelper, startExecHelper } from '../util/exec-helper.js';
import { setRepoExecFile } from '../repo/repo-exec.js';
import { useProcessTreeExecFile } from '../util/kill-process-tree.js';
import { resolveTransportContextBootstrap } from '../agent/runtime-context-bootstrap.js';
import { pruneLocalMemory, pruneStaleLocalRecentSummaries } from '../context/memory-pruning.js';
import {
  RECENT_SUMMARY_LOCAL_PROTECT_NEWEST,
  RECENT_SUMMARY_LOCAL_PRUNE_INTERVAL_MS,
} from '../../shared/memory-summary-policy.js';
import { backfillProjectionEmbeddings } from '../context/projection-embedding-maintenance.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import { setArchiveBackfillSchedulingEnabled } from '../store/archive-backfill-scheduling.js';
import { isMemoryDaemonEnabled, isMemoryDisabledError } from '../store/memory-daemon-switch.js';
import { getResendCount, scrubResendQueueTurnAuthorities } from './transport-resend-queue.js';
import {
  getTransportQueueStore,
  classifyQueueSweepCandidate,
  shouldQuarantineUnrestorableQueueSession,
} from './transport-queue-store.js';
import { TRANSPORT_QUEUE_SWEEP_INTERVAL_MS } from '../../shared/transport-queue-types.js';
import { pruneTransportRestoreBackoff } from '../agent/transport-restore-backoff.js';
import { isKnownTestSessionLike } from '../../shared/test-session-guard.js';
import { isTransportAgent } from '../agent/detect.js';
import { TRANSPORT_SESSION_AGENT_TYPES } from '../../shared/agent-types.js';
import { DAEMON_VERSION } from '../util/version.js';
import { createWorkerSessionSyncRetrier, type WorkerSessionSyncRetrier, type WorkerSessionSyncRetryOutcome } from './worker-session-sync-retrier.js';
import {
  SessionPersistQueue,
  WorkerPersistHttpError,
  type SessionPersistQueueOptions,
} from './session-persist-queue.js';
import { createUsageSyncWorker, type UsageSyncWorker } from './usage-sync-worker.js';
import {
  WORKER_SESSION_SNAPSHOT_ROUTE_SEGMENT,
  WORKER_SESSION_SYNC_STATUS,
  type WorkerSessionSyncStatus,
} from '../../shared/worker-session-snapshot.js';
import { buildWorkerSessionSyncPlan, type WorkerSessionSyncPlanInput } from './worker-session-sync-plan.js';
import { maybeBootstrapWelcomeSession, type WelcomeBootstrapResult, type WelcomeWorkerSyncOutcomeLike } from './welcome-session-bootstrap.js';
import { buildTransportQueueSnapshotPayload } from './transport-queue-projection.js';
import { getStaleSessionCompressionRun, resolveSessionCompressionWatchRuns } from '../context/summary-compressor.js';
import {
  isNonCoalescibleSessionStateEvent,
  isServerLinkResyncStatePayload,
  normalizeActivityGeneration,
} from '../../shared/session-activity-types.js';
import type { TransportRuntimeDiagnosticSnapshot } from '../agent/transport-session-runtime.js';
import { PROVIDER_CANCEL_ORIGINS } from '../agent/transport-provider.js';
import { CAPABILITY_OPERATION_MSG, CAPABILITY_SYNC_MSG } from '../../shared/capability-management.js';
import { CapabilityOperationHandler } from '../capability/capability-operation-handler.js';
import { clearCapabilityAuthorizationKeys } from '../capability/capability-authorization.js';
import { DaemonCapabilityServiceAdapter } from '../capability/capability-service-adapter.js';
import { createCapabilityBlobHttpClient } from '../capability/capability-blob-http-client.js';
import { CapabilitySyncService } from '../capability/capability-sync-service.js';
import { createCapabilitySyncRuntime } from '../capability/capability-sync-runtime.js';
import { CapabilitySyncFrameHandler } from '../capability/capability-sync-handler.js';
import { CapabilitySourceConvergenceStore } from '../capability/capability-source-convergence.js';
import { cleanupAbandonedCapabilityQuarantine } from '../capability/skill-acquisition.js';
import { ensureDefaultBuiltinSkills } from './builtin-skills.js';
import { publishRuntimeMemoryCacheInvalidation } from '../context/runtime-memory-cache-bus.js';
import { clearResend, onTransportQueueSpaceAvailable } from './transport-resend-queue.js';
import { releaseSessionResources } from './session-resource-service.js';
import {
  createProductionSupervisionConsoleBinding,
  isAuthorizedSupervisionConsoleScope,
  type SupervisionConsoleBinding,
} from './supervision-console-binding.js';
import {
  getSupervisionTaskRegistry,
  setSupervisionLiveParticipantsResolver,
} from './supervision-state-store.js';
import { resolveLiveSupervisionParticipants } from './supervision-brain-authority.js';
import {
  acquireInstanceLock,
  releaseInstanceLock,
  updateInstanceLockDiagnostics,
  type DaemonInstanceLockError,
  type InstanceLockHandle,
} from './instance-lock.js';
import {
  startDaemonCgroupValidationProbes,
  type CgroupValidationProbeController,
} from './cgroup-validation-probes.js';
import { runOrderedDaemonShutdown } from './ordered-shutdown.js';
import { startSessionIdentitySync, stopSessionIdentitySync } from './session-identity-sync.js';
import { setSessionIdentityReportSender } from './session-identity-local-store.js';
import {
  cancelAllPendingSessionIdentityReportAcks,
  sendSessionIdentityReportWithAck,
} from './session-identity-report-rpc.js';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import {
  maybeSyncCanonicalProjectForSession,
  requestProjectIdentitySync,
  requestSessionIdentityMigration,
  resetPlainUserPushWatermark,
  resetSyncedCanonicalProjectCache,
  syncActiveProjectSubscriptions,
} from './session-identity-server-sync.js';

export { acquireInstanceLock, releaseInstanceLock } from './instance-lock.js';

/**
 * Coalesce heartbeat projection changes onto the two authoritative session
 * snapshot channels. Kept as a small injectable unit so lifecycle tests can
 * prove both main-session and sub-session publication without booting a daemon.
 */
export function createSupervisionHeartbeatProjectionSyncHandler(deps: {
  getServerLink: () => ServerLink | null;
  buildSessionList?: typeof buildSessionList;
  sendSubSessionSync?: typeof sendSubSessionSync;
  onError?: (error: unknown, sessions: string[]) => void;
}): (sessionName: string) => void {
  const buildList = deps.buildSessionList ?? buildSessionList;
  const syncSubSession = deps.sendSubSessionSync ?? sendSubSessionSync;
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  return (sessionName) => {
    pending.add(sessionName);
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      const names = [...pending];
      pending.clear();
      const link = deps.getServerLink();
      if (!link) return;
      void (async () => {
        if (names.some((name) => !name.startsWith('deck_sub_'))) {
          const sessions = await buildList();
          link.send({
            type: 'session_list',
            daemonVersion: link.daemonVersion,
            sessions,
            taskPairEngineEnvDisabled: isTaskPairEngineDisabledByDeploymentEnv(),
          });
        }
        for (const name of names) {
          if (!name.startsWith('deck_sub_')) continue;
          await syncSubSession(link, name.slice('deck_sub_'.length));
        }
      })().catch((error) => {
        deps.onError?.(error, names);
      });
    }, 0);
    timer.unref?.();
  };
}

/**
 * Create the ServerLink disconnect security handler used during daemon startup.
 * Incognito sessions live in RAM only and must stay open across transient
 * server WS disconnects/reconnects until manually closed — only capability
 * authorization trust anchors are cleared on link drop.
 */
export function createServerLinkDisconnectSecurityHandler(deps: {
  serverId: string;
  capabilityServicesByOwner: Pick<Map<string, unknown>, 'keys'>;
  capabilitySyncServicesByOwner: Pick<Map<string, unknown>, 'keys'>;
}): () => void {
  return () => {
    for (const ownerId of new Set([
      ...deps.capabilityServicesByOwner.keys(),
      ...deps.capabilitySyncServicesByOwner.keys(),
    ])) {
      clearCapabilityAuthorizationKeys(ownerId, deps.serverId);
    }
  };
}

let supervisionConsole: SupervisionConsoleBinding | undefined;
let fleetSnapshotScheduler: GlobalTaskFleetSnapshotScheduler | undefined;

/** Exposed for diagnostics/tests; undefined until the link is bound. */
export function getSupervisionConsoleBinding(): SupervisionConsoleBinding | undefined {
  return supervisionConsole;
}

/** Preserve durable registry time when an assignment owner has no live session record. */
export function resolveMissingSupervisionSessionPresentation(durableObservedAt: number): {
  state: 'offline';
  source: 'registry';
  observedAt: number;
} {
  return { state: 'offline', source: 'registry', observedAt: durableObservedAt };
}

function latestAssistantTextFromEvents(events: Array<{ type?: unknown; payload?: unknown }>): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type !== 'assistant.text') continue;
    const text = (event.payload as Record<string, unknown> | undefined)?.text;
    if (typeof text === 'string' && text.trim()) return text.slice(0, 200);
  }
  return undefined;
}

/** Get the last assistant.text from a session's timeline (for push notification context). */
export async function getLastAssistantText(sessionName: string): Promise<string | undefined> {
  const buffered = latestAssistantTextFromEvents(timelineEmitter.getBufferedEvents(sessionName));
  if (buffered) return buffered;

  try {
    const events = await timelineStore.readByTypesPreferred(sessionName, ['assistant.text'], { limit: 100 });
    return latestAssistantTextFromEvents(events);
  } catch (err) {
    logger.debug({ err, sessionName }, 'getLastAssistantText: timeline projection read degraded');
  }
  return undefined;
}

export function resolvePushDisplayContext(sessionName: string, sessions: SessionRecord[]): {
  project: string;
  label?: string;
  parentLabel?: string;
} {
  const byName = new Map(sessions.map((session) => [session.name, session] as const));
  const session = byName.get(sessionName);
  const label = pickReadableSessionDisplay([session?.label], sessionName);
  const visited = new Set<string>();
  let cursor = session;
  let parentLabel: string | undefined;

  while (cursor?.parentSession && !visited.has(cursor.parentSession)) {
    visited.add(cursor.parentSession);
    const parent = byName.get(cursor.parentSession);
    if (!parent) break;
    const readable = pickReadableSessionDisplay([parent.label, parent.projectName], parent.name);
    if (readable) {
      parentLabel = readable;
      break;
    }
    cursor = parent;
  }

  const project = pickReadableSessionDisplay(
    [label, parentLabel, session?.projectName],
    sessionName,
  ) ?? session?.projectName ?? sessionName;

  return {
    project,
    ...(label ? { label } : {}),
    ...(parentLabel ? { parentLabel } : {}),
  };
}

export interface TimelineForwarderDeps {
  serverLink: Pick<ServerLink, 'send' | 'sendTimelineEvent'>;
  listSessions: () => Array<Pick<SessionRecord, 'name' | 'agentType' | 'pairCreatedMetadata' | 'executionCloneMetadata'>>;
  getLastAssistantText: (sessionName: string) => Promise<string | undefined>;
  shouldSuppressIdlePush?: (
    sessionName: string,
    record?: Pick<SessionRecord, 'pairCreatedMetadata' | 'executionCloneMetadata'> | null,
  ) => boolean;
  coalesceMs?: number;
}

/**
 * Create the daemon-to-server live timeline forwarder.
 * Coalesces transient last-value telemetry (`agent.status`, `usage.update`,
 * and non-visible `session.state`) per `(sessionId, type)` while forwarding
 * durable events and user-visible `session.state` transitions (`stopping`,
 * `stopped`, `compacting`, error-bearing states) immediately in order.
 */
export function createTimelineForwarder(deps: TimelineForwarderDeps): (event: TimelineEvent) => void {
  const sentEventIds = new Set<string>();
  const DEDUP_MAX = 2000;
  const latestValues = new Map<string, TimelineEvent>();
  let latestFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const parsedEnvMs = Number.parseInt(process.env.IMCODES_TIMELINE_LATEST_COALESCE_MS ?? '40', 10);
  const rawCoalesceMs = deps.coalesceMs ?? (Number.isFinite(parsedEnvMs) ? parsedEnvMs : 40);
  const latestFlushMs = Number.isFinite(rawCoalesceMs) ? Math.max(0, rawCoalesceMs) : 40;
  const suppressIdlePush = deps.shouldSuppressIdlePush ?? shouldSuppressSessionIdlePush;

  const sendTimelineNow = (event: TimelineEvent): void => {
    const rec = deps.listSessions().find((s) => s.name === event.sessionId);
    // For session.state idle, attach lastText so push notifications have context.
    // Skip shell/script — they are always idle, no useful notification.
    if (event.type === 'session.state' && (event.payload as Record<string, unknown>).state === 'idle') {
      if (rec?.agentType === 'shell' || rec?.agentType === 'script') return;
      const outgoingEvent = suppressIdlePush(event.sessionId, rec)
        ? { ...event, payload: { ...event.payload, [TIMELINE_SUPPRESS_PUSH_FIELD]: true } }
        : event;
      void deps.getLastAssistantText(event.sessionId).then((lastText) => {
        deps.serverLink.send({ type: 'timeline.event', event: outgoingEvent, ...(lastText ? { lastText } : {}) });
      }).catch(() => {
        deps.serverLink.send({ type: 'timeline.event', event: outgoingEvent });
      });
      return;
    }
    // Internal task-pair / auto-created / clone sub-session ask.question & permission states
    // must stay silent (never trigger user push or Live Activity waiting alerts).
    if (
      event.type === 'ask.question'
      || (event.type === 'session.state' && (event.payload as Record<string, unknown>).state === 'permission')
    ) {
      const outgoingEvent = suppressIdlePush(event.sessionId, rec)
        ? { ...event, payload: { ...event.payload, [TIMELINE_SUPPRESS_PUSH_FIELD]: true } }
        : event;
      deps.serverLink.sendTimelineEvent(outgoingEvent);
      return;
    }
    deps.serverLink.sendTimelineEvent(event);
  };

  const flushLatestValues = (): void => {
    latestFlushTimer = null;
    const values = [...latestValues.values()];
    latestValues.clear();
    for (const event of values) sendTimelineNow(event);
  };

  const scheduleLatestValue = (event: TimelineEvent): void => {
    latestValues.set(`${event.sessionId}\0${event.type}`, event);
    if (latestFlushTimer) return;
    latestFlushTimer = setTimeout(flushLatestValues, latestFlushMs);
    latestFlushTimer.unref?.();
  };

  return (event: TimelineEvent): void => {
    if (isDuplicateTimelineForward(event, sentEventIds)) return;
    if (event.eventId) {
      sentEventIds.add(event.eventId);
      if (sentEventIds.size > DEDUP_MAX) {
        // Evict oldest entries (Sets iterate in insertion order)
        const it = sentEventIds.values();
        for (let i = 0; i < DEDUP_MAX / 2; i++) it.next();
        const keep = new Set<string>();
        for (const v of it) keep.add(v);
        sentEventIds.clear();
        for (const v of keep) sentEventIds.add(v);
      }
    }
    if (isNonCoalescibleSessionStateEvent(event)) {
      // Drop any superseded transient session.state waiting in the coalesce map
      // so stale `running`/`queued` cannot flush after this visible transition.
      latestValues.delete(`${event.sessionId}\0${event.type}`);
      sendTimelineNow(event);
      return;
    }
    // Latest-value signals are trailing-coalesced per session. Durable
    // conversation/tool/final events stay ordered and are sent immediately;
    // the final state is always the value flushed for its session.
    if (event.type === 'agent.status' || event.type === 'usage.update' || event.type === 'session.state') {
      scheduleLatestValue(event);
    } else {
      sendTimelineNow(event);
    }
  };
}

/**
 * Suppress `task_complete` push notifications when a session is a daemon/internal
 * worker: auto-provisioned pair/send sub-sessions, execution clones, or active
 * non-terminal Task Pair executors/auditors (while keeping Brain and manual
 * interactive sessions firing normally).
 */
export function shouldSuppressSessionIdlePush(
  sessionName: string,
  record?: Pick<SessionRecord, 'pairCreatedMetadata' | 'executionCloneMetadata'> | null,
): boolean {
  if (record?.pairCreatedMetadata?.autoCreated === true) return true;
  if (record?.executionCloneMetadata != null) return true;
  if (isAutoCreatedSubSessionName(sessionName)) return true;
  try {
    const pairs = getTaskPairStore().pairsForSession(sessionName);
    if (pairs.some((pair) => (
      !isTerminalTaskPairStatus(pair.state.status)
      && pair.state.brain !== sessionName
      && (pair.state.executor === sessionName || pair.state.auditor === sessionName)
    ))) {
      return true;
    }
  } catch {
    // Store may be uninitialized in lightweight unit tests.
  }
  return false;
}

export interface DaemonContext {
  config: Config;
  serverLink: ServerLink | null;
  /** Persist a channel binding to D1 via CF Worker API. Returns false if not connected or request fails. */
  persistBinding(platform: string, channelId: string, botId: string, bindingType: string, target: string): Promise<boolean>;
  /** Remove a channel binding from D1 via CF Worker API. Returns false if not connected or request fails. */
  removeBinding(platform: string, channelId: string, botId: string): Promise<boolean>;
  /** Send a session event (started/stopped/error) to the CF Worker for relay to browsers. */
  sendSessionEvent(event: 'started' | 'stopped' | 'error', session: string, state: string): void;
}

/** Route an external chat message through the same runtime-neutral delivery
 * boundary as Web/CLI sends so summary sync, serialization, and timeline
 * ownership cannot drift from ordinary user-visible delivery. */
export async function sendExternalMessageToSession(
  sessionName: string,
  text: string,
  sender = dispatchSessionMessageByName,
): Promise<void> {
  await sender(sessionName, text);
}

let ctx: DaemonContext | null = null;

// ── Worker session sync helpers ────────────────────────────────────────────

const WORKER_SESSION_SYNC_TIMEOUT_MS = 5_000;
const STARTUP_WORKER_SESSION_SYNC_TIMEOUT_MS = 1_500;
const SERVER_LINK_STARTUP_GRACE_MS = 12_000;
const STARTUP_CONTEXT_REPLICATION_DELAY_MS = 90_000;
const STARTUP_TIMELINE_RETENTION_DELAY_MS = 120_000;
const STARTUP_MEMORY_PRUNING_DELAY_MS = 150_000;
/** Soon after start: the answer to "did the grant reach this daemon" should not wait behind the heavy background work. */
const STARTUP_MACOS_LAUNCH_HEALTH_DELAY_MS = 15_000;
const STARTUP_CONTEXT_BACKFILL_DELAY_MS = 180_000;
const STARTUP_SESSION_DB_PUSH_DELAY_MS = 210_000;
// Lowest-priority startup task: backfill persisted projection embeddings so the
// L3 semantic-recall rerank reads precomputed BLOBs instead of re-embedding on
// the hot path. Runs after everything else has settled.
const STARTUP_EMBEDDING_BACKFILL_DELAY_MS = 240_000;
const STARTUP_TRANSPORT_RESTORE_DELAY_MS = 45_000;
const STARTUP_TRANSPORT_SLOW_RESTORE_DELAY_MS = 90_000;
const TRANSPORT_SLOW_RESTORE_PROVIDER_PAUSE_MS = 5_000;
const STARTUP_CONTEXT_BACKFILL_PAUSE_MS = 25;
const STARTUP_CONTEXT_BACKFILL_PAUSE_EVERY = 5;
const LOCAL_STARTUP_TRANSPORT_PROVIDER_IDS = TRANSPORT_SESSION_AGENT_TYPES.filter((providerId) => providerId !== 'openclaw');

function yieldToDaemonEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function pauseDaemonBackgroundWork(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function persistSessionToWorker(
  workerUrl: string,
  serverId: string,
  token: string,
  name: string,
  record: import('../store/session-store.js').SessionRecord,
): Promise<void> {
  if (isKnownTestSessionLike({
    name,
    projectName: record.projectName,
    projectDir: record.projectDir,
    parentSession: record.parentSession,
  })) {
    return;
  }
  const payload = buildWorkerSessionPersistBody(record);
  const res = await fetch(`${workerUrl}/api/server/${serverId}/sessions/${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: daemonServerAuthHeaders({ serverId, token }, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new WorkerPersistHttpError(`persistSessionToWorker non-ok response: ${res.status}`, res.status);
}

async function deleteSessionFromWorker(workerUrl: string, serverId: string, token: string, name: string): Promise<void> {
  const res = await fetch(`${workerUrl}/api/server/${serverId}/sessions/${encodeURIComponent(name)}`, {
    method: 'DELETE',
    headers: daemonServerAuthHeaders({ serverId, token }),
  });
  if (!res.ok) throw new WorkerPersistHttpError(`deleteSessionFromWorker non-ok response: ${res.status}`, res.status);
}

export function createLifecycleSessionPersistQueue(
  workerUrl: string,
  serverId: string,
  token: string,
  overrides: Partial<Omit<SessionPersistQueueOptions, 'persist' | 'remove'>> = {},
): SessionPersistQueue {
  return new SessionPersistQueue({
    persist: (record, name) => persistSessionToWorker(workerUrl, serverId, token, name, record),
    remove: (name) => deleteSessionFromWorker(workerUrl, serverId, token, name),
    logger,
    ...overrides,
  });
}

export function createLifecycleSessionPersistCallback(
  queue: SessionPersistQueue,
): (record: SessionRecord | null, name: string, opts?: SessionPersistOptions) => Promise<void> {
  return async (record, name, opts) => {
    if (opts?.awaited) {
      await queue.persistNowAwaited(record, name);
      return;
    }
    queue.enqueue(record, name);
  };
}

export async function runTrustedStartupSessionPush(params: {
  workerUrl: string;
  serverId: string;
  token: string;
  syncOutcome: Pick<WorkerSessionSyncOutcome, 'status' | 'reason' | 'startupPushAllowedNames'> | null;
  queue: SessionPersistQueue | null;
  listLocalSessions?: () => SessionRecord[];
  getLocalSession?: (name: string) => SessionRecord | undefined;
  yieldEventLoop?: () => Promise<void>;
}): Promise<{ count: number; skipped: number; suppressed: number; failures: number; skippedStale: number }> {
  const listLocalSessions = params.listLocalSessions ?? listSessions;
  const getLocalSession = params.getLocalSession ?? getSession;
  const yieldEventLoop = params.yieldEventLoop ?? yieldToDaemonEventLoop;

  const localSessions = listLocalSessions();
  const persistableSessions = localSessions.filter(shouldPersistMainSessionToWorkerOnStartup);
  const syncOutcome = params.syncOutcome;
  if (!syncOutcome || syncOutcome.status !== WORKER_SESSION_SYNC_STATUS.APPLIED) {
    if (persistableSessions.length > 0) {
      logger.warn({
        count: persistableSessions.length,
        syncStatus: syncOutcome?.status,
        reason: syncOutcome?.reason,
      }, 'startup: suppressing local main session DB push until worker snapshot is trusted');
    }
    return { count: 0, skipped: localSessions.length - persistableSessions.length, suppressed: persistableSessions.length, failures: 0, skippedStale: 0 };
  }

  const allowedNames = new Set(syncOutcome.startupPushAllowedNames ?? []);
  const pushableSessions = persistableSessions.filter((session) => allowedNames.has(session.name));
  const suppressedCount = persistableSessions.length - pushableSessions.length;
  let pushFailures = 0;
  let skippedStale = 0;

  for (const [index, s] of pushableSessions.entries()) {
    if (index > 0) await yieldEventLoop();
    const current = getLocalSession(s.name);
    if (!current || !shouldPersistMainSessionToWorkerOnStartup(current)) {
      skippedStale += 1;
      continue;
    }
    try {
      if (params.queue) {
        await params.queue.persistStartupEntry(current, current.name);
      } else {
        await persistSessionToWorker(params.workerUrl, params.serverId, params.token, current.name, current);
      }
    } catch (err) {
      pushFailures += 1;
      if (!params.queue) {
        logger.warn(
          { err, session: current.name },
          'startup: persistSessionToWorker failed (continuing daemon bootstrap)',
        );
      }
    }
  }

  if (persistableSessions.length > 0) {
    logger.info(
      {
        count: pushableSessions.length,
        skipped: localSessions.length - persistableSessions.length,
        suppressed: suppressedCount,
        skippedStale,
        failures: pushFailures,
      },
      'Pushed trusted local main sessions to server DB on startup (background)',
    );
  }

  return {
    count: pushableSessions.length,
    skipped: localSessions.length - persistableSessions.length,
    suppressed: suppressedCount,
    failures: pushFailures,
    skippedStale,
  };
}

async function deleteSubSessionFromWorker(workerUrl: string, serverId: string, token: string, id: string): Promise<void> {
  try {
    const res = await fetch(`${workerUrl}/api/server/${serverId}/sub-sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: daemonServerAuthHeaders({ serverId, token }),
    });
    if (!res.ok) throw new Error(`deleteSubSessionFromWorker non-ok response: ${res.status}`);
  } catch (e) {
    logger.warn({ err: e, id }, 'deleteSubSessionFromWorker: fetch failed');
    throw e;
  }
}

async function dropLocalSession(session: SessionRecord): Promise<void> {
  const [{ stopWatching }, codexWatcher] = await Promise.all([
    import('./jsonl-watcher.js'),
    import('./codex-watcher.js'),
  ]);
  stopWatching(session.name);
  codexWatcher.stopWatching(session.name);

  const transportRuntime = getTransportRuntime(session.name);
  if (transportRuntime) {
    if (transportRuntime.providerSessionId) unregisterProviderRoute(transportRuntime.providerSessionId);
    await transportRuntime.kill().catch(() => {});
  } else {
    await killSession(session.name).catch(() => {});
  }

  await releaseSessionResources(session).catch((err) => {
    logger.warn({ err, session: session.name }, 'dropLocalSession: resource cleanup failed');
  });

  // ONE removal boundary: durable queue work must never outlive its session
  // and become deliverable to a later same-named instance.
  clearResend(session.name, 'session_removed');
  removeSession(session.name);
  cleanupSessionSharedMachineAuthorityOnRemoval(session.name);
}

interface WorkerSessionSyncOutcome extends WorkerSessionSyncRetryOutcome {
  status: WorkerSessionSyncStatus;
  retryable: boolean;
  snapshotComplete: boolean;
  remoteSessionCount?: number;
  remoteSubSessionCount?: number;
  prunedCount?: number;
  syncedCount?: number;
  pendingMissingCount?: number;
  remoteTestDeletedCount?: number;
  skippedMainPrune?: boolean;
  skippedSubSessionPrune?: boolean;
  startupPushAllowedNames?: string[];
  issues?: string[];
}

async function fetchLegacyWorkerSessionSnapshot(
  workerUrl: string,
  serverId: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<WorkerSessionSyncPlanInput | WorkerSessionSyncOutcome> {
  const [sessionRes, subRes] = await Promise.all([
    fetch(`${workerUrl}/api/server/${serverId}/sessions`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    }),
    fetch(`${workerUrl}/api/server/${serverId}/sub-sessions`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    }),
  ]);

  if (!sessionRes.ok) {
    logger.warn({ status: sessionRes.status }, 'syncSessionsFromWorker: legacy sessions fetch failed');
    return {
      ok: false,
      status: WORKER_SESSION_SYNC_STATUS.FAILED,
      retryable: true,
      snapshotComplete: false,
      reason: `sessions_http_${sessionRes.status}`,
    };
  }
  if (!subRes.ok) {
    logger.warn({ status: subRes.status }, 'syncSessionsFromWorker: legacy sub-session fetch failed');
    return {
      ok: false,
      status: WORKER_SESSION_SYNC_STATUS.FAILED,
      retryable: true,
      snapshotComplete: false,
      reason: `sub_sessions_http_${subRes.status}`,
    };
  }

  const data = await sessionRes.json() as { sessions?: unknown };
  const subData = await subRes.json() as { subSessions?: unknown };
  return {
    source: 'legacy',
    sessions: data.sessions,
    subSessions: subData.subSessions,
  };
}

interface WorkerSessionSyncOptions {
  timeoutMs?: number;
}

/** On startup/retry: pull sessions from D1 and populate the local store so restoreFromStore can rebuild runtimes. */
export async function syncSessionsFromWorker(
  workerUrl: string,
  serverId: string,
  token: string,
  options: WorkerSessionSyncOptions = {},
): Promise<WorkerSessionSyncOutcome> {
  try {
    const timeoutMs = options.timeoutMs ?? WORKER_SESSION_SYNC_TIMEOUT_MS;
    const headers = daemonServerAuthHeaders({ serverId, token });
    const snapshotRes = await fetch(`${workerUrl}/api/server/${serverId}/${WORKER_SESSION_SNAPSHOT_ROUTE_SEGMENT}`, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
    });

    let planInput: WorkerSessionSyncPlanInput | WorkerSessionSyncOutcome;
    if (snapshotRes.ok) {
      planInput = { source: 'snapshot', response: await snapshotRes.json() as unknown };
    } else if (snapshotRes.status === 404) {
      logger.warn({ status: snapshotRes.status }, 'syncSessionsFromWorker: snapshot endpoint unavailable; falling back to degraded legacy list sync');
      planInput = await fetchLegacyWorkerSessionSnapshot(workerUrl, serverId, headers, timeoutMs);
    } else {
      let response: unknown;
      try {
        response = await snapshotRes.json() as unknown;
      } catch {
        response = null;
      }
      if (response && typeof response === 'object' && 'complete' in response) {
        planInput = { source: 'snapshot', response };
      } else {
        logger.warn({ status: snapshotRes.status }, 'syncSessionsFromWorker: snapshot fetch failed');
        return {
          ok: false,
          status: WORKER_SESSION_SYNC_STATUS.FAILED,
          retryable: true,
          snapshotComplete: false,
          reason: `session_snapshot_http_${snapshotRes.status}`,
        };
      }
    }
    if ('status' in planInput) {
      return planInput;
    }

    const localSessions = listSessions();
    const plan = buildWorkerSessionSyncPlan(planInput, serverId, localSessions);
    if (plan.status !== WORKER_SESSION_SYNC_STATUS.APPLIED) {
      logger.warn({
        reason: plan.reason,
        issues: plan.issues,
        remoteSessionCount: plan.remoteSessionCount,
        remoteSubSessionCount: plan.remoteSubSessionCount,
      }, 'syncSessionsFromWorker: snapshot degraded; destructive sync and startup push disabled');
    }

    let count = 0;
    for (const s of plan.mainUpserts) {
      const existing = getSession(s.name);
      upsertSession(mergeWorkerSessionSnapshot(existing, s));
      count++;
    }
    let remoteTestDeletedCount = 0;
    if (plan.status === WORKER_SESSION_SYNC_STATUS.APPLIED) {
      await Promise.all([
        ...plan.remoteTestSessions.map(async (session) => {
          if (session.state === 'stopped') return;
          await deleteSessionFromWorker(workerUrl, serverId, token, session.name);
          remoteTestDeletedCount++;
        }),
        ...plan.remoteTestSubSessions.map(async (subSession) => {
          await deleteSubSessionFromWorker(workerUrl, serverId, token, subSession.id);
          remoteTestDeletedCount++;
        }),
      ]);
    }
    logger.info({
      count,
      status: plan.status,
      snapshotComplete: plan.snapshotComplete,
      pendingMissingCount: plan.pendingMissingCount,
      remoteTestDeletedCount,
    }, 'Sessions synced from worker snapshot');
    return {
      ok: plan.status === WORKER_SESSION_SYNC_STATUS.APPLIED,
      status: plan.status,
      retryable: plan.retryable,
      snapshotComplete: plan.snapshotComplete,
      reason: plan.reason,
      remoteSessionCount: plan.remoteSessionCount,
      remoteSubSessionCount: plan.remoteSubSessionCount,
      prunedCount: 0,
      syncedCount: count,
      pendingMissingCount: plan.pendingMissingCount,
      remoteTestDeletedCount,
      skippedMainPrune: plan.pendingMissingCount > 0 || plan.status !== WORKER_SESSION_SYNC_STATUS.APPLIED,
      skippedSubSessionPrune: plan.pendingMissingCount > 0 || plan.status !== WORKER_SESSION_SYNC_STATUS.APPLIED,
      startupPushAllowedNames: plan.startupPushAllowedNames,
      issues: plan.issues,
    };
  } catch (e) {
    logger.warn({ err: e }, 'syncSessionsFromWorker: fetch failed');
    return {
      ok: false,
      status: WORKER_SESSION_SYNC_STATUS.FAILED,
      retryable: true,
      snapshotComplete: false,
      reason: e instanceof Error ? e.message : 'fetch_failed',
    };
  }
}

let workerSessionSyncRetrier: WorkerSessionSyncRetrier | null = null;
let sessionPersistQueue: SessionPersistQueue | null = null;
let unsubscribeCollabQueueSpace: (() => void) | null = null;

function scheduleDaemonStartupBackgroundTask(label: string, task: () => Promise<void>, delayMs = 0): void {
  const timer = setTimeout(() => {
    void task().catch((err) => {
      logger.warn({ err }, `${label} failed`);
    });
  }, delayMs);
  timer.unref?.();
}

let lockServer: InstanceLockHandle | null = null;
let cgroupValidationProbes: CgroupValidationProbeController | null = null;

export interface DaemonStartupFailureDiagnostic {
  reason: string;
  code: string;
  sessionIds: string[];
  residualResources: string[];
}

export function describeDaemonStartupFailure(error: unknown): DaemonStartupFailureDiagnostic {
  const lockError = error as Partial<DaemonInstanceLockError>;
  const owner = lockError.owner;
  const sessions = owner?.sessionIds ?? listSessions().map((session) => session.name);
  const resources = owner?.residualResources
    ?? lockServer?.metadata.residualResources
    ?? sessions.map((sessionId) => `session:${sessionId}`);
  return {
    reason: error instanceof Error ? error.message : String(error),
    code: typeof lockError.code === 'string' ? lockError.code : 'DAEMON_STARTUP_FAILED',
    sessionIds: [...new Set(sessions)].sort(),
    residualResources: [...new Set(resources)].sort(),
  };
}

/** Startup sequence: config → store → memory → sessions → server link */
export async function startup(): Promise<DaemonContext> {
  const augmentedProcessEnv = augmentEnvWithBundledNodeToolchain(process.env);
  if (process.platform === 'win32') {
    for (const key of Object.keys(process.env)) {
      if (key.toUpperCase() === 'PATH' && !(key in augmentedProcessEnv)) {
        delete process.env[key];
      }
    }
  }
  Object.assign(process.env, augmentedProcessEnv);
  // Fork the exec helper FIRST, while the daemon is still small: every later tmux/git/ps
  // spawn is posted to it instead of forking from this (soon multi-GB) process.
  startExecHelper();
  useProcessTreeExecFile(execFileOffMainIdempotent);
  // src/repo is shared with the server image, so it cannot import the helper itself.
  setRepoExecFile({ offMain: execFileOffMain, offMainIdempotent: execFileOffMainIdempotent });
  logger.info({
    version: DAEMON_VERSION,
    buildSha: process.env.IMCODES_BUILD_SHA ?? process.env.GIT_COMMIT ?? process.env.SOURCE_VERSION ?? 'unknown',
    changeId: 'memory-system-1.1-foundations',
  }, 'Daemon starting');
  lockServer = await acquireInstanceLock();
  // Fence session-store writes to the exact process/start token that acquired
  // the daemon lock. This must happen BEFORE loadStore: startup reconciliation
  // can schedule a migration/probe write, and a non-owner must never be able
  // to persist its transient (possibly empty) in-memory view.
  configureSessionStoreWriteAuthority(lockServer.identity, lockServer.metadataPath);
  // Only the process that owns the lock records its start and reads how its predecessor ended: a server-driven
  // upgrade is held back while this process is new or recovering from a crash (see upgrade-readiness.ts).
  const { uncleanPreviousExit } = beginUpgradeReadinessTracking();
  markDaemonProcess();
  cgroupValidationProbes = startDaemonCgroupValidationProbes();
  installDaemonRuntimeDiagnosticsProvider();
  // Captures an initial heap snapshot into the runtime status; subsequent
  // refreshes ride the heartbeat write (no dedicated timer / extra I/O).
  recordDaemonStart({ version: DAEMON_VERSION });

  // Run keepalive backfill in a detached child process so slow systemd/sudo/crontab/
  // schtasks commands can never block config load, event loop, or authority socket.
  if ((process.platform === 'linux' || process.platform === 'win32') && !process.env.VITEST && process.env.NODE_ENV !== 'test') {
    spawnDaemonKeepaliveBackfill();
  }

  const config = await loadConfig();
  logger.info({ config: config.daemon }, 'Config loaded');

  await loadStore();
  // From here the daemon's memory owns sessions.json; in-process refreshes must
  // not replace it with a disk snapshot.
  markSessionStoreAuthoritative();
  logger.info('Session store loaded');
  try {
    const uncleanCaptured = captureUncleanRestartContinuations({
      uncleanPreviousExit,
      sessions: listSessions(),
      activeDispatchSessions: new Set(getTransportQueueStore().listActiveDispatchSessionNames()),
    });
    if (uncleanCaptured.length > 0) {
      logger.info(
        { count: uncleanCaptured.length, sessions: uncleanCaptured.map((c) => c.sessionName) },
        'Captured interrupted active sessions after unclean exit for auto-continue',
      );
    }
  } catch (err) {
    logger.warn({ err }, 'Unclean-exit restart-continuation capture failed');
  }
  updateInstanceLockDiagnostics(lockServer, {
    sessionIds: listSessions().map((session) => session.name),
    residualResources: [
      `instance-lock:${lockServer.socketPath}`,
      ...listSessions().map((session) => (
        session.runtimeType === 'transport' || isTransportAgent(session.agentType)
          ? `transport-session:${session.name}`
          : `terminal-session:${session.name}`
      )),
    ],
  });

  await initTempFileStore();
  logger.info('Temp file store initialized');

  // Rebuild provider routing from persisted transport sessions BEFORE any connectProvider()
  rebuildProviderRoutes();

  await initOnStartup();
  logger.info('Startup cleanup done');
  try {
    const builtinSkillSeedResult = ensureDefaultBuiltinSkills();
    if (builtinSkillSeedResult.seeded.length > 0 || builtinSkillSeedResult.updated.length > 0) {
      publishRuntimeMemoryCacheInvalidation({ kind: 'skill_registry' });
      logger.info(
        { seeded: builtinSkillSeedResult.seeded, updated: builtinSkillSeedResult.updated },
        'Default built-in agent skills seeded',
      );
    }
  } catch (err) {
    logger.warn({ err }, 'Default built-in agent skills seed failed — daemon continues');
  }

  // Initialize file transfer: create upload dir + clean expired files
  await initFileTransfer();
  startCleanupTimer();
  logger.info('File transfer initialized');
  await initializeDirectFileTransfer();
  await initializeLiveControlP2p();

  const useContextStoreWorker = !(process.env.VITEST || process.env.NODE_ENV === 'test');
  if (useContextStoreWorker) {
    // Start the context-store worker BEFORE any context-store-backed warm-load.
    // Regression: the short-ref warm-load used to fire above this point, so a
    // production daemon could open the SQLite store on the main thread before the
    // worker became the single owner. That poisoned the worker-only invariant and
    // showed up later as repeated worker timeouts plus failed short-ref persists.
    getContextStoreClient().start();
    // The worker is now the single long-lived DB owner — let it (not the
    // main-thread connection) run the archive-backfill timer.
    setArchiveBackfillSchedulingEnabled(false);
  }

  // Warm the memory short-ref index so handles injected before this restart
  // still resolve. Resolution is synchronous (it runs inside render paths), so
  // the durable map is read once here rather than per lookup. In production this
  // must wait for the worker owner instead of falling back to an in-process
  // SQLite connection; tests/CLI keep the original in-process path. Best-effort:
  // a cold index only means a handle re-registers on its next injection.
  void (async () => {
    if (useContextStoreWorker) await getContextStoreClient().whenReady();
    if (isMemoryDaemonEnabled()) {
      const { DEFAULT_MATERIALIZATION_INSTANCE_ID, markOrphanedClaimsRecoveredForInstance } = await import('../context/materialization-coordinator.js');
      try {
        const released = await getContextStoreClient()
          .run<number>('releaseOrphanedRunningContextJobs', [[DEFAULT_MATERIALIZATION_INSTANCE_ID], Date.now()]);
        markOrphanedClaimsRecoveredForInstance(DEFAULT_MATERIALIZATION_INSTANCE_ID);
        if (released > 0) {
          logger.info({ released }, 'Released orphaned materialization job claims from prior daemon instance');
        }
      } catch (err) {
        logger.warn({ err }, 'Startup orphan materialization claim recovery failed — will retry on next enabled poll');
      }
    }
    const loaded = await loadMemoryShortRefsFromStore();
    if (loaded > 0) logger.info({ loaded }, 'Memory short-ref index warmed');
  })().catch(() => { /* non-fatal: handles are a pure function of the id */ });

  // Independent opt-in SQLite policy. The writer owns its timer and durable daily progress.
  const { timelineProjection: retentionProjection } = await import('./timeline-projection.js');
  retentionProjection.startRetention();

  // Clean up old timeline files (>7 days) and truncate oversized ones.
  //
  // Both calls walk every JSONL file in ~/.imcodes/timeline. With a backlog
  // of 50–100 oversized sessions (~5 MB each) the synchronous pre-R3 path
  // blocked the daemon main thread for 5–20 s before `ready`. Keep this as
  // delayed background retention so the ServerLink auth/proof window gets
  // first claim on the event loop on session-heavy hosts.
  const runTimelineStartupRetention = async (): Promise<void> => {
    try {
      const start = Date.now();
      await timelineStore.cleanup();
      await timelineStore.truncateAll();
      logger.info({ elapsedMs: Date.now() - start }, 'TimelineStore: startup cleanup + truncateAll completed (background)');
    } catch (err) {
      logger.warn({ err }, 'TimelineStore: startup cleanup/truncateAll background failed');
    }
  };

  // Archive stale local memory projections (recent_summary with no hits after 30 days)
  const runStartupMemoryPruning = async (): Promise<void> => {
    if (!isMemoryDaemonEnabled()) return;
    await yieldToDaemonEventLoop();
    // `pruneLocalMemory` already routes through the worker (in-process fallback
    // when cold), so call it directly — no second client hop needed.
    await pruneLocalMemory(undefined, { protectNewestRecentSummaries: RECENT_SUMMARY_LOCAL_PROTECT_NEWEST });
  };

  const runStartupEmbeddingBackfill = async (): Promise<void> => {
    await yieldToDaemonEventLoop();
    // One-time, low-priority, bounded backfill. Best-effort: the function never
    // throws and quietly no-ops when the embedding model is unavailable.
    const result = await backfillProjectionEmbeddings();
    if (result.filled > 0 || result.remaining > 0) {
      logger.info(result, 'projection embedding backfill completed (background)');
    }
  };

  const creds = await loadCredentials();

  // No fallback: a valid serverId is required for the WS endpoint (/api/server/:id/ws)
  // and for the auth handshake. Without stored credentials from `imcodes bind`, we
  // cannot connect to the CF Worker.
  const workerUrl = creds?.workerUrl;
  const serverId = creds?.serverId ?? '';
  const token = creds?.token ?? '';
  configureSharedContextRuntime(creds ? { workerUrl: workerUrl!, serverId, token } : null);
  if (creds) {
    cleanupAbandonedCapabilityQuarantine();
    try {
      const runtimeConfig = await fetchBackendSharedContextRuntimeConfig({ workerUrl: workerUrl!, serverId, token });
      setContextModelRuntimeConfig(runtimeConfig);
    } catch (err) {
      logger.warn({ err, serverId }, 'shared-context runtime config bootstrap failed');
    }
    // Prime the account-level supervisor runtime so the first decision uses
    // the current primary/backup selection and global instructions even when
    // a session carries an older compatibility snapshot.
    // Fire-and-forget: failure just means the daemon falls through to
    // the snapshot mirror. The WS-reconnect hook below keeps it fresh.
    void (async () => {
      try {
        const [{ getAuthenticatedCapabilityOwner, onAuthenticatedCapabilityOwnerReady }, { triggerAuthenticatedAccountMemorySyncAndImport }] = await Promise.all([
          import('../capability/capability-authorization.js'),
          import('./important-memory-sync.js'),
        ]);
        onAuthenticatedCapabilityOwnerReady((ownerId, authServerId) => {
          if (authServerId !== serverId) return;
          void triggerAuthenticatedAccountMemorySyncAndImport({
            workerUrl: workerUrl!,
            serverId,
            token,
            userId: ownerId,
          });
        });
        const ownerUserId = getAuthenticatedCapabilityOwner(serverId)?.trim();
        if (ownerUserId) {
          await triggerAuthenticatedAccountMemorySyncAndImport({
            workerUrl: workerUrl!,
            serverId,
            token,
            userId: ownerUserId,
          });
        } else {
          const { scheduleImportantMemoryBackgroundSync } = await import('./important-memory-sync.js');
          scheduleImportantMemoryBackgroundSync(500);
        }
      } catch (err) {
        logger.debug({ err, serverId }, 'important-memory startup hook registration skipped');
      }
    })();
    void (async () => {
      try {
        const {
          refreshSupervisorDefaultsCache,
          startSupervisorDefaultsCacheRefresh,
        } = await import('./supervisor-defaults-cache.js');
        await refreshSupervisorDefaultsCache();
        startSupervisorDefaultsCacheRefresh();
      } catch (err) {
        logger.debug({ err }, 'supervisor-defaults-cache: startup prime failed');
      }
    })();
  }

  // Sync sessions from D1 before restoring tmux sessions. A transient
  // DNS/server failure here must not be lifecycle-fatal, but it must also
  // not be one-shot: the retry loop below will keep pulling until a healthy
  // snapshot is applied and then reconcile runtimes.
  let startupWorkerSessionSyncOutcome: WorkerSessionSyncOutcome | null = null;
  if (creds) {
    startupWorkerSessionSyncOutcome = await syncSessionsFromWorker(workerUrl!, serverId, token, {
      timeoutMs: STARTUP_WORKER_SESSION_SYNC_TIMEOUT_MS,
    });
  }

  try {
    await restoreFromStore();
    logger.info('Sessions reconciled');
  } catch (err) {
    // restoreFromStore must NEVER crash the daemon — log and continue.
    // Sessions may not be restored, but daemon stays alive for WS/heartbeat.
    logger.error({ err }, 'restoreFromStore failed — daemon continues without session restore');
  } finally {
    // Done either way: a failed restore has nothing left running that an upgrade could wait for.
    markStartupPhaseDone(DAEMON_STARTUP_PHASE.SESSIONS_RECONCILED);
  }

  // Initialize the command.ack outbox before serverLink connects so any
  // pending acks from a previous process life get flushed on first open.
  try {
    await getDefaultAckOutbox().init();
    logger.info('AckOutbox ready');
  } catch (err) {
    logger.error({ err }, 'AckOutbox init failed — daemon continues (acks will be best-effort)');
  }

  // Do not warm the transformers.js embedding model during daemon startup.
  // On session-heavy hosts the native model load can occupy the Node main
  // thread long enough for ServerLink heartbeat/proof windows to go silent.
  // Semantic recall already lazy-loads the model on first use and falls back
  // safely if the model is unavailable.

  const skillReviewWorker = new LocalSkillReviewWorker();
  const liveContextIngestion = new LiveContextIngestion({
    sourceServerId: serverId || undefined,
    sessionLookup: getSession,
    sessionLister: listSessions,
    skillReviewScheduler: skillReviewWorker,
    shouldIngestTimelineEvent: (event, session) => !isP2pParticipantMemoryNoise(event, session, listP2pRuns()),
    resolveBootstrap: (session) => {
      const latest = getSession(session.name) ?? session;
      if (latest.contextNamespace) {
        return Promise.resolve({
          namespace: latest.contextNamespace,
          diagnostics: latest.contextNamespaceDiagnostics ?? ['namespace:persisted-session'],
          ...(latest.contextRemoteProcessedFreshness ? { remoteProcessedFreshness: latest.contextRemoteProcessedFreshness } : {}),
          ...(latest.contextLocalProcessedFreshness ? { localProcessedFreshness: latest.contextLocalProcessedFreshness } : {}),
          ...(latest.contextRetryExhausted !== undefined ? { retryExhausted: latest.contextRetryExhausted } : {}),
          ...(latest.contextSharedPolicyOverride ? { sharedPolicyOverride: latest.contextSharedPolicyOverride } : {}),
        });
      }
      return resolveTransportContextBootstrap({
        projectDir: latest.projectDir,
        sessionId: latest.name,
        providerId: latest.providerId ?? latest.agentType,
        serverId: serverId || undefined,
        transportConfig: latest.transportConfig ?? {},
        startupMemoryAlreadyInjected: true,
        cloudSkillDocsAlreadyDelivered: true,
      });
    },
    onError: (err, event) => {
      logger.warn({ err, session: event.sessionId, type: event.type }, 'Live context ingestion failed');
    },
  });

  let serverLink: ServerLink | null = null;
  let scheduleServerLinkRestoreBroadcast: (() => void) | null = null;
  if (creds) {
    sessionPersistQueue?.stop();
    sessionPersistQueue = createLifecycleSessionPersistQueue(workerUrl!, serverId, token);
    serverLink = new ServerLink({ workerUrl: workerUrl!, serverId, token, authorizedSessions: listSessions().map((session) => session.name), authorizedSessionsProvider: () => listSessions().map((session) => session.name) });
    initializeCronRuntime(serverLink);
    const capabilityBlobClient = createCapabilityBlobHttpClient({
      serverId,
      loadCredentials: async () => ({ serverId, token, workerUrl: workerUrl! }),
    });
    const capabilitySourceConvergenceStore = new CapabilitySourceConvergenceStore();
    const capabilityServicesByOwner = new Map<string, DaemonCapabilityServiceAdapter>();
    const capabilitySyncServicesByOwner = new Map<string, CapabilitySyncService>();
    const disconnectSecurityCleanup = createServerLinkDisconnectSecurityHandler({
      serverId,
      capabilityServicesByOwner,
      capabilitySyncServicesByOwner,
    });
    setOwnerAuthorityScrubHook((rootSessionName, usedAuthority) => {
      scrubTransportRuntimeOwnerAuthorityForTree(rootSessionName, usedAuthority);
      try {
        getTaskPairStore().evictInMemoryOwnerAuthority(usedAuthority);
      } catch {
        // Task-pair store may not be open in minimal lifecycle harnesses.
      }
    });
    setServerLinkDisconnectSecurityHandler(() => {
      disconnectSecurityCleanup();
      clearAllDaemonTurnAuthoritiesOnDisconnect({
        scrubTransportRuntimes: scrubTransportRuntimeTurnAuthorities,
        scrubResendQueues: scrubResendQueueTurnAuthorities,
        clearTaskPairAuthorities: () => {
          try {
            getTaskPairStore().clearInMemoryPrivateAuthorities();
          } catch {
            // Task-pair store may not be open in minimal lifecycle harnesses.
          }
        },
      });
      closeDaemonPortForwards('server_link_disconnected');
      getActiveExternalMcpHost()?.cancelInflight();
      cancelPendingCollabDrainRetry();
    });
    const capabilitySyncServiceForOwner = (ownerId: string): CapabilitySyncService => {
      let service = capabilitySyncServicesByOwner.get(ownerId);
      if (!service) {
        const runtime = createCapabilitySyncRuntime({
          ownerId,
          serverId,
          blobClient: capabilityBlobClient,
          convergenceStore: capabilitySourceConvergenceStore,
        });
        service = new CapabilitySyncService({
          ownerId,
          serverId,
          loadSkillContent: runtime.loadSkillContent,
          publishSkill: runtime.publishSkill,
          reconcileSkill: runtime.reconcileSkill,
          send: (frame) => serverLink!.send(frame),
        });
        capabilitySyncServicesByOwner.set(ownerId, service);
      }
      return service;
    };
    const capabilityOperationHandler = new CapabilityOperationHandler({
      isFullDaemon: true,
      serverId,
      serviceForOwner: (ownerId) => {
        let service = capabilityServicesByOwner.get(ownerId);
        if (!service) {
          service = new DaemonCapabilityServiceAdapter({
            ownerId,
            serverId,
            conversationIdentity: `imcodes-server-capability:${serverId}`,
          });
          capabilityServicesByOwner.set(ownerId, service);
        }
        return service;
      },
      send: (frame) => serverLink!.send(frame),
      blobClient: capabilityBlobClient,
      convergenceStore: capabilitySourceConvergenceStore,
      onBlobUploadFailure: (failure) => {
        logger.warn({
          capabilityId: failure.capabilityId,
          versionId: failure.versionId,
          readiness: failure.readiness,
          errorCode: failure.errorCode,
        }, 'Capability source blob upload failed closed');
      },
    });
    if (capabilityCandidateCleanupTimer) clearInterval(capabilityCandidateCleanupTimer);
    capabilityCandidateCleanupTimer = setInterval(() => {
      void capabilityOperationHandler.cleanupExpiredCandidates().catch((error) => {
        logger.warn({ error }, 'Expired capability candidate cleanup failed closed');
      });
    }, 60_000);
    capabilityCandidateCleanupTimer.unref?.();
    serverLink.onOpen(() => {
      void capabilityOperationHandler.replayPending().catch((error) => {
        logger.warn({ error }, 'Capability operation outbox replay failed');
      });
    });
    if (!isUnderTestRunner() || process.env[EXTERNAL_MCP_ENV_DIR_OVERRIDE] !== undefined) {
      void getActiveExternalMcpHost()?.stop().catch(() => {});
      const externalMcpHost = new ExternalMcpHost({
        send: (frame) => serverLink!.trySend(frame),
      });
      setActiveExternalMcpHost(externalMcpHost);
      externalMcpHost.start();
      serverLink.onOpen(() => {
        externalMcpHost.publishCatalogNow();
      });
    }
    const capabilitySyncHandler = new CapabilitySyncFrameHandler({
      serviceForOwner: capabilitySyncServiceForOwner,
      requestFullSnapshot: () => serverLink!.send({ type: CAPABILITY_SYNC_MSG.REQUEST }),
      onError: (error, context) => {
        if (context.ownerId) clearCapabilityAuthorizationKeys(context.ownerId, serverId);
        else {
          for (const ownerId of capabilitySyncServicesByOwner.keys()) {
            clearCapabilityAuthorizationKeys(ownerId, serverId);
          }
        }
        // Logged under `err` so pino's error serializer runs. Under a plain
        // `error` key the Error's `message` and `stack` are non-enumerable and
        // are silently dropped, leaving only own properties like `code` — which
        // is how a Windows fleet spent hours emitting this warning every 30s
        // with no indication of what actually failed.
        logger.warn({ err: error, ...context }, 'Capability synchronization failed closed');
      },
    });
    // Heal the exact loss window observed on deck_sub_26624c1t: an
    // authoritative `session.state: idle` emitted while the ServerLink socket
    // was down is silently dropped (control-plane, no replay), leaving the
    // server + every browser rendering the session "working" forever. After
    // each RE-connect, re-broadcast every transport session's current state.
    serverLink.onOpen(() => {
      void getMiniAppsRuntimeManager()?.notifyServerLinkOpen();
    });
    setServerLinkReconnectResyncHandler(() => {
      resyncTransportSessionStatesAfterLinkRestore();
      sessionPersistQueue?.flushOnReconnect();
      void reconcileDurableTransportQueues();
      void drainPendingCollabOnReconnect(serverLink ?? null);
      // Sub-sessions need the same treatment.
      //
      // The server drops its `activeSubSessions` map when the daemon socket
      // closes, and only `subsession.sync` refills it — which this restore
      // broadcast sends, and which was wired to daemon STARTUP alone, so a
      // socket blip left the map empty for the rest of the process's life.
      //
      // What that costs is the fast in-memory authorization and the runtime
      // metadata: `verifySessionOwnership` still falls back to a `sub_sessions`
      // DB lookup with retries, so subscribes are NOT rejected outright. An
      // earlier version of this comment claimed they were and blamed the
      // sub-session streaming failure on it. That was wrong — the real cause
      // was `subsession.rebuild_all` exceeding the outbound WS cap and throwing
      // out of an effect, which cancelled the subscribe effects behind it. The
      // resync here is still worth doing (it restores the memory authorization
      // path, repairs missing or stale DB rows, and re-sends state/queue
      // snapshots), but it is a robustness fix, not that bug's fix.
      scheduleServerLinkRestoreBroadcast?.();
    });
    // Remote control on a normal Windows daemon. The host advertises
    // `installable` on any Windows x64 daemon and the capability itself only
    // once the signed native worker has been downloaded and verified, so a
    // machine that cannot serve it never claims it can.
    unsubscribeCollabQueueSpace?.();
    unsubscribeCollabQueueSpace = onTransportQueueSpaceAvailable(() => {
      if (serverLink) {
        void drainPendingCollabOnReconnect(serverLink);
      }
    });
    const link = serverLink;
    setDaemonRemoteDesktop(new DaemonRemoteDesktop({
      send: (message) => link.send(message as never),
      onCapabilityChange: () => link.refreshDaemonCapabilities(),
    }));
    void refreshDaemonRemoteDesktop();
    serverLink.onMessage((msg) => {
      const type = msg && typeof msg === 'object' && 'type' in msg ? (msg as { type?: unknown }).type : undefined;
      if (type === CAPABILITY_OPERATION_MSG.INSTALL
        || type === CAPABILITY_OPERATION_MSG.CONFIRM
        || type === CAPABILITY_OPERATION_MSG.CANCEL
        || type === CAPABILITY_OPERATION_MSG.AUTHORIZE
        || type === CAPABILITY_OPERATION_MSG.COMMIT_ACK
        || type === CAPABILITY_OPERATION_MSG.COMMIT_ABORT
        || type === CAPABILITY_OPERATION_MSG.MANAGE
        || type === CAPABILITY_OPERATION_MSG.MANAGE_ACK
        || type === CAPABILITY_SYNC_MSG.BLOB_CAPABILITY) {
        void capabilityOperationHandler.handle(msg).catch((error) => {
          logger.warn({ error, type }, 'Capability operation handler failed closed');
        });
        return;
      }
      if (type === CAPABILITY_SYNC_MSG.SNAPSHOT
        || type === CAPABILITY_SYNC_MSG.DELTA
        || type === CAPABILITY_SYNC_MSG.TOMBSTONE
        || type === CAPABILITY_SYNC_MSG.AUTHORITY) {
        void capabilitySyncHandler.handle(msg);
        return;
      }
      if (type === COLLAB_WS_MSG.DELIVER) {
        void handleCollabDeliverFrame(msg, serverLink!);
        return;
      }
      if (type === COLLAB_WS_MSG.HISTORY_REQUEST) {
        void handleCollabHistoryRequestFrame(msg, serverLink!);
        return;
      }
      if (type === QUICK_COLLAB_WS_MSG.DELIVER) {
        void handleQuickCollabDeliverFrame(msg, serverLink!);
        return;
      }
      if (type === QUICK_COLLAB_WS_MSG.OUTBOUND) {
        handleQuickCollabOutboundFrame(msg);
        return;
      }
      if (type === QUICK_COLLAB_WS_MSG.MIRROR_REPLY) {
        handleQuickCollabMirrorReplyFrame(msg);
        return;
      }
      if (type === QUICK_COLLAB_WS_MSG.AGENTS_UPDATED) {
        handleQuickCollabAgentsUpdatedFrame(msg);
        return;
      }
      if (type === QUICK_COLLAB_WS_MSG.THREAD_CLOSED) {
        handleQuickCollabThreadClosedFrame(msg);
        return;
      }
      if (type === QUICK_COLLAB_VOTE_WS_MSG) {
        handleQuickCollabVoteUpdatedFrame(msg);
        return;
      }
      if (type === ADVISORY_COUNCIL_WIRE_MSG.APPLY_REQUEST) {
        void handleAdvisoryCouncilWsApplyRequest(msg as Record<string, unknown>);
        return;
      }
      if (type === ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ACK_REQUEST) {
        void handleAdvisoryCouncilDriftAckRequest(msg as Record<string, unknown>);
        return;
      }
      if (isMiniAppsWsRpcFrame(msg as Record<string, unknown>)) {
        void handleMiniAppsWsRpcRequest(msg as Record<string, unknown>);
        return;
      }
      if (type === QUICK_COLLAB_ADD_APPROVAL_WS_MSG) {
        handleQuickCollabAddApprovalUpdatedFrame(msg);
        return;
      }
      handleWebCommand(msg, serverLink!);
    });
    setAdvisoryCouncilOrgBindingPredicate((sessionName, session) => {
      const currentServerId = serverLink?.getServerId();
      if (currentServerId && isSessionBoundToLocalOrgUnit(sessionName, session, currentServerId)) {
        return true;
      }
      const tc = session?.transportConfig;
      if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
        const raw = (tc as Record<string, unknown>).orgUnitId;
        return typeof raw === 'string' && raw.trim().length > 0;
      }
      return false;
    });
    setAdvisoryCouncilDriftRuntimeHooks({
      onCompaction: (sessionKey, opts) => {
        void defaultAdvisoryCouncilDriftWatchdog.onCompaction(sessionKey, opts);
      },
      onSubstantiveTurn: (sessionKey, opts) => {
        defaultAdvisoryCouncilDriftWatchdog.recordSubstantiveTurn(sessionKey, opts);
      },
      onTurnFailure: (sessionKey, opts) => {
        void defaultAdvisoryCouncilDriftWatchdog.onTurnFailure(sessionKey, opts);
      },
      onToolSuccess: (sessionKey, opts) => {
        defaultAdvisoryCouncilDriftWatchdog.resetConsecutiveFailures(sessionKey, opts);
      },
      onHumanMessage: (sessionKey, opts) => {
        defaultAdvisoryCouncilDriftWatchdog.recordHumanMessage(sessionKey, opts);
      },
    });
    timelineEmitter.on((event) => {
      if (event.hidden || event.type !== 'user.message') return;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (
        String(event.source) === ADVISORY_COUNCIL_L1_SOURCE
        || payload.source === ADVISORY_COUNCIL_L1_SOURCE
        || payload.originSource === ADVISORY_COUNCIL_L1_SOURCE
      ) return;
      if (payload.automated === true || payload.automation === true) return;
      const origin = typeof payload.origin === 'string' ? payload.origin : '';
      if (origin === 'cron' || origin === 'task_pair' || origin === 'delegation' || origin === ADVISORY_COUNCIL_L1_SOURCE) return;
      defaultAdvisoryCouncilDriftWatchdog.recordHumanMessage(event.sessionId, {
        source: typeof payload.source === 'string' ? payload.source : event.source,
        now: event.ts,
      });
    });
    serverLink.onBinaryMessage((data) => {
      handleTcpTunnelBinaryFrame(data, serverLink!);
    });

    // Expose to the global error handlers in src/index.ts so uncaught
    // exceptions can be surfaced to browsers via daemon.error broadcasts.
    (globalThis as typeof globalThis & {
      __imcodesGlobalServerLink?: ServerLink;
    }).__imcodesGlobalServerLink = serverLink;

    // Broadcast cached repo detections after connect so browsers that missed
    // the initial repo.detected push (e.g. connected late, reconnected) get the data.
    //
    // Now that a reconnect also schedules this, a flapping link would otherwise
    // stack one pending broadcast per reconnect and replay the whole session
    // list several times over. Keep at most one armed: the newest reconnect is
    // the one whose state is worth sending.
    let restoreBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
    scheduleServerLinkRestoreBroadcast = () => {
      if (restoreBroadcastTimer) clearTimeout(restoreBroadcastTimer);
      const timer = setTimeout(() => {
        restoreBroadcastTimer = null;
        if (!serverLink) return;
        for (const session of listSessions()) {
          const dir = session.projectDir;
          if (!dir) continue;
          const cacheKey = RepoCache.buildKey(dir, 'detect');
          const cached = repoCache.get(cacheKey);
          if (cached) {
            try { serverLink.send({ type: 'repo.detected', projectDir: dir, context: cached }); } catch { /* ignore */ }
          }
        }
        // Re-broadcast active P2P runs so browsers get state after reconnect
        for (const run of listP2pRuns()) {
          if (P2P_TERMINAL_RUN_STATUSES.has(run.status)) continue;
          try { serverLink.send({ type: 'p2p.run_save', run: serializeP2pRun(run) }); } catch { /* ignore */ }
        }
        void drainPendingCollabOnReconnect(serverLink ?? null);
        void drainPendingQuickCollabMessages();
        void getActiveChannelPluginManager()?.sync();
        void (async () => {
          try {
            const [{ getAuthenticatedCapabilityOwner }, { scheduleImportantMemoryBackgroundSync, triggerAuthenticatedAccountMemorySyncAndImport }] = await Promise.all([
              import('../capability/capability-authorization.js'),
              import('./important-memory-sync.js'),
            ]);
            const ownerUserId = getAuthenticatedCapabilityOwner(serverId)?.trim();
            if (ownerUserId && workerUrl && token) {
              void triggerAuthenticatedAccountMemorySyncAndImport({
                workerUrl,
                serverId,
                token,
                userId: ownerUserId,
              });
            } else {
              scheduleImportantMemoryBackgroundSync(500);
            }
          } catch {
            // Non-fatal reconnect sync.
          }
        })();
        // Re-sync all sub-sessions (including idle ones) so server DB and
        // frontend stay in sync. The previous `state === 'running'` filter
        // left idle sub-sessions with `state: 'unknown'` in the web sidebar
        // after WS reconnect, which rendered as a stuck gray dot that only
        // flipped to the correct color when the next live state transition
        // happened — sometimes never, for genuinely-quiet sessions.
        // Only skip terminal states that should have been cleaned up already.
        for (const session of listSessions()) {
          if (!session.name.startsWith('deck_sub_')) continue;
          if (session.state === 'stopped') continue;
          const sessionType = typeof session.agentType === 'string' && session.agentType ? session.agentType : null;
          if (!sessionType) {
            logger.warn({ sessionName: session.name }, 'Skipping subsession.sync during lifecycle restore without agentType');
            continue;
          }
          const id = session.name.slice('deck_sub_'.length);
          const incognito = isIncognitoSession(session);
          if (incognito && typeof serverLink.supportsIncognitoSessions === 'function' && !serverLink.supportsIncognitoSessions()) {
            continue;
          }
          const transportRuntime = getTransportRuntime(session.name);
          try {
            serverLink.send({
              type: 'subsession.sync',
              id,
              ...(incognito ? { incognito: true } : {}),
              sessionInstanceId: session.sessionInstanceId ?? null,
              runtimeEpoch: session.runtimeEpoch ?? null,
              // Including state here fixes "sidebar sub-session dot stuck
              // gray after reconnect" — see buildSubSessionSync for the
              // equivalent fix on the regular sync path.
              state: session.state ?? null,
              sessionType,
              cwd: session.projectDir || null,
              label: session.label ?? null,
              ccSessionId: incognito ? null : (session.ccSessionId ?? null),
              geminiSessionId: incognito ? null : (session.geminiSessionId ?? null),
              parentSession: session.parentSession ?? null,
              ccPresetId: session.ccPreset ?? null,
              description: session.description ?? null,
              runtimeType: session.runtimeType ?? null,
              providerId: session.providerId ?? null,
              providerSessionId: incognito ? null : (session.providerSessionId ?? null),
              qwenModel: session.qwenModel ?? null,
              qwenAuthType: session.qwenAuthType ?? null,
              qwenAvailableModels: session.qwenAvailableModels ?? null,
              codexAvailableModels: session.codexAvailableModels ?? null,
              requestedModel: session.requestedModel ?? null,
              activeModel: session.activeModel ?? session.modelDisplay ?? null,
              modelDisplay: session.modelDisplay ?? null,
              planLabel: session.planLabel ?? null,
              ...(() => {
                const pq = pruneExpiredSessionQuotaFields({
                  quotaLabel: session.quotaLabel ?? null,
                  quotaUsageLabel: session.quotaUsageLabel ?? null,
                  quotaMeta: session.quotaMeta ?? null,
                });
                // Omit expired windows rather than serializing null so the server
                // never interprets local expiry as an explicit clear.
                if (pq.allExpired) {
                  return pq.quotaUsageLabel !== null ? { quotaUsageLabel: pq.quotaUsageLabel } : {};
                }
                return {
                  quotaLabel: pq.quotaLabel,
                  quotaUsageLabel: pq.quotaUsageLabel,
                  quotaMeta: pq.quotaMeta,
                  ...((pq.hadExpiredWindows || session.quotaPruned === true) ? { quotaPruned: true } : {}),
                };
              })(),
              codexCreditsBalance: session.codexCreditsBalance ?? null,
              codexCreditsHasCredits: session.codexCreditsHasCredits ?? null,
              codexCreditsUnlimited: session.codexCreditsUnlimited ?? null,
              effort: session.effort ?? null,
              transportConfig: session.transportConfig ?? null,
              supervisionHeartbeat: getSupervisionHeartbeatProjectionForWire(session.name) ?? null,
              ...(transportRuntime ? buildTransportQueueSnapshotPayload(session.name, 'lifecycle') : {}),
            });
          } catch { /* ignore */ }
        }
        try {
          serverLink.send(buildGlobalTaskFleetSnapshotPayload());
        } catch { /* ignore */ }
      }, 3_000); // delay to ensure WS auth handshake completes first
      restoreBroadcastTimer = timer;
      timer.unref?.();
    };
  }

  // Wire session events → ServerLink so the browser sees them
  setSessionEventCallback((event, session, state) => {
    if (!serverLink) return;
    try { serverLink.send({ type: 'session_event', event, session, state }); } catch { /* not connected */ }
    void buildSessionList().then((sessions) => {
      try {
        serverLink.send({
          type: 'session_list',
          daemonVersion: serverLink.daemonVersion,
          sessions,
          taskPairEngineEnvDisabled: isTaskPairEngineDisabledByDeploymentEnv(),
        });
      } catch { /* not connected */ }
    });

    // Background repo detection on session start
    if (event === 'started') {
      const record = getSession(session);
      const projectDir = record?.projectDir;
      if (projectDir) {
        const cacheKey = RepoCache.buildKey(projectDir, 'detect');
        const cached = repoCache.get(cacheKey);
        if (!cached) {
          detectRepo(projectDir)
            .then((context) => {
              repoCache.set(cacheKey, context, projectDir, context.status !== 'ok');
              try { serverLink!.send({ type: 'repo.detected', projectDir, context }); } catch { /* not connected */ }
              logger.debug({ projectDir, status: context.status }, 'Background repo detection complete');
            })
            .catch((err) => {
              logger.warn({ err, projectDir }, 'Background repo detection failed');
            });
        }
      }
    }
  });

  registerTreeSessionActivityProbe((sessionName) => {
    const rt = getTransportRuntime(sessionName);
    const rtStatus = rt?.getStatus();
    if (rt && ((rtStatus !== undefined && rtStatus !== 'idle' && rtStatus !== 'error') || rt.sending || rt.pendingCount > 0)) return true;
    if (getResendCount(sessionName) > 0) return true;
    if (hasInFlightTaskPairMessageForSession(sessionName)) return true;
    return false;
  });

  // Wire timeline idle events → P2P orchestrator + queued message drain (covers all agent types: CC, codex, gemini, etc.)
  timelineEmitter.on((e) => {
    // A link-restore resync re-states what the daemon already knew so the server
    // and browsers can catch up. It is NOT a fresh idle transition: running the
    // side effects below for it made every reconnect drain the queue of every
    // transport session at once, delivering messages that had been queued for
    // days and flooding the user with notifications. Remote consumers still get
    // the event; local listeners must ignore it.
    if (e.type === 'session.state' && isServerLinkResyncStatePayload(e.payload)) return;
    // Reject stale process activityEpoch idle transitions BEFORE quick-collab
    // observes them, so a delayed idle from an earlier turn can never close a
    // newly started quick-collab turn or emit a partial reply.
    let staleProcessIdle = false;
    let resolvedExpectedEpoch: number | null | undefined = undefined;
    if (e.type === 'session.state' && (e.payload as Record<string, unknown>).state === 'idle') {
      const trackedEpoch = readTimelineEventActivityEpoch(e);
      const payloadObj = e.payload as { activityEpoch?: unknown } | undefined;
      const hasPayloadEpoch = payloadObj !== undefined
        && Object.prototype.hasOwnProperty.call(payloadObj, 'activityEpoch')
        && (typeof payloadObj.activityEpoch === 'number' || payloadObj.activityEpoch === null);
      if (trackedEpoch !== undefined || hasPayloadEpoch) {
        resolvedExpectedEpoch = trackedEpoch !== undefined
          ? trackedEpoch
          : (payloadObj?.activityEpoch as number | null);
        staleProcessIdle = readProcessSharedMachineActivityEpoch(e.sessionId) !== resolvedExpectedEpoch;
      }
    }
    if (!staleProcessIdle) {
      handleQuickCollabTimelineEvent(e);
    }
    liveContextIngestion.handleTimelineEvent(e);
    if (e.type === 'session.state') {
      const state = (e.payload as Record<string, unknown>).state;
      if (state === 'idle') {
        if (resolvedExpectedEpoch !== undefined) {
          if (staleProcessIdle) {
            return;
          }
          notifySessionIdle(e.sessionId);
          releaseProcessSharedMachineAuthority(e.sessionId, { expectedActivityEpoch: resolvedExpectedEpoch });
        } else {
          notifySessionIdle(e.sessionId);
          // The turn is over: a participant's machine-authority window on a process session ends here.
          releaseProcessSharedMachineAuthority(e.sessionId);
        }
        void drainQueue(e.sessionId);
      } else if (state === 'error' || state === 'stopped') {
        releaseProcessSharedMachineAuthority(e.sessionId, { forceSettle: true });
      }
    }
  });
  peerAuditService.init();

  const backfillLiveContextFromTimeline = async (): Promise<void> => {
    if (!isMemoryDaemonEnabled()) return;
    const startedAt = Date.now();
    let sessionsSeen = 0;
    let sessionsBackfilled = 0;
    for (const session of listSessions()) {
      sessionsSeen += 1;
      if (sessionsSeen > 1) await yieldToDaemonEventLoop();
      // SQLite projection is the sole chat-history read source — no JSONL
      // `read()` fallback. That synchronous main-thread read was an event-loop
      // saturation amplifier under load (and JSONL is now write/backup-only).
      // Startup backfill is best-effort: if the projection is briefly
      // unavailable for a session, skip it — live ingestion plus the
      // self-healing projection worker will catch it up.
      let history: Awaited<ReturnType<typeof timelineStore.readPreferred>> = [];
      try {
        history = await timelineStore.readPreferred(session.name, { limit: 100 });
      } catch (err) {
        logger.warn({ err, session: session.name }, 'Startup backfill: projection read failed; skipping session (no JSONL fallback)');
        continue;
      }
      if (history.length === 0) continue;
      sessionsBackfilled += 1;
      try {
        await liveContextIngestion.backfillSessionFromEvents(session.name, history);
      } catch (err) {
        if (isMemoryDisabledError(err)) {
          logger.debug({ err, session: session.name }, 'Shared-context timeline backfill skipped: daemon memory disabled');
          return;
        }
        logger.warn({ err, session: session.name }, 'Shared-context timeline backfill failed');
      }
      if (sessionsBackfilled % STARTUP_CONTEXT_BACKFILL_PAUSE_EVERY === 0) {
        await pauseDaemonBackgroundWork(STARTUP_CONTEXT_BACKFILL_PAUSE_MS);
      } else {
        await yieldToDaemonEventLoop();
      }
    }
    logger.info(
      { sessionsSeen, sessionsBackfilled, elapsedMs: Date.now() - startedAt },
      'Shared-context startup timeline backfill completed (background)',
    );
  };
  let pushLocalSessionsToWorkerOnStartup: (() => Promise<void>) | null = null;

  // Wire session persist → D1 via Worker API
  if (creds) {
    setSessionPersistCallback(async (record, name, opts) => {
      if (serverLink) {
        if (record) maybeSyncCanonicalProjectForSession(record, serverLink);
        void syncActiveProjectSubscriptions(serverLink).catch(() => {});
      }
      const queue = sessionPersistQueue;
      if (queue) {
        await createLifecycleSessionPersistCallback(queue)(record, name, opts);
        return;
      }
      if (record) {
        await persistSessionToWorker(workerUrl!, serverId, token, name, record);
      } else {
        await deleteSessionFromWorker(workerUrl!, serverId, token, name);
      }
    });

    // Push all active sessions from local store to DB on startup.
    // Covers the case where DB was cleared while the daemon was running
    // (or route was misconfigured and persists silently failed).
    //
    // F1 fix (audit cae1de69-826) — per-entry try/catch + warn-continue.
    // Previously the loop ran `await persistSessionToWorker(...)` with no
    // try/catch; after the session-group-clone PR (cf7d8196) made
    // `persistSessionToWorker` throw on non-2xx / fetch failure, ANY
    // single push failure (server 5xx, network blip, DB conflict) would
    // abort the entire bootstrap function BEFORE `autoReconnectProviders`
    // (~200 lines later) had a chance to run. The end result was a
    // "half-started zombie" daemon with the WS up but no transport
    // runtimes restored, which directly produced the "bot stays asleep,
    // no SDK output" symptom reported by the user.
    //
    // Worker DB sync is a remote-visibility concern, not a local-runtime
    // dependency. It must NEVER block transport runtime recovery.
    pushLocalSessionsToWorkerOnStartup = async (): Promise<void> => {
      await runTrustedStartupSessionPush({
        workerUrl: workerUrl!,
        serverId,
        token,
        syncOutcome: startupWorkerSessionSyncOutcome,
        queue: sessionPersistQueue,
      });
    };
    scheduleDaemonStartupBackgroundTask(
      'initial processed-context replication',
      async () => {
        await replicatePendingProcessedContext({ workerUrl: workerUrl!, serverId, token });
      },
      STARTUP_CONTEXT_REPLICATION_DELAY_MS,
    );
  }

  async function persistBinding(platform: string, channelId: string, botId: string, bindingType: string, target: string): Promise<boolean> {
    if (!workerUrl || !serverId || !token) return false;
    try {
      const res = await fetch(`${workerUrl}/api/server/${serverId}/bindings`, {
        method: 'POST',
        headers: daemonServerAuthHeaders({ serverId, token }, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ platform, channelId, botId, bindingType, target }),
      });
      if (!res.ok) {
        logger.warn({ status: res.status, platform, channelId }, 'persistBinding: worker returned error');
        return false;
      }
      return true;
    } catch (e) {
      logger.warn({ err: e, platform, channelId }, 'persistBinding: fetch failed');
      return false;
    }
  }

  async function removeBinding(platform: string, channelId: string, botId: string): Promise<boolean> {
    if (!workerUrl || !serverId || !token) return false;
    try {
      const res = await fetch(`${workerUrl}/api/server/${serverId}/bindings`, {
        method: 'DELETE',
        headers: daemonServerAuthHeaders({ serverId, token }, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ platform, channelId, botId }),
      });
      if (!res.ok) {
        logger.warn({ status: res.status, platform, channelId }, 'removeBinding: worker returned error');
        return false;
      }
      return true;
    } catch (e) {
      logger.warn({ err: e, platform, channelId }, 'removeBinding: fetch failed');
      return false;
    }
  }

  function sendSessionEvent(event: 'started' | 'stopped' | 'error', session: string, state: string): void {
    if (!serverLink) return;
    try {
      serverLink.send({ type: 'session_event', event, session, state });
    } catch (e) {
      logger.warn({ err: e, event, session }, 'Failed to send session event');
    }
  }

  // Forward all timeline events to connected browsers via ServerLink.
  // Dedup by eventId so history replays (daemon restart, JSONL rotation) don't
  // re-send events that browsers already received.
  if (serverLink) {
    const forwardTimelineEvent = createTimelineForwarder({
      serverLink,
      listSessions,
      getLastAssistantText,
      shouldSuppressIdlePush: shouldSuppressSessionIdlePush,
    });
    timelineEmitter.on(forwardTimelineEvent, { includeUserDeleted: true });
  }

  if (serverLink) {
    startLifecycleChannelPluginManager({
      workerUrl: workerUrl!,
      serverId,
      token,
      sendWs: (m) => { try { serverLink?.send(m); } catch { /* ignore */ } },
      fallbackSendToSession: (sessionName, text) => sendExternalMessageToSession(sessionName, text),
      listSessions: () => listSessions().map((s) => ({ name: s.name, label: s.label, state: s.state })),
      persistBinding,
      removeBinding,
    });
  }
  // Set up router context so inbound chat messages can be dispatched to routeMessage
  if (serverLink) {
    setRouterContext({
      sendOutbound: async (channelId, platform, botId, content) => {
        if (!workerUrl || !token) {
          logger.warn({ platform, channelId }, 'sendOutbound: no worker credentials');
          return;
        }
        try {
          const res = await fetch(`${workerUrl}/api/outbound`, {
            method: 'POST',
            headers: daemonServerAuthHeaders({ serverId, token }, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ platform, botId, channelId, content }),
          });
          if (!res.ok) {
            logger.warn({ status: res.status, platform, channelId }, 'sendOutbound: worker returned error');
          }
        } catch (e) {
          logger.warn({ err: e, platform, channelId }, 'sendOutbound failed');
        }
      },
      sendToSession: sendExternalMessageToSession,
      persistBinding,
      removeBinding,
    });
  }

  // Start local hook server — agents POST here via CC hooks / notify plugins.
  // Port is auto-discovered (saved across restarts); hook scripts are rewritten with actual port.
  const hookResult = await startHookServer((payload) => {
    if (!serverLink) return;
    try {
      const sessions = listSessions();
      const record = sessions.find((s) => s.name === payload.session);
      const display = resolvePushDisplayContext(payload.session, sessions);
      if (payload.event === 'idle') {
        // Hooks are one of the idle observation paths; reconcile the durable
        // queue even when this particular runtime missed the in-process edge.
        void reconcileDurableTransportQueues();
        // Shell/script sessions are always "idle" — skip to avoid noise
        if (record?.agentType === 'shell' || record?.agentType === 'script') return;
        if (shouldSuppressSessionIdlePush(payload.session, record)) return;
        // notifySessionIdle is handled by the unified timeline listener below
        // Include last assistant text for push notification context
        void getLastAssistantText(payload.session).then((lastText) => {
          serverLink.send({
            type: 'session.idle',
            session: payload.session,
            project: display.project,
            agentType: payload.agentType,
            ...(lastText ? { lastText } : {}),
            ...(display.label ? { label: display.label } : {}),
            ...(display.parentLabel ? { parentLabel: display.parentLabel } : {}),
          });
        }).catch(() => {
          serverLink.send({
            type: 'session.idle',
            session: payload.session,
            project: display.project,
            agentType: payload.agentType,
            ...(display.label ? { label: display.label } : {}),
            ...(display.parentLabel ? { parentLabel: display.parentLabel } : {}),
          });
        });
      } else if (payload.event === 'notification') {
        serverLink.send({
          type: 'session.notification',
          session: payload.session,
          project: display.project,
          agentType: record?.agentType ?? '',
          title: payload.title,
          message: payload.message,
          ...(display.label ? { label: display.label } : {}),
          ...(display.parentLabel ? { parentLabel: display.parentLabel } : {}),
        });
      } else if (payload.event === 'tool_start') {
        serverLink.send({ type: 'session.tool', session: payload.session, tool: payload.tool });
      } else if (payload.event === 'tool_end') {
        serverLink.send({ type: 'session.tool', session: payload.session, tool: null });
      }
    } catch { /* not connected */ }
  }, {
    // Memory MCP children receive this same daemon-owned ServerLink id in
    // their sanitized environment. Supplying it independently here lets the
    // hook accept legacy daemon-local namespaces without trusting a
    // child-provided server id or waiting for capability authority hydration.
    memoryMcpServerId: serverId || undefined,
    // The daemon owns this listener for the whole process lifetime, so an
    // unexpected loss must self-heal (rebind + republish authority) instead of
    // leaving the machine with no hook endpoint until a full daemon restart.
    rebindOnListenerLoss: true,
  });
  hookServer = hookResult.server;
  if (serverLink) initializeCronRuntime(serverLink);
  startCronPreCheckCallbackSweeper();
  void initializeMiniAppsRuntime().startAutoStartApps().catch((e) => {
    logger.warn({ err: e }, 'Mini-apps auto-start failed');
  });
  // Rewrite all CC hook scripts with the actual port (may differ from last run)
  await setupCCHooks().catch((e) => logger.warn({ err: e }, 'CC hook setup failed'));

  setTransportSessionRestoredCallback((sessionName) => {
    supervisionAutomation.applyPersistedSnapshot(sessionName);
  });
  setSessionInfoModelSyncCallback((sessionName) => {
    if (!serverLink) return;
    void pushSessionModelProjection(serverLink, sessionName);
  });
  // Coalesce schedule transitions into the existing session snapshot channels.
  // The browser ticks locally; only a new deadline/state causes daemon traffic.
  setSupervisionHeartbeatProjectionListener(createSupervisionHeartbeatProjectionSyncHandler({
    getServerLink: () => serverLink,
    onError: (error, sessions) => {
      logger.warn({ err: error, sessions }, 'Supervision heartbeat projection sync failed');
    },
  }));
  supervisionAutomation.init();
  taskPairService.init();
  // A pair participant's git write in the main checkout is refused before it runs where the provider has a pre-tool hook.
  // During any shared-participant turn, sensitive host/credential path access is likewise refused deterministically before execution.
  setTransportToolExecutionEvaluator(async (sessionName, request) => {
    const hit = evaluatePairMainCheckoutGitWrite(sessionName, request.toolName, request.input, { cwd: request.cwd });
    if (hit) return { allow: false, reason: mainCheckoutWriteRefusal(hit) };
    const runtime = getTransportRuntime(sessionName);
    if (runtime?.requiresSharedMachineAuthority()) {
      try {
        const decision = await evaluateParticipantToolAccess(request, {
          cwd: request.cwd ?? getSession(sessionName)?.projectDir,
          sessionName,
          providerSessionId: request.providerSessionId,
          dispatchId: request.dispatchId,
        });
        if (!decision.allow) {
          logger.warn({ sessionName, tool: request.toolName }, 'Blocked sensitive tool access during shared-participant turn');
          timelineEmitter.emit(sessionName, 'agent.status', {
            status: 'running',
            label: 'Blocked sensitive path tool access',
          }, { source: 'daemon', confidence: 'high' });
          return decision;
        }
      } catch (err) {
        logger.warn({ sessionName, tool: request.toolName, err }, 'Participant privacy check failed; failing closed');
        return { allow: false, reason: 'Sensitive path policy: verification failed' };
      }
    }
    return { allow: true };
  });
  taskPairService.setScheduler(taskPairAutomation);
  taskPairAutomation.start();
  defaultAdvisoryCouncilDriftWatchdog.restorePendingCommitmentTimers();
  if (creds && serverLink) {
    void import('./repo-callback-monitor.js')
      .then(({ startRepoCallbackMonitor }) => {
        startRepoCallbackMonitor(serverLink);
      })
      .catch((err) => {
        logger.debug({ err }, 'repo-callback-monitor: startup prime failed');
      });
  }
  // In-flight legacy tasks of `pairs` projects are imported once; off the startup path.
  setImmediate(() => {
    void (async () => {
      try {
        const [{ importLegacyTasks }, { getSupervisionTaskRegistry }] = await Promise.all([
          import('./task-pairs/legacy-import.js'),
          import('./supervision-state-store.js'),
        ]);
        importLegacyTasks(getSupervisionTaskRegistry());
      } catch (error) {
        logger.warn({ err: error }, 'task-pair: legacy import failed');
      }
    })();
  });
  supervisionAutomation.setServerLink(serverLink);
  // One recovery pass closes the durable ready_for_audit -> dispatch crash
  // window. Post-open hooks own normal materialization; no polling worker.
  // Restart identity convergence needs the daemon's real view of live runtimes.
  // Without this the singleton registry had no resolver and every rotated
  // instance/epoch was refused as owner_mismatch in production while passing in
  // tests that injected one.
  setSupervisionLiveParticipantsResolver(
    (projectName) => resolveLiveSupervisionParticipants(projectName),
  );
  void dispatchReadyAuditSweep().catch((err) => {
    logger.warn({ err }, 'automatic supervision audit boot sweep failed');
  });

  // Supervision task console: durable SQLite projection -> outbox -> this link.
  // Capability injection, no process-global registry: the binding receives the
  // link and its own database and owns nothing ambient. A failure here must not
  // take the daemon down, so it is logged and the rest of startup continues.
  try {
    if (!serverLink) throw new Error('no server link');
    // Live participant presentation, memoized per session for bulk passes; the
    // timeline hook below invalidates a session's entry on every event that can
    // change it (see supervision-session-presentation.ts).
    const supervisionPresentation = createSupervisionSessionPresentationResolver({
      getSession,
      isWaitingForUserInput: (sessionName) => supervisionAutomation.isWaitingForUserInput(sessionName),
      observeListState: resolveAuthoritativeSessionListState,
      isSessionWorking,
      resolveMissing: resolveMissingSupervisionSessionPresentation,
    });
    supervisionConsole = createProductionSupervisionConsoleBinding({
      serverLink,
      registry: getSupervisionTaskRegistry(),
      // Snapshot projection can enumerate hundreds of assignments and owner
      // state. Keep the authenticated WS callback responsive in the daemon;
      // unit/integration bindings retain synchronous delivery by default.
      deferSnapshots: true,
      // Only the coordinator that owns a project scope may subscribe to it.
      authorize: (scope) => isAuthorizedSupervisionConsoleScope(scope, listSessions()),
      resolveSessionPresentation: (sessionName, durableObservedAt) => supervisionPresentation.resolve(sessionName, durableObservedAt),
      onError: (error) => logger.warn({ error }, 'supervision console projection unavailable'),
    });
    logger.info({ epoch: supervisionConsole.projectionEpoch }, 'supervision console bound');
    // Pair changes refresh the task console and the session badges, coalesced
    // per project so a burst of markers costs one refresh. The console gets a
    // one-pair delta for the pairs that changed; a legacy console viewer still
    // re-subscribes for a full snapshot.
    const pairRefresh = createSupervisionPairRefreshScheduler({
      participantsOf: (project, taskId) => {
        const state = getTaskPairStore().getPair(project, taskId)?.state;
        return [state?.executor, state?.auditor].filter((name): name is string => Boolean(name));
      },
      invalidatePresentation: (sessionName) => supervisionPresentation.invalidate(sessionName),
      pairsChanged: (project, taskIds, reason) => supervisionConsole?.sessions.pairsChanged(project, taskIds, reason),
      // Badges follow pair rows, reminders and session state, and the timeline
      // observer above already republishes on a session's running/idle change
      // and on user messages. A flush that only saw streamed activity has
      // nothing new for them, and this ran a full pass every 250 ms per
      // project for as long as any session streamed.
      publishBadges: () => taskPairAutomation.publishBadges(),
    });
    const schedulePairRefresh = pairRefresh.schedule;
    fleetSnapshotScheduler?.dispose();
    fleetSnapshotScheduler = createGlobalTaskFleetSnapshotScheduler({
      send: (frame) => {
        serverLink.send(frame);
      },
    });
    getTaskPairStore().onPairSaved((project, taskId) => {
      schedulePairRefresh(project, taskId, 'task_pair_changed');
      fleetSnapshotScheduler?.schedule('task_pair_changed');
    });
    // State/tool events change live executorState/auditorState in the status
    // payload even when no pair row was saved. Resolve by participant so main
    // sessions and sub-sessions follow the same refresh path.
    timelineEmitter.on((event) => {
      // The pairs engine owns the Brain heartbeat projection. Keep this call
      // before the participant-only refresh filter so user messages and
      // needs-input status from the main session can pause/re-arm it too.
      taskPairAutomation.observeTimelineEvent(event);
      if (event.type !== 'session.state' && event.type !== 'assistant.thinking' && event.type !== 'assistant.text'
        && event.type !== 'tool.call' && event.type !== 'tool.result') return;
      let hasActiveProgress = false;
      for (const pair of getTaskPairStore().pairsForSession(event.sessionId)) {
        schedulePairRefresh(pair.project, pair.state.taskId, 'session_activity_changed');
        if (!hasActiveProgress && isActiveTaskPairProgressEvent(pair, event)) {
          hasActiveProgress = true;
        }
      }
      if (hasActiveProgress) {
        fleetSnapshotScheduler?.schedule('session_activity_changed');
      }
    });
  } catch (err) {
    supervisionConsole = undefined;
    logger.warn({ err }, 'supervision console binding failed');
  }

  ctx = { config, serverLink, persistBinding, removeBinding, sendSessionEvent };
  updateInstanceLockDiagnostics(lockServer, {
    sessionIds: listSessions().map((session) => session.name),
    residualResources: [
      `instance-lock:${lockServer.socketPath}`,
      ...(hookServer ? ['mcp-ingress:hook-server'] : []),
      ...(serverLink ? ['browser-link:server-websocket'] : []),
      ...(process.platform === 'linux' ? ['container-authority:systemd-control-group'] : []),
      ...listSessions().map((session) => (
        session.runtimeType === 'transport' || isTransportAgent(session.agentType)
          ? `transport-session:${session.name}`
          : `terminal-session:${session.name}`
      )),
    ],
  });
  setupSignalHandlers();
  startHealthPoller();
  startDurableTransportQueueSweep();
  startCodexQuotaPoller(serverLink);
  startContextReplicationPoller(workerUrl, serverId, token);
  startUsageSyncWorker(workerUrl, serverId, token);
  // PROJECT/SESSION/USER identity writes report themselves to the server
  // over this same WS connection (never HTTP -- owner rule,
  // tsk_cd_identity_daemon_storage). Set once here; session-identity-local-store.ts
  // calls it on every local write.
  if (serverLink) {
    setSessionIdentityReportSender((report, timeoutMs) => {
      const needsAck = (
        (report.type === SESSION_IDENTITY_WS.USER_REPORT || report.type === SESSION_IDENTITY_WS.PROJECT_REPORT)
        && typeof report.requestId === 'string'
        && report.requestId.trim().length > 0
      );
      if (needsAck) {
        if (!serverLink!.isConnected()) {
          return Promise.resolve(null);
        }
        const ackPromise = sendSessionIdentityReportWithAck(
          (payload) => serverLink!.send(payload),
          report,
          timeoutMs,
        );
        if (report.type === SESSION_IDENTITY_WS.PROJECT_REPORT) {
          void ackPromise.then(() => syncActiveProjectSubscriptions(serverLink!).catch(() => {})).catch(() => {});
        }
        return ackPromise;
      }
      serverLink!.send(report);
      if (report.type === SESSION_IDENTITY_WS.PROJECT_REPORT) {
        void syncActiveProjectSubscriptions(serverLink!).catch(() => {});
      }
      return undefined;
    });
    serverLink.onOpen(() => {
      cancelAllPendingSessionIdentityReportAcks();
      resetSyncedCanonicalProjectCache();
      resetPlainUserPushWatermark();
      void requestSessionIdentityMigration(serverLink!);
      void requestProjectIdentitySync(serverLink!);
    });
    void requestSessionIdentityMigration(serverLink);
    void requestProjectIdentitySync(serverLink);
  }
  startSessionIdentitySync((message) => {
    logger.warn({ reason: message }, 'session identity synchronization failed');
  });
  startContextMaterializationPoller(liveContextIngestion);
  registerActiveLiveContextIngestion(liveContextIngestion);
  activeLiveContextIngestionForShutdown = liveContextIngestion;
  startRecentSummaryPrunePoller();
  startGcPoller();
  startDaemonMemoryGuard();
  startEventLoopDelayMonitor();
  startEventLoopWatchdog();
  startLatencyTracer();

  logger.info('Daemon started');
  cgroupValidationProbes?.markReady();

  if (serverLink) {
    serverLink.connect();
    scheduleServerLinkRestoreBroadcast?.();
  }

  const startupBackgroundBaseDelayMs = creds ? SERVER_LINK_STARTUP_GRACE_MS : 0;
  scheduleDaemonStartupBackgroundTask(
    'timeline retention startup cleanup',
    runTimelineStartupRetention,
    startupBackgroundBaseDelayMs + STARTUP_TIMELINE_RETENTION_DELAY_MS,
  );
  scheduleDaemonStartupBackgroundTask(
    'startup local memory pruning',
    runStartupMemoryPruning,
    startupBackgroundBaseDelayMs + STARTUP_MEMORY_PRUNING_DELAY_MS,
  );
  scheduleDaemonStartupBackgroundTask(
    'transport provider auto-reconnect',
    autoReconnectProviders,
    startupBackgroundBaseDelayMs + STARTUP_TRANSPORT_RESTORE_DELAY_MS,
  );
  scheduleDaemonStartupBackgroundTask(
    'transport runtime slow warm restore',
    slowWarmRestoreTransportProviders,
    startupBackgroundBaseDelayMs + STARTUP_TRANSPORT_SLOW_RESTORE_DELAY_MS,
  );
  scheduleDaemonStartupBackgroundTask(
    'delegation reply outbox resume',
    async () => {
      const { resumePendingDelegationReplies } = await import('./delegation-reply-ingress.js');
      resumePendingDelegationReplies();
    },
    startupBackgroundBaseDelayMs + STARTUP_TRANSPORT_RESTORE_DELAY_MS + 1_000,
  );
  if (
    creds
    && (!startupWorkerSessionSyncOutcome
      || startupWorkerSessionSyncOutcome.retryable
      || startupWorkerSessionSyncOutcome.status !== WORKER_SESSION_SYNC_STATUS.APPLIED)
  ) {
    workerSessionSyncRetrier?.stop();
    workerSessionSyncRetrier = createWorkerSessionSyncRetrier({
      sync: () => syncSessionsFromWorker(workerUrl!, serverId, token),
      onRecovered: (outcome) => {
        startupWorkerSessionSyncOutcome = outcome;
        return reconcileRuntimesAfterWorkerSessionSync(serverLink, outcome, serverId);
      },
      logger,
    });
    workerSessionSyncRetrier.start(startupWorkerSessionSyncOutcome?.reason ?? 'startup_sync_failed');
  }
  if (process.platform === 'darwin') {
    scheduleDaemonStartupBackgroundTask(
      'macOS launch agent and Full Disk Access check',
      async () => {
        const { runMacosLaunchHealth } = await import('./macos-launch-health.js');
        await runMacosLaunchHealth();
      },
      startupBackgroundBaseDelayMs + STARTUP_MACOS_LAUNCH_HEALTH_DELAY_MS,
    );
  }
  scheduleDaemonStartupBackgroundTask(
    'shared-context startup timeline backfill',
    backfillLiveContextFromTimeline,
    startupBackgroundBaseDelayMs + STARTUP_CONTEXT_BACKFILL_DELAY_MS,
  );
  if (pushLocalSessionsToWorkerOnStartup) {
    scheduleDaemonStartupBackgroundTask(
      'startup local main session DB push',
      pushLocalSessionsToWorkerOnStartup,
      startupBackgroundBaseDelayMs + STARTUP_SESSION_DB_PUSH_DELAY_MS,
    );
  }
  scheduleDaemonStartupBackgroundTask(
    'startup projection embedding backfill',
    runStartupEmbeddingBackfill,
    startupBackgroundBaseDelayMs + STARTUP_EMBEDDING_BACKFILL_DELAY_MS,
  );
  scheduleDaemonStartupBackgroundTask(
    'welcome default session bootstrap',
    async () => {
      await runWelcomeBootstrapNonBlocking(serverLink, Boolean(creds), startupWorkerSessionSyncOutcome, creds?.serverId);
    },
    startupBackgroundBaseDelayMs,
  );

  return ctx;
}

export const WELCOME_RETRY_DELAY_MS = 30_000;
let welcomeRetryTimer: ReturnType<typeof setTimeout> | null = null;
let welcomeRetryAttempted = false;

export function __resetWelcomeBootstrapRetryForTests(): void {
  if (welcomeRetryTimer) {
    clearTimeout(welcomeRetryTimer);
    welcomeRetryTimer = null;
  }
  welcomeRetryAttempted = false;
}

export interface RunWelcomeBootstrapOptions {
  allowInTest?: boolean;
  allowRetry?: boolean;
  retryDelayMs?: number;
  bootstrapFn?: typeof maybeBootstrapWelcomeSession;
  listSessionsFn?: () => Pick<SessionRecord, 'name'>[];
}

export async function runWelcomeBootstrapNonBlocking(
  serverLink: ServerLink | null,
  hasWorkerCreds: boolean,
  workerSyncOutcome: WelcomeWorkerSyncOutcomeLike | null,
  serverId?: string,
  options?: RunWelcomeBootstrapOptions,
): Promise<WelcomeBootstrapResult | undefined> {
  if (!options?.allowInTest && (process.env.VITEST || process.env.NODE_ENV === 'test')) return undefined;
  const bootstrap = options?.bootstrapFn ?? maybeBootstrapWelcomeSession;
  const readSessions = options?.listSessionsFn ?? listSessions;
  const scheduleDelayedRetry = () => {
    if (
      options?.allowRetry === false
      || welcomeRetryAttempted
      || welcomeRetryTimer
      || readSessions().length > 0
    ) {
      return;
    }
    welcomeRetryAttempted = true;
    const delayMs = options?.retryDelayMs ?? WELCOME_RETRY_DELAY_MS;
    logger.info({ delayMs, serverId: serverId ?? null }, 'welcome bootstrap: scheduling one delayed retry after no_available_sdk');
    welcomeRetryTimer = setTimeout(() => {
      welcomeRetryTimer = null;
      if (readSessions().length > 0) return;
      void runWelcomeBootstrapNonBlocking(serverLink, hasWorkerCreds, workerSyncOutcome, serverId, {
        ...options,
        allowRetry: false,
      });
    }, delayMs);
    welcomeRetryTimer.unref?.();
  };
  try {
    const result = await bootstrap({
      ...(options?.allowInTest ? { allowInTest: true } : {}),
      ...(serverId ? { serverId } : {}),
      hasWorkerCreds,
      workerSyncOutcome,
      onAgentsRefreshed: async (agents, checkedAt) => {
        if (!serverLink) return;
        try {
          serverLink.send({
            type: AGENT_AVAILABILITY_MSG.RESULT,
            agents,
            checkedAt,
          });
        } catch (err) {
          logger.debug({ err }, 'welcome bootstrap agent_availability broadcast skipped');
        }
      },
      onBackgroundBootstrapResult: (bgResult) => {
        if (bgResult.status === 'no_available_sdk' && !bgResult.backgroundInstallActive) {
          scheduleDelayedRetry();
        } else if (bgResult.status !== 'no_available_sdk' && bgResult.status !== 'deferred_worker_sync') {
          if (welcomeRetryTimer) {
            clearTimeout(welcomeRetryTimer);
            welcomeRetryTimer = null;
          }
        }
      },
      onSessionCreated: async () => {
        if (!serverLink) return;
        try {
          const sessions = await buildSessionList();
          serverLink.send({
            type: 'session_list',
            daemonVersion: serverLink.daemonVersion,
            sessions,
          });
        } catch (err) {
          logger.debug({ err }, 'welcome bootstrap session_list broadcast skipped');
        }
      },
    });
    if (result.status === 'no_available_sdk' && !result.backgroundInstallActive) {
      scheduleDelayedRetry();
    } else if (result.status !== 'no_available_sdk' && result.status !== 'deferred_worker_sync') {
      if (welcomeRetryTimer) {
        clearTimeout(welcomeRetryTimer);
        welcomeRetryTimer = null;
      }
    }
    return result;
  } catch (err) {
    logger.warn({ err }, 'welcome bootstrap failed (non-blocking)');
    return undefined;
  }
}

export async function reconcileRuntimesAfterWorkerSessionSync(
  serverLink: ServerLink | null,
  outcome: WorkerSessionSyncOutcome,
  serverId?: string,
): Promise<void> {
  logger.info({
    status: outcome.status,
    snapshotComplete: outcome.snapshotComplete,
    retryable: outcome.retryable,
    remoteSessionCount: outcome.remoteSessionCount,
    remoteSubSessionCount: outcome.remoteSubSessionCount,
    syncedCount: outcome.syncedCount,
    prunedCount: outcome.prunedCount,
    pendingMissingCount: outcome.pendingMissingCount,
    remoteTestDeletedCount: outcome.remoteTestDeletedCount,
    skippedMainPrune: outcome.skippedMainPrune,
    skippedSubSessionPrune: outcome.skippedSubSessionPrune,
  }, 'Worker session sync retry succeeded; reconciling local runtimes');

  rebuildProviderRoutes();
  await restoreFromStore();
  await autoReconnectProviders();

  if (serverLink) {
    try {
      const sessions = await buildSessionList();
      serverLink.send({
        type: 'session_list',
        daemonVersion: serverLink.daemonVersion,
        sessions,
      });
    } catch (err) {
      logger.warn({ err }, 'Worker session sync recovery session_list broadcast failed');
    }
  }
  void runWelcomeBootstrapNonBlocking(serverLink, true, outcome, serverId);
}

function hasRestorableLocalTransportSessions(
  providerId: string,
  options: { onlyWithPendingResend?: boolean; onlyMissingRuntime?: boolean } = {},
): boolean {
  return listSessions().some((s) => {
    const effectiveProviderId = s.providerId ?? s.agentType;
    if (!(s.runtimeType === 'transport' || isTransportAgent(s.agentType))) return false;
    if (effectiveProviderId !== providerId) return false;
    if (!s.providerSessionId) return false;
    if (options.onlyWithPendingResend
      && getResendCount(s.name) === 0
      && !getTransportQueueStore().listLiveQueueSessions().some((item) => item.sessionName === s.name)
      && !hasPendingRestartContinuation(s.name)) return false;
    if (options.onlyMissingRuntime && getTransportRuntime(s.name)?.providerSessionId) return false;
    return true;
  });
}

let slowTransportWarmRestoreInFlight: Promise<void> | null = null;

async function slowWarmRestoreTransportProviders(): Promise<void> {
  if (slowTransportWarmRestoreInFlight) return slowTransportWarmRestoreInFlight;
  const task = (async () => {
    const { ensureProviderConnected } = await import('../agent/provider-registry.js');
    const { restoreTransportSessions } = await import('../agent/session-manager.js');
    let restoredProviderCount = 0;

    for (const providerId of LOCAL_STARTUP_TRANSPORT_PROVIDER_IDS) {
      if (!hasRestorableLocalTransportSessions(providerId, { onlyMissingRuntime: true })) continue;
      if (restoredProviderCount > 0) {
        await pauseDaemonBackgroundWork(TRANSPORT_SLOW_RESTORE_PROVIDER_PAUSE_MS);
      }
      try {
        restoredProviderCount += 1;
        logger.info({ providerId }, 'Starting delayed transport runtime warm restore');
        await ensureProviderConnected(providerId, {});
        await restoreTransportSessions(providerId, {
          concurrency: 1,
          // No fixed gap: the floor is RESTORE_PACING_MIN_GAP_MS, then each restore waits for the event loop to recover.
          interSessionDelayMs: 0,
          paceByEventLoopHealth: true,
        });
      } catch (err) {
        logger.warn({ err, providerId }, 'Delayed transport runtime warm restore failed');
      }
    }
  })();
  slowTransportWarmRestoreInFlight = task;
  try {
    await task;
  } finally {
    if (slowTransportWarmRestoreInFlight === task) slowTransportWarmRestoreInFlight = null;
    markStartupPhaseDone(DAEMON_STARTUP_PHASE.TRANSPORT_WARM_RESTORED);
  }
}

async function autoReconnectProviders(): Promise<void> {
  try {
    // Dynamic import to avoid loading WS deps when not needed
    const { loadConfig: loadOcConfig } = await import('../agent/openclaw-config.js');
    const { connectProvider, ensureProviderConnected } = await import('../agent/provider-registry.js');
    const { restoreTransportSessions } = await import('../agent/session-manager.js');

    let restoredProviderCount = 0;
    for (const providerId of LOCAL_STARTUP_TRANSPORT_PROVIDER_IDS) {
      if (!hasRestorableLocalTransportSessions(providerId, { onlyWithPendingResend: true })) continue;
      if (restoredProviderCount > 0) await yieldToDaemonEventLoop();
      try {
        restoredProviderCount += 1;
        await ensureProviderConnected(providerId, {});
        await restoreTransportSessions(providerId, { onlyWithPendingResend: true });
      } catch (err) {
        logger.warn({ err, providerId }, 'Local transport provider auto-connect failed');
      }
    }
    // The sessions that had queued/resend messages are restored and resumed. The OpenClaw reconnect below retries
    // forever, so it must not be what an upgrade waits for.
    markStartupPhaseDone(DAEMON_STARTUP_PHASE.TRANSPORT_RESUMED);

    const ocConfig = await loadOcConfig();
    if (ocConfig) {
      // Retry forever with exponential backoff: 1s, 2s, 4s, 8s, 16s, 30s cap
      let delay = 1_000;
      let attempt = 0;
      while (true) {
        attempt++;
        logger.info({ url: ocConfig.url, attempt, nextDelayMs: delay }, 'Auto-reconnecting to OpenClaw gateway...');
        try {
          await connectProvider('openclaw', {
            url: ocConfig.url,
            token: ocConfig.token,
            agentId: ocConfig.agentId,
          });
          logger.info('OpenClaw gateway reconnected');
          try {
            await restoreTransportSessions('openclaw', { onlyWithPendingResend: true });
          } catch (e) {
            logger.warn({ err: e }, 'Failed to restore transport sessions after provider connect');
          }
          return; // success
        } catch (err) {
          logger.warn({ err, attempt }, 'OpenClaw auto-reconnect failed — retrying');
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, 30_000);
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Provider auto-reconnect check failed');
    markStartupPhaseDone(DAEMON_STARTUP_PHASE.TRANSPORT_RESUMED);
  }
}

let shutdownInFlight: Promise<void> | null = null;

/** Shutdown sequence: flush store, disconnect WS, release lock, exit cleanly. */
export function shutdown(exitCode = 0): Promise<void> {
  if (shutdownInFlight) return shutdownInFlight;
  shutdownInFlight = performShutdown(exitCode);
  return shutdownInFlight;
}

export function captureShutdownRestartContinuationsAndMarkExit(opts?: { filePath?: string }): { persisted: boolean; count: number } {
  let continuationsPersisted = false;
  let capturedCount = 0;
  try {
    const activeDispatchSessions = new Set(getTransportQueueStore().listActiveDispatchSessionNames());
    const result = captureRestartContinuationsBeforeShutdownDetailed({
      sessions: listSessions(),
      getRuntime: (name) => getTransportRuntime(name),
      activeDispatchSessions,
      ...(opts?.filePath ? { filePath: opts.filePath } : {}),
    });
    continuationsPersisted = result.persisted;
    capturedCount = result.captured.length;
    if (result.captured.length > 0) {
      logger.info(
        { count: result.captured.length, sessions: result.captured.map((c) => c.sessionName) },
        'Captured active sessions before daemon shutdown for auto-continue',
      );
    }
  } catch (err) {
    logger.warn({ err }, 'Pre-shutdown restart-continuation capture failed');
  }
  if (continuationsPersisted) {
    markGracefulShutdownStarted();
  } else {
    logger.warn('Leaving daemon run-state unclean because restart-continuation persistence failed');
  }
  return { persisted: continuationsPersisted, count: capturedCount };
}

async function performShutdown(exitCode: number): Promise<void> {
  logger.info('Daemon shutting down');
  // Capture active sessions BEFORE marking graceful shutdown and BEFORE any teardown:
  // if continuation persistence fails, keep run-state as `running` so the next startup
  // triggers unclean-exit recovery instead of silently dropping interrupted turns.
  captureShutdownRestartContinuationsAndMarkExit();
  const orderedShutdown = await runOrderedDaemonShutdown({
    session: async () => {
      logger.info({ shutdownPhase: 'session' }, 'Daemon shutdown phase session started');
      // Stop new delegated/session work before tearing down its transports.
      peerAuditService.shutdown();
      if ((BACKEND as string) === 'conpty') {
        const conpty = await import('../agent/conpty.js');
        for (const name of conpty.conptyListSessions()) await conpty.conptyKillSession(name);
      }
      await cgroupValidationProbes?.stopPhase('session');
      logger.info({ shutdownPhase: 'session' }, 'Daemon shutdown phase session completed');
    },
    mcp: async () => {
      logger.info({ shutdownPhase: 'mcp' }, 'Daemon shutdown phase MCP started');
      // SDK transport sessions own their MCP child processes. Disconnecting
      // every provider closes those children before browser/container teardown.
      const { disconnectAll } = await import('../agent/provider-registry.js');
      await disconnectAll();
      const { shutdownCodexResponsesProxy } = await import('./codex-responses-proxy.js');
      await shutdownCodexResponsesProxy();
      if (hookServer) {
        // MUST go through closeHookServer: a bare close() now looks like an
        // unexpected listener loss and would arm the hook server's rebind path
        // in the middle of shutdown.
        await closeHookServer(hookServer);
        hookServer = null;
      }
      stopCronPreCheckCallbackSweeper();
      await shutdownMiniAppsRuntime().catch((err) => {
        logger.warn({ err }, 'Mini-apps runtime shutdown failed');
      });
      await getActiveChannelPluginManager()?.stopAll().catch(() => {});
      setActiveChannelPluginManager(null);
      await getActiveExternalMcpHost()?.stop().catch(() => {});
      setActiveExternalMcpHost(null);
      await cgroupValidationProbes?.stopPhase('mcp');
      logger.info({ shutdownPhase: 'mcp' }, 'Daemon shutdown phase MCP completed');
    },
    browser: async () => {
      logger.info({ shutdownPhase: 'browser' }, 'Daemon shutdown phase browser started');
      try {
        const { shutdownDefaultPreviewReadCoordinatorForDaemon } = await import('./file-preview-read-coordinator.js');
        await shutdownDefaultPreviewReadCoordinatorForDaemon();
      } catch (err) {
        logger.warn({ errorKind: err instanceof Error ? err.name : typeof err }, 'Daemon shutdown preview read drain failed');
      }
      const { terminalStreamer } = await import('./terminal-streamer.js');
      await terminalStreamer.destroyAsync();
      closeDaemonRemoteDesktop();
      sessionPersistQueue?.stop();
      sessionPersistQueue = null;
      cancelPendingCollabDrainRetry();
      unsubscribeCollabQueueSpace?.();
      unsubscribeCollabQueueSpace = null;
      ctx?.serverLink?.disconnect();
      try {
        const { closeComputerUseRuntimeForProcessExit } = await import('../node/computer-use-runner.js');
        await closeComputerUseRuntimeForProcessExit();
      } catch (error) {
        logger.warn({ errorKind: error instanceof Error ? error.name : typeof error }, 'Daemon shutdown browser runtime cleanup failed');
        throw error;
      }
      await cgroupValidationProbes?.stopPhase('browser');
      logger.info({ shutdownPhase: 'browser' }, 'Daemon shutdown phase browser completed');
    },
    container: async () => {
      logger.info({ shutdownPhase: 'container' }, 'Daemon shutdown phase container started');
      closeDaemonPortForwards('daemon_shutdown');
      await shutdownDirectFileTransfers();
      defaultDaemonLiveControlP2pManager.closeAll('shutdown');
      await cgroupValidationProbes?.stopPhase('container');
      logger.info({ shutdownPhase: 'container' }, 'Daemon shutdown phase container completed');
    },
  }, {
    phaseTimeoutMs: 10_000,
    forceKill: async (phase, failure) => {
      // Individual runtime owners already perform TERM→KILL escalation. If a
      // phase still times out, exit non-zero below; systemd's control-group
      // authority then applies the final bounded SIGKILL to every descendant.
      logger.error({ phase, failure }, 'Daemon shutdown phase failed; forcing bounded process-group cleanup');
      if (phase === 'mcp') {
        await shutdownMiniAppsRuntime().catch(() => {});
      }
      if (phase === 'browser') {
        closeDaemonRemoteDesktop();
        sessionPersistQueue?.stop();
        sessionPersistQueue = null;
        cancelPendingCollabDrainRetry();
        unsubscribeCollabQueueSpace?.();
        unsubscribeCollabQueueSpace = null;
        ctx?.serverLink?.disconnect();
      }
    },
  });
  if (!orderedShutdown.ok) {
    logger.error({ failures: orderedShutdown.failures }, 'Daemon shutdown failed closed');
  }

  try {
    const { stopAcceptingMasterCompactions, drainMasterCompactions } = await import('./master-compaction-registry.js');
    const { awaitCompressionIdle, stopAcceptingCompression } = await import('../context/summary-compressor.js');
    if (contextMaterializationTimer) {
      clearInterval(contextMaterializationTimer);
      contextMaterializationTimer = null;
    }
    if (recentSummaryPruneTimer) {
      clearInterval(recentSummaryPruneTimer);
      recentSummaryPruneTimer = null;
    }
    // Best-effort bounded flush of dirty targets before closing admission so
    // short sessions preserve their final summary across daemon restart.
    const flushTarget = activeLiveContextIngestionForShutdown;
    activeLiveContextIngestionForShutdown = null;
    registerActiveLiveContextIngestion(null);
    if (flushTarget) {
      await flushTarget.flushDirtyTargetsForShutdown(Date.now(), 3_000).catch((err) => {
        logger.warn({ err }, 'Daemon shutdown dirty-target context flush failed');
      });
    }
    closeLiveContextMaterializationAdmission('shutdown');
    stopAcceptingCompression('shutdown');
    stopAcceptingMasterCompactions('shutdown');
    const masterDrain = await drainMasterCompactions(5_000);
    if (masterDrain.registeredDuringDrain > 0) {
      logger.error(masterDrain, 'Daemon shutdown observed master compactions registered during drain');
    }
    if (masterDrain.remainingFromSnapshot > 0) {
      logger.warn(masterDrain, 'Daemon shutdown continuing with master compactions still in flight');
    } else if (masterDrain.drained > 0) {
      logger.info(masterDrain, 'Daemon shutdown drained master compactions');
    }
    const compressionDrain = await awaitCompressionIdle(5_000);
    if (!compressionDrain.state.idle) {
      logger.warn(compressionDrain.state, 'Daemon shutdown continuing with compression queue still active');
    }
  } catch (err) {
    logger.warn({ err }, 'Daemon shutdown memory drain failed');
  }

  // Flush the async timeline pipeline before terminating the projection
  // worker. `flushAll` waits for per-session JSONL append chains; `drain`
  // then waits for SQLite mirror writes to settle. Both are bounded so a
  // hung disk cannot block shutdown indefinitely (matches the
  // `drainMasterCompactions(5_000)` style above).
  try {
    const { timelineProjection } = await import('./timeline-projection.js');
    const timelineFlushStart = Date.now();
    await timelineStore.flushAll(5_000);
    await timelineProjection.drain(2_000);
    logger.info({
      elapsedMs: Date.now() - timelineFlushStart,
      pendingSessions: timelineStore.getPendingSessionCount(),
      pendingProjection: timelineProjection.getPendingCount(),
    }, 'Daemon shutdown: timeline pipeline drained');
  } catch (err) {
    logger.warn({ err }, 'Daemon shutdown timeline drain failed');
  }

  // recordTurnUsage is fired-and-forgotten from timelineEmitter.emit (nothing
  // on the heartbeat/ack/send path may await it), which is exactly the SIGTERM
  // race a synchronous write used to avoid before it became async. Give any
  // in-flight write a few seconds to land before the process exits under it;
  // whatever is still pending past that budget is abandoned, not awaited
  // further, so a stalled worker can never hang shutdown itself.
  try {
    const usageDrainStart = Date.now();
    const usageDrain = await timelineEmitter.drainUsageWrites(3_000);
    if (usageDrain.abandoned > 0) {
      logger.warn({ ...usageDrain, elapsedMs: Date.now() - usageDrainStart }, 'Daemon shutdown: usage-record writes abandoned at the drain budget');
    } else if (usageDrain.pendingAtStart > 0) {
      logger.info({ ...usageDrain, elapsedMs: Date.now() - usageDrainStart }, 'Daemon shutdown: usage-record writes drained');
    }
  } catch (err) {
    logger.warn({ err }, 'Daemon shutdown usage-record drain failed');
  }

  // applyMarker's fire-and-forget background work (running intents, briefing
  // participants, ending or refreshing a workspace) is tracked and given a
  // `.catch()` at creation (service.ts's #track), which alone stops it from
  // ever surfacing as an unhandled rejection. This additionally gives it a
  // real chance to land before exit -- bounded, so a stalled send or a
  // wedged git call can never hang shutdown itself.
  try {
    fleetSnapshotScheduler?.dispose();
    fleetSnapshotScheduler = undefined;
    taskPairAutomation.stop();
    const pairsDrainStart = Date.now();
    const pendingAtStart = taskPairService.pendingCount;
    const abandoned = await Promise.race([
      Promise.all([taskPairService.dispose(), taskPairAutomation.waitForSuspensionIdle()]).then(() => 0),
      new Promise<number>((resolve) => {
        setTimeout(() => resolve(taskPairService.pendingCount), 3_000).unref?.();
      }),
    ]);
    if (abandoned > 0) {
      logger.warn({ abandoned, pendingAtStart }, 'Daemon shutdown: task-pair background work still in flight at the deadline');
    } else if (pendingAtStart > 0) {
      logger.info({ pendingAtStart, elapsedMs: Date.now() - pairsDrainStart }, 'Daemon shutdown: task-pair background work drained');
    }
  } catch (err) {
    logger.warn({ err }, 'Daemon shutdown task-pair drain failed');
  }

  try {
    const { shutdownDefaultTimelineHistoryWorkerPoolForDaemon } = await import('./timeline-history-pool.js');
    await shutdownDefaultTimelineHistoryWorkerPoolForDaemon();
  } catch (err) {
    logger.warn({ errorKind: err instanceof Error ? err.name : typeof err }, 'Daemon shutdown timeline history worker drain failed');
  }

  try {
    const { shutdownDefaultFsListWorkerPoolForDaemon } = await import('./fs-list-pool.js');
    await shutdownDefaultFsListWorkerPoolForDaemon();
  } catch (err) {
    logger.warn({ errorKind: err instanceof Error ? err.name : typeof err }, 'Daemon shutdown fs list worker drain failed');
  }

  try {
    const { shutdownDefaultFsGitStatusWorkerPoolForDaemon } = await import('./fs-git-status-pool.js');
    await shutdownDefaultFsGitStatusWorkerPoolForDaemon();
  } catch (err) {
    logger.warn({ errorKind: err instanceof Error ? err.name : typeof err }, 'Daemon shutdown fs git status worker drain failed');
  }

  try {
    if (healthTimer) clearInterval(healthTimer);
    if (transportQueueSweepTimer) clearInterval(transportQueueSweepTimer);
    if (codexQuotaTimer) clearInterval(codexQuotaTimer);
    if (contextReplicationTimer) clearInterval(contextReplicationTimer);
    usageSyncWorker?.stop();
    stopSessionIdentitySync();
    if (contextMaterializationTimer) clearInterval(contextMaterializationTimer);
    if (recentSummaryPruneTimer) {
      clearInterval(recentSummaryPruneTimer);
      recentSummaryPruneTimer = null;
    }
    if (gcTimer) clearInterval(gcTimer);
    stopMemoryGuard();
    if (eventLoopDelayTimer) clearInterval(eventLoopDelayTimer);
    stopEventLoopWatchdog();
    if (capabilityCandidateCleanupTimer) {
      clearInterval(capabilityCandidateCleanupTimer);
      capabilityCandidateCleanupTimer = null;
    }
    workerSessionSyncRetrier?.stop();
    workerSessionSyncRetrier = null;
    __resetWelcomeBootstrapRetryForTests();
    configureSharedContextRuntime(null);
    const { stopSupervisorDefaultsCacheRefresh } = await import('./supervisor-defaults-cache.js');
    stopSupervisorDefaultsCacheRefresh();
    const { stopRepoCallbackMonitor } = await import('./repo-callback-monitor.js');
    stopRepoCallbackMonitor();
    const { rustPtyHost } = await import('./rust-pty-host.js');
    await rustPtyHost.shutdownAll();
    await flushStore();
    logger.info('Store flushed');
  } catch (e) {
    logger.error({ err: e }, 'Error during shutdown');
  }

  // Last spawner to go: later spawns (lock release, exit paths) run directly, not via the helper.
  try {
    await shutdownExecHelper();
  } catch (err) {
    logger.warn({ errorKind: err instanceof Error ? err.name : typeof err }, 'Daemon shutdown exec helper stop failed');
  }

  if (lockServer) {
    await releaseInstanceLock(lockServer);
    lockServer = null;
  }
  cgroupValidationProbes = null;

  if ((BACKEND as string) === 'conpty') {
    logger.info('Daemon stopped (ConPTY sessions killed)');
  } else if ((BACKEND as string) === 'none') {
    logger.info('Daemon stopped');
  } else {
    // tmux/wezterm sessions are intentionally NOT killed — they keep running
    logger.info('Daemon stopped (tmux sessions left running)');
  }
  process.exit(Math.max(exitCode, orderedShutdown.exitCode));
}

const HEALTH_POLL_MS = 30_000;
// Last-resort recovery for a transport turn that has gone silent (no provider
// output) long enough to look like a stuck PHANTOM. This must stay above normal
// long-thinking latency, but not so high that a memory-compression/app-server
// finalize miss leaves the UI "working" for a whole operator session. Active
// tool calls still use the runtime's longer tool-aware floor.
const TRANSPORT_STALE_ACTIVE_TURN_RECOVERY_MS = 12 * 60_000;
const MEMORY_COMPRESSION_AUTO_CONTINUE_AFTER_MS = 12 * 60_000;
const CODEX_STALE_ACTIVE_TURN_AUTO_CONTINUE_AFTER_MS = 12 * 60_000;
const DEFAULT_AGY_STALE_ACTIVE_TURN_AUTO_CONTINUE_AFTER_MS = 12 * 60_000;
const AGY_STALE_ACTIVE_WORK_CEILING_MS = 20 * 60_000;
const AGY_STALE_RETRY_COOLDOWN_MS = 60_000;
const AGY_STALE_MAX_RETRY_ATTEMPTS = 3;
const AGY_STALE_HANDOFF_WINDOW_MS = 30 * 60_000;
const AGY_STALE_HANDOFF_MAX_PER_WINDOW = 2;
const AGY_STALE_HANDOFF_COOLDOWN_MS = 5 * 60_000;
const CODEX_QUOTA_REFRESH_MS = 60_000;
const CONTEXT_REPLICATION_POLL_MS = 30_000;
const CONTEXT_MATERIALIZATION_POLL_MS = 15_000;
/** Periodic V8 major-GC trigger (5 min by default; tuneable via env).
 *  See `startGcPoller()` for the rationale.
 */
const GC_POLL_MS = parseInt(process.env.IMCODES_GC_POLL_MS ?? '300000', 10);
let healthTimer: ReturnType<typeof setInterval> | null = null;
let transportQueueSweepTimer: ReturnType<typeof setInterval> | null = null;
let transportQueueSweepInFlight: Promise<void> | null = null;
const orphanQueueRestoreAttempts = new Map<string, number>();
const memoryCompressionAutoContinuedRunIds = new Set<string>();
const codexAutoContinuedActivityGenerations = new Set<string>();
interface AgyWatchdogGenerationState {
  attempts: number;
  lastAttemptAt: number;
  completed: boolean;
}
interface AgyPendingRecoveryState {
  mode: 'relaunch' | 'continuation';
  sessionInstanceId?: string;
  createdAt?: number;
  stopGeneration: number;
  resetToken?: number;
  targetRuntimeEpoch?: string;
  targetRuntime?: object;
  attempts: number;
  lastAttemptAt: number;
  minutes: number;
  handoffNote?: string;
}
let agyAutoContinuedByRuntime = new WeakMap<object, Map<string, AgyWatchdogGenerationState>>();
const agyPendingPostTeardownRecoveries = new Map<string, AgyPendingRecoveryState>();
const agyWatchdogHandoffTimestamps = new Map<string, number[]>();
const agyWatchdogInFlight = new Set<string>();

function getAgyRuntimeGenerationMap(runtime: object): Map<string, AgyWatchdogGenerationState> {
  let map = agyAutoContinuedByRuntime.get(runtime);
  if (!map) {
    map = new Map<string, AgyWatchdogGenerationState>();
    agyAutoContinuedByRuntime.set(runtime, map);
  }
  return map;
}

function recordAgyGenerationAttempt(runtime: object, generationKey: string, state: AgyWatchdogGenerationState): void {
  const map = getAgyRuntimeGenerationMap(runtime);
  map.set(generationKey, state);
  while (map.size > 512) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function isAgySessionOwnerAndStopCurrent(
  sessionName: string,
  captured: {
    hasRecord: boolean;
    sessionInstanceId?: string;
    createdAt?: number;
    stopGeneration: number;
    resetToken?: number;
    runtimeEpoch?: string;
  },
): boolean {
  if (getSessionHandoffStopGeneration(sessionName) !== captured.stopGeneration) {
    return false;
  }
  if (captured.resetToken !== undefined && !isSessionResetTokenCurrent(sessionName, captured.resetToken)) {
    return false;
  }
  if (captured.hasRecord) {
    const live = getSession(sessionName);
    if (!live || live.state === 'stopped') return false;
    if (captured.sessionInstanceId) {
      if (live.sessionInstanceId !== captured.sessionInstanceId) return false;
    } else if (live.sessionInstanceId || live.createdAt !== captured.createdAt) {
      return false;
    }
    if (captured.runtimeEpoch !== undefined && live.runtimeEpoch !== captured.runtimeEpoch) {
      return false;
    }
  }
  return true;
}

function pruneAgyHandoffTimestamps(sessionName: string, nowMs: number): number[] {
  const cutoff = nowMs - AGY_STALE_HANDOFF_WINDOW_MS;
  const pruned = (agyWatchdogHandoffTimestamps.get(sessionName) ?? []).filter((ts) => ts > cutoff);
  if (pruned.length === 0) {
    agyWatchdogHandoffTimestamps.delete(sessionName);
  } else {
    agyWatchdogHandoffTimestamps.set(sessionName, pruned);
  }
  return pruned;
}

function checkAgyWatchdogHandoffBudget(
  sessionName: string,
  nowMs: number,
): { allowed: true } | { allowed: false; reason: 'window_limit' | 'cooldown' } {
  const timestamps = pruneAgyHandoffTimestamps(sessionName, nowMs);
  if (timestamps.length >= AGY_STALE_HANDOFF_MAX_PER_WINDOW) {
    return { allowed: false, reason: 'window_limit' };
  }
  const last = timestamps.at(-1);
  if (last !== undefined && nowMs - last < AGY_STALE_HANDOFF_COOLDOWN_MS) {
    return { allowed: false, reason: 'cooldown' };
  }
  return { allowed: true };
}

function recordAgyWatchdogHandoffAttempt(sessionName: string, nowMs: number): void {
  const timestamps = pruneAgyHandoffTimestamps(sessionName, nowMs);
  timestamps.push(nowMs);
  agyWatchdogHandoffTimestamps.set(sessionName, timestamps);
  while (agyWatchdogHandoffTimestamps.size > 512) {
    const oldest = agyWatchdogHandoffTimestamps.keys().next().value;
    if (oldest === undefined) break;
    agyWatchdogHandoffTimestamps.delete(oldest);
  }
}

/** Test helper: reset in-memory AGY watchdog generation and handoff rate-limit state. */
export function resetAgyWatchdogStateForTests(): void {
  agyAutoContinuedByRuntime = new WeakMap<object, Map<string, AgyWatchdogGenerationState>>();
  agyPendingPostTeardownRecoveries.clear();
  agyWatchdogHandoffTimestamps.clear();
  agyWatchdogInFlight.clear();
}

function getAgyStaleActiveTurnAutoContinueAfterMs(): number {
  const raw = process.env.IMCODES_AGY_STALE_ACTIVE_TURN_MS?.trim();
  if (!raw) return DEFAULT_AGY_STALE_ACTIVE_TURN_AUTO_CONTINUE_AFTER_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.trunc(parsed)
    : DEFAULT_AGY_STALE_ACTIVE_TURN_AUTO_CONTINUE_AFTER_MS;
}
let codexQuotaTimer: ReturnType<typeof setInterval> | null = null;
let contextReplicationTimer: ReturnType<typeof setInterval> | null = null;
let usageSyncWorker: UsageSyncWorker | null = null;
let contextMaterializationTimer: ReturnType<typeof setInterval> | null = null;
let recentSummaryPruneTimer: ReturnType<typeof setInterval> | null = null;
let activeLiveContextIngestionForShutdown: LiveContextIngestion | null = null;
let gcTimer: ReturnType<typeof setInterval> | null = null;
let eventLoopDelayTimer: ReturnType<typeof setInterval> | null = null;
let capabilityCandidateCleanupTimer: ReturnType<typeof setInterval> | null = null;
let hookServer: http.Server | null = null;

/** Mark an execution clone whose tmux pane has died as completed so the GC
 *  retention reap can later remove it. Execution clones are NEVER respawned —
 *  a dead clone pane means the worker ended. Retention is the configured
 *  duration persisted at create (`resolveExecutionCloneRetentionMs`), falling
 *  back to the parser default for old/rolling records. */
function completeExecutionCloneOnPaneDeath(s: SessionRecord): void {
  const meta = s.executionCloneMetadata;
  if (!meta || meta.completedAt || meta.cleanupState === 'destroying' || meta.cleanupState === 'destroyed') return;
  const now = Date.now();
  upsertSession({
    ...s,
    state: 'stopped',
    updatedAt: now,
    executionCloneMetadata: {
      ...meta,
      completedAt: now,
      retentionExpiresAt: now + resolveExecutionCloneRetentionMs(meta),
      cleanupState: 'collecting',
    },
  });
  timelineEmitter.emit(s.name, EXECUTION_CLONE_TIMELINE.TERMINAL, {
    sessionName: s.name,
    parentRunId: meta.parentRunId,
    reason: 'pane_death',
  });
}

/** Per-session health check. Exported so the execution-clone respawn-skip and
 *  the sweep can be asserted deterministically without the 30s tick (task 3.9). */
export async function checkSessionHealth(s: SessionRecord, probe: TmuxHealthProbe = { exists: sessionExists, paneAlive: isPaneAlive }): Promise<void> {
  if (s.state === 'stopped' || s.state === 'error') return;
  // Execution clones are ephemeral: NEVER auto-respawn (this is the real
  // destroy-safety mechanism — teardown is not atomic). On pane death, mark for
  // the retention reap instead of resurrecting the worker.
  if (isExecutionClone(s)) {
    if (s.runtimeType === 'transport' || isTransportAgent(s.agentType)) return;
  const { getLiveSessionTerminalBackend, rustPtyHost } = await import('./rust-pty-host.js');
  const usingDefaultProbe = probe.exists === sessionExists && probe.paneAlive === isPaneAlive;
  if (usingDefaultProbe && getLiveSessionTerminalBackend(s.name, s) === 'rust-pty') {
    const alive = rustPtyHost.isAlive(s.name);
    if (!alive) {
      if (isExecutionClone(s)) {
        completeExecutionCloneOnPaneDeath(s);
        return;
      }
      if (s.name.startsWith('deck_sub_')) {
        logger.info({ session: s.name }, 'Rust PTY sub-session gone, marking stopped');
        upsertSession({ ...s, state: 'stopped', updatedAt: Date.now() });
        return;
      }
      logger.warn({ session: s.name }, 'Rust PTY main session missing, attempting restart');
      await restartSession(s);
    }
    return;
  } // no pane; bounded by hard-timeout / orchestrator / restart sweep
    try {
      const exists = await probe.exists(s.name);
      if (!exists || !(await probe.paneAlive(s.name))) completeExecutionCloneOnPaneDeath(s);
    } catch { /* ignore */ }
    return;
  }
  // Transport sessions have no tmux pane — skip tmux health checks.
  // Belt-and-suspenders: also check agentType so records persisted before
  // the runtimeType field existed (or written by an older daemon) don't
  // fall through and trigger a tmux restart loop on transport sessions.
  if (s.runtimeType === 'transport' || isTransportAgent(s.agentType)) return;
  const { getLiveSessionTerminalBackend, rustPtyHost } = await import('./rust-pty-host.js');
  const usingDefaultProbe = probe.exists === sessionExists && probe.paneAlive === isPaneAlive;
  if (usingDefaultProbe && getLiveSessionTerminalBackend(s.name, s) === 'rust-pty') {
    const alive = rustPtyHost.isAlive(s.name);
    if (!alive) {
      if (isExecutionClone(s)) {
        completeExecutionCloneOnPaneDeath(s);
        return;
      }
      if (s.name.startsWith('deck_sub_')) {
        logger.info({ session: s.name }, 'Rust PTY sub-session gone, marking stopped');
        upsertSession({ ...s, state: 'stopped', updatedAt: Date.now() });
        return;
      }
      logger.warn({ session: s.name }, 'Rust PTY main session missing, attempting restart');
      await restartSession(s);
    }
    return;
  }
  // Sub-sessions: auto-restart dead panes, mark stopped if tmux session gone entirely
  if (s.name.startsWith('deck_sub_')) {
    try {
      const exists = await probe.exists(s.name);
      if (!exists) {
        logger.info({ session: s.name }, 'Sub-session gone, marking stopped');
        upsertSession({ ...s, state: 'stopped', updatedAt: Date.now() });
      } else if (!(await probe.paneAlive(s.name))) {
        logger.warn({ session: s.name }, 'Sub-session pane dead, respawning');
        await respawnSession(s);
      }
    } catch { /* ignore */ }
    return;
  }
  try {
    const exists = await probe.exists(s.name);
    if (!exists) {
      logger.warn({ session: s.name }, 'Session missing, attempting restart');
      await restartSession(s);
    } else if (!(await probe.paneAlive(s.name))) {
      logger.warn({ session: s.name }, 'Pane dead, respawning');
      await respawnSession(s);
    }
  } catch (err) {
    logger.warn({ session: s.name, err }, 'Health check error');
  }
}

/** Sweep expired execution clones on each health tick (task 3.6). Three branches:
 *  (1) creator-gone orphan sweep — the orchestrator session that created the clone
 *  is gone/stopped/errored, so no owner remains to collect the worker's results;
 *  (2) running clones past their hard timeout are stopped+destroyed; (3) completed
 *  clones past their retention window are reaped. This is a creator-gone orphan
 *  sweep + retention/hardTimeout backstop, NOT a full parent-run-terminal sweep:
 *  registry absence is ambiguous (runs are DELETED on completion) so it can never
 *  prove terminality and is never used here. Creator liveness is the only positive
 *  terminal signal and covers all parent stages. Daemon restart sweeps ALL clones
 *  (see initOnStartup). */
export async function runExecutionCloneSweep(now: number): Promise<void> {
  await sweepExecutionClones(now, {
    // Positive terminal signal: the clone's creator session is provably gone.
    // Unknown/alive creator → protect (fall back to retention/hardTimeout).
    isCloneParentTerminal: (rec) => {
      const creator = rec.executionCloneMetadata?.createdBySessionName;
      if (!creator) return false; // no creator info → protect
      const s = getSession(creator);
      return !s || s.state === 'stopped' || s.state === 'error';
    },
    isRunning: (r) => !r.executionCloneMetadata?.completedAt && r.state !== 'stopped' && r.state !== 'error',
    destroy: (target, reason) => destroyExecutionClone({ target, reason, bypassAuth: true }),
  });
}

/** Run per-session watchdog and stale-turn recovery checks on each health tick. */
export async function runSessionWatchdogRecoverySweep(
  s: Pick<SessionRecord, 'name' | 'agentType' | 'providerId' | 'state'>,
  nowMs = Date.now(),
): Promise<{
  memoryCompressionRecovered: boolean;
  codexSettledFromRollout: boolean;
  codexRecovered: boolean;
  agyRecovered: boolean;
  genericRecovered: boolean;
}> {
  let memoryCompressionRecovered = false;
  try {
    memoryCompressionRecovered = await recoverMemoryCompressionStalledSession(s.name, nowMs);
  } catch (err) {
    logger.warn({ err, sessionName: s.name }, 'memory compression auto-continue watchdog failed');
  }
  // Store-driven settle backstop runs FIRST: if the rollout proves the
  // turn already completed, settle it to idle (no `continue` nudge) rather
  // than letting the stale-turn watchdog treat a finished turn as stalled.
  let codexSettledFromRollout = false;
  if (!memoryCompressionRecovered) {
    codexSettledFromRollout = await reconcileCodexCompletedTurnFromRollout(s, nowMs).catch((err) => {
      logger.warn({ err, sessionName: s.name }, 'codex rollout settle backstop failed');
      return false;
    });
  }
  let codexRecovered = false;
  if (!memoryCompressionRecovered && !codexSettledFromRollout) {
    codexRecovered = await recoverCodexStalledSession(s, nowMs).catch((err) => {
      logger.warn({ err, sessionName: s.name }, 'codex stale-turn auto-continue watchdog failed');
      return false;
    });
  }
  let agyRecovered = false;
  if (!memoryCompressionRecovered && !codexSettledFromRollout && !codexRecovered) {
    agyRecovered = await recoverAgyStalledSession(s, nowMs).catch((err) => {
      logger.warn({ err, sessionName: s.name }, 'agy stale-turn auto-recovery watchdog failed');
      return false;
    });
  }
  // Safety net: settle a phantom (silent-but-"active") transport turn to
  // idle — and drain any queued work — so the session can't stay "working"
  // forever. Fires whether or not anything is queued.
  let genericRecovered = false;
  try {
    if (shouldRunGenericSilentActiveTurnRecovery(s, memoryCompressionRecovered || codexRecovered || agyRecovered)) {
      genericRecovered = getTransportRuntime(s.name)?.recoverSilentActiveTurn({
        reason: 'health-poll-stale-active-turn',
        staleMs: TRANSPORT_STALE_ACTIVE_TURN_RECOVERY_MS,
        nowMs,
      }) ?? false;
    }
  } catch (err) {
    logger.warn({ err, sessionName: s.name }, 'transport stale-active-turn recovery sweep error');
  }
  return {
    memoryCompressionRecovered,
    codexSettledFromRollout,
    codexRecovered,
    agyRecovered,
    genericRecovered,
  };
}

/** Periodically check all running sessions; restart any that have disappeared or died. */
function startHealthPoller(): void {
  healthTimer = setInterval(async () => {
    const sessions = listSessions();
    const tmuxProbe = createTmuxHealthProbe();
    for (const s of sessions) {
      await checkSessionHealth(s, tmuxProbe);
      await runSessionWatchdogRecoverySweep(s);
      // Safety net: rehydrate transport-queue rows that survive only in SQLite
      // (a message queued behind an in-flight turn before a restart, then the
      // runtime was rebuilt with an empty in-memory queue) and drain them. The
      // restore-path rehydrate in restoreTransportSessions can be missed when the
      // runtime was already bound by another path or an intervening await threw,
      // so this poller reconciles the desync within one cycle regardless of how
      // the runtime came to exist. Idempotent: during normal operation the store
      // rows are already in _pendingMessages and dedup by clientMessageId +
      // delivery tombstone skips them, so it only acts on genuine orphans.
      try {
        const rehydrateRuntime = getTransportRuntime(s.name);
        if (rehydrateRuntime && rehydrateRuntime.rehydratePendingFromStore('health-poll') > 0) {
          rehydrateRuntime.drainPendingIfIdle('health-poll-sqlite-rehydrate');
        }
      } catch (err) {
        logger.warn({ err, sessionName: s.name }, 'transport queue rehydrate sweep error');
      }
    }
    try {
      await runExecutionCloneSweep(Date.now());
    } catch (err) {
      logger.warn({ err }, 'Execution-clone sweep error');
    }
  }, HEALTH_POLL_MS);
}

/**
 * Reconcile durable queue rows independently of in-process idle hooks. Rows
 * can outlive a runtime (hook outage, restart, or a deferred sub-session), so
 * the SQLite authority is the sweep's source of truth. The sweep is bounded
 * and idempotent: a live runtime rehydrates and drains when idle; a missing
 * runtime is launched once and its normal restore path performs the drain.
 */
const MAX_PRUNE_BROADCAST_SESSIONS_PER_SWEEP = 50;

export async function reconcileDurableTransportQueues(): Promise<void> {
  if (transportQueueSweepInFlight) return transportQueueSweepInFlight;
  const run = (async () => {
    // Restore-backoff entries of sessions deleted in the meantime must not linger.
    pruneTransportRestoreBackoff((name) => !!getSession(name));
    const store = getTransportQueueStore();
    const stale = store.expireStaleDelegationEntries();
    const pruned = store.pruneExpiredTerminalEntries(
      Date.now(),
      undefined,
      MAX_PRUNE_BROADCAST_SESSIONS_PER_SWEEP,
    );
    if (pruned.prunedCount > 0) {
      logger.info(
        { prunedCount: pruned.prunedCount, sessions: pruned.sessions },
        'transport queue expired terminal rows pruned',
      );
      for (const sessionName of pruned.sessions) {
        const runtime = getTransportRuntime(sessionName);
        const snapshot = store.readSnapshotSafely(sessionName, 'prune_expired_terminal');
        const liveState = resolveQueueLiveSessionState(sessionName, runtime, snapshot);
        timelineEmitter.emit(sessionName, 'session.state', {
          state: liveState,
          ...transportQueueSnapshotToPayload(snapshot),
        }, { source: 'daemon', confidence: 'high' });
      }
    }
    if (stale.length > 0) {
      const bySender = new Map<string, Array<{ sessionName: string; createdAt: number; firstLine: string }>>();
      for (const entry of stale) {
        const sender = /Message from IM\.codes session:\s*([A-Za-z0-9_-]+)/.exec(entry.text)?.[1];
        if (!sender) continue;
        const list = bySender.get(sender) ?? [];
        if (list.length < 20) {
          const firstLine = entry.text.split(/\r?\n/).find((line) => line.trim() && !line.startsWith('<imcodes-'))?.trim() ?? 'delegation';
          list.push({ sessionName: entry.sessionName, createdAt: entry.createdAt, firstLine: firstLine.slice(0, 120) });
        }
        bySender.set(sender, list);
      }
      for (const [sender, entries] of bySender) {
        timelineEmitter.emit(sender, 'assistant.text', {
          ...attachDaemonUserNotice(
            DAEMON_USER_NOTICE_CODE.STALE_DELEGATION_MESSAGES_EXPIRED,
            `⚠️ ${entries.length} 条过期的代理消息已丢弃，请重新发送仍然相关的任务。\n${entries
              .map((entry) => `- ${entry.sessionName} @ ${new Date(entry.createdAt).toISOString()}: ${entry.firstLine}`)
              .join('\n')}`,
            {
              count: entries.length,
              detail: entries
                .map((entry) => `${entry.sessionName}: ${entry.firstLine}`)
                .join('; '),
            },
          ),
          streaming: false,
          memoryExcluded: true,
        }, { source: 'daemon', confidence: 'high' });
        logger.info({ sender, entries }, 'transport queue stale delegation rows expired and sender notified');
      }
    }
    const liveCandidates = new Map(
      store.listLiveQueueSessions().map((candidate) => [candidate.sessionName, candidate]),
    );
    for (const candidate of store.listQueueSessionsForReconciliation()) {
      const liveCandidate = liveCandidates.get(candidate.sessionName);
      const runtime = getTransportRuntime(candidate.sessionName);
      try {
        const session = getSession(candidate.sessionName);
        const decision = classifyQueueSweepCandidate({
          hasLiveRows: !!liveCandidate,
          hasBoundRuntime: !!runtime?.providerSessionId,
          restorableSession: !!session
            && !isIncognitoSession(session)
            && isTransportAgent(session.agentType)
            && (Boolean(session.providerSessionId)
              || Boolean(session.providerResumeId)
              || Boolean(session.ccSessionId)
              || Boolean(session.codexSessionId)
              || session.agentType === AGY_SDK_PROVIDER_ID),
        });
        if (decision === 'rehydrate_bound_runtime') {
          const recovered = runtime!.rehydratePendingFromStore('durable-queue-sweep');
          if (recovered > 0) runtime!.drainPendingIfIdle('durable-queue-sweep');
          continue;
        }
        if (decision === 'skip_no_live_rows') {
          // Only terminal rows: nothing to drain, so no restore attempt (it
          // used to be retried every sweep for a session that could never
          // restore, e.g. cursor-headless without a durable provider id).
          orphanQueueRestoreAttempts.delete(candidate.sessionName);
          continue;
        }
        if (decision === 'count_orphan_attempt') {
          const attempt = (orphanQueueRestoreAttempts.get(candidate.sessionName) ?? 0) + 1;
          orphanQueueRestoreAttempts.set(candidate.sessionName, attempt);
          if (shouldQuarantineUnrestorableQueueSession(attempt)) {
            store.dropUnrestorableSession(candidate.sessionName);
            orphanQueueRestoreAttempts.delete(candidate.sessionName);
            logger.warn({
              sessionName: candidate.sessionName,
              pendingCount: candidate.pendingCount,
              attempts: attempt,
              droppedCount: candidate.pendingCount,
            }, 'transport queue orphan had no restorable target; dropped after bounded retries');
          }
          continue;
        }
        orphanQueueRestoreAttempts.delete(candidate.sessionName);
        void ensureTransportRuntimeForPendingResend(candidate.sessionName).then(() => {
          orphanQueueRestoreAttempts.delete(candidate.sessionName);
        }).catch((err) => {
          logger.warn({ err, sessionName: candidate.sessionName }, 'durable transport queue sweep runtime restore failed');
        });
      } catch (err) {
        logger.warn({ err, sessionName: candidate.sessionName }, 'durable transport queue sweep failed');
      }
    }
  })();
  transportQueueSweepInFlight = run;
  try {
    await run;
  } finally {
    if (transportQueueSweepInFlight === run) transportQueueSweepInFlight = null;
  }
}

function startDurableTransportQueueSweep(): void {
  void reconcileDurableTransportQueues();
  transportQueueSweepTimer = setInterval(() => {
    void reconcileDurableTransportQueues();
  }, TRANSPORT_QUEUE_SWEEP_INTERVAL_MS);
  transportQueueSweepTimer.unref?.();
}


function isTransportDiagnosticActive(diagnostic: TransportRuntimeDiagnosticSnapshot): boolean {
  return diagnostic.sending
    || diagnostic.activeDispatchCount > 0
    || diagnostic.blockingWorkCount > 0
    || diagnostic.status === 'thinking'
    || diagnostic.status === 'streaming'
    || diagnostic.status === 'tool_running'
    || diagnostic.status === 'permission';
}

function isCodexTransportSession(s: Pick<SessionRecord, 'agentType' | 'providerId'>): boolean {
  return s.agentType === 'codex-sdk' || s.providerId === 'codex-sdk';
}

function isAgyTransportSession(s: Pick<SessionRecord, 'agentType' | 'providerId'>): boolean {
  return s.agentType === 'agy-sdk' || s.providerId === 'agy-sdk';
}

export function shouldRunGenericSilentActiveTurnRecovery(
  s: Pick<SessionRecord, 'agentType' | 'providerId'>,
  recoveredByContinueWatchdog = false,
): boolean {
  if (recoveredByContinueWatchdog) return false;
  // Codex and AGY silent-turn recovery are owned by recoverCodexStalledSession()
  // and recoverAgyStalledSession(), which enforce provider-specific env thresholds
  // and live background-work progress protections before cancelling. Letting the
  // generic settle-only recovery run would bypass those protections and kill active work.
  return !isCodexTransportSession(s) && !isAgyTransportSession(s);
}

function rememberBoundedGeneration(generations: Set<string>, generationKey: string): void {
  generations.add(generationKey);
  while (generations.size > 512) {
    const oldest = generations.values().next().value;
    if (oldest === undefined) break;
    generations.delete(oldest);
  }
}

function rememberCodexAutoContinuedGeneration(generationKey: string): void {
  rememberBoundedGeneration(codexAutoContinuedActivityGenerations, generationKey);
}

/**
 * Store-driven settle BACKSTOP for codex-sdk sessions. The 2s primary rollout
 * settle poll and the fs.watch that arms it are per-turn and torn down with the
 * turn; the 12-minute active-turn watchdog only fires while the runtime reports
 * an ACTIVE turn (isTransportDiagnosticActive) — so a turn that genuinely
 * completed (task_complete in the rollout) but whose completion notification was
 * lost, whose rollout watch was disarmed, or whose in-memory runningTurnId
 * desynced falls into a gap: nothing clears the persisted `running` state and
 * the UI shows "working" forever. This backstop runs on the always-on health
 * poll (independent of any per-turn timer): for a codex session the store still
 * reports as `running`, it asks the provider whether the rollout tail proves the
 * turn already reached task_complete and, if so, settles it via the normal
 * completion path. Returns true iff a turn was settled.
 */
export async function reconcileCodexCompletedTurnFromRollout(
  s: Pick<SessionRecord, 'name' | 'agentType' | 'providerId' | 'state'>,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!isCodexTransportSession(s)) return false;
  // Only a session the store still believes is working can be a zombie turn.
  if (s.state !== 'running') return false;
  const runtime = getTransportRuntime(s.name);
  if (!runtime) return false;
  return runtime.reconcileCompletedCodexTurnFromRollout({ nowMs });
}

export async function recoverCodexStalledSession(
  s: Pick<SessionRecord, 'name' | 'agentType' | 'providerId'>,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!isCodexTransportSession(s)) return false;
  const runtime = getTransportRuntime(s.name);
  if (!runtime) return false;
  const diagnostic = runtime.getDiagnosticSnapshot(nowMs);
  if (!isTransportDiagnosticActive(diagnostic)) return false;
  // Do not kill a legitimate long-running provider tool. This watchdog is for
  // Codex turns that have made no visible progress, not for shell/test/build
  // tools that can be quiet while doing real work.
  if (diagnostic.activeToolCount > 0 || runtime.hasPendingAskQuestion?.()) return false;
  if (diagnostic.lastActivityAgeMs < CODEX_STALE_ACTIVE_TURN_AUTO_CONTINUE_AFTER_MS) return false;

  const generationKey = normalizeActivityGeneration(diagnostic.activityGeneration)
    ?? `${s.name}:unknown:${diagnostic.pendingVersion}`;
  if (codexAutoContinuedActivityGenerations.has(generationKey)) return false;
  rememberCodexAutoContinuedGeneration(generationKey);

  const commandId = `auto-codex-stale-continue:${generationKey}`;
  logger.warn(
    {
      sessionName: s.name,
      generationKey,
      ageMs: diagnostic.lastActivityAgeMs,
      staleMs: CODEX_STALE_ACTIVE_TURN_AUTO_CONTINUE_AFTER_MS,
      diagnostic,
    },
    'codex watchdog stopping stale active turn and sending continue',
  );
  timelineEmitter.emit(
    s.name,
    'assistant.text',
    {
      ...attachDaemonUserNotice(
        DAEMON_USER_NOTICE_CODE.CODEX_WATCHDOG_RECOVERED,
        '⚠️ Codex watchdog stopped a stale turn after 12 minutes with no activity and sent `continue`.',
        { minutes: CODEX_STALE_ACTIVE_TURN_AUTO_CONTINUE_AFTER_MS / 60_000 },
      ),
      streaming: false,
      automation: true,
      memoryExcluded: true,
    },
    { source: 'daemon', confidence: 'high' },
  );

  timelineEmitter.emit(
    s.name,
    'user.message',
    {
      text: 'continue',
      clientMessageId: commandId,
      allowDuplicate: true,
      // The watchdog's own nudge, not the human's input.
      [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
    },
    { source: 'daemon', confidence: 'high', eventId: `transport-user:${commandId}` },
  );
  const sendResult = runtime.send('continue', commandId, undefined, undefined, {
    queuePlacement: 'front',
    timelineCommitted: true,
    messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
  });
  if (sendResult === 'queued') await runtime.cancel();
  return true;
}

function evaluateAgyStallWindow(
  diagnostic: ReturnType<NonNullable<ReturnType<typeof getTransportRuntime>>['getDiagnosticSnapshot']>,
  staleMs: number,
  nowMs: number,
): {
  stalled: boolean;
  providerSilenceMs: number;
  backgroundSilenceMs: number | null;
  effectiveSilenceMs: number;
  appendTimedOut: boolean;
  unackedCount: number;
  unackedAgeMs: number;
  activeWorkCeilingMs: number;
  minutes: number;
} {
  const providerSilenceMs = diagnostic.providerOutputSilenceMs
    ?? diagnostic.lastProviderOutputAgeMs
    ?? diagnostic.lastActivityAgeMs;
  const unackedCount = diagnostic.unacknowledgedActiveAppendCount ?? 0;
  const oldestUnackedAt = diagnostic.oldestUnacknowledgedActiveAppendAt ?? null;
  const unackedAgeMs = unackedCount > 0 && oldestUnackedAt !== null
    ? Math.max(0, nowMs - oldestUnackedAt)
    : 0;
  const appendTimedOut = unackedCount > 0 && unackedAgeMs >= staleMs;
  const silenceTimedOut = providerSilenceMs >= staleMs;
  const activeWorkCeilingMs = Math.max(staleMs, AGY_STALE_ACTIVE_WORK_CEILING_MS);
  const backgroundProgressAt = diagnostic.lastBackgroundProgressAt ?? null;
  const hasLiveBackgroundProgress = (diagnostic.backgroundWorkCount ?? 0) > 0
    && typeof backgroundProgressAt === 'number'
    && Number.isFinite(backgroundProgressAt);
  const backgroundSilenceMs = hasLiveBackgroundProgress
    ? Math.max(0, nowMs - backgroundProgressAt)
    : null;
  const effectiveSilenceMs = backgroundSilenceMs !== null
    ? Math.min(providerSilenceMs, backgroundSilenceMs)
    : providerSilenceMs;
  const protectedByActiveWork = (diagnostic.activeToolCount > 0 || (diagnostic.backgroundWorkCount ?? 0) > 0)
    && effectiveSilenceMs < activeWorkCeilingMs
    && (
      !appendTimedOut
      || unackedAgeMs < activeWorkCeilingMs
      || (backgroundSilenceMs !== null && backgroundSilenceMs < activeWorkCeilingMs)
    );
  const stalled = (appendTimedOut || silenceTimedOut) && !protectedByActiveWork;
  const effectiveWaitMs = appendTimedOut && backgroundSilenceMs === null
    ? unackedAgeMs
    : effectiveSilenceMs;
  return {
    stalled,
    providerSilenceMs,
    backgroundSilenceMs,
    effectiveSilenceMs,
    appendTimedOut,
    unackedCount,
    unackedAgeMs,
    activeWorkCeilingMs,
    minutes: Math.max(1, Math.round(effectiveWaitMs / 60_000)),
  };
}

export async function recoverAgyStalledSession(
  s: Pick<SessionRecord, 'name' | 'agentType' | 'providerId'>,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!isAgyTransportSession(s)) return false;
  if (agyWatchdogInFlight.has(s.name)) return false;
  const runtime = getTransportRuntime(s.name);

  // Resume any pending post-teardown relaunch or failed continuation before checking
  // stale-active-turn thresholds (covers `!runtime` and idle post-handoff states).
  const pendingRecovery = agyPendingPostTeardownRecoveries.get(s.name);
  if (pendingRecovery) {
    const liveRecord = getSession(s.name);
    const pendingOwnerValid = Boolean(
      liveRecord
      && !isIncognitoSession(liveRecord)
      && isAgySessionOwnerAndStopCurrent(s.name, {
        hasRecord: true,
        sessionInstanceId: pendingRecovery.sessionInstanceId,
        createdAt: pendingRecovery.createdAt,
        stopGeneration: pendingRecovery.stopGeneration,
        resetToken: pendingRecovery.resetToken,
        runtimeEpoch: pendingRecovery.mode === 'continuation' ? pendingRecovery.targetRuntimeEpoch : undefined,
      }),
    );
    if (!pendingOwnerValid) {
      agyPendingPostTeardownRecoveries.delete(s.name);
      return false;
    }

    // Continuation mode whose target runtime disappeared transitions to controlled relaunch,
    // inheriting attempts and cooldown instead of silently dropping the recovery.
    if (pendingRecovery.mode === 'continuation' && !runtime) {
      pendingRecovery.mode = 'relaunch';
      delete pendingRecovery.targetRuntime;
      delete pendingRecovery.targetRuntimeEpoch;
    }

    if (pendingRecovery.mode === 'relaunch' && runtime) {
      // A live runtime is now present (e.g. ordinary send or external recovery brought it back);
      // clear pending relaunch so normal stale-turn watchdog detection proceeds unobstructed.
      agyPendingPostTeardownRecoveries.delete(s.name);
      logger.info({ sessionName: s.name, attempts: pendingRecovery.attempts }, 'agy watchdog cleared pending relaunch after live runtime reappeared');
    } else {
      if (pendingRecovery.mode === 'continuation' && runtime) {
        if (pendingRecovery.targetRuntime && runtime !== pendingRecovery.targetRuntime) {
          agyPendingPostTeardownRecoveries.delete(s.name);
          return false;
        }
        const diag = typeof runtime.getDiagnosticSnapshot === 'function'
          ? runtime.getDiagnosticSnapshot(nowMs, { sampleBackgroundProgress: false })
          : undefined;
        if (runtime.sending || (runtime.pendingCount ?? 0) > 0 || (diag && isTransportDiagnosticActive(diag))) {
          agyPendingPostTeardownRecoveries.delete(s.name);
          return false;
        }
      }
      if (pendingRecovery.attempts >= AGY_STALE_MAX_RETRY_ATTEMPTS) {
        agyPendingPostTeardownRecoveries.delete(s.name);
        logger.warn(
          { sessionName: s.name, mode: pendingRecovery.mode, attempts: pendingRecovery.attempts },
          'agy watchdog pending recovery exhausted max retries; clearing pending state',
        );
        if (!runtime) return false;
      } else {
        if (nowMs - pendingRecovery.lastAttemptAt < AGY_STALE_RETRY_COOLDOWN_MS) return false;

        agyWatchdogInFlight.add(s.name);
        try {
          pendingRecovery.attempts += 1;
          pendingRecovery.lastAttemptAt = nowMs;
          const finishExhaustedIfNeeded = (): void => {
            if (pendingRecovery.attempts >= AGY_STALE_MAX_RETRY_ATTEMPTS) {
              agyPendingPostTeardownRecoveries.delete(s.name);
              logger.warn(
                { sessionName: s.name, mode: pendingRecovery.mode, attempts: pendingRecovery.attempts },
                'agy watchdog pending recovery exhausted max retries; clearing pending state',
              );
            }
          };
          if (pendingRecovery.mode === 'continuation' && runtime) {
            const commandId = `auto-agy-handoff-continue-retry:${nowMs}:${pendingRecovery.attempts}`;
            const hasPendingPack = Boolean(
              typeof (runtime as { hasPendingHandoff?: () => boolean }).hasPendingHandoff === 'function'
              && runtime.hasPendingHandoff?.(),
            );
            const trimmedNote = pendingRecovery.handoffNote?.trim();
            const continueText = !hasPendingPack && trimmedNote
              ? `Continue the interrupted work.\n\n${trimmedNote}`
              : 'Continue the interrupted work.';
            timelineEmitter.emit(
              s.name,
              'user.message',
              {
                text: continueText,
                clientMessageId: commandId,
                allowDuplicate: true,
                [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
              },
              { source: 'daemon', confidence: 'high', eventId: `transport-user:${commandId}` },
            );
            try {
              const sendResult = runtime.send(continueText, commandId, undefined, undefined, {
                queuePlacement: 'front',
                timelineCommitted: true,
                messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
              });
              if (sendResult === 'sent' || sendResult === 'queued') {
                agyPendingPostTeardownRecoveries.delete(s.name);
                return true;
              }
              logger.warn({ sessionName: s.name, sendResult, attempts: pendingRecovery.attempts }, 'agy watchdog pending continuation retry rejected');
              finishExhaustedIfNeeded();
              return false;
            } catch (err) {
              logger.warn({ err, sessionName: s.name, attempts: pendingRecovery.attempts }, 'agy watchdog pending continuation retry threw');
              finishExhaustedIfNeeded();
              return false;
            }
          }

          if (pendingRecovery.mode === 'relaunch' && liveRecord && !runtime) {
            const retryHandoffNote = pendingRecovery.handoffNote
              ?? buildAgyWatchdogHandoffNote({ minutes: pendingRecovery.minutes });
            let retryOutcome: WatchdogHandoffOutcome | undefined;
            try {
              await handoffSessionConversation(
                liveRecord,
                (getActiveServerLink() as ServerLink | null) ?? undefined,
                undefined,
                {
                  forceAutoContinue: true,
                  preservePendingMessages: true,
                  cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
                  noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
                  noticeParams: { minutes: pendingRecovery.minutes },
                  noticeFallbackText: `⚠️ Antigravity watchdog stopped a stalled turn after ${pendingRecovery.minutes} minute(s) without output, handed off to a fresh conversation, and resumed automatically.`,
                  handoffNote: retryHandoffNote,
                  onOutcome: (outcome) => { retryOutcome = outcome; },
                },
              );
            } catch (err) {
              logger.warn({ err, sessionName: s.name, attempts: pendingRecovery.attempts }, 'agy watchdog post-teardown relaunch retry threw');
              finishExhaustedIfNeeded();
              return false;
            }
            const resolved = retryOutcome ?? { status: 'completed' as const };
            if (resolved.status === 'completed') {
              agyPendingPostTeardownRecoveries.delete(s.name);
              return true;
            }
            if (resolved.status === 'aborted') {
              agyPendingPostTeardownRecoveries.delete(s.name);
              return false;
            }
            if (resolved.resetToken !== undefined) {
              pendingRecovery.resetToken = resolved.resetToken;
            }
            if (resolved.status === 'continuation_failed') {
              const targetRt = resolved.targetRuntime ?? getTransportRuntime(s.name);
              if (targetRt) {
                pendingRecovery.mode = 'continuation';
                pendingRecovery.targetRuntime = targetRt;
                pendingRecovery.targetRuntimeEpoch = resolved.targetRuntimeEpoch ?? getSession(s.name)?.runtimeEpoch;
              } else {
                pendingRecovery.mode = 'relaunch';
                delete pendingRecovery.targetRuntime;
                delete pendingRecovery.targetRuntimeEpoch;
              }
            }
            finishExhaustedIfNeeded();
            return false;
          }
          agyPendingPostTeardownRecoveries.delete(s.name);
          return false;
        } finally {
          agyWatchdogInFlight.delete(s.name);
        }
      }
    }
  }

  if (!runtime) return false;
  if (runtime.hasPendingAskQuestion?.()) return false;
  const diagnostic = runtime.getDiagnosticSnapshot(nowMs, { sampleBackgroundProgress: true });
  if (!isTransportDiagnosticActive(diagnostic)) return false;

  const staleMs = getAgyStaleActiveTurnAutoContinueAfterMs();
  const initialStall = evaluateAgyStallWindow(diagnostic, staleMs, nowMs);
  if (!initialStall.stalled) return false;
  const {
    providerSilenceMs,
    backgroundSilenceMs,
    effectiveSilenceMs,
    appendTimedOut,
    unackedCount,
    unackedAgeMs,
    activeWorkCeilingMs,
    minutes,
  } = initialStall;

  const streamTimeoutCount = diagnostic.streamTimeoutCount ?? 0;
  const streamTimeoutAt = diagnostic.lastStreamTimeoutAt ?? null;
  const retryableErrorCount = diagnostic.retryableErrorCount ?? 0;
  const retryableErrorAt = diagnostic.lastRetryableErrorAt ?? null;

  const generationKey = normalizeActivityGeneration(diagnostic.activityGeneration)
    ?? `${s.name}:unknown:${diagnostic.pendingVersion}`;
  const runtimeAttempts = getAgyRuntimeGenerationMap(runtime);
  const existingAttempt = runtimeAttempts.get(generationKey);
  if (existingAttempt) {
    if (existingAttempt.completed) return false;
    if (existingAttempt.attempts >= AGY_STALE_MAX_RETRY_ATTEMPTS) return false;
    if (nowMs - existingAttempt.lastAttemptAt < AGY_STALE_RETRY_COOLDOWN_MS) return false;
  }

  agyWatchdogInFlight.add(s.name);
  try {
    const attemptState: AgyWatchdogGenerationState = {
      attempts: (existingAttempt?.attempts ?? 0) + 1,
      lastAttemptAt: nowMs,
      completed: false,
    };

    const sessionRecord = getSession(s.name);
    const capturedOwner = {
      hasRecord: Boolean(sessionRecord),
      sessionInstanceId: sessionRecord?.sessionInstanceId,
      createdAt: sessionRecord?.createdAt,
      stopGeneration: getSessionHandoffStopGeneration(s.name),
    };
    const isOwnerAndStopCurrent = () => isAgySessionOwnerAndStopCurrent(s.name, capturedOwner);
    const handoffEligibility: { allowed: true } | { allowed: false; reason: 'window_limit' | 'cooldown' | 'incognito' | 'missing_session' } = !sessionRecord
      ? { allowed: false, reason: 'missing_session' }
      : isIncognitoSession(sessionRecord)
        ? { allowed: false, reason: 'incognito' }
        : checkAgyWatchdogHandoffBudget(s.name, nowMs);

    if (handoffEligibility.allowed && sessionRecord) {
      // Collect recent tool calls BEFORE deducting budget/attempts or calling
      // handoffSessionConversation, so any stop/reset/output-resume occurring
      // during an async SQLite fallback cleanly aborts recovery.
      let recentToolEvents = timelineEmitter.getRecentToolCallEvents?.(s.name, 5) ?? [];
      let didAwaitSqlite = false;
      if (recentToolEvents.length === 0) {
        didAwaitSqlite = true;
        try {
          const fallbackEvents = await timelineStore.readByTypesPreferred(s.name, ['tool.call'], { limit: 5 });
          if (Array.isArray(fallbackEvents)) {
            recentToolEvents = fallbackEvents;
          }
        } catch {
          // Never block watchdog recovery when the SQLite projection is busy or unavailable.
        }
      }
      if (didAwaitSqlite) {
        if (!isOwnerAndStopCurrent()) return false;
        const postAwaitRuntime = getTransportRuntime(s.name);
        if (!postAwaitRuntime || postAwaitRuntime !== runtime) return false;
        if (postAwaitRuntime.hasPendingAskQuestion?.()) return false;
        const freshDiagnostic = postAwaitRuntime.getDiagnosticSnapshot(nowMs, { sampleBackgroundProgress: true });
        if (!isTransportDiagnosticActive(freshDiagnostic)) return false;
        const freshGenerationKey = normalizeActivityGeneration(freshDiagnostic.activityGeneration)
          ?? `${s.name}:unknown:${freshDiagnostic.pendingVersion}`;
        if (freshGenerationKey !== generationKey) return false;
        if (!evaluateAgyStallWindow(freshDiagnostic, staleMs, nowMs).stalled) return false;
      }

      recordAgyGenerationAttempt(runtime, generationKey, attemptState);
      recordAgyWatchdogHandoffAttempt(s.name, nowMs);
      logger.warn(
        {
          sessionName: s.name,
          generationKey,
          attempt: attemptState.attempts,
          providerSilenceMs,
          backgroundSilenceMs,
          effectiveSilenceMs,
          staleMs,
          activeWorkCeilingMs,
          ...(streamTimeoutCount > 0 ? { streamTimeoutCount, streamTimeoutAt } : {}),
          ...(retryableErrorCount > 0 ? { retryableErrorCount, retryableErrorAt } : {}),
          unackedCount,
          unackedAgeMs,
          diagnostic,
        },
        'agy watchdog handing off stalled active turn to a fresh session with forced auto-continuation',
      );
      const handoffNote = buildAgyWatchdogHandoffNote({
        minutes,
        streamTimeoutCount,
        retryableErrorCount,
        recentToolCalls: formatRecentToolCallsForHandoff(recentToolEvents),
      });
      let handoffOutcome: WatchdogHandoffOutcome | undefined;
      try {
        await handoffSessionConversation(
          sessionRecord,
          (getActiveServerLink() as ServerLink | null) ?? undefined,
          undefined,
          {
            forceAutoContinue: true,
            preservePendingMessages: true,
            cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
            noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
            noticeParams: { minutes },
            noticeFallbackText: `⚠️ Antigravity watchdog stopped a stalled turn after ${minutes} minute(s) without output, handed off to a fresh conversation, and resumed automatically.`,
            handoffNote,
            onOutcome: (outcome) => { handoffOutcome = outcome; },
          },
        );
      } catch (err) {
        if (!isOwnerAndStopCurrent()) {
          agyPendingPostTeardownRecoveries.delete(s.name);
          return false;
        }
        const postErrRuntime = getTransportRuntime(s.name);
        handoffOutcome = !postErrRuntime
          ? { status: 'failed_post_teardown', error: err }
          : { status: 'failed_pre_teardown', error: err };
        logger.warn(
          { err, sessionName: s.name, generationKey, attempt: attemptState.attempts, postErrHasRuntime: Boolean(postErrRuntime) },
          'agy watchdog handoff threw; evaluating safe recovery/fallback',
        );
      }

      if (!isOwnerAndStopCurrent()) {
        agyPendingPostTeardownRecoveries.delete(s.name);
        return false;
      }
      const resolvedOutcome = handoffOutcome ?? { status: 'completed' as const };
      if (resolvedOutcome.status === 'completed') {
        agyPendingPostTeardownRecoveries.delete(s.name);
        attemptState.completed = true;
        return true;
      }
      if (resolvedOutcome.status === 'aborted') {
        agyPendingPostTeardownRecoveries.delete(s.name);
        return false;
      }
      if (resolvedOutcome.status === 'failed_post_teardown') {
        agyPendingPostTeardownRecoveries.set(s.name, {
          mode: 'relaunch',
          sessionInstanceId: capturedOwner.sessionInstanceId,
          createdAt: capturedOwner.createdAt,
          stopGeneration: capturedOwner.stopGeneration,
          ...(resolvedOutcome.resetToken !== undefined ? { resetToken: resolvedOutcome.resetToken } : {}),
          attempts: 1,
          lastAttemptAt: nowMs,
          minutes,
          handoffNote,
        });
        logger.warn(
          { sessionName: s.name, generationKey, err: resolvedOutcome.error },
          'agy watchdog handoff failed after teardown; scheduled controlled relaunch retry',
        );
        return false;
      }
      if (resolvedOutcome.status === 'continuation_failed') {
        const targetRt = resolvedOutcome.targetRuntime ?? getTransportRuntime(s.name);
        if (targetRt) {
          agyPendingPostTeardownRecoveries.set(s.name, {
            mode: 'continuation',
            sessionInstanceId: capturedOwner.sessionInstanceId,
            createdAt: capturedOwner.createdAt,
            stopGeneration: capturedOwner.stopGeneration,
            ...(resolvedOutcome.resetToken !== undefined ? { resetToken: resolvedOutcome.resetToken } : {}),
            targetRuntimeEpoch: resolvedOutcome.targetRuntimeEpoch ?? getSession(s.name)?.runtimeEpoch,
            targetRuntime: targetRt,
            attempts: 1,
            lastAttemptAt: nowMs,
            minutes,
            handoffNote,
          });
          logger.warn(
            { sessionName: s.name, generationKey, err: resolvedOutcome.error },
            'agy watchdog handoff relaunched but continuation failed; scheduled continuation retry',
          );
        } else {
          agyPendingPostTeardownRecoveries.set(s.name, {
            mode: 'relaunch',
            sessionInstanceId: capturedOwner.sessionInstanceId,
            createdAt: capturedOwner.createdAt,
            stopGeneration: capturedOwner.stopGeneration,
            ...(resolvedOutcome.resetToken !== undefined ? { resetToken: resolvedOutcome.resetToken } : {}),
            attempts: 1,
            lastAttemptAt: nowMs,
            minutes,
            handoffNote,
          });
          logger.warn(
            { sessionName: s.name, generationKey, err: resolvedOutcome.error },
            'agy watchdog handoff continuation had no live runtime; scheduled controlled relaunch retry',
          );
        }
        return false;
      }
    }

    if (!isOwnerAndStopCurrent()) {
      return false;
    }
    recordAgyGenerationAttempt(runtime, generationKey, attemptState);
    const fallbackRuntime = getTransportRuntime(s.name);
    if (!fallbackRuntime || fallbackRuntime !== runtime) {
      logger.warn(
        { sessionName: s.name, generationKey, attempt: attemptState.attempts },
        'agy watchdog fallback skipped because original runtime is no longer current',
      );
      return false;
    }

    const replayedEntries = fallbackRuntime.requeueUnacknowledgedActiveAppendsFront?.() ?? [];
    const fallbackReason = handoffEligibility.allowed ? 'handoff_failed' : handoffEligibility.reason;
    const isRateLimitedFallback = fallbackReason === 'window_limit' || fallbackReason === 'cooldown';

    logger.warn(
      {
        sessionName: s.name,
        generationKey,
        attempt: attemptState.attempts,
        fallbackReason,
        providerSilenceMs,
        backgroundSilenceMs,
        effectiveSilenceMs,
        staleMs,
        activeWorkCeilingMs,
        unackedCount,
        unackedAgeMs,
        replayedCount: replayedEntries.length,
        diagnostic,
      },
      'agy watchdog stopping stalled active turn and recovering automatically',
    );
    if (!existingAttempt) {
      const noticePayload = isRateLimitedFallback
        ? attachDaemonUserNotice(
            DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_LIMIT_REACHED,
            `⚠️ Antigravity watchdog hit the automatic handoff limit (${AGY_STALE_HANDOFF_MAX_PER_WINDOW} in ${AGY_STALE_HANDOFF_WINDOW_MS / 60_000} minutes); fell back to stopping the stalled turn and sending \`continue\`.`,
            {
              limit: AGY_STALE_HANDOFF_MAX_PER_WINDOW,
              minutes: AGY_STALE_HANDOFF_WINDOW_MS / 60_000,
            },
          )
        : attachDaemonUserNotice(
            DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_RECOVERED,
            `⚠️ Antigravity watchdog stopped a stalled turn after ${minutes} minute(s) without output and resumed automatically.`,
            { minutes },
          );
      timelineEmitter.emit(
        s.name,
        'assistant.text',
        {
          ...noticePayload,
          streaming: false,
          automation: true,
          memoryExcluded: true,
        },
        { source: 'daemon', confidence: 'high' },
      );
    }

    try {
      const hasPreservedPending = replayedEntries.length > 0
        || (fallbackRuntime.pendingCount ?? 0) > 0;
      if (replayedEntries.length > 0 || (handoffEligibility.allowed && hasPreservedPending)) {
        await fallbackRuntime.cancel({ origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG });
        if (!isOwnerAndStopCurrent() || getTransportRuntime(s.name) !== runtime) {
          return false;
        }
        attemptState.completed = true;
        return true;
      }

      const hadActiveDispatch = diagnostic.activeDispatchCount > 0 || diagnostic.sending;
      if (!hadActiveDispatch) {
        await fallbackRuntime.cancel({ origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG });
        if (!isOwnerAndStopCurrent() || getTransportRuntime(s.name) !== runtime) {
          return false;
        }
      }

      const commandId = `auto-agy-stale-continue:${generationKey}`;
      timelineEmitter.emit(
        s.name,
        'user.message',
        {
          text: 'continue',
          clientMessageId: commandId,
          allowDuplicate: true,
          [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
        },
        { source: 'daemon', confidence: 'high', eventId: `transport-user:${commandId}` },
      );
      const sendResult = fallbackRuntime.send('continue', commandId, undefined, undefined, {
        queuePlacement: 'front',
        timelineCommitted: true,
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      });
      if (sendResult !== 'sent' && sendResult !== 'queued') {
        logger.warn(
          { sessionName: s.name, generationKey, attempt: attemptState.attempts, sendResult },
          'agy watchdog recovery send was not accepted; keeping generation eligible for retry',
        );
        return false;
      }
      if (sendResult === 'queued' && hadActiveDispatch) {
        await fallbackRuntime.cancel({ origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG });
        if (!isOwnerAndStopCurrent() || getTransportRuntime(s.name) !== runtime) {
          return false;
        }
      }
      attemptState.completed = true;
      return true;
    } catch (err) {
      logger.warn(
        { err, sessionName: s.name, generationKey, attempt: attemptState.attempts },
        'agy watchdog recovery failed; keeping generation eligible for retry',
      );
      return false;
    }
  } finally {
    agyWatchdogInFlight.delete(s.name);
  }
}

export async function recoverMemoryCompressionStalledSession(
  sessionName: string,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!IMCODES_AUTOMATIC_COMPACTION_ENABLED) return false;
  const run = getStaleSessionCompressionRun(
    sessionName,
    nowMs,
    MEMORY_COMPRESSION_AUTO_CONTINUE_AFTER_MS,
  );
  if (!run) return false;
  if (memoryCompressionAutoContinuedRunIds.has(run.runId)) return false;

  const runtime = getTransportRuntime(sessionName);
  if (!runtime) return false;
  const diagnostic = runtime.getDiagnosticSnapshot(nowMs);
  if (diagnostic.activeToolCount > 0 || runtime.hasPendingAskQuestion?.()) return false;
  if (diagnostic.lastActivityAgeMs < CODEX_STALE_ACTIVE_TURN_AUTO_CONTINUE_AFTER_MS) return false;
  if (!isTransportDiagnosticActive(diagnostic)) {
    resolveSessionCompressionWatchRuns(sessionName);
    return false;
  }

  memoryCompressionAutoContinuedRunIds.add(run.runId);
  const commandId = `auto-memory-compression-continue:${run.runId}`;
  logger.warn(
    {
      sessionName,
      runId: run.runId,
      trigger: run.trigger,
      eventCount: run.eventCount,
      ageMs: Math.max(0, nowMs - run.startedAt),
      diagnostic,
    },
    'memory compression watchdog stopping stale active turn and sending continue',
  );
  timelineEmitter.emit(
    sessionName,
    'assistant.text',
    {
      ...attachDaemonUserNotice(
        DAEMON_USER_NOTICE_CODE.MEMORY_WATCHDOG_RECOVERED,
        '⚠️ Memory compression watchdog stopped a stale turn after 12 minutes and sent `continue`.',
        { minutes: MEMORY_COMPRESSION_AUTO_CONTINUE_AFTER_MS / 60_000 },
      ),
      streaming: false,
      automation: true,
      memoryExcluded: true,
    },
    { source: 'daemon', confidence: 'high' },
  );

  timelineEmitter.emit(
    sessionName,
    'user.message',
    {
      text: 'continue',
      clientMessageId: commandId,
      allowDuplicate: true,
      // The watchdog's own nudge, not the human's input.
      [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
    },
    { source: 'daemon', confidence: 'high', eventId: `transport-user:${commandId}` },
  );
  const sendResult = runtime.send('continue', commandId, undefined, undefined, {
    queuePlacement: 'front',
    timelineCommitted: true,
    messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
  });
  if (sendResult === 'queued') await runtime.cancel();
  resolveSessionCompressionWatchRuns(sessionName);
  return true;
}

function startCodexQuotaPoller(serverLink: ServerLink | null): void {
  if (!serverLink) return;
  codexQuotaTimer = setInterval(() => {
    void refreshCodexQuotaMetadata(serverLink).catch((err) => {
      logger.warn({ err }, 'Codex quota refresh failed');
    });
    // claude-code-sdk sub-sessions are excluded from session_list (which carries
    // the Option-B 5h+weekly override for main sessions), so push a periodic
    // subsession.sync to keep their 7d quota line fresh — mirrors the codex subs.
    void refreshClaudeSdkSubQuotaMetadata(serverLink).catch((err) => {
      logger.warn({ err }, 'Claude SDK sub-session quota refresh failed');
    });
    // agy-sdk sessions probe `agy --print /usage` (dynamic cadence: 10m interactive, 15m default, 30m inactive).
    void refreshAgyQuotaMetadataForSessions(serverLink).catch((err) => {
      logger.warn({ err }, 'Antigravity quota refresh failed');
    });
    // grok-sdk sessions probe Grok CLI billing endpoint.
    void refreshGrokQuotaMetadataForSessions(serverLink).catch((err) => {
      logger.warn({ err }, 'Grok quota refresh failed');
    });
    // muse-code-sdk sessions probe Muse MSP subscription usage.
    void refreshMuseQuotaMetadataForSessions(serverLink).catch((err) => {
      logger.warn({ err }, 'Muse quota refresh failed');
    });
  }, CODEX_QUOTA_REFRESH_MS);
}

export async function runContextReplicationPollTick(
  credentials: { workerUrl: string; serverId: string; token: string },
): Promise<void> {
  if (!isMemoryDaemonEnabled()) return;
  try {
    await replicatePendingProcessedContext(credentials);
  } catch (err) {
    if (isMemoryDisabledError(err)) {
      logger.debug({ err }, 'Processed-context replication skipped: daemon memory disabled');
      return;
    }
    logger.warn({ err }, 'Processed-context replication failed');
  }
}

function startContextReplicationPoller(workerUrl: string | undefined, serverId: string, token: string): void {
  if (!workerUrl || !serverId || !token) return;
  contextReplicationTimer = setInterval(() => {
    void runContextReplicationPollTick({ workerUrl, serverId, token });
  }, CONTEXT_REPLICATION_POLL_MS);
}

function startUsageSyncWorker(workerUrl: string | undefined, serverId: string, token: string): void {
  if (!workerUrl || !serverId || !token) return;
  usageSyncWorker?.stop();
  usageSyncWorker = createUsageSyncWorker({
    workerUrl,
    serverId,
    token,
    credentialsProvider: async () => {
      const credentials = await loadCredentials();
      if (!credentials?.workerUrl || !credentials.serverId || !credentials.token) return null;
      return {
        workerUrl: credentials.workerUrl,
        serverId: credentials.serverId,
        token: credentials.token,
      };
    },
  });
  usageSyncWorker.start();
}

export async function runContextMaterializationPollTick(
  liveContextIngestion: Pick<LiveContextIngestion, 'flushAllRetryBuffers' | 'flushDueTargets'>,
): Promise<void> {
  if (!isMemoryDaemonEnabled()) return;
  try {
    await liveContextIngestion.flushAllRetryBuffers();
    await liveContextIngestion.flushDueTargets();
  } catch (err) {
    if (isMemoryDisabledError(err)) {
      logger.debug({ err }, 'Context materialization poll skipped: daemon memory disabled');
      return;
    }
    logger.warn({ err }, 'Context materialization poll failed');
  }
}

export function startContextMaterializationPoller(
  liveContextIngestion: Pick<LiveContextIngestion, 'flushAllRetryBuffers' | 'flushDueTargets'>,
): () => void {
  if (contextMaterializationTimer) clearInterval(contextMaterializationTimer);
  contextMaterializationTimer = setInterval(() => {
    void runContextMaterializationPollTick(liveContextIngestion);
  }, CONTEXT_MATERIALIZATION_POLL_MS);
  return () => {
    if (contextMaterializationTimer) {
      clearInterval(contextMaterializationTimer);
      contextMaterializationTimer = null;
    }
  };
}

export function startRecentSummaryPrunePoller(): () => void {
  if (recentSummaryPruneTimer) clearInterval(recentSummaryPruneTimer);
  recentSummaryPruneTimer = setInterval(() => {
    if (!isMemoryDaemonEnabled()) return;
    void pruneStaleLocalRecentSummaries().catch((err) => {
      logger.warn({ err }, 'Daily recent_summary local prune failed');
    });
  }, RECENT_SUMMARY_LOCAL_PRUNE_INTERVAL_MS);
  recentSummaryPruneTimer.unref?.();
  return () => {
    if (recentSummaryPruneTimer) {
      clearInterval(recentSummaryPruneTimer);
      recentSummaryPruneTimer = null;
    }
  };
}

/**
 * Periodically force a V8 major GC.
 *
 * Why: production daemon on a self-hosted server (211) was OOM-crashing
 * every 1–9 hours despite holding only ~218 MB of *live* objects. Manual
 * SIGUSR2 (which forces a heap-snapshot pre-GC) shrunk RSS from 2755 MB
 * → 1976 MB in one shot — i.e. ~780 MB of *unreachable* garbage was
 * sitting in V8's old generation waiting for major GC. With V8's default
 * heap limit of 4 GB, major GC only triggers when heap pressure forces
 * it, by which point the daemon is already at the edge of OOM. If a
 * legitimate spike in live data (e.g. a large transformers tokenizer
 * batch) lands during that window, V8 aborts the process with
 * "Reached heap limit Allocation failed".
 *
 * The bigger heap limit (`--max-old-space-size=12288` env override on
 * 211) keeps the daemon alive but doesn't fix the underlying behavior
 * — major GC still runs lazily, RSS climbs to many GB before
 * collection, and each major GC pause is multi-second on a fat heap
 * (looks like "the daemon went offline" to the operator). Forcing a
 * GC every few minutes keeps RSS bounded near actual live size and
 * keeps GC pauses short.
 *
 * Requires `--expose-gc`. Without it, `globalThis.gc` is undefined and
 * the poller is a silent no-op (so this is safe to ship without
 * mandating the flag — the worst case is we don't get the speedup).
 */
/**
 * Watch the V8 heap against its limit and restart in a controlled way before it is exhausted (see memory-guard.ts).
 * The hard-exit timer is the last resort when the ordered shutdown itself hangs on a nearly full heap.
 */
function startDaemonMemoryGuard(): void {
  registerMemoryProbe('timeline', () => timelineEmitter.memoryStats());
  registerMemoryProbe('process', () => {
    const resources: Record<string, number> = {};
    for (const type of process.getActiveResourcesInfo()) resources[type] = (resources[type] ?? 0) + 1;
    return { ...resources, sessions: listSessions().length };
  });
  startMemoryGuard({
    stateDir: imcodesStateDir(),
    log: logger,
    shutdown: async (exitCode) => {
      setTimeout(() => process.exit(DAEMON_MEMORY_GUARD_EXIT_CODE), DAEMON_MEMORY_GUARD_HARD_EXIT_MS).unref?.();
      await shutdown(exitCode);
    },
  });
}

function startGcPoller(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc !== 'function') {
    logger.info('GC poller: --expose-gc not enabled, skipping (set NODE_OPTIONS to "--expose-gc --max-old-space-size=N" to enable)');
    return;
  }
  if (!Number.isFinite(GC_POLL_MS) || GC_POLL_MS < 30_000) {
    logger.info({ requested: process.env.IMCODES_GC_POLL_MS }, 'GC poller: interval clamped or invalid, defaulting to 5 min');
  }
  const intervalMs = Number.isFinite(GC_POLL_MS) && GC_POLL_MS >= 30_000 ? GC_POLL_MS : 300_000;
  gcTimer = setInterval(() => {
    const t0 = Date.now();
    const before = process.memoryUsage().rss;
    try {
      gc();
    } catch (err) {
      logger.warn({ err }, 'GC poller: gc() threw');
      return;
    }
    const after = process.memoryUsage().rss;
    const elapsed = Date.now() - t0;
    // Only log meaningful GCs (freed > 50 MB or took > 200 ms) to avoid
    // chatty logs on quiet daemons.
    if (before - after > 50 * 1024 * 1024 || elapsed > 200) {
      logger.info(
        { rssBeforeMB: (before / 1024 / 1024) | 0, rssAfterMB: (after / 1024 / 1024) | 0, elapsedMs: elapsed },
        'GC poller: forced major GC',
      );
    }
  }, intervalMs);
  logger.info({ intervalMs }, 'GC poller: started');
}

/**
 * Event-loop delay sampler. Emits a warn log every minute if the p99
 * loop lag exceeds 50 ms in the last sampling window — a direct
 * proxy for "is anything blocking the daemon main thread?". The
 * histogram is `unref`'d so it never holds the process alive.
 *
 * After the async timeline refactor (PR-A), this metric should sit
 * near zero except during cron / GC bursts. A persistently high p99
 * signals that another sync I/O path slipped in.
 */
function startEventLoopDelayMonitor(): void {
  let monitor: ReturnType<typeof monitorEventLoopDelay>;
  try {
    monitor = monitorEventLoopDelay({ resolution: 20 });
    monitor.enable();
  } catch (err) {
    logger.debug({ err }, 'event-loop-delay: monitor unavailable (perf_hooks missing)');
    return;
  }
  eventLoopDelayTimer = setInterval(() => {
    const p99ms = monitor.percentile(99) / 1e6;
    const meanMs = monitor.mean / 1e6;
    if (p99ms > 50) {
      logger.warn({
        p99ms: Number(p99ms.toFixed(1)),
        meanMs: Number(meanMs.toFixed(1)),
        pendingSessions: timelineStore.getPendingSessionCount(),
      }, 'event-loop-delay: high p99 (>50ms) — main thread blocked recently');
    }
    monitor.reset();
  }, 60_000);
  if (typeof eventLoopDelayTimer.unref === 'function') {
    eventLoopDelayTimer.unref();
  }
  logger.info({ intervalMs: 60_000, warnThresholdMs: 50 }, 'event-loop-delay: monitor started');
}

function setupSignalHandlers(): void {
  const handler = () => shutdown(0);
  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
  // NOTE: uncaughtException / unhandledRejection are handled in src/index.ts
  // with a "daemon stays alive" policy.  We must NOT register a shutdown
  // handler here — that would override the keep-alive behavior and let any
  // stray error take the daemon down.
}

export function getDaemonContext(): DaemonContext {
  if (!ctx) throw new Error('Daemon not started');
  return ctx;
}
