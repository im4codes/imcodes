import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { MOBILE_ASSISTANT_ERROR } from '@shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_ACTION_DELIVERY,
  MOBILE_ASSISTANT_ACTION_LIMITS,
  MOBILE_ASSISTANT_ACTION_NAV_MODE,
  MOBILE_ASSISTANT_ACTION_STATUS,
  MOBILE_ASSISTANT_ACTION_TYPE,
  defaultMobileAssistantActionSettings,
  getVisibleMobileAssistantActionTypes,
  type MobileAssistantAction,
  type MobileAssistantActionDelivery,
  type MobileAssistantActionSettings,
  type MobileAssistantActionStatus,
  type MobileAssistantActionType,
} from '@shared/mobile-assistant-actions.js';
import { ApiError } from '../api.js';
import {
  cancelMobileAssistantAction,
  getMobileAssistantActionSettings,
  listMobileAssistantActions,
  saveMobileAssistantActionSettings,
  triggerMobileAssistantAction,
} from '../api/mobile-assistant-actions.js';
import {
  getNativePersonalAssistantPlatform,
  hasNativePersonalAssistantActionOptions,
  openNativeNotificationListenerSettings,
  setNativePersonalAssistantActionOptions,
} from '../mobile-assistant-bridge.js';
import { extractApiErrorMessage } from '../util/channel-plugins-ui.js';

const TTL_PRESETS = [900, 3_600, 21_600, 86_400, 259_200, 604_800] as const;

const CANCELLABLE_STATUSES = new Set<MobileAssistantActionStatus>([
  MOBILE_ASSISTANT_ACTION_STATUS.PENDING,
  MOBILE_ASSISTANT_ACTION_STATUS.QUEUED,
  MOBILE_ASSISTANT_ACTION_STATUS.CLAIMED,
]);

function isNotFoundError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 404
      || err.code === MOBILE_ASSISTANT_ERROR.NOT_FOUND
      || err.errorCode === MOBILE_ASSISTANT_ERROR.NOT_FOUND;
  }
  return false;
}

function isHttpStatusError(err: unknown, status: number): boolean {
  return err instanceof ApiError && err.status === status;
}

function formatActionTime(ms: number | null): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '';
  }
}

function statusBadgeClass(status: MobileAssistantActionStatus): string {
  if (status === MOBILE_ASSISTANT_ACTION_STATUS.EXECUTED) return 'is-ok';
  if (status === MOBILE_ASSISTANT_ACTION_STATUS.FAILED || status === MOBILE_ASSISTANT_ACTION_STATUS.EXPIRED) return 'is-err';
  if (status === MOBILE_ASSISTANT_ACTION_STATUS.CANCELLED) return 'is-off';
  return 'is-warn';
}

interface MergeAllowlistResult {
  items: string[];
  droppedForLimit: number;
}

/**
 * Merge allowlist entries matching server semantics in shared/mobile-assistant-actions.ts.
 * - Shortcuts: split ONLY on newlines so commas inside a shortcut name (e.g. "Home, Lights") stay intact;
 *   dedupe case-insensitively.
 * - Broadcast actions: split on commas/semicolons/newlines; dedupe case-sensitively because
 *   checkMobileAssistantActionPolicy matches broadcast actions with exact case.
 */
function mergeAllowlistEntries(
  existing: readonly string[],
  rawInput: string,
  opts: { splitCommas: boolean; caseSensitive: boolean },
): MergeAllowlistResult {
  const keyOf = (val: string) => (opts.caseSensitive ? val : val.toLowerCase());
  const seen = new Set(existing.map(keyOf));
  const out = [...existing];
  let droppedForLimit = 0;
  const parts = opts.splitCommas ? rawInput.split(/[,，;；\n]+/) : rawInput.split(/\r?\n+/);
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = keyOf(trimmed);
    if (seen.has(key)) continue;
    if (out.length >= MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ALLOWLIST_ENTRIES) {
      droppedForLimit += 1;
      continue;
    }
    seen.add(key);
    out.push(trimmed);
  }
  return { items: out, droppedForLimit };
}

type BuildTestPayloadResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false };

