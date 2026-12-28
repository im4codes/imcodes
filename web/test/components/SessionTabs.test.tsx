/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fileURLToPath } from 'node:url';
import { URL } from 'node:url';
import { h } from 'preact';
import { act, render, screen, fireEvent, cleanup } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>, opts?: Record<string, unknown>) => {
      if (key === 'session.unpin_to_stop') return 'Unpin tab first to stop';
      const template = typeof fallback === 'string' ? fallback : key.split('.').pop() ?? key;
      const values = typeof fallback === 'string' ? opts : fallback;
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(values?.[name] ?? `{{${name}}}`));
    },
  }),
}));

const getUserPrefMock = vi.fn().mockResolvedValue(null);
const saveUserPrefMock = vi.fn().mockResolvedValue(undefined);

vi.mock('../../src/api.js', () => ({
  getUserPref: (...args: unknown[]) => getUserPrefMock(...args),
  saveUserPref: (...args: unknown[]) => saveUserPrefMock(...args),
}));

import { SessionTabs } from '../../src/components/SessionTabs.js';
import type { SessionInfo } from '../../src/types.js';
import { setMobileSwipePreviewTab } from '../../src/mobile-swipe-tab-preview.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

const makeSessions = (overrides: Partial<SessionInfo>[] = []): SessionInfo[] =>
  overrides.map((o, i) => ({
    name: `session_w${i + 1}`,
    project: 'my-project',
    role: `w${i + 1}` as SessionInfo['role'],
    agentType: 'worker',
    state: 'idle',
    ...o,
  }));

// Default required props for SessionTabs
const defaultProps = {
  onNewSession: vi.fn(),
  onStopProject: vi.fn(),
  onRestartProject: vi.fn(),
  pinned: new Set<string>(),
  setPinnedArr: vi.fn(),
};

const readTabStyles = (): string => {
  const relPath = '../../src/styles.css';
  return readStylesheetWithImports(fileURLToPath(new URL(relPath, import.meta.url)));
};

function firePointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  init: MouseEventInit & { pointerId: number; pointerType: string },
) {
  const win = target.ownerDocument.defaultView ?? window;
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

describe('SessionTabs', () => {
  beforeEach(() => {
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockResolvedValue(undefined);
    // Ensure localStorage is available (jsdom may provide a broken stub)
    if (typeof globalThis.localStorage === 'undefined' || typeof globalThis.localStorage.setItem !== 'function') {
      const store: Record<string, string> = {};
      Object.defineProperty(globalThis, 'localStorage', {
        value: {
          getItem: (k: string) => store[k] ?? null,
          setItem: (k: string, v: string) => { store[k] = v; },
          removeItem: (k: string) => { delete store[k]; },
          clear: () => { for (const k of Object.keys(store)) delete store[k]; },
          get length() { return Object.keys(store).length; },
          key: (i: number) => Object.keys(store)[i] ?? null,
        },
        writable: true,
        configurable: true,
      });
    }
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders "No active sessions" when sessions array is empty and sessionsLoaded is true', () => {
    render(
      <SessionTabs sessions={[]} activeSession={null} onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
    );
    expect(screen.getByText('No active sessions')).toBeDefined();
  });

  it('renders a button for each session', () => {
    const sessions = makeSessions([{}, {}]);
    render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
    );
    const buttons = screen.getAllByRole('tab');
    expect(buttons).toHaveLength(2);
  });

  it('marks the active session button with aria-selected=true', () => {
    const sessions = makeSessions([{ name: 'session_w1' }, { name: 'session_w2' }]);
    render(
      <SessionTabs sessions={sessions} activeSession="session_w1" onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
    );
    const buttons = screen.getAllByRole('tab');
    expect(buttons[0].getAttribute('aria-selected')).toBe('true');
    expect(buttons[1].getAttribute('aria-selected')).toBe('false');
  });

  it('scrolls the active tab into view by mutating tab-bar scrollLeft only (no scrollIntoView)', async () => {
    // Regression for "怎么往左偏这么多" (image ce683be95d350b6cda6852eae74bb320.png):
    // the previous implementation called Element.scrollIntoView({ inline: 'center' })
    // which walks the entire ancestor scroll chain and dragged the chat layout
    // sideways on mobile. Now we only mutate this tab-bar's scrollLeft.
    const scrollIntoView = vi.fn();
    const previous = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      const sessions = makeSessions([{ name: 'session_w1' }, { name: 'session_w2' }, { name: 'session_w3' }]);
      const view = render(
        <SessionTabs sessions={sessions} activeSession="session_w1" onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
      );

      // Wait a frame so the requestAnimationFrame inside the effect runs.
      await new Promise((resolve) => setTimeout(resolve, 50));

      view.rerender(
        <SessionTabs sessions={sessions} activeSession="session_w3" onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
      );

      // Wait again for the rerender's rAF.
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The new implementation MUST NOT use scrollIntoView (which would scroll
      // every scrollable ancestor including .chat-main / document body).
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.scrollIntoView = previous;
    }
  });

  it('calls onSelect with the session name when a tab is clicked', () => {
    const onSelect = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1' }, { name: 'session_w2' }]);
    render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={onSelect} sessionsLoaded={true} {...defaultProps} />,
    );

    const buttons = screen.getAllByRole('tab');
    fireEvent.click(buttons[1]);

    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith('session_w2');
  });

  it('selects a pinned tab on mouse pointer-up even if the browser suppresses the click', () => {
    const onSelect = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1' }, { name: 'session_w2' }]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={onSelect}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['session_w2'])}
      />,
    );

    const pinnedTab = screen.getAllByRole('tab')[0];
    fireEvent.mouseDown(pinnedTab, {
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    fireEvent.mouseUp(pinnedTab, {
      button: 0,
      clientX: 25,
      clientY: 13,
    });

    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith('session_w2');
  });

  it('selects a pinned tab on touch pointer-up even if Android suppresses the click', () => {
    const onSelect = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1' }, { name: 'session_w2' }, { name: 'session_w3' }]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={onSelect}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['session_w2'])}
      />,
    );

    const pinnedTab = screen.getAllByRole('tab')[0];
    firePointer(pinnedTab, 'pointerdown', {
      pointerId: 11,
      pointerType: 'touch',
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    firePointer(pinnedTab, 'pointerup', {
      pointerId: 11,
      pointerType: 'touch',
      button: 0,
      clientX: 25,
      clientY: 13,
    });

    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith('session_w2');
  });

  it('does not double-select when a touch tap emits full compatibility mouse events (mousedown/mouseup/click)', () => {
    const onSelect = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1' }, { name: 'session_w2' }]);
    render(
      <SessionTabs sessions={sessions} activeSession="session_w1" onSelect={onSelect} sessionsLoaded={true} {...defaultProps} />,
    );

    const tab = screen.getAllByRole('tab')[1];
    firePointer(tab, 'pointerdown', {
      pointerId: 12,
      pointerType: 'touch',
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    firePointer(tab, 'pointerup', {
      pointerId: 12,
      pointerType: 'touch',
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    fireEvent.mouseDown(tab, { button: 0, clientX: 24, clientY: 12 });
    fireEvent.mouseUp(tab, { button: 0, clientX: 24, clientY: 12 });
    fireEvent.click(tab);

    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith('session_w2');
  });

  it('does not activate the touch pointer-up fallback after a scroll-sized move', () => {
    const onSelect = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1' }]);
    render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={onSelect} sessionsLoaded={true} {...defaultProps} />,
    );

    const tab = screen.getByRole('tab');
    firePointer(tab, 'pointerdown', {
      pointerId: 13,
      pointerType: 'touch',
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    firePointer(tab, 'pointermove', {
      pointerId: 13,
      pointerType: 'touch',
      button: 0,
      clientX: 46,
      clientY: 12,
    });
    firePointer(tab, 'pointerup', {
      pointerId: 13,
      pointerType: 'touch',
      button: 0,
      clientX: 46,
      clientY: 12,
    });

    expect(onSelect).not.toHaveBeenCalled();
  });

  it('does not double-select when the normal mouse click follows pointer-up activation', () => {
    const onSelect = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1' }]);
    render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={onSelect} sessionsLoaded={true} {...defaultProps} />,
    );

    const tab = screen.getByRole('tab');
    fireEvent.mouseDown(tab, {
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    fireEvent.mouseUp(tab, {
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    fireEvent.click(tab);

    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith('session_w1');
  });

  it('does not activate from the mouse pointer fallback after a drag-sized move', () => {
    const onSelect = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1' }]);
    render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={onSelect} sessionsLoaded={true} {...defaultProps} />,
    );

    const tab = screen.getByRole('tab');
    fireEvent.mouseDown(tab, {
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    fireEvent.mouseMove(tab, {
      button: 0,
      clientX: 40,
      clientY: 12,
    });
    fireEvent.mouseUp(tab, {
      button: 0,
      clientX: 40,
      clientY: 12,
    });

    expect(onSelect).not.toHaveBeenCalled();
  });

  it('opens the tab context menu from a touch long-press without selecting the tab', () => {
    vi.useFakeTimers();
    const onSelect = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1' }]);
    render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={onSelect} sessionsLoaded={true} {...defaultProps} />,
    );

    const tab = screen.getByRole('tab');
    firePointer(tab, 'pointerdown', {
      pointerId: 7,
      pointerType: 'touch',
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    act(() => {
      vi.advanceTimersByTime(520);
    });

    expect(screen.getByRole('button', { name: 'Pin' })).toBeDefined();

    firePointer(tab, 'pointerup', {
      pointerId: 7,
      pointerType: 'touch',
      button: 0,
      clientX: 24,
      clientY: 12,
    });
    fireEvent.click(tab);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps normal-mode touch long-press context menu open on slide without reordering or intercepting touchmove', () => {
    vi.useFakeTimers();
    try {
      const setTabOrder = vi.fn();
      const sessions = makeSessions([
        { name: 'session_w1' },
        { name: 'session_w2' },
        { name: 'session_w3' },
      ]);
      const { container } = render(
        <SessionTabs
          sessions={sessions}
          activeSession="session_w1"
          onSelect={vi.fn()}
          sessionsLoaded={true}
          tabOrder={['session_w1', 'session_w2', 'session_w3']}
          setTabOrder={setTabOrder}
          tabOrderHydrated
          {...defaultProps}
        />,
      );

      const wraps = Array.from(container.querySelectorAll<HTMLElement>('.tab-wrap'));
      vi.spyOn(wraps[0]!, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 100, width: 100, top: 0, bottom: 34, height: 34, x: 0, y: 0, toJSON: () => {} });
      vi.spyOn(wraps[1]!, 'getBoundingClientRect').mockReturnValue({ left: 104, right: 204, width: 100, top: 0, bottom: 34, height: 34, x: 104, y: 0, toJSON: () => {} });
      vi.spyOn(wraps[2]!, 'getBoundingClientRect').mockReturnValue({ left: 208, right: 308, width: 100, top: 0, bottom: 34, height: 34, x: 208, y: 0, toJSON: () => {} });

      setTabOrder.mockClear();
      const tabs = screen.getAllByRole('tab');
      firePointer(tabs[2]!, 'pointerdown', {
        pointerId: 17,
        pointerType: 'touch',
        button: 0,
        clientX: 250,
        clientY: 16,
      });
      act(() => {
        vi.advanceTimersByTime(620);
      });

      expect(screen.getByRole('button', { name: 'Pin' })).toBeDefined();

      const touchMoveEv = new Event('touchmove', { bubbles: true, cancelable: true });
      window.dispatchEvent(touchMoveEv);
      expect(touchMoveEv.defaultPrevented).toBe(false);

      for (const [evType, clientX] of [['pointermove', 20], ['pointerup', 20]] as const) {
        const ev = new window.MouseEvent(evType, {
          bubbles: true,
          cancelable: true,
          composed: true,
          button: 0,
          clientX,
          clientY: 16,
        });
        Object.defineProperties(ev, {
          pointerId: { value: 17, configurable: true },
          pointerType: { value: 'touch', configurable: true },
        });
        act(() => {
          window.dispatchEvent(ev);
        });
      }

      expect(setTabOrder).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Pin' })).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('triggers medium haptic once on touch long-press and not on mouse, short tap, or move-cancel', () => {
    vi.useFakeTimers();
    const vibrate = vi.fn(() => true);
    const originalVibrateDesc = Object.getOwnPropertyDescriptor(navigator, 'vibrate');
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });

    try {
      const sessions = makeSessions([{ name: 'session_w1' }]);
      render(
        <SessionTabs sessions={sessions} activeSession={null} onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
      );
      const tab = screen.getByRole('tab');

      // Mouse pointerdown does not trigger long-press haptic
      firePointer(tab, 'pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 24, clientY: 12 });
      act(() => { vi.advanceTimersByTime(600); });
      firePointer(tab, 'pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 24, clientY: 12 });
      expect(vibrate).not.toHaveBeenCalled();

      // Touch short tap does not vibrate
      firePointer(tab, 'pointerdown', { pointerId: 2, pointerType: 'touch', button: 0, clientX: 24, clientY: 12 });
      act(() => { vi.advanceTimersByTime(100); });
      firePointer(tab, 'pointerup', { pointerId: 2, pointerType: 'touch', button: 0, clientX: 24, clientY: 12 });
      act(() => { vi.advanceTimersByTime(500); });
      expect(vibrate).not.toHaveBeenCalled();

      // Touch move-cancel does not vibrate
      firePointer(tab, 'pointerdown', { pointerId: 3, pointerType: 'touch', button: 0, clientX: 24, clientY: 12 });
      firePointer(tab, 'pointermove', { pointerId: 3, pointerType: 'touch', clientX: 50, clientY: 12 });
      act(() => { vi.advanceTimersByTime(600); });
      firePointer(tab, 'pointerup', { pointerId: 3, pointerType: 'touch', button: 0, clientX: 50, clientY: 12 });
      expect(vibrate).not.toHaveBeenCalled();

      // Touch long-press triggers medium (20ms) once; pointerup does not repeat
      firePointer(tab, 'pointerdown', { pointerId: 4, pointerType: 'touch', button: 0, clientX: 24, clientY: 12 });
      act(() => { vi.advanceTimersByTime(520); });
      expect(screen.getByRole('button', { name: 'Pin' })).toBeDefined();
      expect(vibrate).toHaveBeenCalledTimes(1);
      expect(vibrate).toHaveBeenCalledWith(20);
      firePointer(tab, 'pointerup', { pointerId: 4, pointerType: 'touch', button: 0, clientX: 24, clientY: 12 });
      expect(vibrate).toHaveBeenCalledTimes(1);
    } finally {
      if (originalVibrateDesc) Object.defineProperty(navigator, 'vibrate', originalVibrateDesc);
      else delete (navigator as unknown as Record<string, unknown>).vibrate;
    }
  });

  it('renders brain tab with brain class and project name', () => {
    const sessions: SessionInfo[] = [{
      name: 'session_brain',
      project: 'my-project',
      role: 'brain',
      agentType: 'brain',
      state: 'running',
    }];
    render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
    );
    const button = screen.getByRole('tab');
    expect(button.className).toContain('brain');
    expect(button.textContent).toContain('my-project');
  });

  it('applies busy class for running session state', () => {
    const sessions = makeSessions([{ name: 'session_w1', state: 'running' }]);
    render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
    );
    const button = screen.getByRole('tab');
    expect(button.className).toContain('busy');
  });

  it('shows sdk family badges for claude and codex tabs', () => {
    const sessions = makeSessions([
      { name: 'sdk-cc', role: 'brain', project: 'sdk-proj', agentType: 'claude-code-sdk', state: 'idle', label: 'claude-code-sdk1' },
      { name: 'sdk-cx', role: 'w1', project: 'sdk-proj', agentType: 'codex-sdk', state: 'idle', label: 'codex-sdk2' },
    ]);

    const view = render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
    );

    const badges = [...view.container.querySelectorAll('.agent-badge')].map((el) => el.textContent);
    expect(badges).toEqual(['cc', 'cx']);
    expect(screen.getByText('CC1')).toBeDefined();
    expect(screen.getByText('Cx2')).toBeDefined();
  });

  it('renders tab bar with role=tablist', () => {
    const sessions = makeSessions([{}]);
    render(
      <SessionTabs sessions={sessions} activeSession={null} onSelect={vi.fn()} sessionsLoaded={true} {...defaultProps} />,
    );
    expect(screen.getByRole('tablist')).toBeDefined();
  });

  it('renders .tab-context-menu and .ask-dialog-overlay outside .tab-bar so contain never clips fixed overlays', () => {
    const sessions = makeSessions([{ name: 'session_w1', project: 'proj-1' }]);
    const { container } = render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    const tabBar = container.querySelector('.tab-bar');
    expect(tabBar).toBeTruthy();

    fireEvent.contextMenu(screen.getByRole('tab'), { clientX: 80, clientY: 20 });
    const menu = container.querySelector('.tab-context-menu');
    expect(menu).toBeTruthy();
    expect(tabBar!.contains(menu)).toBe(false);

    // Open the stop confirmation modal and confirm it also lives outside .tab-bar
    fireEvent.click(screen.getByRole('button', { name: /^Stop$/ }));
    const overlay = container.querySelector('.ask-dialog-overlay');
    expect(overlay).toBeTruthy();
    expect(tabBar!.contains(overlay)).toBe(false);
  });

  it('does not replay a stale idle alert when a running tab becomes inactive', () => {
    const sessions = makeSessions([
      { name: 'session_running', label: 'Running', state: 'running' },
      { name: 'session_other', label: 'Other', state: 'idle' },
    ]);
    const idleAlerts = new Set(['session_running']);
    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="session_running"
        idleAlerts={idleAlerts}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );

    const runningTab = screen.getByRole('tab', { name: /running/i });
    expect(runningTab.classList.contains('alert')).toBe(false);

    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="session_other"
        idleAlerts={idleAlerts}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    expect(screen.getByRole('tab', { name: /running/i }).classList.contains('alert')).toBe(false);
  });

  it('keeps a fresh completion alert visible while the session is idle', () => {
    const sessions = makeSessions([{ name: 'session_idle', label: 'Idle', state: 'idle' }]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        idleAlerts={new Set(['session_idle'])}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );

    expect(screen.getByRole('tab', { name: /idle/i }).classList.contains('alert')).toBe(true);
  });

  it('does not replay tab-alert when switching away from an already-stopped active tab while keeping background alerts intact', () => {
    const onAlertDismiss = vi.fn();
    const sessions = makeSessions([
      { name: 'session_a', label: 'Alpha', state: 'idle' },
      { name: 'session_b', label: 'Beta', state: 'idle' },
      { name: 'session_c', label: 'Gamma', state: 'idle' },
    ]);
    // Both active session_a and background session_c are in idleAlerts initially.
    const idleAlerts = new Set(['session_a', 'session_c']);
    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="session_a"
        idleAlerts={idleAlerts}
        onAlertDismiss={onAlertDismiss}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );

    expect(screen.getByRole('tab', { name: /alpha/i }).classList.contains('alert')).toBe(true);
    expect(screen.getByRole('tab', { name: /gamma/i }).classList.contains('alert')).toBe(true);

    // Switching from already-idle active session_a to session_b — even if the parent
    // has not updated the idleAlerts Set prop yet — must immediately clear .alert on
    // session_a (preventing `.tab.alert.active` -> `.tab.alert` replay) and dismiss it,
    // while unviewed background session_c keeps alerting.
    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="session_b"
        idleAlerts={idleAlerts}
        onAlertDismiss={onAlertDismiss}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );

    expect(screen.getByRole('tab', { name: /alpha/i }).classList.contains('alert')).toBe(false);
    expect(screen.getByRole('tab', { name: /gamma/i }).classList.contains('alert')).toBe(true);
    expect(onAlertDismiss).toHaveBeenCalledWith('session_a');

    // Once session_a runs again and completes later in the background, it alerts normally.
    const runningA = makeSessions([
      { name: 'session_a', label: 'Alpha', state: 'running' },
      { name: 'session_b', label: 'Beta', state: 'idle' },
      { name: 'session_c', label: 'Gamma', state: 'idle' },
    ]);
    view.rerender(
      <SessionTabs
        sessions={runningA}
        activeSession="session_b"
        idleAlerts={new Set(['session_c'])}
        onAlertDismiss={onAlertDismiss}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="session_b"
        idleAlerts={new Set(['session_a', 'session_c'])}
        onAlertDismiss={onAlertDismiss}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    expect(screen.getByRole('tab', { name: /alpha/i }).classList.contains('alert')).toBe(true);

    // Clicking background alerting tab Gamma clears its alert immediately.
    const onSelect = vi.fn();
    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="session_b"
        idleAlerts={new Set(['session_c'])}
        onAlertDismiss={onAlertDismiss}
        onSelect={onSelect}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: /gamma/i }));
    expect(onSelect).toHaveBeenCalledWith('session_c');
    expect(onAlertDismiss).toHaveBeenCalledWith('session_c');
  });

  it('persists a pinned tab drag immediately and restores the order after remount', async () => {
    localStorage.removeItem('rcc_sync_tab_order');
    const sessions = makeSessions([
      { name: 'session_alpha', label: 'Alpha' },
      { name: 'session_beta', label: 'Beta' },
      { name: 'session_gamma', label: 'Gamma' },
    ]);
    const pinned = new Set(sessions.map((session) => session.name));

    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={pinned}
      />,
    );

    const wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.dragStart(wrappers[2]);
    fireEvent.dragOver(wrappers[0]);
    fireEvent.drop(wrappers[0]);
    fireEvent.dragEnd(wrappers[2]);

    const labels = () => screen.getAllByRole('tab').map((tab) => (
      ['Alpha', 'Beta', 'Gamma'].find((label) => tab.textContent?.includes(label))
    ));
    expect(labels()).toEqual(['Gamma', 'Alpha', 'Beta']);

    const stored = JSON.parse(localStorage.getItem('rcc_sync_tab_order') ?? 'null') as { v: string[]; t: number };
    expect(stored.v).toEqual(['session_gamma', 'session_alpha', 'session_beta']);
    // No timer advance is needed: discrete tab order writes start immediately.
    expect(saveUserPrefMock).toHaveBeenCalledWith('tab_order', JSON.stringify(stored), { signal: expect.any(AbortSignal) });

    view.unmount();
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={pinned}
      />,
    );
    expect(labels()).toEqual(['Gamma', 'Alpha', 'Beta']);
  });

  it('requires three confirmations before stopping from the tab context dialog', () => {
    const onStopProject = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1', project: 'proj-1' }]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        onStopProject={onStopProject}
      />,
    );

    const tab = screen.getByRole('tab');
    fireEvent.contextMenu(tab);
    fireEvent.click(screen.getByRole('button', { name: /^Stop$/ }));

    const stopBtn = () => screen.getByRole('button', { name: /stop session|confirm stop|really stop/i });

    fireEvent.click(stopBtn());
    expect(onStopProject).not.toHaveBeenCalled();
    expect(screen.getByText('Confirm stop?')).toBeDefined();

    fireEvent.click(stopBtn());
    expect(onStopProject).not.toHaveBeenCalled();
    expect(screen.getByText('⚠ REALLY stop proj-1?')).toBeDefined();

    fireEvent.click(stopBtn());
    expect(onStopProject).toHaveBeenCalledOnce();
    expect(onStopProject).toHaveBeenCalledWith('proj-1');
  });

  it('removes whole-project stop from a concrete shared-session surface', () => {
    const sessions = makeSessions([{ name: 'session_w1', project: 'proj-1' }]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        canStopProject={false}
      />,
    );

    fireEvent.contextMenu(screen.getByRole('tab'));
    expect(screen.queryByRole('button', { name: /^Stop$/ })).toBeNull();
  });

  it('uses typed icons and plain labels in the tab context menu', () => {
    const sessions = makeSessions([
      { name: 'deck_proj_brain', project: 'proj-1', role: 'brain', agentType: 'codex-sdk', userCreated: true },
    ]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        onOpenSessionSettings={vi.fn()}
        onCloneSession={vi.fn()}
        {...defaultProps}
      />,
    );

    fireEvent.contextMenu(screen.getByRole('tab'));
    const menu = document.querySelector('.tab-context-menu') as HTMLElement;
    expect(menu).toBeTruthy();

    const expected: Array<[string, string]> = [
      ['Pin', 'session-action-menu-icon-pin'],
      ['Restart', 'session-action-menu-icon-restart'],
      ['Start fresh', 'session-action-menu-icon-new'],
      ['Rename', 'session-action-menu-icon-rename'],
      ['Settings', 'session-action-menu-icon-settings'],
      ['Copy session', 'session-action-menu-icon-clone'],
      ['Stop', 'session-action-menu-icon-stop'],
    ];

    for (const [label, iconClass] of expected) {
      const button = screen.getByRole('button', { name: label });
      expect(button.closest('.tab-context-menu')).toBe(menu);
      expect(button.querySelector(`.${iconClass}`)).toBeTruthy();
    }
  });

  it('shows the same unpin-first stop guard in the tab context menu', () => {
    const onStopProject = vi.fn();
    const sessions = makeSessions([{ name: 'session_w1', project: 'proj-1' }]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['session_w1'])}
        onStopProject={onStopProject}
      />,
    );

    fireEvent.contextMenu(screen.getByRole('tab'));
    const stopButton = screen.getByRole('button', { name: /unpin tab first to stop/i });
    expect((stopButton as HTMLButtonElement).disabled).toBe(true);
    expect(stopButton.querySelector('.session-action-menu-icon-unpin')).toBeTruthy();
    fireEvent.click(stopButton);
    expect(onStopProject).not.toHaveBeenCalled();
  });

  it('opens session settings from the tab context menu', () => {
    const onOpenSessionSettings = vi.fn();
    const sessions = makeSessions([{ name: 'deck_proj_brain', project: 'proj-1', role: 'brain', agentType: 'codex-sdk' }]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        onOpenSessionSettings={onOpenSessionSettings}
        {...defaultProps}
      />,
    );

    fireEvent.contextMenu(screen.getByRole('tab'));
    fireEvent.click(screen.getByRole('button', { name: /settings/i }));

    expect(onOpenSessionSettings).toHaveBeenCalledOnce();
    expect(onOpenSessionSettings).toHaveBeenCalledWith(sessions[0]);
  });

  it('opens clone session action from the tab context menu for main brain sessions only', () => {
    const onCloneSession = vi.fn();
    const sessions = makeSessions([
      { name: 'deck_proj_brain', project: 'proj-1', role: 'brain', agentType: 'codex-sdk', userCreated: true },
      { name: 'deck_proj_w1', project: 'proj-1', role: 'w1', agentType: 'codex-sdk', userCreated: true },
    ]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        onCloneSession={onCloneSession}
        {...defaultProps}
      />,
    );

    const [brainTab, workerTab] = screen.getAllByRole('tab');

    fireEvent.contextMenu(workerTab);
    expect(screen.queryByRole('button', { name: /copy session/i })).toBeNull();
    fireEvent.mouseDown(document.body);

    fireEvent.contextMenu(brainTab);
    fireEvent.click(screen.getByRole('button', { name: /copy session/i }));

    expect(onCloneSession).toHaveBeenCalledOnce();
    expect(onCloneSession).toHaveBeenCalledWith(sessions[0]);
  });

  it('uses the current label as the rename input value and commits a label update', () => {
    const onRenameSession = vi.fn();
    const sessions: SessionInfo[] = [{
      name: 'deck_proj_brain',
      project: 'my-project',
      role: 'brain',
      agentType: 'brain',
      state: 'idle',
      label: 'Main Label',
    }];

    render(
      <SessionTabs
        sessions={sessions}
        activeSession="deck_proj_brain"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        renameRequest="deck_proj_brain"
        onRenameHandled={vi.fn()}
        onRenameSession={onRenameSession}
        {...defaultProps}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('Main Label');

    fireEvent.input(input, { target: { value: 'Readable Main' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onRenameSession).toHaveBeenCalledWith('deck_proj_brain', 'Readable Main');
  });

  it('allows clearing the label so the session falls back to the project name', () => {
    const onRenameSession = vi.fn();
    const sessions: SessionInfo[] = [{
      name: 'deck_proj_brain',
      project: 'my-project',
      role: 'brain',
      agentType: 'brain',
      state: 'idle',
      label: 'Main Label',
    }];

    render(
      <SessionTabs
        sessions={sessions}
        activeSession="deck_proj_brain"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        renameRequest="deck_proj_brain"
        onRenameHandled={vi.fn()}
        onRenameSession={onRenameSession}
        {...defaultProps}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.input(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onRenameSession).toHaveBeenCalledWith('deck_proj_brain', null);
  });

  it('never overwrites tab_order before sessionsLoaded and tabOrderHydrated, or when sessions is empty', async () => {
    const existing = { v: ['srv2_a', 'srv1_b'], t: 500 };
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify(existing));

    let resolveRemote!: (val: string | null) => void;
    getUserPrefMock.mockImplementationOnce(() => new Promise<string | null>((res) => {
      resolveRemote = res;
    }));

    const sessions = makeSessions([{ name: 'srv1_a', label: 'A' }]);
    const view = render(
      <SessionTabs
        sessions={[]}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={false}
        {...defaultProps}
      />,
    );
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!)).toEqual(existing);

    // Dashboard / loaded-but-empty must not clear other servers' tab_order
    view.rerender(
      <SessionTabs
        sessions={[]}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!)).toEqual(existing);

    // Sessions loaded, but tab_order still waiting for remote hydration
    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!)).toEqual(existing);

    // Once remote preference finishes hydrating, missing local session is appended WITHOUT wiping existing names
    await act(async () => {
      resolveRemote(JSON.stringify(existing));
      await Promise.resolve();
    });
    const stored = JSON.parse(localStorage.getItem('rcc_sync_tab_order')!) as { v: string[]; t: number };
    expect(stored.v).toEqual(['srv2_a', 'srv1_b', 'srv1_a']);
  });

  it('does not ping-pong or wipe non-overlapping/partially overlapping sessions across storage events', async () => {
    const initial = { v: ['srv1_alpha', 'srv1_beta', 'srv2_gamma'], t: 100 };
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify(initial));
    getUserPrefMock.mockResolvedValue(JSON.stringify(initial));

    const server1Sessions = makeSessions([
      { name: 'srv1_alpha', label: 'S1 Alpha' },
      { name: 'srv1_beta', label: 'S1 Beta' },
    ]);

    const view = render(
      <SessionTabs
        sessions={server1Sessions}
        activeSession={null}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    saveUserPrefMock.mockClear();

    // Non-overlapping / partially overlapping update from another server tab arrives via storage event
    const fromOtherTab = { v: ['srv2_delta', 'srv2_gamma', 'srv1_alpha', 'srv1_beta'], t: 200 };
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify(fromOtherTab));
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'rcc_sync_tab_order',
        newValue: JSON.stringify(fromOtherTab),
      }));
    });
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v).toEqual(fromOtherTab.v);

    // Drag in Server 1 preserves Server 2 entries in their exact slots alongside reordered Server 1 tabs
    const wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.dragStart(wrappers[1]);
    fireEvent.dragOver(wrappers[0]);
    fireEvent.drop(wrappers[0]);
    fireEvent.dragEnd(wrappers[1]);

    const afterDrop = JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v as string[];
    expect(afterDrop).toEqual(['srv2_delta', 'srv2_gamma', 'srv1_beta', 'srv1_alpha']);
  });

  it('surgically moves only the dragged tab in interleaved pinned/unpinned/other-server order and keeps pin/unpin immutable', async () => {
    const initial = { v: ['hidden_srv2', 'u1', 'p1', 'u2', 'p2'], t: 100 };
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify(initial));
    getUserPrefMock.mockResolvedValue(JSON.stringify(initial));

    const sessions = makeSessions([
      { name: 'u1', label: 'U1' },
      { name: 'p1', label: 'P1' },
      { name: 'u2', label: 'U2' },
      { name: 'p2', label: 'P2' },
    ]);

    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="p1"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['p1', 'p2'])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    saveUserPrefMock.mockClear();

    const getVisibleNames = () => screen.getAllByRole('tab').map((tab) => (
      ['P1', 'P2', 'U1', 'U2'].find((lbl) => tab.textContent?.includes(lbl))
    ));
    // Displayed order is pinned-first [P1, P2], then unpinned [U1, U2]
    expect(getVisibleNames()).toEqual(['P1', 'P2', 'U1', 'U2']);

    // 1) Drag unpinned U2 (idx=3) before U1 (idx=2): hidden_srv2, P1, P2 must keep their exact slots in tab_order!
    let wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.dragStart(wrappers[3]);
    fireEvent.dragOver(wrappers[2]);
    fireEvent.drop(wrappers[2]);
    fireEvent.dragEnd(wrappers[3]);
    expect(getVisibleNames()).toEqual(['P1', 'P2', 'U2', 'U1']);
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v).toEqual([
      'hidden_srv2',
      'u2',
      'u1',
      'p1',
      'p2',
    ]);

    // 2) Drag pinned P2 (idx=1) before P1 (idx=0): hidden_srv2, U2, U1 must keep their exact slots in tab_order!
    wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.dragStart(wrappers[1]);
    fireEvent.dragOver(wrappers[0]);
    fireEvent.drop(wrappers[0]);
    fireEvent.dragEnd(wrappers[1]);
    expect(getVisibleNames()).toEqual(['P2', 'P1', 'U2', 'U1']);
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v).toEqual([
      'hidden_srv2',
      'u2',
      'u1',
      'p2',
      'p1',
    ]);

    // 3) Cross-group drag (unpinned U1 onto pinned P2) must be rejected without touching tab_order
    saveUserPrefMock.mockClear();
    const rawBeforeCrossGroup = localStorage.getItem('rcc_sync_tab_order');
    wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.dragStart(wrappers[3]);
    fireEvent.dragOver(wrappers[0]);
    fireEvent.drop(wrappers[0]);
    fireEvent.dragEnd(wrappers[3]);
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('rcc_sync_tab_order')).toBe(rawBeforeCrossGroup);

    // 4) Pinning / unpinning tabs later leaves saved drag bytes completely unchanged
    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="p1"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['p1', 'p2', 'u1'])}
      />,
    );
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('rcc_sync_tab_order')).toBe(rawBeforeCrossGroup);

    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="p1"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set()}
      />,
    );
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('rcc_sync_tab_order')).toBe(rawBeforeCrossGroup);
    // Once unpinned, saved order reflects exact uncorrupted drag order [u2, u1, p2, p1]
    expect(getVisibleNames()).toEqual(['U2', 'U1', 'P2', 'P1']);
  });

  it('safely handles storage updates mid-drag and treats stale/removed drag indices as no-ops', async () => {
    const initial = { v: ['s1', 's2', 's3'], t: 100 };
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify(initial));
    getUserPrefMock.mockResolvedValue(JSON.stringify(initial));

    const sessions = makeSessions([
      { name: 's1', label: 'S1' },
      { name: 's2', label: 'S2' },
      { name: 's3', label: 'S3' },
    ]);

    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="s1"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    saveUserPrefMock.mockClear();

    // Start dragging S3 (idx=2)
    let wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.dragStart(wrappers[2]);

    // Another window prepends hidden_other via storage before drop
    const remoteUpdate = { v: ['hidden_other', 's1', 's2', 's3'], t: 200 };
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify(remoteUpdate));
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'rcc_sync_tab_order',
        newValue: JSON.stringify(remoteUpdate),
      }));
    });

    // Drop onto S1 (idx=0): S3 moves before S1 while preserving hidden_other at slot 0
    wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.drop(wrappers[0]);
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v).toEqual([
      'hidden_other',
      's3',
      's1',
      's2',
    ]);

    // Start dragging S3 (now idx=0), then session list shrinks removing S3 before drop -> safe no-op
    saveUserPrefMock.mockClear();
    const rawBeforeRemoved = localStorage.getItem('rcc_sync_tab_order');
    wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.dragStart(wrappers[0]);
    view.rerender(
      <SessionTabs
        sessions={sessions.slice(0, 2)}
        activeSession="s1"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.drop(wrappers[0]);
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('rcc_sync_tab_order')).toBe(rawBeforeRemoved);
  });

  it('keeps dragged order of two pinned tabs fixed and moves unpinned tab without oscillating', async () => {
    localStorage.removeItem('rcc_sync_tab_order');
    const sessions = makeSessions([
      { name: 'ag_aip', label: 'ag aip' },
      { name: 'ag_cd', label: 'ag cd' },
      { name: 'ag_worker', label: 'ag worker' },
    ]);
    getUserPrefMock.mockResolvedValue(null);

    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="ag_aip"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['ag_aip', 'ag_cd'])}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const getOrder = () => screen.getAllByRole('tab').map((tab) => (
      ['ag aip', 'ag cd', 'ag worker'].find((lbl) => tab.textContent?.includes(lbl))
    ));
    expect(getOrder()).toEqual(['ag aip', 'ag cd', 'ag worker']);

    // Drag second pinned tab ("ag cd") before first pinned tab ("ag aip")
    const wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.dragStart(wrappers[1]);
    fireEvent.dragOver(wrappers[0]);
    fireEvent.drop(wrappers[0]);
    fireEvent.dragEnd(wrappers[1]);
    expect(getOrder()).toEqual(['ag cd', 'ag aip', 'ag worker']);
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v).toEqual(['ag_cd', 'ag_aip', 'ag_worker']);

    saveUserPrefMock.mockClear();

    // Unrelated session activity re-renders must NOT swap pinned tabs or rewrite tab_order
    const updatedSessions = makeSessions([
      { name: 'ag_aip', label: 'ag aip', state: 'running' },
      { name: 'ag_cd', label: 'ag cd', state: 'idle' },
      { name: 'ag_worker', label: 'ag worker', state: 'idle' },
    ]);
    view.rerender(
      <SessionTabs
        sessions={updatedSessions}
        activeSession="ag_aip"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['ag_aip', 'ag_cd'])}
      />,
    );
    expect(getOrder()).toEqual(['ag cd', 'ag aip', 'ag worker']);
    expect(saveUserPrefMock).not.toHaveBeenCalled();

    // Unpin "ag cd" while keeping "ag aip" pinned: "ag cd" moves cleanly to unpinned before "ag_worker" without oscillating
    view.rerender(
      <SessionTabs
        sessions={updatedSessions}
        activeSession="ag_aip"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['ag_aip'])}
      />,
    );
    expect(getOrder()).toEqual(['ag aip', 'ag cd', 'ag worker']);
    expect(saveUserPrefMock).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v).toEqual(['ag_cd', 'ag_aip', 'ag_worker']);
  });

  it('adds .incognito class on incognito tabs in both active and inactive states', () => {
    const sessions = makeSessions([
      { name: 'deck_priv_brain', label: 'priv', role: 'brain', agentType: 'claude-code-sdk', incognito: true },
      { name: 'deck_norm_brain', label: 'norm', role: 'brain', agentType: 'claude-code-sdk', incognito: false },
    ]);
    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="deck_priv_brain"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    const tabs = [...view.container.querySelectorAll('.tab')];
    expect(tabs[0]?.classList.contains('incognito')).toBe(true);
    expect(tabs[0]?.classList.contains('active')).toBe(true);
    expect(tabs[1]?.classList.contains('incognito')).toBe(false);
  });

  it('renders top-left corner sequence numbers matching visual tab order without increasing tab height or width', () => {
    const cssText = readTabStyles();

    // Inject tab CSS rules directly into the document to assert real box/positioning properties.
    const tabRule = cssText.match(/\.tab\s*\{[^}]+\}/)?.[0] ?? '';
    const topLeftRule = cssText.match(/\.tab-top-left-badges\s*\{[^}]+\}/)?.[0] ?? '';
    const seqRule = cssText.match(/\.session-tab-seq\s*\{[^}]+\}/)?.[0] ?? '';
    const barRule = cssText.match(/\.tab-bar\s*\{[^}]+\}/)?.[0] ?? '';
    const androidSubSeqRule = cssText.match(/html\[data-native-platform="android"\]\s*\.subsession-card-seq\s*\{[^}]+\}/)?.[0] ?? '';
    const androidTabSeqRule = cssText.match(/html\[data-native-platform="android"\]\s*\.session-tab-seq\s*\{[^}]+\}/)?.[0] ?? '';
    expect(tabRule).toContain('overflow: visible');
    expect(tabRule).toContain('position: relative');
    expect(topLeftRule).toContain('position: absolute');
    expect(topLeftRule).toContain('top: -3px');
    expect(topLeftRule).toContain('left: 0');
    expect(topLeftRule).toContain('display: inline-flex');
    expect(topLeftRule).toContain('pointer-events: none');
    expect(topLeftRule).toContain('z-index: 3');
    expect(seqRule).toContain('font-size: 9px');
    expect(seqRule).toContain('font-weight: 700');
    expect(seqRule).not.toContain('position: absolute');
    // Android keeps legacy .subsession-card-seq padding untouched while sizing .session-tab-seq cleanly
    expect(androidSubSeqRule).not.toContain('padding');
    expect(androidTabSeqRule).toContain('font-size: 8px');
    // .tab-bar has top/left padding sufficient so top: -3px / left: 0 corner badge is never clipped
    expect(barRule).toMatch(/padding:\s*4px\s+8px\s+0/);

    const sessions = makeSessions([
      { name: 'sess_a', label: 'Alpha', role: 'brain', agentType: 'claude-code-sdk' },
      { name: 'sess_b', label: 'Beta', role: 'w1', agentType: 'codex-sdk' },
      { name: 'sess_c', label: 'Gamma', role: 'w2', agentType: 'gemini-cli' },
    ]);
    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_a"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['sess_c'])}
      />,
    );

    // Pinned tab sess_c moves first visually -> gets corner badge 1, sess_a -> 2, sess_b -> 3
    const renderedTabs = screen.getAllByRole('tab');
    expect(renderedTabs.map((btn) => btn.querySelector('.session-tab-seq')?.textContent)).toEqual(['1', '2', '3']);
    expect(screen.getByTestId('session-tab-seq-sess_c').textContent).toBe('1');
    expect(screen.getByTestId('session-tab-seq-sess_a').textContent).toBe('2');
    expect(screen.getByTestId('session-tab-seq-sess_b').textContent).toBe('3');

    // Drag sess_b before sess_a -> corner badges immediately renumber to match new visual order
    const wrappers = [...view.container.querySelectorAll('.tab-wrap')];
    fireEvent.dragStart(wrappers[2]);
    fireEvent.dragOver(wrappers[1]);
    fireEvent.drop(wrappers[1]);
    fireEvent.dragEnd(wrappers[2]);
    expect(screen.getByTestId('session-tab-seq-sess_c').textContent).toBe('1');
    expect(screen.getByTestId('session-tab-seq-sess_b').textContent).toBe('2');
    expect(screen.getByTestId('session-tab-seq-sess_a').textContent).toBe('3');
  });

  it('positions .tab-pin at bottom-left corner and .tab-top-left-badges at top-left corner out-of-flow without altering SessionTree badge', () => {
    const cssText = readTabStyles();

    // 1. Assert CSS rules for out-of-flow corner positioning
    const pinRule = cssText.match(/(?:^|\n)\.tab-pin\s*\{[^}]+\}/)?.[0] ?? '';
    const topLeftBadgesRule = cssText.match(/\.tab-top-left-badges\s*\{[^}]+\}/)?.[0] ?? '';
    const tabAgentBadgeRule = cssText.match(/\.tab-top-left-badges\s+\.agent-badge\s*\{[^}]+\}/)?.[0] ?? '';
    const baseAgentBadgeRule = cssText.match(/(?:^|\n)\.agent-badge\s*\{[^}]+\}/)?.[0] ?? '';
    const androidPinRule = cssText.match(/html\[data-native-platform="android"\]\s*\.tab-pin\s*\{[^}]+\}/)?.[0] ?? '';
    const androidTabAgentBadgeRule = cssText.match(/html\[data-native-platform="android"\]\s*\.tab-top-left-badges\s+\.agent-badge\s*\{[^}]+\}/)?.[0] ?? '';

    // .tab-pin must be bottom-left, absolute, pointer-events: none, margin: 0
    expect(pinRule).toContain('position: absolute');
    expect(pinRule).toMatch(/bottom:\s*(?:0|1px)/);
    expect(pinRule).toMatch(/left:\s*(?:0|1px)/);
    expect(pinRule).toContain('pointer-events: none');
    expect(pinRule).toContain('margin: 0');
    expect(pinRule).not.toContain('margin-right');

    // .tab-top-left-badges must be top-left, absolute, inline-flex, pointer-events: none
    expect(topLeftBadgesRule).toContain('position: absolute');
    expect(topLeftBadgesRule).toContain('top: -3px');
    expect(topLeftBadgesRule).toContain('left: 0');
    expect(topLeftBadgesRule).toContain('display: inline-flex');
    expect(topLeftBadgesRule).toContain('gap: 2px');
    expect(topLeftBadgesRule).toContain('pointer-events: none');

    // .tab-top-left-badges .agent-badge must have badge font/padding and no top-right absolute positioning
    expect(tabAgentBadgeRule).toContain('font-size: 8.5px');
    expect(tabAgentBadgeRule).toContain('padding: 1px 4px');
    expect(tabAgentBadgeRule).not.toContain('right: 0');

    // Base .agent-badge (used in SessionTree) must remain inline and NOT have position: absolute
    expect(baseAgentBadgeRule).toContain('display: inline-flex');
    expect(baseAgentBadgeRule).not.toContain('position: absolute');

    // Android compact rules must be present
    expect(androidPinRule).toContain('bottom: 1px');
    expect(androidPinRule).toContain('left: 1px');
    expect(androidTabAgentBadgeRule).toContain('font-size: 8px');
    expect(androidTabAgentBadgeRule).toContain('padding: 0 3px');

    // 2. Render SessionTabs with pinned tabs and agent types
    const sessions = makeSessions([
      { name: 'sess_pinned_cc', label: 'Pinned CC', agentType: 'claude-code' },
      { name: 'sess_normal_cx', label: 'Normal CX', agentType: 'codex-sdk' },
      { name: 'sess_no_badge', label: 'Plain' },
    ]);

    render(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_pinned_cc"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['sess_pinned_cc'])}
      />,
    );

    const renderedTabs = screen.getAllByRole('tab');
    expect(renderedTabs).toHaveLength(3);

    // Tab 1 (pinned, agent badge): has .tab-pin and .tab-top-left-badges containing .session-tab-seq and .agent-badge
    const tab1Pin = renderedTabs[0].querySelector('.tab-pin');
    const tab1TopLeft = renderedTabs[0].querySelector('.tab-top-left-badges');
    const tab1AgentBadge = tab1TopLeft?.querySelector('.agent-badge');
    const tab1Seq = tab1TopLeft?.querySelector('.session-tab-seq');
    expect(tab1Pin).not.toBeNull();
    expect(tab1Pin?.textContent).toBe('📌');
    expect(tab1Pin?.getAttribute('aria-hidden')).toBe('true');
    expect(tab1TopLeft).not.toBeNull();
    expect(tab1Seq?.textContent).toBe('1');
    expect(tab1AgentBadge).not.toBeNull();
    expect(tab1AgentBadge?.textContent).toBe('cc');
    expect(tab1Seq?.nextElementSibling).toBe(tab1AgentBadge);

    // Tab 2 (unpinned, agent badge): no .tab-pin, has .tab-top-left-badges with seq and badge
    const tab2Pin = renderedTabs[1].querySelector('.tab-pin');
    const tab2TopLeft = renderedTabs[1].querySelector('.tab-top-left-badges');
    const tab2Seq = tab2TopLeft?.querySelector('.session-tab-seq');
    const tab2AgentBadge = tab2TopLeft?.querySelector('.agent-badge');
    expect(tab2Pin).toBeNull();
    expect(tab2TopLeft).not.toBeNull();
    expect(tab2Seq?.textContent).toBe('2');
    expect(tab2AgentBadge).not.toBeNull();
    expect(tab2AgentBadge?.textContent).toBe('cx');
    expect(tab2Seq?.nextElementSibling).toBe(tab2AgentBadge);

    // Tab 3 (unpinned, no agent badge): no .tab-pin, has .tab-top-left-badges with seq only
    const tab3Pin = renderedTabs[2].querySelector('.tab-pin');
    const tab3TopLeft = renderedTabs[2].querySelector('.tab-top-left-badges');
    const tab3Seq = tab3TopLeft?.querySelector('.session-tab-seq');
    const tab3AgentBadge = tab3TopLeft?.querySelector('.agent-badge');
    expect(tab3Pin).toBeNull();
    expect(tab3TopLeft).not.toBeNull();
    expect(tab3Seq?.textContent).toBe('3');
    expect(tab3AgentBadge).toBeNull();

    // 3. Render 10+ tabs to verify 2-digit sequence numbers work cleanly alongside agent badge
    const tenSessions = makeSessions(
      Array.from({ length: 10 }, (_, i) => ({
        name: `sess_${i + 1}`,
        label: `Tab ${i + 1}`,
        agentType: i === 9 ? 'claude-code' : undefined,
      })),
    );
    const { container: tenContainer } = render(
      <SessionTabs
        sessions={tenSessions}
        activeSession="sess_10"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    const tab10 = tenContainer.querySelectorAll('.tab')[9];
    const tab10TopLeft = tab10.querySelector('.tab-top-left-badges');
    const tab10Seq = tab10TopLeft?.querySelector('.session-tab-seq');
    const tab10Badge = tab10TopLeft?.querySelector('.agent-badge');
    expect(tab10Seq?.textContent).toBe('10');
    expect(tab10Badge?.textContent).toBe('cc');
    expect(tab10Seq?.nextElementSibling).toBe(tab10Badge);
  });

  it('renders SharedStateIndicator inside .tab-top-left-badges immediately after agent badge in compact out-of-flow layout', () => {
    const cssText = readTabStyles();

    // 1. Assert CSS contracts for .tab-top-left-badges .share-state-indicator-icon-only
    const shareIndicatorRule = cssText.match(/\.tab-top-left-badges\s+\.share-state-indicator-icon-only[^{]*\{[^}]+\}/)?.[0] ?? '';
    const shareIconRule = cssText.match(/\.tab-top-left-badges\s+\.share-state-indicator-icon-only\s+\.share-state-icon[^{]*\{[^}]+\}/)?.[0] ?? '';
    const shareReturnIconRule = cssText.match(/\.tab-top-left-badges\s+\.share-state-indicator-icon-only\s+\.share-state-icon-return[^{]*\{[^}]+\}/)?.[0] ?? '';
    const androidShareIconRule = cssText.match(/html\[data-native-platform="android"\]\s+\.tab-top-left-badges\s+\.share-state-indicator-icon-only\s+\.share-state-icon[^{]*\{[^}]+\}/)?.[0] ?? '';
    const androidShareReturnIconRule = cssText.match(/html\[data-native-platform="android"\]\s+\.tab-top-left-badges\s+\.share-state-indicator-icon-only\s+\.share-state-icon-return[^{]*\{[^}]+\}/)?.[0] ?? '';

    expect(shareIndicatorRule).toContain('width: auto');
    expect(shareIndicatorRule).toContain('height: auto');
    expect(shareIndicatorRule).toContain('min-width: 0');
    expect(shareIndicatorRule).toContain('margin: 0');
    expect(shareIndicatorRule).toContain('padding: 0');
    expect(shareIndicatorRule).toContain('border: none');
    expect(shareIndicatorRule).toContain('background: transparent');
    expect(shareIndicatorRule).toContain('box-shadow: none');
    expect(shareIndicatorRule).toContain('line-height: 1');

    expect(shareIconRule).toContain('font-size: 9px');
    expect(shareReturnIconRule).toContain('width: 9px');
    expect(shareReturnIconRule).toContain('height: 9px');

    expect(androidShareIconRule).toContain('font-size: 8px');
    expect(androidShareReturnIconRule).toContain('width: 8px');
    expect(androidShareReturnIconRule).toContain('height: 8px');

    // 2. Render SessionTabs with:
    // Tab 1: agent badge + sharedState -> order: seq -> agent-badge -> share-state-indicator
    // Tab 2: no agent badge + sharedState -> order: seq -> share-state-indicator
    // Tab 3: agent badge + no sharedState -> order: seq -> agent-badge (no share indicator)
    // Tab 4: shared-in return variant
    const testSessions = makeSessions([
      {
        name: 'sess_shared_ag',
        label: 'Shared Agent',
        agentType: 'claude-code',
        sharedState: { effectiveRole: 'viewer', status: 'active' },
      },
      {
        name: 'sess_shared_no_ag',
        label: 'Shared Plain',
        agentType: 'worker',
        sharedState: { effectiveRole: 'participant', status: 'active' },
      },
      {
        name: 'sess_unshared_ag',
        label: 'Unshared Agent',
        agentType: 'codex-sdk',
      },
      {
        name: 'sess_shared_in',
        label: 'Shared In',
        agentType: 'claude-code',
        sharedState: { effectiveRole: 'viewer', status: 'active', outgoing: false },
      },
    ]);

    const { container } = render(
      <SessionTabs
        sessions={testSessions}
        activeSession="sess_shared_ag"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );

    const tabs = container.querySelectorAll('.tab');
    expect(tabs).toHaveLength(4);

    // Tab 1: seq -> agent-badge -> share-state-indicator
    const tab1TopLeft = tabs[0].querySelector('.tab-top-left-badges');
    expect(tab1TopLeft).not.toBeNull();
    expect(tab1TopLeft?.getAttribute('aria-hidden')).toBeNull();
    const tab1Seq = tab1TopLeft?.querySelector('.session-tab-seq');
    const tab1Badge = tab1TopLeft?.querySelector('.agent-badge');
    const tab1Share = tab1TopLeft?.querySelector('.share-state-indicator');
    expect(tab1Seq?.getAttribute('aria-hidden')).toBe('true');
    expect(tab1Badge?.getAttribute('aria-hidden')).toBe('true');
    expect(tab1Share).not.toBeNull();
    expect(tab1Share?.getAttribute('aria-label')).toBe('indicatorCompact');
    expect(tab1Seq?.nextElementSibling).toBe(tab1Badge);
    expect(tab1Badge?.nextElementSibling).toBe(tab1Share);

    // Confirm share-state-indicator is NOT outside .tab-top-left-badges
    const tab1DirectShareChildren = Array.from(tabs[0].children).filter(c => c.classList.contains('share-state-indicator'));
    expect(tab1DirectShareChildren).toHaveLength(0);

    // Tab 2: seq -> share-state-indicator (no agent-badge)
    const tab2TopLeft = tabs[1].querySelector('.tab-top-left-badges');
    const tab2Seq = tab2TopLeft?.querySelector('.session-tab-seq');
    const tab2Badge = tab2TopLeft?.querySelector('.agent-badge');
    const tab2Share = tab2TopLeft?.querySelector('.share-state-indicator');
    expect(tab2Badge).toBeNull();
    expect(tab2Share).not.toBeNull();
    expect(tab2Seq?.nextElementSibling).toBe(tab2Share);

    // Tab 3: seq -> agent-badge (no share indicator)
    const tab3TopLeft = tabs[2].querySelector('.tab-top-left-badges');
    const tab3Share = tab3TopLeft?.querySelector('.share-state-indicator');
    expect(tab3Share).toBeNull();

    // Tab 4: shared-in with return icon
    const tab4TopLeft = tabs[3].querySelector('.tab-top-left-badges');
    const tab4Share = tab4TopLeft?.querySelector('.share-state-indicator');
    expect(tab4Share).not.toBeNull();
  });

  it('ensures .tab-ws-dot, .tab-latency, and idle green dots are completely removed from tabs and styles', () => {
    const cssText = readTabStyles();

    // 1. Assert CSS rules for WS dot, latency, and idle green dots are completely absent
    const wsDotRule = cssText.match(/(?:^|\n)\.tab-ws-dot\s*\{[^}]+\}/)?.[0] ?? '';
    const latencyRule = cssText.match(/(?:^|\n)\.tab-latency\s*\{[^}]+\}/)?.[0] ?? '';
    const idleDotRule = cssText.match(/(?:^|\n)\.tab\.idle:not\(\.active\)::after\s*\{[^}]+\}/)?.[0] ?? '';
    const legacyIdleRule = cssText.match(/(?:^|\n)\.tab\.idle::after\s*\{[^}]+\}/)?.[0] ?? '';
    const androidWsDotRule = cssText.match(/html\[data-native-platform="android"\]\s*\.tab-ws-dot\s*\{[^}]+\}/)?.[0] ?? '';
    const androidLatencyRule = cssText.match(/html\[data-native-platform="android"\]\s*\.tab-latency\s*\{[^}]+\}/)?.[0] ?? '';
    const androidIdleRule = cssText.match(/html\[data-native-platform="android"\]\s*\.tab\.idle:not\(\.active\)::after\s*\{[^}]+\}/)?.[0] ?? '';

    expect(wsDotRule).toBe('');
    expect(latencyRule).toBe('');
    expect(idleDotRule).toBe('');
    expect(legacyIdleRule).toBe('');
    expect(androidWsDotRule).toBe('');
    expect(androidLatencyRule).toBe('');
    expect(androidIdleRule).toBe('');

    // 2. Render SessionTabs and verify no tab renders .tab-ws-dot or .tab-latency across connected/latency states
    const onSelect = vi.fn();
    const sessions = makeSessions([
      { name: 'sess_active', label: 'Active Tab', state: 'idle' },
      { name: 'sess_inactive', label: 'Inactive Tab', state: 'idle' },
    ]);

    const { rerender } = render(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_active"
        connected={true}
        latencyMs={12}
        latencyColor="#34d399"
        onSelect={onSelect}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );

    const tabsA = screen.getAllByRole('tab');
    expect(tabsA[0].querySelector('.tab-ws-dot')).toBeNull();
    expect(tabsA[0].querySelector('.tab-latency')).toBeNull();
    expect(tabsA[1].querySelector('.tab-ws-dot')).toBeNull();
    expect(tabsA[1].querySelector('.tab-latency')).toBeNull();

    // Active tab click still cleanly selects sess_active without pointer obstruction
    fireEvent.click(tabsA[0]);
    expect(onSelect).toHaveBeenCalledWith('sess_active');

    // Case B: Disconnected state
    rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_active"
        connected={false}
        latencyMs={null}
        latencyColor="#34d399"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    const tabsB = screen.getAllByRole('tab');
    expect(tabsB[0].querySelector('.tab-ws-dot')).toBeNull();
    expect(tabsB[0].querySelector('.tab-latency')).toBeNull();
  });

  it('enforces min-width not less than 5 characters on .tab and renders .tab.busy with bottom marquee animation', () => {
    const cssText = readTabStyles();

    // 1. .tab min-width at least 5ch plus padding and centered content
    const tabRule = cssText.match(/(?:^|\n)\.tab\s*\{[^}]+\}/)?.[0] ?? '';
    expect(tabRule).toContain('min-width: calc(5ch + 30px)');
    expect(tabRule).toContain('justify-content: center');

    // 2. .tab.busy::after uses bottom high-contrast marquee animation instead of 7px spinning circle
    const busyRule = cssText.match(/(?:^|\n)\.tab\.busy::after\s*\{[^}]+\}/)?.[0] ?? '';
    expect(busyRule).toContain('position: absolute');
    expect(busyRule).toContain('bottom: 0');
    expect(busyRule).toContain('height: 3px');
    expect(busyRule).toContain('z-index: 3');
    expect(busyRule).toContain('pointer-events: none');
    expect(busyRule).toContain('animation: tab-busy-marquee');
    expect(busyRule).not.toContain("content: '◌'");
    expect(cssText).toContain('@keyframes tab-busy-marquee');
    expect(cssText).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.tab\.busy::after\s*\{[\s\S]*?animation:\s*none;/);

    // 2.1 .tab-pin is elevated to z-index: 4 and .tab.pinned.busy::after clears left: 12px so pin icon is never obscured
    const pinRule = cssText.match(/(?:^|\n)\.tab-pin\s*\{[^}]+\}/)?.[0] ?? '';
    expect(pinRule).toContain('z-index: 4');
    const pinnedBusyRule = cssText.match(/(?:^|\n)\.tab\.pinned\.busy::after\s*\{[^}]+\}/)?.[0] ?? '';
    expect(pinnedBusyRule).toContain('left: 12px');

    // 3. Render test with short labels, active idle, inactive idle, busy, and pinned busy
    const sessions = makeSessions([
      { name: 'sess_short_active', label: 'cd', state: 'idle' },
      { name: 'sess_short_inactive', label: 'sh', state: 'idle' },
      { name: 'sess_busy', label: 'worker', state: 'running' },
      { name: 'sess_pinned_busy', label: 'pinned_worker', state: 'running' },
    ]);
    const onSelect = vi.fn();
    render(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_short_active"
        connected={true}
        latencyMs={23}
        onSelect={onSelect}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={new Set(['sess_pinned_busy'])}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(4);

    // Tab 1: Pinned + busy -> pinned tabs sort to front, has both .pinned and .busy, plus .tab-pin icon
    expect(tabs[0].className).toContain('tab');
    expect(tabs[0].className).toContain('pinned');
    expect(tabs[0].className).toContain('busy');
    const pinEl = tabs[0].querySelector('.tab-pin');
    expect(pinEl).not.toBeNull();
    expect(pinEl?.textContent).toBe('📌');

    // Tab 2: Active + idle
    expect(tabs[1].className).toContain('tab');
    expect(tabs[1].className).toContain('active');
    expect(tabs[1].className).toContain('idle');
    expect(tabs[1].querySelector('.tab-ws-dot')).toBeNull();

    // Tab 3: Inactive + idle (no green dot in DOM or CSS)
    expect(tabs[2].className).toContain('tab');
    expect(tabs[2].className).not.toContain('active');
    expect(tabs[2].className).toContain('idle');
    expect(tabs[2].querySelector('.tab-ws-dot')).toBeNull();

    // Tab 4: Inactive + busy
    expect(tabs[3].className).toContain('tab');
    expect(tabs[3].className).toContain('busy');
    expect(tabs[3].querySelector('.tab-ws-dot')).toBeNull();

    // Clicking inactive tab selects it cleanly
    fireEvent.click(tabs[2]);
    expect(onSelect).toHaveBeenCalledWith('sess_short_inactive');
  });

  it('renders visible non-transparent top/left/right borders across inactive and active regular and brain tabs', () => {
    const cssText = readTabStyles();

    const tabRule = cssText.match(/(?:^|\n)\.tab\s*\{[^}]+\}/)?.[0] ?? '';
    expect(tabRule).toMatch(/border:\s*1px solid rgba\(148,\s*163,\s*184,\s*0\.26\)/);
    expect(tabRule).toContain('border-bottom: none');

    const tabHoverRule = cssText.match(/(?:^|\n)\.tab:hover\s*\{[^}]+\}/)?.[0] ?? '';
    expect(tabHoverRule).toMatch(/border-color:\s*rgba\(56,\s*189,\s*248,\s*0\.50\)/);

    const activeTabRule = cssText.match(/(?:^|\n)\.tab\.active\s*\{[^}]+\}/)?.[0] ?? '';
    expect(activeTabRule).toMatch(/border-color:\s*rgba\(56,\s*224,\s*250,\s*0\.80\)/);
    expect(activeTabRule).toMatch(/inset 0 2px 0 rgba\(103,\s*232,\s*249,\s*0\.95\)/);

    const brainTabRule = cssText.match(/(?:^|\n)\.tab\.brain\s*\{[^}]+\}/)?.[0] ?? '';
    expect(brainTabRule).toMatch(/border-color:\s*rgba\(167,\s*139,\s*250,\s*0\.30\)/);

    const brainTabHoverRule = cssText.match(/(?:^|\n)\.tab\.brain:hover\s*\{[^}]+\}/)?.[0] ?? '';
    expect(brainTabHoverRule).toMatch(/border-color:\s*rgba\(167,\s*139,\s*250,\s*0\.56\)/);

    const activeBrainRule = cssText.match(/(?:^|\n)\.tab\.brain\.active\s*\{[^}]+\}/)?.[0] ?? '';
    expect(activeBrainRule).toMatch(/border-color:\s*rgba\(192,\s*132,\s*252,\s*0\.86\)/);
    expect(activeBrainRule).not.toMatch(/border-top-color:\s*transparent/);
    expect(activeBrainRule).toMatch(/border-bottom-color:\s*#a78bfa/);
    expect(activeBrainRule).toMatch(/inset 0 2px 0 rgba\(221,\s*214,\s*254,\s*0\.95\)/);

    // Dock framing on desktop and mobile (.tab-bar & .layout-mobile)
    const tabBarRule = cssText.match(/(?:^|\n)\.tab-bar\s*\{[^}]+\}/)?.[0] ?? '';
    expect(tabBarRule).toMatch(/border-top:\s*1px solid rgba\(56,\s*189,\s*248,\s*0\.22\)/);
    expect(tabBarRule).toMatch(/border-bottom:\s*1px solid rgba\(56,\s*189,\s*248,\s*0\.42\)/);

    const mobileTabBarRule = cssText.match(/(?:^|\n)\.layout-mobile\s+\.tab-bar\s*\{[^}]+\}/)?.[0] ?? '';
    expect(mobileTabBarRule).toMatch(/border-top:\s*1px solid rgba\(56,\s*189,\s*248,\s*0\.30\)/);
    expect(mobileTabBarRule).toMatch(/border-bottom:\s*1\.5px solid rgba\(34,\s*211,\s*238,\s*0\.52\)/);
    expect(cssText).toMatch(/\.layout-mobile\s+\.tab\.active\s*\{/);
    expect(cssText).toMatch(/\.layout-mobile\s+\.tab\.brain\.active\s*\{/);
    expect(cssText).toMatch(/\.tab\.incognito\s*\{[^}]*border-style:\s*dashed/);

    // Verify rendered DOM elements
    const sessions = makeSessions([
      { name: 'sess_brain', label: 'Brain', role: 'brain', agentType: 'claude-code-sdk' },
      { name: 'sess_w1', label: 'Worker 1', role: 'w1', agentType: 'codex-sdk' },
    ]);
    render(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_brain"
        connected={true}
        latencyMs={15}
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );

    const renderedTabs = screen.getAllByRole('tab');
    expect(renderedTabs).toHaveLength(2);
    // Active brain tab
    expect(renderedTabs[0].className).toContain('tab');
    expect(renderedTabs[0].className).toContain('brain');
    expect(renderedTabs[0].className).toContain('active');
    // Inactive worker tab
    expect(renderedTabs[1].className).toContain('tab');
    expect(renderedTabs[1].className).not.toContain('brain');
    expect(renderedTabs[1].className).not.toContain('active');

    // Badges sit inside .tab-top-left-badges
    const badges = renderedTabs[0].querySelector('.tab-top-left-badges');
    expect(badges).not.toBeNull();
    const seq = badges?.querySelector('.session-tab-seq');
    const agentBadge = badges?.querySelector('.agent-badge');
    expect(seq).not.toBeNull();
    expect(agentBadge).not.toBeNull();
  });

  it('exposes Copy session in SessionTabs context menu even when group has active shell sub-sessions', () => {
    const sessions = makeSessions([
      { name: 'deck_mix_brain', label: 'Mix', role: 'brain', agentType: 'claude-code-sdk', userCreated: true },
      { name: 'deck_llm_brain', label: 'Pure', role: 'brain', agentType: 'claude-code-sdk', userCreated: true },
    ]);
    const onCloneSession = vi.fn();
    render(
      <SessionTabs
        sessions={sessions}
        activeSession="deck_mix_brain"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        onCloneSession={onCloneSession}
        canCloneSession={() => true}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    fireEvent.contextMenu(tabs[0], { clientX: 40, clientY: 40 });
    const mixCloneBtn = screen.getByText('Copy session');
    expect(mixCloneBtn).toBeDefined();
    fireEvent.click(mixCloneBtn);
    expect(onCloneSession).toHaveBeenCalledWith(expect.objectContaining({ name: 'deck_mix_brain' }));

    fireEvent.contextMenu(tabs[1], { clientX: 80, clientY: 40 });
    const cloneBtn = screen.getByText('Copy session');
    expect(cloneBtn).toBeDefined();
    fireEvent.click(cloneBtn);
    expect(onCloneSession).toHaveBeenCalledWith(expect.objectContaining({ name: 'deck_llm_brain' }));
  });

  it('reorders tabs via mouse pointer drag (left-to-right, right-to-left, gap/end-of-bar drop, pinned group) without firing onSelect', async () => {
    const onSelect = vi.fn();
    let order = ['hidden_srv2', 'p1', 'p2', 'u1', 'u2', 'u3'];
    const setTabOrder = vi.fn((updater: string[] | ((prev: string[]) => string[])) => {
      order = typeof updater === 'function' ? updater(order) : updater;
    });
    const sessions = makeSessions([
      { name: 'p1', label: 'P1' },
      { name: 'p2', label: 'P2' },
      { name: 'u1', label: 'U1' },
      { name: 'u2', label: 'U2' },
      { name: 'u3', label: 'U3' },
    ]);
    const pinned = new Set(['p1', 'p2']);

    const renderBar = () => render(
      <SessionTabs
        sessions={sessions}
        activeSession="u1"
        onSelect={onSelect}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={pinned}
        tabOrder={order}
        setTabOrder={setTabOrder}
        tabOrderHydrated={true}
      />,
    );

    const view = renderBar();
    const mockWrapRects = () => {
      const wraps = [...view.container.querySelectorAll<HTMLElement>('.tab-wrap')];
      // [P1: 10..90, P2: 94..174, U1: 178..258, U2: 262..342, U3: 346..426]
      wraps.forEach((el, i) => {
        const left = 10 + i * 84;
        el.getBoundingClientRect = () => ({
          left,
          right: left + 80,
          width: 80,
          top: 4,
          bottom: 38,
          height: 34,
          x: left,
          y: 4,
          toJSON: () => ({}),
        });
      });
      return wraps;
    };

    const dispatchWinPointer = (type: 'pointermove' | 'pointerup' | 'pointercancel', clientX: number, pointerId = 101) => {
      const ev = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 20, button: 0 });
      Object.defineProperties(ev, {
        pointerId: { value: pointerId, configurable: true },
        pointerType: { value: 'mouse', configurable: true },
      });
      act(() => {
        window.dispatchEvent(ev);
      });
    };

    // 1) Drag inactive U2 (262..342) into empty .tab-bar space right of U3 (clientX=520) -> moves U2 to end [U1, U3, U2]
    mockWrapRects();
    let tabs = screen.getAllByRole('tab');
    firePointer(tabs[3], 'pointerdown', { pointerId: 101, pointerType: 'mouse', button: 0, clientX: 300, clientY: 20 });
    // Even if native HTML5 dragstart fires while pointer press is tracked, it must be suppressed
    const dragStartEv = new window.Event('dragstart', { bubbles: true, cancelable: true });
    act(() => { mockWrapRects()[3].dispatchEvent(dragStartEv); });
    expect(dragStartEv.defaultPrevented).toBe(true);

    dispatchWinPointer('pointermove', 520, 101);
    expect(view.container.querySelector('.tab-bar')?.classList.contains('is-tab-dragging')).toBe(true);
    expect(mockWrapRects()[3].classList.contains('tab-dragging')).toBe(true);
    expect(mockWrapRects()[4].classList.contains('tab-drop-target-after')).toBe(true);

    dispatchWinPointer('pointerup', 520, 101);
    fireEvent.mouseUp(tabs[3], { button: 0, clientX: 520, clientY: 20 });
    fireEvent.click(tabs[3]);
    expect(onSelect).not.toHaveBeenCalled();
    expect(order).toEqual(['hidden_srv2', 'p1', 'p2', 'u1', 'u3', 'u2']);

    // Re-render with updated order: [P1, P2, U1, U3, U2]
    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="u1"
        onSelect={onSelect}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={pinned}
        tabOrder={order}
        setTabOrder={setTabOrder}
        tabOrderHydrated={true}
      />,
    );

    // 2) Drag U2 (idx=4, 346..426) right-to-left into gap between U1 and U3 (clientX=260, before U3 mid=302) -> [U1, U2, U3]
    mockWrapRects();
    tabs = screen.getAllByRole('tab');
    firePointer(tabs[4], 'pointerdown', { pointerId: 102, pointerType: 'mouse', button: 0, clientX: 386, clientY: 20 });
    dispatchWinPointer('pointermove', 260, 102);
    expect(mockWrapRects()[3].classList.contains('tab-drop-target')).toBe(true);
    dispatchWinPointer('pointerup', 260, 102);
    expect(order).toEqual(['hidden_srv2', 'p1', 'p2', 'u1', 'u2', 'u3']);

    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="u1"
        onSelect={onSelect}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={pinned}
        tabOrder={order}
        setTabOrder={setTabOrder}
        tabOrderHydrated={true}
      />,
    );

    // 3) Cross-group drag (unpinned U1 onto pinned P1 at clientX=40) must NOT mutate order
    mockWrapRects();
    const callsBeforeCross = setTabOrder.mock.calls.length;
    tabs = screen.getAllByRole('tab');
    firePointer(tabs[2], 'pointerdown', { pointerId: 103, pointerType: 'mouse', button: 0, clientX: 218, clientY: 20 });
    dispatchWinPointer('pointermove', 40, 103);
    expect(view.container.querySelectorAll('.tab-drop-target, .tab-drop-target-after')).toHaveLength(0);
    dispatchWinPointer('pointerup', 40, 103);
    expect(setTabOrder).toHaveBeenCalledTimes(callsBeforeCross);

    // 4) Pinned-within-pinned drag: P2 (idx=1) before P1 (clientX=20)
    mockWrapRects();
    tabs = screen.getAllByRole('tab');
    firePointer(tabs[1], 'pointerdown', { pointerId: 104, pointerType: 'mouse', button: 0, clientX: 134, clientY: 20 });
    dispatchWinPointer('pointermove', 20, 104);
    expect(mockWrapRects()[0].classList.contains('tab-drop-target')).toBe(true);
    dispatchWinPointer('pointerup', 20, 104);
    expect(order).toEqual(['hidden_srv2', 'p2', 'p1', 'u1', 'u2', 'u3']);

    view.rerender(
      <SessionTabs
        sessions={sessions}
        activeSession="u1"
        onSelect={onSelect}
        sessionsLoaded={true}
        {...defaultProps}
        pinned={pinned}
        tabOrder={order}
        setTabOrder={setTabOrder}
        tabOrderHydrated={true}
      />,
    );

    // 5) Escape cancels active drag; releasing >400ms later inside same button after moving still never triggers onSelect
    vi.useFakeTimers();
    mockWrapRects();
    const callsBeforeEsc = setTabOrder.mock.calls.length;
    tabs = screen.getAllByRole('tab');
    firePointer(tabs[2], 'pointerdown', { pointerId: 105, pointerType: 'mouse', button: 0, clientX: 218, clientY: 20 });
    fireEvent.mouseDown(tabs[2], { button: 0, clientX: 218, clientY: 20 });
    dispatchWinPointer('pointermove', 400, 105);
    expect(view.container.querySelector('.tab-bar')?.classList.contains('is-tab-dragging')).toBe(true);
    act(() => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(view.container.querySelector('.tab-bar')?.classList.contains('is-tab-dragging')).toBe(false);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    dispatchWinPointer('pointermove', 410, 105);
    expect(view.container.querySelector('.tab-bar')?.classList.contains('is-tab-dragging')).toBe(false);
    dispatchWinPointer('pointerup', 220, 105);
    fireEvent.mouseUp(tabs[2], { button: 0, clientX: 220, clientY: 20 });
    fireEvent.click(tabs[2]);
    expect(setTabOrder).toHaveBeenCalledTimes(callsBeforeEsc);
    expect(onSelect).not.toHaveBeenCalled();

    // 6) Immediate click on another tab after drag completes must still select once
    tabs = screen.getAllByRole('tab');
    fireEvent.mouseDown(tabs[4], { button: 0, clientX: 386, clientY: 20 });
    fireEvent.mouseUp(tabs[4], { button: 0, clientX: 386, clientY: 20 });
    fireEvent.click(tabs[4]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('u3');
    vi.useRealTimers();
  });

  it('keeps sandwiched other-server hidden IDs at their exact array indices across forward, reverse, storage-interleaved, and HTML5 drags', async () => {
    const initial = { v: ['a', 'hidden_mid', 'b', 'hidden_end'], t: 100 };
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify(initial));
    getUserPrefMock.mockResolvedValue(JSON.stringify(initial));

    const sessions = makeSessions([
      { name: 'a', label: 'Alpha' },
      { name: 'b', label: 'Beta' },
    ]);

    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="a"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const mockRects = () => {
      const wraps = [...view.container.querySelectorAll<HTMLElement>('.tab-wrap')];
      wraps.forEach((el, i) => {
        const left = 10 + i * 84;
        el.getBoundingClientRect = () => ({
          left,
          right: left + 80,
          width: 80,
          top: 4,
          bottom: 38,
          height: 34,
          x: left,
          y: 4,
          toJSON: () => ({}),
        });
      });
      return wraps;
    };
    const dispatchWinPointer = (type: 'pointermove' | 'pointerup', clientX: number, pointerId: number) => {
      const ev = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 20, button: 0 });
      Object.defineProperties(ev, {
        pointerId: { value: pointerId, configurable: true },
        pointerType: { value: 'mouse', configurable: true },
      });
      act(() => { window.dispatchEvent(ev); });
    };

    // 1) Forward pointer drag: a after b -> ['b', 'hidden_mid', 'a', 'hidden_end']
    mockRects();
    let tabs = screen.getAllByRole('tab');
    firePointer(tabs[0], 'pointerdown', { pointerId: 201, pointerType: 'mouse', button: 0, clientX: 50, clientY: 20 });
    dispatchWinPointer('pointermove', 160, 201);
    dispatchWinPointer('pointerup', 160, 201);
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v).toEqual(['b', 'hidden_mid', 'a', 'hidden_end']);

    // 2) Reverse pointer drag: a before b -> ['a', 'hidden_mid', 'b', 'hidden_end']
    mockRects();
    tabs = screen.getAllByRole('tab');
    firePointer(tabs[1], 'pointerdown', { pointerId: 202, pointerType: 'mouse', button: 0, clientX: 134, clientY: 20 });
    dispatchWinPointer('pointermove', 20, 202);
    dispatchWinPointer('pointerup', 20, 202);
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v).toEqual(['a', 'hidden_mid', 'b', 'hidden_end']);

    // 3) Mid-drag storage update inserts another sandwiched hidden ID before HTML5 .tab-bar drop
    const wraps = mockRects();
    const bar = view.container.querySelector('.tab-bar') as HTMLElement;
    fireEvent.dragStart(wraps[0]);
    const remoteUpdate = { v: ['a', 'hidden_mid', 'hidden_mid_2', 'b', 'hidden_end'], t: Date.now() + 1000 };
    localStorage.setItem('rcc_sync_tab_order', JSON.stringify(remoteUpdate));
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'rcc_sync_tab_order',
        newValue: JSON.stringify(remoteUpdate),
      }));
    });
    fireEvent.dragOver(bar, { clientX: 300 });
    fireEvent.drop(bar, { clientX: 300 });
    fireEvent.dragEnd(wraps[0]);
    expect(JSON.parse(localStorage.getItem('rcc_sync_tab_order')!).v).toEqual([
      'b',
      'hidden_mid',
      'hidden_mid_2',
      'a',
      'hidden_end',
    ]);
  });

  it('does not select an inactive tab when mouseLeave fires within 6px after mouseDown', () => {
    const onSelect = vi.fn();
    const sessions = makeSessions([{ name: 'session_a', label: 'A' }, { name: 'session_b', label: 'B' }]);
    render(
      <SessionTabs sessions={sessions} activeSession="session_a" onSelect={onSelect} sessionsLoaded={true} {...defaultProps} />,
    );

    const inactiveTab = screen.getAllByRole('tab')[1];
    fireEvent.mouseDown(inactiveTab, { button: 0, clientX: 12, clientY: 20 });
    fireEvent.mouseLeave(inactiveTab, { clientX: 14, clientY: 20 });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('disables draggable while inline renaming and re-renders when setTabOrder prop changes', () => {
    const sessions = makeSessions([
      { name: 'session_a', label: 'Alpha' },
      { name: 'session_b', label: 'Beta' },
    ]);
    const tabOrder = ['session_a', 'session_b'];
    const onSelect = vi.fn();
    const setOrder1 = vi.fn();
    const setOrder2 = vi.fn();
    const sharedProps = {
      sessions,
      activeSession: 'session_a' as string | null,
      onSelect,
      sessionsLoaded: true,
      ...defaultProps,
      tabOrder,
      tabOrderHydrated: true,
    };
    const view = render(
      <SessionTabs
        {...sharedProps}
        setTabOrder={setOrder1}
      />,
    );

    const wrappers = [...view.container.querySelectorAll<HTMLElement>('.tab-wrap')];
    expect(wrappers[0].draggable).toBe(true);

    // Open context menu -> Rename -> draggable must be false during inline rename
    fireEvent.contextMenu(screen.getAllByRole('tab')[0], { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByText('Rename'));
    expect(view.container.querySelector('.tab-rename-input')).not.toBeNull();
    expect(view.container.querySelectorAll<HTMLElement>('.tab-wrap')[0].draggable).toBe(false);

    // Close rename via Escape -> draggable restored
    fireEvent.keyDown(view.container.querySelector('.tab-rename-input')!, { key: 'Escape' });
    expect(view.container.querySelectorAll<HTMLElement>('.tab-wrap')[0].draggable).toBe(true);

    // Re-render with identical prop references except setTabOrder (memo must NOT skip it!)
    view.rerender(
      <SessionTabs
        {...sharedProps}
        setTabOrder={setOrder2}
      />,
    );

    const updatedWrappers = [...view.container.querySelectorAll<HTMLElement>('.tab-wrap')];
    fireEvent.dragStart(updatedWrappers[0]);
    fireEvent.dragOver(updatedWrappers[1]);
    fireEvent.drop(updatedWrappers[1]);
    fireEvent.dragEnd(updatedWrappers[0]);
    expect(setOrder1).not.toHaveBeenCalled();
    expect(setOrder2).toHaveBeenCalledOnce();
  });

  it('supports HTML5 .tab-bar onDragOver/onDrop fallback when dropping in gaps or past last tab', () => {
    let order = ['s1', 's2', 's3'];
    const setTabOrder = vi.fn((updater: string[] | ((prev: string[]) => string[])) => {
      order = typeof updater === 'function' ? updater(order) : updater;
    });
    const sessions = makeSessions([
      { name: 's1', label: 'S1' },
      { name: 's2', label: 'S2' },
      { name: 's3', label: 'S3' },
    ]);
    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="s1"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        tabOrder={order}
        setTabOrder={setTabOrder}
        tabOrderHydrated={true}
      />,
    );

    const bar = view.container.querySelector('.tab-bar') as HTMLElement;
    const wraps = [...view.container.querySelectorAll<HTMLElement>('.tab-wrap')];
    wraps.forEach((el, i) => {
      const left = 10 + i * 84;
      el.getBoundingClientRect = () => ({
        left,
        right: left + 80,
        width: 80,
        top: 4,
        bottom: 38,
        height: 34,
        x: left,
        y: 4,
        toJSON: () => ({}),
      });
    });

    fireEvent.dragStart(wraps[0]);
    fireEvent.dragOver(bar, { clientX: 400 });
    expect(wraps[2].classList.contains('tab-drop-target-after')).toBe(true);
    fireEvent.drop(bar, { clientX: 400 });
    fireEvent.dragEnd(wraps[0]);
    expect(order).toEqual(['s2', 's3', 's1']);
  });

  it('clears .tab.busy and .tab-status-dot.is-busy on non-active aggregate tabs when state updates from running to idle', () => {
    const aggHandlers = {
      activeServerId: 'srv-1',
      onSelectTab: vi.fn(),
      onReorder: vi.fn(),
      onRemoveTab: vi.fn(),
      onJumpToServer: vi.fn(),
      onOpenPicker: vi.fn(),
    };
    const makeTabs = (betaState: 'running' | 'idle') => ([
      {
        tabId: 'srv-1::deck_alpha_brain',
        serverId: 'srv-1',
        serverName: 'k1-srv',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        isSharedIn: false,
        sessionName: 'deck_alpha_brain',
        displayLabel: 'Alpha',
        project: 'alpha',
        agentType: 'claude-code',
        state: 'idle' as const,
      },
      {
        tabId: 'srv-2::deck_beta_brain',
        serverId: 'srv-2',
        serverName: 'mini',
        serverOnline: true,
        serverMissing: false,
        sessionMissing: false,
        isSharedIn: false,
        sessionName: 'deck_beta_brain',
        displayLabel: 'Beta',
        project: 'beta',
        agentType: 'codex-sdk',
        state: betaState,
      },
    ]);

    const view = render(
      <SessionTabs
        sessions={[]}
        activeSession="deck_alpha_brain"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        workspaceAggregateMode={{ ...aggHandlers, tabs: makeTabs('running') }}
      />,
    );

    const betaTabRunning = view.container.querySelector('[data-testid="workspace-tab-server-srv-2::deck_beta_brain"]')?.closest('.tab');
    const betaDotRunning = view.container.querySelector('[data-testid="workspace-tab-status-srv-2::deck_beta_brain"]');
    expect(betaTabRunning?.classList.contains('busy')).toBe(true);
    expect(betaDotRunning?.classList.contains('is-busy')).toBe(true);

    view.rerender(
      <SessionTabs
        sessions={[]}
        activeSession="deck_alpha_brain"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        workspaceAggregateMode={{ ...aggHandlers, tabs: makeTabs('idle') }}
      />,
    );

    const betaTabIdle = view.container.querySelector('[data-testid="workspace-tab-server-srv-2::deck_beta_brain"]')?.closest('.tab');
    const betaDotIdle = view.container.querySelector('[data-testid="workspace-tab-status-srv-2::deck_beta_brain"]');
    expect(betaTabIdle?.classList.contains('busy')).toBe(false);
    expect(betaTabIdle?.classList.contains('idle')).toBe(true);
    expect(betaDotIdle?.classList.contains('is-busy')).toBe(false);
  });

  it('assigns identical accent border vars to same-server aggregate tabs, avoids simultaneous hash collisions, and leaves single-server tabs untouched', () => {
    const aggHandlers = {
      activeServerId: 'srv-alpha',
      onSelectTab: vi.fn(),
      onReorder: vi.fn(),
      onRemoveTab: vi.fn(),
      onJumpToServer: vi.fn(),
      onOpenPicker: vi.fn(),
    };
    const makeAggTab = (serverId: string, sessionName: string, label: string, serverOnline = true) => ({
      tabId: `${serverId}::${sessionName}`,
      serverId,
      sessionName,
      serverName: serverId,
      serverOnline,
      serverMissing: false,
      sessionMissing: false,
      isSharedIn: false,
      displayLabel: label,
      project: label,
      agentType: 'claude-code',
      state: 'idle' as const,
    });

    // 'srv-alpha' and 'srv-4' collide modulo 8, yet must receive distinct slots when co-visible.
    const initialTabs = [
      makeAggTab('srv-alpha', 'deck_a1_brain', 'A1'),
      makeAggTab('srv-4', 'deck_b1_brain', 'B1', false),
      makeAggTab('srv-alpha', 'deck_a2_brain', 'A2'),
    ];
    const view = render(
      <SessionTabs
        sessions={[]}
        activeSession="deck_a1_brain"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        workspaceAggregateMode={{ ...aggHandlers, tabs: initialTabs }}
      />,
    );

    const badgeA1 = view.container.querySelector('[data-testid="workspace-tab-server-srv-alpha::deck_a1_brain"]') as HTMLElement;
    const badgeA2 = view.container.querySelector('[data-testid="workspace-tab-server-srv-alpha::deck_a2_brain"]') as HTMLElement;
    const badgeB1 = view.container.querySelector('[data-testid="workspace-tab-server-srv-4::deck_b1_brain"]') as HTMLElement;
    const tabA1 = badgeA1.closest('.tab') as HTMLElement;
    const tabA2 = badgeA2.closest('.tab') as HTMLElement;
    const tabB1 = badgeB1.closest('.tab') as HTMLElement;

    // Only .tab-server-badge receives server color slot & CSS variables; .tab button stays uncolored
    for (const tab of [tabA1, tabA2, tabB1]) {
      expect(tab.hasAttribute('data-server-color-slot')).toBe(false);
      expect(tab.style.getPropertyValue('--agg-server-rgb')).toBe('');
      expect(tab.style.getPropertyValue('--agg-server-badge-fg')).toBe('');
      expect(tab.style.getPropertyValue('--agg-server-active-fg')).toBe('');
    }

    const slotA1 = badgeA1.getAttribute('data-server-color-slot');
    const slotA2 = badgeA2.getAttribute('data-server-color-slot');
    const slotB1 = badgeB1.getAttribute('data-server-color-slot');
    expect(slotA1).toBeTruthy();
    expect(slotA1).toBe(slotA2);
    expect(slotB1).toBeTruthy();
    expect(slotB1).not.toBe(slotA1);
    expect(badgeA1.style.getPropertyValue('--agg-server-rgb')).toBe(badgeA2.style.getPropertyValue('--agg-server-rgb'));
    expect(badgeB1.style.getPropertyValue('--agg-server-rgb')).not.toBe(badgeA1.style.getPropertyValue('--agg-server-rgb'));
    expect(badgeB1.classList.contains('is-offline')).toBe(true);
    expect(tabB1.classList.contains('tab-workspace-offline')).toBe(true);

    // Reordering tabs must preserve each server badge's color slot unchanged
    view.rerender(
      <SessionTabs
        sessions={[]}
        activeSession="deck_a1_brain"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
        workspaceAggregateMode={{ ...aggHandlers, tabs: [initialTabs[1]!, initialTabs[2]!, initialTabs[0]!] }}
      />,
    );
    const reorderedA1 = view.container.querySelector('[data-testid="workspace-tab-server-srv-alpha::deck_a1_brain"]') as HTMLElement;
    const reorderedB1 = view.container.querySelector('[data-testid="workspace-tab-server-srv-4::deck_b1_brain"]') as HTMLElement;
    expect(reorderedA1.getAttribute('data-server-color-slot')).toBe(slotA1);
    expect(reorderedB1.getAttribute('data-server-color-slot')).toBe(slotB1);

    // Non-aggregate single-server tabs must never receive aggregate color attributes or variables
    view.rerender(
      <SessionTabs
        sessions={makeSessions([{ name: 'deck_plain_brain', project: 'plain', role: 'brain' }])}
        activeSession="deck_plain_brain"
        onSelect={vi.fn()}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    const plainTab = view.container.querySelector('.tab') as HTMLElement;
    expect(plainTab.hasAttribute('data-server-color-slot')).toBe(false);
    expect(plainTab.style.getPropertyValue('--agg-server-rgb')).toBe('');
    expect(plainTab.querySelector('.tab-server-badge')).toBeNull();
  });

  it('blocks same-gesture compat mouse events across remount but accepts new physical mouse input and keyboard clicks immediately', () => {
    const sessions = makeSessions([
      { name: 'sess_a', label: 'Alpha', state: 'idle' },
      { name: 'sess_b', label: 'Beta', state: 'idle' },
    ]);
    const onSelect1 = vi.fn();
    const view1 = render(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_a"
        onSelect={onSelect1}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    const dispatchPtr = (
      el: Element,
      type: 'pointerdown' | 'pointerup' | 'PointerDown' | 'PointerUp',
      pointerType: 'touch' | 'mouse',
      pointerId: number,
      x: number,
      y: number,
    ) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        pointerId: number;
        pointerType: string;
        button: number;
        clientX: number;
        clientY: number;
        isPrimary: boolean;
      };
      ev.pointerId = pointerId;
      ev.pointerType = pointerType;
      ev.button = 0;
      ev.clientX = x;
      ev.clientY = y;
      ev.isPrimary = true;
      el.dispatchEvent(ev);
    };

    // 1. Touch-select Alpha at (120, 20), then unmount/remount SessionTabs (mirrors key={selectedServerId}).
    const tabA1 = screen.getByRole('tab', { name: /alpha/i });
    dispatchPtr(tabA1, 'pointerdown', 'touch', 11, 120, 20);
    dispatchPtr(tabA1, 'PointerDown', 'touch', 11, 120, 20);
    dispatchPtr(tabA1, 'pointerup', 'touch', 11, 120, 20);
    dispatchPtr(tabA1, 'PointerUp', 'touch', 11, 120, 20);
    expect(onSelect1).toHaveBeenCalledWith('sess_a');
    view1.unmount();

    const onSelect2 = vi.fn();
    const view2 = render(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_a"
        onSelect={onSelect2}
        sessionsLoaded={true}
        {...defaultProps}
      />,
    );
    const tabB2 = screen.getByRole('tab', { name: /beta/i });

    // 2. Same-gesture compatibility mousedown/mouseup/click at the exact same touch coordinates (120, 20) MUST be blocked.
    fireEvent.mouseDown(tabB2, { button: 0, clientX: 120, clientY: 20 });
    fireEvent.mouseUp(tabB2, { button: 0, clientX: 120, clientY: 20 });
    fireEvent.click(tabB2, { detail: 1, clientX: 120, clientY: 20 });
    expect(onSelect2).not.toHaveBeenCalled();

    // 3. New physical mouse click at a different coordinate (300, 20) MUST succeed immediately.
    dispatchPtr(tabB2, 'pointerdown', 'mouse', 1, 300, 20);
    dispatchPtr(tabB2, 'PointerDown', 'mouse', 1, 300, 20);
    fireEvent.mouseDown(tabB2, { button: 0, clientX: 300, clientY: 20 });
    dispatchPtr(tabB2, 'pointerup', 'mouse', 1, 300, 20);
    dispatchPtr(tabB2, 'PointerUp', 'mouse', 1, 300, 20);
    fireEvent.mouseUp(tabB2, { button: 0, clientX: 300, clientY: 20 });
    fireEvent.click(tabB2, { detail: 1, clientX: 300, clientY: 20 });
    expect(onSelect2).toHaveBeenCalledTimes(1);
    expect(onSelect2).toHaveBeenCalledWith('sess_b');

    // 4. Touch-tap again, then keyboard-generated Enter + click (detail === 0, clientX/Y === 0) MUST succeed immediately.
    const tabA2 = screen.getByRole('tab', { name: /alpha/i });
    dispatchPtr(tabA2, 'pointerdown', 'touch', 12, 120, 20);
    dispatchPtr(tabA2, 'PointerDown', 'touch', 12, 120, 20);
    dispatchPtr(tabA2, 'pointerup', 'touch', 12, 120, 20);
    dispatchPtr(tabA2, 'PointerUp', 'touch', 12, 120, 20);
    onSelect2.mockClear();
    fireEvent.keyDown(tabB2, { key: 'Enter' });
    fireEvent.click(tabB2, { detail: 0, clientX: 0, clientY: 0 });
    expect(onSelect2).toHaveBeenCalledTimes(1);
    expect(onSelect2).toHaveBeenCalledWith('sess_b');
    view2.unmount();
  });

  it('highlights previewed tab without changing activeSession/aria-selected, scrolls only .tab-bar smoothly without scrollIntoView, handles special tabKeys, and restores scrollLeft on cancel only', () => {
    const onSelect = vi.fn();
    const specialKey = 'srv:2/proj"quoted[0]';
    const sessions = makeSessions([
      { name: 'sess_a', project: 'alpha', label: 'alpha' },
      { name: 'sess_b', project: 'beta', label: 'beta' },
      { name: specialKey, project: 'gamma', label: 'gamma' },
    ]);

    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_a"
        connected={true}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        tabOrder={[]}
        setTabOrder={vi.fn()}
        onSelect={onSelect}
        onNew={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const tabBar = view.container.querySelector('.tab-bar') as HTMLDivElement;
    const tabA = screen.getByRole('tab', { name: /alpha/i });
    const tabGamma = screen.getByRole('tab', { name: /gamma/i });

    Object.defineProperty(tabBar, 'clientWidth', { configurable: true, value: 200 });
    Object.defineProperty(tabBar, 'scrollWidth', { configurable: true, value: 800 });
    tabBar.scrollLeft = 40;
    const scrollToSpy = vi.fn(({ left }: { left: number }) => {
      tabBar.scrollLeft = left;
    });
    tabBar.scrollTo = scrollToSpy as unknown as typeof tabBar.scrollTo;
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    const barRectSpy = vi.spyOn(tabBar, 'getBoundingClientRect').mockReturnValue({
      left: 0, right: 200, top: 0, bottom: 44, width: 200, height: 44, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    const gammaRectSpy = vi.spyOn(tabGamma, 'getBoundingClientRect').mockReturnValue({
      left: 520, right: 620, top: 0, bottom: 44, width: 100, height: 44, x: 520, y: 0, toJSON: () => ({}),
    } as DOMRect);

    // 1. Preview out-of-viewport special-char tabKey -> highlights, scrolls tabBar only, does NOT select
    act(() => {
      setMobileSwipePreviewTab(specialKey, false);
    });
    expect(tabGamma.classList.contains('tab-swipe-preview')).toBe(true);
    expect(tabGamma.classList.contains('tab-swipe-preview-armed')).toBe(false);
    expect(tabGamma.getAttribute('data-swipe-preview')).toBe('true');
    expect(tabGamma.getAttribute('aria-selected')).toBe('false');
    expect(tabA.getAttribute('aria-selected')).toBe('true');
    expect(onSelect).not.toHaveBeenCalled();
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 510, behavior: 'smooth' });

    // 2. Crossing threshold on same target updates armed class without re-measuring or re-scrolling
    barRectSpy.mockClear();
    gammaRectSpy.mockClear();
    act(() => {
      setMobileSwipePreviewTab(specialKey, true);
    });
    expect(tabGamma.classList.contains('tab-swipe-preview-armed')).toBe(true);
    expect(tabGamma.getAttribute('data-swipe-preview-armed')).toBe('true');
    expect(barRectSpy).not.toHaveBeenCalled();
    expect(gammaRectSpy).not.toHaveBeenCalled();
    expect(scrollToSpy).toHaveBeenCalledTimes(1);

    // 3. Cancel restores saved pre-gesture scrollLeft (40) and clears highlight
    act(() => {
      setMobileSwipePreviewTab(null, false);
    });
    expect(tabGamma.classList.contains('tab-swipe-preview')).toBe(false);
    expect(tabGamma.hasAttribute('data-swipe-preview')).toBe(false);
    expect(scrollToSpy).toHaveBeenCalledTimes(2);
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 40, behavior: 'smooth' });

    // 4. Left-edge overflow preview then commit clears highlight WITHOUT scrolling back
    gammaRectSpy.mockReturnValue({
      left: -120, right: -20, top: 0, bottom: 44, width: 100, height: 44, x: -120, y: 0, toJSON: () => ({}),
    } as DOMRect);
    tabBar.scrollLeft = 300;
    scrollToSpy.mockClear();
    act(() => {
      setMobileSwipePreviewTab(specialKey, true);
    });
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 130, behavior: 'smooth' });
    act(() => {
      setMobileSwipePreviewTab(null, false, { committed: true });
    });
    expect(tabGamma.hasAttribute('data-swipe-preview')).toBe(false);
    expect(scrollToSpy).toHaveBeenCalledTimes(1);

    // 5. Unmount cleans up active highlight safely
    act(() => {
      setMobileSwipePreviewTab(specialKey, false);
    });
    expect(tabGamma.getAttribute('data-swipe-preview')).toBe('true');
    view.unmount();
    setMobileSwipePreviewTab(null, false);
  });

  it('aborts in-flight preview smooth scroll on frame-0 cancel and retarget-to-visible, keeps data-swipe-preview across status rerenders, and skips stale scroll snap on commit', () => {
    const sessions = makeSessions([
      { name: 'sess_a', project: 'alpha', label: 'alpha', state: 'idle' },
      { name: 'sess_b', project: 'beta', label: 'beta', state: 'idle' },
      { name: 'sess_c', project: 'gamma', label: 'gamma', state: 'idle' },
    ]);

    const view = render(
      <SessionTabs
        sessions={sessions}
        activeSession="sess_a"
        connected={true}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        tabOrder={[]}
        setTabOrder={vi.fn()}
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const tabBar = view.container.querySelector('.tab-bar') as HTMLDivElement;
    const tabB = screen.getByRole('tab', { name: /beta/i });
    const tabC = screen.getByRole('tab', { name: /gamma/i });
    Object.defineProperty(tabBar, 'clientWidth', { configurable: true, value: 200 });
    Object.defineProperty(tabBar, 'scrollWidth', { configurable: true, value: 800 });
    tabBar.scrollLeft = 0;

    // Simulate Chromium native smooth scroll that has NOT moved scrollLeft yet on frame 0
    const scrollToSpy = vi.fn(({ left, behavior }: { left: number; behavior?: ScrollBehavior }) => {
      if (behavior === 'instant') tabBar.scrollLeft = left;
    });
    tabBar.scrollTo = scrollToSpy as unknown as typeof tabBar.scrollTo;
    const barRectSpy = vi.spyOn(tabBar, 'getBoundingClientRect').mockReturnValue({
      left: 0, right: 200, top: 0, bottom: 44, width: 200, height: 44, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(tabB, 'getBoundingClientRect').mockReturnValue({
      left: 40, right: 120, top: 0, bottom: 44, width: 80, height: 44, x: 40, y: 0, toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(tabC, 'getBoundingClientRect').mockReturnValue({
      left: 520, right: 620, top: 0, bottom: 44, width: 100, height: 44, x: 520, y: 0, toJSON: () => ({}),
    } as DOMRect);

    // 1. Frame-0 cancel after smooth scroll started must send behavior: 'instant' to kill queued animation
    act(() => {
      setMobileSwipePreviewTab('sess_c', false);
    });
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 470, behavior: 'smooth' });
    act(() => {
      setMobileSwipePreviewTab(null, false);
    });
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 0, behavior: 'instant' });

    // 2. Retarget from offscreen tab C to already-visible tab B stops prior smooth scroll
    scrollToSpy.mockClear();
    act(() => {
      setMobileSwipePreviewTab('sess_c', false);
    });
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 470, behavior: 'smooth' });
    act(() => {
      setMobileSwipePreviewTab('sess_b', true);
    });
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 0, behavior: 'instant' });

    // 2b. Wraparound retarget to first tab whose left inset (4px) is < edgePad (12px):
    // desiredCenter clamps to 0 (current scrollLeft), so behavior: 'instant' must still abort the stale smooth scroll.
    const tabA = screen.getByRole('tab', { name: /alpha/i });
    vi.spyOn(tabA, 'getBoundingClientRect').mockReturnValue({
      left: 4, right: 84, top: 0, bottom: 44, width: 80, height: 44, x: 4, y: 0, toJSON: () => ({}),
    } as DOMRect);
    scrollToSpy.mockClear();
    act(() => {
      setMobileSwipePreviewTab('sess_c', true);
    });
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 470, behavior: 'smooth' });
    act(() => {
      setMobileSwipePreviewTab('sess_a', true);
    });
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 0, behavior: 'instant' });

    // 2c. Opposite wraparound retarget from maxScroll (600): last tab clamped to maxScroll still aborts stale scroll toward tab A.
    act(() => {
      setMobileSwipePreviewTab(null, false);
    });
    tabBar.scrollLeft = 600;
    vi.spyOn(tabA, 'getBoundingClientRect').mockReturnValue({
      left: -596, right: -516, top: 0, bottom: 44, width: 80, height: 44, x: -596, y: 0, toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(tabC, 'getBoundingClientRect').mockReturnValue({
      left: 196, right: 276, top: 0, bottom: 44, width: 80, height: 44, x: 196, y: 0, toJSON: () => ({}),
    } as DOMRect);
    scrollToSpy.mockClear();
    act(() => {
      setMobileSwipePreviewTab('sess_a', true);
    });
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 0, behavior: 'smooth' });
    act(() => {
      setMobileSwipePreviewTab('sess_c', true);
    });
    expect(scrollToSpy).toHaveBeenLastCalledWith({ left: 600, behavior: 'instant' });
    // Reset mocks for step 3 (retarget back to visible tab B at scrollLeft=0)
    act(() => {
      setMobileSwipePreviewTab(null, false);
    });
    tabBar.scrollLeft = 0;
    vi.spyOn(tabC, 'getBoundingClientRect').mockReturnValue({
      left: 520, right: 620, top: 0, bottom: 44, width: 100, height: 44, x: 520, y: 0, toJSON: () => ({}),
    } as DOMRect);
    act(() => {
      setMobileSwipePreviewTab('sess_b', true);
    });

    // 3. Session state update rewrites className, but data-swipe-preview(-armed) remain intact without re-measure/re-scroll
    barRectSpy.mockClear();
    scrollToSpy.mockClear();
    view.rerender(
      <SessionTabs
        sessions={makeSessions([
          { name: 'sess_a', project: 'alpha', label: 'alpha', state: 'idle' },
          { name: 'sess_b', project: 'beta', label: 'beta', state: 'busy' },
          { name: 'sess_c', project: 'gamma', label: 'gamma', state: 'idle' },
        ])}
        activeSession="sess_a"
        connected={true}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        tabOrder={[]}
        setTabOrder={vi.fn()}
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(tabB.getAttribute('data-swipe-preview')).toBe('true');
    expect(tabB.getAttribute('data-swipe-preview-armed')).toBe('true');
    expect(barRectSpy).not.toHaveBeenCalled();
    expect(scrollToSpy).not.toHaveBeenCalled();

    // 4. Commit hold skips stale saved scroll snap when newly active tab is already visible
    tabBar.scrollLeft = 40;
    act(() => {
      setMobileSwipePreviewTab(null, false, { committed: true });
    });
    vi.spyOn(tabB, 'getBoundingClientRect').mockReturnValue({
      left: 30, right: 150, top: 0, bottom: 44, width: 120, height: 44, x: 30, y: 0, toJSON: () => ({}),
    } as DOMRect);
    view.rerender(
      <SessionTabs
        sessions={makeSessions([
          { name: 'sess_a', project: 'alpha', label: 'alpha', state: 'idle' },
          { name: 'sess_b', project: 'beta', label: 'beta', state: 'busy' },
          { name: 'sess_c', project: 'gamma', label: 'gamma', state: 'idle' },
        ])}
        activeSession="sess_b"
        connected={true}
        pinned={new Set()}
        setPinnedArr={vi.fn()}
        tabOrder={[]}
        setTabOrder={vi.fn()}
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(tabBar.scrollLeft).toBe(40);
    view.unmount();
  });
});
