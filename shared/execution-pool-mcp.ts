import {
  SUPERVISION_DEFAULTS_SCOPE,
  type SupervisorDefaultsWritableScope,
} from './supervision-config.js';
import {
  MODEL_TIERS,
  buildSupervisionExecutionCapabilityId,
  isExcludedDevelopmentModel,
  normalizeSupervisionExecutionModel,
  supervisionExecutionConfigRole,
  supervisionExecutionModelMatches,
  SUPERVISION_EXECUTION_POOL_ROLES,
  type ModelTier,
  type SupervisionExecutionConfig,
  type SupervisionExecutionPoolDefinition,
  type SupervisionExecutionPoolKind,
  type SupervisionExecutionPoolRole,
  type SupervisionExecutionPoolsConfig,
} from './supervision-execution-pool.js';
import {
  getSessionRuntimeType,
  isSessionAgentType,
  CLAUDE_CODE_CLI_SDK_AGENT_TYPE,
} from './agent-types.js';
import { resolvePeerAuditProviderFamily } from './peer-audit.js';
import {
  doesSharedContextBackendSupportPresets,
  inferSharedContextRuntimeBackend,
  normalizeSharedContextRuntimeBackend,
} from './shared-context-runtime-config.js';
import { AGY_SDK_PROVIDER_ID } from './agy-agent.js';

export const EXECUTION_POOL_MCP_TOOLS = {
  GET: 'execution_pool_get',
  SET: 'execution_pool_set',
  SWITCH_MODELS: 'execution_pool_switch_models',
} as const;
export const EXECUTION_POOL_DAEMON_INTERNAL_TOOLS = {
  SET_SCOPED: 'execution_pool_set_scoped',
  SET_SCOPED_WITH_MODE: 'execution_pool_set_scoped_with_mode',
  SWITCH_MODELS_SCOPED: 'execution_pool_switch_models_scoped',
} as const;
export const EXECUTION_POOL_SWITCH_MODELS_MSG = {
  REQUEST: 'supervision.execution_pool_switch_models_request',
  RESPONSE: 'supervision.execution_pool_switch_models_response',
} as const;
export const EXECUTION_POOL_SDKS_HOOK_PATH = '/execution-pool-sdks' as const;
export const EXECUTION_POOL_DAEMON_RPC_PATH = '/execution-pool/tool' as const;
export const EXECUTION_POOL_DAEMON_TOOL_NAMES = [
  EXECUTION_POOL_MCP_TOOLS.GET,
  EXECUTION_POOL_MCP_TOOLS.SET,
  EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS,
] as const satisfies readonly ExecutionPoolMcpToolName[];
export type ExecutionPoolMcpToolName = typeof EXECUTION_POOL_MCP_TOOLS[keyof typeof EXECUTION_POOL_MCP_TOOLS];
const EXECUTION_POOL_DAEMON_TOOL_NAME_SET: ReadonlySet<string> = new Set(EXECUTION_POOL_DAEMON_TOOL_NAMES);
export function isExecutionPoolDaemonToolName(value: unknown): value is ExecutionPoolMcpToolName {
  return typeof value === 'string' && EXECUTION_POOL_DAEMON_TOOL_NAME_SET.has(value);
}
export const EXECUTION_POOL_DAEMON_RPC_TOOL_NAMES = [
  EXECUTION_POOL_MCP_TOOLS.GET,
  EXECUTION_POOL_MCP_TOOLS.SET,
  EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS,
  EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED,
  EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED_WITH_MODE,
  EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SWITCH_MODELS_SCOPED,
] as const;
export type ExecutionPoolDaemonRpcToolName = typeof EXECUTION_POOL_DAEMON_RPC_TOOL_NAMES[number];
const EXECUTION_POOL_DAEMON_RPC_TOOL_NAME_SET: ReadonlySet<string> = new Set(EXECUTION_POOL_DAEMON_RPC_TOOL_NAMES);
export function isExecutionPoolDaemonRpcToolName(value: unknown): value is ExecutionPoolDaemonRpcToolName {
  return typeof value === 'string' && EXECUTION_POOL_DAEMON_RPC_TOOL_NAME_SET.has(value);
}
export const EXECUTION_POOL_MCP_ROLES = SUPERVISION_EXECUTION_POOL_ROLES;
export type ExecutionPoolMcpRole = SupervisionExecutionPoolRole;
export const EXECUTION_POOL_MCP_LIMITS = Object.freeze({
  MAX_CONCURRENCY: 100,
  MAX_LEARNED_MODEL_TIERS: 100,
  MAX_BATCH_SWITCH_RULES: 50,
  MAX_BATCH_SWITCH_SESSIONS: 100,
});
export const NON_DEVELOPER_MODE_CONFIRMED_FIELD = 'nonDeveloperModeConfirmed' as const;
export const EXECUTION_POOL_SWITCH_POOL_TARGETS = ['primary', 'economy', 'all'] as const;
export type ExecutionPoolSwitchPoolTarget = typeof EXECUTION_POOL_SWITCH_POOL_TARGETS[number];
export const EXECUTION_POOL_SWITCH_ROLE_FILTERS = ['executor', 'auditor', 'both', 'any'] as const;
export type ExecutionPoolSwitchRoleFilter = typeof EXECUTION_POOL_SWITCH_ROLE_FILTERS[number];
export const EXECUTION_POOL_SESSION_SWITCH_STATUSES = [
  'switched',
  'pending',
  'skipped',
  'failed',
  'would_switch',
] as const;
export type ExecutionPoolSessionSwitchStatus = typeof EXECUTION_POOL_SESSION_SWITCH_STATUSES[number];
export const EXECUTION_POOL_SESSION_SWITCH_SKIP_REASONS = [
  'provider_changed_requires_recreate',
  'already_on_target_model',
  'session_busy',
  'session_not_found',
  'session_pinned',
  'session_instance_changed',
] as const;
export type ExecutionPoolSessionSwitchSkipReason = typeof EXECUTION_POOL_SESSION_SWITCH_SKIP_REASONS[number];

