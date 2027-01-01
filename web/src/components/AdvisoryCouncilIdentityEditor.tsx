/**
 * Reusable two-layer Advisory Council identity editor shared between
 * `AdvisoryCouncilSettingsSection` and `QuickCollabCouncilTab`.
 *
 * - Layer 1: Council Shared Identity (<= 4000 chars), propagated to all live advisors
 *   without restarting sessions or overwriting individual identities.
 * - Layer 2: Per-advisor Individual Identity (<= 2000 chars), saved per slot without
 *   modifying the shared council block or sibling advisors.
 *
 * Drafts, open panels, and in-flight request guards are keyed by
 * `${slot.slotId}\0${slot.sessionName ?? ''}` so rebinding, detaching, or replacing
 * a slot never leaks an old advisor's draft or late response onto a new advisor.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS,
  ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS,
  isDefaultAdvisorRoleGuidance,
  isDefaultAdvisorRoleLabel,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryCouncilSlotIdentitySnapshot,
} from '@shared/advisory-council.js';
import { updateAdvisoryCouncilIdentities } from '../api/advisory-council.js';

export interface AdvisoryCouncilIdentityEditorProps {
  serverId: string;
  sessionName: string;
  relayOrigin?: string | null;
  config: AdvisoryCouncilConfig | null;
  slotIdentities?: Record<string, AdvisoryCouncilSlotIdentitySnapshot>;
  persistedSlotIds?: ReadonlySet<string>;
  disabled?: boolean;
  onConfigUpdated: (
    config: AdvisoryCouncilConfig,
    slotIdentities?: Record<string, AdvisoryCouncilSlotIdentitySnapshot>,
  ) => void;
  testIdPrefix?: string;
}

function codePointLen(value: string): number {
  return [...value].length;
}

function slotBindingKey(slot: AdvisoryCouncilSlotConfig): string {
  return `${slot.slotId}\0${slot.sessionName ?? ''}`;
}

/** Drop any identity snapshots whose backing session no longer matches the slot binding. */
export function pruneSlotIdentitiesForSlots(
  prev: Record<string, AdvisoryCouncilSlotIdentitySnapshot>,
  slots: readonly AdvisoryCouncilSlotConfig[],
): Record<string, AdvisoryCouncilSlotIdentitySnapshot> {
  const next: Record<string, AdvisoryCouncilSlotIdentitySnapshot> = {};
  for (const slot of slots) {
    const snap = prev[slot.slotId];
    if (!snap) continue;
    // Reject snapshots with mismatched sessionName (and keep legacy sessionName-less ones only while unchanged).
    if (snap.sessionName !== undefined && (snap.sessionName ?? null) !== (slot.sessionName ?? null)) {
      continue;
    }
    next[slot.slotId] = snap;
  }
  return next;
}

export function resolveSlotServerValue(
  slot: AdvisoryCouncilSlotConfig,
  slotIdentities?: Record<string, AdvisoryCouncilSlotIdentitySnapshot>,
): { value: string; overLimit: boolean } {
  const snapshot = slotIdentities?.[slot.slotId];
  // Strict session-binding check: never display or submit another advisor's snapshot.
  const snapshotMatchesBinding = Boolean(
    snapshot
    && (snapshot.sessionName ?? null) === (slot.sessionName ?? null),
  );
  if (snapshot && snapshotMatchesBinding) {
    if (snapshot.overLimit) {
      return { value: snapshot.content, overLimit: true };
    }
    if (slot.adopted || !slot.roleGuidance) {
      return { value: snapshot.content || slot.roleGuidance || '', overLimit: false };
    }
  }
  return { value: slot.roleGuidance ?? '', overLimit: false };
}

function localizedSlotLabel(
  slot: AdvisoryCouncilSlotConfig,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (isDefaultAdvisorRoleLabel(slot.roleKey, slot.roleLabel)) {
    return t(`advisoryCouncil.roles.${slot.roleKey}`, { defaultValue: slot.roleLabel || slot.roleKey });
  }
  return slot.roleLabel || slot.roleKey || slot.slotId;
}

function localizedGuidanceValue(
  slot: AdvisoryCouncilSlotConfig,
  rawValue: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (isDefaultAdvisorRoleGuidance(slot.roleKey, rawValue)) {
    return t(`advisoryCouncil.roleGuidance.${slot.roleKey}`, { defaultValue: rawValue });
  }
  return rawValue;
}

