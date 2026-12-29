import { confirmPromiseStop } from '../provider-stop-confirmation.js';
import {
  ensureLinuxOomPreloadScript,
  ensureLinuxOomWrapperExecutable,
  type LinuxOomWrapperExecutableOptions,
} from '../../util/linux-oom-score.js';
import { randomUUID } from 'node:crypto';

import type {
  AuthOptions as QoderAuthOptions,
  HookInput as QoderHookInput,
  HookJSONOutput as QoderHookJSONOutput,
  McpServerStatus as QoderMcpServerStatus,
  Options as QoderOptions,
  PermissionResult as QoderPermissionResult,
  Query as QoderQuery,
  SDKMessage as QoderSdkMessage,
  SDKUserMessage as QoderSdkUserMessage,
} from '@qoder-ai/qoder-agent-sdk';
import { ASK_QUESTION_WAIT_MS } from '../../../shared/ask-question-timing.js';
import { parseAskQuestionAnswers } from '../../../shared/ask-question-normalize.js';
import {
  PendingQuestionRegistry,
  type InteractiveQuestionAnswerer,
  type ResolvedQuestionStatus,
} from '../pending-question-registry.js';

import type {
  ApprovalRequest,
  ProviderCapabilities,
  ProviderConfig,
  ProviderError,
  ProviderModelList,
  ProviderStatusUpdate,
  ProviderUsageUpdate,
  ProviderDelegationNotification,
  SessionConfig,
  SessionInfoUpdate,
  ToolCallEvent,
  ToolExecutionGuard,
  TransportProvider,
} from '../transport-provider.js';
import {
  CONNECTION_MODES,
  normalizeProviderPayload,
  PROVIDER_ACTIVE_TURN_DELIVERY_KINDS,
  PROVIDER_ERROR_CODES,
  SESSION_OWNERSHIP,
} from '../transport-provider.js';
import type { AgentMessage, MessageDelta } from '../../../shared/agent-message.js';
import type { ProviderContextPayload } from '../../../shared/context-types.js';
import type { TransportAttachment } from '../../../shared/transport-attachments.js';
import { MEMORY_MCP_DEGRADED_REASON, MEMORY_MCP_STATUS, type MemoryMcpProviderStatusView } from '../../../shared/memory-ws.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../../shared/memory-mcp-server-name.js';
import { SESSION_CONTROL_METADATA_COMMAND_FIELD, isSessionControlCommandText } from '../../../shared/session-control-commands.js';
import { execFileOffMainIdempotent } from '../../util/exec-helper.js';
import {
  QODER_PROVIDER_ID,
  QODER_READINESS_REASON,
  type QoderAuthMode,
  type QoderTransportConfig,
  hasQoderCliCredentialHint,
  inspectQoderSdkPackage,
  isQoderCliAuthConfirmedInProcess,
  markQoderCliAuthConfirmed,
  normalizeQoderTransportConfig,
  previewQoderValue,
  redactQoderDiagnostic,
  resolveDefaultQoderProcessRuntime,
  resolveQoderStandaloneCliPathSync,
  sanitizeQoderValue,
  unwrapWindowsQoderCliCandidate,
} from '../qoder-sdk-config.js';
import { prepareSpawnCommand, resolveExecutableForSpawn, normalizeTransportCwd } from '../transport-paths.js';
import { getDefaultMcpServers } from './getDefaultMcpServers.js';
import { composeProviderSystemText } from '../provider-context-routing.js';
import { rematerializeOutboundPayload } from '../transport-runtime-assembly.js';
import { NativeAgentFenceSlot, QODER_NATIVE_AGENT_TOOLS, fenceOf } from '../native-agent-fence.js';
import {
  NATIVE_AGENT_ADMISSION_MODES,
  NATIVE_AGENT_FENCES,
  type NativeAgentFence,
} from '../../../shared/native-collaboration-policy.js';
import type { NativeAgentFenceResolver } from '../transport-provider.js';
import { HOOK_SESSION_CREDENTIAL_ENV } from '../../../shared/hook-session-credential.js';
import { IMCODES_HOME_ENV } from '../../../shared/imcodes-home-env.js';
import { IMCODES_SESSION_ENV, IMCODES_SESSION_LABEL_ENV } from '../../../shared/imcodes-send.js';
import { SESSION_RESOURCE_OWNER_ENV } from '../../../shared/session-resource-lifecycle.js';
import logger from '../../util/logger.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
  type AgentDelegationNotificationResult,
} from '../../../shared/agent-delegation.js';

type QoderSdkModule = typeof import('@qoder-ai/qoder-agent-sdk');
type QoderSdkPackageMetadata = Awaited<ReturnType<typeof inspectQoderSdkPackage>>;

let qoderCliStatusProbeOverride: ((cliPath: string) => Promise<boolean>) | undefined;
let qoderOomWrapperOptionsOverride: LinuxOomWrapperExecutableOptions | undefined;

export function __setQoderCliStatusProbeForTests(probe?: (cliPath: string) => Promise<boolean>): void {
  qoderCliStatusProbeOverride = probe;
}

export function __setQoderOomWrapperOptionsForTests(options?: LinuxOomWrapperExecutableOptions): void {
  qoderOomWrapperOptionsOverride = options;
}

async function defaultProbeQoderCliLoggedIn(cliPath: string): Promise<boolean> {
  try {
    const resolved = resolveExecutableForSpawn(cliPath, process.env);
    const prepared = prepareSpawnCommand(resolved, ['status'], process.env);
    const { stdout, stderr } = await execFileOffMainIdempotent(prepared.command, prepared.args, {
      timeout: 3_000,
      windowsHide: true,
      ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    } as Parameters<typeof execFileOffMainIdempotent>[2]);
    const combined = `${String(stdout ?? '')}\n${String(stderr ?? '')}`;
    return /Account:\s*(?!Not logged in\b)\S+/i.test(combined);
  } catch {
    return false;
  }
}

type QoderReadinessValue = 'ready' | 'degraded' | 'missing' | 'unknown';

interface QoderLayeredReadiness {
  connected: boolean;
  runtimeReady: QoderReadinessValue;
  sendReady: QoderReadinessValue;
  mcpStatus: MemoryMcpProviderStatusView['status'];
  modelStatus: 'static' | 'unproven' | 'unavailable';
  reasons: string[];
}

interface PendingApproval {
  id: string;
  generation: number;
  toolUseId: string;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveToolBlock {
  id: string;
  name: string;
  inputText: string;
  input?: unknown;
}

interface UsageRequestTracker {
  messageId?: string;
  requestId?: string;
  model?: string;
  streamOpen: boolean;
  sealedByAssistant: boolean;
}

interface QoderSessionState {
  routeId: string;
  sessionName?: string;
  projectName?: string;
  serverId?: string;
  cwd: string;
  env?: Record<string, string>;
  selectedModel?: string;
  effectiveModel?: string;
  qoderSessionId?: string;
  activeQuery?: QoderQuery;
  activeInput?: QoderInputQueue;
  activeGeneration: number;
  inFlight: boolean;
  cancelled: boolean;
  completedGeneration: number | null;
  currentMessageId: string | null;
  currentText: string;
  activeTools: Map<string, ActiveToolBlock>;
  toolBlocksByIndex: Map<number, ActiveToolBlock>;
  pendingApprovals: Map<string, PendingApproval>;
  mcpStatus: MemoryMcpProviderStatusView;
  readiness: QoderLayeredReadiness;
  config: QoderTransportConfig;
  lastUnknownMessages: string[];
  activeTurnSettled: Promise<void> | null;
  resolveActiveTurnSettled: (() => void) | null;
  activeNotificationAdmissions: Map<string, Promise<AgentDelegationNotificationResult>>;
  usageTracker?: UsageRequestTracker;
  lastAssistantUsage?: NonNullable<ProviderUsageUpdate['usage']>;
  sawSubagentActivityInTurn: boolean;
  mainRequestCountInTurn: number;
  compacting: boolean;
  /**
   * The native-agent fence the in-flight query was started with. Qoder
   * appends later messages into that live query, so it governs them too.
   */
  turnNativeAgentFence?: NativeAgentFence;
}

interface QoderSendOptions {
  prompt: string;
  options: QoderOptions;
}

interface QoderInputEntry {
  message: QoderSdkUserMessage;
  resolve?: () => void;
  reject?: (error: unknown) => void;
}

/**
 * Qoder's ProcessTransport closes stdin when a streamInput iterable ends.
 * Keep one SDK-owned input stream open for the whole active turn so native
 * `priority: 'next'` messages can enter the live query without opening a new
 * query or writing after stdin has already ended.
 */
class QoderInputQueue implements AsyncIterable<QoderSdkUserMessage> {
  private readonly entries: QoderInputEntry[] = [];
  private inFlightEntry: QoderInputEntry | null = null;
  private wake: (() => void) | null = null;
  private closed = false;

  pushInitial(message: QoderSdkUserMessage): Promise<void> {
    return this.push(message);
  }

