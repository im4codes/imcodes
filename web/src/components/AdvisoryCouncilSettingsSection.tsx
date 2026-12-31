import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_LABEL_MAX_CHARS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_MAX_TIMEOUT_SEC,
  ADVISORY_COUNCIL_MIN_TIMEOUT_SEC,
  ADVISORY_COUNCIL_TEMPLATES,
  ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
  ADVISORY_DRIFT_WATCHDOG_MODE_LIST,
  selectHeterogeneousAdvisorModels,
  type AdvisorModelCandidate,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryCouncilSlotIdentitySnapshot,
  type AdvisoryDriftWatchdogMode,
  type EffectiveDriftWatchdogState,
} from '@shared/advisory-council.js';
import {
  isAdvisoryDriftWatchdogMode,
} from '@shared/advisory-council-drift.js';
import {
  QUICK_COLLAB_VOTE_VISIBILITY,
  type QuickCollabVoteVisibility,
} from '@shared/quick-collab-votes.js';
import {
  applyAdvisoryCouncilConfig,
  fetchAdvisoryCouncilConfig,
  removeAdvisoryCouncilSlot,
} from '../api/advisory-council.js';
import {
  getAdvisoryCouncilConfig,
  setAdvisoryCouncilConfig,
} from '../stores/advisory-council-store.js';
import {
  AdvisoryCouncilIdentityEditor,
  pruneSlotIdentitiesForSlots,
} from './AdvisoryCouncilIdentityEditor.js';

export interface AdvisoryCouncilModelOption extends AdvisorModelCandidate {
  label: string;
}

export interface AdvisoryCouncilSettingsSectionProps {
  serverId: string;
  sessionName: string;
  isMainSession: boolean;
  brainAgentType?: string;
  brainProviderFamily?: string;
  brainModel?: string;
  availableModels?: readonly AdvisoryCouncilModelOption[];
  initialConfig?: AdvisoryCouncilConfig | null;
  relayOrigin?: string | null;
  disabled?: boolean;
}

function encodeModelValue(agentType?: string, model?: string): string {
  if (!agentType && !model) return '';
  return `${agentType ?? ''}\0${model ?? ''}`;
}

function decodeModelValue(raw: string): { agentType?: string; model?: string } {
  if (!raw) return {};
  const idx = raw.indexOf('\0');
  if (idx < 0) return { model: raw };
  const agentType = raw.slice(0, idx).trim();
  const model = raw.slice(idx + 1).trim();
  return {
    ...(agentType ? { agentType } : {}),
    ...(model ? { model } : {}),
  };
}

