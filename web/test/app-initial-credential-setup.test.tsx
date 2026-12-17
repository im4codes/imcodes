/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { MeResponse } from '../src/api.js';

const {
  fetchMeMock,
  passwordSetupDirectMock,
  apiFetchMock,
} = vi.hoisted(() => ({
  fetchMeMock: vi.fn<() => Promise<MeResponse>>(),
  passwordSetupDirectMock: vi.fn(),
  apiFetchMock: vi.fn(),
}));

const stableT = vi.hoisted(() => (key: string) => key);
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: stableT, i18n: { language: 'en', changeLanguage: vi.fn() } }),
}));

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    fetchMe: (...args: unknown[]) => fetchMeMock(...args),
    passwordSetupDirect: (...args: unknown[]) => passwordSetupDirectMock(...args),
    listSubSessions: vi.fn().mockResolvedValue([]),
    discoverSharedEntries: vi.fn().mockResolvedValue([]),
    listManagedSharesForServer: vi.fn().mockResolvedValue([]),
    listP2pRuns: vi.fn().mockResolvedValue([]),
    getUserPref: vi.fn().mockResolvedValue(null),
    saveUserPref: vi.fn().mockResolvedValue(undefined),
    getApiKey: vi.fn(() => 'api-key-1'),
    onAuthExpired: vi.fn(),
    refreshSessionIfStale: vi.fn(),
    startProactiveRefresh: vi.fn(),
    stopProactiveRefresh: vi.fn(),
  };
});

vi.mock('../src/native.js', () => ({
  getCachedServerUrlSync: () => localStorage.getItem('deck_server_url'),
  clearServerUrl: vi.fn(async () => undefined),
  getServerUrl: vi.fn(async () => null),
  isNative: vi.fn(() => false),
}));

