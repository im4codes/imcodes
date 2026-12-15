/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SUPPORTED_LOCALES } from '../src/i18n/locales/index.js';

const { apiFetchMock, getServerCliControlMock, updateServerCliControlMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  getServerCliControlMock: vi.fn(),
  updateServerCliControlMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: vi.fn(),
}));

vi.mock('../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  getServerCliControl: (...args: unknown[]) => getServerCliControlMock(...args),
  updateServerCliControl: (...args: unknown[]) => updateServerCliControlMock(...args),
  updateMyServerPrivateDevicePolicy: vi.fn(),
  getApiBaseUrl: () => 'https://app.im.codes',
  listPasskeys: vi.fn(async () => ({ credentials: [] })),
  deletePasskey: vi.fn(),
  passkeyRegisterBegin: vi.fn(),
  passkeyRegisterComplete: vi.fn(),
}));

import { DashboardPage } from '../src/pages/DashboardPage.js';
import { ServerList } from '../src/components/ServerList.js';

const REQUIRED_CLI_CONTROL_KEYS = [
  'cli_control_toggle',
  'cli_control_hint',
  'cli_control_groups_label',
  'cli_control_scope_selected',
  'cli_control_scope_empty_warning',
  'cli_control_scope_solo',
  'cli_control_loading',
  'cli_control_save_failed',
  'cli_control_stale_groups_warning',
  'cli_control_clear_stale_groups',
  'cli_control_needs_reconfirm_warning',
  'cli_control_reconfirm_action',
  'cli_control_auto_unlock_toggle',
  'cli_control_auto_unlock_hint',
] as const;

