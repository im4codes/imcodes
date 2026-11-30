/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useState } from 'preact/hooks';
import { SessionTabs } from '../src/components/SessionTabs.js';
import { ShareSessionDialog } from '../src/components/ShareSessionDialog.js';
import { SharedEntriesPanel } from '../src/components/SharedEntriesPanel.js';
import { MobileSharedEntriesMenu } from '../src/components/MobileSharedEntriesMenu.js';
import { SessionControls } from '../src/components/SessionControls.js';
import { discoverSharedEntries, openSharedEntry } from '../src/api.js';
import {
  canSharedActorControlSession,
  canSharedActorManageServer,
  formatSharedActorLabel,
  sharedActorRoleLabelKey,
} from '../src/tab-sharing-ui.js';
import type { SessionInfo } from '../src/types.js';
import { SHARED_ENTRIES_PANEL_COLLAPSED_STORAGE_KEY } from '../src/shared-entries-panel-preference.js';

const WEB_ROOT = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');

const apiMocks = vi.hoisted(() => ({
  listSharesForTarget: vi.fn(),
  createShare: vi.fn(),
  updateShare: vi.fn(),
  revokeShare: vi.fn(),
  getMyServerPrivateDevicePolicy: vi.fn(),
  updateMyServerPrivateDevicePolicy: vi.fn(),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    listSharesForTarget: apiMocks.listSharesForTarget,
    createShare: apiMocks.createShare,
    updateShare: apiMocks.updateShare,
    revokeShare: apiMocks.revokeShare,
    getMyServerPrivateDevicePolicy: apiMocks.getMyServerPrivateDevicePolicy,
    updateMyServerPrivateDevicePolicy: apiMocks.updateMyServerPrivateDevicePolicy,
  };
});

vi.mock('../src/components/RemoteDesktopOwnerAccess.js', () => ({
  RemoteDesktopOwnerAccess: ({ hostId, endpointLabel }: { hostId: string | null; endpointLabel: string }) => (
    <div data-testid="remote-desktop-share-access">{hostId ?? 'missing'}:{endpointLabel}</div>
  ),
}));

const messages: Record<string, string> = {
  'share.menu.shareTab': 'Share',
  'share.dialogTitle': 'Share access',
  'share.dialogSubtitle': 'Grant scoped access to {{target}}.',
  'share.target.label': 'Target',
  'share.target.currentTab': 'Current tab',
  'share.target.server': 'Whole source server',
  'share.target.serverFallback': 'This server',
  'share.role.label': 'Role',
  'share.role.viewer': 'Viewer',
  'share.role.participant': 'Participant',
  'share.role.serverMember': 'Server member',
  'share.role.serverManager': 'Server manager',
  'share.role.system': 'System',
  'share.roleHelp.viewer': 'Can view.',
  'share.roleHelp.participant': 'Can send.',
  'share.trust.title': 'Participant trust disclosure',
  'share.trust.body': 'Agents are not sandboxed.',
  'controlled_nodes.share.title': 'Share controlled node',
  'controlled_nodes.share.subtitle': 'Grant access to {{target}}',
  'controlled_nodes.share.sections_label': 'Sharing method',
  'controlled_nodes.share.account_tab': 'Account sharing',
  'controlled_nodes.share.remote_desktop_tab': 'Remote desktop invites',
  'controlled_nodes.share.role_help.viewer': 'Can view this node.',
  'controlled_nodes.share.role_help.participant': 'Can control this node.',
  'controlled_nodes.share.trust_title': 'Machine control disclosure',
  'controlled_nodes.share.trust_body': 'Only share with someone you trust.',
  'share.recipient.label': 'Recipient',
  'share.recipient.placeholder': 'User ID or email',
  'share.list.label': 'Shared users',
  'share.list.title': 'Shared users',
  'share.list.empty': 'No shared users yet',
  'share.manage.roleFor': 'Role for {{user}}',
  'share.manage.revoke': 'Revoke',
  'share.manage.revokeConfirm': 'Revoke access for {{user}}?',
  'share.sharedWithMe.title': 'Shared with me',
  'share.sharedWithMe.empty': 'No shared tabs or servers',
  'share.sharedWithMe.refresh': 'Refresh shared access',
  'share.sharedWithMe.collapse': 'Collapse shared entries',
  'share.sharedWithMe.expand': 'Expand shared entries',
  'share.sharedWithMe.count': '{{count}} shared entries',
  'share.sharedWithMe.kind.server': 'Server',
  'share.sharedWithMe.kind.tab': 'Tab',
  'share.sharedWithMe.kind.subsession': 'Sub-session',
  'share.create': 'Create share',
  'share.creating': 'Creating...',
  'share.scope.current': 'Shared scope',
  'share.indicator': '{{scope}} shared as {{role}} · {{status}}',
  'share.indicatorCompact': 'Shared as {{role}} · {{status}}',
  'share.actorLabel': '{{name}} · {{role}}',
  'share.status.active': 'Active',
  'share.status.revoked': 'Revoked',
  'share.status.expired': 'Expired',
  'share.status.target-unavailable': 'Target unavailable',
  'common.cancel': 'Cancel',
  'common.loading': 'Loading',
  'common.send': 'Send',
  'session.actions': 'Actions',
  'session.send_placeholder': 'Send to {{name}}',
  'session.send_placeholder_desktop_upload': '{{placeholder}}',
  'session.new_btn': 'New session',
  'session.pin_plain': 'Pin',
  'session.unpin_plain': 'Unpin',
  'session.restart_plain': 'Restart',
  'session.start_fresh': 'Start fresh',
  'session.rename_plain': 'Rename',
  'session.settings': 'Settings',
  'session.stop_plain': 'Stop',
  'session.clone.menu': 'Copy session',
  'session.unpin_to_stop': 'Unpin to stop',
};

