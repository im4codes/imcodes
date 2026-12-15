/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { startAuthentication } from '@simplewebauthn/browser';
import { LoginPage } from '../../src/pages/LoginPage.js';
import { DESKTOP_PASSKEY_EXCHANGE_PATH } from '../../../shared/passkey-desktop.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
}));

vi.mock('../../src/native.js', () => ({
  isNative: () => false,
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('LoginPage Electron PC App passkey bridge flow', () => {
  const originalPublicKeyCredential = window.PublicKeyCredential;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    delete (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      writable: true,
      value: originalPublicKeyCredential,
    });
    localStorage.clear();
  });

  it('uses __IMCODES_PC_APP__.auth for passkey login even when PublicKeyCredential is missing, exchanges nonce, and completes login', async () => {
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const startPasskeyAuth = vi.fn(async () => ({ ok: true, nonce: 'desktop-nonce-1', userId: 'u1' }));
    const cancelPasskeyAuth = vi.fn(async () => true);
    (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'darwin',
      auth: { startPasskeyAuth, cancelPasskeyAuth },
    };

    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === DESKTOP_PASSKEY_EXCHANGE_PATH) {
        expect(init?.method).toBe('POST');
        expect(init?.body).toBe(JSON.stringify({ nonce: 'desktop-nonce-1' }));
        return jsonResponse({ ok: true, userId: 'u1' });
      }
      return jsonResponse({ error: 'unexpected_url' }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onLogin = vi.fn();

    render(<LoginPage serverUrl="https://app.im.codes" emailAuthEnabled={false} oauthProviders={{ github: true, google: true }} completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));

    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1));
    expect(startPasskeyAuth).toHaveBeenCalledWith({ action: 'login' });
    expect(startAuthentication).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses __IMCODES_PC_APP__.auth for passkey registration with displayName and deviceName', async () => {
    const startPasskeyAuth = vi.fn(async () => ({ ok: true, nonce: 'desktop-nonce-reg', userId: 'u2' }));
    (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'win32',
      auth: { startPasskeyAuth, cancelPasskeyAuth: vi.fn(async () => true) },
    };

    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, userId: 'u2' }));
    vi.stubGlobal('fetch', fetchMock);
    const onLogin = vi.fn();

    render(<LoginPage serverUrl="https://app.im.codes" emailAuthEnabled={false} oauthProviders={{ github: true, google: true }} completionMode="callback" onLogin={onLogin} />);
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_create' }));
    fireEvent.input(screen.getByPlaceholderText('login.display_name_placeholder'), { target: { value: 'Alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.device_name_placeholder'), { target: { value: 'Windows Laptop' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_register_btn' }));

    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1));
    expect(startPasskeyAuth).toHaveBeenCalledWith({
      action: 'register',
      displayName: 'Alice',
      deviceName: 'Windows Laptop',
    });
    expect(fetchMock).toHaveBeenCalledWith(DESKTOP_PASSKEY_EXCHANGE_PATH, expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ nonce: 'desktop-nonce-reg' }),
    }));
  });

  it('handles cancel silently, maps invalid_or_expired_nonce cleanly without refresh loop, and cancels in-flight ceremony on unmount', async () => {
    let resolvePending!: (value: { ok: boolean; error?: string }) => void;
    const startPasskeyAuth = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'cancelled' })
      .mockResolvedValueOnce({ ok: true, nonce: 'bad-nonce' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolvePending = resolve; }));
    const cancelPasskeyAuth = vi.fn(async () => true);

    (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      platform: 'darwin',
      auth: { startPasskeyAuth, cancelPasskeyAuth },
    };

    const fetchMock = vi.fn(async () => jsonResponse({ error: 'invalid_or_expired_nonce' }, 401));
    vi.stubGlobal('fetch', fetchMock);

    const view = render(<LoginPage serverUrl="https://app.im.codes" emailAuthEnabled={false} oauthProviders={{ github: true, google: true }} completionMode="callback" onLogin={vi.fn()} />);

    // 1. Cancel shows no error
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    await waitFor(() => expect(startPasskeyAuth).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('login.passkey_error')).toBeNull();
    expect(screen.queryByText('login.nonce_exchange_failed')).toBeNull();

    // 2. Rejected exchange shows login.nonce_exchange_failed and never hits /api/auth/refresh
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    await waitFor(() => expect(screen.getByText('login.nonce_exchange_failed')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Unmount while ceremony is pending invokes cancelPasskeyAuth
    fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));
    await waitFor(() => expect(startPasskeyAuth).toHaveBeenCalledTimes(3));
    view.unmount();
    expect(cancelPasskeyAuth).toHaveBeenCalledTimes(1);
    resolvePending({ ok: false, error: 'cancelled' });
  });

  it('preserves standard browser WebAuthn flow when __IMCODES_PC_APP__ bridge is absent', async () => {
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      writable: true,
      value: function MockPublicKeyCredential() {},
    });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: vi.fn(), create: vi.fn() },
    });
    try {
      vi.mocked(startAuthentication).mockResolvedValueOnce({ id: 'cred-1' } as never);
      const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
        if (String(url).includes('/login/begin')) return jsonResponse({ challengeId: 'ch-1', challenge: 'abc' });
        return jsonResponse({ ok: true });
      });
      vi.stubGlobal('fetch', fetchMock);
      const onLogin = vi.fn();

      render(<LoginPage serverUrl="https://app.im.codes" emailAuthEnabled={false} oauthProviders={{ github: true, google: true }} completionMode="callback" onLogin={onLogin} />);
      fireEvent.click(screen.getByRole('button', { name: 'login.passkey_signin' }));

      await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1));
      expect(startAuthentication).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(navigator, 'credentials');
    }
  });
});
