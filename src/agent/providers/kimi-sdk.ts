import {
  extractErrorDataMessage,
  extractSafeUpstreamRejectionMessage,
  stripAllUrlsForClassification,
  UNSAFE_PRIVACY_TEXT_RE,
} from './acp-safe-error-text.js';
import { AgyForegroundOwnership, isAgyNativeMessageWakeup } from '../agy-foreground-ownership.js';
import {
  AgyTranscriptBridge,
  agyTranscriptFile,
  getAgyTranscriptErrorText,
  isAgyCompactionTranscriptRow,
  isAgyStreamIdleTimeoutError,
  isAgyTranscriptCancelStatus,
  isAgyTranscriptFailureStatus,
  type AgyTranscriptCursor,
  type AgyTranscriptRow,
} from '../agy-transcript-bridge.js';
import { countTokensFallback } from '../../context/tokenizer.js';
import { AgySubagentTracker, extractAgySubagentEvidenceChildIds, isAgyInteractiveTool, isAgySubagentTool, normalizeAgyToolName, stableJson } from '../agy-subagents.js';
import { resolveAskQuestionToolCall } from '../../../shared/ask-question-normalize.js';

function isAgyInteractiveToolCall(name: string, input?: unknown): boolean {
  return isAgyInteractiveTool(name) || resolveAskQuestionToolCall(name, input) !== null;
}
import { AgyCompactionWatermark } from '../agy-compaction-watermark.js';
import { AGY_SDK_PROVIDER_ID, AGY_NATIVE_START_RECOVERY_HINT } from '../../../shared/agy-agent.js';
import { scrubSensitiveQueryParams } from '../../../shared/logging/redact.js';
import { ACP_ERROR_PHASE, type AcpErrorPhase } from '../../../shared/provider-error-codes.js';
import { isExplicitCliAuthFailure } from '../../../shared/provider-error-classifier.js';
import { redactSensitiveText } from '../../../shared/redact-secrets.js';
import { stripAnsi } from '../../daemon/terminal-parser.js';
import { AgyContextUsage } from '../agy-context-usage.js';
import {
  applyHeadlessLinuxAgyAuthEnv,
  createAgyIncognitoEnvSync,
  hasLocalAgyCredentials,
  reclaimOrphanedAgyIncognitoHomes,
  resolveAgySourceHome,
  resolveEffectiveAgyHome,
  type AgyIncognitoEnv,
} from '../agy-incognito-isolation.js';
import { inIncognitoContext, setSessionIncognito } from '../../../shared/session-incognito-context.js';
import { confirmPromiseStop } from '../provider-stop-confirmation.js';
import { SharedContextDispatchError, getTurnPayloadSystemPromptRebuilder, rematerializeOutboundPayload } from '../transport-runtime-assembly.js';

const AGY_EMITTED_TEXT_STEP_LIMIT = 512;
/**
 * KimiSdkProvider — TransportProvider that drives `kimi acp` over the
 * Agent Client Protocol (ACP, https://agentclientprotocol.com/).
 *
 * Architecture
 * ------------
 * ACP is a JSON-RPC 2.0 protocol over stdio. We use the canonical TypeScript
 * client from `@agentclientprotocol/sdk` so we don't have to reimplement
 * request/response correlation, ndjson framing, or bidirectional RPC routing.
 *
 * One `kimi acp` child is spawned per daemon on connect() and held for
 * the lifetime of the provider. Multiple ACP sessions are multiplexed over the
 * single stdio connection — the SDK routes each notification/request by
 * `sessionId`, we just maintain a `sessionId → route` map.
 *
 * Unlike QwenProvider (which spawns per-turn `qwen -p` processes and parses
 * Anthropic-shaped stream-json lines), this provider:
 *   - Holds a single long-lived process (like CodexSdkProvider).
 *   - Emits completion when `agent.prompt()` resolves with `{ stopReason }`,
 *     not on a final line event.
 *   - Routes tool_call / tool_call_update events by ACP `toolCallId`.
 *
 * Session persistence
 * -------------------
 * Kimi CLI persists session history in its own session store, so
 * `session/load` works across process restarts. We call `newSession` on first
 * send and `loadSession` when a `resumeId` is present.
 *
 * Limitations (intentional for MVP)
 * ---------------------------------
 * - Reasoning effort: ACP has no per-session effort knob; Kimi bakes thinking
 *   budget into the model choice. capabilities.reasoningEffort = false.
 * - Attachments: ACP supports image/audio ContentBlocks, but we currently
 *   accept text only to match other SDK providers.
 * - Filesystem reverse-RPC: we advertise fs capabilities = false so the agent
 *   uses its own fs access. Wiring client-side fs through the daemon would
 *   require a permission-broker integration we don't need yet.
 * - Auth: the Kimi CLI caches OAuth credentials under ~/.kimi/. We do NOT
 *   call `authenticate()` and rely on the user having logged in once. API-key
 *   auth can be added later by wiring the `AUTHENTICATE` path.
 */

import { gateChildStream } from '../../util/event-loop-backpressure.js';
import { spawnWithLinuxOomProtection } from '../../util/linux-oom-score.js';
import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs, { realpathSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ndJsonStream,
  RequestError,
  type ContentBlock,
  type LoadSessionResponse,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SessionUpdate,
  type StopReason,
  type ToolCall,
  type ToolCallContent,
  type ToolCallUpdate,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type Stream,
} from '@agentclientprotocol/sdk/unstable';
import {
  createAcpClientConnection,
  type AcpClientConnection,
  type AcpClientHandlers,
} from './acp-client-adapter.js';
import { killProcessTree } from '../../util/kill-process-tree.js';
import { filterAcpJsonLines } from './acp-json-filter.js';
import { acpPlanEntriesToInput } from './acp-plan.js';
import {
  SESSION_CONTROL_METADATA_COMMAND_FIELD,
  isSessionControlCommandText,
  isSlashControlCommandText,
} from '../../../shared/session-control-commands.js';
import type {
  TransportProvider,
  ProviderActiveWorkSnapshotOptions,
  ProviderCapabilities,
  ProviderConfig,
  ProviderError,
  ProviderModelList,
  SessionConfig,
  SessionInfoUpdate,
  ProviderStatusUpdate,
  ProviderUsageUpdate,
  ToolCallEvent,
  ToolExecutionGuard,
  ApprovalRequest,
  ProviderCompactCapability,
  ProviderCancelOptions,
  ProviderDelegationNotification,
  RemoteSessionInfo,
  RemoteSessionListOptions,
} from '../transport-provider.js';
import {
  BACKGROUND_SUBAGENT_WAKE_MODES,
  CONNECTION_MODES,
  normalizeProviderPayload,
  PROVIDER_CANCEL_ORIGINS,
  SESSION_OWNERSHIP,
  PROVIDER_ERROR_CODES,
} from '../transport-provider.js';
import {
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
  type AgentDelegationNotificationResult,
} from '../../../shared/agent-delegation.js';
import {
  CODEBUDDY_CHINA_RETIRED_MODELS,
  CODEBUDDY_PROVIDER_IDS,
} from '../../../shared/codebuddy.js';
import type { AgentMessage, MessageDelta } from '../../../shared/agent-message.js';
import type { ProviderContextPayload } from '../../../shared/context-types.js';
import type { TransportAttachment } from '../../../shared/transport-attachments.js';
import { MEMORY_MCP_STATUS, type MemoryMcpProviderStatusView } from '../../../shared/memory-ws.js';
import logger from '../../util/logger.js';
import type { TransportEffortLevel } from '../../../shared/effort-levels.js';
import type { ProviderActiveWorkSnapshot, ToolTerminalReason, ToolTerminalStatus } from '../../../shared/session-activity-types.js';
import { composeMessageSideProviderPrompt, getProviderSystemTextParts } from '../provider-context-routing.js';
import { sessionSystemContractKey, shouldInjectSessionSystemContract } from '../session-system-contract.js';
import {
  readPersistedAgySystemPrompt,
  reconcilePersistedAgyWorkspace,
  resolveAgyResumeSystemPromptMeta,
  type AgySlotBIdentityOverride,
} from '../agy-persisted-system-prompt.js';
import {
  canonicalizeTransportCwd,
  normalizeTransportCwd,
  prepareSpawnCommand,
  resolveExecutableForSpawn,
} from '../transport-paths.js';
import { getDefaultAcpMcpServers } from './getDefaultMcpServers.js';
import { mergeEnvWithoutAmbientHookCredential, mergeProcessEnv } from '../../../shared/hook-session-credential.js';
import {
  buildGenericRuntimeSubagentTool,
  buildSdkBackgroundShellToolEvent,
  isSdkRuntimeSubagentEventName,
  makeAgySubagentCanonicalKey,
  parseSdkRuntimeSubagentTag,
  sanitizeSdkSubagentText,
  SDK_SUBAGENT_PROVIDER_KINDS,
  SDK_SUBAGENT_PROVIDERS,
  SDK_SUBAGENT_REDACTED_VALUE,
  SDK_SUBAGENT_SAFE_TEXT_MAX_LENGTH,
  SDK_SUBAGENT_STATUS,
  startsWithSdkRuntimeSubagentTag,
  type SdkSubagentNormalizedStatus,
  type SdkSubagentProvider,
  type SdkSubagentProviderKind,
} from '../../../shared/sdk-subagent-status.js';
import { NATIVE_AGENT_ADMISSION_MODES } from '../../../shared/native-collaboration-policy.js';

import { SESSION_MODEL_APPLIED, SESSION_MODEL_APPLY_TIMEOUT_MS, type SessionModelApplied } from '../../../shared/session-model-control.js';
import { withTimeoutOutcome } from '../../util/timeout-outcome.js';

const KIMI_BIN = 'kimi';
/** Kimi ACP currently advertises one mode named `default`. */
const KIMI_DEFAULT_MODE = 'default';

function stableAcpMessageId(notificationId: string): string {
  const hex = createHash('sha256')
    .update('imcodes-acp-active-prompt\0')
    .update(notificationId)
    .digest('hex')
    .slice(0, 32)
    .split('');
  // Canonical deterministic UUIDv5 shape. The input remains private to the
  // local daemon; only this non-secret correlation id crosses ACP.
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  const compact = hex.join('');
  return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}

function isSystemPromptMetaAppendSupported(agentCapabilities: unknown): boolean {
  if (!agentCapabilities || typeof agentCapabilities !== 'object') return false;
  const meta = (agentCapabilities as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== 'object') return false;
  const antigravity = (meta as { antigravity?: unknown }).antigravity;
  if (!antigravity || typeof antigravity !== 'object') return false;
  const systemPrompt = (antigravity as { systemPrompt?: unknown }).systemPrompt;
  if (!systemPrompt || typeof systemPrompt !== 'object') return false;
  return (systemPrompt as { append?: unknown }).append === true;
}

function buildSystemPromptAppendMeta(systemPrompt: string): {
  antigravity: { systemPrompt: { append: string } };
} {
  return {
    antigravity: {
      systemPrompt: {
        append: systemPrompt,
      },
    },
  };
}

export interface AcpCliProviderProfile {
  id: string;
  displayName: string;
  binary: string;
  args: string[];
  defaultMode?: string;
  compact: ProviderCompactCapability;
  approval: 'auto-allow' | 'bridge';
  loadFailure: 'fresh' | 'error';
  probeOnConnect?: boolean;
  privacySafeErrors?: boolean;
  /** How listModels discovers a catalogue before the first real session.
   *  Most ACP agents can safely create and close a probe session. Agents such
   *  as Hermes persist session/new but do not implement session/close, so
   *  their catalogue must come only from real session metadata. */
  modelDiscovery?: 'session-probe' | 'session-metadata-only';
  /** Forward daemon-local attachments as ACP resource links. This is opt-in
   *  because an ACP agent must explicitly support reading local file URIs. */
  resourceLinkAttachments?: boolean;
  /** Prefix applied to verified active-turn ACP prompts. Some agents expose a
   *  provider-native steering command rather than treating a second prompt as
   *  an implicit queue entry. Omitted for agents whose busy-prompt contract
   *  accepts the text directly. */
  activePromptPrefix?: `/${string} `;
  /** Another prompt steers the SAME run. Superseded RPC replies are not turns. */
  steeringPrompts?: boolean;
  /** Prefer session/resume (no history replay) over session/load. */
  resumeWithoutReplay?: boolean;
  /** Spawn one dedicated ACP process per session instead of one shared front server. */
  perSessionTransport?: boolean;
  /** Multiplex multiple independent ACP sessions (each with its own
   *  ClientSideConnection and AcpTransportSlot) over ONE shared server process
   *  (e.g. CodeBuddy `--serve --acp --acp-transport streamable-http`). */
  multiplexedSessionTransport?: boolean;
  /** When perSessionTransport is true, allow listModels() to probe via a one-shot
   *  isolated ACP process (mcpServers: []) torn down immediately afterward. */
  perSessionModelProbe?: boolean;
  /** Defer model selection until idle, and fail rather than run a wrong model. */
  strictModelSelection?: boolean;
  /** Preferred default model for brand-new sessions when supported by the catalogue. */
  defaultModel?: string;
  /** Default timeout (ms) for session/new, session/load, and session/resume RPCs
   *  when neither KimiSdkProviderOptions.sessionRpcTimeoutMs nor
   *  IMCODES_ACP_SESSION_RPC_TIMEOUT_MS is set. */
  defaultSessionRpcTimeoutMs?: number;
  runtimeSubagent?: {
    provider: SdkSubagentProvider;
    providerKind: SdkSubagentProviderKind;
    action: string;
  };
}

const KIMI_PROFILE: AcpCliProviderProfile = {
  id: 'kimi-sdk',
  displayName: 'Kimi',
  binary: KIMI_BIN,
  args: ['acp'],
  defaultMode: KIMI_DEFAULT_MODE,
  approval: 'auto-allow',
  loadFailure: 'fresh',
  compact: {
    execution: 'slash-command',
    providerCommand: '/compact',
    verified: true,
    completion: 'command-result',
    cancellation: 'provider-cancel',
    reason: 'Verified from MoonshotAI/kimi-cli source: `kimi acp` exposes the soul slash command registry, including /compact.',
    // Clears its injected-system-text marker on every compaction (refreshSessionSystemText), so the next turn re-sends it.
    reassertsSessionSystemText: true,
  },
};

interface KimiSdkSessionState {
  routeId: string;
  sessionName?: string;
  projectName?: string;
  serverId?: string;
  cwd: string;
  env?: Record<string, string>;
  dangerouslySkipPermissions?: boolean;
  contextNamespace?: SessionConfig['contextNamespace'];
  model?: string;
  modelIsDefault?: boolean;
  confirmedModel?: string;
  /** Set when a mid-turn strict model switch completed RPC but deferred UI sessionInfo emission until settle. */
  strictModelInfoPending?: boolean;
  modelRevision: number;
  failedStrictModelRevision?: number;
  sessionLoadEpoch: number;
  modelControlIntent?: { previous?: string };
  modelApplyTail?: Promise<void>;
  modelApplyRequest?: {
    model: string;
    revision: number;
    connection: AcpClientConnection | null;
    nativeId: string | undefined;
    loadEpoch: number;
    inFlight: boolean;
    promise: Promise<void>;
  };
  /** Model captured by the current native executor; steering keeps this turn. */
  turnModel?: string;
  beforeNativeSessionStart?: SessionConfig['beforeNativeSessionStart'];
  /** Highest steering RPC's terminal wins even if replies arrive out of order. */
  steeringTerminal?: { generation: number; stopReason: StopReason };
  steeringFailure?: unknown;
  steeringUsage?: Record<string, number>;
  /** ACP-level session identifier returned by `newSession` or supplied for
   *  resume. Undefined until the first send actually creates/loads a session. */
  acpSessionId?: string;
  /** True once this session either resumed an established `config.resumeId`
   *  or completed at least one turn cleanly. Pre-login sessions that never
   *  succeeded must clear `acpSessionId` on auth recycle so `loadSession`
   *  (`loadFailure: 'error'`) never blocks post-login recovery. */
  hasSuccessfulTurn?: boolean;
  /** Deferred per-session auth recycle for busy isolated transports. */
  pendingAuthRecycle?: boolean;
  /** True once newSession or loadSession has returned successfully. */
  loaded: boolean;
  /** True once newSession or loadSession for the active child has returned a non-empty availableModels catalog. */
  sessionModelCatalogLoaded?: boolean;
  /** Most recent session catalog RPC metadata for diagnostics when catalog loading fails. */
  lastCatalogLoadInfo?: AcpCatalogLoadInfo;
  /** Wakes a cold-start empty-catalog retry sleep immediately on cancel/disposal. */
  coldStartRetryWake?: () => void;
  /** True once setSessionMode(default) has been accepted for this session. */
  modeApplied: boolean;
  /** Set while a `prompt` RPC is in flight. */
  promptInFlight: boolean;
  /** Generation whose original prompt RPC has actually been submitted. */
  promptSubmittedGeneration: number | null;
  /** Stable-id admission authority for verified busy prompts. Pending entries
   *  survive the original turn settling so a timed-out caller cannot replay a
   *  write that is still capable of reaching ACP. Delivered entries are kept
   *  as bounded tombstones for durable retry idempotency. */
  activePromptAdmissions: Map<string, ActivePromptAdmission>;
  /** Monotonic local turn generation used to suppress duplicate terminals. */
  turnGeneration: number;
  /** Most recent generation that emitted a terminal completion/error. */
  settledGeneration: number;
  /** Active and queued prompt generations currently in flight on the ACP session. */
  activePromptGenerations?: Set<number>;
  /** Single per-session FIFO tail ensuring prompt settlements and `session/update`
   *  notifications execute in exact stdout wire order. */
  wireOrderTail?: Promise<void>;
  /** Generation allocated for an autonomous provider-initiated wakeup turn. */
  autonomousTurnGeneration?: number;
  /** True after user cancel or turn failure until the next send(). */
  stoppedByCancel?: boolean;
  /** Set while `loadSession` is actively streaming history replay updates.
   *  During this window we drop `agent_message_chunk` / `tool_call` events so
   *  prior-turn content doesn't leak into the current turn's delta stream. */
  replaying: boolean;
  /** Set when the client called cancel(); used to rewrite the turn terminal
   *  condition so stopReason='cancelled' surfaces as a PROVIDER cancel. */
  cancelled: boolean;
  /** Grace timer armed by non-watchdog cancel() in case the ACP child ignores session/cancel. */
  cancelGraceTimer?: ReturnType<typeof setTimeout>;
  cancelGraceGeneration?: number;
  currentMessageId: string | null;
  currentText: string;
  /** Map<toolCallId, accumulated ToolCall state> so ToolCallUpdate can merge
   *  onto the original ToolCall (ACP spec: each update is a partial merge). */
  toolCalls: Map<string, MergedToolCall>;
  /** Track last emitted signature per tool to deduplicate identical updates. */
  emittedToolSignatures: Map<string, string>;
  /** Bounded set of retired/settled ACP toolCallIds whose late updates must not reopen tool tracking. */
  retiredToolCallIds?: Set<string>;
  lastStatusSignature: string | null;
  /** Stable IM.codes context already injected into this ACP history. */
  sessionSystemTextInjected?: string;
  /** True when the current live ACP session has received systemPrompt via `_meta.antigravity.systemPrompt.append`. */
  sessionSystemTextMetaDelivered?: boolean;
  /** Dynamic Slot B identity override active on the current live ACP transport (`null` = cleared). */
  agySlotBIdentityOverride?: AgySlotBIdentityOverride;
  /** True once initial out-of-band `_meta` system text has been added to `agyContextUsage`. */
  agyContextUsageMetaSeeded?: boolean;
  /** Most recent ACP `usage_update.tokens` for this session — captured here so
   *  the onComplete `metadata.usage` can carry per-turn token counts to the
   *  daemon's transport-relay. */
  lastTurnUsage?: Record<string, unknown>;
  agyLatestStepUsage?: Record<string, unknown>;
  agyTurnOutputTokens?: number;
  agyTurnOutputComplete?: boolean;
  agyNativeUsedInTurn?: boolean;
  agyAuthoritativeLiveUsedTokens?: number;
  agyCompactedInTurn?: boolean;
  agyCompactedOverlapGeneration?: number;
  agyContextUsage?: AgyContextUsage;
  agyCompactionWatermark?: AgyCompactionWatermark;
  agySubagents?: AgySubagentTracker;
  agyBackgroundTasks?: Map<string, AgyBackgroundTaskEntry>;
  agyTerminalBackgroundTaskIds?: Map<string, boolean>;
  agyBridges?: Map<string, AgyTranscriptBridge>;
  agyPendingNativeTools?: Map<string, ToolCallEvent>;
  agyConsumedNativeTools?: Set<string>;
  agyNativeToolOrder?: AgyNativeOrderEntry[];
  agySettledAcpToolCallIds?: Set<string>;
  agyUnmatchedAcpSettlements?: AgyUnmatchedAcpSettlement[];
  agyLastToolPlannerStep?: number;
  agyRecentAcpOutputs?: Array<{normalizedName:string;title?:string;output:string}>;
  agyReactive?: boolean;
  agyReactiveSinceMs?: number;
  agyReactiveLastActivityAt?: number;
  agyTurnStartedAtMs?: number;
  agyPendingResponses?: Map<number, AgyTranscriptRow>;
  agyEmittedTextSteps?: Set<number>;
  agyLastEmittedStepIndex?: number;
  agyLastFinalizedStep?: { messageId: string; text: string; stepIndex: number };
  agyCompactControl?: boolean;
  agySuppressedAcpText?: string;
  // Receipts for pre-async ACP autonomous completions; native authority
  // clears them when a subagent/peer interaction is observed.
  agyNativeAcks?: Array<{generation:number;text:string}>;
  agyForeground?: AgyForegroundOwnership;
  agyProvisionalAutoMessageId?: string;
  agyBridging?: boolean;
  agyNativeTurnGeneration?: number;
  agyPendingNativeQuestion?: { stepIndex: number };
  agyPendingNativeQuestionAtTurnStart?: { stepIndex: number };
  agyLastNativeTranscriptStep?: number;
  agyStreamTimeoutAt?: number;
  agyStreamTimeoutCount?: number;
  agyRetryableErrorAt?: number;
  agyRetryableErrorCount?: number;
  lastThoughtAt?: number;
  incognito?: boolean;
  disposed?: boolean;
  lastActivityAt?: number;
  hibernatedByImcodes?: { reason: string; at: number };
  isolatedTransport?: IsolatedAcpTransport;
  isolatedDisposeInFlight?: Promise<void>;
}

export interface AcpFileFingerprint {
  realpath: string | null;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface AcpExecutableFingerprint {
  executable: string;
  primary: AcpFileFingerprint;
  scriptPath?: string;
  script?: AcpFileFingerprint | null;
}

export interface MultiplexedAcpSessionHandle {
  readonly connectionId: string;
  readonly stream: Stream;
  readonly child: ChildProcessWithoutNullStreams | null;
  readonly serverToken: object;
  close(): Promise<void>;
  onServerExit(cb: (err: Error) => void): () => void;
}

export interface MultiplexedAcpServerHooks {
  ensureServer(config: ProviderConfig, options?: { refreshExecutable?: boolean }): Promise<boolean>;
  openSessionStream(config: ProviderConfig): Promise<MultiplexedAcpSessionHandle>;
  teardownServer(): Promise<void>;
  isServerAlive(): boolean;
  getServerToken(): object;
  getServerChild(): ChildProcessWithoutNullStreams | null;
  getServerStderrTail(): { tail: string; truncated: boolean };
  hasServerExecutableChanged(): boolean;
  getFallbackActive(): boolean;
}

type AcpCatalogRpcName = 'session/new' | 'session/resume' | 'session/load';

interface AcpCatalogLoadInfo {
  rpc: AcpCatalogRpcName;
  modelsPresent: boolean;
  availableCount: number;
}

interface AcpTransportSlot {
  child: ChildProcessWithoutNullStreams | null;
  connection: AcpClientConnection | null;
  initPromise: Promise<void> | null;
  sessionListSupported: boolean;
  systemPromptMetaAppendSupported: boolean;
  stderrTail: string;
  stderrTruncated: boolean;
}

interface IsolatedAcpTransport extends AcpTransportSlot {
  incognitoEnv?: AgyIncognitoEnv;
  sourceHome?: string;
  executableFingerprint?: AcpExecutableFingerprint | null;
  spawnedCwd?: string;
  /** Set when an isolated transport observes AUTH_FAILED (e.g. from an
   *  asynchronous model switch) so no new prompt is dispatched onto the
   *  poisoned connection before teardown completes. */
  authFailedError?: ProviderError;
  /** Backed by a shared multiplexed server process when set; teardown closes
   *  only this session handle and MUST NOT kill the shared child process. */
  multiplexedHandle?: MultiplexedAcpSessionHandle;
  multiplexedServerToken?: object;
}

function isExistingDirectory(dir?: string): dir is string {
  if (!dir) return false;
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function canonicalExistingDirectory(dir?: string): string | undefined {
  const normalized = normalizeTransportCwd(dir);
  if (!isExistingDirectory(normalized)) return undefined;
  try {
    return normalizeTransportCwd(realpathSync(normalized)) ?? normalized;
  } catch {
    return normalized;
  }
}

function resolveFallbackExistingAcpCwd(): string | undefined {
  const processCwd = normalizeTransportCwd(process.cwd());
  if (processCwd && processCwd !== '/') {
    const canonicalProcessCwd = canonicalExistingDirectory(processCwd);
    if (canonicalProcessCwd) return canonicalProcessCwd;
  }
  return canonicalExistingDirectory(homedir());
}

function resolveDefaultAcpCwd(): string {
  return resolveFallbackExistingAcpCwd() ?? normalizeTransportCwd(process.cwd()) ?? process.cwd();
}

const ACP_POSIX_SYSTEM_BIN_DIRS = new Set([
  '/System/Cryptexes/App/usr/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
]);

export function getAcpPosixSearchDirs(rawPath: string | undefined, homeDir: string | undefined): string[] {
  const entries = (rawPath ?? '').split(':').filter((entry) => entry.length > 0);
  const firstSystemIndex = entries.findIndex((entry) => ACP_POSIX_SYSTEM_BIN_DIRS.has(entry));
  const leading = firstSystemIndex === -1 ? entries : entries.slice(0, firstSystemIndex);
  const trailing = firstSystemIndex === -1 ? [] : entries.slice(firstSystemIndex);
  const preferredToolDirs = [
    homeDir ? path.posix.join(homeDir, '.local', 'bin') : undefined,
    homeDir ? path.posix.join(homeDir, '.gemini', 'antigravity-cli', 'bin') : undefined,
    homeDir ? path.posix.join(homeDir, '.npm-global', 'bin') : undefined,
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter((entry): entry is string => Boolean(entry));
  const result: string[] = [];
  const seen = new Set<string>();
  const appendUnique = (entry: string): void => {
    if (!entry || seen.has(entry)) return;
    seen.add(entry);
    result.push(entry);
  };
  for (const entry of leading) appendUnique(entry);
  for (const entry of preferredToolDirs) appendUnique(entry);
  for (const entry of trailing) appendUnique(entry);
  appendUnique('/usr/bin');
  appendUnique('/bin');
  return result;
}

function normalizeAcpPosixPath(rawPath: string | undefined, homeDir: string | undefined): string {
  return getAcpPosixSearchDirs(rawPath, homeDir).join(':');
}

function resolveAcpSpawnCwd(preferredCwd?: string): string | undefined {
  return canonicalExistingDirectory(preferredCwd) ?? resolveFallbackExistingAcpCwd();
}

interface ActivePromptAdmission {
  promise: Promise<AgentDelegationNotificationResult>;
  status: 'pending' | 'delivered';
}

const MAX_ACTIVE_PROMPT_ADMISSION_TOMBSTONES = 512;
const DEFAULT_ACP_CANCEL_GRACE_MS = 3_000;
const DEFAULT_ACP_SESSION_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_ACP_MODE_MODEL_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_ACP_WRITE_TIMEOUT_MS = 10_000;
const DEFAULT_ACP_COLD_START_CATALOG_RETRY_DELAY_MS = 800;
const ACP_RPC_TIMEOUT_MARKER = Symbol('acpRpcTimeout');
const ACP_MODEL_CATALOG_STDERR_TAIL_MAX_CHARS = 4096;
const ACP_MODEL_CATALOG_DETAIL_MAX_CHARS = 280;
const acpModelErrorCauses = new WeakMap<object, unknown>();

const GENERIC_UNAVAILABLE_MODEL_RE = /Selected .+ model is unavailable/i;
const BARE_UNAVAILABLE_MODEL_MSG_RE = /^(?:unknown model|unsupported model|model(?: [^\s]+)? not supported)$/i;
const BARE_UNAVAILABLE_MODEL_PREFIX_RE = /^(?:unknown model|unsupported model|model(?: [^\s]+)? not supported)(?:\s+|:\s*)/i;
const ACP_MODEL_CATALOG_SIGNAL_LINE_RE = /(?:\b(?:error|err|fatal|panic|crit(?:ical)?|warn(?:ing)?|exception|fail(?:ed|ure|s)?|timeout|timed out|deadline exceeded|context deadline|unreachable|refused|reset|aborted|denied|rejected|invalid|expired|revoked|unavailable|corrupt|mismatch|dial tcp|proxyconnect|econn(?:refused|reset|aborted)|etimedout|enotfound|eai_again|ehostunreach|enetunreach|no such host|bad certificate|unknown authority|unauthorized|forbidden|unauthenticated|bad gateway|service unavailable|gateway timeout|rate[- ]?limit(?:ed)?|too many requests|quota exceeded|401|403|429|50[0234])\b|\b(?:tls|ssl|x509|cert(?:ificate)?|handshake)\b.{0,30}\b(?:fail(?:ed|ure|s)?|error|err|timeout|timed out|expired|invalid|unknown|untrusted|mismatch|verify|rejected|refused|reset|bad|eof)\b|\bx509:|\bhttp\s*[45]\d{2}\b|\bstatus(?:\s+code)?\s*[=:]?\s*[45]\d{2}\b)/i;
const ACP_MODEL_CATALOG_NOISE_LINE_RE = /^(?:\[?(?:info|debug|trace|verbose)\]?(?:\s|:|$)|\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}\S*\s+\[?(?:info|debug|trace|verbose)\]?(?:\s|:|$)|I\d{4}\s+\d{2}:\d{2}:\d{2}\b|(?:\S+\s+){0,2}(?:level|severity)=(?:info|debug|trace|verbose)\b)/i;
const ACP_MODEL_CATALOG_JSON_NOISE_LEVEL_RE = /"(?:level|severity|lvl)"\s*:\s*"(?:info|debug|trace|verbose)"/i;
const ACP_MODEL_CATALOG_JSON_PUNCT_RE = /^[\s{}\[\],]+$/;
const ACP_MODEL_CATALOG_ORPHAN_JSON_LINE_RE = /^(?:[\s\]\},]+|"(?:\\.|[^"\\])*"\s*,?$|"(?:\\.|[^"\\])*"\s*:)/;
const ACP_URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi;
const ACP_AUTH_SCHEME_RE = /\b(Bearer|Basic|Digest)\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;)}]+)/gi;
const ACP_SENSITIVE_KEY_NAME_RE = /^(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|api[-_]?key|apiKey|access[-_]?token|accessToken|refresh[-_]?token|refreshToken|id[-_]?token|idToken|auth[-_]?token|authToken|session[-_]?token|sessionToken|client[-_]?secret|clientSecret|private[-_]?key|privateKey|proxy[-_]?password|proxyPassword|password|passwd|pwd|secret|token|credential|session[-_]?id|sessionId)$/i;
const ACP_SENSITIVE_HEADER_RE = /(^|[\s;,|])(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token)\s*:\s*[^\r\n]+/gi;
const ACP_SENSITIVE_KV_FIELD_RE = /(\b(?:api[-_]?key|apiKey|access[-_]?token|accessToken|refresh[-_]?token|refreshToken|id[-_]?token|idToken|auth[-_]?token|authToken|session[-_]?token|sessionToken|client[-_]?secret|clientSecret|private[-_]?key|privateKey|proxy[-_]?password|proxyPassword|password|passwd|pwd|secret|token|credential|cookie|set[-_]?cookie)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;}"']+)/gi;
const ACP_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ACP_PEM_BEGIN_RE = /---BEGIN\s+PRIVATE\s+KEY---/;
const ACP_PEM_END_RE = /---END\s+PRIVATE\s+KEY---/;
const ACP_MODEL_CATALOG_RPC_RESERVED_CHARS = 120;
const ACP_NOISE_LEVEL_NAMES = new Set(['info', 'debug', 'trace', 'verbose']);

function scanQuotedStringEnd(input: string, start: number, quote: '"' | "'"): number {
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return input.length;
}

function scanJsonValueEnd(input: string, start: number): number {
  const ch = input[start];
  if (ch === '"' || ch === "'") {
    return scanQuotedStringEnd(input, start, ch);
  }
  if (ch === '{' || ch === '[') {
    let depth = 1;
    let i = start + 1;
    while (i < input.length && depth > 0) {
      const curr = input[i]!;
      if (curr === '"' || curr === "'") {
        i = scanQuotedStringEnd(input, i, curr);
        continue;
      }
      if (curr === '{' || curr === '[') {
        depth += 1;
      } else if (curr === '}' || curr === ']') {
        depth -= 1;
      }
      i += 1;
    }
    return i;
  }
  let i = start;
  while (i < input.length) {
    const curr = input[i]!;
    if (curr === ',' || curr === '}' || curr === ']' || curr === '\n' || curr === '\r') break;
    i += 1;
  }
  return i;
}

/** Single-pass O(n) redactor for JSON sensitive keys, including multi-line nested arrays/objects and unclosed truncated containers. */
function redactSensitiveJsonValues(input: string): string {
  if (!input.includes('"') || !input.includes(':')) return input;
  let out = '';
  let lastEmit = 0;
  let i = 0;
  while (i < input.length) {
    if (input[i] !== '"') {
      i += 1;
      continue;
    }
    const keyEnd = scanQuotedStringEnd(input, i, '"');
    if (keyEnd > input.length || input[keyEnd - 1] !== '"') break;
    const keyText = input.slice(i + 1, keyEnd - 1);
    let cursor = keyEnd;
    while (cursor < input.length && (input[cursor] === ' ' || input[cursor] === '\t' || input[cursor] === '\r' || input[cursor] === '\n')) {
      cursor += 1;
    }
    if (cursor < input.length && input[cursor] === ':' && ACP_SENSITIVE_KEY_NAME_RE.test(keyText)) {
      let valStart = cursor + 1;
      while (valStart < input.length && (input[valStart] === ' ' || input[valStart] === '\t' || input[valStart] === '\r' || input[valStart] === '\n')) {
        valStart += 1;
      }
      const valEnd = valStart < input.length ? scanJsonValueEnd(input, valStart) : valStart;
      out += `${input.slice(lastEmit, cursor + 1)} [REDACTED]`;
      lastEmit = valEnd;
      i = valEnd;
      continue;
    }
    i = keyEnd;
  }
  if (lastEmit === 0) return input;
  return out + input.slice(lastEmit);
}

function stripOrphanTruncatedPemPrefix(raw: string): string {
  const endMatch = ACP_PEM_END_RE.exec(raw);
  if (!endMatch) return raw;
  const beforeEnd = raw.slice(0, endMatch.index);
  if (ACP_PEM_BEGIN_RE.test(beforeEnd)) return raw;
  return raw.slice(endMatch.index + endMatch[0].length);
}

function sanitizeModelCatalogDiagnosticText(raw: string): string {
  const withoutAnsi = stripAnsi(raw).replace(ACP_CONTROL_CHARS_RE, '');
  const withoutOrphanPem = stripOrphanTruncatedPemPrefix(withoutAnsi);
  const baseRedacted = scrubSensitiveQueryParams(redactSensitiveText(withoutOrphanPem));
  return redactSensitiveJsonValues(baseRedacted)
    .replace(ACP_URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(ACP_SENSITIVE_HEADER_RE, '$1$2: [REDACTED]')
    .replace(ACP_AUTH_SCHEME_RE, '$1 [REDACTED]')
    .replace(ACP_SENSITIVE_KV_FIELD_RE, '$1[REDACTED]');
}

function isRedactedDumpOnlyLine(line: string): boolean {
  if (!line.includes('[REDACTED')) return false;
  const remainder = line
    .replace(/\[REDACTED(?::[a-z0-9_]+)?\]/gi, '')
    .replace(/(?:"?[a-zA-Z0-9_-]+"?\s*[:=]\s*)/g, '')
    .replace(/[\s{}[\],;:"'`]+/g, '');
  return remainder.length === 0;
}

function isNoiseLogLine(line: string): boolean {
  if (ACP_MODEL_CATALOG_NOISE_LINE_RE.test(line)) return true;
  if (line.startsWith('{') && line.endsWith('}')) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        const rawLevel = parsed.level ?? parsed.severity ?? parsed.lvl;
        if (typeof rawLevel === 'string' && ACP_NOISE_LEVEL_NAMES.has(rawLevel.trim().toLowerCase())) {
          return true;
        }
      }
    } catch {
      // Fall through to substring check for partially redacted/non-strict JSON log lines.
    }
    if (ACP_MODEL_CATALOG_JSON_NOISE_LEVEL_RE.test(line)) return true;
  }
  return false;
}

function truncateDiagnosticDetail(text: string, maxChars = ACP_MODEL_CATALOG_DETAIL_MAX_CHARS): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  if (maxChars <= 3) return singleLine.slice(0, maxChars);
  return `${singleLine.slice(0, maxChars - 3).trimEnd()}...`;
}

function dropTruncatedJsonFragmentLines(rawLines: string[]): string[] {
  // 1. Track brace/bracket balance (ignoring strings) and drop everything up to and including
  //    the last JSON-shaped line whose unmatched '}' or ']' closes a container opened before the truncation window.
  let depth = 0;
  let lastUnmatchedCloseIdx = -1;
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
    const line = rawLines[lineIdx]!;
    if (!line) continue;
    const isJsonShapedLine = /^[\s{}[\],"]/.test(line);
    let lineWentNegative = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"' || ch === "'") {
        i = scanQuotedStringEnd(line, i, ch) - 1;
        continue;
      }
      if (ch === '{' || ch === '[') {
        depth += 1;
      } else if (ch === '}' || ch === ']') {
        if (depth === 0) {
          if (isJsonShapedLine) {
            lineWentNegative = true;
          }
        } else {
          depth -= 1;
        }
      }
    }
    if (lineWentNegative) {
      lastUnmatchedCloseIdx = lineIdx;
      depth = 0;
    }
  }
  const afterUnmatched = lastUnmatchedCloseIdx >= 0 ? rawLines.slice(lastUnmatchedCloseIdx + 1) : rawLines;
  // 2. Also drop any leading orphan JSON closers, quoted array elements, or bare object member lines
  //    whose parent key was truncated away (covers containers still unclosed at the end of the tail).
  let dropIdx = 0;
  while (dropIdx < afterUnmatched.length && (!afterUnmatched[dropIdx] || ACP_MODEL_CATALOG_ORPHAN_JSON_LINE_RE.test(afterUnmatched[dropIdx]!))) {
    dropIdx += 1;
  }
  return afterUnmatched.slice(dropIdx);
}

function pickModelCatalogStderrLine(stderrTail: string, stderrTruncated = false): string | undefined {
  if (!stderrTail.trim()) return undefined;
  let windowText = stderrTail;
  if (windowText.length > ACP_MODEL_CATALOG_STDERR_TAIL_MAX_CHARS) {
    windowText = windowText.slice(-ACP_MODEL_CATALOG_STDERR_TAIL_MAX_CHARS);
    stderrTruncated = true;
  }
  if (stderrTruncated) {
    const firstNewline = windowText.indexOf('\n');
    if (firstNewline === -1) {
      // Single unbroken line whose leading context was truncated; fail closed.
      return undefined;
    }
    windowText = windowText.slice(firstNewline + 1);
  }
  const sanitized = sanitizeModelCatalogDiagnosticText(windowText);
  let rawLines = sanitized.split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim());
  if (stderrTruncated) {
    rawLines = dropTruncatedJsonFragmentLines(rawLines);
  }
  const lines = rawLines.filter((line) => (
    line.length > 0
    && !ACP_MODEL_CATALOG_JSON_PUNCT_RE.test(line)
    && !GENERIC_UNAVAILABLE_MODEL_RE.test(line)
    && !isRedactedDumpOnlyLine(line)
  ));
  if (lines.length === 0) return undefined;
  // Tier 1: non-noise line with an explicit failure signal.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!isNoiseLogLine(line) && ACP_MODEL_CATALOG_SIGNAL_LINE_RE.test(line)) {
      return line;
    }
  }
  // Tier 2: non-noise line (ignore pure INFO/DEBUG/TRACE/verbose lines).
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!isNoiseLogLine(line)) {
      return line;
    }
  }
  // Tier 3: low-level log line only if it carries an explicit failure signal.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (ACP_MODEL_CATALOG_SIGNAL_LINE_RE.test(line)) {
      return line;
    }
  }
  return undefined;
}

function combineCatalogFailureParts(stderrLine: string, rpcError: string): string {
  const sep = '; ';
  const usable = ACP_MODEL_CATALOG_DETAIL_MAX_CHARS - sep.length;
  if (stderrLine.length + rpcError.length <= usable) {
    return `${stderrLine}${sep}${rpcError}`;
  }
  const reservedRpc = Math.min(rpcError.length, ACP_MODEL_CATALOG_RPC_RESERVED_CHARS);
  const stderrBudget = Math.max(40, usable - reservedRpc);
  const actualStderr = truncateDiagnosticDetail(stderrLine, stderrBudget);
  const rpcBudget = Math.max(40, usable - actualStderr.length);
  const actualRpc = truncateDiagnosticDetail(rpcError, rpcBudget);
  return truncateDiagnosticDetail(`${actualStderr}${sep}${actualRpc}`);
}

function extractRawCatalogErrorText(err: unknown): string | undefined {
  const underlying = err && typeof err === 'object' && acpModelErrorCauses.has(err)
    ? acpModelErrorCauses.get(err)
    : err;
  let raw = extractErrorMessage(underlying).trim();
  if (underlying && typeof underlying === 'object') {
    const data = (underlying as { data?: unknown }).data;
    if (data && typeof data === 'object') {
      const record = data as { message?: unknown; error?: unknown };
      const extra = typeof record.message === 'string'
        ? record.message.trim()
        : (typeof record.error === 'string' ? record.error.trim() : '');
      if (extra && !raw.includes(extra)) {
        raw = raw ? `${raw} ${extra}` : extra;
      }
    }
  }
  if (!raw) return undefined;
  const cleaned = truncateDiagnosticDetail(sanitizeModelCatalogDiagnosticText(raw));
  const withoutBarePrefix = cleaned.replace(BARE_UNAVAILABLE_MODEL_PREFIX_RE, '').trim();
  if (
    !cleaned
    || GENERIC_UNAVAILABLE_MODEL_RE.test(cleaned)
    || BARE_UNAVAILABLE_MODEL_MSG_RE.test(cleaned)
    || isRedactedDumpOnlyLine(cleaned)
    || (withoutBarePrefix !== cleaned && (!withoutBarePrefix || isRedactedDumpOnlyLine(withoutBarePrefix)))
  ) {
    return undefined;
  }
  return cleaned;
}

function formatModelCatalogFailureDetail(input: {
  stderrTail: string;
  stderrTruncated?: boolean;
  error: unknown;
  catalogInfo?: AcpCatalogLoadInfo;
}): { detail: string; specific: boolean } {
  const stderrLine = pickModelCatalogStderrLine(input.stderrTail, input.stderrTruncated);
  const rpcError = extractRawCatalogErrorText(input.error);
  if (stderrLine && rpcError) {
    if (stderrLine.includes(rpcError)) {
      return { detail: truncateDiagnosticDetail(stderrLine), specific: true };
    }
    if (rpcError.includes(stderrLine)) {
      return { detail: truncateDiagnosticDetail(rpcError), specific: true };
    }
    return { detail: combineCatalogFailureParts(stderrLine, rpcError), specific: true };
  }
  if (stderrLine) {
    return { detail: truncateDiagnosticDetail(stderrLine), specific: true };
  }
  if (rpcError) {
    return { detail: truncateDiagnosticDetail(rpcError), specific: true };
  }
  if (input.catalogInfo) {
    if (!input.catalogInfo.modelsPresent) {
      return { detail: `${input.catalogInfo.rpc} omitted models catalog`, specific: false };
    }
    if (input.catalogInfo.availableCount === 0) {
      return { detail: `${input.catalogInfo.rpc} returned no available models`, specific: false };
    }
    return { detail: `${input.catalogInfo.rpc} rejected model selection`, specific: false };
  }
  return { detail: 'no available models returned', specific: false };
}

export interface KimiSdkProviderOptions {
  cancelGraceMs?: number;
  sessionRpcTimeoutMs?: number;
  modeModelRpcTimeoutMs?: number;
  acpWriteTimeoutMs?: number;
  coldStartCatalogRetryDelayMs?: number;
}

function readAcpDelayOption(override: number | undefined, envKey: string, fallback: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    return Math.round(override);
  }
  const raw = process.env[envKey];
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return fallback;
}

function readAcpTimeoutOption(override: number | undefined, envKey: string, fallback: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.max(10, Math.round(override));
  }
  const raw = process.env[envKey];
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return Math.max(10, parsed);
  }
  return fallback;
}

export function resolveAcpSessionRpcTimeoutMs(
  override?: number,
  profileDefault = DEFAULT_ACP_SESSION_RPC_TIMEOUT_MS,
): number {
  return readAcpTimeoutOption(override, 'IMCODES_ACP_SESSION_RPC_TIMEOUT_MS', profileDefault);
}

function isAcpRpcTimeoutError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as Record<symbol, unknown>)[ACP_RPC_TIMEOUT_MARKER] === true);
}

interface MergedToolCall {
  toolCallId: string;
  title: string;
  kind?: string;
  status: string;
  content: ToolCallContent[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

type AcpPermissionOption = RequestPermissionRequest['options'][number];

export function normalizeAcpPermissionOptions(rawOptions: unknown): AcpPermissionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  return rawOptions.filter((opt): opt is AcpPermissionOption => (
    Boolean(opt)
    && typeof opt === 'object'
    && typeof (opt as { optionId?: unknown }).optionId === 'string'
    && (opt as { optionId: string }).optionId.trim().length > 0
  ));
}

export function selectAcpPermissionAllowOption(
  rawOptions: unknown,
  singleUseOnly: boolean,
): AcpPermissionOption | undefined {
  const options = normalizeAcpPermissionOptions(rawOptions);
  if (singleUseOnly) {
    // Explicit single-use only when guarded; never fall back to persistent allow or let optionId override contradictory kind.
    return options.find((opt) => opt.kind === 'allow_once')
      ?? options.find((opt) => opt.kind === undefined && opt.optionId === 'approve');
  }
  return options.find((opt) => opt.kind === 'allow_always' && opt.optionId === 'approve_for_session')
    ?? options.find((opt) => opt.kind === 'allow_always')
    ?? options.find((opt) => opt.kind === undefined && opt.optionId === 'approve_for_session')
    ?? options.find((opt) => opt.kind === 'allow_once')
    ?? options.find((opt) => opt.kind === undefined && opt.optionId === 'approve');
}

export function selectAcpPermissionDenyResponse(
  rawOptions: unknown,
): RequestPermissionResponse {
  const options = normalizeAcpPermissionOptions(rawOptions);
  const denyOpt = options.find((opt) => opt.kind === 'reject_once')
    ?? options.find((opt) => opt.kind === 'reject_always');
  return denyOpt
    ? { outcome: { outcome: 'selected', optionId: denyOpt.optionId } }
    : { outcome: { outcome: 'cancelled' } };
}

export function resolveAcpManualApprovalResponse(
  rawOptions: unknown,
  approved: boolean,
  singleUseOnly: boolean,
): RequestPermissionResponse {
  if (!approved) {
    return selectAcpPermissionDenyResponse(rawOptions);
  }
  const selected = selectAcpPermissionAllowOption(rawOptions, singleUseOnly);
  return selected
    ? { outcome: { outcome: 'selected', optionId: selected.optionId } }
    : { outcome: { outcome: 'cancelled' } };
}

export async function evaluateAcpToolExecutionGuard(opts: {
  guard: ToolExecutionGuard;
  participantTurnResolver?: (sessionId: string) => boolean;
  providerId: string;
  sessionKey: string;
  cwd?: string;
  params: RequestPermissionRequest;
}): Promise<{ allow: boolean }> {
  const toolName = opts.params.toolCall?.title || opts.params.toolCall?.kind || 'tool';
  try {
    const decision = await opts.guard(opts.sessionKey, {
      toolName,
      input: opts.params.toolCall?.rawInput ?? opts.params.toolCall,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.params.toolCall?.toolCallId ? { toolUseId: opts.params.toolCall.toolCallId } : {}),
    });
    return { allow: decision.allow };
  } catch (err) {
    if (opts.participantTurnResolver?.(opts.sessionKey) === true) {
      logger.warn(
        { provider: opts.providerId, sessionName: opts.sessionKey, err },
        'ACP permission guard failed during participant turn; failing closed',
      );
      return { allow: false };
    }
    logger.warn(
      { provider: opts.providerId, sessionName: opts.sessionKey, err },
      'ACP permission guard failed; continuing non-participant fallback',
    );
    return { allow: true };
  }
}

export class KimiSdkProvider implements TransportProvider {
  private readonly acpErrorPhases = new WeakMap<object, AcpErrorPhase>();
  readonly id: string;
  readonly connectionMode = CONNECTION_MODES.LOCAL_SDK;
  readonly sessionOwnership = SESSION_OWNERSHIP.SHARED;
  readonly capabilities: ProviderCapabilities;

  protected readonly profile: AcpCliProviderProfile;

  private config: ProviderConfig | null = null;
  private sessions = new Map<string, KimiSdkSessionState>();
  /** Reverse lookup so `sessionUpdate` notifications can find the right state
   *  by ACP sessionId (which we only learn after newSession/loadSession). */
  private acpToRoute = new Map<string, string>();
  private acpRouteOrder = new Map<string, string[]>();
  private deltaCallbacks: Array<(sessionId: string, delta: MessageDelta) => void> = [];
  private completeCallbacks: Array<(sessionId: string, message: AgentMessage) => void> = [];
  private errorCallbacks: Array<(sessionId: string, error: ProviderError) => void> = [];
  private toolCallCallbacks: Array<(sessionId: string, tool: ToolCallEvent) => void> = [];
  private sessionInfoCallbacks: Array<(sessionId: string, info: SessionInfoUpdate) => void> = [];
  private statusCallbacks: Array<(sessionId: string, status: ProviderStatusUpdate) => void> = [];
  private usageCallbacks = new Set<(sessionId: string, usage: ProviderUsageUpdate) => void>();
  private approvalCallbacks: Array<(sessionId: string, request: ApprovalRequest) => void> = [];
  private toolExecutionGuard?: ToolExecutionGuard;
  private participantTurnResolver?: (sessionId: string) => boolean;
  private pendingApprovals = new Map<string, {
    routeId: string;
    options: RequestPermissionRequest['options'];
    requireSingleUse: boolean;
    resolve: (response: RequestPermissionResponse) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  private child: ChildProcessWithoutNullStreams | null = null;
  protected connection: AcpClientConnection | null = null;
  private promptWriteQueues = new WeakMap<AcpClientConnection, Map<string, Array<{
    onResponseArrived: () => void;
    clearPending: () => void;
  }>> & {
    reserveSlot: (state: KimiSdkSessionState) => { waitForPrior?: Promise<void>; release: () => void };
  }>();
  private pendingUpdateSlots = new WeakMap<object, { waitForPrior?: Promise<void>; release: () => void }>();
  /** Resolves once `initialize` has completed so subsequent RPCs can proceed. */
  private initPromise: Promise<void> | null = null;
  /** Models returned by the first ACP `newSession` call, cached for the
   *  lifetime of this provider connection. Populated on first session create. */
  private cachedModels: Array<{ id: string; name?: string }> | null = null;
  private cachedDefaultModel: string | null = null;
  /** Negotiated ACP support for durable `session/list` discovery. */
  private sessionListSupported = false;
  /** Negotiated ACP support for `_meta.antigravity.systemPrompt.append`. */
  private systemPromptMetaAppendSupported = false;
  /** Bounded stderr tail from the active shared ACP child process. */
  private sharedStderrTail = '';
  private sharedStderrTruncated = false;
  private isDisconnecting = false;
  private sharedConnectInFlight: Promise<void> | null = null;
  private sharedRecycleInFlight: Promise<void> | null = null;
  private pendingSharedRecycle = false;
  /** Preserves `'auth_refreshed'` intent across deferred shared recycles so
   *  never-succeeded pre-login `acpSessionId`s are still cleared once drained. */
  private pendingSharedAuthReset = false;
  /** Set when the active shared ACP connection observes AUTH_FAILED (e.g. from
   *  an asynchronous model switch) so no new prompt or busy append is dispatched
   *  onto the poisoned connection before login/retry recycles it. */
  private sharedAuthFailedError: ProviderError | null = null;
  private sharedAuthFailedConnection: AcpClientConnection | null = null;
  private sharedAuthFailedServerToken: object | null = null;
  private sharedExecutableFingerprint: AcpExecutableFingerprint | null = null;
  private sharedSpawnedCwd?: string;
  private sharedHasStartedOnce = false;
  private readonly sharedSessionReadyInFlight = new Set<string>();
  private readonly sharedSessionReadyAttempts = new Map<string, Set<object>>();
  private idleHibernateTimer: ReturnType<typeof setTimeout> | null = null;
  private idleSweepInFlight: Promise<void> | null = null;
  private modelProbeInFlight: Promise<void> | null = null;
  private activeModelProbeTransport: IsolatedAcpTransport | null = null;
  private activeModelProbeEpoch = -1;
  private modelCacheEpoch = 0;

  private readonly acpTimeoutOptions: KimiSdkProviderOptions;

  constructor(profile: AcpCliProviderProfile = KIMI_PROFILE, options: KimiSdkProviderOptions = {}) {
    this.profile = profile;
    this.acpTimeoutOptions = options;
    this.id = profile.id;
    this.capabilities = {
      streaming: true,
      toolCalling: true,
      approval: true,
      sessionRestore: true,
      multiTurn: true,
      attachments: profile.resourceLinkAttachments === true,
      reasoningEffort: false,
      contextSupport: 'degraded-message-side-context-mapping',
      backgroundSubagentWake: profile.id === AGY_SDK_PROVIDER_ID ? BACKGROUND_SUBAGENT_WAKE_MODES.NATIVE : profile.runtimeSubagent
        ? BACKGROUND_SUBAGENT_WAKE_MODES.RUNTIME
        : BACKGROUND_SUBAGENT_WAKE_MODES.UNSUPPORTED,
      // ACP exposes no per-call veto and no per-session disable for the
      // agent's native sub-agents (Kimi, Hermes, Grok, CodeBuddy): these
      // runtimes cannot send or receive supervised work.
      nativeAgentAdmission: NATIVE_AGENT_ADMISSION_MODES.UNENFORCEABLE,
      compact: profile.compact,
    };
  }

  getCachedModels(): ProviderModelList | null {
    return this.cachedModels?.length ? {
      models: this.cachedModels,
      ...(this.cachedDefaultModel ? { defaultModel: this.cachedDefaultModel } : {}),
      isAuthenticated: true,
    } : null;
  }

  protected getMultiplexedTransport(): MultiplexedAcpServerHooks | null {
    return null;
  }

  private isMultiplexedActive(): boolean {
    const mux = this.getMultiplexedTransport();
    return Boolean(this.profile.multiplexedSessionTransport && mux && !mux.getFallbackActive());
  }

  protected resolveAcpExecutableForHost(config: ProviderConfig, options?: { refresh?: boolean }) {
    return this.resolveAcpExecutable(config, options);
  }

  protected captureExecutableFingerprintForHost(executable: string, firstArg?: string): AcpExecutableFingerprint | null {
    return captureExecutableFingerprint(executable, firstArg);
  }

  protected hasExecutableFingerprintChangedForHost(prev: AcpExecutableFingerprint | null | undefined): boolean {
    return this.hasExecutableFingerprintChanged(prev);
  }

  protected resolveAcpSpawnCwdForHost(cwd?: string): string | undefined {
    return resolveAcpSpawnCwd(cwd);
  }

  protected resolveEffectiveEnvForHost(config: ProviderConfig): NodeJS.ProcessEnv {
    const env = this.resolveEffectiveEnv(undefined, { config, isolated: false });
    if (process.platform !== 'win32') {
      const envHome = typeof env.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : undefined;
      env.PATH = normalizeAcpPosixPath(typeof env.PATH === 'string' ? env.PATH : undefined, envHome);
    }
    return env;
  }

  async connect(config: ProviderConfig): Promise<void> {
    if (this.profile.perSessionTransport) {
      this.config = config;
      logger.info({ provider: this.id }, `${this.profile.displayName} SDK provider connected lazily (per-session ACP)`);
      return;
    }
    if (this.id === AGY_SDK_PROVIDER_ID && inIncognitoContext()) {
      // Never spawn a shared process against real HOME while launching an incognito session.
      this.config = config;
      logger.info({ provider: this.id }, `${this.profile.displayName} SDK provider connected lazily for incognito session`);
      return;
    }
    if (this.isMultiplexedActive()) {
      const mux = this.getMultiplexedTransport()!;
      const ok = await mux.ensureServer(config);
      if (ok) {
        this.config = config;
        this.sharedHasStartedOnce = true;
        logger.info({ provider: this.id }, `${this.profile.displayName} SDK provider connected via multiplexed ACP`);
        return;
      }
      // Binary does not support multiplexed transport; fall through cleanly to shared stdio.
    }
    await this.startAcpServer(config);
    this.config = config;
    logger.info({ provider: this.id }, `${this.profile.displayName} SDK provider connected via ACP`);
  }

  private async ensureSharedAcpConnected(): Promise<void> {
    if (this.profile.perSessionTransport) return;
    if (this.sharedRecycleInFlight) {
      await this.sharedRecycleInFlight.catch(() => {});
    }
    if (!this.config || this.isDisconnecting) return;
    if (this.isMultiplexedActive()) {
      const mux = this.getMultiplexedTransport()!;
      if (mux.isServerAlive()) return;
      const inflight = this.sharedConnectInFlight ??= (async () => {
        const ok = await mux.ensureServer(this.config!, { refreshExecutable: this.sharedHasStartedOnce });
        if (ok) {
          this.sharedHasStartedOnce = true;
          return;
        }
        await this.startAcpServer(this.config!, undefined, { refreshExecutable: this.sharedHasStartedOnce });
      })().finally(() => {
        if (this.sharedConnectInFlight === inflight) this.sharedConnectInFlight = null;
      });
      await inflight;
      return;
    }
    if (this.connection) return;
    const inflight = this.sharedConnectInFlight ??= this.startAcpServer(this.config, undefined, {
      refreshExecutable: this.sharedHasStartedOnce,
    }).finally(() => {
      if (this.sharedConnectInFlight === inflight) this.sharedConnectInFlight = null;
    });
    await inflight;
  }

  private usesIsolatedTransport(state: KimiSdkSessionState): boolean {
    return Boolean(state.incognito || this.profile.perSessionTransport || this.isMultiplexedActive());
  }

  private connectionForState(state: KimiSdkSessionState): AcpClientConnection | null {
    return this.usesIsolatedTransport(state) ? (state.isolatedTransport?.connection ?? null) : this.connection;
  }

  private getActiveAuthFailedError(
    state: KimiSdkSessionState,
    connection: AcpClientConnection | null,
  ): ProviderError | null {
    if (state.incognito || !connection) return null;
    if (this.isMultiplexedActive()) {
      const token = state.isolatedTransport?.multiplexedServerToken;
      return state.isolatedTransport?.connection === connection
        && token
        && token === this.sharedAuthFailedServerToken
        ? this.sharedAuthFailedError
        : null;
    }
    if (this.usesIsolatedTransport(state)) {
      return state.isolatedTransport?.connection === connection
        ? (state.isolatedTransport.authFailedError ?? null)
        : null;
    }
    return this.sharedAuthFailedConnection === connection
      ? this.sharedAuthFailedError
      : null;
  }

  private initPromiseForState(state: KimiSdkSessionState): Promise<void> | null {
    return this.usesIsolatedTransport(state) ? (state.isolatedTransport?.initPromise ?? null) : this.initPromise;
  }

  private supportsSystemPromptMetaForState(state: KimiSdkSessionState): boolean {
    return this.usesIsolatedTransport(state)
      ? Boolean(state.isolatedTransport?.systemPromptMetaAppendSupported)
      : this.systemPromptMetaAppendSupported;
  }

  private async teardownIsolatedTransportSlot(transport: IsolatedAcpTransport): Promise<void> {
    const isolatedChild = transport.child;
    const multiplexedHandle = transport.multiplexedHandle;
    transport.child = null;
    transport.connection = null;
    transport.initPromise = null;
    transport.sessionListSupported = false;
    transport.systemPromptMetaAppendSupported = false;
    transport.multiplexedHandle = undefined;
    transport.multiplexedServerToken = undefined;

    if (multiplexedHandle) {
      // Multiplexed sessions share one backing server OS process: closing a
      // session must send DELETE /api/v1/acp ONLY and never kill the server.
      await multiplexedHandle.close().catch(() => {});
      if (transport.incognitoEnv) {
        await transport.incognitoEnv.cleanup();
        transport.incognitoEnv = undefined;
      }
      return;
    }

    if (isolatedChild) {
      // Call killProcessTree even when the root ACP child already exited: same-group
      // descendants/native workers can outlive the exited leader and must be reaped
      // before deleting incognitoEnv.homeDir or hibernating a per-session process.
      const alive = isolatedChild.exitCode === null && isolatedChild.signalCode === null;
      const exitPromise = alive ? once(isolatedChild, 'exit').catch(() => {}) : null;
      if (alive) {
        try { isolatedChild.stdin?.end(); } catch { /* noop */ }
      }
      await killProcessTree(isolatedChild, { ownsProcessGroup: true, gracefulMs: 200 });
      if (exitPromise && isolatedChild.exitCode === null && isolatedChild.signalCode === null) {
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 500)),
        ]);
      }
    }
    if (transport.incognitoEnv) {
      await transport.incognitoEnv.cleanup();
      transport.incognitoEnv = undefined;
    }
  }

  private async disposeIsolatedSession(
    state: KimiSdkSessionState,
    opts?: { removeSession?: boolean; bestEffortCloseSession?: boolean; preserveResumeId?: boolean; hibernationReason?: string },
  ): Promise<void> {
    if (state.isolatedDisposeInFlight) {
      await state.isolatedDisposeInFlight;
      if (opts?.removeSession && this.sessions.get(state.routeId) === state) {
        this.sessions.delete(state.routeId);
      }
      return;
    }
    const run = (async () => {
      this.clearCancelGraceTimer(state);
      if (opts?.removeSession) state.cancelled = true;
      state.coldStartRetryWake?.();
      state.coldStartRetryWake = undefined;
      this.interruptAndCloseAgyBridges(state.routeId, state);
      if (state.incognito) state.disposed = true;
      const transport = state.isolatedTransport;
      const acpSessionId = state.acpSessionId;
      const connection = transport?.connection ?? null;
      const activeChild = transport?.child ?? null;

      if (
        opts?.bestEffortCloseSession
        && acpSessionId
        && state.loaded
        && connection
        && activeChild
        && activeChild.exitCode === null
        && !activeChild.killed
      ) {
        const closer = connection.closeSession;
        if (typeof closer === 'function') {
          await Promise.race([
            closer.call(connection, { sessionId: acpSessionId }).catch(() => {}),
            new Promise<void>((resolve) => setTimeout(resolve, 500)),
          ]);
        }
      }

      if (!opts?.preserveResumeId) {
        if (acpSessionId) this.releaseAcpRoute(acpSessionId, state.routeId);
        state.acpSessionId = undefined;
        state.agyTerminalBackgroundTaskIds?.clear();
      }
      state.loaded = false;
      state.sessionModelCatalogLoaded = false;
      state.lastCatalogLoadInfo = undefined;
      state.modeApplied = false;
      state.confirmedModel = undefined;
      state.modelApplyRequest = undefined;
      state.sessionSystemTextInjected = undefined;
      state.sessionSystemTextMetaDelivered = undefined;
      state.agySlotBIdentityOverride = undefined;
      state.agyContextUsageMetaSeeded = undefined;
      clearAgyStreamTimeoutState(state);
      state.lastThoughtAt = undefined;
      state.hibernatedByImcodes = opts?.hibernationReason
        ? { reason: opts.hibernationReason, at: Date.now() }
        : undefined;
      if (opts?.removeSession && this.sessions.get(state.routeId) === state) {
        this.sessions.delete(state.routeId);
      }

      if (!transport) return;
      state.isolatedTransport = undefined;
      await this.teardownIsolatedTransportSlot(transport);
    })();
    state.isolatedDisposeInFlight = run;
    try {
      await run;
    } finally {
      if (state.isolatedDisposeInFlight === run) {
        state.isolatedDisposeInFlight = undefined;
      }
    }
  }

  getMemoryMcpStatus(): MemoryMcpProviderStatusView {
    const hasIsolated = [...this.sessions.values()].some((s) => Boolean(this.usesIsolatedTransport(s) && s.isolatedTransport?.connection));
    const ready = Boolean(this.config && (this.profile.perSessionTransport || this.isMultiplexedActive() || this.connection || hasIsolated));
    return {
      providerId: this.id,
      status: ready ? MEMORY_MCP_STATUS.READY : MEMORY_MCP_STATUS.UNKNOWN,
      connected: ready,
      degradedReasons: [],
    };
  }

  getSessionDiagnostics(sessionId: string): Record<string, unknown> | null {
    const state = this.sessions.get(sessionId);
    if (!state) return null;
    const activeReason = state.promptInFlight
      ? 'prompt'
      : state.replaying
        ? 'history-replay'
        : null;
    return {
      provider: this.id,
      routeId: state.routeId,
      active: activeReason !== null,
      activeReason,
      acpSessionId: state.acpSessionId ?? null,
      loaded: state.loaded,
      modeApplied: state.modeApplied,
      promptInFlight: state.promptInFlight,
      replaying: state.replaying,
      cancelled: state.cancelled,
      currentMessageId: state.currentMessageId,
      currentTextLength: state.currentText.length,
      toolCallCount: state.toolCalls.size,
      emittedToolSignatureCount: state.emittedToolSignatures.size,
      sessionSystemTextInjected: Boolean(state.sessionSystemTextInjected),
      lastTurnUsagePresent: Boolean(state.lastTurnUsage),
      ...(this.id === AGY_SDK_PROVIDER_ID && (state.agyStreamTimeoutCount ?? 0) > 0 ? {
        lastStreamTimeoutAt: state.agyStreamTimeoutAt ?? null,
        streamTimeoutCount: state.agyStreamTimeoutCount,
      } : {}),
      ...(this.id === AGY_SDK_PROVIDER_ID && (state.agyRetryableErrorCount ?? 0) > 0 ? {
        lastRetryableErrorAt: state.agyRetryableErrorAt ?? null,
        retryableErrorCount: state.agyRetryableErrorCount,
      } : {}),
    };
  }

  hasPendingQuestion(sessionId: string): boolean {
    if (this.id !== AGY_SDK_PROVIDER_ID) return false;
    const state = this.sessions.get(sessionId);
    if (!state || state.cancelled || state.stoppedByCancel || state.disposed) return false;
    return Boolean(state.agyPendingNativeQuestion);
  }

  getActiveWorkSnapshot(sessionId: string, options?: ProviderActiveWorkSnapshotOptions): ProviderActiveWorkSnapshot | null {
    const state = this.sessions.get(sessionId);
    if (!state) return null;
    const nowMs = Date.now();
    if (
      this.id === AGY_SDK_PROVIDER_ID
      && state.agyReactive
      && !state.promptInFlight
    ) {
      const reactiveActivityAt = state.agyReactiveLastActivityAt ?? state.agyReactiveSinceMs ?? state.lastActivityAt ?? 0;
      if (nowMs - reactiveActivityAt >= AGY_STALE_REACTIVE_SILENCE_MS) {
        setAgyReactive(state, false);
        this.syncAgyStatusAfterTurn(sessionId, state);
        this.scheduleDeferredSharedRecycleIfDrained();
      }
    }
    const pendingApprovalCount = [...this.pendingApprovals.values()]
      .filter((approval) => approval.routeId === sessionId).length;
    const backgroundTaskCount = this.id === AGY_SDK_PROVIDER_ID
      ? (state.agyBackgroundTasks?.size ?? 0)
      : 0;
    const reactiveWorkCount = this.id === AGY_SDK_PROVIDER_ID && state.agyReactive && !state.promptInFlight
      ? 1
      : 0;
    const backgroundStatusCount = backgroundTaskCount + reactiveWorkCount;
    const lastBackgroundProgressAt = this.id === AGY_SDK_PROVIDER_ID && backgroundTaskCount > 0
      ? (
          options?.sampleBackgroundProgress
            ? resolveAgyBackgroundTasksProgressAt(state.agyBackgroundTasks, nowMs)
            : readCachedAgyBackgroundTasksProgressAt(state.agyBackgroundTasks)
        )
      : undefined;
    const acpActiveToolCount = [...state.toolCalls.values()]
      .filter((tool) => tool.status === 'pending' || tool.status === 'in_progress').length;
    const hasNativeRunningTool = this.id === AGY_SDK_PROVIDER_ID
      && state.promptInFlight
      && (state.agyNativeToolOrder?.some((entry) => !entry.acpSettled && !isAgyInteractiveToolCall(entry.name, entry.input)) ?? false);
    const activeToolCount = hasNativeRunningTool ? Math.max(acpActiveToolCount, 1) : acpActiveToolCount;
    const orphanToolCount = !state.promptInFlight && !state.replaying && pendingApprovalCount === 0
      ? acpActiveToolCount
      : 0;
    const activeWorkCount = Number(state.promptInFlight) + Number(state.replaying) + pendingApprovalCount + backgroundStatusCount + orphanToolCount;
    const busyReasons: ProviderActiveWorkSnapshot['busyReasons'] = [];
    if (state.promptInFlight || pendingApprovalCount > 0 || reactiveWorkCount > 0) busyReasons.push('provider_wait');
    if (state.replaying) busyReasons.push('provider_session_binding');
    if (activeToolCount > 0) busyReasons.push('open_tool_call');
    if (backgroundTaskCount > 0) busyReasons.push('background_monitor');
    const hasStreamTimeout = this.id === AGY_SDK_PROVIDER_ID
      && state.promptInFlight
      && (state.agyStreamTimeoutCount ?? 0) > 0
      && state.agyStreamTimeoutAt !== undefined;
    const hasRetryableError = this.id === AGY_SDK_PROVIDER_ID
      && state.promptInFlight
      && (state.agyRetryableErrorCount ?? 0) > 0
      && state.agyRetryableErrorAt !== undefined;
    return {
      status: 'current',
      activeWorkCount,
      ...(this.id === AGY_SDK_PROVIDER_ID ? {
        backgroundWorkCount: backgroundStatusCount,
        ...(backgroundStatusCount > 0 ? { backgroundSessionStatus: 'running' as const } : {}),
        ...(lastBackgroundProgressAt !== undefined ? { lastBackgroundProgressAt } : {}),
        ...(hasStreamTimeout ? {
          lastStreamTimeoutAt: state.agyStreamTimeoutAt,
          streamTimeoutCount: state.agyStreamTimeoutCount,
        } : {}),
        ...(hasRetryableError ? {
          lastRetryableErrorAt: state.agyRetryableErrorAt,
          retryableErrorCount: state.agyRetryableErrorCount,
        } : {}),
      } : {}),
      ...(state.promptInFlight && state.lastThoughtAt !== undefined ? { lastThinkingAt: state.lastThoughtAt } : {}),
      activeToolCount,
      busyReasons,
      providerDiagnosticGeneration: state.acpSessionId ?? null,
      updatedAt: nowMs,
    };
  }

  async disconnect(): Promise<void> {
    this.isDisconnecting = true;
    if (this.idleHibernateTimer) {
      clearTimeout(this.idleHibernateTimer);
      this.idleHibernateTimer = null;
    }
    try {
      await this.idleSweepInFlight?.catch(() => {});
      await this.sharedRecycleInFlight?.catch(() => {});
      await this.sharedConnectInFlight?.catch(() => {});
      this.cancelPendingApprovals();
      const states = [...this.sessions.values()];
      for (const state of states) {
        state.cancelled = true;
        state.lastThoughtAt = undefined;
        state.coldStartRetryWake?.();
        this.clearCancelGraceTimer(state);
        this.interruptAndCloseAgyBridges(state.routeId, state);
      }
      const probeTransport = this.activeModelProbeTransport;
      this.activeModelProbeTransport = null;
      this.modelCacheEpoch += 1;
      const mux = this.getMultiplexedTransport();
      await Promise.all([
        this.teardownChild(),
        probeTransport ? this.teardownIsolatedTransportSlot(probeTransport) : Promise.resolve(),
        ...states.map((state) => this.disposeIsolatedSession(state, { removeSession: true })),
        mux ? mux.teardownServer().catch(() => {}) : Promise.resolve(),
      ]);
      await this.modelProbeInFlight?.catch(() => {});
      this.acpToRoute.clear();
      this.acpRouteOrder.clear();
      this.sessions.clear();
      this.config = null;
      this.initPromise = null;
      this.sharedConnectInFlight = null;
      this.sharedRecycleInFlight = null;
      this.pendingSharedRecycle = false;
      this.pendingSharedAuthReset = false;
      this.sharedAuthFailedError = null;
      this.sharedAuthFailedConnection = null;
      this.sharedAuthFailedServerToken = null;
      this.sharedExecutableFingerprint = null;
      this.sharedSpawnedCwd = undefined;
      this.sharedHasStartedOnce = false;
      this.sharedSessionReadyInFlight.clear();
      this.sharedSessionReadyAttempts.clear();
      this.cachedModels = null;
      this.cachedDefaultModel = null;
      this.sessionListSupported = false;
      this.systemPromptMetaAppendSupported = false;
    } finally {
      this.isDisconnecting = false;
    }
  }

  private async recycleUnsucceededIncognitoTransport(state: KimiSdkSessionState): Promise<void> {
    if (!state.incognito || state.hasSuccessfulTurn || state.disposed) return;
    const transport = state.isolatedTransport;
    if (state.acpSessionId) {
      this.releaseAcpRoute(state.acpSessionId, state.routeId);
      state.acpSessionId = undefined;
    }
    state.loaded = false;
    state.sessionModelCatalogLoaded = false;
    state.lastCatalogLoadInfo = undefined;
    state.modeApplied = false;
    state.confirmedModel = undefined;
    state.modelApplyRequest = undefined;
    state.sessionSystemTextInjected = undefined;
    state.sessionSystemTextMetaDelivered = undefined;
    state.agySlotBIdentityOverride = undefined;
    state.agyContextUsageMetaSeeded = undefined;
    if (!transport) return;
    state.isolatedTransport = {
      child: null,
      connection: null,
      initPromise: null,
      sessionListSupported: false,
      systemPromptMetaAppendSupported: false,
      stderrTail: '',
      stderrTruncated: false,
      sourceHome: transport.sourceHome,
    };
    await this.teardownIsolatedTransportSlot(transport);
  }

  private async recycleIsolatedSessionForAuth(state: KimiSdkSessionState): Promise<void> {
    if (state.incognito) {
      // Established incognito sessions cannot resume history across isolated
      // environments; keep their live process untouched. Only never-succeeded
      // pre-login incognito sessions recycle their transport slot without
      // setting `disposed = true` so the route remains usable.
      if (state.hasSuccessfulTurn) return;
      await this.recycleUnsucceededIncognitoTransport(state);
      return;
    }
    await this.disposeIsolatedSession(state, {
      preserveResumeId: Boolean(state.hasSuccessfulTurn),
      removeSession: false,
    });
  }

  private maybeDrainPendingAuthRecycle(routeId: string, state: KimiSdkSessionState): void {
    if (
      !this.profile.perSessionTransport
      || !state.pendingAuthRecycle
      || this.isDisconnecting
      || this.sessions.get(routeId) !== state
      || this.isSessionBusy(routeId, state)
    ) {
      return;
    }
    state.pendingAuthRecycle = false;
    void this.recycleIsolatedSessionForAuth(state).catch((err) => {
      logger.warn({ provider: this.id, routeId, ...this.errorLogFields(err) }, `${this.profile.displayName} deferred isolated auth recycle failed`);
    });
  }

  async refreshAuthAfterLogin(_options?: { source?: 'login' | 'retry' }): Promise<void> {
    this.modelCacheEpoch += 1;
    this.cachedModels = null;
    this.cachedDefaultModel = null;
    if (this.isDisconnecting || !this.config) return;
    if (!this.profile.perSessionTransport) {
      if (this.hasActiveSharedSessionWork()) {
        this.pendingSharedRecycle = true;
        this.pendingSharedAuthReset = true;
        this.scheduleDeferredSharedRecycleIfDrained();
        return;
      }
      await this.recycleSharedAcpServer('auth_refreshed');
      return;
    }
    const idleResets: Array<Promise<void>> = [];
    for (const [routeId, state] of this.sessions.entries()) {
      if (this.isSessionBusy(routeId, state)) {
        // Never interrupt active turns, background tasks, reactive wakes,
        // pending approvals, or open tool calls.
        if (!state.incognito || !state.hasSuccessfulTurn) {
          state.pendingAuthRecycle = true;
        }
        continue;
      }
      state.pendingAuthRecycle = false;
      if (state.incognito && state.hasSuccessfulTurn) {
        continue;
      }
      const hasLiveOrStaleState = state.loaded
        || Boolean(state.isolatedTransport?.connection)
        || Boolean(state.isolatedTransport?.child)
        || Boolean(state.acpSessionId && !state.hasSuccessfulTurn);
      if (hasLiveOrStaleState) {
        idleResets.push(this.recycleIsolatedSessionForAuth(state));
      }
    }
    if (idleResets.length > 0) {
      const results = await Promise.allSettled(idleResets);
      const firstRejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (firstRejected) throw firstRejected.reason;
    }
  }

  async createSession(config: SessionConfig): Promise<string> {
    const routeId = config.bindExistingKey ?? config.sessionKey;
    const prior = this.sessions.get(routeId);
    const existing = config.fresh ? undefined : prior;
    const incognito = config.incognito === true || existing?.incognito === true;
    if (incognito && this.id !== AGY_SDK_PROVIDER_ID) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONFIG_ERROR, `${this.profile.displayName} does not support incognito sessions.`, false);
    }
    if (incognito && config.resumeId) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Incognito conversation cannot be resumed; start a fresh session.', false);
    }
    if (incognito && !config.fresh && (prior?.acpSessionId || prior?.disposed)) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Incognito conversation ended; start a new session instead of resuming history.', false);
    }
    const shouldDisposePrior = Boolean(
      prior && (
        (prior.incognito && (config.fresh || !incognito || prior.disposed))
        || (this.profile.perSessionTransport && config.fresh && prior.isolatedTransport)
        || (this.isMultiplexedActive() && Boolean(prior.isolatedTransport))
      ),
    );
    if (prior) {
      this.interruptAndCloseAgyBridges(prior.routeId, prior);
      if (shouldDisposePrior || config.fresh) {
        prior.cancelled = true;
      }
    }
    setSessionIncognito(routeId, incognito);
    if (config.sessionName && config.sessionName !== routeId) {
      setSessionIncognito(config.sessionName, incognito);
    }
    const explicitAgentId = typeof config.agentId === 'string' && config.agentId.trim()
      ? config.agentId.trim()
      : undefined;
    const inheritedModel = existing?.model;
    const profileDefaultModel = !explicitAgentId && !inheritedModel
      && (!config.resumeId || this.profile.strictModelSelection)
      ? this.profile.defaultModel
      : undefined;
    const baseSourceHome = incognito
      ? (existing?.isolatedTransport?.sourceHome ?? resolveAgySourceHome(config.env, this.config?.env as Record<string, string> | undefined))
      : undefined;
    const sessionSkipPermissions = (config as { dangerouslySkipPermissions?: unknown }).dangerouslySkipPermissions;
    const state: KimiSdkSessionState = {
      routeId,
      sessionName: config.sessionName ?? existing?.sessionName,
      projectName: config.projectName ?? existing?.projectName,
      serverId: config.serverId ?? existing?.serverId,
      cwd: normalizeTransportCwd(config.cwd) ?? existing?.cwd ?? resolveDefaultAcpCwd(),
      env: config.env ?? existing?.env,
      dangerouslySkipPermissions: typeof sessionSkipPermissions === 'boolean'
        ? sessionSkipPermissions
        : existing?.dangerouslySkipPermissions,
      contextNamespace: config.contextNamespace ?? existing?.contextNamespace,
      model: explicitAgentId ?? inheritedModel ?? profileDefaultModel,
      modelIsDefault: !explicitAgentId && (inheritedModel ? existing?.modelIsDefault : !!profileDefaultModel),
      confirmedModel: undefined,
      modelRevision: 0,
      sessionLoadEpoch: 0,
      modelApplyRequest: undefined,
      beforeNativeSessionStart: config.beforeNativeSessionStart ?? existing?.beforeNativeSessionStart,
      acpSessionId: config.resumeId ?? existing?.acpSessionId,
      hasSuccessfulTurn: Boolean(config.resumeId || existing?.hasSuccessfulTurn),
      loaded: false,
      sessionModelCatalogLoaded: (!config.fresh && existing?.isolatedTransport)
        ? Boolean(existing.sessionModelCatalogLoaded)
        : false,
      lastCatalogLoadInfo: (!config.fresh && existing?.isolatedTransport)
        ? existing.lastCatalogLoadInfo
        : undefined,
      modeApplied: false,
      promptInFlight: false,
      promptSubmittedGeneration: null,
      activePromptAdmissions: existing?.activePromptAdmissions ?? new Map(),
      turnGeneration: existing?.turnGeneration ?? 0,
      settledGeneration: existing?.settledGeneration ?? 0,
      // A new initializer is a new authority even for the same route. Do not
      // inherit the old owner's unresolved RPC generations into its successor.
      activePromptGenerations: this.profile.steeringPrompts ? new Set() : existing?.activePromptGenerations ?? new Set(),
      replaying: false,
      cancelled: false,
      currentMessageId: null,
      currentText: '',
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
      lastStatusSignature: null,
      lastActivityAt: Date.now(),
      sessionSystemTextInjected: existing?.sessionSystemTextInjected,
      sessionSystemTextMetaDelivered: existing?.sessionSystemTextMetaDelivered,
      agySlotBIdentityOverride: (
        this.profile.perSessionTransport
        && !config.fresh
        && !shouldDisposePrior
        && Boolean(existing?.isolatedTransport?.connection)
        && existing?.acpSessionId === (config.resumeId ?? existing?.acpSessionId)
      )
        ? existing?.agySlotBIdentityOverride
        : undefined,
      agyForeground: this.id === AGY_SDK_PROVIDER_ID && existing?.acpSessionId === (config.resumeId ?? existing?.acpSessionId) && existing?.agyForeground?.authoritative
        ? Object.assign(new AgyForegroundOwnership(),{authoritative:true}) : undefined,
      ...(incognito ? {
        incognito: true,
        isolatedTransport: existing?.isolatedTransport ?? {
          child: null,
          connection: null,
          initPromise: null,
          sessionListSupported: false,
          systemPromptMetaAppendSupported: false,
          stderrTail: '',
          stderrTruncated: false,
          sourceHome: baseSourceHome,
        },
      } : this.profile.perSessionTransport && !config.fresh && existing?.isolatedTransport ? {
        isolatedTransport: existing.isolatedTransport,
      } : {}),
    };
    if (prior?.acpSessionId && prior.acpSessionId !== state.acpSessionId) {
      this.releaseAcpRoute(prior.acpSessionId, routeId);
    }
    this.sessions.set(routeId, state);
    if (prior) {
      // Unconditionally wake any sleeping cold-start retry on the superseded state
      // after publishing `state` so the old ready loop observes ownership loss at once
      // even when its isolatedTransport was already cleared before retry.
      prior.coldStartRetryWake?.();
      prior.coldStartRetryWake = undefined;
    }
    if (state.acpSessionId) {
      this.registerAcpRoute(state.acpSessionId, routeId);
      this.emitSessionInfo(routeId, { resumeId: state.acpSessionId });
    }
    if (shouldDisposePrior && prior) {
      const preserveResumeId = Boolean(
        !prior.incognito
        && !config.fresh
        && prior.acpSessionId
        && prior.acpSessionId === state.acpSessionId,
      );
      await this.disposeIsolatedSession(
        prior,
        prior.incognito ? undefined : { bestEffortCloseSession: !preserveResumeId, preserveResumeId },
      );
    }
    return routeId;
  }

  async endSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.cancelled = true;
    state.lastThoughtAt = undefined;
    state.coldStartRetryWake?.();
    this.clearCancelGraceTimer(state);
    this.cancelPendingApprovals(sessionId);
    if (this.usesIsolatedTransport(state)) {
      await this.disposeIsolatedSession(state, { removeSession: true, bestEffortCloseSession: true });
      this.clearSharedSessionReady(state.routeId);
      this.scheduleDeferredSharedRecycleIfDrained();
      this.refreshIdleHibernateTimer();
      return;
    }
    this.interruptAndCloseAgyBridges(state.routeId, state);
    this.sessions.delete(state.routeId);
    this.clearSharedSessionReady(state.routeId);
    const removedSoleAcpRoute = state.acpSessionId
      ? this.releaseAcpRoute(state.acpSessionId, state.routeId)
      : false;
    const connection = this.connectionForState(state);
    // ACP has a session/close RPC (optional capability). We call it best-effort
    // so the agent can free state; if it fails, the session is still gone on
    // our side. closeSession is optional on the Agent interface so we have to
    // feature-detect.
    if (state.acpSessionId && state.loaded && connection && removedSoleAcpRoute) {
      const closer = connection.closeSession;
      if (typeof closer === 'function') {
        await closer.call(connection, { sessionId: state.acpSessionId }).catch(() => {});
      }
    }
    this.scheduleDeferredSharedRecycleIfDrained();
  }

  async detachSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.cancelled = true;
    state.lastThoughtAt = undefined;
    state.coldStartRetryWake?.();
    this.clearCancelGraceTimer(state);
    this.cancelPendingApprovals(sessionId);
    if (this.usesIsolatedTransport(state)) {
      await this.disposeIsolatedSession(state, { removeSession: true });
      this.clearSharedSessionReady(state.routeId);
      this.scheduleDeferredSharedRecycleIfDrained();
      this.refreshIdleHibernateTimer();
      return;
    }
    this.interruptAndCloseAgyBridges(state.routeId, state);
    this.sessions.delete(state.routeId);
    this.clearSharedSessionReady(state.routeId);
    if (state.acpSessionId) this.releaseAcpRoute(state.acpSessionId, state.routeId);
    this.scheduleDeferredSharedRecycleIfDrained();
  }

  async restoreSession(sessionId: string): Promise<boolean> {
    const state = this.sessions.get(sessionId)
      ?? [...this.sessions.values()].find((candidate) => candidate.acpSessionId === sessionId);
    if (!state || state.incognito) return false;
    if (state.loaded) return true;
    try {
      if (!this.profile.perSessionTransport) {
        await this.ensureSharedAcpConnected();
      }
      await this.ensureSessionReady(state.routeId, state);
      if (this.profile.strictModelSelection && !state.promptInFlight && state.confirmedModel) {
        this.emitSessionInfo(state.routeId, { model: state.confirmedModel });
      }
      return true;
    } catch {
      return false;
    }
  }

  private beginSharedSessionReady(sessionId: string): () => void {
    const token = {};
    let attempts = this.sharedSessionReadyAttempts.get(sessionId);
    if (!attempts) {
      attempts = new Set();
      this.sharedSessionReadyAttempts.set(sessionId, attempts);
    }
    attempts.add(token);
    this.sharedSessionReadyInFlight.add(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.sharedSessionReadyAttempts.get(sessionId);
      if (current) {
        current.delete(token);
        if (current.size === 0) {
          this.sharedSessionReadyAttempts.delete(sessionId);
          this.sharedSessionReadyInFlight.delete(sessionId);
          this.scheduleDeferredSharedRecycleIfDrained();
        }
      }
    };
  }

  private clearSharedSessionReady(sessionId: string): void {
    this.sharedSessionReadyAttempts.delete(sessionId);
    this.sharedSessionReadyInFlight.delete(sessionId);
  }

  private resolveEventOwner(
    acpSessionId: string,
    owner?: { routeId: string; state: KimiSdkSessionState; transport: IsolatedAcpTransport },
  ): { routeId: string; state: KimiSdkSessionState } | null {
    if (owner) {
      if (
        this.sessions.get(owner.routeId) !== owner.state
        || owner.state.isolatedTransport !== owner.transport
        || owner.state.acpSessionId !== acpSessionId
      ) {
        return null;
      }
      return { routeId: owner.routeId, state: owner.state };
    }
    const routeId = this.acpToRoute.get(acpSessionId);
    if (!routeId) return null;
    const state = this.sessions.get(routeId);
    if (!state || state.acpSessionId !== acpSessionId) return null;
    return { routeId, state };
  }

  private recordAuthFailureForOwner(
    sessionId: string,
    state: KimiSdkSessionState,
    connection: AcpClientConnection | null,
    normalized: ProviderError,
    opts?: { allowImmediateRecycle?: boolean; expectedGeneration?: number; wasCancelled?: boolean },
  ): void {
    const cancelled = opts?.wasCancelled ?? state.cancelled;
    if (
      this.isDisconnecting
      || state.incognito
      || cancelled
      || normalized.code !== PROVIDER_ERROR_CODES.AUTH_FAILED
      || this.sessions.get(sessionId) !== state
      || (opts?.expectedGeneration !== undefined && (state.turnGeneration !== opts.expectedGeneration || state.settledGeneration >= opts.expectedGeneration))
      || (connection && this.connectionForState(state) !== connection)
    ) {
      return;
    }
    if (this.isMultiplexedActive()) {
      const mux = this.getMultiplexedTransport()!;
      const token = state.isolatedTransport?.multiplexedServerToken ?? mux.getServerToken();
      this.sharedAuthFailedError = normalized;
      this.sharedAuthFailedServerToken = token;
      this.sharedAuthFailedConnection = null;
      if (opts?.allowImmediateRecycle && !this.hasActiveSharedSessionWork()) {
        this.pendingSharedRecycle = false;
        this.pendingSharedAuthReset = false;
        void this.recycleSharedAcpServer('auth_refreshed').catch((recycleErr) => {
          logger.warn({ provider: this.id, routeId: state.routeId, ...this.errorLogFields(recycleErr) }, `${this.profile.displayName} multiplexed auth recycle failed`);
        });
      } else {
        this.pendingSharedRecycle = true;
        this.pendingSharedAuthReset = true;
      }
      return;
    }
    if (this.profile.perSessionTransport === true) {
      const transport = state.isolatedTransport;
      if (transport) {
        transport.authFailedError = normalized;
      }
      if (this.isSessionBusy(state.routeId, state)) {
        state.pendingAuthRecycle = true;
      } else if (opts?.allowImmediateRecycle) {
        state.pendingAuthRecycle = false;
        void this.recycleIsolatedSessionForAuth(state).catch((recycleErr) => {
          logger.warn({ provider: this.id, routeId: state.routeId, ...this.errorLogFields(recycleErr) }, `${this.profile.displayName} isolated auth recycle failed`);
        });
      }
      return;
    }
    if (connection) {
      this.sharedAuthFailedError = normalized;
      this.sharedAuthFailedConnection = connection;
    }
    if (opts?.allowImmediateRecycle && !this.hasActiveSharedSessionWork()) {
      this.pendingSharedRecycle = false;
      this.pendingSharedAuthReset = false;
      void this.recycleSharedAcpServer('auth_refreshed').catch((recycleErr) => {
        logger.warn({ provider: this.id, routeId: state.routeId, ...this.errorLogFields(recycleErr) }, `${this.profile.displayName} shared model auth recycle failed`);
      });
    } else {
      this.pendingSharedRecycle = true;
      this.pendingSharedAuthReset = true;
    }
  }

  private wrapAcpWireStream(
    rawStream: Stream,
    owner?: { routeId: string; state: KimiSdkSessionState; transport: IsolatedAcpTransport },
  ): {
    stream: Stream;
    reserveSlot: (state: KimiSdkSessionState) => { waitForPrior?: Promise<void>; release: () => void };
    pendingPromptWrites: Map<string, Array<{ onResponseArrived: () => void; clearPending: () => void }>>;
    releaseAllSlots: () => void;
  } {
    type PendingPromptWrite = { onResponseArrived: () => void; clearPending: () => void };
    const pendingPromptWrites = new Map<string, PendingPromptWrite[]>();
    const inFlightPromptWrites = new Map<string | number, PendingPromptWrite>();
    const activeSlotReleasers = new Set<() => void>();
    const reserveSlot = (state: KimiSdkSessionState): { waitForPrior?: Promise<void>; release: () => void } => {
      const waitForPrior = state.wireOrderTail;
      let resolveSlot!: () => void;
      const slot = new Promise<void>((r) => { resolveSlot = r; });
      state.wireOrderTail = slot;
      const release = (): void => {
        if (!activeSlotReleasers.delete(release)) return;
        if (state.wireOrderTail === slot) state.wireOrderTail = undefined;
        resolveSlot();
      };
      activeSlotReleasers.add(release);
      return { waitForPrior, release };
    };
    const releaseAllSlots = (): void => {
      for (const release of [...activeSlotReleasers]) release();
    };
    const rawWriter = rawStream.writable.getWriter();
    const interceptedWritable = new WritableStream({
      write: (message) => {
        if (
          message
          && typeof message === 'object'
          && 'id' in message
          && message.id !== undefined
          && message.id !== null
          && (message as { method?: unknown }).method === 'session/prompt'
        ) {
          const sid = (message as { params?: { sessionId?: unknown } }).params?.sessionId;
          if (typeof sid === 'string') {
            const q = pendingPromptWrites.get(sid);
            const entry = q?.shift();
            if (q && q.length === 0) pendingPromptWrites.delete(sid);
            if (entry) {
              const reqId = message.id as string | number;
              inFlightPromptWrites.set(reqId, entry);
              entry.clearPending = () => { inFlightPromptWrites.delete(reqId); };
            }
          }
        }
        return rawWriter.write(message);
      },
      close: () => rawWriter.close(),
      abort: (reason) => rawWriter.abort(reason),
    }) as typeof rawStream.writable;

    const stream = {
      writable: interceptedWritable,
      readable: rawStream.readable.pipeThrough(new TransformStream({
        transform: (message, controller) => {
          if (
            message
            && typeof message === 'object'
            && 'id' in message
            && message.id !== undefined
            && message.id !== null
            && !('method' in message)
          ) {
            const entry = inFlightPromptWrites.get(message.id as string | number);
            if (entry) {
              inFlightPromptWrites.delete(message.id as string | number);
              entry.onResponseArrived();
            }
          } else if (message && typeof message === 'object' && !('id' in message)) {
            const method = (message as { method?: unknown }).method;
            const rawParams = (message as { params?: unknown }).params;
            if ((method === 'session/update' || method === '_x.ai/session/update') && rawParams && typeof rawParams === 'object') {
              const sid = (rawParams as { sessionId?: unknown }).sessionId;
              const resolved = typeof sid === 'string' ? this.resolveEventOwner(sid, owner) : null;
              if (resolved && resolved.state.wireOrderTail) {
                this.pendingUpdateSlots.set(rawParams, reserveSlot(resolved.state));
              }
            }
            if (method === 'session/update') {
              controller.enqueue({ ...(message as Record<string, unknown>), method: '_imcodes/session/update' });
              return;
            }
          }
          controller.enqueue(message);
        },
        flush() {
          releaseAllSlots();
        },
      })),
    };
    return { stream, reserveSlot, pendingPromptWrites, releaseAllSlots };
  }

  private async openMultiplexedSessionTransport(
    sessionId: string,
    state: KimiSdkSessionState,
    assertReadyOwner: () => void,
  ): Promise<boolean> {
    if (!this.config) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, `${this.profile.displayName} ACP config unavailable`, false);
    }
    await this.ensureSharedAcpConnected();
    if (!this.isMultiplexedActive()) return false;
    assertReadyOwner();
    const mux = this.getMultiplexedTransport()!;
    const handle = await mux.openSessionStream(this.config);
    try {
      assertReadyOwner();
    } catch (err) {
      await handle.close().catch(() => {});
      throw err;
    }
    const transport: IsolatedAcpTransport = {
      child: handle.child,
      connection: null,
      initPromise: null,
      sessionListSupported: false,
      systemPromptMetaAppendSupported: false,
      stderrTail: '',
      stderrTruncated: false,
      multiplexedHandle: handle,
      multiplexedServerToken: handle.serverToken,
    };
    const owner = { routeId: sessionId, state, transport };
    const { stream, reserveSlot, pendingPromptWrites, releaseAllSlots } = this.wrapAcpWireStream(handle.stream, owner);
    const connection = createAcpClientConnection(this.createClientImpl(handle.child ?? undefined, transport, owner), stream);
    transport.connection = connection;
    this.promptWriteQueues.set(connection, Object.assign(pendingPromptWrites, { reserveSlot }));
    state.isolatedTransport = transport;

    handle.onServerExit((err) => {
      releaseAllSlots();
      if (this.isDisconnecting || this.sessions.get(sessionId) !== state || state.isolatedTransport !== transport) {
        return;
      }
      this.cancelPendingApprovals(sessionId);
      if (this.clearSessionWorkAfterFailure(sessionId)) {
        this.emitError(sessionId, this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, err.message, true));
      }
      void this.disposeIsolatedSession(state, { preserveResumeId: !state.incognito });
      this.scheduleDeferredSharedRecycleIfDrained();
    });

    const initPromise = (async () => {
      const result = await connection.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'imcodes', version: '1.0.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      });
      transport.sessionListSupported = result.agentCapabilities?.sessionCapabilities?.list != null;
      transport.systemPromptMetaAppendSupported = isSystemPromptMetaAppendSupported(result.agentCapabilities);
      await this.validateConnectedAgent(result as unknown as Record<string, unknown>, this.config!);
    })();
    transport.initPromise = initPromise;

    let initTimer: ReturnType<typeof setTimeout> | undefined;
    const initTimeout = new Promise<never>((_resolve, reject) => {
      initTimer = setTimeout(
        () => reject(new Error(`${this.profile.displayName} multiplexed ACP initialization timed out`)),
        15_000,
      );
      initTimer.unref?.();
    });
    try {
      await Promise.race([initPromise, initTimeout]);
    } catch (err) {
      await this.disposeIsolatedSession(state, { preserveResumeId: !state.incognito });
      throw err;
    } finally {
      if (initTimer) clearTimeout(initTimer);
    }
    return true;
  }

  private async withTemporaryMultiplexedConnection<T>(
    operation: string,
    fn: (
      connection: AcpClientConnection,
      caps: { sessionListSupported: boolean },
      serverToken: object,
      mux: MultiplexedAcpServerHooks,
    ) => Promise<T>,
    opts?: { epoch?: number },
  ): Promise<T | undefined> {
    if (!this.config || this.isDisconnecting) return undefined;
    await this.ensureSharedAcpConnected().catch(() => {});
    if (
      !this.isMultiplexedActive()
      || this.isDisconnecting
      || (opts?.epoch !== undefined && opts.epoch !== this.modelCacheEpoch)
    ) {
      return undefined;
    }
    const mux = this.getMultiplexedTransport()!;
    let handle: MultiplexedAcpSessionHandle | null = null;
    try {
      handle = await mux.openSessionStream(this.config);
      if (
        this.isDisconnecting
        || (opts?.epoch !== undefined && opts.epoch !== this.modelCacheEpoch)
        || handle.serverToken !== mux.getServerToken()
      ) {
        return undefined;
      }
      const { stream } = this.wrapAcpWireStream(handle.stream);
      const probeConnection = createAcpClientConnection({
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        sessionUpdate: async () => {},
        readTextFile: async () => { throw new Error('fs disabled in temporary mux probe'); },
        writeTextFile: async () => { throw new Error('fs disabled in temporary mux probe'); },
      }, stream);
      const initResult = await this.runAcpRpcWithTimeout(
        `${this.profile.displayName} ${operation} init`,
        this.resolveSessionRpcTimeoutMs(),
        ACP_ERROR_PHASE.NEW_SESSION,
        () => probeConnection.initialize({
          protocolVersion: 1,
          clientInfo: { name: 'imcodes', version: '1.0.0' },
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        }),
      );
      if (
        this.isDisconnecting
        || (opts?.epoch !== undefined && opts.epoch !== this.modelCacheEpoch)
        || handle.serverToken !== mux.getServerToken()
      ) {
        return undefined;
      }
      const caps = {
        sessionListSupported: initResult.agentCapabilities?.sessionCapabilities?.list != null,
      };
      return await fn(probeConnection, caps, handle.serverToken, mux);
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private async probeModelsInMultiplexedTransport(): Promise<void> {
    if (!this.config || this.isDisconnecting) return;
    const epoch = this.modelCacheEpoch;
    try {
      await this.withTemporaryMultiplexedConnection(
        'ACP model probe',
        async (probeConnection, _caps, serverToken, mux) => {
          const result: NewSessionResponse = await this.runAcpRpcWithTimeout(
            `${this.profile.displayName} ACP model probe`,
            this.resolveSessionRpcTimeoutMs(),
            ACP_ERROR_PHASE.NEW_SESSION,
            () => probeConnection.newSession({
              cwd: resolveDefaultAcpCwd(),
              mcpServers: [],
            }),
          );
          if (!this.isDisconnecting && epoch === this.modelCacheEpoch && serverToken === mux.getServerToken()) {
            this.cacheModelsFromSessionResponse(result);
          }
          const closer = probeConnection.closeSession;
          if (typeof closer === 'function') {
            void closer.call(probeConnection, { sessionId: result.sessionId }).catch(() => {});
          }
        },
        { epoch },
      );
    } catch (err) {
      logger.debug({
        provider: this.id,
        ...this.errorLogFields(err, 'err'),
      }, `${this.profile.displayName} multiplexed model probe failed (non-fatal)`);
    }
  }

  async listSessions(options: RemoteSessionListOptions = {}): Promise<RemoteSessionInfo[]> {
    if (!this.profile.perSessionTransport) {
      await this.ensureSharedAcpConnected().catch(() => {});
    }
    const directoryRequested = options.directory !== undefined;
    const queryDirectory = normalizeTransportCwd(options.directory);
    const expectedDirectory = canonicalizeTransportCwd(options.directory);
    if (directoryRequested && (!queryDirectory || !expectedDirectory)) {
      return [];
    }
    const collectFromConnection = async (connection: AcpClientConnection): Promise<RemoteSessionInfo[]> => {
      const sessions: RemoteSessionInfo[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = await connection.listSessions!({
          ...(queryDirectory ? { cwd: queryDirectory } : {}),
          ...(cursor ? { cursor } : {}),
        });
        for (const session of result.sessions) {
          const directory = canonicalizeTransportCwd(session.cwd);
          if (!directory || (expectedDirectory && directory !== expectedDirectory)) continue;
          const updatedAt = session.updatedAt ? Date.parse(session.updatedAt) : Number.NaN;
          sessions.push({
            key: session.sessionId,
            ...(session.title ? { displayName: session.title } : {}),
            directory: session.cwd.trim(),
            ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
          });
        }
        const nextCursor = typeof result.nextCursor === 'string' && result.nextCursor
          ? result.nextCursor
          : undefined;
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } while (cursor);
      return sessions;
    };

    const useSlot = this.profile.perSessionTransport || this.isMultiplexedActive();
    const slot = useSlot
      ? [...this.sessions.values()].find((s) => !s.incognito && s.isolatedTransport?.connection)?.isolatedTransport
      : null;
    if (slot?.initPromise) {
      await slot.initPromise.catch(() => {});
    }
    const connection = useSlot ? (slot?.connection ?? null) : this.connection;
    const supported = useSlot ? Boolean(slot?.sessionListSupported) : this.sessionListSupported;
    if (!connection && this.isMultiplexedActive()) {
      const listed = await this.withTemporaryMultiplexedConnection(
        'ACP session list',
        async (probeConnection, caps) => {
          if (!caps.sessionListSupported || !probeConnection.listSessions) return [];
          return collectFromConnection(probeConnection);
        },
      );
      return listed ?? [];
    }
    if (!connection?.listSessions || !supported) {
      return [];
    }
    return collectFromConnection(connection);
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

  private interruptAndCloseAgyBridges(sessionId: string, state: KimiSdkSessionState): void {
    const interrupted = state.agySubagents?.interrupt() ?? [];
    if (interrupted.length > 0) {
      this.publishAgySubagents(sessionId, state, interrupted);
    }
    this.terminalizeAgyBackgroundTasks(sessionId, state, SDK_SUBAGENT_STATUS.INTERRUPTED, 'Session stopped');
    this.closeAgyBridges(state);
  }

  private closeAgyBridges(state: KimiSdkSessionState): void {
    this.terminalizeAgyBackgroundTasks(state.routeId, state, SDK_SUBAGENT_STATUS.INTERRUPTED, 'Session closed');
    for (const bridge of state.agyBridges?.values() ?? []) bridge.close();
    state.agyBridges?.clear(); state.agyBackgroundTasks?.clear(); state.agyTerminalBackgroundTaskIds?.clear(); setAgyReactive(state, false);
    state.agyPendingResponses?.clear(); state.agyNativeAcks = [];
    state.agyEmittedTextSteps?.clear();
    state.agyLastEmittedStepIndex = undefined;
    state.agyLastFinalizedStep = undefined;
    state.agyLastEmittedStepIndex = undefined;
    state.agyCompactControl = undefined;
    const nativeAuthority = state.agyForeground?.authoritative;
    state.agyForeground?.clear();
    if (state.agyForeground) state.agyForeground.authoritative = !!nativeAuthority;
    state.agyProvisionalAutoMessageId = undefined;
    state.agyPendingNativeQuestion = undefined;
    state.agyLastNativeTranscriptStep = undefined;
    state.agyPendingNativeTools?.clear(); state.agyConsumedNativeTools?.clear();
    clearAgyNativeToolOrder(state);
    state.agyRecentAcpOutputs = [];
  }

  private emitAgyBackgroundTaskEvent(sessionId: string, event: ToolCallEvent): void {
    for (const cb of this.toolCallCallbacks) cb(sessionId, event);
  }

  private buildAgyBackgroundShellToolEvent(
    sessionId: string,
    state: KimiSdkSessionState,
    entry: AgyBackgroundTaskEntry,
    status: SdkSubagentNormalizedStatus,
    output?: string,
  ): ToolCallEvent {
    const safeOutput = output !== undefined
      ? sanitizeAgyBackgroundText(output)
      : undefined;
    return buildSdkBackgroundShellToolEvent({
      canonicalKey: entry.canonicalKey,
      provider: SDK_SUBAGENT_PROVIDERS.AGY_SDK,
      providerKind: SDK_SUBAGENT_PROVIDER_KINDS.AGY_RUNTIME_AGENT,
      parentSessionId: state.acpSessionId ?? sessionId,
      ...(entry.toolId ? { parentToolUseId: entry.toolId } : {}),
      taskId: entry.id,
      description: entry.description,
      status,
      startedAtMs: entry.startedAtMs,
      ...(safeOutput ? { output: safeOutput } : {}),
    });
  }

  private terminalizeAgyBackgroundTasks(
    sessionId: string,
    state: KimiSdkSessionState,
    status: SdkSubagentNormalizedStatus,
    output?: string,
  ): void {
    const tasks = state.agyBackgroundTasks;
    if (!tasks || tasks.size === 0) return;
    const entries = [...tasks.values()];
    tasks.clear();
    for (const entry of entries) {
      this.recordAgyTerminalBackgroundTaskId(state, entry.id, true);
      this.emitAgyBackgroundTaskEvent(
        sessionId,
        this.buildAgyBackgroundShellToolEvent(sessionId, state, entry, status, output),
      );
    }
  }

  /**
   * Project AG non-prompt-RPC work (background commands/timers or a reactive
   * native turn) onto status without clearing active state prematurely.
   * Returns true iff status was cleared to idle.
   */
  private syncAgyStatusAfterTurn(sessionId: string, state: KimiSdkSessionState): boolean {
    if (this.id !== AGY_SDK_PROVIDER_ID) {
      this.clearStatus(sessionId, state);
      return true;
    }
    if ((state.agyBackgroundTasks?.size ?? 0) > 0) {
      state.lastStatusSignature = null;
      this.emitStatus(sessionId, state, { status: 'waiting', label: 'Running background task' });
      return false;
    }
    if (state.agyReactive) {
      state.lastStatusSignature = null;
      this.emitStatus(sessionId, state, { status: 'thinking', label: 'Thinking...' });
      return false;
    }
    state.lastStatusSignature = null;
    this.clearStatus(sessionId, state);
    if (!state.promptInFlight && state.turnModel === undefined) {
      this.reconcileStrictSessionModelOnIdle(sessionId, state);
    }
    return true;
  }

  /**
   * Track AG native background tasks (e.g. `run_command` exceeding
   * WaitMsBeforeAsync or one-shot `schedule` timers) across prompt boundaries
   * so `end_turn` while a background command is still executing does not
   * falsely mark the session idle or trigger Task Pair both-idle nudges.
   */
  private updateAgyBackgroundTasks(
    sessionId: string,
    state: KimiSdkSessionState,
    opts: { text?: string; isSystemMessage?: boolean; toolName?: string; toolInput?: unknown; toolStatus?: string; toolId?: string },
  ): void {
    if (this.id !== AGY_SDK_PROVIDER_ID) return;
    const tasks = state.agyBackgroundTasks ??= new Map<string, AgyBackgroundTaskEntry>();
    const prevSize = tasks.size;
    const wasReactive = Boolean(state.agyReactive);
    const text = opts.text ?? '';
    let restarted = false;

    if (opts.isSystemMessage && AGY_BACKGROUND_TASKS_RESTART_RE.test(text)) {
      const stopDetail = AGY_BACKGROUND_TASKS_RESTART_RE.exec(text)?.[1]?.trim().toLowerCase();
      const isServerRestart = !stopDetail || stopDetail.includes('server restart');
      const hibernated = isServerRestart ? state.hibernatedByImcodes : undefined;
      if (hibernated) {
        state.hibernatedByImcodes = undefined;
      }
      const reason = stopDetail?.includes('force cancellation')
        ? 'Cancelled by user'
        : stopDetail && !stopDetail.includes('server restart')
          ? `Stopped due to ${stopDetail}`
          : hibernated
            ? 'Resumed after idle hibernation'
            : 'Server restarted';
      this.terminalizeAgyBackgroundTasks(sessionId, state, SDK_SUBAGENT_STATUS.INTERRUPTED, reason);
      setAgyReactive(state, false);
      state.agyPendingNativeQuestion = undefined;
      restarted = true;
    } else {
      if (
        !opts.isSystemMessage
        && opts.toolStatus !== 'error'
        && isEligibleAgyBackgroundStartTool(opts.toolName, opts.toolInput)
      ) {
        const logPath = extractAgyBackgroundTaskLogPath(text);
        for (const id of extractAgyBackgroundTaskStartIds(text)) {
          this.upsertAndEmitAgyBackgroundTask(sessionId, state, {
            id,
            description: extractAgyBackgroundTaskDescription(text, opts),
            toolId: opts.toolId,
            logPath,
          });
        }
      }
      if (isEmptyManageTaskListResult(text, opts)) {
        this.terminalizeAgyBackgroundTasks(sessionId, state, SDK_SUBAGENT_STATUS.COMPLETE, 'No running tasks');
      } else if (opts.isSystemMessage) {
        for (const { id, status: terminalStatus, output: terminalOutput } of extractAgyBackgroundTaskTerminals(text)) {
          const entry = tasks.get(id);
          if (!entry) {
            this.recordAgyTerminalBackgroundTaskId(state, id, false);
            continue;
          }
          tasks.delete(id);
          this.recordAgyTerminalBackgroundTaskId(state, id, true);
          this.emitAgyBackgroundTaskEvent(
            sessionId,
            this.buildAgyBackgroundShellToolEvent(sessionId, state, entry, terminalStatus, terminalOutput),
          );
        }
      } else if (
        !opts.isSystemMessage
        && normalizeAgyToolName(opts.toolName ?? '') === 'managetask'
        && isAgyManageTaskReadyStatus(opts.toolStatus)
      ) {
        this.applyAgyManageTaskUpdate(sessionId, state, text, opts);
      }
    }

    const nextSize = tasks.size;
    if (state.promptInFlight) return;
    if (prevSize === 0 && nextSize > 0) {
      this.emitStatus(sessionId, state, { status: 'waiting', label: 'Running background task' });
    } else if ((prevSize > 0 || (restarted && wasReactive)) && nextSize === 0) {
      if (this.syncAgyStatusAfterTurn(sessionId, state)) {
        this.scheduleDeferredSharedRecycleIfDrained();
        this.maybeDrainPendingAuthRecycle(state.routeId, state);
      }
    }
  }

  private applyAgyManageTaskUpdate(
    sessionId: string,
    state: KimiSdkSessionState,
    text: string,
    opts: { toolName?: string; toolInput?: unknown; toolStatus?: string; toolId?: string },
  ): void {
    const tasks = state.agyBackgroundTasks ??= new Map<string, AgyBackgroundTaskEntry>();
    const input = asToolInputRecord(opts.toolInput);
    const action = String(input?.Action ?? input?.action ?? '').trim().toLowerCase();
    const actionTaskId = typeof input?.TaskId === 'string'
      ? input.TaskId.trim()
      : typeof input?.taskId === 'string'
        ? input.taskId.trim()
        : undefined;

    if (action === 'kill') {
      if (actionTaskId) {
        const existing = tasks.get(actionTaskId);
        if (existing) {
          tasks.delete(actionTaskId);
          this.recordAgyTerminalBackgroundTaskId(state, actionTaskId, true);
          const output = sanitizeAgyBackgroundText(stripAgyLogOutputSection(text).trim() || text || 'Task killed');
          this.emitAgyBackgroundTaskEvent(
            sessionId,
            this.buildAgyBackgroundShellToolEvent(sessionId, state, existing, SDK_SUBAGENT_STATUS.INTERRUPTED, output),
          );
        } else {
          this.recordAgyTerminalBackgroundTaskId(state, actionTaskId, false);
        }
        return;
      }
      for (const record of extractAgyManageTaskRecords(text, opts)) {
        if (record.status === SDK_SUBAGENT_STATUS.RUNNING) continue;
        const existing = tasks.get(record.id);
        if (existing) {
          tasks.delete(record.id);
          this.recordAgyTerminalBackgroundTaskId(state, record.id, true);
          this.emitAgyBackgroundTaskEvent(
            sessionId,
            this.buildAgyBackgroundShellToolEvent(sessionId, state, existing, record.status, record.output),
          );
        } else {
          this.recordAgyTerminalBackgroundTaskId(state, record.id, false);
        }
      }
      return;
    }

    const records = extractAgyManageTaskRecords(text, opts);
    const activeRecords: AgyManageTaskParsedRecord[] = [];
    for (const record of records) {
      if (record.status === SDK_SUBAGENT_STATUS.RUNNING) {
        activeRecords.push(record);
        continue;
      }
      const existing = tasks.get(record.id);
      if (existing) {
        tasks.delete(record.id);
        this.recordAgyTerminalBackgroundTaskId(state, record.id, true);
        this.emitAgyBackgroundTaskEvent(
          sessionId,
          this.buildAgyBackgroundShellToolEvent(sessionId, state, existing, record.status, record.output),
        );
        continue;
      }
      const alreadyEmitted = state.agyTerminalBackgroundTaskIds?.get(record.id) === true;
      if (action === 'status' && !alreadyEmitted) {
        this.recordAgyTerminalBackgroundTaskId(state, record.id, true);
        const entry: AgyBackgroundTaskEntry = {
          id: record.id,
          canonicalKey: makeAgySubagentCanonicalKey(state.acpSessionId ?? sessionId, `bg:${record.id}`),
          description: record.description,
          startedAtMs: Date.now(),
          ...(opts.toolId ? { toolId: opts.toolId } : {}),
          ...(record.logPath ? { logPath: record.logPath } : {}),
        };
        this.emitAgyBackgroundTaskEvent(
          sessionId,
          this.buildAgyBackgroundShellToolEvent(sessionId, state, entry, record.status, record.output),
        );
      } else {
        this.recordAgyTerminalBackgroundTaskId(state, record.id, false);
      }
    }

    const stillRunningTrackedIds = new Set<string>();
    const newActiveRecords: AgyManageTaskParsedRecord[] = [];
    for (const record of activeRecords) {
      if (state.agyTerminalBackgroundTaskIds?.has(record.id)) continue;
      const existing = tasks.get(record.id);
      if (existing) {
        stillRunningTrackedIds.add(record.id);
        if (!existing.logPath && record.logPath) {
          existing.logPath = record.logPath;
        }
        continue;
      }
      newActiveRecords.push(record);
    }

    const remainingCapacity = Math.max(0, AGY_BACKGROUND_TASK_MAX_ACTIVE - stillRunningTrackedIds.size);
    for (const record of newActiveRecords.slice(0, remainingCapacity)) {
      this.upsertAndEmitAgyBackgroundTask(sessionId, state, {
        id: record.id,
        description: record.description,
        toolId: opts.toolId,
        logPath: record.logPath,
      }, stillRunningTrackedIds);
    }
  }

  private upsertAndEmitAgyBackgroundTask(
    sessionId: string,
    state: KimiSdkSessionState,
    opts: { id: string; description: string; toolId?: string; logPath?: string },
    protectedIds?: ReadonlySet<string>,
  ): void {
    const tasks = state.agyBackgroundTasks ??= new Map<string, AgyBackgroundTaskEntry>();
    const existing = tasks.get(opts.id);
    if (existing) {
      if (!existing.logPath && opts.logPath) {
        existing.logPath = opts.logPath;
      }
      return;
    }
    while (tasks.size >= AGY_BACKGROUND_TASK_MAX_ACTIVE) {
      let evictKey: string | undefined;
      for (const candidateKey of tasks.keys()) {
        if (!protectedIds?.has(candidateKey)) {
          evictKey = candidateKey;
          break;
        }
      }
      if (evictKey === undefined) return;
      const oldest = tasks.get(evictKey);
      tasks.delete(evictKey);
      if (oldest) {
        this.emitAgyBackgroundTaskEvent(
          sessionId,
          this.buildAgyBackgroundShellToolEvent(sessionId, state, oldest, SDK_SUBAGENT_STATUS.INTERRUPTED, 'Evicted due to active background task limit'),
        );
      }
    }
    const entry: AgyBackgroundTaskEntry = {
      id: opts.id,
      canonicalKey: makeAgySubagentCanonicalKey(state.acpSessionId ?? sessionId, `bg:${opts.id}`),
      description: opts.description,
      startedAtMs: Date.now(),
      ...(opts.toolId ? { toolId: opts.toolId } : {}),
      ...(opts.logPath ? { logPath: opts.logPath } : {}),
    };
    tasks.set(opts.id, entry);
    this.emitAgyBackgroundTaskEvent(
      sessionId,
      this.buildAgyBackgroundShellToolEvent(sessionId, state, entry, SDK_SUBAGENT_STATUS.RUNNING),
    );
  }

  private recordAgyTerminalBackgroundTaskId(
    state: KimiSdkSessionState,
    id: string,
    emitted: boolean,
  ): void {
    const terminalIds = (state.agyTerminalBackgroundTaskIds ??= new Map<string, boolean>());
    const existing = terminalIds.get(id);
    if (existing !== undefined) {
      if (!existing && emitted) {
        terminalIds.set(id, true);
      }
      return;
    }
    terminalIds.set(id, emitted);
    while (terminalIds.size > AGY_BACKGROUND_TASK_MAX_ACTIVE) {
      const oldest = terminalIds.keys().next().value;
      if (oldest === undefined) break;
      terminalIds.delete(oldest);
    }
  }

  private recordRetiredToolCallIds(state: KimiSdkSessionState, ids: Iterable<string>): void {
    const retired = (state.retiredToolCallIds ??= new Set());
    for (const id of ids) {
      retired.delete(id);
      retired.add(id);
    }
    while (retired.size > 512) {
      const oldest = retired.values().next().value;
      if (oldest === undefined) break;
      retired.delete(oldest);
    }
  }

  private retireOpenToolCalls(
    sessionId: string,
    state: KimiSdkSessionState,
    opts: {
      terminalStatus: ToolTerminalStatus;
      terminalReason: ToolTerminalReason;
      decisionReason: string;
      excludeToolId?: string;
    },
  ): void {
    const retiredIds: string[] = [];
    const retiredEvents: ToolCallEvent[] = [];
    const preserved = new Map<string, MergedToolCall>();
    const preservedSignatures = new Map<string, string>();
    for (const [toolCallId, merged] of state.toolCalls.entries()) {
      if (opts.excludeToolId !== undefined && toolCallId === opts.excludeToolId) {
        preserved.set(toolCallId, merged);
        const sig = state.emittedToolSignatures.get(toolCallId);
        if (sig !== undefined) preservedSignatures.set(toolCallId, sig);
        continue;
      }
      retiredIds.push(toolCallId);
      if (mapToolStatus(merged.status) === 'running') {
        retiredEvents.push({
          id: toolCallId,
          name: merged.title,
          status: opts.terminalStatus === 'errored' ? 'error' : 'complete',
          ...(merged.rawInput !== undefined ? { input: merged.rawInput } : {}),
          terminalStatus: opts.terminalStatus,
          terminalReason: opts.terminalReason,
          terminalSynthetic: true,
          terminalSource: 'provider_snapshot',
          terminalDecisionReason: opts.decisionReason,
          terminalIdempotencyKey: `acp-retire:${sessionId}:${toolCallId}:${opts.terminalReason}`,
        });
      }
    }
    this.recordRetiredToolCallIds(state, retiredIds);
    state.toolCalls.clear();
    state.emittedToolSignatures.clear();
    for (const [id, merged] of preserved) state.toolCalls.set(id, merged);
    for (const [id, sig] of preservedSignatures) state.emittedToolSignatures.set(id, sig);
    for (const evt of retiredEvents) {
      for (const cb of this.toolCallCallbacks) cb(sessionId, evt);
    }
  }

  private shouldIgnoreRetiredOrOrphanToolUpdate(
    state: KimiSdkSessionState,
    update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }> & {
      toolCallId: string;
      status?: string | null;
    },
  ): boolean {
    if (state.toolCalls.has(update.toolCallId)) return false;
    if (state.retiredToolCallIds?.has(update.toolCallId)) return true;
    if (update.sessionUpdate === 'tool_call_update' && !state.promptInFlight) {
      return mapToolStatus(update.status ?? 'completed') === 'running';
    }
    return false;
  }

  private useAgyNativeOutput(state: KimiSdkSessionState, excludeToolId?: string): void {
    if (this.id !== AGY_SDK_PROVIDER_ID) return;
    (state.agyForeground ??= new AgyForegroundOwnership()).authoritative = true;
    state.agyNativeAcks = [];
    // A provisional ACP autonomous stream has no RPC owner. Its native step
    // will settle it; do not leave an unowned active generation blocking it.
    if (state.autonomousTurnGeneration !== undefined && !state.agyBridging) {
      state.agyProvisionalAutoMessageId = state.currentMessageId ?? undefined;
      state.activePromptGenerations?.delete(state.autonomousTurnGeneration);
      state.autonomousTurnGeneration = undefined;
      if ((state.activePromptGenerations?.size ?? 0) === 0) {
        state.promptInFlight = false;
        state.promptSubmittedGeneration = null;
        this.syncAgyStatusAfterTurn(state.routeId, state);
        this.retireOpenToolCalls(state.routeId, state, {
          terminalStatus: 'abandoned',
          terminalReason: 'generation_rollover',
          decisionReason: 'provisional_native_handoff',
          excludeToolId,
        });
      }
      state.currentText = ''; state.currentMessageId = null;
      this.steeringRunTerminals.get(state)?.complete();
    }
  }

  private resolveEffectiveHomeDir(state: KimiSdkSessionState): string {
    return resolveEffectiveAgyHome(this.resolveEffectiveEnv(state));
  }

  private async startAgyBridge(sessionId: string, state: KimiSdkSessionState, childId?: string): Promise<void> {
    if (this.id !== AGY_SDK_PROVIDER_ID || !state.acpSessionId
      || this.sessions.get(sessionId) !== state || state.cancelled || state.stoppedByCancel) return;
    const id = childId ?? state.acpSessionId;
    const bridges = state.agyBridges ??= new Map();
    const existing = bridges.get(id);
    if (existing) { if (childId && existing.isClosed) await existing.resume(); return; }
    const env = this.resolveEffectiveEnv(state);
    const file = agyTranscriptFile(env.HOME || env.USERPROFILE || '', id);
    if (!file) return;
    const bridge = new AgyTranscriptBridge(file, (row, cursor) => {
      if (this.sessions.get(sessionId) !== state || state.cancelled || state.stoppedByCancel) return;
      this.handleAgyTranscriptRow(sessionId, state, id, row, cursor);
    });
    bridges.set(id, bridge);
    await bridge.start(!!childId);
    if (this.sessions.get(sessionId) !== state || state.cancelled) {
      bridge.close();
      return;
    }
    if (!childId && bridge.latestStepUsage) {
      (state.agyContextUsage ??= new AgyContextUsage()).normalize(bridge.latestStepUsage as unknown as Record<string, unknown>);
    }
  }

  private getAgySubagentTracker(sessionId: string, state: KimiSdkSessionState): AgySubagentTracker {
    return state.agySubagents ??= new AgySubagentTracker(
      state.acpSessionId ?? sessionId,
      () => (this.profile.strictModelSelection ? (state.turnModel ?? state.confirmedModel ?? state.model) : state.model),
    );
  }

  private publishAgySubagents(sessionId: string, state: KimiSdkSessionState, events: ToolCallEvent[]): void {
    for (const event of events) {
      for (const cb of this.toolCallCallbacks) cb(sessionId, event);
      const id = event.detail?.meta?.agentPath;
      // A native result/snapshot, not a caller-supplied send_message target,
      // authorizes observing a child's transcript. Retain cursors on reuse.
      if (typeof id !== 'string' || id === state.acpSessionId || !state.agySubagents?.isNativeChild(id)) continue;
      if (event.detail?.meta?.active) void this.startAgyBridge(sessionId, state, id);
      else state.agyBridges?.get(id)?.close();
    }
  }

  private handleAgyTranscriptRow(sessionId: string, state: KimiSdkSessionState, nativeId: string, row: AgyTranscriptRow, cursor?: AgyTranscriptCursor): void {
    const tracker = this.getAgySubagentTracker(sessionId, state);
    const publish = (events: ToolCallEvent[]) => this.publishAgySubagents(sessionId, state, events);
    if (nativeId !== state.acpSessionId) {
      if (row.status === 'RUNNING') return;
      if (row.type === 'GENERIC') return;
      if (row.type === 'ERROR_MESSAGE') return;
      const rowModel = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : undefined;
      if (row.type === 'SYSTEM_ERROR' || row.status === 'ERROR' || row.status === 'FAILED') {
        publish(tracker.snapshot(
          { conversationId: nativeId, status: 'error', ...(rowModel ? { model: rowModel } : {}), ...(row.content?.trim() ? { stateDetail: row.content } : {}) },
          'native_error',
        ));
        state.agyBridges?.get(nativeId)?.close();
        return;
      }
      if (row.type === 'PLANNER_RESPONSE') {
        if (row.tool_calls?.length) {
          if (rowModel) {
            publish(tracker.snapshot(
              { conversationId: nativeId, status: 'running', model: rowModel },
              'native_progress',
            ));
          }
          return;
        }
        const terminalStatus = row.status === 'CANCELLED' || row.status === 'CANCELED' || row.status === 'INTERRUPTED'
          ? 'cancelled'
          : 'completed';
        publish(tracker.snapshot(
          { conversationId: nativeId, status: terminalStatus, ...(rowModel ? { model: rowModel } : {}), ...(row.content?.trim() ? { stateDetail: row.content } : {}) },
          terminalStatus === 'cancelled' ? 'native_cancelled' : 'native_completion',
        ));
        state.agyBridges?.get(nativeId)?.close(); // Retain cursor for an explicit send_message reuse, never replay its old completion.
      }
      return;
    }
    const wasReactive = Boolean(state.agyReactive);
    const wasPendingNativeQuestion = Boolean(state.agyPendingNativeQuestion);
    const prevNativeStep = state.agyLastNativeTranscriptStep ?? -1;
    state.agyLastNativeTranscriptStep = Math.max(prevNativeStep, row.step_index);
    const isNewTranscriptRow = row.step_index > prevNativeStep;
    const isLiveTranscriptRow = isNewTranscriptRow
      && !state.agyForeground?.isBehindContinuationWatermark(cursor);
    const isNativeMessageWakeup = state.agyForeground
      ? state.agyForeground.isNativeMessageWakeup(row, nativeId)
      : isAgyNativeMessageWakeup(row, nativeId);
    const claimedByForeground = state.agyForeground?.observe(row, cursor, nativeId) === true;
    if (isNativeMessageWakeup) {
      if (isNewTranscriptRow) state.agyPendingNativeQuestion = undefined;
      if (!state.agyForeground?.hasActiveLane()) setAgyReactive(state, true);
      this.useAgyNativeOutput(state);
    }
    if (row.type === 'USER_INPUT') {
      if (isNewTranscriptRow) state.agyPendingNativeQuestion = undefined;
      clearAgyNativeToolOrder(state);
    }
    if (row.type === 'SYSTEM_ERROR' || (row.type !== 'GENERIC' && row.type !== 'ERROR_MESSAGE' && isAgyTranscriptFailureStatus(row.status))) {
      if (isNewTranscriptRow) state.agyPendingNativeQuestion = undefined;
    }
    if (row.type === 'ERROR_MESSAGE') {
      if (!isLiveTranscriptRow) return;
      const errorText = getAgyTranscriptErrorText(row);
      const isStreamTimeout = isAgyStreamIdleTimeoutError(errorText);
      const errorKind = isStreamTimeout ? 'stream_idle_timeout' : 'retryable_error';
      const errorSummary = summarizeAgyTranscriptErrorForLog(errorText, isStreamTimeout);
      const errorCode = typeof row.error_code === 'number' && Number.isSafeInteger(row.error_code)
        ? row.error_code
        : undefined;
      const createdAt = parseValidAgyIsoTimestamp(row.created_at);
      if (state.promptInFlight) {
        clearAgyNativeToolOrderPreservingPendingQuestion(state);
      }
      if (isStreamTimeout) {
        const now = Date.now();
        state.agyStreamTimeoutAt = now;
        state.agyStreamTimeoutCount = (state.agyStreamTimeoutCount ?? 0) + 1;
        logger.warn(
          {
            provider: this.id,
            sessionId,
            acpSessionId: state.acpSessionId,
            stepIndex: row.step_index,
            errorKind,
            ...(errorCode !== undefined ? { errorCode } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
            streamTimeoutCount: state.agyStreamTimeoutCount,
            streamTimeoutAt: state.agyStreamTimeoutAt,
            errorSummary,
          },
          'AGY transcript reported stream idle timeout',
        );
        if (state.promptInFlight) {
          this.emitStatus(sessionId, state, { status: 'thinking', label: 'Stream timeout — retrying...' });
        }
      } else {
        const now = Date.now();
        state.agyRetryableErrorAt = now;
        state.agyRetryableErrorCount = (state.agyRetryableErrorCount ?? 0) + 1;
        logger.warn(
          {
            provider: this.id,
            sessionId,
            acpSessionId: state.acpSessionId,
            stepIndex: row.step_index,
            errorKind,
            ...(errorCode !== undefined ? { errorCode } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
            retryableErrorCount: state.agyRetryableErrorCount,
            retryableErrorAt: state.agyRetryableErrorAt,
            errorSummary,
          },
          'AGY transcript reported retryable ERROR_MESSAGE',
        );
        // Preserve a more specific active stream-timeout label when one is already set.
        if (state.promptInFlight && !state.agyStreamTimeoutCount) {
          this.emitStatus(sessionId, state, { status: 'thinking', label: 'API error — retrying...' });
        }
      }
      return;
    }
    if (row.type === 'PLANNER_RESPONSE') {
      if (
        isLiveTranscriptRow
        && (!row.status || row.status === 'DONE')
        && (!state.agyReactive || claimedByForeground || !state.promptInFlight)
        && hasAgyTransientErrorState(state)
      ) {
        clearAgyStreamTimeoutState(state);
        if (state.promptInFlight && !state.agyReactive) {
          this.clearStatus(sessionId, state);
        }
      }
      const hasInteractiveTool = (!row.status || row.status === 'DONE')
        && Boolean(row.tool_calls?.some(call => typeof call?.name === 'string' && isAgyInteractiveToolCall(call.name, call.args)))
        && !(row.tool_calls?.some(call => typeof call?.name === 'string' && isAgySubagentTool(call.name)));
      if (hasInteractiveTool && isLiveTranscriptRow) {
        state.agyPendingNativeQuestion = { stepIndex: row.step_index };
      } else if (
        isNewTranscriptRow
        && row.status !== 'RUNNING'
        && state.agyPendingNativeQuestion
        && row.step_index > state.agyPendingNativeQuestion.stepIndex
      ) {
        state.agyPendingNativeQuestion = undefined;
      }
      if (row.tool_calls?.length) {
        if (row.tool_calls.some(call => /^(invokesubagent|browsersubagent|sendmessage|swarm)$/.test(normalizeAgyToolName(call.name ?? '')))) {
          if (state.autonomousTurnGeneration !== undefined && !state.agyBridging && !state.agyForeground?.hasActiveLane()) {
            setAgyReactive(state, true);
          }
          this.useAgyNativeOutput(state);
        }
        const newEntries: AgyNativeOrderEntry[] = [];
        for (const [index, call] of row.tool_calls.entries()) {
          newEntries.push({ name: call.name ?? '', input: call.args, step: row.step_index, index });
        }
        consumeUnmatchedAcpSettlementsForNativeBatch(state, newEntries, row.step_index);
        state.agyLastToolPlannerStep = row.step_index;
        (state.agyNativeToolOrder ??= []).push(...newEntries);
      } else {
        // Final response without tool_calls closes the tool batch so skipped/errored
        // tool calls from an earlier step cannot misalign future GENERIC rows.
        clearAgyNativeToolOrder(state);
      }
    }
    if (row.type === 'GENERIC' && (row.content || row.status !== 'RUNNING')) {
      const matched = matchAgyGenericRowToNativeTool(state, row);
      const isBehindWatermark = Boolean(state.agyForeground?.isBehindContinuationWatermark(cursor));
      if (row.status !== 'RUNNING') {
        const isCancelStatus = isAgyTranscriptCancelStatus(row.status);
        const isFailureStatus = isAgyTranscriptFailureStatus(row.status);
        if (
          matched
          && isAgyInteractiveToolCall(matched.orderEntry.name, matched.orderEntry.input)
          && !isBehindWatermark
        ) {
          const matchesCurrentPendingQuestion = state.agyPendingNativeQuestion === undefined
            || matched.orderEntry.step >= state.agyPendingNativeQuestion.stepIndex;
          if (matchesCurrentPendingQuestion && state.agyPendingNativeQuestion !== undefined) {
            state.agyPendingNativeQuestion = undefined;
          }
          if (matchesCurrentPendingQuestion && isFailureStatus) {
            state.agyForeground?.clearInteractiveAnchor();
          }
          if (matchesCurrentPendingQuestion && isCancelStatus && state.agyReactive) {
            setAgyReactive(state, false);
          }
        } else if (
          isNewTranscriptRow
          && !matched
          && state.agyPendingNativeQuestion
          && row.step_index > state.agyPendingNativeQuestion.stepIndex
          && !state.agyNativeToolOrder?.some(entry => isAgyInteractiveToolCall(entry.name, entry.input))
        ) {
          state.agyPendingNativeQuestion = undefined;
          if (isFailureStatus) {
            state.agyForeground?.clearInteractiveAnchor();
          }
          if (
            isCancelStatus
            && state.agyReactive
            && !state.agyNativeToolOrder?.some(entry => !isAgySubagentTool(entry.name))
          ) {
            setAgyReactive(state, false);
          }
        }
      }
      const resolvedToolStatus = resolveAgyGenericToolStatus(row.status, matched?.pending?.status);
      const matchedToolId = matched
        ? (matched.pending?.id ?? `${state.acpSessionId}:native-tool:${matched.orderEntry.step}:${matched.orderEntry.index}`)
        : undefined;
      if (row.content) {
        this.updateAgyBackgroundTasks(sessionId, state, {
          text: row.content,
          toolName: matched?.orderEntry.name,
          toolInput: matched?.orderEntry.input,
          toolStatus: resolvedToolStatus,
          ...(matchedToolId ? { toolId: matchedToolId } : {}),
        });
      }
      if (matched && isAgySubagentTool(matched.orderEntry.name)) {
        const { orderEntry: nativeTool, pending } = matched;
        const toolId = pending?.id ?? `${state.acpSessionId}:native-tool:${nativeTool.step}:${nativeTool.index}`;
        state.agyPendingNativeTools?.delete(toolId);
        (state.agyConsumedNativeTools ??= new Set()).add(toolId);
        const pendingOutput = pending && pending.status !== 'running' && pending.output?.trim()
          ? pending.output
          : undefined;
        const rowContent = row.content ?? '';
        const pendingIds = pendingOutput ? extractAgySubagentEvidenceChildIds(pendingOutput) : [];
        const rowIds = rowContent ? extractAgySubagentEvidenceChildIds(rowContent) : [];
        const rowAddsChildId = rowIds.some((childId) => !pendingIds.includes(childId));
        // If ACP already delivered non-empty terminal output and this transcript row
        // reveals no new child ID, emitMergedToolCall already published it; avoid
        // duplicating emissions or letting transcript prose replace ACP rawOutput.
        if (!pendingOutput || rowAddsChildId) {
          const output = rowAddsChildId ? rowContent : (pendingOutput ?? rowContent);
          const events = tracker.tool({
            id: toolId,
            name: nativeTool.name,
            input: pending?.input ?? nativeTool.input,
            status: resolvedToolStatus,
            output,
          });
          publish(events);
        }
      }
    }
    if (row.type === 'USER_INPUT' || claimedByForeground) setAgyReactive(state, false);
    if (isNativeMessageWakeup && !state.agyForeground?.hasActiveLane()) {
      setAgyReactive(state, true);
    }
    if (row.type === 'SYSTEM_MESSAGE' && row.content) {
      this.updateAgyBackgroundTasks(sessionId, state, { text: row.content, isSystemMessage: true });
    }
    if (row.type === 'SYSTEM_ERROR' && !claimedByForeground) {
      if (state.agyReactive) setAgyReactive(state, false);
      if ((wasReactive || wasPendingNativeQuestion) && !state.promptInFlight && this.syncAgyStatusAfterTurn(sessionId, state)) {
        this.scheduleDeferredSharedRecycleIfDrained();
      }
      if (wasReactive || isAgyTranscriptFailureStatus(row.status)) return;
    }
    if (isAgyCompactionTranscriptRow(row)) {
      state.agyLatestStepUsage = undefined;
      state.agyNativeUsedInTurn = undefined;
      state.agyAuthoritativeLiveUsedTokens = undefined;
      state.agyCompactedInTurn = true;
      state.agyCompactedOverlapGeneration = state.promptInFlight ? state.turnGeneration : undefined;
      (state.agyContextUsage ??= new AgyContextUsage()).resetToSummary(countTokensFallback(row.content ?? ''));
      if (state.promptInFlight || state.agyReactive) {
        const now = Date.now();
        state.lastActivityAt = now;
        if (state.agyReactive) state.agyReactiveLastActivityAt = now;
        this.emitAgyUsage(sessionId, state);
      }
    } else if (state.promptInFlight || state.agyReactive) {
      const now = Date.now();
      state.lastActivityAt = now;
      if (state.agyReactive) state.agyReactiveLastActivityAt = now;
      const belongsToCurrentTurn = claimedByForeground || !state.agyReactive || !state.promptInFlight;
      const recoverCompactedOverlap = (
        !belongsToCurrentTurn
        && (Boolean(state.agyCompactedInTurn) || (
          state.agyCompactedOverlapGeneration !== undefined
          && state.agyCompactedOverlapGeneration === state.turnGeneration
        ))
      );
      if (row.type === 'PLANNER_RESPONSE') {
        const hasInput = typeof row.input_tokens === 'number' && Number.isFinite(row.input_tokens) && row.input_tokens >= 0;
        const hasCache = typeof row.cache_read_tokens === 'number' && Number.isFinite(row.cache_read_tokens) && row.cache_read_tokens >= 0;
        const hasOutput = typeof row.output_tokens === 'number' && Number.isFinite(row.output_tokens) && row.output_tokens >= 0;
        const buildStepUsage = (includeOutput: boolean): Record<string, unknown> => ({
          ...(hasInput ? { input_tokens: row.input_tokens } : {}),
          ...(hasCache ? { cache_read_tokens: row.cache_read_tokens } : {}),
          ...(includeOutput && hasOutput ? { output_tokens: row.output_tokens } : {}),
        });
        if (belongsToCurrentTurn) {
          if (hasOutput) {
            state.agyTurnOutputTokens = (state.agyTurnOutputTokens ?? 0) + row.output_tokens!;
            if (state.agyTurnOutputComplete === undefined) state.agyTurnOutputComplete = true;
          } else {
            state.agyTurnOutputComplete = false;
          }
          if (hasInput || hasCache) {
            const stepUsage = buildStepUsage(true);
            state.agyLatestStepUsage = stepUsage;
            state.agyCompactedInTurn = false;
            state.agyCompactedOverlapGeneration = undefined;
            this.emitAgyUsage(sessionId, state, stepUsage);
          } else {
            this.emitAgyUsage(sessionId, state);
          }
        } else if (recoverCompactedOverlap && (hasInput || hasCache)) {
          // Keep updating context occupancy across consecutive steps after a reactive-overlap
          // CHECKPOINT within the same turnGeneration without polluting output billing or later turns.
          const stepUsage = buildStepUsage(false);
          state.agyLatestStepUsage = stepUsage;
          state.agyCompactedInTurn = false;
          this.emitAgyUsage(sessionId, state, stepUsage);
        }
      } else if (belongsToCurrentTurn && (row.type === 'GENERIC' || row.type === 'SYSTEM_MESSAGE')) {
        this.emitAgyUsage(sessionId, state);
      }
    }
    if (state.agyReactive && !state.promptInFlight && (state.agyBackgroundTasks?.size ?? 0) === 0
      && !(row.type === 'PLANNER_RESPONSE' && !row.tool_calls?.length && row.status !== 'RUNNING')) {
      this.emitStatus(sessionId, state, { status: 'thinking', label: 'Thinking...' });
    }
    if (this.id === AGY_SDK_PROVIDER_ID && row.type === 'PLANNER_RESPONSE') {
      const hasSubagentToolCall = Boolean(
        row.tool_calls?.some((call) => typeof call?.name === 'string' && isAgySubagentTool(call.name)),
      );
      // Emit and finalize completed non-subagent PLANNER_RESPONSE text steps immediately
      // while promptInFlight stays open across long tool loops, schedule timers, or steering.
      if ((state.promptInFlight || row.tool_calls?.length) && !hasSubagentToolCall
        && !(state.promptInFlight && (
          state.agyForeground?.suppressUnownedContinuationRow(row)
          || (!claimedByForeground && !state.agyReactive && state.agyForeground?.authoritative && state.agyForeground.hasUnboundForegroundPrompt())
        ))) {
        const preserveForegroundBuffer = Boolean(!claimedByForeground && state.agyReactive && state.promptInFlight);
        this.emitAgyTranscriptStepText(sessionId, state, row, preserveForegroundBuffer);
      }
    }
    if (claimedByForeground || row.type !== 'PLANNER_RESPONSE' || row.tool_calls?.length || !state.agyReactive) {
      if ((wasReactive || wasPendingNativeQuestion) && !state.agyReactive && !state.agyPendingNativeQuestion && !state.promptInFlight && this.syncAgyStatusAfterTurn(sessionId, state)) {
        this.scheduleDeferredSharedRecycleIfDrained();
        this.maybeDrainPendingAuthRecycle(state.routeId, state);
      }
      return;
    }
    if (row.status === 'RUNNING' || isAgyTranscriptFailureStatus(row.status)) return;
    setAgyReactive(state, false);
    if (!row.content?.trim()) {
      if (!state.promptInFlight && this.syncAgyStatusAfterTurn(sessionId, state)) {
        this.scheduleDeferredSharedRecycleIfDrained();
        this.maybeDrainPendingAuthRecycle(state.routeId, state);
      }
      return;
    }
    (state.agyPendingResponses ??= new Map()).set(row.step_index, row);
    this.deliverAgyPendingResponses(sessionId,state);
  }

  private rememberAgyEmittedTextStep(state: KimiSdkSessionState, stepIndex: number, updateLastStep = true): void {
    const emitted = state.agyEmittedTextSteps ??= new Set();
    if (!emitted.has(stepIndex)) {
      if (emitted.size >= AGY_EMITTED_TEXT_STEP_LIMIT) {
        const oldest = emitted.values().next().value;
        if (oldest !== undefined) emitted.delete(oldest);
      }
      emitted.add(stepIndex);
    }
    if (updateLastStep && (state.agyLastEmittedStepIndex === undefined || stepIndex > state.agyLastEmittedStepIndex)) {
      state.agyLastEmittedStepIndex = stepIndex;
    }
  }

  private emitAgyTranscriptStepText(
    sessionId: string,
    state: KimiSdkSessionState,
    row: AgyTranscriptRow,
    preserveForegroundBuffer = false,
  ): boolean {
    if (this.sessions.get(sessionId) !== state || !state.acpSessionId) return false;
    if (state.cancelled || state.stoppedByCancel || state.agyCompactControl) return false;
    if (
      row.status === 'RUNNING'
      || row.status === 'CANCELLED'
      || row.status === 'CANCELED'
      || row.status === 'INTERRUPTED'
      || row.status === 'ERROR'
    ) {
      return false;
    }
    const text = row.content ?? '';
    if (!text.trim()) return false;
    if (state.agyEmittedTextSteps?.has(row.step_index)) return false;
    if (!row.tool_calls?.length && state.agyNativeAcks?.[0]?.text === text.trimEnd()) return false;
    this.rememberAgyEmittedTextStep(state, row.step_index, !preserveForegroundBuffer);
    const streamedTrimmed = state.currentText.trim();
    const transcriptTrimmed = text.trim();
    const matchesActiveStream = Boolean(
      !preserveForegroundBuffer
      && !state.agyForeground?.authoritative
      && state.currentMessageId
      && streamedTrimmed
      && (transcriptTrimmed === streamedTrimmed || transcriptTrimmed.startsWith(streamedTrimmed)),
    );
    const messageId = matchesActiveStream
      ? state.currentMessageId!
      : `${state.acpSessionId}:step:${row.step_index}`;
    if (!preserveForegroundBuffer) {
      state.agyLastFinalizedStep = { messageId, text, stepIndex: row.step_index };
      if (matchesActiveStream || !streamedTrimmed) {
        state.currentMessageId = null;
        state.currentText = '';
      }
    }
    for (const cb of this.deltaCallbacks) {
      cb(sessionId, { messageId, type: 'text', delta: text, role: 'assistant', final: true });
    }
    return true;
  }

  private deliverAgyPendingResponses(sessionId: string, state: KimiSdkSessionState): void {
    if (this.sessions.get(sessionId) !== state || state.cancelled || state.stoppedByCancel || state.promptInFlight) return;
    let needsStatusSync = false;
    for (const [step, row] of state.agyPendingResponses ?? []) {
      if (state.promptInFlight || this.sessions.get(sessionId) !== state) return;
      state.agyPendingResponses!.delete(step);
      // A native ACP autonomous completion acknowledges one ordered reactive
      // response, not every row read while a foreground RPC was pending. This
      // preserves a new child wakeup that beats the PREVIOUS RPC's delayed ack.
      const ack = state.agyNativeAcks?.[0];
      if (ack !== undefined && ack.text === row.content!.trimEnd()) {
        state.agyNativeAcks!.shift();
        needsStatusSync = true;
        continue;
      }
      needsStatusSync = false;
      const alreadyDeltaEmitted = state.agyEmittedTextSteps?.has(row.step_index) === true;
      this.rememberAgyEmittedTextStep(state, row.step_index);
      state.agyBridging = true;
      try {
        this.startAutonomousTurn(sessionId,state);
        const generation = state.autonomousTurnGeneration!;
        state.currentMessageId = state.agyProvisionalAutoMessageId ?? `${state.acpSessionId}:step:${row.step_index}`; state.agyProvisionalAutoMessageId = undefined; state.currentText = row.content!;
        state.lastTurnUsage = {input_tokens:row.input_tokens,output_tokens:row.output_tokens,cache_read_input_tokens:row.cache_read_tokens};
        this.emitStatus(sessionId,state,{status:'streaming',label:null});
        if (!alreadyDeltaEmitted) {
          for (const cb of this.deltaCallbacks) cb(sessionId,{messageId:state.currentMessageId,type:'text',delta:row.content!,role:'assistant'});
        }
        (state.activePromptGenerations ??= new Set()).add(generation);
        this.settleTurn(sessionId,state,generation,'end_turn');
      } finally { state.agyBridging = false; }
    }
    if (needsStatusSync && !state.promptInFlight && this.sessions.get(sessionId) === state
      && this.syncAgyStatusAfterTurn(sessionId, state)) {
      this.scheduleDeferredSharedRecycleIfDrained();
    }
  }

  async checkSessionCompaction(sessionId: string): Promise<boolean> {
    if (this.id !== AGY_SDK_PROVIDER_ID) return false;
    const state = this.sessions.get(sessionId);
    if (!state || !state.acpSessionId) return false;
    const env = this.resolveEffectiveEnv(state);
    const watermark = state.agyCompactionWatermark ??= new AgyCompactionWatermark();
    const changed = await watermark.check(env.HOME || env.USERPROFILE, state.acpSessionId);
    if (this.sessions.get(sessionId) !== state || state.cancelled) return false;
    if (changed) {
      if (!this.supportsSystemPromptMetaForState(state)) {
        state.sessionSystemTextInjected = undefined;
      }
      const bridgeStep = state.acpSessionId
        ? state.agyBridges?.get(state.acpSessionId)?.latestStepUsage?.stepIndex
        : undefined;
      const supersededByBridge = bridgeStep !== undefined
        && watermark.compactionStepIndex !== undefined
        && bridgeStep > watermark.compactionStepIndex
        && Boolean(state.agyContextUsage?.hasNativeOccupancy);
      if (!supersededByBridge) {
        (state.agyContextUsage ??= new AgyContextUsage()).resetToSummary(watermark.summaryTokens);
      }
    }
    return changed;
  }

  onUsage(cb: (sessionId: string, usage: ProviderUsageUpdate) => void): () => void {
    this.usageCallbacks.add(cb);
    return () => { this.usageCallbacks.delete(cb); };
  }

  private emitAuthoritativeAgyUsageUpdate(
    routeId: string,
    state: KimiSdkSessionState,
    u: Record<string, unknown>,
  ): void {
    if (this.id !== AGY_SDK_PROVIDER_ID) return;
    const usage = new AgyContextUsage().normalize(u);
    if (Object.keys(usage).length === 0) return;
    const used = typeof usage.input_tokens === 'number' && Number.isFinite(usage.input_tokens)
      ? usage.input_tokens
      : undefined;
    const rawUsed = typeof u.used === 'number' && Number.isFinite(u.used) ? u.used : undefined;
    const priorPositive = Math.max(
      state.agyAuthoritativeLiveUsedTokens ?? 0,
      typeof state.lastTurnUsage?.input_tokens === 'number' && Number.isFinite(state.lastTurnUsage.input_tokens)
        ? state.lastTurnUsage.input_tokens
        : 0,
    );
    if (
      priorPositive > 0
      && ((used !== undefined && used <= 0) || (used === undefined && rawUsed !== undefined && rawUsed <= 0))
    ) {
      return;
    }
    if (used !== undefined && used > 0) {
      state.agyAuthoritativeLiveUsedTokens = Math.max(state.agyAuthoritativeLiveUsedTokens ?? 0, used);
    }
    for (const cb of this.usageCallbacks) cb(routeId, {
      messageId: state.currentMessageId ?? undefined,
      finalized: false,
      usage,
      model: this.profile.strictModelSelection ? (state.turnModel ?? state.confirmedModel) : state.model,
    });
  }

  private applyAgyUsageUpdate(
    routeId: string,
    state: KimiSdkSessionState,
    u: Record<string, unknown>,
  ): void {
    if (typeof u.used === 'number' && Number.isFinite(u.used) && u.used > 0) {
      state.agyNativeUsedInTurn = true;
    }
    const meter = state.agyContextUsage ??= new AgyContextUsage();
    const snapshot = meter.normalize(u);
    this.emitAgyUsage(routeId, state, u);
    state.lastTurnUsage = { ...state.lastTurnUsage, ...snapshot };
  }

  private emitAgyUsage(sessionId: string, state: KimiSdkSessionState, raw: Record<string, unknown> = {}, finalized = false): void {
    if (this.id !== AGY_SDK_PROVIDER_ID) return;
    const usage = (state.agyContextUsage ??= new AgyContextUsage()).normalize(raw);
    for (const cb of this.usageCallbacks) cb(sessionId, {
      messageId: state.currentMessageId ?? undefined, finalized, usage,
      model: this.profile.strictModelSelection ? (state.turnModel ?? state.confirmedModel) : state.model,
    });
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

  setSessionAgentId(sessionId: string, agentId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.modelIsDefault = false;
    if (state.model !== agentId) {
      state.model = agentId;
      state.modelRevision++;
      state.failedStrictModelRevision = undefined;
      state.modelControlIntent = undefined;
      if (this.profile.strictModelSelection && state.promptInFlight && state.turnModel !== agentId) {
        state.strictModelInfoPending = true;
      }
    }
    if (this.profile.strictModelSelection) return;
    // If session already loaded, best-effort push the model change via the
    // experimental RPC. Swallow errors: if the CLI version predates it,
    // subsequent prompts still use the original model — still correct, just
    // not the requested one.
    const connection = this.connectionForState(state);
    const acpSessionId = state.acpSessionId;
    const transport = state.isolatedTransport;
    if (acpSessionId && state.loaded && connection) {
      const setter = connection.unstable_setSessionModel;
      if (typeof setter === 'function') {
        void setter.call(connection, {
          sessionId: acpSessionId,
          modelId: agentId,
        }).catch((err: unknown) => {
          const normalized = this.normalizeError(err, state);
          if (
            !state.incognito
            && normalized.code === PROVIDER_ERROR_CODES.AUTH_FAILED
          ) {
            if (
              this.isDisconnecting
              || this.sessions.get(state.routeId) !== state
              || this.connectionForState(state) !== connection
              || state.acpSessionId !== acpSessionId
              || (this.profile.perSessionTransport === true && transport && state.isolatedTransport !== transport)
            ) {
              return;
            }
            this.recordAuthFailureForOwner(state.routeId, state, connection, normalized, { allowImmediateRecycle: true });
            return;
          }
          logger.debug({
            provider: this.id,
            agentId,
            ...this.errorLogFields(err, 'err'),
          }, 'unstable_setSessionModel failed (non-fatal)');
        });
      }
    }
  }

  /** Only AG exposes this confirmed selection contract. Other ACP profiles
   * retain their existing best-effort setSessionAgentId behavior. */
  protected async applyStrictSessionModel(sessionId: string, model: string): Promise<SessionModelApplied> {
    const state = this.sessions.get(sessionId);
    if (!state) throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, 'ACP model session not found', false);
    const previous = state.modelControlIntent ? state.modelControlIntent.previous : state.model;
    this.setSessionAgentId(sessionId, model);
    const connection = this.connectionForState(state);
    if (!state.loaded || !state.acpSessionId || !connection || state.cancelled) return SESSION_MODEL_APPLIED.NEXT_START;
    const intent = { previous };
    state.modelControlIntent = intent;
    try {
      await this.confirmStrictSessionModel(sessionId, state);
      // Native AG updates its session selection immediately, but an existing
      // executor keeps its captured model until the next ordinary turn.
      const pending = state.promptInFlight && state.turnModel !== model;
      state.strictModelInfoPending = pending;
      if (!pending) this.emitSessionInfo(sessionId, { model });
      return pending ? SESSION_MODEL_APPLIED.NEXT_START : SESSION_MODEL_APPLIED.LIVE;
    } catch (error) {
      if (this.sessions.get(sessionId) === state && state.modelControlIntent === intent) {
        state.model = previous;
        state.modelRevision++;
        state.strictModelInfoPending = false;
        // Explicit RPC rejection retains the last confirmed model. A timeout
        // has already invalidated it below: that uncertain write needs a
        // reconfirmation before another prompt.
      }
      throw this.normalizeError(error, state);
    } finally {
      if (state.modelControlIntent === intent) state.modelControlIntent = undefined;
    }
  }

  private async confirmStrictSessionModel(sessionId: string, state: KimiSdkSessionState): Promise<void> {
    const model = state.model;
    if (!model) return;
    const revision = state.modelRevision;
    const connection = this.connectionForState(state);
    const nativeId = state.acpSessionId;
    const loadEpoch = state.sessionLoadEpoch;
    const assertOwner = () => {
      this.assertCurrentSession(sessionId, state, connection);
      if (state.acpSessionId !== nativeId || state.modelRevision !== revision || state.model !== model) {
        throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'ACP model selection superseded', true);
      }
    };
    assertOwner();
    if (state.failedStrictModelRevision === state.modelRevision) {
      state.failedStrictModelRevision = undefined;
    }
    let switchedConfirmedModel = false;
    let request = state.modelApplyRequest;
    const canReuseRequest = Boolean(
      request
      && request.revision === revision
      && request.model === model
      && request.connection === connection
      && request.nativeId === nativeId
      && request.loadEpoch === loadEpoch
      && (request.inFlight || state.confirmedModel === model),
    );
    if (!canReuseRequest) {
      // Order native writes, not merely their callbacks. A late B ACK must not
      // run after/publish over C; obsolete queued operations retire unwritten.
      let requestEntry!: NonNullable<KimiSdkSessionState['modelApplyRequest']>;
      const promise = (state.modelApplyTail ?? Promise.resolve()).catch(() => {}).then(async () => {
        try {
          assertOwner();
          if (state.confirmedModel !== model) {
            const setter = connection?.unstable_setSessionModel;
            if (!setter || !nativeId) throw this.makeError(PROVIDER_ERROR_CODES.CONFIG_ERROR, 'ACP model selection unsupported', false);
            try {
              await setter.call(connection, { sessionId: nativeId, modelId: model });
            } catch (error) {
              this.logAcpFailure(error, ACP_ERROR_PHASE.CONFIRM_MODEL);
              // Report only our own bounded model guidance, never raw ACP diagnostics.
              if (error instanceof RequestError && /unknown model|unsupported model|model.*not supported/i.test(error.message)) {
                const wrapped = this.makeError(PROVIDER_ERROR_CODES.CONFIG_ERROR,
                  `Selected ${this.profile.displayName} model is unavailable; choose a supported model and retry.`, false);
                acpModelErrorCauses.set(wrapped, error);
                throw wrapped;
              }
              throw error;
            }
            // Even a superseded successful RPC changed native state. Invalidate
            // the old cached model before the intent check (A→B→A must reapply A).
            if (
              this.sessions.get(sessionId) === state
              && this.connectionForState(state) === connection
              && state.acpSessionId === nativeId
              && state.sessionLoadEpoch === loadEpoch
            ) {
              state.confirmedModel = undefined;
            }
            assertOwner();
            if (state.sessionLoadEpoch === loadEpoch) {
              state.confirmedModel = model;
              switchedConfirmedModel = true;
            }
            if (!this.supportsSystemPromptMetaForState(state)) {
              state.sessionSystemTextInjected = undefined;
            }
          }
        } finally {
          if (requestEntry) requestEntry.inFlight = false;
        }
      });
      requestEntry = { model, revision, connection, nativeId, loadEpoch, inFlight: true, promise };
      request = requestEntry;
      state.modelApplyRequest = request;
      state.modelApplyTail = promise.catch(() => {});
    }
    let outcome;
    try {
      outcome = await withTimeoutOutcome(request!.promise, SESSION_MODEL_APPLY_TIMEOUT_MS);
    } catch (error) {
      // Share an in-flight confirmation, not a permanently rejected Promise.
      // A transient first-turn RPC failure must permit the same model to retry.
      if (state.modelApplyRequest === request) state.modelApplyRequest = undefined;
      if (!this.acpDiagnosticFields(error).acpPhase) this.logAcpFailure(error, ACP_ERROR_PHASE.CONFIRM_MODEL);
      if (this.normalizeError(error, state).code !== PROVIDER_ERROR_CODES.CANCELLED) {
        state.failedStrictModelRevision = state.modelRevision;
      }
      throw error;
    }
    if (outcome.timedOut) {
      if (state.modelRevision === revision) {
        state.modelRevision++;
        state.confirmedModel = undefined;
        if (state.modelApplyRequest === request) state.modelApplyRequest = undefined;
      }
      state.failedStrictModelRevision = state.modelRevision;
      const error = this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'ACP model selection was not confirmed before its deadline', true);
      this.logAcpFailure(error, ACP_ERROR_PHASE.CONFIRM_MODEL);
      throw error;
    }
    assertOwner();
    if (state.failedStrictModelRevision === state.modelRevision) {
      state.failedStrictModelRevision = undefined;
    }
    if (switchedConfirmedModel
      && !state.modelControlIntent
      && !(state.promptInFlight && state.turnModel && state.turnModel !== model)) {
      state.strictModelInfoPending = false;
      this.emitSessionInfo(sessionId, { model });
    }
  }

  private emitConvergedStrictModelOnSettle(
    sessionId: string,
    state: KimiSdkSessionState,
    previousTurnModel?: string,
  ): void {
    if (!this.profile.strictModelSelection || this.sessions.get(sessionId) !== state) return;
    if (state.promptInFlight || state.modelControlIntent) return;
    if (state.confirmedModel && state.confirmedModel === state.model) {
      if (previousTurnModel !== state.confirmedModel || state.strictModelInfoPending) {
        state.strictModelInfoPending = false;
        this.emitSessionInfo(sessionId, { model: state.confirmedModel });
      } else {
        state.strictModelInfoPending = false;
      }
    }
  }

  private reconcileStrictSessionModelOnIdle(
    sessionId: string,
    state: KimiSdkSessionState,
    previousTurnModel?: string,
  ): void {
    this.emitConvergedStrictModelOnSettle(sessionId, state, previousTurnModel);
    if (!this.profile.strictModelSelection || this.sessions.get(sessionId) !== state) return;
    if (
      this.isDisconnecting
      || state.disposed
      || state.cancelled
      || state.promptInFlight
      || state.modelControlIntent
      || !state.loaded
      || !state.acpSessionId
      || !state.model
      || !this.connectionForState(state)
    ) {
      return;
    }
    if (state.confirmedModel !== state.model && state.failedStrictModelRevision !== state.modelRevision) {
      const targetRevision = state.modelRevision;
      void this.confirmStrictSessionModel(sessionId, state).catch((err) => {
        if (this.isDisconnecting || this.sessions.get(sessionId) !== state || state.modelRevision !== targetRevision) {
          return;
        }
        const normalized = this.normalizeError(err, state);
        if (normalized.code === PROVIDER_ERROR_CODES.CANCELLED) return;
        this.emitError(sessionId, normalized);
      });
    }
  }

  refreshSessionSystemText(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.sessionSystemTextInjected = undefined;
  }

  async send(
    sessionId: string,
    payloadOrMessage: string | ProviderContextPayload,
    attachments?: TransportAttachment[],
    extraSystemPrompt?: string,
  ): Promise<void> {
    if (!this.config) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, `${this.profile.displayName} ACP server not connected`, false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      if (!this.profile.perSessionTransport && !this.connection) {
        throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, `${this.profile.displayName} ACP server not connected`, false);
      }
      throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `Unknown ${this.profile.displayName} SDK session: ${sessionId}`, false);
    }
    if (state.incognito && state.disposed) {
      throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, 'Incognito session has been terminated; start a fresh session.', false);
    }
    this.maybeDrainPendingAuthRecycle(sessionId, state);
    if (!this.usesIsolatedTransport(state)) {
      if (this.sharedRecycleInFlight) {
        await this.sharedRecycleInFlight.catch(() => {});
      }
      if (!this.connection) {
        await this.ensureSharedAcpConnected();
        if (!this.connection) {
          throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, `${this.profile.displayName} ACP server not connected`, false);
        }
      }
    }
    if (state.promptInFlight) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, `${this.profile.displayName} SDK session is already busy`, true);
    }
    state.lastActivityAt = Date.now();

    state.cancelled = false;
    state.stoppedByCancel = false;
    state.autonomousTurnGeneration = undefined;
    state.steeringUsage = undefined;
    state.lastTurnUsage = undefined;
    state.agyLatestStepUsage = undefined;
    state.agyTurnOutputTokens = undefined;
    state.agyTurnOutputComplete = undefined;
    state.agyNativeUsedInTurn = undefined;
    state.agyAuthoritativeLiveUsedTokens = undefined;
    state.agyCompactedInTurn = undefined;
    state.agyCompactedOverlapGeneration = undefined;
    state.agyCompactControl = undefined;
    state.agySuppressedAcpText = undefined;
    state.agyLastEmittedStepIndex = undefined;
    clearAgyStreamTimeoutState(state);
    state.lastThoughtAt = undefined;
    state.agyPendingNativeQuestion = undefined;
    state.agyPendingNativeQuestionAtTurnStart = undefined;
    // NOTE: currentText/currentMessageId are cleared AFTER ensureSessionReady
    // inside startTurn — not here. `loadSession` replays the full conversation
    // history as `agent_message_chunk` notifications, and if we cleared before
    // resume those replay chunks would accumulate into currentText and be
    // re-emitted as the new turn's content.
    this.retireOpenToolCalls(sessionId, state, {
      terminalStatus: 'abandoned',
      terminalReason: 'generation_rollover',
      decisionReason: 'new_turn_started',
    });
    state.lastStatusSignature = null;

    const payload = normalizeProviderPayload(payloadOrMessage, attachments, extraSystemPrompt);
    // TransportProvider.send is a send-start/admission contract: resolve only
    // after the original ACP prompt RPC has actually been invoked, but never
    // wait for that long-lived RPC to finish the whole model turn.  The runtime
    // uses this boundary to guarantee B/C cannot overtake A.
    const generation = ++state.turnGeneration;
    await this.startTurn(sessionId, state, payload, generation);
  }

  private resolveCancelGraceMs(): number {
    return readAcpTimeoutOption(this.acpTimeoutOptions.cancelGraceMs, 'IMCODES_ACP_CANCEL_GRACE_MS', DEFAULT_ACP_CANCEL_GRACE_MS);
  }

  getSessionRpcTimeoutMs(): number {
    return this.resolveSessionRpcTimeoutMs();
  }

  private resolveSessionRpcTimeoutMs(): number {
    return resolveAcpSessionRpcTimeoutMs(
      this.acpTimeoutOptions.sessionRpcTimeoutMs,
      this.profile.defaultSessionRpcTimeoutMs,
    );
  }

  private resolveModeModelRpcTimeoutMs(): number {
    return readAcpTimeoutOption(this.acpTimeoutOptions.modeModelRpcTimeoutMs, 'IMCODES_ACP_MODE_MODEL_RPC_TIMEOUT_MS', DEFAULT_ACP_MODE_MODEL_RPC_TIMEOUT_MS);
  }

  private resolveAcpWriteTimeoutMs(): number {
    return readAcpTimeoutOption(this.acpTimeoutOptions.acpWriteTimeoutMs, 'IMCODES_ACP_WRITE_TIMEOUT_MS', DEFAULT_ACP_WRITE_TIMEOUT_MS);
  }

  private clearCancelGraceTimer(state: KimiSdkSessionState): void {
    if (state.cancelGraceTimer) {
      clearTimeout(state.cancelGraceTimer);
      state.cancelGraceTimer = undefined;
    }
    state.cancelGraceGeneration = undefined;
  }

  private armCancelGraceTimer(sessionId: string, state: KimiSdkSessionState, generation: number): void {
    if (state.cancelGraceTimer && state.cancelGraceGeneration === generation) return;
    this.clearCancelGraceTimer(state);
    const graceMs = this.resolveCancelGraceMs();
    state.cancelGraceGeneration = generation;
    const timer = setTimeout(() => {
      if (state.cancelGraceTimer === timer) {
        state.cancelGraceTimer = undefined;
        state.cancelGraceGeneration = undefined;
      }
      if (this.sessions.get(sessionId) !== state) return;
      if (!state.promptInFlight || !state.cancelled || state.turnGeneration !== generation) return;
      void this.forceFailWedgedTurnOnStaleWatchdog(sessionId, state, {
        expectedGeneration: generation,
        reason: 'ACP turn stayed in flight after cancel grace window; clearing wedged state',
        errorMessage: `${this.profile.displayName} turn cancelled (grace teardown)`,
      });
    }, graceMs);
    timer.unref?.();
    state.cancelGraceTimer = timer;
  }

  private makeAcpRpcTimeoutError(operation: string, timeoutMs: number): ProviderError {
    const err = this.makeError(
      PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      `${operation} timed out after ${timeoutMs}ms`,
      true,
    );
    (err as unknown as Record<symbol, unknown>)[ACP_RPC_TIMEOUT_MARKER] = true;
    return err;
  }

  private async runAcpRpcWithTimeout<T>(
    operation: string,
    timeoutMs: number,
    phase: AcpErrorPhase,
    fn: () => Promise<T>,
  ): Promise<T> {
    const outcome = await withTimeoutOutcome(
      this.withAcpDiagnostics(phase, fn),
      timeoutMs,
    );
    if (outcome.timedOut) {
      throw this.makeAcpRpcTimeoutError(operation, timeoutMs);
    }
    return outcome.value;
  }

  private readonly promptTerminals = new WeakMap<KimiSdkSessionState, Promise<unknown>>();
  // A steering RPC can retire before the native run ends (or reject while A
  // keeps running). Stop proof belongs to the captured aggregate, not that RPC.
  private readonly steeringRunTerminals = new WeakMap<KimiSdkSessionState, {
    terminal: Promise<void>; complete: () => void;
  }>();

  cancelAndWait(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    const run = state && this.steeringRunTerminals.get(state);
    if (state && run && (this.profile.steeringPrompts || state.promptInFlight)) {
      const generation = state.turnGeneration;
      const isCurrent = () => (
        this.sessions.get(sessionId) === state
        && this.steeringRunTerminals.get(state) === run
        && state.turnGeneration === generation
      );
      return confirmPromiseStop(run, run.terminal, () => {
        if (!isCurrent()) return Promise.reject(new Error('ACP session owner changed during Stop'));
        return this.cancel(sessionId);
      }, isCurrent);
    }
    if (state && !state.promptInFlight && !state.replaying) {
      return this.cancel(sessionId);
    }
    const terminal = state && this.promptTerminals.get(state);
    if (!state || !terminal) return Promise.reject(new Error('ACP prompt terminal unavailable'));
    const generation = state.turnGeneration;
    return confirmPromiseStop(terminal, terminal, () => this.cancel(sessionId),
      () => this.sessions.get(sessionId) === state && state.turnGeneration === generation);
  }

  async cancel(sessionId: string, options?: ProviderCancelOptions): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (state.modelControlIntent) {
      state.model = state.modelControlIntent.previous;
      state.confirmedModel = undefined;
      state.modelApplyRequest = undefined;
      state.modelControlIntent = undefined;
      state.strictModelInfoPending = false;
    }
    state.modelRevision++;
    state.stoppedByCancel = true;
    state.coldStartRetryWake?.();
    const hadBackgroundOrOpenTools = (state.agyBackgroundTasks?.size ?? 0) > 0
      || Boolean(state.agyReactive)
      || Boolean(state.agyPendingNativeQuestion)
      || (state.agySubagents?.activeCount() ?? 0) > 0
      || state.toolCalls.size > 0
      || [...this.pendingApprovals.values()].some((approval) => approval.routeId === sessionId);
    this.interruptAndCloseAgyBridges(sessionId, state);
    clearAgyStreamTimeoutState(state);
    state.lastThoughtAt = undefined;
    this.cancelPendingApprovals(sessionId);
    this.retireOpenToolCalls(sessionId, state, {
      terminalStatus: 'cancelled',
      terminalReason: 'user_cancelled',
      decisionReason: state.promptInFlight ? 'session_cancelled' : 'session_cancelled_idle',
    });
    if (!state.promptInFlight) {
      if (hadBackgroundOrOpenTools) {
        state.lastStatusSignature = null;
        this.clearStatus(sessionId, state);
      }
      this.scheduleDeferredSharedRecycleIfDrained();
      return;
    }
    state.cancelled = true;
    const generation = state.turnGeneration;
    const isStaleWatchdog = options?.origin === PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG;
    const connection = this.connectionForState(state);
    if (!state.acpSessionId || !connection) {
      if (isStaleWatchdog) {
        await this.forceFailWedgedTurnOnStaleWatchdog(sessionId, state, { expectedGeneration: generation });
      } else {
        this.armCancelGraceTimer(sessionId, state, generation);
      }
      return;
    }
    const cancelNotification = connection.cancel({ sessionId: state.acpSessionId }).catch((err: unknown) => {
      logger.debug({
        provider: this.id,
        sessionId,
        ...this.errorLogFields(err, 'err'),
      }, 'ACP cancel notification failed (non-fatal)');
    });
    if (!isStaleWatchdog) {
      this.armCancelGraceTimer(sessionId, state, generation);
      await Promise.race([
        cancelNotification,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.min(2_000, this.resolveCancelGraceMs()));
          t.unref?.();
        }),
      ]);
      return;
    }
    // Stale watchdog only fires after extended total provider silence (or turn timeout);
    // bound the cancel wait so a wedged ACP process cannot pin `provider_wait` forever.
    await Promise.race([
      cancelNotification,
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    if (this.sessions.get(sessionId) === state && state.promptInFlight && state.turnGeneration === generation) {
      const terminal = this.steeringRunTerminals.get(state)?.terminal ?? this.promptTerminals.get(state);
      if (terminal) {
        await Promise.race([
          terminal.catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      }
    }
    if (this.sessions.get(sessionId) === state && state.promptInFlight && state.turnGeneration === generation) {
      await this.forceFailWedgedTurnOnStaleWatchdog(sessionId, state, { expectedGeneration: generation });
    }
  }

  private async forceFailWedgedTurnOnStaleWatchdog(
    sessionId: string,
    state: KimiSdkSessionState,
    opts?: { expectedGeneration?: number; reason?: string; errorMessage?: string },
  ): Promise<void> {
    if (opts?.expectedGeneration !== undefined && state.turnGeneration !== opts.expectedGeneration) return;
    this.clearCancelGraceTimer(state);
    logger.warn(
      { provider: this.id, sessionId, acpSessionId: state.acpSessionId },
      opts?.reason ?? 'ACP turn stayed in flight after stale watchdog cancel; clearing wedged state',
    );
    this.cancelPendingApprovals(sessionId);
    const hadActiveWork = this.hasSessionActiveWork(state);
    // Keep promptInFlight true until isolated disposal completes so runtime
    // idle/drain observers cannot dispatch a recovery turn mid-teardown, while
    // suppressing duplicate failTurn/settleTurn emissions from the dying child.
    if (hadActiveWork) state.settledGeneration = state.turnGeneration;
    state.activePromptGenerations?.clear();
    state.autonomousTurnGeneration = undefined;
    try {
      if (state.isolatedTransport || state.isolatedDisposeInFlight) {
        await this.disposeIsolatedSession(state, { preserveResumeId: !state.incognito });
      }
    } finally {
      if (
        this.sessions.get(sessionId) === state
        && (opts?.expectedGeneration === undefined || state.turnGeneration === opts.expectedGeneration)
      ) {
        const cleared = this.clearSessionWorkAfterFailure(sessionId);
        this.scheduleDeferredSharedRecycleIfDrained();
        if ((hadActiveWork || cleared) && !this.isDisconnecting) {
          this.emitError(
            sessionId,
            this.makeError(
              PROVIDER_ERROR_CODES.CANCELLED,
              opts?.errorMessage ?? 'ACP turn timed out during stale recovery',
              true,
            ),
          );
        }
      }
    }
  }

  /**
   * Queue text through an ACP agent that explicitly supports receiving another
   * `session/prompt` while its current run is active. Provider profiles may
   * either accept the text directly through a verified busy-session queue or
   * translate it to a native steering command. This never calls
   * `session/cancel` and never starts a competing IM.codes runtime turn.
   *
   * Keep this protected and opt-in. Plain Kimi ACP has not advertised the same
   * contract, so only a provider with verified busy-prompt semantics may expose
   * it as `activeDelegationNotification: native`.
   */
  protected async queueActiveAcpPrompt(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    const state = this.sessions.get(sessionId);
    if (!state) return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    const existing = state.activePromptAdmissions.get(notification.notificationId);
    if (existing) return existing.promise;
    const connection = this.connectionForState(state);
    if (!state.promptInFlight
      || state.promptSubmittedGeneration === null
      || state.cancelled
      || !state.loaded
      || !state.acpSessionId
      || !connection
      || Boolean(this.getActiveAuthFailedError(state, connection))) {
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }

    const admission = this.deliverActiveAcpPrompt(sessionId, state, notification);
    const tracked: ActivePromptAdmission = { promise: admission, status: 'pending' };
    state.activePromptAdmissions.set(notification.notificationId, tracked);
    try {
      const result = await admission;
      if (result === AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED) {
        tracked.status = 'delivered';
        this.pruneActivePromptAdmissionTombstones(state);
      } else if (state.activePromptAdmissions.get(notification.notificationId) === tracked) {
        state.activePromptAdmissions.delete(notification.notificationId);
      }
      return result;
    } catch (error) {
      if (state.activePromptAdmissions.get(notification.notificationId) === tracked) {
        state.activePromptAdmissions.delete(notification.notificationId);
      }
      logger.debug({
        provider: this.id,
        sessionId,
        ...this.errorLogFields(error),
      }, 'ACP active-turn prompt admission failed');
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }
  }

  private pruneActivePromptAdmissionTombstones(state: KimiSdkSessionState): void {
    if (state.activePromptAdmissions.size <= MAX_ACTIVE_PROMPT_ADMISSION_TOMBSTONES) return;
    for (const [notificationId, admission] of state.activePromptAdmissions) {
      if (state.activePromptAdmissions.size <= MAX_ACTIVE_PROMPT_ADMISSION_TOMBSTONES) break;
      // Never evict an unresolved write: that would allow the same durable
      // notification to start a second provider admission after a timeout.
      if (admission.status === 'delivered') state.activePromptAdmissions.delete(notificationId);
    }
  }

  private async deliverActiveAcpPrompt(
    sessionId: string,
    state: KimiSdkSessionState,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    const connection = this.connectionForState(state);
    const acpSessionId = state.acpSessionId;
    if (!connection || !acpSessionId) return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    let queuedGeneration: number | undefined;
    try {
      // ACP's response is the queued prompt's *turn completion*, not a short
      // admission ACK.  Calling prompt() submits the request to the live ACP
      // connection; observe its eventual settlement in the background so the
      // runtime can enqueue B then C immediately instead of timing out and
      // replaying already-admitted text through the idle FIFO.
      const activePromptText = this.profile.activePromptPrefix
        ? `${this.profile.activePromptPrefix}${notification.text}`
        : notification.text;
      // Preserve native steering semantics: the runtime supplies current policy
      // for ordinary turns; never synthesize a second provider turn here.
      state.agyContextUsage?.addText(activePromptText);
      const generation = ++state.turnGeneration;
      queuedGeneration = generation;
      (state.activePromptGenerations ??= new Set()).add(generation);
      if (this.id === AGY_SDK_PROVIDER_ID) {
        const continuationCursor = state.acpSessionId
          ? state.agyBridges?.get(state.acpSessionId)?.currentCursor()
          : undefined;
        (state.agyForeground ??= new AgyForegroundOwnership()).register(
          generation,
          activePromptText,
          true,
          continuationCursor,
        );
      }
      const prePromptPendingQuestion = state.agyPendingNativeQuestion;
      const queuedPrompt = this.withAcpDiagnostics(ACP_ERROR_PHASE.PROMPT, () => connection.prompt({
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: activePromptText }],
        // ACP's canonical unstable messageId is the only provider-visible
        // correlation key available for a queued prompt. Derive a valid stable
        // UUID from IM.codes' durable notification id; the generation-scoped
        // admission map handles local retries, while capable ACP agents may use
        // this id to correlate a replay across their own history.
        messageId: stableAcpMessageId(notification.notificationId),
      }));
      this.promptTerminals.set(state, queuedPrompt);
      this.trackPromptSettlement(
        connection,
        state.acpSessionId,
        state,
        queuedPrompt,
        (result) => {
          if (this.profile.steeringPrompts && !state.activePromptGenerations?.has(generation)) return;
          return this.settleOwnedAcpPrompt(sessionId, state, generation, result);
        },
        (error: unknown) => {
          logger.warn({
            provider: this.id,
            sessionId,
            ...this.errorLogFields(error),
          }, 'ACP active-turn queued prompt failed after submission');
          this.failTurn(sessionId, state, generation, error);
        },
      );
      // AcpClientConnection.prompt() resolves at the end of the queued turn,
      // while sendRequest() writes through an internal serialized writeQueue.
      // Wait for that exact write to flush, not for the model turn, before
      // committing the durable IM.codes row. If the writable failed, ACP closes
      // the connection and the abort signal is authoritative.
      const writeOk = await this.waitForAcpWrite(connection, true);
      if (!writeOk) {
        if (this.profile.steeringPrompts) {
          this.failTurn(sessionId, state, generation, this.makeError(
            PROVIDER_ERROR_CODES.CONNECTION_LOST, 'ACP active prompt write failed', true,
          ));
        } else {
          state.activePromptGenerations?.delete(generation);
          if ((state.activePromptGenerations?.size ?? 0) === 0) {
            state.promptInFlight = false;
            state.promptSubmittedGeneration = null;
          }
        }
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
      }
      if (this.sessions.get(sessionId) !== state || state.cancelled || this.connectionForState(state) !== connection) {
        // The write is already native-visible: never return STALE and replay it.
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      }
      if (
        this.id === AGY_SDK_PROVIDER_ID
        && prePromptPendingQuestion
        && state.agyPendingNativeQuestion === prePromptPendingQuestion
      ) {
        state.agyPendingNativeQuestion = undefined;
      }
      if (state.promptInFlight) state.promptSubmittedGeneration = generation;
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
    } catch (error) {
      if (this.profile.steeringPrompts && queuedGeneration !== undefined) this.failTurn(sessionId, state, queuedGeneration, error);
      logger.debug({
        provider: this.id,
        sessionId,
        ...this.errorLogFields(error),
      }, 'ACP active-turn prompt write failed');
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }
  }

  private async waitForAcpWrite(connection: AcpClientConnection, requireTracker: boolean): Promise<boolean> {
    const tracker = (connection as unknown as {
      connection?: {
        writeQueue?: Promise<void>;
        abortController?: { signal?: AbortSignal };
      };
    }).connection;
    if (!tracker?.writeQueue) return !requireTracker;
    const outcome = await withTimeoutOutcome(tracker.writeQueue, this.resolveAcpWriteTimeoutMs());
    if (outcome.timedOut) return false;
    return tracker.abortController?.signal?.aborted !== true;
  }

  // ── ACP client-side glue ────────────────────────────────────────────────

  /** Process arguments for the ACP agent. Override to adapt them to `config`. */
  protected buildAcpArgs(_config: ProviderConfig, extraFlags: readonly string[] = []): string[] {
    return [...this.profile.args, ...extraFlags];
  }

  private async startPerSessionAcpServer(
    sessionId: string,
    state: KimiSdkSessionState,
    assertOwner?: () => void,
  ): Promise<void> {
    assertOwner?.();
    if (!this.config) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, `${this.profile.displayName} ACP server not connected`, false);
    }
    if (state.isolatedDisposeInFlight) {
      await state.isolatedDisposeInFlight;
      assertOwner?.();
    }
    if (state.isolatedTransport) {
      await this.disposeIsolatedSession(state, { bestEffortCloseSession: true, preserveResumeId: true });
      assertOwner?.();
    }
    await this.evictWarmPerSessionsIfNeeded(sessionId);
    assertOwner?.();
    if (!this.config) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, `${this.profile.displayName} ACP server not connected`, false);
    }
    const transport: IsolatedAcpTransport = {
      child: null,
      connection: null,
      initPromise: null,
      sessionListSupported: false,
      systemPromptMetaAppendSupported: false,
      stderrTail: '',
      stderrTruncated: false,
    };
    state.isolatedTransport = transport;
    try {
      await this.startAcpServer(this.config, { sessionId, state, transport }, { refreshExecutable: true });
      assertOwner?.();
    } catch (error) {
      const currentOwner = this.sessions.get(sessionId);
      const successorAdoptedTransport = Boolean(
        currentOwner && currentOwner !== state && currentOwner.isolatedTransport === transport,
      );
      if (state.isolatedTransport === transport) {
        state.isolatedTransport = undefined;
      }
      if (!successorAdoptedTransport) {
        await this.teardownIsolatedTransportSlot(transport);
      }
      throw error;
    }
  }

  private async startIsolatedAcpServer(
    sessionId: string,
    state: KimiSdkSessionState,
    assertOwner?: () => void,
  ): Promise<void> {
    assertOwner?.();
    if (!this.config) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, `${this.profile.displayName} ACP server not connected`, false);
    }
    if (state.disposed) {
      throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, 'Incognito session has been terminated; start a fresh session.', false);
    }
    const sourceHome = state.isolatedTransport?.sourceHome
      ?? resolveAgySourceHome(state.env, this.config.env as Record<string, string> | undefined);
    if (state.isolatedTransport) {
      await this.disposeIsolatedSession(state);
      assertOwner?.();
      state.disposed = false;
    }
    await reclaimOrphanedAgyIncognitoHomes().catch(() => 0);
    assertOwner?.();
    if (!this.config) {
      throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, `${this.profile.displayName} ACP server not connected`, false);
    }
    const incognitoEnv = createAgyIncognitoEnvSync(sourceHome, { skipReclaim: true });
    state.env = { ...(state.env ?? {}), ...incognitoEnv.env };
    const transport: IsolatedAcpTransport = {
      child: null,
      connection: null,
      initPromise: null,
      sessionListSupported: false,
      systemPromptMetaAppendSupported: false,
      stderrTail: '',
      stderrTruncated: false,
      incognitoEnv,
      sourceHome,
    };
    state.isolatedTransport = transport;
    try {
      await this.startAcpServer(this.config, { sessionId, state, transport, incognitoEnv });
      assertOwner?.();
    } catch (error) {
      const currentOwner = this.sessions.get(sessionId);
      const successorAdoptedTransport = Boolean(
        currentOwner && currentOwner !== state && currentOwner.isolatedTransport === transport,
      );
      if (state.isolatedTransport === transport) {
        state.isolatedTransport = undefined;
      }
      if (!successorAdoptedTransport) {
        await this.teardownIsolatedTransportSlot(transport);
      }
      throw error;
    }
  }

  private async startAcpServer(
    config: ProviderConfig,
    isolatedFor?: {
      sessionId: string;
      state: KimiSdkSessionState;
      transport: IsolatedAcpTransport;
      incognitoEnv?: AgyIncognitoEnv;
    },
    options?: { refreshExecutable?: boolean },
  ): Promise<void> {
    if (!isolatedFor) {
      await this.teardownChild();
    }

    const createSharedTransportSlot = (): AcpTransportSlot => {
      const getChild = () => this.child;
      const setChild = (value: ChildProcessWithoutNullStreams | null) => { this.child = value; };
      const getConnection = () => this.connection;
      const setConnection = (value: AcpClientConnection | null) => {
        this.connection = value;
        if (this.sharedAuthFailedConnection !== value) {
          this.sharedAuthFailedError = null;
          this.sharedAuthFailedConnection = null;
        }
      };
      const getInitPromise = () => this.initPromise;
      const setInitPromise = (value: Promise<void> | null) => { this.initPromise = value; };
      const getSessionListSupported = () => this.sessionListSupported;
      const setSessionListSupported = (value: boolean) => { this.sessionListSupported = value; };
      const getSystemPromptMetaAppendSupported = () => this.systemPromptMetaAppendSupported;
      const setSystemPromptMetaAppendSupported = (value: boolean) => { this.systemPromptMetaAppendSupported = value; };
      const getStderrTail = () => this.sharedStderrTail;
      const setStderrTail = (value: string) => { this.sharedStderrTail = value; };
      const getStderrTruncated = () => this.sharedStderrTruncated;
      const setStderrTruncated = (value: boolean) => { this.sharedStderrTruncated = value; };
      return {
        get child() { return getChild(); },
        set child(value) { setChild(value); },
        get connection() { return getConnection(); },
        set connection(value) { setConnection(value); },
        get initPromise() { return getInitPromise(); },
        set initPromise(value) { setInitPromise(value); },
        get sessionListSupported() { return getSessionListSupported(); },
        set sessionListSupported(value) { setSessionListSupported(value); },
        get systemPromptMetaAppendSupported() { return getSystemPromptMetaAppendSupported(); },
        set systemPromptMetaAppendSupported(value) { setSystemPromptMetaAppendSupported(value); },
        get stderrTail() { return getStderrTail(); },
        set stderrTail(value) { setStderrTail(value); },
        get stderrTruncated() { return getStderrTruncated(); },
        set stderrTruncated(value) { setStderrTruncated(value); },
      };
    };
    const transport: AcpTransportSlot = isolatedFor
      ? isolatedFor.transport
      : createSharedTransportSlot();

    const resolved = this.resolveAcpExecutable(
      config,
      (!isolatedFor || this.profile.perSessionTransport) && options?.refreshExecutable
        ? { refresh: true }
        : undefined,
    );
    const spawnCwd = resolveAcpSpawnCwd(isolatedFor?.state.cwd);
    const fingerprint = captureExecutableFingerprint(resolved.executable, resolved.prependArgs[0]);
    if (!isolatedFor) {
      this.sharedHasStartedOnce = true;
      this.sharedExecutableFingerprint = fingerprint;
      this.sharedSpawnedCwd = spawnCwd;
      this.pendingSharedRecycle = false;
      this.pendingSharedAuthReset = false;
      this.sharedAuthFailedError = null;
      this.sharedAuthFailedConnection = null;
      this.sharedAuthFailedServerToken = null;
    } else {
      isolatedFor.transport.executableFingerprint = fingerprint;
      isolatedFor.transport.spawnedCwd = spawnCwd;
    }
    const acpArgs = this.buildAcpArgs(config, isolatedFor?.incognitoEnv?.acpFlags);
    const env: NodeJS.ProcessEnv = this.resolveEffectiveEnv(isolatedFor?.state, {
      config,
      isolated: Boolean(isolatedFor),
      incognitoEnv: isolatedFor?.incognitoEnv?.env,
    });
    if (spawnCwd) {
      env.PWD = spawnCwd;
    }
    if (process.platform !== 'win32') {
      const envHome = typeof env.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : undefined;
      env.PATH = normalizeAcpPosixPath(typeof env.PATH === 'string' ? env.PATH : undefined, envHome);
    }
    if (this.id === AGY_SDK_PROVIDER_ID) {
      applyHeadlessLinuxAgyAuthEnv(env);
    }
    const prepared = prepareSpawnCommand(resolved, acpArgs, env);
    const child = spawnWithLinuxOomProtection(prepared.command, prepared.args, {
      // Own process group and session on POSIX. A reparented descendant keeps
      // its PGID but loses its PPID, so after the agent parent dies this is the
      // only ownership token teardown still has. Without it the eight vitest
      // workers of the incident were unreachable on PPID=1.
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(spawnCwd ? { cwd: spawnCwd } : {}),
      env,
      shell: false,
      ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      windowsHide: true,
    });
    transport.child = child;
    const childMetaWrite = isolatedFor?.incognitoEnv && typeof child.pid === 'number' && child.pid > 0
      ? isolatedFor.incognitoEnv.registerChildProcess(child.pid, process.platform !== 'win32')
      : Promise.resolve();
    const spawnFailure = new Promise<never>((_resolve, reject) => {
      child.once('error', reject);
    });

    const stderrDecoder = new StringDecoder('utf8');
    let stderrTail = '';
    let stderrTruncated = false;
    transport.stderrTail = '';
    transport.stderrTruncated = false;
    const appendStderrText = (decoded: string): void => {
      if (!decoded) return;
      if (decoded.length >= ACP_MODEL_CATALOG_STDERR_TAIL_MAX_CHARS) {
        stderrTruncated = true;
        stderrTail = decoded.slice(-ACP_MODEL_CATALOG_STDERR_TAIL_MAX_CHARS);
      } else {
        const combined = `${stderrTail}${decoded}`;
        if (combined.length > ACP_MODEL_CATALOG_STDERR_TAIL_MAX_CHARS) {
          stderrTruncated = true;
          stderrTail = combined.slice(-ACP_MODEL_CATALOG_STDERR_TAIL_MAX_CHARS);
        } else {
          stderrTail = combined;
        }
      }
      transport.stderrTail = stderrTail;
      transport.stderrTruncated = stderrTruncated;
    };
    child.stderr.on('data', (chunk: Buffer | string) => {
      const decoded = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      if (!decoded) return;
      appendStderrText(decoded);
      // Kimi CLI writes verbose startup noise to stderr. Keep it at debug to
      // avoid polluting normal daemon logs.
      logger.debug({ provider: this.id, stderrBytes: Buffer.byteLength(chunk) }, `${this.profile.displayName} ACP stderr`);
    });
    child.stderr.once('end', () => {
      const flushed = stderrDecoder.end();
      if (flushed) appendStderrText(flushed);
    });

    const handleChildFailure = (err: Error, isSpawnError: boolean, errorCode?: string): void => {
      if (this.isDisconnecting || transport.child !== child) return;
      if (isSpawnError) {
        logger.error(
          { provider: this.id, errorCode: errorCode ?? 'spawn_failed' },
          `${this.profile.displayName} ACP spawn error`,
        );
      }
      if (isolatedFor) {
        const sid = isolatedFor.sessionId;
        if (this.sessions.get(sid) === isolatedFor.state) {
          this.cancelPendingApprovals(sid);
          if (this.clearSessionWorkAfterFailure(sid)) {
            this.emitError(sid, this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, err.message, true));
          }
        }
        void this.disposeIsolatedSession(isolatedFor.state, {
          preserveResumeId: !isolatedFor.state.incognito,
        });
        return;
      }
      this.cancelPendingApprovals();
      const sessions = [...this.sessions.keys()];
      for (const sid of sessions) {
        const state = this.sessions.get(sid);
        if (state?.incognito) continue;
        if (state) {
          state.sessionSystemTextInjected = undefined;
          state.sessionSystemTextMetaDelivered = undefined;
          state.agySlotBIdentityOverride = undefined;
          state.agyContextUsageMetaSeeded = undefined;
        }
        if (this.clearSessionWorkAfterFailure(sid)) {
          this.emitError(sid, this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, err.message, true));
        }
      }
      transport.child = null;
      transport.connection = null;
      transport.initPromise = null;
      transport.sessionListSupported = false;
      transport.systemPromptMetaAppendSupported = false;
    };

    child.on('exit', (code, signal) => {
      const err = new Error(`${this.profile.displayName} ACP server exited with code=${code} signal=${signal}`);
      handleChildFailure(err, false);
    });
    child.on('error', (err) => {
      handleChildFailure(err, true, (err as NodeJS.ErrnoException).code);
    });

    // `ndJsonStream` wants Web streams; convert the Node stdio streams. Filter
    // non-JSON lines out of the agent's stdout first so a chatty CLI can't make
    // the SDK's ndjson reader console.error-spam on every unparseable line.
    const writable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
    const readable = Readable.toWeb(
      filterAcpJsonLines(gateChildStream(child.stdout), (line, n) => {
        if (n === 1 || n % 200 === 0) {
          logger.debug(
            {
              provider: this.id,
              droppedCount: n,
              ...(this.profile.privacySafeErrors ? {} : { sample: line.slice(0, 200) }),
            },
            `${this.profile.displayName} ACP: dropped non-JSON stdout line`,
          );
        }
      }),
    ) as ReadableStream<Uint8Array>;
    const rawStream = ndJsonStream(writable, readable);
    const { stream, reserveSlot, pendingPromptWrites, releaseAllSlots } = this.wrapAcpWireStream(rawStream);
    child.once('exit', releaseAllSlots);
    child.once('error', releaseAllSlots);

    // Construct the ACP connection. The adapter registers typed request/notification
    // handlers plus raw wildcard fallbacks on the @agentclientprotocol/sdk app.
    const connection = createAcpClientConnection(this.createClientImpl(child, isolatedFor?.transport), stream);
    transport.connection = connection;
    this.promptWriteQueues.set(connection, Object.assign(pendingPromptWrites, { reserveSlot }));

    // Kick off initialize once; all subsequent calls await the same promise.
    const initPromise = (async () => {
      const result = await connection.initialize({
        // Protocol version number. 1 is the current major; the agent tells us
        // what it supports in the response but for now we only talk 1.
        protocolVersion: 1,
        clientInfo: { name: 'imcodes', version: '1.0.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          // `terminal` is a boolean in current ACP schema. Leave off — we don't
          // provide a client-side terminal.
          terminal: false,
        },
      });
      logger.info(
        { provider: this.id, agentInfo: result.agentInfo, caps: result.agentCapabilities },
        `${this.profile.displayName} ACP initialized`,
      );
      transport.sessionListSupported = result.agentCapabilities?.sessionCapabilities?.list != null;
      transport.systemPromptMetaAppendSupported = isSystemPromptMetaAppendSupported(result.agentCapabilities);
      await this.validateConnectedAgent(result as unknown as Record<string, unknown>, config);
    })().catch((err: unknown) => {
      logger.error(
        { provider: this.id, errorCode: getPrivacySafeErrorCode(err) },
        `${this.profile.displayName} ACP initialize failed`,
      );
      throw err;
    });
    transport.initPromise = initPromise;

    let initTimer: ReturnType<typeof setTimeout> | undefined;
    const initTimeout = new Promise<never>((_resolve, reject) => {
      initTimer = setTimeout(
        () => reject(new Error(`${this.profile.displayName} ACP initialization timed out`)),
        15_000,
      );
      initTimer.unref?.();
    });
    try {
      await Promise.race([initPromise, spawnFailure, initTimeout]);
      await childMetaWrite;
    } catch (error) {
      if (isolatedFor) {
        await this.disposeIsolatedSession(isolatedFor.state, {
          preserveResumeId: !isolatedFor.state.incognito,
        });
      } else {
        await this.teardownChild();
      }
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw this.makeError(
          PROVIDER_ERROR_CODES.CONFIG_ERROR,
          `${this.profile.displayName} CLI is unavailable. Install the official CLI and authenticate before starting a session.`,
          false,
        );
      }
      throw this.mapStartError(error, stderrTail);
    } finally {
      if (initTimer) clearTimeout(initTimer);
    }
  }

  protected mapStartError(error: unknown, _stderrTail: string): unknown {
    return error;
  }

  protected mapExplicitCliStartAuthError(
    error: unknown,
    stderrTail: string,
    message = `${this.profile.displayName} authentication is required. Complete the official CLI login and retry.`,
  ): unknown {
    if (isExplicitCliAuthFailure(error, stderrTail)) {
      return this.makeError(PROVIDER_ERROR_CODES.AUTH_FAILED, message, false);
    }
    return error;
  }

  /** Build the Client handler impl passed to createAcpClientConnection. The SDK invokes
   *  these methods when the agent sends us requests/notifications. */
  /** Return true when ACP permission requests should wait for human approval instead of auto-approving. */
  protected shouldBridgePermission(
    config: ProviderConfig | null,
    state?: Pick<KimiSdkSessionState, 'dangerouslySkipPermissions'>,
  ): boolean {
    if (state?.dangerouslySkipPermissions === false) return true;
    if (state?.dangerouslySkipPermissions === true) return false;
    if (config?.dangerouslySkipPermissions === false) return true;
    if (config?.dangerouslySkipPermissions === true) return false;
    return this.profile.approval === 'bridge';
  }

  private createClientImpl(
    child?: ChildProcessWithoutNullStreams,
    isolatedTransport?: AcpTransportSlot,
    owner?: { routeId: string; state: KimiSdkSessionState; transport: IsolatedAcpTransport },
  ): AcpClientHandlers {
    const isCurrentChild = () => !child || (isolatedTransport ? isolatedTransport.child === child : this.child === child);
    return {
      requestPermission: async (
        params: RequestPermissionRequest,
      ): Promise<RequestPermissionResponse> => {
        if (!isCurrentChild()) return { outcome: { outcome: 'cancelled' } };
        const options = normalizeAcpPermissionOptions(params.options);
        const resolved = this.resolveEventOwner(params.sessionId, owner);
        if (owner && !resolved) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const routeId = resolved?.routeId;
        const state = resolved?.state;
        const requireSingleUse = Boolean(this.toolExecutionGuard);
        if (this.toolExecutionGuard) {
          if (!routeId) {
            return selectAcpPermissionDenyResponse(options);
          }
          const guardOutcome = await evaluateAcpToolExecutionGuard({
            guard: this.toolExecutionGuard,
            participantTurnResolver: this.participantTurnResolver,
            providerId: this.id,
            sessionKey: routeId,
            cwd: state?.cwd,
            params,
          });
          if (!guardOutcome.allow) {
            return selectAcpPermissionDenyResponse(options);
          }
        }
        if (this.shouldBridgePermission(this.config, state)) {
          return this.bridgePermissionRequest(params, options, requireSingleUse, owner);
        }
        const selected = selectAcpPermissionAllowOption(options, requireSingleUse);
        if (selected) {
          logger.info(
            { provider: this.id, sessionId: params.sessionId, optionId: selected.optionId, toolCall: params.toolCall?.title },
            `${this.profile.displayName} ACP permission auto-approved`,
          );
          return { outcome: { outcome: 'selected', optionId: selected.optionId } };
        }
        logger.warn(
          { provider: this.id, sessionId: params.sessionId, toolCall: params.toolCall?.title },
          `${this.profile.displayName} ACP requestPermission had no allow option; cancelling`,
        );
        return { outcome: { outcome: 'cancelled' } };
      },
      sessionUpdate: async (params: SessionNotification): Promise<void> => {
        if (isCurrentChild()) this.enqueueSessionUpdate(params, owner);
      },
      extNotification: async (method: string, _params: Record<string, unknown>): Promise<void> => {
        if (method === '_x.ai/models/update' && _params && typeof _params === 'object') {
          this.cacheModelsFromSessionResponse({ models: _params as { currentModelId?: string | null; availableModels?: Array<Record<string, unknown>> } });
          return;
        }
        if ((method === '_x.ai/session/update' || method === '_imcodes/session/update') && _params && typeof _params === 'object') {
          if (isCurrentChild()) this.enqueueSessionUpdate(_params as unknown as SessionNotification, owner);
          return;
        }
        // Grok publishes MCP catalog refreshes through an xAI extension. The
        // provider does not need the payload because managed MCP state is
        // already owned by the session configuration, but registering the
        // extension handler prevents spurious JSON-RPC method-not-found noise.
        if (method !== '_x.ai/mcp/servers_updated') {
          logger.debug({ provider: this.id, method }, 'Ignored ACP extension notification');
        }
      },
      // Provide `readTextFile`/`writeTextFile` stubs so that if the agent ever
      // tries to call them despite our caps advertising false, we fail loudly
      // instead of hanging. These throw RequestError so the JSON-RPC layer
      // reports a proper error code to the agent.
      readTextFile: async (_params: ReadTextFileRequest): Promise<ReadTextFileResponse> => {
        throw new RequestError(-32601, 'Method not available — client fs capability disabled');
      },
      writeTextFile: async (_params: WriteTextFileRequest): Promise<WriteTextFileResponse> => {
        throw new RequestError(-32601, 'Method not available — client fs capability disabled');
      },
    };
  }

  // ── Prompt turn orchestration ───────────────────────────────────────────

  private async startTurn(
    sessionId: string,
    state: KimiSdkSessionState,
    payload: ProviderContextPayload,
    generation: number,
  ): Promise<void> {
    this.clearCancelGraceTimer(state);
    let complete!: () => void;
    const terminal = new Promise<void>(resolve => { complete = resolve; });
    this.steeringRunTerminals.set(state, { terminal, complete });
    if (this.id === AGY_SDK_PROVIDER_ID) {
      state.agySuppressedAcpText = undefined;
      clearAgyStreamTimeoutState(state);
      state.lastThoughtAt = undefined;
      state.agyPendingNativeQuestionAtTurnStart = state.agyPendingNativeQuestion;
      (state.agyForeground ??= new AgyForegroundOwnership()).beginTurn();
    }
    state.promptInFlight = true;
    clearAgyNativeToolOrder(state);
    state.agyTurnStartedAtMs = Date.now();
    state.promptSubmittedGeneration = null;
    (state.activePromptGenerations ??= new Set()).add(generation);
    let promptDispatched = false;
    try {
      const resolveSessionSystemText = () => getProviderSystemTextParts(rematerializeOutboundPayload(payload)).sessionSystemText;
      await this.ensureSessionReady(sessionId, state, {
        resolveSessionSystemText,
        syncMetaOnLoaded: true,
        expectedGeneration: generation,
      });
      this.assertCurrentSession(sessionId, state, undefined, generation);
      await this.startAgyBridge(sessionId, state);
      this.assertCurrentSession(sessionId, state, undefined, generation);
      await this.checkSessionCompaction(sessionId);
      this.assertCurrentSession(sessionId, state, undefined, generation);
      if (state.agyForeground?.hasInteractiveContinuation()) {
        // Process already-written input/peer boundaries before taking the new
        // prompt cursor, including a read from a just-rotated transcript.
        await state.agyBridges?.get(state.acpSessionId!)?.flush();
        this.assertCurrentSession(sessionId, state, undefined, generation);
      }
      // Re-materialize outbound payload synchronously right before prompt construction so any
      // revocation/actor shift during async session readiness/compaction drops protected identity.
      const outboundRebuilder = getTurnPayloadSystemPromptRebuilder(payload);
      if (outboundRebuilder) {
        const rematerialized = outboundRebuilder.rematerializeOutbound();
        if (rematerialized !== payload) {
          payload = rematerialized;
        }
      }
      const effectiveSessionSystemText = getProviderSystemTextParts(payload).sessionSystemText;
      const effectiveContractKey = sessionSystemContractKey(effectiveSessionSystemText);
      // Start the turn's delta buffer clean. (During loadSession the replay
      // flag already suppresses accumulation; this belt-and-suspenders reset
      // also catches any stray state left by a prior turn that errored out
      // before settleTurn ran.)
      state.currentText = '';
      state.currentMessageId = null;
      state.turnModel = this.profile.strictModelSelection ? state.confirmedModel : undefined;
      const metaAppendSupported = this.supportsSystemPromptMetaForState(state);
      const deliveredViaMeta = Boolean(
        metaAppendSupported
        && (
          effectiveContractKey === undefined
            ? !state.sessionSystemTextMetaDelivered
            : state.sessionSystemTextMetaDelivered && state.sessionSystemTextInjected === effectiveContractKey
        ),
      );
      payload = rematerializeOutboundPayload(payload);
      const isSlashControl = isSlashControlCommandText(payload.userMessage);
      const latestSessionSystemText = getProviderSystemTextParts(payload).sessionSystemText;
      const includeSessionSystemText = isSlashControl || deliveredViaMeta
        ? false
        : shouldInjectSessionSystemContract(state.sessionSystemTextInjected, latestSessionSystemText);
      const compactControl = isSessionControlCommandText(payload.userMessage, 'compact');
      if (this.id === AGY_SDK_PROVIDER_ID) {
        state.agyCompactControl = compactControl;
      }
      const promptBlocks = isSlashControl
        ? [{ type: 'text' as const, text: payload.assembledMessage || payload.userMessage }]
        : this.buildPromptContent(payload, includeSessionSystemText);
      if (this.id === AGY_SDK_PROVIDER_ID) {
        const meter = state.agyContextUsage ??= new AgyContextUsage();
        meter.beginPrompt(
          isSlashControl
            ? (payload.assembledMessage || payload.userMessage)
            : composeMessageSideProviderPrompt(payload, { includeSessionSystemText }),
        );
        if (deliveredViaMeta && effectiveSessionSystemText && !state.agyContextUsageMetaSeeded) {
          meter.addText(effectiveSessionSystemText);
          state.agyContextUsageMetaSeeded = true;
        }
      }

      // Long-lived call — invoking it submits A; its Promise resolves only
      // when the turn ends.  Publish the generation-scoped admission boundary
      // before returning from send(), then settle asynchronously.
      const connection = this.connectionForState(state);
      this.assertCurrentSession(sessionId, state, connection, generation);
      const activeAuthError = this.getActiveAuthFailedError(state, connection);
      if (activeAuthError) {
        throw activeAuthError;
      }
      if (this.id === AGY_SDK_PROVIDER_ID) {
        const promptText = promptBlocks.map(b => b.type === 'text' ? b.text : '').join('');
        const rawAlias = payload.assembledMessage.trim();
        const companionAliases = rawAlias && rawAlias !== promptText.trim() ? [payload.assembledMessage] : undefined;
        (state.agyForeground ??= new AgyForegroundOwnership()).register(
          generation,
          promptText,
          false,
          state.agyBridges?.get(state.acpSessionId!)?.currentCursor(),
          companionAliases,
        );
      }
      const turn = this.withAcpDiagnostics(ACP_ERROR_PHASE.PROMPT, () => connection!.prompt({
        sessionId: state.acpSessionId!,
        prompt: promptBlocks,
        messageId: randomUUID(),
      }));
      promptDispatched = true;
      this.promptTerminals.set(state, turn);
      this.trackPromptSettlement(
        connection!,
        state.acpSessionId!,
        state,
        turn,
        (result: PromptResponse) => {
          if (this.profile.steeringPrompts && !state.activePromptGenerations?.has(generation)) return;
          return this.settleOwnedAcpPrompt(sessionId, state, generation, result,
            includeSessionSystemText ? effectiveContractKey : undefined, compactControl);
        },
        (err: unknown) => {
          this.failTurn(sessionId, state, generation, err);
        },
      );
      if (!await this.waitForAcpWrite(connection!, true)) {
        if (!this.profile.steeringPrompts) state.activePromptGenerations?.delete(generation);
        if (this.usesIsolatedTransport(state) && this.sessions.get(sessionId) === state) {
          void this.disposeIsolatedSession(state, { preserveResumeId: !state.incognito });
        }
        throw this.makeError(
          PROVIDER_ERROR_CODES.CONNECTION_LOST,
          `${this.profile.displayName} ACP prompt write failed`,
          true,
        );
      }
      if (state.turnGeneration === generation) {
        if (state.settledGeneration !== generation && state.promptInFlight) {
          state.promptSubmittedGeneration = generation;
          if (this.profile.strictModelSelection && state.turnModel) {
            this.emitSessionInfo(sessionId, { model: state.turnModel });
          }
        } else if (state.settledGeneration === generation && !state.stoppedByCancel && this.profile.strictModelSelection && state.turnModel) {
          this.emitSessionInfo(sessionId, { model: state.turnModel });
        }
      }
    } catch (err) {
      if (!promptDispatched && err instanceof SharedContextDispatchError) {
        this.failTurn(sessionId, state, generation, err, { emitError: false });
        throw err;
      }
      const wasCancelled = state.cancelled;
      this.failTurn(sessionId, state, generation, err);
      const normalized = this.normalizeError(err, state);
      if (this.isMultiplexedActive() && wasCancelled && normalized.code === PROVIDER_ERROR_CODES.AUTH_FAILED) {
        throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, `${this.profile.displayName} turn cancelled`, true);
      }
      throw normalized;
    }
  }

  private async settleOwnedAcpPrompt(sessionId: string, state: KimiSdkSessionState, generation: number,
    result: PromptResponse, contractKey?: string, compactControl = false): Promise<void> {
    const owner = state.agyForeground;
    try {
      if (this.id === AGY_SDK_PROVIDER_ID) await state.agyBridges?.get(state.acpSessionId!)?.flush();
      this.assertCurrentSession(sessionId,state);
      if (!state.activePromptGenerations?.has(generation)) return;
      let attributedRow: AgyTranscriptRow | undefined;
      if (owner && !owner.authoritative && state.activePromptGenerations.size === 1
        && result.stopReason !== 'cancelled' && !compactControl) {
        // A question may settle while ACP is still the text authority, then
        // its absorbed answer can invoke a native subagent. Remember the
        // native interactive boundary without changing ACP's output path.
        const targetGeneration = owner.resolveAggregateGeneration(generation);
        const settledRow = owner.settle(targetGeneration);
        const terminalError = owner.getTerminalError(targetGeneration);
        const hasVisibleOutput = Boolean(
          state.currentText.trim()
          || state.agyLastFinalizedStep
          || settledRow?.content?.trim(),
        );
        if (!hasVisibleOutput && !state.cancelled && terminalError?.type === 'ERROR_MESSAGE') {
          const terminalErrorText = getAgyTranscriptErrorText(terminalError);
          throw this.classifyAgyUnattributedFailure(terminalErrorText, {
            surfaceErrorText: Boolean(terminalErrorText),
          });
        }
      }
      if (owner?.authoritative
        && state.activePromptGenerations.size === 1
        && result.stopReason !== 'cancelled'
        && !compactControl) {
        const suppressedText = state.agySuppressedAcpText?.trim();
        const isStandaloneUsageLimit = Boolean(
          suppressedText
          && isAgyUsageLimitNoticeText(suppressedText),
        );
        let targetGeneration = owner.resolveAggregateGeneration(generation);
        while (true) {
          const settledNow = owner.settle(targetGeneration);
          if (isStandaloneUsageLimit && !settledNow && !owner.hasBoundSuccessor(targetGeneration)) {
            throw this.classifyAgyUnattributedFailure(suppressedText);
          }
          const output = await owner.output(targetGeneration);
          this.assertCurrentSession(sessionId,state);
          if (!state.activePromptGenerations?.has(generation)) return;
          if (state.activePromptGenerations.size > 1) break;
          if (owner.hasBoundSuccessor(targetGeneration)) {
            targetGeneration = owner.resolveAggregateGeneration(targetGeneration);
            continue;
          }
          if (!output) {
            const terminalError = owner.getTerminalError(targetGeneration);
            const terminalErrorText = terminalError ? getAgyTranscriptErrorText(terminalError) : undefined;
            const fallbackMessage = terminalErrorText || state.agySuppressedAcpText?.trim();
            throw this.classifyAgyUnattributedFailure(fallbackMessage, {
              surfaceErrorText: Boolean(terminalErrorText && terminalError?.type === 'ERROR_MESSAGE'),
            });
          }
          attributedRow = output;
          break;
        }
      }
      if (owner?.authoritative && state.activePromptGenerations.size === 1) {
        const row = attributedRow ?? owner.latest?.row;
        const text = compactControl ? '' : row?.content ?? '';
        // In async mode every published parent byte comes from the associated
        // native lane. Late ACP text/usage/turn_completed never enter here.
        const alreadyEmittedRow = row !== undefined && state.agyEmittedTextSteps?.has(row.step_index) === true;
        const supersededByNewerEmittedStep = row !== undefined
          && state.agyLastEmittedStepIndex !== undefined
          && row.step_index < state.agyLastEmittedStepIndex
          && Boolean(state.currentText || state.agyLastFinalizedStep);
        if (compactControl) {
          state.currentText = '';
          state.currentMessageId ??= row ? `${state.acpSessionId}:step:${row.step_index}` : null;
          state.agyLastFinalizedStep = undefined;
        } else if (alreadyEmittedRow || supersededByNewerEmittedStep) {
          // Step (or a newer post-lane step emitted during promptInFlight) was already
          // emitted by handleAgyTranscriptRow; keep finalized/buffered state intact.
        } else if (!text && (state.currentText || state.agyLastFinalizedStep)) {
          // Trailing empty tool row after earlier streamed/finalized prose in the same turn; preserve
          // the bubble so settleTurn settles it cleanly instead of erasing it.
        } else {
          const nextMessageId = row ? `${state.acpSessionId}:step:${row.step_index}` : state.currentMessageId;
          const sameMessage = Boolean(nextMessageId && state.currentMessageId === nextMessageId);
          const prior = sameMessage ? state.currentText : '';
          if (row && text.trim()) this.rememberAgyEmittedTextStep(state, row.step_index);
          state.currentMessageId = nextMessageId ?? null;
          state.currentText = text;
          const delta = prior && text.startsWith(prior) ? text.slice(prior.length) : text;
          if (delta.trim()) for (const cb of this.deltaCallbacks) cb(sessionId,{
            messageId:state.currentMessageId!,type:'text',delta,role:'assistant'});
        }
      }
      this.capturePromptUsage(state,result);
      this.settleTurn(sessionId,state,generation,result.stopReason,contractKey,compactControl);
    } finally {
      if ((state.activePromptGenerations?.size ?? 0) === 0) owner?.releaseTurn();
    }
  }

  private capturePromptUsage(state: KimiSdkSessionState, result: PromptResponse): void {
    if (!this.profile.steeringPrompts || !result.usage) return;
    const usage = result.usage as unknown as Record<string, unknown>;
    const total = state.steeringUsage ??= {};
    // Superseded AG RPCs can carry the tokens spent BEFORE steering. The
    // latest RPC accounts only its continuation, not the entire run.
    for (const field of ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens', 'totalTokens']) {
      const value = usage[field];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) total[field] = (total[field] ?? 0) + value;
    }
    state.lastTurnUsage = total;
  }

  private failTurn(
    sessionId: string,
    state: KimiSdkSessionState,
    generation: number,
    error: unknown,
    options?: { emitError?: boolean },
  ): void {
    if (this.sessions.get(sessionId) !== state) return;
    const run = this.steeringRunTerminals.get(state);
    if (this.profile.steeringPrompts) {
      if (!state.activePromptGenerations?.delete(generation)) return;
      state.steeringFailure ??= error;
      if (state.agyForeground && !state.agyForeground.hasBoundInput(generation)) {
        state.agyForeground.release(generation);
      }
      // A rejected steering request is NOT proof that the original task or
      // another admitted prompt stopped. Retain busy/text/tools until all
      // native RPCs settle (connection death rejects them all as well).
      if (state.activePromptGenerations.size > 0 || state.autonomousTurnGeneration !== undefined) return;
      error = state.steeringFailure;
      state.steeringFailure = undefined;
      state.steeringTerminal = undefined;
    } else if (state.settledGeneration >= generation) return;
    const wasCancelled = state.cancelled;
    const preFailConnection = this.connectionForState(state);
    if (this.id === AGY_SDK_PROVIDER_ID) this.interruptAndCloseAgyBridges(sessionId, state);
    this.clearCancelGraceTimer(state);
    state.settledGeneration = state.turnGeneration;
    state.activePromptGenerations?.clear();
    state.autonomousTurnGeneration = undefined;
    state.promptInFlight = false;
    state.promptSubmittedGeneration = null;
    const previousTurnModel = state.turnModel;
    state.turnModel = undefined;
    state.cancelled = false;
    state.stoppedByCancel = options?.emitError !== false;
    state.agyCompactControl = undefined;
    state.agySuppressedAcpText = undefined;
    state.agyLastEmittedStepIndex = undefined;
    clearAgyStreamTimeoutState(state);
    state.lastThoughtAt = undefined;
    state.agyPendingNativeQuestion = undefined;
    state.agyPendingNativeQuestionAtTurnStart = undefined;
    this.retireOpenToolCalls(sessionId, state, {
      terminalStatus: 'errored',
      terminalReason: 'provider_error',
      decisionReason: 'turn_failed',
    });
    if (options?.emitError !== false && !this.supportsSystemPromptMetaForState(state)) {
      state.sessionSystemTextInjected = undefined;
    }
    this.cancelPendingApprovals(sessionId);
    const rawNormalizedError = this.normalizeError(error, state);
    const normalizedError = (
      this.isMultiplexedActive()
      && wasCancelled
      && rawNormalizedError.code === PROVIDER_ERROR_CODES.AUTH_FAILED
    )
      ? this.makeError(PROVIDER_ERROR_CODES.CANCELLED, `${this.profile.displayName} turn cancelled`, true)
      : rawNormalizedError;
    if (
      !this.isDisconnecting
      && !wasCancelled
      && !state.incognito
      && normalizedError.code === PROVIDER_ERROR_CODES.AUTH_FAILED
    ) {
      if (this.isMultiplexedActive()) {
        this.recordAuthFailureForOwner(sessionId, state, preFailConnection, normalizedError, {
          allowImmediateRecycle: false,
          wasCancelled,
        });
      } else if (
        this.profile.perSessionTransport === true
        && Boolean(state.isolatedTransport || state.isolatedDisposeInFlight)
      ) {
        if (this.isSessionBusy(state.routeId, state)) {
          state.pendingAuthRecycle = true;
        } else {
          state.pendingAuthRecycle = false;
          void this.recycleIsolatedSessionForAuth(state).catch((err) => {
            logger.warn({ provider: this.id, routeId: state.routeId, ...this.errorLogFields(err) }, `${this.profile.displayName} isolated auth failure teardown failed`);
          });
        }
      }
    }
    this.maybeDrainPendingAuthRecycle(state.routeId, state);
    state.lastStatusSignature = null;
    this.clearStatus(sessionId, state);
    run?.complete();
    state.lastActivityAt = Date.now();
    this.refreshIdleHibernateTimer();
    if (this.isDisconnecting) return;
    if (options?.emitError !== false) {
      this.emitError(sessionId, normalizedError);
    }
    this.reconcileStrictSessionModelOnIdle(sessionId, state, previousTurnModel);
    this.scheduleDeferredSharedRecycleIfDrained();
  }

  private assertCurrentSession(
    sessionId: string,
    state: KimiSdkSessionState,
    connection?: AcpClientConnection | null,
    expectedGeneration?: number,
  ): void {
    const resolvedConn = connection === undefined ? this.connectionForState(state) : connection;
    if (
      this.sessions.get(sessionId) !== state
      || state.cancelled
      || (expectedGeneration !== undefined && (state.turnGeneration !== expectedGeneration || state.settledGeneration >= expectedGeneration))
      || !resolvedConn
      || this.connectionForState(state) !== resolvedConn
    ) {
      throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'ACP session owner changed or stopped', true);
    }
  }

  /** Create the session on the agent if it doesn't exist yet, otherwise
   *  resume it. Applies Kimi's `default` mode once per session. */
  private async ensureSessionReady(
    sessionId: string,
    state: KimiSdkSessionState,
    sessionSystemOptions?: {
      sessionSystemText?: string;
      resolveSessionSystemText?: () => string | undefined;
      syncMetaOnLoaded?: boolean;
      expectedGeneration?: number;
    },
  ): Promise<void> {
    const resolveFreshSystemText = (): string | undefined => (
      sessionSystemOptions?.resolveSessionSystemText
        ? sessionSystemOptions.resolveSessionSystemText()
        : sessionSystemOptions?.sessionSystemText
    )?.trim() || undefined;
    const expectedGeneration = sessionSystemOptions?.expectedGeneration;
    if (state.isolatedDisposeInFlight) {
      await state.isolatedDisposeInFlight;
    }
    if (
      this.sessions.get(sessionId) !== state
      || state.cancelled
      || (expectedGeneration !== undefined && (state.turnGeneration !== expectedGeneration || state.settledGeneration >= expectedGeneration))
    ) {
      throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'ACP session owner changed or stopped', true);
    }
    if (state.incognito) {
      if (state.disposed) {
        throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, 'Incognito session has been terminated; start a fresh session.', false);
      }
      if (state.acpSessionId && !state.loaded) {
        throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Incognito conversation cannot be resumed; start a new session.', false);
      }
    }

    let beforeNativeStartRan = false;
    let sharedRecycleRetried = false;
    let emptyCatalogRetried = false;
    let lastCatalogFailure: { detail: string; specific: boolean } | undefined;
    const isReadyOwnerActive = (): boolean => (
      this.sessions.get(sessionId) === state
      && !state.cancelled
      && (expectedGeneration === undefined || (state.turnGeneration === expectedGeneration && state.settledGeneration < expectedGeneration))
    );
    const assertReadyOwner = (): void => {
      if (!isReadyOwnerActive()) {
        throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'ACP session owner changed or stopped', true);
      }
    };

    while (true) {
      assertReadyOwner();
      const releaseReady = !state.incognito ? this.beginSharedSessionReady(sessionId) : undefined;
      try {
        if (state.incognito) {
          const existingTransport = state.isolatedTransport;
          if (!existingTransport?.connection || !existingTransport.child || existingTransport.child.killed || existingTransport.child.exitCode !== null) {
            await this.startIsolatedAcpServer(sessionId, state, assertReadyOwner);
          }
        } else if (this.isMultiplexedActive()) {
          const mux = this.getMultiplexedTransport()!;
          const existingTransport = state.isolatedTransport;
          const currentServerToken = mux.getServerToken();
          const sharedAuthPoisoned = Boolean(
            this.sharedAuthFailedError
            && this.sharedAuthFailedServerToken
            && this.sharedAuthFailedServerToken === currentServerToken,
          );
          const exeChanged = mux.hasServerExecutableChanged();
          if (!state.loaded && (this.pendingSharedRecycle || sharedAuthPoisoned || exeChanged)) {
            if (this.hasActiveSharedSessionWork(sessionId)) {
              this.pendingSharedRecycle = true;
              if (sharedAuthPoisoned) this.pendingSharedAuthReset = true;
            } else {
              await this.recycleSharedAcpServer(
                sharedAuthPoisoned
                  ? 'auth_refreshed'
                  : this.pendingSharedRecycle
                    ? 'deferred_drain'
                    : 'binary_changed',
                sessionId,
              );
            }
          }
          assertReadyOwner();
          if (!this.isMultiplexedActive()) {
            // Fell back to shared stdio during recycle/startup; re-enter loop on stdio branch.
            continue;
          }
          const refreshedToken = mux.getServerToken();
          const slotAlive = Boolean(
            existingTransport?.connection
            && existingTransport.multiplexedHandle
            && mux.isServerAlive()
            && existingTransport.multiplexedServerToken === refreshedToken,
          );
          if (!slotAlive) {
            const opened = await this.openMultiplexedSessionTransport(sessionId, state, assertReadyOwner);
            if (!opened) {
              continue;
            }
          }
        } else if (this.profile.perSessionTransport) {
          const existingTransport = state.isolatedTransport;
          const alive = Boolean(
            existingTransport?.connection
            && existingTransport.child
            && !existingTransport.child.killed
            && existingTransport.child.exitCode === null,
          );
          const targetSpawnCwd = canonicalExistingDirectory(state.cwd);
          const cwdChanged = Boolean(
            existingTransport?.spawnedCwd
            && targetSpawnCwd
            && targetSpawnCwd !== existingTransport.spawnedCwd,
          );
          if (alive && (this.hasExecutableFingerprintChanged(existingTransport?.executableFingerprint) || cwdChanged)) {
            await this.disposeIsolatedSession(state, { bestEffortCloseSession: true, preserveResumeId: true });
            assertReadyOwner();
          }
          if (
            !state.isolatedTransport?.connection
            || !state.isolatedTransport.child
            || state.isolatedTransport.child.killed
            || state.isolatedTransport.child.exitCode !== null
          ) {
            await this.startPerSessionAcpServer(sessionId, state, assertReadyOwner);
          }
        } else {
          const sharedAuthPoisoned = Boolean(this.getActiveAuthFailedError(state, this.connection));
          const muxUpgradePending = Boolean(
            this.profile.multiplexedSessionTransport
            && this.getMultiplexedTransport()?.hasServerExecutableChanged(),
          );
          if (!state.loaded && (this.pendingSharedRecycle || sharedAuthPoisoned || this.hasSharedExecutableChanged() || muxUpgradePending)) {
            if (this.hasActiveSharedSessionWork(sessionId)) {
              this.pendingSharedRecycle = true;
              if (sharedAuthPoisoned) this.pendingSharedAuthReset = true;
            } else {
              await this.recycleSharedAcpServer(
                sharedAuthPoisoned
                  ? 'auth_refreshed'
                  : this.pendingSharedRecycle
                    ? 'deferred_drain'
                    : 'binary_changed',
                sessionId,
              );
            }
          }
          if (this.isMultiplexedActive()) {
            continue;
          }
          if (!this.connection && this.config) {
            await this.ensureSharedAcpConnected();
            if (this.isMultiplexedActive()) {
              continue;
            }
          }
        }
        const connection = this.connectionForState(state);
        if (!connection) {
          throw this.makeError(
            PROVIDER_ERROR_CODES.CONNECTION_LOST,
            `${this.profile.displayName} ACP connection not ready`,
            false,
          );
        }
        const wasLoadedOnEntry = state.loaded;
        let coldStartModelConfigFailed = false;
        let coldStartCatalogUnavailable = false;
        try {
          await this.initPromiseForState(state);
          this.assertCurrentSession(sessionId, state, connection, expectedGeneration);

        if (!state.loaded) {
          if (!beforeNativeStartRan) {
            beforeNativeStartRan = true;
            await state.beforeNativeSessionStart?.();
            this.assertCurrentSession(sessionId, state, connection, expectedGeneration);
          }
          if (state.acpSessionId) {
            if (state.incognito) {
              throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'Incognito conversation cannot be resumed; start a new session.', false);
            }
            // Resume an existing session (survives across CLI restarts via
            // ~/.kimi/tmp/<project>/chats/<id>.json).
            try {
              const effectiveHomeDir = this.id === AGY_SDK_PROVIDER_ID && !state.incognito
                ? this.resolveEffectiveHomeDir(state)
                : undefined;
              if (effectiveHomeDir && state.cwd) {
                reconcilePersistedAgyWorkspace(effectiveHomeDir, state.acpSessionId, state.cwd);
              }
              const useMeta = this.supportsSystemPromptMetaForState(state);
              const persistedPrompt = effectiveHomeDir
                ? readPersistedAgySystemPrompt(effectiveHomeDir, state.acpSessionId)
                : null;
              let appliedPlan: ReturnType<typeof resolveAgyResumeSystemPromptMeta> | undefined;
              await this.resumeOrLoadAcpSession(
                sessionId,
                state,
                connection,
                useMeta
                  ? () => {
                      const plan = resolveAgyResumeSystemPromptMeta({
                        persistedPrompt,
                        trimmedSystemText: resolveFreshSystemText(),
                        hasDeliveredMeta: Boolean(state.sessionSystemTextMetaDelivered),
                        activeSlotBOverride: state.agySlotBIdentityOverride,
                      });
                      appliedPlan = plan;
                      return plan.metaToSend;
                    }
                  : undefined,
                expectedGeneration,
              );
              if (appliedPlan) {
                state.sessionSystemTextInjected = appliedPlan.nextInjectedKey;
                state.sessionSystemTextMetaDelivered = appliedPlan.nextMetaDelivered;
                state.agySlotBIdentityOverride = appliedPlan.nextSlotBOverride;
              }
            } catch (err) {
              if (isWorkerSpawnMissingExecutableError(err)) throw err;
              if (this.profile.loadFailure === 'error') throw err;
              if (isAcpRpcTimeoutError(err) || this.normalizeError(err, state).code === PROVIDER_ERROR_CODES.CANCELLED) throw err;
              logger.info(
                {
                  provider: this.id,
                  sessionId,
                  acpSessionId: state.acpSessionId,
                  ...this.errorLogFields(err, 'err'),
                },
                `${this.profile.displayName} ACP loadSession failed; falling back to newSession`,
              );
              this.releaseAcpRoute(state.acpSessionId, state.routeId);
              state.acpSessionId = undefined;
              state.agyTerminalBackgroundTaskIds?.clear();
              await this.createFreshAcpSession(sessionId, state, resolveFreshSystemText, expectedGeneration);
            }
          } else {
            await this.createFreshAcpSession(sessionId, state, resolveFreshSystemText, expectedGeneration);
          }
        } else if (
          sessionSystemOptions?.syncMetaOnLoaded
          && this.supportsSystemPromptMetaForState(state)
          && this.profile.resumeWithoutReplay
          && !state.incognito
          && state.acpSessionId
          && !state.cancelled
          && state.promptSubmittedGeneration === null
          && (state.activePromptGenerations?.size ?? 0) <= 1
        ) {
          const initialTrimmedText = resolveFreshSystemText();
          const targetKey = sessionSystemContractKey(initialTrimmedText);
          const needsSetOrRefresh = targetKey !== undefined && state.sessionSystemTextInjected !== targetKey;
          const needsClear = targetKey === undefined && Boolean(state.sessionSystemTextMetaDelivered);
          if (needsSetOrRefresh || needsClear) {
            const persistedPrompt = this.id === AGY_SDK_PROVIDER_ID && state.acpSessionId && !state.incognito
              ? readPersistedAgySystemPrompt(this.resolveEffectiveHomeDir(state), state.acpSessionId)
              : null;
            const initialPlan = resolveAgyResumeSystemPromptMeta({
              persistedPrompt,
              trimmedSystemText: initialTrimmedText,
              hasDeliveredMeta: Boolean(state.sessionSystemTextMetaDelivered),
              activeSlotBOverride: state.agySlotBIdentityOverride,
            });
            let sentPlan = initialPlan;
            if (initialPlan.shouldSendMeta) {
              await this.resumeOrLoadAcpSession(
                sessionId,
                state,
                connection,
                () => {
                  sentPlan = resolveAgyResumeSystemPromptMeta({
                    persistedPrompt,
                    trimmedSystemText: resolveFreshSystemText(),
                    hasDeliveredMeta: Boolean(state.sessionSystemTextMetaDelivered),
                    activeSlotBOverride: state.agySlotBIdentityOverride,
                  });
                  return sentPlan.metaToSend;
                },
                expectedGeneration,
              );
            }
            state.sessionSystemTextInjected = sentPlan.nextInjectedKey;
            state.sessionSystemTextMetaDelivered = sentPlan.nextMetaDelivered;
            state.agySlotBIdentityOverride = sentPlan.nextSlotBOverride;
          }
        }

        this.assertCurrentSession(sessionId, state, connection, expectedGeneration);

        if (!state.modeApplied && this.profile.defaultMode && state.acpSessionId && connection) {
          const modeSetter = connection.setSessionMode;
          if (typeof modeSetter === 'function') {
            const modeTimeoutMs = this.resolveModeModelRpcTimeoutMs();
            const modeOutcome = await withTimeoutOutcome(
              modeSetter.call(connection, {
                sessionId: state.acpSessionId,
                modeId: this.profile.defaultMode,
              }).then(() => undefined).catch((err: unknown) => {
                // Not fatal — Kimi's server already defaults to this mode.
                logger.debug({
                  provider: this.id,
                  sessionId,
                  ...this.errorLogFields(err, 'err'),
                }, 'setSessionMode(default) failed (non-fatal)');
              }),
              modeTimeoutMs,
            );
            if (modeOutcome.timedOut) {
              throw this.makeAcpRpcTimeoutError(`${this.profile.displayName} ACP setSessionMode`, modeTimeoutMs);
            }
          }
          this.assertCurrentSession(sessionId, state, connection, expectedGeneration);
          state.modeApplied = true;
        }

        if (this.profile.strictModelSelection) {
          try {
            await this.confirmStrictSessionModel(sessionId, state);
          } catch (err) {
            // A cold-start ACP child can load/resume with a stale or failed model
            // catalog during a transient network hiccup; dispose so the next retry
            // respawns a fresh per-session process while preserving resumeId.
            if (
              !wasLoadedOnEntry
              && !state.incognito
              && this.profile.perSessionTransport
              && this.normalizeError(err, state).code === PROVIDER_ERROR_CODES.CONFIG_ERROR
            ) {
              coldStartModelConfigFailed = true;
              if (!state.sessionModelCatalogLoaded) {
                coldStartCatalogUnavailable = true;
              }
            }
            throw err;
          }
        } else if (state.model && state.acpSessionId && connection) {
          const modelSetter = connection.unstable_setSessionModel;
          if (typeof modelSetter === 'function') {
            const targetAcpSessionId = state.acpSessionId;
            const modelTimeoutMs = this.resolveModeModelRpcTimeoutMs();
            const modelOutcome = await withTimeoutOutcome(
              modelSetter.call(connection, {
                sessionId: targetAcpSessionId,
                modelId: state.model,
              }).then(() => undefined as { err: unknown } | undefined, (err: unknown) => ({ err })),
              modelTimeoutMs,
            );
            if (modelOutcome.timedOut) {
              throw this.makeAcpRpcTimeoutError(`${this.profile.displayName} ACP unstable_setSessionModel`, modelTimeoutMs);
            }
            if (modelOutcome.value) {
              const { err } = modelOutcome.value;
              const normalized = this.normalizeError(err, state);
              if (
                !state.incognito
                && normalized.code === PROVIDER_ERROR_CODES.AUTH_FAILED
              ) {
                this.assertCurrentSession(sessionId, state, connection, expectedGeneration);
                if (this.isDisconnecting || state.acpSessionId !== targetAcpSessionId) {
                  throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'ACP session owner changed or stopped', true);
                }
                if (this.isMultiplexedActive()) {
                  const mux = this.getMultiplexedTransport()!;
                  this.sharedAuthFailedError = normalized;
                  this.sharedAuthFailedServerToken = state.isolatedTransport?.multiplexedServerToken ?? mux.getServerToken();
                  this.sharedAuthFailedConnection = null;
                } else if (!this.profile.perSessionTransport) {
                  this.sharedAuthFailedError = normalized;
                  this.sharedAuthFailedConnection = connection;
                }
                throw normalized;
              }
              logger.debug({ provider: this.id, sessionId, ...this.errorLogFields(err, 'err') },
                'unstable_setSessionModel pre-turn failed (non-fatal)');
            }
          }
        }
        this.assertCurrentSession(sessionId, state, connection, expectedGeneration);
        return;
      } catch (err) {
        const rpcTimedOut = isAcpRpcTimeoutError(err);
        if (!state.incognito && (!state.loaded || coldStartModelConfigFailed || rpcTimedOut) && this.profile.perSessionTransport) {
          if (coldStartCatalogUnavailable) {
            const stderrTail = (this.usesIsolatedTransport(state)
              ? state.isolatedTransport?.stderrTail
              : this.sharedStderrTail) ?? '';
            const stderrTruncated = (this.usesIsolatedTransport(state)
              ? state.isolatedTransport?.stderrTruncated
              : this.sharedStderrTruncated) ?? false;
            const attemptFailure = formatModelCatalogFailureDetail({
              stderrTail,
              stderrTruncated,
              error: err,
              catalogInfo: state.lastCatalogLoadInfo,
            });
            if (!lastCatalogFailure || attemptFailure.specific || !lastCatalogFailure.specific) {
              lastCatalogFailure = attemptFailure;
            }
          }
          if (this.sessions.get(sessionId) === state) {
            await this.disposeIsolatedSession(state, { preserveResumeId: true });
          }
          if (!sharedRecycleRetried && isWorkerSpawnMissingExecutableError(err) && this.sessions.get(sessionId) === state && !state.cancelled) {
            sharedRecycleRetried = true;
            this.sharedSessionReadyInFlight.delete(sessionId);
            continue;
          }
          if (coldStartCatalogUnavailable) {
            const detail = lastCatalogFailure?.detail || '';
            if (!emptyCatalogRetried) {
              logger.warn(
                { provider: this.id, sessionId, detail: detail || undefined },
                `${this.profile.displayName} cold-start model catalog load failed; retrying once`,
              );
              if (!isReadyOwnerActive()) {
                throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'ACP session owner changed or stopped', true);
              }
              const retryDelayMs = readAcpDelayOption(
                this.acpTimeoutOptions.coldStartCatalogRetryDelayMs,
                'IMCODES_ACP_COLD_START_CATALOG_RETRY_DELAY_MS',
                DEFAULT_ACP_COLD_START_CATALOG_RETRY_DELAY_MS,
              );
              if (retryDelayMs > 0) {
                await new Promise<void>((resolve) => {
                  const timer = setTimeout(() => {
                    if (state.coldStartRetryWake === wake) state.coldStartRetryWake = undefined;
                    resolve();
                  }, retryDelayMs);
                  timer.unref?.();
                  const wake = () => {
                    clearTimeout(timer);
                    if (state.coldStartRetryWake === wake) state.coldStartRetryWake = undefined;
                    resolve();
                  };
                  state.coldStartRetryWake = wake;
                });
              }
              if (!isReadyOwnerActive()) {
                throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'ACP session owner changed or stopped', true);
              }
              emptyCatalogRetried = true;
              this.sharedSessionReadyInFlight.delete(sessionId);
              continue;
            }
            logger.warn(
              { provider: this.id, sessionId, detail: detail || undefined },
              `${this.profile.displayName} model catalog load failed after retry`,
            );
            throw this.makeError(
              PROVIDER_ERROR_CODES.PROVIDER_ERROR,
              detail
                ? `${this.profile.displayName} could not load its model catalog (${detail}); please retry.`
                : `${this.profile.displayName} could not load its model catalog; please retry.`,
              true,
            );
          }
        } else if (!state.incognito && !state.loaded && isWorkerSpawnMissingExecutableError(err)) {
          if (this.hasActiveSharedSessionWork(sessionId)) {
            this.pendingSharedRecycle = true;
            throw err;
          }
          if (!sharedRecycleRetried) {
            sharedRecycleRetried = true;
            this.sharedSessionReadyInFlight.delete(sessionId);
            await this.recycleSharedAcpServer('worker_spawn_enoent', sessionId);
            this.assertCurrentSession(sessionId, state, undefined, expectedGeneration);
            continue;
          }
        }
        if (state.incognito && (!state.loaded || rpcTimedOut) && this.sessions.get(sessionId) === state) {
          const isInitialAuthFailure = !state.hasSuccessfulTurn
            && !rpcTimedOut
            && this.normalizeError(err, state).code === PROVIDER_ERROR_CODES.AUTH_FAILED;
          if (isInitialAuthFailure) {
            // Preserve the route and sourceHome on pre-login AUTH_FAILED so the
            // user can log in and retry on the same session without hitting
            // SESSION_NOT_FOUND. Crashes, timeouts, and explicit stops still
            // permanently dispose the incognito session.
            await this.recycleUnsucceededIncognitoTransport(state);
          } else {
            await this.disposeIsolatedSession(state);
          }
        } else if (
          this.isMultiplexedActive()
          && !state.incognito
          && this.normalizeError(err, state).code === PROVIDER_ERROR_CODES.AUTH_FAILED
        ) {
          if (!isReadyOwnerActive() || this.isDisconnecting || this.connectionForState(state) !== connection) {
            throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'ACP session owner changed or stopped', true);
          }
          this.recordAuthFailureForOwner(
            sessionId,
            state,
            connection,
            this.normalizeError(err, state),
            { allowImmediateRecycle: false, expectedGeneration, wasCancelled: state.cancelled },
          );
        } else if (
          this.profile.perSessionTransport
          && !state.incognito
          && this.sessions.get(sessionId) === state
          && (state.isolatedTransport || state.isolatedDisposeInFlight)
          && this.normalizeError(err, state).code === PROVIDER_ERROR_CODES.AUTH_FAILED
        ) {
          await this.recycleIsolatedSessionForAuth(state);
        }
        throw err;
      } finally {
        if (this.profile.perSessionTransport && !state.incognito) {
          state.lastActivityAt = Date.now();
          this.refreshIdleHibernateTimer();
        }
      }
      } finally {
        releaseReady?.();
      }
    }
  }

  private async resumeOrLoadAcpSession(
    sessionId: string,
    state: KimiSdkSessionState,
    connection: AcpClientConnection,
    metaSystemTextOrResolver?: string | (() => string | undefined),
    expectedGeneration?: number,
  ): Promise<void> {
    const loader = this.profile.resumeWithoutReplay
      ? connection.resumeSession
      : connection.loadSession;
    if (typeof loader !== 'function') {
      throw new Error('Agent does not implement loadSession (capability mismatch)');
    }
    const sessionTimeoutMs = this.resolveSessionRpcTimeoutMs();
    const rpcPhase = this.profile.resumeWithoutReplay ? ACP_ERROR_PHASE.RESUME_SESSION : ACP_ERROR_PHASE.LOAD_SESSION;
    const rpcLabel = `${this.profile.displayName} ACP ${this.profile.resumeWithoutReplay ? 'resumeSession' : 'loadSession'}`;
    // `loadSession` streams the full message history back as
    // session/update notifications *before* the RPC resolves. Set the
    // replay flag so handleSessionUpdate drops those history chunks
    // instead of forwarding them to the current-turn delta listeners.
    state.replaying = true;
    let loadResult: LoadSessionResponse | void;
    try {
      loadResult = await this.runAcpRpcWithTimeout(rpcLabel, sessionTimeoutMs, rpcPhase, () => {
        const metaSystemText = typeof metaSystemTextOrResolver === 'function'
          ? metaSystemTextOrResolver()
          : metaSystemTextOrResolver;
        return loader.call(connection, {
          sessionId: state.acpSessionId!,
          cwd: state.cwd,
          mcpServers: this.mcpServersForState(state),
          ...(metaSystemText !== undefined ? { _meta: buildSystemPromptAppendMeta(metaSystemText) } : {}),
        });
      });
      if (state.wireOrderTail) {
        const tailOutcome = await withTimeoutOutcome(state.wireOrderTail, sessionTimeoutMs);
        if (tailOutcome.timedOut) {
          throw this.makeAcpRpcTimeoutError(`${this.profile.displayName} ACP wireOrderTail`, sessionTimeoutMs);
        }
      }
    } finally {
      state.replaying = false;
    }
    this.assertCurrentSession(sessionId, state, connection, expectedGeneration);
    state.loaded = true;
    state.sessionLoadEpoch++;
    this.cacheModelsFromSessionResponse(loadResult || undefined);
    this.applySessionMetadata(
      sessionId,
      state,
      loadResult || undefined,
      this.profile.resumeWithoutReplay ? 'session/resume' : 'session/load',
    );
  }

  private async createFreshAcpSession(
    sessionId: string,
    state: KimiSdkSessionState,
    sessionSystemTextOrResolver?: string | (() => string | undefined),
    expectedGeneration?: number,
  ): Promise<void> {
    this.assertCurrentSession(sessionId, state, undefined, expectedGeneration);
    state.hibernatedByImcodes = undefined;
    const connection = this.connectionForState(state)!;
    const useMeta = this.supportsSystemPromptMetaForState(state);
    let sentTrimmedSystemText: string | undefined;
    const sessionTimeoutMs = this.resolveSessionRpcTimeoutMs();
    let result: NewSessionResponse;
    try {
      result = await this.runAcpRpcWithTimeout(
        `${this.profile.displayName} ACP newSession`,
        sessionTimeoutMs,
        ACP_ERROR_PHASE.NEW_SESSION,
        () => {
          const rawSystemText = typeof sessionSystemTextOrResolver === 'function'
            ? sessionSystemTextOrResolver()
            : sessionSystemTextOrResolver;
          sentTrimmedSystemText = useMeta ? rawSystemText?.trim() || undefined : undefined;
          return connection.newSession({
            cwd: state.cwd,
            mcpServers: this.mcpServersForState(state),
            ...(sentTrimmedSystemText ? { _meta: buildSystemPromptAppendMeta(sentTrimmedSystemText) } : {}),
          });
        },
      );
    } catch (error) {
      // Even a clean RPC rejection need not mean the upstream did not persist
      // a conversation. Never undo the durable start proof or retry fresh.
      // Worker-spawn missing-executable errors fail before any native session
      // starts and must reach ensureSessionReady un-wrapped for recycle/retry.
      if (this.id !== AGY_SDK_PROVIDER_ID || state.incognito || isWorkerSpawnMissingExecutableError(error)) {
        throw error;
      }
      const normalized = this.normalizeError(error, state);
      const wrapped = { ...normalized, message: `${normalized.message} ${AGY_NATIVE_START_RECOVERY_HINT}` };
      if (isAcpRpcTimeoutError(error)) {
        (wrapped as unknown as Record<symbol, unknown>)[ACP_RPC_TIMEOUT_MARKER] = true;
      }
      throw wrapped;
    }
    if (
      this.sessions.get(sessionId) !== state
      || state.cancelled
      || (expectedGeneration !== undefined && (state.turnGeneration !== expectedGeneration || state.settledGeneration >= expectedGeneration))
      || this.connectionForState(state) !== connection
    ) {
      // session/new crossed the native boundary before Stop/rebind. Release
      // only this newly created worker, never publish its ID to a newer owner.
      void connection.closeSession?.({ sessionId: result.sessionId })?.catch(() => {});
      throw this.makeError(PROVIDER_ERROR_CODES.CANCELLED, 'ACP new session owner changed or stopped', true);
    }
    if (state.acpSessionId && state.acpSessionId !== result.sessionId) {
      state.agyTerminalBackgroundTaskIds?.clear();
    }
    state.acpSessionId = result.sessionId;
    state.loaded = true;
    state.sessionLoadEpoch++;
    state.modeApplied = false;
    state.sessionSystemTextInjected = sentTrimmedSystemText ? sessionSystemContractKey(sentTrimmedSystemText) : undefined;
    state.sessionSystemTextMetaDelivered = Boolean(sentTrimmedSystemText);
    state.agySlotBIdentityOverride = undefined;
    state.agyContextUsageMetaSeeded = false;
    this.registerAcpRoute(state.acpSessionId, sessionId);
    this.cacheModelsFromSessionResponse(result);
    this.applySessionMetadata(sessionId, state, result, 'session/new');
    this.emitSessionInfo(sessionId, { resumeId: state.acpSessionId });
  }

  private registerAcpRoute(acpSessionId: string, routeId: string): void {
    const routes = (this.acpRouteOrder.get(acpSessionId) ?? [])
      .filter((candidate) => candidate !== routeId && this.sessions.has(candidate));
    routes.push(routeId);
    this.acpRouteOrder.set(acpSessionId, routes);
    this.acpToRoute.set(acpSessionId, routeId);
  }

  private releaseAcpRoute(acpSessionId: string, routeId: string): boolean {
    const ownsCurrentRoute = this.acpToRoute.get(acpSessionId) === routeId;
    const remainingRoutes = (this.acpRouteOrder.get(acpSessionId) ?? [])
      .filter((candidate) => (
        candidate !== routeId
        && this.sessions.get(candidate)?.acpSessionId === acpSessionId
      ));
    if (remainingRoutes.length > 0) this.acpRouteOrder.set(acpSessionId, remainingRoutes);
    else this.acpRouteOrder.delete(acpSessionId);
    if (!ownsCurrentRoute) return false;
    if (remainingRoutes.length > 0) {
      this.acpToRoute.set(acpSessionId, remainingRoutes[remainingRoutes.length - 1]!);
      return false;
    }
    this.acpToRoute.delete(acpSessionId);
    return true;
  }

  protected cacheModelsFromSessionResponse(
    result: ((NewSessionResponse | LoadSessionResponse) & { models?: { currentModelId?: string | null; availableModels?: Array<Record<string, unknown>> } | null })
      | { models?: { currentModelId?: string | null; availableModels?: Array<Record<string, unknown>> } | null }
      | undefined,
  ): void {
    if (this.cachedModels && this.profile.modelDiscovery !== 'session-metadata-only') return;
    if (!result) return;
    const models = result.models;
    if (!models) return;
    const available = models.availableModels;
    if (!Array.isArray(available)) return;
    if (available.length === 0) {
      if (this.profile.modelDiscovery === 'session-metadata-only') {
        this.cachedModels = [];
        this.cachedDefaultModel = null;
      }
      return;
    }
    this.cachedModels = available.map((m: Record<string, unknown>) => {
      const id = String(m.modelId ?? m.id ?? '');
      const name = typeof m.name === 'string' && m.name.trim()
        ? m.name.trim()
        : (m.name ? String(m.name) : undefined);
      const description = typeof m.description === 'string' && m.description.trim()
        ? m.description.trim()
        : undefined;
      const isFree = m.free === true || (description ? FREE_MODEL_DESCRIPTION_RE.test(description) : false);
      return {
        id,
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
        ...(isFree ? { free: true } : {}),
      };
    }).filter((m) => m.id);
    const rawCatalogDefault = typeof models.currentModelId === 'string' && models.currentModelId.trim()
      ? models.currentModelId.trim()
      : null;
    const catalogDefault = rawCatalogDefault && this.cachedModels.some((m) => m.id === rawCatalogDefault)
      ? rawCatalogDefault
      : (this.cachedModels[0]?.id ?? null);
    const preferredDefault = this.profile.defaultModel;
    this.cachedDefaultModel = preferredDefault && this.cachedModels.some((m) => m.id === preferredDefault)
      ? preferredDefault
      : catalogDefault;
    logger.debug({ provider: this.id, count: this.cachedModels.length, default: this.cachedDefaultModel }, `${this.profile.displayName} models cached`);
  }

  private mcpServersForState(state: KimiSdkSessionState): ReturnType<typeof getDefaultAcpMcpServers> {
    if (state.incognito) return [];
    return getDefaultAcpMcpServers({
      sessionKey: state.routeId,
      sessionName: state.sessionName,
      projectName: state.projectName,
      serverId: state.serverId,
      providerId: this.id,
      cwd: state.cwd,
      env: state.env,
      contextNamespace: state.contextNamespace,
    });
  }

  private async probeModelsInIsolatedTransport(): Promise<void> {
    if (!this.config || this.isDisconnecting) return;
    if (this.modelProbeInFlight) {
      const priorEpoch = this.activeModelProbeEpoch;
      await this.modelProbeInFlight;
      if (this.isDisconnecting || this.cachedModels || priorEpoch === this.modelCacheEpoch) return;
      if (this.modelProbeInFlight) {
        await this.modelProbeInFlight;
        return;
      }
    }
    const epoch = this.modelCacheEpoch;
    this.activeModelProbeEpoch = epoch;
    const config = this.config;
    const probeId = `__model_probe_${randomUUID()}`;
    const probeState: KimiSdkSessionState = {
      routeId: probeId,
      cwd: resolveDefaultAcpCwd(),
      modelRevision: 0,
      sessionLoadEpoch: 0,
      loaded: false,
      modeApplied: false,
      promptInFlight: false,
      promptSubmittedGeneration: null,
      activePromptAdmissions: new Map(),
      turnGeneration: 0,
      settledGeneration: 0,
      activePromptGenerations: new Set(),
      replaying: false,
      cancelled: false,
      currentMessageId: null,
      currentText: '',
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
      lastStatusSignature: null,
      lastActivityAt: Date.now(),
    };
    const transport: IsolatedAcpTransport = {
      child: null,
      connection: null,
      initPromise: null,
      sessionListSupported: false,
      systemPromptMetaAppendSupported: false,
      stderrTail: '',
      stderrTruncated: false,
    };
    this.activeModelProbeTransport = transport;
    const run = (async () => {
      try {
        await this.startAcpServer(config, { sessionId: probeId, state: probeState, transport }, { refreshExecutable: true });
        if (this.isDisconnecting || epoch !== this.modelCacheEpoch || !transport.connection) return;
        await transport.initPromise;
        if (this.isDisconnecting || epoch !== this.modelCacheEpoch || !transport.connection) return;
        const result: NewSessionResponse = await this.runAcpRpcWithTimeout(
          `${this.profile.displayName} ACP model probe`,
          this.resolveSessionRpcTimeoutMs(),
          ACP_ERROR_PHASE.NEW_SESSION,
          () => transport.connection!.newSession({
            cwd: probeState.cwd,
            mcpServers: [],
          }),
        );
        if (!this.isDisconnecting && epoch === this.modelCacheEpoch) {
          this.cacheModelsFromSessionResponse(result);
        }
        const closer = transport.connection?.closeSession;
        if (typeof closer === 'function') {
          void closer.call(transport.connection, { sessionId: result.sessionId }).catch(() => {});
        }
      } catch (err) {
        logger.debug({
          provider: this.id,
          ...this.errorLogFields(err, 'err'),
        }, `${this.profile.displayName} isolated model probe failed (non-fatal)`);
      } finally {
        if (this.activeModelProbeTransport === transport) {
          this.activeModelProbeTransport = null;
        }
        await this.teardownIsolatedTransportSlot(transport);
      }
    })();
    this.modelProbeInFlight = run;
    try {
      await run;
    } finally {
      if (this.modelProbeInFlight === run) {
        this.modelProbeInFlight = null;
      }
    }
  }

  async listModels(force?: boolean): Promise<ProviderModelList> {
    if (force && this.profile.modelDiscovery !== 'session-metadata-only') {
      this.modelCacheEpoch += 1;
      this.cachedModels = null;
      this.cachedDefaultModel = null;
    }
    if (!this.cachedModels && this.profile.modelDiscovery !== 'session-metadata-only') {
      if (this.profile.perSessionTransport) {
        if (this.profile.perSessionModelProbe) {
          await this.probeModelsInIsolatedTransport();
        }
      } else if (this.isMultiplexedActive() && this.config) {
        await this.probeModelsInMultiplexedTransport();
        if (!this.isMultiplexedActive() && !this.cachedModels) {
          // Fallback to shared stdio happened during connect; retry on stdio path.
          return this.listModels(false);
        }
      } else {
        if (
          this.profile.multiplexedSessionTransport
          && this.getMultiplexedTransport()?.hasServerExecutableChanged()
          && !this.hasActiveSharedSessionWork()
        ) {
          await this.recycleSharedAcpServer('binary_changed').catch(() => {});
          if (this.isMultiplexedActive() && this.config) {
            await this.probeModelsInMultiplexedTransport();
            const refreshed = this.cachedModels as Array<{ id: string; name?: string }> | null;
            return {
              models: refreshed ?? [],
              ...(this.cachedDefaultModel ? { defaultModel: this.cachedDefaultModel } : {}),
              isAuthenticated: (refreshed?.length ?? 0) > 0,
            };
          }
        }
        const epoch = this.modelCacheEpoch;
        await this.ensureSharedAcpConnected().catch(() => {});
        const probeConnection = this.connection;
        const probeInit = this.initPromise;
        if (probeConnection && !this.isDisconnecting && epoch === this.modelCacheEpoch) {
          try {
            await probeInit;
            if (!this.isDisconnecting && epoch === this.modelCacheEpoch && this.connection === probeConnection) {
              const result: NewSessionResponse = await this.runAcpRpcWithTimeout(
                `${this.profile.displayName} ACP model probe`,
                this.resolveSessionRpcTimeoutMs(),
                ACP_ERROR_PHASE.NEW_SESSION,
                () => probeConnection.newSession({
                  cwd: resolveDefaultAcpCwd(),
                  mcpServers: [],
                }),
              );
              if (!this.isDisconnecting && epoch === this.modelCacheEpoch && this.connection === probeConnection) {
                this.cacheModelsFromSessionResponse(result);
              }
              // Close the probe session strictly on the connection that created it.
              const closer = probeConnection.closeSession;
              if (typeof closer === 'function') {
                void closer.call(probeConnection, { sessionId: result.sessionId }).catch(() => {});
              }
            }
          } catch (err) {
            logger.debug({
              provider: this.id,
              ...this.errorLogFields(err, 'err'),
            }, `${this.profile.displayName} model probe failed (non-fatal)`);
          }
        }
      }
    }
    return {
      models: this.cachedModels ?? [],
      ...(this.cachedDefaultModel ? { defaultModel: this.cachedDefaultModel } : {}),
      isAuthenticated: (this.cachedModels?.length ?? 0) > 0,
    };
  }

  private applySessionMetadata(
    sessionId: string,
    state: KimiSdkSessionState,
    info: ((NewSessionResponse | LoadSessionResponse) & { models?: { currentModelId?: string | null; availableModels?: Array<Record<string, unknown>> } | null }) | undefined,
    rpcPhase: AcpCatalogRpcName = 'session/new',
  ): void {
    const currentModel = typeof info?.models?.currentModelId === 'string' && info.models.currentModelId.trim()
      ? info.models.currentModelId.trim()
      : undefined;
    const modelsPresent = Boolean(info?.models && typeof info.models === 'object');
    const available = Array.isArray(info?.models?.availableModels) ? info.models.availableModels : [];
    state.lastCatalogLoadInfo = {
      rpc: rpcPhase,
      modelsPresent,
      availableCount: available.length,
    };
    if (available.length > 0) {
      state.sessionModelCatalogLoaded = true;
    }
    const isModelSupported = (candidate: string | undefined): candidate is string => Boolean(
      candidate && available.some((m: Record<string, unknown>) => String(m.modelId ?? m.id ?? '') === candidate),
    );
    const firstAvailableId = available
      .map((m: Record<string, unknown>) => String(m.modelId ?? m.id ?? '').trim())
      .find(Boolean);
    const validCurrentModel = isModelSupported(currentModel) ? currentModel : undefined;
    const isCodeBuddyChinaDefaultOrRetired = (
      this.id === CODEBUDDY_PROVIDER_IDS.CHINA
      && typeof state.model === 'string'
      && (CODEBUDDY_CHINA_RETIRED_MODELS.has(state.model) || state.model === this.profile.defaultModel)
    );
    if (state.model && available.length > 0 && (state.modelIsDefault || isCodeBuddyChinaDefaultOrRetired)) {
      if (!isModelSupported(state.model)) {
        const preferredDefault = this.profile.defaultModel;
        const fallbackModel = isModelSupported(preferredDefault)
          ? preferredDefault
          : (validCurrentModel ?? firstAvailableId);
        state.model = fallbackModel;
        state.modelIsDefault = false;
        if (fallbackModel) {
          this.emitSessionInfo(sessionId, { model: fallbackModel });
        }
      }
    }
    if (this.profile.strictModelSelection) {
      state.confirmedModel = currentModel;
      if (state.confirmedModel !== state.model) {
        state.modelApplyRequest = undefined;
      }
    }
    if (!state.model && !this.profile.strictModelSelection) {
      const fallbackInitial = available.length > 0
        ? (validCurrentModel ?? firstAvailableId)
        : currentModel;
      if (fallbackInitial) {
        state.model = fallbackInitial;
        this.emitSessionInfo(sessionId, { model: fallbackInitial });
      }
    }
  }

  private buildPromptContent(payload: ProviderContextPayload, includeSessionSystemText: boolean): ContentBlock[] {
    // ACP has no separate system-prompt slot. Inject stable IM.codes context
    // once per ACP history, then only per-turn authored context thereafter.
    const content: ContentBlock[] = [{
      type: 'text',
      text: composeMessageSideProviderPrompt(payload, { includeSessionSystemText }),
    }];
    if (!this.profile.resourceLinkAttachments) return content;
    for (const attachment of payload.attachments ?? []) {
      const daemonPath = attachment.daemonPath.trim();
      if (!path.isAbsolute(daemonPath)) continue;
      const originalName = attachment.originalName?.trim();
      content.push({
        type: 'resource_link',
        name: originalName || path.basename(daemonPath),
        uri: pathToFileURL(daemonPath).href,
        ...(originalName ? { title: originalName } : {}),
        ...(attachment.mime?.trim() ? { mimeType: attachment.mime.trim() } : {}),
        ...(typeof attachment.size === 'number' && Number.isFinite(attachment.size) && attachment.size >= 0
          ? { size: attachment.size }
          : {}),
      });
    }
    return content;
  }

  private settleTurn(
    sessionId: string,
    state: KimiSdkSessionState,
    generation: number,
    stopReason: StopReason,
    sessionSystemTextToCommit?: string,
    compactControl = false,
  ): void {
    if (this.sessions.get(sessionId) !== state) return;
    const nativeAutonomous = state.agyNativeTurnGeneration === generation && !state.agyBridging;
    const run = this.steeringRunTerminals.get(state);
    let steeringFailure: unknown;
    if (this.profile.steeringPrompts) {
      if (!state.activePromptGenerations?.delete(generation)) return;
      if (!state.steeringTerminal || generation > state.steeringTerminal.generation) {
        state.steeringTerminal = { generation, stopReason };
      }
      state.settledGeneration = Math.max(state.settledGeneration, generation);
      if (sessionSystemTextToCommit) state.sessionSystemTextInjected = sessionSystemTextToCommit;
      // AG retires superseded prompt RPCs immediately. They are NOT assistant
      // completions and must not clear streamed text/tools or drain the FIFO.
      if (state.activePromptGenerations.size > 0) return;
      stopReason = state.steeringTerminal.stopReason;
      state.steeringTerminal = undefined;
      steeringFailure = state.steeringFailure;
      state.steeringFailure = undefined;
      state.autonomousTurnGeneration = undefined;
      state.promptInFlight = false;
      state.promptSubmittedGeneration = null;
    } else {
      if (state.settledGeneration >= generation) return;
      state.settledGeneration = generation;
      state.activePromptGenerations?.delete(generation);
      const hasRemainingPrompts = (state.activePromptGenerations?.size ?? 0) > 0;
      if (!hasRemainingPrompts) {
        this.clearCancelGraceTimer(state);
        state.autonomousTurnGeneration = undefined;
        state.promptInFlight = false;
        state.promptSubmittedGeneration = null;
      } else {
        state.promptSubmittedGeneration = state.turnGeneration;
      }
    }
    if (this.profile.steeringPrompts) {
      this.clearCancelGraceTimer(state);
    }
    if (!state.promptInFlight) {
      state.agySuppressedAcpText = undefined;
      clearAgyStreamTimeoutState(state);
      state.lastThoughtAt = undefined;
      if (this.id === AGY_SDK_PROVIDER_ID && state.agyPendingNativeQuestion) {
        clearAgyNativeToolOrderPreservingPendingQuestion(state);
      } else {
        clearAgyNativeToolOrder(state);
      }
      const preTurnPendingQuestion = state.agyPendingNativeQuestionAtTurnStart;
      state.agyPendingNativeQuestionAtTurnStart = undefined;
      if (
        this.id === AGY_SDK_PROVIDER_ID
        && preTurnPendingQuestion
        && state.agyPendingNativeQuestion
        && state.agyPendingNativeQuestion.stepIndex <= preTurnPendingQuestion.stepIndex
      ) {
        state.agyPendingNativeQuestion = undefined;
        clearAgyNativeToolOrder(state);
      }
      if (
        steeringFailure !== undefined
        || stopReason === 'cancelled'
        || state.cancelled
        || stopReason === 'refusal'
        || (!nativeAutonomous && state.agyReactive && (state.agyReactiveSinceMs ?? 0) <= (state.agyTurnStartedAtMs ?? Number.MAX_SAFE_INTEGER))
      ) {
        setAgyReactive(state, false);
      }
    }
    if (steeringFailure !== undefined || stopReason === 'cancelled' || state.cancelled || stopReason === 'refusal') {
      state.lastStatusSignature = null;
      this.clearStatus(sessionId, state);
    } else {
      this.syncAgyStatusAfterTurn(sessionId, state);
    }
    if (this.id === AGY_SDK_PROVIDER_ID && state.agyBridges?.size) {
      if (nativeAutonomous && state.currentText.trim()) (state.agyNativeAcks ??= []).push({generation,text:state.currentText.trimEnd()});
      const bridge = state.agyBridges.get(state.acpSessionId!);
      void bridge?.flush().finally(() => this.deliverAgyPendingResponses(sessionId,state));
    }
    const finalizedFallback = !state.currentText && !state.currentMessageId ? state.agyLastFinalizedStep : undefined;
    const text = state.currentText || finalizedFallback?.text || '';
    const messageId = state.currentMessageId ?? finalizedFallback?.messageId ?? `${sessionId}:${randomUUID()}`;
    state.currentText = '';
    state.currentMessageId = null;
    state.agyLastFinalizedStep = undefined;
    const settleTerminalStatus: ToolTerminalStatus = steeringFailure !== undefined || stopReason === 'refusal'
      ? 'errored'
      : (stopReason === 'cancelled' || state.cancelled)
        ? 'cancelled'
        : 'abandoned';
    const settleTerminalReason: ToolTerminalReason = steeringFailure !== undefined || stopReason === 'refusal'
      ? 'provider_error'
      : (stopReason === 'cancelled' || state.cancelled)
        ? 'provider_cancelled'
        : 'provider_result';
    this.retireOpenToolCalls(sessionId, state, {
      terminalStatus: settleTerminalStatus,
      terminalReason: settleTerminalReason,
      decisionReason: settleTerminalStatus === 'errored'
        ? 'turn_failed'
        : settleTerminalStatus === 'cancelled'
          ? 'turn_cancelled'
          : 'turn_completed_open_tool',
    });
    this.cancelPendingApprovals(sessionId);
    // All native RPCs are now terminal and busy/text/tools are cleared. Resolve
    // only this captured run; callbacks may already have started a successor.
    run?.complete();

    const previousTurnModel = state.turnModel;
    const agyLatestStepUsage = state.agyLatestStepUsage;
    const agyTurnOutputTokens = state.agyTurnOutputTokens;
    const agyTurnOutputComplete = state.agyTurnOutputComplete;
    const agyNativeUsedInTurn = state.agyNativeUsedInTurn;
    const agyCompactedInTurn = state.agyCompactedInTurn;
    state.agyLatestStepUsage = undefined;
    state.agyTurnOutputTokens = undefined;
    state.agyTurnOutputComplete = undefined;
    state.agyNativeUsedInTurn = undefined;
    state.agyAuthoritativeLiveUsedTokens = undefined;
    state.agyCompactedInTurn = undefined;
    state.agyCompactedOverlapGeneration = undefined;
    state.agyCompactControl = undefined;
    state.agySuppressedAcpText = undefined;
    state.agyLastEmittedStepIndex = undefined;

    try {
      if (steeringFailure !== undefined) {
        state.turnModel = undefined;
        state.cancelled = false;
        state.stoppedByCancel = true;
        this.emitError(sessionId, this.normalizeError(steeringFailure, state));
        this.reconcileStrictSessionModelOnIdle(sessionId, state, previousTurnModel);
        return;
      }
      if (stopReason === 'cancelled' || state.cancelled) {
        this.interruptAndCloseAgyBridges(sessionId, state);
        state.turnModel = undefined;
        state.cancelled = false;
        state.stoppedByCancel = true;
        state.activePromptGenerations?.clear();
        state.autonomousTurnGeneration = undefined;
        state.promptInFlight = false;
        state.promptSubmittedGeneration = null;
        state.settledGeneration = state.turnGeneration;
        this.emitError(
          sessionId,
          this.makeError(PROVIDER_ERROR_CODES.CANCELLED, `${this.profile.displayName} turn cancelled`, true),
        );
        this.reconcileStrictSessionModelOnIdle(sessionId, state, previousTurnModel);
        return;
      }
      if (stopReason === 'refusal') {
        state.turnModel = undefined;
        this.emitError(
          sessionId,
          this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, `${this.profile.displayName} refused the request`, false),
        );
        this.reconcileStrictSessionModelOnIdle(sessionId, state, previousTurnModel);
        return;
      }
      // Snapshot + clear the per-turn ACP usage so each onComplete carries its
      // OWN token counts (not the previous turn's). Transport-relay's
      // normalizeUsageUpdatePayload reads `metadata.usage` to emit usage.update
      // → recorded in context_turn_usage with the turn's eventId.
      const preferStepUsage = this.id === AGY_SDK_PROVIDER_ID && Boolean(agyLatestStepUsage);
      const rawLastTurnUsage = state.lastTurnUsage;
      const acpOutputTokens = typeof rawLastTurnUsage?.output_tokens === 'number' && Number.isFinite(rawLastTurnUsage.output_tokens) && rawLastTurnUsage.output_tokens >= 0
        ? rawLastTurnUsage.output_tokens
        : typeof rawLastTurnUsage?.outputTokens === 'number' && Number.isFinite(rawLastTurnUsage.outputTokens) && rawLastTurnUsage.outputTokens >= 0
          ? rawLastTurnUsage.outputTokens
          : undefined;
      const resolvedOutputTokens = agyTurnOutputComplete === true && agyTurnOutputTokens !== undefined
        ? agyTurnOutputTokens
        : (acpOutputTokens ?? agyTurnOutputTokens);
      const effectiveTurnUsage = preferStepUsage
        ? {
            ...agyLatestStepUsage,
            ...(resolvedOutputTokens !== undefined ? { output_tokens: resolvedOutputTokens } : {}),
          }
        : (this.id === AGY_SDK_PROVIDER_ID && agyCompactedInTurn && !agyNativeUsedInTurn)
          ? { ...(resolvedOutputTokens !== undefined ? { output_tokens: resolvedOutputTokens } : {}) }
          : rawLastTurnUsage;
      const turnUsage = this.id === AGY_SDK_PROVIDER_ID
        ? ((preferStepUsage || (agyCompactedInTurn && !agyNativeUsedInTurn))
          ? (state.agyContextUsage ??= new AgyContextUsage()).normalize(effectiveTurnUsage)
          : { ...effectiveTurnUsage, ...(state.agyContextUsage ??= new AgyContextUsage()).normalize(effectiveTurnUsage) })
        : rawLastTurnUsage;
      state.lastTurnUsage = undefined;
      if (this.id === AGY_SDK_PROVIDER_ID) {
        for (const cb of this.usageCallbacks) cb(sessionId, {
          messageId, finalized: true, usage: turnUsage as NonNullable<ProviderUsageUpdate['usage']>,
          model: this.profile.strictModelSelection ? (state.turnModel ?? state.confirmedModel) : state.model,
        });
      }
      if (sessionSystemTextToCommit) state.sessionSystemTextInjected = sessionSystemTextToCommit;

      const isLengthLimited = stopReason === 'max_tokens' || stopReason === 'max_turn_requests';
      // Still emit whatever text we accumulated on length/turn limits — and mark
      // metadata so the UI can show the truncation cause — or complete end_turn.
      if (!isLengthLimited && compactControl && !this.supportsSystemPromptMetaForState(state)) {
        state.sessionSystemTextInjected = undefined;
      }
      const msg: AgentMessage = {
        id: messageId,
        sessionId,
        kind: 'text',
        role: 'assistant',
        content: text,
        timestamp: Date.now(),
        status: 'complete',
        metadata: {
          ...(isLengthLimited
            ? { stopReason }
            : compactControl
              ? { [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact' }
              : {}),
          ...((this.profile.strictModelSelection ? state.turnModel : state.model)
            ? { model: this.profile.strictModelSelection ? state.turnModel : state.model } : {}),
          ...(state.acpSessionId ? { resumeId: state.acpSessionId } : {}),
          ...(turnUsage ? { usage: turnUsage } : {}),
        },
      };
      state.turnModel = undefined;
      state.hasSuccessfulTurn = true;
      for (const cb of this.completeCallbacks) cb(sessionId, msg);
      this.reconcileStrictSessionModelOnIdle(sessionId, state, previousTurnModel);
      if (
        this.id === AGY_SDK_PROVIDER_ID
        && this.sessions.get(sessionId) === state
        && !state.promptInFlight
        && ((state.agyBackgroundTasks?.size ?? 0) > 0 || state.agyReactive)
      ) {
        this.syncAgyStatusAfterTurn(sessionId, state);
      }
    } finally {
      state.lastActivityAt = Date.now();
      state.hibernatedByImcodes = undefined;
      this.refreshIdleHibernateTimer();
      this.scheduleDeferredSharedRecycleIfDrained();
      this.maybeDrainPendingAuthRecycle(state.routeId, state);
    }
  }

  // ── sessionUpdate dispatch ──────────────────────────────────────────────

  private trackPromptSettlement(
    connection: AcpClientConnection,
    acpSessionId: string | undefined,
    state: KimiSdkSessionState,
    turn: Promise<PromptResponse>,
    onFulfilled: (result: PromptResponse) => Promise<void> | void,
    onRejected: (err: unknown) => void,
  ): void {
    const pendingWrites = this.promptWriteQueues.get(connection);
    let slot: { waitForPrior?: Promise<void>; release: () => void } | undefined;
    const entry: { onResponseArrived: () => void; clearPending: () => void } = {
      onResponseArrived: () => {
        if (!slot && pendingWrites) {
          slot = pendingWrites.reserveSlot(state);
        }
      },
      clearPending: () => {},
    };
    if (pendingWrites && acpSessionId) {
      let q = pendingWrites.get(acpSessionId);
      if (!q) {
        q = [];
        pendingWrites.set(acpSessionId, q);
      }
      q.push(entry);
    }
    void turn
      .then(async (result) => {
        if (slot?.waitForPrior) await slot.waitForPrior;
        return await onFulfilled(result);
      })
      .catch(async (err) => {
        if (slot?.waitForPrior) await slot.waitForPrior;
        onRejected(err);
      })
      .finally(() => {
        entry.clearPending();
        const q = acpSessionId ? pendingWrites?.get(acpSessionId) : undefined;
        if (q) {
          const idx = q.indexOf(entry);
          if (idx >= 0) q.splice(idx, 1);
          if (q.length === 0 && acpSessionId) pendingWrites?.delete(acpSessionId);
        }
        slot?.release();
      });
  }

  private enqueueSessionUpdate(
    params: SessionNotification,
    owner?: { routeId: string; state: KimiSdkSessionState; transport: IsolatedAcpTransport },
  ): void {
    if (!params || typeof params !== 'object' || typeof params.sessionId !== 'string' || !params.update || typeof params.update !== 'object') return;
    const slot = this.pendingUpdateSlots.get(params);
    if (slot) this.pendingUpdateSlots.delete(params);
    if (!slot?.waitForPrior) {
      try {
        this.handleSessionUpdate(params, owner);
      } finally {
        slot?.release();
      }
      return;
    }
    void slot.waitForPrior
      .catch(() => {})
      .then(() => {
        this.handleSessionUpdate(params, owner);
      })
      .finally(() => {
        slot.release();
      });
  }

  private handleSessionUpdate(
    params: SessionNotification,
    owner?: { routeId: string; state: KimiSdkSessionState; transport: IsolatedAcpTransport },
  ): void {
    if (!params || typeof params !== 'object' || typeof params.sessionId !== 'string' || !params.update || typeof params.update !== 'object') return;
    const resolved = this.resolveEventOwner(params.sessionId, owner);
    if (!resolved) return;
    const { routeId, state } = resolved;
    state.lastActivityAt = Date.now();

    const update = params.update as SessionUpdate;
    // While loadSession is replaying history, drop every turn-scoped event.
    // We only resurface the persisted agent text/tools when the user actually
    // asks a new question; replay is purely a server-side side-effect of
    // session/load and must not be confused with the current-turn stream.
    if (state.replaying) {
      return;
    }
    if ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      && this.shouldIgnoreRetiredOrOrphanToolUpdate(state, update)) {
      return;
    }
    if (this.id === AGY_SDK_PROVIDER_ID && state.agyForeground?.authoritative) {
      if (update.sessionUpdate === 'agent_message_chunk') {
        const text = extractTextFromContent(update.content);
        if (parseSdkRuntimeSubagentTag(text)) {
          this.handleAgentChunk(routeId,state,update);
        } else if (state.promptInFlight && text) {
          if (!state.cancelled && text.trim() && !startsWithSdkRuntimeSubagentTag(text) && hasAgyTransientErrorState(state)) {
            clearAgyStreamTimeoutState(state);
            this.clearStatus(routeId, state);
          }
          const prev = state.agySuppressedAcpText ?? '';
          if (prev.length < 4096) {
            state.agySuppressedAcpText = (prev + text).slice(0, 4096);
          }
        }
        return;
      }
      if (update.sessionUpdate === 'agent_thought_chunk') {
        if (
          state.promptInFlight
          && !state.cancelled
          && extractTextFromContent(update.content).trim()
        ) {
          state.lastThoughtAt = Date.now();
          if (hasAgyTransientErrorState(state)) {
            clearAgyStreamTimeoutState(state);
            this.clearStatus(routeId, state);
          }
        }
        return;
      }
      if (update.sessionUpdate === 'usage_update') {
        if (state.promptInFlight && !state.cancelled) {
          // Stream live mid-turn occupancy without mutating `state.agyContextUsage`
          // or `state.lastTurnUsage`: ACP `usage_update` carries no turn id, so a
          // late notification from a prior turn must never poison the successor
          // foreground turn's settled/billed usage.
          this.emitAuthoritativeAgyUsageUpdate(routeId, state, update as Record<string, unknown>);
        }
        return;
      }
      if (['plan','plan_update','plan_removed','turn_completed'].includes(update.sessionUpdate)) return;
      if (!state.promptInFlight && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
        // Tool IDs remain attributable, but an unowned delayed tool update
        // must not create an ACP autonomous generation waiting for a terminal
        // that is intentionally owned by the native lane.
        if (update.sessionUpdate === 'tool_call') this.handleToolCall(routeId,state,update);
        else this.handleToolCallUpdate(routeId,state,update);
        return;
      }
    }
    const updateRecord = update as unknown as Record<string, unknown>;
    if (this.id === AGY_SDK_PROVIDER_ID && isSdkRuntimeSubagentEventName(updateRecord.sessionUpdate)) {
      this.publishAgySubagents(routeId, state,
        this.getAgySubagentTracker(routeId, state).snapshot(updateRecord));
      return;
    }
    if (this.profile.runtimeSubagent && isSdkRuntimeSubagentEventName(updateRecord.sessionUpdate)) {
      this.emitRuntimeSubagentNotification(routeId, state, updateRecord);
      return;
    }
    if (updateRecord.sessionUpdate === 'turn_completed') {
      if (this.profile.steeringPrompts && state.autonomousTurnGeneration !== undefined) {
        this.capturePromptUsage(state, updateRecord as unknown as PromptResponse);
        const autoGen = state.autonomousTurnGeneration;
        state.autonomousTurnGeneration = undefined;
        if ((state.activePromptGenerations?.size ?? 0) === 0) {
          (state.activePromptGenerations ??= new Set()).add(autoGen);
          this.settleTurn(routeId, state, autoGen, state.cancelled ? 'cancelled' : 'end_turn');
        }
      }
      return;
    }
    if (this.id === AGY_SDK_PROVIDER_ID && update.sessionUpdate === 'agent_thought_chunk') {
      // Ignore blank, cancelled, stopped, unloaded, or post-stream-timeout idle
      // thought chunks so they never overwrite a stream-timeout hint, start a
      // spurious autonomous turn, or refresh lastThinkingAt. A non-empty thought
      // chunk on a clean loaded idle session (no armed stream timeout) falls
      // through to startAutonomousTurn for native scheduled wakeups.
      const hasThoughtText = Boolean(extractTextFromContent(update.content).trim());
      if (
        !hasThoughtText
        || state.cancelled
        || (!state.promptInFlight && (
          !state.loaded
          || state.stoppedByCancel
          || Boolean(state.agyStreamTimeoutCount)
        ))
      ) {
        return;
      }
      if (state.promptInFlight) {
        state.lastThoughtAt = Date.now();
        if (hasAgyTransientErrorState(state)) {
          clearAgyStreamTimeoutState(state);
        }
        this.emitStatus(routeId, state, { status: 'thinking', label: 'Thinking...' });
        return;
      }
    }
    const turnScopedUpdate = update.sessionUpdate === 'agent_message_chunk'
      || update.sessionUpdate === 'agent_thought_chunk'
      || update.sessionUpdate === 'tool_call'
      || update.sessionUpdate === 'tool_call_update'
      || update.sessionUpdate === 'usage_update'
      || update.sessionUpdate === 'plan'
      || update.sessionUpdate === 'plan_update';
    if (turnScopedUpdate
      && this.profile.steeringPrompts
      && !state.promptInFlight
      && state.loaded
      && !state.replaying
      && !state.cancelled
      && !state.stoppedByCancel) {
      this.startAutonomousTurn(routeId, state);
    }
    if (turnScopedUpdate && (!state.promptInFlight || state.cancelled)) {
      return;
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.handleAgentChunk(routeId, state, update);
        return;
      case 'agent_thought_chunk':
        // ACP thought chunks map to our transient "thinking" status. We
        // intentionally do NOT append the thought text to the main content
        // stream — it's reasoning, not the assistant message.
        if (extractTextFromContent(update.content).trim()) {
          state.lastThoughtAt = Date.now();
        }
        this.emitStatus(routeId, state, { status: 'thinking', label: 'Thinking...' });
        return;
      case 'tool_call':
        this.handleToolCall(routeId, state, update);
        return;
      case 'tool_call_update':
        this.handleToolCallUpdate(routeId, state, update);
        return;
      case 'current_mode_update':
        // Just informational — the user may have switched mode through the
        // agent's own command vocabulary. Treat as metadata.
        logger.debug(
          { provider: this.id, sessionId: routeId, modeId: update.currentModeId },
          `${this.profile.displayName} ACP mode changed`,
        );
        return;
      case 'usage_update': {
        // Map ACP's usage update onto our generic quota/session-info signal.
        // ACP's `UsageUpdate` is experimental; guard every field.
        const u = update as Record<string, unknown>;
        if (this.id === AGY_SDK_PROVIDER_ID) {
          this.applyAgyUsageUpdate(routeId, state, u);
        }
        const tokens = (typeof u.tokens === 'object' && u.tokens)
          ? (u.tokens as Record<string, unknown>)
          : undefined;
        // Cache for the next onComplete so transport-relay can normalize it
        // into a `usage.update` timeline event with input/output token data.
        // ACP token field names vary across Kimi ACP versions; pass the
        // raw map through and let transport-relay's normalizeUsageUpdatePayload
        // pick up `input_tokens`/`output_tokens`/`cache_*` whichever form
        // Kimi emitted.
        if (tokens) {
          const sessionState = this.sessions.get(routeId);
          if (sessionState) sessionState.lastTurnUsage = tokens;
        }
        return;
      }
      case 'plan':
      case 'plan_update':
        this.handlePlan(routeId, state, update);
        return;
      case 'plan_removed':
      case 'subagent_update':
      case 'session_message':
      case 'session_message_chunk':
      case 'notice':
      case 'compaction_update':
      case 'compaction_summary_chunk':
      case 'prompt_suggestions_update':
      case 'cursor_update':
      case 'available_commands_update':
      case 'user_message_chunk':
      case 'config_option_update':
      case 'session_info_update':
        // Ignore for now. `user_message_chunk` arrives during history replay
        // and would double-inject prior user turns into the delta stream.
        return;
      default:
        logger.debug(
          { provider: this.id, sessionId: routeId, sessionUpdate: (update as { sessionUpdate: string }).sessionUpdate },
          'Unhandled ACP session update',
        );
        return;
    }
  }

  private startAutonomousTurn(sessionId: string, state: KimiSdkSessionState): void {
    const generation = ++state.turnGeneration;
    state.autonomousTurnGeneration = generation;
    if (this.id === AGY_SDK_PROVIDER_ID) state.agyNativeTurnGeneration = generation;
    state.promptInFlight = true;
    state.promptSubmittedGeneration = generation;
    state.cancelled = false;
    state.stoppedByCancel = false;
    state.steeringUsage = undefined;
    state.lastTurnUsage = undefined;
    state.agyLatestStepUsage = undefined;
    state.agyTurnOutputTokens = undefined;
    state.agyTurnOutputComplete = undefined;
    state.agyNativeUsedInTurn = undefined;
    state.agyAuthoritativeLiveUsedTokens = undefined;
    state.agyCompactedInTurn = undefined;
    state.agyCompactedOverlapGeneration = undefined;
    state.agyCompactControl = undefined;
    state.agySuppressedAcpText = undefined;
    state.agyLastEmittedStepIndex = undefined;
    clearAgyStreamTimeoutState(state);
    state.lastThoughtAt = undefined;
    state.agyPendingNativeQuestionAtTurnStart = undefined;
    state.steeringTerminal = undefined;
    state.steeringFailure = undefined;
    state.currentText = '';
    state.currentMessageId = null;
    this.retireOpenToolCalls(sessionId, state, {
      terminalStatus: 'abandoned',
      terminalReason: 'generation_rollover',
      decisionReason: 'new_turn_started',
    });
    state.lastStatusSignature = null;
    state.turnModel = this.profile.strictModelSelection ? (state.confirmedModel ?? state.model) : undefined;
    (state.activePromptGenerations ??= new Set()).clear();
    let completeRun!: () => void;
    const run = {
      terminal: new Promise<void>((r) => { completeRun = r; }),
      complete: () => completeRun(),
    };
    this.steeringRunTerminals.set(state, run);
    if (this.profile.strictModelSelection && state.turnModel) {
      this.emitSessionInfo(sessionId, { model: state.turnModel });
    }
  }

  private handleAgentChunk(
    sessionId: string,
    state: KimiSdkSessionState,
    update: Extract<SessionUpdate, { sessionUpdate: 'agent_message_chunk' }>,
  ): void {
    const chunkText = extractTextFromContent(update.content);
    if (!chunkText) return;
    if (this.id === AGY_SDK_PROVIDER_ID) {
      const child = parseSdkRuntimeSubagentTag(chunkText);
      if (child) {
        this.publishAgySubagents(sessionId, state,
          this.getAgySubagentTracker(sessionId, state).snapshot(child));
        return;
      }
      if (startsWithSdkRuntimeSubagentTag(chunkText)) return;
    }
    const runtimeSubagentPayload = this.profile.runtimeSubagent
      ? parseSdkRuntimeSubagentTag(chunkText)
      : null;
    if (runtimeSubagentPayload) {
      this.emitRuntimeSubagentNotification(sessionId, state, runtimeSubagentPayload);
      return;
    }
    if (this.profile.runtimeSubagent && startsWithSdkRuntimeSubagentTag(chunkText)) return;
    if (chunkText.trim()) clearAgyStreamTimeoutState(state);
    this.clearStatus(sessionId, state);

    // ACP has a `messageId` field on each chunk. When it changes we start a
    // new assistant message. Fall back to our own UUID if the agent doesn't
    // populate it (older CLI versions).
    const incomingId = (update as unknown as { messageId?: string | null }).messageId ?? null;
    if (incomingId && incomingId !== state.currentMessageId) {
      state.currentMessageId = incomingId;
      state.currentText = '';
      state.agyLastFinalizedStep = undefined;
    } else if (!state.currentMessageId) {
      state.currentMessageId = randomUUID();
      state.agyLastFinalizedStep = undefined;
    }

    state.currentText += chunkText;
    state.agyContextUsage?.addText(chunkText);
    this.emitAgyUsage(sessionId, state);
    const delta: MessageDelta = {
      messageId: state.currentMessageId,
      type: 'text',
      delta: state.currentText,
      role: 'assistant',
    };
    for (const cb of this.deltaCallbacks) cb(sessionId, delta);
  }

  private emitRuntimeSubagentNotification(
    sessionId: string,
    state: KimiSdkSessionState,
    payload: Record<string, unknown>,
  ): void {
    const runtimeSubagent = this.profile.runtimeSubagent;
    if (!runtimeSubagent) return;
    const tool = buildGenericRuntimeSubagentTool({
      sessionId,
      provider: runtimeSubagent.provider,
      providerKind: runtimeSubagent.providerKind,
      providerLabel: this.profile.displayName,
      action: runtimeSubagent.action,
      payload,
      fallbackModel: state.model,
    });
    if (!tool) return;
    for (const cb of this.toolCallCallbacks) cb(sessionId, tool);
  }

  private handleToolCall(
    sessionId: string,
    state: KimiSdkSessionState,
    update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' }> & ToolCall,
  ): void {
    if (this.shouldIgnoreRetiredOrOrphanToolUpdate(state, update)) return;
    clearAgyStreamTimeoutState(state);
    this.clearStatus(sessionId, state);
    const merged: MergedToolCall = {
      toolCallId: update.toolCallId,
      title: update.title ?? update.toolCallId,
      kind: update.kind ?? undefined,
      status: update.status ?? 'pending',
      content: Array.isArray(update.content) ? update.content : [],
      rawInput: update.rawInput,
      rawOutput: update.rawOutput,
    };
    state.toolCalls.set(update.toolCallId, merged);
    this.emitMergedToolCall(sessionId, state, merged);
  }

  private handleToolCallUpdate(
    sessionId: string,
    state: KimiSdkSessionState,
    update: Extract<SessionUpdate, { sessionUpdate: 'tool_call_update' }> & ToolCallUpdate,
  ): void {
    if (this.shouldIgnoreRetiredOrOrphanToolUpdate(state, update)) return;
    if (hasAgyTransientErrorState(state)) {
      clearAgyStreamTimeoutState(state);
      this.clearStatus(sessionId, state);
    }
    const existing = state.toolCalls.get(update.toolCallId);
    // ACP spec: every field on ToolCallUpdate is optional and replaces the
    // corresponding field on the original tool_call. We synthesize a stub if
    // the agent updates a tool we never saw start (shouldn't happen, but
    // defensive).
    const merged: MergedToolCall = existing ?? {
      toolCallId: update.toolCallId,
      title: update.title ?? update.toolCallId,
      kind: update.kind ?? undefined,
      status: update.status ?? (state.promptInFlight ? 'pending' : 'completed'),
      content: [],
    };
    if (typeof update.title === 'string') merged.title = update.title;
    if (typeof update.kind === 'string') merged.kind = update.kind;
    if (typeof update.status === 'string') merged.status = update.status;
    if (Array.isArray(update.content)) merged.content = update.content;
    if ('rawInput' in update) merged.rawInput = update.rawInput;
    if ('rawOutput' in update) merged.rawOutput = update.rawOutput;
    state.toolCalls.set(update.toolCallId, merged);
    this.emitMergedToolCall(sessionId, state, merged);
  }

  private handlePlan(
    sessionId: string,
    state: KimiSdkSessionState,
    update: SessionUpdate,
  ): void {
    let input: { plan: Array<{ content: string; status: string }> } | null = null;
    if (update.sessionUpdate === 'plan_update') {
      const planContent = (update as { plan?: unknown }).plan as Record<string, unknown> | undefined;
      if (planContent?.type === 'items') {
        input = acpPlanEntriesToInput(planContent.entries);
      } else if (planContent?.type === 'markdown' && typeof planContent.markdown === 'string') {
        const text = planContent.markdown.trim();
        if (text) input = { plan: [{ content: text, status: 'in_progress' }] };
      }
    } else {
      input = acpPlanEntriesToInput((update as unknown as { entries?: unknown }).entries);
    }
    if (!input) return;
    this.clearStatus(sessionId, state);
    const plan: MergedToolCall = {
      toolCallId: `${this.id}-plan:${sessionId}`,
      title: 'plan',
      kind: 'plan',
      status: 'in_progress',
      content: [],
      rawInput: input,
    };
    state.toolCalls.set(plan.toolCallId, plan);
    this.emitMergedToolCall(sessionId, state, plan);
  }

  private emitMergedToolCall(
    sessionId: string,
    state: KimiSdkSessionState,
    merged: MergedToolCall,
  ): void {
    const normalizedStatus = mapToolStatus(merged.status);
    const output = normalizedStatus === 'running' ? undefined : flattenToolContent(merged.content);
    const evt: ToolCallEvent = {
      id: merged.toolCallId,
      name: merged.title,
      status: normalizedStatus,
      ...(merged.rawInput !== undefined ? { input: merged.rawInput } : {}),
      ...(output !== undefined ? { output } : {}),
      detail: {
        kind: merged.kind ?? 'tool_use',
        summary: merged.title,
        input: merged.rawInput,
        output,
        meta: { status: merged.status },
        raw: merged,
      },
    };
    if (this.id === AGY_SDK_PROVIDER_ID) {
      if (/^(invokesubagent|browsersubagent|sendmessage|swarm)$/.test(normalizeAgyToolName(merged.title))) this.useAgyNativeOutput(state, merged.toolCallId);
      const tracker = this.getAgySubagentTracker(sessionId, state);
      const outputValue = normalizedStatus === 'running'
        ? undefined
        : (merged.rawOutput !== undefined
          ? (typeof merged.rawOutput === 'string' ? merged.rawOutput : JSON.stringify(merged.rawOutput))
          : evt.output);
      const agEvt: ToolCallEvent = outputValue === evt.output
        ? evt
        : {
            ...evt,
            ...(outputValue !== undefined ? { output: outputValue } : {}),
            detail: evt.detail
              ? { ...evt.detail, ...(outputValue !== undefined ? { output: outputValue } : {}) }
              : evt.detail,
          };
      this.updateAgyBackgroundTasks(sessionId, state, {
        text: outputValue,
        toolName: merged.title,
        toolInput: merged.rawInput,
        toolStatus: agEvt.status,
        toolId: merged.toolCallId,
      });
      if (normalizedStatus !== 'running' && outputValue !== undefined && !isAgySubagentTool(merged.title)) {
        const recent = state.agyRecentAcpOutputs ??= [];
        recent.push({ normalizedName: normalizeAgyToolName(merged.title), title: merged.title, output: outputValue });
        if (recent.length > 32) recent.splice(0, recent.length - 32);
      }
      if (
        normalizedStatus !== 'running'
        && merged.kind !== 'plan'
        && !isAgyInteractiveToolCall(merged.title, merged.rawInput)
        && !state.agySettledAcpToolCallIds?.has(merged.toolCallId)
      ) {
        (state.agySettledAcpToolCallIds ??= new Set()).add(merged.toolCallId);
        recordAcpToolSettlement(state, {
          title: merged.title,
          rawInput: merged.rawInput,
          isSubagent: isAgySubagentTool(merged.title),
          afterStep: state.agyLastToolPlannerStep ?? -1,
        });
      }
      if (isAgySubagentTool(merged.title) && !state.agyConsumedNativeTools?.has(agEvt.id)) {
        (state.agyPendingNativeTools ??= new Map()).set(agEvt.id, agEvt);
      }
      const children = tracker.tool(agEvt);
      if (children.length) {
        this.publishAgySubagents(sessionId, state, children);
        return;
      }
    }
    const signature = JSON.stringify({
      status: evt.status,
      name: evt.name,
      input: evt.input ?? null,
      output: evt.output ?? null,
    });
    if (state.emittedToolSignatures.get(merged.toolCallId) === signature) return;
    state.emittedToolSignatures.set(merged.toolCallId, signature);
    for (const cb of this.toolCallCallbacks) cb(sessionId, evt);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  // Async on purpose: teardown must be awaitable, or shutdown resolves while
  // the SIGTERM->SIGKILL window is still open and the SIGKILL never lands.
  private async teardownChild(): Promise<void> {
    // Closing the ACP connection is implicit when we close stdin. The SDK's
    // internal readers finish when stdout ends. tree-kill the CLI so its
    // node wrapper doesn't leave grandchildren behind. Clear shared transport
    // handles before killing so the child 'exit' handler never emits spurious
    // CONNECTION_LOST errors during an intentional teardown or recycle.
    const child = this.child;
    this.child = null;
    this.connection = null;
    this.initPromise = null;
    this.sharedAuthFailedError = null;
    this.sharedAuthFailedConnection = null;
    this.sharedAuthFailedServerToken = null;
    this.sessionListSupported = false;
    this.systemPromptMetaAppendSupported = false;
    this.sharedSpawnedCwd = undefined;
    if (child && !child.killed) {
      try { child.stdin.end(); } catch { /* noop */ }
      await killProcessTree(child, { ownsProcessGroup: true });
    }
  }

  private isSubSessionRoute(routeId: string, state: KimiSdkSessionState): boolean {
    return (state.sessionName ?? routeId).startsWith('deck_sub_');
  }

  private getIdleHibernateMs(routeId?: string, state?: KimiSdkSessionState): number {
    const subRaw = Number(process.env.IMCODES_AGY_IDLE_HIBERNATE_MS);
    const subOverride = Number.isFinite(subRaw) && subRaw > 0 ? Math.floor(subRaw) : undefined;
    const isSub = routeId !== undefined && state !== undefined ? this.isSubSessionRoute(routeId, state) : true;
    if (isSub) {
      return subOverride ?? 5 * 60_000;
    }
    const mainRaw = Number(process.env.IMCODES_AGY_MAIN_IDLE_HIBERNATE_MS);
    if (Number.isFinite(mainRaw) && mainRaw > 0) {
      return Math.floor(mainRaw);
    }
    if (subOverride !== undefined) {
      return subOverride;
    }
    return 60 * 60_000;
  }

  private getMaxWarmSessions(): number {
    const raw = Number(process.env.IMCODES_AGY_MAX_WARM_SESSIONS);
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 8;
  }

  private isSessionBusy(routeId: string, state: KimiSdkSessionState): boolean {
    return (
      state.promptInFlight
      || state.replaying
      || this.sharedSessionReadyInFlight.has(routeId)
      || (state.activePromptGenerations?.size ?? 0) > 0
      || state.autonomousTurnGeneration !== undefined
      || (state.agyBackgroundTasks?.size ?? 0) > 0
      || Boolean(state.agyReactive)
      || (state.agySubagents?.activeCount() ?? 0) > 0
      || [...state.toolCalls.values()].some((tool) => tool.status === 'pending' || tool.status === 'in_progress')
      || [...this.pendingApprovals.values()].some((approval) => approval.routeId === routeId)
    );
  }

  private canHibernateSession(routeId: string, state: KimiSdkSessionState): boolean {
    return (
      this.profile.perSessionTransport === true
      && !state.incognito
      && !state.disposed
      && !state.isolatedDisposeInFlight
      && state.loaded
      && Boolean(state.acpSessionId)
      && Boolean(state.isolatedTransport?.connection || state.isolatedTransport?.child)
      && !this.isSessionBusy(routeId, state)
    );
  }

  private async hibernatePerSession(routeId: string, state: KimiSdkSessionState, reason: string): Promise<boolean> {
    if (!this.canHibernateSession(routeId, state)) return false;
    const isSubSession = this.isSubSessionRoute(routeId, state);
    logger.info({ provider: this.id, sessionId: routeId, reason, isSubSession }, `${this.profile.displayName} hibernating idle ACP session`);
    const hibernationReason = reason === 'idle_ttl' || reason === 'warm_cap_lru' ? reason : undefined;
    await this.disposeIsolatedSession(state, {
      bestEffortCloseSession: true,
      preserveResumeId: true,
      hibernationReason,
    });
    return true;
  }

  private async evictWarmPerSessionsIfNeeded(excludeSessionId: string): Promise<void> {
    if (!this.profile.perSessionTransport) return;
    const cap = this.getMaxWarmSessions();
    const isWarm = (routeId: string, s: KimiSdkSessionState): boolean => (
      !s.incognito
      && routeId !== excludeSessionId
      && Boolean(s.isolatedTransport?.child || s.isolatedTransport?.connection || this.sharedSessionReadyInFlight.has(routeId))
    );
    let liveCount = 0;
    for (const [routeId, state] of this.sessions) {
      if (isWarm(routeId, state)) liveCount += 1;
    }
    if (liveCount < cap) return;
    const candidates = [...this.sessions.entries()]
      .filter(([routeId, state]) => routeId !== excludeSessionId && this.canHibernateSession(routeId, state))
      .sort(([aId, aState], [bId, bState]) => {
        const aIsSub = this.isSubSessionRoute(aId, aState);
        const bIsSub = this.isSubSessionRoute(bId, bState);
        if (aIsSub !== bIsSub) return aIsSub ? -1 : 1;
        return (aState.lastActivityAt ?? 0) - (bState.lastActivityAt ?? 0);
      });
    for (const [victimId, victimState] of candidates) {
      if (liveCount < cap) break;
      if (await this.hibernatePerSession(victimId, victimState, 'warm_cap_lru')) {
        liveCount -= 1;
      }
    }
  }

  private refreshIdleHibernateTimer(): void {
    if (this.idleHibernateTimer) {
      clearTimeout(this.idleHibernateTimer);
      this.idleHibernateTimer = null;
    }
    if (this.isDisconnecting || !this.profile.perSessionTransport) return;
    let earliestDueAt: number | null = null;
    for (const [routeId, state] of this.sessions) {
      if (!this.canHibernateSession(routeId, state)) continue;
      const ttlMs = this.getIdleHibernateMs(routeId, state);
      const dueAt = (state.lastActivityAt ?? Date.now()) + ttlMs;
      if (earliestDueAt === null || dueAt < earliestDueAt) {
        earliestDueAt = dueAt;
      }
    }
    if (earliestDueAt === null) return;
    const delayMs = Math.max(1, earliestDueAt - Date.now());
    const timer = setTimeout(() => {
      this.idleHibernateTimer = null;
      void this.sweepIdlePerSessions();
    }, delayMs);
    timer.unref?.();
    this.idleHibernateTimer = timer;
  }

  private async sweepIdlePerSessions(): Promise<void> {
    if (this.idleSweepInFlight) {
      await this.idleSweepInFlight;
      return;
    }
    const run = (async () => {
      if (this.isDisconnecting || !this.profile.perSessionTransport) return;
      const now = Date.now();
      for (const [routeId, state] of [...this.sessions.entries()]) {
        if (!this.canHibernateSession(routeId, state)) continue;
        const ttlMs = this.getIdleHibernateMs(routeId, state);
        if (now - (state.lastActivityAt ?? 0) >= ttlMs) {
          await this.hibernatePerSession(routeId, state, 'idle_ttl');
        }
      }
    })().finally(() => {
      if (this.idleSweepInFlight === run) this.idleSweepInFlight = null;
      this.refreshIdleHibernateTimer();
    });
    this.idleSweepInFlight = run;
    await run;
  }

  private hasActiveSharedSessionWork(excludeSessionId?: string): boolean {
    for (const [routeId, state] of this.sessions) {
      if (state.incognito || routeId === excludeSessionId) continue;
      if (this.isSessionBusy(routeId, state)) {
        return true;
      }
    }
    return false;
  }

  private hasExecutableFingerprintChanged(prev: AcpExecutableFingerprint | null | undefined): boolean {
    if (!prev || !this.config) return false;
    const fresh = this.resolveAcpExecutable(this.config, { refresh: true });
    if (fresh.executable !== prev.executable) {
      const freshPrimary = captureFileFingerprint(fresh.executable);
      return freshPrimary !== null;
    }
    const currentPrimary = captureFileFingerprint(prev.executable);
    if (currentPrimary && hasFileFingerprintChanged(prev.primary, currentPrimary)) {
      return true;
    }
    if (prev.scriptPath && prev.script) {
      const nextScriptPath = fresh.prependArgs[0] ?? prev.scriptPath;
      if (nextScriptPath !== prev.scriptPath) {
        return captureFileFingerprint(nextScriptPath) !== null;
      }
      const currentScript = captureFileFingerprint(prev.scriptPath);
      if (currentScript && hasFileFingerprintChanged(prev.script, currentScript)) {
        return true;
      }
    }
    return false;
  }

  private hasSharedExecutableChanged(): boolean {
    return this.hasExecutableFingerprintChanged(this.sharedExecutableFingerprint);
  }

  private scheduleDeferredSharedRecycleIfDrained(): void {
    if (!this.pendingSharedRecycle || this.isDisconnecting || !this.config) return;
    if (this.hasActiveSharedSessionWork()) return;
    void this.recycleSharedAcpServer('deferred_drain').catch((err) => {
      logger.warn({ provider: this.id, ...this.errorLogFields(err) }, `${this.profile.displayName} deferred shared ACP recycle failed`);
    });
  }

  private async recycleSharedAcpServer(
    reason: 'binary_changed' | 'worker_spawn_enoent' | 'deferred_drain' | 'auth_refreshed',
    excludeSessionId?: string,
  ): Promise<void> {
    if (this.isDisconnecting || !this.config) return;
    if (this.sharedRecycleInFlight) {
      await this.sharedRecycleInFlight;
      return;
    }
    const recyclePromise = (async () => {
      if (this.sharedConnectInFlight) {
        await this.sharedConnectInFlight.catch(() => {});
      }
      if (this.isDisconnecting || !this.config) return;
      if (this.hasActiveSharedSessionWork(excludeSessionId)) {
        this.pendingSharedRecycle = true;
        if (reason === 'auth_refreshed') {
          this.pendingSharedAuthReset = true;
        }
        return;
      }
      this.pendingSharedRecycle = false;
      const shouldClearUnsucceededSessions = reason === 'auth_refreshed' || this.pendingSharedAuthReset;
      this.pendingSharedAuthReset = false;
      for (const state of this.sessions.values()) {
        if (state.incognito) continue;
        this.closeAgyBridges(state);
        if (shouldClearUnsucceededSessions && !state.hasSuccessfulTurn && state.acpSessionId) {
          this.releaseAcpRoute(state.acpSessionId, state.routeId);
          state.acpSessionId = undefined;
        }
        state.loaded = false;
        state.modeApplied = false;
        state.confirmedModel = undefined;
        state.modelApplyRequest = undefined;
        state.sessionSystemTextInjected = undefined;
        state.sessionSystemTextMetaDelivered = undefined;
        state.agySlotBIdentityOverride = undefined;
        state.agyContextUsageMetaSeeded = undefined;
      }
      this.cachedModels = null;
      this.cachedDefaultModel = null;
      this.sharedAuthFailedError = null;
      this.sharedAuthFailedConnection = null;
      this.sharedAuthFailedServerToken = null;
      logger.info({ provider: this.id, reason }, `${this.profile.displayName} recycling shared ACP server`);
      const mux = this.profile.multiplexedSessionTransport ? this.getMultiplexedTransport() : null;
      if (mux) {
        const muxStates = [...this.sessions.values()].filter((s) => !s.incognito && s.isolatedTransport);
        await Promise.allSettled(
          muxStates.map((s) => this.disposeIsolatedSession(s, { preserveResumeId: true })),
        );
        // Tear down BOTH any active HTTP server AND any fallback stdio child
        // BEFORE probing/restarting so peak PID count per provider stays <= 1.
        await Promise.all([
          mux.teardownServer().catch(() => {}),
          this.teardownChild().catch(() => {}),
        ]);
        if (this.isDisconnecting || !this.config) return;
        const connectPromise = (this.sharedConnectInFlight = (async () => {
          const ok = await mux.ensureServer(this.config!, { refreshExecutable: true });
          if (!ok) {
            await this.startAcpServer(this.config!, undefined, { refreshExecutable: true });
          }
        })().finally(() => {
          if (this.sharedConnectInFlight === connectPromise) this.sharedConnectInFlight = null;
        }));
        await connectPromise;
        return;
      }
      await this.teardownChild();
      if (this.isDisconnecting || !this.config) return;
      const connectPromise = (this.sharedConnectInFlight = this.startAcpServer(
        this.config,
        undefined,
        { refreshExecutable: true },
      ).finally(() => {
        if (this.sharedConnectInFlight === connectPromise) this.sharedConnectInFlight = null;
      }));
      await connectPromise;
    })().finally(() => {
      if (this.sharedRecycleInFlight === recyclePromise) this.sharedRecycleInFlight = null;
    });
    this.sharedRecycleInFlight = recyclePromise;
    await recyclePromise;
  }

  private emitSessionInfo(sessionId: string, info: SessionInfoUpdate): void {
    for (const cb of this.sessionInfoCallbacks) cb(sessionId, info);
  }

  private emitStatus(
    sessionId: string,
    state: KimiSdkSessionState,
    status: ProviderStatusUpdate,
  ): void {
    const signature = JSON.stringify({ status: status.status, label: status.label ?? null });
    if (state.lastStatusSignature === signature) return;
    state.lastStatusSignature = signature;
    for (const cb of this.statusCallbacks) cb(sessionId, status);
  }

  private clearStatus(sessionId: string, state: KimiSdkSessionState): void {
    this.emitStatus(sessionId, state, { status: null, label: null });
  }

  private emitError(sessionId: string, error: ProviderError): void {
    for (const cb of this.errorCallbacks) cb(sessionId, error);
  }

  protected resolveAcpExecutable(
    config: ProviderConfig,
    _options?: { refresh?: boolean },
  ): ReturnType<typeof resolveExecutableForSpawn> {
    const cfgEnv = config?.env && typeof config.env === 'object'
      ? mergeProcessEnv(process.env, config.env as Record<string, string>)
      : process.env;
    return resolveExecutableForSpawn(this.resolveBinaryPath(config), cfgEnv);
  }

  protected resolveBinaryPath(config: ProviderConfig | null): string {
    return typeof config?.binaryPath === 'string' && config.binaryPath.trim()
      ? config.binaryPath
      : this.profile.binary;
  }

  protected makeError(code: string, message: string, recoverable: boolean, details?: unknown): ProviderError {
    return { code, message, recoverable, ...(details !== undefined ? { details } : {}) };
  }

  /**
   * Build the only error-bearing fields permitted in ACP logs. Providers that
   * opt into privacySafeErrors (Hermes, CodeBuddy, Grok) never persist the
   * provider's message, stack, paths, environment material, or enumerable
   * custom fields. Other profiles keep their existing raw diagnostic field.
   */
  private errorLogFields(error: unknown, rawField: 'err' | 'error' = 'error'): Record<string, unknown> {
    if (this.profile.privacySafeErrors) {
      return { errorCode: getPrivacySafeErrorCode(error), ...this.acpDiagnosticFields(error) };
    }
    return { [rawField]: error };
  }

  protected resolveEffectiveEnv(
    state?: KimiSdkSessionState,
    options?: { config?: ProviderConfig; incognitoEnv?: Record<string, string | undefined>; isolated?: boolean },
  ): Record<string, string | undefined> {
    const configEnv = (options?.config ?? this.config)?.env as Record<string, string | undefined> | undefined;
    const includeStateEnv = options?.isolated ?? (state ? this.usesIsolatedTransport(state) : false);
    return mergeEnvWithoutAmbientHookCredential(
      process.env,
      configEnv,
      includeStateEnv ? state?.env : undefined,
      includeStateEnv ? (options?.incognitoEnv ?? state?.isolatedTransport?.incognitoEnv?.env) : undefined,
    );
  }

  private resolveEffectiveCwd(state?: KimiSdkSessionState): string | undefined {
    if (state && this.usesIsolatedTransport(state)) {
      return state.isolatedTransport?.spawnedCwd ?? resolveAcpSpawnCwd(state.cwd);
    }
    return this.sharedSpawnedCwd ?? resolveAcpSpawnCwd(undefined);
  }

  private classifyAgyUnattributedFailure(
    rawMessage?: string,
    opts?: { surfaceErrorText?: boolean },
  ): ProviderError {
    const cleaned = rawMessage?.replace(/^⚠️\s*/, '').replace(/\s+/g, ' ').trim();
    const privacySafe = !cleaned || !this.profile.privacySafeErrors || (!UNSAFE_PRIVACY_TEXT_RE.test(cleaned) && cleaned.length <= 400);
    if (cleaned && AGY_USAGE_LIMIT_TEXT_RE.test(cleaned)) {
      return this.makeError(
        PROVIDER_ERROR_CODES.RATE_LIMITED,
        privacySafe ? cleaned : `${this.profile.displayName} temporarily rate limited the request.`,
        true,
      );
    }
    if (cleaned && /auth|login|credential|unauthorized|forbidden/i.test(cleaned)) {
      return this.makeError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        `${this.profile.displayName} authentication is required. Complete the official CLI login and retry.`,
        false,
      );
    }
    if (cleaned && (opts?.surfaceErrorText || rawMessage?.trimStart().startsWith('⚠️')) && privacySafe) {
      return this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, cleaned, true);
    }
    return this.makeError(
      PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      'AG native foreground output could not be attributed before its deadline',
      true,
    );
  }

  private normalizeError(err: unknown, state?: KimiSdkSessionState): ProviderError {
    const normalized = this.normalizeErrorCore(err, state);
    const diagnostics = this.acpDiagnosticFields(err);
    return this.profile.privacySafeErrors && diagnostics.acpPhase
      ? { ...normalized, details: { ...diagnostics, errorCode: getPrivacySafeErrorCode(err) } }
      : normalized;
  }

  private acpDiagnosticFields(error: unknown): { acpPhase?: AcpErrorPhase; rpcCode?: number } {
    if (this.id !== AGY_SDK_PROVIDER_ID) return {};
    const phase = error && typeof error === 'object' ? this.acpErrorPhases.get(error) : undefined;
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    return { ...(phase ? { acpPhase: phase } : {}),
      ...(typeof code === 'number' && Number.isSafeInteger(code) ? { rpcCode: code } : {}) };
  }

  private logAcpFailure(error: unknown, phase: AcpErrorPhase): void {
    if (this.id !== AGY_SDK_PROVIDER_ID) return;
    if (error && typeof error === 'object') this.acpErrorPhases.set(error, phase);
    logger.warn({ provider: this.id, acpPhase: phase, ...this.errorLogFields(error) },
      `${this.profile.displayName} ACP request failed`);
  }

  private withAcpDiagnostics<T>(phase: AcpErrorPhase, request: () => Promise<T>): Promise<T> {
    // Preserve the original Promise and timing for every other ACP profile.
    if (this.id !== AGY_SDK_PROVIDER_ID) return request();
    try {
      return request().catch(error => { this.logAcpFailure(error, phase); throw error; });
    } catch (error) {
      this.logAcpFailure(error, phase);
      throw error;
    }
  }

  private normalizeErrorCore(err: unknown, state?: KimiSdkSessionState): ProviderError {
    if (err && typeof err === 'object' && 'code' in err && 'message' in err && 'recoverable' in err) {
      // Already a ProviderError.
      return err as ProviderError;
    }
    const message = extractErrorMessage(err);
    const isConnectionLost = /closed|epipe|econnreset|broken pipe|stream (?:closed|ended)|socket closed|server exited|process exited|channel closed|connection (?:lost|closed|ended|reset)|premature close|unexpected end of json/i.test(message);
    if (isConnectionLost || isWorkerSpawnMissingExecutableError(err) || this.isDisconnecting) {
      return this.makeError(
        PROVIDER_ERROR_CODES.CONNECTION_LOST,
        this.profile.privacySafeErrors ? `${this.profile.displayName} connection was lost.` : message,
        true,
        this.profile.privacySafeErrors ? undefined : err,
      );
    }
    if (this.profile.privacySafeErrors) {
      // Surface allowlisted public account/model/entitlement rejections before
      // auth/rate heuristics so query params like `utm_content=login_blocked`
      // never misclassify a membership upgrade rejection as AUTH_FAILED.
      const safeUpstream = extractSafeUpstreamRejectionMessage(err);
      if (safeUpstream) {
        return this.makeError(
          PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          `${this.profile.displayName}: ${safeUpstream}`,
          false,
        );
      }
      const classificationMessage = stripAllUrlsForClassification(message);
      const dataMessageForAuth = stripAllUrlsForClassification(extractErrorDataMessage(err));
      const isAuthFailure = /auth|login|credential|unauthorized|forbidden/i.test(classificationMessage)
        || (Boolean(dataMessageForAuth) && isExplicitCliAuthFailure(null, dataMessageForAuth));
      if (isAuthFailure) {
        if (
          this.id === AGY_SDK_PROVIDER_ID
          && hasLocalAgyCredentials(this.resolveEffectiveEnv(state), { cwd: this.resolveEffectiveCwd(state) })
        ) {
          return this.makeError(
            PROVIDER_ERROR_CODES.PROVIDER_ERROR,
            'Antigravity sign-in refresh timed out or failed while using saved local credentials. Check network reachability and retry, or re-run the official CLI login if the saved token expired.',
            true,
          );
        }
        return this.makeError(
          PROVIDER_ERROR_CODES.AUTH_FAILED,
          `${this.profile.displayName} authentication is required. Complete the official CLI login and retry.`,
          false,
        );
      }
      if (/rate|429|quota/i.test(classificationMessage)) {
        return this.makeError(
          PROVIDER_ERROR_CODES.RATE_LIMITED,
          `${this.profile.displayName} temporarily rate limited the request.`,
          true,
        );
      }
      return this.makeError(
        PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        this.id === AGY_SDK_PROVIDER_ID
          ? `${this.profile.displayName} ACP request failed${this.acpDiagnosticFields(err).acpPhase
            ? ` during ${this.acpDiagnosticFields(err).acpPhase}` : ''}. Check the official CLI login, model and connection settings before retrying.`
          : `${this.profile.displayName} ACP request failed.`,
        false,
      );
    }
    if (err instanceof RequestError) {
      // Map ACP auth_required (code -32000 in Kimi CLI today, but spec
      // reserves this code) onto our AUTH_FAILED so the UI surfaces a
      // login-needed card instead of a generic error.
      if (/auth/i.test(message)) {
        return this.makeError(PROVIDER_ERROR_CODES.AUTH_FAILED, message, false, err);
      }
      return this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, message, false, err);
    }
    if (/ENOENT|not found/i.test(message)) {
      return this.makeError(
        PROVIDER_ERROR_CODES.CONFIG_ERROR,
        `${this.profile.displayName} CLI is unavailable. Install the official CLI and authenticate before starting a session.`,
        false,
      );
    }
    if (/auth/i.test(message)) {
      return this.makeError(PROVIDER_ERROR_CODES.AUTH_FAILED, message, false, err);
    }
    return this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, message, false, err);
  }

  /** Hook used by setSessionEffort in the TransportProvider interface — we
   *  declare reasoningEffort:false so this should never be called, but other
   *  providers define the method so we mirror the shape. */
  setSessionEffort(_sessionId: string, _effort: TransportEffortLevel): void {
    // no-op — effort is baked into the model choice.
  }

  setToolExecutionGuard(guard: ToolExecutionGuard): void {
    this.toolExecutionGuard = guard;
  }

  setParticipantTurnResolver(resolver: (sessionId: string) => boolean): void {
    this.participantTurnResolver = resolver;
  }

  onApprovalRequest(cb: (sessionId: string, request: ApprovalRequest) => void): void {
    this.approvalCallbacks.push(cb);
  }

  async respondApproval(sessionId: string, requestId: string, approved: boolean): Promise<void> {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending || pending.routeId !== sessionId) return;
    this.pendingApprovals.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(
      resolveAcpManualApprovalResponse(pending.options, approved, pending.requireSingleUse || Boolean(this.toolExecutionGuard)),
    );
  }

  protected async validateConnectedAgent(
    _initializeResult: Record<string, unknown>,
    _config: ProviderConfig,
  ): Promise<void> {
    // Kimi preserves its existing lazy authentication/session behavior.
  }

  private bridgePermissionRequest(
    params: RequestPermissionRequest,
    options: RequestPermissionRequest['options'],
    requireSingleUse: boolean,
    owner?: { routeId: string; state: KimiSdkSessionState; transport: IsolatedAcpTransport },
  ): Promise<RequestPermissionResponse> {
    const resolved = this.resolveEventOwner(params.sessionId, owner);
    const routeId = resolved?.routeId;
    if (!routeId || this.approvalCallbacks.length === 0 || !selectAcpPermissionAllowOption(options, requireSingleUse)) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(requestId);
        resolve({ outcome: { outcome: 'cancelled' } });
      }, 120_000);
      this.pendingApprovals.set(requestId, { routeId, options, requireSingleUse, resolve, timer });
      const request: ApprovalRequest = {
        id: requestId,
        description: params.toolCall?.title ?? `${this.profile.displayName} requested permission to use a tool`,
        ...(params.toolCall?.title ? { tool: params.toolCall.title } : {}),
        provider: this.id,
        ...(params.toolCall?.toolCallId ? { providerToolUseId: params.toolCall.toolCallId } : {}),
      };
      for (const callback of this.approvalCallbacks) callback(routeId, request);
    });
  }

  private cancelPendingApprovals(routeId?: string): void {
    for (const [requestId, pending] of this.pendingApprovals) {
      if (routeId && pending.routeId !== routeId) continue;
      this.pendingApprovals.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ outcome: { outcome: 'cancelled' } });
    }
  }

  private hasSessionActiveWork(state: KimiSdkSessionState): boolean {
    return state.promptInFlight
      || state.replaying
      || state.toolCalls.size > 0
      || (state.agyBackgroundTasks?.size ?? 0) > 0
      || Boolean(state.agyReactive)
      || (state.agySubagents?.activeCount() ?? 0) > 0;
  }

  private clearSessionWorkAfterFailure(routeId: string): boolean {
    const state = this.sessions.get(routeId);
    if (!state) return false;
    this.clearCancelGraceTimer(state);
    const hadActiveWork = this.hasSessionActiveWork(state);
    this.interruptAndCloseAgyBridges(routeId, state);
    const run = this.steeringRunTerminals.get(state);
    if (hadActiveWork) state.settledGeneration = state.turnGeneration;
    state.activePromptGenerations?.clear();
    state.autonomousTurnGeneration = undefined;
    state.promptInFlight = false;
    state.promptSubmittedGeneration = null;
    if (!this.profile.steeringPrompts) state.activePromptAdmissions.clear();
    state.loaded = false;
    state.modeApplied = false;
    state.agySlotBIdentityOverride = undefined;
    state.confirmedModel = undefined;
    state.modelApplyRequest = undefined;
    state.steeringTerminal = undefined;
    state.steeringFailure = undefined;
    state.replaying = false;
    state.cancelled = false;
    state.stoppedByCancel = true;
    state.currentMessageId = null;
    state.currentText = '';
    state.agyCompactControl = undefined;
    state.agySuppressedAcpText = undefined;
    state.agyLastEmittedStepIndex = undefined;
    clearAgyStreamTimeoutState(state);
    state.lastThoughtAt = undefined;
    state.agyPendingNativeQuestion = undefined;
    state.agyPendingNativeQuestionAtTurnStart = undefined;
    this.retireOpenToolCalls(routeId, state, {
      terminalStatus: 'abandoned',
      terminalReason: 'no_current_work_disconnect',
      decisionReason: 'session_work_cleared_after_failure',
    });
    state.lastStatusSignature = null;
    this.clearStatus(routeId, state);
    run?.complete();
    return hadActiveWork;
  }
}

// ── Module-scope pure helpers ─────────────────────────────────────────────

/** Extract a text string from a ContentBlock if it's a textual variant.
 *  Kimi's agent_message_chunk and agent_thought_chunk carry TextContent;
 *  image/audio/resource variants are silently dropped. */
function extractTextFromContent(block: ContentBlock): string {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'text' && typeof block.text === 'string') return block.text;
  return '';
}

/** Join the content array of a completed tool call into a single human-readable
 *  string. ACP allows `content` to mix `{type:'content', content:TextContent}`
 *  and `{type:'diff',...}` entries. For the brief UI summary we only unwrap
 *  textual content; the full structured detail stays in `detail.raw`. */
function flattenToolContent(content: ToolCallContent[]): string | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') {
      parts.push(item.content.text);
    } else if (item.type === 'diff') {
      const newText = typeof item.newText === 'string' ? item.newText : '';
      parts.push(newText);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/** Map ACP's ToolCallStatus enum onto our ToolCallEvent status union. */
function mapToolStatus(status: string): 'running' | 'complete' | 'error' {
  switch (status) {
    case 'completed':
      return 'complete';
    case 'failed':
    case 'cancelled':
      return 'error';
    case 'pending':
    case 'in_progress':
    default:
      return 'running';
  }
}

const PRIVACY_SAFE_ACP_ERROR_CODES = new Set<string>([
  ...Object.values(PROVIDER_ERROR_CODES),
  'ENOENT',
  'EACCES',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
]);

function getPrivacySafeErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number' && Number.isFinite(code)) return String(Math.trunc(code));
    if (typeof code === 'string' && PRIVACY_SAFE_ACP_ERROR_CODES.has(code)) return code;
  }
  return error instanceof RequestError ? 'acp_request_error' : 'unknown';
}

interface AgyBackgroundTaskEntry {
  id: string;
  canonicalKey: string;
  description: string;
  startedAtMs: number;
  toolId?: string;
  logPath?: string;
  lastTrustedMtimeMs?: number;
  lastObservedSize?: number;
  lastProgressAtMs?: number;
}

const AGY_BACKGROUND_TASK_MAX_ACTIVE = 256;
const AGY_BACKGROUND_CLOCK_SKEW_MS = 60_000;
const AGY_BACKGROUND_TASKS_RESTART_RE = /All your subagents and background tasks have been stopped(?:\s+due to ([^.\n]+))?\.?/i;
const AGY_BACKGROUND_TASK_START_RE = /^\s*Tool is running as a background task with task id:\s*([A-Za-z0-9._:/-]+)/i;
const AGY_BACKGROUND_TASK_LOG_PATH_RE = /(?:^|\n)\s*Task logs are available at:\s*([^\r\n]+)/i;
const AGY_SYNC_OUTPUT_ENVELOPE_RE = /(?:^|\n)\s*(?:Created At:|Completed At:|The tool's output was truncated\b|Command exited with code\s+-?\d+\b|Command output:)/i;
const AGY_BACKGROUND_SPAWNING_TOOLS = new Set(['runcommand', 'schedule', 'runworkflow']);
const AGY_BACKGROUND_TASK_DESCRIPTION_RE = /(?:^|\n)\s*Task Description:\s*(.+)/i;
const AGY_BACKGROUND_TASK_FINISHED_RE = /Task id "([^"]+)" finished/gi;
const AGY_BACKGROUND_TASK_SENDER_RE = /\bsender=([^\s]+)/gi;
const AGY_MANAGE_TASK_HEADER_RE = /(?:^|\n)[ \t]*Task:\s*([A-Za-z0-9._:/-]+)\b/gi;
const AGY_MANAGE_TASK_STATUS_LINE_RE = /(?:^|\n)[ \t]*Status:\s*([A-Za-z0-9_-]+)\b/i;
const AGY_MANAGE_TASK_STATUS_RE = /\bStatus:\s*([A-Za-z0-9_-]+)\b/i;
const AGY_MANAGE_TASK_LOG_LINE_RE = /(?:^|\n)[ \t]*Log:\s*([^\r\n]+)/i;
const AGY_MANAGE_TASK_DESC_LINE_RE = /(?:^|\n)[ \t]*(?:Task Description|Description|Command):\s*([^\r\n]+)/i;
const AGY_ENV_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AGY_SECRET_KEY_NAME_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|API[-_]?KEY|APIKEY|PRIVATE[-_]?KEY|CREDENTIAL|(?:^|_)(?:PASS|AUTH)(?:$|_))/i;
const AGY_SECRET_FLAG_RE = /^--?(?:password|passwd|pass|token|access[-_]?token|refresh[-_]?token|id[-_]?token|api[-_]?key|apikey|secret|client[-_]?secret|auth[-_]?token|bearer|credential|credentials|private[-_]?key|secret[-_]?key)$/i;
const AGY_HEADER_FLAG_RE = /^(?:-H|--header)$/i;
const AGY_SENSITIVE_HEADER_RE = /\b(?:authorization|proxy-authorization|x-api-key|api[-_]?key|x-auth-token|cookie|set-cookie)\s*:/i;
const AGY_INLINE_AUTH_RE = /\b((?:Authorization|Proxy-Authorization)\s*:\s*(?:Basic|Bearer|Token)\s+)\S+/gi;
const AGY_URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+):([^/\s@]+)@/gi;
const AGY_SHELL_SEPARATORS = new Set([';', '|', '&', '(', ')', '\n', '\r']);

const AGY_EMPTY_MANAGE_TASK_LIST_RE = /^(?:there\s+(?:are|is)\s+)?no\s+(?:running|active|background)\s+tasks?(?:\s+(?:found|currently|right\s+now))?[.!]?$/i;
const AGY_MANAGE_TASK_ANY_HEADER_RE = /(?:^|\n)[ \t]*Task:\s*[A-Za-z0-9._:/-]+\b/i;

function asToolInputRecord(toolInput?: unknown): Record<string, unknown> | null {
  if (!toolInput) return null;
  if (typeof toolInput === 'string') {
    try {
      const parsed = JSON.parse(toolInput);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  }
  return typeof toolInput === 'object' && !Array.isArray(toolInput)
    ? toolInput as Record<string, unknown>
    : null;
}

function isRecurringAgyScheduleTool(toolName?: string, toolInput?: unknown): boolean {
  if (normalizeAgyToolName(toolName ?? '') !== 'schedule') return false;
  const record = asToolInputRecord(toolInput);
  if (!record) return false;
  return Boolean(record.CronExpression || record.cronExpression);
}

function isDaemonAgyRunCommandTool(toolName?: string, toolInput?: unknown): boolean {
  if (normalizeAgyToolName(toolName ?? '') !== 'runcommand') return false;
  const record = asToolInputRecord(toolInput);
  if (!record) return false;
  return record.IsDaemon === true || record.isDaemon === true;
}

function isEligibleAgyBackgroundStartTool(toolName?: string, toolInput?: unknown): boolean {
  if (!toolName || isAgySubagentTool(toolName)) return false;
  const normalized = normalizeAgyToolName(toolName);
  if (!AGY_BACKGROUND_SPAWNING_TOOLS.has(normalized)) return false;
  if (normalized === 'schedule' && isRecurringAgyScheduleTool(toolName, toolInput)) return false;
  if (normalized === 'runcommand' && isDaemonAgyRunCommandTool(toolName, toolInput)) return false;
  return true;
}

function resolveAgyGenericToolStatus(
  rowStatus: string | undefined,
  pendingStatus?: ToolCallEvent['status'],
): ToolCallEvent['status'] {
  if (pendingStatus === 'error' || isAgyTranscriptFailureStatus(rowStatus)) return 'error';
  const normalized = typeof rowStatus === 'string' ? rowStatus.trim().toUpperCase() : '';
  if (normalized === 'RUNNING' || normalized === 'PENDING' || normalized === 'IN_PROGRESS') return 'running';
  if (normalized === 'DONE' || normalized === 'COMPLETE' || normalized === 'COMPLETED' || normalized === 'SUCCESS') return 'complete';
  return pendingStatus ?? 'running';
}

function isAgyManageTaskReadyStatus(toolStatus?: string): boolean {
  const normalized = (toolStatus ?? '').trim().toLowerCase();
  return normalized === ''
    || normalized === 'complete'
    || normalized === 'completed'
    || normalized === 'done'
    || normalized === 'success';
}

function isEmptyManageTaskListResult(
  text: string,
  opts: { isSystemMessage?: boolean; toolName?: string; toolInput?: unknown; toolStatus?: string },
): boolean {
  if (opts.isSystemMessage || !isAgyManageTaskReadyStatus(opts.toolStatus)) return false;
  if (normalizeAgyToolName(opts.toolName ?? '') !== 'managetask') return false;
  const record = asToolInputRecord(opts.toolInput);
  const action = String(record?.Action ?? record?.action ?? '').trim().toLowerCase();
  if (action !== 'list') return false;
  const headerSection = stripAgyLogOutputSection(text).trim();
  if (!headerSection) return false;
  if (headerSection.startsWith('{') || headerSection.startsWith('[')) {
    try {
      const parsed = JSON.parse(headerSection);
      if (Array.isArray(parsed)) return parsed.length === 0;
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const list = [obj.tasks, obj.runningTasks, obj.running, obj.items].find(Array.isArray);
        return Array.isArray(list) && list.length === 0;
      }
      return false;
    } catch { /* fall through to prose check */ }
  }
  if (AGY_MANAGE_TASK_ANY_HEADER_RE.test(headerSection)) return false;
  return AGY_EMPTY_MANAGE_TASK_LIST_RE.test(headerSection);
}

function scanShellTokenEnd(value: string, start: number): { end: number; unclosedQuote: boolean } {
  let i = start;
  let quote: '"' | "'" | null = null;
  while (i < value.length) {
    const ch = value[i]!;
    if (quote === "'") {
      i += 1;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < value.length) {
        i += 2;
        continue;
      }
      i += 1;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === ' ' || ch === '\t' || AGY_SHELL_SEPARATORS.has(ch)) break;
    if (ch === '\\' && i + 1 < value.length) {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    i += 1;
  }
  return { end: i, unclosedQuote: quote !== null };
}

function normalizeShellTokenView(token: string): string {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | null = null;
  while (i < token.length) {
    const ch = token[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        out += ch;
      }
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < token.length) {
        const next = token[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          out += next;
          i += 2;
          continue;
        }
      }
      if (ch === '"') {
        quote = null;
      } else {
        out += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < token.length) {
      out += token[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function unquoteSingleOrDoubleShellArg(token: string): { quote: "'" | '"'; inner: string } | null {
  if (token.length < 2) return null;
  const first = token[0];
  const last = token[token.length - 1];
  if (first === "'" && last === "'") {
    return { quote: "'", inner: token.slice(1, -1) };
  }
  if (first === '"' && last === '"') {
    const rawInner = token.slice(1, -1);
    const unescaped = rawInner.replace(/\\(["\\$`])/g, '$1');
    return { quote: '"', inner: unescaped };
  }
  return null;
}

function formatRedactedAssignment(rawToken: string, lhs: string): string {
  const masked = `${lhs}=${SDK_SUBAGENT_REDACTED_VALUE}`;
  if (rawToken.startsWith("'") && rawToken.endsWith("'") && rawToken.length >= 2) return `'${masked}'`;
  if (rawToken.startsWith('"') && rawToken.endsWith('"') && rawToken.length >= 2) return `"${masked}"`;
  return masked;
}

function redactAgyBackgroundCommandSecrets(
  value: string,
  depth = 0,
): { text: string; unclosedQuote: boolean } {
  const preRedacted = value
    .replace(AGY_URL_CREDENTIALS_RE, `$1${SDK_SUBAGENT_REDACTED_VALUE}@`)
    .replace(AGY_INLINE_AUTH_RE, `$1${SDK_SUBAGENT_REDACTED_VALUE}`);
  let out = '';
  let i = 0;
  let redactNextMode: 'secret' | 'header' | null = null;
  let expectSubshellScript = false;
  let unclosedQuote = false;

  while (i < preRedacted.length) {
    const ch = preRedacted[i]!;
    if (ch === ' ' || ch === '\t' || AGY_SHELL_SEPARATORS.has(ch)) {
      if (AGY_SHELL_SEPARATORS.has(ch)) {
        redactNextMode = null;
        expectSubshellScript = false;
      }
      out += ch;
      i += 1;
      continue;
    }

    const scanned = scanShellTokenEnd(preRedacted, i);
    if (scanned.unclosedQuote) unclosedQuote = true;
    const token = preRedacted.slice(i, scanned.end);
    const normalizedToken = normalizeShellTokenView(token);
    i = scanned.end;

    if (redactNextMode === 'secret') {
      redactNextMode = null;
      out += SDK_SUBAGENT_REDACTED_VALUE;
      continue;
    }
    if (redactNextMode === 'header') {
      redactNextMode = null;
      out += AGY_SENSITIVE_HEADER_RE.test(normalizedToken) ? SDK_SUBAGENT_REDACTED_VALUE : token;
      continue;
    }

    if (expectSubshellScript) {
      expectSubshellScript = false;
      if (depth < 2) {
        const unquoted = unquoteSingleOrDoubleShellArg(token);
        if (unquoted) {
          const nested = redactAgyBackgroundCommandSecrets(unquoted.inner, depth + 1);
          if (nested.unclosedQuote) unclosedQuote = true;
          const rewrapped = unquoted.quote === "'"
            ? `'${nested.text}'`
            : `"${nested.text.replace(/([\\"])/g, '\\$1')}"`;
          out += rewrapped;
          continue;
        }
      }
    }

    const eqIdx = normalizedToken.indexOf('=');
    if (eqIdx > 0) {
      const lhs = normalizedToken.slice(0, eqIdx);
      if (AGY_ENV_IDENTIFIER_RE.test(lhs) && AGY_SECRET_KEY_NAME_RE.test(lhs)) {
        out += formatRedactedAssignment(token, lhs);
        continue;
      }
      if (AGY_SECRET_FLAG_RE.test(lhs)) {
        out += formatRedactedAssignment(token, lhs);
        continue;
      }
      if (AGY_HEADER_FLAG_RE.test(lhs) && AGY_SENSITIVE_HEADER_RE.test(normalizedToken.slice(eqIdx + 1))) {
        out += formatRedactedAssignment(token, lhs);
        continue;
      }
    }

    if (AGY_SECRET_FLAG_RE.test(normalizedToken)) {
      redactNextMode = 'secret';
    } else if (AGY_HEADER_FLAG_RE.test(normalizedToken)) {
      redactNextMode = 'header';
    } else if (normalizedToken === '--command' || normalizedToken === 'eval' || /^-[a-zA-Z]*c$/.test(normalizedToken)) {
      expectSubshellScript = true;
    }
    out += token;
  }

  return { text: out, unclosedQuote };
}

const AGY_SECRET_KEYWORD_RE = /(?:password|passwd|pass(?:$|[^a-z])|token|api[-_]?key|apikey|secret|credential|private[-_]?key|authorization)/i;

function sanitizeAgyBackgroundText(value: string, fallback?: string): string | undefined {
  const { text: redacted, unclosedQuote } = redactAgyBackgroundCommandSecrets(value);
  if (unclosedQuote && AGY_SECRET_KEYWORD_RE.test(value)) {
    return fallback ?? SDK_SUBAGENT_REDACTED_VALUE;
  }
  return sanitizeSdkSubagentText(redacted, SDK_SUBAGENT_SAFE_TEXT_MAX_LENGTH);
}

function extractAgyBackgroundTaskDescription(
  text: string,
  opts: { toolName?: string; toolInput?: unknown },
): string {
  const fallback = normalizeAgyToolName(opts.toolName ?? '') === 'schedule' ? 'Scheduled task' : 'Bash';
  const input = asToolInputRecord(opts.toolInput);
  const textDescription = AGY_BACKGROUND_TASK_DESCRIPTION_RE.exec(text)?.[1];
  const candidates = [
    input?.toolSummary,
    input?.CommandLine,
    input?.commandLine,
    input?.command,
    textDescription,
    input?.Prompt,
    input?.prompt,
    input?.description,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const sanitized = sanitizeAgyBackgroundText(candidate, fallback);
    if (sanitized) return sanitized;
  }
  return fallback;
}

function extractAgyBackgroundTaskStartIds(text: string): string[] {
  const match = AGY_BACKGROUND_TASK_START_RE.exec(text);
  if (!match?.[1]) return [];
  const logStart = text.search(/(?:^|\n)\s*Log output:/i);
  const envelopeHead = logStart >= 0 ? text.slice(0, logStart) : text;
  if (AGY_SYNC_OUTPUT_ENVELOPE_RE.test(envelopeHead)) return [];
  return [match[1]];
}

export function isLocalAgyLogPath(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!candidate) return false;
  if (platform === 'win32') {
    // Only local drive root paths (`C:\...` or `C:/...`). Rejects UNC shares
    // (`\\server\share`, `//server/share`), namespace/device paths (`\\?\UNC\...`, `\\.\...`),
    // drive-relative paths (`C:foo`), and drive-less root paths (`/foo`, `\foo`).
    return /^[A-Za-z]:[\\/]/.test(candidate);
  }
  return candidate.startsWith('/') && !candidate.startsWith('//') && !candidate.startsWith('\\\\');
}

function stripAgyLogOutputSection(text: string): string {
  const logStart = text.search(/(?:^|\n)[ \t]*Log output:/i);
  return logStart >= 0 ? text.slice(0, logStart) : text;
}

export function normalizeLocalAgyLogPath(
  rawCandidate: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const raw = rawCandidate?.trim();
  if (!raw) return undefined;
  if (/^file:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
        return undefined;
      }
      const fsPath = fileURLToPath(parsed, { windows: platform === 'win32' });
      return isLocalAgyLogPath(fsPath, platform) ? fsPath : undefined;
    } catch {
      return undefined;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    return undefined;
  }
  return isLocalAgyLogPath(raw, platform) ? raw : undefined;
}

/**
 * Extracts a local filesystem log path from Antigravity background task start output
 * (`Task logs are available at: file:///...` or plain local absolute path).
 * Remote hosts and Windows UNC/network paths are rejected without I/O.
 */
export function extractAgyBackgroundTaskLogPath(
  text: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const envelopeHead = stripAgyLogOutputSection(text);
  if (AGY_SYNC_OUTPUT_ENVELOPE_RE.test(envelopeHead)) return undefined;
  const match = AGY_BACKGROUND_TASK_LOG_PATH_RE.exec(envelopeHead);
  return normalizeLocalAgyLogPath(match?.[1], platform);
}

function refreshAgyBackgroundTaskProgress(entry: AgyBackgroundTaskEntry, nowMs: number): number | undefined {
  if (!entry.logPath) return entry.lastProgressAtMs;
  try {
    const st = fs.statSync(entry.logPath);
    if (!st.isFile()) return entry.lastProgressAtMs;
    const mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : Number.NaN;
    const size = Number.isFinite(st.size) ? st.size : 0;
    const mtimeTrusted = Number.isFinite(mtimeMs) && mtimeMs <= nowMs + AGY_BACKGROUND_CLOCK_SKEW_MS;

    let sizeChanged = false;
    if (entry.lastObservedSize === undefined) {
      entry.lastObservedSize = size;
    } else if (size !== entry.lastObservedSize) {
      entry.lastObservedSize = size;
      sizeChanged = true;
    }

    let mtimeAdvanced = false;
    if (mtimeTrusted) {
      if (entry.lastTrustedMtimeMs === undefined) {
        entry.lastTrustedMtimeMs = mtimeMs;
        if (mtimeMs >= entry.startedAtMs - 1_000) {
          entry.lastProgressAtMs = Math.max(entry.lastProgressAtMs ?? 0, Math.min(mtimeMs, nowMs));
        }
      } else if (mtimeMs > entry.lastTrustedMtimeMs) {
        entry.lastTrustedMtimeMs = mtimeMs;
        mtimeAdvanced = true;
      }
    }

    if (sizeChanged || mtimeAdvanced) {
      entry.lastProgressAtMs = Math.max(entry.lastProgressAtMs ?? 0, nowMs);
    }
  } catch {
    // Missing, deleted, or unreadable log paths gracefully produce no live progress.
  }
  return entry.lastProgressAtMs;
}

function readCachedAgyBackgroundTasksProgressAt(
  tasks: Map<string, AgyBackgroundTaskEntry> | undefined,
): number | undefined {
  if (!tasks || tasks.size === 0) return undefined;
  let latestProgressAt: number | undefined;
  let checked = 0;
  for (const entry of tasks.values()) {
    if (checked >= AGY_BACKGROUND_TASK_MAX_ACTIVE) break;
    checked += 1;
    if (entry.lastProgressAtMs !== undefined && (latestProgressAt === undefined || entry.lastProgressAtMs > latestProgressAt)) {
      latestProgressAt = entry.lastProgressAtMs;
    }
  }
  return latestProgressAt;
}

function resolveAgyBackgroundTasksProgressAt(
  tasks: Map<string, AgyBackgroundTaskEntry> | undefined,
  nowMs: number,
): number | undefined {
  if (!tasks || tasks.size === 0) return undefined;
  let latestProgressAt: number | undefined;
  let checked = 0;
  for (const entry of tasks.values()) {
    if (checked >= AGY_BACKGROUND_TASK_MAX_ACTIVE) break;
    checked += 1;
    const progressAt = refreshAgyBackgroundTaskProgress(entry, nowMs);
    if (progressAt !== undefined && (latestProgressAt === undefined || progressAt > latestProgressAt)) {
      latestProgressAt = progressAt;
    }
  }
  return latestProgressAt;
}

function resolveAgyBackgroundSystemTerminalStatus(text: string): SdkSubagentNormalizedStatus {
  if (/\bCommand exited with code 0\b/i.test(text)) return SDK_SUBAGENT_STATUS.COMPLETE;
  if (
    /\bCommand exited with code [1-9]\d*\b/i.test(text)
    || /Task id "[^"]+" finished with (?:error|failure)\b/i.test(text)
    || /Task id "[^"]+" (?:failed|errored)\b/i.test(text)
  ) {
    return SDK_SUBAGENT_STATUS.ERROR;
  }
  if (/Task id "[^"]+" (?:killed|cancelled|canceled|stopped|interrupted)\b/i.test(text)) {
    return SDK_SUBAGENT_STATUS.INTERRUPTED;
  }
  return SDK_SUBAGENT_STATUS.COMPLETE;
}

function resolveAgyManageTaskTerminalStatus(rawStatus: string | undefined): SdkSubagentNormalizedStatus | null {
  const normalized = (rawStatus ?? '').trim().toUpperCase();
  if (normalized === 'KILLED' || normalized === 'CANCELLED' || normalized === 'CANCELED' || normalized === 'STOPPED' || normalized === 'INTERRUPTED') {
    return SDK_SUBAGENT_STATUS.INTERRUPTED;
  }
  if (normalized === 'FAILED' || normalized === 'ERROR' || normalized === 'ERRORED') {
    return SDK_SUBAGENT_STATUS.ERROR;
  }
  if (normalized === 'DONE' || normalized === 'COMPLETE' || normalized === 'COMPLETED' || normalized === 'SUCCESS') {
    return SDK_SUBAGENT_STATUS.COMPLETE;
  }
  return null;
}

function splitByOffsets(text: string, regex: RegExp, includePreamble = false): string[] {
  const matches = [...text.matchAll(regex)];
  if (matches.length === 0) return [text];
  const segments: string[] = [];
  if (includePreamble && (matches[0]!.index ?? 0) > 0) {
    const preamble = text.slice(0, matches[0]!.index!);
    if (preamble.trim()) segments.push(preamble);
  }
  if (matches.length === 1 && segments.length === 0) return [text];
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i]!.index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? text.length) : text.length;
    segments.push(text.slice(start, end));
  }
  return segments;
}

const AGY_SYSTEM_MESSAGE_ENVELOPE_RE = /\[Message\](?=\s|$)/gi;

function extractSystemMessageTerminalSegments(text: string): string[] {
  const hasEnvelope = /\[Message\](?=\s|$)/i.test(text);
  const primary = hasEnvelope
    ? splitByOffsets(text, AGY_SYSTEM_MESSAGE_ENVELOPE_RE, true)
    : /Task id "[^"]+" finished/i.test(text)
      ? splitByOffsets(text, /Task id "[^"]+" finished/gi)
      : splitByOffsets(text, /\bsender=[^\s]+/gi);
  const out: string[] = [];
  for (const seg of primary) {
    const finishedMatches = [...seg.matchAll(/Task id "[^"]+" finished/gi)];
    if (finishedMatches.length > 1) {
      out.push(...splitByOffsets(seg, /Task id "[^"]+" finished/gi));
    } else {
      out.push(seg);
    }
  }
  return out;
}

interface AgyManageTaskParsedRecord {
  id: string;
  status: SdkSubagentNormalizedStatus;
  description: string;
  logPath?: string;
  output?: string;
}

function resolveAgyManageTaskStatus(rawStatus: string | undefined): SdkSubagentNormalizedStatus | null {
  const normalized = (rawStatus ?? '').trim().toUpperCase();
  if (
    normalized === 'RUNNING'
    || normalized === 'PENDING'
    || normalized === 'QUEUED'
    || normalized === 'IN_PROGRESS'
    || normalized === 'ACTIVE'
  ) {
    return SDK_SUBAGENT_STATUS.RUNNING;
  }
  return resolveAgyManageTaskTerminalStatus(normalized);
}

function extractAgyManageTaskRecordDescription(
  primaryCandidates: Array<unknown>,
  toolInput?: unknown,
): string {
  const fallback = 'Background task';
  const input = asToolInputRecord(toolInput);
  const candidates = [...primaryCandidates, input?.toolSummary];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const sanitized = sanitizeAgyBackgroundText(candidate, fallback);
    if (sanitized) return sanitized;
  }
  return fallback;
}

function parseAgyManageTaskJsonRow(
  row: Record<string, unknown>,
  fallbackId: string | undefined,
  toolInput?: unknown,
): AgyManageTaskParsedRecord | null {
  const id = [row.taskId, row.task_id, row.id].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim()
    ?? fallbackId;
  const rawStatus = [row.status, row.state].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const status = resolveAgyManageTaskStatus(rawStatus);
  if (!id || !status) return null;
  const rawLog = [row.logPath, row.log_path, row.log, row.logUrl, row.log_url]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const logPath = normalizeLocalAgyLogPath(rawLog);
  const description = extractAgyManageTaskRecordDescription([
    row.description,
    row.taskDescription,
    row.task_description,
    row.commandLine,
    row.command_line,
    row.command,
    row.title,
    row.summary,
  ], toolInput);
  return {
    id,
    status,
    description,
    ...(logPath ? { logPath } : {}),
    ...(status !== SDK_SUBAGENT_STATUS.RUNNING ? { output: sanitizeAgyBackgroundText(JSON.stringify(row)) } : {}),
  };
}

function extractAgyManageTaskRecords(
  text: string,
  opts: { toolName?: string; toolInput?: unknown; toolStatus?: string },
): AgyManageTaskParsedRecord[] {
  const results: AgyManageTaskParsedRecord[] = [];
  if (!isAgyManageTaskReadyStatus(opts.toolStatus) || normalizeAgyToolName(opts.toolName ?? '') !== 'managetask') {
    return results;
  }
  const input = asToolInputRecord(opts.toolInput);
  const actionTaskId = typeof input?.TaskId === 'string'
    ? input.TaskId.trim()
    : typeof input?.taskId === 'string'
      ? input.taskId.trim()
      : undefined;
  const action = String(input?.Action ?? input?.action ?? '').trim().toLowerCase();

  let parsedJson = false;
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        parsedJson = true;
        for (const item of parsed) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const record = parseAgyManageTaskJsonRow(item as Record<string, unknown>, undefined, opts.toolInput);
          if (record) results.push(record);
        }
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const list = [obj.tasks, obj.runningTasks, obj.running, obj.items].find(Array.isArray);
        if (Array.isArray(list)) {
          parsedJson = true;
          for (const item of list) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const record = parseAgyManageTaskJsonRow(item as Record<string, unknown>, undefined, opts.toolInput);
            if (record) results.push(record);
          }
        } else {
          const nested = [obj.task, obj.record, obj.data]
            .find((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v)));
          const row = nested ?? obj;
          const record = parseAgyManageTaskJsonRow(
            row,
            action === 'status' ? actionTaskId : undefined,
            opts.toolInput,
          );
          if (record) {
            parsedJson = true;
            results.push(record);
          }
        }
      }
    } catch { /* fall through to block parser */ }
  }

  const headerSection = stripAgyLogOutputSection(text);
  if (!parsedJson) {
    const parseTextBlock = (id: string, block: string): AgyManageTaskParsedRecord | null => {
      const statusMatch = AGY_MANAGE_TASK_STATUS_LINE_RE.exec(block) ?? AGY_MANAGE_TASK_STATUS_RE.exec(block);
      const status = resolveAgyManageTaskStatus(statusMatch?.[1]);
      if (!status) return null;
      const logPath = normalizeLocalAgyLogPath(AGY_MANAGE_TASK_LOG_LINE_RE.exec(block)?.[1]);
      const description = extractAgyManageTaskRecordDescription([AGY_MANAGE_TASK_DESC_LINE_RE.exec(block)?.[1]], opts.toolInput);
      return {
        id,
        status,
        description,
        ...(logPath ? { logPath } : {}),
        ...(status !== SDK_SUBAGENT_STATUS.RUNNING ? { output: sanitizeAgyBackgroundText(block.trim()) } : {}),
      };
    };

    const headers = [...headerSection.matchAll(AGY_MANAGE_TASK_HEADER_RE)];
    if (headers.length > 0) {
      for (let i = 0; i < headers.length; i += 1) {
        const match = headers[i]!;
        const id = match[1];
        if (!id) continue;
        const start = match.index ?? 0;
        const end = i + 1 < headers.length ? (headers[i + 1]!.index ?? headerSection.length) : headerSection.length;
        const record = parseTextBlock(id, headerSection.slice(start, end));
        if (record) results.push(record);
      }
    } else if (action === 'status' && actionTaskId && headerSection.trim()) {
      const record = parseTextBlock(actionTaskId, headerSection);
      if (record) results.push(record);
    }
  }

  const deduped = new Map<string, AgyManageTaskParsedRecord>();
  for (const record of results) {
    const prev = deduped.get(record.id);
    if (!prev) {
      deduped.set(record.id, record);
      continue;
    }
    if (prev.status !== SDK_SUBAGENT_STATUS.RUNNING && record.status === SDK_SUBAGENT_STATUS.RUNNING) {
      deduped.set(record.id, {
        ...prev,
        logPath: prev.logPath ?? record.logPath,
        description: prev.description !== 'Background task' ? prev.description : record.description,
      });
      continue;
    }
    deduped.set(record.id, {
      ...prev,
      ...record,
      logPath: record.logPath ?? prev.logPath,
      description: record.description !== 'Background task' ? record.description : prev.description,
    });
  }
  return [...deduped.values()];
}

function extractAgyBackgroundTaskTerminals(
  text: string,
): Array<{ id: string; status: SdkSubagentNormalizedStatus; output?: string }> {
  const results: Array<{ id: string; status: SdkSubagentNormalizedStatus; output?: string }> = [];
  for (const segment of extractSystemMessageTerminalSegments(text)) {
    const status = resolveAgyBackgroundSystemTerminalStatus(segment);
    for (const match of segment.matchAll(AGY_BACKGROUND_TASK_FINISHED_RE)) {
      if (match[1]) results.push({ id: match[1], status, output: segment });
    }
    for (const match of segment.matchAll(AGY_BACKGROUND_TASK_SENDER_RE)) {
      if (match[1]) results.push({ id: match[1], status, output: segment });
    }
  }
  return results;
}

interface AgyNativeOrderEntry {
  name: string;
  input: unknown;
  step: number;
  index: number;
  acpSettled?: boolean;
}

interface AgyUnmatchedAcpSettlement {
  title: string;
  rawInput?: unknown;
  isSubagent: boolean;
  afterStep: number;
}

const AGY_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function parseValidAgyIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!AGY_ISO_TIMESTAMP_RE.test(trimmed)) return undefined;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

function summarizeAgyTranscriptErrorForLog(errorText?: string, isStreamTimeout = false): string {
  if (isStreamTimeout) {
    return /\bcontext deadline exceeded\b/i.test(errorText ?? '')
      ? 'stream idle timeout (context deadline exceeded)'
      : 'stream idle timeout';
  }
  if (!errorText) return 'retryable error';
  if (/\bconnection reset by peer\b/i.test(errorText)) return 'connection reset by peer';
  if (/\bunexpected eof\b/i.test(errorText)) return 'unexpected EOF';
  if (/\bmalformed function call\b/i.test(errorText)) return 'malformed function call';
  if (/\b(?:rate limit|429|quota|resource exhausted)\b/i.test(errorText)) return 'rate limit / quota error';
  return 'retryable error';
}

function hasAgyTransientErrorState(state: KimiSdkSessionState): boolean {
  return Boolean(state.agyStreamTimeoutCount || state.agyRetryableErrorCount);
}

function clearAgyStreamTimeoutState(state: KimiSdkSessionState): void {
  state.agyStreamTimeoutAt = undefined;
  state.agyStreamTimeoutCount = undefined;
  state.agyRetryableErrorAt = undefined;
  state.agyRetryableErrorCount = undefined;
}

function clearAgyNativeToolOrder(state: KimiSdkSessionState): void {
  state.agyNativeToolOrder = [];
  state.agySettledAcpToolCallIds?.clear();
  state.agyUnmatchedAcpSettlements = [];
  state.agyLastToolPlannerStep = undefined;
}

function clearAgyNativeToolOrderPreservingPendingQuestion(state: KimiSdkSessionState): void {
  const pendingStep = state.agyPendingNativeQuestion?.stepIndex;
  const kept = pendingStep !== undefined
    ? (state.agyNativeToolOrder ?? []).filter((entry) => (
        entry.step >= pendingStep && isAgyInteractiveToolCall(entry.name, entry.input)
      ))
    : [];
  clearAgyNativeToolOrder(state);
  if (kept.length > 0) {
    state.agyNativeToolOrder = kept;
  }
}

function normalizeAgyAcpDisplayTitle(title: string): string {
  return normalizeAgyToolName(title.trim().replace(/^MCP\s+Tool\s+/i, ''));
}

function getAgyNativeToolCandidateNames(entry: AgyNativeOrderEntry): string[] {
  const names = new Set<string>();
  const norm = normalizeAgyToolName(entry.name);
  if (norm) names.add(norm);
  if (entry.name.startsWith('mcp_')) {
    const parts = entry.name.split('_');
    if (parts.length >= 3) {
      const toolSuffix = normalizeAgyToolName(parts.slice(2).join('_'));
      if (toolSuffix) names.add(toolSuffix);
      if (parts.length >= 4 && /^[0-9a-f]{6,}$/i.test(parts[2])) {
        const unhashedSuffix = normalizeAgyToolName(parts.slice(3).join('_'));
        if (unhashedSuffix) names.add(unhashedSuffix);
      }
    }
  }
  if (norm === 'callmcptool' && entry.input && typeof entry.input === 'object' && !Array.isArray(entry.input)) {
    const toolName = (entry.input as Record<string, unknown>).ToolName;
    if (typeof toolName === 'string' && toolName.trim()) {
      const inner = normalizeAgyToolName(toolName);
      if (inner) names.add(inner);
    }
  }
  return [...names];
}

function doesAcpTitleMatchNativeEntry(title: string, entry: AgyNativeOrderEntry): boolean {
  const titleNorm = normalizeAgyToolName(title);
  const titleStripped = normalizeAgyAcpDisplayTitle(title);
  if (!titleNorm && !titleStripped) return false;
  return getAgyNativeToolCandidateNames(entry).some((candidate) => candidate === titleNorm || candidate === titleStripped);
}

function isNonEmptyAgyInput(value: unknown): boolean {
  if (value === undefined) return false;
  const json = stableJson(value);
  return Boolean(json && json !== '{}' && json !== 'null');
}

function getAgyEntryMatchableInputs(entry: AgyNativeOrderEntry): unknown[] {
  const inputs: unknown[] = [];
  if (isNonEmptyAgyInput(entry.input)) inputs.push(entry.input);
  if (
    normalizeAgyToolName(entry.name) === 'callmcptool'
    && entry.input
    && typeof entry.input === 'object'
    && !Array.isArray(entry.input)
  ) {
    const innerArgs = (entry.input as Record<string, unknown>).Arguments;
    if (isNonEmptyAgyInput(innerArgs)) inputs.push(innerArgs);
  }
  return inputs;
}

function hasMatchingAgyToolInput(entry: AgyNativeOrderEntry, acpRawInput: unknown): boolean {
  if (!isNonEmptyAgyInput(acpRawInput)) return false;
  const acpJson = stableJson(acpRawInput);
  return getAgyEntryMatchableInputs(entry).some((candidate) => stableJson(candidate) === acpJson);
}

function scoreAgySettlementMatch(entry: AgyNativeOrderEntry, settlement: AgyUnmatchedAcpSettlement): 0 | 1 | 2 {
  if (isAgyInteractiveToolCall(entry.name, entry.input) || isAgySubagentTool(entry.name) !== settlement.isSubagent) return 0;
  // Confirmed tool identity is mandatory; matching input alone must never settle a different tool.
  if (!doesAcpTitleMatchNativeEntry(settlement.title, entry)) return 0;
  const entryHasInput = getAgyEntryMatchableInputs(entry).length > 0;
  const settlementHasInput = isNonEmptyAgyInput(settlement.rawInput);
  // Conflicting non-empty arguments must never settle a different invocation of the same tool.
  if (entryHasInput && settlementHasInput) {
    return hasMatchingAgyToolInput(entry, settlement.rawInput) ? 2 : 0;
  }
  return 1;
}

function selectUnambiguousAgyEntryForSettlement(
  entries: AgyNativeOrderEntry[],
  settlement: AgyUnmatchedAcpSettlement,
  minScore: 1 | 2,
): AgyNativeOrderEntry | undefined {
  const score2 = entries.find((entry) => !entry.acpSettled && scoreAgySettlementMatch(entry, settlement) === 2);
  if (score2 || minScore === 2) return score2;
  const score1Matches = entries.filter((entry) => !entry.acpSettled && scoreAgySettlementMatch(entry, settlement) === 1);
  if (score1Matches.length === 1) return score1Matches[0];
  // Refuse ambiguous name-only match when multiple candidates carry non-empty inputs without corroborating rawInput.
  if (score1Matches.length > 1 && score1Matches.every((entry) => getAgyEntryMatchableInputs(entry).length === 0)) {
    return score1Matches[0];
  }
  return undefined;
}

function recordAcpToolSettlement(state: KimiSdkSessionState, settlement: AgyUnmatchedAcpSettlement): void {
  const matched = selectUnambiguousAgyEntryForSettlement(state.agyNativeToolOrder ?? [], settlement, 1);
  if (matched) {
    matched.acpSettled = true;
    return;
  }
  const unmatched = state.agyUnmatchedAcpSettlements ??= [];
  unmatched.push(settlement);
  if (unmatched.length > 32) unmatched.splice(0, unmatched.length - 32);
}

function consumeUnmatchedAcpSettlementsForNativeBatch(
  state: KimiSdkSessionState,
  entries: AgyNativeOrderEntry[],
  stepIndex: number,
): void {
  const unmatched = state.agyUnmatchedAcpSettlements;
  if (!unmatched?.length || !entries.length) return;
  for (const minScore of [2, 1] as const) {
    for (let i = 0; i < unmatched.length; i += 1) {
      const matched = selectUnambiguousAgyEntryForSettlement(entries, unmatched[i], minScore);
      if (matched) {
        matched.acpSettled = true;
        unmatched.splice(i, 1);
        i -= 1;
      }
    }
  }
  // Drop leftover settlements recorded before this PLANNER_RESPONSE batch so they
  // cannot cross batch boundaries into future PLANNER_RESPONSE steps.
  state.agyUnmatchedAcpSettlements = unmatched.filter((s) => s.afterStep >= stepIndex);
}

function findMatchingPendingSubagent(
  state: KimiSdkSessionState,
  entry: AgyNativeOrderEntry,
  evidenceChildIds?: string[],
): { pending?: ToolCallEvent; conflicts: boolean } {
  const normalized = normalizeAgyToolName(entry.name);
  const candidates = [...(state.agyPendingNativeTools?.values() ?? [])]
    .filter((tool) => normalizeAgyToolName(tool.name) === normalized);
  if (!candidates.length) return { conflicts: false };
  const entryInputJson = stableJson(entry.input);
  const byInput = entryInputJson
    ? candidates.filter((tool) => stableJson(tool.input) === entryInputJson)
    : candidates;
  const pool = byInput.length ? byInput : candidates;
  if (evidenceChildIds?.length) {
    const exactChild = pool.find((tool) => {
      if (!tool.output?.trim()) return false;
      const toolIds = extractAgySubagentEvidenceChildIds(tool.output);
      return evidenceChildIds.some((id) => toolIds.includes(id));
    });
    if (exactChild) return { pending: exactChild, conflicts: false };
    const compatible = pool.find((tool) => {
      if (tool.status === 'running' || !tool.output?.trim()) return true;
      const toolIds = extractAgySubagentEvidenceChildIds(tool.output);
      return toolIds.length === 0 || evidenceChildIds.some((id) => toolIds.includes(id));
    });
    if (compatible) return { pending: compatible, conflicts: false };
    return { pending: pool[0], conflicts: true };
  }
  return { pending: pool[0], conflicts: false };
}

const AGY_STALE_REACTIVE_SILENCE_MS = 3 * 60_000;

function setAgyReactive(state: KimiSdkSessionState, active: boolean, nowMs = Date.now()): void {
  if (active) {
    if (!state.agyReactive) state.agyReactiveSinceMs = nowMs;
    state.agyReactive = true;
    state.agyReactiveLastActivityAt = nowMs;
    return;
  }
  state.agyReactive = false;
  state.agyReactiveSinceMs = undefined;
  state.agyReactiveLastActivityAt = undefined;
}

function matchAgyGenericRowToNativeTool(
  state: KimiSdkSessionState,
  row: AgyTranscriptRow,
): { orderEntry: AgyNativeOrderEntry; pending?: ToolCallEvent } | undefined {
  const order = state.agyNativeToolOrder;
  if (!order?.length) return undefined;
  const content = row.content ?? '';

  // 1. Exact non-subagent ACP output match.
  const recent = state.agyRecentAcpOutputs;
  if (recent?.length) {
    const recentIdx = recent.findIndex((item) => item.output === content);
    if (recentIdx >= 0) {
      const matched = recent.splice(recentIdx, 1)[0];
      let orderIdx = order.findIndex((entry) => normalizeAgyToolName(entry.name) === matched.normalizedName);
      if (orderIdx < 0 && matched.title) {
        orderIdx = order.findIndex((entry) => doesAcpTitleMatchNativeEntry(matched.title!, entry));
      }
      if (orderIdx >= 0) return { orderEntry: order.splice(orderIdx, 1)[0] };
    }
  }

  // 2. Background task notice belongs to non-subagent tools, never sub-agents.
  if (row.status === 'RUNNING' || extractAgyBackgroundTaskStartIds(content).length > 0) {
    const bgIdx = order.findIndex((entry) => {
      const n = normalizeAgyToolName(entry.name);
      return !isAgySubagentTool(entry.name) && AGY_BACKGROUND_SPAWNING_TOOLS.has(n);
    });
    if (bgIdx >= 0) return { orderEntry: order.splice(bgIdx, 1)[0] };
    const nonSubagentIdx = order.findIndex((entry) => !isAgySubagentTool(entry.name));
    return nonSubagentIdx >= 0 ? { orderEntry: order.splice(nonSubagentIdx, 1)[0] } : undefined;
  }

  // 3. Exact ACP pending subagent match (identical output or shared child ID).
  const evidenceChildIds = extractAgySubagentEvidenceChildIds(content);
  for (const [orderIdx, entry] of order.entries()) {
    if (!isAgySubagentTool(entry.name)) continue;
    const { pending } = findMatchingPendingSubagent(state, entry, evidenceChildIds);
    if (!pending || pending.status === 'running' || !pending.output?.trim()) continue;
    const pendingIds = extractAgySubagentEvidenceChildIds(pending.output);
    const matchesOutput = pending.output === content;
    const sharesChildId = evidenceChildIds.length > 0 && evidenceChildIds.some((id) => pendingIds.includes(id));
    if (matchesOutput || sharesChildId) {
      return { orderEntry: order.splice(orderIdx, 1)[0], pending };
    }
  }

  // 4. Transcript row has explicit subagent snapshot/launch evidence.
  if (evidenceChildIds.length > 0) {
    let matchedPending: ToolCallEvent | undefined;
    const eligibleIdx = order.findIndex((entry) => {
      if (!isAgySubagentTool(entry.name)) return false;
      const match = findMatchingPendingSubagent(state, entry, evidenceChildIds);
      if (match.conflicts) return false;
      matchedPending = match.pending;
      return true;
    });
    if (eligibleIdx >= 0) {
      const orderEntry = order[eligibleIdx];
      order.splice(eligibleIdx, 1);
      return { orderEntry, pending: matchedPending };
    }
  }

  // 5. No subagent evidence in row.content: prefer resolving an unconsumed
  // non-subagent tool in the batch so parallel MCP/bash outputs never shift
  // onto an unresolved or ACP-completed subagent call.
  const nonSubagentIdx = order.findIndex((entry) => !isAgySubagentTool(entry.name));
  if (nonSubagentIdx >= 0) {
    return { orderEntry: order.splice(nonSubagentIdx, 1)[0] };
  }

  // 6. Only subagent entries remain and content has no snapshot evidence.
  // Never consume/overwrite an ACP-completed subagent (already has output),
  // an actively running ACP subagent, or a subagent launch call with plain prose;
  // allow only single non-launch updates (e.g. send_message 'Message sent') or error rows.
  const first = order[0];
  const { pending } = findMatchingPendingSubagent(state, first);
  if (pending?.status === 'running') return undefined;
  if (pending?.output?.trim()) return undefined;
  const normalized = normalizeAgyToolName(first.name);
  const isLaunchTool = /^(invokesubagent|browsersubagent|swarm|subagent|agent)$/.test(normalized);
  if (isLaunchTool && !isAgyTranscriptFailureStatus(row.status)) return undefined;
  if (order.length > 1) return undefined;
  return { orderEntry: order.splice(0, 1)[0], pending };
}

const WORKER_SPAWN_MISSING_EXEC_RE = /(?:starting worker:.*(?:no such file or directory|enoent|executable file not found)|fork\/exec .*: (?:no such file or directory|executable file not found))/i;
const FREE_MODEL_DESCRIPTION_RE = /\bx0\.0+(?:\s*credits?)?\b|\bfree\b/i;
const AGY_USAGE_LIMIT_TEXT_RE = /5-hour.*usage limit|third-party usage limit|usage limit reached|quota|rate.?limit|too many requests|resource.?exhausted|\b429\b/i;

function isAgyUsageLimitNoticeText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || !AGY_USAGE_LIMIT_TEXT_RE.test(trimmed)) return false;
  return trimmed.startsWith('⚠️')
    || /(?:5-hour.*usage limit|third-party usage limit|usage limit reached)/i.test(trimmed);
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const data = (err as { data?: unknown }).data;
    if (typeof data === 'string' && data.trim()) return `${err.message} ${data}`;
    if (data && typeof data === 'object' && 'details' in data && typeof (data as { details?: unknown }).details === 'string') {
      return `${err.message} ${(data as { details: string }).details}`;
    }
    return err.message;
  }
  if (err && typeof err === 'object') {
    const record = err as { message?: unknown; data?: unknown };
    const msg = typeof record.message === 'string' ? record.message : '';
    const data = typeof record.data === 'string'
      ? record.data
      : (record.data && typeof record.data === 'object' && 'details' in record.data && typeof (record.data as { details?: unknown }).details === 'string')
        ? (record.data as { details: string }).details
        : '';
    const combined = [msg, data].filter(Boolean).join(' ').trim();
    if (combined) return combined;
  }
  return String(err);
}

function isWorkerSpawnMissingExecutableError(err: unknown): boolean {
  if (!err) return false;
  return WORKER_SPAWN_MISSING_EXEC_RE.test(extractErrorMessage(err));
}

function captureFileFingerprint(filePath: string): AcpFileFingerprint | null {
  try {
    let resolvedPath: string | null = null;
    try {
      resolvedPath = realpathSync(filePath);
    } catch {
      resolvedPath = null;
    }
    const st = statSync(resolvedPath ?? filePath);
    if (!st.isFile()) return null;
    return {
      realpath: resolvedPath,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  } catch {
    return null;
  }
}

function captureExecutableFingerprint(executable: string, firstArg?: string): AcpExecutableFingerprint | null {
  const primary = captureFileFingerprint(executable);
  if (!primary) return null;
  const scriptPath = firstArg && !firstArg.startsWith('-') ? firstArg : undefined;
  const script = scriptPath ? captureFileFingerprint(scriptPath) : undefined;
  return {
    executable,
    primary,
    ...(script ? { scriptPath, script } : {}),
  };
}

function hasFileFingerprintChanged(prev: AcpFileFingerprint, next: AcpFileFingerprint): boolean {
  return prev.realpath !== next.realpath
    || prev.dev !== next.dev
    || prev.ino !== next.ino
    || prev.size !== next.size
    || prev.mtimeMs !== next.mtimeMs;
}
