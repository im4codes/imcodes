/**
 * @vitest-environment jsdom
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { GlobalTaskBrainSummary } from '@shared/global-task-mode.js';
import { ServerIconBar } from '../../src/components/ServerIconBar.js';
import { SessionTabs } from '../../src/components/SessionTabs.js';
import { WorkspaceSessionPickerModal } from '../../src/components/WorkspaceSessionPickerModal.js';
import type { SessionInfo } from '../../src/types.js';
import type { UnifiedServerItem } from '../../src/unified-server-projection.js';
import { encodeWorkspaceAggregateTabId, type ResolvedWorkspaceAggregateTab } from '../../src/workspace-aggregate.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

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
    'workspace.picker_server_empty': 'No main sessions on this server',
    'workspace.picker_selected_tab': 'Selected',
    'workspace.picker_servers_label': 'Servers',
    'workspace.picker_shared_badge': 'Shared',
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
    const srv1Badge = screen.getByTestId(`workspace-tab-server-${tab1Id}`);
    expect(srv1Badge.textContent).toBe('k1-srv');
    const srv1TopLeft = tabEls[0]!.querySelector('.tab-top-left-badges')!;
    expect(srv1TopLeft).toBeTruthy();
    expect(srv1TopLeft.contains(srv1Badge)).toBe(true);
    expect(srv1Badge.previousElementSibling?.classList.contains('agent-badge')).toBe(true);
    expect(tabEls[0]!.querySelector('.tab-status-dot')?.nextElementSibling?.classList.contains('tab-label-text')).toBe(true);

    const srv2Badge = screen.getByTestId(`workspace-tab-server-${tab2Id}`);
    expect(srv2Badge.textContent).toBe('mini');
    expect(srv2Badge.classList.contains('is-offline')).toBe(true);
    const srv2TopLeft = tabEls[1]!.querySelector('.tab-top-left-badges')!;
    expect(srv2TopLeft.contains(srv2Badge)).toBe(true);
    expect(srv2Badge.previousElementSibling?.classList.contains('agent-badge')).toBe(true);
    expect(tabEls[1]!.querySelector('.tab-status-dot')?.nextElementSibling?.classList.contains('tab-label-text')).toBe(true);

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

  it('defaults to active server tab, switches servers via tab bar, excludes workers/sub-sessions, searches across servers, and handles offline errors', async () => {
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

    // Defaults to activeServerId ('srv-1') and immediately shows only srv-1 main sessions
    expect(screen.getByTestId('workspace-picker-server-tab-srv-1').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('workspace-picker-item-srv-1-deck_cd_brain').getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByTestId('workspace-picker-item-srv-2-deck_mini_brain')).toBeNull();
    // Worker & sub-sessions excluded
    expect(screen.queryByTestId('workspace-picker-item-srv-1-deck_cd_w1')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-1-deck_sub_xyz')).toBeNull();

    // Switch to srv-2 via server tab without searching
    fireEvent.click(screen.getByTestId('workspace-picker-server-tab-srv-2'));
    expect(screen.getByTestId('workspace-picker-server-tab-srv-2').getAttribute('aria-selected')).toBe('true');
    await waitFor(() => {
      expect(screen.getByTestId('workspace-picker-item-srv-2-deck_extra_brain')).toBeTruthy();
    });
    expect(screen.queryByTestId('workspace-picker-item-srv-1-deck_cd_brain')).toBeNull();
    expect(screen.getByTestId('workspace-picker-item-srv-2-deck_mini_brain').getAttribute('aria-checked')).toBe('false');

    // Toggle item on srv-2
    fireEvent.click(screen.getByTestId('workspace-picker-item-srv-2-deck_mini_brain'));
    expect(onToggleItem).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-2',
      serverName: 'mini',
      sessionName: 'deck_mini_brain',
    }));

    // Search filters across all authorized servers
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
      expect(container.querySelectorAll('.tab-drag-handle')).toHaveLength(0);
      expect(screen.queryByTestId(`workspace-tab-drag-handle-${tab1Id}`)).toBeNull();
      expect(wraps[0]!.classList.contains('has-drag-handle')).toBe(false);

      vi.spyOn(wraps[0]!, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 100, width: 100, top: 0, bottom: 34, height: 34, x: 0, y: 0, toJSON: () => {} });
      vi.spyOn(wraps[1]!, 'getBoundingClientRect').mockReturnValue({ left: 103, right: 203, width: 100, top: 0, bottom: 34, height: 34, x: 103, y: 0, toJSON: () => {} });

      // Touch long-press (520ms) + slide directly on the tab button dismisses menu and commits reorder across identical sessionName
      const tabEls = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      firePointer(tabEls[0]!, 'pointerdown', { pointerId: 11, pointerType: 'touch', clientX: 20, clientY: 16 });
      act(() => {
        vi.advanceTimersByTime(520);
      });
      expect(screen.getByTestId(`tab-ctx-workspace-remove-${tab1Id}`)).toBeTruthy();
      firePointer(window, 'pointermove', { pointerId: 11, pointerType: 'touch', clientX: 185, clientY: 16 });
      expect(screen.queryByTestId(`tab-ctx-workspace-remove-${tab1Id}`)).toBeNull();
      firePointer(window, 'pointerup', { pointerId: 11, pointerType: 'touch', clientX: 185, clientY: 16 });
      expect(onReorder).toHaveBeenCalledTimes(1);
      expect(onReorder).toHaveBeenCalledWith(tab1Id, tab2Id, true);

      // pointercancel during touch long-press drag aborts cleanly without committing
      onReorder.mockClear();
      firePointer(tabEls[0]!, 'pointerdown', { pointerId: 12, pointerType: 'touch', clientX: 20, clientY: 16 });
      act(() => {
        vi.advanceTimersByTime(520);
      });
      firePointer(window, 'pointermove', { pointerId: 12, pointerType: 'touch', clientX: 185, clientY: 16 });
      firePointer(window, 'pointercancel', { pointerId: 12, pointerType: 'touch', clientX: 185, clientY: 16 });
      expect(onReorder).not.toHaveBeenCalled();

      // Desktop mouse drag directly on the tab button commits reorder without 520ms hold
      onReorder.mockClear();
      firePointer(tabEls[0]!, 'pointerdown', { pointerId: 15, pointerType: 'mouse', clientX: 20, clientY: 16 });
      firePointer(window, 'pointermove', { pointerId: 15, pointerType: 'mouse', clientX: 185, clientY: 16 });
      firePointer(window, 'pointerup', { pointerId: 15, pointerType: 'mouse', clientX: 185, clientY: 16 });
      expect(onReorder).toHaveBeenCalledTimes(1);
      expect(onReorder).toHaveBeenCalledWith(tab1Id, tab2Id, true);

      // Horizontal touch swipe on the tab button itself (<520ms) does NOT reorder or trigger context menu
      onReorder.mockClear();
      firePointer(tabEls[0]!, 'pointerdown', { pointerId: 13, pointerType: 'touch', clientX: 20, clientY: 16 });
      firePointer(tabEls[0]!, 'pointermove', { pointerId: 13, pointerType: 'touch', clientX: 80, clientY: 16 });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      firePointer(tabEls[0]!, 'pointerup', { pointerId: 13, pointerType: 'touch', clientX: 80, clientY: 16 });
      expect(onReorder).not.toHaveBeenCalled();
      expect(screen.queryByTestId(`tab-ctx-workspace-remove-${tab1Id}`)).toBeNull();

      // Stationary touch long-press on tab (520ms, released without dragging) still opens context menu and does NOT reorder
      firePointer(tabEls[1]!, 'pointerdown', { pointerId: 14, pointerType: 'touch', clientX: 120, clientY: 16 });
      act(() => {
        vi.advanceTimersByTime(550);
      });
      firePointer(window, 'pointerup', { pointerId: 14, pointerType: 'touch', clientX: 120, clientY: 16 });
      firePointer(tabEls[1]!, 'pointerup', { pointerId: 14, pointerType: 'touch', clientX: 120, clientY: 16 });
      expect(onReorder).not.toHaveBeenCalled();
      expect(screen.getByTestId(`tab-ctx-workspace-remove-${tab2Id}`)).toBeTruthy();
      fireEvent.click(screen.getByTestId(`tab-ctx-workspace-remove-${tab2Id}`));
      expect(onRemoveTab).toHaveBeenCalledWith(tabs[1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps single-tab aggregate long-press context menu open on slide without reordering or intercepting touchmove', () => {
    vi.useFakeTimers();
    try {
      const tab1Id = encodeWorkspaceAggregateTabId('srv-1', 'deck_cd_brain');
      const onReorder = vi.fn();
      const singleTab: ResolvedWorkspaceAggregateTab[] = [
        {
          tabId: tab1Id,
          serverId: 'srv-1',
          sessionName: 'deck_cd_brain',
          serverName: 'home',
          serverOnline: true,
          serverMissing: false,
          sessionMissing: false,
          isSharedIn: false,
          displayLabel: 'Brain',
          project: 'imcodes',
          agentType: 'claude-code-sdk',
          state: 'idle',
        },
      ];
      render(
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
            tabs: singleTab,
            activeServerId: 'srv-1',
            onSelectTab: vi.fn(),
            onReorder,
            onRemoveTab: vi.fn(),
            onJumpToServer: vi.fn(),
            onOpenPicker: vi.fn(),
          }}
        />,
      );

      const tabEl = screen.getByRole('tab');
      firePointer(tabEl, 'pointerdown', { pointerId: 31, pointerType: 'touch', clientX: 40, clientY: 16 });
      act(() => {
        vi.advanceTimersByTime(620);
      });
      expect(screen.getByTestId(`tab-ctx-workspace-remove-${tab1Id}`)).toBeTruthy();

      const touchMoveEv = new Event('touchmove', { bubbles: true, cancelable: true });
      window.dispatchEvent(touchMoveEv);
      expect(touchMoveEv.defaultPrevented).toBe(false);

      firePointer(window, 'pointermove', { pointerId: 31, pointerType: 'touch', clientX: 160, clientY: 16 });
      firePointer(window, 'pointerup', { pointerId: 31, pointerType: 'touch', clientX: 160, clientY: 16 });
      expect(onReorder).not.toHaveBeenCalled();
      expect(screen.getByTestId(`tab-ctx-workspace-remove-${tab1Id}`)).toBeTruthy();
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

    fireEvent.click(screen.getByTestId('workspace-picker-server-tab-srv-shared'));
    expect(await screen.findByTestId('workspace-picker-item-srv-shared-deck_a_brain')).toBeTruthy();
    expect(screen.getByTestId('workspace-picker-item-srv-shared-deck_b_brain')).toBeTruthy();
    // Should NOT probe /api/server/srv-shared/sessions for main-only shared server
    expect(fetchSessionsForServer).not.toHaveBeenCalledWith('srv-shared');
  });

  it('never auto-focuses search input on open or 10x parent re-renders with new onClose references, while preserving active tab, search query, and Escape close', async () => {
    const now = Date.now();
    const servers: UnifiedServerItem[] = [
      { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now, isSharedIn: false, online: true },
      { id: 'srv-2', name: 'mini', status: 'online', lastHeartbeatAt: now, createdAt: now, isSharedIn: false, online: true },
    ];
    const brains: GlobalTaskBrainSummary[] = [
      { serverId: 'srv-1', serverName: 'k1-srv', serverOnline: true, sessionName: 'deck_alpha_brain', projectName: 'alpha', label: 'Alpha', state: 'idle', agentType: 'claude-code' },
      { serverId: 'srv-2', serverName: 'mini', serverOnline: true, sessionName: 'deck_beta_brain', projectName: 'beta', label: 'Beta', state: 'idle', agentType: 'codex-sdk' },
    ];

    const triggerBtn = document.createElement('button');
    document.body.appendChild(triggerBtn);
    triggerBtn.focus();

    const firstClose = vi.fn();
    const { rerender } = render(
      <WorkspaceSessionPickerModal
        open
        onClose={firstClose}
        servers={servers}
        activeServerId="srv-1"
        activeServerSessions={[]}
        brains={brains}
        selectedItems={[]}
        onToggleItem={vi.fn()}
        fetchSessionsForServer={async () => []}
      />,
    );

    const search = screen.getByTestId('workspace-picker-search') as HTMLInputElement;
    const focusSpy = vi.spyOn(search, 'focus');
    await new Promise((r) => setTimeout(r, 20));
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(search);

    // Switch to srv-2 and type a query
    fireEvent.click(screen.getByTestId('workspace-picker-server-tab-srv-2'));
    fireEvent.input(search, { target: { value: 'Beta' } });

    // Re-render 10 times with inline arrow onClose and cloned servers array (simulating WS heartbeat updates)
    let latestClose = firstClose;
    for (let i = 0; i < 10; i += 1) {
      latestClose = vi.fn();
      rerender(
        <WorkspaceSessionPickerModal
          open
          onClose={() => latestClose()}
          servers={servers.map((s) => ({ ...s, lastHeartbeatAt: now + i + 1 }))}
          activeServerId="srv-1"
          activeServerSessions={[]}
          brains={brains}
          selectedItems={[]}
          onToggleItem={vi.fn()}
          fetchSessionsForServer={async () => []}
        />,
      );
    }

    await new Promise((r) => setTimeout(r, 20));
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(search);
    expect(search.value).toBe('Beta');

    // Clearing search confirms activeTab remained on srv-2 rather than resetting to srv-1
    fireEvent.input(search, { target: { value: '' } });
    expect(screen.getByTestId('workspace-picker-server-tab-srv-2').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('workspace-picker-item-srv-2-deck_beta_brain')).toBeTruthy();

    // Escape calls the latest onClose callback
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(latestClose).toHaveBeenCalledOnce();
    triggerBtn.remove();
  });

  it('strictly isolates org_oversight, single-session share siblings, and deck_*_wN workers across all 4 accessScopes', async () => {
    const now = Date.now();
    const servers: UnifiedServerItem[] = [
      { id: 'srv-own', name: 'Own Box', status: 'online', lastHeartbeatAt: now, createdAt: now, isSharedIn: false, online: true },
      { id: 'srv-whole', name: 'Whole Share', status: 'active', lastHeartbeatAt: now, createdAt: now, isSharedIn: true, online: true },
      { id: 'srv-single', name: 'Single Share', status: 'active', lastHeartbeatAt: now, createdAt: now, isSharedIn: true, online: true },
    ];
    const sharedEntries = [
      { id: 'sh-whole', role: 'viewer' as const, status: 'active' as const, serverId: 'srv-whole', serverName: 'Whole Share', target: { kind: 'server' as const, serverId: 'srv-whole' }, targetLabel: 'Whole Share' },
      { id: 'sh-single', role: 'participant' as const, status: 'active' as const, serverId: 'srv-single', serverName: 'Single Share', target: { kind: 'main' as const, sessionName: 'deck_a_brain' }, targetLabel: 'Shared A' },
    ];
    const brains: GlobalTaskBrainSummary[] = [
      { serverId: 'srv-own', serverName: 'Own Box', serverOnline: true, sessionName: 'deck_own_brain', projectName: 'own', label: 'Own Main', state: 'idle', agentType: 'claude-code', accessScope: 'owner' },
      { serverId: 'srv-own', serverName: 'Own Box', serverOnline: true, sessionName: 'deck_cdn-m_w131', projectName: 'cdn-m', label: 'CDN Worker 131', state: 'running', agentType: 'codex', accessScope: 'owner' },
      { serverId: 'srv-own', serverName: 'Own Box', serverOnline: true, sessionName: 'deck_sub_xyz', projectName: 'own', label: 'Sub', state: 'running', agentType: 'codex', accessScope: 'owner' },
      { serverId: 'srv-whole', serverName: 'Whole Share', serverOnline: true, sessionName: 'deck_whole_brain', projectName: 'whole', label: 'Whole Main', state: 'running', agentType: 'claude-code', accessScope: 'server_share' },
      { serverId: 'srv-whole', serverName: 'Whole Share', serverOnline: true, sessionName: 'deck_whole_org_leak', projectName: 'org', label: 'Whole Org Leak', state: 'running', agentType: 'claude-code', accessScope: 'org_oversight' },
      { serverId: 'srv-single', serverName: 'Single Share', serverOnline: true, sessionName: 'deck_a_brain', projectName: 'a', label: 'Shared A Live', state: 'running', agentType: 'claude-code', accessScope: 'session_share' },
      { serverId: 'srv-single', serverName: 'Single Share', serverOnline: true, sessionName: 'deck_single_org_leak', projectName: 'leak', label: 'Single Org Leak', state: 'running', agentType: 'claude-code', accessScope: 'org_oversight' },
      { serverId: 'srv-single', serverName: 'Single Share', serverOnline: true, sessionName: 'deck_single_ungranted', projectName: 'ungranted', label: 'Ungranted Sibling', state: 'running', agentType: 'claude-code', accessScope: 'session_share' },
      { serverId: 'srv-org-other-user', serverName: 'Other User Org Box', serverOnline: true, sessionName: 'deck_other_user_brain', projectName: 'other', label: 'Other User Brain', state: 'running', agentType: 'claude-code', accessScope: 'org_oversight' },
    ];
    const fetchSessionsForServer = vi.fn(async () => []);

    render(
      <WorkspaceSessionPickerModal
        open
        onClose={vi.fn()}
        servers={servers}
        activeServerId="srv-own"
        activeServerSessions={[
          { name: 'deck_own_brain', project: 'own', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'Own Main' },
          { name: 'deck_cdn-m_w138', project: 'cdn-m', role: 'w138', agentType: 'claude-code', state: 'running', label: 'CDN Worker 138' },
        ]}
        brains={brains}
        sharedEntries={sharedEntries}
        selectedItems={[]}
        onToggleItem={vi.fn()}
        fetchSessionsForServer={fetchSessionsForServer}
      />,
    );

    // Other-user org_oversight server must NOT appear in switcher tabs
    expect(screen.queryByTestId('workspace-picker-server-tab-srv-org-other-user')).toBeNull();

    // Own server shows only deck_own_brain; workers deck_cdn-m_w131/w138 and sub-sessions are excluded
    expect(screen.getByTestId('workspace-picker-item-srv-own-deck_own_brain')).toBeTruthy();
    expect(screen.queryByTestId('workspace-picker-item-srv-own-deck_cdn-m_w131')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-own-deck_cdn-m_w138')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-own-deck_sub_xyz')).toBeNull();

    // Whole-server share keeps server_share brains, strips org_oversight, and avoids 403 REST call
    fireEvent.click(screen.getByTestId('workspace-picker-server-tab-srv-whole'));
    expect(screen.getByTestId('workspace-picker-item-srv-whole-deck_whole_brain')).toBeTruthy();
    expect(screen.queryByTestId('workspace-picker-item-srv-whole-deck_whole_org_leak')).toBeNull();
    expect(fetchSessionsForServer).not.toHaveBeenCalledWith('srv-whole');

    // Single-session share shows ONLY granted deck_a_brain, zero org_oversight and zero ungranted siblings
    fireEvent.click(screen.getByTestId('workspace-picker-server-tab-srv-single'));
    expect(screen.getByTestId('workspace-picker-item-srv-single-deck_a_brain')).toBeTruthy();
    expect(screen.queryByTestId('workspace-picker-item-srv-single-deck_single_org_leak')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-single-deck_single_ungranted')).toBeNull();

    // Cross-server search never surfaces org_oversight, ungranted siblings, or workers
    fireEvent.input(screen.getByTestId('workspace-picker-search'), { target: { value: 'deck_' } });
    expect(screen.getByTestId('workspace-picker-item-srv-own-deck_own_brain')).toBeTruthy();
    expect(screen.getByTestId('workspace-picker-item-srv-whole-deck_whole_brain')).toBeTruthy();
    expect(screen.getByTestId('workspace-picker-item-srv-single-deck_a_brain')).toBeTruthy();
    expect(screen.queryByTestId('workspace-picker-item-srv-org-other-user-deck_other_user_brain')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-whole-deck_whole_org_leak')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-single-deck_single_org_leak')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-single-deck_single_ungranted')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-own-deck_cdn-m_w131')).toBeNull();
  });

  it('keeps server tab visible when server has 0 main sessions (workers only) and lets Selected view remove revoked/missing items cleanly', async () => {
    const now = Date.now();
    const servers: UnifiedServerItem[] = [
      { id: 'srv-1', name: 'k1-srv', status: 'online', lastHeartbeatAt: now, createdAt: now, isSharedIn: false, online: true },
      { id: 'srv-workers-only', name: 'Workers Only', status: 'online', lastHeartbeatAt: now, createdAt: now, isSharedIn: false, online: true },
    ];
    const onToggleItem = vi.fn();
    const { rerender } = render(
      <WorkspaceSessionPickerModal
        open
        onClose={vi.fn()}
        servers={servers}
        activeServerId="srv-1"
        activeServerSessions={[{ name: 'deck_alpha_brain', project: 'alpha', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'Alpha' }]}
        brains={[
          { serverId: 'srv-workers-only', serverName: 'Workers Only', serverOnline: true, sessionName: 'deck_cdn-m_w131', projectName: 'cdn-m', label: 'Worker', state: 'running', agentType: 'codex' },
        ]}
        selectedItems={[
          { serverId: 'srv-1', sessionName: 'deck_alpha_brain', serverName: 'k1-srv', label: 'Alpha', addedAt: 1 },
          { serverId: 'srv-revoked', sessionName: 'deck_gone_brain', serverName: 'Revoked Box', label: 'Revoked Session', addedAt: 2 },
        ]}
        onToggleItem={onToggleItem}
        fetchSessionsForServer={async () => [
          { name: 'deck_cdn-m_w132', project: 'cdn-m', role: 'w132', agentType: 'codex', state: 'running', label: 'Worker 132' },
        ]}
      />,
    );

    // Server with only workers still has a switcher tab and shows graceful empty state
    const emptyTab = screen.getByTestId('workspace-picker-server-tab-srv-workers-only');
    expect(emptyTab).toBeTruthy();
    fireEvent.click(emptyTab);
    await waitFor(() => {
      expect(screen.getByTestId('workspace-picker-empty').textContent).toBe('No main sessions on this server');
    });
    expect(screen.queryByTestId('workspace-picker-item-srv-workers-only-deck_cdn-m_w131')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-workers-only-deck_cdn-m_w132')).toBeNull();

    // Missing/revoked servers in selectedItems must NOT appear in global search; only in Selected view
    const searchInput = screen.getByTestId('workspace-picker-search') as HTMLInputElement;
    fireEvent.input(searchInput, { target: { value: 'Revoked' } });
    expect(screen.queryByTestId('workspace-picker-item-srv-revoked-deck_gone_brain')).toBeNull();
    expect(screen.getByTestId('workspace-picker-empty')).toBeTruthy();
    fireEvent.input(searchInput, { target: { value: '' } });

    // Server badge shows selected count and Selected tab lists both active & revoked/missing items
    expect(screen.getByTestId('workspace-picker-server-count-srv-1').textContent).toBe('1');
    expect(screen.getByTestId('workspace-picker-selected-tab-count').textContent).toBe('2');
    fireEvent.click(screen.getByTestId('workspace-picker-tab-selected'));

    const missingItem = screen.getByTestId('workspace-picker-item-srv-revoked-deck_gone_brain');
    expect(missingItem.classList.contains('is-missing')).toBe(true);
    expect(missingItem.getAttribute('aria-checked')).toBe('true');

    // Uncheck the missing/revoked item cleanly
    fireEvent.click(missingItem);
    expect(onToggleItem).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-revoked',
      sessionName: 'deck_gone_brain',
    }));

    // When all selected items are unchecked while on Selected tab, falls back cleanly to active server tab
    rerender(
      <WorkspaceSessionPickerModal
        open
        onClose={vi.fn()}
        servers={servers}
        activeServerId="srv-1"
        activeServerSessions={[{ name: 'deck_alpha_brain', project: 'alpha', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'Alpha' }]}
        brains={[]}
        selectedItems={[]}
        onToggleItem={onToggleItem}
        fetchSessionsForServer={async () => []}
      />,
    );
    expect(screen.queryByTestId('workspace-picker-tab-selected')).toBeNull();
    expect(screen.getByTestId('workspace-picker-server-tab-srv-1').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('workspace-picker-item-srv-1-deck_alpha_brain')).toBeTruthy();
  });

  it('requires server_share brains on whole-server shared servers and excludes subsession-only grants from picker', () => {
    const now = Date.now();
    const servers: UnifiedServerItem[] = [
      { id: 'srv-whole', name: 'Whole Shared Box', status: 'active', lastHeartbeatAt: now, createdAt: now, isSharedIn: true, online: true },
      { id: 'srv-sub-only', name: 'Sub Only Box', status: 'active', lastHeartbeatAt: now, createdAt: now, isSharedIn: true, online: true },
    ];
    const sharedEntries = [
      {
        id: 'e-whole',
        role: 'participant' as const,
        status: 'active' as const,
        serverId: 'srv-whole',
        serverName: 'Whole Shared Box',
        target: { kind: 'server' as const, serverId: 'srv-whole' },
      },
      {
        id: 'e-sub',
        role: 'participant' as const,
        status: 'active' as const,
        serverId: 'srv-sub-only',
        serverName: 'Sub Only Box',
        target: { kind: 'subsession' as const, subSessionId: 'sub-1' },
        parentSessionName: 'deck_parent_brain',
        targetLabel: 'Only Child',
      },
    ];
    const brains: GlobalTaskBrainSummary[] = [
      { serverId: 'srv-whole', serverName: 'Whole Shared Box', serverOnline: true, sessionName: 'deck_valid_share_brain', projectName: 'valid', label: 'Valid Server Share', state: 'running', agentType: 'claude-code', accessScope: 'server_share' },
      { serverId: 'srv-whole', serverName: 'Whole Shared Box', serverOnline: true, sessionName: 'deck_spoof_owner_brain', projectName: 'owner', label: 'Mismatched Owner Scope', state: 'running', agentType: 'claude-code', accessScope: 'owner' },
      { serverId: 'srv-whole', serverName: 'Whole Shared Box', serverOnline: true, sessionName: 'deck_oversight_brain', projectName: 'org', label: 'Org Oversight Scope', state: 'running', agentType: 'claude-code', accessScope: 'org_oversight' },
      { serverId: 'srv-sub-only', serverName: 'Sub Only Box', serverOnline: true, sessionName: 'deck_parent_brain', projectName: 'parent', label: 'Unshared Parent Main', state: 'running', agentType: 'claude-code', accessScope: 'session_share' },
    ];

    render(
      <WorkspaceSessionPickerModal
        open
        onClose={vi.fn()}
        servers={servers}
        activeServerId="srv-whole"
        activeServerSessions={[]}
        brains={brains}
        sharedEntries={sharedEntries}
        selectedItems={[]}
        onToggleItem={vi.fn()}
        fetchSessionsForServer={async () => []}
      />,
    );

    expect(screen.getByTestId('workspace-picker-item-srv-whole-deck_valid_share_brain')).toBeTruthy();
    expect(screen.queryByTestId('workspace-picker-item-srv-whole-deck_spoof_owner_brain')).toBeNull();
    expect(screen.queryByTestId('workspace-picker-item-srv-whole-deck_oversight_brain')).toBeNull();

    fireEvent.click(screen.getByTestId('workspace-picker-server-tab-srv-sub-only'));
    expect(screen.getByTestId('workspace-picker-empty').textContent).toBe('No main sessions on this server');
    expect(screen.queryByTestId('workspace-picker-item-srv-sub-only-deck_parent_brain')).toBeNull();
  });

  it('middle-truncates long server badges while keeping >= 6 chars, non-shrinking minWidth on 1-2 char sessions, full tooltips, and normal tabs unchanged', () => {
    const longAsciiId = encodeWorkspaceAggregateTabId('srv-long-ascii', 'deck_cd_brain');
    const longCjkId = encodeWorkspaceAggregateTabId('srv-long-cjk', 'deck_x_brain');
    const shortSixId = encodeWorkspaceAggregateTabId('srv-short-6', 'deck_aip_brain');
    const sharedId = encodeWorkspaceAggregateTabId('srv-shared', 'deck_s_brain');

    const tabs: ResolvedWorkspaceAggregateTab[] = [
      {
        tabId: longAsciiId,
        serverId: 'srv-long-ascii',
        serverName: 'prod-east-cluster-01',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        sessionName: 'deck_cd_brain',
        projectName: 'cd',
        displayLabel: 'cd',
        agentType: 'agy-sdk',
        state: 'idle',
      },
      {
        tabId: longCjkId,
        serverId: 'srv-long-cjk',
        serverName: '生产环境核心管理主机',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        sessionName: 'deck_x_brain',
        projectName: 'x',
        displayLabel: 'x',
        agentType: 'codex-sdk',
        state: 'running',
      },
      {
        tabId: shortSixId,
        serverId: 'srv-short-6',
        serverName: 'k1-srv',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        sessionName: 'deck_aip_brain',
        projectName: 'aip',
        displayLabel: 'aip',
        agentType: 'claude-code-sdk',
        state: 'idle',
      },
      {
        tabId: sharedId,
        serverId: 'srv-shared',
        serverName: '100管理机',
        serverOnline: false,
        serverMissing: false,
        sessionMissing: false,
        sessionName: 'deck_s_brain',
        projectName: 's',
        displayLabel: 'a',
        agentType: 'codex-sdk',
        state: 'unknown',
        sharedState: { role: 'participant', access: 'view' } as unknown as SessionInfo['sharedState'],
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
          activeServerId: 'srv-long-ascii',
          onSelectTab: vi.fn(),
          onReorder: vi.fn(),
          onRemoveTab: vi.fn(),
          onJumpToServer: vi.fn(),
          onOpenPicker: vi.fn(),
        }}
      />,
    );

    const bar = container.querySelector('.tab-bar')!;
    expect(bar.classList.contains('is-workspace-aggregate')).toBe(true);

    const tabEls = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabEls).toHaveLength(4);

    const badge1 = screen.getByTestId(`workspace-tab-server-${longAsciiId}`);
    const badge2 = screen.getByTestId(`workspace-tab-server-${longCjkId}`);
    const badge3 = screen.getByTestId(`workspace-tab-server-${shortSixId}`);
    const badge4 = screen.getByTestId(`workspace-tab-server-${sharedId}`);

    expect(badge1.textContent).toBe('prod..01');
    expect(badge2.textContent).toBe('生产环境..主机');
    expect(badge3.textContent).toBe('k1-srv');
    expect(badge4.textContent).toBe('100管理机');

    // Aggregate tabs use .tab-agg-main grid layout and preserve full serverName in button title
    expect(tabEls[0]!.getAttribute('title')).toContain('prod-east-cluster-01');
    expect(tabEls[1]!.getAttribute('title')).toContain('生产环境核心管理主机');
    for (const tabEl of tabEls) {
      expect(tabEl.querySelector('.tab-agg-main')).toBeTruthy();
      expect(tabEl.style.minWidth).toBe('');
    }

    // Normal non-aggregate tabs must NOT get aggregate class or .tab-agg-main
    cleanup();
    const normalRender = render(
      <SessionTabs
        sessions={[{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'claude-code', state: 'idle', label: 'cd' }]}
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
      />,
    );
    const normalBar = normalRender.container.querySelector('.tab-bar')!;
    expect(normalBar.classList.contains('is-workspace-aggregate')).toBe(false);
    const normalTab = normalRender.container.querySelector<HTMLButtonElement>('[role="tab"]')!;
    expect(normalTab.querySelector('.tab-agg-main')).toBeNull();
    expect(normalTab.style.minWidth).toBe('');

    // CSS contract: .tab-server-badge must not shrink or clamp to 60px, aggregate tabs size via CSS Grid with 2–3px gap, and bulky drag handles are removed
    const css = readStylesheetWithImports(resolve(dirname(fileURLToPath(import.meta.url)), '../../src/styles.css'));
    expect(css).toMatch(/\.tab-server-badge\s*\{[^}]*max-width:\s*none;[^}]*flex-shrink:\s*0;/s);
    expect(css).toMatch(/\.tab-bar\.is-workspace-aggregate,\s*\.layout\s+\.tab-bar\.is-workspace-aggregate,\s*\.layout\.layout-mobile\s+\.tab-bar\.is-workspace-aggregate\s*\{\s*gap:\s*3px;/s);
    expect(css).toMatch(/html\[data-native-platform="android"\]\s+\.tab-bar\.is-workspace-aggregate\s*\{\s*gap:\s*3px;/s);
    expect(css).not.toContain('.tab-drag-handle');
    expect(css).not.toContain('.has-drag-handle');
    expect(css).toMatch(/\.tab-bar\.is-workspace-aggregate\s+\.tab\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*auto;[^}]*padding:\s*0;/s);
    expect(css).toMatch(/\.tab-bar\.is-workspace-aggregate\s+\.tab-top-left-badges\s*\{[^}]*position:\s*relative;[^}]*width:\s*max-content;/s);
    expect(css).toMatch(/\.layout\s+\.tab-bar\.is-workspace-aggregate\s+\.tab,\s*\.layout\.layout-mobile\s+\.tab-bar\.is-workspace-aggregate\s+\.tab\s*\{\s*padding:\s*0;/s);
  });
});
