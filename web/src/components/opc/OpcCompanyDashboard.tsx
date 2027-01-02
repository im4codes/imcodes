import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  deriveOrgDispatchDisplayState,
  ORG_DISPATCH_DERIVED_BADGE,
} from '@shared/org-dispatches.js';
import {
  OPC_CAPABILITY_BLUEPRINT_IDS,
  isOpcCapabilityBlueprintId,
  isOpcSkillInstalled,
  recommendOpcCapabilitiesForDepartment,
  type OpcCapabilityBlueprintId,
} from '@shared/opc-capability-packs.js';
import { ORG_INIT_BLUEPRINTS, ORG_INIT_BLUEPRINT_IDS } from '@shared/org-init-blueprints.js';
import type { OrgUnitRecord } from '@shared/org-units.js';
import type { AgentSkillEntry } from '@shared/agent-skills.js';
import type { SessionInfo } from '../../types.js';
import { listAgentSkills } from '../../api/agent-skills.js';
import { fetchServerSessions } from '../../api.js';
import { updateOrgUnitApi } from '../../org-units-api.js';
import {
  ADVISORY_DRIFT_TRIGGERS,
  type AdvisoryDriftAlertPayload,
} from '@shared/advisory-council-drift.js';
import { acknowledgeAdvisoryCouncilDriftAlert } from '../../api/advisory-council.js';
import { applyOrgUnitsSnapshot, useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { useOrgDispatches } from '../../stores/org-dispatches-store.js';
import {
  setAdvisoryCouncilDriftAlertUpdate,
  useAdvisoryCouncilDriftAlerts,
} from '../../stores/advisory-council-store.js';
import {
  getOpcAppBridge,
  readOpcBlueprintPref,
  removeOpcOwnerAlert,
  requestCeoPromptDraft,
  requestOpenMcpWithQuery,
  saveOpcBlueprintPref,
  useOpcHubTransientState,
} from '../../stores/opc-hub-store.js';
import { probeAgentAvailability } from '../../hooks/useAgentAvailability.js';
import {
  useOrgUnitQuickLaunch,
  type OrgQuickLaunchServerOption,
  type OrgQuickLaunchWsLike,
} from '../../hooks/useOrgUnitQuickLaunch.js';
import { OpcCapabilityPackPanel } from './OpcCapabilityPackPanel.js';
import {
  OpcDepartmentCouncilSummary,
  useAdvisoryCouncilServerSync,
} from './OpcDepartmentCouncilSummary.js';
import {
  AddDepartmentModal,
  DepartmentCouncilModal,
  EditDepartmentModal,
  EquipDepartmentSkillsModal,
} from './OpcDepartmentQuickModals.js';
import { OrgDispatchChatCard } from './OrgDispatchChatCard.js';
import type { DepartmentCouncilSessionMeta } from './opc-council-models.js';
import { isUsableConnectedWs, resolveDepartmentTargetServerId } from './opc-target-server.js';

export interface OpcCompanyDashboardProps {
  accountUserId?: string | null;
  selectedServerId?: string | null;
  onlineServers?: readonly OrgQuickLaunchServerOption[];
  sessions?: readonly SessionInfo[];
  ws?: OrgQuickLaunchWsLike | null;
  resolveServerWs?: (serverId: string) => OrgQuickLaunchWsLike | null;
  acquireServerWs?: (serverId: string) => Promise<{ ws: OrgQuickLaunchWsLike | null; release: () => void }>;
  onSpawnMainSession?: (params: {
    serverId: string;
    project: string;
    dir: string;
    agentType: string;
    requestedModel?: string;
    preflightExisting?: boolean;
  }) => Promise<string>;
  onOpenAdvancedManager: () => void;
  onOpenSetupWizard: () => void;
  onClose: () => void;
}

export function OpcCompanyDashboard({
  accountUserId,
  selectedServerId,
  onlineServers = [],
  sessions = [],
  ws,
  resolveServerWs,
  acquireServerWs,
  onSpawnMainSession,
  onOpenSetupWizard,
  onClose,
}: OpcCompanyDashboardProps) {
  const { t } = useTranslation();
  const orgState = useOrgUnitsSnapshot({ accountUserId });
  const dispatchState = useOrgDispatches({ accountUserId, serverId: selectedServerId });
  const opcTransient = useOpcHubTransientState();
  const driftAlerts = useAdvisoryCouncilDriftAlerts({ accountUserId, serverId: selectedServerId });

  const rootUnit = useMemo<OrgUnitRecord | null>(() => {
    return orgState.units.find((u) => u.parentId === null) ?? orgState.units[0] ?? null;
  }, [orgState.units]);

  const unitsById = useMemo(() => {
    const map = new Map<string, OrgUnitRecord>();
    for (const u of orgState.units) map.set(u.id, u);
    return map;
  }, [orgState.units]);

  const fallbackServerId = useMemo(
    () => resolveDepartmentTargetServerId({ rootUnit, selectedServerId, onlineServers }),
    [onlineServers, rootUnit, selectedServerId],
  );

  const launch = useOrgUnitQuickLaunch({
    initialBlueprintId: ORG_INIT_BLUEPRINT_IDS.GENERAL_OWNER,
    accountUserId,
    selectedServerId: fallbackServerId || selectedServerId,
    onlineServers,
    requireVerifiedLogin: true,
    ws,
    resolveServerWs,
    onSpawnMainSession,
  });

  const [companyRulesDraft, setCompanyRulesDraft] = useState(rootUnit?.identityContent ?? '');
  const [rulesSaving, setRulesSaving] = useState(false);
  const [rulesSavedNotice, setRulesSavedNotice] = useState(false);
  const [deptFilterId, setDeptFilterId] = useState<string>('all');
  const [skillsByServer, setSkillsByServer] = useState<Record<string, AgentSkillEntry[]>>({});
  const [sessionsByServer, setSessionsByServer] = useState<
    Record<string, { loading: boolean; loaded: boolean; error: boolean; sessions: DepartmentCouncilSessionMeta[] }>
  >({});
  const [activatingUnitId, setActivatingUnitId] = useState<string | null>(null);
  const [activationErrors, setActivationErrors] = useState<Record<string, string>>({});
  const fetchedSkillsVersionsRef = useRef<Record<string, number>>({});
  const sessionFetchStartedRef = useRef<Set<string>>(new Set());

  const deptServerIds = useMemo(() => {
    const ids = new Set<string>();
    const sel = selectedServerId?.trim();
    if (sel) ids.add(sel);
    if (fallbackServerId) ids.add(fallbackServerId);
    for (const u of orgState.units) {
      const sid = u.headServerId?.trim();
      if (sid) ids.add(sid);
    }
    return [...ids].sort();
  }, [fallbackServerId, orgState.units, selectedServerId]);
  const deptServerIdsKey = deptServerIds.join('\0');

  useAdvisoryCouncilServerSync({
    serverIds: deptServerIds,
    selectedServerId,
    fallbackWs: ws,
    resolveServerWs,
    acquireServerWs,
    accountUserId,
    relayOrigin: null,
  });

  const resolveServerSessionsEntry = useCallback(
    (srvId: string | null | undefined): { loading: boolean; loaded: boolean; error: boolean; sessions: DepartmentCouncilSessionMeta[] } => {
      const clean = srvId?.trim() ?? '';
      if (!clean) return { loading: false, loaded: false, error: false, sessions: [] };
      const cached = sessionsByServer[clean];
      if (selectedServerId && clean === selectedServerId.trim() && sessions.length > 0) {
        const merged = new Map<string, DepartmentCouncilSessionMeta>();
        if (cached?.loaded) {
          for (const s of cached.sessions) merged.set(s.name, s);
        }
        for (const s of sessions) {
          merged.set(s.name, {
            name: s.name,
            state: s.state,
            agentType: s.agentType,
            activeModel: s.activeModel,
            requestedModel: s.requestedModel,
            transportConfig: s.transportConfig,
          });
        }
        return { loading: false, loaded: true, error: false, sessions: [...merged.values()] };
      }
      return cached ?? { loading: false, loaded: false, error: false, sessions: [] };
    },
    [selectedServerId, sessions, sessionsByServer],
  );

  const loadSessionsForServer = useCallback(async (srvId: string): Promise<DepartmentCouncilSessionMeta[] | null> => {
    const clean = srvId.trim();
    if (!clean) return null;
    setSessionsByServer((prev) => ({
      ...prev,
      [clean]: {
        loading: true,
        loaded: prev[clean]?.loaded ?? false,
        error: false,
        sessions: prev[clean]?.sessions ?? [],
      },
    }));
    try {
      const rows = await fetchServerSessions(clean, { accountUserId });
      const list: DepartmentCouncilSessionMeta[] = rows.map((r) => {
        const ext = r as unknown as Record<string, unknown>;
        return {
          name: r.name,
          state: r.state,
          agentType: r.agent_type || (typeof ext.agentType === 'string' ? ext.agentType : undefined),
          activeModel: typeof ext.active_model === 'string'
            ? ext.active_model
            : (typeof ext.activeModel === 'string' ? ext.activeModel : undefined),
          requestedModel: typeof ext.requested_model === 'string'
            ? ext.requested_model
            : (typeof ext.requestedModel === 'string' ? ext.requestedModel : undefined),
          transportConfig: (ext.transport_config ?? ext.transportConfig) as { providerId?: unknown } | null | undefined,
        };
      });
      setSessionsByServer((prev) => ({
        ...prev,
        [clean]: { loading: false, loaded: true, error: false, sessions: list },
      }));
      return list;
    } catch {
      sessionFetchStartedRef.current.delete(clean);
      setSessionsByServer((prev) => ({
        ...prev,
        [clean]: {
          loading: false,
          loaded: prev[clean]?.loaded ?? false,
          error: true,
          sessions: prev[clean]?.sessions ?? [],
        },
      }));
      return null;
    }
  }, [accountUserId]);

  useEffect(() => {
    if (!deptServerIdsKey) return;
    for (const srvId of deptServerIdsKey.split('\0')) {
      if (!srvId) continue;
      if (selectedServerId && srvId === selectedServerId.trim() && sessions.length > 0) continue;
      if (sessionFetchStartedRef.current.has(srvId)) continue;
      sessionFetchStartedRef.current.add(srvId);
      void loadSessionsForServer(srvId);
    }
  }, [deptServerIdsKey, loadSessionsForServer, selectedServerId, sessions.length]);

  const resolvePersistedBlueprint = useCallback((rootId?: string | null): OpcCapabilityBlueprintId => {
    const saved = readOpcBlueprintPref(rootId);
    if (saved && isOpcCapabilityBlueprintId(saved)) return saved;
    return OPC_CAPABILITY_BLUEPRINT_IDS.GENERAL_OWNER;
  }, []);

  const [activeBlueprintId, setActiveBlueprintId] = useState<OpcCapabilityBlueprintId>(() =>
    resolvePersistedBlueprint(rootUnit?.id),
  );

  useEffect(() => {
    setActiveBlueprintId(resolvePersistedBlueprint(rootUnit?.id));
  }, [resolvePersistedBlueprint, rootUnit?.id]);

  const handleBlueprintChange = useCallback((id: OpcCapabilityBlueprintId) => {
    setActiveBlueprintId(id);
    saveOpcBlueprintPref(rootUnit?.id, id);
  }, [rootUnit?.id]);

  const [editingUnit, setEditingUnit] = useState<OrgUnitRecord | null>(null);
  const [addingDept, setAddingDept] = useState(false);
  const [equippingUnit, setEquippingUnit] = useState<OrgUnitRecord | null>(null);
  const [councilUnitId, setCouncilUnitId] = useState<string | null>(null);

  useEffect(() => {
    setCompanyRulesDraft(rootUnit?.identityContent ?? '');
  }, [rootUnit?.id, rootUnit?.identityContent]);

  const refreshSkillsForServer = useCallback(async (srvId: string | null | undefined) => {
    const clean = srvId?.trim();
    if (!clean) return;
    try {
      const items = await listAgentSkills(clean);
      setSkillsByServer((prev) => ({ ...prev, [clean]: items }));
    } catch {
      // Non-blocking: dashboard remains fully usable without skills list.
    }
  }, []);

  useEffect(() => {
    if (!deptServerIdsKey) return;
    for (const srvId of deptServerIdsKey.split('\0')) {
      if (!srvId) continue;
      const version = opcTransient.skillsVersionByServer[srvId] ?? 0;
      const seen = fetchedSkillsVersionsRef.current[srvId];
      if (seen === undefined || seen !== version) {
        fetchedSkillsVersionsRef.current[srvId] = version;
        void refreshSkillsForServer(srvId);
      }
    }
  }, [deptServerIdsKey, opcTransient.skillsVersionByServer, refreshSkillsForServer]);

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

  const handleActivateDepartment = async (unit: OrgUnitRecord) => {
    if (activatingUnitId) return;
    const latestUnit = unitsById.get(unit.id) ?? unit;
    setActivatingUnitId(latestUnit.id);
    setActivationErrors((prev) => {
      const next = { ...prev };
      delete next[latestUnit.id];
      return next;
    });
    try {
      const targetSrvId = resolveDepartmentTargetServerId({
        unit: latestUnit,
        rootUnit,
        selectedServerId,
        onlineServers,
      });
      if (!targetSrvId) {
        setActivationErrors((prev) => ({ ...prev, [latestUnit.id]: t('orgUnits.errors.server_offline') }));
        return;
      }
      const boundSrv = latestUnit.headServerId?.trim();
      const boundSess = latestUnit.headSessionKey?.trim();
      if (boundSrv && boundSess) {
        const entry = resolveServerSessionsEntry(boundSrv);
        if (entry.loaded && entry.sessions.some((s) => s.name === boundSess && s.state !== 'stopped')) {
          jumpToUnit(latestUnit);
          return;
        }
        if (!entry.loaded) {
          const fresh = await loadSessionsForServer(boundSrv);
          if (!fresh) {
            setActivationErrors((prev) => ({ ...prev, [latestUnit.id]: t('orgUnits.errors.generic') }));
            return;
          }
          if (fresh.some((s) => s.name === boundSess && s.state !== 'stopped')) {
            jumpToUnit(latestUnit);
            return;
          }
        }
      }
      const candidateWs = resolveServerWs
        ? resolveServerWs(targetSrvId)
        : (targetSrvId === selectedServerId ? (ws ?? null) : null);
      let targetWs = isUsableConnectedWs(candidateWs) ? candidateWs : null;
      let releaseWs: (() => void) | null = null;
      if (!targetWs && acquireServerWs) {
        const acquired = await acquireServerWs(targetSrvId);
        targetWs = isUsableConnectedWs(acquired.ws) ? acquired.ws : null;
        releaseWs = acquired.release;
      }
      if (!targetWs) {
        setActivationErrors((prev) => ({ ...prev, [latestUnit.id]: t('orgUnits.errors.server_no_connection') }));
        return;
      }
      try {
        const probedAvailability = await probeAgentAvailability(targetWs as never, { force: true });
        if (!probedAvailability) {
          setActivationErrors((prev) => ({ ...prev, [latestUnit.id]: t('opcHub.wizard.noAiLoggedInHint') }));
          return;
        }
        const res = await launch.activateExistingUnit(latestUnit, {
          preflightExisting: Boolean(boundSrv && boundSess),
          targetServerIdOverride: targetSrvId,
          availabilityOverride: probedAvailability,
          requireVerifiedLogin: true,
          wsOverride: targetWs,
        });
        if (!res.ok) {
          setActivationErrors((prev) => ({ ...prev, [latestUnit.id]: res.error }));
        } else {
          // Optimistically mark the activated session live on its actual server and reconcile via refresh.
          setSessionsByServer((prev) => {
            const existing = prev[res.serverId];
            const nextSessions = [...(existing?.sessions ?? [])];
            const idx = nextSessions.findIndex((s) => s.name === res.sessionName);
            if (idx >= 0) nextSessions[idx] = { ...nextSessions[idx]!, name: res.sessionName, state: 'idle' };
            else nextSessions.push({ name: res.sessionName, state: 'idle' });
            return {
              ...prev,
              [res.serverId]: {
                loading: false,
                loaded: true,
                error: false,
                sessions: nextSessions,
              },
            };
          });
          sessionFetchStartedRef.current.delete(res.serverId);
          void loadSessionsForServer(res.serverId);
        }
      } finally {
        releaseWs?.();
      }
    } finally {
      setActivatingUnitId(null);
    }
  };

  const activeDispatches = useMemo(() => {
    return dispatchState.dispatches.filter((d) => !deriveOrgDispatchDisplayState(d).isTerminal);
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

  const mergedOwnerAlerts = useMemo(() => {
    const items: Array<{
      id: string;
      kind: 'drift' | 'missed_commitment' | 'ask_user' | 'council_disagreement';
      title: string;
      summary: string;
      serverId?: string | null;
      sessionName?: string | null;
      source: 'drift' | 'owner';
      rawDrift?: AdvisoryDriftAlertPayload;
    }> = [];
    const seen = new Set<string>();
    for (const alert of driftAlerts) {
      const key = `drift:${alert.alertId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        id: alert.alertId,
        kind: alert.driftClass === 'missed_commitment' ? 'missed_commitment' : 'drift',
        title: t(`advisoryCouncil.driftAlert.classes.${alert.driftClass}`, { defaultValue: alert.driftClass }),
        summary: alert.summary,
        serverId: selectedServerId,
        sessionName: alert.sessionName,
        source: 'drift',
        rawDrift: alert,
      });
    }
    for (const alert of opcTransient.ownerAlerts) {
      const key = `owner:${alert.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        id: alert.id,
        kind: alert.kind,
        title: alert.title,
        summary: alert.summary ?? '',
        serverId: alert.serverId ?? selectedServerId,
        sessionName: alert.sessionName,
        source: 'owner',
      });
    }
    return items;
  }, [driftAlerts, opcTransient.ownerAlerts, selectedServerId, t]);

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
      void handleActivateDepartment(unit);
    }
  };

  const pinUnitToWorkbench = (unit: OrgUnitRecord) => {
    if (!unit.headServerId || !unit.headSessionKey) return;
    getOpcAppBridge().pinTargetsToAggregate?.([{
      serverId: unit.headServerId,
      sessionName: unit.headSessionKey,
      label: unit.name,
    }], true);
    onClose();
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
            const boundServerId = unit.headServerId?.trim() || '';
            const boundSessionKey = unit.headSessionKey?.trim() || '';
            const hasSessionBinding = Boolean(boundServerId && boundSessionKey);
            const srvEntry = hasSessionBinding ? resolveServerSessionsEntry(boundServerId) : null;
            const liveSession = hasSessionBinding && srvEntry?.loaded
              ? srvEntry.sessions.find((s) => s.name === boundSessionKey)
              : undefined;
            const sessionError = Boolean(hasSessionBinding && !srvEntry?.loaded && !srvEntry?.loading && srvEntry?.error);
            const sessionChecking = Boolean(hasSessionBinding && !srvEntry?.loaded && !sessionError);
            const sessionStopped = Boolean(hasSessionBinding && srvEntry?.loaded && (!liveSession || liveSession.state === 'stopped'));
            const isOnline = Boolean(hasSessionBinding && srvEntry?.loaded && liveSession && liveSession.state !== 'stopped');
            const activeCount = activeTaskCountByUnit.get(unit.id) ?? 0;
            const recBundle = recommendOpcCapabilitiesForDepartment({
              blueprintId: activeBlueprintId,
              departmentName: unit.name,
              duty: unit.identityContent,
              packOnlyWhenMatched: activeBlueprintId !== OPC_CAPABILITY_BLUEPRINT_IDS.BLANK_CUSTOM,
            });
            const unitSkillServerId = resolveDepartmentTargetServerId({
              unit,
              rootUnit,
              selectedServerId,
              onlineServers,
            });
            const unitInstalledSkills = unitSkillServerId ? (skillsByServer[unitSkillServerId] ?? []) : [];
            const installedCount = recBundle.skills.filter((s) => isOpcSkillInstalled(s, unitInstalledSkills)).length;
            const totalSkillCount = recBundle.skills.length;
            const actErr = activationErrors[unit.id];
            const isActivating = activatingUnitId === unit.id;
            const isPinned = Boolean(
              isOnline
              && opcTransient.aggregatePinVersion >= 0
              && getOpcAppBridge().isAggregateItemPinned?.(boundServerId, boundSessionKey),
            );
            return (
              <div key={unit.id} class={`opc-dept-card${unit.parentId === null ? ' is-root' : ''}`} data-testid={`opc-dept-card-${unit.id}`}>
                <div class="opc-dept-card-head">
                  <span class={`opc-status-dot${isOnline ? ' is-online' : ' is-standby'}`} aria-hidden="true" />
                  <strong class="opc-dept-name">{unit.name}</strong>
                  <span class={`opc-mini-badge${isOnline ? ' is-ready' : sessionStopped || sessionError ? ' is-warn' : ''}`} data-testid={`opc-dept-status-${unit.id}`}>
                    {isOnline
                      ? t('opcHub.status.ready')
                      : sessionChecking
                        ? t('common.loading', 'Loading...')
                        : sessionError
                          ? t('common.error', 'Error')
                          : sessionStopped
                            ? t('opcHub.status.stopped', { defaultValue: 'Stopped' })
                            : t('opcHub.status.standby')}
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
                {hasSessionBinding && (
                  <OpcDepartmentCouncilSummary
                    unitId={unit.id}
                    serverId={boundServerId}
                    sessionName={boundSessionKey}
                    accountUserId={accountUserId}
                    isOnline={isOnline}
                  />
                )}
                {actErr && <div class="opc-error-text" role="alert">{actErr}</div>}
                <div class="opc-dept-actions">
                  <button
                    type="button"
                    class="opc-btn opc-btn-primary opc-btn-xs"
                    data-testid={`opc-dept-primary-btn-${unit.id}`}
                    disabled={isActivating || sessionChecking}
                    onClick={() => {
                      if (sessionError) {
                        void loadSessionsForServer(boundServerId);
                      } else if (isOnline) {
                        jumpToUnit(unit);
                      } else {
                        void handleActivateDepartment(unit);
                      }
                    }}
                  >
                    {isActivating
                      ? t('opcHub.status.activating', { defaultValue: 'Starting...' })
                      : sessionError
                        ? t('common.retry', 'Retry')
                        : isOnline
                          ? t('opcHub.actions.openDepartmentChat')
                          : t('opcHub.actions.activateNow')}
                  </button>
                  <button type="button" class="opc-btn opc-btn-ghost opc-btn-xs" onClick={() => setEditingUnit(unit)}>
                    {t('opcHub.actions.editDuty')}
                  </button>
                  <button type="button" class="opc-btn opc-btn-ghost opc-btn-xs" onClick={() => setCouncilUnitId(unit.id)}>
                    {t('opcHub.actions.configureCouncil')}
                  </button>
                  <button type="button" class="opc-btn opc-btn-ghost opc-btn-xs" onClick={() => setEquippingUnit(unit)}>
                    {t('opcHub.actions.equipSkills')}
                  </button>
                  {isOnline && (
                    <button
                      type="button"
                      class={`opc-btn opc-btn-xs${isPinned ? ' opc-btn-primary' : ' opc-btn-ghost'}`}
                      data-testid={`opc-dept-pin-btn-${unit.id}`}
                      onClick={() => pinUnitToWorkbench(unit)}
                    >
                      {isPinned
                        ? t('opcHub.actions.pinnedOpenWorkbench')
                        : t('opcHub.actions.pinToWorkbench')}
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
        {needsDecisionDispatches.length === 0 && mergedOwnerAlerts.length === 0 ? (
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
            {mergedOwnerAlerts.map((alert) => (
              <div
                key={`alert:${alert.source}:${alert.id}`}
                class="opc-dispatch-card is-needs_decision"
                data-testid={`opc-owner-alert-${alert.id}`}
              >
                <div class="opc-dispatch-card-head">
                  <span class="opc-dispatch-dept-badge">{alert.title}</span>
                  <div class="opc-progress-actions">
                    {alert.serverId && alert.sessionName && (
                      <button
                        type="button"
                        class="opc-btn opc-btn-ghost opc-btn-xs"
                        onClick={() => {
                          getOpcAppBridge().jumpToSession?.(alert.serverId!, alert.sessionName!);
                          onClose();
                        }}
                      >
                        {t('opcHub.actions.openDepartmentChat')}
                      </button>
                    )}
                    <button
                      type="button"
                      class="opc-btn opc-btn-ghost opc-btn-xs"
                      data-testid={`opc-owner-alert-dismiss-${alert.id}`}
                      onClick={() => {
                        if (alert.source === 'drift' && alert.serverId && alert.sessionName) {
                          setAdvisoryCouncilDriftAlertUpdate(
                            {
                              ...(alert.rawDrift ?? {
                                alertId: alert.id,
                                sessionName: alert.sessionName,
                                driftClass: alert.kind === 'missed_commitment' ? 'missed_commitment' : 'goal_drift',
                                summary: alert.summary,
                                trigger: ADVISORY_DRIFT_TRIGGERS.COMMITMENT_FOLLOWUP,
                                createdAt: Date.now(),
                              }),
                              acknowledged: true,
                              acknowledgedAt: Date.now(),
                            },
                            { accountUserId, serverId: alert.serverId },
                          );
                          void acknowledgeAdvisoryCouncilDriftAlert(alert.serverId, alert.id, alert.sessionName).catch(() => {});
                        } else {
                          removeOpcOwnerAlert(alert.id);
                        }
                      }}
                    >
                      {t('advisoryCouncil.driftAlert.acknowledge', { defaultValue: 'Dismiss' })}
                    </button>
                  </div>
                </div>
                {alert.summary && <div class="opc-dispatch-card-body">{alert.summary}</div>}
              </div>
            ))}
          </div>
        )}
      </section>

      <section class="opc-section" data-testid="opc-capability-pack-section">
        <OpcCapabilityPackPanel
          serverId={selectedServerId ?? undefined}
          initialBlueprintId={activeBlueprintId}
          onBlueprintChange={handleBlueprintChange}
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
      {equippingUnit && (() => {
        const equipServerId = resolveDepartmentTargetServerId({
          unit: equippingUnit,
          rootUnit,
          selectedServerId,
          onlineServers,
        }) || undefined;
        const equipInstalledSkills = equipServerId ? (skillsByServer[equipServerId] ?? []) : [];
        return (
          <EquipDepartmentSkillsModal
            key={`${equippingUnit.id}:${equipServerId ?? ''}:${activeBlueprintId}`}
            unit={equippingUnit}
            blueprintId={activeBlueprintId}
            packOnlyWhenMatched={activeBlueprintId !== OPC_CAPABILITY_BLUEPRINT_IDS.BLANK_CUSTOM}
            serverId={equipServerId}
            installedSkills={equipInstalledSkills}
            onInstalled={() => { void refreshSkillsForServer(equipServerId); }}
            onClose={() => setEquippingUnit(null)}
          />
        );
      })()}
      {(() => {
        const councilUnit = councilUnitId ? (unitsById.get(councilUnitId) ?? null) : null;
        if (!councilUnit) return null;
        const councilServerId = councilUnit.headServerId?.trim() ?? '';
        const rawCouncilHostWs = councilServerId
          ? (resolveServerWs
            ? resolveServerWs(councilServerId)
            : (councilServerId === selectedServerId ? (ws ?? null) : null))
          : null;
        const councilHostWs = isUsableConnectedWs(rawCouncilHostWs) ? rawCouncilHostWs : null;
        const councilServerSessions = councilServerId
          ? resolveServerSessionsEntry(councilServerId).sessions
          : [];
        return (
          <DepartmentCouncilModal
            unit={councilUnit}
            serverSessions={councilServerSessions}
            hostWs={councilHostWs}
            acquireServerWs={acquireServerWs}
            activating={activatingUnitId === councilUnit.id}
            activationError={activationErrors[councilUnit.id]}
            onActivateUnit={(u) => { void handleActivateDepartment(u); }}
            onClose={() => setCouncilUnitId(null)}
          />
        );
      })()}
    </div>
  );
}
