/**
 * SessionSettingsDialog — edit metadata and view cwd for main or sub sessions.
 */
import { isSessionAgentTypeSelectable } from './session-agent-options.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import { AUDIT_SEVERITY_LEVELS, normalizeAuditBlockingSeverities, type AuditSeverity } from '@shared/audit-convergence.js';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  patchSession,
  patchSubSession,
  switchExecutionPoolModels,
  type ExecutionPoolBatchSwitchApiResult,
  type SessionSupervisorDefaultsState,
} from '../api.js';
import {
  applyCompletedQuickSwitchesSince,
  applyCompletedQuickSwitchToPools,
  buildExecutionPoolQuickSwitchScopeKey,
  buildQuickSwitchTaskKey,
  enqueueScopedDefaultsSave,
  findInFlightQuickSwitch,
  getExecutionPoolQuickSwitchSnapshot,
  projectInFlightQuickSwitchesOntoPools,
  registerPendingConcurrentSave,
  startExecutionPoolQuickSwitch,
  updateInFlightQuickSwitchScope,
  useExecutionPoolQuickSwitchState,
  type InFlightQuickSwitch,
  type QuickSwitchFeedbackState,
} from '../execution-pool-quick-switch-store.js';
import { formatCodexPresetError } from './cc-preset-form.js';
import { useSupervisorDefaults } from '../hooks/useSupervisorDefaults.js';
import { formatTransportModelLabel, getStaticFallbackModels, readCachedTransportModels, supportsDynamicTransportModels, useTransportModels } from '../hooks/useTransportModels.js';
import type { WsClient } from '../ws-client.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE, SESSION_AGENT_TYPES, TRANSPORT_SESSION_AGENT_TYPES, getSessionRuntimeType, type SessionAgentType } from '@shared/agent-types.js';
import { CODEBUDDY_PROVIDER_IDS } from '@shared/codebuddy.js';
import { DOUBAO_CLI_PROVIDER_ID } from '@shared/doubao-cli.js';
import { HERMES_AGENT_PROVIDER_ID } from '@shared/hermes-agent.js';
import { TRAE_CLI_PROVIDER_ID } from '@shared/trae-cli.js';
import { AGY_DEFAULT_MODEL_ID, AGY_SDK_PROVIDER_ID, sanitizeAgyStartupModel } from '@shared/agy-agent.js';
import { DAEMON_USER_NOTICE_CODE } from '@shared/daemon-user-notices.js';
import { loadAgyModelPreference, saveAgyModelPreference } from '../agy-model-preference.js';
import { isDelegationReplyCapableAgentType } from '@shared/agent-delegation.js';
import type { SharedContextRuntimeBackend } from '@shared/context-types.js';
import {
  doesSharedContextBackendSupportPresets,
  normalizeSharedContextRuntimeBackend,
} from '@shared/shared-context-runtime-config.js';
import {
  buildTransportConfigWithSupervision,
  hasInvalidSessionSupervisionSnapshot,
  isSupportedSupervisionBackend,
  type SupervisionSupportedBackend,
  normalizeSupervisorDefaultConfig,
  readSupervisionSnapshotFromTransportConfig,
  resolveSupervisionAuditBlockingSeverities,
  DAEMON_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_DEFAULTS_SCOPE,
  SUPERVISION_MODE,
  type SessionSupervisionSnapshot,
  type SupervisionMode,
  type SupervisorDefaultsWritableScope,
} from '@shared/supervision-config.js';
import {
  EXECUTION_POOL_SWITCH_POOL_TARGETS,
  EXECUTION_POOL_SWITCH_ROLE_FILTERS,
  type ExecutionPoolSwitchPoolTarget,
  type ExecutionPoolSwitchRoleFilter,
} from '@shared/execution-pool-mcp.js';
import { TaskPairSettingsSection } from './TaskPairSettingsSection.js';
import { AdvisoryCouncilSettingsSection, type AdvisoryCouncilModelOption } from './AdvisoryCouncilSettingsSection.js';
import { getAdvisoryCouncilConfigFromSession } from '@shared/advisory-council.js';
import { CopyValueButton } from './CopyValueButton.js';
import {
  buildSupervisionExecutionCapabilityId,
  isExcludedDevelopmentModel,
  normalizeSupervisionExecutionModel,
  normalizeSupervisionExecutionPools,
  supervisionExecutionConfigRole,
  SUPERVISION_EXECUTION_POOL_ROLES,
  type SupervisionExecutionConfig,
  type SupervisionExecutionPoolKind,
  type SupervisionExecutionPoolRole,
  type SupervisionExecutionPoolsConfig,
} from '@shared/supervision-execution-pool.js';
import {
  PEER_AUDIT_UNKNOWN_IDENTITY,
  resolvePeerAuditNormalizedModelId,
  resolvePeerAuditProviderFamily,
} from '@shared/peer-audit.js';
import {
  type SessionSettingsOpenIntent,
} from '../session-settings-open-intent.js';
import { AGY_MODEL_IDS, CLAUDE_CODE_MODEL_IDS, CODEX_MODEL_IDS, CURSOR_HEADLESS_MODEL_IDS, DEFAULT_CLAUDE_CODE_MODEL_ID, mergeModelSuggestions } from '../../../src/shared/models/options.js';
import { getKnownQwenModelOptions } from '@shared/qwen-models.js';
import { SessionIdentityTabs } from './SessionIdentityTabs.js';
import { openMemoryCenterPanel, useMemoryCenterOpen } from './memory-center/memory-center-store.js';
import { useOverlayYielded } from './memory-center/overlay-yield-store.js';
import { useOrgUnitsModalState } from '../stores/org-units-modal-store.js';
import { useOrgUnitsSnapshot } from '../stores/org-units-store.js';
import { resolveSessionOrgUnitId } from '@shared/org-units.js';
import { hasStarterPromptSender, useHasStarterPromptSender } from '../stores/starter-sender-store.js';
import { dispatchSessionModelSwitch } from '../session-model-switch.js';
import { useNonDeveloperMode } from '../hooks/useNonDeveloperMode.js';

interface Props {
  serverId: string;
  /** Main session name (e.g. deck_myapp_brain) */
  sessionName: string;
  /** Sub-session ID — if set, patches sub_sessions table instead of sessions */
  subSessionId?: string;
  /** Current values */
  label: string;
  description: string;
  cwd: string;
  type: string;
  parentSession?: string | null;
  /** UI hint only; Server/daemon remain the authority for automatic mode. */
  canControlAutomaticSupervision?: boolean;
  transportConfig?: Record<string, unknown> | null;
  /** Minimal owner-authoritative mode projected to shared read-only clients. */
  supervisionMode?: SupervisionMode | null;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  activeModel?: string | null;
  requestedModel?: string | null;
  modelDisplay?: string | null;
  providerId?: string | null;
  projectKey?: string;
  orgProjectKey?: string;
  orgCanonicalProjectKey?: string;
  accountUserId?: string | null;
  sharedSession?: boolean;
  pairTaskId?: string;
  /**
   * Ordinary sub-sessions already loaded by the App's HTTP session APIs and
   * enriched by live session sync. Settings must render this list directly;
   * it must not start a second daemon candidate-list RPC just to populate UI.
   */
  peerAuditSessions?: readonly PeerAuditSettingsSession[];
  /** Opens the existing sub-session launcher for a new pool candidate. */
  onAddPoolSession?: (pool: SupervisionExecutionPoolKind) => void;
  /** Lowers this overlay only while the reused child launcher is open. */
  poolSessionDialogOpen?: boolean;
  openIntent?: SessionSettingsOpenIntent;
  /** Sends the guided identity setup prompt to the target main session after closing this dialog. */
  onGuidedIdentitySetup?: () => void;
  /** Pane key subscribed via starter-sender-store so guided setup tracks live connection & grant state. */
  guidedSetupPaneKey?: string | null;
  /** Production callers must select one independent settings surface. */
  surface: 'session' | 'supervision';
  /**
   * Optional WebSocket client. When supplied, the supervision dialog subscribes
   * to `cc.presets.list_response` and adds compatible third-party presets to
   * the shared runtime selector. When absent, built-in model selection remains
   * available and only the preset row is omitted.
   */
  ws?: WsClient | null;
  onClose: () => void;
  onSaved: (fields: { label?: string; description?: string; cwd?: string; type?: string; transportConfig?: Record<string, unknown> | null; requestedModel?: string | null; activeModel?: string | null; modelDisplay?: string | null }) => void;
}

export const SESSION_MODEL_CONFIRMATION_TIMEOUT_MS = 15_000;

export interface PeerAuditSettingsSession {
  sessionName: string;
  parentSession?: string | null;
  type: string;
  runtimeType?: 'process' | 'transport' | null;
  label?: string | null;
  state?: string | null;
  sessionInstanceId?: string | null;
  runtimeEpoch?: string | null;
  activeModel?: string | null;
  requestedModel?: string | null;
  modelDisplay?: string | null;
  providerId?: string | null;
  closedAt?: number | null;
  ccPresetId?: string | null;
  executionCloneKind?: string | null;
  parentRunId?: string | null;
  /** Server-filtered owner-group candidate projection for shared participants. */
  ownerCatalog?: true;
}

type SupervisionDraft = Partial<SessionSupervisionSnapshot> & {
  mode: SupervisionMode;
};

type SupervisionRuntimeDraft = {
  backend?: SharedContextRuntimeBackend;
  model?: string;
  preset?: string;
  timeoutMs?: number;
  promptVersion?: string;
  customInstructions?: string;
  maxAutoContinueStreak?: number;
  maxAutoContinueTotal?: number;
  backupBackend?: SharedContextRuntimeBackend;
  backupModel?: string;
  backupPreset?: string;
  executionPools?: SupervisionExecutionPoolsConfig;
};

function labelForBackend(t: (key: string, params?: Record<string, unknown>) => string, backend: SupervisionSupportedBackend): string {
  return t({
    'claude-code-sdk': 'session.agentType.claude_code_sdk',
    'codex-sdk': 'session.agentType.codex_sdk',
    'agy-sdk': 'session.agentType.agy_sdk',
    'opencode-sdk': 'session.agentType.opencode_sdk',
    openclaw: 'session.agentType.openclaw',
  }[backend]);
}

function labelForPoolAgentType(
  t: (key: string, params?: Record<string, unknown>) => string,
  agentType: string,
): string {
  return isSupportedSupervisionBackend(agentType)
    ? labelForBackend(t, agentType)
    : agentType;
}

function buildPoolConfig(backend: SharedContextRuntimeBackend, model: string): SupervisionExecutionConfig {
  const canonicalModel = normalizeSupervisionExecutionModel(backend, model);
  const runtimeType = getSessionRuntimeType(backend);
  const providerFamily = resolvePeerAuditProviderFamily({ agentType: backend });
  return {
    agentType: backend,
    providerFamily,
    runtimeType,
    model: canonicalModel,
    capabilityId: buildSupervisionExecutionCapabilityId({
      agentType: backend,
      providerFamily,
      runtimeType,
      model: canonicalModel,
    }),
  };
}

/**
 * Bootstrap only from the Brain itself, never from whatever sibling sessions
 * happen to be alive when Settings opens.  This keeps the pool a durable model
 * selection while making the common case immediately usable: the Brain's own
 * model is checked in the primary development/audit pool, and the user can add
 * more models (or explicitly move it to the economy pool) afterwards.
 */
function withBrainPrimaryPoolDefault(input: {
  pools: SupervisionExecutionPoolsConfig;
  brainAgentType: string;
  brainModel: string;
}): SupervisionExecutionPoolsConfig {
  if (input.pools.state === 'configured'
    || !isSupportedSupervisionBackend(input.brainAgentType)
    || !input.brainModel
    || input.brainModel === PEER_AUDIT_UNKNOWN_IDENTITY
    || isExcludedDevelopmentModel(input.brainModel)) {
    return input.pools;
  }
  const config = buildPoolConfig(input.brainAgentType, input.brainModel);
  return {
    ...input.pools,
    state: 'configured',
    primaryDevelopmentPool: {
      ...input.pools.primaryDevelopmentPool,
      configs: [config],
    },
  };
}

const SUPERVISION_POOL_OPEN_SESSION_STATES = new Set([
  'starting',
  'queued',
  'running',
  'idle',
]);

export interface SupervisionExecutionPoolCandidate {
  sessionNames: string[];
  labels: string[];
  matchingSessionCount: number;
  label: string;
  config: SupervisionExecutionConfig;
}

/**
 * Build pool choices only from live ordinary sub-sessions in the current
 * Brain group. Closed/history rows, execution-incompatible runtimes and
 * sessions without a concrete model all fail closed instead of becoming a
 * durable account authorization merely because their metadata exists.
 *
 * Provider quota/availability is deliberately rechecked by the daemon when a
 * task is dispatched. The settings projection owns only the narrower, stable
 * question: is this an open reply-capable session with an observed model that
 * can represent a supervision execution capability?
 */
export function buildSupervisionExecutionPoolCandidates(input: {
  sessionName: string;
  parentSession?: string | null;
  sessions: readonly PeerAuditSettingsSession[];
}): SupervisionExecutionPoolCandidate[] {
  const owningMainSession = input.parentSession?.trim() || input.sessionName;
  const seenSessionNames = new Set<string>();
  const candidatesByCapability = new Map<string, SupervisionExecutionPoolCandidate>();

  for (const session of input.sessions) {
    if (!session.sessionName.trim()
      || session.parentSession !== owningMainSession
      || session.closedAt != null
      || (session.ownerCatalog !== true && !SUPERVISION_POOL_OPEN_SESSION_STATES.has(session.state ?? ''))
      || !isSessionAgentTypeSelectable(session.type)
      || !isDelegationReplyCapableAgentType(session.type)
      || session.executionCloneKind != null
      || session.parentRunId != null
      || seenSessionNames.has(session.sessionName)) {
      continue;
    }
    const model = resolvePeerAuditNormalizedModelId({
      activeModel: session.activeModel,
      requestedModel: session.requestedModel,
      configuredModel: session.modelDisplay,
    });
    if (!model || model === PEER_AUDIT_UNKNOWN_IDENTITY) continue;
    const providerFamily = resolvePeerAuditProviderFamily({
      providerId: session.providerId,
      agentType: session.type,
    });
    if (!providerFamily || providerFamily === PEER_AUDIT_UNKNOWN_IDENTITY) continue;
    const runtimeType = session.runtimeType ?? getSessionRuntimeType(session.type);
    const canonicalModel = normalizeSupervisionExecutionModel(session.type, model);
    const ccPresetId = session.ccPresetId == null ? undefined : session.ccPresetId.trim();
    const backend = normalizeSharedContextRuntimeBackend(session.type);
    if (session.ccPresetId != null
      && (!ccPresetId || ccPresetId !== session.ccPresetId
        || !backend || !doesSharedContextBackendSupportPresets(backend))) continue;
    const config: SupervisionExecutionConfig = {
      agentType: session.type,
      providerFamily,
      runtimeType,
      model: canonicalModel,
      ...(ccPresetId ? { ccPresetId } : {}),
      capabilityId: buildSupervisionExecutionCapabilityId({
        agentType: session.type,
        providerFamily,
        runtimeType,
        model: canonicalModel,
        ...(ccPresetId ? { ccPresetId } : {}),
      }),
    };
    seenSessionNames.add(session.sessionName);
    const label = session.label?.trim() || session.sessionName;
    const existing = candidatesByCapability.get(config.capabilityId);
    if (existing) {
      existing.sessionNames.push(session.sessionName);
      existing.matchingSessionCount = existing.sessionNames.length;
      if (!existing.labels.includes(label)) existing.labels.push(label);
      continue;
    }
    candidatesByCapability.set(config.capabilityId, {
      sessionNames: [session.sessionName],
      labels: [label],
      matchingSessionCount: 1,
      label,
      config,
    });
  }

  const candidates = [...candidatesByCapability.values()];
  for (const candidate of candidates) {
    candidate.sessionNames.sort((left, right) => left.localeCompare(right));
    candidate.labels.sort((left, right) => left.localeCompare(right));
    candidate.label = candidate.labels.join(', ');
  }
  return candidates.sort((left, right) => left.label.localeCompare(right.label)
    || left.config.capabilityId.localeCompare(right.config.capabilityId));
}

