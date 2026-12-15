/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import {
  SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS,
  SUBSESSION_ENTRY_IGNORE_SELECTOR,
  createSubSessionEntryGestureController,
  getSubSessionEntryAction,
  shouldIgnoreSubSessionEntryGestureTarget,
  type SubSessionEntryGestureCallbacks,
  type SubSessionEntryState,
} from '../../src/subsession-entry-gesture.js';
import { SubSessionBar } from '../../src/components/SubSessionBar.js';
import { SUBSESSION_DESKTOP_LAYOUT } from '../../src/subsession-desktop-layout-preference.js';
import type { SubSession } from '../../src/hooks/useSubSessions.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (
      key === 'subsessionBar.subs_count' ? `${vars?.count ?? 0}` : key
    ),
  }),
}));

vi.mock('../../src/api.js', () => ({
  reorderSubSessions: vi.fn(),
}));

vi.mock('../../src/components/SubSessionCard.js', () => ({
  SubSessionCard: ({ sub }: { sub: SubSession }) => (
    <div data-testid={`subsession-card-preview-${sub.id}`}>
      <div class="subcard-preview">
        <div class="chat-view chat-view-preview" data-testid={`subsession-preview-blank-${sub.id}`}>
          <button type="button" data-testid={`subsession-preview-btn-${sub.id}`}>Interactive</button>
          {sub.label}
        </div>
      </div>
    </div>
  ),
}));

vi.mock('../../src/components/P2pProgressCard.js', () => ({
  P2pProgressCard: () => null,
}));

vi.mock('../../src/components/IdleFlashLayer.js', () => ({
  IdleFlashLayer: () => null,
}));

vi.mock('../../src/components/EmbeddingStatusIcon.js', () => ({
  EmbeddingStatusIcon: () => null,
}));

function makeActions(log: string[]): SubSessionEntryGestureCallbacks {
  return {
    openNormal: () => log.push('openNormal'),
    focus: () => log.push('focus'),
    closeNormal: () => log.push('closeNormal'),
    restoreThenClose: () => log.push('restoreThenClose'),
    openMaximized: () => log.push('openMaximized'),
    maximize: () => log.push('maximize'),
    restore: () => log.push('restore'),
  };
}

function makeMouseEvent(target: Element): Event {
  const event = new MouseEvent('click', { bubbles: true });
  Object.defineProperty(event, 'target', { configurable: true, value: target });
  return event;
}

function firePointerDown(target: Element, pointerType: string): void {
  const event = new Event('pointerdown', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'pointerType', { configurable: true, value: pointerType });
  fireEvent(target, event);
}

