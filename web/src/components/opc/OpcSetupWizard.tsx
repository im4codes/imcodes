import { useCallback, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ORG_INIT_BLUEPRINTS,
  ORG_INIT_BLUEPRINT_IDS,
  type OrgInitBlueprintId,
} from '@shared/org-init-blueprints.js';
import type { OpcRecommendedSkill } from '@shared/opc-capability-packs.js';
import { useAgentAvailability } from '../../hooks/useAgentAvailability.js';
import {
  useOrgUnitQuickLaunch,
  type LaunchCompletedInfo,
  type OrgQuickLaunchDraftNode,
  type OrgQuickLaunchServerOption,
  type OrgQuickLaunchWsLike,
} from '../../hooks/useOrgUnitQuickLaunch.js';
import {
  getOpcAppBridge,
  notifySidebarGroupByOrgEnabled,
  requestCeoPromptDraft,
  requestOpenMcpWithQuery,
  saveOpcBlueprintPref,
} from '../../stores/opc-hub-store.js';
import { OpcCouncilSeatChips } from './OpcDepartmentCouncilSummary.js';

const SIDEBAR_GROUP_BY_ORG_KEY = 'imcodes_sidebar_group_by_org';

function enableSidebarGroupByOrg(serverId?: string | null): void {
  try {
    const key = serverId ? `${SIDEBAR_GROUP_BY_ORG_KEY}:${serverId}` : SIDEBAR_GROUP_BY_ORG_KEY;
    localStorage.setItem(key, '1');
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  notifySidebarGroupByOrgEnabled();
}

export interface OpcSetupWizardProps {
  accountUserId?: string | null;
  selectedServerId?: string | null;
  onlineServers?: readonly OrgQuickLaunchServerOption[];
  ws?: OrgQuickLaunchWsLike | null;
  resolveServerWs?: (serverId: string) => OrgQuickLaunchWsLike | null;
  existingProjectNamesByServer?: Readonly<Record<string, readonly string[]>>;
  onSpawnMainSession?: (params: {
    serverId: string;
    project: string;
    dir: string;
    agentType: string;
    requestedModel?: string;
    preflightExisting?: boolean;
  }) => Promise<string>;
  onLaunchStarted?: () => void;
  onDone: () => void;
  onClose: () => void;
}

const OPC_WIZARD_BLUEPRINTS = ORG_INIT_BLUEPRINTS.filter(
  (bp) => bp.audience === 'opc_business' || bp.id === ORG_INIT_BLUEPRINT_IDS.BLANK_CUSTOM,
);

export function OpcSetupWizard({
  accountUserId,
  selectedServerId,
  onlineServers = [],
  ws,
  resolveServerWs,
  existingProjectNamesByServer,
  onSpawnMainSession,
  onLaunchStarted,
  onDone,
  onClose,
}: OpcSetupWizardProps) {
  const { t } = useTranslation();
  const [step, setStep] = useState<1 | 2>(1);
  const [companyName, setCompanyName] = useState('');
  const [installSkillsChecked, setInstallSkillsChecked] = useState(true);
  const [selectedSkillIds, setSelectedSkillIds] = useState<Set<string> | null>(null);
  const [completedInfo, setCompletedInfo] = useState<LaunchCompletedInfo | null>(null);

  const [targetServerOverride, setTargetServerOverride] = useState<string | null>(null);
  const defaultTargetServerId = useMemo(() => {
    if (selectedServerId && onlineServers.some((s) => s.id === selectedServerId && s.online)) {
      return selectedServerId;
    }
    return onlineServers.find((s) => s.online)?.id ?? selectedServerId ?? '';
  }, [onlineServers, selectedServerId]);
  const probeServerId = (
    targetServerOverride
    && (onlineServers.length === 0 || onlineServers.some((s) => s.id === targetServerOverride))
  )
    ? targetServerOverride
    : defaultTargetServerId;
  const activeWs = useMemo(() => {
    if (!probeServerId) return null;
    if (resolveServerWs) return resolveServerWs(probeServerId);
    return probeServerId === selectedServerId ? (ws ?? null) : null;
  }, [probeServerId, resolveServerWs, selectedServerId, ws]);

  const availabilityState = useAgentAvailability((activeWs ?? null) as never, { enabled: Boolean(activeWs) });
  const effectiveAvailability = activeWs && !availabilityState.detecting ? availabilityState.availability : null;

  const launch = useOrgUnitQuickLaunch({
    initialBlueprintId: ORG_INIT_BLUEPRINT_IDS.GENERAL_OWNER,
    accountUserId,
    selectedServerId: probeServerId,
    onlineServers,
    availability: effectiveAvailability,
    requireVerifiedLogin: true,
    ws,
    resolveServerWs,
    existingProjectNamesByServer,
    onSpawnMainSession,
  });
  const loginCheckPending = Boolean(activeWs && (availabilityState.detecting || effectiveAvailability === null));
  const loginBlocked = !activeWs || loginCheckPending || launch.usableAgentCount === null || launch.usableAgentCount === 0;

  const defaultSelectedSkills = useMemo<OpcRecommendedSkill[]>(() => {
    return launch.pack.skills.filter((s) => s.defaultSelected);
  }, [launch.pack.skills]);

  const effectiveSelectedSkills = useMemo<OpcRecommendedSkill[]>(() => {
    if (!installSkillsChecked) return [];
    if (!selectedSkillIds) return defaultSelectedSkills;
    return launch.pack.skills.filter((s) => selectedSkillIds.has(s.id));
  }, [defaultSelectedSkills, installSkillsChecked, launch.pack.skills, selectedSkillIds]);

  const handleSelectBlueprint = (id: OrgInitBlueprintId) => {
    launch.selectBlueprint(id);
    setSelectedSkillIds(null);
  };

  const toggleSkill = (skillId: string) => {
    setSelectedSkillIds((prev) => {
      const base = prev ?? new Set(defaultSelectedSkills.map((s) => s.id));
      const next = new Set(base);
      if (next.has(skillId)) next.delete(skillId);
      else next.add(skillId);
      return next;
    });
  };

  const buildWizardNodes = (): OrgQuickLaunchDraftNode[] => {
    const trimmedCompany = companyName.trim();
    const bp = launch.activeBlueprint;
    const baseNodes = bp.nodes.map((n, idx) => {
      const isRoot = n.parentRefId === null;
      return {
        refId: n.refId,
        parentRefId: n.parentRefId,
        kind: n.kind,
        name: isRoot && trimmedCompany ? trimmedCompany : t(n.nameKey),
        identityContent: t(n.identityKey),
        sortOrder: n.sortOrder ?? idx * 10,
        spawnMainSession: false,
      };
    });
    let spawnedDepts = 0;
    const workbenchSet = new Set(bp.workbenchRefIds ?? []);
    return baseNodes.map((node) => {
      if (node.parentRefId === null) {
        return { ...node, spawnMainSession: true };
      }
      const preferred = bp.nodes.find((b) => b.refId === node.refId)?.recommendedSpawnMain || workbenchSet.has(node.refId);
      if (preferred && spawnedDepts < 2) {
        spawnedDepts += 1;
        return { ...node, spawnMainSession: true };
      }
      return node;
    });
  };

  // Idempotent post-launch finalizer shared by initial launch and retry success.
  const finalizeLaunch = useCallback((doneInfo: LaunchCompletedInfo, nodes: readonly OrgQuickLaunchDraftNode[]) => {
    setCompletedInfo(doneInfo);
    enableSidebarGroupByOrg(doneInfo.serverId);

    const rootNode = nodes.find((n) => n.parentRefId === null) ?? nodes[0];
    const rootUnitId = rootNode ? doneInfo.createdByRefId[rootNode.refId] : null;
    saveOpcBlueprintPref(rootUnitId, doneInfo.blueprintId);

    const bp = launch.activeBlueprint;
    const orderedRefs = [
      ...nodes.filter((n) => n.parentRefId === null).map((n) => n.refId),
      ...(bp.workbenchRefIds ?? []).filter((refId) => nodes.some((n) => n.refId === refId && n.parentRefId !== null)),
      ...nodes.filter((n) => n.spawnMainSession && n.parentRefId !== null).map((n) => n.refId),
    ];
    const uniqueRefs = [...new Set(orderedRefs)];
    const itemsToPin = uniqueRefs
      .map((refId) => {
        const spawned = doneInfo.spawnedByRefId[refId];
        const node = nodes.find((n) => n.refId === refId);
        if (!spawned || !node) return null;
        return {
          serverId: spawned.serverId,
          sessionName: spawned.sessionName,
          label: node.name,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    if (itemsToPin.length > 0) {
      getOpcAppBridge().pinTargetsToAggregate?.(itemsToPin, true);
    }
  }, [launch.activeBlueprint]);

  const handleLaunch = async () => {
    if (loginBlocked) {
      launch.setBatchError(t('opcHub.wizard.noAiLoggedInHint'));
      return;
    }
    const nodes = buildWizardNodes();
    launch.setDraftNodes(nodes);
    onLaunchStarted?.();
    setStep(2);
    const info = await launch.runInitialization({
      nodeOverrides: nodes,
      autoConfigureCouncil: true,
      skillsToInstall: effectiveSelectedSkills,
    });
    if (info) {
      finalizeLaunch(info, nodes);
    }
  };

  const handleRetryNode = async (node: OrgQuickLaunchDraftNode) => {
    const info = await launch.retryNode(node, {
      autoConfigureCouncil: true,
    });
    if (info) {
      finalizeLaunch(info, launch.draftNodes);
    }
  };

  const rootSpawned = useMemo(() => {
    if (!completedInfo) return null;
    const rootNode = launch.draftNodes.find((n) => n.parentRefId === null) ?? launch.draftNodes[0];
    return rootNode ? completedInfo.spawnedByRefId[rootNode.refId] ?? null : null;
  }, [completedInfo, launch.draftNodes]);

  const starterPrompts = useMemo(() => {
    const keys = launch.activeBlueprint.starterPromptKeys ?? [];
    return keys.slice(0, 3).map((key) => t(key));
  }, [launch.activeBlueprint.starterPromptKeys, t]);

  const handleStarterClick = (prompt: string) => {
    requestCeoPromptDraft({
      serverId: rootSpawned?.serverId ?? launch.targetServerId,
      sessionName: rootSpawned?.sessionName ?? null,
      prompt,
    });
    onClose();
  };

  return (
    <div class="opc-wizard" data-testid="opc-setup-wizard">
      {step === 1 && (
        <div class="opc-wizard-body">
          <div class="opc-wizard-intro">
            <h3>{t('opcHub.wizard.headline')}</h3>
            <p class="opc-muted">{t('opcHub.wizard.subhead')}</p>
          </div>

          {loginCheckPending && (
            <div class="opc-preflight-banner" role="status" data-testid="opc-wizard-probing-banner">
              <span>{t('common.loading', 'Checking available AI logins...')}</span>
            </div>
          )}

          {!loginCheckPending && (!activeWs || launch.usableAgentCount === 0) && (
            <div class="opc-preflight-banner" role="status" data-testid="opc-wizard-no-ai-banner">
              <span>{t('opcHub.wizard.noAiLoggedInHint')}</span>
              <button
                type="button"
                class="opc-btn opc-btn-ghost opc-btn-xs"
                data-testid="opc-wizard-refresh-ai-btn"
                disabled={!activeWs}
                onClick={() => availabilityState.refresh(true)}
              >
                {t('common.refresh', 'Refresh')}
              </button>
            </div>
          )}

          {launch.batchError && (
            <div class="org-error-banner" role="alert" data-testid="opc-wizard-step1-error">
              {launch.batchError}
            </div>
          )}

          <div class="opc-blueprint-grid" role="radiogroup" aria-label={t('opcHub.wizard.pickIndustry')}>
            {OPC_WIZARD_BLUEPRINTS.map((bp) => {
              const selected = launch.blueprintId === bp.id;
              return (
                <button
                  key={bp.id}
                  type="button"
                  class={`opc-blueprint-card${selected ? ' is-selected' : ''}`}
                  data-testid={`opc-wizard-blueprint-${bp.id}`}
                  aria-pressed={selected}
                  onClick={() => handleSelectBlueprint(bp.id)}
                >
                  <strong class="opc-blueprint-title">{t(bp.titleKey)}</strong>
                  <span class="opc-blueprint-desc">{t(bp.descriptionKey)}</span>
                </button>
              );
            })}
          </div>

          <label class="opc-field opc-company-name-field">
            <span>{t('opcHub.wizard.companyNameLabel')}</span>
            <input
              class="input"
              data-testid="opc-wizard-company-name"
              value={companyName}
              placeholder={t(launch.activeBlueprint.titleKey)}
              onInput={(e) => setCompanyName((e.target as HTMLInputElement).value)}
            />
          </label>

          <details class="opc-compact-details" data-testid="opc-wizard-dept-preview">
            <summary>
              {t('opcHub.wizard.deptPreviewSummary', {
                count: launch.activeBlueprint.nodes.length,
                names: launch.activeBlueprint.nodes.map((n) => t(n.nameKey)).join(' · '),
              })}
            </summary>
            <ul class="opc-preview-list">
              {launch.activeBlueprint.nodes.map((node) => (
                <li key={node.refId}>
                  <strong>{t(node.nameKey)}</strong>
                  <span>{t(node.identityKey)}</span>
                </li>
              ))}
            </ul>
          </details>

          <details class="opc-compact-details" data-testid="opc-wizard-skill-pack">
            <summary class="opc-skill-strip-summary">
              <label class="opc-inline-check" onClick={(e) => e.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={installSkillsChecked}
                  data-testid="opc-wizard-install-skills-toggle"
                  onChange={(e) => setInstallSkillsChecked((e.target as HTMLInputElement).checked)}
                />
                <span>
                  {t('opcHub.wizard.skillPackSummary', {
                    count: effectiveSelectedSkills.length,
                    total: launch.pack.skills.length,
                  })}
                </span>
              </label>
            </summary>
            <div class="opc-skill-pick-list">
              {launch.pack.skills.map((skill) => {
                const checked = installSkillsChecked && (selectedSkillIds ? selectedSkillIds.has(skill.id) : skill.defaultSelected);
                return (
                  <label key={skill.id} class="opc-skill-pick-row">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!installSkillsChecked}
                      onChange={() => toggleSkill(skill.id)}
                    />
                    <span class="opc-skill-pick-copy">
                      <strong>{t(skill.titleKey, { defaultValue: skill.name })}</strong>
                      <small>{t(skill.summaryKey, { defaultValue: '' })}</small>
                    </span>
                  </label>
                );
              })}
            </div>
          </details>

          <div class="opc-wizard-footer">
            <details class="opc-advanced-details" data-testid="opc-wizard-advanced">
              <summary>{t('opcHub.wizard.advancedOptions')}</summary>
              <div class="opc-advanced-grid">
                <label class="opc-field">
                  <span>{t('orgUnits.wizard.serverLabel')}</span>
                  <select
                    class="input"
                    data-testid="opc-wizard-server-select"
                    value={launch.targetServerId}
                    onChange={(e) => {
                      const nextId = (e.target as HTMLSelectElement).value;
                      setTargetServerOverride(nextId);
                      launch.setTargetServerId(nextId);
                    }}
                  >
                    {onlineServers.map((srv) => (
                      <option key={srv.id} value={srv.id} disabled={!srv.online}>
                        {srv.name}{srv.online ? '' : ` (${t('orgUnits.wizard.offlineTag')})`}
                      </option>
                    ))}
                    {!onlineServers.some((s) => s.id === launch.targetServerId) && launch.targetServerId && (
                      <option value={launch.targetServerId}>{launch.targetServerId}</option>
                    )}
                  </select>
                </label>
                <label class="opc-field">
                  <span>{t('orgUnits.wizard.agentTypeLabel')}</span>
                  <select
                    class="input"
                    data-testid="opc-wizard-agent-select"
                    value={launch.agentType}
                    onChange={(e) => launch.setAgentType((e.target as HTMLSelectElement).value)}
                  >
                    {(launch.usableAgentOptions.length > 0 ? launch.usableAgentOptions : launch.agentOptions).map((opt) => (
                      <option key={opt.id} value={opt.id}>{opt.label}</option>
                    ))}
                  </select>
                </label>
                <label class="opc-field">
                  <span>{t('orgUnits.wizard.baseDirLabel')}</span>
                  <input
                    class="input"
                    value={launch.baseWorkspaceDir}
                    placeholder={t('orgUnits.wizard.baseDirPlaceholder')}
                    onInput={(e) => launch.setBaseWorkspaceDir((e.target as HTMLInputElement).value)}
                  />
                </label>
                <label class="opc-field">
                  <span>{t('orgUnits.wizard.modelLabel')}</span>
                  <input
                    class="input"
                    value={launch.requestedModel}
                    placeholder={t('orgUnits.wizard.modelPlaceholder')}
                    onInput={(e) => launch.setRequestedModel((e.target as HTMLInputElement).value)}
                  />
                </label>
              </div>
            </details>

            <button
              type="button"
              class="opc-btn opc-btn-primary opc-btn-lg"
              data-testid="opc-wizard-launch-btn"
              disabled={launch.running || loginBlocked}
              onClick={() => { void handleLaunch(); }}
            >
              {t('opcHub.wizard.launchBtn')}
            </button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div class="opc-wizard-body" data-testid="opc-wizard-step2">
          <div class="opc-progress-head">
            <h3>
              {launch.running
                ? t('opcHub.wizard.launchingTitle')
                : t('opcHub.wizard.readyTitle', { ready: launch.readyCount, total: launch.totalCount })}
            </h3>
            {launch.councilConfigured && (
              <span class="opc-mini-badge is-ready" data-testid="opc-wizard-council-ready">
                {t('opcHub.wizard.councilReadyBadge')}
              </span>
            )}
          </div>

          {launch.councilConfigured && launch.councilConfig && (
            <OpcCouncilSeatChips
              config={launch.councilConfig}
              testIdPrefix="opc-wizard-council-summary"
              compact
            />
          )}

          {launch.batchError && (
            <div class="org-error-banner" role="alert">
              {launch.batchError}
            </div>
          )}

          <div class="org-progress-list">
            {launch.draftNodes.map((node) => {
              const prog = launch.progressByRef[node.refId] ?? { status: node.spawnMainSession ? 'pending' : 'done' };
              return (
                <div key={node.refId} class="org-progress-row" data-testid={`opc-wizard-progress-${node.refId}`}>
                  <div class="opc-progress-label">
                    <strong>{node.name}</strong>
                    {!node.spawnMainSession && (
                      <span class="opc-mini-badge">{t('opcHub.status.standby')}</span>
                    )}
                    {prog.error && <span class="opc-error-text">{prog.error}</span>}
                  </div>
                  <div class="opc-progress-actions">
                    <span class={`org-progress-status is-${prog.status}`}>
                      {t(`orgUnits.wizard.status.${prog.status}`)}
                    </span>
                    {prog.status === 'error' && launch.createdByRefId && (
                      <button
                        type="button"
                        class="opc-btn opc-btn-ghost opc-btn-xs"
                        data-testid={`opc-wizard-retry-${node.refId}`}
                        disabled={launch.running}
                        onClick={() => { void handleRetryNode(node); }}
                      >
                        {t('orgUnits.wizard.retryNode')}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {effectiveSelectedSkills.length > 0 && (
            <div class="opc-skill-status-card" data-testid="opc-wizard-skill-status">
              <span>
                {!launch.skillInstallState.done
                  ? t('opcHub.skills.installing')
                  : t('opcHub.skills.packResult', {
                      installed: launch.skillInstallState.installedCount,
                      skipped: launch.skillInstallState.skippedCount,
                      failed: launch.skillInstallState.failedSkills.length,
                    })}
              </span>
              {launch.skillInstallState.done && launch.skillInstallState.failedSkills.length > 0 && (
                <button
                  type="button"
                  class="opc-btn opc-btn-ghost opc-btn-xs"
                  data-testid="opc-wizard-retry-skills"
                  onClick={() => { void launch.retryFailedSkills(); }}
                >
                  {t('opcHub.skills.retryFailed')}
                </button>
              )}
            </div>
          )}

          {completedInfo && starterPrompts.length > 0 && (
            <div class="opc-starter-section" data-testid="opc-wizard-starters">
              <div class="opc-section-label">{t('opcHub.wizard.starterPromptsTitle')}</div>
              <div class="opc-starter-list">
                {starterPrompts.map((prompt, idx) => (
                  <button
                    key={idx}
                    type="button"
                    class="opc-starter-chip"
                    data-testid={`opc-wizard-starter-${idx}`}
                    onClick={() => handleStarterClick(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          )}

          {completedInfo && launch.pack.mcps.length > 0 && (
            <div class="opc-mcp-quick-row" data-testid="opc-wizard-mcp-row">
              <span class="opc-muted">{t('opcHub.wizard.optionalMcpHint')}</span>
              <div class="opc-mcp-quick-btns">
                {launch.pack.mcps.slice(0, 3).map((mcp) => (
                  <button
                    key={mcp.id}
                    type="button"
                    class="opc-btn opc-btn-ghost opc-btn-xs"
                    onClick={() => {
                      requestOpenMcpWithQuery(mcp.registryQuery);
                      onClose();
                    }}
                  >
                    {t(mcp.titleKey, { defaultValue: mcp.registryQuery })}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div class="opc-wizard-footer">
            {launch.batchError && !launch.createdByRefId && !launch.running ? (
              <button type="button" class="opc-btn opc-btn-ghost" onClick={() => setStep(1)}>
                {t('orgUnits.wizard.back')}
              </button>
            ) : <span />}
            <button
              type="button"
              class="opc-btn opc-btn-primary"
              data-testid="opc-wizard-enter-hub-btn"
              disabled={launch.running}
              onClick={onDone}
            >
              {t('opcHub.wizard.enterHub')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
