import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { QR_AUTH_MODE, SERVER_CLAIM_STATE } from '@shared/anonymous-qr-auth.js';
import { extractAuthErrorDetails } from '../api/email-auth.js';
import {
  confirmQrAuth,
  formatPublicNodeId,
  inspectQrAuth,
  type ConfirmQrAuthResponse,
  type QrAuthInspectResponse,
} from '../api/qr-auth.js';

export interface QrAuthConfirmModalProps {
  sessionId: string;
  qrSecret: string;
  onClose: () => void;
  onConfirmed?: (result: ConfirmQrAuthResponse) => void;
}

function mapQrAuthError(t: (key: string) => string, err: unknown): string {
  const { code } = extractAuthErrorDetails(err);
  switch (code) {
    case 'qr_session_expired':
      return t('qr_auth.confirm.error_expired');
    case 'qr_session_already_used':
      return t('qr_auth.confirm.error_used');
    case 'device_already_claimed':
      return t('qr_auth.confirm.error_already_claimed');
    case 'target_device_not_found':
      return t('qr_auth.confirm.error_device_not_found');
    case 'controlled_node_claim_only':
      return t('qr_auth.confirm.error_controlled_claim_only');
    case 'team_forbidden':
      return t('qr_auth.confirm.error_team_forbidden');
    case 'invalid_qr_payload':
    case 'invalid_qr_session':
      return t('qr_auth.confirm.error_invalid');
    case 'account_not_active':
      return t('qr_auth.confirm.error_account_inactive');
    default:
      return t('qr_auth.confirm.error_generic');
  }
}

