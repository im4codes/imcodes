/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/preact';
import {
  DAEMON_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  normalizeSupervisorDefaultConfig,
  SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
} from '../../../shared/supervision-config.js';
import { buildSupervisionExecutionCapabilityId } from '../../../shared/supervision-execution-pool.js';
import type { SessionSupervisorDefaultsState } from '../../src/api.js';

const patchSessionMock = vi.fn();
const fetchDefaultsStateMock = vi.fn();
const saveDefaultsStateMock = vi.fn();
const switchExecutionPoolModelsMock = vi.fn();
const fetchExecutionPoolCatalogMock = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key.split('.').pop() ?? key,
  }),
}));

vi.mock('../../src/api.js', () => ({
  patchSession: (...args: unknown[]) => patchSessionMock(...args),
  patchSubSession: vi.fn(),
  fetchSessionSupervisorDefaultsState: (...args: unknown[]) => fetchDefaultsStateMock(...args),
  saveSessionSupervisorDefaultsState: (...args: unknown[]) => saveDefaultsStateMock(...args),
  fetchSessionSupervisorDefaults: vi.fn(),
  saveSessionSupervisorDefaults: vi.fn(),
  switchExecutionPoolModels: (...args: unknown[]) => switchExecutionPoolModelsMock(...args),
  fetchSessionSupervisorExecutionPoolCatalog: (...args: unknown[]) => fetchExecutionPoolCatalogMock(...args),
  getUserPref: () => Promise.resolve(null),
  saveUserPref: () => Promise.resolve(),
  onUserPrefChanged: () => () => undefined,
  fetchSessionIdentityProfile: () => Promise.resolve(null),
  saveSessionIdentityProfile: vi.fn(),
  clearSessionIdentityProfile: vi.fn(),
}));

vi.mock('../../src/components/file-browser-lazy.js', () => ({
  FileBrowser: () => null,
}));

import { SupervisionSettingsDialog } from '../../src/components/SessionSettingsDialog.js';
import { resetExecutionPoolQuickSwitchStoreForTests } from '../../src/execution-pool-quick-switch-store.js';

function makeDefaults(model: string, role: 'executor' | 'auditor' | 'both' = 'both') {
  const capabilityId = buildSupervisionExecutionCapabilityId({
    agentType: 'codex-sdk',
    providerFamily: 'openai',
    runtimeType: 'transport',
    model,
  });
  return normalizeSupervisorDefaultConfig({
    backend: 'codex-sdk',
    model,
    executionPools: {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [{
          capabilityId,
          agentType: 'codex-sdk',
          providerFamily: 'openai',
          runtimeType: 'transport',
          model,
          role,
        }],
      },
      economyTaskPool: { configs: [] },
    },
  });
}

