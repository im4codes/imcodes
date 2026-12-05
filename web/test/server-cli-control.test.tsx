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
