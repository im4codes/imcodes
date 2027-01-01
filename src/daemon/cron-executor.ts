/**
 * Daemon-side cron job executor.
 * Receives dispatched cron jobs and sends commands to target sessions.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../shared/chat-message-origin.js';
import type {
  CronCommandAction,
  CronCommandResultMessage,
  CronDispatchMessage,
  CronParticipant,
  CronPreCheckRunResult,
  CronScriptPreCheck,
} from '../../shared/cron-types.js';
import {
  buildCompactCronControlRef,
  buildCronCommandId,
  buildCronRunTimelineProjection,
  combinePreCheckOutput,
  CRON_CONTROL_PROTOCOL,
  CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
  CRON_EXECUTION_STATUS_SKIPPED_OK,
  CRON_MSG,
  CRON_PRECHECK_CALLBACK_PATH,
  CRON_PRECHECK_DEFAULTS,
  CRON_SUPERSEDED_DETAIL,
  evaluateCronPreCheckResult,
  extractCronExecutionId,
  isAllowedExternalCliRestrictedCronAction,
  normalizeCronCompletionPolicy,
  renderCronPreCheckCommand,
  validateCronScriptPreCheck,
  validateRegisteredCronControlAction,
} from '../../shared/cron-types.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import type { CronPreCheckCallbackRecord } from './transport-queue-store.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { isRawCommandSessionAgentType } from '../../shared/agent-types.js';
import {
  OWNER_MACHINE_AUTHORITY_FIELD,
  SHARED_MACHINE_ACTIVITY_KIND,
  SHARED_MACHINE_AUTHORITY_FIELD,
} from '../../shared/shared-machine-authority.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import { bindProcessSharedMachineActivity } from './shared-machine-authority-context.js';
import { AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES } from '../../shared/agent-delegation.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES, type MemoryMcpSendDeliveryMode } from '../../shared/memory-mcp-contracts.js';
import { getSession, listSessions, type SessionRecord } from '../store/session-store.js';
import {
  ensureTransportRuntimeAvailable,
  getTransportRuntime,
  sessionName,
} from '../agent/session-manager.js';
import { detectStatusAsync, type AgentType } from '../agent/detect.js';
import { startP2pRun, type P2pTarget } from './p2p-orchestrator.js';
import { sendProcessSessionMessageForAutomation } from './command-handler.js';
import { timelineEmitter } from './timeline-emitter.js';
import type { TimelineEvent } from './timeline-event.js';
import type { ServerLink } from './server-link.js';
import logger from '../util/logger.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  DELEGATION_ADMISSION_REASONS,
  evaluateDelegationAdmission,
} from './delegation-admission.js';
import { isExecutionClone } from '../../shared/execution-clone.js';
import { resolveEffectiveProjectName } from '../../shared/session-scope.js';
import {
  CRON_MAIN_ROLE_PATTERN,
  cronSessionBelongsToProject,
  findCronMainSession,
} from './cron-target-resolver.js';
import { createSendDispatchId, createSendMessageId } from '../../shared/send-message-id.js';
import { normalizeCronSendActionForInterval } from '../../shared/cron-types.js';
import { getTransportQueueStore } from './transport-queue-store.js';
import { getResendEntries } from './transport-resend-queue.js';
import {
  rehydrateAllProcessCronQueues,
  setProcessCronLifecycleHooks,
} from './process-automation-queue.js';
import {
  applyCronRecipientSuperseded,
  commitCronSendDeliveries,
  markCronSendPending,
  notifyCronRecipientDelivered,
  resetCronSupersededTrackerForTests,
  setCronSupersededHandler,
  type CronRecipientSupersededEvent,
} from './cron-superseded-tracker.js';
import {
  setCronTransportDeliveredHook,
  setCronTransportSupersededHook,
} from '../agent/transport-session-runtime.js';

/** Default retry budget when daemon admission returns `daemon_busy`. */
const CRON_DAEMON_BUSY_DEFAULT_ATTEMPTS = 3;
const CRON_DAEMON_BUSY_DEFAULT_DELAY_MS = 5_000;
const CRON_TRANSIENT_RETRY_DELAY_MS = 60_000;
const CRON_TRANSIENT_MAX_ATTEMPTS = 3;
const CRON_COMMAND_ATTEMPT_TIMEOUT_MS = 13 * 60_000;

const BUSY_STATES = new Set(['streaming', 'thinking', 'tool_running', 'permission']);

export interface CronSendDispatchInput {
  fromSessionName: string;
  target: string;
  exactTargetOnly?: boolean;
  message: string;
  reply?: boolean;
  broadcast?: boolean;
  idempotencyKey?: string;
  deliveryMode?: MemoryMcpSendDeliveryMode;
  cronCommandId?: string;
  cronOrder?: number;
  ownerMachineAuthority?: string;
  sharedActor?: SharedActorEnvelope;
  sharedMachineAuthority?: string;
}

export interface CronSendDispatchResult {
  dispatchId: string;
  status?: 'dispatched' | 'partial';
  deliveries: Array<{
    target: string;
    messageId?: string;
    status?: 'delivered' | 'queued' | 'failed';
    error?: string;
  }>;
}

type CronSendDispatcher = (input: CronSendDispatchInput) => Promise<CronSendDispatchResult>;

let cronSendDispatcherOverride: CronSendDispatcher | null = null;
type CronProcessCommandSender = (
  sessionName: string,
  text: string,
  options?: Parameters<typeof sendProcessSessionMessageForAutomation>[2],
) => Promise<'sent' | 'queued' | 'aborted' | void>;
let cronProcessCommandSenderOverride: CronProcessCommandSender | null = null;

type CronExactSelfSender = (
  target: SessionRecord,
  message: string,
  options: {
    dispatchId: string;
    messageId: string;
    messageOrigin?: typeof CHAT_MESSAGE_ORIGINS.SYSTEM;
    deliveryMode?: MemoryMcpSendDeliveryMode;
    cronCommandId?: string;
    cronOrder?: number;
    nonEvictable?: true;
    noExpiry?: true;
    forceQueue?: boolean;
    sharedActor?: SharedActorEnvelope;
    sharedMachineAuthority?: string;
    ownerMachineAuthority?: string;
  },
) => Promise<'sent' | 'queued' | 'aborted' | 'capacity_exhausted' | void>;
let cronExactSelfSenderOverride: CronExactSelfSender | null = null;

export type CronPreCheckRunner = (
  preCheck: CronScriptPreCheck,
  ctx: {
    jobId: string;
    executionId?: string;
    defaultCwd?: string;
    env?: Record<string, string>;
  },
) => Promise<CronPreCheckRunResult>;
let cronPreCheckRunnerOverride: CronPreCheckRunner | null = null;
let cronPreCheckLogDirOverride: string | null = null;
let activeCronHookPort = 51913;
let cronHookPortOverride: number | null = null;
let preCheckCallbackSweepTimer: ReturnType<typeof setInterval> | null = null;
let maxConcurrentScriptsForPreCheck: number = CRON_PRECHECK_DEFAULTS.MAX_CONCURRENT_SCRIPTS;
let acceptedLeaseBudgetMsForPreCheck: number = CRON_PRECHECK_DEFAULTS.ACCEPTED_LEASE_BUDGET_MS;
let regexTimeoutMsForPreCheck: number = CRON_PRECHECK_DEFAULTS.REGEX_TIMEOUT_MS;
let activeCronServerLink: ServerLink | null = null;
let cronRecoveryHooksRegistered = false;
const activeCronCollectors = new Set<string>();
const reportedSupersededKeys = new Set<string>();
const MAX_REPORTED_SUPERSEDED_KEYS = 500;
const supersededCronCommandIds = new Set<string>();
const MAX_SUPERSEDED_COMMAND_IDS = 500;

function cronCollectorKey(jobId: string, executionId: string | undefined): string | null {
  return executionId ? `${jobId}\0${executionId}` : null;
}

function rememberBounded(set: Set<string>, value: string, max: number): boolean {
  if (set.has(value)) return false;
  if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
  return true;
}

function reportCronSuperseded(
  serverLink: ServerLink | null,
  jobId: string,
  executionId: string | undefined,
): void {
  const dedupKey = cronCollectorKey(jobId, executionId);
  if (dedupKey && !rememberBounded(reportedSupersededKeys, dedupKey, MAX_REPORTED_SUPERSEDED_KEYS)) {
    return;
  }
  if (executionId) {
    getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId, CRON_SUPERSEDED_DETAIL);
  }
  const link = serverLink ?? activeCronServerLink;
  if (!link) return;
  sendCommandResult(link, {
    type: CRON_MSG.COMMAND_RESULT,
    jobId,
    executionId,
    status: CRON_EXECUTION_STATUS_SKIPPED_OK,
    detail: CRON_SUPERSEDED_DETAIL,
  });
}

function handleCronRecipientSuperseded(event: CronRecipientSupersededEvent): void {
  rememberBounded(supersededCronCommandIds, event.commandId, MAX_SUPERSEDED_COMMAND_IDS);
  const outcome = applyCronRecipientSuperseded(event);
  if (!outcome) return;
  if (outcome.kind === 'command') {
    reportCronSuperseded(activeCronServerLink, outcome.jobId, outcome.executionId);
    return;
  }
  const link = activeCronServerLink;
  if (outcome.allSuperseded) {
    reportCronSuperseded(link, outcome.jobId, outcome.executionId);
    return;
  }
  if (outcome.executionId) {
    getTransportQueueStore().markCronDispatchDelivered?.(outcome.jobId, outcome.executionId, outcome.detail);
  }
  if (!link) return;
  sendCommandResult(link, {
    type: CRON_MSG.COMMAND_RESULT,
    jobId: outcome.jobId,
    executionId: outcome.executionId,
    status: outcome.status,
    detail: outcome.detail,
  });
}

function ensureCronRecoveryHooks(): void {
  if (cronRecoveryHooksRegistered) return;
  cronRecoveryHooksRegistered = true;
  setCronSupersededHandler((event) => {
    handleCronRecipientSuperseded(event);
  });
  if (typeof setProcessCronLifecycleHooks === 'function') {
    setProcessCronLifecycleHooks({
      onSuperseded: ({ sessionName: targetSession, commandId, executionId }) => {
        const match = /^cron:([^:]+):/.exec(commandId);
        const scheduleId = match?.[1];
        if (!scheduleId) return;
        handleCronRecipientSuperseded({
          sessionName: targetSession,
          commandId,
          scheduleId,
          executionId: executionId ?? extractCronExecutionId(commandId),
        });
      },
      onRecoveredDrain: ({ sessionName: drainedSession, scheduleId, executionId }) => {
        const link = activeCronServerLink;
        if (!link) return;
        const key = cronCollectorKey(scheduleId, executionId);
        if (key && activeCronCollectors.has(key)) return;
        const collector = collectCommandResult(drainedSession, scheduleId, executionId, link);
        collector.waitForProcessQueueDelivery();
        return {
          markDelivered: () => collector.markProcessQueueDelivered(),
          cancel: () => collector.cancel(),
        };
      },
    });
  }
  if (typeof setCronTransportDeliveredHook === 'function') {
    setCronTransportDeliveredHook(({ sessionName: drainedSession, clientMessageId, scheduleId, executionId, hasCronRun }) => {
      // Persist recipient delivery for structured send crons even without an assistant collector.
      notifyCronRecipientDelivered(drainedSession, clientMessageId);
      if (hasCronRun !== true) return;
      const link = activeCronServerLink;
      if (!link) return;
      const key = cronCollectorKey(scheduleId, executionId);
      if (key && activeCronCollectors.has(key)) return;
      if (executionId) {
        getTransportQueueStore().markCronDispatchDelivered?.(scheduleId, executionId);
      }
      collectCommandResult(drainedSession, scheduleId, executionId, link);
    });
  }
  if (typeof setCronTransportSupersededHook === 'function') {
    setCronTransportSupersededHook(({ sessionName: targetSession, clientMessageId, scheduleId, executionId }) => {
      handleCronRecipientSuperseded({
        sessionName: targetSession,
        commandId: clientMessageId,
        scheduleId,
        executionId: executionId ?? extractCronExecutionId(clientMessageId),
      });
    });
  }
}

/**
 * Initialize cron recovery hooks and active ServerLink during daemon startup
 * before session restore, idle queue drains, or async preCheck callbacks run.
 */
export function initializeCronRuntime(serverLink: ServerLink): void {
  activeCronServerLink = serverLink;
  ensureCronRecoveryHooks();
  try {
    if (typeof rehydrateAllProcessCronQueues === 'function') {
      rehydrateAllProcessCronQueues();
    }
  } catch (err) {
    logger.warn({ err }, 'Cron: failed to rehydrate persisted process cron queues on startup');
  }
}

export function __setActiveCronServerLinkForTests(link: ServerLink | null): void {
  activeCronServerLink = link;
}

export function __resetCronRecoveryStateForTests(): void {
  activeCronServerLink = null;
  activeCronCollectors.clear();
  reportedSupersededKeys.clear();
  supersededCronCommandIds.clear();
  cronRecoveryHooksRegistered = false;
  resetCronSupersededTrackerForTests();
}

interface PreCheckSemaphoreWaiter {
  grant: () => void;
}

const activePreCheckJobs = new Set<string>();
let activePreCheckScripts = 0;
const preCheckSemaphoreWaiters: PreCheckSemaphoreWaiter[] = [];
let activeRegexWorkers = 0;
const regexWorkerWaiters: Array<() => void> = [];

