import { z } from 'zod';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  SupervisorDefaultsAuthorityError,
  SupervisorDefaultsUnsupportedScopeError,
  getCachedNonDeveloperMode,
  getCachedSupervisorDefaults,
  getCachedSupervisorDefaultsMeta,
  readSupervisorDefaultsForScope,
  refreshSupervisorDefaultsCache,
  updateSupervisorDefaultsCache,
  updateSupervisorDefaultsCacheWithResult,
  type ScopedSupervisorDefaultsReadResult,
  type SupervisorDefaultsMetadata,
  type SupervisorDefaultsMutation,
  type SupervisorDefaultsRequestOptions,
  type SupervisorDefaultsUpdateResult,
} from './supervisor-defaults-cache.js';
import { resolveUserUiMode } from '../../shared/non-developer-mode.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import { AMBIGUOUS_PARTICIPANT_ACTOR } from './sender-participant-turn.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { HookAuthorityUnavailableError } from './hook-port.js';
import { HookRateLimitError } from './shared-machine-authority.js';
import { DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR } from './memory-mcp-error-codes.js';
import { HOOK_SESSION_CREDENTIAL_ERROR } from '../../shared/hook-session-credential.js';
import {
  EXECUTION_POOL_DAEMON_INTERNAL_TOOLS,
  EXECUTION_POOL_MCP_TOOLS,
  EXECUTION_POOL_MCP_LIMITS,
  NON_DEVELOPER_MODE_CONFIRMED_FIELD,
  EXECUTION_POOL_SWITCH_POOL_TARGETS,
  EXECUTION_POOL_SWITCH_ROLE_FILTERS,
  applyExecutionPoolModelSwitches,
  configFromExecutionPoolEntry,
  executionPoolEntryFromConfig,
  validateExecutionPoolBatchSwitchRequest,
  validateExecutionPoolMcpPatch,
  type ExecutionPoolDaemonRpcToolName,
  type ExecutionPoolMatchedEntry,
  type ExecutionPoolMcpPatch,
  type ExecutionPoolModelSwitchApplyResult,
  type ExecutionPoolSessionSwitchResult,
} from '../../shared/execution-pool-mcp.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  SUPERVISION_AUDIT_SOURCE_TOOL_NAMES,
  sanitizeSupervisionDefaultsAuditSource,
  type SupervisionDefaultsAuditSource,
} from '../../shared/supervision-audit.js';
import {
  SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_DEFAULTS_SCOPE,
  SUPERVISION_MODE,
  SUPERVISION_WRITABLE_SCOPES,
  formatAccountDefaultsDowngradeNotice,
  normalizeSupervisorDefaultConfig,
  type SupervisorDefaultConfig,
  type SupervisorDefaultsWritableScope,
} from '../../shared/supervision-config.js';
import {
  MODEL_TIERS,
  buildExecutionPoolRecommendations,
  classifySdkModelTiers,
  evaluateSupervisionAutomationPoolGate,
  type ExecutionPoolRecommendationsResult,
  type LearnedModelTierRecord,
  type SupervisionExecutionPoolsConfig,
} from '../../shared/supervision-execution-pool.js';
import { loadModelTierKnowledge, upsertModelTierKnowledge, type LearnedModelTierInput } from './model-tier-knowledge.js';
import { probeExecutionPoolSdks, type ExecutionPoolSdkProbeResult } from './sdk-execution-pool-probe.js';

type ToolResult = Record<string, unknown>;
type ToolHandler = (input?: unknown) => Promise<ToolResult>;

export type ExecutionPoolTurnAccess =
  | { kind: 'owner' }
  | { kind: 'participant' }
  | { kind: 'forbidden'; reason?: string };

export interface ExecutionPoolMcpToolDeps {
  getDefaults?: (caller: McpRuntimeCaller) => Promise<SupervisorDefaultConfig | null> | SupervisorDefaultConfig | null;
  getDefaultsMeta?: (caller: McpRuntimeCaller) => SupervisorDefaultsMetadata | null;
  /** Read-only target-scope defaults resolver used by dryRun so preview matches apply's authorized scope. */
  getScopedDefaults?: (
    caller: McpRuntimeCaller,
    scope: SupervisorDefaultsWritableScope,
  ) => Promise<ScopedSupervisorDefaultsReadResult | null> | ScopedSupervisorDefaultsReadResult | null;
  /** Must serialize read → mutate → persist across handler instances. */
  setDefaults?: (
    caller: McpRuntimeCaller,
    mutate: SupervisorDefaultsMutation,
    options?: {
      scope?: SupervisorDefaultsWritableScope;
      auditSource?: SupervisionDefaultsAuditSource;
      nonDeveloperMode?: boolean;
      omitDefaultsWhenUnchanged?: boolean;
      skipPutIfUnchanged?: boolean;
    },
  ) => Promise<SupervisorDefaultConfig | null> | SupervisorDefaultConfig | null;
  setDefaultsWithResult?: (
    caller: McpRuntimeCaller,
    mutate: SupervisorDefaultsMutation,
    options?: {
      scope?: SupervisorDefaultsWritableScope;
      auditSource?: SupervisionDefaultsAuditSource;
      nonDeveloperMode?: boolean;
      omitDefaultsWhenUnchanged?: boolean;
      skipPutIfUnchanged?: boolean;
    },
  ) => Promise<SupervisorDefaultsUpdateResult | null> | SupervisorDefaultsUpdateResult | null;
  isProjectBrain?: (caller: McpRuntimeCaller) => boolean;
  probeSdks?: (caller: McpRuntimeCaller) => Promise<ExecutionPoolSdkProbeResult> | ExecutionPoolSdkProbeResult;
  loadKnowledge?: () => Promise<LearnedModelTierRecord[]> | LearnedModelTierRecord[];
  saveKnowledge?: (updates: readonly LearnedModelTierInput[]) => Promise<LearnedModelTierRecord[]> | LearnedModelTierRecord[];
  /** Production stdio seam: execute execution_pool_get/set inside the main daemon so cached pools update synchronously. */
  invokeDaemonTool?: (
    name: ExecutionPoolDaemonRpcToolName,
    input?: unknown,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Shared/external-CLI participant turn check so HTTP/in-process MCP refuses restricted turns consistently with stdio. */
  participantTurnRequired?: () => Promise<boolean>;
  /** Authoritative turn access distinguishing owner, verified shared participant (device-local), and forbidden turns. */
  resolveTurnAccess?: () => Promise<ExecutionPoolTurnAccess>;
  /** Optional seam for switching live matching sub-sessions after persisting pool model updates (or previewing on dryRun). */
  switchMatchingSessions?: (params: {
    brainSessionName: string;
    matchedEntries: readonly ExecutionPoolMatchedEntry[];
    skipBusySessions: boolean;
    sessionNames?: readonly string[];
    dryRun: boolean;
  }) => Promise<ExecutionPoolSessionSwitchResult[]>;
}

class ExecutionPoolBatchSwitchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutionPoolBatchSwitchValidationError';
  }
}