describe('sub-session entry gesture helper', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('delays single-click actions with one shared timeout', () => {
    const log: string[] = [];
    const root = document.createElement('div');
    const controller = createSubSessionEntryGestureController({
      getState: () => ({ isOpen: false, isMaximized: false }),
      actions: makeActions(log),
    });

    controller.handleClick(makeMouseEvent(root), root);
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS - 1);
    expect(log).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(log).toEqual(['openNormal']);
  });

  it('cancels the pending single-click when a desktop double-click arrives', () => {
    const log: string[] = [];
    const state: SubSessionEntryState = { isOpen: false, isMaximized: false };
    const root = document.createElement('div');
    const controller = createSubSessionEntryGestureController({
      getState: () => state,
      actions: makeActions(log),
    });

    controller.handlePointerDown({ pointerType: 'mouse' });
    controller.handleClick(makeMouseEvent(root), root);
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS - 20);
    controller.handleClick(makeMouseEvent(root), root);
    controller.handleDoubleClick(makeMouseEvent(root), root);
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS);

    expect(log).toEqual(['openMaximized']);
  });

  it('maps all open/maximized states to the canonical single and double-click actions', () => {
    expect(getSubSessionEntryAction({ isOpen: false, isMaximized: false }, 'single')).toBe('open-normal');
    expect(getSubSessionEntryAction({ isOpen: true, isMaximized: false }, 'single')).toBe('close-normal');
    expect(getSubSessionEntryAction({ isOpen: true, isMaximized: true }, 'single')).toBe('restore-then-close');
    expect(getSubSessionEntryAction({ isOpen: true, isMaximized: false, isFocused: false }, 'single')).toBe('focus');
    expect(getSubSessionEntryAction({ isOpen: false, isMaximized: false }, 'double')).toBe('open-maximized');
    expect(getSubSessionEntryAction({ isOpen: true, isMaximized: false }, 'double')).toBe('maximize');
    expect(getSubSessionEntryAction({ isOpen: true, isMaximized: true }, 'double')).toBe('restore');
    expect(getSubSessionEntryAction({ isOpen: true, isMaximized: true, isFocused: false }, 'double')).toBe('focus');
  });

  it('ignores interactive descendants and drag/reorder handles', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const cases = [
      '<button>button</button>',
      '<a href="#">link</a>',
      '<input />',
      '<textarea></textarea>',
      '<select><option>one</option></select>',
      '<div contenteditable="true">edit</div>',
      '<div role="button">role button</div>',
      '<span data-no-subsession-toggle>disabled</span>',
      '<span data-subsession-drag-handle>drag</span>',
      '<span data-subsession-reorder-handle>reorder</span>',
      '<span data-drag-handle>drag</span>',
      '<span data-reorder-handle>reorder</span>',
      '<span class="subcard-resize-handle"></span>',
      '<span class="subcard-drag-handle"></span>',
      '<span class="subsession-drag-icon"></span>',
      '<div class="subcard-input-area"><span>padding</span></div>',
      '<div class="controls"><span>controls</span></div>',
      '<div class="controls-composer"><span>composer</span></div>',
      '<div class="quick-input-panel"><span>quick</span></div>',
      '<div class="qp"><span>qp</span></div>',
      '<div class="menu-dropdown"><span>menu</span></div>',
      '<div role="dialog">dialog</div>',
      '<div role="menu">menu</div>',
      '<div role="menuitem">menuitem</div>',
      '<div role="listbox">listbox</div>',
      '<div role="option">option</div>',
    ];

    for (const markup of cases) {
      root.innerHTML = markup;
      expect(shouldIgnoreSubSessionEntryGestureTarget(root.firstElementChild, root), markup).toBe(true);
    }

    root.innerHTML = '<span>entry text</span>';
    expect(shouldIgnoreSubSessionEntryGestureTarget(root.firstElementChild, root)).toBe(false);
    expect(SUBSESSION_ENTRY_IGNORE_SELECTOR).toContain('[data-no-subsession-toggle]');
  });

  it('does not treat the entry root itself as an ignored button', () => {
    const root = document.createElement('button');
    const child = document.createElement('span');
    root.appendChild(child);

    expect(shouldIgnoreSubSessionEntryGestureTarget(child, root)).toBe(false);
  });

  it('suppresses pending and future actions while drag or reorder is active', () => {
    const log: string[] = [];
    const root = document.createElement('div');
    let suppressed = false;
    const controller = createSubSessionEntryGestureController({
      getState: () => ({ isOpen: true, isMaximized: false }),
      actions: makeActions(log),
      isGestureSuppressed: () => suppressed,
    });

    controller.handleClick(makeMouseEvent(root), root);
    suppressed = true;
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS);
    controller.handleDoubleClick(makeMouseEvent(root), root);

    expect(log).toEqual([]);
  });

  it('does not run desktop double-click maximize for touch pointers', () => {
    const log: string[] = [];
    const root = document.createElement('div');
    const controller = createSubSessionEntryGestureController({
      getState: () => ({ isOpen: false, isMaximized: false }),
      actions: makeActions(log),
    });

    controller.handlePointerDown({ pointerType: 'touch' });
    controller.handleClick(makeMouseEvent(root), root);
    expect(log).toEqual(['openNormal']);
    controller.handleDoubleClick(makeMouseEvent(root), root);
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS);

    expect(log).toEqual(['openNormal']);
  });

  it('does not run desktop double-click maximize when desktop gestures are disabled', () => {
    const log: string[] = [];
    const root = document.createElement('div');
    const controller = createSubSessionEntryGestureController({
      getState: () => ({ isOpen: false, isMaximized: false }),
      actions: makeActions(log),
      isDesktopDoubleClickEnabled: () => false,
    });

    controller.handlePointerDown({ pointerType: 'mouse' });
    controller.handleClick(makeMouseEvent(root), root);
    expect(log).toEqual(['openNormal']);
    controller.handleDoubleClick(makeMouseEvent(root), root);
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS);

    expect(log).toEqual(['openNormal']);
  });

  it('uses touchend as a fallback when mobile browsers do not synthesize click', () => {
    const log: string[] = [];
    const root = document.createElement('div');
    const controller = createSubSessionEntryGestureController({
      getState: () => ({ isOpen: false, isMaximized: false }),
      actions: makeActions(log),
    });

    controller.handlePointerDown({ pointerType: 'touch' });
    controller.handleTouchEndFallback(makeMouseEvent(root), root);
    expect(log).toEqual(['openNormal']);

    controller.handleTouchEndFallback(makeMouseEvent(root), root);
    expect(log).toEqual(['openNormal']);

    controller.handleClick(makeMouseEvent(root), root);
    expect(log).toEqual(['openNormal']);

    vi.advanceTimersByTime(800);
    controller.handlePointerDown({ pointerType: 'touch' });
    controller.handleClick(makeMouseEvent(root), root);
    expect(log).toEqual(['openNormal', 'openNormal']);
  });

  it('suppresses synthetic click after a canceled touch sequence', () => {
    const log: string[] = [];
    const root = document.createElement('div');
    const controller = createSubSessionEntryGestureController({
      getState: () => ({ isOpen: false, isMaximized: false }),
      actions: makeActions(log),
    });

    controller.handlePointerDown({ pointerType: 'touch' });
    controller.cancelTouchSequence();
    controller.handleTouchEndFallback(makeMouseEvent(root), root);
    controller.handleClick(makeMouseEvent(root), root);

    expect(log).toEqual([]);
  });

  it('does not allow a prior canceled touch sequence to swallow the next tap within 800ms', () => {
    const log: string[] = [];
    const root = document.createElement('div');
    const controller = createSubSessionEntryGestureController({
      getState: () => ({ isOpen: false, isMaximized: false }),
      actions: makeActions(log),
    });

    // Previous touch sequence canceled (e.g. scroll/touchcancel), so no synthetic click follows.
    controller.handlePointerDown({ pointerType: 'touch' });
    controller.cancelTouchSequence();
    vi.advanceTimersByTime(150);

    // Brand-new tap starts within 800ms -> must open once on touchend and ignore its synthetic click.
    controller.handlePointerDown({ pointerType: 'touch' });
    controller.handleTouchEndFallback(makeMouseEvent(root), root);
    controller.handleClick(makeMouseEvent(root), root);

    expect(log).toEqual(['openNormal']);
  });
});