export interface ExecutionPoolMcpEntry {
  model: string;
  provider: string;
  role: ExecutionPoolMcpRole;
  enabled: boolean;
}

export interface ExecutionPoolMcpLearnedModelTier {
  provider: string;
  model: string;
  tier: ModelTier;
  source?: string;
}

export interface ExecutionPoolMcpPatch {
  entries?: ExecutionPoolMcpEntry[];
  pool?: 'primary' | 'economy';
  primaryEntries?: ExecutionPoolMcpEntry[];
  economyEntries?: ExecutionPoolMcpEntry[];
  learnedModelTiers?: ExecutionPoolMcpLearnedModelTier[];
  autoPairingEnabled?: boolean;
  auditByDefault?: boolean;
  nonDeveloperMode?: boolean;
  concurrencyCap?: number;
  scope?: SupervisorDefaultsWritableScope;
}

export function executionPoolEntryFromConfig(config: SupervisionExecutionConfig): ExecutionPoolMcpEntry {
  return {
    model: config.model,
    provider: config.agentType,
    role: config.role === 'executor' || config.role === 'auditor' ? config.role : 'both',
    enabled: true,
  };
}

export function configFromExecutionPoolEntry(entry: ExecutionPoolMcpEntry): SupervisionExecutionConfig {
  const rawProvider = entry.provider.trim();
  const rawModel = entry.model.trim();
  const lowerProvider = rawProvider.toLowerCase();
  let agentType: string;

  // 1. Explicit agent types / backends:
  // When entry.provider explicitly specifies an agentType/backend, preserve that choice.
  if (lowerProvider === 'agy' || lowerProvider === AGY_SDK_PROVIDER_ID) {
    agentType = AGY_SDK_PROVIDER_ID;
  } else if (lowerProvider === 'codex') {
    agentType = 'codex';
  } else if (lowerProvider === 'codex-sdk') {
    agentType = 'codex-sdk';
  } else if (lowerProvider === 'claude-code') {
    agentType = 'claude-code';
  } else if (lowerProvider === 'claude-code-sdk' || lowerProvider === CLAUDE_CODE_CLI_SDK_AGENT_TYPE) {
    agentType = lowerProvider;
  } else if (normalizeSharedContextRuntimeBackend(rawProvider)) {
    agentType = normalizeSharedContextRuntimeBackend(rawProvider)!;
  } else if (isSessionAgentType(lowerProvider)) {
    agentType = lowerProvider;
  } else if (lowerProvider === 'google') {
    // Generic provider-family alias 'google' always maps to Antigravity (agy-sdk).
    agentType = AGY_SDK_PROVIDER_ID;
  } else if (lowerProvider === 'openai') {
    // Generic provider-family alias: 'openai'
    agentType = (inferSharedContextRuntimeBackend(rawModel) === 'codex-sdk' || rawModel.includes('sol') || rawModel.includes('luna'))
      ? 'codex-sdk'
      : 'codex';
  } else {
    agentType = ({ anthropic: 'claude-code-sdk', qwen: 'qwen', deepseek: 'deepseek' } as Record<string, string>)[lowerProvider]
      ?? rawProvider;
  }

  const model = normalizeSupervisionExecutionModel(agentType, rawModel);
  const providerFamily = resolvePeerAuditProviderFamily({ agentType, providerId: rawProvider });
  const runtimeType = getSessionRuntimeType(agentType);
  const base = {
    agentType,
    providerFamily,
    runtimeType,
    model,
    ...(entry.role !== 'both' ? { role: entry.role } : {}),
  };
  return { ...base, capabilityId: buildSupervisionExecutionCapabilityId(base) };
}

