import { CODEX_FAMILY, getSessionRuntimeType, isClaudeCodeFamily, isCodexFamily } from './agent-types.js';
import { resolvePeerAuditProviderFamily } from './peer-audit.js';
import { AGY_CLI_BINARY, AGY_DEFAULT_MODEL_ID, AGY_SDK_PROVIDER_ID } from './agy-agent.js';
import { DEFAULT_CODEX_SESSION_MODEL, normalizeClaudeCodeModelId } from '../src/shared/models/options.js';
import {
  doesSharedContextBackendSupportPresets,
  normalizeSharedContextRuntimeBackend,
} from './shared-context-runtime-config.js';

export const SUPERVISION_EXECUTION_POOL_KINDS = ['primary', 'economy'] as const;
export type SupervisionExecutionPoolKind = typeof SUPERVISION_EXECUTION_POOL_KINDS[number];

/** Which pair role(s) a pool entry may serve. Missing means 'both' (the default for existing/new entries). */
export const SUPERVISION_EXECUTION_POOL_ROLES = ['executor', 'auditor', 'both'] as const;
export type SupervisionExecutionPoolRole = typeof SUPERVISION_EXECUTION_POOL_ROLES[number];

/** Ordered automatic pairing policy.  Keep this as data so daemon, server and
 * settings can resolve the same preference without provider-specific branches.
 * `providerFamily` is the family (see resolvePeerAuditProviderFamily) a tier belongs to; the `auditor` column is the family's
 * SECONDARY model: what a project with no execution pool configured uses by default (see SUPERVISION_DEFAULT_EXECUTION_SOURCE). */
export const SUPERVISION_TIER_PAIRS = [
  { providerFamily: 'openai', executor: 'gpt-6-luna', auditor: 'gpt-6-sol', secondaryLaunchModel: 'gpt-6-sol' },
  { providerFamily: 'anthropic', executor: 'claude-haiku', auditor: 'claude-sonnet', secondaryLaunchModel: 'sonnet' },
  { providerFamily: 'google', executor: 'gemini-flash', auditor: 'gemini-flash', secondaryLaunchModel: AGY_DEFAULT_MODEL_ID },
  // No launchable id can be inferred for DeepSeek's secondary model, so a session for it cannot be created automatically.
  { providerFamily: 'deepseek', executor: 'deepseek-flash', auditor: 'deepseek-pro', secondaryLaunchModel: undefined },
] as const;
export type SupervisionTierPair = typeof SUPERVISION_TIER_PAIRS[number];

/**
 * Where an automatic executor/auditor pick came from. With no execution pool configured a pair does not wait for the user: its
 * participants are the Brain's idle sub-sessions of the SAME provider family running that family's secondary model (sonnet, sol, pro).
 */
/** `send_list_targets` marker (`defaultExecution`) of a no-pool default candidate. */
export const SUPERVISION_NO_POOL_DEFAULT_EXECUTION = 'same_vendor_secondary' as const;

export const SUPERVISION_EXECUTION_SELECTION_SOURCES = {
  EXPLICIT: 'explicit',
  CONFIGURED_POOL: 'configured_pool',
  DEFAULT_SAME_VENDOR_SECONDARY: 'default_same_vendor_secondary',
} as const;
export type SupervisionExecutionSelectionSource = typeof SUPERVISION_EXECUTION_SELECTION_SOURCES[keyof typeof SUPERVISION_EXECUTION_SELECTION_SOURCES];

function modelFamily(model: string): string {
  return model.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function matchesTierModel(model: string, tierModel: string): boolean {
  const normalized = modelFamily(model);
  // Provider model ids carry versions and suffixes (`claude-3-5-sonnet`,
  // `deepseek-v4-flash-free`), so matching the whole canonical alias is too
  // strict. Match the stable family token while retaining a provider prefix
  // for the ambiguous DeepSeek/OpenAI `pro` names.
  if (tierModel === 'claude-haiku') return normalized.includes('haiku');
  if (tierModel === 'claude-sonnet') return normalized.includes('sonnet');
  if (tierModel === 'deepseek-flash') return normalized.includes('deepseek') && normalized.includes('flash');
  if (tierModel === 'deepseek-pro') return normalized.includes('deepseek') && (normalized.includes('pro') || normalized.includes('reasoner'));
  if (tierModel === 'gemini-flash') return normalized.includes('gemini') && (normalized.includes('flash') || normalized.includes('argon') || normalized.includes('hydrogen') || normalized.includes('helium'));
  if (tierModel === 'gpt-6-sol') return normalized.includes('sol');
  if (tierModel === 'gpt-6-luna') return normalized.includes('luna');
  return normalized.includes(modelFamily(tierModel));
}

/** Return the highest-priority executor/auditor configs present in a pool.
 * Explicit model/session requests bypass this helper in the daemon. */
export function resolveSupervisionTierPair(
  configs: readonly SupervisionExecutionConfig[],
): { executor?: SupervisionExecutionConfig; auditor?: SupervisionExecutionConfig; tier?: SupervisionTierPair } {
  for (const tier of SUPERVISION_TIER_PAIRS) {
    const executor = configs.find((config) => matchesTierModel(config.model, tier.executor));
    const auditor = configs.find((config) => matchesTierModel(config.model, tier.auditor));
    if (executor || auditor) return { executor, auditor, tier };
  }
  return {};
}

/** Lower number wins when automatic picks choose among configured entries. */
export function supervisionTierPriority(config: SupervisionExecutionConfig, role: 'executor' | 'auditor'): number {
  const index = SUPERVISION_TIER_PAIRS.findIndex((tier) => matchesTierModel(config.model, role === 'executor' ? tier.executor : tier.auditor));
  return index < 0 ? SUPERVISION_TIER_PAIRS.length : index;
}

/** The tier row of a provider family, or undefined for a family without one. */
export function supervisionTierOfFamily(providerFamily: string): SupervisionTierPair | undefined {
  return SUPERVISION_TIER_PAIRS.find((tier) => tier.providerFamily === providerFamily);
}

/**
 * The no-pool default test, on plain values (daemon pool picks and send_list_targets share it): same provider family as the Brain, and
 * running that family's secondary model (never a flagship, never a development-excluded model).
 */
export function isDefaultSecondaryTierTarget(input: { brainFamily: string; targetFamily: string; targetModel: string | null | undefined }): boolean {
  return input.targetFamily === input.brainFamily
    && !!input.targetModel
    && !isExcludedDevelopmentModel(input.targetModel)
    && isSecondaryTierModelOfFamily(input.brainFamily, input.targetModel);
}

/** The model id a new session of the family's secondary tier is launched with (`sonnet`, `gpt-6-sol`), or undefined when none is launchable. */
export function supervisionSecondaryLaunchModelOfFamily(providerFamily: string): string | undefined {
  return supervisionTierOfFamily(providerFamily)?.secondaryLaunchModel;
}

/** The family's secondary model (the `auditor` column: sonnet, gpt-6-sol, deepseek-pro), or undefined. */
export function supervisionSecondaryModelOfFamily(providerFamily: string): string | undefined {
  return supervisionTierOfFamily(providerFamily)?.auditor;
}

/** True when `model` is the secondary model of `providerFamily`. Matching is by the stable family token, so versions and suffixes still match. */
export function isSecondaryTierModelOfFamily(providerFamily: string, model: string | null | undefined): boolean {
  const tier = supervisionTierOfFamily(providerFamily);
  return !!tier && !!model && matchesTierModel(model, tier.auditor);
}

export const SUPERVISION_EXECUTION_POOL_CONFIG_STATES = ['configured', 'legacy_unconfigured'] as const;
export type SupervisionExecutionPoolConfigState = typeof SUPERVISION_EXECUTION_POOL_CONFIG_STATES[number];

export const SUPERVISION_EXECUTION_ORIGINS = ['reused', 'spawned', 'manual'] as const;
export type SupervisionExecutionOrigin = typeof SUPERVISION_EXECUTION_ORIGINS[number];

export const SUPERVISION_AUDIT_ROUTING_REASONS = [
  'cross_vendor_preferred',
  'no_cross_vendor_available',
  'same_family_degraded',
  'brain_selected_same_family',
] as const;
export type SupervisionAuditRoutingReason = typeof SUPERVISION_AUDIT_ROUTING_REASONS[number];

export const SUPERVISION_AUDIT_DEGRADED_REASONS = [
  'no_cross_vendor_configured',
  'cross_vendor_limited',
  'cross_vendor_offline',
  'cross_vendor_unavailable',
  'cross_vendor_provision_failed',
  'cross_vendor_provision_timeout',
  'no_independent_session',
] as const;
export type SupervisionAuditDegradedReason = typeof SUPERVISION_AUDIT_DEGRADED_REASONS[number];

export const SUPERVISION_PROVISION_POOLS = ['primary', 'economy', 'audit'] as const;
export type SupervisionProvisionPool = typeof SUPERVISION_PROVISION_POOLS[number];

export const SUPERVISION_PROVISION_FAILURE_REASONS = [
  'pool_unconfigured',
  'no_selected_config',
  'unsupported_config',
  'provider_limited',
  'provider_offline',
  'max_concurrency',
  'max_spawned',
  'auto_created_cap_reached',
  'cooldown',
  'launch_failed',
  'readiness_timeout',
  'identity_collision',
  'parent_unavailable',
  'audited_unavailable',
] as const;
export type SupervisionProvisionFailureReason = typeof SUPERVISION_PROVISION_FAILURE_REASONS[number];

export interface SupervisionProvisioningEvidence {
  selectedPool: SupervisionProvisionPool;
  selectedConfig?: SupervisionExecutionConfig;
  origin?: SupervisionExecutionOrigin;
  provisionAttemptId?: string;
  createdSessionName?: string;
  failureReason?: SupervisionProvisionFailureReason;
  degradedReason?: SupervisionAuditDegradedReason;
}

export const SUPERVISION_ECONOMY_TASK_KINDS = [
  'read_only_inventory',
  'ownership_status_projection',
  'log_ci_triage',
  'deterministic_mechanical_edit',
  'narrow_test_fixture',
] as const;
export type SupervisionEconomyTaskKind = typeof SUPERVISION_ECONOMY_TASK_KINDS[number];

/** Ten known small/cheap presets are never migrated into ordinary development. */
export const SUPERVISION_DEFAULT_EXCLUDED_DEVELOPMENT_MODELS = [
  'haiku',
  'gpt-5.4-mini',
  'gpt-5.3-codex-spark',
  'gemini-2.5-flash',
  'gemini-2.0-flash-exp',
  'gemini-1.5-flash',
  'o4-mini',
  'deepseek-v4-flash-free',
  'minimax-m2.5',
  'minimax-m2.7',
] as const;

/**
 * Session exclusions are OBSERVED CONFIG POLICY, never a literal in this file.
 *
 * A hardcoded session name was both redundant and inconsistent: the model policy
 * below already excludes any `27b` runtime, and the one pinned name covered only
 * one of the two live sessions running that same model -- so identical runtimes
 * received opposite treatment purely by id. Operators may still pin a specific
 * session through pools config; the default is empty and model policy decides.
 */
export const SUPERVISION_DEFAULT_EXCLUDED_DEVELOPMENT_SESSIONS: readonly string[] = [];

export interface SupervisionExecutionConfig {
  capabilityId: string;
  agentType: string;
  providerFamily: string;
  runtimeType: 'process' | 'transport';
  model: string;
  ccPresetId?: string;
  /** Pair role(s) this entry may serve. Absent means 'both' -- never part of capabilityId. */
  role?: SupervisionExecutionPoolRole;
}

/** Wire fields required when a caller explicitly selects an execution identity. */
export const SUPERVISION_EXECUTION_CONFIG_REQUIRED_FIELDS = [
  'capabilityId',
  'agentType',
  'providerFamily',
  'runtimeType',
  'model',
] as const;

/** Effective role of a pool entry: absent/invalid normalizes to 'both'. */
export function supervisionExecutionConfigRole(config: SupervisionExecutionConfig): SupervisionExecutionPoolRole {
  return config.role === 'executor' || config.role === 'auditor' ? config.role : 'both';
}

/** True when a pool entry may serve the given pair role. */
export function supervisionExecutionConfigAllowsRole(
  config: SupervisionExecutionConfig,
  role: 'executor' | 'auditor',
): boolean {
  const configured = supervisionExecutionConfigRole(config);
  return configured === 'both' || configured === role;
}

export interface SupervisionExecutionPoolControls {
  maxConcurrency: number;
  maxSpawned: number;
  leaseMs: number;
  changeBudget: number;
  auditHeadroomPerProviderFamily: number;
}

export interface SupervisionExecutionPoolDefinition {
  configs: SupervisionExecutionConfig[];
  controls: SupervisionExecutionPoolControls;
}

export interface SupervisionExecutionPoolsConfig {
  state: SupervisionExecutionPoolConfigState;
  primaryDevelopmentPool: SupervisionExecutionPoolDefinition;
  economyTaskPool: SupervisionExecutionPoolDefinition;
}

export interface SupervisionObservedExecutionIdentity {
  sessionName: string;
  sessionInstanceId: string;
  runtimeEpoch: string;
  agentType: string;
  providerFamily: string;
  runtimeType: 'process' | 'transport';
  model: string;
  ccPresetId?: string;
}

export interface SupervisionExecutionBinding {
  pool: SupervisionExecutionPoolKind;
  requested: SupervisionExecutionConfig;
  actual: SupervisionObservedExecutionIdentity;
  origin: SupervisionExecutionOrigin;
  parentSessionName?: string;
  parentRunId?: string;
  parentStage?: string;
  leaseExpiresAt?: number;
  capacitySlot?: number;
}

/** Compare only the selected requested/observed execution tuple. */
export function supervisionSelectedExecutionBindingMatches(
  left: SupervisionExecutionBinding | null | undefined,
  right: SupervisionExecutionBinding | null | undefined,
): boolean {
  if (!left || !right || left.pool !== right.pool) return false;
  return left.requested.capabilityId === right.requested.capabilityId
    && left.requested.agentType === right.requested.agentType
    && left.requested.providerFamily === right.requested.providerFamily
    && left.requested.runtimeType === right.requested.runtimeType
    && left.requested.model === right.requested.model
    && left.requested.ccPresetId === right.requested.ccPresetId
    && left.actual.sessionName === right.actual.sessionName
    && left.actual.sessionInstanceId === right.actual.sessionInstanceId
    && left.actual.runtimeEpoch === right.actual.runtimeEpoch
    && left.actual.agentType === right.actual.agentType
    && left.actual.providerFamily === right.actual.providerFamily
    && left.actual.runtimeType === right.actual.runtimeType
    && left.actual.model === right.actual.model
    && left.actual.ccPresetId === right.actual.ccPresetId;
}

export interface SupervisionEconomyTaskPolicy {
  taskKind: SupervisionEconomyTaskKind;
  lowComplexity: true;
  lowRisk: true;
  scopeFiles: string[];
  changeBudget: number;
  requiresPrimaryReview: true;
}

export function normalizeSupervisionEconomyTaskPolicy(value: unknown): SupervisionEconomyTaskPolicy | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  if (!(SUPERVISION_ECONOMY_TASK_KINDS as readonly unknown[]).includes(source.taskKind)
    || source.lowComplexity !== true || source.lowRisk !== true || source.requiresPrimaryReview !== true
    || !Array.isArray(source.scopeFiles) || !source.scopeFiles.every((item) => typeof item === 'string' && item.length > 0)
    || typeof source.changeBudget !== 'number' || !Number.isFinite(source.changeBudget) || source.changeBudget <= 0) return undefined;
  return {
    taskKind: source.taskKind as SupervisionEconomyTaskKind,
    lowComplexity: true,
    lowRisk: true,
    requiresPrimaryReview: true,
    scopeFiles: [...source.scopeFiles] as string[],
    changeBudget: Math.floor(source.changeBudget),
  };
}

