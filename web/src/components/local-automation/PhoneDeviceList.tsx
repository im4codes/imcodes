import { useState } from 'preact/hooks';
import type { TFunction } from 'i18next';
import {
  LOCAL_AUTOMATION_PHONE_STATUS,
  type ConnectedPhoneDeviceInfo,
  type LocalAutomationIosWifiPairingState,
  type LocalAutomationPairIosWifiOptions,
} from '@shared/local-automation.js';
import { CheckIcon, CopyIcon, WarningIcon, WifiIcon } from './LocalAutomationIcons.js';

export function phoneLacksUiText(phone: ConnectedPhoneDeviceInfo | null | undefined): boolean {
  return Boolean(phone && phone.platform === 'ios' && !(phone.capabilities ?? []).includes('ui_text'));
}

export function phoneNeedsWifiPairing(phone: ConnectedPhoneDeviceInfo | null | undefined): boolean {
  return Boolean(
    phone
    && phone.platform === 'ios'
    && phone.status === LOCAL_AUTOMATION_PHONE_STATUS.wifiPairingRequired,
  );
}

export function phoneIsWifiUnreachable(phone: ConnectedPhoneDeviceInfo | null | undefined): boolean {
  return Boolean(
    phone
    && phone.platform === 'ios'
    && !phone.connected
    && phone.status === LOCAL_AUTOMATION_PHONE_STATUS.wifiUnreachable,
  );
}

export function phoneNeedsUsb(phone: ConnectedPhoneDeviceInfo | null | undefined): boolean {
  return Boolean(
    phone
    && phone.platform === 'ios'
    && !phone.connected
    && (
      phone.status === LOCAL_AUTOMATION_PHONE_STATUS.usbRequiredForTouch
      || (phone.capabilities ?? []).includes(LOCAL_AUTOMATION_PHONE_STATUS.usbRequiredForTouch)
    ),
  );
}

export function phoneIsUsbIos(phone: ConnectedPhoneDeviceInfo | null | undefined): boolean {
  return Boolean(
    phone
    && phone.platform === 'ios'
    && phone.connected
    && !(phone.capabilities ?? []).includes('wifi'),
  );
}

function formatWifiPairingError(rawError: string | null | undefined, t: TFunction): string {
  const err = (rawError ?? '').trim();
  if (!err) return t('local_automation.ios_wifi_pair_error_generic');
  const code = err.split(':', 1)[0]?.trim() ?? '';
  const knownCodes = new Set([
    'ios_usb_device_not_found',
    'ios_usb_rp_pairing_timeout',
    'ios_wireless_pair_timeout',
    'ios_wifi_pairing_in_progress',
    'ios_wireless_pairable_host_unsupported',
    'helper_exited',
    'helper_stopped',
    'rpc_timeout',
  ]);
  if (knownCodes.has(code)) {
    const key = `local_automation.ios_wifi_pair_error_${code}`;
    const localized = t(key);
    if (localized !== key) return localized;
  }
  return err;
}

export interface PhoneDeviceListProps {
  phones: ConnectedPhoneDeviceInfo[];
  pairing?: LocalAutomationIosWifiPairingState | null;
  canPairIosWifi: boolean;
  pairingBusy?: boolean;
  onPairIosWifi: (options: LocalAutomationPairIosWifiOptions) => void;
  t: TFunction;
}

