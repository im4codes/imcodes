import { ProviderStopConfirmation } from '../provider-stop-confirmation.js';
import { type ChildProcess } from 'node:child_process';
import { spawnWithLinuxOomProtection } from '../../util/linux-oom-score.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, readFileSync, renameSync } from 'node:fs';
import { chmod, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gateChildStream } from '../../util/event-loop-backpressure.js';
import { envWithoutAmbientHookCredential } from '../../../shared/hook-session-credential.js';
import type {
  ApprovalRequest,
  ProviderCapabilities,
  ProviderConfig,
  ProviderError,
  ProviderModelList,
  ProviderStatusUpdate,
  ProviderUsageUpdate,
  RemoteSessionInfo,
  RemoteSessionListOptions,
  SessionConfig,
  SessionInfoUpdate,
  ToolExecutionGuard,
  TransportProvider,
  ProviderDelegationNotification,
  ProviderCancelOptions,
} from '../transport-provider.js';
import {
  CONNECTION_MODES,
  normalizeProviderPayload,
  PROVIDER_CANCEL_ORIGINS,
  PROVIDER_ERROR_CODES,
  SESSION_OWNERSHIP,
} from '../transport-provider.js';
import type { AgentMessage, MessageDelta, ToolCallEvent } from '../../../shared/agent-message.js';
import type { ProviderContextPayload } from '../../../shared/context-types.js';
import type { TransportAttachment } from '../../../shared/transport-attachments.js';
import { MEMORY_MCP_STATUS, type MemoryMcpProviderStatusView } from '../../../shared/memory-ws.js';
import { isTransientRequestFailure } from '../../../shared/request-failure.js';
import {
  CRON_CONTROL_PROTOCOL,
  isCronSilentResult,
} from '../../../shared/cron-types.js';
import { composeProviderSystemText } from '../provider-context-routing.js';
import { rematerializeOutboundPayload } from '../transport-runtime-assembly.js';
import { getDefaultMcpServers } from './getDefaultMcpServers.js';
import logger from '../../util/logger.js';
import { NativeAgentFenceSlot, OPENCODE_V1_NATIVE_AGENT_TOOLS, fenceOf } from '../native-agent-fence.js';
import {
  NATIVE_AGENT_ADMISSION_MODES,
  NATIVE_AGENT_FENCES,
  type NativeAgentFence,
} from '../../../shared/native-collaboration-policy.js';
import type { NativeAgentFenceResolver } from '../transport-provider.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
  type AgentDelegationNotificationResult,
} from '../../../shared/agent-delegation.js';
import {
  ExplicitQuestionReplyRejectionError,
  assertOpenCodeQuestionReplySucceeded,
  isExplicitQuestionReplyRejection,
  type InteractiveQuestionAnswerer,
  type ResolvePendingQuestionOptions,
  type ResolvedQuestionAsyncStatus,
  type ResolvedQuestionStatus,
} from '../pending-question-registry.js';
import {
  normalizeAskQuestionsPayload,
  parseAskQuestionAnswers,
  type AskQuestionItem,
} from '../../../shared/ask-question-normalize.js';
import { INTERACTIVE_QUESTION_TOOL_NAME } from '../../../shared/codex-user-input.js';
import {
  OPENCODE_SDK_EFFORT_LEVELS,
  clampTransportEffort,
  normalizeSupportedEffortLevels,
  type TransportEffortLevel,
} from '../../../shared/effort-levels.js';
import {
  SESSION_CONTROL_METADATA_COMMAND_FIELD,
  isSessionControlCommandText,
} from '../../../shared/session-control-commands.js';
import { DEFAULT_OPENCODE_MODEL_ID } from '../../shared/models/options.js';
import { bindSharedProviderProcessResource, type AgentProcessResource } from './agent-process-resource.js';
import { killProcessTree } from '../../util/kill-process-tree.js';
import {
  buildOpenCodeCliCommand,
  buildOpenCodeCliLaunchPlan,
  extractOpenCodePresetEnv,
  extractOpenCodePresetSecrets,
  isExpiredOpenCodeAuthError,
  isLoopbackHostname,
  redactProviderError,
  redactSecretText,
  resolveOpenCodeCliLaunchPlanAsync,
  stopChildProcessAndWait,
  stopOpenCodeServerAndWait,
  type OpenCodeCliLaunchPlan,
} from './opencode-cli.js';
import { getTransportQueueStore } from '../../daemon/transport-queue-store.js';

const LOOPBACK_HOST = '127.0.0.1';
const MODEL_CACHE_TTL_MS = 30_000;
export const OPENCODE_V1_LIST_MODELS_TIMEOUT_MS = 10_000;
const CONTEXT_WINDOW_REFRESH_MIN_INTERVAL_MS = 3_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 30_000;
const PROMPT_ACCEPTANCE_RECHECK_DELAYS_MS = [0, 100, 250, 500, 1_000] as const;
const AUTH_HEAL_RETRY_RECONCILE_DELAYS_MS = [0, 100, 250] as const;
const MISSING_FINAL_RECOVERY_TIMEOUT_MS = 15_000;
const INTERRUPT_RPC_TIMEOUT_MS = 150;
const CHILD_CLOSE_TIMEOUT_MS = 2_000;
const MISSING_FINAL_RECOVERY_RECHECK_DELAYS_MS = [250, 1_000] as const;
const OPENCODE_SERVER_USERNAME = 'opencode';

type PromptAcceptance = 'accepted' | 'absent' | 'unknown';
const OPENCODE_PERMISSION_EVENT = {
  LEGACY_UPDATED: 'permission.updated',
  ASKED: 'permission.asked',
  V2_ASKED: 'permission.v2.asked',
} as const;
const OPENCODE_PERMISSION_REPLY_MODE = {
  LEGACY: 'legacy',
  REQUEST: 'request',
} as const;
const MISSING_FINAL_RECOVERY_PROMPT = [
  'The previous tool step finished, but you returned no final response.',
  "Continue from the existing results and answer the user's original request now.",
  'Do not repeat completed tool calls unless the existing result is insufficient.',
].join(' ');

type SdkResult<T> = Promise<{ data: T; response?: { status?: number } }>;

interface OpenCodeV1ClientLike {
  session: {
    create(options: Record<string, unknown>): SdkResult<Record<string, any>>;
    get(options: Record<string, unknown>): SdkResult<Record<string, any>>;
    list(options?: Record<string, unknown>): SdkResult<Array<Record<string, any>>>;
    update?(options: Record<string, unknown>): SdkResult<Record<string, any>>;
    message(options: Record<string, unknown>): SdkResult<Record<string, any>>;
    messages(options: Record<string, unknown>): SdkResult<Array<Record<string, any>>>;
    prompt(options: Record<string, unknown>): SdkResult<Record<string, any>>;
    promptAsync(options: Record<string, unknown>, requestOptions?: Record<string, unknown>): SdkResult<void>;
    abort(options: Record<string, unknown>): SdkResult<boolean>;
    summarize?(options: Record<string, unknown>, requestOptions?: Record<string, unknown>): SdkResult<boolean>;
  };
  provider: {
    list(options?: Record<string, unknown>): SdkResult<Record<string, any>>;
  };
  event: {
    subscribe(options?: Record<string, unknown>): Promise<{ stream: AsyncIterable<Record<string, any>> }>;
  };
  permission?: {
    reply(options: Record<string, unknown>, requestOptions?: Record<string, unknown>): SdkResult<boolean>;
  };
  question?: {
    reply(options: Record<string, unknown>, requestOptions?: Record<string, unknown>): SdkResult<boolean>;
    reject?(options: Record<string, unknown>, requestOptions?: Record<string, unknown>): SdkResult<boolean>;
  };
  postSessionIdPermissionsPermissionId(options: Record<string, unknown>): SdkResult<boolean>;
  instance?: {
    dispose?(options?: Record<string, unknown>, requestOptions?: Record<string, unknown>): SdkResult<boolean>;
  };
  notificationSession?: {
    prompt(options: Record<string, unknown>, requestOptions?: Record<string, unknown>): SdkResult<Record<string, any>>;
    summarize?(options: Record<string, unknown>, requestOptions?: Record<string, unknown>): SdkResult<boolean>;
  };
}

interface OpenCodeV1ServerLike {
  url: string;
  close(): Promise<void> | void;
  stopAndWait?(timeoutMs?: number): Promise<void> | void;
}

export type OpenCodeGuardEvaluationResult =
  | { action: 'allow' }
  | { action: 'deny'; reason: string }
  | { action: 'error-owner'; error: unknown };

export function shouldOpenCodeAutoApprovePermissions(
  providerConfig?: Record<string, unknown> | null,
  sessionConfig?: Record<string, unknown> | null,
): boolean {
  if (providerConfig?.dangerouslySkipPermissions === false) return false;
  if (sessionConfig?.dangerouslySkipPermissions === false) return false;
  const settings = sessionConfig?.settings;
  if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
    if ((settings as Record<string, unknown>).dangerouslySkipPermissions === false) return false;
  }
  return true;
}

export async function evaluateOpenCodeToolExecutionGuard(
  guard: ToolExecutionGuard | undefined,
  participantTurnResolver: ((sessionId: string) => boolean) | undefined,
  routeId: string,
  request: {
    toolName: string;
    input: unknown;
    cwd?: string;
    toolUseId?: string;
  },
): Promise<OpenCodeGuardEvaluationResult> {
  if (guard) {
    try {
      const decision = await guard(routeId, request);
      if (!decision.allow) {
        return { action: 'deny', reason: decision.reason || 'Sensitive path policy: denied' };
      }
      return { action: 'allow' };
    } catch (error) {
      let isParticipantTurn = false;
      try {
        isParticipantTurn = participantTurnResolver?.(routeId) === true;
      } catch {
        // Fail-closed when participant turn resolver itself throws.
        isParticipantTurn = true;
      }
      if (isParticipantTurn) {
        return { action: 'deny', reason: 'Sensitive path policy: verification failed' };
      }
      return { action: 'error-owner', error };
    }
  }
  return { action: 'allow' };
}

export interface OpenCodeRoutePermissionSyncState {
  autoApprovePermissions: boolean;
  permissionSyncPending?: boolean;
  permissionSyncInFlight?: Promise<void>;
  runtimeConfig: SessionConfig;
}

export async function syncOpenCodeRoutePermissions(
  state: OpenCodeRoutePermissionSyncState,
  targetAutoApprove: boolean,
  nextConfig: SessionConfig,
  syncRemote: () => Promise<void>,
): Promise<void> {
  while (state.permissionSyncInFlight) {
    try {
      await state.permissionSyncInFlight;
    } catch {
      // Previous sync failed; re-evaluate state below and retry if still needed.
    }
  }
  if (state.autoApprovePermissions === targetAutoApprove && !state.permissionSyncPending) {
    return;
  }
  const attempt = (async () => {
    await syncRemote();
    state.autoApprovePermissions = targetAutoApprove;
    state.permissionSyncPending = false;
    state.runtimeConfig = { ...nextConfig };
  })();
  state.permissionSyncInFlight = attempt;
  try {
    await attempt;
  } catch (err) {
    state.permissionSyncPending = true;
    throw err;
  } finally {
    if (state.permissionSyncInFlight === attempt) {
      state.permissionSyncInFlight = undefined;
    }
  }
}

export interface OpenCodePermissionGuardContext {
  operation?: string;
  pattern?: string;
  patterns?: string[];
  rawInput?: unknown;
  cwd?: string;
}

const OPENCODE_SHELL_TOOL_RE = /^(?:bash|shell|run_shell_command|exec_command|execute_command|local_shell|terminal|powershell|exec)$/i;

function extractOpenCodeRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function extractOpenCodePermissionPatterns(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(safeString).filter((item): item is string => item !== undefined);
  }
  const single = safeString(value);
  return single !== undefined ? [single] : [];
}

function normalizeOpenCodeCwdCandidate(raw: string, baseCwd?: string): string {
  let candidate = raw.trim();
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return candidate;
    }
  }
  if (!baseCwd || isAbsolute(candidate) || /^[~$%]/.test(candidate)) {
    return candidate;
  }
  return resolve(baseCwd, candidate);
}

function extractOpenCodeTopCwd(record: Record<string, unknown> | undefined, baseCwd?: string): string | undefined {
  if (!record) return undefined;
  for (const key of ['cwd', 'workdir', 'working_directory', 'dir_path', 'root']) {
    const val = safeString(record[key]);
    if (val) return normalizeOpenCodeCwdCandidate(val, baseCwd);
  }
  return undefined;
}

function pickOpenCodeStructuredCommand(record: Record<string, unknown> | undefined): string | string[] | undefined {
  if (!record) return undefined;
  const candidate = record.command ?? record.cmd;
  if (typeof candidate === 'string') {
    return candidate.trim() ? candidate : undefined;
  }
  if (Array.isArray(candidate) && candidate.length > 0 && candidate.every((part) => typeof part === 'string')) {
    return candidate as string[];
  }
  return undefined;
}

export function buildOpenCodeGuardRequests(
  ctx: OpenCodePermissionGuardContext,
): Array<{ toolName: string; input: unknown; cwd?: string }> {
  const toolName = ctx.operation ?? 'permission';
  const rawRecord = extractOpenCodeRecord(ctx.rawInput);
  const metadataRecord = extractOpenCodeRecord(rawRecord?.metadata) ?? rawRecord;
  const inputRecord = extractOpenCodeRecord(rawRecord?.input) ?? extractOpenCodeRecord(metadataRecord?.input);
  const effectiveCwd = extractOpenCodeTopCwd(inputRecord, ctx.cwd)
    ?? extractOpenCodeTopCwd(metadataRecord, ctx.cwd)
    ?? extractOpenCodeTopCwd(rawRecord, ctx.cwd)
    ?? ctx.cwd;
  const patterns = (ctx.patterns && ctx.patterns.length > 0)
    ? ctx.patterns
    : extractOpenCodePermissionPatterns(rawRecord?.resources ?? rawRecord?.patterns ?? rawRecord?.pattern);

  const baseRecord: Record<string, unknown> = {
    ...(rawRecord ?? {}),
    ...(metadataRecord && metadataRecord !== rawRecord ? { metadata: metadataRecord } : {}),
    ...(patterns.length > 0 ? { resources: patterns, patterns } : {}),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
  };

  if (!OPENCODE_SHELL_TOOL_RE.test(toolName)) {
    const input = Object.keys(baseRecord).length > 0
      ? baseRecord
      : (ctx.rawInput ?? ctx.pattern);
    return [{ toolName, input, ...(effectiveCwd ? { cwd: effectiveCwd } : {}) }];
  }

  const structuredCommand = pickOpenCodeStructuredCommand(inputRecord)
    ?? pickOpenCodeStructuredCommand(metadataRecord)
    ?? pickOpenCodeStructuredCommand(rawRecord)
    ?? (typeof rawRecord?.input === 'string' && rawRecord.input.trim() ? rawRecord.input : undefined);

  if (structuredCommand !== undefined) {
    return [{
      toolName,
      input: { ...baseRecord, command: structuredCommand },
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    }];
  }

  if (patterns.length > 0) {
    return patterns.map((command) => ({
      toolName,
      input: { ...baseRecord, command },
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    }));
  }

  const fallbackCommand = safeString(ctx.pattern);
  if (fallbackCommand) {
    return [{
      toolName,
      input: { ...baseRecord, command: fallbackCommand },
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    }];
  }

  return [{
    toolName,
    input: Object.keys(baseRecord).length > 0 ? baseRecord : (ctx.rawInput ?? ctx.pattern),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
  }];
}

export async function evaluateOpenCodePermissionGuard(
  guard: ToolExecutionGuard | undefined,
  participantTurnResolver: ((sessionId: string) => boolean) | undefined,
  routeId: string,
  permission: OpenCodePermissionGuardContext & { id: string; callId?: string },
): Promise<OpenCodeGuardEvaluationResult> {
  if (!guard) return { action: 'allow' };
  const effectiveToolUseId = permission.callId ?? permission.id;
  const requests = buildOpenCodeGuardRequests(permission);
  let ownerError: OpenCodeGuardEvaluationResult | null = null;
  for (const request of requests) {
    const result = await evaluateOpenCodeToolExecutionGuard(
      guard,
      participantTurnResolver,
      routeId,
      {
        toolName: request.toolName,
        input: request.input,
        ...(request.cwd ? { cwd: request.cwd } : {}),
        ...(effectiveToolUseId ? { toolUseId: effectiveToolUseId } : {}),
      },
    );
    if (result.action === 'deny') return result;
    if (result.action === 'error-owner' && !ownerError) ownerError = result;
  }
  return ownerError ?? { action: 'allow' };
}

export interface OpenCodeV1RuntimeStartOptions {
  binaryPath?: string;
  launchPlan?: OpenCodeCliLaunchPlan;
  hostname: string;
  port: number;
  timeout: number;
  signal: AbortSignal;
  config?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}

export interface OpenCodeV1RuntimeHooks {
  start(options: OpenCodeV1RuntimeStartOptions): Promise<{
    client: OpenCodeV1ClientLike;
    server: OpenCodeV1ServerLike;
  }>;
}

async function spawnV1OpencodeServer(options: OpenCodeV1RuntimeStartOptions): Promise<{
  url: string;
  password: string;
  child: ChildProcess;
  processResource: AgentProcessResource;
  close: () => Promise<void>;
  stopAndWait: (timeoutMs?: number) => Promise<void>;
}> {
  if (!isLoopbackHostname(options.hostname)) {
    throw new Error(`OpenCode CLI v1 serve refused non-loopback hostname: ${options.hostname}`);
  }
  const launchPlan = options.launchPlan
    ?? (options.binaryPath
      ? buildOpenCodeCliLaunchPlan(options.binaryPath)
      : await resolveOpenCodeCliLaunchPlanAsync({ env: options.env }));
  if (!launchPlan) {
    throw new Error('ENOENT: OpenCode v1 CLI binary not found');
  }
  if (options.signal.aborted) {
    const abortErr = new Error('OpenCode CLI v1 startup aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const password = randomBytes(24).toString('base64url');
  const cliArgs = [
    'serve',
    `--hostname=${options.hostname}`,
    `--port=${options.port}`,
  ];
  const logLevel = safeString(options.config?.logLevel);
  if (logLevel) cliArgs.push(`--log-level=${logLevel}`);
  const cmd = buildOpenCodeCliCommand(launchPlan, cliArgs);

  const spawnEnv: NodeJS.ProcessEnv = {
    ...(options.env ? envWithoutAmbientHookCredential(options.env) : envWithoutAmbientHookCredential(process.env)),
    OPENCODE_SERVER_USERNAME,
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(options.config ?? {}),
  };

  const child = spawnWithLinuxOomProtection(cmd.executable, cmd.args, {
    env: spawnEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  const processResource = bindSharedProviderProcessResource('opencode-sdk', child);

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      await killProcessTree(child).catch(() => {});
      await processResource.release().catch(() => {});
    })();
    return closePromise;
  };
  let stopAndWaitPromise: Promise<void> | null = null;
  const stopAndWait = (stopTimeoutMs = CHILD_CLOSE_TIMEOUT_MS): Promise<void> => {
    if (stopAndWaitPromise) return stopAndWaitPromise;
    const task = stopChildProcessAndWait(child, processResource, stopTimeoutMs).catch((err) => {
      if (stopAndWaitPromise === task) stopAndWaitPromise = null;
      throw err;
    });
    stopAndWaitPromise = task;
    return task;
  };

  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    let settled = false;
    let output = '';
    const cleanupListeners = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onChunk);
      child.stderr?.off('data', onChunk);
      child.off('exit', onExit);
      child.off('error', onError);
      options.signal.removeEventListener('abort', onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      void close().finally(() => {
        rejectUrl(err);
      });
    };
    const onAbort = () => {
      const abortErr = new Error('OpenCode CLI v1 startup aborted');
      abortErr.name = 'AbortError';
      fail(abortErr);
    };
    const onError = (error: Error) => {
      const apiKey = safeString(options.env?.OPENCODE_API_KEY);
      const presetSecrets = extractOpenCodePresetSecrets(options.env);
      const secrets = apiKey ? [password, apiKey, ...presetSecrets] : [password, ...presetSecrets];
      fail(new Error(redactSecretText(error.message, secrets)));
    };
    const onExit = (code: number | null) => {
      const apiKey = safeString(options.env?.OPENCODE_API_KEY);
      const presetSecrets = extractOpenCodePresetSecrets(options.env);
      const secrets = apiKey ? [password, apiKey, ...presetSecrets] : [password, ...presetSecrets];
      fail(new Error(`Server exited with code ${code}${redactSecretText('', secrets)}`));
    };
    const onChunk = (chunk: Buffer | string) => {
      if (settled) return;
      output += chunk.toString();
      if (output.length > 16_384) output = output.slice(-8_192);
      for (const line of output.split('\n')) {
        if (!line.toLowerCase().includes('listening on')) continue;
        const match = line.match(/listening\s+on\s+(https?:\/\/[^\s]+)/i);
        if (!match) continue;
        let parsed: URL;
        try {
          parsed = new URL(match[1]!);
        } catch {
          continue;
        }
        if (!isLoopbackHostname(parsed.hostname)) {
          fail(new Error(`OpenCode CLI v1 server bound to non-loopback host: ${parsed.hostname}`));
          return;
        }
        settled = true;
        cleanupListeners();
        resolveUrl(parsed.origin);
        return;
      }
    };

    if (options.signal.aborted) {
      onAbort();
      return;
    }
    const timer = setTimeout(() => {
      fail(new Error(`Timeout waiting for OpenCode CLI v1 server to start after ${options.timeout}ms`));
    }, options.timeout);
    timer.unref?.();

    options.signal.addEventListener('abort', onAbort, { once: true });
    gateChildStream(child.stdout)?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.once('error', onError);
    child.once('exit', onExit);
  });

  return { url, password, child, processResource, close, stopAndWait };
}

