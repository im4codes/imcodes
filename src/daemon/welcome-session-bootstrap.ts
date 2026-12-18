import { constants as fsConstants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { access, mkdir, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isClaudeCodeSdkAgentType } from '../../shared/agent-types.js';
import {
  DAEMON_USER_NOTICE_CODE,
  attachDaemonUserNotice,
  formatDaemonUserNoticeEnglish,
} from '../../shared/daemon-user-notices.js';
import {
  WELCOME_FALLBACK_PROVIDER_ID,
  WELCOME_SDK_PROBE_ORDER,
  WELCOME_SENTINEL_FILENAME,
  WELCOME_SESSION_NAME,
  type WelcomeCandidateSdkId,
  type WelcomePrimarySdkId,
} from '../../shared/welcome-sdk-order.js';
import type { AgentAvailabilityMap } from '../../shared/agent-availability.js';
import type { WorkerSessionSyncStatus } from '../../shared/worker-session-snapshot.js';
import { detectInstalledAgentsWithMetadata } from '../agent/agent-availability.js';
import { disconnectOwnedProbeProvider, ensureProviderConnected, getProvider } from '../agent/provider-registry.js';
import { resetOpenCodeCliCache, resolveOpenCodeCliAsyncForSdk } from '../agent/providers/opencode-cli.js';
import { launchTransportSession } from '../agent/session-manager.js';
import type { ProviderConfig, ProviderModelList, TransportProvider } from '../agent/transport-provider.js';
import { isOpenCodeOptedOut } from '../node/install-opencode-cli.js';
import { listSessions, type SessionRecord } from '../store/session-store.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import logger from '../util/logger.js';
import { timelineEmitter } from './timeline-emitter.js';

export {
  WELCOME_FALLBACK_PROVIDER_ID,
  WELCOME_SDK_PROBE_ORDER,
  WELCOME_SENTINEL_FILENAME,
  WELCOME_SESSION_NAME,
  type WelcomeCandidateSdkId,
  type WelcomePrimarySdkId,
};

export const WELCOME_PROJECT_NAME = 'welcome' as const;
export const WELCOME_SESSION_LABEL = 'Welcome' as const;

export const DEFAULT_PROBE_TIMEOUT_MS = 12_000;
export const DEFAULT_FALLBACK_PROBE_TIMEOUT_MS = 30_000;
export const DEFAULT_CLI_INSTALL_WAIT_MS = 45_000;
const OPENCODE_PROVIDER_PREFIX = 'opencode/';
const OPENCODE_BIG_PICKLE_ID = 'opencode/big-pickle';
const OPENCODE_EXCLUDED_FREE_MODELS = new Set<string>([
  'opencode/beam-free',
  'opencode/inkling-2-small-free',
  'opencode/longcat-2.5-free',
]);
const OPENCODE_DEPRIORITIZED_FREE_MODELS = new Set<string>([
  'opencode/glm-5.3-flash-free',
]);

function isOpenCodeFreeSuffix(id: string): boolean {
  return /free/i.test(id.slice(OPENCODE_PROVIDER_PREFIX.length));
}

function isReliableOpenCodeFreeCandidate(id: string): boolean {
  if (!id.startsWith(OPENCODE_PROVIDER_PREFIX)) return false;
  if (OPENCODE_EXCLUDED_FREE_MODELS.has(id)) return false;
  return id === OPENCODE_BIG_PICKLE_ID || isOpenCodeFreeSuffix(id);
}

/**
 * Pick a live keyless OpenCode free model while strictly rejecting non-free and known geo-blocked/deprecated IDs:
 * 1. Confirmed OpenCode `defaultModel` (free or `opencode/big-pickle`, non-excluded & non-deprioritized)
 * 2. `opencode/big-pickle`
 * 3. Reliable verified free models (`*deepseek*free*`, `*nemotron*lightning*free*`, `*mimo*free*`)
 * 4. Other verified non-excluded `opencode/*free*` (deprioritizing slow/flaky IDs)
 * Returns `null` when no verified free OpenCode model is available.
 */
export function selectOpenCodeFreeModel(modelList: ProviderModelList): string | null {
  if (modelList.isAuthenticated !== true || !Array.isArray(modelList.models) || modelList.models.length === 0) {
    return null;
  }
  const verifiedFreeCandidates = modelList.models.filter(
    (m) => typeof m.id === 'string' && isReliableOpenCodeFreeCandidate(m.id),
  );
  if (verifiedFreeCandidates.length === 0) return null;

  if (
    typeof modelList.defaultModel === 'string'
    && verifiedFreeCandidates.some((m) => m.id === modelList.defaultModel)
    && !OPENCODE_DEPRIORITIZED_FREE_MODELS.has(modelList.defaultModel)
  ) {
    return modelList.defaultModel;
  }

  const bigPickle = verifiedFreeCandidates.find((m) => m.id === OPENCODE_BIG_PICKLE_ID);
  if (bigPickle) return bigPickle.id;

  const preferredPatterns: RegExp[] = [
    /^opencode\/.*deepseek.*free/i,
    /^opencode\/.*nemotron.*lightning.*free/i,
    /^opencode\/.*mimo.*free/i,
  ];
  for (const pattern of preferredPatterns) {
    const match = verifiedFreeCandidates.find((m) => pattern.test(m.id));
    if (match) return match.id;
  }

  const otherFree = verifiedFreeCandidates.find(
    (m) => !OPENCODE_DEPRIORITIZED_FREE_MODELS.has(m.id),
  );
  if (otherFree) return otherFree.id;

  return verifiedFreeCandidates[0]?.id ?? null;
}

export interface WelcomeWorkerSyncOutcomeLike {
  status: WorkerSessionSyncStatus;
  remoteSessionCount?: number;
  remoteSubSessionCount?: number;
}

export interface WelcomeSentinelRecord {
  status: 'created' | 'skipped_existing_sessions';
  at: number;
  serverId?: string;
  sessionName?: string;
  agentType?: string;
  model?: string;
  fallbackUsed?: boolean;
}

export interface WelcomeSdkProbeSelection {
  providerId: WelcomeCandidateSdkId;
  model: string;
}

export type WelcomeBootstrapResult =
  | { status: 'skipped_opt_out' }
  | { status: 'already_bootstrapped' }
  | { status: 'deferred_worker_sync' }
  | { status: 'skipped_existing_sessions' }
  | { status: 'no_available_sdk'; backgroundInstallActive?: true }
  | {
    status: 'created';
    sessionName: string;
    agentType: WelcomeCandidateSdkId;
    model: string;
    fallbackUsed: boolean;
  };

export interface WelcomeProbeCandidateDeps {
  installedAgents: Partial<AgentAvailabilityMap>;
  ensureProviderConnected: (
    id: string,
    config: ProviderConfig,
    options?: { signal?: AbortSignal; probe?: boolean; cleanupTimeoutMs?: number },
  ) => Promise<Pick<TransportProvider, 'listModels'>>;
  disconnectProvider?: (id: string) => Promise<void>;
  disconnectOwnedProvider?: (
    id: string,
    provider: Pick<TransportProvider, 'listModels'>,
    cleanupTimeoutMs?: number,
  ) => Promise<void>;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  onDiagnostic?: (reason: string) => void;
}

export interface WelcomeBootstrapDeps {
  stateDir?: string;
  serverId?: string;
  env?: NodeJS.ProcessEnv;
  /** Must be explicitly set `true` when exercising bootstrap logic under Vitest/`NODE_ENV=test`. */
  allowInTest?: boolean;
  now?: () => number;
  hasWorkerCreds?: boolean;
  workerSyncOutcome?: WelcomeWorkerSyncOutcomeLike | null;
  probeTimeoutMs?: number;
  fallbackProbeTimeoutMs?: number;
  cliInstallWaitMs?: number;
  allowBackgroundInstall?: boolean;
  preDetectedAgents?: Partial<AgentAvailabilityMap>;
  hasOpenCodeCliBinary?: () => Promise<boolean> | boolean;
  listSessions?: () => Pick<SessionRecord, 'name'>[];
  detectInstalledAgents?: () => Promise<Partial<AgentAvailabilityMap>>;
  installOpenCodeCli?: () => Promise<{ status: string; path?: string; reason?: string }>;
  refreshOpenCodeTransport?: () => Promise<boolean> | boolean;
  onAgentsRefreshed?: (agents: Partial<AgentAvailabilityMap>, checkedAt: number) => Promise<void> | void;
  onBackgroundBootstrapResult?: (result: WelcomeBootstrapResult) => Promise<void> | void;
  ensureProviderConnected?: (
    id: string,
    config: ProviderConfig,
    options?: { signal?: AbortSignal; probe?: boolean; cleanupTimeoutMs?: number },
  ) => Promise<Pick<TransportProvider, 'listModels'>>;
  disconnectProvider?: (id: string) => Promise<void>;
  launchSession?: (opts: {
    name: string;
    projectName: string;
    role: 'brain';
    agentType: WelcomeCandidateSdkId;
    projectDir: string;
    fresh: true;
    ccSessionId?: string;
    label: string;
    requestedModel: string;
  }) => Promise<void>;
  emitTimelineNotice?: (
    sessionId: string,
    payload: Record<string, unknown>,
  ) => void;
  onSessionCreated?: () => Promise<void> | void;
}

const singleFlightBySentinel = new Map<string, Promise<WelcomeBootstrapResult>>();
const openCodeInstallInFlight = new Map<string, Promise<void>>();
const openCodeInstallPhaseInFlight = new Map<string, Promise<boolean>>();

async function withBoundedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T | null> {
  if (!(timeoutMs > 0)) return await promise;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve(null);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const DEFAULT_PROBE_CLEANUP_TIMEOUT_MS = 2_000;

/**
 * Probe one transport SDK without burning LLM tokens.
 * Uninstalled SDKs are skipped immediately; hung or unauthenticated probes fail soft (`null`).
 */
export async function probeWelcomeSdkCandidate(
  providerId: WelcomeCandidateSdkId,
  deps: WelcomeProbeCandidateDeps,
): Promise<WelcomeSdkProbeSelection | null> {
  const entry = deps.installedAgents[providerId];
  if (entry?.installed !== true) {
    deps.onDiagnostic?.(entry?.reason ?? 'not_installed');
    return null;
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_PROBE_CLEANUP_TIMEOUT_MS;
  const probeAbort = new AbortController();
  let timedOut = false;
  let connectedProvider: Pick<TransportProvider, 'listModels'> | undefined;
  let modelList: ProviderModelList | null = null;

  const cleanupProviderInstance = async (instance?: Pick<TransportProvider, 'listModels'>) => {
    if (instance && deps.disconnectOwnedProvider) {
      const ownPromise = deps.disconnectOwnedProvider(providerId, instance, cleanupTimeoutMs);
      await withBoundedTimeout(ownPromise.catch(() => {}), cleanupTimeoutMs + 50);
      return;
    }
    if (!deps.disconnectOwnedProvider && deps.disconnectProvider) {
      await withBoundedTimeout(deps.disconnectProvider(providerId).catch(() => {}), cleanupTimeoutMs);
    }
  };

  try {
    modelList = await withBoundedTimeout(
      (async () => {
        const connectPromise = deps.ensureProviderConnected(providerId, {}, {
          signal: probeAbort.signal,
          probe: true,
          cleanupTimeoutMs,
        });
        void connectPromise.then(
          (lateProvider) => {
            if (probeAbort.signal.aborted && lateProvider && lateProvider !== connectedProvider) {
              void cleanupProviderInstance(lateProvider);
            }
          },
          () => {},
        );
        const provider = await connectPromise;
        connectedProvider = provider;
        if (probeAbort.signal.aborted) return null;
        if (typeof provider.listModels !== 'function') return null;
        const listPromise = provider.listModels(true);
        void listPromise.catch(() => {});
        return await listPromise;
      })(),
      timeoutMs,
      () => {
        timedOut = true;
        probeAbort.abort();
      },
    );
  } catch (err) {
    probeAbort.abort();
    logger.debug({ err, providerId }, 'welcome bootstrap: SDK probe failed');
    await cleanupProviderInstance(connectedProvider);
    deps.onDiagnostic?.(err instanceof Error ? err.message : String(err));
    return null;
  }

  if (timedOut) {
    await cleanupProviderInstance(connectedProvider);
  }

  if (
    !modelList
    || modelList.isAuthenticated !== true
    || modelList.modelCatalogSource === 'static-fallback'
    || !Array.isArray(modelList.models)
    || modelList.models.length === 0
  ) {
    if (!timedOut && providerId === WELCOME_FALLBACK_PROVIDER_ID) {
      await cleanupProviderInstance(connectedProvider);
    }
    const reason = timedOut
      ? 'timeout'
      : !modelList
        ? 'empty_catalog'
        : modelList.isAuthenticated !== true
          ? 'unauthenticated'
          : modelList.modelCatalogSource === 'static-fallback'
            ? 'static_fallback'
            : 'no_models';
    deps.onDiagnostic?.(reason);
    return null;
  }

  if (providerId === WELCOME_FALLBACK_PROVIDER_ID) {
    const freeModel = selectOpenCodeFreeModel(modelList);
    if (!freeModel) {
      await cleanupProviderInstance(connectedProvider);
      deps.onDiagnostic?.('no_free_model');
    }
    return freeModel ? { providerId, model: freeModel } : null;
  }

  const preferred = typeof modelList.defaultModel === 'string'
    && modelList.models.some((m) => m.id === modelList.defaultModel)
    ? modelList.defaultModel
    : modelList.models[0]?.id;
  if (!preferred) {
    deps.onDiagnostic?.('no_preferred_model');
    return null;
  }

  return { providerId, model: preferred };
}

async function defaultIsExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (process.platform === 'win32') return true;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizeServerId(serverId?: string): string | undefined {
  const trimmed = serverId?.trim();
  return trimmed ? trimmed : undefined;
}

function readSentinelRecord(sentinelPath: string): WelcomeSentinelRecord | null {
  if (!existsSync(sentinelPath)) return null;
  try {
    const raw = readFileSync(sentinelPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object') {
      return parsed as WelcomeSentinelRecord;
    }
  } catch {
    // Unparseable legacy sentinel falls back to non-server-scoped sentinel record.
  }
  return { status: 'created', at: 0 };
}

function resolveSentinelBlockingStatus(
  sentinel: WelcomeSentinelRecord | null,
  currentServerId: string | undefined,
  localSessionCount: number,
  hasWorkerCreds: boolean,
  workerSyncOutcome?: WelcomeWorkerSyncOutcomeLike | null,
): 'already_bootstrapped' | 'deferred_worker_sync' | null {
  if (!sentinel) return null;
  const sentinelServerId = normalizeServerId(sentinel.serverId);
  if (sentinelServerId) {
    // Scoped sentinel: only applies to the matching serverId (or when caller supplies no serverId).
    if (currentServerId && sentinelServerId !== currentServerId) {
      return null;
    }
    return 'already_bootstrapped';
  }

  // Legacy sentinel without serverId: preserve idempotency for unbound callers without serverId,
  // or when the current bound server already has local/remote sessions; on a fresh 0-session bound server,
  // allow bootstrap to run once and stamp the new serverId.
  if (!currentServerId) {
    return 'already_bootstrapped';
  }
  if (localSessionCount > 0) {
    return 'already_bootstrapped';
  }
  if (hasWorkerCreds) {
    if (workerSyncOutcome?.status !== 'applied') {
      return 'deferred_worker_sync';
    }
    const hasRemote = (workerSyncOutcome.remoteSessionCount ?? 0) > 0
      || (workerSyncOutcome.remoteSubSessionCount ?? 0) > 0;
    return hasRemote ? 'already_bootstrapped' : null;
  }
  return null;
}

function writeSentinelAtomic(sentinelPath: string, stateDir: string, record: WelcomeSentinelRecord): void {
  mkdirSync(stateDir, { recursive: true });
  const tmpPath = `${sentinelPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, sentinelPath);
}

function scheduleBackgroundOpenCodeInstall(
  stateDir: string,
  sentinelPath: string,
  env: NodeJS.ProcessEnv,
  deps?: WelcomeBootstrapDeps,
): Promise<boolean> {
  if (openCodeInstallInFlight.has(stateDir)) {
    return openCodeInstallPhaseInFlight.get(stateDir) ?? Promise.resolve(false);
  }
  const installFn = deps?.installOpenCodeCli ?? (async () => {
    const { installOpenCodeCli } = await import('../node/install-opencode-cli.js');
    return await installOpenCodeCli({ env });
  });
  const installPhasePromise = (async (): Promise<boolean> => {
    try {
      const installRes = await installFn();
      if (installRes.status !== 'installed' && installRes.status !== 'existing') {
        logger.warn(
          { status: installRes.status, reason: installRes.reason ?? null },
          'welcome bootstrap: background OpenCode CLI install did not produce a binary',
        );
        return false;
      }
      return true;
    } catch (err) {
      logger.warn({ err }, 'welcome bootstrap: background OpenCode CLI install failed (non-fatal)');
      return false;
    }
  })();
  openCodeInstallPhaseInFlight.set(stateDir, installPhasePromise);
  void installPhasePromise.finally(() => {
    if (openCodeInstallPhaseInFlight.get(stateDir) === installPhasePromise) {
      openCodeInstallPhaseInFlight.delete(stateDir);
    }
  });

  let bgTask!: Promise<void>;
  bgTask = (async () => {
    let finalResult: WelcomeBootstrapResult = { status: 'no_available_sdk' };
    try {
      const installed = await installPhasePromise;
      if (!installed) {
        return;
      }

      // Drain any stale in-flight bootstrap using an older availability snapshot so our refreshed
      // snapshot runs after the current foreground turn finishes and never races its lock.
      let inFlight = singleFlightBySentinel.get(sentinelPath);
      while (inFlight) {
        await inFlight.catch(() => undefined);
        inFlight = singleFlightBySentinel.get(sentinelPath);
      }

      let refreshedAgents: Partial<AgentAvailabilityMap>;
      let checkedAt: number;
      if (deps?.detectInstalledAgents) {
        refreshedAgents = await deps.detectInstalledAgents();
        checkedAt = (deps?.now ?? (() => Date.now()))();
      } else {
        const refreshed = await detectInstalledAgentsWithMetadata({ forceRefresh: true });
        refreshedAgents = refreshed.agents;
        checkedAt = refreshed.checkedAt;
      }
      await deps?.onAgentsRefreshed?.(refreshedAgents, checkedAt);

      const readSessions = deps?.listSessions ?? (() => listSessions());
      const localCount = readSessions().length;
      if (localCount > 0) {
        finalResult = { status: 'skipped_existing_sessions' };
        return;
      }

      const sentinel = readSentinelRecord(sentinelPath);
      const blocking = resolveSentinelBlockingStatus(
        sentinel,
        normalizeServerId(deps?.serverId),
        localCount,
        deps?.hasWorkerCreds ?? false,
        deps?.workerSyncOutcome,
      );
      if (blocking) {
        finalResult = { status: blocking };
        return;
      }

      const followUpResult = await maybeBootstrapWelcomeSession({
        ...deps,
        stateDir,
        env,
        allowBackgroundInstall: false,
        preDetectedAgents: refreshedAgents,
      });
      // Because this background task owns the install lock through its follow-up probe, normalize
      // a still-unusable no_available_sdk result without backgroundInstallActive so lifecycle can
      // schedule its bounded retry after the lock clears in `finally`.
      finalResult = followUpResult.status === 'no_available_sdk'
        ? { status: 'no_available_sdk' }
        : followUpResult;
    } catch (err) {
      logger.warn({ err }, 'welcome bootstrap: background OpenCode CLI install failed (non-fatal)');
      finalResult = { status: 'no_available_sdk' };
    } finally {
      if (openCodeInstallInFlight.get(stateDir) === bgTask) {
        openCodeInstallInFlight.delete(stateDir);
      }
      await Promise.resolve(deps?.onBackgroundBootstrapResult?.(finalResult)).catch(() => undefined);
    }
  })();
  openCodeInstallInFlight.set(stateDir, bgTask);
  void bgTask;
  return installPhasePromise;
}

/**
 * One-time bootstrap of the default `Welcome` conversation on genuinely fresh installations.
 * Non-blocking and fail-soft: never crashes daemon startup or overwrites existing sessions.
 */
export async function maybeBootstrapWelcomeSession(
  deps?: WelcomeBootstrapDeps,
): Promise<WelcomeBootstrapResult> {
  const env = deps?.env ?? process.env;
  if (env.IMCODES_SKIP_WELCOME_SESSION === '1') {
    return { status: 'skipped_opt_out' };
  }
  if (!deps?.allowInTest && (env.VITEST || env.NODE_ENV === 'test')) {
    return { status: 'skipped_opt_out' };
  }

  const stateDir = deps?.stateDir ?? imcodesStateDir(env);
  const sentinelPath = join(stateDir, WELCOME_SENTINEL_FILENAME);

  const existingFlight = singleFlightBySentinel.get(sentinelPath);
  if (existingFlight) {
    return await existingFlight;
  }

  const task = runBootstrap(stateDir, sentinelPath, deps);
  singleFlightBySentinel.set(sentinelPath, task);
  try {
    return await task;
  } finally {
    if (singleFlightBySentinel.get(sentinelPath) === task) {
      singleFlightBySentinel.delete(sentinelPath);
    }
  }
}

async function runBootstrap(
  stateDir: string,
  sentinelPath: string,
  deps?: WelcomeBootstrapDeps,
): Promise<WelcomeBootstrapResult> {
  const env = deps?.env ?? process.env;
  const now = deps?.now ?? (() => Date.now());
  const readSessions = deps?.listSessions ?? (() => listSessions());
  const currentServerId = normalizeServerId(deps?.serverId);
  const hasWorkerCreds = deps?.hasWorkerCreds ?? false;
  const localCount = readSessions().length;

  const existingSentinel = readSentinelRecord(sentinelPath);
  const blockingSentinelStatus = resolveSentinelBlockingStatus(
    existingSentinel,
    currentServerId,
    localCount,
    hasWorkerCreds,
    deps?.workerSyncOutcome,
  );
  if (blockingSentinelStatus) {
    return { status: blockingSentinelStatus };
  }

  if (localCount > 0) {
    writeSentinelAtomic(sentinelPath, stateDir, {
      status: 'skipped_existing_sessions',
      ...(currentServerId ? { serverId: currentServerId } : {}),
      at: now(),
    });
    return { status: 'skipped_existing_sessions' };
  }

  if (hasWorkerCreds) {
    const outcome = deps?.workerSyncOutcome;
    if (outcome?.status !== 'applied') {
      // Do NOT write sentinel yet — wait until a subsequent worker sync succeeds.
      return { status: 'deferred_worker_sync' };
    }
    if ((outcome.remoteSessionCount ?? 0) > 0 || (outcome.remoteSubSessionCount ?? 0) > 0) {
      writeSentinelAtomic(sentinelPath, stateDir, {
        status: 'skipped_existing_sessions',
        ...(currentServerId ? { serverId: currentServerId } : {}),
        at: now(),
      });
      return { status: 'skipped_existing_sessions' };
    }
  }

  let installedAgents: Partial<AgentAvailabilityMap>;
  if (deps?.preDetectedAgents) {
    installedAgents = deps.preDetectedAgents;
  } else {
    try {
      installedAgents = deps?.detectInstalledAgents
        ? await deps.detectInstalledAgents()
        : (await detectInstalledAgentsWithMetadata({ forceRefresh: true })).agents;
    } catch (err) {
      logger.warn({ err }, 'welcome bootstrap: failed to detect installed agents');
      return { status: 'no_available_sdk' };
    }
  }

  const connect = deps?.ensureProviderConnected
    ?? ((id: string, cfg: ProviderConfig, opts?: { signal?: AbortSignal; probe?: boolean; cleanupTimeoutMs?: number }) =>
      ensureProviderConnected(id, cfg, { ...opts, probe: true }));
  const disconnect = deps?.disconnectProvider;
  const disconnectOwned = !deps?.ensureProviderConnected && !deps?.disconnectProvider
    ? ((id: string, provider: Pick<TransportProvider, 'listModels'>, cleanupTimeoutMs?: number) =>
        disconnectOwnedProbeProvider(id, provider, cleanupTimeoutMs))
    : undefined;
  const primaryTimeoutMs = deps?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const fallbackTimeoutMs = deps?.fallbackProbeTimeoutMs ?? deps?.probeTimeoutMs ?? DEFAULT_FALLBACK_PROBE_TIMEOUT_MS;
  const shouldCheckRealCli = deps?.hasOpenCodeCliBinary !== undefined
    || (!deps?.detectInstalledAgents && !deps?.preDetectedAgents);
  const hasOpenCodeCli = deps?.hasOpenCodeCliBinary !== undefined
    ? Boolean(await deps.hasOpenCodeCliBinary())
    : shouldCheckRealCli
      ? Boolean(await resolveOpenCodeCliAsyncForSdk({ env, isExecutableFile: defaultIsExecutableFile }))
      : installedAgents[WELCOME_FALLBACK_PROVIDER_ID]?.installed === true;
  const shouldScheduleOpenCodeCliInstall = !hasOpenCodeCli
    && deps?.allowBackgroundInstall !== false
    && !isOpenCodeOptedOut({ env })
    && (deps?.hasOpenCodeCliBinary !== undefined || deps?.installOpenCodeCli !== undefined || shouldCheckRealCli);

  const candidatesTried: Array<{ providerId: WelcomeCandidateSdkId; outcome: string }> = [];
  let fallbackError: string | null = null;

  let selected: WelcomeSdkProbeSelection | null = null;
  for (const providerId of WELCOME_SDK_PROBE_ORDER) {
    let diag = 'ok';
    selected = await probeWelcomeSdkCandidate(providerId, {
      installedAgents,
      ensureProviderConnected: connect,
      ...(disconnect ? { disconnectProvider: disconnect } : {}),
      ...(disconnectOwned ? { disconnectOwnedProvider: disconnectOwned } : {}),
      timeoutMs: primaryTimeoutMs,
      onDiagnostic: (reason) => { diag = reason; },
    });
    candidatesTried.push({ providerId, outcome: selected ? `selected:${selected.model}` : diag });
    if (selected) break;
  }

  let installOutcome: boolean | null = null;
  if (shouldScheduleOpenCodeCliInstall) {
    const installPhasePromise = scheduleBackgroundOpenCodeInstall(stateDir, sentinelPath, env, deps);
    if (!selected) {
      const cliInstallWaitMs = deps?.cliInstallWaitMs ?? DEFAULT_CLI_INSTALL_WAIT_MS;
      if (cliInstallWaitMs > 0) {
        installOutcome = await withBoundedTimeout(installPhasePromise, cliInstallWaitMs);
      }
    }
  }

  let postInstallRefreshFailed = false;
  if (!selected && installOutcome === true) {
    resetOpenCodeCliCache();
    if (!deps?.preDetectedAgents) {
      try {
        installedAgents = deps?.detectInstalledAgents
          ? await deps.detectInstalledAgents()
          : (await detectInstalledAgentsWithMetadata({ forceRefresh: true, afterInstall: true })).agents;
      } catch (err) {
        postInstallRefreshFailed = true;
        logger.warn({ err }, 'welcome bootstrap: failed to refresh installed agents after OpenCode CLI install');
      }
    }
    if (!postInstallRefreshFailed) {
      try {
        if (deps?.refreshOpenCodeTransport) {
          await deps.refreshOpenCodeTransport();
        } else if (!deps?.ensureProviderConnected) {
          const existingProvider = getProvider(WELCOME_FALLBACK_PROVIDER_ID) as
            | (TransportProvider & { refreshTransportIfCliInstalled?: () => Promise<boolean> })
            | undefined;
          await existingProvider?.refreshTransportIfCliInstalled?.();
        }
      } catch (err) {
        logger.debug({ err }, 'welcome bootstrap: OpenCode transport refresh after CLI install failed (non-fatal)');
      }
    }
  }

  if (!selected && !postInstallRefreshFailed) {
    let fallbackDiag = 'ok';
    selected = await probeWelcomeSdkCandidate(WELCOME_FALLBACK_PROVIDER_ID, {
      installedAgents,
      ensureProviderConnected: connect,
      ...(disconnect ? { disconnectProvider: disconnect } : {}),
      ...(disconnectOwned ? { disconnectOwnedProvider: disconnectOwned } : {}),
      timeoutMs: fallbackTimeoutMs,
      onDiagnostic: (reason) => { fallbackDiag = reason; },
    });
    if (!selected) {
      fallbackError = fallbackDiag;
      candidatesTried.push({ providerId: WELCOME_FALLBACK_PROVIDER_ID, outcome: fallbackDiag });
    }
  }

  if (!selected) {
    const backgroundInstallActive = openCodeInstallInFlight.has(stateDir);
    logger.info(
      {
        serverId: currentServerId ?? null,
        candidatesTried: candidatesTried.filter((c) => c.outcome !== 'not_installed'),
        fallbackError,
        backgroundOpenCodeInstallActive: backgroundInstallActive,
      },
      'welcome bootstrap: no installed and authenticated SDK or OpenCode fallback available; skipping',
    );
    return backgroundInstallActive
      ? { status: 'no_available_sdk', backgroundInstallActive: true }
      : { status: 'no_available_sdk' };
  }

  // Re-check guards after asynchronous SDK probing in case sessions arrived mid-probe.
  const midProbeSessions = readSessions().length;
  const postProbeBlocking = resolveSentinelBlockingStatus(
    readSentinelRecord(sentinelPath),
    currentServerId,
    midProbeSessions,
    hasWorkerCreds,
    deps?.workerSyncOutcome,
  );
  if (postProbeBlocking) {
    return { status: postProbeBlocking };
  }
  if (midProbeSessions > 0) {
    writeSentinelAtomic(sentinelPath, stateDir, {
      status: 'skipped_existing_sessions',
      ...(currentServerId ? { serverId: currentServerId } : {}),
      at: now(),
    });
    return { status: 'skipped_existing_sessions' };
  }

  const projectDir = join(stateDir, 'projects', WELCOME_PROJECT_NAME);
  await mkdir(projectDir, { recursive: true });

  const launch = deps?.launchSession ?? ((opts) => launchTransportSession(opts));
  await launch({
    name: WELCOME_SESSION_NAME,
    projectName: WELCOME_PROJECT_NAME,
    role: 'brain',
    agentType: selected.providerId,
    projectDir,
    fresh: true,
    ...(isClaudeCodeSdkAgentType(selected.providerId) ? { ccSessionId: randomUUID() } : {}),
    label: WELCOME_SESSION_LABEL,
    requestedModel: selected.model,
  });

  const fallbackUsed = selected.providerId === WELCOME_FALLBACK_PROVIDER_ID;
  writeSentinelAtomic(sentinelPath, stateDir, {
    status: 'created',
    ...(currentServerId ? { serverId: currentServerId } : {}),
    sessionName: WELCOME_SESSION_NAME,
    agentType: selected.providerId,
    model: selected.model,
    fallbackUsed,
    at: now(),
  });

  if (fallbackUsed) {
    const noticeText = formatDaemonUserNoticeEnglish(DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL, {
      model: selected.model,
    });
    const noticePayload = {
      ...attachDaemonUserNotice(
        DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL,
        noticeText,
        { model: selected.model },
      ),
      streaming: false,
      memoryExcluded: true,
    };
    if (deps?.emitTimelineNotice) {
      deps.emitTimelineNotice(WELCOME_SESSION_NAME, noticePayload);
    } else {
      timelineEmitter.emit(
        WELCOME_SESSION_NAME,
        'assistant.text',
        noticePayload,
        { source: 'daemon', confidence: 'high' },
      );
    }
  }

  await deps?.onSessionCreated?.();
  logger.info(
    { sessionName: WELCOME_SESSION_NAME, agentType: selected.providerId, model: selected.model, fallbackUsed },
    'welcome bootstrap: created default Welcome session',
  );

  return {
    status: 'created',
    sessionName: WELCOME_SESSION_NAME,
    agentType: selected.providerId,
    model: selected.model,
    fallbackUsed,
  };
}