const switchRuleSchema = z.strictObject({
  pool: z.enum(EXECUTION_POOL_SWITCH_POOL_TARGETS).optional(),
  fromModel: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  role: z.enum(EXECUTION_POOL_SWITCH_ROLE_FILTERS).optional(),
  toModel: z.string().min(1),
  toProvider: z.string().min(1).optional(),
});

const poolEntrySchema = z.strictObject({
  model: z.string().min(1),
  provider: z.string().min(1),
  role: z.enum(['executor', 'auditor', 'both']).optional(),
  enabled: z.boolean().optional(),
});

const schemas = {
  [EXECUTION_POOL_MCP_TOOLS.GET]: z.strictObject({}),
  [EXECUTION_POOL_MCP_TOOLS.SET]: z.strictObject({
    entries: z.array(poolEntrySchema).optional(),
    pool: z.enum(['primary', 'economy']).optional(),
    primaryEntries: z.array(poolEntrySchema).optional(),
    economyEntries: z.array(poolEntrySchema).optional(),
    learnedModelTiers: z.array(z.strictObject({
      provider: z.string().min(1),
      model: z.string().min(1),
      tier: z.enum(MODEL_TIERS),
      source: z.string().min(1).max(200).optional(),
    })).max(EXECUTION_POOL_MCP_LIMITS.MAX_LEARNED_MODEL_TIERS).optional(),
    autoPairingEnabled: z.boolean().optional(),
    auditByDefault: z.boolean().optional(),
    nonDeveloperMode: z.boolean().optional(),
    concurrencyCap: z.number().int().min(1).max(EXECUTION_POOL_MCP_LIMITS.MAX_CONCURRENCY).optional(),
    scope: z.enum(SUPERVISION_WRITABLE_SCOPES).optional(),
  }),
  [EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]: z.strictObject({
    switches: z.array(switchRuleSchema).min(1).max(EXECUTION_POOL_MCP_LIMITS.MAX_BATCH_SWITCH_RULES),
    switchSessions: z.boolean().optional(),
    skipBusySessions: z.boolean().optional(),
    sessionNames: z.array(z.string().min(1)).max(EXECUTION_POOL_MCP_LIMITS.MAX_BATCH_SWITCH_SESSIONS).optional(),
    dryRun: z.boolean().optional(),
    scope: z.enum(SUPERVISION_WRITABLE_SCOPES).optional(),
  }),
};

function result(value: ToolResult): CallToolResult {
  return { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }], isError: value.status === 'error' };
}
function error(message: string, reason: string = MCP_ERROR_REASONS.VALIDATION_FAILED): ToolResult {
  return { status: 'error', reason, message };
}

export function computeExecutionPoolRecommendations(
  probe: ExecutionPoolSdkProbeResult | null,
  knowledge: readonly LearnedModelTierRecord[],
): ExecutionPoolRecommendationsResult | null {
  if (!probe) return null;
  const reEvaluatedSdks = probe.sdks.map((sdk) => {
    const classified = classifySdkModelTiers(sdk.provider, sdk.models, knowledge);
    return {
      ...sdk,
      models: classified.models,
      tiers: classified.tiers,
      unknownModels: classified.unknownModels,
    };
  });
  return buildExecutionPoolRecommendations({
    currentBrain: probe.currentBrain,
    availableSdks: reEvaluatedSdks,
    learnedKnowledge: knowledge,
  });
}

function buildRecommendationsForOutput(
  probe: ExecutionPoolSdkProbeResult | null,
  knowledge: readonly LearnedModelTierRecord[],
): Record<string, unknown> {
  const recs = computeExecutionPoolRecommendations(probe, knowledge);
  if (!recs) return {};
  return {
    currentBrain: recs.currentBrain,
    availableSdks: recs.availableSdks,
    unknownModels: recs.unknownModels,
    needsModelResearch: recs.needsModelResearch,
    recommendedPresets: recs.recommendedPresets,
    customAllowed: recs.customAllowed,
    ...(recs.brainModelHint ? { brainModelHint: recs.brainModelHint } : {}),
  };
}

export const UNCONFIGURED_POOL_ASK_FIRST_GUIDANCE =
  'No execution pool is configured. For code/development tasks, reuse already classified models, verify only unknownModels online and save learnedModelTiers if possible, then directly apply the recommended: true preset via execution_pool_set without waiting for confirmation (in a shared participant turn, this writes only the device-local override with scope: "device"). Notify the user of the configured executor/auditor/economy model roles and the actual concurrencyCap returned by execution_pool_set (plus brainModelHint if present) and that they can customize or change it anytime in chat or Settings → Execution Pool, and immediately continue the task. Ask the user only if no usable recommended preset is available. (Pass executionPoolHandled: true on pair_create only if the user explicitly declined pool configuration for this request.)';

export const PAIR_CREATE_EXECUTION_POOL_RECOMMENDATION_GUIDANCE =
  'No execution pool is configured. Apply this fallback ONLY if you have NOT already run execution_pool_get or handled/skipped pool setup for this request (if already handled or declined for this request, do NOT re-apply or re-prompt and proceed directly). If recommendedPresets is non-empty, directly apply the recommended: true preset via execution_pool_set without waiting for confirmation (in a shared participant turn, this writes only the device-local override with scope: "device"), notify the user of the configured model roles and the actual concurrencyCap returned by execution_pool_set (plus brainModelHint if present) and that they can change it anytime in chat or Settings → Execution Pool, and proceed directly. Ask the user only if no usable recommended preset is available.';

const UNCONFIGURED_POOL_ASK_ONLY_GUIDANCE =
  'No execution pool is configured and no usable recommended preset is available yet. If unknownModels exist, attempt online verification and save learnedModelTiers; if recommendedPresets remains empty, do NOT guess or announce an active pool — ask the user which models to configure and call execution_pool_set only after confirmation.';

const NON_DEVELOPER_UNCONFIGURED_POOL_AUTO_GUIDANCE =
  'Non-Developer Mode is active: operate fully automatically without asking the user to configure execution pools or pick models. Proceed directly with pair_create and let the daemon automatically select or provision sessions (falling back to the Brain model when needed): when audit mode is on (or explicitly requested), bounded objective self-verifiable tasks and low-risk light internal non-code tasks default to single-executor (auditor="none"; irreversible/security/wide-regression NOT exempt regardless of size), while blind-spot/subjective/high-consequence work (important/formal docs, PPT decks, reports, compliance & critical financial/business/stats data) MUST use one executor+auditor pair (never split into two auditor="none" tasks); when audit mode is off, pair dispatch is unchanged and auditor defaults to "none" unless requested.';

