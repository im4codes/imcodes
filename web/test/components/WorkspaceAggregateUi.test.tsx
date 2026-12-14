/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { GlobalTaskBrainSummary } from '@shared/global-task-mode.js';
import { ServerIconBar } from '../../src/components/ServerIconBar.js';
import { SessionTabs } from '../../src/components/SessionTabs.js';
import { WorkspaceSessionPickerModal } from '../../src/components/WorkspaceSessionPickerModal.js';
import type { SessionInfo } from '../../src/types.js';
import type { UnifiedServerItem } from '../../src/unified-server-projection.js';
import { encodeWorkspaceAggregateTabId, type ResolvedWorkspaceAggregateTab } from '../../src/workspace-aggregate.js';

vi.mock('react-i18next', () => {
  const dict: Record<string, string> = {
    'workspace.title': 'Workspace',
    'workspace.add_to': 'Add to Workspace',
    'workspace.remove_from': 'Remove from Workspace',
    'workspace.jump_to_server': 'Go to owning server',
    'workspace.add_sessions': 'Add sessions',
    'workspace.picker_title': 'Add Sessions to Workspace',
    'workspace.picker_search': 'Search servers or sessions...',
    'workspace.picker_empty': 'No matching main sessions',
    'workspace.empty_bar_hint': 'No sessions in Workspace',
    'workspace.server_offline': 'Server offline',
    'workspace.server_missing': 'Server unavailable',
    'workspace.session_missing': 'Session not found',
    'workspace.loading_sessions': 'Loading sessions...',
    'workspace.done': 'Done',
    'workspace.drag_reorder': 'Drag to reorder',
    'common.close': 'Close',
    'sidebar.serverNav': 'Server navigation',
  };
  const t = (key: string, fallback?: unknown, opts?: Record<string, unknown>) => {
    if (key === 'workspace.picker_count') {
      const count = typeof fallback === 'object' && fallback ? (fallback as Record<string, unknown>).count : opts?.count;
      return `${String(count ?? 0)} selected`;
    }
    if (key in dict) return dict[key]!;
    return typeof fallback === 'string' ? fallback : key;
  };
  return { useTranslation: () => ({ t }) };
});

function firePointer(
  target: EventTarget,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  init: MouseEventInit & { pointerId: number; pointerType: string },
) {
  const win = (target as Element).ownerDocument?.defaultView ?? window;
  const eventNames = [
    type,
    type === 'pointerdown' ? 'PointerDown' : type === 'pointermove' ? 'PointerMove' : 'PointerUp',
  ];
  for (const eventName of eventNames) {
    const event = new win.MouseEvent(eventName, {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: init.button ?? 0,
      clientX: init.clientX,
      clientY: init.clientY,
    });
    Object.defineProperties(event, {
      pointerId: { value: init.pointerId, configurable: true },
      pointerType: { value: init.pointerType, configurable: true },
    });
    act(() => {
      target.dispatchEvent(event);
    });
  }
}

