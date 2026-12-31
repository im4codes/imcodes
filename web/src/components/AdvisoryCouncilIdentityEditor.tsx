/**
 * Reusable two-layer Advisory Council identity editor shared between
 * `AdvisoryCouncilSettingsSection` and `QuickCollabCouncilTab`.
 *
 * - Layer 1: Council Shared Identity (<= 4000 chars), propagated to all live advisors
 *   without restarting sessions or overwriting individual identities.
 * - Layer 2: Per-advisor Individual Identity (<= 2000 chars), saved per slot without
 *   modifying the shared council block or sibling advisors.
 *
 * Preserves unsaved drafts across parent re-renders and resets cleanly on scope change.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS,
  ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
} from '@shared/advisory-council.js';
import { updateAdvisoryCouncilIdentities } from '../api/advisory-council.js';

export interface AdvisoryCouncilIdentityEditorProps {
  serverId: string;
  sessionName: string;
  relayOrigin?: string | null;
  config: AdvisoryCouncilConfig | null;
  disabled?: boolean;
  onConfigUpdated: (config: AdvisoryCouncilConfig) => void;
  testIdPrefix?: string;
}

function codePointLen(value: string): number {
  return [...value].length;
}

function resolveIdentityError(
  err: unknown,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const code = (err as { body?: { error?: string }; error?: string; code?: string })?.body?.error
    ?? (err as { error?: string })?.error
    ?? (err as { code?: string })?.code
    ?? '';
  if (typeof code === 'string' && code.startsWith('advisory_council_')) {
    return t(`advisoryCouncil.errors.${code}`, {
      defaultValue: t('advisoryCouncil.errors.generic'),
    });
  }
  const msg = err instanceof Error ? err.message : '';
  return msg || t('advisoryCouncil.identity.saveFailed');
}

export function AdvisoryCouncilIdentityEditor({
  serverId,
  sessionName,
  relayOrigin = null,
  config,
  disabled = false,
  onConfigUpdated,
  testIdPrefix = 'council-identity',
}: AdvisoryCouncilIdentityEditorProps) {
  const { t } = useTranslation();
  const scopeKey = `${serverId}\0${sessionName}\0${relayOrigin ?? ''}`;
  const scopeRef = useRef({ scopeKey });
  scopeRef.current = { scopeKey };
  const mutationSeqRef = useRef(0);

  const [sharedOpen, setSharedOpen] = useState(false);
  const [sharedDraft, setSharedDraft] = useState<string>(config?.sharedIdentity ?? '');
  const [sharedDirty, setSharedDirty] = useState(false);
  const [openSlots, setOpenSlots] = useState<Record<string, boolean>>({});
  const [slotDrafts, setSlotDrafts] = useState<Record<string, string>>({});
  const [slotDirty, setSlotDirty] = useState<Record<string, boolean>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [errorText, setErrorText] = useState('');
  const [noticeText, setNoticeText] = useState('');

  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      mutationSeqRef.current += 1;
      setSharedDraft(config?.sharedIdentity ?? '');
      setSharedDirty(false);
      const nextDrafts: Record<string, string> = {};
      for (const slot of config?.slots ?? []) {
        nextDrafts[slot.slotId] = slot.roleGuidance ?? '';
      }
      setSlotDrafts(nextDrafts);
      setSlotDirty({});
      setOpenSlots({});
      setSavingKey(null);
      setErrorText('');
      setNoticeText('');
      return;
    }
    if (!sharedDirty) {
      setSharedDraft(config?.sharedIdentity ?? '');
    }
    setSlotDrafts((prev) => {
      const next: Record<string, string> = { ...prev };
      const liveIds = new Set<string>();
      for (const slot of config?.slots ?? []) {
        liveIds.add(slot.slotId);
        if (!slotDirty[slot.slotId]) {
          next[slot.slotId] = slot.roleGuidance ?? '';
        }
      }
      for (const existingId of Object.keys(next)) {
        if (!liveIds.has(existingId) && !slotDirty[existingId]) {
          delete next[existingId];
        }
      }
      return next;
    });
  }, [config?.sharedIdentity, config?.slots, scopeKey, sharedDirty, slotDirty]);

  const slots = config?.slots ?? [];
  const sharedServerVal = config?.sharedIdentity ?? '';
  const sharedLen = codePointLen(sharedDraft);
  const busy = disabled || savingKey !== null;

  const handleSaveShared = async (overrideValue?: string) => {
    if (busy || !serverId || !sessionName) return;
    const nextValue = overrideValue !== undefined ? overrideValue : sharedDraft;
    const capturedScope = scopeKey;
    const capturedSeq = ++mutationSeqRef.current;
    setSavingKey('shared');
    setErrorText('');
    setNoticeText('');
    try {
      const res = await updateAdvisoryCouncilIdentities(
        serverId,
        { sessionName, sharedIdentity: nextValue },
        relayOrigin,
      );
      if (scopeRef.current.scopeKey !== capturedScope || mutationSeqRef.current !== capturedSeq) {
        return;
      }
      if (res?.ok === false) {
        setErrorText(resolveIdentityError({ code: res.error, message: res.message }, t));
        return;
      }
      const nextConfig: AdvisoryCouncilConfig = res?.config ?? {
        templateId: config?.templateId ?? null,
        slots,
        ...(nextValue.trim() ? { sharedIdentity: nextValue.trim() } : {}),
        ...(config?.defaultVisibility ? { defaultVisibility: config.defaultVisibility } : {}),
        ...(config?.timeoutSec !== undefined ? { timeoutSec: config.timeoutSec } : {}),
        ...(config?.driftWatchdogMode ? { driftWatchdogMode: config.driftWatchdogMode } : {}),
        updatedAt: Date.now(),
      };
      setSharedDraft(nextConfig.sharedIdentity ?? '');
      setSharedDirty(false);
      onConfigUpdated(nextConfig);
      setNoticeText(
        nextValue.trim()
          ? t('advisoryCouncil.identity.sharedSavedNotice')
          : t('advisoryCouncil.identity.sharedClearedNotice'),
      );
    } catch (err) {
      if (scopeRef.current.scopeKey === capturedScope && mutationSeqRef.current === capturedSeq) {
        setErrorText(resolveIdentityError(err, t));
      }
    } finally {
      if (scopeRef.current.scopeKey === capturedScope && mutationSeqRef.current === capturedSeq) {
        setSavingKey(null);
      }
    }
  };

  const handleSaveSlot = async (slot: AdvisoryCouncilSlotConfig) => {
    if (busy || !serverId || !sessionName) return;
    const draft = slotDrafts[slot.slotId] ?? slot.roleGuidance ?? '';
    const capturedScope = scopeKey;
    const capturedSeq = ++mutationSeqRef.current;
    setSavingKey(`slot:${slot.slotId}`);
    setErrorText('');
    setNoticeText('');
    try {
      const res = await updateAdvisoryCouncilIdentities(
        serverId,
        { sessionName, slotId: slot.slotId, roleGuidance: draft },
        relayOrigin,
      );
      if (scopeRef.current.scopeKey !== capturedScope || mutationSeqRef.current !== capturedSeq) {
        return;
      }
      if (res?.ok === false) {
        setErrorText(resolveIdentityError({ code: res.error, message: res.message }, t));
        return;
      }
      const nextSlots = res?.config?.slots ?? slots.map((item) => {
        if (item.slotId !== slot.slotId) return item;
        const { roleGuidance: _prev, ...rest } = item;
        return draft.trim() ? { ...rest, roleGuidance: draft.trim() } : rest;
      });
      const nextConfig: AdvisoryCouncilConfig = res?.config ?? {
        ...(config ?? { templateId: null, updatedAt: Date.now() }),
        slots: nextSlots,
        updatedAt: Date.now(),
      };
      const savedSlot = nextConfig.slots.find((s) => s.slotId === slot.slotId);
      setSlotDrafts((prev) => ({ ...prev, [slot.slotId]: savedSlot?.roleGuidance ?? '' }));
      setSlotDirty((prev) => ({ ...prev, [slot.slotId]: false }));
      onConfigUpdated(nextConfig);
      setNoticeText(t('advisoryCouncil.identity.individualSavedNotice', {
        name: slot.roleLabel || slot.roleKey,
      }));
    } catch (err) {
      if (scopeRef.current.scopeKey === capturedScope && mutationSeqRef.current === capturedSeq) {
        setErrorText(resolveIdentityError(err, t));
      }
    } finally {
      if (scopeRef.current.scopeKey === capturedScope && mutationSeqRef.current === capturedSeq) {
        setSavingKey(null);
      }
    }
  };

  return (
    <div class="advisory-council-identity-section" data-testid={`${testIdPrefix}-section`}>
      <button
        type="button"
        class="advisory-council-identity-toggle"
        data-testid={`${testIdPrefix}-shared-toggle`}
        aria-expanded={sharedOpen}
        onClick={() => setSharedOpen((prev) => !prev)}
      >
        <span class="advisory-council-identity-toggle-main">
          <span aria-hidden="true">{sharedOpen ? '▾' : '▸'}</span>
          <span>{t('advisoryCouncil.identity.sharedTitle')}</span>
        </span>
        <span class={`advisory-council-identity-badge${sharedServerVal ? ' is-set' : ''}`}>
          {sharedServerVal
            ? t('advisoryCouncil.identity.configuredBadge', {
                count: codePointLen(sharedServerVal),
              })
            : t('advisoryCouncil.identity.unsetBadge')}
        </span>
      </button>

      {sharedOpen && (
        <div class="advisory-council-identity-panel" data-testid={`${testIdPrefix}-shared-panel`}>
          <div class="advisory-council-settings-help">
            {t('advisoryCouncil.identity.sharedHelp')}
          </div>
          <textarea
            class="input advisory-council-identity-textarea"
            rows={4}
            maxLength={ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS}
            aria-label={t('advisoryCouncil.identity.sharedTitle')}
            data-testid={`${testIdPrefix}-shared-textarea`}
            placeholder={t('advisoryCouncil.identity.sharedPlaceholder')}
            value={sharedDraft}
            disabled={busy}
            onInput={(e) => {
              setSharedDraft((e.target as HTMLTextAreaElement).value);
              setSharedDirty(true);
              setNoticeText('');
              setErrorText('');
            }}
          />
          <div class="advisory-council-identity-footer">
            <span class="advisory-council-identity-counter" data-testid={`${testIdPrefix}-shared-counter`}>
              {sharedLen}/{ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS}
            </span>
            <div class="advisory-council-identity-actions">
              {(sharedDraft.trim() || sharedServerVal) && (
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  data-testid={`${testIdPrefix}-shared-clear`}
                  disabled={busy}
                  onClick={() => { void handleSaveShared(''); }}
                >
                  {t('advisoryCouncil.identity.clear')}
                </button>
              )}
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-testid={`${testIdPrefix}-shared-save`}
                disabled={busy || sharedLen > ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS || (!sharedDirty && sharedDraft === sharedServerVal)}
                onClick={() => { void handleSaveShared(); }}
              >
                {savingKey === 'shared' ? t('common.loading') : t('advisoryCouncil.identity.saveShared')}
              </button>
            </div>
          </div>
        </div>
      )}

      {slots.length > 0 && (
        <div class="advisory-council-individual-list" data-testid={`${testIdPrefix}-individual-list`}>
          {slots.map((slot) => {
            const isOpen = Boolean(openSlots[slot.slotId]);
            const serverVal = slot.roleGuidance ?? '';
            const draft = slotDrafts[slot.slotId] ?? serverVal;
            const len = codePointLen(draft);
            const isDirty = Boolean(slotDirty[slot.slotId]);
            return (
              <div
                key={slot.slotId}
                class="advisory-council-individual-item"
                data-testid={`${testIdPrefix}-slot-${slot.slotId}`}
              >
                <button
                  type="button"
                  class="advisory-council-identity-toggle is-compact"
                  data-testid={`${testIdPrefix}-slot-toggle-${slot.slotId}`}
                  aria-expanded={isOpen}
                  onClick={() => setOpenSlots((prev) => ({ ...prev, [slot.slotId]: !prev[slot.slotId] }))}
                >
                  <span class="advisory-council-identity-toggle-main">
                    <span aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                    <span>
                      {t('advisoryCouncil.identity.individualToggle', {
                        name: slot.roleLabel || slot.roleKey,
                      })}
                    </span>
                  </span>
                  <span class={`advisory-council-identity-badge${serverVal ? ' is-set' : ''}`}>
                    {serverVal
                      ? t('advisoryCouncil.identity.configuredBadge', { count: codePointLen(serverVal) })
                      : t('advisoryCouncil.identity.unsetBadge')}
                  </span>
                </button>
                {isOpen && (
                  <div
                    class="advisory-council-identity-panel"
                    data-testid={`${testIdPrefix}-slot-panel-${slot.slotId}`}
                  >
                    <div class="advisory-council-settings-help">
                      {t('advisoryCouncil.identity.individualHelp')}
                    </div>
                    <textarea
                      class="input advisory-council-identity-textarea"
                      rows={3}
                      maxLength={ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS}
                      aria-label={t('advisoryCouncil.identity.individualToggle', {
                        name: slot.roleLabel || slot.roleKey,
                      })}
                      data-testid={`${testIdPrefix}-slot-textarea-${slot.slotId}`}
                      placeholder={t('advisoryCouncil.identity.individualPlaceholder')}
                      value={draft}
                      disabled={busy}
                      onInput={(e) => {
                        const value = (e.target as HTMLTextAreaElement).value;
                        setSlotDrafts((prev) => ({ ...prev, [slot.slotId]: value }));
                        setSlotDirty((prev) => ({ ...prev, [slot.slotId]: true }));
                        setNoticeText('');
                        setErrorText('');
                      }}
                    />
                    <div class="advisory-council-identity-footer">
                      <span
                        class="advisory-council-identity-counter"
                        data-testid={`${testIdPrefix}-slot-counter-${slot.slotId}`}
                      >
                        {len}/{ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS}
                      </span>
                      <button
                        type="button"
                        class="btn btn-primary btn-sm"
                        data-testid={`${testIdPrefix}-slot-save-${slot.slotId}`}
                        disabled={busy || len > ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS || (!isDirty && draft === serverVal)}
                        onClick={() => { void handleSaveSlot(slot); }}
                      >
                        {savingKey === `slot:${slot.slotId}` ? t('common.loading') : t('advisoryCouncil.identity.saveIndividual')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {errorText && (
        <div class="advisory-council-feedback-error" role="alert" data-testid={`${testIdPrefix}-error`}>
          {errorText}
        </div>
      )}
      {noticeText && !errorText && (
        <div class="advisory-council-feedback-ok" role="status" data-testid={`${testIdPrefix}-notice`}>
          {noticeText}
        </div>
      )}
    </div>
  );
}