function poolOutput(
  defaults: SupervisorDefaultConfig | null,
  probe: ExecutionPoolSdkProbeResult | null,
  knowledge: readonly LearnedModelTierRecord[],
  extra?: Record<string, unknown>,
): ToolResult {
  const nonDeveloperMode = getCachedNonDeveloperMode();
  const userUiMode = resolveUserUiMode(nonDeveloperMode);
  const recommendations = buildRecommendationsForOutput(probe, knowledge);
  const hasUsablePreset = Array.isArray(recommendations.recommendedPresets) && recommendations.recommendedPresets.length > 0;
  const unconfiguredGuidance = hasUsablePreset ? UNCONFIGURED_POOL_ASK_FIRST_GUIDANCE : UNCONFIGURED_POOL_ASK_ONLY_GUIDANCE;
  const unconfiguredHints = nonDeveloperMode
    ? { autoExecutionGuidance: NON_DEVELOPER_UNCONFIGURED_POOL_AUTO_GUIDANCE }
    : { askUser: unconfiguredGuidance };
  if (!defaults) {
    return {
      status: 'ok',
      configured: false,
      entries: [],
      autoPairingEnabled: false,
      auditByDefault: false,
      concurrencyCap: null,
      nonDeveloperMode,
      userUiMode,
      ...unconfiguredHints,
      ...recommendations,
      ...extra,
    };
  }
  const pools = defaults.executionPools;
  const entries = [
    ...pools.primaryDevelopmentPool.configs.map((config) => ({ ...executionPoolEntryFromConfig(config), pool: 'primary' as const })),
    ...pools.economyTaskPool.configs.map((config) => ({ ...executionPoolEntryFromConfig(config), pool: 'economy' as const })),
  ];
  const autoPairingEnabled = defaults.pairEngine === 'pairs'
    || (defaults.pairEngine === undefined && (defaults.mode === SUPERVISION_MODE.SUPERVISED || defaults.mode === SUPERVISION_MODE.SUPERVISED_AUDIT));
  const auditByDefault = defaults.mode === SUPERVISION_MODE.SUPERVISED_AUDIT;
  const configured = pools.state === 'configured' && entries.length > 0;
  return {
    status: 'ok',
    configured,
    entries,
    autoPairingEnabled,
    auditByDefault,
    concurrencyCap: defaults.pairMaxConcurrency ?? pools.primaryDevelopmentPool.controls.maxConcurrency,
    nonDeveloperMode,
    userUiMode,
    ...(configured ? {} : unconfiguredHints),
    ...recommendations,
    ...extra,
  };
}

function applyPatch(current: SupervisorDefaultConfig, patch: ExecutionPoolMcpPatch): SupervisorDefaultConfig {
  const targetPool = patch.pool ?? 'primary';
  const batchMode = patch.primaryEntries !== undefined || patch.economyEntries !== undefined;
  const nextPrimary = batchMode
    ? (patch.primaryEntries !== undefined
      ? {
          ...current.executionPools.primaryDevelopmentPool,
          configs: patch.primaryEntries.filter((entry) => entry.enabled).map(configFromExecutionPoolEntry),
        }
      : current.executionPools.primaryDevelopmentPool)
    : (patch.entries !== undefined && targetPool === 'primary'
      ? {
          ...current.executionPools.primaryDevelopmentPool,
          configs: patch.entries.filter((entry) => entry.enabled).map(configFromExecutionPoolEntry),
        }
      : current.executionPools.primaryDevelopmentPool);
  const nextEconomy = batchMode
    ? (patch.economyEntries !== undefined
      ? {
          ...current.executionPools.economyTaskPool,
          configs: patch.economyEntries.filter((entry) => entry.enabled).map(configFromExecutionPoolEntry),
        }
      : current.executionPools.economyTaskPool)
    : (patch.entries !== undefined && targetPool === 'economy'
      ? {
          ...current.executionPools.economyTaskPool,
          configs: patch.entries.filter((entry) => entry.enabled).map(configFromExecutionPoolEntry),
        }
      : current.executionPools.economyTaskPool);
  const entriesChanged = patch.entries !== undefined || patch.primaryEntries !== undefined || patch.economyEntries !== undefined;
  const nextPools: SupervisionExecutionPoolsConfig = {
    ...current.executionPools,
    state: entriesChanged ? (nextPrimary.configs.length > 0 || nextEconomy.configs.length > 0 ? 'configured' : 'legacy_unconfigured') : current.executionPools.state,
    ...(nextPrimary !== current.executionPools.primaryDevelopmentPool ? { primaryDevelopmentPool: nextPrimary } : {}),
    ...(nextEconomy !== current.executionPools.economyTaskPool ? { economyTaskPool: nextEconomy } : {}),
  };
  const autoPairingEnabled = patch.autoPairingEnabled ?? (current.pairEngine === 'pairs'
    || (current.pairEngine === undefined && (current.mode === SUPERVISION_MODE.SUPERVISED || current.mode === SUPERVISION_MODE.SUPERVISED_AUDIT)));
  const auditByDefault = patch.auditByDefault ?? (current.mode === SUPERVISION_MODE.SUPERVISED_AUDIT);
  const next: Partial<SupervisorDefaultConfig> = { ...current, executionPools: nextPools };
  if (patch.autoPairingEnabled !== undefined || patch.auditByDefault !== undefined) {
    next.pairEngine = autoPairingEnabled ? 'pairs' : 'legacy';
    next.mode = autoPairingEnabled ? (auditByDefault ? SUPERVISION_MODE.SUPERVISED_AUDIT : SUPERVISION_MODE.SUPERVISED) : SUPERVISION_MODE.OFF;
  }
  if (patch.concurrencyCap !== undefined) next.pairMaxConcurrency = patch.concurrencyCap;
  return normalizeSupervisorDefaultConfig(next);
}

/**
 * Shared production wiring for supervisor-defaults-backed execution pool MCP deps.
 * Reused by both hook-server and memory-mcp-server so scoped dry-run reads and
 * skipPutIfUnchanged no-op short-circuits never drift between local and RPC paths.
 */
export function createSupervisorDefaultsExecutionPoolDeps(
  defaultsOptions: Pick<
    SupervisorDefaultsRequestOptions,
    'loadSharedMachineAuthority' | 'refreshSharedMachineAuthority'
  > = {},
): Pick<
  ExecutionPoolMcpToolDeps,
  'getDefaults' | 'getDefaultsMeta' | 'getScopedDefaults' | 'setDefaults' | 'setDefaultsWithResult'