function parseExecutionPoolEntries(rawEntries: unknown, fieldName: string): ExecutionPoolMcpEntry[] | { error: string } {
  if (!Array.isArray(rawEntries)) return { error: `${fieldName} must be an array` };
  const entries: ExecutionPoolMcpEntry[] = [];
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: `each item in ${fieldName} must be an object` };
    const item = raw as Record<string, unknown>;
    if (typeof item.model !== 'string' || !item.model.trim() || typeof item.provider !== 'string' || !item.provider.trim()) {
      return { error: 'each entry requires model and provider' };
    }
    const lowerProvider = item.provider.trim().toLowerCase();
    if (lowerProvider === 'gemini' || lowerProvider === 'gemini-sdk') {
      return { error: `unsupported provider: ${item.provider.trim()}` };
    }
    const role = item.role === undefined ? 'both' : item.role;
    if (!EXECUTION_POOL_MCP_ROLES.includes(role as ExecutionPoolMcpRole)) return { error: `invalid role: ${String(role)}` };
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') return { error: 'enabled must be boolean' };
    entries.push({ model: item.model.trim(), provider: item.provider.trim(), role: role as ExecutionPoolMcpRole, enabled: item.enabled !== false });
  }
  return entries;
}

function parseLearnedModelTiers(rawList: unknown): ExecutionPoolMcpLearnedModelTier[] | { error: string } {
  if (!Array.isArray(rawList)) return { error: 'learnedModelTiers must be an array' };
  if (rawList.length > EXECUTION_POOL_MCP_LIMITS.MAX_LEARNED_MODEL_TIERS) {
    return { error: `learnedModelTiers supports at most ${EXECUTION_POOL_MCP_LIMITS.MAX_LEARNED_MODEL_TIERS} entries` };
  }
  const learned: ExecutionPoolMcpLearnedModelTier[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'each learnedModelTiers item must be an object' };
    const item = raw as Record<string, unknown>;
    if (typeof item.provider !== 'string' || !item.provider.trim() || typeof item.model !== 'string' || !item.model.trim()) {
      return { error: 'each learnedModelTiers item requires provider and model' };
    }
    const lowerProvider = item.provider.trim().toLowerCase();
    if (lowerProvider === 'gemini' || lowerProvider === 'gemini-sdk') {
      return { error: `unsupported provider: ${item.provider.trim()}` };
    }
    if (typeof item.tier !== 'string' || !(MODEL_TIERS as readonly string[]).includes(item.tier)) {
      return { error: `invalid tier: ${String(item.tier)}` };
    }
    if (item.source !== undefined && (typeof item.source !== 'string' || !item.source.trim() || item.source.trim().length > 200)) {
      return { error: 'source must be a non-empty string up to 200 characters' };
    }
    learned.push({
      provider: item.provider.trim(),
      model: item.model.trim(),
      tier: item.tier as ModelTier,
      ...(typeof item.source === 'string' && item.source.trim() ? { source: item.source.trim() } : {}),
    });
  }
  return learned;
}

