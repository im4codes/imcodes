/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { apiFetch } from '../../src/api.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const startAuthenticationMock = vi.fn();
const startRegistrationMock = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthenticationMock(...args),
  startRegistration: (...args: unknown[]) => startRegistrationMock(...args),
}));

const updateDisplayNameMock = vi.fn();
const passwordChangeMock = vi.fn();
const passkeyVerifyBeginMock = vi.fn();
const passwordSetupDirectMock = vi.fn();
const passwordSetupWithPasskeyMock = vi.fn();
const listPasskeysMock = vi.fn();
const deletePasskeyMock = vi.fn();
const passkeyRegisterBeginMock = vi.fn();
const passkeyRegisterCompleteMock = vi.fn();
const authSessionStartMock = vi.fn();
const getAuthKeyMock = vi.fn();
const getUserPrefMock = vi.fn();
const saveUserPrefMock = vi.fn();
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
  apiFetch: vi.fn().mockResolvedValue({ ok: false }),
  updateDisplayName: (...args: unknown[]) => updateDisplayNameMock(...args),
  passwordChange: (...args: unknown[]) => passwordChangeMock(...args),
  passkeyVerifyBegin: (...args: unknown[]) => passkeyVerifyBeginMock(...args),
  passwordSetupDirect: (...args: unknown[]) => passwordSetupDirectMock(...args),
  passwordSetupWithPasskey: (...args: unknown[]) => passwordSetupWithPasskeyMock(...args),
  listPasskeys: (...args: unknown[]) => listPasskeysMock(...args),
  deletePasskey: (...args: unknown[]) => deletePasskeyMock(...args),
  passkeyRegisterBegin: (...args: unknown[]) => passkeyRegisterBeginMock(...args),
  passkeyRegisterComplete: (...args: unknown[]) => passkeyRegisterCompleteMock(...args),
  getUserPref: (...args: unknown[]) => getUserPrefMock(...args),
  saveUserPref: (...args: unknown[]) => saveUserPrefMock(...args),
  onUserPrefChanged: vi.fn(() => () => {}),
}));

vi.mock('../../src/native.js', () => ({
  isNative: () => nativeState.value,
  isValidServerUrl: (url: string) => url.startsWith('https://'),
}));
vi.mock('../../src/plugins/auth-session.js', () => ({
  default: { start: (...args: unknown[]) => authSessionStartMock(...args) },
}));
vi.mock('../../src/biometric-auth.js', () => ({
  getAuthKey: (...args: unknown[]) => getAuthKeyMock(...args),
}));

import { SettingsPage } from '../../src/pages/SettingsPage.js';
import { __resetPrefCacheForTests } from '../../src/hooks/usePref.js';
import { PREF_KEY_AUTO_DICTATE_ON_FOCUS } from '../../src/constants/prefs.js';