export const DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS: Readonly<Record<SupervisionExecutionPoolKind, SupervisionExecutionPoolControls>> = {
  primary: { maxConcurrency: 15, maxSpawned: 30, leaseMs: 30 * 60_000, changeBudget: 200, auditHeadroomPerProviderFamily: 1 },
  economy: { maxConcurrency: 15, maxSpawned: 15, leaseMs: 15 * 60_000, changeBudget: 40, auditHeadroomPerProviderFamily: 1 },
};

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() === value && value.length > 0 ? value : undefined;
}

/**
 * Normalize backend aliases to launchable defaults, and vendor-versioned Claude models to pool identities.
 *
 * Pool configs are written in the canonical picker namespace (`opus[1M]`) while
 * the daemon OBSERVES a versioned id (`claude-opus-5`, `claude-opus-5[1m]`).
 * Comparing those raw strings can never succeed, which pinned the primary pool
 * at `identity_mismatch` permanently. Normalizing BOTH sides fixes that without
 * hardcoding today's live ids -- a future `claude-opus-6` keeps binding.
 *
 * Claude family folding is gated on the Claude Code family on purpose: `claude-code-sdk` also hosts
 * third-party models (MiniMax-M3, qwen3.8-27b), and those must pass through
 * verbatim rather than be folded into a Claude family bucket.
 */
/**
 * Explicit known legacy short/migration aliases for Claude execution pool configs.
 * Any explicit model ID outside this finite compatibility map (such as
 * `claude-fable-5-1`, `claude-sonnet-5-5`, `claude-fable-6`, `claude-aurora-7`)
 * is preserved verbatim across capability IDs, persistence, switching, and launch.
 */
const CLAUDE_LEGACY_EXECUTION_MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: 'opus[1M]',
  'opus[1m]': 'opus[1M]',
  fable: 'fable',
  sonnet: 'sonnet',
  haiku: 'haiku',
  'claude-fable-5': 'fable',
  'claude-mythos-5': 'fable',
  'claude-opus-5': 'opus[1M]',
  'claude-opus-5[1m]': 'opus[1M]',
  'claude-opus-4-8': 'opus[1M]',
  'claude-opus-4-8[1m]': 'opus[1M]',
  'claude-opus-4-7': 'opus[1M]',
};

const CLAUDE_SHORTHAND_CANONICAL_SET = new Set<string>(['fable', 'opus[1M]', 'sonnet', 'haiku']);

/**
 * Directional match between a configured pool entry model and an observed
 * runtime/session model for `agentType`:
 * - Exact canonical equality always matches.
 * - A canonical Claude shorthand in the pool (`sonnet`, `haiku`, `fable`,
 *   `opus[1M]`) matches observed versioned Claude IDs of the same family
 *   (e.g. `claude-sonnet-4-6` matches `sonnet`).
 * - An explicit versioned Claude ID in the pool (e.g. `claude-sonnet-4-6`,
 *   `claude-fable-5-1`, `claude-fable-6`) matches strictly that exact model so
 *   distinct versions in the same family never cross-select.
 */
export function supervisionExecutionModelMatches(
  agentType: string,
  configModel: string,
  observedModel: string,
): boolean {
  const canonicalConfig = normalizeSupervisionExecutionModel(agentType, configModel);
  const canonicalObserved = normalizeSupervisionExecutionModel(agentType, observedModel);
  if (!canonicalConfig || !canonicalObserved) return false;
  if (canonicalConfig === canonicalObserved) return true;
  if (isClaudeCodeFamily(agentType) && CLAUDE_SHORTHAND_CANONICAL_SET.has(canonicalConfig)) {
    return normalizeClaudeCodeModelId(canonicalObserved) === canonicalConfig;
  }
  return false;
}

export function resolveClaudeExecutionModelForSwitch(model: string): string | undefined {
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  const legacyAlias = CLAUDE_LEGACY_EXECUTION_MODEL_ALIASES[trimmed.toLowerCase()];
  if (legacyAlias) return legacyAlias;
  if (/^claude-[a-z0-9]/i.test(trimmed)) return trimmed;
  return undefined;
}

export function normalizeSupervisionExecutionModel(agentType: string, model: string): string {
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  if (agentType === AGY_SDK_PROVIDER_ID && (lower === AGY_CLI_BINARY || lower === AGY_SDK_PROVIDER_ID)) {
    return AGY_DEFAULT_MODEL_ID;
  }
  if (isCodexFamily(agentType) && (CODEX_FAMILY as readonly string[]).includes(lower)) {
    return DEFAULT_CODEX_SESSION_MODEL;
  }
  if (!trimmed || !isClaudeCodeFamily(agentType)) return trimmed;
  return CLAUDE_LEGACY_EXECUTION_MODEL_ALIASES[lower] ?? trimmed;
}

