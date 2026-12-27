import { useCallback, useState, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { DESKTOP_SETUP_CALLBACK_QUERY_PARAM, parseDesktopSetupCallbackUrl } from '@shared/desktop-setup-auth.js';
import {
  isOAuthGithubPlacement,
  normalizeOAuthGithubPlacement,
  type OAuthGithubPlacement,
  type OAuthProvidersConfig,
} from '@shared/oauth-config.js';
import { useTranslation } from 'react-i18next';
import type { SavedAccountInfo } from '@shared/multi-account.js';
import { startRegistration, startAuthentication } from '@simplewebauthn/browser';
import {
  exchangeNonceWithRetry,
  passkeyDesktopExchange,
  passkeyLoginBegin,
  passkeyLoginComplete,
  passkeyRegisterBegin,
  passkeyRegisterComplete,
  passwordLogin,
  passwordChange,
  passwordRegister,
} from '../api.js';
import {
  extractAuthErrorDetails,
  fetchEmailAuthConfig,
  mapEmailAuthErrorCode,
  passwordResetWithEmail,
  sendEmailVerificationCode,
} from '../api/email-auth.js';
import {
  createQrAuthLogin,
  exchangeQrAuth,
  pollQrAuth,
  type CreateQrAuthSessionResponse,
} from '../api/qr-auth.js';
import { QR_AUTH_STATUS } from '@shared/anonymous-qr-auth.js';
import { buildQrMatrixPath } from '../util/qr-svg.js';
import { isNative } from '../native.js';
import { getPcAppBridge, markFirstContentReady, type PcAppAuthBridge } from '../native-platform.js';
import { validatePasswordComplexity } from '@shared/password-rules.js';
import { AUTH_ERROR_CODES } from '@shared/auth-error-codes.js';
import {
  EMAIL_AUTH_PURPOSE,
  EMAIL_OTP_RESEND_COOLDOWN_SECONDS,
  isValidEmail,
  isValidEmailOtp,
} from '@shared/email-auth.js';
import { fetchOAuthConfig } from '../api/oauth-config.js';
import { LanguageSwitcher } from '../components/LanguageSwitcher.js';
import { enterprisePlugin } from '@enterprise';
import type { LoginAuthMode, LoginAuthSurface, LoginNativeSubmission } from '../enterprise/contract.js';
import { LOGIN_SESSION_NOT_STUCK_KEY } from '../login-session-not-stuck.js';
import {
  PASSKEY_SLOW_PROMPT_MS,
  cancelWebAuthnCeremony,
  checkBrowserWebAuthnSupport,
  classifyPasskeyError,
  isNativeAuthSheetCancellation,
  validateNativePasskeyServerUrl,
} from '../passkey-errors.js';

export interface LoginAuthAttempt {
  isCurrent: () => boolean;
  finish: () => void;
}

type ResolvedOAuthProvidersState = OAuthProvidersConfig & { githubPlacement: OAuthGithubPlacement };

function renderGithubIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z"/>
    </svg>
  );
}

export type NativeLoginSubmission = LoginNativeSubmission;

interface Props {
  onLogin?: () => void;
  serverUrl?: string | null;
  onLoginSuccess?: (userId: string, serverUrl: string, r2RelayEnabled?: boolean) => void;
  onCommitNativeLogin?: (submission: NativeLoginSubmission, attempt?: LoginAuthAttempt) => Promise<void> | void;
  onChangeServer?: () => void | Promise<void>;
  beginAuthAttempt?: () => LoginAuthAttempt;
  /** Completion strategy after web auth: reload the page (default) or run callback in-place. */
  completionMode?: 'reload' | 'callback';
  /** Initial surface for a trusted same-origin flow such as invite resumption. */
  initialMode?: LoginMode;
  /** Disable external OAuth when a caller must resume exact in-tab state. */
  showGithub?: boolean;
  /** Deployment OAuth provider availability override (when omitted, queried from /api/auth/oauth/config). */
  oauthProviders?: Partial<OAuthProvidersConfig>;
  /** Deployment email-auth availability override (when omitted, queried from /api/auth/email/config). */
  emailAuthEnabled?: boolean;
  /**
   * True only once the app's own mount-verification has confirmed a just-
   * completed login did not keep its session (a 401 after the flag a login
   * sets right before its own reload). Never true for an ordinary logged-out
   * visit, and never true before verification settles -- so a session that
   * DID stick never flashes this message.
   */
  sessionNotStuck?: boolean;
  /** True when adding a secondary account while another account session is active. */
  addAccountMode?: boolean;
  /** Cancel callback in addAccountMode — must return without tearing down active session. */
  onCancelAddAccount?: () => void;
  /** Saved accounts available for 1-click sign-in when currently logged out. */
  savedAccounts?: SavedAccountInfo[];
  onQuickSwitchAccount?: (userId: string) => void | Promise<void>;
  quickSwitchError?: string | null;
  /** Called right before reloading or redirecting for a web add-account completion. */
  onBeforeWebComplete?: () => void;
  /** Reports whether the user is actively interacting with auth flows (non-buttons mode, loading, passkey prompt, etc.). */
  onInteractiveStateChange?: (busy: boolean) => void;
  /** Reports synchronously in layout phase whether the login page is currently mounted. */
  onMountedChange?: (mounted: boolean) => void;
}

type LoginMode = LoginAuthMode;

// localStorage keys for the optional "remember password" feature on the
// password login form. Cleartext storage is opt-in via the checkbox; the
// default is checked so this is effectively persistent unless the user
// explicitly unchecks it.
const REMEMBER_KEY = 'rcc_login_remember';
const REMEMBER_USERNAME_KEY = 'rcc_login_username';
const REMEMBER_PASSWORD_KEY = 'rcc_login_password';

function readRememberPreference(): boolean {
  try {
    const raw = localStorage.getItem(REMEMBER_KEY);
    if (raw === '0') return false;
    return true; // default checked when unset
  } catch { return true; }
}

function readRememberedCredentials(): { username: string; password: string } {
  try {
    return {
      username: localStorage.getItem(REMEMBER_USERNAME_KEY) ?? '',
      password: localStorage.getItem(REMEMBER_PASSWORD_KEY) ?? '',
    };
  } catch { return { username: '', password: '' }; }
}

function persistRememberedCredentials(remember: boolean, username: string, password: string) {
  try {
    localStorage.setItem(REMEMBER_KEY, remember ? '1' : '0');
    if (remember) {
      localStorage.setItem(REMEMBER_USERNAME_KEY, username);
      localStorage.setItem(REMEMBER_PASSWORD_KEY, password);
    } else {
      localStorage.removeItem(REMEMBER_USERNAME_KEY);
      localStorage.removeItem(REMEMBER_PASSWORD_KEY);
    }
  } catch { /* ignore quota / disabled storage */ }
}

function clearSharedRememberedCredentials(): void {
  try {
    localStorage.removeItem(REMEMBER_USERNAME_KEY);
    localStorage.removeItem(REMEMBER_PASSWORD_KEY);
  } catch { /* ignore */ }
}

function getPcAppAuthBridge(): PcAppAuthBridge | null {
  const pcApp = getPcAppBridge();
  if (!pcApp?.isElectron || typeof pcApp.auth?.startPasskeyAuth !== 'function') return null;
  return pcApp.auth;
}

