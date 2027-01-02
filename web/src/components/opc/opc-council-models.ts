import type { AgentAvailabilityMap } from '@shared/agent-availability.js';
import type { OrgUnitRecord } from '@shared/org-units.js';
import {
  PEER_AUDIT_UNKNOWN_IDENTITY,
  resolvePeerAuditNormalizedModelId,
  resolvePeerAuditProviderFamily,
} from '@shared/peer-audit.js';
import {
  formatTransportModelLabel,
  getStaticFallbackModels,
  readCachedTransportModels,
  resolveTransportModelCatalogKey,
  type CachedTransportModelCatalog,
} from '../../hooks/useTransportModels.js';
import type { WsClient } from '../../ws-client.js';
import {
  buildSelectableOrgAgentTypes,
  isAgentAvailabilityEntryUsable,
} from '../../hooks/useOrgUnitQuickLaunch.js';
import type { AdvisoryCouncilModelOption } from '../AdvisoryCouncilSettingsSection.js';

export interface DepartmentCouncilSessionMeta {
  name: string;
  state?: string;
  agentType?: string | null;
  activeModel?: string | null;
  requestedModel?: string | null;
  transportConfig?: { providerId?: unknown } | null;
}

export type DepartmentCouncilAvailabilityStatus =
  | 'ready'
  | 'loading'
  | 'empty'
  | 'unavailable';

export interface DepartmentCouncilModelContext {
  brainAgentType?: string;
  brainProviderFamily?: string;
  brainModel?: string;
  availableModels: AdvisoryCouncilModelOption[];
  availabilityStatus: DepartmentCouncilAvailabilityStatus;
}

export interface BuildAvailableCouncilModelsInput {
  serverSessions?: readonly DepartmentCouncilSessionMeta[];
  availability?: AgentAvailabilityMap | null;
  availabilityDetecting?: boolean;
  availabilityFailed?: boolean;
  hasHostConnection?: boolean;
  targetWs?: WsClient | null;
  targetServerId?: string | null;
  boundSessionName?: string;
  brainAgentType?: string;
  dynamicCatalogs?: Readonly<Record<string, CachedTransportModelCatalog | null>>;
}

export interface AvailableCouncilModelsResult {
  availableModels: AdvisoryCouncilModelOption[];
  availabilityStatus: DepartmentCouncilAvailabilityStatus;
}

/**
 * Build selectable `agentType · model` options strictly from the host's live
 * availability probe and cached/live transport model catalogs.
 * Shared between OPC department settings and the Quick Collab Advisory Council tab.
 */
export function buildAvailableCouncilModels(
  input: BuildAvailableCouncilModelsInput,
): AvailableCouncilModelsResult {
  const {
    serverSessions = [],
    availability,
    availabilityDetecting = false,
    availabilityFailed = false,
    hasHostConnection = true,
    targetWs = null,
    targetServerId = null,
    boundSessionName = '',
    brainAgentType,
    dynamicCatalogs,
  } = input;

  const selectableAgents = buildSelectableOrgAgentTypes();
  const labelByAgent = new Map<string, string>();
  for (const agent of selectableAgents) {
    labelByAgent.set(agent.id, agent.label);
  }

  const availableModels: AdvisoryCouncilModelOption[] = [];
  const seen = new Set<string>();
  const pushOption = (
    agentType: string,
    providerFamily: string,
    model: string,
    modelLabel?: string,
  ) => {
    const cleanAgent = agentType.trim();
    const cleanModel = model.trim();
    if (!cleanAgent || !cleanModel) return;
    const key = `${cleanAgent}\0${cleanModel}`;
    if (seen.has(key)) return;
    seen.add(key);
    const agentLabel = labelByAgent.get(cleanAgent) ?? cleanAgent;
    const displayModel = modelLabel ? formatTransportModelLabel(modelLabel) : formatTransportModelLabel(cleanModel);
    availableModels.push({
      agentType: cleanAgent,
      providerFamily: providerFamily || resolvePeerAuditProviderFamily({ agentType: cleanAgent }),
      model: cleanModel,
      label: `${agentLabel} · ${displayModel}`,
    });
  };

  if (availabilityDetecting) {
    return { availableModels: [], availabilityStatus: 'loading' };
  }

  if (availabilityFailed) {
    return { availableModels: [], availabilityStatus: 'unavailable' };
  }

  if (availability) {
    const usableAgents = selectableAgents.filter((a) => isAgentAvailabilityEntryUsable(availability[a.id]));
    if (usableAgents.length === 0) {
      return { availableModels: [], availabilityStatus: 'empty' };
    }

    const usableSet = new Set(usableAgents.map((a) => a.id));
    for (const session of serverSessions) {
      const sAgent = session.agentType?.trim();
      if (!sAgent || !usableSet.has(sAgent)) continue;
      const sModel = resolvePeerAuditNormalizedModelId({
        activeModel: session.activeModel,
        requestedModel: session.requestedModel,
      });
      if (sModel === PEER_AUDIT_UNKNOWN_IDENTITY) continue;
      const sFamily = resolvePeerAuditProviderFamily({
        providerId: typeof session.transportConfig?.providerId === 'string'
          ? session.transportConfig.providerId
          : undefined,
        agentType: sAgent,
      });
      pushOption(sAgent, sFamily, sModel);
    }

    const effectiveTargetScope = targetServerId?.trim() || null;
    for (const agent of usableAgents) {
      const liveLoaded = dynamicCatalogs?.[agent.id];
      const { scope, catalogIdentity } = resolveTransportModelCatalogKey(targetWs, agent.id, {
        targetScope: effectiveTargetScope,
      });
      const scopedCached = readCachedTransportModels(catalogIdentity, agent.id, scope);
      const sessionScopedCached = (boundSessionName && brainAgentType === agent.id)
        ? (() => {
            const key = resolveTransportModelCatalogKey(targetWs, agent.id, {
              sessionName: boundSessionName,
              targetScope: effectiveTargetScope,
            });
            return readCachedTransportModels(key.catalogIdentity, agent.id, key.scope);
          })()
        : null;
      const preferredCatalog = (liveLoaded?.hasLiveCatalog && liveLoaded.models.length > 0)
        ? liveLoaded
        : (sessionScopedCached?.hasLiveCatalog && sessionScopedCached.models.length > 0)
          ? sessionScopedCached
          : (scopedCached?.hasLiveCatalog && scopedCached.models.length > 0)
            ? scopedCached
            : (liveLoaded?.models.length ? liveLoaded : (scopedCached?.models.length ? scopedCached : null));
      const fallback = getStaticFallbackModels(agent.id);
      const models = (preferredCatalog?.models?.length ? preferredCatalog.models : fallback?.models) ?? [];
      const family = resolvePeerAuditProviderFamily({ agentType: agent.id });
      for (const m of models) {
        pushOption(agent.id, family, m.id, formatTransportModelLabel(m));
      }
    }

    return {
      availableModels,
      availabilityStatus: availableModels.length > 0 ? 'ready' : 'empty',
    };
  }

  if (!hasHostConnection) {
    return { availableModels: [], availabilityStatus: 'unavailable' };
  }

  return { availableModels: [], availabilityStatus: 'loading' };
}