function buildTestPayload(
  actionType: MobileAssistantActionType,
  rawTarget: string,
  title: string,
): BuildTestPayloadResult {
  const target = rawTarget.trim();
  if (actionType === MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT) {
    if (!target) return { ok: false };
    return { ok: true, payload: { shortcutName: target } };
  }
  if (actionType === MOBILE_ASSISTANT_ACTION_TYPE.OPEN_NAVIGATION) {
    if (!target) return { ok: false };
    return { ok: true, payload: { destination: target, mode: MOBILE_ASSISTANT_ACTION_NAV_MODE.DRIVING } };
  }
  if (actionType === MOBILE_ASSISTANT_ACTION_TYPE.DIAL_PHONE) {
    if (!target) return { ok: false };
    return { ok: true, payload: { phoneNumber: target } };
  }
  if (actionType === MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_SMS) {
    return {
      ok: true,
      payload: target ? { recipients: [target], body: title } : { body: title },
    };
  }
  if (actionType === MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_EMAIL) {
    return {
      ok: true,
      payload: target
        ? { to: [target], subject: title, body: title }
        : { subject: title, body: title },
    };
  }
  if (actionType === MOBILE_ASSISTANT_ACTION_TYPE.OPEN_URL) {
    if (!target) return { ok: false };
    return { ok: true, payload: { url: target } };
  }
  if (actionType === MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST) {
    if (!target) return { ok: false };
    return { ok: true, payload: { action: target, extras: { source: 'imcodes_test' } } };
  }
  return { ok: true, payload: { text: target || title } };
}