export function validateExecutionPoolMcpPatch(input: unknown): ExecutionPoolMcpPatch | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'input must be an object' };
  const value = input as Record<string, unknown>;
  const patch: ExecutionPoolMcpPatch = {};
  if (value.entries !== undefined && (value.primaryEntries !== undefined || value.economyEntries !== undefined)) {
    return { error: 'cannot combine entries with primaryEntries or economyEntries' };
  }
  if (value.entries !== undefined) {
    const parsed = parseExecutionPoolEntries(value.entries, 'entries');
    if ('error' in parsed) return parsed;
    patch.entries = parsed;
  }
  if (value.primaryEntries !== undefined) {
    const parsed = parseExecutionPoolEntries(value.primaryEntries, 'primaryEntries');
    if ('error' in parsed) return parsed;
    patch.primaryEntries = parsed;
  }
  if (value.economyEntries !== undefined) {
    const parsed = parseExecutionPoolEntries(value.economyEntries, 'economyEntries');
    if ('error' in parsed) return parsed;
    patch.economyEntries = parsed;
  }
  if (value.learnedModelTiers !== undefined) {
    const parsed = parseLearnedModelTiers(value.learnedModelTiers);
    if ('error' in parsed) return parsed;
    patch.learnedModelTiers = parsed;
  }
  if (value.pool !== undefined) {
    if (value.pool !== 'primary' && value.pool !== 'economy') return { error: 'pool must be primary or economy' };
    patch.pool = value.pool;
  }
  for (const key of ['autoPairingEnabled', 'auditByDefault', 'nonDeveloperMode'] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'boolean') return { error: `${key} must be boolean` };
      patch[key] = value[key];
    }
  }
  if (value.concurrencyCap !== undefined) {
    if (typeof value.concurrencyCap !== 'number' || !Number.isInteger(value.concurrencyCap) || value.concurrencyCap < 1 || value.concurrencyCap > EXECUTION_POOL_MCP_LIMITS.MAX_CONCURRENCY) {
      return { error: `concurrencyCap must be an integer from 1 to ${EXECUTION_POOL_MCP_LIMITS.MAX_CONCURRENCY}` };
    }
    patch.concurrencyCap = value.concurrencyCap;
  }
  if (value.scope !== undefined) {
    if (value.scope !== SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && value.scope !== SUPERVISION_DEFAULTS_SCOPE.DEVICE) {
      return { error: `scope must be ${SUPERVISION_DEFAULTS_SCOPE.ACCOUNT} or ${SUPERVISION_DEFAULTS_SCOPE.DEVICE}` };
    }
    patch.scope = value.scope;
  }
  return patch;
}

export interface ExecutionPoolModelSwitchRule {
  pool?: ExecutionPoolSwitchPoolTarget;
  capabilityId?: string;
  fromModel?: string;
  provider?: string;
  role?: ExecutionPoolSwitchRoleFilter;
  toModel: string;
  toProvider?: string;
  ccPresetId?: string;
}

export interface ExecutionPoolBatchSwitchRequest {
  switches: ExecutionPoolModelSwitchRule[];
  switchSessions: boolean;
  skipBusySessions: boolean;
  sessionNames?: string[];
  sessionsOnly?: boolean;
  dryRun: boolean;
  scope?: SupervisorDefaultsWritableScope;
}

export interface ExecutionPoolMatchedEntry {
  pool: SupervisionExecutionPoolKind;
  before: SupervisionExecutionConfig;
  after: SupervisionExecutionConfig;
  ruleIndex: number;
}

export interface ExecutionPoolSessionSwitchResult {
  sessionName: string;
  pool: SupervisionExecutionPoolKind;
  fromProvider: string;
  toProvider: string;
  fromModel: string;
  toModel: string;
  status: ExecutionPoolSessionSwitchStatus;
  reason?: ExecutionPoolSessionSwitchSkipReason;
  error?: string;
  previousModel?: string;
  applied?: 'live' | 'next_start';
}

export type ExecutionPoolModelSwitchApplyResult =
  | {
      ok: true;
      nextPools: SupervisionExecutionPoolsConfig;
      changed: boolean;
      updatedEntries: ExecutionPoolMatchedEntry[];
      unchangedEntries: Array<{ pool: SupervisionExecutionPoolKind; entry: SupervisionExecutionConfig }>;
      matchedEntries: ExecutionPoolMatchedEntry[];
    }
  | {
      ok: false;
      error: string;
    };

function isRemovedProviderName(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return lower === 'gemini' || lower === 'gemini-sdk';
}