vi.mock('@capacitor/status-bar', () => ({
  StatusBar: { setStyle: vi.fn(async () => undefined), setBackgroundColor: vi.fn(async () => undefined) },
  Style: { Dark: 'DARK' },
}));
vi.mock('@capacitor/splash-screen', () => ({
  SplashScreen: { hide: vi.fn(async () => undefined) },
}));
vi.mock('../src/biometric-auth.js', () => ({
  clearAuthKey: vi.fn(async () => undefined),
  clearAuthKeyId: vi.fn(async () => undefined),
  getAuthKey: vi.fn(async () => null),
  getAuthKeyId: vi.fn(async () => null),
  initializeServerScopedAuth: vi.fn(async () => undefined),
}));
vi.mock('../src/push-notifications.js', () => ({
  initPushNotifications: vi.fn(async () => undefined),
  resetPushBadge: vi.fn(async () => undefined),
  clearDeliveredAskQuestionNotifications: vi.fn(async () => 0),
  stopAndroidBackgroundPushOnLogout: vi.fn(async () => undefined),
  clearNativePushReplyAuth: vi.fn(async () => undefined),
  getLocalPushNotificationPreferences: vi.fn(() => []),
  getCurrentPushNotificationEditGeneration: vi.fn(() => 0),
  getLocalPushEnabledServers: vi.fn(() => null),
  fetchPushNotificationSettings: vi.fn(async () => null),
  subscribePushNotificationPreferences: vi.fn(() => () => {}),
  subscribePushEnabledServers: vi.fn(() => () => {}),
  syncPushNotificationPreferences: vi.fn(async () => true),
  commitPushEnabledServers: vi.fn(async () => true),
  hasUnsyncedPushNotificationEdits: vi.fn(() => false),
  hasUnsyncedPushEnabledServerEdits: vi.fn(() => false),
}));
vi.mock('../src/ws-client.js', () => ({
  WsClient: class MockWsClient {
    connected = false;
    connect = vi.fn();
    disconnect = vi.fn();
    closeMachineTerminal = vi.fn(() => false);
    consumeFlushedMachineTerminalCloseIds = vi.fn(() => []);
    requestSessionList = vi.fn();
    setClaudeWeeklyQuotaOptIn = vi.fn();
    onDaemonCapabilitySnapshot = vi.fn(() => () => {});
    getDaemonCapabilitySnapshot = vi.fn(() => ({ capabilities: [] }));
    isDaemonCapabilityStale = vi.fn(() => false);
    onMessage = vi.fn(() => () => {});
    onSessionMessage = vi.fn(() => () => {});
    onLatency = vi.fn();
    onPongLiveness = vi.fn();
  },
}));
vi.mock('../src/hooks/useProviderStatus.js', () => ({
  useProviderStatus: () => ({
    isProviderConnected: () => true,
    getRemoteSessions: vi.fn(async () => []),
    refreshSessions: vi.fn(async () => undefined),
  }),
}));
vi.mock('../src/hooks/useUnreadCounts.js', () => ({ useUnreadCounts: () => new Map() }));
vi.mock('../src/hooks/usePref.js', () => ({
  parseString: (v: unknown) => String(v),
  parseBooleanish: (v: unknown) => v === true,
  usePref: () => ({ loaded: true, value: '/bin/bash' }),
}));
vi.mock('../src/git-status-store.js', () => ({
  __resetSharedChangesForTests: vi.fn(),
  requestSharedChanges: vi.fn(),
  requestSharedChangesCount: vi.fn(),
  useSharedGitChanges: () => [],
  useSharedGitChangesCount: () => 0,
  subscribeSharedChangesMeta: vi.fn(() => () => {}),
  clearSharedChangesCache: vi.fn(),
}));
vi.mock('../src/watch-bridge.js', () => ({ onWatchCommand: vi.fn(async () => vi.fn()) }));
vi.mock('../src/watch-projection.js', () => ({
  watchProjectionStore: {
    addSubSession: vi.fn(),
    beginServerSwitch: vi.fn(),
    getSnapshot: vi.fn(() => ({ sessions: [] })),
    handleTimelineEvent: vi.fn(),
    onSessionIdle: vi.fn(),
    pushDurableEvent: vi.fn(),
    removeSubSession: vi.fn(),
    setApiKey: vi.fn(),
    setCurrentServerId: vi.fn(),
    setServers: vi.fn(),
    setSnapshotStatus: vi.fn(),
    updateFromSessionListWithSubs: vi.fn(),
    updateSessionState: vi.fn(),
    resetAccountState: vi.fn(),
  },
}));
vi.mock('../src/components/ErrorBoundary.js', () => ({ ErrorBoundary: ({ children }: any) => children }));
vi.mock('../src/components/LanguageSwitcher.js', () => ({ LanguageSwitcher: () => null }));
vi.mock('../src/components/ServerIconBar.js', () => ({ ServerIconBar: () => null }));
vi.mock('../src/components/Sidebar.js', () => ({
  Sidebar: () => null,
  loadSidebarCollapsed: vi.fn(() => false),
  saveSidebarCollapsed: vi.fn(),
}));
vi.mock('../src/components/SessionTree.js', () => ({ SessionTree: () => null }));
vi.mock('../src/components/SessionTabs.js', () => ({ SessionTabs: () => null }));
vi.mock('../src/components/SessionPane.js', () => ({ SessionPane: () => null }));
vi.mock('../src/components/SubSessionBar.js', () => ({
  SUBSESSION_BAR_COLLAPSED_STORAGE_KEY: 'subsession_bar_collapsed',
  SUBSESSION_BAR_COLLAPSED_MIGRATION_KEY: 'rcc_subcard_collapsed_default_v2',
  SubSessionBar: () => null,
}));
vi.mock('../src/components/FloatingPanel.js', () => ({ FloatingPanel: () => null }));
vi.mock('../src/components/ChatView.js', () => ({ ChatView: () => null }));
vi.mock('../src/components/P2pDialog.js', () => ({ P2pDialog: () => null }));
vi.mock('../src/components/SessionControls.js', () => ({ SessionControls: () => null }));
vi.mock('../src/components/UsageFooter.js', () => ({ UsageFooter: () => null }));
vi.mock('../src/components/Toast.js', () => ({ ToastContainer: () => null }));
vi.mock('../src/components/PasskeyManager.js', () => ({ PasskeyManager: () => null }));
vi.mock('../src/pages/LoginPage.js', () => ({ LoginPage: () => <div data-testid="login-page" /> }));
vi.mock('../src/pages/SettingsPage.js', () => ({
  SettingsPage: ({
    hasPasskey,
    onPasskeyStatusChanged,
    onBack,
  }: {
    hasPasskey?: boolean | null;
    onPasskeyStatusChanged?: (hasAny: boolean) => void;
    onBack: () => void;
  }) => (
    <div data-testid="settings-page" data-has-passkey={String(hasPasskey)}>
      <button type="button" data-testid="mock-settings-emit-no-passkey" onClick={() => onPasskeyStatusChanged?.(false)}>
        emit-no-passkey
      </button>
      <button type="button" data-testid="mock-settings-back" onClick={onBack}>
        back
      </button>
    </div>
  ),
}));
vi.mock('../src/pages/DashboardPage.js', () => ({ DashboardPage: () => <div data-testid="dashboard-page" /> }));