class CronPreCheckQueueTimeoutError extends Error {
  constructor(waitBudgetMs: number) {
    super(`precheck_queue_timeout: concurrency slots saturated past ${waitBudgetMs}ms lease budget`);
    this.name = 'CronPreCheckQueueTimeoutError';
  }
}

export function __setCronSendDispatcherForTests(dispatcher: CronSendDispatcher | null): void {
  cronSendDispatcherOverride = dispatcher;
}

export function __setCronExactSelfSenderForTests(sender: CronExactSelfSender | null): void {
  cronExactSelfSenderOverride = sender;
}

export function __setCronProcessCommandSenderForTests(
  sender: CronProcessCommandSender | null,
): void {
  cronProcessCommandSenderOverride = sender;
}

export function __setCronPreCheckRunnerForTests(runner: CronPreCheckRunner | null): void {
  cronPreCheckRunnerOverride = runner;
}

export function __setCronPreCheckLogDirForTests(dir: string | null): void {
  cronPreCheckLogDirOverride = dir;
}

export function __setCronHookPortForTests(port: number | null): void {
  cronHookPortOverride = port;
}

export function __setCronPreCheckQueueLimitsForTests(
  limits: { maxConcurrent?: number; leaseBudgetMs?: number; regexTimeoutMs?: number } | null,
): void {
  maxConcurrentScriptsForPreCheck = limits?.maxConcurrent ?? CRON_PRECHECK_DEFAULTS.MAX_CONCURRENT_SCRIPTS;
  acceptedLeaseBudgetMsForPreCheck = limits?.leaseBudgetMs ?? CRON_PRECHECK_DEFAULTS.ACCEPTED_LEASE_BUDGET_MS;
  regexTimeoutMsForPreCheck = limits?.regexTimeoutMs ?? CRON_PRECHECK_DEFAULTS.REGEX_TIMEOUT_MS;
}

export function setActiveCronHookPort(port: number): void {
  if (Number.isInteger(port) && port > 0) {
    activeCronHookPort = port;
  }
}

function getCronPreCheckHookPort(): number {
  return cronHookPortOverride ?? activeCronHookPort;
}

function hashCronCallbackToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const REGEX_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads');
try {
  const re = new RegExp(workerData.pattern);
  parentPort.postMessage(Boolean(re.test(workerData.text)));
} catch {
  parentPort.postMessage(false);
}
`;

async function withRegexWorkerSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeRegexWorkers >= CRON_PRECHECK_DEFAULTS.REGEX_MAX_CONCURRENT) {
    await new Promise<void>((resolve) => regexWorkerWaiters.push(resolve));
  }
  activeRegexWorkers += 1;
  try {
    return await fn();
  } finally {
    activeRegexWorkers = Math.max(0, activeRegexWorkers - 1);
    const next = regexWorkerWaiters.shift();
    if (next) next();
  }
}

async function matchRegexInBoundedWorker(
  pattern: string,
  text: string,
  timeoutMs = regexTimeoutMsForPreCheck,
): Promise<boolean> {
  return withRegexWorkerSlot(() => new Promise<boolean>((resolve) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(REGEX_WORKER_CODE, {
        eval: true,
        workerData: { pattern, text },
        resourceLimits: { maxOldGenerationSizeMb: 32 },
      });
      worker.unref();
    } catch (err) {
      logger.warn({ err }, 'Cron: failed to spawn preCheck regex worker');
      resolve(false);
      return;
    }

    const settle = (matched: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(matched);
    };

    const timer = setTimeout(() => {
      logger.warn({ timeoutMs, patternLength: pattern.length }, 'Cron: preCheck outputRegex evaluation timed out in worker');
      settle(false);
      void worker.terminate().catch(() => {});
    }, timeoutMs);
    timer.unref?.();

    worker.once('message', (matched: unknown) => {
      settle(matched === true);
    });
    worker.once('error', (err) => {
      logger.warn({ err }, 'Cron: preCheck outputRegex worker errored');
      settle(false);
    });
    worker.once('exit', () => {
      settle(false);
    });
  }));
}

async function evaluateDaemonPreCheckResult(
  preCheck: CronScriptPreCheck,
  runResult: CronPreCheckRunResult,
): Promise<{ triggered: boolean; matchedRules: string[] }> {
  const base = evaluateCronPreCheckResult(preCheck, runResult, { skipRegex: true });
  const matchedRules = [...base.matchedRules];
  if (typeof preCheck.triggerOn.outputRegex === 'string' && preCheck.triggerOn.outputRegex.length > 0) {
    const combined = combinePreCheckOutput(runResult);
    const matched = await matchRegexInBoundedWorker(preCheck.triggerOn.outputRegex, combined);
    if (matched) {
      matchedRules.push('outputRegex');
    }
  }
  return {
    triggered: matchedRules.length > 0,
    matchedRules,
  };
}

async function withCronPreCheckSlot<T>(maxQueueWaitMs: number, fn: () => Promise<T>): Promise<T> {
  if (activePreCheckScripts >= maxConcurrentScriptsForPreCheck) {
    if (maxQueueWaitMs <= 0) {
      throw new CronPreCheckQueueTimeoutError(maxQueueWaitMs);
    }
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const waiter: PreCheckSemaphoreWaiter = {
        grant: () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const idx = preCheckSemaphoreWaiters.indexOf(waiter);
        if (idx >= 0) preCheckSemaphoreWaiters.splice(idx, 1);
        reject(new CronPreCheckQueueTimeoutError(maxQueueWaitMs));
      }, maxQueueWaitMs);
      timer.unref?.();
      preCheckSemaphoreWaiters.push(waiter);
    });
  }
  activePreCheckScripts += 1;
  try {
    return await fn();
  } finally {
    activePreCheckScripts = Math.max(0, activePreCheckScripts - 1);
    const next = preCheckSemaphoreWaiters.shift();
    if (next) next.grant();
  }
}

function killPreCheckProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid && pid > 0) {
    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.unref();
      } catch {
        // ignore and fall back to child.kill below
      }
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // process group may already be gone
      }
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // ignore
  }
}

export interface CronPreCheckSpawnEnvOptions {
  execPath?: string;
  platform?: NodeJS.Platform;
  pathExists?: (p: string) => boolean;
  pythonSdkDir?: string;
  tsSdkPath?: string;
}

const CRON_EXECUTOR_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Convert an absolute file path into a dynamic-`import()`-safe `file://` URL.
 * Handles Windows drive-letter and UNC paths even when called cross-platform
 * (Node rejects raw `C:\...` strings with ERR_UNSUPPORTED_ESM_URL_SCHEME).
 */
