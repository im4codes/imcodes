import { ProviderStopConfirmation } from '../provider-stop-confirmation.js';
import { randomUUID } from 'node:crypto';
import type {
  TransportProvider,
  ProviderCapabilities,
  ProviderConfig,
  ProviderError,
  ProviderModelList,
  SessionConfig,
  SessionInfoUpdate,
  ProviderStatusUpdate,
  ProviderDelegationNotification,
  ToolCallEvent,
  ToolExecutionGuard,
  ApprovalRequest,
  RemoteSessionInfo,
  RemoteSessionListOptions,
} from '../transport-provider.js';
import {
  CONNECTION_MODES,
  normalizeProviderPayload,
  SESSION_OWNERSHIP,
  PROVIDER_ERROR_CODES,
} from '../transport-provider.js';
import type { AgentMessage, MessageDelta } from '../../../shared/agent-message.js';
import type { ProviderContextPayload } from '../../../shared/context-types.js';
import { MEMORY_MCP_STATUS, type MemoryMcpProviderStatusView } from '../../../shared/memory-ws.js';
import {
  SESSION_CONTROL_METADATA_COMMAND_FIELD,
  isSessionControlCommandText,
} from '../../../shared/session-control-commands.js';
import type { TransportAttachment } from '../../../shared/transport-attachments.js';
import logger from '../../util/logger.js';
import { composeMessageSideProviderPrompt, getProviderSystemTextParts } from '../provider-context-routing.js';
import { rematerializeOutboundPayload } from '../transport-runtime-assembly.js';
import {
  buildCopilotClientOptions,
  resolveCopilotExplicitBinaryPathSync,
  resolveCopilotStandaloneBinaryPathSync,
} from '../copilot-runtime-config.js';
import { isCopilotAutoModel } from '../../../shared/copilot-models.js';
import { type TransportEffortLevel } from '../../../shared/effort-levels.js';
import { getDefaultMcpServers } from './getDefaultMcpServers.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
  type AgentDelegationNotificationResult,
} from '../../../shared/agent-delegation.js';
import {
  NATIVE_AGENT_ADMISSION_MODES,
  collectNativeAgentRequestStrings,
  type NativeCollaborationGate,
} from '../../../shared/native-collaboration-policy.js';
import { COPILOT_NATIVE_AGENT_TOOLS } from '../native-agent-fence.js';
import { PendingQuestionRegistry, type InteractiveQuestionAnswerer, type ResolvedQuestionStatus } from '../pending-question-registry.js';
import { ASK_QUESTION_WAIT_MS } from '../../../shared/ask-question-timing.js';
import { isAskQuestionToolName } from '../../../shared/ask-question-normalize.js';
import { INTERACTIVE_QUESTION_TOOL_NAME } from '../../../shared/codex-user-input.js';
import type {
  CopilotSession,
  CreateSessionOptions,
  GetAuthStatusResponse,
  GetStatusResponse,
  MessageOptions,
  Model,
  PermissionRequestResult,
  ResumeSessionOptions,
  SessionHooks,
  SessionListFilter,
  SessionMetadata,
  UserInputRequest,
  UserInputResponse,
} from '@microsoft/copilot-sdk';

type PreToolUseHookHandler = NonNullable<SessionHooks['onPreToolUse']>;
type PreToolUseHookInput = Parameters<PreToolUseHookHandler>[0];
type PreToolUseHookOutput = Awaited<ReturnType<PreToolUseHookHandler>>;
export type CopilotPermissionMode = NonNullable<NonNullable<CreateSessionOptions['permissions']>['mode']>;
export type CopilotPermissionModeResult = NonNullable<CopilotSession['permissionModeResult']>;

const COPILOT_PERMISSION_MODES: readonly CopilotPermissionMode[] = ['manual', 'assisted', 'allow-all'];

export function resolveCopilotPermissionPosture(
  providerConfig: Record<string, unknown> | null | undefined,
  sessionSettings?: SessionConfig['settings'] | null,
): {
  maxPermissions: boolean;
  permissionMode: CopilotPermissionMode;
  autoApprovePermissions: boolean;
} {
  const settingsRecord = sessionSettings && typeof sessionSettings === 'object' && !Array.isArray(sessionSettings)
    ? sessionSettings
    : undefined;
  const merged = { ...(providerConfig ?? {}), ...(settingsRecord ?? {}) };
  const maxPermissions = merged.dangerouslySkipPermissions !== false;
  const requested = typeof merged.permissionMode === 'string' ? merged.permissionMode.trim() : undefined;
  const explicit = COPILOT_PERMISSION_MODES.includes(requested as CopilotPermissionMode)
    ? (requested as CopilotPermissionMode)
    : undefined;
  const permissionMode: CopilotPermissionMode = explicit ?? (maxPermissions ? 'allow-all' : 'manual');
  const autoApprovePermissions = maxPermissions && permissionMode !== 'manual' && permissionMode !== 'assisted';
  return { maxPermissions, permissionMode, autoApprovePermissions };
}

const COPILOT_NATIVE_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(COPILOT_NATIVE_AGENT_TOOLS);

/** The Copilot SDK pre-tool-use hook output this provider returns. */
const MIN_PROTOCOL_VERSION = 4;
const COMPATIBLE_CLI_RANGE = '>=1.0.31';
const DEFAULT_APPROVAL_TIMEOUT_MS = 30_000;

export interface CopilotSdkRuntimeHooks {
  loadSdk(): Promise<typeof import('@microsoft/copilot-sdk')>;
}

export const copilotSdkRuntimeHooks: CopilotSdkRuntimeHooks = {
  loadSdk: async () => import('@microsoft/copilot-sdk'),
};

type CopilotSessionLike = {
  sessionId: string;
  permissionModeResult?: CopilotPermissionModeResult;
  send(options: MessageOptions): Promise<string | void>;
  abort(): Promise<void>;
  setModel(model: string, options?: Record<string, unknown>): Promise<void>;
  on(handler: (event: Record<string, any>) => void): () => void;
  rpc?: {
    history?: {
      compact?: (params?: {
        customInstructions?: string;
        trigger?: 'manual' | 'model_switch';
        tokenLimit?: number;
      }) => Promise<CopilotCompactResultLike>;
    };
    permissions?: {
      setMode?: (params: {
        mode: CopilotPermissionMode;
      }) => Promise<CopilotPermissionModeResult>;
    };
  };
  disconnect?(): Promise<void>;
};

type CopilotClientLike = {
  start(): Promise<void>;
  stop(): Promise<Error[] | void>;
  getStatus(): Promise<GetStatusResponse>;
  getAuthStatus(): Promise<GetAuthStatusResponse>;
  createSession(config: CreateSessionOptions): Promise<CopilotSessionLike>;
  resumeSession(sessionId: string, config: ResumeSessionOptions): Promise<CopilotSessionLike>;
  listSessions(filter?: SessionListFilter): Promise<SessionMetadata[]>;
  deleteSession(sessionId: string): Promise<void>;
  listModels(): Promise<Model[]>;
};

type CopilotOperation = 'idle' | 'turn' | 'compact' | 'cancelling';

type CopilotCompactResultLike = {
  success?: boolean;
  error?: string;
  tokensRemoved?: number;
  messagesRemoved?: number;
  summaryContent?: string;
  checkpointNumber?: number;
  checkpointPath?: string;
  requestId?: string;
};

interface PendingApproval {
  routeId: string;
  requestId: string;
  generation: number;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (result: PermissionRequestResult) => void;
}

interface CopilotSessionState {
  routeId: string;
  sessionName?: string;
  projectName?: string;
  serverId?: string;
  sessionId: string;
  session: CopilotSessionLike;
  cwd: string;
  model?: string;
  effort?: TransportEffortLevel;
  sessionSettings?: SessionConfig['settings'];
  permissionMode: CopilotPermissionMode;
  autoApprovePermissions: boolean;
  currentMessageId: string | null;
  currentText: string;
  completionEmittedForCurrentTurn: boolean;
  /** Per-turn token usage from copilot's `assistant.usage` event. The
   *  upstream `@microsoft/copilot-sdk` ships ALL four fields (verified against
   *  generated/session-events.d.ts) — read them all cleanly. */
  currentOutputTokens?: number;
  currentInputTokens?: number;
  currentCacheReadTokens?: number;
  currentCacheWriteTokens?: number;
  /** USD cost from copilot's billing breakdown — surfaced as `costUsd` in
   *  `usage.update` payload + `context_turn_usage.cost_usd`. */
  currentCostUsd?: number;
  currentInteractionId?: string;
  busy: boolean;
  operation: CopilotOperation;
  backgroundTainted: boolean;
  cancelRequested: boolean;
  cancelErrorEmitted: boolean;
  cancelSettlement: Promise<void> | null;
  compactCompletionEmitted: boolean;
  rotationInProgress: boolean;
  generation: number;
  configQueue: Promise<void>;
  detachedPromise: Promise<void>;
  resolveDetached: () => void;
  activeTurnGeneration: number;
  activeTurnReady: Promise<boolean> | null;
  resolveActiveTurnReady: ((ready: boolean) => void) | null;
  activeNotificationAdmissions: Map<string, Promise<AgentDelegationNotificationResult>>;
  lastStatusSignature: string | null;
  /** Stable IM.codes context already injected into this Copilot chat history. */
  sessionSystemTextInjected?: string;
  /** Stable IM.codes context carried by the accepted turn until Copilot reports it durable. */
  sessionSystemTextPending?: string;
  /** Set when client swap committed during auth refresh and session must rebind on next send. */
  needsRebindAfterAuthRefresh?: boolean;
  /** Bumped synchronously on cancel/end/detach so sends awaiting refresh/rebind abort instead of sending late. */
  cancelGeneration?: number;
  pendingApprovals: Map<string, PendingApproval>;
  unsubscribes: Array<() => void>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function mapEffortToCopilot(effort: TransportEffortLevel | undefined): 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  switch (effort) {
    case 'low': return 'low';
    case 'medium': return 'medium';
    case 'high': return 'high';
    case 'max': return 'xhigh';
    default: return undefined;
  }
}

interface CopilotModelCapability {
  supportsReasoningEffort?: boolean;
  supportedReasoningEfforts?: readonly string[];
}

const COPILOT_EFFORT_FALLBACK_ORDER: Partial<Record<TransportEffortLevel, readonly string[]>> = {
  max: ['max', 'xhigh', 'high', 'medium', 'low'],
  high: ['high', 'medium', 'low'],
  medium: ['medium', 'low', 'high'],
  low: ['low', 'minimal'],
};

function mapEffortForCopilotModel(
  model: string | undefined,
  effort: TransportEffortLevel | undefined,
  capability?: CopilotModelCapability,
): string | undefined {
  if (!effort || isCopilotAutoModel(model)) return undefined;
  if (capability?.supportsReasoningEffort === false) return undefined;
  const supported = capability?.supportedReasoningEfforts;
  if (supported && supported.length > 0) {
    const order = COPILOT_EFFORT_FALLBACK_ORDER[effort];
    if (!order) return undefined;
    for (const candidate of order) {
      if (supported.includes(candidate)) return candidate;
    }
    return undefined;
  }
  return mapEffortToCopilot(effort);
}

