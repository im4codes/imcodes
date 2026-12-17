/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const startAuthenticationMock = vi.fn();
const startRegistrationMock = vi.fn();
const cancelCeremonyMock = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthenticationMock(...args),
  startRegistration: (...args: unknown[]) => startRegistrationMock(...args),
  WebAuthnAbortService: { cancelCeremony: (...args: unknown[]) => cancelCeremonyMock(...args) },
}));

const nativeState = vi.hoisted(() => ({ value: true }));
const {
  authSessionStartMock,
  configureApiKeyMock,
  exchangeNonceWithRetryMock,
  storeAuthKeyMock,
  storeAuthKeyIdMock,
} = vi.hoisted(() => ({
  authSessionStartMock: vi.fn(),
  configureApiKeyMock: vi.fn(),
  exchangeNonceWithRetryMock: vi.fn(),
  storeAuthKeyMock: vi.fn(),
  storeAuthKeyIdMock: vi.fn(),
}));

const {
  passkeyLoginBeginMock,
  passkeyLoginCompleteMock,
  passkeyRegisterBeginMock,
  passkeyRegisterCompleteMock,
  passwordLoginMock,
  passwordChangeMock,
  passwordRegisterMock,
} = vi.hoisted(() => ({
  passkeyLoginBeginMock: vi.fn(),
  passkeyLoginCompleteMock: vi.fn(),
  passkeyRegisterBeginMock: vi.fn(),
  passkeyRegisterCompleteMock: vi.fn(),
  passwordLoginMock: vi.fn(),
  passwordChangeMock: vi.fn(),
  passwordRegisterMock: vi.fn(),
}));
const ApiErrorMock = vi.hoisted(() => class ApiErrorMock extends Error {
  code: string | null;
  constructor(public status: number, public body: string) {
    super(`API ${status}`);
    this.code = (() => { try { return (JSON.parse(body) as { error?: string }).error ?? null; } catch { return null; } })();
  }
});

vi.mock('../../src/api.js', () => ({
  apiFetch: vi.fn().mockResolvedValue({ emailAuthEnabled: false }),
  configureApiKey: (...args: unknown[]) => configureApiKeyMock(...args),
  exchangeNonceWithRetry: (...args: unknown[]) => exchangeNonceWithRetryMock(...args),
  passkeyLoginBegin: (...args: unknown[]) => passkeyLoginBeginMock(...args),
  passkeyLoginComplete: (...args: unknown[]) => passkeyLoginCompleteMock(...args),
  passkeyRegisterBegin: (...args: unknown[]) => passkeyRegisterBeginMock(...args),
  passkeyRegisterComplete: (...args: unknown[]) => passkeyRegisterCompleteMock(...args),
  passwordLogin: (...args: unknown[]) => passwordLoginMock(...args),
  passwordChange: (...args: unknown[]) => passwordChangeMock(...args),
  passwordRegister: (...args: unknown[]) => passwordRegisterMock(...args),
  ApiError: ApiErrorMock,
}));

vi.mock('../../src/native.js', () => ({
  isNative: () => nativeState.value,
}));

vi.mock('../../src/plugins/auth-session.js', () => ({
  default: { start: (...args: unknown[]) => authSessionStartMock(...args) },
}));

vi.mock('../../src/biometric-auth.js', () => ({
  storeAuthKey: (...args: unknown[]) => storeAuthKeyMock(...args),
  storeAuthKeyId: (...args: unknown[]) => storeAuthKeyIdMock(...args),
}));

import { LoginPage } from '../../src/pages/LoginPage.js';