function toEsmFileUrl(filePath: string, isWin: boolean): string {
  if (/^file:\/\//i.test(filePath)) return filePath;
  if (!isWin) return pathToFileURL(filePath).href;
  if (process.platform === 'win32') return pathToFileURL(filePath).href;
  const slashed = filePath.replace(/\\/g, '/');
  if (slashed.startsWith('//')) {
    const rest = slashed.slice(2);
    const slashIdx = rest.indexOf('/');
    if (slashIdx < 0) return `file://${rest}`;
    const host = rest.slice(0, slashIdx);
    const encoded = rest
      .slice(slashIdx + 1)
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file://${host}/${encoded}`;
  }
  const normalized = slashed.startsWith('/') ? slashed : `/${slashed}`;
  const encoded = normalized
    .split('/')
    .map((seg, idx) => (idx === 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `file://${encoded}`;
}

/**
 * Build a safe spawn environment for cron `preCheck` scripts so `imcodes` CLI
 * is discoverable under systemd / launchd / nvm / bundled daemon-runtime
 * without overwriting caller `PATH` entries or leaking owner authority tokens.
 */
export function buildCronPreCheckSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraEnv?: Record<string, string>,
  options: CronPreCheckSpawnEnvOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const pathDirname = isWin ? win32.dirname : dirname;
  const pathJoin = isWin ? win32.join : join;
  const pathExists = options.pathExists ?? existsSync;

  let spawnEnv: NodeJS.ProcessEnv;
  let pathKey = 'PATH';
  let pythonPathKey = 'PYTHONPATH';
  let pythonSdkKey = 'IMCODES_PYTHON_SDK';
  let tsSdkKey = 'IMCODES_TS_SDK';
  let appDataKey = 'APPDATA';
  let imcodesBinKey = 'IMCODES_BIN';

  if (isWin) {
    // Merge case-insensitively on Windows so duplicate keys like Path + PATH
    // never survive side-by-side (Node Windows spawn sorts keys and can drop
    // whichever variant loses the sort order).
    const merged = new Map<string, { key: string; value: string | undefined }>();
    const put = (key: string, value: string | undefined): void => {
      merged.set(key.toLowerCase(), { key, value });
    };
    for (const [k, v] of Object.entries(baseEnv)) put(k, v);
    if (extraEnv) {
      for (const [k, v] of Object.entries(extraEnv)) put(k, v);
    }
    merged.delete(OWNER_MACHINE_AUTHORITY_FIELD.toLowerCase());
    merged.delete('imcodes_owner_machine_authority');
    spawnEnv = {};
    for (const { key, value } of merged.values()) {
      spawnEnv[key] = value;
    }
    pathKey = merged.get('path')?.key ?? 'PATH';
    pythonPathKey = merged.get('pythonpath')?.key ?? 'PYTHONPATH';
    pythonSdkKey = merged.get('imcodes_python_sdk')?.key ?? 'IMCODES_PYTHON_SDK';
    tsSdkKey = merged.get('imcodes_ts_sdk')?.key ?? 'IMCODES_TS_SDK';
    appDataKey = merged.get('appdata')?.key ?? 'APPDATA';
    imcodesBinKey = merged.get('imcodes_bin')?.key ?? 'IMCODES_BIN';
  } else {
    spawnEnv = extraEnv ? { ...baseEnv, ...extraEnv } : { ...baseEnv };
    // Never expose daemon owner machine-authority credentials to preCheck shell scripts.
    delete spawnEnv[OWNER_MACHINE_AUTHORITY_FIELD];
    delete spawnEnv.IMCODES_OWNER_MACHINE_AUTHORITY;
  }

  const execPath = options.execPath ?? process.execPath;
  const execDir = execPath ? pathDirname(execPath) : '';

  const currentPath = spawnEnv[pathKey] ?? '';
  const pathEntries = currentPath.split(sep).map((p) => p.trim()).filter(Boolean);
  const normalizeEntry = (entry: string): string => (isWin ? entry.toLowerCase().replace(/[\\/]+$/, '') : entry.replace(/\/+$/, ''));
  const seenEntries = new Set(pathEntries.map(normalizeEntry));
  const appendDir = (dir: string): void => {
    const trimmed = dir.trim();
    if (!trimmed) return;
    const norm = normalizeEntry(trimmed);
    if (seenEntries.has(norm)) return;
    seenEntries.add(norm);
    pathEntries.push(trimmed);
  };

  if (execDir) appendDir(execDir);

  const binNames = isWin ? ['imcodes.cmd', 'imcodes.exe', 'imcodes.ps1', 'imcodes'] : ['imcodes'];
  let resolvedBin = spawnEnv[imcodesBinKey]?.trim() || '';
  if (!resolvedBin) {
    const searchDirs: string[] = [...pathEntries];
    const appData = spawnEnv[appDataKey]?.trim();
    if (isWin && appData) {
      searchDirs.push(pathJoin(appData, 'npm'));
    }
    outer: for (const dir of searchDirs) {
      for (const name of binNames) {
        const candidate = pathJoin(dir, name);
        if (pathExists(candidate)) {
          resolvedBin = candidate;
          break outer;
        }
      }
    }
  }
  if (resolvedBin) {
    spawnEnv[imcodesBinKey] = resolvedBin;
    appendDir(pathDirname(resolvedBin));
  }

  if (pathEntries.length > 0) {
    spawnEnv[pathKey] = pathEntries.join(sep);
  }

  // Auto-inject bundled Python 3.10+ SDK directory into PYTHONPATH and expose
  // both SDK paths so preCheck scripts can import them with zero installation.
  const pySdkCandidates = options.pythonSdkDir !== undefined
    ? (options.pythonSdkDir ? [options.pythonSdkDir] : [])
    : [
        pathJoin(CRON_EXECUTOR_DIR, '..', '..', 'sdk', 'python'),
        pathJoin(CRON_EXECUTOR_DIR, '..', 'sdk', 'python'),
      ];
  const resolvedPySdkDir = pySdkCandidates.find((dir) => pathExists(pathJoin(dir, 'imcodes.py'))) ?? '';
  if (resolvedPySdkDir) {
    // Preserve caller's PYTHONPATH string verbatim (spaces in dir names and
    // empty cwd entries like `:/foo` or `/foo::/bar`); only append if absent.
    const existingPyPath = spawnEnv[pythonPathKey] ?? '';
    const existingEntries = existingPyPath.length > 0 ? existingPyPath.split(sep) : [];
    const seenPy = new Set(existingEntries.map(normalizeEntry));
    if (!seenPy.has(normalizeEntry(resolvedPySdkDir))) {
      spawnEnv[pythonPathKey] = existingPyPath.length > 0
        ? `${existingPyPath}${sep}${resolvedPySdkDir}`
        : resolvedPySdkDir;
    }
    if (!spawnEnv[pythonSdkKey]?.trim()) {
      spawnEnv[pythonSdkKey] = resolvedPySdkDir;
    }
  }

  const tsSdkCandidates = options.tsSdkPath !== undefined
    ? (options.tsSdkPath ? [options.tsSdkPath] : [])
    : [
        pathJoin(CRON_EXECUTOR_DIR, '..', 'sdk', 'index.js'),
        pathJoin(CRON_EXECUTOR_DIR, '..', '..', 'dist', 'src', 'sdk', 'index.js'),
      ];
  const resolvedTsSdkPath = tsSdkCandidates.find((candidate) => pathExists(candidate)) ?? '';
  if (resolvedTsSdkPath && !spawnEnv[tsSdkKey]?.trim()) {
    spawnEnv[tsSdkKey] = toEsmFileUrl(resolvedTsSdkPath, isWin);
  }

  return spawnEnv;
}

async function runCronPreCheckScript(
  preCheck: CronScriptPreCheck,
  ctx: {
    jobId: string;
    executionId?: string;
    defaultCwd?: string;
    env?: Record<string, string>;
  },
): Promise<CronPreCheckRunResult> {
  if (cronPreCheckRunnerOverride) {
    return cronPreCheckRunnerOverride(preCheck, ctx);
  }
  const timeoutMs = Math.max(
    CRON_PRECHECK_DEFAULTS.MIN_TIMEOUT_MS,
    Math.min(CRON_PRECHECK_DEFAULTS.MAX_TIMEOUT_MS, preCheck.timeoutMs ?? CRON_PRECHECK_DEFAULTS.TIMEOUT_MS),
  );
  const cwd = preCheck.cwd?.trim() || ctx.defaultCwd?.trim() || undefined;
  const maxBytes = CRON_PRECHECK_DEFAULTS.MAX_OUTPUT_BYTES;
  const startedAt = Date.now();
  const spawnEnv = buildCronPreCheckSpawnEnv(process.env, ctx.env);

  return new Promise<CronPreCheckRunResult>((resolve) => {
    const isWin = process.platform === 'win32';
    const command = isWin ? 'powershell.exe' : '/bin/sh';
    const args = isWin
      ? ['-NoProfile', '-NonInteractive', '-Command', preCheck.script]
      : ['-lc', preCheck.script];

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd,
        env: spawnEnv,
        ...(isWin ? { windowsHide: true } : { detached: true }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        exitCode: -1,
        timedOut: false,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdout: '',
        stderr: formatErr(err),
        truncated: false,
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    const appendChunk = (target: Buffer[], chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (totalBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - totalBytes;
      if (buf.length > remaining) {
        target.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      } else {
        target.push(buf);
        totalBytes += buf.length;
      }
    };

    const finish = (exitCode: number | null, fallbackErr?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (drainTimer) clearTimeout(drainTimer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      let stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (fallbackErr) {
        stderr = stderr ? `${stderr}\n${fallbackErr}` : fallbackErr;
      }
      resolve({
        exitCode,
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdout,
        stderr,
        truncated,
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killPreCheckProcessTree(child);
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => appendChunk(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk: Buffer | string) => appendChunk(stderrChunks, chunk));

    child.on('error', (err) => {
      finish(-1, formatErr(err));
    });

    child.on('exit', (code) => {
      if (timedOut && !settled) {
        drainTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(code);
        }, 200);
        drainTimer.unref?.();
      }
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}

function sanitizePreCheckPathSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 120);
  return cleaned || fallback;
}

function resolveCronPreCheckLogRoot(): string {
  if (cronPreCheckLogDirOverride) return cronPreCheckLogDirOverride;
  return join(imcodesStateDir(), 'cron-precheck-logs');
}

function buildCronPreCheckLogPaths(jobId: string, executionId?: string): {
  rootDir: string;
  jobDir: string;
  filePath: string;
} {
  const rootDir = resolveCronPreCheckLogRoot();
  const safeJobId = sanitizePreCheckPathSegment(jobId, 'job');
  const safeExecId = sanitizePreCheckPathSegment(executionId ?? 'exec', 'exec');
  const jobDir = join(rootDir, safeJobId);
  const ts = String(Date.now()).padStart(13, '0');
  return {
    rootDir,
    jobDir,
    filePath: join(jobDir, `${ts}-${safeExecId}.log`),
  };
}

async function writeCronPreCheckLogFile(params: {
  jobId: string;
  jobName: string;
  executionId?: string;
  runResult: CronPreCheckRunResult;
  matchedRules: string[];
  targetPath?: string;
}): Promise<string | undefined> {
  try {
    const planned = buildCronPreCheckLogPaths(params.jobId, params.executionId);
    const rootDir = planned.rootDir;
    const jobDir = planned.jobDir;
    const filePath = params.targetPath ?? planned.filePath;
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
    await chmod(rootDir, 0o700).catch(() => {});
    await mkdir(jobDir, { recursive: true, mode: 0o700 });
    await chmod(jobDir, 0o700).catch(() => {});

    const content = [
      `jobId: ${params.jobId}`,
      `jobName: ${params.jobName}`,
      `executionId: ${params.executionId ?? ''}`,
      `timestamp: ${new Date().toISOString()}`,
      `exitCode: ${params.runResult.exitCode === null ? 'null' : String(params.runResult.exitCode)}`,
      `timedOut: ${String(params.runResult.timedOut)}`,
      `durationMs: ${params.runResult.durationMs}`,
      `truncated: ${Boolean(params.runResult.truncated)}`,
      `matchedRules: ${params.matchedRules.join(', ') || 'none'}`,
      '',
      '--- STDOUT ---',
      params.runResult.stdout,
      '',
      '--- STDERR ---',
      params.runResult.stderr,
      '',
    ].join('\n');

    await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
    await chmod(filePath, 0o600).catch(() => {});

    try {
      const names = (await readdir(jobDir)).filter((n) => n.endsWith('.log'));
      if (names.length > CRON_PRECHECK_DEFAULTS.MAX_LOG_FILES_PER_JOB) {
        const stats = await Promise.all(
          names.map(async (n) => {
            try {
              const s = await stat(join(jobDir, n));
              return { name: n, mtimeMs: s.mtimeMs };
            } catch {
              return { name: n, mtimeMs: 0 };
            }
          }),
        );
        stats.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
        await Promise.all(
          stats
            .slice(CRON_PRECHECK_DEFAULTS.MAX_LOG_FILES_PER_JOB)
            .map((entry) => unlink(join(jobDir, entry.name)).catch(() => {})),
        );
      }
    } catch (cleanupErr) {
      logger.warn({ jobId: params.jobId, err: cleanupErr }, 'Cron: preCheck log retention cleanup failed');
    }

    return filePath;
  } catch (err) {
    logger.warn({ jobId: params.jobId, executionId: params.executionId, err }, 'Cron: preCheck log write failed, continuing without log file');
    return undefined;
  }
}

export function buildSelfManagedCronPrompt(msg: CronDispatchMessage): string {
  const completionPolicy = normalizeCronCompletionPolicy(msg.completionPolicy);
  const binding = buildCompactCronControlRef(msg.jobId, completionPolicy, msg.executionId);
  const taskBody = msg.action.type === 'command' ? msg.action.command : '';
  return `${CRON_CONTROL_PROTOCOL.OPEN_TAG}${binding}>\n${taskBody}\n${CRON_CONTROL_PROTOCOL.CLOSE_TAG}`;
}

async function loadCronSendDispatcher(): Promise<CronSendDispatcher> {
  if (cronSendDispatcherOverride) return cronSendDispatcherOverride;
  const modulePath = './send-dispatcher.js';
  const loaded = await import(modulePath) as { dispatchCronSend?: unknown };
  if (typeof loaded.dispatchCronSend !== 'function') {
    throw new Error('cron send dispatcher integration is unavailable');
  }
  return loaded.dispatchCronSend as CronSendDispatcher;
}

function isEnterpriseManagedCronDispatch(msg: CronDispatchMessage): boolean {
  if (msg.enterpriseManaged === true) return true;
  if (typeof msg.enterpriseId === 'string' && msg.enterpriseId.trim().length > 0) return true;
  const sharedActorExtra = msg.sharedActor as { enterpriseManaged?: unknown; enterpriseId?: unknown } | undefined;
  if (sharedActorExtra?.enterpriseManaged === true) return true;
  return typeof sharedActorExtra?.enterpriseId === 'string' && sharedActorExtra.enterpriseId.trim().length > 0;
}

function reportSkippedOk(
  serverLink: ServerLink,
  jobId: string,
  executionId: string | undefined,
  detail: string,
): void {
  if (executionId) {
    getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId, detail);
  }
  sendCommandResult(serverLink, {
    type: CRON_MSG.COMMAND_RESULT,
    jobId,
    executionId,
    status: CRON_EXECUTION_STATUS_SKIPPED_OK,
    detail,
  });
}

async function detectProcessTargetBusy(
  session: SessionRecord,
  name: string,
): Promise<boolean> {
  if (session.runtimeType === 'transport') return false;
  try {
    const status = await detectStatusAsync(name, session.agentType as AgentType);
    return BUSY_STATES.has(status);
  } catch (err) {
    logger.warn({ sessionName: name, err }, 'Cron: status detection failed, proceeding');
    return false;
  }
}

class CronPreCheckTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronPreCheckTargetError';
  }
}

function isRestrictedManagedCommandAction(
  action: CronCommandAction,
  sharedActor?: SharedActorEnvelope,
): boolean {
  return action.managedTargetOnly === true
    || sharedActor?.actorUserId === IMCODES_EXTERNAL_CLI_SENDER;
}

function validateManagedCronCommandTarget(
  session: SessionRecord,
  projectName?: string,
): { ok: true } | { ok: false; reason: string } {
  if (isRawCommandSessionAgentType(session.agentType)) {
    return { ok: false, reason: 'managed_command_raw_target_forbidden' };
  }
  if (isExecutionClone(session)) {
    return { ok: false, reason: 'managed_command_clone_target_forbidden' };
  }
  if (projectName) {
    if (!session.parentSession) {
      if (session.projectName !== projectName) {
        return { ok: false, reason: 'managed_command_cross_project_target_forbidden' };
      }
    } else {
      const allSessions = listSessions();
      const candidateSessions = allSessions.length > 0 ? allSessions : [session];
      if (!cronSessionBelongsToProject(session, projectName, candidateSessions, { allowMissingParentCanonicalMatch: true })) {
        return { ok: false, reason: 'managed_command_cross_project_target_forbidden' };
      }
    }
  }
  return { ok: true };
}

async function deliverCronCommandAction(params: {
  msg: CronDispatchMessage;
  action: CronCommandAction;
  session: SessionRecord;
  name: string;
  jobId: string;
  executionId: string | undefined;
  jobName: string;
  serverLink: ServerLink | null;
  sharedActor?: SharedActorEnvelope;
  sharedMachineAuthority?: string;
  ownerMachineAuthority?: string;
  cronOrder?: number;
}): Promise<boolean> {
  const {
    msg,
    action,
    session,
    name,
    jobId,
    executionId,
    jobName,
    serverLink,
    sharedActor,
    sharedMachineAuthority,
    ownerMachineAuthority,
  } = params;
  const effectiveCronOrder = typeof params.cronOrder === 'number' && Number.isFinite(params.cronOrder)
    ? params.cronOrder
    : Date.now();
  if (serverLink) activeCronServerLink = serverLink;
  ensureCronRecoveryHooks();
  if (isRestrictedManagedCommandAction(action, sharedActor)) {
    const targetCheck = validateManagedCronCommandTarget(session, msg.projectName);
    if (!targetCheck.ok) {
      logger.warn({ jobId, sessionName: name, agentType: session.agentType, reason: targetCheck.reason }, 'Cron: managed command target rejected');
      if (serverLink) reportCronFailure(serverLink, jobId, executionId, `Cron managed command rejected: ${targetCheck.reason}`);
      return false;
    }
  }
  const managedAgent = action.selfManaged && !isRawCommandSessionAgentType(session.agentType);
  if (managedAgent) {
    const control = validateRegisteredCronControlAction(action, jobId);
    if (!control.ok) {
      logger.error({ jobId, sessionName: name, reason: control.reason }, 'Cron: invalid registered control state');
      if (serverLink) reportCronFailure(serverLink, jobId, executionId, `Cron registered control rejected: ${control.reason}`);
      return false;
    }
  }
  logger.info({ jobId, jobName, sessionName: name, command: action.command.slice(0, 80) }, 'Cron: sending command');
  const command = managedAgent
    ? buildSelfManagedCronPrompt(msg)
    : action.command;
  const cronRun = buildCronRunTimelineProjection(msg);

  if (session.runtimeType === 'transport') {
    let runtime = getTransportRuntime(name);
    if (!runtime?.providerSessionId) {
      logger.info({ jobId, sessionName: name }, 'Cron: transport runtime missing or unbound, restoring on demand');
      try {
        runtime = await ensureTransportRuntimeAvailable(name);
      } catch (err) {
        logger.error({ jobId, sessionName: name, err }, 'Cron: transport runtime restore failed');
        if (serverLink) reportCronFailure(serverLink, jobId, executionId, `Cron transport runtime restore failed for ${name}: ${formatErr(err)}`);
        return false;
      }
    }
    if (runtime) {
      const transportRuntime = runtime;
      const queueUntilIdle = action.onlyWhenIdle !== false;
      let timelineProjected = false;
      let queuedReceiptReported = false;
      let queuedClientMessageId: string | null = null;
      const reportQueuedReceipt = () => {
        if (queuedReceiptReported || !serverLink) return;
        queuedReceiptReported = true;
        const queuedDetail = `Queued for immediate delivery when ${name} becomes idle`;
        if (executionId) {
          getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId, queuedDetail);
        }
        sendCommandResult(serverLink, {
          type: CRON_MSG.COMMAND_RESULT,
          jobId,
          executionId,
          status: 'dispatched',
          ledgerState: 'delivered',
          detail: queuedDetail,
        });
      };
      const dispatchAttempt = async (attempt: number): Promise<boolean> => {
        const isBusy = typeof transportRuntime.getStatus === 'function' && transportRuntime.getStatus() !== 'idle';
        const hasPendingQuestion = typeof (transportRuntime as { hasPendingAskQuestion?: () => boolean }).hasPendingAskQuestion === 'function'
          && Boolean((transportRuntime as { hasPendingAskQuestion: () => boolean }).hasPendingAskQuestion());
        if (!hasPendingQuestion) {
          if (attempt > 1 && isBusy) {
            if (typeof transportRuntime.cancel === 'function') await transportRuntime.cancel();
          } else if (!queueUntilIdle && managedAgent && isBusy && !sharedActor) {
            const supportsAppend = (transportRuntime as any).provider?.capabilities?.activeDelegationNotification === AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE
              && typeof (transportRuntime as any).provider?.notifyActiveDelegation === 'function';
            if (!supportsAppend) {
              if (typeof transportRuntime.cancel === 'function') await transportRuntime.cancel();
            }
          }
        }
        const clientMessageId = hasPendingQuestion && queuedClientMessageId
          ? queuedClientMessageId
          : buildCronCommandId(jobId, executionId, attempt);
        const useQueueDelivery = Boolean(sharedActor) || queueUntilIdle || hasPendingQuestion;
        const sendResult = await transportRuntime.send(command, clientMessageId, undefined, undefined, {
          timelineCommitted: true,
          messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
          commandId: clientMessageId,
          cronOrder: effectiveCronOrder,
          ...(useQueueDelivery
            ? {
                deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
                nonEvictable: true as const,
                noExpiry: true as const,
                ...(cronRun ? { cronRun } : {}),
                ...(sharedActor ? { sharedActor } : {}),
              }
            : managedAgent
              ? { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND }
              : {}),
          ...(sharedActor && sharedMachineAuthority ? { sharedMachineAuthority } : {}),
          ...(ownerMachineAuthority ? { ownerMachineAuthority } : {}),
        });
        if (supersededCronCommandIds.has(clientMessageId)) {
          collector?.cancel();
          reportCronSuperseded(serverLink, jobId, executionId);
          return false;
        }
        if (sendResult === 'queued') {
          queuedClientMessageId = clientMessageId;
          collector?.waitForQueueDelivery(clientMessageId);
          reportQueuedReceipt();
          return true;
        }
        if (serverLink && executionId) {
          getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId);
        }
        if (!timelineProjected && cronRun) {
          timelineEmitter.emit(name, 'user.message', {
            text: command,
            allowDuplicate: true,
            cronRun,
            [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
          }, { source: 'daemon', confidence: 'high' });
          timelineProjected = true;
        }
        return true;
      };
      const collector = serverLink
        ? collectCommandResult(name, jobId, executionId, serverLink, {
            retry: async (attempt) => { await dispatchAttempt(attempt); },
            retryDelayMs: CRON_TRANSIENT_RETRY_DELAY_MS,
            maxAttempts: CRON_TRANSIENT_MAX_ATTEMPTS,
            maxWaitMs: CRON_COMMAND_ATTEMPT_TIMEOUT_MS,
            runtime: transportRuntime,
          })
        : null;
      try {
        return await dispatchAttempt(1);
      } catch (err) {
        collector?.cancel();
        logger.error({ jobId, sessionName: name, err }, 'Cron: transport send failed');
        if (serverLink) reportCronFailure(serverLink, jobId, executionId, `Cron transport send failed for ${name}: ${formatErr(err)}`);
        return false;
      }
    } else {
      logger.warn({ jobId, sessionName: name }, 'Cron: transport runtime unavailable after restore');
      if (serverLink) reportCronFailure(serverLink, jobId, executionId, `Cron transport runtime unavailable after restore for ${name}`);
      return false;
    }
  } else {
    const queueUntilIdle = action.onlyWhenIdle !== false;
    const forceQueue = queueUntilIdle && (await detectProcessTargetBusy(session, name));
    const collector = serverLink ? collectCommandResult(name, jobId, executionId, serverLink) : null;
    const authorityBinding = sharedActor
      ? bindProcessSharedMachineActivity(
          name,
          session.sessionInstanceId && session.runtimeEpoch
            ? { sessionInstanceId: session.sessionInstanceId, runtimeEpoch: session.runtimeEpoch }
            : null,
          {
            kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
            actorUserId: sharedActor.actorUserId,
            ...(sharedMachineAuthority ? { authority: sharedMachineAuthority } : {}),
          },
          { sessionRunning: session.state === 'running' || forceQueue },
        )
      : ownerMachineAuthority && session.sessionInstanceId && session.runtimeEpoch
        ? bindProcessSharedMachineActivity(
            name,
            { sessionInstanceId: session.sessionInstanceId, runtimeEpoch: session.runtimeEpoch },
            { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: ownerMachineAuthority },
            { sessionRunning: session.state === 'running' || forceQueue },
          )
        : null;
    let authoritySettled = false;
    const settleAuthority = () => {
      if (authoritySettled) return;
      authoritySettled = true;
      authorityBinding?.settle();
    };
    const processCommandId = buildCronCommandId(jobId, executionId);
    let queuedForLater = false;
    try {
      const sendResult = await (cronProcessCommandSenderOverride ?? sendProcessSessionMessageForAutomation)(name, command, {
        commandId: processCommandId,
        cronOrder: effectiveCronOrder,
        ...(queueUntilIdle ? { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE } : {}),
        ...(forceQueue ? { forceQueue: true } : {}),
        userMessageMetadata: {
          allowDuplicate: true,
          memoryExcluded: true,
          // A scheduled run, not the human's input, even without a run projection.
          messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
          ...(cronRun ? { cronRun } : {}),
          ...(sharedActor ? { sharedActor } : {}),
        },
        onTyped: () => {
          authorityBinding?.typed();
          collector?.markProcessQueueDelivered();
          settleAuthority();
        },
        onSuperseded: () => {
          collector?.cancel();
          settleAuthority();
          handleCronRecipientSuperseded({
            sessionName: name,
            commandId: processCommandId,
            scheduleId: jobId,
            executionId,
          });
        },
        onAborted: () => {
          collector?.cancel();
          settleAuthority();
        },
        onPreWriteError: () => {
          settleAuthority();
        },
      });
      if (supersededCronCommandIds.has(processCommandId) || sendResult === 'aborted') {
        collector?.cancel();
        settleAuthority();
        if (supersededCronCommandIds.has(processCommandId)) {
          reportCronSuperseded(serverLink, jobId, executionId);
        }
        return false;
      }
      if (sendResult === 'queued') {
        queuedForLater = true;
        collector?.waitForProcessQueueDelivery();
        if (serverLink) {
          const queuedDetail = `Queued for immediate delivery when ${name} becomes idle`;
          if (executionId) {
            getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId, queuedDetail);
          }
          sendCommandResult(serverLink, {
            type: CRON_MSG.COMMAND_RESULT,
            jobId,
            executionId,
            status: 'dispatched',
            ledgerState: 'delivered',
            detail: queuedDetail,
          });
        }
      } else if (serverLink && executionId) {
        getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId);
      }
      return true;
    } catch (error) {
      collector?.cancel();
      settleAuthority();
      logger.error({ jobId, sessionName: name, error }, 'Cron: process session send failed');
      if (serverLink) reportCronFailure(serverLink, jobId, executionId, `Cron process session send failed for ${name}: ${formatErr(error)}`);
      return false;
    } finally {
      if (!queuedForLater) {
        settleAuthority();
      }
    }
  }
}

async function runPreCheckAndDeliver(params: {
  msg: CronDispatchMessage;
  action: CronCommandAction;
  preCheck: CronScriptPreCheck;
  session: SessionRecord;
  name: string;
  jobId: string;
  executionId: string | undefined;
  jobName: string;
  serverLink: ServerLink;
  sharedActor?: SharedActorEnvelope;
  ownerMachineAuthority?: string;
  occurrenceOrder: number;
}): Promise<void> {
  const {
    msg,
    action,
    preCheck,
    name,
    jobId,
    executionId,
    jobName,
    serverLink,
    sharedActor,
    ownerMachineAuthority,
    occurrenceOrder,
  } = params;
  let pendingTokenHash: string | null = null;
  try {
    const plannedLog = buildCronPreCheckLogPaths(jobId, executionId);
    const scriptEnv: Record<string, string> = {
      IMCODES_CRON_LOG_FILE: plannedLog.filePath,
      IMCODES_CRON_JOB_ID: jobId,
      IMCODES_CRON_EXECUTION_ID: executionId ?? '',
    };
    const effectiveScriptTimeoutMs = Math.max(
      CRON_PRECHECK_DEFAULTS.MIN_TIMEOUT_MS,
      Math.min(CRON_PRECHECK_DEFAULTS.MAX_TIMEOUT_MS, preCheck.timeoutMs ?? CRON_PRECHECK_DEFAULTS.TIMEOUT_MS),
    );
    const maxQueueWaitMs = Math.max(0, acceptedLeaseBudgetMsForPreCheck - effectiveScriptTimeoutMs);
    let callbackTimeoutMs = 0;

    const runResult = await withCronPreCheckSlot(maxQueueWaitMs, async () => {
      // Re-read and re-validate the target session after acquiring the slot so a
      // queued preCheck never registers callbacks or spawns against a stale target.
      const slotSession = getSession(name);
      if (!slotSession) {
        throw new CronPreCheckTargetError(`Cron target session not found: ${name}`);
      }
      if (isRestrictedManagedCommandAction(action, sharedActor)) {
        const slotTargetCheck = validateManagedCronCommandTarget(slotSession, msg.projectName);
        if (!slotTargetCheck.ok) {
          throw new CronPreCheckTargetError(`Cron managed command rejected: ${slotTargetCheck.reason}`);
        }
      }
      if (preCheck.asyncCallback) {
        // Register the callback token only after a slot is granted so queue delay does not burn TTL.
        const rawToken = randomBytes(32).toString('hex');
        pendingTokenHash = hashCronCallbackToken(rawToken);
        callbackTimeoutMs = preCheck.callbackTimeoutMs ?? CRON_PRECHECK_DEFAULTS.CALLBACK_TIMEOUT_MS;
        const now = Date.now();
        getTransportQueueStore().registerCronPreCheckCallback({
          tokenHash: pendingTokenHash,
          serverId: msg.serverId,
          jobId,
          jobName,
          executionId: executionId ?? null,
          projectName: msg.projectName,
          targetRole: msg.targetRole,
          targetSessionName: name,
          completionPolicy: msg.completionPolicy ?? null,
          onlyWhenIdle: action.onlyWhenIdle ?? null,
          actionJson: JSON.stringify(action),
          createdAt: occurrenceOrder,
          expiresAt: now + callbackTimeoutMs,
        });
        scriptEnv.IMCODES_CRON_CALLBACK_URL = `http://127.0.0.1:${getCronPreCheckHookPort()}${CRON_PRECHECK_CALLBACK_PATH}`;
        scriptEnv.IMCODES_CRON_CALLBACK_TOKEN = rawToken;
      }

      return runCronPreCheckScript(preCheck, {
        jobId,
        executionId,
        defaultCwd: slotSession.projectDir || undefined,
        env: scriptEnv,
      });
    });

    if (preCheck.asyncCallback) {
      if (!runResult.timedOut && runResult.exitCode === 0) {
        const detail = `Async pre-check launched (awaiting callback within ${callbackTimeoutMs}ms)`;
        if (executionId) {
          getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId, detail);
        }
        sendCommandResult(serverLink, {
          type: CRON_MSG.COMMAND_RESULT,
          jobId,
          executionId,
          status: 'dispatched',
          ledgerState: 'delivered',
          detail,
        });
        return;
      }

      if (pendingTokenHash) {
        getTransportQueueStore().invalidateCronPreCheckCallback(pendingTokenHash);
        pendingTokenHash = null;
      }
      const launcherEval = await evaluateDaemonPreCheckResult(preCheck, runResult);
      const matchedRules = launcherEval.matchedRules.length > 0
        ? launcherEval.matchedRules
        : [runResult.timedOut ? 'timeout' : 'nonZeroExit'];
      const logFilePath = await writeCronPreCheckLogFile({
        jobId,
        jobName,
        executionId,
        runResult,
        matchedRules,
        targetPath: plannedLog.filePath,
      });
      const latestSession = getSession(name);
      if (!latestSession) {
        reportCronFailure(serverLink, jobId, executionId, `Cron target session not found: ${name}`);
        return;
      }
      const renderedCommand = renderCronPreCheckCommand(
        action.command,
        runResult,
        matchedRules,
        logFilePath,
      );
      const renderedAction: CronCommandAction = { ...action, command: renderedCommand };
      const renderedMsg: CronDispatchMessage = { ...msg, action: renderedAction };
      await deliverCronCommandAction({
        msg: renderedMsg,
        action: renderedAction,
        session: latestSession,
        name,
        jobId,
        executionId,
        jobName,
        serverLink,
        ownerMachineAuthority,
        cronOrder: occurrenceOrder,
      });
      return;
    }

    const evalResult = await evaluateDaemonPreCheckResult(preCheck, runResult);
    if (!evalResult.triggered) {
      const exitStr = runResult.exitCode === null ? 'null' : String(runResult.exitCode);
      reportSkippedOk(
        serverLink,
        jobId,
        executionId,
        `Check OK (exit=${exitStr}, ${runResult.durationMs}ms); alert suppressed`,
      );
      return;
    }

    const logFilePath = await writeCronPreCheckLogFile({
      jobId,
      jobName,
      executionId,
      runResult,
      matchedRules: evalResult.matchedRules,
      targetPath: plannedLog.filePath,
    });

    const latestSession = getSession(name);
    if (!latestSession) {
      reportCronFailure(serverLink, jobId, executionId, `Cron target session not found: ${name}`);
      return;
    }

    const renderedCommand = renderCronPreCheckCommand(
      action.command,
      runResult,
      evalResult.matchedRules,
      logFilePath,
    );
    const renderedAction: CronCommandAction = { ...action, command: renderedCommand };
    const renderedMsg: CronDispatchMessage = { ...msg, action: renderedAction };

    await deliverCronCommandAction({
      msg: renderedMsg,
      action: renderedAction,
      session: latestSession,
      name,
      jobId,
      executionId,
      jobName,
      serverLink,
      ownerMachineAuthority,
      cronOrder: occurrenceOrder,
    });
  } catch (err) {
    if (pendingTokenHash) {
      getTransportQueueStore().invalidateCronPreCheckCallback(pendingTokenHash);
    }
    if (err instanceof CronPreCheckTargetError) {
      logger.warn({ jobId, executionId, sessionName: name, reason: err.message }, 'Cron: preCheck target invalidated before script launch');
      reportCronFailure(serverLink, jobId, executionId, err.message);
      return;
    }
    logger.error({ jobId, executionId, err }, 'Cron: preCheck execution failed');
    reportCronFailure(serverLink, jobId, executionId, `Cron preCheck failed: ${formatErr(err)}`);
  } finally {
    activePreCheckJobs.delete(jobId);
  }
}