describe('share provenance permission matrix', () => {
  it('keeps session participants session-scoped and grants server participants server operations only', () => {
    const sessionParticipant = { targetKind: 'main' as const, effectiveRole: 'participant' as const, status: 'active' as const };
    const serverParticipant = { targetKind: 'server' as const, effectiveRole: 'participant' as const, status: 'active' as const };
    const serverViewer = { targetKind: 'server' as const, effectiveRole: 'viewer' as const, status: 'active' as const };

    expect(canSharedActorControlSession(sessionParticipant)).toBe(true);
    expect(canSharedActorManageServer(sessionParticipant)).toBe(false);
    expect(canSharedActorControlSession(serverParticipant)).toBe(true);
    expect(canSharedActorManageServer(serverParticipant)).toBe(true);
    expect(canSharedActorControlSession(serverViewer)).toBe(false);
    expect(canSharedActorManageServer(serverViewer)).toBe(false);
    expect(canSharedActorControlSession(null)).toBe(true);
    expect(canSharedActorManageServer(null)).toBe(true);
  });
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const template = messages[key] ?? key;
      return template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(options?.[name] ?? ''));
    },
    i18n: { language: 'en' },
  }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  try { localStorage.clear(); } catch { /* throwing-storage tests restore their spies */ }
});

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    name: 'deck_alpha_brain',
    project: 'Alpha',
    role: 'brain',
    agentType: 'codex',
    state: 'idle',
    ...overrides,
  };
}

function makeQuickData() {
  return {
    data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
    loaded: true,
    recordHistory: vi.fn(),
    addCommand: vi.fn(),
    addPhrase: vi.fn(),
    removeCommand: vi.fn(),
    removePhrase: vi.fn(),
    removeHistory: vi.fn(),
    removeSessionHistory: vi.fn(),
    clearHistory: vi.fn(),
    clearSessionHistory: vi.fn(),
  };
}

function makeWs() {
  return {
    connected: true,
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    sendInput: vi.fn(),
    onMessage: vi.fn(() => () => {}),
  };
}

