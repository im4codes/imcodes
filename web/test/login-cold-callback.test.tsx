/** @vitest-environment jsdom */
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  consumePendingCallbackMock,
  startMock,
  exchangeNonceWithRetryMock,
  fetchEmailAuthConfigMock,
} = vi.hoisted(() => ({
  consumePendingCallbackMock: vi.fn(),
  startMock: vi.fn(),
  exchangeNonceWithRetryMock: vi.fn(),
  fetchEmailAuthConfigMock: vi.fn(async () => ({ emailAuthEnabled: false })),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

vi.mock('../src/native.js', () => ({
  isNative: () => true,
}));

vi.mock('../src/native-platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/native-platform.js')>();
  return {
    ...actual,
    getPcAppBridge: () => null,
  };
});

vi.mock('../src/plugins/auth-session.js', () => ({
  default: {
    start: (...args: unknown[]) => startMock(...args),
    consumePendingCallback: (...args: unknown[]) => consumePendingCallbackMock(...args),
  },
}));

vi.mock('../src/api.js', () => ({
  exchangeNonceWithRetry: (...args: unknown[]) => exchangeNonceWithRetryMock(...args),
  passkeyDesktopExchange: vi.fn(),
  passkeyLoginBegin: vi.fn(),
  passkeyLoginComplete: vi.fn(),
  passkeyRegisterBegin: vi.fn(),
  passkeyRegisterComplete: vi.fn(),
  passwordLogin: vi.fn(),
  passwordChange: vi.fn(),
  passwordRegister: vi.fn(),
}));

vi.mock('../src/api/email-auth.js', () => ({
  extractAuthErrorDetails: () => ({ code: null, retryAfterMs: null }),
  fetchEmailAuthConfig: (...args: unknown[]) => fetchEmailAuthConfigMock(...args),
  mapEmailAuthErrorCode: () => 'login.login_failed',
  passwordResetWithEmail: vi.fn(),
  sendEmailVerificationCode: vi.fn(),
}));

import { LoginPage } from '../src/pages/LoginPage.js';

describe('LoginPage Android cold-launch AuthSession callback recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('consumes retained cold imcodes://auth callback matching serverOrigin and submits exchanged credentials', async () => {
    consumePendingCallbackMock.mockResolvedValueOnce({
      callback: {
        url: 'imcodes://auth?nonce=cold-nonce-1',
        callbackScheme: 'imcodes',
        serverOrigin: 'https://code.example.com',
        attemptId: 'att-cold-1',
      },
    });
    exchangeNonceWithRetryMock.mockResolvedValueOnce({
      userId: 'user-42',
      apiKey: 'key-secret-42',
      keyId: 'kid-42',
    });
    const onCommitNativeLogin = vi.fn(async () => {});

    render(
      <LoginPage
        serverUrl="https://code.example.com"
        onCommitNativeLogin={onCommitNativeLogin}
        emailAuthEnabled={false}
      />,
    );

    await waitFor(() => {
      expect(consumePendingCallbackMock).toHaveBeenCalledWith({ host: 'auth' });
      expect(exchangeNonceWithRetryMock).toHaveBeenCalledWith('https://code.example.com', 'cold-nonce-1');
      expect(onCommitNativeLogin).toHaveBeenCalledWith(
        expect.objectContaining({
          serverUrl: 'https://code.example.com',
          userId: 'user-42',
          apiKey: 'key-secret-42',
          keyId: 'kid-42',
        }),
        expect.anything(),
      );
    });
    expect(startMock).not.toHaveBeenCalled();
  });

  it('ignores cold callback whose serverOrigin does not match the active LoginPage serverUrl', async () => {
    consumePendingCallbackMock.mockResolvedValueOnce({
      callback: {
        url: 'imcodes://auth?nonce=other-server-nonce',
        callbackScheme: 'imcodes',
        serverOrigin: 'https://other.example.com',
        attemptId: 'att-other',
      },
    });
    const onCommitNativeLogin = vi.fn(async () => {});

    render(
      <LoginPage
        serverUrl="https://code.example.com"
        onCommitNativeLogin={onCommitNativeLogin}
        emailAuthEnabled={false}
      />,
    );

    await waitFor(() => {
      expect(consumePendingCallbackMock).toHaveBeenCalledWith({ host: 'auth' });
    });
    expect(exchangeNonceWithRetryMock).not.toHaveBeenCalled();
    expect(onCommitNativeLogin).not.toHaveBeenCalled();
  });

  it('stays idle when no pending cold callback exists', async () => {
    consumePendingCallbackMock.mockResolvedValueOnce({ callback: null });
    const onCommitNativeLogin = vi.fn(async () => {});

    render(
      <LoginPage
        serverUrl="https://code.example.com"
        onCommitNativeLogin={onCommitNativeLogin}
        emailAuthEnabled={false}
      />,
    );

    await waitFor(() => {
      expect(consumePendingCallbackMock).toHaveBeenCalledWith({ host: 'auth' });
    });
    expect(exchangeNonceWithRetryMock).not.toHaveBeenCalled();
    expect(onCommitNativeLogin).not.toHaveBeenCalled();
  });

  it('publishes mounted state in layout phase and reports busy synchronously before passive effects when opening auth panels', () => {
    consumePendingCallbackMock.mockResolvedValueOnce({ callback: null });
    const events: string[] = [];
    const onMountedChange = vi.fn((mounted: boolean) => {
      events.push(`mounted:${mounted}`);
    });
    const onInteractiveStateChange = vi.fn((busy: boolean) => {
      events.push(`busy:${busy}`);
    });

    const view = render(
      <LoginPage
        serverUrl="https://code.example.com"
        emailAuthEnabled={false}
        onMountedChange={onMountedChange}
        onInteractiveStateChange={onInteractiveStateChange}
      />,
    );

    expect(onMountedChange).toHaveBeenCalledWith(true);
    expect(events[0]).toBe('mounted:true');
    expect(onInteractiveStateChange).toHaveBeenLastCalledWith(false);

    // Call native click() directly (outside act()) to prove busy=true publishes synchronously
    // inside the click event handler before Preact passive effects flush.
    const qrBtn = view.getByTestId('login-qr-btn');
    qrBtn.click();
    expect(onInteractiveStateChange).toHaveBeenLastCalledWith(true);

    // Unmounting clears both flags synchronously in layout cleanup
    view.unmount();
    expect(onInteractiveStateChange).toHaveBeenLastCalledWith(false);
    expect(onMountedChange).toHaveBeenLastCalledWith(false);
  });
});