describe('LoginPage native auth nonce exchange', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeState.value = true;
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    cleanup();
  });

  it('exchanges a callback nonce before storing the native auth key', async () => {
    authSessionStartMock.mockResolvedValue({ url: 'imcodes://auth?nonce=nonce-123' });
    exchangeNonceWithRetryMock.mockResolvedValue({ apiKey: 'api-key-1', userId: 'user-1', keyId: 'key-1' });
    const onLoginSuccess = vi.fn();

    render(<LoginPage serverUrl="https://app.im.codes" onLoginSuccess={onLoginSuccess} />);

    fireEvent.click(await screen.findByRole('button', { name: 'login.passkey_signin' }));

    await waitFor(() => {
      expect(exchangeNonceWithRetryMock).toHaveBeenCalledWith('https://app.im.codes', 'nonce-123');
      expect(storeAuthKeyMock).toHaveBeenCalledWith('api-key-1', 'https://app.im.codes');
      expect(configureApiKeyMock).toHaveBeenCalledWith('api-key-1');
      expect(storeAuthKeyIdMock).toHaveBeenCalledWith('key-1', 'https://app.im.codes');
      expect(onLoginSuccess).toHaveBeenCalledWith('user-1', 'https://app.im.codes');
    });
  });

  it('falls back to the legacy key callback when nonce is absent', async () => {
    authSessionStartMock.mockResolvedValue({ url: 'imcodes://auth?key=legacy-key&userId=user-2&keyId=key-2' });
    const onLoginSuccess = vi.fn();

    render(<LoginPage serverUrl="https://app.im.codes" onLoginSuccess={onLoginSuccess} />);
    fireEvent.click(await screen.findByRole('button', { name: 'login.passkey_signin' }));

    await waitFor(() => {
      expect(exchangeNonceWithRetryMock).not.toHaveBeenCalled();
      expect(storeAuthKeyMock).toHaveBeenCalledWith('legacy-key', 'https://app.im.codes');
      expect(configureApiKeyMock).toHaveBeenCalledWith('legacy-key');
      expect(storeAuthKeyIdMock).toHaveBeenCalledWith('key-2', 'https://app.im.codes');
      expect(onLoginSuccess).toHaveBeenCalledWith('user-2', 'https://app.im.codes');
    });
  });

  it('drops an in-flight native login before any credential write when its parent generation expires', async () => {
    authSessionStartMock.mockResolvedValue({ url: 'imcodes://auth?nonce=nonce-stale' });
    let resolveExchange!: (value: { apiKey: string; userId: string; keyId: string }) => void;
    exchangeNonceWithRetryMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveExchange = resolve;
    }));
    let current = true;
    const finish = vi.fn();
    const onLoginSuccess = vi.fn();

    render(
      <LoginPage
        serverUrl="https://app.im.codes"
        beginAuthAttempt={() => ({ isCurrent: () => current, finish })}
        onLoginSuccess={onLoginSuccess}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'login.passkey_signin' }));
    await waitFor(() => {
      expect(exchangeNonceWithRetryMock).toHaveBeenCalledWith('https://app.im.codes', 'nonce-stale');
    });

    current = false;
    resolveExchange({ apiKey: 'must-not-store', userId: 'stale-user', keyId: 'stale-key' });

    await waitFor(() => expect(finish).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'common.loading' })).toBeNull();
    expect(screen.getByRole('button', { name: 'login.passkey_signin' }).hasAttribute('disabled')).toBe(false);
    expect(storeAuthKeyMock).not.toHaveBeenCalled();
    expect(configureApiKeyMock).not.toHaveBeenCalled();
    expect(storeAuthKeyIdMock).not.toHaveBeenCalled();
    expect(onLoginSuccess).not.toHaveBeenCalled();
  });

  it('shows a connection failure message when nonce exchange fails', async () => {
    authSessionStartMock.mockResolvedValue({ url: 'imcodes://auth?nonce=nonce-123' });
    exchangeNonceWithRetryMock.mockRejectedValue(new Error('network down'));

    render(<LoginPage serverUrl="https://app.im.codes" onLoginSuccess={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'login.passkey_signin' }));

    expect(await screen.findByText('login.nonce_exchange_failed')).toBeDefined();
    expect(authSessionStartMock).toHaveBeenCalledWith(expect.objectContaining({
      callbackScheme: 'imcodes',
      prefersEphemeral: false,
    }));
  });

  it('surfaces explicit native Passkey validation, HTTPS, callback error, and sheet launch errors instead of failing silently', async () => {
    authSessionStartMock.mockClear();

    // 1. Missing serverUrl shows explicit error
    const view1 = render(<LoginPage onLoginSuccess={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'login.passkey_signin' }));
    expect(await screen.findByText('login.passkey_server_url_invalid')).toBeDefined();
    expect(authSessionStartMock).not.toHaveBeenCalled();
    view1.unmount();

    // 2. Non-localhost http:// serverUrl requires HTTPS
    const view2 = render(<LoginPage serverUrl="http://custom.example.com" onLoginSuccess={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'login.passkey_signin' }));
    expect(await screen.findByText('login.passkey_https_required')).toBeDefined();
    expect(authSessionStartMock).not.toHaveBeenCalled();
    view2.unmount();

    // 3. Callback ?error=SecurityError maps to specific security error
    authSessionStartMock.mockResolvedValueOnce({ url: 'imcodes://auth?error=SecurityError' });
    const view3 = render(<LoginPage serverUrl="https://custom.example.com" onLoginSuccess={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'login.passkey_signin' }));
    expect(await screen.findByText('login.passkey_security_error')).toBeDefined();
    view3.unmount();

    // 4. Non-cancel AuthSession.start failure maps to passkey error rather than nonce_exchange_failed
    authSessionStartMock.mockRejectedValueOnce(new Error('Failed to start authentication session'));
    const view4 = render(<LoginPage serverUrl="https://custom.example.com" onLoginSuccess={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'login.passkey_signin' }));
    expect(await screen.findByText('login.passkey_error')).toBeDefined();
    expect(screen.queryByText('login.nonce_exchange_failed')).toBeNull();
    view4.unmount();
  });

  it('rejects a second native password attempt while Secure Storage is pending', async () => {
    passwordLoginMock.mockResolvedValue({
      apiKey: 'api-key-a',
      userId: 'user-a',
      keyId: 'key-a',
    });
    let resolveStore!: () => void;
    storeAuthKeyMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveStore = resolve;
    }));
    storeAuthKeyIdMock.mockResolvedValue(undefined);
    const beginAuthAttempt = vi.fn(() => ({
      isCurrent: () => true,
      finish: vi.fn(),
    }));
    const onLoginSuccess = vi.fn();
    const onChangeServer = vi.fn();

    render(
      <LoginPage
        serverUrl="https://app.im.codes"
        beginAuthAttempt={beginAuthAttempt}
        onLoginSuccess={onLoginSuccess}
        onChangeServer={onChangeServer}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    const username = screen.getByPlaceholderText('login.username_placeholder');
    const password = screen.getByPlaceholderText('login.password_placeholder');
    fireEvent.input(username, { target: { value: 'user-a' } });
    fireEvent.input(password, { target: { value: 'password-a' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(() => expect(storeAuthKeyMock).toHaveBeenCalledWith(
      'api-key-a',
      'https://app.im.codes',
    ));
    fireEvent.keyDown(password, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'common.loading' }));
    const changeServer = screen.getByRole('button', { name: 'serverSetup.changeServer' });
    expect((changeServer as HTMLButtonElement).disabled).toBe(true);
    (changeServer as HTMLButtonElement).click();
    expect(passwordLoginMock).toHaveBeenCalledTimes(1);
    expect(beginAuthAttempt).toHaveBeenCalledTimes(1);
    expect(onChangeServer).not.toHaveBeenCalled();

    resolveStore();
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalledWith(
      'user-a',
      'https://app.im.codes',
    ));
    expect(storeAuthKeyIdMock).toHaveBeenCalledWith('key-a', 'https://app.im.codes');
  });

  it('rejects a second native password attempt while server key-id storage is pending', async () => {
    passwordLoginMock.mockResolvedValue({
      apiKey: 'api-key-b',
      userId: 'user-b',
      keyId: 'key-b',
    });
    storeAuthKeyMock.mockResolvedValue(undefined);
    let resolvePreference!: () => void;
    storeAuthKeyIdMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolvePreference = resolve;
    }));
    const beginAuthAttempt = vi.fn(() => ({
      isCurrent: () => true,
      finish: vi.fn(),
    }));
    const onLoginSuccess = vi.fn();
    const onChangeServer = vi.fn();

    render(
      <LoginPage
        serverUrl="https://app.im.codes"
        beginAuthAttempt={beginAuthAttempt}
        onLoginSuccess={onLoginSuccess}
        onChangeServer={onChangeServer}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    const username = screen.getByPlaceholderText('login.username_placeholder');
    const password = screen.getByPlaceholderText('login.password_placeholder');
    fireEvent.input(username, { target: { value: 'user-b' } });
    fireEvent.input(password, { target: { value: 'password-b' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(() => expect(storeAuthKeyIdMock).toHaveBeenCalledWith(
      'key-b',
      'https://app.im.codes',
    ));
    fireEvent.keyDown(password, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'common.loading' }));
    const changeServer = screen.getByRole('button', { name: 'serverSetup.changeServer' });
    expect((changeServer as HTMLButtonElement).disabled).toBe(true);
    (changeServer as HTMLButtonElement).click();
    expect(passwordLoginMock).toHaveBeenCalledTimes(1);
    expect(beginAuthAttempt).toHaveBeenCalledTimes(1);
    expect(onChangeServer).not.toHaveBeenCalled();

    resolvePreference();
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalledWith(
      'user-b',
      'https://app.im.codes',
    ));
    expect(storeAuthKeyMock).toHaveBeenCalledTimes(1);
  });
});