describe('collaborative tab sharing UI', () => {
  it('formats all effective actor roles with display-safe labels', () => {
    expect(sharedActorRoleLabelKey('viewer')).toBe('share.role.viewer');
    expect(sharedActorRoleLabelKey('participant')).toBe('share.role.participant');
    expect(sharedActorRoleLabelKey('server-member')).toBe('share.role.serverMember');
    expect(sharedActorRoleLabelKey('server-manager')).toBe('share.role.serverManager');
    expect(sharedActorRoleLabelKey('system')).toBe('share.role.system');
    expect(formatSharedActorLabel(
      (key, options) => {
        const template = messages[key] ?? key;
        return template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(options?.[name] ?? ''));
      },
      { actorDisplayName: 'Mina Manager', effectiveActorRole: 'server-manager' },
    )).toBe('Mina Manager · Server manager');
  });

  it('discovers recipient shared entries from the recipient share list', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      shares: [
        {
          id: 'share-1',
          serverId: 'srv-1',
          serverName: 'Workstation',
          role: 'viewer',
          status: 'active',
          targetLabel: 'Alpha',
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_alpha_brain' },
          createdByUserId: 'manager-secret',
        },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const entries = await discoverSharedEntries();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/shares',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(entries).toEqual([
      expect.objectContaining({
        id: 'share-1',
        serverId: 'srv-1',
        serverName: 'Workstation',
        role: 'viewer',
        status: 'active',
        targetLabel: 'Alpha',
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_alpha_brain' },
      }),
    ]);
  });

  it('opens a recipient shared tab through the share-scoped open route', async () => {
    const target = { kind: 'main' as const, serverId: 'srv-1', sessionName: 'deck_alpha_brain' };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      server: { id: 'srv-1', name: 'Workstation', status: 'online', lastHeartbeatAt: 1710000000 },
      target,
      coverage: {
        effectiveRole: 'participant',
        historyCutoffAt: 1700000000,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-1'],
        primaryShareId: 'share-1',
        authorizedAt: 1710000001,
      },
      sessions: [{ sessionName: 'deck_alpha_brain', title: 'Alpha', state: 'idle', agentType: 'codex' }],
      subSessions: [],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const opened = await openSharedEntry(target);

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/shares/open',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ target }),
      }),
    );
    expect(opened.coverage.effectiveRole).toBe('participant');
    expect(opened.sessions).toEqual([
      { sessionName: 'deck_alpha_brain', title: 'Alpha', state: 'idle', agentType: 'codex' },
    ]);
  });

  it('adds the manager share action only to the tab context menu', () => {
    const onShareSession = vi.fn();
    render(
      <SessionTabs
        sessions={[makeSession()]}
        activeSession="deck_alpha_brain"
        onSelect={() => {}}
        onNewSession={() => {}}
        onStopProject={() => {}}
        onRestartProject={() => {}}
        onShareSession={onShareSession}
        sessionsLoaded
        pinned={new Set()}
        setPinnedArr={() => {}}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();

    fireEvent.contextMenu(screen.getByRole('tab', { name: /Alpha/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));

    expect(onShareSession).toHaveBeenCalledWith(expect.objectContaining({ name: 'deck_alpha_brain' }));
  });

  it('renders passive shared-state indicators without button semantics', () => {
    render(
      <SessionTabs
        sessions={[makeSession({ sharedState: { effectiveRole: 'viewer', status: 'active' } })]}
        activeSession="deck_alpha_brain"
        onSelect={() => {}}
        onNewSession={() => {}}
        onStopProject={() => {}}
        onRestartProject={() => {}}
        sessionsLoaded
        pinned={new Set()}
        setPinnedArr={() => {}}
      />,
    );

    const indicator = screen.getByLabelText('Shared as Viewer · Active');
    expect(indicator.getAttribute('role')).not.toBe('button');
    expect(indicator.closest('button')).toBe(screen.getByRole('tab', { name: /Alpha/ }));
    expect(indicator).toHaveProperty('onclick', null);
  });

  it('renders revoked, expired, and unavailable shared-state indicators as passive states', () => {
    render(
      <SessionTabs
        sessions={[
          makeSession({
            name: 'deck_alpha_brain',
            sharedState: { effectiveRole: 'viewer', status: 'revoked', scopeLabel: 'Alpha' },
          }),
          makeSession({
            name: 'deck_beta_brain',
            project: 'Beta',
            sharedState: { effectiveRole: 'participant', status: 'expired', scopeLabel: 'Beta' },
          }),
          makeSession({
            name: 'deck_gamma_brain',
            project: 'Gamma',
            sharedState: { effectiveRole: 'viewer', status: 'target-unavailable', scopeLabel: 'Gamma' },
          }),
        ]}
        activeSession="deck_alpha_brain"
        onSelect={() => {}}
        onNewSession={() => {}}
        onStopProject={() => {}}
        onRestartProject={() => {}}
        sessionsLoaded
        pinned={new Set()}
        setPinnedArr={() => {}}
      />,
    );

    for (const label of ['Shared as Viewer · Revoked', 'Shared as Participant · Expired', 'Shared as Viewer · Target unavailable']) {
      const indicator = screen.getByLabelText(label);
      expect(indicator.getAttribute('role')).not.toBe('button');
      expect(indicator.closest('button')?.getAttribute('role')).toBe('tab');
    }
  });

  it('disables viewer share controls and direct session actions', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as never}
        activeSession={makeSession({
          runtimeType: 'transport',
          sharedState: { effectiveRole: 'viewer', status: 'active', scopeLabel: 'Alpha' },
        })}
        connected
        quickData={makeQuickData()}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox', { name: 'Message input' });
    expect(input.getAttribute('contenteditable')).toBe('false');
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTitle('Actions') as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends the latest observed dispatch id when a shared participant cancels a transport turn', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as never}
        activeSession={makeSession({
          runtimeType: 'transport',
          state: 'running',
          sharedState: {
            effectiveRole: 'participant',
            status: 'active',
            scopeLabel: 'Alpha',
            activeDispatchId: 'dispatch-123',
          },
        })}
        connected
        quickData={makeQuickData()}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox', { name: 'Message input' });
    input.textContent = '/stop';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', expect.objectContaining({
      sessionName: 'deck_alpha_brain',
      observedDispatchId: 'dispatch-123',
    }));
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('lets managers choose server or current-tab target and discloses participant trust', async () => {
    apiMocks.listSharesForTarget.mockResolvedValue([]);
    apiMocks.createShare.mockResolvedValue({
      id: 'share-1',
      targetUserId: 'user@example.test',
      targetUserDisplayName: 'User Example',
      role: 'participant',
      status: 'active',
    });

    render(
      <ShareSessionDialog
        target={{
          serverId: 'srv-1',
          serverLabel: 'Workstation',
          sessionName: 'deck_alpha_brain',
          tabLabel: 'Alpha',
        }}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByLabelText('Participant'));
    expect(screen.getByText('Participant trust disclosure')).not.toBeNull();
    fireEvent.click(screen.getByLabelText('Whole source server'));
    fireEvent.input(screen.getByLabelText('Recipient'), { target: { value: 'user@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create share' }));

    await waitFor(() => expect(apiMocks.createShare).toHaveBeenCalledTimes(1));
    expect(apiMocks.createShare).toHaveBeenCalledWith('srv-1', {
      target: { kind: 'server', serverId: 'srv-1' },
      targetUserId: 'user@example.test',
      role: 'participant',
    });
    expect(await screen.findByText('User Example')).not.toBeNull();
    expect(screen.queryByText('user@example.test')).toBeNull();
    expect(screen.queryByText('share-1')).toBeNull();
  });

  it('uses the same grant API for a fixed controlled-node target without Tab scope choices', async () => {
    apiMocks.listSharesForTarget.mockResolvedValue([]);
    apiMocks.createShare.mockResolvedValue({
      id: 'machine-share',
      targetUserId: 'recipient-1',
      targetUserDisplayName: 'Recipient One',
      role: 'participant',
      status: 'active',
    });
    render(
      <ShareSessionDialog
        variant="machine"
        fixedTarget={{ kind: 'server', serverId: 'machine-1' }}
        target={{
          serverId: 'machine-1',
          serverLabel: 'Office Node',
          sessionName: '',
          tabLabel: 'Office Node',
        }}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByText('Share controlled node')).not.toBeNull();
    expect(screen.queryByLabelText('Target')).toBeNull();
    fireEvent.click(screen.getByLabelText('Participant'));
    expect(screen.getByText('Machine control disclosure')).not.toBeNull();
    fireEvent.input(screen.getByLabelText('Recipient'), { target: { value: 'recipient-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create share' }));

    await waitFor(() => expect(apiMocks.createShare).toHaveBeenCalledWith('machine-1', {
      target: { kind: 'server', serverId: 'machine-1' },
      targetUserId: 'recipient-1',
      role: 'participant',
    }));
  });

  it('keeps account sharing and remote desktop invitations in one machine dialog', async () => {
    apiMocks.listSharesForTarget.mockResolvedValue([]);
    render(
      <ShareSessionDialog
        variant="machine"
        fixedTarget={{ kind: 'server', serverId: 'machine-1' }}
        target={{
          serverId: 'machine-1',
          serverLabel: 'Office Node',
          sessionName: '',
          tabLabel: 'Office Node',
        }}
        remoteDesktopAccess={{ hostId: 'host-1', endpointLabel: 'Office Node' }}
        onClose={() => {}}
      />,
    );

    const accountTab = screen.getByRole('tab', { name: 'Account sharing' });
    const inviteTab = screen.getByRole('tab', { name: 'Remote desktop invites' });
    expect(accountTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByLabelText('Recipient')).not.toBeNull();

    fireEvent.keyDown(accountTab, { key: 'ArrowRight' });
    expect(inviteTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByLabelText('Recipient')).toBeNull();
    expect(screen.getByTestId('remote-desktop-share-access').textContent).toBe('host-1:Office Node');
    expect(apiMocks.createShare).not.toHaveBeenCalled();
  });

  it('does not add machine sharing tabs to the ordinary session share dialog', () => {
    apiMocks.listSharesForTarget.mockResolvedValue([]);
    render(
      <ShareSessionDialog
        target={{
          serverId: 'srv-1',
          serverLabel: 'Workstation',
          sessionName: 'deck_alpha_brain',
          tabLabel: 'Alpha',
        }}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByLabelText('Recipient')).not.toBeNull();
  });

  it('lets managers update and revoke existing shares from the share dialog', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    apiMocks.listSharesForTarget.mockResolvedValue([
      {
        id: 'share-1',
        targetUserId: 'user-1',
        targetUserDisplayName: 'User One',
        role: 'viewer',
        status: 'active',
      },
    ]);
    apiMocks.updateShare.mockResolvedValue({
      id: 'share-1',
      targetUserId: 'user-1',
      targetUserDisplayName: 'User One',
      role: 'participant',
      status: 'active',
    });
    apiMocks.revokeShare.mockResolvedValue({
      id: 'share-1',
      targetUserId: 'user-1',
      targetUserDisplayName: 'User One',
      role: 'participant',
      status: 'revoked',
    });

    render(
      <ShareSessionDialog
        target={{
          serverId: 'srv-1',
          serverLabel: 'Workstation',
          sessionName: 'deck_alpha_brain',
          tabLabel: 'Alpha',
        }}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByText('User One')).not.toBeNull();
    const roleSelect = screen.getByLabelText('Role for User One') as HTMLSelectElement;
    roleSelect.value = 'participant';
    fireEvent.input(roleSelect);
    await waitFor(() => expect(apiMocks.updateShare).toHaveBeenCalledWith('srv-1', 'share-1', { role: 'participant' }));

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(apiMocks.revokeShare).toHaveBeenCalledWith('srv-1', 'share-1'));
    expect(await screen.findByText('Revoked')).not.toBeNull();
  });

  it('keeps an equivalent machine target stable across presence refreshes and saves a role once', async () => {
    apiMocks.listSharesForTarget.mockResolvedValue([
      {
        id: 'share-1',
        targetUserId: 'user-1',
        targetUserDisplayName: 'User One',
        role: 'viewer',
        status: 'active',
      },
    ]);
    apiMocks.updateShare.mockResolvedValue({
      id: 'share-1',
      targetUserId: 'user-1',
      targetUserDisplayName: 'User One',
      role: 'participant',
      status: 'active',
    });

    const renderDialog = () => (
      <ShareSessionDialog
        variant="machine"
        fixedTarget={{ kind: 'server', serverId: 'machine-1' }}
        target={{
          serverId: 'machine-1',
          serverLabel: 'Office Node',
          sessionName: '',
          tabLabel: 'Office Node',
        }}
        onClose={() => {}}
      />
    );
    const view = render(renderDialog());

    expect(await screen.findByText('User One')).not.toBeNull();
    expect(apiMocks.listSharesForTarget).toHaveBeenCalledTimes(1);

    // Simulate the machine presence poll rerendering its parent with fresh but
    // semantically identical inline objects.
    view.rerender(renderDialog());
    await Promise.resolve();
    expect(apiMocks.listSharesForTarget).toHaveBeenCalledTimes(1);

    const roleSelect = screen.getByLabelText('Role for User One') as HTMLSelectElement;
    fireEvent.input(roleSelect, { target: { value: 'participant' } });
    await waitFor(() => expect(apiMocks.updateShare).toHaveBeenCalledTimes(1));
    expect(apiMocks.updateShare).toHaveBeenCalledWith('machine-1', 'share-1', { role: 'participant' });
    await waitFor(() => expect(roleSelect.value).toBe('participant'));
    expect(apiMocks.listSharesForTarget).toHaveBeenCalledTimes(1);
  });

  it('renders recipient shared entries and opens the selected target', () => {
    const onOpen = vi.fn();
    const onRefresh = vi.fn();
    render(
      <SharedEntriesPanel
        entries={[
          {
            id: 'share-1',
            serverId: 'srv-1',
            serverName: 'Workstation',
            role: 'participant',
            status: 'active',
            targetLabel: 'Alpha',
            target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_alpha_brain' },
          },
        ]}
        onOpen={onOpen}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByText('Shared with me')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_alpha_brain' },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh shared access' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  function sharedEntries(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      id: `share-${index + 1}`,
      serverId: 'srv-1',
      serverName: `Workstation ${index + 1}`,
      role: 'participant' as const,
      status: 'active' as const,
      targetLabel: index === 0 ? 'A very long shared entry name that must stay inside the panel' : `Entry ${index + 1}`,
      target: { kind: 'main' as const, serverId: 'srv-1', sessionName: `deck_${index + 1}_brain` },
    }));
  }

  it('caps a long shared-entry list to a scrollable five-row viewport', () => {
    render(
      <SharedEntriesPanel entries={sharedEntries(7)} onOpen={() => {}} onRefresh={() => {}} />,
    );

    const list = document.querySelector('.shared-entries-list');
    expect(list).not.toBeNull();
    const css = readFileSync(join(WEB_ROOT, 'src/styles.css'), 'utf8');
    expect(css).toMatch(/\.shared-entries-list\s*\{[^}]*max-height:/s);
    expect(css).toMatch(/\.shared-entries-list\s*\{[^}]*overflow-y:\s*auto/s);
    expect(screen.getAllByRole('button', { name: /Entry|very long/ })).toHaveLength(7);
  });

  it('collapses the list completely, exposes count and ARIA, then restores the rows', () => {
    render(
      <SharedEntriesPanel entries={sharedEntries(6)} onOpen={() => {}} onRefresh={() => {}} />,
    );

    const collapse = screen.getByRole('button', { name: 'Collapse shared entries' });
    const list = document.querySelector('.shared-entries-list') as HTMLElement;
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(collapse.getAttribute('aria-controls') ?? '')).not.toBeNull();

    fireEvent.click(collapse);
    expect(document.querySelector('.shared-entries-list')).toBeNull();
    expect(screen.queryByRole('button', { name: /very long/ })).toBeNull();
    expect(screen.getByText('6 shared entries')).not.toBeNull();
    const expand = screen.getByRole('button', { name: 'Expand shared entries' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(expand);
    expect(document.querySelector('.shared-entries-list')).not.toBeNull();
    expect(screen.getByRole('button', { name: /very long/ })).not.toBeNull();
  });

  it('restores the local collapsed preference on first render and refresh preserves it', () => {
    localStorage.setItem(SHARED_ENTRIES_PANEL_COLLAPSED_STORAGE_KEY, '1');
    const onRefresh = vi.fn();
    const view = render(
      <SharedEntriesPanel entries={sharedEntries(2)} onOpen={() => {}} onRefresh={onRefresh} />,
    );

    expect(document.querySelector('.shared-entries-list')).toBeNull();
    expect(screen.getByText('2 shared entries')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh shared access' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    view.rerender(
      <SharedEntriesPanel entries={sharedEntries(4)} onOpen={() => {}} onRefresh={onRefresh} />,
    );
    expect(document.querySelector('.shared-entries-list')).toBeNull();
    expect(screen.getByText('4 shared entries')).not.toBeNull();
  });

  it('persists both toggle states and restores values written by the previous panel mount', () => {
    const first = render(
      <SharedEntriesPanel entries={sharedEntries(2)} onOpen={() => {}} onRefresh={() => {}} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Collapse shared entries' }));
    expect(localStorage.getItem(SHARED_ENTRIES_PANEL_COLLAPSED_STORAGE_KEY)).toBe('1');
    first.unmount();

    const second = render(
      <SharedEntriesPanel entries={sharedEntries(2)} onOpen={() => {}} onRefresh={() => {}} />,
    );
    expect(document.querySelector('.shared-entries-list')).toBeNull();
    expect(screen.getByText('2 shared entries')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand shared entries' }));
    expect(localStorage.getItem(SHARED_ENTRIES_PANEL_COLLAPSED_STORAGE_KEY)).toBe('0');
    second.unmount();

    render(
      <SharedEntriesPanel entries={sharedEntries(2)} onOpen={() => {}} onRefresh={() => {}} />,
    );
    expect(document.querySelector('.shared-entries-list')).not.toBeNull();
  });

  it('falls back to expanded and remains usable when localStorage throws', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      render(
        <SharedEntriesPanel entries={sharedEntries(2)} onOpen={() => {}} onRefresh={() => {}} />,
      );
      expect(document.querySelector('.shared-entries-list')).not.toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Collapse shared entries' }));
      expect(document.querySelector('.shared-entries-list')).toBeNull();
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });

  it('falls back to expanded when localStorage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    render(
      <SharedEntriesPanel entries={sharedEntries(2)} onOpen={() => {}} onRefresh={() => {}} />,
    );
    expect(document.querySelector('.shared-entries-list')).not.toBeNull();
    expect(() => fireEvent.click(screen.getByRole('button', { name: 'Collapse shared entries' }))).not.toThrow();
    expect(document.querySelector('.shared-entries-list')).toBeNull();
  });

  it('does not offer a collapse toggle for empty or loading content', () => {
    const view = render(
      <SharedEntriesPanel entries={[]} loading onOpen={() => {}} onRefresh={() => {}} />,
    );
    expect(screen.queryByRole('button', { name: /Collapse|Expand shared entries/ })).toBeNull();
    view.rerender(
      <SharedEntriesPanel entries={[]} onOpen={() => {}} onRefresh={() => {}} />,
    );
    expect(screen.queryByRole('button', { name: /Collapse|Expand shared entries/ })).toBeNull();
    expect(screen.getByText('No shared tabs or servers')).not.toBeNull();
  });

  it('ships the shared-entry panel controls in all seven locales', () => {
    const localeNames = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    for (const localeName of localeNames) {
      const locale = JSON.parse(readFileSync(join(WEB_ROOT, `src/i18n/locales/${localeName}.json`), 'utf8')) as {
        share?: { sharedWithMe?: Record<string, unknown> };
      };
      for (const key of ['collapse', 'expand', 'count']) {
        expect(locale.share?.sharedWithMe?.[key], `${localeName}:${key}`).toEqual(expect.any(String));
        expect(String(locale.share?.sharedWithMe?.[key]).trim(), `${localeName}:${key}`).not.toBe('');
      }
    }
  });

  it('uses the bounded shared-entry component in the real mobile server-menu host', () => {
    const appSource = readFileSync(join(WEB_ROOT, 'src/app.tsx'), 'utf8');
    expect(appSource).toContain('<MobileSharedEntriesMenu');
    expect(appSource).not.toMatch(/mobile-server-menu-shared[\s\S]{0,500}sharedEntries\.map/);

    render(
      <MobileSharedEntriesMenu entries={sharedEntries(7)} onOpen={() => {}} onRefresh={() => {}} />,
    );
    expect(document.querySelector('.mobile-server-menu-shared .shared-entries-list')).not.toBeNull();
    const collapse = screen.getByRole('button', { name: 'Collapse shared entries' });
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(collapse.getAttribute('aria-controls') ?? '')).not.toBeNull();
    fireEvent.click(collapse);
    expect(document.querySelector('.mobile-server-menu-shared .shared-entries-list')).toBeNull();
    expect(screen.getByText('7 shared entries')).not.toBeNull();
  });

  it('restores and retains collapse/count behavior through the mobile menu host', () => {
    localStorage.setItem(SHARED_ENTRIES_PANEL_COLLAPSED_STORAGE_KEY, '1');
    const onRefresh = vi.fn();
    const view = render(
      <MobileSharedEntriesMenu entries={sharedEntries(3)} onOpen={() => {}} onRefresh={onRefresh} />,
    );
    expect(document.querySelector('.mobile-server-menu-shared .shared-entries-list')).toBeNull();
    expect(screen.getByText('3 shared entries')).not.toBeNull();
    const expand = screen.getByRole('button', { name: 'Expand shared entries' });
    expect(expand.getAttribute('aria-controls')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh shared access' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    view.rerender(
      <MobileSharedEntriesMenu entries={sharedEntries(6)} onOpen={() => {}} onRefresh={onRefresh} />,
    );
    expect(screen.getByText('6 shared entries')).not.toBeNull();
  });

  it('persists and remounts both toggle states through the mobile menu host', () => {
    const first = render(
      <MobileSharedEntriesMenu entries={sharedEntries(3)} onOpen={() => {}} onRefresh={() => {}} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Collapse shared entries' }));
    expect(localStorage.getItem(SHARED_ENTRIES_PANEL_COLLAPSED_STORAGE_KEY)).toBe('1');
    first.unmount();

    const second = render(
      <MobileSharedEntriesMenu entries={sharedEntries(3)} onOpen={() => {}} onRefresh={() => {}} />,
    );
    expect(document.querySelector('.mobile-server-menu-shared .shared-entries-list')).toBeNull();
    expect(screen.getByText('3 shared entries')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand shared entries' }));
    expect(localStorage.getItem(SHARED_ENTRIES_PANEL_COLLAPSED_STORAGE_KEY)).toBe('0');
    second.unmount();

    render(
      <MobileSharedEntriesMenu entries={sharedEntries(3)} onOpen={() => {}} onRefresh={() => {}} />,
    );
    expect(document.querySelector('.mobile-server-menu-shared .shared-entries-list')).not.toBeNull();
  });

  it('keeps the send-adjacent share menu wired to active sub-session context', () => {
    const source = readFileSync(join(WEB_ROOT, 'src/components/SessionControls.tsx'), 'utf8');
    expect(source).toContain("t('share.menu.shareTab')");
    expect(source).toContain('onShareSession(activeSession, subSessionId ?? null)');
  });

  it('renders deduplicated Participant self-protection toggles for direct shares AND group-only servers, and lets external refreshes override settled state', async () => {
    let resolvePatch!: () => void;
    const onTogglePrivateDeviceBlock = vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => { resolvePatch = resolve; }),
    );
    const Harness = ({ serverBlocked }: { serverBlocked: boolean }) => {
      const [localServerVal, setLocalServerVal] = useState<boolean | null>(null);
      const effectiveBlocked = localServerVal ?? serverBlocked;
      return (
        <SharedEntriesPanel
          entries={[
            {
              id: 'share-1',
              serverId: 'srv-1',
              serverName: 'Team Workstation',
              role: 'participant',
              status: 'active',
              blockMyPrivateDevices: effectiveBlocked,
              targetLabel: 'Tab A',
              target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_a_brain' },
            },
            {
              id: 'share-2',
              serverId: 'srv-1',
              serverName: 'Team Workstation',
              role: 'participant',
              status: 'active',
              blockMyPrivateDevices: effectiveBlocked,
              targetLabel: 'Tab B',
              target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_b_brain' },
            },
          ]}
          groupServers={[
            { id: 'srv-grp', name: 'Group Only Host', isOwner: false, blockMyPrivateDevices: false },
            { id: 'srv-own', name: 'Own Host', isOwner: true, blockMyPrivateDevices: false },
          ]}
          onOpen={() => {}}
          onRefresh={() => {}}
          onTogglePrivateDeviceBlock={async (serverId, next) => {
            await onTogglePrivateDeviceBlock(serverId, next);
            setLocalServerVal(next);
          }}
        />
      );
    };

    const view = render(<Harness serverBlocked={false} />);

    // Direct entries deduplicated + group-only server included + owned server excluded
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-1"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-grp"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-own"]')).toHaveLength(0);

    const checkbox = document.querySelector('[data-testid="shared-private-policy-srv-1"] input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    // While PATCH is in-flight, optimistic override shows checked=true
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect(onTogglePrivateDeviceBlock).toHaveBeenCalledWith('srv-1', true);
    });
    expect(checkbox.checked).toBe(true);

    // Finish PATCH -> settled value becomes srv prop; external refresh resetting server value to false MUST become visible!
    resolvePatch();
    await waitFor(() => {
      expect(checkbox.disabled).toBe(false);
    });
    view.rerender(
      <SharedEntriesPanel
        entries={[{
          id: 'share-1',
          serverId: 'srv-1',
          serverName: 'Team Workstation',
          role: 'participant',
          status: 'active',
          blockMyPrivateDevices: false,
          targetLabel: 'Tab A',
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_a_brain' },
        }]}
        groupServers={[{ id: 'srv-grp', name: 'Group Only Host', isOwner: false, blockMyPrivateDevices: true }]}
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onTogglePrivateDeviceBlock}
      />,
    );
    expect((document.querySelector('[data-testid="shared-private-policy-srv-1"] input') as HTMLInputElement).checked).toBe(false);
    expect((document.querySelector('[data-testid="shared-private-policy-srv-grp"] input') as HTMLInputElement).checked).toBe(true);

    // Group-only member with zero direct shares still renders the self-service toggle!
    view.rerender(
      <SharedEntriesPanel
        entries={[]}
        groupServers={[{ id: 'srv-grp', name: 'Group Only Host', isOwner: false, blockMyPrivateDevices: false }]}
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onTogglePrivateDeviceBlock}
      />,
    );
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-grp"]')).toHaveLength(1);
  });

  it('filters private device policy toggles by activeServerId, hiding other servers and secondary badges', () => {
    const onToggle = vi.fn();
    const entries: any[] = [
      {
        id: 'share-1',
        serverId: 'srv-1',
        serverName: 'Invited Server 1',
        role: 'participant',
        status: 'active',
        blockMyPrivateDevices: false,
        targetLabel: 'Tab A',
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_a_brain' },
      },
    ];
    const groupServers = [
      { id: 'srv-grp', name: 'Invited Server 2', isOwner: false, blockMyPrivateDevices: true },
      { id: 'srv-own', name: 'My Own Machine', isOwner: true, blockMyPrivateDevices: false },
    ];

    // 1. When activeServerId is "srv-1": only srv-1 toggle is shown, srv-grp and srv-own are hidden.
    // Because participantServers.length === 1, the secondary server name badge is hidden.
    const view = render(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-1"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-1"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-grp"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-own"]')).toHaveLength(0);
    expect(document.querySelector('.shared-private-policy-server')).toBeNull();

    // 2. Dynamic switch to "srv-grp": only srv-grp toggle is shown, srv-1 is hidden.
    view.rerender(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-grp"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-1"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-grp"]')).toHaveLength(1);
    expect(document.querySelector('.shared-private-policy-server')).toBeNull();

    // 3. Switch to owned machine "srv-own": 0 policy toggles rendered.
    view.rerender(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-own"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('.shared-private-policy-row')).toHaveLength(0);

    // 4. activeServerId={null} or "": 0 policy toggles rendered.
    view.rerender(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        activeServerId={null}
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('.shared-private-policy-row')).toHaveLength(0);

    // 5. activeServerId={undefined} (DashboardPage behavior): all candidate servers rendered with badges.
    view.rerender(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-1"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-grp"]')).toHaveLength(1);
    expect(document.querySelectorAll('.shared-private-policy-server')).toHaveLength(2);
  });

  it('forwards activeServerId through MobileSharedEntriesMenu to filter policy toggles', () => {
    const onToggle = vi.fn();
    const entries: any[] = [
      {
        id: 'share-1',
        serverId: 'srv-1',
        serverName: 'Invited Server 1',
        role: 'participant',
        status: 'active',
        blockMyPrivateDevices: false,
        targetLabel: 'Tab A',
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_a_brain' },
      },
    ];
    const groupServers = [
      { id: 'srv-grp', name: 'Invited Server 2', isOwner: false, blockMyPrivateDevices: false },
    ];

    const view = render(
      <MobileSharedEntriesMenu
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-1"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-1"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-grp"]')).toHaveLength(0);
    expect(document.querySelector('.shared-private-policy-server')).toBeNull();

    view.rerender(
      <MobileSharedEntriesMenu
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-grp"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-1"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-grp"]')).toHaveLength(1);
  });

  it('handles concurrent policy toggles across server switch: switching from A to B while A is saving allows B to save without dropping', async () => {
    let resolveA!: () => void;
    let resolveB!: () => void;
    const patchA = new Promise<void>((r) => { resolveA = r; });
    const patchB = new Promise<void>((r) => { resolveB = r; });
    const onToggle = vi.fn((serverId: string, _next: boolean) => {
      if (serverId === 'srv-A') return patchA;
      if (serverId === 'srv-B') return patchB;
      return Promise.resolve();
    });

    const entries: any[] = [
      {
        id: 'share-a',
        serverId: 'srv-A',
        serverName: 'Server A',
        role: 'participant',
        status: 'active',
        blockMyPrivateDevices: false,
        targetLabel: 'Tab A',
        target: { kind: 'main', serverId: 'srv-A', sessionName: 'deck_a' },
      },
      {
        id: 'share-b',
        serverId: 'srv-B',
        serverName: 'Server B',
        role: 'participant',
        status: 'active',
        blockMyPrivateDevices: false,
        targetLabel: 'Tab B',
        target: { kind: 'main', serverId: 'srv-B', sessionName: 'deck_b' },
      },
    ];

    // 1. Mount with activeServerId="srv-A"
    const view = render(
      <SharedEntriesPanel
        entries={entries}
        activeServerId="srv-A"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );

    const checkboxA = document.querySelector('[data-testid="shared-private-policy-srv-A"] input') as HTMLInputElement;
    expect(checkboxA).not.toBeNull();
    expect(checkboxA.checked).toBe(false);

    // 2. Click A to trigger save -> A's patch is in flight
    fireEvent.click(checkboxA);
    expect(onToggle).toHaveBeenCalledWith('srv-A', true);
    expect(checkboxA.disabled).toBe(true);

    // 3. User switches to server B while A's PATCH is still in flight!
    view.rerender(
      <SharedEntriesPanel
        entries={entries}
        activeServerId="srv-B"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );

    // 4. Server B must be rendered, checked=false, and NOT disabled by A's in-flight save!
    const checkboxB = document.querySelector('[data-testid="shared-private-policy-srv-B"] input') as HTMLInputElement;
    expect(checkboxB).not.toBeNull();
    expect(checkboxB.checked).toBe(false);
    expect(checkboxB.disabled).toBe(false);

    // 5. User clicks B -> B's save must NOT be dropped!
    fireEvent.click(checkboxB);
    expect(onToggle).toHaveBeenCalledWith('srv-B', true);
    expect(checkboxB.disabled).toBe(true);

    // 6. Complete B first, then complete A (reverse order completion)
    resolveB();
    await waitFor(() => {
      expect(checkboxB.disabled).toBe(false);
    });

    resolveA();
    expect(onToggle).toHaveBeenCalledTimes(2);
    expect(onToggle).toHaveBeenNthCalledWith(1, 'srv-A', true);
    expect(onToggle).toHaveBeenNthCalledWith(2, 'srv-B', true);
  });

  it('strictly excludes owned servers and viewer-only shares from private device policy toggles while including group and direct participant servers', () => {
    const onToggle = vi.fn();
    const entries: any[] = [
      // Direct whole-server participant: eligible
      {
        id: 'share-srv-direct',
        serverId: 'srv-direct',
        serverName: 'Direct Participant Server',
        role: 'participant',
        status: 'active',
        blockMyPrivateDevices: false,
        targetLabel: 'Direct Server',
        target: { kind: 'server', serverId: 'srv-direct' },
      },
      // Direct whole-server viewer: NOT eligible
      {
        id: 'share-srv-viewer',
        serverId: 'srv-viewer',
        serverName: 'Direct Viewer Server',
        role: 'viewer',
        status: 'active',
        blockMyPrivateDevices: false,
        targetLabel: 'Viewer Server',
        target: { kind: 'server', serverId: 'srv-viewer' },
      },
      // Direct tab viewer: NOT eligible
      {
        id: 'share-tab-viewer',
        serverId: 'srv-tab-viewer',
        serverName: 'Tab Viewer Server',
        role: 'viewer',
        status: 'active',
        blockMyPrivateDevices: false,
        targetLabel: 'Tab Viewer',
        target: { kind: 'main', serverId: 'srv-tab-viewer', sessionName: 'deck_v' },
      },
      // Direct tab shared back to owner of an owned server: NOT eligible
      {
        id: 'share-tab-owned',
        serverId: 'srv-own',
        serverName: 'My Machine Shared Back',
        role: 'participant',
        status: 'active',
        blockMyPrivateDevices: false,
        targetLabel: 'Tab Owned',
        target: { kind: 'main', serverId: 'srv-own', sessionName: 'deck_o' },
      },
    ];

    const groupServers = [
      // Group server where isOwner is false: eligible
      { id: 'srv-grp', name: 'Group Participant Server', isOwner: false, blockMyPrivateDevices: false },
      // Owned server where isOwner is true: NOT eligible
      { id: 'srv-own', name: 'My Own Machine', isOwner: true, blockMyPrivateDevices: false },
    ];

    // 1. When on group participant server (srv-grp): policy toggle appears
    const view = render(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-grp"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-grp"]')).toHaveLength(1);

    // 2. When on direct whole-server participant (srv-direct): policy toggle appears
    view.rerender(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-direct"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('[data-testid="shared-private-policy-srv-direct"]')).toHaveLength(1);

    // 3. When on direct whole-server viewer (srv-viewer): NO toggle
    view.rerender(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-viewer"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('.shared-private-policy-row')).toHaveLength(0);

    // 4. When on direct tab viewer server (srv-tab-viewer): NO toggle
    view.rerender(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-tab-viewer"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('.shared-private-policy-row')).toHaveLength(0);

    // 5. When on owned server (srv-own): NO toggle (even with a participant tab share pointing to it)
    view.rerender(
      <SharedEntriesPanel
        entries={entries}
        groupServers={groupServers}
        activeServerId="srv-own"
        onOpen={() => {}}
        onRefresh={() => {}}
        onTogglePrivateDeviceBlock={onToggle}
      />,
    );
    expect(document.querySelectorAll('.shared-private-policy-row')).toHaveLength(0);
  });

  it('App workspace policy server synthesis: enables policy toggle for group and direct participant, disables for owned and viewer', () => {
    const synthesizePolicyState = (
      servers: Array<{ id: string; name: string; isOwner?: boolean; blockMyPrivateDevices?: boolean }>,
      sharedEntries: any[],
      selectedServerId: string | null,
      ownedServerIds: Set<string> = new Set(['srv-my-own']),
    ) => {
      const participantShareServerMap = new Map<string, any>();
      const viewerOnlyServerIds = new Set<string>();

      for (const entry of sharedEntries) {
        if (entry.status !== 'active') continue;
        if (entry.role === 'participant') {
          if (!participantShareServerMap.has(entry.serverId)) {
            participantShareServerMap.set(entry.serverId, entry);
          }
        } else if (entry.role === 'viewer') {
          viewerOnlyServerIds.add(entry.serverId);
        }
      }

      const byServer = new Map<string, any>();
      for (const srv of servers) {
        if (srv.isOwner === false) {
          if (viewerOnlyServerIds.has(srv.id) && !participantShareServerMap.has(srv.id)) {
            continue;
          }
          byServer.set(srv.id, {
            id: srv.id,
            name: srv.name || srv.id,
            isOwner: false,
            blockMyPrivateDevices: srv.blockMyPrivateDevices === true,
          });
        }
      }
      for (const [serverId, entry] of participantShareServerMap.entries()) {
        const isTrulyOwned = ownedServerIds.has(serverId) &&
          servers.find((s) => s.id === serverId)?.isOwner !== false;
        if (isTrulyOwned) {
          continue;
        }
        if (!byServer.has(serverId)) {
          byServer.set(serverId, {
            id: serverId,
            name: entry.serverName || serverId,
            isOwner: false,
            blockMyPrivateDevices: entry.blockMyPrivateDevices === true,
          });
        }
      }
      const groupParticipantServers = [...byServer.values()];
      const hasActiveServerPrivatePolicy = Boolean(
        selectedServerId &&
        groupParticipantServers.some((srv) => srv.id === selectedServerId),
      );
      return { groupParticipantServers, hasActiveServerPrivatePolicy };
    };

    const servers = [
      { id: 'srv-my-own', name: 'My Own Machine', isOwner: true },
      { id: 'srv-group', name: 'Group Machine', isOwner: false },
    ];
    const sharedEntries = [
      {
        id: 'share-1',
        serverId: 'srv-direct',
        serverName: 'Direct Participant Machine',
        role: 'participant',
        status: 'active',
        blockMyPrivateDevices: false,
        target: { kind: 'server', serverId: 'srv-direct' },
      },
      {
        id: 'share-2',
        serverId: 'srv-viewer',
        serverName: 'Viewer Machine',
        role: 'viewer',
        status: 'active',
        blockMyPrivateDevices: false,
        target: { kind: 'server', serverId: 'srv-viewer' },
      },
      {
        id: 'share-3',
        serverId: 'srv-my-own',
        serverName: 'My Machine Shared Back',
        role: 'participant',
        status: 'active',
        blockMyPrivateDevices: false,
        target: { kind: 'main', serverId: 'srv-my-own', sessionName: 'deck_o' },
      },
    ];

    // 1. Group machine: has policy toggle
    const resGroup = synthesizePolicyState(servers, sharedEntries, 'srv-group');
    expect(resGroup.hasActiveServerPrivatePolicy).toBe(true);

    // 2. Direct participant machine (before opening): has policy toggle
    const resDirect = synthesizePolicyState(servers, sharedEntries, 'srv-direct');
    expect(resDirect.hasActiveServerPrivatePolicy).toBe(true);

    // 2b. Direct participant machine AFTER opening into servers (isOwner: false): STILL has policy toggle
    const openedServers = [
      ...servers,
      { id: 'srv-direct', name: 'Direct Participant Machine', isOwner: false },
    ];
    const resDirectOpened = synthesizePolicyState(openedServers, sharedEntries, 'srv-direct');
    expect(resDirectOpened.hasActiveServerPrivatePolicy).toBe(true);

    // 3. Owned machine: NO policy toggle
    const resOwned = synthesizePolicyState(servers, sharedEntries, 'srv-my-own');
    expect(resOwned.hasActiveServerPrivatePolicy).toBe(false);

    // 4. Viewer machine (before opening): NO policy toggle
    const resViewer = synthesizePolicyState(servers, sharedEntries, 'srv-viewer');
    expect(resViewer.hasActiveServerPrivatePolicy).toBe(false);

    // 4b. Viewer machine AFTER opening into servers (isOwner: false): STILL NO policy toggle
    const openedViewerServers = [
      ...servers,
      { id: 'srv-viewer', name: 'Viewer Machine', isOwner: false },
    ];
    const resViewerOpened = synthesizePolicyState(openedViewerServers, sharedEntries, 'srv-viewer');
    expect(resViewerOpened.hasActiveServerPrivatePolicy).toBe(false);

    // 5. Null server: NO policy toggle
    const resNull = synthesizePolicyState(servers, sharedEntries, null);
    expect(resNull.hasActiveServerPrivatePolicy).toBe(false);
  });
});
