import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  MOBILE_ASSISTANT_CAPABILITY,
  MOBILE_ASSISTANT_CAPABILITY_LIST,
  MOBILE_ASSISTANT_LIMITS,
  MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT,
  mergeCachedLocationSameFix,
  normalizeCachedLocation,
  normalizeMobileAssistantPermissionKey,
  resolveMobileAssistantPlace,
  type MobileAssistantCachedLocation,
  type MobileAssistantCapability,
} from '@shared/mobile-assistant.js';
import {
  getNativePersonalAssistantCurrentLocation,
  getNativePersonalAssistantStatus,
  hasNativePersonalAssistant,
  hasNativePersonalAssistantDeviceName,
  hasNativePersonalAssistantOpenSettings,
  hasNativePersonalAssistantSelfCheck,
  notifyMobileAssistantLocationUpdated,
  openNativePersonalAssistantSettings,
  runNativePersonalAssistantSelfCheck,
  setNativePersonalAssistantCapability,
  setNativePersonalAssistantDeviceName,
  syncNativePersonalAssistantDevice,
  type NativePersonalAssistantStatus,
} from '../mobile-assistant-bridge.js';

const SETTINGS_CAPABILITY_LIST: readonly MobileAssistantCapability[] = MOBILE_ASSISTANT_CAPABILITY_LIST.filter(
  (cap) => cap !== MOBILE_ASSISTANT_CAPABILITY.SMS,
);

function isPermissionReady(cap: MobileAssistantCapability, perm?: string): boolean {
  const normalized = normalizeMobileAssistantPermissionKey(perm);
  if (!normalized) return false;
  if (cap === MOBILE_ASSISTANT_CAPABILITY.BACKGROUND_LOCATION) {
    return normalized === 'granted' || normalized === 'authorizedAlways';
  }
  if (cap === MOBILE_ASSISTANT_CAPABILITY.LOCATION) {
    return normalized === 'granted'
      || normalized === 'authorized'
      || normalized === 'authorizedAlways'
      || normalized === 'authorizedWhenInUse';
  }
  return normalized === 'granted' || normalized === 'authorized' || normalized === 'authorizedAlways';
}

function canDisplayNativeLocation(status: NativePersonalAssistantStatus | null | undefined): boolean {
  if (!status) return false;
  const loc = status.permissions?.[MOBILE_ASSISTANT_CAPABILITY.LOCATION];
  if (!loc?.enabled) return false;
  return isPermissionReady(MOBILE_ASSISTANT_CAPABILITY.LOCATION, loc.permission);
}

function mergeAuthorizedStatusLocation(
  prev: NativePersonalAssistantStatus | null,
  next: NativePersonalAssistantStatus | null,
): NativePersonalAssistantStatus | null {
  if (!next) return next;
  // Never retain or restore a previously cached address when permission is revoked,
  // disabled, or the active device changed.
  if (!canDisplayNativeLocation(next)) {
    return next.cachedLocation ? { ...next, cachedLocation: null } : next;
  }
  if (!prev || !canDisplayNativeLocation(prev) || prev.deviceId !== next.deviceId) {
    return next;
  }
  const prevLoc = prev.cachedLocation ? normalizeCachedLocation(prev.cachedLocation) : null;
  const nextLoc = next.cachedLocation ? normalizeCachedLocation(next.cachedLocation) : null;
  if (!prevLoc) return next;
  if (!nextLoc || prevLoc.timestampMs > nextLoc.timestampMs) {
    return { ...next, cachedLocation: prevLoc };
  }
  if (prevLoc.timestampMs === nextLoc.timestampMs) {
    return { ...next, cachedLocation: mergeCachedLocationSameFix(prevLoc, nextLoc) };
  }
  return next;
}

function formatLocationCoords(loc: MobileAssistantCachedLocation): string {
  return `${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)}`;
}

function formatLocationUpdatedTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '';
  }
}