describe('LoginPage password login: remember-password', () => {
  // jsdom's `window.location` is locked down; we can't redefine `reload`
  // directly. Replace the entire `location` object via vi.stubGlobal for
  // the duration of the suite — that bypasses the descriptor problem.
  beforeEach(() => {
    vi.clearAllMocks();
    nativeState.value = false; // exercise the web (non-native) branch
    localStorage.clear();
    const fakeLocation: Partial<Location> = {
      ...window.location,
      reload: vi.fn(),
      assign: vi.fn(),
      replace: vi.fn(),
      href: window.location.href,
    };
    vi.stubGlobal('location', fakeLocation);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  function openPasswordMode() {
    render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
  }

  it('defaults the remember-password checkbox to checked when no preference exists', () => {
    openPasswordMode();
    const cb = screen.getByLabelText('login.remember_password') as HTMLInputElement;
    expect(cb.checked).toBe(true);
  });

  it('honors a previously stored "off" preference', () => {
    localStorage.setItem('rcc_login_remember', '0');
    openPasswordMode();
    const cb = screen.getByLabelText('login.remember_password') as HTMLInputElement;
    expect(cb.checked).toBe(false);
  });

  it('hydrates username and password from localStorage when remember is on', () => {
    localStorage.setItem('rcc_login_remember', '1');
    localStorage.setItem('rcc_login_username', 'alice');
    localStorage.setItem('rcc_login_password', 'pw1');
    openPasswordMode();
    const username = screen.getByPlaceholderText('login.username_placeholder') as HTMLInputElement;
    const password = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;
    expect(username.value).toBe('alice');
    expect(password.value).toBe('pw1');
  });

  it('does NOT hydrate credentials when remember was previously turned off', () => {
    localStorage.setItem('rcc_login_remember', '0');
    localStorage.setItem('rcc_login_username', 'alice');
    localStorage.setItem('rcc_login_password', 'pw1');
    openPasswordMode();
    const username = screen.getByPlaceholderText('login.username_placeholder') as HTMLInputElement;
    const password = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;
    expect(username.value).toBe('');
    expect(password.value).toBe('');
  });

  it('persists username + password to localStorage on successful login when checkbox is checked', async () => {
    passwordLoginMock.mockResolvedValue({});

    openPasswordMode();
    const username = screen.getByPlaceholderText('login.username_placeholder') as HTMLInputElement;
    const password = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;
    fireEvent.input(username, { target: { value: 'bob' } });
    fireEvent.input(password, { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(() => {
      expect(localStorage.getItem('rcc_login_remember')).toBe('1');
      expect(localStorage.getItem('rcc_login_username')).toBe('bob');
      expect(localStorage.getItem('rcc_login_password')).toBe('secret');
    });
  });

  it('claims the parent auth generation before starting a Web password login', async () => {
    let resolveLogin!: (value: Record<string, never>) => void;
    passwordLoginMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveLogin = resolve;
    }));
    let generation = 0;
    const staleMountGeneration = generation;
    const finish = vi.fn();
    const beginAuthAttempt = vi.fn(() => {
      generation += 1;
      const claimedGeneration = generation;
      return {
        isCurrent: () => generation === claimedGeneration,
        finish,
      };
    });
    const onLogin = vi.fn();

    render(
      <LoginPage
        serverUrl="https://app.im.codes"
        beginAuthAttempt={beginAuthAttempt}
        onLogin={onLogin}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), {
      target: { value: 'new-user' },
    });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), {
      target: { value: 'new-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(() => expect(passwordLoginMock).toHaveBeenCalledTimes(1));
    expect(beginAuthAttempt).toHaveBeenCalledTimes(1);
    expect(generation).not.toBe(staleMountGeneration);
    expect(onLogin).not.toHaveBeenCalled();

    resolveLogin({});
    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1));
    expect(window.location.reload).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it('immediately wipes saved credentials when the user unchecks the box', () => {
    localStorage.setItem('rcc_login_remember', '1');
    localStorage.setItem('rcc_login_username', 'alice');
    localStorage.setItem('rcc_login_password', 'pw1');
    openPasswordMode();
    const cb = screen.getByLabelText('login.remember_password') as HTMLInputElement;
    fireEvent.click(cb);
    expect(localStorage.getItem('rcc_login_remember')).toBe('0');
    expect(localStorage.getItem('rcc_login_username')).toBeNull();
    expect(localStorage.getItem('rcc_login_password')).toBeNull();
  });

  it('does NOT save the password to localStorage on successful login when checkbox is unchecked', async () => {
    localStorage.setItem('rcc_login_remember', '0');
    passwordLoginMock.mockResolvedValue({});

    openPasswordMode();
    const username = screen.getByPlaceholderText('login.username_placeholder') as HTMLInputElement;
    const password = screen.getByPlaceholderText('login.password_placeholder') as HTMLInputElement;
    fireEvent.input(username, { target: { value: 'carol' } });
    fireEvent.input(password, { target: { value: 'pw9' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(() => {
      expect(passwordLoginMock).toHaveBeenCalled();
    });
    expect(localStorage.getItem('rcc_login_remember')).toBe('0');
    expect(localStorage.getItem('rcc_login_username')).toBeNull();
    expect(localStorage.getItem('rcc_login_password')).toBeNull();
  });

  it('shows a localized lockout message with the remaining minutes', async () => {
    passwordLoginMock.mockRejectedValueOnce(new ApiErrorMock(429, JSON.stringify({ error: 'too_many_attempts', retryAfterMs: 121000 })));
    openPasswordMode();
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'bad' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(screen.getByText('login.too_many_attempts')).toBeTruthy());
  });

  it('shows a localized invalid-credentials message', async () => {
    passwordLoginMock.mockRejectedValueOnce(new ApiErrorMock(401, JSON.stringify({ error: 'invalid_credentials' })));
    openPasswordMode();
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'bad' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(screen.getByText('login.invalid_credentials')).toBeTruthy());
  });

  it('shows a localized pending-account message', async () => {
    passwordLoginMock.mockRejectedValueOnce(new ApiErrorMock(403, JSON.stringify({ error: 'account_pending' })));
    openPasswordMode();
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(screen.getByText('login.account_pending')).toBeTruthy());
  });

  it('shows a localized disabled-account message', async () => {
    passwordLoginMock.mockRejectedValueOnce(new ApiErrorMock(403, JSON.stringify({ error: 'account_disabled' })));
    openPasswordMode();
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(screen.getByText('login.account_disabled')).toBeTruthy());
  });

  it('shows a localized network/server-error message for a 5xx response', async () => {
    passwordLoginMock.mockRejectedValueOnce(new ApiErrorMock(500, ''));
    openPasswordMode();
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(screen.getByText('login.network_error')).toBeTruthy());
  });

  it('shows a localized network/server-error message for a raw network failure (not an ApiError)', async () => {
    passwordLoginMock.mockRejectedValueOnce(new TypeError('Failed to fetch: network error'));
    openPasswordMode();
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(screen.getByText('login.network_error')).toBeTruthy());
  });

  it('shows a generic "login failed" message plus the raw code for an unrecognized error code', async () => {
    passwordLoginMock.mockRejectedValueOnce(new ApiErrorMock(400, JSON.stringify({ error: 'some_unrecognized_code' })));
    openPasswordMode();
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(screen.getByText('login.login_failed_code')).toBeTruthy());
  });

  it('falls back to a generic "login failed" message with no code at all', async () => {
    passwordLoginMock.mockRejectedValueOnce(new Error('something unexpected'));
    openPasswordMode();
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(screen.getByText('login.login_failed')).toBeTruthy());
  });

  it('shows a localized message on register failure too (same authErrorMessage wiring as login)', async () => {
    passwordRegisterMock.mockRejectedValueOnce(new ApiErrorMock(403, JSON.stringify({ error: 'account_disabled' })));
    openPasswordMode();
    fireEvent.click(screen.getByRole('button', { name: 'login.password_register' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'newuser' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1' } });
    fireEvent.input(screen.getByPlaceholderText('login.confirm_password_placeholder'), { target: { value: 'Passw0rd1' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.password_register_btn' }));
    await waitFor(() => expect(screen.getByText('login.account_disabled')).toBeTruthy());
  });

  it('explains itself instead of bouncing back to login when a prior login did not keep its session', () => {
    render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} sessionNotStuck />);
    expect(screen.getByText('login.session_not_stuck')).toBeTruthy();
  });

  it('never shows the session-not-stuck message on an ordinary mount', () => {
    render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} />);
    expect(screen.queryByText('login.session_not_stuck')).toBeNull();
  });
});