function capCallbackOutputFields(stdoutRaw: string, stderrRaw: string): {
  stdout: string;
  stderr: string;
  truncated: boolean;
} {
  let remaining: number = CRON_PRECHECK_DEFAULTS.MAX_OUTPUT_BYTES;
  let truncated = false;

  const sliceUtf8 = (input: string): string => {
    const buf = Buffer.from(input, 'utf8');
    if (buf.length <= remaining) {
      remaining -= buf.length;
      return input;
    }
    truncated = true;
    const sliced = buf.subarray(0, Math.max(0, remaining)).toString('utf8');
    remaining = 0;
    return sliced;
  };

  const stdout = sliceUtf8(stdoutRaw);
  const stderr = sliceUtf8(stderrRaw);
  return { stdout, stderr, truncated };
}

function parseCronCallbackRunResult(
  payload: unknown,
  createdAt: number,
  now: number,
): { ok: true; value: CronPreCheckRunResult } | { ok: false; error: string } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'callback_payload_must_be_object' };
  }
  const obj = payload as Record<string, unknown>;
  let exitCode: number | null = 0;
  if (obj.exitCode !== undefined) {
    if (obj.exitCode === null) {
      exitCode = null;
    } else if (typeof obj.exitCode === 'number' && Number.isInteger(obj.exitCode)) {
      exitCode = obj.exitCode;
    } else {
      return { ok: false, error: 'invalid_exit_code' };
    }
  }
  let timedOut = false;
  if (obj.timedOut !== undefined) {
    if (typeof obj.timedOut !== 'boolean') return { ok: false, error: 'invalid_timed_out' };
    timedOut = obj.timedOut;
  }
  let durationMs = Math.max(0, now - createdAt);
  if (obj.durationMs !== undefined) {
    if (typeof obj.durationMs !== 'number' || !Number.isFinite(obj.durationMs) || obj.durationMs < 0) {
      return { ok: false, error: 'invalid_duration_ms' };
    }
    durationMs = Math.round(obj.durationMs);
  }
  if (obj.stdout !== undefined && typeof obj.stdout !== 'string') {
    return { ok: false, error: 'invalid_stdout' };
  }
  if (obj.stderr !== undefined && typeof obj.stderr !== 'string') {
    return { ok: false, error: 'invalid_stderr' };
  }
  const capped = capCallbackOutputFields(
    typeof obj.stdout === 'string' ? obj.stdout : '',
    typeof obj.stderr === 'string' ? obj.stderr : '',
  );
  return {
    ok: true,
    value: {
      exitCode,
      timedOut,
      durationMs,
      stdout: capped.stdout,
      stderr: capped.stderr,
      truncated: capped.truncated,
    },
  };
}