export const openCodeV1RuntimeHooks: OpenCodeV1RuntimeHooks = {
  async start(options) {
    const [sdk, v2Sdk] = await Promise.all([
      import('@opencode-ai/sdk'),
      import('@opencode-ai/sdk/v2/client'),
    ]);
    const started = await spawnV1OpencodeServer(options);
    if (options.signal.aborted) {
      await started.close();
      const abortErr = new Error('OpenCode CLI v1 startup aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const authHeader = `Basic ${Buffer.from(`${OPENCODE_SERVER_USERNAME}:${started.password}`).toString('base64')}`;
    const client = sdk.createOpencodeClient({
      baseUrl: started.url,
      headers: { Authorization: authHeader },
    });
    const v2Client = v2Sdk.createOpencodeClient({
      baseUrl: started.url,
      headers: { Authorization: authHeader },
    });
    const v2SessionApi = (v2Client as unknown as {
      v2?: { session?: OpenCodeV1ClientLike['notificationSession'] & { summarize?: OpenCodeV1ClientLike['session']['summarize'] } };
      session?: { summarize?: OpenCodeV1ClientLike['session']['summarize'] };
    });
    const v2Summarize = typeof v2SessionApi.session?.summarize === 'function'
      ? v2SessionApi.session.summarize.bind(v2SessionApi.session)
      : undefined;
    if (v2Summarize) {
      client.session = Object.assign(
        Object.create(Object.getPrototypeOf(client.session)),
        client.session,
        { summarize: v2Summarize },
      );
    }
    const notificationSession = v2SessionApi.v2?.session
      && typeof v2SessionApi.v2.session.prompt === 'function'
      ? v2SessionApi.v2.session
      : undefined;
    Object.assign(client, {
      permission: v2Client.permission,
      question: v2Client.question,
      ...(notificationSession ? { notificationSession } : {}),
    });
    return {
      client: client as unknown as OpenCodeV1ClientLike,
      server: { url: started.url, close: started.close, stopAndWait: started.stopAndWait },
    };
  },
};

export interface OpenCodeAuthStoreHooks {
  readFile: (path: string, encoding: BufferEncoding) => Promise<string>;
  readFileSync: (path: string, encoding: BufferEncoding) => string;
  writeFile: (path: string, data: string, options: { encoding: BufferEncoding; mode: number }) => Promise<void>;
  chmod: (path: string, mode: number) => Promise<void>;
  renameSync: (oldPath: string, newPath: string) => void;
  chmodSync: (path: string, mode: number) => void;
  unlink: (path: string) => Promise<void>;
}

export const openCodeAuthStoreHooks: OpenCodeAuthStoreHooks = {
  readFile: (path, encoding) => readFile(path, encoding),
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  writeFile: (path, data, options) => writeFile(path, data, options),
  chmod: (path, mode) => chmod(path, mode),
  renameSync: (oldPath, newPath) => renameSync(oldPath, newPath),
  chmodSync: (path, mode) => chmodSync(path, mode),
  unlink: (path) => unlink(path),
};

type OpenCodeAuthHealReasonCode =
  | 'env_var_active'
  | 'auth_store_malformed'
  | 'non_api_credential'
  | 'fallback_model_unavailable'
  | 'runtime_restart_failed'
  | 'model_provider_switched'
  | 'retry_failed';

class OpenCodeAuthHealFailure extends Error {
  readonly reasonCode: OpenCodeAuthHealReasonCode;
  readonly credType?: string;
  readonly httpStatus?: number;

  constructor(
    reasonCode: OpenCodeAuthHealReasonCode,
    options?: { credType?: string; httpStatus?: number },
  ) {
    super(`opencode_auth_heal_${reasonCode}`);
    this.name = 'OpenCodeAuthHealFailure';
    this.reasonCode = reasonCode;
    this.credType = options?.credType;
    this.httpStatus = options?.httpStatus;
  }
}

type OpenCodePermissionReplyMode = typeof OPENCODE_PERMISSION_REPLY_MODE[keyof typeof OPENCODE_PERMISSION_REPLY_MODE];

interface NormalizedOpenCodePermission {
  id: string;
  operation?: string;
  title?: string;
  pattern?: string;
  patterns?: string[];
  rawInput?: unknown;
  callId?: string;
  replyMode: OpenCodePermissionReplyMode;
}

interface PendingOpenCodePermission {
  timer: ReturnType<typeof setTimeout>;
  replyMode: OpenCodePermissionReplyMode;
}

interface PendingOpenCodeQuestion {
  requestId: string;
  questions: AskQuestionItem[];
  callId?: string;
}

interface OpenCodeModelReasoningMeta {
  supportsReasoning: boolean;
  supportedEffortLevels?: readonly TransportEffortLevel[];
  variantKeys: readonly string[];
}

interface OpenCodeAuthSnapshot {
  authPath: string;
  status: 'missing' | 'absent' | 'present' | 'non-object' | 'invalid';
  credType?: string;
  fingerprint?: string;
  secrets: string[];
}

interface ActiveOpenCodeV1TurnParams {
  generation: number;
  payload: ProviderContextPayload;
  model?: { providerID: string; modelID: string };
  frozenModelId?: string;
  frozenProviderId?: string;
  variant?: string;
  messageId: string;
  runtimeOpenCodeApiKey?: string;
  runtimeAuthPath: string;
  runtimeAuthSnapshot: OpenCodeAuthSnapshot;
  preTurnAuthSnapshot: OpenCodeAuthSnapshot;
  authHealAttempted: boolean;
}

interface OpenCodeSessionState {
  routeId: string;
  providerSessionId: string;
  cwd: string;
  model?: string;
  effort?: TransportEffortLevel;
  busy: boolean;
  compacting: boolean;
  compactCompletionEmitted: boolean;
  generation: number;
  activeStreamSeq: number;
  cancelled: boolean;
  completionEmitted: boolean;
  terminalErrorEmitted: boolean;
  missingFinalRecoveryAttempted: boolean;
  missingFinalRecoveryInFlight: boolean;
  authHealInFlight: boolean;
  authHealPhase: 'none' | 'preparing' | 'retry-dispatched' | 'retry-active';
  authHealRetryAcked: boolean;
  preTurnSyncGeneration: number | null;
  streamDisconnected: boolean;
  retryIdleReconcileInFlight: boolean;
  authHealRetryStreamSeq: number | null;
  authHealRetrySubmitted: boolean;
  pendingRetryTerminalEvents: Array<{ streamSeq: number | undefined; event: Record<string, any> }>;
  emittedAssistantOutput: boolean;
  priorAttemptUserMessageIds: Set<string>;
  priorAttemptAssistantIds: Set<string>;
  activeTurnParams: ActiveOpenCodeV1TurnParams | null;
  extraRedactionSecrets: Set<string>;
  runtimeOpenCodeApiKey?: string;
  runtimeAuthPath: string;
  runtimeAuthSnapshot: OpenCodeAuthSnapshot;
  cronControlActive: boolean;
  silentToolResult: string | null;
  deliveryMessageId: string | null;
  currentMessageId: string | null;
  messageRoles: Map<string, 'user' | 'assistant'>;
  pendingParts: Map<string, Array<{ part: Record<string, any>; delta?: string }>>;
  textParts: Map<string, string>;
  toolSignatures: Map<string, string>;
  surfacedQuestionCallIds: Set<string>;
  lastUsageSignature: string | null;
  lastUsage: ProviderUsageUpdate['usage'];
  lastUsageMessageId: string | null;
  client: OpenCodeV1ClientLike;
  server: OpenCodeV1ServerLike;
  abort: AbortController;
  pendingAdmissionAbort: AbortController | null;
  eventLoop: Promise<void>;
  pendingPermissions: Map<string, PendingOpenCodePermission>;
  runtimeConfig: SessionConfig;
  nativeAgentFence: NativeAgentFence;
  autoApprovePermissions: boolean;
  permissionSyncPending?: boolean;
  permissionSyncInFlight?: Promise<void>;
  activeStepProviderId?: string;
}

function invokeWithOptionalAbort<TArgs extends Record<string, unknown>, TResult>(
  fn: (options: TArgs, requestOptions?: Record<string, unknown>) => Promise<TResult>,
  options: TArgs,
  signal?: AbortSignal,
): Promise<TResult> {
  if (!signal) return fn(options);
  if (signal.aborted) {
    const abortErr = new Error('OpenCode request aborted');
    abortErr.name = 'AbortError';
    return Promise.reject(abortErr);
  }
  return new Promise<TResult>((resolveReq, rejectReq) => {
    const onAbort = () => {
      const abortErr = new Error('OpenCode request aborted');
      abortErr.name = 'AbortError';
      rejectReq(abortErr);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => fn({ ...options, signal }, { signal }))
      .then(
        (res) => {
          signal.removeEventListener('abort', onAbort);
          resolveReq(res);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          rejectReq(err);
        },
      );
  });
}

class OpenCodeRequestTimeoutError extends Error {
  constructor(operation: string, timeoutMs = MISSING_FINAL_RECOVERY_TIMEOUT_MS) {
    super(`OpenCode ${operation} timed out after ${timeoutMs}ms`);
    this.name = 'OpenCodeRequestTimeoutError';
  }
}

function withOpenCodeRequestTimeout<T>(
  promise: Promise<T>,
  operation: string,
  signalOrController?: AbortSignal | AbortController,
  timeoutMs = MISSING_FINAL_RECOVERY_TIMEOUT_MS,
): Promise<T> {
  const controller = signalOrController && 'abort' in signalOrController ? signalOrController : undefined;
  const signal: AbortSignal | undefined = controller
    ? controller.signal
    : (signalOrController as AbortSignal | undefined);
  if (signal?.aborted) {
    const abortErr = new Error(`OpenCode ${operation} aborted`);
    abortErr.name = 'AbortError';
    return Promise.reject(abortErr);
  }
  return new Promise<T>((resolveTimeout, rejectTimeout) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = signal
      ? () => {
          if (settled) return;
          settled = true;
          cleanup();
          const abortErr = new Error(`OpenCode ${operation} aborted`);
          abortErr.name = 'AbortError';
          rejectTimeout(abortErr);
        }
      : null;
    if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      controller?.abort();
      rejectTimeout(new OpenCodeRequestTimeoutError(operation, timeoutMs));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveTimeout(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectTimeout(error);
      },
    );
  });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try { return JSON.stringify(error); } catch { return String(error); }
}

function safeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function errorHttpStatus(error: unknown): number | undefined {
  if (error instanceof ExplicitQuestionReplyRejectionError && error.httpStatus !== undefined) {
    return error.httpStatus;
  }
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  for (let depth = 0; pending.length > 0 && depth < 12; depth++) {
    const current = pending.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (typeof record.status === 'number' && Number.isFinite(record.status)) return record.status;
    if (typeof record.statusCode === 'number' && Number.isFinite(record.statusCode)) return record.statusCode;
    if (record.response !== undefined) pending.push(record.response);
    if (record.error !== undefined) pending.push(record.error);
    if (record.data !== undefined) pending.push(record.data);
    if (record.metadata !== undefined) pending.push(record.metadata);
    if (record.cause !== undefined) pending.push(record.cause);
  }
  return undefined;
}

function isNotFoundError(error: unknown): boolean {
  if (errorHttpStatus(error) === 404) return true;
  return /\b404\b/.test(errorMessage(error));
}

const OPENCODE_ID_TS_SHIFT = 0x1000n;
const OPENCODE_ID_48BIT_MASK = 0xffffffffffffn;
const OPENCODE_DELIVERY_ID_CACHE_MAX = 2000;
const openCodeDeliveryMessageIdCache = new Map<string, string>();

function parseOpenCodeOrderKey(messageId: string | undefined): bigint | null {
  if (!messageId || !/^msg_[0-9a-f]{12}/.test(messageId)) return null;
  return BigInt(`0x${messageId.slice(4, 16)}`);
}

function encodeOpenCodeOrderKey(orderKey: bigint): string {
  return (orderKey & OPENCODE_ID_48BIT_MASK).toString(16).padStart(12, '0');
}

interface OpenCodeDeliveryMatch {
  suffix14: string;
  legacyMessageId: string;
}

function buildOpenCodeDeliveryMatch(
  providerSessionId: string,
  deliveryId: string | undefined,
): OpenCodeDeliveryMatch | undefined {
  const trimmed = deliveryId?.trim();
  if (!trimmed) return undefined;
  const fullHash26 = createHash('sha256')
    .update(providerSessionId)
    .update('\0')
    .update(trimmed)
    .digest('hex')
    .slice(0, 26);
  return {
    suffix14: fullHash26.slice(0, 14),
    legacyMessageId: `msg_${fullHash26}`,
  };
}

export function __clearOpenCodeDeliveryMessageIdCacheForTests(): void {
  openCodeDeliveryMessageIdCache.clear();
}

function mintOpenCodeAscendingMessageId(
  providerSessionId: string,
  stableInput: string,
  minExclusiveMessageId?: string,
): string {
  // Match OpenCode's ascending 48-bit timestamp prefix so SessionPrompt.loop
  // orders user/retry prompts relative to OpenCode-generated assistant IDs
  // (which start at counter=1 within each millisecond) instead of looping.
  let orderKey = (BigInt(Math.max(0, Date.now())) * OPENCODE_ID_TS_SHIFT) & OPENCODE_ID_48BIT_MASK;
  const minKey = parseOpenCodeOrderKey(minExclusiveMessageId);
  if (minKey !== null && orderKey <= minKey) {
    orderKey = (minKey + 1n) & OPENCODE_ID_48BIT_MASK;
  }
  const suffix = createHash('sha256')
    .update(providerSessionId)
    .update('\0')
    .update(stableInput)
    .digest('hex')
    .slice(0, 14);
  return `msg_${encodeOpenCodeOrderKey(orderKey)}${suffix}`;
}

function cacheDeliveryMessageId(cacheKey: string, messageId: string): string {
  if (openCodeDeliveryMessageIdCache.size >= OPENCODE_DELIVERY_ID_CACHE_MAX) {
    const oldest = openCodeDeliveryMessageIdCache.keys().next().value;
    if (oldest !== undefined) openCodeDeliveryMessageIdCache.delete(oldest);
  }
  openCodeDeliveryMessageIdCache.set(cacheKey, messageId);
  return messageId;
}

function readDurableDeliveryMessageId(
  sessionName: string | undefined,
  providerId: string,
  providerSessionId: string,
  deliveryId: string,
): string | null {
  try {
    return getTransportQueueStore().readProviderDeliveryMessageId({
      ...(sessionName ? { sessionName } : {}),
      providerId,
      providerSessionId,
      deliveryId,
    });
  } catch {
    return null;
  }
}

function persistDurableDeliveryMessageId(
  sessionName: string | undefined,
  providerId: string,
  providerSessionId: string,
  deliveryId: string,
  messageId: string,
): void {
  try {
    getTransportQueueStore().writeProviderDeliveryMessageId({
      ...(sessionName ? { sessionName } : {}),
      providerId,
      providerSessionId,
      deliveryId,
      messageId,
    });
  } catch {
    // Best-effort durable binding; full provider history scan remains the fallback.
  }
}

function resolveOpenCodePromptMessageId(
  providerSessionId: string,
  deliveryId: string | undefined,
  options?: { sessionName?: string; providerId?: string },
): { messageId: string; restoredFromStore: boolean } {
  const trimmed = deliveryId?.trim();
  if (trimmed) {
    const cacheKey = `${providerSessionId}\0${trimmed}`;
    const cached = openCodeDeliveryMessageIdCache.get(cacheKey);
    if (cached) return { messageId: cached, restoredFromStore: false };
    if (options?.providerId) {
      const persisted = readDurableDeliveryMessageId(
        options.sessionName,
        options.providerId,
        providerSessionId,
        trimmed,
      );
      if (persisted) {
        return { messageId: cacheDeliveryMessageId(cacheKey, persisted), restoredFromStore: true };
      }
    }
    const minted = cacheDeliveryMessageId(cacheKey, mintOpenCodeAscendingMessageId(providerSessionId, trimmed));
    if (options?.providerId) {
      persistDurableDeliveryMessageId(options.sessionName, options.providerId, providerSessionId, trimmed, minted);
    }
    return { messageId: minted, restoredFromStore: false };
  }
  return { messageId: mintOpenCodeAscendingMessageId(providerSessionId, randomUUID()), restoredFromStore: false };
}

function openCodePromptMessageId(
  providerSessionId: string,
  deliveryId: string | undefined,
  options?: { sessionName?: string; providerId?: string },
): string {
  return resolveOpenCodePromptMessageId(providerSessionId, deliveryId, options).messageId;
}

function openCodeRecoveryMessageId(providerSessionId: string, deliveryMessageId: string): string {
  const cacheKey = `${providerSessionId}\0${deliveryMessageId}\0missing-final-recovery`;
  const cached = openCodeDeliveryMessageIdCache.get(cacheKey);
  if (cached) return cached;
  return cacheDeliveryMessageId(
    cacheKey,
    mintOpenCodeAscendingMessageId(providerSessionId, `${deliveryMessageId}\0missing-final-recovery`, deliveryMessageId),
  );
}

function openCodeAuthHealRetryMessageId(providerSessionId: string, deliveryMessageId: string): string {
  const cacheKey = `${providerSessionId}\0${deliveryMessageId}\0auth-heal-retry`;
  const cached = openCodeDeliveryMessageIdCache.get(cacheKey);
  if (cached) return cached;
  return cacheDeliveryMessageId(
    cacheKey,
    mintOpenCodeAscendingMessageId(providerSessionId, `${deliveryMessageId}\0auth-heal-retry`, deliveryMessageId),
  );
}

const openCodeAuthStoreLocks = new Map<string, Promise<void>>();

async function withOpenCodeAuthStoreLock<T>(authPath: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(authPath);
  const previous = openCodeAuthStoreLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const chained = previous.catch(() => {}).then(() => gate);
  openCodeAuthStoreLocks.set(key, chained);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (openCodeAuthStoreLocks.get(key) === chained) {
      openCodeAuthStoreLocks.delete(key);
    }
  }
}

function resolveOpenCodeAuthFilePath(env: NodeJS.ProcessEnv): string {
  const xdgDataHome = safeString(env.XDG_DATA_HOME);
  if (xdgDataHome) return join(resolve(xdgDataHome), 'opencode', 'auth.json');
  const homeDir = safeString(env.HOME) ?? safeString(env.USERPROFILE) ?? homedir();
  return join(resolve(homeDir), '.local', 'share', 'opencode', 'auth.json');
}

function collectOpenCodeAuthEntrySecrets(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
  const rec = entry as Record<string, unknown>;
  const out: string[] = [];
  for (const field of ['key', 'access', 'refresh', 'token', 'apiKey']) {
    const val = rec[field];
    if (typeof val === 'string' && val.trim().length >= 4) {
      out.push(val);
    }
  }
  return out;
}

function fingerprintOpenCodeAuthEntry(entry: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(entry)).digest('hex');
}

function areAuthSnapshotsEquivalent(a: OpenCodeAuthSnapshot, b: OpenCodeAuthSnapshot): boolean {
  if (a.authPath !== b.authPath || a.status !== b.status) return false;
  if (a.status === 'present') {
    return a.credType === b.credType && a.fingerprint === b.fingerprint;
  }
  return true;
}

function canDeleteAttributedOpenCodeApiEntry(
  runtimeSnapshot: OpenCodeAuthSnapshot,
  preTurnSnapshot: OpenCodeAuthSnapshot,
): boolean {
  return (
    runtimeSnapshot.status === 'present'
    && runtimeSnapshot.credType === 'api'
    && typeof runtimeSnapshot.fingerprint === 'string'
    && preTurnSnapshot.status === 'present'
    && preTurnSnapshot.credType === 'api'
    && preTurnSnapshot.fingerprint === runtimeSnapshot.fingerprint
  );
}

type OpenCodeStoreRemovalOutcome = {
  outcome: 'removed' | 'already_absent' | 'preserved_newer' | 'aborted';
  secrets: string[];
};

function evaluateOpenCodeStoreForRemoval(
  raw: string,
  runtimeSnapshot: OpenCodeAuthSnapshot,
  preTurnSnapshot: OpenCodeAuthSnapshot,
): { kind: 'match'; store: Record<string, unknown>; secrets: string[] } | { kind: 'done'; result: OpenCodeStoreRemovalOutcome } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OpenCodeAuthHealFailure('auth_store_malformed');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OpenCodeAuthHealFailure('auth_store_malformed');
  }
  const store = parsed as Record<string, unknown>;
  if (store.opencode === undefined) {
    return { kind: 'done', result: { outcome: 'already_absent', secrets: [] } };
  }
  const secrets = collectOpenCodeAuthEntrySecrets(store.opencode);
  if (!store.opencode || typeof store.opencode !== 'object' || Array.isArray(store.opencode)) {
    throw new OpenCodeAuthHealFailure('auth_store_malformed');
  }
  const entry = store.opencode as Record<string, unknown>;
  const currentType = safeString(entry.type)?.toLowerCase();
  const currentFingerprint = fingerprintOpenCodeAuthEntry(entry);

  // Positive provenance allowlist: delete ONLY when BOTH the running runtime that sent
  // the failing request AND the pre-turn snapshot AND the current disk entry resolve to the
  // exact same stored `type === "api"` entry. Any mismatch or unattributed snapshot preserves disk.
  if (!canDeleteAttributedOpenCodeApiEntry(runtimeSnapshot, preTurnSnapshot)) {
    if (currentType !== 'api') {
      const safeCredType = currentType === 'oauth' ? 'oauth' : 'non-api';
      throw new OpenCodeAuthHealFailure('non_api_credential', { credType: safeCredType });
    }
    return { kind: 'done', result: { outcome: 'preserved_newer', secrets } };
  }
  if (currentFingerprint !== runtimeSnapshot.fingerprint) {
    return { kind: 'done', result: { outcome: 'preserved_newer', secrets } };
  }
  if (currentType !== 'api') {
    const safeCredType = currentType === 'oauth' ? 'oauth' : 'non-api';
    throw new OpenCodeAuthHealFailure('non_api_credential', { credType: safeCredType });
  }
  return { kind: 'match', store, secrets };
}

