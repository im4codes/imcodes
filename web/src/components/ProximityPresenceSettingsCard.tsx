import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  getProximityPresenceStatus,
  isProximityPresenceAvailable,
  removeProximityPairing,
  setProximityPresenceEnabled,
  subscribeProximityPresenceStatus,
  type ProximityPresenceStatus,
} from '../plugins/proximity-presence.js';

export interface ProximityPresenceSettingsCardProps {
  onOpenScanner?: () => void;
}

export function ProximityPresenceSettingsCard({ onOpenScanner }: ProximityPresenceSettingsCardProps = {}) {
  const { t } = useTranslation();
  const [available] = useState<boolean>(() => isProximityPresenceAvailable());
  const [status, setStatus] = useState<ProximityPresenceStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const statusSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!available) return;
    const seq = ++statusSeqRef.current;
    const next = await getProximityPresenceStatus();
    if (seq === statusSeqRef.current) {
      setStatus(next);
    }
  }, [available]);

  useEffect(() => {
    if (!available) return undefined;
    void refresh();
    return subscribeProximityPresenceStatus((next) => {
      statusSeqRef.current += 1;
      setStatus(next);
    });
  }, [available, refresh]);

  if (!available) return null;

  const handleToggle = async (enabled: boolean) => {
    setBusy(true);
    try {
      const next = await setProximityPresenceEnabled(enabled);
      if (next) {
        statusSeqRef.current += 1;
        setStatus(next);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (pcId: string) => {
    setBusy(true);
    try {
      const next = await removeProximityPairing(pcId);
      if (next) {
        statusSeqRef.current += 1;
        setStatus(next);
      }
    } finally {
      setBusy(false);
    }
  };

  const pairings = status?.pairings ?? [];

  return (
    <div class="settings-card" data-testid="proximity-presence-settings-card">
      <div class="la-card-head">
        <div>
          <h2 class="settings-card-heading">{t('proximity_presence.title')}</h2>
          <p class="la-desc">{t('proximity_presence.desc')}</p>
        </div>
        <label class="la-switch-label">
          <input
            type="checkbox"
            data-testid="proximity-presence-enable-toggle"
            disabled={busy}
            checked={Boolean(status?.enabled)}
            onChange={(e) => void handleToggle((e.currentTarget as HTMLInputElement).checked)}
          />
          <span>{status?.enabled ? t('local_automation.enabled') : t('local_automation.disabled')}</span>
        </label>
      </div>

      <div class="la-readiness-pills la-mt-sm">
        <span class={`la-pill ${status?.bluetoothState === 'powered_on' ? 'is-online' : 'is-warn'}`}>
          {t(`proximity_presence.bt_state.${status?.bluetoothState ?? 'unknown'}`)}
        </span>
        {status?.advertising && (
          <span class="la-pill is-online">{t('proximity_presence.advertising')}</span>
        )}
      </div>

      <div class="la-mt">
        {pairings.length === 0 ? (
          <p class="la-muted">{t('proximity_presence.no_pairings')}</p>
        ) : (
          <div class="la-rule-list">
            {pairings.map((item) => (
              <div key={item.pcId} class="la-rule-card">
                <div class="la-rule-card-main">
                  <strong>{item.pcName}</strong>
                  <span class="la-muted">{item.pcId}</span>
                </div>
                <button
                  type="button"
                  class="settings-btn-secondary"
                  disabled={busy}
                  data-testid={`proximity-presence-remove-${item.pcId}`}
                  onClick={() => void handleRemove(item.pcId)}
                >
                  {t('local_automation.remove')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {onOpenScanner && (
        <div class="la-footer-actions">
          <button
            type="button"
            class="settings-btn-primary"
            data-testid="proximity-presence-scan-btn"
            onClick={onOpenScanner}
          >
            {t('proximity_presence.scan_pair_qr')}
          </button>
        </div>
      )}
    </div>
  );
}