describe('Web Server CLI control UI and 7-locale i18n', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders CLI control toggle only for owned hosts, pre-selects default enterprise/group path, and updates checked teams', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') {
        return {
          servers: [
            {
              id: 'srv-owned',
              name: 'My Host',
              status: 'online',
              lastHeartbeatAt: Date.now(),
              createdAt: 1_700_000_000_000,
              isOwner: true,
              cliControlEnabled: false,
              cliControlTeamIds: null,
              defaultCliControlTeamIds: ['dept-sub'],
            },
            {
              id: 'srv-shared',
              name: 'Teammate Host',
              status: 'online',
              lastHeartbeatAt: Date.now(),
              createdAt: 1_700_000_000_000,
              isOwner: false,
            },
          ],
        };
      }
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    updateServerCliControlMock
      .mockResolvedValueOnce({
        ok: true,
        serverId: 'srv-owned',
        enabled: true,
        runtimeStatus: 'active',
        teamIds: ['dept-sub'],
        defaultTeamIds: ['dept-sub'],
        availableTeams: [
          { id: 'dept-sub', name: 'Mobile QA', role: 'owner', direct: true, displayPath: 'Engineering / Mobile QA' },
          { id: 'dept-other', name: 'Infra', role: 'member', direct: false, displayPath: 'Engineering / Infra' },
        ],
      })
      .mockResolvedValueOnce({
        ok: true,
        serverId: 'srv-owned',
        enabled: true,
        runtimeStatus: 'active',
        teamIds: ['dept-sub', 'dept-other'],
        defaultTeamIds: ['dept-sub'],
        availableTeams: [
          { id: 'dept-sub', name: 'Mobile QA', role: 'owner', direct: true, displayPath: 'Engineering / Mobile QA' },
          { id: 'dept-other', name: 'Infra', role: 'member', direct: false, displayPath: 'Engineering / Infra' },
        ],
      });

    render(
      <DashboardPage
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    const ownedToggle = await screen.findByTestId('server-cli-control-toggle-srv-owned') as HTMLInputElement;
    expect(ownedToggle.checked).toBe(false);
    expect(screen.queryByTestId('server-cli-control-srv-shared')).toBeNull();

    // Enable CLI control -> saves without teamIds so server pre-selects default group and returns displayPath
    fireEvent.click(ownedToggle);
    await waitFor(() => {
      expect(updateServerCliControlMock).toHaveBeenCalledWith('srv-owned', { enabled: true });
    });

    const deptSubCheckbox = await screen.findByTestId('server-cli-control-team-srv-owned-dept-sub') as HTMLInputElement;
    const deptOtherCheckbox = screen.getByTestId('server-cli-control-team-srv-owned-dept-other') as HTMLInputElement;
    expect(deptSubCheckbox.checked).toBe(true);
    expect(deptOtherCheckbox.checked).toBe(false);
    expect(screen.getByText('Engineering / Mobile QA')).toBeTruthy();
    expect(screen.getByText('server.cli_control_scope_selected')).toBeTruthy();

    // Check second department -> updates teamIds
    fireEvent.click(deptOtherCheckbox);
    await waitFor(() => {
      expect(updateServerCliControlMock).toHaveBeenCalledWith('srv-owned', {
        enabled: true,
        teamIds: ['dept-sub', 'dept-other'],
      });
    });
  });

  it('revokes cleanly without stale teamIds, strips invisible stale groups on edits, and never falls back to solo notice after losing groups', () => {
    const onUpdate = vi.fn();
    const { rerender } = render(
      <ServerList
        onSelectServer={vi.fn()}
        onUpdateCliControl={onUpdate}
        servers={[{
          id: 'srv-stale',
          name: 'Stale Host',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          cliControlEnabled: true,
          cliControlTeamIds: ['team-lost', 'team-a'],
        }]}
        cliControlStateByServer={{
          'srv-stale': {
            availableTeams: [
              { id: 'team-a', name: 'Alpha', role: 'owner' },
              { id: 'team-b', name: 'Beta', role: 'member' },
            ],
          },
        }}
      />,
    );

    expect(screen.getByTestId('server-cli-control-stale-srv-stale')).toBeTruthy();

    fireEvent.click(screen.getByTestId('server-cli-control-team-srv-stale-team-b'));
    expect(onUpdate).toHaveBeenLastCalledWith('srv-stale', true, ['team-a', 'team-b']);

    fireEvent.click(screen.getByTestId('server-cli-control-clear-stale-srv-stale'));
    expect(onUpdate).toHaveBeenLastCalledWith('srv-stale', true, ['team-a']);

    fireEvent.click(screen.getByTestId('server-cli-control-toggle-srv-stale'));
    expect(onUpdate).toHaveBeenLastCalledWith('srv-stale', false, undefined);

    rerender(
      <ServerList
        onSelectServer={vi.fn()}
        onUpdateCliControl={onUpdate}
        servers={[{
          id: 'srv-stale',
          name: 'Stale Host',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          cliControlEnabled: true,
          cliControlTeamIds: ['team-lost'],
        }]}
        cliControlStateByServer={{
          'srv-stale': { availableTeams: [], hostHasBoundGroups: true },
        }}
      />,
    );
    expect(screen.queryByText('server.cli_control_scope_solo')).toBeNull();
    expect(screen.getByText('server.cli_control_scope_empty_warning')).toBeTruthy();

    rerender(
      <ServerList
        onSelectServer={vi.fn()}
        onUpdateCliControl={onUpdate}
        servers={[{
          id: 'srv-err',
          name: 'Err Host',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          cliControlEnabled: true,
          cliControlTeamIds: null,
        }]}
        cliControlStateByServer={{
          'srv-err': { error: 'Failed to load' },
        }}
      />,
    );
    expect(screen.queryByText('server.cli_control_scope_solo')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('shows empty-selection warning when user has groups with [] selected, and solo message when user has no groups', () => {
    const onUpdate = vi.fn();
    const { rerender } = render(
      <ServerList
        onSelectServer={vi.fn()}
        onUpdateCliControl={onUpdate}
        servers={[{
          id: 'srv-1',
          name: 'Box',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          cliControlEnabled: true,
          cliControlTeamIds: [],
        }]}
        cliControlStateByServer={{
          'srv-1': { availableTeams: [{ id: 't1', name: 'Alpha', role: 'owner' }] },
        }}
      />,
    );
    expect(screen.getByText('server.cli_control_scope_empty_warning')).toBeTruthy();

    rerender(
      <ServerList
        onSelectServer={vi.fn()}
        onUpdateCliControl={onUpdate}
        servers={[{
          id: 'srv-1',
          name: 'Box',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          cliControlEnabled: true,
          cliControlTeamIds: null,
        }]}
        cliControlStateByServer={{ 'srv-1': { availableTeams: [] } }}
      />,
    );
    expect(screen.getByText('server.cli_control_scope_solo')).toBeTruthy();

    rerender(
      <ServerList
        onSelectServer={vi.fn()}
        onUpdateCliControl={onUpdate}
        servers={[{
          id: 'srv-1',
          name: 'Box',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          cliControlEnabled: true,
          cliControlTeamIds: ['t1'],
          cliControlRuntimeStatus: 'unconfirmed',
        }]}
        cliControlStateByServer={{
          'srv-1': {
            availableTeams: [{ id: 't1', name: 'Alpha', role: 'owner' }],
            runtimeStatus: 'unconfirmed',
          },
        }}
      />,
    );
    expect(screen.getByText('server.cli_control_needs_reconfirm_warning')).toBeTruthy();
    fireEvent.click(screen.getByTestId('server-cli-control-reconfirm-srv-1'));
    expect(onUpdate).toHaveBeenCalledWith('srv-1', true, ['t1']);

    // Stale or missing runtimeStatus while enabled must also show warning (never assume active)
    rerender(
      <ServerList
        onSelectServer={vi.fn()}
        onUpdateCliControl={onUpdate}
        servers={[{
          id: 'srv-1',
          name: 'Box',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          cliControlEnabled: true,
          cliControlTeamIds: ['t1'],
          cliControlRuntimeStatus: 'stale',
        }]}
        // Cached cliState still says 'active', but fresher server list item says 'stale' -> warning MUST show!
        cliControlStateByServer={{
          'srv-1': {
            availableTeams: [{ id: 't1', name: 'Alpha', role: 'owner' }],
            runtimeStatus: 'active',
          },
        }}
      />,
    );
    expect(screen.getByText('server.cli_control_needs_reconfirm_warning')).toBeTruthy();
  });

  it('DashboardPage updates cached runtimeStatus immediately when server list transitions between active and unconfirmed', async () => {
    getServerCliControlMock.mockResolvedValue({
      ok: true,
      serverId: 'srv-dash',
      enabled: true,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
      hostHasBoundGroups: true,
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') {
        return {
          servers: [{
            id: 'srv-dash',
            name: 'Dash Host',
            status: 'online',
            lastHeartbeatAt: Date.now(),
            createdAt: 1_700_000_000_000,
            isOwner: true,
            cliControlEnabled: true,
            cliControlTeamIds: ['t1'],
            cliControlRuntimeStatus: 'active',
          }],
        };
      }
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    const { rerender } = render(
      <DashboardPage
        servers={[{
          id: 'srv-dash',
          name: 'Dash Host',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          isOwner: true,
          cliControlEnabled: true,
          cliControlTeamIds: ['t1'],
          cliControlRuntimeStatus: 'active',
        }]}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    await screen.findByTestId('server-cli-control-team-srv-dash-t1');
    expect(screen.queryByTestId('server-cli-control-reconfirm-srv-dash')).toBeNull();

    // Parent server list refreshes with unconfirmed status -> DashboardPage must NOT stick to stale cached 'active'
    rerender(
      <DashboardPage
        servers={[{
          id: 'srv-dash',
          name: 'Dash Host',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          isOwner: true,
          cliControlEnabled: true,
          cliControlTeamIds: ['t1'],
          cliControlRuntimeStatus: 'unconfirmed',
        }]}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect(screen.getByTestId('server-cli-control-reconfirm-srv-dash')).toBeTruthy();

    // And when fresh status becomes active again, warning clears cleanly
    rerender(
      <DashboardPage
        servers={[{
          id: 'srv-dash',
          name: 'Dash Host',
          status: 'online',
          lastHeartbeatAt: Date.now(),
          createdAt: 1_700_000_000_000,
          isOwner: true,
          cliControlEnabled: true,
          cliControlTeamIds: ['t1'],
          cliControlRuntimeStatus: 'active',
        }]}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('server-cli-control-reconfirm-srv-dash')).toBeNull();
  });

  it('renders MCP auto-unlock checkbox unchecked by default only when CLI control is enabled, persists changes without flicker, and resets on disable', async () => {
    vi.useFakeTimers();
    try {
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === '/api/server') {
          return {
            servers: [{
              id: 'srv-unlock',
              name: 'Unlock Host',
              status: 'online',
              lastHeartbeatAt: Date.now(),
              createdAt: 1_700_000_000_000,
              isOwner: true,
              cliControlEnabled: false,
              cliControlAutoUnlockEnabled: false,
              cliControlTeamIds: null,
              defaultCliControlTeamIds: ['t1'],
            }],
          };
        }
        if (path === '/api/auth/user/me/keys') return { keys: [] };
        return {};
      });

      updateServerCliControlMock
        .mockResolvedValueOnce({
          ok: true,
          serverId: 'srv-unlock',
          enabled: true,
          autoUnlockEnabled: false,
          runtimeStatus: 'unconfirmed',
          teamIds: ['t1'],
          defaultTeamIds: ['t1'],
          availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
        })
        .mockResolvedValueOnce({
          ok: true,
          serverId: 'srv-unlock',
          enabled: true,
          autoUnlockEnabled: true,
          runtimeStatus: 'unconfirmed',
          teamIds: ['t1'],
          defaultTeamIds: ['t1'],
          availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
        })
        .mockResolvedValueOnce({
          ok: true,
          serverId: 'srv-unlock',
          enabled: false,
          autoUnlockEnabled: false,
          runtimeStatus: 'disabled',
          teamIds: ['t1'],
          defaultTeamIds: ['t1'],
          availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
        })
        .mockResolvedValueOnce({
          ok: true,
          serverId: 'srv-unlock',
          enabled: true,
          autoUnlockEnabled: false,
          runtimeStatus: 'active',
          teamIds: ['t1'],
          defaultTeamIds: ['t1'],
          availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
        });

      getServerCliControlMock.mockResolvedValue({
        ok: true,
        serverId: 'srv-unlock',
        enabled: true,
        autoUnlockEnabled: true,
        runtimeStatus: 'active',
        teamIds: ['t1'],
        defaultTeamIds: ['t1'],
        availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
      });

      render(
        <DashboardPage
          onSelectServer={vi.fn()}
          onLogout={vi.fn()}
          onOpenUsageSummary={vi.fn()}
          sharedEntries={[]}
          sharedEntriesLoading={false}
          sharedEntriesLoaded={true}
          sharedEntriesError={null}
          openingSharedEntryId={null}
          onOpenSharedEntry={vi.fn()}
          onRefreshSharedEntries={vi.fn()}
        />,
      );

      // Hidden when CLI control is disabled
      const cliToggle = await screen.findByTestId('server-cli-control-toggle-srv-unlock') as HTMLInputElement;
      expect(cliToggle.checked).toBe(false);
      expect(screen.queryByTestId('server-cli-control-auto-unlock-srv-unlock')).toBeNull();

      // Enable CLI control -> auto-unlock checkbox appears UNCHECKED by default
      fireEvent.click(cliToggle);
      const unlockCheckbox = await screen.findByTestId('server-cli-control-auto-unlock-srv-unlock') as HTMLInputElement;
      expect(unlockCheckbox.checked).toBe(false);
      expect(screen.getByText('server.cli_control_auto_unlock_toggle')).toBeTruthy();
      expect(screen.getByText('server.cli_control_auto_unlock_hint')).toBeTruthy();

      // Check auto-unlock -> persists enabled=true, autoUnlockEnabled=true and stays checked past 450ms refresh timer
      fireEvent.click(unlockCheckbox);
      await waitFor(() => {
        expect(updateServerCliControlMock).toHaveBeenLastCalledWith('srv-unlock', { enabled: true, autoUnlockEnabled: true });
      });
      await waitFor(() => {
        expect((screen.getByTestId('server-cli-control-auto-unlock-srv-unlock') as HTMLInputElement).checked).toBe(true);
      });

      await vi.advanceTimersByTimeAsync(500);
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-unlock') as HTMLInputElement).checked).toBe(true);

      // Disable CLI control -> auto-unlock hides; re-enabling keeps auto-unlock unchecked!
      fireEvent.click(screen.getByTestId('server-cli-control-toggle-srv-unlock'));
      await waitFor(() => {
        expect(screen.queryByTestId('server-cli-control-auto-unlock-srv-unlock')).toBeNull();
      });
      fireEvent.click(screen.getByTestId('server-cli-control-toggle-srv-unlock'));
      const reopenedUnlock = await screen.findByTestId('server-cli-control-auto-unlock-srv-unlock') as HTMLInputElement;
      expect(reopenedUnlock.checked).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prevents hung detail GET, in-flight 450ms refresh, and stale parent heartbeat snapshots from overwriting optimistic/confirmed auto-unlock state, and rolls back on failure', async () => {
    const deferred = <T,>() => {
      let resolve!: (val: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const initialDetailGetDeferred = deferred<Record<string, unknown>>();
    const patchEnableDeferred = deferred<Record<string, unknown>>();
    const refresh450GetDeferred = deferred<Record<string, unknown>>();
    const patchUncheckDeferred = deferred<Record<string, unknown>>();
    const patchFailDeferred = deferred<Record<string, unknown>>();

    const makeExternalServer = (heartbeatAt: number) => ({
      id: 'srv-race',
      name: 'Race Host',
      status: 'online',
      lastHeartbeatAt: heartbeatAt,
      createdAt: 1_700_000_000_000,
      isOwner: true,
      cliControlEnabled: true,
      cliControlAutoUnlockEnabled: false,
      cliControlTeamIds: ['t1'],
      cliControlRuntimeStatus: 'active' as const,
    });

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') return { servers: [makeExternalServer(1000)] };
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    getServerCliControlMock
      .mockImplementationOnce(() => initialDetailGetDeferred.promise)
      .mockImplementationOnce(() => refresh450GetDeferred.promise);

    updateServerCliControlMock
      .mockImplementationOnce(() => patchEnableDeferred.promise)
      .mockImplementationOnce(() => patchUncheckDeferred.promise)
      .mockImplementationOnce(() => patchFailDeferred.promise);

    const { rerender } = render(
      <DashboardPage
        servers={[makeExternalServer(1000)]}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    const checkbox = await screen.findByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    // 1. While initial detail GET is hung returning false,
    // click auto-unlock -> MUST immediately show checked=true during save (zero snap-back!)
    fireEvent.click(checkbox);
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).checked).toBe(true);

    // Resolve PATCH -> confirmed true (runtimeStatus 'unconfirmed' schedules 450ms refresh)
    patchEnableDeferred.resolve({
      ok: true,
      serverId: 'srv-race',
      enabled: true,
      autoUnlockEnabled: true,
      runtimeStatus: 'unconfirmed',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
    });
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).disabled).toBe(false);
    });
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).checked).toBe(true);

    // 2. Late hung initial detail GET resolves with stale autoUnlockEnabled=false -> MUST NOT clobber true!
    initialDetailGetDeferred.resolve({
      ok: true,
      serverId: 'srv-race',
      enabled: true,
      autoUnlockEnabled: false,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).checked).toBe(true);

    // 3. Parent re-renders with updated heartbeat while keeping stale cliControlAutoUnlockEnabled=false -> MUST stay true!
    rerender(
      <DashboardPage
        servers={[makeExternalServer(2000)]}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).checked).toBe(true);

    // 4. Wait past 450ms timer so second getServerCliControl starts and stays IN-FLIGHT;
    // user clicks to UNCHECK auto-unlock -> checkbox shows false; then late 450ms refresh resolves true -> MUST NOT overwrite false!
    await waitFor(() => {
      expect(getServerCliControlMock).toHaveBeenCalledTimes(2);
    });
    fireEvent.click(screen.getByTestId('server-cli-control-auto-unlock-srv-race'));
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).checked).toBe(false);

    refresh450GetDeferred.resolve({
      ok: true,
      serverId: 'srv-race',
      enabled: true,
      autoUnlockEnabled: true,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
    });
    patchUncheckDeferred.resolve({
      ok: true,
      serverId: 'srv-race',
      enabled: true,
      autoUnlockEnabled: false,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
    });
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).disabled).toBe(false);
    });
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).checked).toBe(false);

    // 5. Save failure rolls back optimistic target cleanly and shows error alert
    fireEvent.click(screen.getByTestId('server-cli-control-auto-unlock-srv-race'));
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).checked).toBe(true);
    patchFailDeferred.reject(new Error('network_500'));
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-race') as HTMLInputElement).checked).toBe(false);
    });
    expect(screen.getByRole('alert').textContent).toBe('server.cli_control_save_failed');
  });

  it('ignores stale detail-GET rejection after a newer confirmed write', async () => {
    let rejectDetail!: (err: unknown) => void;
    const srvErrRace = {
      id: 'srv-err-race',
      name: 'Err Race Host',
      status: 'online',
      lastHeartbeatAt: 1000,
      createdAt: 1_700_000_000_000,
      isOwner: true,
      cliControlEnabled: true,
      cliControlAutoUnlockEnabled: false,
      cliControlTeamIds: ['t1'],
      cliControlRuntimeStatus: 'active' as const,
    };
    getServerCliControlMock.mockImplementationOnce(() => new Promise((_res, rej) => { rejectDetail = rej; }));
    updateServerCliControlMock.mockResolvedValueOnce({
      ok: true,
      serverId: 'srv-err-race',
      enabled: true,
      autoUnlockEnabled: true,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') return { servers: [srvErrRace] };
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    render(
      <DashboardPage
        servers={[srvErrRace]}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    const checkbox = await screen.findByTestId('server-cli-control-auto-unlock-srv-err-race') as HTMLInputElement;
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-err-race') as HTMLInputElement).checked).toBe(true);
    });

    rejectDetail(new Error('stale_detail_failure'));
    await new Promise((r) => setTimeout(r, 20));
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-err-race') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refreshes true -> local false -> remote true on authoritative serverInventoryVersion updates while rejecting pre-write snapshots and preserving WS heartbeats', async () => {
    const initialSrv = {
      id: 'srv-roundtrip',
      name: 'Original Name',
      status: 'online',
      lastHeartbeatAt: 1000,
      createdAt: 1_700_000_000_000,
      isOwner: true,
      cliControlEnabled: true,
      cliControlAutoUnlockEnabled: true,
      cliControlTeamIds: ['t1'],
      cliControlRuntimeStatus: 'active' as const,
    };
    getServerCliControlMock.mockResolvedValue({
      enabled: true,
      autoUnlockEnabled: true,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
      hostHasBoundGroups: true,
    });
    updateServerCliControlMock.mockResolvedValueOnce({
      ok: true,
      serverId: 'srv-roundtrip',
      enabled: true,
      autoUnlockEnabled: false,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
      hostHasBoundGroups: true,
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') return { servers: [initialSrv] };
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    const { rerender } = render(
      <DashboardPage
        servers={[initialSrv]}
        serverInventoryVersion={1}
        serverInventoryRequestStartedAt={1000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    const checkbox = await screen.findByTestId('server-cli-control-auto-unlock-srv-roundtrip') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    // Local user disables auto-unlock
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-roundtrip') as HTMLInputElement).checked).toBe(false);
    });
    expect(updateServerCliControlMock).toHaveBeenCalledWith('srv-roundtrip', { enabled: true, autoUnlockEnabled: false });

    // WS heartbeat carries stale autoUnlockEnabled=true with the SAME serverInventoryVersion=1 -> must NOT clobber false
    rerender(
      <DashboardPage
        servers={[{ ...initialSrv, lastHeartbeatAt: 2000, cliControlAutoUnlockEnabled: true }]}
        serverInventoryVersion={1}
        serverInventoryRequestStartedAt={1000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-roundtrip') as HTMLInputElement).checked).toBe(false);

    // Pre-write /api/server snapshot (requestStartedAt=500 < writeAt) -> must NOT clobber local confirmed false
    rerender(
      <DashboardPage
        servers={[{ ...initialSrv, name: 'Stale Snapshot Name', cliControlAutoUnlockEnabled: true }]}
        serverInventoryVersion={2}
        serverInventoryRequestStartedAt={500}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-roundtrip') as HTMLInputElement).checked).toBe(false);

    // Authoritative newer /api/server refresh where another client toggled autoUnlock back to true (extSig matches initial true!)
    rerender(
      <DashboardPage
        servers={[{ ...initialSrv, name: 'Renamed Remotely', cliControlAutoUnlockEnabled: true }]}
        serverInventoryVersion={3}
        serverInventoryRequestStartedAt={Date.now() + 5000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-roundtrip') as HTMLInputElement).checked).toBe(true);
    });
    expect(screen.getByText('Renamed Remotely')).toBeTruthy();

    // Subsequent heartbeat keeps refreshed true
    rerender(
      <DashboardPage
        servers={[{ ...initialSrv, name: 'Renamed Remotely', lastHeartbeatAt: 9999, cliControlAutoUnlockEnabled: true }]}
        serverInventoryVersion={3}
        serverInventoryRequestStartedAt={Date.now() + 5000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-roundtrip') as HTMLInputElement).checked).toBe(true);
  });

  it('refreshes false -> local true -> remote false on authoritative refresh and passes merged primary-only inventory to onServersLoaded', async () => {
    const primarySrv = {
      id: 'srv-rev-trip',
      name: 'Primary Host',
      status: 'online',
      lastHeartbeatAt: 1000,
      createdAt: 1_700_000_000_000,
      isOwner: true,
      cliControlEnabled: true,
      cliControlAutoUnlockEnabled: false,
      cliControlTeamIds: ['t1'],
      cliControlRuntimeStatus: 'active' as const,
    };
    const companionSrv = {
      id: 'srv-companion',
      name: 'Companion Host',
      status: 'online',
      lastHeartbeatAt: 1000,
      createdAt: 1_700_000_000_000,
      accountUserId: 'acc-2',
      accountBadge: 'work',
    };
    const onServersLoaded = vi.fn();
    getServerCliControlMock.mockResolvedValue({
      enabled: true,
      autoUnlockEnabled: false,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
      hostHasBoundGroups: true,
    });
    updateServerCliControlMock.mockResolvedValueOnce({
      ok: true,
      serverId: 'srv-rev-trip',
      enabled: true,
      autoUnlockEnabled: true,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
      hostHasBoundGroups: true,
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') return { servers: [primarySrv] };
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    const { rerender } = render(
      <DashboardPage
        servers={[primarySrv, companionSrv]}
        serverInventoryVersion={1}
        serverInventoryRequestStartedAt={1000}
        onServersLoaded={onServersLoaded}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    const checkbox = await screen.findByTestId('server-cli-control-auto-unlock-srv-rev-trip') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(onServersLoaded).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'srv-rev-trip', cliControlAutoUnlockEnabled: false })],
      { requestStartedAt: expect.any(Number) },
    );
    expect(onServersLoaded.mock.calls[0][0].some((s: { id: string }) => s.id === 'srv-companion')).toBe(false);

    // Local check -> true
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-rev-trip') as HTMLInputElement).checked).toBe(true);
    });

    // Authoritative newer refresh returns remote false (matching initial pre-toggle value)
    rerender(
      <DashboardPage
        servers={[{ ...primarySrv, cliControlAutoUnlockEnabled: false }, companionSrv]}
        serverInventoryVersion={2}
        serverInventoryRequestStartedAt={Date.now() + 5000}
        onServersLoaded={onServersLoaded}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-rev-trip') as HTMLInputElement).checked).toBe(false);
    });
  });

  it('clears stale confirmedCliControlRef on internal loadData() (e.g. ApiKeyManager onKeysChanged) even without serverInventoryVersion', async () => {
    const initialSrv = {
      id: 'srv-loaddata',
      name: 'Initial Host',
      status: 'online',
      lastHeartbeatAt: 1000,
      createdAt: 1_700_000_000_000,
      isOwner: true,
      cliControlEnabled: true,
      cliControlAutoUnlockEnabled: true,
      cliControlTeamIds: ['t1'],
      cliControlRuntimeStatus: 'active' as const,
    };
    let serverGetCount = 0;
    const onServersLoaded = vi.fn();
    getServerCliControlMock.mockResolvedValue({
      enabled: true,
      autoUnlockEnabled: true,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
      hostHasBoundGroups: true,
    });
    updateServerCliControlMock.mockResolvedValueOnce({
      ok: true,
      serverId: 'srv-loaddata',
      enabled: true,
      autoUnlockEnabled: false,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [{ id: 't1', name: 'Ops', role: 'owner' }],
      hostHasBoundGroups: true,
    });
    apiFetchMock.mockImplementation(async (path: string, opts?: { method?: string }) => {
      if (path === '/api/server') {
        serverGetCount += 1;
        if (serverGetCount === 1) return { servers: [initialSrv] };
        return { servers: [{ ...initialSrv, name: 'Refreshed Host', cliControlAutoUnlockEnabled: true }] };
      }
      if (path === '/api/auth/user/me/keys' && opts?.method === 'POST') {
        return { id: 'k-new', apiKey: 'imk_generated_test_key' };
      }
      if (path === '/api/auth/user/me/keys') {
        return { keys: [] };
      }
      return {};
    });

    render(
      <DashboardPage
        servers={[initialSrv]}
        onServersLoaded={onServersLoaded}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    const checkbox = await screen.findByTestId('server-cli-control-auto-unlock-srv-loaddata') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    // Local user unchecks auto-unlock -> confirmedCliControlRef = false
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-loaddata') as HTMLInputElement).checked).toBe(false);
    });

    // Trigger DashboardPage internal loadData() via ApiKeyManager onKeysChanged (key generation)
    fireEvent.click(screen.getByRole('tab', { name: /dashboard\.tabs\.api_keys/ }));
    fireEvent.click(screen.getByRole('button', { name: 'api_key.generate' }));
    await waitFor(() => {
      expect(serverGetCount).toBeGreaterThanOrEqual(2);
    });
    fireEvent.click(screen.getByRole('tab', { name: /dashboard\.tabs\.devices/ }));
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-loaddata') as HTMLInputElement).checked).toBe(true);
    });
    expect(screen.getByText('Refreshed Host')).toBeTruthy();
  });

  it('completes loading and renders availableTeams when initial getServerCliControl resolves slower than inventory refresh without overwriting newer list policy', async () => {
    let resolveDetail!: (value: unknown) => void;
    const initialSrv = {
      id: 'srv-slow-detail',
      name: 'Slow Detail Host',
      status: 'online',
      lastHeartbeatAt: 1000,
      createdAt: 1_700_000_000_000,
      isOwner: true,
      cliControlEnabled: true,
      cliControlAutoUnlockEnabled: false,
      cliControlTeamIds: ['t-ops'],
      cliControlRuntimeStatus: 'unconfirmed' as const,
    };
    getServerCliControlMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveDetail = resolve;
    }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') {
        return {
          servers: [{
            ...initialSrv,
            cliControlAutoUnlockEnabled: true,
            cliControlRuntimeStatus: 'active' as const,
          }],
        };
      }
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    const { rerender } = render(
      <DashboardPage
        servers={[initialSrv]}
        serverInventoryVersion={1}
        serverInventoryRequestStartedAt={1000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    // Wait for initial loadData() to finish (which advances authRefreshSeqRef and sets autoUnlock=true, active)
    const checkbox = await screen.findByTestId('server-cli-control-auto-unlock-srv-slow-detail') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    expect(screen.queryByText('server.cli_control_loading')).toBeTruthy();
    expect(getServerCliControlMock).toHaveBeenCalledTimes(1);

    // Slow initial getServerCliControl now finishes with stale policy (false/unconfirmed) + Ops group
    resolveDetail({
      enabled: true,
      autoUnlockEnabled: false,
      runtimeStatus: 'unconfirmed',
      teamIds: ['t-ops'],
      defaultTeamIds: ['t-ops'],
      availableTeams: [{ id: 't-ops', name: 'Ops', role: 'owner' }],
      hostHasBoundGroups: true,
    });

    await waitFor(() => {
      expect(screen.getByText('Ops')).toBeTruthy();
    });
    expect(screen.queryByText('server.cli_control_loading')).toBeNull();
    // Newer list policy & runtimeStatus must be preserved rather than overwritten by stale detail GET
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-slow-detail') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText('server.cli_control_needs_reconfirm_warning')).toBeNull();

    // Subsequent list refresh keeps groups loaded cleanly
    rerender(
      <DashboardPage
        servers={[{ ...initialSrv, cliControlAutoUnlockEnabled: true, cliControlRuntimeStatus: 'active' as const }]}
        serverInventoryVersion={2}
        serverInventoryRequestStartedAt={Date.now() + 5000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect(screen.getByText('Ops')).toBeTruthy();
    expect(screen.queryByText('server.cli_control_loading')).toBeNull();
    expect(getServerCliControlMock).toHaveBeenCalledTimes(1);
  });

  it('never replays a rejected pre-write or mid-write snapshot on subsequent same-version heartbeats even when runtimeStatus and teamIds differ', async () => {
    let resolvePatch!: (value: unknown) => void;
    const srvV1 = {
      id: 'srv-stale-replay',
      name: 'Replay Host',
      status: 'online',
      lastHeartbeatAt: 1000,
      createdAt: 1_700_000_000_000,
      isOwner: true,
      cliControlEnabled: true,
      cliControlAutoUnlockEnabled: true,
      cliControlTeamIds: ['t1'],
      cliControlRuntimeStatus: 'active' as const,
    };
    getServerCliControlMock.mockResolvedValue({
      enabled: true,
      autoUnlockEnabled: true,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [
        { id: 't1', name: 'Ops', role: 'owner' },
        { id: 't2', name: 'Dev', role: 'owner' },
      ],
      hostHasBoundGroups: true,
    });
    updateServerCliControlMock.mockResolvedValueOnce({
      ok: true,
      serverId: 'srv-stale-replay',
      enabled: true,
      autoUnlockEnabled: false,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [
        { id: 't1', name: 'Ops', role: 'owner' },
        { id: 't2', name: 'Dev', role: 'owner' },
      ],
      hostHasBoundGroups: true,
    });
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/server') return { servers: [srvV1] };
      if (path === '/api/auth/user/me/keys') return { keys: [] };
      return {};
    });

    const { rerender } = render(
      <DashboardPage
        servers={[srvV1]}
        serverInventoryVersion={1}
        serverInventoryRequestStartedAt={1000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );

    const checkbox = await screen.findByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    // Local user unchecks -> PATCH commits false
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement).checked).toBe(false);
    });

    // Pre-write v2 snapshot with DIFFERENT runtimeStatus & teamIds (requestStartedAt=500 < writeAt) -> must be rejected
    const staleV2 = {
      ...srvV1,
      cliControlAutoUnlockEnabled: true,
      cliControlRuntimeStatus: 'stale' as const,
      cliControlTeamIds: ['t1', 't2'],
    };
    rerender(
      <DashboardPage
        servers={[staleV2]}
        serverInventoryVersion={2}
        serverInventoryRequestStartedAt={500}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement).checked).toBe(false);

    // Subsequent same-version v2 heartbeat (still carrying staleV2 fields, only lastHeartbeatAt advances) -> MUST stay false!
    rerender(
      <DashboardPage
        servers={[{ ...staleV2, lastHeartbeatAt: 9000 }]}
        serverInventoryVersion={2}
        serverInventoryRequestStartedAt={500}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement).checked).toBe(false);

    // Genuine newer v3 enables auto-unlock -> true
    rerender(
      <DashboardPage
        servers={[{ ...srvV1, cliControlAutoUnlockEnabled: true }]}
        serverInventoryVersion={3}
        serverInventoryRequestStartedAt={Date.now() + 5000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement).checked).toBe(true);
    });

    // Mid-write test: start second click (PATCH pending), land v4 stale while pending, finish PATCH(false), replay v4 heartbeat -> stays false
    updateServerCliControlMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolvePatch = resolve;
    }));
    fireEvent.click(screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay'));
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement).checked).toBe(false);

    const staleV4 = {
      ...srvV1,
      cliControlAutoUnlockEnabled: true,
      cliControlRuntimeStatus: 'stale' as const,
      cliControlTeamIds: ['t2'],
    };
    rerender(
      <DashboardPage
        servers={[staleV4]}
        serverInventoryVersion={4}
        serverInventoryRequestStartedAt={Date.now() + 6000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement).checked).toBe(false);

    resolvePatch({
      ok: true,
      serverId: 'srv-stale-replay',
      enabled: true,
      autoUnlockEnabled: false,
      runtimeStatus: 'active',
      teamIds: ['t1'],
      defaultTeamIds: ['t1'],
      availableTeams: [
        { id: 't1', name: 'Ops', role: 'owner' },
        { id: 't2', name: 'Dev', role: 'owner' },
      ],
      hostHasBoundGroups: true,
    });
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement).disabled).toBe(false);
    });

    // Same-version v4 heartbeat replay after PATCH finishes must STILL stay false
    rerender(
      <DashboardPage
        servers={[{ ...staleV4, lastHeartbeatAt: 12000 }]}
        serverInventoryVersion={4}
        serverInventoryRequestStartedAt={Date.now() + 6000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    expect((screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement).checked).toBe(false);

    // Genuine v5 toggles back true
    rerender(
      <DashboardPage
        servers={[{ ...srvV1, cliControlAutoUnlockEnabled: true }]}
        serverInventoryVersion={5}
        serverInventoryRequestStartedAt={Date.now() + 10000}
        onSelectServer={vi.fn()}
        onLogout={vi.fn()}
        onOpenUsageSummary={vi.fn()}
        sharedEntries={[]}
        sharedEntriesLoading={false}
        sharedEntriesLoaded={true}
        sharedEntriesError={null}
        openingSharedEntryId={null}
        onOpenSharedEntry={vi.fn()}
        onRefreshSharedEntries={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId('server-cli-control-auto-unlock-srv-stale-replay') as HTMLInputElement).checked).toBe(true);
    });
  });

  it('provides all CLI control translation keys across all 7 locales', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const json = JSON.parse(
        readFileSync(resolve(__dirname, '../src/i18n/locales', `${locale}.json`), 'utf8'),
      ) as { server?: Record<string, unknown> };
      for (const key of REQUIRED_CLI_CONTROL_KEYS) {
        const val = json.server?.[key];
        expect(typeof val === 'string' && val.trim().length > 0, `${locale}:server.${key}`).toBe(true);
      }
    }
  });
});