async function deliverStoredPreCheckAlert(
  record: CronPreCheckCallbackRecord,
  action: CronCommandAction,
  runResult: CronPreCheckRunResult,
  matchedRules: string[],
): Promise<{ delivered: boolean; logFilePath?: string; reason?: string }> {
  const logFilePath = await writeCronPreCheckLogFile({
    jobId: record.jobId,
    jobName: record.jobName,
    executionId: record.executionId ?? undefined,
    runResult,
    matchedRules,
  });

  const session = getSession(record.targetSessionName);
  if (!session) {
    logger.warn(
      { jobId: record.jobId, sessionName: record.targetSessionName },
      'Cron: preCheck callback target session not found',
    );
    return { delivered: false, logFilePath, reason: 'target_session_not_found' };
  }

  const effectiveAction: CronCommandAction = {
    ...action,
    ...(record.onlyWhenIdle !== null ? { onlyWhenIdle: record.onlyWhenIdle } : {}),
  };

  const renderedCommand = renderCronPreCheckCommand(
    action.command,
    runResult,
    matchedRules,
    logFilePath,
  );
  const renderedAction: CronCommandAction = {
    ...effectiveAction,
    command: renderedCommand,
  };
  const renderedMsg: CronDispatchMessage = {
    type: CRON_MSG.DISPATCH,
    serverId: record.serverId,
    jobId: record.jobId,
    jobName: record.jobName,
    ...(record.executionId ? { executionId: record.executionId } : {}),
    projectName: record.projectName,
    targetRole: record.targetRole,
    targetSessionName: record.targetSessionName,
    ...(record.completionPolicy
      ? { completionPolicy: normalizeCronCompletionPolicy(record.completionPolicy) }
      : {}),
    action: renderedAction,
  };

  const delivered = await deliverCronCommandAction({
    msg: renderedMsg,
    action: renderedAction,
    session,
    name: record.targetSessionName,
    jobId: record.jobId,
    executionId: record.executionId ?? undefined,
    jobName: record.jobName,
    serverLink: activeCronServerLink,
    cronOrder: record.createdAt,
  });
  return {
    delivered,
    logFilePath,
    ...(!delivered ? { reason: 'delivery_failed' } : {}),
  };
}

export async function handleCronPreCheckCallbackRequest(params: {
  token: string;
  payload: unknown;
  now?: number;
}): Promise<
  | { ok: true; status: 200; triggered: boolean; delivered: boolean; reason?: string; logFile?: string; statusLabel?: string }
  | { ok: false; status: 400 | 401 | 500; error: string }
> {
  const now = params.now ?? Date.now();
  const token = params.token.trim();
  if (!token) {
    return { ok: false, status: 401, error: 'missing_callback_token' };
  }
  const preliminary = parseCronCallbackRunResult(params.payload, now, now);
  if (!preliminary.ok) {
    return { ok: false, status: 400, error: preliminary.error };
  }

  const tokenHash = hashCronCallbackToken(token);
  const record = getTransportQueueStore().consumeCronPreCheckCallback(tokenHash, now);
  if (!record) {
    return { ok: false, status: 401, error: 'invalid_or_expired_callback_token' };
  }

  const parsedRun = parseCronCallbackRunResult(params.payload, record.createdAt, now);
  if (!parsedRun.ok) {
    return { ok: false, status: 400, error: parsedRun.error };
  }

  let action: CronCommandAction;
  try {
    const raw = JSON.parse(record.actionJson) as unknown;
    if (!raw || typeof raw !== 'object' || (raw as { type?: unknown }).type !== 'command') {
      return { ok: false, status: 500, error: 'stored_callback_action_invalid' };
    }
    action = raw as CronCommandAction;
  } catch {
    return { ok: false, status: 500, error: 'stored_callback_action_corrupt' };
  }

  const validatedPreCheck = validateCronScriptPreCheck(action.preCheck);
  if (!validatedPreCheck.ok) {
    return { ok: false, status: 500, error: 'stored_callback_precheck_invalid' };
  }

  const evalResult = await evaluateDaemonPreCheckResult(validatedPreCheck.value, parsedRun.value);
  if (!evalResult.triggered) {
    return {
      ok: true,
      status: 200,
      triggered: false,
      delivered: false,
      statusLabel: CRON_EXECUTION_STATUS_SKIPPED_OK,
    };
  }

  const outcome = await deliverStoredPreCheckAlert(
    record,
    action,
    parsedRun.value,
    evalResult.matchedRules,
  );
  return {
    ok: true,
    status: 200,
    triggered: true,
    delivered: outcome.delivered,
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    ...(outcome.logFilePath ? { logFile: outcome.logFilePath } : {}),
  };
}

export async function sweepExpiredCronPreCheckCallbacks(now = Date.now()): Promise<number> {
  const expiredRows = getTransportQueueStore().claimExpiredCronPreCheckCallbacks(now);
  let alerted = 0;
  for (const row of expiredRows) {
    try {
      const action = JSON.parse(row.actionJson) as CronCommandAction;
      const validated = validateCronScriptPreCheck(action.preCheck);
      if (!validated.ok) continue;
      if (validated.value.triggerOn.timeout === false) continue;

      const runResult: CronPreCheckRunResult = {
        exitCode: null,
        timedOut: true,
        durationMs: Math.max(0, now - row.createdAt),
        stdout: '',
        stderr: 'Async preCheck callback timed out before reporting completion',
        truncated: false,
      };
      const outcome = await deliverStoredPreCheckAlert(row, action, runResult, ['timeout']);
      if (outcome.delivered) alerted += 1;
    } catch (err) {
      logger.warn({ jobId: row.jobId, executionId: row.executionId, err }, 'Cron: failed to process expired preCheck callback');
    }
  }
  return alerted;
}

export function startCronPreCheckCallbackSweeper(
  intervalMs = CRON_PRECHECK_DEFAULTS.CALLBACK_SWEEP_INTERVAL_MS,
): void {
  stopCronPreCheckCallbackSweeper();
  preCheckCallbackSweepTimer = setInterval(() => {
    void sweepExpiredCronPreCheckCallbacks().catch((err) => {
      logger.warn({ err }, 'Cron: preCheck callback sweep failed');
    });
  }, intervalMs);
  preCheckCallbackSweepTimer.unref?.();
}

export function stopCronPreCheckCallbackSweeper(): void {
  if (preCheckCallbackSweepTimer) {
    clearInterval(preCheckCallbackSweepTimer);
    preCheckCallbackSweepTimer = null;
  }
}

function reportCronFailure(
  serverLink: ServerLink,
  jobId: string,
  executionId: string | undefined,
  detail: string,
): void {
  if (executionId) {
    getTransportQueueStore().markCronDispatchFailed?.(jobId, executionId, detail);
  }
  sendCommandResult(serverLink, {
    type: CRON_MSG.COMMAND_RESULT,
    jobId,
    executionId,
    status: 'error',
    detail,
  });
}

