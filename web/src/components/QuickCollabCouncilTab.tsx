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
  type AdoptableSubSessionDto,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryCouncilSlotIdentitySnapshot,
} from '@shared/advisory-council.js';
import { sanitizeQuickCollabAlias } from '@shared/quick-collab-agents.js';
import {
  adoptAdvisoryCouncilSubSession,
  applyAdvisoryCouncilConfig,
  detachAdvisoryCouncilSlot,
  fetchAdoptableSubSessions,
  fetchAdvisoryCouncilConfig,
} from '../api/advisory-council.js';
import type { AdvisoryCouncilPickerMember } from '../hooks/useAdvisoryCouncilMentions.js';
import type { WsClient } from '../ws-client.js';
import {
  AdvisoryCouncilIdentityEditor,
  pruneSlotIdentitiesForSlots,
} from './AdvisoryCouncilIdentityEditor.js';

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
  onEditIdentity?: (target: CouncilIdentityTarget) => void;
  onCloseModal: () => void;
}

function mapCouncilError(
  err: unknown,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const rawCode = (err as { body?: { error?: string }; error?: string; code?: string })?.body?.error
    ?? (err as { error?: string })?.error
    ?? (err as { code?: string })?.code
    ?? '';
  const msg = err instanceof Error ? err.message : '';
  if (rawCode === ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR || msg.includes(ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR)) {
    return t('advisoryCouncil.modal.errorInOpenPair');
  }
  if (rawCode === ADVISORY_COUNCIL_ERRORS.ALREADY_ADVISOR || msg.includes(ADVISORY_COUNCIL_ERRORS.ALREADY_ADVISOR)) {
    return t('advisoryCouncil.modal.errorAlreadyAdvisor');
  }
  if (rawCode === ADVISORY_COUNCIL_ERRORS.MAX_ADVISORS_REACHED || msg.includes(ADVISORY_COUNCIL_ERRORS.MAX_ADVISORS_REACHED)) {
    return t('advisoryCouncil.modal.errorMaxReached', { max: ADVISORY_COUNCIL_MAX_ADVISORS });
  }
  if (rawCode === ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION || msg.includes(ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION)) {
    return t('advisoryCouncil.modal.errorInvalidSubSession');
  }
  return msg || t('advisoryCouncil.modal.errorGeneric');
}

export function QuickCollabCouncilTab({
  hostServerId,
  hostSessionKey,
  relayOrigin = null,
  config,
  councilMembers,
  onConfigUpdated,
  onRefreshQuickCollab,
  onMentionCouncil,
  onMentionAdvisor,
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
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const configSeqRef = useRef(0);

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
      if (!opts?.silent && reqSeqRef.current === seq) {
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
        if (res?.config) onConfigUpdated(res.config);
      })
      .catch(() => {
        // Keep current cached config on transient failure.
      });
  }, [hostServerId, hostSessionKey, loadAdoptable, onConfigUpdated, relayOrigin]);

  const slots = config?.slots ?? [];
  const activeCount = slots.length;
  const isFull = activeCount >= ADVISORY_COUNCIL_MAX_ADVISORS;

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
  }, [slotBindingsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleApplyTemplate = async (templateId: string) => {
    setBusyKey(`tpl:${templateId}`);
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
      setNoticeMsg(t('advisoryCouncil.modal.detachedNotice', { name: slot.roleLabel || slot.slotId }));
      void loadAdoptable({ silent: true });
      void onRefreshQuickCollab?.();
    } catch (err) {
      setErrorMsg(mapCouncilError(err, t));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div class="council-modal-tab-body" data-testid="quick-collab-council-panel">
      {errorMsg && (
        <div class="quick-collab-error" role="alert" data-testid="council-modal-error">{errorMsg}</div>
      )}
      {noticeMsg && !errorMsg && (
        <div class="advisory-council-feedback-ok" role="status" data-testid="council-modal-notice">{noticeMsg}</div>
      )}

      {/* Quick Actions: @council broadcast + templates */}
      <section class="quick-collab-section council-modal-quick-section">
        <div class="council-modal-quick-header">
          <h3 class="quick-collab-section-title">{t('advisoryCouncil.modal.quickActionsTitle')}</h3>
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
        <div class="advisory-council-preset-grid" role="group" aria-label={t('advisoryCouncil.settings.presetsLabel')}>
          {ADVISORY_COUNCIL_TEMPLATES.map((tpl) => {
            const active = config?.templateId === tpl.id && activeCount > 0;
            return (
              <button
                key={tpl.id}
                type="button"
                class={`advisory-council-preset-chip${active ? ' is-active' : ''}`}
                disabled={busyKey !== null}
                data-testid={`council-modal-template-${tpl.id}`}
                onClick={() => void handleApplyTemplate(tpl.id)}
              >
                {t(`advisoryCouncil.presets.${tpl.id}`, tpl.defaultLabel)}
              </button>
            );
          })}
        </div>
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
              const displayAlias = sanitizeQuickCollabAlias(slot.roleLabel)
                ?? sanitizeQuickCollabAlias(slot.roleKey)
                ?? sessionKey
                ?? slot.slotId;
              const subtitle = [slot.agentType, slot.model, sessionKey].filter(Boolean).join(' · ');
              const isBusy = busyKey === `detach:${slot.slotId}`;
              return (
                <div
                  key={slot.slotId}
                  class="quick-collab-pinned-row council-modal-advisor-row"
                  data-testid={`council-modal-advisor-${slot.slotId}`}
                >
                  <span
                    class={`quick-collab-dot${isOnline ? ' is-online' : ''}`}
                    title={isOnline ? t('quick_collab.online') : t('quick_collab.offline')}
                  />
                  <div class="quick-collab-pinned-info">
                    <div class="council-modal-advisor-name-line">
                      <span class="quick-collab-pinned-alias">{slot.roleLabel || slot.roleKey}</span>
                      <span class="advisory-council-role-tag">{t('advisoryCouncil.modal.advisorBadge')}</span>
                      {slot.adopted && (
                        <span class="council-modal-adopted-badge">{t('advisoryCouncil.modal.adoptedBadge')}</span>
                      )}
                    </div>
                    {subtitle && <div class="quick-collab-pinned-sub">{subtitle}</div>}
                  </div>
                  <div class="quick-collab-pinned-actions">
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
              const subtitle = [sub.agentType, sub.model, sub.sessionName].filter(Boolean).join(' · ');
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
