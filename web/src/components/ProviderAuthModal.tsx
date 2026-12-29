import { useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  PROVIDER_AUTH_STATUS,
  TRAE_AUTH_ACCOUNT_TYPES,
  isTerminalProviderAuthStatus,
  validateSafeHttpsUrl,
  validateSafePngDataUrl,
  type AutoLoginCapableAgentType,
  type ProviderAuthStateMessage,
  type TraeAuthAccountType,
} from '@shared/provider-auth.js';
import { buildQrMatrixPath } from '../client-downloads.js';
import { getSessionAgentLabelById } from './session-agent-options.js';

export interface ProviderAuthModalProps {
  state: ProviderAuthStateMessage;
  onSubmitCode: (flowId: string, input: string) => void;
  onSelectAccountType?: (
    agentId: AutoLoginCapableAgentType,
    accountType: TraeAuthAccountType,
    sessionName?: string,
  ) => void;
  onCancel: (flowId: string, agentId: AutoLoginCapableAgentType) => void;
  onRetry: (agentId: AutoLoginCapableAgentType, sessionName?: string) => void;
  onClose: () => void;
}

function statusTranslationKey(status: ProviderAuthStateMessage['status']): string {
  switch (status) {
    case PROVIDER_AUTH_STATUS.STARTING:
      return 'provider_auth.status.starting';
    case PROVIDER_AUTH_STATUS.AWAITING_USER:
      return 'provider_auth.status.awaiting_user';
    case PROVIDER_AUTH_STATUS.COMPLETING:
      return 'provider_auth.status.completing';
    case PROVIDER_AUTH_STATUS.SUCCEEDED:
      return 'provider_auth.status.succeeded';
    case PROVIDER_AUTH_STATUS.FAILED:
      return 'provider_auth.status.failed';
    case PROVIDER_AUTH_STATUS.CANCELLED:
      return 'provider_auth.status.cancelled';
  }
}