function updateExecutionPoolSelection(
  pools: SupervisionExecutionPoolsConfig,
  pool: SupervisionExecutionPoolKind,
  config: SupervisionExecutionConfig,
  baselinePools?: SupervisionExecutionPoolsConfig | null,
): SupervisionExecutionPoolsConfig {
  const primary = pools.primaryDevelopmentPool.configs.filter((item) => item.capabilityId !== config.capabilityId);
  const economy = pools.economyTaskPool.configs.filter((item) => item.capabilityId !== config.capabilityId);
  const selectedPool = pool === 'primary' ? pools.primaryDevelopmentPool : pools.economyTaskPool;
  // Reusing an already configured capability must retain its role when it is
  // moved between pools or unchecked and re-checked. The capability id intentionally excludes role.
  const existingConfig = [...pools.primaryDevelopmentPool.configs, ...pools.economyTaskPool.configs]
    .find((item) => item.capabilityId === config.capabilityId);
  const baselineList = baselinePools
    ? (pool === 'primary' ? baselinePools.primaryDevelopmentPool.configs : baselinePools.economyTaskPool.configs)
    : [];
  const baselineIndex = baselineList.findIndex((item) => item.capabilityId === config.capabilityId);
  const baselineConfig = baselineIndex >= 0
    ? baselineList[baselineIndex]
    : baselinePools
      ? [...baselinePools.primaryDevelopmentPool.configs, ...baselinePools.economyTaskPool.configs]
          .find((item) => item.capabilityId === config.capabilityId)
      : undefined;
  const configToAdd = existingConfig ?? baselineConfig ?? config;
  if (!selectedPool.configs.some((item) => item.capabilityId === config.capabilityId)) {
    const target = pool === 'primary' ? primary : economy;
    if (baselineIndex >= 0) {
      // Restore relative position against baseline siblings still present in this pool.
      let insertAt = target.length;
      for (let i = 0; i < target.length; i += 1) {
        const siblingBaselineIndex = baselineList.findIndex((item) => item.capabilityId === target[i]!.capabilityId);
        if (siblingBaselineIndex > baselineIndex) {
          insertAt = i;
          break;
        }
      }
      target.splice(insertAt, 0, configToAdd);
    } else {
      target.push(configToAdd);
    }
  }
  return {
    ...pools,
    state: 'configured',
    primaryDevelopmentPool: { ...pools.primaryDevelopmentPool, configs: primary },
    economyTaskPool: { ...pools.economyTaskPool, configs: economy },
  };
}

function canonicalizeExecutionPoolConfig(config: SupervisionExecutionConfig): Record<string, unknown> {
  return {
    capabilityId: config.capabilityId,
    runtimeType: config.runtimeType,
    agentType: config.agentType,
    providerFamily: config.providerFamily,
    model: config.model,
    ...(config.ccPresetId !== undefined ? { ccPresetId: config.ccPresetId } : {}),
    role: supervisionExecutionConfigRole(config),
  };
}

function canonicalizeSupervisorDefaultsForCompare(draft: SupervisionRuntimeDraft): string {
  const pools = draft.executionPools;
  const canonical = {
    ...draft,
    ...(pools ? {
      executionPools: {
        ...pools,
        primaryDevelopmentPool: {
          ...pools.primaryDevelopmentPool,
          configs: pools.primaryDevelopmentPool.configs.map(canonicalizeExecutionPoolConfig),
        },
        economyTaskPool: {
          ...pools.economyTaskPool,
          configs: pools.economyTaskPool.configs.map(canonicalizeExecutionPoolConfig),
        },
      },
    } : {}),
  };
  return JSON.stringify(canonical);
}

/** Which pair role a pool entry may serve. Auditors currently pick from the primary pool. */
function updateExecutionPoolRole(
  pools: SupervisionExecutionPoolsConfig,
  capabilityId: string,
  role: SupervisionExecutionPoolRole,
): SupervisionExecutionPoolsConfig {
  const applyRole = (config: SupervisionExecutionConfig): SupervisionExecutionConfig => (
    config.capabilityId === capabilityId ? { ...config, role } : config
  );
  return {
    ...pools,
    primaryDevelopmentPool: { ...pools.primaryDevelopmentPool, configs: pools.primaryDevelopmentPool.configs.map(applyRole) },
    economyTaskPool: { ...pools.economyTaskPool, configs: pools.economyTaskPool.configs.map(applyRole) },
  };
}

function resolveStaticModelOptionsForAgentType(agentType: string): string[] {
  if (agentType === 'claude-code' || agentType === 'claude-code-sdk' || agentType === CLAUDE_CODE_CLI_SDK_AGENT_TYPE) {
    return [...CLAUDE_CODE_MODEL_IDS];
  }
  if (agentType === 'codex' || agentType === 'codex-sdk') {
    return [...CODEX_MODEL_IDS];
  }
  if (agentType === 'cursor-headless') {
    return [...CURSOR_HEADLESS_MODEL_IDS];
  }
  if (agentType === 'qwen') {
    return getKnownQwenModelOptions().map((entry) => entry.id);
  }
  if (agentType === 'muse-code-sdk') {
    return ['muse-spark-1.3', 'muse-spark', 'muse-wonder', 'muse-fast', 'wander'];
  }
  if (agentType === AGY_SDK_PROVIDER_ID) {
    return [...AGY_MODEL_IDS];
  }
  return getStaticFallbackModels(agentType)?.models.map((entry) => entry.id) ?? [];
}

function formatQuickSwitchFeedback(
  t: (key: string, params?: Record<string, unknown>) => string,
  feedback: QuickSwitchFeedbackState,
): { text: string; isError: boolean } {
  if (feedback.status === 'switching') {
    return {
      text: t('session.supervision.quickSwitchInProgress', { model: feedback.toModel }),
      isError: false,
    };
  }
  if (feedback.status === 'error') {
    return {
      text: feedback.message,
      isError: true,
    };
  }
  const results = feedback.result.sessionResults ?? [];
  const switched = results.filter((row) => row.status === 'switched' || row.status === 'pending').length;
  const skippedTotal = results.filter((row) => row.status === 'skipped').length;
  const skippedBusy = results.filter((row) => row.status === 'skipped' && row.reason === 'session_busy').length;
  const failed = results.filter((row) => row.status === 'failed').length;
  const parts: string[] = [];
  if (!feedback.result.configUpdated) {
    if (results.length === 0 && !feedback.result.sessionSwitchError) {
      parts.push(t('session.supervision.quickSwitchNoMatchingSessions', { model: feedback.toModel }));
    } else if (switched === 0) {
      parts.push(t('session.supervision.quickSwitchNotSwitchedWithCounts', {
        model: feedback.toModel,
        skipped: skippedTotal,
        failed,
      }));
    } else if (skippedTotal > 0 || failed > 0) {
      parts.push(t('session.supervision.quickSwitchSessionsOnlyWithCounts', {
        model: feedback.toModel,
        switched,
        skipped: skippedTotal,
        failed,
      }));
    } else {
      parts.push(t('session.supervision.quickSwitchSessionsOnlySuccess', {
        model: feedback.toModel,
        switched,
      }));
    }
  } else if (results.length === 0 && !feedback.result.sessionSwitchError) {
    parts.push(t('session.supervision.quickSwitchSuccessConfigOnly', { model: feedback.toModel }));
  } else if (skippedTotal > 0 || failed > 0) {
    parts.push(t('session.supervision.quickSwitchSuccessWithCounts', {
      model: feedback.toModel,
      switched,
      skippedBusy: skippedBusy > 0 ? skippedBusy : skippedTotal,
      failed,
    }));
  } else {
    parts.push(t('session.supervision.quickSwitchSuccessSessions', {
      model: feedback.toModel,
      switched,
    }));
  }
  if (feedback.result.sessionSwitchError) {
    parts.push(t('session.supervision.batchSwitchSessionError', { error: feedback.result.sessionSwitchError }));
  }
  return {
    text: parts.join(' '),
    isError: Boolean(feedback.result.sessionSwitchError) || failed > 0,
  };
}

function PoolEntryModelSelect({
  t,
  ws,
  sessionName,
  pool,
  config,
  isChecked,
  sessionNames,
  disabled,
  switching,
  inFlight,
  onQuickSwitch,
}: {
  t: (key: string, params?: Record<string, unknown>) => string;
  ws?: WsClient | null;
  sessionName: string;
  pool: SupervisionExecutionPoolKind;
  config: SupervisionExecutionConfig;
  isChecked: boolean;
  sessionNames?: readonly string[];
  disabled: boolean;
  switching: boolean;
  inFlight?: InFlightQuickSwitch | null;
  onQuickSwitch: (
    pool: SupervisionExecutionPoolKind,
    config: SupervisionExecutionConfig,
    toModel: string,
    context: { isChecked: boolean; sessionNames?: readonly string[] },
  ) => void;
}) {
  const displayModel = inFlight?.toModel ?? config.model;
  const dynamicModels = useTransportModels(
    ws ?? null,
    supportsDynamicTransportModels(config.agentType) ? config.agentType : null,
    config.ccPresetId,
    sessionName,
  );
  const dynamicModelMap = useMemo(
    () => new Map(dynamicModels.models.map((entry) => [entry.id, entry])),
    [dynamicModels.models],
  );
  const options = useMemo(() => {
    const baseSeed = [displayModel, config.model];
    const merged = config.agentType === AGY_SDK_PROVIDER_ID
      && dynamicModels.hasLiveCatalog
      && dynamicModels.models.length > 1
      ? mergeModelSuggestions(
          baseSeed,
          dynamicModels.models.map((entry) => entry.id),
        )
      : mergeModelSuggestions(
          [...baseSeed, dynamicModels.defaultModel, ...resolveStaticModelOptionsForAgentType(config.agentType)]
            .filter((value): value is string => !!value),
          dynamicModels.models.map((entry) => entry.id),
        );
    const filtered = pool === 'primary' && isChecked
      ? merged.filter((modelId) => modelId === config.model || modelId === displayModel || !isExcludedDevelopmentModel(modelId))
      : merged;
    return filtered.includes(displayModel) ? filtered : [displayModel, ...filtered];
  }, [config.agentType, config.model, displayModel, dynamicModels.defaultModel, dynamicModels.hasLiveCatalog, dynamicModels.models, isChecked, pool]);

  return (
    <div
      class="session-settings-pool-option-model-row"
      onClick={(e) => e.stopPropagation()}
    >
      <span class="session-settings-pool-option-provider">{labelForPoolAgentType(t, config.agentType)} ·</span>
      <select
        class={`session-settings-pool-model-select${switching ? ' is-switching' : ''}`}
        data-testid={`supervision-execution-pool-model-${pool}-${config.capabilityId}`}
        aria-label={t('session.supervision.quickSwitchModelLabel', {
          provider: labelForPoolAgentType(t, config.agentType),
          model: displayModel,
        })}
        value={displayModel}
        disabled={disabled || switching}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onChange={(e) => {
          e.stopPropagation();
          const nextModel = (e.target as HTMLSelectElement).value;
          if (!nextModel || nextModel === config.model) return;
          onQuickSwitch(pool, config, nextModel, { isChecked, sessionNames });
        }}
      >
        {options.map((modelId) => (
          <option key={modelId} value={modelId}>
            {formatTransportModelLabel(dynamicModelMap.get(modelId) ?? modelId)}
          </option>
        ))}
      </select>
      {inFlight && (
        <span
          class="session-settings-pool-switching-badge"
          data-testid={`supervision-execution-pool-switching-${pool}-${config.capabilityId}`}
          role="status"
        >
          {t('session.supervision.quickSwitchInProgress', { model: inFlight.toModel })}
        </span>
      )}
    </div>
  );
}

