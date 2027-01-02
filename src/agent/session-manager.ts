import { isIncognitoSession, supportsSessionIncognito, SESSION_INCOGNITO_UNSUPPORTED, type SessionIncognitoConfig } from '../../shared/session-incognito-types.js';
import { notifySessionTeardown, setSessionIncognito, withSessionPrivacy } from '../../shared/session-incognito-context.js';
import { reclaimOrphanedAgyIncognitoHomes } from './agy-incognito-isolation.js';
import { AGY_DEFAULT_MODEL_ID, AGY_NATIVE_SESSION_STATE, AGY_SDK_PROVIDER_ID, isUnrecoverableAgySession, sanitizeAgyStartupModel } from '../../shared/agy-agent.js';
import { agyNativeStartNotAttemptedError, persistAgyNativeSessionStart } from './agy-session-persistence.js';
import { queuedUserMessageAttribution } from './transport-queued-user-message.js';
import { paceByEventLoopHealth } from '../util/event-loop-backpressure.js';
import { RESTORE_PACING_MIN_GAP_MS, RESTORE_PACING_TOTAL_WAIT_BUDGET_MS } from '../../shared/event-loop-backpressure.js';
import { newSession, killSession, sessionExists, isPaneAlive, respawnPane, listSessions as tmuxListSessions, sendKeys, sendKey, capturePane, showBuffer, getPaneId, getPaneCwd, getPaneStartCommand, cleanupOrphanFifos, BACKEND } from './tmux.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { ClaudeCodeDriver } from './drivers/claude-code.js';
import { CodexDriver } from './drivers/codex.js';
import { OpenCodeDriver } from './drivers/opencode.js';
import { ShellDriver } from './drivers/shell.js';
import type { AgentDriver } from './drivers/base.js';
import type { AgentType } from './detect.js';
import type { DshLlmConfig } from '../../shared/deepseek-harness.js';
import {
  buildHermesRuntimeFactsPrompt,
  HERMES_AGENT_PROVIDER_ID,
  normalizeHermesPresetBaseUrl,
  type HermesPresetConfig,
  type HermesPresetRouteSnapshot,
} from '../../shared/hermes-agent.js';
import type { PiLlmConfig } from '../../shared/pi-agent.js';
import { isTransportAgent } from './detect.js';
import {
  buildTransportResumeLaunchOpts,
  findLegacyProviderResumeId,
  usesDirectoryScopedSessionListing,
  usesProviderResumeId,
} from './transport-resume-opts.js';
import { RUNTIME_TYPES } from './session-runtime.js';
import { TransportSessionRuntime } from './transport-session-runtime.js';
import { canonicalizeTransportCwd, normalizeTransportCwd } from './transport-paths.js';
import { ensureProviderConnected, getProvider } from './provider-registry.js';
import { isProviderRetiring } from './provider-registry-state.js';

function isRegistryProviderCurrent(id: string, provider: TransportProvider): boolean {
  return getProvider(id) === provider && !isProviderRetiring(provider);
}
import {
  claimTransportRestoreNotice,
  clearTransportRestoreBackoff,
  isTransportRestoreBackedOff,
  noteTransportRestoreUnbound,
  transportRestoreFingerprint,
  type TransportRestoreUnboundReason,
} from './transport-restore-backoff.js';
import {
  PROVIDER_ERROR_CODES,
  type ProviderCancelOrigin,
  type RemoteSessionInfo,
  type SessionInfoUpdate,
  type TransportProvider,
} from './transport-provider.js';
import { setupCCStopHook } from './signal.js';
import { setupCodexNotify, setupOpenCodePlugin } from './notify-setup.js';
import {
  PEER_AUDIT_COMPLETED_TURN_PAYLOAD_FIELD,
} from '../../shared/peer-audit.js';
import {
  getSession,
  upsertSession,
  removeSession,
  listSessions as storeSessions,
  mergeProviderLimitSignal,
  updateSessionState,
  type SessionRecord,
  type SessionState,
} from '../store/session-store.js';
import { authorizeClosedSessionRemoval } from '../store/session-removal-auth.js';
import { markSessionLaunchIdentity } from '../../shared/session-resource-lifecycle.js';
import { mergeProcessEnv } from '../../shared/hook-session-credential.js';
import { hookCredentialEnv, mintHookCredential, registerPendingHookCredential } from '../daemon/hook-session-credential.js';
import logger from '../util/logger.js';
import { incrementCounter } from '../util/metrics.js';
import { mapWithConcurrency } from '../util/concurrency.js';
import { timelineEmitter } from '../daemon/timeline-emitter.js';
import { timelineStore } from '../daemon/timeline-store.js';
import {
  registerTmuxSessionResource,
  initializeSessionResourceLifecycle,
  releaseSessionChildResources,
  releaseSessionResources,
  resourceOwnerEnv,
} from '../daemon/session-resource-service.js';
import { emitSessionInlineError } from '../daemon/session-error.js';
import { isNonDaemonProcess } from '../daemon/process-role.js';
import { startWatching, startWatchingFile, stopWatching, isWatching, findJsonlPathBySessionId, reserveSessionFile, reassignSessionFile } from '../daemon/jsonl-watcher.js';
import { startWatching as startCodexWatching, startWatchingSpecificFile as startCodexWatchingFile, startWatchingById as startCodexWatchingById, stopWatching as stopCodexWatching, isWatching as isCodexWatching, findRolloutPathByUuid } from '../daemon/codex-watcher.js';
import { startWatching as startOpenCodeWatching, stopWatching as stopOpenCodeWatching, isWatching as isOpenCodeWatching } from '../daemon/opencode-watcher.js';
import { resolveStructuredSessionBootstrap } from './structured-session-bootstrap.js';
import { getQwenRuntimeConfig } from './qwen-runtime-config.js';
import { getQwenDisplayMetadata } from './provider-display.js';
import { getQwenOAuthQuotaUsageLabel } from './provider-quota.js';
import { getClaudeSdkRuntimeConfig, getGrokSdkRuntimeConfig, normalizeClaudeSdkModelForProvider } from './sdk-runtime-config.js';
import { peekClaudeUsageQuotaCached } from './claude-usage-quota.js';
import { peekAgyUsageQuotaCached } from './agy-usage-quota.js';
import { peekGrokUsageQuotaCached, getGrokUsageQuota } from './grok-usage-quota.js';
import { peekMuseUsageQuotaCached, getMuseUsageQuota } from './muse-usage-quota.js';
import { getCodexRuntimeConfig } from './codex-runtime-config.js';
import { mergeCodexDisplayMetadata } from './codex-display.js';
import type { TransportEffortLevel } from '../../shared/effort-levels.js';
import {
  getSessionRuntimeType,
  isClaudeCodeFamily,
  isClaudeCodeSdkAgentType,
  isCodexFamily,
  isSessionAgentType,
  isSubSessionRecord,
  OPENCODE_SDK_AGENT_TYPE,
  unsupportedAgentTypeError,
} from '../../shared/agent-types.js';
import {
  CUSTOM_PROVIDER_SDK_AGENT_TYPES,
  normalizeCcPresetName,
  type KimiLlmConfig,
  type OpencodePresetConfig,
} from '../../shared/cc-presets.js';
import {
  bindProcessSessionCodexProxy,
  buildProcessPresetLaunchOptions,
  resolveProcessPresetLaunchState,
  restoreSurvivingCodexProxyRouteIfNeeded,
  type ResolvedProcessPresetLaunchState,
} from '../daemon/codex-process-preset.js';
import {
  beginSessionCodexProxyLaunch,
  buildSessionProxyOwnerToken,
  capturePersistedCodexProxySnapshot,
  isSessionCodexProxyLaunchActive,
  reconcilePersistedCodexProxyRoutes,
  supportsSurvivingProcessProxy,
  unregisterSessionCodexProxyRoute,
  type CodexResponsesProxyUpstream,
} from '../daemon/codex-responses-proxy.js';
import { detectLocalAuthContext, hasLocalAuthCandidate, isExplicitlyUnsupportedLocalAuthProvider, localAuthContextEnv, type LocalAuthContext } from './local-auth-context.js';
import { providerQuotaMetaEquals, pruneExpiredProviderQuotaMeta } from '../../shared/provider-quota.js';
import { DEFAULT_CODEX_SESSION_MODEL } from '../shared/models/options.js';
import {
  resolveTransportContextBootstrap,
  type TransportContextNamespaceStage,
} from './runtime-context-bootstrap.js';
import { resolveLaunchContextBootstrap } from './launch-context-bootstrap.js';
import { readBoundedTimeoutMs } from './transport-context-budget.js';
import { withTimeoutOutcome } from '../util/timeout-outcome.js';
import { resolveContextWindow } from '../util/model-context.js';
import { USAGE_CONTEXT_WINDOW_SOURCES } from '../../shared/usage-context-window.js';
import { QWEN_AUTH_TYPES } from '../../shared/qwen-auth.js';
import { TIMELINE_SUPPRESS_PUSH_FIELD } from '../../shared/push-notifications.js';
import { IMCODES_SESSION_ENV, IMCODES_SESSION_LABEL_ENV } from '../../shared/imcodes-send.js';
import { attachDaemonUserNotice, createDaemonUserNoticePayload, DAEMON_USER_NOTICE_CODE } from '../../shared/daemon-user-notices.js';
import { SESSION_STATE_DECISION_REASON_SERVER_LINK_RESYNC, buildCodexLifecycleTerminalMetadata, isWorkingSessionState, type ActivityGenerationLike } from '../../shared/session-activity-types.js';
import {
  SDK_SUBAGENT_DETAIL_KIND,
  SDK_SUBAGENT_DIAGNOSTIC,
  SDK_SUBAGENT_PROVIDER_KINDS,
  SDK_SUBAGENT_STATUS,
  buildSdkSubagentSafeDetail,
  parseSdkSubagentDetail,
  type SdkSubagentDetail,
} from '../../shared/sdk-subagent-status.js';

import { getAgentVersion } from './agent-version.js';
import { repoCache } from '../repo/cache.js';
import { closeSingleSession, collectProjectCloseTargets, type CloseFailure, type CloseTreeResult } from './session-close.js';
import { cleanupKnownTestTerminalSessions } from './startup-test-session-cleanup.js';
import {
  clearResend,
  drainResend,
  getResendCount,
  getResendEntries,
  hasPendingAuthorityResendForRoot,
  listFreshResendQueues,
  notifyCollabResendAdmitted,
  recipientFromSessionRecord,
  RESEND_DISPATCH_CONTROL,
} from '../daemon/transport-resend-queue.js';
import { preserveTransportRuntimeQueuesToResend } from '../daemon/transport-resend-preservation.js';
import { deliverTransportResendEntry } from './transport-resend-delivery.js';
import { resolveTransportQueueEntryAdmission } from '../daemon/delegation-reply-task-liveness.js';
import { isNativeAgentFenceRequiredForLaunch } from '../daemon/native-collaboration-guard.js';
import { processLaunchFence } from './native-agent-fence.js';
import { getTransportQueueRevision, observeTransportQueueRevision } from '../daemon/transport-queue-revision.js';
import { getDefaultTimelineDetailStore } from '../daemon/timeline-detail-store.js';
import { getTransportQueueStore } from '../daemon/transport-queue-store.js';
import { buildTransportQueueSnapshotPayload, transportQueueSnapshotToPayload } from '../daemon/transport-queue-projection.js';
import { appendTransportEvent, replayTransportHistory } from '../daemon/transport-history.js';
import { materializeMasterSummary } from '../context/materialization-coordinator.js';
import { serializeContextNamespace } from '../context/context-keys.js';
import { clearSummarySyncHistory, getSummarySyncFingerprints } from '../context/summary-sync-history.js';
import { getAuthenticatedCapabilityOwner } from '../capability/capability-authorization.js';
import { registerMasterCompaction } from '../daemon/master-compaction-registry.js';
import type { DaemonTransportQueuesSnapshot } from '../util/daemon-status.js';
import { imcodesStateDirEnv } from '../util/imcodes-state-dir.js';
import { buildBundledNodeToolchainEnvOverrides } from '../util/bundled-npm.js';
import { synchronizePosixSessionNpmRegistryEnv } from '../../shared/npm-registry.js';
import { cleanupShellHistoryFile, isShellLikeAgentType, shellHistoryEnv } from './shell-history.js';
import { getLiveSessionTerminalBackend, resolvePreferredShellBackend, rustPtyHost } from '../daemon/rust-pty-host.js';
import { extractSessionSupervisionSnapshot } from '../../shared/supervision-config.js';
import { beginCrossVendorHandoffState, isCrossVendorHandoffLaunchCurrent, normalizeCrossVendorHandoffConfig, type CrossVendorHandoffCutoff } from '../../shared/cross-vendor-handoff.js';
import { buildCrossVendorHandoffPack, resolveCrossVendorHandoffPack, shouldCreateCrossVendorHandoff } from '../daemon/cross-vendor-handoff.js';
import { appendHandoffNoteToPack } from '../daemon/agy-watchdog-handoff-hint.js';
import { SESSION_ERROR_WORKING_DIRECTORY_NOT_FOUND } from '../../shared/session-errors.js';
import { isKnownTestSessionLike } from '../../shared/test-session-guard.js';
import * as identityResolver from '../daemon/session-identity-resolver.js';
import type { IdentityAuthorizationSnapshot, IdentitySessionRef } from '../daemon/session-identity-resolver.js';
import { deliverProcessInitialContext } from '../daemon/process-initial-context.js';
import {
  bindSdkTurnOriginsAuthority,
  cleanupSessionSharedMachineAuthorityOnRemoval,
  markTreeSessionActive,
  markTreeSessionIdle,
  registerQueuedTreeTurnProbe,
  resolveDaemonRootSessionName,
} from '../daemon/shared-machine-authority-context.js';
import { SHARED_MACHINE_ACTIVITY_KIND } from '../../shared/shared-machine-authority.js';
import { identityPromptHash } from '../util/identity-prompt-hash.js';
import {
  claimProcessRestartContinuationRecovery,
  clearSessionRestartContinuation,
  consumeRestartContinuation,
  dispatchProcessRestartContinuation,
  dispatchTransportRestartContinuation,
  emitSystemContinueUserMessage,
  hasActiveProcessRestartContinuationRecovery,
  hasPendingRestartContinuation,
  retireRestartContinuation,
  shouldAutoRespawnDeadProcessSubSession,
} from '../daemon/restart-continuation.js';

function maybeDispatchProcessRestartContinuation(
  sessionName: string,
  preRestoreSession?: SessionRecord,
): Promise<{ dispatched: boolean; reason: string; commandId?: string }> {
  return dispatchProcessRestartContinuation({
    sessionName,
    preRestoreSession,
    currentSession: getSession(sessionName),
    sendKeys: (name, keys) => sendKeys(name, keys),
    emitUserMessage: (name, commandId) =>
      emitSystemContinueUserMessage(timelineEmitter.emit.bind(timelineEmitter), name, commandId, 'process'),
  });
}

export function isStoredTransportSession(record: Pick<SessionRecord, 'runtimeType' | 'agentType'>): boolean {
  return record.runtimeType === RUNTIME_TYPES.TRANSPORT
    || isTransportAgent(record.agentType as AgentType);
}

function markLaunchFailure(record: Pick<SessionRecord, 'name' | 'projectDir'>, cause: unknown): Error {
  const raw = cause instanceof Error ? cause.message : String(cause);
  const code = typeof cause === 'object' && cause !== null && 'code' in cause
    ? String((cause as { code?: unknown }).code)
    : '';
  const isWorkingDirectoryFailure = raw.includes(SESSION_ERROR_WORKING_DIRECTORY_NOT_FOUND)
    || code === 'ENOENT'
    || code === 'ENOTDIR'
    || code === '267'
    || /error code:\s*267\b/i.test(raw);
  const message = isWorkingDirectoryFailure
    ? `${SESSION_ERROR_WORKING_DIRECTORY_NOT_FOUND}: ${record.projectDir}`
    : raw;
  updateSessionState(record.name, 'error', message);
  emitSessionEvent('error', record.name, message);
  return isWorkingDirectoryFailure ? new Error(message) : (cause instanceof Error ? cause : new Error(message));
}

function isPersistedWorkingDirectoryError(error: string | undefined): boolean {
  return typeof error === 'string'
    && error.startsWith(`${SESSION_ERROR_WORKING_DIRECTORY_NOT_FOUND}:`);
}

function storedProviderResumeIdOwners(providerId: string, resumeId: string): string[] {
  const normalizedResumeId = resumeId.trim();
  if (!normalizedResumeId) return [];
  return storeSessions()
    .filter((record) => (
      (record.providerId ?? record.agentType) === providerId
      && record.providerResumeId?.trim() === normalizedResumeId
    ))
    .map((record) => record.name);
}

function shouldAutoRelaunchTransportRuntimeAfterError(
  providerError: TransportSessionRuntime['lastProviderError'],
): boolean {
  if (!providerError) return false;
  if (providerError.code === PROVIDER_ERROR_CODES.CONNECTION_LOST) return true;
  // Codex SDK can occasionally keep an internal "running turn" marker even
  // though the daemon has no active work left. Manual daemon restart clears the
  // stale provider state; treat repeated recoverable "already busy" failures as
  // the same relaunchable provider-wedged condition instead of leaving the UI in
  // a bare error state forever.
  return providerError.code === PROVIDER_ERROR_CODES.PROVIDER_ERROR
    && /already busy|session is busy|provider is busy/i.test(providerError.message);
}

function sanitizeCodexSdkStartupModel(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const isClaudeModel = lower.startsWith('opus')
    || lower.startsWith('sonnet')
    || lower.startsWith('haiku')
    || lower.startsWith('claude')
    || lower.includes('/opus')
    || lower.includes('-opus')
    || lower.includes('_opus')
    || lower.includes('/sonnet')
    || lower.includes('-sonnet')
    || lower.includes('_sonnet')
    || lower.includes('/haiku')
    || lower.includes('-haiku')
    || lower.includes('_haiku')
    || lower.includes('claude-')
    || lower.includes('claude_');
  return isClaudeModel ? DEFAULT_CODEX_SESSION_MODEL : trimmed;
}

async function applyCodexPresetConfig(input: {
  ccPreset: string;
  requestedModel?: string;
  env?: Record<string, string>;
  contextWindow?: number;
  systemPrompt?: string;
  settings?: string | Record<string, unknown>;
}): Promise<{
  env?: Record<string, string>;
  model?: string;
  contextWindow?: number;
  systemPrompt?: string;
  availableModels?: string[];
  settings?: string | Record<string, unknown>;
}> {
  const { getCodexPresetTransportConfig } = await import('../daemon/cc-presets.js');
  const presetConfig = await getCodexPresetTransportConfig(input.ccPreset, input.requestedModel);
  const presetResolved = Boolean(
    presetConfig.codexModelProvider
    || presetConfig.env['IMCODES_CC_PRESET']
    || presetConfig.model
    || presetConfig.contextWindow,
  );
  return {
    env: { ...(input.env ?? {}), ...presetConfig.env },
    model: presetConfig.model ?? input.requestedModel,
    contextWindow: presetResolved ? presetConfig.contextWindow : input.contextWindow,
    systemPrompt: presetConfig.systemPrompt ?? input.systemPrompt,
    availableModels: presetConfig.availableModels?.length ? presetConfig.availableModels : undefined,
    settings: presetConfig.codexModelProvider
      ? {
          ...(typeof input.settings === 'object' && input.settings ? input.settings : {}),
          codexModelProvider: presetConfig.codexModelProvider,
        }
      : input.settings,
  };
}

/** Start JSONL watcher for a CC session — uses specific file if ccSessionId known, else directory scan. */
function startCCWatcher(sessionName: string, projectDir: string, ccSessionId?: string): void {
  if (ccSessionId) {
    const jsonlPath = findJsonlPathBySessionId(projectDir, ccSessionId);
    startWatchingFile(sessionName, jsonlPath, ccSessionId).catch((e) =>
      logger.warn({ err: e, session: sessionName }, 'jsonl-watcher startWatchingFile failed'),
    );
  } else {
    startWatching(sessionName, projectDir).catch((e) =>
      logger.warn({ err: e, session: sessionName }, 'jsonl-watcher start failed'),
    );
  }
}

function startStructuredWatcher(
  name: string,
  agentType: AgentType,
  projectDir: string,
  ids?: { ccSessionId?: string; codexSessionId?: string; opencodeSessionId?: string },
): void {
  if (agentType === 'claude-code') {
    if (!name.startsWith('deck_sub_') || ids?.ccSessionId) {
      startCCWatcher(name, projectDir, ids?.ccSessionId);
    }
  } else if (agentType === 'codex') {
    if (ids?.codexSessionId) {
      findRolloutPathByUuid(ids.codexSessionId).then((rolloutPath) => {
        if (rolloutPath) {
          startCodexWatchingFile(name, rolloutPath).catch((e) =>
            logger.warn({ err: e, session: name }, 'codex-watcher startWatchingSpecificFile failed'),
          );
        } else {
          startCodexWatching(name, projectDir).catch((e) =>
            logger.warn({ err: e, session: name }, 'codex-watcher start failed (uuid fallback)'),
          );
        }
      }).catch(() => {
        startCodexWatching(name, projectDir).catch((e) =>
          logger.warn({ err: e, session: name }, 'codex-watcher start failed'),
        );
      });
    } else {
      startCodexWatching(name, projectDir).catch((e) =>
        logger.warn({ err: e, session: name }, 'codex-watcher start failed'),
      );
    }
  } else if (agentType === 'opencode') {
    startOpenCodeWatching(name, projectDir, ids?.opencodeSessionId).catch((e) =>
      logger.warn({ err: e, session: name }, 'opencode-watcher start failed'),
    );
  } else if (isClaudeCodeSdkAgentType(agentType) && ids?.ccSessionId) {
    // claude-code-sdk sessions get their structured events from the provider
    // stream, not from tailing a JSONL file — no jsonl-watcher is started for
    // them. The underlying claude binary still writes a transcript to disk
    // under this ccSessionId, though, so it must be reserved: otherwise a
    // DIFFERENT (possibly stopped/misdirected) session's directory-scan or
    // rotation poll sees an unclaimed file and freely adopts it.
    reserveSessionFile(name, ids.ccSessionId);
  }
}

// Restart loop prevention: max 3 restarts within 5 minutes
export const MAX_RESTARTS = 3;
export const RESTART_WINDOW_MS = 5 * 60 * 1000;

type SessionEventCallback = (event: 'started' | 'stopped' | 'error', session: string, state: string) => void;
let _onSessionEvent: SessionEventCallback | null = null;

export function setSessionEventCallback(cb: SessionEventCallback): void {
  _onSessionEvent = cb;
}

export function shouldMaterializeMasterOnSessionStop(record: Pick<SessionRecord, 'name' | 'role' | 'parentSession' | 'contextNamespace'>): boolean {
  return !record.name.startsWith('deck_sub_')
    && record.role === 'brain'
    && !record.parentSession
    && !!record.contextNamespace;
}

function emitSessionEvent(event: 'started' | 'stopped' | 'error', session: string, state: string): void {
  try { _onSessionEvent?.(event, session, state); } catch { /* ignore */ }
  if (event === 'error') {
    emitSessionInlineError(session, state);
    timelineEmitter.emit(session, 'session.state', { state: event, error: state });
    return;
  }
  timelineEmitter.emit(session, 'session.state', { state: event });
}

/** Called after upsert (record provided) or remove (record=null, name provided). */
export interface SessionPersistOptions {
  awaited?: boolean;
}
type SessionPersistCallback = (record: SessionRecord | null, name: string, opts?: SessionPersistOptions) => Promise<void>;
let _onSessionPersist: SessionPersistCallback | null = null;

export function setSessionPersistCallback(cb: SessionPersistCallback): void {
  _onSessionPersist = cb;
}

function emitSessionPersist(record: SessionRecord | null, name: string): void {
  _onSessionPersist?.(record, name).catch((e) => logger.warn({ err: e, name }, 'session persist callback failed'));
}

export function persistSessionRecord(record: SessionRecord | null, name: string): void {
  emitSessionPersist(record, name);
}

export async function persistSessionRecordAwaited(record: SessionRecord | null, name: string): Promise<void> {
  await _onSessionPersist?.(record, name, { awaited: true });
}

type TransportSessionRestoredCallback = (sessionName: string) => void;
let _onTransportSessionRestored: TransportSessionRestoredCallback | null = null;

/** Wire the authoritative post-upsert transport restore boundary. */
export function setTransportSessionRestoredCallback(cb: TransportSessionRestoredCallback): void {
  _onTransportSessionRestored = cb;
}

type SessionInfoModelSyncCallback = (sessionName: string) => void;
let _onSessionInfoModelSync: SessionInfoModelSyncCallback | null = null;

/** Push live model updates from provider sessionInfo to connected clients. */
export function setSessionInfoModelSyncCallback(cb: SessionInfoModelSyncCallback | null): void {
  _onSessionInfoModelSync = cb;
}

function emitTransportSessionRestored(sessionName: string): void {
  try {
    _onTransportSessionRestored?.(sessionName);
  } catch (error) {
    logger.warn({ err: error, sessionName }, 'transport session restored callback failed');
  }
}

export interface ProjectConfig {
  name: string;
  dir: string;
  brainType: AgentType;
  workerTypes: AgentType[]; // one entry per worker slot
  /** Human-readable label (e.g. original Chinese project name before sanitization). */
  label?: string;
  /** When true, start fresh sessions without resuming last conversation. */
  fresh?: boolean;
  /** Extra env vars merged into session launch (e.g. CC API preset). */
  extraEnv?: Record<string, string>;
  /** CC env preset name — persisted for respawn env injection. */
  ccPreset?: string;
  /** Transport thinking level for supported main sessions. */
  effort?: TransportEffortLevel;
  /** Session-scoped Agent identity available before the first provider turn. */
  identityPrompt?: string;
  /** Optional initial requested model passed from main-session startup. */
  requestedModel?: string;
  /** Optional validated initial transportConfig (e.g. supervised_audit snapshot). */
  transportConfig?: Record<string, unknown>;
}

export function getDriver(type: AgentType): AgentDriver {
  switch (type) {
    case 'claude-code': return new ClaudeCodeDriver();
    case 'codex': return new CodexDriver();
    case 'opencode': return new OpenCodeDriver();
    case 'shell': return new ShellDriver();
    case 'script': return new ShellDriver();
    default:
      throw new Error(`getDriver: no tmux driver for agent '${type as string}'`);
  }
}

export function sessionName(project: string, role: 'brain' | `w${number}`): string {
  return `deck_${project}_${role}`;
}

/** Start all sessions for a project (brain + workers). */
export async function startProject(config: ProjectConfig): Promise<void> {
  const { name, dir, brainType, workerTypes, fresh, extraEnv, ccPreset, label, effort, identityPrompt, requestedModel, transportConfig } = config;

  await launchSession({ name: sessionName(name, 'brain'), projectName: name, role: 'brain', agentType: brainType, projectDir: dir, fresh, extraEnv, ccPreset, requestedModel, label, effort, identityPrompt, ...(transportConfig ? { transportConfig } : {}) });

  for (let i = 0; i < workerTypes.length; i++) {
    const role = `w${i + 1}` as `w${number}`;
    await launchSession({ name: sessionName(name, role), projectName: name, role, agentType: workerTypes[i], projectDir: dir, fresh, label });
  }
}

function buildCloseFailureMessage(record: SessionRecord, failure: CloseFailure): string {
  const prefix = record.name.startsWith('deck_sub_') ? 'Sub-session' : 'Session';
  return `${prefix} close failed during ${failure.stage}: ${failure.message}`;
}

/** Stop all sessions for a project and remove them from the store on confirmed success. */
export async function stopProject(
  projectName: string,
  serverLink?: { send(msg: object): void } | null,
): Promise<CloseTreeResult> {
  const targets = collectProjectCloseTargets(projectName, storeSessions());
  const invalidatedDirs = new Set<string>();
  const result: CloseTreeResult = { ok: true, closed: [], failed: [] };

  for (const record of targets) {
    const closeResult = await closeSingleSession(record, {
      emitStopping: () => {
        timelineEmitter.emit(record.name, 'session.state', { state: 'stopping' });
      },
      stopWatchers: () => {
        stopStructuredWatchers(record.name);
      },
      stopTransportRuntime: async () => {
        await stopTransportRuntimeSession(record.name);
      },
      killProcessRuntime: async () => {
        if (rustPtyHost.hasSession(record.name)) {
          await rustPtyHost.closeSession(record.name, 'project_stopped');
          return;
        }
        await killSession(record.name);
      },
      verifyClosed: async () => {
        if (record.runtimeType === RUNTIME_TYPES.TRANSPORT) {
          if (transportRuntimes.has(record.name)) throw new Error('transport runtime still registered');
          return;
        }
        if (rustPtyHost.hasSession(record.name)) throw new Error('rust pty session still exists after close');
        if (getLiveSessionTerminalBackend(record.name, record) !== 'rust-pty' && await sessionExists(record.name)) {
          throw new Error('session still exists after kill');
        }
      },
      cleanupResources: async () => {
        const result = await releaseSessionResources(record);
        if (result.failed > 0) throw new Error(`session resource cleanup failed for ${result.failed} resource(s)`);
      },
      emitSuccess: async () => {
        if (record.name.startsWith('deck_sub_')) {
          timelineEmitter.emit(record.name, 'session.state', { state: 'stopped' });
          return;
        }
        if (!isIncognitoSession(record) && shouldMaterializeMasterOnSessionStop(record)) {
          const registration = registerMasterCompaction(
            () => materializeMasterSummary(record.name, record.contextNamespace),
            {
              sessionName: record.name,
              ...(record.contextNamespace ? { namespaceKey: serializeContextNamespace(record.contextNamespace) } : {}),
            },
          );
          if (!registration.skipped) {
            registration.promise.catch((err) => {
                logger.warn({ err, session: record.name }, 'master summary materialization failed on session stop');
            });
          }
        }
        emitSessionEvent('stopped', record.name, 'stopped');
      },
      persistSuccess: async () => {
        if (record.name.startsWith('deck_sub_')) {
          const id = record.name.replace(/^deck_sub_/, '');
          if (serverLink && id !== record.name) {
            serverLink.send({ type: 'subsession.closed', id, sessionName: record.name });
          }
        }
        authorizeClosedSessionRemoval(record.name);
        unregisterSessionCodexProxyRoute(record.name, {
          expectedOwnerToken: buildSessionProxyOwnerToken(record),
          requireExactOwnerMatch: true,
        });
        removeSession(record.name);
        cleanupSessionSharedMachineAuthorityOnRemoval(record.name);
        if (record.agentType === 'shell') {
          cleanupShellHistoryFile(record.name);
        }
        clearTransportRestoreBackoff(record.name);
        // Session is gone — free its in-memory timeline ring buffer + dedup maps
        // (otherwise they leak for every session that ever ran), and drop any
        // queued resend work so it can't replay into a same-named session later.
        timelineEmitter.forgetSession(record.name);
        notifySessionTeardown(record.name);
        clearResend(record.name, 'session_removed');
        clearSessionRestartContinuation(record.name);
        if (isIncognitoSession(record)) {
          getTransportQueueStore().discardSessionQueueState(record.name);
          getDefaultTimelineDetailStore().forgetSession(record.name);
        }
        emitSessionPersist(null, record.name);
        if (record.projectDir && !invalidatedDirs.has(record.projectDir)) {
          invalidatedDirs.add(record.projectDir);
          repoCache.invalidate(record.projectDir);
        }
      },
      emitFailure: async (_record, failure) => {
        emitSessionEvent('error', record.name, buildCloseFailureMessage(record, failure));
      },
      persistFailure: async (_record, failure) => {
        const next: SessionRecord = {
          ...record,
          state: 'error',
          error: buildCloseFailureMessage(record, failure),
          updatedAt: Date.now(),
        };
        upsertSession(next);
        emitSessionPersist(next, record.name);
        logger.warn({ session: record.name, stage: failure.stage, message: failure.message }, 'Project shutdown failed');
      },
    });

    result.closed.push(...closeResult.closed);
    result.failed.push(...closeResult.failed);
  }

  result.ok = result.failed.length === 0;
  return result;
}

/** Kill tmux sessions and watchers for a project's main/worker sessions, keeping store records (for restart) and leaving sub-sessions untouched. */
export async function teardownProject(projectName: string): Promise<void> {
  const sessions = storeSessions(projectName).filter((s) => !isSubSessionRecord(s));
  for (const s of sessions) {
    stopWatching(s.name);
    stopCodexWatching(s.name);
    stopOpenCodeWatching(s.name);
    const transportRuntime = transportRuntimes.get(s.name);
    if (transportRuntime) {
      const preservation = preserveTransportRuntimeQueuesToResend(s.name, transportRuntime);
      if (preservation.preservedCount > 0) {
        logger.info(
          { sessionName: s.name, ...preservation },
          'teardownProject preserved transport runtime queues before restart-oriented kill',
        );
      }
      if (transportRuntime.providerSessionId) unregisterProviderRoute(transportRuntime.providerSessionId);
      await transportRuntime.kill().catch(() => {});
      transportRuntimes.delete(s.name);
    } else if (rustPtyHost.hasSession(s.name)) {
      unregisterSessionCodexProxyRoute(s.name, {
        expectedOwnerToken: buildSessionProxyOwnerToken(s),
        requireExactOwnerMatch: true,
      });
      await rustPtyHost.closeSession(s.name, 'project_teardown').catch(() => {});
    } else {
      unregisterSessionCodexProxyRoute(s.name, {
        expectedOwnerToken: buildSessionProxyOwnerToken(s),
        requireExactOwnerMatch: true,
      });
      await killSession(s.name).catch(() => {});
    }
  }
}

/** Clean up orphan FIFOs from previous daemon runs and reconcile session store on startup. */
export async function initOnStartup(): Promise<void> {
  // Each step is isolated: a failure here (e.g. tmux not ready at boot) must
  // never crash the daemon. The daemon stays alive with degraded startup state
  // and retries operations lazily when used. See daemon-NEVER-die policy in
  // src/index.ts.
  try {
    await cleanupOrphanFifos();
  } catch (err) {
    logger.warn({ err }, 'cleanupOrphanFifos failed — daemon continues');
  }
  try {
    await reclaimOrphanedAgyIncognitoHomes();
  } catch (err) {
    logger.warn({ err }, 'reclaimOrphanedAgyIncognitoHomes failed — daemon continues');
  }
  try {
    await cleanupKnownTestTerminalSessions();
  } catch (err) {
    logger.warn({ err }, 'cleanupKnownTestTerminalSessions failed — daemon continues');
  }
  // Test harness sessions can survive a killed daemon even when their terminal
  // backend is already gone. Remove the persisted records too, otherwise the
  // restore pass resurrects them on every boot. Keep this predicate shared with
  // terminal cleanup so Windows-shaped paths (C:\\tmp\\existing-project) and
  // the legacy deck_existing_brain fixture cannot drift apart.
  try {
    const leaked = storeSessions().filter((record) => isKnownTestSessionLike({
      name: record.name,
      projectName: record.projectName,
      projectDir: record.projectDir,
      parentSession: record.parentSession,
      cwd: record.projectDir,
    }));
    for (const record of leaked) {
      // The terminal-list sweep above is best-effort (ConPTY/tmux can be
      // unavailable during boot). Retry the backend kill by persisted name so
      // a leaked process cannot survive merely because enumeration failed.
      if (rustPtyHost.hasSession(record.name)) {
        await rustPtyHost.closeSession(record.name, 'test_cleanup').catch(() => {});
      } else {
        await killSession(record.name).catch(() => {});
      }
      unregisterSessionCodexProxyRoute(record.name);
      removeSession(record.name);
      cleanupSessionSharedMachineAuthorityOnRemoval(record.name);
      if (record.agentType === 'shell') {
        cleanupShellHistoryFile(record.name);
      }
      emitSessionPersist(null, record.name);
    }
    if (leaked.length > 0) {
      logger.info({ count: leaked.length, sessions: leaked.map((record) => record.name) }, 'Removed leaked test sessions from persistent store');
    }
  } catch (err) {
    logger.warn({ err }, 'Persistent test-session cleanup failed — daemon continues');
  }
  try {
    const activeProcessOwners: SessionRecord[] = [];
    for (const record of storeSessions()) {
      if (record.runtimeType === RUNTIME_TYPES.TRANSPORT) continue;
      const alive = getLiveSessionTerminalBackend(record.name, record) === 'rust-pty'
        ? rustPtyHost.isAlive(record.name)
        : await sessionExists(record.name);
      if (alive) activeProcessOwners.push(record);
    }
    const swept = await initializeSessionResourceLifecycle(activeProcessOwners, {
      // initOnStartup runs only after loadStore. Passing this provider is an
      // explicit daemon-only opt-in; controlled-node callers use the shared
      // default sweep without any local-store orphan authority.
      listSessionsForOrphanSweep: () => storeSessions(),
    });
    logger.info({ ...swept }, 'Session resource orphan sweep completed');
  } catch (err) {
    logger.warn({ err }, 'Session resource orphan sweep failed — daemon continues');
  }
  // Execution clones are ephemeral and their parent runs live in daemon memory
  // (not reattachable after a restart). Sweep ALL execution clones on startup so
  // no orphan worker is resurrected by the health poller. Dynamic import avoids a
  // static init-time cycle (execution-clone → subsession-manager → session-manager).
  try {
    const { sweepExecutionClones, destroyExecutionClone } = await import('../daemon/execution-clone.js');
    await sweepExecutionClones(Date.now(), {
      isCloneParentTerminal: () => true, // every clone is orphaned after restart → sweep all
      isRunning: () => false,
      destroy: (target, reason) => destroyExecutionClone({ target, reason, bypassAuth: true }),
    });
  } catch (err) {
    logger.warn({ err }, 'execution-clone startup sweep failed — daemon continues');
  }
  // Embedding warmup is intentionally scheduled by daemon lifecycle after the
  // ServerLink startup grace window. Loading transformers here can occupy the
  // Node main thread long enough for the server auth handshake to time out on
  // session-heavy hosts.
}

/** Extract a UUID from tmux pane start command (supports --session-id and --resume). */
async function extractSessionUuidFromPane(sessionName: string): Promise<string | undefined> {
  try {
    const cmd = await getPaneStartCommand(sessionName);
    const match = cmd.match(/(?:--session-id|--resume)\s+([0-9a-f-]{36})/);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/** Extract ccSessionId from tmux pane start command. */
const extractCcSessionIdFromPane = extractSessionUuidFromPane;
/** Extract OpenCode session ID from tmux pane start command (`opencode -s <id>`). */
async function extractOpenCodeSessionIdFromPane(sessionName: string): Promise<string | undefined> {
  try {
    const cmd = await getPaneStartCommand(sessionName);
    const match = cmd.match(/\bopencode\b[\s\S]*?(?:--session|-s)\s+(?:"([^"]+)"|'([^']+)'|([^\s"'`;|&]+))/);
    return match?.[1] ?? match?.[2] ?? match?.[3];
  } catch {
    return undefined;
  }
}

async function recoverOpenCodeSessionId(record: Pick<SessionRecord, 'name' | 'projectDir' | 'createdAt' | 'opencodeSessionId'>): Promise<string | undefined> {
  if (record.opencodeSessionId) return record.opencodeSessionId;

  const fromPane = await extractOpenCodeSessionIdFromPane(record.name);
  if (fromPane) return fromPane;
  if (!record.projectDir) return undefined;

  try {
    const { discoverLatestOpenCodeSessionId } = await import('../daemon/opencode-history.js');
    return await discoverLatestOpenCodeSessionId(record.projectDir, {
      exactDirectory: record.projectDir,
      updatedAfter: record.createdAt ? Math.max(0, record.createdAt - 60_000) : undefined,
      maxCount: 50,
    });
  } catch (err) {
    logger.debug({ err, session: record.name, projectDir: record.projectDir }, 'Failed to recover OpenCode session ID');
    return undefined;
  }
}

/** Infer agent type from tmux pane start command. */
async function inferAgentTypeFromPane(sessionName: string): Promise<AgentType> {
  try {
    const cmd = await getPaneStartCommand(sessionName);
    if (/\bclaude\b/.test(cmd)) return 'claude-code';
    if (/\bcodex\b/.test(cmd)) return 'codex';
    if (/\bopencode\b/.test(cmd)) return 'opencode';
  } catch { /* tmux query failed */ }
  return 'claude-code'; // last-resort default
}

// Pattern for valid imcodes session names: deck_{project}_{brain|wN}
const DECK_SESSION_RE = /^deck_(.+)_(brain|w\d+)$/;

function hasStaleRestoreSnapshot(snapshotRecord: SessionRecord): boolean {
  if (isSessionCodexProxyLaunchActive(snapshotRecord.name)) {
    return true;
  }
  const current = getSession(snapshotRecord.name);
  if (!current) return false;
  return buildSessionProxyOwnerToken(current) !== buildSessionProxyOwnerToken(snapshotRecord);
}

/** Reconcile store with actual tmux on daemon start — restart missing sessions and discover orphans. */
export async function restoreFromStore(): Promise<void> {
  const all = storeSessions();
  const persistedProxySnapshot = capturePersistedCodexProxySnapshot();
  const live = await tmuxListSessions();
  const liveSet = new Set(live);
  const activeProxyOwners = new Map<string, string | undefined>();
  for (const s of all) {
    if (s.state === 'stopped' || s.agentType !== 'codex' || isStoredTransportSession(s)) continue;
    const backend = getLiveSessionTerminalBackend(s.name, s);
    if (!supportsSurvivingProcessProxy({ useRustPty: backend === 'rust-pty', backend: BACKEND })) continue;
    if (liveSet.has(s.name)) {
      activeProxyOwners.set(s.name, buildSessionProxyOwnerToken(s));
    }
  }
  reconcilePersistedCodexProxyRoutes(activeProxyOwners, { candidateRoutes: persistedProxySnapshot });

  // Reserve every known Claude session transcript UUID up front, before any
  // watcher starts polling. This covers claude-code-sdk (transport) sessions,
  // which never call startWatching/startWatchingFile themselves but still
  // have a JSONL transcript on disk — without an explicit reservation here,
  // another session's directory-scan/rotation logic (e.g. a stopped
  // sub-session whose watcher gets restarted below) can freely adopt it.
  for (const s of all) {
    if (isClaudeCodeFamily(s.agentType) && s.ccSessionId) {
      reserveSessionFile(s.name, s.ccSessionId);
    }
  }

  // 1. Restart store sessions missing from tmux; start jsonl-watcher for live ones
  logger.debug({ totalSessions: all.length, liveTmux: live.length }, 'restoreFromStore: starting reconciliation');
  for (const s of all) {
    if (!isSessionAgentType(s.agentType)) {
      logger.warn({ session: s.name, agentType: s.agentType }, 'restoreFromStore: skipping unsupported or removed agent type');
      continue;
    }
    if (isStoredTransportSession(s)) {
      healPersistedAgySessionModel(s);
      // Transport sessions are normally handed to restoreTransportSessions,
      // but that path intentionally assumes providers validate cwd later.
      // Mark a missing persisted directory here so an invalid transport cannot
      // remain apparently healthy or be retried on every boot.
      if (s.state !== 'error' && s.projectDir && !existsSync(s.projectDir)) {
        markLaunchFailure(s, new Error(`${SESSION_ERROR_WORKING_DIRECTORY_NOT_FOUND}: ${s.projectDir}`));
      }
      // Handled by restoreTransportSessions() after provider connects
      continue;
    }
    if (hasStaleRestoreSnapshot(s)) {
      logger.debug({ session: s.name }, 'restoreFromStore: skipping session replaced or actively launching during restore');
      continue;
    }
    // Sub-sessions (deck_sub_*): skip restart/respawn (managed by rebuildSubSessions),
    // but still restore watchers if the tmux session is alive.
    if (s.name.startsWith('deck_sub_')) {
      // A sub-session already marked stopped must never get its watcher
      // restarted just because the tmux artifact (e.g. remain-on-exit)
      // still exists — tmux liveness alone is not the source of truth once
      // the session has been explicitly retired.
      if (s.state === 'stopped') {
        logger.debug({ session: s.name }, 'restoreFromStore: sub-session already stopped, skipping watcher restart');
        continue;
      }
      const isLive = live.includes(s.name);
      logger.info({ session: s.name, agentType: s.agentType, isLive, codexSessionId: s.codexSessionId ?? null }, 'Restoring sub-session watcher');
      if (!isLive) {
        if (hasStaleRestoreSnapshot(s)) continue;
        // Mark dead sub-sessions as stopped so the health poller doesn't restart them
        unregisterSessionCodexProxyRoute(s.name, {
          expectedOwnerToken: buildSessionProxyOwnerToken(s),
          requireExactOwnerMatch: true,
        });
        upsertSession({ ...s, state: 'stopped', updatedAt: Date.now() });
        continue;
      }
      if (!(await isPaneAlive(s.name))) {
        if (hasStaleRestoreSnapshot(s)) continue;
        unregisterSessionCodexProxyRoute(s.name, {
          expectedOwnerToken: buildSessionProxyOwnerToken(s),
          requireExactOwnerMatch: true,
        });
        if (shouldAutoRespawnDeadProcessSubSession(s)) {
          logger.info({ session: s.name, agentType: s.agentType }, 'Sub-session pane dead on restore with pending continuation, respawning');
          try {
            if (!hasStaleRestoreSnapshot(s)) {
              await respawnSession(s);
            }
          } catch (err) {
            logger.warn({ err, session: s.name }, 'Failed to respawn dead-pane sub-session on restore');
          }
        }
        continue;
      }
      if (hasStaleRestoreSnapshot(s)) continue;
      if (!hasActiveProcessRestartContinuationRecovery(s.name)) {
        consumeRestartContinuation(s.name);
      }
      if (s.agentType === 'claude-code' && s.ccSessionId && s.projectDir && !isWatching(s.name)) {
        startCCWatcher(s.name, s.projectDir, s.ccSessionId);
      } else if (s.agentType === 'codex') {
        await restoreSurvivingCodexProxyRouteIfNeeded(s);
        if (s.codexSessionId && !isCodexWatching(s.name)) {
          findRolloutPathByUuid(s.codexSessionId).then((rolloutPath) => {
            logger.info({ session: s.name, rolloutPath }, 'Sub-session codex watcher: rollout lookup result');
            if (rolloutPath) {
              startCodexWatchingFile(s.name, rolloutPath).catch((e) =>
                logger.warn({ err: e, session: s.name }, 'Sub-session codex watcher startFile failed'));
            } else {
              startCodexWatchingById(s.name, s.codexSessionId!).catch((e) =>
                logger.warn({ err: e, session: s.name }, 'Sub-session codex watcher startById failed'));
            }
          }).catch((e) => logger.warn({ err: e, session: s.name }, 'Sub-session codex watcher findRollout failed'));
        }
      } else if (s.agentType === 'opencode' && !s.opencodeSessionId) {
        const opencodeId = await recoverOpenCodeSessionId(s);
        if (opencodeId) {
          const next = { ...s, opencodeSessionId: opencodeId };
          upsertSession(next);
          emitSessionPersist(next, s.name);
          logger.info({ session: s.name, opencodeSessionId: opencodeId }, 'Backfilled missing opencodeSessionId');
          if (next.projectDir && !isOpenCodeWatching(s.name)) {
            startOpenCodeWatching(s.name, next.projectDir, opencodeId).catch((e) =>
              logger.warn({ err: e, session: s.name }, 'opencode-watcher start failed (restore sub-session after backfill)'),
            );
          }
        }
      } else if (s.agentType === 'opencode' && s.projectDir && s.opencodeSessionId && !isOpenCodeWatching(s.name)) {
        startOpenCodeWatching(s.name, s.projectDir, s.opencodeSessionId).catch((e) =>
          logger.warn({ err: e, session: s.name }, 'opencode-watcher start failed (restore sub-session)'),
        );
      }
      continue;
    }

    // Always backfill missing CC session UUID from the tmux pane command, even if
    // a watcher is already active. Otherwise sessions.json can stay permanently
    // dirty for long-lived sessions that started before the fix.
    let hydrated = s;
    if (s.agentType === 'claude-code' && s.projectDir && !s.ccSessionId) {
      const ccId = await extractCcSessionIdFromPane(s.name);
      if (ccId) {
        hydrated = { ...s, ccSessionId: ccId };
        upsertSession(hydrated);
        emitSessionPersist(hydrated, s.name);
        logger.info({ session: s.name, ccSessionId: ccId }, 'Backfilled missing ccSessionId from tmux');
      }
    } else if (s.agentType === 'opencode' && !s.opencodeSessionId) {
      const opencodeId = await recoverOpenCodeSessionId(s);
      if (opencodeId) {
        hydrated = { ...s, opencodeSessionId: opencodeId };
        upsertSession(hydrated);
        emitSessionPersist(hydrated, s.name);
        logger.info({ session: s.name, opencodeSessionId: opencodeId }, 'Backfilled missing opencodeSessionId');
        if (hydrated.projectDir && !isOpenCodeWatching(hydrated.name)) {
          startOpenCodeWatching(hydrated.name, hydrated.projectDir, opencodeId).catch((e) =>
            logger.warn({ err: e, session: hydrated.name }, 'opencode-watcher start failed (restore after backfill)'),
          );
        }
      }
    }

    const storedBackend = s.terminalBackend;
    const isShellLike = isShellLikeAgentType(s.agentType);
    const liveBackend = (storedBackend === 'rust-pty' || rustPtyHost.hasSession(s.name))
      ? 'rust-pty'
      : 'tmux';
    const isLiveSession = liveBackend === 'rust-pty' ? rustPtyHost.isAlive(s.name) : live.includes(s.name);
    const paneAlive = isLiveSession
      ? (liveBackend === 'rust-pty' ? rustPtyHost.isAlive(s.name) : await isPaneAlive(s.name))
      : false;
    if (hasStaleRestoreSnapshot(hydrated)) {
      logger.debug({ session: hydrated.name }, 'restoreFromStore: skipping main session replaced or actively launching after pane check');
      continue;
    }
    if (isLiveSession && liveBackend === 'tmux' && isShellLike && storedBackend === undefined) {
      hydrated = { ...hydrated, terminalBackend: 'tmux' };
      upsertSession(hydrated);
    }
    logger.debug({ session: s.name, agentType: s.agentType, isLive: isLiveSession, paneAlive, ccSessionId: s.ccSessionId ?? null, watching: isWatching(s.name) }, 'restoreFromStore: processing main session');

    // Durable cwd errors are intentionally not auto-retried. They remain
    // visible in the session list until the user fixes the path and retries.
    if (!isLiveSession && s.state === 'error' && isPersistedWorkingDirectoryError(s.error)) {
      logger.warn({ session: hydrated.name, projectDir: hydrated.projectDir }, 'Skipping restore for session with missing working directory');
      continue;
    }
    // Some transport providers accept a missing cwd and only fail later,
    // which would otherwise leave the persisted record looking healthy and
    // retry it on every boot. Detect the path before any provider launch so
    // every backend gets the same durable, user-actionable error state.
    if (!isLiveSession && hydrated.projectDir && !existsSync(hydrated.projectDir)) {
      markLaunchFailure(hydrated, new Error(`${SESSION_ERROR_WORKING_DIRECTORY_NOT_FOUND}: ${hydrated.projectDir}`));
      continue;
    }
    if (!isLiveSession) {
      logger.info({ session: hydrated.name }, 'Missing on restore, restarting');
      try { await restartSession(hydrated); } catch (err) {
        logger.error({ err, session: hydrated.name, backend: BACKEND }, 'Failed to restart session on restore — skipping');
        const message = err instanceof Error ? err.message : String(err);
        updateSessionState(hydrated.name, 'error', message);
        emitSessionEvent('error', hydrated.name, message);
      }
    } else if (isLiveSession && !paneAlive) {
      // Session exists (remain-on-exit) but process is dead — respawn instead of creating a new session
      logger.info({ session: hydrated.name }, 'Pane dead on restore, respawning');
      try { await respawnSession(hydrated); } catch (err) {
        logger.error({ err, session: hydrated.name }, 'Failed to respawn session on restore — skipping');
        const message = err instanceof Error ? err.message : String(err);
        updateSessionState(hydrated.name, 'error', message);
        emitSessionEvent('error', hydrated.name, message);
      }
    } else {
      // Live CLI process survived daemon restart intact — discard any captured marker so it is never nudged.
      if (!hasActiveProcessRestartContinuationRecovery(hydrated.name)) {
        consumeRestartContinuation(hydrated.name);
      }
      if (hydrated.agentType === 'claude-code' && hydrated.projectDir && !isWatching(hydrated.name)) {
      if (hydrated.ccSessionId) {
        startCCWatcher(hydrated.name, hydrated.projectDir, hydrated.ccSessionId);
      } else {
        // Session is alive but we can't recover the ccSessionId — do NOT respawn
        // (that would kill a running CC task). Skip watcher; the session continues
        // working, just without structured event tracking until next restart.
        logger.warn({ session: hydrated.name }, 'Live Claude session has no recoverable ccSessionId; skipping watcher (will not interrupt running task)');
      }
    } else if (hydrated.agentType === 'codex') {
      await restoreSurvivingCodexProxyRouteIfNeeded(hydrated);
      if (hydrated.projectDir && !isCodexWatching(hydrated.name)) {
        if (hydrated.codexSessionId) {
          findRolloutPathByUuid(hydrated.codexSessionId).then((rolloutPath) => {
            if (rolloutPath) {
              startCodexWatchingFile(hydrated.name, rolloutPath).catch((e) =>
                logger.warn({ err: e, session: hydrated.name }, 'codex-watcher startWatchingSpecificFile failed (restore)'),
              );
            } else {
              startCodexWatching(hydrated.name, hydrated.projectDir).catch((e) =>
                logger.warn({ err: e, session: hydrated.name }, 'codex-watcher start failed (restore uuid fallback)'),
              );
            }
          }).catch(() => {
            startCodexWatching(hydrated.name, hydrated.projectDir).catch((e) =>
              logger.warn({ err: e, session: hydrated.name }, 'codex-watcher start failed (restore)'),
            );
          });
        } else {
          startCodexWatching(hydrated.name, hydrated.projectDir).catch((e) =>
            logger.warn({ err: e, session: hydrated.name }, 'codex-watcher start failed (restore)'),
          );
        }
      }
    } else if (hydrated.agentType === 'opencode' && hydrated.projectDir && hydrated.opencodeSessionId && !isOpenCodeWatching(hydrated.name)) {
      startOpenCodeWatching(hydrated.name, hydrated.projectDir, hydrated.opencodeSessionId).catch((e) =>
        logger.warn({ err: e, session: hydrated.name }, 'opencode-watcher start failed (restore)'),
      );
    }
    }
  }

  // 2. Discover tmux sessions unknown to the store (e.g. created before daemon started)
  const knownNames = new Set(all.map((s) => s.name));
  for (const name of live) {
    if (knownNames.has(name) || isSessionCodexProxyLaunchActive(name) || getSession(name)) continue;
    const match = DECK_SESSION_RE.exec(name);
    if (!match) continue; // not a imcodes session

    const projectName = match[1];
    const role = match[2] as 'brain' | `w${number}`;

    // Infer metadata from tmux pane — agent type, UUID, cwd
    const [projectDir, paneId, agentType] = await Promise.all([
      getPaneCwd(name).catch(() => ''),
      getPaneId(name).catch(() => undefined as string | undefined),
      inferAgentTypeFromPane(name),
    ]);

    // Extract session UUID from pane command if it's a CC session
    let ccSessionId: string | undefined;
    let opencodeSessionId: string | undefined;
    if (agentType === 'claude-code') {
      ccSessionId = await extractCcSessionIdFromPane(name);
    } else if (agentType === 'opencode') {
      opencodeSessionId = await extractOpenCodeSessionIdFromPane(name);
    }

    const record: SessionRecord = {
      name,
      projectName,
      role,
      agentType,
      agentVersion: await getAgentVersion(agentType),
      projectDir,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...(paneId ? { paneId } : {}),
      ...(agentType === 'shell' || agentType === 'script' ? { terminalBackend: 'tmux' as const } : {}),
      ...(ccSessionId ? { ccSessionId } : {}),
      ...(opencodeSessionId ? { opencodeSessionId } : {}),
    };

    if (isSessionCodexProxyLaunchActive(name) || getSession(name)) continue;
    upsertSession(record);
    emitSessionPersist(record, name);
    emitSessionEvent('started', name, 'idle');
    if (agentType === 'claude-code' && projectDir) {
      startStructuredWatcher(name, agentType, projectDir, { ccSessionId });
    } else if (agentType === 'opencode' && projectDir) {
      startStructuredWatcher(name, agentType, projectDir, { opencodeSessionId });
    } else if (projectDir) {
      startStructuredWatcher(name, agentType, projectDir);
    }
    logger.info({ session: name, projectDir, agentType }, 'Discovered unregistered tmux session, registered');
  }
}

/**
 * Auto-restart a crashed session.
 * Enforces max 3 restarts within 5 minutes; marks as error if exceeded.
 */
export async function restartSession(record: SessionRecord): Promise<boolean> {
  // Transport sessions are managed by the provider — no tmux restart logic applies.
  if (isStoredTransportSession(record)) {
    logger.info({ session: record.name }, 'Skipping restart for transport session');
    return false;
  }
  if (!isSessionAgentType(record.agentType)) {
    logger.warn({ session: record.name, agentType: record.agentType }, 'Skipping restart for unsupported or removed agent type');
    updateSessionState(record.name, 'stopped');
    return false;
  }
  const now = Date.now();
  const windowStart = now - RESTART_WINDOW_MS;
  const recentRestarts = record.restartTimestamps.filter((t) => t > windowStart);

  if (recentRestarts.length >= MAX_RESTARTS) {
    const message = `Restart loop detected: more than ${MAX_RESTARTS} restarts within 5 minutes`;
    logger.error({ session: record.name }, 'Restart loop detected — marking as error');
    updateSessionState(record.name, 'error', message);
    emitSessionEvent('error', record.name, message);
    return false;
  }

  let effectiveRecord = record;
  if (record.agentType === 'opencode' && !record.opencodeSessionId) {
    const recoveredId = await recoverOpenCodeSessionId(record);
    if (recoveredId) {
      effectiveRecord = { ...record, opencodeSessionId: recoveredId };
    }
  }

  const updated: SessionRecord = {
    ...effectiveRecord,
    restarts: record.restarts + 1,
    restartTimestamps: [...recentRestarts, now],
    state: 'idle',
    updatedAt: now,
  };
  upsertSession(updated);

  if (rustPtyHost.hasSession(effectiveRecord.name)) {
    await rustPtyHost.closeSession(effectiveRecord.name, 'restart').catch(() => {});
  }
  try {
    await launchSession({
      name: effectiveRecord.name,
      projectName: effectiveRecord.projectName,
      role: effectiveRecord.role,
      agentType: effectiveRecord.agentType as AgentType,
      projectDir: effectiveRecord.projectDir,
      skipStore: true,
      ...(effectiveRecord.shellBin ? { shellBin: effectiveRecord.shellBin } : {}),
      ccSessionId: effectiveRecord.ccSessionId,
      codexSessionId: effectiveRecord.codexSessionId,
      opencodeSessionId: effectiveRecord.opencodeSessionId,
      onPostLaunchReady: () => maybeDispatchProcessRestartContinuation(effectiveRecord.name, record),
    });
    } catch (error) {
      throw markLaunchFailure(record, error);
  }

  // A health-check restart can race a dead tmux server while the browser's
  // terminal subscription is still alive. Rebind its pipe immediately after
  // the replacement pane is created so output and input resume in-place.
  try {
    const ch = await import('../daemon/command-handler.js');
    if (typeof ch.rebindActiveTerminalSubscription === 'function') {
      await ch.rebindActiveTerminalSubscription(effectiveRecord.name);
    } else {
      const { terminalStreamer } = await import('../daemon/terminal-streamer.js');
      await terminalStreamer.rebindSession(effectiveRecord.name);
    }
  } catch (error) {
    logger.warn({ session: effectiveRecord.name, error }, 'Terminal stream rebind after restart failed');
  }

  return true;
}

/**
 * Respawn a dead pane in an existing tmux session (remain-on-exit).
 * Avoids creating a new tmux session — just restarts the process inside the existing one.
 */
export async function respawnSession(record: SessionRecord): Promise<boolean> {
  // Transport sessions have no tmux pane to respawn — not applicable.
  if (isStoredTransportSession(record)) {
    logger.info({ session: record.name }, 'Skipping respawn for transport session');
    return false;
  }
  if (!isSessionAgentType(record.agentType)) {
    logger.warn({ session: record.name, agentType: record.agentType }, 'Skipping respawn for unsupported or removed agent type');
    updateSessionState(record.name, 'stopped');
    return false;
  }
  const now = Date.now();
  const windowStart = now - RESTART_WINDOW_MS;
  const recentRestarts = record.restartTimestamps.filter((t) => t > windowStart);

  if (recentRestarts.length >= MAX_RESTARTS) {
    const message = `Restart loop detected: more than ${MAX_RESTARTS} restarts within 5 minutes`;
    logger.error({ session: record.name }, 'Restart loop detected — marking as error');
    updateSessionState(record.name, 'error', message);
    emitSessionEvent('error', record.name, message);
    return false;
  }

  let effectiveRecord = record;
  if (record.agentType === 'opencode' && !record.opencodeSessionId) {
    const recoveredId = await recoverOpenCodeSessionId(record);
    if (recoveredId) {
      effectiveRecord = { ...record, opencodeSessionId: recoveredId };
    }
  }

  const driver = getDriver(effectiveRecord.agentType as AgentType);
  const ccSessionId = effectiveRecord.ccSessionId;
  const projectDir = effectiveRecord.projectDir;
  // Decided from managed authority on the path that launches the process.
  const nativeAgentsFenced = isNativeAgentFenceRequiredForLaunch({
    sessionName: record.name,
    role: record.role,
    parentSession: record.parentSession,
  });
  const launchPresetState = await resolveProcessPresetLaunchState({
    agentType: effectiveRecord.agentType,
    ccPreset: effectiveRecord.ccPreset,
    requestedModel: effectiveRecord.requestedModel,
    ccSessionId,
  });
  const launchOpts = {
    cwd: projectDir,
    ...(effectiveRecord.shellBin ? { shellBin: effectiveRecord.shellBin } : {}),
    ccSessionId,
    codexSessionId: effectiveRecord.codexSessionId,
    opencodeSessionId: effectiveRecord.opencodeSessionId,
    ...buildProcessPresetLaunchOptions(effectiveRecord.agentType, launchPresetState),
    nativeAgentsFenced,
  };
  const cmd = driver.buildResumeCommand(record.name, launchOpts) ?? driver.buildLaunchCommand(record.name, launchOpts);
  const winLaunch = driver.buildWinResumeSpec?.(record.name, launchOpts)
    ?? driver.buildWinLaunchSpec?.(record.name, launchOpts);

  const hookCredential = mintHookCredential();
  const isShellLike = isShellLikeAgentType(effectiveRecord.agentType);
  const liveBackend = isShellLike
    ? getLiveSessionTerminalBackend(record.name, effectiveRecord)
    : 'tmux';
  const useRustPty = liveBackend === 'rust-pty';
  const resourceSessionInstanceId = record.sessionInstanceId?.trim() || randomUUID();
  const resourceRuntimeEpoch = randomUUID();
  const sessionProxyOwnerToken = buildSessionProxyOwnerToken({
    sessionInstanceId: resourceSessionInstanceId,
    runtimeEpoch: resourceRuntimeEpoch,
  });
  const previousProxyOwnerToken = buildSessionProxyOwnerToken(record);
  const mergedEnv: Record<string, string> = buildBundledNodeToolchainEnvOverrides({
    ...launchPresetState.env,
    ...imcodesStateDirEnv(),
    IMCODES_SESSION: record.name,
    ...resourceOwnerEnv({
      sessionName: record.name,
      sessionInstanceId: resourceSessionInstanceId,
      runtimeEpoch: resourceRuntimeEpoch,
    }),
    ...hookCredentialEnv(hookCredential),
    ...shellHistoryEnv(record.name, effectiveRecord.agentType, effectiveRecord.shellBin),
  }, BACKEND === 'conpty' ? { platform: 'win32' } : undefined);

  const releaseProxyLaunch = beginSessionCodexProxyLaunch(record.name, sessionProxyOwnerToken);
  let registeredProxyOwnerToken: string | undefined;
  let respawnCommitted = false;
  try {
    const proxyBinding = await bindProcessSessionCodexProxy({
      sessionName: record.name,
      agentType: effectiveRecord.agentType,
      launchPresetState,
      env: mergedEnv,
      ownerToken: sessionProxyOwnerToken,
      previousOwnerToken: previousProxyOwnerToken,
      useRustPty,
      backend: BACKEND,
      ccPreset: effectiveRecord.ccPreset,
      ccSessionId,
    });
    registeredProxyOwnerToken = proxyBinding.registeredOwnerToken;

    if (useRustPty) {
      try {
        await rustPtyHost.openSession(record.name, {
          shellBin: effectiveRecord.shellBin,
          agentType: effectiveRecord.agentType,
          cwd: projectDir,
          env: {
            ...mergedEnv,
            [IMCODES_SESSION_LABEL_ENV]: record.label?.trim() || record.name,
          },
        });
      } catch (error) {
        throw markLaunchFailure(record, error);
      }
      const updated: SessionRecord = {
        ...effectiveRecord,
        restarts: record.restarts + 1,
        restartTimestamps: [...recentRestarts, now],
        state: 'idle',
        sessionInstanceId: resourceSessionInstanceId,
        runtimeEpoch: resourceRuntimeEpoch,
        hookCredential,
        ...(isShellLike ? { terminalBackend: 'rust-pty' as const } : {}),
        updatedAt: now,
      };
      if (launchPresetState.contextWindow !== undefined) {
        updated.presetContextWindow = launchPresetState.contextWindow;
      } else if ('presetContextWindow' in updated) {
        delete updated.presetContextWindow;
      }
      upsertSession(updated);
      respawnCommitted = true;
      void import('../daemon/command-handler.js')
        .then((ch) => (typeof ch.rebindActiveTerminalSubscription === 'function' ? ch.rebindActiveTerminalSubscription(record.name) : undefined))
        .catch(() => {});
      return true;
    }

    let preparedWinTargets: import('./win-launch.js').ResolvedWinTargetPlan | undefined;
    if (BACKEND === 'conpty' && winLaunch) {
      const { preflightConptyWinLaunch } = await import('./conpty.js');
      preparedWinTargets = preflightConptyWinLaunch(winLaunch, mergedEnv);
    }

    // A process pane respawn: the old CLI process (and anything it hosted) is gone.
    const oldResources = await releaseSessionChildResources(record, { providerThreadContinues: false });
    if (oldResources.failed > 0) {
      throw new Error(`session resource cleanup failed for ${oldResources.failed} resource(s)`);
    }
    const releaseRecovery = !isShellLike
      ? claimProcessRestartContinuationRecovery(record.name, resourceRuntimeEpoch)
      : undefined;
    let recoveryHandedOff = false;
    try {
      try {
        if (BACKEND === 'conpty') {
          await respawnPane(record.name, cmd, {
            env: mergedEnv,
            ...(winLaunch ? { winLaunch } : {}),
            ...(preparedWinTargets ? { preparedWinTargets } : {}),
          });
        } else {
          const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
          const effectiveEnv = synchronizePosixSessionNpmRegistryEnv(mergedEnv);
          const envPrefix = Object.entries(effectiveEnv).map(([k, v]) => `export ${k}=${sq(v)}`).join('; ');
          await respawnPane(record.name, `${envPrefix}; ${cmd}`);
        }
      } catch (error) {
        throw markLaunchFailure(record, error);
      }

      // Immediately rebind active terminal subscription / pipe-pane stream
      void import('../daemon/command-handler.js')
        .then(async (ch) => {
          if (typeof ch.rebindActiveTerminalSubscription === 'function') {
            await ch.rebindActiveTerminalSubscription(record.name);
            return;
          }
          const { terminalStreamer } = await import('../daemon/terminal-streamer.js');
          void terminalStreamer.rebindSession(record.name);
        })
        .catch(() => {});

      const updated: SessionRecord = {
        ...effectiveRecord,
        restarts: record.restarts + 1,
        restartTimestamps: [...recentRestarts, now],
        state: 'idle',
        sessionInstanceId: resourceSessionInstanceId,
        runtimeEpoch: resourceRuntimeEpoch,
        hookCredential,
        // The proof names exactly the instance and epoch this process was launched for.
        nativeAgentLaunchFence: {
          fence: processLaunchFence(effectiveRecord.agentType, { nativeAgentsFenced, resumesExistingConversation: true }),
          sessionInstanceId: resourceSessionInstanceId,
          runtimeEpoch: resourceRuntimeEpoch,
          decidedAt: now,
        },
        updatedAt: now,
      };
      if (launchPresetState.contextWindow !== undefined) {
        updated.presetContextWindow = launchPresetState.contextWindow;
      } else if ('presetContextWindow' in updated) {
        delete updated.presetContextWindow;
      }
      upsertSession(updated);
      const persistedRecord = getSession(record.name);
      if (persistedRecord) await registerTmuxSessionResource(persistedRecord);
      respawnCommitted = true;

      startStructuredWatcher(record.name, effectiveRecord.agentType as AgentType, projectDir, {
        ccSessionId,
        codexSessionId: effectiveRecord.codexSessionId,
        opencodeSessionId: effectiveRecord.opencodeSessionId,
      });

      // postLaunch (auto-dismiss startup prompts) + init message injection
      const injectInit = async () => {
        try {
          if (driver.postLaunch) {
            await driver.postLaunch(
              () => capturePane(record.name),
              (key: string) => sendKey(record.name, key),
            ).catch(() => {});
          }
          if (isShellLike) return;
          const presetInitMsg = launchPresetState.presetInitMessage;
          const respawnRef: IdentitySessionRef = {
            name: record.name,
            projectName: record.projectName,
            contextNamespace: record.contextNamespace,
            sessionInstanceId: resourceSessionInstanceId,
            runtimeEpoch: resourceRuntimeEpoch,
            state: 'idle',
          };
          const respawnResolved = await resolveIdentityWithGuard(respawnRef);
          try {
            await deliverProcessInitialContext({
              sessionName: record.name,
              expectedInstanceId: resourceSessionInstanceId,
              expectedRuntimeEpoch: resourceRuntimeEpoch,
              description: record.description,
              resolvedIdentity: respawnResolved,
              extraPartsAfterIdentity: [presetInitMsg],
            });
          } catch { /* ignore */ }
          try {
            await maybeDispatchProcessRestartContinuation(record.name, record);
          } catch (err) {
            logger.warn({ err, session: record.name }, 'Process respawn restart continuation failed');
          }
        } finally {
          releaseRecovery?.();
        }
      };
      recoveryHandedOff = true;
      void injectInit();
    } catch (error) {
      if (!recoveryHandedOff) releaseRecovery?.();
      throw error;
    }
  } finally {
    if (!respawnCommitted && registeredProxyOwnerToken) {
      unregisterSessionCodexProxyRoute(record.name, {
        expectedOwnerToken: registeredProxyOwnerToken,
        requireExactOwnerMatch: true,
      });
    }
    releaseProxyLaunch();
  }

  logger.info({ session: record.name, agentType: record.agentType, ccPreset: record.ccPreset }, 'Respawned session');
  return true;
}

export interface LaunchOpts extends SessionIncognitoConfig {
  name: string;
  projectName: string;
  role: 'brain' | `w${number}`;
  agentType: AgentType;
  projectDir: string;
  skipStore?: boolean;
  extraEnv?: Record<string, string>;
  /** When true, start fresh without resuming last conversation. */
  fresh?: boolean;
  /** Custom shell/script binary path for `shell` and `script` drivers. */
  shellBin?: string;
  /** CC session UUID for --session-id / --resume. Generated if absent for CC sessions. */
  ccSessionId?: string;
  /** Codex session UUID for `codex resume <UUID>`. */
  codexSessionId?: string;
  /** OpenCode session ID for `opencode -s <ID>`. */
  opencodeSessionId?: string;
  /** Provider-side durable resume identifier for shared local-sdk providers. */
  providerResumeId?: string;
  /** Qwen model ID for `qwen --model <ID>`. */
  qwenModel?: string;
  /** Unified requested transport model for launch/restore. */
  requestedModel?: string | null;
  /** Human-readable label for UI display. */
  label?: string;
  /** Reasoning/thinking effort for supported transport providers. */
  effort?: TransportEffortLevel;
  /** Provider-specific runtime config persisted outside top-level schema. */
  transportConfig?: Record<string, unknown>;
  /** Monotonic transportConfig commit version carried from server writes. */
  transportConfigVersion?: number;
  /** Session description for transport sessions (persona/system prompt injection). */
  description?: string;
  /** Effective synchronized user/project/session identity contract. */
  identityPrompt?: string;
  /** CC env preset name (or explicit null to clear) — resolved to env vars at launch, persisted for respawn. */
  ccPreset?: string | null;
  /** Bind to an existing remote session key instead of creating a new one. */
  bindExistingKey?: string;
  /** Skip the sessions.create RPC — session already exists on provider (auto-sync bind). */
  skipCreate?: boolean;
  /** When true, fail explicitly instead of silently creating a fresh conversation if resume fails. */
  strictResume?: boolean;
  /** Parent session name for sub-sessions (used to group in UI). */
  parentSession?: string;
  /** Mark as user-created (not auto-synced from provider). Protected from sync/health cleanup. */
  userCreated?: boolean;
  /** Internal: launch generation already allocated by `relaunchSessionWithSettings`. */
  handoffLaunchGeneration?: number;
  /** Internal: attach handoff hooks to a newly-launched transport runtime before resend drain. */
  preparePendingHandoff?: (runtime: TransportSessionRuntime) => void;
  /** Internal: keep prior restore backoff on failed launch (used by auto-handoff fallback). */
  preserveRestoreBackoffOnFailure?: boolean;
  /** Internal: pre-initialize guard to abort automatic handoff if queued input/owner disappeared. */
  beforeLaunchCommit?: () => boolean;
  /** Internal: invoked after `postLaunch` and initial context injection finish. */
  onPostLaunchReady?: () => Promise<unknown> | unknown;
  /** Internal: queue-protected pre-connected provider passed by connect-time sync in provider-registry. */
  connectTimeProvider?: TransportProvider;
  /** Internal: source provider whose remote listing authorized this launch; aborts if replaced/disconnected. */
  expectedProvider?: TransportProvider;
  /** Internal: preflight-validated preset snapshot & resolved ConPTY target reused by relaunch without re-reading mutable config post-teardown. */
  preparedProcessLaunch?: PreparedProcessPresetLaunch;
  /** Internal: preflight-validated Codex SDK preset snapshot resolved before teardown and reused on launch. */
  preparedCodexPresetLaunch?: PreparedCodexPresetLaunch;
  /** Internal: tracks queue preservation and drain counts across a watchdog handoff relaunch. */
  preserveQueueTracker?: HandoffQueueTracker;
}

export interface HandoffQueueTracker {
  capturedCount: number;
  drainedCount: number;
  tornDown: boolean;
}

export class RestartBeforeStartTimeoutError extends Error {
  constructor(message = 'restart_timeout_before_start') {
    super(message);
    this.name = 'RestartBeforeStartTimeoutError';
  }
}

function assertBeforeRestartDeadline(deadlineAt?: number): void {
  if (typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
    throw new RestartBeforeStartTimeoutError();
  }
}

export interface PreparedProcessPresetLaunch {
  ccPreset: string | null;
  requestedModel: string | null;
  env: Record<string, string>;
  resolvedModel?: string;
  contextWindow?: number;
  presetInitMessage?: string;
  availableCodexModels?: string[];
  codexContextWindow?: number;
  codexAutoCompactTokenLimit?: number;
  codexCatalogPath?: string;
  codexProxyUpstream?: CodexResponsesProxyUpstream;
  preparedWinTargets?: import('./win-launch.js').ResolvedWinTargetPlan;
}

export interface PreparedCodexPresetLaunch {
  ccPreset: string;
  requestedModel: string | null;
  env: Record<string, string>;
  model?: string;
  contextWindow?: number;
  systemPrompt?: string;
  availableModels?: string[];
  settings?: string | Record<string, unknown>;
}

export { resolveProcessPresetLaunchState, type ResolvedProcessPresetLaunchState };

async function prepareProcessLaunchBeforeTeardown(params: {
  name: string;
  role: string;
  parentSession?: string;
  agentType: AgentType;
  projectDir: string;
  shellBin?: string;
  ccPreset?: string | null;
  requestedModel?: string | null;
  fresh?: boolean;
  ccSessionId?: string;
  codexSessionId?: string;
  opencodeSessionId?: string;
}): Promise<PreparedProcessPresetLaunch | undefined> {
  if (isTransportAgent(params.agentType)) return undefined;
  const launchPresetState = await resolveProcessPresetLaunchState({
    agentType: params.agentType,
    ccPreset: params.ccPreset,
    requestedModel: params.requestedModel,
    syncContextWindow: false,
  });
  let preparedWinTargets: import('./win-launch.js').ResolvedWinTargetPlan | undefined;
  if (BACKEND === 'conpty') {
    const driver = getDriver(params.agentType);
    if (driver.buildWinLaunchSpec) {
      const nativeAgentsFenced = isNativeAgentFenceRequiredForLaunch({
        sessionName: params.name,
        role: params.role,
        parentSession: params.parentSession,
      });
      const launchOpts = {
        cwd: params.projectDir,
        fresh: params.fresh,
        ...(params.shellBin ? { shellBin: params.shellBin } : {}),
        ccSessionId: params.ccSessionId ?? 'preflight-cc-id',
        codexSessionId: params.codexSessionId,
        opencodeSessionId: params.opencodeSessionId,
        ...(params.agentType === 'codex' && launchPresetState.resolvedModel ? { codexModel: launchPresetState.resolvedModel } : {}),
        ...(params.agentType === 'codex' && launchPresetState.codexContextWindow ? {
          codexContextWindow: launchPresetState.codexContextWindow,
          ...(launchPresetState.codexAutoCompactTokenLimit ? { codexAutoCompactTokenLimit: launchPresetState.codexAutoCompactTokenLimit } : {}),
        } : {}),
        ...(params.agentType === 'codex' && launchPresetState.codexCatalogPath ? { codexCatalogPath: launchPresetState.codexCatalogPath } : {}),
        ...(params.agentType === 'claude-code' && launchPresetState.resolvedModel ? { requestedModel: launchPresetState.resolvedModel } : {}),
        nativeAgentsFenced,
      };
      const winLaunch = driver.buildWinLaunchSpec(params.name, launchOpts);
      if (winLaunch) {
        const { preflightConptyWinLaunch } = await import('./conpty.js');
        preparedWinTargets = preflightConptyWinLaunch(winLaunch, buildBundledNodeToolchainEnvOverrides({
          ...launchPresetState.env,
          ...imcodesStateDirEnv(),
          IMCODES_SESSION: params.name,
        }, { platform: 'win32' }));
      }
    }
  }
  return {
    ccPreset: params.ccPreset ?? null,
    requestedModel: params.requestedModel ?? null,
    env: launchPresetState.env,
    resolvedModel: launchPresetState.resolvedModel,
    contextWindow: launchPresetState.contextWindow,
    ...(launchPresetState.presetInitMessage ? { presetInitMessage: launchPresetState.presetInitMessage } : {}),
    ...(launchPresetState.availableCodexModels?.length ? { availableCodexModels: launchPresetState.availableCodexModels } : {}),
    ...(launchPresetState.codexContextWindow !== undefined ? { codexContextWindow: launchPresetState.codexContextWindow } : {}),
    ...(launchPresetState.codexAutoCompactTokenLimit !== undefined ? { codexAutoCompactTokenLimit: launchPresetState.codexAutoCompactTokenLimit } : {}),
    ...(launchPresetState.codexCatalogPath ? { codexCatalogPath: launchPresetState.codexCatalogPath } : {}),
    ...(launchPresetState.codexProxyUpstream ? { codexProxyUpstream: launchPresetState.codexProxyUpstream } : {}),
    ...(preparedWinTargets ? { preparedWinTargets } : {}),
  };
}

async function prepareTransportPresetLaunchBeforeTeardown(params: {
  agentType: AgentType;
  ccPreset?: string | null;
  requestedModel?: string | null;
}): Promise<PreparedCodexPresetLaunch | undefined> {
  if (!isTransportAgent(params.agentType)) return undefined;
  const ccPreset = params.ccPreset?.trim();
  if (params.agentType === 'codex-sdk' && ccPreset) {
    const sanitizedRequestedModel = sanitizeCodexSdkStartupModel(params.requestedModel?.trim() || undefined);
    const applied = await applyCodexPresetConfig({
      ccPreset,
      requestedModel: sanitizedRequestedModel,
    });
    return {
      ccPreset,
      requestedModel: sanitizedRequestedModel ?? null,
      env: applied.env ?? {},
      model: applied.model,
      contextWindow: applied.contextWindow,
      systemPrompt: applied.systemPrompt,
      availableModels: applied.availableModels,
      settings: applied.settings,
    };
  }
  return undefined;
}

export interface SessionRelaunchOverrides {
  agentType?: AgentType;
  fresh?: boolean | null;
  handoff?: boolean;
  projectDir?: string;
  label?: string | null;
  description?: string | null;
  identityPrompt?: string | null;
  requestedModel?: string | null;
  effort?: TransportEffortLevel | null;
  transportConfig?: Record<string, unknown> | null;
  transportConfigVersion?: number;
  ccPreset?: string | null;
}

export function getCompatibleSessionIds(
  record: Pick<SessionRecord, 'ccSessionId' | 'codexSessionId' | 'opencodeSessionId'>,
  agentType: AgentType,
): Pick<LaunchOpts, 'ccSessionId' | 'codexSessionId' | 'opencodeSessionId'> {
  return {
    ...(isClaudeCodeFamily(agentType) && record.ccSessionId ? { ccSessionId: record.ccSessionId } : {}),
    ...(isCodexFamily(agentType) && record.codexSessionId ? { codexSessionId: record.codexSessionId } : {}),
    ...(agentType === 'opencode' && record.opencodeSessionId ? { opencodeSessionId: record.opencodeSessionId } : {}),
  };
}

function stopStructuredWatchers(sessionName: string): void {
  stopWatching(sessionName);
  stopCodexWatching(sessionName);
  stopOpenCodeWatching(sessionName);
}

const cancelledTransportStarts = new WeakSet<Promise<void>>();

export async function stopTransportRuntimeSession(
  sessionName: string,
  options: {
    preserveTransportQueue?: boolean;
    cancelOrigin?: ProviderCancelOrigin;
    preserveLiveQueueAtTeardown?: boolean;
    preserveQueueTracker?: HandoffQueueTracker;
  } = {},
): Promise<void> {
  // Stop must also fence a launch/restore whose provider id has not bound yet.
  for (const pending of [transportLaunchInFlight.get(sessionName), transportSessionRestoreInFlight.get(sessionName)]) {
    if (pending) cancelledTransportStarts.add(pending);
  }
  await detachTransportRuntimeSession(sessionName, options);
}

async function detachTransportRuntimeSession(
  sessionName: string,
  options: {
    preserveTransportQueue?: boolean;
    cancelOrigin?: ProviderCancelOrigin;
    preserveLiveQueueAtTeardown?: boolean;
    preserveQueueTracker?: HandoffQueueTracker;
  } = {},
): Promise<void> {
  clearTransportResendAuthorityRetry(sessionName);
  notifySessionTeardown(sessionName);
  const transportRuntime = transportRuntimes.get(sessionName);
  if (!transportRuntime) return;
  const providerSid = transportRuntime.providerSessionId;
  transportRuntimes.delete(sessionName);
  if (providerSid) unregisterProviderRoute(providerSid);
  let preserveTransportQueue = options.preserveTransportQueue === true;
  if (options.preserveLiveQueueAtTeardown) {
    // Seal and transfer any unacknowledged appends or late-arriving pending messages
    // synchronously after removing the runtime from `transportRuntimes` (zero await gap).
    const replayed = transportRuntime.requeueUnacknowledgedActiveAppendsFront?.() ?? [];
    const preservation = preserveTransportRuntimeQueuesToResend(sessionName, transportRuntime, {
      includeActive: false,
      extraEntries: replayed,
      preserveExistingOnFull: true,
    });
    if (preservation.rejectedCount > 0 || preservation.evictedCount > 0) {
      transportRuntimes.set(sessionName, transportRuntime);
      if (providerSid) registerProviderRoute(providerSid, sessionName);
      throw new Error(
        `Queue preservation incomplete for ${sessionName} (rejected=${preservation.rejectedCount}, evicted=${preservation.evictedCount})`,
      );
    }
    if (options.preserveQueueTracker) {
      options.preserveQueueTracker.capturedCount += preservation.preservedCount;
    }
    preserveTransportQueue = true;
  }
  if (options.preserveQueueTracker) {
    options.preserveQueueTracker.tornDown = true;
  }
  const killOptions = {
    ...(preserveTransportQueue ? { preserveTransportQueue: true } : {}),
    ...(options.cancelOrigin ? { cancelOrigin: options.cancelOrigin } : {}),
  };
  await transportRuntime.kill(killOptions);
}

async function teardownSessionRuntime(
  record: SessionRecord,
  options?: {
    preserveTransportQueue?: boolean;
    cancelOrigin?: ProviderCancelOrigin;
    preserveLiveQueueAtTeardown?: boolean;
    preserveQueueTracker?: HandoffQueueTracker;
    handoffNote?: string;
  },
): Promise<void> {
  stopStructuredWatchers(record.name);
  unregisterSessionCodexProxyRoute(record.name, {
    expectedOwnerToken: buildSessionProxyOwnerToken(record),
    requireExactOwnerMatch: true,
  });
  const transportRuntime = transportRuntimes.get(record.name);
  if (transportRuntime) {
    const stopOptions = options?.preserveTransportQueue || options?.cancelOrigin || options?.preserveLiveQueueAtTeardown || options?.preserveQueueTracker
      ? {
          ...(options.preserveTransportQueue ? { preserveTransportQueue: true } : {}),
          ...(options.cancelOrigin ? { cancelOrigin: options.cancelOrigin } : {}),
          ...(options.preserveLiveQueueAtTeardown ? { preserveLiveQueueAtTeardown: true } : {}),
          ...(options.preserveQueueTracker ? { preserveQueueTracker: options.preserveQueueTracker } : {}),
        }
      : undefined;
    await stopTransportRuntimeSession(record.name, stopOptions);
    return;
  }
  if (options?.preserveQueueTracker) {
    options.preserveQueueTracker.tornDown = true;
  }
  if (rustPtyHost.hasSession(record.name)) {
    await rustPtyHost.closeSession(record.name, 'teardown').catch(() => {});
    return;
  }
  await killSession(record.name).catch(() => {});
}

const crossVendorHandoffLaunchGenerations = new Map<string, number>();
const pendingProcessHandoffInjections = new Map<string, Promise<void>>();
const deferredProcessHandoffSessions = new Map<string, number>();
const pendingHandoffBuilds = new Map<
  string,
  Promise<{ tracked: true; pack?: import('../../shared/cross-vendor-handoff.js').CrossVendorHandoffPack }>
>();

/** Wait for any in-flight background process handoff injection before appending a follow-up turn. */
export async function waitForPendingProcessHandoffInjection(sessionName: string): Promise<void> {
  const pending = pendingProcessHandoffInjections.get(sessionName);
  if (pending) {
    await pending.catch(() => {});
  }
}

/**
 * Run an explicit `/handoff` relaunch with deferred process handoff delivery so
 * process runtimes never submit an extra Enter turn via background `writePrivate`,
 * merging the persisted `crossVendorHandoff.pending` pack into the single
 * continuation or next ordinary user turn instead.
 */
export async function runWithDeferredProcessHandoffDelivery<T>(
  sessionName: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = deferredProcessHandoffSessions.get(sessionName) ?? 0;
  deferredProcessHandoffSessions.set(sessionName, prev + 1);
  try {
    return await fn();
  } finally {
    const cur = deferredProcessHandoffSessions.get(sessionName) ?? 1;
    if (cur <= 1) deferredProcessHandoffSessions.delete(sessionName);
    else deferredProcessHandoffSessions.set(sessionName, cur - 1);
  }
}

/**
 * Wait for any in-flight tracked cross-vendor/handoff pack build triggered by the
 * latest relaunch of `sessionName`. Returns `{ tracked: false }` when no tracked
 * build was recorded for this session.
 */
export async function waitForPendingHandoffBuild(sessionName: string): Promise<{
  tracked: boolean;
  pack?: import('../../shared/cross-vendor-handoff.js').CrossVendorHandoffPack;
}> {
  const entry = pendingHandoffBuilds.get(sessionName);
  if (!entry) return { tracked: false };
  try {
    return await entry;
  } catch {
    return { tracked: true, pack: undefined };
  }
}

/** Mark a deferred process handoff pack as consumed only after PTY delivery succeeds. */
export function markProcessHandoffPackConsumed(
  sessionName: string,
  expectedCutoff: CrossVendorHandoffCutoff,
  targetAgentType: string,
  expectedInstanceId?: string,
): void {
  const current = getSession(sessionName);
  if (!current) return;
  if (expectedInstanceId && current.sessionInstanceId !== expectedInstanceId) return;
  const state = current.crossVendorHandoff ?? {};
  if (
    state.pending
    && state.pending.cutoff.epoch === expectedCutoff.epoch
    && state.pending.cutoff.seq === expectedCutoff.seq
  ) {
    upsertSession({
      ...current,
      crossVendorHandoff: {
        ...state,
        pending: undefined,
        cutoffs: { ...(state.cutoffs ?? {}), [targetAgentType]: expectedCutoff },
      },
      updatedAt: Date.now(),
    });
    incrementCounter('handoff.injected', { runtime: RUNTIME_TYPES.PROCESS });
  }
}

function advanceCrossVendorHandoffLaunchGeneration(sessionName: string): number {
  pendingHandoffBuilds.delete(sessionName);
  const next = (crossVendorHandoffLaunchGenerations.get(sessionName) ?? 0) + 1;
  crossVendorHandoffLaunchGenerations.set(sessionName, next);
  return next;
}

function stripPendingCrossVendorHandoff(
  state: SessionRecord['crossVendorHandoff'],
  fresh: boolean | undefined,
): SessionRecord['crossVendorHandoff'] {
  if (!state) return undefined;
  return fresh && state.pending ? { ...state, pending: undefined } : state;
}

function invalidateFreshCrossVendorHandoff(sessionName: string): void {
  advanceCrossVendorHandoffLaunchGeneration(sessionName);
  const stored = getSession(sessionName);
  if (stored?.crossVendorHandoff?.pending) {
    upsertSession({
      ...stored,
      crossVendorHandoff: { ...stored.crossVendorHandoff, pending: undefined },
      updatedAt: Date.now(),
    });
  }
}

function isPresetCompatibleAgentSwitch(sourceAgentType: string, targetAgentType: string): boolean {
  if (!CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(targetAgentType)) return false;
  if (sourceAgentType === targetAgentType) return true;
  if (isClaudeCodeFamily(sourceAgentType) && isClaudeCodeFamily(targetAgentType)) return true;
  if (isCodexFamily(sourceAgentType) && isCodexFamily(targetAgentType)) return true;
  return false;
}

export async function relaunchSessionWithSettings(
  record: SessionRecord,
  overrides: SessionRelaunchOverrides = {},
  options?: {
    deadlineAt?: number;
    preserveRestoreBackoffOnFailure?: boolean;
    beforeLaunchCommit?: () => boolean;
    preserveTransportQueue?: boolean;
    cancelOrigin?: ProviderCancelOrigin;
    preserveLiveQueueAtTeardown?: boolean;
    preserveQueueTracker?: HandoffQueueTracker;
    handoffNote?: string;
  },
): Promise<void> {
  assertBeforeRestartDeadline(options?.deadlineAt);
  const deferProcessHandoffDelivery = (deferredProcessHandoffSessions.get(record.name) ?? 0) > 0;
  const launchGeneration = advanceCrossVendorHandoffLaunchGeneration(record.name);
  const existedAtStart = Boolean(getSession(record.name));
  const isGenerationCurrent = (): boolean => crossVendorHandoffLaunchGenerations.get(record.name) === launchGeneration;
  const assertSessionOwnership = (): void => {
    if (!isGenerationCurrent()) {
      throw new Error(`Session ${record.name} relaunch superseded by a newer launch`);
    }
    const latest = getSession(record.name);
    if (existedAtStart && !latest) {
      throw new Error(`Session ${record.name} deleted during relaunch`);
    }
    if (latest && record.sessionInstanceId && latest.sessionInstanceId !== record.sessionInstanceId) {
      throw new Error(`Session ${record.name} ownership changed during relaunch`);
    }
  };
  const targetAgentType = (overrides.agentType ?? record.agentType) as AgentType;
  const targetFresh = overrides.fresh === true;
  const isPrivate = isIncognitoSession(record);
  if (isPrivate && !targetFresh) {
    throw new Error('Incognito conversation ended; start a new session instead of resuming history.');
  }
  const targetProjectDir = overrides.projectDir ?? record.projectDir;
  const targetLabel = overrides.label !== undefined ? overrides.label : (record.label ?? null);
  const targetDescription = overrides.description !== undefined ? overrides.description : (record.description ?? null);
  const targetCcPreset = overrides.ccPreset !== undefined
    ? (CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(targetAgentType) ? (overrides.ccPreset?.trim() || null) : null)
    : (isPresetCompatibleAgentSwitch(record.agentType, targetAgentType) ? (record.ccPreset ?? null) : null);
  const presetChanged = targetCcPreset !== (record.ccPreset ?? null);
  // A model id is provider-scoped. An AG switch without an explicit choice
  // must use AG's default, not the previous provider's (possibly invalid) id.
  // Switching CC Preset without an explicit model likewise drops the old
  // preset's model so the new preset's default applies.
  const enteringAgy = targetAgentType === AGY_SDK_PROVIDER_ID && record.agentType !== AGY_SDK_PROVIDER_ID;
  const rawRequestedModel = overrides.requestedModel !== undefined ? overrides.requestedModel
    : (enteringAgy || presetChanged) ? null : (record.requestedModel ?? null);
  const targetRequestedModel = targetAgentType === AGY_SDK_PROVIDER_ID
    ? (sanitizeAgyStartupModel(rawRequestedModel) ?? null)
    : rawRequestedModel;
  const targetEffort = overrides.effort !== undefined ? overrides.effort : (record.effort ?? null);
  const targetTransportConfig = overrides.transportConfig !== undefined ? overrides.transportConfig : undefined;
  const targetTransportConfigVersion = overrides.transportConfigVersion;
  const compatibleIds = targetFresh ? {} : getCompatibleSessionIds(record, targetAgentType);
  const targetRuntimeType = getSessionRuntimeType(targetAgentType);
  const preparedProcessLaunch = await prepareProcessLaunchBeforeTeardown({
    name: record.name,
    role: record.role,
    ...(record.parentSession ? { parentSession: record.parentSession } : {}),
    agentType: targetAgentType,
    projectDir: targetProjectDir,
    ...(record.shellBin ? { shellBin: record.shellBin } : {}),
    ccPreset: targetCcPreset,
    requestedModel: targetRequestedModel,
    fresh: targetFresh,
    ...compatibleIds,
  });
  const preparedCodexPresetLaunch = await prepareTransportPresetLaunchBeforeTeardown({
    agentType: targetAgentType,
    ccPreset: targetCcPreset,
    requestedModel: targetRequestedModel,
  });
  assertSessionOwnership();
  assertBeforeRestartDeadline(options?.deadlineAt);
  const forceHandoff = overrides.handoff === true;
  const handoffConfig = normalizeCrossVendorHandoffConfig(record.crossVendorHandoff?.config);
  const effectiveHandoffConfig = forceHandoff ? { ...handoffConfig, enabled: true } : handoffConfig;
  const isShellLikeSource = isShellLikeAgentType(record.agentType);
  const isShellLikeTarget = isShellLikeAgentType(targetAgentType);
  const wantsHandoff = !isPrivate
    && !isShellLikeSource
    && !isShellLikeTarget
    && shouldCreateCrossVendorHandoff(record, targetAgentType, targetRuntimeType, targetFresh, forceHandoff)
    && effectiveHandoffConfig.enabled;
  if (isShellLikeTarget && record.crossVendorHandoff?.pending) {
    upsertSession({
      ...record,
      crossVendorHandoff: stripPendingCrossVendorHandoff(record.crossVendorHandoff, true),
      updatedAt: Date.now(),
    });
  }
  const [resolvedIdentity, cutoffEvents] = await Promise.all([
    overrides.identityPrompt === null
      ? Promise.resolve({ prompt: undefined, plainPrompt: undefined, snapshot: null })
      : (isShellLikeTarget
          ? Promise.resolve({ prompt: undefined, plainPrompt: undefined, snapshot: null })
          : resolveIdentityWithGuard(
              { ...record, runtime: transportRuntimes.get(record.name) ?? null },
              overrides.identityPrompt,
            )),
    wantsHandoff
      ? timelineStore.readPreferred(record.name, { limit: 1 }).catch((err) => {
          logger.debug({ err, sessionName: record.name }, 'Cross-vendor handoff cutoff timeline read failed; using live fallback');
          return [];
        })
      : Promise.resolve([]),
  ]);
  assertSessionOwnership();
  const targetIdentityPrompt = enforceIdentityAuthorizationBeforeApply(resolvedIdentity, resolvedIdentity.snapshot);
  let handoffPromise: Promise<import('../../shared/cross-vendor-handoff.js').CrossVendorHandoffPack | undefined> | undefined;
  let handoffCutoff: CrossVendorHandoffCutoff | undefined;
  if (wantsHandoff) {
    const last = cutoffEvents.at(-1);
    handoffCutoff = last
      ? { epoch: last.epoch, seq: last.seq, ts: last.ts }
      : { epoch: timelineEmitter.epoch, seq: 0, ts: Date.now() };
    const cutoff = handoffCutoff;
    const providerKey = targetAgentType;
    const priorCutoff = record.crossVendorHandoff?.cutoffs?.[providerKey];
    const persistedState = beginCrossVendorHandoffState(
      record.crossVendorHandoff,
      handoffConfig,
      record.agentType,
      cutoff,
    );
    upsertSession({ ...record, crossVendorHandoff: persistedState, updatedAt: Date.now() });
    const build = buildCrossVendorHandoffPack(record, cutoff, targetAgentType, targetRuntimeType, {
      ...effectiveHandoffConfig,
      // A previous cutoff means this is a switch-back; the pack builder still
      // uses the authoritative timeline and the target runtime receives it once.
      ...(priorCutoff ? { recentTurns: effectiveHandoffConfig.recentTurns } : {}),
    }, priorCutoff);
    const baseHandoffPromise = resolveCrossVendorHandoffPack(build, effectiveHandoffConfig.timeoutMs);
    const handoffNote = options?.handoffNote?.trim();
    handoffPromise = handoffNote
      ? baseHandoffPromise.then((pack) => appendHandoffNoteToPack(pack, handoffNote, {
          sourceAgentType: record.agentType,
          sourceRuntimeType: record.runtimeType ?? 'process',
          cutoff,
        }))
      : baseHandoffPromise;
  }
  const preserveTransportBinding = record.runtimeType === RUNTIME_TYPES.TRANSPORT
    && record.agentType === targetAgentType
    && !presetChanged
    && (!targetFresh || targetAgentType === 'openclaw')
    // Qwen uses providerSessionId as its real resume key, so explicit restart must
    // preserve it (unless fresh conversation requested). Claude/Codex SDKs keep their provider continuity in ccSessionId /
    // codexSessionId; Kimi/Grok use providerResumeId, so these providers use a fresh
    // local route key on relaunch.
    && !isClaudeCodeSdkAgentType(targetAgentType)
    && targetAgentType !== 'codex-sdk'
    && targetAgentType !== 'qoder-sdk'
    && !usesProviderResumeId(targetAgentType)
    && typeof record.providerSessionId === 'string'
    && record.providerSessionId.length > 0;

  assertBeforeRestartDeadline(options?.deadlineAt);
  await teardownSessionRuntime(record, {
    preserveTransportQueue: options?.preserveTransportQueue,
    cancelOrigin: options?.cancelOrigin,
    preserveLiveQueueAtTeardown: options?.preserveLiveQueueAtTeardown,
    preserveQueueTracker: options?.preserveQueueTracker,
  });
  assertSessionOwnership();

  let preparedTransportRuntime: TransportSessionRuntime | undefined;
  let handoffConsumed = false;
  const persistPendingHandoffPack = (
    pack: import('../../shared/cross-vendor-handoff.js').CrossVendorHandoffPack,
    checkCurrent: () => boolean,
  ): void => {
    if (handoffConsumed || !checkCurrent()) return;
    const current = getSession(record.name);
    if (!current) return;
    const state = current.crossVendorHandoff ?? {};
    upsertSession({ ...current, crossVendorHandoff: { ...state, pending: pack }, updatedAt: Date.now() });
  };
  const markHandoffConsumed = (
    pack: import('../../shared/cross-vendor-handoff.js').CrossVendorHandoffPack,
    checkCurrent: () => boolean,
  ): void => {
    if (!checkCurrent()) return;
    handoffConsumed = true;
    const current = getSession(record.name);
    if (!current) return;
    const state = current.crossVendorHandoff ?? {};
    if (state.pending && state.pending.cutoff.epoch === pack.cutoff.epoch
      && state.pending.cutoff.seq === pack.cutoff.seq) {
      upsertSession({ ...current, crossVendorHandoff: { ...state, pending: undefined, cutoffs: { ...(state.cutoffs ?? {}), [targetAgentType]: pack.cutoff } }, updatedAt: Date.now() });
    }
    incrementCounter('handoff.injected', { runtime: targetRuntimeType });
  };
  const wireTransportHandoffOnCommittedRuntime = (
    rt: TransportSessionRuntime,
    checkCurrent: () => boolean,
  ): void => {
    if (!handoffPromise || handoffConsumed || !checkCurrent()) return;
    let resolvedPack: import('../../shared/cross-vendor-handoff.js').CrossVendorHandoffPack | undefined;
    const guardedPromise = handoffPromise.then((pack) => {
      if (!pack || handoffConsumed || !checkCurrent()) return undefined;
      resolvedPack = pack;
      persistPendingHandoffPack(pack, checkCurrent);
      rt.setPendingHandoff(pack);
      return pack;
    });
    const trackedBuild = guardedPromise.then((pack) => ({ tracked: true as const, pack }));
    pendingHandoffBuilds.set(record.name, trackedBuild);
    const fallbackHandoffNote = options?.handoffNote?.trim();
    if (fallbackHandoffNote && typeof rt.setPendingHandoffFallbackNote === 'function') {
      rt.setPendingHandoffFallbackNote(fallbackHandoffNote);
    }
    rt.setPendingHandoffConsumedHandler(() => {
      if (!checkCurrent()) return;
      handoffConsumed = true;
      const current = getSession(record.name);
      const pending = current?.crossVendorHandoff?.pending ?? resolvedPack;
      if (pending) markHandoffConsumed(pending, checkCurrent);
    });
    rt.setPendingHandoffReady(guardedPromise, effectiveHandoffConfig.providerWaitMs);
  };

  try {
    await launchSession({
      name: record.name,
      projectName: record.projectName,
      role: record.role,
      agentType: targetAgentType,
      projectDir: targetProjectDir,
      label: targetLabel ?? undefined,
      description: targetDescription ?? undefined,
      identityPrompt: targetIdentityPrompt ?? undefined,
      requestedModel: targetRequestedModel,
      effort: targetEffort ?? undefined,
      ...(targetTransportConfig !== undefined ? { transportConfig: targetTransportConfig ?? undefined } : {}),
      ...(targetTransportConfigVersion !== undefined ? { transportConfigVersion: targetTransportConfigVersion } : {}),
      ccPreset: targetCcPreset,
      ...(preparedProcessLaunch ? { preparedProcessLaunch } : {}),
      ...(preparedCodexPresetLaunch ? { preparedCodexPresetLaunch } : {}),
      ...(preserveTransportBinding ? {
        bindExistingKey: record.providerSessionId,
        ...(!targetFresh ? { skipCreate: true } : {}),
      } : {}),
      ...(!targetFresh && record.agentType === targetAgentType && usesProviderResumeId(targetAgentType) && record.providerResumeId
        ? { providerResumeId: record.providerResumeId, strictResume: true }
        : {}),
      ...compatibleIds,
      ...(record.shellBin && isShellLikeTarget ? { shellBin: record.shellBin } : {}),
      ...(record.parentSession ? { parentSession: record.parentSession } : {}),
      ...(record.userCreated ? { userCreated: true } : {}),
      ...(targetFresh ? { fresh: true } : {}),
      ...(isPrivate ? { incognito: true } : {}),
      handoffLaunchGeneration: launchGeneration,
      ...(options?.preserveRestoreBackoffOnFailure ? { preserveRestoreBackoffOnFailure: true } : {}),
      ...(options?.beforeLaunchCommit ? { beforeLaunchCommit: options.beforeLaunchCommit } : {}),
      ...(options?.preserveQueueTracker ? { preserveQueueTracker: options.preserveQueueTracker } : {}),
      ...(handoffPromise ? {
        preparePendingHandoff: (rt: TransportSessionRuntime) => {
          preparedTransportRuntime = rt;
          const committedRecord = getSession(record.name);
          const committedEpoch = committedRecord?.runtimeEpoch;
          const committedInstanceId = committedRecord?.sessionInstanceId;
          const isCommittedTargetCurrent = (): boolean => {
            const current = getSession(record.name);
            if (!isCrossVendorHandoffLaunchCurrent({
              expectedGeneration: launchGeneration,
              currentGeneration: crossVendorHandoffLaunchGenerations.get(record.name),
              currentAgentType: current?.agentType,
              targetAgentType,
            })) {
              return false;
            }
            if (committedEpoch && current?.runtimeEpoch !== committedEpoch) return false;
            if (committedInstanceId && current?.sessionInstanceId !== committedInstanceId) return false;
            if (transportRuntimes.get(record.name) !== rt) return false;
            return true;
          };
          wireTransportHandoffOnCommittedRuntime(rt, isCommittedTargetCurrent);
        },
      } : {}),
    });
  } catch (err) {
    if (isGenerationCurrent()) advanceCrossVendorHandoffLaunchGeneration(record.name);
    throw err;
  }
  const launchedTransport = targetRuntimeType === RUNTIME_TYPES.TRANSPORT
    ? transportRuntimes.get(record.name)
    : undefined;
  if (targetRuntimeType !== RUNTIME_TYPES.TRANSPORT) {
    try {
      const ch = await import('../daemon/command-handler.js');
      if (typeof ch.rebindActiveTerminalSubscription === 'function') {
        await ch.rebindActiveTerminalSubscription(record.name);
      }
    } catch {
      // non-fatal during mock tests or early startup
    }
  }
  const launchedRecord = getSession(record.name);
  const launchedRuntimeEpoch = launchedRecord?.runtimeEpoch;
  const launchedSessionInstanceId = launchedRecord?.sessionInstanceId;
  const isCurrentLaunch = (): boolean => {
    const current = getSession(record.name);
    if (!isCrossVendorHandoffLaunchCurrent({
      expectedGeneration: launchGeneration,
      currentGeneration: crossVendorHandoffLaunchGenerations.get(record.name),
      currentAgentType: current?.agentType,
      targetAgentType,
    })) {
      return false;
    }
    if (launchedRuntimeEpoch && (current?.runtimeEpoch !== launchedRuntimeEpoch || current?.sessionInstanceId !== launchedSessionInstanceId)) {
      return false;
    }
    if (launchedTransport && transportRuntimes.get(record.name) !== launchedTransport) {
      return false;
    }
    return true;
  };
  if (forceHandoff && !wantsHandoff && isCurrentLaunch()) {
    pendingHandoffBuilds.set(record.name, Promise.resolve({ tracked: true as const, pack: undefined }));
    return;
  }
  if (handoffPromise && isCurrentLaunch() && !handoffConsumed) {
    if (targetRuntimeType === RUNTIME_TYPES.TRANSPORT) {
      // If launchTransportSession already committed & prepared this runtime before
      // drain, it already wired the post-commit persistence/consumption callbacks.
      if (launchedTransport && launchedTransport !== preparedTransportRuntime) {
        wireTransportHandoffOnCommittedRuntime(launchedTransport, isCurrentLaunch);
      }
      return;
    }
    const guardedProcessPromise = handoffPromise.then((pack) => {
      if (!pack || handoffConsumed || !isCurrentLaunch()) return undefined;
      persistPendingHandoffPack(pack, isCurrentLaunch);
      return pack;
    });
    const trackedProcessBuild = guardedProcessPromise.then((pack) => ({ tracked: true as const, pack }));
    pendingHandoffBuilds.set(record.name, trackedProcessBuild);
    if (!deferProcessHandoffDelivery) {
      const injectionPromise = guardedProcessPromise.then(async (pack) => {
        if (!pack || handoffConsumed || !isCurrentLaunch()) return;
        try {
          const { prepareProcessSessionPrivateWriter, runWithProcessSessionSendLock } = await import('../daemon/command-handler.js');
          let injected = false;
          await runWithProcessSessionSendLock(record.name, async () => {
            const current = getSession(record.name);
            if (handoffConsumed || !isCurrentLaunch() || isShellLikeTarget || isShellLikeAgentType(current?.agentType)) return;
            const writePrivate = await prepareProcessSessionPrivateWriter(record.name);
            writePrivate(pack.text);
            injected = true;
          });
          if (injected) markHandoffConsumed(pack, isCurrentLaunch);
        } catch (err) {
          logger.debug({ err, session: record.name }, 'cross-vendor process handoff injection failed');
          incrementCounter('handoff.injection_failed', { runtime: targetRuntimeType });
        }
      }).finally(() => {
        if (pendingProcessHandoffInjections.get(record.name) === injectionPromise) {
          pendingProcessHandoffInjections.delete(record.name);
        }
      });
      pendingProcessHandoffInjections.set(record.name, injectionPromise);
    }
  }
}

/** In-memory map of active transport session runtimes */
const transportRuntimes = new Map<string, TransportSessionRuntime>();
registerQueuedTreeTurnProbe((rootSessionName) => {
  if (hasPendingAuthorityResendForRoot(rootSessionName, resolveDaemonRootSessionName)) {
    return true;
  }
  for (const [candidateSessionName, rt] of transportRuntimes.entries()) {
    if (resolveDaemonRootSessionName(candidateSessionName) !== rootSessionName) continue;
    if (rt.sending || rt.pendingCount > 0) return true;
  }
  return false;
});
if (hasResolverExport('registerLiveTransportRuntimeLookup') && typeof identityResolver.registerLiveTransportRuntimeLookup === 'function') {
  identityResolver.registerLiveTransportRuntimeLookup(
    (name) => transportRuntimes.get(name),
    (name) => transportRuntimes.get(name)?.getIdentityAuthState(),
  );
}
const TRANSPORT_RESEND_AUTHORITY_RETRY_BASE_MS = 100;
const TRANSPORT_RESEND_AUTHORITY_RETRY_MAX_MS = 2_000;
const TRANSPORT_RESEND_AUTHORITY_RETRY_LIMIT = 6;
const transportResendAuthorityRetries = new Map<string, {
  attempts: number;
  timer: ReturnType<typeof setTimeout> | null;
  fingerprint: string;
}>();
const transportErrorRecoveryInFlight = new Map<string, Promise<boolean>>();

function hasDurableTransportQueueEntries(sessionName: string): boolean {
  return getTransportQueueStore().listLiveQueueSessions().some((item) => item.sessionName === sessionName);
}

function previewTransportQueueText(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > 120 ? `${normalized.slice(0, 117)}...` : normalized;
}

function buildTransportQueueSessionStatePayload(
  sessionName: string,
  state: SessionState | 'queued',
  source: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    state,
    ...(extra ?? {}),
    ...buildTransportQueueSnapshotPayload(sessionName, source),
  };
}

export function collectTransportQueueDiagnostics(nowMs: number = Date.now()): DaemonTransportQueuesSnapshot {
  const resendQueues = listFreshResendQueues(nowMs);
  const resendBySession = new Map(resendQueues.map((queue) => [queue.sessionName, queue.entries]));
  const durableBySession = new Map(getTransportQueueStore().listLiveQueueSessions().map((queue) => [queue.sessionName, queue]));
  const sessionNames = new Set<string>([
    ...transportRuntimes.keys(),
    ...resendQueues.map((queue) => queue.sessionName),
    ...durableBySession.keys(),
  ]);
  for (const session of storeSessions()) {
    if (isStoredTransportSession(session)) {
      sessionNames.add(session.name);
    }
  }

  const sessions = [...sessionNames].sort().map((sessionName) => {
    const runtime = transportRuntimes.get(sessionName);
    const record = getSession(sessionName);
    runtime?.drainPendingIfIdle?.('transport-queue-diagnostics');
    const runtimeSnapshot = runtime?.getDiagnosticSnapshot(nowMs);
    const resendEntries = resendBySession.get(sessionName) ?? [];
    const durable = durableBySession.get(sessionName);
    return {
      sessionName,
      ...(record?.agentType ? { agentType: record.agentType } : {}),
      ...(runtimeSnapshot?.status ? { status: runtimeSnapshot.status } : {}),
      ...(typeof runtimeSnapshot?.sending === 'boolean' ? { sending: runtimeSnapshot.sending } : {}),
      pendingCount: runtimeSnapshot?.pendingCount ?? 0,
      ...(runtimeSnapshot ? { pendingVersion: runtimeSnapshot.pendingVersion } : {}),
      ...(runtimeSnapshot ? { activeDispatchCount: runtimeSnapshot.activeDispatchCount } : {}),
      ...(runtimeSnapshot ? { stalePendingRecoveryActive: runtimeSnapshot.stalePendingRecoveryActive } : {}),
      ...(runtimeSnapshot ? { providerSessionBound: runtimeSnapshot.providerSessionBound } : {}),
      ...(runtimeSnapshot ? { lastActivityAt: runtimeSnapshot.lastActivityAt } : {}),
      ...(runtimeSnapshot ? { lastActivityAgeMs: runtimeSnapshot.lastActivityAgeMs } : {}),
      resendCount: resendEntries.length,
      ...(durable ? { oldestQueuedAt: durable.oldestQueuedAt, oldestQueuedAgeMs: Math.max(0, nowMs - durable.oldestQueuedAt) } : {}),
      ...(resendEntries.length
        ? {
            resendEntries: resendEntries.map((entry) => ({
              commandId: entry.commandId,
              queuedAt: entry.queuedAt,
              ageMs: Math.max(0, nowMs - entry.queuedAt),
              textPreview: previewTransportQueueText(entry.text),
            })),
          }
        : {}),
    };
  });

  return {
    sessionCount: sessions.length,
    totalPendingCount: sessions.reduce((sum, session) => sum + session.pendingCount, 0),
    totalResendCount: sessions.reduce((sum, session) => sum + session.resendCount, 0),
    totalActiveDispatchCount: sessions.reduce((sum, session) => sum + (session.activeDispatchCount ?? 0), 0),
    sessions,
  };
}

/**
 * How many transport sessions to restore concurrently on startup / reconnect.
 * Each restore is ~1s of mostly-I/O wait (a 2.5s-timeout context bootstrap plus
 * the provider's resume RPC), so a sequential restore of ~30 sessions takes
 * ~30s of wall-clock before they are usable again. On hosts with 100+
 * persisted transport sessions, however, overlapping restore work starves
 * ServerLink heartbeats during daemon startup. Keep the default serial and let
 * deployments that want more parallelism opt in with
 * IMCODES_TRANSPORT_RESTORE_CONCURRENCY.
 */
const TRANSPORT_RESTORE_CONCURRENCY = (() => {
  const raw = Number(process.env.IMCODES_TRANSPORT_RESTORE_CONCURRENCY);
  return Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 1;
})();
const TRANSPORT_RESTORE_INTER_SESSION_DELAY_MS = (() => {
  const raw = Number(process.env.IMCODES_TRANSPORT_RESTORE_INTER_SESSION_DELAY_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 75;
})();
const TRANSPORT_RESTORE_SDK_SUBAGENT_SCAN_LIMIT = (() => {
  const raw = Number(process.env.IMCODES_TRANSPORT_RESTORE_SDK_SUBAGENT_SCAN_LIMIT);
  return Number.isFinite(raw) && raw >= 200 ? Math.trunc(raw) : 2_000;
})();
const transportErrorRecoveryTimestamps = new Map<string, number[]>();

async function pauseBetweenTransportRestores(
  index: number,
  delayMs = TRANSPORT_RESTORE_INTER_SESSION_DELAY_MS,
  paceBudget?: { leftMs: number },
): Promise<void> {
  if (index <= 0) return new Promise((resolve) => setImmediate(resolve));
  // A warm restore of dozens of sessions is paced by what the daemon can take (158: 53 restores into a loop blocked
  // 1.2 s at a time), not by a fixed gap: the gap is a floor, and the next restore waits for the loop to recover.
  if (paceBudget) return paceByEventLoopHealth(Math.max(delayMs, RESTORE_PACING_MIN_GAP_MS), paceBudget);
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function buildTransportSessionEnv(
  sessionName: string,
  label: string | null | undefined,
  extraEnv?: Record<string, string>,
  providerId?: string,
): Record<string, string> {
  return buildBundledNodeToolchainEnvOverrides({
    ...(providerId ? localAuthContextEnv(providerId) : {}),
    ...(extraEnv ?? {}),
    [IMCODES_SESSION_ENV]: sessionName,
    [IMCODES_SESSION_LABEL_ENV]: label?.trim() || sessionName,
    ...imcodesStateDirEnv(),
  });
}

export async function resolveLaunchAuthContext(providerId: string, extraEnv?: Record<string, string>): Promise<LocalAuthContext | undefined> {
  const env = mergeProcessEnv(process.env, extraEnv);
  const candidate = hasLocalAuthCandidate(providerId, env);
  // Known providers without a proven adapter still receive an explicit
  // unsupported context at launch. This keeps status and runtime behavior
  // aligned without guessing credentials or blocking providers that own
  // their native login flow (for example Claude with no UDS candidate).
  if (!candidate && !isExplicitlyUnsupportedLocalAuthProvider(providerId)) return undefined;
  const context = await detectLocalAuthContext(providerId, env);
  if (!context.authenticated || !context.reusable) {
    if (!candidate && isExplicitlyUnsupportedLocalAuthProvider(providerId)) return context;
    throw new Error(`Local auth unavailable for ${providerId}: ${context.reason ?? 'authentication context could not be verified'}`);
  }
  return context;
}

async function loadBoundServerIdForManagedMcp(): Promise<string | undefined> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const credentials = await loadCredentials();
    return typeof credentials?.serverId === 'string' && credentials.serverId.trim()
      ? credentials.serverId.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

// IM.codes identity + Generated Image Reporting prompts now live in
// `shared/transport-runtime-prompts.ts` and are injected at the
// assembly layer via `runtime.setSessionIdentity`. They are NOT subject
// to the 300-char user-authored cap that bounds `description` /
// `systemPrompt`. See p2p audit 37bfbb85-430 N-A.

async function recoverTransportRuntimeAfterError(
  sessionName: string,
  runtime: TransportSessionRuntime,
): Promise<boolean> {
  const existingRecovery = transportErrorRecoveryInFlight.get(sessionName);
  if (existingRecovery) return existingRecovery;

  const recovery = (async () => {
    const record = getSession(sessionName);
    if (!record || !isStoredTransportSession(record)) {
      return false;
    }

    const providerError = runtime.lastProviderError;
    if (!shouldAutoRelaunchTransportRuntimeAfterError(providerError)) {
      logger.warn(
        {
          sessionName,
          providerError,
          status: runtime.getStatus(),
          pendingCount: runtime.pendingCount,
          activeDispatchCount: runtime.activeDispatchEntries.length,
        },
        'Transport runtime error did not indicate a relaunchable provider failure; skipping provider relaunch',
      );
      return false;
    }

    const preservation = preserveTransportRuntimeQueuesToResend(sessionName, runtime);
    const pendingCount = preservation.afterCount;
    logger.warn(
      {
        sessionName,
        providerError,
        ...preservation,
      },
      'Transport provider failure — preserving queues and relaunching provider runtime',
    );

    const now = Date.now();
    const windowStart = now - RESTART_WINDOW_MS;
    const recentRecoveries = (transportErrorRecoveryTimestamps.get(sessionName) ?? []).filter((ts) => ts > windowStart);
    if (recentRecoveries.length >= MAX_RESTARTS) {
      logger.error({ sessionName, ...preservation }, 'Transport error recovery loop detected — refusing auto-restart');
      timelineEmitter.emit(sessionName, 'assistant.text', {
        ...attachDaemonUserNotice(
          DAEMON_USER_NOTICE_CODE.TRANSPORT_RECOVERY_STOPPED,
          `⚠️ Transport recovery stopped after ${MAX_RESTARTS} automatic restart attempts in 5 minutes.`,
          { limit: MAX_RESTARTS, minutes: RESTART_WINDOW_MS / 60_000 },
        ),
        streaming: false,
        memoryExcluded: true,
      }, { source: 'daemon', confidence: 'high' });
      if (pendingCount > 0) {
        timelineEmitter.emit(
          sessionName,
          'session.state',
          buildTransportQueueSessionStatePayload(sessionName, 'queued', 'transport_error_recovery_loop'),
          { source: 'daemon', confidence: 'high' },
        );
      }
      return false;
    }
    transportErrorRecoveryTimestamps.set(sessionName, [...recentRecoveries, now]);

    if (pendingCount > 0) {
      const recoveryReason = providerError?.code === PROVIDER_ERROR_CODES.CONNECTION_LOST
        ? 'Provider connection lost'
        : 'Provider became stuck busy';
      timelineEmitter.emit(sessionName, 'assistant.text', {
        ...attachDaemonUserNotice(
          DAEMON_USER_NOTICE_CODE.TRANSPORT_RECOVERING,
          `⏳ ${recoveryReason} — auto-resending ${pendingCount} queued message${pendingCount === 1 ? '' : 's'} after recovery.`,
          { count: pendingCount, detail: recoveryReason },
        ),
        streaming: false,
        memoryExcluded: true,
      }, { source: 'daemon', confidence: 'high' });
      timelineEmitter.emit(
        sessionName,
        'session.state',
        buildTransportQueueSessionStatePayload(sessionName, 'queued', 'transport_error_recovery'),
        { source: 'daemon', confidence: 'high' },
      );
    }

    await stopTransportRuntimeSession(sessionName, { preserveTransportQueue: preservation.preservedCount > 0 }).catch((err) => {
      logger.warn({ err, sessionName }, 'Failed to stop errored transport runtime before auto-restart');
    });

    await launchTransportSession({
      name: record.name,
      projectName: record.projectName,
      role: record.role,
      agentType: record.agentType as AgentType,
      projectDir: record.projectDir,
      label: record.label,
      description: record.description,
      requestedModel: record.requestedModel,
      effort: record.effort,
      transportConfig: record.transportConfig,
      ccPreset: (isClaudeCodeSdkAgentType(record.agentType) || record.agentType === 'qwen' || record.agentType === 'deepseek-harness' || record.agentType === 'pi' || record.agentType === 'kimi-sdk' || record.agentType === 'hermes-acp' || record.agentType === 'codex-sdk' || record.agentType === OPENCODE_SDK_AGENT_TYPE) ? record.ccPreset : undefined,
      // Qwen-compatible API providers can reject a resumed conversation when
      // their persisted tool-call chain is invalid (e.g. "tool call result
      // does not follow tool call"). Auto-recovery must rotate the provider
      // conversation instead of binding the same poisoned qwen session again.
      ...(record.agentType === 'qwen' ? { fresh: true } : {}),
      ...(isClaudeCodeSdkAgentType(record.agentType) && record.ccSessionId ? { ccSessionId: record.ccSessionId } : {}),
      ...(record.agentType === 'codex-sdk' && record.codexSessionId ? { codexSessionId: record.codexSessionId } : {}),
      ...(usesProviderResumeId(record.agentType) && record.providerResumeId
        ? { providerResumeId: record.providerResumeId }
        : {}),
      ...(record.agentType === 'openclaw' && record.providerSessionId ? { bindExistingKey: record.providerSessionId } : {}),
      ...(record.parentSession ? { parentSession: record.parentSession } : {}),
      ...(record.userCreated ? { userCreated: true } : {}),
    });
    return true;
  })().catch((err) => {
    logger.error({ err, sessionName }, 'Transport auto-restart after error failed');
    timelineEmitter.emit(sessionName, 'assistant.text', {
      ...attachDaemonUserNotice(
        DAEMON_USER_NOTICE_CODE.TRANSPORT_AUTO_RESTART_FAILED,
        `⚠️ Auto-restart failed: ${err instanceof Error ? err.message : String(err)}`,
        { detail: err instanceof Error ? err.message : String(err) },
      ),
      streaming: false,
      memoryExcluded: true,
    }, { source: 'daemon', confidence: 'high' });
    return false;
  }).finally(() => {
    transportErrorRecoveryInFlight.delete(sessionName);
  });

  transportErrorRecoveryInFlight.set(sessionName, recovery);
  return recovery;
}

/** Wire up onStatusChange and onDrain callbacks for a transport runtime. */
/**
 * Drain the transport resend queue for `sessionName`, re-sending each queued
 * user message through `runtime` and emitting a `user.message` timeline event on
 * a successful 'sent'. TTL-expired entries are dropped with a single
 * user-visible summary (audit 0419d1ac-1f4).
 *
 * Single source of truth for the re-send + emit logic (repo rule: never copy
 * code). Three callers:
 *   - `restoreTransportSessions` — drain after a daemon-restart reconnect.
 *   - the launch path — drain after a fresh `launchTransportSession`.
 *   - `runtime.onProviderSessionReady` — drain when the provider session binds.
 *     This closes the window where Auto-Deliver enqueues a prompt to resend
 *     (because `awaitTransportRuntime` timed out mid-relaunch, or the provider
 *     session was nulled on disconnect) and the one-shot launch/restore drains
 *     have already run — without this the entry would sit in resend until the
 *     next restart. Manual sends never hit this because the user resends.
 *
 * `await`ed by the launch/restore callers so their relaunch lock is not released
 * until the queue has transferred into the runtime (R-Drain fix, audit
 * cae1de69-826). Idempotent: `drainResend` deletes the queue synchronously
 * before dispatch, so the overlapping launch + provider-ready drains re-deliver
 * each entry at most once.
 */
function clearTransportResendAuthorityRetry(sessionName: string): void {
  const retry = transportResendAuthorityRetries.get(sessionName);
  if (retry?.timer) clearTimeout(retry.timer);
  transportResendAuthorityRetries.delete(sessionName);
}

function scheduleTransportResendAuthorityRetry(
  runtime: TransportSessionRuntime,
  sessionName: string,
): void {
  const fingerprint = getResendEntries(sessionName)
    .map((entry) => entry.clientMessageId ?? entry.commandId)
    .join('\n');
  const existing = transportResendAuthorityRetries.get(sessionName);
  if (existing && existing.fingerprint !== fingerprint) {
    if (existing.timer) clearTimeout(existing.timer);
    transportResendAuthorityRetries.delete(sessionName);
  }
  const current = transportResendAuthorityRetries.get(sessionName)
    ?? { attempts: 0, timer: null, fingerprint };
  if (current.timer || current.attempts >= TRANSPORT_RESEND_AUTHORITY_RETRY_LIMIT) return;
  const attempts = current.attempts + 1;
  const delayMs = Math.min(
    TRANSPORT_RESEND_AUTHORITY_RETRY_BASE_MS * 2 ** (attempts - 1),
    TRANSPORT_RESEND_AUTHORITY_RETRY_MAX_MS,
  );
  const timer = setTimeout(() => {
    const state = transportResendAuthorityRetries.get(sessionName);
    if (!state || state.timer !== timer) return;
    state.timer = null;
    void drainTransportResendQueueIntoRuntime(runtime, sessionName, 'authority-retry');
  }, delayMs);
  timer.unref?.();
  transportResendAuthorityRetries.set(sessionName, { attempts, timer, fingerprint });
}

async function drainTransportResendQueueIntoRuntime(
  runtime: TransportSessionRuntime,
  sessionName: string,
  context: 'reconnect' | 'launch' | 'provider-ready' | 'explicit-dispatch' | 'authority-retry',
): Promise<number> {
  const pendingCount = getResendCount(sessionName);
  if (pendingCount === 0) {
    clearTransportResendAuthorityRetry(sessionName);
    return 0;
  }
  logger.info({ session: sessionName, pendingCount, context }, 'Draining transport resend queue');
  try {
    const dispatched = await drainResend(
      sessionName,
      async (entry, ownership) => {
        const admission = resolveTransportQueueEntryAdmission(sessionName, entry);
        if (admission === 'stale') return RESEND_DISPATCH_CONTROL.STALE;
        if (admission === 'retry') return RESEND_DISPATCH_CONTROL.RETRY;
        const attachments = entry.attachments ?? [];
        const result = await deliverTransportResendEntry(runtime, entry, ownership);
        if ((result === 'sent' || result === 'appended') && !entry.timelineCommitted) {
          const clientMessageId = entry.clientMessageId;
          if (!clientMessageId) {
            logger.warn({ sessionName, commandId: entry.commandId }, 'transport resend drain sent without clientMessageId; user.message projection skipped');
            return result;
          }
          timelineEmitter.emit(
            sessionName,
            'user.message',
            {
              text: entry.text,
              allowDuplicate: true,
              commandId: entry.commandId,
              clientMessageId,
              pendingMessageVersion: observeTransportQueueRevision(sessionName, runtime.pendingVersion),
              ...(attachments.length > 0 ? { attachments } : {}),
              // Resend delivers the expanded copy to the provider, so this
              // user.message is the only place the alias anchor can land.
              ...queuedUserMessageAttribution(entry),
            },
            { source: 'daemon', confidence: 'high', eventId: `transport-user:${clientMessageId}` },
          );
          timelineEmitter.emit(
            sessionName,
            'session.state',
            buildTransportQueueSessionStatePayload(sessionName, 'running', 'transport_resend_drain_sent'),
            { source: 'daemon', confidence: 'high' },
          );
        } else if (result === 'sent' || result === 'appended') {
          timelineEmitter.emit(
            sessionName,
            'session.state',
            buildTransportQueueSessionStatePayload(sessionName, 'running', 'transport_resend_drain_sent'),
            { source: 'daemon', confidence: 'high' },
          );
        } else if (result === 'queued') {
          timelineEmitter.emit(
            sessionName,
            'session.state',
            buildTransportQueueSessionStatePayload(sessionName, 'queued', 'transport_resend_drain_queued'),
            { source: 'daemon', confidence: 'high' },
          );
        }
        return result;
      },
      // N-R6 fix (audit 0419d1ac-1f4) — surface a single user-visible summary
      // when one or more queued messages were dropped for exceeding
      // RESEND_EXPIRY_MS. The web client's queued reconciliation has already
      // added these commandIds to `settledCommandIdsRef`, so a per-entry
      // `command.ack error` would be swallowed by `markOptimisticFailed`'s
      // settle guard. The `assistant.text` summary is the only path the user sees.
      ({ expiredCount }) => {
        const minutes = Math.round((5 * 60 * 1000) / 60_000); // RESEND_EXPIRY_MS / minute
        timelineEmitter.emit(
          sessionName,
          'assistant.text',
          {
            ...attachDaemonUserNotice(
              DAEMON_USER_NOTICE_CODE.QUEUED_MESSAGES_EXPIRED,
              `⚠️ ${expiredCount} 条排队消息超过 ${minutes} 分钟未送达，已丢弃。请重新发送。`,
              { count: expiredCount, minutes },
            ),
            streaming: false,
            memoryExcluded: true,
          },
          { source: 'daemon', confidence: 'high' },
        );
      },
      ({ failedCount }) => {
        timelineEmitter.emit(
          sessionName,
          'assistant.text',
          {
            ...attachDaemonUserNotice(
              DAEMON_USER_NOTICE_CODE.QUEUED_MESSAGES_FAILED,
              `⚠️ ${failedCount} 条排队消息重连后仍未能送达，已停止自动重发。请重新发送。`,
              { count: failedCount },
            ),
            streaming: false,
            memoryExcluded: true,
          },
          { source: 'daemon', confidence: 'high' },
        );
      },
      ({ deliveryFacts }) => {
        for (const fact of deliveryFacts) {
          timelineEmitter.emit(sessionName, 'transport.queue.delivery', { ...fact }, {
            source: 'daemon',
            confidence: 'high',
          });
        }
      },
      // The LIVE runtime's own identity, captured when it was constructed.
      // Never read off the queued rows: that let a row authorise itself, so a
      // same-named successor could drain the previous instance's work.
      runtime.recipientIdentity ?? null,
    );
    timelineEmitter.emit(
      sessionName,
      'session.state',
      buildTransportQueueSessionStatePayload(
        sessionName,
        runtime.pendingCount > 0 ? 'queued' : (runtime.sending ? 'running' : 'idle'),
        'transport_resend_drain_complete',
      ),
      { source: 'daemon', confidence: 'high' },
    );
    if (getResendCount(sessionName) > 0) {
      scheduleTransportResendAuthorityRetry(runtime, sessionName);
    } else {
      clearTransportResendAuthorityRetry(sessionName);
    }
    return dispatched;
  } catch (err) {
    logger.warn({ err, session: sessionName, context }, 'transport resend drain failed');
    if (getResendCount(sessionName) > 0) scheduleTransportResendAuthorityRetry(runtime, sessionName);
    return 0;
  }
}

/**
 * Recover every durable queue holder only after the live runtime proves it may
 * own the SQLite rows under this reusable session name. The proof also resumes
 * the bounded legacy NULL-recipient migration. Keeping this sequence shared is
 * security-critical: restore and relaunch must not diverge on ownership gates.
 */
async function recoverPersistedTransportQueue(
  runtime: TransportSessionRuntime,
  sessionName: string,
  context: 'reconnect' | 'launch',
  preserveQueueTracker?: HandoffQueueTracker,
): Promise<number> {
  const recipient = runtime.recipientIdentity;
  const hadLegacyRows = getTransportQueueStore().hasLegacyRecipientRows(sessionName);
  if (recipient && !runtime.adoptOrRebindQueueRecipient()) {
    const discarded = runtime.discardDurableQueueStateForRecipientConflict();
    logger.warn(
      { session: sessionName, context, discarded },
      'Transport queue recovery discarded stale recipient ownership instead of blocking session',
    );
  }
  // An unexpired handoff may already have crossed the provider boundary in the
  // previous process.  Reclaiming it eagerly on restart/upgrade replays old
  // messages; leave it quarantined until its lease expires, when the durable
  // queue can retry it under the same clientMessageId.
  getTransportQueueStore().restoreExpiredHandoffs(sessionName, Date.now());
  const dispatched = await drainTransportResendQueueIntoRuntime(runtime, sessionName, context);
  if (preserveQueueTracker && dispatched > 0) {
    preserveQueueTracker.drainedCount += dispatched;
  }
  // Launch historically relies on the resend holder and may contain queue rows
  // whose ids are not represented identically in older resend records. Reading
  // all already-owned rows again would duplicate them. Only the newly-adopted
  // legacy case needs SQLite rehydrate on launch; reconnect always does.
  const recoveredPending = context === 'reconnect'
    || (recipient && (hadLegacyRows || runtime.queueRecipientRecoveryChanged))
    ? runtime.rehydratePendingFromStore('startup')
    : 0;
  if (recoveredPending > 0) {
    logger.info({ session: sessionName, recovered: recoveredPending, context }, 'Rehydrated queued transport messages from SQLite');
    runtime.drainPendingIfIdle(`sqlite-${context}-rehydrate`);
    if (preserveQueueTracker) {
      preserveQueueTracker.drainedCount += recoveredPending;
    }
  }
  return dispatched + recoveredPending;
}

/** Drain control traffic that was deliberately persisted before delivery. */
export async function drainTransportResendQueueForDispatch(sessionName: string): Promise<void> {
  const runtime = getTransportRuntime(sessionName);
  if (!runtime?.providerSessionId) return;
  await drainTransportResendQueueIntoRuntime(runtime, sessionName, 'explicit-dispatch');
}

interface TransportSessionStatePayloadBuild {
  /** Raw status mapped to the session-state vocabulary ('running' | 'idle' | 'error' | …). */
  mapped: string;
  /** `mapped` after the blocking-work override (idle with blocking work → running). */
  effectiveState: string;
  payload: Record<string, unknown>;
  providerErrorMessage?: string;
}

/**
 * Build the `session.state` timeline payload for a transport session's CURRENT
 * runtime status. Shared between the live `onStatusChange` edge emitter and the
 * server-link reconnect resync so both produce byte-identical authoritative
 * payloads (`isAuthoritativeIdlePayloadShape` requires the exact idle field
 * contract — see the pendingCount/pendingVersion alias note below).
 */
function buildTransportSessionStatePayload(
  sessionName: string,
  runtime: TransportSessionRuntime,
  status: string,
  decision: { decisionReason: string; clearSource: string; queueReason: string },
): TransportSessionStatePayloadBuild {
  const mapped = isWorkingSessionState(status) ? 'running' : status;
  // Include pending info only on idle — the authoritative "turn done, queue empty" signal.
  // During running/streaming, command-handler's 'queued' event is the sole queue-update
  // authority. This keeps queued messages visible in the UI until the drained turn completes.
  const activity = runtime.getDiagnosticSnapshot();
  const effectiveState = mapped === 'idle' && (activity.blockingWorkCount > 0 || activity.backgroundKeepsSessionRunning)
    ? 'running'
    : mapped;
  const providerError = runtime.lastProviderError;
  const payload: Record<string, unknown> = { state: effectiveState };
  if (effectiveState === 'running') {
    payload.activityGeneration = activity.activityGeneration;
    payload.blockingWorkCount = activity.blockingWorkCount;
    payload.activeWorkCount = activity.blockingWorkCount > 0
      ? activity.blockingWorkCount
      : (activity.backgroundKeepsSessionRunning ? activity.backgroundWorkCount : 0);
    payload.activeToolCount = activity.activeToolCount;
    payload.busyReasons = activity.busyReasons;
    if (activity.capacityRetry) payload.capacityRetry = activity.capacityRetry;
  }
  if (effectiveState === 'idle') {
    payload.authoritative = true;
    payload.activityGeneration = activity.activityGeneration;
    payload.blockingWorkCount = 0;
    payload.activeWorkCount = 0;
    payload.activeToolCount = 0;
    payload.busyReasons = [];
    payload.decisionReason = decision.decisionReason;
    payload.clearInputs = [
      { source: decision.clearSource, reason: 'clear', count: 0 },
    ];
    if (activity.completedTurn) {
      payload[PEER_AUDIT_COMPLETED_TURN_PAYLOAD_FIELD] = activity.completedTurn;
    }
    const queuePayload = buildTransportQueueSnapshotPayload(sessionName, decision.queueReason);
    Object.assign(payload, queuePayload);
    // Canonical authoritative-idle contract fields. The shared validator
    // (`isAuthoritativeIdlePayloadShape`) requires numeric `pendingCount` and
    // `pendingVersion`; the queue snapshot only carries
    // `pendingMessageVersion`/`pendingMessageEntries`, so without these two
    // aliases the web demotes every daemon idle to a WEAK idle — and any
    // unmatched tool.call in the timeline then keeps the session rendered
    // "working" forever even though the reconciler proved clean idle
    // (observed live on deck_sub_3l6z4l39).
    payload.pendingCount = queuePayload.pendingMessageEntries.length;
    payload.pendingVersion = queuePayload.pendingMessageVersion;
  } else if (mapped === 'error' && providerError?.message) {
    payload.error = providerError.message;
  }
  return {
    mapped,
    effectiveState,
    payload,
    ...(providerError?.message ? { providerErrorMessage: providerError.message } : {}),
  };
}

/** Monotonic epoch so each reconnect resync gets its own stable eventId set. */
let transportStateResyncEpoch = 0;

/**
 * Re-broadcast every live transport session's CURRENT authoritative
 * `session.state` after the server link is restored.
 *
 * Why: live `timeline.event` messages are control-plane — `ServerLink.trySend`
 * silently drops them while the socket is not OPEN, and there is no replay.
 * A turn that settles during a link outage therefore emits its authoritative
 * idle into a dead socket: the server (and every browser) keeps rendering the
 * session as "working" forever, queued composer sends stay held, and no later
 * event ever corrects it (observed live: deck_sub_26624c1t stuck "working"
 * 23:46→01:43 while the daemon store/timeline were idle the whole time).
 *
 * The resync also re-pushes the session record through the persist callback so
 * a store PUT lost in the same outage heals too. Payloads reuse the exact
 * builder the live path uses, so authoritative-idle shape guarantees hold.
 *
 * `entries` is injectable for tests; production callers pass nothing.
 */
export function resyncTransportSessionStatesAfterLinkRestore(
  entries?: ReadonlyArray<readonly [string, TransportSessionRuntime]>,
): number {
  const list = entries ?? [...transportRuntimes.entries()];
  if (list.length === 0) return 0;
  transportStateResyncEpoch += 1;
  const epoch = transportStateResyncEpoch;
  let emitted = 0;
  for (const [sessionName, runtime] of list) {
    try {
      const built = buildTransportSessionStatePayload(sessionName, runtime, runtime.getStatus(), {
        decisionReason: SESSION_STATE_DECISION_REASON_SERVER_LINK_RESYNC,
        clearSource: 'server-link-resync',
        queueReason: 'server_link_resync',
      });
      // A resync RE-STATES what the daemon already knew; it is never a fresh
      // completion, so it must never raise a push. Without this every link
      // restore fanned one "Task complete" notification per idle session:
      // observed live on the 43 deployment as ~90 dispatches inside 500ms,
      // 276ms after four daemons re-authenticated following a gateway blip. The
      // server's age guard cannot catch these because the events are newly
      // minted (ts = now) even though the state they describe is old.
      timelineEmitter.emit(sessionName, 'session.state', {
        ...built.payload,
        [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
      }, {
        source: 'daemon',
        confidence: 'high',
        eventId: `transport-state-resync:${sessionName}:${epoch}`,
      });
      const record = getSession(sessionName);
      if (record) emitSessionPersist(record, sessionName);
      emitted += 1;
    } catch (err) {
      logger.warn({ err, session: sessionName }, 'transport session state resync failed');
    }
  }
  logger.info({ sessions: emitted, epoch }, 'ServerLink resync: re-broadcast transport session states');
  return emitted;
}

function wireTransportProviderReadyDrain(
  runtime: TransportSessionRuntime,
  sessionName: string,
): void {
  runtime.onProviderSessionReady = () => {
    // The provider session just bound (initialize/reconnect completed). Drain
    // any messages enqueued to resend while the runtime was not yet ready —
    // notably Auto-Deliver prompts that took the resend path because
    // `awaitTransportRuntime` raced the relaunch. Fire-and-forget: the launch/
    // restore drains are the awaited ones; this is the mid-life safety net.
    void drainTransportResendQueueIntoRuntime(runtime, sessionName, 'provider-ready');
  };
}

function wireTransportCallbacks(
  runtime: TransportSessionRuntime,
  sessionName: string,
  options: { deferProviderReadyDrain?: boolean } = {},
): void {
  // The Brain delegation contract variant follows the session's supervision
  // mode, read from the LIVE record on every turn -- never captured here -- so
  // turning supervision off takes effect on the next turn without a restart.
  runtime.setSupervisionSnapshotResolver(
    () => extractSessionSupervisionSnapshot(getSession(sessionName)?.transportConfig ?? null),
  );
  const transportUserEventId = (clientMessageId: string) => `transport-user:${clientMessageId}`;
  const persistTransportState = (state: unknown, error?: string): void => {
    if (state !== 'running' && state !== 'idle' && state !== 'error') return;
    const existing = getSession(sessionName);
    if (!existing) return;
    const normalizedError = state === 'error' && typeof error === 'string' && error.trim()
      ? error.trim()
      : undefined;
    if (existing.state === state && (existing.error ?? undefined) === normalizedError) return;
    const next: SessionRecord = {
      ...existing,
      state: state as SessionState,
      ...(normalizedError ? { error: normalizedError } : { error: undefined }),
      updatedAt: Date.now(),
    };
    upsertSession(next);
    emitSessionPersist(next, sessionName);
  };
  runtime.onTurnAdmitted = (origins) => {
    const generation = bindSdkTurnOriginsAuthority(sessionName, origins);
    for (const origin of origins) {
      const actionId = origin.sharedActor?.actionId;
      const collabMsgId = origin.collabMessageId
        ?? (typeof actionId === 'string' && actionId.startsWith('collab-') && actionId.length > 'collab-'.length
          ? actionId.slice('collab-'.length)
          : undefined);
      if (collabMsgId) {
        notifyCollabResendAdmitted(collabMsgId, sessionName);
      }
    }
    return generation;
  };
  runtime.onStatusChange = (status) => {
    // Emit assistant.thinking for chat typing indicator (matches tmux watcher behavior)
    if (status === 'thinking') {
      timelineEmitter.emit(sessionName, 'assistant.thinking', { text: '' }, { source: 'daemon', confidence: 'high' });
    }
    const built = buildTransportSessionStatePayload(sessionName, runtime, status, {
      decisionReason: 'activity_reconciler_clear',
      clearSource: 'transport-runtime',
      queueReason: 'transport_status_idle',
    });
    if (built.effectiveState === 'running') {
      markTreeSessionActive(sessionName);
    } else if (built.effectiveState === 'idle' || built.effectiveState === 'error') {
      markTreeSessionIdle(sessionName);
    }
    persistTransportState(built.effectiveState, built.mapped === 'error' ? built.providerErrorMessage : undefined);
    timelineEmitter.emit(sessionName, 'session.state', built.payload, { source: 'daemon', confidence: 'high' });
    if (status === 'error') {
      void recoverTransportRuntimeAfterError(sessionName, runtime);
    }
  };
  // Show the capacity-retry notice once per episode and clear it when the turn goes through (payload.capacityRetry comes
  // from the runtime's diagnostic snapshot, so an ended episode emits a state without it).
  runtime.onCapacityRetryChange = () => {
    const built = buildTransportSessionStatePayload(sessionName, runtime, runtime.getStatus(), {
      decisionReason: 'activity_reconciler_clear',
      clearSource: 'transport-runtime',
      queueReason: 'transport_status_idle',
    });
    timelineEmitter.emit(sessionName, 'session.state', built.payload, { source: 'daemon', confidence: 'high' });
  };
  runtime.onDrain = (messages, merged, count, metadata) => {
    withSessionPrivacy(sessionName, isIncognitoSession(getSession(sessionName)), () => {
    // The post-drain queue version. Stamped on the per-entry user.message
    // events AND the cleared session.state below so the UI advances its
    // baseline even if one of those events is lost on a weak network — a
    // stale pre-drain snapshot can then never resurrect these entries.
    const drainedVersion = observeTransportQueueRevision(sessionName, runtime.pendingVersion);
    for (const entry of messages) {
      const payload = {
        text: entry.text,
        clientMessageId: entry.clientMessageId,
        allowDuplicate: true,
        pendingMessageVersion: drainedVersion,
        ...queuedUserMessageAttribution(entry),
      };
      timelineEmitter.emit(
        sessionName,
        'user.message',
        payload,
        { source: 'daemon', confidence: 'high', eventId: transportUserEventId(entry.clientMessageId) },
      );
      void appendTransportEvent(sessionName, {
        type: 'user.message',
        sessionId: sessionName,
        ...payload,
      });
    }
    if (messages.length === 0 && count === 0) {
      timelineEmitter.emit(sessionName, 'user.message', { text: merged, batchedCount: count, allowDuplicate: true, pendingMessageVersion: drainedVersion });
    }
    // Include authoritative pending state after drain. The drained messages have
    // been moved into the timeline via user.message emissions above, so they must
    // leave the queue UI simultaneously. The runtime's pending queue is now [] (or
    // contains any NEW messages queued since drain started).
    persistTransportState('running');
    timelineEmitter.emit(
      sessionName,
      'session.state',
      buildTransportQueueSessionStatePayload(sessionName, 'running', 'transport_drain', {
        activityGeneration: metadata.activityGeneration,
        drainMetadata: metadata,
      }),
      { source: 'daemon', confidence: 'high' },
    );
    });
  };
  runtime.pendingDrainAdmission = (entry) => resolveTransportQueueEntryAdmission(sessionName, entry);
  runtime.onActiveAppend = (messages, snapshot) => {
    withSessionPrivacy(sessionName, isIncognitoSession(getSession(sessionName)), () => {
    const pendingMessageVersion = observeTransportQueueRevision(sessionName, snapshot.pendingMessageVersion);
    for (const entry of messages) {
      // Avoid a static cycle: supervision-automation owns runtimes through this
      // module. The import resolves in the same process turn and only clears an
      // already-queued intent after provider admission is authoritative.
      void import('../daemon/supervision-automation.js').then(({ supervisionAutomation }) => {
        supervisionAutomation.removeQueuedTaskIntent(sessionName, entry.clientMessageId);
      }).catch(() => {});
      const payload = {
        text: entry.text,
        commandId: entry.clientMessageId,
        clientMessageId: entry.clientMessageId,
        allowDuplicate: true,
        queueAppended: true,
        pendingMessageVersion,
        ...queuedUserMessageAttribution(entry),
      };
      timelineEmitter.emit(
        sessionName,
        'user.message',
        payload,
        { source: 'daemon', confidence: 'high', eventId: transportUserEventId(entry.clientMessageId) },
      );
      void appendTransportEvent(sessionName, {
        type: 'user.message',
        sessionId: sessionName,
        ...payload,
      });
    }
    persistTransportState('running');
    timelineEmitter.emit(sessionName, 'session.state', {
      state: runtime.pendingCount > 0 ? 'queued' : 'running',
      ...transportQueueSnapshotToPayload(snapshot),
    }, { source: 'daemon', confidence: 'high' });
    });
  };
  if (!options.deferProviderReadyDrain) wireTransportProviderReadyDrain(runtime, sessionName);
  runtime.onStartupMemoryInjected = () => {
    const existing = getSession(sessionName);
    if (!existing) return;
    if (existing.startupMemoryInjected === true) return;
    upsertSession({ ...existing, startupMemoryInjected: true, updatedAt: Date.now() });
    logger.info({ sessionName }, 'Persisted startupMemoryInjected flag');
  };
  runtime.onCloudSkillDocsStartupDelivered = (meta) => {
    const existing = getSession(sessionName);
    if (!existing) return;
    const nextEpoch = meta?.epoch ?? undefined;
    const nextFingerprint = meta?.fingerprint ?? undefined;
    const nextLastVerifiedAt = meta?.lastVerifiedAt ?? undefined;
    const nextActorKey = meta?.actorKey ?? undefined;
    const nextHadNonEmpty = meta?.hadNonEmpty;
    const nextActorStates = meta?.actorStates;
    const nextSharedHistory = meta?.sharedHistory === true ? true : existing.cloudSkillDocsSharedHistory;
    const nextPrivateInThread = meta?.privateInThread === true ? true : existing.cloudSkillDocsPrivateInThread;
    const nextThreadScope = meta?.threadScope !== undefined ? meta.threadScope : existing.cloudSkillDocsThreadScope;
    if (
      existing.cloudSkillDocsStartupDelivered === true
      && existing.cloudSkillDocsDeliveredEpoch === nextEpoch
      && existing.cloudSkillDocsDeliveredFingerprint === nextFingerprint
      && existing.cloudSkillDocsLastVerifiedAt === nextLastVerifiedAt
      && existing.cloudSkillDocsDeliveredActorKey === nextActorKey
      && existing.cloudSkillDocsDeliveredHadNonEmpty === nextHadNonEmpty
      && existing.cloudSkillDocsSharedHistory === nextSharedHistory
      && existing.cloudSkillDocsPrivateInThread === nextPrivateInThread
      && JSON.stringify(existing.cloudSkillDocsThreadScope ?? null) === JSON.stringify(nextThreadScope ?? null)
      && JSON.stringify(existing.cloudSkillDocsActorStates ?? null) === JSON.stringify(nextActorStates ?? null)
    ) {
      return;
    }
    upsertSession({
      ...existing,
      cloudSkillDocsStartupDelivered: true,
      cloudSkillDocsDeliveredEpoch: nextEpoch,
      cloudSkillDocsDeliveredFingerprint: nextFingerprint,
      cloudSkillDocsLastVerifiedAt: nextLastVerifiedAt,
      cloudSkillDocsDeliveredActorKey: nextActorKey,
      cloudSkillDocsDeliveredHadNonEmpty: nextHadNonEmpty,
      cloudSkillDocsActorStates: nextActorStates,
      ...(nextSharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
      ...(nextPrivateInThread ? { cloudSkillDocsPrivateInThread: true } : {}),
      ...(nextThreadScope ? { cloudSkillDocsThreadScope: nextThreadScope } : {}),
      updatedAt: Date.now(),
    });
    logger.info({ sessionName }, 'Persisted cloudSkillDocsStartupDelivered state');
  };
  runtime.onCloudSkillDocsStartupCleared = (clearOpts) => {
    const existing = getSession(sessionName);
    if (!existing) return;
    const preserveSharedHistory = clearOpts?.preserveSharedHistory === true;
    const clearPrivateInThread = clearOpts?.clearPrivateInThread === true;
    const clearThreadScope = clearOpts?.clearThreadScope === true;
    const clearResumeIds = clearOpts?.clearResumeIds === true;
    const nextSharedHistory = preserveSharedHistory
      ? existing.cloudSkillDocsSharedHistory
      : clearOpts?.sharedHistory === true
        ? true
        : undefined;
    const nextPrivateInThread = clearPrivateInThread
      ? undefined
      : existing.cloudSkillDocsPrivateInThread;
    const nextThreadScope = clearThreadScope
      ? undefined
      : existing.cloudSkillDocsThreadScope;
    if (
      existing.cloudSkillDocsStartupDelivered === undefined
      && existing.cloudSkillDocsDeliveredEpoch === undefined
      && existing.cloudSkillDocsDeliveredFingerprint === undefined
      && existing.cloudSkillDocsLastVerifiedAt === undefined
      && existing.cloudSkillDocsDeliveredActorKey === undefined
      && existing.cloudSkillDocsDeliveredHadNonEmpty === undefined
      && existing.cloudSkillDocsActorStates === undefined
      && existing.cloudSkillDocsSharedHistory === nextSharedHistory
      && existing.cloudSkillDocsPrivateInThread === nextPrivateInThread
      && existing.cloudSkillDocsThreadScope === nextThreadScope
      && (!clearResumeIds || (
        existing.ccSessionId === undefined
        && existing.codexSessionId === undefined
        && existing.geminiSessionId === undefined
        && existing.opencodeSessionId === undefined
        && existing.providerResumeId === undefined
      ))
    ) {
      return;
    }
    upsertSession({
      ...existing,
      cloudSkillDocsStartupDelivered: undefined,
      cloudSkillDocsDeliveredEpoch: undefined,
      cloudSkillDocsDeliveredFingerprint: undefined,
      cloudSkillDocsLastVerifiedAt: undefined,
      cloudSkillDocsDeliveredActorKey: undefined,
      cloudSkillDocsDeliveredHadNonEmpty: undefined,
      cloudSkillDocsActorStates: undefined,
      cloudSkillDocsSharedHistory: nextSharedHistory,
      cloudSkillDocsPrivateInThread: nextPrivateInThread,
      cloudSkillDocsThreadScope: nextThreadScope,
      ...(clearResumeIds ? {
        ccSessionId: undefined,
        codexSessionId: undefined,
        geminiSessionId: undefined,
        opencodeSessionId: undefined,
        providerResumeId: undefined,
      } : {}),
      updatedAt: Date.now(),
    });
    logger.info({ sessionName }, 'Cleared cloudSkillDocsStartupDelivered state after compaction');
  };
}

function mergeSessionContextBootstrap(next: SessionRecord, info: SessionInfoUpdate): boolean {
  let changed = false;

  const sameDiagnostics = (a: string[] | undefined, b: string[] | undefined): boolean => {
    if (!a && !b) return true;
    if (!a || !b) return false;
    if (a.length !== b.length) return false;
    return a.every((value, index) => value === b[index]);
  };

  if ('contextNamespace' in info) {
    const incomingNamespace = info.contextNamespace;
    if (JSON.stringify(next.contextNamespace ?? null) !== JSON.stringify(incomingNamespace ?? null)) {
      next.contextNamespace = incomingNamespace;
      changed = true;
    }
  }
  if ('contextNamespaceDiagnostics' in info) {
    if (!sameDiagnostics(next.contextNamespaceDiagnostics, info.contextNamespaceDiagnostics)) {
      next.contextNamespaceDiagnostics = info.contextNamespaceDiagnostics ? [...info.contextNamespaceDiagnostics] : undefined;
      changed = true;
    }
  }
  if ('contextRemoteProcessedFreshness' in info && next.contextRemoteProcessedFreshness !== info.contextRemoteProcessedFreshness) {
    next.contextRemoteProcessedFreshness = info.contextRemoteProcessedFreshness;
    changed = true;
  }
  if ('contextLocalProcessedFreshness' in info && next.contextLocalProcessedFreshness !== info.contextLocalProcessedFreshness) {
    next.contextLocalProcessedFreshness = info.contextLocalProcessedFreshness;
    changed = true;
  }
  if ('contextRetryExhausted' in info && next.contextRetryExhausted !== info.contextRetryExhausted) {
    next.contextRetryExhausted = info.contextRetryExhausted;
    changed = true;
  }
  if ('contextSharedPolicyOverride' in info) {
    if (JSON.stringify(next.contextSharedPolicyOverride ?? null) !== JSON.stringify(info.contextSharedPolicyOverride ?? null)) {
      next.contextSharedPolicyOverride = info.contextSharedPolicyOverride;
      changed = true;
    }
  }

  return changed;
}

function agyNativeStartBarrier(runtime: TransportSessionRuntime, sessionName: string): () => Promise<void> {
  return async () => {
    const record = getSession(sessionName);
    const owner = runtime.recipientIdentity;
    if (!record || (owner && (record.sessionInstanceId !== owner.sessionInstanceId || record.runtimeEpoch !== owner.runtimeEpoch))
      || record.providerSessionId !== runtime.providerSessionId) {
      logger.warn({ session: sessionName, recordPresent: !!record,
        instanceMatches: !!record && (!owner || record.sessionInstanceId === owner.sessionInstanceId),
        epochMatches: !!record && (!owner || record.runtimeEpoch === owner.runtimeEpoch),
        routeMatches: !!record && record.providerSessionId === runtime.providerSessionId,
      }, 'AG native start owner guard rejected before native start');
      throw agyNativeStartNotAttemptedError('AG start owner changed', PROVIDER_ERROR_CODES.CANCELLED);
    }
    await persistAgyNativeSessionStart(sessionName, { ...record }, () => transportRuntimes.get(sessionName) === runtime);
  };
}

function withoutHermesPendingModelSwitch(
  transportConfig: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!transportConfig || !('hermesPendingModelSwitch' in transportConfig)) return transportConfig;
  const next = { ...transportConfig };
  delete next.hermesPendingModelSwitch;
  return Object.keys(next).length > 0 ? next : undefined;
}

function resolveHermesProfileOwnerKey(opts: {
  existing?: SessionRecord;
  fresh?: boolean;
  agentType: string;
}): string {
  if (!opts.fresh && opts.existing && (opts.existing.providerId ?? opts.existing.agentType) === HERMES_AGENT_PROVIDER_ID) {
    const stored = typeof opts.existing.transportConfig?.hermesProfileOwnerKey === 'string'
      ? opts.existing.transportConfig.hermesProfileOwnerKey.trim()
      : '';
    if (stored) return stored;
    const legacySid = opts.existing.providerSessionId?.trim();
    if (legacySid) return legacySid;
  }
  return randomUUID();
}

async function finalizeConfirmedHermesModelSwitch(
  sessionName: string,
  runtime: TransportSessionRuntime,
  confirmedModel: string,
  expectedRecord: SessionRecord,
  expectedIntentRevision: number,
  passedRouteSnapshot?: HermesPresetRouteSnapshot,
  persistence?: {
    canPersist(record: SessionRecord): boolean;
    onPersisted?(record: SessionRecord): void;
  },
): Promise<void> {
  const presetName = expectedRecord.ccPreset;
  if (!presetName) return;
  try {
    const hermesProvider = getProvider(HERMES_AGENT_PROVIDER_ID) as {
      getRoutePresetSnapshot?: (routeId: string) => HermesPresetRouteSnapshot | undefined;
    } | undefined;
    const routeSnapshot = passedRouteSnapshot
      ?? (expectedRecord.providerSessionId
        ? hermesProvider?.getRoutePresetSnapshot?.(expectedRecord.providerSessionId)
        : undefined);
    let resolvedSystemPrompt: string | undefined;
    let resolvedContextWindow: number | undefined;
    if (routeSnapshot) {
      // Yield a microtask so any concurrent superseding intent update settles before atomic commit.
      await Promise.resolve();
      resolvedSystemPrompt = buildHermesRuntimeFactsPrompt({
        presetName: routeSnapshot.presetName,
        baseUrl: routeSnapshot.baseUrl,
        model: confirmedModel,
      });
      resolvedContextWindow = routeSnapshot.contextWindow;
    } else {
      const { getHermesPresetTransportConfig } = await import('../daemon/cc-presets.js');
      const presetConfig = await getHermesPresetTransportConfig(presetName, confirmedModel);
      resolvedSystemPrompt = presetConfig.systemPrompt;
      resolvedContextWindow = presetConfig.contextWindow;
    }
    const current = getSession(sessionName);
    if (
      !current
      || (persistence && !persistence.canPersist(current))
      || current.agentType !== HERMES_AGENT_PROVIDER_ID
      || current.ccPreset !== presetName
      || current.sessionInstanceId !== expectedRecord.sessionInstanceId
      || current.runtimeEpoch !== expectedRecord.runtimeEpoch
      || current.providerSessionId !== expectedRecord.providerSessionId
      || getTransportRuntime(sessionName) !== runtime
      || runtime.modelIntentRevision !== expectedIntentRevision
      || current.requestedModel !== confirmedModel
    ) {
      return;
    }
    const nextTransportConfig = withoutHermesPendingModelSwitch(current.transportConfig);
    const presetContextWindow = resolvedContextWindow ?? current.presetContextWindow;
    const updated: SessionRecord = {
      ...current,
      activeModel: confirmedModel,
      modelDisplay: confirmedModel,
      ...(nextTransportConfig ? { transportConfig: nextTransportConfig } : {}),
      ...(presetContextWindow ? { presetContextWindow } : {}),
      updatedAt: Date.now(),
    };
    if (!nextTransportConfig && 'transportConfig' in updated) {
      delete updated.transportConfig;
    }
    if (resolvedSystemPrompt) {
      runtime.setSystemPrompt(resolvedSystemPrompt);
    }
    upsertSession(updated);
    const persisted = getSession(sessionName) ?? updated;
    persistence?.onPersisted?.(persisted);
    emitSessionPersist(persisted, sessionName);
    _onSessionInfoModelSync?.(sessionName);
    const contextWindow = resolveContextWindow(presetContextWindow, confirmedModel, 1_000_000, {
      preferExplicit: presetContextWindow !== undefined,
    });
    const contextWindowSource = presetContextWindow !== undefined && contextWindow === presetContextWindow
      ? USAGE_CONTEXT_WINDOW_SOURCES.PRESET
      : undefined;
    timelineEmitter.emit(
      sessionName,
      'usage.update',
      {
        model: confirmedModel,
        contextWindow,
        ...(contextWindowSource ? { contextWindowSource } : {}),
      },
      { source: 'daemon', confidence: 'high' },
    );
    timelineEmitter.emit(sessionName, 'assistant.text', {
      ...attachDaemonUserNotice(
        DAEMON_USER_NOTICE_CODE.MODEL_SWITCHED,
        `Switched model to ${confirmedModel}`,
        { model: confirmedModel },
      ),
      streaming: false,
      automation: true,
      memoryExcluded: true,
    }, { source: 'daemon', confidence: 'high' });
  } catch (err) {
    logger.warn({ err, sessionName, confirmedModel }, 'Failed to finalize confirmed Hermes preset model switch');
  }
}

export function wireTransportSessionInfo(
  runtime: TransportSessionRuntime,
  sessionName: string,
  agentType: string,
  persistence?: {
    canPersist(record: SessionRecord): boolean;
    onPersisted?(record: SessionRecord): void;
  },
): () => SessionInfoUpdate | undefined {
  let latestInfo: SessionInfoUpdate | undefined;
  runtime.onSessionInfoChange = (info) => {
    const existing = getSession(sessionName);
    if (persistence && (!existing || !persistence.canPersist(existing))) return;
    latestInfo = { ...(latestInfo ?? {}), ...info };
    if (!existing) return;
    if (!persistence) {
      const owner = runtime.recipientIdentity;
      if (owner && (existing.sessionInstanceId !== owner.sessionInstanceId || existing.runtimeEpoch !== owner.runtimeEpoch)) return;
      if (existing.agentType !== agentType) return;
      if (runtime.providerSessionId && existing.providerSessionId !== runtime.providerSessionId) return;
    }
    const next: SessionRecord = { ...existing };
    let changed = false;

    if (typeof info.resumeId === 'string' && info.resumeId) {
      if (isClaudeCodeSdkAgentType(agentType) && next.ccSessionId !== info.resumeId) {
        reassignSessionFile(sessionName, next.ccSessionId, info.resumeId);
        next.ccSessionId = info.resumeId;
        changed = true;
      }
      if (agentType === 'codex-sdk' && !isIncognitoSession(next) && next.codexSessionId !== info.resumeId) {
        next.codexSessionId = info.resumeId;
        changed = true;
      }
      if (!isIncognitoSession(next) && usesProviderResumeId(agentType) && next.providerResumeId !== info.resumeId) {
        next.providerResumeId = info.resumeId;
        changed = true;
      }
      if (agentType === 'qwen' && next.providerSessionId !== info.resumeId) {
        if (next.providerSessionId) unregisterProviderRoute(next.providerSessionId);
        next.providerSessionId = info.resumeId;
        registerProviderRoute(info.resumeId, sessionName);
        changed = true;
      }
    }
    if (
      !isIncognitoSession(next)
      && typeof info.openCodeStorageOwner === 'string'
      && info.openCodeStorageOwner
      && next.transportConfig?.openCodeStorageOwner !== info.openCodeStorageOwner
    ) {
      next.transportConfig = { ...(next.transportConfig ?? {}), openCodeStorageOwner: info.openCodeStorageOwner };
      changed = true;
    }

    const presetSelectedModelIsAuthoritative = isClaudeCodeSdkAgentType(agentType)
      && !!next.ccPreset
      && !!next.requestedModel;
    let modelChanged = false;
    let confirmedPendingHermesModel: string | undefined;
    if (typeof info.model === 'string' && info.model && !presetSelectedModelIsAuthoritative) {
      const pendingHermesSwitch = agentType === HERMES_AGENT_PROVIDER_ID && next.ccPreset
        && typeof next.transportConfig?.hermesPendingModelSwitch === 'string'
        ? next.transportConfig.hermesPendingModelSwitch
        : undefined;
      if (pendingHermesSwitch && pendingHermesSwitch === info.model) {
        // Bind pending confirmation strictly to current intent & model; finalize atomically in async commit.
        confirmedPendingHermesModel = info.model;
      } else {
        if (pendingHermesSwitch) {
          next.transportConfig = withoutHermesPendingModelSwitch(next.transportConfig);
          if (!next.transportConfig) delete next.transportConfig;
          changed = true;
        }
        if (next.activeModel !== info.model) {
          next.activeModel = info.model;
          changed = true;
          modelChanged = true;
        }
        if (next.modelDisplay !== info.model) {
          next.modelDisplay = info.model;
          changed = true;
          modelChanged = true;
        }
      }
    }

    if (typeof info.planLabel === 'string' && info.planLabel && next.planLabel !== info.planLabel) {
      next.planLabel = info.planLabel;
      changed = true;
    }

    // For claude-code-sdk the proactive /api/oauth/usage quota (5h + weekly) is the
    // source of truth when available; the rate_limit_event quota carried in `info`
    // is 5h-only while healthy and must NOT clobber the richer 7d picture (mirrors
    // the Option-B override in buildSessionList). This handler's emitSessionPersist
    // broadcasts to the web in real time, so without this the 7d line flickers away
    // on every rate_limit_event. Fall back to `info` (Option A) only when no
    // proactive snapshot with a weekly window exists.
    let effQuotaLabel = info.quotaLabel;
    let effQuotaMeta = info.quotaMeta;
    if (agentType === 'claude-code-sdk') {
      const proactive = peekClaudeUsageQuotaCached();
      if (proactive?.quotaMeta?.secondary) {
        effQuotaLabel = proactive.quotaLabel;
        effQuotaMeta = proactive.quotaMeta;
      }
    } else if (agentType === 'agy-sdk') {
      const proactive = peekAgyUsageQuotaCached();
      if (proactive?.quotaMeta?.groups?.length) {
        effQuotaLabel = proactive.quotaLabel;
        effQuotaMeta = proactive.quotaMeta;
      }
    } else if (agentType === 'grok-sdk') {
      const proactive = peekGrokUsageQuotaCached();
      if (proactive?.quotaMeta) {
        effQuotaLabel = proactive.quotaLabel;
        effQuotaMeta = proactive.quotaMeta;
      }
    } else if (agentType === 'muse-code-sdk') {
      const proactive = peekMuseUsageQuotaCached();
      if (proactive?.quotaMeta) {
        effQuotaLabel = proactive.quotaLabel;
        effQuotaMeta = proactive.quotaMeta;
      }
    }

    if (typeof effQuotaLabel === 'string' && effQuotaLabel && next.quotaLabel !== effQuotaLabel) {
      next.quotaLabel = effQuotaLabel;
      changed = true;
    }

    if (typeof info.quotaUsageLabel === 'string' && info.quotaUsageLabel && next.quotaUsageLabel !== info.quotaUsageLabel) {
      next.quotaUsageLabel = info.quotaUsageLabel;
      changed = true;
    }

    if (effQuotaMeta !== undefined) {
      const nextQuotaPruned = pruneExpiredProviderQuotaMeta(effQuotaMeta).hadExpiredWindows ? true : undefined;
      if (!providerQuotaMetaEquals(next.quotaMeta, effQuotaMeta) || Boolean(next.quotaPruned) !== Boolean(nextQuotaPruned)) {
        next.quotaMeta = effQuotaMeta;
        next.quotaPruned = nextQuotaPruned;
        changed = true;
      }
    }

    // THE CANONICAL LIMIT VERDICT, MERGED INTO THE SAME RECORD WE PERSIST.
    //
    // This MUST fold into `next`. `next` was snapshotted from the stored record
    // at the top of this function, and the `upsertSession(next)` below writes
    // it back whole -- so mutating the store separately here and letting the
    // upsert follow would revert the limit we just recorded. That is not a
    // theoretical ordering nit: Claude emits `quotaMeta` and `limitSignal` on
    // the SAME `SessionInfoUpdate`, so the quota field guarantees `changed` is
    // true and the very event reporting a refusal is the one whose write erases
    // it. The store held the correct value for a moment, which is why nothing
    // downstream noticed.
    //
    // `mergeProviderLimitSignal` shares its decision with the store's own
    // mutator, so there is still exactly one rule for when a limit may be set
    // or cleared. It reports whether the record actually changed, so a caller
    // can notify once rather than on every repeated rate-limit event.
    if (info.limitSignal && mergeProviderLimitSignal(next, info.limitSignal)) {
      changed = true;
    }

    if (typeof info.effort === 'string' && next.effort !== info.effort) {
      next.effort = info.effort;
      changed = true;
    }

    if (typeof info.serviceTier === 'string' && next.serviceTier !== info.serviceTier) {
      next.serviceTier = info.serviceTier;
      changed = true;
    }

    changed = mergeSessionContextBootstrap(next, info) || changed;

    if (!changed && !confirmedPendingHermesModel) return;
    if (changed) {
      upsertSession(next);
      const persisted = getSession(sessionName) ?? next;
      persistence?.onPersisted?.(persisted);
      emitSessionPersist(persisted, sessionName);
      if (modelChanged) {
        _onSessionInfoModelSync?.(sessionName);
      }
    }
    if (confirmedPendingHermesModel) {
      const expectedRecord = getSession(sessionName) ?? next;
      const expectedRevision = runtime.modelIntentRevision;
      if (expectedRecord.requestedModel === confirmedPendingHermesModel) {
        const confirmPromise = finalizeConfirmedHermesModelSwitch(
          sessionName,
          runtime,
          confirmedPendingHermesModel,
          expectedRecord,
          expectedRevision,
          info.hermesRouteSnapshot,
          persistence,
        );
        runtime.setPendingModelConfirmPromise(confirmPromise);
      }
    }
  };
  return () => latestInfo ? { ...latestInfo } : undefined;
}

/** providerSessionId → IM.codes sessionName routing map */
const providerRouting = new Map<string, string>();

/**
 * providerSessionIds that belong to **out-of-band callers** (e.g.
 * `supervision-broker`, `summary-compressor`) which drive the provider
 * directly and attach their own `onComplete`/`onError` listeners filtered
 * by sid. Their deltas must be silently dropped by `transport-relay`
 * rather than warn-logged per-delta, because there's no IM.codes
 * user-facing session to relay them to. Caller owns mark/unmark lifecycle.
 */
const ephemeralProviderSids = new Set<string>();

/** Register a provider session ID → IM.codes session name route. */
export function registerProviderRoute(providerSessionId: string, sessionName: string): void {
  providerRouting.set(providerSessionId, sessionName);
}

/** Unregister a provider session ID route. */
export function unregisterProviderRoute(providerSessionId: string): void {
  providerRouting.delete(providerSessionId);
}

/**
 * Mark a providerSessionId as belonging to an ephemeral out-of-band caller
 * (supervision decision, summary compression, etc.). `transport-relay`
 * will drop this sid's deltas silently instead of warning. The caller is
 * responsible for calling `unmarkEphemeralProviderSid` when the session
 * ends (typically in a finally block alongside `provider.endSession`).
 */
export function markEphemeralProviderSid(providerSessionId: string): void {
  ephemeralProviderSids.add(providerSessionId);
}

/** Release an ephemeral providerSessionId marking. Idempotent. */
export function unmarkEphemeralProviderSid(providerSessionId: string): void {
  ephemeralProviderSids.delete(providerSessionId);
}

/** Is this providerSessionId a known ephemeral/out-of-band sid? */
export function isEphemeralProviderSid(providerSessionId: string): boolean {
  return ephemeralProviderSids.has(providerSessionId);
}

/** Resolve a provider session ID to an IM.codes session name. */
export function resolveSessionName(providerSessionId: string): string | undefined {
  return providerRouting.get(providerSessionId);
}

/** Check if a providerSessionId is already bound (for uniqueness enforcement). */
export function isProviderSessionBound(providerSessionId: string): boolean {
  return providerRouting.has(providerSessionId);
}

/** Rebuild providerRouting from persisted sessions (call on daemon startup, before connectProvider). */
export function rebuildProviderRoutes(): void {
  const all = storeSessions();
  let count = 0;
  for (const s of all) {
    if (s.runtimeType === 'transport' && s.providerSessionId) {
      providerRouting.set(s.providerSessionId, s.name);
      count++;
    }
  }
  if (count > 0) logger.info({ count }, 'Rebuilt provider routing from stored sessions');
}

/** Get the transport runtime for a session (if it is a transport session). */
export function getTransportRuntime(name: string): TransportSessionRuntime | undefined {
  return transportRuntimes.get(name);
}

/** Scrub ephemeral in-memory turn grants from all active/queued transport runtimes on link drop. */
export function scrubTransportRuntimeTurnAuthorities(): void {
  for (const runtime of transportRuntimes.values()) {
    runtime.scrubTurnAuthorities();
  }
}

/** Scrub a single evicted owner turn grant from transport runtimes belonging to one root tree. */
export function scrubTransportRuntimeOwnerAuthorityForTree(
  rootSessionName: string,
  usedAuthority: string,
): void {
  for (const [sessionName, runtime] of transportRuntimes.entries()) {
    if (resolveDaemonRootSessionName(sessionName) !== rootSessionName) continue;
    runtime.scrubMatchingOwnerAuthority(usedAuthority);
  }
}

/**
 * Clear stale `AUTH_FAILED` error states on idle/error transport runtimes for
 * the given provider after login succeeded, returning them to `idle` without
 * disturbing busy or healthy sessions.
 */
export function clearAuthFailedTransportRuntimes(
  agentId: string,
  opts?: { providerAuthRefreshed?: boolean },
): number {
  let cleared = 0;
  for (const runtime of transportRuntimes.values()) {
    if (runtime.providerId !== agentId) continue;
    if (runtime.clearAuthFailedState(opts)) cleared += 1;
  }
  return cleared;
}

function hasResolverExport(name: string): boolean {
  return Object.keys(identityResolver).includes(name);
}

function stripSessionRuntimeFieldsForMockedFallback(session: IdentitySessionRef): IdentitySessionRef {
  return {
    name: session.name,
    ...(session.projectName !== undefined ? { projectName: session.projectName } : {}),
    ...(session.contextNamespace !== undefined ? { contextNamespace: session.contextNamespace } : {}),
    ...(session.pairTaskId !== undefined ? { pairTaskId: session.pairTaskId } : {}),
  };
}

async function resolveIdentityWithGuard(
  session: IdentitySessionRef,
  explicitPrompt?: string,
): Promise<{
  prompt: string | undefined;
  plainPrompt: string | undefined;
  snapshot: IdentityAuthorizationSnapshot | null;
}> {
  if (explicitPrompt !== undefined) {
    if (hasResolverExport('filterIdentityPromptForSessionWithSnapshotAsync')
      && typeof identityResolver.filterIdentityPromptForSessionWithSnapshotAsync === 'function') {
      const res = await identityResolver.filterIdentityPromptForSessionWithSnapshotAsync(explicitPrompt, session);
      return { prompt: res.prompt, plainPrompt: res.plainPrompt, snapshot: res.snapshot };
    }
    if (hasResolverExport('filterIdentityPromptForSessionAsync')
      && typeof identityResolver.filterIdentityPromptForSessionAsync === 'function') {
      const prompt = await identityResolver.filterIdentityPromptForSessionAsync(explicitPrompt, stripSessionRuntimeFieldsForMockedFallback(session));
      return {
        prompt,
        plainPrompt: baselineExplicitIdentity(explicitPrompt, session),
        snapshot: null,
      };
    }
    return { prompt: explicitPrompt, plainPrompt: explicitPrompt, snapshot: null };
  }
  if (hasResolverExport('resolveEffectiveIdentityPromptWithSnapshot')
    && typeof identityResolver.resolveEffectiveIdentityPromptWithSnapshot === 'function') {
    const res = await identityResolver.resolveEffectiveIdentityPromptWithSnapshot(session);
    return { prompt: res.prompt, plainPrompt: res.plainPrompt, snapshot: res.snapshot };
  }
  const prompt = await identityResolver.resolveEffectiveIdentityPrompt(stripSessionRuntimeFieldsForMockedFallback(session));
  return {
    prompt,
    plainPrompt: prompt,
    snapshot: null,
  };
}

function enforceIdentityAuthorizationBeforeApply(
  promptOrResolved: string | { prompt?: string; plainPrompt?: string } | undefined,
  snapshot: IdentityAuthorizationSnapshot | null,
  liveTarget?: identityResolver.LiveSessionBindingTarget,
): string | undefined {
  const prompt = typeof promptOrResolved === 'string' ? promptOrResolved : promptOrResolved?.prompt;
  if (!prompt) return undefined;
  if (hasResolverExport('materializeSessionIdentityPrompt')
    && typeof identityResolver.materializeSessionIdentityPrompt === 'function') {
    return identityResolver.materializeSessionIdentityPrompt(promptOrResolved, snapshot, liveTarget);
  }
  if (snapshot
    && hasResolverExport('enforceCurrentAuthorizationOnPrompt')
    && typeof identityResolver.enforceCurrentAuthorizationOnPrompt === 'function') {
    return identityResolver.enforceCurrentAuthorizationOnPrompt(promptOrResolved, snapshot);
  }
  if (typeof promptOrResolved !== 'string' && promptOrResolved?.plainPrompt !== undefined) {
    return promptOrResolved.plainPrompt.trim() || undefined;
  }
  return prompt;
}

function baselineExplicitIdentity(
  explicitPrompt: string | undefined,
  session: IdentitySessionRef,
): string | undefined {
  if (!explicitPrompt) return undefined;
  if (hasResolverExport('filterIdentityPromptForSession')
    && typeof identityResolver.filterIdentityPromptForSession === 'function') {
    return identityResolver.filterIdentityPromptForSession(explicitPrompt, session);
  }
  return explicitPrompt;
}

/** Persist and apply one fully-resolved identity contract without replacing history. */
export function applyEffectiveSessionIdentity(
  sessionName: string,
  identityPrompt: string | undefined,
  options: { refresh?: boolean; plainPrompt?: string; authorizationSnapshot?: IdentityAuthorizationSnapshot | null } = {},
): { applied: boolean; runtimeType?: 'process' | 'transport'; refreshPending?: boolean } {
  const record = getSession(sessionName);
  if (!record) return { applied: false };
  const runtime = transportRuntimes.get(sessionName);
  const liveTarget: identityResolver.LiveSessionBindingTarget = {
    sessionName,
    sessionInstanceId: record.sessionInstanceId,
    runtimeEpoch: record.runtimeEpoch,
    state: record.state,
    ...(runtime ? { runtime } : {}),
  };
  const fallbackPlainPrompt = 'plainPrompt' in options
    ? options.plainPrompt
    : baselineExplicitIdentity(identityPrompt, record);
  const guarded = enforceIdentityAuthorizationBeforeApply(
    { prompt: identityPrompt, plainPrompt: fallbackPlainPrompt },
    options.authorizationSnapshot ?? null,
    liveTarget,
  );
  const normalized = guarded?.trim() || undefined;
  const usedProtected = Boolean(
    options.authorizationSnapshot?.targetBinding
    && normalized
    && normalized === identityPrompt?.trim()
    && fallbackPlainPrompt !== normalized,
  );
  // The text is not stored: the record keeps only the digest that says which identity this session runs with.
  upsertSession({ ...record, appliedIdentityHash: identityPromptHash(normalized), updatedAt: Date.now() });
  if (hasResolverExport('recordAppliedSessionIdentityProof')
    && typeof identityResolver.recordAppliedSessionIdentityProof === 'function') {
    identityResolver.recordAppliedSessionIdentityProof(sessionName, usedProtected ? (options.authorizationSnapshot ?? null) : null);
  }
  if (!runtime) {
    return { applied: true, runtimeType: 'process', refreshPending: true };
  }
  runtime.setIdentityPrompt(
    options.authorizationSnapshot !== undefined || options.plainPrompt !== undefined
      ? {
          prompt: normalized,
          plainPrompt: options.plainPrompt,
          snapshot: usedProtected ? (options.authorizationSnapshot ?? null) : null,
        }
      : normalized,
  );
  if (options.refresh !== false) runtime.refreshIdentityPrompt();
  return { applied: true, runtimeType: 'transport', refreshPending: false };
}

type RestoreOpenToolCall = {
  id: string;
  tool?: string;
  activityGeneration?: ActivityGenerationLike;
};

type RestoreOpenSdkSubagentCall = RestoreOpenToolCall & {
  detail: SdkSubagentDetail;
  key: string;
  turnId?: string;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readTransportToolCallId(event: Record<string, unknown>): string | null {
  for (const key of ['toolCallId', 'toolUseId', 'callId', 'id']) {
    const value = event[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

async function reconcileTransportRestoreOrphanTools(sessionName: string, runtime: TransportSessionRuntime): Promise<number> {
  let events: Record<string, unknown>[] = [];
  try {
    events = await replayTransportHistory(sessionName);
  } catch (err) {
    logger.warn({ err, sessionName }, 'transport restore orphan reconcile could not read transport history');
    return 0;
  }
  if (events.length === 0) return 0;

  const openTools = new Map<string, RestoreOpenToolCall>();
  for (const event of events) {
    if (event.type !== 'tool.call' && event.type !== 'tool.result') continue;
    const id = readTransportToolCallId(event);
    if (!id) continue;
    if (event.type === 'tool.call') {
      openTools.set(id, {
        id,
        ...(typeof event.tool === 'string' && event.tool.trim() ? { tool: event.tool.trim() } : {}),
        ...(event.activityGeneration !== undefined ? { activityGeneration: event.activityGeneration as ActivityGenerationLike } : {}),
      });
    } else {
      openTools.delete(id);
    }
  }
  if (openTools.size === 0) return 0;

  const fallbackActivityGeneration = runtime.getDiagnosticSnapshot().activityGeneration;
  let closed = 0;
  for (const tool of openTools.values()) {
    const activityGeneration = tool.activityGeneration ?? fallbackActivityGeneration;
    const metadata = buildCodexLifecycleTerminalMetadata({
      sessionId: sessionName,
      terminalStatus: 'stale',
      terminalReason: 'daemon_restart_orphan',
      activityGeneration,
      toolCallId: tool.id,
      synthetic: true,
      source: 'daemon_synthetic',
      decisionReason: 'restore_reconnect_orphan_reconcile',
    });
    const payload: Record<string, unknown> = {
      toolCallId: tool.id,
      ...(tool.tool ? { tool: tool.tool } : {}),
      ...metadata,
    };
    timelineEmitter.emit(sessionName, 'tool.result', payload, {
      source: 'daemon',
      confidence: 'high',
      eventId: metadata.idempotencyKey,
    });
    await appendTransportEvent(sessionName, {
      type: 'tool.result',
      sessionId: sessionName,
      ...payload,
    });
    closed++;
  }
  logger.info({ sessionName, closed }, 'transport restore reconciled orphan tool calls');
  return closed;
}

async function reconcileTimelineRestoreOrphanSdkSubagents(sessionName: string, runtime: TransportSessionRuntime): Promise<number> {
  let events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  try {
    const timelineEvents = await timelineStore.readByTypesPreferred(sessionName, ['tool.call', 'tool.result'], {
      limit: TRANSPORT_RESTORE_SDK_SUBAGENT_SCAN_LIMIT,
    });
    events = timelineEvents.map((event) => ({ type: event.type, payload: event.payload }));
  } catch (err) {
    logger.warn({ err, sessionName }, 'transport restore sdk orphan reconcile could not read timeline history');
    return 0;
  }
  if (events.length === 0) return 0;

  const openSdk = new Map<string, RestoreOpenSdkSubagentCall>();
  for (const event of events) {
    const payload = record(event.payload);
    if (!payload) continue;
    const parsed = parseSdkSubagentDetail(payload.detail);
    if (parsed.kind !== 'ok') continue;
    const id = readTransportToolCallId(payload);
    if (!id) continue;
    const key = parsed.detail.meta.canonicalKey || id;
    if (event.type === 'tool.call' && parsed.detail.meta.active && !parsed.detail.meta.terminal) {
      openSdk.set(key, {
        key,
        id,
        detail: parsed.detail,
        ...(typeof payload.tool === 'string' && payload.tool.trim() ? { tool: payload.tool.trim() } : {}),
        ...(payload.activityGeneration !== undefined ? { activityGeneration: payload.activityGeneration as ActivityGenerationLike } : {}),
        ...(typeof payload.turnId === 'string' && payload.turnId.trim() ? { turnId: payload.turnId.trim() } : {}),
      });
    } else if (event.type === 'tool.result' || parsed.detail.meta.terminal) {
      openSdk.delete(key);
      openSdk.delete(id);
    }
  }
  if (openSdk.size === 0) return 0;

  const fallbackActivityGeneration = runtime.getDiagnosticSnapshot().activityGeneration;
  let closed = 0;
  for (const tool of openSdk.values()) {
    const staleDetail = buildSdkSubagentSafeDetail({
      ...tool.detail,
      output: tool.detail.output ?? 'stale after daemon restart',
      meta: {
        ...tool.detail.meta,
        normalizedStatus: SDK_SUBAGENT_STATUS.STALE,
        rawStatus: 'daemon_restart_orphan',
        active: false,
        terminal: true,
        diagnosticCode: SDK_SUBAGENT_DIAGNOSTIC.STALE_WITHOUT_TERMINAL,
        ...(typeof tool.detail.meta.runningChildCount === 'number' ? { runningChildCount: 0 } : {}),
      },
    }, { allowRaw: false, sessionId: sessionName });
    const itemKind = staleDetail.meta.providerKind === SDK_SUBAGENT_PROVIDER_KINDS.CODEX_COLLAB_AGENT
      ? 'codex_collaboration'
      : 'sdk_subagent';
    const metadata = buildCodexLifecycleTerminalMetadata({
      sessionId: sessionName,
      terminalStatus: 'stale',
      terminalReason: 'daemon_restart_orphan',
      activityGeneration: tool.activityGeneration ?? fallbackActivityGeneration,
      toolCallId: tool.id,
      ...(tool.turnId ? { turnId: tool.turnId } : {}),
      itemKind,
      synthetic: true,
      source: 'daemon_synthetic',
      decisionReason: 'restore_reconnect_orphan_reconcile',
    });
    timelineEmitter.emit(sessionName, 'tool.result', {
      toolCallId: tool.id,
      ...(tool.tool ? { tool: tool.tool } : {}),
      ...metadata,
      output: staleDetail.output,
      detail: staleDetail,
    }, {
      source: 'daemon',
      confidence: 'high',
      eventId: `transport-tool:${sessionName}:${tool.id}:restore-orphan-result`,
      hidden: true,
    });
    closed += 1;
  }
  logger.info({ sessionName, closed }, 'transport restore reconciled orphan sdk sub-agent rows');
  return closed;
}

/**
 * Restore transport session runtimes for a specific provider.
 * Called after provider auto-reconnect succeeds (restoreFromStore runs before provider connects).
 * Skips sessions that already have a runtime (rebuilt by oc-session-sync).
 */
const transportSessionRestoreInFlight = new Map<string, Promise<void>>();

function healPersistedAgySessionModel(record: SessionRecord): SessionRecord {
  if (!isStoredTransportSession(record)
    || (record.providerId ?? record.agentType) !== AGY_SDK_PROVIDER_ID
    || isIncognitoSession(record)
    || transportRuntimes.has(record.name)) {
    return record;
  }
  const explicitModel = sanitizeAgyStartupModel(record.requestedModel);
  const targetActiveModel = explicitModel ?? AGY_DEFAULT_MODEL_ID;
  if (record.requestedModel === explicitModel
    && record.activeModel === targetActiveModel
    && record.modelDisplay === targetActiveModel) {
    return record;
  }
  const healed: SessionRecord = {
    ...record,
    requestedModel: explicitModel,
    activeModel: targetActiveModel,
    modelDisplay: targetActiveModel,
  };
  upsertSession(healed);
  const persisted = getSession(healed.name) ?? healed;
  emitSessionPersist(persisted, healed.name);
  return persisted;
}

export interface TransportRestoreOutcome {
  status: 'bound' | 'definitive_unbound' | 'transient_failure' | 'stale_authority';
  sessionInstanceId?: string;
  fingerprint: string;
  reason?: TransportRestoreUnboundReason;
}

const restoreInFlightOutcomes = new WeakMap<Promise<void>, TransportRestoreOutcome>();

export async function restoreTransportSessions(
  providerId: string,
  options: {
    onlyWithPendingResend?: boolean;
    sessionName?: string;
    concurrency?: number;
    interSessionDelayMs?: number;
    /** Wait for the event loop to be healthy between two restores (the delay is then only the minimum gap). */
    paceByEventLoopHealth?: boolean;
    /** Internal: per-session restore disposition reported for exact authority/transient gating. */
    outcomes?: Map<string, TransportRestoreOutcome>;
  } = {},
): Promise<void> {
  // Only the daemon owns transport runtimes. A helper process (MCP server, CLI)
  // that restored them would open its own provider connection and drain the
  // daemon's durable resend queue, racing the real owner.
  if (isNonDaemonProcess()) {
    logger.warn({ providerId, sessionName: options.sessionName }, 'restoreTransportSessions refused: this process is not the daemon');
    return;
  }
  if (providerId === AGY_SDK_PROVIDER_ID) {
    for (const record of storeSessions()) {
      if (options.sessionName && record.name !== options.sessionName) continue;
      healPersistedAgySessionModel(record);
    }
  }
  const all = storeSessions();
  const qwenRuntime = providerId === 'qwen' ? await getQwenRuntimeConfig().catch(() => null) : null;
  const remoteSessionsByDirectory = new Map<string, Promise<RemoteSessionInfo[]>>();
  const restoreConcurrency = Number.isFinite(options.concurrency) && (options.concurrency ?? 0) >= 1
    ? Math.trunc(options.concurrency!)
    : TRANSPORT_RESTORE_CONCURRENCY;
  // One restore waits for event-loop health for at most this long in all (then only the floor between sessions applies).
  const restorePaceBudget = options.paceByEventLoopHealth === true ? { leftMs: RESTORE_PACING_TOTAL_WAIT_BUDGET_MS } : undefined;
  const restoreInterSessionDelayMs = Number.isFinite(options.interSessionDelayMs) && (options.interSessionDelayMs ?? -1) >= 0
    ? Math.trunc(options.interSessionDelayMs!)
    : TRANSPORT_RESTORE_INTER_SESSION_DELAY_MS;
  // Restore with BOUNDED CONCURRENCY rather than one-at-a-time. Each session's
  // restore is ~1s of mostly-I/O wait (context bootstrap has a 2.5s timeout +
  // the provider's resume RPC), so a sequential loop over ~30 transport
  // sessions takes ~30s of wall-clock before they are usable again after a
  // daemon restart / reconnect. A few in flight overlaps those waits and cuts
  // it to a few seconds. Safe to parallelize: runtime.initialize mutates only
  // its own instance; the codex/cc app-server RPC layer is id-correlated
  // (concurrent requests don't cross-talk) and createSession does not spawn a
  // process; node:sqlite is synchronous so memory/context reads serialise on
  // the main thread anyway; every store write is keyed by session name.
  type Restorable = SessionRecord & { providerId: string; providerSessionId?: string };
  type RestoreAuthority = {
    agyNativeSessionState: string;
    sessionInstanceId: string;
    createdAt: number;
    runtimeEpoch: string;
    providerId: string;
    agentType: string;
    providerSessionId: string;
    providerResumeId: string;
    projectDirectory: string;
    label: string;
    requestedModel: string;
    qwenModel: string;
    ccPreset: string;
    effort: string;
    description: string;
    qwenFreshOnResume: boolean;
    transportConfig: string;
  };
  const buildRestoreAuthority = (record: SessionRecord): RestoreAuthority => ({
    agyNativeSessionState: record.agyNativeSessionState ?? '',
    sessionInstanceId: record.sessionInstanceId?.trim() ?? '',
    createdAt: record.createdAt,
    runtimeEpoch: record.runtimeEpoch?.trim() ?? '',
    providerId: record.providerId ?? record.agentType,
    agentType: record.agentType,
    providerSessionId: record.providerSessionId?.trim() ?? '',
    providerResumeId: record.providerResumeId?.trim() ?? '',
    projectDirectory: canonicalizeTransportCwd(record.projectDir) ?? '',
    label: record.label?.trim() ?? '',
    requestedModel: record.requestedModel?.trim() ?? '',
    qwenModel: record.qwenModel?.trim() ?? '',
    ccPreset: record.ccPreset?.trim() ?? '',
    effort: record.effort?.trim() ?? '',
    description: record.description ?? '',
    qwenFreshOnResume: record.qwenFreshOnResume === true,
    transportConfig: JSON.stringify(record.transportConfig ?? null),
  });
  const matchesRestoreAuthority = (
    current: SessionRecord,
    expected: RestoreAuthority,
  ): boolean => {
    const actual = buildRestoreAuthority(current);
    const sameLogicalInstance = expected.sessionInstanceId
      ? actual.sessionInstanceId === expected.sessionInstanceId
      : !actual.sessionInstanceId && actual.createdAt === expected.createdAt;
    return sameLogicalInstance
      && actual.runtimeEpoch === expected.runtimeEpoch
      && actual.providerId === expected.providerId
      && actual.agentType === expected.agentType
      && actual.providerSessionId === expected.providerSessionId
      && actual.providerResumeId === expected.providerResumeId
      && actual.agyNativeSessionState === expected.agyNativeSessionState
      && actual.projectDirectory === expected.projectDirectory
      && actual.label === expected.label
      && actual.requestedModel === expected.requestedModel
      && actual.qwenModel === expected.qwenModel
      && actual.ccPreset === expected.ccPreset
      && actual.effort === expected.effort
      && actual.description === expected.description
      && actual.qwenFreshOnResume === expected.qwenFreshOnResume
      && actual.transportConfig === expected.transportConfig;
  };
  const matchesRestoreRuntimeIdentity = (
    current: SessionRecord,
    expected: RestoreAuthority,
  ): boolean => {
    const actual = buildRestoreAuthority(current);
    const sameLogicalInstance = expected.sessionInstanceId
      ? actual.sessionInstanceId === expected.sessionInstanceId
      : !actual.sessionInstanceId && actual.createdAt === expected.createdAt;
    return sameLogicalInstance
      && actual.runtimeEpoch === expected.runtimeEpoch
      && actual.providerId === expected.providerId
      && actual.agentType === expected.agentType
      && actual.providerSessionId === expected.providerSessionId
      && actual.projectDirectory === expected.projectDirectory;
  };
  const pending = all.filter((s) =>
    isStoredTransportSession(s)
    && !isIncognitoSession(s)
    && (s.providerId ?? s.agentType) === providerId
    && (!!s.providerSessionId || (!!options.sessionName && providerId === AGY_SDK_PROVIDER_ID))
    && (!options.sessionName || s.name === options.sessionName)
    && (!options.onlyWithPendingResend
      || getResendCount(s.name) > 0
      || hasDurableTransportQueueEntries(s.name)
      || hasPendingRestartContinuation(s.name)),
  ).map((s) => ({ ...s, providerId, providerSessionId: s.providerSessionId } as Restorable));
  // A permanent-by-construction failure (see transport-restore-backoff.ts):
  // recorded so on-demand callers stop retrying it every few seconds, and
  // warned once per backoff step rather than once per attempt.
  const restoreOne = async (
    s: Restorable,
    index: number,
    recordOutcome?: (outcome: TransportRestoreOutcome) => void,
  ): Promise<void> => {
    let sessionOutcome: TransportRestoreOutcome = {
      status: 'transient_failure',
      sessionInstanceId: s.sessionInstanceId?.trim(),
      fingerprint: transportRestoreFingerprint(s),
    };
    const setOutcome = (next: TransportRestoreOutcome): void => {
      sessionOutcome = next;
    };
    const noteUnboundRestore = (
      target: Restorable,
      reason: TransportRestoreUnboundReason,
      message: string,
      extraLog: Record<string, unknown> = {},
    ): void => {
      const current = getSession(target.name);
      if (!current) {
        setOutcome({
          status: 'stale_authority',
          sessionInstanceId: target.sessionInstanceId?.trim(),
          fingerprint: transportRestoreFingerprint(target),
        });
        return;
      }
      const fingerprint = transportRestoreFingerprint(current);
      setOutcome({
        status: 'definitive_unbound',
        sessionInstanceId: current.sessionInstanceId?.trim(),
        fingerprint,
        reason,
      });
      const note = noteTransportRestoreUnbound(target.name, target.providerId, fingerprint, reason);
      if (!note.logNow) return;
      logger.warn({
        session: target.name,
        providerId: target.providerId,
        backoffStep: note.attempts,
        nextRetryInMs: note.retryInMs,
        ...extraLog,
      }, message);
    };
    let expectedAuthority = buildRestoreAuthority(s);
    let restoreCommitted = false;
    let providerRestoreDirectory: string | undefined;
    const refreshRestoreAuthority = (record: SessionRecord): void => {
      expectedAuthority = buildRestoreAuthority(record);
    };
    const rejectStaleRestoreInstance = (stage: string): boolean => {
      const current = getSession(s.name);
      const pendingRestore = transportSessionRestoreInFlight.get(s.name);
      if (current && matchesRestoreAuthority(current, expectedAuthority)
        && !(s.providerId === AGY_SDK_PROVIDER_ID && pendingRestore && cancelledTransportStarts.has(pendingRestore))) return false;
      setOutcome({
        status: 'stale_authority',
        sessionInstanceId: current?.sessionInstanceId?.trim(),
        fingerprint: transportRestoreFingerprint(current ?? s),
      });
      logger.warn({
        session: s.name,
        providerId: s.providerId,
        stage,
      }, 'Transport restore stopped because the session authority changed');
      return true;
    };
    try {
    await pauseBetweenTransportRestores(index, restoreInterSessionDelayMs, restorePaceBudget);
    if (rejectStaleRestoreInstance('restore_start')) return;
    const latestPersistedResumeId = getSession(s.name)?.providerResumeId?.trim()
      || s.providerResumeId?.trim();
    if (latestPersistedResumeId) {
      const owners = storedProviderResumeIdOwners(s.providerId, latestPersistedResumeId);
      if (owners.length !== 1 || owners[0] !== s.name) {
        noteUnboundRestore(
          s,
          'conflicting_resume_owner',
          'Transport restore refused a provider resume id owned by multiple local sessions',
          { conflictingSessions: owners },
        );
        return;
      }
      s.providerResumeId = latestPersistedResumeId;
    }
    const existingRuntime = transportRuntimes.get(s.name);
    if (existingRuntime?.providerSessionId) {
      const currentExisting = getSession(s.name);
      const sameOwner = currentExisting && (
        s.sessionInstanceId
          ? currentExisting.sessionInstanceId === s.sessionInstanceId
          : !currentExisting.sessionInstanceId && currentExisting.createdAt === s.createdAt
      );
      setOutcome({
        status: sameOwner ? 'bound' : 'stale_authority',
        sessionInstanceId: currentExisting?.sessionInstanceId?.trim(),
        fingerprint: transportRestoreFingerprint(currentExisting ?? s),
      });
      return; // already rebuilt by oc-sync / warm restore
    }
    if (existingRuntime) {
      const preservation = preserveTransportRuntimeQueuesToResend(s.name, existingRuntime);
      if (preservation.preservedCount > 0) {
        logger.info({ sessionName: s.name, ...preservation }, 'preserved unbound transport runtime queues before restore');
      }
      await detachTransportRuntimeSession(s.name, { preserveTransportQueue: preservation.preservedCount > 0 }).catch((err) => {
        logger.warn({ err, session: s.name }, 'Failed to stop unbound transport runtime before restore');
      });
      if (rejectStaleRestoreInstance('after_existing_runtime_stop')) return;
    }
    try {
      const provider = getProvider(s.providerId);
      if (!provider) return;
      const unusedAgy = s.providerId === AGY_SDK_PROVIDER_ID
        && s.agyNativeSessionState === AGY_NATIVE_SESSION_STATE.UNSTARTED;
      if (usesProviderResumeId(s.providerId) && !s.providerResumeId && !unusedAgy) {
        if (!provider.listSessions || provider.canListSessions?.() === false) {
          noteUnboundRestore(s, 'provider_cannot_list_sessions', 'Transport restore requires a durable provider id but the provider cannot list sessions');
          return;
        }
        const directoryScopedListing = usesDirectoryScopedSessionListing(s.providerId);
        const expectedDirectory = directoryScopedListing
          ? canonicalizeTransportCwd(s.projectDir)
          : undefined;
        if (directoryScopedListing && !expectedDirectory?.trim()) {
          noteUnboundRestore(s, 'project_directory_required', 'Transport restore requires a valid project directory for provider session discovery');
          return;
        }
        const queryDirectories: Array<string | undefined> = directoryScopedListing
          ? [...new Set([
            expectedDirectory,
            normalizeTransportCwd(s.projectDir),
          ].filter((directory): directory is string => !!directory))]
          : [undefined];
        const remoteSessions: RemoteSessionInfo[] = [];
        for (const queryDirectory of queryDirectories) {
          const cacheKey = queryDirectory ?? '';
          let listedSessions: RemoteSessionInfo[] | undefined;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            let remoteSessionsPromise = remoteSessionsByDirectory.get(cacheKey);
            if (!remoteSessionsPromise) {
              remoteSessionsPromise = provider.listSessions(
                queryDirectory ? { directory: queryDirectory } : undefined,
              );
              remoteSessionsByDirectory.set(cacheKey, remoteSessionsPromise);
            }
            try {
              listedSessions = await remoteSessionsPromise;
              break;
            } catch (error) {
              if (remoteSessionsByDirectory.get(cacheKey) === remoteSessionsPromise) {
                remoteSessionsByDirectory.delete(cacheKey);
              }
              if (attempt === 1) throw error;
            }
          }
          if (listedSessions) remoteSessions.push(...listedSessions);
        }
        if (rejectStaleRestoreInstance('after_provider_session_list')) return;
        const recoveredResumeId = findLegacyProviderResumeId(
          s,
          remoteSessions,
          expectedDirectory,
        );
        if (!recoveredResumeId) {
          if (s.providerId === AGY_SDK_PROVIDER_ID) {
            noteUnboundRestore(
              s,
              'legacy_session_unidentifiable',
              'Transport restore could not identify one exact legacy provider session; refusing to start a fresh conversation',
              { label: s.label },
            );
          } else {
            logger.warn({
              session: s.name,
              providerId: s.providerId,
              label: s.label,
            }, 'Transport restore could not identify one exact legacy provider session; refusing to start a fresh conversation');
          }
          return;
        }
        providerRestoreDirectory = remoteSessions.find((session) => (
          session.key === recoveredResumeId
          && canonicalizeTransportCwd(session.directory) === expectedDirectory
        ))?.directory?.trim();
        const current = getSession(s.name);
        if (!current || rejectStaleRestoreInstance('before_provider_resume_reservation')) return;
        const currentResumeId = current.providerResumeId?.trim();
        if (currentResumeId && currentResumeId !== recoveredResumeId) {
          setOutcome({
            status: 'stale_authority',
            sessionInstanceId: current.sessionInstanceId?.trim(),
            fingerprint: transportRestoreFingerprint(current),
          });
          logger.warn({
            session: s.name,
            providerId: s.providerId,
          }, 'Transport restore refused to replace a concurrently persisted provider resume id');
          return;
        }
        if (currentResumeId) {
          const currentOwners = storedProviderResumeIdOwners(s.providerId, currentResumeId);
          if (currentOwners.length !== 1 || currentOwners[0] !== s.name) {
            noteUnboundRestore(
              s,
              'conflicting_resume_owner',
              'Transport restore refused a concurrently persisted provider resume id with conflicting ownership',
              { conflictingSessions: currentOwners },
            );
            return;
          }
        }
        if (!currentResumeId) {
          const legacyClaimants = storeSessions()
            .filter((record) => (
              isStoredTransportSession(record)
              && (record.providerId ?? record.agentType) === s.providerId
              && !record.providerResumeId?.trim()
            ))
            .filter((record) => findLegacyProviderResumeId(
              record,
              remoteSessions,
              usesDirectoryScopedSessionListing(s.providerId)
                ? record.projectDir
                : undefined,
            ) === recoveredResumeId)
            .map((record) => record.name);
          if (legacyClaimants.length !== 1 || legacyClaimants[0] !== s.name) {
            noteUnboundRestore(
              s,
              'conflicting_resume_owner',
              'Transport restore found multiple local legacy sessions claiming one provider conversation',
              { competingSessions: legacyClaimants },
            );
            return;
          }
          const existingOwners = storedProviderResumeIdOwners(s.providerId, recoveredResumeId);
          if (existingOwners.some((owner) => owner !== s.name)) {
            noteUnboundRestore(
              s,
              'conflicting_resume_owner',
              'Transport restore refused a provider conversation already owned by another local session',
              { conflictingSessions: existingOwners },
            );
            return;
          }
          const recoveredRecord = {
            ...current,
            providerResumeId: recoveredResumeId,
            updatedAt: Date.now(),
          };
          upsertSession(recoveredRecord);
          const persistedRecoveredRecord = getSession(s.name) ?? recoveredRecord;
          refreshRestoreAuthority(persistedRecoveredRecord);
          emitSessionPersist(persistedRecoveredRecord, s.name);
        }
        s.providerResumeId = recoveredResumeId;
      }
      let availableQwenModels = s.providerId === 'qwen'
        ? (s.qwenAvailableModels?.length ? s.qwenAvailableModels : (qwenRuntime?.availableModels ?? []))
        : [];
      let requestedTransportModel = s.requestedModel ?? s.qwenModel;
      if (s.providerId === 'codex-sdk') {
        requestedTransportModel = sanitizeCodexSdkStartupModel(requestedTransportModel);
      } else if (isClaudeCodeSdkAgentType(s.providerId) && requestedTransportModel) {
        // Resolve the picker alias (e.g. "fable") to the documented API id before the
        // SDK sees it — symmetric with the model-change path (command-handler) and the
        // codex branch above. Without this, a restored session passed the raw alias and
        // the SDK rejected it ("model (fable) may not exist"). Idempotent for ids.
        requestedTransportModel = normalizeClaudeSdkModelForProvider(requestedTransportModel);
      } else if (s.providerId === AGY_SDK_PROVIDER_ID) {
        requestedTransportModel = sanitizeAgyStartupModel(requestedTransportModel);
      }
      const runtime = new TransportSessionRuntime(
        provider,
        s.name,
        recipientFromSessionRecord(s),
        { sessionCreatedAt: s.createdAt },
      );
      // initialize emits provider-ready before returning. A restore has not
      // won its final authority check at that point, so defer resend drain
      // until the runtime is committed below.
      wireTransportCallbacks(runtime, s.name, { deferProviderReadyDrain: true });
      const getLatestSessionInfo = wireTransportSessionInfo(runtime, s.name, s.agentType, {
        canPersist: (record) => {
          if (s.providerId === AGY_SDK_PROVIDER_ID) {
            const pending = transportSessionRestoreInFlight.get(s.name);
            if ((pending && cancelledTransportStarts.has(pending))
              || (restoreCommitted && transportRuntimes.get(s.name) !== runtime)) return false;
          }
          return restoreCommitted
            ? matchesRestoreRuntimeIdentity(record, expectedAuthority)
            : matchesRestoreAuthority(record, expectedAuthority);
        },
        onPersisted: refreshRestoreAuthority,
      });
      // After cancel, qwenFreshOnResume is set — don't resume the stuck conversation.
      const freshAfterCancel = !!(s.qwenFreshOnResume && s.providerId === 'qwen');
      // A codex session persisted as 'running' is RESUMED, not replaced: a restart
      // during a turn used to discard the whole conversation for a fresh thread.
      // A thread that genuinely cannot continue is handled where that is known --
      // the provider replaces it on an active-writer conflict and on unreadable or
      // never-materialized history -- and the restored runtime still settles idle.
      const freshQoderRestore = s.providerId === 'qoder-sdk';
      const freshOnRestore = freshAfterCancel || freshQoderRestore;
      const needsEphemeralRouteKey = isClaudeCodeSdkAgentType(s.providerId)
        || s.providerId === 'codex-sdk'
        || s.providerId === 'qoder-sdk'
        || usesProviderResumeId(s.providerId);
      const effectiveSessionKey = freshOnRestore || needsEphemeralRouteKey ? randomUUID() : (s.providerSessionId ?? randomUUID());
      const resumeId = isClaudeCodeSdkAgentType(s.providerId)
        ? s.ccSessionId
        : s.providerId === 'codex-sdk'
          ? s.codexSessionId
          : usesProviderResumeId(s.providerId)
            ? s.providerResumeId
            : undefined;
      const preserveStartupMemoryOnRestore = s.startupMemoryInjected === true;
      const preserveCloudDocsOnRestore = !freshOnRestore && s.cloudSkillDocsStartupDelivered === true;
      const preserveCloudDocsEpochOnRestore = preserveCloudDocsOnRestore ? s.cloudSkillDocsDeliveredEpoch : undefined;
      const preserveCloudDocsFingerprintOnRestore = preserveCloudDocsOnRestore ? s.cloudSkillDocsDeliveredFingerprint : undefined;
      const preserveCloudDocsVerifiedAtOnRestore = preserveCloudDocsOnRestore ? s.cloudSkillDocsLastVerifiedAt : undefined;
      const preserveCloudDocsActorKeyOnRestore = preserveCloudDocsOnRestore ? s.cloudSkillDocsDeliveredActorKey : undefined;
      const preserveCloudDocsHadNonEmptyOnRestore = preserveCloudDocsOnRestore ? s.cloudSkillDocsDeliveredHadNonEmpty : undefined;
      const preserveCloudDocsActorStatesOnRestore = preserveCloudDocsOnRestore ? s.cloudSkillDocsActorStates : undefined;
      const preserveCloudDocsSharedHistoryOnRestore = !freshOnRestore && s.cloudSkillDocsSharedHistory === true;
      const preserveCloudDocsPrivateInThreadOnRestore = !freshOnRestore && s.cloudSkillDocsPrivateInThread === true;
      const preserveCloudDocsThreadScopeOnRestore = !freshOnRestore ? s.cloudSkillDocsThreadScope : undefined;
      if (freshQoderRestore) {
        logger.info({
          session: s.name,
          providerId: s.providerId,
          previousProviderSessionId: s.providerSessionId,
        }, 'Qoder SDK durable resume is unproven; restoring with a fresh provider route');
      }
      let extraEnv: Record<string, string> | undefined;
      let systemPrompt: string | undefined;
      let transportSettings: string | Record<string, unknown> | undefined;
      let effectiveRequestedModel = requestedTransportModel;
      let restoredPresetContextWindow = s.presetContextWindow;
      let qwenPresetUsesApiKey = false;
      let availableCodexModels: string[] | undefined;
      let dshLlmConfig: DshLlmConfig | undefined;
      let piLlmConfig: PiLlmConfig | undefined;
      let kimiLlmConfig: KimiLlmConfig | undefined;
      let hermesPresetConfig: HermesPresetConfig | undefined;
      let opencodePresetConfig: OpencodePresetConfig | undefined;
      const boundServerId = await loadBoundServerIdForManagedMcp();
      const capabilityOwnerId = boundServerId ? getAuthenticatedCapabilityOwner(boundServerId) : undefined;
      const resolveRuntimeContextBootstrap = (
        onNamespaceResolved?: (stage: TransportContextNamespaceStage) => void,
        refreshOpts?: { cloudSkillDocsAlreadyDelivered?: boolean; startupMemoryAlreadyInjected?: boolean },
      ) => {
        const liveSession = getSession(s.name);
        return resolveTransportContextBootstrap({
          projectDir: s.projectDir,
          sessionId: s.name,
          providerId: provider.id,
          serverId: boundServerId,
          trustedOwnerId: capabilityOwnerId,
          transportConfig: liveSession?.transportConfig ?? s.transportConfig ?? {},
          startupMemoryAlreadyInjected: refreshOpts?.startupMemoryAlreadyInjected === true || preserveStartupMemoryOnRestore,
          cloudSkillDocsAlreadyDelivered: refreshOpts?.cloudSkillDocsAlreadyDelivered === true
            || (!freshOnRestore && (liveSession?.cloudSkillDocsStartupDelivered === true || preserveCloudDocsOnRestore)),
          actorHistoryIsolated: provider.capabilities?.actorHistoryIsolation === true,
          ...(onNamespaceResolved ? { onNamespaceResolved } : {}),
        });
      };
      const { bootstrap: contextBootstrap, deferred: deferredContextBootstrap } = await resolveLaunchContextBootstrap(s.name, resolveRuntimeContextBootstrap);
      runtime.setContextBootstrapResolver((refreshOpts) => resolveRuntimeContextBootstrap(undefined, refreshOpts));
      if (deferredContextBootstrap) runtime.deferContextBootstrap(deferredContextBootstrap);
      if (isClaudeCodeSdkAgentType(s.providerId) && s.ccPreset) {
        const { resolvePresetEnv, getPresetTransportOverrides } = await import('../daemon/cc-presets.js');
        extraEnv = await resolvePresetEnv(
          s.ccPreset,
          s.ccSessionId ?? undefined,
          effectiveRequestedModel,
        );
        const presetOverrides = await getPresetTransportOverrides(
          s.ccPreset,
          effectiveRequestedModel,
        );
        if (!effectiveRequestedModel && presetOverrides.model) effectiveRequestedModel = presetOverrides.model;
        restoredPresetContextWindow = presetOverrides.contextWindow ?? restoredPresetContextWindow;
        systemPrompt = presetOverrides.systemPrompt;
      } else if (s.providerId === 'qwen' && s.ccPreset) {
        const { getQwenPresetTransportConfig } = await import('../daemon/cc-presets.js');
        const presetConfig = await getQwenPresetTransportConfig(s.ccPreset);
        extraEnv = { ...(extraEnv ?? {}), ...presetConfig.env };
        const presetModels = presetConfig.availableModels ?? [];
        if (presetModels.length) availableQwenModels = presetModels;
        const presetPreferredModel = presetConfig.model ?? presetModels[0];
        if (presetPreferredModel && (!effectiveRequestedModel || !presetModels.length || !presetModels.includes(effectiveRequestedModel))) {
          effectiveRequestedModel = presetPreferredModel;
        }
        transportSettings = presetConfig.settings;
        qwenPresetUsesApiKey = !!presetConfig.settings;
        restoredPresetContextWindow = presetConfig.contextWindow ?? restoredPresetContextWindow;
        // Override the qwen CLI's built-in "I am Qwen Code" identity with the
        // preset's runtime-facts prompt — without this, the model introduces
        // itself as Qwen / 通义千问 even when the turn is served by MiniMax.
        if (presetConfig.systemPrompt) systemPrompt = presetConfig.systemPrompt;
      } else if (s.providerId === 'deepseek-harness' && s.ccPreset) {
        const { getDshPresetTransportConfig } = await import('../daemon/cc-presets.js');
        const presetConfig = await getDshPresetTransportConfig(s.ccPreset, effectiveRequestedModel);
        extraEnv = { ...(extraEnv ?? {}), ...presetConfig.env };
        dshLlmConfig = presetConfig.llm;
        const presetPreferredModel = presetConfig.model;
        if (presetPreferredModel) effectiveRequestedModel = presetPreferredModel;
        restoredPresetContextWindow = presetConfig.contextWindow ?? restoredPresetContextWindow;
        if (presetConfig.systemPrompt) systemPrompt = presetConfig.systemPrompt;
      } else if (s.providerId === 'codex-sdk' && s.ccPreset) {
        const applied = await applyCodexPresetConfig({
          ccPreset: s.ccPreset,
          requestedModel: effectiveRequestedModel,
          env: extraEnv,
          contextWindow: restoredPresetContextWindow,
          systemPrompt,
          settings: transportSettings,
        });
        extraEnv = applied.env;
        effectiveRequestedModel = applied.model;
        restoredPresetContextWindow = applied.contextWindow;
        systemPrompt = applied.systemPrompt;
        availableCodexModels = applied.availableModels;
        transportSettings = applied.settings;
      } else if (s.providerId === 'pi' && s.ccPreset) {
        const { getPiPresetTransportConfig } = await import('../daemon/cc-presets.js');
        const presetConfig = await getPiPresetTransportConfig(s.ccPreset, effectiveRequestedModel);
        extraEnv = { ...(extraEnv ?? {}), ...presetConfig.env };
        piLlmConfig = presetConfig.piLlm;
        if (presetConfig.model) effectiveRequestedModel = presetConfig.model;
        restoredPresetContextWindow = presetConfig.contextWindow ?? restoredPresetContextWindow;
        if (presetConfig.systemPrompt) systemPrompt = presetConfig.systemPrompt;
      } else if (s.providerId === 'kimi-sdk' && s.ccPreset) {
        const { getKimiPresetTransportConfig } = await import('../daemon/cc-presets.js');
        const presetConfig = await getKimiPresetTransportConfig(s.ccPreset, effectiveRequestedModel);
        extraEnv = { ...(extraEnv ?? {}), ...presetConfig.env };
        kimiLlmConfig = presetConfig.kimiLlm;
        if (presetConfig.model) effectiveRequestedModel = presetConfig.model;
        restoredPresetContextWindow = presetConfig.contextWindow ?? restoredPresetContextWindow;
        if (presetConfig.systemPrompt) systemPrompt = presetConfig.systemPrompt;
      } else if (s.providerId === HERMES_AGENT_PROVIDER_ID && s.ccPreset) {
        const { getHermesPresetTransportConfig } = await import('../daemon/cc-presets.js');
        const presetConfig = await getHermesPresetTransportConfig(s.ccPreset, effectiveRequestedModel);
        extraEnv = { ...(extraEnv ?? {}), ...presetConfig.env };
        const ownerKey = (typeof s.transportConfig?.hermesProfileOwnerKey === 'string' && s.transportConfig.hermesProfileOwnerKey.trim())
          || s.providerSessionId;
        if (presetConfig.hermesPreset) {
          hermesPresetConfig = {
            ...presetConfig.hermesPreset,
            profileOwnerKey: ownerKey,
          };
        }
        if (presetConfig.model) effectiveRequestedModel = presetConfig.model;
        const pendingHermesModel = typeof s.transportConfig?.hermesPendingModelSwitch === 'string'
          ? s.transportConfig.hermesPendingModelSwitch
          : undefined;
        const awaitingSwitchConfirm = Boolean(
          pendingHermesModel
          || (s.activeModel !== undefined && effectiveRequestedModel !== undefined && s.activeModel !== effectiveRequestedModel),
        );
        if (!awaitingSwitchConfirm) {
          restoredPresetContextWindow = presetConfig.contextWindow ?? restoredPresetContextWindow;
          if (presetConfig.systemPrompt) systemPrompt = presetConfig.systemPrompt;
        } else if (s.activeModel) {
          const activeConfig = await getHermesPresetTransportConfig(s.ccPreset, s.activeModel);
          restoredPresetContextWindow = activeConfig.contextWindow ?? restoredPresetContextWindow;
          if (activeConfig.systemPrompt) systemPrompt = activeConfig.systemPrompt;
        }
      } else if (s.providerId === OPENCODE_SDK_AGENT_TYPE && s.ccPreset) {
        const { getOpencodePresetTransportConfig } = await import('../daemon/cc-presets.js');
        const presetConfig = await getOpencodePresetTransportConfig(s.ccPreset, effectiveRequestedModel);
        extraEnv = { ...(extraEnv ?? {}), ...presetConfig.env };
        opencodePresetConfig = presetConfig.opencodePreset;
        if (presetConfig.model) effectiveRequestedModel = presetConfig.model;
        restoredPresetContextWindow = presetConfig.contextWindow ?? restoredPresetContextWindow;
        if (presetConfig.systemPrompt) systemPrompt = presetConfig.systemPrompt;
      }
      if (s.providerId === 'qwen'
        && !s.ccPreset
        && (!effectiveRequestedModel || (availableQwenModels.length > 0 && !availableQwenModels.includes(effectiveRequestedModel)))) {
        effectiveRequestedModel = availableQwenModels[0] ?? effectiveRequestedModel;
      }
      if (rejectStaleRestoreInstance('before_runtime_initialize')) {
        await runtime.kill({ detachProviderSession: true }).catch(() => {});
        return;
      }
      const restoreAuthContext = await resolveLaunchAuthContext(provider.id, extraEnv);
      // The persisted identity is the startup sweep's ownership authority.
      // Omitting it makes `agentResourceOwner()` return null, so a restored
      // per-session provider registers no AGENT lease — and after a daemon
      // crash the original orphan leak comes straight back. The fresh-launch
      // path already passes all three fields; restore silently passed one.
      //
      // Read the LIVE record rather than the captured `s`: the authority check
      // immediately above has just confirmed the live record still matches the
      // expected restore authority, so this is the identity that will own the
      // process we are about to start.
      const restoreIdentity = getSession(s.name) ?? s;
      const restoredSessionInstanceId = restoreIdentity.sessionInstanceId?.trim();
      const restoredHookCredential = restoreIdentity.hookCredential?.trim() || mintHookCredential();
      const restoredRuntimeEpoch = s.providerId === AGY_SDK_PROVIDER_ID
        ? randomUUID() : restoreIdentity.runtimeEpoch?.trim();
      const restoreBindKey = freshOnRestore ? undefined : (needsEphemeralRouteKey ? s.providerSessionId : s.providerSessionId);
      const restoreRouteId = restoreBindKey ?? effectiveSessionKey;
      if (s.providerId === HERMES_AGENT_PROVIDER_ID && hermesPresetConfig) {
        (provider as { setRouteModelConfirmAwaiter?: (routeId: string, fn: (() => Promise<string | undefined>) | undefined) => void })
          .setRouteModelConfirmAwaiter?.(restoreRouteId, () => runtime.awaitPendingModelConfirmation());
      }
      const restoreLaunchToken = (
        hasResolverExport('registerIdentityLaunchBinding')
        && typeof identityResolver.registerIdentityLaunchBinding === 'function'
        && restoredSessionInstanceId
        && restoredRuntimeEpoch
      )
        ? identityResolver.registerIdentityLaunchBinding({
            sessionName: s.name,
            sessionInstanceId: restoredSessionInstanceId,
            runtimeEpoch: restoredRuntimeEpoch,
            ...(restoreIdentity.runtimeEpoch ? { priorRuntimeEpoch: restoreIdentity.runtimeEpoch } : {}),
            runtimeType: 'transport',
            runtime,
          })
        : undefined;
      let persistedRestoredRecord: SessionRecord;
      try {
      const resolvedRestore = await resolveIdentityWithGuard({
        ...s,
        ...(restoredSessionInstanceId ? { sessionInstanceId: restoredSessionInstanceId } : {}),
        ...(restoredRuntimeEpoch ? { runtimeEpoch: restoredRuntimeEpoch } : {}),
        ...(restoreLaunchToken ? { launchToken: restoreLaunchToken } : {}),
        runtime,
      });
      const preInitRestoreIdentity = enforceIdentityAuthorizationBeforeApply(
        resolvedRestore,
        resolvedRestore.snapshot,
        {
          sessionName: s.name,
          ...(restoredSessionInstanceId ? { sessionInstanceId: restoredSessionInstanceId } : {}),
          ...(restoredRuntimeEpoch ? { runtimeEpoch: restoredRuntimeEpoch } : {}),
          ...(restoreLaunchToken ? { launchToken: restoreLaunchToken } : {}),
          runtime,
        },
      );
      await runtime.initialize({
        sessionKey: effectiveSessionKey,
        sessionName: s.name,
        ...(restoredSessionInstanceId ? { sessionInstanceId: restoredSessionInstanceId } : {}),
        ...(restoredRuntimeEpoch ? { runtimeEpoch: restoredRuntimeEpoch } : {}),
        projectName: s.projectName,
        serverId: boundServerId,
        providerId: provider.id,
        fresh: freshOnRestore,
        bindExistingKey: freshOnRestore ? undefined : (needsEphemeralRouteKey ? s.providerSessionId : s.providerSessionId),
        skipCreate: !freshOnRestore && !!s.providerSessionId,
        env: buildTransportSessionEnv(s.name, s.label, {
          ...(extraEnv ?? {}),
          ...(restoreAuthContext?.env ?? {}),
          ...hookCredentialEnv(restoredHookCredential),
        }, provider.id),
        authContext: restoreAuthContext,
        // Directory-scoped providers may persist a symlinked path spelling.
        // Reuse the provider's authoritative spelling for the resume RPC while
        // keeping the local projectDir unchanged for product configuration.
        cwd: providerRestoreDirectory ?? s.projectDir,
        label: s.label ?? s.name,
        description: s.description,
        identityPrompt: preInitRestoreIdentity,
        identityPlainPrompt: resolvedRestore.plainPrompt,
        identityAuthSnapshot: preInitRestoreIdentity === resolvedRestore.prompt ? resolvedRestore.snapshot : null,
        ...(restoreLaunchToken ? { identityLaunchToken: restoreLaunchToken } : {}),
        // User-authored systemPrompt only; the IM.codes identity block and
        // Generated Image Reporting protocol are injected at the assembly
        // layer (peer-level with `MCP_MEMORY_SEARCH_SYSTEM_GUIDANCE`) via
        // `runtime.initialize` -> `setSessionIdentity`. They are NOT
        // subject to `clampUserSessionText`'s 300-char cap. See p2p
        // audit 37bfbb85-430 N-A.
        systemPrompt,
        ...(s.ccPreset?.trim() ? { ccPreset: s.ccPreset.trim() } : {}),
        ...(transportSettings ? { settings: transportSettings } : {}),
        contextNamespace: contextBootstrap.namespace,
        contextNamespaceDiagnostics: contextBootstrap.diagnostics,
        contextRemoteProcessedFreshness: contextBootstrap.remoteProcessedFreshness,
        contextLocalProcessedFreshness: contextBootstrap.localProcessedFreshness,
        contextRetryExhausted: contextBootstrap.retryExhausted,
        contextSharedPolicyOverride: contextBootstrap.sharedPolicyOverride,
        agentId: effectiveRequestedModel,
        ...(dshLlmConfig ? { llm: dshLlmConfig } : {}),
        ...(piLlmConfig ? { piLlm: piLlmConfig } : {}),
        ...(kimiLlmConfig ? { kimiLlm: kimiLlmConfig } : {}),
        ...(hermesPresetConfig ? { hermesPreset: hermesPresetConfig } : {}),
        ...(opencodePresetConfig ? { opencodePreset: opencodePresetConfig } : {}),
        resumeId,
        ...(!freshOnRestore && typeof s.transportConfig?.openCodeStorageOwner === 'string'
          ? { openCodeStorageOwner: s.transportConfig.openCodeStorageOwner as 'v1-cli' | 'v2-cli' | 'embedded' }
          : {}),
        ...(s.providerId === AGY_SDK_PROVIDER_ID ? { beforeNativeSessionStart: agyNativeStartBarrier(runtime, s.name) } : {}),
        effort: s.effort,
        // Restore path: only re-inject startup memory if the prior run hadn't
        // yet delivered it (e.g. daemon crashed mid-first-turn). Otherwise the
        // conversation already has its history preamble and we must not repeat it.
        startupMemoryAlreadyInjected: preserveStartupMemoryOnRestore,
        cloudSkillDocsAlreadyDelivered: preserveCloudDocsOnRestore,
        ...(preserveCloudDocsEpochOnRestore ? { cloudSkillDocsDeliveredEpoch: preserveCloudDocsEpochOnRestore } : {}),
        ...(preserveCloudDocsFingerprintOnRestore ? { cloudSkillDocsDeliveredFingerprint: preserveCloudDocsFingerprintOnRestore } : {}),
        ...(preserveCloudDocsVerifiedAtOnRestore !== undefined ? { cloudSkillDocsLastVerifiedAt: preserveCloudDocsVerifiedAtOnRestore } : {}),
        ...(preserveCloudDocsActorKeyOnRestore ? { cloudSkillDocsDeliveredActorKey: preserveCloudDocsActorKeyOnRestore } : {}),
        ...(preserveCloudDocsHadNonEmptyOnRestore !== undefined ? { cloudSkillDocsDeliveredHadNonEmpty: preserveCloudDocsHadNonEmptyOnRestore } : {}),
        ...(preserveCloudDocsActorStatesOnRestore ? { cloudSkillDocsActorStates: preserveCloudDocsActorStatesOnRestore } : {}),
        ...(preserveCloudDocsSharedHistoryOnRestore ? { cloudSkillDocsSharedHistory: true } : {}),
        ...(preserveCloudDocsPrivateInThreadOnRestore ? { cloudSkillDocsPrivateInThread: true } : {}),
        ...(preserveCloudDocsThreadScopeOnRestore ? { cloudSkillDocsThreadScope: preserveCloudDocsThreadScopeOnRestore } : {}),
      });
      if (rejectStaleRestoreInstance('after_runtime_initialize')) {
        await runtime.kill({ detachProviderSession: true }).catch((err) => {
          logger.warn({ err, session: s.name }, 'Failed to clean up stale initialized transport runtime');
        });
        return;
      }
      const currentForFinalize = getSession(s.name);
      if (!currentForFinalize || !matchesRestoreAuthority(currentForFinalize, expectedAuthority)) {
        setOutcome({
          status: 'stale_authority',
          sessionInstanceId: currentForFinalize?.sessionInstanceId?.trim(),
          fingerprint: transportRestoreFingerprint(currentForFinalize ?? s),
        });
        await runtime.kill({ detachProviderSession: true }).catch((err) => {
          logger.warn({ err, session: s.name }, 'Failed to clean up transport runtime after final authority check');
        });
        return;
      }
      const latestSessionInfo = getLatestSessionInfo();
      if (currentForFinalize.description) runtime.setDescription(currentForFinalize.description);
      if (systemPrompt) runtime.setSystemPrompt(systemPrompt);
      runtime.setCcPreset(currentForFinalize.ccPreset);
      runtime.setSessionIdentity(s.name, currentForFinalize.label, currentForFinalize.role);
      if (effectiveRequestedModel) runtime.setAgentId(effectiveRequestedModel);
      if (currentForFinalize.effort) runtime.setEffort(currentForFinalize.effort);
      // AG's first native spawn is fenced by the persisted epoch. Bind the
      // old queue owner before rotating, then move it to the committed epoch.
      if (s.providerId === AGY_SDK_PROVIDER_ID && runtime.recipientIdentity && !runtime.adoptOrRebindQueueRecipient()) {
        setOutcome({
          status: 'stale_authority',
          sessionInstanceId: currentForFinalize.sessionInstanceId?.trim(),
          fingerprint: transportRestoreFingerprint(currentForFinalize),
        });
        await runtime.kill({ detachProviderSession: true, preserveTransportQueue: true });
        return;
      }
      const finalRestoreIdentity = enforceIdentityAuthorizationBeforeApply(
        resolvedRestore,
        resolvedRestore.snapshot,
        {
          sessionName: s.name,
          ...(restoredSessionInstanceId ? { sessionInstanceId: restoredSessionInstanceId } : {}),
          ...(restoredRuntimeEpoch ? { runtimeEpoch: restoredRuntimeEpoch } : {}),
          ...(restoreLaunchToken ? { launchToken: restoreLaunchToken } : {}),
          runtime,
        },
      );
      const restoreUsedProtected = Boolean(
        resolvedRestore.snapshot?.targetBinding
        && finalRestoreIdentity
        && finalRestoreIdentity === resolvedRestore.prompt
        && resolvedRestore.plainPrompt !== finalRestoreIdentity,
      );
      runtime.setIdentityPrompt({
        prompt: finalRestoreIdentity,
        plainPrompt: resolvedRestore.plainPrompt,
        snapshot: restoreUsedProtected ? resolvedRestore.snapshot : null,
      });
      if (hasResolverExport('recordAppliedSessionIdentityProof')
        && typeof identityResolver.recordAppliedSessionIdentityProof === 'function') {
        identityResolver.recordAppliedSessionIdentityProof(s.name, restoreUsedProtected ? resolvedRestore.snapshot : null);
      }
      transportRuntimes.set(s.name, runtime);
      const actualProviderSid = runtime.providerSessionId ?? effectiveSessionKey;
      registerProviderRoute(actualProviderSid, s.name);
      const restoredRecord: SessionRecord = {
        ...currentForFinalize,
        appliedIdentityHash: identityPromptHash(finalRestoreIdentity),
        hookCredential: restoredHookCredential,
        ...(s.providerId === AGY_SDK_PROVIDER_ID ? { runtimeEpoch: restoredRuntimeEpoch } : {}),
        state: 'idle',
        updatedAt: Date.now(),
        ...(freshOnRestore ? {
          summarySyncFingerprints: undefined,
          cloudSkillDocsStartupDelivered: undefined,
          cloudSkillDocsDeliveredEpoch: undefined,
          cloudSkillDocsDeliveredFingerprint: undefined,
          cloudSkillDocsLastVerifiedAt: undefined,
          cloudSkillDocsDeliveredActorKey: undefined,
          cloudSkillDocsDeliveredHadNonEmpty: undefined,
          cloudSkillDocsActorStates: undefined,
          cloudSkillDocsSharedHistory: undefined,
          cloudSkillDocsPrivateInThread: undefined,
          cloudSkillDocsThreadScope: undefined,
        } : {}),
        ...(freshQoderRestore
          ? { providerResumeId: undefined }
          : {}),
        ...(!freshQoderRestore && usesProviderResumeId(s.providerId) && latestSessionInfo?.resumeId
          ? { providerResumeId: latestSessionInfo.resumeId }
          : {}),
        ...((!freshOnRestore && typeof latestSessionInfo?.openCodeStorageOwner === 'string')
          || (s.providerId === HERMES_AGENT_PROVIDER_ID && hermesPresetConfig?.profileOwnerKey
            && currentForFinalize.transportConfig?.hermesProfileOwnerKey !== hermesPresetConfig.profileOwnerKey)
          ? {
            transportConfig: {
              ...(currentForFinalize.transportConfig ?? {}),
              ...(!freshOnRestore && typeof latestSessionInfo?.openCodeStorageOwner === 'string'
                ? { openCodeStorageOwner: latestSessionInfo.openCodeStorageOwner }
                : {}),
              ...(s.providerId === HERMES_AGENT_PROVIDER_ID && hermesPresetConfig?.profileOwnerKey
                ? { hermesProfileOwnerKey: hermesPresetConfig.profileOwnerKey }
                : {}),
            },
          }
          : {}),
        ...((freshOnRestore || currentForFinalize.providerSessionId !== actualProviderSid)
          ? { providerSessionId: actualProviderSid, ...(freshAfterCancel ? { qwenFreshOnResume: undefined } : {}) }
          : {}),
        contextNamespace: contextBootstrap.namespace,
        contextNamespaceDiagnostics: contextBootstrap.diagnostics,
        contextRemoteProcessedFreshness: contextBootstrap.remoteProcessedFreshness,
        contextLocalProcessedFreshness: contextBootstrap.localProcessedFreshness,
        contextRetryExhausted: contextBootstrap.retryExhausted,
        contextSharedPolicyOverride: contextBootstrap.sharedPolicyOverride,
        requestedModel: effectiveRequestedModel ?? currentForFinalize.requestedModel,
        activeModel: s.providerId === HERMES_AGENT_PROVIDER_ID && currentForFinalize.ccPreset
          ? (latestSessionInfo?.model ?? currentForFinalize.activeModel)
          : (effectiveRequestedModel ?? currentForFinalize.activeModel ?? currentForFinalize.modelDisplay),
        modelDisplay: s.providerId === HERMES_AGENT_PROVIDER_ID && currentForFinalize.ccPreset
          ? (latestSessionInfo?.model ?? currentForFinalize.modelDisplay ?? currentForFinalize.activeModel)
          : (effectiveRequestedModel ?? currentForFinalize.modelDisplay),
        // Preserve transportConfig exactly via ...currentForFinalize spread —
        // never force `{}` which
        // would wipe user-set supervision settings on every daemon restart.
        ...(effectiveRequestedModel && currentForFinalize.providerId === 'qwen' ? { qwenModel: effectiveRequestedModel } : {}),
        // When a qwen preset is active we're running `qwen --auth-type anthropic`
        // against a user-provided API key (BYO tier). The user-level
        // `~/.qwen/settings.json` tier labels ("Free", "No longer available")
        // are misleading in that context, so override them for preset sessions.
        qwenAuthType: (currentForFinalize.providerId === 'qwen' && currentForFinalize.ccPreset && qwenPresetUsesApiKey)
          ? QWEN_AUTH_TYPES.API_KEY
          : (qwenRuntime?.authType ?? currentForFinalize.qwenAuthType),
        qwenAuthLimit: (currentForFinalize.providerId === 'qwen' && currentForFinalize.ccPreset && qwenPresetUsesApiKey)
          ? undefined
          : (qwenRuntime?.authLimit ?? currentForFinalize.qwenAuthLimit),
        ...(availableQwenModels.length > 0 ? { qwenAvailableModels: availableQwenModels } : {}),
        ...(availableCodexModels?.length ? { codexAvailableModels: availableCodexModels } : {}),
        presetContextWindow: restoredPresetContextWindow,
        ...getQwenDisplayMetadata({
          model: effectiveRequestedModel,
          authType: (currentForFinalize.providerId === 'qwen' && currentForFinalize.ccPreset && qwenPresetUsesApiKey)
            ? QWEN_AUTH_TYPES.API_KEY
            : (qwenRuntime?.authType ?? currentForFinalize.qwenAuthType),
          authLimit: (currentForFinalize.providerId === 'qwen' && currentForFinalize.ccPreset && qwenPresetUsesApiKey)
            ? undefined
            : (qwenRuntime?.authLimit ?? currentForFinalize.qwenAuthLimit),
          quotaUsageLabel: (currentForFinalize.providerId === 'qwen' && currentForFinalize.ccPreset && qwenPresetUsesApiKey)
            ? undefined
            : ((qwenRuntime?.authType ?? currentForFinalize.qwenAuthType) === 'qwen-oauth' ? getQwenOAuthQuotaUsageLabel() : undefined),
        }),
      };
      upsertSession(restoredRecord);
      persistedRestoredRecord = getSession(s.name) ?? restoredRecord;
      const oldRecipient = runtime.recipientIdentity;
      const newRecipient = recipientFromSessionRecord(persistedRestoredRecord);
      if (s.providerId === AGY_SDK_PROVIDER_ID && oldRecipient && newRecipient
        && !runtime.rebindQueueRecipient(oldRecipient, newRecipient)) {
        setOutcome({
          status: 'stale_authority',
          sessionInstanceId: persistedRestoredRecord.sessionInstanceId?.trim(),
          fingerprint: transportRestoreFingerprint(persistedRestoredRecord),
        });
        transportRuntimes.delete(s.name); unregisterProviderRoute(actualProviderSid);
        await runtime.kill({ detachProviderSession: true, preserveTransportQueue: true });
        return;
      }
      refreshRestoreAuthority(persistedRestoredRecord);
      } finally {
        if (restoreLaunchToken
          && hasResolverExport('clearIdentityLaunchBinding')
          && typeof identityResolver.clearIdentityLaunchBinding === 'function') {
          identityResolver.clearIdentityLaunchBinding(s.name, restoreLaunchToken);
        }
      }
      restoreCommitted = true;
      setOutcome({
        status: 'bound',
        sessionInstanceId: persistedRestoredRecord.sessionInstanceId?.trim(),
        fingerprint: transportRestoreFingerprint(persistedRestoredRecord),
      });
      emitTransportSessionRestored(s.name);
      emitSessionPersist(persistedRestoredRecord, s.name);
      wireTransportProviderReadyDrain(runtime, s.name);
      await reconcileTransportRestoreOrphanTools(s.name, runtime);
      await reconcileTimelineRestoreOrphanSdkSubagents(s.name, runtime);
      const restoredActivity = runtime.getDiagnosticSnapshot();
      timelineEmitter.emit(s.name, 'session.state', buildTransportQueueSessionStatePayload(s.name, 'idle', 'restore_reconnect_observed', {
        activityGeneration: restoredActivity.activityGeneration,
        blockingWorkCount: restoredActivity.blockingWorkCount,
        activeWorkCount: restoredActivity.blockingWorkCount,
        activeToolCount: restoredActivity.activeToolCount,
        busyReasons: restoredActivity.busyReasons,
        decisionReason: 'restore_reconnect_observed',
        [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
      }), { source: 'daemon', confidence: 'high' });
      logger.info({
        session: s.name,
        providerId: s.providerId,
        providerSid: s.providerSessionId,
        freshAfterCancel,
      }, 'Restored transport session runtime');

      // Drain messages that arrived while the provider was offline. The
      // enqueue path deliberately did NOT emit a user.message event (the
      // agent hadn't seen the message yet), so emit it HERE — exactly when
      // runtime.send() returns 'sent' and the entry really is dispatched to
      // the agent. If the runtime queues it internally (returns 'queued'),
      // leave the optimistic pending bubble in place; it will be reconciled
      // once the turn actually fires.
      // Failures are logged and entries dropped to avoid retry loops.
      //
      // R-Drain fix (audit cae1de69-826) — `await drainResend(...)` instead
      // of `void drainResend(...)`. The dispatcher is synchronous and
      // `runtime.send()` synchronously sets `_sending=true` via
      // `_dispatchTurn`, so the current race window is effectively zero
      // (verified in transport-session-runtime.ts:376-462). The change is
      // defensive: it ensures the resend queue has been fully transferred
      // into either `_sending`/active state or `runtime._pendingMessages`
      // before `restoreTransportSessions` returns. This protects against
      // future refactors that might insert an `await` between
      // `transportRuntimes.set` and `drainResend`, which WOULD reintroduce
      // a real race window letting msg-2 arrive at `handleSend` while
      // `_sending` is still false.
      // Reclaim ONLY leases inherited from the dead daemon process, before this
      // restore creates any new handoffs of its own.
      try {
        await recoverPersistedTransportQueue(runtime, s.name, 'reconnect');
      } catch (err) {
        logger.warn({ err, session: s.name }, 'Failed to recover transport queue after restart');
      }
      try {
        const cont = await dispatchTransportRestartContinuation({
          preRestoreSession: s,
          currentSession: getSession(s.name) ?? persistedRestoredRecord,
          runtime,
          getResendCount,
          hasQueuedDurableEntries: (name) => getTransportQueueStore().hasQueuedEntries(name),
          emitUserMessage: (name, commandId) =>
            emitSystemContinueUserMessage(timelineEmitter.emit.bind(timelineEmitter), name, commandId, 'transport'),
        });
        if (cont.dispatched) {
          logger.info(
            { session: s.name, commandId: cont.commandId, reason: cont.reason },
            'Dispatched automatic restart continue for transport session',
          );
        }
      } catch (err) {
        logger.warn({ err, session: s.name }, 'Failed to dispatch restart continuation after restore');
      }
    } catch (err) {
      setOutcome({
        status: 'transient_failure',
        sessionInstanceId: s.sessionInstanceId?.trim(),
        fingerprint: transportRestoreFingerprint(s),
      });
      logger.warn({ err, session: s.name }, 'Failed to restore transport session runtime');
    }
    } finally {
      recordOutcome?.(sessionOutcome);
    }
  };
  // restoreOne swallows its own errors above, so mapWithConcurrency never
  // rejects — one bad session can't abort the rest of the restore.
  logger.info({
    providerId,
    count: pending.length,
    concurrency: restoreConcurrency,
    interSessionDelayMs: restoreInterSessionDelayMs,
  }, 'Restoring transport session runtimes');
  const restoreOneCoalesced = async (session: Restorable, index: number): Promise<void> => {
    const existing = transportSessionRestoreInFlight.get(session.name);
    if (existing) {
      await existing;
      const inFlightOutcome = restoreInFlightOutcomes.get(existing);
      if (inFlightOutcome) options.outcomes?.set(session.name, inFlightOutcome);
      return;
    }
    let capturedOutcome: TransportRestoreOutcome | undefined;
    const restore = restoreOne(session, index, (outcome) => {
      capturedOutcome = outcome;
      options.outcomes?.set(session.name, outcome);
    });
    transportSessionRestoreInFlight.set(session.name, restore);
    try {
      await restore;
    } finally {
      if (capturedOutcome) {
        restoreInFlightOutcomes.set(restore, capturedOutcome);
        options.outcomes?.set(session.name, capturedOutcome);
      }
      if (transportSessionRestoreInFlight.get(session.name) === restore) {
        transportSessionRestoreInFlight.delete(session.name);
      }
    }
  };
  await mapWithConcurrency(pending, restoreConcurrency, restoreOneCoalesced);
  logger.info({ providerId, count: pending.length }, 'Transport session runtime restore completed');
}

/**
 * Coalesces concurrent launches for the same session name. The runtime is only
 * registered in `transportRuntimes` at the END of the async launch, so callers
 * that dedup with `getTransportRuntime(name)` (e.g. `rebuildSubSessions`, which
 * the server re-fires on every WS reconnect) all observe "no runtime yet" when
 * they overlap and ALL launch. On an unstable WS this produces a launch storm
 * (10-13x the same sub-session) that blocks the event loop, which starves
 * heartbeats and triggers MORE reconnects+rebuilds — a vicious cycle that
 * prevents real sessions (e.g. brain) from keeping a runtime. Serialize per
 * session name so the second caller coalesces onto the first instead of
 * duplicating it; the synchronous get→set window has no await so two concurrent
 * callers cannot both observe "no in-flight".
 */
const transportLaunchInFlight = new Map<string, Promise<void>>();
interface TransportLaunchState {
  agentType: AgentType;
  /** Pre-connected provider handed directly by connect-time sync. */
  preConnectedProvider?: TransportProvider;
  /** Wakes an in-flight launch currently awaiting ensureProviderConnected. */
  resolveProviderHandoff?: (provider: TransportProvider) => void;
}
const transportLaunchStates = new WeakMap<Promise<void>, TransportLaunchState>();

/** How long a launch waits on an earlier in-flight launch of the same session before giving up. */
export const DEFAULT_TRANSPORT_LAUNCH_INFLIGHT_WAIT_MS = 45_000;
export function getTransportLaunchInFlightWaitMs(): number {
  return readBoundedTimeoutMs(
    'IMCODES_TRANSPORT_LAUNCH_INFLIGHT_WAIT_MS',
    DEFAULT_TRANSPORT_LAUNCH_INFLIGHT_WAIT_MS,
    50,
    10 * 60_000,
    { allowZero: false },
  );
}

export async function launchTransportSession(opts: LaunchOpts): Promise<void> {
  const { name } = opts;
  // Every fresh launch outside an owning relaunchSessionWithSettings supersedes
  // any in-flight async handoff pack so `/clear` never resurrects stale context.
  if (opts.fresh && opts.handoffLaunchGeneration === undefined) {
    invalidateFreshCrossVendorHandoff(name);
  }
  // A (re)launch is an explicit session change: forget any restore backoff.
  // Auto-handoff preserves backoff if launch fails so the 5s sweep does not
  // reset its own escalation schedule.
  if (!opts.preserveRestoreBackoffOnFailure) {
    clearTransportRestoreBackoff(name);
  }
  const inFlight = transportLaunchInFlight.get(name);
  if (inFlight) {
    const inFlightState = transportLaunchStates.get(inFlight);
    // If connect-time sync encounters an in-flight launch for the same provider type,
    // hand it the queue-protected connected provider directly so neither identity/cleanup
    // preparation nor ensureProviderConnected deadlocks against the registry op holding sync,
    // while still awaiting `inFlight` to preserve single-runtime ownership and real errors.
    if (!opts.fresh && opts.connectTimeProvider && inFlightState && inFlightState.agentType === opts.connectTimeProvider.id) {
      inFlightState.preConnectedProvider = opts.connectTimeProvider;
      inFlightState.resolveProviderHandoff?.(opts.connectTimeProvider);
    }
    // A wedged earlier launch must not hold every later launch of this session forever: wait a
    // bounded time, then fail loudly so the caller (and the user) sees why nothing started.
    const waitMs = getTransportLaunchInFlightWaitMs();
    const outcome = await withTimeoutOutcome(inFlight.catch(() => {}), waitMs);
    if (outcome.timedOut) {
      incrementCounter('transport.launch.inflight_wait_timeout');
      logger.warn({ sessionName: name, waitMs }, 'previous transport launch is still in progress; giving up waiting for it');
      throw new Error(`Session ${name} is still starting from an earlier launch (no result after ${Math.round(waitMs / 1000)}s); try again once it settles or restart the daemon`);
    }
    // A non-fresh caller only needs the session up: if the prior launch
    // registered a runtime, we're done. A fresh caller must proceed (it
    // intentionally tears down + recreates).
    if (!opts.fresh && transportRuntimes.has(name)) {
      if (opts.bindExistingKey) {
        registerProviderRoute(opts.bindExistingKey, name);
      }
      return;
    }
  }
  const incognito = opts.incognito === true || (!opts.fresh && isIncognitoSession(getSession(name)));
  if (incognito && !supportsSessionIncognito(opts.agentType)) throw new Error(SESSION_INCOGNITO_UNSUPPORTED);
  if (incognito && !opts.fresh && getSession(name)) throw new Error('Incognito session cannot be restored; start a fresh session.');
  opts = { ...opts, ...(incognito ? { incognito: true } : {}) };
  setSessionIncognito(name, incognito);
  const launchState: TransportLaunchState = { agentType: opts.agentType };
  let settleTracked!: () => void;
  const tracked = new Promise<void>((resolve) => { settleTracked = resolve; });
  transportLaunchStates.set(tracked, launchState);
  transportLaunchInFlight.set(name, tracked);
  const launch = withSessionPrivacy(name, incognito, () => launchTransportSessionInner(opts, launchState));
  try {
    await launch;
    clearTransportRestoreBackoff(name);
  } finally {
    if (transportLaunchInFlight.get(name) === tracked) transportLaunchInFlight.delete(name);
    settleTracked();
  }
}

async function launchTransportSessionInner(opts: LaunchOpts, launchState?: TransportLaunchState): Promise<void> {
  const { name, projectName, role, agentType, projectDir, skipStore, label, description, bindExistingKey, skipCreate } = opts;
  const existing = getSession(name);
  // A fresh launch is an explicit replacement. Remove the old runtime before
  // any asynchronous identity/resource work so callers never observe stale
  // runtime state while the replacement is starting.
  if (opts.fresh) {
    const existingRuntime = transportRuntimes.get(name);
    if (existingRuntime) {
      const oldProviderSid = existingRuntime.providerSessionId;
      transportRuntimes.delete(name);
      if (oldProviderSid) unregisterProviderRoute(oldProviderSid);
      try {
        await existingRuntime.kill();
      } catch (err) {
        logger.warn({ err, session: name }, 'Failed to kill existing transport runtime before fresh launch');
      }
    }
  }
  // An identity handed in by the caller (a session being created) is filtered through the single resolver right before initialize.
  const sessionIdentityRef = { name, projectName, contextNamespace: existing?.contextNamespace };
  const resourceSessionInstanceId = existing?.sessionInstanceId ?? randomUUID();
  const resourceRuntimeEpoch = randomUUID();
  if (opts.fresh || !existing) clearSummarySyncHistory(name);
  const inheritedClaudeResumeId = opts.ccSessionId ?? (!opts.fresh ? existing?.ccSessionId : undefined);
  const shouldResumeClaudeCliConversation = isClaudeCodeSdkAgentType(agentType)
    && existing?.agentType === 'claude-code'
    && existing?.runtimeType !== RUNTIME_TYPES.TRANSPORT
    && typeof inheritedClaudeResumeId === 'string'
    && inheritedClaudeResumeId.length > 0;

  if (existing && !transportRuntimes.has(name)) {
    // Only a non-fresh relaunch of the same agent resumes the same provider
    // thread (codex-sdk keeps it loaded; its hosted MCP must survive). A fresh
    // reset or an agent switch abandons that thread, so its hosted MCP -- of
    // any earlier epoch -- is reaped here instead of leaking.
    const previousResources = await releaseSessionChildResources(existing, {
      providerThreadContinues: !opts.fresh && existing.agentType === agentType,
    });
    if (previousResources.failed > 0) {
      throw new Error(`session resource cleanup failed for ${previousResources.failed} resource(s)`);
    }
  }

  type AcquiredLaunchProvider = {
    provider: TransportProvider;
    trackedInRegistry: boolean;
  };
  const acquireLaunchProvider = async (): Promise<AcquiredLaunchProvider> => {
    const cachedPreConnected = launchState?.preConnectedProvider;
    if (opts.connectTimeProvider) {
      return { provider: opts.connectTimeProvider, trackedInRegistry: false };
    }
    if (cachedPreConnected && isRegistryProviderCurrent(agentType, cachedPreConnected)) {
      return { provider: cachedPreConnected, trackedInRegistry: true };
    }
    if (launchState && cachedPreConnected && !isRegistryProviderCurrent(agentType, cachedPreConnected)) {
      // Handoff only unblocks waiting; if reconnect/disconnect already replaced or retired it, never trust stale handle.
      launchState.preConnectedProvider = undefined;
    }
    if (opts.expectedProvider && !isRegistryProviderCurrent(agentType, opts.expectedProvider)) {
      throw new Error(`Provider ${agentType} superseded before session launch`);
    }
    const controller = new AbortController();
    const handoffPromise = new Promise<AcquiredLaunchProvider>((resolve) => {
      if (launchState) {
        launchState.resolveProviderHandoff = (handedProvider) => {
          resolve({ provider: handedProvider, trackedInRegistry: true });
        };
      }
    });
    const ensurePromise = ensureProviderConnected(agentType, {}, { signal: controller.signal }).then((ensuredProvider) => ({
      provider: ensuredProvider,
      trackedInRegistry: true,
    }));
    ensurePromise.catch(() => {});
    try {
      return await Promise.race([ensurePromise, handoffPromise]);
    } finally {
      if (launchState) launchState.resolveProviderHandoff = undefined;
      controller.abort();
    }
  };
  let { provider, trackedInRegistry: providerTrackedInRegistry } = await acquireLaunchProvider();
  const isLaunchProviderStale = (): boolean => {
    const staleSource = Boolean(
      opts.expectedProvider
        && (!isRegistryProviderCurrent(agentType, opts.expectedProvider) || provider !== opts.expectedProvider),
    );
    const staleRegistry = Boolean(providerTrackedInRegistry && !isRegistryProviderCurrent(agentType, provider));
    return staleSource || staleRegistry;
  };
  let retriedPreInitProvider = false;
  const ensureCurrentProviderOrRetryOnce = async (stageMessage: string): Promise<boolean> => {
    if (!isLaunchProviderStale()) return false;
    if (opts.expectedProvider || opts.connectTimeProvider || retriedPreInitProvider) {
      throw new Error(stageMessage);
    }
    retriedPreInitProvider = true;
    ({ provider, trackedInRegistry: providerTrackedInRegistry } = await acquireLaunchProvider());
    if (isLaunchProviderStale()) {
      throw new Error(stageMessage);
    }
    return true;
  };
  await ensureCurrentProviderOrRetryOnce(`Provider ${agentType} changed before session prepare`);

  const launchRecord = getSession(name);
  const launchRecipient = recipientFromSessionRecord(launchRecord) ?? {
    sessionInstanceId: resourceSessionInstanceId,
    runtimeEpoch: resourceRuntimeEpoch,
  };
  let agyLaunchCommitted = false;
  const createWiredRuntime = (targetProvider: TransportProvider) => {
    const rt = new TransportSessionRuntime(
      targetProvider,
      name,
      launchRecipient,
      launchRecord ? { sessionCreatedAt: launchRecord.createdAt } : undefined,
    );
    wireTransportCallbacks(rt, name, { deferProviderReadyDrain: agentType === AGY_SDK_PROVIDER_ID });
    const ownsRtAgyLaunch = (record: SessionRecord | null | undefined): boolean => {
      const pending = transportLaunchInFlight.get(name);
      if (pending && cancelledTransportStarts.has(pending)) return false;
      if (agyLaunchCommitted) {
        const owner = rt.recipientIdentity;
        return !!record && transportRuntimes.get(name) === rt && record.providerSessionId === rt.providerSessionId
          && (!owner || (record.sessionInstanceId === owner.sessionInstanceId && record.runtimeEpoch === owner.runtimeEpoch));
      }
      return existing ? !!record && record.sessionInstanceId === existing.sessionInstanceId
        && record.runtimeEpoch === existing.runtimeEpoch && record.providerSessionId === existing.providerSessionId
        && record.providerResumeId === existing.providerResumeId && record.createdAt === existing.createdAt
        && record.agentType === existing.agentType : !record;
    };
    const latestInfoGetter = wireTransportSessionInfo(rt, name, agentType,
      agentType === AGY_SDK_PROVIDER_ID ? { canPersist: record => agyLaunchCommitted && ownsRtAgyLaunch(record) } : undefined);
    return { runtime: rt, getLatestSessionInfo: latestInfoGetter, ownsAgyLaunch: ownsRtAgyLaunch };
  };
  let { runtime, getLatestSessionInfo, ownsAgyLaunch } = createWiredRuntime(provider);
  let effectiveSessionKey = name;
  let effectiveBindExistingKey = bindExistingKey;
  let effectiveSkipCreate = skipCreate;
  let qwenAuthType: SessionRecord['qwenAuthType'] | undefined;
  let qwenAuthLimit: SessionRecord['qwenAuthLimit'] | undefined;
  let availableQwenModels: string[] | undefined;
  let sdkDisplay: Pick<SessionRecord, 'planLabel' | 'quotaLabel' | 'quotaUsageLabel' | 'quotaMeta' | 'quotaPruned'> | undefined;
  let transportSystemPrompt: string | undefined;
  let transportSettings: string | Record<string, unknown> | undefined;
  let dshLlmConfig: DshLlmConfig | undefined;
  let piLlmConfig: PiLlmConfig | undefined;
  let kimiLlmConfig: KimiLlmConfig | undefined;
  let hermesPresetConfig: HermesPresetConfig | undefined;
  let opencodePresetConfig: OpencodePresetConfig | undefined;
  let hermesProfileOwnerKey: string | undefined;
  if (agentType === AGY_SDK_PROVIDER_ID && existing?.agentType === AGY_SDK_PROVIDER_ID
    && !opts.fresh && !opts.providerResumeId && !existing.providerResumeId
    && existing.agyNativeSessionState !== AGY_NATIVE_SESSION_STATE.UNSTARTED) {
    throw new Error('AG conversation requires a trusted resume id; refusing an implicit fresh launch. Use Start over (session_restart reset=true) to explicitly create a new conversation. Restart cannot safely resume this session.');
  }
  // Session model choice is session configuration (not conversation history):
  // preserve existing.requestedModel across fresh/reset ("Start over" / 重启新建)
  // whenever the provider stays the same, while never inheriting a foreign
  // provider's model ID on cross-provider switches.
  const clearingCcPreset = opts.ccPreset === null && Boolean(existing?.ccPreset);
  const capturedExistingRequestedModel = existing?.requestedModel;
  const capturedExistingEffort = existing?.effort;
  const storedRequestedModel = !clearingCcPreset && (existing?.providerId ?? existing?.agentType) === agentType
    ? existing?.requestedModel
    : undefined;
  const storedProviderResumeId = (!opts.fresh && (existing?.providerId ?? existing?.agentType) === agentType)
    ? existing?.providerResumeId
    : undefined;
  let requestedTransportModel = opts.requestedModel !== undefined
    ? (opts.requestedModel ?? undefined)
    : (storedRequestedModel ?? (agentType === 'qwen' ? (opts.qwenModel ?? existing?.qwenModel) : undefined));
  if (agentType === 'codex-sdk') {
    requestedTransportModel = sanitizeCodexSdkStartupModel(requestedTransportModel);
  } else if (isClaudeCodeSdkAgentType(agentType) && requestedTransportModel) {
    // Resolve the picker alias (e.g. "fable") to the documented API id at launch —
    // symmetric with the restore path and command-handler's model-change path.
    requestedTransportModel = normalizeClaudeSdkModelForProvider(requestedTransportModel);
  } else if (agentType === AGY_SDK_PROVIDER_ID) {
    requestedTransportModel = sanitizeAgyStartupModel(requestedTransportModel);
  }
  // Preserve existing transportConfig (including supervision) when opts doesn't override.
  // Only fall through to `undefined` if nothing is set — never force `{}`, which would
  // strip supervision on restart/relaunch.
  const effectiveTransportConfig: Record<string, unknown> | undefined =
    opts.transportConfig ?? existing?.transportConfig;
  // Sticky fields — fall back to the stored record when the caller didn't pass
  // them (e.g. daemon restart → rebuildSubSessions, provider auto-reconnect).
  // Without this, reconstructing the SessionRecord below clobbers the preset
  // and causes Qwen to revert from the preset model (MiniMax-M2 / GLM / Kimi …)
  // back to the OAuth `coder-model` placeholder. `opts.fresh` (from /clear or
  // explicit reset) still wins — same rule applied to transportConfig above.
  const effectiveCcPreset: string | undefined = opts.ccPreset !== undefined
    ? (opts.ccPreset?.trim() || undefined)
    : (!opts.fresh && existing?.ccPreset && isPresetCompatibleAgentSwitch(existing.agentType, agentType) ? existing.ccPreset : undefined);
  const effectiveUserCreated: boolean | undefined =
    opts.userCreated ?? (!opts.fresh ? existing?.userCreated : undefined);
  const effectiveParentSession: string | undefined =
    opts.parentSession ?? (!opts.fresh ? existing?.parentSession : undefined);
  // Effort is durable session configuration, not conversation state or a
  // launch-time default. A restore/reconnect/fresh-conversation caller may
  // omit it while rebuilding an existing runtime; carrying the persisted value
  // here prevents that rebuild from erasing an explicit low/medium/max
  // selection and letting providers fall back to high. The default is only
  // appropriate for a session that has never had an explicit effort.
  const effectiveEffort: LaunchOpts['effort'] =
    opts.effort ?? existing?.effort;
  // recentInjectionHistory is maintained out-of-band by recent-injection-history.ts.
  // If we don't carry it forward, upsertSession below wipes the dedup ring buffer
  // and previously-injected memories get re-injected into the same conversation.
  const preservedRecentInjectionHistory: string[][] | undefined =
    !opts.fresh ? existing?.recentInjectionHistory : undefined;
  const preservedSummarySyncFingerprints: string[] | undefined =
    !opts.fresh ? existing?.summarySyncFingerprints : undefined;
  let transportResumeId: string | undefined;
  let transportEnv: Record<string, string> | undefined = opts.extraEnv;
  let presetContextWindow: number | undefined = !opts.fresh && effectiveCcPreset ? existing?.presetContextWindow : undefined;
  // Declared HERE (before the bootstrap resolver closes over it) because
  // `resolveTransportContextBootstrap` reads it to decide whether to skip
  // startup-memory DB queries entirely for restarts. Previously declared
  // below, causing a TDZ `Cannot access before initialization` at launch —
  // see commit f13c511 which moved the read site without moving the decl.
  const preserveStartupMemoryInject = !opts.fresh && existing?.startupMemoryInjected === true;
  const preserveCloudDocsDelivered = !opts.fresh && existing?.cloudSkillDocsStartupDelivered === true;
  const preserveCloudDocsEpoch = preserveCloudDocsDelivered ? existing?.cloudSkillDocsDeliveredEpoch : undefined;
  const preserveCloudDocsFingerprint = preserveCloudDocsDelivered ? existing?.cloudSkillDocsDeliveredFingerprint : undefined;
  const preserveCloudDocsVerifiedAt = preserveCloudDocsDelivered ? existing?.cloudSkillDocsLastVerifiedAt : undefined;
  const preserveCloudDocsActorKey = preserveCloudDocsDelivered ? existing?.cloudSkillDocsDeliveredActorKey : undefined;
  const preserveCloudDocsHadNonEmpty = preserveCloudDocsDelivered ? existing?.cloudSkillDocsDeliveredHadNonEmpty : undefined;
  const preserveCloudDocsActorStates = preserveCloudDocsDelivered ? existing?.cloudSkillDocsActorStates : undefined;
  const preserveCloudDocsSharedHistory = !opts.fresh && existing?.cloudSkillDocsSharedHistory === true;
  const preserveCloudDocsPrivateInThread = !opts.fresh && existing?.cloudSkillDocsPrivateInThread === true;
  const preserveCloudDocsThreadScope = !opts.fresh ? existing?.cloudSkillDocsThreadScope : undefined;
  const boundServerId = await loadBoundServerIdForManagedMcp();
  const capabilityOwnerId = boundServerId ? getAuthenticatedCapabilityOwner(boundServerId) : undefined;
  const resolveRuntimeContextBootstrap = (
    onNamespaceResolved?: (stage: TransportContextNamespaceStage) => void,
    refreshOpts?: { cloudSkillDocsAlreadyDelivered?: boolean; startupMemoryAlreadyInjected?: boolean },
  ) => {
    const liveSession = getSession(name);
    return resolveTransportContextBootstrap({
      projectDir,
      sessionId: name,
      providerId: provider.id,
      serverId: boundServerId,
      trustedOwnerId: capabilityOwnerId,
      transportConfig: liveSession?.transportConfig ?? effectiveTransportConfig ?? {},
      startupMemoryAlreadyInjected: refreshOpts?.startupMemoryAlreadyInjected === true || preserveStartupMemoryInject,
      cloudSkillDocsAlreadyDelivered: refreshOpts?.cloudSkillDocsAlreadyDelivered === true
        || (!opts.fresh && (liveSession?.cloudSkillDocsStartupDelivered === true || preserveCloudDocsDelivered)),
      actorHistoryIsolated: provider.capabilities?.actorHistoryIsolation === true,
      ...(onNamespaceResolved ? { onNamespaceResolved } : {}),
    });
  };
  const { bootstrap: contextBootstrap, deferred: deferredContextBootstrap } = opts.incognito
    ? { bootstrap: {}, deferred: undefined }
    : await resolveLaunchContextBootstrap(name, resolveRuntimeContextBootstrap);
    if (agentType === 'qwen') {
      const qwenRuntime = await getQwenRuntimeConfig().catch(() => null);
      qwenAuthType = qwenRuntime?.authType;
      qwenAuthLimit = qwenRuntime?.authLimit;
      availableQwenModels = qwenRuntime?.availableModels ?? [];
      if (effectiveCcPreset) {
        const { getQwenPresetTransportConfig } = await import('../daemon/cc-presets.js');
        const presetConfig = await getQwenPresetTransportConfig(effectiveCcPreset);
        transportEnv = { ...(transportEnv ?? {}), ...presetConfig.env };
        if (presetConfig.availableModels?.length) availableQwenModels = presetConfig.availableModels;
        if (!requestedTransportModel || (availableQwenModels.length > 0 && !availableQwenModels.includes(requestedTransportModel))) {
          requestedTransportModel = presetConfig.model ?? availableQwenModels[0] ?? requestedTransportModel;
        }
        presetContextWindow = presetConfig.contextWindow;
        if (presetConfig.settings) transportSettings = presetConfig.settings;
        if (presetConfig.systemPrompt) transportSystemPrompt = presetConfig.systemPrompt;
        if (presetConfig.settings) {
          qwenAuthType = QWEN_AUTH_TYPES.API_KEY;
          qwenAuthLimit = undefined;
        }
    }
    if (!effectiveCcPreset && (!requestedTransportModel || (availableQwenModels.length > 0 && !availableQwenModels.includes(requestedTransportModel)))) {
      requestedTransportModel = availableQwenModels[0] ?? requestedTransportModel;
    }
    const stored = !opts.fresh ? existing?.providerSessionId : undefined;
    const qwenSessionId = effectiveBindExistingKey ?? stored ?? randomUUID();
    effectiveSessionKey = qwenSessionId;
    if (!opts.fresh && (effectiveBindExistingKey || stored)) {
      effectiveBindExistingKey = qwenSessionId;
      effectiveSkipCreate = true;
    } else {
      effectiveBindExistingKey = undefined;
      effectiveSkipCreate = false;
    }
  } else if (isClaudeCodeSdkAgentType(agentType)) {
    effectiveSessionKey = randomUUID();
    effectiveBindExistingKey = undefined;
    transportResumeId = opts.ccSessionId ?? (!opts.fresh ? getSession(name)?.ccSessionId : undefined) ?? randomUUID();
    if (!opts.fresh && transportResumeId) {
      effectiveSkipCreate = true;
    }
    // Switching from Claude CLI -> SDK must resume the inherited conversation.
    // Re-creating with the same sessionId makes Claude reject the turn with
    // "Session ID ... is already in use", which is what users were seeing.
    if (shouldResumeClaudeCliConversation) {
      effectiveSkipCreate = true;
    }
    const ccPresetAgent = agentType === 'claude-code-sdk' || isClaudeCodeSdkAgentType(agentType);
    if (ccPresetAgent && effectiveCcPreset) {
      const { resolvePresetEnv, getPresetTransportOverrides } = await import('../daemon/cc-presets.js');
      transportEnv = {
        ...(transportEnv ?? {}),
        ...(await resolvePresetEnv(effectiveCcPreset, transportResumeId, requestedTransportModel)),
      };
      const presetOverrides = await getPresetTransportOverrides(
        effectiveCcPreset,
        requestedTransportModel,
      );
      if (!requestedTransportModel && presetOverrides.model) requestedTransportModel = presetOverrides.model;
      presetContextWindow = presetOverrides.contextWindow;
      transportSystemPrompt = presetOverrides.systemPrompt;
    }
    if (requestedTransportModel) {
      transportSettings = {
        model: requestedTransportModel,
        availableModels: [requestedTransportModel],
      };
    }
    sdkDisplay = await getClaudeSdkRuntimeConfig().catch(() => ({}));
  } else if (agentType === 'codex-sdk') {
    effectiveSessionKey = randomUUID();
    effectiveBindExistingKey = undefined;
    transportResumeId = opts.incognito
      ? undefined
      : (opts.codexSessionId ?? (!opts.fresh ? getSession(name)?.codexSessionId : undefined));
    if (!opts.fresh && !opts.incognito && transportResumeId) {
      effectiveSkipCreate = true;
    }
    let availableCodexModels: string[] | undefined;
    if (effectiveCcPreset) {
      const prepared = opts.preparedCodexPresetLaunch;
      const preparedResolved = Boolean(prepared && (prepared.settings || prepared.env['IMCODES_CC_PRESET'] || prepared.model || prepared.contextWindow));
      const applied = prepared && normalizeCcPresetName(prepared.ccPreset) === normalizeCcPresetName(effectiveCcPreset)
        ? {
            env: { ...(transportEnv ?? {}), ...prepared.env },
            model: prepared.model ?? requestedTransportModel,
            contextWindow: preparedResolved ? prepared.contextWindow : presetContextWindow,
            systemPrompt: prepared.systemPrompt ?? transportSystemPrompt,
            availableModels: prepared.availableModels,
            settings: prepared.settings
              ? {
                  ...(typeof transportSettings === 'object' && transportSettings ? transportSettings : {}),
                  ...(typeof prepared.settings === 'object' ? prepared.settings : {}),
                }
              : transportSettings,
          }
        : await applyCodexPresetConfig({
            ccPreset: effectiveCcPreset,
            requestedModel: requestedTransportModel,
            env: transportEnv,
            contextWindow: presetContextWindow,
            systemPrompt: transportSystemPrompt,
            settings: transportSettings,
          });
      transportEnv = applied.env;
      requestedTransportModel = applied.model;
      presetContextWindow = applied.contextWindow;
      transportSystemPrompt = applied.systemPrompt;
      availableCodexModels = applied.availableModels;
      transportSettings = applied.settings;
      if (transportSettings && typeof transportSettings === 'object' && 'codexModelProvider' in transportSettings) {
        const providerCfg = (transportSettings as { codexModelProvider?: { wireApi?: string; providerId?: string } }).codexModelProvider;
        if (providerCfg?.wireApi === 'chat') {
          const { CodexUnsupportedPresetProtocolError } = await import('../daemon/cc-presets.js');
          throw new CodexUnsupportedPresetProtocolError(effectiveCcPreset);
        }
      }
    }
    const rawSdkDisplay = mergeCodexDisplayMetadata(
      await getCodexRuntimeConfig({ probe: false }).catch(() => ({})),
      existing,
    );
    sdkDisplay = {
      ...rawSdkDisplay,
      ...(availableCodexModels?.length ? { codexAvailableModels: availableCodexModels } : {}),
    };
  } else if (agentType === 'qoder-sdk') {
    effectiveSessionKey = randomUUID();
    effectiveBindExistingKey = undefined;
    effectiveSkipCreate = false;
    transportResumeId = undefined;
  } else if (agentType === 'deepseek-harness') {
    if (effectiveCcPreset) {
      const { getDshPresetTransportConfig } = await import('../daemon/cc-presets.js');
      const presetConfig = await getDshPresetTransportConfig(effectiveCcPreset, requestedTransportModel);
      transportEnv = { ...(transportEnv ?? {}), ...presetConfig.env };
      dshLlmConfig = presetConfig.llm;
      if (presetConfig.model) requestedTransportModel = presetConfig.model;
      presetContextWindow = presetConfig.contextWindow ?? presetContextWindow;
      if (presetConfig.systemPrompt) transportSystemPrompt = presetConfig.systemPrompt;
    }
    effectiveSessionKey = randomUUID();
    effectiveBindExistingKey = undefined;
    transportResumeId = opts.incognito ? undefined : (opts.providerResumeId ?? storedProviderResumeId);
    effectiveSkipCreate = !!transportResumeId;
  } else if (agentType === 'pi') {
    if (effectiveCcPreset) {
      const { getPiPresetTransportConfig } = await import('../daemon/cc-presets.js');
      const presetConfig = await getPiPresetTransportConfig(effectiveCcPreset, requestedTransportModel);
      transportEnv = { ...(transportEnv ?? {}), ...presetConfig.env };
      piLlmConfig = presetConfig.piLlm;
      if (presetConfig.model) requestedTransportModel = presetConfig.model;
      presetContextWindow = presetConfig.contextWindow ?? presetContextWindow;
      if (presetConfig.systemPrompt) transportSystemPrompt = presetConfig.systemPrompt;
    }
    effectiveSessionKey = randomUUID();
    effectiveBindExistingKey = undefined;
    transportResumeId = opts.incognito ? undefined : (opts.providerResumeId ?? storedProviderResumeId);
    effectiveSkipCreate = !!transportResumeId;
  } else if (agentType === 'kimi-sdk') {
    if (effectiveCcPreset) {
      const { getKimiPresetTransportConfig } = await import('../daemon/cc-presets.js');
      const presetConfig = await getKimiPresetTransportConfig(effectiveCcPreset, requestedTransportModel);
      transportEnv = { ...(transportEnv ?? {}), ...presetConfig.env };
      kimiLlmConfig = presetConfig.kimiLlm;
      if (presetConfig.model) requestedTransportModel = presetConfig.model;
      presetContextWindow = presetConfig.contextWindow ?? presetContextWindow;
      if (presetConfig.systemPrompt) transportSystemPrompt = presetConfig.systemPrompt;
    }
    effectiveSessionKey = randomUUID();
    effectiveBindExistingKey = undefined;
    transportResumeId = opts.incognito ? undefined : (opts.providerResumeId ?? storedProviderResumeId);
    effectiveSkipCreate = !!transportResumeId;
  } else if (agentType === 'hermes-acp') {
    if (effectiveCcPreset) {
      const { getHermesPresetTransportConfig } = await import('../daemon/cc-presets.js');
      const presetConfig = await getHermesPresetTransportConfig(effectiveCcPreset, requestedTransportModel);
      transportEnv = { ...(transportEnv ?? {}), ...presetConfig.env };
      hermesProfileOwnerKey = resolveHermesProfileOwnerKey({
        existing,
        fresh: !!opts.fresh,
        agentType,
      });
      if (presetConfig.hermesPreset) {
        hermesPresetConfig = {
          ...presetConfig.hermesPreset,
          profileOwnerKey: hermesProfileOwnerKey,
        };
      }
      if (presetConfig.model) requestedTransportModel = presetConfig.model;
      const pendingHermesModel = !opts.fresh && typeof existing?.transportConfig?.hermesPendingModelSwitch === 'string'
        ? existing.transportConfig.hermesPendingModelSwitch
        : undefined;
      const awaitingSwitchConfirm = !opts.fresh && Boolean(
        pendingHermesModel
        || (existing?.activeModel !== undefined && requestedTransportModel !== undefined && existing.activeModel !== requestedTransportModel),
      );
      if (!awaitingSwitchConfirm) {
        presetContextWindow = presetConfig.contextWindow ?? presetContextWindow;
        if (presetConfig.systemPrompt) transportSystemPrompt = presetConfig.systemPrompt;
      } else if (existing?.activeModel) {
        const activeConfig = await getHermesPresetTransportConfig(effectiveCcPreset, existing.activeModel);
        presetContextWindow = activeConfig.contextWindow ?? presetContextWindow;
        if (activeConfig.systemPrompt) transportSystemPrompt = activeConfig.systemPrompt;
      }
    }
    effectiveSessionKey = randomUUID();
    effectiveBindExistingKey = undefined;
    transportResumeId = opts.incognito ? undefined : (opts.providerResumeId ?? storedProviderResumeId);
    effectiveSkipCreate = !!transportResumeId;
  } else if (usesProviderResumeId(agentType)) {
    effectiveSessionKey = randomUUID();
    effectiveBindExistingKey = undefined;
    transportResumeId = opts.incognito || (agentType === AGY_SDK_PROVIDER_ID && opts.fresh)
      ? undefined : opts.providerResumeId ?? storedProviderResumeId;
    // providerSessionId is only an IM.codes route key for this family. Durable
    // continuity comes exclusively from providerResumeId, so a stale route key
    // must never make us skip session creation without a real resume target.
    effectiveSkipCreate = !!transportResumeId;
    if (agentType === OPENCODE_SDK_AGENT_TYPE && effectiveCcPreset) {
      const { getOpencodePresetTransportConfig } = await import('../daemon/cc-presets.js');
      const presetConfig = await getOpencodePresetTransportConfig(effectiveCcPreset, requestedTransportModel);
      transportEnv = { ...(transportEnv ?? {}), ...presetConfig.env };
      opencodePresetConfig = presetConfig.opencodePreset;
      if (presetConfig.model) requestedTransportModel = presetConfig.model;
      presetContextWindow = presetConfig.contextWindow ?? presetContextWindow;
      if (presetConfig.systemPrompt) transportSystemPrompt = presetConfig.systemPrompt;
    }
    if (agentType === 'grok-sdk') {
      const [grokConfig, grokQuota] = await Promise.all([
        getGrokSdkRuntimeConfig().catch(() => ({})),
        getGrokUsageQuota().catch(() => null),
      ]);
      sdkDisplay = {
        ...grokConfig,
        ...(grokQuota?.quotaLabel ? { quotaLabel: grokQuota.quotaLabel } : {}),
        ...(grokQuota?.quotaMeta ? {
          quotaMeta: grokQuota.quotaMeta,
          quotaPruned: pruneExpiredProviderQuotaMeta(grokQuota.quotaMeta).hadExpiredWindows ? true : undefined,
        } : {}),
      };
    }
  }

  // `preserveStartupMemoryInject` is declared earlier so the bootstrap
  // resolver closure can read it without hitting a TDZ. When launching
  // against an existing session record (e.g. session.restart without
  // /clear) we honor the previously-persisted inject flag — the
  // conversation already has its history preamble. `opts.fresh` is the
  // authoritative "force fresh" signal from /clear or explicit user action.

  const restoredHandoff = existing?.crossVendorHandoff?.pending;

  // Inject both the display identity and the exact logical/runtime owner tuple.
  const hookCredential = (!opts.fresh && existing?.agentType === agentType && existing?.hookCredential)
    ? existing.hookCredential
    : mintHookCredential();
  // Create session on provider
  let launchAuthContext = await resolveLaunchAuthContext(provider.id, transportEnv);
  if (await ensureCurrentProviderOrRetryOnce(`Provider ${agentType} changed before session initialize`)) {
    ({ runtime, getLatestSessionInfo, ownsAgyLaunch } = createWiredRuntime(provider));
    launchAuthContext = await resolveLaunchAuthContext(provider.id, transportEnv);
    if (isLaunchProviderStale()) {
      throw new Error(`Provider ${agentType} changed before session initialize`);
    }
  }
  let launchBindingToken: string | undefined;
  let providerSid: string | null = null;
  const clearCurrentLaunchBinding = (): void => {
    if (launchBindingToken
      && hasResolverExport('clearIdentityLaunchBinding')
      && typeof identityResolver.clearIdentityLaunchBinding === 'function') {
      identityResolver.clearIdentityLaunchBinding(name, launchBindingToken);
      launchBindingToken = undefined;
    }
  };
  const buildLiveIdentityTarget = (targetRuntime: TransportSessionRuntime, token?: string) => ({
    sessionName: name,
    sessionInstanceId: resourceSessionInstanceId,
    runtimeEpoch: resourceRuntimeEpoch,
    state: 'idle' as const,
    runtime: targetRuntime,
    ...(token ? { launchToken: token } : {}),
  });
  const bindAndResolveLaunchIdentity = async (targetRuntime: TransportSessionRuntime) => {
    clearCurrentLaunchBinding();
    launchBindingToken = (
      hasResolverExport('registerIdentityLaunchBinding')
      && typeof identityResolver.registerIdentityLaunchBinding === 'function'
    )
      ? identityResolver.registerIdentityLaunchBinding({
          sessionName: name,
          sessionInstanceId: resourceSessionInstanceId,
          runtimeEpoch: resourceRuntimeEpoch,
          ...(existing?.runtimeEpoch ? { priorRuntimeEpoch: existing.runtimeEpoch } : {}),
          runtimeType: 'transport',
          runtime: targetRuntime,
        })
      : undefined;
    const liveTarget = buildLiveIdentityTarget(targetRuntime, launchBindingToken);
    const resolved = await resolveIdentityWithGuard(
      { ...sessionIdentityRef, ...liveTarget },
      opts.identityPrompt,
    );
    const preInitPrompt = enforceIdentityAuthorizationBeforeApply(
      resolved,
      resolved.snapshot,
      liveTarget,
    );
    return { resolved, preInitPrompt };
  };
  const configurePostSetupHooks = (targetRuntime: TransportSessionRuntime, targetProvider: TransportProvider): void => {
    if (!opts.incognito) {
      targetRuntime.setContextBootstrapResolver((refreshOpts) => resolveRuntimeContextBootstrap(undefined, refreshOpts));
    }
    if (deferredContextBootstrap) targetRuntime.deferContextBootstrap(deferredContextBootstrap);
    if (hermesPresetConfig) {
      (targetProvider as { setRouteModelConfirmAwaiter?: (routeId: string, fn: (() => Promise<string | undefined>) | undefined) => void })
        .setRouteModelConfirmAwaiter?.(effectiveBindExistingKey ?? effectiveSessionKey, () => targetRuntime.awaitPendingModelConfirmation());
    }
    if (restoredHandoff && !opts.fresh) {
      // Install before initialize: initialize notifies readiness and may drain a
      // queued send immediately, so acceptance must already have a durable clear.
      targetRuntime.setPendingHandoffConsumedHandler(() => {
        const current = getSession(name);
        const pending = current?.crossVendorHandoff?.pending;
        if (!pending || pending.cutoff.epoch !== restoredHandoff.cutoff.epoch || pending.cutoff.seq !== restoredHandoff.cutoff.seq) return;
        const state = current.crossVendorHandoff ?? {};
        upsertSession({ ...current, crossVendorHandoff: { ...state, pending: undefined, cutoffs: { ...(state.cutoffs ?? {}), [agentType]: restoredHandoff.cutoff } }, updatedAt: Date.now() });
        incrementCounter('handoff.injected', { runtime: RUNTIME_TYPES.TRANSPORT, source: 'restart' });
      });
    }
  };
  configurePostSetupHooks(runtime, provider);
  let releasePendingHookCredential: (() => void) | undefined;
  try {
  let { resolved: resolvedLaunchIdentity, preInitPrompt: preInitIdentityPrompt } = await bindAndResolveLaunchIdentity(runtime);
  if (isLaunchProviderStale()) {
    clearCurrentLaunchBinding();
    await ensureCurrentProviderOrRetryOnce(`Provider ${agentType} changed before session initialize`);
    ({ runtime, getLatestSessionInfo, ownsAgyLaunch } = createWiredRuntime(provider));
    configurePostSetupHooks(runtime, provider);
    ({ resolved: resolvedLaunchIdentity, preInitPrompt: preInitIdentityPrompt } = await bindAndResolveLaunchIdentity(runtime));
    if (isLaunchProviderStale()) {
      throw new Error(`Provider ${agentType} changed before session initialize`);
    }
  }
  if (opts.beforeLaunchCommit && !opts.beforeLaunchCommit()) {
    throw Object.assign(new Error('Auto-handoff aborted: no owned pending input or session state changed'), { autoHandoffAborted: true });
  }
  // Register the rotated hookCredential strictly in memory BEFORE runtime.initialize()
  // spawns the provider's MCP child so fast /mcp handshakes never fail with
  // hook_session_credential_invalid AND transient transport credentials never leak
  // into persisted process records or survive failed credential-less launches.
  if (!skipStore && hookCredential) {
    releasePendingHookCredential = registerPendingHookCredential(name, hookCredential);
  }
  await runtime.initialize({
    ...(opts.incognito ? { incognito: true } : {}),
    sessionKey: effectiveSessionKey,
    sessionName: name,
    sessionInstanceId: resourceSessionInstanceId,
    runtimeEpoch: resourceRuntimeEpoch,
    projectName,
    serverId: boundServerId,
    trustedOwnerId: capabilityOwnerId,
    providerId: provider.id,
    fresh: !!opts.fresh,
    env: buildTransportSessionEnv(name, label, {
      ...(transportEnv ?? {}),
      ...(launchAuthContext?.env ?? {}),
      ...hookCredentialEnv(hookCredential),
    }, agentType),
    authContext: launchAuthContext,
    cwd: projectDir,
    label: label || name,
    description,
    identityPrompt: preInitIdentityPrompt,
    identityPlainPrompt: resolvedLaunchIdentity.plainPrompt,
    identityAuthSnapshot: preInitIdentityPrompt === resolvedLaunchIdentity.prompt ? resolvedLaunchIdentity.snapshot : null,
    ...(launchBindingToken ? { identityLaunchToken: launchBindingToken } : {}),
    // User-authored only. Identity + image-reporting are injected at
    // the assembly layer via `SessionConfig.sessionName` / `label` ->
    // `runtime.setSessionIdentity`, peer-level with
    // `MCP_MEMORY_SEARCH_SYSTEM_GUIDANCE` and outside the 300-char user
    // cap. See p2p audit 37bfbb85-430 N-A.
    systemPrompt: transportSystemPrompt,
    ...(effectiveCcPreset ? { ccPreset: effectiveCcPreset } : {}),
    ...(transportSettings ? { settings: transportSettings } : {}),
    ...(dshLlmConfig ? { llm: dshLlmConfig } : {}),
    ...(piLlmConfig ? { piLlm: piLlmConfig } : {}),
    ...(kimiLlmConfig ? { kimiLlm: kimiLlmConfig } : {}),
    ...(hermesPresetConfig ? { hermesPreset: hermesPresetConfig } : {}),
    ...(opencodePresetConfig ? { opencodePreset: opencodePresetConfig } : {}),
    contextNamespace: contextBootstrap.namespace,
    contextNamespaceDiagnostics: contextBootstrap.diagnostics,
    contextRemoteProcessedFreshness: contextBootstrap.remoteProcessedFreshness,
    contextLocalProcessedFreshness: contextBootstrap.localProcessedFreshness,
    contextRetryExhausted: contextBootstrap.retryExhausted,
    contextSharedPolicyOverride: contextBootstrap.sharedPolicyOverride,
    agentId: requestedTransportModel,
    bindExistingKey: effectiveBindExistingKey,
    skipCreate: effectiveSkipCreate,
    ...(opts.strictResume ? { strictResume: true } : {}),
    resumeId: transportResumeId,
    ...(effectiveSkipCreate && typeof effectiveTransportConfig?.openCodeStorageOwner === 'string'
      ? { openCodeStorageOwner: effectiveTransportConfig.openCodeStorageOwner as 'v1-cli' | 'v2-cli' | 'embedded' }
      : {}),
    ...(agentType === AGY_SDK_PROVIDER_ID && !opts.incognito && (!skipStore || existing) ? { beforeNativeSessionStart: agyNativeStartBarrier(runtime, name) } : {}),
    effort: effectiveEffort,
    ...(existing?.crossVendorHandoff?.pending && !opts.fresh
      ? { pendingHandoff: existing.crossVendorHandoff.pending }
      : {}),
    startupMemoryAlreadyInjected: preserveStartupMemoryInject,
    cloudSkillDocsAlreadyDelivered: preserveCloudDocsDelivered,
    ...(preserveCloudDocsEpoch ? { cloudSkillDocsDeliveredEpoch: preserveCloudDocsEpoch } : {}),
    ...(preserveCloudDocsFingerprint ? { cloudSkillDocsDeliveredFingerprint: preserveCloudDocsFingerprint } : {}),
    ...(preserveCloudDocsVerifiedAt !== undefined ? { cloudSkillDocsLastVerifiedAt: preserveCloudDocsVerifiedAt } : {}),
    ...(preserveCloudDocsActorKey ? { cloudSkillDocsDeliveredActorKey: preserveCloudDocsActorKey } : {}),
    ...(preserveCloudDocsHadNonEmpty !== undefined ? { cloudSkillDocsDeliveredHadNonEmpty: preserveCloudDocsHadNonEmpty } : {}),
    ...(preserveCloudDocsActorStates ? { cloudSkillDocsActorStates: preserveCloudDocsActorStates } : {}),
    ...(preserveCloudDocsSharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
    ...(preserveCloudDocsPrivateInThread ? { cloudSkillDocsPrivateInThread: true } : {}),
    ...(preserveCloudDocsThreadScope ? { cloudSkillDocsThreadScope: preserveCloudDocsThreadScope } : {}),
  });
  if (agentType === AGY_SDK_PROVIDER_ID && !ownsAgyLaunch(getSession(name))) {
    await runtime.kill({ detachProviderSession: true });
    throw Object.assign(new Error('AG launch owner changed'), { code: PROVIDER_ERROR_CODES.CANCELLED, recoverable: false });
  }
  if (isLaunchProviderStale()) {
    await runtime.kill({ detachProviderSession: true }).catch(() => {});
    throw new Error(`Provider ${agentType} changed during session launch`);
  }
  const latestSessionInfo = getLatestSessionInfo();
  const finalIdentityPrompt = enforceIdentityAuthorizationBeforeApply(
    resolvedLaunchIdentity,
    resolvedLaunchIdentity.snapshot,
    buildLiveIdentityTarget(runtime, launchBindingToken),
  );
  const launchUsedProtected = Boolean(
    resolvedLaunchIdentity.snapshot?.targetBinding
    && finalIdentityPrompt
    && finalIdentityPrompt === resolvedLaunchIdentity.prompt
    && resolvedLaunchIdentity.plainPrompt !== finalIdentityPrompt,
  );
  runtime.setIdentityPrompt({
    prompt: finalIdentityPrompt,
    plainPrompt: resolvedLaunchIdentity.plainPrompt,
    snapshot: launchUsedProtected ? resolvedLaunchIdentity.snapshot : null,
  });
  if (hasResolverExport('recordAppliedSessionIdentityProof')
    && typeof identityResolver.recordAppliedSessionIdentityProof === 'function') {
    identityResolver.recordAppliedSessionIdentityProof(name, launchUsedProtected ? resolvedLaunchIdentity.snapshot : null);
  }
  // Atomic: store runtime + register provider route + persist — rollback all on failure
  providerSid = runtime.providerSessionId;
  transportRuntimes.set(name, runtime);
  if (providerSid) registerProviderRoute(providerSid, name);

  const liveExistingBeforeRecord = getSession(name) ?? existing;
  const sameLiveLaunchInstance = Boolean(
    existing
    && liveExistingBeforeRecord
    && liveExistingBeforeRecord.agentType === agentType
    && (liveExistingBeforeRecord.providerId ?? liveExistingBeforeRecord.agentType) === agentType
    && liveExistingBeforeRecord.sessionInstanceId === existing.sessionInstanceId
    && liveExistingBeforeRecord.createdAt === existing.createdAt,
  );
  let resolvedRecordModel = requestedTransportModel;
  let resolvedRecordActiveModel = agentType === HERMES_AGENT_PROVIDER_ID && effectiveCcPreset
    ? (latestSessionInfo?.model ?? (!opts.fresh ? existing?.activeModel : undefined))
    : requestedTransportModel;
  let resolvedRecordModelDisplay = agentType === HERMES_AGENT_PROVIDER_ID && effectiveCcPreset
    ? (latestSessionInfo?.model ?? (!opts.fresh ? (existing?.modelDisplay ?? existing?.activeModel) : undefined))
    : requestedTransportModel;
  let resolvedRecordEffort = effectiveEffort;
  if (sameLiveLaunchInstance && liveExistingBeforeRecord) {
    const liveModel = liveExistingBeforeRecord.requestedModel;
    if (liveModel !== undefined && liveModel !== capturedExistingRequestedModel) {
      let normalizedLiveModel: string | undefined = liveModel;
      if (agentType === 'codex-sdk') {
        normalizedLiveModel = sanitizeCodexSdkStartupModel(normalizedLiveModel);
      } else if (isClaudeCodeSdkAgentType(agentType) && normalizedLiveModel) {
        normalizedLiveModel = normalizeClaudeSdkModelForProvider(normalizedLiveModel);
      } else if (agentType === AGY_SDK_PROVIDER_ID) {
        normalizedLiveModel = sanitizeAgyStartupModel(normalizedLiveModel);
      }
      if (normalizedLiveModel && normalizedLiveModel !== requestedTransportModel) {
        resolvedRecordModel = normalizedLiveModel;
        resolvedRecordActiveModel = liveExistingBeforeRecord.activeModel ?? normalizedLiveModel;
        resolvedRecordModelDisplay = liveExistingBeforeRecord.modelDisplay ?? normalizedLiveModel;
        // Reconcile runtime with the newer offline /model switch confirmed during initialize.
        runtime.setAgentId(normalizedLiveModel);
      }
    }
    const liveEffort = liveExistingBeforeRecord.effort;
    if (liveEffort !== undefined && liveEffort !== capturedExistingEffort && liveEffort !== effectiveEffort) {
      resolvedRecordEffort = liveEffort;
      // Reconcile runtime with the newer offline /effort switch confirmed during initialize.
      runtime.setEffort(liveEffort);
    }
  }
  const effectiveRecordTransportConfig = opts.transportConfig !== undefined
    ? opts.transportConfig
    : liveExistingBeforeRecord?.transportConfig;
  const effectiveRecordTransportConfigVersion = opts.transportConfigVersion ?? liveExistingBeforeRecord?.transportConfigVersion;
  try {
    if (!skipStore) {
      const record = markSessionLaunchIdentity<SessionRecord>({
        ...(opts.incognito ? { incognito: true } : {}),
        name,
        sessionInstanceId: resourceSessionInstanceId,
        runtimeEpoch: resourceRuntimeEpoch,
        ...(hookCredential ? { hookCredential } : {}),
        projectName,
        role,
        agentType,
        projectDir,
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        runtimeType: RUNTIME_TYPES.TRANSPORT,
        providerId: provider.id,
        providerSessionId: runtime.providerSessionId ?? undefined,
        ...(agentType === AGY_SDK_PROVIDER_ID && !opts.incognito ? {
          agyNativeSessionState: transportResumeId || latestSessionInfo?.resumeId
            ? AGY_NATIVE_SESSION_STATE.STARTED : AGY_NATIVE_SESSION_STATE.UNSTARTED,
        } : {}),
        ...(!opts.incognito && usesProviderResumeId(agentType) && (latestSessionInfo?.resumeId ?? transportResumeId)
          ? { providerResumeId: latestSessionInfo?.resumeId ?? transportResumeId }
          : {}),
        ...(isClaudeCodeSdkAgentType(agentType) && transportResumeId ? { ccSessionId: transportResumeId } : {}),
        ...(agentType === 'codex-sdk' && transportResumeId && !opts.incognito ? { codexSessionId: transportResumeId } : {}),
        contextNamespace: contextBootstrap.namespace,
        contextNamespaceDiagnostics: contextBootstrap.diagnostics,
        contextRemoteProcessedFreshness: contextBootstrap.remoteProcessedFreshness,
        contextLocalProcessedFreshness: contextBootstrap.localProcessedFreshness,
        contextRetryExhausted: contextBootstrap.retryExhausted,
        contextSharedPolicyOverride: contextBootstrap.sharedPolicyOverride,
        requestedModel: resolvedRecordModel,
        activeModel: resolvedRecordActiveModel,
        modelDisplay: resolvedRecordModelDisplay,
        // Only write transportConfig when we actually have one — avoid writing `{}`
        // which would clobber a concurrently-set supervision config on the next
        // load cycle. The existing config is already carried via effectiveTransportConfig.
        ...(effectiveRecordTransportConfig || (!opts.incognito && latestSessionInfo?.openCodeStorageOwner) || hermesProfileOwnerKey
          ? {
            transportConfig: {
              ...((opts.fresh ? withoutHermesPendingModelSwitch(effectiveRecordTransportConfig) : effectiveRecordTransportConfig) ?? {}),
              ...(!opts.incognito && latestSessionInfo?.openCodeStorageOwner
                ? { openCodeStorageOwner: latestSessionInfo.openCodeStorageOwner }
                : {}),
              ...(hermesProfileOwnerKey ? { hermesProfileOwnerKey } : {}),
            },
          }
          : {}),
        ...(effectiveRecordTransportConfigVersion !== undefined
          ? { transportConfigVersion: effectiveRecordTransportConfigVersion }
          : {}),
        ...(resolvedRecordModel && agentType === 'qwen' ? { qwenModel: resolvedRecordModel } : {}),
        ...(qwenAuthType ? { qwenAuthType } : {}),
        ...(qwenAuthLimit ? { qwenAuthLimit } : {}),
        ...(availableQwenModels?.length ? { qwenAvailableModels: availableQwenModels } : {}),
        ...getQwenDisplayMetadata({
          model: resolvedRecordModel,
          authType: qwenAuthType,
          authLimit: qwenAuthLimit,
          quotaUsageLabel: qwenAuthType === 'qwen-oauth' ? getQwenOAuthQuotaUsageLabel() : undefined,
        }),
        ...(sdkDisplay ?? {}),
        ...(resolvedRecordEffort ? { effort: resolvedRecordEffort } : {}),
        description,
        appliedIdentityHash: identityPromptHash(finalIdentityPrompt),
        ...(effectiveCcPreset ? { ccPreset: effectiveCcPreset } : {}),
        ...(presetContextWindow ? { presetContextWindow } : {}),
        label,
        parentSession: effectiveParentSession,
        userCreated: effectiveUserCreated,
        // Preserve the flag across session.restart / runtime rebuild so we
        // don't re-inject startup memory into a conversation that already
        // received it. /clear wipes it because `opts.fresh === true`.
        ...(preserveStartupMemoryInject ? { startupMemoryInjected: true } : {}),
        ...(preserveCloudDocsDelivered ? {
          cloudSkillDocsStartupDelivered: true,
          ...(preserveCloudDocsEpoch ? { cloudSkillDocsDeliveredEpoch: preserveCloudDocsEpoch } : {}),
          ...(preserveCloudDocsFingerprint ? { cloudSkillDocsDeliveredFingerprint: preserveCloudDocsFingerprint } : {}),
          ...(preserveCloudDocsVerifiedAt !== undefined ? { cloudSkillDocsLastVerifiedAt: preserveCloudDocsVerifiedAt } : {}),
          ...(preserveCloudDocsActorKey ? { cloudSkillDocsDeliveredActorKey: preserveCloudDocsActorKey } : {}),
          ...(preserveCloudDocsHadNonEmpty !== undefined ? { cloudSkillDocsDeliveredHadNonEmpty: preserveCloudDocsHadNonEmpty } : {}),
          ...(preserveCloudDocsActorStates ? { cloudSkillDocsActorStates: preserveCloudDocsActorStates } : {}),
        } : {}),
        ...(preserveCloudDocsSharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
    ...(preserveCloudDocsPrivateInThread ? { cloudSkillDocsPrivateInThread: true } : {}),
    ...(preserveCloudDocsThreadScope ? { cloudSkillDocsThreadScope: preserveCloudDocsThreadScope } : {}),
        // Carry the dedup ring buffer over so previously-injected memories
        // are not re-injected into the same conversation after a rebuild.
        // recent-injection-history.ts owns writes; we just avoid clobbering.
        ...(preservedRecentInjectionHistory && preservedRecentInjectionHistory.length > 0
          ? { recentInjectionHistory: preservedRecentInjectionHistory }
          : {}),
        ...(preservedSummarySyncFingerprints && preservedSummarySyncFingerprints.length > 0
          ? { summarySyncFingerprints: preservedSummarySyncFingerprints }
          : {}),
        ...(existing?.crossVendorHandoff ? {
          crossVendorHandoff: stripPendingCrossVendorHandoff(
            (getSession(name) ?? existing)?.crossVendorHandoff,
            opts.fresh,
          ),
        } : {}),
      });
      const launchGapEntries = getResendEntries(name);
      if (launchGapEntries.length > 0 && launchGapEntries.every((entry) => !entry.recipient)) {
        const clientMessageIds = launchGapEntries.map((entry) => entry.clientMessageId?.trim() ?? '');
        if (!getTransportQueueStore().bindFreshLaunchRecipient(name, launchRecipient, clientMessageIds)) {
          throw new Error('transport queue fresh-launch recipient binding rejected');
        }
      }
      // Repair legacy NULL recipients and same-instance mixed epochs against
      // the CURRENT persisted SessionRecord before upsert is allowed to rotate
      // runtimeEpoch. Doing this after upsert is too late: the ordinary epoch
      // rebind deliberately rejects mixed rows, which used to leave the new
      // record persisted but the runtime rolled back with
      // "transport queue recipient rotation rejected". The next enqueue could
      // then add yet another epoch to the same aggregate, making cards visible
      // but neither drainable nor cancellable.
      if (runtime.recipientIdentity && !runtime.adoptOrRebindQueueRecipient()) {
        const discarded = runtime.discardDurableQueueStateForRecipientConflict();
        logger.warn(
          { session: name, discarded },
          'Transport queue canonical recipient recovery discarded stale ownership instead of rejecting launch',
        );
      }
      upsertSession(record);
      const persistedRecord = getSession(name);
      const persistedRecipient = recipientFromSessionRecord(persistedRecord);
      const runtimeRecipient = runtime.recipientIdentity;
      if (runtimeRecipient && persistedRecipient
        && (runtimeRecipient.sessionInstanceId !== persistedRecipient.sessionInstanceId
          || runtimeRecipient.runtimeEpoch !== persistedRecipient.runtimeEpoch)) {
        if (!runtime.rebindQueueRecipient(runtimeRecipient, persistedRecipient)) {
          const discarded = runtime.discardDurableQueueStateForRecipientConflict(persistedRecipient);
          logger.warn(
            { session: name, discarded },
            'Transport queue recipient rotation discarded stale ownership instead of rejecting launch',
          );
        }
      }
      emitSessionPersist(persistedRecord ?? record, name);
    }

    if (skipStore && agentType === AGY_SDK_PROVIDER_ID && existing && !opts.incognito) {
      const current = getSession(name);
      if (!current || current.sessionInstanceId !== existing.sessionInstanceId) throw new Error('AG launch owner changed');
      upsertSession({ ...current, providerSessionId: providerSid ?? undefined,
        providerResumeId: latestSessionInfo?.resumeId ?? transportResumeId,
        agyNativeSessionState: latestSessionInfo?.resumeId || transportResumeId
          ? AGY_NATIVE_SESSION_STATE.STARTED : AGY_NATIVE_SESSION_STATE.UNSTARTED });
      const recipient = recipientFromSessionRecord(getSession(name));
      if (recipient && runtime.recipientIdentity && !runtime.adoptOrRebindQueueRecipient()) throw new Error('AG launch recipient changed');
    }
    agyLaunchCommitted = true;
    opts.preparePendingHandoff?.(runtime);
    if (agentType === AGY_SDK_PROVIDER_ID) wireTransportProviderReadyDrain(runtime, name);
    emitSessionEvent('started', name, 'idle');
    logger.info({ session: name, agentType, providerId: provider.id }, 'Launched transport session');
  } catch (err) {
    // Rollback runtime + route on persistence failure
    transportRuntimes.delete(name);
    if (providerSid) unregisterProviderRoute(providerSid);
    throw err;
  }
  } finally {
    releasePendingHookCredential?.();
    releasePendingHookCredential = undefined;
    clearCurrentLaunchBinding();
  }

  // Drain any messages queued while the runtime was being (re)built — e.g. if a
  // relaunch stopped the old runtime and the user typed during the gap.
  // Emits user.message on 'sent' for the same reason the reconnect drain
  // does: the enqueue path skipped the emit so the timeline doesn't lie,
  // and now the turn is actually firing.
  //
  // R-Drain fix (audit cae1de69-826) — `await drainResend(...)` so the
  // launch promise (and the per-session relaunch lock held by
  // `runExclusiveSessionRelaunch`) does not resolve until the resend
  // queue has been fully transferred into the runtime. See the matching
  // change in `restoreTransportSessions` above for the full rationale.
  // The old runtime has been killed and cannot complete any lease it left.
  // Reclaim those old-generation handoffs before this runtime creates new ones;
  // the durable attempt counter bounds repeated relaunch recovery.
  await recoverPersistedTransportQueue(runtime, name, 'launch', opts.preserveQueueTracker);
}

interface TransportRecoveryEntry {
  promise: Promise<void>;
  sessionInstanceId?: string;
  createdAt?: number;
  allowAutoHandoff: boolean;
  outcome?: TransportRestoreOutcome;
  autoHandoffAttempted: boolean;
  autoHandoffError?: unknown;
}

export interface EnsureTransportRuntimeResult {
  runtime: TransportSessionRuntime | undefined;
  outcome?: TransportRestoreOutcome;
  autoHandoffAttempted: boolean;
  autoHandoffError?: unknown;
}

interface TransportAutoHandoffEntry {
  promise: Promise<boolean>;
  sessionInstanceId?: string;
  createdAt?: number;
}

const transportRuntimeRecoveries = new Map<string, TransportRecoveryEntry>();
const transportAgyAutoHandoffs = new Map<string, TransportAutoHandoffEntry>();

function isSameSessionOwnerRecord(
  candidate: Pick<SessionRecord, 'sessionInstanceId' | 'createdAt'> | null | undefined,
  expectedInstanceId?: string,
  expectedCreatedAt?: number,
): boolean {
  if (!candidate) return false;
  if (expectedInstanceId) {
    return candidate.sessionInstanceId?.trim() === expectedInstanceId;
  }
  return !candidate.sessionInstanceId && candidate.createdAt === expectedCreatedAt;
}

/**
 * True only when `sessionName` has queued resend/durable input owned by the
 * given session instance (never by a prior replaced same-named instance or an
 * unattributed in-memory entry).
 */
export function hasOwnedPendingTransportInput(
  sessionName: string,
  record?: Pick<SessionRecord, 'sessionInstanceId' | 'runtimeEpoch' | 'createdAt'> | null,
): boolean {
  const instanceId = record?.sessionInstanceId?.trim();
  const resendEntries = getResendEntries(sessionName);
  if (resendEntries.some((entry) => !!instanceId && entry.recipient?.sessionInstanceId === instanceId)) {
    return true;
  }
  if (resendEntries.some((entry) => !!entry.recipient?.sessionInstanceId && entry.recipient.sessionInstanceId !== instanceId)) {
    return false;
  }
  const recipient = recipientFromSessionRecord(record);
  const queueStore = getTransportQueueStore();
  if (recipient) {
    if (queueStore.queueBelongsTo(sessionName, recipient)) {
      return queueStore.hasQueuedEntries(sessionName);
    }
    const bound = queueStore.boundRecipient(sessionName);
    if (bound && instanceId && bound.sessionInstanceId === instanceId) {
      return queueStore.hasQueuedEntries(sessionName);
    }
    if (!bound && queueStore.hasLegacyRecipientRows(sessionName) && typeof record?.createdAt === 'number') {
      const snapshot = queueStore.readSnapshot(sessionName);
      return snapshot.pendingMessageEntries.some((entry) => entry.createdAt > record.createdAt!);
    }
    return false;
  }
  return false;
}

async function runCoalescedUnrecoverableAgyAutoHandoff(
  record: SessionRecord,
  expectedInstanceId?: string,
  expectedCreatedAt?: number,
): Promise<boolean> {
  const ownerInstanceId = expectedInstanceId ?? record.sessionInstanceId?.trim();
  const ownerCreatedAt = expectedCreatedAt ?? record.createdAt;
  const existingHandoff = transportAgyAutoHandoffs.get(record.name);
  if (existingHandoff) {
    const existingAttempted = await existingHandoff.promise;
    const afterExisting = getSession(record.name);
    if (!afterExisting || !isSameSessionOwnerRecord(afterExisting, ownerInstanceId, ownerCreatedAt)) return false;
    if (getTransportRuntime(record.name)?.providerSessionId) return true;
    if (ownerInstanceId
      ? existingHandoff.sessionInstanceId === ownerInstanceId
      : !existingHandoff.sessionInstanceId && existingHandoff.createdAt === ownerCreatedAt) {
      return existingAttempted;
    }
  }
  const isAutoHandoffAuthorizedFor = (cur: SessionRecord | null | undefined): cur is SessionRecord => Boolean(
    cur
    && !isIncognitoSession(cur)
    && isSameSessionOwnerRecord(cur, ownerInstanceId, ownerCreatedAt)
    && !getTransportRuntime(cur.name)?.providerSessionId
    && isUnrecoverableAgySession({ ...cur, hasLiveRuntime: false })
    && hasOwnedPendingTransportInput(cur.name, cur),
  );
  const handoff = (async (): Promise<boolean> => {
    const latest = getSession(record.name);
    if (!isAutoHandoffAuthorizedFor(latest)) return false;
    // Preserve any unbound runtime queue before fresh handoff relaunch; never clearResend.
    const unboundRuntime = getTransportRuntime(latest.name);
    if (unboundRuntime) {
      const preservation = preserveTransportRuntimeQueuesToResend(latest.name, unboundRuntime);
      await (preservation.preservedCount > 0
        ? stopTransportRuntimeSession(latest.name, { preserveTransportQueue: true })
        : stopTransportRuntimeSession(latest.name)).catch(() => {});
    }
    const afterStop = getSession(record.name);
    if (!isAutoHandoffAuthorizedFor(afterStop)) return false;
    await relaunchSessionWithSettings(
      afterStop,
      { fresh: true, handoff: true },
      {
        preserveRestoreBackoffOnFailure: true,
        beforeLaunchCommit: () => isAutoHandoffAuthorizedFor(getSession(record.name)),
      },
    );
    return true;
  })();
  const entry: TransportAutoHandoffEntry = {
    promise: handoff,
    sessionInstanceId: ownerInstanceId,
    createdAt: ownerCreatedAt,
  };
  transportAgyAutoHandoffs.set(record.name, entry);
  try {
    return await handoff;
  } finally {
    if (transportAgyAutoHandoffs.get(record.name) === entry) {
      transportAgyAutoHandoffs.delete(record.name);
    }
  }
}

/**
 * Ensure one persisted transport session has a live provider-bound runtime.
 *
 * Unlike the bulk startup warm restore, this is an on-demand, session-scoped
 * recovery path for work that cannot wait for every provider/session ahead of
 * it in the startup queue. Concurrent callers await the same recovery instead
 * of observing the missing runtime and failing or launching duplicates.
 */
export async function ensureTransportRuntimeAvailableWithOutcome(
  sessionName: string,
  options: {
    /** A message was just delivered to this session: attempt the restore even inside a backoff window. */
    bypassBackoff?: boolean;
    /** Exact owning session instance id captured at ingress; aborts cleanly on replacement. */
    expectedSessionInstanceId?: string;
    /** Fallback owning createdAt when caller record has no sessionInstanceId. */
    expectedCreatedAt?: number;
    /** Skip automatic handoff fallback (e.g. passive browser subscribe warm-restore with no input). */
    skipAutoHandoff?: boolean;
    /** Rethrow auto-handoff failure so interactive callers can surface it immediately. */
    rethrowOnAutoHandoffFailure?: boolean;
  } = {},
): Promise<EnsureTransportRuntimeResult> {
  // Recovery launches/restores a runtime and drains its queue: daemon-only work.
  if (isNonDaemonProcess()) return { runtime: undefined, autoHandoffAttempted: false };
  const initialRecord = getSession(sessionName);
  if (!initialRecord) return { runtime: undefined, autoHandoffAttempted: false };
  const expectedInstanceId = options.expectedSessionInstanceId?.trim() || initialRecord.sessionInstanceId?.trim();
  const expectedCreatedAt = options.expectedCreatedAt ?? initialRecord.createdAt;
  if (!isSameSessionOwnerRecord(initialRecord, expectedInstanceId, expectedCreatedAt)) {
    return { runtime: undefined, autoHandoffAttempted: false };
  }
  const existing = getTransportRuntime(sessionName);
  if (existing?.providerSessionId) {
    return {
      runtime: existing,
      outcome: {
        status: 'bound',
        sessionInstanceId: initialRecord.sessionInstanceId?.trim(),
        fingerprint: transportRestoreFingerprint(initialRecord),
      },
      autoHandoffAttempted: false,
    };
  }

  // A restore that already proved permanently unbound for this exact record
  // state is not retried until its backoff window ends or the record/provider
  // changes (fingerprint / provider reconnect). Sends bypass this.
  if (!options.bypassBackoff) {
    if (isTransportRestoreBackedOff(sessionName, transportRestoreFingerprint(initialRecord))) {
      return {
        runtime: undefined,
        outcome: {
          status: 'definitive_unbound',
          sessionInstanceId: initialRecord.sessionInstanceId?.trim(),
          fingerprint: transportRestoreFingerprint(initialRecord),
        },
        autoHandoffAttempted: false,
      };
    }
  }

  let recoveryEntry = transportRuntimeRecoveries.get(sessionName);
  if (recoveryEntry) {
    await recoveryEntry.promise.catch(() => {});
    const afterWait = getSession(sessionName);
    if (!afterWait || !isSameSessionOwnerRecord(afterWait, expectedInstanceId, expectedCreatedAt)) {
      return { runtime: undefined, autoHandoffAttempted: false };
    }
    const afterRuntime = getTransportRuntime(sessionName);
    if (afterRuntime?.providerSessionId) {
      return {
        runtime: afterRuntime,
        outcome: {
          status: 'bound',
          sessionInstanceId: afterWait.sessionInstanceId?.trim(),
          fingerprint: transportRestoreFingerprint(afterWait),
        },
        autoHandoffAttempted: recoveryEntry.autoHandoffAttempted,
      };
    }
    const sameInstanceRecovery = expectedInstanceId
      ? recoveryEntry.sessionInstanceId === expectedInstanceId
      : !recoveryEntry.sessionInstanceId && recoveryEntry.createdAt === expectedCreatedAt;
    const needsRetryForNewlyQueuedOwnedInput = recoveryEntry.outcome?.status === 'definitive_unbound'
      && !recoveryEntry.autoHandoffAttempted
      && !options.skipAutoHandoff
      && hasOwnedPendingTransportInput(sessionName, afterWait);
    if (sameInstanceRecovery && (recoveryEntry.allowAutoHandoff || options.skipAutoHandoff) && !needsRetryForNewlyQueuedOwnedInput) {
      if (options.rethrowOnAutoHandoffFailure && recoveryEntry.autoHandoffError) {
        throw recoveryEntry.autoHandoffError;
      }
      return {
        runtime: undefined,
        outcome: recoveryEntry.outcome,
        autoHandoffAttempted: recoveryEntry.autoHandoffAttempted,
        autoHandoffError: recoveryEntry.autoHandoffError,
      };
    }
    recoveryEntry = undefined;
  }

  const createdEntry: TransportRecoveryEntry = {
    promise: Promise.resolve(),
    sessionInstanceId: expectedInstanceId,
    createdAt: expectedCreatedAt,
    allowAutoHandoff: !options.skipAutoHandoff,
    autoHandoffAttempted: false,
  };
  const recovery = (async () => {
    const inFlightLaunch = transportLaunchInFlight.get(sessionName);
    if (inFlightLaunch) await inFlightLaunch.catch(() => {});
    const inFlightRestore = transportSessionRestoreInFlight.get(sessionName);
    if (inFlightRestore) await inFlightRestore.catch(() => {});
    const inFlightHandoff = transportAgyAutoHandoffs.get(sessionName);
    if (inFlightHandoff) await inFlightHandoff.promise.catch(() => {});

    const record = getSession(sessionName);
    if (!record || !isSameSessionOwnerRecord(record, expectedInstanceId, expectedCreatedAt)) {
      createdEntry.outcome = {
        status: 'stale_authority',
        sessionInstanceId: record?.sessionInstanceId?.trim(),
        fingerprint: record ? transportRestoreFingerprint(record) : '',
      };
      return;
    }
    if (!isTransportAgent(record.agentType as AgentType) || isIncognitoSession(record)) return;
    const runtime = getTransportRuntime(sessionName);
    if (runtime?.providerSessionId) {
      createdEntry.outcome = {
        status: 'bound',
        sessionInstanceId: record.sessionInstanceId?.trim(),
        fingerprint: transportRestoreFingerprint(record),
      };
      return;
    }
    if (runtime) {
      // Registered but unbound (half-dead — e.g. post-cancel / mid-init
      // error): preserve queued work before replacing it.
      const preservation = preserveTransportRuntimeQueuesToResend(sessionName, runtime);
      if (preservation.preservedCount > 0) {
        logger.info({ sessionName, ...preservation }, 'preserved transport runtime queues before on-demand recovery');
      }
      await (preservation.preservedCount > 0
        ? stopTransportRuntimeSession(sessionName, { preserveTransportQueue: true })
        : stopTransportRuntimeSession(sessionName)).catch(() => {});
      if (!isSameSessionOwnerRecord(getSession(sessionName), expectedInstanceId, expectedCreatedAt)) {
        createdEntry.outcome = { status: 'stale_authority', sessionInstanceId: getSession(sessionName)?.sessionInstanceId?.trim(), fingerprint: '' };
        return;
      }
    }
    const providerId = record.providerId ?? record.agentType;
    await ensureProviderConnected(providerId, {});
    const afterConnect = getSession(sessionName);
    if (!afterConnect || !isSameSessionOwnerRecord(afterConnect, expectedInstanceId, expectedCreatedAt)) {
      createdEntry.outcome = { status: 'stale_authority', sessionInstanceId: afterConnect?.sessionInstanceId?.trim(), fingerprint: '' };
      return;
    }
    const restoreOutcomes = new Map<string, TransportRestoreOutcome>();
    const shouldProbeViaRestore = Boolean(afterConnect.providerSessionId)
      || (providerId === AGY_SDK_PROVIDER_ID && afterConnect.agyNativeSessionState !== AGY_NATIVE_SESSION_STATE.UNSTARTED);
    if (shouldProbeViaRestore) {
      await restoreTransportSessions(providerId, {
        sessionName,
        concurrency: 1,
        interSessionDelayMs: 0,
        outcomes: restoreOutcomes,
      });
      createdEntry.outcome = restoreOutcomes.get(sessionName);
    } else if (!isUnrecoverableAgySession({ ...afterConnect, hasLiveRuntime: false })) {
      await launchTransportSession(buildTransportResumeLaunchOpts(afterConnect));
    }

    if (getTransportRuntime(sessionName)?.providerSessionId) {
      const boundRec = getSession(sessionName) ?? afterConnect;
      createdEntry.outcome = {
        status: 'bound',
        sessionInstanceId: boundRec.sessionInstanceId?.trim(),
        fingerprint: transportRestoreFingerprint(boundRec),
      };
      return;
    }
    if (options.skipAutoHandoff) return;
    const latest = getSession(sessionName);
    if (!latest || isIncognitoSession(latest)) return;
    if (!isSameSessionOwnerRecord(latest, expectedInstanceId, expectedCreatedAt)) {
      createdEntry.outcome = { status: 'stale_authority', sessionInstanceId: latest.sessionInstanceId?.trim(), fingerprint: transportRestoreFingerprint(latest) };
      return;
    }
    if (!isUnrecoverableAgySession({ ...latest, hasLiveRuntime: false })) return;
    if (transportLaunchInFlight.has(sessionName) || transportSessionRestoreInFlight.has(sessionName)) return;

    // Only auto-handoff when THIS exact restore probe confirmed a definitive unbound
    // state for THIS exact instance & fingerprint (never on transient RPC/list failures).
    const outcome = restoreOutcomes.get(sessionName);
    createdEntry.outcome = outcome;
    if (!outcome || outcome.status !== 'definitive_unbound') return;
    if (expectedInstanceId ? outcome.sessionInstanceId !== expectedInstanceId : Boolean(outcome.sessionInstanceId)) return;
    if (outcome.fingerprint !== transportRestoreFingerprint(latest)) return;

    // Require CURRENT live owned pending input (never historical capture if user stopped/cleared).
    if (!hasOwnedPendingTransportInput(sessionName, latest)) return;

    // Also refuse auto-handoff if durable queued entries strictly belong to another instance.
    const pendingEntries = getResendEntries(sessionName);
    const hasForeignResend = pendingEntries.length > 0 && pendingEntries.every((entry) => (
      !!entry.recipient?.sessionInstanceId && entry.recipient.sessionInstanceId !== latest.sessionInstanceId
    ));
    const bound = getTransportQueueStore().boundRecipient(sessionName);
    const hasForeignDurable = !!bound?.sessionInstanceId && bound.sessionInstanceId !== latest.sessionInstanceId;
    if (hasForeignResend || hasForeignDurable) return;

    createdEntry.autoHandoffAttempted = true;
    try {
      const attempted = await runCoalescedUnrecoverableAgyAutoHandoff(latest, expectedInstanceId, expectedCreatedAt);
      createdEntry.autoHandoffAttempted = attempted;
      if (attempted && getTransportRuntime(sessionName)?.providerSessionId) {
        const afterHandoff = getSession(sessionName) ?? latest;
        createdEntry.outcome = {
          status: 'bound',
          sessionInstanceId: afterHandoff.sessionInstanceId?.trim(),
          fingerprint: transportRestoreFingerprint(afterHandoff),
        };
      }
    } catch (err) {
      if ((err as { autoHandoffAborted?: boolean } | null)?.autoHandoffAborted) {
        createdEntry.autoHandoffAttempted = false;
        return;
      }
      createdEntry.autoHandoffError = err;
      const afterErr = getSession(sessionName);
      if (afterErr && isSameSessionOwnerRecord(afterErr, expectedInstanceId, expectedCreatedAt)) {
        noteTransportRestoreUnbound(
          afterErr.name,
          afterErr.providerId ?? afterErr.agentType,
          transportRestoreFingerprint(afterErr),
          'auto_handoff_failed',
        );
      }
      logger.warn({ err, sessionName: latest.name }, 'AGY unrecoverable session automatic handoff failed; preserving queued messages');
    }
  })();
  createdEntry.promise = recovery;
  transportRuntimeRecoveries.set(sessionName, createdEntry);

  try {
    await recovery;
  } finally {
    if (transportRuntimeRecoveries.get(sessionName) === createdEntry) {
      transportRuntimeRecoveries.delete(sessionName);
    }
  }
  if (options.rethrowOnAutoHandoffFailure && createdEntry.autoHandoffError) {
    throw createdEntry.autoHandoffError;
  }
  if (!isSameSessionOwnerRecord(getSession(sessionName), expectedInstanceId, expectedCreatedAt)) {
    return { runtime: undefined, outcome: { status: 'stale_authority', fingerprint: '' }, autoHandoffAttempted: createdEntry.autoHandoffAttempted };
  }
  const restored = getTransportRuntime(sessionName);
  return {
    runtime: restored?.providerSessionId ? restored : undefined,
    outcome: createdEntry.outcome,
    autoHandoffAttempted: createdEntry.autoHandoffAttempted,
    autoHandoffError: createdEntry.autoHandoffError,
  };
}

export async function ensureTransportRuntimeAvailable(
  sessionName: string,
  options: {
    /** A message was just delivered to this session: attempt the restore even inside a backoff window. */
    bypassBackoff?: boolean;
    /** Exact owning session instance id captured at ingress; aborts cleanly on replacement. */
    expectedSessionInstanceId?: string;
    /** Fallback owning createdAt when caller record has no sessionInstanceId. */
    expectedCreatedAt?: number;
    /** Skip automatic handoff fallback (e.g. passive browser subscribe warm-restore with no input). */
    skipAutoHandoff?: boolean;
    /** Rethrow auto-handoff failure so interactive callers can surface it immediately. */
    rethrowOnAutoHandoffFailure?: boolean;
  } = {},
): Promise<TransportSessionRuntime | undefined> {
  if (isNonDaemonProcess()) return undefined;
  const result = await ensureTransportRuntimeAvailableWithOutcome(sessionName, options);
  return result.runtime;
}

export async function ensureTransportRuntimeForPendingResend(
  sessionName: string,
  options: {
    bypassBackoff?: boolean;
    expectedSessionInstanceId?: string;
    /**
     * A user message was just queued for this session: if the restore proves the
     * session can never be restored (permanent-by-construction), say so once per
     * backoff step. The message itself stays queued.
     */
    notifyIfPermanentlyUnbound?: boolean;
  } = {},
): Promise<void> {
  if (isNonDaemonProcess()) return;
  try {
    const runtime = await ensureTransportRuntimeAvailable(sessionName, {
      bypassBackoff: options.bypassBackoff,
      expectedSessionInstanceId: options.expectedSessionInstanceId,
    });
    if (!runtime && options.notifyIfPermanentlyUnbound) emitTransportRestoreUnboundNotice(sessionName);
  } catch (err) {
    logger.error({ err, sessionName }, 'ensureTransportRuntimeForPendingResend failed');
  }
}

function emitTransportRestoreUnboundNotice(sessionName: string): void {
  const record = getSession(sessionName);
  if (!record) return;
  if (!claimTransportRestoreNotice(sessionName, transportRestoreFingerprint(record))) return;
  const noticeCode = isUnrecoverableAgySession({ ...record, hasLiveRuntime: false })
    ? DAEMON_USER_NOTICE_CODE.AGY_RESUME_UNAVAILABLE
    : DAEMON_USER_NOTICE_CODE.TRANSPORT_RESTORE_UNBOUND;
  timelineEmitter.emit(sessionName, 'assistant.text', {
    ...createDaemonUserNoticePayload(noticeCode),
    streaming: false,
    memoryExcluded: true,
  }, { source: 'daemon', confidence: 'high' });
}

export async function launchSession(opts: LaunchOpts): Promise<void> {
  if (!isSessionAgentType(opts.agentType)) {
    throw unsupportedAgentTypeError(String(opts.agentType));
  }
  // Transport-backed agents don't use tmux — delegate to dedicated handler
  if (isTransportAgent(opts.agentType)) {
    await launchTransportSession(opts);
    return;
  }
  if (opts.fresh && opts.handoffLaunchGeneration === undefined) {
    invalidateFreshCrossVendorHandoff(opts.name);
  }

  const { name, projectName, role, agentType, projectDir, skipStore, extraEnv, fresh, label } = opts;
  const driver = getDriver(agentType);
  const agentVersion = await getAgentVersion(agentType);

  // Configure agent-specific hooks/signals
  if (agentType === 'claude-code') {
    await setupCCStopHook().catch((e) => logger.warn({ err: e }, 'CC hook setup failed'));
  } else if (agentType === 'codex') {
    await setupCodexNotify(projectDir, name).catch((e) => logger.warn({ err: e }, 'Codex notify setup failed'));
  } else if (agentType === 'opencode') {
    const oc = driver as OpenCodeDriver;
    await oc.ensurePermissions(projectDir).catch((e) => logger.warn({ err: e }, 'OpenCode permissions failed'));
    await setupOpenCodePlugin(projectDir, name).catch((e) => logger.warn({ err: e }, 'OpenCode plugin setup failed'));
  }

  const storedBeforeLaunch = getSession(name);
  const isShellAgent = isShellLikeAgentType(agentType);
  let useRustPty = false;
  let exists = false;
  if (isShellAgent && (storedBeforeLaunch?.terminalBackend === 'rust-pty' || rustPtyHost.hasSession(name))) {
    exists = rustPtyHost.isAlive(name);
    useRustPty = exists ? true : (await resolvePreferredShellBackend()) === 'rust-pty';
  } else {
    const tmuxAlive = await sessionExists(name);
    if (tmuxAlive) {
      exists = true;
      useRustPty = false;
    } else {
      exists = false;
      useRustPty = isShellAgent && (await resolvePreferredShellBackend()) === 'rust-pty';
    }
  }
  const activeBackend: 'rust-pty' | 'tmux' = useRustPty ? 'rust-pty' : 'tmux';
  const pendingHandoffOnRestart = !fresh && !isShellLikeAgentType(agentType) ? storedBeforeLaunch?.crossVendorHandoff?.pending : undefined;
  const resourceSessionInstanceId = storedBeforeLaunch?.sessionInstanceId ?? randomUUID();
  const resourceRuntimeEpoch = !exists ? randomUUID() : storedBeforeLaunch?.runtimeEpoch ?? randomUUID();
  // Inject both the display identity and the exact logical/runtime owner tuple.
  // Only a pane this call creates receives the new environment; an adopted live pane keeps the process (and credential, if any) it has.
  const hookCredential = exists ? storedBeforeLaunch?.hookCredential : mintHookCredential();
  // A missing tmux pane can be a non-fresh crash restart of the same logical
  // conversation. Only explicit fresh launches or genuinely new records reset
  // the conversation-lifetime summary ledger.
  if (fresh || (!exists && !storedBeforeLaunch)) clearSummarySyncHistory(name);

  let ccSessionId = opts.ccSessionId;
  if (agentType === 'claude-code' && !fresh) {
    const stored = getSession(name)?.ccSessionId;
    if (stored) {
      ccSessionId = stored;
    }
  }

  // No seed file creation for CC — CC ≥2.1.88 crashes on --resume with our seed format.
  // --session-id lets CC create its own JSONL on first interaction.

  let codexSessionId = opts.codexSessionId;
  if (agentType === 'codex' && !fresh && !codexSessionId) codexSessionId = getSession(name)?.codexSessionId;
  let opencodeSessionId = opts.opencodeSessionId;
  if (agentType === 'opencode' && !fresh && !opencodeSessionId) opencodeSessionId = getSession(name)?.opencodeSessionId;
  ({ ccSessionId, codexSessionId } = await resolveStructuredSessionBootstrap({
    sessionName: name,
    agentType,
    projectDir,
    isNewSession: !exists,
    ccSessionId,
    codexSessionId,
  }));

  let launchPresetState: ResolvedProcessPresetLaunchState;
  if (opts.preparedProcessLaunch) {
    const ccPresets = await import('../daemon/cc-presets.js');
    if (storedBeforeLaunch?.ccSessionId && storedBeforeLaunch.ccSessionId !== ccSessionId) {
      ccPresets.syncSessionContextWindow?.(storedBeforeLaunch.ccSessionId, undefined);
    }
    ccPresets.syncSessionContextWindow?.(ccSessionId, opts.preparedProcessLaunch.contextWindow);
    launchPresetState = opts.preparedProcessLaunch;
  } else {
    launchPresetState = await resolveProcessPresetLaunchState({
      agentType,
      ccPreset: (agentType === 'claude-code' || agentType === 'codex') ? opts.ccPreset : undefined,
      requestedModel: opts.requestedModel,
      ccSessionId,
      previousCcSessionId: storedBeforeLaunch?.ccSessionId,
    });
  }
  const mergedEnv: Record<string, string> = buildBundledNodeToolchainEnvOverrides({
    ...extraEnv,
    ...launchPresetState.env,
    ...imcodesStateDirEnv(),
    IMCODES_SESSION: name,
    ...resourceOwnerEnv({ sessionName: name, sessionInstanceId: resourceSessionInstanceId, runtimeEpoch: resourceRuntimeEpoch }),
    ...hookCredentialEnv(hookCredential),
    ...shellHistoryEnv(name, agentType, opts.shellBin),
  }, BACKEND === 'conpty' ? { platform: 'win32' } : undefined);

  const releaseRecovery = (!fresh && !exists && opts.onPostLaunchReady && agentType !== 'shell' && agentType !== 'script')
    ? claimProcessRestartContinuationRecovery(name, resourceRuntimeEpoch)
    : undefined;
  let recoveryHandedOff = false;
  let nativeAgentsFenced = false;
  let launchedNativeAgentFence: SessionRecord['nativeAgentLaunchFence'];
  let registeredProxyOwnerToken: string | undefined;
  let launchCommitted = false;
  const sessionProxyOwnerToken = buildSessionProxyOwnerToken({
    sessionInstanceId: resourceSessionInstanceId,
    runtimeEpoch: resourceRuntimeEpoch,
  });
  const previousProxyOwnerToken = buildSessionProxyOwnerToken(storedBeforeLaunch);
  const releaseProxyLaunch = beginSessionCodexProxyLaunch(name, sessionProxyOwnerToken);
  try {
    if (!exists) {
    if (storedBeforeLaunch) {
      const previousResources = await releaseSessionResources(storedBeforeLaunch);
      if (previousResources.failed > 0) {
        throw new Error(`session resource cleanup failed for ${previousResources.failed} resource(s)`);
      }
    }
    // CC: if JSONL already exists (restart via killSession+newSession), use --resume to
    // launchSession is only for NEW tmux sessions (--session-id for CC).
    // Restarts go through respawnSession which uses respawnPane + --resume.
    let knownOpenCodeSessionIds: string[] | undefined;
    if (agentType === 'opencode' && !opencodeSessionId) {
      const { listOpenCodeSessions } = await import('../daemon/opencode-history.js');
      knownOpenCodeSessionIds = (await listOpenCodeSessions(projectDir, 50)).map((session) => session.id);
    }
    const launchStart = Date.now();
    const proxyBinding = await bindProcessSessionCodexProxy({
      sessionName: name,
      agentType,
      launchPresetState,
      env: mergedEnv,
      ownerToken: sessionProxyOwnerToken,
      previousOwnerToken: previousProxyOwnerToken,
      useRustPty,
      backend: BACKEND,
      ccPreset: (agentType === 'claude-code' || agentType === 'codex') ? opts.ccPreset : undefined,
      ccSessionId,
    });
    registeredProxyOwnerToken = proxyBinding.registeredOwnerToken;
    nativeAgentsFenced = isNativeAgentFenceRequiredForLaunch({ sessionName: name, role, parentSession: opts.parentSession });
    const launchOpts = {
      cwd: projectDir,
      fresh,
      ...(opts.shellBin ? { shellBin: opts.shellBin } : {}),
      ccSessionId,
      codexSessionId,
      ...buildProcessPresetLaunchOptions(agentType, launchPresetState),
      opencodeSessionId,
      nativeAgentsFenced,
    };
    const launchCmd = driver.buildLaunchCommand(name, launchOpts);
    const winLaunch = driver.buildWinLaunchSpec?.(name, launchOpts);
    try {
      if (useRustPty) {
        await rustPtyHost.openSession(name, {
          shellBin: opts.shellBin,
          agentType,
          cwd: projectDir,
          env: {
            ...mergedEnv,
            [IMCODES_SESSION_LABEL_ENV]: label?.trim() || name,
          },
        });
      } else {
        await newSession(name, launchCmd, {
          cwd: projectDir,
          env: mergedEnv,
          ...(winLaunch ? { winLaunch } : {}),
          ...(opts.preparedProcessLaunch?.preparedWinTargets ? { preparedWinTargets: opts.preparedProcessLaunch.preparedWinTargets } : {}),
        });
      }
    } catch (error) {
      const existing = getSession(name);
      if (existing) throw markLaunchFailure(existing, error);
      throw error;
    }
    launchedNativeAgentFence = {
      fence: processLaunchFence(agentType, {
        nativeAgentsFenced,
        // Only an explicit fresh launch without a stored thread id creates a new conversation.
        resumesExistingConversation: !fresh || Boolean(codexSessionId),
      }),
      sessionInstanceId: resourceSessionInstanceId,
      runtimeEpoch: resourceRuntimeEpoch,
      decidedAt: Date.now(),
    };
    if (agentType === 'opencode' && !opencodeSessionId) {
      const { waitForOpenCodeSessionId } = await import('../daemon/opencode-history.js');
      opencodeSessionId = await waitForOpenCodeSessionId(projectDir, {
        updatedAfter: launchStart,
        exactDirectory: projectDir,
        knownSessionIds: knownOpenCodeSessionIds,
      });
    }
    logger.info({ session: name, agentType, ccSessionId, codexSessionId, opencodeSessionId }, 'Launched session');
  }

  // Always record paneId — it changes on each session creation/restart
  const paneId = useRustPty ? undefined : await getPaneId(name).catch(() => undefined);
  if (paneId) {
    const existing = getSession(name);
    if (existing) {
      upsertSession({ ...existing, paneId });
    }
  }

  let familyDisplay: Partial<SessionRecord> | undefined;
  if (agentType === 'codex') {
    let availableCodexModels: string[] | undefined = launchPresetState.availableCodexModels;
    if (!opts.preparedProcessLaunch && !availableCodexModels && opts.ccPreset) {
      const { getPreset, getPresetAvailableModelIds } = await import('../daemon/cc-presets.js');
      const preset = await getPreset(opts.ccPreset);
      if (preset) {
        const models = getPresetAvailableModelIds(preset);
        if (models.length > 0) availableCodexModels = models;
      }
    }
    const existingCodexSession = getSession(name);
    const existingForMerge = existingCodexSession
      ? {
          ...existingCodexSession,
          ccPreset: opts.ccPreset ?? null,
          ...(!opts.ccPreset && existingCodexSession.ccPreset ? { codexAvailableModels: undefined } : {}),
        }
      : undefined;
    const rawDisplay = mergeCodexDisplayMetadata(
      await getCodexRuntimeConfig({ probe: false }).catch(() => ({})),
      existingForMerge,
    );
    familyDisplay = {
      ...rawDisplay,
      ...(availableCodexModels?.length ? { codexAvailableModels: availableCodexModels } : {}),
    };
  } else if (agentType === 'claude-code' && !opts.ccPreset) {
    familyDisplay = undefined;
  }

  if (!skipStore) {
    const existing = getSession(name);
    const summarySyncFingerprints = getSummarySyncFingerprints(name);
    const storedProcessModel = (agentType === 'claude-code' || agentType === 'codex')
      ? ((opts.ccPreset || opts.requestedModel) ? (launchPresetState.resolvedModel ?? opts.requestedModel ?? null) : null)
      : (opts.requestedModel ?? null);
    const record: SessionRecord = {
      name,
      sessionInstanceId: resourceSessionInstanceId,
      runtimeEpoch: resourceRuntimeEpoch,
      ...(hookCredential ? { hookCredential } : {}),
      projectName,
      role,
      agentType,
      agentVersion,
      projectDir,
      state: 'idle',
      restarts: existing?.restarts ?? 0,
      restartTimestamps: existing?.restartTimestamps ?? [],
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
      paneId,
      ...(isShellAgent ? { terminalBackend: activeBackend } : {}),
      ...(ccSessionId ? { ccSessionId } : {}),
      ...(codexSessionId ? { codexSessionId } : {}),
      ...(opencodeSessionId ? { opencodeSessionId } : {}),
      ...(opts.ccPreset ? { ccPreset: opts.ccPreset } : {}),
      ...(launchPresetState.contextWindow ? { presetContextWindow: launchPresetState.contextWindow } : {}),
      ...(storedProcessModel ? {
        requestedModel: storedProcessModel,
        activeModel: storedProcessModel,
        modelDisplay: storedProcessModel,
      } : {}),
      ...(label ? { label } : {}),
      ...(opts.description ? { description: opts.description } : {}),
      ...(!isShellLikeAgentType(agentType) ? (() => {
        const baseline = baselineExplicitIdentity(opts.identityPrompt, { name, projectName, contextNamespace: storedBeforeLaunch?.contextNamespace });
        return baseline ? { appliedIdentityHash: identityPromptHash(baseline) } : {};
      })() : {}),
      ...(opts.shellBin && isShellLikeAgentType(agentType) ? { shellBin: opts.shellBin } : {}),
      ...(opts.parentSession ? { parentSession: opts.parentSession } : {}),
      ...(opts.userCreated ? { userCreated: true } : {}),
      ...(existing?.crossVendorHandoff ? {
        crossVendorHandoff: stripPendingCrossVendorHandoff(
          (getSession(name) ?? existing)?.crossVendorHandoff,
          fresh || isShellLikeAgentType(agentType),
        ),
      } : {}),
      ...(summarySyncFingerprints.length > 0 ? { summarySyncFingerprints } : {}),
      ...(opts.transportConfig ?? existing?.transportConfig
        ? { transportConfig: opts.transportConfig ?? existing?.transportConfig }
        : {}),
      ...(opts.transportConfigVersion ?? existing?.transportConfigVersion !== undefined
        ? { transportConfigVersion: opts.transportConfigVersion ?? existing?.transportConfigVersion }
        : {}),
      ...(familyDisplay ?? {}),
      ...(launchedNativeAgentFence ? { nativeAgentLaunchFence: launchedNativeAgentFence } : {}),
    };
    try {
      if (!useRustPty) await registerTmuxSessionResource(record);
    } catch (error) {
      if (!exists) {
        if (useRustPty) await rustPtyHost.closeSession(name, 'resource_register_failed').catch(() => {});
        else await killSession(name).catch(() => {});
      }
      throw error;
    }
    upsertSession(markSessionLaunchIdentity(record));
    emitSessionPersist(record, name);
  } else {
    const existing = getSession(name);
    if (existing) {
      const merged: SessionRecord = {
        ...existing,
        sessionInstanceId: resourceSessionInstanceId,
        runtimeEpoch: resourceRuntimeEpoch,
        ...(hookCredential ? { hookCredential } : {}),
        ...(paneId ? { paneId } : {}),
        ...(isShellAgent ? { terminalBackend: activeBackend } : {}),
        ...(ccSessionId ? { ccSessionId } : {}),
        ...(codexSessionId ? { codexSessionId } : {}),
        ...(opencodeSessionId ? { opencodeSessionId } : {}),
        ...(opts.qwenModel ? { qwenModel: opts.qwenModel } : {}),
        ...(opts.description ? { description: opts.description } : {}),
        ...(!isShellLikeAgentType(agentType) ? (() => {
          const baseline = baselineExplicitIdentity(opts.identityPrompt, { name, projectName, contextNamespace: existing.contextNamespace });
          return baseline ? { appliedIdentityHash: identityPromptHash(baseline) } : {};
        })() : {}),
        ...(opts.shellBin && isShellLikeAgentType(agentType) ? { shellBin: opts.shellBin } : {}),
        ...(opts.parentSession ? { parentSession: opts.parentSession } : {}),
        ...(opts.userCreated ? { userCreated: true } : {}),
        ...(opts.ccPreset ? { ccPreset: opts.ccPreset } : {}),
      ...(launchPresetState.contextWindow ? { presetContextWindow: launchPresetState.contextWindow } : {}),
        ...(existing.crossVendorHandoff ? {
          crossVendorHandoff: stripPendingCrossVendorHandoff(existing.crossVendorHandoff, fresh || isShellLikeAgentType(agentType)),
        } : {}),
        ...(launchedNativeAgentFence ? { nativeAgentLaunchFence: launchedNativeAgentFence } : {}),
        updatedAt: Date.now(),
      };
      upsertSession(merged);
      const persistedRecord = getSession(name);
      if (persistedRecord && !useRustPty) await registerTmuxSessionResource(persistedRecord);
      emitSessionPersist(merged, name);
    }
  }

  emitSessionEvent('started', name, 'idle');
  launchCommitted = true;

  // Start structured-event watchers for supported agent types
  startStructuredWatcher(name, agentType, projectDir, { ccSessionId, codexSessionId, opencodeSessionId });

    if (fresh) {
      retireRestartContinuation(name);
    }
    // Auto-dismiss startup prompts before delivering the initial context. A
    // selected identity file has already been resolved to bytes by the UI/MCP;
    // process agents must receive those same bytes on their first launch rather
    // than only after a later respawn.
    recoveryHandedOff = true;
    void (async () => {
      try {
        if (!useRustPty && driver.postLaunch) {
          await driver.postLaunch(
            () => capturePane(name),
            (key) => sendKey(name, key),
          ).catch((e) => logger.warn({ err: e, session: name }, 'postLaunch failed'));
        }
        if (isShellLikeAgentType(agentType)) return;
        if (pendingHandoffOnRestart) {
          try {
            const { prepareProcessSessionPrivateWriter, runWithProcessSessionSendLock } = await import('../daemon/command-handler.js');
            let injected = false;
            await runWithProcessSessionSendLock(name, async () => {
              const current = getSession(name);
              if (!current?.crossVendorHandoff?.pending
                || isShellLikeAgentType(current.agentType)
                || current.crossVendorHandoff.pending.cutoff.epoch !== pendingHandoffOnRestart.cutoff.epoch
                || current.crossVendorHandoff.pending.cutoff.seq !== pendingHandoffOnRestart.cutoff.seq) return;
              const writePrivate = await prepareProcessSessionPrivateWriter(name);
              writePrivate(pendingHandoffOnRestart.text);
              injected = true;
            });
            if (injected) {
              const current = getSession(name);
              if (current?.crossVendorHandoff?.pending?.cutoff.epoch === pendingHandoffOnRestart.cutoff.epoch
                && current.crossVendorHandoff.pending.cutoff.seq === pendingHandoffOnRestart.cutoff.seq) {
                const state = current.crossVendorHandoff;
                upsertSession({ ...current, crossVendorHandoff: { ...state, pending: undefined, cutoffs: { ...(state.cutoffs ?? {}), [agentType]: pendingHandoffOnRestart.cutoff } }, updatedAt: Date.now() });
              }
              incrementCounter('handoff.injected', { runtime: RUNTIME_TYPES.PROCESS, source: 'restart' });
            }
          } catch (error) {
            logger.warn({ err: error, session: name }, 'Persisted cross-vendor handoff restore failed');
            incrementCounter('handoff.injection_failed', { runtime: RUNTIME_TYPES.PROCESS, source: 'restart' });
          }
        }
        if (fresh) {
          retireRestartContinuation(name);
        }
        // The same session reference as a restore uses: its PROJECT-scope identity is keyed by the context namespace's project id
        // when the session has one, so leaving it out would look up the project NAME and miss that profile.
        const launchIdentityRef: IdentitySessionRef = {
          name,
          projectName,
          contextNamespace: storedBeforeLaunch?.contextNamespace,
          sessionInstanceId: resourceSessionInstanceId,
          runtimeEpoch: resourceRuntimeEpoch,
          state: 'idle',
        };
        const launchResolved = await resolveIdentityWithGuard(launchIdentityRef, opts.identityPrompt);
        try {
          await deliverProcessInitialContext({
            sessionName: name,
            expectedInstanceId: resourceSessionInstanceId,
            expectedRuntimeEpoch: resourceRuntimeEpoch,
            description: opts.description,
            resolvedIdentity: launchResolved,
            ...(launchPresetState.presetInitMessage ? { extraPartsAfterIdentity: [launchPresetState.presetInitMessage] } : {}),
          });
        } catch (error) {
          logger.warn({ err: error, session: name }, 'Initial session identity injection failed');
        }
        if (!fresh && opts.onPostLaunchReady) {
          try {
            await opts.onPostLaunchReady();
          } catch (err) {
            logger.warn({ err, session: name }, 'Post-launch continuation hook failed');
          }
        }
      } finally {
        releaseRecovery?.();
      }
    })();
  } catch (error) {
    if (!launchCommitted && registeredProxyOwnerToken) {
      unregisterSessionCodexProxyRoute(name, {
        expectedOwnerToken: registeredProxyOwnerToken,
        requireExactOwnerMatch: true,
      });
    }
    if (!recoveryHandedOff) releaseRecovery?.();
    throw error;
  } finally {
    releaseProxyLaunch();
  }
}

/** Bound ops for a session (used by status poller / response collector). */
export function getSessionOps(name: string) {
  return {
    capturePane: () => capturePane(name),
    sendKeys: (keys: string) => sendKeys(name, keys),
    showBuffer: () => showBuffer(),
  };
}

export interface AutoFixProjectConfig {
  projectName: string;
  projectDir: string;
  coderType: AgentType;
  auditorType: AgentType;
  /** Feature branch already checked out in projectDir. */
  featureBranch: string;
}

/**
 * Start sessions for auto-fix mode:
 * - w1 (coder) session: launched in projectDir (feature branch already checked out)
 * - brain session: launched with audit-enhanced system prompt env var so the brain dispatcher
 *   can call registerAutoFixExtensions() on startup
 */
export async function startAutoFixProject(config: AutoFixProjectConfig): Promise<{
  coderSession: string;
  auditorSession: string;
}> {
  const { projectName, projectDir, coderType, auditorType, featureBranch } = config;

  const coderSession = sessionName(projectName, 'w1');
  const auditorSession = sessionName(projectName, 'brain');

  // Worker (coder) session — regular launch in feature branch dir
  await launchSession({
    name: coderSession,
    projectName,
    role: 'w1',
    agentType: coderType,
    projectDir,
  });

  // Brain (auditor) session — set RCC_AUTOFIX_MODE=1 so brain dispatcher enables audit commands
  await launchSession({
    name: auditorSession,
    projectName,
    role: 'brain',
    agentType: auditorType,
    projectDir,
    extraEnv: { RCC_AUTOFIX_MODE: '1', RCC_AUTOFIX_BRANCH: featureBranch },
  });

  logger.info({ projectName, coderSession, auditorSession, featureBranch }, 'Auto-fix sessions started');

  return { coderSession, auditorSession };
}
