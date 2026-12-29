import { ProviderStopConfirmation, preserveProviderStopProof } from '../provider-stop-confirmation.js';
/**
 * DeepSeek Harness (`dsh`) transport provider.
 *
 * The harness is a Cordis plugin runtime rather than a callable SDK, so this
 * provider drives it as a long-lived child process: one `dsh` per IM.codes
 * session, with our bridge plugin mounted inside it (see
 * `deepseek-harness/bridge.ts`) republishing the harness session-event stream
 * as NDJSON over stdio.
 *
 * Why not the harness's own automation surfaces: the `headless` profile answers
 * exactly one task and prints only the final text, and `@deepseek-ai/dsh-acp`
 * deliberately emits one chunk per COMMITTED assistant message with no session
 * resume and no MCP. Neither can produce token-level streaming, which is the
 * whole point of a chat transport.
 *
 * The child stays alive across turns — `agent.followup()` appends to the live
 * agent, so prompt-cache prefixes survive and a turn costs one round trip
 * instead of a process start.
 */
import { gateChildStream } from '../../util/event-loop-backpressure.js';
import { mergeEnvWithoutAmbientHookCredential } from '../../../shared/hook-session-credential.js';
import { type ChildProcess } from 'node:child_process';
import { spawnWithLinuxOomProtection } from '../../util/linux-oom-score.js';
import {
  agentResourceOwner,
  bindAgentProcessResource,
  type AgentProcessResource,
} from './agent-process-resource.js';
import type { SessionResourceOwner } from '../../daemon/session-resource-registry.js';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import type {
  TransportProvider,
  ProviderConfig,
  ProviderCapabilities,
  ProviderError,
  ProviderModelInfo,
  ProviderModelList,
  ProviderStatusUpdate,
  ProviderUsageUpdate,
  ProviderDelegationNotification,
  SessionConfig,
  SessionInfoUpdate,
} from '../transport-provider.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
  type AgentDelegationNotificationResult,
} from '../../../shared/agent-delegation.js';
import {
  CONNECTION_MODES,
  SESSION_OWNERSHIP,
  PROVIDER_ERROR_CODES,
  normalizeProviderPayload,
} from '../transport-provider.js';
import { composeMessageSideProviderPrompt, getProviderSystemTextParts } from '../provider-context-routing.js';
import { rematerializeOutboundPayload } from '../transport-runtime-assembly.js';
import type { ProviderContextPayload } from '../../../shared/context-types.js';
import type { AgentMessage, MessageDelta, ToolCallEvent } from '../../../shared/agent-message.js';
import type { TransportAttachment } from '../../../shared/transport-attachments.js';
import { mergeCcPresetModelIds } from '../../../shared/cc-presets.js';
import {
  SESSION_CONTROL_METADATA_COMMAND_FIELD,
  isSessionControlCommandText,
} from '../../../shared/session-control-commands.js';
import {
  DSH_BRIDGE_COMMAND,
  DSH_BRIDGE_CWD_ENV,
  DSH_BRIDGE_MODEL_ENV,
  DSH_BRIDGE_EVENT,
  DSH_BRIDGE_RESUME_ENV,
  DSH_BRIDGE_TURN_REASON,
  DSH_PROVIDER_API_KEY_ENV,
  DSH_SESSION_EVENT,
  parseDshBridgeEvent,
  type DshBridgeCommand,
  type DshBridgeEvent,
  type DshBridgeTurnReason,
  type DshLlmConfig,
} from '../../../shared/deepseek-harness.js';
import {
  DSH_DEFAULT_PERMISSION_MODE,
  buildDshArgs,
  formatDshLaunchError,
  removeDshOverlay,
  resolveDshBinary,
  writeDshOverlay,
} from './deepseek-harness/runtime.js';
import { normalizeTransportCwd, prepareSpawnCommand, resolveExecutableForSpawn } from '../transport-paths.js';
import { killProcessTree } from '../../util/kill-process-tree.js';
import { getDefaultMcpServers } from './getDefaultMcpServers.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../../shared/memory-mcp-server-name.js';
import { NativeAgentFenceSlot, fenceOf } from '../native-agent-fence.js';
import {
  NATIVE_AGENT_ADMISSION_MODES,
  NATIVE_AGENT_FENCES,
  type NativeAgentFence,
} from '../../../shared/native-collaboration-policy.js';
import type { NativeAgentFenceResolver } from '../transport-provider.js';
import {
  MEMORY_MCP_PROVIDER_ID,
  MEMORY_MCP_STATUS,
  type MemoryMcpProviderStatusView,
} from '../../../shared/memory-ws.js';
import logger from '../../util/logger.js';

/** Grace period before a shutdown request escalates to SIGKILL. */
const SHUTDOWN_GRACE_MS = 3_000;

/**
 * Cap on the wait for the bridge's ready frame. Generous because the harness
 * bootstraps its own dependency tree on first use, but bounded so a wedged
 * start fails loudly instead of holding the runtime's dispatch lock forever.
 */
const READY_TIMEOUT_MS = 180_000;