export function validateExecutionPoolBatchSwitchRequest(
  input: unknown,
): ExecutionPoolBatchSwitchRequest | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'input must be an object' };
  }
  const value = input as Record<string, unknown>;
  if (!Array.isArray(value.switches) || value.switches.length === 0) {
    return { error: 'switches must be a non-empty array' };
  }
  if (value.switches.length > EXECUTION_POOL_MCP_LIMITS.MAX_BATCH_SWITCH_RULES) {
    return { error: `switches supports at most ${EXECUTION_POOL_MCP_LIMITS.MAX_BATCH_SWITCH_RULES} rules` };
  }
  const switches: ExecutionPoolModelSwitchRule[] = [];
  for (let i = 0; i < value.switches.length; i += 1) {
    const raw = value.switches[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: `switches[${i}] must be an object` };
    }
    const item = raw as Record<string, unknown>;
    if (typeof item.toModel !== 'string' || !item.toModel.trim()) {
      return { error: `switches[${i}].toModel must be a non-empty string` };
    }
    const toModel = item.toModel.trim();
    if (/\s/.test(toModel)) {
      return { error: `switches[${i}].toModel must not contain whitespace` };
    }
    let pool: ExecutionPoolSwitchPoolTarget | undefined;
    if (item.pool !== undefined) {
      if (typeof item.pool !== 'string' || !(EXECUTION_POOL_SWITCH_POOL_TARGETS as readonly string[]).includes(item.pool)) {
        return { error: `switches[${i}].pool must be one of ${EXECUTION_POOL_SWITCH_POOL_TARGETS.join(', ')}` };
      }
      pool = item.pool as ExecutionPoolSwitchPoolTarget;
    }
    let role: ExecutionPoolSwitchRoleFilter | undefined;
    if (item.role !== undefined) {
      if (typeof item.role !== 'string' || !(EXECUTION_POOL_SWITCH_ROLE_FILTERS as readonly string[]).includes(item.role)) {
        return { error: `switches[${i}].role must be one of ${EXECUTION_POOL_SWITCH_ROLE_FILTERS.join(', ')}` };
      }
      role = item.role as ExecutionPoolSwitchRoleFilter;
    }
    let fromModel: string | undefined;
    if (item.fromModel !== undefined) {
      if (typeof item.fromModel !== 'string' || !item.fromModel.trim()) {
        return { error: `switches[${i}].fromModel must be a non-empty string` };
      }
      fromModel = item.fromModel.trim();
    }
    let provider: string | undefined;
    if (item.provider !== undefined) {
      if (typeof item.provider !== 'string' || !item.provider.trim()) {
        return { error: `switches[${i}].provider must be a non-empty string` };
      }
      provider = item.provider.trim();
      if (isRemovedProviderName(provider)) {
        return { error: `unsupported provider: ${provider}` };
      }
    }
    let toProvider: string | undefined;
    if (item.toProvider !== undefined) {
      if (typeof item.toProvider !== 'string' || !item.toProvider.trim()) {
        return { error: `switches[${i}].toProvider must be a non-empty string` };
      }
      toProvider = item.toProvider.trim();
      if (isRemovedProviderName(toProvider)) {
        return { error: `unsupported provider: ${toProvider}` };
      }
    }
    let capabilityId: string | undefined;
    if (item.capabilityId !== undefined) {
      if (typeof item.capabilityId !== 'string' || !item.capabilityId.trim()) {
        return { error: `switches[${i}].capabilityId must be a non-empty string` };
      }
      capabilityId = item.capabilityId.trim();
    }
    let ccPresetId: string | undefined;
    if (item.ccPresetId !== undefined) {
      if (typeof item.ccPresetId !== 'string' || !item.ccPresetId.trim()) {
        return { error: `switches[${i}].ccPresetId must be a non-empty string` };
      }
      ccPresetId = item.ccPresetId.trim();
    }
    switches.push({
      ...(pool !== undefined ? { pool } : {}),
      ...(capabilityId !== undefined ? { capabilityId } : {}),
      ...(fromModel !== undefined ? { fromModel } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(role !== undefined ? { role } : {}),
      toModel,
      ...(toProvider !== undefined ? { toProvider } : {}),
      ...(ccPresetId !== undefined ? { ccPresetId } : {}),
    });
  }

  for (const key of ['switchSessions', 'skipBusySessions', 'sessionsOnly', 'dryRun'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      return { error: `${key} must be boolean` };
    }
  }
  let sessionNames: string[] | undefined;
  if (value.sessionNames !== undefined) {
    if (!Array.isArray(value.sessionNames)) {
      return { error: 'sessionNames must be an array' };
    }
    if (value.sessionNames.length > EXECUTION_POOL_MCP_LIMITS.MAX_BATCH_SWITCH_SESSIONS) {
      return { error: `sessionNames supports at most ${EXECUTION_POOL_MCP_LIMITS.MAX_BATCH_SWITCH_SESSIONS} entries` };
    }
    const deduped = new Set<string>();
    for (let i = 0; i < value.sessionNames.length; i += 1) {
      const name = value.sessionNames[i];
      if (typeof name !== 'string' || !name.trim()) {
        return { error: `sessionNames[${i}] must be a non-empty string` };
      }
      deduped.add(name.trim());
    }
    sessionNames = [...deduped];
  }

  const sessionsOnly = value.sessionsOnly === true;
  if (sessionsOnly) {
    if (value.switchSessions !== true) {
      return { error: 'sessionsOnly requires switchSessions=true' };
    }
    if (!sessionNames || sessionNames.length === 0) {
      return { error: 'sessionsOnly requires a non-empty sessionNames array' };
    }
    for (let i = 0; i < switches.length; i += 1) {
      const rule = switches[i]!;
      if (!rule.provider || !rule.fromModel) {
        return { error: `switches[${i}] requires provider and fromModel when sessionsOnly=true` };
      }
      if (rule.toProvider !== undefined) {
        const fromCfg = configFromExecutionPoolEntry({
          provider: rule.provider,
          model: rule.fromModel,
          role: 'both',
          enabled: true,
        });
        const toCfg = configFromExecutionPoolEntry({
          provider: rule.toProvider,
          model: rule.toModel,
          role: 'both',
          enabled: true,
        });
        if (fromCfg.agentType !== toCfg.agentType) {
          return {
            error: `switches[${i}] cannot change provider when sessionsOnly=true (${fromCfg.agentType} -> ${toCfg.agentType})`,
          };
        }
      }
    }
  }

  let scope: SupervisorDefaultsWritableScope | undefined;
  if (value.scope !== undefined) {
    if (value.scope !== SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && value.scope !== SUPERVISION_DEFAULTS_SCOPE.DEVICE) {
      return { error: `scope must be ${SUPERVISION_DEFAULTS_SCOPE.ACCOUNT} or ${SUPERVISION_DEFAULTS_SCOPE.DEVICE}` };
    }
    scope = value.scope;
  }

  return {
    switches,
    switchSessions: value.switchSessions === true,
    skipBusySessions: value.skipBusySessions !== false,
    ...(sessionNames !== undefined ? { sessionNames } : {}),
    ...(sessionsOnly ? { sessionsOnly: true } : {}),
    dryRun: value.dryRun === true,
    ...(scope !== undefined ? { scope } : {}),
  };
}