function SupervisionExecutionPoolsEditor({
  t,
  ws,
  sessionName,
  saving,
  quickSwitchDisabled,
  quickSwitching,
  inFlightQuickSwitches,
  quickSwitchFeedback,
  pools,
  baselinePools,
  candidates,
  onAddPoolSession,
  onQuickSwitchModel,
  onChange,
}: {
  t: (key: string, params?: Record<string, unknown>) => string;
  ws?: WsClient | null;
  sessionName?: string;
  saving: boolean;
  quickSwitchDisabled?: boolean;
  quickSwitching?: boolean;
  inFlightQuickSwitches?: Readonly<Record<string, InFlightQuickSwitch>>;
  quickSwitchFeedback?: Partial<Record<SupervisionExecutionPoolKind, QuickSwitchFeedbackState | null>>;
  pools: SupervisionExecutionPoolsConfig;
  baselinePools?: SupervisionExecutionPoolsConfig | null;
  candidates: readonly SupervisionExecutionPoolCandidate[];
  onAddPoolSession?: (pool: SupervisionExecutionPoolKind) => void;
  onQuickSwitchModel?: (
    pool: SupervisionExecutionPoolKind,
    config: SupervisionExecutionConfig,
    toModel: string,
    context: { isChecked: boolean; sessionNames?: readonly string[] },
  ) => void;
  onChange: (pools: SupervisionExecutionPoolsConfig) => void;
}) {
  const selected = (pool: SupervisionExecutionPoolKind, capabilityId: string): boolean => (
    (pool === 'primary' ? pools.primaryDevelopmentPool : pools.economyTaskPool)
      .configs.some((config) => config.capabilityId === capabilityId)
  );
  const toggle = (pool: SupervisionExecutionPoolKind, config: SupervisionExecutionConfig): void => {
    onChange(updateExecutionPoolSelection(pools, pool, config, baselinePools));
  };
  const setRole = (capabilityId: string, role: SupervisionExecutionPoolRole): void => {
    onChange(updateExecutionPoolRole(pools, capabilityId, role));
  };
  const configuredByCapability = new Map([
    ...pools.economyTaskPool.configs,
    ...pools.primaryDevelopmentPool.configs,
  ].map((config) => [config.capabilityId, config]));
  const renderRoleSelect = (candidate: SupervisionExecutionConfig, cardSwitching: boolean) => {
    // Live candidates describe capability identity, not the user's saved role.
    // Resolve the draft entry across both pools so moving it cannot reset role.
    // Primary wins if an imported config contains the capability in both pools.
    const config = configuredByCapability.get(candidate.capabilityId) ?? candidate;
    return (
      <select
        aria-label={t('session.supervision.poolEntryRole', { model: config.model })}
        data-testid={`supervision-execution-pool-role-${config.capabilityId}`}
        value={supervisionExecutionConfigRole(config)}
        disabled={saving || cardSwitching || !configuredByCapability.has(config.capabilityId)}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onChange={(e) => {
          e.stopPropagation();
          setRole(config.capabilityId, (e.target as HTMLSelectElement).value as SupervisionExecutionPoolRole);
        }}
      >
        {SUPERVISION_EXECUTION_POOL_ROLES.map((role) => (
          <option key={role} value={role}>{t(`session.supervision.poolEntryRole_${role}`)}</option>
        ))}
      </select>
    );
  };
  const makeCheckboxId = (pool: SupervisionExecutionPoolKind, suffix: string): string => (
    `pool-entry-${pool}-${suffix.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  );
  const renderPool = (pool: SupervisionExecutionPoolKind) => {
    const primary = pool === 'primary';
    const eligibleCandidates = primary
      ? candidates.filter((candidate) => !isExcludedDevelopmentModel(candidate.config.model))
      : candidates;
    const candidateCapabilityIds = new Set(candidates.map((candidate) => candidate.config.capabilityId));
    const configuredOnly = (primary ? pools.primaryDevelopmentPool : pools.economyTaskPool).configs
      .filter((config) => !candidateCapabilityIds.has(config.capabilityId));
    const titleKey = primary ? 'session.supervision.primaryDevelopmentPool' : 'session.supervision.economyTaskPool';
    const poolFeedback = quickSwitchFeedback?.[pool] ?? null;
    const formattedFeedback = poolFeedback ? formatQuickSwitchFeedback(t, poolFeedback) : null;
    return (
      <div class="session-settings-subsection" data-testid={`supervision-execution-pool-${pool}`}>
        <div class="session-settings-pool-heading">
          <div class="session-settings-subtitle">{t(titleKey)}</div>
          {onAddPoolSession && (
            <button
              type="button"
              class="session-settings-pool-add"
              aria-label={t('session.supervision.addPoolSession', { pool: t(titleKey) })}
              title={t('session.supervision.addPoolSession', { pool: t(titleKey) })}
              onClick={() => onAddPoolSession(pool)}
              disabled={saving}
            >+</button>
          )}
        </div>
        <div class="session-settings-muted">
          {t(primary ? 'session.supervision.primaryDevelopmentPoolHelp' : 'session.supervision.economyTaskPoolHelp')}
        </div>
        {eligibleCandidates.length === 0 && (
          <div class="session-settings-pool-empty" data-testid={`supervision-execution-pool-${pool}-empty`}>
            {t('session.supervision.noPoolSessions')}
          </div>
        )}
        <div class="session-settings-pool-options" style={{ marginTop: 8 }}>
          {eligibleCandidates.map((candidate) => {
            const isChecked = selected(pool, candidate.config.capabilityId);
            const activeConfig = isChecked
              ? (configuredByCapability.get(candidate.config.capabilityId) ?? candidate.config)
              : candidate.config;
            const inFlight = inFlightQuickSwitches
              ? findInFlightQuickSwitch(inFlightQuickSwitches, {
                  pool,
                  capabilityId: activeConfig.capabilityId,
                  isChecked,
                  sessionNames: candidate.sessionNames,
                })
              : null;
            const cardSwitching = Boolean(inFlight);
            const checkboxId = makeCheckboxId(pool, candidate.config.capabilityId);
            return (
              <div key={`${pool}:${candidate.config.capabilityId}`} class={`session-settings-pool-option${cardSwitching ? ' is-switching' : ''}`}>
                <input
                  id={checkboxId}
                  type="checkbox"
                  aria-label={`${pool}:${candidate.sessionNames.join(',')}`}
                  checked={isChecked}
                  onChange={() => toggle(pool, candidate.config)}
                  disabled={saving || cardSwitching}
                />
                <div class="session-settings-pool-option-copy">
                  <div class="session-settings-pool-option-label">
                    <strong>{candidate.label}</strong>
                    <span>{candidate.sessionNames.join(', ')} · ×{candidate.matchingSessionCount}</span>
                  </div>
                  {onQuickSwitchModel && !quickSwitchDisabled ? (
                    <PoolEntryModelSelect
                      t={t}
                      ws={ws}
                      sessionName={sessionName ?? ''}
                      pool={pool}
                      config={activeConfig}
                      isChecked={isChecked}
                      sessionNames={candidate.sessionNames}
                      disabled={saving}
                      switching={Boolean(quickSwitching) || cardSwitching}
                      inFlight={inFlight}
                      onQuickSwitch={onQuickSwitchModel}
                    />
                  ) : (
                    <span>{labelForPoolAgentType(t, candidate.config.agentType)} · {candidate.config.model}</span>
                  )}
                </div>
                {primary && renderRoleSelect(candidate.config, cardSwitching)}
              </div>
            );
          })}
          {configuredOnly.map((config) => {
            const inFlight = inFlightQuickSwitches
              ? findInFlightQuickSwitch(inFlightQuickSwitches, {
                  pool,
                  capabilityId: config.capabilityId,
                  isChecked: true,
                })
              : null;
            const cardSwitching = Boolean(inFlight);
            const checkboxId = makeCheckboxId(pool, `configured-${config.capabilityId}`);
            return (
              <div key={`${pool}:configured:${config.capabilityId}`} class={`session-settings-pool-option is-configured-only${cardSwitching ? ' is-switching' : ''}`}>
                <input
                  id={checkboxId}
                  type="checkbox"
                  aria-label={`${pool}:configured:${config.agentType}:${config.model}`}
                  checked
                  onChange={() => toggle(pool, config)}
                  disabled={saving || cardSwitching}
                />
                <div class="session-settings-pool-option-copy">
                  <div class="session-settings-pool-option-label">
                    <strong>{t('session.supervision.configuredPoolModel')}</strong>
                    <span>{t('session.supervision.configuredPoolModelUnavailable')}</span>
                  </div>
                  {onQuickSwitchModel && !quickSwitchDisabled ? (
                    <PoolEntryModelSelect
                      t={t}
                      ws={ws}
                      sessionName={sessionName ?? ''}
                      pool={pool}
                      config={config}
                      isChecked
                      disabled={saving}
                      switching={Boolean(quickSwitching) || cardSwitching}
                      inFlight={inFlight}
                      onQuickSwitch={onQuickSwitchModel}
                    />
                  ) : (
                    <span>{labelForPoolAgentType(t, config.agentType)} · {config.model}</span>
                  )}
                </div>
                {primary && renderRoleSelect(config, cardSwitching)}
              </div>
            );
          })}
        </div>
        {formattedFeedback && (
          <div
            class={`session-settings-pool-quick-feedback${formattedFeedback.isError ? ' is-error' : poolFeedback?.status === 'success' ? ' is-success' : ''}`}
            data-testid={`execution-pool-quick-switch-feedback-${pool}`}
            role={formattedFeedback.isError ? 'alert' : 'status'}
          >
            {formattedFeedback.text}
          </div>
        )}
      </div>
    );
  };
  return <>{renderPool('primary')}{renderPool('economy')}</>;
}

function ExecutionPoolBatchSwitchPanel({
  t,
  serverId,
  sessionName,
  pools,
  scope,
  disabled,
  hasUnsavedDraft,
  running,
  onRunningChange,
  onApplied,
}: {
  t: (key: string, params?: Record<string, unknown>) => string;
  serverId: string;
  sessionName: string;
  pools: SupervisionExecutionPoolsConfig;
  scope: SupervisorDefaultsWritableScope;
  disabled: boolean;
  hasUnsavedDraft: boolean;
  running: boolean;
  onRunningChange: (next: boolean) => void;
  onApplied: (result: ExecutionPoolBatchSwitchApiResult) => Promise<void> | void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [poolFilter, setPoolFilter] = useState<ExecutionPoolSwitchPoolTarget>('all');
  const [roleFilter, setRoleFilter] = useState<ExecutionPoolSwitchRoleFilter>('any');
  const [fromModel, setFromModel] = useState('');
  const [toProvider, setToProvider] = useState('');
  const [toModel, setToModel] = useState('');
  const [switchSessions, setSwitchSessions] = useState(false);
  const [skipBusySessions, setSkipBusySessions] = useState(true);
  const [batchError, setBatchError] = useState('');
  const [batchResult, setBatchResult] = useState<ExecutionPoolBatchSwitchApiResult | null>(null);

  const distinctModels = useMemo(() => {
    const models = new Set<string>();
    for (const cfg of [...pools.primaryDevelopmentPool.configs, ...pools.economyTaskPool.configs]) {
      if (cfg.model.trim()) models.add(cfg.model.trim());
    }
    return [...models].sort((a, b) => a.localeCompare(b));
  }, [pools]);

  const selectableProviders = useMemo(() => {
    const providers = new Set<string>();
    for (const cfg of [...pools.primaryDevelopmentPool.configs, ...pools.economyTaskPool.configs]) {
      if (cfg.agentType) providers.add(cfg.agentType);
    }
    for (const agentType of SESSION_AGENT_TYPES) {
      if (isSessionAgentTypeSelectable(agentType)) providers.add(agentType);
    }
    return [...providers].sort((a, b) => a.localeCompare(b));
  }, [pools]);

  const targetModelSuggestions = useMemo(() => {
    const suggestions: string[] = [];
    const providerHint = toProvider.trim().toLowerCase();
    if (!providerHint || providerHint.includes('claude')) suggestions.push(...CLAUDE_CODE_MODEL_IDS);
    if (!providerHint || providerHint.includes('codex')) suggestions.push(...CODEX_MODEL_IDS);
    if (!providerHint || providerHint === AGY_SDK_PROVIDER_ID) suggestions.push(...AGY_MODEL_IDS);
    if (!providerHint || providerHint === 'qwen') suggestions.push(...getKnownQwenModelOptions().map((o) => o.id));
    return [...new Set(suggestions)];
  }, [toProvider]);

  const actionsDisabled = disabled || hasUnsavedDraft || running || !toModel.trim();
  const listId = `pool-batch-switch-models-${sessionName.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

  const runSwitch = async (dryRun: boolean): Promise<void> => {
    if (actionsDisabled) return;
    onRunningChange(true);
    setBatchError('');
    try {
      const rule = {
        pool: poolFilter,
        role: roleFilter,
        ...(fromModel.trim() ? { fromModel: fromModel.trim() } : {}),
        ...(toProvider.trim() ? { toProvider: toProvider.trim() } : {}),
        toModel: toModel.trim(),
      };
      const result = await switchExecutionPoolModels(serverId, sessionName, {
        switches: [rule],
        switchSessions,
        skipBusySessions,
        dryRun,
        scope,
      });
      setBatchResult(result);
      if (!dryRun) {
        await onApplied(result);
      }
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : String(err));
    } finally {
      onRunningChange(false);
    }
  };

  return (
    <div class="session-settings-subsection" data-testid="execution-pool-batch-switch">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div class="session-settings-subtitle">{t('session.supervision.batchSwitchTitle')}</div>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-testid="execution-pool-batch-switch-toggle"
          disabled={disabled}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? t('session.supervision.batchSwitchHide') : t('session.supervision.batchSwitchOpen')}
        </button>
      </div>
      {expanded && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
          <div class="session-settings-muted">{t('session.supervision.batchSwitchHelp')}</div>
          {hasUnsavedDraft && (
            <div style={{ color: 'var(--light-warn, #fbbf24)', fontSize: 12 }} role="alert" data-testid="execution-pool-batch-switch-unsaved">
              {t('session.supervision.batchSwitchUnsavedWarning')}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span>{t('session.supervision.batchSwitchPool')}</span>
              <select
                data-testid="batch-switch-pool"
                value={poolFilter}
                disabled={disabled || running}
                onChange={(e) => setPoolFilter((e.target as HTMLSelectElement).value as ExecutionPoolSwitchPoolTarget)}
              >
                {EXECUTION_POOL_SWITCH_POOL_TARGETS.map((value) => (
                  <option key={value} value={value}>{t(`session.supervision.batchSwitchPool_${value}`)}</option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span>{t('session.supervision.batchSwitchRole')}</span>
              <select
                data-testid="batch-switch-role"
                value={roleFilter}
                disabled={disabled || running}
                onChange={(e) => setRoleFilter((e.target as HTMLSelectElement).value as ExecutionPoolSwitchRoleFilter)}
              >
                {EXECUTION_POOL_SWITCH_ROLE_FILTERS.map((value) => (
                  <option key={value} value={value}>{t(`session.supervision.batchSwitchRole_${value}`)}</option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span>{t('session.supervision.batchSwitchFromModel')}</span>
              <select
                data-testid="batch-switch-from-model"
                value={fromModel}
                disabled={disabled || running}
                onChange={(e) => setFromModel((e.target as HTMLSelectElement).value)}
              >
                <option value="">{t('session.supervision.batchSwitchAllMatching')}</option>
                {distinctModels.map((model) => (
                  <option key={model} value={model}>{model}</option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span>{t('session.supervision.batchSwitchToProvider')}</span>
              <select
                data-testid="batch-switch-to-provider"
                value={toProvider}
                disabled={disabled || running}
                onChange={(e) => setToProvider((e.target as HTMLSelectElement).value)}
              >
                <option value="">{t('session.supervision.batchSwitchKeepProvider')}</option>
                {selectableProviders.map((provider) => (
                  <option key={provider} value={provider}>{labelForPoolAgentType(t, provider)}</option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span>{t('session.supervision.batchSwitchToModel')}</span>
              <input
                type="text"
                list={listId}
                data-testid="batch-switch-to-model"
                value={toModel}
                placeholder={t('session.supervision.batchSwitchToModelPlaceholder')}
                disabled={disabled || running}
                onInput={(e) => setToModel((e.target as HTMLInputElement).value)}
              />
              <datalist id={listId}>
                {targetModelSuggestions.map((model) => (
                  <option key={model} value={model} />
                ))}
              </datalist>
            </label>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
            <input
              type="checkbox"
              data-testid="batch-switch-sessions"
              checked={switchSessions}
              disabled={disabled || running}
              onChange={(e) => setSwitchSessions((e.target as HTMLInputElement).checked)}
            />
            <span>{t('session.supervision.batchSwitchSessionsToggle')}</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
            <input
              type="checkbox"
              data-testid="batch-switch-skip-busy"
              checked={skipBusySessions}
              disabled={disabled || running || !switchSessions}
              onChange={(e) => setSkipBusySessions((e.target as HTMLInputElement).checked)}
            />
            <span>{t('session.supervision.batchSwitchSkipBusyToggle')}</span>
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              data-testid="batch-switch-preview-btn"
              disabled={actionsDisabled}
              onClick={() => { void runSwitch(true); }}
            >
              {t('session.supervision.batchSwitchPreview')}
            </button>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              data-testid="batch-switch-apply-btn"
              disabled={actionsDisabled}
              onClick={() => { void runSwitch(false); }}
            >
              {running ? t('common.loading') : t('session.supervision.batchSwitchApply')}
            </button>
          </div>
          {batchError && (
            <div style={{ color: 'var(--light-danger, #f87171)', fontSize: 12 }} role="alert" data-testid="batch-switch-error">
              {batchError}
            </div>
          )}
          {batchResult && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }} data-testid="batch-switch-result">
              <div class="session-settings-muted">
                {batchResult.dryRun
                  ? t('session.supervision.batchSwitchPreviewSummary', {
                      updated: batchResult.updatedEntries.length,
                      unchanged: batchResult.unchangedEntries.length,
                      sessions: batchResult.sessionResults.length,
                    })
                  : t('session.supervision.batchSwitchApplySummary', {
                      updated: batchResult.updatedEntries.length,
                      unchanged: batchResult.unchangedEntries.length,
                      sessions: batchResult.sessionResults.length,
                    })}
              </div>
              {batchResult.sessionSwitchError && (
                <div style={{ color: 'var(--light-danger, #f87171)' }} role="alert" data-testid="batch-switch-session-error">
                  {t('session.supervision.batchSwitchSessionError', { error: batchResult.sessionSwitchError })}
                </div>
              )}
              {batchResult.sessionResults.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }} data-testid="batch-switch-session-results">
                  {batchResult.sessionResults.map((row) => (
                    <div key={`${row.sessionName}:${row.pool}`} data-testid={`batch-switch-row-${row.sessionName}`}>
                      <strong>{row.sessionName}</strong>
                      {' · '}
                      <span>{t(`session.supervision.batchSwitchStatus_${row.status}`)}</span>
                      {row.reason && <span>{` (${t(`session.supervision.batchSwitchReason_${row.reason}`)})`}</span>}
                      {row.error && <span style={{ color: 'var(--light-danger, #f87171)' }}>{` · ${row.error}`}</span>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Pair settings carried unchanged through every supervision draft rebuild. */
function pairSettingsOf(draft: Pick<SupervisionDraft, 'pairEngine' | 'pairMaxConcurrency'>): Pick<SupervisionDraft, 'pairEngine' | 'pairMaxConcurrency'> {
  return {
    ...(draft.pairEngine ? { pairEngine: draft.pairEngine } : {}),
    ...(draft.pairMaxConcurrency ? { pairMaxConcurrency: draft.pairMaxConcurrency } : {}),
  };
}

export function SessionSettingsDialog({
  serverId,
  sessionName,
  subSessionId,
  label: initLabel,
  description: initDesc,
  cwd: initCwd,
  type,
  transportConfig,
  supervisionMode,
  activeModel,
  requestedModel,
  modelDisplay,
  providerId,
  projectKey,
  orgProjectKey,
  orgCanonicalProjectKey,
  accountUserId,
  sharedSession = false,
  pairTaskId,
  peerAuditSessions = [],
  onAddPoolSession,
  poolSessionDialogOpen = false,
  parentSession,
  canControlAutomaticSupervision = false,
  openIntent,
  onGuidedIdentitySetup,
  guidedSetupPaneKey,
  surface,
  ws,
  onClose,
  onSaved,
}: Props) {
  const { t } = useTranslation();
  const { enabled: nonDeveloperMode } = useNonDeveloperMode();
  const effectiveSurface = nonDeveloperMode && surface !== 'supervision' ? 'session' : surface;
  useEffect(() => {
    if (nonDeveloperMode && surface === 'supervision') {
      onClose();
    }
  }, [nonDeveloperMode, onClose, surface]);
  const isMainSession = !subSessionId && !parentSession;
  const storeHasGuidedSender = useHasStarterPromptSender(isMainSession ? guidedSetupPaneKey : null);
  const canShowGuidedSetup = isMainSession
    && Boolean(onGuidedIdentitySetup)
    && (guidedSetupPaneKey ? storeHasGuidedSender : true);
  const handleGuidedIdentitySetup = () => {
    if (!canShowGuidedSetup || !onGuidedIdentitySetup) return;
    if (guidedSetupPaneKey && !hasStarterPromptSender(guidedSetupPaneKey)) return;
    onClose();
    onGuidedIdentitySetup();
  };
  const hasPersistedSupervision = useMemo(() => !!(transportConfig && typeof transportConfig === 'object' && transportConfig.supervision), [transportConfig]);
  const hasInvalidPersistedSupervision = useMemo(
    () => hasInvalidSessionSupervisionSnapshot(transportConfig),
    [transportConfig],
  );
  const initialSupervision = useMemo<SupervisionDraft>(() => {
    const defaultMode = isMainSession && canControlAutomaticSupervision
      ? SUPERVISION_MODE.SUPERVISED_AUDIT
      : SUPERVISION_MODE.OFF;
    const persisted: SupervisionDraft = hasPersistedSupervision
      ? readSupervisionSnapshotFromTransportConfig(transportConfig)
      : { mode: supervisionMode ?? defaultMode };
    if (!canControlAutomaticSupervision || !openIntent?.supervisionMode) return persisted;
    return { ...persisted, mode: openIntent.supervisionMode };
  }, [canControlAutomaticSupervision, hasPersistedSupervision, isMainSession, openIntent?.supervisionMode, supervisionMode, transportConfig]);

  const [label, setLabel] = useState(initLabel);
  const [description, setDescription] = useState(initDesc);
  const [agentType, setAgentType] = useState(type);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const initialSessionModel = activeModel?.trim() || modelDisplay?.trim() || requestedModel?.trim() || '';
  const [sessionModel, setSessionModel] = useState(initialSessionModel);
  const [appliedSessionModel, setAppliedSessionModel] = useState(initialSessionModel);
  const [modelApplyState, setModelApplyState] = useState<'idle' | 'applying' | 'pending' | 'applied' | 'error'>('idle');
  const [modelApplyError, setModelApplyError] = useState('');
  const [pendingSessionModel, setPendingSessionModel] = useState<string | null>(null);
  const [supervision, setSupervision] = useState<SupervisionDraft>(initialSupervision);
  const agentTypeMountedRef = useRef(false);
  const providerModelManuallySelectedRef = useRef(false);
  useEffect(() => {
    if (canControlAutomaticSupervision || supervisionMode == null) return;
    setSupervision((current) => current.mode === supervisionMode
      ? current
      : { ...current, mode: supervisionMode });
  }, [canControlAutomaticSupervision, supervisionMode]);

  useEffect(() => {
    setLabel(initLabel);
    setDescription(initDesc);
    setAgentType(type);
    setSupervision(initialSupervision);
  }, [initLabel, initDesc, initCwd, type, initialSupervision, serverId, sessionName, subSessionId]);

  useEffect(() => {
    const observedModel = activeModel?.trim() || modelDisplay?.trim() || requestedModel?.trim() || '';
    setSessionModel(observedModel);
    setAppliedSessionModel(observedModel);
    setModelApplyState('idle');
    setModelApplyError('');
    setPendingSessionModel(null);
  }, [sessionName, subSessionId, type]);

  const providerDefaultModel = (nextType: string): string | null => {
    if (nextType === 'claude-code') return DEFAULT_CLAUDE_CODE_MODEL_ID;
    if (nextType === 'codex') return CODEX_MODEL_IDS[0] ?? null;
    if (nextType === 'qwen') return getKnownQwenModelOptions()[0]?.id ?? null;
    const catalog = readCachedTransportModels(`${sessionName.trim()}\0${nextType}\0`, nextType);
    if (nextType === AGY_SDK_PROVIDER_ID) {
      const stored = sanitizeAgyStartupModel(loadAgyModelPreference());
      if (stored && (!catalog?.models.length || catalog.models.some((model) => model.id === stored))) {
        return stored;
      }
      if (!catalog?.models.length || catalog.models.some((model) => model.id === AGY_DEFAULT_MODEL_ID)) {
        return AGY_DEFAULT_MODEL_ID;
      }
    }
    return catalog?.models.some((model) => model.id === catalog.defaultModel)
      ? catalog.defaultModel ?? null
      : catalog?.models[0]?.id ?? null;
  };

  // A provider change selects that provider's default, never the previous
  // provider's active model. The catalog hook may still hold the old provider
  // during this render, so read the target-scoped cache/fallback directly.
  useEffect(() => {
    if (!agentTypeMountedRef.current) {
      agentTypeMountedRef.current = true;
      return;
    }
    if (agentType === type) {
      providerModelManuallySelectedRef.current = false;
      setSessionModel(initialSessionModel);
      return;
    }
    providerModelManuallySelectedRef.current = false;
    setSessionModel(providerDefaultModel(agentType) ?? '');
  }, [agentType, type]);

  useEffect(() => {
    const activeEffectiveModel = activeModel?.trim() || modelDisplay?.trim() || '';
    const observedModel = activeEffectiveModel || requestedModel?.trim() || '';
    if (pendingSessionModel) {
      // requestedModel is only intent. The daemon's active/effective projection
      // is the confirmation that the provider actually accepted the switch.
      if (activeEffectiveModel === pendingSessionModel) {
        setAppliedSessionModel(activeEffectiveModel);
        setSessionModel(activeEffectiveModel);
        setModelApplyState('applied');
        setModelApplyError('');
        setPendingSessionModel(null);
        onSaved({
          requestedModel: pendingSessionModel,
          activeModel: activeEffectiveModel,
          modelDisplay: activeEffectiveModel,
        });
        return;
      }
      if (
        agentType === AGY_SDK_PROVIDER_ID
        && modelApplyState === 'applying'
        && requestedModel?.trim() === pendingSessionModel
        && activeEffectiveModel !== ''
        && activeEffectiveModel !== pendingSessionModel
      ) {
        setModelApplyState('pending');
        setModelApplyError('');
      }
      return;
    }
    setAppliedSessionModel((previous) => {
      setSessionModel((selected) => selected === previous ? observedModel : selected);
      return observedModel;
    });
  }, [activeModel, agentType, modelApplyState, modelDisplay, onSaved, pendingSessionModel, requestedModel]);

  useEffect(() => {
    if (!ws?.onMessage || !pendingSessionModel) return;
    return ws.onMessage((message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const msg = message as { type?: unknown; event?: { sessionId?: unknown; type?: unknown; payload?: Record<string, unknown> } };
      if (msg.type !== 'timeline.event' || !msg.event || msg.event.sessionId !== sessionName) return;
      if (msg.event.type !== 'assistant.text') return;
      const payload = msg.event.payload;
      const noticeCode = typeof payload?.noticeCode === 'string' ? payload.noticeCode : '';
      const noticeParams = payload?.noticeParams && typeof payload.noticeParams === 'object'
        ? payload.noticeParams as Record<string, unknown>
        : undefined;
      if (noticeCode === DAEMON_USER_NOTICE_CODE.MODEL_SWITCH_PENDING) {
        const noticeModel = typeof noticeParams?.model === 'string' ? noticeParams.model.trim() : '';
        if (!noticeModel || noticeModel === pendingSessionModel) {
          setModelApplyState('pending');
          setModelApplyError('');
        }
        return;
      }
      if (
        modelApplyState === 'applying'
        && (
          noticeCode === DAEMON_USER_NOTICE_CODE.SESSION_INLINE_ERROR
          || noticeCode === DAEMON_USER_NOTICE_CODE.UNKNOWN_MODEL
          || noticeCode === DAEMON_USER_NOTICE_CODE.MODEL_SWITCH_PROOF_GATED
        )
      ) {
        const detail = typeof noticeParams?.detail === 'string' && noticeParams.detail.trim()
          ? noticeParams.detail.trim()
          : (typeof payload?.text === 'string' && payload.text.trim() ? payload.text.trim() : t('session.modelSettings.confirmationTimeout'));
        setPendingSessionModel(null);
        setModelApplyError(detail);
        setModelApplyState('error');
      }
    });
  }, [ws, pendingSessionModel, sessionName, modelApplyState, t]);

  useEffect(() => {
    if (!pendingSessionModel || modelApplyState === 'pending') return;
    const timer = window.setTimeout(() => {
      setPendingSessionModel((current) => {
        if (current !== pendingSessionModel) return current;
        setModelApplyError(t('session.modelSettings.confirmationTimeout'));
        setModelApplyState('error');
        return null;
      });
    }, SESSION_MODEL_CONFIRMATION_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [modelApplyState, pendingSessionModel, t]);

  const sessionDynamicModels = useTransportModels(
    ws ?? null,
    surface !== 'supervision' && supportsDynamicTransportModels(agentType) ? agentType : null,
    undefined,
    sessionName,
  );
  useEffect(() => {
    if (agentType === type || providerModelManuallySelectedRef.current) return;
    // A late live catalog may replace the fallback default, but never a
    // subsequent explicit model selection made by the user.
    setSessionModel(providerDefaultModel(agentType) ?? '');
  }, [agentType, type, sessionDynamicModels.defaultModel, sessionDynamicModels.models]);
  const sessionDynamicModelMap = useMemo(
    () => new Map(sessionDynamicModels.models.map((entry) => [entry.id, entry])),
    [sessionDynamicModels.models],
  );
  const sessionModelOptions = useMemo(() => {
    if (agentType === AGY_SDK_PROVIDER_ID && sessionDynamicModels.models.length > 0) {
      // The hook already supplies fallback options until a real catalog arrives.
      // Keep an explicit current selection visible, but do not append stale
      // hardcoded catalog entries to the provider's newer model list.
      return mergeModelSuggestions(
        [sessionModel, agentType === type ? initialSessionModel : null].filter((value): value is string => !!value),
        sessionDynamicModels.models.map((entry) => entry.id),
      );
    }
    const staticOptions = resolveStaticModelOptionsForAgentType(agentType);
    return mergeModelSuggestions(
      [sessionModel, agentType === type ? initialSessionModel : null, sessionDynamicModels.defaultModel, ...staticOptions].filter((value): value is string => !!value),
      sessionDynamicModels.models.map((entry) => entry.id),
    );
  }, [agentType, type, initialSessionModel, sessionDynamicModels.defaultModel, sessionDynamicModels.models, sessionModel]);
  const sessionModelSwitchSupported = agentType === 'claude-code'
    || agentType === 'codex'
    || supportsDynamicTransportModels(agentType);
  const sessionModelDirty = sessionModel.trim() !== appliedSessionModel;

  const handleApplySessionModel = async (): Promise<void> => {
    if (!ws || !sessionModelSwitchSupported || !sessionModel.trim()) return;
    const nextModel = sessionModel.trim();
    setModelApplyState('applying');
    setModelApplyError('');
    setPendingSessionModel(nextModel);
    try {
      // Commit the applying state before the existing fire-and-forget runtime
      // command is dispatched, so slow mobile taps get deterministic feedback.
      await Promise.resolve();
      if (ws.connected === false || !doesWsMatchTarget(ws, serverId)) {
        throw new Error(t('session.modelSettings.disconnected'));
      }
      dispatchSessionModelSwitch({
        sendMessage: (text) => ws.sendSessionMessage(sessionName, text),
        setSubSessionModel: (targetSessionName, modelId, cwd) => ws.subSessionSetModel(targetSessionName, modelId, cwd),
      }, {
        sessionName,
        agentType: agentType,
        model: nextModel,
        cwd: initCwd,
        subSession: !!subSessionId,
      });
      if (agentType === AGY_SDK_PROVIDER_ID) {
        saveAgyModelPreference(nextModel, sessionName);
      }
    } catch (err) {
      setPendingSessionModel(null);
      setModelApplyError(err instanceof Error ? err.message : String(err));
      setModelApplyState('error');
    }
  };

  const isSupportedTransport = TRANSPORT_SESSION_AGENT_TYPES.includes(agentType as typeof TRANSPORT_SESSION_AGENT_TYPES[number]);
  const supervisorDefaultsPref = useSupervisorDefaults(isSupportedTransport, {
    serverId,
    sessionName,
  });

  const defaultsScopeKey = isSupportedTransport ? buildExecutionPoolQuickSwitchScopeKey(serverId, sessionName) : '';
  const supervisorDefaultsLoadedOk = isSupportedTransport
    && supervisorDefaultsPref.loaded
    && !supervisorDefaultsPref.loading
    && supervisorDefaultsPref.error == null;
  const supervisorDefaultsPending = isSupportedTransport
    && (!supervisorDefaultsPref.loaded || supervisorDefaultsPref.loading);
  const supervisorDefaultsLoadFailed = isSupportedTransport
    && supervisorDefaultsPref.loaded
    && !supervisorDefaultsPref.loading
    && supervisorDefaultsPref.error != null;

  const [editedExecutionPools, setEditedExecutionPools] = useState<{
    scopeKey: string;
    targetScope: SupervisorDefaultsWritableScope;
    pools: SupervisionExecutionPoolsConfig;
    version: number;
  } | null>(null);
  const [editedDeviceOverride, setEditedDeviceOverride] = useState<{
    scopeKey: string;
    enabled: boolean;
    version: number;
  } | null>(null);
  const [editedAccountScope, setEditedAccountScope] = useState<{
    scopeKey: string;
    enabled: boolean;
    version: number;
  } | null>(null);
  const editVersionRef = useRef(0);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const [downgradeNotice, setDowngradeNotice] = useState('');
  const [copyGlobalNotice, setCopyGlobalNotice] = useState('');
  const [batchSwitchAppliedScope, setBatchSwitchAppliedScope] = useState('');
  const [batchSwitching, setBatchSwitching] = useState(false);
  const [localQuickSwitchErrors, setLocalQuickSwitchErrors] = useState<Partial<Record<SupervisionExecutionPoolKind, string>>>({});
  const quickSwitchState = useExecutionPoolQuickSwitchState(defaultsScopeKey);
  const mountedRef = useRef(true);
  const defaultsScopeKeyRef = useRef(defaultsScopeKey);
  defaultsScopeKeyRef.current = defaultsScopeKey;
  const lastHandledCompletedRef = useRef({
    scopeKey: defaultsScopeKey,
    version: quickSwitchState.completedVersion,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const orgModalState = useOrgUnitsModalState();
  const orgUnitsState = useOrgUnitsSnapshot(accountUserId ? { accountUserId } : undefined, { autoFetch: false });
  const memoryCenterOpen = useMemoryCenterOpen();
  const overlayYielded = useOverlayYielded(`${serverId}:${sessionName}:${subSessionId ?? ''}:${surface}`);
  const hasChildDialog = poolSessionDialogOpen || orgModalState.managerOpen || orgModalState.quickInitOpen || memoryCenterOpen;

  useEffect(() => {
    if (nonDeveloperMode && surface === 'supervision') return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (hasChildDialog || overlayYielded) return;
      const overlays = document.querySelectorAll('.dialog-overlay');
      if (overlays.length > 0 && overlays[overlays.length - 1] !== overlayRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [hasChildDialog, nonDeveloperMode, onClose, overlayYielded, surface]);

  useEffect(() => {
    setEditedExecutionPools((current) => (current?.scopeKey === defaultsScopeKey ? current : null));
    setEditedDeviceOverride((current) => (current?.scopeKey === defaultsScopeKey ? current : null));
    setEditedAccountScope((current) => (current?.scopeKey === defaultsScopeKey ? current : null));
    setDowngradeNotice('');
    setCopyGlobalNotice('');
    setBatchSwitchAppliedScope((current) => (current === defaultsScopeKey ? current : ''));
    setBatchSwitching(false);
    setLocalQuickSwitchErrors({});
    setError('');
  }, [defaultsScopeKey]);

  const activeEditedExecutionPools = editedExecutionPools?.scopeKey === defaultsScopeKey
    ? editedExecutionPools.pools
    : null;

  const serverDeviceOverrideEnabled = supervisorDefaultsLoadedOk && supervisorDefaultsPref.deviceOverrideEnabled;
  const activeDeviceOverrideEnabled = editedDeviceOverride?.scopeKey === defaultsScopeKey
    ? editedDeviceOverride.enabled
    : serverDeviceOverrideEnabled;
  const canEditAccountDefaults = !supervisorDefaultsLoadedOk || supervisorDefaultsPref.canEditAccountDefaults;
  const explicitAccountScope = canEditAccountDefaults
    && editedAccountScope?.scopeKey === defaultsScopeKey
    && editedAccountScope.enabled;
  const activeTargetScope: SupervisorDefaultsWritableScope = explicitAccountScope
    ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
    : SUPERVISION_DEFAULTS_SCOPE.DEVICE;
  const accountDefaultsReadOnly = !activeDeviceOverrideEnabled && !canEditAccountDefaults;

  const authoritativeScopeDefaults = useMemo<SupervisionRuntimeDraft | null>(() => {
    if (!supervisorDefaultsLoadedOk) return null;
    const scopedConfig = explicitAccountScope
      ? supervisorDefaultsPref.accountDefaults
      : (activeDeviceOverrideEnabled
          ? (supervisorDefaultsPref.deviceDefaults ?? supervisorDefaultsPref.value)
          : supervisorDefaultsPref.accountDefaults);
    return normalizeSupervisorDefaultConfig(scopedConfig);
  }, [
    activeDeviceOverrideEnabled,
    explicitAccountScope,
    supervisorDefaultsLoadedOk,
    supervisorDefaultsPref.accountDefaults,
    supervisorDefaultsPref.deviceDefaults,
    supervisorDefaultsPref.value,
  ]);

  const updateExecutionPoolsFromUser = (executionPools: SupervisionExecutionPoolsConfig): void => {
    if (!canControlAutomaticSupervision || accountDefaultsReadOnly || batchSwitching) return;
    setCopyGlobalNotice('');
    setEditedExecutionPools({
      scopeKey: defaultsScopeKey,
      targetScope: activeTargetScope,
      pools: executionPools,
      version: ++editVersionRef.current,
    });
  };

  const supervisionAuditBlockingSeverities = resolveSupervisionAuditBlockingSeverities(supervision);
  const toggleAuditBlockingSeverity = (level: AuditSeverity, checked: boolean): void => {
    if (!canControlAutomaticSupervision || level === 'P0') return;
    setSupervision((prev) => {
      const current = resolveSupervisionAuditBlockingSeverities(prev);
      const next = checked
        ? [...current, level]
        : current.filter((item) => item !== level);
      return { ...prev, auditBlockingSeverities: normalizeAuditBlockingSeverities(next) };
    });
  };
  const executionPoolSessions = useMemo(() => {
    const merged = new Map(peerAuditSessions.map((session) => [session.sessionName, session]));
    for (const session of supervisorDefaultsPref.executionPoolSessions) {
      // The owner-authoritative catalog deliberately replaces a participant's
      // incomplete local projection of the same session.
      merged.set(session.sessionName, session);
    }
    return [...merged.values()];
  }, [peerAuditSessions, supervisorDefaultsPref.executionPoolSessions]);
  const executionPoolParentSession = parentSession?.trim()
    || supervisorDefaultsPref.executionPoolSessions[0]?.parentSession
    || null;
  const executionPoolCandidates = useMemo(() => buildSupervisionExecutionPoolCandidates({
    sessionName,
    parentSession: executionPoolParentSession,
    sessions: executionPoolSessions,
  }), [executionPoolParentSession, executionPoolSessions, sessionName]);
  const brainExecutionModel = resolvePeerAuditNormalizedModelId({ activeModel, requestedModel });
  const advisoryCouncilModelOptions = useMemo<AdvisoryCouncilModelOption[]>(() => {
    const out: AdvisoryCouncilModelOption[] = [];
    const seen = new Set<string>();
    const push = (agentTypeVal: string, providerFamilyVal: string, modelVal: string, labelVal?: string) => {
      if (!agentTypeVal || !modelVal) return;
      const key = `${agentTypeVal}\0${modelVal}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        agentType: agentTypeVal,
        providerFamily: providerFamilyVal || resolvePeerAuditProviderFamily({ agentType: agentTypeVal }),
        model: modelVal,
        label: labelVal || `${labelForPoolAgentType(t, agentTypeVal)} · ${formatTransportModelLabel(modelVal)}`,
      });
    };
    for (const candidate of executionPoolCandidates) {
      push(
        candidate.config.agentType,
        candidate.config.providerFamily,
        candidate.config.model,
        `${labelForPoolAgentType(t, candidate.config.agentType)} · ${formatTransportModelLabel(candidate.config.model)}`,
      );
    }
    if (isMainSession && type && brainExecutionModel && brainExecutionModel !== PEER_AUDIT_UNKNOWN_IDENTITY) {
      push(type, resolvePeerAuditProviderFamily({ providerId, agentType: type }), brainExecutionModel);
    }
    return out;
  }, [brainExecutionModel, executionPoolCandidates, isMainSession, providerId, t, type]);
  const rawExecutionPools = activeEditedExecutionPools
    ?? authoritativeScopeDefaults?.executionPools
    ?? normalizeSupervisionExecutionPools(undefined);
  const supervisorDefaultsExecutionPools = useMemo(() => withBrainPrimaryPoolDefault({
    pools: rawExecutionPools,
    // A sub-session's model is not the Brain model and must never silently
    // become an account-wide primary-pool authorization.
    brainAgentType: parentSession ? '' : type,
    brainModel: brainExecutionModel,
  }), [brainExecutionModel, parentSession, rawExecutionPools, type]);

  const handleToggleDeviceOverride = (nextEnabled: boolean): void => {
    if (!canControlAutomaticSupervision || !supervisorDefaultsLoadedOk || saving || batchSwitching) return;
    setCopyGlobalNotice('');
    setEditedDeviceOverride({ scopeKey: defaultsScopeKey, enabled: nextEnabled, version: ++editVersionRef.current });
    setEditedAccountScope(null);
    if (nextEnabled) {
      if (nextEnabled === serverDeviceOverrideEnabled) {
        setEditedExecutionPools(null);
      } else {
        const nextPools = supervisorDefaultsPref.deviceDefaults?.executionPools
          ?? supervisorDefaultsExecutionPools;
        setEditedExecutionPools({
          scopeKey: defaultsScopeKey,
          targetScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
          pools: nextPools,
          version: ++editVersionRef.current,
        });
      }
    } else {
      setEditedExecutionPools(null);
    }
  };

  const handleToggleExplicitAccountScope = (nextEnabled: boolean): void => {
    if (!canControlAutomaticSupervision || !supervisorDefaultsLoadedOk || !canEditAccountDefaults || saving || batchSwitching) return;
    setCopyGlobalNotice('');
    setEditedAccountScope({ scopeKey: defaultsScopeKey, enabled: nextEnabled, version: ++editVersionRef.current });
    setEditedExecutionPools(null);
  };

  const draftSupervisorDefaults = useMemo<SupervisionRuntimeDraft | null>(() => {
    if (!authoritativeScopeDefaults) return null;
    return {
      ...authoritativeScopeDefaults,
      executionPools: supervisorDefaultsExecutionPools,
    };
  }, [authoritativeScopeDefaults, supervisorDefaultsExecutionPools]);

  // When explicitAccountScope is checked alongside an active device override,
  // draftSupervisorDefaults holds the account draft; always copy the device config.
  const copyDeviceDefaultsSource = useMemo<SupervisionRuntimeDraft | null>(() => {
    if (!supervisorDefaultsLoadedOk || !activeDeviceOverrideEnabled) return null;
    if (explicitAccountScope) {
      return normalizeSupervisorDefaultConfig(supervisorDefaultsPref.deviceDefaults ?? supervisorDefaultsPref.value);
    }
    return draftSupervisorDefaults;
  }, [
    activeDeviceOverrideEnabled,
    draftSupervisorDefaults,
    explicitAccountScope,
    supervisorDefaultsLoadedOk,
    supervisorDefaultsPref.deviceDefaults,
    supervisorDefaultsPref.value,
  ]);
  const copyDeviceDefaultsValid = Boolean(
    copyDeviceDefaultsSource?.executionPools?.state === 'configured'
    && copyDeviceDefaultsSource.executionPools.primaryDevelopmentPool.configs.length > 0,
  );

  const nextTransportConfig = useMemo(() => {
    if (!canControlAutomaticSupervision) return transportConfig ?? null;
    // Strip legacy manual-auditor target fields and any Non-Developer quick override
    // while transparently preserving Developer snapshot fields (mode, pairEngine, runtime, limits, etc.).
    const {
      auditTargetSessionName: _legacyTarget,
      auditTargetFingerprint: _legacyFingerprint,
      peerAuditPromptVersion: _legacyPeerPrompt,
      auditMode: _legacyAuditMode,
      nonDeveloperAutoCollaboration: _nonDevIntent,
      ...preservedSupervision
    } = supervision;
    // Never replace persisted session pools with an unhydrated fallback while
    // account defaults are still pending or failed and the user hasn't edited pools.
    // Also keep active device-override pools intact on this session when editing
    // global account defaults separately.
    const activeDeviceDefaultsForSession = (explicitAccountScope && activeDeviceOverrideEnabled)
      ? normalizeSupervisorDefaultConfig(supervisorDefaultsPref.deviceDefaults ?? supervisorDefaultsPref.value)
      : null;
    const resolvedSessionExecutionPools = activeDeviceDefaultsForSession
      ? activeDeviceDefaultsForSession.executionPools
      : ((activeEditedExecutionPools !== null || authoritativeScopeDefaults !== null)
          ? supervisorDefaultsExecutionPools
          : preservedSupervision.executionPools);
    return buildTransportConfigWithSupervision(transportConfig, {
      ...preservedSupervision,
      ...(resolvedSessionExecutionPools ? { executionPools: resolvedSessionExecutionPools } : {}),
      ...(supervision.auditBlockingSeverities !== undefined
        ? { auditBlockingSeverities: supervision.auditBlockingSeverities }
        : {}),
      // Marker-driven task-pair settings live on the project Brain only.
      ...(isMainSession
        ? pairSettingsOf(supervision)
        : { pairEngine: undefined, pairMaxConcurrency: undefined }),
    });
  }, [
    activeDeviceOverrideEnabled,
    activeEditedExecutionPools,
    authoritativeScopeDefaults,
    canControlAutomaticSupervision,
    explicitAccountScope,
    isMainSession,
    supervision,
    supervisorDefaultsExecutionPools,
    supervisorDefaultsPref.deviceDefaults,
    supervisorDefaultsPref.value,
    transportConfig,
  ]);

  const hasSessionChanges = useMemo(() => (
    (surface !== 'supervision' && (
      label !== initLabel
      || description !== initDesc
      || agentType !== type
    ))
    || (surface !== 'session'
      && JSON.stringify(nextTransportConfig ?? null) !== JSON.stringify(transportConfig ?? null))
  ), [
    agentType,
    description,
    initDesc,
    initLabel,
    label,
    nextTransportConfig,
    surface,
    transportConfig,
    type,
  ]);

  const deviceOverrideChanged = supervisorDefaultsLoadedOk
    && activeDeviceOverrideEnabled !== serverDeviceOverrideEnabled;
  const disablingOverrideWithoutAccountEdit = deviceOverrideChanged
    && !activeDeviceOverrideEnabled
    && activeEditedExecutionPools === null
    && !explicitAccountScope;

  const hasGlobalDefaultsChanges = useMemo(() => {
    if (!supervisorDefaultsLoadedOk) return false;
    if (deviceOverrideChanged) return true;
    if (accountDefaultsReadOnly) return false;
    if (!authoritativeScopeDefaults || !draftSupervisorDefaults) return false;
    return canonicalizeSupervisorDefaultsForCompare(draftSupervisorDefaults)
      !== canonicalizeSupervisorDefaultsForCompare(authoritativeScopeDefaults);
  }, [
    accountDefaultsReadOnly,
    authoritativeScopeDefaults,
    deviceOverrideChanged,
    draftSupervisorDefaults,
    supervisorDefaultsLoadedOk,
  ]);

  const globalDefaultsSaveBlocked = isSupportedTransport
    && canControlAutomaticSupervision
    && !nonDeveloperMode
    && effectiveSurface !== 'session'
    && (activeEditedExecutionPools !== null || editedDeviceOverride?.scopeKey === defaultsScopeKey)
    && !supervisorDefaultsLoadedOk;

  const hasChanges = hasSessionChanges
    || (!nonDeveloperMode && effectiveSurface !== 'session' && canControlAutomaticSupervision && hasGlobalDefaultsChanges);

  const renderTypeLabel = (value: string): string => {
    switch (value) {
      case 'claude-code-sdk': return t('session.agentType.claude_code_sdk');
      case CLAUDE_CODE_CLI_SDK_AGENT_TYPE: return t('session.agentType.cc_cli_sdk');
      case 'claude-code': return t('session.agentType.claude_code_cli');
      case 'codex-sdk': return t('session.agentType.codex_sdk');
      case 'qoder-sdk': return t('session.agentType.qoder_sdk');
      case 'codex': return t('session.agentType.codex_cli');
      case 'qwen': return t('session.agentType.qwen');
      case 'openclaw': return t('session.agentType.openclaw');
      case 'copilot-sdk': return t('session.agentType.copilot_sdk');
      case 'cursor-headless': return t('session.agentType.cursor_headless');
      case 'grok-sdk': return t('session.agentType.grok_sdk');
      case 'kimi-sdk': return t('session.agentType.kimi_sdk');
      case 'muse-code-sdk': return t('session.agentType.muse_code_sdk');
      case HERMES_AGENT_PROVIDER_ID: return t('session.agentType.hermes_agent');
      case AGY_SDK_PROVIDER_ID: return t('session.agentType.agy_sdk');
      case 'deepseek-harness': return t('session.agentType.deepseek_harness');
      case 'pi': return t('session.agentType.pi');
      case CODEBUDDY_PROVIDER_IDS.CHINA: return t('session.agentType.codebuddy_china');
      case CODEBUDDY_PROVIDER_IDS.INTERNATIONAL: return t('session.agentType.codebuddy_international');
      case TRAE_CLI_PROVIDER_ID: return t('session.agentType.trae_cli');
      case DOUBAO_CLI_PROVIDER_ID: return t('session.agentType.doubao_cli');
      default: return value;
    }
  };

  const formatAccountDowngradeNotice = (
    savedState: Pick<SessionSupervisorDefaultsState, 'accountUpdateFailureReason'> | null,
  ): string => (
    savedState?.accountUpdateFailureReason === SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON
      ? t('session.supervision.accountUpdateDowngradedParticipant')
      : savedState?.accountUpdateFailureReason === DAEMON_ACCOUNT_DEFAULTS_FORBIDDEN_REASON
        ? t('session.supervision.accountUpdateDowngradedDaemon')
        : t('session.supervision.accountUpdateDowngradedSharedHost')
  );

  // React to EVERY unprocessed background single-card quick-switch completion in the active
  // scope (even when multiple complete within the same render tick). Merge each completed
  // checked card only into a draft matching its actual written scope, and trigger one silent
  // reload if ANY event in the batch succeeded or saved a draft.
  useEffect(() => {
    if (lastHandledCompletedRef.current.scopeKey !== defaultsScopeKey) {
      lastHandledCompletedRef.current = {
        scopeKey: defaultsScopeKey,
        version: quickSwitchState.completedVersion,
      };
      return;
    }
    if (quickSwitchState.completedVersion <= lastHandledCompletedRef.current.version) {
      return;
    }
    const prevHandledVersion = lastHandledCompletedRef.current.version;
    lastHandledCompletedRef.current = {
      scopeKey: defaultsScopeKey,
      version: quickSwitchState.completedVersion,
    };
    const pendingEvents = quickSwitchState.completedEvents
      .filter((event) => event.version > prevHandledVersion)
      .sort((a, b) => a.version - b.version);
    if (pendingEvents.length === 0) return;

    const submittedScopeKey = defaultsScopeKey;
    const downgradeEvent = [...pendingEvents].reverse().find((event) => Boolean(event.accountUpdateFailureReason));
    if (downgradeEvent?.accountUpdateFailureReason) {
      setDowngradeNotice(formatAccountDowngradeNotice({
        accountUpdateFailureReason: downgradeEvent.accountUpdateFailureReason,
      }));
    }

    const successfulChecked = pendingEvents.filter((event) => event.ok && event.isChecked);
    if (successfulChecked.length > 0) {
      setEditedExecutionPools((current) => {
        if (!current || current.scopeKey !== submittedScopeKey) return current;
        let nextPools = current.pools;
        let modified = false;
        for (const event of successfulChecked) {
          if (event.scope !== current.targetScope) continue;
          const updated = applyCompletedQuickSwitchToPools(nextPools, event);
          if (updated !== nextPools) {
            nextPools = updated;
            modified = true;
          }
        }
        return modified ? { ...current, pools: nextPools } : current;
      });
    }

    const needsSilentReload = pendingEvents.some((event) => event.ok || event.draftSaved);
    if (!needsSilentReload) return;

    void supervisorDefaultsPref.reloadState({ silent: true })
      .then((reloadedState) => {
        if (!mountedRef.current || defaultsScopeKeyRef.current !== submittedScopeKey) return;
        if (successfulChecked.length === 0 || !reloadedState) return;
        setEditedExecutionPools((current) => {
          if (!current || current.scopeKey !== submittedScopeKey) return current;
          if (!successfulChecked.some((event) => event.scope === current.targetScope)) return current;
          const authoritativeForDraft = current.targetScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
            ? reloadedState.accountDefaults
            : (reloadedState.deviceOverrideEnabled
                ? reloadedState.deviceDefaults
                : (reloadedState.deviceDefaults ?? reloadedState.accountDefaults));
          if (!authoritativeForDraft?.executionPools) return current;
          const authoritativeCanonical = JSON.stringify(
            normalizeSupervisionExecutionPools(authoritativeForDraft.executionPools),
          );
          const draftCanonical = JSON.stringify(normalizeSupervisionExecutionPools(current.pools));
          return draftCanonical === authoritativeCanonical ? null : current;
        });
      })
      .catch(() => undefined);
  }, [defaultsScopeKey, quickSwitchState.completedEvents, quickSwitchState.completedVersion]);

  const handleCopyDeviceToAccount = async (): Promise<void> => {
    if (!canEditAccountDefaults || globalDefaultsSaveBlocked || batchSwitching || !supervisorDefaultsLoadedOk || !copyDeviceDefaultsSource || !copyDeviceDefaultsValid) {
      if (!supervisorDefaultsLoadedOk) {
        setError(t('session.supervision.defaultsLoadFailed'));
      }
      return;
    }
    setSaving(true);
    setDowngradeNotice('');
    setCopyGlobalNotice('');
    setError('');
    try {
      const savedDefaultsState = await supervisorDefaultsPref.saveState(copyDeviceDefaultsSource, {
        scope: 'account',
        deviceOverrideEnabled: false,
      });
      if (savedDefaultsState?.accountUpdateFailed === true) {
        setEditedExecutionPools(null);
        setEditedDeviceOverride(null);
        setEditedAccountScope(null);
        setDowngradeNotice(formatAccountDowngradeNotice(savedDefaultsState));
        return;
      }
      setEditedExecutionPools(null);
      setEditedDeviceOverride(null);
      setEditedAccountScope(null);
      setCopyGlobalNotice(t('session.supervision.copyDeviceToAccountSuccess'));
    } catch (err) {
      setError(formatCodexPresetError(err, t, err instanceof Error ? err.message : String(err)));
    } finally {
      setSaving(false);
    }
  };

  const handleExecutionPoolSwitchApplied = async (result: ExecutionPoolBatchSwitchApiResult): Promise<void> => {
    // Keep the panel mounted across the reload below so the apply
    // summary, per-session results, and sessionSwitchError stay visible.
    const submittedScopeKey = defaultsScopeKey;
    setBatchSwitchAppliedScope(submittedScopeKey);
    if (result.accountUpdateFailed) {
      setDowngradeNotice(formatAccountDowngradeNotice(result));
    }
    await supervisorDefaultsPref.reload().catch(() => undefined);
    setEditedExecutionPools((current) => (current?.scopeKey === submittedScopeKey ? null : current));
    setEditedDeviceOverride((current) => (current?.scopeKey === submittedScopeKey ? null : current));
    setEditedAccountScope((current) => (current?.scopeKey === submittedScopeKey ? null : current));
  };

  const executionPoolHasUnsavedDraft = supervisorDefaultsLoadedOk
    && (deviceOverrideChanged || hasGlobalDefaultsChanges);

  const handleQuickSwitchPoolModel = (
    pool: SupervisionExecutionPoolKind,
    config: SupervisionExecutionConfig,
    toModel: string,
    context: { isChecked: boolean; sessionNames?: readonly string[] },
  ): void => {
    if (
      !canControlAutomaticSupervision
      || accountDefaultsReadOnly
      || saving
      || batchSwitching
      || supervisorDefaultsPending
      || !supervisorDefaultsLoadedOk
      || !toModel
      || toModel === config.model
    ) {
      return;
    }
    const requestedScope: SupervisorDefaultsWritableScope = explicitAccountScope
      ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
      : SUPERVISION_DEFAULTS_SCOPE.DEVICE;

    if (!context.isChecked) {
      const targetSessions = [...new Set((context.sessionNames ?? []).map((name) => name.trim()).filter(Boolean))];
      if (targetSessions.length === 0) return;
      const started = startExecutionPoolQuickSwitch({
        serverId,
        sessionName,
        pool,
        config,
        toModel,
        isChecked: false,
        sessionNames: targetSessions,
        scope: requestedScope,
      });
      if (started.started) {
        setLocalQuickSwitchErrors((prev) => ({ ...prev, [pool]: undefined }));
      }
      return;
    }

    if (executionPoolHasUnsavedDraft) {
      if (globalDefaultsSaveBlocked || (!disablingOverrideWithoutAccountEdit && !draftSupervisorDefaults)) {
        setLocalQuickSwitchErrors((prev) => ({
          ...prev,
          [pool]: t('session.supervision.defaultsLoadFailed'),
        }));
        return;
      }
      if (!globalDefaultsValid) {
        setLocalQuickSwitchErrors((prev) => ({
          ...prev,
          [pool]: t('session.supervision.validation.modelRequired'),
        }));
        return;
      }
    }

    const submittedScopeKey = defaultsScopeKey;
    const shouldSaveDraft = executionPoolHasUnsavedDraft;
    const capturedDisableWithoutEdit = disablingOverrideWithoutAccountEdit;
    const capturedExplicitAccount = explicitAccountScope;
    const capturedDeviceOverrideChanged = deviceOverrideChanged;
    const capturedActiveDeviceOverride = activeDeviceOverrideEnabled;
    const capturedDraftDefaults = draftSupervisorDefaults;
    const capturedAtCompletedVersion = getExecutionPoolQuickSwitchSnapshot(submittedScopeKey).completedVersion;
    const capturedCanEditAccount = canEditAccountDefaults;
    const capturedPoolsVersion = editedExecutionPools?.scopeKey === submittedScopeKey
      ? editedExecutionPools.version
      : null;
    const capturedDeviceOverrideVersion = editedDeviceOverride?.scopeKey === submittedScopeKey
      ? editedDeviceOverride.version
      : null;
    const capturedAccountScopeVersion = editedAccountScope?.scopeKey === submittedScopeKey
      ? editedAccountScope.version
      : null;

    const started = startExecutionPoolQuickSwitch({
      serverId,
      sessionName,
      pool,
      config,
      toModel,
      isChecked: true,
      ...(context.sessionNames ? { sessionNames: context.sessionNames } : {}),
      scope: requestedScope,
      ...(shouldSaveDraft ? {
        saveDraft: () => enqueueScopedDefaultsSave(submittedScopeKey, async () => {
          let effectiveScope: SupervisorDefaultsWritableScope = requestedScope;
          let savedDefaultsState: SessionSupervisorDefaultsState | null = null;
          const latestSnapshot = getExecutionPoolQuickSwitchSnapshot(submittedScopeKey);
          const selfTaskKey = buildQuickSwitchTaskKey(pool, config.capabilityId, true);
          const targetScope: SupervisorDefaultsWritableScope = capturedDisableWithoutEdit
            ? (capturedCanEditAccount ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT : SUPERVISION_DEFAULTS_SCOPE.DEVICE)
            : (capturedExplicitAccount ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT : SUPERVISION_DEFAULTS_SCOPE.DEVICE);
          const selfAlreadyCommittedToTarget =
            latestSnapshot.inFlightByKey[selfTaskKey]?.committedByConcurrentSaveScope === targetScope;
          // Recompute pools right before issuing the PUT (FIFO queue): apply any completed
          // switches recorded since capture, then project live in-flight switches. Exclude
          // THIS task only when it has not yet been pre-committed to targetScope.
          const poolsWithCompleted = capturedDraftDefaults?.executionPools
            ? applyCompletedQuickSwitchesSince(
                capturedDraftDefaults.executionPools,
                latestSnapshot.completedEvents,
                capturedAtCompletedVersion,
                targetScope,
              )
            : capturedDraftDefaults?.executionPools;
          const projectedResult = poolsWithCompleted
            ? projectInFlightQuickSwitchesOntoPools(
                poolsWithCompleted,
                latestSnapshot.inFlightByKey,
                targetScope,
                selfAlreadyCommittedToTarget ? undefined : { excludeTaskKey: selfTaskKey },
              )
            : { nextPools: poolsWithCompleted, projectedTaskKeys: [] as string[] };
          const projectedDraftDefaults = capturedDraftDefaults
            ? {
                ...capturedDraftDefaults,
                ...(projectedResult.nextPools ? { executionPools: projectedResult.nextPools } : {}),
              }
            : null;
          const preCommit = registerPendingConcurrentSave(
            submittedScopeKey,
            capturedDisableWithoutEdit ? [] : projectedResult.projectedTaskKeys,
          );
          try {
            if (capturedDisableWithoutEdit) {
              savedDefaultsState = await supervisorDefaultsPref.saveState(null, {
                deviceOverrideEnabled: false,
                ...(capturedCanEditAccount ? { scope: 'account' } : {}),
              });
              effectiveScope = targetScope;
            } else if (capturedExplicitAccount) {
              savedDefaultsState = await supervisorDefaultsPref.saveState(projectedDraftDefaults!, {
                scope: 'account',
                ...(capturedDeviceOverrideChanged && !capturedActiveDeviceOverride ? { deviceOverrideEnabled: false } : {}),
              });
            } else {
              savedDefaultsState = await supervisorDefaultsPref.saveState(projectedDraftDefaults!, {
                deviceOverrideEnabled: true,
                scope: 'device',
              });
            }
          } catch (err) {
            preCommit.resolveAborted();
            throw err;
          }
          if (savedDefaultsState?.accountUpdateFailed === true) {
            effectiveScope = SUPERVISION_DEFAULTS_SCOPE.DEVICE;
          }
          updateInFlightQuickSwitchScope(submittedScopeKey, selfTaskKey, effectiveScope);
          preCommit.resolveCommitted(capturedDisableWithoutEdit ? SUPERVISION_DEFAULTS_SCOPE.DEVICE : effectiveScope);
          // Clear ONLY draft slices that have NOT been edited since this saveDraft started.
          if (mountedRef.current && defaultsScopeKeyRef.current === submittedScopeKey) {
            if (capturedPoolsVersion !== null) {
              setEditedExecutionPools((current) => (
                current?.scopeKey === submittedScopeKey && current.version === capturedPoolsVersion
                  ? null
                  : current
              ));
            }
            if (capturedDeviceOverrideVersion !== null) {
              setEditedDeviceOverride((current) => (
                current?.scopeKey === submittedScopeKey && current.version === capturedDeviceOverrideVersion
                  ? null
                  : current
              ));
            }
            if (capturedAccountScopeVersion !== null) {
              setEditedAccountScope((current) => (
                current?.scopeKey === submittedScopeKey && current.version === capturedAccountScopeVersion
                  ? null
                  : current
              ));
            }
          }
          return {
            effectiveScope,
            accountUpdateFailed: savedDefaultsState?.accountUpdateFailed,
            accountUpdateFailureReason: savedDefaultsState?.accountUpdateFailureReason,
          };
        }),
      } : {}),
    });
    if (started.started) {
      setLocalQuickSwitchErrors((prev) => ({ ...prev, [pool]: undefined }));
    }
  };

  const handleSave = async () => {
    if (batchSwitching) return;
    if (globalDefaultsSaveBlocked) {
      setError(t('session.supervision.defaultsLoadFailed'));
      return;
    }
    setSaving(true);
    setDowngradeNotice('');
    setCopyGlobalNotice('');
    setError('');
    try {
      let savedDefaultsState: SessionSupervisorDefaultsState | null = null;
      if (!nonDeveloperMode && canControlAutomaticSupervision && effectiveSurface !== 'session' && hasGlobalDefaultsChanges) {
        const capturedAtCompletedVersion = getExecutionPoolQuickSwitchSnapshot(defaultsScopeKey).completedVersion;
        const capturedSaveScopeKey = defaultsScopeKey;
        const capturedDisable = disablingOverrideWithoutAccountEdit;
        const capturedCanEdit = canEditAccountDefaults;
        const capturedSaveDraftDefaults = draftSupervisorDefaults;
        const capturedSaveExplicitAccount = explicitAccountScope;
        const capturedSaveDeviceOverrideChanged = deviceOverrideChanged;
        const capturedSaveActiveDeviceOverride = activeDeviceOverrideEnabled;
        if (!capturedDisable && !capturedSaveDraftDefaults) {
          throw new Error(t('session.supervision.defaultsLoadFailed'));
        }
        savedDefaultsState = await enqueueScopedDefaultsSave(capturedSaveScopeKey, async () => {
          if (capturedDisable) {
            const preCommit = registerPendingConcurrentSave(capturedSaveScopeKey, []);
            try {
              const result = await supervisorDefaultsPref.saveState(null, {
                deviceOverrideEnabled: false,
                ...(capturedCanEdit ? { scope: 'account' } : {}),
              });
              preCommit.resolveCommitted(SUPERVISION_DEFAULTS_SCOPE.DEVICE);
              return result;
            } catch (err) {
              preCommit.resolveAborted();
              throw err;
            }
          }
          const saveScope: SupervisorDefaultsWritableScope = capturedSaveExplicitAccount
            ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
            : SUPERVISION_DEFAULTS_SCOPE.DEVICE;
          const latestSnapshot = getExecutionPoolQuickSwitchSnapshot(capturedSaveScopeKey);
          const poolsWithCompleted = capturedSaveDraftDefaults!.executionPools
            ? applyCompletedQuickSwitchesSince(
                capturedSaveDraftDefaults!.executionPools,
                latestSnapshot.completedEvents,
                capturedAtCompletedVersion,
                saveScope,
              )
            : capturedSaveDraftDefaults!.executionPools;
          const projectedResult = poolsWithCompleted
            ? projectInFlightQuickSwitchesOntoPools(
                poolsWithCompleted,
                latestSnapshot.inFlightByKey,
                saveScope,
              )
            : { nextPools: poolsWithCompleted, projectedTaskKeys: [] as string[] };
          const defaultsToSave = {
            ...capturedSaveDraftDefaults!,
            ...(projectedResult.nextPools ? { executionPools: projectedResult.nextPools } : {}),
          };
          const preCommit = registerPendingConcurrentSave(
            capturedSaveScopeKey,
            projectedResult.projectedTaskKeys,
          );
          let result: SessionSupervisorDefaultsState;
          try {
            if (capturedSaveExplicitAccount) {
              result = await supervisorDefaultsPref.saveState(defaultsToSave, {
                scope: 'account',
                ...(capturedSaveDeviceOverrideChanged && !capturedSaveActiveDeviceOverride ? { deviceOverrideEnabled: false } : {}),
              });
            } else {
              result = await supervisorDefaultsPref.saveState(defaultsToSave, {
                deviceOverrideEnabled: true,
                scope: 'device',
              });
            }
          } catch (err) {
            preCommit.resolveAborted();
            throw err;
          }
          const actualSavedScope: SupervisorDefaultsWritableScope = result?.accountUpdateFailed === true
            ? SUPERVISION_DEFAULTS_SCOPE.DEVICE
            : saveScope;
          preCommit.resolveCommitted(actualSavedScope);
          return result;
        });
      }
      const accountUpdateDowngraded = savedDefaultsState?.accountUpdateFailed === true;
      if (accountUpdateDowngraded) {
        setEditedExecutionPools(null);
        setEditedDeviceOverride(null);
        setEditedAccountScope(null);
        setDowngradeNotice(formatAccountDowngradeNotice(savedDefaultsState));
      }

      const providerChanged = surface !== 'supervision' && agentType !== type;
      const nextProviderModel = providerChanged
        ? (providerModelManuallySelectedRef.current ? sessionModel.trim() || null : providerDefaultModel(agentType))
        : null;
      const fields: {
        label?: string | null;
        description?: string | null;
        cwd?: string | null;
        agentType?: string | null;
        type?: string | null;
        requestedModel?: string | null;
        activeModel?: string | null;
        transportConfig?: Record<string, unknown> | null;
      } = {};
      if (surface !== 'supervision') {
        if (label !== initLabel) fields.label = label || null;
        if (description !== initDesc) fields.description = description || null;
        if (providerChanged) {
          if (subSessionId) fields.type = agentType;
          else fields.agentType = agentType;
          fields.requestedModel = nextProviderModel;
          fields.activeModel = null;
          if (agentType === AGY_SDK_PROVIDER_ID && nextProviderModel && providerModelManuallySelectedRef.current) {
            saveAgyModelPreference(nextProviderModel, sessionName);
          }
        }
      }
      if (surface !== 'session' && JSON.stringify(nextTransportConfig ?? null) !== JSON.stringify(transportConfig ?? null)) {
        fields.transportConfig = nextTransportConfig;
      }

      if (Object.keys(fields).length === 0) {
        if (!accountUpdateDowngraded) onClose();
        return;
      }

      if (subSessionId) {
        await patchSubSession(serverId, subSessionId, fields);
      } else {
        await patchSession(serverId, sessionName, fields);
      }
      onSaved({
        ...(surface !== 'supervision' ? {
          label: label || undefined,
          description: description || undefined,
          type: agentType || undefined,
          ...(providerChanged ? {
            requestedModel: nextProviderModel,
            activeModel: null,
            modelDisplay: null,
          } : {}),
        } : {}),
        ...(surface !== 'session' ? { transportConfig: nextTransportConfig } : {}),
      });
      if (!accountUpdateDowngraded) onClose();
    } catch (err) {
      setError(formatCodexPresetError(err, t, err instanceof Error ? err.message : String(err)));
    } finally {
      setSaving(false);
    }
  };

  const globalDefaultsValid = useMemo(() => {
    if (!isSupportedTransport) return true;
    if (accountDefaultsReadOnly || disablingOverrideWithoutAccountEdit) return true;
    return supervisorDefaultsExecutionPools.state === 'configured'
      && supervisorDefaultsExecutionPools.primaryDevelopmentPool.configs.length > 0;
  }, [
    accountDefaultsReadOnly,
    disablingOverrideWithoutAccountEdit,
    isSupportedTransport,
    supervisorDefaultsExecutionPools,
  ]);

  const mergedQuickSwitchFeedback = useMemo<Partial<Record<SupervisionExecutionPoolKind, QuickSwitchFeedbackState | null>>>(() => ({
    primary: localQuickSwitchErrors.primary
      ? { status: 'error', message: localQuickSwitchErrors.primary }
      : (quickSwitchState.feedbackByPool.primary ?? null),
    economy: localQuickSwitchErrors.economy
      ? { status: 'error', message: localQuickSwitchErrors.economy }
      : (quickSwitchState.feedbackByPool.economy ?? null),
  }), [localQuickSwitchErrors.economy, localQuickSwitchErrors.primary, quickSwitchState.feedbackByPool.economy, quickSwitchState.feedbackByPool.primary]);

  const supervisionPanel = isSupportedTransport ? (
    <div class="session-settings-supervision-panel">
      <div class="session-settings-card session-settings-card-primary">
        <div class="session-settings-card-title">
          {t('session.supervision.globalDefaultsTitle')}
        </div>

        {canControlAutomaticSupervision && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12, color: 'var(--light-text-secondary, #cbd5e1)', cursor: (saving || batchSwitching || !supervisorDefaultsLoadedOk) ? 'default' : 'pointer' }}>
              <input
                type="checkbox"
                data-testid="device-override-toggle"
                checked={activeDeviceOverrideEnabled}
                disabled={saving || batchSwitching || !supervisorDefaultsLoadedOk}
                onChange={(e) => {
                  const nextEnabled = (e.target as HTMLInputElement).checked;
                  handleToggleDeviceOverride(nextEnabled);
                }}
              />
              <span>
                <span>{t('session.supervision.deviceOverrideToggle')}</span>
                <div class="session-settings-field-help" style={{ marginTop: 2 }}>
                  {activeDeviceOverrideEnabled
                    ? t('session.supervision.deviceOverrideHelpActive')
                    : (canEditAccountDefaults
                      ? t('session.supervision.deviceOverrideHelpInactive')
                      : t('session.supervision.deviceOverrideHelpParticipant'))}
                </div>
              </span>
            </label>
            {canEditAccountDefaults && (
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12, color: 'var(--light-text-secondary, #cbd5e1)', cursor: (saving || batchSwitching || !supervisorDefaultsLoadedOk) ? 'default' : 'pointer' }}>
                <input
                  type="checkbox"
                  data-testid="edit-account-defaults-toggle"
                  checked={explicitAccountScope}
                  disabled={saving || batchSwitching || !supervisorDefaultsLoadedOk}
                  onChange={(e) => {
                    const nextEnabled = (e.target as HTMLInputElement).checked;
                    handleToggleExplicitAccountScope(nextEnabled);
                  }}
                />
                <span>
                  <span>{t('session.supervision.editAccountDefaultsToggle')}</span>
                  {explicitAccountScope && (
                    <div class="session-settings-field-help" style={{ marginTop: 2 }}>
                      {t('session.supervision.editAccountDefaultsHelp')}
                    </div>
                  )}
                </span>
              </label>
            )}
            {canEditAccountDefaults && activeDeviceOverrideEnabled && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 20 }}>
                <div>
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-testid="copy-device-to-account-btn"
                    disabled={saving || batchSwitching || !supervisorDefaultsLoadedOk || !copyDeviceDefaultsValid}
                    onClick={() => { void handleCopyDeviceToAccount(); }}
                  >
                    {t('session.supervision.copyDeviceToAccount')}
                  </button>
                </div>
                <div class="session-settings-field-help">
                  {t('session.supervision.copyDeviceToAccountHelp')}
                </div>
              </div>
            )}
          </div>
        )}

        <SupervisionExecutionPoolsEditor
          t={t}
          ws={ws}
          sessionName={sessionName}
          saving={saving || batchSwitching || !canControlAutomaticSupervision || accountDefaultsReadOnly}
          quickSwitchDisabled={!canControlAutomaticSupervision || accountDefaultsReadOnly || !supervisorDefaultsLoadedOk}
          quickSwitching={batchSwitching || supervisorDefaultsPending}
          inFlightQuickSwitches={quickSwitchState.inFlightByKey}
          quickSwitchFeedback={mergedQuickSwitchFeedback}
          pools={supervisorDefaultsExecutionPools}
          baselinePools={authoritativeScopeDefaults?.executionPools ?? null}
          candidates={executionPoolCandidates}
          onAddPoolSession={onAddPoolSession}
          onQuickSwitchModel={handleQuickSwitchPoolModel}
          onChange={updateExecutionPoolsFromUser}
        />

        {canControlAutomaticSupervision
          && !accountDefaultsReadOnly
          && (
            (supervisorDefaultsLoadedOk
              && (supervisorDefaultsExecutionPools.primaryDevelopmentPool.configs.length > 0
                || supervisorDefaultsExecutionPools.economyTaskPool.configs.length > 0))
            || (defaultsScopeKey !== '' && batchSwitchAppliedScope === defaultsScopeKey)
          ) && (
          <ExecutionPoolBatchSwitchPanel
            t={t}
            serverId={serverId}
            sessionName={sessionName}
            pools={supervisorDefaultsExecutionPools}
            scope={explicitAccountScope ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT : SUPERVISION_DEFAULTS_SCOPE.DEVICE}
            disabled={saving || supervisorDefaultsPending}
            hasUnsavedDraft={executionPoolHasUnsavedDraft}
            running={batchSwitching}
            onRunningChange={setBatchSwitching}
            onApplied={handleExecutionPoolSwitchApplied}
          />
        )}

        {canControlAutomaticSupervision && supervisorDefaultsLoadFailed && (
          <div style={{ color: 'var(--light-warn, #fbbf24)', fontSize: 12, display: 'flex', alignItems: 'center', gap: 8 }} role="alert">
            <span>{t('session.supervision.defaultsLoadFailed')}</span>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              disabled={saving || batchSwitching}
              onClick={() => { void supervisorDefaultsPref.reload().catch(() => undefined); }}
            >
              {t('common.refresh')}
            </button>
          </div>
        )}

        {canControlAutomaticSupervision && supervisorDefaultsPending && activeEditedExecutionPools !== null && (
          <div class="session-settings-field-help">{t('common.loading')}</div>
        )}

        {supervisorDefaultsExecutionPools.primaryDevelopmentPool.configs.length === 0 && (
          <div style={{ color: 'var(--light-warn, #fbbf24)', fontSize: 12 }}>
            {t('session.supervision.validation.modelRequired')}
          </div>
        )}
      </div>

      <div class="session-settings-card session-settings-card-session">
        <div class="session-settings-card-title">
          {t('session.supervision.sessionConfigTitle')}
        </div>

        {!canControlAutomaticSupervision ? (
          <div class="session-settings-field-help">{t('session.supervision.brainOnly')}</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div class="session-settings-audit-severities" data-testid="audit-blocking-severities">
              <div style={{ fontSize: 12, color: 'var(--light-text-muted, #94a3b8)', marginBottom: 4 }}>{t('session.supervision.auditBlockingSeverities')}</div>
              <div style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)', marginBottom: 6 }}>{t('session.supervision.auditBlockingSeveritiesHelp')}</div>
              {AUDIT_SEVERITY_LEVELS.map((level) => {
                const checked = supervisionAuditBlockingSeverities.includes(level);
                const locked = level === 'P0';
                return (
                  <label key={level} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12, color: 'var(--light-text-secondary, #cbd5e1)', marginBottom: 4 }}>
                    <input
                      type="checkbox"
                      data-testid={`audit-blocking-severity-${level}`}
                      checked={checked}
                      disabled={saving || locked}
                      title={locked ? t('session.supervision.auditBlockingSeveritiesAtLeastOne') : undefined}
                      onChange={(e) => {
                        const input = e.target as HTMLInputElement;
                        if (locked) {
                          input.checked = true;
                          return;
                        }
                        toggleAuditBlockingSeverity(level, input.checked);
                      }}
                    />
                    <span>
                      <strong>{level}</strong>{' '}
                      <span style={{ color: 'var(--light-text-muted, #94a3b8)' }} data-testid={`audit-blocking-severity-description-${level}`}>{t(`session.supervision.auditSeverity.${level}`)}</span>
                    </span>
                  </label>
                );
              })}
              <div
                data-testid="audit-non-finding-policy"
                style={{ marginTop: 8, padding: '8px 10px', borderRadius: 6, background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.045))', border: '1px solid var(--light-border, rgba(255, 255, 255, 0.10))', color: 'var(--light-text-muted, #94a3b8)', fontSize: 11, lineHeight: 1.5 }}
              >
                <strong style={{ color: 'var(--light-text-secondary, #cbd5e1)' }}>{t('session.supervision.auditNonFindingTitle')}</strong>
                <div>{t('session.supervision.auditNonFindingHelp')}</div>
              </div>
            </div>

            {isMainSession && (
              <TaskPairSettingsSection
                value={pairSettingsOf(supervision)}
                disabled={saving}
                onChange={(next) => setSupervision((prev) => ({
                  ...prev,
                  pairEngine: next.pairEngine,
                  pairMaxConcurrency: next.pairMaxConcurrency,
                }))}
              />
            )}
          </div>
        )}
      </div>

      {hasInvalidPersistedSupervision && (
        <div style={{ color: 'var(--light-warn, #fbbf24)', fontSize: 12 }}>
          {t('session.supervision.invalidStoredConfig')}
        </div>
      )}
    </div>
  ) : (
    <div style={{ color: 'var(--light-danger, #fca5a5)', fontSize: 12 }}>
      {t('session.supervision.unsupported')}
    </div>
  );

  const supervisionValid = useMemo(() => {
    if (!isSupportedTransport) return true;
    return globalDefaultsValid;
  }, [globalDefaultsValid, isSupportedTransport]);

  const dialog = (
    <div ref={overlayRef} class={`dialog-overlay session-settings-overlay${hasChildDialog ? ' has-child-dialog' : ''}${overlayYielded ? ' is-yielded' : ''}`} aria-hidden={overlayYielded ? 'true' : undefined} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="dialog session-settings-dialog">
        <div class="dialog-header session-settings-header">
          <span class="session-settings-title">
            {effectiveSurface === 'supervision' ? t('session.supervision.settingsTitle') : t('session.settings')}
          </span>
          <button
            type="button"
            class="dialog-close session-settings-close"
            aria-label={t('common.close')}
            title={t('common.close')}
            onClick={onClose}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>

        <div class="dialog-body session-settings-body">
          {effectiveSurface !== 'supervision' && <>
          {!nonDeveloperMode && (
          <>
          {/* Type */}
          <div class="session-settings-field">
            <div class="session-settings-label">{t('session.type')}</div>
            <select
              class="input"
              data-testid="session-agent-type"
              value={agentType}
              onInput={(e) => setAgentType((e.target as HTMLSelectElement).value as SessionAgentType)}
              onChange={(e) => setAgentType((e.target as HTMLSelectElement).value as SessionAgentType)}
              style={{ width: '100%' }}
              disabled={saving}
            >
              {SESSION_AGENT_TYPES.filter((value) => isSessionAgentTypeSelectable(value) || value === agentType).map((value) => {
                const optionDisabled = !isSessionAgentTypeSelectable(value);
                return (
                  <option key={value} value={value} disabled={optionDisabled} hidden={optionDisabled}>{renderTypeLabel(value)}</option>
                );
              })}
              {agentType && !(SESSION_AGENT_TYPES as readonly string[]).includes(agentType) && (
                <option key={agentType} value={agentType} disabled hidden>{renderTypeLabel(agentType)}</option>
              )}
            </select>
          </div>

          {/* Parent session (read-only, sub-session only) */}
          {parentSession && (
            <div class="session-settings-field">
              <div class="session-settings-label">{t('session.parentSession')}</div>
              <div class="session-settings-readonly">{parentSession}</div>
            </div>
          )}
          </>
          )}

          {/* Label */}
          <div class="session-settings-field">
            <div class="session-settings-label">{t('session.label')}</div>
            <input
              class="input"
              value={label}
              onInput={(e) => setLabel((e.target as HTMLInputElement).value)}
              style={{ width: '100%' }}
              disabled={saving}
            />
          </div>

          {/* Description */}
          <div class="session-settings-field">
            <div class="session-settings-label">{t('session.description')}</div>
            <textarea
              class="input"
              value={description}
              onInput={(e) => setDescription((e.target as HTMLTextAreaElement).value)}
              rows={3}
              style={{ width: '100%', resize: 'vertical' }}
              disabled={saving}
              placeholder={t('session.descriptionPlaceholder')}
            />
          </div>

          <div class="session-settings-field" data-testid="session-memory-center-entry">
            <button
              type="button"
              class="btn btn-secondary"
              data-testid="session-open-memory-center-btn"
              onClick={() => {
                const resolvedOrgId = resolveSessionOrgUnitId(orgUnitsState.bindings, {
                  serverId: serverId ?? null,
                  sessionName: sessionName ?? null,
                  parentSession: parentSession ?? null,
                  projectKey: orgProjectKey || projectKey || null,
                  canonicalProjectKey: orgCanonicalProjectKey || null,
                });
                openMemoryCenterPanel({
                  tab: 'important',
                  projectKey: orgCanonicalProjectKey || orgProjectKey || projectKey || null,
                  canonicalProjectKey: orgCanonicalProjectKey || null,
                  sessionName: sessionName ?? null,
                  parentSession: parentSession ?? null,
                  orgUnitId: resolvedOrgId,
                  serverId: serverId ?? null,
                  accountUserId: accountUserId ?? null,
                  sharedSession,
                });
              }}
            >
              {t('memoryCenter.entryLabel')}
            </button>
          </div>

          <SessionIdentityTabs
            serverId={serverId}
            sessionName={sessionName}
            parentSession={parentSession}
            projectKey={projectKey}
            orgProjectKey={orgProjectKey}
            orgCanonicalProjectKey={orgCanonicalProjectKey}
            pairTaskId={pairTaskId}
            ws={ws}
            disabled={saving}
            onGuidedSetup={canShowGuidedSetup ? handleGuidedIdentitySetup : undefined}
          />

          <div class="session-settings-field" data-testid="session-model-settings">
            <div class="session-settings-label">{t('session.modelSettings.label')}</div>
            <div class="session-settings-help">{t('session.modelSettings.help')}</div>
            {sessionModelSwitchSupported ? (
              <>
                <select
                  class="input"
                  aria-label={t('session.modelSettings.label')}
                  value={sessionModel}
                  disabled={saving || modelApplyState === 'applying'}
                  onInput={(event) => {
                    providerModelManuallySelectedRef.current = true;
                    setSessionModel((event.target as HTMLSelectElement).value);
                    setPendingSessionModel(null);
                    setModelApplyState('idle');
                    setModelApplyError('');
                  }}
                  style={{ width: '100%' }}
                >
                  {!sessionModel && <option value="">{t('session.modelSettings.default')}</option>}
                  {sessionModelOptions.map((modelId) => (
                    <option key={modelId} value={modelId}>{formatTransportModelLabel(sessionDynamicModelMap.get(modelId) ?? modelId)}</option>
                  ))}
                </select>
                <div class="session-settings-model-actions">
                  <span class="session-settings-field-help">
                    {t('session.modelSettings.current', {
                      model: appliedSessionModel || t('session.modelSettings.default'),
                    })}
                  </span>
                  <button
                    type="button"
                    class="btn btn-secondary"
                    onClick={() => { void handleApplySessionModel(); }}
                    disabled={
                      !ws
                      || agentType !== type
                      || !sessionModelDirty
                      || !sessionModel.trim()
                      || modelApplyState === 'applying'
                      || (modelApplyState === 'pending' && sessionModel.trim() === pendingSessionModel)
                    }
                  >
                    {modelApplyState === 'applying'
                      ? t('session.modelSettings.applying')
                      : t('session.modelSettings.apply')}
                  </button>
                </div>
                {sessionDynamicModels.loading && (
                  <div class="session-settings-field-help">{t('session.modelSettings.loading')}</div>
                )}
                {modelApplyState === 'pending' && pendingSessionModel && (
                  <div class="session-settings-notice" role="status">
                    {t('session.modelSettings.pendingNextTurn', { model: pendingSessionModel })}
                  </div>
                )}
                {modelApplyState === 'applied' && (
                  <div class="session-settings-success" role="status">{t('session.modelSettings.applied')}</div>
                )}
                {modelApplyState === 'error' && (
                  <div class="session-settings-error" role="alert">
                    {t('session.modelSettings.failed', { error: modelApplyError })}
                  </div>
                )}
              </>
            ) : (
              <div class="session-settings-notice">{t('session.modelSettings.unsupported')}</div>
            )}
          </div>

          {!nonDeveloperMode && (
            <div class="session-settings-field">
              <div class="session-settings-label">{t('session.workingDir')}</div>
              <div class="input-with-browse">
                <input
                  class="input"
                  value={initCwd}
                  style={{ opacity: 0.7, cursor: 'not-allowed' }}
                  disabled
                  readOnly
                  placeholder={t('session.workingDirPlaceholder')}
                />
                <CopyValueButton value={initCwd} testId="session-working-dir-copy" />
              </div>
            </div>
          )}
          </>}

          {!nonDeveloperMode && effectiveSurface !== 'session' && <div class="session-settings-section">
            <div class="session-settings-section-title">{t('session.supervision.title')}</div>
            {supervisionPanel}
            {isMainSession && (
              <AdvisoryCouncilSettingsSection
                serverId={serverId}
                sessionName={sessionName}
                isMainSession={isMainSession}
                brainAgentType={type}
                brainProviderFamily={resolvePeerAuditProviderFamily({ providerId, agentType: type })}
                brainModel={brainExecutionModel !== PEER_AUDIT_UNKNOWN_IDENTITY ? brainExecutionModel : undefined}
                availableModels={advisoryCouncilModelOptions}
                initialConfig={getAdvisoryCouncilConfigFromSession(transportConfig)}
                disabled={saving}
              />
            )}
          </div>}

          {copyGlobalNotice && (
            <div class="session-settings-success" role="status" data-testid="supervision-copy-device-success">
              {copyGlobalNotice}
            </div>
          )}
          {downgradeNotice && (
            <div class="session-settings-notice" role="status" data-testid="supervision-account-downgrade-notice">
              {downgradeNotice}
            </div>
          )}
          {error && <div class="session-settings-error">{error}</div>}
        </div>

        <div class="dialog-footer session-settings-footer">
          <button type="button" class="btn btn-secondary" onClick={onClose} disabled={saving || batchSwitching}>{t('common.cancel')}</button>
          <button type="button" class="btn btn-primary" onClick={handleSave} disabled={saving || batchSwitching || !hasChanges || (!nonDeveloperMode && effectiveSurface !== 'session' && (!supervisionValid || !globalDefaultsValid || globalDefaultsSaveBlocked))}>
            {saving ? t('common.loading') : t('common.save')}
          </button>
        </div>
      </div>
    </div>
  );
  if (nonDeveloperMode && surface === 'supervision') return null;
  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body);
}

type SupervisionSettingsDialogProps = Omit<Props, 'surface'> & { surface?: 'supervision' };

export function SupervisionSettingsDialog({ surface: _surface, ...props }: SupervisionSettingsDialogProps) {
  return <SessionSettingsDialog {...props} surface="supervision" />;
}