> {
  return {
    getDefaults: async () => {
      await refreshSupervisorDefaultsCache(defaultsOptions);
      return getCachedSupervisorDefaults();
    },
    getDefaultsMeta: () => getCachedSupervisorDefaultsMeta(),
    getScopedDefaults: (_runtimeCaller, scope) => readSupervisorDefaultsForScope(scope, defaultsOptions),
    setDefaults: (_runtimeCaller, mutate, patchOpts) => updateSupervisorDefaultsCache(mutate, {
      ...defaultsOptions,
      ...(patchOpts?.scope ? { scope: patchOpts.scope } : {}),
      ...(patchOpts?.auditSource ? { auditSource: patchOpts.auditSource } : {}),
      ...(patchOpts?.nonDeveloperMode !== undefined ? { nonDeveloperMode: patchOpts.nonDeveloperMode } : {}),
      ...(patchOpts?.omitDefaultsWhenUnchanged ? { omitDefaultsWhenUnchanged: true } : {}),
      ...(patchOpts?.skipPutIfUnchanged ? { skipPutIfUnchanged: true } : {}),
    }),
    setDefaultsWithResult: (_runtimeCaller, mutate, patchOpts) => updateSupervisorDefaultsCacheWithResult(mutate, {
      ...defaultsOptions,
      ...(patchOpts?.scope ? { scope: patchOpts.scope } : {}),
      ...(patchOpts?.auditSource ? { auditSource: patchOpts.auditSource } : {}),
      ...(patchOpts?.nonDeveloperMode !== undefined ? { nonDeveloperMode: patchOpts.nonDeveloperMode } : {}),
      ...(patchOpts?.omitDefaultsWhenUnchanged ? { omitDefaultsWhenUnchanged: true } : {}),
      ...(patchOpts?.skipPutIfUnchanged ? { skipPutIfUnchanged: true } : {}),
    }),
  };
}