/**
 * Build matched before/after execution entries for same-provider session-only
 * switches without mutating or validating against configured pool lists.
 * Preserves `ccPresetId`, recomputes `capabilityId`, skips no-ops, rejects
 * removed providers and cross-provider switches, and allows excluded dev models
 * because the pool config itself is not mutated.
 */
export function buildDirectSessionSwitchEntries(
  rules: readonly ExecutionPoolModelSwitchRule[],
): { ok: true; matchedEntries: ExecutionPoolMatchedEntry[] } | { ok: false; error: string } {
  const matchedEntries: ExecutionPoolMatchedEntry[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!;
    const rawProvider = rule.provider?.trim() ?? '';
    const rawFromModel = rule.fromModel?.trim() ?? '';
    if (!rawProvider || !rawFromModel) {
      return { ok: false, error: `switches[${i}] requires provider and fromModel for sessionsOnly switch` };
    }
    if (isRemovedProviderName(rawProvider)) {
      return { ok: false, error: `unsupported provider: ${rawProvider}` };
    }
    const rawToProvider = rule.toProvider?.trim() || rawProvider;
    if (isRemovedProviderName(rawToProvider)) {
      return { ok: false, error: `unsupported provider: ${rawToProvider}` };
    }
    const pool: SupervisionExecutionPoolKind = rule.pool === 'economy' ? 'economy' : 'primary';
    const entryRole: ExecutionPoolMcpRole = rule.role === 'executor' || rule.role === 'auditor' ? rule.role : 'both';
    const beforeResolved = configFromExecutionPoolEntry({
      provider: rawProvider,
      model: rawFromModel,
      role: entryRole,
      enabled: true,
    });
    const afterResolved = configFromExecutionPoolEntry({
      provider: rawToProvider,
      model: rule.toModel,
      role: entryRole,
      enabled: true,
    });
    if (isRemovedProviderName(beforeResolved.agentType) || isRemovedProviderName(afterResolved.agentType)) {
      return { ok: false, error: `unsupported provider: ${rawToProvider}` };
    }
    if (beforeResolved.agentType !== afterResolved.agentType) {
      return {
        ok: false,
        error: `sessionsOnly switch requires same provider (${beforeResolved.agentType} -> ${afterResolved.agentType})`,
      };
    }
    const ccPresetId = rule.ccPresetId?.trim() || undefined;
    if (ccPresetId !== undefined) {
      const targetBackend = normalizeSharedContextRuntimeBackend(afterResolved.agentType);
      if (!targetBackend || !doesSharedContextBackendSupportPresets(targetBackend)) {
        return {
          ok: false,
          error: `cannot switch preset-backed session (${ccPresetId}) to backend "${afterResolved.agentType}" that does not support presets`,
        };
      }
    }
    const beforeBase: Omit<SupervisionExecutionConfig, 'capabilityId'> = {
      agentType: beforeResolved.agentType,
      providerFamily: beforeResolved.providerFamily,
      runtimeType: beforeResolved.runtimeType,
      model: beforeResolved.model,
      ...(ccPresetId !== undefined ? { ccPresetId } : {}),
      ...(beforeResolved.role !== undefined ? { role: beforeResolved.role } : {}),
    };
    const afterBase: Omit<SupervisionExecutionConfig, 'capabilityId'> = {
      agentType: afterResolved.agentType,
      providerFamily: afterResolved.providerFamily,
      runtimeType: afterResolved.runtimeType,
      model: afterResolved.model,
      ...(ccPresetId !== undefined ? { ccPresetId } : {}),
      ...(afterResolved.role !== undefined ? { role: afterResolved.role } : {}),
    };
    const before: SupervisionExecutionConfig = {
      ...beforeBase,
      capabilityId: buildSupervisionExecutionCapabilityId(beforeBase),
    };
    const after: SupervisionExecutionConfig = {
      ...afterBase,
      capabilityId: buildSupervisionExecutionCapabilityId(afterBase),
    };
    if (before.capabilityId === after.capabilityId) {
      continue;
    }
    matchedEntries.push({ pool, before, after, ruleIndex: i });
  }
  return { ok: true, matchedEntries };
}

