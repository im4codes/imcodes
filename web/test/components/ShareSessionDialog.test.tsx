/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/preact';

const apiMocks = vi.hoisted(() => ({
  listSharesForTarget: vi.fn(),
  createShare: vi.fn(),
  updateShare: vi.fn(),
  revokeShare: vi.fn(),
  getMyServerPrivateDevicePolicy: vi.fn(),
  updateMyServerPrivateDevicePolicy: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (key === 'share.warning.device') {
        return 'High-risk machine collaboration notice: Real-time collaboration on this computer/server is equivalent to Remote Desktop & terminal access with no OS sandbox. Never collaborate on a personal device containing private data — use only dedicated development machines or shared servers.';
      }
      if (key === 'share.warning.session') {
        return "High-risk collaboration notice: Real-time collaboration lets participants run Shell commands, edit files, and use tools directly in this machine's environment with no OS sandbox. Never use on a personal computer with private data — only dedicated dev machines or shared servers.";
      }
      if (key === 'share.target.server') return 'Whole server';
      if (key === 'share.target.currentTab') return 'Current session tab';
      if (key === 'share.role.viewer') return 'Viewer';
      if (key === 'share.role.participant') return 'Participant';
      if (!vars) return key;
      const suffix = Object.entries(vars)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(',');
      return `${key}(${suffix})`;
    },
  }),
}));

vi.mock('../../src/components/RemoteDesktopOwnerAccess.js', () => ({
  RemoteDesktopOwnerAccess: () => <div data-testid="remote-desktop-owner-access">Remote Desktop Content</div>,
}));

vi.mock('../../src/api.js', () => ({
  listSharesForTarget: apiMocks.listSharesForTarget,
  createShare: apiMocks.createShare,
  updateShare: apiMocks.updateShare,
  revokeShare: apiMocks.revokeShare,
  getMyServerPrivateDevicePolicy: apiMocks.getMyServerPrivateDevicePolicy,
  updateMyServerPrivateDevicePolicy: apiMocks.updateMyServerPrivateDevicePolicy,
  ApiError: class ApiError extends Error {
    body?: string;
    constructor(body?: string) {
      super(body);
      this.body = body;
    }
  },
}));

import { ShareSessionDialog } from '../../src/components/ShareSessionDialog.js';
import type { ShareDialogTarget, ShareGrantSummary } from '../../src/tab-sharing-ui.js';

