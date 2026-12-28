/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/preact';

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string) => key,
  }),
}));

vi.mock('../../src/components/FileEditor.js', () => ({
  FileEditor: () => null,
  FileEditorContent: () => null,
}));
vi.mock('../../src/components/file-editor-lazy.js', () => ({
  FileEditor: () => null,
  FileEditorContent: () => null,
}));
vi.mock('../../src/components/FilePreviewPane.js', () => ({
  default: () => null,
}));
vi.mock('../../src/components/TerminalView.js', () => ({
  TerminalView: () => null,
}));
vi.mock('../../src/components/ChatView.js', () => ({
  ChatView: () => null,
}));
vi.mock('../../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));
vi.mock('../../src/hooks/useSwipeBack.js', () => ({
  useSwipeBack: () => ({ current: null }),
}));
vi.mock('../../src/hooks/useTimeline.js', () => ({
  requestActiveTimelineRefreshAfterUserAction: vi.fn(),
  useTimeline: () => ({
    events: [],
    refreshing: false,
    addOptimisticUserMessage: vi.fn(),
    markOptimisticFailed: vi.fn(),
    retryOptimisticMessage: vi.fn(),
    loadingOlder: false,
    hasOlderHistory: false,
    loadOlderEvents: vi.fn(),
  }),
}));
vi.mock('../../src/components/QuickInputPanel.js', () => ({
  QuickInputPanel: () => null,
  useQuickData: () => ({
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
  }),
}));
vi.mock('../../src/git-status-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/git-status-store.js')>();
  return {
    ...actual,
    useSharedGitChangesCount: () => 0,
    useSharedGitChanges: () => [],
  };
});

import { StableSubSessionWindow } from '../../src/components/StableSubSessionWindow.js';
import { SubSessionCard } from '../../src/components/SubSessionCard.js';
import type { SubSession } from '../../src/hooks/useSubSessions.js';

function makeSubSession(overrides: Partial<SubSession> = {}): SubSession {
  return {
    id: 'sub-pin-1',
    serverId: 'srv-1',
    type: 'claude-code',
    runtimeType: 'process',
    shellBin: null,
    cwd: '/tmp/proj',
    ccSessionId: null,
    geminiSessionId: null,
    parentSession: 'deck_proj_brain',
    label: 'Worker 1',
    ccPresetId: null,
    sessionName: 'deck_sub_sub-pin-1',
    state: 'idle',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';

describe('SubSessionWindow action menu pin & SubSessionCard pin badge', () => {
  const originalUa = navigator.userAgent;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(navigator, 'userAgent', { value: originalUa, configurable: true });
    vi.restoreAllMocks();
  });

  it.each([
    ['desktop', DESKTOP_UA],
    ['mobile', MOBILE_UA],
  ])('forwards sessionPinned/onToggleSessionPin cleanly across memo wrappers on %s without colliding with sidebar onPin', (_label, ua) => {
    Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
    const sub = makeSubSession();
    const onToggleSessionPin = vi.fn();
    const onPin = vi.fn();

    const { rerender } = render(
      <StableSubSessionWindow
        sub={sub}
        ws={null}
        connected={true}
        active={true}
        serverId="srv-1"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onFocus={vi.fn()}
        sessionPinned={false}
        pinExcludesPairs={true}
        onToggleSessionPin={onToggleSessionPin}
        onPin={onPin}
      />,
    );

    fireEvent.click(screen.getByTitle('session.actions'));
    const pinMenuItem = screen.getByRole('button', { name: 'session.pin_plain' });
    expect(pinMenuItem.getAttribute('title')).toBe('session.pin_excludes_pairs_hint');
    expect(pinMenuItem.querySelector('.session-action-menu-icon-pin')).toBeTruthy();
    fireEvent.click(pinMenuItem);
    expect(onToggleSessionPin).toHaveBeenCalledTimes(1);
    expect(onToggleSessionPin).toHaveBeenLastCalledWith('deck_sub_sub-pin-1');
    expect(onPin).not.toHaveBeenCalled();

    // Flip sessionPinned -> true: memoized wrappers must update icon & label immediately.
    rerender(
      <StableSubSessionWindow
        sub={sub}
        ws={null}
        connected={true}
        active={true}
        serverId="srv-1"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onFocus={vi.fn()}
        sessionPinned={true}
        pinExcludesPairs={true}
        onToggleSessionPin={onToggleSessionPin}
        onPin={onPin}
      />,
    );

    fireEvent.click(screen.getByTitle('session.actions'));
    const unpinMenuItem = screen.getByRole('button', { name: 'session.unpin_plain' });
    expect(unpinMenuItem.getAttribute('title')).toBe('session.unpin_allows_pairs_hint');
    expect(unpinMenuItem.querySelector('.session-action-menu-icon-unpin')).toBeTruthy();
    fireEvent.click(unpinMenuItem);
    expect(onToggleSessionPin).toHaveBeenCalledTimes(2);
    expect(onToggleSessionPin).toHaveBeenLastCalledWith('deck_sub_sub-pin-1');
    expect(onPin).not.toHaveBeenCalled();

    // Sidebar pin button remains completely independent.
    const sidebarPinBtn = screen.queryByRole('button', { name: 'sidebar.pin_to_sidebar' });
    if (_label === 'desktop') {
      expect(sidebarPinBtn).not.toBeNull();
      fireEvent.click(sidebarPinBtn!);
      expect(onPin).toHaveBeenCalledTimes(1);
      expect(onPin).toHaveBeenCalledWith('chat');
      expect(onToggleSessionPin).toHaveBeenCalledTimes(2);
    }
  });

  it('omits Pin/Unpin from the SubSessionWindow action menu when onToggleSessionPin is omitted', () => {
    render(
      <StableSubSessionWindow
        sub={makeSubSession()}
        ws={null}
        connected={true}
        active={true}
        serverId="srv-1"
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        onMinimize={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        onRename={vi.fn()}
        onFocus={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTitle('session.actions'));
    expect(screen.queryByRole('button', { name: 'session.pin_plain' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'session.unpin_plain' })).toBeNull();
  });

  it('renders and toggles the .subcard-pin indicator on memoized SubSessionCard', () => {
    const sub = makeSubSession();
    const onDiff = vi.fn();
    const onHistory = vi.fn();
    const onOpen = vi.fn();

    const { container, rerender } = render(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={onOpen}
        onDiff={onDiff}
        onHistory={onHistory}
        pinned={false}
      />,
    );
    expect(container.querySelector('.subcard-pin')).toBeNull();

    rerender(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={onOpen}
        onDiff={onDiff}
        onHistory={onHistory}
        pinned={true}
      />,
    );
    const badge = container.querySelector('.subcard-pin');
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute('aria-label')).toBe('session.pinned');

    rerender(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={onOpen}
        onDiff={onDiff}
        onHistory={onHistory}
        pinned={true}
        pinExcludesPairs={true}
      />,
    );
    expect(container.querySelector('.subcard-pin')?.getAttribute('aria-label')).toBe('session.pinned_excludes_pairs');

    rerender(
      <SubSessionCard
        sub={sub}
        ws={null}
        connected={true}
        isOpen={false}
        onOpen={onOpen}
        onDiff={onDiff}
        onHistory={onHistory}
        pinned={false}
      />,
    );
    expect(container.querySelector('.subcard-pin')).toBeNull();
  });
});