function mergePoolConfigsByCapability(configs: readonly SupervisionExecutionConfig[]): SupervisionExecutionConfig[] {
  const byCapability = new Map<
    string,
    { config: SupervisionExecutionConfig; roles: Set<'executor' | 'auditor'>; hasBoth: boolean }
  >();
  for (const item of configs) {
    const itemRole = supervisionExecutionConfigRole(item);
    const existing = byCapability.get(item.capabilityId);
    if (!existing) {
      const roles = new Set<'executor' | 'auditor'>();
      let hasBoth = false;
      if (itemRole === 'both') hasBoth = true;
      else roles.add(itemRole);
      byCapability.set(item.capabilityId, { config: item, roles, hasBoth });
      continue;
    }
    if (itemRole === 'both') existing.hasBoth = true;
    else existing.roles.add(itemRole);
    existing.config = item;
  }
  return [...byCapability.values()].map(({ config, roles, hasBoth }) => {
    if (hasBoth || (roles.has('executor') && roles.has('auditor'))) {
      const { role: _role, ...withoutRole } = config;
      return withoutRole;
    }
    const onlyRole: 'executor' | 'auditor' = roles.has('executor') ? 'executor' : 'auditor';
    return { ...config, role: onlyRole };
  });
}

function matchesRuleFromModel(agentType: string, fromModel: string, entryModel: string): boolean {
  if (supervisionExecutionModelMatches(agentType, fromModel, entryModel)) return true;
  const normalizedFrom = fromModel.trim().toLowerCase();
  const normalizedEntry = entryModel.trim().toLowerCase();
  return normalizedFrom.length > 0 && normalizedFrom === normalizedEntry;
}

function matchesRuleProvider(entry: SupervisionExecutionConfig, filterProvider: string): boolean {
  const trimmed = filterProvider.trim();
  const lower = trimmed.toLowerCase();
  if (entry.agentType.toLowerCase() === lower) return true;
  if (lower === 'agy' && entry.agentType === AGY_SDK_PROVIDER_ID) return true;
  const resolved = configFromExecutionPoolEntry({
    provider: trimmed,
    model: entry.model,
    role: 'both',
    enabled: true,
  });
  return resolved.agentType === entry.agentType;
}

/**
 * Apply ordered batch model-switch rules to execution pools purely.
 * - First matching rule wins per original entry (prevents A->B + B->C double-switching).
 * - Rejects primary excluded development models and preset-incompatible target backends.
 * - Deduplicates collapsed capabilityIds using normalizePool's role-widening semantics.
 */