describe('WorkspaceAggregate UI components', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    localStorage.clear();
  });

  it('pins Workspace virtual entry at the top of ServerIconBar above real servers with count badge and active highlight', () => {
    const onSelectWorkspaceAggregate = vi.fn();
    const onSelectServer = vi.fn();
    const now = Date.now();
    const { container } = render(
      <ServerIconBar
        servers={[
          { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now },
          { id: 'srv-2', name: 'mini', status: 'online', lastHeartbeatAt: now, createdAt: now },
        ]}
        activeServerId="srv-1"
        onSelectServer={onSelectServer}
        workspaceAggregateActive
        workspaceAggregateCount={3}
        onSelectWorkspaceAggregate={onSelectWorkspaceAggregate}
      />,
    );

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.server-icon-bar > button'));
    const wsBtn = container.querySelector<HTMLButtonElement>('[data-testid="server-icon-workspace"]')!;
    const firstServerBtn = container.querySelector<HTMLButtonElement>('button[aria-label="k1-srv"]')!;
    expect(wsBtn).not.toBeNull();
    expect(buttons.indexOf(wsBtn)).toBeLessThan(buttons.indexOf(firstServerBtn));
    expect(wsBtn.classList.contains('server-icon-active')).toBe(true);
    expect(wsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(firstServerBtn.classList.contains('server-icon-active')).toBe(false);
    expect(container.querySelector('[data-testid="server-icon-workspace-count"]')?.textContent).toBe('3');

    fireEvent.click(wsBtn);
    expect(onSelectWorkspaceAggregate).toHaveBeenCalledOnce();
  });

  it('adds and removes main session from Workspace via both right-click and mobile 520ms long-press in normal SessionTabs', () => {
    vi.useFakeTimers();
    const onToggleWorkspaceAggregate = vi.fn();
    const sessions: SessionInfo[] = [
      { name: 'deck_cd_brain', project: 'codedeck', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'CodeDeck' },
    ];
    const { container, rerender } = render(
      <SessionTabs
        sessions={sessions}
        activeSession="deck_cd_brain"
        sessionsLoaded
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        tabOrder={['deck_cd_brain']}
        setTabOrder={vi.fn()}
        tabOrderHydrated
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        workspaceAggregateServerId="srv-1"
        workspaceAggregateServerName="k1-srv"
        workspaceAggregateItems={[]}
        onToggleWorkspaceAggregate={onToggleWorkspaceAggregate}
      />,
    );

    const tab = container.querySelector('[role="tab"]')!;
    fireEvent.contextMenu(tab, { clientX: 50, clientY: 50 });
    const addBtn = screen.getByTestId('tab-ctx-workspace-toggle-deck_cd_brain');
    expect(addBtn.textContent).toContain('Add to Workspace');
    fireEvent.click(addBtn);
    expect(onToggleWorkspaceAggregate).toHaveBeenCalledWith({
      serverId: 'srv-1',
      serverName: 'k1-srv',
      sessionName: 'deck_cd_brain',
      label: 'CodeDeck',
      project: 'codedeck',
      agentType: 'claude-code',
    });

    // Re-render as already included and trigger mobile long-press
    rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="deck_cd_brain"
        sessionsLoaded
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        tabOrder={['deck_cd_brain']}
        setTabOrder={vi.fn()}
        tabOrderHydrated
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        workspaceAggregateServerId="srv-1"
        workspaceAggregateServerName="k1-srv"
        workspaceAggregateItems={[{ serverId: 'srv-1', sessionName: 'deck_cd_brain', addedAt: 1 }]}
        onToggleWorkspaceAggregate={onToggleWorkspaceAggregate}
      />,
    );

    firePointer(container.querySelector('[role="tab"]')!, 'pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 40, clientY: 20 });
    act(() => {
      vi.advanceTimersByTime(530);
    });
    const removeBtn = screen.getByTestId('tab-ctx-workspace-toggle-deck_cd_brain');
    expect(removeBtn.textContent).toContain('Remove from Workspace');
    fireEvent.click(removeBtn);
    expect(onToggleWorkspaceAggregate).toHaveBeenCalledTimes(2);
  });

  it('renders aggregate tabs with server badges, disambiguates identical session names across servers, supports drag reorder and context actions', () => {
    const onSelectTab = vi.fn();
    const onReorder = vi.fn();
    const onRemoveTab = vi.fn();
    const onJumpToServer = vi.fn();
    const onOpenPicker = vi.fn();

    const tab1Id = encodeWorkspaceAggregateTabId('srv-1', 'deck_cd_brain');
    const tab2Id = encodeWorkspaceAggregateTabId('srv-2', 'deck_cd_brain');
    const tabs: ResolvedWorkspaceAggregateTab[] = [
      {
        tabId: tab1Id,
        serverId: 'srv-1',
        sessionName: 'deck_cd_brain',
        serverName: 'k1-srv',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        isSharedIn: false,
        displayLabel: 'CodeDeck',
        project: 'imcodes',
        agentType: 'claude-code',
        state: 'running',
        liveSession: {
          name: 'deck_cd_brain',
          project: 'imcodes',
          role: 'brain',
          agentType: 'claude-code',
          state: 'running',
          label: 'CodeDeck',
        },
      },
      {
        tabId: tab2Id,
        serverId: 'srv-2',
        sessionName: 'deck_cd_brain',
        serverName: 'mini',
        serverOnline: false,
        serverMissing: false,
        sessionMissing: false,
        isSharedIn: false,
        displayLabel: 'CodeDeck',
        project: 'imcodes',
        agentType: 'codex-sdk',
        state: 'idle',
      },
    ];

    const { container } = render(
      <SessionTabs
        sessions={[]}
        activeSession="deck_cd_brain"
        sessionsLoaded
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        tabOrder={[]}
        setTabOrder={vi.fn()}
        tabOrderHydrated
        onSelect={vi.fn()}
        onStopProject={vi.fn()}
        onRestartProject={vi.fn()}
        workspaceAggregateMode={{
          tabs,
          activeServerId: 'srv-1',
          onSelectTab,
          onReorder,
          onRemoveTab,
          onJumpToServer,
          onOpenPicker,
        }}
      />,
    );

    const tabEls = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabEls).toHaveLength(2);
    // Only srv-1's deck_cd_brain is active, never srv-2's deck_cd_brain
    expect(tabEls[0]!.getAttribute('aria-selected')).toBe('true');
    expect(tabEls[1]!.getAttribute('aria-selected')).toBe('false');
    expect(tabEls[1]!.classList.contains('tab-workspace-offline')).toBe(true);
    expect(screen.getByTestId(`workspace-tab-server-${tab1Id}`).textContent).toBe('k1-srv');
    const srv2Badge = screen.getByTestId(`workspace-tab-server-${tab2Id}`);
    expect(srv2Badge.textContent).toBe('mini');
    expect(srv2Badge.classList.contains('is-offline')).toBe(true);

    // Click second tab (cross-server)
    fireEvent.click(tabEls[1]!);
    expect(onSelectTab).toHaveBeenCalledWith(tabs[1]);

    // Drag tab 1 after tab 2 via pointer events
    const wraps = Array.from(container.querySelectorAll<HTMLElement>('.tab-wrap'));
    vi.spyOn(wraps[0]!, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 100, width: 100, top: 0, bottom: 34, height: 34, x: 0, y: 0, toJSON: () => {} });
    vi.spyOn(wraps[1]!, 'getBoundingClientRect').mockReturnValue({ left: 104, right: 204, width: 100, top: 0, bottom: 34, height: 34, x: 104, y: 0, toJSON: () => {} });
    firePointer(tabEls[0]!, 'pointerdown', { pointerId: 2, pointerType: 'mouse', clientX: 20, clientY: 16 });
    firePointer(window, 'pointermove', { pointerId: 2, pointerType: 'mouse', clientX: 180, clientY: 16 });
    firePointer(window, 'pointerup', { pointerId: 2, pointerType: 'mouse', clientX: 180, clientY: 16 });
    expect(onReorder).toHaveBeenCalledWith(tab1Id, tab2Id, true);

    // Context menu on tab 2 supports jump & remove
    fireEvent.contextMenu(tabEls[1]!, { clientX: 60, clientY: 40 });
    fireEvent.click(screen.getByTestId(`tab-ctx-workspace-jump-${tab2Id}`));
    expect(onJumpToServer).toHaveBeenCalledWith(tabs[1]);

    fireEvent.contextMenu(tabEls[1]!, { clientX: 60, clientY: 40 });
    fireEvent.click(screen.getByTestId(`tab-ctx-workspace-remove-${tab2Id}`));
    expect(onRemoveTab).toHaveBeenCalledWith(tabs[1]);

    // Trailing + opens picker
    fireEvent.click(screen.getByTestId('workspace-add-session-btn'));
    expect(onOpenPicker).toHaveBeenCalledOnce();
  });

  it('groups multi-server main sessions in WorkspaceSessionPickerModal, searches, handles offline fetch errors, and toggles inclusion', async () => {
    const onToggleItem = vi.fn();
    const onClose = vi.fn();
    const now = Date.now();
    const servers: UnifiedServerItem[] = [
      { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now, isSharedIn: false, online: true },
      { id: 'srv-2', name: 'mini', status: 'online', lastHeartbeatAt: now, createdAt: now, isSharedIn: false, online: true },
      { id: 'srv-3', name: 'offline-box', status: 'offline', lastHeartbeatAt: null, createdAt: now, isSharedIn: false, online: false },
    ];
    const brains: GlobalTaskBrainSummary[] = [
      {
        serverId: 'srv-2',
        serverName: 'mini',
        serverOnline: true,
        sessionName: 'deck_mini_brain',
        projectName: 'mini-app',
        label: 'Mini App',
        state: 'idle',
        agentType: 'codex-sdk',
      },
    ];
    const activeServerSessions: SessionInfo[] = [
      { name: 'deck_cd_brain', project: 'codedeck', role: 'brain', agentType: 'claude-code', state: 'running', label: 'CodeDeck' },
      { name: 'deck_cd_w1', project: 'codedeck', role: 'w1', agentType: 'claude-code', state: 'idle', label: 'Worker' },
      { name: 'deck_sub_xyz', project: 'codedeck', role: 'w1', agentType: 'claude-code', state: 'idle', label: 'Sub' },
    ];
    const fetchSessionsForServer = vi.fn(async (sid: string): Promise<SessionInfo[]> => {
      if (sid === 'srv-3') throw new Error('offline');
      return [
        { name: 'deck_extra_brain', project: 'extra', role: 'brain', agentType: 'opencode', state: 'idle', label: 'Extra Proj' },
      ];
    });

    render(
      <WorkspaceSessionPickerModal
        open
        onClose={onClose}
        servers={servers}
        activeServerId="srv-1"
        activeServerSessions={activeServerSessions}
        brains={brains}
        selectedItems={[{ serverId: 'srv-1', sessionName: 'deck_cd_brain', addedAt: 1 }]}
        onToggleItem={onToggleItem}
        fetchSessionsForServer={fetchSessionsForServer}
      />,
    );

    // Wait for async REST fetch to settle
    await waitFor(() => {
      expect(screen.getByTestId('workspace-picker-item-srv-2-deck_extra_brain')).toBeTruthy();
    });
    // Worker & sub-sessions excluded
    expect(screen.queryByTestId('workspace-picker-item-srv-1-deck_cd_w1')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-1-deck_sub_xyz')).toBeNull();
    // Selected state reflected
    expect(screen.getByTestId('workspace-picker-item-srv-1-deck_cd_brain').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('workspace-picker-item-srv-2-deck_mini_brain').getAttribute('aria-checked')).toBe('false');

    // Toggle item
    fireEvent.click(screen.getByTestId('workspace-picker-item-srv-2-deck_mini_brain'));
    expect(onToggleItem).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-2',
      serverName: 'mini',
      sessionName: 'deck_mini_brain',
    }));

    // Search filter
    const search = screen.getByTestId('workspace-picker-search');
    fireEvent.input(search, { target: { value: 'Extra' } });
    expect(screen.queryByTestId('workspace-picker-item-srv-1-deck_cd_brain')).toBeNull();
    expect(screen.getByTestId('workspace-picker-item-srv-2-deck_extra_brain')).toBeTruthy();

    fireEvent.click(screen.getByTestId('workspace-picker-done'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('reorders via touch drag handle across identical session names, cancels on pointercancel, keeps tab scroll/long-press, and renders live status dots', async () => {
    vi.useFakeTimers();
    try {
      const onReorder = vi.fn();
      const onRemoveTab = vi.fn();
      const tab1Id = encodeWorkspaceAggregateTabId('srv-1', 'deck_cd_brain');
      const tab2Id = encodeWorkspaceAggregateTabId('srv-2', 'deck_cd_brain');
      const tabs: ResolvedWorkspaceAggregateTab[] = [
        {
          tabId: tab1Id,
          serverId: 'srv-1',
          sessionName: 'deck_cd_brain',
          serverName: 'k1-srv',
          serverOnline: true,
          serverMissing: false,
          sessionMissing: false,
          isSharedIn: false,
          displayLabel: 'CodeDeck',
          project: 'imcodes',
          agentType: 'claude-code',
          state: 'running',
        },
        {
          tabId: tab2Id,
          serverId: 'srv-2',
          sessionName: 'deck_cd_brain',
          serverName: 'mini',
          serverOnline: false,
          serverMissing: false,
          sessionMissing: false,
          isSharedIn: false,
          displayLabel: 'CodeDeck',
          project: 'imcodes',
          agentType: 'codex-sdk',
          state: 'idle',
        },
      ];

      const { container } = render(
        <SessionTabs
          sessions={[]}
          activeSession="deck_cd_brain"
          sessionsLoaded
          pinned={new Set()}
          setPinnedArr={vi.fn()}
          tabOrder={[]}
          setTabOrder={vi.fn()}
          tabOrderHydrated
          onSelect={vi.fn()}
          onStopProject={vi.fn()}
          onRestartProject={vi.fn()}
          workspaceAggregateMode={{
            tabs,
            activeServerId: 'srv-1',
            onSelectTab: vi.fn(),
            onReorder,
            onRemoveTab,
            onJumpToServer: vi.fn(),
            onOpenPicker: vi.fn(),
          }}
        />,
      );

      // Visible status dots reflect live state & offline degradation
      expect(screen.getByTestId(`workspace-tab-status-${tab1Id}`).classList.contains('is-busy')).toBe(true);
      expect(screen.getByTestId(`workspace-tab-status-${tab2Id}`).classList.contains('is-offline')).toBe(true);

      const wraps = Array.from(container.querySelectorAll<HTMLElement>('.tab-wrap'));
      vi.spyOn(wraps[0]!, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 100, width: 100, top: 0, bottom: 34, height: 34, x: 0, y: 0, toJSON: () => {} });
      vi.spyOn(wraps[1]!, 'getBoundingClientRect').mockReturnValue({ left: 104, right: 204, width: 100, top: 0, bottom: 34, height: 34, x: 104, y: 0, toJSON: () => {} });

      // Touch drag via handle commits reorder across identical sessionName
      const handle1 = screen.getByTestId(`workspace-tab-drag-handle-${tab1Id}`);
      firePointer(handle1, 'pointerdown', { pointerId: 11, pointerType: 'touch', clientX: 10, clientY: 16 });
      firePointer(window, 'pointermove', { pointerId: 11, pointerType: 'touch', clientX: 185, clientY: 16 });
      firePointer(window, 'pointerup', { pointerId: 11, pointerType: 'touch', clientX: 185, clientY: 16 });
      expect(onReorder).toHaveBeenCalledTimes(1);
      expect(onReorder).toHaveBeenCalledWith(tab1Id, tab2Id, true);

      // pointercancel during touch drag aborts cleanly without committing
      onReorder.mockClear();
      firePointer(handle1, 'pointerdown', { pointerId: 12, pointerType: 'touch', clientX: 10, clientY: 16 });
      firePointer(window, 'pointermove', { pointerId: 12, pointerType: 'touch', clientX: 185, clientY: 16 });
      firePointer(window, 'pointercancel', { pointerId: 12, pointerType: 'touch', clientX: 185, clientY: 16 });
      expect(onReorder).not.toHaveBeenCalled();

      // Horizontal touch swipe on the tab button itself does NOT reorder or trigger context menu
      const tabEls = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      firePointer(tabEls[0]!, 'pointerdown', { pointerId: 13, pointerType: 'touch', clientX: 20, clientY: 16 });
      firePointer(tabEls[0]!, 'pointermove', { pointerId: 13, pointerType: 'touch', clientX: 80, clientY: 16 });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      firePointer(tabEls[0]!, 'pointerup', { pointerId: 13, pointerType: 'touch', clientX: 80, clientY: 16 });
      expect(onReorder).not.toHaveBeenCalled();
      expect(screen.queryByTestId(`tab-ctx-workspace-remove-${tab1Id}`)).toBeNull();

      // Stationary touch long-press on tab still opens context menu (520ms)
      firePointer(tabEls[1]!, 'pointerdown', { pointerId: 14, pointerType: 'touch', clientX: 120, clientY: 16 });
      act(() => {
        vi.advanceTimersByTime(550);
      });
      expect(screen.getByTestId(`tab-ctx-workspace-remove-${tab2Id}`)).toBeTruthy();
      fireEvent.click(screen.getByTestId(`tab-ctx-workspace-remove-${tab2Id}`));
      expect(onRemoveTab).toHaveBeenCalledWith(tabs[1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists explicit kind=main shared entries on multi-grant servers in Picker without invoking REST for restricted shares', async () => {
    const now = Date.now();
    const servers: UnifiedServerItem[] = [
      { id: 'srv-owned', name: 'owned', status: 'online', lastHeartbeatAt: now, createdAt: now, isSharedIn: false, online: true },
      { id: 'srv-shared', name: 'partner', status: 'active', lastHeartbeatAt: now, createdAt: now, isSharedIn: true, online: true },
    ];
    const sharedEntries = [
      { id: 'e-a', role: 'participant' as const, status: 'active' as const, serverId: 'srv-shared', serverName: 'partner', target: { kind: 'main' as const, sessionName: 'deck_a_brain' }, targetLabel: 'Shared A' },
      { id: 'e-b', role: 'participant' as const, status: 'active' as const, serverId: 'srv-shared', serverName: 'partner', target: { kind: 'main' as const, sessionName: 'deck_b_brain' }, targetLabel: 'Shared B' },
    ];
    const fetchSessionsForServer = vi.fn(async () => []);

    render(
      <WorkspaceSessionPickerModal
        open
        onClose={vi.fn()}
        servers={servers}
        activeServerId="srv-owned"
        activeServerSessions={[]}
        brains={[]}
        sharedEntries={sharedEntries}
        selectedItems={[]}
        onToggleItem={vi.fn()}
        fetchSessionsForServer={fetchSessionsForServer}
      />,
    );

    expect(await screen.findByTestId('workspace-picker-item-srv-shared-deck_a_brain')).toBeTruthy();
    expect(screen.getByTestId('workspace-picker-item-srv-shared-deck_b_brain')).toBeTruthy();
    // Should NOT probe /api/server/srv-shared/sessions for main-only shared server
    expect(fetchSessionsForServer).not.toHaveBeenCalledWith('srv-shared');
  });
});
