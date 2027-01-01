import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { AGENT_SKILLS_ACTION, type AgentSkillEntry } from '@shared/agent-skills.js';
import {
  ORG_UNIT_KINDS,
  orgUnitNameError,
  type OrgUnitRecord,
} from '@shared/org-units.js';
import {
  groupOpcSkillsBySource,
  isOpcSkillInstalled,
  recommendOpcCapabilitiesForDepartment,
  type OpcRecommendedSkill,
} from '@shared/opc-capability-packs.js';
import { createOrgUnitApi, updateOrgUnitApi } from '../../org-units-api.js';
import { applyOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { runAgentSkills } from '../../api/agent-skills.js';
import { useAgentAvailability } from '../../hooks/useAgentAvailability.js';
import {
  buildSelectableOrgAgentTypes,
  isAgentAvailabilityEntryUsable,
  type OrgQuickLaunchWsLike,
} from '../../hooks/useOrgUnitQuickLaunch.js';
import { useTransportModelsForAgents } from '../../hooks/useTransportModels.js';
import { AdvisoryCouncilSettingsSection } from '../AdvisoryCouncilSettingsSection.js';
import {
  buildDepartmentCouncilContext,
  type DepartmentCouncilSessionMeta,
} from './opc-council-models.js';
import { isUsableConnectedWs } from './opc-target-server.js';

function renderInPortal(node: preact.JSX.Element) {
  return typeof document !== 'undefined' ? createPortal(node, document.body) : node;
}

function useTopmostOverlayEscape(
  overlayRef: { current: HTMLDivElement | null },
  onClose: () => void,
): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const overlays = document.querySelectorAll('.dialog-overlay');
      if (overlays.length > 0 && overlays[overlays.length - 1] !== overlayRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, overlayRef]);
}

export interface EditDepartmentModalProps {
  unit: OrgUnitRecord;
  accountUserId?: string | null;
  onClose: () => void;
}