interface DeepseekHarnessSessionState {
  routeId: string;
  sessionName?: string;
  projectName?: string;
  cwd: string;
  env?: Record<string, string>;
  /** Model the harness reported for the live agent. */
  model?: string;
  /** Model IM.codes asked for; pinned across respawns until the user changes it. */
  requestedModel?: string;
  /** Deferred model switch recorded while a turn or startup is active, flushed before next prompt/compact. */
  pendingModelSelection?: { provider?: string; model: string };
  provider?: string;
  /**
   * LLM config materialized from a ccPreset. Public route metadata is written
   * into the dsh overlay; the credential value is child-env-only.
   */
  llmConfig?: DshLlmConfig;
  /** Durable harness session id, used to resume after a restart. */
  harnessSessionId?: string;
  child: ChildProcess | null;
  /** Owner identity for the registry lease on the spawned agent CLI. */
  resourceOwner?: SessionResourceOwner | null;
  /** Registry lease for `child`; released when the child exits or is reaped. */
  agentResource?: AgentProcessResource;
  reader: ReadlineInterface | null;
  /** Resolves when the bridge has published its ready frame. */
  readyPromise: Promise<void> | null;
  /** True once the ready frame settled; a failed start must not be cached. */
  readySettled: boolean;
  resolveReady: (() => void) | null;
  rejectReady: ((err: Error) => void) | null;
  /** Cumulative assistant text for the in-flight turn. */
  currentText: string;
  currentMessageId: string | null;
  /**
   * Committed assistant messages for this turn, in order. A tool-using turn
   * commits one per model step, so these must accumulate — keeping only the
   * last one would drop everything the model said before its first tool call.
   */
  committedSegments: string[];
  turnActive: boolean;
  turnGeneration: number;
  cancelled: boolean;
  /** Tool names captured on tool/call, replayed onto the matching tool/result. */
  toolNames: Map<string, string>;
  /** Stored in the ProviderUsageUpdate shape so it is mapped exactly once. */
  lastUsage?: ProviderUsageUpdate['usage'];
  /** Model associated with `lastUsage`, echoed onto the matching completion frame. */
  lastUsageModel?: string;
  /** Session-scoped context already folded into this harness conversation. */
  sessionSystemTextInjected?: string;
  /** Session context sent this turn, promoted to `injected` only once it settles. */
  pendingSessionSystemText?: string;
  lastStatusSignature: string | null;
  /** True while the harness is executing an async context compaction bracket. */
  compacting: boolean;
  /** True while awaiting asynchronous `COMPACT_RESULT` for an admitted `/compact` turn. */
  manualCompacting?: boolean;
  disposed: boolean;
  /** The native-agent fence the live `child` was spawned with. */
  childNativeAgentFence?: NativeAgentFence;
  /** The fence of a child spawn in flight (overlay written, no child yet). */
  pendingChildNativeAgentFence?: NativeAgentFence;
  /** Deferred child recycle after login when this session was busy. */
  pendingAuthRecycle?: boolean;
  /** Active send/compact admissions (covers ensureChild and model switches before turnActive). */
  admissionInFlight?: number;
  /** IM.codes memory MCP server mounted into this harness session. */
  memoryMcp?: { command: string; args: readonly string[]; env: Record<string, string> };
}

export class DeepseekHarnessProvider implements TransportProvider {
  // The id IS the agent type the registry routes by; take it from the shared
  // vocabulary rather than re-spelling the literal a third time.
  readonly id = MEMORY_MCP_PROVIDER_ID.DEEPSEEK_HARNESS;
  readonly connectionMode = CONNECTION_MODES.LOCAL_SDK;
  readonly sessionOwnership = SESSION_OWNERSHIP.SHARED;
  readonly capabilities: ProviderCapabilities = {
    streaming: true,
    toolCalling: true,
    // The harness owns approval through its own `approval`/`permission` rows;
    // the bridge does not surface them yet, so turns run under the profile's
    // configured policy rather than asking IM.codes.
    approval: false,
    sessionRestore: true,
    multiTurn: true,
    attachments: false,
    // The harness composes its own persona and tool prompts, so IM.codes
    // context rides in the message body rather than a system slot.
    contextSupport: 'degraded-message-side-context-mapping',
    activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
    // A managed session's dsh child is spawned with the sub-agent, workflow
    // and Ralph rows disabled in its overlay.
    nativeAgentAdmission: NATIVE_AGENT_ADMISSION_MODES.SESSION_FENCE,
    compact: {
      execution: 'sdk-rpc',
      verified: true,
      completion: 'provider-event',
      cancellation: 'provider-cancel',
      reassertsSessionSystemText: true,
    },
  };

  private config: ProviderConfig | null = null;
  private sessions = new Map<string, DeepseekHarnessSessionState>();
  private readonly nativeAgentFence = new NativeAgentFenceSlot(MEMORY_MCP_PROVIDER_ID.DEEPSEEK_HARNESS);

  /**
   * Teardowns started from `failStartup`, which is synchronous by contract and
   * therefore cannot await the escalation. Discarding it would let a SIGTERM
   * land with its SIGKILL never following, so it is retained here and drained
   * by `disconnect()` — the call daemon shutdown awaits.
   */
  private pendingTeardowns = new Set<Promise<void>>();
  private deltaCallbacks: Array<(sessionId: string, delta: MessageDelta) => void> = [];
  private completeCallbacks: Array<(sessionId: string, message: AgentMessage) => void> = [];
  private errorCallbacks: Array<(sessionId: string, error: ProviderError) => void> = [];
  private toolCallCallbacks: Array<(sessionId: string, tool: ToolCallEvent) => void> = [];
  private statusCallbacks: Array<(sessionId: string, status: ProviderStatusUpdate) => void> = [];
  private sessionInfoCallbacks: Array<(sessionId: string, info: SessionInfoUpdate) => void> = [];
  private usageCallbacks: Array<(sessionId: string, update: ProviderUsageUpdate) => void> = [];

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async connect(config: ProviderConfig): Promise<void> {
    // The harness is a local CLI; there is nothing to dial. Record the config
    // and let the first spawn surface a missing binary as a session error, the
    // same way a broken CLI install behaves for other local-SDK providers.
    this.config = config;
    logger.info({ provider: this.id, binary: resolveDshBinary() }, 'DeepSeek Harness provider connected');
  }

  private isSessionBusy(state: DeepseekHarnessSessionState): boolean {
    return state.turnActive || Boolean(state.compacting) || (state.admissionInFlight ?? 0) > 0;
  }

  private maybeDrainPendingAuthRecycle(state: DeepseekHarnessSessionState): void {
    if (!state.pendingAuthRecycle || this.isSessionBusy(state) || !state.child) return;
    state.pendingAuthRecycle = false;
    void this.stopChild(state).catch(() => {});
  }

  async refreshAuthAfterLogin(): Promise<void> {
    const resets: Array<Promise<void>> = [];
    for (const state of this.sessions.values()) {
      if (this.isSessionBusy(state)) {
        state.pendingAuthRecycle = true;
        continue;
      }
      state.pendingAuthRecycle = false;
      if (state.child) {
        resets.push(this.stopChild(state));
      }
    }
    if (resets.length > 0) {
      const results = await Promise.allSettled(resets);
      const firstRejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (firstRejected) throw firstRejected.reason;
    }
  }

