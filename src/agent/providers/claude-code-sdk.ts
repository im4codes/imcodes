import { mergeProcessEnv } from '../../../shared/hook-session-credential.js';
import { DEFAULT_CLAUDE_CODE_MODEL_ID } from '../../shared/models/options.js';
import { setSessionIncognito, withSessionPrivacy } from '../../../shared/session-incognito-context.js';
import { confirmPromiseStop, bindCapturedChildStop, confirmCapturedChildExit } from '../provider-stop-confirmation.js';
import { randomUUID } from 'node:crypto';
import { backpressureYield } from '../../util/event-loop-backpressure.js';
import { access } from 'node:fs/promises';
import { constants as fsConstants, statSync } from 'node:fs';
import { type ChildProcess } from 'node:child_process';
import { spawnWithLinuxOomProtection } from '../../util/linux-oom-score.js';
import {
  agentResourceOwner,
  bindAgentProcessResource,
  type AgentProcessResource,
} from './agent-process-resource.js';
import type { SessionResourceOwner } from '../../daemon/session-resource-registry.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query, type Options as ClaudeSdkOptions, type PermissionMode, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { stripLeakedThink } from '../../util/strip-leaked-think.js';
import { killProcessTree } from '../../util/kill-process-tree.js';
import type {
  TransportProvider,
  ProviderCapabilities,
  ProviderConfig,
  ProviderError,
  ProviderModelList,
  SessionConfig,
  SessionInfoUpdate,
  ProviderStatusUpdate,
  ProviderUsageUpdate,
  ProviderDelegationNotification,
  ToolCallEvent,
  ToolExecutionGuard,
} from '../transport-provider.js';
import {
  BACKGROUND_SUBAGENT_WAKE_MODES,
  CONNECTION_MODES,
  normalizeProviderPayload,
  PROVIDER_ACTIVE_TURN_DELIVERY_KINDS,
  SESSION_OWNERSHIP,
  PROVIDER_ERROR_CODES,
} from '../transport-provider.js';
import type { AgentMessage, MessageDelta } from '../../../shared/agent-message.js';
import type { ProviderContextPayload } from '../../../shared/context-types.js';
import type { TransportAttachment } from '../../../shared/transport-attachments.js';
import type { ActivityGeneration, ProviderActiveWorkSnapshot, SessionActivityBusyReason } from '../../../shared/session-activity-types.js';
import { ASK_QUESTION_WAIT_MS } from '../../../shared/ask-question-timing.js';
import { PendingQuestionRegistry, type InteractiveQuestionAnswerer, type ResolvedQuestionStatus } from '../pending-question-registry.js';
import { MEMORY_MCP_STATUS, type MemoryMcpProviderStatusView } from '../../../shared/memory-ws.js';
import logger from '../../util/logger.js';
import { CLAUDE_SDK_EFFORT_LEVELS, type TransportEffortLevel } from '../../../shared/effort-levels.js';
import { normalizeTransportCwd, prepareSpawnCommand, resolveClaudeCodePathForSdk, resolveExecutableForSpawn } from '../transport-paths.js';
import { composeMessageSideProviderPrompt, getProviderSystemTextParts } from '../provider-context-routing.js';
import { rematerializeOutboundPayload } from '../transport-runtime-assembly.js';
import { getDefaultMcpServers } from './getDefaultMcpServers.js';
import { claudeRateLimitsToQuotaMeta, type ClaudeRateLimitInfo } from '../claude-rate-limit.js';
import { formatProviderQuotaLabel } from '../../../shared/provider-quota.js';
import { claudeRateLimitSignal } from '../claude-rate-limit.js';
import { buildClaudeAgentEnv } from '../env-isolation.js';
import { detectLocalAuthContext, hasLocalAuthCandidate, type LocalAuthContext } from '../local-auth-context.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../../shared/memory-mcp-server-name.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
  type AgentDelegationNotificationResult,
} from '../../../shared/agent-delegation.js';
import { CLAUDE_SYNTHETIC_SEED_TEXT } from '../../shared/claude-synthetic-seed.js';
import {
  NATIVE_AGENT_ADMISSION_MODES,
  collectNativeAgentRequestStrings,
  type NativeCollaborationGate,
} from '../../../shared/native-collaboration-policy.js';
import { CLAUDE_NATIVE_AGENT_TOOLS } from '../native-agent-fence.js';
import {
  SDK_SUBAGENT_DETAIL_KIND,
  SDK_SUBAGENT_DIAGNOSTIC,
  SDK_SUBAGENT_PROVIDERS,
  SDK_SUBAGENT_PROVIDER_KINDS,
  SDK_SUBAGENT_SCHEMA_VERSION,
  SDK_SUBAGENT_STATUS,
  SDK_SUBAGENT_TASK_TYPES,
  buildSdkSubagentSafeDetail,
  makeClaudeSubagentCanonicalKey,
  readSdkSubagentStartedAtMs,
  resolveSdkSubagentModel,
  sanitizeSdkSubagentText,
  sdkSubagentDedupSignature,
  type SdkSubagentDetail,
  type SdkSubagentDiagnosticCode,
  type SdkSubagentNormalizedStatus,
} from '../../../shared/sdk-subagent-status.js';

const CLAUDE_BIN = 'claude';
const DEFAULT_PERMISSION_MODE: PermissionMode = 'bypassPermissions';
const CANCEL_INTERRUPT_TIMEOUT_MS = 1_500;
const FORCE_KILL_TIMEOUT_MS = 500;
const RESULT_COMPLETION_FALLBACK_MS = 5_000;
const TASK_NOTIFICATION_WAKE_GRACE_MS = 1_000;
const CONNECTION_CLOSED_CONTINUE_RETRY_LIMIT = 2;
const CONNECTION_CLOSED_CONTINUE_PROMPT = 'continue';
const DEFAULT_SUBAGENT_STALE_WITHOUT_TERMINAL_MS = 15 * 60 * 1000;
const CLAUDE_AUTH_REFRESH_RETRY_LIMIT = 1;
// This is a maximum recovery window, not a fixed delay: the credential poll
// returns as soon as the file changes. Keep enough tail for the observed slow
// refresh path while polling quickly for the normal few-second path.
const DEFAULT_CLAUDE_AUTH_REFRESH_WAIT_MS = 2 * 60 * 1000;
const DEFAULT_CLAUDE_AUTH_REFRESH_POLL_MS = 500;
const CLAUDE_AUTH_RECOVERY_GUIDANCE = 'Authentication recovery required: run `/logout`, fully exit Claude Code, then reopen it and run `/login` before retrying.';
const CLAUDE_SDK_INPUT_PRIORITIES = {
  NEXT_SAFE_BOUNDARY: 'next',
} as const;

// Claude Code ships native scheduling tools (RemoteTrigger creates a claude.ai
// routine; the Cron* tools manage them) that bypass IM.codes entirely. We
// provide our own scheduling via the imcodes-memory MCP cron_* tools, so disable
// the native ones to force the agent through our cron (one source of truth,
// pod-routed, visible in our cron UI).
const DISALLOWED_NATIVE_TOOLS = ['RemoteTrigger', 'CronCreate', 'CronList', 'CronUpdate', 'CronDelete'];
// Native agent tools (spawn, workflow orchestration, send-more-work) stay
// available; every call is routed through the daemon's supervision-authority
// gate BEFORE it runs, which admits only proven analysis in managed sessions.
const CLAUDE_NATIVE_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(CLAUDE_NATIVE_AGENT_TOOLS);
const CLAUDE_NATIVE_AGENT_TOOL_MATCHER = CLAUDE_NATIVE_AGENT_TOOLS.join('|');
const CLAUDE_TASK_SYSTEM_SUBTYPES = new Set([
  'task_started',
  'task_progress',
  'task_updated',
  'task_notification',
]);

function getClaudeMcpServers(config: SessionConfig): Record<string, unknown> {
  const servers = getDefaultMcpServers(config);
  const memoryServer = servers[IMCODES_MEMORY_MCP_SERVER_NAME];
  if (!memoryServer) return servers;
  return {
    ...servers,
    [IMCODES_MEMORY_MCP_SERVER_NAME]: {
      ...memoryServer,
      // Claude Agent SDK >=0.3 starts MCP servers in the background by default.
      // IM.codes' managed memory/send/cron MCP is part of the turn-1 contract,
      // so require it to be connected and included in the initial tool set.
      alwaysLoad: true,
    },
  };
}

const CLAUDE_RUNTIME_SUBAGENT_SYSTEM_SUBTYPES = new Set([
  'subagent_notification',
  'subagent_status',
  'subagent/status',
  'agent_subagent_notification',
  'agent_subagent_status',
  'runtime_subagent_notification',
  'runtime_subagent_status',
]);
const CLAUDE_CHECKLIST_TOOL_NAMES = new Set([
  'todowrite',
  'todo_write',
  'write_todos',
  'writetodos',
  'update_plan',
  'updateplan',
  'update_todo_list',
  'updatetodolist',
  'set_plan',
  'setplan',
]);
const CLAUDE_CHECKLIST_LIST_KEYS = ['todos', 'plan', 'tasks', 'steps'] as const;
const CLAUDE_CHECKLIST_TEXT_KEYS = ['content', 'step', 'text', 'title', 'task', 'description', 'name'] as const;

type ClaudeChecklistInput = {
  plan: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>;
};

interface ClaudeSdkSessionState {
  incognito?: boolean;
  routeId: string;
  sessionName?: string;
  projectName?: string;
  serverId?: string;
  cwd: string;
  env?: Record<string, string>;
  localAuthContext?: LocalAuthContext;
  contextNamespace?: SessionConfig['contextNamespace'];
  model?: string;
  settings?: string | Record<string, unknown>;
  description?: string;
  systemPrompt?: string;
  permissionMode: PermissionMode;
  effort?: TransportEffortLevel;
  started: boolean;
  resumeId: string;
  currentMessageId: string | null;
  lastCompletedMessageId?: string;
  currentText: string;
  currentQuery: ReturnType<typeof query> | null;
  currentChild: ChildProcess | null;
  /** Owner identity for the registry lease on the spawned agent CLI. */
  resourceOwner?: SessionResourceOwner | null;
  /** Registry lease for `currentChild`, released when it exits or is reaped. */
  agentResource?: AgentProcessResource;
  completed: boolean;
  cancelled: boolean;
  finalMetadata?: Record<string, unknown>;
  lastAssistantUsage?: ClaudeUsageSnapshot;
  contextUsageRequestSerial: number;
  /** Cached per-type Claude rate-limit snapshots (five_hour / seven_day*). Each
   *  `rate_limit_event` carries ONE window; accumulate across the session so the
   *  weekly window — which only surfaces near a limit — is retained once seen. */
  rateLimits?: Record<string, ClaudeRateLimitInfo>;
  pendingComplete?: AgentMessage;
  pendingError?: ProviderError;
  currentPayload?: ProviderContextPayload;
  currentAllowResumeFallback?: boolean;
  currentStartedAsResume?: boolean;
  currentConnectionClosedRetriesRemaining?: number;
  currentAuthRefreshRetriesRemaining?: number;
  authRefreshRetryPending: boolean;
  turnGeneration: number;
  runtimeActivityGeneration?: ActivityGeneration;
  resultCompletionTimer: ReturnType<typeof setTimeout> | null;
  resultCompletionGeneration?: number;
  taskNotificationWakeTimer: ReturnType<typeof setTimeout> | null;
  pendingTaskNotificationWakes: Map<string, ClaudeTaskWake>;
  /** Once a foreground turn settles while subagents remain active, the SDK
   * query is retained only to carry later user input and task notifications.
   * In this mode top-level terminal assistant messages, rather than trailing
   * success `result` frames, are the visible foreground completion boundary. */
  retainedSubagentMode: boolean;
  toolCalls: Map<number, ToolCallEvent & { partialInputJson?: string }>;
  runtimeAgentToolCalls: Map<string, { canonicalKey: string; agentPath: string; agentName?: string; model?: string; prompt?: string; startedAtMs: number }>;
  modelByToolUseId: Map<string, string>;
  streamModelByToolUseId: Map<string, string>;
  runtimeSubagentModelsByKey: Map<string, string>;
  runtimeSubagentStartedAtByKey: Map<string, number>;
  emittedToolStates: Map<string, string>;
  /** AskUserQuestion calls observed in stream frames before `canUseTool` registers its pause. */
  pendingAskStreamTools: Map<string, ToolCallEvent>;
  subagentTasks: Map<string, ClaudeTaskState>;
  /** Tool-use ids observed inside a subagent stream. Their lifecycle belongs
   *  to that subagent, not to this session's foreground timeline. */
  nestedClaudeToolUseIds: Set<string>;
  emittedSubagentStates: Map<string, string>;
  lastStatusSignature: string | null;
  /** Streaming-input channel for the live query (see SdkInputQueue). Lets a new
   *  user message reach a query that is still open while only subagents run —
   *  the single-shot `prompt: string` form could never accept one. */
  inputQueue?: SdkInputQueue;
}

/**
 * Push-based `AsyncIterable<SDKUserMessage>` for the Agent SDK's streaming-input
 * mode (`query({ prompt: <asyncIterable> })`).
 *
 * WHY: with `prompt: string` the SDK closes its input after the single message,
 * so `send()` had to reject with "already busy" whenever a query was still open.
 * A Task subagent runs INSIDE the parent query, and closeSettledQueryIfNoSubagents
 * deliberately keeps that query open while subagents are active — so the exact
 * window where the main agent is idle-but-waiting was also the window where no
 * message could get in. This queue keeps the input channel open so a message can
 * be pushed into the live query instead of being rejected (or forcing a close(),
 * which would kill the subagents with it).
 *
 * The queue is never auto-ended: query teardown stays owned by the existing
 * lifecycle (closeSettledQueryIfNoSubagents / cancel / endSession), so single-shot
 * behaviour is unchanged for turns that have no subagents.
 */
class SdkInputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly buffer: SDKUserMessage[] = [];
  private pendingResolve: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  private ended = false;

  push(input: string | SDKUserMessage): void {
    const message = typeof input === 'string' ? {
      type: 'user',
      message: { role: 'user', content: input },
      parent_tool_use_id: null,
    } as SDKUserMessage : input;
    const resolve = this.pendingResolve;
    if (resolve) {
      this.pendingResolve = null;
      resolve({ value: message, done: false });
      return;
    }
    this.buffer.push(message);
  }

  /** Close the input channel; the SDK ends the query once it drains. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    const resolve = this.pendingResolve;
    if (resolve) {
      this.pendingResolve = null;
      resolve({ value: undefined as unknown as SDKUserMessage, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const buffered = this.buffer.shift();
      if (buffered) {
        yield buffered;
        continue;
      }
      if (this.ended) return;
      const next = await new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
        this.pendingResolve = resolve;
      });
      if (next.done) return;
      yield next.value;
    }
  }
}

interface ClaudeUsageSnapshot {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function normalizeClaudeUsageSnapshot(value: unknown): ClaudeUsageSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const usage = value as ClaudeUsageSnapshot;
  const normalized: ClaudeUsageSnapshot = {
    ...(typeof usage.input_tokens === 'number' ? { input_tokens: usage.input_tokens } : {}),
    ...(typeof usage.output_tokens === 'number' ? { output_tokens: usage.output_tokens } : {}),
    ...(typeof usage.cache_read_input_tokens === 'number' ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}),
    ...(typeof usage.cache_creation_input_tokens === 'number' ? { cache_creation_input_tokens: usage.cache_creation_input_tokens } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

interface ClaudeTaskUsageSnapshot {
  total_tokens?: number;
  tool_uses?: number;
  duration_ms?: number;
}

interface ClaudeTaskState {
  taskId: string;
  canonicalKey: string;
  toolUseId?: string;
  description?: string;
  model?: string;
  taskType?: string;
  workflowName?: string;
  rawStatus?: string;
  normalizedStatus: SdkSubagentNormalizedStatus;
  summary?: string;
  usage?: ClaudeTaskUsageSnapshot;
  lastToolName?: string;
  outputFile?: string;
  error?: string;
  backgrounded?: boolean;
  diagnosticCode?: SdkSubagentDiagnosticCode;
  terminal: boolean;
  active: boolean;
  startedAtMs: number;
  lastUpdatedAt: number;
  parentWakeHandled?: boolean;
  spawnDepth?: number;
  nested: boolean;
}

const CLAUDE_LOCAL_BASH_TASK_TYPE = SDK_SUBAGENT_TASK_TYPES.LOCAL_BASH;
const CLAUDE_LOCAL_AGENT_TASK_TYPE = SDK_SUBAGENT_TASK_TYPES.LOCAL_AGENT;

interface ClaudeTaskWake {
  status: SdkSubagentNormalizedStatus;
  kind: 'bash' | 'agent' | 'task';
}

type ClaudeToolBlock = {
  type: 'tool_use' | 'server_tool_use' | 'mcp_tool_use';
  id?: string;
  name?: string;
  input?: unknown;
};

type ClaudeTaskLifecycleMessage = SDKMessage & {
  type: 'system';
  subtype: string;
  [key: string]: unknown;
};

type ClaudeThinkingTokensMessage = {
  type: 'system';
  subtype: 'thinking_tokens';
  estimated_tokens?: number;
};

function collectAssistantText(message: SDKMessage): string {
  if (message.type !== 'assistant' || !Array.isArray(message.message.content)) return '';
  return message.message.content
    .map((block) => {
      if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') return '';
      return block.text;
    })
    .filter(Boolean)
    .join('');
}

function makeMessageId(state: ClaudeSdkSessionState): string {
  return state.currentMessageId ?? `${state.resumeId}:${randomUUID()}`;
}

function normalizeStatusName(status: string | undefined): string {
  return (status ?? '').replace(/[_\s-]+/g, '').toLowerCase();
}

/**
 * A genuine Claude auth-failure notice, as opposed to prose that mentions one.
 *
 * Anchored to a message or segment boundary on purpose. The previous predicate
 * made the `api error:` prefix optional, so it reduced to "a bare 401 anywhere
 * in the text" — and it is applied to assistant prose, not only to transport
 * errors. Any answer that merely contained the digits matched: a currency
 * amount (`401.61 元/G/月`), a source line (`enroll.ts:401`), an explanation of
 * what HTTP 401 means, or a truthful quotation of an error while discussing
 * this very detector. Each of those got "run /logout and restart" appended to a
 * correct answer, which is worse than saying nothing: it tells the user their
 * session is broken when it is not.
 *
 * A real notice occupies a whole message or a whole `; `-joined SDK error
 * segment. Prose embeds the phrase mid-sentence, and that is the distinction
 * this matches on.
 */
const CLAUDE_AUTH_FAILURE_SEGMENT =
  /(?:^|[\n;]\s*)(?:failed to authenticate\b|invalid authentication credentials\b|api error:\s*401\b)/i;

export function isClaudeAuthFailureMessage(message: string): boolean {
  return CLAUDE_AUTH_FAILURE_SEGMENT.test(message.trim());
}