async function captureOpenCodeAuthSnapshot(authPath: string): Promise<OpenCodeAuthSnapshot> {
  return withOpenCodeAuthStoreLock(authPath, async () => {
    let raw: string;
    try {
      raw = await openCodeAuthStoreHooks.readFile(authPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { authPath, status: 'missing', secrets: [] };
      }
      return { authPath, status: 'invalid', secrets: [] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { authPath, status: 'invalid', secrets: [] };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { authPath, status: 'invalid', secrets: [] };
    }
    const store = parsed as Record<string, unknown>;
    if (store.opencode === undefined) {
      return { authPath, status: 'absent', secrets: [] };
    }
    if (!store.opencode || typeof store.opencode !== 'object' || Array.isArray(store.opencode)) {
      return { authPath, status: 'non-object', secrets: [] };
    }
    const entry = store.opencode as Record<string, unknown>;
    return {
      authPath,
      status: 'present',
      credType: safeString(entry.type)?.toLowerCase(),
      fingerprint: fingerprintOpenCodeAuthEntry(entry),
      secrets: collectOpenCodeAuthEntrySecrets(entry),
    };
  });
}

const MAX_OPENCODE_AUTH_STORE_CAS_ATTEMPTS = 3;

async function removeExpiredOpenCodeApiKeyFromStore(
  authPath: string,
  runtimeSnapshot: OpenCodeAuthSnapshot,
  preTurnSnapshot: OpenCodeAuthSnapshot,
  shouldAbort?: () => boolean,
): Promise<OpenCodeStoreRemovalOutcome> {
  return withOpenCodeAuthStoreLock(authPath, async () => {
    for (let attempt = 0; attempt < MAX_OPENCODE_AUTH_STORE_CAS_ATTEMPTS; attempt += 1) {
      if (shouldAbort?.()) return { outcome: 'aborted', secrets: [] };
      let initialRaw: string;
      try {
        initialRaw = await openCodeAuthStoreHooks.readFile(authPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { outcome: 'already_absent', secrets: [] };
        }
        throw error;
      }
      if (shouldAbort?.()) return { outcome: 'aborted', secrets: [] };
      const evaluation = evaluateOpenCodeStoreForRemoval(initialRaw, runtimeSnapshot, preTurnSnapshot);
      if (evaluation.kind === 'done') {
        return evaluation.result;
      }

      const nextStore: Record<string, unknown> = { ...evaluation.store };
      delete nextStore.opencode;
      const tmpPath = join(dirname(authPath), `.auth.json.${process.pid}.${randomUUID()}.tmp`);
      try {
        await openCodeAuthStoreHooks.writeFile(
          tmpPath,
          `${JSON.stringify(nextStore, null, 2)}\n`,
          { encoding: 'utf8', mode: 0o600 },
        );
        await openCodeAuthStoreHooks.chmod(tmpPath, 0o600);

        // Synchronous pre-commit verification without yielding to the event loop before renameSync:
        // if aborted OR auth.json changed externally while preparing tmpPath, never clobber it.
        if (shouldAbort?.()) {
          await openCodeAuthStoreHooks.unlink(tmpPath).catch(() => {});
          return { outcome: 'aborted', secrets: evaluation.secrets };
        }
        let latestRaw: string;
        try {
          latestRaw = openCodeAuthStoreHooks.readFileSync(authPath, 'utf8');
        } catch (latestErr) {
          await openCodeAuthStoreHooks.unlink(tmpPath).catch(() => {});
          if ((latestErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return { outcome: 'already_absent', secrets: evaluation.secrets };
          }
          throw latestErr;
        }
        if (latestRaw !== initialRaw) {
          await openCodeAuthStoreHooks.unlink(tmpPath).catch(() => {});
          const recheck = evaluateOpenCodeStoreForRemoval(latestRaw, runtimeSnapshot, preTurnSnapshot);
          if (recheck.kind === 'done') {
            return recheck.result;
          }
          // Only sibling provider entries or whitespace changed while the attributed opencode
          // entry stayed identical: retry preparing nextStore against latestRaw so sibling writes survive.
          continue;
        }
        openCodeAuthStoreHooks.renameSync(tmpPath, authPath);
        openCodeAuthStoreHooks.chmodSync(authPath, 0o600);
        return { outcome: 'removed', secrets: evaluation.secrets };
      } catch (writeErr) {
        await openCodeAuthStoreHooks.unlink(tmpPath).catch(() => {});
        throw writeErr;
      }
    }
    return { outcome: 'preserved_newer', secrets: [] };
  });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

function isTerminalAssistantMessage(info: Record<string, any> | undefined): boolean {
  if (!info || info.role !== 'assistant') return false;
  if (info.error) return true;
  const finish = safeString(info.finish)?.toLowerCase();
  return finish !== undefined && finish !== 'tool-calls' && finish !== 'unknown';
}

function sessionIdFromEvent(event: Record<string, any>): string | undefined {
  const properties = event.properties;
  return safeString(properties?.sessionID)
    ?? safeString(properties?.part?.sessionID)
    ?? safeString(properties?.info?.sessionID);
}

function permissionPattern(value: unknown): string | undefined {
  if (!Array.isArray(value)) return safeString(value);
  const items = value.map(safeString).filter((item): item is string => item !== undefined);
  return items.length > 0 ? items.join(', ') : undefined;
}

function normalizePermissionEvent(
  eventType: unknown,
  properties: Record<string, any> | undefined,
): NormalizedOpenCodePermission | undefined {
  const id = safeString(properties?.id);
  if (!id) return undefined;
  if (eventType === OPENCODE_PERMISSION_EVENT.LEGACY_UPDATED) {
    const patterns = extractOpenCodePermissionPatterns(properties?.pattern);
    return {
      id,
      operation: safeString(properties?.type),
      title: safeString(properties?.title),
      pattern: permissionPattern(properties?.pattern),
      ...(patterns.length > 0 ? { patterns } : {}),
      ...(properties !== undefined ? { rawInput: properties } : {}),
      callId: safeString(properties?.callID),
      replyMode: OPENCODE_PERMISSION_REPLY_MODE.LEGACY,
    };
  }
  if (eventType === OPENCODE_PERMISSION_EVENT.ASKED) {
    const rawPatterns = properties?.patterns ?? properties?.resources;
    const patterns = extractOpenCodePermissionPatterns(rawPatterns);
    return {
      id,
      operation: safeString(properties?.permission) ?? safeString(properties?.action),
      pattern: permissionPattern(rawPatterns),
      ...(patterns.length > 0 ? { patterns } : {}),
      ...(properties !== undefined ? { rawInput: properties } : {}),
      callId: safeString(properties?.tool?.callID ?? properties?.source?.callID),
      replyMode: OPENCODE_PERMISSION_REPLY_MODE.REQUEST,
    };
  }
  if (eventType === OPENCODE_PERMISSION_EVENT.V2_ASKED) {
    const rawPatterns = properties?.resources ?? properties?.patterns;
    const patterns = extractOpenCodePermissionPatterns(rawPatterns);
    return {
      id,
      operation: safeString(properties?.action) ?? safeString(properties?.permission),
      pattern: permissionPattern(rawPatterns),
      ...(patterns.length > 0 ? { patterns } : {}),
      ...(properties !== undefined ? { rawInput: properties } : {}),
      callId: safeString(properties?.source?.callID ?? properties?.tool?.callID),
      replyMode: OPENCODE_PERMISSION_REPLY_MODE.REQUEST,
    };
  }
  return undefined;
}

function parseModelIdentity(value: string | undefined): { providerID: string; modelID: string } | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return { providerID: trimmed.slice(0, slash), modelID: trimmed.slice(slash + 1) };
}

function extractModelReasoningMeta(model: Record<string, any> | undefined): OpenCodeModelReasoningMeta {
  const disabledVariants = new Set<string>();
  const variantKeys: string[] = [];
  if (model?.variants && typeof model.variants === 'object' && !Array.isArray(model.variants)) {
    for (const [key, value] of Object.entries(model.variants as Record<string, any>)) {
      const normalizedKey = safeString(key);
      if (!normalizedKey) continue;
      if (value && typeof value === 'object' && (value as Record<string, unknown>).disabled === true) {
        disabledVariants.add(normalizedKey);
        continue;
      }
      variantKeys.push(normalizedKey);
    }
  }

  const effortValues: string[] = [];
  if (Array.isArray(model?.reasoning_options)) {
    for (const option of model.reasoning_options) {
      if (option?.type !== 'effort' || !Array.isArray(option.values)) continue;
      for (const value of option.values) {
        const normalizedValue = safeString(value);
        if (!normalizedValue || disabledVariants.has(normalizedValue)) continue;
        effortValues.push(normalizedValue);
      }
    }
  }

  const combinedKeys = [...new Set([...effortValues, ...variantKeys])];
  const supportedEffortLevels = normalizeSupportedEffortLevels(combinedKeys);
  const supportsReasoning = Boolean(
    model?.reasoning
    || combinedKeys.length > 0
    || (supportedEffortLevels && supportedEffortLevels.length > 0),
  );

  return {
    supportsReasoning,
    ...(supportedEffortLevels ? { supportedEffortLevels } : {}),
    variantKeys: combinedKeys,
  };
}

function providerError(code: string, message: string, recoverable: boolean, details?: unknown): ProviderError {
  return { code, message, recoverable, ...(details === undefined ? {} : { details }) };
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.once('error', rejectPort);
    server.listen(0, LOOPBACK_HOST, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => error ? rejectPort(error) : resolvePort(port));
    });
  });
}

function attachmentParts(attachments: TransportAttachment[] | undefined): Array<Record<string, unknown>> {
  return (attachments ?? []).map((attachment) => ({
    type: 'file',
    mime: attachment.mime || (attachment.type === 'image' ? 'image/*' : 'application/octet-stream'),
    ...(attachment.originalName ? { filename: attachment.originalName } : {}),
    url: pathToFileURL(attachment.daemonPath).href,
  }));
}