  async disconnect(): Promise<void> {
    // Independent waits: serial teardown would multiply the per-child grace
    // period by the number of live sessions on every daemon shutdown.
    await Promise.all([...this.sessions.keys()].map((sessionId) => this.endSession(sessionId)));
    if (this.pendingTeardowns.size > 0) {
      await Promise.allSettled([...this.pendingTeardowns]);
    }
    this.config = null;
    logger.info({ provider: this.id }, 'DeepSeek Harness provider disconnected');
  }

  async createSession(config: SessionConfig): Promise<string> {
    const routeId = config.bindExistingKey ?? config.sessionKey;
    // Stop any live child for this route even on a fresh create: the map entry
    // is replaced below, so skipping this would drop the only handle to a
    // running dsh (and its tool subprocesses) and leak it for the host's life.
    const previous = this.sessions.get(routeId);
    if (previous) await this.stopChild(previous);
    const existing = config.fresh ? undefined : previous;

    const resumeId = config.fresh ? undefined : (config.resumeId ?? existing?.harnessSessionId);
    const requestedModel = typeof config.agentId === 'string' && config.agentId.trim()
      ? config.agentId.trim()
      : existing?.requestedModel;
    this.sessions.set(routeId, {
      routeId,
      sessionName: config.sessionName ?? existing?.sessionName,
      resourceOwner: agentResourceOwner(config) ?? existing?.resourceOwner ?? null,
      projectName: config.projectName ?? existing?.projectName,
      cwd: normalizeTransportCwd(config.cwd) ?? existing?.cwd ?? normalizeTransportCwd(process.cwd())!,
      env: config.env ?? existing?.env,
      model: existing?.model,
      ...(requestedModel ? { requestedModel } : {}),
      provider: existing?.provider,
      harnessSessionId: resumeId,
      child: null,
      reader: null,
      readyPromise: null,
      readySettled: false,
      resolveReady: null,
      rejectReady: null,
      currentText: '',
      currentMessageId: null,
      committedSegments: [],
      turnActive: false,
      turnGeneration: 0,
      cancelled: false,
      toolNames: new Map(),
      sessionSystemTextInjected: existing?.sessionSystemTextInjected,
      lastStatusSignature: null,
      compacting: false,
      disposed: false,
      memoryMcp: this.buildMemoryMcp(config),
      llmConfig: config.llm,
    });
    return routeId;
  }