/** Builds the capabilityId string from `input.model` exactly as given, with no canonicalization. */
function buildSupervisionExecutionCapabilityIdForModel(
  input: Omit<SupervisionExecutionConfig, 'capabilityId'>,
): string {
  const base = `supervision-exec-v1:${input.runtimeType}:${input.agentType}:${input.providerFamily}:${input.model}`;
  if (input.ccPresetId === undefined) return base;
  const backend = normalizeSharedContextRuntimeBackend(input.agentType);
  if (!backend || !doesSharedContextBackendSupportPresets(backend)
    || !input.ccPresetId || input.ccPresetId.trim() !== input.ccPresetId) {
    throw new Error('invalid_supervision_execution_cc_preset');
  }
  // Preset-backed constraints use a disjoint namespace. Appending to the
  // legacy id would let an ordinary model containing the suffix grammar alias
  // a preset-backed capability.
  return `supervision-exec-v1-cc-preset:${input.runtimeType}:${input.agentType}:${input.providerFamily}:${encodeURIComponent(input.ccPresetId)}:${input.model}`;
}

export function buildSupervisionExecutionCapabilityId(input: Omit<SupervisionExecutionConfig, 'capabilityId'>): string {
  const model = normalizeSupervisionExecutionModel(input.agentType, input.model);
  return buildSupervisionExecutionCapabilityIdForModel({ ...input, model });
}

export function isExcludedDevelopmentModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return normalized.includes('27b')
    || (SUPERVISION_DEFAULT_EXCLUDED_DEVELOPMENT_MODELS as readonly string[]).includes(normalized);
}

export function normalizeSupervisionExecutionConfig(value: unknown): SupervisionExecutionConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const agentType = text(source.agentType);
  if (agentType === 'gemini' || agentType === 'gemini-sdk') return undefined;
  const providerFamily = text(source.providerFamily);
  const model = text(source.model);
  const runtimeType = source.runtimeType === 'process' || source.runtimeType === 'transport' ? source.runtimeType : undefined;
  if (!agentType || !providerFamily || !model || !runtimeType) return undefined;
  const ccPresetId = source.ccPresetId === undefined ? undefined : text(source.ccPresetId);
  const backend = normalizeSharedContextRuntimeBackend(agentType);
  if (source.ccPresetId !== undefined
    && (!ccPresetId || !backend || !doesSharedContextBackendSupportPresets(backend))) return undefined;
  const canonical = normalizeSupervisionExecutionModel(agentType, model);
  const expected = buildSupervisionExecutionCapabilityIdForModel({ agentType, providerFamily, runtimeType, model: canonical, ccPresetId });
  // A config entry authored directly against its exact live model id (e.g.
  // `claude-opus-4-7`, a model newer than the picker's canonical-alias
  // collapsing rules) builds its capabilityId from that literal, uncollapsed
  // model. Accept that form too -- rejecting it here silently dropped the
  // whole pool entry (tsk_cd_model_list_unified), even though nothing about
  // it is malformed. A capabilityId that matches NEITHER derivation (the
  // identity-laundering case the tests below cover) is still rejected.
  const literalExpected = canonical === model
    ? expected
    : buildSupervisionExecutionCapabilityIdForModel({ agentType, providerFamily, runtimeType, model, ccPresetId });
  if (source.capabilityId !== expected && source.capabilityId !== literalExpected) return undefined;
  // 'both' and absent/invalid both mean the default; omitting them from the
  // normalized output keeps existing entries (and round-trip equality tests)
  // byte-stable, since role never feeds into capabilityId identity.
  const role = source.role === 'executor' || source.role === 'auditor' ? source.role : undefined;
  return {
    capabilityId: expected, agentType, providerFamily, runtimeType, model: canonical,
    ...(ccPresetId ? { ccPresetId } : {}), ...(role ? { role } : {}),
  };
}

function positive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && Math.floor(value) > 0 ? Math.floor(value) : fallback;
}

function normalizePool(value: unknown, kind: SupervisionExecutionPoolKind): SupervisionExecutionPoolDefinition {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const controls = source.controls && typeof source.controls === 'object' && !Array.isArray(source.controls)
    ? source.controls as Record<string, unknown> : {};
  const configs = Array.isArray(source.configs)
    ? source.configs.map(normalizeSupervisionExecutionConfig).filter((item): item is SupervisionExecutionConfig => !!item)
    : [];
  const poolEligibleConfigs = kind === 'primary' ? configs.filter((item) => !isExcludedDevelopmentModel(item.model)) : configs;
  // capabilityId identifies the runtime, not its pair role.  When old clients
  // send duplicate entries, do not let the last (role-less) copy erase an
  // explicit role during normalization/sync.  Conflicting roles are widened
  // to `both`, which is the only lossless representation for one capability.
  const byCapability = new Map<string, SupervisionExecutionConfig>();
  for (const item of poolEligibleConfigs) {
    const previous = byCapability.get(item.capabilityId);
    if (!previous) { byCapability.set(item.capabilityId, item); continue; }
    const previousRole = previous.role;
    const itemRole = item.role;
    const mergedRole = previousRole === undefined ? itemRole
      : itemRole === undefined ? previousRole
        : previousRole === itemRole ? previousRole : 'both';
    if (mergedRole === undefined || mergedRole === 'both') {
      const { role: _role, ...withoutRole } = item;
      byCapability.set(item.capabilityId, withoutRole);
    } else {
      byCapability.set(item.capabilityId, { ...item, role: mergedRole });
    }
  }
  // Modern transport runtimes supersede legacy process runtimes for the same
  // provider family, model, and preset (e.g. transport:codex-sdk supersedes process:codex,
  // transport:agy-sdk supersedes process:gemini).
  // 1. Explicit role on modern transport is strictly preserved (never widened or erased).
  // 2. When modern transport lacks an explicit role, it safely inherits from legacy process
  //    if and only if all matching legacy process entries agree on a single unambiguous role.
  //    Conflicting legacy roles leave the modern transport role as both (undefined), regardless
  //    of traversal or array arrival order.
  const entries = [...byCapability.values()];
  const processIndicesToDrop = new Set<number>();
  const transportEntries = entries.filter((e) => e.runtimeType === 'transport');
  const transportLegacyRoles = new Map<SupervisionExecutionConfig, Set<SupervisionExecutionPoolRole>>();

  for (let i = 0; i < entries.length; i++) {
    const item = entries[i]!;
    if (item.runtimeType !== 'process') continue;
    const matchingTransport = transportEntries.find((t) => (
      t.providerFamily === item.providerFamily
      && t.model === item.model
      && t.ccPresetId === item.ccPresetId
    ));
    if (matchingTransport) {
      processIndicesToDrop.add(i);
      if (item.role !== undefined) {
        let set = transportLegacyRoles.get(matchingTransport);
        if (!set) {
          set = new Set();
          transportLegacyRoles.set(matchingTransport, set);
        }
        set.add(item.role);
      }
    }
  }

  for (const transport of transportEntries) {
    if (transport.role !== undefined) {
      // Modern explicit role is always preserved verbatim
      continue;
    }
    const legacyRoles = transportLegacyRoles.get(transport);
    if (legacyRoles && legacyRoles.size === 1) {
      const [onlyRole] = legacyRoles;
      if (onlyRole) transport.role = onlyRole;
    }
    // If legacyRoles.size > 1 (conflicted) or 0 (no legacy role), transport.role remains undefined (both)
  }

  const finalConfigs = entries.filter((_, idx) => !processIndicesToDrop.has(idx));
  return {
    configs: finalConfigs,
    controls: {
      maxConcurrency: positive(controls.maxConcurrency, DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS[kind].maxConcurrency),
      maxSpawned: positive(controls.maxSpawned, DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS[kind].maxSpawned),
      leaseMs: positive(controls.leaseMs, DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS[kind].leaseMs),
      changeBudget: positive(controls.changeBudget, DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS[kind].changeBudget),
      auditHeadroomPerProviderFamily: positive(controls.auditHeadroomPerProviderFamily, DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS[kind].auditHeadroomPerProviderFamily),
    },
  };
}

/**
 * Why automatic supervision may not save or start yet.
 *
 * These are the only two ways the canonical pool config can be unusable, and
 * both must fail closed: an install that never opted in, and an install that
 * opted in but selected nothing to run on.
 */
export const SUPERVISION_AUTOMATION_POOL_GATE_REASONS = {
  LEGACY_UNCONFIGURED: 'supervision_pools_legacy_unconfigured',
  NO_POOL_SELECTED: 'supervision_pool_not_selected',
} as const;

export type SupervisionAutomationPoolGateReason =
  typeof SUPERVISION_AUTOMATION_POOL_GATE_REASONS[
    keyof typeof SUPERVISION_AUTOMATION_POOL_GATE_REASONS];

export type SupervisionAutomationPoolGate =
  | { ok: true }
  | { ok: false; reason: SupervisionAutomationPoolGateReason };

/**
 * The single precondition for saving or starting automatic supervision.
 *
 * Reads only canonical `SupervisionExecutionPoolsConfig` fields, so the UI and
 * the authoritative save entry cannot drift apart or disagree about what
 * "configured" means. Deliberately fail-closed: anything other than an explicit
 * `configured` state carrying a real primary selection is refused, and a legacy
 * migration never silently satisfies it.
 */
export function evaluateSupervisionAutomationPoolGate(
  pools: SupervisionExecutionPoolsConfig | null | undefined,
): SupervisionAutomationPoolGate {
  if (!pools || pools.state !== 'configured') {
    return { ok: false, reason: SUPERVISION_AUTOMATION_POOL_GATE_REASONS.LEGACY_UNCONFIGURED };
  }
  if (!Array.isArray(pools.primaryDevelopmentPool?.configs)
    || pools.primaryDevelopmentPool.configs.length === 0) {
    return { ok: false, reason: SUPERVISION_AUTOMATION_POOL_GATE_REASONS.NO_POOL_SELECTED };
  }
  return { ok: true };
}

/**
 * Operator-facing guidance for a refusal, in the seven supported UI locales.
 *
 * Takes a plain locale string rather than importing the locale list, because
 * shared/supervision-config.ts already imports this module and a value import
 * back would be a runtime cycle. Locale parity is enforced by test.
 */