export function applyExecutionPoolModelSwitches(
  pools: SupervisionExecutionPoolsConfig,
  rules: readonly ExecutionPoolModelSwitchRule[],
): ExecutionPoolModelSwitchApplyResult {
  const updatedEntries: ExecutionPoolMatchedEntry[] = [];
  const unchangedEntries: Array<{ pool: SupervisionExecutionPoolKind; entry: SupervisionExecutionConfig }> = [];
  const matchedEntries: ExecutionPoolMatchedEntry[] = [];

  const transformPool = (
    poolKind: SupervisionExecutionPoolKind,
    poolDef: SupervisionExecutionPoolDefinition,
  ): { ok: true; nextDef: SupervisionExecutionPoolDefinition; poolChanged: boolean } | { ok: false; error: string } => {
    const transformed: SupervisionExecutionConfig[] = [];
    let poolChanged = false;
    for (const entry of poolDef.configs) {
      const ruleIndex = rules.findIndex((rule) => {
        if (rule.pool !== undefined && rule.pool !== 'all' && rule.pool !== poolKind) return false;
        if (rule.capabilityId !== undefined && entry.capabilityId !== rule.capabilityId) return false;
        if (rule.ccPresetId !== undefined && entry.ccPresetId !== rule.ccPresetId) return false;
        if (rule.role !== undefined && rule.role !== 'any' && supervisionExecutionConfigRole(entry) !== rule.role) {
          return false;
        }
        if (rule.provider !== undefined && !matchesRuleProvider(entry, rule.provider)) return false;
        if (rule.fromModel !== undefined && !matchesRuleFromModel(entry.agentType, rule.fromModel, entry.model)) {
          return false;
        }
        return true;
      });
      if (ruleIndex < 0) {
        transformed.push(entry);
        unchangedEntries.push({ pool: poolKind, entry });
        continue;
      }
      const rule = rules[ruleIndex]!;
      const resolvedTarget = configFromExecutionPoolEntry({
        provider: rule.toProvider ?? entry.agentType,
        model: rule.toModel,
        role: entry.role ?? 'both',
        enabled: true,
      });
      if (isRemovedProviderName(resolvedTarget.agentType)) {
        return { ok: false, error: `unsupported provider: ${rule.toProvider ?? entry.agentType}` };
      }
      if (poolKind === 'primary' && isExcludedDevelopmentModel(resolvedTarget.model)) {
        return {
          ok: false,
          error: `model "${resolvedTarget.model}" is excluded from the primary development pool`,
        };
      }
      if (entry.ccPresetId !== undefined) {
        const targetBackend = normalizeSharedContextRuntimeBackend(resolvedTarget.agentType);
        if (!targetBackend || !doesSharedContextBackendSupportPresets(targetBackend)) {
          return {
            ok: false,
            error: `cannot switch preset-backed entry (${entry.ccPresetId}) to backend "${resolvedTarget.agentType}" that does not support presets`,
          };
        }
      }
      const baseAfter: Omit<SupervisionExecutionConfig, 'capabilityId'> = {
        agentType: resolvedTarget.agentType,
        providerFamily: resolvedTarget.providerFamily,
        runtimeType: resolvedTarget.runtimeType,
        model: resolvedTarget.model,
        ...(entry.ccPresetId !== undefined ? { ccPresetId: entry.ccPresetId } : {}),
        ...(entry.role !== undefined ? { role: entry.role } : {}),
      };
      const after: SupervisionExecutionConfig = {
        ...baseAfter,
        capabilityId: buildSupervisionExecutionCapabilityId(baseAfter),
      };
      if (after.capabilityId === entry.capabilityId && after.role === entry.role) {
        transformed.push(entry);
        unchangedEntries.push({ pool: poolKind, entry });
        continue;
      }
      poolChanged = true;
      const match: ExecutionPoolMatchedEntry = { pool: poolKind, before: entry, after, ruleIndex };
      updatedEntries.push(match);
      matchedEntries.push(match);
      transformed.push(after);
    }
    const merged = mergePoolConfigsByCapability(transformed);
    if (merged.length !== poolDef.configs.length) {
      poolChanged = true;
    }
    return {
      ok: true,
      nextDef: poolChanged ? { ...poolDef, configs: merged } : poolDef,
      poolChanged,
    };
  };

  const primaryRes = transformPool('primary', pools.primaryDevelopmentPool);
  if (!primaryRes.ok) return primaryRes;
  const economyRes = transformPool('economy', pools.economyTaskPool);
  if (!economyRes.ok) return economyRes;
  const changed = primaryRes.poolChanged || economyRes.poolChanged;
  return {
    ok: true,
    nextPools: changed
      ? {
          ...pools,
          primaryDevelopmentPool: primaryRes.nextDef,
          economyTaskPool: economyRes.nextDef,
        }
      : pools,
    changed,
    updatedEntries,
    unchangedEntries,
    matchedEntries,
  };
}