  push(message: QoderSdkUserMessage): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Qoder input stream is closed'));
    const accepted = new Promise<void>((resolve, reject) => {
      this.entries.push({ message, resolve, reject });
    });
    this.wake?.();
    this.wake = null;
    return accepted;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const error = new Error('Qoder active turn ended before input admission');
    for (const entry of this.entries.splice(0)) entry.reject?.(error);
    // Do not reject an entry already yielded to QueryRunner. Its transport
    // write is synchronous: the consumer will either request next after the
    // write (resolve), or close/return the iterator (finally rejects). Rejecting
    // here would race an irreversible write and cause a duplicate FIFO replay.
    this.wake?.();
    this.wake = null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<QoderSdkUserMessage> {
    try {
      while (!this.closed || this.entries.length > 0) {
        const entry = this.entries.shift();
        if (!entry) {
          await new Promise<void>((resolve) => { this.wake = resolve; });
          continue;
        }
        this.inFlightEntry = entry;
        yield entry.message;
        // QueryRunner requests the next entry only after transport.write() has
        // accepted this one, giving callers an actual admission boundary.
        if (this.inFlightEntry === entry) {
          this.inFlightEntry = null;
          entry.resolve?.();
        }
      }
    } finally {
      const entry = this.inFlightEntry;
      this.inFlightEntry = null;
      entry?.reject?.(new Error('Qoder input consumer ended before input admission'));
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function safeJson(value: unknown): unknown {
  return sanitizeQoderValue(value);
}

function normalizeUsage(usage: unknown): AgentMessage['metadata'] {
  if (!isRecord(usage)) return undefined;
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
      metadata[key] = value;
    }
  }
  return Object.keys(metadata).length ? { usage: metadata } : undefined;
}

function readNonNegativeTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function extractModelContextWindow(modelUsage: unknown, activeModel?: string): number | undefined {
  if (!isRecord(modelUsage) || !activeModel) return undefined;
  const trimmed = activeModel.trim();
  if (!trimmed) return undefined;
  const candidate = modelUsage[trimmed];
  if (!isRecord(candidate)) return undefined;
  const windowSize = readNumber(candidate.contextWindow);
  return windowSize !== undefined && windowSize > 0 ? Math.round(windowSize) : undefined;
}

function normalizeProviderUsage(
  usage: unknown,
  modelUsage?: unknown,
  activeModel?: string,
): NonNullable<ProviderUsageUpdate['usage']> | undefined {
  const out: NonNullable<ProviderUsageUpdate['usage']> = {};
  if (isRecord(usage)) {
    const input = readNonNegativeTokenCount(usage.input_tokens);
    const output = readNonNegativeTokenCount(usage.output_tokens);
    const cacheRead = readNonNegativeTokenCount(usage.cache_read_input_tokens);
    const cacheCreation = readNonNegativeTokenCount(usage.cache_creation_input_tokens);
    const cachedInput = readNonNegativeTokenCount(usage.cached_input_tokens);
    const explicitWindow = readNonNegativeTokenCount(usage.model_context_window)
      ?? readNonNegativeTokenCount(usage.contextWindow);
    if (input !== undefined) out.input_tokens = input;
    if (output !== undefined) out.output_tokens = output;
    if (cacheRead !== undefined) out.cache_read_input_tokens = cacheRead;
    if (cacheCreation !== undefined) out.cache_creation_input_tokens = cacheCreation;
    if (cachedInput !== undefined) out.cached_input_tokens = cachedInput;
    if (explicitWindow !== undefined && explicitWindow > 0) out.model_context_window = explicitWindow;
  }
  const modelContextWindow = extractModelContextWindow(modelUsage, activeModel);
  if (modelContextWindow !== undefined && out.model_context_window === undefined) {
    out.model_context_window = modelContextWindow;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mergeProviderUsage(
  previous: NonNullable<ProviderUsageUpdate['usage']> | undefined,
  next: NonNullable<ProviderUsageUpdate['usage']>,
): NonNullable<ProviderUsageUpdate['usage']> {
  if (!previous) return { ...next };
  return {
    ...previous,
    ...(next.input_tokens !== undefined ? { input_tokens: next.input_tokens } : {}),
    ...(next.output_tokens !== undefined ? { output_tokens: next.output_tokens } : {}),
    ...(next.cache_read_input_tokens !== undefined ? { cache_read_input_tokens: next.cache_read_input_tokens } : {}),
    ...(next.cache_creation_input_tokens !== undefined ? { cache_creation_input_tokens: next.cache_creation_input_tokens } : {}),
    ...(next.cached_input_tokens !== undefined ? { cached_input_tokens: next.cached_input_tokens } : {}),
    ...(next.model_context_window !== undefined ? { model_context_window: next.model_context_window } : {}),
  };
}

function usageDiffersFromTotal(
  exactUsage: NonNullable<ProviderUsageUpdate['usage']> | undefined,
  totalUsage: NonNullable<ProviderUsageUpdate['usage']> | undefined,
): boolean {
  if (!totalUsage) return false;
  if (!exactUsage) return true;
  return (
    exactUsage.input_tokens !== totalUsage.input_tokens
    || exactUsage.output_tokens !== totalUsage.output_tokens
    || exactUsage.cache_read_input_tokens !== totalUsage.cache_read_input_tokens
    || exactUsage.cache_creation_input_tokens !== totalUsage.cache_creation_input_tokens
    || exactUsage.cached_input_tokens !== totalUsage.cached_input_tokens
  );
}

function hasOtherModelInModelUsage(modelUsage: unknown, activeModel?: string): boolean {
  if (!isRecord(modelUsage)) return false;
  const trimmedActive = activeModel?.trim();
  const keys = Object.keys(modelUsage).map((key) => key.trim()).filter(Boolean);
  if (keys.length === 0) return false;
  if (!trimmedActive) return keys.length > 1;
  return keys.some((key) => key !== trimmedActive);
}

function mcpStatusFromQoder(statuses: QoderMcpServerStatus[] | undefined): MemoryMcpProviderStatusView {
  const memory = statuses?.find((status) => status.name === IMCODES_MEMORY_MCP_SERVER_NAME);
  if (!memory) {
    return {
      providerId: QODER_PROVIDER_ID,
      status: MEMORY_MCP_STATUS.DEGRADED,
      connected: false,
      degradedReasons: [QODER_READINESS_REASON.MCP_STATUS_UNAVAILABLE],
    };
  }
  if (memory.status === 'connected') {
    return {
      providerId: QODER_PROVIDER_ID,
      status: MEMORY_MCP_STATUS.READY,
      connected: true,
      degradedReasons: [],
    };
  }
  if (memory.status === 'disabled') {
    return {
      providerId: QODER_PROVIDER_ID,
      status: MEMORY_MCP_STATUS.DISABLED,
      connected: false,
      degradedReasons: [memory.error ? redactQoderDiagnostic(memory.error) : MEMORY_MCP_DEGRADED_REASON.FEATURE_DISABLED],
    };
  }
  return {
    providerId: QODER_PROVIDER_ID,
    status: MEMORY_MCP_STATUS.DEGRADED,
    connected: false,
    degradedReasons: [memory.status, ...(memory.error ? [redactQoderDiagnostic(memory.error)] : [])],
  };
}

function missingIdentity(config: SessionConfig): string[] {
  const missing: string[] = [];
  if (!config.sessionName?.trim()) missing.push('sessionName');
  if (!config.projectName?.trim()) missing.push('projectName');
  if (!config.serverId?.trim()) missing.push('serverId');
  return missing;
}

function createDefaultReadiness(connected: boolean): QoderLayeredReadiness {
  return {
    connected,
    runtimeReady: 'unknown',
    sendReady: 'unknown',
    mcpStatus: MEMORY_MCP_STATUS.UNKNOWN,
    modelStatus: 'unproven',
    reasons: [],
  };
}

export class QoderSdkProvider implements TransportProvider, InteractiveQuestionAnswerer {
  readonly id = QODER_PROVIDER_ID;
  readonly connectionMode = CONNECTION_MODES.LOCAL_SDK;
  readonly sessionOwnership = SESSION_OWNERSHIP.SHARED;
  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    toolCalling: true,
    approval: true,
    sessionRestore: false,
    multiTurn: true,
    attachments: false,
    reasoningEffort: false,
    contextSupport: 'degraded-message-side-context-mapping',
    activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
    // Every send starts its own query; a managed session's query runs with
    // `disallowedTools: ['Agent']`.
    nativeAgentAdmission: NATIVE_AGENT_ADMISSION_MODES.SESSION_FENCE,
    compact: {
      execution: 'slash-command',
      providerCommand: '/compact',
      verified: false,
      completion: 'provider-event',
      cancellation: 'local-cancel',
      reason: 'Qoder native compact support is not proven; IM.codes forwards /compact as Qoder-native slash/text input.',
    },
  };

  private config: ProviderConfig = {};
  private sdk: QoderSdkModule | null = null;
  private sdkImportError: ProviderError | null = null;
  private packageMetadata: QoderSdkPackageMetadata | null = null;
  private sessions = new Map<string, QoderSessionState>();
  private readonly nativeAgentFence = new NativeAgentFenceSlot(QODER_PROVIDER_ID);
  private providerReadiness: QoderLayeredReadiness = createDefaultReadiness(false);
  private deltaCallbacks: Array<(sessionId: string, delta: MessageDelta) => void> = [];
  private completeCallbacks: Array<(sessionId: string, message: AgentMessage) => void> = [];
  private errorCallbacks: Array<(sessionId: string, error: ProviderError) => void> = [];
  private toolCallCallbacks: Array<(sessionId: string, tool: ToolCallEvent) => void> = [];
  private approvalCallbacks: Array<(sessionId: string, req: ApprovalRequest) => void> = [];
  private sessionInfoCallbacks: Array<(sessionId: string, info: SessionInfoUpdate) => void> = [];
  private statusCallbacks: Array<(sessionId: string, status: ProviderStatusUpdate) => void> = [];
  private usageCallbacks: Array<(sessionId: string, update: ProviderUsageUpdate) => void> = [];
  private readonly questions = new PendingQuestionRegistry<string | null>();

  resolvePendingQuestion(
    sessionName: string,
    answer: string,
    expectedToolUseId?: string,
    options?: { onBeforeSubmit?: () => boolean },
  ): ResolvedQuestionStatus {
    for (const [routeId, state] of this.sessions) {
      if ((state.sessionName ?? routeId) !== sessionName) continue;
      return this.questions.resolveIfMatches(routeId, answer, expectedToolUseId, options?.onBeforeSubmit);
    }
    return 'no_pending';
  }

  answerPendingQuestion(sessionName: string, answer: string, expectedToolUseId?: string): boolean {
    return this.resolvePendingQuestion(sessionName, answer, expectedToolUseId) === 'resolved';
  }

  hasPendingQuestion(sessionId: string, expectedToolUseId?: string): boolean {
    if (this.sessions.has(sessionId)) {
      return this.questions.has(sessionId, expectedToolUseId);
    }
    for (const [routeId, state] of this.sessions) {
      if (state.sessionName === sessionId) {
        return this.questions.has(routeId, expectedToolUseId);
      }
    }
    return false;
  }

  async connect(config: ProviderConfig): Promise<void> {
    this.config = config;
    this.providerReadiness = {
      ...createDefaultReadiness(true),
      runtimeReady: 'degraded',
      sendReady: 'degraded',
      reasons: [QODER_READINESS_REASON.AUTH_MISSING],
    };
    try {
      this.sdk = await import('@qoder-ai/qoder-agent-sdk');
      this.sdkImportError = null;
      const metadata = await inspectQoderSdkPackage().catch((err) => {
        logger.warn({ err }, 'Qoder SDK package metadata audit failed');
        return null;
      });
      this.packageMetadata = metadata;
      const runtime = await resolveDefaultQoderProcessRuntime({
        bundledCliPresent: metadata?.bundledQoderCliPresent === true,
      });
      const defaultNorm = normalizeQoderTransportConfig(config);
      const defaultCfg = defaultNorm.ok ? defaultNorm.config : undefined;
      if (
        defaultCfg
        && !defaultCfg.authModeExplicit
        && !process.env[defaultCfg.accessTokenEnvVar]?.trim()
        && !isQoderCliAuthConfirmedInProcess()
        && !hasQoderCliCredentialHint()
        && runtime.ready
        && (qoderCliStatusProbeOverride || (process.env.VITEST !== 'true' && process.env.NODE_ENV !== 'test'))
      ) {
        const probeCli = runtime.cliExecutablePath ?? resolveQoderStandaloneCliPathSync();
        if (probeCli) {
          const probe = qoderCliStatusProbeOverride ?? defaultProbeQoderCliLoggedIn;
          if (await probe(probeCli)) {
            markQoderCliAuthConfirmed(true);
          }
        }
      }
      const initialAuthReady = defaultCfg ? this.resolveAuthReady(defaultCfg) : null;
      this.providerReadiness.runtimeReady = runtime.ready ? 'ready' : 'degraded';
      this.providerReadiness.sendReady = runtime.ready && initialAuthReady?.ready ? 'ready' : 'degraded';
      this.providerReadiness.reasons = [
        ...(runtime.ready ? [] : [QODER_READINESS_REASON.RUNTIME_MISSING]),
        ...(initialAuthReady?.ready ? [] : [initialAuthReady?.reason || QODER_READINESS_REASON.AUTH_MISSING]),
      ];
      logger.info({
        provider: this.id,
        sdkVersion: metadata?.version,
        qoderCliVersion: metadata?.qoderCliVersion,
        hasInstallScript: metadata?.hasInstallScript,
        bundledQoderCliPresent: metadata?.bundledQoderCliPresent,
        runtimeSource: runtime.source,
      }, 'Qoder SDK provider connected');
    } catch (err) {
      this.sdk = null;
      this.packageMetadata = null;
      this.sdkImportError = this.makeError(
        PROVIDER_ERROR_CODES.CONFIG_ERROR,
        `Qoder SDK import failed: ${redactQoderDiagnostic(err)}`,
        false,
        { reason: QODER_READINESS_REASON.SUPPLY_CHAIN_PRECHECK_FAILED },
      );
      this.providerReadiness.runtimeReady = 'missing';
      this.providerReadiness.sendReady = 'missing';
      this.providerReadiness.reasons = [QODER_READINESS_REASON.SUPPLY_CHAIN_PRECHECK_FAILED];
      logger.warn({ err }, 'Qoder SDK import failed; provider connected in degraded state');
    }
  }

  async disconnect(): Promise<void> {
    for (const state of this.sessions.values()) {
      await this.cleanupState(state, 'provider_disconnect');
    }
    this.questions.releaseAll();
    this.sessions.clear();
    this.providerReadiness = createDefaultReadiness(false);
    this.sdk = null;
    this.sdkImportError = null;
  }

  async refreshAuthAfterLogin(options?: { source?: 'login' | 'retry' }): Promise<void> {
    if (options?.source !== 'retry') {
      markQoderCliAuthConfirmed(true);
    }
    const defaultNorm = normalizeQoderTransportConfig(this.config);
    const defaultCfg = defaultNorm.ok ? defaultNorm.config : undefined;
    if (defaultCfg) {
      const runtime = await this.resolveRuntimeReadiness(defaultCfg);
      const authReady = this.resolveAuthReady(defaultCfg);
      this.providerReadiness.runtimeReady = runtime.value;
      this.providerReadiness.sendReady = runtime.ready && authReady.ready ? 'ready' : 'degraded';
      this.providerReadiness.reasons = [
        ...runtime.reasons,
        ...(authReady.ready ? [] : [authReady.reason]),
      ];
    }
    for (const state of this.sessions.values()) {
      const runtime = await this.resolveRuntimeReadiness(state.config);
      const authReady = this.resolveAuthReady(state.config, state.env);
      const mcpReasons = state.mcpStatus.status === MEMORY_MCP_STATUS.DEGRADED
        ? (state.mcpStatus.degradedReasons ?? [])
        : [];
      state.readiness.runtimeReady = runtime.value;
      state.readiness.sendReady = runtime.ready && authReady.ready ? 'ready' : 'degraded';
      state.readiness.reasons = [
        ...runtime.reasons,
        ...(authReady.ready ? [] : [authReady.reason]),
        ...mcpReasons,
      ];
    }
  }

  async createSession(config: SessionConfig): Promise<string> {
    const routeId = config.bindExistingKey ?? config.sessionKey;
    const normalized = normalizeQoderTransportConfig(this.config, config.settings);
    if (!normalized.ok) throw normalized.error;
    const cwd = normalizeTransportCwd(config.cwd) ?? normalizeTransportCwd(process.cwd())!;
    const identityMissing = missingIdentity(config);
    const mcpStatus: MemoryMcpProviderStatusView = identityMissing.length > 0
      ? {
          providerId: this.id,
          status: MEMORY_MCP_STATUS.DEGRADED,
          connected: false,
          degradedReasons: [QODER_READINESS_REASON.MCP_IDENTITY_MISSING, ...identityMissing],
        }
      : {
          providerId: this.id,
          status: MEMORY_MCP_STATUS.UNKNOWN,
          connected: false,
          degradedReasons: [MEMORY_MCP_DEGRADED_REASON.QODER_MCP_STATUS_UNPROVEN],
        };
    const authReady = this.resolveAuthReady(normalized.config, config.env);
    const runtimeReadiness = await this.resolveRuntimeReadiness(normalized.config);
    const readiness: QoderLayeredReadiness = {
      connected: true,
      runtimeReady: runtimeReadiness.value,
      sendReady: runtimeReadiness.ready && authReady.ready ? 'ready' : 'degraded',
      mcpStatus: mcpStatus.status,
      modelStatus: config.agentId || normalized.config.model ? 'static' : 'unproven',
      reasons: [
        ...runtimeReadiness.reasons,
        ...(authReady.ready ? [] : [authReady.reason]),
        ...(identityMissing.length > 0 ? [QODER_READINESS_REASON.MCP_IDENTITY_MISSING] : []),
      ],
    };
    const state: QoderSessionState = {
      routeId,
      sessionName: config.sessionName,
      projectName: config.projectName,
      serverId: config.serverId,
      cwd,
      env: config.env,
      selectedModel: config.agentId ?? normalized.config.model,
      effectiveModel: config.agentId ?? normalized.config.model,
      activeGeneration: 0,
      inFlight: false,
      cancelled: false,
      completedGeneration: null,
      currentMessageId: null,
      currentText: '',
      activeTools: new Map(),
      toolBlocksByIndex: new Map(),
      pendingApprovals: new Map(),
      mcpStatus,
      readiness,
      config: normalized.config,
      lastUnknownMessages: [],
      activeTurnSettled: null,
      resolveActiveTurnSettled: null,
      activeNotificationAdmissions: new Map(),
      sawSubagentActivityInTurn: false,
      mainRequestCountInTurn: 0,
      compacting: false,
    };
    this.sessions.set(routeId, state);
    if (state.effectiveModel) this.emitSessionInfo(routeId, { model: state.effectiveModel });
    return routeId;
  }

  async endSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    await this.cleanupState(state, 'session_stop');
    this.sessions.delete(sessionId);
  }

  async send(
    sessionId: string,
    payloadOrMessage: string | ProviderContextPayload,
    attachments?: TransportAttachment[],
    extraSystemPrompt?: string,
  ): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `Qoder session not found: ${sessionId}`, false);
    if (!this.sdk) throw this.sdkImportError ?? this.makeError(PROVIDER_ERROR_CODES.CONFIG_ERROR, 'Qoder SDK is unavailable', false);
    if (attachments?.length) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONFIG_ERROR, 'Qoder SDK attachments are not supported in IM.codes v1', false, {
        reason: QODER_READINESS_REASON.UNPROVEN_CAPABILITY,
      });
    }
    if (state.inFlight) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Qoder session is already busy', true);
    }
    await this.assertSendReady(state);
    const payload = rematerializeOutboundPayload(normalizeProviderPayload(payloadOrMessage, attachments, extraSystemPrompt));
    const generation = state.activeGeneration + 1;
    this.settleActiveTurn(state);
    state.activeGeneration = generation;
    state.activeTurnSettled = new Promise<void>((resolve) => {
      state.resolveActiveTurnSettled = resolve;
    });
    state.activeNotificationAdmissions.clear();
    state.inFlight = true;
    state.cancelled = false;
    state.completedGeneration = null;
    state.currentMessageId = null;
    state.currentText = '';
    state.usageTracker = undefined;
    state.lastAssistantUsage = undefined;
    state.sawSubagentActivityInTurn = false;
    state.mainRequestCountInTurn = 0;
    state.compacting = false;
    state.activeTools.clear();
    state.toolBlocksByIndex.clear();
    const queryOptions = this.buildSendOptions(state, payload);
    this.emitStatus(sessionId, { status: 'qoder_running', label: 'Qoder running...' });
    const input = new QoderInputQueue();
    const initialAdmission = input.pushInitial({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: queryOptions.prompt }],
      },
      parent_tool_use_id: null,
      uuid: randomUUID(),
    });
    state.activeInput = input;
    // Passing the long-lived AsyncIterable makes the pinned SDK invoke its
    // native streamInput path without closing ProcessTransport stdin after the
    // first prompt. Later priority:'next' messages use this same live stream.
    const query = this.sdk.query({ prompt: input, options: queryOptions.options });
    state.activeQuery = query;
    const terminal = this.consumeQuery(sessionId, state, generation, query);
    this.queryTerminals.set(query, terminal);
    void terminal.catch((err) => {
      if (state.activeGeneration !== generation || state.cancelled) return;
      this.finishWithError(sessionId, state, generation, this.normalizeQoderError(err));
    });
    // Provider.send resolves only once the SDK has pulled A and advanced the
    // iterator after transport.write(). The runtime may then safely flush B/C
    // without racing them ahead of the original prompt.
    await initialAdmission;
  }

  async notifyActiveDelegation(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    const state = this.sessions.get(sessionId);
    if (!state?.inFlight || state.cancelled || !state.activeQuery) {
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }
    const existing = state.activeNotificationAdmissions.get(notification.notificationId);
    if (existing) return existing;
    const generation = state.activeGeneration;
    const query = state.activeQuery;
    const admission = this.deliverActiveNotification(state, generation, query, notification);
    state.activeNotificationAdmissions.set(notification.notificationId, admission);
    try {
      const result = await admission;
      if (result !== AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED) {
        state.activeNotificationAdmissions.delete(notification.notificationId);
      }
      return result;
    } catch (error) {
      state.activeNotificationAdmissions.delete(notification.notificationId);
      throw error;
    }
  }

  private async deliverActiveNotification(
    state: QoderSessionState,
    generation: number,
    query: QoderQuery,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    if (!this.isActiveQuery(state, generation, query)) {
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }
    const input = state.activeInput;
    if (!input) return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;

    const isHumanAppendedMessage = notification.deliveryKind
      === PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE
      || notification.deliveryKind === PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE;
    const message: QoderSdkUserMessage = {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: notification.text }],
      },
      parent_tool_use_id: null,
      uuid: notification.notificationId,
      priority: 'next',
      ...(isHumanAppendedMessage ? {} : { isSynthetic: true }),
    };

    const admitted = input.push(message).then(
      () => AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED,
    );
    try {
      // Once QueryRunner pulls an entry, let its iterator lifecycle decide the
      // outcome. Racing a local terminal signal can report STALE after the
      // synchronous transport write, causing the durable row to replay.
      return await admitted;
    } catch (error) {
      if (!this.isActiveQuery(state, generation, query)) {
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
      }
      // A live admission error must propagate so the runtime retains its
      // durable pending row and can retry/fall back without message loss.
      throw error;
    }
  }

  private isActiveQuery(state: QoderSessionState, generation: number, query: QoderQuery): boolean {
    return state.activeGeneration === generation
      && state.activeQuery === query
      && state.inFlight
      && !state.cancelled
      && state.completedGeneration !== generation;
  }

  private settleActiveTurn(state: QoderSessionState): void {
    const resolve = state.resolveActiveTurnSettled;
    state.resolveActiveTurnSettled = null;
    resolve?.();
  }

  private readonly queryTerminals = new WeakMap<QoderQuery, Promise<void>>();

  cancelAndWait(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    const query = state?.activeQuery;
    const terminal = query && this.queryTerminals.get(query);
    if (!state || !terminal) return Promise.reject(new Error('Qoder query terminal unavailable'));
    const generation = state.activeGeneration;
    return confirmPromiseStop(terminal, terminal, () => this.cancel(sessionId),
      () => this.sessions.get(sessionId) === state && state.activeGeneration === generation);
  }

  async cancel(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const generation = state.activeGeneration;
    state.cancelled = true;
    this.questions.release(state.routeId);
    this.denyPendingApprovals(state, 'Qoder turn cancelled');
    try {
      await state.activeQuery?.interrupt?.();
    } catch (err) {
      logger.debug({ err, sessionId }, 'Qoder interrupt failed; using local abandon');
    } finally {
      await state.activeQuery?.close?.().catch(() => {});
      if (state.activeGeneration === generation) {
        this.finishWithError(sessionId, state, generation, this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'Qoder turn cancelled', true));
      }
    }
  }

  onDelta(cb: (sessionId: string, delta: MessageDelta) => void): () => void {
    this.deltaCallbacks.push(cb);
    return () => { this.deltaCallbacks = this.deltaCallbacks.filter((entry) => entry !== cb); };
  }

  onComplete(cb: (sessionId: string, message: AgentMessage) => void): () => void {
    this.completeCallbacks.push(cb);
    return () => { this.completeCallbacks = this.completeCallbacks.filter((entry) => entry !== cb); };
  }

  onError(cb: (sessionId: string, error: ProviderError) => void): () => void {
    this.errorCallbacks.push(cb);
    return () => { this.errorCallbacks = this.errorCallbacks.filter((entry) => entry !== cb); };
  }

  onToolCall(cb: (sessionId: string, tool: ToolCallEvent) => void): void {
    this.toolCallCallbacks.push(cb);
  }

  private toolExecutionGuard?: ToolExecutionGuard;
  private participantTurnResolver?: (sessionId: string) => boolean;

  setToolExecutionGuard(guard: ToolExecutionGuard): void {
    this.toolExecutionGuard = guard;
  }

  setParticipantTurnResolver(resolver: (sessionId: string) => boolean): void {
    this.participantTurnResolver = resolver;
  }

  onApprovalRequest(cb: (sessionId: string, req: ApprovalRequest) => void): void {
    this.approvalCallbacks.push(cb);
  }

  onSessionInfo(cb: (sessionId: string, info: SessionInfoUpdate) => void): () => void {
    this.sessionInfoCallbacks.push(cb);
    return () => { this.sessionInfoCallbacks = this.sessionInfoCallbacks.filter((entry) => entry !== cb); };
  }

  onStatus(cb: (sessionId: string, status: ProviderStatusUpdate) => void): () => void {
    this.statusCallbacks.push(cb);
    return () => { this.statusCallbacks = this.statusCallbacks.filter((entry) => entry !== cb); };
  }

  onUsage(cb: (sessionId: string, update: ProviderUsageUpdate) => void): () => void {
    this.usageCallbacks.push(cb);
    return () => { this.usageCallbacks = this.usageCallbacks.filter((entry) => entry !== cb); };
  }

  async respondApproval(sessionId: string, requestId: string, approved: boolean): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, 'Qoder approval session not found', false);
    const parsed = this.parseApprovalRequestId(requestId);
    if (!parsed || parsed.routeId !== state.routeId || parsed.generation !== state.activeGeneration) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Qoder approval request id is malformed or stale', false);
    }
    const pending = state.pendingApprovals.get(requestId);
    if (!pending || pending.generation !== parsed.generation || pending.toolUseId !== parsed.toolUseId) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Qoder approval request is stale or unknown', false);
    }
    clearTimeout(pending.timer);
    state.pendingApprovals.delete(requestId);
    pending.resolve(approved);
  }

  setSessionAgentId(sessionId: string, agentId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.selectedModel = agentId;
    state.effectiveModel = agentId;
    this.emitSessionInfo(sessionId, { model: agentId });
  }

  async listModels(_force?: boolean): Promise<ProviderModelList> {
    return {
      models: [],
      isAuthenticated: false,
      error: 'Qoder dynamic model listing is proof-gated and disabled in IM.codes v1.',
    };
  }

  getMemoryMcpStatus(): MemoryMcpProviderStatusView {
    const states = [...this.sessions.values()];
    if (states.length === 0) {
      return {
        providerId: this.id,
        status: MEMORY_MCP_STATUS.UNKNOWN,
        connected: this.providerReadiness.connected,
        degradedReasons: [MEMORY_MCP_DEGRADED_REASON.STATUS_NOT_REPORTED],
      };
    }
    if (states.some((state) => state.mcpStatus.status === MEMORY_MCP_STATUS.READY)) {
      return {
        providerId: this.id,
        status: MEMORY_MCP_STATUS.READY,
        connected: true,
        degradedReasons: [],
      };
    }
    const reasons = [...new Set(states.flatMap((state) => state.mcpStatus.degradedReasons ?? []))];
    return {
      providerId: this.id,
      status: states.some((state) => state.mcpStatus.status === MEMORY_MCP_STATUS.DEGRADED)
        ? MEMORY_MCP_STATUS.DEGRADED
        : MEMORY_MCP_STATUS.UNKNOWN,
      connected: this.providerReadiness.connected,
      degradedReasons: reasons.length ? reasons : [MEMORY_MCP_DEGRADED_REASON.STATUS_NOT_REPORTED],
    };
  }

  getSessionDiagnostics(sessionId: string): Record<string, unknown> | null {
    const state = this.sessions.get(sessionId);
    if (!state) return null;
    return {
      provider: this.id,
      routeId: state.routeId,
      qoderSessionIdKnown: Boolean(state.qoderSessionId),
      active: state.inFlight,
      activeGeneration: state.activeGeneration,
      cancelled: state.cancelled,
      selectedModel: state.selectedModel ?? null,
      effectiveModel: state.effectiveModel ?? null,
      readiness: state.readiness,
      mcpStatus: state.mcpStatus,
      pendingApprovalCount: state.pendingApprovals.size,
      activeToolCount: state.activeTools.size,
      unknownMessageCount: state.lastUnknownMessages.length,
      authMode: this.resolveAuthReady(state.config, state.env).authMode,
      authEnvVar: this.resolveAuthReady(state.config, state.env).authMode === 'pat-env' ? state.config.accessTokenEnvVar : null,
      dangerousPermissionBypass: state.config.allowDangerousPermissionBypass,
    };
  }

  private resolveAuthReady(
    config: QoderTransportConfig,
    sessionEnv?: Record<string, string>,
  ): { ready: boolean; authMode: QoderAuthMode; reason: string; message: string } {
    if (config.authMode === 'qodercli') {
      return { ready: true, authMode: 'qodercli', reason: '', message: '' };
    }
    if (process.env[config.accessTokenEnvVar]?.trim()) {
      return { ready: true, authMode: 'pat-env', reason: '', message: '' };
    }
    const hasIsolatedHomeOverride = Boolean(
      sessionEnv?.HOME && process.env.HOME && sessionEnv.HOME !== process.env.HOME,
    );
    const probeEnv = sessionEnv ? { ...process.env, ...sessionEnv } : process.env;
    if (
      !config.authModeExplicit
      && (
        (isQoderCliAuthConfirmedInProcess() && !hasIsolatedHomeOverride)
        || hasQoderCliCredentialHint({ env: probeEnv, homeDir: sessionEnv?.HOME ?? sessionEnv?.USERPROFILE })
      )
    ) {
      return { ready: true, authMode: 'qodercli', reason: '', message: '' };
    }
    return {
      ready: false,
      authMode: 'pat-env',
      reason: QODER_READINESS_REASON.AUTH_MISSING,
      message: `Qoder PAT env var ${config.accessTokenEnvVar} is not configured in the daemon environment.`,
    };
  }

  private parseApprovalRequestId(requestId: string): { routeId: string; generation: number; toolUseId: string } | null {
    const match = /^qoder:([^:]+):(\d+):(.+)$/.exec(requestId);
    if (!match) return null;
    const generation = Number.parseInt(match[2], 10);
    if (!Number.isSafeInteger(generation) || generation < 1) return null;
    return {
      routeId: match[1],
      generation,
      toolUseId: match[3],
    };
  }

  private async resolveRuntimeReadiness(config: QoderTransportConfig): Promise<{ ready: boolean; value: QoderReadinessValue; reasons: string[] }> {
    if (!this.sdk) {
      return {
        ready: false,
        value: 'missing',
        reasons: [QODER_READINESS_REASON.SUPPLY_CHAIN_PRECHECK_FAILED],
      };
    }
    if (config.useWorkerRuntime) {
      const workerReady = this.sdk.hasResolvableQoderWorkerRuntime?.(config.pathToQoderWorkerRuntime) === true;
      return workerReady
        ? { ready: true, value: 'ready', reasons: [] }
        : { ready: false, value: 'degraded', reasons: [QODER_READINESS_REASON.RUNTIME_MISSING] };
    }
    const runtime = await resolveDefaultQoderProcessRuntime({
      explicitCliPath: config.pathToQoderCLIExecutable,
      bundledCliPresent: this.packageMetadata?.bundledQoderCliPresent === true,
    });
    if (runtime.ready) {
      return { ready: true, value: 'ready', reasons: [] };
    }
    return {
      ready: false,
      value: 'degraded',
      reasons: [QODER_READINESS_REASON.RUNTIME_MISSING],
    };
  }

  private async assertSendReady(state: QoderSessionState): Promise<void> {
    if (this.sdkImportError) throw this.sdkImportError;
    const runtimeReadiness = await this.resolveRuntimeReadiness(state.config);
    const authReadiness = this.resolveAuthReady(state.config, state.env);
    state.readiness.runtimeReady = runtimeReadiness.value;
    state.readiness.sendReady = runtimeReadiness.ready && authReadiness.ready ? 'ready' : 'degraded';
    state.readiness.reasons = [
      ...runtimeReadiness.reasons,
      ...(authReadiness.ready ? [] : [authReadiness.reason]),
    ];
    if (!runtimeReadiness.ready) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONFIG_ERROR, 'Qoder runtime is not ready', true, {
        reason: QODER_READINESS_REASON.RUNTIME_MISSING,
        readiness: state.readiness,
      });
    }
    if (!authReadiness.ready) {
      const code = authReadiness.reason === QODER_READINESS_REASON.UNPROVEN_CAPABILITY
        ? PROVIDER_ERROR_CODES.CONFIG_ERROR
        : PROVIDER_ERROR_CODES.AUTH_FAILED;
      throw this.makeError(code, authReadiness.message, false, {
        reason: authReadiness.reason,
        authMode: authReadiness.authMode,
        accessTokenEnvVar: authReadiness.authMode === 'pat-env' ? state.config.accessTokenEnvVar : undefined,
      });
    }
  }

  setNativeAgentFenceResolver(resolver: NativeAgentFenceResolver): void {
    this.nativeAgentFence.install(resolver);
  }

  /**
   * An in-flight query has exactly the fence it was started with, and Qoder
   * appends later messages INTO it, so an unfenced live query proves nothing.
   * With nothing in flight, the next send decides the fence on this path.
   */
  async getNativeAgentFence(providerSessionId: string): Promise<NativeAgentFence> {
    const state = this.sessions.get(providerSessionId);
    if (!state) return NATIVE_AGENT_FENCES.PROVIDER_DEFAULT;
    if (state.inFlight) return state.turnNativeAgentFence ?? NATIVE_AGENT_FENCES.PROVIDER_DEFAULT;
    return this.nativeAgentFence.nextLaunchFence(providerSessionId, state.sessionName);
  }

  private buildSendOptions(state: QoderSessionState, payload: ProviderContextPayload): QoderSendOptions {
    // Decided on the send path that starts the query, before any bytes.
    const nativeAgentsFenced = this.nativeAgentFence.required(state.routeId, state.sessionName);
    state.turnNativeAgentFence = fenceOf(nativeAgentsFenced);
    const options: QoderOptions = {
      auth: this.buildAuthOptions(state),
      cwd: state.cwd,
      includePartialMessages: true,
      includeHookEvents: false,
      // Do not set maxTurns for the SDK's interactive AsyncIterable mode.
      // The pinned SDK documents maxTurns:1 only for one-shot string prompts;
      // applying it here can terminate the CLI after A before priority-next
      // B/C are consumed from the same long-lived stream.
      permissionMode: state.config.permissionMode,
      allowDangerouslySkipPermissions: state.config.allowDangerousPermissionBypass,
      canUseTool: (toolName, input, opts) => this.handleCanUseTool(state, toolName, input, opts),
      hooks: {
        PreToolUse: [
          {
            hooks: [(input, toolUseID) => this.handlePreToolUseHook(state, input, toolUseID)],
          },
        ],
      },
      controlRequestTimeoutMs: state.config.controlRequestTimeoutMs,
      closeGraceMs: state.config.closeGraceMs,
      strictMcpConfig: true,
      allowedMcpServerNames: [IMCODES_MEMORY_MCP_SERVER_NAME],
      onAuthExpired: () => {
        markQoderCliAuthConfirmed(false);
        state.readiness.sendReady = 'degraded';
        state.readiness.reasons = [...new Set([...state.readiness.reasons, QODER_READINESS_REASON.AUTH_FAILED])];
      },
      stderr: (data: string) => {
        logger.debug({ provider: this.id, sessionId: state.routeId, stderr: redactQoderDiagnostic(data) }, 'Qoder SDK stderr');
      },
    };
    const qoderEnv = this.buildQoderProcessEnv(state);
    const oomWrapOptions: LinuxOomWrapperExecutableOptions = { env: qoderEnv, ...qoderOomWrapperOptionsOverride };
    if (state.config.useWorkerRuntime && this.sdk) {
      options.transport = new this.sdk.WorkerTransport({
        ...(state.config.pathToQoderWorkerRuntime ? { pathToQoderWorkerRuntime: state.config.pathToQoderWorkerRuntime } : {}),
        closeGraceMs: state.config.closeGraceMs,
      });
      // In worker mode, pinned @qoder-ai/qoder-agent-sdk `Eo` spawns `process.execPath`
      // with `[...(options.executableArgs ?? []), runtimePath, ...]`. Inject a Linux CJS
      // `--require` preload so the worker daemon and its forked tools inherit 700 while
      // keeping `options.executable` strictly within the SDK's public `Options` contract.
      const preloadPath = ensureLinuxOomPreloadScript(oomWrapOptions);
      if (preloadPath) options.executableArgs = ['--require', preloadPath];
    } else {
      // Pinned @qoder-ai/qoder-agent-sdk routes `sdk.query()` through the shared daemon,
      // which ignores `spawnQoderCLIProcess` and launches `pathToQoderCLIExecutable` via `Eo`/`Nt.spawn`.
      // Wrap the resolved executable path on Linux so the daemon spawns our pre-exec OOM wrapper directly.
      const rawExplicitQoderCli = state.config.pathToQoderCLIExecutable
        || (this.packageMetadata?.bundledQoderCliPresent !== true ? resolveQoderStandaloneCliPathSync() : undefined);
      const explicitQoderCli = rawExplicitQoderCli
        ? unwrapWindowsQoderCliCandidate(rawExplicitQoderCli)
        : undefined;
      if (explicitQoderCli) {
        options.pathToQoderCLIExecutable = ensureLinuxOomWrapperExecutable(explicitQoderCli, oomWrapOptions);
      } else {
        const rawImplicitQoderCli = process.env.QODERCLI_PATH?.trim()
          || (this.packageMetadata?.bundledQoderCliPresent === true ? this.packageMetadata.bundledQoderCliPath : undefined);
        const implicitQoderCli = rawImplicitQoderCli
          ? unwrapWindowsQoderCliCandidate(rawImplicitQoderCli)
          : undefined;
        if (implicitQoderCli) {
          const wrapped = ensureLinuxOomWrapperExecutable(implicitQoderCli, oomWrapOptions);
          if (wrapped !== implicitQoderCli) options.pathToQoderCLIExecutable = wrapped;
        }
      }
    }
    if (Object.keys(qoderEnv).length > 0) options.env = qoderEnv;
    if (state.config.debug) options.debug = true;
    if (state.config.model || state.selectedModel) options.model = state.selectedModel ?? state.config.model;
    if (state.qoderSessionId) {
      options.sessionId = state.qoderSessionId;
      options.continue = true;
    }
    const systemPrompt = composeProviderSystemText(payload);
    if (systemPrompt) options.systemPrompt = systemPrompt;
    const mcpServers = this.buildMcpServers(state);
    if (mcpServers) options.mcpServers = mcpServers;
    if (nativeAgentsFenced) options.disallowedTools = [...QODER_NATIVE_AGENT_TOOLS];
    return {
      prompt: payload.assembledMessage,
      options,
    };
  }

  private buildAuthOptions(state: QoderSessionState): QoderAuthOptions {
    if (!this.sdk) throw new Error('Qoder SDK not loaded');
    if (this.resolveAuthReady(state.config, state.env).authMode === 'qodercli') return this.sdk.qodercliAuth();
    return this.sdk.accessTokenFromEnv(state.config.accessTokenEnvVar);
  }

  private buildQoderProcessEnv(state: QoderSessionState): Record<string, string> {
    const env: Record<string, string> = {};
    const copyFromProcess = (key: string): void => {
      const value = process.env[key];
      if (typeof value === 'string' && value.length > 0) env[key] = value;
    };
    const copyIdentityFromSession = (key: string): void => {
      const value = state.env?.[key]?.trim();
      if (value) env[key] = value;
    };
    for (const key of [
      'PATH',
      'HOME',
      'SHELL',
      'USER',
      'LANG',
      'LC_ALL',
      'TMPDIR',
      'QODER_CLI_HOME',
      'QODER_CONFIG_DIR',
    ]) {
      copyFromProcess(key);
    }
    copyIdentityFromSession(IMCODES_SESSION_ENV);
    copyIdentityFromSession(IMCODES_SESSION_LABEL_ENV);
    copyIdentityFromSession(HOOK_SESSION_CREDENTIAL_ENV);
    copyIdentityFromSession(IMCODES_HOME_ENV);
    copyIdentityFromSession(SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID);
    copyIdentityFromSession(SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH);
    if (state.config.authMode === 'pat-env') {
      copyFromProcess(state.config.accessTokenEnvVar);
    }
    return env;
  }

  private buildMcpServers(state: QoderSessionState): QoderOptions['mcpServers'] | undefined {
    if (state.mcpStatus.status === MEMORY_MCP_STATUS.DEGRADED
      && state.mcpStatus.degradedReasons?.includes(QODER_READINESS_REASON.MCP_IDENTITY_MISSING)) {
      return undefined;
    }
    const server = getDefaultMcpServers({
      sessionKey: state.routeId,
      sessionName: state.sessionName,
      projectName: state.projectName,
      serverId: state.serverId,
      cwd: state.cwd,
      env: state.env,
    })[IMCODES_MEMORY_MCP_SERVER_NAME];
    return {
      [IMCODES_MEMORY_MCP_SERVER_NAME]: {
        type: 'stdio',
        command: server.command,
        args: [...server.args],
        env: server.env,
      },
    };
  }

  private async evaluateToolExecutionGuard(
    state: QoderSessionState,
    params: { toolName: string; input: Record<string, unknown>; cwd?: string; toolUseId: string },
  ): Promise<{ allow: true } | { allow: false; reason: string; interrupt?: boolean }> {
    if (state.cancelled) {
      return { allow: false, reason: 'Qoder turn is cancelling', interrupt: true };
    }
    if (!this.toolExecutionGuard) {
      return { allow: true };
    }
    try {
      const decision = await this.toolExecutionGuard(state.routeId, {
        toolName: params.toolName,
        input: params.input,
        cwd: params.cwd ?? state.cwd,
        toolUseId: params.toolUseId,
      });
      if (!decision.allow) {
        return { allow: false, reason: decision.reason, interrupt: false };
      }
      return { allow: true };
    } catch (err) {
      if (this.participantTurnResolver?.(state.routeId) === true) {
        logger.warn({ provider: this.id, routeId: state.routeId, err }, 'Qoder tool execution guard failed during participant turn; failing closed');
        return { allow: false, reason: 'Sensitive path policy: verification failed', interrupt: false };
      }
      logger.warn({ provider: this.id, routeId: state.routeId, err }, 'Qoder tool execution guard failed; allowing approval flow');
      return { allow: true };
    }
  }

  private async handlePreToolUseHook(
    state: QoderSessionState,
    hookInput: QoderHookInput,
    toolUseID: string | undefined,
  ): Promise<QoderHookJSONOutput> {
    if (hookInput.hook_event_name !== 'PreToolUse') return {};
    if (hookInput.tool_name === 'AskUserQuestion') return {};
    const input = isRecord(hookInput.tool_input)
      ? hookInput.tool_input
      : { value: hookInput.tool_input };
    const toolUseId = readString(toolUseID) ?? readString(hookInput.tool_use_id) ?? randomUUID();
    const guard = await this.evaluateToolExecutionGuard(state, {
      toolName: hookInput.tool_name,
      input,
      cwd: readString(hookInput.cwd) ?? state.cwd,
      toolUseId,
    });
    if (!guard.allow) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: guard.reason,
        },
      };
    }
    return {};
  }

  private async handleCanUseTool(
    state: QoderSessionState,
    toolName: string,
    input: Record<string, unknown>,
    options: { toolUseID?: string; signal?: AbortSignal; title?: string; description?: string },
  ): Promise<QoderPermissionResult> {
    if (state.cancelled) return { behavior: 'deny', message: 'Qoder turn is cancelling', interrupt: true };
    const toolUseId = readString(options.toolUseID) ?? randomUUID();
    if (toolName === 'AskUserQuestion') {
      const answer = await this.questions.wait(state.routeId, {
        timeoutMs: ASK_QUESTION_WAIT_MS,
        fallback: null,
        signal: options.signal,
        toolUseId,
      });
      if (answer === null) {
        if (state.cancelled || options.signal?.aborted) {
          return { behavior: 'deny', message: 'Qoder turn cancelled before question was answered', interrupt: true };
        }
        return { behavior: 'allow', updatedInput: input };
      }
      const answers: Record<string, string> = {};
      const rawQuestions = Array.isArray(input.questions) ? input.questions : undefined;
      if (rawQuestions) {
        const descriptors = rawQuestions.map((item) => (isRecord(item)
          ? {
              question: typeof item.question === 'string' ? item.question : '',
              header: typeof item.header === 'string' ? item.header : undefined,
              multiSelect: item.multiSelect === true,
            }
          : { question: '' }));
        const parsed = parseAskQuestionAnswers(descriptors, answer);
        for (let i = 0; i < descriptors.length; i += 1) {
          const q = descriptors[i]!;
          if (!q.question.trim()) continue;
          answers[q.question] = (parsed[i] ?? []).join(', ');
        }
      } else if (typeof input.question === 'string' && input.question.trim()) {
        const parsed = parseAskQuestionAnswers(
          [{
            header: typeof input.header === 'string' ? input.header : undefined,
            multiSelect: input.multiSelect === true,
          }],
          answer,
        );
        answers[input.question] = (parsed[0] ?? []).join(', ');
      }
      if (Object.keys(answers).length === 0) {
        answers.answer = answer;
      }
      return {
        behavior: 'allow',
        updatedInput: {
          ...input,
          ...(rawQuestions ? { questions: rawQuestions } : {}),
          answers,
        },
      };
    }
    const guard = await this.evaluateToolExecutionGuard(state, {
      toolName,
      input,
      cwd: state.cwd,
      toolUseId,
    });
    if (!guard.allow) {
      return { behavior: 'deny', message: guard.reason, interrupt: guard.interrupt ?? false };
    }
    if (state.config.autoApprovePermissions) {
      return { behavior: 'allow' };
    }
    const approvalId = `qoder:${state.routeId}:${state.activeGeneration}:${toolUseId}`;
    const description = options.description
      ?? options.title
      ?? `${toolName} wants to run`;
    this.emitApproval(state.routeId, {
      id: approvalId,
      tool: toolName,
      description,
      provider: this.id,
      providerGeneration: state.activeGeneration,
      providerToolUseId: toolUseId,
      inputPreview: previewQoderValue(input),
    });
    const approved = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        state.pendingApprovals.delete(approvalId);
        resolve(false);
      }, state.config.approvalBridgeTimeoutMs);
      timer.unref?.();
      const pending: PendingApproval = {
        id: approvalId,
        generation: state.activeGeneration,
        toolUseId,
        resolve,
        timer,
      };
      state.pendingApprovals.set(approvalId, pending);
      options.signal?.addEventListener('abort', () => {
        if (!state.pendingApprovals.has(approvalId)) return;
        clearTimeout(timer);
        state.pendingApprovals.delete(approvalId);
        resolve(false);
      }, { once: true });
    });
    if (!approved) return { behavior: 'deny', message: 'Denied by IM.codes approval policy', interrupt: false };
    return { behavior: 'allow' };
  }

  private async consumeQuery(sessionId: string, state: QoderSessionState, generation: number, query: QoderQuery): Promise<void> {
    let streamError: unknown;
    try {
      for await (const message of query) {
        if (this.isStale(state, generation)) continue;
        this.handleMessage(sessionId, state, generation, message);
      }
    } catch (err) {
      streamError = err;
      throw err;
    } finally {
      if (state.activeQuery === query) state.activeQuery = undefined;
      if (streamError === undefined && !this.isStale(state, generation) && state.completedGeneration !== generation) {
        this.finishWithError(sessionId, state, generation, this.makeError(
          PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          'Qoder SDK stream ended without a terminal result.',
          true,
          { reason: QODER_READINESS_REASON.RUNTIME_INCOMPATIBLE },
        ));
      }
    }
  }

  private handleMessage(sessionId: string, state: QoderSessionState, generation: number, msg: QoderSdkMessage): void {
    if (!isRecord(msg) || this.isStale(state, generation)) return;
    const qoderSessionId = readString(msg.session_id);
    if (qoderSessionId && !state.qoderSessionId) {
      state.qoderSessionId = qoderSessionId;
      this.emitSessionInfo(sessionId, { resumeId: undefined, model: state.effectiveModel });
    }
    const parentToolUseId = 'parent_tool_use_id' in msg ? readString(msg.parent_tool_use_id) : undefined;
    const isSubagent = parentToolUseId !== undefined;
    if (isSubagent && (msg.type === 'stream_event' || msg.type === 'assistant')) {
      state.sawSubagentActivityInTurn = true;
    }
    switch (msg.type) {
      case 'system':
        this.handleSystemMessage(sessionId, state, msg);
        return;
      case 'stream_event':
        this.handleStreamEvent(sessionId, state, generation, msg.event, isSubagent, parentToolUseId);
        return;
      case 'assistant':
        this.handleAssistantMessage(sessionId, state, generation, msg, isSubagent, parentToolUseId);
        return;
      case 'result':
        this.handleResultMessage(sessionId, state, generation, msg);
        return;
      case 'prompt_suggestion':
      case 'user':
        return;
      default:
        this.recordUnknown(state, `message:${String(msg.type)}`);
    }
  }

  private handleSystemMessage(sessionId: string, state: QoderSessionState, msg: Record<string, unknown>): void {
    if (msg.subtype === 'init') {
      const model = readString(msg.model);
      if (model) {
        state.effectiveModel = model;
        this.emitSessionInfo(sessionId, { model });
      }
      const mcpStatuses = Array.isArray(msg.mcp_servers)
        ? msg.mcp_servers.filter(isRecord).map((entry) => ({
            name: String(entry.name ?? ''),
            status: String(entry.status ?? 'pending') as QoderMcpServerStatus['status'],
          }))
        : undefined;
      state.mcpStatus = mcpStatusFromQoder(mcpStatuses as QoderMcpServerStatus[] | undefined);
      state.readiness.mcpStatus = state.mcpStatus.status;
      state.readiness.sendReady = 'ready';
      return;
    }
    if (msg.subtype === 'status') {
      if (msg.status === 'compacting') {
        state.compacting = true;
        this.emitStatus(sessionId, { status: 'compacting', label: 'Compacting conversation...' });
        return;
      }
      if (msg.status === null || msg.status === undefined) {
        state.compacting = false;
        this.emitStatus(sessionId, { status: null, label: null });
        return;
      }
      if (typeof msg.status === 'string') {
        const status = readString(msg.status);
        state.compacting = false;
        this.emitStatus(sessionId, status ? { status, label: status.replace(/_/g, ' ') } : { status: null, label: null });
        return;
      }
      const statusRecord = isRecord(msg.status) ? msg.status : undefined;
      const status = readString(statusRecord?.status) ?? readString(statusRecord?.type);
      if (status === 'compacting') {
        state.compacting = true;
        this.emitStatus(sessionId, { status: 'compacting', label: 'Compacting conversation...' });
      } else {
        state.compacting = false;
        this.emitStatus(sessionId, status ? { status, label: status.replace(/_/g, ' ') } : { status: null, label: null });
      }
      return;
    }
    if (msg.subtype === 'compact_boundary') {
      state.compacting = true;
      this.emitStatus(sessionId, {
        status: 'compacting',
        label: 'Compacting conversation...',
      });
      return;
    }
    if (msg.subtype === 'task_started' || msg.subtype === 'task_progress' || msg.subtype === 'task_notification') {
      this.emitStatus(sessionId, {
        status: `qoder_${String(msg.subtype)}`,
        label: readString(msg.summary) ?? readString(msg.description) ?? 'Qoder task update',
      });
      return;
    }
    if (msg.subtype === 'permission_denied') {
      this.emitStatus(sessionId, { status: 'qoder_permission_denied', label: 'Qoder permission denied' });
      return;
    }
    this.recordUnknown(state, `system:${String(msg.subtype)}`);
  }

  private handleStreamEvent(
    sessionId: string,
    state: QoderSessionState,
    generation: number,
    event: unknown,
    isSubagent = false,
    parentToolUseId?: string,
  ): void {
    if (!isRecord(event)) return;
    const type = readString(event.type);
    if (type === 'message_start') {
      if (isSubagent) return;
      const message = isRecord(event.message) ? event.message : undefined;
      const rawMessageId = readString(message?.id);
      const messageId = rawMessageId ?? `${sessionId}:qoder:${generation}`;
      const model = readString(message?.model);
      const usage = isRecord(message?.usage) ? message.usage : undefined;
      const rawRequestId = usage ? readString(usage.request_id) : undefined;
      state.currentMessageId = messageId;
      state.currentText = '';
      if (model && model !== state.effectiveModel) {
        state.effectiveModel = model;
        this.emitSessionInfo(sessionId, { model });
      }
      this.reconcileMainRequest(state, {
        source: 'message_start',
        messageId: rawMessageId,
        requestId: rawRequestId,
        model: model ?? state.effectiveModel,
      });
      if (usage) {
        this.recordLiveUsage(sessionId, state, usage, {
          messageId: rawMessageId,
          model,
          emitMessageId: messageId,
        });
      }
      return;
    }
    if (type === 'message_delta') {
      if (isSubagent) return;
      const delta = isRecord(event.delta) ? event.delta : undefined;
      const usage = isRecord(event.usage) ? event.usage : isRecord(delta?.usage) ? delta.usage : undefined;
      const deltaMessageId = readString(event.message_id);
      const deltaRequestId = (usage ? readString(usage.request_id) : undefined) ?? readString(event.request_id);
      const deltaModel = readString(event.model) ?? readString(delta?.model);
      const isAnonymous = !deltaMessageId && !deltaRequestId;
      if (isAnonymous) {
        if (!state.usageTracker?.streamOpen) return;
        if (deltaModel && state.usageTracker.model && deltaModel !== state.usageTracker.model) return;
      } else {
        this.reconcileMainRequest(state, {
          source: 'message_delta',
          messageId: deltaMessageId,
          requestId: deltaRequestId,
          model: deltaModel,
        });
      }
      if (usage) {
        const fallbackMessageId = state.usageTracker?.messageId ?? state.currentMessageId ?? `${sessionId}:qoder:${generation}`;
        this.recordLiveUsage(sessionId, state, usage, {
          messageId: deltaMessageId,
          model: deltaModel,
          emitMessageId: deltaMessageId ?? fallbackMessageId,
        });
      }
      return;
    }
    if (type === 'message_stop') {
      if (!isSubagent && state.usageTracker) {
        state.usageTracker.streamOpen = false;
      }
      return;
    }
    if (type === 'content_block_start') {
      const index = readNumber(event.index) ?? state.toolBlocksByIndex.size;
      const block = isRecord(event.content_block) ? event.content_block : undefined;
      if (block?.type === 'tool_use') {
        const tool: ActiveToolBlock = {
          id: readString(block.id) ?? randomUUID(),
          name: readString(block.name) ?? 'tool',
          inputText: '',
          input: isRecord(block.input) ? safeJson(block.input) : undefined,
        };
        state.activeTools.set(tool.id, tool);
        state.toolBlocksByIndex.set(index, tool);
        this.emitTool(sessionId, {
          id: tool.id,
          name: tool.name,
          status: 'running',
          input: tool.input,
          detail: { kind: 'qoderTool', input: tool.input },
        });
      }
      return;
    }
    if (type === 'content_block_delta') {
      const delta = isRecord(event.delta) ? event.delta : {};
      const deltaType = readString(delta.type);
      if (deltaType === 'text_delta') {
        const text = readString(delta.text) ?? '';
        if (isSubagent) {
          this.emitDelta(sessionId, {
            messageId: parentToolUseId
              ? `${state.currentMessageId ?? `${sessionId}:qoder:${generation}`}:subagent:${parentToolUseId}`
              : `${state.currentMessageId ?? `${sessionId}:qoder:${generation}`}:subagent`,
            type: 'text',
            delta: text,
            role: 'assistant',
          });
          return;
        }
        state.currentText += text;
        const messageId = state.currentMessageId ?? `${sessionId}:qoder:${generation}`;
        state.currentMessageId = messageId;
        this.emitDelta(sessionId, {
          messageId,
          type: 'text',
          delta: text,
          role: 'assistant',
        });
        return;
      }
      if (deltaType === 'thinking_delta') {
        this.emitStatus(sessionId, { status: 'thinking', label: 'Thinking...' });
        return;
      }
      if (deltaType === 'input_json_delta') {
        const index = readNumber(event.index);
        const tool = index === undefined ? undefined : state.toolBlocksByIndex.get(index);
        if (!tool) return;
        tool.inputText += readString(delta.partial_json) ?? '';
        try {
          tool.input = JSON.parse(tool.inputText);
        } catch {
          tool.input = tool.inputText.slice(0, 4096);
        }
        this.emitDelta(sessionId, {
          messageId: state.currentMessageId ?? `${sessionId}:qoder:${generation}`,
          type: 'tool_use',
          delta: '',
          role: 'assistant',
          toolUse: {
            id: tool.id,
            name: tool.name,
            status: 'running',
            input: safeJson(tool.input),
            detail: { kind: 'qoderTool', input: safeJson(tool.input) },
          },
        });
        return;
      }
    }
    if (type === 'content_block_stop') {
      const index = readNumber(event.index);
      const tool = index === undefined ? undefined : state.toolBlocksByIndex.get(index);
      if (tool) {
        this.emitTool(sessionId, {
          id: tool.id,
          name: tool.name,
          status: 'complete',
          input: safeJson(tool.input),
          detail: { kind: 'qoderTool', input: safeJson(tool.input) },
        });
      }
      return;
    }
    this.recordUnknown(state, `stream_event:${type ?? 'unknown'}`);
  }

  private handleAssistantMessage(
    sessionId: string,
    state: QoderSessionState,
    generation: number,
    msg: Record<string, unknown>,
    isSubagent = false,
    parentToolUseId?: string,
  ): void {
    if (msg.isVisibleInTranscriptOnly === true) return;
    const message = isRecord(msg.message) ? msg.message : undefined;
    const model = readString(message?.model);
    const usage = !isSubagent && isRecord(message?.usage) ? message.usage : undefined;
    const asstMessageId = readString(message?.id);
    const asstRequestId = usage ? readString(usage.request_id) : undefined;
    if (!isSubagent) {
      if (model && model !== state.effectiveModel) {
        state.effectiveModel = model;
        this.emitSessionInfo(sessionId, { model });
      }
      this.reconcileMainRequest(state, {
        source: 'assistant',
        messageId: asstMessageId,
        requestId: asstRequestId,
        model: model ?? state.effectiveModel,
      });
    }
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text') {
        const text = readString(block.text) ?? '';
        if (!text) continue;
        if (isSubagent) {
          this.emitDelta(sessionId, {
            messageId: readString(msg.uuid)
              ?? `${state.currentMessageId ?? `${sessionId}:qoder:${generation}`}:subagent:${parentToolUseId ?? 'sub'}`,
            type: 'text',
            delta: text,
            role: 'assistant',
          });
          continue;
        }
        if (text === state.currentText) continue;
        state.currentText = text;
        this.emitDelta(sessionId, {
          messageId: state.currentMessageId ?? readString(msg.uuid) ?? `${sessionId}:qoder:${generation}`,
          type: 'text',
          delta: state.currentText,
          role: 'assistant',
        });
      }
      if (block.type === 'tool_use') {
        const tool: ActiveToolBlock = {
          id: readString(block.id) ?? randomUUID(),
          name: readString(block.name) ?? 'tool',
          inputText: '',
          input: isRecord(block.input) ? safeJson(block.input) : undefined,
        };
        this.emitTool(sessionId, {
          id: tool.id,
          name: tool.name,
          status: 'running',
          input: tool.input,
          detail: { kind: 'qoderTool', input: tool.input },
        });
      }
    }
    if (usage) {
      this.recordLiveUsage(sessionId, state, usage, {
        messageId: asstMessageId,
        model,
        emitMessageId: asstMessageId ?? readString(msg.uuid) ?? state.currentMessageId ?? `${sessionId}:qoder:${generation}`,
      });
    }
  }

  private reconcileMainRequest(
    state: QoderSessionState,
    meta: {
      source: 'message_start' | 'message_delta' | 'assistant';
      messageId?: string;
      requestId?: string;
      model?: string;
    },
  ): boolean {
    const tracker = state.usageTracker;
    const targetModel = meta.model ?? state.effectiveModel;
    const modelMatches = !meta.model || !tracker?.model || meta.model === tracker.model;
    let sameRequest = false;

    if (tracker && modelMatches) {
      if (meta.source === 'message_start') {
        sameRequest = false;
      } else if (meta.requestId && tracker.requestId) {
        sameRequest = meta.requestId === tracker.requestId;
      } else if (meta.messageId && tracker.messageId) {
        sameRequest = meta.messageId === tracker.messageId;
      } else if (meta.source === 'message_delta') {
        sameRequest = tracker.streamOpen
          && (!meta.requestId || !tracker.requestId)
          && (!meta.messageId || !tracker.messageId);
      } else if (meta.source === 'assistant') {
        sameRequest = !tracker.sealedByAssistant
          && (!meta.requestId || !tracker.requestId)
          && (!meta.messageId || !tracker.messageId);
      }
    }

    if (sameRequest && tracker) {
      if (meta.requestId && !tracker.requestId) tracker.requestId = meta.requestId;
      if (meta.messageId && !tracker.messageId) tracker.messageId = meta.messageId;
      if (meta.model && !tracker.model) tracker.model = meta.model;
      if (meta.source === 'assistant') tracker.sealedByAssistant = true;
      return true;
    }

    state.mainRequestCountInTurn += 1;
    state.lastAssistantUsage = undefined;
    state.usageTracker = {
      messageId: meta.messageId,
      requestId: meta.requestId,
      model: targetModel,
      streamOpen: meta.source === 'message_start',
      sealedByAssistant: meta.source === 'assistant',
    };
    return false;
  }

  private recordLiveUsage(
    sessionId: string,
    state: QoderSessionState,
    rawUsage: unknown,
    meta: {
      messageId?: string;
      model?: string;
      emitMessageId?: string;
    },
  ): void {
    const emitModel = meta.model ?? state.effectiveModel;
    const normalized = normalizeProviderUsage(rawUsage, undefined, emitModel);
    if (!normalized) return;

    const effective = mergeProviderUsage(state.lastAssistantUsage, normalized);
    state.lastAssistantUsage = effective;
    this.emitUsage(sessionId, {
      ...(meta.emitMessageId ? { messageId: meta.emitMessageId } : {}),
      usage: { ...effective },
      ...(emitModel ? { model: emitModel } : {}),
    });
  }

  private finalizeTurnUsage(
    sessionId: string,
    state: QoderSessionState,
    msg: Record<string, unknown>,
    messageId: string,
  ): NonNullable<ProviderUsageUpdate['usage']> | undefined {
    const numTurns = readNumber(msg.num_turns);
    const resultUsage = normalizeProviderUsage(msg.usage, msg.modelUsage, state.effectiveModel);
    const resultAttributionSafe = !state.sawSubagentActivityInTurn
      && state.mainRequestCountInTurn <= 1
      && (numTurns === undefined || numTurns <= 1)
      && !hasOtherModelInModelUsage(msg.modelUsage, state.effectiveModel);
    const matchedWindow = (state.effectiveModel || resultAttributionSafe ? resultUsage?.model_context_window : undefined)
      ?? extractModelContextWindow(msg.modelUsage, state.effectiveModel);
    const previous = state.lastAssistantUsage;
    let exactUsage: NonNullable<ProviderUsageUpdate['usage']> | undefined;
    if (previous) {
      const explicitOrMatchedWindow = previous.model_context_window ?? matchedWindow;
      exactUsage = {
        ...previous,
        ...(resultAttributionSafe && previous.output_tokens === undefined && resultUsage?.output_tokens !== undefined
          ? { output_tokens: resultUsage.output_tokens }
          : {}),
        ...(explicitOrMatchedWindow !== undefined ? { model_context_window: explicitOrMatchedWindow } : {}),
      };
    } else if (resultAttributionSafe) {
      exactUsage = resultUsage
        ? {
            ...resultUsage,
            ...(matchedWindow !== undefined ? { model_context_window: matchedWindow } : {}),
          }
        : undefined;
    } else if (matchedWindow !== undefined) {
      exactUsage = { model_context_window: matchedWindow };
    }
    if (!exactUsage) return undefined;
    this.emitUsage(sessionId, {
      messageId,
      finalized: true,
      usage: { ...exactUsage },
      ...(state.effectiveModel ? { model: state.effectiveModel } : {}),
    });
    return exactUsage;
  }

  private handleResultMessage(sessionId: string, state: QoderSessionState, generation: number, msg: Record<string, unknown>): void {
    if (state.completedGeneration === generation) return;
    const messageId = readString(msg.uuid) ?? state.currentMessageId ?? `${sessionId}:qoder-result:${generation}`;
    if (msg.subtype === 'success') {
      const content = readString(msg.result) ?? state.currentText;
      const rawTotalMeta = normalizeUsage(msg.usage);
      const rawTotalUsage = normalizeProviderUsage(msg.usage);
      const finalizedUsage = this.finalizeTurnUsage(sessionId, state, msg, messageId);
      const hasDistinctTotal = Boolean(rawTotalMeta?.usage && usageDiffersFromTotal(finalizedUsage, rawTotalUsage));
      this.finishWithComplete(sessionId, state, generation, {
        id: messageId,
        sessionId,
        kind: 'text',
        role: 'assistant',
        content,
        timestamp: Date.now(),
        status: 'complete',
        metadata: {
          provider: this.id,
          ...(state.effectiveModel ? { model: state.effectiveModel } : {}),
          ...(finalizedUsage ? { usage: { ...finalizedUsage } } : {}),
          ...(hasDistinctTotal ? { totalUsage: rawTotalMeta!.usage } : {}),
          ...(isSessionControlCommandText(content, 'compact') ? { [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact' } : {}),
        },
      });
      return;
    }
    this.finalizeTurnUsage(sessionId, state, msg, messageId);
    const errors = Array.isArray(msg.errors) ? msg.errors.map(redactQoderDiagnostic) : [];
    this.finishWithError(sessionId, state, generation, this.makeError(
      PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      errors[0] ?? 'Qoder turn failed',
      false,
      { errors },
    ));
  }

  private finishWithComplete(sessionId: string, state: QoderSessionState, generation: number, message: AgentMessage): void {
    if (this.isStale(state, generation)) return;
    state.completedGeneration = generation;
    this.settleActiveTurn(state);
    state.activeInput?.close();
    state.activeInput = undefined;
    state.activeNotificationAdmissions.clear();
    state.inFlight = false;
    state.cancelled = false;
    state.compacting = false;
    state.usageTracker = undefined;
    state.lastAssistantUsage = undefined;
    state.sawSubagentActivityInTurn = false;
    state.mainRequestCountInTurn = 0;
    state.activeQuery = undefined;
    this.denyPendingApprovals(state, 'Qoder turn completed');
    this.emitComplete(sessionId, message);
    this.emitStatus(sessionId, { status: null, label: null });
  }

  private finishWithError(sessionId: string, state: QoderSessionState, generation: number, error: ProviderError): void {
    if (state.activeGeneration !== generation || state.completedGeneration === generation) return;
    state.completedGeneration = generation;
    this.settleActiveTurn(state);
    state.activeInput?.close();
    state.activeInput = undefined;
    state.activeNotificationAdmissions.clear();
    state.inFlight = false;
    state.compacting = false;
    state.usageTracker = undefined;
    state.lastAssistantUsage = undefined;
    state.sawSubagentActivityInTurn = false;
    state.mainRequestCountInTurn = 0;
    state.activeQuery = undefined;
    this.denyPendingApprovals(state, error.message);
    this.emitError(sessionId, error);
    this.emitStatus(sessionId, { status: null, label: null });
  }

  private async cleanupState(state: QoderSessionState, reason: string): Promise<void> {
    const wasActive = state.inFlight || state.compacting;
    this.settleActiveTurn(state);
    state.activeInput?.close();
    state.activeInput = undefined;
    state.activeNotificationAdmissions.clear();
    state.cancelled = true;
    state.activeGeneration += 1;
    this.questions.release(state.routeId);
    this.denyPendingApprovals(state, `Qoder session cleanup: ${reason}`);
    await state.activeQuery?.close?.().catch(() => {});
    state.activeQuery = undefined;
    state.inFlight = false;
    state.compacting = false;
    state.usageTracker = undefined;
    state.lastAssistantUsage = undefined;
    state.sawSubagentActivityInTurn = false;
    state.mainRequestCountInTurn = 0;
    state.activeTools.clear();
    state.toolBlocksByIndex.clear();
    if (wasActive) {
      this.emitStatus(state.routeId, { status: null, label: null });
    }
  }

  private denyPendingApprovals(state: QoderSessionState, _reason: string): void {
    for (const pending of state.pendingApprovals.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    state.pendingApprovals.clear();
  }

  private isStale(state: QoderSessionState, generation: number): boolean {
    return state.activeGeneration !== generation || state.cancelled || state.completedGeneration === generation;
  }

  private normalizeQoderError(err: unknown): ProviderError {
    if (isRecord(err)) {
      const name = readString(err.name);
      const code = readString(err.code);
      if (name === 'AbortError' || code === 'ABORT_ERR') {
        return this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'Qoder turn cancelled', true);
      }
      if (name === 'ProtocolVersionMismatchError') {
        return this.makeError(PROVIDER_ERROR_CODES.CONFIG_ERROR, 'Qoder protocol version mismatch', false, {
          reason: QODER_READINESS_REASON.RUNTIME_INCOMPATIBLE,
        });
      }
      if (/auth/i.test(`${code ?? ''} ${String(err.message ?? '')}`)) {
        return this.makeError(PROVIDER_ERROR_CODES.AUTH_FAILED, 'Qoder authentication failed', false, {
          reason: QODER_READINESS_REASON.AUTH_FAILED,
        });
      }
    }
    return this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, redactQoderDiagnostic(err), false);
  }

  private makeError(code: string, message: string, recoverable: boolean, details?: unknown): ProviderError {
    return {
      code,
      message,
      recoverable,
      ...(details !== undefined ? { details } : {}),
    };
  }

  private recordUnknown(state: QoderSessionState, reason: string): void {
    state.lastUnknownMessages.push(reason);
    if (state.lastUnknownMessages.length > 16) state.lastUnknownMessages.shift();
  }

  private emitDelta(sessionId: string, delta: MessageDelta): void {
    for (const cb of this.deltaCallbacks) cb(sessionId, delta);
  }

  private emitComplete(sessionId: string, message: AgentMessage): void {
    for (const cb of this.completeCallbacks) cb(sessionId, message);
  }

  private emitError(sessionId: string, error: ProviderError): void {
    for (const cb of this.errorCallbacks) cb(sessionId, error);
  }

  private emitTool(sessionId: string, tool: ToolCallEvent): void {
    for (const cb of this.toolCallCallbacks) cb(sessionId, tool);
  }

  private emitApproval(sessionId: string, req: ApprovalRequest): void {
    for (const cb of this.approvalCallbacks) cb(sessionId, req);
  }

  private emitSessionInfo(sessionId: string, info: SessionInfoUpdate): void {
    for (const cb of this.sessionInfoCallbacks) cb(sessionId, info);
  }

  private emitStatus(sessionId: string, status: ProviderStatusUpdate): void {
    for (const cb of this.statusCallbacks) cb(sessionId, status);
  }

  private emitUsage(sessionId: string, update: ProviderUsageUpdate): void {
    for (const cb of this.usageCallbacks) cb(sessionId, update);
  }
}