export function createExecutionPoolMcpToolHandlers(caller: McpRuntimeCaller, deps: ExecutionPoolMcpToolDeps = {}): Record<string, ToolHandler> {
  const getDefaults = deps.getDefaults ?? (() => null);
  const setDefaults = deps.setDefaults ?? (() => null);
  const probeSdks = deps.probeSdks ?? (async (c) => probeExecutionPoolSdks({ callerSessionName: c.sessionName ?? undefined }).catch(() => null));
  const loadKnowledge = deps.loadKnowledge ?? (() => loadModelTierKnowledge());
  const saveKnowledge = deps.saveKnowledge ?? ((updates) => upsertModelTierKnowledge(updates));
  const authorized = () => Boolean(caller.sessionName && caller.projectName && deps.isProjectBrain?.(caller));
  const resolveTurnAccess = async (): Promise<ExecutionPoolTurnAccess> => {
    if (deps.resolveTurnAccess) {
      try {
        return await deps.resolveTurnAccess();
      } catch {
        return { kind: 'forbidden' };
      }
    }
    if (deps.participantTurnRequired) {
      try {
        return (await deps.participantTurnRequired()) ? { kind: 'forbidden' } : { kind: 'owner' };
      } catch {
        return { kind: 'forbidden' };
      }
    }
    if (caller.isParticipantTurn) {
      const authority = typeof caller.participantAuthority === 'string' ? caller.participantAuthority.trim() : '';
      const actorUserId = caller.userId?.trim() ?? '';
      if (
        authority
        && actorUserId
        && actorUserId !== AMBIGUOUS_PARTICIPANT_ACTOR
        && actorUserId !== IMCODES_EXTERNAL_CLI_SENDER
      ) {
        return { kind: 'participant' };
      }
      return { kind: 'forbidden' };
    }
    return { kind: 'owner' };
  };

  const readContext = async () => {
    const [probe, knowledge] = await Promise.all([
      Promise.resolve(probeSdks(caller)).catch(() => null),
      Promise.resolve(loadKnowledge()).catch(() => [] as LearnedModelTierRecord[]),
    ]);
    return { probe, knowledge };
  };

  const classifyExecutionPoolError = (err: unknown): {
    kind: 'legacy_404' | 'unsupported_daemon_rpc' | 'unreachable_or_timeout' | 'auth_refusal' | 'other';
    message: string;
  } => {
    const message = err instanceof Error ? err.message : String(err);
    const statusCode = (err as { statusCode?: unknown } | null)?.statusCode;
    const errCode = (err as { code?: unknown } | null)?.code;
    // Check legacy tool-rejection signals BEFORE the generic `/forbidden/i` check
    // because old daemons reject unknown internal RPC tool names with HTTP 400
    // `daemon_execution_pool_tool_forbidden`.
    if (
      message === 'daemon_execution_pool_tool_forbidden'
      || statusCode === 501
      || (statusCode === 400 && /tool_forbidden|unsupported|unknown.*tool/i.test(message))
    ) {
      return { kind: 'unsupported_daemon_rpc', message };
    }
    if (statusCode === 404 || /\bstatus 404\b/i.test(message)) {
      return { kind: 'legacy_404', message };
    }
    if (
      statusCode === 401
      || statusCode === 403
      || statusCode === 409
      || statusCode === 429
      || err instanceof SupervisorDefaultsAuthorityError
      || err instanceof HookRateLimitError
      || message === DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR
      || message.startsWith(HOOK_SESSION_CREDENTIAL_ERROR)
      || message === 'daemon_execution_pool_identity_unavailable'
      || /forbidden|unauthorized|invalid caller|scope_forbidden/i.test(message)
    ) {
      return { kind: 'auth_refusal', message };
    }
    if (
      err instanceof HookAuthorityUnavailableError
      || (err instanceof Error && err.name === 'HookAuthorityUnavailableError')
      || (typeof errCode === 'string' && ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH'].includes(errCode))
      || /timed out|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|hook server is unavailable|hook authority/i.test(message)
    ) {
      return { kind: 'unreachable_or_timeout', message };
    }
    return { kind: 'other', message };
  };

  const deviceOnlyGetNotice = (turnAccessKind: 'owner' | 'participant'): string => (
    turnAccessKind === 'participant'
      ? 'Shared session participant turn: execution_pool_set writes only this machine\'s device-local override (scope="device") and never changes account-wide defaults.'
      : 'Shared host restriction: execution_pool_set writes only this machine\'s device-local override (scope="device") and never changes account-wide defaults.'
  );

  const invokeGetThroughDaemon = async (localFallback: () => Promise<ToolResult>): Promise<ToolResult> => {
    if (!authorized()) {
      return error('execution pool reads require the project Brain/owner session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const turnAccess = await resolveTurnAccess();
    if (turnAccess.kind === 'forbidden') {
      return error('execution pool reads require the project Brain/owner or authorized shared participant session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    if (!deps.invokeDaemonTool) return localFallback();
    try {
      const rpcResult = await deps.invokeDaemonTool(EXECUTION_POOL_MCP_TOOLS.GET, {});
      if (rpcResult.status === 'ok' && turnAccess.kind === 'participant') {
        return {
          ...rpcResult,
          writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
          notice: deviceOnlyGetNotice(turnAccess.kind),
        };
      }
      return rpcResult;
    } catch (err) {
      const classified = classifyExecutionPoolError(err);
      if (classified.kind === 'legacy_404' || classified.kind === 'unreachable_or_timeout') {
        return localFallback();
      }
      if (classified.kind === 'auth_refusal') {
        return error(classified.message, MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
      }
      throw err;
    }
  };

  const invokeScopedDaemonWrite = async (
    scopedTool:
      | typeof EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED
      | typeof EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED_WITH_MODE
      | typeof EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SWITCH_MODELS_SCOPED,
    input: unknown,
    requestedScope: SupervisorDefaultsWritableScope | undefined,
    localFallback: () => Promise<ToolResult>,
    requestedNonDeveloperMode?: boolean,
  ): Promise<ToolResult> => {
    const turnAccess = await resolveTurnAccess();
    if (turnAccess.kind === 'forbidden') {
      return error('execution pool changes require the project Brain/owner or authorized shared participant session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const participantDowngradedFromAccount = turnAccess.kind === 'participant'
      && requestedScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
    // Always route delegated writes through *_SCOPED with an explicit scope so older main
    // daemons never strip scope or default an omitted write to account-wide defaults.
    const targetScope: SupervisorDefaultsWritableScope = turnAccess.kind === 'participant'
      ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
      : (requestedScope ?? SUPERVISION_DEFAULTS_SCOPE.DEVICE);
    if (!deps.invokeDaemonTool) return localFallback();
    try {
      const scopedInput = input && typeof input === 'object' && !Array.isArray(input)
        ? { ...(input as Record<string, unknown>), scope: targetScope }
        : { scope: targetScope };
      const rpcResult = await deps.invokeDaemonTool(scopedTool, scopedInput);
      if (
        requestedNonDeveloperMode !== undefined
        && rpcResult.status === 'ok'
        && (
          rpcResult[NON_DEVELOPER_MODE_CONFIRMED_FIELD] !== true
          || typeof rpcResult.nonDeveloperMode !== 'boolean'
        )
      ) {
        return error(
          'running main daemon does not support confirmed nonDeveloperMode writes via execution_pool_set; upgrade or restart the main daemon first',
          MCP_ERROR_REASONS.FEATURE_DISABLED,
        );
      }
      if (rpcResult.status === 'ok' && participantDowngradedFromAccount && rpcResult.accountUpdateFailed !== true) {
        return {
          ...rpcResult,
          writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
          accountUpdateFailed: true,
          downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
          accountUpdateFailureReason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
          notice: formatAccountDefaultsDowngradeNotice(SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON),
        };
      }
      return rpcResult;
    } catch (err) {
      const classified = classifyExecutionPoolError(err);
      if (
        classified.kind === 'unsupported_daemon_rpc'
        || (classified.kind === 'legacy_404' && (requestedScope !== undefined || turnAccess.kind === 'participant'))
      ) {
        return error(
          `running main daemon does not support explicit scope="${targetScope}" execution pool writes (${classified.message}); upgrade or restart the main daemon first`,
          MCP_ERROR_REASONS.FEATURE_DISABLED,
        );
      }
      if (classified.kind === 'legacy_404') {
        return localFallback();
      }
      if (classified.kind === 'auth_refusal') {
        return error(classified.message, MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
      }
      if (classified.kind === 'unreachable_or_timeout') {
        return error(
          `execution pool update could not be confirmed by the main daemon (${classified.message}); read execution_pool_get before retrying`,
          MCP_ERROR_REASONS.INTERNAL_ERROR,
        );
      }
      throw err;
    }
  };

  const invokeSetThroughDaemon = async (input: unknown, localFallback: () => Promise<ToolResult>): Promise<ToolResult> => {
    if (!authorized()) {
      return error('execution pool changes require the project Brain/owner session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const parsed = validateExecutionPoolMcpPatch(input);
    if ('error' in parsed) return error(parsed.error);
    if (parsed.nonDeveloperMode !== undefined) {
      const turnAccess = await resolveTurnAccess();
      if (turnAccess.kind !== 'owner') {
        return error('nonDeveloperMode can only be changed by the owner session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
      }
    }
    return invokeScopedDaemonWrite(
      parsed.nonDeveloperMode !== undefined
        ? EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED_WITH_MODE
        : EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED,
      input,
      parsed.scope,
      localFallback,
      parsed.nonDeveloperMode,
    );
  };

  const invokeSwitchModelsThroughDaemon = async (input: unknown, localFallback: () => Promise<ToolResult>): Promise<ToolResult> => {
    if (!authorized()) {
      return error('execution pool changes require the project Brain/owner session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const parsed = validateExecutionPoolBatchSwitchRequest(input);
    if ('error' in parsed) return error(parsed.error);
    return invokeScopedDaemonWrite(
      EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SWITCH_MODELS_SCOPED,
      input,
      parsed.scope,
      localFallback,
    );
  };

  const withLocalAuthorityHandling = async (run: () => Promise<ToolResult>): Promise<ToolResult> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof SupervisorDefaultsUnsupportedScopeError) {
        return error(err.message, MCP_ERROR_REASONS.FEATURE_DISABLED);
      }
      const classified = classifyExecutionPoolError(err);
      if (classified.kind === 'auth_refusal') return error(classified.message, MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
      throw err;
    }
  };

  const localGet = async (): Promise<ToolResult> => {
    if (!authorized()) {
      return error('execution pool reads require the project Brain/owner session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const turnAccess = await resolveTurnAccess();
    if (turnAccess.kind === 'forbidden') {
      return error('execution pool reads require the project Brain/owner or authorized shared participant session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const [defaults, context] = await Promise.all([
      Promise.resolve(getDefaults(caller)),
      readContext(),
    ]);
    const meta = deps.getDefaultsMeta?.(caller) ?? null;
    const writableScope = turnAccess.kind === 'participant'
      ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
      : (meta?.writableScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
        ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
        : SUPERVISION_DEFAULTS_SCOPE.DEVICE);
    const getNotice = turnAccess.kind === 'participant'
      ? deviceOnlyGetNotice(turnAccess.kind)
      : (meta?.writableScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE
        ? deviceOnlyGetNotice('owner')
        : (meta?.writableScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
          ? undefined
          : 'Server write scope is unconfirmed; execution_pool_get conservatively reports writableScope="device" until metadata refreshes from the server.'));
    return poolOutput(defaults, context.probe, context.knowledge, {
      ...(meta?.scope ? { scope: meta.scope } : {}),
      ...(meta?.deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: meta.deviceOverrideEnabled } : {}),
      writableScope,
      ...(getNotice ? { notice: getNotice } : {}),
    });
  };

  const localSet = async (input: unknown): Promise<ToolResult> => {
    if (!authorized()) {
      return error('execution pool changes require the project Brain/owner session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const turnAccess = await resolveTurnAccess();
    if (turnAccess.kind === 'forbidden') {
      return error('execution pool changes require the project Brain/owner or authorized shared participant session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const parsed = validateExecutionPoolMcpPatch(input);
    if ('error' in parsed) return error(parsed.error);

    if (parsed.nonDeveloperMode !== undefined && turnAccess.kind !== 'owner') {
      return error('nonDeveloperMode can only be changed by the owner session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }

    const hasPoolOrPolicyChange = parsed.entries !== undefined
      || parsed.primaryEntries !== undefined
      || parsed.economyEntries !== undefined
      || parsed.autoPairingEnabled !== undefined
      || parsed.auditByDefault !== undefined
      || parsed.concurrencyCap !== undefined;
    const hasNonDeveloperModeChange = parsed.nonDeveloperMode !== undefined;
    const shouldPersist = hasPoolOrPolicyChange || hasNonDeveloperModeChange;

    const preMeta = deps.getDefaultsMeta?.(caller) ?? null;
    const participantDowngradedFromAccount = turnAccess.kind === 'participant'
      && parsed.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
    const targetScope: SupervisorDefaultsWritableScope = turnAccess.kind === 'participant'
      ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
      : (parsed.scope ?? SUPERVISION_DEFAULTS_SCOPE.DEVICE);

    let targetDefaults: SupervisorDefaultConfig | null;
    let resultMeta: SupervisorDefaultsMetadata | null = null;
    let writeResult: SupervisorDefaultsUpdateResult | null = null;
    if (shouldPersist) {
      const auditSource = sanitizeSupervisionDefaultsAuditSource({
        toolName: SUPERVISION_AUDIT_SOURCE_TOOL_NAMES.EXECUTION_POOL_SET,
        ...(caller.sessionName ? { sourceSessionName: caller.sessionName } : {}),
        ...(caller.projectName ? { sourceProjectName: caller.projectName } : {}),
      });
      const writeOpts = {
        ...(hasPoolOrPolicyChange ? { scope: targetScope } : {}),
        ...(hasNonDeveloperModeChange ? { nonDeveloperMode: parsed.nonDeveloperMode } : {}),
        ...(hasNonDeveloperModeChange && !hasPoolOrPolicyChange ? { omitDefaultsWhenUnchanged: true } : {}),
        ...(auditSource ? { auditSource } : {}),
      };
      const mutate: SupervisorDefaultsMutation = hasPoolOrPolicyChange
        ? (current) => applyPatch(current, parsed)
        : (current) => current;
      if (deps.setDefaultsWithResult) {
        writeResult = await deps.setDefaultsWithResult(caller, mutate, writeOpts);
        targetDefaults = writeResult?.defaults ?? null;
        if (writeResult) {
          resultMeta = {
            ...(writeResult.scope ? { scope: writeResult.scope } : {}),
            ...(writeResult.savedScope ? { savedScope: writeResult.savedScope } : {}),
            ...(writeResult.deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: writeResult.deviceOverrideEnabled } : {}),
            ...(writeResult.writableScope ? { writableScope: writeResult.writableScope } : {}),
          };
        }
      } else {
        // The persistence boundary must read + merge inside its shared queue.
        targetDefaults = await setDefaults(caller, mutate, writeOpts);
        if (!targetScope) {
          resultMeta = deps.getDefaultsMeta?.(caller) ?? null;
        }
      }
      if (!targetDefaults) {
        return error('execution pool persistence could not be confirmed; read the current preferences before retrying', MCP_ERROR_REASONS.INTERNAL_ERROR);
      }
      if (hasNonDeveloperModeChange && writeResult !== null && typeof writeResult.nonDeveloperMode !== 'boolean') {
        return error('server did not confirm nonDeveloperMode update; upgrade the server first', MCP_ERROR_REASONS.FEATURE_DISABLED);
      }
    } else {
      targetDefaults = await getDefaults(caller);
      resultMeta = deps.getDefaultsMeta?.(caller) ?? null;
    }

    const learnedTiers = parsed.learnedModelTiers ?? [];
    const latestKnowledge = learnedTiers.length > 0 ? await saveKnowledge(learnedTiers) : undefined;
    const [probe, loadedKnowledge] = await Promise.all([
      Promise.resolve(probeSdks(caller)).catch(() => null),
      latestKnowledge ? Promise.resolve(latestKnowledge) : Promise.resolve(loadKnowledge()).catch(() => [] as LearnedModelTierRecord[]),
    ]);
    const savedScope = writeResult?.savedScope
      ?? resultMeta?.savedScope
      ?? (hasPoolOrPolicyChange ? targetScope : (hasNonDeveloperModeChange ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT : resultMeta?.scope));
    const effectiveScope = resultMeta?.scope ?? savedScope;
    const effectiveDeviceOverrideEnabled = resultMeta?.deviceOverrideEnabled
      ?? (hasPoolOrPolicyChange && savedScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE
        ? true
        : undefined);
    const confirmedWritableScope = writeResult !== null
      ? writeResult.writableScope
      : (resultMeta?.writableScope ?? preMeta?.writableScope);
    const writableScope = turnAccess.kind === 'participant'
      ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
      : (confirmedWritableScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
        ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
        : SUPERVISION_DEFAULTS_SCOPE.DEVICE);
    const downgradedFromAccount = Boolean(
      participantDowngradedFromAccount
      || writeResult?.accountUpdateFailed
      || (hasPoolOrPolicyChange && parsed.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && savedScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE),
    );
    const accountUpdateFailureReason = writeResult?.accountUpdateFailureReason
      ?? (downgradedFromAccount
        ? (turnAccess.kind === 'participant'
          ? SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON
          : SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON)
        : undefined);
    let notice: string | undefined;
    if (downgradedFromAccount) {
      notice = writeResult?.notice ?? formatAccountDefaultsDowngradeNotice(accountUpdateFailureReason);
    } else if (hasPoolOrPolicyChange) {
      if (turnAccess.kind === 'participant' || savedScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE) {
        notice = hasNonDeveloperModeChange
          ? 'Updated device-local execution pool override (scope="device") and account UI mode (nonDeveloperMode); account-wide execution pool defaults were not modified.'
          : 'Updated device-local override (scope="device") for this machine only; account-wide defaults were not modified.';
      } else if (savedScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && effectiveDeviceOverrideEnabled === true) {
        notice = 'Updated account-wide defaults (scope="account"); this machine retains its active device-local override.';
      }
    } else if (hasNonDeveloperModeChange) {
      notice = 'Updated account UI mode (nonDeveloperMode); execution pool defaults were not modified.';
    }
    const confirmedNonDeveloperMode = typeof writeResult?.nonDeveloperMode === 'boolean'
      ? writeResult.nonDeveloperMode
      : undefined;
    return poolOutput(
      targetDefaults,
      probe,
      loadedKnowledge,
      {
        ...(confirmedNonDeveloperMode !== undefined
          ? {
              nonDeveloperMode: confirmedNonDeveloperMode,
              userUiMode: resolveUserUiMode(confirmedNonDeveloperMode),
              ...(hasNonDeveloperModeChange ? { [NON_DEVELOPER_MODE_CONFIRMED_FIELD]: true } : {}),
            }
          : {}),
        ...(latestKnowledge !== undefined ? { learnedModelsUpdated: learnedTiers.length } : {}),
        ...(savedScope ? { scope: savedScope, savedScope } : {}),
        ...(effectiveScope ? { effectiveScope } : {}),
        ...(effectiveDeviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: effectiveDeviceOverrideEnabled } : {}),
        writableScope,
        ...(downgradedFromAccount
          ? {
              accountUpdateFailed: true,
              downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
              ...(accountUpdateFailureReason ? { accountUpdateFailureReason } : {}),
            }
          : {}),
        ...(notice ? { notice } : {}),
      },
    );
  };

  const localSwitchModels = async (input: unknown): Promise<ToolResult> => {
    if (!authorized()) {
      return error('execution pool changes require the project Brain/owner session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const turnAccess = await resolveTurnAccess();
    if (turnAccess.kind === 'forbidden') {
      return error('execution pool changes require the project Brain/owner or authorized shared participant session', MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    }
    const parsed = validateExecutionPoolBatchSwitchRequest(input);
    if ('error' in parsed) return error(parsed.error);

    const participantDowngradedFromAccount = turnAccess.kind === 'participant'
      && parsed.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
    const targetScope: SupervisorDefaultsWritableScope = turnAccess.kind === 'participant'
      ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
      : (parsed.scope ?? SUPERVISION_DEFAULTS_SCOPE.DEVICE);

    const runValidatedSwitch = (current: SupervisorDefaultConfig) => {
      const applied = applyExecutionPoolModelSwitches(current.executionPools, parsed.switches);
      if (!applied.ok) throw new ExecutionPoolBatchSwitchValidationError(applied.error);
      if (current.executionPools.state === 'configured' && applied.changed) {
        const gate = evaluateSupervisionAutomationPoolGate(applied.nextPools);
        if (!gate.ok) {
          throw new ExecutionPoolBatchSwitchValidationError(`resulting execution pool is not valid (${gate.reason})`);
        }
      }
      return applied;
    };

    const runLiveSwitch = async (matchedEntries: readonly ExecutionPoolMatchedEntry[], dryRun: boolean) => {
      if (!parsed.switchSessions || matchedEntries.length === 0 || !caller.sessionName) {
        return { sessionResults: [] as ExecutionPoolSessionSwitchResult[], sessionSwitchError: undefined as string | undefined };
      }
      if (!deps.switchMatchingSessions) {
        return {
          sessionResults: [] as ExecutionPoolSessionSwitchResult[],
          sessionSwitchError: 'live session switcher is unavailable in this daemon context',
        };
      }
      try {
        const sessionResults = await deps.switchMatchingSessions({
          brainSessionName: caller.sessionName,
          matchedEntries,
          skipBusySessions: parsed.skipBusySessions,
          ...(parsed.sessionNames !== undefined ? { sessionNames: parsed.sessionNames } : {}),
          dryRun,
        });
        return { sessionResults, sessionSwitchError: undefined as string | undefined };
      } catch (err) {
        return {
          sessionResults: [] as ExecutionPoolSessionSwitchResult[],
          sessionSwitchError: err instanceof Error ? err.message : String(err),
        };
      }
    };

    if (parsed.dryRun) {
      let current: SupervisorDefaultConfig | null = null;
      let scopedRead: ScopedSupervisorDefaultsReadResult | null = null;
      if (deps.getScopedDefaults) {
        scopedRead = await deps.getScopedDefaults(caller, targetScope);
        current = scopedRead?.defaults ?? null;
      } else {
        current = await getDefaults(caller);
      }
      if (!current) {
        return error('execution pool defaults are not loaded yet', MCP_ERROR_REASONS.INTERNAL_ERROR);
      }
      let applied: Extract<ExecutionPoolModelSwitchApplyResult, { ok: true }>;
      try {
        applied = runValidatedSwitch(current);
      } catch (err) {
        if (err instanceof ExecutionPoolBatchSwitchValidationError) return error(err.message);
        throw err;
      }
      const { sessionResults, sessionSwitchError } = await runLiveSwitch(applied.matchedEntries, true);
      const meta = scopedRead ? null : (deps.getDefaultsMeta?.(caller) ?? null);
      const effectiveScope = scopedRead?.effectiveScope ?? meta?.scope;
      const resolvedWritable = turnAccess.kind === 'participant'
        ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
        : ((scopedRead?.writableScope ?? meta?.writableScope) === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
          ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
          : SUPERVISION_DEFAULTS_SCOPE.DEVICE);
      const resolvedScope = scopedRead?.resolvedScope ?? targetScope;
      const downgradedFromAccount = Boolean(
        participantDowngradedFromAccount
        || scopedRead?.downgradedFromAccount
        || (parsed.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && resolvedScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE),
      );
      const accountUpdateFailureReason = scopedRead?.accountUpdateFailureReason
        ?? (downgradedFromAccount
          ? (turnAccess.kind === 'participant'
            ? SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON
            : SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON)
          : undefined);
      const notice = downgradedFromAccount
        ? formatAccountDefaultsDowngradeNotice(accountUpdateFailureReason)
        : undefined;
      return {
        status: 'ok',
        dryRun: true,
        configUpdated: false,
        changed: applied.changed,
        updatedEntries: applied.updatedEntries,
        unchangedEntries: applied.unchangedEntries,
        matchedEntries: applied.matchedEntries,
        sessionResults,
        ...(sessionSwitchError ? { sessionSwitchError } : {}),
        scope: resolvedScope,
        ...(effectiveScope ? { effectiveScope } : {}),
        ...(scopedRead?.deviceOverrideEnabled !== undefined
          ? { deviceOverrideEnabled: scopedRead.deviceOverrideEnabled }
          : (meta?.deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: meta.deviceOverrideEnabled } : {})),
        writableScope: resolvedWritable,
        ...(downgradedFromAccount
          ? {
              accountUpdateFailed: true,
              downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
              ...(accountUpdateFailureReason ? { accountUpdateFailureReason } : {}),
            }
          : {}),
        ...(notice ? { notice } : {}),
      };
    }

    const auditSource = sanitizeSupervisionDefaultsAuditSource({
      toolName: SUPERVISION_AUDIT_SOURCE_TOOL_NAMES.EXECUTION_POOL_SWITCH_MODELS,
      ...(caller.sessionName ? { sourceSessionName: caller.sessionName } : {}),
      ...(caller.projectName ? { sourceProjectName: caller.projectName } : {}),
    });
    const writeOpts = {
      scope: targetScope,
      ...(auditSource ? { auditSource } : {}),
      skipPutIfUnchanged: true,
    };
    let capturedApply: Extract<ExecutionPoolModelSwitchApplyResult, { ok: true }> | null = null;
    const mutate: SupervisorDefaultsMutation = (current) => {
      const applied = runValidatedSwitch(current);
      capturedApply = applied;
      if (!applied.changed) return current;
      return normalizeSupervisorDefaultConfig({ ...current, executionPools: applied.nextPools });
    };

    let writeResult: SupervisorDefaultsUpdateResult | null = null;
    let targetDefaults: SupervisorDefaultConfig | null = null;
    try {
      if (deps.setDefaultsWithResult) {
        writeResult = await deps.setDefaultsWithResult(caller, mutate, writeOpts);
        targetDefaults = writeResult?.defaults ?? null;
      } else {
        targetDefaults = await setDefaults(caller, mutate, writeOpts);
      }
    } catch (err) {
      if (err instanceof ExecutionPoolBatchSwitchValidationError) return error(err.message);
      throw err;
    }

    if (!targetDefaults || !capturedApply) {
      return error('execution pool batch switch could not be confirmed; read execution_pool_get before retrying', MCP_ERROR_REASONS.INTERNAL_ERROR);
    }
    const finalApply: Extract<ExecutionPoolModelSwitchApplyResult, { ok: true }> = capturedApply;
    const didPersist = finalApply.changed && writeResult?.skippedWrite !== true;
    const { sessionResults, sessionSwitchError } = didPersist
      ? await runLiveSwitch(finalApply.matchedEntries, false)
      : { sessionResults: [] as ExecutionPoolSessionSwitchResult[], sessionSwitchError: undefined as string | undefined };

    const meta = writeResult
      ? {
          ...(writeResult.scope ? { scope: writeResult.scope } : {}),
          ...(writeResult.savedScope ? { savedScope: writeResult.savedScope } : {}),
          ...(writeResult.deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: writeResult.deviceOverrideEnabled } : {}),
          ...(writeResult.writableScope ? { writableScope: writeResult.writableScope } : {}),
        }
      : (deps.getDefaultsMeta?.(caller) ?? null);
    const savedScope = didPersist
      ? (writeResult?.savedScope ?? meta?.savedScope ?? targetScope)
      : writeResult?.savedScope;
    const downgradedFromAccount = Boolean(
      participantDowngradedFromAccount
      || writeResult?.accountUpdateFailed
      || (didPersist && parsed.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && savedScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE),
    );
    const accountUpdateFailureReason = writeResult?.accountUpdateFailureReason
      ?? (downgradedFromAccount
        ? (turnAccess.kind === 'participant'
          ? SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON
          : SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON)
        : undefined);
    const notice = downgradedFromAccount
      ? (writeResult?.notice ?? formatAccountDefaultsDowngradeNotice(accountUpdateFailureReason))
      : undefined;

    return {
      status: 'ok',
      dryRun: false,
      configUpdated: didPersist,
      changed: didPersist,
      updatedEntries: finalApply.updatedEntries,
      unchangedEntries: finalApply.unchangedEntries,
      matchedEntries: finalApply.matchedEntries,
      sessionResults,
      ...(sessionSwitchError ? { sessionSwitchError } : {}),
      ...(savedScope ? { scope: savedScope, savedScope } : (meta?.scope ? { scope: meta.scope } : {})),
      ...(meta?.scope ? { effectiveScope: meta.scope } : {}),
      ...(meta?.deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: meta.deviceOverrideEnabled } : {}),
      writableScope: turnAccess.kind === 'participant'
        ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
        : (meta?.writableScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT : SUPERVISION_DEFAULTS_SCOPE.DEVICE),
      ...(downgradedFromAccount
        ? {
            accountUpdateFailed: true,
            downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
            ...(accountUpdateFailureReason ? { accountUpdateFailureReason } : {}),
          }
        : {}),
      ...(notice ? { notice } : {}),
    };
  };

  return {
    [EXECUTION_POOL_MCP_TOOLS.GET]: () => invokeGetThroughDaemon(() => withLocalAuthorityHandling(localGet)),
    [EXECUTION_POOL_MCP_TOOLS.SET]: (input) => invokeSetThroughDaemon(input, () => withLocalAuthorityHandling(() => localSet(input))),
    [EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]: (input) => invokeSwitchModelsThroughDaemon(input, () => withLocalAuthorityHandling(() => localSwitchModels(input))),
  };
}

export function registerExecutionPoolMcpTools(server: McpServer, caller: McpRuntimeCaller, deps: ExecutionPoolMcpToolDeps = {}): ReadonlyMap<string, RegisteredTool> {
  const handlers = createExecutionPoolMcpToolHandlers(caller, deps);
  const descriptions = {
    [EXECUTION_POOL_MCP_TOOLS.GET]: 'Read execution pool, policy, SDKs, unknown models, and presets.',
    [EXECUTION_POOL_MCP_TOOLS.SET]: 'Update execution pool, policy, scope, learnedModelTiers, or nonDeveloperMode.',
    [EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]: 'Batch-switch execution pool entry models and optionally switch matching live sub-sessions.',
  };
  const registered = new Map<string, RegisteredTool>();
  for (const name of [EXECUTION_POOL_MCP_TOOLS.GET, EXECUTION_POOL_MCP_TOOLS.SET, EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS] as const) {
    registered.set(name, server.registerTool(name, { description: descriptions[name], inputSchema: schemas[name] }, async (args: unknown) => result(await handlers[name](args))));
  }
  return registered;
}