describe('SessionSettingsDialog device-level execution pool override', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    patchSessionMock.mockResolvedValue({ ok: true });
    fetchExecutionPoolCatalogMock.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('enables per-device override from account defaults, copies pools, and saves with scope=device', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const state: SessionSupervisorDefaultsState = {
      defaults: accountDefaults,
      accountDefaults,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    };
    fetchDefaultsStateMock.mockResolvedValue(state);
    saveDefaultsStateMock.mockImplementation(async (_s, _n, defaults) => ({
      defaults,
      accountDefaults,
      deviceDefaults: defaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    }));

    const onClose = vi.fn();
    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );

    const toggle = await screen.findByTestId('device-override-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(screen.getByText('deviceOverrideHelpActive')).toBeTruthy();

    const saveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    fireEvent.click(saveBtn);

    await waitFor(() => expect(saveDefaultsStateMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsStateMock).toHaveBeenCalledWith(
      'srv-1',
      'deck_proj_brain',
      expect.objectContaining({
        executionPools: expect.objectContaining({
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([expect.objectContaining({ model: 'gpt-5.4' })]),
          }),
        }),
      }),
      { deviceOverrideEnabled: true, scope: 'device' },
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('reverts editor to account defaults when disabling override and disables without mutating account defaults', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const deviceDefaults = makeDefaults('gpt-6-luna', 'executor');
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    saveDefaultsStateMock.mockResolvedValue({
      defaults: accountDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);

    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const toggle = await screen.findByTestId('device-override-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);
    expect(screen.getByText(/gpt-6-luna/)).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    await waitFor(() => expect(screen.getByText(/gpt-5\.4/)).toBeTruthy());

    const saveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    fireEvent.click(saveBtn);

    await waitFor(() => expect(saveDefaultsStateMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsStateMock).toHaveBeenCalledWith(
      'srv-1',
      'deck_proj_brain',
      null,
      { deviceOverrideEnabled: false, scope: 'account' },
    );
  });

  it('keeps account defaults read-only for share participants until device override is enabled', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const capabilityId = accountDefaults.executionPools!.primaryDevelopmentPool.configs[0]!.capabilityId;
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: accountDefaults,
      accountDefaults,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: false,
    } satisfies SessionSupervisorDefaultsState);
    saveDefaultsStateMock.mockImplementation(async (_s, _n, defaults) => ({
      defaults,
      accountDefaults,
      deviceDefaults: defaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: false,
    }));

    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const toggle = await screen.findByTestId('device-override-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(screen.getByText('deviceOverrideHelpParticipant')).toBeTruthy();

    const roleSelect = screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
    expect(roleSelect.disabled).toBe(true);

    fireEvent.click(toggle);
    expect(roleSelect.disabled).toBe(false);
    act(() => {
      roleSelect.value = 'auditor';
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    fireEvent.click(saveBtn);

    await waitFor(() => expect(saveDefaultsStateMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsStateMock).toHaveBeenCalledWith(
      'srv-1',
      'deck_proj_brain',
      expect.objectContaining({
        executionPools: expect.objectContaining({
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([expect.objectContaining({ role: 'auditor' })]),
          }),
        }),
      }),
      { deviceOverrideEnabled: true, scope: 'device' },
    );
  });

  it('refreshes state and displays downgrade notice without closing when host becomes shared after dialog opened', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const updatedDevice = makeDefaults('gpt-5.4', 'auditor');
    const capabilityId = accountDefaults.executionPools!.primaryDevelopmentPool.configs[0]!.capabilityId;
    const onClose = vi.fn();

    fetchDefaultsStateMock.mockResolvedValue({
      defaults: accountDefaults,
      accountDefaults,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    saveDefaultsStateMock.mockResolvedValue({
      defaults: updatedDevice,
      accountDefaults,
      deviceDefaults: updatedDevice,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: false,
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: 'Failed to update account-wide defaults',
    } satisfies SessionSupervisorDefaultsState);

    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );

    const toggle = await screen.findByTestId('device-override-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(false);

    // Explicit opt-in to global account defaults is required to send scope='account'.
    const accountToggle = screen.getByTestId('edit-account-defaults-toggle') as HTMLInputElement;
    expect(accountToggle.checked).toBe(false);
    fireEvent.click(accountToggle);
    expect(accountToggle.checked).toBe(true);

    const roleSelect = screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
    act(() => {
      roleSelect.value = 'auditor';
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    fireEvent.click(saveBtn);

    await waitFor(() => expect(saveDefaultsStateMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsStateMock).toHaveBeenCalledWith(
      'srv-1',
      'deck_proj_brain',
      expect.any(Object),
      { scope: 'account' },
    );
    await waitFor(() => expect(screen.getByTestId('supervision-account-downgrade-notice')).toBeTruthy());
    expect(screen.getByTestId('supervision-account-downgrade-notice').textContent).toBe('accountUpdateDowngradedSharedHost');
    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByTestId('device-override-toggle') as HTMLInputElement).checked).toBe(true);
  });

  it('renders daemon-channel accountUpdateDowngradedDaemon notice when accountUpdateFailureReason is daemon_account_defaults_forbidden', async () => {
    const onClose = vi.fn();
    const capabilityId = buildSupervisionExecutionCapabilityId({
      runtimeType: 'transport',
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      model: 'gpt-5.4',
    });
    const accountDefaults = normalizeSupervisorDefaultConfig({
      backend: 'codex-sdk',
      model: 'gpt-5.4',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            runtimeType: 'transport',
            model: 'gpt-5.4',
            role: 'both',
            capabilityId,
          }],
        },
        economyTaskPool: { configs: [] },
      },
    });
    const updatedDevice = normalizeSupervisorDefaultConfig({
      ...accountDefaults,
      executionPools: {
        ...accountDefaults.executionPools,
        primaryDevelopmentPool: {
          configs: [{
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            runtimeType: 'transport',
            model: 'gpt-5.4',
            role: 'auditor',
            capabilityId,
          }],
        },
      },
    });
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: accountDefaults,
      accountDefaults,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    saveDefaultsStateMock.mockResolvedValue({
      defaults: updatedDevice,
      accountDefaults,
      deviceDefaults: updatedDevice,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: false,
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: DAEMON_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: 'Failed to update account-wide defaults',
    } satisfies SessionSupervisorDefaultsState);

    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('device-override-toggle')).toBeTruthy());
    const accountToggle = screen.getByTestId('edit-account-defaults-toggle') as HTMLInputElement;
    fireEvent.click(accountToggle);
    const roleSelect = screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
    act(() => {
      roleSelect.value = 'auditor';
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    fireEvent.click(saveBtn);

    await waitFor(() => expect(screen.getByTestId('supervision-account-downgrade-notice')).toBeTruthy());
    expect(screen.getByTestId('supervision-account-downgrade-notice').textContent).toBe('accountUpdateDowngradedDaemon');
    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByTestId('device-override-toggle') as HTMLInputElement).checked).toBe(true);
  });

  it('defaults pool edits to device-only save when account scope is not explicitly selected', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const capabilityId = accountDefaults.executionPools!.primaryDevelopmentPool.configs[0]!.capabilityId;
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: accountDefaults,
      accountDefaults,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    saveDefaultsStateMock.mockImplementation(async (_s, _n, defaults) => ({
      defaults,
      accountDefaults,
      deviceDefaults: defaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    }));

    const onClose = vi.fn();
    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );

    const toggle = await screen.findByTestId('device-override-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(false);
    expect((screen.getByTestId('edit-account-defaults-toggle') as HTMLInputElement).checked).toBe(false);

    const roleSelect = screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
    act(() => {
      roleSelect.value = 'auditor';
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    fireEvent.click(saveBtn);

    await waitFor(() => expect(saveDefaultsStateMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsStateMock).toHaveBeenCalledWith(
      'srv-1',
      'deck_proj_brain',
      expect.objectContaining({
        executionPools: expect.objectContaining({
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([expect.objectContaining({ role: 'auditor' })]),
          }),
        }),
      }),
      { deviceOverrideEnabled: true, scope: 'device' },
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('keeps active device override intact when editing and saving account defaults via explicit account toggle', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const deviceDefaults = makeDefaults('gpt-6-luna', 'executor');
    const capabilityId = accountDefaults.executionPools!.primaryDevelopmentPool.configs[0]!.capabilityId;
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    saveDefaultsStateMock.mockImplementation(async (_s, _n, defaults) => ({
      defaults: deviceDefaults,
      accountDefaults: defaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    }));

    const onClose = vi.fn();
    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );

    const toggle = await screen.findByTestId('device-override-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);
    expect(screen.getByText(/gpt-6-luna/)).toBeTruthy();

    // Selecting account edit scope without editing account defaults must NOT toggle off device override
    // and saving must NOT write account defaults or close the existing device override.
    const accountToggle = screen.getByTestId('edit-account-defaults-toggle') as HTMLInputElement;
    fireEvent.click(accountToggle);
    expect(accountToggle.checked).toBe(true);
    expect(toggle.checked).toBe(true);
    await waitFor(() => expect(screen.getByText(/gpt-5\.4/)).toBeTruthy());
    const saveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    fireEvent.click(saveBtn);
    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsStateMock).not.toHaveBeenCalled();

    // Now render fresh, select account edit scope, actually edit account defaults, and save:
    // sends scope='account' WITHOUT disabling deviceOverrideEnabled.
    cleanup();
    patchSessionMock.mockClear();
    onClose.mockClear();
    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );

    const toggle2 = await screen.findByTestId('device-override-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle2.disabled).toBe(false));
    const accountToggle2 = screen.getByTestId('edit-account-defaults-toggle') as HTMLInputElement;
    fireEvent.click(accountToggle2);
    await waitFor(() => expect(screen.getByText(/gpt-5\.4/)).toBeTruthy());
    const roleSelect = screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
    act(() => {
      roleSelect.value = 'auditor';
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const saveBtn2 = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn2.disabled).toBe(false));
    fireEvent.click(saveBtn2);

    await waitFor(() => expect(saveDefaultsStateMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsStateMock).toHaveBeenCalledWith(
      'srv-1',
      'deck_proj_brain',
      expect.objectContaining({
        executionPools: expect.objectContaining({
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([expect.objectContaining({ model: 'gpt-5.4', role: 'auditor' })]),
          }),
        }),
      }),
      { scope: 'account' },
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('hides copy-device-to-account button for participants and when device override is inactive', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const deviceDefaults = makeDefaults('gpt-6-luna', 'executor');
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: false,
    } satisfies SessionSupervisorDefaultsState);

    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const toggle = await screen.findByTestId('device-override-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);
    expect(screen.queryByTestId('copy-device-to-account-btn')).toBeNull();

    cleanup();
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: accountDefaults,
      accountDefaults,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);

    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const toggle2 = await screen.findByTestId('device-override-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle2.disabled).toBe(false));
    expect(toggle2.checked).toBe(false);
    expect(screen.queryByTestId('copy-device-to-account-btn')).toBeNull();
  });

  it('copies current device draft to account defaults, disables override, clears dirty edits, and clears success notice on subsequent edit', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const deviceDefaults = makeDefaults('gpt-6-luna', 'executor');
    const capabilityId = deviceDefaults.executionPools!.primaryDevelopmentPool.configs[0]!.capabilityId;
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    saveDefaultsStateMock.mockImplementation(async (_s, _n, defaults) => ({
      defaults,
      accountDefaults: defaults,
      deviceDefaults: defaults,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    }));

    const onClose = vi.fn();
    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );

    const copyBtn = await screen.findByTestId('copy-device-to-account-btn') as HTMLButtonElement;
    await waitFor(() => expect(copyBtn.disabled).toBe(false));
    expect(copyBtn.getAttribute('type')).toBe('button');

    // Edit device draft without saving first.
    const roleSelect = screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
    act(() => {
      roleSelect.value = 'auditor';
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    fireEvent.click(copyBtn);
    await waitFor(() => expect(saveDefaultsStateMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsStateMock).toHaveBeenCalledWith(
      'srv-1',
      'deck_proj_brain',
      expect.objectContaining({
        executionPools: expect.objectContaining({
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([expect.objectContaining({ model: 'gpt-6-luna', role: 'auditor' })]),
          }),
        }),
      }),
      { scope: 'account', deviceOverrideEnabled: false },
    );
    await waitFor(() => expect(screen.getByTestId('supervision-copy-device-success').textContent).toBe('copyDeviceToAccountSuccess'));
    expect(onClose).not.toHaveBeenCalled();

    // Override turned off, copy button hidden, and dirty global edits cleared (subsequent edit clears success banner).
    expect((screen.getByTestId('device-override-toggle') as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByTestId('copy-device-to-account-btn')).toBeNull();
    const updatedRoleSelect = screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
    act(() => {
      updatedRoleSelect.value = 'both';
      updatedRoleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(screen.queryByTestId('supervision-copy-device-success')).toBeNull());
  });

  it('copies device config (not account draft) when edit-account-defaults toggle is active alongside device override', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const deviceDefaults = makeDefaults('gpt-6-luna', 'executor');
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    saveDefaultsStateMock.mockImplementation(async (_s, _n, defaults) => ({
      defaults,
      accountDefaults: defaults,
      deviceDefaults,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    }));

    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const copyBtn = await screen.findByTestId('copy-device-to-account-btn') as HTMLButtonElement;
    await waitFor(() => expect(copyBtn.disabled).toBe(false));
    fireEvent.click(screen.getByTestId('edit-account-defaults-toggle'));
    await waitFor(() => expect(screen.getByText(/gpt-5\.4/)).toBeTruthy());

    fireEvent.click(copyBtn);
    await waitFor(() => expect(saveDefaultsStateMock).toHaveBeenCalledTimes(1));
    expect(saveDefaultsStateMock).toHaveBeenCalledWith(
      'srv-1',
      'deck_proj_brain',
      expect.objectContaining({
        executionPools: expect.objectContaining({
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([expect.objectContaining({ model: 'gpt-6-luna', role: 'executor' })]),
          }),
        }),
      }),
      { scope: 'account', deviceOverrideEnabled: false },
    );
  });

  it('shows downgrade notice without success on accountUpdateFailed and preserves draft on API error', async () => {
    const accountDefaults = makeDefaults('gpt-5.4', 'both');
    const deviceDefaults = makeDefaults('gpt-6-luna', 'executor');
    const capabilityId = deviceDefaults.executionPools!.primaryDevelopmentPool.configs[0]!.capabilityId;
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    saveDefaultsStateMock.mockResolvedValueOnce({
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: false,
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
    } satisfies SessionSupervisorDefaultsState);

    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const copyBtn = await screen.findByTestId('copy-device-to-account-btn') as HTMLButtonElement;
    await waitFor(() => expect(copyBtn.disabled).toBe(false));
    fireEvent.click(copyBtn);

    await waitFor(() => expect(screen.getByTestId('supervision-account-downgrade-notice').textContent).toBe('accountUpdateDowngradedSharedHost'));
    expect(screen.queryByTestId('supervision-copy-device-success')).toBeNull();

    // Fresh dialog where saveState rejects: error shown, no success notice, draft edit preserved.
    cleanup();
    saveDefaultsStateMock.mockRejectedValueOnce(new Error('network_boom'));
    render(
      <SupervisionSettingsDialog
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const copyBtn2 = await screen.findByTestId('copy-device-to-account-btn') as HTMLButtonElement;
    await waitFor(() => expect(copyBtn2.disabled).toBe(false));
    const roleSelect = screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
    act(() => {
      roleSelect.value = 'auditor';
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    fireEvent.click(copyBtn2);

    await waitFor(() => expect(screen.getByText('network_boom')).toBeTruthy());
    expect(screen.queryByTestId('supervision-copy-device-success')).toBeNull();
    expect((screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement).value).toBe('auditor');
  });

  it('aligns batch switch scope with device default vs explicit account, blocks unsaved override toggles, and locks drafts during in-flight apply', async () => {
    switchExecutionPoolModelsMock.mockReset();
    const accountDefaults = makeDefaults('gpt-5.0', 'executor');
    const deviceDefaults = makeDefaults('gpt-5.4', 'auditor');
    const deviceCapId = deviceDefaults.executionPools.primaryDevelopmentPool.configs[0]!.capabilityId;
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    fetchExecutionPoolCatalogMock.mockResolvedValue([]);

    let resolveApply!: (val: unknown) => void;
    const pendingApply = new Promise((resolve) => { resolveApply = resolve; });
    switchExecutionPoolModelsMock
      .mockResolvedValueOnce({
        ok: true, dryRun: true, configUpdated: false, changed: true,
        updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [],
      })
      .mockResolvedValueOnce({
        ok: true, dryRun: true, configUpdated: false, changed: true,
        updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [],
      })
      .mockImplementationOnce(() => pendingApply);

    render(
      <SupervisionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.4"
        peerAuditSessions={[]}
        canControlAutomaticSupervision
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const toggleBtn = await screen.findByTestId('execution-pool-batch-switch-toggle');
    fireEvent.click(toggleBtn);
    fireEvent.input(screen.getByTestId('batch-switch-to-model'), { target: { value: 'gpt-5.5' } });

    // Default (device override active, explicit account unchecked) -> scope='device'
    fireEvent.click(screen.getByTestId('batch-switch-preview-btn'));
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1));
    expect(switchExecutionPoolModelsMock.mock.calls[0]?.[2]).toMatchObject({ dryRun: true, scope: 'device' });

    // Explicit global checked -> scope='account'
    const accountToggle = screen.getByTestId('edit-account-defaults-toggle') as HTMLInputElement;
    fireEvent.click(accountToggle);
    fireEvent.click(screen.getByTestId('batch-switch-preview-btn'));
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2));
    expect(switchExecutionPoolModelsMock.mock.calls[1]?.[2]).toMatchObject({ dryRun: true, scope: 'account' });

    // Unsaved device override toggle changes baseline -> blocks batch switch with warning
    const overrideToggle = screen.getByTestId('device-override-toggle') as HTMLInputElement;
    fireEvent.click(overrideToggle);
    expect(screen.getByTestId('execution-pool-batch-switch-unsaved')).toBeTruthy();
    expect((screen.getByTestId('batch-switch-apply-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(overrideToggle);
    expect((screen.getByTestId('batch-switch-apply-btn') as HTMLButtonElement).disabled).toBe(false);

    // Start in-flight Apply: pool editor, scope toggles, and save button must stay locked until reload completes
    fireEvent.click(screen.getByTestId('batch-switch-apply-btn'));
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(3));
    expect(switchExecutionPoolModelsMock.mock.calls[2]?.[2]).toMatchObject({ dryRun: false, scope: 'device' });
    const roleSelect = screen.getByTestId(`supervision-execution-pool-role-${deviceCapId}`) as HTMLSelectElement;
    expect(roleSelect.disabled).toBe(true);
    expect((screen.getByTestId('device-override-toggle') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('edit-account-defaults-toggle') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'save' }) as HTMLButtonElement).disabled).toBe(true);

    resolveApply({
      ok: true, dryRun: false, configUpdated: true, changed: true,
      updatedEntries: [{ pool: 'primary', ruleIndex: 0 }], unchangedEntries: [],
      matchedEntries: [{ pool: 'primary', ruleIndex: 0 }], sessionResults: [],
    });
    expect(await screen.findByTestId('batch-switch-result')).toBeTruthy();
    await waitFor(() => {
      expect((screen.getByTestId('device-override-toggle') as HTMLInputElement).disabled).toBe(false);
    });
  });

  it('defaults batch switch scope to device when no override exists and switches to account only when explicit global is checked', async () => {
    switchExecutionPoolModelsMock.mockReset();
    const accountDefaults = makeDefaults('gpt-5.0', 'executor');
    fetchDefaultsStateMock.mockResolvedValue({
      defaults: accountDefaults,
      accountDefaults,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState);
    fetchExecutionPoolCatalogMock.mockResolvedValue([]);
    switchExecutionPoolModelsMock.mockResolvedValue({
      ok: true, dryRun: true, configUpdated: false, changed: true,
      updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [],
    });

    render(
      <SupervisionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.0"
        peerAuditSessions={[]}
        canControlAutomaticSupervision
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const toggleBtn = await screen.findByTestId('execution-pool-batch-switch-toggle');
    fireEvent.click(toggleBtn);
    fireEvent.input(screen.getByTestId('batch-switch-to-model'), { target: { value: 'gpt-5.5' } });

    fireEvent.click(screen.getByTestId('batch-switch-preview-btn'));
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1));
    expect(switchExecutionPoolModelsMock.mock.calls[0]?.[2]).toMatchObject({ dryRun: true, scope: 'device' });

    fireEvent.click(screen.getByTestId('edit-account-defaults-toggle'));
    fireEvent.click(screen.getByTestId('batch-switch-preview-btn'));
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2));
    expect(switchExecutionPoolModelsMock.mock.calls[1]?.[2]).toMatchObject({ dryRun: true, scope: 'account' });
  });

  it('Round 3 P0 regression: compares account draft against accountDefaults (never deviceDefaults) on silent reload after account quick-switch', async () => {
    resetExecutionPoolQuickSwitchStoreForTests();
    const capA = buildSupervisionExecutionCapabilityId({ agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-sonnet-4-5' });
    const capATarget = buildSupervisionExecutionCapabilityId({ agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-opus-4-6' });
    const capB = buildSupervisionExecutionCapabilityId({ agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6' });

    const makeDualDefaults = (aModel: string, bRole: 'executor' | 'auditor' | 'both') => normalizeSupervisorDefaultConfig({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            { capabilityId: buildSupervisionExecutionCapabilityId({ agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: aModel }), agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: aModel, role: 'executor' },
            { capabilityId: capB, agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6', role: bRole },
          ],
        },
        economyTaskPool: { configs: [] },
      },
    });

    // Device override already has (opus, bRole='both').
    // Real account initially has (sonnet, bRole='auditor'), and after quick-switch has (opus, bRole='auditor').
    const deviceDefaults = makeDualDefaults('claude-opus-4-6', 'both');
    let accountDefaults = makeDualDefaults('claude-sonnet-4-5', 'auditor');
    fetchDefaultsStateMock.mockImplementation(async () => ({
      defaults: deviceDefaults,
      accountDefaults,
      deviceDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    } satisfies SessionSupervisorDefaultsState));
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      { sessionName: 'deck_sub_a', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'SubA', state: 'idle', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5', providerId: 'anthropic' },
      { sessionName: 'deck_sub_b', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport', label: 'SubB', state: 'idle', activeModel: 'gpt-5.6', requestedModel: 'gpt-5.6', providerId: 'openai' },
    ]);
    let resolveSwitch!: (v: unknown) => void;
    switchExecutionPoolModelsMock.mockImplementationOnce(() => new Promise((r) => { resolveSwitch = r; }));

    render(
      <SupervisionSettingsDialog
        serverId="srv-dual-scope"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-5.6"
        peerAuditSessions={[]}
        canControlAutomaticSupervision
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    // Switch to explicit account editing.
    fireEvent.click(await screen.findByTestId('edit-account-defaults-toggle'));
    const selA = await screen.findByTestId(`supervision-execution-pool-model-primary-${capA}`) as HTMLSelectElement;
    const targetOpus = [...selA.options].map((o) => o.value).find((m) => m.includes('opus'))!;
    const capATargetDynamic = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: targetOpus,
    });
    // Start account quick-switch A: sonnet -> opus (clean account draft).
    act(() => {
      selA.value = targetOpus;
      selA.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1));

    // Edit account Card B role: 'auditor' -> 'both' (happens to MATCH deviceDefaults!).
    const roleB = screen.getByTestId(`supervision-execution-pool-role-${capB}`) as HTMLSelectElement;
    act(() => {
      roleB.value = 'both';
      roleB.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Server updates real account A to targetOpus while account B is STILL 'auditor'!
    accountDefaults = makeDualDefaults(targetOpus, 'auditor');
    const loadsBefore = fetchDefaultsStateMock.mock.calls.length;
    await act(async () => {
      resolveSwitch({
        ok: true, dryRun: false, configUpdated: true, changed: true,
        updatedEntries: [{
          pool: 'primary',
          before: { capabilityId: capA, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-sonnet-4-5', role: 'executor' },
          after: { capabilityId: capATargetDynamic, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: targetOpus, role: 'executor' },
        }],
        unchangedEntries: [], matchedEntries: [], sessionResults: [],
      });
    });

    // Keep reference clean if capATarget unused
    expect(capATarget).toBeTruthy();

    await waitFor(() => expect(fetchDefaultsStateMock.mock.calls.length).toBeGreaterThan(loadsBefore));
    // Account draft Card B ('both') MUST survive because accountDefaults.B is still 'auditor' (even though deviceDefaults.B === 'both')!
    await waitFor(() => {
      expect((screen.getByTestId(`supervision-execution-pool-role-${capB}`) as HTMLSelectElement).value).toBe('both');
    });
    resetExecutionPoolQuickSwitchStoreForTests();
  });
});
