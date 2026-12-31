import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  MOBILE_ASSISTANT_CAPABILITY,
  MOBILE_ASSISTANT_CAPABILITY_LIST,
  MOBILE_ASSISTANT_LIMITS,
  type MobileAssistantCapability,
} from '@shared/mobile-assistant.js';
import {
  getNativePersonalAssistantStatus,
  hasNativePersonalAssistant,
  hasNativePersonalAssistantDeviceName,
  hasNativePersonalAssistantOpenSettings,
  hasNativePersonalAssistantSelfCheck,
  openNativePersonalAssistantSettings,
  runNativePersonalAssistantSelfCheck,
  setNativePersonalAssistantCapability,
  setNativePersonalAssistantDeviceName,
  syncNativePersonalAssistantDevice,
  type NativePersonalAssistantStatus,
} from '../mobile-assistant-bridge.js';

function isPermissionReady(cap: MobileAssistantCapability, perm?: string): boolean {
  if (!perm) return false;
  if (cap === MOBILE_ASSISTANT_CAPABILITY.BACKGROUND_LOCATION) {
    return perm === 'granted' || perm === 'authorizedAlways';
  }
  if (cap === MOBILE_ASSISTANT_CAPABILITY.LOCATION) {
    return perm === 'granted'
      || perm === 'authorized'
      || perm === 'authorizedAlways'
      || perm === 'authorizedWhenInUse';
  }
  return perm === 'granted' || perm === 'authorized' || perm === 'authorizedAlways';
}

export function MobileAssistantSettingsCard() {
  const { t } = useTranslation();
  const [available] = useState<boolean>(() => hasNativePersonalAssistant());
  const [status, setStatus] = useState<NativePersonalAssistantStatus | null>(null);
  const [busyCap, setBusyCap] = useState<string | null>(null);
  const [selfCheckMsg, setSelfCheckMsg] = useState<string | null>(null);
  const [deviceNameDraft, setDeviceNameDraft] = useState<string>('');
  const [deviceNameNotice, setDeviceNameNotice] = useState<string | null>(null);
  const deviceNameDirtyRef = useRef(false);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!available) return;
    const seq = ++seqRef.current;
    const next = await getNativePersonalAssistantStatus();
    if (seq === seqRef.current) {
      setStatus(next);
      if (!deviceNameDirtyRef.current && next) {
        setDeviceNameDraft(next.customDeviceName ?? '');
      }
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

  const canRenameDevice = hasNativePersonalAssistantDeviceName();
  const canOpenSettings = hasNativePersonalAssistantOpenSettings();
  const canSelfCheck = hasNativePersonalAssistantSelfCheck();

  const applyDeviceName = async (nextName: string) => {
    const trimmed = nextName.trim().slice(0, MOBILE_ASSISTANT_LIMITS.MAX_DEVICE_NAME_CHARS);
    setBusyCap('__device_name__');
    setDeviceNameNotice(null);
    try {
      const res = await setNativePersonalAssistantDeviceName(trimmed);
      if (!res || !res.ok) {
        setDeviceNameNotice(t('mobile_assistant.device_name_save_failed'));
        return;
      }
      deviceNameDirtyRef.current = false;
      setDeviceNameDraft(res.customDeviceName ?? trimmed);
      await syncNativePersonalAssistantDevice().catch(() => undefined);
      await refresh();
      setDeviceNameNotice(
        trimmed
          ? t('mobile_assistant.device_name_saved')
          : t('mobile_assistant.device_name_reset_done'),
      );
    } finally {
      setBusyCap(null);
    }
  };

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
          (cap) => isPermissionReady(cap, checked.permissions?.[cap]?.permission),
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

  const getPermissionBadgeClass = (cap: MobileAssistantCapability, perm?: string): string => {
    if (isPermissionReady(cap, perm)) return 'is-online';
    return 'is-warn';
  };

  const exactAlarmAllowed = status?.exactAlarmAllowed !== false;
  const defaultDeviceLabel = status?.defaultDeviceName || status?.deviceName || '';
  const hasCustomDeviceName = Boolean(status?.customDeviceName && status.customDeviceName.trim());

  return (
    <div class="settings-card ma-settings-card" data-testid="mobile-assistant-settings-card">
      <div class="la-card-head">
        <div>
          <h2 class="settings-card-heading">{t('mobile_assistant.title')}</h2>
          <p class="la-desc">{t('mobile_assistant.desc')}</p>
        </div>
      </div>

      {canRenameDevice && (
        <div class="ma-device-name-card" data-testid="mobile-assistant-device-name-section">
          <div class="ma-device-name-header">
            <label class="ma-cap-title" for="ma-device-name-input">
              {t('mobile_assistant.device_name_label')}
            </label>
            <span class="ma-cap-desc">{t('mobile_assistant.device_name_hint')}</span>
          </div>
          <div class="ma-device-name-row">
            <input
              id="ma-device-name-input"
              type="text"
              class="ma-device-name-input"
              data-testid="mobile-assistant-device-name-input"
              maxLength={MOBILE_ASSISTANT_LIMITS.MAX_DEVICE_NAME_CHARS}
              placeholder={defaultDeviceLabel || t('mobile_assistant.device_name_placeholder')}
              value={deviceNameDraft}
              disabled={busyCap !== null}
              onInput={(e) => {
                deviceNameDirtyRef.current = true;
                setDeviceNameNotice(null);
                setDeviceNameDraft((e.currentTarget as HTMLInputElement).value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && busyCap === null) {
                  e.preventDefault();
                  void applyDeviceName(deviceNameDraft);
                }
              }}
            />
            <div class="ma-device-name-actions">
              <button
                type="button"
                class="settings-btn-primary"
                disabled={busyCap !== null}
                data-testid="mobile-assistant-device-name-save-btn"
                onClick={() => void applyDeviceName(deviceNameDraft)}
              >
                {t('mobile_assistant.device_name_save')}
              </button>
              {hasCustomDeviceName && (
                <button
                  type="button"
                  class="settings-btn-secondary"
                  disabled={busyCap !== null}
                  data-testid="mobile-assistant-device-name-reset-btn"
                  onClick={() => void applyDeviceName('')}
                >
                  {t('mobile_assistant.device_name_reset')}
                </button>
              )}
            </div>
          </div>
          {deviceNameNotice && (
            <p class="ma-device-name-notice" data-testid="mobile-assistant-device-name-notice">
              {deviceNameNotice}
            </p>
          )}
        </div>
      )}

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
                  <span class={`la-pill ${getPermissionBadgeClass(cap, perm)}`}>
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

      {(canSelfCheck || canOpenSettings) && (
        <div class="ma-actions">
          {canSelfCheck && (
            <button
              type="button"
              class="settings-btn-primary"
              disabled={busyCap !== null}
              data-testid="mobile-assistant-self-check-btn"
              onClick={() => void handleSelfCheck()}
            >
              {t('mobile_assistant.self_check_btn')}
            </button>
          )}
          {canOpenSettings && (
            <button
              type="button"
              class="settings-btn-secondary"
              disabled={busyCap !== null}
              data-testid="mobile-assistant-open-settings-btn"
              onClick={() => void openNativePersonalAssistantSettings()}
            >
              {t('mobile_assistant.open_system_settings')}
            </button>
          )}
          {canOpenSettings && !exactAlarmAllowed && (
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
      )}
    </div>
  );
}