export function buildSupervisionPoolGateGuidance(
  reason: SupervisionAutomationPoolGateReason,
  locale?: string,
): string {
  const guidance: Record<SupervisionAutomationPoolGateReason, Record<string, string>> = {
    [SUPERVISION_AUTOMATION_POOL_GATE_REASONS.LEGACY_UNCONFIGURED]: {
      en: 'Automatic supervision is off until you configure the execution pools. Open supervision settings and confirm the primary development pool; no legacy default is applied for you.',
      'zh-CN': '在配置执行池之前，自动监督保持关闭。请打开监督设置并确认主开发池；系统不会为你套用任何旧版默认值。',
      'zh-TW': '在設定執行池之前，自動監督維持關閉。請開啟監督設定並確認主開發池；系統不會為你套用任何舊版預設值。',
      es: 'La supervisión automática permanece desactivada hasta que configures los grupos de ejecución. Abre los ajustes de supervisión y confirma el grupo de desarrollo principal; no se aplica ningún valor heredado por ti.',
      ru: 'Автоматический надзор выключен, пока не настроены пулы выполнения. Откройте настройки надзора и подтвердите основной пул разработки; устаревшие значения по умолчанию не применяются автоматически.',
      ja: '実行プールを構成するまで自動監督は無効のままです。監督設定を開いてプライマリ開発プールを確認してください。レガシーの既定値が自動適用されることはありません。',
      ko: '실행 풀을 구성하기 전까지 자동 감독은 꺼져 있습니다. 감독 설정을 열어 기본 개발 풀을 확인하세요. 레거시 기본값이 자동으로 적용되지 않습니다.',
    },
    [SUPERVISION_AUTOMATION_POOL_GATE_REASONS.NO_POOL_SELECTED]: {
      en: 'The execution pools are configured but the primary development pool has no runtime selected. Choose at least one execution config before enabling automatic supervision.',
      'zh-CN': '执行池已配置，但主开发池尚未选择任何运行时。请在启用自动监督前至少选择一个执行配置。',
      'zh-TW': '執行池已設定，但主開發池尚未選擇任何執行階段。請在啟用自動監督前至少選擇一個執行設定。',
      es: 'Los grupos de ejecución están configurados, pero el grupo de desarrollo principal no tiene ningún runtime seleccionado. Elige al menos una configuración de ejecución antes de activar la supervisión automática.',
      ru: 'Пулы выполнения настроены, но в основном пуле разработки не выбрана среда выполнения. Выберите хотя бы одну конфигурацию выполнения перед включением автоматического надзора.',
      ja: '実行プールは構成済みですが、プライマリ開発プールにランタイムが選択されていません。自動監督を有効にする前に、実行構成を少なくとも 1 つ選択してください。',
      ko: '실행 풀은 구성되었지만 기본 개발 풀에 선택된 런타임이 없습니다. 자동 감독을 켜기 전에 실행 구성을 하나 이상 선택하세요.',
    },
  };
  const byLocale = guidance[reason];
  return byLocale[locale ?? 'en'] ?? byLocale.en;
}

export function normalizeSupervisionExecutionPools(value: unknown): SupervisionExecutionPoolsConfig {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const primaryDevelopmentPool = normalizePool(source.primaryDevelopmentPool, 'primary');
  const economyTaskPool = normalizePool(source.economyTaskPool, 'economy');
  const explicitlyConfigured = source.state === 'configured';
  return {
    state: explicitlyConfigured ? 'configured' : 'legacy_unconfigured',
    primaryDevelopmentPool,
    economyTaskPool,
  };
}

function hasExplicitPoolConfigState(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = (value as Record<string, unknown>).state;
  return (SUPERVISION_EXECUTION_POOL_CONFIG_STATES as readonly unknown[]).includes(state);
}

export function migrateLegacySupervisionExecutionPools(input: {
  backend?: string | null;
  model?: string | null;
  executionPools?: unknown;
}): SupervisionExecutionPoolsConfig {
  const normalized = normalizeSupervisionExecutionPools(input.executionPools);
  // Respect any authoritative canonical pool state (both 'configured' and
  // explicit 'legacy_unconfigured') so re-normalizing or JSON round-tripping
  // a normalized snapshot never upgrades an unconfigured pool from its
  // serialized default model.
  if (hasExplicitPoolConfigState(input.executionPools) || normalized.state === 'configured') {
    return normalized;
  }
  const backend = input.backend?.trim();
  if (backend === 'gemini' || backend === 'gemini-sdk') return normalized;
  const rawModel = input.model?.trim();
  // No hardcoded model allowlist. Any observed backend+model may migrate, and
  // eligibility is decided by the SAME exclusion policy the pool uses -- so the
  // small/cheap and 27B runtimes stay out without naming today's ids here.
  const model = backend && rawModel ? normalizeSupervisionExecutionModel(backend, rawModel) : undefined;
  const migration = backend && model && !isExcludedDevelopmentModel(model)
    ? {
      agentType: backend,
      providerFamily: resolvePeerAuditProviderFamily({ agentType: backend }),
      runtimeType: getSessionRuntimeType(backend),
      model,
    }
    : undefined;
  if (!migration) return normalized;
  const config = { ...migration, capabilityId: buildSupervisionExecutionCapabilityId(migration) };
  return { ...normalized, state: 'configured', primaryDevelopmentPool: { ...normalized.primaryDevelopmentPool, configs: [config] } };
}

interface LegacyPairAllowlistEntryLike {
  role?: unknown;
  agentType?: unknown;
  modelPattern?: unknown;
}

function legacyPairAllowlistEntryMatches(entry: LegacyPairAllowlistEntryLike, config: SupervisionExecutionConfig): boolean {
  const agentType = typeof entry.agentType === 'string' ? entry.agentType : '';
  if (!agentType || agentType !== config.agentType) return false;
  const modelPattern = typeof entry.modelPattern === 'string' ? entry.modelPattern.trim().toLowerCase() : '';
  return !modelPattern || config.model.toLowerCase().includes(modelPattern);
}

/**
 * One-time, idempotent migration: the removed task-pair allowlist is folded
 * into per-entry pool roles instead of being read directly. A config that
 * already carries an explicit role (including one this same fold set on a
 * prior call) is never overwritten, so calling this repeatedly on the same
 * pools is harmless -- there is no separate "already migrated" flag to track.
 * A config the legacy allowlist says nothing about is left at the 'both'
 * default: the allowlist adds nothing for it, so there is nothing to fold.
 */
export function foldLegacyPairAllowlistIntoExecutionPools(
  pools: SupervisionExecutionPoolsConfig,
  legacyAllowlist: unknown,
): SupervisionExecutionPoolsConfig {
  if (!Array.isArray(legacyAllowlist) || legacyAllowlist.length === 0) return pools;
  const entries = legacyAllowlist.filter((item): item is LegacyPairAllowlistEntryLike => !!item && typeof item === 'object');
  if (entries.length === 0) return pools;
  const foldConfig = (config: SupervisionExecutionConfig): SupervisionExecutionConfig => {
    if (config.role !== undefined) return config;
    const matches = entries.filter((entry) => legacyPairAllowlistEntryMatches(entry, config));
    if (matches.length === 0) return config;
    const roles = new Set(matches.map((entry) => (entry.role === 'executor' || entry.role === 'auditor' ? entry.role : 'both')));
    const role = roles.size === 1 ? [...roles][0]! : 'both';
    return role === 'both' ? config : { ...config, role };
  };
  return {
    ...pools,
    primaryDevelopmentPool: { ...pools.primaryDevelopmentPool, configs: pools.primaryDevelopmentPool.configs.map(foldConfig) },
    economyTaskPool: { ...pools.economyTaskPool, configs: pools.economyTaskPool.configs.map(foldConfig) },
  };
}

export type SupervisionExecutionEligibilityReason = 'eligible' | 'pool_unconfigured' | 'unselected_config' | 'excluded_session' | 'excluded_model' | 'unknown_model' | 'identity_mismatch' | 'economy_policy_required';

/**
 * The single observed-identity gate.
 *
 * Both the binding evaluator and the reuse planner call this, so a session can
 * never be reused on a weaker check than it was bound on. Fail-closed: every
 * branch returns a reason, and a missing field is a mismatch rather than a
 * skipped comparison.
 */
export function evaluateSupervisionObservedIdentity(input: {
  config: SupervisionExecutionConfig;
  actual: Partial<SupervisionObservedExecutionIdentity>;
  pool: SupervisionExecutionPoolKind;
  excludedSessionNames?: readonly string[];
}): { ok: true } | { ok: false; reason: SupervisionExecutionEligibilityReason } {
  // A missing observed sessionName is not "not excluded" -- it is no identity at
  // all. Previously an absent name reached `excluded.includes('')`, which is
  // false, so it sailed past this gate and was never required anywhere after.
  const observedSessionName = input.actual.sessionName?.trim() ?? '';
  if (!observedSessionName) return { ok: false, reason: 'identity_mismatch' };
  const excluded = input.excludedSessionNames ?? SUPERVISION_DEFAULT_EXCLUDED_DEVELOPMENT_SESSIONS;
  if (excluded.includes(observedSessionName)) return { ok: false, reason: 'excluded_session' };
  if (!input.actual.model) return { ok: false, reason: 'unknown_model' };
  // Checked against the ACTUAL model, never the selected one: a config naming an
  // allowed model cannot launder a session actually running an excluded one.
  if (input.pool === 'primary' && isExcludedDevelopmentModel(input.actual.model)) {
    return { ok: false, reason: 'excluded_model' };
  }
  if (!input.actual.sessionInstanceId || !input.actual.runtimeEpoch || !input.actual.agentType
    || !input.actual.providerFamily || !input.actual.runtimeType) {
    return { ok: false, reason: 'identity_mismatch' };
  }
  // Compare in the canonical namespace: explicit IDs match strictly while
  // canonical Claude shorthands (`sonnet`, `haiku`, `fable`, `opus[1M]`) match
  // observed versioned IDs in the same family.
  const canonicalConfig = normalizeSupervisionExecutionConfig(input.config);
  if (!canonicalConfig) return { ok: false, reason: 'identity_mismatch' };
  const observedPreset = input.actual.ccPresetId === undefined ? undefined : text(input.actual.ccPresetId);
  const observedBackend = normalizeSharedContextRuntimeBackend(input.actual.agentType);
  if (input.actual.ccPresetId !== undefined
    && (!observedPreset || !observedBackend || !doesSharedContextBackendSupportPresets(observedBackend))) {
    return { ok: false, reason: 'identity_mismatch' };
  }
  if (canonicalConfig.agentType !== input.actual.agentType
    || canonicalConfig.providerFamily !== input.actual.providerFamily
    || canonicalConfig.runtimeType !== input.actual.runtimeType
    || !supervisionExecutionModelMatches(input.actual.agentType, canonicalConfig.model, input.actual.model)
    || canonicalConfig.ccPresetId !== observedPreset) {
    return { ok: false, reason: 'identity_mismatch' };
  }
  return { ok: true };
}