function makeSubSession(overrides: Partial<SubSession> = {}): SubSession {
  return {
    id: 'sub-1',
    serverId: 'srv-1',
    type: 'shell',
    runtimeType: 'process' as any,
    shellBin: 'bash',
    cwd: '/tmp',
    ccSessionId: null,
    geminiSessionId: null,
    parentSession: 'deck_project_brain',
    label: 'worker',
    ccPresetId: null,
    sessionName: 'deck_sub_sub-1',
    state: 'idle',
    ...overrides,
  };
}

function renderBar(props: Partial<Parameters<typeof SubSessionBar>[0]> = {}) {
  const subSessions = props.subSessions ?? [makeSubSession()];
  return render(
    <SubSessionBar desktopLayout={SUBSESSION_DESKTOP_LAYOUT.HORIZONTAL}
      subSessions={subSessions}
      openIds={props.openIds ?? new Set()}
      maximizedIds={props.maximizedIds}
      collapsed={props.collapsed}
      idleFlashTokens={new Map()}
      onOpen={props.onOpen ?? vi.fn()}
      onFocus={props.onFocus}
      onClose={props.onClose ?? vi.fn()}
      onOpenMaximized={props.onOpenMaximized}
      onMaximize={props.onMaximize}
      onRestore={props.onRestore}
      onRestoreThenClose={props.onRestoreThenClose}
      onRestart={props.onRestart ?? vi.fn()}
      onNew={props.onNew ?? vi.fn()}
      ws={null}
      connected={false}
      onDiff={vi.fn()}
      onHistory={vi.fn()}
      desktopLayoutCapable={props.desktopLayoutCapable}
      focusedSubId={props.focusedSubId}
    />,
  );
}