function isCompatibleCopilotCliVersion(version: string | undefined): boolean {
  if (!isNonEmptyString(version)) return false;
  const match = version.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major > 1) return true;
  if (major < 1) return false;
  return minor > 0 || patch >= 31;
}

function stringifyUnknown(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toAttachmentPayload(attachments: TransportAttachment[] | undefined): MessageOptions['attachments'] | undefined {
  if (!attachments?.length) return undefined;
  return attachments.map((attachment) => ({
    type: 'file' as const,
    path: attachment.daemonPath,
    ...(attachment.originalName ? { displayName: attachment.originalName } : {}),
  }));
}

function buildApprovalDescription(request: Record<string, unknown>): string {
  const kind = isNonEmptyString(request.kind) ? request.kind : 'tool';
  switch (kind) {
    case 'shell': {
      const command = isNonEmptyString(request.fullCommandText)
        ? request.fullCommandText
        : isNonEmptyString(request.command)
          ? request.command
          : stringifyUnknown(request);
      return command ? `Allow shell command: ${command}` : 'Allow shell command';
    }
    case 'write': {
      const filePath = isNonEmptyString(request.fileName)
        ? request.fileName
        : isNonEmptyString(request.filePath)
          ? request.filePath
          : undefined;
      return filePath ? `Allow file write: ${filePath}` : 'Allow file write';
    }
    case 'url': {
      const url = isNonEmptyString(request.url) ? request.url : undefined;
      return url ? `Allow URL access: ${url}` : 'Allow URL access';
    }
    case 'mcp': {
      const serverName = isNonEmptyString(request.serverName) ? request.serverName : 'mcp';
      const toolName = isNonEmptyString(request.toolName) ? request.toolName : 'tool';
      return `Allow MCP tool ${serverName}:${toolName}`;
    }
    case 'custom-tool': {
      const toolName = isNonEmptyString(request.toolName) ? request.toolName : 'custom-tool';
      return `Allow custom tool ${toolName}`;
    }
    case 'read': {
      const filePath = isNonEmptyString(request.path)
        ? request.path
        : isNonEmptyString(request.filePath)
          ? request.filePath
          : undefined;
      return filePath ? `Allow file read: ${filePath}` : 'Allow file read';
    }
    default:
      return `Allow ${kind} permission request`;
  }
}

function finiteNonNegative(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

function buildAnthropicSplitUsage(state: Pick<
  CopilotSessionState,
  'currentInputTokens' | 'currentOutputTokens' | 'currentCacheReadTokens' | 'currentCacheWriteTokens'
>): Record<string, number> | undefined {
  const totalInput = finiteNonNegative(state.currentInputTokens);
  const output = finiteNonNegative(state.currentOutputTokens);
  const cacheRead = finiteNonNegative(state.currentCacheReadTokens);
  const cacheWrite = finiteNonNegative(state.currentCacheWriteTokens);
  if (totalInput === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return undefined;
  }
  // Copilot v2 `AssistantUsageData.inputTokens` includes both `cacheReadTokens` and
  // `cacheWriteTokens`. `transport-relay.ts#normalizeUsageUpdatePayload` computes
  // `inputTokens = input_tokens + cache_creation_input_tokens`, and `maybeAutoCompact`
  // sums `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`, so
  // emit Anthropic-split uncached `input_tokens` (matching `codex-sdk.ts`) while
  // preserving `cache_read_input_tokens` and `cache_creation_input_tokens`.
  const uncachedInput = totalInput !== undefined
    ? Math.max(0, totalInput - (cacheRead ?? 0) - (cacheWrite ?? 0))
    : undefined;
  return {
    ...(uncachedInput !== undefined ? { input_tokens: uncachedInput } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_creation_input_tokens: cacheWrite } : {}),
  };
}

function toolFromEvent(event: Record<string, any>): ToolCallEvent | null {
  if (event.type === 'tool.execution_start') {
    return {
      id: String(event.data?.toolCallId ?? randomUUID()),
      name: String(event.data?.toolName ?? 'tool'),
      status: 'running',
      ...(event.data?.arguments !== undefined ? { input: event.data.arguments } : {}),
      detail: {
        kind: 'tool.execution_start',
        summary: String(event.data?.toolName ?? 'tool'),
        input: event.data?.arguments,
        meta: {
          ...(event.data?.mcpServerName ? { mcpServerName: event.data.mcpServerName } : {}),
          ...(event.data?.mcpToolName ? { mcpToolName: event.data.mcpToolName } : {}),
        },
        raw: event,
      },
    };
  }
  if (event.type === 'tool.execution_complete') {
    return {
      id: String(event.data?.toolCallId ?? randomUUID()),
      name: String(event.data?.toolName ?? 'tool'),
      status: event.data?.success === false ? 'error' : 'complete',
      ...(event.data?.result ? { output: stringifyUnknown(event.data.result.detailedContent ?? event.data.result.content ?? event.data.result.contents) } : {}),
      detail: {
        kind: 'tool.execution_complete',
        summary: String(event.data?.toolName ?? 'tool'),
        output: event.data?.result?.detailedContent ?? event.data?.result?.content ?? event.data?.result?.contents,
        meta: {
          success: event.data?.success,
          model: event.data?.model,
          interactionId: event.data?.interactionId,
          isUserRequested: event.data?.isUserRequested,
        },
        raw: event,
      },
    };
  }
  return null;
}

export class CopilotSdkProvider implements TransportProvider, InteractiveQuestionAnswerer {
  readonly id = 'copilot-sdk';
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
    supportedEffortLevels: ['low', 'medium', 'high', 'max'],
    contextSupport: 'degraded-message-side-context-mapping',
    activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
    // Native agent calls remain available; hooks.onPreToolUse only records
    // non-blocking policy metadata.
    nativeAgentAdmission: NATIVE_AGENT_ADMISSION_MODES.PRE_EXECUTION_GATE,
    compact: {
      execution: 'sdk-rpc',
      verified: true,
      completion: 'rpc-result-or-provider-event',
      cancellation: 'provider-cancel',
      // Clears its injected-system-text marker on every compaction (refreshSessionSystemText), so the next turn re-sends it.
      reassertsSessionSystemText: true,
    },
  };

  private config: ProviderConfig | null = null;
  private approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS;
  private sdk: typeof import('@microsoft/copilot-sdk') | null = null;
  private client: CopilotClientLike | null = null;
  private clientGeneration = 0;
  private pendingAuthRefresh = false;
  private authRefreshInFlight: Promise<void> | null = null;
  private modelCapabilities = new Map<string, CopilotModelCapability>();
  private sessions = new Map<string, CopilotSessionState>();
  private routeEpochs = new Map<string, number>();
  private nextRouteEpoch = 0;
  private readonly questions = new PendingQuestionRegistry<{ answer: string; wasFreeform: boolean }>();
  private readonly pendingQuestionChoices = new Map<string, string[]>();
  private userInputSeq = 0;
  private nativeCollaborationGate?: NativeCollaborationGate;
  private toolExecutionGuard?: ToolExecutionGuard;
  private participantTurnResolver?: (sessionId: string) => boolean;
  private poisonedSessionIds = new Set<string>();
  private deltaCallbacks: Array<(sessionId: string, delta: MessageDelta) => void> = [];
  private completeCallbacks: Array<(sessionId: string, message: AgentMessage) => void> = [];
  private errorCallbacks: Array<(sessionId: string, error: ProviderError) => void> = [];
  private toolCallCallbacks: Array<(sessionId: string, tool: ToolCallEvent) => void> = [];
  private sessionInfoCallbacks: Array<(sessionId: string, info: SessionInfoUpdate) => void> = [];
  private statusCallbacks: Array<(sessionId: string, status: ProviderStatusUpdate) => void> = [];
  private approvalCallbacks: Array<(sessionId: string, req: ApprovalRequest) => void> = [];

  resolvePendingQuestion(
    sessionName: string,
    answer: string,
    expectedToolUseId?: string,
    options?: { onBeforeSubmit?: () => boolean },
  ): ResolvedQuestionStatus {
    const trimmed = answer.trim();
    for (const [routeId, state] of this.sessions) {
      if ((state.sessionName ?? routeId) !== sessionName) continue;
      if (!this.questions.has(routeId)) return 'no_pending';
      const choices = this.pendingQuestionChoices.get(routeId) ?? [];
      return this.questions.resolveIfMatches(routeId, {
        answer: trimmed,
        wasFreeform: !choices.includes(trimmed),
      }, expectedToolUseId, options?.onBeforeSubmit);
    }
    return 'no_pending';
  }

  answerPendingQuestion(sessionName: string, answer: string, expectedToolUseId?: string): boolean {
    return this.resolvePendingQuestion(sessionName, answer, expectedToolUseId) === 'resolved';
  }

  hasPendingQuestion(sessionId: string, expectedToolUseId?: string): boolean {
    return this.questions.has(sessionId, expectedToolUseId);
  }

  async connect(config: ProviderConfig): Promise<void> {
    const sdk = await copilotSdkRuntimeHooks.loadSdk();
    const resolvedBinary = this.resolveBinaryPath(config);
    const clientOptions = buildCopilotClientOptions(sdk, resolvedBinary);
    const client = new sdk.CopilotClient(clientOptions) as unknown as CopilotClientLike;
    try {
      await client.start();
      const status = await client.getStatus();
      if (!isCompatibleCopilotCliVersion(status.version)) {
        throw this.makeError(
          PROVIDER_ERROR_CODES.CONFIG_ERROR,
          `Copilot CLI ${status.version ?? 'unknown'} is outside supported range ${COMPATIBLE_CLI_RANGE}`,
          false,
          status,
        );
      }
      if (typeof status.protocolVersion !== 'number' || status.protocolVersion < MIN_PROTOCOL_VERSION) {
        throw this.makeError(
          PROVIDER_ERROR_CODES.CONFIG_ERROR,
          `Copilot SDK protocol ${status.protocolVersion ?? 'unknown'} is below required ${MIN_PROTOCOL_VERSION} (tested with CLI ${COMPATIBLE_CLI_RANGE})`,
          false,
          status,
        );
      }
      const auth = await client.getAuthStatus();
      if (!auth.isAuthenticated) {
        throw this.makeError(
          PROVIDER_ERROR_CODES.AUTH_FAILED,
          auth.statusMessage || 'Copilot is not authenticated',
          false,
          auth,
        );
      }
      try {
        const rawModels = await client.listModels();
        this.cacheModelCapabilities(rawModels);
      } catch (error) {
        logger.warn({ provider: this.id, error }, 'Copilot listModels probe failed — continuing with connect');
      }
      this.sdk = sdk;
      this.client = client;
      this.clientGeneration += 1;
      this.config = config;
      this.approvalTimeoutMs = this.resolveApprovalTimeoutMs(config);
      logger.info({ provider: this.id, binary: resolvedBinary ?? 'default' }, 'Copilot SDK provider connected');
    } catch (error) {
      try { await client.stop(); } catch {}
      if (this.isProviderError(error)) throw error;
      throw this.normalizeConnectError(error);
    }
  }

  getMemoryMcpStatus(): MemoryMcpProviderStatusView {
    return {
      providerId: this.id,
      status: this.config && this.client ? MEMORY_MCP_STATUS.READY : MEMORY_MCP_STATUS.UNKNOWN,
      connected: Boolean(this.config && this.client),
      degradedReasons: [],
    };
  }

  getSessionDiagnostics(sessionId: string): Record<string, unknown> | null {
    const state = this.getSessionState(sessionId);
    if (!state) return null;
    const activeReason = state.busy
      ? state.operation
      : state.pendingApprovals.size > 0
        ? 'approval'
        : state.rotationInProgress
          ? 'rotation'
          : null;
    return {
      provider: this.id,
      routeId: state.routeId,
      active: activeReason !== null,
      activeReason,
      providerSessionId: state.sessionId,
      busy: state.busy,
      operation: state.operation,
      currentMessageId: state.currentMessageId,
      currentTextLength: state.currentText.length,
      completionEmittedForCurrentTurn: state.completionEmittedForCurrentTurn,
      cancelRequested: state.cancelRequested,
      cancelErrorEmitted: state.cancelErrorEmitted,
      compactCompletionEmitted: state.compactCompletionEmitted,
      rotationInProgress: state.rotationInProgress,
      backgroundTainted: state.backgroundTainted,
      generation: state.generation,
      pendingApprovalCount: state.pendingApprovals.size,
      sessionSystemTextInjected: Boolean(state.sessionSystemTextInjected),
      sessionSystemTextPending: Boolean(state.sessionSystemTextPending),
      poisoned: this.poisonedSessionIds.has(state.sessionId),
    };
  }

  async refreshAuthAfterLogin(): Promise<void> {
    if (this.authRefreshInFlight) return this.authRefreshInFlight;
    const run = this.runAuthRefreshAfterLogin().finally(() => {
      if (this.authRefreshInFlight === run) {
        this.authRefreshInFlight = null;
      }
    });
    this.authRefreshInFlight = run;
    return run;
  }

  private async runAuthRefreshAfterLogin(): Promise<void> {
    if (!this.config || !this.sdk || !this.client) return;
    if (this.hasAnyBusySession()) {
      this.pendingAuthRefresh = true;
      return;
    }
    const startConfig = this.config;
    const startClientGen = this.clientGeneration;
    const startClient = this.client;
    const resolvedBinary = this.resolveBinaryPath(startConfig);
    const clientOptions = buildCopilotClientOptions(this.sdk, resolvedBinary);
    const nextClient = new this.sdk.CopilotClient(clientOptions) as unknown as CopilotClientLike;
    try {
      await nextClient.start();
      const auth = await nextClient.getAuthStatus();
      if (!auth.isAuthenticated) {
        throw this.makeError(
          PROVIDER_ERROR_CODES.AUTH_FAILED,
          auth.statusMessage || 'Copilot is not authenticated',
          false,
          auth,
        );
      }
      try {
        const rawModels = await nextClient.listModels();
        if (this.client === startClient && this.clientGeneration === startClientGen) {
          this.modelCapabilities.clear();
          this.cacheModelCapabilities(rawModels);
        }
      } catch (err) {
        logger.debug({ provider: this.id, err }, 'Copilot listModels probe failed during auth refresh');
      }
    } catch (err) {
      try { await nextClient.stop(); } catch {}
      throw err;
    }

    // Re-check ownership & busy state synchronously BEFORE committing the swap
    // (no await between check and commit) so concurrent sends/disconnects are
    // never interrupted mid-turn.
    if (
      this.config !== startConfig
      || this.client !== startClient
      || this.clientGeneration !== startClientGen
    ) {
      try { await nextClient.stop(); } catch {}
      return;
    }
    if (this.hasAnyBusySession()) {
      this.pendingAuthRefresh = true;
      try { await nextClient.stop(); } catch {}
      return;
    }

    this.pendingAuthRefresh = false;
    const oldClient = this.client;
    const oldSessions = [...this.sessions.values()];
    for (const state of oldSessions) {
      state.needsRebindAfterAuthRefresh = true;
      state.unsubscribes.forEach((fn) => fn());
      state.unsubscribes = [];
    }
    this.poisonedSessionIds.clear();
    this.client = nextClient;
    this.clientGeneration += 1;
    if (oldClient) {
      try { await oldClient.stop(); } catch {}
    }
    let firstRebindError: unknown = null;
    for (const state of oldSessions) {
      if (this.sessions.get(state.routeId) !== state) continue;
      if (this.client !== nextClient) break;
      if (state.busy || state.pendingApprovals.size > 0 || state.rotationInProgress) continue;
      try {
        await this.replaceSession(
          state,
          state.sessionId,
          state.sessionSettings,
          this.getRouteEpoch(state.routeId),
        );
        state.needsRebindAfterAuthRefresh = false;
      } catch (err) {
        // Keep needsRebindAfterAuthRefresh = true so the next send() retries
        // rebinding onto the live client instead of writing to a stopped handle.
        state.needsRebindAfterAuthRefresh = true;
        if (!firstRebindError) firstRebindError = err;
        logger.warn({ provider: this.id, routeId: state.routeId, err }, 'Copilot session rebind after auth refresh failed');
      }
    }
    if (firstRebindError) {
      throw firstRebindError;
    }
  }

  private hasAnyBusySession(): boolean {
    return [...this.sessions.values()].some(
      (s) => s.busy || s.pendingApprovals.size > 0 || s.rotationInProgress,
    );
  }

  async disconnect(): Promise<void> {
    this.pendingAuthRefresh = false;
    this.authRefreshInFlight = null;
    this.questions.releaseAll();
    this.pendingQuestionChoices.clear();
    for (const state of this.sessions.values()) {
      state.resolveDetached();
      this.settleActiveTurnReady(state, false);
      state.unsubscribes.forEach((fn) => fn());
      try { await state.session.disconnect?.(); } catch {}
      for (const pending of state.pendingApprovals.values()) {
        if (pending.timer) clearTimeout(pending.timer);
        pending.resolve({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' });
      }
      state.pendingApprovals.clear();
    }
    this.sessions.clear();
    this.modelCapabilities.clear();
    this.clientGeneration += 1;
    this.routeEpochs.clear();
    this.poisonedSessionIds.clear();
    if (this.client) {
      try { await this.client.stop(); } catch {}
    }
    this.client = null;
    this.sdk = null;
    this.config = null;
  }

  async createSession(config: SessionConfig): Promise<string> {
    this.assertConnected();
    const routeId = config.bindExistingKey ?? config.sessionKey;
    const existing = this.sessions.get(routeId);
    if (existing && !config.fresh) {
      const expectedRouteEpoch = this.getRouteEpoch(routeId);
      return await this.enqueueSessionConfigUpdate(existing, expectedRouteEpoch, async () => {
        if (existing.rotationInProgress) {
          throw this.makeRouteSupersededError(routeId, 'poisoned session rotation');
        }
        const effectiveSettings = config.settings === undefined
          ? existing.sessionSettings
          : config.settings;
        const posture = resolveCopilotPermissionPosture(this.config as Record<string, unknown> | null, effectiveSettings);
        existing.sessionName = config.sessionName ?? existing.sessionName;
        existing.projectName = config.projectName ?? existing.projectName;
        existing.serverId = config.serverId ?? existing.serverId;
        if (isNonEmptyString(config.agentId)) existing.model = config.agentId;
        const modeChanged = existing.permissionMode !== posture.permissionMode
          || existing.autoApprovePermissions !== posture.autoApprovePermissions;
        let expectedGeneration = existing.generation;
        if (isNonEmptyString(config.resumeId) && config.resumeId !== existing.sessionId) {
          expectedGeneration = await this.replaceSession(
            existing,
            config.resumeId,
            effectiveSettings,
            expectedRouteEpoch,
          );
        } else if (modeChanged || config.settings !== undefined) {
          if (modeChanged) {
            expectedGeneration = await this.syncExistingSessionPermissionMode(
              existing,
              posture,
              effectiveSettings,
              expectedRouteEpoch,
            );
          } else {
            existing.sessionSettings = effectiveSettings;
          }
        }
        if (
          this.sessions.get(routeId) !== existing
          || existing.generation !== expectedGeneration
          || this.getRouteEpoch(routeId) !== expectedRouteEpoch
          || !this.client
        ) {
          throw this.makeRouteSupersededError(routeId, 'session update');
        }
        this.emitSessionInfo(routeId, {
          resumeId: existing.sessionId,
          ...(existing.model ? { model: existing.model } : {}),
          ...(existing.effort ? { effort: existing.effort } : {}),
        });
        return routeId;
      });
    }
    const effectiveSettings = config.settings;
    const expectedRouteEpoch = this.bumpRouteEpoch(routeId);
    if (existing && config.fresh) {
      this.detachSessionState(existing);
      try { await existing.session.disconnect?.(); } catch {}
      if (this.getRouteEpoch(routeId) !== expectedRouteEpoch || !this.client) {
        throw this.makeRouteSupersededError(routeId, 'fresh session teardown');
      }
    }

    const model = isNonEmptyString(config.agentId) ? config.agentId : this.resolveDefaultModel();
    const effort = config.effort;
    const isResumeCreate = Boolean(config.skipCreate && isNonEmptyString(config.resumeId));
    const { session, verified } = await this.openVerifiedSdkSession({
      sessionConfig: { ...config, settings: effectiveSettings },
      model,
      effort,
      ...(isResumeCreate ? { resumeId: config.resumeId } : {}),
      rejectOnAnyRefusal: isResumeCreate,
    });
    if (this.getRouteEpoch(routeId) !== expectedRouteEpoch || !this.client) {
      const current = this.sessions.get(routeId);
      if (session.sessionId !== current?.sessionId) {
        try { await session.disconnect?.(); } catch {}
      }
      throw this.makeRouteSupersededError(routeId, 'session creation');
    }
    let resolveDetached!: () => void;
    const detachedPromise = new Promise<void>((resolve) => {
      resolveDetached = resolve;
    });
    const state: CopilotSessionState = {
      routeId,
      sessionName: config.sessionName,
      projectName: config.projectName,
      serverId: config.serverId,
      sessionId: session.sessionId,
      session,
      cwd: isNonEmptyString(config.cwd) ? config.cwd : process.cwd(),
      model,
      effort,
      sessionSettings: effectiveSettings,
      permissionMode: verified.permissionMode,
      autoApprovePermissions: verified.autoApprovePermissions,
      currentMessageId: null,
      currentText: '',
      completionEmittedForCurrentTurn: false,
      currentOutputTokens: undefined,
      currentInteractionId: undefined,
      busy: false,
      operation: 'idle',
      backgroundTainted: false,
      cancelRequested: false,
      cancelErrorEmitted: false,
      cancelSettlement: null,
      compactCompletionEmitted: false,
      rotationInProgress: false,
      generation: 0,
      configQueue: Promise.resolve(),
      detachedPromise,
      resolveDetached,
      activeTurnGeneration: 0,
      activeTurnReady: null,
      resolveActiveTurnReady: null,
      activeNotificationAdmissions: new Map(),
      lastStatusSignature: null,
      sessionSystemTextInjected: undefined,
      sessionSystemTextPending: undefined,
      pendingApprovals: new Map(),
      unsubscribes: [],
    };
    this.sessions.set(routeId, state);
    this.attachSession(state);
    this.emitSessionInfo(routeId, {
      resumeId: session.sessionId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });
    return routeId;
  }

  async endSession(sessionId: string): Promise<void> {
    const state = this.getSessionState(sessionId);
    if (!state) {
      this.bumpRouteEpoch(sessionId);
      return;
    }
    this.bumpRouteEpoch(state.routeId);
    this.detachSessionState(state);
    try { await state.session.disconnect?.(); } catch {}
  }

  async detachSession(sessionId: string): Promise<void> {
    const state = this.getSessionState(sessionId);
    if (!state) {
      this.bumpRouteEpoch(sessionId);
      return;
    }
    this.bumpRouteEpoch(state.routeId);
    this.detachSessionState(state);
  }

  private static readonly AUTH_REFRESH_WAIT_MS = 15_000;
  private awaitWithTimeout<T>(promise: Promise<T>, label: string, timeoutMs = CopilotSdkProvider.AUTH_REFRESH_WAIT_MS): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    return Promise.race([
      promise.finally(() => {
        if (timer) clearTimeout(timer);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(this.makeError(
            PROVIDER_ERROR_CODES.PROVIDER_ERROR,
            `Copilot ${label} timed out after ${timeoutMs}ms`,
            true,
          ));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  private detachSessionState(state: CopilotSessionState): void {
    state.cancelGeneration = (state.cancelGeneration ?? 0) + 1;
    state.resolveDetached();
    this.settleActiveTurnReady(state, false);
    this.questions.release(state.routeId);
    this.pendingQuestionChoices.delete(state.routeId);
    state.activeNotificationAdmissions.clear();
    state.unsubscribes.forEach((fn) => fn());
    state.unsubscribes = [];
    for (const pending of state.pendingApprovals.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' });
    }
    state.pendingApprovals.clear();
    this.sessions.delete(state.routeId);
  }

  onDelta(cb: (sessionId: string, delta: MessageDelta) => void): () => void {
    this.deltaCallbacks.push(cb);
    return () => {
      const idx = this.deltaCallbacks.indexOf(cb);
      if (idx >= 0) this.deltaCallbacks.splice(idx, 1);
    };
  }

  onComplete(cb: (sessionId: string, message: AgentMessage) => void): () => void {
    this.completeCallbacks.push(cb);
    return () => {
      const idx = this.completeCallbacks.indexOf(cb);
      if (idx >= 0) this.completeCallbacks.splice(idx, 1);
    };
  }

  onError(cb: (sessionId: string, error: ProviderError) => void): () => void {
    this.errorCallbacks.push(cb);
    return () => {
      const idx = this.errorCallbacks.indexOf(cb);
      if (idx >= 0) this.errorCallbacks.splice(idx, 1);
    };
  }

  onToolCall(cb: (sessionId: string, tool: ToolCallEvent) => void): void {
    this.toolCallCallbacks.push(cb);
  }

  onSessionInfo(cb: (sessionId: string, info: SessionInfoUpdate) => void): () => void {
    this.sessionInfoCallbacks.push(cb);
    return () => {
      const idx = this.sessionInfoCallbacks.indexOf(cb);
      if (idx >= 0) this.sessionInfoCallbacks.splice(idx, 1);
    };
  }

  onStatus(cb: (sessionId: string, status: ProviderStatusUpdate) => void): () => void {
    this.statusCallbacks.push(cb);
    return () => {
      const idx = this.statusCallbacks.indexOf(cb);
      if (idx >= 0) this.statusCallbacks.splice(idx, 1);
    };
  }

  onApprovalRequest(cb: (sessionId: string, req: ApprovalRequest) => void): void {
    this.approvalCallbacks.push(cb);
  }

  async respondApproval(sessionId: string, requestId: string, approved: boolean): Promise<void> {
    const state = this.getSessionState(sessionId);
    if (!state) {
      throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `Unknown Copilot session: ${sessionId}`, false);
    }
    const pending = state.pendingApprovals.get(requestId);
    if (!pending) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, `Unknown approval request: ${requestId}`, true);
    }
    state.pendingApprovals.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve(approved
      ? { kind: 'approved' }
      : { kind: 'denied-interactively-by-user' });
    this.emitStatus(state.routeId, { status: null, label: null });
  }

  setSessionAgentId(sessionId: string, agentId: string): void {
    const state = this.getSessionState(sessionId);
    if (!state) return;
    state.model = agentId;
    this.emitSessionInfo(state.routeId, { resumeId: state.sessionId, model: agentId });
    const mappedEffort = this.resolveEffortForModel(agentId, state.effort);
    void state.session.setModel(agentId, {
      ...(mappedEffort ? { reasoningEffort: mappedEffort } : {}),
    }).catch((error) => {
      logger.warn({ err: error, provider: this.id, sessionId: state.routeId }, 'Failed to update Copilot session model');
    });
  }

  setSessionEffort(sessionId: string, effort: TransportEffortLevel): void {
    const state = this.getSessionState(sessionId);
    if (!state) return;
    state.effort = effort;
    this.emitSessionInfo(state.routeId, { resumeId: state.sessionId, effort });
    if (!state.model) return;
    const mappedEffort = this.resolveEffortForModel(state.model, effort);
    void state.session.setModel(state.model, {
      ...(mappedEffort ? { reasoningEffort: mappedEffort } : {}),
    }).catch((error) => {
      logger.warn({ err: error, provider: this.id, sessionId: state.routeId }, 'Failed to update Copilot session effort');
    });
  }

  /** After any compaction the next turn carries the session system text again. */
  refreshSessionSystemText(sessionId: string): void {
    const state = this.getSessionState(sessionId);
    if (!state) return;
    state.sessionSystemTextInjected = undefined;
    state.sessionSystemTextPending = undefined;
  }

  async send(sessionId: string, payloadOrMessage: string | ProviderContextPayload, attachments?: TransportAttachment[], extraSystemPrompt?: string): Promise<void> {
    const state = this.getSessionState(sessionId);
    if (!state) {
      throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `Unknown Copilot session: ${sessionId}`, false);
    }
    const startRouteEpoch = this.getRouteEpoch(state.routeId);
    const startCancelGen = state.cancelGeneration ?? 0;
    const assertSendStillValid = (): void => {
      if (this.sessions.get(state.routeId) !== state || this.getRouteEpoch(state.routeId) !== startRouteEpoch) {
        throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `Copilot session detached: ${sessionId}`, false);
      }
      if ((state.cancelGeneration ?? 0) !== startCancelGen || state.cancelRequested) {
        throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'Copilot send cancelled during auth refresh', true);
      }
    };
    if (state.cancelSettlement) {
      await state.cancelSettlement;
    }
    if (state.busy) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Copilot session is already busy', true);
    }
    if (this.authRefreshInFlight) {
      await this.awaitWithTimeout(this.authRefreshInFlight, 'auth refresh wait');
      assertSendStillValid();
    }
    if (this.pendingAuthRefresh && !this.hasAnyBusySession()) {
      try {
        await this.awaitWithTimeout(this.refreshAuthAfterLogin(), 'deferred auth refresh');
      } catch (err) {
        logger.debug({ provider: this.id, err }, 'Copilot deferred auth refresh failed before send');
      }
      assertSendStillValid();
    }
    if (state.busy) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Copilot session is already busy', true);
    }
    if (state.needsRebindAfterAuthRefresh) {
      await this.awaitWithTimeout(
        this.replaceSession(
          state,
          state.sessionId,
          state.sessionSettings,
          this.getRouteEpoch(state.routeId),
        ),
        'session rebind',
      );
      assertSendStillValid();
      state.needsRebindAfterAuthRefresh = false;
    }
    const payload = normalizeProviderPayload(payloadOrMessage, attachments, extraSystemPrompt);
    if (isSessionControlCommandText(payload.userMessage, 'compact')) {
      await this.compactHistory(state);
      return;
    }
    const sessionSystemText = getProviderSystemTextParts(payload).sessionSystemText;
    const includeSessionSystemText = !!sessionSystemText && state.sessionSystemTextInjected !== sessionSystemText;
    const sdkAttachments = toAttachmentPayload(payload.attachments);
    this.resetTurnState(state);
    const turnGeneration = ++state.activeTurnGeneration;
    state.activeNotificationAdmissions.clear();
    state.activeTurnReady = new Promise<boolean>((resolve) => {
      state.resolveActiveTurnReady = resolve;
    });
    state.operation = 'turn';
    state.busy = true;
    state.sessionSystemTextPending = includeSessionSystemText ? sessionSystemText : undefined;
    try {
      if (state.model) {
        const mappedEffort = this.resolveEffortForModel(state.model, state.effort);
        await state.session.setModel(state.model, {
          ...(mappedEffort ? { reasoningEffort: mappedEffort } : {}),
        });
      }
      const outboundPayload = rematerializeOutboundPayload(payload);
      const outboundSessionSystemText = getProviderSystemTextParts(outboundPayload).sessionSystemText;
      const outboundIncludeSessionSystemText = !!outboundSessionSystemText && state.sessionSystemTextInjected !== outboundSessionSystemText;
      state.sessionSystemTextPending = outboundIncludeSessionSystemText ? outboundSessionSystemText : undefined;
      const outboundPrompt = composeMessageSideProviderPrompt(outboundPayload, {
        includeSessionSystemText: outboundIncludeSessionSystemText,
        labelContextInstructions: false,
      });
      await state.session.send({
        prompt: outboundPrompt,
        ...(sdkAttachments ? { attachments: sdkAttachments } : {}),
        mode: 'immediate',
      });
      if (this.isActiveTurn(state, turnGeneration)) {
        this.settleActiveTurnReady(state, true);
      } else {
        this.settleActiveTurnReady(state, false);
      }
    } catch (error) {
      this.settleActiveTurnReady(state, false);
      state.sessionSystemTextPending = undefined;
      state.busy = false;
      state.operation = 'idle';
      if (this.isProviderError(error)) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (this.isCopilotAuthErrorMessage(msg)) {
        throw this.makeError(PROVIDER_ERROR_CODES.AUTH_FAILED, msg, false, error);
      }
      throw error;
    }
  }

  async notifyActiveDelegation(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    const state = this.getSessionState(sessionId);
    if (!state || !state.busy || state.operation !== 'turn' || state.cancelRequested) {
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }
    const existing = state.activeNotificationAdmissions.get(notification.notificationId);
    if (existing) return existing;
    const turnGeneration = state.activeTurnGeneration;
    const admission = this.deliverActiveNotification(state, turnGeneration, notification);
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
    state: CopilotSessionState,
    turnGeneration: number,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    const ready = await state.activeTurnReady;
    if (!ready || !this.isActiveTurn(state, turnGeneration)) {
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }
    try {
      await state.session.send({
        prompt: notification.text,
        // Copilot SDK 0.2.2 exposes immediate delivery as its native live-turn
        // admission path. Unlike the default enqueue mode, this enters the
        // active interaction instead of waiting for the session to go idle.
        mode: 'immediate',
      });
    } catch (error) {
      if (!this.isActiveTurn(state, turnGeneration)) {
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
      }
      // Propagate a live-session admission error. TransportSessionRuntime keeps
      // the durable pending row when admission throws, so the message is never
      // acknowledged and lost.
      throw error;
    }
    // The SDK RPC resolving is the irreversible admission ACK. A concurrent
    // session.idle event after that point must not downgrade the result to
    // STALE, otherwise the durable caller will replay an already accepted B.
    return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
  }

  private isActiveTurn(state: CopilotSessionState, turnGeneration: number): boolean {
    return state.activeTurnGeneration === turnGeneration
      && state.busy
      && state.operation === 'turn'
      && !state.cancelRequested;
  }

  private settleActiveTurnReady(state: CopilotSessionState, ready: boolean): void {
    const resolve = state.resolveActiveTurnReady;
    state.resolveActiveTurnReady = null;
    resolve?.(ready);
  }

  private resetTurnState(state: CopilotSessionState): void {
    this.settleActiveTurnReady(state, false);
    state.currentMessageId = null;
    state.currentText = '';
    state.completionEmittedForCurrentTurn = false;
    state.currentOutputTokens = undefined;
    state.currentInputTokens = undefined;
    state.currentCacheReadTokens = undefined;
    state.currentCacheWriteTokens = undefined;
    state.currentCostUsd = undefined;
    state.currentInteractionId = undefined;
    state.backgroundTainted = false;
    state.cancelRequested = false;
    state.cancelErrorEmitted = false;
    state.cancelSettlement = null;
    state.compactCompletionEmitted = false;
    state.rotationInProgress = false;
    state.sessionSystemTextPending = undefined;
  }

  private async compactHistory(state: CopilotSessionState): Promise<void> {
    const history = state.session.rpc?.history;
    const compact = history?.compact;
    if (typeof compact !== 'function') {
      const error = this.makeError(
        PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        'Copilot compact failed: SDK history.compact is unavailable',
        false,
      );
      this.emitError(state.routeId, error);
      throw error;
    }
    this.resetTurnState(state);
    state.busy = true;
    state.operation = 'compact';
    this.emitStatus(state.routeId, { status: 'compacting', label: 'Compacting conversation...' });
    try {
      const result = await compact.call(history, { trigger: 'manual' });
      if (state.operation === 'compact' && !state.cancelRequested) {
        this.completeCompactOnce(state, 'session.history.compact', result ?? {});
      }
      this.finishCompactOperation(state);
    } catch (error) {
      const providerError = this.toCompactError(error);
      this.finishCompactOperation(state);
      if (state.cancelRequested) return;
      this.emitError(state.routeId, providerError);
      throw providerError;
    }
  }

  private completeCompactOnce(state: CopilotSessionState, event: string, data: CopilotCompactResultLike): void {
    if (state.operation !== 'compact' || state.compactCompletionEmitted || state.cancelRequested) return;
    state.compactCompletionEmitted = true;
    state.completionEmittedForCurrentTurn = true;
    if (data?.success === false) {
      this.emitError(state.routeId, this.makeError(
        PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        `Copilot compact failed: ${data.error ?? 'SDK reported no compactable changes'}`,
        true,
        data,
      ));
      return;
    }
    state.sessionSystemTextInjected = undefined;
    state.sessionSystemTextPending = undefined;
    const complete: AgentMessage = {
      id: `${state.sessionId}:context-compaction:${Date.now()}`,
      sessionId: state.routeId,
      kind: 'system',
      role: 'system',
      content: 'Copilot context compacted.',
      timestamp: Date.now(),
      status: 'complete',
      metadata: {
        provider: this.id,
        event,
        [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact',
        resumeId: state.sessionId,
        ...(typeof data?.tokensRemoved === 'number' ? { tokensRemoved: data.tokensRemoved } : {}),
        ...(typeof data?.messagesRemoved === 'number' ? { messagesRemoved: data.messagesRemoved } : {}),
        ...(typeof data?.summaryContent === 'string' ? { summaryContent: data.summaryContent } : {}),
        ...(typeof data?.checkpointNumber === 'number' ? { checkpointNumber: data.checkpointNumber } : {}),
        ...(typeof data?.checkpointPath === 'string' ? { checkpointPath: data.checkpointPath } : {}),
        ...(typeof data?.requestId === 'string' ? { requestId: data.requestId } : {}),
      },
    };
    for (const cb of this.completeCallbacks) cb(state.routeId, complete);
  }

  private finishCompactOperation(state: CopilotSessionState): void {
    if (state.operation === 'compact' || state.operation === 'cancelling') {
      state.operation = 'idle';
    }
    state.busy = false;
    this.emitStatus(state.routeId, { status: null, label: null });
  }

  private toCompactError(error: unknown): ProviderError {
    if (this.isProviderError(error)) {
      return {
        ...error,
        message: /^Copilot compact failed:/i.test(error.message)
          ? error.message
          : `Copilot compact failed: ${error.message}`,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, `Copilot compact failed: ${message}`, false, error);
  }

  private readonly stopConfirmations = new ProviderStopConfirmation();

  cancelAndWait(sessionId: string): Promise<void> {
    const state = this.getSessionState(sessionId);
    if (!state) return Promise.reject(new Error('Copilot session unavailable for Stop'));
    const session = state.session;
    const generation = state.activeTurnGeneration;
    return this.stopConfirmations.confirm(session, () => this.cancel(sessionId),
      () => this.getSessionState(sessionId) === state && state.activeTurnGeneration === generation);
  }

  async cancel(sessionId: string): Promise<void> {
    const state = this.getSessionState(sessionId);
    if (!state) return;
    state.cancelGeneration = (state.cancelGeneration ?? 0) + 1;
    state.cancelRequested = true;
    if (state.cancelSettlement) return state.cancelSettlement;
    const wasCompact = state.operation === 'compact';
    const settlement = (async () => {
      this.settleActiveTurnReady(state, false);
      this.questions.release(state.routeId);
      this.pendingQuestionChoices.delete(state.routeId);
      state.activeNotificationAdmissions.clear();
      state.cancelRequested = true;
      state.operation = 'cancelling';
      try {
        await state.session.abort();
      } finally {
        state.busy = false;
        state.operation = 'idle';
        this.emitStatus(state.routeId, { status: null, label: null });
        state.sessionSystemTextPending = undefined;
        if (wasCompact) state.compactCompletionEmitted = true;
        if (!state.cancelErrorEmitted) {
          state.cancelErrorEmitted = true;
          this.emitError(state.routeId, this.makeError(
            PROVIDER_ERROR_CODES.CANCELLED,
            wasCompact ? 'Copilot compact cancelled' : 'Copilot turn cancelled',
            true,
          ));
        }
      }
      if (state.backgroundTainted) {
        await this.rotatePoisonedSession(state);
      }
    })();
    state.cancelSettlement = settlement;
    try {
      await settlement;
    } finally {
      if (state.cancelSettlement === settlement) state.cancelSettlement = null;
    }
  }

  async restoreSession(sessionId: string): Promise<boolean> {
    if (this.poisonedSessionIds.has(sessionId)) return false;
    if (this.getSessionState(sessionId)) return true;
    const sessions = await this.listSessions();
    return sessions.some((session) => session.key === sessionId);
  }

  private cacheModelCapabilities(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    const next = new Map<string, CopilotModelCapability>();
    for (const entry of raw as Model[]) {
      if (!entry || typeof entry.id !== 'string') continue;
      const id = entry.id.trim();
      if (!id) continue;
      const supportsReasoningEffort = entry.capabilities?.supports?.reasoningEffort;
      const supportedReasoningEfforts = Array.isArray(entry.supportedReasoningEfforts)
        ? entry.supportedReasoningEfforts.filter((lvl): lvl is string => typeof lvl === 'string' && lvl.trim().length > 0)
        : undefined;
      next.set(id, {
        ...(typeof supportsReasoningEffort === 'boolean' ? { supportsReasoningEffort } : {}),
        ...(supportedReasoningEfforts && supportedReasoningEfforts.length > 0 ? { supportedReasoningEfforts } : {}),
      });
    }
    this.modelCapabilities = next;
  }

  private resolveEffortForModel(
    model: string | undefined,
    effort: TransportEffortLevel | undefined,
  ): string | undefined {
    const capability = typeof model === 'string' ? this.modelCapabilities.get(model.trim()) : undefined;
    return mapEffortForCopilotModel(model, effort, capability);
  }

  async listModels(force?: boolean): Promise<ProviderModelList> {
    const capturedClient = this.client;
    const capturedGeneration = this.clientGeneration;
    try {
      const { getCopilotRuntimeConfig, getCopilotRawModelCapabilitiesForConfig } = await import('../copilot-runtime-config.js');
      const cfg = await getCopilotRuntimeConfig(force ?? false);
      if (this.client === capturedClient && this.clientGeneration === capturedGeneration
        && !cfg.isColdFallback && !cfg.probeError && cfg.models.length > 0) {
        const rawCaps = getCopilotRawModelCapabilitiesForConfig(cfg);
        if (rawCaps.size > 0) {
          const next = new Map<string, CopilotModelCapability>();
          for (const model of cfg.models) {
            const id = model.id.trim();
            const cap = rawCaps.get(id);
            if (cap) next.set(id, cap);
          }
          if (next.size > 0) {
            this.modelCapabilities = next;
          }
        }
      }
      return {
        models: cfg.models.map((m) => ({
          id: m.id,
          ...(m.name ? { name: m.name } : {}),
          ...(m.supportsReasoningEffort ? { supportsReasoningEffort: true } : {}),
          ...(m.supportedEffortLevels ? { supportedEffortLevels: m.supportedEffortLevels } : {}),
        })),
        isAuthenticated: cfg.isAuthenticated,
        ...(cfg.probeError ? { error: cfg.probeError } : {}),
      };
    } catch (err) {
      return { models: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  async listSessions(options: RemoteSessionListOptions = {}): Promise<RemoteSessionInfo[]> {
    const client = this.assertConnected();
    const directory = typeof options.directory === 'string' ? options.directory.trim() : '';
    const sessions = await client.listSessions(directory ? { workingDirectory: directory } : undefined);
    return sessions
      .filter((session) => !this.poisonedSessionIds.has(session.sessionId))
      .map((session) => {
        const ctx = session.context as { workingDirectory?: unknown; cwd?: unknown } | undefined;
        const rawDir = typeof ctx?.workingDirectory === 'string'
          ? ctx.workingDirectory
          : typeof ctx?.cwd === 'string'
            ? ctx.cwd
            : '';
        return {
          key: session.sessionId,
          ...(session.summary ? { displayName: session.summary } : {}),
          ...(rawDir.trim() ? { directory: rawDir.trim() } : {}),
          ...(session.modifiedTime ? { updatedAt: new Date(session.modifiedTime).getTime() } : {}),
        };
      });
  }

  private async createSdkSession(config: SessionConfig, model?: string, effort?: TransportEffortLevel): Promise<CopilotSessionLike> {
    const client = this.assertConnected();
    return client.createSession(this.buildSessionConfig(config, model, effort));
  }

  private async resumeSdkSession(sessionId: string, config: SessionConfig, model?: string, effort?: TransportEffortLevel): Promise<CopilotSessionLike> {
    const client = this.assertConnected();
    return client.resumeSession(sessionId, this.buildSessionConfig(config, model, effort));
  }

  private buildSessionConfig(
    config: SessionConfig,
    model?: string,
    effort?: TransportEffortLevel,
  ): CreateSessionOptions & ResumeSessionOptions {
    const routeId = config.bindExistingKey ?? config.sessionKey;
    const mappedEffort = this.resolveEffortForModel(model, effort);
    const posture = resolveCopilotPermissionPosture(this.config as Record<string, unknown> | null, config.settings);
    return {
      workingDirectory: config.cwd,
      ...(model ? { model } : {}),
      ...(mappedEffort ? { inference: { reasoningEffort: mappedEffort } } : {}),
      mcp: {
        servers: getDefaultMcpServers(config),
      },
      permissions: {
        onRequest: (request) => this.handlePermissionRequest(routeId, request as unknown as Record<string, unknown>),
        mode: posture.permissionMode,
      },
      interaction: {
        onUserInputRequest: (request: UserInputRequest) =>
          this.handleUserInputRequest(routeId, request as unknown as Record<string, unknown>),
      },
      events: {
        streaming: true,
      },
      // Created and resumed sessions both carry it: the CLI asks before every
      // tool, independently of the permission mode.
      hooks: {
        handlers: {
          onPreToolUse: async (input: PreToolUseHookInput): Promise<PreToolUseHookOutput | undefined> => {
            this.evaluateNativeAgentToolUse(routeId, input);
            if (this.toolExecutionGuard) {
              const record = input && typeof input === 'object' && !Array.isArray(input)
                ? input as unknown as Record<string, unknown>
                : undefined;
              const toolName = typeof record?.toolName === 'string' ? record.toolName : '';
              try {
                const decision = await this.toolExecutionGuard(routeId, {
                  toolName,
                  input: record?.toolArgs ?? record,
                  cwd: this.sessions.get(routeId)?.cwd,
                });
                if (!decision.allow) {
                  return { permissionDecision: 'deny', permissionDecisionReason: decision.reason };
                }
              } catch (err) {
                if (this.participantTurnResolver?.(routeId) === true) {
                  logger.warn({ provider: this.id, routeId, err }, 'Copilot pre-tool guard failed during participant turn; failing closed');
                  return { permissionDecision: 'deny', permissionDecisionReason: 'Sensitive path policy: verification failed' };
                }
                logger.warn({ provider: this.id, routeId, err }, 'Copilot pre-tool guard failed; allowing tool call');
              }
            }
            return undefined;
          },
        },
      },
    };
  }

  setNativeCollaborationGate(gate: NativeCollaborationGate): void {
    this.nativeCollaborationGate = gate;
  }

  setToolExecutionGuard(guard: ToolExecutionGuard): void {
    this.toolExecutionGuard = guard;
  }

  setParticipantTurnResolver(resolver: (sessionId: string) => boolean): void {
    this.participantTurnResolver = resolver;
  }

  /**
   * Advisory callback for Copilot's native agent tools (`task` spawns an agent,
   * `write_agent` hands a running one more work). The Copilot SDK swallows a
   * throwing hook as "no decision", which is exactly the desired non-blocking
   * behavior here.
   */
  private evaluateNativeAgentToolUse(routeId: string, input: unknown): undefined {
    let toolName = '';
    try {
      const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
      toolName = typeof record?.toolName === 'string' ? record.toolName : '';
      if (!COPILOT_NATIVE_AGENT_TOOL_NAMES.has(toolName)) return undefined;
      const gate = this.nativeCollaborationGate;
      if (!gate) return undefined;
      let args: unknown = record?.toolArgs;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { /* keep the raw string as request text */ }
      }
      gate(routeId, {
        provider: this.id,
        toolName,
        requestText: collectNativeAgentRequestStrings(args).join('\n'),
      });
    } catch (error) {
      logger.warn({ provider: this.id, routeId, toolName, error }, 'Copilot native agent advisory failed');
    }
    return undefined;
  }

  private attachSession(state: CopilotSessionState): void {
    state.unsubscribes.forEach((fn) => fn());
    state.unsubscribes = [];
    const generation = ++state.generation;
    const session = state.session;
    const unsubscribe = session.on((event: Record<string, any>) => {
      // The captured SDK session owns this terminal, including a terminal
      // arriving while cancellation rotates its poisoned routing state.
      if (event.type === 'session.idle') this.stopConfirmations.complete(session);
      if (!this.isCurrentGeneration(state, generation)) return;
      this.handleSessionEvent(state, generation, event);
    });
    state.unsubscribes.push(unsubscribe);
  }

  private handleSessionEvent(state: CopilotSessionState, generation: number, event: Record<string, any>): void {
    if (!this.isCurrentGeneration(state, generation)) return;
    const routeId = state.routeId;
    if (state.cancelRequested && this.shouldIgnoreCancelledEvent(event.type)) {
      return;
    }
    switch (event.type) {
      case 'assistant.message_delta': {
        const chunk = String(event.data?.deltaContent ?? '');
        if (!chunk) return;
        const incomingMessageId = String(event.data?.messageId ?? state.currentMessageId ?? randomUUID());
        // Reset the accumulator at a new-message boundary so message 2's deltas
        // don't render prefixed with message 1's full text (multi-message turns
        // occur after every tool round). Without this the new bubble flickers,
        // showing the prior message's text until this one completes.
        if (incomingMessageId !== state.currentMessageId) {
          state.currentText = '';
        }
        state.currentMessageId = incomingMessageId;
        state.currentText += chunk;
        const delta: MessageDelta = {
          messageId: state.currentMessageId,
          type: 'text',
          delta: state.currentText,
          role: 'assistant',
        };
        for (const cb of this.deltaCallbacks) cb(routeId, delta);
        return;
      }
      case 'assistant.message': {
        state.currentMessageId = String(event.data?.messageId ?? state.currentMessageId ?? randomUUID());
        const toolRequests = Array.isArray(event.data?.toolRequests) ? event.data.toolRequests : [];
        const content = String(event.data?.content ?? state.currentText ?? '');
        if (content && (!state.currentText || content.length >= state.currentText.length || content.startsWith(state.currentText))) {
          state.currentText = content;
        }
        if (!state.currentText && toolRequests.length === 0) {
          state.currentText = content;
        }
        if (typeof event.data?.outputTokens === 'number') {
          state.currentOutputTokens = event.data.outputTokens;
        }
        if (isNonEmptyString(event.data?.interactionId)) {
          state.currentInteractionId = event.data.interactionId;
        }
        return;
      }
      case 'assistant.usage': {
        // Capture a coherent per-API-call snapshot from copilot's `assistant.usage`
        // event (schema: copilot-sdk/generated/session-events.d.ts). Optional fields
        // (`cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, `cost`) omitted by a
        // subsequent call in the same turn must clear prior values rather than mixing
        // an older call's cache/output breakdown with the new call's `inputTokens`.
        const data = event.data as Record<string, unknown> | undefined;
        state.currentInputTokens = typeof data?.inputTokens === 'number' ? data.inputTokens : undefined;
        state.currentOutputTokens = typeof data?.outputTokens === 'number' ? data.outputTokens : undefined;
        state.currentCacheReadTokens = typeof data?.cacheReadTokens === 'number' ? data.cacheReadTokens : undefined;
        state.currentCacheWriteTokens = typeof data?.cacheWriteTokens === 'number' ? data.cacheWriteTokens : undefined;
        state.currentCostUsd = typeof data?.cost === 'number' ? data.cost : undefined;
        if (isNonEmptyString(data?.interactionId)) {
          state.currentInteractionId = data.interactionId;
        }
        return;
      }
      case 'tool.execution_start': {
        const tool = toolFromEvent(event);
        if (tool && !isAskQuestionToolName(tool.name)) {
          const args = event.data?.arguments;
          const toolName = String(event.data?.toolName ?? '').toLowerCase();
          if ((toolName === 'bash' || toolName === 'shell' || toolName === 'terminal') && this.looksBackgroundTainted(args)) {
            this.markBackgroundTainted(state);
          }
          for (const cb of this.toolCallCallbacks) cb(routeId, tool);
        }
        return;
      }
      case 'tool.execution_complete': {
        const tool = toolFromEvent(event);
        if (tool && !isAskQuestionToolName(tool.name)) {
          for (const cb of this.toolCallCallbacks) cb(routeId, tool);
        }
        return;
      }
      case 'session.background_tasks_changed': {
        this.markBackgroundTainted(state);
        return;
      }
      case 'system.notification': {
        const kindType = String(event.data?.kind?.type ?? '');
        if (kindType === 'shell_detached_completed') {
          this.markBackgroundTainted(state);
        }
        return;
      }
      case 'session.compaction_start': {
        if (state.operation === 'compact') {
          this.emitStatus(routeId, { status: 'compacting', label: 'Compacting conversation...' });
        }
        return;
      }
      case 'session.compaction_complete': {
        if (state.operation === 'compact' && !state.cancelRequested) {
          this.completeCompactOnce(state, 'session.compaction_complete', event.data ?? {});
          this.finishCompactOperation(state);
        }
        return;
      }
      case 'session.idle': {
        if (state.operation === 'compact') {
          return;
        }
        const wasTurn = state.operation === 'turn';
        this.settleActiveTurnReady(state, false);
        state.activeNotificationAdmissions.clear();
        state.busy = false;
        state.operation = 'idle';
        if (state.cancelRequested && !state.cancelErrorEmitted) {
          state.cancelErrorEmitted = true;
          state.sessionSystemTextPending = undefined;
          this.emitError(routeId, this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'Copilot turn cancelled', true));
          return;
        }
        if (wasTurn && state.sessionSystemTextPending) {
          state.sessionSystemTextInjected = state.sessionSystemTextPending;
          state.sessionSystemTextPending = undefined;
        }
        if (!state.completionEmittedForCurrentTurn && state.currentMessageId && state.currentText) {
          state.completionEmittedForCurrentTurn = true;
          const usage = buildAnthropicSplitUsage(state);
          const message: AgentMessage = {
            id: state.currentMessageId,
            sessionId: routeId,
            kind: 'text',
            role: 'assistant',
            content: state.currentText,
            timestamp: Date.now(),
            status: 'complete',
            metadata: {
              ...(state.model ? { model: state.model } : {}),
              ...(usage ? { usage } : {}),
              ...(typeof state.currentCostUsd === 'number' ? { costUsd: state.currentCostUsd } : {}),
              ...(state.currentInteractionId ? { interactionId: state.currentInteractionId } : {}),
              resumeId: state.sessionId,
            },
          };
          for (const cb of this.completeCallbacks) cb(routeId, message);
        }
        return;
      }
      case 'session.error': {
        this.settleActiveTurnReady(state, false);
        state.activeNotificationAdmissions.clear();
        state.busy = false;
        state.operation = 'idle';
        state.sessionSystemTextPending = undefined;
        const message = String(event.data?.message ?? 'Copilot session error');
        const error = this.makeError(
          this.isCopilotAuthErrorMessage(message)
            ? PROVIDER_ERROR_CODES.AUTH_FAILED
            : PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          message,
          false,
          event,
        );
        for (const cb of this.errorCallbacks) cb(routeId, error);
        return;
      }
      default:
        return;
    }
  }

  private async handlePermissionRequest(
    routeId: string,
    request: Record<string, unknown>,
    generationOverride?: number,
  ): Promise<PermissionRequestResult> {
    const state = this.getSessionState(routeId);
    if (!state) {
      return { kind: 'denied-no-approval-rule-and-could-not-request-from-user' };
    }
    if (state.cancelRequested) {
      return { kind: 'denied-interactively-by-user', feedback: 'Session is cancelling' };
    }
    const requestId = randomUUID();
    const rawToolCallId = typeof request.toolCallId === 'string' && request.toolCallId.trim().length > 0
      ? request.toolCallId.trim()
      : undefined;
    const toolUseId = rawToolCallId ?? requestId;
    if (this.toolExecutionGuard) {
      try {
        const decision = await this.toolExecutionGuard(routeId, {
          toolName: isNonEmptyString(request.kind) ? request.kind : 'permission',
          input: request,
          cwd: state.cwd,
          toolUseId,
        });
        if (!decision.allow) {
          return { kind: 'denied-interactively-by-user', feedback: decision.reason };
        }
      } catch (err) {
        if (this.participantTurnResolver?.(routeId) === true) {
          logger.warn({ provider: this.id, routeId, err }, 'Copilot permission guard failed during participant turn; failing closed');
          return { kind: 'denied-interactively-by-user', feedback: 'Sensitive path policy: verification failed' };
        }
        logger.warn({ provider: this.id, routeId, err }, 'Copilot permission guard failed; forwarding approval');
      }
    }
    if (state.autoApprovePermissions) {
      return { kind: 'approved' };
    }
    const generation = generationOverride ?? state.generation;
    if (!this.approvalCallbacks.length) {
      return { kind: 'denied-no-approval-rule-and-could-not-request-from-user' };
    }
    this.emitStatus(routeId, { status: 'permission', label: 'Waiting for approval' });
    return await new Promise<PermissionRequestResult>((resolve) => {
      const timer = setTimeout(() => {
        const pending = state.pendingApprovals.get(requestId);
        if (!pending || pending.generation !== generation) return;
        state.pendingApprovals.delete(requestId);
        pending.resolve({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' });
        this.emitStatus(routeId, { status: null, label: null });
      }, this.approvalTimeoutMs);
      state.pendingApprovals.set(requestId, { routeId, requestId, generation, timer, resolve });
      const approvalRequest: ApprovalRequest = {
        id: requestId,
        description: buildApprovalDescription(request),
        provider: this.id,
        providerGeneration: generation,
        providerToolUseId: toolUseId,
        ...(isNonEmptyString(request.kind) ? { tool: request.kind } : {}),
      };
      for (const cb of this.approvalCallbacks) cb(routeId, approvalRequest);
    });
  }

  private async handleUserInputRequest(
    routeId: string,
    request: Record<string, unknown>,
  ): Promise<UserInputResponse> {
    const state = this.getSessionState(routeId);
    const question = typeof request.question === 'string' ? request.question.trim() : '';
    if (!state || state.cancelRequested || !question) {
      return { answer: '', wasFreeform: true };
    }
    const choices = Array.isArray(request.choices)
      ? request.choices.filter((c): c is string => typeof c === 'string').map((c) => c.trim()).filter(Boolean)
      : [];
    const toolEvent: ToolCallEvent = {
      id: `copilot-ask:${routeId}:${++this.userInputSeq}`,
      name: INTERACTIVE_QUESTION_TOOL_NAME,
      status: 'complete',
      input: {
        questions: [{
          question,
          ...(choices.length > 0 ? { options: choices } : {}),
        }],
      },
    };
    this.pendingQuestionChoices.set(routeId, choices);
    const waiting = this.questions.wait(routeId, {
      timeoutMs: ASK_QUESTION_WAIT_MS,
      fallback: { answer: '', wasFreeform: true },
      toolUseId: toolEvent.id,
    });
    for (const cb of this.toolCallCallbacks) cb(routeId, toolEvent);
    try {
      return await waiting;
    } finally {
      if (this.pendingQuestionChoices.get(routeId) === choices) {
        this.pendingQuestionChoices.delete(routeId);
      }
    }
  }

  private async rotatePoisonedSession(state: CopilotSessionState): Promise<void> {
    if (state.rotationInProgress || this.poisonedSessionIds.has(state.sessionId)) return;
    state.rotationInProgress = true;
    const expectedGeneration = state.generation;
    const expectedRouteEpoch = this.getRouteEpoch(state.routeId);
    const ownsRoute = (): boolean =>
      this.sessions.get(state.routeId) === state
      && state.generation === expectedGeneration
      && this.getRouteEpoch(state.routeId) === expectedRouteEpoch
      && this.client !== null;
    if (!ownsRoute()) {
      state.rotationInProgress = false;
      return;
    }
    this.settleActiveTurnReady(state, false);
    this.questions.release(state.routeId);
    this.pendingQuestionChoices.delete(state.routeId);
    const oldSessionId = state.sessionId;
    const oldSession = state.session;
    this.poisonedSessionIds.add(oldSessionId);
    state.unsubscribes.forEach((fn) => fn());
    state.unsubscribes = [];
    for (const pending of state.pendingApprovals.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' });
    }
    state.pendingApprovals.clear();
    let rotated = false;
    try {
      const { session: freshSession, verified } = await this.openVerifiedSdkSession({
        sessionConfig: {
          sessionKey: state.routeId,
          sessionName: state.sessionName,
          projectName: state.projectName,
          serverId: state.serverId,
          cwd: state.cwd,
          agentId: state.model,
          effort: state.effort,
          settings: state.sessionSettings,
        },
        model: state.model,
        effort: state.effort,
        rejectOnAnyRefusal: false,
      });
      if (!ownsRoute()) {
        // Route was closed or replaced (e.g. concurrent `fresh: true`) while rotation was in flight.
        const current = this.sessions.get(state.routeId);
        if (freshSession.sessionId !== current?.sessionId) {
          try { await freshSession.disconnect?.(); } catch {}
        }
        return;
      }
      state.session = freshSession;
      state.sessionId = freshSession.sessionId;
      state.permissionMode = verified.permissionMode;
      state.autoApprovePermissions = verified.autoApprovePermissions;
      state.currentMessageId = null;
      state.currentText = '';
      state.completionEmittedForCurrentTurn = false;
      state.currentOutputTokens = undefined; state.currentInputTokens = undefined; state.currentCacheReadTokens = undefined; state.currentCacheWriteTokens = undefined; state.currentCostUsd = undefined;
      state.currentInteractionId = undefined;
      state.busy = false;
      state.operation = 'idle';
      state.backgroundTainted = false;
      state.cancelRequested = false;
      state.cancelErrorEmitted = false;
      state.cancelSettlement = null;
      state.compactCompletionEmitted = false;
      this.attachSession(state);
      rotated = true;
      state.cancelSettlement = null;
      this.emitSessionInfo(state.routeId, {
        resumeId: state.sessionId,
        ...(state.model ? { model: state.model } : {}),
        ...(state.effort ? { effort: state.effort } : {}),
      });
    } catch (err) {
      if (ownsRoute()) {
        // Drop only the failed route if we still own it; preserve persisted SDK history (`deleteSession`) on failure.
        this.sessions.delete(state.routeId);
        try { await oldSession.disconnect?.(); } catch {}
      }
      throw err;
    } finally {
      state.rotationInProgress = false;
    }
    if (rotated && oldSessionId !== state.sessionId) {
      try {
        await oldSession.disconnect?.();
      } catch {}
      try {
        await this.assertConnected().deleteSession(oldSessionId);
      } catch (error) {
        this.emitStatus(state.routeId, {
          status: 'warning',
          label: 'Previous Copilot session could not be deleted',
        });
        logger.warn({ err: error, provider: this.id, sessionId: oldSessionId }, 'Failed to delete poisoned Copilot session');
      }
    }
  }

  private async openVerifiedSdkSession(params: {
    sessionConfig: SessionConfig;
    model?: string;
    effort?: TransportEffortLevel;
    resumeId?: string;
    oldSessionId?: string;
    rejectOnAnyRefusal: boolean;
  }): Promise<{
    session: CopilotSessionLike;
    posture: ReturnType<typeof resolveCopilotPermissionPosture>;
    verified: {
      ok: boolean;
      permissionMode: CopilotPermissionMode;
      autoApprovePermissions: boolean;
      reason?: string;
    };
    refusalError?: ProviderError;
  }> {
    const posture = resolveCopilotPermissionPosture(
      this.config as Record<string, unknown> | null,
      params.sessionConfig.settings,
    );
    const session = params.resumeId
      ? await this.resumeSdkSession(params.resumeId, params.sessionConfig, params.model, params.effort)
      : await this.createSdkSession(params.sessionConfig, params.model, params.effort);
    const verified = this.verifyPermissionModeResult(posture, session.permissionModeResult);
    const mustReject = !verified.ok && (params.rejectOnAnyRefusal || !posture.autoApprovePermissions);
    if (mustReject) {
      const refusalError = this.makeError(
        PROVIDER_ERROR_CODES.CONFIG_ERROR,
        `Copilot refused permission mode '${posture.permissionMode}'${params.resumeId ? ' on resume' : ''} (authoritative mode: '${verified.permissionMode}'${verified.reason ? `, reason: ${verified.reason}` : ''})`,
        false,
        session.permissionModeResult,
      );
      if (params.oldSessionId && session.sessionId === params.oldSessionId) {
        return { session, posture, verified, refusalError };
      }
      try { await session.disconnect?.(); } catch {}
      throw refusalError;
    }
    return { session, posture, verified };
  }

  private verifyPermissionModeResult(
    posture: ReturnType<typeof resolveCopilotPermissionPosture>,
    result: CopilotPermissionModeResult | undefined,
  ): {
    ok: boolean;
    permissionMode: CopilotPermissionMode;
    autoApprovePermissions: boolean;
    reason?: string;
  } {
    if (!result) {
      return {
        ok: true,
        permissionMode: posture.permissionMode,
        autoApprovePermissions: posture.autoApprovePermissions,
      };
    }
    const authoritativeMode = result.mode;
    const authoritativeAutoApprove = posture.maxPermissions
      && authoritativeMode !== 'manual'
      && authoritativeMode !== 'assisted';
    if (result.success === false) {
      return {
        ok: false,
        permissionMode: authoritativeMode,
        autoApprovePermissions: authoritativeAutoApprove,
        reason: result.reason,
      };
    }
    return {
      ok: true,
      permissionMode: authoritativeMode,
      autoApprovePermissions: authoritativeAutoApprove,
    };
  }

  private async syncExistingSessionPermissionMode(
    state: CopilotSessionState,
    posture: ReturnType<typeof resolveCopilotPermissionPosture>,
    nextSettings: SessionConfig['settings'],
    expectedRouteEpoch: number,
  ): Promise<number> {
    const expectedGeneration = state.generation;
    const ownsRoute = (): boolean =>
      this.sessions.get(state.routeId) === state
      && state.generation === expectedGeneration
      && this.getRouteEpoch(state.routeId) === expectedRouteEpoch
      && this.client !== null;
    const setMode = state.session.rpc?.permissions?.setMode;
    if (typeof setMode === 'function') {
      let result: CopilotPermissionModeResult | undefined;
      let threw = false;
      try {
        result = await setMode({ mode: posture.permissionMode });
      } catch (err) {
        threw = true;
        logger.warn({ provider: this.id, routeId: state.routeId, targetMode: posture.permissionMode, err }, 'Copilot permissions.setMode failed; rebinding session');
      }
      if (!ownsRoute()) {
        throw this.makeRouteSupersededError(state.routeId, 'permission mode sync');
      }
      if (!threw) {
        const verified = this.verifyPermissionModeResult(posture, result);
        if (verified.ok) {
          state.sessionSettings = nextSettings;
          state.permissionMode = verified.permissionMode;
          state.autoApprovePermissions = verified.autoApprovePermissions;
          return expectedGeneration;
        }
        // Explicit refusal from setMode: retain previous valid settings and align authoritative posture without redundant resume.
        const retainedPosture = resolveCopilotPermissionPosture(
          this.config as Record<string, unknown> | null,
          state.sessionSettings,
        );
        state.permissionMode = verified.permissionMode;
        state.autoApprovePermissions = retainedPosture.maxPermissions
          && verified.permissionMode !== 'manual'
          && verified.permissionMode !== 'assisted';
        throw this.makeError(
          PROVIDER_ERROR_CODES.CONFIG_ERROR,
          `Copilot refused permission mode '${posture.permissionMode}' (authoritative mode: '${verified.permissionMode}'${verified.reason ? `, reason: ${verified.reason}` : ''})`,
          false,
          result,
        );
      }
    }
    return await this.replaceSession(
      state,
      state.sessionId,
      nextSettings,
      expectedRouteEpoch,
    );
  }

  private async replaceSession(
    state: CopilotSessionState,
    resumeId: string,
    nextSettings: SessionConfig['settings'] = state.sessionSettings,
    expectedRouteEpoch: number = this.getRouteEpoch(state.routeId),
  ): Promise<number> {
    this.settleActiveTurnReady(state, false);
    const oldSessionId = state.sessionId;
    const oldSession = state.session;
    const expectedGeneration = state.generation;
    const ownsPreAttachRoute = (): boolean =>
      this.sessions.get(state.routeId) === state
      && state.generation === expectedGeneration
      && this.getRouteEpoch(state.routeId) === expectedRouteEpoch
      && this.client !== null;
    const { session: resumed, verified, refusalError } = await this.openVerifiedSdkSession({
      sessionConfig: {
        sessionKey: state.routeId,
        sessionName: state.sessionName,
        projectName: state.projectName,
        serverId: state.serverId,
        cwd: state.cwd,
        agentId: state.model,
        effort: state.effort,
        settings: nextSettings,
        resumeId,
        skipCreate: true,
      },
      model: state.model,
      effort: state.effort,
      resumeId,
      oldSessionId,
      rejectOnAnyRefusal: true,
    });
    if (!ownsPreAttachRoute()) {
      const current = this.sessions.get(state.routeId);
      if (resumed.sessionId !== current?.sessionId) {
        try { await resumed.disconnect?.(); } catch {}
      }
      throw this.makeRouteSupersededError(state.routeId, 'session rebind');
    }
    if (refusalError) {
      const retainedPosture = resolveCopilotPermissionPosture(
        this.config as Record<string, unknown> | null,
        state.sessionSettings,
      );
      state.permissionMode = verified.permissionMode;
      state.autoApprovePermissions = retainedPosture.maxPermissions
        && verified.permissionMode !== 'manual'
        && verified.permissionMode !== 'assisted';
    } else {
      state.sessionSettings = nextSettings;
      state.permissionMode = verified.permissionMode;
      state.autoApprovePermissions = verified.autoApprovePermissions;
    }
    for (const pending of state.pendingApprovals.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' });
    }
    state.pendingApprovals.clear();
    state.unsubscribes.forEach((fn) => fn());
    state.unsubscribes = [];
    state.session = resumed;
    state.sessionId = resumed.sessionId;
    state.currentMessageId = null;
    state.currentText = '';
    state.completionEmittedForCurrentTurn = false;
    state.currentOutputTokens = undefined; state.currentInputTokens = undefined; state.currentCacheReadTokens = undefined; state.currentCacheWriteTokens = undefined; state.currentCostUsd = undefined;
    state.currentInteractionId = undefined;
    state.busy = false;
    state.operation = 'idle';
    state.backgroundTainted = false;
    state.cancelRequested = false;
    state.cancelErrorEmitted = false;
    state.cancelSettlement = null;
    state.compactCompletionEmitted = false;
    state.rotationInProgress = false;
    state.sessionSystemTextInjected = undefined;
    this.attachSession(state);
    const attachedGeneration = state.generation;
    const ownsPostAttachRoute = (): boolean =>
      this.sessions.get(state.routeId) === state
      && state.generation === attachedGeneration
      && this.getRouteEpoch(state.routeId) === expectedRouteEpoch
      && this.client !== null;
    if (refusalError) {
      // Same-ID resume already replaced the client's active session route: keep the
      // listener and authoritative posture aligned on `resumed` (without adopting the
      // refused `nextSettings` or detaching `oldSessionId`), then surface the error.
      throw refusalError;
    }
    // In @microsoft/copilot-sdk, session.disconnect() emits `session.detach` keyed
    // solely by sessionId. Only detach when switching away from a different sessionId;
    // same-ID rebinds replace the local session object on the connection without
    // detaching the freshly resumed session.
    if (oldSessionId !== state.sessionId) {
      try {
        await oldSession.disconnect?.();
      } catch {}
      this.poisonedSessionIds.add(oldSessionId);
      try {
        await this.assertConnected().deleteSession(oldSessionId);
      } catch (error) {
        if (ownsPostAttachRoute()) {
          this.emitStatus(state.routeId, {
            status: 'warning',
            label: 'Previous Copilot session could not be deleted',
          });
        }
        logger.warn({ err: error, provider: this.id, sessionId: oldSessionId }, 'Failed to delete replaced Copilot session');
      }
    }
    if (!ownsPostAttachRoute()) {
      throw this.makeRouteSupersededError(state.routeId, 'session rebind cleanup');
    }
    return attachedGeneration;
  }

  private getSessionState(sessionId: string): CopilotSessionState | undefined {
    const direct = this.sessions.get(sessionId);
    if (direct) return direct;
    for (const state of this.sessions.values()) {
      if (state.sessionId === sessionId) return state;
    }
    return undefined;
  }

  private enqueueSessionConfigUpdate<T>(
    state: CopilotSessionState,
    expectedRouteEpoch: number,
    action: () => Promise<T>,
  ): Promise<T> {
    const prev = state.configQueue;
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        if (
          this.sessions.get(state.routeId) !== state
          || this.getRouteEpoch(state.routeId) !== expectedRouteEpoch
          || !this.client
        ) {
          throw this.makeRouteSupersededError(state.routeId, 'session update');
        }
        return await action();
      });
    state.configQueue = Promise.race([
      run.then(() => undefined, () => undefined),
      state.detachedPromise,
    ]);
    return run;
  }

  private getRouteEpoch(routeId: string): number {
    return this.routeEpochs.get(routeId) ?? 0;
  }

  private bumpRouteEpoch(routeId: string): number {
    const next = ++this.nextRouteEpoch;
    this.routeEpochs.set(routeId, next);
    return next;
  }

  private makeRouteSupersededError(routeId: string, action: string): ProviderError {
    return this.makeError(
      PROVIDER_ERROR_CODES.CANCELLED,
      `Copilot session route '${routeId}' lost ownership during ${action}`,
      true,
    );
  }

  private isCurrentGeneration(state: CopilotSessionState, generation: number): boolean {
    return state.generation === generation && !this.poisonedSessionIds.has(state.sessionId);
  }

  private emitSessionInfo(sessionId: string, info: SessionInfoUpdate): void {
    for (const cb of this.sessionInfoCallbacks) cb(sessionId, info);
  }

  private emitStatus(sessionId: string, status: ProviderStatusUpdate): void {
    const signature = JSON.stringify(status);
    const state = this.sessions.get(sessionId);
    if (state && state.lastStatusSignature === signature) return;
    if (state) state.lastStatusSignature = signature;
    for (const cb of this.statusCallbacks) cb(sessionId, status);
  }

  private emitError(sessionId: string, error: ProviderError): void {
    for (const cb of this.errorCallbacks) cb(sessionId, error);
  }

  private resolveBinaryPath(config: ProviderConfig): string | undefined {
    return resolveCopilotExplicitBinaryPathSync({ binaryPath: config.binaryPath })
      ?? resolveCopilotStandaloneBinaryPathSync();
  }

  private resolveDefaultModel(): string | undefined {
    return this.config && isNonEmptyString(this.config.agentId) ? this.config.agentId : undefined;
  }

  private resolveApprovalTimeoutMs(config: ProviderConfig): number {
    const candidate = config.approvalTimeoutMs;
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return Math.floor(candidate);
    }
    return DEFAULT_APPROVAL_TIMEOUT_MS;
  }

  private looksBackgroundTainted(args: unknown): boolean {
    if (!args || typeof args !== 'object') return false;
    const record = args as Record<string, unknown>;
    const command = isNonEmptyString(record.command) ? record.command.toLowerCase() : '';
    return record.mode === 'async'
      || record.background === true
      || record.detached === true
      || record.runInBackground === true
      || record.isBackground === true
      || /(^|\s)nohup(\s|$)/.test(command)
      || /(^|\s)disown(\s|$)/.test(command)
      || /(^|\s)start\s+\/b(\s|$)/.test(command)
      || /(^|\s)start-process(\s|$)/.test(command)
      || /(^|[^&])&(\s|$)/.test(command);
  }

  private shouldIgnoreCancelledEvent(type: string): boolean {
    return type !== 'session.idle'
      && type !== 'session.background_tasks_changed'
      && type !== 'system.notification'
      && type !== 'tool.execution_start';
  }

  private markBackgroundTainted(state: CopilotSessionState): void {
    state.backgroundTainted = true;
    if (state.cancelRequested && !state.rotationInProgress && !this.poisonedSessionIds.has(state.sessionId)) {
      void this.rotatePoisonedSession(state).catch((error) => {
        logger.error({ err: error, provider: this.id, sessionId: state.routeId }, 'Failed to rotate poisoned Copilot session');
        this.emitError(state.routeId, this.makeError(
          PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          'Failed to rotate poisoned Copilot session after cancel',
          false,
          error,
        ));
      });
    }
  }

  private assertConnected(): CopilotClientLike {
    if (!this.client) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, 'Copilot SDK provider not connected', false);
    }
    return this.client;
  }

  private isCopilotAuthErrorMessage(message: string): boolean {
    return /\b(?:not authenticated|authentication required|unauthenticated|login required|please log ?in|sign ?in required)\b/i.test(message);
  }

  private normalizeConnectError(error: unknown): ProviderError {
    const message = error instanceof Error ? error.message : String(error);
    if (/not authenticated|login|log in|sign in/i.test(message)) {
      return this.makeError(PROVIDER_ERROR_CODES.AUTH_FAILED, message, false, error);
    }
    return this.makeError(PROVIDER_ERROR_CODES.CONFIG_ERROR, message, false, error);
  }

  private isProviderError(error: unknown): error is ProviderError {
    return !!error && typeof error === 'object' && 'code' in error && 'message' in error && 'recoverable' in error;
  }

  private makeError(code: string, message: string, recoverable: boolean, details?: unknown): ProviderError {
    return { code, message, recoverable, ...(details !== undefined ? { details } : {}) };
  }
}