export function evaluateSupervisionExecutionBinding(input: {
  pools: SupervisionExecutionPoolsConfig;
  pool: SupervisionExecutionPoolKind;
  actual: Partial<SupervisionObservedExecutionIdentity>;
  requestedCapabilityId?: string;
  economyPolicy?: SupervisionEconomyTaskPolicy;
  /** Observed config policy. Defaults to empty; model policy does the work. */
  excludedSessionNames?: readonly string[];
}): { ok: true; requested: SupervisionExecutionConfig } | { ok: false; reason: SupervisionExecutionEligibilityReason } {
  if (input.pools.state !== 'configured') return { ok: false, reason: 'pool_unconfigured' };
  if (input.pool === 'economy' && !input.economyPolicy) return { ok: false, reason: 'economy_policy_required' };
  const pool = input.pool === 'primary' ? input.pools.primaryDevelopmentPool : input.pools.economyTaskPool;
  const requested = pool.configs.find((config) => config.capabilityId === input.requestedCapabilityId)
    ?? (!input.requestedCapabilityId ? pool.configs.find((config) => config.agentType === input.actual.agentType
      && config.providerFamily === input.actual.providerFamily && config.runtimeType === input.actual.runtimeType
      && supervisionExecutionModelMatches(input.actual.agentType ?? config.agentType, config.model, input.actual.model ?? '')
      && config.ccPresetId === input.actual.ccPresetId) : undefined);
  // Order matters: a caller naming a capability that is not in the pool gets
  // `unselected_config`, which must not be masked by an identity reason.
  const preCheck = evaluateSupervisionObservedIdentity({
    config: requested ?? { capabilityId: '', agentType: '', providerFamily: '', runtimeType: 'process', model: '' } as SupervisionExecutionConfig,
    actual: input.actual, pool: input.pool, excludedSessionNames: input.excludedSessionNames,
  });
  if (!preCheck.ok && preCheck.reason !== 'identity_mismatch') return preCheck;
  if (!requested) return { ok: false, reason: 'unselected_config' };
  if (!preCheck.ok) return preCheck;
  return { ok: true, requested };
}

/**
 * AUDIT ROUTING IS NOT A DAEMON DECISION.
 *
 * A `selectSupervisionAuditRoute()` helper used to live here and pick a
 * cross-vendor auditor. It is removed deliberately: the Supervisor Brain
 * chooses who audits and how to cross vendor, and the daemon must never select
 * a target, vendor or model. The daemon's whole role is to validate, persist
 * and deliver the exact route the Brain supplied, and to wake the Brain when
 * one is absent -- never to synthesise one, and never under another name.
 *
 * `SupervisionAuditRoutingReason` intentionally REMAINS: the Brain states the
 * reason it chose, and the registry persists that statement verbatim.
 */

export function mayFinalizeEconomyAssignment(input: { pool?: SupervisionExecutionPoolKind; primaryReviewPassed: boolean; crossVendorAuditPassed: boolean }): boolean {
  return input.pool !== 'economy' || (input.primaryReviewPassed && input.crossVendorAuditPassed);
}

export interface SupervisionExecutionCapacityCandidate {
  config: SupervisionExecutionConfig;
  actual?: SupervisionObservedExecutionIdentity;
  available: boolean;
  limited: boolean;
  staleRuntime: boolean;
}

export interface SupervisionExecutionSpawnRequest {
  idempotencyKey: string;
  pool: SupervisionExecutionPoolKind;
  selectedConfig: SupervisionExecutionConfig;
  parentSessionName: string;
  parentRunId: string;
  parentStage: string;
  leaseExpiresAt: number;
}

export type SupervisionExecutionCapacityPlan =
  | { action: 'reuse'; candidate: SupervisionExecutionCapacityCandidate }
  | { action: 'spawn'; request: SupervisionExecutionSpawnRequest; idempotentReplay: boolean }
  | { action: 'blocked'; reason: 'pool_exhausted' | 'max_concurrency' | 'max_spawned' | 'audit_headroom' | 'no_selected_config' };

export function planSupervisionExecutionCapacity(input: {
  pool: SupervisionExecutionPoolKind;
  definition: SupervisionExecutionPoolDefinition;
  candidates: readonly SupervisionExecutionCapacityCandidate[];
  activeAssignments: number;
  activeSpawned: number;
  providerCapacity: Readonly<Record<string, { total: number; inUse: number }>>;
  parentSessionName: string;
  parentRunId: string;
  parentStage: string;
  idempotencyKey: string;
  now: number;
  existingSpawnRequest?: SupervisionExecutionSpawnRequest;
  /** Observed config policy, threaded through to the reuse identity gate. */
  excludedSessionNames?: readonly string[];
}): SupervisionExecutionCapacityPlan {
  // Reuse binds to the CANONICAL config from the pool definition, looked up by
  // capabilityId -- never to `candidate.config`, which the caller supplies.
  //
  // Two separate holes closed here. First, reuse used to accept any candidate
  // that merely HAD an `actual`, so a slot selected as Codex/gpt-5.6 could be
  // reused while the session really ran Claude/qwen3.8-27b. Second, validating
  // `actual` against `candidate.config` let a caller launder a selected
  // capabilityId onto an otherwise foreign config object and have the identity
  // gate cheerfully compare the actual against that attacker-chosen contract.
  const canonicalByCapability = new Map(
    input.definition.configs.map((config) => [config.capabilityId, config] as const),
  );
  const reusable = input.candidates.find((candidate) => {
    const canonical = canonicalByCapability.get(candidate.config.capabilityId);
    if (!canonical) return false;
    if (!candidate.actual || !candidate.available || candidate.limited || candidate.staleRuntime) return false;
    return evaluateSupervisionObservedIdentity({
      config: canonical, actual: candidate.actual, pool: input.pool,
      excludedSessionNames: input.excludedSessionNames,
    }).ok;
  });
  if (reusable) return { action: 'reuse', candidate: reusable };
  if (input.existingSpawnRequest?.idempotencyKey === input.idempotencyKey) {
    return { action: 'spawn', request: input.existingSpawnRequest, idempotentReplay: true };
  }
  if (input.definition.configs.length === 0) return { action: 'blocked', reason: 'no_selected_config' };
  if (input.activeAssignments >= input.definition.controls.maxConcurrency) return { action: 'blocked', reason: 'max_concurrency' };
  if (input.activeSpawned >= input.definition.controls.maxSpawned) return { action: 'blocked', reason: 'max_spawned' };
  const selectedConfig = input.definition.configs.find((config) => {
    const capacity = input.providerCapacity[config.providerFamily];
    return capacity && capacity.total - capacity.inUse > input.definition.controls.auditHeadroomPerProviderFamily;
  });
  if (!selectedConfig) return { action: 'blocked', reason: 'audit_headroom' };
  return {
    action: 'spawn',
    idempotentReplay: false,
    request: {
      idempotencyKey: input.idempotencyKey,
      pool: input.pool,
      selectedConfig,
      parentSessionName: input.parentSessionName,
      parentRunId: input.parentRunId,
      parentStage: input.parentStage,
      leaseExpiresAt: input.now + input.definition.controls.leaseMs,
    },
  };
}

export const MODEL_TIERS = ['flagship', 'secondary', 'economy'] as const;
export type ModelTier = typeof MODEL_TIERS[number];

export interface LearnedModelTierRecord {
  provider: string;
  model: string;
  tier: ModelTier;
  source?: string;
  notes?: string;
  updatedAt: number;
}

export type ExecutionPoolSdkCatalogSource = 'live_catalog' | 'session_observed' | 'static_fallback';

export interface ExecutionPoolSdkSummary {
  provider: string;
  providerFamily: string;
  loggedIn: boolean;
  models: string[];
  tiers: { flagship?: string; secondary?: string; economy?: string };
  unknownModels: string[];
  source: ExecutionPoolSdkCatalogSource;
}

export interface ExecutionPoolRecommendationPresetEntry {
  provider: string;
  model: string;
  role: SupervisionExecutionPoolRole;
  enabled: boolean;
}

export interface ExecutionPoolRecommendationPreset {
  id: string;
  recommended: boolean;
  label: string;
  description: string;
  primaryEntries: ExecutionPoolRecommendationPresetEntry[];
  economyEntries: ExecutionPoolRecommendationPresetEntry[];
  autoPairingEnabled: boolean;
  auditByDefault: boolean;
  brainModelHint?: string;
  needsModelResearch?: boolean;
}

export interface ExecutionPoolRecommendationsResult {
  currentBrain: {
    provider: string;
    providerFamily: string;
    model?: string;
    isEconomy?: boolean;
  };
  availableSdks: ExecutionPoolSdkSummary[];
  unknownModels: Array<{ provider: string; model: string }>;
  needsModelResearch: boolean;
  recommendedPresets: ExecutionPoolRecommendationPreset[];
  customAllowed: true;
  brainModelHint?: string;
}

const PROVIDER_KNOWLEDGE_ALIASES: Readonly<Record<string, string>> = {
  agy: 'agy-sdk',
  'agy-sdk': 'agy-sdk',
  google: 'agy-sdk',
  codex: 'codex-sdk',
  'codex-sdk': 'codex-sdk',
  openai: 'codex-sdk',
  'claude-code': 'claude-code-sdk',
  'claude-code-sdk': 'claude-code-sdk',
  'claude-code-cli-sdk': 'claude-code-sdk',
  anthropic: 'claude-code-sdk',
  grok: 'grok-sdk',
  'grok-sdk': 'grok-sdk',
  xai: 'grok-sdk',
  copilot: 'copilot-sdk',
  'copilot-sdk': 'copilot-sdk',
  github: 'copilot-sdk',
  kimi: 'kimi-sdk',
  'kimi-sdk': 'kimi-sdk',
  moonshot: 'kimi-sdk',
  qwen: 'qwen',
  alibaba: 'qwen',
  deepseek: 'deepseek-harness',
  'deepseek-harness': 'deepseek-harness',
  muse: 'muse-code-sdk',
  'muse-code-sdk': 'muse-code-sdk',
  opencode: 'opencode-sdk',
  'opencode-sdk': 'opencode-sdk',
};

