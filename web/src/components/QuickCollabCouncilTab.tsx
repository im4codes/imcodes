/**
 * Dedicated top-level Advisory Council management tab inside QuickCollabAgentsModal.
 *
 * - Strictly separated from quick-collab `@all` sub-sessions and cross-device agents.
 * - Quick actions: one-click `@council` broadcast insertion + preset template chips.
 * - Current advisors (0-5): online dot, role/model/adopted badge, `@` mention,
 *   independent `session` identity editor, and "Detach from Council" (auto-unpins
 *   back to ordinary sub-session/pool without stopping the session).
 * - "Add from existing sub-sessions": live filterable list of own non-advisor
 *   sub-sessions; disables `inOpenPair` sessions with an "In open task" badge.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_TEMPLATES,
  isDefaultAdvisorRoleLabel,
  type AdoptableSubSessionDto,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryCouncilSlotIdentitySnapshot,
} from '@shared/advisory-council.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { sanitizeQuickCollabAlias } from '@shared/quick-collab-agents.js';
import {
  adoptAdvisoryCouncilSubSession,
  applyAdvisoryCouncilConfig,
  detachAdvisoryCouncilSlot,
  fetchAdoptableSubSessions,
  fetchAdvisoryCouncilConfig,
} from '../api/advisory-council.js';
import type { AdvisoryCouncilPickerMember } from '../hooks/useAdvisoryCouncilMentions.js';
import { useAgentAvailability } from '../hooks/useAgentAvailability.js';
import {
  buildSelectableOrgAgentTypes,
  isAgentAvailabilityEntryUsable,
} from '../hooks/useOrgUnitQuickLaunch.js';
import { useTransportModelsForAgents } from '../hooks/useTransportModels.js';
import type { WsClient } from '../ws-client.js';
import {
  AdvisoryCouncilIdentityEditor,
  pruneSlotIdentitiesForSlots,
} from './AdvisoryCouncilIdentityEditor.js';
import { CouncilAdvisorModelPicker } from './CouncilAdvisorModelPicker.js';
import { buildAvailableCouncilModels } from './opc/opc-council-models.js';

export interface CouncilIdentityTarget {
  sessionName: string;
  displayAlias: string;
  subtitle: string;
}

export interface QuickCollabCouncilTabProps {
  hostServerId: string;
  hostSessionKey: string;
  relayOrigin?: string | null;
  ws?: WsClient | null;
  config: AdvisoryCouncilConfig | null;
  councilMembers: readonly AdvisoryCouncilPickerMember[];
  onConfigUpdated: (config: AdvisoryCouncilConfig) => void;
  onRefreshQuickCollab?: () => Promise<unknown>;
  onMentionCouncil?: () => void;
  onMentionAdvisor?: (target: { targetServerId: string; targetSessionKey: string; effectiveAlias: string }) => void;
  onJump?: (target: CollabJumpTarget) => void;
  onEditIdentity?: (target: CouncilIdentityTarget) => void;
  onCloseModal: () => void;
}

export function formatAdvisorDisplayName(
  slot: Pick<AdvisoryCouncilSlotConfig, 'roleKey' | 'roleLabel' | 'slotId'>,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (isDefaultAdvisorRoleLabel(slot.roleKey, slot.roleLabel)) {
    return t(`advisoryCouncil.roles.${slot.roleKey}`, {
      defaultValue: slot.roleLabel || slot.roleKey,
    });
  }
  return slot.roleLabel || slot.roleKey || slot.slotId;
}

const KNOWN_COUNCIL_ERROR_CODES = new Set<string>(Object.values(ADVISORY_COUNCIL_ERRORS));

function mapCouncilError(
  err: unknown,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const errObj = err as {
    body?: unknown;
    error?: unknown;
    code?: unknown;
    serverMessage?: unknown;
    message?: unknown;
  };
  let bodyCode = '';
  let bodyMessage = '';
  if (errObj?.body && typeof errObj.body === 'object') {
    const b = errObj.body as { error?: unknown; message?: unknown };
    if (typeof b.error === 'string') bodyCode = b.error;
    if (typeof b.message === 'string') bodyMessage = b.message.trim();
  }
  const rawCode = (
    bodyCode
    || (typeof errObj?.code === 'string' ? errObj.code : '')
    || (typeof errObj?.error === 'string' ? errObj.error : '')
  ).trim();
  const rawMsg = err instanceof Error
    ? err.message
    : (typeof errObj?.message === 'string' ? errObj.message : '');
  const serverDetail = (
    (typeof errObj?.serverMessage === 'string' ? errObj.serverMessage.trim() : '')
    || bodyMessage
    || (rawMsg && !/^API\s+\d+:/i.test(rawMsg) ? rawMsg.trim() : '')
  );

  // Detect known error codes embedded inside generic `API 502: <code>` messages too.
  let matchedCode = rawCode;
  if (!matchedCode) {
    for (const code of KNOWN_COUNCIL_ERROR_CODES) {
      if (rawMsg.includes(code)) {
        matchedCode = code;
        break;
      }
    }
  }

  if (matchedCode === ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR) {
    return t('advisoryCouncil.modal.errorInOpenPair');
  }
  if (matchedCode === ADVISORY_COUNCIL_ERRORS.ALREADY_ADVISOR) {
    return t('advisoryCouncil.modal.errorAlreadyAdvisor');
  }
  if (matchedCode === ADVISORY_COUNCIL_ERRORS.MAX_ADVISORS_REACHED) {
    return t('advisoryCouncil.modal.errorMaxReached', { max: ADVISORY_COUNCIL_MAX_ADVISORS });
  }
  if (matchedCode === ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION) {
    return t('advisoryCouncil.modal.errorInvalidSubSession');
  }

  if (matchedCode && KNOWN_COUNCIL_ERROR_CODES.has(matchedCode)) {
    const localized = t(`advisoryCouncil.errors.${matchedCode}`, {
      defaultValue: t('advisoryCouncil.errors.generic'),
    });
    if (serverDetail && serverDetail !== matchedCode && !localized.includes(serverDetail)) {
      const clipped = serverDetail.length > 140 ? `${serverDetail.slice(0, 140)}…` : serverDetail;
      return `${localized}（${clipped}）`;
    }
    return localized;
  }

  if (serverDetail && !/^API\s+\d+:/i.test(serverDetail)) {
    return serverDetail;
  }
  return t('advisoryCouncil.errors.generic');
}

export function QuickCollabCouncilTab({
  hostServerId,
  hostSessionKey,
  relayOrigin = null,
  ws = null,
  config,
  councilMembers,
  onConfigUpdated,
  onRefreshQuickCollab,
  onMentionCouncil,
  onMentionAdvisor,
  onJump,
  onEditIdentity,
  onCloseModal,
}: QuickCollabCouncilTabProps) {
  const { t } = useTranslation();
  const [adoptable, setAdoptable] = useState<AdoptableSubSessionDto[]>([]);
  const [slotIdentities, setSlotIdentities] = useState<Record<string, AdvisoryCouncilSlotIdentitySnapshot>>({});
  const [adoptableLoading, setAdoptableLoading] = useState(false);
  const [daemonOffline, setDaemonOffline] = useState(false);
  const [search, setSearch] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expandedModelSlotId, setExpandedModelSlotId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const configSeqRef = useRef(0);
  const onConfigUpdatedRef = useRef(onConfigUpdated);
  onConfigUpdatedRef.current = onConfigUpdated;

  const loadAdoptable = useCallback(async (opts?: { silent?: boolean }) => {
    if (!hostServerId || !hostSessionKey) return;
    const seq = ++reqSeqRef.current;
    if (!opts?.silent) setAdoptableLoading(true);
    try {
      const res = await fetchAdoptableSubSessions(hostServerId, hostSessionKey, relayOrigin);
      if (reqSeqRef.current !== seq) return;
      setAdoptable(Array.isArray(res?.adoptableSubSessions) ? res.adoptableSubSessions : []);
      setDaemonOffline(Boolean(res?.daemonOffline));
    } catch {
      if (reqSeqRef.current !== seq) return;
      setAdoptable([]);
      setDaemonOffline(true);
    } finally {
      if (reqSeqRef.current === seq) {
        setAdoptableLoading(false);
      }
    }
  }, [hostServerId, hostSessionKey, relayOrigin]);

  useEffect(() => {
    const seq = ++configSeqRef.current;
    setSlotIdentities({});
    setErrorMsg(null);
    setNoticeMsg(null);
    void loadAdoptable();
    void fetchAdvisoryCouncilConfig(hostServerId, hostSessionKey, relayOrigin, { includeIdentities: true })
      .then((res) => {
        if (configSeqRef.current !== seq) return;
        if (res?.slotIdentities) setSlotIdentities(res.slotIdentities);
        if (res?.config) onConfigUpdatedRef.current(res.config);
      })
      .catch(() => {
        // Keep current cached config on transient failure.
      });
  }, [hostServerId, hostSessionKey, loadAdoptable, relayOrigin]);

  const slots = config?.slots ?? [];
  const activeCount = slots.length;
  const isFull = activeCount >= ADVISORY_COUNCIL_MAX_ADVISORS;

  const hasModelProbeWs = Boolean(ws && activeCount > 0);
  const availabilityState = useAgentAvailability(ws, { enabled: hasModelProbeWs });
  const usableAgentIds = useMemo(() => {
    if (!hasModelProbeWs || availabilityState.detecting || availabilityState.probeFailed || !availabilityState.availability) {
      return [];
    }
    return buildSelectableOrgAgentTypes()
      .filter((a) => isAgentAvailabilityEntryUsable(availabilityState.availability?.[a.id]))
      .map((a) => a.id);
  }, [availabilityState.availability, availabilityState.detecting, availabilityState.probeFailed, hasModelProbeWs]);
  const dynamicCatalogs = useTransportModelsForAgents(ws, usableAgentIds, hostServerId);
  const modelCatalog = useMemo(
    () => buildAvailableCouncilModels({
      availability: hasModelProbeWs && !availabilityState.detecting && !availabilityState.probeFailed
        ? availabilityState.availability
        : null,
      availabilityDetecting: hasModelProbeWs && availabilityState.detecting,
      availabilityFailed: hasModelProbeWs && availabilityState.probeFailed,
      hasHostConnection: Boolean(ws),
      targetWs: ws,
      targetServerId: hostServerId,
      dynamicCatalogs,
    }),
    [
      availabilityState.availability,
      availabilityState.detecting,
      availabilityState.probeFailed,
      dynamicCatalogs,
      hasModelProbeWs,
      hostServerId,
      ws,
    ],
  );

  const memberBySession = useMemo(() => {
    const map = new Map<string, AdvisoryCouncilPickerMember>();
    for (const m of councilMembers) map.set(m.sessionKey, m);
    return map;
  }, [councilMembers]);

  const filteredAdoptable = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return adoptable;
    return adoptable.filter((sub) => (
      sub.sessionName.toLowerCase().includes(q)
      || (sub.label ?? '').toLowerCase().includes(q)
      || sub.agentType.toLowerCase().includes(q)
      || (sub.model ?? '').toLowerCase().includes(q)
    ));
  }, [adoptable, search]);

  // Prune any snapshots whose slot binding changed externally (e.g. reused slot).
  const slotBindingsKey = (config?.slots ?? []).map((s) => `${s.slotId}:${s.sessionName ?? ''}`).join('|');
  useEffect(() => {
    setSlotIdentities((prev) => pruneSlotIdentitiesForSlots(prev, config?.slots ?? []));
    setExpandedModelSlotId((prev) => (prev && (config?.slots ?? []).some((s) => s.slotId === prev) ? prev : null));
  }, [slotBindingsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleApplyTemplate = async (templateId: string) => {
    setBusyKey(`tpl:${templateId}`);
    setExpandedModelSlotId(null);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await applyAdvisoryCouncilConfig(
        hostServerId,
        { sessionName: hostSessionKey, templateId },
        relayOrigin,
      );
      if (res?.ok === false) {
        setErrorMsg(mapCouncilError({ code: res.error, message: res.message }, t));
        return;
      }
      if (res?.slotIdentities) {
        configSeqRef.current += 1;
        setSlotIdentities(pruneSlotIdentitiesForSlots(res.slotIdentities, res.config?.slots ?? config?.slots ?? []));
      } else if (res?.config) {
        setSlotIdentities((prev) => pruneSlotIdentitiesForSlots(prev, res.config!.slots));
      }
      if (res?.config) {
        configSeqRef.current += 1;
        onConfigUpdated(res.config);
        setNoticeMsg(t('advisoryCouncil.settings.appliedNotice', { count: res.config.slots.length }));
      }
      void loadAdoptable({ silent: true });
      void onRefreshQuickCollab?.();
    } catch (err) {
      setErrorMsg(mapCouncilError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const handleAdopt = async (sub: AdoptableSubSessionDto) => {
    if (sub.inOpenPair || isFull) return;
    setBusyKey(`adopt:${sub.sessionName}`);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await adoptAdvisoryCouncilSubSession(
        hostServerId,
        {
          sessionName: hostSessionKey,
          subSessionName: sub.sessionName,
          ...(sub.label ? { roleLabel: sub.label } : {}),
        },
        relayOrigin,
      );
      if (res?.ok === false) {
        setErrorMsg(mapCouncilError({ code: res.error, message: res.message }, t));
        return;
      }
      if (res?.slotIdentities) {
        configSeqRef.current += 1;
        setSlotIdentities(pruneSlotIdentitiesForSlots(res.slotIdentities, res.config?.slots ?? config?.slots ?? []));
      } else if (res?.config) {
        setSlotIdentities((prev) => pruneSlotIdentitiesForSlots(prev, res.config!.slots));
      }
      if (res?.config) {
        configSeqRef.current += 1;
        onConfigUpdated(res.config);
      }
      setNoticeMsg(t('advisoryCouncil.modal.adoptedNotice', { name: sub.label || sub.sessionName }));
      void loadAdoptable({ silent: true });
      void onRefreshQuickCollab?.();
    } catch (err) {
      setErrorMsg(mapCouncilError(err, t));
      void loadAdoptable({ silent: true });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDetach = async (slot: AdvisoryCouncilSlotConfig) => {
    const key = `detach:${slot.slotId}`;
    setBusyKey(key);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await detachAdvisoryCouncilSlot(
        hostServerId,
        {
          sessionName: hostSessionKey,
          slotId: slot.slotId,
          ...(slot.sessionName ? { subSessionName: slot.sessionName } : {}),
        },
        relayOrigin,
      );
      if (res?.ok === false) {
        setErrorMsg(mapCouncilError({ code: res.error, message: res.message }, t));
        return;
      }
      if (res?.slotIdentities) {
        configSeqRef.current += 1;
        setSlotIdentities(pruneSlotIdentitiesForSlots(res.slotIdentities, res.config?.slots ?? config?.slots ?? []));
      } else if (res?.config) {
        setSlotIdentities((prev) => pruneSlotIdentitiesForSlots(prev, res.config!.slots));
      }
      if (res?.config) {
        configSeqRef.current += 1;
        onConfigUpdated(res.config);
      }
      setNoticeMsg(t('advisoryCouncil.modal.detachedNotice', { name: formatAdvisorDisplayName(slot, t) }));
      setExpandedModelSlotId((prev) => (prev === slot.slotId ? null : prev));
      void loadAdoptable({ silent: true });
      void onRefreshQuickCollab?.();
    } catch (err) {
      setErrorMsg(mapCouncilError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSwitchAdvisorModel = async (
    slot: AdvisoryCouncilSlotConfig,
    next: { agentType: string; model: string; label: string },
  ) => {
    if (busyKey !== null) return;
    const reqSeq = ++configSeqRef.current;
    const updatedSlots: AdvisoryCouncilSlotConfig[] = slots.map((s) => {
      if (s.slotId !== slot.slotId) return s;
      const modelChanged = (s.agentType ?? '') !== next.agentType || (s.model ?? '') !== next.model;
      const { adopted: _prevAdopted, ...slotBase } = s;
      return {
        ...(modelChanged ? slotBase : s),
        agentType: next.agentType,
        model: next.model,
      };
    });
    setBusyKey(`model:${slot.slotId}`);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await applyAdvisoryCouncilConfig(
        hostServerId,
        {
          sessionName: hostSessionKey,
          templateId: config?.templateId ?? null,
          slots: updatedSlots,
        },
        relayOrigin,
      );
      if (configSeqRef.current !== reqSeq) return;
      if (res?.ok === false) {
        setErrorMsg(mapCouncilError({ code: res.error, message: res.message }, t));
        return;
      }
      if (res?.slotIdentities) {
        setSlotIdentities(pruneSlotIdentitiesForSlots(res.slotIdentities, res.config?.slots ?? updatedSlots));
      } else if (res?.config) {
        setSlotIdentities((prev) => pruneSlotIdentitiesForSlots(prev, res.config!.slots));
      }
      if (res?.config) {
        onConfigUpdated(res.config);
      }
      setExpandedModelSlotId(null);
      setNoticeMsg(t('advisoryCouncil.modal.modelSwitchedNotice', {
        name: formatAdvisorDisplayName(slot, t),
        model: next.label,
      }));
      void loadAdoptable({ silent: true });
      void onRefreshQuickCollab?.();
    } catch (err) {
      if (configSeqRef.current !== reqSeq) return;
      setErrorMsg(mapCouncilError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  const activeTemplate = useMemo(
    () => (activeCount > 0 && config?.templateId
      ? ADVISORY_COUNCIL_TEMPLATES.find((tpl) => tpl.id === config.templateId) ?? null
      : null),
    [activeCount, config?.templateId],
  );
  const isApplyingTemplate = Boolean(busyKey?.startsWith('tpl:'));

  return (
    <div class="council-modal-tab-body" data-testid="quick-collab-council-panel">
      {errorMsg && (
        <div class="quick-collab-error" role="alert" data-testid="council-modal-error">{errorMsg}</div>
      )}
      {isApplyingTemplate && (
        <div class="advisory-council-feedback-ok council-modal-applying" role="status" data-testid="council-modal-applying">
          {t('advisoryCouncil.modal.applyingTemplate')}
        </div>
      )}
      {noticeMsg && !errorMsg && !isApplyingTemplate && (
        <div class="advisory-council-feedback-ok" role="status" data-testid="council-modal-notice">{noticeMsg}</div>
      )}

      {/* Quick Actions: preset template switcher + @council broadcast */}
      <section class="quick-collab-section council-modal-quick-section">
        <div class="council-modal-quick-header">
          <h3 class="quick-collab-section-title">{t('advisoryCouncil.modal.presetsSectionTitle')}</h3>
          {activeCount > 0 && onMentionCouncil && (
            <button
              type="button"
              class="quick-collab-btn council-modal-broadcast-btn"
              data-testid="council-modal-broadcast-btn"
              disabled={busyKey !== null}
              onClick={() => {
                onMentionCouncil();
                onCloseModal();
              }}
            >
              @{t('advisoryCouncil.broadcast_label')} ({activeCount})
            </button>
          )}
        </div>
        <p class="advisory-council-settings-help council-modal-presets-hint">
          {t('advisoryCouncil.modal.presetsSectionHint')}
        </p>
        <div class="advisory-council-preset-grid" role="group" aria-label={t('advisoryCouncil.settings.presetsLabel')}>
          {ADVISORY_COUNCIL_TEMPLATES.map((tpl) => {
            const active = config?.templateId === tpl.id && activeCount > 0;
            const tplLabel = t(tpl.labelKey, { defaultValue: tpl.defaultLabel });
            const tplDesc = t(tpl.descriptionKey, { defaultValue: tpl.defaultDescription });
            return (
              <button
                key={tpl.id}
                type="button"
                class={`advisory-council-preset-chip${active ? ' is-active' : ''}`}
                disabled={busyKey !== null}
                title={`${tplLabel} — ${tplDesc}`}
                aria-pressed={active}
                data-testid={`council-modal-template-${tpl.id}`}
                onClick={() => void handleApplyTemplate(tpl.id)}
              >
                {t(`advisoryCouncil.presets.${tpl.id}`, tpl.defaultLabel)}
              </button>
            );
          })}
        </div>
        {activeTemplate ? (
          <div class="council-modal-active-template" data-testid="council-modal-active-template">
            <div class="council-modal-active-template-title">
              {t(activeTemplate.labelKey, { defaultValue: activeTemplate.defaultLabel })}
            </div>
            <div class="council-modal-active-template-desc">
              {t(activeTemplate.descriptionKey, { defaultValue: activeTemplate.defaultDescription })}
            </div>
            <div class="council-modal-active-template-roles">
              {activeTemplate.roles.map((role) => (
                <span key={role.slotId} class="council-modal-template-role-pill">
                  {t(role.labelKey, { defaultValue: role.defaultLabel })}
                </span>
              ))}
            </div>
          </div>
        ) : (
          <div class="council-modal-active-template is-idle" data-testid="council-modal-active-template">
            {t('advisoryCouncil.modal.presetsIdleHint')}
          </div>
        )}
      </section>

      {/* Current Advisors */}
      <section class="quick-collab-section">
        <div class="council-modal-section-header">
          <h3 class="quick-collab-section-title">{t('advisoryCouncil.modal.currentSection')}</h3>
          <span class="advisory-council-settings-count">
            {t('advisoryCouncil.settings.seatCount', { count: activeCount, max: ADVISORY_COUNCIL_MAX_ADVISORS })}
          </span>
        </div>
        {slots.length === 0 ? (
          <div class="quick-collab-empty" data-testid="council-modal-empty">
            {t('advisoryCouncil.modal.empty')}
          </div>
        ) : (
          <div class="quick-collab-pinned-list" data-testid="council-modal-advisor-list">
            {slots.map((slot) => {
              const sessionKey = slot.sessionName ?? '';
              const member = sessionKey ? memberBySession.get(sessionKey) : undefined;
              const isOnline = member ? member.online : Boolean(sessionKey);
              const localizedName = formatAdvisorDisplayName(slot, t);
              const displayAlias = sanitizeQuickCollabAlias(localizedName)
                ?? sanitizeQuickCollabAlias(slot.roleKey)
                ?? slot.slotId;
              // Never expose raw internal `deck_sub_*` session IDs in visible advisor subtitles.
              const subtitle = [slot.agentType, slot.model].filter(Boolean).join(' · ');
              const isBusy = busyKey === `detach:${slot.slotId}`;
              const isModelBusy = busyKey === `model:${slot.slotId}`;
              const isModelExpanded = expandedModelSlotId === slot.slotId;
              return (
                <div
                  key={slot.slotId}
                  class={`quick-collab-pinned-row council-modal-advisor-row${isModelExpanded ? ' is-model-expanded' : ''}`}
                  data-testid={`council-modal-advisor-${slot.slotId}`}
                  data-session-key={sessionKey || undefined}
                >
                  <div class="council-modal-advisor-main">
                    <span
                      class={`quick-collab-dot${isOnline ? ' is-online' : ''}`}
                      title={isOnline ? t('quick_collab.online') : t('quick_collab.offline')}
                    />
                    <div class="quick-collab-pinned-info">
                      <div class="council-modal-advisor-name-line">
                        <span class="quick-collab-pinned-alias">{localizedName}</span>
                        <span class="advisory-council-role-tag">{t('advisoryCouncil.modal.advisorBadge')}</span>
                        {slot.adopted && (
                          <span class="council-modal-adopted-badge">{t('advisoryCouncil.modal.adoptedBadge')}</span>
                        )}
                      </div>
                      {subtitle && <div class="quick-collab-pinned-sub">{subtitle}</div>}
                    </div>
                  </div>
                  <div class="quick-collab-pinned-actions council-modal-advisor-actions">
                    {sessionKey && onJump && (
                      <button
                        type="button"
                        class="quick-collab-btn is-primary"
                        disabled={busyKey !== null}
                        data-testid={`council-modal-open-chat-${slot.slotId}`}
                        onClick={() => {
                          onJump({
                            serverId: hostServerId,
                            sessionName: sessionKey,
                            requireOnline: true,
                          });
                          onCloseModal();
                        }}
                      >
                        {t('advisoryCouncil.modal.openChatButton')}
                      </button>
                    )}
                    <button
                      type="button"
                      class={`quick-collab-btn${isModelExpanded ? ' is-active' : ''}`}
                      disabled={busyKey !== null}
                      aria-expanded={isModelExpanded}
                      data-testid={`council-modal-switch-model-${slot.slotId}`}
                      onClick={() => {
                        setErrorMsg(null);
                        setNoticeMsg(null);
                        setExpandedModelSlotId((prev) => (prev === slot.slotId ? null : slot.slotId));
                      }}
                    >
                      {t('advisoryCouncil.modal.switchModelButton')}
                    </button>
                    {sessionKey && onMentionAdvisor && (
                      <button
                        type="button"
                        class="quick-collab-btn is-mention"
                        disabled={busyKey !== null}
                        title={t('quick_collab.mention_title', { target: displayAlias })}
                        aria-label={t('quick_collab.mention_title', { target: displayAlias })}
                        data-testid={`council-modal-mention-${slot.slotId}`}
                        onClick={() => {
                          onMentionAdvisor({
                            targetServerId: hostServerId,
                            targetSessionKey: sessionKey,
                            effectiveAlias: displayAlias,
                          });
                          onCloseModal();
                        }}
                      >
                        @
                      </button>
                    )}
                    {sessionKey && onEditIdentity && (
                      <button
                        type="button"
                        class="quick-collab-btn"
                        disabled={busyKey !== null}
                        data-testid={`council-modal-identity-${slot.slotId}`}
                        onClick={() => onEditIdentity({
                          sessionName: sessionKey,
                          displayAlias,
                          subtitle,
                        })}
                      >
                        {t('quick_collab.identity')}
                      </button>
                    )}
                    <button
                      type="button"
                      class="quick-collab-btn is-danger"
                      disabled={isBusy || busyKey !== null}
                      data-testid={`council-modal-detach-${slot.slotId}`}
                      onClick={() => void handleDetach(slot)}
                    >
                      {t('advisoryCouncil.modal.detachButton')}
                    </button>
                  </div>
                  {isModelExpanded && (
                    <CouncilAdvisorModelPicker
                      slot={slot}
                      availableModels={modelCatalog.availableModels}
                      availabilityStatus={modelCatalog.availabilityStatus}
                      busy={isModelBusy}
                      globalDisabled={busyKey !== null}
                      onApply={(next) => void handleSwitchAdvisorModel(slot, next)}
                      onCancel={() => setExpandedModelSlotId(null)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Two-layer Council Shared Identity & Per-Advisor Individual Identity */}
      <AdvisoryCouncilIdentityEditor
        serverId={hostServerId}
        sessionName={hostSessionKey}
        relayOrigin={relayOrigin}
        config={config}
        slotIdentities={slotIdentities}
        disabled={busyKey !== null}
        testIdPrefix="council-modal-identity-editor"
        onConfigUpdated={(next, nextSlotIdentities) => {
          configSeqRef.current += 1;
          if (nextSlotIdentities) {
            setSlotIdentities(nextSlotIdentities);
          }
          onConfigUpdated(next);
        }}
      />

      {/* Adopt Existing Sub-sessions */}
      <section class="quick-collab-section">
        <div class="council-modal-section-header">
          <h3 class="quick-collab-section-title">{t('advisoryCouncil.modal.adoptSection')}</h3>
          {isFull && (
            <span class="council-modal-limit-badge" data-testid="council-modal-limit-badge">
              {t('advisoryCouncil.settings.limitReached', { max: ADVISORY_COUNCIL_MAX_ADVISORS })}
            </span>
          )}
        </div>
        <p class="advisory-council-settings-help council-modal-adopt-hint">
          {t('advisoryCouncil.modal.adoptHint')}
        </p>
        <input
          type="search"
          class="quick-collab-search-input"
          placeholder={t('advisoryCouncil.modal.adoptSearchPlaceholder')}
          value={search}
          data-testid="council-modal-adopt-search"
          onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
        />
        {adoptableLoading && adoptable.length === 0 ? (
          <div class="quick-collab-empty">{t('common.loading')}</div>
        ) : daemonOffline ? (
          <div class="quick-collab-empty" data-testid="council-modal-offline">{t('advisoryCouncil.modal.daemonOffline')}</div>
        ) : filteredAdoptable.length === 0 ? (
          <div class="quick-collab-empty" data-testid="council-modal-adopt-empty">{t('advisoryCouncil.modal.adoptEmpty')}</div>
        ) : (
          <div class="quick-collab-pinned-list" data-testid="council-modal-adopt-list">
            {filteredAdoptable.map((sub) => {
              const displayName = sub.label?.trim() || sub.sessionName;
              const subtitle = [sub.agentType, sub.model].filter(Boolean).join(' · ');
              const isBusy = busyKey === `adopt:${sub.sessionName}`;
              const disabled = sub.inOpenPair || isFull || isBusy || busyKey !== null;
              return (
                <div
                  key={sub.sessionName}
                  class={`quick-collab-candidate-row council-modal-adopt-row${sub.inOpenPair ? ' is-in-pair' : ''}`}
                  data-testid={`council-modal-adoptable-${sub.sessionName}`}
                >
                  <span
                    class={`quick-collab-dot${sub.state !== 'stopped' ? ' is-online' : ''}`}
                    title={sub.state !== 'stopped' ? t('quick_collab.online') : t('quick_collab.offline')}
                  />
                  <div class="quick-collab-candidate-info">
                    <div class="quick-collab-candidate-name">
                      <span>{displayName}</span>
                      <span class="quick-collab-kind-badge">{t('quick_collab.kind_sub')}</span>
                      {sub.inOpenPair && (
                        <span
                          class="council-modal-open-pair-badge"
                          data-testid={`council-modal-in-pair-${sub.sessionName}`}
                        >
                          {t('advisoryCouncil.modal.inOpenPairBadge')}
                        </span>
                      )}
                    </div>
                    <div class="quick-collab-candidate-sub">
                      {subtitle}
                      {sub.inOpenPair && sub.openPairTitle ? ` · ${sub.openPairTitle}` : ''}
                    </div>
                  </div>
                  <div class="quick-collab-candidate-actions">
                    <button
                      type="button"
                      class="quick-collab-btn is-primary"
                      disabled={disabled}
                      title={sub.inOpenPair ? t('advisoryCouncil.modal.inOpenPairHint') : undefined}
                      data-testid={`council-modal-adopt-btn-${sub.sessionName}`}
                      onClick={() => void handleAdopt(sub)}
                    >
                      {t('advisoryCouncil.modal.adoptButton')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