/**
 * Resolve Brain identity and selectable heterogeneous advisor model options for
 * a department's `AdvisoryCouncilSettingsSection` strictly from the department's
 * OWN host session list and availability probe.
 *
 * When `availability` has resolved with zero usable/logged-in agents, this
 * helper deliberately returns `availableModels: []` and `availabilityStatus: 'empty'`
 * instead of silently falling back to unusable static models.
 */
export function buildDepartmentCouncilContext(input: {
  unit: OrgUnitRecord;
  serverSessions?: readonly DepartmentCouncilSessionMeta[];
  availability?: AgentAvailabilityMap | null;
  availabilityDetecting?: boolean;
  availabilityFailed?: boolean;
  hasHostConnection?: boolean;
  targetWs?: WsClient | null;
  targetServerId?: string | null;
  dynamicCatalogs?: Readonly<Record<string, CachedTransportModelCatalog | null>>;
}): DepartmentCouncilModelContext {
  const {
    unit,
    serverSessions = [],
    availability,
    availabilityDetecting = false,
    availabilityFailed = false,
    hasHostConnection = true,
    targetWs = null,
    targetServerId,
    dynamicCatalogs,
  } = input;

  const boundSessionName = unit.headSessionKey?.trim() ?? '';
  const headSession = boundSessionName
    ? serverSessions.find((s) => s.name === boundSessionName)
    : undefined;

  const brainAgentType = headSession?.agentType?.trim() || undefined;
  const brainProviderFamily = brainAgentType
    ? resolvePeerAuditProviderFamily({
        providerId: typeof headSession?.transportConfig?.providerId === 'string'
          ? headSession.transportConfig.providerId
          : undefined,
        agentType: brainAgentType,
      })
    : undefined;
  const normalizedBrainModel = headSession
    ? resolvePeerAuditNormalizedModelId({
        activeModel: headSession.activeModel,
        requestedModel: headSession.requestedModel,
      })
    : PEER_AUDIT_UNKNOWN_IDENTITY;
  const brainModel = normalizedBrainModel !== PEER_AUDIT_UNKNOWN_IDENTITY
    ? normalizedBrainModel
    : undefined;

  const { availableModels, availabilityStatus } = buildAvailableCouncilModels({
    serverSessions,
    availability,
    availabilityDetecting,
    availabilityFailed,
    hasHostConnection,
    targetWs,
    targetServerId: targetServerId?.trim() || unit.headServerId?.trim() || null,
    boundSessionName,
    brainAgentType,
    dynamicCatalogs,
  });

  return {
    brainAgentType,
    brainProviderFamily,
    brainModel,
    availableModels,
    availabilityStatus,
  };
}