function nextSlotId(existing: readonly AdvisoryCouncilSlotConfig[]): string {
  const used = new Set(existing.map((s) => s.slotId));
  for (let i = 1; i <= ADVISORY_COUNCIL_MAX_ADVISORS + 5; i += 1) {
    const candidate = `slot_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `slot_${Date.now()}`;
}

function clampTimeoutSec(raw: number): number {
  if (!Number.isFinite(raw)) return ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC;
  return Math.max(
    ADVISORY_COUNCIL_MIN_TIMEOUT_SEC,
    Math.min(ADVISORY_COUNCIL_MAX_TIMEOUT_SEC, Math.round(raw)),
  );
}

interface AdvisoryCouncilConfigWithAdvanced extends AdvisoryCouncilConfig {
  defaultVisibility?: QuickCollabVoteVisibility;
  timeoutSec?: number;
}

function readServerAdvancedFields(config: AdvisoryCouncilConfig | null | undefined): {
  visibilitySupported: boolean;
  timeoutSupported: boolean;
  driftSupported: boolean;
  visibility: QuickCollabVoteVisibility;
  timeoutSec: number;
  driftWatchdogMode: AdvisoryDriftWatchdogMode;
  effectiveDriftWatchdog: EffectiveDriftWatchdogState | null;
} {
  const ext = config as AdvisoryCouncilConfigWithAdvanced | null | undefined;
  const rawVis = ext?.defaultVisibility;
  const hasVis = rawVis === QUICK_COLLAB_VOTE_VISIBILITY.BLIND || rawVis === QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC;
  const rawTimeout = ext?.timeoutSec;
  const hasTimeout = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout);
  const rawDrift = ext?.driftWatchdogMode;
  const hasDrift = isAdvisoryDriftWatchdogMode(rawDrift);
  const effectiveDrift = ext?.effectiveDriftWatchdog ?? null;
  return {
    visibilitySupported: hasVis,
    timeoutSupported: hasTimeout,
    driftSupported: hasDrift,
    visibility: hasVis ? rawVis : QUICK_COLLAB_VOTE_VISIBILITY.BLIND,
    timeoutSec: hasTimeout ? clampTimeoutSec(rawTimeout) : ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    driftWatchdogMode: hasDrift ? rawDrift : ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
    effectiveDriftWatchdog: effectiveDrift,
  };
}

/**
 * Main-session (Brain) Advisory Council configuration panel.
 * Supports 1-click template presets (0/1/2/3/5), 0-5 editable advisor slots,
 * and collapsible advanced visibility/timeout controls via `?serverId=` REST APIs.
 * When the backend does not expose advanced fields yet, they display as read-only
 * defaults instead of reporting a misleading save.
 * Strictly hidden for sub-sessions and persists zero state to localStorage.
 */
export function AdvisoryCouncilSettingsSection({
  serverId,
  sessionName,
  isMainSession,
  brainAgentType = 'codex-sdk',
  brainProviderFamily,
  brainModel,
  availableModels = [],
  initialConfig,
  relayOrigin,
  disabled = false,
}: AdvisoryCouncilSettingsSectionProps) {
  const { t } = useTranslation();
  const scopeKey = `${serverId}\0${sessionName}\0${relayOrigin ?? ''}`;
  const scopeRef = useRef({ serverId, sessionName, relayOrigin: relayOrigin ?? null, scopeKey });
  scopeRef.current = { serverId, sessionName, relayOrigin: relayOrigin ?? null, scopeKey };
  // Keep latest initialConfig in a ref so unstable object references from parent
  // re-renders never reset drafts or invalidate in-flight saves for the same scopeKey.
  const initialConfigRef = useRef<AdvisoryCouncilConfig | null | undefined>(initialConfig);
  initialConfigRef.current = initialConfig;
  const mutationSeqRef = useRef(0);

  const seedConfig = useMemo<AdvisoryCouncilConfig | null>(() => (
    initialConfigRef.current ?? getAdvisoryCouncilConfig(sessionName, { serverId, relayOrigin })
  ), [scopeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const initialAdvanced = useMemo(() => readServerAdvancedFields(seedConfig), [seedConfig]);

  const [templateId, setTemplateId] = useState<string | null>(seedConfig?.templateId ?? null);
  const [slots, setSlots] = useState<AdvisoryCouncilSlotConfig[]>(seedConfig?.slots ?? []);
  const [sharedIdentity, setSharedIdentity] = useState<string | undefined>(seedConfig?.sharedIdentity);
  const [slotIdentities, setSlotIdentities] = useState<Record<string, AdvisoryCouncilSlotIdentitySnapshot>>({});
  const [persistedSlotIds, setPersistedSlotIds] = useState<Set<string>>(
    () => new Set((seedConfig?.slots ?? []).map((s) => s.slotId)),
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [visibilitySupported, setVisibilitySupported] = useState<boolean>(
    initialAdvanced.visibilitySupported,
  );
  const [timeoutSupported, setTimeoutSupported] = useState<boolean>(
    initialAdvanced.timeoutSupported,
  );
  const [defaultVisibility, setDefaultVisibility] = useState<QuickCollabVoteVisibility>(
    initialAdvanced.visibility,
  );
  const [timeoutSec, setTimeoutSec] = useState<number>(initialAdvanced.timeoutSec);
  const [driftSupported, setDriftSupported] = useState<boolean>(initialAdvanced.driftSupported);
  const [driftWatchdogMode, setDriftWatchdogMode] = useState<AdvisoryDriftWatchdogMode>(
    initialAdvanced.driftWatchdogMode,
  );
  const [effectiveDriftWatchdog, setEffectiveDriftWatchdog] = useState<EffectiveDriftWatchdogState | null>(
    initialAdvanced.effectiveDriftWatchdog,
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [noticeText, setNoticeText] = useState('');

  const applyServerConfig = (
    next: AdvisoryCouncilConfig,
    nextSlotIdentities?: Record<string, AdvisoryCouncilSlotIdentitySnapshot>,
  ) => {
    const adv = readServerAdvancedFields(next);
    setTemplateId(next.templateId);
    setSlots(next.slots);
    setSharedIdentity(next.sharedIdentity);
    if (nextSlotIdentities) {
      setSlotIdentities(pruneSlotIdentitiesForSlots(nextSlotIdentities, next.slots));
    } else {
      setSlotIdentities((prev) => pruneSlotIdentitiesForSlots(prev, next.slots));
    }
    setPersistedSlotIds(new Set(next.slots.map((s) => s.slotId)));
    setVisibilitySupported(adv.visibilitySupported);
    setTimeoutSupported(adv.timeoutSupported);
    setDriftSupported(adv.driftSupported);
    setDefaultVisibility(adv.visibility);
    setTimeoutSec(adv.timeoutSec);
    setDriftWatchdogMode(adv.driftWatchdogMode);
    setEffectiveDriftWatchdog(adv.effectiveDriftWatchdog);
    setDirty(false);
    setAdvisoryCouncilConfig(scopeRef.current.sessionName, next, {
      serverId: scopeRef.current.serverId,
      relayOrigin: scopeRef.current.relayOrigin,
    });
  };

  // Merge identity-only saves without clobbering unsaved template/slot/advanced drafts.
  const mergeIdentityUpdateConfig = (
    next: AdvisoryCouncilConfig,
    nextSlotIdentities?: Record<string, AdvisoryCouncilSlotIdentitySnapshot>,
  ) => {
    if (!dirty) {
      applyServerConfig(next, nextSlotIdentities);
      return;
    }
    setSharedIdentity(next.sharedIdentity);
    if (nextSlotIdentities) {
      setSlotIdentities(pruneSlotIdentitiesForSlots(nextSlotIdentities, next.slots));
    }
    setSlots((prev) => prev.map((item) => {
      const saved = next.slots.find((s) => s.slotId === item.slotId);
      if (!saved || (saved.sessionName ?? null) !== (item.sessionName ?? null)) return item;
      const { roleGuidance: _old, ...rest } = item;
      return saved.roleGuidance ? { ...rest, roleGuidance: saved.roleGuidance } : rest;
    }));
    setAdvisoryCouncilConfig(scopeRef.current.sessionName, next, {
      serverId: scopeRef.current.serverId,
      relayOrigin: scopeRef.current.relayOrigin,
    });
  };

  useEffect(() => {
    const {
      serverId: currentServerId,
      sessionName: currentSessionName,
      relayOrigin: currentRelayOrigin,
    } = scopeRef.current;
    if (!isMainSession || !currentServerId || !currentSessionName) return undefined;
    let cancelled = false;
    const capturedScopeKey = scopeKey;
    const capturedSeq = ++mutationSeqRef.current;
    const nextSeed = initialConfigRef.current ?? getAdvisoryCouncilConfig(currentSessionName, {
      serverId: currentServerId,
      relayOrigin: currentRelayOrigin,
    });
    const seedAdv = readServerAdvancedFields(nextSeed);
    setTemplateId(nextSeed?.templateId ?? null);
    setSlots(nextSeed?.slots ?? []);
    setSharedIdentity(nextSeed?.sharedIdentity);
    setSlotIdentities({});
    setPersistedSlotIds(new Set((nextSeed?.slots ?? []).map((s) => s.slotId)));
    setVisibilitySupported(seedAdv.visibilitySupported);
    setTimeoutSupported(seedAdv.timeoutSupported);
    setDriftSupported(seedAdv.driftSupported);
    setDefaultVisibility(seedAdv.visibility);
    setTimeoutSec(seedAdv.timeoutSec);
    setDriftWatchdogMode(seedAdv.driftWatchdogMode);
    setEffectiveDriftWatchdog(seedAdv.effectiveDriftWatchdog);
    setSaving(false);
    setDirty(false);
    setNoticeText('');
    setErrorText('');
    setLoading(true);
    void fetchAdvisoryCouncilConfig(
      currentServerId,
      currentSessionName,
      currentRelayOrigin,
      { includeIdentities: true },
    )
      .then((res) => {
        if (
          cancelled
          || !res?.config
          || scopeRef.current.scopeKey !== capturedScopeKey
          || mutationSeqRef.current !== capturedSeq
        ) {
          return;
        }
        applyServerConfig(res.config, res.slotIdentities);
      })
      .catch(() => {
        // Keep seeded config quietly if server fetch fails on initial open.
      })
      .finally(() => {
        if (
          !cancelled
          && scopeRef.current.scopeKey === capturedScopeKey
          && mutationSeqRef.current === capturedSeq
        ) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isMainSession, scopeKey]);

  if (!isMainSession) {
    return null;
  }

  const busy = disabled || saving || loading;
  const isAtLimit = slots.length >= ADVISORY_COUNCIL_MAX_ADVISORS;

  const resolveErrorText = (err: unknown): string => {
    if (err && typeof err === 'object') {
      const code = (err as { code?: unknown }).code;
      if (typeof code === 'string' && code.startsWith('advisory_council_')) {
        return t(`advisoryCouncil.errors.${code}`, {
          defaultValue: t('advisoryCouncil.errors.generic'),
        });
      }
    }
    return t('advisoryCouncil.errors.generic');
  };

  const handleApplyPreset = async (nextTemplateId: string | null) => {
    if (busy || !serverId || !sessionName) return;
    setSaving(true);
    setErrorText('');
    setNoticeText('');

    const tpl = nextTemplateId
      ? ADVISORY_COUNCIL_TEMPLATES.find((item) => item.id === nextTemplateId)
      : undefined;

    let nextSlots: AdvisoryCouncilSlotConfig[] = [];
    if (tpl) {
      const picks = selectHeterogeneousAdvisorModels(
        tpl.roles.length,
        availableModels,
        {
          agentType: brainAgentType,
          providerFamily: brainProviderFamily,
          model: brainModel,
        },
      );
      nextSlots = tpl.roles.map((role, index) => {
        const pick = picks[index];
        return {
          slotId: role.slotId,
          roleKey: role.roleKey,
          roleLabel: t(role.labelKey, { defaultValue: role.defaultLabel }),
          stance: role.stance,
          roleGuidance: role.roleGuidance,
          ...(pick?.agentType ? { agentType: pick.agentType } : {}),
          ...(pick?.model ? { model: pick.model } : {}),
        };
      });
    }

    const capturedScopeKey = scopeKey;
    const capturedSeq = ++mutationSeqRef.current;
    try {
      const res = await applyAdvisoryCouncilConfig(
        serverId,
        {
          sessionName,
          templateId: nextTemplateId,
          slots: nextSlots,
          ...(visibilitySupported ? { defaultVisibility } : {}),
          ...(timeoutSupported ? { timeoutSec: clampTimeoutSec(timeoutSec) } : {}),
          ...(driftSupported ? { driftWatchdogMode } : {}),
        },
        relayOrigin,
      );
      if (scopeRef.current.scopeKey !== capturedScopeKey || mutationSeqRef.current !== capturedSeq) {
        return;
      }
      const sentVis = visibilitySupported;
      const sentTimeout = timeoutSupported;
      const sentDrift = driftSupported;
      const savedConfig: AdvisoryCouncilConfig = res?.config ?? {
        templateId: nextTemplateId,
        slots: nextSlots,
        ...(sharedIdentity ? { sharedIdentity } : {}),
        updatedAt: Date.now(),
      };
      const savedAdv = readServerAdvancedFields(savedConfig);
      applyServerConfig(savedConfig, res?.slotIdentities);
      const advancedConfirmed = (!sentVis || savedAdv.visibilitySupported)
        && (!sentTimeout || savedAdv.timeoutSupported)
        && (!sentDrift || savedAdv.driftSupported);
      if (advancedConfirmed) {
        setNoticeText(
          nextTemplateId === null
            ? t('advisoryCouncil.settings.disabledNotice')
            : t('advisoryCouncil.settings.appliedNotice', { count: savedConfig.slots.length }),
        );
      }
    } catch (err) {
      if (scopeRef.current.scopeKey === capturedScopeKey && mutationSeqRef.current === capturedSeq) {
        setErrorText(resolveErrorText(err));
      }
    } finally {
      if (scopeRef.current.scopeKey === capturedScopeKey && mutationSeqRef.current === capturedSeq) {
        setSaving(false);
      }
    }
  };

  const handleSaveSlots = async () => {
    if (busy || !serverId || !sessionName) return;
    setSaving(true);
    setErrorText('');
    setNoticeText('');
    const sanitizedSlots = slots.slice(0, ADVISORY_COUNCIL_MAX_ADVISORS).map((slot, index) => ({
      ...slot,
      roleLabel: slot.roleLabel.trim() || t('advisoryCouncil.settings.defaultRoleLabel', { index: index + 1 }),
    }));
    const capturedScopeKey = scopeKey;
    const capturedSeq = ++mutationSeqRef.current;
    try {
      const res = await applyAdvisoryCouncilConfig(
        serverId,
        {
          sessionName,
          templateId,
          slots: sanitizedSlots,
          ...(visibilitySupported ? { defaultVisibility } : {}),
          ...(timeoutSupported ? { timeoutSec: clampTimeoutSec(timeoutSec) } : {}),
          ...(driftSupported ? { driftWatchdogMode } : {}),
        },
        relayOrigin,
      );
      if (scopeRef.current.scopeKey !== capturedScopeKey || mutationSeqRef.current !== capturedSeq) {
        return;
      }
      const sentVis = visibilitySupported;
      const sentTimeout = timeoutSupported;
      const sentDrift = driftSupported;
      const savedConfig: AdvisoryCouncilConfig = res?.config ?? {
        templateId,
        slots: sanitizedSlots,
        ...(sharedIdentity ? { sharedIdentity } : {}),
        updatedAt: Date.now(),
      };
      const savedAdv = readServerAdvancedFields(savedConfig);
      applyServerConfig(savedConfig, res?.slotIdentities);
      const advancedConfirmed = (!sentVis || savedAdv.visibilitySupported)
        && (!sentTimeout || savedAdv.timeoutSupported)
        && (!sentDrift || savedAdv.driftSupported);
      if (advancedConfirmed) {
        setNoticeText(t('advisoryCouncil.settings.savedNotice'));
      }
    } catch (err) {
      if (scopeRef.current.scopeKey === capturedScopeKey && mutationSeqRef.current === capturedSeq) {
        setErrorText(resolveErrorText(err));
      }
    } finally {
      if (scopeRef.current.scopeKey === capturedScopeKey && mutationSeqRef.current === capturedSeq) {
        setSaving(false);
      }
    }
  };

  const handleAddAdvisor = () => {
    if (busy || isAtLimit) return;
    mutationSeqRef.current += 1;
    const pick = selectHeterogeneousAdvisorModels(
      slots.length + 1,
      availableModels,
      {
        agentType: brainAgentType,
        providerFamily: brainProviderFamily,
        model: brainModel,
      },
    )[slots.length];
    const slotId = nextSlotId(slots);
    const index = slots.length + 1;
    setSlots((prev) => [
      ...prev,
      {
        slotId,
        roleKey: `advisor_${index}`,
        roleLabel: t('advisoryCouncil.settings.defaultRoleLabel', { index }),
        ...(pick?.agentType ? { agentType: pick.agentType } : {}),
        ...(pick?.model ? { model: pick.model } : {}),
      },
    ]);
    setTemplateId(null);
    setDirty(true);
    setNoticeText('');
    setErrorText('');
  };

  const handleRemoveSlot = async (slot: AdvisoryCouncilSlotConfig) => {
    if (busy) return;
    // Keep all unsaved edits intact when there are local draft changes or the slot
    // has not been persisted yet; the unified Save call commits the final list.
    if (dirty || !persistedSlotIds.has(slot.slotId)) {
      mutationSeqRef.current += 1;
      setSlots((prev) => prev.filter((item) => item.slotId !== slot.slotId));
      setTemplateId(null);
      setDirty(true);
      setNoticeText('');
      setErrorText('');
      return;
    }
    setSaving(true);
    setErrorText('');
    setNoticeText('');
    const capturedScopeKey = scopeKey;
    const capturedSeq = ++mutationSeqRef.current;
    try {
      const res = await removeAdvisoryCouncilSlot(serverId, sessionName, slot.slotId, relayOrigin);
      if (scopeRef.current.scopeKey !== capturedScopeKey || mutationSeqRef.current !== capturedSeq) {
        return;
      }
      const nextSlots = res?.config?.slots ?? slots.filter((item) => item.slotId !== slot.slotId);
      const savedConfig: AdvisoryCouncilConfig = res?.config ?? {
        templateId: nextSlots.length === 0 ? null : templateId,
        slots: nextSlots,
        updatedAt: Date.now(),
      };
      applyServerConfig(savedConfig, res?.slotIdentities);
      setNoticeText(t('advisoryCouncil.settings.removedNotice'));
    } catch (err) {
      if (scopeRef.current.scopeKey === capturedScopeKey && mutationSeqRef.current === capturedSeq) {
        setErrorText(resolveErrorText(err));
      }
    } finally {
      if (scopeRef.current.scopeKey === capturedScopeKey && mutationSeqRef.current === capturedSeq) {
        setSaving(false);
      }
    }
  };

  const updateSlot = (slotId: string, patch: Partial<AdvisoryCouncilSlotConfig>) => {
    if (busy) return;
    mutationSeqRef.current += 1;
    setSlots((prev) => prev.map((item) => (item.slotId === slotId ? { ...item, ...patch } : item)));
    setDirty(true);
    setNoticeText('');
  };

  const isOffActive = templateId === null && slots.length === 0;

  return (
    <section
      class="advisory-council-settings"
      data-testid="advisory-council-settings"
      aria-label={t('advisoryCouncil.settings.title')}
    >
      <div class="advisory-council-settings-header">
        <span class="advisory-council-settings-title">{t('advisoryCouncil.settings.title')}</span>
        <span class="advisory-council-settings-count" data-testid="advisory-council-slot-count">
          {t('advisoryCouncil.settings.seatCount', {
            count: slots.length,
            max: ADVISORY_COUNCIL_MAX_ADVISORS,
          })}
        </span>
      </div>

      <div class="advisory-council-settings-help">
        {t('advisoryCouncil.settings.help', { max: ADVISORY_COUNCIL_MAX_ADVISORS })}
      </div>

      <div class="advisory-council-preset-grid" role="group" aria-label={t('advisoryCouncil.settings.presetsLabel')}>
        <button
          type="button"
          class={`advisory-council-preset-chip${isOffActive ? ' is-active' : ''}`}
          data-testid="advisory-council-preset-off"
          aria-pressed={isOffActive}
          disabled={busy || loading}
          onClick={() => { void handleApplyPreset(null); }}
        >
          {t('advisoryCouncil.presets.off')}
        </button>
        {ADVISORY_COUNCIL_TEMPLATES.map((tpl) => {
          const active = templateId === tpl.id;
          return (
            <button
              key={tpl.id}
              type="button"
              class={`advisory-council-preset-chip${active ? ' is-active' : ''}`}
              data-testid={`advisory-council-preset-${tpl.id}`}
              aria-pressed={active}
              title={t(tpl.descriptionKey, { defaultValue: tpl.defaultDescription })}
              disabled={busy || loading}
              onClick={() => { void handleApplyPreset(tpl.id); }}
            >
              {t(`advisoryCouncil.presets.${tpl.id}`, { defaultValue: tpl.defaultLabel })}
            </button>
          );
        })}
      </div>

      <div class="advisory-council-slot-list" data-testid="advisory-council-slot-list">
        {slots.length === 0 ? (
          <div class="advisory-council-slot-empty" data-testid="advisory-council-empty-state">
            {t('advisoryCouncil.settings.empty')}
          </div>
        ) : (
          slots.map((slot, index) => {
            const currentModelValue = encodeModelValue(slot.agentType, slot.model);
            const hasMatchingOption = !currentModelValue || availableModels.some(
              (m) => encodeModelValue(m.agentType, m.model) === currentModelValue,
            );
            return (
              <div
                key={slot.slotId}
                class="advisory-council-slot-row"
                data-testid={`advisory-council-slot-${slot.slotId}`}
              >
                <input
                  type="text"
                  class="input"
                  maxLength={ADVISORY_COUNCIL_LABEL_MAX_CHARS}
                  aria-label={t('advisoryCouncil.settings.roleLabelAria', { index: index + 1 })}
                  data-testid={`advisory-council-role-input-${slot.slotId}`}
                  value={slot.roleLabel}
                  disabled={busy}
                  placeholder={t('advisoryCouncil.settings.defaultRoleLabel', { index: index + 1 })}
                  onInput={(e) => {
                    updateSlot(slot.slotId, { roleLabel: (e.target as HTMLInputElement).value });
                  }}
                />
                <select
                  class="input"
                  aria-label={t('advisoryCouncil.settings.modelSelectAria', { index: index + 1 })}
                  data-testid={`advisory-council-model-select-${slot.slotId}`}
                  value={currentModelValue}
                  disabled={busy}
                  onChange={(e) => {
                    const parsed = decodeModelValue((e.target as HTMLSelectElement).value);
                    updateSlot(slot.slotId, {
                      agentType: parsed.agentType,
                      model: parsed.model,
                    });
                  }}
                >
                  <option value="">{t('advisoryCouncil.settings.autoModel')}</option>
                  {!hasMatchingOption && currentModelValue && (
                    <option value={currentModelValue}>
                      {[slot.agentType, slot.model].filter(Boolean).join(' · ')}
                    </option>
                  )}
                  {availableModels.map((candidate) => {
                    const val = encodeModelValue(candidate.agentType, candidate.model);
                    return (
                      <option key={val} value={val}>
                        {candidate.label}
                      </option>
                    );
                  })}
                </select>
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  data-testid={`advisory-council-remove-${slot.slotId}`}
                  aria-label={t('advisoryCouncil.settings.removeAdvisorAria', { label: slot.roleLabel || slot.slotId })}
                  disabled={busy}
                  onClick={() => { void handleRemoveSlot(slot); }}
                >
                  {t('advisoryCouncil.settings.removeAdvisor')}
                </button>
              </div>
            );
          })
        )}
      </div>

      <div class="advisory-council-slot-actions">
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-testid="advisory-council-add-btn"
          disabled={busy || isAtLimit}
          onClick={handleAddAdvisor}
        >
          {isAtLimit
            ? t('advisoryCouncil.settings.limitReached', { max: ADVISORY_COUNCIL_MAX_ADVISORS })
            : t('advisoryCouncil.settings.addAdvisor')}
        </button>

        {dirty && (
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-testid="advisory-council-save-btn"
            disabled={busy}
            onClick={() => { void handleSaveSlots(); }}
          >
            {saving ? t('common.loading') : t('advisoryCouncil.settings.saveChanges')}
          </button>
        )}
      </div>

      <div class="advisory-council-drift-setting" data-testid="advisory-council-drift-setting">
        <div class="advisory-council-drift-setting-head">
          <span class="advisory-council-field-label">{t('advisoryCouncil.driftWatchdog.title')}</span>
          {effectiveDriftWatchdog && (
            <span
              class={`advisory-council-drift-source-badge${effectiveDriftWatchdog.enabled ? ' is-on' : ' is-off'}`}
              data-testid="advisory-council-drift-source-badge"
            >
              {t(`advisoryCouncil.driftWatchdog.sources.${effectiveDriftWatchdog.source}`)}
            </span>
          )}
        </div>
        <div
          class="advisory-council-drift-mode-group"
          role="group"
          aria-label={t('advisoryCouncil.driftWatchdog.title')}
        >
          {ADVISORY_DRIFT_WATCHDOG_MODE_LIST.map((mode) => {
            const active = driftWatchdogMode === mode;
            return (
              <button
                key={mode}
                type="button"
                class={`advisory-council-preset-chip advisory-council-drift-mode-btn${active ? ' is-active' : ''}`}
                data-testid={`advisory-council-drift-mode-${mode}`}
                aria-pressed={active}
                disabled={busy || !driftSupported}
                onClick={() => {
                  if (!driftSupported || busy || driftWatchdogMode === mode) return;
                  mutationSeqRef.current += 1;
                  setDriftWatchdogMode(mode);
                  setDirty(true);
                  setNoticeText('');
                  setErrorText('');
                }}
              >
                {t(`advisoryCouncil.driftWatchdog.modes.${mode}`)}
              </button>
            );
          })}
        </div>
        <div class="advisory-council-settings-help">
          {t('advisoryCouncil.driftWatchdog.help')}
        </div>
      </div>

      <AdvisoryCouncilIdentityEditor
        serverId={serverId}
        sessionName={sessionName}
        relayOrigin={relayOrigin}
        config={{
          templateId,
          slots,
          ...(sharedIdentity ? { sharedIdentity } : {}),
          ...(visibilitySupported ? { defaultVisibility } : {}),
          ...(timeoutSupported ? { timeoutSec } : {}),
          ...(driftSupported ? { driftWatchdogMode } : {}),
          ...(effectiveDriftWatchdog ? { effectiveDriftWatchdog } : {}),
          updatedAt: seedConfig?.updatedAt ?? 0,
        }}
        slotIdentities={slotIdentities}
        persistedSlotIds={persistedSlotIds}
        disabled={busy}
        testIdPrefix="advisory-council-identity"
        onConfigUpdated={(next, nextSlotIdentities) => {
          mergeIdentityUpdateConfig(next, nextSlotIdentities);
        }}
      />

      <button
        type="button"
        class="advisory-council-advanced-toggle"
        data-testid="advisory-council-advanced-toggle"
        aria-expanded={advancedOpen}
        onClick={() => setAdvancedOpen((prev) => !prev)}
      >
        <span aria-hidden="true">{advancedOpen ? '▾' : '▸'}</span>
        <span>{t('advisoryCouncil.settings.advancedTitle')}</span>
      </button>

      {advancedOpen && (
        <div class="advisory-council-advanced-panel" data-testid="advisory-council-advanced-panel">
          <label class="advisory-council-field">
            <span class="advisory-council-field-label">{t('advisoryCouncil.settings.visibilityLabel')}</span>
            <select
              class="input"
              data-testid="advisory-council-visibility-select"
              value={defaultVisibility}
              disabled={busy || !visibilitySupported}
              onChange={(e) => {
                if (!visibilitySupported) return;
                mutationSeqRef.current += 1;
                setDefaultVisibility((e.target as HTMLSelectElement).value as QuickCollabVoteVisibility);
                setDirty(true);
              }}
            >
              <option value={QUICK_COLLAB_VOTE_VISIBILITY.BLIND}>
                {t('advisoryCouncil.settings.visibilityBlind')}
              </option>
              <option value={QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC}>
                {t('advisoryCouncil.settings.visibilityPublic')}
              </option>
            </select>
          </label>

          <label class="advisory-council-field">
            <span class="advisory-council-field-label">
              {t('advisoryCouncil.settings.timeoutLabel', {
                min: ADVISORY_COUNCIL_MIN_TIMEOUT_SEC,
                max: ADVISORY_COUNCIL_MAX_TIMEOUT_SEC,
              })}
            </span>
            <input
              type="number"
              class="input"
              min={ADVISORY_COUNCIL_MIN_TIMEOUT_SEC}
              max={ADVISORY_COUNCIL_MAX_TIMEOUT_SEC}
              step={5}
              data-testid="advisory-council-timeout-input"
              value={String(timeoutSec)}
              disabled={busy || !timeoutSupported}
              onInput={(e) => {
                if (!timeoutSupported) return;
                mutationSeqRef.current += 1;
                const parsed = Number.parseInt((e.target as HTMLInputElement).value, 10);
                setTimeoutSec(clampTimeoutSec(parsed));
                setDirty(true);
              }}
            />
          </label>

          {(!visibilitySupported || !timeoutSupported) && (
            <div class="advisory-council-settings-help" data-testid="advisory-council-advanced-readonly-note">
              {t('advisoryCouncil.settings.advancedUnsupported')}
            </div>
          )}
        </div>
      )}

      {errorText && (
        <div class="advisory-council-feedback-error" role="alert" data-testid="advisory-council-error">
          {errorText}
        </div>
      )}
      {noticeText && !errorText && (
        <div class="advisory-council-feedback-ok" role="status" data-testid="advisory-council-notice">
          {noticeText}
        </div>
      )}
    </section>
  );
}