export function MobileAssistantActionsCard() {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<MobileAssistantActionSettings>(() => defaultMobileAssistantActionSettings());
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [actions, setActions] = useState<MobileAssistantAction[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [serverUnsupported, setServerUnsupported] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [shortcutInput, setShortcutInput] = useState('');
  const [shortcutNotice, setShortcutNotice] = useState<string | null>(null);
  const [broadcastInput, setBroadcastInput] = useState('');
  const [broadcastNotice, setBroadcastNotice] = useState<string | null>(null);
  const [androidNotifNotice, setAndroidNotifNotice] = useState<string | null>(null);
  const [refreshingList, setRefreshingList] = useState(false);
  const [historyNotice, setHistoryNotice] = useState<{ kind: 'ok' | 'err'; text: string; source: 'load' | 'cancel' } | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const [testType, setTestType] = useState<MobileAssistantActionType>(MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD);
  const [testDelivery, setTestDelivery] = useState<MobileAssistantActionDelivery>(MOBILE_ASSISTANT_ACTION_DELIVERY.PUSH_TAP);
  const [testTitle, setTestTitle] = useState('');
  const [testTarget, setTestTarget] = useState('');
  const [triggering, setTriggering] = useState(false);
  const [triggerNotice, setTriggerNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const tRef = useRef(t);
  tRef.current = t;
  const historySeqRef = useRef(0);
  const refreshRequestSeqRef = useRef(0);
  const platform = getNativePersonalAssistantPlatform();
  const isIos = platform === 'ios';
  const isAndroid = platform === 'android';
  const showIos = !isAndroid;
  const showAndroid = !isIos;
  const visibleActionTypes = getVisibleMobileAssistantActionTypes(platform);
  const effectiveTestType = visibleActionTypes.includes(testType)
    ? testType
    : MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD;
  const policyDisabled = saving || serverUnsupported || !settingsLoaded;

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    const historySeq = ++historySeqRef.current;
    refreshRequestSeqRef.current += 1;
    setRefreshingList(false);
    setLoading(true);
    setLoadError(null);
    setServerUnsupported(false);
    setSettingsLoaded(false);
    try {
      const [settingsRes, listRes] = await Promise.allSettled([
        getMobileAssistantActionSettings(signal),
        listMobileAssistantActions({ limit: 20 }, signal),
      ]);
      if (signal?.aborted) return;

      if (settingsRes.status === 'fulfilled') {
        setSettings(settingsRes.value);
        setSettingsLoaded(true);
      } else if (isNotFoundError(settingsRes.reason)) {
        setServerUnsupported(true);
        setLoadError(tRef.current('mobile_assistant_actions.error_server_upgrade_required'));
      } else {
        setLoadError(extractApiErrorMessage(settingsRes.reason, tRef.current('mobile_assistant_actions.error_load')));
      }
      if (listRes.status === 'fulfilled' && historySeq === historySeqRef.current) {
        setActions(listRes.value);
        setHistoryNotice((prev) => (prev?.source === 'load' ? null : prev));
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  const refreshHistory = async () => {
    // Separate request busy ownership from data version so interleaved cancel/trigger
    // mutations can reject stale list payloads without stranding the Refresh button.
    const dataSeq = ++historySeqRef.current;
    const reqSeq = ++refreshRequestSeqRef.current;
    setRefreshingList(true);
    try {
      const list = await listMobileAssistantActions({ limit: 20 });
      if (dataSeq !== historySeqRef.current) return;
      setActions(list);
      setHistoryNotice((prev) => (prev?.source === 'load' ? null : prev));
    } catch (err) {
      if (dataSeq !== historySeqRef.current) return;
      setHistoryNotice({
        kind: 'err',
        source: 'load',
        text: extractApiErrorMessage(err, t('mobile_assistant_actions.history.load_error')),
      });
    } finally {
      if (reqSeq === refreshRequestSeqRef.current) setRefreshingList(false);
    }
  };

  const toggleActionType = (actionType: MobileAssistantActionType) => {
    setSettings((prev) => {
      const exists = prev.allowedActionTypes.includes(actionType);
      return {
        ...prev,
        allowedActionTypes: exists
          ? prev.allowedActionTypes.filter((item) => item !== actionType)
          : [...prev.allowedActionTypes, actionType],
      };
    });
  };

  const addShortcutTags = (raw: string) => {
    const merged = mergeAllowlistEntries(settings.allowedShortcuts, raw, {
      splitCommas: false,
      caseSensitive: false,
    });
    setSettings((prev) => ({
      ...prev,
      allowedShortcuts: merged.items,
    }));
    setShortcutInput('');
    setShortcutNotice(
      merged.droppedForLimit > 0
        ? t('mobile_assistant_actions.allowlist_limit_reached', {
            max: MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ALLOWLIST_ENTRIES,
          })
        : null,
    );
  };

  const removeShortcutTag = (value: string) => {
    setShortcutNotice(null);
    setSettings((prev) => ({
      ...prev,
      allowedShortcuts: prev.allowedShortcuts.filter((item) => item !== value),
    }));
  };

  const addBroadcastTags = (raw: string) => {
    const merged = mergeAllowlistEntries(settings.allowedBroadcastActions, raw, {
      splitCommas: true,
      caseSensitive: true,
    });
    setSettings((prev) => ({
      ...prev,
      allowedBroadcastActions: merged.items,
    }));
    setBroadcastInput('');
    setBroadcastNotice(
      merged.droppedForLimit > 0
        ? t('mobile_assistant_actions.allowlist_limit_reached', {
            max: MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ALLOWLIST_ENTRIES,
          })
        : null,
    );
  };

  const removeBroadcastTag = (value: string) => {
    setBroadcastNotice(null);
    setSettings((prev) => ({
      ...prev,
      allowedBroadcastActions: prev.allowedBroadcastActions.filter((item) => item !== value),
    }));
  };

  const handleSave = async () => {
    if (!settingsLoaded || serverUnsupported) return;
    setSaving(true);
    setNotice(null);
    try {
      const latest = await getMobileAssistantActionSettings();
      const visibleTypeSet = new Set<MobileAssistantActionType>(visibleActionTypes);
      const mergedAllowedTypes: MobileAssistantActionType[] = [
        ...latest.allowedActionTypes.filter((item) => !visibleTypeSet.has(item)),
        ...settings.allowedActionTypes.filter((item) => visibleTypeSet.has(item)),
      ];
      const mergedShortcuts = showIos && shortcutInput.trim()
        ? mergeAllowlistEntries(settings.allowedShortcuts, shortcutInput, {
            splitCommas: false,
            caseSensitive: false,
          })
        : { items: showIos ? settings.allowedShortcuts : latest.allowedShortcuts, droppedForLimit: 0 };
      const mergedBroadcasts = showAndroid && broadcastInput.trim()
        ? mergeAllowlistEntries(settings.allowedBroadcastActions, broadcastInput, {
            splitCommas: true,
            caseSensitive: true,
          })
        : { items: showAndroid ? settings.allowedBroadcastActions : latest.allowedBroadcastActions, droppedForLimit: 0 };
      if (showIos) {
        setShortcutNotice(
          mergedShortcuts.droppedForLimit > 0
            ? t('mobile_assistant_actions.allowlist_limit_reached', {
                max: MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ALLOWLIST_ENTRIES,
              })
            : null,
        );
      }
      if (showAndroid) {
        setBroadcastNotice(
          mergedBroadcasts.droppedForLimit > 0
            ? t('mobile_assistant_actions.allowlist_limit_reached', {
                max: MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ALLOWLIST_ENTRIES,
              })
            : null,
        );
      }
      const next: MobileAssistantActionSettings = {
        ...latest,
        enabled: settings.enabled,
        defaultTtlSeconds: settings.defaultTtlSeconds,
        allowedActionTypes: mergedAllowedTypes,
        allowedShortcuts: showIos ? mergedShortcuts.items : latest.allowedShortcuts,
        allowUnlistedShortcuts: showIos ? settings.allowUnlistedShortcuts : latest.allowUnlistedShortcuts,
        allowedBroadcastActions: showAndroid ? mergedBroadcasts.items : latest.allowedBroadcastActions,
      };
      if (showIos) setShortcutInput('');
      if (showAndroid) setBroadcastInput('');
      const saved = await saveMobileAssistantActionSettings(next);
      setSettings(saved);
      if (hasNativePersonalAssistantActionOptions()) {
        await setNativePersonalAssistantActionOptions(saved);
      }
      setNotice({ kind: 'ok', text: t('mobile_assistant_actions.saved') });
    } catch (err) {
      setNotice({
        kind: 'err',
        text: isNotFoundError(err)
          ? t('mobile_assistant_actions.error_server_upgrade_required')
          : extractApiErrorMessage(err, t('mobile_assistant_actions.save_failed')),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleOpenNotificationAccess = async () => {
    setAndroidNotifNotice(null);
    const opened = await openNativeNotificationListenerSettings();
    setAndroidNotifNotice(
      opened
        ? t('mobile_assistant_actions.android.notification_access_opened')
        : t('mobile_assistant_actions.android.notification_access_unavailable'),
    );
  };

  const handleTriggerTest = async (e: Event) => {
    e.preventDefault();
    setTriggerNotice(null);
    const effectiveTitle = testTitle.trim() || t('mobile_assistant_actions.test.default_title');
    const built = buildTestPayload(effectiveTestType, testTarget, effectiveTitle);
    if (!built.ok) {
      setTriggerNotice({
        kind: 'err',
        text: t('mobile_assistant_actions.test.target_required'),
      });
      return;
    }
    setTriggering(true);
    try {
      const created = await triggerMobileAssistantAction({
        actionType: effectiveTestType,
        delivery: testDelivery,
        title: effectiveTitle,
        body: t('mobile_assistant_actions.test.default_body'),
        payload: built.payload,
        ttlSeconds: settings.defaultTtlSeconds,
      });
      // Advance sequence so an older in-flight list response cannot overwrite the new item.
      historySeqRef.current += 1;
      setActions((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      setTriggerNotice({ kind: 'ok', text: t('mobile_assistant_actions.test.sent') });
    } catch (err) {
      setTriggerNotice({
        kind: 'err',
        text: extractApiErrorMessage(err, t('mobile_assistant_actions.test.failed')),
      });
    } finally {
      setTriggering(false);
    }
  };

  const handleCancelAction = async (id: string) => {
    setCancellingId(id);
    setHistoryNotice(null);
    try {
      const updated = await cancelMobileAssistantAction(id);
      // Advance sequence so an older in-flight list fetch cannot restore the cancelled row.
      historySeqRef.current += 1;
      setActions((prev) => prev.map((item) => (item.id === id ? updated : item)));
      setHistoryNotice({ kind: 'ok', source: 'cancel', text: t('mobile_assistant_actions.history.cancelled_notice') });
    } catch (err) {
      if (isHttpStatusError(err, 409)) {
        setHistoryNotice({ kind: 'err', source: 'cancel', text: t('mobile_assistant_actions.history.cancel_conflict') });
        await refreshHistory();
      } else if (isNotFoundError(err)) {
        historySeqRef.current += 1;
        setActions((prev) => prev.filter((item) => item.id !== id));
        setHistoryNotice({ kind: 'err', source: 'cancel', text: t('mobile_assistant_actions.history.cancel_not_found') });
        await refreshHistory();
      } else {
        setHistoryNotice({
          kind: 'err',
          source: 'cancel',
          text: extractApiErrorMessage(err, t('mobile_assistant_actions.history.cancel_failed')),
        });
      }
    } finally {
      setCancellingId(null);
    }
  };

  const shortcutPresets = [
    t('mobile_assistant_actions.shortcuts.preset_brief'),
    t('mobile_assistant_actions.shortcuts.preset_home'),
    t('mobile_assistant_actions.shortcuts.preset_focus'),
  ];

  const ttlLabel = (seconds: number): string => {
    if (seconds < 3_600) return t('mobile_assistant_actions.ttl_minutes', { count: Math.round(seconds / 60) });
    if (seconds < 86_400) return t('mobile_assistant_actions.ttl_hours', { count: Math.round(seconds / 3_600) });
    return t('mobile_assistant_actions.ttl_days', { count: Math.round(seconds / 86_400) });
  };

  return (
    <div class="settings-card maa-card" data-testid="mobile-assistant-actions-card">
      <div class="la-card-head">
        <div>
          <h2 class="settings-card-heading">{t('mobile_assistant_actions.title')}</h2>
          <p class="la-desc">{t('mobile_assistant_actions.desc')}</p>
        </div>
      </div>

      {loadError && (
        <div class="mas-banner is-err maa-banner-with-action" role="alert" data-testid="maa-load-error">
          <span>{loadError}</span>
          {!serverUnsupported && !settingsLoaded && (
            <button
              type="button"
              class="settings-btn-secondary mas-btn-compact"
              data-testid="maa-load-retry-btn"
              onClick={() => void loadAll()}
            >
              {t('common.retry')}
            </button>
          )}
        </div>
      )}

      {loading ? (
        <p class="mas-muted">{t('common.loading')}</p>
      ) : (
        <div class="maa-sections">
          {/* 1. Master Switch & Allowed Action Types */}
          <section class="mas-section" data-testid="maa-safety-section">
            <div class="mas-toggle-row">
              <div class="mas-toggle-info">
                <span class="mas-toggle-title">{t('mobile_assistant_actions.enabled_title')}</span>
                <span class="mas-help">{t('mobile_assistant_actions.enabled_desc')}</span>
              </div>
              <label class="la-switch-label">
                <input
                  type="checkbox"
                  data-testid="maa-enabled-toggle"
                  disabled={policyDisabled}
                  checked={settings.enabled}
                  onChange={(e) => setSettings((prev) => ({
                    ...prev,
                    enabled: (e.currentTarget as HTMLInputElement).checked,
                  }))}
                />
                <span>{settings.enabled ? t('mobile_assistant.on') : t('mobile_assistant.off')}</span>
              </label>
            </div>

            <div class="mas-field">
              <span class="mas-label">{t('mobile_assistant_actions.allowed_types_label')}</span>
              <div class="maa-type-grid" data-testid="maa-allowed-types-grid">
                {visibleActionTypes.map((actionType) => {
                  const checked = settings.allowedActionTypes.includes(actionType);
                  return (
                    <label key={actionType} class={`maa-type-check${checked ? ' is-checked' : ''}`}>
                      <input
                        type="checkbox"
                        data-testid={`maa-type-${actionType}`}
                        disabled={policyDisabled}
                        checked={checked}
                        onChange={() => toggleActionType(actionType)}
                      />
                      <span>{t(`mobile_assistant_actions.types.${actionType}`)}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <div class="mas-field">
              <label class="mas-label" for="maa-ttl-select">{t('mobile_assistant_actions.ttl_label')}</label>
              <select
                id="maa-ttl-select"
                class="mas-input maa-ttl-select"
                data-testid="maa-ttl-select"
                disabled={policyDisabled}
                value={String(settings.defaultTtlSeconds)}
                onChange={(e) => setSettings((prev) => ({
                  ...prev,
                  defaultTtlSeconds: Number((e.currentTarget as HTMLSelectElement).value) || MOBILE_ASSISTANT_ACTION_LIMITS.DEFAULT_TTL_SECONDS,
                }))}
              >
                {TTL_PRESETS.map((sec) => (
                  <option key={sec} value={String(sec)}>{ttlLabel(sec)}</option>
                ))}
              </select>
            </div>
          </section>

          {/* 2. Apple Shortcuts Allowlist (iOS and cross-device Web only) */}
          {showIos && (
          <section class="mas-section" data-testid="maa-shortcuts-allowlist-section">
            <div class="mas-section-head">
              <div>
                <h3 class="mas-section-title">{t('mobile_assistant_actions.shortcuts.title')}</h3>
                <p class="mas-section-desc">{t('mobile_assistant_actions.shortcuts.desc')}</p>
              </div>
            </div>

            <div class="mas-preset-row">
              <span class="mas-preset-label">{t('mobile_assistant_sms.filter.presets_label')}</span>
              {shortcutPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  class="mas-preset-btn"
                  disabled={policyDisabled}
                  onClick={() => addShortcutTags(preset)}
                >
                  + {preset}
                </button>
              ))}
            </div>

            <p class="mas-help">{t('mobile_assistant_actions.shortcuts.exact_hint')}</p>

            <div class="mas-chip-input-row">
              <textarea
                rows={1}
                class="mas-input mas-token-textarea"
                data-testid="maa-shortcut-input"
                disabled={policyDisabled}
                placeholder={t('mobile_assistant_actions.shortcuts.placeholder')}
                value={shortcutInput}
                onInput={(e) => setShortcutInput((e.currentTarget as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    addShortcutTags(shortcutInput);
                  }
                }}
              />
              <button
                type="button"
                class="settings-btn-secondary mas-btn-compact"
                data-testid="maa-shortcut-add-btn"
                disabled={policyDisabled || !shortcutInput.trim()}
                onClick={() => addShortcutTags(shortcutInput)}
              >
                {t('mobile_assistant_sms.filter.add_btn')}
              </button>
            </div>

            {shortcutNotice && (
              <p class="mas-inline-notice is-err" role="alert" data-testid="maa-shortcut-notice">{shortcutNotice}</p>
            )}

            {settings.allowedShortcuts.length > 0 && (
              <div class="mas-chip-list" data-testid="maa-shortcut-chips">
                {settings.allowedShortcuts.map((item) => (
                  <span key={item} class="mas-chip maa-tag-chip">
                    <span class="mas-chip-text">{item}</span>
                    <button
                      type="button"
                      class="mas-chip-remove"
                      aria-label={t('mobile_assistant_sms.filter.remove_chip', { value: item })}
                      disabled={policyDisabled}
                      onClick={() => removeShortcutTag(item)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}

            <label class="mas-check-row maa-optin-row">
              <input
                type="checkbox"
                data-testid="maa-allow-unlisted-toggle"
                disabled={policyDisabled}
                checked={settings.allowUnlistedShortcuts}
                onChange={(e) => setSettings((prev) => ({
                  ...prev,
                  allowUnlistedShortcuts: (e.currentTarget as HTMLInputElement).checked,
                }))}
              />
              <span>{t('mobile_assistant_actions.shortcuts.allow_unlisted')}</span>
            </label>
          </section>
          )}

          {/* 3. Android Notification Listener & Broadcast Allowlist (Android and cross-device Web only) */}
          {showAndroid && (
          <section class="mas-section" data-testid="maa-android-section">
            <div class="mas-section-head">
              <div>
                <h3 class="mas-section-title">{t('mobile_assistant_actions.android.title')}</h3>
                <p class="mas-section-desc">{t('mobile_assistant_actions.android.desc')}</p>
              </div>
              {isAndroid && (
              <button
                type="button"
                class="settings-btn-secondary mas-btn-compact"
                data-testid="maa-open-notif-access-btn"
                onClick={() => void handleOpenNotificationAccess()}
              >
                {t('mobile_assistant_actions.android.open_notification_access')}
              </button>
              )}
            </div>

            {!isAndroid && (
              <p class="mas-help">{t('mobile_assistant_actions.android.cross_device_hint')}</p>
            )}
            {isAndroid && androidNotifNotice && (
              <p class="mas-help is-emphasis" data-testid="maa-notif-access-notice">{androidNotifNotice}</p>
            )}

            <div class="mas-field">
              <label class="mas-label" for="maa-broadcast-input">
                {t('mobile_assistant_actions.android.broadcast_allowlist_label')}
              </label>
              <span class="mas-help">{t('mobile_assistant_actions.android.broadcast_case_hint')}</span>
              <div class="mas-chip-input-row">
                <textarea
                  id="maa-broadcast-input"
                  rows={1}
                  class="mas-input mas-token-textarea mas-mono"
                  data-testid="maa-broadcast-input"
                  disabled={policyDisabled}
                  placeholder={t('mobile_assistant_actions.android.broadcast_placeholder')}
                  value={broadcastInput}
                  onInput={(e) => setBroadcastInput((e.currentTarget as HTMLTextAreaElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      addBroadcastTags(broadcastInput);
                    }
                  }}
                />
                <button
                  type="button"
                  class="settings-btn-secondary mas-btn-compact"
                  data-testid="maa-broadcast-add-btn"
                  disabled={policyDisabled || !broadcastInput.trim()}
                  onClick={() => addBroadcastTags(broadcastInput)}
                >
                  {t('mobile_assistant_sms.filter.add_btn')}
                </button>
              </div>
              {broadcastNotice && (
                <p class="mas-inline-notice is-err" role="alert" data-testid="maa-broadcast-notice">{broadcastNotice}</p>
              )}
              {settings.allowedBroadcastActions.length > 0 && (
                <div class="mas-chip-list" data-testid="maa-broadcast-chips">
                  {settings.allowedBroadcastActions.map((item) => (
                    <span key={item} class="mas-chip maa-tag-chip">
                      <span class="mas-chip-text mas-mono">{item}</span>
                      <button
                        type="button"
                        class="mas-chip-remove"
                        aria-label={t('mobile_assistant_sms.filter.remove_chip', { value: item })}
                        disabled={policyDisabled}
                        onClick={() => removeBroadcastTag(item)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </section>
          )}

          <div class="mas-save-bar">
            <button
              type="button"
              class="settings-btn-primary"
              data-testid="maa-save-btn"
              disabled={policyDisabled}
              onClick={() => void handleSave()}
            >
              {saving ? t('common.loading') : t('mobile_assistant_actions.save_btn')}
            </button>
            {notice && (
              <span
                class={`mas-inline-notice ${notice.kind === 'err' ? 'is-err' : 'is-ok'}`}
                data-testid="maa-save-notice"
              >
                {notice.text}
              </span>
            )}
          </div>

          {/* 4. Send Test Action & Recent Reverse Actions */}
          <section class="mas-section" data-testid="maa-history-section">
            <div class="mas-section-head">
              <div>
                <h3 class="mas-section-title">{t('mobile_assistant_actions.history.title')}</h3>
                <p class="mas-section-desc">{t('mobile_assistant_actions.history.desc')}</p>
              </div>
              <button
                type="button"
                class="settings-btn-secondary mas-btn-compact"
                data-testid="maa-history-refresh-btn"
                disabled={refreshingList || serverUnsupported}
                onClick={() => void refreshHistory()}
              >
                {refreshingList ? t('common.loading') : t('mobile_assistant_sms.inbox.refresh')}
              </button>
            </div>

            {historyNotice && (
              <div
                class={`mas-banner ${historyNotice.kind === 'err' ? 'is-err' : 'is-ok'}`}
                role={historyNotice.kind === 'err' ? 'alert' : 'status'}
                data-testid="maa-history-notice"
              >
                {historyNotice.text}
              </div>
            )}

            <form class="maa-test-form" onSubmit={(e) => void handleTriggerTest(e)}>
              <div class="mas-grid-2">
                <select
                  class="mas-input"
                  data-testid="maa-test-type-select"
                  disabled={triggering || serverUnsupported}
                  value={effectiveTestType}
                  onChange={(e) => {
                    setTestType((e.currentTarget as HTMLSelectElement).value as MobileAssistantActionType);
                    setTriggerNotice(null);
                  }}
                >
                  {visibleActionTypes.map((actionType) => (
                    <option key={actionType} value={actionType}>
                      {t(`mobile_assistant_actions.types.${actionType}`)}
                    </option>
                  ))}
                </select>
                <select
                  class="mas-input"
                  data-testid="maa-test-delivery-select"
                  disabled={triggering || serverUnsupported}
                  value={testDelivery}
                  onChange={(e) => setTestDelivery((e.currentTarget as HTMLSelectElement).value as MobileAssistantActionDelivery)}
                >
                  <option value={MOBILE_ASSISTANT_ACTION_DELIVERY.PUSH_TAP}>
                    {t('mobile_assistant_actions.delivery.push_tap')}
                  </option>
                  <option value={MOBILE_ASSISTANT_ACTION_DELIVERY.QUEUE}>
                    {t('mobile_assistant_actions.delivery.queue')}
                  </option>
                </select>
              </div>
              <div class="mas-grid-2">
                <input
                  type="text"
                  class="mas-input"
                  data-testid="maa-test-title-input"
                  disabled={triggering || serverUnsupported}
                  placeholder={t('mobile_assistant_actions.test.title_placeholder')}
                  value={testTitle}
                  onInput={(e) => setTestTitle((e.currentTarget as HTMLInputElement).value)}
                />
                <input
                  type="text"
                  class="mas-input"
                  data-testid="maa-test-target-input"
                  disabled={triggering || serverUnsupported}
                  placeholder={t(`mobile_assistant_actions.test.target_placeholder_${effectiveTestType}`, {
                    defaultValue: t('mobile_assistant_actions.test.target_placeholder'),
                  })}
                  value={testTarget}
                  onInput={(e) => setTestTarget((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <div class="mas-save-bar">
                <button
                  type="submit"
                  class="settings-btn-secondary mas-btn-compact"
                  data-testid="maa-test-send-btn"
                  disabled={triggering || serverUnsupported}
                >
                  {triggering ? t('common.loading') : t('mobile_assistant_actions.test.send_btn')}
                </button>
                {triggerNotice && (
                  <span
                    class={`mas-inline-notice ${triggerNotice.kind === 'err' ? 'is-err' : 'is-ok'}`}
                    data-testid="maa-test-notice"
                  >
                    {triggerNotice.text}
                  </span>
                )}
              </div>
            </form>

            {actions.length === 0 ? (
              <p class="mas-muted" data-testid="maa-history-empty">{t('mobile_assistant_actions.history.empty')}</p>
            ) : (
              <div class="mas-item-list" data-testid="maa-history-list">
                {actions.map((action) => {
                  const canCancel = CANCELLABLE_STATUSES.has(action.status);
                  return (
                    <div key={action.id} class="mas-item-row maa-history-row" data-testid={`maa-action-row-${action.id}`}>
                      <div class="mas-item-main">
                        <div class="mas-item-title-line">
                          <span class="mas-item-title">{action.title}</span>
                          <span class={`mas-badge ${statusBadgeClass(action.status)}`}>
                            {t(`mobile_assistant_actions.status.${action.status}`)}
                          </span>
                          <span class="mas-badge">{t(`mobile_assistant_actions.types.${action.actionType}`)}</span>
                          <span class="mas-badge">{t(`mobile_assistant_actions.delivery.${action.delivery}`)}</span>
                        </div>
                        <div class="mas-item-meta">
                          <span>{formatActionTime(action.createdAt)}</span>
                          {action.errorMessage && <span class="maa-err-text">{action.errorMessage}</span>}
                        </div>
                      </div>
                      {canCancel && (
                        <div class="mas-item-actions">
                          <button
                            type="button"
                            class="mas-btn-danger mas-btn-compact"
                            data-testid={`maa-action-cancel-${action.id}`}
                            disabled={cancellingId === action.id}
                            onClick={() => void handleCancelAction(action.id)}
                          >
                            {t('mobile_assistant_actions.history.cancel_btn')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