export async function executeCronJob(msg: CronDispatchMessage, serverLink: ServerLink): Promise<void> {
  activeCronServerLink = serverLink;
  ensureCronRecoveryHooks();
  // Capture occurrence order ONCE at ingress before any async preCheck, busy probe, or runtime restore.
  const occurrenceOrder = typeof msg.dispatchedAt === 'number' && Number.isFinite(msg.dispatchedAt)
    ? msg.dispatchedAt
    : Date.now();
  const { jobId, executionId, jobName, projectName, targetRole, targetSessionName } = msg;
  if (isEnterpriseManagedCronDispatch(msg)) {
    logger.warn({ jobId, executionId, actionType: (msg.action as { type?: unknown })?.type }, 'Cron: enterprise local cron dispatch refused');
    sendCommandResult(serverLink, {
      type: CRON_MSG.COMMAND_RESULT,
      jobId,
      executionId,
      status: 'error',
      detail: CRON_ENTERPRISE_LOCAL_DISPATCH_DISABLED_ERROR,
    });
    return;
  }
  const rawOwnerMachineAuthority = msg[OWNER_MACHINE_AUTHORITY_FIELD];
  const rawSharedMachineAuthority = msg[SHARED_MACHINE_AUTHORITY_FIELD];
  const sharedActor = msg.sharedActor && msg.sharedActor.effectiveActorRole === 'participant'
    ? msg.sharedActor
    : undefined;
  const sharedMachineAuthority = typeof rawSharedMachineAuthority === 'string' && rawSharedMachineAuthority.trim()
    ? rawSharedMachineAuthority.trim()
    : undefined;
  // Participant-scoped dispatches must never inherit owner authority even if both fields are present.
  const ownerMachineAuthority = !sharedActor && typeof rawOwnerMachineAuthority === 'string' && rawOwnerMachineAuthority.trim()
    ? rawOwnerMachineAuthority.trim()
    : undefined;
  // The server outbox may resend after a crash between WS delivery and its
  // `dispatched` acknowledgement.  Claim the logical occurrence in the
  // daemon's durable SQLite ledger before resolving a target or invoking any
  // action.  A duplicate gets a terminal receipt but never re-enters command,
  // structured-send, or P2P side effects.
  if (executionId && !getTransportQueueStore().claimCronDispatch(jobId, executionId)) {
    const existing = getTransportQueueStore().getCronDispatchRecord?.(jobId, executionId) ?? null;
    logger.info({ jobId, executionId, ledgerState: existing?.state ?? 'accepted' }, 'Cron: duplicate dispatch ignored');
    if (existing?.state === 'failed') {
      sendCommandResult(serverLink, {
        type: CRON_MSG.COMMAND_RESULT,
        jobId,
        executionId,
        status: 'error',
        ledgerState: 'failed',
        detail: existing.detail ?? 'Cron execution previously failed',
      });
      return;
    }
    sendCommandResult(serverLink, {
      type: CRON_MSG.COMMAND_RESULT,
      jobId,
      executionId,
      status: 'dispatched',
      ledgerState: existing?.state === 'delivered' ? 'delivered' : 'accepted',
      detail: 'Cron execution already accepted; duplicate dispatch ignored',
    });
    return;
  }
  const action = normalizeCronSendActionForInterval(msg.action);

  // Resolve target session: prefer direct session name, fall back to canonical role lookup
  // with unique same-effective-project main-session fallback only on canonical miss.
  let name: string;
  let session: SessionRecord | undefined;
  let lookupSessions: readonly SessionRecord[] = [];
  if (targetSessionName) {
    name = targetSessionName;
    session = getSession(name);
    if (session && session.parentSession) {
      lookupSessions = listSessions();
    }
  } else {
    if (!CRON_MAIN_ROLE_PATTERN.test(targetRole)) {
      logger.warn({ jobId, targetRole }, 'Cron: invalid target role');
      reportCronFailure(serverLink, jobId, executionId, `Cron target role is invalid: ${targetRole}`);
      return;
    }
    const canonicalName = sessionName(projectName, targetRole as 'brain' | `w${number}`);
    const fast = getSession(canonicalName);
    if (fast) {
      session = fast;
      name = canonicalName;
    } else {
      lookupSessions = listSessions();
      const lookup = findCronMainSession(
        projectName,
        targetRole,
        lookupSessions,
        () => undefined,
      );
      if (!lookup.ok) {
        logger.warn({ jobId, projectName, targetRole, matches: lookup.matches }, 'Cron: ambiguous main target session, skipping');
        reportCronFailure(serverLink, jobId, executionId, `Cron target session is ambiguous for ${projectName}/${targetRole}: ${lookup.matches.join(', ')}`);
        return;
      }
      session = lookup.session ?? undefined;
      name = session?.name ?? canonicalName;
    }
  }

  if (!session) {
    logger.warn({ jobId, sessionName: name }, 'Cron: target session not found, skipping');
    reportCronFailure(serverLink, jobId, executionId, `Cron target session not found: ${name}`);
    return;
  }

  // Cross-project guard: verify sub-session belongs to the expected project
  if (targetSessionName && session.parentSession) {
    const candidateSessions = lookupSessions.length > 0 ? lookupSessions : [session];
    if (!cronSessionBelongsToProject(session, projectName, candidateSessions, { allowMissingParentCanonicalMatch: true })) {
      logger.warn({ jobId, targetSessionName, projectName, parentSession: session.parentSession }, 'Cron: cross-project sub-session targeting blocked');
      reportCronFailure(serverLink, jobId, executionId, `Cron target session ${targetSessionName} does not belong to project ${projectName}`);
      return;
    }
  }

  if (sharedActor?.actorUserId === IMCODES_EXTERNAL_CLI_SENDER) {
    if (!isAllowedExternalCliRestrictedCronAction(action)) {
      logger.warn({ jobId, actionType: (action as { type?: unknown }).type }, 'Cron: unsupported action rejected for external_cli');
      reportCronFailure(
        serverLink,
        jobId,
        executionId,
        'Cron restricted action rejected: external_cli only allows structured send or selfManaged command',
      );
      return;
    }
    if (action.type === 'command') {
      if (action.selfManaged !== true || !validateManagedCronCommandTarget(session, projectName).ok) {
        logger.warn({ jobId, sessionName: name, agentType: session.agentType }, 'Cron: external_cli command rejected for invalid target');
        reportCronFailure(
          serverLink,
          jobId,
          executionId,
          'Cron restricted command rejected: external_cli selfManaged command requires a managed agent target',
        );
        return;
      }
      const control = validateRegisteredCronControlAction(action, jobId);
      if (!control.ok) {
        logger.error({ jobId, sessionName: name, reason: control.reason }, 'Cron: invalid registered control state for external_cli');
        reportCronFailure(serverLink, jobId, executionId, `Cron registered control rejected: ${control.reason}`);
        return;
      }
    }
  }

  if (action.type === 'command' && isRestrictedManagedCommandAction(action, sharedActor)) {
    const targetCheck = validateManagedCronCommandTarget(session, projectName);
    if (!targetCheck.ok) {
      logger.warn({ jobId, sessionName: name, agentType: session.agentType, reason: targetCheck.reason }, 'Cron: managed command target rejected');
      reportCronFailure(serverLink, jobId, executionId, `Cron managed command rejected: ${targetCheck.reason}`);
      return;
    }
  }

  if (action.type === 'command' && action.preCheck !== undefined) {
    if (sharedActor) {
      logger.warn({ jobId, actorUserId: sharedActor.actorUserId }, 'Cron: preCheck rejected for shared/restricted actor');
      reportCronFailure(
        serverLink,
        jobId,
        executionId,
        'Cron preCheck rejected: only host owner may execute preCheck scripts',
      );
      return;
    }
    const validatedPreCheck = validateCronScriptPreCheck(action.preCheck);
    if (!validatedPreCheck.ok) {
      logger.warn({ jobId, error: validatedPreCheck.error }, 'Cron: invalid preCheck rejected');
      reportCronFailure(serverLink, jobId, executionId, `Cron invalid preCheck: ${validatedPreCheck.error}`);
      return;
    }
    const managedAgent = action.selfManaged && !isRawCommandSessionAgentType(session.agentType);
    if (managedAgent) {
      const control = validateRegisteredCronControlAction(action, jobId);
      if (!control.ok) {
        logger.error({ jobId, sessionName: name, reason: control.reason }, 'Cron: invalid registered control state');
        reportCronFailure(serverLink, jobId, executionId, `Cron registered control rejected: ${control.reason}`);
        return;
      }
    }
    if (activePreCheckJobs.has(jobId)) {
      logger.info({ jobId, executionId }, 'Cron: previous preCheck still running, skipping occurrence');
      reportSkippedOk(serverLink, jobId, executionId, 'previous_precheck_still_running');
      return;
    }
    activePreCheckJobs.add(jobId);
    sendCommandResult(serverLink, {
      type: CRON_MSG.COMMAND_RESULT,
      jobId,
      executionId,
      status: 'dispatched',
      ledgerState: 'accepted',
      detail: 'Pre-check script started asynchronously',
    });
    void runPreCheckAndDeliver({
      msg,
      action,
      preCheck: validatedPreCheck.value,
      session,
      name,
      jobId,
      executionId,
      jobName,
      serverLink,
      sharedActor,
      ownerMachineAuthority,
      occurrenceOrder,
    });
    return;
  }

  if (action.type === 'command') {
    await deliverCronCommandAction({
      msg,
      action,
      session,
      name,
      jobId,
      executionId,
      jobName,
      serverLink,
      sharedActor,
      sharedMachineAuthority,
      ownerMachineAuthority,
      cronOrder: occurrenceOrder,
    });
    return;
  }

  if (action.type === 'send') {
    // Only an explicit server-authorized `exactTargetSessionName` engages exact-session mode.
    // Whole-server shares with an explicit execution `targetSessionName` and no owner token
    // must keep normal sibling/broadcast send semantics.
    const exactTarget = typeof msg.exactTargetSessionName === 'string' && msg.exactTargetSessionName.trim()
      ? msg.exactTargetSessionName.trim()
      : null;

    if (exactTarget) {
      if (action.broadcast === true) {
        reportCronFailure(serverLink, jobId, executionId, 'Cron structured send rejected: broadcast is forbidden for scoped cron');
        return;
      }
      if (action.target.trim() !== exactTarget) {
        reportCronFailure(serverLink, jobId, executionId, `Cron structured send target mismatch: expected ${exactTarget}`);
        return;
      }
      const exactRecipient = getSession(exactTarget);
      const allSessions = listSessions();
      const candidateSessions = allSessions.length > 0 ? allSessions : (exactRecipient ? [exactRecipient] : []);
      const belongsToProject = !!exactRecipient
        && cronSessionBelongsToProject(exactRecipient, projectName, candidateSessions);
      if (!exactRecipient || exactRecipient.state === 'stopped' || isExecutionClone(exactRecipient) || !belongsToProject) {
        reportCronFailure(serverLink, jobId, executionId, `Cron structured send exact target unavailable: ${exactTarget}`);
        return;
      }
      const queueUntilIdle = action.onlyWhenIdle !== false;
      const cronCommandId = buildCronCommandId(jobId, executionId);
      const exactForceQueue = queueUntilIdle
        && exactRecipient.runtimeType !== 'transport'
        && (await detectProcessTargetBusy(exactRecipient, exactRecipient.name));

      if (exactTarget === name) {
        // Authorized self-session send uses the exact session-dispatch boundary directly,
        // avoiding send-tool's sibling exclusion and fuzzy label/agentType matching.
        const evidence = allSessions.length > 0 ? allSessions : [exactRecipient];
        const gate = evaluateDelegationAdmission(evidence, [exactRecipient], Date.now(), { newWorkload: true });
        if (gate.dispatchable.length === 0) {
          const blocked = gate.blocked[0];
          reportCronFailure(
            serverLink,
            jobId,
            executionId,
            blocked?.reason === DELEGATION_ADMISSION_REASONS.TARGET_LIMITED
              ? JSON.stringify({
                  reason: blocked.reason,
                  targets: gate.blocked,
                  alternatives: [],
                  retryAt: blocked.retryAt,
                })
              : `Cron structured send target unavailable: ${exactTarget}`,
          );
          return;
        }
        const dispatchId = createSendDispatchId();
        const messageId = createSendMessageId();
        markCronSendPending(jobId, executionId);
        try {
          const exactSender = cronExactSelfSenderOverride ?? (await import('./session-dispatch.js')).dispatchSessionMessage;
          const exactResult = await exactSender(exactRecipient, action.message, {
            dispatchId,
            messageId,
            messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
            ...(queueUntilIdle ? { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE } : {}),
            cronCommandId,
            cronOrder: occurrenceOrder,
            nonEvictable: true,
            noExpiry: true,
            ...(exactForceQueue ? { forceQueue: true } : {}),
            ...(sharedActor ? { sharedActor } : {}),
            ...(sharedActor && sharedMachineAuthority ? { sharedMachineAuthority } : {}),
            ...(ownerMachineAuthority ? { ownerMachineAuthority } : {}),
          });
          if (exactResult === 'aborted' || exactResult === 'capacity_exhausted') {
            reportCronFailure(serverLink, jobId, executionId, `Cron structured send ${exactResult} for ${exactRecipient.name}`);
            return;
          }
          const deliveryStatus = exactResult === 'queued' ? 'queued' : 'delivered';
          const exactDeliveries = [{ target: exactRecipient.name, messageId, status: deliveryStatus as 'queued' | 'delivered' }];
          let exactDetail = JSON.stringify({
            dispatchId,
            deliveries: exactDeliveries,
          });
          if (executionId) {
            const committed = commitCronSendDeliveries({ jobId, executionId, dispatchId, deliveries: exactDeliveries });
            exactDetail = committed.detail;
            if (committed.allSuperseded) {
              reportCronSuperseded(serverLink, jobId, executionId);
              return;
            }
          }
          sendCommandResult(serverLink, {
            type: CRON_MSG.COMMAND_RESULT,
            jobId,
            executionId,
            status: 'dispatched',
            ...(exactResult === 'queued' ? { ledgerState: 'delivered' as const } : {}),
            detail: exactDetail,
          });
        } catch (err) {
          logger.error({ jobId, executionId, err }, 'Cron: exact self-session send dispatch failed');
          sendCommandResult(serverLink, {
            type: CRON_MSG.COMMAND_RESULT,
            jobId,
            executionId,
            status: 'error',
            detail: `Cron structured send failed: ${formatErr(err)}`,
          });
        }
        return;
      }

      // Authorized cross-session scoped cron send must still enforce exactTargetOnly (no label/agentType fallback).
      markCronSendPending(jobId, executionId);
      try {
        const dispatchCronSend = await loadCronSendDispatcher();
        const result = await dispatchCronSend({
          fromSessionName: name,
          target: exactTarget,
          exactTargetOnly: true,
          message: action.message,
          ...(action.reply !== undefined ? { reply: action.reply } : {}),
          ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
          ...(queueUntilIdle ? { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE } : {}),
          cronCommandId,
          cronOrder: occurrenceOrder,
          ...(sharedActor ? { sharedActor } : {}),
          ...(sharedActor && sharedMachineAuthority ? { sharedMachineAuthority } : {}),
          ...(ownerMachineAuthority ? { ownerMachineAuthority } : {}),
        });
        const anySucceeded = result.deliveries.some((delivery) => delivery.status !== 'failed');
        const anyQueued = result.deliveries.some((delivery) => delivery.status === 'queued');
        let exactDetail = JSON.stringify({
          dispatchId: result.dispatchId,
          deliveries: result.deliveries,
        });
        if (!anySucceeded) {
          reportCronFailure(serverLink, jobId, executionId, `Cron structured send failed: ${exactDetail}`);
          return;
        }
        let exactStatus: 'dispatched' | 'partial' = result.status ?? 'dispatched';
        if (executionId) {
          const committed = commitCronSendDeliveries({
            jobId,
            executionId,
            dispatchId: result.dispatchId,
            deliveries: result.deliveries.map((d) => ({
              target: d.target,
              ...(d.messageId ? { messageId: d.messageId } : {}),
              status: d.status ?? 'delivered',
              ...(d.error ? { error: d.error } : {}),
            })),
          });
          exactDetail = committed.detail;
          if (committed.allSuperseded) {
            reportCronSuperseded(serverLink, jobId, executionId);
            return;
          }
          if (committed.hasIssues) exactStatus = 'partial';
        }
        sendCommandResult(serverLink, {
          type: CRON_MSG.COMMAND_RESULT,
          jobId,
          executionId,
          status: exactStatus,
          ...(anyQueued ? { ledgerState: 'delivered' as const } : {}),
          detail: exactDetail,
        });
      } catch (err) {
        const limited = asCronTargetLimited(err);
        if (limited) {
          reportCronFailure(serverLink, jobId, executionId, JSON.stringify({
            reason: limited.reason,
            targets: limited.limited?.targets ?? [],
            alternatives: limited.limited?.alternatives ?? [],
            retryAt: limited.limited?.targets[0]?.retryAt,
          }));
          return;
        }
        logger.error({ jobId, executionId, err }, 'Cron: exact scoped send dispatch failed');
        sendCommandResult(serverLink, {
          type: CRON_MSG.COMMAND_RESULT,
          jobId,
          executionId,
          status: 'error',
          detail: `Cron structured send failed: ${formatErr(err)}`,
        });
      }
      return;
    }

    const queueUntilIdle = action.onlyWhenIdle !== false;
    logger.info({ jobId, jobName, sessionName: name, target: action.target, queueUntilIdle }, 'Cron: dispatching structured send action');
    markCronSendPending(jobId, executionId);
    try {
      const dispatchCronSend = await loadCronSendDispatcher();
      const result = await dispatchCronSend({
        fromSessionName: name,
        target: action.target,
        message: action.message,
        ...(action.reply !== undefined ? { reply: action.reply } : {}),
        ...(action.broadcast !== undefined ? { broadcast: action.broadcast } : {}),
        ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
        ...(queueUntilIdle ? { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE } : {}),
        cronCommandId: buildCronCommandId(jobId, executionId),
        cronOrder: occurrenceOrder,
        ...(sharedActor ? { sharedActor } : {}),
        ...(sharedActor && sharedMachineAuthority ? { sharedMachineAuthority } : {}),
        ...(ownerMachineAuthority ? { ownerMachineAuthority } : {}),
      });
      const anySucceeded = result.deliveries.some((delivery) => delivery.status !== 'failed');
      const anyQueued = result.deliveries.some((delivery) => delivery.status === 'queued');
      logger.info({
        jobId,
        executionId,
        dispatchId: result.dispatchId,
        messageIds: result.deliveries.map((delivery) => delivery.messageId),
      }, 'Cron: structured send dispatched');
      let sendDetail = JSON.stringify({
        dispatchId: result.dispatchId,
        deliveries: result.deliveries,
      });
      if (!anySucceeded) {
        reportCronFailure(serverLink, jobId, executionId, `Cron structured send failed: ${sendDetail}`);
        return;
      }
      let sendStatus: 'dispatched' | 'partial' = result.status ?? 'dispatched';
      if (executionId) {
        const committed = commitCronSendDeliveries({
          jobId,
          executionId,
          dispatchId: result.dispatchId,
          deliveries: result.deliveries.map((d) => ({
            target: d.target,
            ...(d.messageId ? { messageId: d.messageId } : {}),
            status: d.status ?? 'delivered',
            ...(d.error ? { error: d.error } : {}),
          })),
        });
        sendDetail = committed.detail;
        if (committed.allSuperseded) {
          reportCronSuperseded(serverLink, jobId, executionId);
          return;
        }
        if (committed.hasIssues) sendStatus = 'partial';
      }
      sendCommandResult(serverLink, {
        type: CRON_MSG.COMMAND_RESULT,
        jobId,
        executionId,
        status: sendStatus,
        ...(anyQueued ? { ledgerState: 'delivered' as const } : {}),
        detail: sendDetail,
      });
    } catch (err) {
      // A provider-limit refusal is NOT an opaque failure and must not be
      // flattened by `formatErr`. The scheduler's only useful question is
      // "when may this run again", and the answer is `retryAt` -- a sentence
      // saying the same thing forces the control plane to guess, and a guess
      // here means either hammering a refused account or parking the job
      // indefinitely. `alternatives` likewise only survives as structure.
      const limited = asCronTargetLimited(err);
      if (limited) {
        logger.warn({
          jobId,
          executionId,
          reason: limited.reason,
          retryAt: limited.limited?.targets[0]?.retryAt,
        }, 'Cron: structured send refused by delegation admission');
        reportCronFailure(serverLink, jobId, executionId, JSON.stringify({
          reason: limited.reason,
          targets: limited.limited?.targets ?? [],
          alternatives: limited.limited?.alternatives ?? [],
          // Absolute epoch-ms, so the scheduler can reschedule on it directly
          // rather than parsing a rendered timestamp back out of prose.
          retryAt: limited.limited?.targets[0]?.retryAt,
        }));
        return;
      }
      logger.error({ jobId, executionId, err }, 'Cron: structured send dispatch failed');
      sendCommandResult(serverLink, {
        type: CRON_MSG.COMMAND_RESULT,
        jobId,
        executionId,
        status: 'error',
        detail: `Cron structured send failed: ${formatErr(err)}`,
      });
    }
    return;
  }

  if (action.type === 'p2p') {
    const { topic, mode, rounds } = action;

    // Resolve participants: support both legacy string[] and new discriminated entries
    const resolveParticipant = (p: CronParticipant | string): string => {
      if (typeof p === 'string') return sessionName(projectName, p as 'brain' | `w${number}`);
      return p.type === 'session' ? p.value : sessionName(projectName, p.value as 'brain' | `w${number}`);
    };

    const allParticipants: (CronParticipant | string)[] = [
      ...(action.participantEntries ?? []),
      ...(action.participants ?? []),
    ];

    const seen = new Set<string>();
    const targets: P2pTarget[] = allParticipants
      .map(p => ({ session: resolveParticipant(p), mode }))
      .filter(t => {
        if (seen.has(t.session)) return false;
        seen.add(t.session);
        return !!getSession(t.session);
      });

    if (targets.length === 0) {
      logger.warn({ jobId, jobName }, 'Cron: no valid P2P participants, skipping');
      reportCronFailure(serverLink, jobId, executionId, 'Cron P2P job has no valid participants');
      return;
    }

    logger.info({ jobId, jobName, initiator: name, targets: targets.length, mode }, 'Cron: starting P2P discussion');

    // Audit:R3 hardening / task 10.2 — when the cron action carries
    // `workflowLaunchEnvelope`, route the launch through the SAME envelope
    // path as manual launches so cron inherits capability gating, policy
    // authority enforcement, and `static_policy_mismatch_recompiled` emission.
    // Legacy cron rows without an envelope continue to use the direct path.
    const initiatorRecord = getSession(name);
    const projectDir = initiatorRecord?.projectDir ?? process.cwd();
    const cronActionRecord = action as unknown as {
      workflowLaunchEnvelope?: Record<string, unknown>;
      daemonBusyRetry?: { attempts: number; delayMs: number };
    };
    const envelopeForLaunch = cronActionRecord.workflowLaunchEnvelope;

    // Audit:R3 hardening / task 10.3 — bounded daemon_busy retry. cron
    // dispatcher MUST NOT loop indefinitely: after `attempts` failures,
    // mark the job failed with a stable diagnostic. Default 3 attempts /
    // 5 s delay; overridable per cron job via `daemonBusyRetry`.
    const retry = cronActionRecord.daemonBusyRetry ?? {
      attempts: CRON_DAEMON_BUSY_DEFAULT_ATTEMPTS,
      delayMs: CRON_DAEMON_BUSY_DEFAULT_DELAY_MS,
    };

    let lastDaemonBusyAttempt = 0;
    while (lastDaemonBusyAttempt < retry.attempts) {
      lastDaemonBusyAttempt += 1;
      try {
        if (envelopeForLaunch) {
          logger.warn({ jobId, executionId }, 'Cron: legacy workflowLaunchEnvelope rejected (advanced workflow removed)');
          reportCronFailure(
            serverLink,
            jobId,
            executionId,
            'Cron P2P advanced workflow launch is no longer supported (legacy workflowLaunchEnvelope removed)',
          );
          return;
        }
        // Standard P2P discussion cron launch.
        const run = await startP2pRun({
          initiatorSession: name,
          targets,
          userText: topic,
          fileContents: [],
          serverLink,
          rounds: rounds ?? 1,
          launchOrigin: {
            kind: 'cron',
            commandId: `cron-${jobId}-${executionId ?? 'now'}-${lastDaemonBusyAttempt}`,
            cronJobId: jobId,
            ...(executionId ? { cronExecutionId: executionId } : {}),
          },
        });
        if (executionId) {
          getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId, `p2p:${run.discussionId}`);
        }
        // Link cron execution to P2P discussion so frontend can navigate
        try {
          serverLink.send({
            type: 'cron.p2p_linked',
            jobId,
            ...(executionId ? { executionId } : {}),
            discussionId: run.discussionId,
            runId: run.id,
          });
        } catch { /* not critical */ }
        return;
      } catch (err) {
        // startP2pRun may throw for non-busy reasons; treat as terminal.
        logger.error({ jobId, err }, 'Cron: P2P launch threw');
        reportCronFailure(serverLink, jobId, executionId, `Cron P2P launch failed: ${formatErr(err)}`);
        return;
      }
    }
    return;
  }

  logger.warn({ jobId, actionType: (action as Record<string, unknown>).type }, 'Cron: unknown action type');
  reportCronFailure(
    serverLink,
    jobId,
    executionId,
    `Cron action type is unknown: ${String((action as Record<string, unknown>).type ?? 'unknown')}`,
  );
}