import { App } from '../src/app.js';

describe('App initial credential setup gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMeMock.mockReset();
    fetchMeMock.mockResolvedValue({
      id: 'u_abc123',
      username: 'u_abc123',
      display_name: 'Default User',
      is_admin: false,
      status: 'active',
      has_password: true,
      has_passkey: true,
    });
    passwordSetupDirectMock.mockReset();
    localStorage.clear();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'u_abc123', baseUrl: 'http://localhost' }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me') return fetchMeMock();
      return { servers: [], keys: [], accounts: [], credentials: [] };
    });
  });

  afterEach(() => {
    localStorage.clear();
    cleanup();
  });

  it('shows InitialCredentialSetupModal ONLY when both has_password === false and has_passkey === false, and closes on completion', async () => {
    fetchMeMock.mockResolvedValue({
      id: 'u_abc123',
      username: 'u_abc123',
      display_name: 'New User',
      is_admin: false,
      status: 'active',
      has_password: false,
      has_passkey: false,
    });
    passwordSetupDirectMock.mockResolvedValue({
      ok: true,
      user: { username: 'chosen.user', has_password: true, has_passkey: false },
    });

    render(<App />);

    const modal = await screen.findByTestId('initial-credential-setup-modal');
    expect(modal).toBeDefined();

    fireEvent.input(screen.getByPlaceholderText('settings.username_placeholder'), { target: { value: 'chosen.user' } });
    fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'initial_setup.password_submit' }));

    await waitFor(() => {
      expect(passwordSetupDirectMock).toHaveBeenCalledWith('chosen.user', 'Strong-Pass-123');
      expect(screen.queryByTestId('initial-credential-setup-modal')).toBeNull();
    });
  });

  it('does NOT pop InitialCredentialSetupModal when has_passkey is undefined or has_password is omitted (backward compat)', async () => {
    // Case 1: old server omitting has_passkey
    fetchMeMock.mockResolvedValueOnce({
      id: 'u_abc123',
      username: null,
      display_name: 'Legacy User',
      is_admin: false,
      status: 'active',
      has_password: false,
    });

    const v1 = render(<App />);
    await waitFor(() => expect(fetchMeMock).toHaveBeenCalled());
    expect(screen.queryByTestId('initial-credential-setup-modal')).toBeNull();
    v1.unmount();

    // Case 2: partial mock omitting has_password even if has_passkey === false
    fetchMeMock.mockClear();
    fetchMeMock.mockResolvedValue({
      id: 'u_abc123',
      username: 'partial',
      display_name: 'Partial User',
      is_admin: false,
      status: 'active',
      has_passkey: false,
    } as unknown as MeResponse);

    const v2 = render(<App />);
    await waitFor(() => expect(fetchMeMock).toHaveBeenCalled());
    expect(screen.queryByTestId('initial-credential-setup-modal')).toBeNull();
    v2.unmount();

    // Case 3: user already has a passkey
    fetchMeMock.mockClear();
    fetchMeMock.mockResolvedValue({
      id: 'u_abc123',
      username: null,
      display_name: 'Passkey User',
      is_admin: false,
      status: 'active',
      has_password: false,
      has_passkey: true,
    });

    const v3 = render(<App />);
    await waitFor(() => expect(fetchMeMock).toHaveBeenCalled());
    expect(screen.queryByTestId('initial-credential-setup-modal')).toBeNull();
    v3.unmount();
  });

  it('resets credential state cleanly on logout so signing into another user re-evaluates fresh tristates', async () => {
    fetchMeMock.mockResolvedValue({
      id: 'u_abc123',
      username: 'u_abc123',
      display_name: 'New User',
      is_admin: false,
      status: 'active',
      has_password: false,
      has_passkey: false,
    });

    const v4 = render(<App />);
    await screen.findByTestId('initial-credential-setup-modal');

    fireEvent.click(screen.getByRole('button', { name: 'initial_setup.sign_out' }));
    await waitFor(() => {
      expect(screen.queryByTestId('initial-credential-setup-modal')).toBeNull();
      expect(screen.getByTestId('login-page')).toBeDefined();
    });
    v4.unmount();
  });

  it('keeps InitialCredentialSetupModal in foreground when imcodes:open-settings or Cmd/Ctrl+, triggers while unresolved, and restores access after completion or logout', async () => {
    fetchMeMock.mockResolvedValue({
      id: 'u_abc123',
      username: 'u_abc123',
      display_name: 'New User',
      is_admin: false,
      status: 'active',
      has_password: false,
      has_passkey: false,
    });
    passwordSetupDirectMock.mockResolvedValue({
      ok: true,
      user: { username: 'chosen.user', has_password: true, has_passkey: false },
    });

    const view = render(<App />);
    await screen.findByTestId('initial-credential-setup-modal');

    // Attempt to open Settings via custom event and OS shortcut while initial setup is mandatory
    window.dispatchEvent(new CustomEvent('imcodes:open-settings'));
    fireEvent.keyDown(window, { key: ',', code: 'Comma', ctrlKey: true });
    fireEvent.keyDown(window, { key: ',', code: 'Comma', metaKey: true });

    expect(screen.getByTestId('initial-credential-setup-modal')).toBeDefined();
    expect(screen.queryByTestId('settings-page')).toBeNull();

    // Complete password setup -> modal closes cleanly and settings shortcut works normally afterward
    fireEvent.input(screen.getByPlaceholderText('settings.new_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.input(screen.getByPlaceholderText('settings.confirm_password'), { target: { value: 'Strong-Pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'initial_setup.password_submit' }));

    await waitFor(() => {
      expect(screen.queryByTestId('initial-credential-setup-modal')).toBeNull();
    });

    window.dispatchEvent(new CustomEvent('imcodes:open-settings'));
    expect(await screen.findByTestId('settings-page')).toBeDefined();
    view.unmount();
  });

  it('never pops InitialCredentialSetupModal on old servers after deleting last passkey in Settings, while popping on modern servers when has_passkey transitions true -> false', async () => {
    // 1. Old server (has_passkey omitted -> null): deleting passkey keeps Settings open and closing Settings does NOT pop modal
    fetchMeMock.mockResolvedValue({
      id: 'u_abc123',
      username: 'legacy.user',
      display_name: 'Legacy User',
      is_admin: false,
      status: 'active',
      has_password: false,
    });

    const legacyView = render(<App />);
    await waitFor(() => expect(fetchMeMock).toHaveBeenCalled());
    const legacySettingsBtns = await screen.findAllByTitle('Settings');
    fireEvent.click(legacySettingsBtns[0]!);
    await screen.findByTestId('settings-page');
    fireEvent.click(screen.getByTestId('mock-settings-emit-no-passkey'));
    expect(screen.getByTestId('settings-page')).toBeDefined();
    expect(screen.queryByTestId('initial-credential-setup-modal')).toBeNull();
    fireEvent.click(screen.getByTestId('mock-settings-back'));
    expect(screen.queryByTestId('settings-page')).toBeNull();
    expect(screen.queryByTestId('initial-credential-setup-modal')).toBeNull();
    legacyView.unmount();

    // 2. Modern server (has_passkey: true -> false with has_password: false): mandatory setup modal immediately takes foreground
    fetchMeMock.mockClear();
    fetchMeMock.mockResolvedValue({
      id: 'u_abc123',
      username: 'modern.user',
      display_name: 'Modern User',
      is_admin: false,
      status: 'active',
      has_password: false,
      has_passkey: true,
    });

    const modernView = render(<App />);
    await waitFor(() => expect(fetchMeMock).toHaveBeenCalled());
    const modernSettingsBtns = await screen.findAllByTitle('Settings');
    fireEvent.click(modernSettingsBtns[0]!);
    await screen.findByTestId('settings-page');
    fireEvent.click(screen.getByTestId('mock-settings-emit-no-passkey'));
    expect(await screen.findByTestId('initial-credential-setup-modal')).toBeDefined();
    expect(screen.queryByTestId('settings-page')).toBeNull();
    modernView.unmount();
  });
});
