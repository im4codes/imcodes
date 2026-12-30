import type {
  LocalAutomationBleState,
  LocalAutomationProximityDeviceVerdict,
  LocalAutomationProximityLastEvent,
  LocalAutomationProximityStatus,
} from '@shared/local-automation.js';
import {
  BluetoothIcon,
  CheckIcon,
  ShieldCheckIcon,
  SignalBars,
  WarningIcon,
} from './local-automation/LocalAutomationIcons.js';

export interface LocalAutomationProximityInspectorProps {
  status?: LocalAutomationProximityStatus | null;
  pcLocked: boolean;
  hasPairSecret: boolean;
  testingUnlock: boolean;
  canTestUnlock: boolean;
  canOpenBtSettings: boolean;
  onTestUnlock: () => void;
  onOpenBtSettings: () => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

function bleStateBadgeClass(state: LocalAutomationBleState): string {
  switch (state) {
    case 'scanning':
    case 'ready':
      return 'is-online';
    case 'unauthorized':
    case 'powered_off':
      return 'is-err';
    case 'unavailable':
      return 'is-warn';
    default:
      return '';
  }
}

function verdictBadgeClass(verdict: LocalAutomationProximityDeviceVerdict): string {
  switch (verdict) {
    case 'near':
    case 'healthy':
      return 'is-online';
    case 'weak':
    case 'idle_no_rssi':
      return 'is-warn';
    case 'lost':
    case 'unpaired':
      return 'is-err';
    default:
      return '';
  }
}

function lastEventClass(ev: LocalAutomationProximityLastEvent): string {
  return ev.ok ? 'is-ok' : 'is-err';
}

export function LocalAutomationProximityInspector({
  status,
  pcLocked,
  hasPairSecret,
  testingUnlock,
  canTestUnlock,
  canOpenBtSettings,
  onTestUnlock,
  onOpenBtSettings,
  t,
}: LocalAutomationProximityInspectorProps) {
  const bleState: LocalAutomationBleState = status?.bleState ?? 'disabled';
  const effectivePcLocked = status?.pcLocked ?? pcLocked;
  const lastEvent = status?.lastEvent ?? null;
  const deviceRows = status?.devices ?? [];
  const bleLastSeen = status?.bleCompanionLastSeenMs
    ? new Date(status.bleCompanionLastSeenMs).toLocaleTimeString()
    : '--';
  const weakStreak = status?.weakStreak ?? 0;
  const weakThreshold = status?.weakThresholdCount ?? 3;
  const nearStreak = status?.nearStreak ?? 0;
  const nearThreshold = status?.nearThresholdCount ?? 2;
  const cooldown = status?.cooldownRemainingSec ?? 0;

  return (
    <div class="la-prox-inspector" data-testid="la-proximity-inspector">
      <div class="la-prox-header">
        <div class="la-prox-title-row">
          <BluetoothIcon size={14} />
          <strong>{t('local_automation.proximity_diag.title')}</strong>
        </div>
        <div class="la-prox-actions">
          {bleState === 'unauthorized' && canOpenBtSettings && (
            <button
              type="button"
              class="settings-btn-secondary la-btn-icon la-prox-btn"
              data-testid="la-open-bt-settings-btn"
              onClick={onOpenBtSettings}
            >
              <WarningIcon size={13} />
              <span>{t('local_automation.proximity_diag.open_bt_settings')}</span>
            </button>
          )}
          {canTestUnlock && (
            <button
              type="button"
              class="settings-btn-secondary la-btn-icon la-prox-btn"
              data-testid="la-test-unlock-btn"
              disabled={testingUnlock}
              onClick={onTestUnlock}
            >
              <ShieldCheckIcon size={13} />
              <span>
                {testingUnlock
                  ? t('local_automation.proximity_diag.testing_unlock')
                  : t('local_automation.proximity_diag.test_unlock')}
              </span>
            </button>
          )}
        </div>
      </div>

      <div class="la-prox-chips">
        <span class={`la-pill ${effectivePcLocked ? 'is-warn' : 'is-online'}`} data-testid="la-prox-pc-state">
          <span class={`la-pill-dot ${effectivePcLocked ? 'is-warn' : 'is-online'}`} aria-hidden="true" />
          {effectivePcLocked
            ? t('local_automation.proximity_diag.pc_locked')
            : t('local_automation.proximity_diag.pc_unlocked')}
        </span>
        <span class={`la-pill ${bleStateBadgeClass(bleState)}`} data-testid="la-prox-ble-state">
          <span class={`la-pill-dot ${bleStateBadgeClass(bleState)}`} aria-hidden="true" />
          {t(`local_automation.proximity_diag.ble_state_${bleState}`)}
        </span>
        <span class={`la-pill ${status?.armedForLock ? 'is-online' : ''}`} data-testid="la-prox-armed">
          {status?.armedForLock
            ? t('local_automation.proximity_diag.armed_yes')
            : t('local_automation.proximity_diag.armed_no')}
        </span>
        <span class="la-pill la-tabular" data-testid="la-prox-weak-streak">
          {t('local_automation.proximity_diag.weak_streak', { current: weakStreak, total: weakThreshold })}
        </span>
        <span class="la-pill la-tabular" data-testid="la-prox-near-streak">
          {t('local_automation.proximity_diag.near_streak', { current: nearStreak, total: nearThreshold })}
        </span>
        {cooldown > 0 && (
          <span class="la-pill is-warn la-tabular" data-testid="la-prox-cooldown">
            {t('local_automation.proximity_diag.cooldown', { seconds: cooldown })}
          </span>
        )}
      </div>

      {status?.bleError && (
        <div class="la-prox-alert is-err" data-testid="la-prox-ble-error">
          <WarningIcon size={13} />
          <span>{t('local_automation.proximity_diag.ble_error', { error: status.bleError })}</span>
        </div>
      )}

      <div class="la-prox-beacon-card" data-testid="la-prox-ble-card">
        <div class="la-prox-beacon-left">
          <span class={`la-status-dot ${status?.bleCompanionSeen && status?.bleCompanionVerified ? 'is-online' : ''}`} aria-hidden="true" />
          <div class="la-prox-beacon-copy">
            <strong>{status?.bleCompanionName || t('local_automation.proximity_diag.ble_companion_title')}</strong>
            <span class="la-muted la-tabular">
              {status?.bleCompanionSeen
                ? t('local_automation.proximity_diag.ble_last_seen', { time: bleLastSeen })
                : t('local_automation.proximity_diag.ble_not_seen')}
            </span>
          </div>
        </div>
        <div class="la-prox-beacon-right">
          <span class={`la-pill ${status?.bleCompanionVerified ? 'is-online' : hasPairSecret ? 'is-warn' : ''}`}>
            {status?.bleCompanionVerified
              ? t('local_automation.proximity_diag.hmac_verified')
              : hasPairSecret
                ? t('local_automation.proximity_diag.hmac_pending')
                : t('local_automation.proximity_diag.hmac_unpaired')}
          </span>
          <span class="la-rssi">
            <SignalBars rssi={status?.bleCompanionVerified ? status?.bleCompanionRssi : null} />
            <span>
              {status?.bleCompanionVerified && typeof status?.bleCompanionRssi === 'number'
                ? `${status.bleCompanionRssi} dBm`
                : '--'}
            </span>
          </span>
        </div>
      </div>

      {lastEvent && (
        <div
          class={`la-prox-alert ${lastEventClass(lastEvent)}`}
          data-testid="la-prox-last-event"
          role="status"
        >
          {lastEvent.ok ? <CheckIcon size={13} /> : <WarningIcon size={13} />}
          <span class="la-tabular">
            {t(`local_automation.proximity_diag.event_${lastEvent.kind}`)} · {new Date(lastEvent.atMs).toLocaleTimeString()} · {lastEvent.detail}
          </span>
        </div>
      )}

      {deviceRows.length > 0 && (
        <div class="la-prox-device-list" data-testid="la-prox-devices">
          {deviceRows.map((dev) => (
            <div key={dev.id} class="la-prox-device-row">
              <div class="la-prox-device-main">
                <span class={`la-status-dot ${dev.connected ? 'is-online' : ''}`} aria-hidden="true" />
                <span class="la-prox-device-name">{dev.name}</span>
                <span class="la-pill">
                  {dev.source === 'ble_companion'
                    ? t('local_automation.proximity_diag.source_ble')
                    : t('local_automation.proximity_diag.source_classic')}
                </span>
              </div>
              <div class="la-prox-device-meta">
                <span class={`la-pill ${verdictBadgeClass(dev.verdict)}`}>
                  {t(`local_automation.proximity_diag.verdict_${dev.verdict}`)}
                </span>
                <span class="la-rssi">
                  <SignalBars rssi={dev.rssi} />
                  <span>{typeof dev.rssi === 'number' ? `${dev.rssi} dBm` : '--'}</span>
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