describe('LoginPage OAuth desktop_callback forwarding', () => {
  const validCallback = 'http://127.0.0.1:43751/setup/callback?state=state_0123456789abcdef';
  const encodedCallback = encodeURIComponent(validCallback);

  beforeEach(() => {
    vi.clearAllMocks();
    nativeState.value = false;
    const fakeLocation: Partial<Location> = {
      ...window.location,
      search: `?desktop_callback=${encodedCallback}`,
      href: `https://app.im.codes/?desktop_callback=${encodedCallback}`,
      reload: vi.fn(),
      assign: vi.fn(),
      replace: vi.fn(),
    };
    vi.stubGlobal('location', fakeLocation);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders both GitHub and Google sign-in buttons and forwards desktop_callback for Google OAuth after config fallback settles', async () => {
    render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} showGithub />);
    expect(screen.getByRole('button', { name: 'login.github_signin' })).toBeTruthy();
    const googleBtn = screen.getByRole('button', { name: 'login.google_signin' }) as HTMLButtonElement;
    await waitFor(() => expect(googleBtn.disabled).toBe(false));
    fireEvent.click(googleBtn);
    await waitFor(() => {
      const navUrl = new URL(window.location.href, 'https://app.im.codes');
      expect(navUrl.pathname).toBe('/api/auth/google');
      expect(navUrl.searchParams.get('desktop_callback')).toBe(validCallback);
    });
  });

  it('forwards desktop_callback for GitHub OAuth after config fallback settles', async () => {
    render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} showGithub />);
    const githubBtn = screen.getByRole('button', { name: 'login.github_signin' }) as HTMLButtonElement;
    await waitFor(() => expect(githubBtn.disabled).toBe(false));
    fireEvent.click(githubBtn);
    await waitFor(() => {
      const navUrl = new URL(window.location.href, 'https://app.im.codes');
      expect(navUrl.pathname).toBe('/api/auth/github');
      expect(navUrl.searchParams.get('desktop_callback')).toBe(validCallback);
    });
  });

  it('prevents navigation or completion callback when clicking pending disabled OAuth entries, and preserves fallback on 404/network error', async () => {
    const { apiFetch } = await import('../../src/api.js');

    // Case 1: Deferred response disables Google — click while pending must neither call onBeforeWebComplete nor navigate.
    let resolveGoogleDisabled!: (value: unknown) => void;
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/auth/oauth/config') {
        return new Promise((resolve) => { resolveGoogleDisabled = resolve; });
      }
      return { emailAuthEnabled: false };
    });
    const onBeforeWebComplete1 = vi.fn();
    const initialHref = `https://app.im.codes/?desktop_callback=${encodedCallback}`;
    const view1 = render(
      <LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} onBeforeWebComplete={onBeforeWebComplete1} showGithub />,
    );
    const pendingGoogleBtn = view1.getByRole('button', { name: 'login.google_signin' }) as HTMLButtonElement;
    expect(pendingGoogleBtn.disabled).toBe(true);
    fireEvent.click(pendingGoogleBtn);
    expect(onBeforeWebComplete1).not.toHaveBeenCalled();
    expect(window.location.href).toBe(initialHref);

    resolveGoogleDisabled({ github: true, google: false });
    await waitFor(() => {
      expect(view1.queryByRole('button', { name: 'login.google_signin' })).toBeNull();
    });
    expect(onBeforeWebComplete1).not.toHaveBeenCalled();
    expect(window.location.href).toBe(initialHref);
    view1.unmount();

    // Case 2: Deferred response disables GitHub — click while pending must neither call onBeforeWebComplete nor navigate.
    let resolveGithubDisabled!: (value: unknown) => void;
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/auth/oauth/config') {
        return new Promise((resolve) => { resolveGithubDisabled = resolve; });
      }
      return { emailAuthEnabled: false };
    });
    const onBeforeWebComplete2 = vi.fn();
    const view2 = render(
      <LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} onBeforeWebComplete={onBeforeWebComplete2} showGithub />,
    );
    const pendingGithubBtn = view2.getByRole('button', { name: 'login.github_signin' }) as HTMLButtonElement;
    expect(pendingGithubBtn.disabled).toBe(true);
    fireEvent.click(pendingGithubBtn);
    expect(onBeforeWebComplete2).not.toHaveBeenCalled();
    expect(window.location.href).toBe(initialHref);

    resolveGithubDisabled({ github: false, google: true });
    await waitFor(() => {
      expect(view2.queryByRole('button', { name: 'login.github_signin' })).toBeNull();
    });
    expect(onBeforeWebComplete2).not.toHaveBeenCalled();
    expect(window.location.href).toBe(initialHref);
    view2.unmount();

    // Case 3: Legacy / 404 / network failure still settles to enabled fallback and forwards desktop_callback.
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/auth/oauth/config') {
        throw new Error('404');
      }
      return { emailAuthEnabled: false };
    });
    const onBeforeWebComplete3 = vi.fn();
    const view3 = render(
      <LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} onBeforeWebComplete={onBeforeWebComplete3} showGithub />,
    );
    const fallbackGoogleBtn = view3.getByRole('button', { name: 'login.google_signin' }) as HTMLButtonElement;
    await waitFor(() => expect(fallbackGoogleBtn.disabled).toBe(false));
    fireEvent.click(fallbackGoogleBtn);
    await waitFor(() => {
      expect(onBeforeWebComplete3).toHaveBeenCalledTimes(1);
      const navUrl = new URL(window.location.href, 'https://app.im.codes');
      expect(navUrl.pathname).toBe('/api/auth/google');
      expect(navUrl.searchParams.get('desktop_callback')).toBe(validCallback);
    });
    view3.unmount();
    vi.mocked(apiFetch).mockResolvedValue({ emailAuthEnabled: false });
  });
});