export function PhoneDeviceList({
  phones,
  pairing = null,
  canPairIosWifi,
  pairingBusy = false,
  onPairIosWifi,
  t,
}: PhoneDeviceListProps) {
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [copiedPin, setCopiedPin] = useState(false);

  const isPairingActive = Boolean(pairing?.active || pairingBusy);
  const showBanner = Boolean(pairing && pairing.updatedAtMs !== dismissedAt);

  const handleCopyPin = async (pin: string) => {
    try {
      await navigator.clipboard.writeText(pin);
      setCopiedPin(true);
      setTimeout(() => setCopiedPin(false), 1500);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  return (
    <div class="la-phone-section">
      <div class="la-phone-toolbar">
        <div class="la-phone-list">
          {phones.length === 0 ? (
            <div class="la-empty-inline">
              <span>{t('local_automation.no_phones')}</span>
            </div>
          ) : (
            phones.map((phone) => {
              const needsWifiPair = phoneNeedsWifiPairing(phone);
              const wifiOffline = phoneIsWifiUnreachable(phone);
              const needsUsb = phoneNeedsUsb(phone);
              const isWifiCap = (phone.capabilities ?? []).includes('wifi');
              const isUsbIos = phoneIsUsbIos(phone);

              const badgeText = phone.status === LOCAL_AUTOMATION_PHONE_STATUS.wdaReady
                ? t('local_automation.status_wda_ready')
                : phone.status === LOCAL_AUTOMATION_PHONE_STATUS.coredeviceReady
                  ? t('local_automation.status_coredevice_ready')
                  : needsWifiPair
                    ? t('local_automation.status_wifi_pairing_required')
                    : wifiOffline
                      ? t('local_automation.status_wifi_unreachable')
                      : needsUsb
                        ? t('local_automation.status_usb_required')
                        : null;

              const chipTone = needsWifiPair || needsUsb
                ? 'is-warn'
                : phone.connected
                  ? 'is-online'
                  : wifiOffline
                    ? 'is-muted'
                    : '';

              return (
                <div
                  key={`${phone.platform}-${phone.id}`}
                  class={`la-phone-chip ${chipTone}`}
                  data-testid={`la-phone-chip-${phone.id}`}
                >
                  <span class={`la-status-dot ${chipTone}`} aria-hidden="true" />
                  <span class="la-phone-platform">{phone.platform.toUpperCase()}</span>
                  <span class="la-phone-name">{phone.name || phone.id}</span>
                  {isWifiCap && phone.connected && (
                    <span class="la-phone-cap is-wifi">{t('local_automation.badge_wifi')}</span>
                  )}
                  {badgeText && (
                    <span class="la-phone-cap" data-testid={`la-phone-status-${phone.id}`}>
                      {badgeText}
                    </span>
                  )}
                  {canPairIosWifi && needsWifiPair && (
                    <button
                      type="button"
                      class="settings-btn-primary la-btn-icon la-phone-pair-btn"
                      data-testid={`la-pair-ios-wifi-${phone.id}`}
                      disabled={isPairingActive}
                      onClick={() => onPairIosWifi({ deviceId: phone.id, mode: 'auto' })}
                    >
                      <WifiIcon size={12} />
                      <span>{t('local_automation.ios_wifi_pair_btn')}</span>
                    </button>
                  )}
                  {canPairIosWifi && isUsbIos && (
                    <button
                      type="button"
                      class="settings-btn-secondary la-btn-icon la-phone-pair-btn"
                      data-testid={`la-pair-ios-wifi-usb-${phone.id}`}
                      disabled={isPairingActive}
                      onClick={() => onPairIosWifi({ deviceId: phone.id, mode: 'usb' })}
                    >
                      <WifiIcon size={12} />
                      <span>{t('local_automation.ios_wifi_pair_usb_btn')}</span>
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>

        {canPairIosWifi && (
          <button
            type="button"
            class="settings-btn-secondary la-btn-icon la-phone-wireless-btn"
            data-testid="la-pair-ios-wifi-wireless-btn"
            disabled={isPairingActive}
            onClick={() => onPairIosWifi({ mode: 'wireless' })}
          >
            <WifiIcon size={13} />
            <span>{t('local_automation.ios_wifi_pair_wireless_btn')}</span>
          </button>
        )}
      </div>

      {showBanner && pairing && (
        <div
          class={`la-wifi-pair-banner ${
            pairing.status === 'paired'
              ? 'is-ok'
              : pairing.status === 'failed'
                ? 'is-err'
                : 'is-active'
          }`}
          role="status"
          data-testid="la-ios-wifi-pairing-banner"
        >
          <div class="la-wifi-pair-banner-main">
            <span class="la-wifi-pair-banner-icon">
              {pairing.status === 'paired'
                ? <CheckIcon size={15} />
                : pairing.status === 'failed'
                  ? <WarningIcon size={15} />
                  : <WifiIcon size={15} />}
            </span>
            <div class="la-wifi-pair-banner-copy">
              <strong>
                {pairing.status === 'started' && t('local_automation.ios_wifi_pair_status_started')}
                {pairing.status === 'pin_ready' && t('local_automation.ios_wifi_pair_status_pin_ready')}
                {pairing.status === 'paired' && t('local_automation.ios_wifi_pair_status_paired')}
                {pairing.status === 'failed' && t('local_automation.ios_wifi_pair_status_failed')}
              </strong>
              {pairing.status === 'started' && (
                <p>
                  {pairing.mode === 'wireless'
                    ? t('local_automation.ios_wifi_pair_hint_wireless')
                    : t('local_automation.ios_wifi_pair_hint_usb_or_auto')}
                </p>
              )}
              {pairing.status === 'pin_ready' && (
                <p>{t('local_automation.ios_wifi_pair_hint_pin')}</p>
              )}
              {pairing.status === 'paired' && (
                <p>{t('local_automation.ios_wifi_pair_hint_paired')}</p>
              )}
              {pairing.status === 'failed' && (
                <p>{formatWifiPairingError(pairing.error, t)}</p>
              )}
            </div>
          </div>

          {pairing.status === 'pin_ready' && pairing.pin && (
            <div class="la-wifi-pair-pin-box">
              <code class="la-wifi-pair-pin la-tabular" data-testid="la-ios-wifi-pairing-pin">
                {pairing.pin}
              </code>
              <button
                type="button"
                class={`settings-btn-secondary la-btn-icon la-chip-btn ${copiedPin ? 'is-copied' : ''}`}
                data-testid="la-ios-wifi-pairing-copy-pin"
                onClick={() => void handleCopyPin(pairing.pin!)}
              >
                {copiedPin ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                <span>{copiedPin ? t('local_automation.copied') : t('local_automation.copy')}</span>
              </button>
            </div>
          )}

          {(pairing.status === 'paired' || pairing.status === 'failed') && (
            <div class="la-wifi-pair-banner-actions">
              {pairing.status === 'failed' && canPairIosWifi && (
                <button
                  type="button"
                  class="settings-btn-secondary la-chip-btn"
                  data-testid="la-ios-wifi-pairing-retry"
                  disabled={isPairingActive}
                  onClick={() => onPairIosWifi({
                    ...(pairing.udid ? { deviceId: pairing.udid } : {}),
                    mode: pairing.mode === 'usb' || pairing.mode === 'wireless' ? pairing.mode : 'auto',
                  })}
                >
                  {t('local_automation.ios_wifi_pair_retry')}
                </button>
              )}
              <button
                type="button"
                class="settings-btn-secondary la-chip-btn"
                data-testid="la-ios-wifi-pairing-dismiss"
                onClick={() => setDismissedAt(pairing.updatedAtMs)}
              >
                {t('local_automation.ios_wifi_pair_dismiss')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function RuleTargetPhoneHint({
  targetPhone,
  detectionMode,
  canPairIosWifi,
  pairingDisabled,
  onPairIosWifi,
  t,
}: {
  targetPhone: ConnectedPhoneDeviceInfo | null | undefined;
  detectionMode: string;
  canPairIosWifi: boolean;
  pairingDisabled: boolean;
  onPairIosWifi: (options: LocalAutomationPairIosWifiOptions) => void;
  t: TFunction;
}) {
  if (phoneNeedsWifiPairing(targetPhone) && targetPhone) {
    return (
      <div class="la-inline-hint is-warn la-mt-sm" data-testid="la-ios-wifi-pairing-hint">
        <WarningIcon size={13} />
        <span>{t('local_automation.ios_wifi_pairing_required_hint')}</span>
        {canPairIosWifi && (
          <button
            type="button"
            class="settings-btn-primary la-chip-btn la-inline-hint-action"
            disabled={pairingDisabled}
            onClick={() => onPairIosWifi({ deviceId: targetPhone.id, mode: 'auto' })}
          >
            {t('local_automation.ios_wifi_pair_btn')}
          </button>
        )}
      </div>
    );
  }
  if (phoneNeedsUsb(targetPhone)) {
    return (
      <div class="la-inline-hint is-err la-mt-sm" data-testid="la-ios-usb-hint">
        <WarningIcon size={13} />
        <span>{t('local_automation.ios_usb_required_hint')}</span>
      </div>
    );
  }
  if (detectionMode === 'ui_text' && phoneLacksUiText(targetPhone)) {
    return (
      <div class="la-inline-hint is-info la-mt-sm" data-testid="la-ios-ocr-fallback-hint">
        <span>{t('local_automation.ios_ocr_fallback_hint')}</span>
      </div>
    );
  }
  return null;
}