export function LoginPage({
  onLogin,
  serverUrl,
  onLoginSuccess,
  onCommitNativeLogin,
  onChangeServer,
  beginAuthAttempt,
  completionMode = 'reload',
  initialMode = 'buttons',
  showGithub = true,
  oauthProviders: oauthProvidersProp,
  emailAuthEnabled: emailAuthEnabledProp,
  sessionNotStuck = false,
  addAccountMode = false,
  onCancelAddAccount,
  savedAccounts = [],
  onQuickSwitchAccount,
  quickSwitchError = null,
  onBeforeWebComplete,
  onInteractiveStateChange,
  onMountedChange,
}: Props) {
  const { t, i18n } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const onLoginRef = useRef(onLogin);
  onLoginRef.current = onLogin;
  const completionModeRef = useRef(completionMode);
  completionModeRef.current = completionMode;
  const onBeforeWebCompleteRef = useRef(onBeforeWebComplete);
  onBeforeWebCompleteRef.current = onBeforeWebComplete;
  const onInteractiveStateChangeRef = useRef(onInteractiveStateChange);
  onInteractiveStateChangeRef.current = onInteractiveStateChange;
  const onMountedChangeRef = useRef(onMountedChange);
  onMountedChangeRef.current = onMountedChange;
  const interactiveBusyRef = useRef(Boolean(initialMode !== 'buttons'));
  const publishInteractiveBusy = useCallback((busy: boolean) => {
    if (interactiveBusyRef.current === busy) return;
    interactiveBusyRef.current = busy;
    onInteractiveStateChangeRef.current?.(busy);
  }, []);
  useLayoutEffect(() => {
    onMountedChangeRef.current?.(true);
    return () => {
      onMountedChangeRef.current?.(false);
    };
  }, []);
  const onCommitNativeLoginRef = useRef(onCommitNativeLogin);
  onCommitNativeLoginRef.current = onCommitNativeLogin;
  const onLoginSuccessRef = useRef(onLoginSuccess);
  onLoginSuccessRef.current = onLoginSuccess;

  const completeWebLogin = useCallback((options?: { markSessionNotStuck?: boolean }) => {
    onLoginRef.current?.();
    if (completionModeRef.current === 'callback') return;
    onBeforeWebCompleteRef.current?.();
    if (options?.markSessionNotStuck) {
      try { sessionStorage.setItem(LOGIN_SESSION_NOT_STUCK_KEY, '1'); } catch { /* ignore */ }
    }
    window.location.reload();
  }, []);
  const [mode, setModeState] = useState<LoginMode>(initialMode);
  const setMode = useCallback((next: LoginMode) => {
    if (next !== 'buttons') {
      publishInteractiveBusy(true);
    }
    setModeState(next);
  }, [publishInteractiveBusy]);
  const [oauthProviders, setOauthProviders] = useState<ResolvedOAuthProvidersState>(() => ({
    github: oauthProvidersProp?.github ?? true,
    google: oauthProvidersProp?.google ?? true,
    githubPlacement: normalizeOAuthGithubPlacement(oauthProvidersProp?.githubPlacement),
  }));
  const [oauthProvidersResolved, setOauthProvidersResolved] = useState<{ github: boolean; google: boolean }>(() => ({
    github: oauthProvidersProp?.github !== undefined,
    google: oauthProvidersProp?.google !== undefined,
  }));
  const oauthProvidersRef = useRef(oauthProviders);
  oauthProvidersRef.current = oauthProviders;
  const oauthProvidersResolvedRef = useRef(oauthProvidersResolved);
  oauthProvidersResolvedRef.current = oauthProvidersResolved;
  const oauthConfigPromiseRef = useRef<Promise<ResolvedOAuthProvidersState> | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    markFirstContentReady();
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [emailAuthEnabled, setEmailAuthEnabled] = useState(emailAuthEnabledProp === true);
  const [email, setEmail] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [emailSending, setEmailSending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resetSuccessMsg, setResetSuccessMsg] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const multiAccountIsolationActive = addAccountMode || savedAccounts.length > 0;
  const multiAccountIsolationRef = useRef(multiAccountIsolationActive);
  multiAccountIsolationRef.current = multiAccountIsolationActive;
  // Hydrate username + password only for single-account cold login. In addAccountMode
  // or when multi-account switcher entries exist, never pre-fill another account's
  // remembered credentials.
  const initialRemembered = (() => {
    if (multiAccountIsolationActive || !readRememberPreference()) return { username: '', password: '' };
    return readRememberedCredentials();
  })();
  const userEditedCredentialsRef = useRef(false);
  const usernameInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const [username, setUsername] = useState(initialRemembered.username);
  const [password, setPassword] = useState(initialRemembered.password);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pendingNativeAccessToken, setPendingNativeAccessToken] = useState<string | null>(null);
  const [pendingNativeCredentials, setPendingNativeCredentials] = useState<{
    apiKey: string;
    keyId: string;
    userId: string;
  } | null>(null);
  const [loading, setLoadingState] = useState(false);
  const setLoading = useCallback((next: boolean) => {
    if (next) {
      publishInteractiveBusy(true);
    }
    setLoadingState(next);
  }, [publishInteractiveBusy]);
  const [error, setError] = useState<string | null>(null);
  const [qrSession, setQrSession] = useState<CreateQrAuthSessionResponse | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrExpired, setQrExpired] = useState(false);
  const [qrConfirming, setQrConfirming] = useState(false);
  const [qrRemainingSec, setQrRemainingSec] = useState(0);
  const [qrRefreshSeq, setQrRefreshSeq] = useState(0);
  const qrCycleRef = useRef(0);

  useEffect(() => {
    if (!multiAccountIsolationActive) return;
    clearSharedRememberedCredentials();
    if (!userEditedCredentialsRef.current) {
      setUsername('');
      setPassword('');
    }
  }, [multiAccountIsolationActive]);

  const activeLoginAttemptRef = useRef<LoginAuthAttempt | null>(null);

  const submitNativeCredentials = useCallback(async (submission: NativeLoginSubmission) => {
    if (onCommitNativeLoginRef.current) {
      await onCommitNativeLoginRef.current(submission, activeLoginAttemptRef.current ?? undefined);
      return;
    }
    const { configureApiKey } = await import('../api.js');
    const { storeAuthKey, storeAuthKeyId } = await import('../biometric-auth.js');
    const { storeAccountCredentials } = await import('../biometric-auth-v3.js');
    await storeAuthKey(submission.apiKey, submission.serverUrl);
    configureApiKey(submission.apiKey);
    await storeAuthKeyId(submission.keyId, submission.serverUrl);
    await storeAccountCredentials({
      serverUrl: submission.serverUrl,
      userId: submission.userId,
      apiKey: submission.apiKey,
      keyId: submission.keyId,
      username: submission.username ?? null,
      displayName: submission.displayName ?? null,
    });
    if (submission.r2RelayEnabled !== undefined) {
      if (submission.httpFileRelayEnabled !== undefined) {
        const { setServerHttpFileRelayEnabled } = await import('../r2-relay-preference.js');
        setServerHttpFileRelayEnabled(submission.httpFileRelayEnabled !== false);
      }
      onLoginSuccessRef.current?.(submission.userId, submission.serverUrl, submission.r2RelayEnabled);
    } else {
      onLoginSuccessRef.current?.(submission.userId, submission.serverUrl);
    }
  }, []);
  // Only show this once the app confirms mount verification actually failed
  // for a login that had just completed (see the `sessionNotStuck` prop doc);
  // never derived eagerly at mount, or a session that DID stick would flash
  // it for the instant this component renders ahead of /me resolving.
  useEffect(() => {
    if (sessionNotStuck) setError(t('login.session_not_stuck'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionNotStuck]);
  const [passkeySupported] = useState(
    () => isNative() || !!getPcAppAuthBridge() || (typeof window !== 'undefined' && !!window.PublicKeyCredential),
  );
  const [webPasskeyUnavailableReason] = useState(
    () => (isNative() || getPcAppAuthBridge()) ? null : checkBrowserWebAuthnSupport(),
  );
  const [passkeySlowNotice, setPasskeySlowNotice] = useState<string | null>(null);
  const [passkeyPromptPending, setPasskeyPromptPendingState] = useState(false);
  const setPasskeyPromptPending = useCallback((next: boolean) => {
    if (next) {
      publishInteractiveBusy(true);
    }
    setPasskeyPromptPendingState(next);
  }, [publishInteractiveBusy]);
  const loginInteractiveBusy = Boolean(
    mode !== 'buttons' || loading || passkeyPromptPending || emailSending || qrConfirming,
  );
  useLayoutEffect(() => {
    interactiveBusyRef.current = loginInteractiveBusy;
    onInteractiveStateChangeRef.current?.(loginInteractiveBusy);
  }, [loginInteractiveBusy]);
  useLayoutEffect(() => () => {
    interactiveBusyRef.current = false;
    onInteractiveStateChangeRef.current?.(false);
  }, []);
  const passkeySlowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const passkeySlowTimerOwnerRef = useRef<object | null>(null);
  const pendingPasskeyRef = useRef<{ attempt: LoginAuthAttempt & { cancel: () => void } } | null>(null);
  const clearPasskeySlowWatchdog = (clearNotice = true, ownerAttempt?: object) => {
    if (ownerAttempt && passkeySlowTimerOwnerRef.current !== ownerAttempt) {
      return;
    }
    passkeySlowTimerOwnerRef.current = null;
    if (passkeySlowTimerRef.current !== null) {
      clearTimeout(passkeySlowTimerRef.current);
      passkeySlowTimerRef.current = null;
    }
    if (clearNotice) setPasskeySlowNotice(null);
  };
  const startPasskeySlowWatchdog = (attempt: LoginAuthAttempt) => {
    clearPasskeySlowWatchdog(true);
    passkeySlowTimerOwnerRef.current = attempt;
    passkeySlowTimerRef.current = setTimeout(() => {
      if (passkeySlowTimerOwnerRef.current !== attempt) return;
      passkeySlowTimerRef.current = null;
      if (attempt.isCurrent()) {
        setPasskeySlowNotice(t('login.passkey_slow_prompt'));
      }
    }, PASSKEY_SLOW_PROMPT_MS);
  };
  const cancelPendingPasskeyCeremony = (options?: { nextMode?: 'buttons' | 'password' | 'qr'; unmount?: boolean }) => {
    const pending = pendingPasskeyRef.current;
    pendingPasskeyRef.current = null;
    if (!options?.unmount) {
      setPasskeyPromptPending(false);
      clearPasskeySlowWatchdog(true);
      setLoading(false);
      setError(null);
      if (options?.nextMode) {
        setMode(options.nextMode);
      }
    } else {
      clearPasskeySlowWatchdog(false);
    }
    pending?.attempt.cancel();
    cancelWebAuthnCeremony();
  };
  const desktopPasskeyInFlightRef = useRef(false);
  useEffect(() => () => {
    qrCycleRef.current += 1;
    cancelPendingPasskeyCeremony({ unmount: true });
    if (desktopPasskeyInFlightRef.current) {
      desktopPasskeyInFlightRef.current = false;
      void getPcAppAuthBridge()?.cancelPasskeyAuth?.().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (mode !== 'qr') {
      qrCycleRef.current += 1;
      setQrConfirming(false);
      return;
    }
    const cycleId = ++qrCycleRef.current;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let countdownTimer: ReturnType<typeof setInterval> | null = null;
    const cleanupTimers = () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (countdownTimer !== null) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    };

    setQrSession(null);
    setQrExpired(false);
    setQrConfirming(false);
    setQrLoading(true);
    setError(null);

    void createQrAuthLogin()
      .then((created) => {
        if (qrCycleRef.current !== cycleId) return;
        setQrSession(created);
        setQrLoading(false);
        const updateCountdown = () => {
          const left = Math.max(0, Math.ceil((created.expiresAt - Date.now()) / 1000));
          setQrRemainingSec(left);
          if (left <= 0) {
            setQrExpired(true);
            cleanupTimers();
            return false;
          }
          return true;
        };
        if (!updateCountdown()) return;
        countdownTimer = setInterval(() => {
          if (qrCycleRef.current !== cycleId) {
            cleanupTimers();
            return;
          }
          updateCountdown();
        }, 1000);

        const schedulePoll = () => {
          if (qrCycleRef.current !== cycleId) return;
          pollTimer = setTimeout(async () => {
            if (qrCycleRef.current !== cycleId) return;
            try {
              const pollRes = await pollQrAuth(created.sessionId, created.pollSecret);
              if (qrCycleRef.current !== cycleId) return;
              if (
                pollRes.status === QR_AUTH_STATUS.EXPIRED
                || pollRes.status === QR_AUTH_STATUS.CONSUMED
                || pollRes.status === QR_AUTH_STATUS.CANCELLED
              ) {
                setQrExpired(true);
                cleanupTimers();
                return;
              }
              if (pollRes.status === QR_AUTH_STATUS.CONFIRMED) {
                cleanupTimers();
                if (!pollRes.loginExchangeCode) {
                  setQrExpired(true);
                  return;
                }
                const attempt = startAuthAttempt();
                if (!attempt) return;
                setQrConfirming(true);
                setError(null);
                try {
                  const useNativeApiKey = isNative() && Boolean(serverUrl);
                  const exchanged = await exchangeQrAuth({
                    sessionId: created.sessionId,
                    pollSecret: created.pollSecret,
                    loginExchangeCode: pollRes.loginExchangeCode,
                    browserSession: !useNativeApiKey,
                  });
                  if (!attempt.isCurrent() || qrCycleRef.current !== cycleId) return;
                  if (useNativeApiKey && serverUrl && exchanged.apiKey && exchanged.keyId) {
                    await submitNativeCredentials({
                      serverUrl,
                      userId: exchanged.userId,
                      apiKey: exchanged.apiKey,
                      keyId: exchanged.keyId,
                    });
                  } else {
                    completeWebLogin({ markSessionNotStuck: true });
                  }
                } catch (exchangeErr: unknown) {
                  if (!attempt.isCurrent() || qrCycleRef.current !== cycleId) return;
                  setQrConfirming(false);
                  setQrExpired(true);
                  setError(authErrorMessage(exchangeErr));
                } finally {
                  attempt.finish();
                }
                return;
              }
            } catch (pollErr: unknown) {
              if (qrCycleRef.current !== cycleId) return;
              const { code } = extractAuthErrorDetails(pollErr);
              if (code === 'invalid_qr_session' || code === 'invalid_qr_payload') {
                setQrExpired(true);
                cleanupTimers();
                return;
              }
            }
            schedulePoll();
          }, 2000);
        };
        schedulePoll();
      })
      .catch((createErr: unknown) => {
        if (qrCycleRef.current !== cycleId) return;
        setQrLoading(false);
        setQrExpired(true);
        setError(authErrorMessage(createErr));
      });

    return () => {
      if (qrCycleRef.current === cycleId) {
        qrCycleRef.current += 1;
      }
      cleanupTimers();
    };
  }, [mode, qrRefreshSeq]);
  const [rememberPassword, setRememberPassword] = useState(readRememberPreference);
  const authErrorMessage = useCallback((err: unknown, options?: { mapOldPasswordError?: boolean }): string => {
    const translate = tRef.current;
    const { code, retryAfterMs, apiError } = extractAuthErrorDetails(err);
    const emailMsg = mapEmailAuthErrorCode(translate, 'login', code, retryAfterMs);
    if (emailMsg) return emailMsg;
    if (code === AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS) {
      const minutes = Math.max(1, Math.ceil((retryAfterMs ?? 60_000) / 60_000));
      return translate('login.too_many_attempts', { minutes });
    }
    if (
      code === AUTH_ERROR_CODES.INVALID_CREDENTIALS
      || (options?.mapOldPasswordError && code === AUTH_ERROR_CODES.INVALID_OLD_PASSWORD)
    ) {
      return translate('login.invalid_credentials');
    }
    if (code === AUTH_ERROR_CODES.ACCOUNT_PENDING) return translate('login.account_pending');
    if (code === AUTH_ERROR_CODES.ACCOUNT_DISABLED) return translate('login.account_disabled');
    // A real ApiError with no ok status (5xx, or 0 for a fetch()-level
    // failure) is network/server-shaped by construction. A non-ApiError throw
    // (a JS error unrelated to the request) only counts as network/server-shaped
    // when it actually says so -- otherwise `apiError` being null would make
    // every unrelated error default to status 0 and always match here,
    // permanently hiding the plain "login failed" fallback below.
    const isNetworkLike = apiError
      ? (apiError.status >= 500 || apiError.status === 0)
      : /network|fetch/i.test(String(err));
    if (isNetworkLike) return translate('login.network_error');
    if (code) return translate('login.login_failed_code', { code });
    return translate('login.login_failed');
  }, []);
  const LoginAuthExtension = enterprisePlugin.enabled ? enterprisePlugin.LoginAuthExtension : undefined;
  const handlePersistRememberedCredentials = useCallback((remember: boolean, nextUsername: string, nextPassword: string) => {
    if (!multiAccountIsolationRef.current) {
      persistRememberedCredentials(remember, nextUsername, nextPassword);
    }
  }, []);
  const renderLoginAuthExtension = (surface: LoginAuthSurface) =>
    LoginAuthExtension ? (
      <LoginAuthExtension
        surface={surface}
        mode={mode}
        setMode={setMode}
        native={isNative()}
        serverUrl={serverUrl}
        loading={loading}
        setLoading={setLoading}
        error={error}
        setError={setError}
        addAccountMode={addAccountMode}
        emailAuthEnabled={emailAuthEnabled}
        rememberPassword={rememberPassword}
        onPersistRememberedCredentials={handlePersistRememberedCredentials}
        onCompleteWebLogin={completeWebLogin}
        onSubmitNativeCredentials={submitNativeCredentials}
        onAuthErrorMessage={authErrorMessage}
      />
    ) : null;
  // `loading` only becomes visible after a render. Enter and click events can
  // otherwise admit a second auth flow in the same render, invalidating a
  // native attempt after it has begun writing Secure Storage/Preferences.
  // Serialize every auth ceremony with a synchronous ref so an older attempt
  // is never superseded while it may own a credential write.
  const authAttemptInFlightRef = useRef(false);
  const startAuthAttempt = (): (LoginAuthAttempt & { cancel: () => void }) | null => {
    if (authAttemptInFlightRef.current) return null;
    authAttemptInFlightRef.current = true;
    let parentAttempt: LoginAuthAttempt;
    try {
      parentAttempt = beginAuthAttempt?.() ?? {
        isCurrent: () => true,
        finish: () => {},
      };
    } catch (error) {
      authAttemptInFlightRef.current = false;
      throw error;
    }
    let finished = false;
    let cancelled = false;
    const wrapped: LoginAuthAttempt & { cancel: () => void } = {
      isCurrent: () => !cancelled && parentAttempt.isCurrent(),
      cancel: () => {
        cancelled = true;
        wrapped.finish();
      },
      finish: () => {
        if (finished) return;
        finished = true;
        if (activeLoginAttemptRef.current === wrapped) {
          activeLoginAttemptRef.current = null;
        }
        try {
          parentAttempt.finish();
        } finally {
          authAttemptInFlightRef.current = false;
        }
      },
    };
    activeLoginAttemptRef.current = wrapped;
    return wrapped;
  };

  // UI ownership survives external auth-generation invalidation. Only a newer
  // local ceremony may retain the busy indicator after this one settles.
  const settleAuthAttempt = (attempt: LoginAuthAttempt) => {
    attempt.finish();
    if (!mountedRef.current || (activeLoginAttemptRef.current && activeLoginAttemptRef.current !== attempt)) return;
    clearPasskeySlowWatchdog(true, attempt);
    setPasskeyPromptPending(false);
    setLoading(false);
  };

  useEffect(() => {
    const explicitGithub = oauthProvidersProp?.github;
    const explicitGoogle = oauthProvidersProp?.google;
    const explicitPlacement = oauthProvidersProp?.githubPlacement;
    const fallbackState = (): ResolvedOAuthProvidersState => ({
      github: explicitGithub ?? true,
      google: explicitGoogle ?? true,
      githubPlacement: normalizeOAuthGithubPlacement(explicitPlacement),
    });

    if (explicitGithub !== undefined && explicitGoogle !== undefined) {
      const resolved = fallbackState();
      oauthConfigPromiseRef.current = Promise.resolve(resolved);
      oauthProvidersRef.current = resolved;
      oauthProvidersResolvedRef.current = { github: true, google: true };
      setOauthProviders(resolved);
      setOauthProvidersResolved({ github: true, google: true });
      return;
    }

    const immediate = fallbackState();
    const immediateResolved = {
      github: explicitGithub !== undefined,
      google: explicitGoogle !== undefined,
    };
    oauthProvidersRef.current = immediate;
    oauthProvidersResolvedRef.current = immediateResolved;
    setOauthProviders(immediate);
    setOauthProvidersResolved(immediateResolved);

    let cancelled = false;
    const settle = (next: ResolvedOAuthProvidersState): ResolvedOAuthProvidersState => {
      oauthProvidersRef.current = next;
      oauthProvidersResolvedRef.current = { github: true, google: true };
      if (!cancelled) {
        setOauthProviders(next);
        setOauthProvidersResolved({ github: true, google: true });
      }
      return next;
    };

    const inFlight = fetchOAuthConfig()
      .then((res) => {
        if (!res || typeof res !== 'object') return settle(fallbackState());
        const hasGithub = typeof res.github === 'boolean';
        const hasGoogle = typeof res.google === 'boolean';
        const hasPlacement = isOAuthGithubPlacement(res.githubPlacement);
        return settle({
          github: explicitGithub ?? (hasGithub ? res.github : true),
          google: explicitGoogle ?? (hasGoogle ? res.google : true),
          githubPlacement: explicitPlacement !== undefined
            ? normalizeOAuthGithubPlacement(explicitPlacement)
            : (hasPlacement ? res.githubPlacement! : 'default'),
        });
      })
      .catch(() => settle(fallbackState()));

    oauthConfigPromiseRef.current = inFlight;
    return () => {
      cancelled = true;
    };
  }, [oauthProvidersProp?.github, oauthProvidersProp?.google, oauthProvidersProp?.githubPlacement]);

  useEffect(() => {
    if (emailAuthEnabledProp !== undefined) {
      setEmailAuthEnabled(emailAuthEnabledProp);
      return;
    }
    let cancelled = false;
    void fetchEmailAuthConfig()
      .then((res) => {
        if (!cancelled && res && typeof res.emailAuthEnabled === 'boolean') {
          setEmailAuthEnabled(res.emailAuthEnabled);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [emailAuthEnabledProp]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => {
      setResendCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  const handleOAuthProvider = async (provider: 'github' | 'google') => {
    let current = oauthProvidersRef.current;
    if (!oauthProvidersResolvedRef.current[provider] && oauthConfigPromiseRef.current) {
      current = await oauthConfigPromiseRef.current;
    }
    if (!mountedRef.current || !current[provider]) return;
    if (pendingPasskeyRef.current) cancelPendingPasskeyCeremony();
    const attempt = startAuthAttempt();
    if (!attempt) return;
    const params = new URLSearchParams({ reauth: '1', origin: window.location.origin });
    const rawDesktopCallback = new URLSearchParams(window.location.search).get(DESKTOP_SETUP_CALLBACK_QUERY_PARAM);
    const desktopCallback = parseDesktopSetupCallbackUrl(rawDesktopCallback)?.href;
    if (desktopCallback) {
      params.set(DESKTOP_SETUP_CALLBACK_QUERY_PARAM, desktopCallback);
    }
    try {
      onBeforeWebCompleteRef.current?.();
      window.location.href = `/api/auth/${provider}?${params}`;
    } finally {
      // Navigation owns the server-side ceremony. Releasing the local lock is
      // safe, while the generation claimed above still fences stale /me work.
      attempt.finish();
    }
  };
  const handleGithub = () => handleOAuthProvider('github');
  const handleGoogle = () => handleOAuthProvider('google');

  const handleChangeServerClick = async () => {
    // Server switching is not an authentication attempt (the App callback
    // performs the authority cleanup), but it shares the same local admission
    // boundary. This closes the same-render window where a native credential
    // write and Change Server could otherwise start concurrently.
    if (pendingPasskeyRef.current) cancelPendingPasskeyCeremony();
    if (authAttemptInFlightRef.current || !onChangeServer) return;
    authAttemptInFlightRef.current = true;
    setLoading(true);
    try {
      await onChangeServer();
    } finally {
      authAttemptInFlightRef.current = false;
      setLoading(false);
    }
  };

  const handleNativeAuthCallbackUrl = async (
    callbackUrl: string,
    targetServerUrl: string,
    attempt: LoginAuthAttempt,
  ) => {
    const parsed = new URL(callbackUrl);
    const cbError = parsed.searchParams.get('error');
    if (cbError) {
      if (cbError === AUTH_ERROR_CODES.ACCOUNT_PENDING) {
        setError(t('login.account_pending'));
      } else if (cbError === AUTH_ERROR_CODES.ACCOUNT_DISABLED) {
        setError(t('login.account_disabled'));
      } else {
        setError(t(classifyPasskeyError(cbError, 'login.passkey_error')));
      }
      return;
    }
    const nonce = parsed.searchParams.get('nonce');
    const key = parsed.searchParams.get('key');
    const userId = parsed.searchParams.get('userId');
    const keyId = parsed.searchParams.get('keyId');
    // Try nonce exchange first (secure path), fall back to legacy direct key
    let resolved = false;
    let nonceExchangeFailed = false;
    if (nonce) {
      try {
        const exchanged = await exchangeNonceWithRetry(targetServerUrl, nonce);
        if (!attempt.isCurrent()) return;
        await submitNativeCredentials({
          serverUrl: targetServerUrl,
          userId: exchanged.userId,
          apiKey: exchanged.apiKey,
          keyId: exchanged.keyId,
        });
        resolved = true;
      } catch {
        // Nonce exchange failed — fall through to legacy key path
        nonceExchangeFailed = true;
      }
    }
    if (!resolved && key && userId && keyId) {
      if (!attempt.isCurrent()) return;
      await submitNativeCredentials({
        serverUrl: targetServerUrl,
        userId,
        apiKey: key,
        keyId,
      });
      resolved = true;
    }
    if (!resolved) {
      setError(t(nonceExchangeFailed || !nonce ? 'login.nonce_exchange_failed' : 'login.passkey_error'));
    }
  };

  const coldCallbackOriginCheckedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isNative() || !serverUrl) return;
    const serverCheck = validateNativePasskeyServerUrl(serverUrl);
    if (!serverCheck.valid) return;
    const normalizedOrigin = new URL(serverUrl).origin;
    if (coldCallbackOriginCheckedRef.current === normalizedOrigin) return;
    coldCallbackOriginCheckedRef.current = normalizedOrigin;
    let cancelled = false;
    void (async () => {
      try {
        const AuthSession = (await import('../plugins/auth-session.js')).default;
        if (typeof AuthSession.consumePendingCallback !== 'function') return;
        const res = await AuthSession.consumePendingCallback({ host: 'auth' });
        const pending = res?.callback ?? null;
        if (cancelled || !pending?.url) return;
        if (pending.serverOrigin && pending.serverOrigin !== normalizedOrigin) {
          return;
        }
        const attempt = startAuthAttempt();
        if (!attempt) return;
        setLoading(true);
        setError(null);
        try {
          await handleNativeAuthCallbackUrl(pending.url, serverUrl, attempt);
        } catch (err: unknown) {
          if (!attempt.isCurrent()) return;
          if (!isNativeAuthSheetCancellation(err)) {
            setError(t(classifyPasskeyError(err, 'login.passkey_error')));
          }
        } finally {
          settleAuthAttempt(attempt);
        }
      } catch {
        // Cold-launch recovery is best-effort and unavailable on iOS/web.
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverUrl]);

  // Native: open ASWebAuthenticationSession → server page auto-triggers passkey →
  // redirect to imcodes://auth?key=...&userId=...&keyId=... → session auto-closes.
  // Works with ANY server domain — no hardcoding.
  const handleNativeAuth = async (action?: string) => {
    const serverCheck = validateNativePasskeyServerUrl(serverUrl);
    if (!serverCheck.valid) {
      setError(t(serverCheck.key));
      return;
    }
    const targetServerUrl = serverUrl!;
    const attempt = startAuthAttempt();
    if (!attempt) return;
    setLoading(true);
    setError(null);
    try {
      const AuthSession = (await import('../plugins/auth-session.js')).default;
      let url = `${targetServerUrl}/api/auth/passkey/native?callback=${encodeURIComponent('imcodes://auth')}&_t=${Date.now()}`;
      if (action) url += `&action=${action}`;
      const result = await AuthSession.start({ url, callbackScheme: 'imcodes', prefersEphemeral: false });
      if (!attempt.isCurrent()) return;
      await handleNativeAuthCallbackUrl(result.url, targetServerUrl, attempt);
    } catch (err: unknown) {
      if (!attempt.isCurrent()) return;
      if (!isNativeAuthSheetCancellation(err)) {
        setError(t(classifyPasskeyError(err, 'login.passkey_error')));
      }
    } finally {
      settleAuthAttempt(attempt);
    }
  };

  const handleDesktopPasskeyAuth = async (
    pcAuth: PcAppAuthBridge,
    action: 'login' | 'register',
  ) => {
    if (!pcAuth.startPasskeyAuth) return;
    const attempt = startAuthAttempt();
    if (!attempt) return;
    desktopPasskeyInFlightRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const res = await pcAuth.startPasskeyAuth(
        action === 'register'
          ? {
              action: 'register',
              displayName: displayName.trim(),
              ...(deviceName.trim() ? { deviceName: deviceName.trim() } : {}),
            }
          : { action: 'login' },
      );
      if (!attempt.isCurrent()) return;
      if (!res?.ok || !res.nonce) {
        const errCode = typeof res?.error === 'string' ? res.error : '';
        if (errCode === 'cancelled' || errCode.toLowerCase().includes('cancel')) {
          return;
        }
        if (errCode === AUTH_ERROR_CODES.ACCOUNT_PENDING) {
          setError(t('login.account_pending'));
        } else if (errCode === AUTH_ERROR_CODES.ACCOUNT_DISABLED) {
          setError(t('login.account_disabled'));
        } else if (errCode === 'wrong_passkey') {
          setError(t('login.passkey_not_found'));
        } else {
          setError(t(classifyPasskeyError(errCode, 'login.passkey_error')));
        }
        return;
      }
      await passkeyDesktopExchange(res.nonce);
      if (!attempt.isCurrent()) return;
      completeWebLogin();
    } catch (err: unknown) {
      if (!attempt.isCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes('cancel')) return;
      const { code, apiError } = extractAuthErrorDetails(err);
      if (
        code === AUTH_ERROR_CODES.ACCOUNT_PENDING
        || code === AUTH_ERROR_CODES.ACCOUNT_DISABLED
        || code === AUTH_ERROR_CODES.ENTERPRISE_MANAGED_AUTH
        || code === AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS
        || (apiError && (apiError.status >= 500 || apiError.status === 0))
      ) {
        setError(authErrorMessage(err));
      } else if (code === 'invalid_or_expired_nonce') {
        setError(t('login.nonce_exchange_failed'));
      } else {
        setError(t(classifyPasskeyError(err, 'login.passkey_error')));
      }
    } finally {
      desktopPasskeyInFlightRef.current = false;
      settleAuthAttempt(attempt);
    }
  };

  const handlePasskeyLogin = async () => {
    if (isNative()) return handleNativeAuth();
    const pcAuth = getPcAppAuthBridge();
    if (pcAuth) return handleDesktopPasskeyAuth(pcAuth, 'login');
    const supportError = checkBrowserWebAuthnSupport();
    if (supportError) {
      setError(t(supportError));
      return;
    }
    const attempt = startAuthAttempt();
    if (!attempt) return;
    setLoading(true);
    setError(null);
    clearPasskeySlowWatchdog(true);
    try {
      const beginRes = await passkeyLoginBegin();
      const { challengeId, ...options } = beginRes;
      if (!attempt.isCurrent()) return;
      pendingPasskeyRef.current = { attempt };
      setPasskeyPromptPending(true);
      startPasskeySlowWatchdog(attempt);
      const authResponse = await startAuthentication(options as never);
      if (!attempt.isCurrent()) return;
      if (pendingPasskeyRef.current?.attempt === attempt) pendingPasskeyRef.current = null;
      clearPasskeySlowWatchdog(true, attempt);
      setPasskeyPromptPending(false);
      await passkeyLoginComplete(challengeId, authResponse);
      if (!attempt.isCurrent()) return;
      completeWebLogin();
    } catch (err: unknown) {
      if (!attempt.isCurrent()) return;
      const { code } = extractAuthErrorDetails(err);
      if (code === AUTH_ERROR_CODES.ACCOUNT_PENDING) {
        setError(t('login.account_pending'));
      } else if (code === AUTH_ERROR_CODES.ACCOUNT_DISABLED) {
        setError(t('login.account_disabled'));
      } else {
        setError(t(classifyPasskeyError(err, 'login.passkey_error')));
      }
    } finally {
      if (pendingPasskeyRef.current?.attempt === attempt) pendingPasskeyRef.current = null;
      settleAuthAttempt(attempt);
    }
  };

  const handlePasskeyRegister = async () => {
    if (isNative()) return handleNativeAuth('register');
    if (!displayName.trim()) return;
    const pcAuth = getPcAppAuthBridge();
    if (pcAuth) return handleDesktopPasskeyAuth(pcAuth, 'register');
    const supportError = checkBrowserWebAuthnSupport();
    if (supportError) {
      setError(t(supportError));
      return;
    }
    const attempt = startAuthAttempt();
    if (!attempt) return;
    setLoading(true);
    setError(null);
    clearPasskeySlowWatchdog(true);
    try {
      const beginRes = await passkeyRegisterBegin(displayName.trim());
      const { challengeId, ...options } = beginRes;
      if (!attempt.isCurrent()) return;
      pendingPasskeyRef.current = { attempt };
      setPasskeyPromptPending(true);
      startPasskeySlowWatchdog(attempt);
      const regResponse = await startRegistration(options as never);
      if (!attempt.isCurrent()) return;
      if (pendingPasskeyRef.current?.attempt === attempt) pendingPasskeyRef.current = null;
      clearPasskeySlowWatchdog(true, attempt);
      setPasskeyPromptPending(false);
      await passkeyRegisterComplete(challengeId, regResponse, deviceName.trim() || undefined);
      if (!attempt.isCurrent()) return;
      completeWebLogin();
    } catch (err: unknown) {
      if (!attempt.isCurrent()) return;
      setError(t(classifyPasskeyError(err, 'login.passkey_error')));
    } finally {
      if (pendingPasskeyRef.current?.attempt === attempt) pendingPasskeyRef.current = null;
      settleAuthAttempt(attempt);
    }
  };

  const handlePasswordLogin = async () => {
    const rawUsername = usernameInputRef.current ? usernameInputRef.current.value : username;
    const trimmedUsername = rawUsername.trim();
    const resolvedPassword = passwordInputRef.current ? passwordInputRef.current.value : password;
    if (username !== rawUsername) setUsername(rawUsername);
    if (password !== resolvedPassword) setPassword(resolvedPassword);
    if (!trimmedUsername || !resolvedPassword) return;
    const attempt = startAuthAttempt();
    if (!attempt) return;
    setLoading(true);
    setError(null);
    try {
      const native = isNative();
      const res = await passwordLogin(trimmedUsername, resolvedPassword, native);
      if (!attempt.isCurrent()) return;
      if (!multiAccountIsolationActive) {
        persistRememberedCredentials(rememberPassword, trimmedUsername, resolvedPassword);
      }
      if (native && serverUrl && res.passwordMustChange && !res.apiKey && res.accessToken) {
        setPendingNativeAccessToken(res.accessToken);
        setPendingNativeCredentials(null);
        setMode('change_password');
      } else if (native && serverUrl && res.apiKey && res.userId && res.keyId) {
        setPendingNativeAccessToken(null);
        if (res.passwordMustChange) {
          setPendingNativeCredentials({ apiKey: res.apiKey, keyId: res.keyId, userId: res.userId });
          setMode('change_password');
        } else {
          setPendingNativeCredentials(null);
          await submitNativeCredentials({
            serverUrl,
            userId: res.userId,
            apiKey: res.apiKey,
            keyId: res.keyId,
            username: trimmedUsername || null,
          });
        }
      } else if (res.passwordMustChange) {
        setMode('change_password');
      } else {
        completeWebLogin({ markSessionNotStuck: true });
      }
    } catch (err: unknown) {
      if (!attempt.isCurrent()) return;
      setError(authErrorMessage(err));
    } finally {
      settleAuthAttempt(attempt);
    }
  };

  const handleSendEmailCode = async (purpose: typeof EMAIL_AUTH_PURPOSE.REGISTER | typeof EMAIL_AUTH_PURPOSE.PASSWORD_RESET) => {
    if (!isValidEmail(email)) {
      setError(t('login.invalid_email'));
      return;
    }
    setEmailSending(true);
    setError(null);
    setResetSuccessMsg(null);
    try {
      await sendEmailVerificationCode({
        email: email.trim(),
        purpose,
        lang: i18n?.language,
      });
      setResendCooldown(EMAIL_OTP_RESEND_COOLDOWN_SECONDS);
    } catch (err: unknown) {
      setError(authErrorMessage(err));
    } finally {
      setEmailSending(false);
    }
  };

  const handlePasswordRegister = async () => {
    if (!username.trim() || !password) return;
    if (emailAuthEnabled) {
      if (!email.trim()) {
        setError(t('login.email_required'));
        return;
      }
      if (!isValidEmail(email)) {
        setError(t('login.invalid_email'));
        return;
      }
      if (!isValidEmailOtp(emailCode)) {
        setError(t('login.email_code_required'));
        return;
      }
    }
    if (password !== confirmPassword) {
      setError(t('login.passwords_mismatch'));
      return;
    }
    const complexity = validatePasswordComplexity(password);
    if (!complexity.valid) {
      setError(t(`login.${complexity.errorKey}`));
      return;
    }
    const attempt = startAuthAttempt();
    if (!attempt) return;
    setLoading(true);
    setError(null);
    try {
      const native = isNative();
      const res = await passwordRegister(
        username.trim(),
        password,
        displayName.trim() || undefined,
        native,
        emailAuthEnabled ? email.trim() : undefined,
        emailAuthEnabled ? emailCode.trim() : undefined,
      );
      if (!attempt.isCurrent()) return;
      if (res.pending) {
        setMode('buttons');
        setError(t('login.account_pending'));
        return;
      }
      if (native && serverUrl && res.apiKey && res.userId && res.keyId) {
        await submitNativeCredentials({
          serverUrl,
          userId: res.userId,
          apiKey: res.apiKey,
          keyId: res.keyId,
          username: username.trim() || null,
          displayName: displayName.trim() || null,
        });
      } else {
        completeWebLogin({ markSessionNotStuck: true });
      }
    } catch (err: unknown) {
      if (!attempt.isCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(AUTH_ERROR_CODES.USERNAME_TAKEN)) {
        setError(t('login.username_taken'));
      } else if (msg.includes(AUTH_ERROR_CODES.REGISTRATION_DISABLED)) {
        setError(t('login.registration_disabled'));
      } else if (msg.includes(AUTH_ERROR_CODES.INVALID_USERNAME_FORMAT)) {
        setError(t('login.invalid_username_format'));
      } else if (msg.includes('password_missing_')) {
        const key = msg.match(/password_missing_\w+/)?.[0];
        setError(key ? t(`login.${key}`) : msg);
      } else {
        setError(authErrorMessage(err));
      }
    } finally {
      settleAuthAttempt(attempt);
    }
  };

  const handleResetPasswordWithEmail = async () => {
    if (!isValidEmail(email)) {
      setError(t('login.invalid_email'));
      return;
    }
    if (!isValidEmailOtp(emailCode)) {
      setError(t('login.email_code_required'));
      return;
    }
    if (!newPassword || newPassword !== confirmPassword) {
      setError(t('login.passwords_mismatch'));
      return;
    }
    const complexity = validatePasswordComplexity(newPassword);
    if (!complexity.valid) {
      setError(t(`login.${complexity.errorKey}`));
      return;
    }
    const attempt = startAuthAttempt();
    if (!attempt) return;
    setLoading(true);
    setError(null);
    setResetSuccessMsg(null);
    try {
      await passwordResetWithEmail(email.trim(), emailCode.trim(), newPassword);
      if (!attempt.isCurrent()) return;
      if (!multiAccountIsolationActive) {
        persistRememberedCredentials(rememberPassword, email.trim(), newPassword);
      }
      setUsername(email.trim());
      setPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setEmailCode('');
      setResetSuccessMsg(t('login.password_reset_success'));
      setMode('password');
    } catch (err: unknown) {
      if (!attempt.isCurrent()) return;
      setError(authErrorMessage(err));
    } finally {
      settleAuthAttempt(attempt);
    }
  };

  const handleChangePassword = async () => {
    if (!newPassword || newPassword !== confirmPassword) {
      setError(t('login.passwords_mismatch'));
      return;
    }
    const complexity = validatePasswordComplexity(newPassword);
    if (!complexity.valid) {
      setError(t(`login.${complexity.errorKey}`));
      return;
    }
    const attempt = startAuthAttempt();
    if (!attempt) return;
    setLoading(true);
    setError(null);
    try {
      const native = isNative();
      const res = await passwordChange(password, newPassword, {
        ...(native ? { native: true } : {}),
        ...(native && pendingNativeAccessToken ? { accessToken: pendingNativeAccessToken, expectedUserId: null } : {}),
        ...(native && !pendingNativeAccessToken && pendingNativeCredentials
          ? { accessToken: pendingNativeCredentials.apiKey, expectedUserId: pendingNativeCredentials.userId }
          : {}),
      });
      if (!attempt.isCurrent()) return;
      if (!multiAccountIsolationActive) {
        persistRememberedCredentials(rememberPassword, username.trim(), newPassword);
      }
      if (native && serverUrl) {
        const { apiFetch } = await import('../api.js');
        const resolvedApiKey = res?.apiKey ?? pendingNativeCredentials?.apiKey ?? null;
        const resolvedKeyId = res?.keyId ?? pendingNativeCredentials?.keyId ?? null;
        const resolvedUserId = res?.userId ?? pendingNativeCredentials?.userId ?? null;
        if (resolvedApiKey && resolvedKeyId && resolvedUserId) {
          setPendingNativeAccessToken(null);
          setPendingNativeCredentials(null);
          const me = await apiFetch<{ id: string; r2RelayEnabled?: boolean; httpFileRelayEnabled?: boolean }>('/api/auth/user/me', {
            bearerToken: resolvedApiKey,
            expectedUserId: resolvedUserId,
            skipAuthExpired: true,
          });
          if (!attempt.isCurrent()) return;
          await submitNativeCredentials({
            serverUrl,
            userId: me.id,
            apiKey: resolvedApiKey,
            keyId: resolvedKeyId,
            username: username.trim() || null,
            r2RelayEnabled: me.r2RelayEnabled === true,
            httpFileRelayEnabled: me.httpFileRelayEnabled !== false,
          });
          return;
        }
        // Fallback when key was already stored during login (standalone legacy path)
        const { getAuthKey, getAuthKeyId } = await import('../biometric-auth.js');
        const key = await getAuthKey(serverUrl);
        if (key) {
          const me = await apiFetch<{ id: string; r2RelayEnabled?: boolean; httpFileRelayEnabled?: boolean }>('/api/auth/user/me', {
            bearerToken: key,
            expectedUserId: null,
            skipAuthExpired: true,
          });
          if (!attempt.isCurrent()) return;
          const fallbackKeyId = await getAuthKeyId(serverUrl);
          if (onCommitNativeLogin && fallbackKeyId) {
            await onCommitNativeLogin({
              serverUrl,
              userId: me.id,
              apiKey: key,
              keyId: fallbackKeyId,
              username: username.trim() || null,
              r2RelayEnabled: me.r2RelayEnabled === true,
              httpFileRelayEnabled: me.httpFileRelayEnabled !== false,
            }, activeLoginAttemptRef.current ?? undefined);
          } else {
            const { setServerHttpFileRelayEnabled } = await import('../r2-relay-preference.js');
            setServerHttpFileRelayEnabled(me.httpFileRelayEnabled !== false);
            onLoginSuccess?.(me.id, serverUrl, me.r2RelayEnabled === true);
          }
          return;
        }
      }
      completeWebLogin();
    } catch (err: unknown) {
      if (!attempt.isCurrent()) return;
      setError(authErrorMessage(err, { mapOldPasswordError: true }));
    } finally {
      settleAuthAttempt(attempt);
    }
  };

  return (
    <div class="login-page">
      <div class="login-card">
        <div class="login-card-toolbar">
          <LanguageSwitcher />
        </div>
        <div class="login-brand">
          <div class="login-brand-logo-wrap">
            <svg
              class="login-brand-pro-crown"
              viewBox="0 0 32 22"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <path
                d="M5.5 16.5L3.2 7l6.8 4.4L16 3.8l6 7.6L28.8 7l-2.3 9.5H5.5Z"
                fill="#f5c451"
                stroke="#fde68a"
                stroke-width="1.2"
                stroke-linejoin="round"
              />
              <rect x="6" y="17.8" width="20" height="2.4" rx="1.2" fill="#fbbf24" />
              <circle cx="3.2" cy="6.4" r="1.3" fill="#fef3c7" />
              <circle cx="16" cy="3.1" r="1.6" fill="#fef3c7" />
              <circle cx="28.8" cy="6.4" r="1.3" fill="#fef3c7" />
            </svg>
            <img
              class="login-brand-logo"
              src="/imcodes-brand-logo.png"
              alt=""
              aria-hidden="true"
              draggable={false}
            />
          </div>
          <h1>IM.codes</h1>
          <p class="login-subtitle">
            {addAccountMode ? t('account.add_account_subtitle') : t('login.subtitle')}
          </p>
        </div>

        {addAccountMode && onCancelAddAccount && (
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
            <button
              type="button"
              class="btn btn-ghost"
              data-testid="add-account-cancel-btn"
              onClick={onCancelAddAccount}
              disabled={loading}
              style={{ fontSize: 13 }}
            >
              {t('common.cancel')}
            </button>
          </div>
        )}

        {!addAccountMode && savedAccounts.length > 0 && onQuickSwitchAccount && (
          <div style={{ marginBottom: 16, padding: 10, borderRadius: 8, background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.045))', border: '1px solid var(--light-border, rgba(255, 255, 255, 0.12))' }}>
            <div style={{ fontSize: 12, color: 'var(--light-text-muted, #94a3b8)', marginBottom: 8 }}>{t('account.saved_accounts_signin')}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {savedAccounts.map((acc) => (
                <button
                  key={acc.userId}
                  type="button"
                  class="btn btn-secondary"
                  data-testid={`quick-switch-${acc.userId}`}
                  disabled={loading}
                  onClick={() => { void onQuickSwitchAccount(acc.userId); }}
                  style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 13 }}
                >
                  <span>{acc.displayName?.trim() || acc.username?.trim() || acc.userId}</span>
                  {acc.enterprise?.enterpriseName && (
                    <span style={{ fontSize: 11, color: 'var(--light-text-muted, #94a3b8)' }}>{acc.enterprise.enterpriseName}</span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {(error || quickSwitchError) && (
          <div role="alert" style={{ color: 'var(--light-danger, #f87171)', marginBottom: 16, textAlign: 'center', fontSize: 14 }}>
            {error || quickSwitchError}
          </div>
        )}
        {passkeySlowNotice && (
          <div
            role="status"
            data-testid="passkey-slow-prompt-notice"
            style={{ color: 'var(--light-warn, #fbbf24)', marginBottom: 16, textAlign: 'center', fontSize: 13, lineHeight: 1.5 }}
          >
            <div>{passkeySlowNotice}</div>
            {passkeyPromptPending && (
              <button
                type="button"
                class="btn btn-ghost"
                data-testid="passkey-cancel-pending"
                style={{ marginTop: 8, fontSize: 13, padding: '6px 12px', textDecoration: 'underline' }}
                onClick={() => cancelPendingPasskeyCeremony({ nextMode: mode === 'register' ? 'buttons' : 'password' })}
              >
                {mode === 'register' ? t('common.cancel') : t('login.password_signin')}
              </button>
            )}
          </div>
        )}
        {resetSuccessMsg && (
          <div style={{ color: 'var(--light-success, #4ade80)', marginBottom: 16, textAlign: 'center', fontSize: 14 }}>
            {resetSuccessMsg}
          </div>
        )}

        {mode === 'buttons' && (
          <>
            {webPasskeyUnavailableReason && (
              <div
                role="status"
                data-testid="passkey-unavailable-notice"
                style={{
                  color: 'var(--light-warn, #fbbf24)',
                  background: 'var(--light-bg-muted, rgba(251, 191, 36, 0.08))',
                  border: '1px solid var(--light-warn, rgba(251, 191, 36, 0.25))',
                  borderRadius: 8,
                  padding: '10px 12px',
                  marginBottom: 14,
                  fontSize: 13,
                  lineHeight: 1.5,
                  textAlign: 'center',
                }}
              >
                {t(webPasskeyUnavailableReason)}
              </div>
            )}

            {passkeySupported && (
              <>
                <button
                  class="btn btn-primary"
                  style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10 }}
                  onClick={handlePasskeyLogin}
                  disabled={loading}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M12 2C9.24 2 7 4.24 7 7c0 2.08 1.26 3.86 3.08 4.63L9 22h6l-1.08-10.37C15.74 10.86 17 9.08 17 7c0-2.76-2.24-5-5-5z"/>
                    <circle cx="12" cy="7" r="2"/>
                  </svg>
                  {loading ? t('common.loading') : t('login.passkey_signin')}
                </button>

                <button
                  class="btn btn-secondary"
                  style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 16 }}
                  onClick={() => {
                    if (pendingPasskeyRef.current) cancelPendingPasskeyCeremony();
                    setMode('register');
                    setError(null);
                  }}
                  disabled={loading && !passkeyPromptPending}
                >
                  {t('login.passkey_create')}
                </button>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
                  <div style={{ flex: 1, height: 1, background: 'var(--light-border, #334155)' }} />
                  <span style={{ color: 'var(--light-text-muted, #64748b)', fontSize: 12 }}>{t('login.or')}</span>
                  <div style={{ flex: 1, height: 1, background: 'var(--light-border, #334155)' }} />
                </div>
              </>
            )}

            {!isNative() && showGithub && oauthProviders.github && oauthProviders.githubPlacement !== 'bottom' && (
              <button
                class="btn btn-ghost"
                style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10 }}
                onClick={handleGithub}
                disabled={!oauthProvidersResolved.github || (loading && !passkeyPromptPending)}
              >
                {renderGithubIcon()}
                {t('login.github_signin')}
              </button>
            )}

            {!isNative() && showGithub && oauthProviders.google && (
              <button
                class="btn btn-ghost"
                style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10 }}
                onClick={handleGoogle}
                disabled={!oauthProvidersResolved.google || (loading && !passkeyPromptPending)}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
                  <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"/>
                  <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"/>
                  <path fill="#FBBC05" d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"/>
                  <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"/>
                </svg>
                {t('login.google_signin')}
              </button>
            )}

            <button
              type="button"
              class="btn btn-secondary"
              data-testid="login-qr-btn"
              style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10 }}
              onClick={() => {
                if (pendingPasskeyRef.current) {
                  cancelPendingPasskeyCeremony({ nextMode: 'qr' });
                } else {
                  setMode('qr');
                  setError(null);
                }
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <path d="M14 14h3v3h-3zM19 14h2v2h-2zM14 19h2v2h-2zM18 18h3v3h-3z" />
              </svg>
              {t('login.qr_signin')}
            </button>

            {renderLoginAuthExtension('buttons')}

            <button
              class="btn btn-ghost"
              style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}
              onClick={() => {
                if (pendingPasskeyRef.current) {
                  cancelPendingPasskeyCeremony({ nextMode: 'password' });
                } else {
                  setMode('password');
                  setError(null);
                }
              }}
            >
              {t('login.password_signin')}
            </button>

            {!isNative() && showGithub && oauthProviders.github && oauthProviders.githubPlacement === 'bottom' && (
              <div class="login-github-bottom-row">
                <button
                  type="button"
                  class="btn btn-ghost login-github-bottom-btn"
                  data-testid="login-github-bottom-btn"
                  aria-label={t('login.github_signin')}
                  title={t('login.github_signin')}
                  onClick={handleGithub}
                  disabled={!oauthProvidersResolved.github || (loading && !passkeyPromptPending)}
                >
                  {renderGithubIcon()}
                </button>
              </div>
            )}
          </>
        )}

        {mode === 'qr' && (() => {
          const qrMatrix = qrSession ? buildQrMatrixPath(qrSession.qrUrl, 3) : null;
          const mins = Math.floor(qrRemainingSec / 60);
          const secs = qrRemainingSec % 60;
          const countdownText = `${mins}:${secs.toString().padStart(2, '0')}`;
          return (
            <div data-testid="login-qr-panel" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--light-text, #f8fafc)', textAlign: 'center' }}>
                {t('login.qr_title')}
              </div>
              <p style={{ color: 'var(--light-text-muted, #94a3b8)', fontSize: 13, textAlign: 'center', margin: 0, lineHeight: 1.5 }}>
                {t('login.qr_hint')}
              </p>

              <div
                style={{
                  position: 'relative',
                  width: 204,
                  height: 204,
                  borderRadius: 12,
                  background: '#ffffff',
                  padding: 10,
                  boxSizing: 'border-box',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
                }}
              >
                {qrLoading && (
                  <div style={{ color: '#475569', fontSize: 13 }}>{t('common.loading')}</div>
                )}
                {!qrLoading && qrMatrix && (
                  <svg
                    data-testid="login-qr-svg"
                    data-qr-value={qrSession?.qrUrl ?? ''}
                    viewBox={`0 0 ${qrMatrix.size} ${qrMatrix.size}`}
                    width="184"
                    height="184"
                    role="img"
                    aria-label={t('login.qr_title')}
                    style={{ display: 'block', opacity: qrExpired ? 0.2 : 1 }}
                  >
                    <rect width={qrMatrix.size} height={qrMatrix.size} fill="#ffffff" />
                    <path d={qrMatrix.path} fill="#0f172a" />
                  </svg>
                )}
                {!qrLoading && qrExpired && !qrConfirming && (
                  <div
                    data-testid="login-qr-expired"
                    style={{
                      position: 'absolute',
                      inset: 0,
                      borderRadius: 12,
                      background: 'rgba(15, 23, 42, 0.82)',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      padding: 12,
                      textAlign: 'center',
                    }}
                  >
                    <span style={{ color: '#f8fafc', fontSize: 13, fontWeight: 500 }}>
                      {t('login.qr_expired')}
                    </span>
                    <button
                      type="button"
                      class="btn btn-primary"
                      data-testid="login-qr-refresh-btn"
                      style={{ width: 'auto', padding: '6px 14px', fontSize: 13 }}
                      onClick={() => setQrRefreshSeq((n) => n + 1)}
                    >
                      {t('login.qr_refresh')}
                    </button>
                  </div>
                )}
              </div>

              {qrConfirming ? (
                <div data-testid="login-qr-confirming" style={{ color: 'var(--light-success, #4ade80)', fontSize: 13, fontWeight: 500 }}>
                  {t('login.qr_confirming')}
                </div>
              ) : qrSession && !qrExpired && !qrLoading ? (
                <div data-testid="login-qr-countdown" style={{ color: 'var(--light-text-muted, #94a3b8)', fontSize: 12 }}>
                  {t('login.qr_expires_in', { time: countdownText })}
                </div>
              ) : null}

              {!qrExpired && !qrLoading && !qrConfirming && qrSession && (
                <button
                  type="button"
                  class="btn btn-ghost"
                  data-testid="login-qr-refresh-btn"
                  style={{ fontSize: 13 }}
                  onClick={() => setQrRefreshSeq((n) => n + 1)}
                >
                  {t('login.qr_refresh')}
                </button>
              )}

              <button
                type="button"
                class="btn btn-ghost"
                data-testid="login-qr-back-btn"
                onClick={() => {
                  setMode('buttons');
                  setError(null);
                }}
              >
                {t('login.qr_back')}
              </button>
            </div>
          );
        })()}

        {mode === 'password' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handlePasswordLogin();
            }}
          >
            <input
              ref={usernameInputRef}
              class="input"
              style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
              type="text"
              autoComplete="username"
              placeholder={emailAuthEnabled ? t('login.username_or_email_placeholder') : t('login.username_placeholder')}
              value={username}
              onInput={(e) => {
                userEditedCredentialsRef.current = true;
                setUsername((e.target as HTMLInputElement).value);
              }}
              onChange={(e) => {
                userEditedCredentialsRef.current = true;
                setUsername((e.target as HTMLInputElement).value);
              }}
              autoFocus
            />
            <input
              ref={passwordInputRef}
              class="input"
              style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
              type="password"
              autoComplete="current-password"
              placeholder={t('login.password_placeholder')}
              value={password}
              onInput={(e) => {
                userEditedCredentialsRef.current = true;
                setPassword((e.target as HTMLInputElement).value);
              }}
              onChange={(e) => {
                userEditedCredentialsRef.current = true;
                setPassword((e.target as HTMLInputElement).value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handlePasswordLogin();
                }
              }}
            />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 16 }}>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  color: 'var(--light-text-muted, #94a3b8)',
                  fontSize: 13,
                  cursor: 'pointer',
                  userSelect: 'none',
                }}
              >
                <input
                  type="checkbox"
                  checked={rememberPassword}
                  onChange={(e) => {
                    const next = (e.target as HTMLInputElement).checked;
                    setRememberPassword(next);
                    if (!multiAccountIsolationActive) {
                      // Persist the toggle immediately so unchecking wipes saved
                      // creds even if the user never completes a login attempt.
                      persistRememberedCredentials(next, username.trim(), password);
                    }
                  }}
                  style={{ cursor: 'pointer' }}
                />
                {t('login.remember_password')}
              </label>
              {emailAuthEnabled && (
                <button
                  type="button"
                  style={{ background: 'none', border: 'none', color: 'var(--light-info, #60a5fa)', fontSize: 13, cursor: 'pointer', padding: 0 }}
                  onClick={() => {
                    setMode('forgot_password');
                    setError(null);
                    setResetSuccessMsg(null);
                    setEmailCode('');
                    setNewPassword('');
                    setConfirmPassword('');
                  }}
                  disabled={loading}
                >
                  {t('login.forgot_password')}
                </button>
              )}
            </div>
            <button
              type="submit"
              class="btn btn-primary"
              style={{ width: '100%', marginBottom: 10 }}
              onClick={(e) => {
                e.preventDefault();
                void handlePasswordLogin();
              }}
              disabled={loading}
            >
              {loading ? t('common.loading') : t('login.signin')}
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              data-testid="login-qr-btn"
              style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10 }}
              onClick={() => {
                if (pendingPasskeyRef.current) {
                  cancelPendingPasskeyCeremony({ nextMode: 'qr' });
                } else {
                  setMode('qr');
                  setError(null);
                }
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <path d="M14 14h3v3h-3zM19 14h2v2h-2zM14 19h2v2h-2zM18 18h3v3h-3z" />
              </svg>
              {t('login.qr_signin')}
            </button>

            <button
              type="button"
              class="btn btn-ghost"
              style={{ width: '100%', marginBottom: 10 }}
              onClick={() => {
                setMode('password_register');
                setError(null);
                setResetSuccessMsg(null);
                setPassword('');
                setConfirmPassword('');
                setEmailCode('');
              }}
              disabled={loading}
            >
              {t('login.password_register')}
            </button>

            <button
              type="button"
              class="btn btn-ghost"
              style={{ width: '100%' }}
              onClick={() => { setMode('buttons'); setError(null); setResetSuccessMsg(null); }}
              disabled={loading}
            >
              {t('common.cancel')}
            </button>
          </form>
        )}

        {mode === 'password_register' && (
          <>
            <p style={{ color: 'var(--light-text-muted, #94a3b8)', fontSize: 13, marginBottom: 16 }}>
              {emailAuthEnabled ? t('login.password_register_email_hint') : t('login.password_register_hint')}
            </p>
            <input
              class="input"
              style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
              type="text"
              placeholder={t('login.display_name_placeholder')}
              value={displayName}
              onInput={(e) => setDisplayName((e.target as HTMLInputElement).value)}
              maxLength={100}
              autoFocus
            />
            <input
              class="input"
              style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
              type="text"
              placeholder={t('login.username_placeholder')}
              value={username}
              onInput={(e) => setUsername((e.target as HTMLInputElement).value)}
              maxLength={32}
            />
            {emailAuthEnabled && (
              <>
                <input
                  class="input"
                  style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
                  type="email"
                  placeholder={t('login.email_placeholder')}
                  value={email}
                  onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
                />
                <div class="login-inline-row">
                  <input
                    class="input"
                    style={{ flex: 1, minWidth: 0, boxSizing: 'border-box' }}
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    placeholder={t('login.email_code_placeholder')}
                    value={emailCode}
                    onInput={(e) => setEmailCode((e.target as HTMLInputElement).value)}
                  />
                  <button
                    type="button"
                    class="btn btn-secondary"
                    style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                    onClick={() => handleSendEmailCode(EMAIL_AUTH_PURPOSE.REGISTER)}
                    disabled={emailSending || resendCooldown > 0 || !email.trim()}
                  >
                    {resendCooldown > 0 ? t('login.resend_email_code', { seconds: resendCooldown }) : t('login.send_email_code')}
                  </button>
                </div>
              </>
            )}
            <input
              class="input"
              style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
              type="password"
              placeholder={t('login.password_placeholder')}
              value={password}
              onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
            />
            <input
              class="input"
              style={{ width: '100%', marginBottom: 16, boxSizing: 'border-box' }}
              type="password"
              placeholder={t('login.confirm_password_placeholder')}
              value={confirmPassword}
              onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === 'Enter' && handlePasswordRegister()}
            />
            <button
              class="btn btn-primary"
              style={{ width: '100%', marginBottom: 10 }}
              onClick={handlePasswordRegister}
              disabled={
                loading
                || !username.trim()
                || !password
                || !confirmPassword
                || (emailAuthEnabled && (!email.trim() || !isValidEmailOtp(emailCode)))
              }
            >
              {loading ? t('common.loading') : t('login.password_register_btn')}
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              data-testid="login-qr-btn"
              style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10 }}
              onClick={() => {
                if (pendingPasskeyRef.current) {
                  cancelPendingPasskeyCeremony({ nextMode: 'qr' });
                } else {
                  setMode('qr');
                  setError(null);
                }
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <path d="M14 14h3v3h-3zM19 14h2v2h-2zM14 19h2v2h-2zM18 18h3v3h-3z" />
              </svg>
              {t('login.qr_signin')}
            </button>

            <button
              class="btn btn-ghost"
              style={{ width: '100%' }}
              onClick={() => { setMode('password'); setError(null); }}
              disabled={loading}
            >
              {t('common.cancel')}
            </button>
          </>
        )}

        {mode === 'forgot_password' && (
          <>
            <p style={{ color: 'var(--light-text-muted, #94a3b8)', fontSize: 13, marginBottom: 16 }}>
              {t('login.forgot_password_hint')}
            </p>
            <input
              class="input"
              style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
              type="email"
              placeholder={t('login.email_placeholder')}
              value={email}
              onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
              autoFocus
            />
            <div class="login-inline-row">
              <input
                class="input"
                style={{ flex: 1, minWidth: 0, boxSizing: 'border-box' }}
                type="text"
                inputMode="numeric"
                maxLength={6}
                placeholder={t('login.email_code_placeholder')}
                value={emailCode}
                onInput={(e) => setEmailCode((e.target as HTMLInputElement).value)}
              />
              <button
                type="button"
                class="btn btn-secondary"
                style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                onClick={() => handleSendEmailCode(EMAIL_AUTH_PURPOSE.PASSWORD_RESET)}
                disabled={emailSending || resendCooldown > 0 || !email.trim()}
              >
                {resendCooldown > 0 ? t('login.resend_email_code', { seconds: resendCooldown }) : t('login.send_email_code')}
              </button>
            </div>
            <input
              class="input"
              style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
              type="password"
              placeholder={t('login.new_password_placeholder')}
              value={newPassword}
              onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
            />
            <input
              class="input"
              style={{ width: '100%', marginBottom: 16, boxSizing: 'border-box' }}
              type="password"
              placeholder={t('login.confirm_password_placeholder')}
              value={confirmPassword}
              onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === 'Enter' && handleResetPasswordWithEmail()}
            />
            <button
              class="btn btn-primary"
              style={{ width: '100%', marginBottom: 10 }}
              onClick={handleResetPasswordWithEmail}
              disabled={loading || !email.trim() || !isValidEmailOtp(emailCode) || !newPassword || !confirmPassword}
            >
              {loading ? t('common.loading') : t('login.reset_password_btn')}
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              data-testid="login-qr-btn"
              style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10 }}
              onClick={() => {
                if (pendingPasskeyRef.current) {
                  cancelPendingPasskeyCeremony({ nextMode: 'qr' });
                } else {
                  setMode('qr');
                  setError(null);
                }
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <path d="M14 14h3v3h-3zM19 14h2v2h-2zM14 19h2v2h-2zM18 18h3v3h-3z" />
              </svg>
              {t('login.qr_signin')}
            </button>

            <button
              class="btn btn-ghost"
              style={{ width: '100%' }}
              onClick={() => { setMode('password'); setError(null); }}
              disabled={loading}
            >
              {t('common.cancel')}
            </button>
          </>
        )}

        {mode === 'change_password' && (
          <>
            <p style={{ color: 'var(--light-warn, #f59e0b)', fontSize: 14, marginBottom: 16, textAlign: 'center' }}>
              {t('login.must_change_password')}
            </p>
            <input
              class="input"
              style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
              type="password"
              placeholder={t('login.new_password_placeholder')}
              value={newPassword}
              onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
              autoFocus
            />
            <input
              class="input"
              style={{ width: '100%', marginBottom: 16, boxSizing: 'border-box' }}
              type="password"
              placeholder={t('login.confirm_password_placeholder')}
              value={confirmPassword}
              onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === 'Enter' && handleChangePassword()}
            />
            <button
              class="btn btn-primary"
              style={{ width: '100%' }}
              onClick={handleChangePassword}
              disabled={loading || !newPassword || newPassword !== confirmPassword}
            >
              {loading ? t('common.loading') : t('login.change_password_btn')}
            </button>
          </>
        )}

        {mode === 'register' && (
          <>
            <p style={{ color: 'var(--light-text-muted, #94a3b8)', fontSize: 14, marginBottom: 16 }}>
              {t('login.passkey_register_hint')}
            </p>
            <input
              class="input"
              style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
              type="text"
              placeholder={t('login.display_name_placeholder')}
              value={displayName}
              onInput={(e) => setDisplayName((e.target as HTMLInputElement).value)}
              maxLength={100}
              autoFocus
            />
            <input
              class="input"
              style={{ width: '100%', marginBottom: 16, boxSizing: 'border-box' }}
              type="text"
              placeholder={t('login.device_name_placeholder')}
              value={deviceName}
              onInput={(e) => setDeviceName((e.target as HTMLInputElement).value)}
              maxLength={100}
            />
            <button
              class="btn btn-primary"
              style={{ width: '100%', marginBottom: 10 }}
              onClick={handlePasskeyRegister}
              disabled={loading || !displayName.trim()}
            >
              {loading ? t('common.loading') : t('login.passkey_register_btn')}
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              data-testid="login-qr-btn"
              style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10 }}
              onClick={() => {
                if (pendingPasskeyRef.current) {
                  cancelPendingPasskeyCeremony({ nextMode: 'qr' });
                } else {
                  setMode('qr');
                  setError(null);
                }
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <path d="M14 14h3v3h-3zM19 14h2v2h-2zM14 19h2v2h-2zM18 18h3v3h-3z" />
              </svg>
              {t('login.qr_signin')}
            </button>

            <button
              class="btn btn-ghost"
              style={{ width: '100%' }}
              onClick={() => {
                if (pendingPasskeyRef.current) {
                  cancelPendingPasskeyCeremony({ nextMode: 'buttons' });
                } else {
                  setMode('buttons');
                  setError(null);
                }
              }}
              disabled={loading && !passkeyPromptPending}
            >
              {t('common.cancel')}
            </button>
          </>
        )}
        {mode !== 'buttons' && renderLoginAuthExtension('panel')}
      {onChangeServer && (
        <div style={{ marginTop: 20, textAlign: 'center' }}>
          <span style={{ fontSize: 12, color: 'var(--light-text-muted, #475569)' }}>
            {serverUrl}&nbsp;
          </span>
          <button
            style={{ background: 'none', border: 'none', color: 'var(--light-text-muted, #64748b)', fontSize: 12, cursor: 'pointer', textDecoration: 'underline', padding: 0 }}
            onClick={handleChangeServerClick}
            disabled={loading && !passkeyPromptPending}
          >
            {t('serverSetup.changeServer')}
          </button>
        </div>
      )}
        <div style={{ textAlign: 'center', marginTop: 20 }}>
          <a
            href="https://im.codes/privacy.html"
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: 'var(--light-text-muted, #64748b)', fontSize: 12, textDecoration: 'none', marginRight: 16 }}
          >
            {t('settings.privacy_policy')}
          </a>
          <a
            href="https://im.codes/terms.html"
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: 'var(--light-text-muted, #64748b)', fontSize: 12, textDecoration: 'none' }}
          >
            {t('settings.terms_of_service')}
          </a>
        </div>
      </div>
    </div>
  );
}