interface CronCommandResultCollectorOptions {
  retry?: (attempt: number) => Promise<void>;
  retryDelayMs?: number;
  maxAttempts?: number;
  maxWaitMs?: number;
  runtime?: {
    pendingEntries?: readonly { clientMessageId: string }[];
    activeDispatchEntries?: readonly { clientMessageId: string }[];
    providerSessionId?: string | null;
  };
}

/** Collect assistant output after a cron command until session goes idle, then send result to server. */
function collectCommandResult(
  sessionId: string,
  jobId: string,
  executionId: string | undefined,
  serverLink: ServerLink,
  options: CronCommandResultCollectorOptions = {},
): {
  cancel(): void;
  waitForQueueDelivery(clientMessageId: string): void;
  waitForProcessQueueDelivery(): void;
  markProcessQueueDelivered(): void;
} {
  const MAX_DETAIL_LEN = 4000;
  // `assistant.text` is an in-place timeline projection: transport providers
  // emit cumulative streaming snapshots and then a terminal update. Appending
  // every snapshot produces `H\nHe\nHel\nHello` in cron history (and can fill
  // MAX_DETAIL_LEN before the real answer arrives). Keep only the newest
  // projection for this occurrence, preferring the terminal text when present.
  let latestAssistantText = '';
  let terminalAssistantText = '';
  let attempt = 1;
  let attemptStartTs = Date.now();
  let toolObserved = false;
  let successfulAssistantObserved = false;
  let providerErrorObserved = false;
  let recoverableProviderErrorObserved = false;
  let retryScheduled = false;
  let finished = false;
  let waitingForQueueDeliveryId: string | null = null;
  let waitingForProcessQueue = false;
  let processQueueDelivered = false;
  const seenQueueDeliveryIds = new Set<string>();
  const seenQueueFailures = new Map<string, string>();
  let seenQueueResetReason: string | null = null;
  let seenQueueStopped = false;
  let attemptTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let unsub = () => {};

  const maxAttempts = Math.max(1, options.maxAttempts ?? 1);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 0);
  const maxWaitMs = Math.max(1_000, options.maxWaitMs ?? CRON_COMMAND_ATTEMPT_TIMEOUT_MS);
  const collectorKey = cronCollectorKey(jobId, executionId);
  if (collectorKey) activeCronCollectors.add(collectorKey);

  const resetAttempt = () => {
    latestAssistantText = '';
    terminalAssistantText = '';
    attemptStartTs = Date.now();
    toolObserved = false;
    successfulAssistantObserved = false;
    providerErrorObserved = false;
    recoverableProviderErrorObserved = false;
    retryScheduled = false;
  };

  const cleanup = () => {
    if (collectorKey) activeCronCollectors.delete(collectorKey);
    if (attemptTimer) clearTimeout(attemptTimer);
    if (retryTimer) clearTimeout(retryTimer);
    attemptTimer = null;
    retryTimer = null;
    if (typeof unsub === 'function') unsub();
  };

  const finish = (status?: 'error', fallbackDetail?: string) => {
    if (finished) return;
    finished = true;
    const detail = (terminalAssistantText.trim() || latestAssistantText.trim() || fallbackDetail || `Cron command returned no response from ${sessionId}`)
      .slice(0, MAX_DETAIL_LEN);
    logger.info({ jobId, executionId, sessionId, detailLength: detail.length, status }, 'Cron: command result captured');
    if (executionId) {
      if (status === 'error') {
        getTransportQueueStore().markCronDispatchFailed?.(jobId, executionId, detail);
      } else {
        getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId, detail);
      }
    }
    sendCommandResult(serverLink, {
      type: CRON_MSG.COMMAND_RESULT,
      jobId,
      executionId,
      ...(status ? { status } : {}),
      detail,
    });
    cleanup();
  };

  const canRetrySafely = () => (
    !waitingForQueueDeliveryId
    && !waitingForProcessQueue
    && !!options.retry
    && attempt < maxAttempts
    && !toolObserved
    && !successfulAssistantObserved
    && (!providerErrorObserved || recoverableProviderErrorObserved)
  );

  const scheduleRetry = (reason: 'recoverable_provider_error' | 'timeout') => {
    if (finished || retryScheduled || !canRetrySafely() || !options.retry) return;
    retryScheduled = true;
    if (attemptTimer) {
      clearTimeout(attemptTimer);
      attemptTimer = null;
    }
    const nextAttempt = attempt + 1;
    logger.warn(
      { jobId, executionId, sessionId, attempt, nextAttempt, maxAttempts, retryDelayMs, reason },
      'Cron: retrying a side-effect-free transient transport failure',
    );
    retryTimer = setTimeout(() => {
      retryTimer = null;
      attempt = nextAttempt;
      resetAttempt();
      armAttemptTimeout();
      void options.retry!(attempt).catch((error) => {
        terminalAssistantText = `Cron transport retry failed for ${sessionId}: ${formatErr(error)}`;
        latestAssistantText = terminalAssistantText;
        providerErrorObserved = true;
        finish('error');
      });
    }, retryDelayMs);
    retryTimer.unref?.();
  };

  const armAttemptTimeout = () => {
    if (attemptTimer) clearTimeout(attemptTimer);
    attemptTimer = setTimeout(() => {
      logger.warn({ jobId, executionId, sessionId, attempt }, 'Cron: command result timed out');
      if (canRetrySafely()) {
        scheduleRetry('timeout');
        return;
      }
      finish('error', `Cron command timed out waiting for response from ${sessionId}`);
    }, maxWaitMs);
    attemptTimer.unref?.();
  };

  const formatQueueFailedDetail = (reason: unknown): string => {
    const trimmed = typeof reason === 'string' && reason.trim() ? ` (${reason.trim()})` : '';
    return `Cron queued command failed${trimmed} before delivery to ${sessionId}`;
  };

  const handler = (e: TimelineEvent) => {
    if (finished || retryScheduled || e.sessionId !== sessionId) return;
    if (waitingForProcessQueue) return;
    if (e.type === 'transport.queue.delivery' && typeof e.payload.clientMessageId === 'string') {
      seenQueueDeliveryIds.add(e.payload.clientMessageId);
      if (waitingForQueueDeliveryId && e.payload.clientMessageId === waitingForQueueDeliveryId) {
        if (executionId) {
          getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId);
        }
        waitingForQueueDeliveryId = null;
        resetAttempt();
        if (typeof e.ts === 'number') attemptStartTs = e.ts;
        armAttemptTimeout();
      }
      return;
    }
    if (e.type === 'transport.queue.failure' && typeof e.payload.clientMessageId === 'string') {
      const dropReason = typeof e.payload.dropReason === 'string' ? e.payload.dropReason : '';
      if (dropReason === 'superseded') {
        if (waitingForQueueDeliveryId === e.payload.clientMessageId) {
          finished = true;
          reportCronSuperseded(serverLink, jobId, executionId);
          cleanup();
        }
        return;
      }
      const detail = formatQueueFailedDetail(e.payload.failureReason ?? e.payload.dropReason ?? 'dispatch_failed');
      seenQueueFailures.set(e.payload.clientMessageId, detail);
      if (waitingForQueueDeliveryId === e.payload.clientMessageId) {
        finish('error', detail);
      }
      return;
    }
    if (e.type === 'transport.queue.reset') {
      const reason = String(e.payload.resetReason ?? 'reset');
      seenQueueResetReason = reason;
      if (waitingForQueueDeliveryId) {
        finish('error', `Cron queued command reset (${reason}) before delivery to ${sessionId}`);
      }
      return;
    }
    if (e.type === 'session.state' && e.payload.state === 'stopped') {
      seenQueueStopped = true;
      if (waitingForQueueDeliveryId) {
        finish('error', `Cron queued command stopped before delivery to ${sessionId}`);
      }
      return;
    }
    if (e.type === 'session.state' && typeof e.payload.state === 'string' && e.payload.state !== 'stopped') {
      seenQueueStopped = false;
    }
    if (waitingForQueueDeliveryId) {
      const waitId = waitingForQueueDeliveryId;
      const matchedPayloadFailed = Array.isArray(e.payload.failedMessageEntries)
        ? e.payload.failedMessageEntries.find(
          (entry: unknown): entry is { clientMessageId?: unknown; failureReason?: unknown } => Boolean(
            entry && typeof entry === 'object' && (entry as { clientMessageId?: unknown }).clientMessageId === waitId,
          ),
        )
        : undefined;
      if (matchedPayloadFailed) {
        finish('error', formatQueueFailedDetail(matchedPayloadFailed.failureReason));
        return;
      }
      if ((e.type === 'session.state' || e.type === 'transport.queue.snapshot')
        && Array.isArray(e.payload.pendingMessageEntries)
        && (typeof e.payload.dropReason === 'string' || typeof e.payload.resetReason === 'string')) {
        const stillPending = e.payload.pendingMessageEntries.some(
          (entry: unknown) => entry && typeof entry === 'object'
            && (entry as { clientMessageId?: unknown }).clientMessageId === waitId,
        );
        if (!stillPending) {
          const reason = String(e.payload.dropReason ?? e.payload.resetReason);
          if (reason === 'superseded') {
            finished = true;
            reportCronSuperseded(serverLink, jobId, executionId);
            cleanup();
            return;
          }
          finish('error', `Cron queued command cancelled (${reason}) before delivery to ${sessionId}`);
          return;
        }
      }
      if (e.type === 'session.state') {
        const state = typeof e.payload.state === 'string' ? e.payload.state : '';
        const storeSnapshot = getTransportQueueStore().readSnapshotSafely(sessionId, 'cron_queue_wait_probe');
        const matchedStoreFailed = storeSnapshot.failedMessageEntries.find((entry) => entry.clientMessageId === waitId);
        if (matchedStoreFailed) {
          if (matchedStoreFailed.dropReason === 'superseded') {
            finished = true;
            reportCronSuperseded(serverLink, jobId, executionId);
            cleanup();
            return;
          }
          finish('error', formatQueueFailedDetail(matchedStoreFailed.failureReason));
          return;
        }
        if (state === 'idle' || state === 'error') {
          const hasTombstone = getTransportQueueStore().hasDeliveryTombstone(sessionId, waitId);
          const inStore = storeSnapshot.pendingMessageEntries.some((entry) => entry.clientMessageId === waitId);
          const inRuntime = Array.isArray(options.runtime?.pendingEntries)
            && options.runtime.pendingEntries.some((entry) => entry.clientMessageId === waitId);
          const inActiveDispatch = Array.isArray(options.runtime?.activeDispatchEntries)
            && options.runtime.activeDispatchEntries.some((entry) => entry.clientMessageId === waitId);
          const inResend = getResendEntries(sessionId).some((entry) => entry.clientMessageId === waitId);
          if (!hasTombstone && !inStore && !inRuntime && !inActiveDispatch && !inResend) {
            finish('error', `Cron queued command ${state === 'error' ? 'failed' : 'dropped'} before delivery to ${sessionId}`);
            return;
          }
        }
      }
      return;
    }
    if (typeof e.ts === 'number' && e.ts < attemptStartTs) return;
    if (e.type === 'tool.call' || e.type === 'tool.result') toolObserved = true;

    if (e.type === 'assistant.text' && typeof e.payload.text === 'string') {
      latestAssistantText = e.payload.text;
      if (e.payload.streaming !== true) terminalAssistantText = e.payload.text;
      if (typeof e.payload.providerErrorCode === 'string') {
        providerErrorObserved = true;
        recoverableProviderErrorObserved = e.payload.providerErrorRecoverable === true;
      } else {
        successfulAssistantObserved = true;
      }
    }

    if (e.type === 'session.state' && e.payload.state === 'idle' && latestAssistantText.trim()) {
      if (recoverableProviderErrorObserved && canRetrySafely()) {
        scheduleRetry('recoverable_provider_error');
        return;
      }
      finish(providerErrorObserved ? 'error' : undefined);
    }
  };

  const maybeUnsub = timelineEmitter.on(handler);
  unsub = typeof maybeUnsub === 'function' ? maybeUnsub : () => {};
  armAttemptTimeout();
  return {
    cancel() {
      if (finished) return;
      finished = true;
      cleanup();
    },
    waitForQueueDelivery(clientMessageId: string) {
      if (finished || seenQueueDeliveryIds.has(clientMessageId)) return;
      const recordedFailure = seenQueueFailures.get(clientMessageId);
      if (recordedFailure) {
        finish('error', recordedFailure);
        return;
      }
      if (seenQueueResetReason) {
        finish('error', `Cron queued command reset (${seenQueueResetReason}) before delivery to ${sessionId}`);
        return;
      }
      if (seenQueueStopped) {
        finish('error', `Cron queued command stopped before delivery to ${sessionId}`);
        return;
      }
      const storeSnapshot = getTransportQueueStore().readSnapshotSafely(sessionId, 'cron_queue_wait_enter');
      const matchedStoreFailed = storeSnapshot.failedMessageEntries.find((entry) => entry.clientMessageId === clientMessageId);
      if (matchedStoreFailed) {
        if (matchedStoreFailed.dropReason === 'superseded') {
          finished = true;
          reportCronSuperseded(serverLink, jobId, executionId);
          cleanup();
          return;
        }
        finish('error', formatQueueFailedDetail(matchedStoreFailed.failureReason));
        return;
      }
      waitingForQueueDeliveryId = clientMessageId;
      retryScheduled = false;
      if (attemptTimer) {
        clearTimeout(attemptTimer);
        attemptTimer = null;
      }
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    },
    waitForProcessQueueDelivery() {
      if (finished || processQueueDelivered) return;
      waitingForProcessQueue = true;
      retryScheduled = false;
      if (attemptTimer) {
        clearTimeout(attemptTimer);
        attemptTimer = null;
      }
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    },
    markProcessQueueDelivered() {
      processQueueDelivered = true;
      if (finished) return;
      if (executionId) {
        getTransportQueueStore().markCronDispatchDelivered?.(jobId, executionId);
      }
      if (waitingForProcessQueue) {
        waitingForProcessQueue = false;
        resetAttempt();
        attemptStartTs = Date.now();
        armAttemptTimeout();
      }
    },
  };
}