describe('ShareSessionDialog security warnings', () => {
  const defaultTarget: ShareDialogTarget = {
    serverId: 'srv-1',
    serverLabel: 'Dev Machine Alpha',
    sessionName: 'main-session',
    tabLabel: 'Bash tab 1',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.listSharesForTarget.mockResolvedValue([]);
    apiMocks.getMyServerPrivateDevicePolicy.mockResolvedValue({ ok: true, serverId: 'srv-1', blockPrivateDevices: false });
    apiMocks.updateMyServerPrivateDevicePolicy.mockImplementation(async (serverId: string, blockPrivateDevices: boolean) => ({
      ok: true,
      serverId,
      blockPrivateDevices,
    }));
  });

  afterEach(() => {
    cleanup();
  });

  it('renders prominent device security warning for controlled node machine sharing across account and remote desktop tabs', async () => {
    render(
      <ShareSessionDialog
        variant="machine"
        fixedTarget={{ kind: 'server', serverId: 'srv-1' }}
        target={defaultTarget}
        remoteDesktopAccess={{ hostId: 'host-123', endpointLabel: 'Dev Machine Alpha' }}
        initialMachineSection="account"
        onClose={vi.fn()}
      />
    );

    const warning = screen.getByTestId('share-security-warning');
    expect(warning).toBeTruthy();
    expect(warning.getAttribute('role')).toBe('note');
    expect(warning.textContent).toContain('High-risk machine collaboration notice: Real-time collaboration on this computer/server is equivalent to Remote Desktop');

    // Switch to Remote Desktop tab
    const rdpTab = screen.getByRole('tab', { name: 'controlled_nodes.share.remote_desktop_tab' });
    fireEvent.click(rdpTab);

    // Warning banner should still be present on Remote Desktop tab
    const warningAfterTabSwitch = screen.getByTestId('share-security-warning');
    expect(warningAfterTabSwitch).toBeTruthy();
    expect(warningAfterTabSwitch.textContent).toContain('High-risk machine collaboration notice: Real-time collaboration on this computer/server is equivalent to Remote Desktop');
    expect(screen.getByTestId('remote-desktop-owner-access')).toBeTruthy();
  });

  it('renders session security warning for default session sharing and dynamically switches to device warning on whole-server choice', async () => {
    render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        onClose={vi.fn()}
      />
    );

    const warning = screen.getByTestId('share-security-warning');
    expect(warning).toBeTruthy();
    // Default choice is current-tab -> session warning
    expect(warning.textContent).toContain('High-risk collaboration notice: Real-time collaboration lets participants run Shell commands');

    // Toggle radio to Whole server
    const serverRadio = screen.getByRole('radio', { name: 'Whole server' });
    fireEvent.click(serverRadio);

    // Should dynamically switch to device warning
    expect(warning.textContent).toContain('High-risk machine collaboration notice: Real-time collaboration on this computer/server is equivalent to Remote Desktop');

    // Toggle back to Current session tab
    const tabRadio = screen.getByRole('radio', { name: 'Current session tab' });
    fireEvent.click(tabRadio);

    // Should switch back to session warning
    expect(warning.textContent).toContain('High-risk collaboration notice: Real-time collaboration lets participants run Shell commands');
  });

  it('renders device warning when fixedTarget is a whole server', () => {
    render(
      <ShareSessionDialog
        variant="session"
        fixedTarget={{ kind: 'server', serverId: 'srv-1' }}
        target={defaultTarget}
        onClose={vi.fn()}
      />
    );

    const warning = screen.getByTestId('share-security-warning');
    expect(warning).toBeTruthy();
    expect(warning.textContent).toContain('High-risk machine collaboration notice: Real-time collaboration on this computer/server is equivalent to Remote Desktop');
  });

  it('renders session warning when fixedTarget is a tab session', () => {
    render(
      <ShareSessionDialog
        variant="session"
        fixedTarget={{ kind: 'session', serverId: 'srv-1', sessionName: 'session-1' }}
        target={defaultTarget}
        onClose={vi.fn()}
      />
    );

    const warning = screen.getByTestId('share-security-warning');
    expect(warning).toBeTruthy();
    expect(warning.textContent).toContain('High-risk collaboration notice: Real-time collaboration lets participants run Shell commands');
  });

  it('escalates warning styling, renders trust disclosure, and switches roleHelp by selected target scope when Participant role is selected', () => {
    const { container } = render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        onClose={vi.fn()}
      />
    );

    const warning = screen.getByTestId('share-security-warning');
    expect(warning.classList.contains('is-participant')).toBe(false);
    expect(container.querySelector('.share-trust-disclosure')).toBeNull();
    expect(container.querySelector('.share-help')?.textContent).toBe('share.roleHelp.viewer');

    fireEvent.click(screen.getByRole('radio', { name: 'Participant' }));
    expect(warning.classList.contains('is-participant')).toBe(true);
    const disclosure = container.querySelector('.share-trust-disclosure');
    expect(disclosure).toBeTruthy();
    expect(disclosure?.textContent).toContain('share.trust.title');
    expect(disclosure?.textContent).toContain('share.trust.body');
    expect(container.querySelector('.share-help')?.textContent).toBe('share.roleHelp.participant');

    fireEvent.click(screen.getByRole('radio', { name: 'Whole server' }));
    expect(container.querySelector('.share-help')?.textContent).toBe('share.roleHelp.serverParticipant');

    fireEvent.click(screen.getByRole('radio', { name: 'Viewer' }));
    expect(container.querySelector('.share-help')?.textContent).toBe('share.roleHelp.viewer');

    fireEvent.click(screen.getByRole('radio', { name: 'Participant' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Current session tab' }));
    expect(container.querySelector('.share-help')?.textContent).toBe('share.roleHelp.participant');
  });

  it('uses whole-server participant roleHelp when fixedTarget is a server and preserves machine role_help on machine variant', () => {
    const serverSessionView = render(
      <ShareSessionDialog
        variant="session"
        fixedTarget={{ kind: 'server', serverId: 'srv-1' }}
        target={defaultTarget}
        onClose={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Participant' }));
    expect(serverSessionView.container.querySelector('.share-help')?.textContent).toBe('share.roleHelp.serverParticipant');
    serverSessionView.unmount();

    const machineView = render(
      <ShareSessionDialog
        variant="machine"
        fixedTarget={{ kind: 'server', serverId: 'srv-1' }}
        target={defaultTarget}
        onClose={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Participant' }));
    expect(machineView.container.querySelector('.share-help')?.textContent).toBe('controlled_nodes.share.role_help.participant');
  });

  it('structures header, warning, panel, and actions with proper layout classes to support fixed actions', () => {
    const { container } = render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        onClose={vi.fn()}
      />
    );

    const dialog = container.querySelector('.share-dialog');
    expect(dialog).toBeTruthy();
    expect(dialog?.querySelector('.share-dialog-header')).toBeTruthy();
    expect(dialog?.querySelector('.share-security-warning')).toBeTruthy();
    expect(dialog?.querySelector('.share-dialog-panel')).toBeTruthy();
    expect(dialog?.querySelector('.ask-actions')).toBeTruthy();
  });

  it('hydrates and toggles Owner self-protection blockPrivateDevices for session variant and omits it for passive machine variant', async () => {
    apiMocks.getMyServerPrivateDevicePolicy.mockResolvedValue({
      ok: true,
      serverId: 'srv-1',
      blockPrivateDevices: true,
    });
    const sessionView = render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        onClose={vi.fn()}
      />
    );

    const toggle = screen.getByTestId('share-private-device-toggle');
    const checkbox = toggle.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await waitFor(() => expect(checkbox.checked).toBe(true));

    fireEvent.click(checkbox);
    await waitFor(() => {
      expect(apiMocks.updateMyServerPrivateDevicePolicy).toHaveBeenCalledWith('srv-1', false);
    });
    expect(checkbox.checked).toBe(false);
    sessionView.unmount();

    render(
      <ShareSessionDialog
        variant="machine"
        fixedTarget={{ kind: 'server', serverId: 'ctl-1' }}
        target={{ ...defaultTarget, serverId: 'ctl-1' }}
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByTestId('share-private-device-toggle')).toBeNull();
  });

  it('defaults to whole-server scope when active server grants exist and current tab has none, ignoring revoked/expired grants', async () => {
    const serverGrant: ShareGrantSummary = {
      id: 'srv-share-1',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-1' },
      targetLabel: null,
    };
    const revokedTabGrant: ShareGrantSummary = {
      id: 'tab-revoked',
      targetUserId: 'bob',
      targetUserDisplayName: 'Bob',
      role: 'viewer',
      status: 'revoked',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };
    const expiredTabGrant: ShareGrantSummary = {
      id: 'tab-expired',
      targetUserId: 'carol',
      targetUserDisplayName: 'Carol',
      role: 'viewer',
      status: 'expired',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };

    apiMocks.listSharesForTarget.mockImplementation(async (_serverId, reqTarget) => (
      reqTarget.kind === 'server' ? [serverGrant] : []
    ));

    render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        existingServerShares={[revokedTabGrant, expiredTabGrant, serverGrant]}
        onClose={vi.fn()}
      />
    );

    const serverRadio = screen.getByRole('radio', { name: /Whole server/ }) as HTMLInputElement;
    const tabRadio = screen.getByRole('radio', { name: 'Current session tab' }) as HTMLInputElement;
    expect(serverRadio.checked).toBe(true);
    expect(tabRadio.checked).toBe(false);
    expect(screen.getByTestId('share-target-count-server').textContent).toBe('(1)');
    expect(screen.queryByTestId('share-target-count-current-tab')).toBeNull();
    expect(screen.queryByTestId('share-covered-by-server-hint')).toBeNull();

    await waitFor(() => {
      expect(apiMocks.listSharesForTarget).toHaveBeenCalledWith('srv-1', { kind: 'server', serverId: 'srv-1' });
    });
    expect(await screen.findByText('Alice')).toBeTruthy();
    // Missing targetLabel falls back to explicit Whole server scope badge.
    expect(screen.getByTestId('share-list-scope').textContent).toBe('Whole server');
  });

  it('shows counts on both radios, renders row scope badges, and jumps from current-tab cross-scope hint to server', async () => {
    const serverGrant: ShareGrantSummary = {
      id: 'srv-share-1',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-1' },
      targetLabel: null,
    };
    const tabGrant: ShareGrantSummary = {
      id: 'tab-share-1',
      targetUserId: 'bob',
      targetUserDisplayName: 'Bob',
      role: 'viewer',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
      targetLabel: null,
    };

    apiMocks.listSharesForTarget.mockImplementation(async (_serverId, reqTarget) => (
      reqTarget.kind === 'server' ? [serverGrant] : [tabGrant]
    ));

    render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        existingServerShares={[serverGrant, tabGrant]}
        onClose={vi.fn()}
      />
    );

    const tabRadio = screen.getByRole('radio', { name: /Current session tab/ }) as HTMLInputElement;
    const serverRadio = screen.getByRole('radio', { name: /Whole server/ }) as HTMLInputElement;
    expect(tabRadio.checked).toBe(true);
    expect(serverRadio.checked).toBe(false);
    expect(screen.getByTestId('share-target-count-current-tab').textContent).toBe('(1)');
    expect(screen.getByTestId('share-target-count-server').textContent).toBe('(1)');

    expect(await screen.findByText('Bob')).toBeTruthy();
    expect(screen.getByTestId('share-list-scope').textContent).toBe('Current session tab');

    const hintBtn = screen.getByTestId('share-covered-by-server-hint');
    expect(hintBtn.textContent).toContain('share.list.coveredByServer(count=1)');
    fireEvent.click(hintBtn);

    expect(serverRadio.checked).toBe(true);
    expect(screen.queryByTestId('share-covered-by-server-hint')).toBeNull();
    expect(await screen.findByText('Alice')).toBeTruthy();
    expect(screen.getByTestId('share-list-scope').textContent).toBe('Whole server');
  });

  it('updates live scope counts immediately on create and revoke without leaking counts across server/tab switches', async () => {
    const serverGrant: ShareGrantSummary = {
      id: 'srv-share-1',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'viewer',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-1' },
    };
    const createdTabGrant: ShareGrantSummary = {
      id: 'tab-created-1',
      targetUserId: 'dan',
      targetUserDisplayName: 'Dan',
      role: 'viewer',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };

    apiMocks.listSharesForTarget.mockResolvedValue([]);
    apiMocks.createShare.mockResolvedValue(createdTabGrant);
    apiMocks.revokeShare.mockResolvedValue({ ...createdTabGrant, status: 'revoked' });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    try {
      const view = render(
        <ShareSessionDialog
          variant="session"
          target={defaultTarget}
          existingServerShares={[
            // Revoked server grant must NOT count as active or auto-switch to server.
            { ...serverGrant, status: 'revoked' },
          ]}
          onClose={vi.fn()}
        />
      );

      expect((screen.getByRole('radio', { name: 'Current session tab' }) as HTMLInputElement).checked).toBe(true);
      await waitFor(() => expect(apiMocks.listSharesForTarget).toHaveBeenCalledTimes(1));

      // Creating a tab share updates current-tab count immediately (0 -> 1).
      fireEvent.input(screen.getByLabelText('share.recipient.label'), { target: { value: 'dan' } });
      fireEvent.click(screen.getByRole('button', { name: 'share.create' }));
      await waitFor(() => expect(apiMocks.createShare).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('share-target-count-current-tab').textContent).toBe('(1)');
      expect(screen.getByTestId('share-list-scope').textContent).toBe('Current session tab');

      // Revoking requires two-step ConfirmButton confirmation without window.confirm.
      const revokeBtn = screen.getByRole('button', { name: 'share.manage.revoke' });
      fireEvent.click(revokeBtn);
      expect(apiMocks.revokeShare).not.toHaveBeenCalled();
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(revokeBtn.textContent).toBe('share.manage.revokeConfirmShort');
      expect(revokeBtn.classList.contains('is-armed')).toBe(true);
      fireEvent.click(revokeBtn);
      await waitFor(() => expect(apiMocks.revokeShare).toHaveBeenCalledWith('srv-1', 'tab-created-1'));
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(screen.queryByTestId('share-target-count-current-tab')).toBeNull();

      // Re-rendering with a server-level share for srv-1 while switching target to srv-2 must NOT leak srv-1's counts.
      view.rerender(
        <ShareSessionDialog
          variant="session"
          target={{ ...defaultTarget, serverId: 'srv-2', sessionName: 'other-session', tabLabel: 'Other tab' }}
          existingServerShares={[serverGrant]}
          onClose={vi.fn()}
        />
      );

      await waitFor(() => {
        expect(apiMocks.listSharesForTarget).toHaveBeenCalledWith('srv-2', {
          kind: 'main',
          serverId: 'srv-2',
          sessionName: 'other-session',
        });
      });
      expect((screen.getByRole('radio', { name: 'Current session tab' }) as HTMLInputElement).checked).toBe(true);
      expect(screen.queryByTestId('share-target-count-server')).toBeNull();
      expect(screen.queryByTestId('share-covered-by-server-hint')).toBeNull();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('keeps fixedTarget and machine variant unaffected (no target radios, no cross-scope hint, no session scope fallback)', async () => {
    apiMocks.listSharesForTarget.mockResolvedValue([
      {
        id: 'ctl-share-1',
        targetUserId: 'eve',
        targetUserDisplayName: 'Eve',
        role: 'participant',
        status: 'active',
        target: { kind: 'server', serverId: 'ctl-1' },
      },
    ]);

    render(
      <ShareSessionDialog
        variant="machine"
        fixedTarget={{ kind: 'server', serverId: 'ctl-1' }}
        target={{ ...defaultTarget, serverId: 'ctl-1' }}
        existingServerShares={[
          {
            id: 'ctl-share-1',
            targetUserId: 'eve',
            targetUserDisplayName: 'Eve',
            role: 'participant',
            status: 'active',
            target: { kind: 'server', serverId: 'ctl-1' },
          },
        ]}
        onClose={vi.fn()}
      />
    );

    expect(await screen.findByText('Eve')).toBeTruthy();
    expect(screen.queryByRole('radio', { name: /Whole server/ })).toBeNull();
    expect(screen.queryByRole('radio', { name: /Current session tab/ })).toBeNull();
    expect(screen.queryByTestId('share-covered-by-server-hint')).toBeNull();
    expect(screen.queryByTestId('share-list-scope')).toBeNull();
  });

  it('defaults to whole-server when existingServerShares arrives after mount, while preserving manual user selection', async () => {
    const serverGrant: ShareGrantSummary = {
      id: 'srv-share-late',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-1' },
      targetLabel: null,
    };
    const tabGrant: ShareGrantSummary = {
      id: 'tab-share-late',
      targetUserId: 'bob',
      targetUserDisplayName: 'Bob',
      role: 'viewer',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
      targetLabel: null,
    };

    apiMocks.listSharesForTarget.mockImplementation(async (_serverId, reqTarget) => (
      reqTarget.kind === 'server' ? [serverGrant] : [tabGrant]
    ));

    // Case 1: Opens before manifest arrives (loaded=false, empty list), then manifest arrives -> switches to Whole server.
    const view = render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        existingServerShares={[]}
        existingServerSharesLoaded={false}
        onClose={vi.fn()}
      />
    );
    expect((screen.getByRole('radio', { name: /Current session tab/ }) as HTMLInputElement).checked).toBe(true);

    view.rerender(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        existingServerShares={[serverGrant]}
        existingServerSharesLoaded={true}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      expect((screen.getByRole('radio', { name: /Whole server/ }) as HTMLInputElement).checked).toBe(true);
    });
    expect(await screen.findByText('Alice')).toBeTruthy();

    // Case 2: Late manifest without explicit existingServerSharesLoaded prop ([] -> [serverGrant]) also resolves once.
    view.rerender(
      <ShareSessionDialog
        variant="session"
        target={{ ...defaultTarget, serverId: 'srv-2', sessionName: 'sess-2' }}
        existingServerShares={[]}
        onClose={vi.fn()}
      />
    );
    expect((screen.getByRole('radio', { name: /Current session tab/ }) as HTMLInputElement).checked).toBe(true);
    view.rerender(
      <ShareSessionDialog
        variant="session"
        target={{ ...defaultTarget, serverId: 'srv-2', sessionName: 'sess-2' }}
        existingServerShares={[{ ...serverGrant, target: { kind: 'server', serverId: 'srv-2' } }]}
        onClose={vi.fn()}
      />
    );
    await waitFor(() => {
      expect((screen.getByRole('radio', { name: /Whole server/ }) as HTMLInputElement).checked).toBe(true);
    });

    // Case 3: User manually selects a scope BEFORE late manifest arrives -> preserve user's manual selection.
    view.rerender(
      <ShareSessionDialog
        variant="session"
        target={{ ...defaultTarget, serverId: 'srv-3', sessionName: 'sess-3' }}
        existingServerShares={[]}
        existingServerSharesLoaded={false}
        onClose={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('radio', { name: /Whole server/ }));
    expect((screen.getByRole('radio', { name: /Whole server/ }) as HTMLInputElement).checked).toBe(true);

    view.rerender(
      <ShareSessionDialog
        variant="session"
        target={{ ...defaultTarget, serverId: 'srv-3', sessionName: 'sess-3' }}
        existingServerShares={[{ ...tabGrant, target: { kind: 'main', serverId: 'srv-3', sessionName: 'sess-3' } }]}
        existingServerSharesLoaded={true}
        onClose={vi.fn()}
      />
    );
    expect((screen.getByRole('radio', { name: /Whole server/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('share-target-count-current-tab').textContent).toBe('(1)');
  });

  it('treats managed-API active grants with past expiresAt (number, numeric string, ISO, 0) as expired in defaults, counts, hints, and rows', async () => {
    const pastMs = Date.now() - 60_000;
    const futureMs = Date.now() + 60_000;
    const expiredServerNumber: ShareGrantSummary = {
      id: 'srv-exp-num',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'viewer',
      status: 'active',
      expiresAt: pastMs,
      target: { kind: 'server', serverId: 'srv-1' },
    };
    const expiredServerNumericString: ShareGrantSummary = {
      id: 'srv-exp-str',
      targetUserId: 'bob',
      targetUserDisplayName: 'Bob',
      role: 'viewer',
      status: 'active',
      expiresAt: String(pastMs),
      target: { kind: 'server', serverId: 'srv-1' },
    };
    const expiredTabIso: ShareGrantSummary = {
      id: 'tab-exp-iso',
      targetUserId: 'carol',
      targetUserDisplayName: 'Carol',
      role: 'participant',
      status: 'active',
      expiresAt: '2020-01-01T00:00:00.000Z',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };
    const expiredTabZero: ShareGrantSummary = {
      id: 'tab-exp-zero',
      targetUserId: 'dave',
      targetUserDisplayName: 'Dave',
      role: 'viewer',
      status: 'active',
      expiresAt: 0,
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };
    const activeTabNullExpiry: ShareGrantSummary = {
      id: 'tab-active-null',
      targetUserId: 'erin',
      targetUserDisplayName: 'Erin',
      role: 'viewer',
      status: 'active',
      expiresAt: null,
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };
    const activeTabFutureExpiry: ShareGrantSummary = {
      id: 'tab-active-future',
      targetUserId: 'frank',
      targetUserDisplayName: 'Frank',
      role: 'viewer',
      status: 'active',
      expiresAt: futureMs,
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };

    // Only expired active-status server grants initially -> stays on current-tab with zero counts & no hint.
    apiMocks.listSharesForTarget.mockImplementation(async (_serverId, reqTarget) => (
      reqTarget.kind === 'server'
        ? [expiredServerNumber, expiredServerNumericString]
        : [expiredTabIso, expiredTabZero, activeTabNullExpiry, activeTabFutureExpiry]
    ));

    render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        existingServerShares={[expiredServerNumber, expiredServerNumericString]}
        existingServerSharesLoaded={true}
        onClose={vi.fn()}
      />
    );

    const tabRadio = screen.getByRole('radio', { name: /Current session tab/ }) as HTMLInputElement;
    const serverRadio = screen.getByRole('radio', { name: /Whole server/ }) as HTMLInputElement;
    expect(tabRadio.checked).toBe(true);
    expect(serverRadio.checked).toBe(false);
    expect(screen.queryByTestId('share-target-count-server')).toBeNull();
    expect(screen.queryByTestId('share-covered-by-server-hint')).toBeNull();

    // After per-target fetch: 2 expired + 2 non-expired tab grants -> count must be (2), NOT (4).
    expect(await screen.findByText('Erin')).toBeTruthy();
    expect(screen.getByTestId('share-target-count-current-tab').textContent).toBe('(2)');
    expect(screen.getAllByText('share.status.expired').length).toBe(2);
    expect(screen.getAllByText('share.status.active').length).toBe(2);
    const carolSelect = screen.getByLabelText('share.manage.roleFor(user=Carol)') as HTMLSelectElement;
    expect(carolSelect.disabled).toBe(true);
    const erinSelect = screen.getByLabelText('share.manage.roleFor(user=Erin)') as HTMLSelectElement;
    expect(erinSelect.disabled).toBe(false);

    // Switch to Whole server: per-target fetch returns only expired server grants -> count stays absent (0).
    fireEvent.click(serverRadio);
    expect(await screen.findByText('Alice')).toBeTruthy();
    expect(screen.queryByTestId('share-target-count-server')).toBeNull();
    expect(screen.getAllByText('share.status.expired').length).toBe(2);
  });

  it('isolates async create/update/revoke/fetch completions per full target key across scope switches, target prop changes, and stale GETs', async () => {
    const serverAlice: ShareGrantSummary = {
      id: 'srv-alice',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'viewer',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-1' },
    };
    const tabBob: ShareGrantSummary = {
      id: 'tab-bob',
      targetUserId: 'bob',
      targetUserDisplayName: 'Bob',
      role: 'viewer',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };
    const tabDan: ShareGrantSummary = {
      id: 'tab-dan',
      targetUserId: 'dan',
      targetUserDisplayName: 'Dan',
      role: 'viewer',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };
    const srv2Zoe: ShareGrantSummary = {
      id: 'srv2-zoe',
      targetUserId: 'zoe',
      targetUserDisplayName: 'Zoe',
      role: 'viewer',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-2', sessionName: 'other-session' },
    };

    const defer = <T,>() => {
      let resolve!: (val: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };

    const initialTabGet = defer<ShareGrantSummary[]>();
    const createDeferred = defer<ShareGrantSummary>();
    const revokeDeferred = defer<ShareGrantSummary>();
    const roleDeferred = defer<ShareGrantSummary>();
    let tabGetCount = 0;

    apiMocks.listSharesForTarget.mockImplementation(async (serverId, reqTarget) => {
      if (serverId === 'srv-2') return [srv2Zoe];
      if (reqTarget.kind === 'server') return [serverAlice];
      tabGetCount += 1;
      if (tabGetCount === 1) return initialTabGet.promise;
      return [tabBob];
    });
    apiMocks.createShare.mockImplementation(() => createDeferred.promise);
    apiMocks.revokeShare.mockImplementation(() => revokeDeferred.promise);
    apiMocks.updateShare.mockImplementation(() => roleDeferred.promise);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    try {
      const view = render(
        <ShareSessionDialog
          variant="session"
          target={defaultTarget}
          existingServerShares={[tabBob]}
          existingServerSharesLoaded={true}
          onClose={vi.fn()}
        />
      );

      // Race 1: Mutation finishes BEFORE initial in-flight GET settles; stale GET arrives after create -> must NOT clobber Dan.
      fireEvent.input(screen.getByLabelText('share.recipient.label'), { target: { value: 'dan' } });
      fireEvent.click(screen.getByRole('button', { name: 'share.create' }));
      await waitFor(() => expect(apiMocks.createShare).toHaveBeenCalledTimes(1));
      createDeferred.resolve(tabDan);
      expect(await screen.findByText('Dan')).toBeTruthy();

      initialTabGet.resolve([tabBob]);
      await waitFor(() => expect(screen.getByText('Bob')).toBeTruthy());
      expect(screen.getByText('Dan')).toBeTruthy();
      expect(screen.getByTestId('share-target-count-current-tab').textContent).toBe('(2)');

      // Race 2: Submit createShare on current-tab, switch to Whole server BEFORE create resolves, let Whole server load [Alice], then resolve create -> Alice list must NOT show Dan!
      const secondCreateDeferred = defer<ShareGrantSummary>();
      const tabEve: ShareGrantSummary = {
        id: 'tab-eve',
        targetUserId: 'eve',
        targetUserDisplayName: 'Eve',
        role: 'viewer',
        status: 'active',
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
      };
      apiMocks.createShare.mockImplementationOnce(() => secondCreateDeferred.promise);
      fireEvent.input(screen.getByLabelText('share.recipient.label'), { target: { value: 'eve' } });
      fireEvent.click(screen.getByRole('button', { name: 'share.create' }));
      await waitFor(() => expect(apiMocks.createShare).toHaveBeenCalledTimes(2));

      fireEvent.click(screen.getByRole('radio', { name: /Whole server/ }));
      expect(await screen.findByText('Alice')).toBeTruthy();

      secondCreateDeferred.resolve(tabEve);
      await waitFor(() => {
        expect(screen.getByTestId('share-target-count-current-tab').textContent).toBe('(3)');
      });
      // Server list stays pure: Alice present, Eve NOT leaked into server view, server count stays (1).
      expect(screen.getByText('Alice')).toBeTruthy();
      expect(screen.queryByText('Eve')).toBeNull();
      expect(screen.getByTestId('share-target-count-server').textContent).toBe('(1)');

      // Race 3: On current-tab start revoke for Bob & switch to Whole server BEFORE revoke completes -> server list stays [Alice] & current-tab count drops cleanly.
      fireEvent.click(screen.getByRole('radio', { name: /Current session tab/ }));
      expect(await screen.findByText('Bob')).toBeTruthy();
      const bobRowBtn = screen.getAllByRole('button', { name: 'share.manage.revoke' })[0];
      fireEvent.click(bobRowBtn);
      expect(apiMocks.revokeShare).not.toHaveBeenCalled();
      fireEvent.click(bobRowBtn);
      await waitFor(() => expect(apiMocks.revokeShare).toHaveBeenCalledTimes(1));
      expect(confirmSpy).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('radio', { name: /Whole server/ }));
      expect(await screen.findByText('Alice')).toBeTruthy();

      revokeDeferred.resolve({ ...tabBob, status: 'revoked' });
      await waitFor(() => {
        expect(screen.getByTestId('share-target-count-current-tab').textContent).toBe('(1)');
      });
      expect(screen.getByText('Alice')).toBeTruthy();
      expect(screen.queryByText('Bob')).toBeNull();

      // Race 4: While updateShare for Alice on srv-1 is in flight, switch mounted target prop to srv-2 -> srv-2 view [Zoe] stays clean.
      const aliceSelect = screen.getByLabelText('share.manage.roleFor(user=Alice)') as HTMLSelectElement;
      fireEvent.input(aliceSelect, { target: { value: 'participant' } });
      await waitFor(() => expect(apiMocks.updateShare).toHaveBeenCalledWith('srv-1', 'srv-alice', { role: 'participant' }));

      view.rerender(
        <ShareSessionDialog
          variant="session"
          target={{ ...defaultTarget, serverId: 'srv-2', sessionName: 'other-session', tabLabel: 'Other tab' }}
          existingServerShares={[srv2Zoe]}
          existingServerSharesLoaded={true}
          onClose={vi.fn()}
        />
      );
      expect(await screen.findByText('Zoe')).toBeTruthy();

      roleDeferred.resolve({ ...serverAlice, role: 'participant' });
      await waitFor(() => expect(screen.getByText('Zoe')).toBeTruthy());
      expect(screen.queryByText('Alice')).toBeNull();
      expect(screen.getByTestId('share-target-count-current-tab').textContent).toBe('(1)');
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('preserves existingServerShares counts, covered-by-server hint, and prior loaded lists when listSharesForTarget fails', async () => {
    const serverGrant: ShareGrantSummary = {
      id: 'srv-share-1',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'participant',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-1' },
    };
    const tabGrant: ShareGrantSummary = {
      id: 'tab-share-1',
      targetUserId: 'bob',
      targetUserDisplayName: 'Bob',
      role: 'viewer',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };

    // Case 1: Initial Whole-server fetch fails after manifest loaded -> preserve (1) count & coveredByServer hint.
    apiMocks.listSharesForTarget.mockImplementation(async (_serverId, reqTarget) => {
      if (reqTarget.kind === 'server') {
        throw new Error('network_unavailable');
      }
      return [tabGrant];
    });

    render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        existingServerShares={[serverGrant]}
        existingServerSharesLoaded={true}
        onClose={vi.fn()}
      />
    );

    const serverRadio = screen.getByRole('radio', { name: /Whole server/ }) as HTMLInputElement;
    const tabRadio = screen.getByRole('radio', { name: /Current session tab/ }) as HTMLInputElement;
    expect(serverRadio.checked).toBe(true);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByTestId('share-target-count-server').textContent).toBe('(1)');

    // Switching to current-tab still displays coveredByServer hint backed by existingServerShares.
    fireEvent.click(tabRadio);
    expect(await screen.findByText('Bob')).toBeTruthy();
    expect(screen.getByTestId('share-target-count-server').textContent).toBe('(1)');
    expect(screen.getByTestId('share-covered-by-server-hint')).toBeTruthy();

    // Case 2: Returning to a previously loaded target when reload fails preserves its prior loaded rows & count.
    apiMocks.listSharesForTarget.mockImplementationOnce(async () => {
      throw new Error('tab_reload_failed');
    });
    // Trigger reload for server (still fails) -> still preserves (1), now trigger tab reload failure after switching away & back:
    fireEvent.click(serverRadio);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('tab_reload_failed'));
    apiMocks.listSharesForTarget.mockImplementationOnce(async () => {
      throw new Error('tab_reload_failed_2');
    });
    fireEvent.click(tabRadio);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('tab_reload_failed_2'));
    expect(screen.getByText('Bob')).toBeTruthy();
    expect(screen.getByTestId('share-target-count-current-tab').textContent).toBe('(1)');

    // Case 3: Successful empty response DOES update count to 0.
    apiMocks.listSharesForTarget.mockResolvedValueOnce([]);
    fireEvent.click(serverRadio);
    await waitFor(() => expect(screen.queryByTestId('share-target-count-server')).toBeNull());
  });

  it('releases blockPrivateDevices policySaving after same-server tab switch and ignores late policy saves after cross-server switch', async () => {
    const defer = <T,>() => {
      let resolve!: (val: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const sameServerSave = defer<{ ok: boolean; serverId: string; blockPrivateDevices: boolean }>();
    const crossServerSave = defer<{ ok: boolean; serverId: string; blockPrivateDevices: boolean }>();

    apiMocks.getMyServerPrivateDevicePolicy.mockImplementation(async (serverId: string) => ({
      ok: true,
      serverId,
      blockPrivateDevices: serverId === 'srv-2',
    }));

    const view = render(
      <ShareSessionDialog
        variant="session"
        target={defaultTarget}
        onClose={vi.fn()}
      />
    );

    const checkbox = () => (
      screen.getByTestId('share-private-device-toggle').querySelector('input[type="checkbox"]') as HTMLInputElement
    );
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);

    // Case 1: Start save on srv-1 main-session, then switch sessionName on the SAME srv-1 before save finishes.
    apiMocks.updateMyServerPrivateDevicePolicy.mockImplementationOnce(() => sameServerSave.promise);
    fireEvent.click(checkbox());
    expect(checkbox().disabled).toBe(true);
    expect(checkbox().checked).toBe(true);

    view.rerender(
      <ShareSessionDialog
        variant="session"
        target={{ ...defaultTarget, sessionName: 'second-session', tabLabel: 'Tab 2' }}
        onClose={vi.fn()}
      />
    );

    sameServerSave.resolve({ ok: true, serverId: 'srv-1', blockPrivateDevices: true });
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(true);

    // Case 2: Start save on srv-1, then switch serverId to srv-2 -> resets busy state immediately, loads srv-2 policy (true),
    // and rejects/ignores late failure from srv-1 without reverting srv-2 or raising srv-1 error.
    apiMocks.updateMyServerPrivateDevicePolicy.mockImplementationOnce(() => crossServerSave.promise);
    fireEvent.click(checkbox());
    expect(checkbox().disabled).toBe(true);
    expect(checkbox().checked).toBe(false);

    view.rerender(
      <ShareSessionDialog
        variant="session"
        target={{ ...defaultTarget, serverId: 'srv-2', sessionName: 'srv2-main', tabLabel: 'Srv 2 Tab' }}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(checkbox().disabled).toBe(false);
      expect(checkbox().checked).toBe(true);
    });

    crossServerSave.reject(new Error('srv1_policy_failed'));
    await waitFor(() => expect(apiMocks.getMyServerPrivateDevicePolicy).toHaveBeenCalledWith('srv-2'));
    expect(checkbox().checked).toBe(true);
    expect(checkbox().disabled).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('disarms in-place revoke ConfirmButton on Escape, outside click, and target scope switch without calling window.confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => {
      throw new Error('window.confirm must not be called');
    });
    const tabBob: ShareGrantSummary = {
      id: 'tab-bob',
      targetUserId: 'bob',
      targetUserDisplayName: 'Bob',
      role: 'viewer',
      status: 'active',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'main-session' },
    };
    const serverAlice: ShareGrantSummary = {
      id: 'srv-alice',
      targetUserId: 'alice',
      targetUserDisplayName: 'Alice',
      role: 'viewer',
      status: 'active',
      target: { kind: 'server', serverId: 'srv-1' },
    };
    apiMocks.listSharesForTarget.mockImplementation(async (_serverId, reqTarget) => (
      reqTarget.kind === 'server' ? [serverAlice] : [tabBob]
    ));

    try {
      const onClose = vi.fn();
      render(
        <ShareSessionDialog
          variant="session"
          target={defaultTarget}
          existingServerShares={[tabBob, serverAlice]}
          existingServerSharesLoaded={true}
          onClose={onClose}
        />,
      );

      expect(await screen.findByText('Bob')).toBeTruthy();
      const revokeBtn = () => screen.getByRole('button', { name: /share\.manage\.revoke/ }) as HTMLButtonElement;

      // 1. First click arms with localized confirmation attrs/class; Escape disarms without revoking or closing dialog
      fireEvent.click(revokeBtn());
      expect(revokeBtn().getAttribute('data-armed')).toBe('true');
      expect(revokeBtn().classList.contains('is-armed')).toBe(true);
      expect(revokeBtn().textContent).toBe('share.manage.revokeConfirmShort');
      expect(revokeBtn().getAttribute('title')).toBe('share.manage.revokeConfirm(user=Bob)');
      expect(revokeBtn().getAttribute('aria-label')).toBe('share.manage.revokeConfirm(user=Bob)');
      expect(apiMocks.revokeShare).not.toHaveBeenCalled();

      fireEvent.keyDown(document, { key: 'Escape' });
      expect(revokeBtn().getAttribute('data-armed')).toBeNull();
      expect(revokeBtn().classList.contains('is-armed')).toBe(false);
      expect(revokeBtn().textContent).toBe('share.manage.revoke');
      expect(onClose).not.toHaveBeenCalled();
      expect(apiMocks.revokeShare).not.toHaveBeenCalled();

      // 2. Outside click disarms without revoking
      fireEvent.click(revokeBtn());
      expect(revokeBtn().getAttribute('data-armed')).toBe('true');
      fireEvent.click(screen.getByText('Bob'));
      expect(revokeBtn().getAttribute('data-armed')).toBeNull();
      expect(revokeBtn().textContent).toBe('share.manage.revoke');
      expect(apiMocks.revokeShare).not.toHaveBeenCalled();

      // 3. Switching between Current session tab and Whole server resets armed ConfirmButton via resetKey
      fireEvent.click(revokeBtn());
      expect(revokeBtn().getAttribute('data-armed')).toBe('true');
      fireEvent.click(screen.getByRole('radio', { name: /Whole server/ }));
      expect(await screen.findByText('Alice')).toBeTruthy();
      expect(revokeBtn().getAttribute('data-armed')).toBeNull();
      expect(revokeBtn().textContent).toBe('share.manage.revoke');

      fireEvent.click(screen.getByRole('radio', { name: /Current session tab/ }));
      expect(await screen.findByText('Bob')).toBeTruthy();
      expect(revokeBtn().getAttribute('data-armed')).toBeNull();
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });
});
