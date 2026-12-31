import { useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ADVISORY_DRIFT_DEFAULTS,
  normalizeDriftAlertPayload,
  truncateDriftSummary,
  type AdvisoryDriftAlertPayload,
} from '@shared/advisory-council-drift.js';
import { acknowledgeAdvisoryCouncilDriftAlert } from '../api/advisory-council.js';
import {
  setAdvisoryCouncilDriftAlertUpdate,
  useAdvisoryCouncilDriftAlertUpdate,
} from '../stores/advisory-council-store.js';

export interface AdvisoryCouncilDriftAlertPillProps {
  eventId: string;
  initialAlert: AdvisoryDriftAlertPayload;
  serverId?: string | null;
  relayOrigin?: string | null;
}

/**
 * Compact collapsible amber alert capsule for background drift alerts.
 * Subscribes strictly via fine-grained external stores (zero App() state,
 * zero localStorage writes, zero polling timers, zero internal tier jargon).
 */
export function AdvisoryCouncilDriftAlertPill({
  eventId,
  initialAlert,
  serverId,
  relayOrigin,
}: AdvisoryCouncilDriftAlertPillProps) {
  const { t } = useTranslation();
  const normalizedInitial = useMemo(
    () => normalizeDriftAlertPayload(initialAlert) ?? initialAlert,
    [initialAlert],
  );
  const scope = useMemo(
    () => ({ serverId: serverId ?? null, relayOrigin: relayOrigin ?? null }),
    [serverId, relayOrigin],
  );

  const [alert, setAlert] = useState<AdvisoryDriftAlertPayload>(normalizedInitial);
  const [expanded, setExpanded] = useState(false);
  const [acknowledging, setAcknowledging] = useState(false);
  const [errorText, setErrorText] = useState('');

  const liveAlert = useAdvisoryCouncilDriftAlertUpdate(normalizedInitial.alertId, scope);

  useEffect(() => {
    setAlert((prev) => {
      if (prev.alertId !== normalizedInitial.alertId) return normalizedInitial;
      if (prev.acknowledged && !normalizedInitial.acknowledged) return prev;
      return normalizedInitial;
    });
  }, [normalizedInitial]);

  useEffect(() => {
    if (!liveAlert || liveAlert.alertId !== normalizedInitial.alertId) return;
    setAlert((prev) => (prev.acknowledged && !liveAlert.acknowledged ? prev : liveAlert));
  }, [liveAlert, normalizedInitial.alertId]);

  const isAcked = Boolean(alert.acknowledged);
  const classLabel = t(`advisoryCouncil.driftAlert.classes.${alert.driftClass}`, {
    defaultValue: alert.driftClass,
  });
  const shortSummary = truncateDriftSummary(alert.summary, ADVISORY_DRIFT_DEFAULTS.maxSummaryChars);

  const handleAcknowledge = async () => {
    if (acknowledging || isAcked || !serverId) return;
    setAcknowledging(true);
    setErrorText('');
    try {
      const res = await acknowledgeAdvisoryCouncilDriftAlert(
        serverId,
        alert.alertId,
        alert.sessionName,
        relayOrigin,
      );
      const next: AdvisoryDriftAlertPayload = res?.alert
        ? (normalizeDriftAlertPayload(res.alert) ?? { ...alert, acknowledged: true, acknowledgedAt: Date.now() })
        : { ...alert, acknowledged: true, acknowledgedAt: Date.now() };
      setAlert(next);
      setAdvisoryCouncilDriftAlertUpdate(next, scope);
      setExpanded(false);
    } catch {
      setErrorText(t('advisoryCouncil.driftAlert.ackFailed'));
    } finally {
      setAcknowledging(false);
    }
  };

  return (
    <div
      class={`advisory-council-drift-wrap${isAcked ? ' is-acked' : ''}`}
      data-testid="advisory-council-drift-pill"
      data-event-id={eventId}
      data-alert-id={alert.alertId}
    >
      <button
        type="button"
        class={`advisory-council-drift-pill${isAcked ? ' is-acked' : ''}`}
        data-testid="advisory-council-drift-pill-btn"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span class="advisory-council-drift-dot" aria-hidden="true" />
        <span class="advisory-council-drift-label">
          {isAcked
            ? t('advisoryCouncil.driftAlert.ackedPill', { category: classLabel })
            : t('advisoryCouncil.driftAlert.activePill', { category: classLabel })}
        </span>
        <span class="advisory-council-pill-chevron" aria-hidden="true">
          {expanded ? '▾' : '▸'}
        </span>
      </button>

      {expanded && (
        <div
          class="advisory-council-drift-drawer"
          data-testid="advisory-council-drift-drawer"
        >
          <div class="advisory-council-drift-meta">
            <span class="advisory-council-drift-class-tag">{classLabel}</span>
            {alert.advisorLabel && (
              <span class="advisory-council-drift-advisor">
                {t('advisoryCouncil.driftAlert.fromAdvisor', { advisor: alert.advisorLabel })}
              </span>
            )}
          </div>
          <div class="advisory-council-drift-summary" data-testid="advisory-council-drift-summary">
            {shortSummary}
          </div>
          {errorText && (
            <div class="advisory-council-feedback-error" role="alert">
              {errorText}
            </div>
          )}
          <div class="advisory-council-drift-actions">
            {isAcked ? (
              <span class="advisory-council-drift-acked-note" data-testid="advisory-council-drift-acked-note">
                {t('advisoryCouncil.driftAlert.acknowledged')}
              </span>
            ) : (
              <button
                type="button"
                class="btn btn-secondary btn-sm advisory-council-drift-ack-btn"
                data-testid="advisory-council-drift-ack-btn"
                disabled={acknowledging || !serverId}
                onClick={() => { void handleAcknowledge(); }}
              >
                {acknowledging
                  ? t('common.loading')
                  : t('advisoryCouncil.driftAlert.acknowledge')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