export class OpenCodeV1CliProvider implements TransportProvider, InteractiveQuestionAnswerer {
  readonly id = 'opencode-sdk';
  readonly connectionMode = CONNECTION_MODES.LOCAL_SDK;
  readonly sessionOwnership = SESSION_OWNERSHIP.SHARED;
  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    toolCalling: true,
    approval: true,
    sessionRestore: true,
    multiTurn: true,
    attachments: true,
    reasoningEffort: true,
    supportedEffortLevels: OPENCODE_SDK_EFFORT_LEVELS,
    contextSupport: 'full-normalized-context-injection',
    compact: {
      execution: 'sdk-rpc',
      verified: true,
      completion: 'rpc-result-or-provider-event',
      cancellation: 'provider-cancel',
      reassertsSessionSystemText: true,
    },
    activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
    restartDurableDeliveryId: {
      restartDurable: true,
      replayAfterAcceptance: 'deduplicated',
    },
    nativeAgentAdmission: NATIVE_AGENT_ADMISSION_MODES.SESSION_FENCE,
  };

  private binaryPath: string | undefined;
  private launchPlan: OpenCodeCliLaunchPlan | undefined;
  private spawnEnv: NodeJS.ProcessEnv | undefined;
  private providerRuntimeOpenCodeApiKey?: string;
  private providerRuntimeAuthPath?: string;
  private client: OpenCodeV1ClientLike | null = null;
  private server: OpenCodeV1ServerLike | null = null;
  private lifecycleAbort: AbortController | null = null;
  private connectInFlight: Promise<void> | null = null;
  private sessions = new Map<string, OpenCodeSessionState>();
  private readonly providerSessionLocks = new Map<string, Promise<void>>();
  private readonly pendingQuestions = new Map<string, PendingOpenCodeQuestion>();
  private readonly inFlightQuestionSubmissions = new Map<string, {
    requestId: string;
    callId?: string;
    settledExternally: boolean;
    cancelled: boolean;
    timedOut: boolean;
    ambiguousFailure: boolean;
    externalTerminalNotified: boolean;
    httpTerminalNotified: boolean;
    onLateSettled?: ResolvePendingQuestionOptions['onLateSettled'];
  }>();
  private readonly settledQuestionIds = new Map<string, Set<string>>();
  private questionReplyTimeoutMs = 7_500;
  private readonly nativeAgentFence = new NativeAgentFenceSlot('opencode-sdk');
  private providerToRoute = new Map<string, string>();
  private providerRouteOrder = new Map<string, string[]>();
  private modelCache: { at: number; value: ProviderModelList } | null = null;
  private modelContextWindows = new Map<string, number>();
  private modelReasoningMeta = new Map<string, OpenCodeModelReasoningMeta>();
  private lastContextWindowRefreshAt = 0;
  private contextWindowRefreshInFlight = false;
  private pendingSessionAdmissions = 0;
  private listModelsTimeoutMs: number;
  private approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS;
  private deltaCallbacks: Array<(sessionId: string, delta: MessageDelta) => void> = [];
  private completeCallbacks: Array<(sessionId: string, message: AgentMessage) => void> = [];
  private errorCallbacks: Array<(sessionId: string, error: ProviderError) => void> = [];
  private toolCallbacks: Array<(sessionId: string, tool: ToolCallEvent) => void> = [];
  private approvalCallbacks: Array<(sessionId: string, request: ApprovalRequest) => void> = [];
  private sessionInfoCallbacks: Array<(sessionId: string, info: SessionInfoUpdate) => void> = [];
  private statusCallbacks: Array<(sessionId: string, status: ProviderStatusUpdate) => void> = [];
  private usageCallbacks: Array<(sessionId: string, usage: ProviderUsageUpdate) => void> = [];
  private toolExecutionGuard?: ToolExecutionGuard;
  private participantTurnResolver?: (sessionId: string) => boolean;
  private connectConfig: ProviderConfig = {};

  constructor(options?: {
    binaryPath?: string;
    launchPlan?: OpenCodeCliLaunchPlan;
    env?: NodeJS.ProcessEnv;
    listModelsTimeoutMs?: number;
  }) {
    this.launchPlan = options?.launchPlan;
    this.binaryPath = safeString(options?.launchPlan?.resolvedPath ?? options?.binaryPath);
    this.spawnEnv = options?.env;
    this.listModelsTimeoutMs = positiveNumber(options?.listModelsTimeoutMs) || OPENCODE_V1_LIST_MODELS_TIMEOUT_MS;
  }

  private async withSessionAdmission<T>(fn: () => Promise<T>): Promise<T> {
    this.pendingSessionAdmissions += 1;
    try {
      return await fn();
    } finally {
      this.pendingSessionAdmissions = Math.max(0, this.pendingSessionAdmissions - 1);
    }
  }

  hasActiveSessions(): boolean {
    return this.sessions.size > 0 || this.pendingSessionAdmissions > 0;
  }

  async connect(config: ProviderConfig, externalSignal?: AbortSignal): Promise<void> {
    if (this.client && this.server) return;
    if (positiveNumber(config.listModelsTimeoutMs)) {
      this.listModelsTimeoutMs = positiveNumber(config.listModelsTimeoutMs)!;
    }
    if (externalSignal?.aborted) {
      throw providerError(PROVIDER_ERROR_CODES.CANCELLED, 'OpenCode v1 CLI connect cancelled', true);
    }
    const abort = new AbortController();
    this.lifecycleAbort = abort;
    const onExternalAbort = () => abort.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const task = (async () => {
      try {
        if (!this.launchPlan) {
          const configuredBin = safeString(config.binaryPath) ?? this.binaryPath;
          this.launchPlan = configuredBin
            ? buildOpenCodeCliLaunchPlan(configuredBin, { env: this.spawnEnv })
            : (await resolveOpenCodeCliLaunchPlanAsync({ env: this.spawnEnv }) ?? undefined);
          this.binaryPath = this.launchPlan?.resolvedPath ?? configuredBin;
        }
        const port = positiveNumber(config.port) || await reserveLoopbackPort();
        if (abort.signal.aborted) {
          throw providerError(PROVIDER_ERROR_CODES.CANCELLED, 'OpenCode v1 CLI connect cancelled', true);
        }
        const timeout = positiveNumber(config.startupTimeoutMs) || 10_000;
        const runtimeEnv = this.captureEffectiveEnvSnapshot();
        this.providerRuntimeOpenCodeApiKey = runtimeEnv.openCodeApiKey;
        this.providerRuntimeAuthPath = runtimeEnv.authPath;
        const started = await openCodeV1RuntimeHooks.start({
          hostname: LOOPBACK_HOST,
          port,
          timeout,
          signal: abort.signal,
          ...(this.launchPlan ? { launchPlan: this.launchPlan } : {}),
          ...(this.binaryPath ? { binaryPath: this.binaryPath } : {}),
          env: runtimeEnv.env,
        });
        const url = new URL(started.server.url);
        if (!isLoopbackHostname(url.hostname)) {
          await Promise.resolve(started.server.close()).catch(() => {});
          throw providerError(PROVIDER_ERROR_CODES.CONFIG_ERROR, 'OpenCode SDK server did not bind to loopback', false);
        }
        if (abort.signal.aborted) {
          await Promise.resolve(started.server.close()).catch(() => {});
          throw providerError(PROVIDER_ERROR_CODES.CANCELLED, 'OpenCode v1 CLI connect cancelled', true);
        }
        this.client = started.client;
        this.server = started.server;
        this.connectConfig = { ...config };
        this.approvalTimeoutMs = positiveNumber(config.approvalTimeoutMs) || DEFAULT_APPROVAL_TIMEOUT_MS;
        logger.info({ provider: this.id, server: url.origin, mode: 'v1-cli' }, 'OpenCode v1 CLI provider connected');
      } catch (error) {
        abort.abort();
        await Promise.resolve(this.server?.close()).catch(() => {});
        this.server = null;
        this.client = null;
        if (this.lifecycleAbort === abort) this.lifecycleAbort = null;
        throw this.normalizeError(error, 'connect');
      }
    })();
    this.connectInFlight = task;
    try {
      await task;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (this.connectInFlight === task) this.connectInFlight = null;
    }
  }

  async refreshAuthAfterLogin(): Promise<void> {
    this.modelCache = null;
    this.lastContextWindowRefreshAt = 0;
    if (this.hasActiveSessions()) {
      return;
    }
    this.providerRuntimeOpenCodeApiKey = undefined;
    this.providerRuntimeAuthPath = undefined;
  }

  async disconnect(): Promise<void> {
    this.lifecycleAbort?.abort();
    this.lifecycleAbort = null;
    if (this.connectInFlight) {
      await this.connectInFlight.catch(() => {});
    }
    const states = [...this.sessions.values()];
    this.sessions.clear();
    this.providerToRoute.clear();
    this.providerRouteOrder.clear();
    this.providerSessionLocks.clear();
    for (const state of states) await this.closeSessionState(state);
    this.pendingQuestions.clear();
    const inFlightEntries = [...this.inFlightQuestionSubmissions.values()];
    this.inFlightQuestionSubmissions.clear();
    for (const entry of inFlightEntries) {
      entry.cancelled = true;
      if ((entry.timedOut || entry.ambiguousFailure) && !entry.externalTerminalNotified && !entry.httpTerminalNotified) {
        entry.externalTerminalNotified = true;
        entry.onLateSettled?.('external_terminal');
      }
    }
    this.settledQuestionIds.clear();
    await Promise.resolve(this.server?.close()).catch(() => {});
    this.server = null;
    this.client = null;
    this.providerRuntimeOpenCodeApiKey = undefined;
    this.providerRuntimeAuthPath = undefined;
    this.modelCache = null;
    this.modelContextWindows.clear();
    this.modelReasoningMeta.clear();
    this.lastContextWindowRefreshAt = 0;
    this.contextWindowRefreshInFlight = false;
  }

  getMemoryMcpStatus(): MemoryMcpProviderStatusView {
    return {
      providerId: this.id,
      status: this.client ? MEMORY_MCP_STATUS.READY : MEMORY_MCP_STATUS.UNKNOWN,
      connected: Boolean(this.client),
      degradedReasons: [],
    };
  }

  async createSession(config: SessionConfig): Promise<string> {
    return await this.withSessionAdmission(() => this.createSessionInner(config));
  }

  private async createSessionInner(config: SessionConfig): Promise<string> {
    this.assertConnected();
    if (!this.modelCache) await this.listModels(false);
    const routeId = config.bindExistingKey ?? config.sessionKey;
    const guardTools = Boolean(this.toolExecutionGuard);
    const autoApprovePermissions = shouldOpenCodeAutoApprovePermissions(
      this.connectConfig as Record<string, unknown>,
      config as unknown as Record<string, unknown>,
    );
    const nativeAgentsFenced = this.nativeAgentFence.required(routeId, config.sessionName);
    const existing = this.sessions.get(routeId);
    if (existing && !config.fresh) {
      if (existing.autoApprovePermissions !== autoApprovePermissions || existing.permissionSyncPending || existing.permissionSyncInFlight) {
        try {
          await syncOpenCodeRoutePermissions(
            existing,
            autoApprovePermissions,
            config,
            async () => {
              if (typeof existing.client.session?.update !== 'function') return;
              const existingFenced = existing.nativeAgentFence === NATIVE_AGENT_FENCES.DISABLED || nativeAgentsFenced;
              const sessionRes = await existing.client.session.get({
                path: { id: existing.providerSessionId },
                query: { directory: existing.cwd },
                throwOnError: true,
              });
              if (!sessionRes?.data || typeof sessionRes.data !== 'object') {
                throw providerError(
                  PROVIDER_ERROR_CODES.SESSION_NOT_FOUND,
                  `OpenCode v1 session was not found during permission sync: ${existing.providerSessionId}`,
                  false,
                );
              }
              const patchRules = this.computeV1PermissionPatch(
                sessionRes.data.permission,
                existingFenced,
                guardTools,
                autoApprovePermissions,
              );
              if (patchRules.length > 0) {
                await existing.client.session.update({
                  path: { id: existing.providerSessionId },
                  query: { directory: existing.cwd },
                  body: { permission: patchRules },
                  throwOnError: true,
                });
              }
            },
          );
        } catch (error) {
          throw this.normalizeError(error, 'restore');
        }
      }
      if (safeString(config.agentId)) existing.model = config.agentId!.trim();
      if (config.effort) existing.effort = config.effort;
      existing.runtimeConfig = { ...config };
      this.emitSessionInfo(existing);
      return routeId;
    }
    if (existing) await this.endSession(routeId);

    const cwd = safeString(config.cwd) ?? process.cwd();
    const sessionRuntime = await this.startSessionRuntime(config, cwd, nativeAgentsFenced);
    const sessionPermissionRules = this.buildV1SessionPermissions(nativeAgentsFenced, autoApprovePermissions);
    let info: Record<string, any>;
    if (config.skipCreate && safeString(config.resumeId)) {
      try {
        info = (await sessionRuntime.client.session.get({
          path: { id: config.resumeId },
          query: { directory: cwd },
          throwOnError: true,
        })).data;
        if (typeof sessionRuntime.client.session.update === 'function') {
          const patchRules = this.computeV1PermissionPatch(
            info?.permission,
            nativeAgentsFenced,
            guardTools,
            autoApprovePermissions,
          );
          if (patchRules.length > 0) {
            await sessionRuntime.client.session.update({
              path: { id: safeString(info?.id) ?? config.resumeId },
              query: { directory: cwd },
              body: { permission: patchRules },
              throwOnError: true,
            });
          }
        }
      } catch (error) {
        await this.closeStartedRuntime(sessionRuntime);
        throw this.normalizeError(error, 'restore');
      }
    } else {
      try {
        info = (await sessionRuntime.client.session.create({
          query: { directory: cwd },
          body: {
            title: safeString(config.label) ?? config.sessionName ?? config.sessionKey,
            ...(sessionPermissionRules.length > 0 ? { permission: sessionPermissionRules } : {}),
          },
          throwOnError: true,
        })).data;
      } catch (error) {
        await this.closeStartedRuntime(sessionRuntime);
        throw this.normalizeError(error, 'create');
      }
    }
    const providerSessionId = safeString(info?.id);
    if (!providerSessionId) {
      await this.closeStartedRuntime(sessionRuntime);
      throw providerError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'OpenCode did not return a session ID', false);
    }
    if (config.opencodePreset?.contextWindow && config.opencodePreset.contextWindow > 0) {
      for (const modelId of config.opencodePreset.availableModels) {
        this.modelContextWindows.set(modelId, config.opencodePreset.contextWindow);
      }
      this.modelContextWindows.set(config.opencodePreset.model, config.opencodePreset.contextWindow);
    }
    const state: OpenCodeSessionState = {
      routeId,
      providerSessionId,
      cwd,
      model: safeString(config.agentId) ?? safeString(config.opencodePreset?.model),
      effort: config.effort,
      busy: false,
      compacting: false,
      compactCompletionEmitted: false,
      generation: 0,
      activeStreamSeq: 1,
      cancelled: false,
      completionEmitted: false,
      terminalErrorEmitted: false,
      missingFinalRecoveryAttempted: false,
      missingFinalRecoveryInFlight: false,
      authHealInFlight: false,
      authHealPhase: 'none',
      authHealRetryAcked: false,
      preTurnSyncGeneration: null,
      streamDisconnected: false,
      retryIdleReconcileInFlight: false,
      authHealRetryStreamSeq: null,
      authHealRetrySubmitted: false,
      pendingRetryTerminalEvents: [],
      emittedAssistantOutput: false,
      priorAttemptUserMessageIds: new Set(),
      priorAttemptAssistantIds: new Set(),
      activeTurnParams: null,
      extraRedactionSecrets: new Set(),
      runtimeOpenCodeApiKey: sessionRuntime.runtimeOpenCodeApiKey,
      runtimeAuthPath: sessionRuntime.runtimeAuthPath,
      runtimeAuthSnapshot: sessionRuntime.runtimeAuthSnapshot,
      cronControlActive: false,
      silentToolResult: null,
      deliveryMessageId: null,
      currentMessageId: null,
      messageRoles: new Map(),
      pendingParts: new Map(),
      textParts: new Map(),
      toolSignatures: new Map(),
      surfacedQuestionCallIds: new Set(),
      lastUsageSignature: null,
      lastUsage: undefined,
      lastUsageMessageId: null,
      client: sessionRuntime.client,
      server: sessionRuntime.server,
      abort: sessionRuntime.abort,
      pendingAdmissionAbort: null,
      eventLoop: Promise.resolve(),
      pendingPermissions: new Map(),
      runtimeConfig: { ...config },
      nativeAgentFence: fenceOf(nativeAgentsFenced),
      autoApprovePermissions,
    };
    const preLockOwnerId = this.providerToRoute.get(providerSessionId);
    const preLockOwner = preLockOwnerId ? this.sessions.get(preLockOwnerId) : undefined;
    const preLockOwnerWasBusy = Boolean(preLockOwner && preLockOwner !== state && preLockOwner.busy);
    if (preLockOwner && preLockOwner !== state) {
      preLockOwner.pendingAdmissionAbort?.abort();
    }
    await this.withProviderSessionLock(providerSessionId, async () => {
      this.sessions.set(routeId, state);
      const previousOwnerId = this.providerToRoute.get(providerSessionId);
      const previousOwner = previousOwnerId ? this.sessions.get(previousOwnerId) : undefined;
      if (previousOwner && previousOwner !== state) {
        previousOwner.pendingAdmissionAbort?.abort();
        if (previousOwner.busy || preLockOwnerWasBusy) {
          const interruptResult = await this.interruptRouteWithDeadline(previousOwner, 'ownership transfer abort');
          if (interruptResult.ok) {
            previousOwner.cancelled = true;
            previousOwner.generation += 1;
            this.failOnce(
              previousOwner,
              providerError(
                PROVIDER_ERROR_CODES.CANCELLED,
                `OpenCode route "${previousOwner.routeId}" turn cancelled because ownership transferred to "${routeId}"`,
                true,
              ),
            );
          } else {
            const reclaimed = await this.stopAndReclaimExclusiveRoute(
              previousOwner,
              sessionRuntime.server,
              sessionRuntime.client,
            );
            if (!reclaimed) {
              throw providerError(
                PROVIDER_ERROR_CODES.CONNECTION_LOST,
                `Timed out interrupting active OpenCode route "${previousOwner.routeId}" before ownership transfer`,
                true,
              );
            }
          }
        }
      }
      this.registerProviderRoute(providerSessionId, routeId);
      state.eventLoop = this.consumeEvents(sessionRuntime.stream, sessionRuntime.abort.signal, state, state.activeStreamSeq);
    }).catch(async (error) => {
      this.sessions.delete(routeId);
      await this.closeStartedRuntime(sessionRuntime);
      throw error;
    });
    this.emitSessionInfo(state);
    return routeId;
  }

  private async withProviderSessionLock<T>(providerSessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.providerSessionLocks.get(providerSessionId) ?? Promise.resolve();
    let releaseLock!: () => void;
    const gate = new Promise<void>((resolveLock) => {
      releaseLock = resolveLock;
    });
    const chained = previous.catch(() => {}).then(() => gate);
    this.providerSessionLocks.set(providerSessionId, chained);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      releaseLock();
      if (this.providerSessionLocks.get(providerSessionId) === chained) {
        this.providerSessionLocks.delete(providerSessionId);
      }
    }
  }

  private isRouteOwner(state: OpenCodeSessionState): boolean {
    return this.sessions.get(state.routeId) === state
      && this.providerToRoute.get(state.providerSessionId) === state.routeId;
  }

  private assertRouteOwner(state: OpenCodeSessionState): void {
    if (this.isRouteOwner(state)) return;
    throw providerError(
      PROVIDER_ERROR_CODES.SESSION_NOT_FOUND,
      `OpenCode session route "${state.routeId}" no longer owns provider session "${state.providerSessionId}"`,
      false,
    );
  }

  private isExclusiveRuntimeChild(
    targetState: OpenCodeSessionState,
    incomingServer?: OpenCodeV1ServerLike,
    incomingClient?: OpenCodeV1ClientLike,
  ): boolean {
    if (targetState.server === this.server) return false;
    if (incomingServer && targetState.server === incomingServer) return false;
    if (incomingClient && targetState.client === incomingClient) return false;
    for (const other of this.sessions.values()) {
      if (other === targetState) continue;
      if (other.server === targetState.server || other.client === targetState.client) {
        return false;
      }
    }
    return true;
  }

  private async interruptRouteWithDeadline(
    state: OpenCodeSessionState,
    operation: string,
  ): Promise<{ ok: true } | { ok: false; timedOut: boolean; error: unknown }> {
    const controller = new AbortController();
    try {
      await withOpenCodeRequestTimeout(
        invokeWithOptionalAbort(
          state.client.session.abort.bind(state.client.session),
          {
            path: { id: state.providerSessionId },
            query: { directory: state.cwd },
            throwOnError: true,
          },
          controller.signal,
        ),
        operation,
        controller,
        INTERRUPT_RPC_TIMEOUT_MS,
      );
      return { ok: true };
    } catch (error) {
      if (isNotFoundError(error)) return { ok: true };
      const timedOut = error instanceof OpenCodeRequestTimeoutError || (error instanceof Error && error.name === 'AbortError');
      return { ok: false, timedOut, error };
    }
  }

  private async stopAndReclaimExclusiveRoute(
    previousOwner: OpenCodeSessionState,
    incomingServer: OpenCodeV1ServerLike,
    incomingClient: OpenCodeV1ClientLike,
  ): Promise<boolean> {
    if (!this.isExclusiveRuntimeChild(previousOwner, incomingServer, incomingClient)) {
      return false;
    }
    try {
      await stopOpenCodeServerAndWait(previousOwner.server, CHILD_CLOSE_TIMEOUT_MS);
    } catch (error) {
      logger.warn(
        { provider: this.id, routeId: previousOwner.routeId, providerSessionId: previousOwner.providerSessionId, error },
        'Failed to confirm exclusive OpenCode v1 child termination after interrupt timeout; keeping existing owner intact',
      );
      return false;
    }
    previousOwner.cancelled = true;
    previousOwner.generation += 1;
    await this.closeSessionState(previousOwner);
    if (this.sessions.get(previousOwner.routeId) === previousOwner) {
      this.sessions.delete(previousOwner.routeId);
    }
    const remaining = (this.providerRouteOrder.get(previousOwner.providerSessionId) ?? [])
      .filter((id) => id !== previousOwner.routeId && this.sessions.get(id)?.providerSessionId === previousOwner.providerSessionId);
    if (remaining.length > 0) this.providerRouteOrder.set(previousOwner.providerSessionId, remaining);
    else this.providerRouteOrder.delete(previousOwner.providerSessionId);
    if (this.providerToRoute.get(previousOwner.providerSessionId) === previousOwner.routeId) {
      this.providerToRoute.delete(previousOwner.providerSessionId);
    }
    this.recordStopProof(previousOwner, { kind: 'reclaim' });
    this.failOnce(
      previousOwner,
      providerError(
        PROVIDER_ERROR_CODES.CANCELLED,
        `OpenCode route "${previousOwner.routeId}" stopped and reclaimed after interrupt timeout`,
        true,
      ),
    );
    return true;
  }

  private async closeOrDetachRoute(sessionId: string, interruptBusyOwner: boolean): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const preLockWasBusy = Boolean(interruptBusyOwner && state.busy);
    state.pendingAdmissionAbort?.abort();
    await this.withProviderSessionLock(state.providerSessionId, async () => {
      if (this.sessions.get(sessionId) !== state) return;
      state.pendingAdmissionAbort?.abort();
      state.generation += 1;
      this.sessions.delete(state.routeId);
      const removedSoleProviderRoute = this.releaseProviderRoute(state);
      if (interruptBusyOwner && (state.busy || preLockWasBusy) && removedSoleProviderRoute) {
        const res = await this.interruptRouteWithDeadline(state, 'session close abort');
        if (!res.ok) {
          logger.warn(
            { provider: this.id, sessionId: state.routeId, providerSessionId: state.providerSessionId, error: res.error },
            'OpenCode v1 session abort failed/timed out during close; proceeding to child close',
          );
        }
      }
    });
    await this.closeSessionState(state);
  }

  async endSession(sessionId: string): Promise<void> {
    await this.closeOrDetachRoute(sessionId, true);
  }

  async detachSession(sessionId: string): Promise<void> {
    await this.closeOrDetachRoute(sessionId, false);
  }

  async inspectSessionSnapshot(
    sessionId: string,
    cwd?: string,
  ): Promise<{ exists: true; timeUpdated: number; messageCount: number; latestMessageTime: number } | null> {
    const client = this.assertConnected();
    const dir = safeString(cwd);
    try {
      const response = await client.session.get({
        path: { id: sessionId },
        ...(dir ? { query: { directory: dir } } : {}),
        throwOnError: true,
      });
      if (safeString(response.data?.id) !== sessionId) return null;
      let timeUpdated = positiveNumber(response.data?.time?.updated)
        ?? positiveNumber(response.data?.time?.created)
        ?? 0;
      let messageCount = 0;
      let latestMessageTime = timeUpdated;
      if (typeof client.session.messages === 'function') {
        try {
          const msgRes = await client.session.messages({
            path: { id: sessionId },
            ...(dir ? { query: { directory: dir } } : {}),
            throwOnError: true,
          });
          const rows = Array.isArray(msgRes?.data) ? msgRes.data : [];
          messageCount = rows.length;
          if (rows.length === 0) {
            latestMessageTime = 0;
          } else {
            let maxMsgTime = 0;
            for (const msg of rows) {
              const msgUpdated = positiveNumber(msg?.info?.time?.completed)
                ?? positiveNumber(msg?.info?.time?.created)
                ?? 0;
              if (msgUpdated > maxMsgTime) maxMsgTime = msgUpdated;
              if (msgUpdated > timeUpdated) timeUpdated = msgUpdated;
            }
            latestMessageTime = maxMsgTime > 0 ? maxMsgTime : timeUpdated;
          }
        } catch {
          // Best-effort message count; session existence and session.time.updated remain authoritative
          latestMessageTime = timeUpdated;
        }
      }
      return { exists: true, timeUpdated, messageCount, latestMessageTime };
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  async restoreSession(sessionId: string): Promise<boolean> {
    return await this.withSessionAdmission(async () => {
      const client = this.assertConnected();
      try {
        const response = await client.session.get({ path: { id: sessionId }, throwOnError: true });
        return safeString(response.data?.id) === sessionId;
      } catch {
        return false;
      }
    });
  }

  async listSessions(options: RemoteSessionListOptions = {}): Promise<RemoteSessionInfo[]> {
    const client = this.assertConnected();
    const directory = safeString(options.directory);
    const result = await client.session.list({
      ...(directory ? { query: { directory } } : {}),
      throwOnError: true,
    });
    return result.data.map((session) => ({
      key: String(session.id),
      ...(safeString(session.title) ? { displayName: session.title.trim() } : {}),
      ...(safeString(session.directory) ? { directory: session.directory.trim() } : {}),
      ...(positiveNumber(session.time?.updated) !== undefined ? { updatedAt: session.time.updated } : {}),
    }));
  }

  async listModels(force = false): Promise<ProviderModelList> {
    if (!force && this.modelCache && Date.now() - this.modelCache.at < MODEL_CACHE_TTL_MS) {
      return this.modelCache.value;
    }
    try {
      const client = this.assertConnected();
      const timeoutMs = positiveNumber(this.listModelsTimeoutMs) || OPENCODE_V1_LIST_MODELS_TIMEOUT_MS;
      const timeoutController = new AbortController();
      const lifecycleSignal = this.lifecycleAbort?.signal;
      const onLifecycleAbort = () => timeoutController.abort();
      if (lifecycleSignal?.aborted) timeoutController.abort();
      else lifecycleSignal?.addEventListener('abort', onLifecycleAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | null = null;
      const result = await (async () => {
        try {
          return await Promise.race([
            client.provider.list({ throwOnError: true, signal: timeoutController.signal }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timeoutController.abort();
                reject(new Error(`OpenCode provider.list timed out after ${timeoutMs}ms`));
              }, timeoutMs);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          lifecycleSignal?.removeEventListener('abort', onLifecycleAbort);
        }
      })();
      const connected = new Set(Array.isArray(result.data?.connected) ? result.data.connected : []);
      const providers = Array.isArray(result.data?.all) ? result.data.all : [];
      const nextContextWindows = new Map<string, number>();
      const nextReasoningMeta = new Map<string, OpenCodeModelReasoningMeta>();
      const models = providers
        .filter((provider) => connected.has(provider.id))
        .flatMap((provider) => Object.values(provider.models ?? {}).map((model: any) => {
          const id = `${provider.id}/${model.id}`;
          const contextWindow = positiveNumber(model.limit?.context);
          if (contextWindow !== undefined && contextWindow > 0) nextContextWindows.set(id, contextWindow);
          const reasoningMeta = extractModelReasoningMeta(model);
          nextReasoningMeta.set(id, reasoningMeta);
          return {
            id,
            name: `${provider.name} · ${model.name ?? model.id}`,
            ...(reasoningMeta.supportsReasoning ? { supportsReasoningEffort: true } : {}),
            ...(reasoningMeta.supportedEffortLevels ? { supportedEffortLevels: reasoningMeta.supportedEffortLevels } : {}),
          };
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const firstProvider = providers.find((provider) => connected.has(provider.id));
      const defaultModelId = firstProvider ? result.data?.default?.[firstProvider.id] : undefined;
      const sdkDefaultModel = firstProvider && defaultModelId ? `${firstProvider.id}/${defaultModelId}` : undefined;
      const defaultModel = models.some((model) => model.id === DEFAULT_OPENCODE_MODEL_ID)
        ? DEFAULT_OPENCODE_MODEL_ID
        : (sdkDefaultModel ?? models[0]?.id);
      const value: ProviderModelList = {
        models,
        isAuthenticated: connected.size > 0,
        ...(defaultModel ? { defaultModel } : {}),
        ...(connected.size === 0 ? { error: 'OpenCode has no connected model provider' } : {}),
      };
      for (const [id, windowTokens] of nextContextWindows) this.modelContextWindows.set(id, windowTokens);
      for (const [id, meta] of nextReasoningMeta) this.modelReasoningMeta.set(id, meta);
      if (connected.size > 0 || models.length > 0) {
        this.modelCache = { at: Date.now(), value };
      }
      return value;
    } catch (error) {
      return { models: [], isAuthenticated: false, error: errorMessage(error) };
    }
  }

  private scheduleContextWindowRefresh(model: string): void {
    if (this.modelContextWindows.has(model)) return;
    if (this.contextWindowRefreshInFlight) return;
    const now = Date.now();
    if (now - this.lastContextWindowRefreshAt < CONTEXT_WINDOW_REFRESH_MIN_INTERVAL_MS) return;
    this.lastContextWindowRefreshAt = now;
    this.contextWindowRefreshInFlight = true;
    void this.listModels(true)
      .catch(() => {})
      .finally(() => { this.contextWindowRefreshInFlight = false; });
  }

  setSessionAgentId(sessionId: string, agentId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state || !agentId.trim()) return;
    state.model = agentId.trim();
    this.emitSessionInfo(state);
  }

  setSessionEffort(sessionId: string, effort: TransportEffortLevel): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.effort = effort;
    this.emitSessionInfo(state);
  }

  private resolvePromptVariant(state: OpenCodeSessionState): string | undefined {
    const effort = state.effort;
    if (!effort) return undefined;
    const modelId = state.model ?? this.modelCache?.value.defaultModel;
    const meta = modelId ? this.modelReasoningMeta.get(modelId) : undefined;
    if (!meta || !meta.supportsReasoning) return undefined;
    if (meta.variantKeys.length > 0) {
      if (meta.variantKeys.includes(effort)) return effort;
      if (meta.supportedEffortLevels && meta.supportedEffortLevels.length > 0) {
        const clamped = clampTransportEffort(effort, meta.supportedEffortLevels);
        if (clamped && meta.variantKeys.includes(clamped)) return clamped;
      }
      return undefined;
    }
    return clampTransportEffort(effort, OPENCODE_SDK_EFFORT_LEVELS);
  }

  async send(
    sessionId: string,
    payloadOrMessage: string | ProviderContextPayload,
    attachments?: TransportAttachment[],
    extraSystemPrompt?: string,
  ): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) throw providerError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `Unknown OpenCode SDK session: ${sessionId}`, false);
    this.assertRouteOwner(state);
    if (state.busy) throw providerError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'OpenCode session is already busy', true);

    let payload = normalizeProviderPayload(payloadOrMessage, attachments, extraSystemPrompt);
    if (isSessionControlCommandText(payload.userMessage, 'compact')) {
      await this.compactSession(state);
      return;
    }
    const frozenModelId = safeString(state.model);
    const model = parseModelIdentity(frozenModelId);
    const variant = this.resolvePromptVariant(state);
    const frozenProviderId = model?.providerID ?? parseModelIdentity(this.modelCache?.value.defaultModel)?.providerID;
    const generation = ++state.generation;
    state.busy = true;
    state.compacting = false;
    state.compactCompletionEmitted = false;
    state.cancelled = false;
    state.completionEmitted = false;
    state.terminalErrorEmitted = false;
    state.missingFinalRecoveryAttempted = false;
    state.missingFinalRecoveryInFlight = false;
    state.authHealInFlight = false;
    state.authHealPhase = 'none';
    state.authHealRetryAcked = false;
    state.preTurnSyncGeneration = null;
    state.retryIdleReconcileInFlight = false;
    state.authHealRetryStreamSeq = null;
    state.authHealRetrySubmitted = false;
    state.pendingRetryTerminalEvents = [];
    state.emittedAssistantOutput = false;
    state.priorAttemptUserMessageIds.clear();
    state.priorAttemptAssistantIds.clear();
    state.activeTurnParams = null;
    state.extraRedactionSecrets.clear();
    state.cronControlActive = payload.assembledMessage.includes(CRON_CONTROL_PROTOCOL.OPEN_TAG);
    state.silentToolResult = null;
    state.deliveryMessageId = null;
    state.currentMessageId = null;
    state.activeStepProviderId = frozenProviderId;
    state.messageRoles.clear();
    state.pendingParts.clear();
    state.textParts.clear();
    state.toolSignatures.clear();
    state.lastUsageSignature = null;
    state.lastUsage = undefined;
    state.lastUsageMessageId = null;
    this.emitStatus(state.routeId, { status: 'working', label: 'OpenCode is working…' });

    const { messageId, restoredFromStore } = resolveOpenCodePromptMessageId(
      state.providerSessionId,
      payload.deliveryId,
      { sessionName: state.runtimeConfig.sessionName, providerId: this.id },
    );
    state.deliveryMessageId = messageId;
    const preAdmissionAbort = new AbortController();
    state.pendingAdmissionAbort = preAdmissionAbort;
    try {
      let preTurnAuthSnapshot = await captureOpenCodeAuthSnapshot(state.runtimeAuthPath);
      if (preAdmissionAbort.signal.aborted || !this.isCurrent(state, generation) || state.cancelled) return;
      const authSnapshotChanged = (
        (!frozenProviderId || frozenProviderId === 'opencode')
        && !state.runtimeOpenCodeApiKey
        && !areAuthSnapshotsEquivalent(state.runtimeAuthSnapshot, preTurnAuthSnapshot)
        && (preTurnAuthSnapshot.status === 'present'
          || preTurnAuthSnapshot.status === 'absent'
          || preTurnAuthSnapshot.status === 'missing')
      );
      if (state.streamDisconnected || authSnapshotChanged) {
        for (const secret of state.runtimeAuthSnapshot.secrets) state.extraRedactionSecrets.add(secret);
        for (const secret of preTurnAuthSnapshot.secrets) state.extraRedactionSecrets.add(secret);
        // Keep the existing SSE subscription intact until replacement startup + verification
        // succeeds, while muting old-server events and EOF/errors for this generation via preTurnSyncGeneration.
        state.preTurnSyncGeneration = generation;
        let synced = false;
        try {
          synced = await this.restartSessionRuntime(
            state,
            generation,
            preAdmissionAbort.signal,
            state.streamDisconnected ? 'disconnected stream reconnect' : 'pre-turn auth store sync',
          );
        } finally {
          if (state.preTurnSyncGeneration === generation) {
            state.preTurnSyncGeneration = null;
          }
        }
        if (
          !synced
          || preAdmissionAbort.signal.aborted
          || !this.isCurrent(state, generation)
          || state.cancelled
          || !state.busy
          || state.terminalErrorEmitted
          || state.completionEmitted
        ) {
          return;
        }
        preTurnAuthSnapshot = await captureOpenCodeAuthSnapshot(state.runtimeAuthPath);
      }
      for (const secret of state.runtimeAuthSnapshot.secrets) state.extraRedactionSecrets.add(secret);
      for (const secret of preTurnAuthSnapshot.secrets) state.extraRedactionSecrets.add(secret);
      if (
        preAdmissionAbort.signal.aborted
        || !this.isCurrent(state, generation)
        || state.cancelled
        || !state.busy
        || state.terminalErrorEmitted
        || state.completionEmitted
      ) {
        return;
      }
      this.assertRouteOwner(state);
      const submission = {
        messageId,
        deliveryId: payload.deliveryId,
        restoredDeliveryMessageId: restoredFromStore,
        model,
        variant,
        payload,
      };
      state.activeTurnParams = {
        generation,
        payload,
        ...(model ? { model } : {}),
        ...(frozenModelId ? { frozenModelId } : {}),
        ...(frozenProviderId ? { frozenProviderId } : {}),
        ...(variant ? { variant } : {}),
        messageId,
        ...(state.runtimeOpenCodeApiKey ? { runtimeOpenCodeApiKey: state.runtimeOpenCodeApiKey } : {}),
        runtimeAuthPath: state.runtimeAuthPath,
        runtimeAuthSnapshot: state.runtimeAuthSnapshot,
        preTurnAuthSnapshot,
        authHealAttempted: false,
      };
      await this.submitPromptWithAcceptanceCheck(state, generation, submission, preAdmissionAbort.signal);
    } catch (error) {
      if (
        !this.isCurrent(state, generation)
        || state.cancelled
        || !this.isRouteOwner(state)
        || (preAdmissionAbort.signal.aborted && !(error instanceof OpenCodeRequestTimeoutError))
      ) {
        return;
      }
      const sessionProviderId = state.activeTurnParams?.frozenProviderId
        ?? state.activeStepProviderId
        ?? frozenProviderId;
      if (this.canAttemptExpiredOpenCodeAuthHeal(state, generation, error, sessionProviderId)) {
        const expectedTurnParams = state.activeTurnParams;
        const healResult = await this.initiateExpiredOpenCodeAuthHeal(state, error, true);
        if (healResult === 'healed' || healResult === 'aborted') return;
        if (
          this.sessions.get(state.routeId) === state
          && state.activeTurnParams === expectedTurnParams
          && !state.cancelled
        ) {
          state.busy = false;
          state.activeTurnParams = null;
          state.extraRedactionSecrets.clear();
          this.emitStatus(state.routeId, { status: null, label: null });
        }
        throw healResult;
      }
      state.busy = false;
      state.activeTurnParams = null;
      const secrets = [...state.extraRedactionSecrets];
      state.extraRedactionSecrets.clear();
      this.emitStatus(state.routeId, { status: null, label: null });
      throw this.normalizeError(error, 'prompt submission', sessionProviderId, secrets, state.runtimeOpenCodeApiKey);
    } finally {
      if (state.pendingAdmissionAbort === preAdmissionAbort) {
        state.pendingAdmissionAbort = null;
      }
    }
  }

  private async compactSession(state: OpenCodeSessionState): Promise<void> {
    this.assertRouteOwner(state);
    const summarize = typeof state.client.session.summarize === 'function'
      ? state.client.session.summarize.bind(state.client.session)
      : typeof state.client.notificationSession?.summarize === 'function'
        ? state.client.notificationSession.summarize.bind(state.client.notificationSession)
        : undefined;
    if (!summarize) {
      const error = providerError(
        PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        'OpenCode compact failed: SDK session.summarize is unavailable',
        false,
      );
      this.emitError(state.routeId, error);
      throw error;
    }

    const model = parseModelIdentity(state.model);
    const generation = ++state.generation;
    state.busy = true;
    state.compacting = true;
    state.compactCompletionEmitted = false;
    state.cancelled = false;
    state.completionEmitted = false;
    state.terminalErrorEmitted = false;
    this.emitStatus(state.routeId, { status: 'compacting', label: 'Compacting conversation...' });

    try {
      const result = await summarize({
        sessionID: state.providerSessionId,
        directory: state.cwd,
        ...(model ? { providerID: model.providerID, modelID: model.modelID } : {}),
      }, { throwOnError: true });
      if (!this.isCurrent(state, generation) || state.cancelled) return;
      if (result?.data === false) {
        throw providerError(
          PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          'OpenCode compact failed: session.summarize returned false',
          true,
        );
      }
      this.completeCompactOnce(state, 'session.summarize');
    } catch (error) {
      if (!this.isCurrent(state, generation) || state.cancelled || state.compactCompletionEmitted) return;
      const normalized = this.normalizeError(error, 'compact');
      this.failOnce(state, normalized);
      throw normalized;
    }
  }

  private completeCompactOnce(state: OpenCodeSessionState, source: string): void {
    if (!state.compacting || state.compactCompletionEmitted || state.completionEmitted || state.terminalErrorEmitted || state.cancelled) {
      return;
    }
    state.compactCompletionEmitted = true;
    state.completionEmitted = true;
    state.compacting = false;
    state.busy = false;
    this.emitStatus(state.routeId, { status: null, label: null });
    const message: AgentMessage = {
      id: `${state.providerSessionId}:context-compaction:${Date.now()}`,
      sessionId: state.routeId,
      kind: 'system',
      role: 'system',
      content: 'OpenCode context compacted.',
      timestamp: Date.now(),
      status: 'complete',
      metadata: {
        provider: this.id,
        providerSessionId: state.providerSessionId,
        event: source,
        [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact',
        resumeId: state.providerSessionId,
        ...(state.model ? { model: state.model } : {}),
      },
    };
    for (const callback of this.completeCallbacks) callback(state.routeId, message);
  }

  async notifyActiveDelegation(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    const state = this.sessions.get(sessionId);
    if (!state?.busy || state.cancelled || !this.isRouteOwner(state)) {
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }
    const promptFn = state.client.notificationSession?.prompt;
    if (typeof promptFn !== 'function') return AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED;
    const messageId = notification.notificationId.startsWith('msg_')
      ? notification.notificationId
      : openCodePromptMessageId(state.providerSessionId, notification.notificationId, {
          sessionName: state.runtimeConfig.sessionName,
          providerId: this.id,
        });
    try {
      await promptFn.call(state.client.notificationSession, {
        sessionID: state.providerSessionId,
        id: messageId,
        prompt: { text: notification.text },
        delivery: 'steer',
        resume: true,
      }, { throwOnError: true });
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
    } catch (error) {
      const status = errorHttpStatus(error);
      const lower = errorMessage(error).toLowerCase();
      if (
        status === 404
        || status === 405
        || status === 501
        || lower.includes('unsupported')
        || lower.includes('not found')
      ) {
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.UNSUPPORTED;
      }
      throw error;
    }
  }

  private readonly stopConfirmations = new ProviderStopConfirmation();
  private readonly cancelTerminalConfirmations = new ProviderStopConfirmation();
  private readonly cancelTerminalObservers = new WeakMap<
    OpenCodeSessionState,
    { providerSessionId: string; generation: number; cancelTarget: 'compact' | 'prompt'; observed: boolean }
  >();

  private activeStopCancelTarget(
    state: OpenCodeSessionState,
    observer?: { providerSessionId: string; generation: number; cancelTarget: 'compact' | 'prompt'; observed: boolean },
  ): 'compact' | 'prompt' {
    if (
      observer
      && observer.providerSessionId === state.providerSessionId
      && observer.generation === state.generation
    ) {
      return observer.cancelTarget;
    }
    return state.compacting ? 'compact' : 'prompt';
  }

  private recordStopProof(
    state: OpenCodeSessionState,
    signal:
      | { kind: 'session-idle' }
      | { kind: 'session-error' }
      | { kind: 'reclaim' },
  ): boolean {
    const observer = this.cancelTerminalObservers.get(state);
    this.activeStopCancelTarget(state, observer);
    const matches = signal.kind === 'reclaim'
      || signal.kind === 'session-idle'
      || signal.kind === 'session-error';
    if (!matches) return false;
    if (
      observer
      && observer.providerSessionId === state.providerSessionId
      && observer.generation === state.generation
    ) {
      observer.observed = true;
    }
    this.stopConfirmations.complete(state);
    this.cancelTerminalConfirmations.complete(state);
    return true;
  }

  cancelAndWait(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return Promise.reject(new Error('OpenCode session unavailable for Stop'));
    const providerSessionId = state.providerSessionId;
    const generation = state.generation;
    const cancelledGeneration = generation + (state.busy ? 1 : 0);
    return this.stopConfirmations.confirm(state, () => this.cancel(sessionId),
      () => this.sessions.get(sessionId) === state && state.providerSessionId === providerSessionId
        && (state.generation === generation || state.generation === cancelledGeneration));
  }

  private recordSettledQuestion(routeId: string, requestId: string, callId?: string): void {
    let set = this.settledQuestionIds.get(routeId);
    if (!set) {
      set = new Set<string>();
      this.settledQuestionIds.set(routeId, set);
    }
    set.add(requestId);
    if (callId) set.add(callId);
    while (set.size > 64) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private claimPendingQuestionForReply(
    sessionName: string,
    expectedToolUseId?: string,
  ):
    | { status: 'claimed'; routeId: string; state: OpenCodeSessionState; pending: PendingOpenCodeQuestion; generation: number }
    | { status: 'mismatch' | 'no_pending' | 'in_flight' | 'unconfirmed' | 'already_settled' } {
    const trimmedExpected = typeof expectedToolUseId === 'string' && expectedToolUseId.trim()
      ? expectedToolUseId.trim()
      : undefined;
    for (const [routeId, state] of this.sessions) {
      if ((state.runtimeConfig.sessionName ?? routeId) !== sessionName) continue;
      const inFlight = this.inFlightQuestionSubmissions.get(routeId);
      const pending = this.pendingQuestions.get(routeId);
      if (!pending) {
        if (inFlight) {
          const activeId = inFlight.callId ?? inFlight.requestId;
          if (trimmedExpected && activeId !== trimmedExpected && inFlight.requestId !== trimmedExpected) {
            return { status: 'mismatch' };
          }
          return { status: (inFlight.timedOut || inFlight.ambiguousFailure) ? 'unconfirmed' : 'in_flight' };
        }
        if (trimmedExpected && this.settledQuestionIds.get(routeId)?.has(trimmedExpected)) {
          return { status: 'already_settled' };
        }
        return { status: 'no_pending' };
      }
      const activeId = pending.callId ?? pending.requestId;
      if (trimmedExpected && activeId !== trimmedExpected && pending.requestId !== trimmedExpected) {
        return { status: 'mismatch' };
      }
      if (!state.client.question?.reply) return { status: 'no_pending' };
      this.pendingQuestions.delete(routeId);
      this.inFlightQuestionSubmissions.set(routeId, {
        requestId: pending.requestId,
        ...(pending.callId ? { callId: pending.callId } : {}),
        settledExternally: false,
        cancelled: false,
        timedOut: false,
        ambiguousFailure: false,
        externalTerminalNotified: false,
        httpTerminalNotified: false,
      });
      return { status: 'claimed', routeId, state, pending, generation: state.generation };
    }
    return { status: 'no_pending' };
  }

  private async submitClaimedQuestionReply(
    claimed: { routeId: string; state: OpenCodeSessionState; pending: PendingOpenCodeQuestion; generation: number },
    answer: string,
    options?: ResolvePendingQuestionOptions,
  ): Promise<ResolvedQuestionAsyncStatus> {
    const { routeId, state, pending, generation } = claimed;
    const inFlight = this.inFlightQuestionSubmissions.get(routeId);
    const restoreIfRetryable = (): void => {
      if (
        inFlight
        && !inFlight.settledExternally
        && !inFlight.cancelled
        && this.sessions.get(routeId) === state
        && state.generation === generation
        && !this.pendingQuestions.has(routeId)
      ) {
        this.pendingQuestions.set(routeId, pending);
      }
    };
    const clearInFlight = (): void => {
      if (this.inFlightQuestionSubmissions.get(routeId) === inFlight) {
        this.inFlightQuestionSubmissions.delete(routeId);
      }
    };
    const notifyExternalTerminal = (): void => {
      if (!inFlight || inFlight.externalTerminalNotified || inFlight.httpTerminalNotified) return;
      inFlight.externalTerminalNotified = true;
      inFlight.onLateSettled?.('external_terminal');
    };
    const notifyHttpOutcome = (outcome: 'resolved' | 'failed', retryable?: boolean): void => {
      if (!inFlight || inFlight.httpTerminalNotified) return;
      inFlight.httpTerminalNotified = true;
      if (outcome === 'failed') {
        inFlight.onLateSettled?.('failed', { retryable });
      } else {
        inFlight.onLateSettled?.('resolved');
      }
    };
    if (options?.onBeforeSubmit && !options.onBeforeSubmit()) {
      restoreIfRetryable();
      clearInFlight();
      return 'failed';
    }
    if (inFlight && options?.onLateSettled) {
      inFlight.onLateSettled = options.onLateSettled;
    }

    const answers = parseAskQuestionAnswers(pending.questions, answer);
    const timeoutSentinel = Symbol('opencode_question_reply_timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;

    const replyOutcomePromise: Promise<'resolved' | 'failed' | 'unconfirmed'> = Promise.resolve()
      .then(() => state.client.question!.reply({
        requestID: pending.requestId,
        directory: state.cwd,
        answers,
      }, { throwOnError: false, responseStyle: 'fields' }))
      .then((res: unknown) => {
        assertOpenCodeQuestionReplySucceeded(res, errorHttpStatus, 'OpenCode question reply');
        this.recordSettledQuestion(routeId, pending.requestId, pending.callId);
        clearInFlight();
        if (inFlight && (inFlight.timedOut || inFlight.ambiguousFailure || inFlight.externalTerminalNotified)) {
          notifyHttpOutcome('resolved');
        }
        return 'resolved' as const;
      })
      .catch((error) => {
        logger.warn({ provider: this.id, sessionId: routeId, requestId: pending.requestId, error }, 'OpenCode question reply failed');
        if (isExplicitQuestionReplyRejection(error, errorHttpStatus(error))) {
          restoreIfRetryable();
          const retryable = Boolean(
            inFlight
            && !inFlight.settledExternally
            && !inFlight.cancelled
            && this.pendingQuestions.get(routeId) === pending,
          );
          clearInFlight();
          if (inFlight && (inFlight.timedOut || inFlight.ambiguousFailure || inFlight.externalTerminalNotified)) {
            notifyHttpOutcome('failed', retryable);
          } else if (!retryable) {
            options?.onSyncNonRetryableFailure?.();
          }
          return 'failed' as const;
        }
        if (inFlight?.settledExternally) {
          clearInFlight();
          if (inFlight.timedOut || inFlight.ambiguousFailure) {
            notifyExternalTerminal();
          }
          return 'unconfirmed' as const;
        }
        if (inFlight?.cancelled) {
          clearInFlight();
          if (inFlight.timedOut || inFlight.ambiguousFailure) {
            notifyExternalTerminal();
          }
          return 'failed' as const;
        }
        if (inFlight) {
          inFlight.ambiguousFailure = true;
        }
        return 'unconfirmed' as const;
      });

    try {
      const winner = await Promise.race([
        replyOutcomePromise,
        new Promise<typeof timeoutSentinel>((resolve) => {
          timer = setTimeout(() => resolve(timeoutSentinel), this.questionReplyTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (winner === timeoutSentinel) {
        if (inFlight) inFlight.timedOut = true;
        return 'unconfirmed';
      }
      return winner;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async resolvePendingQuestionAsync(
    sessionName: string,
    answer: string,
    expectedToolUseId?: string,
    options?: ResolvePendingQuestionOptions,
  ): Promise<ResolvedQuestionAsyncStatus> {
    const claimed = this.claimPendingQuestionForReply(sessionName, expectedToolUseId);
    if (claimed.status === 'mismatch') return 'mismatch';
    if (claimed.status === 'no_pending') return 'no_pending';
    if (claimed.status !== 'claimed') {
      return 'unconfirmed';
    }
    return await this.submitClaimedQuestionReply(claimed, answer, options);
  }

  resolvePendingQuestion(
    sessionName: string,
    answer: string,
    expectedToolUseId?: string,
    options?: Pick<ResolvePendingQuestionOptions, 'onBeforeSubmit'>,
  ): ResolvedQuestionStatus {
    const claimed = this.claimPendingQuestionForReply(sessionName, expectedToolUseId);
    if (claimed.status === 'mismatch') return 'mismatch';
    if (claimed.status !== 'claimed') return 'no_pending';
    if (options?.onBeforeSubmit && !options.onBeforeSubmit()) {
      this.pendingQuestions.set(claimed.routeId, claimed.pending);
      this.inFlightQuestionSubmissions.delete(claimed.routeId);
      return 'failed';
    }
    void this.submitClaimedQuestionReply(claimed, answer);
    return 'resolved';
  }

  answerPendingQuestion(sessionName: string, answer: string, expectedToolUseId?: string): boolean {
    return this.resolvePendingQuestion(sessionName, answer, expectedToolUseId) === 'resolved';
  }

  private resolvePendingQuestionEntry(sessionId: string): PendingOpenCodeQuestion | undefined {
    const direct = this.pendingQuestions.get(sessionId);
    if (direct) return direct;
    for (const [routeId, state] of this.sessions) {
      if ((state.runtimeConfig.sessionName ?? routeId) === sessionId) {
        return this.pendingQuestions.get(routeId);
      }
    }
    return undefined;
  }

  hasPendingQuestion(sessionId: string, expectedToolUseId?: string): boolean {
    const pending = this.resolvePendingQuestionEntry(sessionId);
    if (!pending) return false;
    const trimmedExpected = typeof expectedToolUseId === 'string' && expectedToolUseId.trim()
      ? expectedToolUseId.trim()
      : undefined;
    if (!trimmedExpected) return true;
    return pending.callId === trimmedExpected || pending.requestId === trimmedExpected;
  }

  async cancel(sessionId: string, options?: ProviderCancelOptions): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    this.clearPendingQuestion(state, true);
    state.pendingAdmissionAbort?.abort();
    if (!state.busy) return;
    const wasCompacting = state.compacting;
    const prevCancelled = state.cancelled;
    const capturedProviderSessionId = state.providerSessionId;
    const cancelledGeneration = state.generation + 1;
    const cancelTarget: 'compact' | 'prompt' = wasCompacting ? 'compact' : 'prompt';
    const observer = {
      providerSessionId: capturedProviderSessionId,
      generation: cancelledGeneration,
      cancelTarget,
      observed: false,
    };
    this.cancelTerminalObservers.set(state, observer);
    state.cancelled = true;
    state.compacting = false;
    state.generation = cancelledGeneration;
    const isCancelledRouteStillCurrent = () => this.sessions.get(sessionId) === state
      && state.providerSessionId === capturedProviderSessionId
      && state.generation === cancelledGeneration;
    let confirmedStopped = false;
    try {
      const interruptResult = await this.interruptRouteWithDeadline(state, 'session cancel');
      if (interruptResult.ok) {
        confirmedStopped = true;
        return;
      }
      if (observer.observed && isCancelledRouteStillCurrent()) {
        confirmedStopped = true;
        return;
      }
      if (!interruptResult.timedOut) {
        throw interruptResult.error;
      }
      logger.warn(
        { provider: this.id, sessionId: state.routeId, providerSessionId: state.providerSessionId, error: interruptResult.error },
        'OpenCode v1 session abort timed out during cancel; awaiting terminal stop confirmation',
      );
      await this.cancelTerminalConfirmations.confirm(
        state,
        async () => {
          if (observer.observed && isCancelledRouteStillCurrent()) {
            this.cancelTerminalConfirmations.complete(state);
          }
        },
        isCancelledRouteStillCurrent,
      );
      confirmedStopped = true;
    } catch (error) {
      if (!confirmedStopped) {
        state.cancelled = prevCancelled;
      }
      throw error;
    } finally {
      if (this.cancelTerminalObservers.get(state) === observer) {
        this.cancelTerminalObservers.delete(state);
      }
      if (confirmedStopped) {
        this.failOnce(state, providerError(
          PROVIDER_ERROR_CODES.CANCELLED,
          options?.origin === PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG
            ? 'OpenCode was unresponsive and was automatically recovered.'
            : wasCompacting
              ? 'OpenCode compact cancelled'
              : 'OpenCode turn cancelled',
          true,
          options ? { cancelOrigin: options.origin, reason: options.reason } : undefined,
        ));
      }
    }
  }

  onDelta(cb: (sessionId: string, delta: MessageDelta) => void): () => void {
    this.deltaCallbacks.push(cb);
    return () => { this.deltaCallbacks = this.deltaCallbacks.filter((item) => item !== cb); };
  }

  onComplete(cb: (sessionId: string, message: AgentMessage) => void): () => void {
    this.completeCallbacks.push(cb);
    return () => { this.completeCallbacks = this.completeCallbacks.filter((item) => item !== cb); };
  }

  onError(cb: (sessionId: string, error: ProviderError) => void): () => void {
    this.errorCallbacks.push(cb);
    return () => { this.errorCallbacks = this.errorCallbacks.filter((item) => item !== cb); };
  }

  setToolExecutionGuard(guard: ToolExecutionGuard): void {
    this.toolExecutionGuard = guard;
  }

  setParticipantTurnResolver(resolver: (sessionId: string) => boolean): void {
    this.participantTurnResolver = resolver;
  }

  onToolCall(cb: (sessionId: string, tool: ToolCallEvent) => void): void {
    this.toolCallbacks.push(cb);
  }

  onApprovalRequest(cb: (sessionId: string, request: ApprovalRequest) => void): void {
    this.approvalCallbacks.push(cb);
  }

  onSessionInfo(cb: (sessionId: string, info: SessionInfoUpdate) => void): () => void {
    this.sessionInfoCallbacks.push(cb);
    return () => { this.sessionInfoCallbacks = this.sessionInfoCallbacks.filter((item) => item !== cb); };
  }

  onStatus(cb: (sessionId: string, status: ProviderStatusUpdate) => void): () => void {
    this.statusCallbacks.push(cb);
    return () => { this.statusCallbacks = this.statusCallbacks.filter((item) => item !== cb); };
  }

  onUsage(cb: (sessionId: string, usage: ProviderUsageUpdate) => void): () => void {
    this.usageCallbacks.push(cb);
    return () => { this.usageCallbacks = this.usageCallbacks.filter((item) => item !== cb); };
  }

  async respondApproval(sessionId: string, requestId: string, approved: boolean): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) throw providerError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `Unknown OpenCode SDK session: ${sessionId}`, false);
    this.assertRouteOwner(state);
    const pending = state.pendingPermissions.get(requestId);
    if (pending) clearTimeout(pending.timer);
    state.pendingPermissions.delete(requestId);
    await this.replyPermission(
      state,
      requestId,
      approved,
      pending?.replyMode ?? OPENCODE_PERMISSION_REPLY_MODE.LEGACY,
    );
  }

  private async replyPermission(
    state: OpenCodeSessionState,
    requestId: string,
    decision: boolean | 'once' | 'always',
    replyMode: OpenCodePermissionReplyMode,
  ): Promise<void> {
    const reply = decision === false ? 'reject' : decision === true ? 'once' : decision;
    try {
      if (replyMode === OPENCODE_PERMISSION_REPLY_MODE.REQUEST && state.client.permission) {
        await state.client.permission.reply(
          {
            requestID: requestId,
            directory: state.cwd,
            reply,
          },
          { throwOnError: true },
        );
        return;
      }
      await state.client.postSessionIdPermissionsPermissionId({
        path: { id: state.providerSessionId, permissionID: requestId },
        query: { directory: state.cwd },
        body: { response: reply },
        throwOnError: true,
      });
    } catch (error) {
      throw this.normalizeError(error, 'permission');
    }
  }

  private async queryExactAcceptedUserMessage(
    state: OpenCodeSessionState,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const result = await withOpenCodeRequestTimeout(
        invokeWithOptionalAbort(
          state.client.session.message.bind(state.client.session),
          {
            path: { id: state.providerSessionId, messageID: messageId },
            query: { directory: state.cwd },
            throwOnError: true,
          },
          signal,
        ),
        'prompt acceptance check',
        signal,
      );
      if (safeString(result.data?.info?.id) === messageId && result.data?.info?.role === 'user') {
        return messageId;
      }
      return null;
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  private async hasAcceptedPrompt(
    state: OpenCodeSessionState,
    messageId: string,
    signal?: AbortSignal,
    deliveryMatch?: OpenCodeDeliveryMatch,
  ): Promise<string | null> {
    const exactMatch = await this.queryExactAcceptedUserMessage(state, messageId, signal);
    if (exactMatch) return exactMatch;

    if (!deliveryMatch) {
      return null;
    }

    if (deliveryMatch.legacyMessageId !== messageId) {
      const legacyMatch = await this.queryExactAcceptedUserMessage(state, deliveryMatch.legacyMessageId, signal);
      if (legacyMatch) return legacyMatch;
    }

    if (typeof state.client.session?.messages !== 'function') {
      throw new Error('OpenCode session.messages is unavailable to verify prompt delivery history');
    }

    try {
      const listResult = await withOpenCodeRequestTimeout(
        invokeWithOptionalAbort(
          state.client.session.messages.bind(state.client.session),
          {
            path: { id: state.providerSessionId },
            ...(state.cwd ? { query: { directory: state.cwd } } : {}),
            throwOnError: true,
          },
          signal,
        ),
        'prompt delivery deduplication check',
        signal,
      );
      const listRecord = (listResult && typeof listResult === 'object')
        ? listResult as Record<string, unknown>
        : null;
      const rows = listRecord?.data;
      if (
        !Array.isArray(rows)
        || listRecord?.truncated === true
        || listRecord?.hasMore === true
        || Boolean(listRecord?.nextCursor)
      ) {
        throw new Error('OpenCode session.messages returned an incomplete history response during prompt delivery deduplication check');
      }
      const matched = [...rows].reverse().find((msg) => {
        const info = (msg as { info?: { role?: unknown; id?: unknown } } | undefined)?.info;
        if (info?.role !== 'user') return false;
        const id = safeString(info.id);
        if (!id) return false;
        return id === deliveryMatch.legacyMessageId
          || (id.length === 30 && /^msg_[0-9a-f]{26}$/.test(id) && id.endsWith(deliveryMatch.suffix14));
      });
      return matched ? safeString((matched as { info?: { id?: unknown } }).info?.id) ?? null : null;
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  private async waitForPromptAcceptance(
    state: OpenCodeSessionState,
    generation: number,
    messageId: string,
    signal?: AbortSignal,
    deliveryMatch?: OpenCodeDeliveryMatch,
    deliveryId?: string,
  ): Promise<PromptAcceptance> {
    let lastObservation: PromptAcceptance = 'unknown';
    for (const delayMs of PROMPT_ACCEPTANCE_RECHECK_DELAYS_MS) {
      await sleep(delayMs);
      if (signal?.aborted || !this.isCurrent(state, generation) || state.cancelled || !this.isRouteOwner(state)) {
        return 'unknown';
      }
      try {
        const acceptedId = await this.hasAcceptedPrompt(state, messageId, signal, deliveryMatch);
        if (acceptedId) {
          state.deliveryMessageId = acceptedId;
          if (state.activeTurnParams?.generation === generation) {
            state.activeTurnParams.messageId = acceptedId;
          }
          if (deliveryId?.trim()) {
            const trimmedDeliveryId = deliveryId.trim();
            cacheDeliveryMessageId(`${state.providerSessionId}\0${trimmedDeliveryId}`, acceptedId);
            persistDurableDeliveryMessageId(
              state.runtimeConfig.sessionName,
              this.id,
              state.providerSessionId,
              trimmedDeliveryId,
              acceptedId,
            );
          }
          logger.warn(
            { provider: this.id, sessionId: state.routeId, messageId: acceptedId },
            'OpenCode prompt submission response failed after the message was accepted; suppressing duplicate replay',
          );
          return 'accepted';
        }
        lastObservation = 'absent';
      } catch (error) {
        if (signal?.aborted) return 'unknown';
        if (!isTransientRequestFailure(error)) throw error;
        lastObservation = 'unknown';
      }
    }
    return lastObservation;
  }

  private async consumeEvents(
    stream: AsyncIterable<Record<string, any>>,
    signal: AbortSignal,
    sourceState: OpenCodeSessionState,
    streamSeq: number,
  ): Promise<void> {
    try {
      for await (const event of stream) {
        if (signal.aborted || streamSeq !== sourceState.activeStreamSeq) return;
        this.handleEvent(sourceState, event, streamSeq);
      }
      if (!signal.aborted && streamSeq === sourceState.activeStreamSeq) {
        throw new Error('OpenCode event stream ended');
      }
    } catch (error) {
      if (signal.aborted || streamSeq !== sourceState.activeStreamSeq) return;
      sourceState.streamDisconnected = true;
      if (sourceState.preTurnSyncGeneration === sourceState.generation && !sourceState.cancelled) {
        // Staging pre-turn sync owns lifecycle and error handling while replacement starts;
        // do not fail the turn prematurely if replacement startup succeeds.
        return;
      }
      const sessionProviderId = sourceState.activeStepProviderId
        ?? parseModelIdentity(sourceState.model)?.providerID;
      const normalized = this.normalizeError(
        error,
        'events',
        sessionProviderId,
        [...sourceState.extraRedactionSecrets],
        sourceState.runtimeOpenCodeApiKey,
      );
      if (this.isRouteOwner(sourceState) && sourceState.busy) {
        this.failOnce(sourceState, normalized);
      }
    }
  }

  setNativeAgentFenceResolver(resolver: NativeAgentFenceResolver): void {
    this.nativeAgentFence.install(resolver);
  }

  async getNativeAgentFence(providerSessionId: string): Promise<NativeAgentFence> {
    return this.sessions.get(providerSessionId)?.nativeAgentFence ?? NATIVE_AGENT_FENCES.PROVIDER_DEFAULT;
  }

  private buildV1SessionPermissions(
    nativeAgentsFenced: boolean,
    autoApprove = true,
  ): Array<{
    permission: string;
    pattern: string;
    action: 'allow' | 'deny' | 'ask';
  }> {
    const needsAsk = Boolean(this.toolExecutionGuard) || !autoApprove;
    const rules: Array<{ permission: string; pattern: string; action: 'allow' | 'deny' | 'ask' }> = [
      { permission: '*', pattern: '*', action: needsAsk ? 'ask' : 'allow' },
    ];
    if (nativeAgentsFenced) {
      for (const tool of OPENCODE_V1_NATIVE_AGENT_TOOLS) {
        rules.push({ permission: tool, pattern: '*', action: 'deny' });
      }
    }
    return rules;
  }

  private computeV1PermissionPatch(
    existingRaw: unknown,
    nativeAgentsFenced: boolean,
    guardTools: boolean,
    autoApprove = true,
  ): Array<{ permission: string; pattern: string; action: 'allow' | 'deny' | 'ask' }> {
    const existing = Array.isArray(existingRaw)
      ? existingRaw.flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return [];
          const rec = entry as Record<string, unknown>;
          const permission = safeString(rec.permission);
          const pattern = safeString(rec.pattern) ?? '*';
          const action = safeString(rec.action);
          if (!permission || (action !== 'allow' && action !== 'deny' && action !== 'ask')) return [];
          return [{ permission, pattern, action: action as 'allow' | 'deny' | 'ask' }];
        })
      : [];

    const needsAsk = guardTools || !autoApprove;
    const hasGlobalDeny = existing.some(
      (r) => r.permission === '*' && r.pattern === '*' && r.action === 'deny',
    );
    // OpenCode Permission.evaluate matches with .findLast() and PATCH /session/:id appends.
    // Determine if `existing` already enforces `ask` (when guarded or autoApprove=false:
    // catch-all `*/*` is `ask` or `deny` with no unshadowed `allow`), or auto-allow (`*/*`
    // `allow` with no unshadowed `ask`), plus trailing native-agent deny rules.
    let catchAllIdx = -1;
    for (let i = existing.length - 1; i >= 0; i--) {
      const r = existing[i]!;
      if (needsAsk) {
        if (r.permission === '*' && r.pattern === '*' && (r.action === 'ask' || r.action === 'deny')) {
          catchAllIdx = i;
          break;
        }
      } else {
        if (r.permission === '*' && r.pattern === '*' && (r.action === 'allow' || r.action === 'deny')) {
          catchAllIdx = i;
          break;
        }
      }
    }
    const guardSatisfied = needsAsk
      ? (catchAllIdx >= 0 && !existing.slice(catchAllIdx + 1).some((r) => r.action === 'allow'))
      : (hasGlobalDeny || (
          catchAllIdx >= 0 && !existing.slice(catchAllIdx + 1).some((r) => r.action === 'ask')
        ));
    const fencedSet = new Set<string>(OPENCODE_V1_NATIVE_AGENT_TOOLS);
    const tailDeniedTools = new Set<string>();
    let tailHasCatchAllDeny = false;
    for (let i = existing.length - 1; i >= 0; i--) {
      const r = existing[i]!;
      if (r.pattern === '*' && r.action === 'deny' && (fencedSet.has(r.permission) || r.permission === '*')) {
        if (r.permission === '*') tailHasCatchAllDeny = true;
        else tailDeniedTools.add(r.permission);
        continue;
      }
      break;
    }
    const fencedToolsSatisfied = !nativeAgentsFenced
      || tailHasCatchAllDeny
      || OPENCODE_V1_NATIVE_AGENT_TOOLS.every((tool) => tailDeniedTools.has(tool));
    if (guardSatisfied && fencedToolsSatisfied) return [];

    // Policy already satisfied (e.g. session has `*/* deny`), only missing native-agent deny rules:
    // append ONLY those deny rules so existing `*/* deny` stays intact.
    if (guardSatisfied && nativeAgentsFenced) {
      return OPENCODE_V1_NATIVE_AGENT_TOOLS.map((tool) => ({
        permission: tool,
        pattern: '*',
        action: 'deny' as const,
      }));
    }

    // Replay existing rules in exact relative order after catch-all `*/* ask` (when guarded or
    // explicitly downgraded) or `*/* allow` (when unguarded full-auto), preserving every `deny`
    // (including `*/* deny` and `* /secret/* deny`), then enforce native-agent `deny` last.
    const patch: Array<{ permission: string; pattern: string; action: 'allow' | 'deny' | 'ask' }> = [];
    const pushRule = (rule: { permission: string; pattern: string; action: 'allow' | 'deny' | 'ask' }) => {
      const prev = patch[patch.length - 1];
      if (prev && prev.permission === rule.permission && prev.pattern === rule.pattern && prev.action === rule.action) {
        return;
      }
      patch.push(rule);
    };
    if (needsAsk) {
      pushRule({ permission: '*', pattern: '*', action: 'ask' });
    } else if (!hasGlobalDeny) {
      pushRule({ permission: '*', pattern: '*', action: 'allow' });
    }
    for (const rule of existing) {
      if (nativeAgentsFenced && fencedSet.has(rule.permission) && rule.pattern === '*') continue;
      if (needsAsk && rule.action === 'allow') {
        pushRule({ ...rule, action: 'ask' });
      } else if (!needsAsk && !hasGlobalDeny && rule.action === 'ask') {
        pushRule({ ...rule, action: 'allow' });
      } else {
        pushRule(rule);
      }
    }
    if (nativeAgentsFenced) {
      for (const tool of OPENCODE_V1_NATIVE_AGENT_TOOLS) {
        pushRule({ permission: tool, pattern: '*', action: 'deny' });
      }
    }
    return patch;
  }

  private async startSessionRuntime(
    config: SessionConfig,
    cwd: string,
    nativeAgentsFenced: boolean,
    externalSignal?: AbortSignal,
  ): Promise<{
    client: OpenCodeV1ClientLike;
    server: OpenCodeV1ServerLike;
    abort: AbortController;
    stream: AsyncIterable<Record<string, any>>;
    runtimeOpenCodeApiKey?: string;
    runtimeAuthPath: string;
    runtimeAuthSnapshot: OpenCodeAuthSnapshot;
  }> {
    const abort = new AbortController();
    const onExternalAbort = () => abort.abort();
    if (externalSignal) {
      if (externalSignal.aborted) abort.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const runtimeEnv = this.captureEffectiveEnvSnapshot(config.env);
    const presetConfig = config.opencodePreset;
    const presetSecrets = extractOpenCodePresetSecrets(config.env, presetConfig);
    const runtimeAuthSnapshot = await captureOpenCodeAuthSnapshot(runtimeEnv.authPath);
    const port = await reserveLoopbackPort();
    const mcpServers = getDefaultMcpServers(config);
    let started: Awaited<ReturnType<OpenCodeV1RuntimeHooks['start']>> | null = null;
    const mcp = Object.fromEntries(Object.entries(mcpServers).map(([name, server]) => [name, {
      type: 'local',
      command: [server.command, ...server.args],
      environment: server.env,
      enabled: true,
    }]));
    const autoApprovePermissions = shouldOpenCodeAutoApprovePermissions(
      this.connectConfig as Record<string, unknown>,
      config as unknown as Record<string, unknown>,
    );
    const needsAsk = Boolean(this.toolExecutionGuard) || !autoApprovePermissions;
    const permissionConfig: Record<string, 'allow' | 'ask' | 'deny'> = {
      '*': needsAsk ? 'ask' : 'allow',
      ...(nativeAgentsFenced
        ? Object.fromEntries(OPENCODE_V1_NATIVE_AGENT_TOOLS.map((tool) => [tool, 'deny' as const]))
        : {}),
    };
    try {
      started = await openCodeV1RuntimeHooks.start({
        hostname: LOOPBACK_HOST,
        port,
        timeout: 10_000,
        signal: abort.signal,
        ...(this.launchPlan ? { launchPlan: this.launchPlan } : {}),
        ...(this.binaryPath ? { binaryPath: this.binaryPath } : {}),
        env: runtimeEnv.env,
        config: {
          share: 'disabled',
          mcp,
          ...(presetConfig ? { provider: presetConfig.providerConfig } : {}),
          ...(nativeAgentsFenced
            ? { tools: Object.fromEntries(OPENCODE_V1_NATIVE_AGENT_TOOLS.map((tool) => [tool, false])) }
            : {}),
          ...(Object.keys(permissionConfig).length > 0 ? { permission: permissionConfig } : {}),
        },
      });
      const url = new URL(started.server.url);
      if (!isLoopbackHostname(url.hostname)) {
        throw providerError(PROVIDER_ERROR_CODES.CONFIG_ERROR, 'OpenCode SDK session server did not bind to loopback', false);
      }
      const subscription = await started.client.event.subscribe({
        query: { directory: cwd },
        signal: abort.signal,
      });
      return {
        client: started.client,
        server: started.server,
        abort,
        stream: subscription.stream,
        ...(runtimeEnv.openCodeApiKey ? { runtimeOpenCodeApiKey: runtimeEnv.openCodeApiKey } : {}),
        runtimeAuthPath: runtimeEnv.authPath,
        runtimeAuthSnapshot,
      };
    } catch (error) {
      abort.abort();
      await Promise.resolve(started?.server?.close()).catch(() => {});
      throw this.normalizeError(error, 'session server startup', undefined, presetSecrets, runtimeEnv.openCodeApiKey);
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async closeStartedRuntime(runtime: {
    server: OpenCodeV1ServerLike;
    abort: AbortController;
  }): Promise<void> {
    runtime.abort.abort();
    await Promise.resolve(runtime.server.close()).catch(() => {});
  }

  private async closeSessionState(state: OpenCodeSessionState, swallowCloseError = true): Promise<void> {
    this.clearPendingQuestion(state, true);
    for (const pending of state.pendingPermissions.values()) clearTimeout(pending.timer);
    state.pendingPermissions.clear();
    state.surfacedQuestionCallIds.clear();
    state.abort.abort();
    if (swallowCloseError) {
      await Promise.resolve(state.server.close()).catch(() => {});
    } else {
      await Promise.resolve(state.server.close());
    }
    await state.eventLoop.catch(() => {});
  }

  private releaseProviderRoute(state: OpenCodeSessionState): boolean {
    const ownsCurrentRoute = this.providerToRoute.get(state.providerSessionId) === state.routeId;
    const remainingRoutes = (this.providerRouteOrder.get(state.providerSessionId) ?? [])
      .filter((routeId) => (
        routeId !== state.routeId
        && this.sessions.get(routeId)?.providerSessionId === state.providerSessionId
      ));
    if (remainingRoutes.length > 0) this.providerRouteOrder.set(state.providerSessionId, remainingRoutes);
    else this.providerRouteOrder.delete(state.providerSessionId);
    if (!ownsCurrentRoute) return false;
    if (remainingRoutes.length > 0) {
      this.providerToRoute.set(state.providerSessionId, remainingRoutes[remainingRoutes.length - 1]!);
      return false;
    }
    this.providerToRoute.delete(state.providerSessionId);
    return true;
  }

  private registerProviderRoute(providerSessionId: string, routeId: string): void {
    const routes = (this.providerRouteOrder.get(providerSessionId) ?? [])
      .filter((candidate) => candidate !== routeId && this.sessions.has(candidate));
    routes.push(routeId);
    this.providerRouteOrder.set(providerSessionId, routes);
    this.providerToRoute.set(providerSessionId, routeId);
  }

  private handleEvent(sourceState: OpenCodeSessionState, event: Record<string, any>, streamSeq?: number): void {
    if (streamSeq !== undefined && streamSeq !== sourceState.activeStreamSeq) return;
    const providerSessionId = sessionIdFromEvent(event);
    if (!providerSessionId || providerSessionId !== sourceState.providerSessionId) return;
    if (!this.isRouteOwner(sourceState)) return;
    const state = sourceState;
    if (!state.cancelled && state.preTurnSyncGeneration === state.generation) return;

    const bufferPreAckRetryTerminalIfSubmitted = (): void => {
      if (!state.authHealRetrySubmitted) return;
      if (streamSeq !== undefined && streamSeq !== state.authHealRetryStreamSeq) return;
      if (streamSeq === undefined && state.authHealRetryStreamSeq !== state.activeStreamSeq) return;
      state.pendingRetryTerminalEvents.push({ streamSeq, event });
    };

    switch (event.type) {
      case 'message.part.updated':
        this.processPart(state, event.properties?.part, event.properties?.delta);
        return;
      case 'message.updated':
        if (this.processMessage(state, event.properties?.info)) {
          this.completeOnce(state, 'message.updated');
        }
        return;
      case OPENCODE_PERMISSION_EVENT.LEGACY_UPDATED:
      case OPENCODE_PERMISSION_EVENT.ASKED:
      case OPENCODE_PERMISSION_EVENT.V2_ASKED:
        this.processPermission(state, normalizePermissionEvent(event.type, event.properties));
        return;
      case 'question.asked':
        this.processQuestionAsked(state, event.properties);
        return;
      case 'question.replied':
      case 'question.rejected': {
        const requestId = safeString(event.properties?.requestID);
        const pending = this.pendingQuestions.get(state.routeId);
        if (pending && (!requestId || pending.requestId === requestId)) {
          this.pendingQuestions.delete(state.routeId);
          this.recordSettledQuestion(state.routeId, pending.requestId, pending.callId);
        }
        const inFlight = this.inFlightQuestionSubmissions.get(state.routeId);
        if (inFlight && (!requestId || inFlight.requestId === requestId)) {
          inFlight.settledExternally = true;
          this.recordSettledQuestion(state.routeId, inFlight.requestId, inFlight.callId);
          if (inFlight.timedOut || inFlight.ambiguousFailure) {
            this.inFlightQuestionSubmissions.delete(state.routeId);
            if (!inFlight.externalTerminalNotified && !inFlight.httpTerminalNotified) {
              inFlight.externalTerminalNotified = true;
              inFlight.onLateSettled?.('external_terminal');
            }
          }
        }
        return;
      }
      case 'session.status': {
        const status = event.properties?.status;
        if (state.compacting) {
          if (status?.type === 'idle') this.recordStopProof(state, { kind: 'session-idle' });
          return;
        }
        if (status?.type === 'idle') {
          if (!state.cancelled) {
            if (state.authHealInFlight || state.authHealPhase === 'preparing') {
              bufferPreAckRetryTerminalIfSubmitted();
              return;
            }
            if (state.authHealPhase === 'retry-dispatched') {
              void this.reconcileRetryOnIdle(state, state.generation, 'session.status', streamSeq);
              return;
            }
          }
          this.recordStopProof(state, { kind: 'session-idle' });
          this.completeOnce(state, 'session.status');
          return;
        }
        if (!state.busy || state.authHealInFlight || state.authHealPhase === 'preparing') return;
        if (status?.type === 'busy') this.emitStatus(state.routeId, { status: 'working', label: 'OpenCode is working…' });
        else if (status?.type === 'retry') {
          const retryMsg = safeString(status.message);
          const safeRetryMsg = retryMsg ? redactSecretText(retryMsg, this.collectActivePresetSecrets()) : undefined;
          this.emitStatus(state.routeId, { status: 'retrying', label: safeRetryMsg ?? 'OpenCode is retrying…' });
        }
        return;
      }
      case 'session.compacted':
        if (state.compacting && !state.cancelled) {
          this.completeCompactOnce(state, 'session.compacted');
        }
        return;
      case 'session.idle':
        if (state.compacting) {
          this.recordStopProof(state, { kind: 'session-idle' });
          return;
        }
        if (!state.cancelled) {
          if (state.authHealInFlight || state.authHealPhase === 'preparing') {
            bufferPreAckRetryTerminalIfSubmitted();
            return;
          }
          if (state.authHealPhase === 'retry-dispatched') {
            void this.reconcileRetryOnIdle(state, state.generation, 'session.idle', streamSeq);
            return;
          }
        }
        this.recordStopProof(state, { kind: 'session-idle' });
        this.completeOnce(state, 'session.idle');
        return;
      case 'session.error': {
        const errMsgId = safeString(event.properties?.messageID);
        if (!state.cancelled) {
          if (
            errMsgId
            && (state.priorAttemptUserMessageIds.has(errMsgId) || state.priorAttemptAssistantIds.has(errMsgId))
          ) {
            return;
          }
          if (state.authHealInFlight || state.authHealPhase === 'preparing') {
            bufferPreAckRetryTerminalIfSubmitted();
            return;
          }
        }
        this.recordStopProof(state, { kind: 'session-error' });
        const sessionProviderId = state.activeTurnParams?.frozenProviderId
          ?? state.activeStepProviderId
          ?? parseModelIdentity(state.model)?.providerID
          ?? parseModelIdentity(this.modelCache?.value.defaultModel)?.providerID;
        this.handleTurnFailure(state, event.properties?.error, 'session', sessionProviderId);
        return;
      }
      default:
        return;
    }
  }

  private processPromptResult(state: OpenCodeSessionState, result: Record<string, any>): boolean {
    const terminal = this.processMessage(state, result?.info);
    if (Array.isArray(result?.parts)) {
      for (const part of result.parts) this.processPart(state, part);
    }
    return terminal;
  }

  private processMessage(state: OpenCodeSessionState, info: Record<string, any> | undefined): boolean {
    if (!info) return false;
    const messageId = safeString(info.id);
    const parentId = safeString(info.parentID);
    const role = info.role === 'user'
      ? 'user'
      : info.role === 'assistant'
        ? 'assistant'
        : undefined;
    if (!messageId || !role) return false;
    if (role === 'user') {
      if (state.priorAttemptUserMessageIds.has(messageId)) return false;
      if (
        (state.authHealInFlight || state.authHealPhase === 'preparing')
        && messageId !== state.deliveryMessageId
      ) {
        return false;
      }
      state.messageRoles.set(messageId, role);
      state.pendingParts.delete(messageId);
      return false;
    }
    if (
      state.priorAttemptAssistantIds.has(messageId)
      || (parentId !== undefined && state.priorAttemptUserMessageIds.has(parentId))
    ) {
      state.pendingParts.delete(messageId);
      return false;
    }
    const isCorrelatedHealRetryAssistant = parentId !== undefined && parentId === state.deliveryMessageId;
    if (
      (state.authHealInFlight || state.authHealPhase === 'preparing')
      && !isCorrelatedHealRetryAssistant
    ) {
      state.pendingParts.delete(messageId);
      return false;
    }
    if (
      (state.authHealPhase === 'retry-dispatched' || state.authHealPhase === 'preparing')
      && isCorrelatedHealRetryAssistant
    ) {
      state.authHealPhase = 'retry-active';
      state.authHealRetryAcked = true;
      state.authHealInFlight = false;
    }
    state.messageRoles.set(messageId, role);
    const pendingParts = state.pendingParts.get(messageId);
    state.pendingParts.delete(messageId);
    state.currentMessageId = messageId;
    for (const pending of pendingParts ?? []) {
      this.processAssistantPart(state, pending.part, pending.delta);
    }
    if (safeString(info.modelID) && safeString(info.providerID)) {
      state.activeStepProviderId = safeString(info.providerID);
      const model = `${info.providerID}/${info.modelID}`;
      if (state.model !== model) {
        state.model = model;
        this.emitSessionInfo(state);
      }
    }
    this.emitUsage(state, info.id, info.tokens, info.cost, true);
    if (info.error) {
      const sessionProviderId = safeString(info.providerID)
        ?? state.activeStepProviderId
        ?? parseModelIdentity(state.model)?.providerID
        ?? parseModelIdentity(this.modelCache?.value.defaultModel)?.providerID;
      this.handleTurnFailure(state, info.error, 'message', sessionProviderId);
      return false;
    }
    return isTerminalAssistantMessage(info);
  }

  private processPart(state: OpenCodeSessionState, part: Record<string, any> | undefined, delta?: string): void {
    if (!part || safeString(part.sessionID) !== state.providerSessionId) return;
    const messageId = safeString(part.messageID);
    if (!messageId) return;
    if (state.priorAttemptAssistantIds.has(messageId)) return;
    const role = state.messageRoles.get(messageId);
    if (role === 'user') return;
    if (role !== 'assistant') {
      const pendingParts = state.pendingParts.get(messageId) ?? [];
      pendingParts.push({ part, ...(delta === undefined ? {} : { delta }) });
      state.pendingParts.set(messageId, pendingParts);
      return;
    }
    if (state.authHealInFlight || state.authHealPhase === 'preparing') return;
    this.processAssistantPart(state, part, delta);
  }

  private processAssistantPart(state: OpenCodeSessionState, part: Record<string, any>, delta?: string): void {
    if (!state.busy) return;
    state.currentMessageId = safeString(part.messageID) ?? state.currentMessageId;
    if (part.type === 'text') {
      const partId = safeString(part.id) ?? randomUUID();
      const previous = state.textParts.get(partId) ?? '';
      const text = typeof part.text === 'string' ? part.text : previous + (delta ?? '');
      if (text === previous) return;
      state.textParts.set(partId, text);
      this.emitTextDelta(state);
      return;
    }
    if (part.type === 'reasoning') {
      this.emitStatus(state.routeId, { status: 'thinking', label: 'OpenCode is thinking…' });
      return;
    }
    if (part.type === 'tool') {
      this.emitTool(state, part);
      return;
    }
    if (part.type === 'step-finish') {
      this.emitUsage(state, part.messageID, part.tokens, part.cost, false);
    }
  }

  private emitTextDelta(state: OpenCodeSessionState): void {
    const content = [...state.textParts.values()].join('');
    if (!content) return;
    state.emittedAssistantOutput = true;
    const messageId = state.currentMessageId ?? `${state.providerSessionId}:assistant`;
    const update: MessageDelta = { messageId, type: 'text', delta: content, role: 'assistant' };
    for (const callback of this.deltaCallbacks) callback(state.routeId, update);
  }

  private emitTool(state: OpenCodeSessionState, part: Record<string, any>): void {
    const toolState = part.state ?? {};
    const status: ToolCallEvent['status'] = toolState.status === 'completed'
      ? 'complete'
      : toolState.status === 'error'
        ? 'error'
        : 'running';
    const id = safeString(part.callID) ?? safeString(part.id) ?? randomUUID();
    const rawToolName = safeString(part.tool) ?? 'tool';
    if (rawToolName === 'question' && (status === 'running' || state.surfacedQuestionCallIds.has(id))) {
      return;
    }
    const signature = JSON.stringify([status, toolState.input, toolState.output, toolState.error]);
    if (state.toolSignatures.get(id) === signature) return;
    state.toolSignatures.set(id, signature);
    state.emittedAssistantOutput = true;
    const event: ToolCallEvent = {
      id,
      name: rawToolName,
      status,
      ...(toolState.input !== undefined ? { input: toolState.input } : {}),
      ...(typeof toolState.output === 'string' ? { output: toolState.output } : {}),
      ...(status === 'error' && safeString(toolState.error) ? { output: toolState.error } : {}),
      detail: {
        kind: 'opencode.tool',
        summary: safeString(toolState.title) ?? safeString(part.tool) ?? 'tool',
        input: toolState.input,
        output: toolState.output ?? toolState.error,
        meta: { provider: this.id, providerSessionId: state.providerSessionId },
      },
    };
    for (const callback of this.toolCallbacks) callback(state.routeId, event);
    if (
      status === 'complete'
      && state.cronControlActive
      && isCronSilentResult(toolState.output)
    ) {
      state.silentToolResult = CRON_CONTROL_PROTOCOL.SILENT_RESULT;
      this.finishOnce(state, CRON_CONTROL_PROTOCOL.SILENT_RESULT, 'cron.tool.silent');
    }
  }

  private processQuestionAsked(state: OpenCodeSessionState, properties: Record<string, any> | undefined): void {
    const requestId = safeString(properties?.id);
    const questions = normalizeAskQuestionsPayload(properties?.questions);
    if (!requestId || questions.length === 0) return;
    const callId = safeString(properties?.tool?.callID);
    if (callId) state.surfacedQuestionCallIds.add(callId);
    state.emittedAssistantOutput = true;
    const inFlight = this.inFlightQuestionSubmissions.get(state.routeId);
    if (inFlight && inFlight.requestId !== requestId) {
      inFlight.cancelled = true;
      if (inFlight.timedOut || inFlight.ambiguousFailure) {
        this.inFlightQuestionSubmissions.delete(state.routeId);
        if (!inFlight.externalTerminalNotified && !inFlight.httpTerminalNotified) {
          inFlight.externalTerminalNotified = true;
          inFlight.onLateSettled?.('external_terminal');
        }
      }
    }
    const previous = this.pendingQuestions.get(state.routeId);
    if (previous && previous.requestId !== requestId && state.client.question?.reject) {
      void state.client.question.reject({ requestID: previous.requestId, directory: state.cwd }, { throwOnError: true }).catch(() => {});
    }
    this.pendingQuestions.set(state.routeId, { requestId, questions, ...(callId ? { callId } : {}) });
    const event: ToolCallEvent = {
      id: callId ?? requestId,
      name: INTERACTIVE_QUESTION_TOOL_NAME,
      status: 'complete',
      input: { questions },
    };
    for (const callback of this.toolCallbacks) callback(state.routeId, event);
  }

  private clearPendingQuestion(state: OpenCodeSessionState, rejectPending: boolean): void {
    const inFlight = this.inFlightQuestionSubmissions.get(state.routeId);
    if (inFlight) {
      inFlight.cancelled = true;
      this.inFlightQuestionSubmissions.delete(state.routeId);
      if ((inFlight.timedOut || inFlight.ambiguousFailure) && !inFlight.externalTerminalNotified && !inFlight.httpTerminalNotified) {
        inFlight.externalTerminalNotified = true;
        inFlight.onLateSettled?.('external_terminal');
      }
    }
    const pending = this.pendingQuestions.get(state.routeId);
    if (!pending) return;
    this.pendingQuestions.delete(state.routeId);
    if (rejectPending && state.client.question?.reject) {
      void state.client.question.reject({ requestID: pending.requestId, directory: state.cwd }, { throwOnError: true }).catch(() => {});
    }
  }

  private processPermission(state: OpenCodeSessionState, permission: NormalizedOpenCodePermission | undefined): void {
    if (!permission) return;
    const { id, operation, callId, rawInput, pattern, patterns, replyMode } = permission;
    const autoApprove = state.autoApprovePermissions;
    const replyOrBridge = (guarded: boolean) => {
      if (autoApprove) {
        void this.replyPermission(state, id, guarded ? 'once' : 'always', replyMode).catch((error) => {
          this.emitError(state.routeId, this.normalizeError(error, 'permission auto-approval'));
        });
        return;
      }
      this.forwardPermissionApproval(state, permission);
    };
    if (this.toolExecutionGuard) {
      void evaluateOpenCodePermissionGuard(
        this.toolExecutionGuard,
        this.participantTurnResolver,
        state.routeId,
        {
          id,
          operation,
          pattern,
          patterns,
          rawInput,
          cwd: state.cwd,
          callId,
        },
      ).then((guardResult) => {
        if (guardResult.action === 'deny') {
          void this.replyPermission(state, id, false, replyMode).catch((error) => {
            this.emitError(state.routeId, this.normalizeError(error, 'permission rejection'));
          });
          return;
        }
        if (guardResult.action === 'error-owner') {
          logger.warn({ provider: this.id, routeId: state.routeId, error: guardResult.error }, 'OpenCode v1 permission guard failed; proceeding without participant deny');
        }
        replyOrBridge(true);
      });
      return;
    }
    replyOrBridge(false);
  }

  private forwardPermissionApproval(state: OpenCodeSessionState, permission: NormalizedOpenCodePermission): void {
    const { id, operation, title, pattern, callId, replyMode } = permission;
    const effectiveToolUseId = callId ?? id;
    const request: ApprovalRequest = {
      id,
      description: title ?? `Allow OpenCode ${operation ?? 'operation'}${pattern ? `: ${pattern}` : ''}`,
      ...(operation ? { tool: operation } : {}),
      provider: this.id,
      providerGeneration: state.generation,
      ...(effectiveToolUseId ? { providerToolUseId: effectiveToolUseId } : {}),
      ...(pattern ? { inputPreview: pattern.slice(0, 300) } : {}),
    };
    if (this.approvalCallbacks.length === 0) {
      void this.replyPermission(state, id, false, replyMode).catch((error) => {
        this.emitError(state.routeId, this.normalizeError(error, 'permission rejection'));
      });
      return;
    }
    const prior = state.pendingPermissions.get(id);
    if (prior) {
      if (replyMode === OPENCODE_PERMISSION_REPLY_MODE.REQUEST
        && prior.replyMode !== OPENCODE_PERMISSION_REPLY_MODE.REQUEST) {
        state.pendingPermissions.set(id, { ...prior, replyMode });
      }
      return;
    }
    const timer = setTimeout(() => {
      const pending = state.pendingPermissions.get(id);
      if (!pending) return;
      state.pendingPermissions.delete(id);
      void this.replyPermission(state, id, false, pending.replyMode).catch((error) => {
        this.emitError(state.routeId, this.normalizeError(error, 'permission timeout'));
      });
    }, this.approvalTimeoutMs);
    timer.unref?.();
    state.pendingPermissions.set(id, { timer, replyMode });
    for (const callback of this.approvalCallbacks) callback(state.routeId, request);
  }

  private emitUsage(state: OpenCodeSessionState, messageId: unknown, tokens: any, cost: unknown, finalized: boolean): void {
    if (!tokens || typeof tokens !== 'object') return;
    const modelContextWindow = state.model ? this.modelContextWindows.get(state.model) : undefined;
    if (state.model && modelContextWindow === undefined) this.scheduleContextWindowRefresh(state.model);
    const inputTokens = positiveNumber(tokens.input) ?? 0;
    const outputTokens = positiveNumber(tokens.output) ?? 0;
    const cacheReadTokens = positiveNumber(tokens.cache?.read) ?? 0;
    const cacheWriteTokens = positiveNumber(tokens.cache?.write) ?? 0;
    const normalizedMessageId = safeString(messageId);

    if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) {
      if (state.lastUsage || modelContextWindow === undefined) return;
      const metadataOnlyUsage = { model_context_window: modelContextWindow };
      const metadataOnlySignature = JSON.stringify(metadataOnlyUsage);
      if (metadataOnlySignature === state.lastUsageSignature) return;
      state.lastUsageSignature = metadataOnlySignature;
      const update: ProviderUsageUpdate = {
        ...(normalizedMessageId ? { messageId: normalizedMessageId } : {}),
        finalized: false,
        usage: metadataOnlyUsage,
        ...(state.model ? { model: state.model } : {}),
      };
      for (const callback of this.usageCallbacks) callback(state.routeId, update);
      return;
    }

    const usage = {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_input_tokens: cacheReadTokens,
      cache_creation_input_tokens: cacheWriteTokens,
      ...(modelContextWindow !== undefined ? { model_context_window: modelContextWindow } : {}),
      ...(positiveNumber(cost) !== undefined ? { cost_usd: cost } : {}),
    };
    state.lastUsage = usage;
    state.lastUsageMessageId = normalizedMessageId ?? state.lastUsageMessageId;
    const signature = JSON.stringify(usage);
    if (signature === state.lastUsageSignature) return;
    state.lastUsageSignature = signature;
    const update: ProviderUsageUpdate = {
      ...(normalizedMessageId ? { messageId: normalizedMessageId } : {}),
      finalized,
      usage,
      ...(state.model ? { model: state.model } : {}),
    };
    for (const callback of this.usageCallbacks) callback(state.routeId, update);
  }

  private completeOnce(state: OpenCodeSessionState, source: string): void {
    if (
      !state.busy
      || state.completionEmitted
      || state.terminalErrorEmitted
      || state.cancelled
      || this.shouldDeferIdleDuringAuthHeal(state)
    ) return;
    const content = [...state.textParts.values()].join('');
    if (!content.trim()) {
      if (state.cronControlActive && state.silentToolResult) {
        this.finishOnce(state, state.silentToolResult, 'cron.tool.silent');
        return;
      }
      if (source === 'message.updated' || state.missingFinalRecoveryInFlight) return;
      if (!state.missingFinalRecoveryAttempted && !state.activeTurnParams?.authHealAttempted) {
        this.recoverMissingFinalOnce(state);
        return;
      }
      this.failOnce(state, providerError(
        PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        'OpenCode ended the turn without a final response.',
        false,
        { source },
      ));
      return;
    }
    this.finishOnce(state, content, source);
  }

  private finishOnce(state: OpenCodeSessionState, content: string, source: string): void {
    if (!state.busy || state.completionEmitted || state.terminalErrorEmitted || state.cancelled) return;
    state.completionEmitted = true;
    state.busy = false;
    state.authHealInFlight = false;
    state.authHealPhase = 'none';
    state.authHealRetryAcked = false;
    state.preTurnSyncGeneration = null;
    state.retryIdleReconcileInFlight = false;
    state.authHealRetryStreamSeq = null;
    state.authHealRetrySubmitted = false;
    state.pendingRetryTerminalEvents = [];
    state.activeTurnParams = null;
    state.extraRedactionSecrets.clear();
    this.emitStatus(state.routeId, { status: null, label: null });
    const message: AgentMessage = {
      id: state.currentMessageId ?? state.lastUsageMessageId ?? `${state.providerSessionId}:${state.generation}`,
      sessionId: state.routeId,
      kind: 'text',
      role: 'assistant',
      content,
      timestamp: Date.now(),
      status: 'complete',
      metadata: {
        provider: this.id,
        providerSessionId: state.providerSessionId,
        source,
        ...(state.model ? { model: state.model } : {}),
        ...(state.lastUsage ? { usage: state.lastUsage } : {}),
      },
    };
    for (const callback of this.completeCallbacks) callback(state.routeId, message);
  }

  private recoverMissingFinalOnce(state: OpenCodeSessionState): void {
    if (
      !state.busy
      || state.cancelled
      || state.missingFinalRecoveryAttempted
      || state.missingFinalRecoveryInFlight
      || state.activeTurnParams?.authHealAttempted
    ) return;
    state.missingFinalRecoveryAttempted = true;
    state.missingFinalRecoveryInFlight = true;
    const generation = state.generation;
    void this.runMissingFinalRecovery(state, generation);
  }

  private async runMissingFinalRecovery(state: OpenCodeSessionState, generation: number): Promise<void> {
    const deliveryMessageId = state.deliveryMessageId
      ?? openCodePromptMessageId(state.providerSessionId, `${state.routeId}:${generation}`);
    const recoveryMessageId = openCodeRecoveryMessageId(state.providerSessionId, deliveryMessageId);
    let lastError: unknown;

    for (const delayMs of MISSING_FINAL_RECOVERY_RECHECK_DELAYS_MS) {
      if (delayMs > 0) await sleep(delayMs);
      if (!this.isCurrent(state, generation) || state.cancelled) return;
      try {
        const recovered = await this.tryMissingFinalRecovery(state, recoveryMessageId);
        if (!this.isCurrent(state, generation) || state.cancelled) return;
        if (recovered) {
          state.missingFinalRecoveryInFlight = false;
          this.completeOnce(state, 'recovery.prompt.result');
          return;
        }
        lastError = undefined;
      } catch (error) {
        lastError = error;
        if (!isTransientRequestFailure(error) && !(error instanceof OpenCodeRequestTimeoutError)) break;
      }
    }

    if (!this.isCurrent(state, generation) || state.cancelled) return;
    if (lastError) {
      try {
        const restarted = await this.restartSessionRuntime(state, generation);
        if (!restarted) return;
        const recovered = await this.tryMissingFinalRecovery(state, recoveryMessageId);
        if (!this.isCurrent(state, generation) || state.cancelled) return;
        if (recovered) {
          state.missingFinalRecoveryInFlight = false;
          this.completeOnce(state, 'recovery.prompt.result.after-reconnect');
          return;
        }
      } catch (error) {
        lastError = error;
      }
    }

    if (!this.isCurrent(state, generation) || state.cancelled) return;
    state.missingFinalRecoveryInFlight = false;
    const normalized = lastError
      ? this.normalizeError(lastError, 'missing final response recovery')
      : providerError(
        PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        'OpenCode ended the turn without a final response after bounded recovery.',
        false,
        { recoveryMessageId },
      );
    this.failOnce(state, normalized);
  }

  private async tryMissingFinalRecovery(
    state: OpenCodeSessionState,
    recoveryMessageId: string,
  ): Promise<boolean> {
    await withOpenCodeRequestTimeout(state.client.session.get({
      path: { id: state.providerSessionId },
      query: { directory: state.cwd },
      throwOnError: true,
    }), 'session health check');

    const accepted = await withOpenCodeRequestTimeout(
      this.hasAcceptedPrompt(state, recoveryMessageId),
      'missing final acceptance check',
    );
    if (accepted) return this.loadAcceptedRecoveryResult(state, recoveryMessageId);

    const model = parseModelIdentity(state.model);
    const variant = this.resolvePromptVariant(state);
    const result = await withOpenCodeRequestTimeout(state.client.session.prompt({
      path: { id: state.providerSessionId },
      query: { directory: state.cwd },
      body: {
        messageID: recoveryMessageId,
        ...(model ? { model } : {}),
        ...(variant ? { variant } : {}),
        parts: [{ type: 'text', text: MISSING_FINAL_RECOVERY_PROMPT }],
      },
      throwOnError: true,
    }), 'missing final recovery prompt');
    return this.processPromptResult(state, result.data);
  }

  private async loadAcceptedRecoveryResult(
    state: OpenCodeSessionState,
    recoveryMessageId: string,
  ): Promise<boolean> {
    const result = await withOpenCodeRequestTimeout(state.client.session.messages({
      path: { id: state.providerSessionId },
      query: { directory: state.cwd, limit: 100 },
      throwOnError: true,
    }), 'missing final recovery reconciliation');
    const recovered = [...result.data].reverse().find((message) => (
      message?.info?.role === 'assistant'
      && safeString(message.info.parentID) === recoveryMessageId
      && isTerminalAssistantMessage(message.info)
    ));
    return recovered ? this.processPromptResult(state, recovered) : false;
  }

  private async restartSessionRuntime(
    state: OpenCodeSessionState,
    generation: number,
    signal?: AbortSignal,
    reason = 'missing-final recovery',
  ): Promise<boolean> {
    if (signal?.aborted || !this.isCurrent(state, generation) || state.cancelled || !this.isRouteOwner(state)) {
      return false;
    }
    const nativeAgentsFenced = state.nativeAgentFence === NATIVE_AGENT_FENCES.DISABLED
      || this.nativeAgentFence.required(state.routeId, state.runtimeConfig.sessionName);
    const replacement = await this.startSessionRuntime(state.runtimeConfig, state.cwd, nativeAgentsFenced, signal);
    try {
      await withOpenCodeRequestTimeout(
        invokeWithOptionalAbort(
          replacement.client.session.get.bind(replacement.client.session),
          {
            path: { id: state.providerSessionId },
            query: { directory: state.cwd },
            throwOnError: true,
          },
          signal,
        ),
        'session reconnect verification',
        signal,
      );
    } catch (error) {
      await this.closeStartedRuntime(replacement);
      throw error;
    }

    if (signal?.aborted || !this.isCurrent(state, generation) || state.cancelled || !this.isRouteOwner(state)) {
      await this.closeStartedRuntime(replacement);
      return false;
    }

    const nextStreamSeq = ++state.activeStreamSeq;
    const previous = {
      abort: state.abort,
      server: state.server,
      eventLoop: state.eventLoop,
    };
    state.preTurnSyncGeneration = null;
    state.streamDisconnected = false;
    state.client = replacement.client;
    state.server = replacement.server;
    state.abort = replacement.abort;
    state.runtimeOpenCodeApiKey = replacement.runtimeOpenCodeApiKey;
    state.runtimeAuthPath = replacement.runtimeAuthPath;
    state.runtimeAuthSnapshot = replacement.runtimeAuthSnapshot;
    state.nativeAgentFence = fenceOf(nativeAgentsFenced);
    state.eventLoop = this.consumeEvents(replacement.stream, replacement.abort.signal, state, nextStreamSeq);
    previous.abort.abort();
    await Promise.resolve(previous.server.close()).catch(() => {});
    void previous.eventLoop.catch(() => {});
    logger.warn(
      { provider: this.id, sessionId: state.routeId, providerSessionId: state.providerSessionId, reason },
      `OpenCode session server reconnected during ${reason}`,
    );
    return true;
  }

  private captureEffectiveEnvSnapshot(sessionEnv?: Record<string, string>): {
    env: NodeJS.ProcessEnv;
    openCodeApiKey?: string;
    authPath: string;
  } {
    const baseEnv: NodeJS.ProcessEnv = this.spawnEnv
      ? envWithoutAmbientHookCredential(this.spawnEnv)
      : envWithoutAmbientHookCredential(process.env);
    const presetEnv = extractOpenCodePresetEnv(sessionEnv);
    const env: NodeJS.ProcessEnv = presetEnv ? { ...baseEnv, ...presetEnv } : baseEnv;
    const openCodeApiKey = safeString(env.OPENCODE_API_KEY);
    const authPath = resolveOpenCodeAuthFilePath(env);
    return {
      env,
      ...(openCodeApiKey ? { openCodeApiKey } : {}),
      authPath,
    };
  }

  private getProviderActiveOpenCodeApiKey(): string | undefined {
    return this.providerRuntimeOpenCodeApiKey ?? safeString((this.spawnEnv ?? process.env).OPENCODE_API_KEY);
  }

  private async reconcileRetryOnIdle(
    state: OpenCodeSessionState,
    generation: number,
    source: string,
    streamSeq?: number,
  ): Promise<void> {
    const isStillPendingRetry = () => (
      (streamSeq === undefined || streamSeq === state.activeStreamSeq)
      && this.isCurrent(state, generation)
      && !state.cancelled
      && !state.completionEmitted
      && !state.terminalErrorEmitted
      && state.busy
      && state.authHealPhase === 'retry-dispatched'
      && Boolean(state.deliveryMessageId)
    );
    if (state.retryIdleReconcileInFlight || !isStillPendingRetry()) {
      return;
    }
    const retryUserMsgId = state.deliveryMessageId!;
    if (typeof state.client.session?.messages !== 'function') {
      this.recordStopProof(state, { kind: 'session-idle' });
      this.failOnce(
        state,
        providerError(
          PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          'OpenCode ended the retried turn without an assistant response.',
          false,
        ),
      );
      return;
    }
    state.retryIdleReconcileInFlight = true;
    try {
      for (const delayMs of AUTH_HEAL_RETRY_RECONCILE_DELAYS_MS) {
        if (delayMs > 0) await sleep(delayMs);
        if (!isStillPendingRetry()) return;
        try {
          const res = await withOpenCodeRequestTimeout(
            state.client.session.messages({
              path: { id: state.providerSessionId },
              query: { directory: state.cwd, limit: 100 },
              throwOnError: true,
            }),
            'auth-heal retry reconciliation',
          );
          if (!isStillPendingRetry()) return;
          const rows = Array.isArray(res?.data) ? res.data : [];
          const assistant = [...rows].reverse().find((msg) => (
            msg?.info?.role === 'assistant'
            && safeString(msg.info.parentID) === retryUserMsgId
            && isTerminalAssistantMessage(msg.info)
          ));
          if (!assistant) continue;
          state.authHealPhase = 'retry-active';
          state.authHealRetryAcked = true;
          if (assistant.info?.error) {
            this.recordStopProof(state, { kind: 'session-error' });
            const sessionProviderId = safeString(assistant.info.providerID)
              ?? state.activeTurnParams?.frozenProviderId
              ?? state.activeStepProviderId
              ?? parseModelIdentity(state.model)?.providerID;
            this.handleTurnFailure(state, assistant.info.error, 'retry message', sessionProviderId);
            return;
          }
          this.processPromptResult(state, assistant);
          this.recordStopProof(state, { kind: 'session-idle' });
          this.completeOnce(state, source);
          return;
        } catch {
          // Transient lookup error during bounded reconciliation; try remaining window before failing.
        }
      }
      if (!isStillPendingRetry()) return;
      this.recordStopProof(state, { kind: 'session-idle' });
      this.failOnce(
        state,
        providerError(
          PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          'OpenCode ended the retried turn without an assistant response.',
          false,
        ),
      );
    } finally {
      if (this.isCurrent(state, generation)) {
        state.retryIdleReconcileInFlight = false;
      }
    }
  }

  private canAttemptExpiredOpenCodeAuthHeal(
    state: OpenCodeSessionState,
    generation: number,
    rawError: unknown,
    sessionProviderId: string | undefined,
  ): boolean {
    const turnParams = state.activeTurnParams;
    return Boolean(
      turnParams
      && turnParams.generation === generation
      && !turnParams.authHealAttempted
      && !state.emittedAssistantOutput
      && !state.cancelled
      && this.isRouteOwner(state)
      && isExpiredOpenCodeAuthError(rawError, sessionProviderId),
    );
  }

  private handleTurnFailure(
    state: OpenCodeSessionState,
    rawError: unknown,
    operation: string,
    sessionProviderId: string | undefined,
  ): void {
    if (!state.busy || state.completionEmitted || state.terminalErrorEmitted || state.cancelled) return;
    if (state.authHealInFlight || state.authHealPhase === 'preparing') return;
    const secrets = [...state.extraRedactionSecrets];
    if (state.runtimeOpenCodeApiKey) secrets.push(state.runtimeOpenCodeApiKey);
    const turnParams = state.activeTurnParams;
    if (
      turnParams
      && turnParams.generation === state.generation
      && isExpiredOpenCodeAuthError(rawError, sessionProviderId)
    ) {
      if (!turnParams.authHealAttempted && !state.emittedAssistantOutput) {
        void this.initiateExpiredOpenCodeAuthHeal(state, rawError, false);
        return;
      }
      this.failOnce(state, this.formatPostHealExpiredAuthError(rawError, turnParams.runtimeOpenCodeApiKey));
      return;
    }
    this.failOnce(state, this.normalizeError(rawError, operation, sessionProviderId, secrets, state.runtimeOpenCodeApiKey));
  }

  private async submitPromptWithAcceptanceCheck(
    state: OpenCodeSessionState,
    generation: number,
    submission: {
      messageId: string;
      deliveryId?: string;
      restoredDeliveryMessageId?: boolean;
      model?: { providerID: string; modelID: string };
      variant?: string;
      payload?: ProviderContextPayload;
      system?: string;
      parts?: Array<Record<string, unknown>>;
    },
    signal: AbortSignal,
    checkExistingAcceptance = true,
  ): Promise<void> {
    const deliveryMatch = checkExistingAcceptance
      ? buildOpenCodeDeliveryMatch(state.providerSessionId, submission.deliveryId)
      : undefined;
    if (checkExistingAcceptance) {
      const acceptedId = await this.hasAcceptedPrompt(state, submission.messageId, signal, deliveryMatch);
      if (acceptedId) {
        state.deliveryMessageId = acceptedId;
        if (state.activeTurnParams?.generation === generation) {
          state.activeTurnParams.messageId = acceptedId;
        }
        if (submission.deliveryId?.trim()) {
          const trimmedDeliveryId = submission.deliveryId.trim();
          cacheDeliveryMessageId(`${state.providerSessionId}\0${trimmedDeliveryId}`, acceptedId);
          persistDurableDeliveryMessageId(
            state.runtimeConfig.sessionName,
            this.id,
            state.providerSessionId,
            trimmedDeliveryId,
            acceptedId,
          );
        }
        return;
      }
      if (submission.restoredDeliveryMessageId && submission.deliveryId?.trim()) {
        const trimmedDeliveryId = submission.deliveryId.trim();
        const freshId = mintOpenCodeAscendingMessageId(state.providerSessionId, trimmedDeliveryId, submission.messageId);
        submission.messageId = freshId;
        state.deliveryMessageId = freshId;
        if (state.activeTurnParams?.generation === generation) {
          state.activeTurnParams.messageId = freshId;
        }
        cacheDeliveryMessageId(`${state.providerSessionId}\0${trimmedDeliveryId}`, freshId);
        persistDurableDeliveryMessageId(
          state.runtimeConfig.sessionName,
          this.id,
          state.providerSessionId,
          trimmedDeliveryId,
          freshId,
        );
      }
    }
    try {
      await this.withProviderSessionLock(state.providerSessionId, async () => {
        if (
          signal.aborted
          || !this.isCurrent(state, generation)
          || state.cancelled
          || !state.busy
          || state.terminalErrorEmitted
          || state.completionEmitted
        ) {
          return;
        }
        this.assertRouteOwner(state);
        const effectivePayload = submission.payload ? rematerializeOutboundPayload(submission.payload) : undefined;
        const effectiveSystem = effectivePayload ? composeProviderSystemText(effectivePayload) : submission.system;
        const effectiveParts: Array<Record<string, unknown>> = effectivePayload
          ? [
              { type: 'text', text: effectivePayload.assembledMessage },
              ...attachmentParts(effectivePayload.attachments),
            ]
          : (submission.parts ?? []);
        await withOpenCodeRequestTimeout(
          invokeWithOptionalAbort(
            state.client.session.promptAsync.bind(state.client.session),
            {
              path: { id: state.providerSessionId },
              query: { directory: state.cwd },
              body: {
                messageID: submission.messageId,
                ...(submission.model ? { model: submission.model } : {}),
                ...(submission.variant ? { variant: submission.variant } : {}),
                ...(effectiveSystem ? { system: effectiveSystem } : {}),
                parts: effectiveParts,
              },
              throwOnError: true,
            },
            signal,
          ),
          'prompt submission',
          signal,
        );
      });
    } catch (error) {
      if (
        !this.isCurrent(state, generation)
        || state.cancelled
        || !this.isRouteOwner(state)
        || (signal.aborted && !(error instanceof OpenCodeRequestTimeoutError))
      ) {
        return;
      }
      if (isTransientRequestFailure(error)) {
        let acceptance: PromptAcceptance;
        try {
          acceptance = await this.waitForPromptAcceptance(
            state,
            generation,
            submission.messageId,
            signal,
            deliveryMatch,
            submission.deliveryId,
          );
        } catch (acceptanceError) {
          throw this.normalizeError(acceptanceError, 'prompt acceptance check', undefined, [...state.extraRedactionSecrets]);
        }
        this.assertRouteOwner(state);
        if (acceptance === 'accepted' || !this.isCurrent(state, generation) || state.cancelled) return;
        if (acceptance === 'unknown') {
          logger.warn(
            { provider: this.id, sessionId: state.routeId, messageId: submission.messageId },
            'OpenCode prompt acceptance remained unknown after transient lookup failures; retrying with the same message ID',
          );
        }
      }
      throw error;
    }
  }

  private shouldDeferIdleDuringAuthHeal(state: OpenCodeSessionState): boolean {
    return state.authHealInFlight
      || state.authHealPhase === 'preparing'
      || (state.authHealPhase === 'retry-dispatched' && !state.authHealRetryAcked);
  }

  private async refreshSessionAuthRuntime(
    state: OpenCodeSessionState,
    healGeneration: number,
    healAbort: AbortController,
    aborted: () => boolean,
  ): Promise<boolean> {
    if (this.client && this.client !== state.client && typeof this.client.instance?.dispose === 'function') {
      await Promise.allSettled([
        withOpenCodeRequestTimeout(
          invokeWithOptionalAbort(
            this.client.instance.dispose.bind(this.client.instance),
            { query: { directory: state.cwd }, throwOnError: true },
            healAbort.signal,
          ),
          'provider instance dispose',
          healAbort.signal,
        ),
        withOpenCodeRequestTimeout(
          invokeWithOptionalAbort(
            this.client.instance.dispose.bind(this.client.instance),
            { throwOnError: true },
            healAbort.signal,
          ),
          'provider root instance dispose',
          healAbort.signal,
        ),
      ]);
      if (aborted()) return false;
    }

    try {
      return await this.restartSessionRuntime(state, healGeneration, healAbort.signal, 'auth-heal credential refresh');
    } catch (error) {
      if (aborted()) return false;
      throw new OpenCodeAuthHealFailure('runtime_restart_failed', { httpStatus: errorHttpStatus(error) });
    }
  }

  private formatSafeExpiredAuthError(options: {
    envActive: boolean;
    httpStatus?: number;
    reasonCode?: OpenCodeAuthHealReasonCode;
    credType?: string;
    postHeal?: boolean;
  }): ProviderError {
    const statusText = options.httpStatus !== undefined ? `HTTP ${options.httpStatus} api_key_expired` : 'api_key_expired';
    if (options.envActive) {
      return providerError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        `OpenCode API key in OPENCODE_API_KEY environment variable is expired or invalid (${statusText}); stored auth.json credentials were preserved. Check or unset OPENCODE_API_KEY without modifying other provider credentials, or run \`opencode auth login\`.`,
        false,
      );
    }
    if (options.reasonCode === 'non_api_credential') {
      const credLabel = options.credType === 'oauth' ? 'oauth' : 'non-api';
      return providerError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        `OpenCode ${credLabel} credential in auth.json (~/.local/share/opencode/auth.json) failed (${statusText}) and cannot be automatically deleted. Check OPENCODE_API_KEY or re-authenticate OpenCode (\`opencode auth login\`).`,
        false,
      );
    }
    if (options.reasonCode === 'auth_store_malformed') {
      return providerError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        `OpenCode API key stored in auth.json (~/.local/share/opencode/auth.json) is expired (${statusText}), and auth.json could not be parsed safely so it was preserved without modification. Check OPENCODE_API_KEY or re-authenticate OpenCode (\`opencode auth login\`).`,
        false,
      );
    }
    if (options.reasonCode === 'fallback_model_unavailable') {
      return providerError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        `OpenCode API key stored in auth.json (~/.local/share/opencode/auth.json) was cleared after ${statusText}, but fallback model "${DEFAULT_OPENCODE_MODEL_ID}" is unavailable. Check OPENCODE_API_KEY or re-authenticate OpenCode (\`opencode auth login\`).`,
        false,
      );
    }
    if (options.reasonCode === 'runtime_restart_failed') {
      return providerError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        `OpenCode API key stored in auth.json (~/.local/share/opencode/auth.json) failed (${statusText}) and restarting the OpenCode session server to refresh credentials failed. Check OPENCODE_API_KEY or re-authenticate OpenCode (\`opencode auth login\`).`,
        false,
      );
    }
    if (options.postHeal || options.reasonCode === 'retry_failed') {
      return providerError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        `OpenCode API key stored in auth.json (~/.local/share/opencode/auth.json) is expired or invalid and automatic credential cleanup did not recover it (${statusText}). Check OPENCODE_API_KEY in the environment or re-authenticate OpenCode (\`opencode auth login\`).`,
        false,
      );
    }
    return providerError(
      PROVIDER_ERROR_CODES.AUTH_FAILED,
      `OpenCode API key stored in auth.json (~/.local/share/opencode/auth.json) is expired (${statusText}). If OPENCODE_API_KEY is unset, run \`opencode auth login\` (or clear the stored "opencode" entry) without modifying other provider credentials.`,
      false,
    );
  }

  private formatPostHealExpiredAuthError(rawError: unknown, activeEnvKey?: string): ProviderError {
    return this.formatSafeExpiredAuthError({
      envActive: Boolean(activeEnvKey),
      httpStatus: errorHttpStatus(rawError),
      postHeal: true,
    });
  }

  private async initiateExpiredOpenCodeAuthHeal(
    state: OpenCodeSessionState,
    rawError: unknown,
    returnErrorInsteadOfFailOnce: boolean,
  ): Promise<'healed' | 'aborted' | ProviderError> {
    const turnParams = state.activeTurnParams;
    if (!turnParams) {
      return providerError(PROVIDER_ERROR_CODES.AUTH_FAILED, 'No active turn parameters for OpenCode auth recovery', false);
    }
    state.authHealInFlight = true;
    state.authHealPhase = 'preparing';
    state.authHealRetryAcked = false;
    state.retryIdleReconcileInFlight = false;
    state.authHealRetryStreamSeq = null;
    state.authHealRetrySubmitted = false;
    state.pendingRetryTerminalEvents = [];
    state.priorAttemptUserMessageIds.add(turnParams.messageId);
    if (state.currentMessageId) state.priorAttemptAssistantIds.add(state.currentMessageId);
    turnParams.authHealAttempted = true;
    const healGeneration = ++state.generation;
    turnParams.generation = healGeneration;

    const healAbort = new AbortController();
    state.pendingAdmissionAbort = healAbort;
    const aborted = () => (
      healAbort.signal.aborted
      || !this.isCurrent(state, healGeneration)
      || state.cancelled
      || !this.isRouteOwner(state)
    );
    const hasLiveProviderSwitchedAway = () => {
      const liveId = safeString(state.model);
      if (!liveId) return false;
      const parsed = parseModelIdentity(liveId);
      if (!parsed) return false;
      return parsed.providerID !== (turnParams.frozenProviderId ?? 'opencode');
    };

    try {
      this.emitStatus(state.routeId, {
        status: 'retrying',
        label: 'Expired OpenCode key detected; clearing credential and retrying…',
      });
      const boundEnvKey = turnParams.runtimeOpenCodeApiKey;
      if (boundEnvKey) {
        state.extraRedactionSecrets.add(boundEnvKey);
        throw new OpenCodeAuthHealFailure('env_var_active');
      }
      if (hasLiveProviderSwitchedAway()) {
        throw new OpenCodeAuthHealFailure('model_provider_switched');
      }

      const storeResult = await removeExpiredOpenCodeApiKeyFromStore(
        turnParams.runtimeAuthPath,
        turnParams.runtimeAuthSnapshot,
        turnParams.preTurnAuthSnapshot,
        aborted,
      );
      for (const secret of storeResult.secrets) state.extraRedactionSecrets.add(secret);
      if (storeResult.outcome === 'aborted' || aborted()) return 'aborted';
      if (hasLiveProviderSwitchedAway()) {
        throw new OpenCodeAuthHealFailure('model_provider_switched');
      }

      const runtimeRefreshed = await this.refreshSessionAuthRuntime(state, healGeneration, healAbort, aborted);
      if (!runtimeRefreshed || aborted()) return 'aborted';
      if (hasLiveProviderSwitchedAway()) {
        throw new OpenCodeAuthHealFailure('model_provider_switched');
      }

      this.modelCache = null;
      const refreshed = await this.listModels(true);
      if (aborted()) return 'aborted';
      if (hasLiveProviderSwitchedAway()) {
        throw new OpenCodeAuthHealFailure('model_provider_switched');
      }

      // Freeze to turnParams.frozenModelId / DEFAULT_OPENCODE_MODEL_ID; never read live state.model.
      const frozenModelId = turnParams.frozenModelId;
      const stillAvailable = frozenModelId ? refreshed.models.some((m) => m.id === frozenModelId) : false;
      let retryModel = stillAvailable ? parseModelIdentity(frozenModelId) ?? turnParams.model : undefined;
      if (!stillAvailable) {
        const hasDefaultOpenCodeModel = refreshed.models.some((m) => m.id === DEFAULT_OPENCODE_MODEL_ID);
        if (!hasDefaultOpenCodeModel) {
          throw new OpenCodeAuthHealFailure('fallback_model_unavailable');
        }
        state.model = DEFAULT_OPENCODE_MODEL_ID;
        retryModel = parseModelIdentity(DEFAULT_OPENCODE_MODEL_ID);
      }
      if (retryModel && retryModel.providerID !== (turnParams.frozenProviderId ?? 'opencode')) {
        throw new OpenCodeAuthHealFailure('model_provider_switched');
      }
      this.emitSessionInfo(state);

      const retryMessageId = openCodeAuthHealRetryMessageId(state.providerSessionId, turnParams.messageId);
      state.deliveryMessageId = retryMessageId;
      state.currentMessageId = null;
      state.activeStepProviderId = retryModel?.providerID;
      state.emittedAssistantOutput = false;
      state.pendingParts.clear();
      state.textParts.clear();
      state.toolSignatures.clear();
      state.surfacedQuestionCallIds.clear();
      state.lastUsageSignature = null;
      state.lastUsage = undefined;
      state.lastUsageMessageId = null;

      this.emitStatus(state.routeId, { status: 'working', label: 'OpenCode is working…' });

      if (hasLiveProviderSwitchedAway()) {
        throw new OpenCodeAuthHealFailure('model_provider_switched');
      }

      state.authHealRetryStreamSeq = state.activeStreamSeq;
      state.authHealRetrySubmitted = true;

      try {
        await this.submitPromptWithAcceptanceCheck(
          state,
          healGeneration,
          {
            messageId: retryMessageId,
            ...(retryModel ? { model: retryModel } : {}),
            ...(turnParams.variant ? { variant: turnParams.variant } : {}),
            payload: turnParams.payload,
          },
          healAbort.signal,
          false,
        );
      } catch (submitErr) {
        if (aborted()) return 'aborted';
        throw new OpenCodeAuthHealFailure('retry_failed', {
          httpStatus: errorHttpStatus(submitErr),
        });
      }
      if (aborted()) return 'aborted';
      if (state.authHealPhase === 'preparing') {
        state.authHealPhase = 'retry-dispatched';
      }
      state.authHealInFlight = false;
      this.replayPendingRetryTerminalEvents(state, healGeneration);
      return 'healed';
    } catch (healError) {
      if (aborted()) return 'aborted';
      if (this.isCurrent(state, healGeneration)) {
        state.authHealInFlight = false;
        state.authHealPhase = 'none';
        state.authHealRetryStreamSeq = null;
        state.authHealRetrySubmitted = false;
        state.pendingRetryTerminalEvents = [];
      }
      if (healError instanceof OpenCodeAuthHealFailure && healError.reasonCode === 'model_provider_switched') {
        const cancelledErr = providerError(
          PROVIDER_ERROR_CODES.CANCELLED,
          'OpenCode recovery cancelled because the session provider was switched mid-recovery.',
          true,
        );
        if (returnErrorInsteadOfFailOnce) return cancelledErr;
        this.failOnce(state, cancelledErr);
        return cancelledErr;
      }
      const boundEnvKey = turnParams.runtimeOpenCodeApiKey;
      const healFailure = healError instanceof OpenCodeAuthHealFailure ? healError : undefined;
      const rawStatus = errorHttpStatus(rawError);
      const formatted = this.formatSafeExpiredAuthError({
        envActive: Boolean(boundEnvKey),
        httpStatus: rawStatus ?? healFailure?.httpStatus ?? errorHttpStatus(healError),
        reasonCode: healFailure?.reasonCode ?? 'retry_failed',
        credType: healFailure?.credType,
        postHeal: true,
      });
      if (returnErrorInsteadOfFailOnce) return formatted;
      this.failOnce(state, formatted);
      return formatted;
    } finally {
      if (this.isCurrent(state, healGeneration)) {
        if (state.authHealInFlight) {
          state.authHealInFlight = false;
        }
        state.pendingRetryTerminalEvents = [];
      }
      if (state.pendingAdmissionAbort === healAbort) {
        state.pendingAdmissionAbort = null;
      }
    }
  }

  private replayPendingRetryTerminalEvents(state: OpenCodeSessionState, generation: number): void {
    const buffered = state.pendingRetryTerminalEvents.splice(0);
    for (const entry of buffered) {
      if (!this.isCurrent(state, generation) || state.cancelled || state.terminalErrorEmitted || state.completionEmitted) {
        break;
      }
      if (entry.streamSeq !== undefined && entry.streamSeq !== state.activeStreamSeq) {
        continue;
      }
      this.handleEvent(state, entry.event, entry.streamSeq);
    }
  }

  private failOnce(state: OpenCodeSessionState, error: ProviderError): void {
    if (state.completionEmitted || state.terminalErrorEmitted) return;
    state.terminalErrorEmitted = true;
    state.busy = false;
    state.compacting = false;
    state.authHealInFlight = false;
    state.authHealPhase = 'none';
    state.authHealRetryAcked = false;
    state.preTurnSyncGeneration = null;
    state.retryIdleReconcileInFlight = false;
    state.authHealRetryStreamSeq = null;
    state.authHealRetrySubmitted = false;
    state.pendingRetryTerminalEvents = [];
    state.activeTurnParams = null;
    state.extraRedactionSecrets.clear();
    this.emitStatus(state.routeId, { status: null, label: null });
    this.emitError(state.routeId, error);
  }

  private emitSessionInfo(state: OpenCodeSessionState): void {
    const info: SessionInfoUpdate = {
      resumeId: state.providerSessionId,
      openCodeStorageOwner: 'v1-cli',
      ...(state.model ? { model: state.model } : {}),
      ...(state.effort ? { effort: state.effort } : {}),
    };
    for (const callback of this.sessionInfoCallbacks) callback(state.routeId, info);
  }

  private emitStatus(routeId: string, status: ProviderStatusUpdate): void {
    for (const callback of this.statusCallbacks) callback(routeId, status);
  }

  private collectActivePresetSecrets(
    extraSecrets: readonly string[] = [],
    runtimeOpenCodeApiKey?: string,
  ): string[] {
    const activeEnvKey = runtimeOpenCodeApiKey ?? this.getProviderActiveOpenCodeApiKey();
    const secretSet = new Set<string>(extraSecrets);
    if (activeEnvKey) secretSet.add(activeEnvKey);
    for (const activeState of this.sessions.values()) {
      for (const s of extractOpenCodePresetSecrets(activeState.runtimeConfig.env, activeState.runtimeConfig.opencodePreset)) {
        secretSet.add(s);
      }
    }
    return [...secretSet];
  }

  private emitError(routeId: string, error: ProviderError): void {
    const safeError = redactProviderError(error, this.collectActivePresetSecrets());
    for (const callback of this.errorCallbacks) callback(routeId, safeError);
  }

  private isCurrent(state: OpenCodeSessionState, generation: number): boolean {
    return this.sessions.get(state.routeId) === state && state.generation === generation;
  }

  private assertConnected(): OpenCodeV1ClientLike {
    if (!this.client) throw providerError(PROVIDER_ERROR_CODES.CONNECTION_LOST, 'OpenCode SDK provider is not connected', true);
    return this.client;
  }

  private normalizeError(
    error: unknown,
    operation: string,
    sessionProviderId?: string,
    extraSecrets: readonly string[] = [],
    runtimeOpenCodeApiKey?: string,
  ): ProviderError {
    const activeEnvKey = runtimeOpenCodeApiKey ?? this.getProviderActiveOpenCodeApiKey();
    const secrets = this.collectActivePresetSecrets(extraSecrets, runtimeOpenCodeApiKey);
    if (error && typeof error === 'object' && 'code' in error && 'recoverable' in error && 'message' in error) {
      return redactProviderError(error as ProviderError, secrets);
    }
    const status = errorHttpStatus(error);
    const message = redactSecretText(errorMessage(error), secrets);
    const lower = message.toLowerCase();
    if (lower.includes('enoent') || (lower.includes('not found') && lower.includes('opencode'))) {
      return providerError(
        PROVIDER_ERROR_CODES.CONFIG_ERROR,
        'OpenCode executable is not installed or not available on PATH. Install OpenCode before using the OpenCode SDK agent.',
        false,
      );
    }
    if (isExpiredOpenCodeAuthError(error, sessionProviderId)) {
      return this.formatSafeExpiredAuthError({
        envActive: Boolean(activeEnvKey),
        httpStatus: status,
      });
    }
    if (lower.includes('providerautherror') || lower.includes('unauthorized') || lower.includes('authentication') || status === 401 || status === 403 || lower.includes('401')) {
      return providerError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        `OpenCode ${operation} authentication failed${status !== undefined ? ` (HTTP ${status})` : ''}. Check provider credentials and retry.`,
        false,
      );
    }
    if ((lower.includes('rate') && lower.includes('limit')) || lower.includes('free usage limit') || status === 429 || lower.includes('429')) {
      return providerError(PROVIDER_ERROR_CODES.RATE_LIMITED, `OpenCode ${operation} failed: ${message}`, true);
    }
    if (lower.includes('abort') || lower.includes('cancel')) {
      return providerError(PROVIDER_ERROR_CODES.CANCELLED, `OpenCode ${operation} cancelled`, true);
    }
    if (status === 404 || lower.includes('404') || (lower.includes('session') && lower.includes('not found'))) {
      return providerError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `OpenCode session was not found during ${operation}`, false);
    }
    if (isTransientRequestFailure(error)) {
      return providerError(PROVIDER_ERROR_CODES.CONNECTION_LOST, `OpenCode ${operation} failed: ${message}`, true);
    }
    return providerError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, `OpenCode ${operation} failed: ${message}`, true);
  }
}