describe('LoginPage completionMode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeState.value = false;
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal('location', {
      ...window.location,
      reload: vi.fn(),
      assign: vi.fn(),
      replace: vi.fn(),
      href: window.location.href,
    } as Partial<Location>);
    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
    Object.defineProperty(navigator, 'credentials', { value: { get: vi.fn(), create: vi.fn() }, configurable: true });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    Reflect.deleteProperty(navigator, 'credentials');
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('calls onLogin without reloading across password, passkey, register, and change-password when completionMode="callback"', async () => {
    const onLogin = vi.fn();

    // 1. Password login
    passwordLoginMock.mockResolvedValueOnce({});
    const view1 = render(<LoginPage serverUrl="https://app.im.codes" completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1));
    expect(window.location.reload).not.toHaveBeenCalled();
    view1.unmount();

    // 2. Password register
    passwordRegisterMock.mockResolvedValueOnce({ ok: true });
    const view2 = render(<LoginPage serverUrl="https://app.im.codes" completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    fireEvent.click(screen.getByRole('button', { name: 'login.password_register' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bobuser' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.input(screen.getByPlaceholderText('login.confirm_password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.password_register_btn' }));
    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(2));
    expect(window.location.reload).not.toHaveBeenCalled();
    view2.unmount();

    // 3. Passkey login
    passkeyLoginBeginMock.mockResolvedValueOnce({ challengeId: 'c1' });
    startAuthenticationMock.mockResolvedValueOnce({ id: 'cred-1' });
    passkeyLoginCompleteMock.mockResolvedValueOnce({ ok: true });
    const view3 = render(<LoginPage serverUrl="https://app.im.codes" completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(3));
    expect(window.location.reload).not.toHaveBeenCalled();
    view3.unmount();

    // 4. Passkey register
    passkeyRegisterBeginMock.mockResolvedValueOnce({ challengeId: 'c2' });
    startRegistrationMock.mockResolvedValueOnce({ id: 'cred-2' });
    passkeyRegisterCompleteMock.mockResolvedValueOnce({ ok: true });
    const view4 = render(<LoginPage serverUrl="https://app.im.codes" completionMode="callback" initialMode="register" onLogin={onLogin} />);
    fireEvent.input(screen.getByPlaceholderText('login.display_name_placeholder'), { target: { value: 'Alice' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_register_btn' }));
    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(4));
    expect(window.location.reload).not.toHaveBeenCalled();
    view4.unmount();

    // 5. Forced password change
    passwordLoginMock.mockResolvedValueOnce({ passwordMustChange: true });
    passwordChangeMock.mockResolvedValueOnce(undefined);
    const view5 = render(<LoginPage serverUrl="https://app.im.codes" completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'oldpass' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await screen.findByText('login.must_change_password');
    fireEvent.input(screen.getByPlaceholderText('login.new_password_placeholder'), { target: { value: 'NewPassw0rd1!' } });
    fireEvent.input(screen.getByPlaceholderText('login.confirm_password_placeholder'), { target: { value: 'NewPassw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.change_password_btn' }));
    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(5));
    expect(window.location.reload).not.toHaveBeenCalled();
    view5.unmount();
  });

  it('keeps default reload completion behavior for ordinary/standalone login', async () => {
    const onLogin = vi.fn();
    passwordLoginMock.mockResolvedValueOnce({});
    render(<LoginPage serverUrl="https://app.im.codes" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(window.location.reload).toHaveBeenCalledTimes(1));
    expect(onLogin).toHaveBeenCalledTimes(1);
  });

  it('renders the Obsidian HUD brand logo above the login heading', () => {
    const { container } = render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} />);
    const wrap = container.querySelector('.login-brand-logo-wrap');
    const logo = container.querySelector('.login-brand-logo-wrap img.login-brand-logo') as HTMLImageElement | null;
    const crown = container.querySelector('.login-brand-logo-wrap svg.login-brand-pro-crown');
    expect(wrap).toBeTruthy();
    expect(logo).toBeTruthy();
    expect(logo?.getAttribute('src')).toBe('/imcodes-brand-logo.png');
    expect(logo?.getAttribute('aria-hidden')).toBe('true');
    expect(crown).toBeTruthy();
    expect(crown?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByRole('heading', { name: 'IM.codes' })).toBeTruthy();
  });

  it('synchronously renders passkey buttons on initial render when WebAuthn or native is supported, avoiding flicker', () => {
    try {
      // 1. Web browser with window.PublicKeyCredential (non-native)
      nativeState.value = false;
      vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
      const webView = render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} />);
      // Synchronous assert immediately after render() - no waitFor or await findBy*
      expect(screen.getByRole('button', { name: 'login.passkey_signin' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'login.passkey_create' })).toBeTruthy();
      webView.unmount();

      // 2. Native app without window.PublicKeyCredential
      nativeState.value = true;
      vi.stubGlobal('PublicKeyCredential', undefined);
      const nativeView = render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} />);
      expect(screen.getByRole('button', { name: 'login.passkey_signin' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'login.passkey_create' })).toBeTruthy();
      nativeView.unmount();

      // 3. Web browser without WebAuthn on HTTPS keeps buttons hidden, renders unsupported notice, and leaves password sign-in usable
      nativeState.value = false;
      vi.stubGlobal('isSecureContext', true);
      vi.stubGlobal('PublicKeyCredential', undefined);
      const unsupportedView = render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'login.passkey_signin' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'login.passkey_create' })).toBeNull();
      expect(screen.getByTestId('passkey-unavailable-notice').textContent).toBe('login.passkey_unsupported');
      expect(screen.getByRole('button', { name: 'login.password_signin' })).toBeTruthy();
      unsupportedView.unmount();

      // 4. Web browser on insecure HTTP without PublicKeyCredential shows HTTPS notice and keeps password sign-in usable
      vi.stubGlobal('isSecureContext', false);
      const insecureHttpView = render(<LoginPage serverUrl="http://custom.example.com" onLogin={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'login.passkey_signin' })).toBeNull();
      expect(screen.getByTestId('passkey-unavailable-notice').textContent).toBe('login.passkey_https_required');
      expect(screen.getByRole('button', { name: 'login.password_signin' })).toBeTruthy();
      insecureHttpView.unmount();
    } finally {
      vi.unstubAllGlobals();
      nativeState.value = true;
    }
  });

  it('surfaces localized HTTPS preflight, SecurityError, NotSupportedError, and NotAllowedError messages on web passkey flows', async () => {
    passkeyLoginBeginMock.mockClear();

    // 1. Non-HTTPS insecure context fails preflight before passkeyLoginBegin
    vi.stubGlobal('isSecureContext', false);
    const insecureView = render(<LoginPage serverUrl="http://custom.example.com" completionMode="callback" onLogin={vi.fn()} />);
    expect(screen.getByTestId('passkey-unavailable-notice').textContent).toBe('login.passkey_https_required');
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    expect(await screen.findByRole('alert')).toBeDefined();
    expect(screen.getByRole('alert').textContent).toBe('login.passkey_https_required');
    expect(passkeyLoginBeginMock).not.toHaveBeenCalled();
    insecureView.unmount();

    // 2. SecurityError maps to passkey_security_error
    vi.stubGlobal('isSecureContext', true);
    passkeyLoginBeginMock.mockResolvedValueOnce({ challengeId: 'c1', challenge: 'abc' });
    const secErr = new Error('RP ID mismatch');
    secErr.name = 'SecurityError';
    startAuthenticationMock.mockRejectedValueOnce(secErr);
    const secView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    expect(await screen.findByText('login.passkey_security_error')).toBeDefined();
    secView.unmount();

    // 3. NotAllowedError maps to passkey_cancelled (not falsely passkey_not_found)
    passkeyLoginBeginMock.mockResolvedValueOnce({ challengeId: 'c2', challenge: 'abc' });
    const notAllowed = new Error('Operation timed out or not allowed');
    notAllowed.name = 'NotAllowedError';
    startAuthenticationMock.mockRejectedValueOnce(notAllowed);
    const cancelView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    expect(await screen.findByText('login.passkey_cancelled')).toBeDefined();
    cancelView.unmount();

    // 4. NotSupportedError during registration maps to passkey_not_supported_error
    passkeyRegisterBeginMock.mockResolvedValueOnce({ challengeId: 'c3', challenge: 'abc' });
    const notSup = new Error('NotSupportedError');
    notSup.name = 'NotSupportedError';
    startRegistrationMock.mockRejectedValueOnce(notSup);
    const regView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_create' }));
    fireEvent.input(screen.getByPlaceholderText('login.display_name_placeholder'), { target: { value: 'Alice' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_register_btn' }));
    expect(await screen.findByText('login.passkey_not_supported_error')).toBeDefined();
    regView.unmount();

    // 5. PublicKeyCredential exists but navigator.credentials methods are absent -> shows unsupported without /begin
    Reflect.deleteProperty(navigator, 'credentials');
    passkeyLoginBeginMock.mockClear();
    passkeyRegisterBeginMock.mockClear();
    const partialView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={vi.fn()} />);
    expect(screen.getByTestId('passkey-unavailable-notice').textContent).toBe('login.passkey_unsupported');
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    expect(await screen.findByRole('alert')).toBeDefined();
    expect(screen.getByRole('alert').textContent).toBe('login.passkey_unsupported');
    expect(passkeyLoginBeginMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_create' }));
    fireEvent.input(screen.getByPlaceholderText('login.display_name_placeholder'), { target: { value: 'Bob' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_register_btn' }));
    expect(screen.getByRole('alert').textContent).toBe('login.passkey_unsupported');
    expect(passkeyRegisterBeginMock).not.toHaveBeenCalled();
    partialView.unmount();
  });

  it.each(['login', 'register'] as const)('releases invalidated web passkey %s prompt and watchdog', async (mode) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal('isSecureContext', true);
    let current = true;
    let resolveCeremony!: (value: unknown) => void;
    passkeyLoginBeginMock.mockResolvedValue({ challengeId: 'invalidated-login' });
    passkeyRegisterBeginMock.mockResolvedValue({ challengeId: 'invalidated-register' });
    const ceremony = mode === 'login' ? startAuthenticationMock : startRegistrationMock;
    ceremony.mockImplementationOnce(() => new Promise((resolve) => { resolveCeremony = resolve; }));
    const onLogin = vi.fn();
    render(<LoginPage completionMode="callback" initialMode={mode === 'login' ? 'buttons' : 'register'} onLogin={onLogin}
      beginAuthAttempt={() => ({ isCurrent: () => current, finish: () => {} })} />);
    if (mode === 'register') fireEvent.input(screen.getByPlaceholderText('login.display_name_placeholder'), { target: { value: 'Alice' } });
    fireEvent.click(screen.getByRole('button', { name: mode === 'login' ? 'login.passkey_signin' : 'login.passkey_register_btn' }));
    await waitFor(() => expect(ceremony).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(7000);
    await screen.findByTestId('passkey-slow-prompt-notice');
    current = false;
    resolveCeremony({ id: 'stale' });
    await waitFor(() => expect(screen.queryByTestId('passkey-cancel-pending')).toBeNull());
    expect(screen.queryByTestId('passkey-slow-prompt-notice')).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.loading' })).toBeNull();
    expect(onLogin).not.toHaveBeenCalled();
    expect(passkeyLoginCompleteMock).not.toHaveBeenCalled();
    expect(passkeyRegisterCompleteMock).not.toHaveBeenCalled();
  });

  it('shows localized slow-prompt notice when web passkey login or registration stays pending and cleans up on settle/unmount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal('isSecureContext', true);

    // 1. Pending login ceremony
    let resolveAuth!: (v: unknown) => void;
    passkeyLoginBeginMock.mockResolvedValueOnce({ challengeId: 'c-pend-1', challenge: 'abc' });
    startAuthenticationMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveAuth = resolve;
    }));
    const onLogin = vi.fn();
    const loginView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    await waitFor(() => expect(startAuthenticationMock).toHaveBeenCalledTimes(1));

    expect(screen.queryByTestId('passkey-slow-prompt-notice')).toBeNull();
    vi.advanceTimersByTime(7000);
    await waitFor(() => expect(screen.getByTestId('passkey-slow-prompt-notice').textContent).toContain('login.passkey_slow_prompt'));

    resolveAuth({ id: 'cred-ok' });
    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('passkey-slow-prompt-notice')).toBeNull());
    loginView.unmount();

    // 2. Pending registration ceremony -> notice appears after 7s, unmount clears timer safely
    passkeyRegisterBeginMock.mockResolvedValueOnce({ challengeId: 'c-pend-2', challenge: 'abc' });
    startRegistrationMock.mockImplementationOnce(() => new Promise(() => {}));
    const regView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_create' }));
    fireEvent.input(screen.getByPlaceholderText('login.display_name_placeholder'), { target: { value: 'Alice' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_register_btn' }));
    await waitFor(() => expect(startRegistrationMock).toHaveBeenCalledTimes(1));

    vi.advanceTimersByTime(7000);
    await waitFor(() => expect(screen.getByTestId('passkey-slow-prompt-notice').textContent).toContain('login.passkey_slow_prompt'));
    regView.unmount();

    // Advancing timers after unmount does not throw or leak
    vi.advanceTimersByTime(10_000);
  });

  it('allows exiting a hung web passkey prompt to password login and ignores late stale WebAuthn settlements', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal('isSecureContext', true);
    cancelCeremonyMock.mockClear();
    passkeyLoginCompleteMock.mockClear();
    passkeyRegisterCompleteMock.mockClear();
    passwordLoginMock.mockReset();

    // 1. Hung Passkey login -> click password switch -> submit password while old Passkey promise resolves late
    let resolveStaleAuth!: (v: unknown) => void;
    passkeyLoginBeginMock.mockResolvedValueOnce({ challengeId: 'c-hung-1', challenge: 'abc' });
    startAuthenticationMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStaleAuth = resolve;
    }));
    passwordLoginMock.mockResolvedValueOnce({});
    const onLogin = vi.fn();

    const loginView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    await waitFor(() => expect(startAuthenticationMock).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(7000);
    await waitFor(() => expect(screen.getByTestId('passkey-cancel-pending')).toBeDefined());

    // Exit via direct Password sign-in button (matches user clicking password link from notice guidance)
    const passwordButtons = screen.getAllByRole('button', { name: 'login.password_signin' });
    fireEvent.click(passwordButtons[passwordButtons.length - 1]!);
    expect(cancelCeremonyMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('passkey-slow-prompt-notice')).toBeNull();

    // Password inputs & submit button are unlocked and succeed
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'secret-123' } });
    const signInBtn = screen.getByRole('button', { name: 'login.signin' }) as HTMLButtonElement;
    expect(signInBtn.disabled).toBe(false);
    fireEvent.click(signInBtn);
    await waitFor(() => expect(passwordLoginMock).toHaveBeenCalledWith('alice', 'secret-123', false));
    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1));

    // Late resolution of old hung passkey attempt MUST NOT invoke passkeyLoginComplete or fire onLogin again
    resolveStaleAuth({ id: 'stale-cred-1' });
    await Promise.resolve();
    await Promise.resolve();
    expect(passkeyLoginCompleteMock).not.toHaveBeenCalled();
    expect(onLogin).toHaveBeenCalledTimes(1);
    loginView.unmount();

    // 2. Hung Passkey register -> Cancel button stays enabled, aborts WebAuthn, and late rejection/resolution does not corrupt state
    cancelCeremonyMock.mockClear();
    let rejectStaleReg!: (e: Error) => void;
    passkeyRegisterBeginMock.mockResolvedValueOnce({ challengeId: 'c-hung-2', challenge: 'abc' });
    startRegistrationMock.mockImplementationOnce(() => new Promise((_, reject) => {
      rejectStaleReg = reject;
    }));
    const regView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_create' }));
    fireEvent.input(screen.getByPlaceholderText('login.display_name_placeholder'), { target: { value: 'Alice' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_register_btn' }));
    await waitFor(() => expect(startRegistrationMock).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(7000);
    await waitFor(() => expect(screen.getByTestId('passkey-slow-prompt-notice')).toBeDefined());

    const cancelButtons = screen.getAllByRole('button', { name: 'common.cancel' }) as HTMLButtonElement[];
    expect(cancelButtons.length).toBeGreaterThanOrEqual(2);
    for (const btn of cancelButtons) expect(btn.disabled).toBe(false);
    fireEvent.click(cancelButtons[cancelButtons.length - 1]!);
    expect(cancelCeremonyMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'login.password_signin' })).toBeDefined();

    // Late rejection from cancelled registration attempt does not display an error on buttons view
    rejectStaleReg(new Error('late WebAuthn error'));
    await Promise.resolve();
    await Promise.resolve();
    expect(passkeyRegisterCompleteMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    regView.unmount();
  });

  it('isolates a cancelled Passkey attempt from clearing a subsequent retry attempt slow-prompt timer and cancel action (login and register)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal('isSecureContext', true);
    passkeyLoginCompleteMock.mockClear();
    passkeyRegisterCompleteMock.mockClear();
    passkeyLoginBeginMock.mockClear();
    passkeyRegisterBeginMock.mockClear();
    startAuthenticationMock.mockReset();
    startRegistrationMock.mockReset();

    // 1. Login: cancel Attempt A -> start Attempt B -> A resolves late while B is pending -> B still gets 7s notice + cancel button
    let resolveLoginA!: (v: unknown) => void;
    passkeyLoginBeginMock
      .mockResolvedValueOnce({ challengeId: 'c-login-a', challenge: 'abc' })
      .mockResolvedValueOnce({ challengeId: 'c-login-b', challenge: 'def' });
    startAuthenticationMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveLoginA = resolve; }))
      .mockImplementationOnce(() => new Promise(() => {}));

    const loginView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    await waitFor(() => expect(startAuthenticationMock).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(7000);
    fireEvent.click(await screen.findByTestId('passkey-cancel-pending'));

    // Back from password view and retry Passkey login (Attempt B)
    const cancelPasswordButtons = screen.getAllByRole('button', { name: 'common.cancel' });
    fireEvent.click(cancelPasswordButtons[cancelPasswordButtons.length - 1]!);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    await waitFor(() => expect(startAuthenticationMock).toHaveBeenCalledTimes(2));

    // Late resolution of cancelled Attempt A must NOT cancel B's watchdog or invoke complete
    resolveLoginA({ id: 'stale-login-A' });
    await Promise.resolve();
    await Promise.resolve();
    expect(passkeyLoginCompleteMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(7000);
    expect(await screen.findByTestId('passkey-slow-prompt-notice')).toBeDefined();
    expect(screen.getByTestId('passkey-cancel-pending')).toBeDefined();
    loginView.unmount();

    // 2. Register: cancel Attempt A -> start Attempt B -> A resolves late while B is pending -> B still gets 7s notice + cancel button
    let resolveRegA!: (v: unknown) => void;
    passkeyRegisterBeginMock
      .mockResolvedValueOnce({ challengeId: 'c-reg-a', challenge: 'abc' })
      .mockResolvedValueOnce({ challengeId: 'c-reg-b', challenge: 'def' });
    startRegistrationMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRegA = resolve; }))
      .mockImplementationOnce(() => new Promise(() => {}));

    const regView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_create' }));
    fireEvent.input(screen.getByPlaceholderText('login.display_name_placeholder'), { target: { value: 'Alice' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_register_btn' }));
    await waitFor(() => expect(startRegistrationMock).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(7000);
    fireEvent.click(await screen.findByTestId('passkey-cancel-pending'));

    // Retry Passkey registration (Attempt B)
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_create' }));
    fireEvent.input(screen.getByPlaceholderText('login.display_name_placeholder'), { target: { value: 'Alice' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_register_btn' }));
    await waitFor(() => expect(startRegistrationMock).toHaveBeenCalledTimes(2));

    resolveRegA({ id: 'stale-reg-A' });
    await Promise.resolve();
    await Promise.resolve();
    expect(passkeyRegisterCompleteMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(7000);
    expect(await screen.findByTestId('passkey-slow-prompt-notice')).toBeDefined();
    expect(screen.getByTestId('passkey-cancel-pending')).toBeDefined();
    regView.unmount();
  });

  it('keeps button.btn-ghost.last() as password sign-in when enterprisePlugin is disabled and mounts LoginAuthExtension slots when enabled', async () => {
    nativeState.value = false;

    // 1. Default public build (enterprisePlugin.enabled === false): identical button layout
    const defaultView = render(<LoginPage serverUrl="https://custom.example.com" completionMode="callback" onLogin={vi.fn()} />);
    const defaultGhosts = Array.from(defaultView.container.querySelectorAll('button.btn-ghost'));
    expect(defaultGhosts.length).toBeGreaterThan(0);
    expect(defaultGhosts[defaultGhosts.length - 1]?.textContent).toBe('login.password_signin');
    defaultView.unmount();

    // 2. Enabled enterprise plugin with LoginAuthExtension renders buttons before password ghost button and panel when switched
    const receivedProps: Array<Record<string, unknown>> = [];
    vi.resetModules();
    vi.doMock('@enterprise', () => ({
      enterprisePlugin: {
        enabled: true,
        LoginAuthExtension: (props: Record<string, unknown>) => {
          receivedProps.push(props);
          if (props.surface === 'buttons') {
            return (
              <button
                type="button"
                class="btn btn-ghost"
                data-testid="ee-login-ext-btn"
                onClick={() => (props.setMode as (m: string) => void)('custom-ext')}
              >
                Enterprise Auth Method
              </button>
            );
          }
          return (
            <div data-testid="ee-login-ext-panel">
              <button
                type="button"
                data-testid="ee-login-ext-back"
                onClick={() => (props.setMode as (m: string) => void)('buttons')}
              >
                Back
              </button>
            </div>
          );
        },
      },
    }));

    try {
      const { LoginPage: EnabledLoginPage } = await import('../../src/pages/LoginPage.js');
      const eeView = render(
        <EnabledLoginPage
          serverUrl="https://custom.example.com"
          completionMode="callback"
          onLogin={vi.fn()}
        />,
      );
      const ghosts = Array.from(eeView.container.querySelectorAll('button.btn-ghost'));
      expect(ghosts.length).toBeGreaterThanOrEqual(2);
      expect(ghosts[ghosts.length - 1]?.textContent).toBe('login.password_signin');
      expect(eeView.getByTestId('ee-login-ext-btn')).toBeDefined();

      expect(receivedProps[0]).toMatchObject({
        mode: 'buttons',
        surface: 'buttons',
        native: false,
        serverUrl: 'https://custom.example.com',
        loading: false,
        error: null,
        addAccountMode: false,
        emailAuthEnabled: false,
        rememberPassword: true,
      });
      expect(typeof receivedProps[0]?.setMode).toBe('function');
      expect(typeof receivedProps[0]?.setLoading).toBe('function');
      expect(typeof receivedProps[0]?.setError).toBe('function');
      expect(typeof receivedProps[0]?.onPersistRememberedCredentials).toBe('function');
      expect(typeof receivedProps[0]?.onCompleteWebLogin).toBe('function');
      expect(typeof receivedProps[0]?.onSubmitNativeCredentials).toBe('function');
      expect(typeof receivedProps[0]?.onAuthErrorMessage).toBe('function');

      // Clicking extension button switches mode to custom panel
      fireEvent.click(eeView.getByTestId('ee-login-ext-btn'));
      expect(await eeView.findByTestId('ee-login-ext-panel')).toBeDefined();
      expect(eeView.queryByText('login.password_signin')).toBeNull();

      // Returning mode to 'buttons' restores standard login options
      fireEvent.click(eeView.getByTestId('ee-login-ext-back'));
      expect(await eeView.findByText('login.password_signin')).toBeDefined();
      eeView.unmount();
    } finally {
      vi.doUnmock('@enterprise');
      vi.resetModules();
    }
  });

  it('gates GitHub and Google sign-in buttons from /api/auth/oauth/config and renders LanguageSwitcher', async () => {
    nativeState.value = false;
    localStorage.clear();
    const { apiFetch } = await import('../../src/api.js');
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/auth/oauth/config') {
        return { github: true, google: false };
      }
      return { emailAuthEnabled: false };
    });

    const view = render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} />);

    expect(view.container.querySelector('.login-card-toolbar select.lang-switcher')).toBeTruthy();
    expect(view.getByRole('button', { name: 'login.github_signin' })).toBeTruthy();
    await waitFor(() => {
      expect(view.queryByRole('button', { name: 'login.google_signin' })).toBeNull();
    });
    expect(view.getByRole('button', { name: 'login.github_signin' })).toBeTruthy();

    // Verify language switcher interactive switching on LoginPage.
    const langSelect = view.container.querySelector('select.lang-switcher') as HTMLSelectElement;
    expect(langSelect.value).toBe('system');
    fireEvent.change(langSelect, { target: { value: 'zh-CN' } });
    expect(localStorage.getItem('imcodes_lang')).toBe('zh-CN');
    expect(langSelect.value).toBe('zh-CN');
    fireEvent.change(langSelect, { target: { value: 'system' } });
    expect(localStorage.getItem('imcodes_lang')).toBeNull();
    expect(langSelect.value).toBe('system');

    view.unmount();
    vi.mocked(apiFetch).mockResolvedValue({ emailAuthEnabled: false });
  });

  it('hides both OAuth buttons when /api/auth/oauth/config reports false and keeps .login-inline-row on code rows', async () => {
    nativeState.value = false;
    const { apiFetch } = await import('../../src/api.js');
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/auth/oauth/config') {
        return { github: false, google: false };
      }
      return { emailAuthEnabled: true };
    });

    const view = render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} initialMode="password_register" />);
    await waitFor(() => {
      expect(view.getByPlaceholderText('login.email_code_placeholder')).toBeTruthy();
    });
    const codeInput = view.getByPlaceholderText('login.email_code_placeholder');
    expect(codeInput.parentElement?.classList.contains('login-inline-row')).toBe(true);

    // Switch back to buttons and confirm both OAuth providers stay hidden.
    fireEvent.click(view.getByRole('button', { name: 'common.cancel' }));
    fireEvent.click(view.getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => {
      expect(view.queryByRole('button', { name: 'login.github_signin' })).toBeNull();
      expect(view.queryByRole('button', { name: 'login.google_signin' })).toBeNull();
    });

    view.unmount();
    vi.mocked(apiFetch).mockResolvedValue({ emailAuthEnabled: false });
  });

  it('keeps onAuthErrorMessage and other LoginAuthExtension callback identities stable across re-renders without stale translations', async () => {
    nativeState.value = false;
    vi.resetModules();
    let currentLang = 'en';
    vi.doMock('react-i18next', () => ({
      useTranslation: () => ({
        t: (key: string) => `${currentLang}:${key}`,
      }),
    }));
    const captured: Array<Record<string, unknown>> = [];
    vi.doMock('@enterprise', () => ({
      enterprisePlugin: {
        enabled: true,
        LoginAuthExtension: (props: Record<string, unknown>) => {
          captured.push(props);
          return (
            <button
              type="button"
              data-testid="ee-stable-trigger"
              onClick={() => (props.setMode as (m: string) => void)('custom_mode')}
            >
              ext
            </button>
          );
        },
      },
    }));

    try {
      const { LoginPage: StableLoginPage } = await import('../../src/pages/LoginPage.js');
      const view = render(
        <StableLoginPage serverUrl="https://app.im.codes" completionMode="callback" onLogin={vi.fn()} />,
      );
      expect(captured.length).toBeGreaterThanOrEqual(1);
      const firstProps = captured[0]!;
      const firstErrMsgFn = firstProps.onAuthErrorMessage as (err: unknown) => string;
      expect(firstErrMsgFn(new Error('boom'))).toBe('en:login.login_failed');

      currentLang = 'ja';
      fireEvent.click(view.getByTestId('ee-stable-trigger'));
      await waitFor(() => expect(captured.length).toBeGreaterThanOrEqual(2));
      const latestProps = captured[captured.length - 1]!;
      expect(latestProps.onAuthErrorMessage).toBe(firstProps.onAuthErrorMessage);
      expect(latestProps.onCompleteWebLogin).toBe(firstProps.onCompleteWebLogin);
      expect(latestProps.onSubmitNativeCredentials).toBe(firstProps.onSubmitNativeCredentials);
      expect(latestProps.onPersistRememberedCredentials).toBe(firstProps.onPersistRememberedCredentials);
      expect(firstErrMsgFn(new Error('boom'))).toBe('ja:login.login_failed');

      view.unmount();
    } finally {
      vi.doUnmock('@enterprise');
      vi.doMock('react-i18next', () => ({
        useTranslation: () => ({ t: (key: string) => key }),
      }));
      vi.resetModules();
    }
  });

  it('moves GitHub sign-in to a compact bottom icon button when /api/auth/oauth/config returns githubPlacement: bottom', async () => {
    nativeState.value = false;
    const { apiFetch } = await import('../../src/api.js');
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/auth/oauth/config') {
        return { github: true, google: false, githubPlacement: 'bottom' };
      }
      return { emailAuthEnabled: false };
    });

    const view = render(<LoginPage serverUrl="https://app.im.codes" onLogin={vi.fn()} />);
    await waitFor(() => {
      expect(view.queryByTestId('login-github-bottom-btn')).toBeTruthy();
    });

    // Upper full-width GitHub button and disabled Google button are both omitted.
    const bottomBtn = view.getByTestId('login-github-bottom-btn') as HTMLButtonElement;
    expect(bottomBtn.getAttribute('type')).toBe('button');
    expect(bottomBtn.getAttribute('aria-label')).toBe('login.github_signin');
    expect(bottomBtn.getAttribute('title')).toBe('login.github_signin');
    expect(bottomBtn.classList.contains('login-github-bottom-btn')).toBe(true);
    expect(bottomBtn.textContent?.trim()).toBe('');
    expect(view.getAllByRole('button', { name: 'login.github_signin' })).toHaveLength(1);
    expect(view.queryByRole('button', { name: 'login.google_signin' })).toBeNull();

    // Bottom icon button appears after password sign-in button inside the card.
    const passwordBtn = view.getByRole('button', { name: 'login.password_signin' });
    expect(
      passwordBtn.compareDocumentPosition(bottomBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    view.unmount();
    vi.mocked(apiFetch).mockResolvedValue({ emailAuthEnabled: false });
  });
});