function sendCommandResult(serverLink: ServerLink, msg: CronCommandResultMessage, attempt = 1): void {
  try {
    const link = serverLink as ServerLink & {
      trySend?: (payload: unknown) => boolean;
      isConnected?: () => boolean;
    };
    let sent: boolean;
    if (typeof link.trySend === 'function') {
      sent = link.trySend(msg);
    } else if (typeof link.isConnected === 'function' && !link.isConnected()) {
      sent = false;
    } else {
      serverLink.send(msg);
      sent = true;
    }
    if (!sent) {
      throw new Error('ServerLink is disconnected');
    }
    logger.info({ jobId: msg.jobId, executionId: msg.executionId, attempt, status: msg.status }, 'Cron: command result sent');
  } catch (err) {
    const maxAttempts = 12;
    logger.warn({ jobId: msg.jobId, executionId: msg.executionId, attempt, err }, 'Cron: command result send failed');
    if (attempt >= maxAttempts) return;
    const delayMs = Math.min(30_000, 1000 * attempt);
    const timer = setTimeout(() => sendCommandResult(serverLink, msg, attempt + 1), delayMs);
    timer.unref?.();
  }
}

/**
 * Recognise a typed delegation refusal without importing the send tool.
 *
 * Structural rather than `instanceof`: the send tool is loaded through a
 * dynamic import here, so a class identity check would silently fail across
 * module instances and quietly downgrade every refusal to an opaque error --
 * the exact flattening this exists to prevent.
 */
function asCronTargetLimited(err: unknown): {
  reason: string;
  limited?: {
    targets: Array<{ target: string; retryAt?: number; reason?: string }>;
    alternatives: Array<{ target: string }>;
  };
} | null {
  if (!err || typeof err !== 'object') return null;
  const candidate = err as { name?: unknown; reason?: unknown; limited?: unknown };
  if (typeof candidate.reason !== 'string') return null;
  if (candidate.reason !== MCP_ERROR_REASONS.TARGET_LIMITED
    && candidate.reason !== MCP_ERROR_REASONS.TARGET_UNAVAILABLE) return null;
  return {
    reason: candidate.reason,
    ...(candidate.limited ? { limited: candidate.limited as {
      targets: Array<{ target: string; retryAt?: number; reason?: string }>;
      alternatives: Array<{ target: string }>;
    } } : {}),
  };
}

function formatErr(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}