export function MobileAssistantSettingsCard() {
  const { t } = useTranslation();
  const [available] = useState<boolean>(() => hasNativePersonalAssistant());
  const [status, setStatus] = useState<NativePersonalAssistantStatus | null>(null);
  const [busyCap, setBusyCap] = useState<string | null>(null);
  const [selfCheckMsg, setSelfCheckMsg] = useState<string | null>(null);
  const [deviceNameDraft, setDeviceNameDraft] = useState<string>('');
  const [deviceNameNotice, setDeviceNameNotice] = useState<string | null>(null);
  const [locationRefreshError, setLocationRefreshError] = useState<string | null>(null);
  const deviceNameDirtyRef = useRef(false);
  const seqRef = useRef(0);
  const statusRef = useRef<NativePersonalAssistantStatus | null>(null);
  statusRef.current = status;

  const refresh = useCallback(async () => {
    if (!available) return;
    const seq = ++seqRef.current;
    const next = await getNativePersonalAssistantStatus();
    if (seq === seqRef.current) {
      setStatus((prev) => mergeAuthorizedStatusLocation(prev, next));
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
    const onLocationUpdated = (evt: Event) => {
      const detail = (evt as CustomEvent<{ location?: MobileAssistantCachedLocation | null; deviceId?: string | null }>).detail;
      const normalizedDetail = detail?.location ? normalizeCachedLocation(detail.location) : null;
      if (normalizedDetail) {
        const detailDeviceId = typeof detail?.deviceId === 'string' && detail.deviceId.trim()
          ? detail.deviceId.trim()
          : null;
        if (detailDeviceId) {
          setStatus((prev) => {
            if (!prev || !canDisplayNativeLocation(prev)) return prev;
            if (detailDeviceId !== prev.deviceId) return prev;
            const prevLoc = prev.cachedLocation ? normalizeCachedLocation(prev.cachedLocation) : null;
            if (prevLoc && prevLoc.timestampMs > normalizedDetail.timestampMs) return prev;
            const merged = mergeCachedLocationSameFix(prevLoc, normalizedDetail);
            return { ...prev, cachedLocation: merged };
          });
        }
      }
      void refresh();
    };
    window.addEventListener(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, onLocationUpdated);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, onLocationUpdated);
    };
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
    setSelfCheckMsg(null);
    try {
      const checked = await runNativePersonalAssistantSelfCheck();
      if (checked) {
        seqRef.current += 1;
        setStatus((prev) => mergeAuthorizedStatusLocation(prev, checked));
        const readyCount = SETTINGS_CAPABILITY_LIST.filter(
          (cap) => isPermissionReady(cap, checked.permissions?.[cap]?.permission),
        ).length;
        setSelfCheckMsg(t('mobile_assistant.self_check_result', {
          ready: readyCount,
          total: SETTINGS_CAPABILITY_LIST.length,
        }));
      }
    } finally {
      setBusyCap(null);
    }
  };

  const handleRefreshLocation = async () => {
    if (busyCap !== null) return;
    setBusyCap('__refresh_location__');
    setLocationRefreshError(null);
    try {
      const res = await getNativePersonalAssistantCurrentLocation();
      if (!res) {
        setLocationRefreshError(t('mobile_assistant.location_refresh_failed'));
        return;
      }
      if (!res.ok) {
        setLocationRefreshError(
          res.errorCode === 'permission_denied'
            ? t('mobile_assistant.location_refresh_permission_denied')
            : t('mobile_assistant.location_refresh_failed'),
        );
        return;
      }
      const nextLoc = normalizeCachedLocation({
        ...res.location,
        ...(res.address ? { address: res.address } : {}),
        ...(res.locality ? { locality: res.locality } : {}),
      });
      const currentStatus = statusRef.current;
      const canRetainPrev = canDisplayNativeLocation(currentStatus);
      const prevLoc = canRetainPrev && currentStatus?.cachedLocation
        ? normalizeCachedLocation(currentStatus.cachedLocation)
        : null;
      const mergedForEvent = nextLoc
        ? (prevLoc && prevLoc.timestampMs > nextLoc.timestampMs
            ? prevLoc
            : mergeCachedLocationSameFix(prevLoc, nextLoc))
        : null;
      if (mergedForEvent && canRetainPrev) {
        seqRef.current += 1;
        setStatus((prev) => (prev && canDisplayNativeLocation(prev) ? { ...prev, cachedLocation: mergedForEvent } : prev));
      }
      await syncNativePersonalAssistantDevice().catch(() => undefined);
      await refresh();
      notifyMobileAssistantLocationUpdated(mergedForEvent, currentStatus?.deviceId ?? null);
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
  const cachedLocation = canDisplayNativeLocation(status) && status?.cachedLocation
    ? normalizeCachedLocation(status.cachedLocation)
    : null;
  const cachedLocationPlace = resolveMobileAssistantPlace(cachedLocation);
  const cachedLocationDisplay = cachedLocationPlace
    ?? (cachedLocation ? formatLocationCoords(cachedLocation) : null);
  const cachedLocationTime = formatLocationUpdatedTime(cachedLocation?.timestampMs);
  const isRefreshingLocation = busyCap === '__refresh_location__';
  const isSelfChecking = busyCap === '__self_check__';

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
        {SETTINGS_CAPABILITY_LIST.map((cap) => {
          const info = status?.permissions?.[cap];
          const enabled = Boolean(info?.enabled);
          const perm = normalizeMobileAssistantPermissionKey(info?.permission ?? 'denied');
          const isBusy = busyCap === cap;
          const locationErrorForRow = cap === MOBILE_ASSISTANT_CAPABILITY.LOCATION ? locationRefreshError : null;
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
                {cap === MOBILE_ASSISTANT_CAPABILITY.LOCATION && enabled && (
                  <div class="ma-cap-location-block" data-testid="mobile-assistant-location-block">
                    <span
                      class="ma-cap-address"
                      data-testid="mobile-assistant-current-address"
                      title={cachedLocationDisplay ?? undefined}
                    >
                      {cachedLocationDisplay
                        ? t('mobile_assistant.current_address', { address: cachedLocationDisplay })
                        : t('mobile_assistant.location_not_yet_acquired')}
                    </span>
                    <div class="ma-cap-location-meta">
                      {cachedLocationTime && (
                        <span class="ma-cap-location-time" data-testid="mobile-assistant-location-time">
                          {t('mobile_assistant.location_updated_at', { time: cachedLocationTime })}
                        </span>
                      )}
                      <button
                        type="button"
                        class="settings-btn-secondary ma-cap-refresh-btn"
                        data-testid="mobile-assistant-refresh-location-btn"
                        disabled={busyCap !== null}
                        onClick={() => void handleRefreshLocation()}
                      >
                        {isRefreshingLocation
                          ? t('mobile_assistant.refreshing_location')
                          : t('mobile_assistant.refresh_location')}
                      </button>
                    </div>
                    {locationErrorForRow && (
                      <p class="ma-cap-location-err" data-testid="mobile-assistant-location-error">
                        {locationErrorForRow}
                      </p>
                    )}
                  </div>
                )}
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
              aria-busy={isSelfChecking ? 'true' : 'false'}
              data-testid="mobile-assistant-self-check-btn"
              onClick={() => void handleSelfCheck()}
            >
              {isSelfChecking ? t('mobile_assistant.self_check_running') : t('mobile_assistant.self_check_btn')}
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