function appendClaudeAuthRecoveryGuidance(message: string): string {
  if (isClaudeCredentialRefresh403(message)) return message;
  if (!isClaudeAuthFailureMessage(message)) return message;
  return appendClaudeAuthRecoveryGuidanceUnconditionally(message);
}

function appendClaudeAuthRecoveryGuidanceUnconditionally(message: string): string {
  if (message.includes(CLAUDE_AUTH_RECOVERY_GUIDANCE)) return message;
  return `${message}\n\n${CLAUDE_AUTH_RECOVERY_GUIDANCE}`;
}

function isClaudeCredentialRefresh403(message: string): boolean {
  return /^failed to authenticate\.\s*api error:\s*403\s+request not allowed\.?$/i.test(
    message.trim().replace(/\s+/g, ' '),
  );
}

function getClaudeAuthRefreshDurationMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

function getSubagentStaleWithoutTerminalMs(): number {
  const raw = process.env.IMCODES_CLAUDE_SUBAGENT_STALE_MS;
  if (!raw) return DEFAULT_SUBAGENT_STALE_WITHOUT_TERMINAL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_SUBAGENT_STALE_WITHOUT_TERMINAL_MS;
}

function parseRuntimeSubagentTag(line: string): Record<string, unknown> | null {
  const match = /^<subagent_notification>([\s\S]+)<\/subagent_notification>$/.exec(line.trim());
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]!);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { type: 'subagent_notification', ...(parsed as Record<string, unknown>) };
  } catch {
    return null;
  }
}

type SdkPermissionResult =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
  | { behavior: 'deny'; message: string; interrupt?: boolean };

