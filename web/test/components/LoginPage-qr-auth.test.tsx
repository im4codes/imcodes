/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { QR_AUTH_MODE, QR_AUTH_STATUS } from '../../../shared/anonymous-qr-auth.js';

const nativeState = vi.hoisted(() => ({ value: false }));
const {
  createQrAuthLoginMock,
  pollQrAuthMock,
  exchangeQrAuthMock,
} = vi.hoisted(() => ({
  createQrAuthLoginMock: vi.fn(),
  pollQrAuthMock: vi.fn(),
  exchangeQrAuthMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => opts?.time ? `${key}:${opts.time}` : key }),
}));

vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
}));

vi.mock('../../src/native.js', () => ({
  isNative: () => nativeState.value,
}));

vi.mock('../../src/api/qr-auth.js', () => ({
  createQrAuthLogin: (...args: unknown[]) => createQrAuthLoginMock(...args),
  pollQrAuth: (...args: unknown[]) => pollQrAuthMock(...args),
  exchangeQrAuth: (...args: unknown[]) => exchangeQrAuthMock(...args),
}));

import * as api from '../../src/api.js';
import { LoginPage } from '../../src/pages/LoginPage.js';

describe('LoginPage QR login flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    nativeState.value = false;
    delete (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    delete (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
  });

  it('renders a single QR entry in password mode', () => {
    render(<LoginPage initialMode="password" emailAuthEnabled={false} oauthProviders={{ github: false, google: false }} />);
    expect(screen.getAllByTestId('login-qr-btn')).toHaveLength(1);
  });

  it.each(['response', 'commit'] as const)('releases native password UI after external invalidation at %s', async (stage) => {
    vi.useRealTimers();
    nativeState.value = true;
    let current = true;
    let resolve!: (value: Awaited<ReturnType<typeof api.passwordLogin>>) => void;
    let finishCommit!: () => void;
    const response = { ok: true, userId: 'user', apiKey: 'key', keyId: 'kid' };
    const login = vi.spyOn(api, 'passwordLogin').mockImplementation(() => new Promise((r) => { resolve = r; }));
    const commit = vi.fn(() => new Promise<void>((r) => { finishCommit = r; }));
    const finish = vi.fn();
    try {
      render(<LoginPage initialMode="password" serverUrl="https://native.example" emailAuthEnabled={false}
        oauthProviders={{ github: false, google: false }} onCommitNativeLogin={commit}
        beginAuthAttempt={() => ({ isCurrent: () => current, finish })} />);
      fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
      fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'SecretPass1!' } });
      fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
      expect(screen.getByRole('button', { name: 'common.loading' }).hasAttribute('disabled')).toBe(true);
      if (stage === 'response') current = false;
      await act(async () => resolve(response));
      if (stage === 'commit') {
        await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
        current = false;
        await act(async () => finishCommit());
      }
      await waitFor(() => expect(screen.getByRole('button', { name: 'login.signin' }).hasAttribute('disabled')).toBe(false));
      expect(finish).toHaveBeenCalledTimes(1);
      expect(commit).toHaveBeenCalledTimes(stage === 'commit' ? 1 : 0);
    } finally { login.mockRestore(); }
  });

  it('renders uqr SVG with 5-minute countdown and completes Web & PC App browser-cookie login', async () => {
    const now = Date.now();
    createQrAuthLoginMock.mockResolvedValue({
      sessionId: '0123456789abcdef0123456789abcdef',
      qrSecret: 'AbCdEfGhIjKlMnOpQrStUvWx',
      pollSecret: 'PollSecretValue123456789012',
      qrUrl: 'https://app.im.codes/qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
      qrDeepLink: 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
      expiresAt: now + 300_000,
      mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
    });
    pollQrAuthMock
      .mockResolvedValueOnce({ ok: true, status: QR_AUTH_STATUS.PENDING, expiresAt: now + 300_000 })
      .mockResolvedValueOnce({
        ok: true,
        status: QR_AUTH_STATUS.CONFIRMED,
        claimed: false,
        serverId: null,
        nodeId: null,
        teamId: null,
        loginExchangeCode: 'ExchangeCodeSecret123456789012',
      });
    exchangeQrAuthMock.mockResolvedValue({
      ok: true,
      userId: 'user-web-1',
      serverId: null,
      nodeId: null,
    });

    const onLogin = vi.fn();
    const onCommitNativeLogin = vi.fn();

    render(
      <LoginPage
        emailAuthEnabled={false}
        completionMode="callback"
        onLogin={onLogin}
        onCommitNativeLogin={onCommitNativeLogin}
      />,
    );

    fireEvent.click(screen.getByTestId('login-qr-btn'));

    await waitFor(() => expect(screen.getByTestId('login-qr-svg')).toBeTruthy());
    expect(screen.getByTestId('login-qr-svg').getAttribute('data-qr-value')).toContain('/qr-auth?s=');
    expect(screen.getByTestId('login-qr-svg').querySelector('path')?.getAttribute('d')).toBeTruthy();
    expect(screen.getByTestId('login-qr-countdown').textContent).toContain('5:00');

    // Poll 1: pending
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollQrAuthMock).toHaveBeenCalledTimes(1);

    // Poll 2: confirmed -> exchanges with browserSession=true -> completeWebLogin
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1));
    expect(exchangeQrAuthMock).toHaveBeenCalledWith({
      sessionId: '0123456789abcdef0123456789abcdef',
      pollSecret: 'PollSecretValue123456789012',
      loginExchangeCode: 'ExchangeCodeSecret123456789012',
      browserSession: true,
    });
    expect(onCommitNativeLogin).not.toHaveBeenCalled();
  });

  it('completes Capacitor native QR login via onCommitNativeLogin with apiKey payload', async () => {
    nativeState.value = true;
    const now = Date.now();
    createQrAuthLoginMock.mockResolvedValue({
      sessionId: 'fedcba9876543210fedcba9876543210',
      qrSecret: 'ZyXwVuTsRqPoNmLkJiHgFeDc',
      pollSecret: 'NativePollSecret123456789012',
      qrUrl: 'https://app.im.codes/qr-auth?s=fedcba9876543210fedcba9876543210&t=ZyXwVuTsRqPoNmLkJiHgFeDc',
      qrDeepLink: 'imcodes://qr-auth?s=fedcba9876543210fedcba9876543210&t=ZyXwVuTsRqPoNmLkJiHgFeDc',
      expiresAt: now + 300_000,
      mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
    });
    pollQrAuthMock.mockResolvedValueOnce({
      ok: true,
      status: QR_AUTH_STATUS.CONFIRMED,
      claimed: true,
      serverId: 'srv-1',
      nodeId: '1234567890',
      teamId: null,
      loginExchangeCode: 'NativeExchangeCode123456789012',
    });
    exchangeQrAuthMock.mockResolvedValue({
      ok: true,
      apiKey: 'deck_native_qr_key',
      keyId: 'key-qr-1',
      userId: 'user-native-1',
      serverId: 'srv-1',
      nodeId: '1234567890',
    });

    const onCommitNativeLogin = vi.fn(async () => {});

    render(
      <LoginPage
        serverUrl="https://app.im.codes"
        emailAuthEnabled={false}
        onCommitNativeLogin={onCommitNativeLogin}
      />,
    );

    fireEvent.click(screen.getByTestId('login-qr-btn'));
    await waitFor(() => expect(screen.getByTestId('login-qr-svg')).toBeTruthy());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    await waitFor(() => expect(onCommitNativeLogin).toHaveBeenCalledTimes(1));
    expect(exchangeQrAuthMock).toHaveBeenCalledWith({
      sessionId: 'fedcba9876543210fedcba9876543210',
      pollSecret: 'NativePollSecret123456789012',
      loginExchangeCode: 'NativeExchangeCode123456789012',
      browserSession: false,
    });
    expect(onCommitNativeLogin).toHaveBeenCalledWith(
      {
        serverUrl: 'https://app.im.codes',
        userId: 'user-native-1',
        apiKey: 'deck_native_qr_key',
        keyId: 'key-qr-1',
      },
      expect.anything(),
    );
  });

  it('shows expired overlay and refreshes QR session cleanly, and stops polling on back/unmount', async () => {
    const now = Date.now();
    createQrAuthLoginMock
      .mockResolvedValueOnce({
        sessionId: '0123456789abcdef0123456789abcdef',
        qrSecret: 'AbCdEfGhIjKlMnOpQrStUvWx',
        pollSecret: 'PollSecretValue123456789012',
        qrUrl: 'https://app.im.codes/qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
        qrDeepLink: 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
        expiresAt: now + 300_000,
        mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
      })
      .mockResolvedValueOnce({
        sessionId: '11111111111111111111111111111111',
        qrSecret: 'SecondQrSecretValue123456',
        pollSecret: 'SecondPollSecretValue12345',
        qrUrl: 'https://app.im.codes/qr-auth?s=11111111111111111111111111111111&t=SecondQrSecretValue123456',
        qrDeepLink: 'imcodes://qr-auth?s=11111111111111111111111111111111&t=SecondQrSecretValue123456',
        expiresAt: now + 300_000,
        mode: QR_AUTH_MODE.LOGIN_AND_CLAIM,
      });
    pollQrAuthMock.mockResolvedValueOnce({ ok: true, status: QR_AUTH_STATUS.EXPIRED });

    const view = render(<LoginPage emailAuthEnabled={false} completionMode="callback" onLogin={vi.fn()} />);
    fireEvent.click(screen.getByTestId('login-qr-btn'));
    await waitFor(() => expect(screen.getByTestId('login-qr-svg')).toBeTruthy());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await waitFor(() => expect(screen.getByTestId('login-qr-expired')).toBeTruthy());

    fireEvent.click(screen.getByTestId('login-qr-refresh-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('login-qr-svg').getAttribute('data-qr-value')).toContain('11111111111111111111111111111111'),
    );

    const pollsBeforeBack = pollQrAuthMock.mock.calls.length;
    fireEvent.click(screen.getByTestId('login-qr-back-btn'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(pollQrAuthMock.mock.calls.length).toBe(pollsBeforeBack);

    view.unmount();
  });
});