describe('SubSessionBar component entry gestures', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    localStorage.setItem('rcc_subcard_collapsed', 'true');
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs collapsed entry single-click open only after the shared delay', () => {
    const onOpen = vi.fn();
    renderBar({ onOpen });

    const entry = screen.getByRole('button', { name: /worker/ });
    firePointerDown(entry, 'mouse');
    fireEvent.click(entry);

    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS - 1);
    expect(onOpen).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onOpen).toHaveBeenCalledWith('sub-1');
  });

  it('uses the shared controller so double-click opens closed entries maximized and cancels pending single-click', () => {
    const onOpen = vi.fn();
    const onOpenMaximized = vi.fn();
    renderBar({ onOpen, onOpenMaximized });

    const entry = screen.getByRole('button', { name: /worker/ });
    firePointerDown(entry, 'mouse');
    fireEvent.click(entry);
    fireEvent.click(entry);
    fireEvent.dblClick(entry);
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS);

    expect(onOpen).not.toHaveBeenCalled();
    expect(onOpenMaximized).toHaveBeenCalledWith('sub-1');
  });

  it('single-clicks an open maximized entry through restore-then-close', () => {
    const onRestoreThenClose = vi.fn();
    renderBar({
      openIds: new Set(['sub-1']),
      maximizedIds: new Set(['sub-1']),
      onRestoreThenClose,
    });

    const entry = screen.getByRole('button', { name: /worker/ });
    firePointerDown(entry, 'mouse');
    fireEvent.click(entry);
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS);

    expect(onRestoreThenClose).toHaveBeenCalledWith('sub-1');
  });

  it('focuses an open desktop entry before allowing close or maximize actions', () => {
    const onOpen = vi.fn();
    const onFocus = vi.fn();
    const onMaximize = vi.fn();
    renderBar({
      openIds: new Set(['sub-1']),
      focusedSubId: 'sub-2',
      onOpen,
      onFocus,
      onMaximize,
    });

    const entry = screen.getByRole('button', { name: /worker/ });
    firePointerDown(entry, 'mouse');
    fireEvent.click(entry);
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS);

    expect(onFocus).toHaveBeenCalledWith('sub-1');
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.dblClick(entry);
    expect(onMaximize).not.toHaveBeenCalled();
    expect(onFocus).toHaveBeenCalledTimes(2);
  });

  it('keeps non-desktop entry behavior unchanged even when focusedSubId differs', () => {
    const onOpen = vi.fn();
    const onFocus = vi.fn();
    renderBar({
      desktopLayoutCapable: false,
      openIds: new Set(['sub-1']),
      focusedSubId: 'sub-2',
      onOpen,
      onFocus,
    });

    const entry = screen.getByRole('button', { name: /worker/ });
    firePointerDown(entry, 'mouse');
    fireEvent.click(entry);

    expect(onOpen).toHaveBeenCalledWith('sub-1');
    expect(onFocus).not.toHaveBeenCalled();
  });

  it('does not run desktop double-click maximize when desktop layout capability is disabled', () => {
    const onOpen = vi.fn();
    const onOpenMaximized = vi.fn();
    renderBar({ desktopLayoutCapable: false, onOpen, onOpenMaximized });

    const entry = screen.getByRole('button', { name: /worker/ });
    firePointerDown(entry, 'mouse');
    fireEvent.click(entry);
    expect(onOpen).toHaveBeenCalledWith('sub-1');
    fireEvent.dblClick(entry);
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS);

    expect(onOpenMaximized).not.toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('opens touch entries immediately without waiting for the double-click delay', () => {
    const onOpen = vi.fn();
    renderBar({ onOpen });

    const entry = screen.getByRole('button', { name: /worker/ });
    fireEvent.touchStart(entry);
    fireEvent.click(entry);

    expect(onOpen).toHaveBeenCalledWith('sub-1');
    vi.advanceTimersByTime(SUBSESSION_ENTRY_DOUBLE_CLICK_DELAY_MS);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('opens collapsed mobile entries on touchend even if no synthetic click follows', () => {
    const onOpen = vi.fn();
    renderBar({ desktopLayoutCapable: false, onOpen });

    const entry = screen.getByRole('button', { name: /worker/ });
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchEnd(entry);

    expect(onOpen).toHaveBeenCalledWith('sub-1');
    fireEvent.click(entry);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('does not open collapsed mobile entries when the touch becomes a horizontal scroll gesture', () => {
    const onOpen = vi.fn();
    renderBar({ desktopLayoutCapable: false, onOpen });

    const entry = screen.getByRole('button', { name: /worker/ });
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchMove(entry, { touches: [{ clientX: 40, clientY: 12 }] });
    fireEvent.touchEnd(entry);

    expect(onOpen).not.toHaveBeenCalled();
  });

  it('renders only compact buttons and never mounts preview cards on mobile even when collapsed=false', () => {
    const onOpen = vi.fn();
    const { container } = renderBar({ desktopLayoutCapable: false, collapsed: false, onOpen });

    expect(container.querySelector('.subcard-scroll')).toBeNull();
    expect(screen.queryByTestId('subsession-card-preview-sub-1')).toBeNull();
    const entry = screen.getByRole('button', { name: /worker/ });
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchEnd(entry);
    expect(onOpen).toHaveBeenCalledWith('sub-1');
  });

  it('opens expanded preview entries on touchend even if no synthetic click follows', () => {
    const onOpen = vi.fn();
    renderBar({ desktopLayoutCapable: true, collapsed: false, onOpen });

    const entry = screen.getByTestId('subsession-card-preview-sub-1').parentElement as HTMLElement;
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchEnd(entry);

    expect(onOpen).toHaveBeenCalledWith('sub-1');
    fireEvent.click(entry);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('does not open expanded preview entries on touchcancel', () => {
    const onOpen = vi.fn();
    renderBar({ desktopLayoutCapable: true, collapsed: false, onOpen });

    const entry = screen.getByTestId('subsession-card-preview-sub-1').parentElement as HTMLElement;
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchCancel(entry);
    fireEvent.click(entry);

    expect(onOpen).not.toHaveBeenCalled();
  });

  it('opens collapsed mobile entries on Android taps with minor finger jitter (11px) without double-toggling', () => {
    const onOpen = vi.fn();
    renderBar({ desktopLayoutCapable: false, onOpen });

    const entry = screen.getByRole('button', { name: /worker/ });
    firePointerDown(entry, 'touch');
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchMove(entry, { touches: [{ clientX: 20, clientY: 14 }] });
    fireEvent.touchEnd(entry);
    fireEvent.click(entry);

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith('sub-1');
  });

  it('opens collapsed mobile entries on the next clean tap right after a scroll or canceled touch', () => {
    const onOpen = vi.fn();
    const { container } = renderBar({ desktopLayoutCapable: false, onOpen });

    const bar = container.querySelector('.subsession-bar') as HTMLElement;
    const entry = screen.getByRole('button', { name: /worker/ });
    firePointerDown(entry, 'touch');
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.scroll(bar);
    fireEvent.touchEnd(entry);
    expect(onOpen).not.toHaveBeenCalled();

    // Immediate next tap 150ms later (no synthetic click ever fired from the scrolled touch)
    vi.advanceTimersByTime(150);
    firePointerDown(entry, 'touch');
    fireEvent.touchStart(entry, { touches: [{ clientX: 10, clientY: 10 }] });
    fireEvent.touchEnd(entry);
    fireEvent.click(entry);

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith('sub-1');
  });

  it('opens expanded preview cards when tapping internal blank chat areas with minor finger jitter', () => {
    const onOpen = vi.fn();
    renderBar({ desktopLayoutCapable: true, collapsed: false, onOpen });

    const blankArea = screen.getByTestId('subsession-preview-blank-sub-1');
    firePointerDown(blankArea, 'touch');
    fireEvent.touchStart(blankArea, { touches: [{ clientX: 20, clientY: 20 }] });
    const move = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(move, 'touches', { value: [{ clientX: 30, clientY: 25 }] });
    fireEvent(blankArea, move);
    expect(move.defaultPrevented).toBe(false);
    fireEvent.touchEnd(blankArea);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith('sub-1');
    fireEvent.click(blankArea);

    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('opens expanded preview cards on the next tap right after touchcancel or preview scroll', () => {
    const onOpen = vi.fn();
    renderBar({ desktopLayoutCapable: true, collapsed: false, onOpen });

    const blankArea = screen.getByTestId('subsession-preview-blank-sub-1');
    firePointerDown(blankArea, 'touch');
    fireEvent.touchStart(blankArea, { touches: [{ clientX: 20, clientY: 20 }] });
    fireEvent.touchCancel(blankArea);
    expect(onOpen).not.toHaveBeenCalled();

    vi.advanceTimersByTime(150);
    firePointerDown(blankArea, 'touch');
    fireEvent.touchStart(blankArea, { touches: [{ clientX: 20, clientY: 20 }] });
    fireEvent.touchEnd(blankArea);
    fireEvent.click(blankArea);

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith('sub-1');
  });

  it('does not open expanded preview cards when scrolling the preview or tapping interactive controls', () => {
    const onOpen = vi.fn();
    const { container } = renderBar({ desktopLayoutCapable: true, collapsed: false, onOpen });

    const blankArea = screen.getByTestId('subsession-preview-blank-sub-1');
    const previewScroll = blankArea.parentElement as HTMLElement;
    const cardScroll = container.querySelector('.subcard-scroll') as HTMLElement;
    const btn = screen.getByTestId('subsession-preview-btn-sub-1');

    // Vertical scroll inside preview (> 15px move)
    firePointerDown(blankArea, 'touch');
    fireEvent.touchStart(blankArea, { touches: [{ clientX: 20, clientY: 20 }] });
    fireEvent.touchMove(blankArea, { touches: [{ clientX: 20, clientY: 46 }] });
    fireEvent.touchEnd(blankArea);
    expect(onOpen).not.toHaveBeenCalled();

    // Actual scrollTop change on .subcard-preview even with small finger movement
    vi.advanceTimersByTime(150);
    previewScroll.scrollTop = 0;
    firePointerDown(blankArea, 'touch');
    fireEvent.touchStart(blankArea, { touches: [{ clientX: 20, clientY: 20 }] });
    previewScroll.scrollTop = 12;
    fireEvent.touchMove(blankArea, { touches: [{ clientX: 20, clientY: 25 }] });
    fireEvent.touchEnd(blankArea);
    expect(onOpen).not.toHaveBeenCalled();

    // Horizontal scroll on .subcard-scroll
    vi.advanceTimersByTime(150);
    firePointerDown(blankArea, 'touch');
    fireEvent.touchStart(blankArea, { touches: [{ clientX: 20, clientY: 20 }] });
    fireEvent.scroll(cardScroll);
    fireEvent.touchEnd(blankArea);
    expect(onOpen).not.toHaveBeenCalled();

    // Interactive inner button does not open
    vi.advanceTimersByTime(150);
    firePointerDown(btn, 'touch');
    fireEvent.touchStart(btn, { touches: [{ clientX: 20, clientY: 20 }] });
    fireEvent.touchEnd(btn);
    fireEvent.click(btn);
    expect(onOpen).not.toHaveBeenCalled();
  });
});