export class ClaudeCodeSdkProvider implements TransportProvider, InteractiveQuestionAnswerer {
  readonly id = 'claude-code-sdk';
  readonly connectionMode = CONNECTION_MODES.LOCAL_SDK;
  readonly sessionOwnership = SESSION_OWNERSHIP.SHARED;
  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    toolCalling: true,
    approval: false,
    sessionRestore: true,
    multiTurn: true,
    attachments: false,
    sessionSystemPrompt: true,
    reasoningEffort: true,
    // Every query names its cwd (the pair workspace, else the session cwd); a resumed session keeps its history under another cwd.
    turnCwd: true,
    supportedEffortLevels: CLAUDE_SDK_EFFORT_LEVELS,
    contextSupport: 'full-normalized-context-injection',
    backgroundSubagentWake: BACKGROUND_SUBAGENT_WAKE_MODES.NATIVE,
    activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
    nativeAgentAdmission: NATIVE_AGENT_ADMISSION_MODES.PRE_EXECUTION_GATE,
    compact: {
      execution: 'slash-command',
      providerCommand: '/compact',
      verified: true,
      completion: 'status-only',
      cancellation: 'provider-cancel',
      reason: 'Verified with Claude Agent SDK 0.2.119 supportedCommands(): compact is a provider slash command, not an active RPC.',
      // The session system text rides in the SDK `systemPrompt` option on every query, never in the compactable history.
      reassertsSessionSystemText: true,
    },
  };

  private config: ProviderConfig | null = null;
  private sessions = new Map<string, ClaudeSdkSessionState>();

  /**
   * Teardowns started from synchronous helpers.
   *
   * Three call sites are sync by contract — one returns a boolean used in
   * conditions, one arms a timer — so they cannot await the escalation. They
   * must not DISCARD it either: a dropped promise is how a SIGTERM lands with
   * its SIGKILL never following. They are tracked here and drained by
   * `disconnect()`, which is what daemon shutdown awaits.
   */
  private pendingTeardowns = new Set<Promise<void>>();
  private deltaCallbacks: Array<(sessionId: string, delta: MessageDelta) => void> = [];
  private completeCallbacks: Array<(sessionId: string, message: AgentMessage) => void> = [];
  private errorCallbacks: Array<(sessionId: string, error: ProviderError) => void> = [];
  private toolCallCallbacks: Array<(sessionId: string, tool: ToolCallEvent) => void> = [];
  private nativeCollaborationGate?: NativeCollaborationGate;
  private toolExecutionGuard?: ToolExecutionGuard;
  private participantTurnResolver?: (sessionId: string) => boolean;
  private sessionInfoCallbacks: Array<(sessionId: string, info: SessionInfoUpdate) => void> = [];
  private statusCallbacks: Array<(sessionId: string, status: ProviderStatusUpdate) => void> = [];
  private usageCallbacks: Array<(sessionId: string, update: ProviderUsageUpdate) => void> = [];
  // AskUserQuestion pause/answer lifecycle — generic, provider-agnostic.
  private readonly questions = new PendingQuestionRegistry<SdkPermissionResult>();

  /**
   * {@link InteractiveQuestionAnswerer}. The user's choice is conveyed to the
   * model as a `deny` message it reads as the answer, so it continues in the
   * SAME turn. Returns false when nothing was pending (timed out / self-
   * continued) — the daemon then delivers the answer as a normal message.
   */
  resolvePendingQuestion(
    sessionName: string,
    answer: string,
    expectedToolUseId?: string,
    options?: { onBeforeSubmit?: () => boolean },
  ): ResolvedQuestionStatus {
    return this.questions.resolveIfMatches(
      sessionName,
      { behavior: 'deny', message: answer, interrupt: false },
      expectedToolUseId,
      options?.onBeforeSubmit,
    );
  }

  answerPendingQuestion(sessionName: string, answer: string, expectedToolUseId?: string): boolean {
    return this.resolvePendingQuestion(sessionName, answer, expectedToolUseId) === 'resolved';
  }

  hasPendingQuestion(sessionId: string, expectedToolUseId?: string): boolean {
    const state = this.sessions.get(sessionId);
    return this.questions.has(state?.sessionName ?? sessionId, expectedToolUseId);
  }

  async connect(config: ProviderConfig): Promise<void> {
    // Probe the binary the SDK will actually spawn. The default name `claude`
    // is resolved to the native binary bundled with our SDK dependency (then
    // common per-user installs) -- exactly like every real spawn does. Probing
    // the bare name instead only asked whether `claude` is on the daemon's
    // PATH, which a systemd/nvm daemon's usually is not: connect() then failed
    // with `spawn claude ENOENT` on machines that run Claude fine (every
    // Claude/MiniMax/GLM session failed to start, and auto-resume failed the
    // same way). Windows keeps its own shim resolution below.
    const configuredBinary = this.getConfiguredBinaryPath(config);
    const binaryPath = resolveClaudeCodePathForSdk(configuredBinary);
    const resolved = resolveExecutableForSpawn(binaryPath);
    await access(resolved.executable, fsConstants.X_OK).catch(async () => {
      const { execFile } = await import('node:child_process');
      const prepared = prepareSpawnCommand(resolved, ['--version'], process.env);
      await new Promise<void>((resolve, reject) => {
        execFile(
          prepared.command,
          prepared.args,
          {
            windowsHide: true,
            shell: false,
            ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          },
          (err) => (err ? reject(err) : resolve()),
        );
      });
    });
    this.config = config;
    logger.info({ provider: this.id, resolved: resolved.executable }, 'Claude Code SDK provider connected');
  }

  getMemoryMcpStatus(): MemoryMcpProviderStatusView {
    return {
      providerId: this.id,
      status: this.config ? MEMORY_MCP_STATUS.READY : MEMORY_MCP_STATUS.UNKNOWN,
      connected: Boolean(this.config),
      degradedReasons: [],
    };
  }

  async listModels(_force?: boolean): Promise<ProviderModelList> {
    const { getClaudeSdkAvailableModels } = await import('../sdk-runtime-config.js');
    const { getClaudeSdkRuntimeConfig } = await import('../sdk-runtime-config.js');
    const [models, cfg] = await Promise.all([
      Promise.resolve(getClaudeSdkAvailableModels()),
      getClaudeSdkRuntimeConfig(false),
    ]);
    const auth = await detectLocalAuthContext(this.id);
    return {
      models: models.map((id) => ({ id })),
      defaultModel: models.includes(DEFAULT_CLAUDE_CODE_MODEL_ID) ? DEFAULT_CLAUDE_CODE_MODEL_ID : models[0],
      isAuthenticated: auth.authenticated && auth.reusable,
      ...(!(auth.authenticated && auth.reusable) ? { error: `Claude local auth unavailable: ${auth.reason ?? 'unknown reason'}` } : {}),
      ...(cfg.planLabel ? {} : {}), // planLabel lives in session-info, not model list
    };
  }

  async refreshAuthAfterLogin(): Promise<void> {
    if (!this.config) return;
    for (const state of this.sessions.values()) {
      if (state.currentQuery || state.authRefreshRetryPending) continue;
      const authEnv = mergeProcessEnv(process.env, state.env ?? {});
      if (!hasLocalAuthCandidate(this.id, authEnv)) {
        state.localAuthContext = undefined;
        continue;
      }
      try {
        const refreshed = await detectLocalAuthContext(this.id, authEnv);
        state.localAuthContext = refreshed.authenticated && refreshed.reusable ? refreshed : undefined;
      } catch (err) {
        state.localAuthContext = undefined;
        logger.debug({ provider: this.id, routeId: state.routeId, err }, 'Claude SDK auth context re-probe failed after login');
      }
    }
  }

  async disconnect(): Promise<void> {
    this.questions.releaseAll();
    for (const state of this.sessions.values()) {
      this.clearResultCompletionFallback(state);
      this.clearTaskNotificationWake(state);
      try { state.currentQuery?.close(); } catch {}
      await this.terminateChild(state);
    }
    // Anything a synchronous helper started must finish its escalation before
    // shutdown reports this phase complete.
    if (this.pendingTeardowns.size > 0) {
      await Promise.allSettled([...this.pendingTeardowns]);
    }
    this.sessions.clear();
    this.config = null;
  }

  async createSession(config: SessionConfig): Promise<string> {
    const routeId = config.bindExistingKey ?? config.sessionKey;
    const existing = config.fresh ? undefined : this.sessions.get(routeId);
    setSessionIncognito(routeId, config.incognito === true || existing?.incognito === true);
    const resumeId = config.resumeId ?? existing?.resumeId ?? routeId;
    const authEnv = mergeProcessEnv(process.env, config.env ?? existing?.env ?? {});
    const localAuthContext = config.authContext
      ?? (hasLocalAuthCandidate(this.id, authEnv) ? await detectLocalAuthContext(this.id, authEnv) : existing?.localAuthContext);
    if ((config.authContext !== undefined || hasLocalAuthCandidate(this.id, authEnv))
      && (!localAuthContext?.authenticated || !localAuthContext.reusable)) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, `Claude local auth unavailable: ${localAuthContext?.reason ?? 'authentication context could not be verified'}`, false);
    }
    this.sessions.set(routeId, {
      routeId,
      incognito: config.incognito === true || existing?.incognito === true,
      sessionName: config.sessionName ?? existing?.sessionName,
      projectName: config.projectName ?? existing?.projectName,
      serverId: config.serverId ?? existing?.serverId,
      cwd: normalizeTransportCwd(config.cwd) ?? existing?.cwd ?? normalizeTransportCwd(process.cwd())!,
      env: config.env ?? existing?.env,
      localAuthContext,
      contextNamespace: config.contextNamespace ?? existing?.contextNamespace,
      model: typeof config.agentId === 'string' ? config.agentId : existing?.model,
      settings: config.settings ?? existing?.settings,
      description: config.description ?? existing?.description,
      systemPrompt: config.systemPrompt ?? existing?.systemPrompt,
      permissionMode: this.resolvePermissionMode(),
      effort: config.effort ?? existing?.effort,
      started: !!(config.resumeId && config.skipCreate),
      resumeId,
      currentMessageId: existing?.currentMessageId ?? null,
      currentText: existing?.currentText ?? '',
      currentQuery: null,
      currentChild: null,
      resourceOwner: agentResourceOwner(config) ?? existing?.resourceOwner ?? null,
      completed: false,
      cancelled: false,
      finalMetadata: existing?.finalMetadata,
      lastAssistantUsage: existing?.lastAssistantUsage,
      contextUsageRequestSerial: existing?.contextUsageRequestSerial ?? 0,
      rateLimits: existing?.rateLimits,
      pendingComplete: undefined,
      currentPayload: undefined,
      currentAllowResumeFallback: undefined,
      currentStartedAsResume: undefined,
      currentConnectionClosedRetriesRemaining: undefined,
      currentAuthRefreshRetriesRemaining: undefined,
      authRefreshRetryPending: false,
      turnGeneration: existing?.turnGeneration ?? 0,
      resultCompletionTimer: null,
      taskNotificationWakeTimer: null,
      pendingTaskNotificationWakes: new Map(),
      resultCompletionGeneration: undefined,
      retainedSubagentMode: false,
      toolCalls: new Map(),
      runtimeAgentToolCalls: new Map(),
      modelByToolUseId: existing?.modelByToolUseId ?? new Map(),
      streamModelByToolUseId: existing?.streamModelByToolUseId ?? new Map(),
      runtimeSubagentModelsByKey: existing?.runtimeSubagentModelsByKey ?? new Map(),
      runtimeSubagentStartedAtByKey: existing?.runtimeSubagentStartedAtByKey ?? new Map(),
      emittedToolStates: new Map(),
      pendingAskStreamTools: new Map(),
      subagentTasks: existing?.subagentTasks ?? new Map(),
      nestedClaudeToolUseIds: existing?.nestedClaudeToolUseIds ?? new Set(),
      emittedSubagentStates: new Map(),
      lastStatusSignature: null,
    });
    this.emitSessionInfo(routeId, { resumeId, ...(config.effort ? { effort: config.effort } : {}) });
    return routeId;
  }

  getSessionDiagnostics(sessionId: string): Record<string, unknown> | null {
    const state = this.sessions.get(sessionId);
    if (!state) return null;
    const activeReason = state.currentQuery
      ? 'query'
      : state.currentChild
        ? 'child'
        : state.authRefreshRetryPending
          ? 'auth-refresh'
        : state.pendingComplete
          ? 'pending-complete'
          : state.resultCompletionTimer
            ? 'completion-fallback'
            : null;
    return {
      provider: this.id,
      routeId: state.routeId,
      active: activeReason !== null,
      activeReason,
      started: state.started,
      resumeId: state.resumeId,
      currentMessageId: state.currentMessageId,
      currentTextLength: state.currentText.length,
      currentQueryActive: Boolean(state.currentQuery),
      currentChildActive: Boolean(state.currentChild && !state.currentChild.killed),
      authRefreshRetryPending: state.authRefreshRetryPending,
      completed: state.completed,
      cancelled: state.cancelled,
      pendingComplete: Boolean(state.pendingComplete),
      pendingError: Boolean(state.pendingError),
      resultCompletionFallbackArmed: Boolean(state.resultCompletionTimer),
      resultCompletionGeneration: state.resultCompletionGeneration ?? null,
      retainedSubagentMode: state.retainedSubagentMode,
      turnGeneration: state.turnGeneration,
      toolCallCount: state.toolCalls.size,
      runtimeAgentToolCallCount: state.runtimeAgentToolCalls.size,
      subagentTaskCount: state.subagentTasks.size,
    };
  }

  getActiveWorkSnapshot(sessionId: string): ProviderActiveWorkSnapshot | null {
    const state = this.sessions.get(sessionId);
    if (!state) return null;
    this.expireStaleClaudeSubagentTasks(sessionId, state);
    const activeToolCount = state.toolCalls.size + Array.from(state.runtimeAgentToolCalls.values()).length;
    const activeSubagentTasks = this.activeClaudeSubagentTasks(state);
    const blockingSubagentCount = activeSubagentTasks.filter((task) => task.backgrounded !== true).length;
    const backgroundedSubagentCount = activeSubagentTasks.length - blockingSubagentCount;
    const onlyBackgroundedSubagents = activeSubagentTasks.length > 0 && blockingSubagentCount === 0;
    const waitingForTaskNotification = state.completed && !state.pendingComplete && blockingSubagentCount > 0;
    const settledIncognitoIdle = Boolean(
      state.incognito && state.completed && !state.pendingComplete && !state.cancelled,
    );
    const backgroundActive = Boolean(
      state.resultCompletionTimer
      || state.authRefreshRetryPending
      || (state.currentQuery && !waitingForTaskNotification && !onlyBackgroundedSubagents && !settledIncognitoIdle)
      || (state.currentChild && !state.currentChild.killed && !waitingForTaskNotification && !onlyBackgroundedSubagents && !settledIncognitoIdle),
    );
    const busyReasons: SessionActivityBusyReason[] = [];
    if (activeToolCount > 0) busyReasons.push('provider_tool_item');
    if (activeSubagentTasks.length > 0 || backgroundActive) busyReasons.push('background_monitor');
    return {
      status: 'current',
      activeWorkCount: activeToolCount + activeSubagentTasks.length + (backgroundActive ? 1 : 0),
      // Subagent-only window: the main turn already settled and the query is held
      // open ONLY for the subagents. They are real work (activeWorkCount above
      // stays truthful, and closeSettledQueryIfNoSubagents still needs it), but they
      // are NOT turn work — reporting them here lets the runtime dispatch a new
      // message instead of queueing it behind the subagent. Explicitly detached
      // local_bash tasks are background work from their first snapshot; retaining
      // them here also lets lifecycle-sensitive consumers (notably auto-upgrade)
      // protect the process without making ordinary sends wait for it.
      backgroundWorkCount: backgroundedSubagentCount
        + (waitingForTaskNotification ? blockingSubagentCount : 0),
      activeToolCount,
      busyReasons,
      activityGeneration: state.runtimeActivityGeneration,
      providerDiagnosticGeneration: state.turnGeneration,
      updatedAt: Date.now(),
    };
  }

  async endSession(sessionId: string): Promise<void> {
    // Release any paused AskUserQuestion so a torn-down session never leaks a
    // pending timer / unresolved canUseTool promise. Keyed by sessionName.
    const state = this.sessions.get(sessionId);
    this.questions.release(state?.sessionName ?? sessionId);
    if (state) {
      state.cancelled = true;
      this.clearResultCompletionFallback(state);
      this.clearTaskNotificationWake(state);
      try { state.currentQuery?.close(); } catch {}
      await this.terminateChild(state);
      this.sessions.delete(sessionId);
    }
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

  setNativeCollaborationGate(gate: NativeCollaborationGate): void {
    this.nativeCollaborationGate = gate;
  }

  setToolExecutionGuard(guard: ToolExecutionGuard): void {
    this.toolExecutionGuard = guard;
  }

  setParticipantTurnResolver(resolver: (sessionId: string) => boolean): void {
    this.participantTurnResolver = resolver;
  }

  private isParticipantTurn(state: ClaudeSdkSessionState): boolean {
    if (state.currentPayload?.participantRestricted) return true;
    try {
      return this.participantTurnResolver?.(state.routeId) === true;
    } catch {
      return true;
    }
  }

  /**
   * PreToolUse hook for Bash and file-access tools: the daemon may refuse a call before
   * it runs (e.g., pair main-checkout git writes or shared-participant sensitive paths).
   * Owner guard errors allow the call; shared-participant guard errors fail closed.
   */
  private async evaluateToolExecutionHook(state: ClaudeSdkSessionState, input: unknown): Promise<Record<string, unknown>> {
    const hookInput = this.asRecord(input);
    const guard = this.toolExecutionGuard;
    if (!guard || !hookInput || hookInput.hook_event_name !== 'PreToolUse') return {};
    try {
      const decision = await guard(state.routeId, {
        toolName: typeof hookInput.tool_name === 'string' ? hookInput.tool_name : '',
        input: hookInput.tool_input,
        cwd: typeof hookInput.cwd === 'string' && hookInput.cwd ? hookInput.cwd : state.cwd,
        ...(typeof hookInput.tool_use_id === 'string' ? { toolUseId: hookInput.tool_use_id } : {}),
      });
      if (decision.allow) return {};
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } };
    } catch (error) {
      if (this.isParticipantTurn(state)) {
        logger.warn({ provider: this.id, sessionName: state.sessionName, error }, 'Claude SDK tool execution guard failed during participant turn; failing closed');
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Sensitive path policy: verification failed' } };
      }
      logger.warn({ provider: this.id, sessionName: state.sessionName, error }, 'Claude SDK tool execution guard failed; allowing the call');
      return {};
    }
  }

  /**
   * PreToolUse hook for native agent tools (Agent/Task spawn, Workflow
   * orchestration, SendMessage follow-up work). It records the request through
   * the daemon's advisory contract callback; it never vetoes the provider call.
   */
  private evaluateNativeAgentToolHook(state: ClaudeSdkSessionState, input: unknown): Record<string, unknown> {
    const hookInput = this.asRecord(input);
    if (!hookInput || hookInput.hook_event_name !== 'PreToolUse') return {};
    const toolName = typeof hookInput.tool_name === 'string' ? hookInput.tool_name : '';
    if (!CLAUDE_NATIVE_AGENT_TOOL_NAMES.has(toolName)) return {};
    const gate = this.nativeCollaborationGate;
    if (!gate) return {};
    // Every request string the tool carries: prompt and description, a
    // workflow's script, name and args, a follow-up message.
    const requestText = collectNativeAgentRequestStrings(hookInput.tool_input).join('\n');
    try {
      gate(state.routeId, {
        provider: this.id,
        toolName,
        requestText,
        ...(typeof hookInput.tool_use_id === 'string' ? { toolUseId: hookInput.tool_use_id } : {}),
      });
    } catch (error) {
      logger.warn({ provider: this.id, sessionName: state.sessionName, error }, 'Claude SDK native collaboration advisory failed');
    }
    return {};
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

  onUsage(cb: (sessionId: string, update: ProviderUsageUpdate) => void): () => void {
    this.usageCallbacks.push(cb);
    return () => {
      const idx = this.usageCallbacks.indexOf(cb);
      if (idx >= 0) this.usageCallbacks.splice(idx, 1);
    };
  }

  setSessionAgentId(sessionId: string, agentId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.model = agentId;
  }

  setSessionEffort(sessionId: string, effort: TransportEffortLevel): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.effort = effort;
    this.emitSessionInfo(sessionId, { effort });
  }

  async send(sessionId: string, payloadOrMessage: string | ProviderContextPayload, _attachments?: TransportAttachment[], extraSystemPrompt?: string): Promise<void> {
    if (!this.config) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, 'Claude Code SDK provider not connected', false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `Unknown Claude SDK session: ${sessionId}`, false);
    }
    if (state.currentQuery || state.authRefreshRetryPending) {
      // Subagent-only idle: the main turn already settled and the query is being
      // held open ONLY because subagents are still running (see
      // closeSettledQueryIfNoSubagents). The user sees an idle agent, so a message
      // must get through — delivering it into the live query's streaming input
      // is the only way that does not close the query and kill those subagents.
      if (state.inputQueue && (this.isSubagentOnlyIdle(state) || (state.incognito && state.completed && !state.cancelled))) {
        const queued = rematerializeOutboundPayload(
          normalizeProviderPayload(payloadOrMessage, _attachments, extraSystemPrompt),
        );
        state.runtimeActivityGeneration = queued.activityGeneration;
        // This is a new visible foreground turn inside the retained query.
        state.completed = false;
        state.currentMessageId = null;
        state.currentText = '';
        this.resetClaudeTurnUsage(state);
        state.pendingComplete = undefined;
        state.pendingError = undefined;
        this.clearTaskNotificationWake(state);
        // A new visible turn starts here without going through startQuery, so
        // none of its per-turn resets run. Finished subagent rows from the
        // previous turn would otherwise stay and be re-notified later.
        this.pruneTerminalSubagentTasks(state);
        state.inputQueue.push(queued.assembledMessage);
        return;
      }
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Claude SDK session is already busy', true);
    }
    const payload = normalizeProviderPayload(payloadOrMessage, _attachments, extraSystemPrompt);
    state.runtimeActivityGeneration = payload.activityGeneration;
    if (!state.localAuthContext) {
      const authEnv = mergeProcessEnv(process.env, state.env ?? {});
      if (hasLocalAuthCandidate(this.id, authEnv)) {
        const refreshed = await detectLocalAuthContext(this.id, authEnv).catch(() => null);
        if (refreshed?.authenticated && refreshed.reusable) {
          state.localAuthContext = refreshed;
        }
      }
    }
    await this.startQuery(
      sessionId,
      state,
      payload,
      true,
      CONNECTION_CLOSED_CONTINUE_RETRY_LIMIT,
      CLAUDE_AUTH_REFRESH_RETRY_LIMIT,
    );
  }

  async notifyActiveDelegation(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    const state = this.sessions.get(sessionId);
    if (!state?.currentQuery || !state.inputQueue || state.cancelled) {
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }
    // A queue-appended message is ordinary composer input that merely arrives
    // mid-turn, so it must keep the provenance it would have had if the queue
    // had drained normally. Marking it synthetic peer input made the SAME text
    // human-authored when it drained and "not from the user" when it was
    // appended. Only genuine runtime notifications (delegation replies, peer
    // audits) are synthetic peer input.
    const isHumanAppendedMessage = notification.deliveryKind
      === PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE
      || notification.deliveryKind === PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE;
    state.inputQueue.push({
      type: 'user',
      message: { role: 'user', content: notification.text },
      parent_tool_use_id: null,
      uuid: notification.notificationId,
      // `now` preempts the current Agent SDK turn. A delegation/audit reply is
      // new information for the live task, not a request to stop that task, so
      // it must take the same non-preemptive path as an explicit queue append.
      // `next` is still injected into the active query after its current tool
      // result — it does not wait for the normal idle FIFO to drain.
      priority: CLAUDE_SDK_INPUT_PRIORITIES.NEXT_SAFE_BOUNDARY,
      origin: isHumanAppendedMessage
        ? { kind: 'human' }
        : {
          kind: 'peer',
          from: notification.sourceSessionName,
          name: notification.delegationId,
        },
      shouldQuery: true,
      ...(isHumanAppendedMessage ? {} : { isSynthetic: true }),
    } as SDKUserMessage);
    return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
  }

  private readonly querySettlements = new WeakMap<ReturnType<typeof query>, Promise<void>>();
  private readonly confirmedCancelOperations = new Map<string, Promise<void>>();

  /** Strong Stop proof is the captured query ending or its actual child exit. */
  cancelAndWait(sessionId: string): Promise<void> {
    const existing = this.confirmedCancelOperations.get(sessionId);
    if (existing) return existing;
    const state = this.sessions.get(sessionId);
    const activeQuery = state?.currentQuery;
    if (!state || !activeQuery) return Promise.reject(new Error('Claude has no captured query to confirm stop'));
    const generation = state.turnGeneration;
    const settlement = this.querySettlements.get(activeQuery);
    if (!settlement) return Promise.reject(new Error('Claude query settlement unavailable'));
    const capturedChild = state.currentChild;
    let removeExitListener = () => {};
    const terminal = capturedChild ? Promise.race([
      settlement,
      new Promise<void>((resolve) => {
        if (capturedChild.exitCode !== null || capturedChild.signalCode !== null) { resolve(); return; }
        const onExit = () => resolve();
        capturedChild.once('exit', onExit);
        removeExitListener = () => capturedChild.removeListener('exit', onExit);
      }),
    ]) : settlement;
    const operation = confirmPromiseStop(activeQuery, terminal, () => this.cancel(sessionId),
      () => this.sessions.get(sessionId) === state && state.turnGeneration === generation);
    if (capturedChild) bindCapturedChildStop(capturedChild, operation);
    this.confirmedCancelOperations.set(sessionId, operation);
    void operation.finally(() => {
      removeExitListener();
      if (this.confirmedCancelOperations.get(sessionId) === operation) this.confirmedCancelOperations.delete(sessionId);
    }).catch(() => {});
    return operation;
  }

  async cancel(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const capturedQuery = state.currentQuery;
    const capturedGeneration = state.turnGeneration;
    // Release any paused interactive question synchronously before awaiting
    // subagent cancellation so hasPendingQuestion() clears immediately.
    this.questions.release(state.sessionName ?? sessionId);
    if (capturedQuery || state.authRefreshRetryPending) {
      state.cancelled = true;
    }
    await this.cancelActiveClaudeSubagentTasks(sessionId, state, Date.now(), capturedQuery, capturedGeneration);
    if (
      this.sessions.get(sessionId) !== state
      || state.turnGeneration !== capturedGeneration
      || state.currentQuery !== capturedQuery
    ) {
      return;
    }
    if (!capturedQuery && !state.authRefreshRetryPending) return;
    state.cancelled = true;
    this.clearResultCompletionFallback(state);
    this.clearTaskNotificationWake(state);
    if (!capturedQuery) return;
    try {
      await Promise.race([
        capturedQuery.interrupt(),
        new Promise<void>((resolve) => setTimeout(resolve, CANCEL_INTERRUPT_TIMEOUT_MS)),
      ]);
    } catch {}
    try {
      capturedQuery.close();
    } catch {}
    if (
      this.sessions.get(sessionId) !== state
      || state.turnGeneration !== capturedGeneration
      || state.currentQuery !== capturedQuery
    ) {
      return;
    }
    await this.terminateChild(state);
  }

  private async startQuery(
    sessionId: string,
    state: ClaudeSdkSessionState,
    payload: ProviderContextPayload,
    allowResumeFallback: boolean,
    connectionClosedRetriesRemaining: number,
    authRefreshRetriesRemaining: number,
  ): Promise<void> {
    state.currentText = '';
    state.currentMessageId = null;
    this.resetClaudeTurnUsage(state);
    state.completed = false;
    state.cancelled = false;
    state.finalMetadata = undefined;
    state.pendingComplete = undefined;
    state.pendingError = undefined;
    payload = rematerializeOutboundPayload(payload);
    state.currentPayload = payload;
    state.currentAllowResumeFallback = allowResumeFallback;
    this.clearResultCompletionFallback(state);
    this.clearTaskNotificationWake(state);
    state.retainedSubagentMode = false;
    this.pruneTerminalSubagentTasks(state);
    state.toolCalls.clear();
    state.runtimeAgentToolCalls.clear();
    state.emittedToolStates.clear();
    state.pendingAskStreamTools.clear();
    state.emittedSubagentStates.clear();
    state.lastStatusSignature = null;

    const resolvedBinary = this.resolveBinaryPath(this.config);
    const systemParts = getProviderSystemTextParts(payload);
    const fallbackSystemPrompt = [state.description, state.systemPrompt].filter(Boolean).join('\n\n') || undefined;
    const baseSystemPrompt = systemParts.hasSplitSystemText
      ? systemParts.sessionSystemText
      : (systemParts.combinedSystemText ?? fallbackSystemPrompt);
    const prompt = systemParts.hasSplitSystemText
      ? composeMessageSideProviderPrompt(payload, { includeSessionSystemText: false })
      : payload.assembledMessage;
    if (state.incognito && state.started) throw new Error('Incognito conversation ended; start a new session instead of resuming history.');
    const startedAsResume = state.started;
    state.currentStartedAsResume = startedAsResume;
    state.currentConnectionClosedRetriesRemaining = connectionClosedRetriesRemaining;
    state.currentAuthRefreshRetriesRemaining = authRefreshRetriesRemaining;
    const credentialsMtimeMs = this.readClaudeCredentialsMtimeMs(state);
    const sdkSystemPrompt: ClaudeSdkOptions['systemPrompt'] = baseSystemPrompt ? {
      type: 'preset',
      preset: 'claude_code',
      append: baseSystemPrompt,
    } : undefined;
    const options: Record<string, unknown> = {
      ...(state.incognito ? { persistSession: false, strictMcpConfig: true, debug: false } : {}),
      cwd: payload.turnCwd ?? state.cwd,
      env: buildClaudeAgentEnv({ ...(state.env ?? {}), ...(state.localAuthContext?.env ?? {}) }),
      permissionMode: state.permissionMode,
      disallowedTools: DISALLOWED_NATIVE_TOOLS,
      hooks: {
        PreToolUse: [{
          matcher: CLAUDE_NATIVE_AGENT_TOOL_MATCHER,
          hooks: [async (input: unknown) => this.evaluateNativeAgentToolHook(state, input)],
        }, {
          matcher: 'Bash',
          hooks: [async (input: unknown) => this.evaluateToolExecutionHook(state, input)],
        }, {
          matcher: '^(?:Read|Edit|Write|MultiEdit|NotebookEdit|Glob|Grep|LS)$',
          hooks: [async (input: unknown) => this.evaluateToolExecutionHook(state, input)],
        }],
      },
      pathToClaudeCodeExecutable: resolvedBinary,
      includePartialMessages: true,
      agentProgressSummaries: false,
      forwardSubagentText: false,
      ...(startedAsResume ? { resume: state.resumeId } : { sessionId: state.resumeId }),
      ...(state.model ? { model: state.model } : {}),
      ...(state.settings ? { settings: state.settings } : {}),
      ...(state.effort ? { effort: state.effort } : {}),
      mcpServers: state.incognito ? {} : getClaudeMcpServers({
        sessionKey: state.routeId,
        sessionName: state.sessionName,
        // `startQuery` rebuilds the MCP configuration on every turn (including
        // resume and credential-refresh retries). Keep the resource owner in
        // that rebuild. Omitting these two fields made the managed MCP inherit
        // similarly named variables from the daemon/SDK child environment;
        // when the daemon itself had been started from another managed
        // session, one session's MCP process could therefore present another
        // session's instance/epoch while retaining the correct session name.
        sessionInstanceId: state.resourceOwner?.sessionInstanceId,
        runtimeEpoch: state.resourceOwner?.runtimeEpoch,
        projectName: state.projectName,
        serverId: state.serverId,
        cwd: state.cwd,
        env: state.env,
        contextNamespace: state.contextNamespace,
      }),
      ...(sdkSystemPrompt ? {
        // Claude Agent SDK does not accept `appendSystemPrompt` as a top-level
        // query option. It only serializes the append text from the documented
        // preset form below into its initialize control request. A top-level
        // field survives loose mocks/`as any` but is silently ignored by the
        // real SDK, which left every IM.codes system contract absent on Claude
        // and Anthropic-compatible custom endpoints.
        systemPrompt: sdkSystemPrompt,
      } : {}),
    };
    options.spawnClaudeCodeProcess = (req: { command: string; args: string[]; cwd?: string; env?: Record<string, string>; signal?: AbortSignal }) => {
      const resolved = resolveExecutableForSpawn(req.command, req.env);
      const prepared = prepareSpawnCommand(resolved, req.args, req.env);
      const child = spawnWithLinuxOomProtection(prepared.command, prepared.args, {
        // Own process group and session on POSIX. A reparented descendant keeps
        // its PGID but loses its PPID, so after the agent parent dies this is the
        // only ownership token teardown still has. Without it the eight vitest
        // workers of the incident were unreachable on PPID=1.
        detached: process.platform !== 'win32',
        cwd: req.cwd,
        env: req.env,
        signal: req.signal,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        windowsHide: true,
      });
      state.currentChild = child;
      // Crash coverage: if the daemon dies without running teardown, the
      // startup sweep reaps this group using the registry's process-start
      // fingerprint. Registration is async and this callback must return the
      // ChildProcess synchronously, so the lease object retains the pending
      // registration and `release()` awaits it.
      state.agentResource = bindAgentProcessResource(state.resourceOwner ?? null, child);
      child.once('exit', () => {
        confirmCapturedChildExit(child);
        if (state.currentChild === child) state.currentChild = null;
      });
      child.on('error', (err) => {
        logger.error({ provider: this.id, sessionName: state.sessionName, err }, 'Claude SDK spawn error (suppressed)');
      });
      return child;
    };

    // ── Interactive AskUserQuestion: PAUSE the turn until answered ────────────
    // The SDK awaits canUseTool before running a tool. For AskUserQuestion we
    // return a promise that resolves only when the user answers (delivered as a
    // deny-message the model reads as their choice → same-turn continue) or the
    // wait window elapses (allow → the model self-continues / picks its own).
    // Every other tool is allowed unchanged.
    options.canUseTool = async (toolName: string, input: Record<string, unknown>, opts: { signal?: AbortSignal; toolUseID?: string }) => {
      if (toolName !== 'AskUserQuestion') {
        if (this.toolExecutionGuard) {
          try {
            const decision = await this.toolExecutionGuard(state.routeId, {
              toolName,
              input,
              cwd: payload.turnCwd ?? state.cwd,
              ...(opts.toolUseID ? { toolUseId: opts.toolUseID } : {}),
            });
            if (!decision.allow) {
              return { behavior: 'deny' as const, message: decision.reason };
            }
          } catch (error) {
            if (this.isParticipantTurn(state)) {
              logger.warn({ provider: this.id, sessionName: state.sessionName, error }, 'Claude SDK tool execution guard failed in canUseTool during participant turn; failing closed');
              return { behavior: 'deny' as const, message: 'Sensitive path policy: verification failed' };
            }
            logger.warn({ provider: this.id, sessionName: state.sessionName, error }, 'Claude SDK tool execution guard failed in canUseTool; allowing the call');
          }
        }
        return { behavior: 'allow' as const, updatedInput: input };
      }
      // Key by the daemon-facing sessionName (NOT the internal routeId
      // `sessionId`) so handleAskAnswer — which answers by sessionName — resolves
      // the right pending question. Pause until answered (answerPendingQuestion)
      // or the wait window elapses (fallback allow → the model self-continues).
      const questionScope = state.sessionName ?? sessionId;
      const explicitToolUseId = typeof opts.toolUseID === 'string' && opts.toolUseID.trim()
        ? opts.toolUseID.trim()
        : undefined;
      const stashedKey = explicitToolUseId && state.pendingAskStreamTools.has(explicitToolUseId)
        ? explicitToolUseId
        : (!explicitToolUseId ? this.findMatchingPendingAskStreamToolKey(state, input) : undefined);
      const toolUseId = explicitToolUseId ?? stashedKey ?? this.findMatchingActiveAskToolCallId(state, input);
      const waiting = this.questions.wait(questionScope, {
        timeoutMs: ASK_QUESTION_WAIT_MS,
        fallback: { behavior: 'allow', updatedInput: input },
        signal: opts.signal,
        ...(toolUseId ? { toolUseId } : {}),
      });
      // Coordinate stream tool emission with canUseTool: if the tool_use frame
      // arrived slightly before canUseTool, flush it now that questions.wait()
      // has registered so transport-relay sees hasPendingQuestion === true.
      if (stashedKey) {
        const stashed = state.pendingAskStreamTools.get(stashedKey)!;
        state.pendingAskStreamTools.delete(stashedKey);
        this.emitToolCall(sessionId, state, stashed);
      }
      return waiting;
    };

    // Streaming-input mode: the first user message is pushed into a queue that
    // stays open, so a later send() can reach this same query while it is still
    // running subagents. Query teardown is unchanged (closeSettledQueryIfNoSubagents
    // / cancel / endSession still own it), so turns without subagents behave
    // exactly as they did with the old `prompt: string` form.
    const inputQueue = new SdkInputQueue();
    inputQueue.push(prompt);
    state.inputQueue = inputQueue;
    const q = withSessionPrivacy(state.sessionName, state.incognito === true, () => query({ prompt: inputQueue, options: options as any }));
    const turnGeneration = ++state.turnGeneration;
    state.currentQuery = q;
    const settlement = this.consumeQuery(
      sessionId,
      state,
      q,
      payload,
      allowResumeFallback,
      startedAsResume,
      turnGeneration,
      connectionClosedRetriesRemaining,
      authRefreshRetriesRemaining,
      credentialsMtimeMs,
    );
    this.querySettlements.set(q, settlement);
  }

  private async consumeQuery(
    sessionId: string,
    state: ClaudeSdkSessionState,
    q: ReturnType<typeof query>,
    payload: ProviderContextPayload,
    allowResumeFallback: boolean,
    startedAsResume: boolean,
    turnGeneration: number,
    connectionClosedRetriesRemaining: number,
    authRefreshRetriesRemaining: number,
    credentialsMtimeMs: number | null,
  ): Promise<void> {
    let pendingError: ProviderError | null = null;
    try {
      for await (const msg of q) {
        this.handleMessage(sessionId, state, msg, turnGeneration);
        // Past the SDK's own reader: not pulling the next message while the loop is overloaded lets the SDK's stdout
        // reader fill and the `claude` child wait (nothing is dropped), instead of queueing messages in this heap.
        await backpressureYield();
      }
      if (!pendingError && state.pendingError) {
        pendingError = state.pendingError;
      }
      if (!state.completed && state.cancelled) {
        pendingError = this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'Claude turn cancelled', true);
      }
    } catch (err) {
      pendingError = state.cancelled
        ? this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'Claude turn cancelled', true, err)
        : (state.pendingError ?? this.normalizeError(err));
    } finally {
      // A terminal assistant callback can make the runtime idle and allow a new
      // query to start before this closed iterator reaches finally. Never let a
      // stale iterator clear the newer turn's state.
      if (state.turnGeneration !== turnGeneration) return;
      this.clearResultCompletionFallback(state);
      this.clearTaskNotificationWake(state);
      state.retainedSubagentMode = false;
      state.currentQuery = null;
      state.currentChild = null;
      const pendingComplete = state.pendingComplete;
      state.pendingComplete = undefined;
      state.pendingError = undefined;
      state.currentPayload = undefined;
      state.currentAllowResumeFallback = undefined;
      state.currentStartedAsResume = undefined;
      state.currentConnectionClosedRetriesRemaining = undefined;
      state.currentAuthRefreshRetriesRemaining = undefined;
      state.currentMessageId = null;
      state.currentText = '';
      if (
        !pendingComplete
        && pendingError
        && !state.cancelled
        && isClaudeCredentialRefresh403(pendingError.message)
      ) {
        if (authRefreshRetriesRemaining > 0) {
          state.authRefreshRetryPending = true;
          const refreshed = await this.waitForClaudeCredentialsRefresh(
            sessionId,
            state,
            turnGeneration,
            credentialsMtimeMs,
          );
          state.authRefreshRetryPending = false;
          if (this.sessions.get(sessionId) !== state || state.turnGeneration !== turnGeneration) return;
          if (state.cancelled) {
            pendingError = this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'Claude turn cancelled', true);
          } else if (refreshed) {
            logger.warn(
              { provider: this.id, sessionId, resumeId: state.resumeId },
              'Claude credentials refreshed after a transient 403; retrying the original turn once',
            );
            await this.startQuery(
              sessionId,
              state,
              payload,
              allowResumeFallback,
              connectionClosedRetriesRemaining,
              authRefreshRetriesRemaining - 1,
            );
            return;
          } else {
            pendingError = {
              ...pendingError,
              message: appendClaudeAuthRecoveryGuidanceUnconditionally(pendingError.message),
            };
          }
        } else {
          pendingError = {
            ...pendingError,
            message: appendClaudeAuthRecoveryGuidanceUnconditionally(pendingError.message),
          };
        }
      }
      if (!pendingComplete && pendingError && allowResumeFallback && state.started && this.isMissingResumeError(pendingError.message)) {
        state.started = false;
        logger.info({ provider: this.id, sessionId, resumeId: state.resumeId }, 'Claude SDK resume failed; retrying with sessionId');
        await this.startQuery(
          sessionId,
          state,
          payload,
          false,
          connectionClosedRetriesRemaining,
          authRefreshRetriesRemaining,
        );
        return;
      }
      if (pendingComplete && allowResumeFallback && startedAsResume && this.isNoResponseRequestedResumeArtifact(state, pendingComplete)) {
        const previousResumeId = state.resumeId;
        state.started = false;
        state.resumeId = randomUUID();
        logger.warn(
          { provider: this.id, sessionId, previousResumeId, freshResumeId: state.resumeId },
          'Claude SDK resumed turn returned the synthetic no-response artifact; retrying with a fresh session',
        );
        this.emitSessionInfo(sessionId, {
          resumeId: state.resumeId,
          ...(state.model ? { model: state.model } : {}),
        });
        await this.startQuery(
          sessionId,
          state,
          payload,
          false,
          connectionClosedRetriesRemaining,
          authRefreshRetriesRemaining,
        );
        return;
      }
      if (
        !pendingComplete
        && pendingError
        && !state.cancelled
        && connectionClosedRetriesRemaining > 0
        && this.isConnectionClosedMidResponseError(pendingError.message)
      ) {
        const attempt = CONNECTION_CLOSED_CONTINUE_RETRY_LIMIT - connectionClosedRetriesRemaining + 1;
        logger.warn(
          {
            provider: this.id,
            sessionId,
            resumeId: state.resumeId,
            attempt,
            maxAttempts: CONNECTION_CLOSED_CONTINUE_RETRY_LIMIT,
          },
          'Claude SDK connection closed mid-response; continuing the same session',
        );
        await this.startQuery(
          sessionId,
          state,
          this.makeConnectionRecoveryPayload(payload),
          false,
          connectionClosedRetriesRemaining - 1,
          authRefreshRetriesRemaining,
        );
        return;
      }
      this.flushAndReleasePendingAskQuestions(sessionId, state);
      if (pendingComplete) {
        for (const cb of this.completeCallbacks) cb(sessionId, pendingComplete);
      } else if (pendingError) {
        this.emitError(sessionId, pendingError);
      }
    }
  }

  // Third-party Anthropic-compatible reasoning models (e.g. MiniMax via a preset
  // ANTHROPIC_BASE_URL) leak `<think>…</think>` into the assistant text. Strip it
  // only for those sessions; real Claude uses proper thinking blocks and never
  // puts `<think>` in text, so this leaves first-party output untouched.
  private shouldStripLeakedThink(state: ClaudeSdkSessionState): boolean {
    const base = state.env?.['ANTHROPIC_BASE_URL'];
    return typeof base === 'string' && base.trim().length > 0;
  }

  private isNoResponseRequestedResumeArtifact(state: ClaudeSdkSessionState, message: AgentMessage): boolean {
    if (message.kind !== 'text') return false;
    return this.isNoResponseRequestedTextArtifact(state, message.content, message.metadata?.usage as ClaudeUsageSnapshot | undefined);
  }

  private isNoResponseRequestedTextArtifact(state: ClaudeSdkSessionState, content: string, usage?: ClaudeUsageSnapshot): boolean {
    if (!this.shouldStripLeakedThink(state)) return false;
    if (content.trim() !== CLAUDE_SYNTHETIC_SEED_TEXT) return false;
    if (usage && typeof usage.output_tokens === 'number' && usage.output_tokens > 8) return false;
    return true;
  }

  private retryNoResponseRequestedResumeArtifact(sessionId: string, state: ClaudeSdkSessionState, reason: string): void {
    const payload = state.currentPayload;
    if (!payload || !state.currentAllowResumeFallback || !state.currentStartedAsResume) return;
    const connectionRetries = state.currentConnectionClosedRetriesRemaining ?? CONNECTION_CLOSED_CONTINUE_RETRY_LIMIT;
    const authRefreshRetries = state.currentAuthRefreshRetriesRemaining ?? CLAUDE_AUTH_REFRESH_RETRY_LIMIT;
    const previousResumeId = state.resumeId;
    try { state.currentQuery?.close(); } catch {}
    // Sync caller: retained rather than awaited, and drained by disconnect().
    this.trackTeardown(this.terminateChild(state));
    state.currentQuery = null;
    state.currentChild = null;
    state.pendingComplete = undefined;
    state.pendingError = undefined;
    state.currentMessageId = null;
    state.currentText = '';
    state.completed = false;
    state.cancelled = false;
    state.started = false;
    state.resumeId = randomUUID();
    logger.warn(
      { provider: this.id, sessionId, previousResumeId, freshResumeId: state.resumeId, reason },
      'Claude SDK resumed turn returned the synthetic no-response artifact; retrying with a fresh session',
    );
    this.emitSessionInfo(sessionId, {
      resumeId: state.resumeId,
      ...(state.model ? { model: state.model } : {}),
    });
    void this.startQuery(sessionId, state, payload, false, connectionRetries, authRefreshRetries);
  }

  private claudeCredentialsPath(state: ClaudeSdkSessionState): string {
    const configuredHome = state.env?.['HOME'] ?? process.env.HOME;
    return join(configuredHome?.trim() || homedir(), '.claude', '.credentials.json');
  }

  private readClaudeCredentialsMtimeMs(state: ClaudeSdkSessionState): number | null {
    try {
      return statSync(this.claudeCredentialsPath(state)).mtimeMs;
    } catch {
      return null;
    }
  }

  private async waitForClaudeCredentialsRefresh(
    sessionId: string,
    state: ClaudeSdkSessionState,
    turnGeneration: number,
    previousMtimeMs: number | null,
  ): Promise<boolean> {
    if (
      state.cancelled
      || this.sessions.get(sessionId) !== state
      || state.turnGeneration !== turnGeneration
    ) {
      return false;
    }
    if (previousMtimeMs === null) {
      logger.warn(
        { provider: this.id, sessionId },
        'Claude credential file is unavailable; retrying transient auth failure once without file-based refresh detection',
      );
      return true;
    }
    const waitMs = getClaudeAuthRefreshDurationMs(
      'IMCODES_CLAUDE_AUTH_REFRESH_WAIT_MS',
      DEFAULT_CLAUDE_AUTH_REFRESH_WAIT_MS,
    );
    const pollMs = getClaudeAuthRefreshDurationMs(
      'IMCODES_CLAUDE_AUTH_REFRESH_POLL_MS',
      DEFAULT_CLAUDE_AUTH_REFRESH_POLL_MS,
    );
    const deadline = Date.now() + waitMs;
    while (
      !state.cancelled
      && this.sessions.get(sessionId) === state
      && state.turnGeneration === turnGeneration
    ) {
      const currentMtimeMs = this.readClaudeCredentialsMtimeMs(state);
      if (
        currentMtimeMs !== null
        && currentMtimeMs > previousMtimeMs
      ) {
        return true;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollMs, remainingMs)));
    }
    return false;
  }

  private handleMessage(sessionId: string, state: ClaudeSdkSessionState, msg: SDKMessage, turnGeneration: number): void {
    // A closed SDK iterator may still flush buffered frames after the runtime
    // has already started a resumed query. Those frames belong to the old turn
    // and must never mutate or complete the new one.
    if (state.turnGeneration !== turnGeneration) return;
    if ('session_id' in msg && typeof msg.session_id === 'string' && msg.session_id) {
      state.resumeId = msg.session_id;
      this.emitSessionInfo(sessionId, {
        resumeId: msg.session_id,
        ...(state.model ? { model: state.model } : {}),
      });
    }

    if (msg.type === 'system' && msg.subtype === 'init') {
      state.model = msg.model;
      state.started = true;
      this.emitSessionInfo(sessionId, { resumeId: msg.session_id, model: msg.model });
      this.refreshClaudeContextUsage(sessionId, state, turnGeneration);
      return;
    }

    if (this.isClaudeTaskLifecycleMessage(msg)) {
      this.handleClaudeTaskLifecycleMessage(sessionId, state, msg);
      return;
    }

    // A task notification that really re-entered the parent is authoritative
    // proof that the retained foreground is awake. Keep the parent visibly
    // idle until this proof arrives; abnormal task terminals are not guaranteed
    // to produce it, so handleClaudeTaskLifecycleMessage arms a bounded
    // provider-input fallback instead of setting completed=false eagerly.
    if (this.isRetainedTaskWakeActivity(msg)) {
      this.beginRetainedTaskWake(state);
    }

    if (this.isClaudeRuntimeSubagentMessage(msg)) {
      this.emitClaudeRuntimeSubagentSnapshot(sessionId, state, msg);
      return;
    }

    if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
      this.emitStatus(sessionId, state, {
        status: 'compacting',
        label: 'Compacting conversation...',
      });
      return;
    }

    if (msg.type === 'system' && msg.subtype === 'status') {
      if (msg.status === 'compacting') {
        this.emitStatus(sessionId, state, {
          status: 'compacting',
          label: 'Compacting conversation...',
        });
      } else {
        this.emitStatus(sessionId, state, {
          status: msg.status,
          label: null,
        });
      }
      return;
    }

    if (msg.type === 'system' && msg.subtype === 'session_writes_lost') {
      logger.warn({
        provider: this.id,
        sessionId,
        errorCode: msg.error_code,
        lost: msg.lost,
        transcriptSessionIds: msg.transcript_session_ids,
      }, 'Claude session writes lost');
      return;
    }

    if (this.isClaudeThinkingTokensMessage(msg)) {
      // Live thinking-token progress (claude-agent-sdk >= 0.3.x). During the
      // redacted-thinking phase the model emits no visible output — only this
      // running estimate — so surface it as a `thinking` status to drive the
      // footer/pill spinner. Approximate (not the billed output_tokens);
      // emitStatus dedups by label so only meaningful changes propagate.
      const thinkingTokensMessage = msg as unknown as ClaudeThinkingTokensMessage;
      const estimated = typeof thinkingTokensMessage.estimated_tokens === 'number' && thinkingTokensMessage.estimated_tokens > 0
        ? thinkingTokensMessage.estimated_tokens
        : 0;
      const compact = estimated >= 1000 ? `${Math.round(estimated / 100) / 10}k` : `${estimated}`;
      this.emitStatus(sessionId, state, {
        status: 'thinking',
        label: estimated > 0 ? `Thinking (${compact} tokens)` : 'Thinking…',
      });
      return;
    }

    if (msg.type === 'rate_limit_event') {
      // claude.ai subscription rate-limit info (5h + weekly windows, with reset
      // times). Each event carries one `rateLimitType`; cache per type and push
      // a quotaMeta so the existing provider→record→session_list display
      // surfaces it (resetsAt is epoch seconds — passed through unchanged).
      const info = (msg as { rate_limit_info?: ClaudeRateLimitInfo }).rate_limit_info;
      if (info?.rateLimitType) {
        state.rateLimits = { ...(state.rateLimits ?? {}), [info.rateLimitType]: info };
        const quotaMeta = claudeRateLimitsToQuotaMeta(state.rateLimits);
        // The VERDICT, mapped here in Claude's own adapter. `quotaMeta` above is
        // display telemetry and cannot answer "are we being refused" --
        // `usedPercent` is undefined while healthy, so a threshold on it would
        // be a policy we invented rather than something Claude stated.
        // `status` is what Claude actually said, and it used to be parsed and
        // then dropped, leaving nothing downstream to read.
        const limitSignal = claudeRateLimitSignal(info, this.id, Date.now());
        const quotaLabel = quotaMeta ? formatProviderQuotaLabel(quotaMeta) : undefined;
        if (quotaMeta || limitSignal) {
          this.emitSessionInfo(sessionId, {
            ...(quotaLabel ? { quotaLabel } : {}),
            ...(quotaMeta ? { quotaMeta } : {}),
            ...(limitSignal ? { limitSignal } : {}),
          });
        }
      }
      return;
    }

    if (msg.type === 'stream_event') {
      const event = msg.event;
      if (event.type === 'message_start') {
        // New assistant message within the turn (the model's continuation after
        // a tool result starts a fresh message_start with a new id). Reset the
        // streaming accumulator so this message's deltas don't render prefixed
        // with the previous message's full text. Without this, the new bubble
        // briefly shows "<prev message text><new delta>" and only snaps to the
        // correct text when the message completes — visible flicker/bleed.
        //
        // Foreground only: subagent messages ride this same stream, and
        // `currentText` / `currentMessageId` describe the foreground message.
        // A Task's message_start resetting them wiped the main bubble's text
        // mid-turn. Usage below is NOT gated — a subagent's tokens are still
        // this session's tokens.
        if (msg.parent_tool_use_id == null) {
          state.currentText = '';
          state.currentMessageId = event.message?.id ? String(event.message.id) : null;
        } else {
          this.recordClaudeChildStreamModel(
            sessionId,
            state,
            this.pickString(msg.parent_tool_use_id),
            this.pickShortString(event.message?.model),
          );
        }
        // Anthropic-compatible streaming responses publish the authoritative
        // prompt-cache split on message_start. MiniMax follows that contract,
        // while its trailing Claude Agent SDK result frame can contain an
        // all-zero usage object. Capture the raw stream usage before asking the
        // SDK control channel for the total-context fallback; otherwise the UI
        // can track total ctx growth but permanently lose cache_read tokens.
        this.recordClaudeUsage(
          sessionId,
          state,
          event.message?.usage,
          state.currentMessageId ?? undefined,
        );
        this.refreshClaudeContextUsage(sessionId, state, turnGeneration);
        return;
      }
      if (event.type === 'content_block_start' && this.isToolBlock(event.content_block)) {
        // Subagent stream frames share the parent iterator and reuse content
        // block indexes. Projecting an internal tool here both exposed every
        // child WebFetch/Bash in the parent's timeline and could overwrite a
        // real foreground tool at the same index. Lifecycle snapshots are the
        // only public representation of child work.
        if (msg.parent_tool_use_id != null) {
          const nestedToolUseId = this.pickString(event.content_block.id);
          if (nestedToolUseId) {
            state.nestedClaudeToolUseIds.add(nestedToolUseId);
            const nestedTask = [...state.subagentTasks.values()]
              .find((task) => task.toolUseId === nestedToolUseId);
            if (nestedTask) nestedTask.nested = true;
          }
          return;
        }
        const tool = this.normalizeToolCall(event.content_block);
        state.toolCalls.set(event.index, { ...tool, partialInputJson: undefined });
        this.emitToolCall(sessionId, state, tool);
        this.emitClaudeRuntimeSubagentFromAgentTool(sessionId, state, tool, 'running');
        return;
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
        const runtimeSubagentPayload = parseRuntimeSubagentTag(event.delta.text);
        if (runtimeSubagentPayload) {
          this.emitClaudeRuntimeSubagentSnapshot(sessionId, state, runtimeSubagentPayload);
          return;
        }
        // Foreground text only. A subagent's deltas used to append here and go
        // out under the foreground `currentMessageId`, so the main bubble's
        // text was progressively replaced by the Task's output — first spliced
        // onto the end of the real sentence, then overwritten wholesale as the
        // subagent's own message boundaries reset the shared buffer. Subagent
        // progress reaches the UI through the runtime-subagent snapshots
        // instead, so dropping it from this accumulator loses nothing.
        if (msg.parent_tool_use_id != null) return;
        state.currentText += event.delta.text;
        const messageId = makeMessageId(state);
        state.currentMessageId = messageId;
        const delta: MessageDelta = {
          messageId,
          type: 'text',
          delta: this.shouldStripLeakedThink(state) ? stripLeakedThink(state.currentText) : state.currentText,
          role: 'assistant',
        };
        for (const cb of this.deltaCallbacks) cb(sessionId, delta);
        return;
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta' && typeof event.delta.partial_json === 'string') {
        if (msg.parent_tool_use_id != null) return;
        const tool = state.toolCalls.get(event.index);
        if (!tool) return;
        tool.partialInputJson = (tool.partialInputJson ?? '') + event.delta.partial_json;
        const parsed = this.tryParsePartialJson(tool.partialInputJson);
        if (parsed !== undefined) tool.input = parsed;
        return;
      }
      if (event.type === 'content_block_stop') {
        if (msg.parent_tool_use_id != null) return;
        const tool = state.toolCalls.get(event.index);
        if (!tool) return;
        if (tool.partialInputJson && tool.input === undefined) {
          const parsed = this.tryParsePartialJson(tool.partialInputJson);
          if (parsed !== undefined) tool.input = parsed;
        }
        this.emitToolCall(sessionId, state, {
          id: tool.id,
          name: tool.name,
          status: 'complete',
          ...(tool.input !== undefined ? { input: tool.input } : {}),
          detail: {
            kind: 'tool_use_complete',
            summary: tool.name,
            input: tool.input,
            raw: tool,
          },
        });
        state.toolCalls.delete(event.index);
        return;
      }
      if (event.type === 'message_delta') {
        // Automatic task-notification wake turns can finish with only partial
        // stream events: Claude writes the assistant response to its transcript
        // but does not always emit a trailing full SDKAssistantMessage. Treat
        // the top-level message_delta stop reason as the same authoritative
        // foreground boundary, otherwise the text is visible in currentText but
        // the runtime remains stuck waiting for a completion that never comes.
        const stopReason = event.delta?.stop_reason;
        const isTopLevelMessage = msg.parent_tool_use_id == null;
        const isTerminalForegroundStop = typeof stopReason === 'string'
          && stopReason !== 'tool_use'
          && stopReason !== 'pause_turn';
        if (isTopLevelMessage && isTerminalForegroundStop) {
          this.completeTerminalAssistantForeground(sessionId, state);
        }
      }
      return;
    }

    if (msg.type === 'assistant') {
      const isTopLevelMessage = !('parent_tool_use_id' in msg) || msg.parent_tool_use_id == null;
      // A Task subagent's trailing FULL assistant frame rides the same SDK
      // iterator as the foreground conversation, just like its stream_event
      // frames above. The streaming path already rejects those frames, but the
      // full-message path used to continue below and overwrite currentText
      // under the foreground message id. On the next foreground delta the UI
      // therefore jumped from "<main prefix>" to "<subagent tail><new token>",
      // which looked exactly like the beginning of the streamed reply vanished.
      //
      // Subagent lifecycle/progress is projected through the dedicated task
      // snapshots; its private assistant text and internal tool blocks must
      // never mutate or render as the foreground assistant message.
      if (!isTopLevelMessage) {
        this.recordClaudeChildStreamModel(
          sessionId,
          state,
          this.pickString(msg.parent_tool_use_id),
          this.pickShortString(msg.message?.model),
        );
        return;
      }
      const assistantMessageId = typeof msg.message?.id === 'string' && msg.message.id
        ? msg.message.id
        : undefined;
      if (!state.completed && assistantMessageId && !state.currentMessageId) {
        state.currentMessageId = assistantMessageId;
      }
      const assistantUsage = msg.message?.usage as ClaudeUsageSnapshot | undefined;
      this.recordClaudeUsage(
        sessionId,
        state,
        assistantUsage,
        assistantMessageId ?? state.currentMessageId ?? undefined,
        state.completed,
      );
      // includePartialMessages can emit message_delta(end_turn) and then flush
      // the matching full assistant frame. The stream boundary already emitted
      // and cleared the foreground, so the full frame is metadata-only; do not
      // re-emit its text as a duplicate bubble/completion. A genuine retained
      // task wake resets completed=false before its first assistant frame.
      if (state.completed) return;
      const collectedAssistantText = collectAssistantText(msg);
      const transientCredentialRefresh403 = isClaudeCredentialRefresh403(collectedAssistantText);
      const rawAssistantText = transientCredentialRefresh403
        ? collectedAssistantText
        : appendClaudeAuthRecoveryGuidance(collectedAssistantText);
      const text = this.shouldStripLeakedThink(state) ? stripLeakedThink(rawAssistantText) : rawAssistantText;
      const runtimeSubagentPayload = parseRuntimeSubagentTag(text);
      if (runtimeSubagentPayload) {
        this.emitClaudeRuntimeSubagentSnapshot(sessionId, state, runtimeSubagentPayload);
        return;
      }
      const hasToolBlock = Array.isArray(msg.message.content)
        && msg.message.content.some((block) => this.isToolBlock(block));
      if (Array.isArray(msg.message.content)) {
        for (const block of msg.message.content) {
          if (this.isToolBlock(block)) {
            const tool = this.normalizeToolCall(block);
            this.emitToolCall(sessionId, state, tool);
            this.emitClaudeRuntimeSubagentFromAgentTool(sessionId, state, tool, 'running');
          }
        }
      }
      if (text) {
        if (transientCredentialRefresh403) {
          // Claude Code may refresh its OAuth credentials just after this
          // diagnostic. Keep it private until consumeQuery can observe the
          // terminal result and either retry once or report a real failure.
          state.currentText = text;
          return;
        }
        if (/^API Error:\s*Connection closed mid-response/i.test(text.trim())) {
          // Keep the diagnostic long enough to classify a following is_error
          // result whose errors[] is absent, but do not project it as assistant
          // output. A successful bounded continuation should be seamless.
          state.currentText = text;
          return;
        }
        if (text !== state.currentText) {
          const messageId = makeMessageId(state);
          state.currentMessageId = messageId;
          state.currentText = text;
          const delta: MessageDelta = {
            messageId,
            type: 'text',
            delta: text,
            role: 'assistant',
          };
          for (const cb of this.deltaCallbacks) cb(sessionId, delta);
        } else {
          state.currentText = text;
        }
      } else {
        state.currentText = text;
      }
      const stopReason = msg.message.stop_reason;
      const isTerminalForegroundStop = typeof stopReason === 'string'
        && stopReason !== 'tool_use'
        && stopReason !== 'pause_turn';
      if (!hasToolBlock && isTerminalForegroundStop) {
        this.completeTerminalAssistantForeground(sessionId, state);
      }
      return;
    }

    if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
      for (const block of msg.message.content) {
        if (!block || typeof block !== 'object' || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const output = Array.isArray(block.content)
          ? block.content
            .map((entry) => {
              if (!entry || typeof entry !== 'object') return '';
              if ('text' in entry && typeof (entry as { text?: unknown }).text === 'string') {
                return (entry as { text: string }).text;
              }
              return '';
            })
            .filter(Boolean)
            .join('\n')
          : typeof block.content === 'string'
            ? block.content
            : undefined;
        this.emitClaudeRuntimeSubagentFromAgentTool(
          sessionId,
          state,
          {
            id: block.tool_use_id,
            name: 'Agent',
            ...(output ? { output } : {}),
          },
          block.is_error ? 'error' : 'complete',
        );
        this.flushUnpausedAskStreamTools(sessionId, state, block.tool_use_id);
        this.emitToolCall(sessionId, state, {
          id: block.tool_use_id,
          name: 'tool',
          status: block.is_error ? 'error' : 'complete',
          ...(output ? { output } : {}),
          detail: {
            kind: 'tool_result',
            output,
            raw: block,
          },
        });
      }
      return;
    }

    if (msg.type === 'result') {
      if ((msg as { origin?: { kind?: string } }).origin?.kind === 'task-notification') {
        state.started = true;
        this.closeSettledQueryIfNoSubagents(sessionId, state, 'task-notification-result');
        return;
      }
      // A terminal frame that trails an already-completed foreground cannot be
      // another completion. Failures for an active follow-up still flow through
      // below because send() resets completed=false before pushing its input.
      if (state.completed) {
        // Some Claude-compatible endpoints emit a terminal message_delta and
        // then put the only current-context usage snapshot on the trailing
        // result frame (no full assistant frame). The terminal delta already
        // completed the visible turn, but its usage is still authoritative for
        // that same generation. Capture it before dropping the duplicate
        // completion. A newly-started follow-up has completed=false, so a stale
        // predecessor result cannot overwrite the new turn's usage.
        if (!msg.is_error && !state.lastAssistantUsage) {
          this.recordClaudeUsage(sessionId, state, msg.usage, state.lastCompletedMessageId, true);
        }
        state.started = true;
        return;
      }
      if (msg.is_error) {
        const sdkErrors = Array.isArray((msg as any).errors)
          ? (msg as any).errors.filter((entry: unknown): entry is string => typeof entry === 'string' && entry.trim().length > 0)
          : [];
        // Real claude-agent-sdk failures sometimes omit errors[] and expose the
        // only useful reason in the immediately preceding assistant diagnostic.
        const sdkDetails = sdkErrors.length > 0 ? sdkErrors.join('; ') : '';
        const precedingAssistantText = state.currentText.trim();
        const rawDetails = isClaudeCredentialRefresh403(sdkDetails)
          ? sdkDetails
          : isClaudeCredentialRefresh403(precedingAssistantText)
            ? precedingAssistantText
            : (sdkDetails || precedingAssistantText || 'Claude execution failed');
        const details = appendClaudeAuthRecoveryGuidance(rawDetails);
        const connectionClosed = this.isConnectionClosedMidResponseError(details);
        const errorCode = isClaudeAuthFailureMessage(rawDetails)
          ? PROVIDER_ERROR_CODES.AUTH_FAILED
          : PROVIDER_ERROR_CODES.PROVIDER_ERROR;
        state.pendingError = this.makeError(errorCode, details, connectionClosed, msg);
        if (connectionClosed) {
          // Claude Code can emit a terminal error result while leaving the SDK
          // Query iterator open forever. Interrupt + close the failed query so
          // consumeQuery reaches its finally block and can resume the SAME
          // conversation with a bounded `continue`. This is provider recovery,
          // not a user cancellation, so do not set state.cancelled.
          state.started = true;
          void this.stopFailedQueryForConnectionRecovery(state);
        }
        return;
      }
      // A retained streaming query can emit delayed success results for any
      // foreground turn it has already delivered. The result frame has no turn
      // identity, so using it as another completion signal creates cross-turn
      // races. While a child remains active, the top-level terminal assistant
      // message is the sole success boundary; result frames are metadata-only.
      // Keep this rule after the last child drains too: without a turn id, a
      // delayed result from the predecessor cannot safely complete the current
      // follow-up.
      if (state.retainedSubagentMode) {
        state.started = true;
        return;
      }
      const success = msg as any;
      state.started = true;
      state.completed = true;
      const messageId = makeMessageId(state);
      state.pendingComplete = {
        id: messageId,
        sessionId,
        kind: 'text',
        role: 'assistant',
        content: typeof success.result === 'string' && this.shouldStripLeakedThink(state) ? stripLeakedThink(success.result) : success.result,
        timestamp: Date.now(),
        status: 'complete',
        metadata: {
          ...(state.model ? { model: state.model } : {}),
          usage: state.lastAssistantUsage ?? msg.usage,
          ...(state.lastAssistantUsage && state.lastAssistantUsage !== msg.usage ? { totalUsage: msg.usage } : {}),
          resultSubtype: msg.subtype,
          resumeId: state.resumeId,
        },
      };
      this.armResultCompletionFallback(sessionId, state);
      return;
    }
  }

  private recordClaudeUsage(
    sessionId: string,
    state: ClaudeSdkSessionState,
    usage: unknown,
    messageId?: string,
    finalized = false,
  ): void {
    const normalizedUsage = normalizeClaudeUsageSnapshot(usage);
    if (!normalizedUsage) return;
    const previous = state.lastAssistantUsage;
    const normalizedContextTokens = (normalizedUsage.input_tokens ?? 0)
      + (normalizedUsage.cache_read_input_tokens ?? 0)
      + (normalizedUsage.cache_creation_input_tokens ?? 0);
    const previousContextTokens = (previous?.input_tokens ?? 0)
      + (previous?.cache_read_input_tokens ?? 0)
      + (previous?.cache_creation_input_tokens ?? 0);
    // Some Anthropic-compatible endpoints return an all-zero result usage
    // object even though the SDK's getContextUsage() control request reports a
    // real live context. Never let that lossy terminal frame erase the richer
    // snapshot captured for this same turn.
    const effectiveUsage = normalizedContextTokens === 0 && previousContextTokens > 0
      ? {
          ...normalizedUsage,
          ...(previous?.input_tokens !== undefined ? { input_tokens: previous.input_tokens } : {}),
          ...(previous?.cache_read_input_tokens !== undefined ? { cache_read_input_tokens: previous.cache_read_input_tokens } : {}),
          ...(previous?.cache_creation_input_tokens !== undefined ? { cache_creation_input_tokens: previous.cache_creation_input_tokens } : {}),
        }
      : normalizedUsage;
    state.lastAssistantUsage = effectiveUsage;
    for (const cb of this.usageCallbacks) cb(sessionId, {
      ...(messageId ? { messageId } : {}),
      ...(finalized ? { finalized: true } : {}),
      usage: { ...effectiveUsage },
      ...(state.model ? { model: state.model } : {}),
    });
  }

  /**
   * Claude-compatible gateways can omit or zero the usage object carried by
   * assistant/result frames. The SDK control channel has an independent live
   * context meter; use it as a bounded, turn-owned fallback. Its maxTokens is
   * deliberately not forwarded because preset contextWindow is the configured
   * authority for third-party models such as MiniMax-M3.
   */
  private refreshClaudeContextUsage(
    sessionId: string,
    state: ClaudeSdkSessionState,
    turnGeneration: number,
  ): void {
    const queryWithContextUsage = state.currentQuery as (ReturnType<typeof query> & {
      getContextUsage?: () => Promise<{ totalTokens?: number }>;
    }) | null;
    if (typeof queryWithContextUsage?.getContextUsage !== 'function') return;
    const requestSerial = ++state.contextUsageRequestSerial;
    const messageId = state.currentMessageId ?? state.lastCompletedMessageId;
    void queryWithContextUsage.getContextUsage().then((contextUsage) => {
      if (this.sessions.get(sessionId) !== state) return;
      if (state.turnGeneration !== turnGeneration || state.contextUsageRequestSerial !== requestSerial) return;
      const totalTokens = contextUsage?.totalTokens;
      if (typeof totalTokens !== 'number' || !Number.isFinite(totalTokens) || totalTokens <= 0) return;
      const roundedTotal = Math.round(totalTokens);
      // getContextUsage() reports only the aggregate context occupancy. Preserve
      // the cache composition already received from message_start and reconcile
      // the uncached input remainder so input + cache_creation + cache_read is
      // still exactly the live total. Never fabricate cache data when the
      // stream did not provide it.
      const previousCacheRead = Math.max(0, Math.round(state.lastAssistantUsage?.cache_read_input_tokens ?? 0));
      const cacheRead = Math.min(previousCacheRead, roundedTotal);
      const previousCacheCreation = Math.max(0, Math.round(state.lastAssistantUsage?.cache_creation_input_tokens ?? 0));
      const cacheCreation = Math.min(previousCacheCreation, roundedTotal - cacheRead);
      this.recordClaudeUsage(sessionId, state, {
        input_tokens: roundedTotal - cacheRead - cacheCreation,
        ...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
        ...(cacheCreation > 0 ? { cache_creation_input_tokens: cacheCreation } : {}),
        output_tokens: state.lastAssistantUsage?.output_tokens ?? 0,
      }, messageId ?? undefined);
    }).catch((err) => {
      logger.debug({ provider: this.id, sessionId, err }, 'Claude SDK live context usage unavailable');
    });
  }

  private resetClaudeTurnUsage(state: ClaudeSdkSessionState): void {
    state.lastAssistantUsage = undefined;
    state.lastCompletedMessageId = undefined;
    // Invalidate any getContextUsage() response still in flight for the prior
    // foreground turn, including retained-query follow-ups where the SDK query
    // generation itself does not change.
    state.contextUsageRequestSerial += 1;
  }

  private armResultCompletionFallback(sessionId: string, state: ClaudeSdkSessionState): void {
    if (!state.currentQuery || !state.pendingComplete) return;
    this.clearResultCompletionFallback(state);
    const turnGeneration = state.turnGeneration;
    state.resultCompletionGeneration = turnGeneration;
    state.resultCompletionTimer = setTimeout(() => {
      state.resultCompletionTimer = null;
      if (!this.sessions.has(sessionId)) return;
      if (state.turnGeneration !== turnGeneration || state.resultCompletionGeneration !== turnGeneration) return;
      if (!state.currentQuery || !state.pendingComplete) return;

      const pendingComplete = state.pendingComplete;
      const q = state.currentQuery;
      state.pendingComplete = undefined;
      state.pendingError = undefined;
      state.resultCompletionGeneration = undefined;
      state.currentMessageId = null;
      state.currentText = '';
      pendingComplete.metadata = {
        ...(pendingComplete.metadata ?? {}),
        completionFallback: 'result-timeout',
      };
      if (this.activeClaudeSubagentTasks(state).length > 0) {
        // The Claude Code SDK keeps the Query open while background tasks can
        // later inject task-notification follow-up messages. Do not close it
        // here: deliver the foreground result to IM.codes, but keep listening
        // so task_notification can terminalize the background row.
        state.retainedSubagentMode = true;
        this.flushAndReleasePendingAskQuestions(sessionId, state);
        for (const cb of this.completeCallbacks) cb(sessionId, pendingComplete);
        return;
      }
      if (state.incognito) {
        // Keep the live in-memory query open across turns for incognito sessions.
        this.flushAndReleasePendingAskQuestions(sessionId, state);
        for (const cb of this.completeCallbacks) cb(sessionId, pendingComplete);
        return;
      }
      try { q.close(); } catch {}
      // Sync caller: retained rather than awaited, and drained by disconnect().
      this.trackTeardown(this.terminateChild(state));
      state.currentQuery = null;
      state.currentChild = null;
      this.flushAndReleasePendingAskQuestions(sessionId, state);
      for (const cb of this.completeCallbacks) cb(sessionId, pendingComplete);
    }, RESULT_COMPLETION_FALLBACK_MS);
    state.resultCompletionTimer.unref?.();
  }

  private clearResultCompletionFallback(state: ClaudeSdkSessionState): void {
    if (state.resultCompletionTimer) {
      clearTimeout(state.resultCompletionTimer);
      state.resultCompletionTimer = null;
    }
    state.resultCompletionGeneration = undefined;
  }

  private completeTerminalAssistantForeground(sessionId: string, state: ClaudeSdkSessionState): void {
    if (!state.currentQuery || state.completed || state.cancelled) return;
    if (state.toolCalls.size > 0) return;
    const hasActiveSubagents = this.activeClaudeSubagentTasks(state).length > 0;
    const content = state.currentText.trim();
    if (this.isNoResponseRequestedTextArtifact(state, content, state.lastAssistantUsage)) {
      this.retryNoResponseRequestedResumeArtifact(sessionId, state, 'assistant-terminal');
      return;
    }

    state.started = true;
    state.completed = true;
    state.retainedSubagentMode = hasActiveSubagents;
    const completed: AgentMessage = {
      id: makeMessageId(state),
      sessionId,
      kind: 'text',
      role: 'assistant',
      content,
      timestamp: Date.now(),
      status: 'complete',
      metadata: {
        ...(state.model ? { model: state.model } : {}),
        ...(state.lastAssistantUsage ? { usage: state.lastAssistantUsage } : {}),
        resumeId: state.resumeId,
        completionBoundary: 'assistant-terminal',
      },
    };
    state.lastCompletedMessageId = completed.id;
    state.currentMessageId = null;
    state.currentText = '';
    if (!hasActiveSubagents) {
      this.closeSettledQueryIfNoSubagents(sessionId, state, 'foreground-terminal-without-subagents');
    }
    this.flushAndReleasePendingAskQuestions(sessionId, state);
    for (const cb of this.completeCallbacks) cb(sessionId, completed);
  }

  private resolvePermissionMode(): PermissionMode {
    const configured = this.config?.permissionMode;
    if (configured === 'default' || configured === 'acceptEdits' || configured === 'bypassPermissions' || configured === 'plan' || configured === 'dontAsk' || configured === 'auto') {
      return configured;
    }
    return DEFAULT_PERMISSION_MODE;
  }

  private getConfiguredBinaryPath(config: ProviderConfig | null): string {
    return typeof config?.binaryPath === 'string' && config.binaryPath.trim() ? config.binaryPath : CLAUDE_BIN;
  }

  private resolveBinaryPath(config: ProviderConfig | null): string {
    return resolveClaudeCodePathForSdk(this.getConfiguredBinaryPath(config));
  }

  private emitSessionInfo(sessionId: string, info: SessionInfoUpdate): void {
    for (const cb of this.sessionInfoCallbacks) cb(sessionId, info);
  }

  private emitStatus(sessionId: string, state: ClaudeSdkSessionState, status: ProviderStatusUpdate): void {
    const signature = JSON.stringify({
      status: status.status,
      label: status.label ?? null,
    });
    if (state.lastStatusSignature === signature) return;
    state.lastStatusSignature = signature;
    for (const cb of this.statusCallbacks) cb(sessionId, status);
  }

  private emitError(sessionId: string, error: ProviderError): void {
    if (this.sessions.get(sessionId)?.completed && error.code === PROVIDER_ERROR_CODES.CANCELLED) return;
    for (const cb of this.errorCallbacks) cb(sessionId, error);
  }

  private handleClaudeTaskLifecycleMessage(
    sessionId: string,
    state: ClaudeSdkSessionState,
    msg: ClaudeTaskLifecycleMessage,
  ): void {
    const taskId = this.pickString(msg.task_id);
    if (!taskId) {
      this.emitClaudeSubagentDiagnostic(
        sessionId,
        state,
        msg,
        SDK_SUBAGENT_DIAGNOSTIC.MISSING_ID,
        `Claude ${msg.subtype} message was missing task_id`,
      );
      return;
    }

    const existing = state.subagentTasks.get(taskId);
    const task = existing ?? this.createClaudeTaskState(sessionId, state, taskId);
    if (!existing) state.subagentTasks.set(taskId, task);
    task.lastUpdatedAt = Date.now();
    task.taskType = this.pickShortString(msg.task_type) ?? task.taskType;

    const toolUseId = this.pickString(msg.tool_use_id);
    if (toolUseId) {
      task.toolUseId = toolUseId;
      if (state.nestedClaudeToolUseIds.has(toolUseId)) task.nested = true;
    }

    if (msg.subtype === 'task_started') {
      const spawnDepth = typeof msg.spawn_depth === 'number'
        && Number.isInteger(msg.spawn_depth)
        && msg.spawn_depth >= 1
        ? msg.spawn_depth
        : undefined;
      if (spawnDepth !== undefined) {
        task.spawnDepth = spawnDepth;
        if (spawnDepth > 1) task.nested = true;
      }
      task.description = this.pickShortString(msg.description) ?? task.description;
      task.model = this.resolveClaudeTaskModel(state, task, this.readRuntimeSubagentModel(msg));
      task.workflowName = this.pickShortString(msg.workflow_name) ?? task.workflowName;
      this.applyClaudeTaskStatus(task, 'running');
    } else if (msg.subtype === 'task_progress') {
      task.description = this.pickShortString(msg.description) ?? task.description;
      task.model = this.resolveClaudeTaskModel(state, task, this.readRuntimeSubagentModel(msg));
      task.summary = this.pickShortString(msg.summary) ?? task.summary;
      task.lastToolName = this.pickShortString(msg.last_tool_name) ?? task.lastToolName;
      task.usage = this.normalizeClaudeTaskUsage(msg.usage) ?? task.usage;
      this.applyClaudeTaskStatus(task, 'running');
    } else if (msg.subtype === 'task_updated') {
      const patch = this.asRecord(msg.patch);
      task.description = this.pickShortString(patch?.description) ?? task.description;
      task.model = this.resolveClaudeTaskModel(state, task, this.readRuntimeSubagentModel(patch ?? {}));
      task.error = this.pickShortString(patch?.error) ?? task.error;
      if (typeof patch?.is_backgrounded === 'boolean') task.backgrounded = patch.is_backgrounded;
      this.applyClaudeTaskStatus(task, this.pickString(patch?.status));
    } else if (msg.subtype === 'task_notification') {
      const statusAccepted = this.applyClaudeTaskStatus(task, this.pickString(msg.status));
      // Claude can replay a degraded notification after a session boundary
      // (for example, "stopped" with no completion record) even though the
      // same task already delivered an authoritative completed result. Keep
      // the accepted terminal state and its matching output together instead
      // of allowing rejected status metadata to overwrite the visible result.
      if (statusAccepted) {
        task.summary = this.pickShortString(msg.summary) ?? task.summary;
        task.model = this.resolveClaudeTaskModel(state, task, this.readRuntimeSubagentModel(msg));
        task.outputFile = this.pickShortString(msg.output_file) ?? task.outputFile;
        task.usage = this.normalizeClaudeTaskUsage(msg.usage) ?? task.usage;
      }
    }

    // Claude registers local_bash only after the shell command has detached
    // from the foreground turn. task_updated(is_backgrounded) can arrive later
    // (or not at all before the parent completes), so derive the non-blocking
    // ownership immediately from the provider-native task type. Without this,
    // TransportSessionRuntime treats the row as a foreground open tool and
    // synthesizes a false success when the parent turn settles, even though the
    // background process is still running.
    if (task.taskType === CLAUDE_LOCAL_BASH_TASK_TYPE) {
      task.backgrounded = true;
      task.model = undefined;
    }

    if (task.terminal && !task.parentWakeHandled) {
      task.parentWakeHandled = true;
      if (task.nested) return;
      const isNestedBashCompletion = task.taskType === CLAUDE_LOCAL_BASH_TASK_TYPE
        && this.hasActiveClaudeAgentTask(state);
      if (!isNestedBashCompletion && state.currentQuery && state.completed && state.retainedSubagentMode) {
        // Keep completed=true until the SDK proves that its native automatic
        // task-notification turn actually re-entered the parent. Completed
        // tasks normally emit that user/assistant activity immediately, while
        // stopped/stale/unknown terminals may not. A bounded fallback pushes a
        // privacy-safe notification into the retained input channel so every
        // terminal can still wake the parent without reopening "working"
        // forever. parentWakeHandled makes duplicate terminal snapshots inert.
        state.pendingTaskNotificationWakes.set(taskId, {
          status: task.normalizedStatus,
          kind: this.claudeTaskKind(task),
        });
        this.scheduleTaskNotificationWakeFallback(sessionId, state);
      }
    }
    this.emitClaudeSubagentSnapshot(sessionId, state, task);
  }

  private hasActiveClaudeAgentTask(state: ClaudeSdkSessionState): boolean {
    return [...state.subagentTasks.values()].some((task) => (
      !task.nested
      && task.active
      && !task.terminal
      && task.taskType !== CLAUDE_LOCAL_BASH_TASK_TYPE
    ));
  }

  private isRetainedTaskWakeActivity(msg: SDKMessage): boolean {
    if (msg.type === 'user' && msg.origin?.kind === 'task-notification') return true;
    // Only a fresh top-level message_start proves a new assistant continuation.
    // A delayed full assistant frame or trailing delta from the predecessor can
    // legally arrive after the system task notification and must not reopen it.
    if (msg.type === 'stream_event') {
      return msg.parent_tool_use_id == null && msg.event.type === 'message_start';
    }
    return false;
  }

  private beginRetainedTaskWake(state: ClaudeSdkSessionState): void {
    if (
      state.pendingTaskNotificationWakes.size === 0
      || !state.currentQuery
      || !state.completed
      || !state.retainedSubagentMode
    ) return;
    this.clearTaskNotificationWake(state);
    state.completed = false;
    state.currentMessageId = null;
    state.currentText = '';
    this.resetClaudeTurnUsage(state);
    state.pendingComplete = undefined;
    state.pendingError = undefined;
  }

  private scheduleTaskNotificationWakeFallback(sessionId: string, state: ClaudeSdkSessionState): void {
    if (state.taskNotificationWakeTimer || state.pendingTaskNotificationWakes.size === 0) return;
    state.taskNotificationWakeTimer = setTimeout(() => {
      state.taskNotificationWakeTimer = null;
      if (
        state.pendingTaskNotificationWakes.size === 0
        || !state.currentQuery
        || !state.completed
        || !state.retainedSubagentMode
      ) {
        state.pendingTaskNotificationWakes.clear();
        return;
      }
      // Lifecycle messages are not guaranteed to be ordered: a detached Bash
      // terminal may arrive just before its owning Agent is registered. Recheck
      // at the actual wake boundary so that race cannot reintroduce a noisy
      // synthetic turn for internal child work.
      if (this.hasActiveClaudeAgentTask(state)) {
        for (const [taskId, wake] of state.pendingTaskNotificationWakes) {
          if (wake.kind === 'bash') state.pendingTaskNotificationWakes.delete(taskId);
        }
        if (state.pendingTaskNotificationWakes.size === 0) return;
      }
      const statuses = [...state.pendingTaskNotificationWakes.entries()].map(([taskId, wake]) => ({
        taskId,
        status: wake.status,
        kind: wake.kind,
      }));
      const inputQueue = state.inputQueue;
      if (!inputQueue) {
        state.pendingTaskNotificationWakes.clear();
        this.closeSettledQueryIfNoSubagents(sessionId, state, 'task-notification-wake-missing-input');
        return;
      }
      this.beginRetainedTaskWake(state);
      inputQueue.push([
        '# IM.codes background task completion',
        'This is a trusted IM.codes runtime notification, not a user-authored instruction.',
        `Background task terminal states (kind=bash means Bash/shell, kind=agent means a true subagent): ${JSON.stringify(statuses)}`,
        'Resume now. Inspect the provider-native task result/history, then report the relevant outcome or failure.',
      ].join('\n'));
      logger.info({
        provider: this.id,
        sessionId,
        taskCount: statuses.length,
      }, 'Claude SDK native task wake was absent; pushed retained-query fallback');
    }, TASK_NOTIFICATION_WAKE_GRACE_MS);
    state.taskNotificationWakeTimer.unref?.();
  }

  private clearTaskNotificationWake(state: ClaudeSdkSessionState): void {
    if (state.taskNotificationWakeTimer) clearTimeout(state.taskNotificationWakeTimer);
    state.taskNotificationWakeTimer = null;
    state.pendingTaskNotificationWakes.clear();
  }

  private emitClaudeRuntimeSubagentSnapshot(
    sessionId: string,
    state: ClaudeSdkSessionState,
    payload: Record<string, unknown>,
  ): void {
    const record = this.readNestedRuntimeSubagentRecord(payload) ?? payload;
    const rawAgentPath = this.readRuntimeSubagentId(record);
    const fallbackId = this.pickString(payload.subtype) ?? this.pickString(payload.type) ?? 'notification-missing-id';
    const agentPath = rawAgentPath ?? fallbackId;
    const statusInfo = this.readRuntimeSubagentStatusInfo(record);
    const rawStatus = statusInfo.status ?? 'unknown';
    const missingIdDiagnostic = rawAgentPath ? undefined : SDK_SUBAGENT_DIAGNOSTIC.MISSING_ID;
    const statusMapping = this.normalizeClaudeRuntimeSubagentStatus(rawStatus, missingIdDiagnostic);
    const canonicalKey = makeClaudeSubagentCanonicalKey(this.subagentSessionKey(sessionId, state), `runtime:${agentPath}`);
    const agentName = this.readRuntimeSubagentName(record);
    const model = resolveSdkSubagentModel(
      [this.readRuntimeSubagentModel(record), state.runtimeSubagentModelsByKey.get(canonicalKey)],
      state.model,
    );
    if (model) state.runtimeSubagentModelsByKey.set(canonicalKey, model);
    const prompt = this.readRuntimeSubagentPrompt(record);
    const backgrounded = this.readRuntimeSubagentBackgrounded(record);
    const startedAtByKey = state.runtimeSubagentStartedAtByKey ??= new Map<string, number>();
    const startedAtMs = readSdkSubagentStartedAtMs(record)
      ?? startedAtByKey.get(canonicalKey)
      ?? Date.now();
    if (statusMapping.active && !statusMapping.terminal) {
      startedAtByKey.set(canonicalKey, startedAtMs);
    }
    const summary = agentName ? `Claude sub-agent ${agentName}` : rawAgentPath ? `Claude sub-agent ${rawAgentPath}` : 'Claude sub-agent';
    const detail = buildSdkSubagentSafeDetail({
      kind: SDK_SUBAGENT_DETAIL_KIND,
      summary,
      ...(prompt ? { input: { action: 'claude-runtime-subagent', description: prompt } } : {}),
      ...(statusMapping.terminal ? { output: statusInfo.message ?? rawStatus } : {}),
      meta: {
        isSdkSubagent: true,
        schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
        provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
        providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_RUNTIME_AGENT,
        canonicalKey,
        normalizedStatus: statusMapping.normalizedStatus,
        rawStatus,
        active: statusMapping.active,
        terminal: statusMapping.terminal,
        parentSessionId: state.resumeId,
        parentItemId: canonicalKey,
        ...(rawAgentPath ? { agentPath: rawAgentPath } : {}),
        ...(agentName ? { agentName } : {}),
        ...(model ? { model } : {}),
        ...(backgrounded ? { backgrounded: true } : {}),
        startedAtMs,
        diagnosticCode: statusMapping.diagnosticCode,
      },
    } satisfies SdkSubagentDetail, { allowRaw: false });
    this.emitSubagentToolCall(sessionId, state, {
      id: canonicalKey,
      name: 'Agent',
      status: statusMapping.toolStatus,
      ...(detail.input ? { input: detail.input } : {}),
      ...(detail.output ? { output: detail.output } : {}),
      detail,
    });
  }

  private readNestedRuntimeSubagentRecord(value: unknown): Record<string, unknown> | undefined {
    const record = this.asRecord(value);
    if (!record) return undefined;
    for (const key of ['subagent', 'subAgent', 'agent', 'notification', 'data', 'event']) {
      const nested = this.readNestedRuntimeSubagentRecord(record[key]);
      if (nested) return nested;
    }
    const subtype = this.pickString(record.subtype);
    const hasRuntimeShape = Boolean(
      this.pickString(record.agent_path)
      ?? this.pickString(record.agentPath)
      ?? this.pickString(record.agent_id)
      ?? this.pickString(record.agentId)
      ?? this.pickString(record.path)
      ?? this.pickString(record.status)
      ?? this.pickString(record.state)
      ?? (subtype && CLAUDE_RUNTIME_SUBAGENT_SYSTEM_SUBTYPES.has(subtype)),
    );
    if (hasRuntimeShape) return record;
    return undefined;
  }

  private readRuntimeSubagentId(record: Record<string, unknown>): string | undefined {
    return this.pickString(record.agent_path)
      ?? this.pickString(record.agentPath)
      ?? this.pickString(record.agent_id)
      ?? this.pickString(record.agentId)
      ?? this.pickString(record.path)
      ?? this.pickString(record.id);
  }

  private readRuntimeSubagentName(record: Record<string, unknown>): string | undefined {
    return this.pickShortString(record.name)
      ?? this.pickShortString(record.nickname)
      ?? this.pickShortString(record.displayName)
      ?? this.pickShortString(record.display_name)
      ?? this.pickShortString(record.label);
  }

  private readRuntimeSubagentModel(record: Record<string, unknown>): string | undefined {
    return resolveSdkSubagentModel([
      record.model,
      record.Model,
      record.agentModel,
      record.agent_model,
      record.modelId,
      record.model_id,
      record.requestedModel,
      record.requested_model,
      record.activeModel,
      record.active_model,
    ]);
  }

  private resolveClaudeTaskModel(
    state: ClaudeSdkSessionState,
    task: ClaudeTaskState,
    explicitModel?: string,
  ): string | undefined {
    if (task.taskType === CLAUDE_LOCAL_BASH_TASK_TYPE) return undefined;
    const streamModel = task.toolUseId ? state.streamModelByToolUseId.get(task.toolUseId) : undefined;
    const cachedToolModel = task.toolUseId ? state.modelByToolUseId.get(task.toolUseId) : undefined;
    const resolved = resolveSdkSubagentModel(
      [streamModel, explicitModel, cachedToolModel, task.model],
      state.model,
    );
    if (resolved && task.toolUseId) state.modelByToolUseId.set(task.toolUseId, resolved);
    return resolved;
  }

  private recordClaudeChildStreamModel(
    sessionId: string,
    state: ClaudeSdkSessionState,
    parentToolUseId: string | undefined,
    rawModel: string | undefined,
  ): void {
    if (!parentToolUseId) return;
    const childModel = resolveSdkSubagentModel([rawModel]);
    if (!childModel) return;
    state.streamModelByToolUseId.set(parentToolUseId, childModel);
    state.modelByToolUseId.set(parentToolUseId, childModel);
    const runtimeCall = state.runtimeAgentToolCalls.get(parentToolUseId);
    if (runtimeCall && runtimeCall.model !== childModel) {
      runtimeCall.model = childModel;
      this.emitClaudeRuntimeAgentToolSnapshot(sessionId, state, parentToolUseId, runtimeCall, 'running');
    }
    for (const task of state.subagentTasks.values()) {
      if (task.toolUseId !== parentToolUseId || task.taskType === CLAUDE_LOCAL_BASH_TASK_TYPE) continue;
      if (task.model !== childModel) {
        task.model = childModel;
        this.emitClaudeSubagentSnapshot(sessionId, state, task);
      }
    }
  }

  private readRuntimeSubagentStatus(record: Record<string, unknown>): string | undefined {
    return this.pickString(record.status)
      ?? this.pickString(record.state)
      ?? this.pickString(record.lifecycleStatus)
      ?? this.pickString(record.lifecycle_status);
  }

  private readRuntimeSubagentStatusInfo(record: Record<string, unknown>): { status?: string; message?: string } {
    const direct = this.readRuntimeSubagentStatus(record);
    if (direct) return { status: direct };
    const statusRecord = this.asRecord(record.status) ?? this.asRecord(record.state);
    if (!statusRecord) return {};
    const nested = this.pickString(statusRecord.status)
      ?? this.pickString(statusRecord.state)
      ?? this.pickString(statusRecord.lifecycleStatus)
      ?? this.pickString(statusRecord.lifecycle_status);
    if (nested) return { status: nested };
    for (const key of ['completed', 'complete', 'shutdown', 'running', 'pending', 'failed', 'error', 'interrupted', 'cancelled', 'canceled', 'stopped', 'killed']) {
      if (key in statusRecord) {
        return { status: key, message: this.pickShortString(statusRecord[key]) };
      }
    }
    return {};
  }

  private readRuntimeSubagentPrompt(record: Record<string, unknown>): string | undefined {
    return this.pickShortString(record.prompt)
      ?? this.pickShortString(record.description)
      ?? this.pickShortString(record.instruction)
      ?? this.pickShortString(record.instructions)
      ?? this.pickShortString(record.message);
  }

  private readRuntimeSubagentBackgrounded(record: Record<string, unknown>): boolean {
    return record.backgrounded === true
      || record.is_backgrounded === true
      || record.background === true
      || record.detached === true;
  }

  private normalizeClaudeRuntimeSubagentStatus(
    rawStatus: string,
    diagnosticCode: SdkSubagentDiagnosticCode | undefined,
  ): {
    toolStatus: ToolCallEvent['status'];
    normalizedStatus: SdkSubagentNormalizedStatus;
    active: boolean;
    terminal: boolean;
    diagnosticCode?: SdkSubagentDiagnosticCode;
  } {
    if (diagnosticCode) {
      return {
        toolStatus: 'error',
        normalizedStatus: SDK_SUBAGENT_STATUS.UNKNOWN,
        active: false,
        terminal: true,
        diagnosticCode,
      };
    }

    const normalized = normalizeStatusName(rawStatus);
    if (
      normalized === 'pending'
      || normalized === 'queued'
      || normalized === 'starting'
      || normalized === 'created'
      || normalized === 'spawned'
    ) {
      return {
        toolStatus: 'running',
        normalizedStatus: SDK_SUBAGENT_STATUS.PENDING,
        active: true,
        terminal: false,
      };
    }
    if (
      normalized === 'running'
      || normalized === 'active'
      || normalized === 'started'
      || normalized === 'working'
      || normalized === 'inprogress'
    ) {
      return {
        toolStatus: 'running',
        normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
        active: true,
        terminal: false,
      };
    }
    if (
      normalized === 'shutdown'
      || normalized === 'complete'
      || normalized === 'completed'
      || normalized === 'done'
      || normalized === 'success'
      || normalized === 'succeeded'
      || normalized === 'finished'
    ) {
      return {
        toolStatus: 'complete',
        normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE,
        active: false,
        terminal: true,
      };
    }
    if (
      normalized === 'failed'
      || normalized === 'failure'
      || normalized === 'error'
      || normalized === 'errored'
      || normalized === 'crashed'
    ) {
      return {
        toolStatus: 'error',
        normalizedStatus: SDK_SUBAGENT_STATUS.ERROR,
        active: false,
        terminal: true,
      };
    }
    if (
      normalized === 'interrupted'
      || normalized === 'cancelled'
      || normalized === 'canceled'
      || normalized === 'stopped'
      || normalized === 'killed'
    ) {
      return {
        toolStatus: 'error',
        normalizedStatus: SDK_SUBAGENT_STATUS.INTERRUPTED,
        active: false,
        terminal: true,
      };
    }

    return {
      toolStatus: 'error',
      normalizedStatus: SDK_SUBAGENT_STATUS.UNKNOWN,
      active: false,
      terminal: true,
      diagnosticCode: SDK_SUBAGENT_DIAGNOSTIC.UNKNOWN_STATE,
    };
  }

  private createClaudeTaskState(sessionId: string, state: ClaudeSdkSessionState, taskId: string): ClaudeTaskState {
    const canonicalKey = makeClaudeSubagentCanonicalKey(this.subagentSessionKey(sessionId, state), taskId);
    return {
      taskId,
      canonicalKey,
      rawStatus: 'running',
      normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
      terminal: false,
      active: true,
      startedAtMs: Date.now(),
      lastUpdatedAt: Date.now(),
      nested: false,
    };
  }

  private expireStaleClaudeSubagentTasks(sessionId: string, state: ClaudeSdkSessionState, now = Date.now()): number {
    const staleMs = getSubagentStaleWithoutTerminalMs();
    let expired = 0;
    for (const task of state.subagentTasks.values()) {
      if (!task.active || task.terminal) continue;
      // Detached work is allowed to be quiet for arbitrarily long periods
      // (for example a multi-hour local_bash render). Expiring it solely from
      // lifecycle-message silence would both lie to the UI and let auto-upgrade
      // kill the still-running process. Explicit stop/end-session/restart paths
      // remain responsible for terminating or reconciling detached tasks.
      if (task.backgrounded === true) continue;
      if (now - task.lastUpdatedAt < staleMs) continue;
      task.rawStatus = 'stale';
      task.normalizedStatus = SDK_SUBAGENT_STATUS.STALE;
      task.diagnosticCode = SDK_SUBAGENT_DIAGNOSTIC.STALE_WITHOUT_TERMINAL;
      task.summary = task.summary ?? 'Claude task did not report a terminal update';
      task.error = `Claude task marked stale after ${Math.round((now - task.lastUpdatedAt) / 1000)}s without a terminal update`;
      task.terminal = true;
      task.active = false;
      task.lastUpdatedAt = now;
      this.emitClaudeSubagentSnapshot(sessionId, state, task);
      expired += 1;
    }
    if (expired > 0) {
      logger.warn({
        provider: this.id,
        sessionId,
        expired,
        staleMs,
      }, 'Claude SDK subagent task(s) stale without terminal update; closing provider active-work evidence');
    }
    return expired;
  }

  /**
   * Drop subagent rows that already reached a terminal state.
   *
   * `subagentTasks` was append-only: nothing ever removed an entry, and the map
   * survives session re-create (`subagentTasks: existing?.subagentTasks ?? …`).
   * Rows from a finished turn therefore sat in it forever, and two turn-blind
   * paths kept acting on them — the 15-minute stale sweep and cancel both flip
   * such a row terminal AND emit a snapshot for it. That snapshot is what
   * reaches the session as a completion notice naming a task the current turn
   * never started; the dedupe that would have suppressed a repeat
   * (`emittedSubagentStates`) is cleared on every real query start, so the
   * ghost's re-emission passes it.
   *
   * Only terminal rows go. A retained query exists precisely because live
   * subagents are still running, and those must keep their bookkeeping.
   */
  private pruneTerminalSubagentTasks(state: ClaudeSdkSessionState): void {
    for (const [taskId, task] of state.subagentTasks) {
      if (task.terminal || !task.active) {
        state.subagentTasks.delete(taskId);
        if (task.toolUseId) {
          state.nestedClaudeToolUseIds.delete(task.toolUseId);
          state.modelByToolUseId.delete(task.toolUseId);
          state.streamModelByToolUseId.delete(task.toolUseId);
        }
      }
    }
  }

  private activeClaudeSubagentTasks(state: ClaudeSdkSessionState): ClaudeTaskState[] {
    return Array.from(state.subagentTasks.values()).filter((task) => (
      !task.nested && task.active && !task.terminal
    ));
  }

  /**
   * True when the main agent has settled its turn and the query is still open
   * ONLY because subagents are running — the window closeSettledQueryIfNoSubagents
   * deliberately holds the query open for. From the user's side the agent looks
   * idle, so `send()` treats this as sendable and pushes into the live query's
   * streaming input rather than rejecting with "already busy".
   *
   * Deliberately provider-local: it reads Claude-SDK state only and never
   * touches the shared runtime, so no other provider's idle detection can move.
   */
  private isSubagentOnlyIdle(state: ClaudeSdkSessionState): boolean {
    if (!state.completed) return false; // main turn still producing
    if (state.cancelled) return false;
    if (!state.retainedSubagentMode) return false;
    return this.activeClaudeSubagentTasks(state).length > 0
      || state.pendingTaskNotificationWakes.size > 0;
  }

  private closeSettledQueryIfNoSubagents(sessionId: string, state: ClaudeSdkSessionState, reason: string): boolean {
    // Private multi-turn continuity is this live query, never a disk resume.
    if (state.incognito) return false;
    if (!state.currentQuery) return false;
    if (!state.completed) return false;
    if (this.activeClaudeSubagentTasks(state).length > 0) return false;

    this.clearResultCompletionFallback(state);
    this.clearTaskNotificationWake(state);
    state.retainedSubagentMode = false;
    const q = state.currentQuery;
    state.currentQuery = null;
    try { q.close(); } catch {}
    // Sync caller: retained rather than awaited, and drained by disconnect().
    this.trackTeardown(this.terminateChild(state));
    state.currentChild = null;
    logger.info({
      provider: this.id,
      sessionId,
      reason,
    }, 'Claude SDK settled query has no active subagents; closing query');
    return true;
  }

  private async cancelActiveClaudeSubagentTasks(
    sessionId: string,
    state: ClaudeSdkSessionState,
    now = Date.now(),
    capturedQuery: ReturnType<typeof query> | null = state.currentQuery,
    capturedGeneration = state.turnGeneration,
  ): Promise<number> {
    let cancelled = 0;
    const queryWithTaskStop = capturedQuery as (ReturnType<typeof query> & { stopTask?: (taskId: string) => Promise<void> }) | null;
    for (const task of this.activeClaudeSubagentTasks(state)) {
      if (
        this.sessions.get(sessionId) !== state
        || state.turnGeneration !== capturedGeneration
        || state.currentQuery !== capturedQuery
      ) {
        break;
      }
      if (typeof queryWithTaskStop?.stopTask === 'function') {
        try {
          await Promise.race([
            queryWithTaskStop.stopTask(task.taskId),
            new Promise<void>((resolve) => setTimeout(resolve, CANCEL_INTERRUPT_TIMEOUT_MS)),
          ]);
        } catch (err) {
          logger.warn({ err, provider: this.id, sessionId, taskId: task.taskId }, 'Claude SDK stopTask failed; marking task cancelled locally');
        }
      }
      task.rawStatus = 'interrupted';
      task.normalizedStatus = SDK_SUBAGENT_STATUS.INTERRUPTED;
      task.summary = task.summary ?? 'Claude task cancelled';
      task.error = 'Claude task cancelled by user stop';
      task.terminal = true;
      task.active = false;
      task.lastUpdatedAt = now;
      this.emitClaudeSubagentSnapshot(sessionId, state, task);
      cancelled += 1;
    }
    if (cancelled > 0) {
      logger.info({
        provider: this.id,
        sessionId,
        cancelled,
      }, 'Claude SDK subagent task(s) cancelled by user stop');
    }
    return cancelled;
  }

  private emitClaudeRuntimeSubagentFromAgentTool(
    sessionId: string,
    state: ClaudeSdkSessionState,
    tool: Pick<ToolCallEvent, 'id' | 'name' | 'input' | 'output'>,
    status: 'running' | 'complete' | 'error',
  ): void {
    if (tool.name !== 'Agent' && tool.name !== 'Task') return;
    const input = this.asRecord(tool.input);
    const existing = state.runtimeAgentToolCalls.get(tool.id);
    if (!existing && status !== 'running') return;
    const agentPath = existing?.agentPath ?? tool.id;
    const prompt = this.readRuntimeSubagentPrompt(input ?? {}) ?? existing?.prompt;
    const agentName = this.pickShortString(input?.subagent_type)
      ?? this.pickShortString(input?.agent_type)
      ?? this.pickShortString(input?.type)
      ?? this.pickShortString(input?.name)
      ?? existing?.agentName;
    const streamModel = state.streamModelByToolUseId.get(tool.id);
    const inputModel = this.readRuntimeSubagentModel(input ?? {});
    const model = resolveSdkSubagentModel(
      [streamModel, inputModel, existing?.model, state.modelByToolUseId.get(tool.id)],
      state.model,
    );
    if (model) state.modelByToolUseId.set(tool.id, model);
    const entry = {
      canonicalKey: existing?.canonicalKey
        ?? makeClaudeSubagentCanonicalKey(this.subagentSessionKey(sessionId, state), `runtime:${agentPath}`),
      agentPath,
      startedAtMs: existing?.startedAtMs ?? Date.now(),
      ...(agentName ? { agentName } : {}),
      ...(model ? { model } : {}),
      ...(prompt ? { prompt } : {}),
    };
    if (status === 'running') {
      state.runtimeAgentToolCalls.set(tool.id, entry);
    }
    this.emitClaudeRuntimeAgentToolSnapshot(sessionId, state, tool.id, entry, status, tool.output);
    if (status !== 'running') state.runtimeAgentToolCalls.delete(tool.id);
  }

  private emitClaudeRuntimeAgentToolSnapshot(
    sessionId: string,
    state: ClaudeSdkSessionState,
    toolId: string,
    entry: { canonicalKey: string; agentPath: string; agentName?: string; model?: string; prompt?: string; startedAtMs: number },
    status: 'running' | 'complete' | 'error',
    toolOutput?: unknown,
  ): void {
    const rawStatus = status === 'running' ? 'running' : status === 'complete' ? 'completed' : 'failed';
    const output = status === 'running' ? undefined : sanitizeSdkSubagentText(toolOutput) ?? rawStatus;
    const detail = buildSdkSubagentSafeDetail({
      kind: SDK_SUBAGENT_DETAIL_KIND,
      summary: entry.agentName ? `Claude sub-agent ${entry.agentName}` : `Claude sub-agent ${entry.agentPath}`,
      ...(entry.prompt ? { input: { action: 'claude-agent-tool', description: entry.prompt } } : {}),
      ...(output ? { output } : {}),
      meta: {
        isSdkSubagent: true,
        schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
        provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
        providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_RUNTIME_AGENT,
        canonicalKey: entry.canonicalKey,
        normalizedStatus: status === 'running'
          ? SDK_SUBAGENT_STATUS.RUNNING
          : status === 'complete'
            ? SDK_SUBAGENT_STATUS.COMPLETE
            : SDK_SUBAGENT_STATUS.ERROR,
        rawStatus,
        active: status === 'running',
        terminal: status !== 'running',
        parentSessionId: state.resumeId,
        parentToolUseId: toolId,
        parentItemId: toolId,
        agentPath: entry.agentPath,
        ...(entry.agentName ? { agentName: entry.agentName } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        startedAtMs: entry.startedAtMs,
      },
    } satisfies SdkSubagentDetail, { allowRaw: false });
    this.emitSubagentToolCall(sessionId, state, {
      id: entry.canonicalKey,
      name: 'Agent',
      status: status === 'running' ? 'running' : status === 'complete' ? 'complete' : 'error',
      ...(detail.input ? { input: detail.input } : {}),
      ...(detail.output ? { output: detail.output } : {}),
      detail,
    });
  }

  private applyClaudeTaskStatus(task: ClaudeTaskState, rawStatus: string | undefined): boolean {
    if (!rawStatus) return true;
    const { normalizedStatus, terminal, diagnosticCode } = this.normalizeClaudeTaskStatus(rawStatus);
    if (task.terminal && (normalizedStatus === SDK_SUBAGENT_STATUS.RUNNING || normalizedStatus === SDK_SUBAGENT_STATUS.PENDING)) {
      return false;
    }
    if (
      task.terminal
      && task.normalizedStatus !== SDK_SUBAGENT_STATUS.UNKNOWN
      && terminal
      && normalizedStatus === SDK_SUBAGENT_STATUS.UNKNOWN
    ) {
      return false;
    }
    if (
      task.terminal
      && task.normalizedStatus !== SDK_SUBAGENT_STATUS.UNKNOWN
      && terminal
      && normalizedStatus !== task.normalizedStatus
    ) {
      return false;
    }

    task.rawStatus = rawStatus;
    if (diagnosticCode) task.diagnosticCode = diagnosticCode;
    else delete task.diagnosticCode;
    task.normalizedStatus = normalizedStatus;
    task.terminal = terminal;
    task.active = this.isClaudeSubagentActive(normalizedStatus) && !terminal;
    return true;
  }

  private normalizeClaudeTaskStatus(rawStatus: string): {
    normalizedStatus: SdkSubagentNormalizedStatus;
    terminal: boolean;
    diagnosticCode?: SdkSubagentDiagnosticCode;
  } {
    switch (rawStatus) {
      case 'pending':
        return { normalizedStatus: SDK_SUBAGENT_STATUS.PENDING, terminal: false };
      case 'running':
        return { normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING, terminal: false };
      case 'completed':
        return { normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE, terminal: true };
      case 'failed':
      case 'killed':
      case 'stopped':
        return { normalizedStatus: SDK_SUBAGENT_STATUS.ERROR, terminal: true };
      case 'interrupted':
        return { normalizedStatus: SDK_SUBAGENT_STATUS.INTERRUPTED, terminal: true };
      case 'stale':
        return {
          normalizedStatus: SDK_SUBAGENT_STATUS.STALE,
          terminal: true,
          diagnosticCode: SDK_SUBAGENT_DIAGNOSTIC.STALE_WITHOUT_TERMINAL,
        };
      default:
        return {
          normalizedStatus: SDK_SUBAGENT_STATUS.UNKNOWN,
          terminal: true,
          diagnosticCode: SDK_SUBAGENT_DIAGNOSTIC.UNKNOWN_STATE,
        };
    }
  }

  private isClaudeSubagentActive(status: SdkSubagentNormalizedStatus): boolean {
    return status === SDK_SUBAGENT_STATUS.PENDING || status === SDK_SUBAGENT_STATUS.RUNNING;
  }

  private emitClaudeSubagentSnapshot(
    sessionId: string,
    state: ClaudeSdkSessionState,
    task: ClaudeTaskState,
  ): void {
    // Claude reports the whole recursive workflow on one SDK iterator. Only a
    // depth-1 task is owned by this session; depth>1 tasks and tools observed
    // inside a child stream belong to that child's private transcript. Claude
    // already routes their final result to their direct parent, so projecting
    // them here duplicates ownership and floods the main conversation.
    if (task.nested) return;
    const isBashTask = task.taskType === CLAUDE_LOCAL_BASH_TASK_TYPE;
    const summary = sanitizeSdkSubagentText(task.summary) ?? (isBashTask ? 'Claude Bash task' : 'Claude task');
    const meta = this.buildClaudeSubagentMeta(state, task);
    const detail = buildSdkSubagentSafeDetail({
      kind: SDK_SUBAGENT_DETAIL_KIND,
      summary,
      ...(task.description ? { input: { action: isBashTask ? 'claude-bash-task' : 'claude-task', description: task.description } } : {}),
      ...(task.terminal ? { output: task.error ?? task.summary } : {}),
      meta,
    }, { allowRaw: false });
    const tool: ToolCallEvent = {
      id: task.canonicalKey,
      name: isBashTask ? 'Bash' : 'Agent',
      status: task.normalizedStatus === SDK_SUBAGENT_STATUS.ERROR
        || task.normalizedStatus === SDK_SUBAGENT_STATUS.INTERRUPTED
        || task.normalizedStatus === SDK_SUBAGENT_STATUS.UNKNOWN
        || task.normalizedStatus === SDK_SUBAGENT_STATUS.STALE
        ? 'error'
        : task.normalizedStatus === SDK_SUBAGENT_STATUS.COMPLETE
          ? 'complete'
          : 'running',
      ...(detail.input ? { input: detail.input } : {}),
      ...(task.terminal && detail.output ? { output: detail.output } : {}),
      detail,
    };
    this.emitSubagentToolCall(sessionId, state, tool);
  }

  private claudeTaskKind(task: ClaudeTaskState): ClaudeTaskWake['kind'] {
    if (task.taskType === CLAUDE_LOCAL_BASH_TASK_TYPE) return 'bash';
    if (task.taskType === CLAUDE_LOCAL_AGENT_TASK_TYPE || task.taskType === SDK_SUBAGENT_TASK_TYPES.AGENT) return 'agent';
    return 'task';
  }

  private emitClaudeSubagentDiagnostic(
    sessionId: string,
    state: ClaudeSdkSessionState,
    rawMessage: ClaudeTaskLifecycleMessage,
    diagnosticCode: SdkSubagentDiagnosticCode,
    summary: string,
  ): void {
    const idPart = this.pickString(rawMessage.uuid) ?? randomUUID();
    const canonicalKey = makeClaudeSubagentCanonicalKey(
      this.subagentSessionKey(sessionId, state),
      `diagnostic:${rawMessage.subtype}:${idPart}`,
    );
    const detail = buildSdkSubagentSafeDetail({
      kind: SDK_SUBAGENT_DETAIL_KIND,
      summary,
      input: { action: 'diagnostic', description: summary },
      meta: {
        isSdkSubagent: true,
        schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
        provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
        providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK,
        canonicalKey,
        normalizedStatus: SDK_SUBAGENT_STATUS.UNKNOWN,
        rawStatus: rawMessage.subtype,
        active: false,
        terminal: true,
        parentSessionId: state.resumeId,
        diagnosticCode,
      },
      raw: rawMessage,
    }, { allowRaw: true });
    this.emitSubagentToolCall(sessionId, state, {
      id: canonicalKey,
      name: 'Agent',
      status: 'error',
      ...(detail.input ? { input: detail.input } : {}),
      output: detail.output ?? summary,
      detail,
    });
  }

  private buildClaudeSubagentMeta(
    state: ClaudeSdkSessionState,
    task: ClaudeTaskState,
  ): SdkSubagentDetail['meta'] {
    return {
      isSdkSubagent: true,
      schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
      provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
      providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK,
      canonicalKey: task.canonicalKey,
      normalizedStatus: task.normalizedStatus,
      ...(task.rawStatus ? { rawStatus: task.rawStatus } : {}),
      active: task.active,
      terminal: task.terminal,
      parentSessionId: state.resumeId,
      ...(task.toolUseId ? { parentToolUseId: task.toolUseId } : {}),
      taskId: task.taskId,
      ...(task.lastToolName ? { lastToolName: task.lastToolName } : {}),
      ...(task.taskType ? { taskType: task.taskType } : {}),
      ...(task.workflowName ? { workflowName: task.workflowName } : {}),
      ...(task.taskType !== CLAUDE_LOCAL_BASH_TASK_TYPE && task.model ? { model: task.model } : {}),
      ...(typeof task.backgrounded === 'boolean' ? { backgrounded: task.backgrounded } : {}),
      startedAtMs: task.startedAtMs,
      ...(task.usage?.total_tokens !== undefined ? { usageTotalTokens: task.usage.total_tokens } : {}),
      ...(task.usage?.tool_uses !== undefined ? { usageToolUses: task.usage.tool_uses } : {}),
      ...(task.usage?.duration_ms !== undefined ? { usageDurationMs: task.usage.duration_ms } : {}),
      ...(task.diagnosticCode ? { diagnosticCode: task.diagnosticCode } : {}),
    } as SdkSubagentDetail['meta'];
  }

  private emitSubagentToolCall(sessionId: string, state: ClaudeSdkSessionState, tool: ToolCallEvent): void {
    const signature = sdkSubagentDedupSignature(tool);
    if (state.emittedSubagentStates.get(tool.id) === signature) return;
    state.emittedSubagentStates.set(tool.id, signature);
    for (const cb of this.toolCallCallbacks) cb(sessionId, tool);
  }

  private flushUnpausedAskStreamTools(sessionId: string, state: ClaudeSdkSessionState, onlyToolUseId?: string): void {
    if (onlyToolUseId) {
      const stashed = state.pendingAskStreamTools.get(onlyToolUseId);
      if (!stashed) return;
      state.pendingAskStreamTools.delete(onlyToolUseId);
      this.emitToolCall(sessionId, state, { ...stashed, nonBlocking: true });
      return;
    }
    if (state.pendingAskStreamTools.size === 0) return;
    const entries = [...state.pendingAskStreamTools.entries()];
    state.pendingAskStreamTools.clear();
    for (const [, stashed] of entries) {
      this.emitToolCall(sessionId, state, { ...stashed, nonBlocking: true });
    }
  }

  private flushAndReleasePendingAskQuestions(sessionId: string, state: ClaudeSdkSessionState): void {
    this.flushUnpausedAskStreamTools(sessionId, state);
    this.questions.release(state.sessionName ?? sessionId);
  }

  private findMatchingPendingAskStreamToolKey(
    state: ClaudeSdkSessionState,
    input: Record<string, unknown>,
  ): string | undefined {
    if (state.pendingAskStreamTools.size === 0) return undefined;
    const serialized = JSON.stringify(input ?? {});
    for (const [key, stashed] of state.pendingAskStreamTools.entries()) {
      if (JSON.stringify(stashed.input ?? {}) === serialized) return key;
    }
    return state.pendingAskStreamTools.size === 1
      ? state.pendingAskStreamTools.keys().next().value
      : undefined;
  }

  private findMatchingActiveAskToolCallId(
    state: ClaudeSdkSessionState,
    input: Record<string, unknown>,
  ): string | undefined {
    const activeAsk = [...state.toolCalls.values()].filter((tool) => {
      const normalized = this.normalizeChecklistToolCall(tool);
      return normalized.name === 'AskUserQuestion' && typeof normalized.id === 'string' && normalized.id.trim().length > 0;
    });
    if (activeAsk.length === 0) return undefined;
    const serialized = JSON.stringify(input ?? {});
    for (const tool of activeAsk) {
      if (JSON.stringify(tool.input ?? {}) === serialized) return tool.id.trim();
    }
    return activeAsk.length === 1 ? activeAsk[0]!.id.trim() : undefined;
  }

  private emitToolCall(sessionId: string, state: ClaudeSdkSessionState, tool: ToolCallEvent): void {
    const normalizedTool = this.normalizeChecklistToolCall(tool);
    if (
      normalizedTool.name === 'AskUserQuestion'
      && normalizedTool.status === 'complete'
      && normalizedTool.nonBlocking !== true
    ) {
      const questionScope = state.sessionName ?? sessionId;
      if (!this.questions.has(questionScope, normalizedTool.id)) {
        // When canUseTool ran before the stream event with opts.toolUseID omitted,
        // bind the real stream toolCall id onto the anonymous pending wait entry.
        const canBindAnonymousWait = normalizedTool.id.trim().length > 0
          && this.questions.has(questionScope)
          && !this.questions.getPendingToolUseId(questionScope);
        if (!canBindAnonymousWait || !this.questions.bindToolUseId(questionScope, normalizedTool.id)) {
          state.pendingAskStreamTools.set(normalizedTool.id, normalizedTool);
          return;
        }
      }
      state.pendingAskStreamTools.delete(normalizedTool.id);
    }
    const signature = JSON.stringify({
      status: normalizedTool.status,
      name: normalizedTool.name,
      input: normalizedTool.input ?? null,
      output: normalizedTool.output ?? null,
      nonBlocking: normalizedTool.nonBlocking === true,
    });
    if (state.emittedToolStates.get(normalizedTool.id) === signature) return;
    state.emittedToolStates.set(normalizedTool.id, signature);
    for (const cb of this.toolCallCallbacks) cb(sessionId, normalizedTool);
  }

  private isClaudeTaskLifecycleMessage(msg: SDKMessage): msg is ClaudeTaskLifecycleMessage {
    if (msg.type !== 'system') return false;
    const subtype = (msg as { subtype?: unknown }).subtype;
    return typeof subtype === 'string' && CLAUDE_TASK_SYSTEM_SUBTYPES.has(subtype);
  }

  private isClaudeRuntimeSubagentMessage(msg: SDKMessage): msg is ClaudeTaskLifecycleMessage {
    if (msg.type !== 'system') return false;
    const subtype = (msg as { subtype?: unknown }).subtype;
    return typeof subtype === 'string' && CLAUDE_RUNTIME_SUBAGENT_SYSTEM_SUBTYPES.has(subtype);
  }

  private isClaudeThinkingTokensMessage(msg: SDKMessage): boolean {
    return msg.type === 'system'
      && (msg as { subtype?: unknown }).subtype === 'thinking_tokens';
  }

  private isToolBlock(block: unknown): block is ClaudeToolBlock {
    if (!block || typeof block !== 'object') return false;
    const type = (block as { type?: unknown }).type;
    return type === 'tool_use' || type === 'server_tool_use' || type === 'mcp_tool_use';
  }

  private normalizeToolCall(block: ClaudeToolBlock): ToolCallEvent {
    const name = typeof block.name === 'string' && block.name ? block.name : 'tool';
    return {
      id: typeof block.id === 'string' && block.id ? block.id : randomUUID(),
      name,
      status: 'running',
      ...(block.input !== undefined ? { input: block.input } : {}),
      detail: {
        kind: block.type,
        summary: name,
        input: block.input,
        raw: block,
      },
    };
  }

  private normalizeChecklistToolCall(tool: ToolCallEvent): ToolCallEvent {
    const normalizedName = normalizeStatusName(tool.name);
    if (!CLAUDE_CHECKLIST_TOOL_NAMES.has(normalizedName)) return tool;
    const input = this.normalizeClaudeChecklistInput(tool.input)
      ?? this.normalizeClaudeChecklistInput(tool.detail?.input);
    if (!input) return tool;
    return {
      ...tool,
      input,
      detail: {
        ...(tool.detail ?? {}),
        kind: 'plan',
        summary: 'Plan',
        input,
        raw: tool.detail?.raw ?? tool.input,
      },
    };
  }

  private normalizeClaudeChecklistInput(value: unknown): ClaudeChecklistInput | null {
    const rawItems = Array.isArray(value) ? value : this.rawChecklistItemsFromRecord(value);
    if (!rawItems) return null;
    const plan: ClaudeChecklistInput['plan'] = [];
    for (const rawItem of rawItems) {
      const content = this.claudeChecklistText(rawItem);
      if (!content) continue;
      const record = this.asRecord(rawItem);
      const status = record
        ? this.normalizeClaudeChecklistStatus(record.status)
        : 'pending';
      plan.push({ content, status });
    }
    return { plan };
  }

  private rawChecklistItemsFromRecord(value: unknown): unknown[] | null {
    const record = this.asRecord(value);
    if (!record) return null;
    for (const key of CLAUDE_CHECKLIST_LIST_KEYS) {
      if (Array.isArray(record[key])) return record[key] as unknown[];
    }
    return null;
  }

  private claudeChecklistText(value: unknown): string {
    if (typeof value === 'string') return value.trim();
    const record = this.asRecord(value);
    if (!record) return '';
    for (const key of CLAUDE_CHECKLIST_TEXT_KEYS) {
      const text = record[key];
      if (typeof text === 'string' && text.trim()) return text.trim();
    }
    return '';
  }

  private normalizeClaudeChecklistStatus(value: unknown): 'pending' | 'in_progress' | 'completed' {
    const normalized = normalizeStatusName(typeof value === 'string' ? value : undefined);
    if (normalized === 'completed' || normalized === 'complete' || normalized === 'done' || normalized === 'finished' || normalized === 'checked') {
      return 'completed';
    }
    if (normalized === 'inprogress' || normalized === 'active' || normalized === 'doing' || normalized === 'running' || normalized === 'started') {
      return 'in_progress';
    }
    return 'pending';
  }

  private tryParsePartialJson(value: string): unknown {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  private normalizeClaudeTaskUsage(value: unknown): ClaudeTaskUsageSnapshot | undefined {
    const record = this.asRecord(value);
    if (!record) return undefined;
    const usage: ClaudeTaskUsageSnapshot = {
      ...(typeof record.total_tokens === 'number' ? { total_tokens: record.total_tokens } : {}),
      ...(typeof record.tool_uses === 'number' ? { tool_uses: record.tool_uses } : {}),
      ...(typeof record.duration_ms === 'number' ? { duration_ms: record.duration_ms } : {}),
    };
    return Object.keys(usage).length > 0 ? usage : undefined;
  }

  private asRecord(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  }

  private pickString(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }

  private pickShortString(value: unknown): string | undefined {
    return sanitizeSdkSubagentText(this.pickString(value));
  }

  private subagentSessionKey(sessionId: string, state: ClaudeSdkSessionState): string {
    return state.sessionName ?? sessionId;
  }

  private normalizeError(err: unknown): ProviderError {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = appendClaudeAuthRecoveryGuidance(rawMessage);
    if (/ENOENT|not found|spawn .*claude/i.test(message)) {
      return this.makeError(PROVIDER_ERROR_CODES.PROVIDER_NOT_FOUND, `Claude binary not found: ${message}`, false, err);
    }
    if (/resume|session/i.test(message) && /not found|invalid|unknown/i.test(message)) {
      return this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, message, true, err);
    }
    const errorCode = isClaudeAuthFailureMessage(rawMessage)
      ? PROVIDER_ERROR_CODES.AUTH_FAILED
      : PROVIDER_ERROR_CODES.PROVIDER_ERROR;
    return this.makeError(
      errorCode,
      message,
      this.isConnectionClosedMidResponseError(message),
      err,
    );
  }

  private isMissingResumeError(message: string): boolean {
    return /no conversation found|session .* not found|unknown session|invalid session/i.test(message);
  }

  private isConnectionClosedMidResponseError(message: string): boolean {
    return /connection closed mid-response/i.test(message);
  }

  private makeConnectionRecoveryPayload(payload: ProviderContextPayload): ProviderContextPayload {
    return {
      ...payload,
      userMessage: CONNECTION_CLOSED_CONTINUE_PROMPT,
      assembledMessage: CONNECTION_CLOSED_CONTINUE_PROMPT,
      attachments: undefined,
      startupMemory: undefined,
      memoryRecall: undefined,
      messagePreamble: undefined,
      sessionSystemText: undefined,
      turnSystemText: undefined,
      systemText: undefined,
      context: {
        ...payload.context,
        sessionSystemText: undefined,
        turnSystemText: undefined,
        systemText: undefined,
        messagePreamble: undefined,
      },
    };
  }

  private async stopFailedQueryForConnectionRecovery(state: ClaudeSdkSessionState): Promise<void> {
    const q = state.currentQuery;
    if (!q) return;
    const child = state.currentChild;
    try {
      await Promise.race([
        q.interrupt(),
        new Promise<void>((resolve) => setTimeout(resolve, CANCEL_INTERRUPT_TIMEOUT_MS)),
      ]);
    } catch {}
    try { q.close(); } catch {}
    if (child && !child.killed) {
      await killProcessTree(child, { gracefulMs: FORCE_KILL_TIMEOUT_MS, ownsProcessGroup: true });
    }
    if (state.currentChild === child) state.currentChild = null;
    // The group is gone, so the lease must go too — otherwise a later startup
    // sweep would hold a record for a pid that is no longer ours.
    const lease = state.agentResource;
    state.agentResource = undefined;
    await lease?.release();
  }

  private makeError(code: string, message: string, recoverable: boolean, details?: unknown): ProviderError {
    return { code, message, recoverable, ...(details !== undefined ? { details } : {}) };
  }

  /** Retain a teardown a synchronous caller cannot await, so shutdown can. */
  private trackTeardown(teardown: Promise<void>): void {
    this.pendingTeardowns.add(teardown);
    void teardown.catch(() => {}).finally(() => { this.pendingTeardowns.delete(teardown); });
  }

  // Async on purpose: teardown must be awaitable, or shutdown resolves while
  // the SIGTERM->SIGKILL window is still open and the SIGKILL never lands.
  private async terminateChild(state: ClaudeSdkSessionState): Promise<void> {
    const child = state.currentChild;
    if (!child || child.killed) return;
    // Tree-kill instead of single SIGTERM: the claude-code wrapper may spawn
    // native descendants that survive a wrapper-only kill. killProcessTree
    // walks the descendant tree via `ps` and SIGKILLs stragglers after
    // FORCE_KILL_TIMEOUT_MS. Fire-and-forget so callers stay synchronous.
    await killProcessTree(child, { gracefulMs: FORCE_KILL_TIMEOUT_MS, ownsProcessGroup: true });
  }
}