export function EditDepartmentModal({ unit, accountUserId, onClose }: EditDepartmentModalProps) {
  const { t } = useTranslation();
  const [name, setName] = useState(unit.name);
  const [identity, setIdentity] = useState(unit.identityContent);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useTopmostOverlayEscape(overlayRef, onClose);

  const handleSave = async () => {
    const err = orgUnitNameError(name);
    if (err) {
      setError(t(`orgUnits.errors.${err}`, { defaultValue: err }));
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await updateOrgUnitApi(unit.id, {
        name: name.trim(),
        identityContent: identity,
      });
      applyOrgUnitsSnapshot(res.snapshot, { accountUserId });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('opcHub.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return renderInPortal(
    <div ref={overlayRef} class="dialog-overlay opc-inline-backdrop" role="dialog" aria-modal="true" data-testid="opc-edit-dept-modal" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="opc-inline-dialog">
        <div class="opc-inline-head">
          <h3>{t('opcHub.modals.editDeptTitle')}</h3>
          <button type="button" class="org-modal-close" onClick={onClose} aria-label={t('common.close', 'Close')}>×</button>
        </div>
        <div class="opc-inline-body">
          {error && <div class="org-error-banner" role="alert">{error}</div>}
          <label class="opc-field">
            <span>{t('opcHub.modals.deptNameLabel')}</span>
            <input class="input" data-testid="opc-edit-dept-name" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          </label>
          <label class="opc-field">
            <span>{t('opcHub.modals.deptDutyLabel')}</span>
            <textarea class="input" rows={4} data-testid="opc-edit-dept-duty" value={identity} onInput={(e) => setIdentity((e.target as HTMLTextAreaElement).value)} />
          </label>
        </div>
        <div class="opc-inline-foot">
          <button type="button" class="opc-btn opc-btn-ghost" onClick={onClose} disabled={saving}>{t('opcHub.actions.cancel')}</button>
          <button type="button" class="opc-btn opc-btn-primary" data-testid="opc-edit-dept-save" onClick={() => { void handleSave(); }} disabled={saving}>{t('opcHub.actions.save')}</button>
        </div>
      </div>
    </div>
  );
}

export interface AddDepartmentModalProps {
  parentId: string | null;
  accountUserId?: string | null;
  onClose: () => void;
}

export function AddDepartmentModal({ parentId, accountUserId, onClose }: AddDepartmentModalProps) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [identity, setIdentity] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useTopmostOverlayEscape(overlayRef, onClose);

  const handleCreate = async () => {
    const err = orgUnitNameError(name);
    if (err) {
      setError(t(`orgUnits.errors.${err}`, { defaultValue: err }));
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await createOrgUnitApi({
        parentId,
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: name.trim(),
        identityContent: identity,
      });
      applyOrgUnitsSnapshot(res.snapshot, { accountUserId });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('opcHub.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return renderInPortal(
    <div ref={overlayRef} class="dialog-overlay opc-inline-backdrop" role="dialog" aria-modal="true" data-testid="opc-add-dept-modal" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="opc-inline-dialog">
        <div class="opc-inline-head">
          <h3>{t('opcHub.modals.addDeptTitle')}</h3>
          <button type="button" class="org-modal-close" onClick={onClose} aria-label={t('common.close', 'Close')}>×</button>
        </div>
        <div class="opc-inline-body">
          {error && <div class="org-error-banner" role="alert">{error}</div>}
          <label class="opc-field">
            <span>{t('opcHub.modals.deptNameLabel')}</span>
            <input class="input" data-testid="opc-add-dept-name" value={name} placeholder={t('opcHub.modals.deptNamePlaceholder')} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          </label>
          <label class="opc-field">
            <span>{t('opcHub.modals.deptDutyLabel')}</span>
            <textarea class="input" rows={3} data-testid="opc-add-dept-duty" value={identity} placeholder={t('opcHub.modals.deptDutyPlaceholder')} onInput={(e) => setIdentity((e.target as HTMLTextAreaElement).value)} />
          </label>
        </div>
        <div class="opc-inline-foot">
          <button type="button" class="opc-btn opc-btn-ghost" onClick={onClose} disabled={saving}>{t('opcHub.actions.cancel')}</button>
          <button type="button" class="opc-btn opc-btn-primary" data-testid="opc-add-dept-save" onClick={() => { void handleCreate(); }} disabled={saving}>{t('opcHub.actions.create')}</button>
        </div>
      </div>
    </div>
  );
}

export interface EquipDepartmentSkillsModalProps {
  unit: OrgUnitRecord;
  blueprintId?: string;
  packOnlyWhenMatched?: boolean;
  serverId?: string;
  installedSkills: readonly AgentSkillEntry[];
  onInstalled: () => void;
  onClose: () => void;
}

export function EquipDepartmentSkillsModal({
  unit,
  blueprintId,
  packOnlyWhenMatched = false,
  serverId,
  installedSkills,
  onInstalled,
  onClose,
}: EquipDepartmentSkillsModalProps) {
  const { t } = useTranslation();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useTopmostOverlayEscape(overlayRef, onClose);
  const bundle = recommendOpcCapabilitiesForDepartment({
    blueprintId,
    departmentName: unit.name,
    duty: unit.identityContent,
    packOnlyWhenMatched,
  });
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(bundle.skills.filter((s) => !isOpcSkillInstalled(s, installedSkills)).map((s) => s.id)),
  );
  const [installing, setInstalling] = useState(false);
  const [notice, setNotice] = useState<string>('');

  useEffect(() => {
    setSelectedIds(
      new Set(bundle.skills.filter((s) => !isOpcSkillInstalled(s, installedSkills)).map((s) => s.id)),
    );
  }, [unit.id]);

  const toggle = (skill: OpcRecommendedSkill) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(skill.id)) next.delete(skill.id);
      else next.add(skill.id);
      return next;
    });
  };

  const handleInstall = async () => {
    if (!serverId) {
      setNotice(t('opcHub.skills.noServer'));
      return;
    }
    const chosen = bundle.skills.filter((s) => selectedIds.has(s.id) && !isOpcSkillInstalled(s, installedSkills));
    if (chosen.length === 0) {
      onClose();
      return;
    }
    setInstalling(true);
    setNotice('');
    let okCount = 0;
    let failCount = 0;
    const groups = groupOpcSkillsBySource(chosen);
    const settled = await Promise.allSettled(
      groups.map(async (group) => {
        const res = await runAgentSkills(serverId, {
          action: AGENT_SKILLS_ACTION.ADD,
          source: group.source,
          names: group.names,
        });
        return { group, res };
      }),
    );
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value.res.ok) okCount += item.value.group.names.length;
      else failCount += item.status === 'fulfilled' ? item.value.group.names.length : 1;
    }
    setInstalling(false);
    setNotice(t('opcHub.skills.installSummary', { ok: okCount, failed: failCount }));
    onInstalled();
  };

  return renderInPortal(
    <div ref={overlayRef} class="dialog-overlay opc-inline-backdrop" role="dialog" aria-modal="true" data-testid="opc-equip-skills-modal" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="opc-inline-dialog">
        <div class="opc-inline-head">
          <h3>{t('opcHub.modals.equipSkillsTitle', { name: unit.name })}</h3>
          <button type="button" class="org-modal-close" onClick={onClose} aria-label={t('common.close', 'Close')}>×</button>
        </div>
        <div class="opc-inline-body">
          {!serverId && <div class="org-error-banner" role="alert">{t('opcHub.skills.noServer')}</div>}
          {notice && <div class="opc-notice-bar" role="status">{notice}</div>}
          {bundle.skills.length === 0 ? (
            <p class="opc-muted">{t('opcHub.skills.noneRecommended')}</p>
          ) : (
            <div class="opc-skill-pick-list">
              {bundle.skills.map((skill) => {
                const installed = isOpcSkillInstalled(skill, installedSkills);
                return (
                  <label key={skill.id} class={`opc-skill-pick-row${installed ? ' is-installed' : ''}`}>
                    <input
                      type="checkbox"
                      checked={installed || selectedIds.has(skill.id)}
                      disabled={installed || installing}
                      onChange={() => toggle(skill)}
                    />
                    <span class="opc-skill-pick-copy">
                      <strong>{t(skill.titleKey, { defaultValue: skill.name })}</strong>
                      <small>{t(skill.summaryKey, { defaultValue: '' })}</small>
                    </span>
                    <span class={`opc-mini-badge${installed ? ' is-ready' : ''}`}>
                      {installed ? t('opcHub.skills.installed') : t('opcHub.skills.missing')}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
        <div class="opc-inline-foot">
          <button type="button" class="opc-btn opc-btn-ghost" onClick={onClose} disabled={installing}>{t('opcHub.actions.close')}</button>
          <button type="button" class="opc-btn opc-btn-primary" data-testid="opc-equip-skills-confirm" onClick={() => { void handleInstall(); }} disabled={installing || !serverId}>
            {installing ? t('opcHub.skills.installing') : t('opcHub.skills.equipSelected')}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface DepartmentCouncilModalProps {
  unit: OrgUnitRecord;
  serverSessions?: readonly DepartmentCouncilSessionMeta[];
  hostWs?: OrgQuickLaunchWsLike | null;
  acquireServerWs?: (serverId: string) => Promise<{ ws: OrgQuickLaunchWsLike | null; release: () => void }>;
  activating?: boolean;
  activationError?: string;
  onActivateUnit?: (unit: OrgUnitRecord) => void;
  onClose: () => void;
}

export function DepartmentCouncilModal({
  unit,
  serverSessions = [],
  hostWs = null,
  acquireServerWs,
  activating = false,
  activationError,
  onActivateUnit,
  onClose,
}: DepartmentCouncilModalProps) {
  const { t } = useTranslation();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useTopmostOverlayEscape(overlayRef, onClose);
  const [acquiredWs, setAcquiredWs] = useState<OrgQuickLaunchWsLike | null>(null);
  const [acquiring, setAcquiring] = useState(false);
  const [acquireAttempt, setAcquireAttempt] = useState(0);
  const [acquireFailed, setAcquireFailed] = useState(false);
  const usableHostWs = isUsableConnectedWs(hostWs) ? hostWs : null;

  useEffect(() => {
    const serverId = unit.headServerId?.trim() ?? '';
    if (!serverId || !unit.headSessionKey || usableHostWs || !acquireServerWs) {
      setAcquiredWs(null);
      setAcquiring(false);
      setAcquireFailed(false);
      return undefined;
    }
    let cancelled = false;
    let releaseFn: (() => void) | null = null;
    setAcquiring(true);
    setAcquireFailed(false);
    void acquireServerWs(serverId).then((res) => {
      if (cancelled) {
        res.release();
        return;
      }
      releaseFn = res.release;
      if (isUsableConnectedWs(res.ws)) {
        setAcquiredWs(res.ws);
        setAcquireFailed(false);
      } else {
        setAcquiredWs(null);
        setAcquireFailed(true);
      }
      setAcquiring(false);
    }).catch(() => {
      if (!cancelled) {
        setAcquiredWs(null);
        setAcquireFailed(true);
        setAcquiring(false);
      }
    });
    return () => {
      cancelled = true;
      releaseFn?.();
      setAcquiredWs(null);
    };
  }, [acquireAttempt, acquireServerWs, usableHostWs, unit.headServerId, unit.headSessionKey]);

  const effectiveWs = usableHostWs ?? (isUsableConnectedWs(acquiredWs) ? acquiredWs : null);
  const availabilityState = useAgentAvailability(
    (effectiveWs ?? null) as never,
    { enabled: Boolean(unit.headServerId && unit.headSessionKey && effectiveWs) },
  );
  const usableAgentIds = useMemo(() => {
    if (!effectiveWs || availabilityState.detecting || availabilityState.probeFailed || !availabilityState.availability) {
      return [];
    }
    return buildSelectableOrgAgentTypes()
      .filter((a) => isAgentAvailabilityEntryUsable(availabilityState.availability?.[a.id]))
      .map((a) => a.id);
  }, [availabilityState.availability, availabilityState.detecting, availabilityState.probeFailed, effectiveWs]);
  const dynamicCatalogs = useTransportModelsForAgents(
    effectiveWs as never,
    usableAgentIds,
    unit.headServerId,
  );
  const hasFailedProbe = Boolean(
    acquireFailed
    || availabilityState.probeFailed
    || (!acquiring && effectiveWs && !availabilityState.detecting && !availabilityState.availability),
  );
  const councilCtx = useMemo(
    () => buildDepartmentCouncilContext({
      unit,
      serverSessions,
      availability: effectiveWs && !availabilityState.detecting && !availabilityState.probeFailed
        ? availabilityState.availability
        : null,
      availabilityDetecting: acquiring || Boolean(effectiveWs && availabilityState.detecting),
      availabilityFailed: hasFailedProbe,
      hasHostConnection: Boolean(effectiveWs),
      targetWs: effectiveWs as never,
      targetServerId: unit.headServerId,
      dynamicCatalogs,
    }),
    [
      acquiring,
      availabilityState.availability,
      availabilityState.detecting,
      availabilityState.probeFailed,
      dynamicCatalogs,
      effectiveWs,
      hasFailedProbe,
      serverSessions,
      unit,
    ],
  );
  const handleRetryCouncilProbe = () => {
    if (effectiveWs) {
      availabilityState.refresh(true);
    } else if (acquireServerWs) {
      setAcquireAttempt((n) => n + 1);
    }
  };
  return renderInPortal(
    <div ref={overlayRef} class="dialog-overlay opc-inline-backdrop" role="dialog" aria-modal="true" data-testid="opc-council-modal" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="opc-inline-dialog opc-inline-dialog--wide">
        <div class="opc-inline-head">
          <h3>{t('opcHub.modals.councilTitle', { name: unit.name })}</h3>
          <button type="button" class="org-modal-close" onClick={onClose} aria-label={t('common.close', 'Close')}>×</button>
        </div>
        <div class="opc-inline-body">
          {unit.headServerId && unit.headSessionKey ? (
            <>
              {councilCtx.availabilityStatus === 'loading' && (
                <div class="opc-notice-bar" role="status" data-testid="opc-council-models-loading">
                  {t('common.loading', 'Loading...')}
                </div>
              )}
              {councilCtx.availabilityStatus === 'unavailable' && (
                <div class="org-error-banner" role="alert" data-testid="opc-council-models-unavailable">
                  <span>{t('orgUnits.errors.server_no_connection')}</span>
                  <button
                    type="button"
                    class="opc-btn opc-btn-ghost opc-btn-xs"
                    data-testid="opc-council-models-retry-btn"
                    onClick={handleRetryCouncilProbe}
                  >
                    {t('common.retry', 'Retry')}
                  </button>
                </div>
              )}
              {councilCtx.availabilityStatus === 'empty' && (
                <div class="org-error-banner" role="alert" data-testid="opc-council-models-empty">
                  {t('opcHub.wizard.noAiLoggedInHint')}
                </div>
              )}
              <AdvisoryCouncilSettingsSection
                serverId={unit.headServerId}
                sessionName={unit.headSessionKey}
                isMainSession={!unit.headSessionKey.startsWith('deck_sub_')}
                brainAgentType={councilCtx.brainAgentType}
                brainProviderFamily={councilCtx.brainProviderFamily}
                brainModel={councilCtx.brainModel}
                availableModels={councilCtx.availableModels}
              />
            </>
          ) : (
            <div class="opc-hub-state-card">
              <p class="opc-muted">{t('opcHub.modals.councilNeedsSession')}</p>
              {activationError && (
                <div class="opc-error-text" role="alert" data-testid="opc-council-activate-error">{activationError}</div>
              )}
              {onActivateUnit && (
                <button
                  type="button"
                  class="opc-btn opc-btn-primary opc-btn-xs"
                  data-testid="opc-council-activate-btn"
                  disabled={activating}
                  onClick={() => {
                    onActivateUnit(unit);
                  }}
                >
                  {activating
                    ? t('opcHub.status.activating', { defaultValue: 'Starting...' })
                    : t('opcHub.actions.activateNow')}
                </button>
              )}
            </div>
          )}
        </div>
        <div class="opc-inline-foot">
          <button type="button" class="opc-btn opc-btn-primary" onClick={onClose}>{t('opcHub.actions.close')}</button>
        </div>
      </div>
    </div>
  );
}