export function ProviderAuthModal({
  state,
  onSubmitCode,
  onSelectAccountType,
  onCancel,
  onRetry,
  onClose,
}: ProviderAuthModalProps) {
  const { t } = useTranslation();
  const [codeInput, setCodeInput] = useState('');

  useEffect(() => {
    setCodeInput('');
  }, [state.flowId]);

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

  const providerLabel = getSessionAgentLabelById(t, state.agentId);
  const safeAuthUrl = validateSafeHttpsUrl(state.authUrl);
  const safeQrPng = validateSafePngDataUrl(state.qrImageDataUrl);
  const qrSvg = useMemo(
    () => (safeAuthUrl && !safeQrPng ? buildQrMatrixPath(safeAuthUrl, 3) : null),
    [safeAuthUrl, safeQrPng],
  );
  const isTerminal = isTerminalProviderAuthStatus(state.status);
  const isSubmitting = state.status === PROVIDER_AUTH_STATUS.COMPLETING;
  const awaitingAccountType = !isTerminal && state.needsAccountType === true;

  const handleCodeSubmit = (event: Event) => {
    event.preventDefault();
    const trimmed = codeInput.trim();
    if (!trimmed || isTerminal || isSubmitting) return;
    onSubmitCode(state.flowId, trimmed);
  };

  return (
    <div
      class="dialog-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="provider-auth-modal-title"
      data-testid="provider-auth-modal"
    >
      <div class="dialog provider-auth-dialog">
        <div class="dialog-header">
          <h2 id="provider-auth-modal-title">
            {t('provider_auth.title', { provider: providerLabel })}
          </h2>
          <button
            type="button"
            class="dialog-close"
            data-testid="provider-auth-close-btn"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div class="dialog-body provider-auth-body">
          <div class={`provider-auth-status provider-auth-status-${state.status}`} data-testid="provider-auth-status">
            {t(
              awaitingAccountType
                ? 'provider_auth.status.select_account_type'
                : statusTranslationKey(state.status),
              { provider: providerLabel },
            )}
          </div>

          {awaitingAccountType && (
            <div class="provider-auth-account-types" data-testid="provider-auth-account-types">
              <button
                type="button"
                class="provider-auth-account-type-btn"
                data-testid="provider-auth-account-personal"
                onClick={() => onSelectAccountType?.(
                  state.agentId,
                  TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
                  state.sessionName,
                )}
              >
                <span class="provider-auth-account-type-label">{t('provider_auth.account_type.personal_label')}</span>
                <span class="provider-auth-account-type-hint">{t('provider_auth.account_type.personal_hint')}</span>
              </button>
              <button
                type="button"
                class="provider-auth-account-type-btn"
                data-testid="provider-auth-account-enterprise"
                onClick={() => onSelectAccountType?.(
                  state.agentId,
                  TRAE_AUTH_ACCOUNT_TYPES.ENTERPRISE,
                  state.sessionName,
                )}
              >
                <span class="provider-auth-account-type-label">{t('provider_auth.account_type.enterprise_label')}</span>
                <span class="provider-auth-account-type-hint">{t('provider_auth.account_type.enterprise_hint')}</span>
              </button>
            </div>
          )}

          {!isTerminal && !awaitingAccountType && (safeQrPng || qrSvg) && (
            <div class="provider-auth-qr-box" data-testid="provider-auth-qr-box">
              {safeQrPng ? (
                <img
                  src={safeQrPng}
                  alt={t('provider_auth.qr_alt', { provider: providerLabel })}
                  class="provider-auth-qr-img"
                  data-testid="provider-auth-qr-img"
                />
              ) : qrSvg ? (
                <svg
                  viewBox={`0 0 ${qrSvg.size} ${qrSvg.size}`}
                  class="provider-auth-qr-svg"
                  role="img"
                  aria-label={t('provider_auth.qr_alt', { provider: providerLabel })}
                  data-testid="provider-auth-qr-svg"
                >
                  <rect x="0" y="0" width={qrSvg.size} height={qrSvg.size} fill="#ffffff" />
                  <path d={qrSvg.path} fill="#111827" />
                </svg>
              ) : null}
              <p class="provider-auth-qr-hint">{t('provider_auth.qr_hint')}</p>
            </div>
          )}

          {!isTerminal && !awaitingAccountType && safeAuthUrl && (
            <div class="provider-auth-link-row">
              <a
                href={safeAuthUrl}
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn-primary provider-auth-open-link"
                data-testid="provider-auth-open-link"
              >
                {t('provider_auth.open_link')}
              </a>
            </div>
          )}

          {!isTerminal && !awaitingAccountType && state.userCode && (
            <div class="provider-auth-user-code-box" data-testid="provider-auth-user-code">
              <span class="provider-auth-user-code-label">{t('provider_auth.user_code_label')}</span>
              <code class="provider-auth-user-code-value">{state.userCode}</code>
            </div>
          )}

          {!isTerminal && !awaitingAccountType && state.needsCodeInput && (
            <form class="provider-auth-code-form" onSubmit={handleCodeSubmit} data-testid="provider-auth-code-form">
              <label class="provider-auth-code-label" for="provider-auth-code-input">
                {t('provider_auth.code_input_label')}
              </label>
              <div class="provider-auth-code-row">
                <input
                  id="provider-auth-code-input"
                  type="text"
                  class="input provider-auth-code-input"
                  data-testid="provider-auth-code-input"
                  placeholder={t('provider_auth.code_input_placeholder')}
                  value={codeInput}
                  disabled={isSubmitting}
                  onInput={(e) => setCodeInput((e.target as HTMLInputElement).value)}
                />
                <button
                  type="submit"
                  class="btn btn-primary"
                  data-testid="provider-auth-code-submit"
                  disabled={!codeInput.trim() || isSubmitting}
                >
                  {t('provider_auth.submit_code')}
                </button>
              </div>
            </form>
          )}

          {state.error && (
            <div class="provider-auth-error" role="alert" data-testid="provider-auth-error">
              {state.error}
            </div>
          )}

          {state.status === PROVIDER_AUTH_STATUS.SUCCEEDED && (
            <div class="provider-auth-success" data-testid="provider-auth-success">
              {t('provider_auth.succeeded_hint', { provider: providerLabel })}
            </div>
          )}
        </div>

        <div class="dialog-footer provider-auth-footer">
          {!isTerminal ? (
            <button
              type="button"
              class="btn btn-secondary"
              data-testid="provider-auth-cancel-btn"
              onClick={() => onCancel(state.flowId, state.agentId)}
            >
              {t('provider_auth.cancel_login')}
            </button>
          ) : (
            <>
              {(state.status === PROVIDER_AUTH_STATUS.FAILED || state.status === PROVIDER_AUTH_STATUS.CANCELLED) && (
                <button
                  type="button"
                  class="btn btn-primary"
                  data-testid="provider-auth-retry-btn"
                  onClick={() => onRetry(state.agentId, state.sessionName)}
                >
                  {t('provider_auth.retry_login')}
                </button>
              )}
              <button
                type="button"
                class={state.status === PROVIDER_AUTH_STATUS.SUCCEEDED ? 'btn btn-primary' : 'btn btn-secondary'}
                data-testid="provider-auth-done-btn"
                onClick={onClose}
              >
                {t('common.close')}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