function resolveIdentityError(
  err: unknown,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const errObj = err as { body?: { error?: string; message?: string }; error?: string; code?: string; serverMessage?: string | null };
  const code = errObj?.body?.error ?? errObj?.error ?? errObj?.code ?? '';
  if (typeof code === 'string' && code.startsWith('advisory_council_')) {
    const localized = t(`advisoryCouncil.errors.${code}`, {
      defaultValue: t('advisoryCouncil.errors.generic'),
    });
    const detail = (errObj?.serverMessage ?? errObj?.body?.message ?? '').trim();
    if (detail && detail !== code && !localized.includes(detail)) {
      return `${localized}（${detail.length > 140 ? `${detail.slice(0, 140)}…` : detail}）`;
    }
    return localized;
  }
  const msg = err instanceof Error ? err.message : '';
  return (msg && !/^API\s+\d+:/i.test(msg)) ? msg : t('advisoryCouncil.identity.saveFailed');
}

function pruneMapByKeys<T>(prev: Record<string, T>, liveKeys: ReadonlySet<string>): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(prev)) {
    if (liveKeys.has(key)) {
      next[key] = value;
    } else {
      changed = true;
    }
  }
  return changed ? next : prev;
}

export function AdvisoryCouncilIdentityEditor({
  serverId,
  sessionName,
  relayOrigin = null,
  config,
  slotIdentities,
  persistedSlotIds,
  disabled = false,
  onConfigUpdated,
  testIdPrefix = 'council-identity',
}: AdvisoryCouncilIdentityEditorProps) {
  const { t } = useTranslation();
  const scopeKey = `${serverId}\0${sessionName}\0${relayOrigin ?? ''}`;
  const scopeRef = useRef({ scopeKey });
  scopeRef.current = { scopeKey };
  const sharedSeqRef = useRef(0);
  const slotSeqRef = useRef<Record<string, number>>({});
  const liveBindingKeysRef = useRef<Set<string>>(new Set());

  const [sharedOpen, setSharedOpen] = useState(false);
  const [sharedDraft, setSharedDraft] = useState<string>(config?.sharedIdentity ?? '');
  const [sharedDirty, setSharedDirty] = useState(false);
  const [openSlots, setOpenSlots] = useState<Record<string, boolean>>({});
  const [slotDrafts, setSlotDrafts] = useState<Record<string, string>>({});
  const [slotDirty, setSlotDirty] = useState<Record<string, boolean>>({});
  const [savingKeys, setSavingKeys] = useState<Record<string, boolean>>({});
  const [errorText, setErrorText] = useState('');
  const [noticeText, setNoticeText] = useState('');

  const slots = config?.slots ?? [];
  const currentLiveKeys = new Set<string>();
  for (const slot of slots) {
    currentLiveKeys.add(slotBindingKey(slot));
  }
  liveBindingKeysRef.current = currentLiveKeys;

  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      sharedSeqRef.current += 1;
      slotSeqRef.current = {};
      setSharedDraft(config?.sharedIdentity ?? '');
      setSharedDirty(false);
      const nextDrafts: Record<string, string> = {};
      for (const slot of config?.slots ?? []) {
        const key = slotBindingKey(slot);
        nextDrafts[key] = resolveSlotServerValue(slot, slotIdentities).value;
      }
      setSlotDrafts(nextDrafts);
      setSlotDirty({});
      setOpenSlots({});
      setSavingKeys({});
      setErrorText('');
      setNoticeText('');
      return;
    }

    if (!sharedDirty) {
      setSharedDraft(config?.sharedIdentity ?? '');
    }

    const liveKeys = new Set<string>();
    for (const slot of config?.slots ?? []) {
      liveKeys.add(slotBindingKey(slot));
    }

    // Invalidate sequence numbers for any detached, removed, or rebound slot bindings.
    for (const key of Object.keys(slotSeqRef.current)) {
      if (!liveKeys.has(key)) {
        delete slotSeqRef.current[key];
      }
    }

    setSlotDirty((prev) => pruneMapByKeys(prev, liveKeys));
    setOpenSlots((prev) => pruneMapByKeys(prev, liveKeys));
    setSavingKeys((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (key === 'shared' || liveKeys.has(key.slice('slot:'.length))) {
          next[key] = value;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setSlotDrafts((prev) => {
      const next: Record<string, string> = {};
      for (const slot of config?.slots ?? []) {
        const key = slotBindingKey(slot);
        if (slotDirty[key] && key in prev) {
          next[key] = prev[key];
        } else {
          next[key] = resolveSlotServerValue(slot, slotIdentities).value;
        }
      }
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) {
        return prev;
      }
      return next;
    });
  }, [config?.sharedIdentity, config?.slots, scopeKey, sharedDirty, slotDirty, slotIdentities]);

  const sharedServerVal = config?.sharedIdentity ?? '';
  const sharedLen = codePointLen(sharedDraft);
  const anySaving = Object.values(savingKeys).some(Boolean);
  const busy = disabled || anySaving;

  const setKeySaving = (key: string, active: boolean) => {
    setSavingKeys((prev) => {
      if (active) return { ...prev, [key]: true };
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSaveShared = async (overrideValue?: string) => {
    if (busy || !serverId || !sessionName) return;
    const nextValue = overrideValue !== undefined ? overrideValue : sharedDraft;
    const capturedScope = scopeKey;
    const capturedSeq = ++sharedSeqRef.current;
    setKeySaving('shared', true);
    setErrorText('');
    setNoticeText('');
    try {
      const res = await updateAdvisoryCouncilIdentities(
        serverId,
        { sessionName, sharedIdentity: nextValue },
        relayOrigin,
      );
      if (scopeRef.current.scopeKey !== capturedScope || sharedSeqRef.current !== capturedSeq) {
        return;
      }
      if (res?.config) {
        onConfigUpdated(res.config, res.slotIdentities);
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
      if (!res?.config) {
        onConfigUpdated(nextConfig, res?.slotIdentities);
      }
      setNoticeText(
        nextValue.trim()
          ? t('advisoryCouncil.identity.sharedSavedNotice')
          : t('advisoryCouncil.identity.sharedClearedNotice'),
      );
    } catch (err) {
      if (scopeRef.current.scopeKey === capturedScope && sharedSeqRef.current === capturedSeq) {
        setErrorText(resolveIdentityError(err, t));
      }
    } finally {
      if (scopeRef.current.scopeKey === capturedScope && sharedSeqRef.current === capturedSeq) {
        setKeySaving('shared', false);
      }
    }
  };

  const handleSaveSlot = async (slot: AdvisoryCouncilSlotConfig, overrideValue?: string) => {
    const bindingKey = slotBindingKey(slot);
    const isPersisted = !persistedSlotIds || persistedSlotIds.has(slot.slotId);
    const resolved = resolveSlotServerValue(slot, slotIdentities);
    if (busy || !serverId || !sessionName || !isPersisted || resolved.overLimit) return;
    const draft = overrideValue !== undefined
      ? overrideValue
      : (slotDrafts[bindingKey] ?? resolved.value);
    const capturedScope = scopeKey;
    const capturedSeq = (slotSeqRef.current[bindingKey] ?? 0) + 1;
    slotSeqRef.current[bindingKey] = capturedSeq;
    const savingId = `slot:${bindingKey}`;
    setKeySaving(savingId, true);
    setErrorText('');
    setNoticeText('');
    try {
      const res = await updateAdvisoryCouncilIdentities(
        serverId,
        { sessionName, slotId: slot.slotId, roleGuidance: draft },
        relayOrigin,
      );
      if (
        scopeRef.current.scopeKey !== capturedScope
        || !liveBindingKeysRef.current.has(bindingKey)
        || slotSeqRef.current[bindingKey] !== capturedSeq
      ) {
        return;
      }
      if (res?.config) {
        const returnedSlot = res.config.slots.find((s) => s.slotId === slot.slotId);
        if (!returnedSlot || slotBindingKey(returnedSlot) !== bindingKey) {
          return;
        }
        onConfigUpdated(res.config, res.slotIdentities);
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
      const savedValue = savedSlot
        ? resolveSlotServerValue(savedSlot, res?.slotIdentities ?? slotIdentities).value
        : '';
      setSlotDrafts((prev) => ({ ...prev, [bindingKey]: savedValue }));
      setSlotDirty((prev) => ({ ...prev, [bindingKey]: false }));
      if (!res?.config) {
        onConfigUpdated(nextConfig, res?.slotIdentities);
      }
      setNoticeText(t('advisoryCouncil.identity.individualSavedNotice', {
        name: localizedSlotLabel(slot, t),
      }));
    } catch (err) {
      if (
        scopeRef.current.scopeKey === capturedScope
        && liveBindingKeysRef.current.has(bindingKey)
        && slotSeqRef.current[bindingKey] === capturedSeq
      ) {
        setErrorText(resolveIdentityError(err, t));
      }
    } finally {
      if (
        scopeRef.current.scopeKey === capturedScope
        && liveBindingKeysRef.current.has(bindingKey)
        && slotSeqRef.current[bindingKey] === capturedSeq
      ) {
        setKeySaving(savingId, false);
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
                {savingKeys.shared ? t('common.loading') : t('advisoryCouncil.identity.saveShared')}
              </button>
            </div>
          </div>
        </div>
      )}

      {slots.length > 0 && (
        <div class="advisory-council-individual-list" data-testid={`${testIdPrefix}-individual-list`}>
          {slots.map((slot) => {
            const bindingKey = slotBindingKey(slot);
            const isOpen = Boolean(openSlots[bindingKey]);
            const resolved = resolveSlotServerValue(slot, slotIdentities);
            const serverVal = resolved.value;
            const displayServerVal = resolved.overLimit ? serverVal : localizedGuidanceValue(slot, serverVal, t);
            const isDirty = Boolean(slotDirty[bindingKey]);
            const draft = isDirty ? (slotDrafts[bindingKey] ?? displayServerVal) : displayServerVal;
            const len = codePointLen(draft);
            const slotName = localizedSlotLabel(slot, t);
            const isPersisted = !persistedSlotIds || persistedSlotIds.has(slot.slotId);
            const canEdit = isPersisted && !resolved.overLimit;
            const isSlotSaving = Boolean(savingKeys[`slot:${bindingKey}`]);
            return (
              <div
                key={bindingKey}
                class="advisory-council-individual-item"
                data-testid={`${testIdPrefix}-slot-${slot.slotId}`}
              >
                <button
                  type="button"
                  class="advisory-council-identity-toggle is-compact"
                  data-testid={`${testIdPrefix}-slot-toggle-${slot.slotId}`}
                  aria-expanded={isOpen}
                  onClick={() => setOpenSlots((prev) => ({ ...prev, [bindingKey]: !prev[bindingKey] }))}
                >
                  <span class="advisory-council-identity-toggle-main">
                    <span aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                    <span>
                      {t('advisoryCouncil.identity.individualToggle', {
                        name: slotName,
                      })}
                    </span>
                  </span>
                  <span class={`advisory-council-identity-badge${serverVal ? ' is-set' : ''}`}>
                    {serverVal
                      ? t('advisoryCouncil.identity.configuredBadge', { count: codePointLen(displayServerVal) })
                      : t('advisoryCouncil.identity.unsetBadge')}
                  </span>
                </button>
                {isOpen && (
                  <div
                    class="advisory-council-identity-panel"
                    data-testid={`${testIdPrefix}-slot-panel-${slot.slotId}`}
                  >
                    <div class="advisory-council-settings-help">
                      {!isPersisted
                        ? t('advisoryCouncil.identity.saveSlotFirstHint')
                        : resolved.overLimit
                          ? t('advisoryCouncil.identity.overLimitHint', { max: ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS })
                          : t('advisoryCouncil.identity.individualHelp')}
                    </div>
                    <textarea
                      class="input advisory-council-identity-textarea"
                      rows={3}
                      maxLength={resolved.overLimit ? undefined : ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS}
                      readOnly={resolved.overLimit}
                      aria-label={t('advisoryCouncil.identity.individualToggle', {
                        name: slotName,
                      })}
                      data-testid={`${testIdPrefix}-slot-textarea-${slot.slotId}`}
                      placeholder={t('advisoryCouncil.identity.individualPlaceholder')}
                      value={draft}
                      disabled={busy || !isPersisted}
                      onInput={(e) => {
                        if (!canEdit) return;
                        const value = (e.target as HTMLTextAreaElement).value;
                        setSlotDrafts((prev) => ({ ...prev, [bindingKey]: value }));
                        setSlotDirty((prev) => ({ ...prev, [bindingKey]: true }));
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
                      <div class="advisory-council-identity-actions">
                        {canEdit && (draft.trim() || serverVal) && (
                          <button
                            type="button"
                            class="btn btn-secondary btn-sm"
                            data-testid={`${testIdPrefix}-slot-clear-${slot.slotId}`}
                            disabled={busy}
                            onClick={() => { void handleSaveSlot(slot, ''); }}
                          >
                            {t('advisoryCouncil.identity.clear')}
                          </button>
                        )}
                        <button
                          type="button"
                          class="btn btn-primary btn-sm"
                          data-testid={`${testIdPrefix}-slot-save-${slot.slotId}`}
                          disabled={
                            busy
                            || !canEdit
                            || len > ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS
                            || (!isDirty && draft === displayServerVal)
                          }
                          onClick={() => { void handleSaveSlot(slot); }}
                        >
                          {isSlotSaving ? t('common.loading') : t('advisoryCouncil.identity.saveIndividual')}
                        </button>
                      </div>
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
