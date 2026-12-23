import { useEffect, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { subscribeSecurityAlerts, type SecurityAlertItem } from '../security-alert-events.js';

const MAX_VISIBLE_SECURITY_ALERTS = 5;

export function SecurityAlertBanner() {
  const { t } = useTranslation();
  const [alerts, setAlerts] = useState<SecurityAlertItem[]>([]);

  useEffect(() => subscribeSecurityAlerts((alert) => {
    setAlerts((prev) => {
      if (prev.some((item) => item.eventId === alert.eventId)) return prev;
      return [alert, ...prev].slice(0, MAX_VISIBLE_SECURITY_ALERTS);
    });
  }), []);

  if (alerts.length === 0) return null;

  const dismiss = (eventId: string) => {
    setAlerts((prev) => prev.filter((item) => item.eventId !== eventId));
  };

  return (
    <div
      class="security-alert-stack"
      role="region"
      aria-label={t('securityAlert.regionLabel')}
      data-testid="security-alert-stack"
    >
      {alerts.map((alert) => (
        <div
          key={alert.eventId}
          class="security-alert-banner"
          role="alert"
          data-testid="security-alert-banner"
        >
          <div class="security-alert-header">
            <span class="security-alert-badge">{t('securityAlert.badge')}</span>
            <span class="security-alert-title">{alert.title}</span>
            <button
              type="button"
              class="security-alert-dismiss"
              aria-label={t('securityAlert.dismiss')}
              data-testid="security-alert-dismiss"
              onClick={() => dismiss(alert.eventId)}
            >
              ×
            </button>
          </div>
          {alert.body && <div class="security-alert-body">{alert.body}</div>}
        </div>
      ))}
    </div>
  );
}