export function normalizeModelTierKnowledgeProvider(provider: string): string {
  const lower = provider.trim().toLowerCase();
  return PROVIDER_KNOWLEDGE_ALIASES[lower] ?? lower;
}

function parseModelVersionParts(modelId: string): number[] {
  const scrubbed = modelId
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, '')
    .replace(/-\d{8}\b/g, '')
    .replace(/\b\d+b\b/g, '');
  const nums: number[] = [];
  for (const match of scrubbed.matchAll(/(\d+(?:\.\d+)*)/g)) {
    for (const part of match[1]!.split('.')) {
      const n = Number(part);
      if (Number.isFinite(n)) nums.push(n);
    }
  }
  return nums.length > 0 ? nums : [0];
}

function compareVersionPartsDesc(a: readonly number[], b: readonly number[]): number {
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function modelBrandPrefix(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const dash = lower.indexOf('-');
  return dash > 0 ? lower.slice(0, dash) : lower;
}

function hasModelToken(base: string, token: string): boolean {
  return new RegExp(`(?:^|[-_./\\s])${token}(?:$|[-_./\\s\\d])`, 'i').test(base);
}

function extractEffortWeight(lower: string): number {
  const clean = lower.replace(/\[[^\]]*\]$/g, '');
  if (/(?:^|-)high$/i.test(clean)) return 4;
  if (/(?:^|-)xhigh$/i.test(clean)) return 3;
  if (/(?:^|-)medium$/i.test(clean)) return 2;
  if (/(?:^|-)low$/i.test(clean)) return 1;
  return 2;
}

function stripEffortAndContextSuffixes(lower: string): string {
  let prev = lower.trim().replace(/\[[^\]]*\]$/g, '');
  while (true) {
    const next = prev.replace(/-(?:xhigh|high|medium|low|free)$/i, '');
    if (next === prev) return next;
    prev = next;
  }
}

/** Models reserved for orchestration/planning routers rather than pair execution or audit. */
export function isExcludedNonWorkerModel(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return false;
  const base = stripEffortAndContextSuffixes(lower);
  return hasModelToken(base, 'orchestrator') || hasModelToken(lower, 'orchestrator');
}

function computeNativeProviderAffinity(providerFamily: string, lowerModel: string): number {
  if (providerFamily === 'google') {
    return lowerModel.startsWith('gemini') ? 2 : 1;
  }
  if (providerFamily === 'openai') {
    return /^(?:gpt-\d|o\d|codex)/.test(lowerModel) ? 2 : 1;
  }
  if (providerFamily === 'anthropic') {
    return lowerModel.includes('claude') || /^(?:fable|mythos|opus|sonnet|haiku)(?:$|\[)/.test(lowerModel) ? 2 : 1;
  }
  return 2;
}

interface ClassifiedModelCandidate {
  model: string;
  tier: ModelTier;
  origin: 'learned' | 'heuristic';
  nativeAffinity: number;
  version: number[];
  subRank: number;
  effortWeight: number;
  index: number;
}

function classifyHeuristicTier(
  providerFamily: string,
  modelId: string,
): { tier: ModelTier; subRank: number } | null {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return null;
  if (isExcludedNonWorkerModel(lower)) return null;
  const cleanLower = lower.replace(/\[[^\]]*\]$/g, '');
  const base = stripEffortAndContextSuffixes(cleanLower);
  if (!base) return null;

  // 1. Economy tier tokens
  if (
    hasModelToken(base, 'haiku')
    || hasModelToken(base, 'flash')
    || hasModelToken(base, 'luna')
    || hasModelToken(base, 'terra')
    || hasModelToken(base, 'mini')
    || hasModelToken(base, 'nano')
    || hasModelToken(base, 'lite')
    || hasModelToken(base, 'spark')
    || hasModelToken(base, 'fast')
    || (hasModelToken(base, 'hydrogen') && /(?:^|-)low$/i.test(cleanLower))
  ) {
    return { tier: 'economy', subRank: 2 };
  }
  if (base.includes('gemini') && hasModelToken(base, 'argon')) {
    return { tier: 'economy', subRank: 1 };
  }
  if (hasModelToken(base, '27b')) {
    return { tier: 'economy', subRank: 1 };
  }

  // 2. Secondary tier tokens
  if (
    hasModelToken(base, 'sonnet')
    || hasModelToken(base, 'sol')
    || hasModelToken(base, 'hydrogen')
    || hasModelToken(base, 'standard')
  ) {
    return { tier: 'secondary', subRank: 2 };
  }
  if (hasModelToken(base, 'carbon')) {
    return { tier: 'secondary', subRank: 1 };
  }
  if (base.startsWith('muse-wonder') && !base.includes('full')) {
    return { tier: 'secondary', subRank: 1 };
  }
  if (base.startsWith('qwen') && (hasModelToken(base, 'plus') || base.includes('coder-next'))) {
    return { tier: 'secondary', subRank: 1 };
  }

  // 3. Flagship tier tokens
  if (hasModelToken(base, 'fable') || hasModelToken(base, 'mythos') || hasModelToken(base, 'neon')) {
    return { tier: 'flagship', subRank: 3 };
  }
  if (
    hasModelToken(base, 'opus')
    || hasModelToken(base, 'astra')
    || hasModelToken(base, 'helium')
    || hasModelToken(base, 'ultra')
    || hasModelToken(base, 'max')
    || hasModelToken(base, 'heavy')
    || hasModelToken(base, 'reasoner')
    || base.includes('wonder-full')
  ) {
    return { tier: 'flagship', subRank: 2 };
  }
  if (hasModelToken(base, 'pro') && (
    providerFamily === 'google'
    || providerFamily === 'openai'
    || providerFamily === 'deepseek'
    || providerFamily === 'alibaba'
    || providerFamily === 'xai'
    || base.startsWith('gemini')
    || base.startsWith('deepseek')
    || base.startsWith('gpt')
    || base.startsWith('grok')
    || base.startsWith('qwen')
  )) {
    return { tier: 'flagship', subRank: 1 };
  }
  if (/^gpt-\d+(?:\.\d+)*(?:-codex)?$/i.test(base) || base === 'coder-model') {
    return { tier: 'flagship', subRank: 1 };
  }

  // Anything unrecognized MUST be reported in unknownModels rather than guessed.
  return null;
}

function compareClassifiedCandidates(a: ClassifiedModelCandidate, b: ClassifiedModelCandidate): number {
  if (a.nativeAffinity !== b.nativeAffinity) return b.nativeAffinity - a.nativeAffinity;
  const versionDiff = compareVersionPartsDesc(a.version, b.version);
  if (versionDiff !== 0) return versionDiff;
  if (a.origin !== b.origin) return a.origin === 'learned' ? -1 : 1;
  if (a.subRank !== b.subRank) return b.subRank - a.subRank;
  if (a.effortWeight !== b.effortWeight) return b.effortWeight - a.effortWeight;
  return a.index - b.index;
}

const USER_EXPLICIT_LEARNED_SOURCES = new Set(['user', 'user_override', 'manual', 'explicit']);

function isExplicitUserLearnedOverride(record: LearnedModelTierRecord | undefined): boolean {
  if (!record) return false;
  const source = record.source?.trim().toLowerCase();
  return Boolean(source && USER_EXPLICIT_LEARNED_SOURCES.has(source));
}

function buildProviderLearnedKnowledgeMap(
  provider: string,
  learnedKnowledge: readonly LearnedModelTierRecord[],
): Map<string, LearnedModelTierRecord> {
  const normalizedProvider = normalizeModelTierKnowledgeProvider(provider);
  const learnedMap = new Map<string, LearnedModelTierRecord>();
  for (const record of learnedKnowledge) {
    const recProvider = normalizeModelTierKnowledgeProvider(record.provider);
    if (recProvider !== normalizedProvider && record.provider.trim().toLowerCase() !== provider.trim().toLowerCase()) {
      continue;
    }
    const key = record.model.trim().toLowerCase();
    if (!key) continue;
    const prev = learnedMap.get(key);
    if (!prev || record.updatedAt >= prev.updatedAt) {
      learnedMap.set(key, record);
    }
  }
  return learnedMap;
}

function isPermittedWorkerTierModel(
  model: string | undefined,
  learnedMap: ReadonlyMap<string, LearnedModelTierRecord>,
): model is string {
  if (!model) return false;
  if (!isExcludedNonWorkerModel(model)) return true;
  return isExplicitUserLearnedOverride(learnedMap.get(model.trim().toLowerCase()));
}

function sanitizeSdkTiersForRecommendations(
  sdk: ExecutionPoolSdkSummary,
  learnedKnowledge: readonly LearnedModelTierRecord[],
): ExecutionPoolSdkSummary {
  const learnedMap = buildProviderLearnedKnowledgeMap(sdk.provider, learnedKnowledge);
  const flagship = isPermittedWorkerTierModel(sdk.tiers.flagship, learnedMap) ? sdk.tiers.flagship : undefined;
  const secondary = isPermittedWorkerTierModel(sdk.tiers.secondary, learnedMap) ? sdk.tiers.secondary : undefined;
  const economy = isPermittedWorkerTierModel(sdk.tiers.economy, learnedMap) ? sdk.tiers.economy : undefined;
  if (flagship === sdk.tiers.flagship && secondary === sdk.tiers.secondary && economy === sdk.tiers.economy) {
    return sdk;
  }
  return {
    ...sdk,
    tiers: {
      ...(flagship ? { flagship } : {}),
      ...(secondary ? { secondary } : {}),
      ...(economy ? { economy } : {}),
    },
  };
}

