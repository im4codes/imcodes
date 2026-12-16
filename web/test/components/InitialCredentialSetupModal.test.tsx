/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const startRegistrationMock = vi.fn();
const cancelCeremonyMock = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: (...args: unknown[]) => startRegistrationMock(...args),
  WebAuthnAbortService: { cancelCeremony: (...args: unknown[]) => cancelCeremonyMock(...args) },
}));

const passwordSetupDirectMock = vi.fn();
const passkeyRegisterBeginMock = vi.fn();
const passkeyRegisterCompleteMock = vi.fn();
const authSessionStartMock = vi.fn();
const getAuthKeyMock = vi.fn();
const nativeState = vi.hoisted(() => ({ value: false }));

const { MockApiError } = vi.hoisted(() => {
  class MockApiError extends Error {
    constructor(
      public status: number,
      public body: string,
      public code: string | null = null,
    ) {
      super(`API ${status}: ${code ?? body}`);
    }
  }
  return { MockApiError };
});

vi.mock('../../src/api.js', () => ({
  ApiError: MockApiError,
  passwordSetupDirect: (...args: unknown[]) => passwordSetupDirectMock(...args),
  passkeyRegisterBegin: (...args: unknown[]) => passkeyRegisterBeginMock(...args),
  passkeyRegisterComplete: (...args: unknown[]) => passkeyRegisterCompleteMock(...args),
  getApiBaseUrl: () => 'https://app.im.codes',
}));

vi.mock('../../src/native.js', () => ({
  isNative: () => nativeState.value,
}));

vi.mock('../../src/plugins/auth-session.js', () => ({
  default: { start: (...args: unknown[]) => authSessionStartMock(...args) },
}));

vi.mock('../../src/biometric-auth.js', () => ({
  getAuthKey: (...args: unknown[]) => getAuthKeyMock(...args),
}));

import { InitialCredentialSetupModal } from '../../src/components/InitialCredentialSetupModal.js';

describe('InitialCredentialSetupModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeState.value = false;
    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        create: vi.fn(),
        get: vi.fn(),
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'credentials');
    vi.unstubAllGlobals();
    cleanup();
  });

  it('does not render when closed, and allows direct password setup with prefilled username when open', async () => {
    const onPasswordSetupSuccess = vi.fn();
    const onPasskeyAdded = vi.fn();
    const onLogout = vi.fn();

    const closed = render(
      <InitialCredentialSetupModal
        open={false}
        initialUsername="u_123456"
        onPasswordSetupSuccess={onPasswordSetupSuccess}
        onPasskeyAdded={onPasskeyAdded}
        onLogout={onLogout}
      />,
    );
    expect(screen.queryByTestId('initial-credential-setup-modal')).toBeNull();
    closed.unmount();

    passwordSetupDirectMock.mockResolvedValue({
      ok: true,
      user: { username: 'alice.custom', has_password: true, has_passkey: false },
    });

    render(
      <InitialCredentialSetupModal
        open
        initialUsername="u_123456"
        onPasswordSetupSuccess={onPasswordSetupSuccess}
        onPasskeyAdded={onPasskeyAdded}
        onLogout={onLogout}
      />,
    );

    const usernameInput = screen.getByPlaceholderText('settings.username_placeholder') as HTMLInputElement;
    expect(usernameInput.value).toBe('u_123456');

    fireEvent.input(usernameInput, { target: { value: 'Alice.Custom' } });
    fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'initial_setup.password_submit' }));

    await waitFor(() => {
      expect(passwordSetupDirectMock).toHaveBeenCalledWith('alice.custom', 'Strong-Pass-123');
      expect(onPasswordSetupSuccess).toHaveBeenCalledWith({ username: 'alice.custom', hasPassword: true });
    });

    fireEvent.click(screen.getByRole('button', { name: 'initial_setup.sign_out' }));
    expect(onLogout).toHaveBeenCalledOnce();
  });

  it('supports adding a passkey in both Web browser and Native app modes', async () => {
    const onPasskeyAdded = vi.fn();
    passkeyRegisterBeginMock.mockResolvedValue({ challengeId: 'cid-modal-1', rp: { id: 'app.im.codes' } });
    startRegistrationMock.mockResolvedValue({ id: 'cred-modal-1' });
    passkeyRegisterCompleteMock.mockResolvedValue(undefined);

    const { unmount } = render(
      <InitialCredentialSetupModal
        open
        initialUsername="u_123456"
        serverUrl="https://app.im.codes"
        onPasswordSetupSuccess={vi.fn()}
        onPasskeyAdded={onPasskeyAdded}
        onLogout={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'initial_setup.option_passkey' }));
    fireEvent.input(screen.getByPlaceholderText('passkey.device_name_placeholder'), { target: { value: 'MacBook Air' } });
    fireEvent.click(screen.getByRole('button', { name: 'initial_setup.passkey_submit' }));

    await waitFor(() => {
      expect(passkeyRegisterBeginMock).toHaveBeenCalledOnce();
      expect(startRegistrationMock).toHaveBeenCalledOnce();
      expect(passkeyRegisterCompleteMock).toHaveBeenCalledWith('cid-modal-1', { id: 'cred-modal-1' }, 'MacBook Air');
      expect(onPasskeyAdded).toHaveBeenCalledOnce();
    });
    unmount();

    // Native Capacitor mode launches ASWebAuthenticationSession with action=passkey_add
    nativeState.value = true;
    getAuthKeyMock.mockResolvedValue('deck_native_modal_key');
    authSessionStartMock.mockResolvedValue({ url: 'imcodes://passkey-add?ok=1' });

    render(
      <InitialCredentialSetupModal
        open
        initialUsername="u_123456"
        serverUrl="https://app.im.codes"
        onPasswordSetupSuccess={vi.fn()}
        onPasskeyAdded={onPasskeyAdded}
        onLogout={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'initial_setup.option_passkey' }));
    fireEvent.input(screen.getByPlaceholderText('passkey.device_name_placeholder'), { target: { value: 'iPad Pro' } });
    fireEvent.click(screen.getByRole('button', { name: 'initial_setup.passkey_submit' }));

    await waitFor(() => {
      expect(authSessionStartMock).toHaveBeenCalledOnce();
      expect(onPasskeyAdded).toHaveBeenCalledTimes(2);
    });
    const launchedUrl = new URL(authSessionStartMock.mock.calls[0][0].url);
    expect(launchedUrl.searchParams.get('action')).toBe('passkey_add');
    expect(launchedUrl.origin).toBe('https://app.im.codes');
  });
});