describe('SettingsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetPrefCacheForTests();
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockResolvedValue(undefined);
    nativeState.value = false;
    listPasskeysMock.mockResolvedValue({ credentials: [] });
  });

  afterEach(() => {
    __resetPrefCacheForTests();
    cleanup();
  });

  it('renders password setup flow for passkey-only accounts and completes it after passkey verification', async () => {
    passkeyVerifyBeginMock.mockResolvedValue({ challengeId: 'cid-1', foo: 'bar' });
    startAuthenticationMock.mockResolvedValue({ id: 'cred-1' });
    passwordSetupWithPasskeyMock.mockResolvedValue({
      ok: true,
      user: { username: 'alice', has_password: true },
    });
    const onUserAuthUpdated = vi.fn();

    render(
      <SettingsPage
        displayName="Alice"
        username={null}
        hasPassword={false}
        serverUrl="https://app.im.codes"
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={onUserAuthUpdated}
      />,
    );

    expect(screen.getByText('settings.set_password_login')).toBeDefined();
    expect(screen.getByText('passkey.title')).toBeDefined();

    fireEvent.input(screen.getByPlaceholderText('settings.username_placeholder'), { target: { value: 'Alice.Name' } });
    fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'Strong-Pass-123' } });

    fireEvent.click(screen.getByRole('button', { name: 'settings.set_password_btn' }));

    await waitFor(() => {
      expect(passkeyVerifyBeginMock).toHaveBeenCalledOnce();
      expect(startAuthenticationMock).toHaveBeenCalledOnce();
      expect(passwordSetupWithPasskeyMock).toHaveBeenCalledWith('alice.name', 'Strong-Pass-123', 'cid-1', { id: 'cred-1' });
      expect(onUserAuthUpdated).toHaveBeenCalledWith({ username: 'alice', hasPassword: true });
    });
  });

  it('renders password change flow and PasskeyManager on the Security tab', async () => {
    listPasskeysMock.mockResolvedValue({
      credentials: [{ id: 'cred-1', deviceName: 'MacBook Pro', createdAt: 1700000000000, lastUsedAt: null }],
    });

    render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword
        serverUrl="https://app.im.codes"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    expect(screen.getByText('alice')).toBeDefined();
    expect(screen.queryByText('settings.change_password')).toBeNull();
    expect(screen.queryByText('passkey.title')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'settings.tab_security' }));
    expect(screen.getByText('settings.change_password')).toBeDefined();
    expect(screen.queryByText('settings.set_password_login')).toBeNull();
    expect(screen.getByText('passkey.title')).toBeDefined();
    expect(await screen.findByText('MacBook Pro')).toBeDefined();
  });

  it('isolates Profile, Notifications, Security, and User Guide sections across 4 independent tabs and resets scroll', () => {
    render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword
        serverUrl="https://app.im.codes"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    const profileTab = screen.getByRole('tab', { name: 'settings.tab_profile' });
    const notificationsTab = screen.getByRole('tab', { name: 'settings.tab_notifications' });
    const securityTab = screen.getByRole('tab', { name: 'settings.tab_security' });
    const guideTab = screen.getByRole('tab', { name: 'settings.tab_guide' });
    const scroll = screen.getByTestId('settings-page-scroll');

    expect(profileTab.getAttribute('aria-selected')).toBe('true');
    expect(notificationsTab.getAttribute('aria-selected')).toBe('false');
    expect(securityTab.getAttribute('aria-selected')).toBe('false');
    expect(guideTab.getAttribute('aria-selected')).toBe('false');

    // Profile tab: Account identity + legal footer only
    expect(screen.getByRole('tabpanel', { name: 'settings.tab_profile' })).toBeDefined();
    expect(screen.getByText('settings.account_identity')).toBeDefined();
    expect(screen.getByText('settings.privacy_policy')).toBeDefined();
    expect(screen.getByText('settings.terms_of_service')).toBeDefined();
    expect(screen.queryByTestId('push-notification-settings-card')).toBeNull();
    expect(screen.queryByText('settings.change_password')).toBeNull();
    expect(screen.queryByText('passkey.title')).toBeNull();
    expect(screen.queryByTestId('guide-page')).toBeNull();
    expect(screen.queryByText('settings.team_discussion_title')).toBeNull();

    // Notifications tab: Push Notification Preferences only
    scroll.scrollTop = 120;
    fireEvent.click(notificationsTab);
    expect(notificationsTab.getAttribute('aria-selected')).toBe('true');
    expect(profileTab.getAttribute('aria-selected')).toBe('false');
    expect(scroll.scrollTop).toBe(0);
    expect(screen.getByRole('tabpanel', { name: 'settings.tab_notifications' })).toBeDefined();
    expect(screen.getByTestId('push-notification-settings-card')).toBeDefined();
    expect(screen.queryByText('settings.account_identity')).toBeNull();
    expect(screen.queryByText('settings.privacy_policy')).toBeNull();
    expect(screen.queryByText('settings.change_password')).toBeNull();
    expect(screen.queryByText('passkey.title')).toBeNull();
    expect(screen.queryByTestId('guide-page')).toBeNull();

    // Security tab: Password + PasskeyManager only
    scroll.scrollTop = 80;
    fireEvent.click(securityTab);
    expect(securityTab.getAttribute('aria-selected')).toBe('true');
    expect(scroll.scrollTop).toBe(0);
    expect(screen.getByRole('tabpanel', { name: 'settings.tab_security' })).toBeDefined();
    expect(screen.getByText('settings.change_password')).toBeDefined();
    expect(screen.getByText('passkey.title')).toBeDefined();
    expect(screen.queryByText('settings.account_identity')).toBeNull();
    expect(screen.queryByTestId('push-notification-settings-card')).toBeNull();
    expect(screen.queryByTestId('guide-page')).toBeNull();

    // User Guide tab: GuidePage only
    scroll.scrollTop = 60;
    fireEvent.click(guideTab);
    expect(guideTab.getAttribute('aria-selected')).toBe('true');
    expect(scroll.scrollTop).toBe(0);
    expect(screen.getByRole('tabpanel', { name: 'settings.tab_guide' })).toBeDefined();
    expect(screen.getByTestId('guide-page')).toBeDefined();
    expect(screen.getByText('guide.sections.team.title')).toBeDefined();
    expect(screen.queryByText('settings.account_identity')).toBeNull();
    expect(screen.queryByTestId('push-notification-settings-card')).toBeNull();
    expect(screen.queryByText('settings.change_password')).toBeNull();
    expect(screen.queryByText('passkey.title')).toBeNull();
  });

  it('establishes a bounded mobile-first scroll container with safe-area bottom padding', () => {
    render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword
        serverUrl="https://app.im.codes"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    const scroll = screen.getByTestId('settings-page-scroll');
    expect(scroll.style.overflowY).toBe('auto');
    expect(scroll.style.minHeight).toBe('0px');
    expect(scroll.style.touchAction).toBe('pan-y');
    const inner = scroll.firstElementChild as HTMLElement | null;
    expect(inner?.style.paddingBottom).toContain('--sab');
  });

  it('maps structured API error codes for password setup', async () => {
    passkeyVerifyBeginMock.mockResolvedValue({ challengeId: 'cid-1', foo: 'bar' });
    startAuthenticationMock.mockResolvedValue({ id: 'cred-1' });
    passwordSetupWithPasskeyMock.mockRejectedValue(new MockApiError(409, '{"error":"username_taken"}', 'username_taken'));

    render(
      <SettingsPage
        displayName="Alice"
        username={null}
        hasPassword={false}
        serverUrl="https://app.im.codes"
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    fireEvent.input(screen.getByPlaceholderText('settings.username_placeholder'), { target: { value: 'Alice.Name' } });
    fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.set_password_btn' }));

    expect(await screen.findByText('settings.username_taken')).toBeDefined();
  });

  it('shows a generic error when the API error code is unknown', async () => {
    passkeyVerifyBeginMock.mockResolvedValue({ challengeId: 'cid-1', foo: 'bar' });
    startAuthenticationMock.mockResolvedValue({ id: 'cred-1' });
    passwordSetupWithPasskeyMock.mockRejectedValue(new MockApiError(500, '{"error":"unexpected"}', null));

    render(
      <SettingsPage
        displayName="Alice"
        username={null}
        hasPassword={false}
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    fireEvent.input(screen.getByPlaceholderText('settings.username_placeholder'), { target: { value: 'Alice.Name' } });
    fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.set_password_btn' }));

    expect(await screen.findByText('settings.password_setup_error')).toBeDefined();
  });

  it('runs native passkey password setup flow through AuthSession', async () => {
    nativeState.value = true;
    getAuthKeyMock.mockResolvedValue('deck_key_123');
    authSessionStartMock.mockResolvedValue({ url: 'imcodes://password-setup?ok=1&username=alice.name' });
    const onUserAuthUpdated = vi.fn();

    render(
      <SettingsPage
        displayName="Alice"
        username={null}
        hasPassword={false}
        serverUrl="https://app.im.codes"
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={onUserAuthUpdated}
      />,
    );

    fireEvent.input(screen.getByPlaceholderText('settings.username_placeholder'), { target: { value: 'Alice.Name' } });
    fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.set_password_btn' }));

    await waitFor(() => {
      expect(getAuthKeyMock).toHaveBeenCalledOnce();
      expect(authSessionStartMock).toHaveBeenCalledOnce();
      expect(onUserAuthUpdated).toHaveBeenCalledWith({ username: 'alice.name', hasPassword: true });
    });
    const authSessionArg = authSessionStartMock.mock.calls[0]?.[0] as { url: string; callbackScheme: string };
    expect(authSessionArg.callbackScheme).toBe('imcodes');
    expect(authSessionArg.url).toContain('/?');
    expect(authSessionArg.url).toContain('action=password_setup');
    expect(authSessionArg.url).toContain('native_callback=imcodes%3A%2F%2Fpassword-setup');
    expect(authSessionArg.url).not.toContain('/api/auth/passkey/native');
    expect(passkeyVerifyBeginMock).not.toHaveBeenCalled();
    expect(startAuthenticationMock).not.toHaveBeenCalled();
  });

  it('shows bind-email card and requires email verification code for password change when emailAuthEnabled is true', async () => {
    const apiFetchMock = vi.mocked(apiFetch);
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/email/config') return { emailAuthEnabled: true };
      if (path === '/api/auth/user/me') return { id: 'u1', username: 'alice', email: null, email_verified: false };
      if (path === '/api/auth/email/send-code') return { ok: true };
      if (path === '/api/auth/email/bind') return { ok: true, email: 'alice@example.com', email_verified: true };
      return { ok: false };
    });
    passwordChangeMock.mockResolvedValueOnce(undefined);

    render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    const emailCard = await screen.findByTestId('settings-email-card');
    expect(emailCard).toBeDefined();

    // Bind email
    fireEvent.input(screen.getByPlaceholderText('settings.email_placeholder'), { target: { value: 'alice@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.send_email_code' }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/auth/email/send-code',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    fireEvent.input(screen.getByPlaceholderText('settings.email_code_placeholder'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.bind_email_btn' }));

    await waitFor(() => {
      expect(screen.getByText('settings.email_bound_success')).toBeDefined();
      expect(screen.getByText('alice@example.com')).toBeDefined();
    });
    expect(screen.queryByRole('button', { name: 'settings.change_email_btn' })).toBeNull();

    // Now Change Password displays verification code input and passes 3rd emailCode argument
    fireEvent.input(screen.getByPlaceholderText('settings.old_password'), { target: { value: 'OldPass1!' } });
    fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'NewPass2!' } });
    fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'NewPass2!' } });
    fireEvent.input(screen.getByPlaceholderText('settings.email_code_placeholder'), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.change_password_btn' }));

    await waitFor(() => {
      expect(passwordChangeMock).toHaveBeenCalledWith('OldPass1!', 'NewPass2!', '654321');
    });
  });

  it('hides Pro extension settings entry when ImcodesPro is absent and triggers openSettings when present', async () => {
    const view1 = render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword
        initialTab="profile"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('pro-extension-settings-card')).toBeNull();
    expect(screen.queryByText('settings.pro_extension_manage')).toBeNull();
    view1.unmount();

    const openSettings = vi.fn(async () => ({ opened: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { openSettings } },
    });

    // When isNative() is false, Pro extension settings stay hidden even if Plugins.ImcodesPro exists.
    const viewNonNative = render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword
        initialTab="profile"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('pro-extension-settings-card')).toBeNull();
    viewNonNative.unmount();

    nativeState.value = true;
    try {
      render(
        <SettingsPage
          displayName="Alice"
          username="alice"
          hasPassword
          initialTab="profile"
          onBack={vi.fn()}
          onDisplayNameChanged={vi.fn()}
          onUserAuthUpdated={vi.fn()}
        />,
      );
      const manageBtn = screen.getByTestId('pro-extension-manage-btn');
      expect(manageBtn.textContent).toBe('settings.pro_extension_manage');
      fireEvent.click(manageBtn);
      await waitFor(() => expect(openSettings).toHaveBeenCalledOnce());
    } finally {
      nativeState.value = false;
      vi.unstubAllGlobals();
    }
  });

  it('renders Voice Input auto-dictate preference switch and persists user toggles globally', async () => {
    getUserPrefMock.mockImplementation(async (key: unknown) => (
      key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
    ));
    render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword
        initialTab="profile"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    const card = screen.getByTestId('settings-voice-input-card');
    expect(card).toBeTruthy();
    const toggle = screen.getByTestId('settings-auto-dictate-toggle');
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));

    fireEvent.click(toggle);
    await waitFor(() => expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false));
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    await waitFor(() => expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('mounts AccountSecurityExtension in the Account security tab only when enterprisePlugin is enabled', async () => {
    const defaultView = render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword
        serverUrl="https://app.example.test"
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );
    expect(defaultView.getByText('settings.change_password')).toBeDefined();
    expect(defaultView.getByText('passkey.title')).toBeDefined();
    expect(defaultView.queryByTestId('ee-account-security-slot')).toBeNull();
    defaultView.unmount();

    const receivedProps: Array<Record<string, unknown>> = [];
    vi.resetModules();
    vi.doMock('@enterprise', () => ({
      enterprisePlugin: {
        enabled: true,
        AccountSecurityExtension: (props: Record<string, unknown>) => {
          receivedProps.push(props);
          return <div data-testid="ee-account-security-slot">Account Security Slot</div>;
        },
      },
    }));

    try {
      const { SettingsPage: EnabledSettingsPage } = await import('../../src/pages/SettingsPage.js');
      const eeView = render(
        <EnabledSettingsPage
          displayName="Alice"
          username="alice"
          hasPassword
          serverUrl="https://app.example.test"
          activeUserId="u-1"
          initialTab="security"
          onBack={vi.fn()}
          onDisplayNameChanged={vi.fn()}
          onUserAuthUpdated={vi.fn()}
        />,
      );
      const changePwHeading = eeView.getByText('settings.change_password');
      const extSlot = eeView.getByTestId('ee-account-security-slot');
      const passkeyHeading = eeView.getByText('passkey.title');
      expect(changePwHeading.compareDocumentPosition(extSlot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(extSlot.compareDocumentPosition(passkeyHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(receivedProps[0]).toMatchObject({
        serverUrl: 'https://app.example.test',
        username: 'alice',
        displayName: 'Alice',
        email: null,
        emailVerified: false,
        emailAuthEnabled: false,
        hasPassword: true,
        activeUserId: 'u-1',
      });
      eeView.unmount();
    } finally {
      vi.doUnmock('@enterprise');
      vi.resetModules();
    }
  });

  it('uses direct password setup on Web and Native when hasPasskey is explicitly false without invoking passkey verification', async () => {
    passwordSetupDirectMock.mockResolvedValue({
      ok: true,
      user: { username: 'direct.alice', has_password: true, has_passkey: false },
    });
    const onUserAuthUpdated = vi.fn();

    for (const isNativeRun of [false, true]) {
      vi.clearAllMocks();
      nativeState.value = isNativeRun;
      listPasskeysMock.mockResolvedValue({ credentials: [] });
      passwordSetupDirectMock.mockResolvedValue({
        ok: true,
        user: { username: 'direct.alice', has_password: true, has_passkey: false },
      });

      const view = render(
        <SettingsPage
          displayName="Alice"
          username="u_1234"
          hasPassword={false}
          hasPasskey={false}
          serverUrl="https://app.im.codes"
          initialTab="security"
          onBack={vi.fn()}
          onDisplayNameChanged={vi.fn()}
          onUserAuthUpdated={onUserAuthUpdated}
        />,
      );

      expect(screen.getByText('settings.set_password_direct_hint')).toBeDefined();
      fireEvent.input(screen.getByPlaceholderText('settings.username_placeholder'), { target: { value: 'Direct.Alice' } });
      fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'Strong-Pass-123' } });
      fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'Strong-Pass-123' } });
      fireEvent.click(screen.getByRole('button', { name: 'settings.set_password_direct_btn' }));

      await waitFor(() => {
        expect(passwordSetupDirectMock).toHaveBeenCalledWith('direct.alice', 'Strong-Pass-123');
        expect(onUserAuthUpdated).toHaveBeenCalledWith({ username: 'direct.alice', hasPassword: true });
      });
      expect(passkeyVerifyBeginMock).not.toHaveBeenCalled();
      expect(authSessionStartMock).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it('preserves passkey-verify password setup when hasPasskey is omitted (old server) even if PasskeyManager initial load returns empty', async () => {
    listPasskeysMock.mockResolvedValue({ credentials: [] });
    passkeyVerifyBeginMock.mockResolvedValue({ challengeId: 'cid-old', foo: 'bar' });
    startAuthenticationMock.mockResolvedValue({ id: 'cred-old' });
    passwordSetupWithPasskeyMock.mockResolvedValue({
      ok: true,
      user: { username: 'legacy.user', has_password: true },
    });

    render(
      <SettingsPage
        displayName="Legacy"
        username={null}
        hasPassword={false}
        serverUrl="https://app.im.codes"
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    // Wait for PasskeyManager initial load to settle
    await screen.findByText('passkey.none');
    expect(screen.getByRole('button', { name: 'settings.set_password_btn' })).toBeDefined();

    fireEvent.input(screen.getByPlaceholderText('settings.username_placeholder'), { target: { value: 'legacy.user' } });
    fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.set_password_btn' }));

    await waitFor(() => {
      expect(passkeyVerifyBeginMock).toHaveBeenCalledOnce();
      expect(passwordSetupWithPasskeyMock).toHaveBeenCalled();
    });
    expect(passwordSetupDirectMock).not.toHaveBeenCalled();
  });

  it('switches to direct password setup when deleting the last passkey and supports native PasskeyManager registration', async () => {
    listPasskeysMock.mockResolvedValue({
      credentials: [{ id: 'cred-last', deviceName: 'My Phone', createdAt: 1700000000000, lastUsedAt: null }],
    });
    deletePasskeyMock.mockResolvedValue(undefined);
    const onPasskeyStatusChanged = vi.fn();

    const { unmount } = render(
      <SettingsPage
        displayName="Alice"
        username="u_abc"
        hasPassword={false}
        hasPasskey={true}
        serverUrl="https://app.im.codes"
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
        onPasskeyStatusChanged={onPasskeyStatusChanged}
      />,
    );

    expect(await screen.findByText('My Phone')).toBeDefined();
    expect(screen.getByRole('button', { name: 'settings.set_password_btn' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'common.confirm' }));

    await waitFor(() => {
      expect(deletePasskeyMock).toHaveBeenCalledWith('cred-last');
      expect(onPasskeyStatusChanged).toHaveBeenCalledWith(false);
      expect(screen.getByRole('button', { name: 'settings.set_password_direct_btn' })).toBeDefined();
    });
    unmount();

    // Native PasskeyManager add opens ASWebAuthenticationSession with action=passkey_add on serverUrl origin
    nativeState.value = true;
    listPasskeysMock
      .mockResolvedValueOnce({ credentials: [] })
      .mockResolvedValueOnce({ credentials: [{ id: 'cred-native-1', deviceName: 'iPhone 16 Pro', createdAt: 1700000001000, lastUsedAt: null }] });
    getAuthKeyMock.mockResolvedValue('deck_native_key');
    authSessionStartMock.mockResolvedValueOnce({ url: 'imcodes://passkey-add?ok=1' });

    render(
      <SettingsPage
        displayName="Alice"
        username="u_abc"
        hasPassword={false}
        hasPasskey={false}
        serverUrl="https://app.im.codes"
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
        onPasskeyStatusChanged={onPasskeyStatusChanged}
      />,
    );

    await screen.findByText('passkey.none');
    fireEvent.input(screen.getByPlaceholderText('passkey.device_name_placeholder'), { target: { value: 'iPhone 16 Pro' } });
    fireEvent.click(screen.getByRole('button', { name: 'passkey.add' }));

    await waitFor(() => {
      expect(authSessionStartMock).toHaveBeenCalledOnce();
      expect(onPasskeyStatusChanged).toHaveBeenCalledWith(true);
    });
    const launchedUrl = new URL(authSessionStartMock.mock.calls[0][0].url);
    expect(launchedUrl.origin).toBe('https://app.im.codes');
    expect(launchedUrl.searchParams.get('action')).toBe('passkey_add');
    expect(launchedUrl.searchParams.get('native_callback')).toBe('imcodes://passkey-add');
    const hashState = new URLSearchParams(launchedUrl.hash.slice(1)).get('state')!;
    const decoded = JSON.parse(atob(hashState.replace(/-/g, '+').replace(/_/g, '/')));
    expect(decoded).toEqual({ apiKey: 'deck_native_key', deviceName: 'iPhone 16 Pro' });

    // Cancellation on Native PasskeyManager maps cleanly without error crash
    authSessionStartMock.mockRejectedValueOnce(new Error('ASWebAuthenticationSession canceledLogin'));
    fireEvent.click(screen.getByRole('button', { name: 'passkey.add' }));
    expect(await screen.findByText('login.passkey_cancelled')).toBeDefined();
  });

  it('does NOT enable direct password setup or emit onPasskeyStatusChanged(false) on old servers when deleting the last passkey or adding then deleting', async () => {
    const apiFetchMock = vi.mocked(apiFetch);
    apiFetchMock.mockResolvedValue({ id: 'u1', username: 'legacy.user' });
    const onPasskeyStatusChanged = vi.fn();

    // Case 1: old server (hasPasskey={null}) deletes last passkey -> retains passkey verification
    listPasskeysMock.mockResolvedValue({
      credentials: [{ id: 'cred-old-last', deviceName: 'Old Key', createdAt: 1700000000000, lastUsedAt: null }],
    });
    deletePasskeyMock.mockResolvedValue(undefined);

    const view1 = render(
      <SettingsPage
        displayName="Legacy"
        username="legacy.user"
        hasPassword={false}
        hasPasskey={null}
        serverUrl="https://app.im.codes"
        initialTab="security"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
        onPasskeyStatusChanged={onPasskeyStatusChanged}
      />,
    );

    expect(await screen.findByText('Old Key')).toBeDefined();
    expect(screen.getByRole('button', { name: 'settings.set_password_btn' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'common.confirm' }));

    await waitFor(() => {
      expect(deletePasskeyMock).toHaveBeenCalledWith('cred-old-last');
      expect(screen.getByText('passkey.none')).toBeDefined();
    });
    expect(onPasskeyStatusChanged).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'settings.set_password_btn' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'settings.set_password_direct_btn' })).toBeNull();
    view1.unmount();

    // Case 2: old server (hasPasskey={null}) adds a passkey then deletes it -> still never emits or flips to direct setup
    nativeState.value = false;
    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
    vi.stubGlobal('isSecureContext', true);
    const origCredentialsDesc = Object.getOwnPropertyDescriptor(navigator, 'credentials');
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { get: vi.fn(), create: vi.fn() },
    });
    passkeyRegisterBeginMock.mockResolvedValue({ challengeId: 'cid-old-add', challenge: 'abc' });
    startRegistrationMock.mockResolvedValue({ id: 'cred-old-added' });
    passkeyRegisterCompleteMock.mockResolvedValue({ ok: true });
    listPasskeysMock
      .mockResolvedValueOnce({ credentials: [] })
      .mockResolvedValueOnce({ credentials: [{ id: 'cred-old-added', deviceName: 'Added Key', createdAt: 1700000002000, lastUsedAt: null }] });

    try {
      const view2 = render(
        <SettingsPage
          displayName="Legacy"
          username="legacy.user"
          hasPassword={false}
          hasPasskey={null}
          serverUrl="https://app.im.codes"
          initialTab="security"
          onBack={vi.fn()}
          onDisplayNameChanged={vi.fn()}
          onUserAuthUpdated={vi.fn()}
          onPasskeyStatusChanged={onPasskeyStatusChanged}
        />,
      );

      await screen.findByText('passkey.none');
      fireEvent.click(screen.getByRole('button', { name: 'passkey.add' }));
      expect(await screen.findByText('Added Key')).toBeDefined();
      expect(onPasskeyStatusChanged).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));
      fireEvent.click(screen.getByRole('button', { name: 'common.confirm' }));
      await waitFor(() => expect(screen.getByText('passkey.none')).toBeDefined());
      expect(onPasskeyStatusChanged).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'settings.set_password_btn' })).toBeDefined();
      expect(screen.queryByRole('button', { name: 'settings.set_password_direct_btn' })).toBeNull();
      view2.unmount();
    } finally {
      if (origCredentialsDesc) {
        Object.defineProperty(navigator, 'credentials', origCredentialsDesc);
      } else {
        delete (navigator as { credentials?: unknown }).credentials;
      }
      vi.unstubAllGlobals();
    }
  });

  it('renders mobile sidebar toggle in header only when onOpenSidebar is provided and keeps back button on desktop', () => {
    const onOpenSidebar = vi.fn();
    const desktopView = render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword={true}
        serverUrl="https://app.im.codes"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );
    expect(desktopView.container.querySelector('[data-testid="settings-sidebar-toggle"]')).toBeNull();
    const firstDesktopButton = desktopView.container.querySelector('.settings-page-header-row button');
    expect(firstDesktopButton?.classList.contains('settings-back-btn')).toBe(true);
    desktopView.unmount();

    const mobileView = render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword={true}
        serverUrl="https://app.im.codes"
        onBack={vi.fn()}
        onOpenSidebar={onOpenSidebar}
        sidebarOpen={true}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );
    const toggleBtn = mobileView.getByTestId('settings-sidebar-toggle') as HTMLButtonElement;
    expect(toggleBtn.getAttribute('aria-label')).toBe('sidebar.expand');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(toggleBtn.classList.contains('settings-btn-secondary')).toBe(true);
    expect(toggleBtn.classList.contains('settings-sidebar-btn')).toBe(true);
    fireEvent.click(toggleBtn);
    expect(onOpenSidebar).toHaveBeenCalledTimes(1);
    mobileView.unmount();
  });
});
