import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { AUTH_ERROR_CODES } from '@shared/auth-error-codes.js';
import { validatePasswordComplexity } from '@shared/password-rules.js';
import { ApiError, passwordSetupDirect } from '../api.js';
import { cancelWebAuthnCeremony, classifyPasskeyError } from '../passkey-errors.js';
import { registerPasskeyForCurrentAccount } from '../passkey-add.js';

interface Props {
  open: boolean;
  initialUsername: string | null;
  serverUrl?: string | null;
  onPasswordSetupSuccess: (next: { username: string | null; hasPassword: boolean }) => void;
  onPasskeyAdded: () => void;
  onLogout: () => void | Promise<void>;
}

type SetupMethod = 'password' | 'passkey';

export function InitialCredentialSetupModal({
  open,
  initialUsername,
  serverUrl,
  onPasswordSetupSuccess,
  onPasskeyAdded,
  onLogout,
}: Props) {
  const { t } = useTranslation();
  const [method, setMethod] = useState<SetupMethod>('password');
  const [username, setUsername] = useState(initialUsername ?? '');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [slowNotice, setSlowNotice] = useState<string | null>(null);
  const [promptPending, setPromptPending] = useState(false);

  const activeCeremonyIdRef = useRef(0);
  const mountedRef = useRef(true);
  const userEditedUsernameRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeCeremonyIdRef.current += 1;
      cancelWebAuthnCeremony();
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    if (!userEditedUsernameRef.current) {
      setUsername(initialUsername ?? '');
    }
  }, [initialUsername, open]);

  if (!open) return null;

  const cancelPendingPasskey = () => {
    activeCeremonyIdRef.current += 1;
    setPromptPending(false);
    setSlowNotice(null);
    setSubmitting(false);
    setError(null);
    cancelWebAuthnCeremony();
  };

  const handleSelectMethod = (next: SetupMethod) => {
    if (submitting) return;
    setMethod(next);
    setError(null);
    setSlowNotice(null);
  };

  const handleSubmitPassword = async (e: Event) => {
    e.preventDefault();
    setError(null);
    const normalizedUsername = username.trim().toLowerCase();
    if (!normalizedUsername) {
      setError(t('settings.username_required'));
      return;
    }
    if (!/^[a-z0-9](?:[a-z0-9._-]{1,30}[a-z0-9])?$/.test(normalizedUsername)) {
      setError(t('settings.username_invalid'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(t('settings.passwords_mismatch'));
      return;
    }
    const complexity = validatePasswordComplexity(newPassword);
    if (!complexity.valid) {
      setError(t(`settings.${complexity.errorKey}`));
      return;
    }

    setSubmitting(true);
    try {
      const res = await passwordSetupDirect(normalizedUsername, newPassword);
      if (!mountedRef.current) return;
      onPasswordSetupSuccess({
        username: res.user?.username ?? normalizedUsername,
        hasPassword: res.user?.has_password ?? true,
      });
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const code = err instanceof ApiError ? err.code : null;
      if (code === AUTH_ERROR_CODES.USERNAME_TAKEN) {
        setError(t('settings.username_taken'));
      } else if (code === AUTH_ERROR_CODES.INVALID_USERNAME_FORMAT) {
        setError(t('settings.username_invalid'));
      } else if (code === 'password_too_short' || code === 'password_needs_complexity') {
        setError(t(`settings.${code}`));
      } else {
        setError(t('settings.password_setup_error'));
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleAddPasskey = async () => {
    const ceremonyId = ++activeCeremonyIdRef.current;
    const isActive = () => mountedRef.current && activeCeremonyIdRef.current === ceremonyId;
    setSubmitting(true);
    setError(null);
    setSlowNotice(null);
    try {
      const res = await registerPasskeyForCurrentAccount({
        deviceName,
        serverUrl,
        onSlowPrompt: () => {
          if (isActive()) setSlowNotice(t('login.passkey_slow_prompt'));
        },
        onClearSlowPrompt: () => {
          if (isActive()) setSlowNotice(null);
        },
        onPromptPendingChange: (pending) => {
          if (isActive()) setPromptPending(pending);
        },
        isActive,
      });
      if (!isActive() || res.aborted) return;
      onPasskeyAdded();
    } catch (err: unknown) {
      if (!isActive()) return;
      setError(t(classifyPasskeyError(err, 'passkey.add_error')));
    } finally {
      if (isActive()) {
        setSlowNotice(null);
        setPromptPending(false);
        setSubmitting(false);
      }
    }
  };

  const handleLogoutClick = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      if (mountedRef.current) setLoggingOut(false);
    }
  };

  return (
    <div
      class="dialog-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="initial-credential-setup-title"
      data-testid="initial-credential-setup-modal"
      style={{ zIndex: 10001 }}
    >
      <div class="dialog" style={{ maxWidth: '440px' }}>
        <div class="dialog-header">
          <h2 id="initial-credential-setup-title" style={{ color: 'var(--light-text, #f1f5f9)' }}>
            {t('initial_setup.title')}
          </h2>
        </div>

        <div class="dialog-body">
          <p
            style={{
              color: 'var(--light-text-muted, #94a3b8)',
              fontSize: '13px',
              lineHeight: 1.6,
              marginTop: 0,
              marginBottom: '14px',
            }}
          >
            {t('initial_setup.subtitle')}
          </p>

          <div
            role="tablist"
            aria-label={t('initial_setup.title')}
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: '8px',
              marginBottom: '16px',
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={method === 'password'}
              class={method === 'password' ? 'btn btn-primary' : 'btn btn-secondary'}
              style={{ width: '100%' }}
              disabled={submitting}
              onClick={() => handleSelectMethod('password')}
            >
              {t('initial_setup.option_password')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={method === 'passkey'}
              class={method === 'passkey' ? 'btn btn-primary' : 'btn btn-secondary'}
              style={{ width: '100%' }}
              disabled={submitting}
              onClick={() => handleSelectMethod('passkey')}
            >
              {t('initial_setup.option_passkey')}
            </button>
          </div>

          {error && (
            <div
              role="alert"
              class="dashboard-error"
              style={{ marginBottom: '12px' }}
            >
              {error}
            </div>
          )}

          {slowNotice && (
            <div role="status" class="dashboard-muted" style={{ color: '#fbbf24', marginBottom: '12px' }}>
              <span>{slowNotice}</span>
              {promptPending && (
                <button
                  type="button"
                  class="btn btn-ghost"
                  data-testid="initial-setup-passkey-cancel"
                  style={{ marginLeft: 8, padding: '2px 8px', fontSize: 12, textDecoration: 'underline' }}
                  onClick={cancelPendingPasskey}
                >
                  {t('common.cancel')}
                </button>
              )}
            </div>
          )}

          {method === 'password' ? (
            <form onSubmit={(e) => { void handleSubmitPassword(e); }}>
              <input
                type="text"
                placeholder={t('settings.username_placeholder')}
                value={username}
                onInput={(e) => {
                  userEditedUsernameRef.current = true;
                  setUsername((e.target as HTMLInputElement).value);
                }}
                class="settings-input"
                autoCapitalize="none"
                autoCorrect="off"
                spellcheck={false}
              />
              <input
                type="password"
                placeholder={t('settings.new_password')}
                value={newPassword}
                onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
                class="settings-input"
              />
              <input
                type="password"
                placeholder={t('settings.confirm_password')}
                value={confirmPassword}
                onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
                class="settings-input"
              />
              <button
                type="submit"
                disabled={submitting || !username.trim() || !newPassword || !confirmPassword}
                class="settings-btn-primary settings-submit-btn"
                style={{
                  opacity: (submitting || !username.trim() || !newPassword || !confirmPassword) ? '0.5' : '1',
                }}
              >
                {submitting ? t('common.loading') : t('initial_setup.password_submit')}
              </button>
            </form>
          ) : (
            <div>
              <p
                style={{
                  color: 'var(--light-text-muted, #94a3b8)',
                  fontSize: '13px',
                  lineHeight: 1.5,
                  marginTop: 0,
                  marginBottom: '12px',
                }}
              >
                {t('initial_setup.passkey_hint')}
              </p>
              <input
                type="text"
                placeholder={t('passkey.device_name_placeholder')}
                value={deviceName}
                onInput={(e) => setDeviceName((e.target as HTMLInputElement).value)}
                maxLength={100}
                class="settings-input"
              />
              <button
                type="button"
                onClick={() => { void handleAddPasskey(); }}
                disabled={submitting}
                class="settings-btn-primary settings-submit-btn"
              >
                {submitting ? t('common.loading') : t('initial_setup.passkey_submit')}
              </button>
            </div>
          )}

          <div
            style={{
              marginTop: '16px',
              paddingTop: '12px',
              borderTop: '1px solid var(--light-border, rgba(255, 255, 255, 0.1))',
              display: 'flex',
              justifyContent: 'flex-end',
            }}
          >
            <button
              type="button"
              class="btn btn-ghost"
              disabled={loggingOut}
              onClick={() => { void handleLogoutClick(); }}
            >
              {loggingOut ? t('common.loading') : t('initial_setup.sign_out')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