export function QrAuthConfirmModal({
  sessionId,
  qrSecret,
  onClose,
  onConfirmed,
}: QrAuthConfirmModalProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [loading, setLoading] = useState(true);
  const [inspectData, setInspectData] = useState<QrAuthInspectResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedTeamId, setSelectedTeamId] = useState('');
  const [deviceLabel, setDeviceLabel] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [confirmedResult, setConfirmedResult] = useState<ConfirmQrAuthResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setInspectData(null);
    setError(null);
    setSelectedTeamId('');
    setDeviceLabel('');
    setConfirmedResult(null);

    void inspectQrAuth(sessionId, qrSecret)
      .then((res) => {
        if (cancelled) return;
        setInspectData(res);
        setDeviceLabel(res.device?.name ?? '');
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(mapQrAuthError(tRef.current, err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [sessionId, qrSecret]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleConfirm = async () => {
    if (confirming || !inspectData) return;
    setConfirming(true);
    setError(null);
    try {
      const canClaim = inspectData.device?.claimState === SERVER_CLAIM_STATE.UNCLAIMED;
      const result = await confirmQrAuth({
        sessionId,
        qrSecret,
        ...(canClaim ? { teamId: selectedTeamId || null, deviceLabel: deviceLabel.trim() || null } : {}),
      });
      setConfirmedResult(result);
      onConfirmed?.(result);
    } catch (err: unknown) {
      setError(mapQrAuthError(t, err));
    } finally {
      setConfirming(false);
    }
  };

  const device = inspectData?.device ?? null;
  const isUnclaimed = device?.claimState === SERVER_CLAIM_STATE.UNCLAIMED;
  const formattedNodeId = formatPublicNodeId(confirmedResult?.nodeId ?? device?.nodeId);

  const explanation = (() => {
    if (!inspectData) return '';
    if (inspectData.mode === QR_AUTH_MODE.CLAIM_ONLY) {
      return t('qr_auth.confirm.desc_claim_only');
    }
    if (device && isUnclaimed) {
      return t('qr_auth.confirm.desc_login_and_claim');
    }
    if (device) {
      return t('qr_auth.confirm.desc_login_owned_device');
    }
    return t('qr_auth.confirm.desc_login_only');
  })();

  const confirmButtonLabel = (() => {
    if (confirming) return t('common.loading');
    if (inspectData?.mode === QR_AUTH_MODE.CLAIM_ONLY) return t('qr_auth.confirm.action_claim');
    if (device && isUnclaimed) return t('qr_auth.confirm.action_login_and_claim');
    return t('qr_auth.confirm.action_login');
  })();

  return (
    <div
      class="dialog-overlay qr-auth-confirm-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-auth-confirm-title"
      data-testid="qr-auth-confirm-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="dialog qr-auth-confirm-dialog">
        <div class="dialog-header">
          <h2 id="qr-auth-confirm-title">{t('qr_auth.confirm.title')}</h2>
          <button
            type="button"
            class="dialog-close"
            data-testid="qr-auth-confirm-close"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div class="dialog-body qr-auth-confirm-body">
          {loading && (
            <div class="qr-auth-confirm-loading" data-testid="qr-auth-confirm-loading">
              {t('common.loading')}
            </div>
          )}

          {!loading && error && !confirmedResult && (
            <div class="qr-auth-confirm-error" role="alert" data-testid="qr-auth-confirm-error">
              {error}
            </div>
          )}

          {!loading && confirmedResult && (
            <div class="qr-auth-confirm-success" data-testid="qr-auth-confirm-success">
              <div class="qr-auth-confirm-success-title">
                {confirmedResult.claimed
                  ? t('qr_auth.confirm.success_claimed')
                  : t('qr_auth.confirm.success_login')}
              </div>
              {formattedNodeId && (
                <div class="qr-auth-confirm-node-id" data-testid="qr-auth-confirm-node-id">
                  <span>{t('qr_auth.confirm.node_id_label')}</span>
                  <code>{formattedNodeId}</code>
                </div>
              )}
              <button
                type="button"
                class="btn btn-primary"
                data-testid="qr-auth-confirm-done-btn"
                onClick={onClose}
              >
                {t('common.close')}
              </button>
            </div>
          )}

          {!loading && inspectData && !confirmedResult && (
            <>
              <p class="qr-auth-confirm-desc" data-testid="qr-auth-confirm-desc">
                {explanation}
              </p>

              {device && (
                <div class="qr-auth-confirm-device-card" data-testid="qr-auth-confirm-device">
                  <div class="qr-auth-confirm-device-row">
                    <span class="qr-auth-confirm-label">{t('qr_auth.confirm.device_name_field')}</span>
                    <strong>{device.name}</strong>
                  </div>
                  {(device.os || device.arch) && (
                    <div class="qr-auth-confirm-device-row">
                      <span class="qr-auth-confirm-label">{t('qr_auth.confirm.platform_label')}</span>
                      <span>{[device.os, device.arch].filter(Boolean).join(' / ')}</span>
                    </div>
                  )}
                  {formattedNodeId && (
                    <div class="qr-auth-confirm-device-row">
                      <span class="qr-auth-confirm-label">{t('qr_auth.confirm.node_id_label')}</span>
                      <code class="qr-auth-confirm-node-code" data-testid="qr-auth-confirm-node-id">
                        {formattedNodeId}
                      </code>
                    </div>
                  )}
                </div>
              )}

              {device && isUnclaimed && (
                <div class="qr-auth-confirm-form">
                  <label class="qr-auth-confirm-field">
                    <span class="qr-auth-confirm-label">{t('qr_auth.confirm.desk_label')}</span>
                    <select
                      class="input qr-auth-confirm-select"
                      data-testid="qr-auth-team-select"
                      value={selectedTeamId}
                      disabled={confirming}
                      onChange={(e) => setSelectedTeamId((e.target as HTMLSelectElement).value)}
                    >
                      <option value="">{t('qr_auth.confirm.desk_personal')}</option>
                      {inspectData.teams.map((team) => (
                        <option key={team.id} value={team.id}>{team.name}</option>
                      ))}
                    </select>
                  </label>

                  <label class="qr-auth-confirm-field">
                    <span class="qr-auth-confirm-label">{t('qr_auth.confirm.alias_label')}</span>
                    <input
                      type="text"
                      class="input qr-auth-confirm-input"
                      data-testid="qr-auth-device-label"
                      maxLength={64}
                      disabled={confirming}
                      placeholder={device.name}
                      value={deviceLabel}
                      onInput={(e) => setDeviceLabel((e.target as HTMLInputElement).value)}
                    />
                  </label>
                </div>
              )}

              <div class="qr-auth-confirm-actions">
                <button
                  type="button"
                  class="btn btn-ghost"
                  data-testid="qr-auth-cancel-btn"
                  disabled={confirming}
                  onClick={onClose}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  class="btn btn-primary"
                  data-testid="qr-auth-confirm-btn"
                  disabled={confirming}
                  onClick={() => { void handleConfirm(); }}
                >
                  {confirmButtonLabel}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