/**
 * Dynamically classify an SDK's live models into flagship / secondary / economy tiers
 * without hardcoding fixed model lists.
 *
 * Priority:
 * 1. `learnedKnowledge` entries (persisted from web research / user feedback; non-worker orchestrator
 *    models require an explicit user override source and ignore automated web/legacy records)
 * 2. Generic version-aware family/tier heuristics (works for future versions like gpt-8-sol, claude-fable-6)
 * 3. Any model matching neither is returned verbatim in `unknownModels` (never dropped or guessed).
 */
export function classifySdkModelTiers(
  provider: string,
  liveModels: readonly string[],
  learnedKnowledge: readonly LearnedModelTierRecord[] = [],
): {
  models: string[];
  tiers: { flagship?: string; secondary?: string; economy?: string };
  unknownModels: string[];
} {
  const models: string[] = [];
  const seen = new Set<string>();
  for (const raw of liveModels) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    models.push(trimmed);
  }

  const providerFamily = resolvePeerAuditProviderFamily({ agentType: provider, providerId: provider });
  const learnedMap = buildProviderLearnedKnowledgeMap(provider, learnedKnowledge);

  const buckets: Record<ModelTier, ClassifiedModelCandidate[]> = {
    flagship: [],
    secondary: [],
    economy: [],
  };
  const unknownModels: string[] = [];

  for (let i = 0; i < models.length; i += 1) {
    const model = models[i]!;
    const lower = model.toLowerCase();
    const learned = learnedMap.get(lower);
    const nativeAffinity = computeNativeProviderAffinity(providerFamily, lower);
    const version = parseModelVersionParts(lower);
    const effortWeight = extractEffortWeight(lower);

    if (learned && (!isExcludedNonWorkerModel(model) || isExplicitUserLearnedOverride(learned))) {
      buckets[learned.tier].push({
        model,
        tier: learned.tier,
        origin: 'learned',
        nativeAffinity,
        version,
        subRank: 10,
        effortWeight,
        index: i,
      });
      continue;
    }

    if (isExcludedNonWorkerModel(model)) {
      continue;
    }

    const heuristic = classifyHeuristicTier(providerFamily, model);
    if (!heuristic) {
      unknownModels.push(model);
      continue;
    }
    buckets[heuristic.tier].push({
      model,
      tier: heuristic.tier,
      origin: 'heuristic',
      nativeAffinity,
      version,
      subRank: heuristic.subRank,
      effortWeight,
      index: i,
    });
  }

  for (const tier of MODEL_TIERS) {
    buckets[tier].sort(compareClassifiedCandidates);
  }

  const bestFlagship = buckets.flagship[0];
  const bestSecondary = buckets.secondary[0];
  const bestEconomy = buckets.economy[0];

  let flagship = bestFlagship?.model;
  let secondary = bestSecondary?.model;
  const economy = bestEconomy?.model;

  // In families like Codex where newer generations ship only `-sol` (e.g. gpt-7.5-sol)
  // without a separate higher-version flagship, promote the newest secondary model as flagship
  // instead of falling back to an older-generation base model (e.g. gpt-5.6).
  if (!flagship && secondary) {
    flagship = secondary;
  } else if (
    bestFlagship
    && bestSecondary
    && bestFlagship.origin !== 'learned'
    && modelBrandPrefix(bestFlagship.model) === modelBrandPrefix(bestSecondary.model)
    && compareVersionPartsDesc(bestSecondary.version, bestFlagship.version) < 0
  ) {
    flagship = bestSecondary.model;
  }

  if (!secondary && flagship) {
    secondary = flagship;
  }

  const tiers: { flagship?: string; secondary?: string; economy?: string } = {
    ...(flagship ? { flagship } : {}),
    ...(secondary ? { secondary } : {}),
    ...(economy ? { economy } : {}),
  };

  return { models, tiers, unknownModels };
}

export interface SelectLightestCompressionModelOptions {
  preferredModel?: string | null;
  defaultModel?: string | null;
  excludedModels?: Iterable<string>;
  modelCatalogSource?: 'live' | 'static-fallback';
  learnedKnowledge?: readonly LearnedModelTierRecord[];
}

const COMPRESSION_TIER_RANK: Record<ModelTier, number> = {
  economy: 0,
  secondary: 2,
  flagship: 3,
};

const HEAVY_UNKNOWN_MODEL_TOKEN_RE = /(?:^|[-_./\s])(?:pro|ultra|opus|xhigh|heavy|max|reasoner)(?:$|[-_./\s\d])/i;

function compressionEffortRank(lower: string): number {
  const clean = lower.replace(/\[[^\]]*\]$/g, '');
  if (/(?:^|-)low$/i.test(clean)) return 0;
  if (/(?:^|-)xhigh$/i.test(clean)) return 4;
  if (/(?:^|-)high$/i.test(clean)) return 3;
  if (/(?:^|-)medium$/i.test(clean)) return 2;
  return 1;
}

/**
 * Pick the lightest suitable model from a provider's live catalog for
 * background memory compression. Reuses the shared tier classifier and
 * excludes non-worker models (e.g. `orchestrator`) and `excludedModels`.
 *
 * Returns `undefined` when `liveModels` is empty or sourced from a static fallback.
 */
export function selectLightestCompressionModel(
  backend: string,
  liveModels: readonly string[],
  options?: SelectLightestCompressionModelOptions,
): string | undefined {
  if (options?.modelCatalogSource === 'static-fallback') {
    return undefined;
  }

  const excluded = new Set<string>();
  if (options?.excludedModels) {
    for (const raw of options.excludedModels) {
      const normalized = raw.trim().toLowerCase();
      if (normalized) excluded.add(normalized);
    }
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const raw of liveModels) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower) || excluded.has(lower) || isExcludedNonWorkerModel(trimmed)) continue;
    seen.add(lower);
    candidates.push(trimmed);
  }
  if (candidates.length === 0) return undefined;

  const preferred = options?.preferredModel?.trim().toLowerCase();
  if (preferred) {
    const preferredMatch = candidates.find((id) => id.toLowerCase() === preferred);
    if (preferredMatch) return preferredMatch;
  }

  const normalizedProvider = normalizeModelTierKnowledgeProvider(backend);
  const providerFamily = resolvePeerAuditProviderFamily({ agentType: backend, providerId: backend });
  // On agy-sdk, prefer Gemini models over Claude/other groups to preserve expensive quota.
  const pool = normalizedProvider === AGY_SDK_PROVIDER_ID
    ? (() => {
        const geminiModels = candidates.filter((id) => id.toLowerCase().includes('gemini'));
        return geminiModels.length > 0 ? geminiModels : candidates;
      })()
    : candidates;

  const learnedMap = buildProviderLearnedKnowledgeMap(backend, options?.learnedKnowledge ?? []);
  const defaultLower = options?.defaultModel?.trim().toLowerCase();

  const scored = pool.map((model, index) => {
    const lower = model.toLowerCase();
    const learned = learnedMap.get(lower);
    const heuristic = learned ? null : classifyHeuristicTier(providerFamily, model);
    let tierRank: number;
    let subRank: number;
    if (learned) {
      tierRank = COMPRESSION_TIER_RANK[learned.tier];
      subRank = 3;
    } else if (heuristic) {
      tierRank = COMPRESSION_TIER_RANK[heuristic.tier];
      subRank = heuristic.subRank;
    } else {
      const cleanLower = lower.replace(/\[[^\]]*\]$/g, '');
      tierRank = HEAVY_UNKNOWN_MODEL_TOKEN_RE.test(cleanLower) ? 3 : 1;
      subRank = 0;
    }
    return {
      model,
      tierRank,
      effortRank: compressionEffortRank(lower),
      nativeAffinity: computeNativeProviderAffinity(providerFamily, lower),
      subRank,
      version: parseModelVersionParts(lower),
      isDefault: defaultLower && lower === defaultLower ? 1 : 0,
      index,
    };
  });

  scored.sort((a, b) => {
    if (a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
    if (a.effortRank !== b.effortRank) return a.effortRank - b.effortRank;
    if (a.nativeAffinity !== b.nativeAffinity) return b.nativeAffinity - a.nativeAffinity;
    if (a.subRank !== b.subRank) return b.subRank - a.subRank;
    const versionDiff = compareVersionPartsDesc(a.version, b.version);
    if (versionDiff !== 0) return versionDiff;
    if (a.isDefault !== b.isDefault) return b.isDefault - a.isDefault;
    return a.index - b.index;
  });

  return scored[0]?.model;
}

function isModelEconomyTier(
  provider: string,
  model: string | undefined,
  summary: ExecutionPoolSdkSummary | undefined,
  learnedKnowledge: readonly LearnedModelTierRecord[],
): boolean {
  if (!model?.trim()) return false;
  const trimmed = model.trim();
  if (summary?.tiers.economy && summary.tiers.economy.toLowerCase() === trimmed.toLowerCase()) return true;
  if (isExcludedDevelopmentModel(trimmed)) return true;
  const check = classifySdkModelTiers(provider, [trimmed], learnedKnowledge);
  return check.tiers.economy === trimmed && !check.tiers.secondary && !check.tiers.flagship;
}

function sdkPreferenceScore(sdk: ExecutionPoolSdkSummary): number {
  let score = 0;
  if (sdk.source === 'live_catalog') score += 300;
  else if (sdk.source === 'session_observed') score += 200;
  else score += 100;
  if (sdk.tiers.secondary) score += 40;
  if (sdk.tiers.flagship) score += 20;
  if (sdk.provider === 'codex-sdk' || sdk.provider === 'agy-sdk' || sdk.provider === 'claude-code-sdk') score += 15;
  return score;
}

function isPreferredExecutorSdk(sdk: Pick<ExecutionPoolSdkSummary, 'provider' | 'providerFamily'>): boolean {
  return sdk.provider === AGY_SDK_PROVIDER_ID
    || sdk.providerFamily === 'google'
    || isClaudeCodeFamily(sdk.provider)
    || sdk.providerFamily === 'anthropic';
}

function isPreferredAuditorSdk(sdk: Pick<ExecutionPoolSdkSummary, 'provider' | 'providerFamily'>): boolean {
  return sdk.provider === 'codex-sdk'
    || isCodexFamily(sdk.provider)
    || sdk.providerFamily === 'openai';
}