  async endSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.disposed = true;
    await this.stopChild(state);
    this.sessions.delete(sessionId);
    await removeDshOverlay(state.routeId);
  }

  // ── Callback registration ──────────────────────────────────────────────────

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

  onStatus(cb: (sessionId: string, status: ProviderStatusUpdate) => void): () => void {
    this.statusCallbacks.push(cb);
    return () => { this.statusCallbacks = this.statusCallbacks.filter((entry) => entry !== cb); };
  }

  onSessionInfo(cb: (sessionId: string, info: SessionInfoUpdate) => void): () => void {
    this.sessionInfoCallbacks.push(cb);
    return () => { this.sessionInfoCallbacks = this.sessionInfoCallbacks.filter((entry) => entry !== cb); };
  }

  onUsage(cb: (sessionId: string, update: ProviderUsageUpdate) => void): () => void {
    this.usageCallbacks.push(cb);
    return () => { this.usageCallbacks = this.usageCallbacks.filter((entry) => entry !== cb); };
  }

  setSessionAgentId(sessionId: string, agentId: string): void {
    const state = this.sessions.get(sessionId);
    const rawModel = agentId.trim();
    const configuredProvider = state?.llmConfig?.provider;
    const explicitSlash = rawModel.indexOf('/');
    const provider = configuredProvider ?? (explicitSlash > 0 ? rawModel.slice(0, explicitSlash) : state?.provider);
    const providerPrefix = provider ? `${provider}/` : '';
    const model = providerPrefix && rawModel.startsWith(providerPrefix)
      ? rawModel.slice(providerPrefix.length)
      : rawModel;
    if (!state || !model || state.requestedModel === model) return;
    state.requestedModel = model;
    const child = state.child;
    if (!child) {
      state.pendingModelSelection = undefined;
      return;
    }
    if (!state.readySettled || state.turnActive) {
      state.pendingModelSelection = { ...(provider ? { provider } : {}), model };
      return;
    }
    state.pendingModelSelection = undefined;
    if (this.write(state, {
      type: DSH_BRIDGE_COMMAND.SET_MODEL,
      ...(provider ? { provider } : {}),
      model,
    })) {
      return;
    }
    // Stdin unavailable on an idle child: detach and tear down so the next send respawns cleanly.
    this.detachChild(state);
    void this.stopChild(state, child);
  }

  private flushPendingModelSelection(state: DeepseekHarnessSessionState): boolean {
    const pending = state.pendingModelSelection;
    if (!pending) return true;
    if (!state.child || !state.readySettled) return false;
    state.pendingModelSelection = undefined;
    return this.write(state, {
      type: DSH_BRIDGE_COMMAND.SET_MODEL,
      ...(pending.provider ? { provider: pending.provider } : {}),
      model: pending.model,
    });
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  async send(
    sessionId: string,
    payloadOrMessage: string | ProviderContextPayload,
    attachments?: TransportAttachment[],
    extraSystemPrompt?: string,
  ): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw this.makeError(PROVIDER_ERROR_CODES.SESSION_NOT_FOUND, `Unknown session ${sessionId}`, false);
    }
    const payload = normalizeProviderPayload(payloadOrMessage, attachments, extraSystemPrompt);
    if (typeof payload.userMessage === 'string' && isSessionControlCommandText(payload.userMessage, 'compact')) {
      await this.compactSession(state);
      return;
    }
    const systemParts = getProviderSystemTextParts(payload);
    const sessionSystemText = systemParts.sessionSystemText;
    // Stable session instructions are re-sent only when they change; the harness
    // keeps full history, so repeating them every turn would grow the prefix
    // without adding information.
    const includeSessionSystemText = !!sessionSystemText
      && state.sessionSystemTextInjected !== sessionSystemText;
    const text = composeMessageSideProviderPrompt(payload, { includeSessionSystemText });
    if (!text.trim()) return;

    // Announce work BEFORE the child is up: a first turn pays the harness's
    // own dependency bootstrap, and the session should not look idle for it.
    state.admissionInFlight = (state.admissionInFlight ?? 0) + 1;
    try {
      this.emitStatus(sessionId, state, { status: 'working', label: null });
      state.turnGeneration++;
      await this.ensureChild(state);
      if (!this.flushPendingModelSelection(state)) {
        this.clearStatus(sessionId, state);
        throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, 'dsh bridge stdin is unavailable', true);
      }
      let outboundPayload: ProviderContextPayload;
      try {
        outboundPayload = rematerializeOutboundPayload(payload);
      } catch (err) {
        this.clearStatus(sessionId, state);
        throw err;
      }
      const outboundSystemParts = getProviderSystemTextParts(outboundPayload);
      const outboundSessionSystemText = outboundSystemParts.sessionSystemText;
      const outboundIncludeSessionSystemText = !!outboundSessionSystemText
        && state.sessionSystemTextInjected !== outboundSessionSystemText;
      const outboundText = composeMessageSideProviderPrompt(outboundPayload, { includeSessionSystemText: outboundIncludeSessionSystemText });
      state.currentText = '';
      state.committedSegments = [];
      state.currentMessageId = `${state.routeId}:${randomUUID()}`;
      state.turnActive = true;
      state.cancelled = false;
      state.toolNames.clear();
      // Stale counters would otherwise be stamped onto a turn that reports none.
      state.lastUsage = undefined;
      state.lastUsageModel = undefined;
      if (!this.write(state, { type: DSH_BRIDGE_COMMAND.PROMPT, text: outboundText })) {
        state.turnActive = false;
        throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, 'dsh bridge stdin is unavailable', true);
      }
      // Only claim the session text landed once the turn actually settles: `write`
      // is a silent no-op on a closed stdin, and committing here would leave a
      // retried turn permanently stripped of its session instructions.
      state.pendingSessionSystemText = outboundIncludeSessionSystemText ? outboundSessionSystemText : undefined;
    } finally {
      state.admissionInFlight = Math.max(0, (state.admissionInFlight ?? 1) - 1);
      this.maybeDrainPendingAuthRecycle(state);
    }
  }

  private async compactSession(state: DeepseekHarnessSessionState): Promise<void> {
    const sessionId = state.routeId;
    if (this.isSessionBusy(state)) {
      throw this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, 'dsh compact failed: session has an active turn', true);
    }
    state.admissionInFlight = (state.admissionInFlight ?? 0) + 1;
    try {
      this.emitStatus(sessionId, state, { status: 'compacting', label: 'Compacting conversation...' });
      state.turnGeneration++;
      try {
        await this.ensureChild(state);
      } catch (error) {
        this.clearStatus(sessionId, state);
        throw error;
      }
      if (!this.flushPendingModelSelection(state)) {
        this.clearStatus(sessionId, state);
        throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, 'dsh bridge stdin is unavailable', true);
      }
      this.resetTurn(state);
      state.turnActive = true;
      state.compacting = true;
      state.manualCompacting = true;
      state.cancelled = false;
      if (!this.write(state, { type: DSH_BRIDGE_COMMAND.COMPACT })) {
        state.turnActive = false;
        state.compacting = false;
        state.manualCompacting = false;
        this.clearStatus(sessionId, state);
        this.resetTurn(state);
        throw this.makeError(PROVIDER_ERROR_CODES.CONNECTION_LOST, 'dsh bridge stdin is unavailable', true);
      }
    } finally {
      state.admissionInFlight = Math.max(0, (state.admissionInFlight ?? 1) - 1);
      this.maybeDrainPendingAuthRecycle(state);
    }
  }

  async notifyActiveDelegation(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    const state = this.sessions.get(sessionId);
    if (!state?.turnActive || state.cancelled || !state.child) {
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
    }
    // Both delegation replies and explicit queue appends are next-boundary
    // steering messages in dsh. `followup()` would defer them until idle and
    // defeat the product's Append/now contract; `steer()` keeps the current
    // tool batch alive and inserts the text before the next model step.
    return this.write(state, { type: DSH_BRIDGE_COMMAND.STEER, text: notification.text })
      ? AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED
      : AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE;
  }

  private readonly stopConfirmations = new ProviderStopConfirmation();

  cancelAndWait(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    const capturedChild = state?.child;
    if (!state || !capturedChild) return Promise.reject(new Error('Provider child unavailable for Stop'));
    const onExit = () => this.stopConfirmations.complete(capturedChild);
    capturedChild.once('exit', onExit);
    const generation = state.turnGeneration;
    const operation = this.stopConfirmations.confirm(capturedChild, () => this.cancel(sessionId),
      () => this.sessions.get(sessionId) === state && state.turnGeneration === generation);
    return preserveProviderStopProof(operation, operation.finally(() => capturedChild.removeListener('exit', onExit)));
  }

  async cancel(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state || !state.child) return;
    state.cancelled = true;
    this.write(state, { type: DSH_BRIDGE_COMMAND.CANCEL });
  }

  async restoreSession(sessionId: string): Promise<boolean> {
    return this.sessions.has(sessionId);
  }

  /** Clear injected system-text tracking after compaction or identity changes. */
  refreshSessionSystemText(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.sessionSystemTextInjected = undefined;
    state.pendingSessionSystemText = undefined;
  }

  /**
   * IM.codes' managed memory/send/cron MCP, described for the harness's own MCP
   * client row. Built per session because its env carries the session identity.
   */
  private buildMemoryMcp(config: SessionConfig): DeepseekHarnessSessionState['memoryMcp'] {
    const server = getDefaultMcpServers(config)[IMCODES_MEMORY_MCP_SERVER_NAME];
    if (!server) return undefined;
    return { command: server.command, args: server.args, env: server.env };
  }

  /**
   * Advertise preset-registered models when a ccPreset session is active;
   * non-preset sessions resolve models from the user's `~/.dsh` config.
   */
  async listModels(): Promise<ProviderModelList> {
    const models: ProviderModelInfo[] = [];
    const seen = new Set<string>();
    for (const state of this.sessions.values()) {
      if (state.disposed || !state.llmConfig) continue;
      const provider = state.llmConfig.provider;
      for (const rawId of mergeCcPresetModelIds(state.llmConfig.model, state.llmConfig.availableModels)) {
        const id = provider && !rawId.includes('/') ? `${provider}/${rawId}` : rawId;
        if (seen.has(id)) continue;
        seen.add(id);
        models.push({
          id,
          name: provider ? `${provider} · ${rawId}` : rawId,
        });
      }
    }
    return models.length > 0 ? { models, isAuthenticated: true } : { models: [] };
  }

  getMemoryMcpStatus(): MemoryMcpProviderStatusView {
    return {
      providerId: this.id,
      status: this.config ? MEMORY_MCP_STATUS.READY : MEMORY_MCP_STATUS.UNKNOWN,
      connected: Boolean(this.config),
      degradedReasons: [],
    };
  }

  getSessionDiagnostics(sessionId: string): Record<string, unknown> | null {
    const state = this.sessions.get(sessionId);
    if (!state) return null;
    return {
      provider: this.id,
      binary: resolveDshBinary(),
      cwd: state.cwd,
      model: state.model,
      harnessSessionId: state.harnessSessionId,
      childRunning: !!state.child,
      ...(state.child?.pid ? { childPid: state.child.pid } : {}),
      turnActive: state.turnActive,
      memoryMcpMounted: !!state.memoryMcp,
    };
  }

  // ── Child process ──────────────────────────────────────────────────────────

  private async ensureChild(state: DeepseekHarnessSessionState): Promise<void> {
    // Only a SETTLED-OK start may be reused. A rejected readyPromise must never
    // be cached: `dsh` missing from PATH emits 'error'+'close' and never 'exit',
    // so without this the first ENOENT would be replayed by every later send()
    // for the life of the session, even after the user installs it.
    if (state.child && state.readyPromise) {
      await state.readyPromise;
      return;
    }
    if (state.child) this.detachChild(state);

    // Decided on the spawn path before the overlay is written; recorded as
    // pending so an admission check during the write sees this spawn's fence.
    const nativeAgentsFenced = this.nativeAgentFence.required(state.routeId, state.sessionName);
    state.pendingChildNativeAgentFence = fenceOf(nativeAgentsFenced);
    const resumeId = state.harnessSessionId;
    const permissionMode = (state.env?.DSH_PERMISSION_MODE ?? process.env.DSH_PERMISSION_MODE)?.trim() || DSH_DEFAULT_PERMISSION_MODE;
    let overlayPath: string;
    try {
      overlayPath = await writeDshOverlay({
        sessionKey: state.routeId,
        ...(state.memoryMcp ? { memoryMcp: state.memoryMcp } : {}),
        ...(state.llmConfig ? { llm: state.llmConfig } : {}),
        nativeAgentsFenced,
        permissionMode,
      });
    } catch (error) {
      state.pendingChildNativeAgentFence = undefined;
      throw error;
    }
    // Capture the latest requested model AFTER overlay I/O and right before
    // spawn so setSessionAgentId updates made during overlay writes apply to
    // the initial child env instead of being dropped.
    const spawnedModel = state.requestedModel;
    state.pendingModelSelection = undefined;
    const childEnv: NodeJS.ProcessEnv = {
      ...mergeEnvWithoutAmbientHookCredential(process.env, state.env),
      DSH_PERMISSION_MODE: permissionMode,
      [DSH_BRIDGE_CWD_ENV]: state.cwd,
      ...(resumeId ? { [DSH_BRIDGE_RESUME_ENV]: resumeId } : {}),
      // The harness picks the model when it creates the agent, so IM.codes
      // pins it here too. A ccPreset's route metadata rides the overlay while
      // its credential stays out of that file and enters only this child.
      ...(spawnedModel ? { [DSH_BRIDGE_MODEL_ENV]: spawnedModel } : {}),
      ...(state.llmConfig?.apiKey
        ? { [DSH_PROVIDER_API_KEY_ENV]: state.llmConfig.apiKey }
        : {}),
    };
    // On Windows `dsh` is an npm .cmd shim, which bare spawn() cannot execute;
    // this resolves it to `node <script>` the same way every other local-SDK
    // provider does.
    const executable = resolveExecutableForSpawn(resolveDshBinary());
    const prepared = prepareSpawnCommand(executable, buildDshArgs(overlayPath), childEnv);
    const child = spawnWithLinuxOomProtection(prepared.command, prepared.args, {
      // Own process group and session on POSIX. A reparented descendant keeps
      // its PGID but loses its PPID, so after the agent parent dies this is the
      // only ownership token teardown still has. Without it the eight vitest
      // workers of the incident were unreachable on PPID=1.
      detached: process.platform !== 'win32',
      cwd: state.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      windowsHide: true,
    });
    state.child = child;
    state.childNativeAgentFence = fenceOf(nativeAgentsFenced);
    state.pendingChildNativeAgentFence = undefined;
    // Crash coverage: if the daemon dies without running teardown, the startup
    // sweep reaps this group using the registry's process-start fingerprint.
    state.agentResource = bindAgentProcessResource(state.resourceOwner ?? null, child);
    state.readySettled = false;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;
    const readyPromise = new Promise<void>((resolve, reject) => {
      state.resolveReady = () => { state.readySettled = true; resolve(); };
      state.rejectReady = (err) => { state.readySettled = false; reject(err); };
    });
    state.readyPromise = readyPromise;
    // Never await an unbounded start. Without this a harness that hangs during
    // its first-run dependency bootstrap would pend forever, holding the
    // runtime's dispatch lock with no error to show the user.
    readyTimer = setTimeout(() => {
      if (state.child === child && !state.readySettled) {
        this.failStartup(state, child, `dsh did not become ready within ${READY_TIMEOUT_MS}ms`);
      }
    }, READY_TIMEOUT_MS);
    readyTimer.unref?.();
    const clearReadyTimer = (): void => {
      if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
    };
    void readyPromise.then(clearReadyTimer, clearReadyTimer);

    child.on('error', (err) => {
      // spawn failures (ENOENT) surface here and never produce an 'exit'.
      this.failStartup(state, child, formatDshLaunchError(err));
    });
    // stdin errors are asynchronous: an EPIPE from writing to an exiting child
    // arrives as an 'error' event, which is an uncaught exception without a
    // listener. Siblings (codex-sdk, qwen) install one for the same reason.
    child.stdin?.on('error', (err) => {
      logger.debug({ provider: this.id, session: state.sessionName, err }, 'dsh stdin error');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      if (line) logger.debug({ provider: this.id, session: state.sessionName, line: line.slice(0, 500) }, 'dsh stderr');
    });
    const onGone = (reason: string): void => {
      // A predecessor killed by stopChild can emit its terminal event AFTER a
      // replacement is live; without this guard it would close the new child's
      // reader and drop its readyPromise, orphaning a running process.
      if (state.child !== child) return;
      const wasActive = state.turnActive;
      const wasStarting = !state.readySettled;
      this.detachChild(state, reason);
      if (state.disposed) return;
      if (wasStarting) {
        // Exit before ready is a startup failure, not a turn failure: reject so
        // the awaiting send() fails loudly instead of pending forever.
        this.failStartup(state, child, reason);
        return;
      }
      if (wasActive) {
        this.failSession(state, reason);
      } else if (state.compacting) {
        state.compacting = false;
        this.clearStatus(state.routeId, state);
      }
    };
    child.on('exit', (code, signal) => {
      this.stopConfirmations.complete(child);
      onGone(`dsh exited (code=${code ?? 'null'} signal=${signal ?? 'null'})`);
    });
    child.on('close', (code, signal) => {
      this.stopConfirmations.complete(child);
      onGone(`dsh closed (code=${code ?? 'null'} signal=${signal ?? 'null'})`);
    });

    if (child.stdout) {
      const reader = createInterface({ input: gateChildStream(child.stdout) });
      state.reader = reader;
      reader.on('line', (line) => this.handleLine(state, line));
    }

    await readyPromise;
  }

  setNativeAgentFenceResolver(resolver: NativeAgentFenceResolver): void {
    this.nativeAgentFence.install(resolver);
  }

  /**
   * A live dsh child has exactly the fence it was spawned with, and receives
   * appended messages, so an unfenced live child proves nothing. With no child
   * (and none being spawned), the next send's spawn decides the fence.
   */
  async getNativeAgentFence(providerSessionId: string): Promise<NativeAgentFence> {
    const state = this.sessions.get(providerSessionId);
    if (!state) return NATIVE_AGENT_FENCES.PROVIDER_DEFAULT;
    if (state.child) return state.childNativeAgentFence ?? NATIVE_AGENT_FENCES.PROVIDER_DEFAULT;
    if (state.pendingChildNativeAgentFence) return state.pendingChildNativeAgentFence;
    return this.nativeAgentFence.nextLaunchFence(providerSessionId, state.sessionName);
  }

  /** Drop this session's references to its child without terminating it. */
  private detachChild(state: DeepseekHarnessSessionState, reason = 'dsh child detached'): void {
    const reject = state.rejectReady;
    state.rejectReady = null;
    state.resolveReady = null;
    state.child = null;
    state.childNativeAgentFence = undefined;
    state.pendingModelSelection = undefined;
    state.reader?.close();
    state.reader = null;
    state.readyPromise = null;
    state.readySettled = false;
    state.manualCompacting = false;
    if (reject) {
      reject(new Error(reason));
    }
  }

  /**
   * Fail a start that never reached ready. Rejecting `readyPromise` is what
   * unblocks the awaiting `send()`; the child is also killed so a bridge that
   * reported an error but stayed alive (its stdin reader is never installed on
   * that path) cannot linger holding the harness session lock.
   */
  private failStartup(state: DeepseekHarnessSessionState, child: ChildProcess, message: string): void {
    const reject = state.rejectReady;
    state.rejectReady = null;
    state.resolveReady = null;
    if (state.child === child) this.detachChild(state);
    state.turnActive = false;
    // Retained, not discarded: disconnect() drains this before shutdown
    // reports the phase complete.
    const reaped = killProcessTree(child, { ownsProcessGroup: true }).catch(() => {});
    this.pendingTeardowns.add(reaped);
    void reaped.finally(() => { this.pendingTeardowns.delete(reaped); });
    if (reject) {
      reject(new Error(message));
      return;
    }
    if (!state.disposed) {
      this.emitError(state.routeId, {
        code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        message,
        recoverable: true,
      });
    }
  }

  /**
   * Terminate a child, giving the bridge a chance to flush its session log
   * first — a hard kill would lose the tail of the conversation and break the
   * next resume. `explicitChild` lets callers detach the state up front and
   * still stop the process they detached.
   */
  private async stopChild(
    state: DeepseekHarnessSessionState,
    explicitChild?: ChildProcess | null,
  ): Promise<void> {
    const child = explicitChild ?? state.child;
    if (!child) return;
    if (state.child === child) {
      try {
        this.write(state, { type: DSH_BRIDGE_COMMAND.SHUTDOWN });
      } catch {
        // stdin may already be closed; fall through to the timed kill.
      }
    } else if (child.stdin && !child.stdin.destroyed) {
      try {
        child.stdin.write(`${JSON.stringify({ type: DSH_BRIDGE_COMMAND.SHUTDOWN })}\n`);
      } catch {
        // Detached child already gone.
      }
    }
    if (state.child === child) this.detachChild(state);
    // killProcessTree owns the graceful-then-SIGKILL escalation and no-ops when
    // the child already exited; the harness spawns its own tool subprocesses,
    // which a bare kill would orphan (Windows has no process group to signal).
    await killProcessTree(child, { gracefulMs: SHUTDOWN_GRACE_MS, ownsProcessGroup: true }).catch(() => {});
  }

  private write(state: DeepseekHarnessSessionState, command: DshBridgeCommand): boolean {
    const stdin = state.child?.stdin;
    if (!stdin || stdin.destroyed) return false;
    try {
      // A false Writable.write() result is backpressure, not rejection: the
      // bytes are already accepted into Node's buffer. Only absence,
      // destruction, or a synchronous write error means no admission.
      stdin.write(`${JSON.stringify(command)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  // ── Bridge event handling ──────────────────────────────────────────────────

  private handleLine(state: DeepseekHarnessSessionState, line: string): void {
    const event = parseDshBridgeEvent(line);
    if (!event) {
      // Anything non-protocol on stdout means a harness row is printing where it
      // should not; keep it for diagnosis rather than silently dropping it.
      if (line.trim()) logger.debug({ provider: this.id, line: line.slice(0, 500) }, 'dsh non-protocol stdout');
      return;
    }
    this.dispatch(state, event);
  }

  private dispatch(state: DeepseekHarnessSessionState, event: DshBridgeEvent): void {
    const sessionId = state.routeId;
    switch (event.type) {
      case DSH_BRIDGE_EVENT.READY: {
        state.harnessSessionId = event.sessionId;
        if (event.provider) state.provider = event.provider;
        // The harness reports what it actually runs. Record it, but never let
        // it overwrite `requestedModel` — that is IM.codes' pin, re-applied on
        // every spawn through DSH_BRIDGE_MODEL_ENV.
        if (event.model) state.model = event.model;
        // A fresh agent means the harness lost the old conversation, so the
        // folded session context has to be re-sent on the next turn.
        if (!event.resumed) state.sessionSystemTextInjected = undefined;
        // `model` is the SessionInfoUpdate field session-manager reads for
        // activeModel/modelDisplay; there is no `agentId` on that contract.
        this.emitSessionInfo(sessionId, {
          resumeId: event.sessionId,
          ...(event.model ? { model: event.model } : {}),
        });
        state.resolveReady?.();
        state.resolveReady = null;
        state.rejectReady = null;
        return;
      }
      case DSH_BRIDGE_EVENT.DELTA: {
        state.currentText += event.text;
        const messageId = state.currentMessageId ?? `${state.routeId}:${randomUUID()}`;
        state.currentMessageId = messageId;
        for (const cb of this.deltaCallbacks) {
          cb(sessionId, {
            messageId,
            type: 'text',
            delta: state.currentText,
            role: 'assistant',
          });
        }
        return;
      }
      case DSH_BRIDGE_EVENT.REASONING:
        this.emitStatus(sessionId, state, { status: 'thinking', label: 'Thinking...' });
        return;
      case DSH_BRIDGE_EVENT.MESSAGE:
        // Committed messages are authoritative (a retried request can replay
        // deltas that never joined the conversation) but a tool-using turn
        // commits one per model step, so they must ACCUMULATE — keeping only
        // the last would delete everything said before the first tool call.
        state.committedSegments.push(event.text);
        return;
      case DSH_BRIDGE_EVENT.TOOL: {
        const name = event.name || state.toolNames.get(event.id) || 'tool';
        if (event.name) state.toolNames.set(event.id, event.name);
        for (const cb of this.toolCallCallbacks) {
          cb(sessionId, {
            id: event.id,
            name,
            status: event.status,
            ...(event.input !== undefined ? { input: event.input } : {}),
            ...(event.output !== undefined ? { output: event.output } : {}),
          });
        }
        return;
      }
      case DSH_BRIDGE_EVENT.USAGE: {
        const usage = {
          ...(event.inputTokens !== undefined ? { input_tokens: event.inputTokens } : {}),
          ...(event.outputTokens !== undefined ? { output_tokens: event.outputTokens } : {}),
          ...(event.cacheReadTokens !== undefined ? { cache_read_input_tokens: event.cacheReadTokens } : {}),
          ...(event.cacheWriteTokens !== undefined ? { cache_creation_input_tokens: event.cacheWriteTokens } : {}),
          ...(event.contextWindow !== undefined ? { model_context_window: event.contextWindow } : {}),
        };
        const model = event.model ?? state.model;
        if (event.model && event.model !== state.model) {
          state.model = event.model;
          this.emitSessionInfo(sessionId, { model: event.model });
        }
        state.lastUsage = usage;
        state.lastUsageModel = model;
        for (const cb of this.usageCallbacks) {
          cb(sessionId, {
            usage,
            ...(model ? { model } : {}),
            ...(state.currentMessageId ? { messageId: state.currentMessageId } : {}),
            ...(event.finalized ? { finalized: true } : {}),
          });
        }
        return;
      }
      case DSH_BRIDGE_EVENT.MODEL_SELECTED:
        if (event.provider) state.provider = event.provider;
        if (event.model && event.model !== state.model) {
          state.model = event.model;
          this.emitSessionInfo(sessionId, { model: event.model });
        }
        return;
      case DSH_BRIDGE_EVENT.COMPACTING:
        state.compacting = event.active;
        if (event.active) {
          this.emitStatus(sessionId, state, { status: 'compacting', label: 'Compacting conversation...' });
        } else if (event.committed) {
          this.refreshSessionSystemText(sessionId);
          this.emitStatus(sessionId, state, { status: null, label: null, compactionOutcome: 'committed' });
        } else {
          this.emitStatus(sessionId, state, { status: null, label: null, compactionOutcome: 'failed' });
        }
        return;
      case DSH_BRIDGE_EVENT.COMPACT_RESULT: {
        if (!state.manualCompacting) return;
        if (state.child) this.stopConfirmations.complete(state.child);
        state.turnActive = false;
        state.compacting = false;
        state.manualCompacting = false;
        this.clearStatus(sessionId, state);
        if (event.ok) {
          this.refreshSessionSystemText(sessionId);
          const completion: AgentMessage = {
            id: `${state.routeId}:context-compaction:${Date.now()}`,
            sessionId,
            kind: 'system',
            role: 'system',
            content: 'DeepSeek Harness context compacted.',
            timestamp: Date.now(),
            status: 'complete',
            metadata: {
              provider: this.id,
              event: DSH_SESSION_EVENT.COMPACTION_END,
              [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact',
              ...(state.harnessSessionId ? { resumeId: state.harnessSessionId } : {}),
              ...(event.shadowedCount !== undefined ? { shadowedCount: event.shadowedCount } : {}),
              ...(event.shadowedTokenCount !== undefined ? { shadowedTokenCount: event.shadowedTokenCount } : {}),
            },
          };
          this.resetTurn(state);
          for (const cb of this.completeCallbacks) cb(sessionId, completion);
          return;
        }
        if (event.cancelled || state.cancelled) {
          state.cancelled = false;
          this.resetTurn(state);
          this.emitError(sessionId, {
            code: PROVIDER_ERROR_CODES.CANCELLED,
            message: 'Turn cancelled',
            recoverable: true,
          });
          return;
        }
        this.resetTurn(state);
        const message = `dsh compact failed: ${event.message || 'Unknown error'}`;
        this.emitError(sessionId, this.makeError(PROVIDER_ERROR_CODES.PROVIDER_ERROR, message, true));
        return;
      }
      case DSH_BRIDGE_EVENT.TURN_END:
        if (state.child) this.stopConfirmations.complete(state.child);
        this.finishTurn(state, event.reason, event.message, event.code);
        return;
      case DSH_BRIDGE_EVENT.ERROR: {
        const message = event.message || 'DeepSeek Harness bridge error';
        state.rejectReady?.(new Error(message));
        state.rejectReady = null;
        state.resolveReady = null;
        this.emitError(sessionId, {
          code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          message,
          recoverable: true,
        });
        return;
      }
      default:
        return;
    }
  }

  private finishTurn(
    state: DeepseekHarnessSessionState,
    reason: DshBridgeTurnReason,
    message?: string,
    code?: string,
  ): void {
    const sessionId = state.routeId;
    state.turnActive = false;
    // Every exit clears the transient status. Without this the dedupe signature
    // stays pinned to the last value, so the NEXT turn's identical status is
    // swallowed and the session shows nothing at all.
    this.clearStatus(sessionId, state);

    if (reason === DSH_BRIDGE_TURN_REASON.ERROR) {
      const errMessage = message || 'DeepSeek Harness turn failed';
      const isAuthCode = Boolean(code && /\b(?:auth|unauthorized|401)\b/i.test(code));
      const isAuthMessage = /\b(?:401\s+unauthorized|unauthorized|authentication\s+failed|invalid\s+api\s+key|not\s+authenticated|login\s+required)\b/i.test(errMessage);
      const isAuthFailure = isAuthCode || isAuthMessage;
      this.resetTurn(state);
      this.emitError(sessionId, {
        code: isAuthFailure ? PROVIDER_ERROR_CODES.AUTH_FAILED : PROVIDER_ERROR_CODES.PROVIDER_ERROR,
        message: errMessage,
        recoverable: !isAuthFailure,
        ...(code ? { details: { code } } : {}),
      });
      if (state.pendingAuthRecycle && state.child) {
        state.pendingAuthRecycle = false;
        void this.stopChild(state).catch(() => {});
      }
      return;
    }
    if (reason === DSH_BRIDGE_TURN_REASON.CANCELLED) {
      state.cancelled = false;
      this.resetTurn(state);
      this.emitError(sessionId, {
        code: PROVIDER_ERROR_CODES.CANCELLED,
        message: 'Turn cancelled',
        recoverable: true,
      });
      if (state.pendingAuthRecycle && state.child) {
        state.pendingAuthRecycle = false;
        void this.stopChild(state).catch(() => {});
      }
      return;
    }

    // A cancel that lost the race against a completing turn must NOT discard the
    // finished answer — the harness told us the turn completed, so publish it.
    state.cancelled = false;
    // The session text reached the harness only because the turn ran.
    if (state.pendingSessionSystemText) {
      state.sessionSystemTextInjected = state.pendingSessionSystemText;
    }
    const finalText = state.committedSegments.length
      ? state.committedSegments.join('')
      : state.currentText;
    const completionModel = state.lastUsageModel ?? state.model;
    const completion: AgentMessage = {
      id: state.currentMessageId ?? `${state.routeId}:${randomUUID()}`,
      sessionId,
      kind: 'text',
      role: 'assistant',
      // A tool-only turn commits no text. The completion is still emitted:
      // TransportSessionRuntime settles a dispatch ONLY from onComplete/onError,
      // so returning early here would hold the turn open until the multi-minute
      // stale-turn watchdog and queue every following message behind it.
      content: finalText,
      timestamp: Date.now(),
      status: 'complete',
      metadata: {
        ...(completionModel ? { model: completionModel } : {}),
        ...(state.lastUsage ? { usage: state.lastUsage } : {}),
      },
    };
    this.resetTurn(state);
    for (const cb of this.completeCallbacks) cb(sessionId, completion);
    if (state.pendingAuthRecycle && state.child) {
      state.pendingAuthRecycle = false;
      void this.stopChild(state).catch(() => {});
    }
  }

  /** Drop per-turn accumulators so the next turn cannot inherit them. */
  private resetTurn(state: DeepseekHarnessSessionState): void {
    state.currentText = '';
    state.committedSegments = [];
    state.currentMessageId = null;
    state.pendingSessionSystemText = undefined;
    state.lastUsageModel = undefined;
    state.compacting = false;
    state.manualCompacting = false;
  }

  private clearStatus(sessionId: string, state: DeepseekHarnessSessionState): void {
    this.emitStatus(sessionId, state, { status: null, label: null });
  }

  private failSession(state: DeepseekHarnessSessionState, message: string): void {
    state.rejectReady?.(new Error(message));
    state.rejectReady = null;
    state.resolveReady = null;
    state.turnActive = false;
    this.clearStatus(state.routeId, state);
    this.resetTurn(state);
    this.emitError(state.routeId, {
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message,
      recoverable: true,
    });
  }

  // ── Emit helpers ───────────────────────────────────────────────────────────

  private emitError(sessionId: string, error: ProviderError): void {
    for (const cb of this.errorCallbacks) cb(sessionId, error);
  }

  private emitSessionInfo(sessionId: string, info: SessionInfoUpdate): void {
    for (const cb of this.sessionInfoCallbacks) cb(sessionId, info);
  }

  private emitStatus(
    sessionId: string,
    state: DeepseekHarnessSessionState,
    status: ProviderStatusUpdate,
  ): void {
    const signature = JSON.stringify({
      status: status.status,
      label: status.label ?? null,
      compactionOutcome: status.compactionOutcome ?? null,
    });
    if (state.lastStatusSignature === signature) return;
    state.lastStatusSignature = signature;
    for (const cb of this.statusCallbacks) cb(sessionId, status);
  }

  private makeError(code: string, message: string, recoverable: boolean): ProviderError {
    return { code, message, recoverable };
  }
}
