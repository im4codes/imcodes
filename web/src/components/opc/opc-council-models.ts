import type { AgentAvailabilityMap } from '@shared/agent-availability.js';
import type { OrgUnitRecord } from '@shared/org-units.js';
import {
  PEER_AUDIT_UNKNOWN_IDENTITY,
  resolvePeerAuditNormalizedModelId,
  resolvePeerAuditProviderFamily,
} from '@shared/peer-audit.js';
import type { SessionInfo } from '../../types.js';
import {
  formatTransportModelLabel,
  getStaticFallbackModels,
  readCachedTransportModels,
} from '../../hooks/useTransportModels.js';
import {
  buildSelectableOrgAgentTypes,
  isAgentAvailabilityEntryUsable,
} from '../../hooks/useOrgUnitQuickLaunch.js';
import type { AdvisoryCouncilModelOption } from '../AdvisoryCouncilSettingsSection.js';

export interface DepartmentCouncilModelContext {
  brainAgentType?: string;
  brainProviderFamily?: string;
  brainModel?: string;
  availableModels: AdvisoryCouncilModelOption[];
}

/**
 * Resolve Brain identity and selectable heterogeneous advisor model options for
 * a department's `AdvisoryCouncilSettingsSection` inside OPC Hub.
 *
 * Sources (deduplicated, preserving live sessions first):
 * 1. Live sessions on the current/bound server (including the department head).
 * 2. Cached dynamic transport model catalogs & static fallbacks for usable
 *    (or selectable, when availability is still unavailable) agent types.
 */
export function buildDepartmentCouncilContext(input: {
  unit: OrgUnitRecord;
  sessions?: readonly SessionInfo[];
  availability?: AgentAvailabilityMap | null;
}): DepartmentCouncilModelContext {
  const { unit, sessions = [], availability } = input;
  const boundSessionName = unit.headSessionKey?.trim() ?? '';
  const headSession = boundSessionName
    ? sessions.find((s) => s.name === boundSessionName)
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

  for (const session of sessions) {
    const sAgent = session.agentType?.trim();
    if (!sAgent) continue;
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

  const candidateAgents = availability
    ? selectableAgents.filter((a) => isAgentAvailabilityEntryUsable(availability[a.id]))
    : selectableAgents;
  const fallbackAgents = candidateAgents.length > 0 ? candidateAgents : selectableAgents;

  for (const agent of fallbackAgents) {
    const cached = readCachedTransportModels(agent.id);
    const fallback = getStaticFallbackModels(agent.id);
    const models = (cached?.models?.length ? cached.models : fallback?.models) ?? [];
    const family = resolvePeerAuditProviderFamily({ agentType: agent.id });
    for (const m of models) {
      pushOption(agent.id, family, m.id, formatTransportModelLabel(m));
    }
  }

  return {
    brainAgentType,
    brainProviderFamily,
    brainModel,
    availableModels,
  };
}
