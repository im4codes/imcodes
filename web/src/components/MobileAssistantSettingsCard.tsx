import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  MOBILE_ASSISTANT_CAPABILITY,
  MOBILE_ASSISTANT_CAPABILITY_LIST,
  type MobileAssistantCapability,
} from '@shared/mobile-assistant.js';
import {
  getNativePersonalAssistantStatus,
  isAndroidNativePersonalAssistantAvailable,
  openNativePersonalAssistantSettings,
  runNativePersonalAssistantSelfCheck,
  setNativePersonalAssistantCapability,
  syncNativePersonalAssistantDevice,
  type NativePersonalAssistantStatus,
} from '../mobile-assistant-bridge.js';

export function MobileAssistantSettingsCard() {
  const { t } = useTranslation();
  const [available] = useState<boolean>(() => isAndroidNativePersonalAssistantAvailable());
  const [status, setStatus] = useState<NativePersonalAssistantStatus | null>(null);
  const [busyCap, setBusyCap] = useState<string | null>(null);
  const [selfCheckMsg, setSelfCheckMsg] = useState<string | null>(null);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!available) return;
    const seq = ++seqRef.current;
    const next = await getNativePersonalAssistantStatus();
    if (seq === seqRef.current) {
      setStatus(next);
    }
  }, [available]);

  useEffect(() => {
    if (!available) return undefined;
    void refresh();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [available, refresh]);

  if (!available) return null;

  const handleToggle = async (capability: MobileAssistantCapability, enabled: boolean) => {
    setBusyCap(capability);
    setSelfCheckMsg(null);
    try {
      await setNativePersonalAssistantCapability(capability, enabled);
      await syncNativePersonalAssistantDevice().catch(() => undefined);
      await refresh();
    } finally {
      setBusyCap(null);
    }
  };

  const handleSelfCheck = async () => {
    setBusyCap('__self_check__');
    try {
      const checked = await runNativePersonalAssistantSelfCheck();
      if (checked) {
        seqRef.current += 1;
        setStatus(checked);
        const readyCount = MOBILE_ASSISTANT_CAPABILITY_LIST.filter(
          (cap) => checked.permissions?.[cap]?.permission === 'granted',
        ).length;
        setSelfCheckMsg(t('mobile_assistant.self_check_result', {
          ready: readyCount,
          total: MOBILE_ASSISTANT_CAPABILITY_LIST.length,
        }));
      }
    } finally {
      setBusyCap(null);
    }
  };

  const getPermissionBadgeClass = (perm?: string): string => {
    if (perm === 'granted') return 'is-online';
    if (perm === 'read_only') return 'is-warn';
    return 'is-warn';
  };

  const exactAlarmAllowed = status?.exactAlarmAllowed !== false;

  return (
    <div class="settings-card ma-settings-card" data-testid="mobile-assistant-settings-card">
      <div class="la-card-head">
        <div>
          <h2 class="settings-card-heading">{t('mobile_assistant.title')}</h2>
          <p class="la-desc">{t('mobile_assistant.desc')}</p>
        </div>
      </div>

      <div class="ma-cap-list">
        {MOBILE_ASSISTANT_CAPABILITY_LIST.map((cap) => {
          const info = status?.permissions?.[cap];
          const enabled = Boolean(info?.enabled);
          const perm = info?.permission ?? 'denied';
          const isBusy = busyCap === cap;
          return (
            <div key={cap} class="ma-cap-row" data-testid={`mobile-assistant-row-${cap}`}>
              <div class="ma-cap-info">
                <div class="ma-cap-title-line">
                  <span class="ma-cap-title">{t(`mobile_assistant.cap.${cap}.title`)}</span>
                  <span class={`la-pill ${getPermissionBadgeClass(perm)}`}>
                    {t(`mobile_assistant.perm.${perm}`, { defaultValue: perm })}
                  </span>
                </div>
                <span class="ma-cap-desc">{t(`mobile_assistant.cap.${cap}.desc`)}</span>
              </div>
              <label class="la-switch-label">
                <input
                  type="checkbox"
                  data-testid={`mobile-assistant-toggle-${cap}`}
                  disabled={busyCap !== null}
                  checked={enabled}
                  onChange={(e) => void handleToggle(cap, (e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{isBusy ? t('common.loading') : (enabled ? t('mobile_assistant.on') : t('mobile_assistant.off'))}</span>
              </label>
            </div>
          );
        })}
      </div>

      {selfCheckMsg && (
        <p class="ma-self-check-result" data-testid="mobile-assistant-self-check-result">
          {selfCheckMsg}
        </p>
      )}

      <div class="ma-actions">
        <button
          type="button"
          class="settings-btn-primary"
          disabled={busyCap !== null}
          data-testid="mobile-assistant-self-check-btn"
          onClick={() => void handleSelfCheck()}
        >
          {t('mobile_assistant.self_check_btn')}
        </button>
        <button
          type="button"
          class="settings-btn-secondary"
          disabled={busyCap !== null}
          data-testid="mobile-assistant-open-settings-btn"
          onClick={() => void openNativePersonalAssistantSettings()}
        >
          {t('mobile_assistant.open_system_settings')}
        </button>
        {!exactAlarmAllowed && (
          <button
            type="button"
            class="settings-btn-secondary"
            disabled={busyCap !== null}
            data-testid="mobile-assistant-open-alarm-settings-btn"
            onClick={() => void openNativePersonalAssistantSettings(MOBILE_ASSISTANT_CAPABILITY.ALARM)}
          >
            {t('mobile_assistant.open_alarm_settings')}
          </button>
        )}
      </div>
    </div>
  );
}
