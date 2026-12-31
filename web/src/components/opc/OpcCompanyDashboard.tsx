import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  deriveOrgDispatchDisplayState,
  ORG_DISPATCH_DERIVED_BADGE,
} from '@shared/org-dispatches.js';
import {
  OPC_CAPABILITY_BLUEPRINT_IDS,
  isOpcSkillInstalled,
  recommendOpcCapabilitiesForDepartment,
  type OpcCapabilityBlueprintId,
} from '@shared/opc-capability-packs.js';
import { ORG_INIT_BLUEPRINTS } from '@shared/org-init-blueprints.js';
import type { OrgUnitRecord } from '@shared/org-units.js';
import type { AgentSkillEntry } from '@shared/agent-skills.js';
import { listAgentSkills } from '../../api/agent-skills.js';
import { updateOrgUnitApi } from '../../org-units-api.js';
import { applyOrgUnitsSnapshot, useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { useOrgDispatches } from '../../stores/org-dispatches-store.js';
import {
  getOpcAppBridge,
  requestCeoPromptDraft,
  requestOpenMcpWithQuery,
} from '../../stores/opc-hub-store.js';
import { OpcCapabilityPackPanel } from './OpcCapabilityPackPanel.js';
import {
  AddDepartmentModal,
  DepartmentCouncilModal,
  EditDepartmentModal,
  EquipDepartmentSkillsModal,
} from './OpcDepartmentQuickModals.js';
import { OrgDispatchChatCard } from './OrgDispatchChatCard.js';

export interface OpcCompanyDashboardProps {
  accountUserId?: string | null;
  selectedServerId?: string | null;
  onOpenAdvancedManager: () => void;
  onOpenSetupWizard: () => void;
  onClose: () => void;
}

/**
 * Configured "OPC 2.0 · 一人集团" Hub Dashboard:
 * - Top bar: Company name + Company General Rules + Add Department + Dev View.
 * - Block 1: Department Card Wall with live skill-readiness badges & quick actions.
 * - Block 2: Running tasks across departments with filter chips (zero raw IDs).
 * - Block 3: Needs-decision & alerts rail.
 * - Block 4: Mounted Industry Capability Pack panel (Skills + MCP handoff).
 * - Block 5: One-sentence CEO Office starter prompts.
 */
export function OpcCompanyDashboard({
  accountUserId,
  selectedServerId,
  onOpenAdvancedManager,
  onOpenSetupWizard,
  onClose,
}: OpcCompanyDashboardProps) {
  const { t } = useTranslation();
  const orgState = useOrgUnitsSnapshot({ accountUserId });
  const dispatchState = useOrgDispatches({ accountUserId, serverId: selectedServerId });

  const rootUnit = useMemo<OrgUnitRecord | null>(() => {
    return orgState.units.find((u) => u.parentId === null) ?? orgState.units[0] ?? null;
  }, [orgState.units]);

  const unitsById = useMemo(() => {
    const map = new Map<string, OrgUnitRecord>();
    for (const u of orgState.units) map.set(u.id, u);
    return map;
  }, [orgState.units]);

  const [companyRulesDraft, setCompanyRulesDraft] = useState(rootUnit?.identityContent ?? '');
  const [rulesSaving, setRulesSaving] = useState(false);
  const [rulesSavedNotice, setRulesSavedNotice] = useState(false);
  const [deptFilterId, setDeptFilterId] = useState<string>('all');
  const [installedSkills, setInstalledSkills] = useState<AgentSkillEntry[]>([]);
  const [activeBlueprintId, setActiveBlueprintId] = useState<OpcCapabilityBlueprintId>(
    OPC_CAPABILITY_BLUEPRINT_IDS.GENERAL_OWNER,
  );

  const [editingUnit, setEditingUnit] = useState<OrgUnitRecord | null>(null);
  const [addingDept, setAddingDept] = useState(false);
  const [equippingUnit, setEquippingUnit] = useState<OrgUnitRecord | null>(null);
  const [councilUnit, setCouncilUnit] = useState<OrgUnitRecord | null>(null);

  useEffect(() => {
    setCompanyRulesDraft(rootUnit?.identityContent ?? '');
  }, [rootUnit?.id, rootUnit?.identityContent]);

  const refreshSkills = useCallback(async () => {
    if (!selectedServerId) {
      setInstalledSkills([]);
      return;
    }
    try {
      const items = await listAgentSkills(selectedServerId);
      setInstalledSkills(items);
    } catch {
      // Non-blocking: dashboard remains fully usable without skills list.
    }
  }, [selectedServerId]);

  useEffect(() => {
    void refreshSkills();
  }, [refreshSkills]);

  const handleSaveRules = async () => {
    if (!rootUnit) return;
    setRulesSaving(true);
    setRulesSavedNotice(false);
    try {
      const res = await updateOrgUnitApi(rootUnit.id, { identityContent: companyRulesDraft });
      applyOrgUnitsSnapshot(res.snapshot, { accountUserId });
      setRulesSavedNotice(true);
    } finally {
      setRulesSaving(false);
    }
  };

  const activeDispatches = useMemo(() => {
    return dispatchState.dispatches.filter((d) => {
      const disp = deriveOrgDispatchDisplayState(d);
      return !disp.isTerminal;
    });
  }, [dispatchState.dispatches]);

  const filteredActiveDispatches = useMemo(() => {
    if (deptFilterId === 'all') return activeDispatches;
    return activeDispatches.filter((d) => d.targetUnitId === deptFilterId);
  }, [activeDispatches, deptFilterId]);

  const needsDecisionDispatches = useMemo(() => {
    return activeDispatches.filter(
      (d) => deriveOrgDispatchDisplayState(d).badge === ORG_DISPATCH_DERIVED_BADGE.NEEDS_DECISION,
    );
  }, [activeDispatches]);

  const activeTaskCountByUnit = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of activeDispatches) {
      counts.set(d.targetUnitId, (counts.get(d.targetUnitId) ?? 0) + 1);
    }
    return counts;
  }, [activeDispatches]);

  const starterPrompts = useMemo(() => {
    const bp = ORG_INIT_BLUEPRINTS.find((b) => b.id === activeBlueprintId)
      ?? ORG_INIT_BLUEPRINTS.find((b) => b.audience === 'opc_business')
      ?? ORG_INIT_BLUEPRINTS[0];
    return (bp?.starterPromptKeys ?? []).slice(0, 3).map((k) => t(k));
  }, [activeBlueprintId, t]);

  const jumpToUnit = (unit: OrgUnitRecord) => {
    if (unit.headServerId && unit.headSessionKey) {
      getOpcAppBridge().jumpToSession?.(unit.headServerId, unit.headSessionKey);
      onClose();
    } else {
      onOpenAdvancedManager();
    }
  };

  const pinUnitToWorkbench = (unit: OrgUnitRecord) => {
    if (!unit.headServerId || !unit.headSessionKey) return;
    getOpcAppBridge().pinTargetsToAggregate?.([{
      serverId: unit.headServerId,
      sessionName: unit.headSessionKey,
      label: unit.name,
    }], true);
  };

  const deptUnits = useMemo(() => {
    return [...orgState.units].sort((a, b) => {
      if (a.parentId === null && b.parentId !== null) return -1;
      if (a.parentId !== null && b.parentId === null) return 1;
      return (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name);
    });
  }, [orgState.units]);

  return (
    <div class="opc-dashboard" data-testid="opc-company-dashboard">
      <section class="opc-top-rules-card">
        <div class="opc-top-rules-head">
          <div>
            <h3>{rootUnit?.name || t('opcHub.title')}</h3>
            <span class="opc-muted">{t('opcHub.rules.hint')}</span>
          </div>
          <div class="opc-top-actions">
            <button
              type="button"
              class="opc-btn opc-btn-ghost opc-btn-xs"
              data-testid="opc-add-dept-btn"
              onClick={() => setAddingDept(true)}
            >
              {t('opcHub.actions.addDepartment')}
            </button>
            <button
              type="button"
              class="opc-btn opc-btn-ghost opc-btn-xs"
              onClick={onOpenSetupWizard}
            >
              {t('opcHub.actions.rerunWizard')}
            </button>
          </div>
        </div>
        <div class="opc-rules-row">
          <textarea
            class="input opc-rules-textarea"
            rows={2}
            data-testid="opc-company-rules-input"
            value={companyRulesDraft}
            placeholder={t('opcHub.rules.placeholder')}
            onInput={(e) => {
              setCompanyRulesDraft((e.target as HTMLTextAreaElement).value);
              setRulesSavedNotice(false);
            }}
          />
          <button
            type="button"
            class="opc-btn opc-btn-primary"
            data-testid="opc-company-rules-save"
            disabled={rulesSaving || !rootUnit}
            onClick={() => { void handleSaveRules(); }}
          >
            {rulesSaving ? t('opcHub.actions.saving') : t('opcHub.actions.save')}
          </button>
        </div>
        {rulesSavedNotice && (
          <div class="opc-saved-hint" role="status">{t('opcHub.rules.saved')}</div>
        )}
      </section>

      <section class="opc-section">
        <div class="opc-section-head">
          <h4>{t('opcHub.sections.departments')}</h4>
        </div>
        <div class="opc-dept-grid">
          {deptUnits.map((unit) => {
            const hasSession = Boolean(unit.headServerId && unit.headSessionKey);
            const activeCount = activeTaskCountByUnit.get(unit.id) ?? 0;
            const recBundle = recommendOpcCapabilitiesForDepartment({
              departmentName: unit.name,
              duty: unit.identityContent,
            });
            const installedCount = recBundle.skills.filter((s) => isOpcSkillInstalled(s, installedSkills)).length;
            const totalSkillCount = recBundle.skills.length;
            return (
              <div key={unit.id} class={`opc-dept-card${unit.parentId === null ? ' is-root' : ''}`} data-testid={`opc-dept-card-${unit.id}`}>
                <div class="opc-dept-card-head">
                  <span class={`opc-status-dot${hasSession ? ' is-online' : ' is-standby'}`} aria-hidden="true" />
                  <strong class="opc-dept-name">{unit.name}</strong>
                  <span class={`opc-mini-badge${hasSession ? ' is-ready' : ''}`}>
                    {hasSession ? t('opcHub.status.ready') : t('opcHub.status.standby')}
                  </span>
                </div>
                <div class="opc-dept-meta">
                  <span>{t('opcHub.dept.activeTasks', { count: activeCount })}</span>
                  {totalSkillCount > 0 && (
                    <span
                      class={`opc-mini-badge${installedCount === totalSkillCount ? ' is-ready' : ' is-warn'}`}
                      data-testid={`opc-dept-skill-badge-${unit.id}`}
                    >
                      {t('opcHub.dept.skillReadiness', { ready: installedCount, total: totalSkillCount })}
                    </span>
                  )}
                </div>
                <div class="opc-dept-actions">
                  <button
                    type="button"
                    class="opc-btn opc-btn-primary opc-btn-xs"
                    onClick={() => jumpToUnit(unit)}
                  >
                    {hasSession ? t('opcHub.actions.openDepartmentChat') : t('opcHub.actions.activateNow')}
                  </button>
                  <button type="button" class="opc-btn opc-btn-ghost opc-btn-xs" onClick={() => setEditingUnit(unit)}>
                    {t('opcHub.actions.editDuty')}
                  </button>
                  <button type="button" class="opc-btn opc-btn-ghost opc-btn-xs" onClick={() => setCouncilUnit(unit)}>
                    {t('opcHub.actions.configureCouncil')}
                  </button>
                  <button type="button" class="opc-btn opc-btn-ghost opc-btn-xs" onClick={() => setEquippingUnit(unit)}>
                    {t('opcHub.actions.equipSkills')}
                  </button>
                  {hasSession && (
                    <button
                      type="button"
                      class="opc-btn opc-btn-ghost opc-btn-xs"
                      onClick={() => pinUnitToWorkbench(unit)}
                    >
                      {t('opcHub.actions.pinToWorkbench')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section class="opc-section" data-testid="opc-running-tasks-section">
        <div class="opc-section-head">
          <h4>{t('opcHub.sections.runningTasks')}</h4>
          <div class="opc-filter-chips" role="group" aria-label={t('opcHub.sections.filterByDept')}>
            <button
              type="button"
              class={`opc-filter-chip${deptFilterId === 'all' ? ' is-active' : ''}`}
              onClick={() => setDeptFilterId('all')}
            >
              {t('opcHub.filters.all')} ({activeDispatches.length})
            </button>
            {deptUnits.map((u) => {
              const count = activeTaskCountByUnit.get(u.id) ?? 0;
              if (count === 0) return null;
              return (
                <button
                  key={u.id}
                  type="button"
                  class={`opc-filter-chip${deptFilterId === u.id ? ' is-active' : ''}`}
                  data-testid={`opc-task-filter-${u.id}`}
                  onClick={() => setDeptFilterId(u.id)}
                >
                  {u.name} ({count})
                </button>
              );
            })}
          </div>
        </div>
        {filteredActiveDispatches.length === 0 ? (
          <p class="opc-muted">{t('opcHub.empty.runningTasks')}</p>
        ) : (
          <div class="opc-dispatch-list">
            {filteredActiveDispatches.map((dispatch) => (
              <OrgDispatchChatCard
                key={`${dispatch.dispatchId}:${dispatch.targetUnitId}`}
                dispatch={dispatch}
                departmentName={unitsById.get(dispatch.targetUnitId)?.name}
                onJumpToDepartment={(d) => {
                  if (d.targetServerId && d.targetSessionKey) {
                    getOpcAppBridge().jumpToSession?.(d.targetServerId, d.targetSessionKey);
                    onClose();
                  }
                }}
              />
            ))}
          </div>
        )}
      </section>

      <section class="opc-section" data-testid="opc-decisions-section">
        <div class="opc-section-head">
          <h4>{t('opcHub.sections.needsDecision')}</h4>
        </div>
        {needsDecisionDispatches.length === 0 ? (
          <p class="opc-muted">{t('opcHub.empty.needsDecision')}</p>
        ) : (
          <div class="opc-dispatch-list">
            {needsDecisionDispatches.map((dispatch) => (
              <OrgDispatchChatCard
                key={`dec:${dispatch.dispatchId}:${dispatch.targetUnitId}`}
                dispatch={dispatch}
                departmentName={unitsById.get(dispatch.targetUnitId)?.name}
                onJumpToDepartment={(d) => {
                  if (d.targetServerId && d.targetSessionKey) {
                    getOpcAppBridge().jumpToSession?.(d.targetServerId, d.targetSessionKey);
                    onClose();
                  }
                }}
              />
            ))}
          </div>
        )}
      </section>

      <section class="opc-section" data-testid="opc-capability-pack-section">
        <OpcCapabilityPackPanel
          serverId={selectedServerId ?? undefined}
          initialBlueprintId={activeBlueprintId}
          onBlueprintChange={setActiveBlueprintId}
          onConfigureMcp={(query) => {
            requestOpenMcpWithQuery(query);
            onClose();
          }}
          onAskLeadToConfigureMcp={(prompt) => {
            requestCeoPromptDraft({
              serverId: rootUnit?.headServerId ?? selectedServerId,
              sessionName: rootUnit?.headSessionKey ?? null,
              prompt,
            });
            onClose();
          }}
        />
      </section>

      <section class="opc-section opc-ceo-hints">
        <h4>{t('opcHub.sections.ceoStarters')}</h4>
        <div class="opc-starter-list">
          {starterPrompts.map((prompt, idx) => (
            <button
              key={idx}
              type="button"
              class="opc-starter-chip"
              onClick={() => {
                requestCeoPromptDraft({
                  serverId: rootUnit?.headServerId ?? selectedServerId,
                  sessionName: rootUnit?.headSessionKey ?? null,
                  prompt,
                });
                onClose();
              }}
            >
              {prompt}
            </button>
          ))}
        </div>
      </section>

      {editingUnit && (
        <EditDepartmentModal
          unit={editingUnit}
          accountUserId={accountUserId}
          onClose={() => setEditingUnit(null)}
        />
      )}
      {addingDept && (
        <AddDepartmentModal
          parentId={rootUnit?.id ?? null}
          accountUserId={accountUserId}
          onClose={() => setAddingDept(false)}
        />
      )}
      {equippingUnit && (
        <EquipDepartmentSkillsModal
          unit={equippingUnit}
          serverId={selectedServerId ?? undefined}
          installedSkills={installedSkills}
          onInstalled={() => { void refreshSkills(); }}
          onClose={() => setEquippingUnit(null)}
        />
      )}
      {councilUnit && (
        <DepartmentCouncilModal
          unit={councilUnit}
          onClose={() => setCouncilUnit(null)}
        />
      )}
    </div>
  );
}