function matchesBrainSdk(
  sdk: ExecutionPoolSdkSummary,
  brainProvider: string,
  normalizedBrainProvider: string,
  brainFamily: string,
): boolean {
  return sdk.provider === brainProvider
    || normalizeModelTierKnowledgeProvider(sdk.provider) === normalizedBrainProvider
    || sdk.providerFamily === brainFamily;
}

/**
 * Build execution pool preset recommendations from the current Brain SDK and all locally logged-in SDKs.
 * Prefers AGY / Claude as Executor and Codex as cross-vendor Auditor (falling back to Codex as Executor
 * only when neither AGY nor Claude is logged in with a primary-capable model), and automatically degrades
 * to same-vendor audit when only 1 SDK family is available.
 */
export function buildExecutionPoolRecommendations(input: {
  currentBrain: {
    provider: string;
    providerFamily?: string;
    model?: string;
  };
  availableSdks: readonly ExecutionPoolSdkSummary[];
  learnedKnowledge?: readonly LearnedModelTierRecord[];
}): ExecutionPoolRecommendationsResult {
  const learnedKnowledge = input.learnedKnowledge ?? [];
  const normalizedBrainProvider = normalizeModelTierKnowledgeProvider(input.currentBrain.provider);
  const brainFamily = input.currentBrain.providerFamily?.trim()
    || resolvePeerAuditProviderFamily({ agentType: input.currentBrain.provider, providerId: input.currentBrain.provider });

  const sanitizedAvailableSdks = input.availableSdks.map((sdk) => sanitizeSdkTiersForRecommendations(sdk, learnedKnowledge));
  const loggedInSdks = sanitizedAvailableSdks.filter((sdk) => sdk.loggedIn);
  const brainSdk = sanitizedAvailableSdks.find(
    (sdk) => sdk.provider === input.currentBrain.provider || normalizeModelTierKnowledgeProvider(sdk.provider) === normalizedBrainProvider,
  ) ?? loggedInSdks.find((sdk) => sdk.providerFamily === brainFamily);

  const currentBrainSummary: ExecutionPoolSdkSummary = brainSdk ?? {
    provider: input.currentBrain.provider,
    providerFamily: brainFamily,
    loggedIn: true,
    models: input.currentBrain.model ? [input.currentBrain.model] : [],
    tiers: input.currentBrain.model ? { secondary: input.currentBrain.model, flagship: input.currentBrain.model } : {},
    unknownModels: [],
    source: 'session_observed',
  };

  const unknownModels: Array<{ provider: string; model: string }> = [];
  for (const sdk of input.availableSdks) {
    if (!sdk.loggedIn && sdk.provider !== currentBrainSummary.provider) continue;
    for (const model of sdk.unknownModels) {
      unknownModels.push({ provider: sdk.provider, model });
    }
  }
  const needsModelResearch = unknownModels.length > 0;

  const isEconomy = isModelEconomyTier(currentBrainSummary.provider, input.currentBrain.model, currentBrainSummary, learnedKnowledge);
  const recommendedBrainModel = currentBrainSummary.tiers.flagship ?? currentBrainSummary.tiers.secondary;
  const brainModelHint = isEconomy && recommendedBrainModel && recommendedBrainModel !== input.currentBrain.model
    ? `Current Brain model (${input.currentBrain.model}) is economy-tier; consider switching Brain to ${recommendedBrainModel} for stronger planning and supervision.`
    : undefined;

  const executorCandidates = loggedInSdks
    .filter((sdk) => Boolean(sdk.tiers.secondary || sdk.tiers.flagship))
    .sort((a, b) => {
      const aPreferred = isPreferredExecutorSdk(a) ? 1 : 0;
      const bPreferred = isPreferredExecutorSdk(b) ? 1 : 0;
      if (aPreferred !== bPreferred) return bPreferred - aPreferred;
      const aBrain = matchesBrainSdk(a, input.currentBrain.provider, normalizedBrainProvider, brainFamily) ? 1 : 0;
      const bBrain = matchesBrainSdk(b, input.currentBrain.provider, normalizedBrainProvider, brainFamily) ? 1 : 0;
      if (aBrain !== bBrain) return bBrain - aBrain;
      return sdkPreferenceScore(b) - sdkPreferenceScore(a);
    });
  const primarySdk: ExecutionPoolSdkSummary = executorCandidates[0] ?? currentBrainSummary;

  const crossVendorCandidates = loggedInSdks
    .filter((sdk) => sdk.providerFamily !== primarySdk.providerFamily && Boolean(sdk.tiers.secondary || sdk.tiers.flagship))
    .sort((a, b) => {
      const aPreferred = isPreferredAuditorSdk(a) ? 1 : 0;
      const bPreferred = isPreferredAuditorSdk(b) ? 1 : 0;
      if (aPreferred !== bPreferred) return bPreferred - aPreferred;
      return sdkPreferenceScore(b) - sdkPreferenceScore(a);
    });

  const primaryExecModel = primarySdk.tiers.secondary ?? primarySdk.tiers.flagship;
  const primaryFlagModel = primarySdk.tiers.flagship ?? primarySdk.tiers.secondary;
  const economySdk = primarySdk.tiers.economy
    ? primarySdk
    : crossVendorCandidates.find((sdk) => Boolean(sdk.tiers.economy))
      ?? (currentBrainSummary.tiers.economy ? currentBrainSummary : undefined);
  const economyEntries: ExecutionPoolRecommendationPresetEntry[] = economySdk?.tiers.economy
    ? [{ provider: economySdk.provider, model: economySdk.tiers.economy, role: 'both', enabled: true }]
    : [];

  const recommendedPresets: ExecutionPoolRecommendationPreset[] = [];
  if (primaryExecModel) {
    if (crossVendorCandidates.length > 0) {
      const crossSdk = crossVendorCandidates[0]!;
      const crossSecModel = crossSdk.tiers.secondary ?? crossSdk.tiers.flagship!;
      const crossFlagModel = crossSdk.tiers.flagship ?? crossSecModel;

      recommendedPresets.push({
        id: 'balanced_cross_vendor',
        recommended: true,
        label: `Balanced Cross-SDK (${primarySdk.provider} ${primaryExecModel} + ${crossSdk.provider} ${crossSecModel})`,
        description: `Execute with ${primarySdk.provider} (${primaryExecModel}), cross-vendor audit with ${crossSdk.provider} (${crossSecModel}), and route routine tasks to economy tier.`,
        primaryEntries: [
          { provider: primarySdk.provider, model: primaryExecModel, role: 'executor', enabled: true },
          { provider: crossSdk.provider, model: crossSecModel, role: 'auditor', enabled: true },
        ],
        economyEntries,
        autoPairingEnabled: true,
        auditByDefault: true,
        ...(brainModelHint ? { brainModelHint } : {}),
        ...(needsModelResearch ? { needsModelResearch: true } : {}),
      });

      if (crossFlagModel !== crossSecModel) {
        recommendedPresets.push({
          id: 'strong_cross_vendor_audit',
          recommended: false,
          label: `Strong Cross-SDK Audit (${primarySdk.provider} ${primaryExecModel} + ${crossSdk.provider} ${crossFlagModel})`,
          description: `Execute with ${primarySdk.provider} (${primaryExecModel}) and use flagship ${crossSdk.provider} (${crossFlagModel}) for stricter independent audit.`,
          primaryEntries: [
            { provider: primarySdk.provider, model: primaryExecModel, role: 'executor', enabled: true },
            { provider: crossSdk.provider, model: crossFlagModel, role: 'auditor', enabled: true },
          ],
          economyEntries,
          autoPairingEnabled: true,
          auditByDefault: true,
          ...(brainModelHint ? { brainModelHint } : {}),
          ...(needsModelResearch ? { needsModelResearch: true } : {}),
        });
      }

      recommendedPresets.push({
        id: 'same_vendor_balanced',
        recommended: false,
        label: `Single-SDK Balanced (${primarySdk.provider} ${primaryExecModel})`,
        description: `Use ${primarySdk.provider} (${primaryExecModel}) for both execution and independent same-vendor audit sessions to save quota on other SDKs.`,
        primaryEntries: [
          { provider: primarySdk.provider, model: primaryExecModel, role: 'both', enabled: true },
        ],
        economyEntries,
        autoPairingEnabled: true,
        auditByDefault: true,
        ...(brainModelHint ? { brainModelHint } : {}),
        ...(needsModelResearch ? { needsModelResearch: true } : {}),
      });
    } else {
      recommendedPresets.push({
        id: 'same_vendor_balanced',
        recommended: true,
        label: `Same-Vendor Balanced (${primarySdk.provider} ${primaryExecModel})`,
        description: `Only ${primarySdk.provider} is logged in; automatically configured for same-vendor independent audit with ${primaryExecModel}.`,
        primaryEntries: [
          { provider: primarySdk.provider, model: primaryExecModel, role: 'both', enabled: true },
        ],
        economyEntries,
        autoPairingEnabled: true,
        auditByDefault: true,
        ...(brainModelHint ? { brainModelHint } : {}),
        ...(needsModelResearch ? { needsModelResearch: true } : {}),
      });

      if (primaryFlagModel && primaryFlagModel !== primaryExecModel) {
        recommendedPresets.push({
          id: 'same_vendor_strong_audit',
          recommended: false,
          label: `Same-Vendor Strong Audit (${primarySdk.provider} ${primaryExecModel} + ${primaryFlagModel})`,
          description: `Only ${primarySdk.provider} is logged in; execute with ${primaryExecModel} and audit with flagship ${primaryFlagModel}.`,
          primaryEntries: [
            { provider: primarySdk.provider, model: primaryExecModel, role: 'executor', enabled: true },
            { provider: primarySdk.provider, model: primaryFlagModel, role: 'auditor', enabled: true },
          ],
          economyEntries,
          autoPairingEnabled: true,
          auditByDefault: true,
          ...(brainModelHint ? { brainModelHint } : {}),
          ...(needsModelResearch ? { needsModelResearch: true } : {}),
        });
      }
    }
  }

  return {
    currentBrain: {
      provider: currentBrainSummary.provider,
      providerFamily: currentBrainSummary.providerFamily,
      ...(input.currentBrain.model ? { model: input.currentBrain.model } : {}),
      isEconomy,
    },
    availableSdks: sanitizedAvailableSdks,
    unknownModels,
    needsModelResearch,
    recommendedPresets,
    customAllowed: true,
    ...(brainModelHint ? { brainModelHint } : {}),
  };
}
